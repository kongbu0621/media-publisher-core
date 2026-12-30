import { randomUUID } from 'node:crypto'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { existsSync, lstatSync, mkdirSync, realpathSync, type BigIntStats } from 'node:fs'
import { join } from 'node:path'

export function check(ok: unknown, code = 'INCONSISTENT_STORAGE'): asserts ok {
  if (!ok) throw Error(code)
}

export function one<T>(db: DatabaseSync, sql: string, ...params: SQLInputValue[]): T | undefined {
  return db.prepare(sql).get(...params) as T | undefined
}
export function all<T>(db: DatabaseSync, sql: string, ...params: SQLInputValue[]): T[] {
  return db.prepare(sql).all(...params) as T[]
}
export function change(db: DatabaseSync, sql: string, ...params: SQLInputValue[]) {
  check(affected(db, sql, params, 'WRITE_NOT_CONFIRMED') === 1, 'WRITE_NOT_CONFIRMED')
}
function changes(db: DatabaseSync) {
  return one<{ n: number }>(db, 'SELECT total_changes() AS n')!.n
}

// A direct row count alone excludes nested trigger side effects. Check
// each statement, including the final progress write after fact readback.
function affected(db: DatabaseSync, sql: string, params: SQLInputValue[], reason: string) {
  const before = changes(db)
  const direct = Number(db.prepare(sql).run(...params).changes)
  check(changes(db) === before + direct, reason)
  return direct
}
export function scopedChange(db: DatabaseSync, sql: string, ...params: SQLInputValue[]) {
  return affected(db, sql, params, 'ACK_SCOPE')
}
export function isolatedChange(db: DatabaseSync, sql: string, ...params: SQLInputValue[]) {
  check(scopedChange(db, sql, ...params) === 1, 'WRITE_NOT_CONFIRMED')
}

// A protected writer takes its own lock first. The other reservations
// must cover COMMIT itself, not just the SQL statements inside the body.
export type Protection = (commit: () => void) => void

export function transaction<T>(db: DatabaseSync, body: () => T, read = false, protect?: Protection): T {
  db.exec(read ? 'BEGIN' : 'BEGIN IMMEDIATE')
  try {
    let result: T
    const commit = () => {
      check(db.isTransaction, 'TRANSACTION_LOST')
      result = body()
      check(!(result instanceof Promise), 'ASYNC_TRANSACTION')
      db.exec('COMMIT')
    }
    if (protect) protect(commit)
    else commit()
    check(!db.isTransaction, 'COMMIT_REQUIRED')
    return result!
  } catch (error) {
    // SQLITE_FULL and RAISE(ROLLBACK) can have already aborted the transaction.
    if (db.isTransaction) {
      try { db.exec('ROLLBACK') }
      catch (rollback) { throw new AggregateError([error, rollback], 'ROLLBACK_FAILED') }
    }
    throw error
  }
}

export function directory(path: string): string {
  mkdirSync(path, { recursive: true, mode: 0o700 })
  return realpathSync(path)
}

// SQLite locks and open handles follow the inode even if a different
// database now occupies its path. Never rebind a live connection.
export class StoreFile extends DatabaseSync {
  readonly #file: string
  readonly #opened: BigIntStats
  #failed = false

  constructor(file: string) {
    const prior = lstatSync(file, { bigint: true, throwIfNoEntry: false })
    if (prior) check(prior.isFile() && prior.nlink === 1n && realpathSync(file) === file, 'ALIASED_STORE')
    super(file)
    try {
      this.#file = file
      this.#opened = prior ?? lstatSync(file, { bigint: true })
      this.verifyFile()
    } catch (error) { this.close(); throw error }
  }
  verifyFile() {
    check(!this.#failed, 'STORE_REPLACED')
    try {
      const current = lstatSync(this.#file, { bigint: true })
      if (current.isFile() && current.nlink === 1n && current.dev === this.#opened.dev &&
          current.ino === this.#opened.ino && realpathSync.native(this.#file) === this.#file) return
    } catch { /* A missing or unreadable path also loses custody. */ }
    this.#failed = true
    throw Error('STORE_REPLACED')
  }
}

export function database(dir: string, name: string, schema: string, initialize: boolean, version: 1 | 2 | 3 | 4 = 1, legacy?: number) {
  const file = join(dir, name)
  const exists = existsSync(file)
  check(exists || initialize, 'MISSING_STORE')
  const db = new StoreFile(file)
  try {
    db.exec('PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL; PRAGMA busy_timeout=0')
    if (!exists) {
      db.exec('PRAGMA journal_mode=WAL')
      transaction(db, () => db.exec(schema + '; PRAGMA user_version=' + version))
    }
    const actual = one<{ user_version: number }>(db, 'PRAGMA user_version')?.user_version
    check((actual === version || (legacy !== undefined && actual === legacy)) &&
      one<{ journal_mode: string }>(db, 'PRAGMA journal_mode')?.journal_mode === 'wal', 'UNSUPPORTED_STORE')
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

export const chainSchema = `CREATE TABLE continuity(
 singleton INTEGER PRIMARY KEY CHECK(singleton=1), current TEXT NOT NULL, previous TEXT
) STRICT`

// A store may attach an opaque, validated payload to its commit ID.
// The transaction owner determines its meaning. The witness tracks the
// exact commit string and is never held across a call to another store.
interface StampEdit {
  upgrade: boolean
  finish(): void
  encode(): string
}

export class Continuity {
  readonly #ledger: StoreFile
  readonly #witness: StoreFile
  readonly #slot: string | 1
  constructor(dir: string, ledger: StoreFile, initial: string, fresh: boolean,
    shared?: { name: string; slot: string }) {
    this.#ledger = ledger
    this.#slot = shared?.slot ?? 1
    const schema = shared
      ? 'CREATE TABLE witness(singleton TEXT PRIMARY KEY, stamp TEXT NOT NULL) STRICT'
      : 'CREATE TABLE witness(singleton INTEGER PRIMARY KEY CHECK(singleton=1), stamp TEXT NOT NULL) STRICT'
    this.#witness = database(dir, shared?.name ?? 'continuity.sqlite', schema, fresh)
    try {
      if (fresh) transaction(this.#witness, () =>
        isolatedChange(this.#witness, 'INSERT INTO witness VALUES(?,?)', this.#slot, initial))
      this.#align(ledger)
    } catch (error) { this.close(); throw error }
  }
  close() { this.#witness.close() }
  verifyFiles() {
    this.#ledger.verifyFile()
    this.#witness.verifyFile()
  }

  #stamp() {
    const row = one<{ stamp: string }>(this.#witness, 'SELECT stamp FROM witness WHERE singleton=?', this.#slot)
    check(row?.stamp, 'MISSING_WITNESS')
    return row.stamp
  }
  #align(ledger: DatabaseSync) {
    this.verifyFiles()
    const tip = one<{ current: string; previous: string | null }>(ledger,
      'SELECT current,previous FROM continuity WHERE singleton=1')
    check(tip?.current, 'MISSING_CONTINUITY')
    const stamp = this.#stamp()
    if (stamp !== tip.current) {
      check(stamp === tip.previous, 'STORE_ROLLBACK')
      transaction(this.#witness, () => {
        isolatedChange(this.#witness, 'UPDATE witness SET stamp=? WHERE singleton=? AND stamp=?',
          tip.current, this.#slot, stamp)
        check(this.#stamp() === tip.current, 'WITNESS_MISMATCH')
      })
    }
    return tip.current
  }
  snapshot<T>(db: DatabaseSync, read: (stamp: string) => T): T {
    // Align even empty reads. An acknowledgment can commit before its
    // witness fails. Inspect the queue in that same SQLite snapshot.
    return transaction(db, () => read(this.#align(db)), true)
  }
  reserved(db: DatabaseSync) {
    check(db.isTransaction, 'RESERVATION_REQUIRED')
    return this.#align(db)
  }
  write<T>(db: DatabaseSync, fn: (db: DatabaseSync) => T, prepare?: (previous: string) => StampEdit,
    protect?: Protection): T {
    let next = ''
    const result = transaction(db, () => {
      // Serialize alignment with every other writer of this role. A
      // previous commit can be at most one link ahead of its witness.
      const previous = this.#align(db)
      next = previous
      const revision = prepare?.(previous)
      const before = changes(db)
      const value = fn(db)
      revision?.finish()
      if (changes(db) !== before || revision?.upgrade) {
        next = revision?.encode() ?? randomUUID()
        isolatedChange(db, 'UPDATE continuity SET previous=current,current=? WHERE singleton=1 AND current=?', next, previous)
        check(one(db, 'SELECT 1 FROM continuity WHERE singleton=1 AND current=? AND previous=?',
          next, previous), 'CONTINUITY_MISMATCH')
      }
      this.verifyFiles()
      return value
    }, false, protect)
    // Return only after the independent witness confirms this exact commit.
    check(this.#align(db) === next, 'CONTINUITY_MISMATCH')
    return result
  }
}

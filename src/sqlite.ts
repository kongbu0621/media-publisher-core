import { createHash, randomUUID } from 'node:crypto'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { existsSync, mkdirSync, realpathSync, statSync } from 'node:fs'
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

export function transaction<T>(db: DatabaseSync, body: () => T, read = false): T {
  db.exec(read ? 'BEGIN' : 'BEGIN IMMEDIATE')
  try {
    const result = body()
    check(!(result instanceof Promise), 'ASYNC_TRANSACTION')
    db.exec('COMMIT')
    return result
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

export function database(dir: string, name: string, schema: string, initialize: boolean, version: 1 | 2 | 3 = 1): DatabaseSync {
  const file = join(dir, name)
  const exists = existsSync(file)
  check(exists || initialize, 'MISSING_STORE')
  if (exists) check(statSync(file).nlink === 1 && realpathSync(file) === file, 'ALIASED_STORE')
  const db = new DatabaseSync(file)
  try {
    db.exec('PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL; PRAGMA busy_timeout=0')
    if (!exists) {
      db.exec('PRAGMA journal_mode=WAL')
      transaction(db, () => db.exec(schema + '; PRAGMA user_version=' + version))
    }
    check(one<{ user_version: number }>(db, 'PRAGMA user_version')?.user_version === version &&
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

type Role = 'host' | 'source' | 'receiver'

type Queue = 'pending' | 'pauses'
type QueueEdit = Queue | 'retain' | 'upgrade'
type Seals = Record<Queue, string>

// A commit ID alone can detect a restored file but not a missing row at
// the current tip. Bind each simulator's outstanding obligations to that
// same independently witnessed commit. Never depend on SQLite row order.
function queueSeal(db: DatabaseSync, role: Role, kind: Queue) {
  const sql = kind === 'pauses' ? 'SELECT identity FROM pauses ORDER BY identity' :
    role === 'receiver' ? 'SELECT event,data,seal FROM events WHERE pending=1 ORDER BY event' :
      'SELECT event,data,seal FROM inbox ORDER BY event'
  const hash = createHash('sha256').update(role + '/' + kind)
  for (const row of db.prepare(sql).iterate()) hash.update(JSON.stringify(row)).update('\n')
  return hash.digest('hex')
}

function baseline(db: DatabaseSync, role: Role): Seals {
  return { pending: queueSeal(db, role, 'pending'), pauses: role === 'source' ? queueSeal(db, role, 'pauses') : '-' }
}
function encode(seals: Seals) { return [randomUUID(), seals.pending, seals.pauses].join(':') }
function decode(stamp: string, role: Role): Seals {
  const fields = stamp.split(':')
  const [, pending, pauses] = fields
  const valid = (v: string) => /^[0-9a-f]{64}$/.test(v)
  check(fields.length === 3 && pending && valid(pending) && pauses &&
    (role === 'source' ? valid(pauses) : pauses === '-'), 'INVALID_QUEUE_STAMP')
  return { pending, pauses }
}
function legacyStamp(value: string) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value)
}

// Only an edit to a specific queue may advance its seal. In particular,
// a new clock reading or a successful revocation cannot bless an inbox
// with a missing event. The execution ledger has no simulator queues.
function queueChange(db: DatabaseSync, role: Role, previous: string, edit?: QueueEdit) {
  const upgrade = edit === 'upgrade' && legacyStamp(previous)
  const seals = upgrade ? baseline(db, role) : decode(previous, role)
  const kind = edit === 'retain' ? 'pending' : edit === 'upgrade' ? undefined : edit
  const intact = !kind || seals[kind] === queueSeal(db, role, kind)
  check(intact || edit === 'retain', 'QUEUE_MISMATCH')
  return {
    upgrade, seals,
    finish() {
      if (!kind) return
      // A destination may have lost the very copy still owned upstream.
      // A replay must then restore the exact prior set before any ack.
      const after = queueSeal(db, role, kind)
      check(intact || after === seals[kind], 'QUEUE_MISMATCH')
      seals[kind] = after
    }
  }
}

// The execution ledger keeps its existing independent witness. The three
// simulation roles share only a progress file, each with a separate row.
// No transaction holds that file while calling into another store.
export class Continuity {
  readonly #witness: DatabaseSync
  readonly #slot: Role | 1
  constructor(dir: string, ledger: DatabaseSync, initial: string, fresh: boolean, role?: Role) {
    this.#slot = role ?? 1
    const schema = role
      ? 'CREATE TABLE witness(singleton TEXT PRIMARY KEY, stamp TEXT NOT NULL) STRICT'
      : 'CREATE TABLE witness(singleton INTEGER PRIMARY KEY CHECK(singleton=1), stamp TEXT NOT NULL) STRICT'
    this.#witness = database(dir, role ? 'simulation-progress.sqlite' : 'continuity.sqlite', schema, fresh)
    try {
      if (fresh) transaction(this.#witness, () =>
        isolatedChange(this.#witness, 'INSERT INTO witness VALUES(?,?)', this.#slot, initial))
      this.#align(ledger)
    } catch (error) { this.close(); throw error }
  }
  close() { this.#witness.close() }

  #stamp() {
    const row = one<{ stamp: string }>(this.#witness, 'SELECT stamp FROM witness WHERE singleton=?', this.#slot)
    check(row?.stamp, 'MISSING_WITNESS')
    return row.stamp
  }
  #align(ledger: DatabaseSync) {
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
  write<T>(db: DatabaseSync, fn: (db: DatabaseSync) => T, edit?: QueueEdit): T {
    let next = ''
    const result = transaction(db, () => {
      // Serialize alignment with every other writer of this role. A
      // previous commit can be at most one link ahead of its witness.
      const previous = this.#align(db)
      next = previous
      const queues = this.#slot === 1 ? undefined : queueChange(db, this.#slot, previous, edit)
      const before = changes(db)
      const value = fn(db)
      queues?.finish()
      if (changes(db) !== before || queues?.upgrade) {
        next = queues ? encode(queues.seals) : randomUUID()
        isolatedChange(db, 'UPDATE continuity SET previous=current,current=? WHERE singleton=1 AND current=?', next, previous)
        check(one(db, 'SELECT 1 FROM continuity WHERE singleton=1 AND current=? AND previous=?',
          next, previous), 'CONTINUITY_MISMATCH')
      }
      return value
    })
    // The changed store commits first. Do not hand over an original or
    // return a permit until the separate witness confirms this exact tip.
    check(this.#align(db) === next, 'CONTINUITY_MISMATCH')
    return result
  }
}

export class SimulationStore {
  readonly db: DatabaseSync
  readonly #progress: Continuity
  readonly #role: Role
  constructor(dir: string, role: Role, schema: string, initialize: boolean) {
    this.#role = role
    const name = role + '.sqlite'
    const fresh = !existsSync(join(dir, name))
    if (fresh && initialize) {
      // A tracked role that disappeared is not a new simulator. Refuse
      // before creating any empty replacement, even on initialize:true.
      if (existsSync(join(dir, 'simulation-progress.sqlite'))) {
        const progress = database(dir, 'simulation-progress.sqlite', '', false)
        try {
          check(!one(progress, 'SELECT 1 FROM witness WHERE singleton=?', role), 'MISSING_STORE')
        } finally { progress.close() }
      } else {
        check(!['host', 'source', 'receiver'].some(r => existsSync(join(dir, r + '.sqlite'))), 'MISSING_STORE')
      }
    }
    this.db = database(dir, name, schema + ';' + chainSchema, initialize, role === 'source' ? 3 : 2)
    try {
      const initial = fresh ? encode(baseline(this.db, role)) : ''
      if (fresh) transaction(this.db, () =>
        isolatedChange(this.db, 'INSERT INTO continuity VALUES(1,?,NULL)', initial))
      this.#progress = new Continuity(dir, this.db, initial, fresh, role)
      try {
        // Enroll the old UUID-only format once, under the role's writer
        // and after checking its independent progress. Never reset a seal.
        if (!fresh && legacyStamp(this.progress())) this.write(() => {}, 'upgrade')
      } catch (error) { this.#progress.close(); throw error }
    } catch (error) { this.db.close(); throw error }
  }
  snapshot<T>(read: (stamp: string) => T) { return this.#progress.snapshot(this.db, read) }
  progress() { return this.snapshot(stamp => stamp) }
  write<T>(fn: () => T, edit?: QueueEdit) { return this.#progress.write(this.db, fn, edit) }
  // A local inspection can still see a committed original while its
  // independent witness is busy. Admission also requires progress().
  checked(kind: Queue): void
  checked<T>(kind: Queue, read: () => T): T
  checked<T>(kind: Queue, read?: () => T) {
    const inspect = () => {
      const tip = one<{ current: string }>(this.db, 'SELECT current FROM continuity WHERE singleton=1')
      check(tip && decode(tip.current, this.#role)[kind] === queueSeal(this.db, this.#role, kind), 'QUEUE_MISMATCH')
      return read?.()
    }
    return this.db.isTransaction ? inspect() : transaction(this.db, inspect, true)
  }
  close() {
    try { this.#progress.close() } finally { this.db.close() }
  }
}

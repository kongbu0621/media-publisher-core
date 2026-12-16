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
  check(db.prepare(sql).run(...params).changes === 1, 'WRITE_NOT_CONFIRMED')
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

export function database(dir: string, name: string, schema: string, initialize: boolean): DatabaseSync {
  const file = join(dir, name)
  const exists = existsSync(file)
  check(exists || initialize, 'MISSING_STORE')
  if (exists) check(statSync(file).nlink === 1 && realpathSync(file) === file, 'ALIASED_STORE')
  const db = new DatabaseSync(file)
  try {
    db.exec('PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL; PRAGMA busy_timeout=0')
    if (!exists) {
      db.exec('PRAGMA journal_mode=WAL')
      transaction(db, () => db.exec(schema + '; PRAGMA user_version=1'))
    }
    check(one<{ user_version: number }>(db, 'PRAGMA user_version')?.user_version === 1 &&
      one<{ journal_mode: string }>(db, 'PRAGMA journal_mode')?.journal_mode === 'wal', 'UNSUPPORTED_STORE')
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

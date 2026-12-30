import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { chainSchema, check, Continuity, database, isolatedChange, one, transaction, type Protection, type StoreFile } from './sqlite.js'

type Role = 'host' | 'source' | 'receiver'

type Queue = 'pending' | 'pauses'
type QueueEdit = Queue | 'retain' | 'upgrade'
type Seals = Record<Queue, string> & { clock?: number }

// The clock belongs to host decisions alone. A stop or a receipt transfer
// must neither bless a regressed clock nor depend on a working time source.
function clockFloor(db: DatabaseSync) {
  const rows = db.prepare('SELECT last FROM clock LIMIT 2').all()
  const last = rows[0]?.last
  check(rows.length === 1 && typeof last === 'number' && Number.isSafeInteger(last) && last >= 0, 'CLOCK_MISMATCH')
  return last
}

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
  return {
    pending: queueSeal(db, role, 'pending'), pauses: role === 'source' ? queueSeal(db, role, 'pauses') : '-',
    ...(role === 'host' ? { clock: clockFloor(db) } : {})
  }
}
function encode(seals: Seals) {
  const fields = [randomUUID(), seals.pending, seals.pauses]
  if (seals.clock !== undefined) fields.push(String(seals.clock))
  return fields.join(':')
}
function decode(stamp: string, role: Role): Seals {
  const fields = stamp.split(':')
  const [, pending, pauses, time] = fields
  const valid = (v: string) => /^[0-9a-f]{64}$/.test(v)
  check((fields.length === 3 || (fields.length === 4 && role === 'host')) && pending && valid(pending) && pauses &&
    (role === 'source' ? valid(pauses) : pauses === '-'), 'INVALID_QUEUE_STAMP')
  if (time === undefined) return { pending, pauses }
  const clock = Number(time)
  check(Number.isSafeInteger(clock) && clock >= 0 && String(clock) === time, 'INVALID_QUEUE_STAMP')
  return { pending, pauses, clock }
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
  let intact = !kind || seals[kind] === queueSeal(db, role, kind)
  check(intact || edit === 'retain', 'QUEUE_MISMATCH')
  return {
    upgrade, encode: () => encode(seals),
    // On a damaged destination the interrupted prefix may now be followed
    // by new arrivals. Only the exact old set can return us to normal
    // append mode. An intact queue never re-hashes individual additions.
    afterInsert() {
      if (!intact && kind) intact = queueSeal(db, role, kind) === seals[kind]
    },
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

export class SimulationStore {
  readonly db: StoreFile
  readonly #progress: Continuity
  readonly #role: Role
  readonly fresh: boolean
  constructor(dir: string, role: Role, schema: string, initialize: boolean) {
    this.#role = role
    const name = role + '.sqlite'
    const fresh = !existsSync(join(dir, name))
    this.fresh = fresh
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
    this.db = database(dir, name, schema + ';' + chainSchema, initialize, role === 'source' ? 3 : role === 'host' ? 4 : 2, role === 'host' ? 2 : undefined)
    try {
      const initial = fresh ? encode(baseline(this.db, role)) : ''
      if (fresh) transaction(this.db, () =>
        isolatedChange(this.db, 'INSERT INTO continuity VALUES(1,?,NULL)', initial))
      this.#progress = new Continuity(dir, this.db, initial, fresh, {
        name: 'simulation-progress.sqlite', slot: role
      })
      try {
        // Enroll the old UUID-only format once, under the role's writer
        // and after checking its independent progress. Never reset a seal.
        if (!fresh && legacyStamp(this.progress())) this.write(() => {}, 'upgrade')
      } catch (error) { this.#progress.close(); throw error }
    } catch (error) { this.db.close(); throw error }
  }
  verifyFiles() { this.#progress.verifyFiles() }
  snapshot<T>(read: (stamp: string) => T) { return this.#progress.snapshot(this.db, read) }
  #admitting = false
  progress() {
    // A final decision sees the original receiver snapshot. No result
    // has been staged yet and nested writes remain forbidden.
    return this.#admitting ? this.#progress.reserved(this.db) : this.snapshot(stamp => stamp)
  }
  accept(protect: Protection, fn: () => void, edit?: 'pending') {
    check(this.#role === 'receiver')
    this.#progress.write(this.db, fn, previous => queueChange(this.db, this.#role, previous, edit), commit => {
      this.#admitting = true
      try { protect(() => { this.#admitting = false; commit() }) }
      finally { this.#admitting = false }
    })
  }
  // Reserve write exclusion only. The protected receiver is the only
  // business store that changes while these two reservations are held.
  reserve(body: (seals: Seals) => void) {
    check(this.#role !== 'receiver')
    transaction(this.db, () => {
      const seals = decode(this.#progress.reserved(this.db), this.#role)
      this.checked('pending')
      if (this.#role === 'host') check(seals.clock === clockFloor(this.db), 'CLOCK_MISMATCH')
      body(seals)
    })
  }
  pendingSeal() {
    const tip = one<{ current: string }>(this.db, 'SELECT current FROM continuity WHERE singleton=1')
    check(tip, 'MISSING_CONTINUITY')
    return decode(tip.current, this.#role).pending
  }
  // Only the authority sampling time may advance its independently witnessed
  // floor. Carry the previous queue seal through this decision unchanged.
  decision<T>(sampled: () => number, fn: () => T) {
    check(this.#role === 'host')
    return this.#progress.write(this.db, fn, previous => {
      const seals = decode(previous, this.#role)
      const saved = clockFloor(this.db)
      check(seals.clock === undefined || seals.clock === saved, 'CLOCK_MISMATCH')
      return {
        // Enroll old three-field stamps even when time has not advanced.
        upgrade: seals.clock === undefined, encode: () => encode(seals),
        finish: () => {
          const last = clockFloor(this.db)
          check(last === sampled() && last >= saved, 'CLOCK_MISMATCH')
          seals.clock = last
        }
      }
    })
  }
  retain<T>(events: readonly T[], insert: (e: T) => boolean) {
    let revision: ReturnType<typeof queueChange>
    this.#progress.write(this.db, () => {
      for (const e of events) if (insert(e)) revision.afterInsert()
    }, previous => {
      revision = queueChange(this.db, this.#role, previous, 'retain')
      return revision
    })
  }
  write<T>(fn: () => T, edit?: Exclude<QueueEdit, 'retain'>) {
    return this.#progress.write(this.db, fn, previous => queueChange(this.db, this.#role, previous, edit))
  }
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

import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { digest } from '@kongbu0621/media-platform-specs'
import { freeze, key, syncResult } from './contract.js'
import type { PlannedTarget } from './contract.js'
import { receipt, type Receipt } from './events.js'
import { revision, settlement, type Adapter, type Delivery } from './execution.js'
import { bindReceiver } from './host.js'
import type { Sender } from './ports.js'
import { SimulationStore } from './queue.js'
import { all, check, directory, isolatedChange, one, transaction } from './sqlite.js'
export { SimulatedHost } from './host.js'
export type { HostOptions } from './host.js'

export interface Simulation {
  initialize?: boolean
  lost?: (delivery: Delivery) => boolean
  offline?: () => boolean
  accepted?: (delivery: Delivery, bytes: readonly Uint8Array[], signal: AbortSignal) => void | Promise<void>
  result?: (delivery: Delivery) => Partial<Receipt>
}

const schema = `CREATE TABLE hits(seq INTEGER PRIMARY KEY, op TEXT NOT NULL, id TEXT NOT NULL,
 subject TEXT NOT NULL, step TEXT NOT NULL, event TEXT, data TEXT NOT NULL) STRICT;
CREATE TABLE events(event TEXT PRIMARY KEY, data TEXT NOT NULL, seal TEXT NOT NULL,
 pending INTEGER NOT NULL CHECK(pending IN (0,1))) STRICT`
// Keep both orderings proportional to pending receipts, even when most
// events are already acknowledged. Existing v2 stores gain indexes only.
const pendingIndexes = [
  'receiver_pending ON events(pending,event) WHERE pending=1',
  'receiver_pending_rows ON events(pending) WHERE pending=1'
]
function missingIndex(db: DatabaseSync) {
  // SQLite drops IF NOT EXISTS from the stored CREATE statement. Match
  // the complete generated definition, including the partial predicate.
  const installed = new Set(all<{ sql: string }>(db, `SELECT sql FROM sqlite_schema
    WHERE type='index' AND tbl_name='events' AND name IN ('receiver_pending','receiver_pending_rows')`)
    .map(row => row.sql))
  return pendingIndexes.find(definition => !installed.has('CREATE INDEX ' + definition))
}
type EventRow = { event: string; data: string; seal: string; pending: number }
function decode(row: EventRow) {
  const e = receipt(JSON.parse(row.data))
  check(row.event === e.eventId && row.seal === digest(e), 'DAMAGED_SENDER')
  return e
}

/** Independent durable receiver. Every invocation is counted, even a duplicate. */
export class SimulatedPlatform implements Adapter, Sender {
  readonly #store: SimulationStore
  get #db() { return this.#store.db }
  readonly #options: Simulation
  constructor(path: string, options: Simulation = {}) {
    this.#options = options
    this.#store = new SimulationStore(directory(path), 'receiver', schema, options.initialize === true)
    try {
      if (missingIndex(this.#db)) transaction(this.#db, () => {
        for (const definition of pendingIndexes) this.#db.exec('CREATE INDEX IF NOT EXISTS ' + definition)
        const missing = missingIndex(this.#db)
        check(!missing, 'INVALID_RECEIVER_INDEX ' + missing)
      })
      bindReceiver(this, this.#store)
    } catch (error) {
      this.#store.close()
      throw error
    }
  }
  close() { this.#store.close() }
  describe(t: PlannedTarget) { return revision(t) }
  checkIdentity(t: PlannedTarget) { return t.stableAccountId }
  hits() {
    return all<{ data: string }>(this.#db, 'SELECT data FROM hits ORDER BY seq')
      .map(r => freeze(JSON.parse(r.data) as Delivery))
  }
  #record(e: Receipt, pending: boolean) {
    isolatedChange(this.#db, 'INSERT INTO events VALUES(?,?,?,?)', e.eventId, JSON.stringify(e), digest(e), Number(pending))
    check(syncResult(this.verify(e)) === true)
  }
  emit(raw: Receipt) { this.emitBatch([raw]) }
  /** Enqueue a burst in one witnessed transaction. Never call perform again. */
  emitBatch(raw: readonly Receipt[]) {
    const events = raw.map(e => receipt(e))
    if (!events.length) return
    this.#store.write(() => {
      for (const e of events) this.#record(e, true)
    }, 'pending')
  }
  #hit(d: Delivery, event: string | null) {
    isolatedChange(this.#db, 'INSERT INTO hits(op,id,subject,step,event,data) VALUES(?,?,?,?,?,?)',
      d.operationId, d.targetId, key(d), d.action.step, event, JSON.stringify(d))
  }
  async handoff(d: Delivery, bytes: readonly Uint8Array[], signal: AbortSignal) {
    signal.throwIfAborted()
    this.#store.write(() => this.#hit(d, null))
    await settlement(this.#options.accepted?.(d, bytes, signal), signal)
  }
  async perform(d: Delivery, bytes: readonly Uint8Array[], signal: AbortSignal) {
    signal.throwIfAborted()
    check(!syncResult(this.#options.offline?.()), 'OFFLINE')
    signal.throwIfAborted()
    const { platform, stableAccountId, targetId, operationId, action, contentDigest } = d
    const binding = { platform, stableAccountId, targetId, operationId, action }
    const final = action.step === 'FINAL_SUBMIT'
    const e = receipt({
      ...binding, schema: 'Receipt/v1', eventId: randomUUID(), source: 'local',
      observedAt: Date.now(), requestRef: operationId, evidenceDigest: digest(binding), revision: 1,
      status: final ? 'PUBLISHED' : action.step === 'DRAFT' ? 'DRAFTED' : 'UPLOADED',
      object: final ? null : { ...binding, contentDigest, remoteId: randomUUID(), expiresAt: Number.MAX_SAFE_INTEGER },
      workId: final ? randomUUID() : null, visibility: final ? d.target.input.fields.visibility! : null,
      ...syncResult(this.#options.result?.(d))
    })
    signal.throwIfAborted()
    const lost = syncResult(this.#options.lost?.(d)) === true
    signal.throwIfAborted()
    this.#store.write(() => {
      this.#hit(d, e.eventId)
      this.#record(e, !lost)
    }, 'pending')
    await settlement(this.#options.accepted?.(d, bytes, signal), signal)
    if (lost) throw Error('RESPONSE_LOST')
  }
  async lookup(d: Delivery, signal: AbortSignal) {
    signal.throwIfAborted()
    check(!syncResult(this.#options.offline?.()), 'OFFLINE')
    signal.throwIfAborted()
    const row = one<{ event: string | null }>(this.#db,
      'SELECT event FROM hits WHERE op=? AND id=? AND subject=? AND step=?',
      d.operationId, d.targetId, key(d), d.action.step)
    const event = row?.event
    if (event) this.#store.write(() =>
      isolatedChange(this.#db, 'UPDATE events SET pending=1 WHERE event=?', event), 'pending')
  }
  progress() { return this.#store.progress() }
  pending() {
    return this.#store.checked('pending', () =>
      all<EventRow>(this.#db, 'SELECT * FROM events WHERE pending=1 ORDER BY rowid').map(decode))
  }
  verify(e: Receipt) {
    const row = one<EventRow>(this.#db, 'SELECT * FROM events WHERE event=?', e.eventId)
    return !!row && digest(e) === digest(decode(row))
  }
  acknowledge(e: Receipt) { this.#acknowledge([e]) }
  acknowledgeBatch(events: readonly Receipt[]) { this.#acknowledge(events.map(e => receipt(e))) }
  #acknowledge(events: readonly Receipt[]) {
    if (!events.length) return
    this.#store.write(() => {
      for (const e of events) {
        check(syncResult(this.verify(e)) === true)
        isolatedChange(this.#db, 'UPDATE events SET pending=0 WHERE event=? AND pending=1', e.eventId)
        check(one(this.#db, 'SELECT 1 FROM events WHERE event=? AND pending=0', e.eventId))
      }
    }, 'pending')
  }
}

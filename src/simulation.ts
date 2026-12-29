import { provisionReceiver } from './custody.js'
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { digest } from '@kongbu0621/media-platform-specs'
import { content, freeze, key, syncResult } from './contract.js'
import type { PlannedTarget } from './contract.js'
import { receipt, type Receipt } from './events.js'
import { checkBorrow, receive, revision, settlement, type Adapter, type Delivery } from './execution.js'
import { bindReceiver } from './host.js'
import { checkReceipts, readBatch, type Sender } from './ports.js'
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
const receiverIndexes = [
  'receiver_pending ON events(pending,event) WHERE pending=1',
  'receiver_pending_rows ON events(pending) WHERE pending=1',
  // Deliberately non-unique. Count duplicate invocations but never choose
  // a winner from multiple hits when the original result is queried.
  'receiver_operation ON hits(op)',
  'receiver_event ON hits(event) WHERE event IS NOT NULL'
]
function missingIndex(db: DatabaseSync) {
  // SQLite drops IF NOT EXISTS from the stored CREATE statement. Match
  // the complete generated definition, including the partial predicate.
  const installed = new Set(all<{ sql: string }>(db, `SELECT sql FROM sqlite_schema
    WHERE type='index' AND tbl_name IN ('events','hits') AND sql IS NOT NULL`)
    .map(row => row.sql))
  return receiverIndexes.find(definition => !installed.has('CREATE INDEX ' + definition))
}
type EventRow = { event: string; data: string; seal: string; pending: number }
function decode(row: EventRow) {
  const e = receipt(JSON.parse(row.data))
  check(row.event === e.eventId && row.seal === digest(e), 'DAMAGED_SENDER')
  return e
}

// A callback may supply an outcome, never redirect the result to a
// different delivery. Direct responses and lost-response lookup agree.
function matches(d: Delivery, e: Receipt) {
  return e.operationId === d.operationId && e.targetId === d.targetId && key(e) === key(d) &&
    digest(e.action) === digest(d.action) && (!e.object || e.object.contentDigest === d.contentDigest)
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
        for (const definition of receiverIndexes) this.#db.exec('CREATE INDEX IF NOT EXISTS ' + definition)
        const missing = missingIndex(this.#db)
        check(!missing, 'INVALID_RECEIVER_INDEX ' + missing)
      })
      provisionReceiver(this.#store)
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
    check(this.#bound(e))
  }
  emit(raw: Receipt) { this.emitBatch([raw]) }
  /** Enqueue a burst in one witnessed transaction. Never call perform again. */
  emitBatch(raw: readonly Receipt[]) {
    const events = readBatch(raw, receipt)
    if (!events.length) return
    this.#store.write(() => {
      for (const e of events) this.#record(e, true)
    }, 'pending')
  }
  #hit(d: Delivery, event: string | null) {
    check(!one(this.#db, 'SELECT 1 FROM hits WHERE op=? LIMIT 1', d.operationId), 'RECEIVER_REPLAY')
    isolatedChange(this.#db, 'INSERT INTO hits(op,id,subject,step,event,data) VALUES(?,?,?,?,?,?)',
      d.operationId, d.targetId, key(d), d.action.step, event, JSON.stringify(d))
  }
  #accept(attempt: ReturnType<typeof receive>, bytes: readonly Uint8Array[], write: () => void,
    edit?: 'pending') {
    const snapshot = attempt.snapshot(bytes)
    this.#store.accept(commit => attempt.confirm({ receiver: this, commit }), write, edit)
    return snapshot
  }
  async handoff(d: Delivery, bytes: readonly Uint8Array[], signal: AbortSignal) {
    const attempt = receive(signal, 'handoff', d)
    d = attempt.delivery
    const snapshot = this.#accept(attempt, bytes, () => this.#hit(d, null))
    await settlement(this.#options.accepted?.(d, snapshot, signal), signal)
  }
  async perform(d: Delivery, bytes: readonly Uint8Array[], signal: AbortSignal) {
    const attempt = receive(signal, 'perform', d)
    d = attempt.delivery
    check(!syncResult(this.#options.offline?.()), 'OFFLINE')
    checkBorrow(signal)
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
    checkBorrow(signal)
    check(matches(d, e), 'RESULT_MISMATCH')
    const lost = syncResult(this.#options.lost?.(d)) === true
    const snapshot = this.#accept(attempt, bytes, () => {
      this.#hit(d, e.eventId)
      this.#record(e, !lost)
    }, 'pending')
    await settlement(this.#options.accepted?.(d, snapshot, signal), signal)
    if (lost) throw Error('RESPONSE_LOST')
  }
  async lookup(d: Delivery, signal: AbortSignal) {
    const attempt = receive(signal, 'lookup', d)
    d = attempt.delivery
    check(!syncResult(this.#options.offline?.()), 'OFFLINE')
    // A receipt may be independently valid yet belong to another subject.
    // Follow the original hit and check the full correlation before making
    // anything pending, under the same writer as the queue seal.
    this.#accept(attempt, [], () => {
      const hits = all<{ id: string; subject: string; step: string; event: string | null; data: string }>(this.#db,
        'SELECT id,subject,step,event,data FROM hits WHERE op=? LIMIT 2', d.operationId)
      const [hit] = hits
      if (!hit) return
      check(hits.length === 1 && hit.id === d.targetId && hit.subject === key(d) &&
        hit.step === d.action.step, 'LOOKUP_MISMATCH')
      // The index and event can agree while the actual delivery differs
      // in content, prior objects or target. Check it before either path.
      let saved: string
      try { saved = digest(JSON.parse(hit.data)) }
      catch (cause) { throw new Error('LOOKUP_MISMATCH', { cause }) }
      check(saved === digest(d), 'LOOKUP_MISMATCH')
      if (d.action.step === 'HANDOFF') {
        check(hit.event === null, 'LOOKUP_MISMATCH')
        return
      }
      const row = one<EventRow>(this.#db, 'SELECT * FROM events WHERE event=?', hit.event)
      check(row, 'LOOKUP_MISMATCH')
      const e = decode(row)
      check(matches(d, e), 'LOOKUP_MISMATCH')
      isolatedChange(this.#db, 'UPDATE events SET pending=1 WHERE event=?', e.eventId)
    }, 'pending')
  }
  progress() { return this.#store.progress() }
  pending() {
    return this.#store.checked('pending', () =>
      all<EventRow>(this.#db, 'SELECT * FROM events WHERE pending=1 ORDER BY rowid').map(decode))
  }
  verify(e: Receipt) {
    // Separate recording a fact from using it as proof. Distinct receipt
    // IDs can still be two invocations of one operation on a prior build.
    return this.#bound(e) && !one(this.#db,
      'SELECT 1 FROM hits WHERE op=? LIMIT 1 OFFSET 1', e.operationId)
  }
  #bound(e: Receipt) {
    // Older queues may contain a valid envelope for a different hit.
    // Standalone observations from emit() legitimately have no hit.
    const rows = all<EventRow & { seq: number | null; op: string; id: string; subject: string; step: string; delivery: string }>(
      this.#db, `SELECT e.*,h.seq,h.op,h.id,h.subject,h.step,h.data AS delivery FROM events e
        LEFT JOIN hits h ON h.event=e.event WHERE e.event=? LIMIT 2`, e.eventId)
    const [row] = rows
    if (!row || rows.length !== 1 || digest(e) !== digest(decode(row))) return false
    if (row.seq === null) return true
    const sent = JSON.parse(row.delivery) as Delivery
    return row.op === e.operationId && row.id === e.targetId && row.subject === key(e) &&
      row.step === e.action.step && row.step !== 'HANDOFF' && matches(sent, e) &&
      sent.contentDigest === content(sent.target, sent.action)
  }
  acknowledge(e: Receipt) { this.#acknowledge([e]) }
  acknowledgeBatch(events: readonly Receipt[]) { this.#acknowledge(readBatch(events, receipt)) }
  #acknowledge(events: readonly Receipt[]) {
    checkReceipts(this.#store,events)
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

import type { DatabaseSync } from 'node:sqlite'
import { digest } from '@kongbu0621/media-platform-specs'
import { content, copy, exact, freeze, hash, id, integer, key, requireThat } from './contract.js'
import type { Action, RemoteObject, TargetKey } from './contract.js'
import { appendVersion, asset, ensureBindings, forget, issued, original, receiptCommands, settle, verifyObservation, verifySaved } from './ledger.js'
import { contradictsDelivery, include, negative, ordering, stages, type Evidence } from './state.js'
import type { Operation, Original, Status } from './ledger.js'
import { all, change, check, one } from './sqlite.js'

export type Result = Exclude<Status, 'QUEUED' | 'HANDOFF_PENDING' | 'HANDOFF' | 'IN_FLIGHT' | 'CANCELLED'>
export interface Receipt extends TargetKey {
  schema: 'Receipt/v1'
  eventId: string
  source: string
  targetId: string
  operationId: string
  action: Action
  requestRef: string
  evidenceDigest: string
  observedAt: number
  revision: number | null
  status: Result
  workId: string | null
  visibility: string | null
  object: RemoteObject | null
}

export function receipt(input: Receipt): Receipt {
  const e = copy(input)
  exact(e, 'schema eventId source platform stableAccountId targetId operationId action requestRef evidenceDigest observedAt revision status workId visibility object')
  requireThat(e.schema === 'Receipt/v1' && [...stages, 'UPLOADED', 'DRAFTED', 'REJECTED', 'NOT_SENT', 'UNKNOWN'].includes(e.status), 'INVALID_RECEIPT')
  for (const s of [e.eventId, e.source, e.targetId, e.operationId, e.requestRef]) id(s)
  key(e)
  exact(e.action, 'step slot partId offset length')
  hash(e.evidenceDigest)
  integer(e.observedAt)
  if (e.revision !== null) integer(e.revision)
  if (e.workId !== null) id(e.workId)
  if (e.visibility !== null) id(e.visibility)
  requireThat(e.status !== 'PUBLISHED' || !!e.workId, 'NO_WORK_ID')
  const final = ['FINAL_SUBMIT', 'HANDOFF'].includes(e.action.step)
  requireThat((final || (!stages.includes(e.status) && !e.workId && !e.visibility)) &&
    (!negative(e.status) || !e.workId), 'WRONG_RESULT')
  if (e.status === 'UPLOADED' || e.status === 'DRAFTED') {
    const ref = e.object
    requireThat(ref && !final && (e.status === 'DRAFTED') === (e.action.step === 'DRAFT'), 'WRONG_OBJECT')
    exact(ref, 'platform stableAccountId targetId operationId remoteId expiresAt action contentDigest')
    requireThat(ref.targetId === e.targetId && key(ref) === key(e) && ref.operationId === e.operationId &&
      digest(ref.action) === digest(e.action), 'WRONG_OBJECT')
    hash(ref.contentDigest)
    id(ref.remoteId)
    integer(ref.expiresAt)
  } else requireThat(e.object === null, 'UNEXPECTED_OBJECT')
  return freeze(e)
}

interface Snapshot {
  original: Original
  operations: Map<string, Operation>
  evidence: Map<string, Evidence>
}

// These maps never survive a SQLite write transaction. They index checked
// facts, not permissions. No host callbacks occur between loading a target
// and checking its final durable state.
export function observeBatch(db: DatabaseSync, events: readonly Receipt[]): Receipt[] {
  check(db.isTransaction, 'NO_TRANSACTION')
  const { commands, readback } = receiptCommands(db)
  const targets = new Map<string, Snapshot>()
  const firstWork = new Map<string, Receipt>()
  const disputes = new Set<string>()
  let ready = false

  function load(id: string): Snapshot {
    const cached = targets.get(id)
    if (cached) return cached
    const o = original(db, id, commands)
    const operations = new Map(o.state.operations.map(op => [op.operationId, op]))
    const evidence = new Map<string, Evidence>()
    for (const e of o.observations)
      evidence.set(e.operationId, include(evidence.get(e.operationId) ?? {}, e))
    const snapshot = { original: o, operations, evidence }
    targets.set(id, snapshot)
    return snapshot
  }

  // The first mention of a work checks both historical indexes and fences
  // all previous owners on conflict. Further mentions by any other operation
  // collide with that first one, so the index need not scan the growing run.
  function collisions(e: Receipt): { id: string }[] {
    if (e.workId === null) return []
    const work = JSON.stringify([key(e), e.workId])
    const first = firstWork.get(work)
    if (first) return first.operationId === e.operationId ? [] : [{ id: first.targetId }]
    firstWork.set(work, e)
    return all<{ id: string }>(db,
      `SELECT id FROM observations WHERE subject=? AND work=? AND op<>?
       UNION SELECT id FROM observation_bindings WHERE subject=? AND work=? AND op<>?`,
      key(e), e.workId, e.operationId, key(e), e.workId, e.operationId)
  }

  function dispute(event: string, affected: Original[]) {
    const ids = new Set<string>()
    for (const o of affected) {
      const group = JSON.stringify([key(o.state), asset(o)])
      if (disputes.has(group)) continue
      disputes.add(group)
      for (const r of all<{ id: string }>(db, 'SELECT id FROM targets WHERE subject=? AND asset=?', key(o.state), asset(o)))
        ids.add(r.id)
    }
    for (const target of ids) {
      const t = load(target).original.state
      if (!t.disputed) {
        change(db, "INSERT INTO decisions VALUES(?,'DISPUTE',?,?)", target, t.version + 1, event)
        t.disputed = true
        appendVersion(db, t)
      }
    }
  }

  function observe(e: Receipt): boolean {
    if (!one(db, 'SELECT 1 FROM actions WHERE id=? AND op=?', e.targetId, e.operationId)) return false
    // Keep unmatched originals in the inbox. Only correlation failures on
    // initial load are deferrable. A write error aborts the entire batch.
    let snapshot: Snapshot
    try { snapshot = load(e.targetId) }
    catch (error) {
      if (error instanceof Error && ['COMMAND_MISMATCH', 'HISTORY_MISMATCH', 'ACTION_MISMATCH', 'NOT_FOUND'].includes(error.message)) return false
      throw error
    }
    const { original: o, operations, evidence } = snapshot
    const t = o.state
    const op = operations.get(e.operationId)
    if (!op || key(t) !== key(e) || digest(op.action) !== digest(e.action) ||
      (e.object && e.object.contentDigest !== content(o.target, op.action))) return false
    if (!ready) {
      ensureBindings(db)
      ready = true
    }
    if (one(db, 'SELECT 1 FROM observations WHERE event=?', e.eventId)) {
      verifyObservation(db, e)
      return true
    }
    const previous = evidence.get(e.operationId) ?? {}
    const order = ordering(op, e, previous)
    const others = collisions(e)
    const identity = [e.eventId, e.targetId, e.operationId, key(e), e.workId]
    const seal = digest(e)
    change(db, 'INSERT INTO observations VALUES(?,?,?,?,?,?,?)', ...identity, JSON.stringify(e), seal)
    change(db, 'INSERT INTO observation_bindings VALUES(?,?,?,?,?,?)', ...identity, seal)
    o.observations.push(e)
    evidence.set(e.operationId, include(previous, e))
    if (others.length || order === 'dispute' || contradictsDelivery(op, e) || t.disputed) {
      dispute(e.eventId, [o, ...others.map(r => load(r.id).original)])
    } else if (order === 'advance' && issued(t) === op) {
      if (e.status === 'PUBLISHED' && op.status !== 'PUBLISHED') {
        change(db, 'INSERT INTO proofs VALUES(?,?,?,?)', op.operationId, key(t), e.workId, e.eventId)
      }
      if (e.object && !op.latest?.object) t.objects.push(e.object)
      op.latest = e
      settle(db, t, e.status)
      forget(db, t.targetId)
      appendVersion(db, t)
    }
    verifyObservation(db, e)
    check(one(db, `SELECT 1 FROM observation_bindings
      WHERE event=? AND id=? AND op=? AND subject=? AND work IS ? AND seal=?`, ...identity, seal),
      'INCOMPLETE_EVIDENCE_INDEX')
    return true
  }

  const accepted = uniqueReceipts(events).filter(observe)
  for (const { original } of targets.values())
    verifySaved(db, original.state, readback, original.observations)
  return accepted
}

// A producer can replay an exact envelope within the same snapshot. Its
// event ID has one disposition and requires only one acknowledgment.
export function uniqueReceipts(events: readonly Receipt[]): Receipt[] {
  const unique = new Map<string, Receipt>()
  for (const e of events) {
    const prior = unique.get(e.eventId)
    if (prior) check(digest(prior) === digest(e), 'OBSERVATION_MISMATCH')
    else unique.set(e.eventId, e)
  }
  return [...unique.values()]
}

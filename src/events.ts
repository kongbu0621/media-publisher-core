import type { DatabaseSync } from 'node:sqlite'
import { digest } from '@kongbu0621/media-platform-specs'
import { content, copy, exact, freeze, hash, id, integer, key, requireThat } from './contract.js'
import type { Action, RemoteObject, TargetKey } from './contract.js'
import { asset, ensureBindings, forget, issued, original, save, settle, verifyObservation } from './ledger.js'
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
const stages: Result[] = ['ACCEPTED', 'SCHEDULED', 'REVIEWING', 'PUBLISHED']
const negative = (status: Status) => status === 'NOT_SENT' || status === 'REJECTED'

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

type Order = 'old' | 'advance' | 'dispute'

function older(e: Receipt, old: Receipt) {
  return old.revision !== null && e.revision !== null && e.revision < old.revision
}

// Inconclusive polls are evidence of uncertainty, not newer platform facts.
// Only a definite negative can release protection. It must supersede every
// outstanding unknown and cannot erase a known remote work or object.
function negativeOrder(e: Receipt, old: Receipt | null, history: Receipt[]): Order {
  if (old && older(e, old)) return 'old'
  if (history.some(item => item.workId || item.object)) return 'dispute'
  if (old?.status === 'UNKNOWN') {
    return history.every(item => item.status !== 'UNKNOWN' || older(item, e)) ? 'advance' : 'dispute'
  }
  if (!old) return 'advance'
  return negative(old.status) ? progression(old, e) : 'dispute'
}

// Compare revisions only between actual outcomes. A stale positive still
// contradicts an earlier release, including a predecessor's transfer.
function progression(old: Receipt, e: Receipt): Order {
  if (older(e, old)) return 'old'
  if (old.status === e.status && old.workId === e.workId && old.visibility === e.visibility) {
    return e.revision !== null && (old.revision === null || e.revision > old.revision) ? 'advance' : 'old'
  }
  if (e.revision === null || old.revision === null || old.revision === e.revision ||
    stages.indexOf(e.status) < stages.indexOf(old.status)) return 'dispute'
  return 'advance'
}

function ordering(op: Operation, e: Receipt, history: Receipt[]): Order {
  const old = op.latest
  if (history.some(item => item.workId && e.workId && item.workId !== e.workId)) return 'dispute'
  if (old?.object && e.object && digest(old.object) !== digest(e.object)) return 'dispute'
  if (negative(e.status)) return negativeOrder(e, old, history)

  if (e.status === 'UNKNOWN') {
    if (negative(op.status)) {
      // The negative may already have enabled a successor. It must
      // outrank this poll regardless of which event arrived first.
      // A local non-delivery attestation has no remote revision.
      if (e.workId || (old && !older(e, old))) return 'dispute'
      return 'old'
    }
    if (!old) return 'advance'
    if (old.status !== 'UNKNOWN') return 'old'
    // Missing identifiers on a poll do not contradict more complete
    // evidence. The history check above still rejects distinct works.
    return e.revision !== null && (old.revision === null || e.revision > old.revision) ? 'advance' : 'old'
  }

  if (negative(op.status)) return 'dispute'
  if (!old || old.status === 'UNKNOWN') {
    // A previous negative could have been retained as stale. Do not count
    // an equally old or unordered contradictory positive as verified.
    return history.some(item => negative(item.status) && !older(item, e)) ? 'dispute' : 'advance'
  }
  return progression(old, e)
}

function dispute(db: DatabaseSync, event: string, affected: Original[]) {
  const ids = new Set<string>()
  for (const o of affected) {
    for (const r of all<{ id: string }>(db, 'SELECT id FROM targets WHERE subject=? AND asset=?', key(o.state), asset(o)))
      ids.add(r.id)
  }
  for (const target of ids) {
    const t = original(db, target).state
    if (!t.disputed) {
      change(db, "INSERT INTO decisions VALUES(?,'DISPUTE',?,?)", target, t.version + 1, event)
      t.disputed = true
      save(db, t)
    }
  }
  for (const target of ids) check(original(db, target).state.disputed, 'INCOMPLETE_DISPUTE')
}

// false leaves an unmatched original in the host inbox. A duplicate is
// acknowledged only after re-reading its exact durable disposition.
export function observe(db: DatabaseSync, e: Receipt): boolean {
  if (!one(db, 'SELECT 1 FROM actions WHERE id=? AND op=?', e.targetId, e.operationId)) return false
  // A known subject with a temporarily missing original remains pinned
  // in the host. Storage failures or failed post-write checks must escape.
  let o: Original
  try { o = original(db, e.targetId) }
  catch (error) {
    if (error instanceof Error && ['COMMAND_MISMATCH', 'HISTORY_MISMATCH', 'ACTION_MISMATCH', 'NOT_FOUND'].includes(error.message)) return false
    throw error
  }
  const t = o.state
  const op = t.operations.find(a => a.operationId === e.operationId)
  if (!op || key(t) !== key(e) || digest(op.action) !== digest(e.action) ||
    (e.object && e.object.contentDigest !== content(o.target, op.action))) return false
  ensureBindings(db)
  if (one(db, 'SELECT 1 FROM observations WHERE event=?', e.eventId)) {
    verifyObservation(db, e)
    return true
  }
  const order = ordering(op, e, o.observations.filter(row => row.operationId === e.operationId))
  const others = e.workId === null ? [] : all<{ id: string }>(db,
    `SELECT id FROM observations WHERE subject=? AND work=? AND op<>?
     UNION SELECT id FROM observation_bindings WHERE subject=? AND work=? AND op<>?`,
    key(e), e.workId, e.operationId, key(e), e.workId, e.operationId)
  const identity = [e.eventId, e.targetId, e.operationId, key(e), e.workId]
  const seal = digest(e)
  change(db, 'INSERT INTO observations VALUES(?,?,?,?,?,?,?)', ...identity, JSON.stringify(e), seal)
  change(db, 'INSERT INTO observation_bindings VALUES(?,?,?,?,?,?)', ...identity, seal)
  const impossible = (!op.permit && op.action.step !== 'HANDOFF' || op.status === 'NOT_SENT') &&
    !negative(e.status) && (e.status !== 'UNKNOWN' || !!e.workId)
  if (others.length || order === 'dispute' || impossible || t.disputed) {
    dispute(db, e.eventId, [o, ...others.map(r => original(db, r.id))])
  } else if (order === 'advance' && issued(t) === op) {
    if (e.status === 'PUBLISHED' && op.status !== 'PUBLISHED') {
      change(db, 'INSERT INTO proofs VALUES(?,?,?,?)', op.operationId, key(t), e.workId, e.eventId)
    }
    if (e.object && !op.latest?.object) t.objects.push(e.object)
    op.latest = e
    settle(db, t, e.status)
    forget(db, t.targetId)
    save(db, t)
  }
  verifyObservation(db, e)
  check(one(db, `SELECT 1 FROM observation_bindings
    WHERE event=? AND id=? AND op=? AND subject=? AND work IS ? AND seal=?`, ...identity, seal),
    'INCOMPLETE_EVIDENCE_INDEX')
  return true
}

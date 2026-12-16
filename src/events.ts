import type { DatabaseSync } from 'node:sqlite'
import { digest } from '@kongbu0621/media-platform-specs'
import { content, copy, exact, freeze, hash, id, integer, key, requireThat } from './contract.js'
import type { Action, RemoteObject, TargetKey } from './contract.js'
import { asset, forget, issued, original, save, settle } from './ledger.js'
import type { Original, Status } from './ledger.js'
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

function ordering(old: Receipt, e: Receipt): 'old' | 'advance' | 'dispute' {
  if (old.workId && e.workId && old.workId !== e.workId) return 'dispute'
  if (old.object && e.object && digest(old.object) !== digest(e.object)) return 'dispute'
  if (e.status === 'UNKNOWN') return 'old'
  if (old.status === 'UNKNOWN') return 'advance'
  if (negative(old.status) !== negative(e.status)) return 'dispute'
  if (old.revision !== null && e.revision !== null && e.revision < old.revision) return 'old'
  if (old.status === e.status && old.workId === e.workId && old.visibility === e.visibility) {
    // Keep the latest revision even if its visible effect has not changed.
    return e.revision !== null && (old.revision === null || e.revision > old.revision) ? 'advance' : 'old'
  }
  if (e.revision === null || old.revision === null || old.revision === e.revision ||
    stages.indexOf(e.status) < stages.indexOf(old.status)) return 'dispute'
  return 'advance'
}

function dispute(db: DatabaseSync, affected: Original[]) {
  const ids = new Set<string>()
  for (const o of affected) {
    for (const r of all<{ id: string }>(db, 'SELECT id FROM targets WHERE subject=? AND asset=?', key(o.state), asset(o)))
      ids.add(r.id)
  }
  for (const target of ids) {
    const t = original(db, target).state
    if (!t.disputed) {
      t.disputed = true
      save(db, t)
    }
  }
  for (const target of ids) check(original(db, target).state.disputed, 'INCOMPLETE_DISPUTE')
}

function verifyObservation(db: DatabaseSync, e: Receipt) {
  const row = one<{ body: string; seal: string }>(db,
    'SELECT body,seal FROM observations WHERE event=? AND id=? AND op=? AND subject=? AND work IS ?',
    e.eventId, e.targetId, e.operationId, key(e), e.workId)
  check(row && row.seal === digest(e) && digest(JSON.parse(row.body)) === row.seal, 'MISSING_OBSERVATION')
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
  if (one(db, 'SELECT 1 FROM observations WHERE event=?', e.eventId)) {
    verifyObservation(db, e)
    return true
  }
  const others = all<{ id: string }>(db, `SELECT DISTINCT id FROM observations WHERE subject=? AND
    ((work IS NOT NULL AND work=? AND op<>?) OR (op=? AND work IS NOT NULL AND ? IS NOT NULL AND work<>?))`,
    key(e), e.workId, e.operationId, e.operationId, e.workId, e.workId)
  change(db, 'INSERT INTO observations VALUES(?,?,?,?,?,?,?)', e.eventId, e.targetId, e.operationId, key(e),
    e.workId, JSON.stringify(e), digest(e))
  const order = op.latest ? ordering(op.latest, e) : 'advance'
  const impossible = (!op.permit && op.action.step !== 'HANDOFF' || op.status === 'NOT_SENT') &&
    !negative(e.status) && e.status !== 'UNKNOWN'
  if (others.length || order === 'dispute' || impossible || t.disputed) {
    dispute(db, [o, ...others.map(r => original(db, r.id))])
  } else if (order === 'advance' && issued(t) === op) {
    if (e.status === 'PUBLISHED' && op.status !== 'PUBLISHED') {
      change(db, 'INSERT INTO proofs VALUES(?,?,?,?)', op.operationId, key(t), e.workId, e.eventId)
    }
    if (e.object && !op.latest?.object) t.objects.push(e.object)
    op.latest = e
    settle(t, e.status)
    forget(db, t.targetId)
    save(db, t)
  }
  verifyObservation(db, e)
  return true
}

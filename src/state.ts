// Pure transitions and decisions. This module never accesses a store or a port.
import { digest } from '@kongbu0621/media-platform-specs'
import { currentDraftScope, currentMedia, key, requireThat } from './contract.js'
import type { Continuation, PlannedTarget } from './contract.js'
import type { Receipt, Result } from './events.js'
import type { Operation, Original, Status, TargetState, TargetView } from './ledger.js'

export function issued(t: TargetState) {
  return t.operations.at(-1)
}

// Disputes fence the whole chain. Lookup needs this target's own
// permitted operation. A handoff records permission at claim time.
export function lookupCandidate(t: TargetState) {
  const op = issued(t)
  return op && (op.permit || op.action.step === 'HANDOFF') ? op : undefined
}

export function nextAction(o: Original): TargetView['next'] {
  const t = o.state
  if (t.disputed || ['HANDOFF', 'UNKNOWN', 'IN_FLIGHT', 'REVIEWING', 'ACCEPTED', 'SCHEDULED'].includes(t.state))
    return 'VERIFY_ONLY'
  if (t.stopped) return 'NONE'
  if (t.state === 'HANDOFF_PENDING') return 'HANDOFF'
  return ['QUEUED', 'UPLOADED', 'DRAFTED'].includes(t.state) &&
    t.operations.length < o.target.steps.length ? 'RUN' : 'NONE'
}

export function project(o: Original): Pick<TargetView, 'next' | 'verified' | 'effect'> {
  const t = o.state
  const latest = issued(t)?.latest
  const verified = !t.disputed && t.state === 'PUBLISHED'
  const effect = !verified || !latest?.visibility ? 'UNVERIFIED' :
    latest.visibility === o.target.input.fields.visibility ? 'MATCH' : 'MISMATCH'
  // Historical integrity and eligibility to start another write are distinct.
  // A change of detector policy cannot revoke readback or evidence lookup.
  let next = nextAction(o)
  if ((next === 'RUN' || next === 'HANDOFF') &&
    (!currentDraftScope(o.target) || !currentMedia(o.command, o.target))) next = 'NONE'
  if (next === 'VERIFY_ONLY' && !lookupCandidate(t)) next = 'NONE'
  return { verified, effect, next }
}

export function stoppedState(t: TargetState) {
  return !t.objects.length ? 'CANCELLED' :
    t.objects.at(-1)?.action.step === 'DRAFT' ? 'DRAFTED' : 'UPLOADED'
}

// A local decision may only attest no delivery before a permit was issued.
// An abandoned attempt without a live owner stays protected as unknown.
export function stopping(t: TargetState, owned: boolean): Status {
  const op = issued(t)
  if (!op) return stoppedState(t)
  if (op.status === 'IN_FLIGHT' && !op.permit) return owned ? 'NOT_SENT' : 'UNKNOWN'
  return t.state
}

export function transferable(old: Original, target: PlannedTarget, video: string, prior: Continuation) {
  const t = old.state
  // A new cover can replace an already uploaded one. Never reuse it
  // for the new bytes, drop an existing draft, or restart the video.
  const replaced = target.files[1] && old.target.files[1] &&
    target.files[1].sha256 !== old.target.files[1].sha256
  const reusable = replaced ? t.objects.filter(obj => obj.action.slot !== 2) : t.objects
  requireThat(t.stopped && key(t) === key(target) && !t.disputed && !old.releaseConflict &&
    video === old.command.plan.video.sha256 &&
    ['CANCELLED', 'NOT_SENT', 'REJECTED', 'UPLOADED', 'DRAFTED'].includes(t.state) &&
    !t.operations.some(op => op.action.step === 'HANDOFF') &&
    (!t.objects.length || digest(target.input.profile.selector) === digest(old.target.input.profile.selector)) &&
    digest(reusable) === digest(prior.reuse), 'TRANSFER_BLOCKED')
}

export const stages: Result[] = ['ACCEPTED', 'SCHEDULED', 'REVIEWING', 'PUBLISHED']
export const negative = (status: Status) => status === 'NOT_SENT' || status === 'REJECTED'

// Build once from all checked originals for this operation. A missing revision
// is incomparable, so it remains a blocker even after more recent observations.
export interface Evidence {
  work?: string
  mixed?: boolean
  remote?: boolean
  confirmation?: Receipt
  unknown?: Receipt
  negative?: Receipt
}
export function include(facts: Evidence, e: Receipt): Evidence {
  const next = { ...facts }
  if (e.workId || e.object) next.remote = true
  if (e.object && e.revision !== null && (!next.confirmation || older(next.confirmation, e)))
    next.confirmation = e
  if (e.workId) {
    if (next.work && next.work !== e.workId) next.mixed = true
    next.work = e.workId
  }
  const kind = e.status === 'UNKNOWN' ? 'unknown' : negative(e.status) ? 'negative' : undefined
  if (kind) {
    const prev = next[kind]
    if (!prev || e.revision === null || older(prev, e)) next[kind] = e
  }
  return next
}

type Order = 'old' | 'advance' | 'dispute'

function older(e: Receipt, old: Receipt) {
  return old.revision !== null && e.revision !== null && e.revision < old.revision
}

// Inconclusive polls are evidence of uncertainty, not newer platform facts.
// Only a definite negative can release protection. It must supersede every
// outstanding unknown and cannot erase a known remote work or object.
function negativeOrder(e: Receipt, old: Receipt | null, history: Evidence): Order {
  if (old && older(e, old)) return 'old'
  // Later steps freeze the earlier operation's projection. A subsequent
  // confirmation of that same object can still date a stale denial.
  const confirmation = history.confirmation
  if (old?.object && confirmation && older(e, confirmation) &&
    digest(old.object) === digest(confirmation.object)) return 'old'
  if (history.remote) return 'dispute'
  // A local NOT_SENT has no selected receipt. Earlier inconclusive
  // polls are still evidence when the first platform denial arrives.
  if (old?.status === 'UNKNOWN' || !old) {
    return !history.unknown || older(history.unknown, e) ? 'advance' : 'dispute'
  }
  return negative(old.status) ? progression(old, e) : 'dispute'
}

// Older ledgers could select a stale denial after local NOT_SENT. Recheck
// only the denial that first replaced that local fact. A subsequent receipt
// cannot retroactively justify a transfer made under conflicting evidence.
export function releaseConflict(history: Receipt[], op: string, denial: string) {
  let facts: Evidence = {}
  for (const e of history) {
    if (e.operationId !== op) continue
    if (e.eventId === denial) return negativeOrder(e, null, facts) === 'dispute'
    facts = include(facts, e)
  }
  return true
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

export function ordering(op: Operation, e: Receipt, history: Evidence): Order {
  const old = op.latest
  if (e.workId && (history.mixed || history.work && history.work !== e.workId)) return 'dispute'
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
    return history.negative && !older(history.negative, e) ? 'dispute' : 'advance'
  }
  return progression(old, e)
}

export function contradictsDelivery(op: Operation, e: Receipt): boolean {
  return (!op.permit && op.action.step !== 'HANDOFF' || op.status === 'NOT_SENT') &&
    !negative(e.status) && (e.status !== 'UNKNOWN' || !!e.workId)
}

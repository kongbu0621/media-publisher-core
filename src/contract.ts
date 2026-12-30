import { isPromise } from 'node:util/types'
import { digest } from '@kongbu0621/media-platform-specs'
import type { Asset, Decision } from '@kongbu0621/media-platform-specs'
import { isEvidenceEnvelope, validateEvidence, evidenceContract } from '@kongbu0621/media-quality-core/evidence'
import { coverConflicts, coverContext, forDelivery, plan as preview, type Target } from './preview.js'
import { only } from './preview-data.js'

export interface TargetKey { platform: string; stableAccountId: string }
export type Mode = 'DIRECT' | 'STAGED' | 'MANUAL'
export type Step = 'UPLOAD' | 'UPLOAD_PART' | 'DRAFT' | 'FINAL_SUBMIT' | 'HANDOFF'
export interface Action {
  step: Step
  slot: number
  partId: number
  offset: number
  length: number
}
export interface FileRef {
  slot: number
  role: 'VIDEO' | 'COVER'
  sha256: string
  byteLength: number
  mediaType: string
  reportDigest: string
}
export interface RemoteObject extends TargetKey {
  targetId: string
  operationId: string
  remoteId: string
  expiresAt: number
  action: Action
  contentDigest: string
}
export interface Continuation {
  targetId: string
  version: number
  reuse: readonly RemoteObject[]
}
export interface Destination extends Target {
  /** Delivery is immediate and requires an explicit visibility choice. */
  fields: Target['fields'] & { visibility: string; scheduleAt?: never }
  mode: Mode
  /** Per-file byte ranges in delivery order. An empty list means whole-file upload. */
  parts?: readonly (readonly number[])[]
  draft?: boolean
  previous?: Continuation
}
export interface PlanInput { video: Asset; targets: readonly Destination[]; asOf: number }
export interface PlannedTarget extends TargetKey {
  input: Destination
  files: readonly FileRef[]
  decision: Decision
  steps: readonly Action[]
}
export interface Plan {
  schema: 'Plan/v1'
  timing: 'IMMEDIATE'
  video: Asset
  asOf: number
  targets: readonly PlannedTarget[]
  state: 'READY' | 'BLOCKED'
  planDigest: string
}
export interface Approval {
  schema: 'Approval/v1'
  requestId: string
  approvalId: string
  approvedBy: string
  authorizationRef: string
  planDigest: string
  subjects: readonly (TargetKey & { scopeDigest: string })[]
  startsAt: number
  expiresAt: number
}
export interface Command { requestId: string; plan: Plan; approval: Approval; payloadDigest: string }

// Await may call a shadowed then on a Promise subclass or foreign promise.
// Observe its real completion for both borrowers and mistaken async replies.
export function settlement<T>(value: T): T | Promise<Awaited<T>> {
  if (!isPromise(value) || (Object.getPrototypeOf(value) === Promise.prototype &&
    !Object.hasOwn(value, 'constructor'))) return value
  return new Promise<Awaited<T>>((resolve, reject) => {
    Promise.prototype.then.call(value, resolve, reject)
  })
}

// TypeScript allows async functions in void callback positions. A
// pending result cannot be used to complete a synchronous local decision.
export function syncResult<T>(value: T, code = 'ASYNC_PORT'): T {
  let pending: Promise<unknown>
  if (isPromise(value)) pending = settlement(value)
  else {
    const then = (value as { then?: unknown } | null)?.then
    if (typeof then !== 'function') return value
    // A foreign thenable can expose its method through a one-shot getter.
    pending = Promise.resolve({ then: (ok: unknown, fail: unknown) => Reflect.apply(then, value, [ok, fail]) })
  }
  // Even an ordinary native promise can have shadowed then/catch methods.
  void Promise.prototype.then.call(pending, undefined, () => undefined)
  throw new Error(code, { cause: pending })
}

export class Refusal extends Error { }

// Only definite, pre-mutation grant refusals preserve the current term.
// Errors after a stop was accepted, including acknowledgements, never do.
export function grantRefused(error: unknown): error is Refusal {
  return error instanceof Refusal && ['NO_APPROVAL', 'ID_CONFLICT', 'WRONG_SUBJECT'].includes(error.message)
}
export function requireThat(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new Refusal(reason)
}
export function id(value: unknown): asserts value is string {
  requireThat(typeof value === 'string' && value.length && value.trim() === value &&
    !value.includes('\0') && value.isWellFormed(), 'INVALID_ID')
}
export function hash(value: unknown): asserts value is string {
  requireThat(typeof value === 'string' && /^[0-9a-f]{64}$/.test(value), 'INVALID_DIGEST')
}
export function integer(value: unknown): asserts value is number {
  requireThat(typeof value === 'number' && Number.isSafeInteger(value) && value >= 0, 'INVALID_INTEGER')
}
export function freeze<T>(x: T): T {
  if (x && typeof x === 'object') {
    for (const part of Object.values(x)) freeze(part)
    Object.freeze(x)
  }
  return x
}
export function copy<T>(value: T): T {
  // Specs checks Unicode, safe integers, descriptors, dense arrays and plain data.
  digest(value)
  return JSON.parse(JSON.stringify(value)) as T
}
export function key(t: TargetKey): string {
  id(t.platform)
  id(t.stableAccountId)
  return JSON.stringify([t.platform, t.stableAccountId])
}
export function exact(x: object, keys: string) {
  requireThat(only(x, keys.split(' ')), 'UNKNOWN_FIELD')
}
function file(asset: Asset, slot: number): FileRef {
  exact(asset, 'sha256 byteLength primary report')
  hash(asset.sha256)
  integer(asset.byteLength)
  integer(asset.primary)
  requireThat(asset.byteLength > 0, 'EMPTY_FILE')
  const r = asset.report
  // The producer owns the envelope. Completeness and revision checks
  // are separate so a stale inspection never erases a recorded action.
  requireThat(isEvidenceEnvelope(r), 'UNKNOWN_FIELD')
  hash(r.configDigest)
  hash(r.toolchainDigest)
  if (r.inputSha256 !== null) hash(r.inputSha256)
  return {
    slot, role: slot === 1 ? 'VIDEO' : 'COVER', sha256: asset.sha256,
    byteLength: asset.byteLength, mediaType: r.format ?? 'unknown', reportDigest: digest(r)
  }
}
function valid(asset: Asset, role: FileRef['role']) {
  const { report, primary, sha256, byteLength } = asset
  return validateEvidence(report, { role, primary, expected: { sha256, byteLength } }).state === 'ALLOW'
}

// Historical plans can contain independently valid reports that disagree.
// Only their affected targets lose write eligibility. This index lives no
// longer than an immutable plan and contains no runtime authorizations.
const disputes = new WeakMap<Plan, Set<string>>()
export function currentMedia(c: Command, target: PlannedTarget): boolean {
  const { plan } = c
  if (evidenceContract !== 'MediaEvidence/v1' || !valid(plan.video, 'VIDEO')) return false
  const { cover } = target.input
  if (!cover) return true
  if (!valid(cover, 'COVER')) return false
  let conflicts = disputes.get(plan)
  if (!conflicts) {
    conflicts = coverConflicts(plan.targets.flatMap(({ input }) =>
      input.cover && valid(input.cover, 'COVER') ? [input.cover] : []))
    if (Object.isFrozen(plan)) disputes.set(plan, conflicts)
  }
  return !conflicts.has(coverContext(cover))
}

// Legacy plans could include a DRAFT step without a decision for it.
// Keep their original bytes for replay, but never extend such a grant.
export function currentDraftScope(t: PlannedTarget): boolean {
  return !t.input.draft || (t.input.mode === 'STAGED' &&
    t.input.capabilities.requested.includes('DRAFT') && t.decision.actions.DRAFT === 'ALLOW')
}

function scalar(step: Step): Action { return { step, slot: 0, partId: 0, offset: 0, length: 0 } }

export function content(t: PlannedTarget, a: Action): string {
  return a.slot ? digest(t.files[a.slot - 1]) : digest([t.files, t.input.fields])
}
function steps(t: Destination, files: FileRef[], subject: TargetKey, replay: boolean): Action[] {
  const final = t.capabilities.requested.includes('SUBMIT')
  requireThat(['DIRECT', 'STAGED', 'MANUAL'].includes(t.mode), 'INVALID_MODE')
  requireThat(t.draft === undefined || typeof t.draft === 'boolean', 'INVALID_DRAFT')
  const draft = t.capabilities.requested.includes('DRAFT')
  if (draft || !replay)
    requireThat(draft === (t.draft === true) && (!draft || t.mode === 'STAGED'), 'DRAFT_SCOPE_MISMATCH')
  let actions: Action[] = []
  if (t.mode === 'STAGED') {
    requireThat(t.parts === undefined || (Array.isArray(t.parts) && t.parts.length === files.length), 'INVALID_PARTS')
    for (const f of files) {
      const sizes = t.parts === undefined ? [] : t.parts[f.slot - 1]
      requireThat(Array.isArray(sizes), 'INVALID_PARTS')
      let offset = 0
      for (const [i, length] of sizes.entries()) {
        integer(length)
        requireThat(length > 0 && length <= f.byteLength - offset, 'INVALID_PARTS')
        actions.push({ step: 'UPLOAD_PART', slot: f.slot, partId: i + 1, offset, length })
        offset += length
      }
      if (!sizes.length) actions.push({ step: 'UPLOAD', slot: f.slot, partId: 0, offset: 0, length: f.byteLength })
      else requireThat(offset === f.byteLength, 'INVALID_PARTS')
    }
    if (t.draft) actions.push(scalar('DRAFT'))
    if (final) actions.push(scalar('FINAL_SUBMIT'))
  } else {
    requireThat(final && t.parts === undefined && t.draft === undefined, 'INVALID_ACTION_SCOPE')
    actions.push(scalar(t.mode === 'DIRECT' ? 'FINAL_SUBMIT' : 'HANDOFF'))
  }
  if (t.previous !== undefined) {
    const prior = t.previous
    exact(prior, 'targetId version reuse')
    id(prior.targetId)
    integer(prior.version)
    requireThat(Array.isArray(prior.reuse) && (!prior.reuse.length || t.mode === 'STAGED'), 'INVALID_REUSE')
    for (const obj of prior.reuse) {
      exact(obj, 'platform stableAccountId targetId operationId remoteId expiresAt action contentDigest')
      id(obj.targetId)
      id(obj.operationId)
      id(obj.remoteId)
      integer(obj.expiresAt)
      hash(obj.contentDigest)
      const pos = actions.findIndex(a => digest(a) === digest(obj.action))
      requireThat(pos === 0 && key(obj) === key(subject) &&
        ['UPLOAD', 'UPLOAD_PART', 'DRAFT'].includes(obj.action.step), 'INVALID_REUSE')
      actions.splice(pos, 1)
    }
  }
  requireThat(actions.length, 'NO_REMAINING_STEP')
  return actions
}

/** Build an immutable plan locally. No call to a runtime port. */
export function createPlan(input: PlanInput): Plan {
  return buildPlan(input, forDelivery)
}

function buildPlan(input: PlanInput, assess: typeof preview): Plan {
  const data = copy(input)
  exact(data, 'video targets asOf')
  integer(data.asOf)
  const video = file(data.video, 1)
  requireThat(Array.isArray(data.targets) && data.targets.length > 0, 'NO_TARGET')
  const bySubject = new Map<string, Destination>()
  const targets = data.targets.map(t => {
    exact(t, 'profile capabilities fields cover mode draft parts previous')
    exact(t.fields, 'title description tags visibility declaration')
    id(t.fields.visibility)
    const { profile, capabilities, fields, cover } = t
    const subject = { platform: profile.selector.platform, stableAccountId: capabilities.stableAccountId }
    exact(profile, 'schema revision selector rules title declarationRequired duration dimensions cover')
    exact(profile.selector, 'platform entry region accountType contentType')
    if (profile.title) exact(profile.title, 'unit max inclusive required')
    if (profile.duration) exact(profile.duration, 'numerator denominator unit durationBasis inclusive')
    if (profile.dimensions) exact(profile.dimensions, 'basis maxWidth maxHeight')
    if (profile.cover) exact(profile.cover, 'maxWidth maxHeight')
    exact(capabilities, 'stableAccountId adapter account requested requireQuery')
    id(profile.revision)
    id(profile.selector.entry)
    for (const evidence of [profile.rules, capabilities.adapter, capabilities.account]) {
      exact(evidence, 'source revision verifiedAt expiresAt revoked scope supports')
      exact(evidence.scope, 'platform entry region accountType contentType stableAccountId')
      exact(evidence.supports, 'UPLOAD SUBMIT COVER VISIBILITY QUERY SCHEDULE DRAFT')
      id(evidence.revision)
      id(evidence.source)
    }
    bySubject.set(key(subject), t)
    return { profile, capabilities, fields, ...(cover === undefined ? {} : { cover }) }
  })
  const p = assess({ video: data.video, targets, asOf: data.asOf })
  const selected = p.targets.map(card => {
    const t = bySubject.get(key(card))!
    const subject = { platform: card.platform, stableAccountId: card.stableAccountId }
    const files = t.cover ? [video, file(t.cover, 2)] : [video]
    const actions = steps(t, files, subject, assess === preview)
    return { ...subject, input: t, decision: card.decision as Decision, files, steps: actions }
  })
  for (const t of selected) {
    for (const obj of t.input.previous?.reuse ?? []) {
      requireThat(content(t, obj.action) === obj.contentDigest, 'REUSE_CONTENT_CHANGED')
    }
  }
  const state = selected.every(t => t.decision.state === 'ALLOW' && t.decision.window &&
    (t.input.previous?.reuse ?? []).every(o => o.expiresAt > data.asOf)) ? 'READY' : 'BLOCKED'
  const core = { schema: 'Plan/v1', timing: 'IMMEDIATE', video: data.video, state } as const
  const planDigest = digest({
    ...core, targets: selected.map(({ decision, ...t }) => {
      const { asOf, ...evidence } = decision
      return { ...t, decision: evidence }
    })
  })
  return freeze({ ...core, targets: selected, planDigest, asOf: data.asOf })
}

function validatePlan(plan: Plan, assess: typeof preview) {
  const safe = copy(plan)
  const expected = buildPlan({ video: safe.video, asOf: safe.asOf, targets: safe.targets.map(t => t.input) }, assess)
  requireThat(digest(safe) === digest(expected) && safe.state === 'READY', 'UNAPPROVABLE_PLAN')
  return expected
}

/** Constructs data only. The host must independently authorize the exact binding. */
export function approvalFor(requestId: string, approvalId: string, plan: Plan, startsAt: number, expiresAt: number, approvedBy: string, authorizationRef: string): Approval {
  id(requestId)
  id(approvalId)
  id(approvedBy)
  id(authorizationRef)
  integer(startsAt)
  integer(expiresAt)
  requireThat(expiresAt > startsAt, 'INVALID_WINDOW')
  const subjects = plan.targets.map(t => ({
    platform: t.platform, stableAccountId: t.stableAccountId,
    scopeDigest: digest([t.input.mode, t.steps, t.files, t.input.previous ?? null])
  }))
  return freeze({ schema: 'Approval/v1', requestId, approvalId, approvedBy, authorizationRef, planDigest: plan.planDigest, subjects, startsAt, expiresAt })
}
export function command(requestId: string, plan: Plan, approval: Approval): Command {
  return bind(requestId, plan, approval, forDelivery)
}

// For readback, revocation and replay of prior registration only. Never
// authorize a new write from a replayed decision.
export function recordedCommand(requestId: string, plan: Plan, approval: Approval): Command {
  return bind(requestId, plan, approval, preview)
}

function bind(requestId: string, plan: Plan, approval: Approval, assess: typeof preview): Command {
  const fixed = validatePlan(plan, assess)
  const a = copy(approval)
  const expected = approvalFor(requestId, a.approvalId, fixed, a.startsAt, a.expiresAt, a.approvedBy, a.authorizationRef)
  requireThat(digest(a) === digest(expected), 'INVALID_APPROVAL')
  const payloadDigest = digest(['Confirm/v1', fixed.planDigest, digest(a)])
  return freeze({ requestId, plan: fixed, approval: expected, payloadDigest })
}

// A valid outer record digest alone does not prove that its fields match
// the approved command. Rebuild once for each change of verified digest.
// Keep at most one digest per connection, never an authorization decision.
const validated = new WeakMap<object, string>()
export function verifyCommand(connection: object, seal: string, c: Command) {
  if (validated.get(connection) === seal) return
  try {
    const rebuilt = recordedCommand(c.requestId, c.plan, c.approval)
    requireThat(digest(rebuilt) === digest(c), 'INVALID_BINDING')
  } catch (cause) {
    throw new Error('COMMAND_MISMATCH', { cause })
  }
  validated.set(connection, seal)
}

import { createHash } from 'node:crypto'
import { ResourceScope } from '@kongbu0621/async-resource-scope'
import { digest, evaluate } from '@kongbu0621/media-platform-specs'
import { content, freeze, requireThat, syncResult } from './contract.js'
import type { Action, Command, FileRef, PlannedTarget, RemoteObject, TargetKey } from './contract.js'
import type { Claim, Original } from './ledger.js'

export interface Reader {
  read(): Promise<Uint8Array>
  close(): void | Promise<void>
}
export interface Media {
  open(file: FileRef, signal: AbortSignal): Promise<Reader>
}
export interface Delivery extends TargetKey {
  targetId: string
  operationId: string
  action: Action
  contentDigest: string
  target: PlannedTarget
  objects: readonly RemoteObject[]
}
export interface Adapter {
  /** Local, synchronous attestations only. */
  describe(target: PlannedTarget): string
  checkIdentity(target: PlannedTarget): string
  perform(d: Delivery, bytes: readonly Uint8Array[], signal: AbortSignal): Promise<void>
  handoff(d: Delivery, bytes: readonly Uint8Array[], signal: AbortSignal): Promise<void>
  lookup(d: Delivery, signal: AbortSignal): Promise<void>
}
export function revision(t: PlannedTarget) {
  return digest([t.input.profile, t.input.capabilities])
}
export function checkAdapter(adapter: Adapter, t: PlannedTarget) {
  requireThat(syncResult(adapter.describe(t)) === revision(t) &&
    syncResult(adapter.checkIdentity(t)) === t.stableAccountId, 'ADAPTER_CHANGED')
}
export function checkWindow(c: Command, selected: readonly PlannedTarget[], now: number, query: boolean) {
  requireThat(now >= c.approval.startsAt && now < c.approval.expiresAt, 'EXPIRED_APPROVAL')
  for (const target of selected) checkEvidence(target, now, query)
}
function checkEvidence(t: PlannedTarget, now: number, query: boolean) {
  if (query) {
    const { profile, fields, capabilities } = t.input
    const d = evaluate(profile, {}, fields, { ...capabilities, requested: ['QUERY'] }, now)
    requireThat(d.actions.QUERY === 'ALLOW', 'QUERY_UNAVAILABLE')
  } else {
    const w = t.decision.window
    requireThat(w && w.startsAt <= now && now < w.expiresAt, 'EXPIRED_EVIDENCE')
    objectsValid(t.input.previous?.reuse ?? [], now)
  }
}
export function objectsValid(objects: readonly RemoteObject[], now: number) {
  requireThat(objects.every(obj => obj.expiresAt > now), 'EXPIRED_OBJECT')
}

export function delivery(o: Original, operationId: string): Delivery {
  const t = o.state
  const op = t.operations.find(x => x.operationId === operationId)
  requireThat(op, 'MISSING_OPERATION')
  return freeze({
    platform: t.platform, stableAccountId: t.stableAccountId, targetId: t.targetId,
    operationId, action: op.action, contentDigest: content(o.target, op.action), target: o.target,
    objects: t.objects.filter(obj => obj.operationId !== operationId)
  })
}

export class Lifetime {
  readonly scope = new ResourceScope()
  readonly interrupt = new AbortController()
  readonly finished = Promise.withResolvers<void>()
  operationId: string | null = null
  claim?: Claim
  constructor(readonly startedStopped: boolean) {
    this.scope.defer('interrupt', () => this.interrupt.abort(), 0)
  }
  get signal() { return this.interrupt.signal }
  async material(media: Media, t: PlannedTarget, a: Action) {
    const bytes: Uint8Array[] = []
    // Snapshot once, before intent. Only these verified bytes can be passed on.
    for (const file of t.files) {
      if (t.input.mode === 'STAGED' && a.slot !== file.slot) continue
      this.signal.throwIfAborted()
      const reader = await this.scope.acquire('file-' + file.slot,
        () => media.open(file, this.signal), r => r.close(), 200)
      this.signal.throwIfAborted()
      const raw = await reader.read()
      requireThat(raw instanceof Uint8Array, 'INVALID_MEDIA')
      const data = Buffer.from(raw)
      this.signal.throwIfAborted()
      requireThat(data.length === file.byteLength &&
        createHash('sha256').update(data).digest('hex') === file.sha256, 'MEDIA_CHANGED')
      bytes.push(a.slot ? Buffer.from(data.subarray(a.offset, a.offset + a.length)) : data)
    }
    return bytes
  }
}

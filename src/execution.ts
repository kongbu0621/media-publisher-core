import { createHash } from 'node:crypto'
import { ResourceScope } from '@kongbu0621/async-resource-scope'
import { digest, evaluate } from '@kongbu0621/media-platform-specs'
import { content, currentMedia, freeze, Refusal, requireThat, settlement as nativeSettlement, syncResult } from './contract.js'
import type { Action, Command, FileRef, PlannedTarget, RemoteObject, TargetKey } from './contract.js'
import { readBatch, type Challenge } from './ports.js'
import type { Claim, Original } from './ledger.js'

// Each borrowed signal identifies one controller. A wait is visible only
// when a port directly returns a known controller's original close promise.
// Nested simulation callbacks use this same signal before any async wrapping.
type CloseWaits = Set<{ target: CloseWaits }>
const controllers = new WeakMap<object, CloseWaits>()
type Port = 'perform' | 'handoff' | 'lookup'
type Confirm = (accept: (challenge: Challenge) => void) => void
interface Dispatch {
  port: Port
  delivery: Delivery
  active: Map<string, AbortSignal>
  hashes: readonly string[]
  taken: boolean
  confirm: Confirm
}
type Borrower = { readonly owner: CloseWaits; stopped: boolean; check?: () => void; dispatch?: Dispatch }
// Forwarders may copy the delivery. Keep only live operations of this
// adapter, without turning an earlier submission into a permanent block
// on a later authorized lookup of that operation.
const signals = new WeakMap<Adapter, Map<string, AbortSignal>>()
const borrowers = new WeakMap<AbortSignal, Borrower>()

// Admission stops before the phase scheduler can dispatch an interrupt.
// A standalone adapter invocation still honors the caller's abort reason.
export function checkBorrow(signal: AbortSignal) {
  signal.throwIfAborted()
  if (borrowers.get(signal)?.stopped) throw new DOMException('This operation was aborted', 'AbortError')
  borrowers.get(signal)?.check?.()
}

// Reserve before the first simulation hook, including a recursively
// forwarded call. An independent simulator invocation has no controller.
// Once reserved, even an offline or denied attempt cannot borrow it again.
export function receive(adapter: Adapter, signal: AbortSignal, port: Port, input: Delivery) {
  checkBorrow(signal)
  const owner = signals.get(adapter)?.get(input.operationId)
  requireThat(!owner || owner === signal, 'DELIVERY_MISMATCH')
  const borrower = borrowers.get(signal)
  const call = borrower?.dispatch
  if (borrower) {
    requireThat(call && !call.taken, 'RECEIVER_REPLAY')
    call.taken = true
    requireThat(call.port === port && (input === call.delivery || digest(input) === digest(call.delivery)),
      'DELIVERY_MISMATCH')
  }
  return {
    // Use the frozen original even when a wrapper provided an equal copy.
    delivery: call?.delivery ?? input,
    confirm: call?.confirm,
    snapshot(bytes: readonly Uint8Array[] = []) {
      checkBorrow(signal)
      if (!call) return bytes
      // The receiver owns this snapshot. A last clock or identity callback
      // can still change the adapter buffer while we revalidate authority.
      const snapshot = readBatch(bytes, part => {
        requireThat(part instanceof Uint8Array, 'MEDIA_CHANGED')
        return new Uint8Array(part)
      })
      requireThat(snapshot.length === call.hashes.length &&
        snapshot.every((part, i) => createHash('sha256').update(part).digest('hex') === call.hashes[i]), 'MEDIA_CHANGED')
      // Reading a borrowed array can itself synchronously start shutdown.
      checkBorrow(signal)
      return snapshot
    }
  }
}

function circular(owner: CloseWaits, target: CloseWaits): boolean {
  const pending = new Set([target])
  for (const node of pending) {
    if (node === owner) return true
    for (const edge of node) pending.add(edge.target)
  }
  return false
}

export function settlement<T>(value: T, signal: AbortSignal) {
  const target = value && typeof value === 'object' ? controllers.get(value) : undefined
  const owner = target && borrowers.get(signal)?.owner
  if (!owner || !target) return nativeSettlement(value)
  if (circular(owner, target)) {
    // The refused borrower may have been the only observer. Other callers
    // must still receive the original promise and any failure.
    void Promise.prototype.then.call(value, undefined, () => undefined)
    throw new Refusal('REENTRANT_CLOSE')
  }
  // Two siblings may both wait on one controller. Reserve a distinct
  // edge before allocating a promise (allocation may itself re-enter).
  const edge = { target }
  owner.add(edge)
  return (async (): Promise<Awaited<T>> => {
    try { return await nativeSettlement(value) }
    finally { owner.delete(edge) }
  })()
}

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
// An old grant remains readable. Its media may no longer qualify for a
// new effect under the installed evidence policy. Lookup is read-only.
export function requireCurrentMedia(c: Command, selected: readonly PlannedTarget[]) {
  for (const target of selected) requireThat(currentMedia(c, target), 'MEDIA_RECHECK_REQUIRED')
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
  readonly #borrower: Borrower
  readonly scope = new ResourceScope()
  readonly interrupt = new AbortController()
  readonly finished = Promise.withResolvers<void>()
  // A dispatch may sit in an adapter buffer after the final decision.
  // Its original command and subject remain the unit of withdrawal.
  binding = ''
  readonly #hashes: string[] = []
  dispatch(adapter: Adapter, port: Port, delivery: Delivery, check: () => void, confirm: Confirm) {
    const active = signals.get(adapter) ?? new Map<string, AbortSignal>()
    requireThat(!active.has(delivery.operationId), 'ALREADY_ACTIVE')
    this.#borrower.check = check
    this.#borrower.dispatch = { port, delivery, active, hashes: this.#hashes, taken: false, confirm }
    active.set(delivery.operationId, this.signal)
    signals.set(adapter, active)
  }
  get dispatched() { return this.#borrower.check !== undefined }
  operationId: string | null = null
  claim?: Claim
  startedStopped = false
  constructor(controllerClose: Promise<void>) {
    this.scope.defer('interrupt', () => this.interrupt.abort(), 0)
    let owner = controllers.get(controllerClose)
    if (!owner) {
      owner = new Set()
      controllers.set(controllerClose, owner)
    }
    this.#borrower = { owner, stopped: false }
    borrowers.set(this.signal, this.#borrower)
  }
  get signal() { return this.interrupt.signal }
  stopAdmission() {
    // ResourceScope can defer its interrupt at the recursion boundary.
    // Stop admission now, leave abort and disposal to the phase scheduler.
    this.#borrower.stopped = true
  }
  stop() {
    this.stopAdmission()
    return this.scope.close()
  }
  // Indirect waits hidden inside external promises remain the port's responsibility.
  settlement<T>(value: T) { return settlement(value, this.signal) }
  finish() {
    const call = this.#borrower.dispatch
    if (call) call.active.delete(call.delivery.operationId)
    borrowers.delete(this.signal)
    this.finished.resolve()
  }
  // Resolving a lazy method can synchronously initiate cancellation.
  // Recheck after resolving the callable and before it can start using
  // the resource. A disposer must still run even on an aborted signal.
  #borrow<T, A extends unknown[], R>(owner: T, method: (this: T, ...args: A) => R, ...args: A): R {
    checkBorrow(this.signal)
    return Reflect.apply(method, owner, args)
  }
  async material(media: Media, t: PlannedTarget, a: Action) {
    const bytes: Uint8Array[] = []
    // Snapshot once, before intent. Only these verified bytes can be passed on.
    for (const file of t.files) {
      if (t.input.mode === 'STAGED' && a.slot !== file.slot) continue
      checkBorrow(this.signal)
      const reader = await this.scope.acquire('file-' + file.slot,
        () => this.settlement(this.#borrow(media, media.open, file, this.signal)),
        r => this.settlement(r.close()), 200)
      checkBorrow(this.signal)
      const raw = await this.settlement(this.#borrow(reader, reader.read))
      checkBorrow(this.signal)
      requireThat(raw instanceof Uint8Array, 'INVALID_MEDIA')
      requireThat(raw.byteLength === file.byteLength, 'MEDIA_CHANGED')
      const data = new Uint8Array(raw)
      checkBorrow(this.signal)
      requireThat(data.length === file.byteLength &&
        createHash('sha256').update(data).digest('hex') === file.sha256, 'MEDIA_CHANGED')
      // Share only the already isolated whole-object snapshot. A part
      // receives its own backing store, with no access to adjacent bytes.
      const part = a.slot && (a.offset || a.length !== data.length)
        ? new Uint8Array(data.subarray(a.offset, a.offset + a.length)) : data
      this.#hashes.push(part === data ? file.sha256 : createHash('sha256').update(part).digest('hex'))
      bytes.push(part)
    }
    return bytes
  }
}

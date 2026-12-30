import { digest } from '@kongbu0621/media-platform-specs'
import type { LookupRequest } from './authority.js'
import { isProxy } from 'node:util/types'
import { key, requireThat, syncResult } from './contract.js'
import type { Command, TargetKey } from './contract.js'
import type { Receipt } from './events.js'

export type Checkpoint = 'REGISTER' | 'CLAIM' | 'PERMIT' | 'DELIVER' | 'HANDOFF' | 'DISPLAY' | 'LOOKUP'
export function isFinalCheck(point: Checkpoint) {
  return point === 'DELIVER' || point === 'DISPLAY' || point === 'LOOKUP'
}

export interface Challenge {
  nonce: string
  storeId: string
  lookup?: LookupRequest
  point: Checkpoint
  command: Command
  subjects: readonly TargetKey[]
  /** Exclusive deadline for the already uploaded objects needed at delivery. */
  objectsExpireAt?: number
}
// Private, synchronous proof. A public Reply is never a reusable permit.
// Only the built-in authority participates in these local reservations.
export interface Acceptance { receiver: Sender; commit: () => void }
export type Finalizer = (admission?: Acceptance) => void
// A synchronous forwarder can split a batch, but cannot substitute an
// unmatched original or an arrival that was never in the accepted set.
const acknowledgements = new WeakMap<object, Map<string,string>>()
export function confirmReceipts(port: object, events: readonly Receipt[], send: () => void) {
  requireThat(!acknowledgements.has(port), 'ACK_SCOPE')
  acknowledgements.set(port, new Map(events.map(e => [e.eventId,digest(e)])))
  try { return send() } finally { acknowledgements.delete(port) }
}
export function checkReceipts(port: object, events: readonly Receipt[]) {
  const batch = acknowledgements.get(port)
  if (batch) for (const e of events) {
    requireThat(batch.get(e.eventId) === digest(e), 'ACK_SCOPE')
    batch.delete(e.eventId)
  }
}
const requests = new WeakMap<Host, Withdrawal>()
const stops = new WeakMap<Withdrawal, {host: Host; storeId: string}>()
export function requestStop(host: Host, item: Withdrawal, send: () => void) {
  requireThat(!requests.has(host), 'UNCONFIRMED_STOP')
  requests.set(host, item)
  try {
    send()
    localAuthority(host)?.checkStop(item, true)
  } finally { requests.delete(host) }
}
export function checkRequest(host: Host, command: Command, subject: TargetKey) {
  const item = requests.get(host)
  if (item) requireThat(item.command === command && key(item.subject) === key(subject), 'UNCONFIRMED_STOP')
}
export function proveStop(host: Host, item: Withdrawal, storeId: string, ack: () => void) {
  stops.set(item, {host, storeId})
  try {
    ack()
    const local = localAuthority(host)
    if (local) {
      requireThat(!stops.has(item), 'UNCONFIRMED_STOP')
      local.checkStop(item, false)
    }
  } finally { stops.delete(item) }
}
export function stopOwner(host: Host, item: Withdrawal) {
  const proof = stops.get(item)
  requireThat(proof && proof.host === host, 'UNCONFIRMED_STOP')
  stops.delete(item)
  return proof.storeId
}
interface LocalAuthority {
  verifyFiles(): void
  preflight(root: string): void
  select(store: string, empty: boolean): string
  paired(store: string): string
  prepareCustody(adapter: object): void
  checkStop(item: Withdrawal, pending: boolean): void
  stops(): Withdrawal[]
  beginSync(): void
  checkInbox(events: Receipt[]): void
  checkAccepted(events: Receipt[]): void
}
const authorities = new WeakMap<Host, LocalAuthority>()
const decisions = new WeakMap<Challenge, { host: Host; finish: Finalizer } | null>()
export function bindAuthority(host: Host, local: LocalAuthority) { authorities.set(host, local) }
export function localAuthority(host: Host) { return authorities.get(host) }
export function preflight(host: Host, root: string) { localAuthority(host)?.preflight(root) }
export function recordDecision(host: Host, q: Challenge, finish: Finalizer) {
  decisions.set(q, decisions.has(q) ? null : { host, finish })
}
export function finishDecision(host: Host, q: Challenge, admission?: Acceptance) {
  const proof = decisions.get(q)
  decisions.delete(q)
  if (proof === undefined && !admission && !authorities.has(host)) return
  requireThat(proof && proof.host === host, 'UNCOORDINATED_RECEIVER')
  proof.finish(admission)
}

export interface Reply {
  nonce: string
  allowed: boolean
  now: number
  /** Unresolved links, for correlation against the controller's own ledger. */
  pending?: readonly Pick<Receipt, 'targetId' | 'operationId'>[]
}
export interface Withdrawal { command: Command; subject: TargetKey }

/** Trusted local host. The callback runs synchronously under the host's
 * serialization boundary. It must be invoked exactly once, never cached. */
export interface Host {
  /** Pin the ledger on first call. Require the matching reverse anchor on confirmation and reopen. */
  bindExecution(storeId: string, root: string, previous: string|null, empty: boolean): string
  access(requestId: string, purpose: 'READ' | 'STOP' | 'REPORT'): boolean
  decide(challenge: Challenge, apply: (reply: Reply) => void): void
  withdraw(command: Command, subject: TargetKey): void
  withdrawals(): Withdrawal[]
  confirmStop(item: Withdrawal): void
  synchronize(): void
  inbox(): Receipt[]
  verify(event: Receipt): boolean
  acknowledge(event: Receipt): void
  /** Optional synchronous acknowledgement of this exact set after durable
   * acceptance. Never clear the entire queue or events arriving later. */
  acknowledgeBatch?(events: readonly Receipt[]): void
}

export interface Sender {
  /** Synchronous local read, including after the final clock sample.
   * Return a fresh commit identity on every change. Never run user code,
   * switch authority, advance the clock or change the queue here. If absent
   * the sender must guarantee a current snapshot through decision return. */
  progress?(): string
  pending(): Receipt[]
  verify(event: Receipt): boolean
  acknowledge(event: Receipt): void
  /** Optional synchronous acknowledgement of this exact set after durable
   * acceptance. Never clear the entire queue or events arriving later. */
  acknowledgeBatch?(events: readonly Receipt[]): void
}

// Queue absence can authorize work. Never coerce an offline sentinel or
// an error envelope into an empty array, or rely on a borrowed iterator.
export function readBatch<T, U>(value: readonly T[], project: (item: T) => U): U[] {
  const source = syncResult(value)
  requireThat(Array.isArray(source) && !isProxy(source), 'INVALID_PORT_BATCH')
  const snapshot: U[] = []
  const size = source.length
  for (let index = 0; index < size; index++) {
    const row = Object.getOwnPropertyDescriptor(source, String(index))
    requireThat(row && Object.hasOwn(row, 'value'), 'INVALID_PORT_BATCH')
    snapshot.push(project(row.value as T))
  }
  return snapshot
}

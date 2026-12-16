import type { Command, TargetKey } from './contract.js'
import type { Receipt } from './events.js'

export type Checkpoint = 'REGISTER' | 'CLAIM' | 'PERMIT' | 'DELIVER' | 'HANDOFF' | 'DISPLAY' | 'LOOKUP'
export function isFinalCheck(point: Checkpoint) {
  return point === 'DELIVER' || point === 'DISPLAY' || point === 'LOOKUP'
}

export interface Challenge {
  nonce: string
  point: Checkpoint
  command: Command
  subjects: readonly TargetKey[]
  /** Exclusive deadline for the already uploaded objects needed at delivery. */
  objectsExpireAt?: number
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

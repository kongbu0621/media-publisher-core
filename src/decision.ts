import type { LookupRequest } from './authority.js'
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { copy, freeze, integer, requireThat, syncResult, type Command, type PlannedTarget } from './contract.js'
import { checkAdapter, checkWindow, requireCurrentWrite, type Adapter } from './execution.js'
import { finishDecision, isFinalCheck, type Acceptance, type Checkpoint, type Host } from './ports.js'
import { checkPending, type Ledger, type TargetState } from './ledger.js'

export interface DecisionOptions<T> {
  committed?: (result: T) => void
  // Only the receiver supplies this synchronous continuation. Run it
  // after checking the complete host response, never inside apply().
  accept?: Acceptance
  lookup?: LookupRequest
  objects?: TargetState['objects']
}

// The controller prevents reentry. The host serializes the current grant,
// the engine owns the ledger commit. No external I/O in either transaction.
export function decide<T>(host: Host, store: Ledger, adapter: Adapter, term: string, point: Checkpoint,
  c: Command, selected: readonly PlannedTarget[], work: (db: DatabaseSync, now: number) => T,
  options: DecisionOptions<T>): T {
  store.ready(term)
  if (point !== 'LOOKUP') requireCurrentWrite(c, selected)
  const nonce = randomUUID()
  const subjects = selected.map(({ platform, stableAccountId }) => ({ platform, stableAccountId }))
  let replies = 0, complete = false, open = true
  let result: T
  try {
    // The initial attestation can trigger a revocation before the host
    // takes its writer. Sample again on the side closest to the effect.
    const attest = () => { for (const target of selected) checkAdapter(adapter, target) }
    const final = isFinalCheck(point)
    attest()
    const { committed, objects } = options
    const deadlines = objects?.length
      ? { objectsExpireAt: objects.reduce((end, o) => Math.min(end, o.expiresAt), Number.MAX_SAFE_INTEGER) }
      : {}
    const challenge = freeze({ nonce, point, command: c, subjects, storeId:store.identity, ...deadlines,
      ...(options.lookup ? {lookup:options.lookup} : {}) })
    const returned: unknown = host.decide(challenge, reply => {
      requireThat(open && ++replies === 1, 'INVALID_REPLY')
      requireThat(reply?.nonce === nonce && reply.allowed === true, 'DENIED')
      const now = reply.now
      integer(now)
      checkWindow(options.lookup?.approval ? {approval:options.lookup.approval} : c, selected, now, point === 'LOOKUP')
      store.ready(term)
      const links = reply.pending
      const pending = links === undefined ? undefined : copy(links)
      if (!final) attest()
      result = store.write(db => {
        checkPending(db, subjects, pending)
        return work(db, now)
      })
      // A host reply can fail after our own transaction has committed.
      // Keep the live owner for settlement even on that exit path.
      committed?.(result)
      // A queue scan and a full ownership walk can outlive the initial
      // local identity sample. Stay inside the host decision for this check.
      if (final) attest()
      complete = true
    })
    open = false
    syncResult(returned, 'NO_REPLY')
    requireThat(replies <= 1, 'INVALID_REPLY')
    requireThat(returned === undefined && complete, 'NO_REPLY')
    // Returning from apply is not returning from the authority. A wrapper
    // may change identity or revoke permission before dispatch or receipt.
    if (final) {
      attest()
      store.ready(term)
      // The last clock/current callbacks still run inside finishDecision.
      // Check the files again after them, before either observable effect.
      const accept = options.accept
      finishDecision(host, challenge, accept && {
        receiver: accept.receiver,
        commit() {
          store.ready(term)
          accept.commit()
        }
      })
      if (!accept) store.ready(term)
    } else store.ready(term)
  } finally { open = false }
  return result!
}

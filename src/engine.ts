import { digest } from '@kongbu0621/media-platform-specs'
import { approvalSnapshot, type LookupApproval, type LookupScope } from './authority.js'
export type { LookupApproval, LookupScope, LookupTerms, LookupRequest } from './authority.js'
import { AsyncLocalStorage } from 'node:async_hooks'
import { decide, type DecisionOptions } from './decision.js'
import { lookupCandidate, nextAction } from './state.js'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { CleanupReport } from '@kongbu0621/async-resource-scope'
import { command, recordedCommand, copy, exact, freeze, grantRefused, id, integer, key, requireThat, syncResult } from './contract.js'
import type { Approval, Command, Plan, PlannedTarget, TargetKey } from './contract.js'
import {
  batch, canAttest, checkGuard, claim, expect, forget, issued, Ledger, original, permit,
  register, save, settle, stop, stored, verifyClaim, view
} from './ledger.js'
import type { Claim, ManualReport, Original, TargetState, TargetView } from './ledger.js'
import { requireCurrentWrite, delivery, Lifetime, objectsValid } from './execution.js'
import type { Adapter, Delivery, Media } from './execution.js'
import { observeBatch, receipt } from './events.js'
import { confirmReceipts, localAuthority, preflight, proveStop, requestStop, readBatch, type Checkpoint, type Host, type Withdrawal } from './ports.js'
import { change, check, directory, one, scopedChange, transaction } from './sqlite.js'

export { createPlan, createPlan as plan, approvalFor, Refusal } from './contract.js'
export { revision } from './execution.js'
export type * from './contract.js'
export type { Host, Checkpoint, Challenge, Reply, Withdrawal, Sender } from './ports.js'
export type { Adapter, Delivery, Media, Reader } from './execution.js'
export type { Receipt, Result } from './events.js'
export type { Batch, ManualReport, TargetState, TargetView, Operation, Status } from './ledger.js'

export interface Options {
  directory: string
  initialize?: boolean
  host: Host
  media: Media
  adapter: Adapter
  checkpoint?: (point: 'INTENT' | 'PERMITTED' | 'HANDOFF', targetId: string) => Promise<void> | void
}
export interface Execution { target: TargetView; cleanup: CleanupReport }

function access(host: Pick<Host, 'access'>, request: string, purpose: 'READ' | 'STOP' | 'REPORT') {
  id(request)
  requireThat(syncResult(host.access(request, purpose)) === true, 'ACCESS_DENIED')
}
export function inspect(directory: string, requestId: string, host: Pick<Host, 'access'>) {
  access(host, requestId, 'READ')
  const db = new DatabaseSync(join(directory, 'execution.sqlite'), { readOnly: true })
  try {
    const version = one<{ user_version: number }>(db, 'PRAGMA user_version')?.user_version
    check(version === 1 || version === 2, 'UNSUPPORTED_STORE')
    return transaction(db, () => batch(db, requestId, version === 1), true)
  } finally { db.close() }
}

function binding(c: Command, subject: TargetKey) {
  return JSON.stringify([c.payloadDigest, key(subject)])
}

export class Publisher {
  readonly #store: Ledger
  readonly #host: Host
  readonly #adapter: Adapter
  readonly #media: Media
  readonly #checkpoint: Options['checkpoint']
  readonly #active = new Map<string, Lifetime>()
  readonly #calling = new AsyncLocalStorage<Lifetime>()
  readonly #closed = Promise.withResolvers<void>()
  #closing?: Promise<void>
  #deciding = false
  #withdrawing: string | undefined
  #syncing = false
  constructor(options: Options) {
    this.#host = options.host
    this.#adapter = options.adapter
    this.#media = options.media
    this.#checkpoint = options.checkpoint
    const root = directory(options.directory)
    preflight(this.#host, root)
    this.#store = new Ledger(root, options.initialize === true)
    try { this.#store.connect(this.#host) }
    catch (error) { this.#store.close(); throw error }
  }
  #bound() {
    this.#store.bound()
    this.#store.connect(this.#host)
    localAuthority(this.#host)?.prepareCustody(this.#adapter)
  }
  #open() {
    requireThat(!this.#closing && !this.#deciding && !this.#syncing, 'CONTROLLER_UNAVAILABLE')
  }
  /** File identities only. Safe inside a local host's current() callback. */
  assertStorage(): void {
    requireThat(!this.#closing, 'CONTROLLER_UNAVAILABLE')
    this.#store.verifyFiles()
  }
  #access(request: string, purpose: 'READ' | 'STOP' | 'REPORT') {
    // No callback may enter between testing and reserving an active slot,
    // or start closing the controller before that slot is visible.
    this.#deciding = true
    try {
      access(this.#host, request, purpose)
      this.#store.verifyFiles()
    }
    finally { this.#deciding = false }
  }
  recover() {
    this.#open()
    // A pending media open/read can wait for abort before a claim exists.
    // Retire those borrowers together with dispatched calls, even if
    // recovery fails. Claimed, undispatched checkpoints check their term.
    this.#deciding = true
    try {
      this.#store.term = undefined
      const pending = this.#bar(active => !active.claim || active.dispatched)
      for (const id of pending) this.#interrupt(id)
      this.#bound()
      this.#store.recover()
    } finally { this.#deciding = false }
    this.sync()
    this.#store.start()
  }
  sync() {
    this.#open()
    this.#drain()
  }
  // Bar the complete matching set before the first abort listener or
  // acknowledgement can flush another adapter's buffered call.
  #bar(matches: (active: Lifetime) => boolean) {
    const ids: string[] = []
    for (const [id, active] of this.#active) if (matches(active)) {
      active.stopAdmission()
      ids.push(id)
    }
    return ids
  }
  #drain() {
    check(!this.#syncing && !this.#deciding, 'REENTRANT_SYNC')
    this.#syncing = true
    try {
      this.#bound()
      // A host may recycle its pending array and entries on the first ack.
      // Own this batch first, rebuilding shared commands once per object.
      const commands = new Map<Command, Command>()
      const withdrawals = readBatch(this.#host.withdrawals(), ({ command: raw, subject }) => {
        let c = commands.get(raw)
        if (!c) {
          c = recordedCommand(raw.requestId, raw.plan, raw.approval)
          check(c.payloadDigest === raw.payloadDigest, 'COMMAND_MISMATCH')
          commands.set(raw, c)
        }
        const chosen = Object.freeze({ platform: subject.platform, stableAccountId: subject.stableAccountId })
        return Object.freeze({ command: c, subject: chosen })
      })
      const local = localAuthority(this.#host)
      if (local) {
        const expected = new Set(local.stops().map(w => binding(w.command, w.subject)))
        for (const item of withdrawals) check(expected.delete(binding(item.command,item.subject)), 'INCOMPLETE_SYNC')
        check(!expected.size, 'INCOMPLETE_SYNC')
      }
      if (withdrawals.length) {
        const revoked = new Set(withdrawals.map(w => binding(w.command, w.subject)))
        const pending = this.#bar(active => revoked.has(active.binding))
        try {
          for (const w of withdrawals) this.#stopWithdrawal(w)
        } catch (error) {
          // A failed prefix leaves the tail unacknowledged. Its grants
          // were already withdrawn, independently of the local STOP rows.
          for (const id of pending) this.#interrupt(id)
          throw error
        }
      }
      local?.beginSync()
      syncResult(this.#host.synchronize())
      // No host callback during ledger writes. The commit includes every
      // dispute and proof. Only matched, durably verified events can leave.
      const pending = readBatch(this.#host.inbox(), receipt)
      for (const e of pending) check(syncResult(this.#host.verify(e)) === true, 'UNVERIFIED_INBOX')
      local?.checkInbox(pending)
      if (!pending.length) return
      const accepted = this.#store.write(db => observeBatch(db, pending))
      if (!accepted.length) return
      this.#bound()
      confirmReceipts(this.#host, accepted, () => {
        if (accepted.length > 1 && this.#host.acknowledgeBatch) {
          syncResult(this.#host.acknowledgeBatch(Object.freeze(accepted)))
        } else for (const e of accepted) syncResult(this.#host.acknowledge(e))
      })
      local?.checkAccepted(accepted)
    } catch (error) {
      this.#store.term = undefined
      throw error
    } finally { this.#syncing = false }
  }
  get(requestId: string) {
    this.#open()
    this.#access(requestId, 'READ')
    const db = this.#store.db
    return transaction(db, () => batch(db, requestId), true)
  }
  // For controllers that own the entire deployment. Check the exact set
  // without exposing any missing IDs. Includes withdrawals without a batch.
  assertRequestIndex(requestIds: readonly string[]): void {
    this.#open()
    this.#guardDecision(() => {
      requireThat(Array.isArray(requestIds), 'REQUEST_INDEX_MISMATCH')
      const ids = copy(requestIds)
      const expected = new Set(ids)
      requireThat(expected.size === ids.length, 'REQUEST_INDEX_MISMATCH')
      for (const request of ids) access(this.#host, request, 'READ')
      this.#store.verifyFiles()
      const db = this.#store.db
      transaction(db, () => {
        for (const row of db.prepare('SELECT request FROM commands').iterate())
          requireThat(typeof row.request === 'string' && expected.delete(row.request), 'REQUEST_INDEX_MISMATCH')
        requireThat(!expected.size, 'REQUEST_INDEX_MISMATCH')
      }, true)
    })
  }
  #load(targetId: string, purpose: 'READ' | 'STOP' | 'REPORT' = 'READ') {
    const o = original(this.#store.db, targetId)
    this.#access(o.command.requestId, purpose)
    return o
  }
  target(targetId: string) {
    this.#open()
    return view(this.#store.db, this.#load(targetId))
  }

  #decide<T>(term: string, point: Checkpoint, c: Command, selected: readonly PlannedTarget[],
    work: (db: DatabaseSync, now: number) => T, options: DecisionOptions<T> = {}): T {
    this.#open()
    return this.#guardDecision(() => decide(this.#host, this.#store, this.#adapter, term, point, c, selected, work, options))
  }
  // A stop acknowledgement can flush an unrelated buffered receiver.
  // Preserve the outer guard while checking that existing dispatch.
  #guardDecision<T>(work: () => T) {
    const prior = this.#deciding
    this.#deciding = true
    try { return work() }
    finally { this.#deciding = prior }
  }

  confirm(requestId: string, plan: Plan, approval: Approval) {
    this.#open()
    this.#access(requestId, 'READ')
    const record = stored(this.#store.db, requestId)
    const c = record ? recordedCommand(requestId, plan, approval) : command(requestId, plan, approval)
    if (record) requireThat(record.command.payloadDigest === c.payloadDigest, 'ID_CONFLICT')
    else this.#decide(this.#store.ready(), 'REGISTER', c, c.plan.targets, db => register(db, c, false))
    return this.get(requestId)!
  }
  #holder(id: string) {
    const claim = this.#active.get(id)?.claim
    return claim && claim.term === this.#store.term ? claim : undefined
  }
  #commitStop(reason: 'cancel' | 'withdraw',
    select: (db: DatabaseSync) => { t: TargetState; expected: number } | undefined) {
    let id: string | undefined
    try {
      const stopped = this.#store.write(db => {
        const selected = select(db)
        if (!selected) return
        const { t, expected } = selected
        stop(db, t, expected, this.#holder(t.targetId))
        // A retry can still owe the original borrower an interrupt after
        // failed stop readback. Only a lookup admitted after that stop is
        // independent of it. Withdrawal revokes the lookup's authority too.
        const active = this.#active.get(t.targetId)
        if (active && (!active.startedStopped || reason === 'withdraw')) id = t.targetId
        return original(db, t.targetId).state.stop!
      })
      if (id) this.#interrupt(id)
      return stopped
    } catch (error) {
      // A failed witness can follow a successful execution commit.
      // Interrupt only if the durable stop survived the transaction.
      if (id && this.#active.has(id) && !this.#store.db.isTransaction) {
        try {
          if (original(this.#store.db, id).state.stopped) this.#interrupt(id)
        } catch (readback) {
          throw new AggregateError([error, readback], 'STOP_UNCONFIRMED')
        }
      }
      throw error
    }
  }
  cancel(targetId: string, expected: number) {
    this.#open()
    this.#load(targetId, 'STOP')
    return freeze(this.#commitStop('cancel', db => ({ t: original(db, targetId).state, expected }))!)
  }
  #stopReply(invoke: () => void, stage: 'request' | 'ack') {
    // Both a synchronous failure and a deferred reply can leave a stop
    // pending. Do not admit new work under an uncertain execution term.
    this.#deciding = true
    try { syncResult(invoke()) }
    catch (error) {
      if (stage === 'ack' || !grantRefused(error)) this.#store.term = undefined
      throw error
    } finally { this.#deciding = false }
  }
  withdraw(requestId: string, plan: Plan, approval: Approval, subject: TargetKey) {
    this.#open()
    this.#access(requestId, 'STOP')
    const c = recordedCommand(requestId, plan, approval)
    const chosen = freeze({ platform: subject.platform, stableAccountId: subject.stableAccountId })
    requireThat(c.plan.targets.some(t => key(t) === key(chosen)), 'WRONG_SUBJECT')
    try {
      // A host may commit and synchronously flush a buffered call
      // before it returns the withdrawal reply.
      this.#withdrawing = binding(c, chosen)
      const item = Object.freeze({ command: c, subject: chosen })
      try {
        requestStop(this.#host, item, () => {
          this.#stopReply(() => this.#host.withdraw(c, chosen), 'request')
        })
      } finally { this.#withdrawing = undefined }
      this.#stopWithdrawal(item)
    } catch (error) {
      // A lost reply can follow a committed revocation. Interrupt the
      // original call only. Never invent a durable STOP or acknowledge it.
      if (!grantRefused(error)) {
        this.#store.term = undefined
        const match = binding(c, chosen)
        for (const id of this.#bar(active => active.binding === match)) this.#interrupt(id)
      }
      throw error
    }
  }
  #stopWithdrawal(w: Withdrawal) {
    const c = w.command
    const index = c.plan.targets.findIndex(t => key(t) === key(w.subject))
    requireThat(index >= 0, 'WRONG_SUBJECT')
    this.#commitStop('withdraw', db => {
      const r = register(db, c, true)
      if (!r.batchId) return
      const t = original(db, r.ids[index]!).state
      check(key(t) === key(w.subject))
      return { t, expected: t.version }
    })
    this.#bound()
    proveStop(this.#host, w, this.#store.identity, () => {
      this.#stopReply(() => this.#host.confirmStop(w), 'ack')
    })
  }
  reportManual(targetId: string, report: ManualReport) {
    this.#open()
    this.#load(targetId, 'REPORT')
    const data = copy(report)
    exact(data, 'source work time')
    id(data.source)
    id(data.work)
    integer(data.time)
    this.#store.write(db => {
      const t = original(db, targetId).state
      requireThat(t.state === 'HANDOFF' || t.state === 'UNKNOWN', 'NOT_REPORTABLE')
      const values = [targetId, data.source, data.work, data.time]
      scopedChange(db, 'INSERT OR IGNORE INTO reports VALUES(?,?,?,?)', ...values)
      check(one(db, 'SELECT 1 FROM reports WHERE id=? AND source=? AND work=? AND time=?', ...values))
    })
  }
  async run(targetId: string, expected: number) {
    return this.#use(targetId, expected, 'RUN')
  }
  async beginHandoff(targetId: string, expected: number) {
    return this.#use(targetId, expected, 'HANDOFF')
  }
  #scope(o: Original): LookupScope {
    const op = lookupCandidate(o.state)
    requireThat(nextAction(o) === 'VERIFY_ONLY' && op, 'NO_LOOKUP')
    return freeze({storeId:this.#store.identity, requestId:o.command.requestId, payloadDigest:o.command.payloadDigest,
      platform:o.target.platform, stableAccountId:o.target.stableAccountId, targetId:o.state.targetId, operationId:op.operationId})
  }
  lookupScope(targetId: string) {
    this.#open()
    this.#store.ready()
    return this.#scope(this.#load(targetId))
  }
  async reconcile(targetId: string, expected = this.target(targetId).version, approval?: LookupApproval) {
    return this.#use(targetId, expected, 'VERIFY_ONLY', approval === undefined ? undefined : approvalSnapshot(approval))
  }
  async #use(targetId: string, expected: number, mode: 'RUN' | 'HANDOFF' | 'VERIFY_ONLY', approval?: LookupApproval): Promise<Execution> {
    this.#open()
    const term = this.#store.ready()
    requireThat(!this.#active.has(targetId), 'ALREADY_ACTIVE')
    // Promise initialization can synchronously stop, claim or close. Allocate
    // before taking the one snapshot used for admission and stop replay.
    const life = new Lifetime(this.#closed.promise)
    const errors: unknown[] = []
    const done = Promise.withResolvers<void>()
    this.#open()
    this.#store.ready(term)
    requireThat(!this.#active.has(targetId), 'ALREADY_ACTIVE')
    const o = this.#load(targetId)
    expect(o.state, expected)
    requireThat(nextAction(o) === mode, 'NOT_RUNNABLE')
    if (mode !== 'VERIFY_ONLY') requireCurrentWrite(o.command, [o.target])
    if (mode !== 'VERIFY_ONLY') checkGuard(this.#store.db, o)
    life.startedStopped = o.state.stopped
    life.binding = binding(o.command, o.target)
    this.#active.set(targetId, life)
    try {
      this.#calling.run(life, () => {
        life.scope.task('borrowers', async () => {
          try { await this.#execute(life, o, term, mode, errors, approval) }
          catch (error) { errors.push(error) }
          finally { done.resolve() }
        }, 100)
      })
      await done.promise
      const cleanup = await this.#calling.run(life, () => life.scope.close())
      if (cleanup.length) {
        try {
          this.#store.write(db => {
            for (const failure of cleanup)
              change(db, 'INSERT INTO cleanup VALUES(?,?,?)', targetId, life.operationId, failure.resource)
          })
        } catch (error) { errors.push(error) }
      }
      if (!errors.length) {
        try { return { target: view(this.#store.db, this.#load(targetId)), cleanup } }
        catch (error) { errors.push(error) }
      }
      // A failed final read also prevents returning the cleanup report.
      errors.push(...cleanup.map(f => f.error))
      if (errors.length > 1) throw new AggregateError(errors, 'EXECUTION_FAILED')
      throw errors[0]
    } finally {
      this.#active.delete(targetId)
      life.finish()
    }
  }

  async #execute(life: Lifetime, o: Original, term: string, mode: string, errors: unknown[], approval?: LookupApproval) {
    const { state: t, command: c, target } = o
    const { targetId, version } = t
    const manual = mode === 'HANDOFF'
    const lookup = mode === 'VERIFY_ONLY'
    const scope = lookup ? this.#scope(o) : undefined
    let pending: Promise<void> | undefined
    // This is a veto, never a second grant. A synchronous local receipt
    // can settle or dispute the operation between dispatch and acceptance.
    const dispatch = (expected: number, verify: (db: DatabaseSync, now: number) => Delivery) => {
      const point = lookup ? 'LOOKUP' : manual ? 'DISPLAY' : 'DELIVER'
      const options = scope
        ? {lookup:{scope, ...(approval ? {approval} : {})}}
        : {objects:t.objects}
      if (approval) requireThat(scope && digest(approval.scope) === digest(scope), 'LOOKUP_SCOPE')
      // Only replay the terminal read. Never repeat registration, claim,
      // permit, handoff intent or the adapter call itself.
      const validate = (accept?: DecisionOptions<Delivery>['accept']) => this.#guardDecision(() =>
        decide(this.#host, this.#store, this.#adapter, term, point, c, [target], verify,
          accept ? { ...options, accept } : options))
      this.#open()
      const d = validate()
      life.dispatch(this.#adapter, lookup ? 'lookup' : manual ? 'handoff' : 'perform', d, () => {
        this.#store.ready(term)
        requireThat(this.#withdrawing !== life.binding, 'REVOKED')
        requireThat(one(this.#store.db, 'SELECT 1 FROM targets WHERE id=? AND version=?',
          targetId, expected), 'VERSION_CONFLICT')
      }, validate)
      return d
    }
    const current = (db: DatabaseSync, now: number) => {
      const loaded = original(db, targetId)
      check(loaded.command.payloadDigest === c.payloadDigest, 'CHANGED_COMMAND')
      if (!lookup) objectsValid(loaded.state.objects, now)
      return loaded
    }
    try {
      if (lookup) {
        // Resolving a method can itself run a local accessor. Resolve it
        // before the final checks, then call exactly that method.
        const lookupOperation = this.#adapter.lookup
        const d = dispatch(version, (db, now) => {
          const record = current(db, now)
          expect(record.state, version)
          const op = lookupCandidate(record.state)
          requireThat(op, 'NO_LOOKUP')
          requireThat(scope && digest(this.#scope(record)) === digest(scope), 'LOOKUP_SCOPE')
          life.operationId = op.operationId
          return delivery(record, op.operationId)
        })
        pending = Reflect.apply(lookupOperation, this.#adapter, [d, life.signal])
      } else {
        const bytes = await life.material(this.#media, target, target.steps[t.operations.length]!)
        life.signal.throwIfAborted()
        const token = this.#decide(term, manual ? 'HANDOFF' : 'CLAIM', c, [target],
          (db, now) => claim(db, current(db, now), version, term, manual),
          { committed: v => { life.claim = v; life.operationId = v.op } })
        if (!manual) {
          await life.settlement(this.#checkpoint?.('INTENT', targetId))
          life.signal.throwIfAborted()
          this.#decide(term, 'PERMIT', c, [target], (db, now) => permit(db, current(db, now), token))
        }
        await life.settlement(this.#checkpoint?.(manual ? 'HANDOFF' : 'PERMITTED', targetId))
        life.signal.throwIfAborted()
        const deliver = manual ? this.#adapter.handoff : this.#adapter.perform
        const d = dispatch(token.version, (db, now) => {
          const record = current(db, now)
          verifyClaim(db, record, token, manual, !manual)
          return delivery(record, token.op)
        })
        pending = Reflect.apply(deliver, this.#adapter, [d, bytes, life.signal])
      }
    } catch (error) { errors.push(error) }
    if (pending) {
      try { await life.settlement(pending) } catch (error) { errors.push(error) }
    }
    const owner = life.claim
    // A lookup can durably stage a receipt and then throw before it
    // returns a Promise. Drain by operation, independent of error timing.
    if (life.operationId !== null) {
      try { this.#drain() } catch (error) { errors.push(error) }
    }
    if (!manual && owner) this.#finish(owner)
  }

  #finish(owner: Claim) {
    this.#store.write(db => {
      const t = original(db, owner.id).state
      const op = issued(t)
      if (op?.operationId !== owner.op || op.status !== 'IN_FLIGHT') return
      const unsent = canAttest(db, t, this.#holder(owner.id))
      settle(db, t, unsent ? 'NOT_SENT' : 'UNKNOWN')
      forget(db, owner.id)
      save(db, t)
    })
  }

  #interrupt(id: string) {
    const life = this.#active.get(id)
    if (life) void this.#calling.run(life, () => life.stop())
  }

  close(): Promise<void> {
    const caller = this.#calling.getStore()
    // A borrower or disposer waiting on its own controller creates a cycle.
    requireThat(!caller || ![...this.#active.values()].includes(caller), 'REENTRANT_CLOSE')
    requireThat(!this.#deciding && !this.#syncing, 'CONTROLLER_UNAVAILABLE')
    if (!this.#closing) {
      this.#closing = this.#closed.promise
      const ids = this.#bar(() => true)
      Promise.all(ids.map(id => this.#active.get(id)!.finished.promise)).then(() => this.#store.close())
        .then(this.#closed.resolve, this.#closed.reject)
      for (const id of ids) this.#interrupt(id)
    }
    return this.#closing
  }
}

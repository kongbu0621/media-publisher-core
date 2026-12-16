import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { CleanupReport } from '@kongbu0621/async-resource-scope'
import { command, copy, exact, freeze, id, integer, key, requireThat, syncResult } from './contract.js'
import type { Approval, Command, Plan, PlannedTarget, TargetKey } from './contract.js'
import {
  batch, canAttest, checkGuard, checkPending, claim, expect, forget, issued, Ledger, original, permit,
  register, save, settle, stop, stored, verifyClaim, view
} from './ledger.js'
import type { Claim, ManualReport, Original, TargetState, TargetView } from './ledger.js'
import { checkAdapter, checkWindow, delivery, Lifetime, objectsValid } from './execution.js'
import type { Adapter, Media } from './execution.js'
import { observe, receipt } from './events.js'
import { isFinalCheck, type Checkpoint, type Host, type Withdrawal } from './host.js'
import { change, check, one, scopedChange, transaction } from './sqlite.js'

export { createPlan, createPlan as plan, approvalFor, Refusal } from './contract.js'
export { revision } from './execution.js'
export type * from './contract.js'
export type { Host, Checkpoint, Challenge, Reply, Withdrawal, Sender } from './host.js'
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

export class Publisher {
  readonly #store: Ledger
  readonly #host: Host
  readonly #adapter: Adapter
  readonly #media: Media
  readonly #checkpoint: Options['checkpoint']
  readonly #active = new Map<string, Lifetime>()
  readonly #calling = new AsyncLocalStorage<Lifetime>()
  #closing?: Promise<void>
  #deciding = false
  #syncing = false
  constructor(options: Options) {
    this.#host = options.host
    this.#adapter = options.adapter
    this.#media = options.media
    this.#checkpoint = options.checkpoint
    this.#store = new Ledger(options.directory, options.initialize === true)
  }
  #open() {
    requireThat(!this.#closing && !this.#deciding && !this.#syncing, 'CONTROLLER_UNAVAILABLE')
  }
  #access(request: string, purpose: 'READ' | 'STOP' | 'REPORT') {
    // No callback may enter between testing and reserving an active slot,
    // or start closing the controller before that slot is visible.
    this.#deciding = true
    try { access(this.#host, request, purpose) }
    finally { this.#deciding = false }
  }
  recover() {
    this.#open()
    this.#store.recover()
    this.sync()
    this.#store.start()
  }
  sync() {
    this.#open()
    this.#drain()
  }
  #drain() {
    check(!this.#syncing && !this.#deciding, 'REENTRANT_SYNC')
    this.#syncing = true
    try {
      for (const w of syncResult(this.#host.withdrawals())) this.#stopWithdrawal(w)
      syncResult(this.#host.synchronize())
      for (const raw of syncResult(this.#host.inbox())) {
        const e = receipt(raw)
        check(syncResult(this.#host.verify(e)) === true, 'UNVERIFIED_INBOX')
        if (this.#store.write(db => observe(db, e))) syncResult(this.#host.acknowledge(e))
      }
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
  #load(targetId: string, purpose: 'READ' | 'STOP' | 'REPORT' = 'READ') {
    const o = original(this.#store.db, targetId)
    this.#access(o.command.requestId, purpose)
    return o
  }
  target(targetId: string) {
    this.#open()
    return view(this.#store.db, this.#load(targetId))
  }

  // Release both local transactions before calling the adapter. No await
  // between the final synchronous decision and the delivery.
  #decide<T>(term: string, point: Checkpoint, c: Command, selected: readonly PlannedTarget[],
    work: (db: DatabaseSync, now: number) => T, options: {
      committed?: (result: T) => void
      objects?: TargetState['objects']
    } = {}): T {
    this.#open()
    this.#store.ready(term)
    const nonce = randomUUID()
    const subjects = selected.map(({ platform, stableAccountId }) => ({ platform, stableAccountId }))
    let replies = 0, complete = false, open = true
    let result: T
    this.#deciding = true
    try {
      // The initial attestation can trigger a revocation before the host
      // takes its writer. Sample again on the side closest to the effect.
      const attest = () => { for (const target of selected) checkAdapter(this.#adapter, target) }
      const final = isFinalCheck(point)
      attest()
      const { committed, objects } = options
      const deadlines = objects?.length
        ? { objectsExpireAt: objects.reduce((end, o) => Math.min(end, o.expiresAt), Number.MAX_SAFE_INTEGER) }
        : {}
      const returned: unknown = this.#host.decide(freeze({ nonce, point, command: c, subjects, ...deadlines }), reply => {
        requireThat(open && ++replies === 1, 'INVALID_REPLY')
        requireThat(reply?.nonce === nonce && reply.allowed === true, 'DENIED')
        const now = reply.now
        integer(now)
        checkWindow(c, selected, now, point === 'LOOKUP')
        this.#store.ready(term)
        const links = reply.pending
        const pending = links === undefined ? undefined : copy(links)
        if (!final) attest()
        result = this.#store.write(db => {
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
      syncResult(returned, 'NO_REPLY')
      requireThat(replies <= 1, 'INVALID_REPLY')
      requireThat(returned === undefined && complete, 'NO_REPLY')
      this.#store.ready(term)
    } finally { open = false; this.#deciding = false }
    return result!
  }

  confirm(requestId: string, plan: Plan, approval: Approval) {
    this.#open()
    const c = command(requestId, plan, approval)
    this.#access(requestId, 'READ')
    const record = stored(this.#store.db, requestId)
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
  #stopReply(result: void) {
    try { syncResult(result) }
    catch (error) {
      this.#store.term = undefined
      throw error
    }
  }
  withdraw(requestId: string, plan: Plan, approval: Approval, subject: TargetKey) {
    this.#open()
    this.#access(requestId, 'STOP')
    const c = command(requestId, plan, approval)
    const chosen = freeze({ platform: subject.platform, stableAccountId: subject.stableAccountId })
    requireThat(c.plan.targets.some(t => key(t) === key(chosen)), 'WRONG_SUBJECT')
    this.#stopReply(this.#host.withdraw(c, chosen))
    this.#stopWithdrawal({ command: c, subject: chosen })
  }
  #stopWithdrawal(w: Withdrawal) {
    const { requestId, plan, approval } = w.command
    const c = command(requestId, plan, approval)
    const index = c.plan.targets.findIndex(t => key(t) === key(w.subject))
    requireThat(index >= 0, 'WRONG_SUBJECT')
    this.#commitStop('withdraw', db => {
      const r = register(db, c, true)
      if (!r.batchId) return
      const t = original(db, r.ids[index]!).state
      check(key(t) === key(w.subject))
      return { t, expected: t.version }
    })
    this.#stopReply(this.#host.confirmStop(w))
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
  async reconcile(targetId: string, expected = this.target(targetId).version) {
    return this.#use(targetId, expected, 'VERIFY_ONLY')
  }
  async #use(targetId: string, expected: number, mode: 'RUN' | 'HANDOFF' | 'VERIFY_ONLY'): Promise<Execution> {
    this.#open()
    const term = this.#store.ready()
    requireThat(!this.#active.has(targetId), 'ALREADY_ACTIVE')
    const o = this.#load(targetId)
    expect(o.state, expected)
    requireThat(view(this.#store.db, o).next === mode, 'NOT_RUNNABLE')
    if (mode !== 'VERIFY_ONLY') checkGuard(this.#store.db, o)
    const life = new Lifetime(o.state.stopped)
    this.#active.set(targetId, life)
    const errors: unknown[] = []
    const done = Promise.withResolvers<void>()
    try {
      this.#calling.run(life, () => {
        life.scope.task('borrowers', async () => {
          try { await this.#execute(life, o, term, mode, errors) }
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
      life.finished.resolve()
    }
  }

  async #execute(life: Lifetime, o: Original, term: string, mode: string, errors: unknown[]) {
    const { state: t, command: c, target } = o
    const { targetId, version } = t
    const manual = mode === 'HANDOFF'
    const lookup = mode === 'VERIFY_ONLY'
    let pending: Promise<void> | undefined
    const current = (db: DatabaseSync, now: number) => {
      const loaded = original(db, targetId)
      check(loaded.command.payloadDigest === c.payloadDigest, 'CHANGED_COMMAND')
      if (!lookup) objectsValid(loaded.state.objects, now)
      return loaded
    }
    try {
      if (lookup) {
        const d = this.#decide(term, 'LOOKUP', c, [target], (db, now) => {
          const record = current(db, now)
          expect(record.state, version)
          const op = issued(record.state)
          requireThat(op && (op.permit || op.action.step === 'HANDOFF'), 'NO_LOOKUP')
          life.operationId = op.operationId
          return delivery(record, op.operationId)
        })
        pending = this.#adapter.lookup(d, life.signal)
      } else {
        const bytes = await life.material(this.#media, target, target.steps[t.operations.length]!)
        life.signal.throwIfAborted()
        const token = this.#decide(term, manual ? 'HANDOFF' : 'CLAIM', c, [target],
          (db, now) => claim(db, current(db, now), version, term, manual),
          { committed: v => { life.claim = v; life.operationId = v.op } })
        if (!manual) {
          await this.#checkpoint?.('INTENT', targetId)
          life.signal.throwIfAborted()
          this.#decide(term, 'PERMIT', c, [target], (db, now) => permit(db, current(db, now), token))
        }
        await this.#checkpoint?.(manual ? 'HANDOFF' : 'PERMITTED', targetId)
        life.signal.throwIfAborted()
        const d = this.#decide(term, manual ? 'DISPLAY' : 'DELIVER', c, [target], (db, now) => {
          const record = current(db, now)
          verifyClaim(db, record, token, manual, !manual)
          return delivery(record, token.op)
        }, { objects: t.objects })
        pending = manual ? this.#adapter.handoff(d, bytes, life.signal) :
          this.#adapter.perform(d, bytes, life.signal)
      }
    } catch (error) { errors.push(error) }
    if (pending) {
      try { await pending } catch (error) { errors.push(error) }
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
    if (life) void this.#calling.run(life, () => life.scope.close())
  }

  close(): Promise<void> {
    const caller = this.#calling.getStore()
    // A borrower or disposer waiting on its own controller creates a cycle.
    requireThat(!caller || ![...this.#active.values()].includes(caller), 'REENTRANT_CLOSE')
    requireThat(!this.#deciding && !this.#syncing, 'CONTROLLER_UNAVAILABLE')
    if (!this.#closing) {
      const lives = [...this.#active.values()]
      this.#closing = Promise.all(lives.map(l => l.finished.promise)).then(() => this.#store.close())
      for (const id of this.#active.keys()) this.#interrupt(id)
    }
    return this.#closing
  }
}

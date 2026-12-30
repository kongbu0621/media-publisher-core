import { checkSource, custody, migrate, provision, type LegacyCustody } from './custody.js'
import { approvalSnapshot, authoritySchema, closeQueries, issueQuery, pair, queryEpoch, requireOwner, selectOwner,
  type LookupScope, type LookupTerms } from './authority.js'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { digest } from '@kongbu0621/media-platform-specs'
import { command, copy, exact, freeze, grantRefused, hash, id, integer, key, Refusal, requireThat, syncResult, verifyCommand } from './contract.js'
import type { Approval, Command, Plan, PlannedTarget, TargetKey } from './contract.js'
import { checkWindow } from './execution.js'
import { receipt, uniqueReceipts, type Receipt } from './events.js'
import { all, check, directory, isolatedChange, one, scopedChange } from './sqlite.js'
import { SimulationStore } from './queue.js'
import { bindAuthority, checkReceipts, confirmReceipts, checkRequest, stopOwner, isFinalCheck, readBatch, recordDecision, type Finalizer, type Host, type Challenge, type Reply, type Sender, type Withdrawal } from './ports.js'

// Only the built-in simulator can additionally check the underlying
// SQLite commits without re-entering a sender port after the last sample.
const receivers = new WeakMap<object, SimulationStore>()
export function bindReceiver(sender: Sender, store: SimulationStore) {
  receivers.set(sender, store)
}

const queue = `CREATE TABLE inbox(event TEXT PRIMARY KEY, data TEXT NOT NULL, seal TEXT NOT NULL) STRICT`
const source = queue + '; CREATE TABLE pauses(identity TEXT PRIMARY KEY) STRICT'
const schema = queue + `;
CREATE TABLE grants(request TEXT PRIMARY KEY, approval TEXT NOT NULL UNIQUE,
 data TEXT NOT NULL, binding TEXT NOT NULL, epoch TEXT NOT NULL) STRICT;
CREATE TABLE revoked(request TEXT REFERENCES grants(request), subject TEXT,
 pending INTEGER NOT NULL CHECK(pending IN (0,1)), PRIMARY KEY(request,subject)) STRICT;
CREATE TABLE clock(last INTEGER NOT NULL CHECK(last BETWEEN 0 AND 9007199254740991)) STRICT;
CREATE UNIQUE INDEX one_clock ON clock((1));
INSERT INTO clock VALUES(0)`

type Grant = { request: string; approval: string; data: string; binding: string; epoch: string }
function grant(db: DatabaseSync, request: string) {
  const row = one<Grant>(db, 'SELECT * FROM grants WHERE request=?', request)
  requireThat(row, 'NO_APPROVAL')
  const c = JSON.parse(row.data) as Command
  check(c.requestId === request && c.approval.approvalId === row.approval &&
    digest([c, row.epoch]) === row.binding, 'GRANT_MISMATCH')
  verifyCommand(db, row.binding, c)
  return { c, epoch: row.epoch }
}
// Keep the immutable grant separate from the mutable set of revocations.
// A moved, dropped or prematurely acknowledged row must not revoke the
// wrong subject or restore a prior authorization.
function hasSeals(db: DatabaseSync) {
  return !!one(db, "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='revocation_seals'")
}
function revocations(db: DatabaseSync, c: Command) {
  return all<{ subject: string; pending: number }>(db,
    'SELECT subject,pending FROM revoked WHERE request=? ORDER BY subject', c.requestId)
}
function revocationDigest(c: Command, rows: ReturnType<typeof revocations>) {
  return digest([c.payloadDigest, rows.map(r => [r.subject, r.pending])])
}
function checkedRevocations(db: DatabaseSync, c: Command) {
  const rows = revocations(db, c)
  const proof = hasSeals(db) ? one<{ seal: string; pending: number }>(db,
    'SELECT seal,pending FROM revocation_seals WHERE request=?', c.requestId) : undefined
  check(rows.length ? proof?.seal === revocationDigest(c, rows) &&
    proof.pending === Number(rows.some(row => row.pending)) : !proof, 'REVOCATION_MISMATCH')
  return rows
}
function sealRevocations(db: DatabaseSync, c: Command) {
  // Create on the first write only. Never synthesize seals from
  // unverified old rows. checkedRevocations must precede the change.
  db.exec(`CREATE TABLE IF NOT EXISTS revocation_seals(
    request TEXT PRIMARY KEY REFERENCES grants(request), seal TEXT NOT NULL,
    pending INTEGER NOT NULL CHECK(pending IN (0,1))) STRICT`)
  const rows = revocations(db, c)
  isolatedChange(db, `INSERT INTO revocation_seals VALUES(?,?,?)
    ON CONFLICT(request) DO UPDATE SET seal=excluded.seal,pending=excluded.pending`,
    c.requestId, revocationDigest(c, rows), Number(rows.some(row => row.pending)))
  checkedRevocations(db, c)
}

function pending(db: DatabaseSync) {
  return all<{ event: string; data: string; seal: string }>(db, 'SELECT * FROM inbox ORDER BY rowid').map(row => {
    const e = receipt(JSON.parse(row.data))
    check(e.eventId === row.event && digest(e) === row.seal, 'DAMAGED_INBOX')
    return e
  })
}
// The public arrays may be decorated, duplicated or truncated. Compare
// their ordered distinct originals with a separate durable read before
// accepting even the first item. Do not sort different observations.
function complete(store: SimulationStore, events: Receipt[], receiver = false) {
  const rows = all<{event:string;seal:string}>(store.db, receiver
    ? 'SELECT event,seal FROM events WHERE pending=1 ORDER BY rowid'
    : 'SELECT event,seal FROM inbox ORDER BY rowid')
  const distinct = uniqueReceipts(events)
  check(rows.length === distinct.length && rows.every((row,i) =>
    row.event === distinct[i]!.eventId && row.seal === digest(distinct[i]!)), 'INCOMPLETE_SYNC')
  return events
}
function present(db: DatabaseSync, e: Receipt) {
  const row = one<{ data: string; seal: string }>(db, 'SELECT * FROM inbox WHERE event=?', e.eventId)
  return !!row && row.seal === digest(e) && digest(JSON.parse(row.data)) === row.seal
}
// Each stage validates the complete incoming batch before writing. A
// failed insert leaves ownership upstream, including for earlier members.
function keep(store: SimulationStore, events: readonly Receipt[]) {
  const { db } = store
  store.retain(events, e => {
    if (present(db, e)) return false
    isolatedChange(db, 'INSERT INTO inbox VALUES(?,?,?)', e.eventId, JSON.stringify(e), digest(e))
    check(present(db, e), 'INBOX_NOT_SAVED')
    return true
  })
}

// The destination has already committed. Re-read every copy under its
// writer before the first upstream ack. A crash between commits can leave
// duplicate originals, never an unowned remainder of a batch.
function handover(store: SimulationStore, events: readonly Receipt[], acknowledge: () => void) {
  const destination = store.db
  store.write(() => {
    for (const e of events) check(present(destination, e), 'INBOX_NOT_SAVED')
    store.checked('pending', () => { syncResult(acknowledge()) })
  })
}

function remove(store: SimulationStore, events: readonly Receipt[]) {
  const { db } = store
  store.write(() => {
    for (const e of events) {
      check(present(db, e))
      isolatedChange(db, 'DELETE FROM inbox WHERE event=? AND seal=?', e.eventId, digest(e))
      check(!one(db, 'SELECT 1 FROM inbox WHERE event=?', e.eventId), 'ACK_FAILURE')
    }
  }, 'pending')
}

export interface HostOptions {
  initialize?: boolean
  /** Pin a separate execution directory before provisioning, if needed. */
  executionDirectory?: string
  /** Only for an unpaired old host. Supply an independently verified ledger ID. */
  legacyExecutionId?: string
  /** Original source and receiver commit stamps from a stopped legacy deployment. */
  legacyCustody?: LegacyCustody
  clock?: () => number
  /** For a worker using a live supervising process. Never reload an epoch from disk. */
  current?: (nonce: string) => { nonce: string; epoch: string; active: boolean }
  checkpoint?: (point: 'RETAINED' | 'STAGED' | 'ACK') => void
}

/** Local simulation of a trusted host and two durable handoff points.
 * Keep the host alive across worker restarts. A fresh host defaults to a
 * new epoch. The simulator has no account or external transport support. */
export class SimulatedHost implements Host {
  readonly #host: SimulationStore
  readonly #source: SimulationStore
  get #db() { return this.#host.db }
  readonly #location: string
  readonly #execution: string
  readonly #legacy: string|undefined
  readonly #sender: Sender
  #receiver: SimulationStore | undefined
  readonly #options: HostOptions
  readonly #epoch = randomUUID()
  readonly #blocked = new Set<string>()
  #synced = false
  #lastSample = 0

  constructor(path: string, sender: Sender, options: HostOptions = {}) {
    const dir = directory(path)
    this.#execution = directory(options.executionDirectory ?? path)
    this.#location = digest([dir, this.#execution])
    this.#legacy = options.legacyExecutionId
    this.#sender = sender
    this.#receiver = receivers.get(sender)
    this.#options = options
    check(existsSync(join(dir, 'host.sqlite')) === existsSync(join(dir, 'source.sqlite')), 'MISSING_STORE')
    this.#host = new SimulationStore(dir, 'host', schema + ';' + authoritySchema(this.#location), options.initialize === true)
    try { this.#source = new SimulationStore(dir, 'source', source, options.initialize === true) }
    catch (e) { this.#host.close(); throw e }
    try { provision(this.#host, this.#source, receivers.get(sender)) }
    catch (e) { this.close(); throw e }
    const preflight = (root: string) => {
      check(root === this.#execution, 'EXECUTION_MISMATCH')
      const legacy = one<{user_version:number}>(this.#db, 'PRAGMA user_version')!.user_version === 2
      if (legacy) check(this.#legacy, 'LEGACY_EXECUTION_REQUIRED')
      if (legacy || one(this.#db, 'SELECT 1 FROM authority WHERE ledger IS NOT NULL'))
        check(existsSync(join(root, 'controller.sqlite')) && existsSync(join(root, 'execution.sqlite')), 'MISSING_STORE')
    }
    bindAuthority(this, {
      preflight,
      verifyFiles: () => {
        this.#host.verifyFiles()
        this.#source.verifyFiles()
        this.#receiver?.verifyFiles()
      },
      beginSync: () => { this.#synced = false },
      checkInbox: events => {
        check(this.#synced, 'INCOMPLETE_SYNC')
        complete(this.#host,events)
      },
      checkAccepted: events => this.#host.snapshot(() => {
        for (const e of events)
          check(!one(this.#db, 'SELECT 1 FROM inbox WHERE event=?', e.eventId), 'INCOMPLETE_SYNC')
      }),
      stops: () => this.#withdrawals(),
      checkStop: (item, pending) => this.#host.snapshot(() => {
        const c = grant(this.#db, item.command.requestId).c
        const row = checkedRevocations(this.#db,c).find(r => r.subject === key(item.subject))
        check(c.payloadDigest === item.command.payloadDigest && row?.pending === Number(pending), 'UNCONFIRMED_STOP')
      }),
      prepareCustody: adapter => {
        const actual = receivers.get(adapter)
        if (actual && this.#receiver) check(actual === this.#receiver, 'RECEIVER_MISMATCH')
        // A sender may wrap the public methods of the actual adapter.
        // Keep its progress checks, but pin the underlying receiver too.
        const receiver = this.#receiver ?? actual
        const peer = custody(this.#host, this.#source, receiver, true)
        check(!peer || receiver, 'CUSTODY_MISMATCH')
        this.#receiver = receiver
      },
      select: (store, empty) => selectOwner(this.#db, this.#location, store, this.#legacy, empty),
      paired: store => requireOwner(this.#db, this.#location, store)
    })
  }
  close() { try { this.#source.close() } finally { this.#host.close() } }
  bindExecution(storeId: string, root: string, previous: string|null, empty: boolean) {
    check(root === this.#execution, 'EXECUTION_MISMATCH')
    const owner = pair(this.#db, this.#location, storeId, previous, fn => this.#host.write(fn), this.#legacy, empty)
    if (previous) {
      migrate(this.#host, this.#source, receivers.get(this.#sender), this.#options.legacyCustody, owner)
      checkSource(this.#host, this.#source)
    }
    return owner
  }
  approveLookup(scope: LookupScope, terms: LookupTerms) {
    const values = copy(terms)
    exact(values, 'lookupId startsAt expiresAt approvedBy authorizationRef')
    const a = approvalSnapshot({ ...values, scope })
    this.#host.write(() => {
      const c = grant(this.#db, a.scope.requestId).c
      requireThat(!checkedRevocations(this.#db, c).some(r => r.subject === key(a.scope) && r.pending), 'STOP_PENDING')
      issueQuery(this.#db, this.#location, c, a, this.#current(randomUUID()))
    })
    return a
  }
  revokeLookup(lookupId: string) {
    id(lookupId)
    this.#host.write(() => {
      requireThat(closeQueries(this.#db, this.#location, a => a.lookupId === lookupId), 'NO_APPROVAL')
    })
  }
  access(_requestId: string, _purpose: 'READ' | 'STOP' | 'REPORT') { return true }
  #current(nonce: string) {
    const current = this.#options.current
    if (current === undefined) return this.#epoch
    const reply = syncResult(Reflect.apply(current, this.#options, [nonce]))
    requireThat(reply?.nonce === nonce && reply.active === true, 'HOST_UNAVAILABLE')
    const epoch = reply.epoch
    id(epoch)
    return epoch
  }
  approve(plan: Plan, approval: Approval) {
    const c = command(approval.requestId, plan, approval)
    this.#host.write(() => {
      const epoch = this.#current(randomUUID())
      const seal = digest([c, epoch])
      if (!one(this.#db, 'SELECT 1 FROM grants WHERE request=?', c.requestId))
        isolatedChange(this.#db, 'INSERT INTO grants VALUES(?,?,?,?,?)', c.requestId, c.approval.approvalId, JSON.stringify(c), seal, epoch)
      const saved = grant(this.#db, c.requestId)
      requireThat(saved.epoch === epoch && saved.c.payloadDigest === c.payloadDigest, 'ID_CONFLICT')
    })
  }
  #pause(identity: string) {
    // A failed handover also keeps a local fallback.
    this.#blocked.add(identity)
    checkSource(this.#host, this.#source)
    this.#source.write(() => {
      scopedChange(this.#source.db, 'INSERT OR IGNORE INTO pauses VALUES(?)', identity)
      check(one(this.#source.db, 'SELECT 1 FROM pauses WHERE identity=?', identity), 'PAUSE_NOT_SAVED')
    }, 'pauses')
    this.#blocked.delete(identity)
  }
  #clearPauses(ids: string[]) {
    checkSource(this.#host, this.#source)
    const where = ' WHERE identity IN (' + ids.map(() => '?').join(',') + ')'
    this.#source.write(() => {
      scopedChange(this.#source.db, 'DELETE FROM pauses' + where, ...ids)
      check(!one(this.#source.db, 'SELECT 1 FROM pauses' + where, ...ids), 'PAUSE_NOT_CLEARED')
    }, 'pauses')
    for (const identity of ids) this.#blocked.delete(identity)
  }
  #clearInvalidPause(identity: string, reason: string, lookup: () => Command) {
    if (!this.#blocked.has(identity) && !one(this.#source.db, 'SELECT 1 FROM pauses WHERE identity=?', identity)) return
    // An approval and a matching new pause may have arrived since the
    // failed read. Disprove the request again under the grant writer.
    this.#host.write(() => {
      try { lookup() }
      catch (error) {
        if (!(error instanceof Refusal) || error.message !== reason) throw error
        return this.#clearPauses([identity])
      }
      throw Error('GRANT_CHANGED')
    })
  }
  #revoke(request: string, subject: TargetKey, withdrawal?: Command) {
    id(request)
    const k = key(subject)
    if (withdrawal) {
      hash(withdrawal.payloadDigest)
      requireThat(withdrawal.plan.targets.some(t => key(t) === k), 'WRONG_SUBJECT')
    }
    // A read fault can precede discovery of the grant's payload. Keep that
    // uncertainty separate from confirmed, payload-bound pause identities.
    const unread = (payload: string | null) => digest(['grant-read/v1', request, k, payload])
    const provisional = unread(withdrawal?.payloadDigest ?? null)
    const lookup = () => {
      const saved = grant(this.#db, request).c
      requireThat(!withdrawal || withdrawal.payloadDigest === saved.payloadDigest, 'ID_CONFLICT')
      requireThat(saved.plan.targets.some(t => key(t) === k), 'WRONG_SUBJECT')
      return saved
    }
    let c: Command
    try { c = lookup() }
    catch (error) {
      try {
        if (grantRefused(error))
          this.#clearInvalidPause(provisional, error.message, lookup)
        else this.#pause(provisional)
      } catch (pause) { throw new AggregateError([error, pause], 'REVOCATION_FAILED') }
      throw error
    }
    const withdraw = !!withdrawal
    const identity = digest([c.payloadDigest, k, withdraw])
    // Make the pause visible to other workers before contending for
    // the host writer. Keep the existing payload-bound identity for retries.
    const failures: unknown[] = []
    try { this.#pause(identity) } catch (error) { failures.push(error) }
    // A full staging store must not discard a revocation the host can
    // still save. Preserve each failed write for explicit retry.
    try {
      this.#host.write(() => {
        requireThat(grant(this.#db, request).c.payloadDigest === c.payloadDigest, 'ID_CONFLICT')
        checkedRevocations(this.#db, c)
        isolatedChange(this.#db, `INSERT INTO revoked VALUES(?,?,?) ON CONFLICT(request,subject)
          DO UPDATE SET pending=max(pending,excluded.pending)`, c.requestId, k, Number(withdraw))
        const row = one<{ pending: number }>(this.#db, 'SELECT pending FROM revoked WHERE request=? AND subject=?', c.requestId, k)
        check(row && (!withdraw || row.pending === 1), 'REVOCATION_NOT_SAVED')
        sealRevocations(this.#db, c)
        // Legacy v2 has no independent query grants. An offline supervisor
        // must still be able to stop the original command before migration.
        if (one<{user_version:number}>(this.#db, 'PRAGMA user_version')!.user_version === 4)
          closeQueries(this.#db, this.#location, a => a.scope.requestId === request && key(a.scope) === k)
      })
    } catch (error) {
      if (failures.length) throw new AggregateError([...failures, error], 'REVOCATION_FAILED')
      throw error
    }
    if (failures.length) throw failures[0]
    // Only a completed withdrawal also satisfies a plain revocation.
    const cleared = [identity, provisional]
    if (withdraw) cleared.push(digest([c.payloadDigest, k, false]), unread(null))
    this.#clearPauses(cleared)
  }
  revoke(requestId: string, subject: TargetKey) {
    this.#revoke(requestId, subject)
  }
  withdraw(c: Command, subject: TargetKey) {
    checkRequest(this,c,subject)
    this.#revoke(c.requestId, subject, c)
  }
  withdrawals() { return this.#withdrawals() }
  #withdrawals() {
    return this.#host.snapshot(() => {
      // The two queues must agree. Looking only at pending revocations
      // would miss a deleted stop. Completed grants need no plan replay.
      const requests = 'SELECT DISTINCT request FROM revoked WHERE pending=1' +
        (hasSeals(this.#db) ? ' UNION SELECT request FROM revocation_seals WHERE pending=1' : '')
      return all<{ request: string }>(this.#db, requests).flatMap(({ request }) => {
        const c = grant(this.#db, request).c
        return checkedRevocations(this.#db, c).filter(row => row.pending).map(row => {
          const t = c.plan.targets.find(t => key(t) === row.subject)
          check(t)
          return freeze({ command: c, subject: { platform: t.platform, stableAccountId: t.stableAccountId } })
        })
      })
    })
  }
  confirmStop(w: Withdrawal) {
    this.#host.write(() => {
      requireOwner(this.#db, this.#location, stopOwner(this,w))
      const request = w.command.requestId
      check(grant(this.#db, request).c.payloadDigest === w.command.payloadDigest)
      checkedRevocations(this.#db, w.command)
      isolatedChange(this.#db, 'UPDATE revoked SET pending=0 WHERE request=? AND subject=? AND pending=1', request, key(w.subject))
      check(one(this.#db, 'SELECT 1 FROM revoked WHERE request=? AND subject=? AND pending=0', request, key(w.subject)))
      sealRevocations(this.#db, w.command)
    })
  }

  #requireReady() {
    const peer = custody(this.#host, this.#source, this.#receiver)
    check(!peer || this.#receiver, 'CUSTODY_MISMATCH')
    this.#source.checked('pauses', () => {
      requireThat(!this.#blocked.size && this.#synced && !one(this.#source.db, 'SELECT 1 FROM pauses'), 'HOST_PAUSED')
    })
  }

  #senderEvents() {
    // A port may recycle its buffers as soon as verification starts.
    // Own every value before the first callback, including for admission.
    // A wrapper is not a new source of truth. The actual adapter was
    // selected before recovery, even when its public sender is decorated.
    const receiver = this.#receiver
    const before = receiver?.progress()
    const events = readBatch(this.#sender.pending(), receipt)
    if (receiver) {
      check(receiver.progress() === before, 'EVIDENCE_CHANGED')
      complete(receiver,events,true)
    }
    return events
  }

  #verified(envelopes: Receipt[]) {
    for (const e of envelopes) check(syncResult(this.#sender.verify(e)) === true, 'UNVERIFIED_SOURCE')
    return Object.freeze(uniqueReceipts(envelopes))
  }

  #evidenceVersion() {
    const read = this.#sender.progress
    const stamp = read === undefined ? null : syncResult(read.call(this.#sender))
    if (read !== undefined) id(stamp)
    return JSON.stringify([stamp, this.#source.progress()])
  }

  #localVersion() {
    const receiver = receivers.get(this.#sender)
    receiver?.checked('pending')
    this.#source.checked('pending')
    this.#host.checked('pending')
    // A wrapped or independent sender has no private SQLite handle.
    // Its local progress read must also bracket both clock samples.
    if (!receiver) return this.#evidenceVersion()
    return JSON.stringify([receiver.progress(), this.#source.progress()])
  }

  #unchanged(snapshot: string) {
    this.#requireReady()
    requireThat(this.#evidenceVersion() === snapshot, 'EVIDENCE_CHANGED')
  }

  #requireEpoch(nonce: string, epoch: string) {
    requireThat(this.#current(nonce) === epoch, 'HOST_CHANGED')
  }

  #sample(saved: { last: number }) {
    const clock = this.#options.clock
    const now = clock === undefined ? Date.now() : syncResult(Reflect.apply(clock, this.#options, []))
    integer(now)
    requireThat(now >= saved.last && now >= this.#lastSample, 'CLOCK_ROLLBACK')
    this.#lastSample = now
    return now
  }

  #decisionTime(epoch: string, saved: { last: number }) {
    // The supervisor can take time to respond. Never reuse the timestamp
    // or the nonce from before that confirmation.
    this.#requireEpoch(randomUUID(), epoch)
    return this.#sample(saved)
  }

  #saveTime(last: number) {
    const now = this.#lastSample
    if (now > last) isolatedChange(this.#db, 'UPDATE clock SET last=?', now)
    check(one(this.#db, 'SELECT 1 FROM clock WHERE last=?', now))
  }

  #authorization(q: Challenge, c: Command, publisher: string) {
    requireOwner(this.#db, this.#location, q.storeId)
    if (q.point !== 'LOOKUP') {
      requireThat(!q.lookup, 'LOOKUP_SCOPE')
      return publisher
    }
    const request = q.lookup
    requireThat(request && request.scope.storeId === q.storeId && q.subjects.length === 1 &&
      key(request.scope) === key(q.subjects[0]!), 'LOOKUP_SCOPE')
    return queryEpoch(this.#db, this.#location, c, request) ?? publisher
  }

  #window(q: Challenge, c: Command, target: PlannedTarget, end: number) {
    checkWindow(q.lookup?.approval ? {approval:q.lookup.approval} : c, [target], end, q.point === 'LOOKUP')
    if (q.objectsExpireAt !== undefined) {
      integer(q.objectsExpireAt)
      requireThat(end < q.objectsExpireAt, 'EXPIRED_OBJECT')
    }
  }

  #acceptance(q: Challenge, c: Command, target: PlannedTarget, epoch: string, sampled: number,
    inbox: string, retained: string): Finalizer {
    const subject = key(target)
    const sender = this.#receiver
    const progress = sender?.progress()
    return admission => {
      if (admission) requireThat(this.#receiver && this.#receiver === receivers.get(admission.receiver), 'RECEIVER_MISMATCH')
      // No public decision wrapper can run after this sample. Preserve an
      // advanced floor even when it denies an expired command or object.
      const end = this.#decisionTime(epoch, { last: sampled })
      if (end > sampled) {
        const failures: unknown[] = []
        try { this.#window(q, c, target, end) }
        catch (error) { failures.push(error) }
        try {
          this.#host.decision(() => this.#lastSample, () => {
            const saved = one<{ last: number }>(this.#db, 'SELECT last FROM clock')
            requireThat(saved && saved.last >= sampled && saved.last <= end, 'CLOCK_CHANGED')
            if (saved.last !== sampled) failures.push(new Refusal('CLOCK_CHANGED'))
            this.#saveTime(saved.last)
          })
        } catch (error) { failures.push(error) }
        if (failures.length > 1) throw new AggregateError(failures, 'DECISION_FAILED')
        if (failures.length) throw failures[0]
        sampled = end
      }
      // Dispatch has no receiver writer yet. At reception that writer
      // already protects this snapshot through the only business commit.
      requireThat(sender?.progress() === progress, 'EVIDENCE_CHANGED')
      this.#host.reserve(host => this.#source.reserve(source => {
        const saved = grant(this.#db, c.requestId)
        requireThat(saved.c.payloadDigest === c.payloadDigest && this.#authorization(q, saved.c, saved.epoch) === epoch, 'HOST_CHANGED')
        requireThat(!checkedRevocations(this.#db, saved.c).some(r => r.subject === subject && (!q.lookup?.approval || r.pending)), 'REVOKED')
        this.#requireReady()
        // Compare the pending sets, not the whole store stamps. A sibling
        // may have completed a withdrawal without changing either queue.
        requireThat(host.pending === inbox && source.pending === retained, 'EVIDENCE_CHANGED')
        requireThat(host.clock === sampled && this.#lastSample === sampled, 'CLOCK_CHANGED')
        admission?.commit()
      }))
    }
  }

  decide(q: Challenge, apply: (reply: Reply) => void) {
    // An expired decision still advances the high-water mark. A refusal
    // must not roll back the host clock and resurrect the same approval.
    const failures: unknown[] = []
    let local: string | undefined
    let accept: Finalizer | undefined
    try {
      this.#host.decision(() => this.#lastSample, () => {
        const { c, epoch: publisher } = grant(this.#db, q.command.requestId)
        const epoch = this.#authorization(q, c, publisher)
        requireThat(c.payloadDigest === q.command.payloadDigest, 'HOST_CHANGED')
        this.#requireEpoch(q.nonce, epoch)
        this.#requireReady()
        const saved = one<{ last: number }>(this.#db, 'SELECT last FROM clock')
        check(saved, 'CLOCK_ROLLBACK')
        const initial = this.#sample(saved)
        this.#saveTime(saved.last)
        // A refusal or unavailable evidence source must not forget a valid
        // clock sample and allow an expired sibling to run after rollback.
        try {
          const snapshot = this.#evidenceVersion()
          const events = this.#verified([
            ...this.#senderEvents(), ...pending(this.#source.db), ...complete(this.#host,readBatch(this.inbox(), receipt))
          ])
          const pendingSubjects = new Set(events.map(key))
          const revoked = checkedRevocations(this.#db, c)
          const revokedSubjects = new Set(revoked.filter(row => !q.lookup?.approval || row.pending).map(row => row.subject))
          for (const t of q.subjects) {
            requireThat(!revokedSubjects.has(key(t)), 'REVOKED')
            requireThat(!pendingSubjects.has(key(t)), 'EVIDENCE_PENDING')
          }
          const before = this.#localVersion()
          this.#unchanged(snapshot)
          const now = this.#decisionTime(epoch, saved)
          requireThat(this.#localVersion() === before, 'EVIDENCE_CHANGED')
          this.#requireReady()
          // The host knows the declared subject. Only the ledger can
          // establish which subject owns each target or operation ID.
          const links = events.map(({ targetId, operationId }) => ({ targetId, operationId }))
          syncResult(apply({ nonce: q.nonce, allowed: true, now, pending: links }))
          // A final decision may spend time walking previous owners. Veto
          // delivery if its authority changed while checking local facts.
          local = this.#localVersion()
          this.#unchanged(snapshot)
          if (isFinalCheck(q.point)) {
            const [subject] = q.subjects
            requireThat(subject && q.subjects.length === 1, 'WRONG_SUBJECT')
            const selected = key(subject)
            const target = c.plan.targets.find(t => key(t) === selected)
            requireThat(target, 'WRONG_SUBJECT')
            const inbox = this.#host.pendingSeal(), retained = this.#source.pendingSeal()
            const end = this.#decisionTime(epoch, saved)
            this.#window(q, c, target, end)
            accept = this.#acceptance(q, c, target, epoch, end, inbox, retained)
          }
        } catch (error) { failures.push(error) }
        // Persist the newest valid sample even on refusal. SQLite write
        // errors must escape the decision catch and roll back the host write.
        if (this.#lastSample > initial) this.#saveTime(initial)
      })
    } catch (error) {
      if (failures.length) throw new AggregateError([...failures, error], 'DECISION_FAILED')
      throw error
    }
    if (failures.length) throw failures[0]
    requireThat(this.#localVersion() === local, 'EVIDENCE_CHANGED')
    this.#requireReady()
    // A second authority cannot replace the original decision by
    // reusing its challenge, even if a wrapper ignores its reply.
    if (accept) recordDecision(this, q, accept)
  }

  synchronize() {
    this.#synced = false
    const paired = !!one(this.#db, "SELECT 1 FROM sqlite_schema WHERE name='authority'") &&
      one<{ledger:string}>(this.#db, 'SELECT ledger FROM authority WHERE paired=1')
    if (!paired) {
      // An unprovisioned observer may inspect an empty sender. It cannot
      // take custody, authorize a decision, or acknowledge even one event.
      check(!this.#senderEvents().length, 'CUSTODY_MISMATCH')
      return
    }
    requireOwner(this.#db, this.#location, paired.ledger)
    custody(this.#host, this.#source, this.#receiver, true)
    this.#host.progress()
    this.#evidenceVersion()
    const incoming = this.#verified(this.#senderEvents())
    if (incoming.length) {
      keep(this.#source, incoming)
      syncResult(this.#options.checkpoint?.('RETAINED'))
      handover(this.#source, incoming, () => confirmReceipts(this.#receiver ?? this.#sender, incoming, () => {
        if (incoming.length === 1) return this.#sender.acknowledge(incoming[0]!)
        if (this.#sender.acknowledgeBatch) return this.#sender.acknowledgeBatch(incoming)
        for (const e of incoming) syncResult(this.#sender.acknowledge(e))
      }))
    }
    const retained = this.#verified(this.#source.checked('pending', () => pending(this.#source.db)))
    if (retained.length) {
      keep(this.#host, retained)
      syncResult(this.#options.checkpoint?.('STAGED'))
      handover(this.#host, retained, () => remove(this.#source, retained))
    }
    const snapshot = this.#evidenceVersion()
    for (const e of readBatch(this.inbox(), receipt)) check(syncResult(this.verify(e)) === true, 'UNVERIFIED_INBOX')
    check(!this.#senderEvents().length && !pending(this.#source.db).length, 'INCOMPLETE_SYNC')
    check(this.#evidenceVersion() === snapshot, 'EVIDENCE_CHANGED')
    this.#host.progress()
    this.#source.checked('pauses')
    this.#synced = true
  }
  inbox() { return this.#host.checked('pending', () => pending(this.#db)) }
  verify(e: Receipt) { return present(this.#db, e) && syncResult(this.#sender.verify(e)) === true }
  acknowledge(e: Receipt) { this.#acknowledge([e]) }
  acknowledgeBatch(events: readonly Receipt[]) { this.#acknowledge(readBatch(events, receipt)) }
  #acknowledge(events: readonly Receipt[]) {
    if (!events.length) return
    checkReceipts(this,events)
    for (const e of events) check(syncResult(this.verify(e)) === true, 'UNVERIFIED_INBOX')
    syncResult(this.#options.checkpoint?.('ACK'))
    remove(this.#host, events)
  }
}

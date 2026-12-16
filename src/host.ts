import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { digest } from '@kongbu0621/media-platform-specs'
import { command, freeze, id, integer, key, requireThat, syncResult, verifyCommand } from './contract.js'
import type { Approval, Command, Plan, TargetKey } from './contract.js'
import { receipt, type Receipt } from './events.js'
import { all, check, database, directory, isolatedChange, one, scopedChange, transaction } from './sqlite.js'

export type Checkpoint = 'REGISTER' | 'CLAIM' | 'PERMIT' | 'DELIVER' | 'HANDOFF' | 'DISPLAY' | 'LOOKUP'
export interface Challenge {
  nonce: string
  point: Checkpoint
  command: Command
  subjects: readonly TargetKey[]
}
export interface Reply { nonce: string; allowed: boolean; now: number }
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
}

export interface Sender {
  pending(): Receipt[]
  verify(event: Receipt): boolean
  acknowledge(event: Receipt): void
}

const queue = `CREATE TABLE inbox(event TEXT PRIMARY KEY, data TEXT NOT NULL, seal TEXT NOT NULL) STRICT`
const source = queue + '; CREATE TABLE pauses(identity TEXT PRIMARY KEY) STRICT'
const schema = queue + `;
CREATE TABLE grants(request TEXT PRIMARY KEY, approval TEXT NOT NULL UNIQUE,
 data TEXT NOT NULL, binding TEXT NOT NULL, epoch TEXT NOT NULL) STRICT;
CREATE TABLE revoked(request TEXT REFERENCES grants(request), subject TEXT,
 pending INTEGER NOT NULL CHECK(pending IN (0,1)), PRIMARY KEY(request,subject)) STRICT;
CREATE TABLE clock(last INTEGER NOT NULL) STRICT;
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
function present(db: DatabaseSync, e: Receipt) {
  const row = one<{ data: string; seal: string }>(db, 'SELECT * FROM inbox WHERE event=?', e.eventId)
  return !!row && row.seal === digest(e) && digest(JSON.parse(row.data)) === row.seal
}
function keep(db: DatabaseSync, e: Receipt) {
  transaction(db, () => {
    if (!present(db, e)) isolatedChange(db, 'INSERT INTO inbox VALUES(?,?,?)', e.eventId, JSON.stringify(e), digest(e))
    check(present(db, e), 'INBOX_NOT_SAVED')
  })
}
// The destination has already committed. Hold its local writer while
// verifying the exact copy and acknowledging only that upstream event.
// A crash before the ack leaves both durable copies available for replay.
function handover(destination: DatabaseSync, e: Receipt, acknowledge: () => void) {
  transaction(destination, () => {
    check(present(destination, e), 'INBOX_NOT_SAVED')
    syncResult(acknowledge())
  })
}
function remove(db: DatabaseSync, e: Receipt) {
  transaction(db, () => {
    check(present(db, e))
    isolatedChange(db, 'DELETE FROM inbox WHERE event=? AND seal=?', e.eventId, digest(e))
    check(!one(db, 'SELECT 1 FROM inbox WHERE event=?', e.eventId), 'ACK_FAILURE')
  })
}

export interface HostOptions {
  initialize?: boolean
  clock?: () => number
  /** For a worker using a live supervising process. Never reload an epoch from disk. */
  current?: (nonce: string) => { nonce: string; epoch: string; active: boolean }
  checkpoint?: (point: 'RETAINED' | 'STAGED' | 'ACK') => void
}

/** Local simulation of a trusted host and two durable handoff points.
 * Keep the host alive across worker restarts. A fresh host defaults to a
 * new epoch. The simulator has no account or external transport support. */
export class SimulatedHost implements Host {
  readonly #db: DatabaseSync
  readonly #source: DatabaseSync
  readonly #sender: Sender
  readonly #options: HostOptions
  readonly #epoch = randomUUID()
  readonly #blocked = new Set<string>()
  #synced = false

  constructor(path: string, sender: Sender, options: HostOptions = {}) {
    const dir = directory(path)
    this.#sender = sender
    this.#options = options
    check(existsSync(join(dir, 'host.sqlite')) === existsSync(join(dir, 'source.sqlite')), 'MISSING_STORE')
    this.#db = database(dir, 'host.sqlite', schema, options.initialize === true)
    try { this.#source = database(dir, 'source.sqlite', source, options.initialize === true, 2) }
    catch (e) { this.#db.close(); throw e }
  }
  close() { try { this.#source.close() } finally { this.#db.close() } }
  access(_requestId: string, _purpose: 'READ' | 'STOP' | 'REPORT') { return true }
  #current(nonce: string) {
    if (!this.#options.current) return this.#epoch
    const reply = syncResult(this.#options.current(nonce))
    requireThat(reply?.nonce === nonce && reply.active === true, 'HOST_UNAVAILABLE')
    id(reply.epoch)
    return reply.epoch
  }
  approve(plan: Plan, approval: Approval) {
    const c = command(approval.requestId, plan, approval)
    transaction(this.#db, () => {
      const epoch = this.#current(randomUUID())
      const seal = digest([c, epoch])
      if (!one(this.#db, 'SELECT 1 FROM grants WHERE request=?', c.requestId))
        isolatedChange(this.#db, 'INSERT INTO grants VALUES(?,?,?,?,?)', c.requestId, c.approval.approvalId, JSON.stringify(c), seal, epoch)
      const saved = grant(this.#db, c.requestId)
      requireThat(saved.epoch === epoch && saved.c.payloadDigest === c.payloadDigest, 'ID_CONFLICT')
    })
  }
  #revoke(c: Command, subject: TargetKey, withdraw: boolean) {
    const k = key(subject)
    requireThat(c.plan.targets.some(t => key(t) === k), 'WRONG_SUBJECT')
    const identity = digest([c.payloadDigest, k, withdraw])
    const verify = () => {
      const saved = grant(this.#db, c.requestId).c
      requireThat(saved.payloadDigest === c.payloadDigest, 'ID_CONFLICT')
    }
    verify()
    // Make the pause visible to other workers before contending for
    // the host writer. A failed handover also keeps a local fallback.
    this.#blocked.add(identity)
    const failures: unknown[] = []
    try {
      transaction(this.#source, () => {
        scopedChange(this.#source, 'INSERT OR IGNORE INTO pauses VALUES(?)', identity)
        check(one(this.#source, 'SELECT 1 FROM pauses WHERE identity=?', identity), 'PAUSE_NOT_SAVED')
      })
      this.#blocked.delete(identity)
    } catch (error) { failures.push(error) }
    // A full staging store must not discard a revocation the host can
    // still save. Preserve each failed write for explicit retry.
    try {
      transaction(this.#db, () => {
        verify()
        checkedRevocations(this.#db, c)
        isolatedChange(this.#db, `INSERT INTO revoked VALUES(?,?,?) ON CONFLICT(request,subject)
          DO UPDATE SET pending=max(pending,excluded.pending)`, c.requestId, k, Number(withdraw))
        const row = one<{ pending: number }>(this.#db, 'SELECT pending FROM revoked WHERE request=? AND subject=?', c.requestId, k)
        check(row && (!withdraw || row.pending === 1), 'REVOCATION_NOT_SAVED')
        sealRevocations(this.#db, c)
      })
    } catch (error) {
      if (failures.length) throw new AggregateError([...failures, error], 'REVOCATION_FAILED')
      throw error
    }
    if (failures.length) throw failures[0]
    // Only a completed withdrawal also satisfies a plain revocation.
    const plain = digest([c.payloadDigest, k, false])
    transaction(this.#source, () => {
      scopedChange(this.#source, 'DELETE FROM pauses WHERE identity IN (?,?)', identity, plain)
      check(!one(this.#source, 'SELECT 1 FROM pauses WHERE identity IN (?,?)', identity, plain), 'PAUSE_NOT_CLEARED')
    })
    if (withdraw) this.#blocked.delete(digest([c.payloadDigest, k, false]))
  }
  revoke(requestId: string, subject: TargetKey) {
    this.#revoke(grant(this.#db, requestId).c, subject, false)
  }
  withdraw(c: Command, subject: TargetKey) { this.#revoke(c, subject, true) }
  withdrawals() {
    return transaction(this.#db, () => {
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
    }, true)
  }
  confirmStop(w: Withdrawal) {
    transaction(this.#db, () => {
      const request = w.command.requestId
      check(grant(this.#db, request).c.payloadDigest === w.command.payloadDigest)
      checkedRevocations(this.#db, w.command)
      isolatedChange(this.#db, 'UPDATE revoked SET pending=0 WHERE request=? AND subject=? AND pending=1', request, key(w.subject))
      check(one(this.#db, 'SELECT 1 FROM revoked WHERE request=? AND subject=? AND pending=0', request, key(w.subject)))
      sealRevocations(this.#db, w.command)
    })
  }

  #requireReady() {
    requireThat(!this.#blocked.size && this.#synced && !one(this.#source, 'SELECT 1 FROM pauses'), 'HOST_PAUSED')
  }

  decide(q: Challenge, apply: (reply: Reply) => void) {
    // An expired decision still advances the high-water mark. A refusal
    // must not roll back the host clock and resurrect the same approval.
    const failures: unknown[] = []
    transaction(this.#db, () => {
      const { c, epoch } = grant(this.#db, q.command.requestId)
      requireThat(c.payloadDigest === q.command.payloadDigest && this.#current(q.nonce) === epoch, 'HOST_CHANGED')
      this.#requireReady()
      const now = this.#options.clock ? syncResult(this.#options.clock()) : Date.now()
      integer(now)
      const events = [...syncResult(this.#sender.pending()), ...pending(this.#source), ...syncResult(this.inbox())]
      for (const event of events) check(syncResult(this.#sender.verify(event)) === true, 'UNVERIFIED_SOURCE')
      const revoked = checkedRevocations(this.#db, c)
      for (const t of q.subjects) {
        requireThat(!revoked.some(row => row.subject === key(t)), 'REVOKED')
        requireThat(!events.some(e => key(e) === key(t)), 'EVIDENCE_PENDING')
      }
      const saved = one<{ last: number }>(this.#db, 'SELECT last FROM clock')
      requireThat(saved && now >= saved.last, 'CLOCK_ROLLBACK')
      isolatedChange(this.#db, 'UPDATE clock SET last=?', now)
      check(one(this.#db, 'SELECT 1 FROM clock WHERE last=?', now))
      // Reentrant revocations which could not be saved must also stop the
      // decision already in progress. Never clear this pause via inbox sync.
      this.#requireReady()
      try { syncResult(apply({ nonce: q.nonce, allowed: true, now })) }
      catch (error) { failures.push(error) }
    })
    if (failures.length) throw failures[0]
    this.#requireReady()
  }

  synchronize() {
    this.#synced = false
    for (const raw of syncResult(this.#sender.pending())) {
      const e = receipt(raw)
      check(syncResult(this.#sender.verify(e)) === true, 'UNVERIFIED_SOURCE')
      keep(this.#source, e)
      syncResult(this.#options.checkpoint?.('RETAINED'))
      handover(this.#source, e, () => this.#sender.acknowledge(e))
    }
    for (const e of pending(this.#source)) {
      check(syncResult(this.#sender.verify(e)) === true, 'UNVERIFIED_SOURCE')
      keep(this.#db, e)
      syncResult(this.#options.checkpoint?.('STAGED'))
      handover(this.#db, e, () => remove(this.#source, e))
    }
    for (const e of syncResult(this.inbox())) check(syncResult(this.verify(e)) === true, 'UNVERIFIED_INBOX')
    this.#synced = true
  }
  inbox() { return pending(this.#db) }
  verify(e: Receipt) { return present(this.#db, e) && syncResult(this.#sender.verify(e)) === true }
  acknowledge(e: Receipt) {
    check(syncResult(this.verify(e)) === true, 'UNVERIFIED_INBOX')
    syncResult(this.#options.checkpoint?.('ACK'))
    remove(this.#db, e)
  }
}

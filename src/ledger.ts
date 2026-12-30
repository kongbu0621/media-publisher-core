import { localAuthority } from './ports.js'
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { closeSync, existsSync, openSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { digest } from '@kongbu0621/media-platform-specs'
import { freeze, id, integer, key, Refusal, requireThat, syncResult, verifyCommand } from './contract.js'
import type { Action, Command, PlannedTarget, RemoteObject, TargetKey } from './contract.js'
import type { Receipt } from './events.js'
import { issued, negative, nextAction, project, releaseConflict, stoppedState, stopping, transferable } from './state.js'
import { all, chainSchema, change, check, Continuity, database, directory, one, scopedChange, StoreFile, transaction } from './sqlite.js'

export { issued }

const identitySchema = 'CREATE TABLE store_identity(singleton INTEGER PRIMARY KEY CHECK(singleton=1), id TEXT NOT NULL) STRICT'
// Keep a second event-to-work binding, independent of the mutable result
// projection. Even a poll that never advances the target can block release.
const bindingSchema = `
CREATE INDEX observations_by_target ON observations(id);
CREATE TABLE observation_bindings(event TEXT PRIMARY KEY, id TEXT NOT NULL, op TEXT NOT NULL,
 subject TEXT NOT NULL, work TEXT, seal TEXT NOT NULL) STRICT;
CREATE INDEX bindings_by_target ON observation_bindings(id);
CREATE INDEX bindings_by_work ON observation_bindings(subject,work);`
const schema = `${identitySchema};
${chainSchema};
CREATE TABLE commands(
 request TEXT PRIMARY KEY, approval TEXT UNIQUE NOT NULL, batch TEXT UNIQUE,
 data TEXT NOT NULL, seal TEXT NOT NULL
) STRICT;
CREATE TABLE targets(
 id TEXT PRIMARY KEY, request TEXT NOT NULL REFERENCES commands(request), subject TEXT NOT NULL,
 asset TEXT NOT NULL, prior TEXT UNIQUE REFERENCES targets(id),
 version INTEGER NOT NULL CHECK(version BETWEEN 0 AND 9007199254740991),
 state TEXT NOT NULL, body TEXT NOT NULL, UNIQUE(request,subject)
) STRICT;
CREATE UNIQUE INDEX roots ON targets(subject,asset) WHERE prior IS NULL;
CREATE INDEX lineage ON targets(subject,asset);
CREATE TABLE guards(subject TEXT, asset TEXT, owner TEXT NOT NULL UNIQUE REFERENCES targets(id),
 PRIMARY KEY(subject,asset)) STRICT;
CREATE TABLE history(id TEXT REFERENCES targets(id), version INTEGER, seal TEXT NOT NULL,
 PRIMARY KEY(id,version)) STRICT;
CREATE TABLE actions(op TEXT PRIMARY KEY, id TEXT NOT NULL REFERENCES targets(id),
 step TEXT NOT NULL, slot INTEGER NOT NULL, part INTEGER NOT NULL, claimed INTEGER NOT NULL,
 UNIQUE(id,step,slot,part), UNIQUE(op,id)) STRICT;
CREATE UNIQUE INDEX finals ON actions(id) WHERE step='FINAL_SUBMIT';
CREATE TABLE permits(op TEXT PRIMARY KEY REFERENCES actions(op), token TEXT NOT NULL UNIQUE) STRICT;
CREATE TABLE decisions(id TEXT REFERENCES targets(id), kind TEXT, version INTEGER NOT NULL,
 value TEXT NOT NULL, PRIMARY KEY(id,kind)) STRICT;
CREATE TABLE outcomes(id TEXT REFERENCES targets(id), op TEXT NOT NULL, version INTEGER NOT NULL,
 status TEXT NOT NULL, event TEXT, PRIMARY KEY(id,op,version)) STRICT;
CREATE TABLE observations(event TEXT PRIMARY KEY, id TEXT NOT NULL, op TEXT NOT NULL, subject TEXT NOT NULL,
 work TEXT, body TEXT NOT NULL, seal TEXT NOT NULL, FOREIGN KEY(op,id) REFERENCES actions(op,id)) STRICT;
CREATE INDEX by_work ON observations(subject,work);
CREATE INDEX by_operation ON observations(op);
${bindingSchema}
CREATE TABLE proofs(op TEXT PRIMARY KEY REFERENCES actions(op), subject TEXT NOT NULL,
 work TEXT NOT NULL, event TEXT NOT NULL REFERENCES observations(event), UNIQUE(subject,work)) STRICT;
CREATE TABLE reports(id TEXT REFERENCES targets(id), source TEXT, work TEXT, time INTEGER,
 PRIMARY KEY(id,source,work,time)) STRICT;
CREATE TABLE cleanup(id TEXT REFERENCES targets(id), op TEXT, resource TEXT NOT NULL) STRICT;
`

export type Status = 'QUEUED' | 'HANDOFF_PENDING' | 'HANDOFF' | 'IN_FLIGHT' | 'UNKNOWN' |
  'CANCELLED' | 'NOT_SENT' | 'REJECTED' | 'UPLOADED' | 'DRAFTED' | 'ACCEPTED' |
  'REVIEWING' | 'SCHEDULED' | 'PUBLISHED'
export interface Operation {
  operationId: string
  action: Action
  claimed: number
  permit: string | null
  status: Status
  latest: Receipt | null
}
export interface TargetState extends TargetKey {
  targetId: string
  requestId: string
  version: number
  state: Status
  stopped: boolean
  disputed: boolean
  operations: Operation[]
  objects: RemoteObject[]
  stop: { version: number; state: Status } | null
}
export interface ManualReport { source: string; work: string; time: number }
export interface TargetView extends TargetState {
  reports: ManualReport[]
  observations: Receipt[]
  cleanup: { op: string | null; resource: string }[]
  verified: boolean
  effect: 'MATCH' | 'MISMATCH' | 'UNVERIFIED'
  next: 'RUN' | 'HANDOFF' | 'VERIFY_ONLY' | 'NONE'
}
export interface Batch {
  requestId: string
  batchId: string | null
  status: 'WITHDRAWN' | 'REGISTERED'
  planDigest: string
  targets: TargetView[]
  verified: number
  matched: number
}
export interface RecordSet { command: Command; batchId: string | null; ids: string[] }
export interface Original { state: TargetState; command: Command; target: PlannedTarget; observations: Receipt[]; releaseConflict: boolean }
export interface Claim { id: string; op: string; token: string; term: string; version: number }

export function version(v: number, room = 0) {
  integer(v)
  requireThat(v <= Number.MAX_SAFE_INTEGER - room, 'VERSION_LIMIT')
}
export function expect(t: TargetState, expected: number, room = 0) {
  version(expected, room)
  requireThat(t.version === expected, 'VERSION_CONFLICT')
}
export function asset(o: Original) { return o.command.plan.video.sha256 }

interface CommandRow { request: string; approval: string; batch: string | null; data: string; seal: string }
interface Row {
  id: string; request: string; subject: string; asset: string; prior: string | null;
  version: number; state: Status; body: string
}

function checkedCommand(db: DatabaseSync, request: string) {
  const row = one<CommandRow>(db, 'SELECT * FROM commands WHERE request=?', request)
  if (!row) return
  const r = JSON.parse(row.data) as RecordSet
  const { command: c, ids, batchId } = r
  check(row.seal === digest(r) && row.approval === c.approval.approvalId && request === c.requestId &&
    batchId === row.batch && c.plan.schema === 'Plan/v1' && c.approval.schema === 'Approval/v1' &&
    Array.isArray(ids) && ids.length === (batchId === null ? 0 : c.plan.targets.length),
    'COMMAND_MISMATCH')
  verifyCommand(db, row.seal, c)
  const targets = new Map(ids.map((id, i) => [id, c.plan.targets[i]]))
  check(targets.size === ids.length, 'COMMAND_MISMATCH')
  return { record: freeze(r), seal: row.seal, target: (id: string) => targets.get(id) }
}
export function stored(db: DatabaseSync, request: string): RecordSet | undefined {
  return checkedCommand(db, request)?.record
}

// Only the frozen command is shared. Each target, its action history and
// its evidence are still read and checked separately on every pass.
type CommandIndex = NonNullable<ReturnType<typeof checkedCommand>>
type ReadCommand = (request: string) => CommandIndex | undefined

// One local index for one pass of the receipt transaction. On readback,
// revalidate the complete saved command and compare it to the entry copy.
export function receiptCommands(db: DatabaseSync) {
  check(db.isTransaction, 'NO_TRANSACTION')
  const seals = new Map<string, string>()
  function pass(verify: boolean): ReadCommand {
    const commands = new Map<string, CommandIndex>()
    return request => {
      const known = commands.get(request)
      if (known) return known
      const saved = checkedCommand(db, request)
      if (!saved) return
      if (verify) check(seals.get(request) === saved.seal, 'COMMAND_MISMATCH')
      else seals.set(request, saved.seal)
      commands.set(request, saved)
      return saved
    }
  }
  return { commands: pass(false), readback: pass(true) }
}

interface ObservationRow {
  event: string
  id: string
  op: string
  subject: string
  work: string | null
  body: string
  seal: string
}

function hasBindings(db: DatabaseSync) {
  // The target index lives on the other table. Losing just one side of
  // this extension must not trigger a fresh baseline on the next receipt.
  const parts = all(db, "SELECT 1 FROM sqlite_schema WHERE name IN ('observation_bindings','observations_by_target')")
  check(parts.length !== 1, 'INCOMPLETE_EVIDENCE_INDEX')
  return parts.length === 2
}

function observations(db: DatabaseSync, t: TargetState, legacy: boolean): Receipt[] {
  const rows = all<ObservationRow>(db, 'SELECT * FROM observations WHERE id=? ORDER BY rowid', t.targetId)
  if (!legacy && hasBindings(db)) {
    const bindings = all<Omit<ObservationRow, 'body'>>(db, 'SELECT * FROM observation_bindings WHERE id=?', t.targetId)
    const expected = new Map(bindings.map(row => [row.event, row]))
    check(expected.size === rows.length, 'MISSING_OBSERVATION')
    for (const row of rows) {
      const b = expected.get(row.event)
      check(b && b.op === row.op && b.subject === row.subject && b.work === row.work && b.seal === row.seal,
        'OBSERVATION_MISMATCH')
    }
  }
  const actions = new Map(t.operations.map(op => [op.operationId, digest(op.action)]))
  return rows.map(row => {
    const e = JSON.parse(row.body) as Receipt
    check(e.eventId === row.event && e.targetId === row.id && e.operationId === row.op &&
      key(e) === row.subject && e.workId === row.work && digest(e) === row.seal &&
      row.subject === key(t) && actions.get(row.op) === digest(e.action), 'OBSERVATION_MISMATCH')
    return e
  })
}

// Older v2 ledgers have outcomes but no independent index. Validate their
// referenced and unselected receipts before backfilling on recovery or
// an earlier explicit sync. inspect() never creates a baseline.
export function ensureBindings(db: DatabaseSync) {
  if (hasBindings(db)) return
  const targets = all<{ id: string }>(db, 'SELECT id FROM observations UNION SELECT id FROM outcomes')
  let count = 0
  for (const { id } of targets) count += original(db, id).observations.length
  db.exec(bindingSchema)
  check(scopedChange(db, `INSERT INTO observation_bindings
    SELECT event,id,op,subject,work,seal FROM observations`) === count, 'INCOMPLETE_EVIDENCE_INDEX')
  for (const { id } of targets) original(db, id)
}

export function verifyObservation(db: DatabaseSync, e: Receipt) {
  const row = one<{ body: string; seal: string }>(db,
    'SELECT body,seal FROM observations WHERE event=? AND id=? AND op=? AND subject=? AND work IS ?',
    e.eventId, e.targetId, e.operationId, key(e), e.workId)
  check(row && row.seal === digest(e) && digest(JSON.parse(row.body)) === row.seal, 'MISSING_OBSERVATION')
}

function verifyFacts(db: DatabaseSync, t: TargetState, target: PlannedTarget, legacy: boolean) {
  const objects = [...(target.input.previous?.reuse ?? [])]
  const outcomes = legacy ? [] : all<{ op: string; version: number; status: Status; event: string | null }>(db,
    'SELECT * FROM outcomes WHERE id=? ORDER BY version', t.targetId)
  const latest = new Map(outcomes.map(row => [row.op, row]))
  const actions = all<{ op: string; step: string; slot: number; part: number; claimed: number; token: string | null }>(db,
    'SELECT a.*,p.token FROM actions a LEFT JOIN permits p USING(op) WHERE a.id=? ORDER BY a.claimed', t.targetId)
  check(actions.length === t.operations.length, 'ACTION_MISMATCH')
  for (const [i, op] of t.operations.entries()) {
    const a = actions[i]!
    check(a.op === op.operationId && a.step === op.action.step && a.slot === op.action.slot &&
      a.part === op.action.partId && a.claimed === op.claimed && a.token === op.permit, 'ACTION_MISMATCH')
    if (op.latest) {
      check(op.latest.targetId === t.targetId && op.latest.operationId === a.op &&
        key(op.latest) === key(t) && digest(op.latest.action) === digest(op.action), 'OBSERVATION_MISMATCH')
      verifyObservation(db, op.latest)
    }
    const manual = op.action.step === 'HANDOFF'
    const initial = manual ? 'HANDOFF' : 'IN_FLIGHT'
    const fact = latest.get(a.op)
    // Only an original intent can lack a settlement. A queue rewrite
    // cannot turn an unknown into a local non-delivery attestation.
    if (!legacy) {
      check(fact ? fact.status === op.status && fact.event === (op.latest?.eventId ?? null) &&
        fact.version > a.claimed && fact.version <= t.version : op.status === initial && !op.latest, 'OUTCOME_MISMATCH')
      latest.delete(a.op)
    }
    check(op.latest ? op.status === op.latest.status :
      op.status === initial || !manual && (op.status === 'UNKNOWN' || (op.status === 'NOT_SENT' && !op.permit)),
      'OUTCOME_MISMATCH')
    if (op.latest && !['UNKNOWN', 'NOT_SENT', 'REJECTED'].includes(op.status))
      check(manual || op.permit, 'MISSING_PERMIT')
    if (op.latest?.object) {
      check(op.status === 'UPLOADED' || op.status === 'DRAFTED', 'OBJECT_MISMATCH')
      objects.push(op.latest.object)
    }
    if (i + 1 < actions.length || op.status === 'UPLOADED' || op.status === 'DRAFTED')
      check(op.latest?.object, 'OBJECT_MISMATCH')
    if (op.status === 'PUBLISHED') {
      check(op.latest?.status === 'PUBLISHED' && one(db,
        `SELECT 1 FROM proofs p JOIN observations e ON e.event=p.event AND e.op=p.op
        AND p.subject=e.subject AND p.work=e.work WHERE p.op=? AND p.subject=? AND p.work=?
        AND json_extract(e.body,'$.status')='PUBLISHED'`,
        a.op, key(t), op.latest.workId), 'MISSING_PROOF')
    }
  }
  check(latest.size === 0, 'OUTCOME_MISMATCH')
  check(digest(objects) === digest(t.objects), 'OBJECT_MISMATCH')
  const manual = t.operations.find(a => a.action.step === 'HANDOFF')
  const decisions = all<{ kind: string; version: number; value: string }>(db, 'SELECT * FROM decisions WHERE id=?', t.targetId)
  const dispute = decisions.find(d => d.kind === 'DISPUTE')
  if (!legacy) check(t.disputed === !!dispute && (!dispute || dispute.version <= t.version), 'DECISION_MISMATCH')
  check(t.stopped === !!t.stop && decisions.length === Number(!!t.stop) + Number(!!manual) + Number(!!dispute),
    'DECISION_MISMATCH')
  if (t.stop) check(decisions.some(d => d.kind === 'STOP' && d.version === t.stop!.version &&
    d.value === t.stop!.state && d.version <= t.version), 'STOP_MISMATCH')
  if (manual) check(decisions.some(d => d.kind === 'HANDOFF' && d.version === manual.claimed &&
    d.value === manual.operationId), 'HANDOFF_MISMATCH')
  if (t.state === 'CANCELLED') check(t.stop && !actions.length, 'INVALID_CANCELLATION')
  if (actions.length) check(t.state === issued(t)?.status, 'STATE_MISMATCH')
  else if (t.stop) check(t.stop.state === t.state && t.state === stoppedState(t), 'STATE_MISMATCH')
  const history = observations(db, t, legacy)
  const byEvent = new Map(history.map(e => [e.eventId, e]))
  for (const fact of outcomes) {
    if (fact.event === null) continue
    const e = byEvent.get(fact.event)
    check(e && e.operationId === fact.op && e.status === fact.status, 'MISSING_OBSERVATION')
  }
  // This derived veto never changes a saved target or its historical seal.
  const op = issued(t)
  const denial = op && !op.permit && negative(op.status) &&
    outcomes.find(f => f.op === op.operationId && f.event && negative(f.status))
  return { observations: history, releaseConflict: !!denial && !!denial.event && releaseConflict(history, denial.op, denial.event) }
}

export function original(db: DatabaseSync, targetId: string, read?: ReadCommand, legacy = false): Original {
  id(targetId)
  const row = one<Row>(db, 'SELECT * FROM targets WHERE id=?', targetId)
  requireThat(row, 'NOT_FOUND')
  const indexed = read ? read(row.request) : checkedCommand(db, row.request)
  const r = indexed?.record
  const t = JSON.parse(row.body) as TargetState
  const target = indexed?.target(targetId)
  const tip = one<{ version: number; seal: string }>(db,
    'SELECT * FROM history WHERE id=? ORDER BY version DESC LIMIT 1', targetId)
  check(target && r?.batchId && t.requestId === r.command.requestId &&
    t.targetId === row.id && row.request === t.requestId && row.subject === key(t) &&
    row.subject === key(target) && row.asset === r.command.plan.video.sha256 &&
    row.prior === (target.input.previous?.targetId ?? null) && t.state === row.state &&
    t.version === row.version && tip?.version === t.version && tip.seal === digest(t), 'HISTORY_MISMATCH')
  for (const [index, op] of t.operations.entries()) {
    const action = target.steps[index]
    check(action && digest(action) === digest(op.action), 'ACTION_MISMATCH')
  }
  if (!t.operations.length && !t.stopped)
    check(t.state === (target.input.mode === 'MANUAL' ? 'HANDOFF_PENDING' : 'QUEUED'), 'STATE_MISMATCH')
  return { state: t, command: r.command, target, ...verifyFacts(db, t, target, legacy) }
}

export function view(db: DatabaseSync, o: Original): TargetView {
  const t = o.state
  return freeze({
    ...t, ...project(o), observations: o.observations,
    reports: all<ManualReport>(db, 'SELECT source,work,time FROM reports WHERE id=? ORDER BY rowid', t.targetId),
    cleanup: all<{ op: string | null; resource: string }>(db, 'SELECT op,resource FROM cleanup WHERE id=? ORDER BY rowid', t.targetId)
  })
}
export function batch(db: DatabaseSync, requestId: string, legacy = false): Batch | null {
  id(requestId)
  const index = checkedCommand(db, requestId)
  if (!index) return null
  const r = index.record
  const targets = r.ids.map(targetId => view(db, original(db, targetId, () => index, legacy)))
  return freeze({
    requestId, batchId: r.batchId, status: r.batchId === null ? 'WITHDRAWN' : 'REGISTERED',
    planDigest: r.command.plan.planDigest, targets, verified: targets.filter(t => t.verified).length,
    matched: targets.filter(t => t.effect === 'MATCH').length
  })
}

// Only this connection may write the execution database. A separate SQLite
// lock keeps network time out of transactions and dies with the process.
export class Ledger {
  readonly identity: string
  readonly root: string
  #hostId?: string
  readonly db: StoreFile
  readonly #lock: StoreFile
  #local: ReturnType<typeof localAuthority>
  readonly #continuity: Continuity
  term: string | undefined
  constructor(path: string, initialize: boolean) {
    const dir = directory(path)
    this.root = dir
    const lock = join(dir, 'controller.sqlite')
    const file = join(dir, 'execution.sqlite')
    const fresh = !existsSync(lock)
    if (fresh) {
      // Only the creator of the lock file can initialize an empty ledger.
      // An interrupted bootstrap must never be mistaken for a new history.
      check(initialize && !existsSync(file) && !existsSync(join(dir, 'continuity.sqlite')), 'MISSING_STORE')
      closeSync(openSync(lock, 'wx', 0o600))
    } else {
      check(existsSync(file), 'MISSING_STORE')
    }
    this.#lock = new StoreFile(lock)
    try {
      if (fresh) transaction(this.#lock, () => {
        this.#lock.exec(identitySchema)
        change(this.#lock, 'INSERT INTO store_identity VALUES(1,?)', randomUUID())
      })
      try { this.#lock.exec('BEGIN IMMEDIATE') }
      catch (cause) { throw new Error('CONTROLLER_BUSY', { cause }) }
      const identity = 'SELECT id FROM store_identity WHERE singleton=1'
      check(one(this.#lock, "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='store_identity'"), 'STORE_MISMATCH')
      const storedId = one<{ id: string }>(this.#lock, identity)?.id
      check(storedId, 'STORE_MISMATCH')
      this.identity = storedId
      this.db = database(dir, 'execution.sqlite', schema, fresh, 2)
      try {
        if (fresh) transaction(this.db, () => {
          change(this.db, 'INSERT INTO store_identity VALUES(1,?)', storedId)
          change(this.db, 'INSERT INTO continuity VALUES(1,?,NULL)', storedId)
        })
        check(one(this.db, "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='store_identity'") &&
          one<{ id: string }>(this.db, identity)?.id === storedId, 'STORE_MISMATCH')
        this.db.exec('CREATE TEMP TABLE live(id TEXT PRIMARY KEY, op TEXT UNIQUE NOT NULL, token TEXT NOT NULL, term TEXT NOT NULL, version INTEGER NOT NULL) STRICT')
        this.#continuity = new Continuity(dir, this.db, storedId, fresh)
      } catch (e) { this.db.close(); throw e }
    } catch (error) {
      this.#lock.close()
      throw error
    }
  }
  #anchor() {
    const row = one<{host:string;seal:string}>(this.db, 'SELECT * FROM execution_authority WHERE singleton=1')
    check(row && row.seal === digest([this.identity,this.root,row.host]), 'EXECUTION_MISMATCH')
    return row.host
  }
  connect(host: import('./ports.js').Host) {
    const prior = one(this.db, "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='execution_authority'")
      ? this.#anchor() : null
    const empty = !one(this.db, 'SELECT 1 FROM commands LIMIT 1')
    const local = this.#local = localAuthority(host)
    this.verifyFiles()
    const intent = one(this.db, "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='execution_intent'")
    let selected: string | undefined
    if (!prior && (local || intent)) {
      check(local, 'EXECUTION_MISMATCH')
      selected = local.select(this.identity, empty)
      const seal = digest(['select/v1', this.identity, this.root, selected])
      // Reserve the choice before calling the host. A crash here must
      // not leave another host free to adopt the same empty ledger.
      this.write(db => {
        if (!intent) {
          db.exec('CREATE TABLE execution_intent(singleton INTEGER PRIMARY KEY CHECK(singleton=1), seal TEXT NOT NULL) STRICT')
          change(db, 'INSERT INTO execution_intent VALUES(1,?)', seal)
        }
        check(one(db, 'SELECT 1 FROM execution_intent WHERE singleton=1 AND seal=?', seal), 'EXECUTION_MISMATCH')
      })
    }
    const bind = (previous: string|null) => syncResult(host.bindExecution(this.identity, this.root, previous, empty))
    const pinned = bind(prior)
    id(pinned)
    check(!selected || selected === pinned, 'EXECUTION_MISMATCH')
    if (prior === null) {
      this.write(db => {
        db.exec('CREATE TABLE execution_authority(singleton INTEGER PRIMARY KEY CHECK(singleton=1),host TEXT NOT NULL,seal TEXT NOT NULL) STRICT')
        change(db, 'INSERT INTO execution_authority VALUES(1,?,?)', pinned, digest([this.identity,this.root,pinned]))
        check(this.#anchor() === pinned)
        if (selected) db.exec('DROP TABLE execution_intent')
      })
      check(bind(pinned) === pinned, 'EXECUTION_MISMATCH')
    } else check(pinned === prior, 'EXECUTION_MISMATCH')
    if (local) check(local.paired(this.identity) === pinned, 'EXECUTION_MISMATCH')
    this.#hostId = pinned
  }
  verifyFiles() {
    this.#lock.verifyFile()
    this.#continuity.verifyFiles()
    this.#local?.verifyFiles()
  }
  bound() {
    this.verifyFiles()
    check(this.#lock.isTransaction && this.#hostId && this.#anchor() === this.#hostId &&
      one<{id:string}>(this.db, 'SELECT id FROM store_identity WHERE singleton=1')?.id === this.identity, 'EXECUTION_MISMATCH')
  }
  close() {
    this.term = undefined
    try { this.#continuity.close() } finally {
      try { this.db.close() } finally { this.#lock.close() }
    }
  }
  ready(term = this.term): string {
    requireThat(term && term === this.term && this.#lock.isTransaction, 'RECOVERY_REQUIRED')
    this.bound()
    return term
  }
  write<T>(fn: (db: DatabaseSync) => T): T {
    check(this.#lock.isTransaction, 'NO_CONTROL')
    try {
      this.verifyFiles()
      return this.#continuity.write(this.db, fn)
    }
    catch (error) {
      if (!(error instanceof Refusal)) this.term = undefined
      throw error
    }
  }
  recover() {
    this.term = undefined
    this.write(db => {
      ensureBindings(db)
      scopedChange(db, 'DELETE FROM live')
      const active = all<{ id: string }>(db, "SELECT id FROM targets WHERE state='IN_FLIGHT'")
      for (const { id } of active) {
        const t = original(db, id).state
        settle(db, t, 'UNKNOWN')
        save(db, t)
      }
      check(!one(db, "SELECT 1 FROM live") && !one(db, "SELECT 1 FROM targets WHERE state='IN_FLIGHT'"), 'INCOMPLETE_RECOVERY')
      for (const row of active) check(original(db, row.id).state.state === 'UNKNOWN')
    })
  }
  start() { this.term = randomUUID() }
}

export function settle(db: DatabaseSync, t: TargetState, state: Status) {
  const op = issued(t)
  check(op)
  change(db, 'INSERT INTO outcomes VALUES(?,?,?,?,?)', t.targetId, op.operationId,
    t.version + 1, state, op.latest?.eventId ?? null)
  t.state = op.status = state
}
// Record each transition, including intermediate versions of a receipt batch.
// Close the transaction with verifySaved for every affected target.
export function appendVersion(db: DatabaseSync, t: TargetState) {
  version(t.version, 1)
  const old = t.version++
  change(db, 'UPDATE targets SET version=?,state=?,body=? WHERE id=? AND version=?',
    t.version, t.state, JSON.stringify(t), t.targetId, old)
  change(db, 'INSERT INTO history VALUES(?,?,?)', t.targetId, t.version, digest(t))
}
export function verifySaved(db: DatabaseSync, t: TargetState, read?: ReadCommand, expected?: readonly Receipt[]) {
  const saved = original(db, t.targetId, read)
  check(digest(saved.state) === digest(t), 'INCOMPLETE_UPDATE')
  // Unselected polls may veto a later release without changing the state.
  // Compare the entire ordered log against the transaction's independent copy.
  if (expected) check(isDeepStrictEqual(saved.observations, expected), 'OBSERVATION_MISMATCH')
}
export function save(db: DatabaseSync, t: TargetState) {
  appendVersion(db, t)
  verifySaved(db, t)
}
// A stopped predecessor may acquire a newer receipt without invalidating
// its transfer. Only the last outcome can advance after a valid release.
// Rebuild that one field group and compare the complete historical seal.
function releaseAt(db: DatabaseSync, parent: Original, version: number) {
  const t = parent.state
  check(t.stop && t.stop.version <= version && version <= t.version, 'TRANSFER_MISMATCH')
  if (version === t.version) return t // original() has checked the tip
  const op = issued(t)
  check(op && op.claimed < version, 'TRANSFER_MISMATCH')
  const fact = one<{ status: Status; event: string | null }>(db,
    'SELECT status,event FROM outcomes WHERE id=? AND op=? AND version<=? ORDER BY version DESC LIMIT 1',
    t.targetId, op.operationId, version)
  check(fact, 'TRANSFER_MISMATCH')
  const latest = fact.event === null ? null :
    parent.observations.find(e => e.eventId === fact.event && e.operationId === op.operationId)
  check(latest !== undefined, 'MISSING_OBSERVATION')
  const past = { ...t, version, state: fact.status,
    operations: t.operations.with(-1, { ...op, status: fact.status, latest }) }
  check(one(db, 'SELECT 1 FROM history WHERE id=? AND version=? AND seal=?',
    t.targetId, version, digest(past)), 'TRANSFER_MISMATCH')
  return past
}

// Each edge must be justified even if the successor inherited no objects.
// original() checks the producer's permits, observations and exact object
// list. Checking the list at each transfer carries that proof to the tip.
function verifyLineage(db: DatabaseSync, tip: Original) {
  const seen = new Set([tip.state.targetId])
  let child = tip
  while (child.target.input.previous) {
    const prior = child.target.input.previous
    check(!seen.has(prior.targetId), 'TRANSFER_MISMATCH')
    seen.add(prior.targetId)
    const parent = original(db, prior.targetId)
    transferable(parent, child.target, asset(child), prior)
    const released = releaseAt(db, parent, prior.version)
    if (released !== parent.state)
      transferable({ ...parent, state: released }, child.target, asset(child), prior)
    child = parent
  }
}

// Check the two links independently. A crossed receipt may name the
// right action but another account, or only one of its two IDs may match.
// The caller checks the declared subject separately in the host decision.
export function checkPending(db: DatabaseSync, selected: readonly TargetKey[],
  links: readonly Pick<Receipt, 'targetId' | 'operationId'>[] = []) {
  requireThat(Array.isArray(links), 'INVALID_REPLY')
  if (!links.length) return
  const subjects = new Set(selected.map(key))
  for (const link of links) {
    requireThat(link && typeof link === 'object', 'INVALID_REPLY')
    id(link.targetId)
    id(link.operationId)
    const rows = all<{ subject: string; body: string }>(db,
      `SELECT subject,body FROM targets WHERE id=?
       UNION ALL SELECT t.subject,t.body FROM actions a LEFT JOIN targets t ON t.id=a.id WHERE a.op=?`,
      link.targetId, link.operationId)
    for (const row of rows) {
      check(row.subject && row.subject === key(JSON.parse(row.body)), 'UNRESOLVED_EVIDENCE')
      requireThat(!subjects.has(row.subject), 'EVIDENCE_PENDING')
    }
  }
}

// A read-only preflight may reject obvious conflicts before borrowing media.
// Only the transactional path below can authorize an action.
export function checkGuard(db: DatabaseSync, o: Original) {
  const t = o.state
  requireThat(!one(db, `SELECT 1 FROM observations e JOIN targets t ON e.id=t.id
    WHERE t.subject=? AND t.asset=? AND json_extract(e.body,'$.status')='PUBLISHED'`, key(t), asset(o)) &&
    !t.disputed &&
    !one(db, `SELECT 1 FROM decisions d JOIN targets t ON t.id=d.id
      WHERE t.subject=? AND t.asset=? AND d.kind='DISPUTE'`, key(t), asset(o)) &&
    one(db, 'SELECT 1 FROM guards WHERE owner=? AND subject=? AND asset=?', t.targetId, key(t), asset(o)) &&
    !one(db, 'SELECT 1 FROM targets WHERE prior=?', t.targetId) &&
    !one(db, `SELECT 1 FROM targets WHERE subject=? AND asset=? AND
       (json_extract(body,'$.disputed') OR state='PUBLISHED')`, key(t), asset(o)), 'WORK_PROTECTED')
}
function owns(db: DatabaseSync, o: Original) {
  checkGuard(db, o)
  verifyLineage(db, o)
}
export function live(db: DatabaseSync, c: Claim): boolean {
  return !!one(db, 'SELECT 1 FROM live WHERE id=? AND op=? AND version=? AND term=? AND token=?',
    c.id, c.op, c.version, c.term, c.token)
}
export function forget(db: DatabaseSync, id: string) {
  scopedChange(db, 'DELETE FROM live WHERE id=?', id)
  check(!one(db, 'SELECT 1 FROM live WHERE id=?', id), 'STALE_CLAIM')
}

function transfer(db: DatabaseSync, target: PlannedTarget, video: string): string | null {
  const prior = target.input.previous
  if (!prior) {
    requireThat(!one(db, 'SELECT 1 FROM targets WHERE subject=? AND asset=?', key(target), video), 'DUPLICATE_WORK')
    return null
  }
  const old = original(db, prior.targetId)
  const t = old.state
  expect(t, prior.version)
  owns(db, old)
  transferable(old, target, video, prior)
  return prior.targetId
}

export function register(db: DatabaseSync, c: Command, withdrawn: boolean): RecordSet {
  const request = c.requestId
  const existing = stored(db, request)
  if (existing) {
    requireThat(existing.command.payloadDigest === c.payloadDigest, 'ID_CONFLICT')
    return existing
  }
  requireThat(!one(db, 'SELECT 1 FROM commands WHERE approval=?', c.approval.approvalId), 'ID_CONFLICT')
  const ids = withdrawn ? [] : c.plan.targets.map(() => randomUUID())
  const r = { command: c, batchId: withdrawn ? null : randomUUID(), ids }
  change(db, 'INSERT INTO commands VALUES(?,?,?,?,?)', request, c.approval.approvalId, r.batchId, JSON.stringify(r), digest(r))
  const video = c.plan.video.sha256
  const initial: TargetState[] = []
  for (const [index, targetId] of ids.entries()) {
    const target = c.plan.targets[index]!
    const prior = transfer(db, target, video)
    const subject = key(target)
    const t: TargetState = {
      targetId, requestId: request, platform: target.platform, stableAccountId: target.stableAccountId,
      version: 0, state: target.input.mode === 'MANUAL' ? 'HANDOFF_PENDING' : 'QUEUED',
      stopped: false, disputed: false, operations: [], objects: [...(target.input.previous?.reuse ?? [])], stop: null
    }
    change(db, 'INSERT INTO targets VALUES(?,?,?,?,?,?,?,?)', targetId, request, subject, video, prior, 0, t.state, JSON.stringify(t))
    change(db, 'INSERT INTO history VALUES(?,?,?)', targetId, 0, digest(t))
    if (prior) change(db, 'UPDATE guards SET owner=? WHERE subject=? AND asset=? AND owner=?', targetId, subject, video, prior)
    else change(db, 'INSERT INTO guards VALUES(?,?,?)', subject, video, targetId)
    initial.push(t)
  }
  const index = checkedCommand(db, request)
  const saved = index?.record
  check(saved && digest(saved) === digest(r) &&
    all(db, 'SELECT id FROM targets WHERE request=?', request).length === ids.length, 'INCOMPLETE_BATCH')
  for (const t of initial) {
    const o = original(db, t.targetId, () => index)
    verifyLineage(db, o)
    check(digest(o.state) === digest(t) && one(db,
      'SELECT 1 FROM guards WHERE subject=? AND asset=? AND owner=?', key(t), video, t.targetId), 'INCOMPLETE_BATCH')
  }
  return saved
}

// A ledger row or even an otherwise matching TEMP row is insufficient.
// Only the active caller can supply the matching secret for this term.
export function canAttest(db: DatabaseSync, t: TargetState, holder?: Claim) {
  const op = issued(t)
  return !!holder && holder.id === t.targetId && holder.version === t.version &&
    holder.op === op?.operationId && op.status === 'IN_FLIGHT' && !op.permit && live(db, holder)
}

export function stop(db: DatabaseSync, t: TargetState, expected: number, holder?: Claim) {
  version(expected)
  if (t.stopped) return
  expect(t, expected, 1)
  const after = stopping(t, canAttest(db, t, holder))
  if (!issued(t)) t.state = after
  else if (after !== t.state) settle(db, t, after)
  forget(db, t.targetId)
  t.stopped = true
  t.stop = { version: t.version + 1, state: t.state }
  change(db, "INSERT INTO decisions VALUES(?,'STOP',?,?)", t.targetId, t.stop.version, t.stop.state)
  save(db, t)
}

export function claim(db: DatabaseSync, o: Original, expected: number, term: string, manual: boolean): Claim {
  const { state: t, target } = o
  expect(t, expected, manual ? 3 : 5)
  owns(db, o)
  requireThat(nextAction(o) === (manual ? 'HANDOFF' : 'RUN'), 'NOT_RUNNABLE')
  const a = target.steps[t.operations.length]
  requireThat(a && (a.step === 'HANDOFF') === manual, 'WRONG_STEP')
  const c = { id: t.targetId, op: randomUUID(), token: randomUUID(), version: t.version + 1, term }
  change(db, 'INSERT INTO actions VALUES(?,?,?,?,?,?)', c.op, c.id, a.step, a.slot, a.partId, c.version)
  t.state = manual ? 'HANDOFF' : 'IN_FLIGHT'
  t.operations.push({ operationId: c.op, action: a, claimed: c.version, permit: null, status: t.state, latest: null })
  if (manual) change(db, "INSERT INTO decisions VALUES(?,'HANDOFF',?,?)", c.id, c.version, c.op)
  else change(db, 'INSERT INTO live VALUES(?,?,?,?,?)', c.id, c.op, c.token, c.term, c.version)
  save(db, t)
  check(manual || live(db, c), 'INCOMPLETE_CLAIM')
  owns(db, original(db, c.id))
  return c
}

export function verifyClaim(db: DatabaseSync, o: Original, c: Claim, manual: boolean, permitted: boolean) {
  const t = o.state, op = issued(t)
  owns(db, o)
  requireThat(!t.stopped && c.id === t.targetId && c.version === t.version && op?.operationId === c.op &&
    t.state === (manual ? 'HANDOFF' : 'IN_FLIGHT') && op.permit === (permitted ? c.token : null) &&
    (manual || live(db, c)), 'INVALID_CLAIM')
  return op
}
export function permit(db: DatabaseSync, o: Original, c: Claim) {
  const op = verifyClaim(db, o, c, false, false)
  change(db, 'INSERT INTO permits VALUES(?,?)', c.op, c.token)
  op.permit = c.token
  // The permit is part of this claim. It does not grant a second attempt.
  const t = o.state
  change(db, 'UPDATE targets SET body=? WHERE id=? AND version=?', JSON.stringify(t), c.id, c.version)
  change(db, 'UPDATE history SET seal=? WHERE id=? AND version=?', digest(t), c.id, c.version)
  verifyClaim(db, original(db, c.id), c, false, true)
}

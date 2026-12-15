// Design probe only. All fixtures are local, single-controller and synthetic.
import assert from 'node:assert/strict'
import { fork, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { isMainThread, parentPort, Worker } from 'node:worker_threads'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'

// No application records in the lock file. The OS releases this SQLite writer
// lock on process exit. A competing controller must not run a recovery sweep.
class Ledger extends DatabaseSync {
  #lock
  acquire() {
    if (this.#lock?.isTransaction) return true
    const lock = new DatabaseSync(join(dirname(this.location()),'control.db'))
    try {
      lock.exec('BEGIN IMMEDIATE')
      this.#lock = lock
      return true
    } catch (error) {
      lock.close()
      if (error.errcode===5) return false
      throw error
    }
  }
  close() {
    terms.delete(this)
    super.close()
    this.#lock?.close()
    this.#lock = undefined
  }
}

function open(dir) {
  const db = new Ledger(join(dir, 'local.db'))
  db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON')
  // TEMP rows share the intent transaction and disappear with the controller connection.
  db.exec('CREATE TEMP TABLE live(id TEXT PRIMARY KEY,op TEXT UNIQUE NOT NULL,version INTEGER NOT NULL) STRICT')
  return db
}

// The host outlives its workers. A cold host starts with no continuity for
// earlier approvals. The epoch is a synthetic instance label, not a credential.
const hosts = new Map()
// Test double for a sender that owns each unacknowledged offer independently
// of the worker and host. Losing contact is different from an empty backlog.
const offers = new Map()
function liveEpoch(dir) {
  const instance = hosts.get(dir)
  return instance && !instance.pending.size && instance.ready && offers.get(dir)?.size===0 ? instance.epoch : null
}

// A synthetic upstream journal, outside the host's failure domain in the
// model only. Never create or reset either inbox during recovery.
const receiptColumns = `(
  id TEXT NOT NULL, op TEXT NOT NULL, platform TEXT NOT NULL, subject TEXT NOT NULL,
  work TEXT NOT NULL, source TEXT NOT NULL, status TEXT NOT NULL, digest TEXT PRIMARY KEY
) STRICT`

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'publish-contract-'))
  hosts.set(dir,{epoch:randomUUID(),pending:new Set()})
  offers.set(dir,new Map())
  t.after(() => {
    offers.delete(dir)
    hosts.delete(dir)
    suspended.delete(dir)
    rmSync(dir, { recursive: true, force: true })
  })
  withProducer(dir,p=>p.exec('CREATE TABLE outbox '+receiptColumns))
  const remote = new DatabaseSync(join(dir, 'observed.db'))
  // No receiver uniqueness. A second dispatch always increments the count.
  remote.exec('CREATE TABLE hits(id TEXT, op TEXT); CREATE TABLE deliveries(id TEXT, handoff TEXT)')
  remote.close()
  // Fake host decisions are independent of the engine's command ledger.
  const host = new DatabaseSync(join(dir,'host.db'))
  host.exec(`CREATE TABLE approvals(cmd TEXT PRIMARY KEY,approval TEXT UNIQUE NOT NULL,digest TEXT NOT NULL,
      starts INTEGER NOT NULL,expires INTEGER NOT NULL,epoch TEXT NOT NULL,payload TEXT NOT NULL) STRICT;
    CREATE TABLE clock(singleton INTEGER PRIMARY KEY CHECK(singleton=1), tick INTEGER, high INTEGER NOT NULL) STRICT;
    INSERT INTO clock VALUES(1,10,10);
    CREATE TABLE pending_receipts `+receiptColumns+`;
    CREATE TABLE revoked(cmd TEXT,subject TEXT, PRIMARY KEY(cmd,subject)) STRICT;`)
  host.close()
  syncSource(dir)
  const db = open(dir)
  db.exec(`
    CREATE TABLE commands(id TEXT PRIMARY KEY, approval TEXT UNIQUE NOT NULL, digest TEXT NOT NULL,
      payload TEXT NOT NULL, withdrawn INTEGER NOT NULL CHECK(withdrawn IN (0,1))) STRICT;
    CREATE TABLE targets(
      id TEXT PRIMARY KEY, cmd TEXT NOT NULL REFERENCES commands(id),
      platform TEXT NOT NULL, subject TEXT NOT NULL, asset TEXT NOT NULL,
      state TEXT NOT NULL, stopped INTEGER NOT NULL DEFAULT 0, version INTEGER NOT NULL DEFAULT 0 CHECK(version BETWEEN 0 AND 9007199254740991),
      prior TEXT REFERENCES targets(id), disputed INTEGER NOT NULL DEFAULT 0, handoff TEXT UNIQUE,
      UNIQUE(cmd,platform,subject), UNIQUE(id,platform,subject,asset)
    ) STRICT;
    -- One ordinary video history, no forks. A lost or stale guard cannot
    -- authorize a new root or a second successor of an earlier owner.
    CREATE UNIQUE INDEX one_root ON targets(platform,subject,asset) WHERE prior IS NULL;
    CREATE UNIQUE INDEX one_successor ON targets(prior) WHERE prior IS NOT NULL;
    CREATE TABLE guards(
      platform TEXT NOT NULL, subject TEXT NOT NULL, asset TEXT NOT NULL,
      owner TEXT NOT NULL, PRIMARY KEY(platform,subject,asset),
      FOREIGN KEY(owner,platform,subject,asset) REFERENCES targets(id,platform,subject,asset)
    ) STRICT;
    -- One-way decisions survive a stale queue projection. The payload is
    -- the state observed at stop or the permanent handoff identifier.
    CREATE TABLE decisions(
      id TEXT NOT NULL REFERENCES targets(id), kind TEXT NOT NULL CHECK(kind IN ('STOP','HANDOFF')),
      version INTEGER NOT NULL CHECK(version>0 AND version<=9007199254740991),
      value TEXT NOT NULL, PRIMARY KEY(id,kind)
    ) STRICT;
    CREATE TABLE actions(
      op TEXT PRIMARY KEY, id TEXT NOT NULL REFERENCES targets(id), step TEXT NOT NULL,
      slot INTEGER NOT NULL, part INTEGER NOT NULL, attempt INTEGER NOT NULL,
      CHECK(
        (step='UPLOAD_PART' AND slot>0 AND part>0) OR
        (step='UPLOAD' AND slot>0 AND part=0) OR
        (step IN ('DRAFT','FINAL_SUBMIT') AND slot=0 AND part=0)
      ), UNIQUE(id,step,slot,part)
    ) STRICT;
    CREATE TABLE dispatches(op TEXT PRIMARY KEY REFERENCES actions(op)) STRICT;
    CREATE TABLE observations(
      op TEXT NOT NULL REFERENCES actions(op), work TEXT NOT NULL,
      PRIMARY KEY(op,work)
    ) STRICT;
    CREATE TABLE proofs(
      op TEXT PRIMARY KEY REFERENCES dispatches(op), work TEXT NOT NULL,
      platform TEXT NOT NULL, subject TEXT NOT NULL,
      UNIQUE(platform,subject,work), FOREIGN KEY(op,work) REFERENCES observations(op,work)
    ) STRICT;
  `)
  db.close()
  return dir
}

// Single-controller model. A physical store fault suspends new decisions on
// every connection in this process until the exclusive startup sweep succeeds.
const suspended = new Set()
// Execution authority is never restored by rolling back a SQLite transaction.
// An exclusive connection may stop and record evidence before it can publish.
const terms = new WeakMap()
function currentTerm(db) {
  return suspended.has(dirname(db.location())) ? undefined : terms.get(db)
}

function transaction(db, fn) {
  if (!(db instanceof Ledger) || !db.acquire()) throw Error('CONTROLLER_BUSY')
  return sqlTransaction(db,fn)
}

// The mock host and producer call this directly. Engine writes enter via transaction().
function sqlTransaction(db,fn) {
  if (db.isTransaction) throw Error('NESTED_TRANSACTION')
  try {
    db.exec('BEGIN IMMEDIATE')
    const result = fn()
    db.exec('COMMIT')
    return result
  } catch (e) {
    if ([8,10,11,13,14,26].includes(e.errcode & 255)) suspended.add(dirname(db.location()))
    if (db.isTransaction) db.exec('ROLLBACK')
    throw e
  }
}

const sha256 = text => createHash('sha256').update(text).digest('hex')
const VIDEO = sha256('video')
const identifier = value => typeof value==='string' && value.length>0 &&
  value.trim()===value && value.isWellFormed() && !value.includes('\0')

// Fixed tuples, one synthetic platform. Validate before hashing or SQLite coercion.
// Production verifies host authority, original byte digests and the full frozen plan.
function request(key,approval,targets) {
  if (!identifier(key) || !identifier(approval) || !Array.isArray(targets) || !targets.length)
    throw Error('INVALID_REQUEST')
  const rows = Array.from(targets, row => {
    if (!Array.isArray(row) || row.length<2 || row.length>6) throw Error('INVALID_TARGET')
    const [id,subject,mode='QUEUED',asset=VIDEO,prior=null,expected=null] = row
    if (!identifier(id) || !identifier(subject) || !['QUEUED','HANDOFF'].includes(mode) ||
        typeof asset!=='string' || !/^[0-9a-f]{64}$/.test(asset) ||
        !(prior===null ? expected===null : identifier(prior) && prior!==id &&
          Number.isSafeInteger(expected) && expected>=0)) throw Error('INVALID_TARGET')
    return [id,subject,mode,asset,prior,expected]
  }).sort(([a],[b]) => a<b ? -1 : a>b ? 1 : 0)
  for (const column of [0,1]) {
    if (new Set(rows.map(row=>row[column])).size!==rows.length) throw Error('DUPLICATE_TARGET')
  }
  const payload = JSON.stringify([approval,rows])
  return {rows,payload,digest:sha256(payload)}
}

function existing(db,key,digest) {
  const command = db.prepare('SELECT digest,withdrawn,payload,approval FROM commands WHERE id=?').get(key)
  if (command && command.digest!==digest) throw Error('ID_CONFLICT')
  if (command && (sha256(command.payload)!==command.digest ||
      JSON.parse(command.payload)[0]!==command.approval)) throw Error('BINDING_MISMATCH')
  return command
}

// A successful statement is not a business acknowledgement. Verify the
// expected postcondition inside the transaction before reporting success.
function verifyCommand(db,key,approval,digest,payload,withdrawn) {
  const written = existing(db,key,digest)
  if (!written || written.withdrawn!==withdrawn || written.payload!==payload ||
      written.approval!==approval) throw Error('INCOMPLETE_COMMAND')
}

function verifyBatch(db,key,rows) {
  const saved = db.prepare(`SELECT t.*,g.owner FROM targets t LEFT JOIN guards g
    ON g.platform=t.platform AND g.subject=t.subject AND g.asset=t.asset WHERE t.cmd=?`).all(key)
  const byId = new Map(saved.map(t=>[t.id,t]))
  if (byId.size!==rows.length) throw Error('INCOMPLETE_BATCH')
  for (const [id,subject,mode,asset,prior] of rows) {
    const t = byId.get(id)
    if (!t || t.owner!==id || t.platform!=='sample' || t.subject!==subject ||
        t.asset!==asset || t.prior!==prior || t.version!==0 || t.stopped || t.disputed ||
        t.handoff!==null || t.state!==(mode==='QUEUED'?'QUEUED':'HANDOFF_PENDING'))
      throw Error('INCOMPLETE_BATCH')
  }
}

// Only test setup issues approvals. No engine operation can create one.
function withHost(db,fn) {
  const host = new DatabaseSync(join(dirname(db.location()),'host.db'))
  try {
    return fn(host)
  } finally {
    host.close()
  }
}

function approve(db,key,approval,targets) {
  const {digest,payload} = request(key,approval,targets)
  const epoch = liveEpoch(dirname(db.location()))
  if (!epoch) throw Error('HOST_UNAVAILABLE')
  withHost(db,host=>host.prepare('INSERT INTO approvals VALUES(?,?,?,10,20,?,?)')
    .run(key,approval,digest,epoch,payload))
}

// Test clock. A missing reading or regression below the observed high water mark
// cannot authorize more work. The engine never advances the host clock.
function setTime(db,tick) {
  withHost(db,h=>h.prepare('UPDATE clock SET tick=?,high=max(high,coalesce(?,high))').run(tick,tick))
}

function seed(db,key,approval,targets) {
  approve(db,key,approval,targets)
  return register(db,key,approval,targets)
}

// Serialize local revocation and admission. Only the engine transaction writes.
// Acquire in one order. No adapter or receiver call runs inside either scope.
function admit(db,fn) {
  if (!currentTerm(db)) throw Error('RECOVERY_REQUIRED')
  return withHost(db,host=>sqlTransaction(host,()=>transaction(db,()=>fn(host))))
}

function approved(host,key,approval,digest) {
  return host.prepare('SELECT starts,expires,epoch FROM approvals WHERE cmd=? AND approval=? AND digest=?')
    .get(key,approval,digest)
}

function revoked(host,key,subject) {
  return !!host.prepare('SELECT 1 FROM revoked WHERE cmd=? AND subject=?').get(key,subject)
}

// The same policy applies to the whole batch at admission and the original
// subject thereafter. Historical lookup and stopping do not require a live grant.
function denial(host,key,approval,digest,subjects) {
  const binding = approved(host,key,approval,digest)
  if (!binding) return 'UNBOUND_APPROVAL'
  const continuous = isMainThread
    ? binding.epoch===liveEpoch(dirname(host.location()))
    : askHost('check',binding.epoch)
  if (!continuous) return 'HOST_UNAVAILABLE'
  const clock = host.prepare('SELECT tick FROM clock WHERE tick>=high').get()
  if (!clock || !(binding.starts<=clock.tick && clock.tick<binding.expires)) return 'INACTIVE'
  if (subjects.some(subject=>revoked(host,key,subject))) return 'REVOKED'
  // The fixture can read both local journals. No network call under a lock.
  // Never trust a damaged subject to select the scope of a pending event.
  const outstanding = sourceRows(dirname(host.location()))
  if (outstanding.some(row=>subjects.includes(row.subject))) return 'PENDING_EVIDENCE'
  const pending = inboxRows(host)
  if (pending.some(row=>subjects.includes(row.subject))) return 'PENDING_EVIDENCE'
  return null
}

// The mutable queue is a projection. It cannot choose the approved mode,
// move a target to another request or redefine the subject of a withdrawal.
function original(db,id) {
  if (!identifier(id)) return
  const t = db.prepare(`SELECT t.*,c.approval,c.digest,c.payload FROM targets t
    JOIN commands c ON c.id=t.cmd WHERE t.id=? AND c.withdrawn=0`).get(id)
  if (!t || sha256(t.payload)!==t.digest) return
  const [approval,rows] = JSON.parse(t.payload)
  const row = rows.find(r=>r[0]===id)
  if (!row || t.approval!==approval || t.platform!=='sample' || t.subject!==row[1] ||
      t.asset!==row[3] || t.prior!==row[4]) return
  return {...t,mode:row[2]}
}

function decision(db,id,kind) {
  return db.prepare('SELECT version,value FROM decisions WHERE id=? AND kind=?').get(id,kind)
}

function recordDecision(db,id,kind,version,value) {
  assert.ok(db.isTransaction)
  db.prepare('INSERT INTO decisions VALUES(?,?,?,?)').run(id,kind,version,value)
  const fact = decision(db,id,kind)
  const t = original(db,id)
  if (fact?.version!==version || fact.value!==value || t?.version!==version ||
      (kind==='STOP' ? t.stopped!==1 || t.state!==value :
        t.state!=='HANDOFF' || t.handoff!==value || t.stopped || t.disputed))
    throw Error('INCOMPLETE_DECISION')
}

// Stable facts can veto a projection. They never confer authority. The
// transfer call runs after inserting the single successor in this transaction.
// This single-step model accepts only published observations. Any such
// observation on the same ordinary video history precludes a new delivery.
function historyAllows(db,t,step) {
  if (!t) return false
  const stop = decision(db,t.id,'STOP')
  const handoff = decision(db,t.id,'HANDOFF')
  if (step==='TRANSFER') {
    if (stop?.version!==t.version || stop.value!==t.state) return false
  } else {
    if (db.prepare('SELECT 1 FROM targets WHERE prior=?').get(t.id)) return false
    if (stop) return false
  }
  if (step==='DELIVER' && t.mode==='HANDOFF') {
    if (handoff?.version!==t.version || handoff.value!==t.handoff) return false
  } else if (handoff) return false
  const seen = db.prepare(`SELECT 1 FROM targets prior JOIN actions a ON a.id=prior.id
    JOIN observations o ON o.op=a.op WHERE prior.platform=? AND prior.subject=?
      AND prior.asset=? LIMIT 1`).get(t.platform,t.subject,t.asset)
  return !seen
}

function targetDenial(db,host,id,mode) {
  const t = original(db,id)
  if (!t || t.mode!==mode) return 'TARGET_MISMATCH'
  if (!historyAllows(db,t,'START')) return 'TARGET_MISMATCH'
  return denial(host,t.cmd,t.approval,t.digest,[t.subject])
}

function allowedTarget(db,host,id,mode) {
  return targetDenial(db,host,id,mode)===null
}

const validVersion = v => Number.isSafeInteger(v) && v>=0 && v<Number.MAX_SAFE_INTEGER

// Bound the remaining increments in this single-step fixture. A submission
// can still need a stop, recovery, receipt and dispute after the claim.
// A handoff can still be stopped and a predecessor's late receipt can
// dispute the transferred work even after that stop.
const canStart = (v,remaining) => validVersion(v) && v<=Number.MAX_SAFE_INTEGER-remaining

function register(db,key,approval,targets) {
  const {rows,payload,digest} = request(key,approval,targets)
  const known = existing(db,key,digest)
  if (known) return known.withdrawn ? 'WITHDRAWN' : 'replayed'
  return admit(db,host=>{
    const old = existing(db,key,digest)
    if (old) return old.withdrawn ? 'WITHDRAWN' : 'replayed'
    const reason = denial(host,key,approval,digest,rows.map(row=>row[1]))
    if (reason) throw Error(reason)
    db.prepare('INSERT INTO commands VALUES(?,?,?,?,0)').run(key,approval,digest,payload)
    for (const [id,subject,mode,asset,prior,expected] of rows) {
      const added = db.prepare(`INSERT INTO targets(id,cmd,platform,subject,asset,state,prior)
        VALUES(?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`)
        .run(id,key,'sample',subject,asset,mode==='HANDOFF'?'HANDOFF_PENDING':mode,prior)
      if (added.changes!==1) throw Error(prior===null?'REGISTRATION_CONFLICT':'TRANSFER_BLOCKED')
      if (prior===null) {
        db.prepare('INSERT INTO guards VALUES(?,?,?,?)').run('sample',subject,asset,id)
        continue
      }
      // This fixture models only a cancelled queue entry or a stopped unsent final intent.
      if (!historyAllows(db,original(db,prior),'TRANSFER')) throw Error('TRANSFER_BLOCKED')
      const moved = db.prepare(`UPDATE guards SET owner=?
        WHERE platform='sample' AND subject=? AND asset=? AND owner=?
        AND EXISTS(SELECT 1 FROM targets t WHERE t.id=guards.owner AND t.version=?
          AND t.stopped=1 AND t.disputed=0 AND t.handoff IS NULL
          AND ((t.state='CANCELLED' AND NOT EXISTS(SELECT 1 FROM actions WHERE id=t.id))
            OR (t.state='NOT_SENT' AND EXISTS(SELECT 1 FROM actions WHERE id=t.id AND step='FINAL_SUBMIT'))))
        AND NOT EXISTS(SELECT 1 FROM actions a LEFT JOIN dispatches d USING(op)
          WHERE a.id=guards.owner AND (a.step!='FINAL_SUBMIT' OR d.op IS NOT NULL))`)
        .run(id,subject,asset,prior,expected)
      if (!moved.changes) throw Error('TRANSFER_BLOCKED')
    }
    verifyCommand(db,key,approval,digest,payload,0)
    verifyBatch(db,key,rows)
    return 'created'
  })
}

function claim(db,id,version) {
  return admit(db,host=>{
    if (!canStart(version,5) || !allowedTarget(db,host,id,'QUEUED')) return false
    const r = db.prepare(`UPDATE targets SET state='IN_FLIGHT',version=version+1
      WHERE id=? AND version=? AND stopped=0 AND disputed=0 AND state='QUEUED'
      AND handoff IS NULL AND NOT EXISTS(SELECT 1 FROM actions WHERE id=targets.id AND step!='FINAL_SUBMIT')
      AND EXISTS(SELECT 1 FROM guards WHERE owner=targets.id
        AND platform=targets.platform AND subject=targets.subject AND asset=targets.asset)`)
      .run(id,version)
    if (!r.changes) return false
    const op = 'op-'+id
    db.prepare('INSERT INTO actions VALUES(?,?,?,?,?,?)').run(op,id,'FINAL_SUBMIT',0,0,1)
    db.prepare('INSERT INTO live VALUES(?,?,?)').run(id,op,version+1)
    if (!db.prepare(`SELECT 1 FROM live l JOIN actions a USING(id,op) JOIN targets t USING(id)
      WHERE l.id=? AND l.op=? AND l.version=? AND t.version=l.version
        AND t.state='IN_FLIGHT' AND a.step='FINAL_SUBMIT'`).get(id,op,version+1))
      throw Error('INCOMPLETE_CLAIM')
    return true
  })
}

// Check initial and replayed stop results against the same durable evidence.
function verifyStopResult(db,target) {
  if (target.state==='PUBLISHED' && !db.prepare(`SELECT 1 FROM proofs p JOIN actions a USING(op)
    WHERE a.id=? AND a.step='FINAL_SUBMIT' AND p.platform=? AND p.subject=?`)
    .get(target.id,target.platform,target.subject)) throw Error('UNVERIFIED_STOP_RESULT')
  const permit = decision(db,target.id,'HANDOFF')
  if (target.state==='HANDOFF' || permit || target.handoff!==null) {
    if (!permit || target.state!=='HANDOFF' || permit.value!==target.handoff ||
        permit.version>target.version) throw Error('UNVERIFIED_HANDOFF')
  }
  if (target.state==='CANCELLED' && db.prepare('SELECT 1 FROM actions WHERE id=?').get(target.id))
    throw Error('UNVERIFIED_CANCELLATION')
}

// This stop is serialized with the last check before handoff. Only the current
// live controller can prove a reserved intent never crossed that boundary.
function stopCurrent(db,id,version) {
  assert.ok(db instanceof Ledger && db.isTransaction && db.acquire())
  const target = original(db,id)
  if (!validVersion(version) || !target) return false
  const handoff = decision(db,id,'HANDOFF')
  if (handoff && (target.handoff!==handoff.value || target.state!=='HANDOFF' ||
      target.version<handoff.version)) return false
  if (decision(db,id,'STOP')) return false
  const updated = db.prepare(`UPDATE targets SET stopped=1, version=version+1,
    state=CASE
      WHEN state IN ('QUEUED','HANDOFF_PENDING') AND handoff IS NULL AND NOT EXISTS(SELECT 1 FROM actions WHERE id=targets.id)
        THEN 'CANCELLED'
      WHEN state='IN_FLIGHT' AND NOT EXISTS(
        SELECT 1 FROM actions JOIN dispatches USING(op) WHERE actions.id=targets.id
      ) THEN CASE WHEN ?=1 AND EXISTS(SELECT 1 FROM live l JOIN actions a USING(op,id)
        WHERE l.id=targets.id AND a.step='FINAL_SUBMIT') THEN 'NOT_SENT' ELSE 'UNKNOWN' END
      ELSE state END
    WHERE id=? AND version=? AND stopped=0 RETURNING state`).get(currentTerm(db)?1:0,id,version)
  const changed = !!updated
  if (changed && !db.prepare('SELECT 1 FROM targets WHERE id=? AND stopped=1 AND version=?')
    .get(id,version+1)) throw Error('INCOMPLETE_STOP')
  if (changed) {
    // RETURNING gives the transition chosen by this statement, before AFTER triggers.
    recordDecision(db,id,'STOP',version+1,updated.state)
    verifyStopResult(db,original(db,id))
  }
  return changed
}

function stop(db,id,version) {
  return transaction(db, () => stopCurrent(db,id,version))
}

// A pending confirmation has no target ID yet. The same command row arbitrates
// both arrival orders. Never register a subset of the approved batch.
function withdraw(db,key,approval,targets,subject) {
  const {rows,payload,digest} = request(key,approval,targets)
  const selected = rows.find(row=>row[1]===subject)
  if (!selected) throw Error('UNKNOWN_SUBJECT')
  // The immutable binding is still valid for stopping after revocation.
  // No engine write lock is held while consulting the host.
  if (!existing(db,key,digest) && !withHost(db,host=>approved(host,key,approval,digest)))
    throw Error('UNBOUND_APPROVAL')
  return transaction(db, () => {
    const old = existing(db,key,digest)
    if (!old) {
      db.prepare('INSERT INTO commands VALUES(?,?,?,?,1)').run(key,approval,digest,payload)
      verifyCommand(db,key,approval,digest,payload,1)
      return 'WITHDRAWN'
    }
    if (old.withdrawn) return 'WITHDRAWN'
    const target = original(db,selected[0])
    if (!target || target.cmd!==key || target.subject!==subject) throw Error('MISSING_TARGET')
    const recorded = decision(db,target.id,'STOP')
    if (target.stopped) {
      // In this single-step model only unresolved delivery can advance
      // after stop. A higher version alone cannot turn handoff into cancellation.
      const resolved = recorded && recorded.version<target.version &&
        ((recorded.value==='IN_FLIGHT' && target.state==='UNKNOWN') ||
         (['IN_FLIGHT','UNKNOWN'].includes(recorded.value) && target.state==='PUBLISHED'))
      if (!recorded || recorded.version>target.version || (recorded.value!==target.state && !resolved))
        throw Error('INCONSISTENT_STOP')
      verifyStopResult(db,target)
    } else if (!stopCurrent(db,target.id,target.version)) throw Error('VERSION_CONFLICT')
    return db.prepare('SELECT state FROM targets WHERE id=?').get(target.id).state
  })
}

const {dispatch,beginHandoff} = (()=>{
  // Only the call which just committed a grant can enter this path. Tests insert
  // an event in the gap. No user or adapter callback runs under a business lock.
  function deliver(db,id,version,mode,op,afterGrant) {
    const term = currentTerm(db)
    afterGrant()
    if (!db.isOpen || !term || currentTerm(db)!==term) return false
    const dir = dirname(db.location())
    const remote = new DatabaseSync(join(dir,'observed.db'))
    try {
      const statement = remote.prepare(mode==='HANDOFF'
        ? 'INSERT INTO deliveries VALUES(?,?)' : 'INSERT INTO hits VALUES(?,?)')
      const current = admit(db,host=>{
        const t = original(db,id)
        if (!t || t.mode!==mode || t.version!==version || t.stopped || t.disputed) return false
        if (!db.prepare('SELECT 1 FROM guards WHERE owner=?').get(id)) return false
        if (!historyAllows(db,t,'DELIVER')) return false
        if (mode==='HANDOFF') {
          if (t.state!=='HANDOFF' || t.handoff!==op) return false
        } else if (t.state!=='IN_FLIGHT' || !db.prepare(`SELECT 1 FROM live l
          JOIN actions a USING(id,op) JOIN dispatches d USING(op)
          WHERE l.id=? AND l.version=? AND l.op=? AND a.step='FINAL_SUBMIT'`).get(id,version,op)) return false
        return !denial(host,t.cmd,t.approval,t.digest,[t.subject])
      })
      if (!current) return false
      statement.run(id,op)
      return true
    } finally {
      remote.close()
    }
  }

  // Do not leave an abandoned grant running or turn it back into a retry.
  // Keep any late evidence which committed first. If storage is unavailable
  // the next exclusive recovery still sees the durable intent and marker.
  function unresolved(db,id,op) {
    if (!db.isOpen || suspended.has(dirname(db.location()))) return
    transaction(db,()=>db.prepare(`UPDATE targets SET state='UNKNOWN',version=version+1
      WHERE id=? AND state='IN_FLIGHT' AND EXISTS(
        SELECT 1 FROM actions a JOIN dispatches d USING(op) WHERE a.id=targets.id AND a.op=?)`).run(id,op))
  }

  function dispatch(db,dir,id,version,allowed,afterGrant=()=>{}) {
    if (!identifier(id) || !validVersion(version) || dir!==dirname(db.location())) return false
    const grant = admit(db,host=>{
      const owner = db.prepare('SELECT op FROM live WHERE id=? AND version=?').get(id,version)
      if (!owner) return false
      const reason = targetDenial(db,host,id,'QUEUED')
      if (allowed!==true || reason) {
        // Refusal is evidence about this attempt, never a stop command.
        // Do not alter a previous grant, another operation or a disputed row.
        if (reason==='TARGET_MISMATCH') return false
        db.prepare(`UPDATE targets SET state='NOT_SENT',version=version+1
          WHERE id=? AND version=? AND state='IN_FLIGHT' AND stopped=0 AND disputed=0
            AND handoff IS NULL AND EXISTS(SELECT 1 FROM actions
              WHERE id=targets.id AND op=? AND step='FINAL_SUBMIT')
            AND NOT EXISTS(SELECT 1 FROM actions JOIN dispatches USING(op) WHERE id=targets.id)`)
          .run(id,version,owner.op)
        return false
      }
      return db.prepare(`INSERT INTO dispatches(op)
        SELECT a.op FROM actions a JOIN targets t ON a.id=t.id JOIN guards g ON g.owner=t.id
        WHERE t.id=? AND t.version=? AND t.stopped=0 AND t.disputed=0
          AND t.state='IN_FLIGHT' AND a.step='FINAL_SUBMIT' AND a.op=? AND t.handoff IS NULL
          AND NOT EXISTS(SELECT 1 FROM actions other WHERE other.id=t.id AND other.op!=a.op)
        ON CONFLICT(op) DO NOTHING RETURNING op`).get(id,version,owner.op)
    })
    if (!grant) return false
    exitAt('dispatch')
    try {
      if (deliver(db,id,version,'QUEUED',grant.op,afterGrant)) return true
    } catch (error) {
      try { unresolved(db,id,grant.op) } catch (secondary) {
        throw new AggregateError([error,secondary],'Delivery and recording failed',{cause:error})
      }
      throw error
    }
    unresolved(db,id,grant.op)
    return false
  }

  // Return a disclosure result, never a transferable permission to show material later.
  function beginHandoff(db,id,version,afterGrant=()=>{}) {
    const granted = admit(db,host=>{
      if (!canStart(version,3) || !allowedTarget(db,host,id,'HANDOFF')) return false
      const changed = db.prepare(`UPDATE targets SET state='HANDOFF',handoff='manual-'||id,version=version+1
        WHERE id=? AND version=? AND state='HANDOFF_PENDING' AND handoff IS NULL
          AND stopped=0 AND disputed=0 AND EXISTS(SELECT 1 FROM guards WHERE owner=targets.id)
          AND NOT EXISTS(SELECT 1 FROM actions WHERE id=targets.id)`).run(id,version).changes===1
      if (changed) recordDecision(db,id,'HANDOFF',version+1,'manual-'+id)
      return changed
    })
    if (!granted) return false
    return deliver(db,id,version+1,'HANDOFF','manual-'+id,afterGrant)
  }

  return {dispatch,beginHandoff}
})()

// Snapshot the synthetic source fields once. The digest detects inconsistent
// storage or transport. It cannot authenticate the platform or prove delivery.
function envelope(input,expected,requireDigest=false) {
  if (!input) return
  const {id:declared,source,status,op,platform,subject,work,digest:claimed} = input
  const id = expected===undefined ? declared : expected
  const receipt = {id,op,platform,subject,work,source,status}
  if (receipt.source!=='platform' || receipt.status!=='PUBLISHED' ||
      (declared!==undefined && declared!==id) || ![id,work,op,platform,subject].every(identifier) ||
      op!=='op-'+id || platform!=='sample') return
  const digest = sha256(JSON.stringify(['receipt-v1',id,op,platform,subject,work,source,status]))
  if ((requireDigest || claimed!==undefined) && claimed!==digest) return
  return Object.freeze({...receipt,digest})
}

function stored(row) {
  const receipt = envelope(row,undefined,true)
  if (!receipt) throw Error('RECEIPT_INTEGRITY')
  return receipt
}

function withProducer(dir,fn) {
  const source = new DatabaseSync(join(dir,'producer.db'))
  try { return fn(source) } finally { source.close() }
}

function sourceRows(dir) {
  return withProducer(dir,p=>p.prepare('SELECT * FROM outbox ORDER BY rowid').all().map(stored))
}

function inboxRows(host) {
  return host.prepare('SELECT * FROM pending_receipts ORDER BY rowid').all().map(stored)
}

function retainSource(dir,row) {
  const receipt = envelope(row)
  if (!receipt) throw Error('INVALID_RECEIPT')
  const sender = offers.get(dir)
  if (!sender) throw Error('SOURCE_UNAVAILABLE')
  sender.set(receipt.digest,receipt)
  withProducer(dir,p=>sqlTransaction(p,()=>{
    p.prepare('INSERT INTO outbox VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(digest) DO NOTHING')
      .run(...Object.values(receipt))
    stored(p.prepare('SELECT * FROM outbox WHERE digest=?').get(receipt.digest))
  }))
  // The sender retains the exact offer on BUSY, rollback or unknown commit.
  sender.delete(receipt.digest)
  return receipt
}

function staged(host,receipt) {
  const row = host.prepare('SELECT * FROM pending_receipts WHERE digest=?').get(receipt.digest)
  if (!row) throw Error('RECEIPT_NOT_STAGED')
  return stored(row)
}

// A trusted producer retains the input before IPC. The host acknowledges it
// only after committing and reading back the exact envelope. No shared commit.
function acceptRetained(dir,row,beforeWrite=()=>{}) {
  const receipt = stored(row)
  const key = receipt.digest
  const pending = hosts.get(dir)?.pending
  withProducer(dir,p=>stored(p.prepare('SELECT * FROM outbox WHERE digest=?').get(key)))
  pending?.add(key)
  const host = new DatabaseSync(join(dir,'host.db'))
  try {
    beforeWrite(host)
    sqlTransaction(host,()=>{
      host.prepare('INSERT INTO pending_receipts VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(digest) DO NOTHING')
        .run(...Object.values(receipt))
      staged(host,receipt)
    })
  } finally {
    host.close()
  }
  withProducer(dir,p=>sqlTransaction(p,()=>{
    if (p.prepare('DELETE FROM outbox WHERE digest=?').run(key).changes!==1)
      throw Error('SOURCE_NOT_ACKNOWLEDGED')
  }))
  pending?.delete(key)
}

function stageReceipt(dir,row,beforeWrite) {
  acceptRetained(dir,retainSource(dir,row),beforeWrite)
}

function syncSource(dir) {
  const instance = hosts.get(dir)
  instance.ready = false
  const sender = offers.get(dir)
  if (!sender) throw Error('SOURCE_UNAVAILABLE')
  for (const row of [...sender.values()]) retainSource(dir,row)
  for (const row of sourceRows(dir)) acceptRetained(dir,row)
  if (sourceRows(dir).length) throw Error('SOURCE_NOT_DRAINED')
  instance.ready = true
}

function matchReceipt(db,id,receipt) {
  if (original(db,id)?.mode!=='QUEUED' || receipt.op!=='op-'+id) return
  return db.prepare(`SELECT t.state,t.disputed,d.op AS sent
    FROM actions a JOIN targets t ON a.id=t.id LEFT JOIN dispatches d USING(op)
    WHERE a.op=? AND a.id=? AND a.step='FINAL_SUBMIT' AND t.subject=? AND t.platform=?`)
    .get(receipt.op,id,receipt.subject,receipt.platform)
}

function observe(db,id,input) {
  if (!identifier(id)) return false
  const receipt = envelope(input,id)
  if (!receipt) return false
  if (isMainThread) stageReceipt(dirname(db.location()),receipt)
  else {
    if (!askHost('retain',receipt)) throw Error('SOURCE_UNAVAILABLE')
    exitAt('retained')
    if (!askHost('receipt',receipt)) throw Error('RECEIPT_NOT_STAGED')
  }
  exitAt('staged')
  // Mutable engine rows may be missing or temporarily inconsistent.
  const matched = matchReceipt(db,id,receipt)
  if (!matched) return false
  return consumeReceipt(db,receipt)
}

function consumeReceipt(db,input) {
  const candidate = envelope(input)
  if (!candidate) throw Error('INVALID_RECEIPT')
  const receipt = withHost(db,h=>staged(h,candidate))
  const {id,op,work,platform,subject} = receipt
  function recordReceipt() {
    const matched = matchReceipt(db,id,receipt)
    if (!matched) throw Error('RECEIPT_MISMATCH')
    const added = db.prepare('INSERT INTO observations VALUES(?,?) ON CONFLICT DO NOTHING').run(op,work)
    if (!added.changes) {
      if (!db.prepare('SELECT 1 FROM observations WHERE op=? AND work=?').get(op,work))
        throw Error('MISSING_OBSERVATION')
      return false
    }
    const collision = db.prepare(`SELECT 1 FROM observations o JOIN actions a USING(op)
      JOIN targets t ON a.id=t.id WHERE t.platform=? AND t.subject=?
      AND ((o.work=? AND o.op!=?) OR (o.op=? AND o.work!=?))`).get(platform,subject,work,op,op,work)
    if (collision || !matched.sent || matched.disputed || !['IN_FLIGHT','UNKNOWN'].includes(matched.state)) {
      // Keep the evidence and freeze all affected video histories, including
      // successors that have acquired the guard since the original intent.
      db.prepare(`UPDATE targets SET disputed=1,version=version+1
        WHERE platform=? AND subject=? AND disputed=0 AND asset IN (
          SELECT t.asset FROM observations o JOIN actions a USING(op) JOIN targets t ON a.id=t.id
          WHERE t.platform=? AND t.subject=? AND (o.work=? OR o.op=?)
        )`).run(platform,subject,platform,subject,work,op)
      return false
    }
    db.prepare('INSERT INTO proofs VALUES(?,?,?,?)').run(op,work,platform,subject)
    db.prepare("UPDATE targets SET state='PUBLISHED',version=version+1 WHERE id=?").run(id)
    return true
  }

  // A duplicate and a dispute both return false. Acknowledge only a durable
  // disposition, including the freeze of all related owners on a conflict.
  const published = transaction(db,()=>{
    const result = recordReceipt()
    const recorded = db.prepare(`SELECT t.disputed FROM observations o JOIN actions a USING(op)
      JOIN targets t ON t.id=a.id LEFT JOIN proofs p ON p.op=o.op AND p.work=o.work
        AND p.platform=t.platform AND p.subject=t.subject
      WHERE o.op=? AND o.work=? AND t.id=? AND t.platform=? AND t.subject=?
        AND (t.disputed=1 OR (t.state='PUBLISHED' AND p.op IS NOT NULL))`)
      .get(op,work,id,platform,subject)
    if (!recorded) throw Error('INCOMPLETE_RECEIPT')
    if (recorded.disputed && db.prepare(`SELECT 1 FROM targets owner
      JOIN targets prior ON prior.platform=owner.platform AND prior.subject=owner.subject
        AND prior.asset=owner.asset
      JOIN actions a ON a.id=prior.id JOIN observations o ON o.op=a.op
      WHERE owner.platform=? AND owner.subject=? AND owner.disputed=0
        AND (o.work=? OR o.op=?) LIMIT 1`).get(platform,subject,work,op))
      throw Error('INCOMPLETE_DISPUTE')
    return result
  })
  exitAt('recorded')
  withHost(db,host=>sqlTransaction(host,()=>{
    const ack = host.prepare(`DELETE FROM pending_receipts
      WHERE id=? AND op=? AND platform=? AND subject=? AND work=? AND digest=?`)
      .run(id,op,platform,subject,work,receipt.digest)
    if (ack.changes!==1) throw Error('RECEIPT_NOT_ACKNOWLEDGED')
  }))
  return published
}

function drainReceipts(db) {
  const rows = withHost(db,inboxRows)
  for (const row of rows) {
    // Keep an uncorrelatable input for review. Its account remains blocked.
    if (matchReceipt(db,row.id,row)) consumeReceipt(db,row)
  }
}

function proof(id,subject) {
  return {source:'platform',status:'PUBLISHED',op:'op-'+id,work:'work-'+id,platform:'sample',subject}
}

function exitAt(point) {
  if (process.argv[5] === point) process.exit(42)
}

function recover(db) {
  // Fence the old claimant even if BEGIN fails or rollback restores TEMP rows.
  terms.delete(db)
  transaction(db,()=>{
    db.exec('DELETE FROM live')
    db.exec("UPDATE targets SET state='UNKNOWN',version=version+1 WHERE state='IN_FLIGHT'")
    if (db.prepare('SELECT 1 FROM live LIMIT 1').get() ||
        db.prepare("SELECT 1 FROM targets WHERE state='IN_FLIGHT' LIMIT 1").get())
      throw Error('RECOVERY_INCOMPLETE')
  })
  drainReceipts(db)
  suspended.delete(dirname(db.location()))
  terms.set(db,Symbol())
}

// Test setup for a controller that has actually completed startup.
function start(dir) {
  const db = open(dir)
  try {
    recover(db)
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

// Only the mock host accepts revocations. An unsuccessful write leaves a
// retry pending even if the engine reopens. Retry only the exact original key.
function revoke(dir,key,subject,beforeWrite=()=>{}) {
  if (!identifier(key) || !identifier(subject)) throw Error('INVALID_REVOCATION')
  const instance = hosts.get(dir)
  if (!instance) throw Error('HOST_UNAVAILABLE')
  const scope = JSON.stringify([key,subject])
  const retry = instance.pending.has(scope)
  instance.pending.add(scope)
  const host = new DatabaseSync(join(dir,'host.db'))
  try {
    const record = host.prepare('SELECT payload,digest FROM approvals WHERE cmd=?').get(key)
    if (record && sha256(record.payload)!==record.digest) throw Error('BINDING_MISMATCH')
    if (!record || !JSON.parse(record.payload)[1].some(row=>row[1]===subject)) {
      if (!retry) instance.pending.delete(scope)
      throw Error('INVALID_REVOCATION')
    }
    beforeWrite(host)
    sqlTransaction(host,()=>{
      host.prepare('INSERT INTO revoked VALUES(?,?) ON CONFLICT DO NOTHING').run(key,subject)
      if (!revoked(host,key,subject)) throw Error('INCOMPLETE_REVOCATION')
    })
    instance.pending.delete(scope)
  } finally {
    host.close()
  }
}

function worker(dir,id,afterIntent=()=>{}) {
  const db = open(dir)
  try {
    recover(db)
    exitAt('boot')
    const current = db.prepare('SELECT version,subject FROM targets WHERE id=?').get(id)
    exitAt('before')
    if (!current || !claim(db,id,current.version)) return
    exitAt('intent')
    afterIntent(db,id)
    if (dispatch(db,dir,id,current.version+1,true)) {
      exitAt('accepted')
      assert.equal(observe(db,id,proof(id,current.subject)),true)
      exitAt('receipt')
    }
  } finally {
    db.close()
  }
}

// Exhaust the test database's page quota inside a chosen write transaction.
// No real disk filling. Triggers and page limits are local to this connection.
function limitPages(db,when) {
  db.exec('CREATE TABLE padding(data BLOB)')
  const pages = db.prepare('PRAGMA page_count').get().page_count
  assert.equal(db.prepare('PRAGMA max_page_count='+pages).get().max_page_count,pages)
  db.exec(`CREATE TEMP TRIGGER simulate_full AFTER ${when}
    BEGIN INSERT INTO padding VALUES(zeroblob(524288)); END`)
}

function inspect(dir,id,state) {
  const db = new DatabaseSync(join(dir,'local.db'),{readOnly:true})
  try {
    const status = db.prepare('SELECT state FROM targets WHERE id=?').get(id).state
    assert.equal(status,state)
    const count = db.prepare('SELECT count(*) AS n FROM actions WHERE id=?').get(id).n
    assert.equal(count,['QUEUED','CANCELLED','HANDOFF_PENDING','HANDOFF'].includes(state) ? 0 : 1)
    const proofCount = db.prepare('SELECT count(*) AS n FROM proofs JOIN actions USING(op) WHERE id=?').get(id).n
    assert.equal(proofCount,state==='PUBLISHED'?1:0)
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok')
    assert.equal(db.prepare('PRAGMA foreign_key_check').all().length,0)
  } finally {
    db.close()
  }
}

// Synthetic local IPC. The child main thread relays one outstanding request
// while its SQLite controller runs synchronously on a worker thread. No epoch
// is copied at startup. A reply is usable only by its own wait cell.
let sequence = 0
function askHost(kind,payload) {
  const cell = new Int32Array(new SharedArrayBuffer(4))
  parentPort.postMessage({kind,payload,seq:++sequence,cell})
  if (Atomics.wait(cell,0,0,kind==='check'?1000:5000)==='timed-out') return false
  return Atomics.load(cell,0)===1
}

function relay() {
  const engine = new Worker(fileURLToPath(import.meta.url),{argv:process.argv.slice(2)})
  let pending
  function finish(value) {
    if (!pending) return
    Atomics.store(pending.cell,0,value)
    Atomics.notify(pending.cell,0)
    pending = undefined
  }
  process.on('disconnect',()=>finish(-1))
  process.on('message',reply=>{
    if (pending && pending.seq===reply?.seq) finish(reply.allow===true?1:-1)
  })
  engine.on('message',({kind,payload,seq,cell})=>{
    finish(-1)
    pending = {seq,cell}
    if (!process.connected) return finish(-1)
    process.send({kind,payload,seq},error=>{
      if (error && pending?.seq===seq) finish(-1)
    })
  })
  engine.on('exit',code=>process.exit(code))
}

// Busy probes run synchronously inside a grant hook. They must be refused
// before any authorization exchange or recovery write.
function competitor(dir,id) {
  const p = spawnSync(process.execPath,[fileURLToPath(import.meta.url),'--competitor',dir,id],
    {encoding:'utf8',timeout:10000})
  assert.equal(p.status,43,p.error?.message || p.stderr)
}

async function child(dir,id,point='normal',atBarrier=()=>{},replyMode='normal') {
  const proc = fork(fileURLToPath(import.meta.url),[ '--fixture-child',dir,id,point ],
    {execArgv:[],silent:true})
  const timer = setTimeout(()=>proc.kill(),15000)
  let stderr = ''
  const trace = []
  let failure
  proc.stderr.on('data',data=>{ stderr+=data })
  proc.stdout.resume()
  proc.on('message',request=>{
    try {
      const {kind,seq,payload} = request
      assert.equal(seq,trace.length+1)
      trace.push(kind)
      // Receipt ingress runs outside both decision locks. A continuity
      // check only reads memory and never waits on either database.
      // The parent also plays the independent upstream sender. If a worker
      // exits on a storage error, the unacknowledged offer is still known.
      if (kind==='retain') {
        retainSource(dir,stored(payload))
        return proc.send({seq,allow:true})
      }
      if (kind==='receipt') {
        acceptRetained(dir,payload)
        return proc.send({seq,allow:true})
      }
      if (kind==='barrier') atBarrier()
      else assert.equal(kind,'check')
      const allow = kind==='barrier' || (typeof payload==='string' && payload===liveEpoch(dir))
      if (kind==='check' && trace.includes('barrier')) {
        if (replyMode==='disconnect') return proc.disconnect()
        if (replyMode==='silent') return
        if (replyMode==='stale') return proc.send({seq:seq-1,allow:true})
        if (replyMode==='malformed') return proc.send({seq,allow:'true'})
      }
      proc.send({seq,allow})
    } catch (error) {
      failure = error
      proc.kill()
    }
  })
  const [status,signal] = await once(proc,'exit').finally(()=>clearTimeout(timer))
  if (failure) throw failure
  const crashed = ['before','intent','dispatch','accepted','retained','staged','recorded','receipt','boot'].includes(point)
  assert.equal(signal,null,stderr)
  assert.equal(status,crashed?42:0,stderr)
  return trace
}

function hits(dir,id) {
  const remote = new DatabaseSync(join(dir,'observed.db'),{readOnly:true})
  try {
    const rows = remote.prepare('SELECT op FROM hits WHERE id=?').all(id)
    for (const row of rows) assert.equal(row.op,'op-'+id,'receiver operation mismatch')
    return rows.length
  } finally {
    remote.close()
  }
}

if (process.argv[2]==='--competitor') {
  try {
    worker(process.argv[3],process.argv[4])
  } catch (error) {
    if (error.message!=='CONTROLLER_BUSY') throw error
    process.exitCode = 43
  }
} else if (process.argv[2]==='--fixture-child' && isMainThread) {
  relay()
} else if (process.argv[2]==='--fixture-child') {
  const [dir,id,point] = process.argv.slice(3)
  if (point.startsWith('pause-')) {
    const [,mode,stage] = point.split('-')
    const db = open(dir)
    const pause = ()=>assert.ok(askHost('barrier'))
    try {
      recover(db)
      if (stage==='before') pause()
      const gap = stage==='after' ? pause : ()=>{}
      if (mode==='manual') beginHandoff(db,id,0,gap)
      else if (claim(db,id,0)) {
        if (stage==='intent') pause()
        dispatch(db,dir,id,1,true,gap)
      }
    } finally {
      db.close()
    }
  } else {
    worker(dir,id)
  }
} else {

  for (const [point,raw,state,count] of [
    ['before','QUEUED','QUEUED',0],
    ['intent','IN_FLIGHT','UNKNOWN',0],
    ['dispatch','IN_FLIGHT','UNKNOWN',0],
    ['accepted','IN_FLIGHT','UNKNOWN',1],
    ['receipt','PUBLISHED','PUBLISHED',1],
  ]) {
    test('restart after '+point, async t => {
      const dir = fixture(t)
      const db = start(dir)
      seed(db,'r','a',[['A','one'],['B','two']])
      db.close()
      await child(dir,'A')
      await child(dir,'B',point)
      inspect(dir,'B',raw)
      const rawDb = new DatabaseSync(join(dir,'local.db'),{readOnly:true})
      try {
        const marker = rawDb.prepare('SELECT 1 FROM dispatches WHERE op=?').get('op-B')
        assert.equal(!!marker,['dispatch','accepted','receipt'].includes(point),'dispatch marker at '+point)
      } finally {
        rawDb.close()
      }
      assert.equal(hits(dir,'B'),count)
      await child(dir,'B','boot')
      inspect(dir,'B',state)
      assert.equal(hits(dir,'B'),count)
      for (let i=0; i<4; i++) {
        await child(dir,'A')
        await child(dir,'B')
        inspect(dir,'A','PUBLISHED')
        inspect(dir,'B',point==='before'?'PUBLISHED':state)
        assert.equal(hits(dir,'A'),1)
        assert.equal(hits(dir,'B'),point==='before'?1:count)
      }
    })
  }

  for (const [point,result,received] of [
    ['before-register','WITHDRAWN',0],
    ['queued','CANCELLED',0],
    ['intent','NOT_SENT',0],
    ['dispatched','IN_FLIGHT',1],
    ['published','PUBLISHED',1],
  ]) {
    test('withdraw at '+point+' survives lost replies and restart', async t => {
      const dir = fixture(t)
      const batch = [['A','one'],['B','two']]
      const db = start(dir)
      approve(db,'r','a',batch)
      if (point!=='before-register') register(db,'r','a',batch)
      if (['intent','dispatched','published'].includes(point)) assert.ok(claim(db,'B',0))
      if (received) assert.ok(dispatch(db,dir,'B',1,true))
      if (point==='published') assert.ok(observe(db,'B',proof('B','two')))
      assert.equal(withdraw(db,'r','a',batch,'two'),result)
      db.close()

      // Both the original confirmation and the withdrawal can be delivered again.
      const reopened = start(dir)
      const pending = result==='WITHDRAWN'
      assert.equal(register(reopened,'r','a',batch.toReversed()),pending?'WITHDRAWN':'replayed')
      assert.equal(withdraw(reopened,'r','a',batch,'two'),point==='dispatched'?'UNKNOWN':result)
      assert.throws(()=>register(reopened,'other','a',[['C','three']]),/UNBOUND_APPROVAL/)
      assert.throws(()=>register(reopened,'r','a',[batch[0]]),/ID_CONFLICT/)
      for (const table of ['targets','guards'])
        assert.equal(reopened.prepare('SELECT count(*) AS n FROM '+table).get().n,pending?0:2)
      if (!pending) {
        const row = reopened.prepare("SELECT stopped,version FROM targets WHERE id='B'").get()
        assert.equal(row.stopped,1)
        assert.equal(row.version,point==='queued'?1:received?3:2)
      }
      reopened.close()
      await child(dir,'A')
      await child(dir,'B')
      assert.deepEqual([hits(dir,'A'),hits(dir,'B')],[pending?0:1,received])
      if (!pending) {
        inspect(dir,'A','PUBLISHED')
        inspect(dir,'B',point==='dispatched'?'UNKNOWN':result)
      }
    })
  }

  test('queued cancellation transfers once, late stop cannot reach the successor', async t => {
    const dir = fixture(t)
    const db = start(dir)
    const original = [['A','one']]
    seed(db,'r','a',original)
    assert.ok(stop(db,'A',0))
    inspect(dir,'A','CANCELLED')
    assert.throws(()=>seed(db,'occupied','a-occupied',[['B','one']]),/REGISTRATION_CONFLICT/)
    assert.throws(()=>seed(db,'stale','a-stale',[['B','one','QUEUED',VIDEO,'A',0]]),/TRANSFER_BLOCKED/)
    assert.equal(seed(db,'r2','a2',[['B','one','QUEUED',VIDEO,'A',1]]),'created')
    assert.equal(withdraw(db,'r','a',original,'one'),'CANCELLED')
    assert.equal(stop(db,'A',1),false)
    assert.throws(()=>seed(db,'r3','a3',[['C','one','QUEUED',VIDEO,'A',1]]),/TRANSFER_BLOCKED/)
    db.close()
    await child(dir,'A')
    await child(dir,'B')
    inspect(dir,'A','CANCELLED')
    inspect(dir,'B','PUBLISHED')
    assert.deepEqual([hits(dir,'A'),hits(dir,'B')],[0,1])
  })

  test('withdrawal requires the original payload and subject, handoff stays protected', async t => {
    const dir = fixture(t)
    const db = start(dir)
    const batch = [['A','one'],['B','two','HANDOFF']]
    assert.throws(()=>withdraw(db,'r','a',batch,'three'),/UNKNOWN_SUBJECT/)
    assert.equal(seed(db,'r','a',batch),'created')
    assert.ok(beginHandoff(db,'B',0))
    assert.throws(()=>withdraw(db,'r','a',[batch[0]],'one'),/ID_CONFLICT/)
    assert.throws(()=>withdraw(db,'r','other',batch,'one'),/ID_CONFLICT/)
    assert.equal(withdraw(db,'r','a',batch,'two'),'HANDOFF')
    assert.throws(()=>seed(db,'r2','a2',[['C','two','QUEUED',VIDEO,'B',1]]),/TRANSFER_BLOCKED/)
    db.close()
    await child(dir,'B')
    await child(dir,'A')
    inspect(dir,'B','HANDOFF')
    assert.deepEqual([hits(dir,'A'),hits(dir,'B')],[1,0])
  })

  test('strict identities and canonical digest reject aliases before registration', async t => {
    const dir = fixture(t)
    const db = start(dir)
    const valid = [['A','one','QUEUED',VIDEO]]
    for (const bad of ['',null,2,' ',' one','one ','bad\0id','\ud800']) {
      assert.throws(()=>register(db,bad,'a',valid),/INVALID_REQUEST/)
      assert.throws(()=>register(db,'r',bad,valid),/INVALID_REQUEST/)
      assert.throws(()=>register(db,'r','a',[[bad,'one']]),/INVALID_TARGET/)
      assert.throws(()=>register(db,'r','a',[['A',bad]]),/INVALID_TARGET/)
    }
    assert.throws(()=>register(db,'r','a',[['A','one'],['B','one']]),/DUPLICATE_TARGET/)
    assert.throws(()=>withdraw(db,'r','a',[['A','one'],['A','two']],'one'),/DUPLICATE_TARGET/)
    assert.equal(seed(db,'r','a',valid),'created')
    assert.throws(()=>register(db,'r','a',[[...valid[0],null,null,'ignored']]),/INVALID_TARGET/)
    for (const asset of [VIDEO.toUpperCase(),VIDEO+' ',VIDEO.slice(1),'z'.repeat(64),null])
      assert.throws(()=>register(db,'r2','a2',[['B','one','QUEUED',asset]]),/INVALID_TARGET/)
    assert.equal(db.prepare('SELECT count(*) AS n FROM commands').get().n,1)
    db.close()
    await child(dir,'A')
    await child(dir,'B')
    assert.deepEqual([hits(dir,'A'),hits(dir,'B')],[1,0])
  })

  test('clearing a storage fault cannot resume execution without recovery', t=>{
    const dir = fixture(t)
    const db = start(dir)
    const batch = [['A','one'],['B','two','HANDOFF'],['C','three']]
    seed(db,'r','a',batch)
    assert.ok(claim(db,'A',0))
    limitPages(db,'INSERT ON dispatches')
    assert.throws(()=>dispatch(db,dir,'A',1,true),{errcode:13})
    db.exec('DROP TRIGGER simulate_full')
    const next = open(dir)
    assert.throws(()=>dispatch(db,dir,'A',1,true),/RECOVERY_REQUIRED/)
    assert.throws(()=>beginHandoff(next,'B',0),/RECOVERY_REQUIRED/)
    assert.throws(()=>claim(next,'C',0),/RECOVERY_REQUIRED/)
    assert.equal(register(next,'r','a',batch),'replayed')
    assert.throws(()=>withdraw(next,'r','a',batch,'two'),/CONTROLLER_BUSY/)
    assert.equal(withdraw(db,'r','a',batch,'two'),'CANCELLED')
    db.close()
    recover(next)
    inspect(dir,'A','UNKNOWN')
    assert.equal(dispatch(next,dir,'A',1,true),false)
    assert.equal(beginHandoff(next,'B',1),false)
    assert.ok(claim(next,'C',0))
    assert.ok(dispatch(next,dir,'C',1,true))
    assert.deepEqual(['A','B','C'].map(id=>hits(dir,id)),[0,0,1])
    next.close()
  })

  test('a dispute independently blocks an otherwise current intent',t=>{
    const dir = fixture(t)
    const db = start(dir)
    seed(db,'r','a',[['A','one']])
    assert.ok(claim(db,'A',0))
    db.exec("UPDATE targets SET disputed=1 WHERE id='A'")
    assert.equal(dispatch(db,dir,'A',1,true),false)
    assert.equal(db.prepare('SELECT count(*) AS n FROM dispatches').get().n,0)
    assert.equal(hits(dir,'A'),0)
    db.close()
  })

  function disclosures(dir,id) {
    const receiver = new DatabaseSync(join(dir,'observed.db'),{readOnly:true})
    try {
      return receiver.prepare('SELECT handoff FROM deliveries WHERE id=?').all(id).map(r=>r.handoff)
    } finally {
      receiver.close()
    }
  }

  // Count grants and actual effects independently. Removing the final check
  // must fail even if the persisted state remains unchanged.
  for (const mode of ['QUEUED','HANDOFF']) {
    test('delivery boundary '+mode,t=>{
      const manual = mode==='HANDOFF'
      for (const stage of ['before','between','after']) {
        for (const event of ['expiry','missing','rollback','revocation','stop','dispute','guard','cold']) {
          const dir = fixture(t)
          const db = start(dir)
          seed(db,'r','a',[['A','one',mode]])
          if (!manual) assert.ok(claim(db,'A',0))
          const apply = ()=>{
            switch (event) {
              case 'expiry': setTime(db,20); break
              case 'missing': setTime(db,null); break
              case 'rollback': setTime(db,9); break
              case 'revocation': revoke(dir,'r','one'); break
              case 'stop': assert.ok(stop(db,'A',stage==='before' && manual ? 0 : 1)); break
              case 'dispute': db.exec("UPDATE targets SET disputed=1 WHERE id='A'"); break
              case 'guard': db.exec("DELETE FROM guards WHERE owner='A'"); break
              case 'cold': hosts.set(dir,{epoch:randomUUID(),pending:new Set()}); syncSource(dir); break
            }
          }
          let entered = 0
          const gap = ()=>{
            entered++
            assert.equal(db.isTransaction,false)
            if (stage==='between') apply()
          }
          if (stage==='before') apply()
          const result = manual ? beginHandoff(db,'A',0,gap) : dispatch(db,dir,'A',1,true,gap)
          if (stage==='after') apply()
          const label = mode+' '+stage+' '+event
          const marked = db.prepare(manual ? 'SELECT count(handoff) AS n FROM targets'
            : 'SELECT count(*) AS n FROM dispatches').get().n
          assert.equal(marked,Number(stage!=='before'),label)
          assert.equal(entered,marked,label)
          assert.equal(result,stage==='after',label)
          if (stage==='between' && !manual) inspect(dir,'A','UNKNOWN')
          db.close()
          const next = open(dir)
          recover(next)
          const row = next.prepare("SELECT state,version FROM targets WHERE id='A'").get()
          if (marked) {
            assert.equal(row.state,manual?'HANDOFF':'UNKNOWN',label)
            assert.equal(beginHandoff(next,'A',row.version),false,label)
            assert.equal(dispatch(next,dir,'A',row.version,true),false,label)
          }
          next.close()
          assert.equal(hits(dir,'A'),Number(!manual && stage==='after'),label)
          assert.deepEqual(disclosures(dir,'A'),manual && stage==='after'?['manual-A']:[],label)
        }
      }
    })
  }

  test('abandoned delivery cannot hide earlier evidence or lose the first error', async t =>{
    const dir = fixture(t)
    const db = start(dir)
    seed(db,'r','a',[['A','one'],['B','two'],['C','three']])
    for (const id of ['A','B','C']) assert.ok(claim(db,id,0))
    const failure = new Error('LOCAL_INTERRUPTION')
    assert.throws(()=>dispatch(db,dir,'A',1,true,()=>{ throw failure }),e=>e===failure)
    inspect(dir,'A','UNKNOWN')
    // Inject a trusted observation as a separate input, independent of the mock receiver.
    assert.equal(dispatch(db,dir,'B',1,true,()=>assert.ok(observe(db,'B',proof('B','two')))),false)
    inspect(dir,'B','PUBLISHED')
    limitPages(db,"UPDATE OF state ON targets WHEN NEW.state='UNKNOWN'")
    assert.throws(()=>dispatch(db,dir,'C',1,true,()=>{ throw failure }),e=>
      e instanceof AggregateError && e.cause===failure && e.errors[1].errcode===13)
    db.close()
    await child(dir,'C')
    inspect(dir,'C','UNKNOWN')
    assert.deepEqual(['A','B','C'].map(id=>hits(dir,id)),[0,0,0])
  })

  // Exercise the controller entry points directly. The normal worker always
  // recovers, which by itself cannot prove the entry points enforce startup.
  for (const fault of ['takeover','busy','rollback','commit','full']) {
    test('recovery fence '+fault,t=>{
      const dir = fixture(t)
      let db = start(dir)
      const batch = [['A','one'],['B','two','HANDOFF'],['C','three'],
        ['D','four'],['E','five'],['F','six']]
      seed(db,'r','a',batch)
      for (const id of ['A','D','E']) assert.ok(claim(db,id,0))
      assert.ok(dispatch(db,dir,'E',1,true))
      const extra = [['G','seven']]
      approve(db,'later','b',extra)
      if (fault==='takeover') {
        db.close()
        db = open(dir)
        assert.ok(db.acquire())
      } else if (fault==='busy') {
        const writer = new DatabaseSync(join(dir,'local.db'))
        try {
          writer.exec('BEGIN IMMEDIATE')
          assert.throws(()=>recover(db),{errcode:5})
        } finally {
          writer.close()
        }
      } else {
        if (fault==='full') limitPages(db,"UPDATE OF state ON targets WHEN NEW.state='UNKNOWN'")
        else {
          const fail = fault==='rollback' ? "SELECT RAISE(ROLLBACK,'RECOVERY_ABORTED')"
            : "INSERT INTO commit_check VALUES('no-such-action')"
          if (fault==='commit') db.exec('CREATE TABLE commit_check(op TEXT REFERENCES actions(op) DEFERRABLE INITIALLY DEFERRED) STRICT')
          db.exec(`CREATE TEMP TRIGGER simulate_full AFTER UPDATE OF state ON targets
            WHEN NEW.state='UNKNOWN' BEGIN ${fail}; END`)
        }
        const expected = fault==='full'?{errcode:13}:fault==='commit'?/FOREIGN KEY/:/RECOVERY_ABORTED/
        assert.throws(()=>recover(db),expected)
        db.exec('DROP TRIGGER simulate_full')
      }
      assert.equal(db.isTransaction,false)
      assert.equal(db.prepare('SELECT count(*) AS n FROM live').get().n,fault==='takeover'?0:3)
      // The lock may be available and the database writable again.
      assert.equal(register(db,'r','a',batch),'replayed')
      assert.throws(()=>register(db,'later','b',extra),/RECOVERY_REQUIRED/)
      assert.throws(()=>claim(db,'C',0),/RECOVERY_REQUIRED/)
      assert.throws(()=>dispatch(db,dir,'A',1,true),/RECOVERY_REQUIRED/)
      assert.throws(()=>beginHandoff(db,'B',0),/RECOVERY_REQUIRED/)
      assert.equal(db.prepare('SELECT count(*) AS n FROM dispatches').get().n,1)
      assert.ok(stop(db,'D',1))
      inspect(dir,'D','UNKNOWN')
      assert.equal(withdraw(db,'r','a',batch,'six'),'CANCELLED')
      assert.ok(observe(db,'E',proof('E','five')))
      assert.equal(hits(dir,'A'),0)
      assert.deepEqual(disclosures(dir,'B'),[])
      assert.doesNotThrow(()=>recover(db))
      inspect(dir,'A','UNKNOWN')
      inspect(dir,'E','PUBLISHED')
      assert.equal(db.prepare('SELECT count(*) AS n FROM live').get().n,0)
      assert.equal(dispatch(db,dir,'A',1,true),false)
      assert.equal(register(db,'later','b',extra),'created')
      assert.ok(claim(db,'C',0))
      assert.ok(dispatch(db,dir,'C',1,true))
      assert.ok(beginHandoff(db,'B',0))
      db.close()
      assert.deepEqual(['A','C','D','E','F'].map(id=>hits(dir,id)),[0,1,0,1,0])
      assert.deepEqual(disclosures(dir,'B'),['manual-B'])
    })
  }

  test('busy recovery interrupts even a granted delivery',t=>{
    for (const mode of ['QUEUED','HANDOFF']) {
      const dir = fixture(t)
      const db = start(dir)
      seed(db,'r','a',[['A','one',mode]])
      let attempts = 0
      const conflict = ()=>{
        const writer = new DatabaseSync(join(dir,'local.db'))
        try {
          writer.exec('BEGIN IMMEDIATE')
          assert.throws(()=>recover(db),{errcode:5})
          attempts++
        } finally {
          writer.close()
        }
      }
      if (mode==='QUEUED') {
        assert.ok(claim(db,'A',0))
        assert.equal(dispatch(db,dir,'A',1,true,conflict),false)
      } else assert.equal(beginHandoff(db,'A',0,conflict),false)
      assert.equal(attempts,1)
      recover(db)
      inspect(dir,'A',mode==='QUEUED'?'UNKNOWN':'HANDOFF')
      assert.equal(hits(dir,'A'),0)
      assert.deepEqual(disclosures(dir,'A'),[])
      db.close()
    }
  })

  test('denial never substitutes for explicit stop before transfer',t=>{
    for (const reason of ['missing','expired','clock','revoked','offline']) {
      const dir = fixture(t)
      const db = start(dir)
      seed(db,'r','a',[['A','one']])
      // A second independent request is prepared but does not own this work.
      const early = [['B','one','QUEUED',VIDEO,'A',2]]
      approve(db,'early','b',early)
      withHost(db,h=>h.exec("UPDATE approvals SET expires=30 WHERE cmd='early'"))
      assert.ok(claim(db,'A',0))
      const instance = hosts.get(dir)
      if (reason==='expired') setTime(db,20)
      if (reason==='clock') setTime(db,null)
      if (reason==='revoked') revoke(dir,'r','one')
      if (reason==='offline') hosts.delete(dir)
      assert.equal(dispatch(db,dir,'A',1,reason==='missing'?null:true),false)
      if (reason==='offline') hosts.set(dir,instance)
      if (reason==='clock') setTime(db,11)
      inspect(dir,'A','NOT_SENT')
      const row = db.prepare("SELECT stopped,version FROM targets WHERE id='A'").get()
      assert.deepEqual([row.stopped,row.version],[0,2],reason)
      assert.throws(()=>register(db,'early','b',early),/TRANSFER_BLOCKED/)
      assert.equal(stop(db,'A',1),false)
      assert.ok(stop(db,'A',2))
      assert.throws(()=>register(db,'early','b',early),/TRANSFER_BLOCKED/)
      if (reason!=='expired')
        assert.equal(seed(db,'fresh','c',[['C','one','QUEUED',VIDEO,'A',3]]),'created')
      assert.equal(hits(dir,'A'),0)
      db.close()
    }
  })

  test('version capacity covers every remaining write without rounding',t=>{
    const dir = fixture(t)
    const db = start(dir)
    const cap = Number.MAX_SAFE_INTEGER
    seed(db,'r','a',[['A','one'],['B','two','HANDOFF'],['C','three'],['D','four','HANDOFF']])
    const set = db.prepare('UPDATE targets SET version=? WHERE id=?')
    const read = id=>db.prepare('SELECT version FROM targets WHERE id=?').get(id).version
    for (const delta of [0,1,2,3,4]) {
      set.run(cap-delta,'A')
      assert.equal(claim(db,'A',cap-delta),false)
      assert.equal(read('A'),cap-delta)
      if (delta<=2) {
        set.run(cap-delta,'B')
        assert.equal(beginHandoff(db,'B',cap-delta),false)
        assert.equal(read('B'),cap-delta)
      }
    }
    assert.equal(hits(dir,'A'),0)
    assert.deepEqual(disclosures(dir,'B'),[])
    set.run(cap-1,'B')
    assert.ok(stop(db,'B',cap-1))
    assert.equal(read('B'),cap)
    assert.throws(()=>db.exec("UPDATE targets SET version=version+1 WHERE id='B'"),/CHECK constraint/)
    assert.throws(()=>db.exec("UPDATE targets SET version=-1 WHERE id='B'"),/CHECK constraint/)
    set.run(cap-5,'C')
    assert.ok(claim(db,'C',cap-5))
    assert.ok(dispatch(db,dir,'C',cap-4,true))
    assert.ok(stop(db,'C',cap-4))
    recover(db)
    const receipt = proof('C','three')
    assert.ok(observe(db,'C',receipt))
    assert.equal(observe(db,'C',{...receipt,work:'conflict'}),false)
    assert.equal(read('C'),cap)
    assert.equal(hits(dir,'C'),1)
    set.run(cap-3,'D')
    assert.ok(beginHandoff(db,'D',cap-3))
    assert.ok(stop(db,'D',cap-2))
    assert.equal(read('D'),cap-1)
    assert.deepEqual(disclosures(dir,'D'),['manual-D'])
    db.close()
  })

  test('unready calls never reserve the writer ahead of recovery',t=>{
    const dir = fixture(t)
    const old = start(dir)
    seed(old,'r','a',[['A','one'],['B','two','HANDOFF']])
    const extra = [['C','three']]
    approve(old,'extra','b',extra)
    assert.ok(claim(old,'A',0))
    old.close()
    const stray = open(dir)
    for (const attempt of [
      ()=>register(stray,'extra','b',extra),()=>claim(stray,'A',0),
      ()=>dispatch(stray,dir,'A',1,true),()=>beginHandoff(stray,'B',0)
    ]) assert.throws(attempt,/RECOVERY_REQUIRED/)
    const owner = open(dir)
    assert.doesNotThrow(()=>recover(owner))
    inspect(dir,'A','UNKNOWN')
    assert.ok(beginHandoff(owner,'B',0))
    assert.deepEqual(disclosures(dir,'B'),['manual-B'])
    assert.equal(hits(dir,'A'),0)
    owner.close()
    stray.close()
  })

  test('incomplete recovery rolls back before new authority',t=>{
    for (const skipped of ['claim','target']) {
      const dir = fixture(t)
      const db = start(dir)
      seed(db,'r','a',[['A','one'],['B','two'],['C','three']])
      assert.ok(claim(db,'A',0))
      assert.ok(claim(db,'B',0))
      const trigger = skipped==='claim'?'DELETE ON live':'UPDATE ON targets'
      db.exec(`CREATE TEMP TRIGGER omit BEFORE ${trigger}
        WHEN OLD.id='B' BEGIN SELECT RAISE(IGNORE); END`)
      assert.throws(()=>recover(db),/RECOVERY_INCOMPLETE/)
      db.exec('DROP TRIGGER omit')
      assert.equal(db.isTransaction,false)
      assert.equal(db.prepare('SELECT count(*) AS n FROM live').get().n,2)
      for (const id of ['A','B']) inspect(dir,id,'IN_FLIGHT')
      assert.throws(()=>claim(db,'C',0),/RECOVERY_REQUIRED/)
      assert.doesNotThrow(()=>recover(db))
      for (const id of ['A','B']) inspect(dir,id,'UNKNOWN')
      assert.ok(claim(db,'C',0))
      assert.ok(dispatch(db,dir,'C',1,true))
      db.close()
      assert.deepEqual(['A','B','C'].map(id=>hits(dir,id)),[0,0,1])
    }
  })

  function pendingCount(db) {
    return withHost(db,h=>h.prepare('SELECT count(*) AS n FROM pending_receipts').get().n)
  }

  function transferred(dir,mode) {
    const db = start(dir)
    seed(db,'r','a',[['A','one']])
    assert.ok(claim(db,'A',0))
    assert.ok(stop(db,'A',1))
    seed(db,'next','b',[['B','one',mode,VIDEO,'A',2],['C','two']])
    return db
  }

  for (const mode of ['QUEUED','HANDOFF']) {
    test('late receipt survives failed recording before '+mode,t=>{
      for (const fault of ['normal','busy','full','rollback','omitted']) {
        const dir = fixture(t)
        const db = transferred(dir,mode)
        const writer = new DatabaseSync(join(dir,'local.db'))
        if (fault==='busy') writer.exec('BEGIN IMMEDIATE')
        if (fault==='full') limitPages(db,'INSERT ON observations')
        if (fault==='rollback') db.exec(`CREATE TEMP TRIGGER abort_update BEFORE UPDATE OF disputed ON targets
          BEGIN SELECT RAISE(ROLLBACK,'ABORT_DISPUTE'); END`)
        if (fault==='omitted') db.exec(`CREATE TEMP TRIGGER omit_owner BEFORE UPDATE OF disputed ON targets
          WHEN OLD.id='B' BEGIN SELECT RAISE(IGNORE); END`)
        const accept = ()=>observe(db,'A',proof('A','one'))
        try {
          if (fault==='normal') assert.equal(accept(),false)
          else assert.throws(accept,({busy:{errcode:5},full:{errcode:13},
            rollback:/ABORT_DISPUTE/,omitted:/INCOMPLETE_DISPUTE/})[fault])
        } finally {
          writer.close()
        }
        assert.equal(pendingCount(db),Number(fault!=='normal'),fault)
        assert.equal(db.prepare('SELECT count(*) AS n FROM observations').get().n,Number(fault==='normal'))
        db.close()
        const next = start(dir)
        assert.equal(pendingCount(next),0)
        assert.equal(next.prepare('SELECT count(*) AS n FROM observations').get().n,1)
        const owners = next.prepare('SELECT id FROM targets WHERE disputed=1 ORDER BY id').all()
        assert.deepEqual(owners.map(o=>o.id),['A','B'],fault)
        const v = next.prepare("SELECT version FROM targets WHERE id='B'").get().version
        if (mode==='HANDOFF') assert.equal(beginHandoff(next,'B',v),false)
        else assert.equal(claim(next,'B',v),false)
        assert.ok(claim(next,'C',0))
        assert.ok(dispatch(next,dir,'C',1,true))
        next.close()
        assert.deepEqual([hits(dir,'B'),hits(dir,'C')],[0,1])
        assert.deepEqual(disclosures(dir,'B'),[])
      }
    })

    test('pending evidence vetoes last delivery '+mode,t=>{
      const dir = fixture(t)
      const db = transferred(dir,mode)
      const gap = ()=>stageReceipt(dir,{id:'A',...proof('A','one')})
      if (mode==='QUEUED') {
        assert.ok(claim(db,'B',0))
        assert.equal(dispatch(db,dir,'B',1,true,gap),false)
      } else assert.equal(beginHandoff(db,'B',0,gap),false)
      assert.equal(pendingCount(db),1)
      assert.equal(hits(dir,'B'),0)
      assert.deepEqual(disclosures(dir,'B'),[])
      assert.ok(claim(db,'C',0))
      assert.ok(dispatch(db,dir,'C',1,true))
      recover(db)
      inspect(dir,'B',mode==='QUEUED'?'UNKNOWN':'HANDOFF')
      assert.equal(db.prepare("SELECT disputed FROM targets WHERE id='B'").get().disputed,1)
      assert.equal(pendingCount(db),0)
      db.close()
    })
  }

  for (const point of ['staged','recorded']) {
    test('receipt replay after process exit at '+point,async t=>{
      const dir = fixture(t)
      const db = start(dir)
      seed(db,'r','a',[['A','one']])
      db.close()
      await child(dir,'A',point)
      inspect(dir,'A',point==='staged'?'IN_FLIGHT':'PUBLISHED')
      const before = open(dir)
      assert.equal(pendingCount(before),1)
      assert.equal(hits(dir,'A'),1)
      revoke(dir,'r','one')
      before.close()
      await child(dir,'A','boot')
      await child(dir,'A')
      inspect(dir,'A','PUBLISHED')
      const next = open(dir)
      assert.equal(pendingCount(next),0)
      assert.equal(next.prepare('SELECT count(*) AS n FROM observations').get().n,1)
      assert.equal(next.prepare('SELECT version FROM targets').get().version,point==='staged'?3:2)
      assert.equal(next.prepare('SELECT disputed FROM targets').get().disputed,0)
      next.close()
      assert.equal(hits(dir,'A'),1)
    })
  }

  test('handoff reserves the last history dispute',t=>{
    const dir = fixture(t)
    const db = transferred(dir,'HANDOFF')
    const max = Number.MAX_SAFE_INTEGER
    const set = db.prepare("UPDATE targets SET version=? WHERE id='B'")
    set.run(max-2)
    assert.equal(beginHandoff(db,'B',max-2),false)
    set.run(max-3)
    assert.ok(beginHandoff(db,'B',max-3))
    assert.ok(stop(db,'B',max-2))
    assert.equal(observe(db,'A',proof('A','one')),false)
    assert.equal(observe(db,'A',proof('A','one')),false)
    const b = db.prepare("SELECT version,disputed,stopped FROM targets WHERE id='B'").get()
    assert.deepEqual([b.version,b.disputed,b.stopped],[max,1,1])
    assert.equal(pendingCount(db),0)
    assert.deepEqual(disclosures(dir,'B'),['manual-B'])
    db.close()
  })

  test('staging failure keeps an exact outstanding input across worker restart',async t=>{
    const dir = fixture(t)
    const db = transferred(dir,'QUEUED')
    const row = {id:'A',...proof('A','one')}
    assert.throws(()=>stageReceipt(dir,row,h=>limitPages(h,'INSERT ON pending_receipts')),{errcode:13})
    assert.equal(pendingCount(db),0)
    assert.equal(liveEpoch(dir),null)
    recover(db)
    assert.equal(claim(db,'B',0),false)
    db.close()
    await child(dir,'B')
    assert.equal(hits(dir,'B'),0)
    stageReceipt(dir,{...row,work:'other'})
    assert.equal(liveEpoch(dir),null)
    stageReceipt(dir,row)
    assert.ok(liveEpoch(dir))
    const next = start(dir)
    assert.equal(pendingCount(next),0)
    assert.equal(next.prepare('SELECT count(*) AS n FROM observations').get().n,2)
    assert.equal(next.prepare("SELECT disputed FROM targets WHERE id='B'").get().disputed,1)
    next.close()
  })

  test('acknowledge only the recorded event after committing its proof',t=>{
    const dir = fixture(t)
    const db = start(dir)
    seed(db,'r','a',[['A','one']])
    assert.ok(claim(db,'A',0))
    assert.ok(dispatch(db,dir,'A',1,true))
    const first = {id:'A',...proof('A','one')}
    const second = {...first,work:'different'}
    stageReceipt(dir,first)
    stageReceipt(dir,second)
    stageReceipt(dir,first)
    assert.equal(pendingCount(db),2)
    withHost(db,h=>h.exec(`CREATE TRIGGER ignore_ack BEFORE DELETE ON pending_receipts
      BEGIN SELECT RAISE(IGNORE); END`))
    assert.throws(()=>consumeReceipt(db,first),/RECEIPT_NOT_ACKNOWLEDGED/)
    inspect(dir,'A','PUBLISHED')
    assert.equal(pendingCount(db),2)
    withHost(db,h=>h.exec('DROP TRIGGER ignore_ack'))
    assert.equal(consumeReceipt(db,first),false)
    assert.equal(pendingCount(db),1)
    recover(db)
    assert.equal(pendingCount(db),0)
    assert.equal(db.prepare('SELECT count(*) AS n FROM observations').get().n,2)
    assert.equal(db.prepare('SELECT disputed FROM targets').get().disputed,1)
    assert.equal(db.prepare('SELECT count(*) AS n FROM proofs').get().n,1)
    assert.equal(hits(dir,'A'),1)
    db.close()
  })

  test('no acknowledgement for partial proof or incomplete publication',t=>{
    for (const table of ['observations','proofs','targets']) {
      const dir = fixture(t)
      const db = start(dir)
      seed(db,'r','a',[['A','one']])
      assert.ok(claim(db,'A',0))
      assert.ok(dispatch(db,dir,'A',1,true))
      const change = table==='targets'?'UPDATE':'INSERT'
      db.exec(`CREATE TEMP TRIGGER skip BEFORE ${change} ON ${table} BEGIN SELECT RAISE(IGNORE); END`)
      assert.throws(()=>observe(db,'A',proof('A','one')),/MISSING_OBSERVATION|INCOMPLETE_RECEIPT/)
      db.exec('DROP TRIGGER skip')
      assert.equal(db.prepare('SELECT count(*) AS n FROM observations').get().n,0)
      inspect(dir,'A','IN_FLIGHT')
      assert.equal(pendingCount(db),1)
      recover(db)
      assert.equal(pendingCount(db),0)
      inspect(dir,'A','PUBLISHED')
      assert.equal(hits(dir,'A'),1)
      db.close()
    }
  })

  test('unmatched queued evidence stays scoped until repaired',t=>{
    const dir = fixture(t)
    const db = transferred(dir,'QUEUED')
    const row = {id:'A',...proof('A','one')}
    stageReceipt(dir,row)
    db.exec("UPDATE commands SET payload=payload||' ' WHERE id='r'")
    recover(db)
    assert.equal(pendingCount(db),1)
    assert.equal(claim(db,'B',0),false)
    assert.throws(()=>seed(db,'other','other-a',[['D','one','QUEUED',sha256('other')]]),/PENDING_EVIDENCE/)
    assert.ok(claim(db,'C',0))
    assert.ok(dispatch(db,dir,'C',1,true))
    db.exec("UPDATE commands SET payload=rtrim(payload) WHERE id='r'")
    recover(db)
    assert.equal(pendingCount(db),0)
    assert.equal(db.prepare("SELECT disputed FROM targets WHERE id='B'").get().disputed,1)
    assert.deepEqual([hits(dir,'B'),hits(dir,'C')],[0,1])
    db.close()
  })

  for (const mode of ['QUEUED','HANDOFF']) {
    test('ingress retains uncorrelated facts for '+mode,t=>{
      for (const fault of ['action','command']) {
        const dir = fixture(t)
        const db = transferred(dir,mode)
        const action = fault==='action'
        db.exec(action ? "UPDATE actions SET op='hidden' WHERE id='A'"
          : "UPDATE commands SET payload=payload||' ' WHERE id='r'")
        assert.equal(observe(db,'A',proof('A','one')),false)
        assert.equal(pendingCount(db),1)
        assert.equal(sourceRows(dir).length,0)
        db.close()
        const next = start(dir)
        const tryNext = ()=>{
          const version = next.prepare("SELECT version FROM targets WHERE id='B'").get().version
          return mode==='HANDOFF' ? beginHandoff(next,'B',version)
            : claim(next,'B',version) && dispatch(next,dir,'B',version+1,true)
        }
        assert.equal(tryNext(),false)
        assert.equal(pendingCount(next),1)
        assert.ok(claim(next,'C',0))
        assert.ok(dispatch(next,dir,'C',1,true))
        next.exec(action ? "UPDATE actions SET op='op-A' WHERE id='A'"
          : "UPDATE commands SET payload=rtrim(payload) WHERE id='r'")
        recover(next)
        assert.equal(pendingCount(next),0)
        assert.deepEqual(next.prepare('SELECT id FROM targets WHERE disputed=1 ORDER BY id').all()
          .map(r=>r.id),['A','B'])
        assert.equal(tryNext(),false)
        next.close()
        assert.deepEqual([hits(dir,'B'),hits(dir,'C')],[0,1])
        assert.deepEqual(disclosures(dir,'B'),[])
      }
    })

    test('source custody across host loss for '+mode,t=>{
      const dir = fixture(t)
      const db = start(dir)
      seed(db,'r','a',[['A','one']])
      assert.ok(claim(db,'A',0))
      assert.ok(stop(db,'A',1))
      const row = {id:'A',...proof('A','one')}
      assert.throws(()=>stageReceipt(dir,row,h=>limitPages(h,'INSERT ON pending_receipts')),{errcode:13})
      assert.equal(pendingCount(db),0)
      db.close()
      hosts.set(dir,{epoch:randomUUID(),pending:new Set()})
      const next = start(dir)
      const batch = [['B','one',mode,VIDEO,'A',2]]
      assert.throws(()=>approve(next,'next','b',batch),/HOST_UNAVAILABLE/)
      assert.equal(sourceRows(dir).length,1)
      syncSource(dir)
      assert.equal(sourceRows(dir).length,0)
      assert.equal(pendingCount(next),1)
      approve(next,'next','b',batch)
      assert.throws(()=>register(next,'next','b',batch),/PENDING_EVIDENCE/)
      recover(next)
      assert.equal(pendingCount(next),0)
      const prior = next.prepare("SELECT version,disputed FROM targets WHERE id='A'").get()
      assert.equal(prior.disputed,1)
      assert.throws(()=>seed(next,'new','c',[['B','one',mode,VIDEO,'A',prior.version]]),/TRANSFER_BLOCKED/)
      next.close()
      assert.equal(hits(dir,'B'),0)
      assert.deepEqual(disclosures(dir,'B'),[])
    })
  }

  test('producer replay after exit before host notification',async t=>{
    const dir = fixture(t)
    const db = start(dir)
    seed(db,'r','a',[['A','one']])
    db.close()
    await child(dir,'A','retained')
    const next = start(dir)
    inspect(dir,'A','UNKNOWN')
    assert.equal(pendingCount(next),0)
    assert.equal(sourceRows(dir).length,1)
    const batch = [['B','one','HANDOFF',sha256('new')]]
    approve(next,'new','b',batch)
    assert.throws(()=>register(next,'new','b',batch),/PENDING_EVIDENCE/)
    syncSource(dir)
    recover(next)
    inspect(dir,'A','PUBLISHED')
    assert.equal(register(next,'new','b',batch),'created')
    assert.equal(hits(dir,'A'),1)
    next.close()
  })

  test('source integrity and acknowledgement survive repeated reconciliation',t=>{
    const dir = fixture(t)
    const db = start(dir)
    seed(db,'r','a',[['A','one']])
    assert.ok(claim(db,'A',0))
    assert.ok(dispatch(db,dir,'A',1,true))
    const row = retainSource(dir,{id:'A',...proof('A','one')})
    withProducer(dir,p=>p.exec("UPDATE outbox SET subject='two'"))
    assert.throws(()=>syncSource(dir),/RECEIPT_INTEGRITY/)
    assert.equal(liveEpoch(dir),null)
    assert.equal(pendingCount(db),0)
    withProducer(dir,p=>p.exec(`UPDATE outbox SET subject='one';
      CREATE TRIGGER skip BEFORE DELETE ON outbox BEGIN SELECT RAISE(IGNORE); END`))
    assert.throws(()=>syncSource(dir),/SOURCE_NOT_ACKNOWLEDGED/)
    assert.equal(sourceRows(dir)[0].digest,row.digest)
    assert.equal(pendingCount(db),1)
    hosts.set(dir,{epoch:randomUUID(),pending:new Set()})
    withProducer(dir,p=>p.exec('DROP TRIGGER skip'))
    syncSource(dir)
    syncSource(dir)
    assert.ok(liveEpoch(dir))
    assert.equal(sourceRows(dir).length,0)
    assert.equal(pendingCount(db),1)
    recover(db)
    assert.equal(db.prepare('SELECT count(*) AS n FROM observations').get().n,1)
    inspect(dir,'A','PUBLISHED')
    assert.equal(hits(dir,'A'),1)
    db.close()
  })

  test('unavailable producer cannot signal an empty journal',t=>{
    const dir = fixture(t)
    withProducer(dir,p=>p.exec('ALTER TABLE outbox RENAME TO offline'))
    assert.throws(()=>syncSource(dir))
    assert.equal(liveEpoch(dir),null)
    withProducer(dir,p=>p.exec('ALTER TABLE offline RENAME TO outbox'))
    syncSource(dir)
    assert.ok(liveEpoch(dir))
  })

  test('exact durable event required before recording a proof',t=>{
    const dir = fixture(t)
    const db = start(dir)
    seed(db,'r','a',[['A','one']])
    assert.ok(claim(db,'A',0))
    assert.ok(dispatch(db,dir,'A',1,true))
    const row = {id:'A',...proof('A','one')}
    for (const diff of [{source:'user'},{status:'REVIEWING'},{op:'op-B'},{subject:' one'},{work:''},{digest:'wrong'}]) {
      assert.throws(()=>stageReceipt(dir,{...row,...diff}),/INVALID_RECEIPT/)
    }
    assert.equal(observe(db,'A',{...row,id:'B'}),false)
    assert.equal(observe(db,undefined,row),false)
    assert.equal(sourceRows(dir).length,0)
    assert.equal(pendingCount(db),0)
    assert.throws(()=>acceptRetained(dir,envelope(row)),/RECEIPT_INTEGRITY/)
    assert.ok(liveEpoch(dir))
    assert.throws(()=>consumeReceipt(db,row),/RECEIPT_NOT_STAGED/)
    stageReceipt(dir,row)
    assert.throws(()=>consumeReceipt(db,{...row,work:'other'}),/RECEIPT_NOT_STAGED/)
    assert.equal(db.prepare('SELECT count(*) AS n FROM observations').get().n,0)
    assert.equal(db.prepare('SELECT count(*) AS n FROM proofs').get().n,0)
    inspect(dir,'A','IN_FLIGHT')
    assert.ok(consumeReceipt(db,row))
    assert.equal(pendingCount(db),0)
    db.close()
  })

  test('damaged inbox cannot publish or narrow the account hold',t=>{
    for (const field of ['source','status','work','digest','subject','platform','id','op']) {
      const dir = fixture(t)
      const db = start(dir)
      seed(db,'r','a',[['A','one'],['C','two']])
      assert.ok(claim(db,'A',0))
      assert.ok(dispatch(db,dir,'A',1,true))
      const row = envelope(proof('A','one'),'A')
      stageReceipt(dir,row)
      const set = value=>withHost(db,h=>h.prepare('UPDATE pending_receipts SET '+field+'=?').run(value))
      set('changed')
      assert.throws(()=>claim(db,'C',0),/RECEIPT_INTEGRITY/)
      assert.throws(()=>recover(db),/RECEIPT_INTEGRITY/)
      assert.throws(()=>claim(db,'C',0),/RECOVERY_REQUIRED/)
      assert.equal(pendingCount(db),1)
      assert.equal(db.prepare('SELECT count(*) AS n FROM observations').get().n,0)
      assert.equal(db.prepare('SELECT count(*) AS n FROM proofs').get().n,0)
      set(row[field])
      recover(db)
      assert.equal(pendingCount(db),0)
      inspect(dir,'A','PUBLISHED')
      assert.equal(hits(dir,'A'),1)
      db.close()
    }
  })

  for (const mode of ['QUEUED','HANDOFF']) {
    test('sender holds failed first write for '+mode,t=>{
      for (const fault of ['busy','omit','rollback']) {
        const dir = fixture(t)
        const db = transferred(dir,mode)
        const input = proof('A','one')
        withProducer(dir,p=>{
          if (fault==='busy') p.exec('BEGIN IMMEDIATE')
          else p.exec(`CREATE TRIGGER fail BEFORE INSERT ON outbox BEGIN SELECT RAISE(`+
            (fault==='omit'?'IGNORE':"ROLLBACK,'ROLLBACK_OFFER'")+'); END')
          assert.throws(()=>observe(db,'A',input),({busy:{errcode:5},
            omit:/RECEIPT_INTEGRITY/,rollback:/ROLLBACK_OFFER/})[fault])
          assert.equal(liveEpoch(dir),null)
          assert.equal(pendingCount(db),0)
          if (fault==='busy') p.exec('ROLLBACK')
          else p.exec('DROP TRIGGER fail')
        })
        input.work = 'changed'
        recover(db)
        assert.equal(mode==='HANDOFF'?beginHandoff(db,'B',0):claim(db,'B',0),false)
        assert.equal(sourceRows(dir).length,0)
        stageReceipt(dir,{id:'A',...proof('A','one'),work:'different'})
        assert.equal(liveEpoch(dir),null)
        db.close()
        hosts.set(dir,{epoch:randomUUID(),pending:new Set()})
        syncSource(dir)
        const next = start(dir)
        assert.deepEqual(next.prepare('SELECT work FROM observations ORDER BY work').all()
          .map(o=>o.work),['different','work-A'])
        assert.equal(next.prepare("SELECT disputed FROM targets WHERE id='B'").get().disputed,1)
        assert.ok(liveEpoch(dir))
        assert.equal(hits(dir,'B'),0)
        assert.deepEqual(disclosures(dir,'B'),[])
        next.close()
      }
    })

    test('ownership history survives a missing or stale guard for '+mode,t=>{
      for (const damage of ['missing','stale']) {
        const dir = fixture(t)
        const db = start(dir)
        seed(db,'old','a',[['A','one']])
        assert.ok(stop(db,'A',0))
        seed(db,'now','b',[['B','one','QUEUED',VIDEO,'A',1]])
        assert.ok(claim(db,'B',0))
        assert.ok(dispatch(db,dir,'B',1,true))
        assert.ok(observe(db,'B',proof('B','one')))
        const missing = damage==='missing'
        db.exec(missing?'DELETE FROM guards':"UPDATE guards SET owner='A'")
        assert.equal(db.prepare('PRAGMA foreign_key_check').all().length,0)
        db.close()
        const next = start(dir)
        const target = ['C','one',mode,VIDEO,...(missing?[]:['A',1])]
        assert.throws(()=>seed(next,'new','c',[target]),missing?/REGISTRATION_CONFLICT/:/TRANSFER_BLOCKED/)
        assert.equal(next.prepare("SELECT 1 FROM commands WHERE id='new'").get(),undefined)
        assert.equal(mode==='HANDOFF'?beginHandoff(next,'C',0):claim(next,'C',0),false)
        seed(next,'other','d',[['D','two']])
        assert.ok(claim(next,'D',0))
        assert.ok(dispatch(next,dir,'D',1,true))
        assert.deepEqual(['B','C','D'].map(id=>hits(dir,id)),[1,0,1])
        assert.deepEqual(disclosures(dir,'C'),[])
        next.close()
      }
    })

    test('verified host stop and early withdrawal for '+mode,t=>{
      const dir = fixture(t)
      const db = start(dir)
      const batch = [['A','one',mode],['B','two']]
      approve(db,'r','a',batch)
      assert.throws(()=>revoke(dir,'r','one',h=>h.exec(`CREATE TEMP TRIGGER skip BEFORE INSERT ON revoked
        BEGIN SELECT RAISE(IGNORE); END`)),/INCOMPLETE_REVOCATION/)
      assert.equal(liveEpoch(dir),null)
      revoke(dir,'r','two')
      assert.throws(()=>register(db,'r','a',batch),/HOST_UNAVAILABLE/)
      revoke(dir,'r','one')
      revoke(dir,'r','one')
      assert.ok(liveEpoch(dir))
      db.exec(`CREATE TEMP TRIGGER skip BEFORE INSERT ON commands BEGIN SELECT RAISE(IGNORE); END`)
      assert.throws(()=>withdraw(db,'r','a',batch,'one'),/INCOMPLETE_COMMAND/)
      db.close()
      const next = start(dir)
      assert.throws(()=>register(next,'r','a',batch),/REVOKED/)
      assert.equal(withdraw(next,'r','a',batch,'one'),'WITHDRAWN')
      assert.equal(register(next,'r','a',batch),'WITHDRAWN')
      assert.equal(next.prepare('SELECT count(*) AS n FROM targets').get().n,0)
      next.close()
    })

    test('verified whole registration for '+mode,t=>{
      for (const change of [
        "BEFORE INSERT ON guards WHEN NEW.owner='D' BEGIN SELECT RAISE(IGNORE); END",
        "AFTER INSERT ON guards WHEN NEW.owner='D' BEGIN DELETE FROM guards WHERE owner='B'; END",
        "AFTER INSERT ON guards WHEN NEW.owner='D' BEGIN UPDATE commands SET withdrawn=1 WHERE id='new'; END",
        "AFTER INSERT ON guards WHEN NEW.owner='D' BEGIN UPDATE targets SET stopped=1 WHERE id='B'; END",
      ]) {
        const dir = fixture(t)
        const db = start(dir)
        seed(db,'old','a',[['A','one']])
        assert.ok(stop(db,'A',0))
        const batch = [['B','one',mode,VIDEO,'A',1],['D','two']]
        approve(db,'new','b',batch)
        db.exec('CREATE TEMP TRIGGER inject '+change)
        assert.throws(()=>register(db,'new','b',batch),/INCOMPLETE_BATCH|INCOMPLETE_COMMAND/)
        assert.equal(db.prepare('SELECT owner FROM guards').get().owner,'A')
        for (const table of ['commands','targets','guards'])
          assert.equal(db.prepare('SELECT count(*) AS n FROM '+table).get().n,1)
        db.exec('DROP TRIGGER inject')
        assert.equal(register(db,'new','b',batch),'created')
        assert.equal(register(db,'new','b',batch),'replayed')
        assert.ok(mode==='HANDOFF'?beginHandoff(db,'B',0):claim(db,'B',0)&&dispatch(db,dir,'B',1,true))
        db.close()
      }
    })
  }

  test('sender outlives a worker failing its first journal write',async t=>{
    const dir = fixture(t)
    const db = start(dir)
    seed(db,'old','a',[['A','one']])
    db.close()
    const writer = new DatabaseSync(join(dir,'producer.db'))
    try {
      writer.exec('BEGIN IMMEDIATE')
      await assert.rejects(child(dir,'A'),{errcode:5})
    } finally { writer.close() }
    assert.equal(liveEpoch(dir),null)
    assert.equal(sourceRows(dir).length,0)
    hosts.set(dir,{epoch:randomUUID(),pending:new Set()})
    const sender = offers.get(dir)
    offers.delete(dir)
    assert.throws(()=>syncSource(dir),/SOURCE_UNAVAILABLE/)
    assert.equal(liveEpoch(dir),null)
    offers.set(dir,sender)
    syncSource(dir)
    await child(dir,'A')
    inspect(dir,'A','PUBLISHED')
    assert.equal(hits(dir,'A'),1)
  })

  test('verified claim and stop reject incomplete writes',t=>{
    for (const table of ['actions','live']) {
      const dir = fixture(t)
      const db = start(dir)
      seed(db,'r','a',[['A','one']])
      db.exec('CREATE TEMP TRIGGER skip BEFORE INSERT ON '+table+' BEGIN SELECT RAISE(IGNORE); END')
      assert.throws(()=>claim(db,'A',0),/INCOMPLETE_CLAIM/)
      inspect(dir,'A','QUEUED')
      db.exec(`DROP TRIGGER skip; CREATE TEMP TRIGGER undo AFTER UPDATE OF stopped ON targets
        BEGIN UPDATE targets SET stopped=0 WHERE id=NEW.id; END`)
      assert.throws(()=>stop(db,'A',0),/INCOMPLETE_STOP/)
      inspect(dir,'A','QUEUED')
      db.exec('DROP TRIGGER undo')
      assert.ok(stop(db,'A',0))
      db.close()
    }
  })

  test('verified proof must retain platform and subject through commit',t=>{
    for (const column of ['platform','subject']) {
      const dir = fixture(t)
      const db = start(dir)
      seed(db,'r','a',[['A','one']])
      assert.ok(claim(db,'A',0))
      assert.ok(dispatch(db,dir,'A',1,true))
      db.exec('CREATE TEMP TRIGGER drift AFTER INSERT ON proofs BEGIN UPDATE proofs SET '+column+"='other'; END")
      assert.throws(()=>observe(db,'A',proof('A','one')),/INCOMPLETE_RECEIPT/)
      assert.equal(pendingCount(db),1)
      inspect(dir,'A','IN_FLIGHT')
      db.exec('DROP TRIGGER drift')
      recover(db)
      inspect(dir,'A','PUBLISHED')
      assert.equal(pendingCount(db),0)
      assert.equal(hits(dir,'A'),1)
      db.close()
    }
  })

  // Recreate an older queue row without rewinding the append-only facts.
  function rewindQueue(db,id,mode) {
    db.prepare(`UPDATE targets SET state=?,version=0,stopped=0,disputed=0,handoff=NULL
      WHERE id=?`).run(mode==='QUEUED'?'QUEUED':'HANDOFF_PENDING',id)
    assert.equal(db.prepare('PRAGMA foreign_key_check').all().length,0)
  }

  function tryDelivery(db,id,mode,v) {
    return mode==='HANDOFF' ? beginHandoff(db,id,v)
      : claim(db,id,v) && dispatch(db,dirname(db.location()),id,v+1,true)
  }

  for (const mode of ['QUEUED','HANDOFF']) {
    test('stale queue cannot undo a confirmed stop for '+mode,t=>{
      const dir = fixture(t)
      const db = start(dir)
      const batch = [['A','one',mode],['B','two']]
      seed(db,'r','a',batch)
      assert.equal(withdraw(db,'r','a',batch,'one'),'CANCELLED')
      rewindQueue(db,'A',mode)
      db.close()
      const next = start(dir)
      assert.equal(tryDelivery(next,'A',mode,0),false)
      assert.equal(next.prepare("SELECT count(*) AS n FROM actions WHERE id='A'").get().n,0)
      assert.equal(decision(next,'A','HANDOFF'),undefined)
      assert.equal(stop(next,'A',0),false)
      assert.throws(()=>withdraw(next,'r','a',batch,'one'),/VERSION_CONFLICT/)
      assert.deepEqual({...decision(next,'A','STOP')},{version:1,value:'CANCELLED'})
      assert.ok(tryDelivery(next,'B','QUEUED',0))
      assert.deepEqual([hits(dir,'A'),hits(dir,'B')],[0,1])
      assert.deepEqual(disclosures(dir,'A'),[])
      next.close()
    })

    test('superseded target cannot use an older queue and guard for '+mode,t=>{
      const dir = fixture(t)
      const db = start(dir)
      seed(db,'r','a',[['A','one',mode]])
      assert.ok(stop(db,'A',0))
      seed(db,'s','b',[['B','one','QUEUED',VIDEO,'A',1]])
      assert.ok(tryDelivery(db,'B','QUEUED',0))
      assert.ok(observe(db,'B',proof('B','one')))
      db.exec("UPDATE guards SET owner='A'")
      rewindQueue(db,'A',mode)
      db.close()
      const next = start(dir)
      assert.equal(tryDelivery(next,'A',mode,0),false)
      assert.equal(observe(next,'B',proof('B','one')),false)
      assert.deepEqual([hits(dir,'A'),hits(dir,'B')],[0,1])
      assert.deepEqual(disclosures(dir,'A'),[])
      next.close()
      inspect(dir,'B','PUBLISHED')
    })

    test('historical evidence vetoes a cleared dispute for '+mode,t=>{
      for (const point of ['ready','granted','transfer']) {
        const dir = fixture(t)
        const db = transferred(dir,mode)
        const late = ()=>{
          assert.equal(observe(db,'A',proof('A','one')),false)
          assert.equal(pendingCount(db),0)
          db.exec("UPDATE targets SET disputed=0,version=version-1 WHERE id='B'")
        }
        if (point==='granted') {
          if (mode==='HANDOFF') assert.equal(beginHandoff(db,'B',0,late),false)
          else {
            assert.ok(claim(db,'B',0))
            assert.equal(dispatch(db,dir,'B',1,true,late),false)
          }
        } else {
          late()
          recover(db)
          if (point==='ready') assert.equal(tryDelivery(db,'B',mode,0),false)
          else {
            assert.ok(stop(db,'B',0))
            assert.throws(()=>seed(db,'new','c',[['D','one',mode,VIDEO,'B',1]]),/TRANSFER_BLOCKED/)
          }
        }
        assert.equal(db.prepare('SELECT count(*) AS n FROM observations').get().n,1)
        assert.ok(tryDelivery(db,'C','QUEUED',0))
        assert.deepEqual([hits(dir,'B'),hits(dir,'C')],[0,1])
        assert.deepEqual(disclosures(dir,'B'),[])
        db.close()
      }
    })
  }

  test('handoff fact survives lost projection before and after disclosure',t=>{
    for (const delivered of [false,true]) {
      const dir = fixture(t)
      const db = start(dir)
      seed(db,'r','a',[['A','one','HANDOFF']])
      assert.equal(beginHandoff(db,'A',0,()=>{ if (!delivered) setTime(db,20) }),delivered)
      rewindQueue(db,'A','HANDOFF')
      db.close()
      const next = start(dir)
      // A new approval is possible even when the earlier one expired.
      if (delivered) assert.equal(beginHandoff(next,'A',0),false)
      assert.equal(stop(next,'A',0),false)
      assert.deepEqual({...decision(next,'A','HANDOFF')},{version:1,value:'manual-A'})
      next.exec("UPDATE targets SET state='CANCELLED',version=1,stopped=1 WHERE id='A'")
      assert.throws(()=>withdraw(next,'r','a',[['A','one','HANDOFF']],'one'),/INCONSISTENT_STOP/)
      const batch = [['B','one','QUEUED',VIDEO,'A',1]]
      approve(next,'new','b',batch)
      withHost(next,h=>h.exec("UPDATE approvals SET expires=30 WHERE cmd='new'"))
      assert.throws(()=>register(next,'new','b',batch),/TRANSFER_BLOCKED/)
      assert.equal(hits(dir,'B'),0)
      assert.deepEqual(disclosures(dir,'A'),delivered?['manual-A']:[])
      next.close()
    }
  })

  test('a projected cancellation alone cannot transfer an unissued stop',t=>{
    const dir = fixture(t)
    const db = start(dir)
    seed(db,'old','a',[['A','one']])
    db.exec("UPDATE targets SET state='CANCELLED',stopped=1,version=1")
    assert.throws(()=>seed(db,'new','b',[['B','one','QUEUED',VIDEO,'A',1]]),/TRANSFER_BLOCKED/)
    assert.equal(db.prepare('SELECT owner FROM guards').get().owner,'A')
    db.close()
  })

  test('independent queue restrictions still veto without historical evidence',t=>{
    const dir = fixture(t)
    const db = start(dir)
    seed(db,'r','a',[['A','one'],['B','two'],['C','three','HANDOFF'],['D','four'],['F','five']])
    assert.ok(stop(db,'A',0))
    db.exec(`UPDATE targets SET disputed=1 WHERE id IN ('A','B');
      UPDATE targets SET state='HANDOFF',handoff='manual-C' WHERE id='C';
      UPDATE targets SET state='UNKNOWN' WHERE id='F';
      UPDATE targets SET stopped=1 WHERE id='D'`)
    assert.throws(()=>seed(db,'other','b',[['E','one','QUEUED',VIDEO,'A',1]]),/TRANSFER_BLOCKED/)
    assert.equal(claim(db,'B',0),false)
    assert.equal(beginHandoff(db,'C',0),false)
    assert.equal(stop(db,'D',0),false)
    assert.equal(claim(db,'F',0),false)
    db.close()
  })

  test('decision write must commit with its matching projection',t=>{
    for (const kind of ['STOP','HANDOFF']) for (const fault of ['skip','shift','full']) {
      const dir = fixture(t)
      const db = start(dir)
      seed(db,'r','a',[['A','one','HANDOFF']])
      if (fault==='full') limitPages(db,'INSERT ON decisions')
      else db.exec(fault==='skip'?
        'CREATE TEMP TRIGGER skip BEFORE INSERT ON decisions BEGIN SELECT RAISE(IGNORE); END':
        "CREATE TEMP TRIGGER shift AFTER INSERT ON decisions BEGIN UPDATE decisions SET value='other'; END")
      const act = conn=>kind==='STOP'?stop(conn,'A',0):beginHandoff(conn,'A',0)
      assert.throws(()=>act(db),fault==='full'?{errcode:13}:/INCOMPLETE_DECISION/)
      assert.equal(decision(db,'A',kind),undefined)
      db.close()
      inspect(dir,'A','HANDOFF_PENDING')
      assert.deepEqual(disclosures(dir,'A'),[])
      const next = start(dir)
      assert.ok(act(next))
      assert.equal(decision(next,'A',kind).version,1)
      assert.deepEqual(disclosures(dir,'A'),kind==='STOP'?[]:['manual-A'])
      next.close()
    }
  })

  test('final delivery requires the same handoff fact after its commit',t=>{
    const dir = fixture(t)
    const db = start(dir)
    seed(db,'r','a',[['A','one','HANDOFF']])
    assert.equal(beginHandoff(db,'A',0,()=>db.exec("UPDATE decisions SET value='other'")),false)
    assert.deepEqual(disclosures(dir,'A'),[])
    assert.equal(stop(db,'A',1),false)
    db.close()
  })

  test('stop and receipt failures keep separate holds through recovery',t=>{
    for (const first of ['receipt','revoke']) for (const mode of ['QUEUED','HANDOFF']) {
      const dir = fixture(t)
      const db = transferred(dir,mode)
      const row = {id:'A',...proof('A','one')}
      withProducer(dir,p=>p.exec(`CREATE TRIGGER skip BEFORE DELETE ON outbox
        BEGIN SELECT RAISE(IGNORE); END`))
      assert.throws(()=>stageReceipt(dir,row),/SOURCE_NOT_ACKNOWLEDGED/)
      assert.throws(()=>revoke(dir,'next','one',h=>limitPages(h,'INSERT ON revoked')),{errcode:13})
      db.close()
      withProducer(dir,p=>p.exec('DROP TRIGGER skip'))
      const retry = ()=>revoke(dir,'next','one')
      if (first==='receipt') syncSource(dir)
      else retry()
      assert.equal(liveEpoch(dir),null)
      const next = start(dir)
      assert.equal(tryDelivery(next,'C','QUEUED',0),false)
      if (first==='receipt') retry()
      else syncSource(dir)
      recover(next)
      assert.ok(liveEpoch(dir))
      assert.equal(withHost(next,h=>revoked(h,'next','one')),true)
      assert.equal(pendingCount(next),0)
      assert.equal(next.prepare('SELECT count(*) AS n FROM observations').get().n,1)
      assert.equal(next.prepare("SELECT disputed FROM targets WHERE id='B'").get().disputed,1)
      assert.equal(tryDelivery(next,'B',mode,1),false)
      assert.ok(tryDelivery(next,'C','QUEUED',0))
      assert.deepEqual([hits(dir,'B'),hits(dir,'C')],[0,1])
      assert.deepEqual(disclosures(dir,'B'),[])
      next.close()
    }
  })

  test('successor alone blocks an older owner even without its stop fact',t=>{
    const dir = fixture(t)
    const db = start(dir)
    seed(db,'r','a',[['A','one']])
    assert.ok(stop(db,'A',0))
    seed(db,'next','b',[['B','one','QUEUED',VIDEO,'A',1]])
    // Check the unique edge without an independent published observation.
    db.exec("UPDATE guards SET owner='A'")
    assert.throws(()=>seed(db,'third','c',[['C','one','QUEUED',VIDEO,'A',1]]),/TRANSFER_BLOCKED/)
    // Isolate the successor check from the independent STOP and receipt vetoes.
    db.exec("DELETE FROM decisions WHERE id='A'")
    rewindQueue(db,'A','QUEUED')
    assert.equal(claim(db,'A',0),false)
    assert.equal(claim(db,'B',0),false)
    db.exec("UPDATE guards SET owner='B'")
    assert.ok(tryDelivery(db,'B','QUEUED',0))
    db.close()
    assert.deepEqual([hits(dir,'A'),hits(dir,'B')],[0,1])
  })

  test('stop replay distinguishes later evidence from false cancellation',t=>{
    const dir = fixture(t)
    const db = start(dir)
    const batch = [['A','one','HANDOFF'],['B','two']]
    seed(db,'r','a',batch)
    const repeat = subject=>withdraw(db,'r','a',batch,subject)
    assert.ok(beginHandoff(db,'A',0))
    assert.equal(repeat('one'),'HANDOFF')
    db.exec("UPDATE targets SET state='CANCELLED',version=version+1 WHERE id='A'")
    assert.throws(()=>repeat('one'),/INCONSISTENT_STOP/)
    assert.ok(tryDelivery(db,'B','QUEUED',0))
    assert.equal(repeat('two'),'IN_FLIGHT')
    recover(db)
    assert.equal(repeat('two'),'UNKNOWN')
    db.exec("UPDATE targets SET state='PUBLISHED' WHERE id='B'")
    assert.throws(()=>repeat('two'),/UNVERIFIED_STOP_RESULT/)
    db.exec("UPDATE targets SET state='UNKNOWN' WHERE id='B'")
    assert.ok(observe(db,'B',proof('B','two')))
    assert.equal(repeat('two'),'PUBLISHED')
    assert.equal(hits(dir,'B'),1)
    assert.deepEqual(disclosures(dir,'A'),['manual-A'])
    db.close()
  })

  test('first stop cannot certify an unsupported or rewritten result',t=>{
    const dir = fixture(t)
    const db = start(dir)
    const batch = [['A','one'],['B','two']]
    seed(db,'r','a',batch)
    const cancel = ()=>withdraw(db,'r','a',batch,'one')
    db.exec("UPDATE targets SET state='PUBLISHED' WHERE id='A'")
    assert.throws(cancel,/UNVERIFIED_STOP_RESULT/)
    assert.equal(decision(db,'A','STOP'),undefined)
    db.exec("UPDATE targets SET state='HANDOFF' WHERE id='A'")
    assert.throws(cancel,/UNVERIFIED_HANDOFF/)
    rewindQueue(db,'A','QUEUED')
    db.exec(`CREATE TEMP TRIGGER rewrite AFTER UPDATE OF stopped ON targets
      BEGIN UPDATE targets SET state='UNKNOWN' WHERE id=NEW.id; END`)
    assert.throws(cancel,/INCOMPLETE_DECISION/)
    assert.equal(decision(db,'A','STOP'),undefined)
    inspect(dir,'A','QUEUED')
    db.exec('DROP TRIGGER rewrite')
    assert.equal(cancel(),'CANCELLED')
    assert.ok(tryDelivery(db,'B','QUEUED',0))
    db.exec("UPDATE targets SET state='CANCELLED' WHERE id='B'")
    assert.throws(()=>withdraw(db,'r','a',batch,'two'),/UNVERIFIED_CANCELLATION/)
    assert.equal(decision(db,'B','STOP'),undefined)
    assert.deepEqual([hits(dir,'A'),hits(dir,'B')],[0,1])
    db.close()
  })

  // An actual worker process is already alive before the host changes. A
  // barrier is outside the engine transaction and never counts as a check.
  for (const mode of ['auto','manual']) {
    for (const stage of mode==='auto'?['before','intent','after']:['before','after']) {
      test('live host '+mode+' '+stage, async t=>{
        for (const event of ['normal','committed','full','cold','gone']) {
          const dir = fixture(t)
          const db = start(dir)
          seed(db,'r','a',[['A','one',mode==='auto'?'QUEUED':'HANDOFF']])
          db.close()
          const trace = await child(dir,'A','pause-'+mode+'-'+stage,()=>{
            if (event==='committed') revoke(dir,'r','one')
            if (event==='full') assert.throws(()=>revoke(dir,'r','one',
              host=>limitPages(host,'INSERT ON revoked')),{errcode:13})
            if (event==='cold') {
              hosts.set(dir,{epoch:randomUUID(),pending:new Set()})
              syncSource(dir)
            }
            if (event==='gone') hosts.delete(dir)
          })
          const label = [mode,stage,event].join(' ')
          assert.equal(trace.filter(x=>x==='barrier').length,1,label)
          assert.equal(trace.at(-1),'check',label)
          const manual = mode==='manual'
          const granted = event==='normal' || stage==='after'
          const read = new DatabaseSync(join(dir,'local.db'),{readOnly:true})
          try {
            assert.equal(read.prepare(manual ? 'SELECT count(handoff) AS n FROM targets'
              : 'SELECT count(*) AS n FROM dispatches').get().n,Number(granted),label)
          } finally {
            read.close()
          }
          assert.equal(hits(dir,'A'),Number(!manual && event==='normal'),label)
          assert.deepEqual(disclosures(dir,'A'),manual && event==='normal'?['manual-A']:[],label)
          if (stage==='after' && event!=='normal') inspect(dir,'A',manual?'HANDOFF':'UNKNOWN')
        }
      })
    }
  }

  test('lost or mismatched host replies veto the final delivery', async t=>{
    for (const reply of ['disconnect','silent','stale','malformed']) {
      const dir = fixture(t)
      const db = start(dir)
      seed(db,'r','a',[['A','one']])
      db.close()
      const trace = await child(dir,'A','pause-auto-after',()=>{},reply)
      assert.deepEqual(trace,['check','check','barrier','check'],reply)
      assert.equal(hits(dir,'A'),0,reply)
      inspect(dir,'A','UNKNOWN')
      await child(dir,'A')
      assert.equal(hits(dir,'A'),0,reply)
    }
  })

  test('every mutation requires the controller, including stop and evidence', t=>{
    const dir = fixture(t)
    const owner = start(dir)
    const batch = [['A','one'],['B','two'],['C','three']]
    seed(owner,'r','a',batch)
    assert.ok(claim(owner,'A',0))
    assert.ok(claim(owner,'C',0))
    assert.ok(dispatch(owner,dir,'C',1,true))
    const other = open(dir)
    assert.equal(other.acquire(),false)
    const raw = new DatabaseSync(join(dir,'local.db'))
    try {
      assert.throws(()=>observe(raw,'C',proof('C','three')),/CONTROLLER_BUSY/)
    } finally {
      raw.close()
    }
    assert.equal(register(other,'r','a',batch),'replayed')
    assert.throws(()=>stop(other,'A',1),/CONTROLLER_BUSY/)
    assert.throws(()=>withdraw(other,'r','a',batch,'two'),/CONTROLLER_BUSY/)
    assert.throws(()=>observe(other,'C',proof('C','three')),/CONTROLLER_BUSY/)
    inspect(dir,'A','IN_FLIGHT')
    inspect(dir,'B','QUEUED')
    assert.equal(other.prepare('SELECT count(*) AS n FROM observations').get().n,0)
    // Host revocation remains independent. Route the stop to the current owner.
    revoke(dir,'r','one')
    assert.equal(dispatch(owner,dir,'A',1,true),false)
    assert.equal(withdraw(owner,'r','a',batch,'two'),'CANCELLED')
    owner.close()
    recover(other)
    inspect(dir,'C','PUBLISHED')
    assert.equal(observe(other,'C',proof('C','three')),false)
    other.close()
    assert.deepEqual(['A','B','C'].map(id=>hits(dir,id)),[0,0,1])
  })

  test('host pause does not cancel an unrelated subject with a live intent', async t=>{
    const dir = fixture(t)
    const db = start(dir)
    const batch = [['A','one'],['B','two']]
    seed(db,'r','a',batch)
    db.close()
    await child(dir,'B','pause-auto-intent',()=>{
      assert.throws(()=>revoke(dir,'r','one',h=>limitPages(h,'INSERT ON revoked')),{errcode:13})
    })
    revoke(dir,'r','one')
    const next = open(dir)
    recover(next)
    assert.equal(withdraw(next,'r','a',batch,'one'),'CANCELLED')
    inspect(dir,'B','NOT_SENT')
    const row = next.prepare("SELECT stopped,version FROM targets WHERE id='B'").get()
    assert.equal(row.stopped,0)
    assert.equal(row.version,2)
    assert.equal(hits(dir,'B'),0)
    const prior = ['C','two','QUEUED',VIDEO,'B',row.version]
    assert.throws(()=>seed(next,'early','early-a',[prior]),/TRANSFER_BLOCKED/)
    assert.ok(stop(next,'B',row.version))
    assert.equal(seed(next,'next','next-a',[[...prior.slice(0,5),row.version+1]]),'created')
    next.close()
    await child(dir,'C')
    assert.deepEqual(['A','B','C'].map(id=>hits(dir,id)),[0,0,1])
  })

  test('an earlier grant cannot be changed by a denied repeat',t=>{
    const dir = fixture(t)
    const db = start(dir)
    seed(db,'r','a',[['A','one']])
    assert.ok(claim(db,'A',0))
    assert.ok(dispatch(db,dir,'A',1,true))
    assert.equal(dispatch(db,dir,'A',1,false),false)
    const row = db.prepare("SELECT state,stopped,version FROM targets WHERE id='A'").get()
    assert.deepEqual([row.state,row.stopped,row.version],['IN_FLIGHT',0,1])
    assert.ok(observe(db,'A',proof('A','one')))
    db.close()
    assert.equal(hits(dir,'A'),1)
  })

  test('recovery interrupts both kinds of pending delivery', t=>{
    const dir = fixture(t)
    const db = start(dir)
    seed(db,'r','a',[['A','one'],['B','two','HANDOFF']])
    assert.ok(claim(db,'A',0))
    assert.equal(dispatch(db,dir,'A',1,true,()=>recover(db)),false)
    assert.equal(beginHandoff(db,'B',0,()=>recover(db)),false)
    db.close()
    inspect(dir,'A','UNKNOWN')
    inspect(dir,'B','HANDOFF')
    assert.equal(hits(dir,'A'),0)
    assert.deepEqual(disclosures(dir,'B'),[])
  })

  test('a competing process cannot recover a live controller', async t =>{
    const dir = fixture(t)
    const db = start(dir)
    seed(db,'r','a',[['A','one'],['B','two'],['C','three','HANDOFF']])
    assert.ok(claim(db,'A',0))
    const other = open(dir)
    assert.throws(()=>recover(other),/CONTROLLER_BUSY/)
    assert.throws(()=>beginHandoff(other,'C',0),/RECOVERY_REQUIRED/)
    other.close()
    competitor(dir,'B')
    inspect(dir,'A','IN_FLIGHT')
    assert.equal(hits(dir,'B'),0)
    assert.ok(dispatch(db,dir,'A',1,true,()=>competitor(dir,'B')))
    assert.equal(hits(dir,'B'),0)
    db.close()
    await child(dir,'B')
    inspect(dir,'A','UNKNOWN')
    inspect(dir,'B','PUBLISHED')
    assert.deepEqual([hits(dir,'A'),hits(dir,'B')],[1,1])
  })

  test('host write failure blocks workers until the exact revocation commits', async t =>{
    const dir = fixture(t)
    const batch = [['A','one'],['B','two','HANDOFF'],['C','three']]
    const db = start(dir)
    seed(db,'r','a',batch)
    assert.throws(()=>revoke(dir,'r','missing'),/INVALID_REVOCATION/)
    assert.throws(()=>revoke(dir,'r','one',host=>limitPages(host,'INSERT ON revoked')),{errcode:13})
    assert.equal(withHost(db,h=>revoked(h,'r','one')),false)
    recover(db)
    assert.equal(claim(db,'A',0),false)
    assert.equal(beginHandoff(db,'B',0),false)
    revoke(dir,'r','two')
    assert.equal(claim(db,'A',0),false)
    db.close()
    await child(dir,'A')
    await child(dir,'C')
    assert.deepEqual([hits(dir,'A'),hits(dir,'C')],[0,0])
    revoke(dir,'r','one')
    const retry = open(dir)
    assert.equal(withdraw(retry,'r','a',batch,'one'),'CANCELLED')
    assert.equal(withdraw(retry,'r','a',batch,'two'),'CANCELLED')
    retry.close()
    await child(dir,'C')
    assert.deepEqual([hits(dir,'A'),hits(dir,'C')],[0,1])
    assert.deepEqual(disclosures(dir,'B'),[])
  })

  test('cold host cannot inherit eligibility from stored approvals', async t =>{
    const dir = fixture(t)
    const db = start(dir)
    const batch = [['A','one'],['B','two','HANDOFF']]
    seed(db,'r','a',batch)
    approve(db,'delayed','a2',[['C','three']])
    assert.throws(()=>revoke(dir,'r','one',host=>limitPages(host,'INSERT ON revoked')),{errcode:13})
    db.close()
    // Both the old process and its volatile pending set have gone away.
    hosts.set(dir,{epoch:randomUUID(),pending:new Set()})
    syncSource(dir)
    await child(dir,'A')
    assert.equal(hits(dir,'A'),0)
    const next = open(dir)
    recover(next)
    assert.equal(beginHandoff(next,'B',0),false)
    assert.throws(()=>register(next,'delayed','a2',[['C','three']]),/HOST_UNAVAILABLE/)
    assert.equal(register(next,'r','a',batch),'replayed')
    assert.equal(withdraw(next,'r','a',batch,'one'),'CANCELLED')
    assert.equal(withdraw(next,'delayed','a2',[['C','three']],'three'),'WITHDRAWN')
    assert.equal(seed(next,'fresh','a3',[['D','one','QUEUED',VIDEO,'A',1]]),'created')
    next.close()
    await child(dir,'D')
    assert.deepEqual([hits(dir,'A'),hits(dir,'D')],[0,1])
  })

  test('frozen mode survives a queue projection error in either direction', t=>{
    const dir = fixture(t)
    const db = start(dir)
    seed(db,'r','a',[['A','one','HANDOFF'],['B','two'],['C','three','HANDOFF']])
    db.exec("UPDATE targets SET state='QUEUED' WHERE id='A'")
    db.exec("UPDATE targets SET state='HANDOFF_PENDING' WHERE id='B'")
    db.exec("UPDATE targets SET state='QUEUED' WHERE id='C'")
    assert.equal(beginHandoff(db,'B',0),false)
    assert.equal(beginHandoff(db,'C',0),false)
    assert.equal(db.prepare('SELECT count(*) AS n FROM targets WHERE handoff IS NOT NULL').get().n,0)
    db.close()
    worker(dir,'A')
    assert.equal(hits(dir,'A'),0)
    inspect(dir,'A','QUEUED')
  })

  test('an unrelated live command cannot authorize a revoked target', t=>{
    const dir = fixture(t)
    const db = start(dir)
    seed(db,'r','a',[['A','one'],['C','three']])
    seed(db,'s','b',[['B','two']])
    assert.ok(claim(db,'C',0))
    for (const subject of ['one','three']) revoke(dir,'r',subject)
    db.exec("UPDATE targets SET cmd='s' WHERE cmd='r'")
    assert.equal(db.prepare('PRAGMA foreign_key_check').all().length,0)
    assert.equal(claim(db,'A',0),false)
    assert.equal(dispatch(db,dir,'C',1,true),false)
    assert.equal(db.prepare('SELECT count(*) AS n FROM dispatches').get().n,0)
    db.close()
    worker(dir,'B')
    assert.deepEqual(['A','B','C'].map(id=>hits(dir,id)),[0,1,0])
  })

  test('withdrawal resolves the frozen target and rejects a mismatched projection', t=>{
    const dir = fixture(t)
    const db = start(dir)
    const batch = [['A','one'],['B','two']]
    seed(db,'r','a',batch)
    db.exec(`DELETE FROM guards;
      UPDATE targets SET subject='tmp' WHERE id='A';
      UPDATE targets SET subject='one' WHERE id='B';
      UPDATE targets SET subject='two' WHERE id='A';
      INSERT INTO guards SELECT platform,subject,asset,id FROM targets`)
    assert.equal(db.prepare('PRAGMA foreign_key_check').all().length,0)
    assert.throws(()=>withdraw(db,'r','a',batch,'one'),/MISSING_TARGET/)
    assert.equal(stop(db,'B',0),false)
    assert.equal(db.prepare('SELECT sum(stopped) AS n FROM targets').get().n,0)
    db.close()
    for (const id of ['A','B']) {
      worker(dir,id)
      assert.equal(hits(dir,id),0)
    }
  })

  test('binding covers the payload bytes, asset, platform and predecessor',t=>{
    for (const edit of [
      "UPDATE commands SET payload=replace(payload,'HANDOFF','QUEUED')",
      "UPDATE targets SET asset=lower(hex(zeroblob(32))) WHERE id='A'",
      "UPDATE targets SET platform='other' WHERE id='A'",
      "UPDATE targets SET prior='B' WHERE id='A'",
    ]) {
      const dir = fixture(t)
      const db = start(dir)
      seed(db,'r','a',[['A','one'],['B','two','HANDOFF']])
      db.exec(`DELETE FROM guards; `+edit+'; INSERT INTO guards SELECT platform,subject,asset,id FROM targets')
      assert.equal(claim(db,'A',0),false,edit)
      db.close()
      assert.equal(hits(dir,'A'),0)
    }
  })

  test('only the live claimant can dispatch or prove an unsent intent',t=>{
    const dir = fixture(t)
    const db = start(dir)
    seed(db,'r','a',[['A','one'],['B','two']])
    assert.ok(claim(db,'A',0))
    assert.ok(claim(db,'B',0))
    const other = open(dir)
    assert.throws(()=>dispatch(other,dir,'A',1,false),/RECOVERY_REQUIRED/)
    assert.throws(()=>dispatch(other,dir,'A',1,true),/RECOVERY_REQUIRED/)
    assert.ok(dispatch(db,dir,'A',1,true))
    db.close()
    other.close()
    const next = open(dir)
    // No recovery sweep yet. An execution record is not a transferable grant.
    assert.throws(()=>dispatch(next,dir,'B',1,true),/RECOVERY_REQUIRED/)
    assert.equal(next.prepare('SELECT count(*) AS n FROM live').get().n,0)
    assert.ok(stop(next,'B',1))
    inspect(dir,'B','UNKNOWN')
    recover(next)
    assert.throws(()=>seed(next,'s','b',[['C','two','QUEUED',VIDEO,'B',2]]),/TRANSFER_BLOCKED/)
    next.close()
    assert.deepEqual([hits(dir,'A'),hits(dir,'B')],[1,0])
  })

  test('every action checks exact argument types and the live operation', t=>{
    const dir = fixture(t)
    const db = start(dir)
    seed(db,'r','a',[['1','one'],['B','two','HANDOFF'],['C','three'],['D','four']])
    for (const value of ['0',0n,null,-1,0.5]) {
      assert.equal(claim(db,'1',value),false)
      assert.equal(stop(db,'1',value),false)
      assert.equal(beginHandoff(db,'B',value),false)
    }
    assert.equal(claim(db,1,0),false)
    assert.ok(claim(db,'1',0))
    assert.equal(dispatch(db,dir,'1','1',true),false)
    assert.equal(dispatch(db,fixture(t),'1',1,true),false)
    assert.ok(claim(db,'C',0))
    db.exec("UPDATE actions SET op='wrong' WHERE id='C'")
    assert.equal(dispatch(db,dir,'C',1,true),false)
    assert.ok(claim(db,'D',0))
    db.exec("UPDATE targets SET version=2 WHERE id='D'")
    assert.equal(dispatch(db,dir,'D',2,true),false)
    assert.equal(dispatch(db,dir,'D',1,true),false)
    assert.equal(db.prepare('SELECT count(*) AS n FROM dispatches').get().n,0)
    db.close()
    assert.deepEqual(['1','C','D'].map(id=>hits(dir,id)),[0,0,0])
  })

  test('approval window includes the start and excludes expiry or untrusted time', t=>{
    const dir = fixture(t)
    const db = start(dir)
    const batch = [['A','one'],['B','two'],['C','three','HANDOFF'],['D','four']]
    approve(db,'r','a',batch)
    withHost(db,h=>h.exec("UPDATE approvals SET starts=11"))
    assert.throws(()=>register(db,'r','a',batch),/INACTIVE/)
    setTime(db,11)
    assert.equal(register(db,'r','a',batch),'created')
    setTime(db,19)
    assert.ok(claim(db,'A',0))
    assert.ok(dispatch(db,dir,'A',1,true))
    assert.ok(claim(db,'B',0))
    setTime(db,20)
    assert.equal(dispatch(db,dir,'B',1,true),false)
    inspect(dir,'B','NOT_SENT')
    for (const tick of [20,19,null]) {
      setTime(db,tick)
      assert.equal(beginHandoff(db,'C',0),false)
      assert.equal(claim(db,'D',0),false)
    }
    assert.equal(withdraw(db,'r','a',batch,'three'),'CANCELLED')
    assert.equal(register(db,'r','a',batch),'replayed')
    assert.ok(observe(db,'A',proof('A','one')))
    db.close()
    assert.deepEqual(['A','B','C','D'].map(id=>hits(dir,id)),[1,0,0,0])
  })

  test('a late observation requires the original binding but no active approval', t=>{
    const dir = fixture(t)
    const db = start(dir)
    seed(db,'r','a',[['A','one']])
    assert.ok(claim(db,'A',0))
    assert.ok(dispatch(db,dir,'A',1,true))
    revoke(dir,'r','one')
    db.exec("UPDATE commands SET payload=payload||' '")
    assert.equal(observe(db,'A',proof('A','one')),false)
    assert.equal(db.prepare('SELECT count(*) AS n FROM proofs').get().n,0)
    db.exec('UPDATE commands SET payload=rtrim(payload)')
    assert.ok(observe(db,'A',proof('A','one')))
    db.close()
    assert.equal(hits(dir,'A'),1)
  })

  // All merges preserving the order within each chain. C=confirm, L=claim,
  // G=dispatch, E=receipt, H=manual release, R=host revoke, W=withdraw, X=reopen.
  function* orders(chains,prefix='') {
    if (chains.every(chain=>!chain)) yield prefix
    for (const [i,chain] of chains.entries()) {
      if (chain) yield* orders(chains.with(i,chain.slice(1)),prefix+chain[0])
    }
  }

  // T=the exact upper bound of the approval window. Preserve the original
  // non-expiring cases as positive controls for the unaffected sibling.
  for (const [chain,expiry,total] of [
    ['CLGE','',105],['CH','',30],['CLGE','T',840],['CH','T',180],
  ]) {
    test('event order oracle '+chain+expiry,t=>{
      const seen = new Set()
      for (const order of orders([chain,'RW','X',expiry])) {
        seen.add(order)
        const before = (a,b)=>order.indexOf(a)<order.indexOf(b)
        // Compute expectations solely from positions, never from the engine.
        const manual = chain==='CH'
        const active = event=>!expiry || before(event,'T')
        const admitted = before('C','R') && active('C')
        const interrupted = before('L','X') && before('X','G')
        const sent = !manual && before('G','R') && active('G') && !interrupted
        const released = manual && before('H','R') && active('H')
        const dir = fixture(t)
        let db = start(dir)
        const batch = [['A','one'],['B','two',manual?'HANDOFF':'QUEUED']]
        approve(db,'r','a',batch)
        let granted = false
        try {
          for (const event of order) {
            switch (event) {
              case 'C':
                if (admitted) assert.equal(register(db,'r','a',batch),'created',order)
                else if (before('W','C')) assert.equal(register(db,'r','a',batch),'WITHDRAWN',order)
                else assert.throws(()=>register(db,'r','a',batch),active('C')?/REVOKED/:/INACTIVE/,order)
                break
              case 'L': claim(db,'B',0); break
              case 'G': granted = dispatch(db,dir,'B',1,true); break
              case 'E': if (granted) assert.ok(observe(db,'B',proof('B','two')),order); break
              case 'H': assert.equal(beginHandoff(db,'B',0),released,order); break
              case 'T': setTime(db,20); break
              case 'R': revoke(dir,'r','two'); break
              case 'W': withdraw(db,'r','a',batch,'two'); break
              case 'X': db.close(); db = open(dir); recover(db); break
            }
          }
          assert.equal(register(db,'r','a',batch),admitted?'replayed':'WITHDRAWN',order)
          const row = db.prepare("SELECT handoff,state FROM targets WHERE id='B'").get()
          assert.equal(!!row,admitted,order)
          assert.equal(!!row?.handoff,released,order)
          if (sent) assert.equal(row.state,'PUBLISHED',order)
        } finally {
          db.close()
        }
        worker(dir,'A')
        worker(dir,'B')
        assert.deepEqual([hits(dir,'A'),hits(dir,'B')],[Number(admitted && !expiry),Number(sent)],order)
      }
      assert.equal(seen.size,total)
    })
  }

  // A known target uses cancel(id,version), not the lost-confirmation route.
  // The screen holds version zero. R closes eligibility before S delivers stop.
  for (const [chain,total] of [['LGE',60],['H',12]]) {
    test('direct cancellation with a stale screen '+chain,t=>{
      const seen = new Set()
      for (const order of orders([chain,'RS','X'])) {
        seen.add(order)
        const before = (a,b)=>order.indexOf(a)<order.indexOf(b)
        const manual = chain==='H'
        const sent = !manual && before('G','R') && !(before('L','X') && before('X','G'))
        const released = manual && before('H','R')
        const dir = fixture(t)
        let db = start(dir)
        let granted = false
        const read = ()=>db.prepare("SELECT version,stopped,handoff,state FROM targets WHERE id='B'").get()
        try {
          seed(db,'r','a',[['A','one'],['B','two',manual?'HANDOFF':'QUEUED']])
          for (const event of order) {
            switch (event) {
              case 'L': assert.equal(claim(db,'B',0),before('L','R'),order); break
              case 'G': granted = dispatch(db,dir,'B',1,true); break
              case 'E': if (granted) assert.ok(observe(db,'B',proof('B','two')),order); break
              case 'H': assert.equal(beginHandoff(db,'B',0),released,order); break
              case 'R': revoke(dir,'r','two'); break
              case 'X': db.close(); db = open(dir); recover(db); break
              case 'S': {
                const stale = before(chain[0],'R')
                assert.equal(stop(db,'B',0),!stale,order)
                const current = read()
                if (!current.stopped) assert.ok(stop(db,'B',current.version),order)
                assert.equal(stop(db,'B',read().version),false,order)
                break
              }
            }
          }
          const last = read()
          assert.equal(last.stopped,1,order)
          assert.equal(!!last.handoff,released,order)
          if (sent) assert.equal(last.state,'PUBLISHED',order)
          if (released) assert.equal(last.state,'HANDOFF',order)
          if (before('R',chain[0])) assert.equal(last.state,'CANCELLED',order)
        } finally {
          db.close()
        }
        worker(dir,'A')
        worker(dir,'B')
        assert.deepEqual([hits(dir,'A'),hits(dir,'B')],[1,Number(sent)],order)
      }
      assert.equal(seen.size,total)
    })
  }

  test('approval binds the request and complete batch before the first registration', t => {
    const db = start(fixture(t))
    const batch = [['A','one'],['B','two']]
    assert.throws(()=>register(db,'r','a',batch),/UNBOUND_APPROVAL/)
    assert.throws(()=>withdraw(db,'r','a',batch,'one'),/UNBOUND_APPROVAL/)
    approve(db,'r','a',batch)
    for (const [key,approval,rows] of [
      ['other','a',batch],['r','other',batch],['r','a',[batch[0]]],
      ['r','a',[batch[0],['B','other']]],['r','a',[batch[0],['B','two','HANDOFF']]],
      ['r','a',[batch[0],['B','two','QUEUED',sha256('changed')]]],
    ]) {
      assert.throws(()=>register(db,key,approval,rows),/UNBOUND_APPROVAL/)
      assert.throws(()=>withdraw(db,key,approval,rows,'one'),/UNBOUND_APPROVAL/)
    }
    assert.equal(db.prepare('SELECT count(*) AS n FROM commands').get().n,0)
    // A damaged host record must not pass on the digest alone.
    withHost(db,h=>h.exec("UPDATE approvals SET approval='wrong'"))
    assert.throws(()=>register(db,'r','a',batch),/UNBOUND_APPROVAL/)
    withHost(db,h=>h.exec("UPDATE approvals SET approval='a'"))
    assert.equal(register(db,'r','a',batch.toReversed()),'created')
    db.close()
  })

  test('host revocation preceding a delayed confirmation blocks the whole batch', async t => {
    const dir = fixture(t)
    const batch = [['A','one'],['B','two']]
    const db = start(dir)
    approve(db,'r','a',batch)
    revoke(dir,'r','two')
    db.close()
    const delayed = start(dir)
    assert.throws(()=>register(delayed,'r','a',batch),/REVOKED/)
    assert.throws(()=>register(delayed,'other','a',batch),/UNBOUND_APPROVAL/)
    for (const name of ['commands','targets','guards'])
      assert.equal(delayed.prepare('SELECT count(*) AS n FROM '+name).get().n,0)
    assert.equal(withdraw(delayed,'r','a',batch,'two'),'WITHDRAWN')
    assert.equal(register(delayed,'r','a',batch),'WITHDRAWN')
    delayed.close()
    await child(dir,'A')
    await child(dir,'B')
    assert.deepEqual([hits(dir,'A'),hits(dir,'B')],[0,0])
  })

  test('a stale positive eligibility result cannot outlive revocation', async t => {
    const dir = fixture(t)
    const db = start(dir)
    const batch = [['A','one'],['B','two']]
    seed(db,'r','a',batch)
    assert.ok(claim(db,'A',0))
    const old = withHost(db,host=>allowedTarget(db,host,'A','QUEUED'))
    assert.equal(old,true)
    revoke(dir,'r','one')
    assert.equal(register(db,'r','a',batch),'replayed')
    assert.equal(dispatch(db,dir,'A',1,old),false)
    inspect(dir,'A','NOT_SENT')
    db.close()
    await child(dir,'A')
    await child(dir,'B')
    assert.deepEqual([hits(dir,'A'),hits(dir,'B')],[0,1])
  })

  test('revocation cannot commit in the middle of the dispatch decision', async t => {
    const dir = fixture(t)
    const db = start(dir)
    seed(db,'r','a',[['A','one']])
    assert.ok(claim(db,'A',0))
    let observed
    // A separate local writer tries to commit during the engine transaction.
    db.function('probe_writer',()=>{
      try { revoke(dir,'r','one') } catch (err) { observed = err.errcode }
      return 0
    })
    db.exec(`CREATE TEMP TRIGGER check_writer AFTER INSERT ON dispatches
      BEGIN SELECT probe_writer(); END`)
    // Revocation failed to persist while the host was busy. The marker stays,
    // but the current host withholds delivery until that exact stop is saved.
    assert.equal(dispatch(db,dir,'A',1,true),false)
    assert.equal(observed,5) // SQLITE_BUSY
    revoke(dir,'r','one')
    assert.equal(withdraw(db,'r','a',[['A','one']],'one'),'UNKNOWN')
    db.close()
    await child(dir,'A')
    inspect(dir,'A','UNKNOWN')
    assert.equal(hits(dir,'A'),0)
  })

  test('pending manual delivery can be cancelled without creating a handoff', async t => {
    const dir = fixture(t)
    const db = start(dir)
    const batch = [['A','one','HANDOFF']]
    seed(db,'r','a',batch)
    inspect(dir,'A','HANDOFF_PENDING')
    assert.equal(claim(db,'A',0),false)
    assert.equal(withdraw(db,'r','a',batch,'one'),'CANCELLED')
    assert.equal(beginHandoff(db,'A',1),false)
    assert.equal(db.prepare('SELECT handoff FROM targets').get().handoff,null)
    seed(db,'r2','a2',[['B','one','QUEUED',VIDEO,'A',1]])
    db.close()
    await child(dir,'A')
    await child(dir,'B')
    assert.deepEqual([hits(dir,'A'),hits(dir,'B')],[0,1])
  })

  test('manual disclosure checks mode, version, authorization, dispute and owner', async t => {
    const dir = fixture(t)
    const db = start(dir)
    seed(db,'r','a',[['A','one','HANDOFF'],['B','two'],['C','three','HANDOFF'],
      ['D','four','HANDOFF'],['E','five','HANDOFF']])
    assert.equal(beginHandoff(db,'A',1),false)
    assert.equal(beginHandoff(db,'B',0),false)
    revoke(dir,'r','three')
    assert.equal(beginHandoff(db,'C',0),false)
    db.exec("UPDATE targets SET disputed=1 WHERE id='D'")
    assert.equal(beginHandoff(db,'D',0),false)
    db.exec("DELETE FROM guards WHERE owner='E'")
    assert.equal(beginHandoff(db,'E',0),false)
    assert.equal(db.prepare('SELECT count(*) AS n FROM targets WHERE handoff IS NOT NULL').get().n,0)
    assert.ok(beginHandoff(db,'A',0))
    db.close()
    await child(dir,'A')
    const restarted = start(dir)
    assert.equal(beginHandoff(restarted,'A',1),false)
    assert.deepEqual(restarted.prepare('SELECT handoff FROM targets WHERE handoff IS NOT NULL')
      .all().map(r=>r.handoff),['manual-A'])
    assert.ok(stop(restarted,'A',1))
    inspect(dir,'A','HANDOFF')
    assert.equal(hits(dir,'A'),0)
    restarted.close()
  })

  test('SQLITE_FULL before handoff commits grants no disclosure', async t => {
    const dir = fixture(t)
    const db = start(dir)
    seed(db,'r','a',[['A','one','HANDOFF']])
    limitPages(db,'UPDATE OF handoff ON targets')
    assert.throws(()=>beginHandoff(db,'A',0),{errcode:13})
    db.close()
    await child(dir,'A')
    inspect(dir,'A','HANDOFF_PENDING')
    const recovered = open(dir)
    assert.equal(recovered.prepare('SELECT handoff FROM targets').get().handoff,null)
    assert.ok(stop(recovered,'A',0))
    inspect(dir,'A','CANCELLED')
    recovered.close()
    assert.equal(hits(dir,'A'),0)
  })

  test('host revocation is checked again after intent, independently of the stop message', async t => {
    const dir = fixture(t)
    const db = start(dir)
    seed(db,'r','a',[['A','one']])
    db.close()
    worker(dir,'A',()=>revoke(dir,'r','one'))
    await child(dir,'A')
    inspect(dir,'A','NOT_SENT')
    assert.equal(hits(dir,'A'),0)
  })

  test('SQLITE_FULL during stop keeps the host revocation effective across restart', async t => {
    const dir = fixture(t)
    const db = start(dir)
    const batch = [['A','one'],['B','two']]
    seed(db,'r','a',batch)
    revoke(dir,'r','two')
    limitPages(db,'UPDATE OF stopped ON targets')
    assert.throws(()=>withdraw(db,'r','a',batch,'two'),{errcode:13})
    assert.equal(db.isTransaction,false)
    db.close()
    await child(dir,'B')
    inspect(dir,'B','QUEUED')
    assert.equal(hits(dir,'B'),0)
    const retry = open(dir)
    assert.equal(withdraw(retry,'r','a',batch,'two'),'CANCELLED')
    recover(retry)
    seed(retry,'r2','a2',[['C','two','QUEUED',VIDEO,'B',1]])
    retry.close()
    await child(dir,'A')
    await child(dir,'C')
    assert.deepEqual([hits(dir,'A'),hits(dir,'B'),hits(dir,'C')],[1,0,1])
  })

  test('automatic rollback preserves the withdrawal error and permits a safe retry', async t => {
    const dir = fixture(t)
    const db = start(dir)
    const batch = [['A','one']]
    approve(db,'r','a',batch)
    revoke(dir,'r','one')
    db.exec(`CREATE TEMP TRIGGER abort_withdraw AFTER INSERT ON commands
      WHEN NEW.withdrawn=1 BEGIN SELECT RAISE(ROLLBACK,'WITHDRAW_ABORTED'); END`)
    assert.throws(()=>withdraw(db,'r','a',batch,'one'),/WITHDRAW_ABORTED/)
    assert.equal(db.isTransaction,false)
    assert.equal(db.prepare('SELECT count(*) AS n FROM commands').get().n,0)
    db.close()
    const retry = open(dir)
    assert.equal(withdraw(retry,'r','a',batch,'one'),'WITHDRAWN')
    assert.equal(register(retry,'r','a',batch),'WITHDRAWN')
    retry.close()
    await child(dir,'A')
    assert.equal(hits(dir,'A'),0)
  })

  test('SQLITE_FULL on last guard cannot leave a partial command', t => {
    const dir = fixture(t)
    const db = start(dir)
    const batch = [['A','one'],['B','two']]
    approve(db,'r','a',batch)
    limitPages(db,"INSERT ON guards WHEN NEW.owner='B'")
    assert.throws(()=>register(db,'r','a',batch),{errcode:13})
    assert.equal(db.isTransaction,false)
    db.close()
    const reopened = open(dir)
    for (const name of ['commands','targets','guards'])
      assert.equal(reopened.prepare('SELECT count(*) AS n FROM '+name).get().n,0)
    recover(reopened)
    assert.equal(register(reopened,'r','a',batch),'created')
    reopened.close()
  })

  for (const [point,trigger,accepted] of [
    ['dispatch','INSERT ON dispatches',false],
    ['receipt',"UPDATE OF state ON targets WHEN NEW.state='PUBLISHED'",true],
  ]) {
    test('SQLITE_FULL during '+point+' leaves no partial facts or repeat send', async t => {
      const dir = fixture(t)
      const db = start(dir)
      seed(db,'r','a',[['A','one']])
      assert.ok(claim(db,'A',0))
      limitPages(db,trigger)
      if (accepted) {
        assert.ok(dispatch(db,dir,'A',1,true))
        assert.throws(()=>observe(db,'A',proof('A','one')),{errcode:13})
      } else {
        assert.throws(()=>dispatch(db,dir,'A',1,true),{errcode:13})
      }
      assert.equal(db.isTransaction,false)
      assert.equal(db.prepare('SELECT count(*) AS n FROM dispatches').get().n,Number(accepted))
      assert.equal(db.prepare('SELECT count(*) AS n FROM observations').get().n,0)
      db.close()
      inspect(dir,'A','IN_FLIGHT')
      await child(dir,'A')
      inspect(dir,'A',accepted?'PUBLISHED':'UNKNOWN')
      if (accepted) {
        const recovered = open(dir)
        assert.equal(observe(recovered,'A',proof('A','one')),false)
        recovered.close()
      }
      await child(dir,'A')
      inspect(dir,'A',accepted?'PUBLISHED':'UNKNOWN')
      assert.equal(hits(dir,'A'),Number(accepted))
    })
  }

  test('request identity binds subject, mode, asset and all targets', t => {
    const db = start(fixture(t))
    const targets = [['A','one'],['B','two']]
    assert.equal(seed(db,'r','a',targets),'created')
    assert.equal(register(db,'r','a',targets.toReversed()),'replayed')
    for (const change of [['B','other'],['B','two','HANDOFF'],['B','two','QUEUED',sha256('other')]])
      assert.throws(()=>register(db,'r','a',[targets[0],change]),/ID_CONFLICT/)
    assert.throws(()=>register(db,'r','a',[targets[0]]),/ID_CONFLICT/)
    assert.throws(()=>register(db,'r2','a',[['C','three']]),/UNBOUND_APPROVAL/)
    assert.throws(()=>db.prepare('INSERT INTO commands VALUES(?,?,?,?,0)').run('other','a','x','[]'),/UNIQUE/)
    db.close()
  })

  test('a conflict on the last target rolls back the entire new command', t => {
    const db = start(fixture(t))
    seed(db,'r','a',[['A','one']])
    assert.throws(()=>seed(db,'r3','a3',[['B','two'],['C','one']]),/REGISTRATION_CONFLICT/)
    for (const table of ['commands','targets','guards'])
      assert.equal(db.prepare('SELECT count(*) AS n FROM '+table).get().n,1)
    assert.throws(()=>register(db,'r3','a3',[['B','two']]),/UNBOUND_APPROVAL/)
    assert.equal(seed(db,'r4','a4',[['B','two']]),'created')
    db.close()
  })

  test('two assets can have a first part each, one target gets one final submit', t => {
    const db = start(fixture(t))
    seed(db,'r','a',[['A','one']])
    const insert = db.prepare('INSERT INTO actions VALUES(?,?,?,?,?,?)')
    for (const slot of [1,2])
      insert.run('part-'+slot,'A','UPLOAD_PART',slot,1,1)
    assert.throws(()=>insert.run('again','A','UPLOAD_PART',2,1,2),/UNIQUE/)
    assert.throws(()=>insert.run('invalid','A','UPLOAD_PART',1,0,1),/CHECK/)
    // Structural test only. A direct-submit plan must not consume these uploads.
    assert.equal(claim(db,'A',0),false)
    insert.run('final','A','FINAL_SUBMIT',0,0,1)
    for (const [slot,part] of [[0,0],[0,null],[null,0],[1,0],[0,1],[0,-1]])
      assert.throws(()=>insert.run('other','A','FINAL_SUBMIT',slot,part,2),/UNIQUE|NOT NULL|CHECK/)
    assert.equal(db.prepare('SELECT count(*) AS n FROM actions').get().n,3)
    db.close()
  })

  test('current version cannot bypass stopped, missing guard or manual state', t => {
    const db = start(fixture(t))
    seed(db,'r','a',[['A','one','HANDOFF'],['B','two'],['C','three']])
    assert.equal(claim(db,'A',0),false)
    assert.equal(claim(db,'B',3),false)
    db.exec("UPDATE targets SET stopped=1,version=version+1 WHERE id='B'")
    assert.equal(claim(db,'B',0),false)
    assert.equal(claim(db,'B',1),false)
    assert.throws(()=>db.exec("UPDATE guards SET subject='wrong' WHERE owner='C'"),/FOREIGN KEY/)
    db.exec("DELETE FROM guards WHERE owner='C'")
    assert.equal(claim(db,'C',0),false)
    assert.equal(db.prepare('SELECT count(*) AS n FROM actions').get().n,0)
    db.close()
  })

  test('stop between intent and dispatch is durable, revoked eligibility also blocks', async t => {
    const dir = fixture(t)
    const initial = start(dir)
    seed(initial,'r','a',[['A','one'],['B','two'],['C','three']])
    initial.close()
    worker(dir,'A',(conn,id)=>assert.equal(stop(conn,id,1),true))
    const db = start(dir)
    assert.equal(dispatch(db,dir,'A',2,true),false)
    assert.equal(claim(db,'B',0),true)
    assert.equal(dispatch(db,dir,'B',1,false),false)
    assert.equal(claim(db,'C',0),true)
    assert.equal(dispatch(db,dir,'C',0,true),false)
    db.exec("DELETE FROM guards WHERE owner='C'")
    assert.equal(dispatch(db,dir,'C',1,true),false)
    assert.equal(db.prepare('SELECT count(*) AS n FROM dispatches').get().n,0)
    db.close()
    for (const id of ['A','B']) {
      await child(dir,id)
      inspect(dir,id,'NOT_SENT')
      assert.equal(hits(dir,id),0)
    }
    assert.equal(hits(dir,'C'),0)
  })

  test('dispatch needs an explicit positive eligibility result', t => {
    for (const allowed of [undefined,null,'true',1]) {
      const dir = fixture(t)
      const db = start(dir)
      seed(db,'r','a',[['A','one']])
      assert.ok(claim(db,'A',0))
      assert.equal(dispatch(db,dir,'A',1,allowed),false)
      assert.equal(dispatch(db,dir,'A',2,true),false)
      assert.equal(hits(dir,'A'),0)
      inspect(dir,'A','NOT_SENT')
      db.close()
    }
  })

  test('dispatch wins once, stop cannot prove absence or unlock an unresolved operation', t => {
    const dir = fixture(t)
    const db = start(dir)
    seed(db,'r','a',[['A','one']])
    assert.ok(claim(db,'A',0))
    assert.ok(dispatch(db,dir,'A',1,true))
    assert.equal(dispatch(db,dir,'A',1,true),false)
    assert.ok(stop(db,'A',1))
    inspect(dir,'A','IN_FLIGHT')
    recover(db)
    inspect(dir,'A','UNKNOWN')
    assert.throws(()=>seed(db,'r2','a2',[['B','one','QUEUED',VIDEO,'A',3]]),/TRANSFER_BLOCKED/)
    assert.ok(observe(db,'A',proof('A','one')))
    inspect(dir,'A','PUBLISHED')
    assert.equal(hits(dir,'A'),1)
    db.close()
  })

  test('unresolved evidence and prior uploads block a new owner even with a fresh approval', t => {
    const dir = fixture(t)
    const db = start(dir)
    seed(db,'r','a',[['A','one'],['B','two']])
    assert.ok(claim(db,'A',0))
    recover(db)
    assert.ok(stop(db,'A',2))
    assert.throws(()=>seed(db,'r2','a2',[['C','one','QUEUED',VIDEO,'A',3]]),/TRANSFER_BLOCKED/)
    assert.equal(observe(db,'A',proof('A','one')),false)
    assert.equal(db.prepare("SELECT disputed FROM targets WHERE id='A'").get().disputed,1)
    assert.ok(claim(db,'B',0))
    db.prepare('INSERT INTO actions VALUES(?,?,?,?,?,?)').run('upload','B','UPLOAD',1,0,1)
    assert.equal(dispatch(db,dir,'B',1,true),false)
    assert.ok(stop(db,'B',1))
    assert.throws(()=>seed(db,'r3','a3',[['D','two','QUEUED',VIDEO,'B',2]]),/TRANSFER_BLOCKED/)
    assert.equal(db.prepare('SELECT count(*) AS n FROM commands').get().n,1)
    assert.deepEqual([hits(dir,'A'),hits(dir,'B')],[0,0])
    db.close()
  })

  test('transfer checks ownership and version, rolls back, never revives the old sender', async t => {
    const dir = fixture(t)
    const db = start(dir)
    seed(db,'r','a',[['A','one'],['Z','two']])
    assert.ok(claim(db,'A',0))
    assert.ok(stop(db,'A',1))
    const next = ['B','one','QUEUED',VIDEO,'A',2]
    assert.throws(()=>seed(db,'stale','a-stale',[[...next.slice(0,5),1]]),/TRANSFER_BLOCKED/)
    assert.throws(()=>seed(db,'conflict','a-conflict',[next,['C','two']]),/REGISTRATION_CONFLICT/)
    assert.equal(db.prepare("SELECT owner FROM guards WHERE subject='one'").get().owner,'A')
    assert.equal(seed(db,'r2','a2',[next]),'created')
    assert.equal(register(db,'r2','a2',[next]),'replayed')
    assert.throws(()=>register(db,'r2','a2',[[...next.slice(0,5),1]]),/ID_CONFLICT/)
    assert.throws(()=>seed(db,'r3','a3',[['D',...next.slice(1)]]),/TRANSFER_BLOCKED/)
    assert.equal(dispatch(db,dir,'A',1,true),false)
    db.close()
    await child(dir,'A')
    await child(dir,'B')
    inspect(dir,'A','NOT_SENT')
    inspect(dir,'B','PUBLISHED')
    assert.deepEqual([hits(dir,'A'),hits(dir,'B')],[0,1])
  })

  for (const timing of ['queued','claimed','sent']) {
    test('contradictory old evidence freezes successor when '+timing, async t => {
      const dir = fixture(t)
      const db = start(dir)
      seed(db,'r','a',[['A','one']])
      assert.ok(claim(db,'A',0))
      assert.ok(stop(db,'A',1))
      seed(db,'r2','a2',[['B','one','QUEUED',VIDEO,'A',2]])
      if (timing!=='queued') assert.ok(claim(db,'B',0))
      if (timing==='sent') assert.ok(dispatch(db,dir,'B',1,true))
      assert.equal(observe(db,'A',proof('A','one')),false)
      const b = db.prepare("SELECT disputed,version FROM targets WHERE id='B'").get()
      assert.equal(b.disputed,1)
      assert.equal(claim(db,'B',b.version),false)
      assert.equal(dispatch(db,dir,'B',b.version,true),false)
      assert.equal(observe(db,'A',proof('A','one')),false)
      assert.equal(db.prepare('SELECT count(*) AS n FROM observations').get().n,1)
      if (timing==='claimed') {
        assert.ok(stop(db,'B',b.version))
        const next = ['C','one','QUEUED',VIDEO,'B',b.version+1]
        assert.throws(()=>seed(db,'r3','a3',[next]),/TRANSFER_BLOCKED/)
      }
      db.close()
      await child(dir,'B')
      inspect(dir,'B',({queued:'QUEUED',claimed:'NOT_SENT',sent:'UNKNOWN'})[timing])
      assert.equal(hits(dir,'B'),timing==='sent'?1:0)
    })
  }

  test('one work cannot verify different videos on the same account', t => {
    const dir = fixture(t)
    const db = start(dir)
    for (const [id,subject] of [['A','one'],['B','one'],['C','two']]) {
      seed(db,id,id,[[id,subject,'QUEUED',id==='B'?sha256('video-B'):VIDEO]])
      assert.ok(claim(db,id,0))
      assert.ok(dispatch(db,dir,id,1,true))
    }
    recover(db)
    const a = proof('A','one')
    for (const work of [' ',' work-A','work-A ',23,null])
      assert.equal(observe(db,'A',{...a,work}),false)
    assert.ok(observe(db,'A',a))
    assert.ok(observe(db,'C',{...proof('C','two'),work:a.work}))
    assert.equal(observe(db,'B',{...proof('B','one'),work:a.work}),false)
    assert.equal(observe(db,'B',proof('B','one')),false)
    assert.equal(observe(db,'A',a),false)
    assert.equal(db.prepare('SELECT count(*) AS n FROM proofs').get().n,2)
    assert.deepEqual(db.prepare('SELECT id FROM targets WHERE disputed=1 ORDER BY id').all().map(x=>x.id),['A','B'])
    const count = db.prepare("SELECT count(*) AS n FROM targets WHERE state='PUBLISHED' AND disputed=0")
    assert.equal(count.get().n,1)
    inspect(dir,'B','UNKNOWN')
    assert.equal(db.prepare('SELECT count(*) AS n FROM observations').get().n,4)
    db.close()
  })

  test('one operation with conflicting works keeps both observations across restart', async t => {
    const dir = fixture(t)
    const initial = start(dir)
    seed(initial,'r','a',[['A','one']])
    initial.close()
    worker(dir,'A')
    const db = start(dir)
    const changed = {...proof('A','one'),work:'other'}
    for (let i=0; i<2; i++) assert.equal(observe(db,'A',changed),false)
    db.close()
    await child(dir,'A')
    const again = open(dir)
    assert.equal(again.prepare('SELECT disputed FROM targets').get().disputed,1)
    assert.equal(again.prepare('SELECT count(*) AS n FROM observations').get().n,2)
    assert.equal(again.prepare('SELECT work FROM proofs').get().work,'work-A')
    assert.equal(hits(dir,'A'),1)
    again.close()
  })

  test('a late receipt after stop needs the original operation and account', async t => {
    const dir = fixture(t)
    const db = start(dir)
    seed(db,'r','a',[['A','one'],['B','two']])
    db.close()
    await child(dir,'A')
    await child(dir,'B','accepted')
    await child(dir,'B','boot')
    const restarted = start(dir)
    restarted.exec("UPDATE targets SET stopped=1,version=version+1 WHERE id='B'")
    const ok = proof('B','two')
    for (const diff of [{op:'op-A'},{subject:'one'},{platform:'other'},{source:'user'},
      {status:'REVIEWING'},{work:''},{work:'bad\0id'},{work:'\ud800'},{op:undefined},{subject:2}])
      assert.equal(observe(restarted,'B',{...ok,...diff}),false)
    inspect(dir,'B','UNKNOWN')
    assert.equal(observe(restarted,'B',ok),true)
    assert.equal(observe(restarted,'B',ok),false)
    assert.equal(restarted.prepare("SELECT stopped FROM targets WHERE id='B'").get().stopped,1)
    restarted.close()
    await child(dir,'B')
    inspect(dir,'B','PUBLISHED')
    assert.equal(hits(dir,'B'),1)
  })
}

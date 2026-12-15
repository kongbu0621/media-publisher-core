// Design probe only. All fixtures are local, single-controller and synthetic.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'

function open(dir) {
  const db = new DatabaseSync(join(dir, 'local.db'))
  db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON')
  return db
}

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'publish-contract-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const remote = new DatabaseSync(join(dir, 'observed.db'))
  // No receiver uniqueness. A second dispatch always increments the count.
  remote.exec('CREATE TABLE hits(id TEXT, op TEXT)')
  remote.close()
  const db = open(dir)
  db.exec(`
    CREATE TABLE commands(id TEXT PRIMARY KEY, approval TEXT UNIQUE NOT NULL, digest TEXT NOT NULL) STRICT;
    CREATE TABLE targets(
      id TEXT PRIMARY KEY, cmd TEXT NOT NULL REFERENCES commands(id),
      platform TEXT NOT NULL, subject TEXT NOT NULL, asset TEXT NOT NULL,
      state TEXT NOT NULL, stopped INTEGER NOT NULL DEFAULT 0, version INTEGER NOT NULL DEFAULT 0,
      prior TEXT REFERENCES targets(id), disputed INTEGER NOT NULL DEFAULT 0,
      UNIQUE(cmd,platform,subject), UNIQUE(id,platform,subject,asset)
    ) STRICT;
    CREATE TABLE guards(
      platform TEXT NOT NULL, subject TEXT NOT NULL, asset TEXT NOT NULL,
      owner TEXT NOT NULL, PRIMARY KEY(platform,subject,asset),
      FOREIGN KEY(owner,platform,subject,asset) REFERENCES targets(id,platform,subject,asset)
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

function transaction(db, fn) {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = fn()
    db.exec('COMMIT')
    return result
  } catch (e) {
    if (db.isTransaction) db.exec('ROLLBACK')
    throw e
  }
}

// Fixed tuples in this model. Production also verifies the full plan and host approval.
function register(db, key, approval, targets) {
  const rows = targets.map(([id, subject, mode='QUEUED', asset='video', prior=null, expected=null]) => {
    assert.ok(['QUEUED','HANDOFF'].includes(mode))
    assert.ok(prior===null ? expected===null : typeof prior==='string' && Number.isSafeInteger(expected))
    return [id,subject,mode,asset,prior,expected]
  }).sort(([a],[b]) => a<b ? -1 : a>b ? 1 : 0)
  assert.ok(rows.length)
  const digest = createHash('sha256').update(JSON.stringify([approval,rows])).digest('hex')
  return transaction(db, () => {
    const old = db.prepare('SELECT digest FROM commands WHERE id=?').get(key)
    if (old) {
      if (old.digest !== digest) throw Error('ID_CONFLICT')
      return 'replayed'
    }
    db.prepare('INSERT INTO commands VALUES(?,?,?)').run(key,approval,digest)
    for (const [id,subject,mode,asset,prior,expected] of rows) {
      db.prepare('INSERT INTO targets(id,cmd,platform,subject,asset,state,prior) VALUES(?,?,?,?,?,?,?)')
        .run(id,key,'sample',subject,asset,mode,prior)
      if (prior===null) {
        db.prepare('INSERT INTO guards VALUES(?,?,?,?)').run('sample',subject,asset,id)
        continue
      }
      // This fixture models only a confirmed, stopped final intent with no prior upload.
      const moved = db.prepare(`UPDATE guards SET owner=?
        WHERE platform='sample' AND subject=? AND asset=? AND owner=?
        AND EXISTS(SELECT 1 FROM targets t WHERE t.id=guards.owner AND t.version=?
          AND t.state='NOT_SENT' AND t.stopped=1 AND t.disputed=0)
        AND NOT EXISTS(SELECT 1 FROM actions a LEFT JOIN dispatches d USING(op)
          WHERE a.id=guards.owner AND (a.step!='FINAL_SUBMIT' OR d.op IS NOT NULL))`)
        .run(id,subject,asset,prior,expected)
      if (!moved.changes) throw Error('TRANSFER_BLOCKED')
    }
    return 'created'
  })
}

function claim(db,id,version) {
  return transaction(db, () => {
    const r = db.prepare(`UPDATE targets SET state='IN_FLIGHT',version=version+1
      WHERE id=? AND version=? AND stopped=0 AND disputed=0 AND state='QUEUED'
      AND EXISTS(SELECT 1 FROM guards WHERE owner=targets.id
        AND platform=targets.platform AND subject=targets.subject AND asset=targets.asset)`)
      .run(id,version)
    if (!r.changes) return false
    db.prepare('INSERT INTO actions VALUES(?,?,?,?,?,?)').run('op-'+id,id,'FINAL_SUBMIT',0,0,1)
    return true
  })
}

// This stop is serialized with the last check before handoff. Only the current
// live controller can prove a reserved intent never crossed that boundary.
function stop(db,id,version) {
  return transaction(db, () => db.prepare(`UPDATE targets SET stopped=1, version=version+1,
    state=CASE WHEN state='IN_FLIGHT' AND NOT EXISTS(
      SELECT 1 FROM actions JOIN dispatches USING(op) WHERE actions.id=targets.id
    ) THEN 'NOT_SENT' ELSE state END
    WHERE id=? AND version=? AND stopped=0`).run(id,version).changes===1)
}

function dispatch(db,dir,id,version,allowed) {
  if (allowed!==true) {
    stop(db,id,version)
    return false
  }
  const grant = transaction(db, () => db.prepare(`INSERT INTO dispatches(op)
    SELECT a.op FROM actions a JOIN targets t ON a.id=t.id JOIN guards g ON g.owner=t.id
    WHERE t.id=? AND t.version=? AND t.stopped=0 AND t.disputed=0
      AND t.state='IN_FLIGHT' AND a.step='FINAL_SUBMIT'
    ON CONFLICT(op) DO NOTHING`).run(id,version).changes)
  if (!grant) return false
  exitAt('dispatch')
  const remote = new DatabaseSync(join(dir,'observed.db'))
  remote.prepare('INSERT INTO hits VALUES(?,?)').run(id,'op-'+id)
  remote.close()
  return true
}

// Inputs stand for independently correlated observations from a trusted adapter.
// The fixture does not implement platform authentication or real receipt lookup.
function observe(db,id,receipt) {
  if (!receipt || receipt.source!=='platform' || receipt.status!=='PUBLISHED' ||
      ![receipt.work,receipt.op,receipt.platform,receipt.subject].every(value =>
        typeof value==='string' && value.length>0 && value.trim()===value &&
        value.isWellFormed() && !value.includes('\0'))) return false
  return transaction(db, () => {
    const matched = db.prepare(`SELECT t.state,t.disputed,d.op AS sent
      FROM actions a JOIN targets t ON a.id=t.id LEFT JOIN dispatches d USING(op)
      WHERE a.op=? AND a.id=? AND a.step='FINAL_SUBMIT' AND t.subject=? AND t.platform=?`)
      .get(receipt.op,id,receipt.subject,receipt.platform)
    if (!matched) return false
    const {op,work,platform,subject} = receipt
    const added = db.prepare('INSERT INTO observations VALUES(?,?) ON CONFLICT DO NOTHING').run(op,work)
    if (!added.changes) return false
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
  })
}

function proof(id,subject) {
  return {source:'platform',status:'PUBLISHED',op:'op-'+id,work:'work-'+id,platform:'sample',subject}
}

function exitAt(point) {
  if (process.argv[5] === point) process.exit(42)
}

// All previous workers have exited. Never run this sweep beside a live controller.
function recover(db) {
  db.exec("UPDATE targets SET state='UNKNOWN',version=version+1 WHERE state='IN_FLIGHT'")
}

function worker(dir,id,afterIntent=()=>{}) {
  const db = open(dir)
  recover(db)
  exitAt('boot')
  const current = db.prepare('SELECT version,subject FROM targets WHERE id=?').get(id)
  exitAt('before')
  if (claim(db,id,current.version)) {
    exitAt('intent')
    afterIntent(db,id)
    if (dispatch(db,dir,id,current.version+1,true)) {
      exitAt('accepted')
      assert.equal(observe(db,id,proof(id,current.subject)),true)
      exitAt('receipt')
    }
  }
  db.close()
}

function inspect(dir,id,state) {
  const db = new DatabaseSync(join(dir,'local.db'),{readOnly:true})
  try {
    const status = db.prepare('SELECT state FROM targets WHERE id=?').get(id).state
    assert.equal(status,state)
    const count = db.prepare('SELECT count(*) AS n FROM actions WHERE id=?').get(id).n
    assert.equal(count,state==='QUEUED' ? 0 : 1)
    const proofCount = db.prepare('SELECT count(*) AS n FROM proofs JOIN actions USING(op) WHERE id=?').get(id).n
    assert.equal(proofCount,state==='PUBLISHED'?1:0)
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok')
    assert.equal(db.prepare('PRAGMA foreign_key_check').all().length,0)
  } finally {
    db.close()
  }
}

function child(dir,id,point='normal') {
  const p = spawnSync(process.execPath,[fileURLToPath(import.meta.url),'--fixture-child',dir,id,point],
    { encoding:'utf8', timeout:10000 })
  assert.equal(p.status,point==='normal'?0:42,p.error?.message || p.stderr)
}

function hits(dir,id) {
  const remote = new DatabaseSync(join(dir,'observed.db'),{readOnly:true})
  const count = remote.prepare('SELECT count(*) AS n FROM hits WHERE id=?').get(id).n
  remote.close()
  return count
}

if (process.argv[2] === '--fixture-child') {
  worker(process.argv[3],process.argv[4])
} else {
  for (const [point,raw,state,count] of [
    ['before','QUEUED','QUEUED',0],
    ['intent','IN_FLIGHT','UNKNOWN',0],
    ['dispatch','IN_FLIGHT','UNKNOWN',0],
    ['accepted','IN_FLIGHT','UNKNOWN',1],
    ['receipt','PUBLISHED','PUBLISHED',1],
  ]) {
    test('restart after '+point, t => {
      const dir = fixture(t)
      const db = open(dir)
      register(db,'r','a',[['A','one'],['B','two']])
      db.close()
      child(dir,'A')
      child(dir,'B',point)
      inspect(dir,'B',raw)
      assert.equal(hits(dir,'B'),count)
      child(dir,'B','boot')
      inspect(dir,'B',state)
      assert.equal(hits(dir,'B'),count)
      for (let i=0; i<4; i++) {
        child(dir,'A')
        child(dir,'B')
        inspect(dir,'A','PUBLISHED')
        inspect(dir,'B',point==='before'?'PUBLISHED':state)
        assert.equal(hits(dir,'A'),1)
        assert.equal(hits(dir,'B'),point==='before'?1:count)
      }
    })
  }

  test('request identity binds subject, mode, asset and all targets', t => {
    const db = open(fixture(t))
    const targets = [['A','one'],['B','two']]
    assert.equal(register(db,'r','a',targets),'created')
    assert.equal(register(db,'r','a',targets.toReversed()),'replayed')
    for (const change of [['B','other'],['B','two','HANDOFF'],['B','two','QUEUED','other']])
      assert.throws(()=>register(db,'r','a',[targets[0],change]),/ID_CONFLICT/)
    assert.throws(()=>register(db,'r','a',[targets[0]]),/ID_CONFLICT/)
    assert.throws(()=>register(db,'r2','a',[['C','three']]),/UNIQUE/)
    db.close()
  })

  test('a conflict on the last target rolls back the entire new command', t => {
    const db = open(fixture(t))
    register(db,'r','a',[['A','one']])
    assert.throws(()=>register(db,'r3','a3',[['B','two'],['C','one']]),/UNIQUE.*guards/)
    for (const table of ['commands','targets','guards'])
      assert.equal(db.prepare('SELECT count(*) AS n FROM '+table).get().n,1)
    assert.equal(register(db,'r3','a3',[['B','two']]),'created')
    db.close()
  })

  test('two assets can have a first part each, one target gets one final submit', t => {
    const db = open(fixture(t))
    register(db,'r','a',[['A','one']])
    const insert = db.prepare('INSERT INTO actions VALUES(?,?,?,?,?,?)')
    for (const slot of [1,2])
      insert.run('part-'+slot,'A','UPLOAD_PART',slot,1,1)
    assert.throws(()=>insert.run('again','A','UPLOAD_PART',2,1,2),/UNIQUE/)
    assert.throws(()=>insert.run('invalid','A','UPLOAD_PART',1,0,1),/CHECK/)
    assert.equal(claim(db,'A',0),true)
    for (const [slot,part] of [[0,0],[0,null],[null,0],[1,0],[0,1],[0,-1]])
      assert.throws(()=>insert.run('other','A','FINAL_SUBMIT',slot,part,2),/UNIQUE|NOT NULL|CHECK/)
    assert.equal(db.prepare('SELECT count(*) AS n FROM actions').get().n,3)
    db.close()
  })

  test('current version cannot bypass stopped, missing guard or manual state', t => {
    const db = open(fixture(t))
    register(db,'r','a',[['A','one','HANDOFF'],['B','two'],['C','three']])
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

  test('stop between intent and dispatch is durable, revoked eligibility also blocks', t => {
    const dir = fixture(t)
    const db = open(dir)
    register(db,'r','a',[['A','one'],['B','two'],['C','three']])
    worker(dir,'A',(conn,id)=>assert.equal(stop(conn,id,1),true))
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
      child(dir,id)
      inspect(dir,id,'NOT_SENT')
      assert.equal(hits(dir,id),0)
    }
    assert.equal(hits(dir,'C'),0)
  })

  test('dispatch needs an explicit positive eligibility result', t => {
    for (const allowed of [undefined,null,'true',1]) {
      const dir = fixture(t)
      const db = open(dir)
      register(db,'r','a',[['A','one']])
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
    const db = open(dir)
    register(db,'r','a',[['A','one']])
    assert.ok(claim(db,'A',0))
    assert.ok(dispatch(db,dir,'A',1,true))
    assert.equal(dispatch(db,dir,'A',1,true),false)
    assert.ok(stop(db,'A',1))
    inspect(dir,'A','IN_FLIGHT')
    recover(db)
    inspect(dir,'A','UNKNOWN')
    assert.throws(()=>register(db,'r2','a2',[['B','one','QUEUED','video','A',3]]),/TRANSFER_BLOCKED/)
    assert.ok(observe(db,'A',proof('A','one')))
    inspect(dir,'A','PUBLISHED')
    assert.equal(hits(dir,'A'),1)
    db.close()
  })

  test('unresolved evidence and prior uploads block a new owner even with a fresh approval', t => {
    const dir = fixture(t)
    const db = open(dir)
    register(db,'r','a',[['A','one'],['B','two']])
    assert.ok(claim(db,'A',0))
    recover(db)
    assert.ok(stop(db,'A',2))
    assert.throws(()=>register(db,'r2','a2',[['C','one','QUEUED','video','A',3]]),/TRANSFER_BLOCKED/)
    assert.equal(observe(db,'A',proof('A','one')),false)
    assert.equal(db.prepare("SELECT disputed FROM targets WHERE id='A'").get().disputed,1)
    db.prepare('INSERT INTO actions VALUES(?,?,?,?,?,?)').run('upload','B','UPLOAD',1,0,1)
    assert.ok(claim(db,'B',0))
    assert.ok(stop(db,'B',1))
    assert.throws(()=>register(db,'r3','a3',[['D','two','QUEUED','video','B',2]]),/TRANSFER_BLOCKED/)
    assert.equal(db.prepare('SELECT count(*) AS n FROM commands').get().n,1)
    assert.deepEqual([hits(dir,'A'),hits(dir,'B')],[0,0])
    db.close()
  })

  test('transfer checks ownership and version, rolls back, never revives the old sender', t => {
    const dir = fixture(t)
    const db = open(dir)
    register(db,'r','a',[['A','one'],['Z','two']])
    assert.ok(claim(db,'A',0))
    assert.ok(stop(db,'A',1))
    const next = ['B','one','QUEUED','video','A',2]
    assert.throws(()=>register(db,'r2','a2',[[...next.slice(0,5),1]]),/TRANSFER_BLOCKED/)
    assert.throws(()=>register(db,'r2','a2',[next,['C','two']]),/UNIQUE.*guards/)
    assert.equal(db.prepare("SELECT owner FROM guards WHERE subject='one'").get().owner,'A')
    assert.equal(register(db,'r2','a2',[next]),'created')
    assert.equal(register(db,'r2','a2',[next]),'replayed')
    assert.throws(()=>register(db,'r2','a2',[[...next.slice(0,5),1]]),/ID_CONFLICT/)
    assert.throws(()=>register(db,'r3','a3',[['D',...next.slice(1)]]),/TRANSFER_BLOCKED/)
    assert.equal(dispatch(db,dir,'A',1,true),false)
    db.close()
    child(dir,'A')
    child(dir,'B')
    inspect(dir,'A','NOT_SENT')
    inspect(dir,'B','PUBLISHED')
    assert.deepEqual([hits(dir,'A'),hits(dir,'B')],[0,1])
  })

  for (const timing of ['queued','claimed','sent']) {
    test('contradictory old evidence freezes successor when '+timing, t => {
      const dir = fixture(t)
      const db = open(dir)
      register(db,'r','a',[['A','one']])
      assert.ok(claim(db,'A',0))
      assert.ok(stop(db,'A',1))
      register(db,'r2','a2',[['B','one','QUEUED','video','A',2]])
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
        const next = ['C','one','QUEUED','video','B',b.version+1]
        assert.throws(()=>register(db,'r3','a3',[next]),/TRANSFER_BLOCKED/)
      }
      db.close()
      child(dir,'B')
      inspect(dir,'B',({queued:'QUEUED',claimed:'NOT_SENT',sent:'UNKNOWN'})[timing])
      assert.equal(hits(dir,'B'),timing==='sent'?1:0)
    })
  }

  test('one work cannot verify different videos on the same account', t => {
    const dir = fixture(t)
    const db = open(dir)
    for (const [id,subject] of [['A','one'],['B','one'],['C','two']]) {
      register(db,id,id,[[id,subject,'QUEUED',id==='B'?'video-B':'video-A']])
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

  test('one operation with conflicting works keeps both observations across restart', t => {
    const dir = fixture(t)
    const db = open(dir)
    register(db,'r','a',[['A','one']])
    worker(dir,'A')
    const changed = {...proof('A','one'),work:'other'}
    for (let i=0; i<2; i++) assert.equal(observe(db,'A',changed),false)
    db.close()
    child(dir,'A')
    const again = open(dir)
    assert.equal(again.prepare('SELECT disputed FROM targets').get().disputed,1)
    assert.equal(again.prepare('SELECT count(*) AS n FROM observations').get().n,2)
    assert.equal(again.prepare('SELECT work FROM proofs').get().work,'work-A')
    assert.equal(hits(dir,'A'),1)
    again.close()
  })

  test('a late receipt after stop needs the original operation and account', t => {
    const dir = fixture(t)
    const db = open(dir)
    register(db,'r','a',[['A','one'],['B','two']])
    db.close()
    child(dir,'A')
    child(dir,'B','accepted')
    child(dir,'B','boot')
    const restarted = open(dir)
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
    child(dir,'B')
    inspect(dir,'B','PUBLISHED')
    assert.equal(hits(dir,'B'),1)
  })
}

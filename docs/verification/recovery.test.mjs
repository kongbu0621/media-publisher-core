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
    CREATE TABLE proofs(
      op TEXT PRIMARY KEY REFERENCES actions(op), work TEXT NOT NULL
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
  const rows = targets.map(([id, subject, mode='QUEUED', asset='video']) => {
    assert.ok(['QUEUED','HANDOFF'].includes(mode))
    return [id,subject,mode,asset]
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
    for (const [id,subject,mode,asset] of rows) {
      db.prepare('INSERT INTO targets(id,cmd,platform,subject,asset,state) VALUES(?,?,?,?,?,?)')
        .run(id,key,'sample',subject,asset,mode)
      db.prepare('INSERT INTO guards VALUES(?,?,?,?)').run('sample',subject,asset,id)
    }
    return 'created'
  })
}

function claim(db,id,version) {
  return transaction(db, () => {
    const r = db.prepare(`UPDATE targets SET state='IN_FLIGHT',version=version+1
      WHERE id=? AND version=? AND stopped=0 AND state='QUEUED'
      AND EXISTS(SELECT 1 FROM guards WHERE owner=targets.id
        AND platform=targets.platform AND subject=targets.subject AND asset=targets.asset)`)
      .run(id,version)
    if (!r.changes) return false
    db.prepare('INSERT INTO actions VALUES(?,?,?,?,?,?)').run('op-'+id,id,'FINAL_SUBMIT',0,0,1)
    return true
  })
}

// A trusted synthetic observation, separate from the local claim and receiver counter.
function observe(db,id,receipt) {
  if (!receipt || receipt.source!=='platform' || !receipt.work || receipt.status!=='PUBLISHED') return false
  return transaction(db, () => {
    const matched = db.prepare(`SELECT t.id FROM actions a JOIN targets t ON a.id=t.id
      WHERE a.op=? AND a.id=? AND a.step='FINAL_SUBMIT' AND t.subject=? AND t.platform=?
      AND t.state IN ('IN_FLIGHT','UNKNOWN')`).get(receipt.op,id,receipt.subject,receipt.platform)
    if (!matched) return false
    db.prepare('INSERT INTO proofs VALUES(?,?)').run(receipt.op,receipt.work)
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

function worker(dir,id) {
  const db = open(dir)
  recover(db)
  exitAt('boot')
  const current = db.prepare('SELECT version,subject FROM targets WHERE id=?').get(id)
  exitAt('before')
  if (claim(db,id,current.version)) {
    exitAt('intent')
    const remote = new DatabaseSync(join(dir,'observed.db'))
    remote.prepare('INSERT INTO hits VALUES(?,?)').run(id,'op-'+id)
    remote.close()
    exitAt('accepted')
    assert.equal(observe(db,id,proof(id,current.subject)),true)
    exitAt('receipt')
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
      {status:'REVIEWING'},{work:''}])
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

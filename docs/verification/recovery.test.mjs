// Design probe only. No product adapter or network access.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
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
  // No uniqueness on the simulated receiver. Duplicate submissions must be observable.
  remote.exec('CREATE TABLE hits(id TEXT, op TEXT)')
  remote.close()
  const db = open(dir)
  db.exec(`
    CREATE TABLE commands(id TEXT PRIMARY KEY, approval TEXT UNIQUE NOT NULL, digest TEXT NOT NULL) STRICT;
    CREATE TABLE targets(
      id TEXT PRIMARY KEY, cmd TEXT NOT NULL REFERENCES commands(id),
      state TEXT NOT NULL, stopped INTEGER NOT NULL DEFAULT 0, version INTEGER NOT NULL DEFAULT 0
    ) STRICT;
    CREATE TABLE guards(
      platform TEXT NOT NULL, subject TEXT NOT NULL, asset TEXT NOT NULL,
      owner TEXT NOT NULL REFERENCES targets(id), PRIMARY KEY(platform,subject,asset)
    ) STRICT;
    CREATE TABLE actions(
      op TEXT PRIMARY KEY, id TEXT NOT NULL REFERENCES targets(id), step TEXT NOT NULL,
      part INTEGER NOT NULL CHECK(
        (step='UPLOAD_PART' AND part>0) OR
        (step IN ('UPLOAD','DRAFT','FINAL_SUBMIT') AND part=0)
      ), attempt INTEGER NOT NULL, UNIQUE(id,step,part)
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
    db.exec('ROLLBACK')
    throw e
  }
}

// Opaque test values stand for an already verified approval and command digest.
function register(db, key, approval, digest, targets) {
  return transaction(db, () => {
    const old = db.prepare('SELECT digest,approval FROM commands WHERE id=?').get(key)
    if (old) {
      if (old.digest !== digest || old.approval !== approval) throw Error('ID_CONFLICT')
      return 'replayed'
    }
    db.prepare('INSERT INTO commands VALUES(?,?,?)').run(key, approval, digest)
    for (const [id, account, mode = 'QUEUED'] of targets) {
      db.prepare('INSERT INTO targets(id,cmd,state) VALUES(?,?,?)').run(id,key,mode)
      db.prepare('INSERT INTO guards VALUES(?,?,?,?)').run('sample',account,'same-bytes',id)
    }
    return 'created'
  })
}

function claim(db, id, version) {
  return transaction(db, () => {
    const r = db.prepare(`UPDATE targets SET state='IN_FLIGHT',version=version+1
      WHERE id=? AND version=? AND stopped=0 AND state='QUEUED'
      AND EXISTS(SELECT 1 FROM guards WHERE owner=targets.id)`).run(id,version)
    if (!r.changes) return false
    db.prepare('INSERT INTO actions VALUES(?,?,?,?,?)').run('op-'+id,id,'FINAL_SUBMIT',0,1)
    return true
  })
}

function crashAt(point) {
  if (process.argv[5] === point) process.exit(42)
}

function worker(dir,id) {
  const db = open(dir)
  crashAt('before')
  if (claim(db,id,0)) {
    crashAt('intent')
    const remote = new DatabaseSync(join(dir, 'observed.db'))
    remote.prepare('INSERT INTO hits VALUES(?,?)').run(id,'op-'+id)
    remote.close()
    crashAt('accepted')
    db.prepare("UPDATE targets SET state='PUBLISHED',version=version+1 WHERE id=?").run(id)
    crashAt('receipt')
  }
  db.close()
}

// The receiver's hit count is used only as the test oracle. Recovery cannot see it.
function check(dir, id, status) {
  const db = open(dir)
  db.exec("UPDATE targets SET state='UNKNOWN',version=version+1 WHERE state='IN_FLIGHT'")
  assert.equal(db.prepare('SELECT state FROM targets WHERE id=?').get(id).state,status)
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok')
  assert.equal(db.prepare('PRAGMA foreign_key_check').all().length,0)
  db.close()
}

function child(dir,id,point='normal') {
  const p = spawnSync(process.execPath,[fileURLToPath(import.meta.url),'--fixture-child',dir,id,point],
    { encoding:'utf8', timeout:10000 })
  assert.equal(p.status,point==='normal' ? 0 : 42,p.error?.message || p.stderr)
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
  for (const [point,state,count] of [
    ['before','QUEUED',0],['intent','UNKNOWN',0],
    ['accepted','UNKNOWN',1],['receipt','PUBLISHED',1],
  ]) {
    test('restart after '+point, t => {
      const dir = fixture(t)
      const db = open(dir)
      register(db,'r','a','d',[['A','one'],['B','two']])
      db.close()
      child(dir,'A')
      child(dir,'B',point)
      check(dir,'B',state)
      assert.equal(hits(dir,'B'),count)
      for (let i=0; i<4; i++) {
        child(dir,'A')
        child(dir,'B')
        check(dir,'A','PUBLISHED')
        check(dir,'B',point==='before'?'PUBLISHED':state)
        assert.equal(hits(dir,'A'),1)
        assert.equal(hits(dir,'B'),point==='before'?1:count)
      }
    })
  }

  test('request replay, changed payload, approval reuse and all-or-none reservation', t => {
    const db = open(fixture(t))
    const args = ['r','a','d',[['A','one']]]
    assert.equal(register(db,...args),'created')
    assert.equal(register(db,...args),'replayed')
    assert.throws(()=>register(db,'r','a','other',[]),/ID_CONFLICT/)
    assert.throws(()=>register(db,'r2','a','d',[['B','two']]),/UNIQUE/)
    assert.throws(()=>register(db,'r3','a3','d3',[['B','two'],['C','one']]),/UNIQUE/)
    for (const table of ['commands','targets','guards'])
      assert.equal(db.prepare('SELECT count(*) AS n FROM '+table).get().n,1)
    db.close()
  })

  test('attempt changes and noncanonical part numbers cannot create a second submit', t => {
    const db = open(fixture(t))
    register(db,'r','a','d',[['A','one']])
    assert.equal(claim(db,'A',0),true)
    const insert = db.prepare('INSERT INTO actions VALUES(?,?,?,?,?)')
    for (const part of [0,null,1,-1])
      assert.throws(()=>insert.run('other','A','FINAL_SUBMIT',part,2),/UNIQUE|NOT NULL|CHECK/)
    assert.equal(db.prepare('SELECT count(*) AS n FROM actions').get().n,1)
    db.close()
  })

  test('manual handoff, stale version and stop before claim reject dispatch', t => {
    const db = open(fixture(t))
    register(db,'r','a','d',[['A','one','HANDOFF'],['B','two']])
    assert.equal(claim(db,'A',0),false)
    assert.equal(claim(db,'B',3),false)
    db.exec("UPDATE targets SET stopped=1,version=version+1 WHERE id='B'")
    assert.equal(claim(db,'B',0),false)
    assert.equal(claim(db,'B',1),false)
    assert.equal(db.prepare('SELECT count(*) AS n FROM actions').get().n,0)
    db.close()
  })
}

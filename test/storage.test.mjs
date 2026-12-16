import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { digest } from '@kongbu0621/media-platform-specs'
import { Publisher } from '../dist/engine.js'
import { input } from '../examples/local.mjs'
import { event, follow, grant, rig } from './support.mjs'

// Pin the actual writer's maximum page count. No production fault switches.
function full(t, r, table, name = 'execution', when = '', operation = 'INSERT') {
  r.db(`CREATE TABLE filler(b BLOB);
    CREATE TRIGGER fill BEFORE ${operation} ON ${table} ${when}
    BEGIN INSERT INTO filler VALUES(zeroblob(1048576)); END;`, name)
  const proto = DatabaseSync.prototype
  const original = proto.exec
  let writer
  proto.exec = function(sql) {
    if (sql === 'BEGIN IMMEDIATE' && this.location() === join(r.dir, name + '.sqlite')) {
      writer = this
      const pages = this.prepare('PRAGMA page_count').get().page_count
      original.call(this, 'PRAGMA max_page_count=' + pages)
    }
    return original.call(this, sql)
  }
  t.after(() => { proto.exec = original })
  return () => {
    proto.exec = original
    writer.exec('PRAGMA max_page_count=1073741823; DROP TRIGGER fill; DROP TABLE filler')
  }
}
function isFull(e) {
  assert.equal(e.errcode, 13, e.stack)
  return true
}
for (const table of ['guards', 'decisions', 'permits', 'observations']) {
  test('T13 T30 T39 SQLITE_FULL at ' + table, async t => {
    const r = rig(t)
    const { p, adapter, host, db } = r
    const args = grant(host)
    if (table === 'guards') {
      const restore = full(t, r, table, 'execution', "WHEN (SELECT count(*) FROM guards)=1")
      assert.throws(() => p.confirm(...args), isFull)
      restore()
      assert.equal(db('SELECT * FROM targets').length, 0)
      assert.equal(p.get('demo'), null)
      assert.throws(() => p.confirm(...args), /RECOVERY_REQUIRED/)
      p.recover()
      assert.equal(p.confirm(...args).targets.length, 2)
      return
    }
    const [a, b] = p.confirm(...args).targets
    const restore = full(t, r, table)
    if (table === 'decisions') assert.throws(() => p.withdraw(...args, a), isFull)
    else await assert.rejects(p.run(a.targetId, 0), isFull)
    restore()
    assert.equal(adapter.hits().length, Number(table === 'observations'))
    await assert.rejects(p.run(b.targetId, 0), /RECOVERY_REQUIRED/)
    p.recover()
    const expected = { decisions: 'CANCELLED', permits: 'UNKNOWN', observations: 'PUBLISHED' }
    assert.equal(p.target(a.targetId).state, expected[table])
    await assert.rejects(p.run(a.targetId, p.target(a.targetId).version), /NOT_RUNNABLE/)
    assert.equal((await p.run(b.targetId, 0)).target.verified, true)
    assert.equal(adapter.hits().length, 1 + Number(table === 'observations'))
  })
}
test('T32 T63 rollback, omitted tombstone and late confirmation', t => {
  const { host, p, db } = rig(t)
  const args = grant(host)
  const subject = args[1].targets[0]
  db("CREATE TRIGGER fail BEFORE INSERT ON commands BEGIN SELECT RAISE(ROLLBACK,'original'); END;")
  assert.throws(() => p.withdraw(...args, subject), /original/)
  assert.equal(p.get('demo'), null)
  db("DROP TRIGGER fail; CREATE TRIGGER fail BEFORE INSERT ON commands BEGIN SELECT RAISE(IGNORE); END;")
  assert.throws(() => p.recover(), /WRITE_NOT_CONFIRMED/)
  assert.equal(p.get('demo'), null)
  assert.equal(host.withdrawals().length, 1)
  db('DROP TRIGGER fail')
  p.recover()
  assert.equal(p.confirm(...args).status, 'WITHDRAWN')
})
test('T33 host remains serialized during permit and releases before adapter', async t => {
  const { p, dir, register } = rig(t, { platform: { accepted() { lock.exec('BEGIN IMMEDIATE; ROLLBACK') } } })
  const [a] = register()
  const lock = new DatabaseSync(join(dir, 'host.sqlite'))
  t.after(() => lock.close())
  const prepare = DatabaseSync.prototype.prepare
  let busy = false
  DatabaseSync.prototype.prepare = function(sql) {
    if (sql.startsWith('INSERT INTO permits')) {
      assert.throws(() => lock.exec('BEGIN IMMEDIATE'), /locked/)
      busy = true
    }
    return prepare.call(this, sql)
  }
  try { assert.equal((await p.run(a.targetId, 0)).target.verified, true) }
  finally { DatabaseSync.prototype.prepare = prepare }
  assert.equal(busy, true)
})
test('T47 T49 T50 cold, busy and deferred commit failure invalidate the term', async t => {
  const { p, host, db, dir, adapter } = rig(t, { cold: true })
  const args = grant(host)
  assert.throws(() => p.confirm(...args), /RECOVERY_REQUIRED/)
  p.recover()
  const [a] = p.confirm(...args).targets
  const lock = new DatabaseSync(join(dir, 'execution.sqlite'))
  try {
    lock.exec('BEGIN IMMEDIATE')
    assert.throws(() => p.recover(), /locked/)
  } finally { lock.close() }
  await assert.rejects(p.run(a.targetId, 0), /RECOVERY_REQUIRED/)
  p.recover()
  db(`CREATE TABLE injection(id TEXT REFERENCES targets(id) DEFERRABLE INITIALLY DEFERRED);
  CREATE TRIGGER defer AFTER INSERT ON permits BEGIN INSERT INTO injection VALUES('absent'); END;`)
  await assert.rejects(p.run(a.targetId, 0), /FOREIGN KEY/)
  assert.equal(db('SELECT * FROM permits').length, 0)
  assert.equal(adapter.hits().length, 0)
  p.recover()
  assert.equal(p.target(a.targetId).state, 'UNKNOWN')
})
test('T44 delivery failure plus state-write failure preserve both causes', async t => {
  const { p, db, adapter, register } = rig(t, {
    engine: {
      checkpoint(stage) {
        if (stage === 'PERMITTED') {
          db("CREATE TRIGGER fail BEFORE UPDATE ON targets BEGIN SELECT RAISE(ROLLBACK,'device'); END;")
          throw Error('interrupted')
        }
      }
    }
  })
  const [a] = register()
  await assert.rejects(p.run(a.targetId, 0), e => {
    assert.ok(e instanceof AggregateError)
    assert.deepEqual(e.errors.map(e => e.message), ['interrupted', 'device'])
    return true
  })
  db('DROP TRIGGER fail')
  p.recover()
  assert.equal(p.target(a.targetId).state, 'UNKNOWN')
  assert.equal(adapter.hits().length, 0)
})
for (const table of ['actions', 'decisions', 'observations', 'proofs', 'published', 'wrong-proof']) {
  test('T36 T56 T63 T64 T69 omit or misbind ' + table, async t => {
    const { register, db, p, adapter, host } = rig(t)
    const data = input()
    if (table === 'decisions') data.targets[0].mode = 'MANUAL'
    const [a] = register(data)
    const clause = table === 'published' ? "BEFORE UPDATE ON targets WHEN NEW.state='PUBLISHED'" : 'BEFORE INSERT ON ' + table
    db(table === 'wrong-proof' ? "CREATE TRIGGER omit AFTER INSERT ON proofs BEGIN UPDATE proofs SET subject='elsewhere'; END;" :
      'CREATE TRIGGER omit ' + clause + ' BEGIN SELECT RAISE(IGNORE); END;')
    const delivered = !['actions', 'decisions'].includes(table)
    await assert.rejects(table === 'decisions' ? p.beginHandoff(a.targetId, 0) : p.run(a.targetId, 0), /WRITE_NOT_CONFIRMED|MISSING_PROOF/)
    assert.equal(adapter.hits().length, Number(delivered))
    assert.equal(host.inbox().length, Number(delivered))
    assert.equal(db('SELECT * FROM proofs').length, 0)
    db('DROP TRIGGER omit')
    p.recover()
    assert.equal(p.target(a.targetId).verified, delivered)
    assert.equal(db('SELECT * FROM observations').length, Number(delivered))
  })
}
for (const manual of [false, true]) {
  test('T52 version headroom and exact integer limit ' + manual, async t => {
    const { p, db, register, adapter } = rig(t)
    const data = input()
    if (manual) for (const x of data.targets) x.mode = 'MANUAL'
    const [a, b] = register(data)
    const room = manual ? 3 : 5
    for (const [i, x] of [a, b].entries()) {
      const raw = JSON.parse(db('SELECT body FROM targets WHERE id=?', 'execution', x.targetId)[0].body)
      raw.version = Number.MAX_SAFE_INTEGER - room + i
      db('UPDATE targets SET version=?,body=? WHERE id=?', 'execution', raw.version, JSON.stringify(raw), x.targetId)
      db('UPDATE history SET version=?,seal=? WHERE id=?', 'execution', raw.version, digest(raw), x.targetId)
    }
    const start = (x, v) => manual ? p.beginHandoff(x.targetId, v) : p.run(x.targetId, v)
    for (const v of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1]) await assert.rejects(start(a, v), /INVALID_INTEGER/)
    await assert.rejects(start(b, p.target(b.targetId).version), /VERSION_LIMIT/)
    const result = (await start(a, p.target(a.targetId).version)).target
    p.cancel(a.targetId, result.version)
    if (manual) {
      adapter.emit(event(result))
      p.sync()
      assert.equal(p.target(a.targetId).version, Number.MAX_SAFE_INTEGER)
    }
    assert.equal(adapter.hits().length, 1)
  })
  test('T36 T65 T66 T67 T68 T69 rollback of projection cannot reactivate an old owner ' + manual, async t => {
    const { p, db, register, adapter } = rig(t)
    const data = input()
    if (manual) data.targets[0].mode = 'MANUAL'
    const [a, b] = register(data)
    const old = db('SELECT * FROM targets WHERE id=?', 'execution', a.targetId)[0]
    if (manual) await p.beginHandoff(a.targetId, 0)
    else p.cancel(a.targetId, 0)
    db('UPDATE targets SET state=?,version=0,body=? WHERE id=?', 'execution', old.state, old.body, a.targetId)
    assert.throws(() => p.cancel(a.targetId, 0), /HISTORY_MISMATCH/)
    await assert.rejects(manual ? p.beginHandoff(a.targetId, 0) : p.run(a.targetId, 0), /HISTORY_MISMATCH/)
    assert.equal((await p.run(b.targetId, 0)).target.verified, true)
    assert.equal(adapter.hits().length, 1 + Number(manual))
  })
}
test('T64 T65 T66 no branch after losing guard or pointing to predecessor', async t => {
  const { p, register, db, adapter } = rig(t)
  const [a, b] = register()
  p.cancel(a.targetId, 0)
  const prior = follow(p.target(a.targetId))
  const [next] = register(prior, 'next')
  await p.run(next.targetId, 0)
  for (const mode of ['DIRECT', 'MANUAL']) {
    prior.targets[0].mode = mode
    db('UPDATE guards SET owner=? WHERE owner=?', 'execution', a.targetId, next.targetId)
    assert.throws(() => register(prior, 'branch-' + mode), /WORK_PROTECTED/)
    db('DELETE FROM guards WHERE owner=?', 'execution', a.targetId)
    assert.throws(() => register(prior, 'missing-' + mode), /WORK_PROTECTED/)
    assert.throws(() => register(input(), 'root-' + mode), /DUPLICATE_WORK/)
  }
  await p.run(b.targetId, 0)
  assert.equal(adapter.hits().length, 2)
  assert.equal(db('SELECT * FROM proofs').length, 2)
})

for (const table of ['source', 'host']) test('T55 T58 T59 T61 T62 restore retained original after ' + table + ' write failure', async t => {
  const r = rig(t)
  const { p, register, adapter, db, opts, host } = r
  const [a] = register()
  const restore = full(t, r, 'inbox', table)
  await assert.rejects(p.run(a.targetId, 0), isFull)
  assert.equal(p.target(a.targetId).verified, false)
  assert.equal(adapter.pending().length, Number(table === 'source'))
  assert.equal(db('SELECT * FROM inbox', 'source').length, Number(table === 'host'))
  restore()
  await p.close()
  const q = new Publisher(opts)
  t.after(() => q.close())
  const pending = adapter.pending.bind(adapter)
  adapter.pending = () => { throw Error('sender unavailable') }
  assert.throws(() => q.recover(), /unavailable/)
  assert.equal(q.target(a.targetId).verified, false)
  adapter.pending = pending
  host.revoke('demo', a)
  q.recover()
  q.sync()
  assert.equal(q.target(a.targetId).verified, true)
  assert.equal(q.target(a.targetId).observations.length, 1)
  assert.equal(adapter.hits().length, 1)
})
test('T55 T60 verification rejects a rewritten retained original', async t => {
  let block = true
  const { p, register, host, db, adapter } = rig(t, {
    host: {
      checkpoint(stage) {
        if (block && stage === 'STAGED') throw Error('disconnect')
      }
    }
  })
  const [a, b] = register()
  await assert.rejects(p.run(a.targetId, 0), /disconnect/)
  block = false
  const orig = host.inbox()[0]
  const wrong = { ...orig, source: 'different', stableAccountId: b.stableAccountId }
  const change = e => db('UPDATE inbox SET data=?,seal=?', 'host', JSON.stringify(e), digest(e))
  change(wrong)
  assert.throws(() => p.recover())
  assert.equal(p.target(a.targetId).verified, false)
  await assert.rejects(p.run(b.targetId, 0), /RECOVERY_REQUIRED/)
  change(orig)
  p.recover()
  assert.equal(p.target(a.targetId).verified, true)
  assert.equal(adapter.hits().length, 1)
})
for (const mode of ['DIRECT', 'MANUAL']) for (const mismatch of ['actions', 'commands']) {
  test('T25 T53 T57 T61 T68 late opposite evidence, temporarily missing ' + mismatch + ' ' + mode, async t => {
    let deny = true
    const { p, adapter, register, db, host } = rig(t, {
      engine: {
        checkpoint(stage) {
          if (stage === 'INTENT' && deny) throw Error('not authorized')
        }
      }
    })
    const [a, b] = register()
    await assert.rejects(p.run(a.targetId, 0), /not authorized/)
    const old = p.target(a.targetId)
    assert.equal(old.state, 'NOT_SENT')
    assert.throws(() => register(follow(old, mode), 'premature'), /TRANSFER_BLOCKED/)
    p.cancel(a.targetId, old.version)
    const [next] = register(follow(p.target(a.targetId), mode), 'next')
    deny = false
    const raw = event(old)
    adapter.emit(raw)
    raw.source = 'mutated'
    const original = db('SELECT * FROM ' + mismatch)[0]
    if (mismatch === 'actions') db('DELETE FROM actions')
    else db("UPDATE commands SET seal='broken' WHERE request='demo'")
    p.sync()
    assert.equal(host.inbox()[0].source, 'local')
    const execute = () => mode === 'DIRECT' ? p.run(next.targetId, 0) : p.beginHandoff(next.targetId, 0)
    await assert.rejects(execute(), /EVIDENCE_PENDING/)
    if (mismatch === 'actions') db('INSERT INTO actions VALUES(?,?,?,?,?,?)', 'execution', ...Object.values(original))
    else db("UPDATE commands SET seal=? WHERE request='demo'", 'execution', original.seal)
    db(`CREATE TRIGGER deny BEFORE UPDATE ON targets WHEN NEW.id='${next.targetId}'
      BEGIN SELECT RAISE(IGNORE); END;`)
    assert.throws(() => p.sync(), /WRITE_NOT_CONFIRMED/)
    assert.equal(db('SELECT * FROM observations').length, 0)
    assert.equal(host.inbox().length, 1)
    db('DROP TRIGGER deny')
    p.recover()
    assert.equal(p.target(a.targetId).disputed, true)
    assert.equal(p.target(next.targetId).disputed, true)
    assert.equal(p.target(a.targetId).observations.length, 1)
    await assert.rejects(execute())
    assert.equal((await p.run(b.targetId, 0)).target.verified, true)
    assert.equal(adapter.hits().length, 1)
    assert.equal(host.inbox().length, 0)
  })
}
for (const first of ['ack', 'revoke']) for (const mode of ['DIRECT', 'MANUAL']) {
  test('T39 T42 T48 T63 T70 independent pauses after restart ' + first + ' ' + mode, async t => {
    const r = rig(t)
    const { p, register, adapter, host, opts, db } = r
    const data = input()
    data.targets[1].mode = mode
    const [a, b] = register(data)
    db('CREATE TRIGGER noack BEFORE DELETE ON inbox BEGIN SELECT RAISE(IGNORE); END;', 'source')
    await assert.rejects(p.run(a.targetId, 0), /WRITE_NOT_CONFIRMED/)
    const restore = full(t, r, 'revoked', 'host')
    assert.throws(() => host.revoke('demo', b), isFull)
    restore()
    await p.close()
    const q = new Publisher(opts)
    t.after(() => q.close())
    const resume = () => mode === 'DIRECT' ? q.run(b.targetId, 0) : q.beginHandoff(b.targetId, 0)
    const enable = () => db('DROP TRIGGER noack', 'source')
    if (first === 'ack') {
      enable()
      q.recover()
      await assert.rejects(resume(), /HOST_PAUSED/)
      host.revoke('demo', b)
    } else {
      host.revoke('demo', b)
      assert.throws(() => q.recover(), /WRITE_NOT_CONFIRMED/)
      await assert.rejects(resume(), /RECOVERY_REQUIRED/)
      enable()
    }
    q.recover()
    await assert.rejects(resume(), /REVOKED/)
    assert.equal(adapter.hits().length, 1)
    assert.equal(q.target(a.targetId).observations.length, 1)
    q.cancel(b.targetId, 0)
    const [c] = q.confirm(...grant(host, follow(q.target(b.targetId)), 'fresh')).targets
    assert.equal((await q.run(c.targetId, 0)).target.verified, true)
    assert.equal(adapter.hits().length, 2)
  })
}

test('T13 T37 SQLITE_FULL between permit commit and the continuity witness', async t => {
  let restore
  const r = rig(t, { engine: { checkpoint(stage) {
    if (stage === 'INTENT') restore = full(t, r, 'witness', 'continuity', '', 'UPDATE')
  } } })
  const { p, db, register, adapter } = r
  const [a] = register()
  await assert.rejects(p.run(a.targetId, 0), error => {
    assert.ok(error instanceof AggregateError)
    assert.equal(error.errors.length, 2)
    return error.errors.every(isFull)
  })
  restore()
  assert.equal(db('SELECT * FROM permits').length, 1)
  assert.equal(db('SELECT previous FROM continuity')[0].previous, db('SELECT stamp FROM witness', 'continuity')[0].stamp)
  await assert.rejects(p.run(a.targetId, 1), /RECOVERY_REQUIRED/)
  p.recover()
  const after = p.target(a.targetId)
  assert.equal(after.state, 'UNKNOWN')
  await assert.rejects(p.run(a.targetId, after.version), /NOT_RUNNABLE/)
  assert.equal(db('SELECT current FROM continuity')[0].current, db('SELECT stamp FROM witness', 'continuity')[0].stamp)
  assert.equal(adapter.hits().length, 0)
})

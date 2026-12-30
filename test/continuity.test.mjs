import { test } from 'node:test'
import assert from 'node:assert/strict'
import { copyFileSync, renameSync, existsSync, linkSync, unlinkSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { digest } from '@kongbu0621/media-platform-specs'
import { Publisher, inspect } from '../dist/engine.js'
import { SimulatedHost } from '../dist/simulation.js'
import { input, media } from '../examples/local.mjs'
import { rig, event, follow, grant } from './support.mjs'

for (const role of ['controller', 'execution', 'continuity', 'host', 'source', 'receiver', 'simulation-progress']) {
  test('T13 replacing a live database during materialization blocks delivery: ' + role, async t => {
    let accepted = 0
    const { p, register, dir } = rig(t, { platform: { accepted: () => { accepted++ } } })
    const [a] = register()
    const file = join(dir, role + '.sqlite')
    const pending = p.run(a.targetId, 0)
    renameSync(file, file + '.original')
    try {
      copyFileSync(file + '.original', file)
      const [outcome] = await Promise.allSettled([pending])
      assert.equal(accepted, 0)
      assert.equal(outcome.status, 'rejected')
    } finally { renameSync(file + '.original', file) }
    assert.throws(() => p.recover(), /STORE_REPLACED/)
  })
}

for (const cut of ['dispatch', 'receipt']) {
  test('T13 T38 control file changed in the final host sample at ' + cut, async t => {
    let armed = false, changed = false, calls = 0
    const { p, host, adapter, dir, register } = rig(t, { host: { clock: () => {
      if (armed && !changed) {
        renameSync(file, file + '.moved')
        changed = true
        copyFileSync(file + '.moved', file)
      }
      return 100
    } } })
    const file = join(dir, 'controller.sqlite')
    const [a] = register()
    const decide = host.decide.bind(host)
    host.decide = (q, apply) => {
      decide(q, apply)
      if (q.point === 'DELIVER' && calls === Number(cut === 'receipt')) armed = true
    }
    const perform = adapter.perform.bind(adapter)
    adapter.perform = (...args) => { calls++; return perform(...args) }
    try {
      const [outcome] = await Promise.allSettled([p.run(a.targetId, 0)])
      assert.equal(changed, true)
      assert.equal(outcome.status, 'rejected')
      assert.equal(calls, Number(cut === 'receipt'))
      assert.deepEqual(adapter.hits(), [])
    } finally { if (changed) renameSync(file + '.moved', file) }
  })
}

for (const fault of ['missing', 'hardlink', 'symlink']) {
  test('T13 a live control file must stay unique and canonical: ' + fault, async t => {
    const { p, dir } = rig(t)
    const file = join(dir, 'controller.sqlite')
    const other = file + '.other'
    p.assertStorage()
    if (fault === 'hardlink') linkSync(file, other)
    else {
      renameSync(file, other)
      if (fault === 'symlink') symlinkSync(other, file)
    }
    try { assert.throws(() => p.assertStorage(), /STORE_REPLACED/) }
    finally {
      if (fault === 'hardlink') unlinkSync(other)
      else renameSync(other, file)
    }
    assert.throws(() => p.assertRequestIndex([]), /STORE_REPLACED/)
  })
}

for (const mode of ['DIRECT', 'LOST', 'MANUAL', 'STAGED', 'CANCEL']) {
  test('T13 T65 older execution file from the same instance cannot replay ' + mode, async t => {
    const { p, register, dir, opts, adapter, host } = rig(t, { platform: { lost: () => mode === 'LOST' } })
    const data = input()
    if (mode === 'MANUAL' || mode === 'STAGED') data.targets[0].mode = mode
    const [a] = register(data)
    await p.close()
    const file = join(dir, 'execution.sqlite')
    copyFileSync(file, file + '.before')
    const q = new Publisher(opts)
    try {
      q.recover()
      if (mode === 'CANCEL') q.cancel(a.targetId, 0)
      else if (mode === 'MANUAL') await q.beginHandoff(a.targetId, 0)
      else if (mode === 'LOST') await assert.rejects(q.run(a.targetId, 0), /RESPONSE_LOST/)
      else await q.run(a.targetId, 0)
    } finally { await q.close() }
    renameSync(file, file + '.current')
    renameSync(file + '.before', file)
    assert.equal(inspect(dir, 'demo', host).targets[0].state, a.state)
    for (const initialize of [false, true]) {
      let stale
      try {
        assert.throws(() => { stale = new Publisher({ ...opts, initialize }) }, /STORE_ROLLBACK/)
      } finally { await stale?.close() }
    }
    renameSync(file + '.current', file)
    const restored = new Publisher(opts)
    t.after(() => restored.close())
    restored.recover()
    const state = restored.target(a.targetId)
    assert.equal(state.state, { DIRECT: 'PUBLISHED', LOST: 'UNKNOWN', MANUAL: 'HANDOFF',
      STAGED: 'UPLOADED', CANCEL: 'CANCELLED' }[mode])
    assert.equal(adapter.hits().length, Number(mode !== 'CANCEL'))
  })
}

test('T13 missing witness is never recreated behind an existing ledger', async t => {
  const { p, register, dir, opts, host } = rig(t)
  const [a] = register()
  await p.run(a.targetId, 0)
  await p.close()
  const file = join(dir, 'continuity.sqlite')
  renameSync(file, file + '.saved')
  assert.throws(() => new Publisher({ ...opts, initialize: true }), /MISSING_STORE/)
  assert.equal(existsSync(file), false)
  assert.equal(inspect(dir, 'demo', host).verified, 1)
})

function project(db, target, edit) {
  const raw = JSON.parse(db('SELECT body FROM targets WHERE id=?', 'execution', target.targetId)[0].body)
  edit(raw)
  raw.version++
  db('UPDATE targets SET version=?,state=?,body=? WHERE id=?', 'execution',
    raw.version, raw.state, JSON.stringify(raw), target.targetId)
  db('INSERT INTO history VALUES(?,?,?)', 'execution', target.targetId, raw.version, digest(raw))
}

for (const state of ['PUBLISHED', 'NOT_SENT', 'REJECTED', 'UPLOADED']) {
  test('T36 T69 higher projection cannot invent a result ' + state, async t => {
    const { p, register, db, host, adapter, dir } = rig(t, { platform: { lost: () => true } })
    const data = input()
    if (state === 'UPLOADED') data.targets[0].mode = 'STAGED'
    const [a, b] = register(data)
    if (state !== 'PUBLISHED') await assert.rejects(p.run(a.targetId, 0), /RESPONSE_LOST/)
    p.cancel(a.targetId, p.target(a.targetId).version)
    const stopped = p.target(a.targetId)
    project(db, a, raw => {
      raw.state = state
      if (raw.operations.length) raw.operations.at(-1).status = state
    })
    const failure = /STATE_MISMATCH|OUTCOME_MISMATCH/
    assert.throws(() => p.target(a.targetId), failure)
    assert.throws(() => inspect(dir, 'demo', host), failure)
    assert.throws(() => p.cancel(a.targetId, stopped.version), failure)
    assert.equal(p.target(b.targetId).state, 'QUEUED')
    const updated = { ...stopped, version: stopped.version + 1 }
    assert.throws(() => register(follow(updated), 'again'), failure)
    assert.equal(p.get('again'), null)
    assert.equal(adapter.hits().length, Number(state !== 'PUBLISHED'))
  })
}

test('T15 T20 altered object in a newer projection cannot reach the next step', async t => {
  const { p, register, db, adapter } = rig(t)
  const data = input()
  data.targets[0].mode = 'STAGED'
  const [a] = register(data)
  const uploaded = (await p.run(a.targetId, 0)).target
  project(db, a, raw => { raw.objects[0].remoteId = 'substitute' })
  await assert.rejects(p.run(a.targetId, uploaded.version + 1), /OBJECT_MISMATCH/)
  assert.equal(adapter.hits().length, 1)
})

test('T24 T69 clearing a dispute flag cannot restore a verified publication', async t => {
  const { p, register, db, adapter } = rig(t)
  const [a] = register()
  const done = (await p.run(a.targetId, 0)).target
  adapter.emit(event(done, { workId: 'another' }))
  p.sync()
  assert.equal(p.get('demo').verified, 0)
  project(db, a, raw => { raw.disputed = false })
  assert.throws(() => p.get('demo'), /DECISION_MISMATCH/)
})

test('T08 compatible UNKNOWN polls preserve partial work references in either order', async t => {
  for (const revision of [null, 7]) for (const refs of [[null, 'latest'], ['latest', null]]) {
    const { p, register, adapter } = rig(t, { platform: { lost: () => true } })
    const [a] = register()
    await assert.rejects(p.run(a.targetId, 0), /RESPONSE_LOST/)
    const pending = p.target(a.targetId)
    for (const workId of refs) adapter.emit(event(pending, { status: 'UNKNOWN', revision, workId, visibility: null }))
    p.sync()
    assert.equal(p.target(a.targetId).disputed, false)
    adapter.emit(event(pending, { revision: 1 }))
    p.sync()
    assert.equal(p.target(a.targetId).observations.length, 3)
    assert.equal(p.get('demo').verified, 1)
    assert.equal(adapter.hits().length, 1)
  }
})

test('T09 T27 T43 access reentry cannot replace a live borrower or close its writer', async t => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  let opens = 0, closes = 0
  const { p, register, host, adapter, opts } = rig(t, { engine: { media: {
    async open(file) {
      opens++
      entered.resolve()
      await release.promise
      const reader = await media.open(file)
      return { ...reader, close() { closes++ } }
    }
  } } })
  const [a] = register()
  let nested, closing
  host.access = () => {
    host.access = () => true
    nested = p.run(a.targetId, 0).catch(error => error)
    try { closing = p.close() } catch (error) { closing = error }
    return true
  }
  const task = p.run(a.targetId, 0).catch(error => error)
  await entered.promise
  const end = p.close()
  release.resolve()
  await Promise.all([task, nested, end])
  assert.equal((await nested).message, 'CONTROLLER_UNAVAILABLE')
  assert.equal(closing.message, 'CONTROLLER_UNAVAILABLE')
  assert.deepEqual([opens, closes, adapter.hits().length], [1, 1, 0])
  await new Publisher(opts).close()
})

test('T38 T46 a swallowed duplicate host reply invalidates delivery', async t => {
  const { p, register, host, adapter } = rig(t)
  const [a] = register()
  const decide = host.decide.bind(host)
  host.decide = (q, apply) => decide(q, reply => {
    apply(reply)
    if (q.point === 'DELIVER') assert.throws(() => apply(reply), /INVALID_REPLY/)
  })
  await assert.rejects(p.run(a.targetId, 0), /INVALID_REPLY/)
  assert.equal(p.target(a.targetId).state, 'UNKNOWN')
  assert.equal(adapter.hits().length, 0)
})

test('T13 T37 a missing continuity update rolls the entire intent back', async t => {
  const { p, db, adapter, register } = rig(t)
  const [a] = register()
  db('CREATE TRIGGER skip BEFORE UPDATE ON continuity BEGIN SELECT RAISE(IGNORE); END;')
  await assert.rejects(p.run(a.targetId, 0), /WRITE_NOT_CONFIRMED/)
  assert.equal(db('SELECT * FROM actions').length, 0)
  assert.equal(adapter.hits().length, 0)
  db('DROP TRIGGER skip')
  await assert.rejects(p.run(a.targetId, 0), /RECOVERY_REQUIRED/)
  p.recover()
  assert.equal((await p.run(a.targetId, 0)).target.verified, true)
})

test('T13 T39 T59 witness write failure after observation keeps exact inbox and blocks the term', async t => {
  const { p, host, register, db, adapter, opts } = rig(t, {
    platform: { accepted() {
      db('CREATE TRIGGER skip BEFORE UPDATE ON witness BEGIN SELECT RAISE(IGNORE); END;', 'continuity')
    } }
  })
  const [a, b] = register()
  await assert.rejects(p.run(a.targetId, 0), error => {
    // Observation and owner settlement each try to confirm the same link.
    assert.ok(error instanceof AggregateError)
    assert.deepEqual(error.errors.map(e => e.message), ['WRITE_NOT_CONFIRMED', 'WRITE_NOT_CONFIRMED'])
    return true
  })
  assert.equal(host.inbox()[0].eventId, p.target(a.targetId).observations[0].eventId)
  await assert.rejects(p.run(b.targetId, 0), /RECOVERY_REQUIRED/)
  assert.throws(() => p.recover(), /WRITE_NOT_CONFIRMED/)
  await p.close()
  db('DROP TRIGGER skip', 'continuity')
  const q = new Publisher(opts)
  t.after(() => q.close())
  q.recover()
  assert.equal(q.get('demo').verified, 1)
  assert.equal(host.inbox().length, 0)
  assert.equal(db('SELECT * FROM observations').length, 1)
  assert.equal(db('SELECT * FROM proofs').length, 1)
  assert.equal(adapter.hits().length, 1)
})

test('T13 T36 busy witness blocks manual display even with a durable handoff', async t => {
  const { p, register, adapter, dir, db } = rig(t)
  const data = input()
  data.targets[0].mode = 'MANUAL'
  const [a] = register(data)
  const lock = new DatabaseSync(join(dir, 'continuity.sqlite'))
  try {
    lock.exec('BEGIN IMMEDIATE')
    await assert.rejects(p.beginHandoff(a.targetId, 0), /locked/)
    assert.equal(db("SELECT * FROM decisions WHERE kind='HANDOFF'").length, 1)
  } finally { lock.close() }
  p.recover()
  const after = p.target(a.targetId)
  assert.equal(after.next, 'VERIFY_ONLY')
  await assert.rejects(p.beginHandoff(a.targetId, after.version), /NOT_RUNNABLE/)
  assert.equal(adapter.hits().length, 0)
})

for (const action of ['revoke', 'withdraw']) {
  test('T42 T70 failed ' + action + ' at another connection survives restart', async t => {
    const current = nonce => ({ nonce, epoch: 'supervisor', active: true })
    const { p, adapter, host, dir, opts, db } = rig(t, { host: { current } })
    const args = grant(host)
    const [a, b] = p.confirm(...args).targets
    const second = new SimulatedHost(dir, adapter, { clock: () => 100, current })
    db('CREATE TRIGGER skip BEFORE INSERT ON revoked BEGIN SELECT RAISE(IGNORE); END;', 'host')
    try {
      if (action === 'revoke') assert.throws(() => second.revoke('demo', a), /WRITE_NOT_CONFIRMED/)
      else {
        const command = JSON.parse(db('SELECT data FROM grants', 'host')[0].data)
        assert.throws(() => second.withdraw(command, a), /WRITE_NOT_CONFIRMED/)
      }
    } finally { second.close() }
    db('DROP TRIGGER skip', 'host')
    await assert.rejects(p.run(a.targetId, 0), /HOST_PAUSED/)
    await p.close()
    const fresh = new SimulatedHost(dir, adapter, { clock: () => 100, current })
    const q = new Publisher({ ...opts, host: fresh })
    t.after(async () => { await q.close(); fresh.close() })
    q.recover()
    await assert.rejects(q.run(b.targetId, 0), /HOST_PAUSED/)
    fresh.revoke('demo', a)
    if (action === 'withdraw') {
      await assert.rejects(q.run(b.targetId, 0), /HOST_PAUSED/)
      q.withdraw(...args, a)
      assert.ok(q.target(a.targetId).stopped)
    }
    await assert.rejects(q.run(a.targetId, q.target(a.targetId).version),
      action === 'withdraw' ? /NOT_RUNNABLE/ : /REVOKED/)
    await q.run(b.targetId, 0)
    assert.deepEqual(adapter.hits().map(d => d.targetId), [b.targetId])
  })
}

test('T41 T42 another connection failing revocation during the last decision stops delivery', async t => {
  let armed = false
  const { p, register, dir, adapter } = rig(t, {
    host: { clock() {
      if (armed) {
        armed = false
        assert.throws(() => second.revoke('demo', a), /locked/)
      }
      return 100
    } }, engine: { checkpoint(stage) { armed = stage === 'PERMITTED' } }
  })
  const [a] = register()
  const second = new SimulatedHost(dir, adapter)
  t.after(() => second.close())
  await assert.rejects(p.run(a.targetId, 0), /HOST_PAUSED/)
  assert.equal(p.target(a.targetId).state, 'UNKNOWN')
  assert.equal(adapter.hits().length, 0)
})

test('T42 T70 failed pause retains local control and saves revocation on the working store', async t => {
  const { p, host, db, adapter, dir } = rig(t)
  const args = grant(host)
  const [a, b] = p.confirm(...args).targets
  const lock = new DatabaseSync(join(dir, 'source.sqlite'))
  try {
    lock.exec('BEGIN IMMEDIATE')
    assert.throws(() => host.revoke('demo', a), /locked/)
  } finally { lock.close() }
  assert.equal(db('SELECT * FROM revoked', 'host').length, 1)
  p.recover()
  await assert.rejects(p.run(b.targetId, 0), /HOST_PAUSED/)
  p.withdraw(...args, a)
  assert.equal(p.target(a.targetId).state, 'CANCELLED')
  await assert.doesNotReject(p.run(b.targetId, 0))
  assert.equal(adapter.hits().length, 1)
})

test('T42 both writes fail and retain separate causes until revocation retry', async t => {
  const { p, register, host, db, adapter } = rig(t)
  const [a, b] = register()
  for (const [file, table] of [['source', 'pauses'], ['host', 'revoked']])
    db('CREATE TRIGGER skip BEFORE INSERT ON ' + table + ' BEGIN SELECT RAISE(IGNORE); END;', file)
  assert.throws(() => host.revoke('demo', a), error => {
    assert.ok(error instanceof AggregateError)
    assert.deepEqual(error.errors.map(e => e.message), ['PAUSE_NOT_SAVED', 'WRITE_NOT_CONFIRMED'])
    return true
  })
  for (const file of ['source', 'host']) db('DROP TRIGGER skip', file)
  p.recover()
  await assert.rejects(p.run(b.targetId, 0), /HOST_PAUSED/)
  host.revoke('demo', a)
  await assert.rejects(p.run(a.targetId, 0), /REVOKED/)
  assert.equal(adapter.hits().length, 0)
})

test('T55 a missing source cannot be silently replaced on a host restart', async t => {
  const { p, register, dir, adapter } = rig(t)
  register()
  await p.close()
  const source = join(dir, 'source.sqlite')
  renameSync(source, source + '.saved')
  assert.throws(() => new SimulatedHost(dir, adapter, { initialize: true }), /MISSING_STORE/)
  assert.equal(existsSync(source), false)
})

for (const phase of ['LOAD', 'INTENT', 'PERMITTED']) {
  test('T04 T14 T33 a resealed command cannot widen visibility at ' + phase, async t => {
    const { p, register, db, adapter, dir, host } = rig(t, { engine: {
      checkpoint(stage) { if (stage === phase) changeVisibility() }
    } })
    const [a] = register()
    const original = db('SELECT data,seal FROM commands')[0]
    function changeVisibility() {
      const data = JSON.parse(original.data)
      data.command.plan.targets[0].input.fields.visibility = 'public'
      db('UPDATE commands SET data=?,seal=?', 'execution', JSON.stringify(data), digest(data))
    }
    if (phase === 'LOAD') changeVisibility()
    await assert.rejects(p.run(a.targetId, 0), error => {
      const errors = error instanceof AggregateError ? error.errors : [error]
      assert.ok(errors.length && errors.every(e => e.message === 'COMMAND_MISMATCH'))
      return true
    })
    assert.throws(() => inspect(dir, 'demo', host), /COMMAND_MISMATCH/)
    assert.equal(adapter.hits().length, 0)
    db('UPDATE commands SET data=?,seal=?', 'execution', original.data, original.seal)
    p.recover()
    const after = p.target(a.targetId)
    assert.equal(after.state, phase === 'LOAD' ? 'QUEUED' : 'UNKNOWN')
    assert.equal(after.verified, false)
  })
}

test('T04 T38 a resealed extension of the approval window cannot authorize an expired action', async t => {
  let now = 100
  const { p, register, adapter, db } = rig(t, { host: { clock: () => now } })
  const [a] = register()
  now = 1000
  const data = JSON.parse(db('SELECT data FROM commands')[0].data)
  data.command.approval.expiresAt++
  db('UPDATE commands SET data=?,seal=?', 'execution', JSON.stringify(data), digest(data))
  await assert.rejects(p.run(a.targetId, 0), /COMMAND_MISMATCH/)
  assert.equal(adapter.hits().length, 0)
})

test('T38 host independently checks the content behind a replaced grant binding', async t => {
  const { p, db, register, adapter } = rig(t)
  const [a] = register()
  const row = db('SELECT data,epoch FROM grants', 'host')[0]
  const c = JSON.parse(row.data)
  c.plan.targets[0].input.fields.visibility = 'public'
  db('UPDATE grants SET data=?,binding=?', 'host', JSON.stringify(c), digest([c, row.epoch]))
  await assert.rejects(p.run(a.targetId, 0), /COMMAND_MISMATCH/)
  assert.equal(adapter.hits().length, 0)
})

test('T49 a lost pre-permit owner needs a real non-delivery attestation', async t => {
  const { p, register, db, adapter } = rig(t, {
    engine: { checkpoint(stage) { if (stage === 'INTENT') p.recover() } }
  })
  const [a] = register()
  await assert.rejects(p.run(a.targetId, 0), /RECOVERY_REQUIRED/)
  const pending = p.target(a.targetId)
  assert.equal(pending.state, 'UNKNOWN')
  assert.equal(pending.operations[0].permit, null)
  assert.equal(pending.next, 'NONE')
  project(db, a, raw => { raw.state = raw.operations[0].status = 'NOT_SENT' })
  assert.throws(() => p.target(a.targetId), /OUTCOME_MISMATCH/)
  assert.equal(adapter.hits().length, 0)
})

test('T69 a proof cannot conceal loss of its automatic permit', async t => {
  const { p, register, db, adapter } = rig(t)
  const [a] = register()
  const posted = (await p.run(a.targetId, 0)).target
  db('DELETE FROM permits')
  project(db, posted, raw => { raw.operations[0].permit = null })
  assert.throws(() => p.get('demo'), /MISSING_PERMIT/)
  assert.equal(adapter.hits().length, 1)
})

test('T56 T69 missing settlement cannot acknowledge a platform success', async t => {
  const { p, register, db, host, adapter } = rig(t)
  const [a] = register()
  db("CREATE TRIGGER skip BEFORE INSERT ON outcomes WHEN NEW.status='PUBLISHED' BEGIN SELECT RAISE(IGNORE); END;")
  await assert.rejects(p.run(a.targetId, 0), /WRITE_NOT_CONFIRMED/)
  const pending = p.target(a.targetId)
  assert.equal(pending.state, 'UNKNOWN')
  assert.equal(pending.observations.length, 0)
  assert.equal(host.inbox().length, 1)
  assert.equal(db('SELECT * FROM proofs').length, 0)
  db('DROP TRIGGER skip')
  p.recover()
  assert.equal(p.target(a.targetId).verified, true)
  assert.equal(host.inbox().length, 0)
  assert.equal(adapter.hits().length, 1)
})

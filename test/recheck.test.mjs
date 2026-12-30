import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { existsSync, renameSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { digest } from '@kongbu0621/media-platform-specs'
import { Publisher, inspect } from '../dist/engine.js'
import { input } from '../examples/local.mjs'
import { event, follow, grant, rig } from './support.mjs'

function result(target, status, revision) {
  return event(target, { status, revision, visibility: null, workId: null })
}

for (const status of ['NOT_SENT', 'REJECTED']) {
  test('T07 T08 T17 older negative cannot unlock a newer UNKNOWN ' + status, async t => {
    const { p, adapter, register, opts } = rig(t, { platform: { lost: () => true } })
    const [a] = register()
    await assert.rejects(p.run(a.targetId, 0), /RESPONSE_LOST/)
    const original = p.target(a.targetId)
    adapter.emit(result(original, 'UNKNOWN', 10))
    p.sync()
    await p.close()
    const q = new Publisher(opts)
    t.after(() => q.close())
    q.recover()
    const pending = q.target(a.targetId)
    adapter.emit(result(original, status, 1))
    q.sync()
    const after = q.target(a.targetId)
    assert.equal(after.state, 'UNKNOWN')
    assert.equal(after.version, pending.version)
    assert.equal(after.observations.length, 2)
    q.cancel(a.targetId, after.version)
    const stopped = q.target(a.targetId)
    for (const mode of ['DIRECT', 'MANUAL']) {
      const next = grant(opts.host, follow(stopped, mode), mode)
      assert.throws(() => q.confirm(...next), /TRANSFER_BLOCKED/)
    }
    adapter.emit(event(original, { revision: 11 }))
    q.sync()
    assert.equal(q.target(a.targetId).verified, true)
    assert.equal(adapter.hits().length, 1)
  })
}

test('T08 T14 stale rejection cannot erase a verified work or change its effect', async t => {
  const { p, adapter, register } = rig(t, { platform: { result: () => ({ revision: 12 }) } })
  const [a] = register()
  const done = (await p.run(a.targetId, 0)).target
  adapter.emit(result(done, 'REJECTED', 11))
  p.sync()
  assert.equal(p.get('demo').matched, 1)
  assert.equal(p.target(a.targetId).observations.length, 2)
  adapter.emit(result(done, 'REJECTED', 13))
  p.sync()
  assert.equal(p.target(a.targetId).disputed, true)
  assert.equal(p.get('demo').verified, 0)
})

test('T08 T17 an unordered negative cannot turn an acknowledged work into a new attempt', async t => {
  const { p, register, adapter } = rig(t, { platform: { lost: () => true } })
  const [a] = register()
  await assert.rejects(p.run(a.targetId, 0), /RESPONSE_LOST/)
  const state = p.target(a.targetId)
  adapter.emit(event(state, { status: 'UNKNOWN', revision: 5, visibility: null }))
  adapter.emit(result(state, 'NOT_SENT', null))
  p.sync()
  const after = p.target(a.targetId)
  assert.equal(after.disputed, true)
  assert.equal(after.next, 'VERIFY_ONLY')
  assert.equal(adapter.hits().length, 1)
})

for (const mode of ['DIRECT', 'STAGED', 'MANUAL']) {
  test('T25 T53 old success disputes the whole chain, lookup stays with the original ' + mode, async t => {
    const { p, register, adapter, opts, dir, host } = rig(t, { platform: { result: () => ({
      status: 'NOT_SENT', revision: 8, workId: null, visibility: null
    }) } })
    const [a] = register()
    const old = (await p.run(a.targetId, 0)).target
    p.cancel(a.targetId, old.version)
    const [next] = register(follow(p.target(a.targetId), mode), 'next')
    adapter.emit(event(old, { revision: 1 }))
    p.sync()
    const fenced = p.target(next.targetId)
    assert.equal(fenced.disputed, true)
    assert.equal(fenced.operations.length, 0)
    assert.equal(fenced.next, 'NONE')
    assert.deepEqual(inspect(dir, 'next', host).targets[0], fenced)
    await p.close()
    const q = new Publisher(opts)
    t.after(() => q.close())
    q.recover()
    assert.deepEqual(q.get('next').targets[0], fenced)
    assert.throws(() => q.lookupScope(next.targetId), /NO_LOOKUP/)
    await assert.rejects(q.reconcile(next.targetId), /NO_LOOKUP/)
    const run = mode === 'MANUAL' ? q.beginHandoff(next.targetId, fenced.version) : q.run(next.targetId, fenced.version)
    await assert.rejects(run, /NOT_RUNNABLE/)
    const original = q.target(a.targetId)
    assert.equal(original.disputed, true)
    assert.equal(original.next, 'VERIFY_ONLY')
    assert.equal(q.lookupScope(a.targetId).operationId, old.operations[0].operationId)
    assert.equal(adapter.hits().length, 1)
  })
}

for (const mode of ['DIRECT', 'MANUAL', 'LOOKUP']) {
  test('T33 T41 T45 final attestation cannot outrun a concurrent revocation ' + mode, async t => {
    const { p, register, host, adapter, db } = rig(t, { platform: { lost: () => true } })
    const data = input()
    const manual = mode === 'MANUAL'
    if (manual) data.targets[0].mode = mode
    const [a] = register(data)
    if (mode === 'LOOKUP') await assert.rejects(p.run(a.targetId, 0), /RESPONSE_LOST/)
    let checks = 0, lookups = 0
    // Trigger at the first identity check of the final decision, after
    // both samples of each preceding claim and permit.
    const last = manual ? 3 : mode === 'LOOKUP' ? 1 : 5
    adapter.checkIdentity = target => {
      if (++checks === last) {
        try { host.revoke('demo', a) }
        catch (error) { assert.match(error.message, /transaction|locked|busy/i) }
      }
      return target.stableAccountId
    }
    adapter.lookup = async () => { lookups++ }
    const task = manual ? p.beginHandoff(a.targetId, 0) :
      mode === 'LOOKUP' ? p.reconcile(a.targetId) : p.run(a.targetId, 0)
    await assert.rejects(task, /REVOKED|HOST_PAUSED/)
    assert.equal(checks, last)
    assert.equal(lookups, 0)
    assert.equal(adapter.hits().length, Number(mode === 'LOOKUP'))
    assert.equal(db('SELECT * FROM permits').length, Number(!manual))
    assert.equal(p.target(a.targetId).state, manual ? 'HANDOFF' : 'UNKNOWN')
  })
}

test('T37 T44 T51 lost host reply after claim leaves no owner after run returns', async t => {
  const { p, register, host, adapter } = rig(t)
  const [a] = register()
  const decide = host.decide.bind(host)
  host.decide = (q, apply) => {
    decide(q, apply)
    if (q.point === 'CLAIM') throw Error('host reply lost')
  }
  await assert.rejects(p.run(a.targetId, 0), /host reply lost/)
  const after = p.target(a.targetId)
  assert.equal(after.state, 'NOT_SENT')
  assert.equal(after.stopped, false)
  assert.equal(adapter.hits().length, 0)
})

test('T37 T49 stop checks the actual holder token before attesting NOT_SENT', async t => {
  const { p, register, adapter } = rig(t, { engine: { checkpoint(point, id) {
    if (point === 'INTENT') {
      assert.ok(writer)
      writer.exec("UPDATE temp.live SET token='different'")
      p.cancel(id, 1)
    }
  } } })
  const [a] = register()
  const prepare = DatabaseSync.prototype.prepare
  let writer
  DatabaseSync.prototype.prepare = function (sql) {
    if (sql.startsWith('INSERT INTO live')) writer = this
    return prepare.call(this, sql)
  }
  try { await assert.rejects(p.run(a.targetId, 0), /aborted|INVALID_CLAIM/) }
  finally { DatabaseSync.prototype.prepare = prepare }
  assert.equal(p.target(a.targetId).state, 'UNKNOWN')
  assert.equal(adapter.hits().length, 0)
})

test('T13 T65 missing ledger cannot bootstrap again behind an existing controller', async t => {
  const { p, host, opts, dir, adapter } = rig(t)
  const args = grant(host)
  const [a] = p.confirm(...args).targets
  await p.run(a.targetId, 0)
  await p.close()
  const file = join(dir, 'execution.sqlite')
  renameSync(file, file + '.saved')
  let q
  try {
    assert.throws(() => { q = new Publisher({ ...opts, initialize: true }) }, /MISSING_STORE/)
    assert.equal(existsSync(file), false)
  } finally { if (q) await q.close() }
  renameSync(file + '.saved', file)
  q = new Publisher(opts)
  t.after(() => q.close())
  q.recover()
  assert.equal(q.confirm(...args).targets[0].verified, true)
  assert.equal(adapter.hits().length, 1)
})

test('T60 T69 wrong latest observation body cannot override intact event and binding', async t => {
  const { register, db, p } = rig(t)
  const [a] = register()
  await p.run(a.targetId, 0)
  const raw = JSON.parse(db('SELECT body FROM targets WHERE id=?', 'execution', a.targetId)[0].body)
  raw.operations[0].latest.visibility = 'public'
  db('UPDATE targets SET body=? WHERE id=?', 'execution', JSON.stringify(raw), a.targetId)
  db('UPDATE history SET seal=? WHERE id=? AND version=?', 'execution', digest(raw), a.targetId, raw.version)
  assert.throws(() => p.target(a.targetId), /MISSING_OBSERVATION/)
})

test('T60 T64 wrong latest observation index cannot count via an older proof', async t => {
  const { register, p, db, adapter } = rig(t)
  const [a] = register()
  const done = (await p.run(a.targetId, 0)).target
  const update = event(done, { revision: 2, workId: done.operations[0].latest.workId, visibility: 'public' })
  adapter.emit(update)
  p.sync()
  assert.equal(p.target(a.targetId).effect, 'MISMATCH')
  db("UPDATE observations SET subject='wrong' WHERE event=?", 'execution', update.eventId)
  assert.throws(() => p.target(a.targetId), /MISSING_OBSERVATION|OBSERVATION_MISMATCH/)
})

test('T13 T65 mismatched ledger and controller are not allowed to form a new history', async t => {
  const a = rig(t), b = rig(t)
  const args = grant(a.host)
  const [target] = a.p.confirm(...args).targets
  await a.p.run(target.targetId, 0)
  await Promise.all([a.p.close(), b.p.close()])
  const file = join(a.dir, 'execution.sqlite')
  renameSync(file, file + '.saved')
  renameSync(join(b.dir, 'execution.sqlite'), file)
  let wrong
  try {
    assert.throws(() => { wrong = new Publisher(a.opts) }, /STORE_MISMATCH/)
  } finally { if (wrong) await wrong.close() }
  renameSync(file + '.saved', file)
  const restored = new Publisher(a.opts)
  t.after(() => restored.close())
  restored.recover()
  assert.equal(restored.confirm(...args).verified, 1)
})

test('T08 T24 an intervening unknown event cannot discard the earlier work binding', async t => {
  const { p, adapter, register } = rig(t, { platform: { lost: () => true } })
  const [a] = register()
  await assert.rejects(p.run(a.targetId, 0), /RESPONSE_LOST/)
  const target = p.target(a.targetId)
  adapter.emit(event(target, { status: 'UNKNOWN', revision: 3, visibility: null }))
  adapter.emit(result(target, 'UNKNOWN', 4))
  adapter.emit(result(target, 'NOT_SENT', 5))
  p.sync()
  assert.equal(p.target(a.targetId).disputed, true)
  assert.equal(p.target(a.targetId).observations.length, 3)
})

test('T33 T41 revocation failure during the final clock sample pauses the current delivery', async t => {
  let watches = false, attempted = false
  const { p, register, host, adapter } = rig(t, {
    host: { clock() {
      if (watches && !attempted) {
        attempted = true
        assert.throws(() => host.revoke('demo', a), /transaction|busy/i)
      }
      return 100
    } },
    engine: { checkpoint(stage) { watches = stage === 'PERMITTED' } }
  })
  const [a] = register()
  await assert.rejects(p.run(a.targetId, 0), /HOST_PAUSED/)
  assert.equal(attempted, true)
  assert.equal(p.target(a.targetId).state, 'UNKNOWN')
  assert.equal(adapter.hits().length, 0)
})

for (const at of ['registration', 'claim', 'dispatch']) {
  test('T15 T20 T64 recheck the source of inherited objects at ' + at, async t => {
    const { p, db, adapter, register } = rig(t, { engine: { checkpoint(point) {
      if (at === 'dispatch' && point === 'PERMITTED' && replace) damage()
    } } })
    let replace = false
    const damage = () => db('DELETE FROM observations')
    const data = input()
    data.targets[0].mode = 'STAGED'
    data.targets[0].capabilities.requested = ['UPLOAD']
    const [a] = register(data)
    const uploaded = (await p.run(a.targetId, 0)).target
    p.cancel(a.targetId, uploaded.version)
    const before = follow(p.target(a.targetId), 'STAGED')
    if (at === 'registration') {
      damage()
      assert.throws(() => register(before, 'next'), /MISSING_OBSERVATION/)
      assert.equal(p.get('next'), null)
    } else {
      const [b] = register(before, 'next')
      replace = true
      if (at === 'claim') damage()
      await assert.rejects(p.run(b.targetId, 0), /MISSING_OBSERVATION|INVALID_REUSE/)
      assert.equal(p.target(b.targetId).state, at === 'claim' ? 'QUEUED' : 'UNKNOWN')
    }
    assert.equal(adapter.hits().length, 1)
  })
}

test('T42 T70 a confirmed withdrawal also settles the same failed revocation', async t => {
  const { p, host, db, adapter } = rig(t)
  const args = grant(host)
  const [a, b] = p.confirm(...args).targets
  db('CREATE TRIGGER skip BEFORE INSERT ON revoked BEGIN SELECT RAISE(IGNORE); END;', 'host')
  assert.throws(() => host.revoke('demo', a), /WRITE_NOT_CONFIRMED/)
  db('DROP TRIGGER skip', 'host')
  await assert.rejects(p.run(b.targetId, 0), /HOST_PAUSED/)
  p.withdraw(...args, a)
  p.recover()
  assert.equal(p.target(a.targetId).state, 'CANCELLED')
  await assert.doesNotReject(p.run(b.targetId, 0))
  assert.equal(adapter.hits().length, 1)
})

test('T42 T70 revocation alone cannot acknowledge a failed withdrawal', async t => {
  const { p, host, db, adapter } = rig(t)
  const args = grant(host)
  const [a, b] = p.confirm(...args).targets
  db('CREATE TRIGGER skip BEFORE INSERT ON revoked BEGIN SELECT RAISE(IGNORE); END;', 'host')
  assert.throws(() => p.withdraw(...args, a), /WRITE_NOT_CONFIRMED/)
  db('DROP TRIGGER skip', 'host')
  host.revoke('demo', a)
  p.recover()
  assert.equal(p.target(a.targetId).stopped, false)
  await assert.rejects(p.run(b.targetId, 0), /HOST_PAUSED/)
  p.withdraw(...args, a)
  assert.equal((await p.run(b.targetId, 0)).target.verified, true)
  assert.equal(adapter.hits().length, 1)
})

test('T07 T08 a later inconclusive poll cannot hide the original publication receipt', async t => {
  const { p, register, adapter } = rig(t, { platform: { lost: () => true } })
  const [a] = register()
  await assert.rejects(p.run(a.targetId, 0), /RESPONSE_LOST/)
  adapter.emit(result(p.target(a.targetId), 'UNKNOWN', 10))
  p.sync()
  assert.equal(p.target(a.targetId).state, 'UNKNOWN')
  const resolved = await p.reconcile(a.targetId)
  assert.equal(resolved.target.verified, true)
  assert.deepEqual(resolved.target.observations.map(e => e.revision), [10, 1])
  assert.equal(adapter.hits().length, 1)
})

test('T08 T17 a negative must be provably newer than the last inconclusive receipt', async t => {
  for (const [first, next] of [[null, null], [7, null], [null, 7], [7, 7], [7, 8]]) {
    const { p, register, adapter } = rig(t, { platform: { lost: () => true } })
    const [a] = register()
    await assert.rejects(p.run(a.targetId, 0), /RESPONSE_LOST/)
    const target = p.target(a.targetId)
    adapter.emit(result(target, 'UNKNOWN', first))
    adapter.emit(result(target, 'NOT_SENT', next))
    p.sync()
    const latest = p.target(a.targetId)
    const comparable = first === 7 && next === 8
    assert.equal(latest.disputed, !comparable)
    assert.equal(latest.state, comparable ? 'NOT_SENT' : 'UNKNOWN')
    assert.equal(adapter.hits().length, 1)
  }
})

test('T15 T20 a valid object can survive multiple approved handovers', async t => {
  const { p, register, adapter } = rig(t)
  const data = input()
  data.targets[0].mode = 'STAGED'
  const [a] = register(data)
  const video = (await p.run(a.targetId, 0)).target
  p.cancel(a.targetId, video.version)
  const [b] = register(follow(p.target(a.targetId), 'STAGED'), 'b')
  const cover = (await p.run(b.targetId, 0)).target
  p.cancel(b.targetId, cover.version)
  const [c] = register(follow(p.target(b.targetId), 'STAGED'), 'c')
  const posted = (await p.run(c.targetId, 0)).target
  assert.ok(posted.verified)
  assert.deepEqual(adapter.hits().map(d => d.action.step), ['UPLOAD', 'UPLOAD', 'FINAL_SUBMIT'])
  assert.deepEqual(adapter.hits()[2].objects.map(o => o.targetId), [a.targetId, b.targetId])
})

test('T13 T21 losing the control file leaves read-only inspection available', async t => {
  const { p, host, opts, dir, register } = rig(t)
  const [a] = register()
  await p.run(a.targetId, 0)
  await p.close()
  const lock = join(dir, 'controller.sqlite')
  renameSync(lock, lock + '.saved')
  for (const initialize of [false, true]) {
    assert.throws(() => new Publisher({ ...opts, initialize }), /MISSING_STORE/)
    assert.equal(existsSync(lock), false)
  }
  assert.equal(inspect(dir, 'demo', host).verified, 1)
})

test('T41 T53 evidence arriving during the last clock sample fences delivery', async t => {
  let armed = false
  const { p, register, adapter } = rig(t, {
    host: { clock() {
      if (armed) {
        armed = false
        adapter.emit(event(previous))
      }
      return 100
    } },
    engine: { checkpoint(stage, id) {
      if (id === first.targetId && stage === 'INTENT') throw Error('no delivery')
      if (stage === 'PERMITTED') armed = true
    } }
  })
  const [first] = register()
  await assert.rejects(p.run(first.targetId, 0), /no delivery/)
  const previous = p.target(first.targetId)
  p.cancel(first.targetId, previous.version)
  const [next] = register(follow(p.target(first.targetId)), 'next')
  await assert.rejects(p.run(next.targetId, 0), /EVIDENCE_PENDING/)
  assert.equal(p.target(next.targetId).disputed, true)
  assert.equal(p.target(first.targetId).disputed, true)
  assert.equal(adapter.hits().length, 0)
})

test('T07 T08 T17 receipt permutations retain every event and never grant another submission', async t => {
  const sequences = ['UNP', 'UPN', 'NUP', 'NPU', 'PUN', 'PNU']
  for (const order of sequences) {
    const { p, register, adapter } = rig(t, { platform: { lost: () => true } })
    const [a] = register()
    await assert.rejects(p.run(a.targetId, 0), /RESPONSE_LOST/)
    const target = p.target(a.targetId)
    const facts = {
      U: result(target, 'UNKNOWN', 10),
      N: result(target, 'NOT_SENT', 1),
      P: event(target, { revision: 11 })
    }
    for (const k of order) {
      adapter.emit(facts[k])
      p.sync()
    }
    const latest = p.target(a.targetId)
    assert.equal(latest.observations.length, 3, order)
    assert.ok(latest.verified || latest.disputed, order)
    assert.equal(latest.disputed, order.startsWith('N'), order)
    p.cancel(a.targetId, latest.version)
    assert.throws(() => register(follow(p.target(a.targetId)), 'another'), /WORK_PROTECTED/, order)
    assert.equal(adapter.hits().length, 1, order)
  }
})

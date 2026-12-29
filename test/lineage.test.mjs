import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Publisher } from '../dist/engine.js'
import { event, follow, grant, rig } from './support.mjs'
import { input, asset } from '../examples/local.mjs'

const negative = { status: 'REJECTED', visibility: null, workId: null }
const faults = {
  decisions: 'DECISION_MISMATCH',
  observations: 'MISSING_OBSERVATION',
  commands: 'COMMAND_MISMATCH',
  outcomes: 'OUTCOME_MISMATCH',
  history: 'HISTORY_MISMATCH',
  permits: 'ACTION_MISMATCH'
}

// No inherited objects. The right to post depends on a durable rejection,
// even when an intermediate owner did nothing but cancel.
async function chain(t, checkpoint) {
  const r = rig(t, {
    platform: { result: d => d.platform === 'alpha' ? negative : {} },
    engine: { checkpoint }
  })
  const [a, sibling] = r.register()
  const first = (await r.p.run(a.targetId, 0)).target
  r.p.cancel(first.targetId, first.version)
  const root = r.p.target(first.targetId)
  const [b] = r.register(follow(root), 'middle')
  r.p.cancel(b.targetId, 0)
  return { ...r, root, mid: r.p.target(b.targetId), sibling }
}

function damage(db, root, fault) {
  const [column, value] = fault === 'commands' ? ['request', root.requestId] :
    fault === 'permits' ? ['op', root.operations[0].operationId] : ['id', root.targetId]
  const where = ' WHERE ' + column + '=?'
  const rows = db('SELECT * FROM ' + fault + where, 'execution', value)
  assert.ok(rows.length)
  if (fault === 'commands') {
    db("UPDATE commands SET seal='broken'" + where, 'execution', value)
    return () => db('UPDATE commands SET seal=?' + where, 'execution', rows[0].seal, value)
  }
  db('DELETE FROM ' + fault + where, 'execution', value)
  return () => {
    for (const row of rows)
      db('INSERT INTO ' + fault + ' VALUES(' + Object.keys(row).map(() => '?').join(',') + ')',
        'execution', ...Object.values(row))
  }
}

for (const mode of ['DIRECT', 'MANUAL']) {
  for (const [fault, reason] of Object.entries(faults)) {
    test('T10 T25 T65 T69 missing grandparent ' + fault + ' at claim ' + mode, async t => {
      const { p, opts, root, mid, sibling, register, db, adapter } = await chain(t)
      const [last] = register(follow(mid, mode), 'last')
      await p.close()
      const restore = damage(db, root, fault)
      const q = new Publisher(opts)
      t.after(() => q.close())
      q.recover()
      const execute = () => mode === 'MANUAL' ? q.beginHandoff(last.targetId, 0) : q.run(last.targetId, 0)
      assert.throws(() => q.target(root.targetId), new RegExp(reason))
      await assert.rejects(execute(), new RegExp(reason))
      assert.equal(q.target(last.targetId).version, 0)
      assert.equal(db('SELECT * FROM actions WHERE id=?', 'execution', last.targetId).length, 0)
      assert.equal(adapter.hits().length, 1)
      q.recover()
      // Both targets depend on the original batch command. Only a
      // target-local failure leaves the other member independently usable.
      if (fault === 'commands') {
        await assert.rejects(q.run(sibling.targetId, 0), /COMMAND_MISMATCH/)
        assert.equal(adapter.hits().length, 1)
        restore()
        q.recover()
      }
      assert.equal((await q.run(sibling.targetId, 0)).target.verified, true)
      if (fault !== 'commands') restore()
      q.recover()
      assert.equal((await execute()).target.state, mode === 'MANUAL' ? 'HANDOFF' : 'REJECTED')
      assert.deepEqual(adapter.hits().map(d => d.targetId), [root.targetId, sibling.targetId, last.targetId])
    })
  }
}

for (const stage of ['INTENT', 'PERMITTED', 'HANDOFF']) {
  test('T25 T41 T53 T68 lose release evidence at ' + stage, async t => {
    let armed = false
    const { p, root, mid, register, db, adapter } = await chain(t, point => {
      if (armed && point === stage) damage(db, root, 'observations')
    })
    const manual = stage === 'HANDOFF'
    const [next] = register(follow(mid, manual ? 'MANUAL' : 'DIRECT'), 'next')
    armed = true
    await assert.rejects(manual ? p.beginHandoff(next.targetId, 0) : p.run(next.targetId, 0), /MISSING_OBSERVATION/)
    assert.equal(adapter.hits().length, 1)
    assert.equal(db('SELECT * FROM permits').length, stage === 'PERMITTED' ? 2 : 1)
    p.recover()
    const state = p.target(next.targetId)
    assert.equal(state.state, manual ? 'HANDOFF' : 'UNKNOWN')
    assert.equal(state.next, stage === 'INTENT' ? 'NONE' : 'VERIFY_ONLY')
    if (stage === 'INTENT') {
      assert.equal(state.operations[0].permit, null)
      assert.throws(() => p.lookupScope(next.targetId), /NO_LOOKUP/)
    } else {
      assert.equal(p.lookupScope(next.targetId).operationId, state.operations[0].operationId)
    }
    await assert.rejects(p.run(next.targetId, state.version), /NOT_RUNNABLE/)
    assert.equal(adapter.hits().length, 1)
  })
}

test('T16 T25 T64 broken earlier release rolls back an unrelated first transfer', async t => {
  const { p, root, mid, sibling, db, host } = await chain(t)
  p.cancel(sibling.targetId, 0)
  const raw = follow(p.target(sibling.targetId))
  // alpha sorts before beta. Place the damaged history on the second
  // transfer by breaking beta's own earlier stop.
  const [s] = p.confirm(...grant(host, raw, 'other')).targets
  p.cancel(s.targetId, 0)
  const batch = follow(mid)
  batch.targets.push(follow(p.target(s.targetId)).targets[0])
  const args = grant(host, batch, 'two')
  const restore = damage(db, sibling, 'decisions')
  const owners = () => db('SELECT owner FROM guards ORDER BY owner').map(x => x.owner)
  const before = owners()
  assert.throws(() => p.confirm(...args), /DECISION_MISMATCH/)
  assert.equal(p.get('two'), null)
  assert.deepEqual(owners(), before)
  assert.equal(db('SELECT * FROM targets WHERE prior=?', 'execution', mid.targetId).length, 0)
  restore()
  p.recover()
  assert.equal(p.confirm(...args).targets.length, 2)
  assert.equal(p.target(root.targetId).state, 'REJECTED')
})

test('T25 T29 transfer after newer corroboration receipt cannot substitute the release event', async t => {
  const { p, register, root, mid, adapter, db } = await chain(t)
  const [last] = register(follow(mid), 'last')
  const later = event(root, { ...negative, revision: 5 })
  adapter.emit(later)
  p.sync()
  // Both receipts are genuine and have the same status. Only the original
  // one was available when the predecessor released its ownership.
  db('UPDATE outcomes SET event=? WHERE id=? AND version<=? AND event IS NOT NULL',
    'execution', later.eventId, root.targetId, root.version)
  await assert.rejects(p.run(last.targetId, 0), /TRANSFER_MISMATCH/)
  assert.equal(adapter.hits().length, 1)
})

for (const fault of ['intact', 'seal', 'outcome', 'receipt']) {
  test('T08 T25 T29 T69 transfer version after newer corroboration ' + fault, async t => {
    const { p, register, root, mid, adapter, db } = await chain(t)
    const [last] = register(follow(mid), 'last')
    adapter.emit(event(root, { ...negative, revision: 5 }))
    p.sync()
    const current = p.target(root.targetId)
    assert.equal(current.version, root.version + 1)
    assert.equal(current.disputed, false)
    if (fault === 'seal')
      db("UPDATE history SET seal='invalid' WHERE id=? AND version=?", 'execution', root.targetId, root.version)
    if (fault === 'outcome')
      db('DELETE FROM outcomes WHERE id=? AND version<=?', 'execution', root.targetId, root.version)
    if (fault === 'receipt')
      db('DELETE FROM observations WHERE event=?', 'execution', root.observations[0].eventId)
    if (fault === 'intact') {
      assert.equal((await p.run(last.targetId, 0)).target.state, 'REJECTED')
      assert.equal(adapter.hits().length, 2)
    } else {
      await assert.rejects(p.run(last.targetId, 0), /TRANSFER_MISMATCH|MISSING_OBSERVATION/)
      assert.equal(adapter.hits().length, 1)
    }
  })
}

test('T15 T20 T29 replaced cover keeps the original video across generations', async t => {
  const { p, register, adapter } = rig(t)
  const data = input()
  data.targets[0].mode = 'STAGED'
  const [first] = register(data)
  const send = async x => (await p.run(x.targetId, x.version)).target
  const uploaded = await send(await send(first))
  p.cancel(first.targetId, uploaded.version)
  const replacement = follow(p.target(first.targetId), 'STAGED')
  replacement.targets[0].cover = asset('d', true)
  replacement.targets[0].previous.reuse = uploaded.objects.slice(0, 1)
  const [second] = register(replacement, 'cover')
  const updated = await send(second)
  p.cancel(second.targetId, updated.version)
  const continuation = follow(p.target(second.targetId), 'STAGED')
  continuation.targets[0].cover = asset('d', true)
  const [last] = register(continuation, 'publish')
  assert.equal((await send(last)).verified, true)
  assert.deepEqual(adapter.hits().map(d => d.action.slot), [1, 2, 2, 0])
  assert.deepEqual(adapter.hits().at(-1).objects, [uploaded.objects[0], updated.objects[1]])
})

for (const mode of ['DIRECT', 'MANUAL']) {
  test('T18 T22 T25 T41 recheck the release after an asynchronous read ' + mode, async t => {
    const { p, opts, mid, root, register, adapter, db } = await chain(t)
    const [next] = register(follow(mid, mode), 'next')
    await p.close()
    const open = Promise.withResolvers()
    const resume = Promise.withResolvers()
    const closed = []
    const q = new Publisher({ ...opts, media: { async open(file, signal) {
      const reader = await opts.media.open(file, signal)
      return {
        async read() {
          if (file.slot === 2) {
            open.resolve()
            await resume.promise
          }
          return reader.read()
        },
        close() { closed.push(file.slot); return reader.close() }
      }
    } } })
    t.after(() => q.close())
    q.recover()
    const operation = mode === 'DIRECT' ? q.run(next.targetId, 0) : q.beginHandoff(next.targetId, 0)
    await open.promise
    try { damage(db, root, 'outcomes') }
    finally { resume.resolve() }
    await assert.rejects(operation, /OUTCOME_MISMATCH/)
    assert.deepEqual(closed, [1, 2])
    assert.equal(q.target(next.targetId).version, 0)
    assert.equal(adapter.hits().length, 1)
  })
}

test('T23 T29 T51 local non-delivery may later acquire a confirming receipt', async t => {
  let paused = true
  const { register, adapter, p } = rig(t, { engine: { checkpoint(point) {
    if (paused && point === 'INTENT') throw Error('before permit')
  } } })
  const [a] = register()
  await assert.rejects(p.run(a.targetId, 0), /before permit/)
  const first = p.target(a.targetId)
  assert.equal(first.state, 'NOT_SENT')
  assert.equal(first.operations[0].permit, null)
  p.cancel(a.targetId, first.version)
  const [next] = register(follow(p.target(a.targetId)), 'next')
  paused = false
  adapter.emit(event(first, { ...negative, status: 'NOT_SENT' }))
  p.sync()
  assert.equal(p.target(first.targetId).observations.length, 1)
  await assert.doesNotReject(p.run(next.targetId, 0))
  assert.equal(p.target(next.targetId).verified, true)
  assert.deepEqual(adapter.hits().map(d => d.targetId), [next.targetId])
})

test('T08 T15 T20 T29 newer same-object receipt cannot invalidate an approved continuation', async t => {
  const { register, p, adapter } = rig(t)
  const data = input()
  data.targets[0].mode = 'STAGED'
  const [a] = register(data)
  const video = (await p.run(a.targetId, 0)).target
  p.cancel(a.targetId, video.version)
  const [next] = register(follow(p.target(a.targetId), 'STAGED'), 'continue')
  for (const revision of [3, 2, 4]) {
    adapter.emit(event(video, { status: 'UPLOADED', workId: null, visibility: null, object: video.objects[0], revision }))
    p.sync()
  }
  assert.equal(p.target(a.targetId).observations.length, 4)
  assert.equal(p.target(a.targetId).operations[0].latest.revision, 4)
  const cover = (await p.run(next.targetId, 0)).target
  assert.equal((await p.run(next.targetId, cover.version)).target.verified, true)
  assert.deepEqual(adapter.hits().map(h => h.action.slot), [1, 2, 0])
  assert.deepEqual(adapter.hits().at(-1).objects[0], video.objects[0])
})

test('T25 T29 T68 T69 a replacement cover cannot erase an intermediate release', async t => {
  const { register, p, adapter, db } = rig(t)
  const data = input()
  data.targets[0].mode = 'STAGED'
  const [a] = register(data)
  const video = (await p.run(a.targetId, 0)).target
  p.cancel(a.targetId, video.version)
  const [b] = register(follow(p.target(a.targetId), 'STAGED'), 'cover')
  const cover = (await p.run(b.targetId, 0)).target
  p.cancel(b.targetId, cover.version)
  const change = follow(p.target(b.targetId), 'STAGED')
  change.targets[0].cover = asset('d', true)
  change.targets[0].previous.reuse = video.objects
  const [last] = register(change, 'replacement')
  const restore = damage(db, cover, 'decisions')
  await assert.rejects(p.run(last.targetId, 0), /DECISION_MISMATCH/)
  assert.deepEqual(adapter.hits().map(h => h.targetId), [a.targetId, b.targetId])
  restore()
  p.recover()
  const replacement = (await p.run(last.targetId, 0)).target
  assert.equal((await p.run(last.targetId, replacement.version)).target.verified, true)
  assert.deepEqual(adapter.hits().map(h => h.action.slot), [1, 2, 2, 0])
})

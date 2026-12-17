import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Publisher } from '../dist/engine.js'
import { SimulatedHost } from '../dist/simulation.js'
import { input, media } from '../examples/local.mjs'
import { event, follow, grant, rig } from './support.mjs'

const roles = ['receiver', 'source', 'host']
const errors = error => error instanceof AggregateError ? error.errors : [error]
const contains = code => error => errors(error).some(e => e.message === code)
const status = { status: 'NOT_SENT', visibility: null, workId: null }
const checkpoint = { receiver: 'RETAINED', source: 'STAGED', host: 'ACK' }

for (const role of roles) {
  test('T39 T49 T58 T59 a failed acknowledgment cannot pass warm recovery ' + role, async t => {
    let armed = true
    const { p, register, db, adapter, host } = rig(t, { host: { checkpoint(point) {
      if (point !== checkpoint[role] || !armed) return
      armed = false
      db("CREATE TRIGGER omit BEFORE UPDATE ON witness WHEN NEW.singleton='" + role +
        "' BEGIN SELECT RAISE(IGNORE); END;", 'simulation-progress')
    } } })
    const [a, b] = register()
    await assert.rejects(p.run(a.targetId, 0), contains('WRITE_NOT_CONFIRMED'))
    const progress = () => db('SELECT stamp FROM witness WHERE singleton=?', 'simulation-progress', role)[0].stamp
    const tip = db('SELECT current, previous FROM continuity', role)[0]
    assert.equal(progress(), tip.previous)
    for (let i = 0; i < 2; i++) {
      assert.throws(() => p.recover(), /WRITE_NOT_CONFIRMED/)
      await assert.rejects(p.run(b.targetId, 0), /RECOVERY_REQUIRED/)
      assert.deepEqual(adapter.hits().map(d => d.targetId), [a.targetId])
      assert.equal(p.target(b.targetId).version, 0)
    }
    db('DROP TRIGGER omit', 'simulation-progress')
    p.recover()
    assert.equal(progress(), db('SELECT current FROM continuity', role)[0].current)
    assert.equal(p.target(a.targetId).verified, true)
    assert.equal(p.target(a.targetId).observations.length, 1)
    assert.equal(host.inbox().length, 0)
    assert.equal(adapter.pending().length, 0)
    assert.equal(db('SELECT * FROM inbox', 'source').length, 0)
    assert.equal((await p.run(b.targetId, 0)).target.verified, true)
    assert.equal(adapter.hits().length, 2)
  })

  for (const mode of ['DIRECT', 'MANUAL']) {
    test('T13 T41 T58 no dispatch with a missing progress row ' + role + ' ' + mode, async t => {
      let stamp
      const { p, register, db, adapter } = rig(t, { engine: { checkpoint(point) {
        if (point === 'INTENT') return
        stamp = db('SELECT stamp FROM witness WHERE singleton=?', 'simulation-progress', role)[0].stamp
        db('DELETE FROM witness WHERE singleton=?', 'simulation-progress', role)
      } } })
      const data = input()
      data.targets[0].mode = mode
      const [a] = register(data)
      await assert.rejects(mode === 'MANUAL' ? p.beginHandoff(a.targetId, 0) : p.run(a.targetId, 0),
        contains('MISSING_WITNESS'))
      assert.equal(adapter.hits().length, 0)
      assert.throws(() => p.recover(), /MISSING_WITNESS/)
      db('INSERT INTO witness VALUES(?,?)', 'simulation-progress', role, stamp)
      p.recover()
      const state = p.target(a.targetId)
      assert.equal(state.state, mode === 'MANUAL' ? 'HANDOFF' : 'UNKNOWN')
      assert.equal(state.next, 'VERIFY_ONLY')
      assert.equal(adapter.hits().length, 0)
    })
  }
}

// The two identity hints are independent. A wrong subject must not release
// the actual prior owner, and a wrong target must not hide the operation.
function crossed(prior, claimed, match) {
  return event(prior, {
    platform: claimed.platform, stableAccountId: claimed.stableAccountId,
    ...(match === 'target' ? { operationId: 'not-found' } : {}),
    ...(match === 'operation' ? { targetId: 'not-found' } : {})
  })
}
function withSibling() {
  const data = input()
  const third = structuredClone(data.targets[1])
  third.capabilities.stableAccountId = third.capabilities.account.scope.stableAccountId = 'sibling'
  data.targets.push(third)
  return data
}

for (const location of roles) {
  for (const match of ['target', 'operation', 'both']) {
    test('T08 T25 T53 T57 T58 crossed event before registration ' + location + ' ' + match, async t => {
      const { p, adapter, register, host, db, dir, opts } = rig(t, {
        platform: { result: d => d.platform === 'alpha' ? status : {} }
      })
      const [a, b, sibling] = register(withSibling())
      const prior = (await p.run(a.targetId, 0)).target
      p.cancel(a.targetId, prior.version)
      const args = grant(host, follow(p.target(a.targetId)), 'next')
      const e = crossed(prior, b, match)
      adapter.emit(e)
      if (location === 'source') {
        const other = new SimulatedHost(dir, adapter)
        db('CREATE TRIGGER omit BEFORE INSERT ON inbox BEGIN SELECT RAISE(IGNORE); END;', 'host')
        try { assert.throws(() => other.synchronize(), /WRITE_NOT_CONFIRMED/) }
        finally { db('DROP TRIGGER omit', 'host'); other.close() }
      }
      if (location === 'host') p.sync()
      const queues = [adapter.pending(), db('SELECT * FROM inbox', 'source'), host.inbox()]
      assert.deepEqual(queues.map(rows => rows.length), roles.map(role => Number(role === location)))
      assert.throws(() => p.confirm(...args), /EVIDENCE_PENDING/)
      assert.equal(p.get('next'), null)
      assert.equal(db('SELECT * FROM guards').length, 3)
      await p.close()
      const q = new Publisher(opts)
      t.after(() => q.close())
      q.recover()
      assert.throws(() => q.confirm(...args), /EVIDENCE_PENDING/)
      await assert.rejects(q.run(b.targetId, 0), /EVIDENCE_PENDING/)
      assert.equal((await q.run(sibling.targetId, 0)).target.verified, true)
      assert.deepEqual(host.inbox(), [e])
      assert.equal(q.target(a.targetId).observations.length, 1)
      assert.deepEqual(adapter.hits().map(d => d.targetId), [a.targetId, sibling.targetId])
    })
  }
}

for (const mode of ['DIRECT', 'MANUAL']) {
  for (const timing of ['before decision', 'during snapshot']) {
    test('T25 T41 T53 T68 old contradictory receipt at final delivery ' + mode + ' ' + timing, async t => {
      let late
      const { p, register, adapter, host, db } = rig(t, {
        platform: { result: () => status },
        engine: { checkpoint(point) {
          if (!late || point === 'INTENT') return
          if (timing === 'before decision') adapter.emit(late)
          else {
            const pending = adapter.pending.bind(adapter)
            adapter.pending = () => {
              const snapshot = pending()
              adapter.pending = pending
              adapter.emit(late)
              return snapshot
            }
          }
        } }
      })
      const [a, b] = register()
      const prior = (await p.run(a.targetId, 0)).target
      p.cancel(a.targetId, prior.version)
      const [next] = register(follow(p.target(a.targetId), mode), 'next')
      late = timing === 'before decision' ? crossed(prior, b, 'both') : event(prior)
      await assert.rejects(mode === 'DIRECT' ? p.run(next.targetId, 0) : p.beginHandoff(next.targetId, 0),
        /EVIDENCE_PENDING|EVIDENCE_CHANGED/)
      assert.equal(adapter.hits().length, 1)
      assert.equal(db("SELECT * FROM observations WHERE json_extract(body,'$.status')='PUBLISHED'").length,
        Number(timing === 'during snapshot'))
      assert.equal(host.inbox().length, Number(timing === 'before decision'))
      p.recover()
      const state = p.target(next.targetId)
      assert.equal(state.disputed, timing === 'during snapshot')
      assert.equal(state.next, 'VERIFY_ONLY')
      assert.equal(adapter.hits().length, 1)
    })
  }
}

test('T09 T44 cleanup exceptions survive failed final read permission', async t => {
  const cleanup = [Error('reader 1'), Error('reader 2')]
  const releases = []
  const { p, host, adapter, register } = rig(t, { engine: { media: { async open(file, signal) {
    const reader = await media.open(file, signal)
    return { ...reader, close() {
      releases.push(file.slot)
      throw cleanup[file.slot - 1]
    } }
  } } } })
  const [a] = register()
  host.access = () => releases.length === 0
  await assert.rejects(p.run(a.targetId, 0), error => {
    assert.ok(error instanceof AggregateError)
    assert.equal(error.errors[0].message, 'ACCESS_DENIED')
    assert.equal(error.errors[1], cleanup[0])
    assert.equal(error.errors[2], cleanup[1])
    return true
  })
  host.access = () => true
  const target = p.target(a.targetId)
  assert.equal(target.verified, true)
  assert.equal(target.cleanup.length, 2)
  assert.deepEqual(releases, [1, 2])
  assert.equal(adapter.hits().length, 1)
})

test('T42 T49 T63 unverified withdrawal cannot stop a target before recovery rejects', async t => {
  const { p, register, host, adapter, db } = rig(t)
  const [a, b] = register()
  host.withdraw(JSON.parse(db('SELECT data FROM grants', 'host')[0].data), a)
  const stamp = db("SELECT stamp FROM witness WHERE singleton='host'", 'simulation-progress')[0].stamp
  db("DELETE FROM witness WHERE singleton='host'", 'simulation-progress')
  assert.throws(() => p.recover(), /MISSING_WITNESS/)
  assert.equal(p.target(a.targetId).stopped, false)
  assert.equal(db('SELECT * FROM decisions').length, 0)
  assert.equal(db('SELECT pending FROM revoked', 'host')[0].pending, 1)
  // Explicit local cancellation does not consume the unverified withdrawal.
  assert.equal(p.cancel(b.targetId, 0).state, 'CANCELLED')
  db("INSERT INTO witness VALUES('host',?)", 'simulation-progress', stamp)
  p.recover()
  p.recover()
  assert.equal(p.target(a.targetId).stop.state, 'CANCELLED')
  assert.equal(db('SELECT * FROM decisions').length, 2)
  assert.equal(db('SELECT pending FROM revoked', 'host')[0].pending, 0)
  assert.equal(adapter.hits().length, 0)
})

test('T08 T25 T58 a receipt with no local IDs still fences its declared subject', async t => {
  const { p, host, adapter, register } = rig(t)
  const [a, b] = register()
  const e = event({ ...a, operations: [{ operationId: 'unmatched',
    action: { step: 'FINAL_SUBMIT', slot: 0, partId: 0, offset: 0, length: 0 } }] }, { targetId: 'unknown' })
  adapter.emit(e)
  await assert.rejects(p.run(a.targetId, 0), /EVIDENCE_PENDING/)
  assert.equal((await p.run(b.targetId, 0)).target.verified, true)
  assert.deepEqual(host.inbox(), [e])
  assert.deepEqual(adapter.hits().map(d => d.targetId), [b.targetId])
})

test('T08 T41 T58 an unstable snapshot cannot register the batch', async t => {
  const { p, host, adapter, db } = rig(t)
  const args = grant(host)
  const pending = adapter.pending.bind(adapter)
  adapter.pending = () => {
    const snapshot = pending()
    adapter.pending = pending
    adapter.emit(event({ ...args[1].targets[0], targetId: 'old', operations: [{ operationId: 'unmatched',
      action: { step: 'FINAL_SUBMIT', slot: 0, partId: 0, offset: 0, length: 0 } }] }))
    return snapshot
  }
  assert.throws(() => p.confirm(...args), /EVIDENCE_CHANGED/)
  assert.equal(p.get('demo'), null)
  assert.equal(db('SELECT * FROM guards').length, 0)
  p.recover()
  assert.throws(() => p.confirm(...args), /EVIDENCE_PENDING/)
})

for (const stage of ['PERMIT', 'DELIVER', 'DISPLAY', 'LOOKUP']) {
  test('T33 T41 T53 a receipt arriving inside the decision fences ' + stage, async t => {
    const { p, register, host, adapter, db } = rig(t, { platform: { lost: () => stage === 'LOOKUP' } })
    const data = input()
    if (stage === 'DISPLAY') data.targets[0].mode = 'MANUAL'
    const [a] = register(data)
    if (stage === 'LOOKUP') await assert.rejects(p.run(a.targetId, 0), /RESPONSE_LOST/)
    let lookups = 0
    adapter.lookup = async () => { lookups++ }
    const decide = host.decide.bind(host)
    host.decide = (q, apply) => decide(q, reply => {
      apply(reply)
      if (q.point === stage) {
        const latest = JSON.parse(db('SELECT body FROM targets WHERE id=?', 'execution', a.targetId)[0].body)
        adapter.emit(event(latest))
      }
    })
    const task = stage === 'DISPLAY' ? p.beginHandoff(a.targetId, 0) :
      stage === 'LOOKUP' ? p.reconcile(a.targetId) : p.run(a.targetId, 0)
    await assert.rejects(task, /EVIDENCE_CHANGED/)
    assert.equal(lookups, 0)
    assert.equal(adapter.hits().length, Number(stage === 'LOOKUP'))
    assert.equal(p.target(a.targetId).observations.length, 1)
  })
}

for (const fault of ['async progress', 'bad progress', 'no acknowledgment', 'changing queue']) {
  test('T46 T49 T58 pending snapshot cannot be trusted with ' + fault, async t => {
    const { p, register, host, adapter } = rig(t)
    const [a, b] = register()
    const error = Error('unavailable')
    const e = event({ ...a, operations: [{ operationId: 'unmatched',
      action: { step: 'FINAL_SUBMIT', slot: 0, partId: 0, offset: 0, length: 0 } }] })
    if (fault === 'async progress') adapter.progress = () => Promise.reject(error)
    if (fault === 'bad progress') adapter.progress = () => ''
    if (fault === 'no acknowledgment') {
      adapter.emit(e)
      adapter.acknowledge = () => {}
    }
    if (fault === 'changing queue') {
      const pending = adapter.pending.bind(adapter)
      let calls = 0
      adapter.pending = () => {
        const rows = pending()
        if (++calls === 2) adapter.emit(e)
        return rows
      }
    }
    let reason
    assert.throws(() => p.recover(), ex => {
      reason = ex
      assert.equal(ex.message, {
        'async progress': 'ASYNC_PORT', 'bad progress': 'INVALID_ID',
        'no acknowledgment': 'INCOMPLETE_SYNC', 'changing queue': 'EVIDENCE_CHANGED'
      }[fault])
      return true
    })
    if (fault === 'async progress') await assert.rejects(reason.cause, x => x === error)
    await assert.rejects(p.run(b.targetId, 0), /RECOVERY_REQUIRED/)
    delete adapter.progress
    delete adapter.acknowledge
    delete adapter.pending
    p.recover()
    assert.equal((await p.run(b.targetId, 0)).target.verified, true)
    assert.equal(host.inbox().length, Number(['no acknowledgment', 'changing queue'].includes(fault)))
    assert.equal(adapter.hits().length, 1)
  })
}

test('T08 T20 T25 crossed event on an earlier part blocks the next staged step', async t => {
  const { p, register, adapter, host } = rig(t)
  const data = input()
  Object.assign(data.targets[0], { mode: 'STAGED', parts: [[50, 50], []] })
  const [a, b] = register(data)
  const first = (await p.run(a.targetId, 0)).target
  const second = (await p.run(a.targetId, first.version)).target
  const late = event(first, { ...status, platform: b.platform, stableAccountId: b.stableAccountId })
  adapter.emit(late)
  p.sync()
  await assert.rejects(p.run(a.targetId, second.version), /EVIDENCE_PENDING/)
  assert.equal(adapter.hits().length, 2)
  assert.equal(p.target(a.targetId).objects.length, 2)
  assert.deepEqual(host.inbox(), [late])
})

test('T08 T58 the target, operation and declared account can identify three distinct owners', async t => {
  const { p, register, adapter, host } = rig(t, { platform: { result: () => status } })
  const [a, b, c] = register(withSibling())
  const first = (await p.run(a.targetId, 0)).target
  const second = (await p.run(b.targetId, 0)).target
  p.cancel(a.targetId, first.version)
  p.cancel(b.targetId, second.version)
  const e = event(first, {
    operationId: second.operations[0].operationId, platform: c.platform, stableAccountId: c.stableAccountId
  })
  adapter.emit(e)
  p.sync()
  for (const t of [a, b]) {
    const request = 'next-' + t.platform
    assert.throws(() => register(follow(p.target(t.targetId)), request), /EVIDENCE_PENDING/)
    assert.equal(p.get(request), null)
  }
  await assert.rejects(p.run(c.targetId, 0), /EVIDENCE_PENDING/)
  assert.deepEqual(host.inbox(), [e])
  assert.equal(adapter.hits().length, 2)
})

test('T41 T58 trusted ports may omit optional snapshot fields on an empty queue', async t => {
  const { p, register, adapter, host } = rig(t)
  adapter.progress = undefined
  const decide = host.decide.bind(host)
  host.decide = (q, apply) => decide(q, ({ nonce, allowed, now }) => apply({ nonce, allowed, now }))
  p.recover()
  const [a] = register()
  assert.equal((await p.run(a.targetId, 0)).target.verified, true)
  assert.equal(adapter.hits().length, 1)
})

test('T41 T58 malformed pending links cannot grant a claim', async t => {
  const { p, register, adapter, host, db } = rig(t)
  const [a] = register()
  const decide = host.decide.bind(host)
  for (const pending of [null, {}, [null], [{}], [{ targetId: 't', operationId: '' }]]) {
    host.decide = (q, apply) => decide(q, reply => apply({ ...reply, pending }))
    await assert.rejects(p.run(a.targetId, 0), /INVALID_REPLY|INVALID_ID/)
    assert.equal(p.target(a.targetId).version, 0)
    assert.equal(db('SELECT * FROM actions').length, 0)
    assert.equal(adapter.hits().length, 0)
  }
})

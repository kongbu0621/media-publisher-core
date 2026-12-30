import { test } from 'node:test'
import assert from 'node:assert/strict'
import { SimulatedHost, SimulatedPlatform } from '../dist/simulation.js'
import { input } from '../examples/local.mjs'
import { rig, event, grant, directory } from './support.mjs'

const failures = {
  approval: /EXPIRED_APPROVAL/, rollback: /CLOCK_ROLLBACK/, offline: /HOST_UNAVAILABLE/,
  epoch: /HOST_CHANGED/, account: /ADAPTER_CHANGED/, profile: /ADAPTER_CHANGED/,
  revoked: /REVOKED/, copied: /UNCOORDINATED_RECEIVER/, evidence: /EXPIRED_EVIDENCE/
}

// Both tests run after the real host has returned, outside its transaction.
// An adapter call and a receiver COMMIT are separate observable effects.
for (const mode of ['DIRECT', 'STAGED', 'MANUAL', 'LOOKUP']) {
  const query = mode === 'LOOKUP', manual = mode === 'MANUAL'
  const port = query ? 'lookup' : manual ? 'handoff' : 'perform'
  const run = (p, id) => query ? p.reconcile(id) : manual ? p.beginHandoff(id, 0) : p.run(id, 0)
  for (const cut of ['dispatch', 'receipt']) {
    for (const fault of [...Object.keys(failures), 'within']) {
      test('T33 T38 T41 T45 live ' + [mode, cut, fault].join(' '), async t => {
        let now = 100, epoch = 'live', active = true
        const { p, adapter, register, host, db } = rig(t, { platform: { lost: () => query },
          host: { clock: () => now, current: nonce => ({ nonce, epoch, active }) } })
        const data = input()
        if (!query) data.targets[0].mode = mode
        if (fault === 'evidence') data.targets[0].profile.rules.expiresAt = 110
        const [a] = register(data)
        const id = a.targetId
        if (query) await assert.rejects(p.run(id, 0), /RESPONSE_LOST/)
        const stamp = adapter.progress()
        const decide = host.decide.bind(host), original = adapter[port].bind(adapter)
        let calls = 0, count = 0
        adapter[port] = (...args) => { calls++; return original(...args) }
        host.decide = (q, apply) => {
          if (!['DELIVER', 'DISPLAY', 'LOOKUP'].includes(q.point) ||
              ++count !== (cut === 'dispatch' ? 1 : 2)) return decide(q, apply)
          decide(fault === 'copied' ? structuredClone(q) : q, apply)
          switch (fault) {
            case 'approval': now = 1000; break
            case 'evidence': now = 110; break
            case 'rollback': now = 99; break
            case 'offline': active = false; break
            case 'epoch': epoch = 'other'; break
            case 'account': adapter.checkIdentity = () => 'other'; break
            case 'profile': adapter.describe = () => 'other'; break
            case 'revoked': host.revoke('demo', a); break
            case 'within': now = 109; break
          }
        }
        const [result] = await Promise.allSettled([run(p, id)])
        const ok = fault === 'within'
        assert.equal(calls, Number(ok || cut === 'receipt'))
        assert.equal(count, 1 + calls)
        assert.equal(result.status, ok ? 'fulfilled' : 'rejected', result.reason?.stack)
        if (!ok) {
          assert.match(result.reason.message, fault === 'evidence' && query ? /QUERY_UNAVAILABLE/ : failures[fault])
          assert.equal(adapter.progress(), stamp)
        }
        assert.equal(db('SELECT last FROM clock', 'host')[0].last, Math.max(now, 100))
        const view = p.target(id)
        assert.equal(view.state, manual ? 'HANDOFF' : !ok ? 'UNKNOWN' : mode === 'STAGED' ? 'UPLOADED' : 'PUBLISHED')
        assert.equal(view.observations.length, Number(ok && !manual))
        assert.equal(db('SELECT * FROM permits').length, Number(!manual))
        assert.equal(adapter.hits().length, Number(query || ok))
        p.recover()
        assert.deepEqual(p.target(id), view)
        assert.equal(adapter.hits().length, Number(query || ok))
      })
    }
  }

  for (const cut of ['released', 'peer']) {
    test('T17 T41 T55 fresh signal ' + mode + ' ' + cut, async t => {
      const { p, adapter, register, host, dir } = rig(t, { platform: { lost: () => query } })
      const data = input()
      if (!query) data.targets[0].mode = mode
      const [a] = register(data)
      const id = a.targetId
      if (query) await assert.rejects(p.run(id, 0), /RESPONSE_LOST/)
      const stamp = adapter.progress()
      const original = adapter[port].bind(adapter)
      let replay
      adapter[port] = async (d, ...args) => {
        args[args.length - 1] = new AbortController().signal
        replay = () => original(structuredClone(d), ...args)
        if (cut === 'peer') {
          host.revoke('demo', a)
          const other = new SimulatedPlatform(dir)
          try { await other[port](d, ...args) } finally { other.close() }
        }
      }
      if (cut === 'peer') await assert.rejects(run(p, id), /DELIVERY_MISMATCH/)
      else {
        await run(p, id)
        host.revoke('demo', a)
        await assert.rejects(replay(), /DELIVERY_MISMATCH/)
      }
      assert.equal(adapter.progress(), stamp)
      p.recover()
      assert.equal(p.target(id).observations.length, 0)
      assert.equal(adapter.hits().length, Number(query))
    })
  }
}

test('T38 T41 live deadline of an earlier staged object at receipt', async t => {
  let now = 100, count = 0
  const { p, adapter, host, register, db } = rig(t, {
    host: { clock: () => now },
    platform: { result: d => d.action.slot !== 1 ? {} : { object: {
      platform: d.platform, stableAccountId: d.stableAccountId, targetId: d.targetId,
      operationId: d.operationId, action: d.action, remoteId: 'first',
      contentDigest: d.contentDigest, expiresAt: 110
    } } }
  })
  const data = input()
  data.targets[0].mode = 'STAGED'
  const [a] = register(data)
  const first = (await p.run(a.targetId, 0)).target
  const decide = host.decide.bind(host)
  host.decide = (q, apply) => {
    decide(q, apply)
    if (q.point === 'DELIVER' && ++count === 2) now = 110
  }
  await assert.rejects(p.run(a.targetId, first.version), /EXPIRED_OBJECT/)
  assert.equal(adapter.hits().length, 1)
  assert.equal(db('SELECT last FROM clock', 'host')[0].last, 110)
  assert.deepEqual(p.target(a.targetId).objects, first.objects)
})

test('T41 T55 original operation already received before writer', async t => {
  const { p, register, adapter, db } = rig(t)
  const [a] = register()
  const original = adapter.perform.bind(adapter)
  adapter.perform = (d, ...args) => {
    db('INSERT INTO hits(op,id,subject,step,event,data) VALUES(?,?,?,?,NULL,?)', 'receiver',
      d.operationId, d.targetId, 'previous', d.action.step, JSON.stringify(d))
    return original(d, ...args)
  }
  await assert.rejects(p.run(a.targetId, 0), /RECEIVER_REPLAY/)
  assert.equal(db('SELECT * FROM hits', 'receiver').length, 1)
  assert.equal(adapter.pending().length, 0)
  assert.equal(p.target(a.targetId).verified, false)
})

test('T42 T53 T55 passive evidence after withdrawal never borrows an active call', async t => {
  const { p, host, adapter } = rig(t, { platform: { lost: () => true } })
  const args = grant(host)
  const [a] = p.confirm(...args).targets
  await assert.rejects(p.run(a.targetId, 0), /RESPONSE_LOST/)
  const receipt = event(p.target(a.targetId))
  p.withdraw(...args, a)
  adapter.emit(receipt)
  p.sync()
  p.recover()
  const view = p.target(a.targetId)
  assert.equal(view.stopped, true)
  assert.equal(view.verified, true)
  assert.equal(view.observations.length, 1)
  assert.equal(adapter.hits().length, 1)
})

for (const cut of ['dispatch', 'receipt']) {
  test('T33 T41 substituted authority ' + cut, async t => {
    const { p, host, adapter } = rig(t)
    const args = grant(host)
    const [a] = p.confirm(...args).targets
    const other = new SimulatedHost(directory(t), adapter, { initialize: true, clock: () => 100 })
    t.after(() => other.close())
    other.approve(args[1], args[2])
    other.synchronize()
    const decide = host.decide.bind(host)
    let count = 0, calls = 0
    const original = adapter.perform.bind(adapter)
    adapter.perform = (...args) => { calls++; return original(...args) }
    host.decide = (q, apply) => {
      if (q.point !== 'DELIVER' || ++count !== (cut === 'dispatch' ? 1 : 2)) return decide(q, apply)
      host.revoke('demo', a)
      other.decide(q, apply)
    }
    await assert.rejects(p.run(a.targetId, 0), /UNCOORDINATED_RECEIVER/)
    assert.equal(calls, Number(cut === 'receipt'))
    assert.equal(adapter.hits().length, 0)
  })
}

test('T38 T39 T41 live expiry and clock write failure preserve both causes', async t => {
  let now = 100, count = 0
  const { p, db, host, register, adapter } = rig(t, { host: { clock: () => now } })
  const [a, b] = register()
  db('CREATE TRIGGER omit BEFORE UPDATE ON clock WHEN NEW.last=1000 BEGIN SELECT RAISE(IGNORE); END;', 'host')
  const decide = host.decide.bind(host)
  host.decide = (q, apply) => {
    decide(q, apply)
    if (q.point === 'DELIVER' && ++count === 2) now = 1000
  }
  await assert.rejects(p.run(a.targetId, 0), error => {
    assert.ok(error instanceof AggregateError)
    assert.deepEqual(error.errors.map(e => e.message), ['EXPIRED_APPROVAL', 'WRITE_NOT_CONFIRMED'])
    return true
  })
  db('DROP TRIGGER omit', 'host')
  now = 999
  await assert.rejects(p.run(b.targetId, 0), /CLOCK_ROLLBACK/)
  assert.equal(adapter.hits().length, 0)
})

test('T41 T53 live dispatch detects a newly queued original', async t => {
  const { p, host, register, adapter } = rig(t)
  const [a, b] = register()
  const prior = (await p.run(b.targetId, 0)).target
  const decide = host.decide.bind(host)
  let calls = 0
  adapter.perform = async () => { calls++ }
  host.decide = (q, apply) => {
    decide(q, apply)
    if (q.point === 'DELIVER') adapter.emit(event(prior))
  }
  await assert.rejects(p.run(a.targetId, 0), /EVIDENCE_CHANGED/)
  assert.equal(calls, 0)
  assert.equal(adapter.hits().length, 1)
  assert.equal(p.target(b.targetId).observations.length, 2)
})

test('T38 T41 inside decision expiry cannot be hidden on return', async t => {
  let now = 100
  const { p, host, register, adapter, db } = rig(t, { host: { clock: () => now } })
  const [a] = register()
  const decide = host.decide.bind(host)
  host.decide = (q, apply) => {
    if (q.point !== 'DELIVER') return decide(q, apply)
    try { decide(q, reply => { apply(reply); now = 1000 }) }
    finally { now = 100 }
  }
  await assert.rejects(p.run(a.targetId, 0), /EXPIRED_APPROVAL/)
  assert.equal(adapter.hits().length, 0)
  assert.equal(db('SELECT last FROM clock', 'host')[0].last, 1000)
})

test('T41 same authority cannot replace its own terminal reply', async t => {
  const { p, host, register, adapter } = rig(t)
  const [a] = register()
  const decide = host.decide.bind(host)
  let count = 0
  host.decide = (q, apply) => {
    decide(q, apply)
    if (q.point === 'DELIVER' && ++count === 2) decide(q, () => {})
  }
  await assert.rejects(p.run(a.targetId, 0), /UNCOORDINATED_RECEIVER/)
  assert.equal(adapter.hits().length, 0)
})

test('T38 T45 supervisor latency at final receipt counts towards expiry', async t => {
  let now = 100, count = 0, late = false
  const { p, host, register, adapter, db } = rig(t, { host: {
    clock: () => now,
    current(nonce) {
      if (late) now = 1000
      return { nonce, epoch: 'current', active: true }
    }
  } })
  const [a] = register()
  const decide = host.decide.bind(host)
  host.decide = (q, apply) => {
    decide(q, apply)
    if (q.point === 'DELIVER' && ++count === 2) late = true
  }
  await assert.rejects(p.run(a.targetId, 0), /EXPIRED_APPROVAL/)
  assert.equal(now, 1000)
  assert.equal(db('SELECT last FROM clock', 'host')[0].last, 1000)
  assert.equal(adapter.hits().length, 0)
})

test('T38 T41 a peer changed the clock before a newer live sample', async t => {
  let now = 100, count = 0
  const current = nonce => ({ nonce, epoch: 'current', active: true })
  const { p, host, dir, register, adapter, db } = rig(t, { host: { current, clock: () => now } })
  const [a] = register()
  const decide = host.decide.bind(host)
  host.decide = (q, apply) => {
    decide(q, apply)
    if (q.point !== 'DELIVER' || ++count !== 2) return
    const peer = new SimulatedHost(dir, adapter, { current, clock: () => 101 })
    try { peer.synchronize(); peer.decide({ ...q, nonce: 'other' }, () => {}) }
    finally { peer.close() }
    now = 102
  }
  await assert.rejects(p.run(a.targetId, 0), /CLOCK_CHANGED/)
  assert.equal(db('SELECT last FROM clock', 'host')[0].last, 102)
  assert.equal(adapter.hits().length, 0)
})

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Publisher } from '../dist/engine.js'
import { SimulatedHost, SimulatedPlatform } from '../dist/simulation.js'
import { input, media } from '../examples/local.mjs'
import { directory, event, grant, rig, sql } from './support.mjs'

// The queue is local and synchronous, but reading it can outlive a grant.
// An additional cut after the ledger callback models time spent checking
// the ownership chain. Neither cut uses timers or sleeps.
function scenario(t, point, fault, cut = 'snapshot') {
  let now = 100, epoch = 'original', active = true, injected = 0
  const options = { clock: () => now, current: nonce => ({ nonce, epoch, active }) }
  const r = rig(t, { host: options, platform: {
    lost: () => point === 'LOOKUP',
    result: d => d.action.slot === 1 ? { object: {
      platform: d.platform, stableAccountId: d.stableAccountId, targetId: d.targetId,
      operationId: d.operationId, action: d.action, remoteId: 'original',
      contentDigest: d.contentDigest, expiresAt: 110
    } } : {}
  } })
  const { host, adapter } = r
  const change = () => {
    injected++
    switch (fault) {
      case 'epoch': epoch = 'replacement'; break
      case 'offline': active = false; break
      case 'clock': now = 99; break
      case 'invalid': now = undefined; break
      case 'approval': now = 1000; break
      case 'evidence': case 'object': now = 110; break
      case 'identity': adapter.checkIdentity = () => 'other'; break
      case 'adapter': adapter.describe = () => 'changed'; break
      case 'valid': now = 109; break
      default: throw Error('unexpected fault')
    }
  }
  const decide = host.decide.bind(host)
  host.decide = (q, apply) => {
    if (q.point !== point || injected || (fault === 'object' && !adapter.hits().length)) return decide(q, apply)
    if (cut === 'ledger') return decide(q, reply => { apply(reply); change() })
    const pending = adapter.pending.bind(adapter)
    adapter.pending = () => {
      const events = pending()
      delete adapter.pending
      change()
      return events
    }
    return decide(q, apply)
  }
  const data = input()
  if (fault === 'evidence') data.targets[0].profile.rules.expiresAt = 110
  if (fault === 'object') data.targets[0].mode = 'STAGED'
  if (point === 'HANDOFF' || point === 'DISPLAY') data.targets[0].mode = 'MANUAL'
  return { ...r, data, options, count: () => injected, time: n => { now = n } }
}

const reasons = {
  approval: /EXPIRED_APPROVAL/, evidence: /EXPIRED_EVIDENCE/, object: /EXPIRED_OBJECT/,
  epoch: /HOST_CHANGED/, offline: /HOST_UNAVAILABLE/, clock: /CLOCK_ROLLBACK/,
  invalid: /INVALID_INTEGER/, identity: /ADAPTER_CHANGED/, adapter: /ADAPTER_CHANGED/
}

for (const point of ['DELIVER', 'DISPLAY', 'LOOKUP']) {
  for (const cut of ['snapshot', 'ledger']) {
    test('T04 T38 T41 T45 final authority ' + point + ' ' + cut, async t => {
      for (const [fault, reason] of Object.entries(reasons)) {
        if (fault === 'object' && point !== 'DELIVER') continue
        if (cut === 'ledger' && ['identity', 'adapter'].includes(fault)) continue
        const { p, register, data, adapter, db, count } = scenario(t, point, fault, cut)
        let [a] = register(data)
        if (fault === 'object') a = (await p.run(a.targetId, 0)).target
        if (point === 'LOOKUP') await assert.rejects(p.run(a.targetId, 0), /RESPONSE_LOST/)
        const before = adapter.hits()
        // Test dispatch separately. A later receiver veto must not hide a
        // leaked invocation even when both checks would give the same error.
        let calls = 0
        adapter.lookup = adapter.perform = adapter.handoff = async () => { calls++ }
        const run = point === 'LOOKUP' ? p.reconcile(a.targetId) :
          point === 'DISPLAY' ? p.beginHandoff(a.targetId, 0) : p.run(a.targetId, a.version)
        const expected = point === 'LOOKUP' && fault === 'evidence' ? /QUERY_UNAVAILABLE/ : reason
        await assert.rejects(run, expected, fault)
        assert.equal(count(), 1, fault)
        assert.equal(calls, 0, fault)
        assert.deepEqual(adapter.hits(), before, fault)
        const state = p.target(a.targetId)
        assert.equal(state.state, point === 'DISPLAY' ? 'HANDOFF' : 'UNKNOWN', fault)
        assert.equal(state.stopped, false)
        assert.equal(state.next, 'VERIFY_ONLY')
        assert.equal(db('SELECT * FROM permits').length, point === 'DISPLAY' ? 0 : state.operations.length)
        if (fault === 'approval') assert.equal(db('SELECT last FROM clock', 'host')[0].last, 1000)
        p.recover()
        await assert.rejects(p.run(a.targetId, state.version), /NOT_RUNNABLE/)
        assert.deepEqual(adapter.hits(), before)
      }
    })
  }
}

for (const point of ['REGISTER', 'CLAIM', 'PERMIT', 'HANDOFF']) {
  test('T38 T41 T45 authority after queue scan ' + point, async t => {
    for (const fault of ['identity', 'adapter', 'approval', 'evidence', 'epoch', 'offline', 'clock', 'invalid']) {
      const { p, host, data, adapter, db, count } = scenario(t, point, fault)
      const args = grant(host, data)
      if (point === 'REGISTER') {
        assert.throws(() => p.confirm(...args), reasons[fault], fault)
        assert.equal(p.get('demo'), null)
        assert.equal(db('SELECT * FROM guards').length, 0)
      } else {
        const [a] = p.confirm(...args).targets
        await assert.rejects(point === 'HANDOFF' ? p.beginHandoff(a.targetId, 0) : p.run(a.targetId, 0), reasons[fault], fault)
        assert.equal(p.target(a.targetId).state, point === 'PERMIT' ? 'NOT_SENT' :
          point === 'CLAIM' ? 'QUEUED' : 'HANDOFF_PENDING', fault)
      }
      assert.equal(count(), 1)
      assert.equal(db('SELECT * FROM permits').length, 0)
      assert.equal(db('SELECT * FROM decisions').length, 0)
      assert.equal(adapter.hits().length, 0)
    }
  })
}

test('T38 T42 late refusal persists across a fresh host using the original supervisor', async t => {
  const { p, data, dir, opts, options, register, adapter, time } = scenario(t, 'DELIVER', 'approval', 'ledger')
  const [a, b] = register(data)
  await assert.rejects(p.run(a.targetId, 0), /EXPIRED_APPROVAL/)
  await p.close()
  time(999)
  const other = new SimulatedHost(dir, adapter, options)
  const q = new Publisher({ ...opts, host: other })
  t.after(async () => { await q.close(); other.close() })
  q.recover()
  await assert.rejects(q.run(b.targetId, 0), /CLOCK_ROLLBACK/)
  assert.equal(q.target(a.targetId).state, 'UNKNOWN')
  assert.equal(adapter.hits().length, 0)
})

test('T38 T41 a later sample within the window still permits exactly one delivery', async t => {
  for (const cut of ['snapshot', 'ledger']) {
    const { p, register, data, adapter, count } = scenario(t, 'DELIVER', 'valid', cut)
    data.targets[0].profile.rules.expiresAt = 110
    const [a] = register(data)
    assert.equal((await p.run(a.targetId, 0)).target.verified, true)
    assert.equal(count(), 1)
    assert.equal(adapter.hits().length, 1)
  }
})

test('T38 T45 supervisor latency counts towards expiry, nonces never repeat', async t => {
  let late = false, now = 100
  const seen = new Set()
  const { p, register, host, adapter } = rig(t, { host: {
    clock: () => now,
    current(nonce) {
      assert.ok(!seen.has(nonce))
      seen.add(nonce)
      if (late) now = 1000
      return { nonce, epoch: 'current', active: true }
    }
  } })
  const [a] = register()
  const decide = host.decide.bind(host)
  host.decide = (q, apply) => decide(q, reply => {
    apply(reply)
    if (q.point === 'DELIVER') late = true
  })
  let calls = 0
  adapter.perform = async () => { calls++ }
  await assert.rejects(p.run(a.targetId, 0), /EXPIRED_APPROVAL/)
  assert.equal(calls, 0)
  assert.equal(now, 1000)
  assert.equal(adapter.hits().length, 0)
})

for (const first of [1, 2]) {
  test('T15 T20 T38 earliest remote deadline belongs to slot ' + first, async t => {
    let now = 100
    const { p, host, adapter, register } = rig(t, {
      host: { clock: () => now },
      platform: { result: d => d.action.slot === 0 ? {} : { object: {
        platform: d.platform, stableAccountId: d.stableAccountId,
        targetId: d.targetId, operationId: d.operationId, action: d.action,
        remoteId: 'uploaded-' + d.action.slot, contentDigest: d.contentDigest,
        expiresAt: d.action.slot === first ? 120 : 160
      } } }
    })
    const data = input()
    data.targets[0].mode = 'STAGED'
    const [a, b] = register(data)
    const file = (await p.run(a.targetId, 0)).target
    const cover = (await p.run(a.targetId, file.version)).target
    const decide = host.decide.bind(host)
    host.decide = (q, apply) => decide(q, reply => {
      apply(reply)
      if (q.point === 'DELIVER' && q.subjects[0].platform === 'alpha') now = 120
    })
    let calls = 0
    adapter.perform = async () => { calls++ }
    await assert.rejects(p.run(a.targetId, cover.version), /EXPIRED_OBJECT/)
    assert.equal(calls, 0)
    delete adapter.perform
    assert.equal(p.target(a.targetId).state, 'UNKNOWN')
    assert.deepEqual(p.target(a.targetId).objects, cover.objects)
    assert.equal((await p.run(b.targetId, 0)).target.verified, true)
    assert.deepEqual(adapter.hits().map(x => [x.platform, x.action.slot]), [['alpha', 1], ['alpha', 2], ['beta', 0]])
  })
}

test('T38 T39 T44 late expiry plus failure to save the clock reports both failures', async t => {
  const { p, db, register, data, adapter, time } = scenario(t, 'DELIVER', 'approval', 'ledger')
  const [a, b] = register(data)
  db('CREATE TRIGGER omit BEFORE UPDATE ON clock WHEN NEW.last=1000 BEGIN SELECT RAISE(IGNORE); END;', 'host')
  await assert.rejects(p.run(a.targetId, 0), error => {
    assert.ok(error instanceof AggregateError)
    assert.deepEqual(error.errors.map(e => e.message), ['EXPIRED_APPROVAL', 'WRITE_NOT_CONFIRMED'])
    return true
  })
  db('DROP TRIGGER omit', 'host')
  assert.equal(p.target(a.targetId).state, 'UNKNOWN')
  assert.equal(db('SELECT last FROM clock', 'host')[0].last, 100)
  time(999)
  await assert.rejects(p.run(b.targetId, 0), /CLOCK_ROLLBACK/)
  assert.equal(adapter.hits().length, 0)
})

for (const mode of ['DIRECT', 'MANUAL', 'LOOKUP']) {
  test('T33 T38 T41 T45 identity check can expose a late revocation ' + mode, async t => {
    const manual = mode === 'MANUAL', lookup = mode === 'LOOKUP'
    const data = input()
    if (manual) data.targets[0].mode = 'MANUAL'
    const { p, register, host, adapter } = rig(t, { platform: { lost: () => lookup } })
    const [a] = register(data)
    if (lookup) await assert.rejects(p.run(a.targetId, 0), /RESPONSE_LOST/)
    let inside = false, attempts = 0, queries = 0
    const decide = host.decide.bind(host)
    host.decide = (q, apply) => decide(q, reply => {
      inside = ['DELIVER', 'DISPLAY', 'LOOKUP'].includes(q.point)
      try { apply(reply) } finally { inside = false }
    })
    adapter.checkIdentity = target => {
      if (inside) {
        attempts++
        assert.throws(() => host.revoke('demo', a), /transaction|locked|busy/i)
      }
      return target.stableAccountId
    }
    adapter.lookup = async () => { queries++ }
    await assert.rejects(lookup ? p.reconcile(a.targetId) : manual ? p.beginHandoff(a.targetId, 0) :
      p.run(a.targetId, 0), /HOST_PAUSED|EVIDENCE_CHANGED/)
    assert.equal(attempts, 1)
    assert.equal(queries, 0)
    assert.equal(adapter.hits().length, Number(lookup))
    assert.equal(p.target(a.targetId).state, manual ? 'HANDOFF' : 'UNKNOWN')
    assert.equal(p.target(a.targetId).stopped, false)
  })
}

for (const [fault, reason] of [['approval', /EXPIRED_APPROVAL/], ['epoch', /HOST_CHANGED/]]) {
  test('T38 T41 T45 final progress read precedes the last confirmation ' + fault, async t => {
    let late = false, now = 100, epoch = 'first'
    const { host, p, register, adapter } = rig(t, { host: {
      clock: () => now, current: nonce => ({ nonce, epoch, active: true })
    } })
    const [a] = register()
    const decide = host.decide.bind(host), progress = adapter.progress.bind(adapter)
    host.decide = (q, apply) => decide(q, reply => {
      apply(reply)
      if (q.point === 'DELIVER') late = true
    })
    adapter.progress = () => {
      if (late) {
        if (fault === 'approval') now = 1000
        else epoch = 'replacement'
      }
      return progress()
    }
    await assert.rejects(p.run(a.targetId, 0), reason)
    assert.equal(p.target(a.targetId).state, 'UNKNOWN')
    assert.equal(adapter.hits().length, 0)
  })
}

for (const cut of ['before', 'after']) {
  test('T41 T53 receiver commit during the terminal sample ' + cut + ' ledger check', async t => {
    let armed = false, injected = 0
    const { host, p, register, adapter, db } = rig(t, { host: { clock() {
      if (armed) {
        armed = false
        injected++
        const record = JSON.parse(db('SELECT body FROM targets WHERE id=?', 'execution', a.targetId)[0].body)
        adapter.emit(event(record))
      }
      return 100
    } } })
    const [a] = register()
    const decide = host.decide.bind(host)
    host.decide = (q, apply) => {
      if (q.point !== 'DELIVER') return decide(q, apply)
      const pending = adapter.pending.bind(adapter)
      adapter.pending = () => {
        delete adapter.pending
        armed = cut === 'before'
        return pending()
      }
      return decide(q, reply => {
        apply(reply)
        armed = cut === 'after'
      })
    }
    await assert.rejects(p.run(a.targetId, 0), /EVIDENCE_CHANGED/)
    assert.equal(injected, 1)
    assert.equal(adapter.hits().length, 0)
    assert.equal(p.target(a.targetId).observations.length, 1)
  })
}

test('T08 T41 T53 a receiver commit during the registration sample cannot take the guard', t => {
  let armed = false
  const { host, p, adapter, db } = rig(t, { host: { clock() {
    if (armed) {
      armed = false
      adapter.emit(event({ ...args[1].targets[0], targetId: 'prior', operations: [
        { operationId: 'previous', action: { step: 'FINAL_SUBMIT', slot: 0, partId: 0, offset: 0, length: 0 } }
      ] }))
    }
    return 100
  } } })
  const args = grant(host)
  const pending = adapter.pending.bind(adapter)
  adapter.pending = () => {
    delete adapter.pending
    armed = true
    return pending()
  }
  assert.throws(() => p.confirm(...args), /EVIDENCE_CHANGED/)
  assert.equal(p.get('demo'), null)
  assert.equal(db('SELECT * FROM guards').length, 0)
  assert.equal(adapter.pending().length, 1)
})

// Public Sender ports can be wrappers, or independent receiver processes.
// A receipt committed while sampling the final clock must still fence them.
for (const point of ['DELIVER', 'DISPLAY', 'LOOKUP']) {
  test('T41 T53 wrapped sender commit at final clock ' + point, async t => {
    const dir = directory(t)
    const adapter = new SimulatedPlatform(dir, { initialize: true, lost: () => point === 'LOOKUP' })
    const sender = Object.fromEntries(['progress', 'pending', 'verify', 'acknowledge', 'acknowledgeBatch']
      .map(k => [k, adapter[k].bind(adapter)]))
    let armed = false, injected, lookups = 0
    const host = new SimulatedHost(dir, sender, { initialize: true, clock() {
      if (armed) {
        armed = false
        const row = sql(dir, 'SELECT body FROM targets WHERE id=?', 'execution', id)[0]
        injected = event(JSON.parse(row.body))
        adapter.emit(injected)
      }
      return 100
    } })
    const p = new Publisher({ directory: dir, host, adapter, media, initialize: true })
    t.after(async () => { await p.close(); host.close(); adapter.close() })
    p.recover()
    const data = input()
    if (point === 'DISPLAY') data.targets[0].mode = 'MANUAL'
    const id = p.confirm(...grant(host, data)).targets[0].targetId
    if (point === 'LOOKUP') await assert.rejects(p.run(id, 0), /RESPONSE_LOST/)
    adapter.lookup = async () => { lookups++ }
    const decide = host.decide.bind(host)
    host.decide = (q, apply) => decide(q, reply => {
      apply(reply)
      armed = q.point === point
    })
    const run = point === 'LOOKUP' ? p.reconcile(id) :
      point === 'DISPLAY' ? p.beginHandoff(id, 0) : p.run(id, 0)
    await assert.rejects(run, /EVIDENCE_CHANGED/)
    assert.ok(injected)
    assert.equal(lookups, 0)
    assert.equal(adapter.hits().length, Number(point === 'LOOKUP'))
    assert.deepEqual(p.target(id).observations, [injected])
    assert.equal(p.target(id).verified, true)
  })
}

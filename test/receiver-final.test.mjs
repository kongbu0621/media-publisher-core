import assert from 'node:assert/strict'
import { test } from 'node:test'
import { event, follow, grant, rig } from './support.mjs'
import { input } from '../examples/local.mjs'
import { SimulatedHost } from '../dist/simulation.js'

// After the dispatch decision, without a sync or a new execution version.
const cases = {
  revoke: /REVOKED/, withdrawal: /REVOKED/, expiry: /EXPIRED_APPROVAL/,
  epoch: /HOST_CHANGED/, inactive: /HOST_UNAVAILABLE/, identity: /ADAPTER_CHANGED/,
  profile: /ADAPTER_CHANGED/, clock: /CLOCK_ROLLBACK/, pending: /EVIDENCE_PENDING/,
  valid: null, sibling: null
}
for (const port of ['perform', 'handoff', 'lookup']) {
  for (const [change, reason] of Object.entries(cases)) {
    test('T09 T38 T41 T45 T53 receiver final ' + port + ' ' + change, async t => {
      const manual = port === 'handoff', lookup = port === 'lookup'
      let now = 100, epoch = 'live', active = true
      const options = { clock: () => now, current: nonce => ({ nonce, epoch, active }) }
      const { p, adapter, host, dir, db } = rig(t, { host: options, platform: { lost: () => lookup } })
      const data = input()
      if (manual) data.targets[0].mode = 'MANUAL'
      const [a, b] = p.confirm(...grant(host, data)).targets
      const id = a.targetId
      if (lookup) await assert.rejects(p.run(id, 0), /RESPONSE_LOST/)
      const original = adapter[port].bind(adapter)
      const grantData = JSON.parse(db('SELECT data FROM grants', 'host')[0].data)
      const before = adapter.progress()
      let calls = 0
      adapter[port] = async (...args) => {
        calls++
        // Use a different connection. The controller has not seen its queue.
        const other = new SimulatedHost(dir, adapter, options)
        try {
          switch (change) {
            case 'revoke': other.revoke('demo', a); break
            case 'withdrawal': other.withdraw(grantData, a); break
            case 'expiry': now = 1000; break
            case 'epoch': epoch = 'other'; break
            case 'inactive': active = false; break
            case 'clock': now = 99; break
            case 'identity': adapter.checkIdentity = () => 'other'; break
            case 'profile': adapter.describe = () => 'other'; break
            case 'pending':
              // Wrong declared subject. The operation link alone must block.
              adapter.emit(event(p.target(id), { platform: b.platform, targetId: b.targetId }))
              break
            case 'valid': now = 101; break
            case 'sibling': other.revoke('demo', b); break
          }
        } finally { other.close() }
        return original(...args)
      }
      const run = lookup ? p.reconcile(id) : manual ? p.beginHandoff(id, 0) : p.run(id, 0)
      if (reason) await assert.rejects(run, reason)
      else await run
      assert.equal(calls, 1)
      assert.equal(adapter.hits().length, Number(lookup || !reason))
      const saved = p.target(id)
      assert.equal(saved.stopped, change === 'withdrawal')
      assert.equal(saved.state, manual ? 'HANDOFF' : reason ? 'UNKNOWN' : 'PUBLISHED')
      assert.equal(saved.verified, !manual && !reason)
      if (reason && change !== 'pending') assert.equal(adapter.progress(), before)
      if (change === 'pending') assert.equal(host.inbox().length, 1)
      if (change === 'expiry') {
        assert.equal(db('SELECT last FROM clock', 'host')[0].last, 1000)
        now = 999
        await assert.rejects(p.run(b.targetId, 0), /CLOCK_ROLLBACK/)
      }
    })
  }
}

for (const mode of ['DIRECT','MANUAL']) {
  test('T08 T25 T68 buffered successor sees queued success before sync ' + mode, async t => {
    const { p, adapter, register } = rig(t, { platform: { result: () => ({
      status: 'REJECTED', workId: null, visibility: null
    }) } })
    const [a] = register()
    const parent = (await p.run(a.targetId, 0)).target
    p.cancel(a.targetId, parent.version)
    const [next] = register(follow(p.target(a.targetId), mode), 'next')
    const manual = mode === 'MANUAL'
    const port = manual ? 'handoff' : 'perform'
    const receive = adapter[port].bind(adapter)
    adapter[port] = (...args) => {
      adapter.emit(event(parent))
      return receive(...args)
    }
    await assert.rejects(manual ? p.beginHandoff(next.targetId, 0) : p.run(next.targetId, 0), /EVIDENCE_PENDING/)
    assert.equal(adapter.hits().length, 1)
    for (const id of [a.targetId, next.targetId]) assert.equal(p.target(id).disputed, true)
  })
}

for (const hook of ['offline','result','lost']) {
  test('T41 T45 last receiver hook cannot revoke then accept ' + hook, async t => {
    const { p, adapter, register, host } = rig(t, { platform: { [hook]() {
      host.revoke('demo', a)
      return hook === 'result' ? {} : false
    } } })
    const [a] = register()
    await assert.rejects(p.run(a.targetId, 0), /REVOKED/)
    assert.equal(adapter.hits().length, 0)
    assert.equal(p.target(a.targetId).state, 'UNKNOWN')
  })
}

for (const type of ['object','rule','owner']) {
  test('T15 T20 T38 T41 staged reception checks ' + type, async t => {
    let now = 100
    const { p, db, register, adapter } = rig(t, {
      host: { clock: () => now }, platform: { result: d => d.action.slot === 1 ? { object: {
        platform: d.platform, stableAccountId: d.stableAccountId, action: d.action, targetId: d.targetId,
        operationId: d.operationId, remoteId: 'uploaded', contentDigest: d.contentDigest, expiresAt: 120
      } } : {} }
    })
    const data = input()
    data.targets[0].mode = 'STAGED'
    if (type === 'rule') data.targets[0].profile.rules.expiresAt = 110
    const [a] = register(data)
    const file = (await p.run(a.targetId, 0)).target
    const original = adapter.perform.bind(adapter)
    adapter.perform = (...args) => {
      if (type === 'owner') db('DELETE FROM guards WHERE owner=?', 'execution', a.targetId)
      else now = type === 'rule' ? 110 : 120
      return original(...args)
    }
    await assert.rejects(p.run(a.targetId, file.version), {
      object: /EXPIRED_OBJECT/, rule: /EXPIRED_EVIDENCE/, owner: /WORK_PROTECTED/
    }[type])
    assert.equal(adapter.hits().length, 1)
    assert.deepEqual(p.target(a.targetId).objects, file.objects)
  })
}

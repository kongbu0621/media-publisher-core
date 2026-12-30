import { test } from 'node:test'
import assert from 'node:assert/strict'
import { event, grant, rig } from './support.mjs'

test('T37 durable ownership remove cannot be bypassed by a direct bind replay', t => {
  const { host, dir, db } = rig(t)
  const id = db('SELECT id FROM store_identity')[0].id
  assert.throws(() => host.bindExecution(id, dir, null, true), /EXECUTION_MISMATCH/)
})

// Only the public progress port changes. The underlying SQLite snapshot is
// stable, so its independent membership checks cannot mask a missed fence.
for (const stage of ['changing queue','unstable snapshot']) {
  test('T46 T58 ' + stage + ' with a different public progress stamp', t => {
    const { p, host, adapter } = rig(t)
    const args = grant(host)
    let version = 0, reads = 0
    const pending = adapter.pending.bind(adapter)
    adapter.progress = () => String(version)
    adapter.pending = () => {
      if (++reads === (stage === 'changing queue' ? 2 : 1)) version++
      return pending()
    }
    if (stage === 'changing queue') assert.throws(() => p.recover(), /EVIDENCE_CHANGED/)
    else assert.throws(() => p.confirm(...args), /EVIDENCE_CHANGED/)
    assert.equal(p.get('demo'), null)
    assert.equal(adapter.hits().length, 0)
  })
}

test('T55 skipped synchronization cannot reuse readiness from an earlier term', async t => {
  const { p, host, adapter, register } = rig(t)
  const [a] = register()
  host.synchronize = () => {}
  assert.throws(() => p.recover(), /INCOMPLETE_SYNC/)
  await assert.rejects(p.run(a.targetId,0), /RECOVERY_REQUIRED/)
  delete host.synchronize
  p.recover()
  assert.equal((await p.run(a.targetId,0)).target.verified,true)
  assert.equal(adapter.hits().length,1)
})

for (const side of ['sender','host']) {
  test('T55 T59 redirected confirmation cannot remove another original at ' + side, async t => {
    const { p, host, adapter, register } = rig(t, {platform:{lost:()=>true}})
    const [a] = register()
    await assert.rejects(p.run(a.targetId,0), /RESPONSE_LOST/)
    const target = p.target(a.targetId)
    const first = event(target)
    const foreign = event(target, { operationId:'absent', requestRef:'absent' })
    const port = side === 'host' ? host : adapter
    adapter.emit(first)
    if (side === 'host') adapter.emit(foreign)
    const acknowledge = port.acknowledge.bind(port)
    port.acknowledge = () => {
      if (side === 'sender') adapter.emit(foreign)
      acknowledge(foreign)
    }
    assert.throws(() => p.sync(), /ACK_SCOPE/)
    assert.deepEqual(side === 'host' ? host.inbox() : adapter.pending(), [first,foreign])
    delete port.acknowledge
    p.recover()
    assert.deepEqual(host.inbox(), [foreign])
    assert.deepEqual(p.target(a.targetId).observations,[first])
    assert.equal(adapter.hits().length,1)
  })
}

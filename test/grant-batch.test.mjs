import assert from 'node:assert/strict'
import { test } from 'node:test'
import { grant, rig } from './support.mjs'

// A host may keep its local pending array live, or recycle records on
// acknowledgement. Its durable queue must agree with every processed stop.
for (const edit of ['remove', 'reuse', 'append']) {
  test('T28 T42 T63 withdrawal snapshot survives host buffer ' + edit, t => {
    const { p, host, register, db, adapter } = rig(t)
    const [a, b] = register()
    const command = JSON.parse(db('SELECT data FROM grants', 'host')[0].data)
    host.withdraw(command, a)
    if (edit !== 'append') host.withdraw(command, b)
    const pending = host.withdrawals.bind(host)
    const confirm = host.confirmStop.bind(host)
    const buffer = structuredClone(pending())
    host.withdrawals = () => buffer
    let count = 0
    host.confirmStop = item => {
      confirm(item)
      if (++count !== 1) return
      if (edit === 'remove') buffer.shift()
      if (edit === 'reuse') Object.assign(buffer[1].subject, buffer[0].subject)
      if (edit === 'append') {
        host.withdraw(command, b)
        buffer.push(...pending())
      }
    }
    assert.doesNotThrow(() => p.sync())
    assert.equal(count, edit === 'append' ? 1 : 2)
    assert.equal(pending().length, edit === 'append' ? 1 : 0)
    assert.equal(p.target(a.targetId).stopped, true)
    assert.equal(p.target(b.targetId).stopped, edit !== 'append')
    host.withdrawals = pending
    p.recover()
    assert.equal(count, 2)
    assert.equal(p.target(b.targetId).stopped, true)
    assert.equal(pending().length, 0)
    assert.equal(adapter.hits().length, 0)
  })
}

for (const registered of [false, true]) {
  test('T28 T42 T63 mismatched withdrawal digest before stop, registered=' + registered, t => {
    const { p, host, db, adapter } = rig(t)
    const args = grant(host)
    if (registered) p.confirm(...args)
    const before = p.get('demo')
    const command = JSON.parse(db('SELECT data FROM grants', 'host')[0].data)
    host.withdraw(command, command.plan.targets[0])
    const pending = host.withdrawals.bind(host)
    const altered = structuredClone(pending())
    altered[0].command.payloadDigest = '0'.repeat(64)
    host.withdrawals = () => altered
    assert.throws(() => p.sync(), /COMMAND_MISMATCH/)
    assert.deepEqual(p.get('demo'), before)
    assert.equal(pending().length, 1)
    host.withdrawals = pending
    p.recover()
    const batch = p.confirm(...args)
    if (registered) assert.deepEqual(batch.targets.map(a => a.stopped), [true, false])
    else assert.equal(batch.status, 'WITHDRAWN')
    assert.equal(pending().length, 0)
    assert.equal(adapter.hits().length, 0)
  })
}

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { event, rig } from './support.mjs'

test('T28 T42 T63 recovery cannot mistake a wrapped withdrawal for an empty queue', async t => {
  const { p, host, register, db, adapter } = rig(t)
  const [a, b] = register()
  host.withdraw(JSON.parse(db('SELECT data FROM grants', 'host')[0].data), a)
  const read = host.withdrawals.bind(host)
  host.withdrawals = () => ({ items: read() })
  assert.throws(() => p.recover(), /INVALID_PORT_BATCH/)
  assert.equal(read().length, 1)
  assert.equal(p.target(a.targetId).stopped, false)
  await assert.rejects(p.run(b.targetId, 0), /RECOVERY_REQUIRED/)
  host.withdrawals = read
  p.recover()
  assert.equal(read().length, 0)
  assert.equal(p.target(a.targetId).stopped, true)
  assert.equal(adapter.hits().length, 0)
})

for (const method of ['pending', 'inbox']) {
  test('T08 T42 no delivery with malformed ' + method, async t => {
    const { p, adapter, host, register } = rig(t)
    const [a] = register()
    const port = method === 'pending' ? adapter : host
    const read = port[method].bind(port)
    const accessor = Object.defineProperty([], 0, { get: () => assert.fail('read batch accessor') })
    for (const invalid of [false, {}, { length: 0 }, Array(1), accessor, new Proxy([], {})]) {
      port[method] = () => invalid
      await assert.rejects(p.run(a.targetId, 0), /INVALID_PORT_BATCH/)
      assert.equal(adapter.hits().length, 0)
      assert.equal(p.target(a.targetId).version, 0)
      port[method] = read
      p.recover()
    }
    await p.run(a.targetId, 0)
    assert.equal(adapter.hits().length, 1)
  })
}

test('T08 T64 pending evidence survives a bad snapshot and a custom array iterator', async t => {
  const { p, adapter, register } = rig(t, { platform: { lost: () => true } })
  const [a] = register()
  await assert.rejects(p.run(a.targetId, 0), /RESPONSE_LOST/)
  const e = event(p.target(a.targetId))
  adapter.emit(e)
  const read = adapter.pending.bind(adapter)
  adapter.pending = () => ({ items: read() })
  assert.throws(() => p.sync(), /INVALID_PORT_BATCH/)
  assert.deepEqual(read(), [e])
  adapter.pending = () => Object.freeze(Object.assign(read(), { [Symbol.iterator]: function* () {} }))
  p.recover()
  assert.equal(read().length, 0)
  assert.equal(p.target(a.targetId).verified, true)
  assert.equal(adapter.hits().length, 1)
})

for (const stage of ['emit', 'receiver', 'host']) {
  test('T55 T59 batch membership follows data slots at ' + stage, async t => {
    const { p, host, adapter, register } = rig(t, { platform: { lost: () => true } })
    const [a] = register()
    await assert.rejects(p.run(a.targetId, 0), /RESPONSE_LOST/)
    const target = p.target(a.targetId)
    const first = event(target)
    const later = event(target)
    // An array subclass or a decorated buffer may shadow collection methods.
    // Neither enqueuing nor confirming [first] may act on an unlisted event.
    const batch = Object.freeze(Object.assign([first], { map: () => [later] }))
    if (stage === 'emit') {
      adapter.emitBatch(batch)
      assert.deepEqual(adapter.pending(), [first])
      return
    }
    adapter.emitBatch([first, later])
    if (stage === 'host') host.synchronize()
    const side = stage === 'host' ? host : adapter
    side.acknowledgeBatch(batch)
    assert.deepEqual(stage === 'host' ? host.inbox() : adapter.pending(), [later])
  })
}

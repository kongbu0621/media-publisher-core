import { test } from 'node:test'
import assert from 'node:assert/strict'
import { event, rig } from './support.mjs'

for (const stage of ['inbox', 'pending', 'acknowledgeBatch']) {
  test('T50 T55 partial ' + stage + ' never completes recovery', async t => {
    const { p, host, adapter, register } = rig(t, { platform:{ lost:()=>true } })
    const [a,b] = register()
    await assert.rejects(p.run(a.targetId,0),/RESPONSE_LOST/)
    const original = p.target(a.targetId)
    const events = [event(original,{ status:'UNKNOWN', workId:null, visibility:null }),event(original,{ revision:3 })]
    adapter.emitBatch(events)
    const port = stage === 'pending' ? adapter : host
    const read = port[stage].bind(port)
    if (stage === 'acknowledgeBatch') port[stage] = events => read(events.slice(0,1))
    else port[stage] = () => read().slice(0,stage === 'pending' ? 0 : 1)
    assert.throws(() => p.recover(), /INCOMPLETE_SYNC/)
    if (stage !== 'acknowledgeBatch') assert.deepEqual(p.target(a.targetId),original)
    assert.equal((stage === 'acknowledgeBatch' ? host.inbox() : read()).length,
      stage === 'acknowledgeBatch' ? 1 : 2)
    await assert.rejects(p.run(b.targetId,0), /RECOVERY_REQUIRED/)
    port[stage] = read
    p.recover()
    p.recover()
    assert.deepEqual(p.target(a.targetId).observations,events)
    assert.equal(p.target(a.targetId).verified,true)
    assert.deepEqual(host.inbox(),[])
    assert.equal(adapter.hits().length,1)
  })
}

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { grant, rig } from './support.mjs'

for (const fault of ['redirect', 'skip request', 'skip confirmation', 'mutate confirmation']) {
  test('T42 T63 exact withdrawal required for ' + fault, async t => {
    const { p, host, adapter } = rig(t)
    const args = grant(host)
    const [a,b] = p.confirm(...args).targets
    const withdraw = host.withdraw.bind(host)
    const confirm = host.confirmStop.bind(host)
    if (fault === 'redirect') host.withdraw = c => withdraw(c, b)
    if (fault === 'skip request') host.withdraw = () => {}
    if (fault === 'skip confirmation') host.confirmStop = () => {}
    if (fault === 'mutate confirmation') host.confirmStop = w => {
      withdraw(w.command, b)
      try { w.subject = b } catch {}
      if (w.subject === b) confirm(w)
    }
    assert.throws(() => p.withdraw(...args, a), /UNCONFIRMED_STOP/)
    const requested = !['redirect','skip request'].includes(fault)
    assert.equal(p.target(a.targetId).stopped, requested)
    assert.equal(p.target(b.targetId).stopped, false)
    assert.equal(host.withdrawals().length, Number(requested) + Number(fault === 'mutate confirmation'))
    await assert.rejects(p.run(b.targetId,0), /RECOVERY_REQUIRED/)
    host.withdraw = withdraw
    host.confirmStop = confirm
    p.withdraw(...args, a)
    p.recover()
    assert.equal(p.target(a.targetId).stopped, true)
    assert.equal(host.withdrawals().length, 0)
    assert.equal(adapter.hits().length, 0)
  })
}

for (const fault of ['partial','empty','wrong subject','repeat']) {
  test('T42 T50 complete withdrawal snapshot before stop ' + fault, async t => {
    const { p, host, register, db } = rig(t)
    const [a,b] = register()
    const c = JSON.parse(db('SELECT data FROM grants','host')[0].data)
    host.withdraw(c,a)
    if (fault !== 'wrong subject') host.withdraw(c,b)
    const read = host.withdrawals.bind(host)
    const batch = read()
    host.withdrawals = () => fault === 'empty' ? [] : fault === 'partial' ? batch.slice(0,1) :
      fault === 'repeat' ? [batch[0],batch[0]] : [{ command:c, subject:b }]
    assert.throws(() => p.recover(), /INCOMPLETE_SYNC/)
    assert.deepEqual(p.get('demo').targets.map(x => x.stopped), [false,false])
    assert.deepEqual(read(),batch)
    await assert.rejects(p.run(b.targetId,0), /RECOVERY_REQUIRED/)
    host.withdrawals = read
    p.recover()
    assert.deepEqual(p.get('demo').targets.map(x => x.stopped), [true,fault !== 'wrong subject'])
    assert.deepEqual(read(),[])
  })
}

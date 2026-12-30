import assert from 'node:assert/strict'
import { test } from 'node:test'
import { grant, rig } from './support.mjs'
import { input } from '../examples/local.mjs'

for (const name of ['perform', 'handoff', 'lookup']) {
  test('T41 final approval follows local port resolution for ' + name, async t => {
    const { p, host, adapter, register } = rig(t, { platform: { lost: () => name === 'lookup' } })
    const data = input()
    if (name === 'handoff') data.targets[0].mode = 'MANUAL'
    const [a] = register(data)
    if (name === 'lookup') await assert.rejects(p.run(a.targetId, 0), /RESPONSE_LOST/)
    const original = adapter[name]
    let calls = 0, reads = 0
    Object.defineProperty(adapter, name, { get() {
      reads++
      host.revoke('demo', a)
      return function (...args) {
        calls++
        return Reflect.apply(original, this, args)
      }
    } })
    const call = name === 'handoff' ? p.beginHandoff(a.targetId, 0)
      : name === 'lookup' ? p.reconcile(a.targetId) : p.run(a.targetId, 0)
    await assert.rejects(call, /REVOKED/)
    assert.equal(reads, 1)
    assert.equal(calls, 0)
    assert.equal(adapter.hits().length, name === 'lookup' ? 1 : 0)
  })
}

for (const name of ['withdraw','confirmStop']) {
  test('T42 T63 synchronous failure of ' + name + ' suspends admission like an incomplete reply', async t => {
    const { p, host, adapter } = rig(t)
    const args = grant(host)
    const [a,b] = p.confirm(...args).targets
    const original = host[name]
    const fault = Error('outcome not known')
    host[name] = () => { throw fault }
    assert.throws(() => p.withdraw(...args, a), e => e === fault)
    assert.equal(p.target(a.targetId).stopped, name === 'confirmStop')
    await assert.rejects(p.run(b.targetId, 0), /RECOVERY_REQUIRED/)
    host[name] = original
    p.withdraw(...args, a)
    p.recover()
    assert.equal(p.target(a.targetId).stopped, true)
    assert.equal(adapter.hits().length, 0)
    assert.equal((await p.run(b.targetId, 0)).target.verified, true)
  })
}

test('T41 a definite grant mismatch does not suspend a sibling', async t => {
  const { p, host, adapter } = rig(t)
  const args = grant(host)
  const [a, b] = p.confirm(...args).targets
  const [id, plan, approval] = args
  assert.throws(() => p.withdraw(id, plan, { ...approval, approvalId: 'different' }, a), /ID_CONFLICT/)
  await assert.doesNotReject(p.run(b.targetId, 0))
  assert.equal(p.target(b.targetId).verified, true)
  assert.equal(adapter.hits().length, 1)
})

for (const name of ['withdraw', 'confirmStop']) {
  test('T42 T63 controller refuses reentry inside ' + name, async t => {
    const { p, host, adapter } = rig(t)
    const args = grant(host)
    const [a, b] = p.confirm(...args).targets
    const original = host[name]
    let checked = false
    host[name] = function (...params) {
      assert.throws(() => p.cancel(b.targetId, 0), /CONTROLLER_UNAVAILABLE/)
      checked = true
      return Reflect.apply(original, this, params)
    }
    p.withdraw(...args, a)
    assert.equal(checked, true)
    assert.equal(p.target(a.targetId).stopped, true)
    assert.equal((await p.run(b.targetId, 0)).target.verified, true)
    assert.equal(adapter.hits().length, 1)
  })
}

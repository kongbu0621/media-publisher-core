import { test } from 'node:test'
import assert from 'node:assert/strict'
import { grant, rig } from './support.mjs'

test('an exclusive owner must account for every registered and withdrawn request', t => {
  const { p, host, register, adapter } = rig(t)
  p.assertRequestIndex([])
  const args = grant(host, undefined, 'withdrawn')
  p.withdraw(...args, args[1].targets[0])
  register()
  assert.equal(p.get('withdrawn').status, 'WITHDRAWN')
  for (const ids of [[], ['demo'], ['withdrawn'], ['demo','demo'], ['demo','other'], ['withdrawn','demo','extra']])
    assert.throws(() => p.assertRequestIndex(ids), /REQUEST_INDEX_MISMATCH/)
  assert.equal(p.assertRequestIndex(['demo','withdrawn']), undefined)
  p.assertRequestIndex(['withdrawn','demo'])
  assert.deepEqual(adapter.hits(), [])
})

test('request index validation requires READ, returns no inventory and guards reentry', t => {
  const { p, host, register } = rig(t)
  register()
  host.access = (request, purpose) => {
    assert.equal(request, 'demo')
    assert.equal(purpose, 'READ')
    assert.throws(() => p.get(request), /CONTROLLER_UNAVAILABLE/)
    return false
  }
  assert.throws(() => p.assertRequestIndex(['demo']), /ACCESS_DENIED/)
  host.access = () => true
  p.assertRequestIndex(['demo'])
})

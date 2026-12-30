import { test } from 'node:test'
import assert from 'node:assert/strict'
import { rig } from './support.mjs'

for (const hook of ['offline','result','lost']) {
  test('pre-accept stop from ' + hook + ' prevents local receipt and never retries the permit', async t => {
    let cuts = 0
    const { p, adapter, register } = rig(t, { platform: { [hook]() {
      cuts++
      p.cancel(targetId, p.target(targetId).version)
      return hook === 'result' ? {} : false
    } } })
    const [{targetId}] = register()
    await assert.rejects(p.run(targetId, 0))
    assert.equal(cuts, 1)
    assert.equal(adapter.hits().length, 0)
    const state = p.target(targetId)
    assert.equal(state.state, 'UNKNOWN')
    await assert.rejects(p.run(targetId, state.version))
    assert.equal(adapter.hits().length, 0)
  })
}

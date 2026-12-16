import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Publisher } from '../dist/engine.js'
import { SimulatedHost } from '../dist/simulation.js'
import { grant, rig } from './support.mjs'

for (const fault of ['regression', 'missing', 'duplicate']) {
  test('T38 T39 T42 expired approval stays unusable after damaged clock ' + fault, async t => {
    let now = 100
    const options = { clock: () => now, current: nonce => ({ nonce, active: true, epoch: 'online' }) }
    const { dir, adapter, host, p, db, opts } = rig(t, { host: options })
    const args = grant(host)
    const [first, second] = p.confirm(...args).targets
    now = 1000
    await assert.rejects(p.run(first.targetId, 0), /EXPIRED_APPROVAL/)
    assert.equal(db('SELECT last FROM clock', 'host')[0].last, 1000)
    await p.close()

    if (fault === 'duplicate') db('DROP INDEX one_clock; INSERT INTO clock VALUES(100)', 'host')
    else db(fault === 'missing' ? 'DELETE FROM clock' : 'UPDATE clock SET last=100', 'host')
    now = 999
    const restored = new SimulatedHost(dir, adapter, options)
    const next = new Publisher({ ...opts, host: restored })
    t.after(async () => { await next.close(); restored.close() })
    next.recover()
    // Withdrawing still works and must not adopt the damaged clock.
    next.withdraw(...args, first)
    assert.equal(next.target(first.targetId).stopped, true)
    await assert.rejects(next.run(second.targetId, 0), /CLOCK_MISMATCH/)
    assert.equal(adapter.hits().length, 0)
    assert.equal(next.target(second.targetId).version, 0)
    // Restore the last committed value from the test fixture.
    if (fault === 'duplicate') db('DELETE FROM clock WHERE last=100; CREATE UNIQUE INDEX one_clock ON clock((1))', 'host')
    else db(fault === 'missing' ? 'INSERT INTO clock VALUES(1000)' : 'UPDATE clock SET last=1000', 'host')
    next.recover()
    await assert.rejects(next.run(second.targetId, 0), /CLOCK_ROLLBACK/)
    assert.equal(adapter.hits().length, 0)
  })
}

test('T38 T46 a live supervisor response supplies one epoch per challenge', async t => {
  let changed = false
  const { p, register, adapter } = rig(t, { host: { current(nonce) {
    let read = false
    return { nonce, active: true, get epoch() {
      const value = changed && !read ? 'new' : 'original'
      read = true
      return value
    } }
  } } })
  const [target] = register()
  changed = true
  await assert.rejects(p.run(target.targetId, 0), /HOST_CHANGED/)
  assert.equal(adapter.hits().length, 0)
  changed = false
  assert.equal((await p.run(target.targetId, 0)).target.verified, true)
})

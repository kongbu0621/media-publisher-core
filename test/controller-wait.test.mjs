import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { Publisher } from '../dist/engine.js'
import { SimulatedHost, SimulatedPlatform } from '../dist/simulation.js'
import { media } from '../examples/local.mjs'
import { directory, grant } from './support.mjs'

// Every port below is synchronous or settles through a controlled gate.
// A stall must fail the assertion, including in an isolated mutant run.
async function complete(tasks) {
  const result = await Promise.race([Promise.all(tasks), nextTurn()])
  assert.ok(result, 'direct controller wait cycle did not drain')
  return result
}

function instance(t, accepted, dispose) {
  const path = directory(t)
  const adapter = new SimulatedPlatform(path, { initialize: true, accepted })
  const host = new SimulatedHost(path, adapter, { clock: () => 100, initialize: true })
  const released = []
  const opts = { directory: path, adapter, host, media: {
    async open(file) {
      const reader = await media.open(file)
      return { ...reader, close() {
        reader.close()
        released.push(file.slot)
        if (file.slot === 1) return dispose?.()
      } }
    }
  } }
  const p = new Publisher({ ...opts, initialize: true })
  t.after(() => { host.close(); adapter.close() })
  p.recover()
  const { targets } = p.confirm(...grant(host))
  return { p, released, run: i => p.run(targets[i].targetId, 0), async verify(count = 1) {
    assert.equal(adapter.hits().length, count)
    assert.deepEqual(released.toSorted(), [...Array(count).fill(1), ...Array(count).fill(2)])
    const next = new Publisher(opts)
    try {
      next.recover()
      assert.equal(next.get('demo').verified, count)
    } finally { await next.close() }
  } }
}

for (const count of [2, 3]) {
  test('T09 T22 T27 direct controller ring of ' + count + ' breaks only the last edge', async t => {
    const closing = [], entered = [], gates = []
    const all = Array.from({ length: count }, (_, i) => {
      entered.push(Promise.withResolvers())
      gates.push(Promise.withResolvers())
      return instance(t, () => { entered[i].resolve(); return gates[i].promise },
        () => closing[(i + 1) % count])
    })
    const tasks = all.map(q => q.run(0))
    await Promise.all(entered.map(g => g.promise))
    for (const q of all) closing.push(q.p.close())
    // Install edges one by one. Each acyclic prefix must keep its lock.
    for (let i = 0; i < count - 1; i++) {
      gates[i].resolve()
      await nextTurn()
      assert.deepEqual(all[i].released, [1])
    }
    gates.at(-1).resolve()
    const results = await complete(tasks)
    await complete(closing)
    for (const [i, result] of results.entries()) {
      assert.equal(result.target.verified, true)
      assert.deepEqual(result.cleanup.map(e => [e.resource, e.error.message]),
        i === count - 1 ? [['file-1', 'REENTRANT_CLOSE']] : [])
      await all[i].verify()
    }
  })
}

test('T09 T22 T27 sibling borrowers wait for another controller until its cyclic disposal completes', async t => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  const waiting = Promise.withResolvers()
  let closing, count = 0
  const other = instance(t, () => { entered.resolve(); return release.promise }, () => closing)
  const first = other.run(0)
  await entered.promise
  const owner = instance(t, () => {
    if (++count === 2) waiting.resolve()
    return other.p.close()
  })
  const siblings = [owner.run(0), owner.run(1)]
  await waiting.promise
  closing = owner.p.close()
  await nextTurn()
  assert.deepEqual(owner.released, [])
  release.resolve()
  const [out, a, b] = await complete([first, ...siblings, closing, other.p.close()])
  assert.deepEqual(out.cleanup.map(x => x.error.message), ['REENTRANT_CLOSE'])
  assert.deepEqual([a.cleanup, b.cleanup], [[], []])
  await other.verify()
  await owner.verify(2)
})

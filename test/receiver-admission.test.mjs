import { test } from 'node:test'
import assert from 'node:assert/strict'
import { AsyncLocalStorage } from 'node:async_hooks'
import { ResourceScope } from '@kongbu0621/async-resource-scope'
import { Publisher } from '../dist/engine.js'
import { input } from '../examples/local.mjs'
import { grant, rig } from './support.mjs'

// Put the receiver at the last inline frame in ResourceScope v0.1.
// Stop is durable before the interrupt handler can run. No timer or
// promise continuation intervenes before the attempted local write.
function nested(t, depth, work) {
  const outer = new ResourceScope()
  t.after(async () => assert.deepEqual(await outer.close(), []))
  const result = Promise.withResolvers()
  function enter(n) {
    if (n) return outer.task('outer', () => enter(n - 1))
    try { result.resolve(work()) } catch (error) { result.reject(error) }
  }
  enter(depth)
  return result.promise
}

for (const point of ['perform', 'offline', 'result', 'lost', 'handoff', 'lookup']) {
  test('T09 T22 T42 deferred interrupt bars local acceptance at ' + point, async t => {
    const calls = []
    const lookup = point === 'lookup'
    const manual = point === 'handoff'
    let armed = !lookup
    const platform = { accepted() { calls.push('accepted') } }
    for (const hook of ['offline', 'result', 'lost']) {
      platform[hook] = () => {
        if (armed) {
          calls.push(hook)
          if (point === hook || lookup) stop()
        }
        return hook === 'result' ? {} : lookup && hook === 'lost'
      }
    }
    const { p, adapter, host, opts } = rig(t, { platform })
    const data = input()
    if (manual) data.targets[0].mode = 'MANUAL'
    const args = grant(host, data)
    const [a] = p.confirm(...args).targets
    const id = a.targetId
    const close = AsyncLocalStorage.bind(() => p.close())
    function stop() {
      calls.push('stop')
      if (point === 'perform') close()
      else if (manual) p.withdraw(...args, a)
      else p.cancel(id, p.target(id).version)
    }
    let task
    if (lookup) {
      await assert.rejects(p.run(id, 0), /RESPONSE_LOST/)
      calls.length = 0
      armed = true
      // The lookup's own borrower adds one more inline frame.
      task = nested(t, 63, () => p.reconcile(id))
    } else {
      const method = manual ? 'handoff' : 'perform'
      const receive = adapter[method].bind(adapter)
      adapter[method] = (...params) => nested(t, 64, () => {
        if (point === method) stop()
        return receive(...params)
      })
      task = manual ? p.beginHandoff(id, 0) : p.run(id, 0)
    }
    const [outcome] = await Promise.allSettled([task])
    await p.close()
    const next = new Publisher(opts)
    try {
      next.recover()
      const state = next.target(id)
      assert.equal(adapter.hits().length, Number(lookup))
      assert.equal(state.state, manual ? 'HANDOFF' : 'UNKNOWN')
      assert.equal(state.stopped, point !== 'perform')
      assert.equal(state.observations.length, 0)
      assert.equal(calls.at(-1), 'stop')
      assert.equal(outcome.reason?.name, 'AbortError')
      if (lookup) {
        armed = false
        assert.equal((await next.reconcile(id)).target.verified, true)
        assert.equal(adapter.hits().length, 1)
      }
    } finally { await next.close() }
  })
}

test('T09 T42 local acceptance honors an independent caller’s abort reason', async t => {
  const { p, register, adapter } = rig(t)
  const [a] = register()
  await p.run(a.targetId, 0)
  const [d] = adapter.hits()
  const reason = Error('caller stopped')
  const aborted = AbortSignal.abort(reason)
  for (const method of ['perform', 'handoff', 'lookup']) {
    await assert.rejects(method === 'lookup' ? adapter.lookup(d, aborted) : adapter[method](d, [], aborted),
      error => error === reason)
  }
  assert.equal(adapter.hits().length, 1)
})

test('T09 T18 T27 controller shutdown bars sibling acceptance before the first abort listener', async t => {
  const { p, register, adapter, opts } = rig(t)
  const [a, b] = register()
  const receive = adapter.perform.bind(adapter)
  const listening = Promise.withResolvers()
  const waiting = Promise.withResolvers()
  const ready = Promise.withResolvers()
  const delivery = Promise.withResolvers()
  const interrupted = []
  let forward
  adapter.perform = (d, bytes, signal) => {
    if (d.targetId === a.targetId) {
      signal.addEventListener('abort', () => {
        interrupted.push('a')
        delivery.resolve(forward())
        waiting.resolve()
      }, { once: true })
      listening.resolve()
      return waiting.promise
    }
    // The second adapter has borrowed the bytes, but its receiver has
    // not accepted them. The first interrupt flushes the shared buffer.
    forward = () => receive(d, bytes, signal)
    signal.addEventListener('abort', () => interrupted.push('b'), { once: true })
    ready.resolve()
    return delivery.promise
  }
  const first = p.run(a.targetId, 0)
  await listening.promise
  const second = p.run(b.targetId, 0)
  await ready.promise
  const [x, y, closed] = await Promise.allSettled([first, second, p.close()])
  assert.equal(closed.status, 'fulfilled')
  assert.deepEqual(interrupted, ['a', 'b'])
  assert.equal(adapter.hits().length, 0)
  assert.equal(x.value.target.state, 'UNKNOWN')
  assert.equal(y.reason?.name, 'AbortError')
  const next = new Publisher(opts)
  try {
    next.recover()
    assert.equal(next.target(b.targetId).state, 'UNKNOWN')
    assert.equal(next.target(b.targetId).next, 'VERIFY_ONLY')
  } finally { await next.close() }
})

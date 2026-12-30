import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ResourceScope } from '@kongbu0621/async-resource-scope'
import { AsyncLocalStorage } from 'node:async_hooks'
import { setImmediate as turn } from 'node:timers/promises'
import { input, media } from '../examples/local.mjs'
import { Publisher } from '../dist/engine.js'
import { grant, rig } from './support.mjs'

// A lazy port may synchronously notify its owner during method resolution.
// If a new reader then subscribes to an already-fired abort it could stall
// shutdown. Release that simulated stall before checking the counterexample.
for (const method of ['open', 'read']) for (const stop of ['cancel', 'withdraw', 'close', 'recover']) {
  test('T09 T22 T42 stop while resolving ' + method + ' cannot start a new borrow ' + stop, async t => {
    const rescue = Promise.withResolvers()
    const calls = []
    let stopped = false
    const notify = AsyncLocalStorage.bind(() => {
      if (stop === 'cancel') p.cancel(a.targetId, 0)
      else if (stop === 'withdraw') p.withdraw(...args, a)
      else if (stop === 'recover') p.recover()
      else p.close()
      stopped = true
    })
    const source = {
      get open() {
        if (method === 'open') notify()
        return async function (file, signal) {
          calls.push('open')
          assert.equal(this, source)
          if (signal.aborted) await rescue.promise
          const fileReader = await media.open(file)
          return {
            get read() {
              if (method === 'read') notify()
              return async () => {
                calls.push('read')
                if (signal.aborted) await rescue.promise
                return fileReader.read()
              }
            },
            close() { calls.push('release'); return fileReader.close() }
          }
        }
      }
    }
    const { p, host, opts, adapter } = rig(t, { engine: { media: source } })
    const data = input()
    if (stop === 'withdraw') data.targets[0].mode = 'MANUAL'
    const args = grant(host, data)
    const [a] = p.confirm(...args).targets
    const task = stop === 'withdraw' ? p.beginHandoff(a.targetId, 0) : p.run(a.targetId, 0)
    const done = Promise.allSettled([task])
    const stalled = (await Promise.race([turn(), done])) === undefined
    rescue.resolve()
    const [result] = await done
    await p.close()
    assert.equal(stopped, true)
    assert.equal(stalled, false)
    assert.equal(result.status, 'rejected')
    assert.equal(result.reason.name, 'AbortError')
    assert.deepEqual(calls, method === 'open' ? [] : ['open', 'release'])
    assert.equal(adapter.hits().length, 0)
    const next = new Publisher(opts)
    try {
      next.recover()
      assert.equal(next.target(a.targetId).stopped, stop === 'cancel' || stop === 'withdraw')
    } finally { await next.close() }
  })
}

for (const method of ['open', 'read']) {
  test('T09 T22 T42 recovery interrupts a pending media ' + method + ' before claim', async t => {
    const started = Promise.withResolvers()
    let blocked = true, released = 0
    const source = {
      async open(file, signal) {
        if (!blocked) return media.open(file)
        const wait = () => new Promise((resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true })
          started.resolve(signal)
        })
        if (method === 'open') return wait()
        return { read: wait, close() { released++ } }
      }
    }
    const { p, host, adapter, register } = rig(t, { engine: { media: source } })
    const data = input()
    const manual = method === 'read'
    if (manual) data.targets[0].mode = 'MANUAL'
    const [a] = register(data)
    const start = () => manual ? p.beginHandoff(a.targetId, 0) : p.run(a.targetId, 0)
    const done = Promise.allSettled([start()])
    const signal = await started.promise
    if (manual) {
      const sync = host.synchronize
      host.synchronize = () => { throw Error('source unavailable') }
      try { assert.throws(() => p.recover(), /source unavailable/) }
      finally { host.synchronize = sync }
    } else p.recover()
    assert.equal(signal.aborted, true)
    const [result] = await done
    assert.equal(result.status, 'rejected')
    assert.equal(result.reason, signal.reason)
    assert.equal(released, Number(method === 'read'))
    assert.deepEqual(p.target(a.targetId), a)
    assert.equal(adapter.hits().length, 0)
    blocked = false
    if (manual) {
      await assert.rejects(start(), /RECOVERY_REQUIRED/)
      p.recover()
    }
    assert.equal((await start()).target.state, manual ? 'HANDOFF' : 'PUBLISHED')
    assert.equal(adapter.hits().length, 1)
  })
}

test('T09 T22 lazy media methods are captured once and called on their original owners', async t => {
  const events = []
  const source = {
    get open() {
      events.push('open')
      return async function (file, signal) {
        assert.equal(this, source)
        assert.equal(signal.aborted, false)
        const raw = await media.open(file)
        const reader = {
          get read() {
            events.push('read')
            return function () {
              assert.equal(this, reader)
              return raw.read()
            }
          },
          close() { events.push('release'); return raw.close() }
        }
        return reader
      }
    }
  }
  const { p, register, adapter } = rig(t, { engine: { media: source } })
  const [a] = register()
  const outcome = await p.run(a.targetId, 0)
  assert.equal(outcome.target.verified, true)
  assert.equal(adapter.hits().length, 1)
  assert.deepEqual(events, ['open', 'read', 'open', 'read', 'release', 'release'])
})

test('T09 T42 a committed stop bars opening even when a deep scheduler defers the interrupt', async t => {
  // Exercise the stack-safe scheduling boundary in ResourceScope v0.1.
  // Both task and acquire add a frame before the interrupt disposer runs.
  const outer = new ResourceScope()
  let opened = 0
  const source = {
    get open() {
      p.cancel(a.targetId, 0)
      return file => { opened++; return media.open(file) }
    }
  }
  const { p, register, adapter } = rig(t, { engine: { media: source } })
  const [a] = register()
  const result = Promise.withResolvers()
  function nest(depth) {
    if (depth) return outer.task('outer' + depth, () => nest(depth - 1))
    result.resolve(p.run(a.targetId, 0))
  }
  const settled = Promise.allSettled([result.promise])
  nest(62)
  assert.deepEqual(await outer.close(), [])
  const [task] = await settled
  assert.equal(opened, 0)
  assert.equal(task.status, 'rejected')
  assert.equal(task.reason.name, 'AbortError')
  assert.equal(p.target(a.targetId).stopped, true)
  assert.equal(adapter.hits().length, 0)
})

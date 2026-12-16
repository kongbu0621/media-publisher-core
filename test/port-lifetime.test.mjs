import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHook } from 'node:async_hooks'
import { input, media } from '../examples/local.mjs'
import { rig } from './support.mjs'

// A native promise that reports an early, fabricated value to ordinary
// .then() consumers. The underlying promise stays pending until explicitly
// released. Keep the promise out of any async wrapper in the test port.
function delayed(fake) {
  const entered = Promise.withResolvers()
  class Early extends Promise {
    then(ok) { return Promise.resolve(ok(fake)) }
  }
  const gate = Early.withResolvers()
  return {
    start() { entered.resolve(); return gate.promise },
    async pending() {
      await entered.promise
      // Flush the current microtask queue without a duration assumption.
      await new Promise(resolve => process.nextTick(resolve))
    },
    finish: gate.resolve
  }
}

for (const port of ['read', 'checkpoint', 'perform', 'handoff', 'lookup', 'accepted']) {
  test('T09 T22 T27 native settlement keeps the borrower active in ' + port, async t => {
    const gate = delayed(port === 'read' ? new Uint8Array(1) : undefined)
    let carry
    const releases = []
    const { p, adapter, register } = rig(t, {
      platform: {
        lost: () => port === 'lookup',
        accepted: () => port === 'accepted' ? gate.start() : undefined
      },
      engine: {
        checkpoint(stage) { if (stage === 'PERMITTED' && port === 'checkpoint') return gate.start() },
        media: {
          async open(file) {
            const reader = await media.open(file)
            const wait = file.slot === 1 && port === 'read'
            if (wait) carry = () => reader.read()
            return {
              read: () => wait ? gate.start() : reader.read(),
              close() { releases.push(file.slot); return reader.close() }
            }
          }
        }
      }
    })
    const data = input()
    if (port === 'handoff') data.targets[0].mode = 'MANUAL'
    const [a] = register(data)
    const id = a.targetId
    if (port === 'lookup') {
      await assert.rejects(p.run(id, 0), /RESPONSE_LOST/)
      assert.deepEqual(releases.splice(0), [1, 2])
    }
    if (['perform', 'handoff', 'lookup'].includes(port)) {
      const original = adapter[port].bind(adapter)
      adapter[port] = (...args) => {
        carry = () => original(...args)
        return gate.start()
      }
    }
    const run = port === 'lookup' ? p.reconcile(id) :
      port === 'handoff' ? p.beginHandoff(id, 0) : p.run(id, 0)
    let borrowed = true
    const result = run.then(value => ({ value }), error => ({ error })).finally(() => { borrowed = false })
    await gate.pending()
    const held = releases.slice()
    const hitCount = adapter.hits().length
    const active = borrowed
    gate.finish(active ? carry?.() : undefined)
    const { value, error } = await result
    assert.deepEqual(held, [])
    assert.equal(active, true)
    assert.equal(hitCount, port === 'lookup' || port === 'accepted' ? 1 : 0)
    assert.ifError(error)
    assert.equal(value.target.state, port === 'handoff' ? 'HANDOFF' : 'PUBLISHED')
    assert.equal(adapter.hits().length, 1)
    assert.deepEqual(releases, port === 'lookup' ? [] : [1, 2])
  })
}

// As in ResourceScope, promise allocation can run synchronous instrumentation.
// Never throw an assertion inside an async hook.
function duringPromise(run, trigger, ready = () => true) {
  let fired = false, value, error
  const hook = createHook({
    init(_id, type) {
      if (fired || type !== 'PROMISE' || !ready()) return
      fired = true
      hook.disable()
      try { value = trigger() } catch (e) { error = e }
    }
  })
  hook.enable()
  try { return { outer: run(), fired, value, error } }
  finally { hook.disable() }
}

test('T09 T27 T43 close publishes a single controller promise before initializing drain', async t => {
  const { p } = rig(t)
  const { outer, value, error } = duringPromise(() => p.close(), () => p.close())
  const settled = await Promise.allSettled([outer, value])
  assert.ifError(error)
  assert.equal(outer, value ?? p.close())
  assert.deepEqual(settled.map(s => s.status), ['fulfilled', 'fulfilled'])
})

test('T09 T22 T43 closing during borrower allocation cannot admit an untracked reader', async t => {
  let admitted = false, ended = false
  const order = []
  const { p, host, adapter, register } = rig(t, {
    engine: {
      media: {
        async open(file) {
          order.push('open')
          const reader = await media.open(file)
          return { ...reader, close() { order.push('release'); return reader.close() } }
        }
      }
    }
  })
  const [a] = register()
  const access = host.access.bind(host)
  host.access = (...args) => {
    const allowed = access(...args)
    admitted = true
    return allowed
  }
  const { outer, fired, value, error } = duringPromise(() => p.run(a.targetId, 0),
    () => p.close().then(() => { order.push('closed'); ended = true }), () => admitted)
  const [run, close] = await Promise.allSettled([outer, value])
  assert.equal(fired, true)
  if (error) {
    assert.match(error.message, /CONTROLLER_UNAVAILABLE|REENTRANT_CLOSE/)
    assert.equal(run.status, 'fulfilled')
    assert.equal(adapter.hits().length, 1)
  } else {
    assert.equal(close.status, 'fulfilled')
    assert.equal(ended, true)
    assert.equal(order.at(-1), 'closed')
    assert.equal(order.filter(x => x === 'open').length, order.filter(x => x === 'release').length)
    assert.equal(run.status, 'rejected')
    assert.equal(adapter.hits().length, 0)
  }
})

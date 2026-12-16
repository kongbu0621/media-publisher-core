import { test } from 'node:test'
import assert from 'node:assert/strict'
import { AsyncLocalStorage, createHook } from 'node:async_hooks'
import { input, media } from '../examples/local.mjs'
import { grant, rig } from './support.mjs'
import { Publisher } from '../dist/engine.js'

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

for (const stop of ['cancel', 'withdraw']) {
  test('T09 T22 T42 stop at borrower admission cannot miss the interrupt ' + stop, async t => {
    const emergency = Promise.withResolvers()
    let admitted = false, opens = 0
    const { p, host, adapter } = rig(t, { engine: { media: {
      async open(file, signal) {
        opens++
        if (!signal.aborted) {
          signal.addEventListener('abort', emergency.resolve, { once: true })
          await emergency.promise
        }
        return media.open(file)
      }
    } } })
    const data = input()
    if (stop === 'withdraw') data.targets[0].mode = 'MANUAL'
    const args = grant(host, data)
    const [a] = p.confirm(...args).targets
    const access = host.access.bind(host)
    host.access = (...args) => {
      const allowed = access(...args)
      admitted = true
      return allowed
    }
    const { outer, fired, error } = duringPromise(
      () => stop === 'cancel' ? p.run(a.targetId, 0) : p.beginHandoff(a.targetId, 0),
      () => stop === 'cancel' ? p.cancel(a.targetId, 0) : p.withdraw(...args, a),
      () => admitted)
    const outcome = Promise.allSettled([outer])
    // If admission was stale, release an otherwise stranded reader so the
    // test reports the erroneous open instead of waiting on its own teardown.
    await new Promise(resolve => process.nextTick(resolve))
    emergency.resolve()
    const [result] = await outcome
    assert.equal(fired, true)
    assert.ifError(error)
    assert.equal(result.status, 'rejected')
    assert.equal(opens, 0)
    assert.equal(p.target(a.targetId).stopped, true)
    assert.equal(adapter.hits().length, 0)
  })
}

for (const kind of ['subclass', 'hidden then', 'shadowed catch', 'one-shot getter']) {
  test('T38 T55 T58 recovery observes actual synchronous port violation ' + kind, async t => {
    const { p, host, register, adapter } = rig(t)
    const [a] = register()
    class Early extends Promise {
      then(ok) { return Promise.resolve(ok('fabricated')) }
    }
    const gate = (kind === 'subclass' ? Early : Promise).withResolvers()
    const failure = Error('unfinished synchronization')
    let reads = 0, refused
    if (kind === 'hidden then') gate.promise.then = undefined
    if (kind === 'shadowed catch') gate.promise.catch = () => Promise.resolve()
    const reply = kind !== 'one-shot getter' ? gate.promise : {
      get then() {
        if (++reads !== 1) return undefined
        return function (ok, fail) {
          assert.equal(this, reply)
          gate.promise.then(ok, fail)
        }
      }
    }
    const synchronize = host.synchronize.bind(host)
    host.synchronize = () => { synchronize(); return reply }
    assert.throws(() => p.recover(), e => { refused = e; return e.message === 'ASYNC_PORT' })
    if (kind === 'subclass') gate.resolve('actual')
    else gate.reject(failure)
    // Leave rejection handling to the engine for a full event-loop turn.
    await new Promise(resolve => setImmediate(resolve))
    if (kind === 'subclass') assert.equal(await refused.cause, 'actual')
    else await assert.rejects(async () => { await refused.cause }, e => e === failure)
    if (kind === 'one-shot getter') assert.equal(reads, 1)
    await assert.rejects(p.run(a.targetId, 0), /RECOVERY_REQUIRED/)
    assert.equal(adapter.hits().length, 0)
  })
}

test('T09 T22 T27 a disposer returning an existing controller close cannot block later readers', async t => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  const releases = []
  let closing
  const { p, register, adapter, opts } = rig(t, {
    platform: { accepted() { entered.resolve(); return release.promise } },
    engine: { media: {
      async open(file) {
        const reader = await media.open(file)
        return { ...reader, close() {
          releases.push(file.slot)
          reader.close()
          if (file.slot === 1) return closing
        } }
      }
    } }
  })
  const [a] = register()
  const job = p.run(a.targetId, 0)
  await entered.promise
  closing = p.close()
  release.resolve()
  const [execution] = await Promise.all([job, closing])
  assert.equal(execution.target.verified, true)
  assert.equal(adapter.hits().length, 1)
  assert.deepEqual(releases, [1, 2])
  assert.deepEqual(execution.cleanup.map(x => [x.resource, x.error.message]), [['file-1', 'REENTRANT_CLOSE']])
  await new Publisher(opts).close()
})

for (const port of ['open', 'read', 'checkpoint', 'perform']) {
  test('T09 T22 T27 direct controller close from a different async context in ' + port, async t => {
    const released = []
    const { p, register, adapter, opts } = rig(t, { engine: {
      checkpoint() { if (port === 'checkpoint') return externalClose() },
      media: {
        open(file) {
          if (port === 'open') return externalClose()
          return media.open(file).then(reader => ({
            read: () => port === 'read' ? externalClose() : reader.read(),
            close() { released.push(file.slot); return reader.close() }
          }))
        }
      }
    } })
    const externalClose = AsyncLocalStorage.bind(() => p.close())
    if (port === 'perform') adapter.perform = externalClose
    const [a] = register()
    await assert.rejects(p.run(a.targetId, 0), /REENTRANT_CLOSE/)
    await p.close()
    assert.equal(adapter.hits().length, 0)
    assert.deepEqual(released, port === 'open' ? [] : port === 'read' ? [1] : [1, 2])
    await new Publisher(opts).close()
  })
}

for (const mode of ['DIRECT', 'MANUAL']) {
  test('T09 T22 T27 accepted callback detects the same controller close ' + mode, async t => {
    const { p, register, adapter, opts } = rig(t, { platform: { accepted() { return externalClose() } } })
    const externalClose = AsyncLocalStorage.bind(() => p.close())
    const data = input()
    data.targets[0].mode = mode
    const [a] = register(data)
    const task = mode === 'DIRECT' ? p.run(a.targetId, 0) : p.beginHandoff(a.targetId, 0)
    await assert.rejects(task, /REENTRANT_CLOSE/)
    await p.close()
    assert.equal(adapter.hits().length, 1)
    const next = new Publisher(opts)
    try {
      next.recover()
      assert.equal(next.target(a.targetId).state, mode === 'DIRECT' ? 'PUBLISHED' : 'HANDOFF')
    } finally { await next.close() }
  })
}

test('T09 T22 T27 accepted callback still waits for a different controller close', async t => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers(), waiting = Promise.withResolvers()
  const other = rig(t, { platform: { accepted() { entered.resolve(); return release.promise } } })
  const { p, register } = rig(t, { platform: { accepted() { waiting.resolve(); return other.p.close() } } })
  const [a] = other.register()
  const [b] = register()
  const first = other.p.run(a.targetId, 0)
  await entered.promise
  let complete = false
  const second = p.run(b.targetId, 0).finally(() => { complete = true })
  const results = Promise.allSettled([first, second])
  try {
    await waiting.promise
    await new Promise(resolve => process.nextTick(resolve))
    assert.equal(complete, false)
  } finally { release.resolve() }
  for (const r of await results) {
    assert.equal(r.status, 'fulfilled')
    assert.equal(r.value.target.verified, true)
  }
})

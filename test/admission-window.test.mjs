import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Publisher } from '../dist/engine.js'
import { input } from '../examples/local.mjs'
import { event, follow, grant, rig } from './support.mjs'

// Hold the bytes between the adapter call and the independent receiver.
// No timers: a synchronous callback chooses the precise acceptance point.
function buffer(adapter, name) {
  const original = adapter[name].bind(adapter)
  const ready = Promise.withResolvers()
  const done = Promise.withResolvers()
  adapter[name] = (...args) => {
    adapter[name] = original
    ready.resolve({ signal: args.at(-1), flush: () => done.resolve(original(...args)) })
    return done.promise
  }
  return ready.promise
}

for (const method of ['perform', 'handoff', 'lookup']) {
  for (const trigger of ['withdrawals', 'ack failure', 'lost reply', 'recover']) {
    test('T09 T42 T43 T63 buffered ' + method + ' after ' + trigger, async t => {
      const lookup = method === 'lookup'
      const manual = method === 'handoff'
      const { p, adapter, host, db, opts } = rig(t, { platform: { lost: () => lookup } })
      const data = input()
      if (manual) data.targets[1].mode = 'MANUAL'
      const args = grant(host, data)
      const [a, b] = p.confirm(...args).targets
      const command = JSON.parse(db('SELECT data FROM grants', 'host')[0].data)
      const id = b.targetId
      if (lookup) await assert.rejects(p.run(id, 0), /RESPONSE_LOST/)
      const waiting = buffer(adapter, method)
      const task = lookup ? p.reconcile(id) : manual ? p.beginHandoff(id, 0) : p.run(id, 0)
      const outcome = Promise.allSettled([task])
      const { signal, flush } = await Promise.race([waiting, task.then(() => assert.fail('missing call'))])
      let first, cut = 0
      if (trigger === 'withdrawals' || trigger === 'ack failure') {
        const entered = Promise.withResolvers(), released = Promise.withResolvers()
        adapter.perform = (d, bytes, s) => {
          s.addEventListener('abort', () => {
            cut++
            if (trigger === 'withdrawals') flush()
            released.resolve()
          }, { once: true })
          entered.resolve()
          return released.promise
        }
        first = p.run(a.targetId, 0)
        await Promise.race([entered.promise, first.then(() => assert.fail('missing sibling'))])
        host.withdraw(command, a)
        host.withdraw(command, b)
        const confirm = host.confirmStop
        if (trigger === 'ack failure') {
          host.confirmStop = () => { throw Error('lost ack') }
          assert.throws(() => p.sync(), /lost ack/)
          host.confirmStop = confirm
          flush()
        } else p.sync()
      } else {
        if (trigger === 'recover') p.recover()
        else {
          const withdraw = host.withdraw.bind(host)
          host.withdraw = (...params) => { withdraw(...params); throw Error('lost reply') }
          assert.throws(() => p.withdraw(...args, b), /lost reply/)
          host.withdraw = withdraw
        }
        flush()
      }
      const [result] = await outcome
      if (first) {
        await first
        assert.equal(cut, 1)
      }
      await p.close()
      const next = new Publisher(opts)
      try {
        next.recover()
        const saved = next.target(id)
        assert.equal(adapter.hits().length, Number(lookup), 'no new receiver hit')
        assert.equal(saved.observations.length, 0, 'no requeue from withdrawn lookup')
        assert.equal(saved.stopped, trigger !== 'recover')
        assert.equal(saved.state, manual ? 'HANDOFF' : 'UNKNOWN')
        assert.equal(result.status, 'rejected')
        assert.match(result.reason.message, /aborted|RECOVERY_REQUIRED/i)
        assert.equal(signal.aborted, true)
        assert.equal(host.withdrawals().length, 0)
        assert.equal(next.target(a.targetId).stopped, !!first)
        if (trigger === 'recover' && lookup) assert.equal((await next.reconcile(id)).target.verified, true)
      } finally { await next.close() }
    })
  }
}

for (const method of ['perform', 'handoff']) {
  test('T08 T25 T68 late success for a predecessor bars buffered ' + method, async t => {
    const { p, adapter, register } = rig(t, { platform: { result: d =>
      d.platform === 'alpha' ? { status: 'REJECTED', workId: null, visibility: null } : {} } })
    const [a, b] = register()
    const parent = (await p.run(a.targetId, 0)).target
    p.cancel(a.targetId, parent.version)
    const manual = method === 'handoff'
    const [next] = register(follow(p.target(a.targetId), manual ? 'MANUAL' : 'DIRECT'), 'next')
    const waiting = buffer(adapter, method)
    const task = manual ? p.beginHandoff(next.targetId, 0) : p.run(next.targetId, 0)
    const { flush } = await waiting
    adapter.emit(event(parent))
    p.sync()
    flush()
    const [result] = await Promise.allSettled([task])
    assert.equal(adapter.hits().length, 1)
    assert.equal(result.reason?.message, 'VERSION_CONFLICT')
    for (const id of [a.targetId, next.targetId]) assert.equal(p.target(id).disputed, true)
    assert.equal((await p.run(b.targetId, 0)).target.verified, true)
  })
}

for (const timing of ['during request', 'sync failure', 'unrelated', 'refused', 'recovery failure']) {
  test('T09 T42 T43 buffered independent decisions ' + timing, async t => {
    let offline = 0
    const { p, host, adapter, db } = rig(t, { platform: { offline: () => { offline++; return false } } })
    const args = grant(host)
    const [a, b] = p.confirm(...args).targets
    const waiting = buffer(adapter, 'perform')
    const task = p.run(a.targetId, 0)
    const { flush, signal } = await waiting
    // An early veto must run before simulator callbacks, even when a
    // second host check would independently reject the delivery.
    let interrupted
    if (timing === 'during request') {
      const withdraw = host.withdraw.bind(host)
      host.withdraw = (...args) => { withdraw(...args); flush() }
      p.withdraw(...args, a)
    } else {
      if (timing === 'sync failure') {
        const sync = host.synchronize
        host.synchronize = () => { throw Error('source unavailable') }
        assert.throws(() => p.sync(), /source unavailable/)
        host.synchronize = sync
      } else if (timing === 'recovery failure') {
        db("CREATE TRIGGER omit BEFORE UPDATE ON targets BEGIN SELECT RAISE(IGNORE); END;")
        assert.throws(() => p.recover(), /WRITE_NOT_CONFIRMED/)
        db('DROP TRIGGER omit')
        interrupted = signal.aborted
      } else if (timing === 'refused') {
        assert.throws(() => p.withdraw(args[0], args[1], { ...args[2], approvalId: 'different' }, a), /ID_CONFLICT/)
      } else {
        const command = JSON.parse(db('SELECT data FROM grants', 'host')[0].data)
        host.withdraw(command, b)
        p.sync()
      }
      flush()
    }
    const [result] = await Promise.allSettled([task])
    p.recover()
    if (timing === 'recovery failure') assert.equal(interrupted, true)
    const valid = timing === 'unrelated' || timing === 'refused'
    assert.equal(offline, Number(valid))
    assert.equal(adapter.hits().length, Number(valid))
    assert.equal(result.status, valid ? 'fulfilled' : 'rejected')
    assert.equal(p.target(a.targetId).verified, valid)
    assert.equal(p.target(a.targetId).stopped, timing === 'during request')
    assert.equal(p.target(b.targetId).stopped, timing === 'unrelated')
  })
}

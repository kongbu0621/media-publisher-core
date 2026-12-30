import { test } from 'node:test'
import assert from 'node:assert/strict'
import { open, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Publisher } from '../dist/engine.js'
import { input, media } from '../examples/local.mjs'
import { rig, event, follow, grant } from './support.mjs'

for (const point of ['INTENT', 'PERMITTED', 'HANDOFF']) {
  for (const reason of ['stop', 'revoke', 'expired', 'offline', 'epoch', 'recover', 'identity']) {
    test('T23 T38 T40 T41 T43 T45 T51 ' + point + ' ' + reason, async t => {
      let now = 100, active = true, epoch = 'one', subject
      const { p, register, db, host, adapter } = rig(t, {
        host: { clock: () => now, current: nonce => ({ nonce, epoch, active }) },
        engine: {
          checkpoint(stage, id) {
            if (stage !== point) return
            if (reason === 'stop') {
              assert.throws(() => p.cancel(id, 0), /VERSION_CONFLICT/)
              const stop = p.cancel(id, 1)
              assert.deepEqual(p.cancel(id, 1), stop)
            }
            if (reason === 'revoke') host.revoke('demo', subject)
            if (reason === 'expired') now = 1000
            if (reason === 'offline') active = false
            if (reason === 'epoch') epoch = 'two'
            if (reason === 'recover') p.recover()
            if (reason === 'identity') adapter.checkIdentity = () => 'someone else'
          }
        }
      })
      const d = input()
      const manual = point === 'HANDOFF'
      if (manual) d.targets[0].mode = 'MANUAL'
        ;[subject] = register(d)
      const id = subject.targetId
      const expectedError = {
        stop: /AbortError|NOT_RUNNABLE|INVALID_CLAIM|aborted/, revoke: /REVOKED/,
        expired: /EXPIRED_APPROVAL/, offline: /HOST_UNAVAILABLE/, epoch: /HOST_CHANGED/,
        recover: /RECOVERY_REQUIRED/, identity: /ADAPTER_CHANGED/
      }
      await assert.rejects(manual ? p.beginHandoff(id, 0) : p.run(id, 0), expectedError[reason])
      const x = p.target(id)
      assert.equal(x.state, manual ? 'HANDOFF' : point === 'INTENT' && reason !== 'recover' ? 'NOT_SENT' : 'UNKNOWN')
      assert.equal(x.stopped, reason === 'stop')
      assert.equal(db('SELECT * FROM permits').length, Number(point === 'PERMITTED'))
      assert.equal(db("SELECT * FROM decisions WHERE kind='HANDOFF'").length, Number(manual))
      assert.equal(adapter.hits().length, 0)
      assert.equal(p.get('demo').verified, 0)
    })
  }
}
test('T04 T18 snapshot rejects replacement in either slot and checks evidence at delivery', async t => {
  let replaced = 1, now = 100
  const { p, adapter, register } = rig(t, {
    host: { clock: () => now }, engine: {
      media: {
        async open(f) {
          return f.slot === replaced ? { async read() { return Buffer.alloc(100) }, close() { } } : media.open(f)
        }
      }, checkpoint(stage) { if (stage === 'PERMITTED') now = 110 }
    }
  })
  const data = input()
  data.targets[0].profile.rules.expiresAt = 110
  const [a] = register(data)
  for (replaced of [1, 2]) await assert.rejects(p.run(a.targetId, 0), /MEDIA_CHANGED/)
  replaced = 0
  await assert.rejects(p.run(a.targetId, 0), /EXPIRED_EVIDENCE/)
  assert.equal(adapter.hits().length, 0)
  assert.equal(p.target(a.targetId).state, 'UNKNOWN')
})
test('T09 T22 T27 close while acquiring, delayed handle and repeated close', async t => {
  const started = Promise.withResolvers(), delayed = Promise.withResolvers()
  let closed = 0, reads = 0
  const { p, opts, register, adapter } = rig(t, { engine: { media: { async open() { started.resolve(); return delayed.promise } } } })
  const [a] = register()
  const task = assert.rejects(p.run(a.targetId, 0))
  await started.promise
  const closing = p.close()
  assert.equal(p.close(), closing)
  assert.throws(() => new Publisher(opts), /CONTROLLER_BUSY/)
  delayed.resolve({ read() { reads++ }, close() { closed++ } })
  await Promise.all([task, closing])
  assert.deepEqual([reads, closed, adapter.hits().length], [0, 1, 0])
  await new Publisher(opts).close()
})
test('T09 T18 T22 T27 interrupt before awaiting a borrower, real file closes once', async t => {
  const started = Promise.withResolvers()
  const order = []
  let first = true
  const { p, register, adapter, dir } = rig(t, {
    engine: {
      media: {
        async open(file, signal) {
          if (!first) return media.open(file)
          first = false
          const fd = await open(join(dir, 'movie'), 'r')
          return {
            async read() {
              started.resolve()
              await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
              order.push('interrupted')
              return fd.readFile()
            }, async close() { order.push('close'); await fd.close() }
          }
        }
      }
    }
  })
  await writeFile(join(dir, 'movie'), Buffer.alloc(100, 'a'))
  const [a, b] = register()
  const task = assert.rejects(p.run(a.targetId, 0))
  await started.promise
  const second = p.run(b.targetId, 0)
  p.cancel(a.targetId, 0)
  await task
  assert.equal((await second).target.verified, true)
  assert.deepEqual(order, ['interrupted', 'close'])
  assert.equal(adapter.hits().length, 1)
})
test('T09 T27 cleanup exceptions and reentrant close never mask publication', async t => {
  const released = []
  const { p, register } = rig(t, {
    engine: {
      media: {
        async open(f) {
          const reader = await media.open(f)
          return {
            ...reader, async close() {
              released.push(f.slot)
              if (f.slot === 1) throw Error('dispose')
              await p.close()
            }
          }
        }
      }
    }
  })
  const [a] = register()
  const r = await p.run(a.targetId, 0)
  assert.equal(r.target.verified, true)
  assert.deepEqual(released, [1, 2])
  assert.deepEqual(r.cleanup.map(f => f.error.message), ['dispose', 'REENTRANT_CLOSE'])
  assert.equal(p.target(a.targetId).cleanup.length, 2)
})
test('T09 T17 T38 T44 permit is not success, cancelled lost response and late event', async t => {
  const pause = Promise.withResolvers(), go = Promise.withResolvers()
  let now = 100
  const { p, host, adapter, register } = rig(t, {
    host: { clock: () => now }, platform: {
      lost: () => true, accepted: async () => { pause.resolve(); await go.promise }
    }
  })
  const [a] = register()
  const task = assert.rejects(p.run(a.targetId, 0), /RESPONSE_LOST/)
  await pause.promise
  await assert.rejects(p.run(a.targetId, 1), /ALREADY_ACTIVE/)
  assert.equal(p.cancel(a.targetId, 1).state, 'IN_FLIGHT')
  go.resolve()
  await task
  const x = p.target(a.targetId)
  assert.equal(x.state, 'UNKNOWN')
  assert.throws(() => p.confirm(...grant(host, follow(x, 'MANUAL'), 'new')), /TRANSFER_BLOCKED/)
  now = 1000
  await assert.rejects(p.reconcile(a.targetId), /EXPIRED_APPROVAL/)
  adapter.emit(event(x))
  p.sync()
  assert.equal(p.get('demo').matched, 1)
  assert.equal(p.target(a.targetId).stopped, true)
  assert.equal(adapter.hits().length, 1)
})
test('T38 T46 missing, non-boolean, stale nonce, delayed reply and clock rollback', async t => {
  for (const bad of ['missing', 'nonboolean', 'stale', 'rollback', 'no time']) {
    let delayed
    const { p, register, host, adapter } = rig(t)
    const [a] = register()
    const real = host.decide.bind(host)
    host.decide = (q, apply) => {
      if (q.point !== 'DELIVER') return real(q, apply)
      if (bad === 'missing') { delayed = () => apply({ nonce: q.nonce, allowed: true, now: 100 }); return }
      return real(q, reply => apply({
        ...reply, allowed: bad === 'nonboolean' ? 1 : true,
        nonce: bad === 'stale' ? 'old' : q.nonce, now: bad === 'no time' ? null : bad === 'rollback' ? 99 : 100
      }))
    }
    await assert.rejects(p.run(a.targetId, 0))
    if (delayed) assert.throws(delayed, /INVALID_REPLY/)
    assert.equal(p.target(a.targetId).state, 'UNKNOWN')
    assert.equal(adapter.hits().length, 0)
  }
})
test('T37 T49 T50 stale term cannot dispatch after failed recovery', async t => {
  const { p, register, db, adapter } = rig(t, {
    engine: {
      checkpoint(point, id) {
        if (point !== 'PERMITTED' || id !== a.targetId) return
        db("CREATE TRIGGER omit BEFORE UPDATE ON targets BEGIN SELECT RAISE(IGNORE); END;")
        assert.throws(() => p.recover(), /WRITE_NOT_CONFIRMED/)
        db('DROP TRIGGER omit')
      }
    }
  })
  const [a, b] = register()
  await assert.rejects(p.run(a.targetId, 0), /RECOVERY_REQUIRED/)
  await assert.rejects(p.run(b.targetId, 0), /RECOVERY_REQUIRED/)
  p.recover()
  assert.equal(p.target(a.targetId).state, 'UNKNOWN')
  assert.equal((await p.run(b.targetId, 0)).target.verified, true)
  assert.equal(adapter.hits().length, 1)
})
test('T04 T38 clocks at start, expiry and rollback fence both register and query', async t => {
  let now = 99
  const { p, host, adapter } = rig(t, { host: { clock: () => now } })
  const args = grant(host)
  assert.throws(() => p.confirm(...args), /EXPIRED_APPROVAL/)
  now = 200
  const [a, b] = p.confirm(...args).targets
  now = 199
  await assert.rejects(p.run(a.targetId, 0), /CLOCK_ROLLBACK/)
  now = 1000
  assert.equal(p.confirm(...args).targets[0].version, 0)
  await assert.rejects(p.run(b.targetId, 0), /EXPIRED_APPROVAL/)
  now = 999
  await assert.rejects(p.run(a.targetId, 0), /CLOCK_ROLLBACK/)
  assert.equal(adapter.hits().length, 0)
})
test('T07 no query capability leaves manual verification only', async t => {
  const { p, register, adapter } = rig(t, { platform: { lost: () => true } })
  const data = input()
  data.targets[0].capabilities.adapter.supports.QUERY = 'UNSUPPORTED'
  const [a] = register(data)
  await assert.rejects(p.run(a.targetId, 0), /RESPONSE_LOST/)
  await assert.rejects(p.reconcile(a.targetId), /QUERY_UNAVAILABLE/)
  assert.equal(p.target(a.targetId).next, 'VERIFY_ONLY')
  assert.equal(adapter.hits().length, 1)
})

test('T36 T46 never deliver on asynchronous decision, enforce local access separately', async t => {
  const { p, register, host, adapter } = rig(t)
  const [a] = register()
  const decide = host.decide.bind(host)
  host.decide = (q, apply) => {
    decide(q, apply)
    if (q.point === 'DELIVER') return Promise.reject(Error('late failure'))
  }
  await assert.rejects(p.run(a.targetId, 0), /NO_REPLY/)
  assert.equal(adapter.hits().length, 0)
  const s = p.target(a.targetId)
  assert.equal(s.state, 'UNKNOWN')
  host.access = () => false
  assert.throws(() => p.get('demo'), /ACCESS_DENIED/)
  assert.throws(() => p.cancel(a.targetId, s.version), /ACCESS_DENIED/)
  assert.throws(() => p.reportManual(a.targetId, { source: 'user', work: 'self', time: 100 }), /ACCESS_DENIED/)
})
test('T20 T55 crossed object receipt cannot unlock another slot or subject', async t => {
  const { p, register, host, adapter } = rig(t, { platform: { lost: d => d.platform === 'alpha' } })
  const data = input()
  data.targets[0].mode = 'STAGED'
  data.targets[0].parts = [[50, 50], [50, 50]]
  const [a, b] = register(data)
  await assert.rejects(p.run(a.targetId, 0), /RESPONSE_LOST/)
  const state = p.target(a.targetId)
  const d = adapter.hits()[0]
  const action = { ...d.action, slot: 2 }
  const e = event(state, {
    action, status: 'UPLOADED', workId: null, visibility: null, object: {
      targetId: d.targetId, operationId: d.operationId, platform: d.platform, stableAccountId: d.stableAccountId,
      remoteId: 'swapped', expiresAt: 999, contentDigest: d.contentDigest, action
    }
  })
  adapter.emit(e)
  p.sync()
  assert.equal(host.inbox().length, 1)
  assert.equal(p.target(a.targetId).objects.length, 0)
  assert.equal(p.target(a.targetId).state, 'UNKNOWN')
  assert.equal((await p.run(b.targetId, 0)).target.verified, true)
  assert.equal(host.inbox().length, 1)
  assert.equal(adapter.hits().length, 2)
})

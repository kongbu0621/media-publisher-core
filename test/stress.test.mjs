import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { input } from '../examples/local.mjs'
import { grant, rig } from './support.mjs'

test('T05 T09 T37 T48 pressure: 32 concurrent targets, 2048 callers, no shared lifetime', async t => {
  const ready = Promise.withResolvers(), go = Promise.withResolvers()
  const files = new Map()
  let opened = 0, closed = 0, running = 0
  const { p, adapter, host, db } = rig(t, {
    engine: {
      media: {
        async open(f) {
          opened++
          let released = false
          return {
            async read() { assert.ok(!released); return files.get(f.sha256) }, close() {
              assert.ok(!released)
              released = true
              closed++
            }
          }
        }
      }
    },
    platform: {
      async accepted() {
        if (++running === 32) ready.resolve()
        await go.promise
        running--
      }
    }
  })
  const targets = []
  for (let i = 0; i < 16; i++) {
    const d = input()
    const bytes = Buffer.alloc(100, i)
    const sha = createHash('sha256').update(bytes).digest('hex')
    d.video.sha256 = d.video.report.inputSha256 = sha
    files.set(sha, bytes)
    for (const dest of d.targets) {
      delete dest.cover
      const c = dest.capabilities
      c.stableAccountId = c.account.scope.stableAccountId = 'isolated-' + i
    }
    const args = grant(host, d, 'stress-' + i)
    const batch = p.confirm(...args)
    assert.equal(p.confirm(...args).batchId, batch.batchId)
    targets.push(...batch.targets)
  }
  const calls = Promise.allSettled(targets.flatMap(x => Array.from({ length: 64 }, (_, i) => {
    const call = p.run(x.targetId, x.version)
    if (i === 0) call.catch(error => ready.reject(error))
    return call
  })))
  try {
    await ready.promise
    assert.equal(opened, 32)
    assert.equal(closed, 0)
  } finally { go.resolve() }
  const results = await calls
  const successes = results.filter(r => r.status === 'fulfilled')
  assert.equal(successes.length, 32)
  assert.ok(successes.every(r => r.value.target.verified))
  assert.equal(results.filter(r => r.reason?.message === 'ALREADY_ACTIVE').length, 2016)
  assert.equal(closed, 32)
  assert.equal(adapter.hits().length, 32)
  assert.equal(new Set(adapter.hits().map(d => d.targetId)).size, 32)
  assert.equal(db('SELECT * FROM proofs').length, 32)
  assert.deepEqual(db('PRAGMA foreign_key_check'), [])
  assert.equal(db('PRAGMA integrity_check')[0].integrity_check, 'ok')
})

test('same account waits for pending evidence across different videos', async t => {
  const ready = Promise.withResolvers(), go = Promise.withResolvers()
  const { p, register, adapter } = rig(t, { platform: { async accepted(d) { if (d.targetId === first.targetId) { ready.resolve(); await go.promise } } } })
  const [first] = register()
  const second = input()
  const { asset } = await import('../examples/local.mjs')
  second.video = asset('d')
  const [next] = register(second, 'another')
  const active = p.run(first.targetId, 0)
  try {
    await Promise.race([ready.promise, active])
    const blocked = await Promise.allSettled(Array.from({ length: 64 }, () => p.run(next.targetId, 0)))
    assert.ok(blocked.every(r => r.status === 'rejected'))
    assert.equal(blocked[0].reason.message, 'EVIDENCE_PENDING')
    assert.equal(adapter.hits().length, 1)
    assert.equal(p.target(next.targetId).version, 0)
  } finally { go.resolve() }
  assert.equal((await active).target.verified, true)
  assert.equal((await p.run(next.targetId, 0)).target.verified, true)
  assert.equal(adapter.hits().length, 2)
})

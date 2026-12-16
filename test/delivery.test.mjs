import { test } from 'node:test'
import assert from 'node:assert/strict'
import { input, media } from '../examples/local.mjs'
import { rig, follow, event } from './support.mjs'

for (const manual of [false, true]) for (const stage of ['before', 'permitted', 'received']) {
  test('T25 T34 T41 T45 T53 T68 delivery checks ' + stage + ' ' + (manual ? 'manual' : 'auto'), async t => {
    for (const fault of ['expire', 'clock', 'backwards', 'revoke', 'stop', 'dispute', 'guard', 'epoch']) {
      let current, old, now = 100, epoch = 'one', injected = false
      const inject = point => {
        if (point !== stage || injected || !current) return
        injected = true
        switch (fault) {
          case 'expire': now = 1000; break
          case 'clock': now = undefined; break
          case 'backwards': now = 99; break
          case 'revoke': host.revoke('new', current); break
          case 'stop': p.cancel(current.targetId, p.target(current.targetId).version); break
          case 'dispute': adapter.emit(event(old)); p.sync(); break
          case 'guard': db('DELETE FROM guards WHERE owner=?', 'execution', current.targetId); break
          case 'epoch': epoch = 'two'; break
        }
      }
      const { p, adapter, register, db, host } = rig(t, {
        host: { clock: () => now, current: nonce => ({ nonce, epoch, active: true }) },
        platform: { accepted() { inject('received') } },
        engine: {
          media: {
            async open(file) {
              if (manual) inject('before')
              return media.open(file)
            }
          },
          checkpoint(point) {
            if (!current) throw Error('abandon first intent')
            inject(point === 'INTENT' ? 'before' : 'permitted')
          }
        }
      })
      const [a] = register(input())
      await assert.rejects(p.run(a.targetId, 0), /abandon first intent/)
      old = p.target(a.targetId)
      p.cancel(a.targetId, old.version)
      const [n] = register(follow(p.target(a.targetId), manual ? 'MANUAL' : 'DIRECT'), 'new')
      current = n
      const id = n.targetId
      const run = manual ? p.beginHandoff(id, 0) : p.run(id, 0)
      if (stage === 'received') await assert.doesNotReject(run, fault)
      else await assert.rejects(run, e => e.code !== 'ERR_ASSERTION', fault)
      assert.ok(injected, fault)
      const rows = db(manual ? "SELECT id FROM decisions WHERE kind='HANDOFF'" : "SELECT op FROM permits")
      assert.equal(rows.length, Number(stage !== 'before'), fault)
      assert.equal(adapter.hits().length, Number(stage === 'received'), fault)
      p.recover()
      const s = p.target(id)
      if (fault === 'dispute') {
        assert.equal(s.disputed, true)
        assert.equal(p.target(a.targetId).observations.length, 1)
      }
      if (stage === 'permitted') assert.equal(s.state, manual ? 'HANDOFF' : 'UNKNOWN', fault)
      if (stage === 'received' && !manual && fault !== 'dispute') assert.equal(s.verified, true, fault)
      if (stage !== 'before') {
        await assert.rejects(manual ? p.beginHandoff(id, s.version) : p.run(id, s.version), /NOT_RUNNABLE/)
        assert.equal(adapter.hits().length, Number(stage === 'received'), fault)
      }
    }
  })
}

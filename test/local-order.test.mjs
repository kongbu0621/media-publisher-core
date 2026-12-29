import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Publisher } from '../dist/engine.js'
import { digest } from '@kongbu0621/media-platform-specs'
import { event, follow, rig } from './support.mjs'

// The first owner can prove no permit existed. A poll without a work
// does not disprove that local fact. Once a platform denial arrives,
// it must still be ordered against all polls, including unselected ones.
async function released(t, mode) {
  let fail = true
  const r = rig(t, { engine: { checkpoint(stage) {
    if (fail && stage === 'INTENT') throw Error('before permit')
  } } })
  const [a, sibling] = r.register()
  await assert.rejects(r.p.run(a.targetId, 0), /before permit/)
  fail = false
  const local = r.p.target(a.targetId)
  assert.equal(local.state, 'NOT_SENT')
  assert.equal(local.operations[0].permit, null)
  r.p.cancel(a.targetId, local.version)
  const [middle] = r.register(follow(r.p.target(a.targetId)), 'middle')
  r.p.cancel(middle.targetId, 0)
  const [next] = r.register(follow(r.p.target(middle.targetId), mode), 'next')
  const observe = (status, revision) => event(local, { status, revision, visibility: null, workId: null })
  return { ...r, a, middle, next, sibling, observe }
}

for (const status of ['NOT_SENT', 'REJECTED']) {
  for (const order of ['poll first', 'denial first']) {
    test('T08 T25 T51 T68 local release and conflicting platform evidence ' + status + ' ' + order, async t => {
      for (const [u, n] of [[10, 1], [7, 7], [null, 5], [5, null], [null, null]]) {
        const manual = status === 'REJECTED'
        const { p, a, middle, next, sibling, observe, adapter, opts, host } = await released(t, manual ? 'MANUAL' : 'DIRECT')
        const events = [observe('UNKNOWN', u), observe(status, n)]
        if (order === 'denial first') events.reverse()
        const together = u === 7
        if (!together) {
          adapter.emit(events[0])
          p.sync()
          assert.equal(p.target(next.targetId).disputed, false)
        }
        await p.close()
        const q = new Publisher(opts)
        t.after(() => q.close())
        q.recover()
        adapter.emitBatch(together ? events : events.slice(1))
        q.sync()
        assert.deepEqual(q.target(a.targetId).observations, events)
        assert.deepEqual(host.inbox(), [])
        for (const owner of [a, middle, next]) {
          const view = q.target(owner.targetId)
          assert.equal(view.disputed, true, JSON.stringify({ u, n }))
          // The first operation had no permit and the successors never ran.
          assert.equal(view.next, 'NONE')
          assert.throws(() => q.lookupScope(owner.targetId), /NO_LOOKUP/)
        }
        const version = q.target(next.targetId).version
        await assert.rejects(manual ? q.beginHandoff(next.targetId, version) : q.run(next.targetId, version), /NOT_RUNNABLE/)
        assert.equal((await q.run(sibling.targetId, 0)).target.verified, true)
        assert.deepEqual(adapter.hits().map(hit => hit.targetId), [sibling.targetId])
      }
    })
  }
}

test('T08 T25 T51 a newer platform denial can corroborate local release after a poll', async t => {
  const { p, a, next, observe, adapter } = await released(t, 'DIRECT')
  const poll = observe('UNKNOWN', 4)
  adapter.emit(poll)
  p.sync()
  assert.equal(p.target(a.targetId).operations[0].latest, null)
  assert.equal(p.target(next.targetId).next, 'RUN')
  const denial = observe('NOT_SENT', 5)
  adapter.emit(denial)
  p.sync()
  const old = p.target(a.targetId)
  assert.deepEqual(old.observations, [poll, denial])
  assert.deepEqual(old.operations[0].latest, denial)
  assert.equal((await p.run(next.targetId, 0)).target.verified, true)
  assert.deepEqual(adapter.hits().map(hit => hit.targetId), [next.targetId])
})

// Recreate the pre-fix v2 record without modifying a target, outcome or
// history seal. The poll was kept but never selected before the denial.
test('T25 T51 T68 old conflicting release cannot authorize a grandchild', async t => {
  const { p, a, next, sibling, observe, adapter, opts, db } = await released(t, 'DIRECT')
  const denial = observe('REJECTED', 1)
  adapter.emit(denial)
  p.sync()
  const poll = observe('UNKNOWN', 10)
  const subject = JSON.stringify([a.platform, a.stableAccountId])
  const identity = [poll.eventId, a.targetId, poll.operationId, subject, null]
  const seal = digest(poll)
  db('INSERT INTO observations(rowid,event,id,op,subject,work,body,seal) VALUES(0,?,?,?,?,?,?,?)',
    'execution', ...identity, JSON.stringify(poll), seal)
  db('INSERT INTO observation_bindings VALUES(?,?,?,?,?,?)', 'execution', ...identity, seal)
  await p.close()
  const q = new Publisher(opts)
  t.after(() => q.close())
  q.recover()
  assert.deepEqual(q.target(a.targetId).observations, [poll, denial])
  adapter.emit(observe('REJECTED', 12))
  q.sync()
  assert.equal(q.target(a.targetId).observations.length, 3)
  await assert.rejects(q.run(next.targetId, 0), /TRANSFER_BLOCKED/)
  assert.equal(q.cancel(next.targetId, 0).state, 'CANCELLED')
  assert.equal((await q.run(sibling.targetId, 0)).target.verified, true)
  assert.deepEqual(adapter.hits().map(hit => hit.targetId), [sibling.targetId])
})

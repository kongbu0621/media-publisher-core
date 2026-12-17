import { test } from 'node:test'
import assert from 'node:assert/strict'
import { SimulatedPlatform } from '../dist/simulation.js'
import { directory, sql, rig, event } from './support.mjs'
import { input } from '../examples/local.mjs'

test('T08 T55 T60 a direct response cannot publish the other unresolved operation', async t => {
  let crossed
  const { p, register, adapter, db } = rig(t, {
    platform: { result: () => crossed ?? {}, lost: () => !crossed }
  })
  const [a, b] = register()
  await assert.rejects(p.run(a.targetId, 0), /RESPONSE_LOST/)
  const original = p.target(a.targetId)
  crossed = event(original, { workId: 'other-work' })
  const [result] = await Promise.allSettled([p.run(b.targetId, 0)])
  assert.equal(p.get('demo').verified, 0)
  assert.deepEqual(p.target(a.targetId), original)
  assert.equal(p.target(b.targetId).state, 'UNKNOWN')
  assert.equal(db('SELECT * FROM proofs').length, 0)
  assert.equal(adapter.hits().length, 1)
  assert.equal(result.reason?.message, 'RESULT_MISMATCH')
  const verified = (await p.reconcile(a.targetId)).target
  assert.equal(verified.verified, true)
  assert.notEqual(verified.observations[0].workId, crossed.workId)
})

for (const field of ['targetId', 'operationId', 'stableAccountId', 'action', 'content']) {
  test('T55 T60 receiver rejects crossed result before saving ' + field, async t => {
    const { p, register, adapter } = rig(t, { platform: { result(d) {
      if (field === 'action') return { action: { ...d.action, offset: 1 } }
      if (field !== 'content') return { [field]: 'other' }
      const { targetId, operationId, platform, stableAccountId, action } = d
      return { object: { targetId, operationId, platform, stableAccountId, action,
        contentDigest: '0'.repeat(64), remoteId: 'object', expiresAt: 990 } }
    } } })
    const data = input()
    if (field === 'content') data.targets[0].mode = 'STAGED'
    const [a] = register(data)
    await assert.rejects(p.run(a.targetId, 0), /RESULT_MISMATCH/)
    assert.deepEqual(adapter.hits(), [])
    assert.deepEqual(adapter.pending(), [])
    assert.equal(p.target(a.targetId).state, 'UNKNOWN')
    assert.deepEqual(p.target(a.targetId).objects, [])
  })
}

for (const field of ['subject', 'body', 'duplicate']) {
  test('T55 T60 prior pending result requires its original receiver binding ' + field, async t => {
    const { p, register, adapter, db, host } = rig(t)
    const [a] = register()
    const sync = host.synchronize
    host.synchronize = () => { throw Error('interrupted') }
    await assert.rejects(p.run(a.targetId, 0), /interrupted/)
    host.synchronize = sync
    const [row] = db('SELECT * FROM hits', 'receiver')
    if (field === 'duplicate') {
      db('INSERT INTO hits(op,id,subject,step,event,data) SELECT op,id,subject,step,event,data FROM hits', 'receiver')
    } else if (field === 'subject') db("UPDATE hits SET subject='wrong'", 'receiver')
    else {
      const data = JSON.parse(row.data)
      data.operationId = 'wrong'
      db('UPDATE hits SET data=?', 'receiver', JSON.stringify(data))
    }
    const stamp = adapter.progress()
    assert.throws(() => p.recover(), /UNVERIFIED_SOURCE/)
    assert.equal(adapter.progress(), stamp)
    assert.equal(adapter.pending().length, 1)
    assert.equal(p.target(a.targetId).verified, false)
    db('DELETE FROM hits WHERE seq<>?', 'receiver', row.seq)
    db('UPDATE hits SET subject=?,data=?', 'receiver', row.subject, row.data)
    p.recover()
    assert.equal(p.target(a.targetId).verified, true)
    assert.equal(adapter.pending().length, 0)
    assert.equal(adapter.hits().length, 1)
  })
}

test('T13 T60 the event lookup index upgrades atomically and supports an indexed join', t => {
  const dir = directory(t)
  const receiver = new SimulatedPlatform(dir, { initialize: true })
  const stamp = receiver.progress()
  receiver.close()
  const db = query => sql(dir, query, 'receiver')
  db('DROP INDEX IF EXISTS receiver_event; DROP INDEX receiver_operation; CREATE INDEX receiver_event ON hits(id)')
  assert.throws(() => new SimulatedPlatform(dir), /INVALID_RECEIVER_INDEX receiver_event/)
  assert.deepEqual(db("SELECT name FROM sqlite_schema WHERE name='receiver_operation'"), [])
  db('DROP INDEX receiver_event')
  const next = new SimulatedPlatform(dir)
  try {
    assert.equal(next.progress(), stamp)
    const query = 'SELECT h.data FROM events e LEFT JOIN hits h ON h.event=e.event WHERE e.event=? LIMIT 2'
    const plan = db('EXPLAIN QUERY PLAN ' + query)
    assert.ok(plan.some(r => /SEARCH h USING INDEX receiver_event/.test(r.detail)))
  } finally { next.close() }
})

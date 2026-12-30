import assert from 'node:assert/strict'
import { test } from 'node:test'
import { digest } from '@kongbu0621/media-platform-specs'
import { SimulatedPlatform } from '../dist/simulation.js'
import { directory, sql, rig } from './support.mjs'
import { input } from '../examples/local.mjs'

const lost = { platform: { lost: () => true } }

test('T41 T55 T60 a lookup cannot enqueue the lost result of a different revoked subject', async t => {
  const { p, register, db, adapter, host } = rig(t, lost)
  const [a, b] = register()
  for (const x of [a, b]) await assert.rejects(p.run(x.targetId, 0), /RESPONSE_LOST/)
  host.revoke('demo', b)
  await assert.rejects(p.reconcile(b.targetId), /REVOKED/)
  const [first, second] = db('SELECT event FROM hits ORDER BY seq', 'receiver')
  const point = event => db('UPDATE hits SET event=? WHERE id=?', 'receiver', event, a.targetId)
  point(second.event)
  const before = adapter.progress()
  await assert.rejects(p.reconcile(a.targetId), /LOOKUP_MISMATCH/)
  assert.equal(adapter.progress(), before)
  assert.deepEqual(adapter.pending(), [])
  assert.deepEqual(p.get('demo').targets.map(t => t.state), ['UNKNOWN', 'UNKNOWN'])
  point(first.event)
  assert.equal((await p.reconcile(a.targetId)).target.verified, true)
  await assert.rejects(p.reconcile(b.targetId), /REVOKED/)
  assert.equal(p.target(b.targetId).state, 'UNKNOWN')
  assert.equal(adapter.hits().length, 2)
})

for (const field of ['operationId', 'targetId', 'stableAccountId', 'action', 'seal']) {
  test('T55 T60 invalid receiver ' + field + ' is rejected before changing pending state', async t => {
    const { p, register, db, adapter } = rig(t, lost)
    const [a] = register()
    await assert.rejects(p.run(a.targetId, 0), /RESPONSE_LOST/)
    const [row] = db('SELECT * FROM events', 'receiver')
    const malformed = JSON.parse(row.data)
    if (field === 'action') malformed.action.partId = 1
    else if (field !== 'seal') malformed[field] = 'wrong'
    const update = (data, seal) => db('UPDATE events SET data=?,seal=?', 'receiver', data, seal)
    update(JSON.stringify(malformed), field === 'seal' ? 'invalid' : digest(malformed))
    const before = adapter.progress()
    await assert.rejects(p.reconcile(a.targetId), field === 'seal' ? /DAMAGED_SENDER/ : /LOOKUP_MISMATCH/)
    assert.equal(adapter.progress(), before)
    assert.equal(db('SELECT pending FROM events', 'receiver')[0].pending, 0)
    assert.equal(p.target(a.targetId).state, 'UNKNOWN')
    update(row.data, row.seal)
    assert.equal((await p.reconcile(a.targetId)).target.verified, true)
    assert.equal(adapter.hits().length, 1)
  })
}

test('T21 T55 duplicate receiver invocations cannot be resolved by choosing the first hit', async t => {
  const { p, register, db, adapter } = rig(t, lost)
  const [a] = register()
  await assert.rejects(p.run(a.targetId, 0), /RESPONSE_LOST/)
  db('INSERT INTO hits(op,id,subject,step,event,data) SELECT op,id,subject,step,event,data FROM hits', 'receiver')
  await assert.rejects(p.reconcile(a.targetId), /LOOKUP_MISMATCH/)
  assert.equal(adapter.hits().length, 2)
  assert.equal(p.target(a.targetId).state, 'UNKNOWN')
  assert.equal(db('SELECT pending FROM events', 'receiver')[0].pending, 0)
})

test('T13 T55 receiver lookup index migration is atomic and reads by operation', t => {
  const path = directory(t)
  const query = statement => sql(path, statement, 'receiver')
  const first = new SimulatedPlatform(path, { initialize: true })
  const stamp = first.progress()
  first.close()
  query('DROP INDEX IF EXISTS receiver_operation; DROP INDEX receiver_pending; CREATE INDEX receiver_operation ON hits(id)')
  assert.throws(() => new SimulatedPlatform(path), /INVALID_RECEIVER_INDEX receiver_operation/)
  assert.deepEqual(query("SELECT name FROM sqlite_schema WHERE name='receiver_pending'"), [])
  query('DROP INDEX receiver_operation')
  const upgraded = new SimulatedPlatform(path)
  try {
    assert.equal(upgraded.progress(), stamp)
    const plan = query('EXPLAIN QUERY PLAN SELECT id,subject,step,event FROM hits WHERE op=? LIMIT 2')
    assert.match(plan[0].detail, /SEARCH hits USING INDEX receiver_operation/)
  } finally { upgraded.close() }
})

test('T55 T60 a staged receipt must name the delivered content before lookup enqueues it', async t => {
  const { p, register, db, adapter } = rig(t, lost)
  const plan = input()
  plan.targets[0].mode = 'STAGED'
  const [a] = register(plan)
  await assert.rejects(p.run(a.targetId, 0), /RESPONSE_LOST/)
  const [row] = db('SELECT * FROM events', 'receiver')
  const changed = JSON.parse(row.data)
  changed.object.contentDigest = '0'.repeat(64)
  const replace = (data, seal) => db('UPDATE events SET data=?,seal=?', 'receiver', data, seal)
  replace(JSON.stringify(changed), digest(changed))
  await assert.rejects(p.reconcile(a.targetId), /LOOKUP_MISMATCH/)
  assert.equal(db('SELECT pending FROM events', 'receiver')[0].pending, 0)
  assert.deepEqual(p.target(a.targetId).objects, [])
  replace(row.data, row.seal)
  const uploaded = (await p.reconcile(a.targetId)).target
  assert.equal(uploaded.state, 'UPLOADED')
  assert.deepEqual(uploaded.objects, [JSON.parse(row.data).object])
  assert.equal(adapter.hits().length, 1)
})

test('T17 T55 manual lookup cannot acquire a different target receipt', async t => {
  const { p, register, db, adapter } = rig(t, lost)
  const plan = input()
  plan.targets[0].mode = 'MANUAL'
  const [a, b] = register(plan)
  await p.beginHandoff(a.targetId, 0)
  await assert.rejects(p.run(b.targetId, 0), /RESPONSE_LOST/)
  assert.equal((await p.reconcile(a.targetId)).target.state, 'HANDOFF')
  db('UPDATE hits SET event=(SELECT event FROM events) WHERE id=?', 'receiver', a.targetId)
  await assert.rejects(p.reconcile(a.targetId), /LOOKUP_MISMATCH/)
  assert.equal(p.target(b.targetId).state, 'UNKNOWN')
  assert.equal(adapter.hits().length, 2)
})

test('T08 T21 no receiver hit remains unresolved after query and cannot be resubmitted', async t => {
  let offline = true
  const { p, register, adapter } = rig(t, { platform: { offline: () => offline } })
  const [a] = register()
  await assert.rejects(p.run(a.targetId, 0), /OFFLINE/)
  offline = false
  const before = adapter.progress()
  const state = (await p.reconcile(a.targetId)).target
  assert.equal(state.state, 'UNKNOWN')
  assert.equal(adapter.progress(), before)
  await assert.rejects(p.run(state.targetId, state.version), /NOT_RUNNABLE/)
  assert.equal(adapter.hits().length, 0)
})

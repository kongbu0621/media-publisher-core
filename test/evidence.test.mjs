import assert from 'node:assert/strict'
import { test } from 'node:test'
import { digest } from '@kongbu0621/media-platform-specs'
import { Publisher, inspect } from '../dist/engine.js'
import { asset, input } from '../examples/local.mjs'
import { event, follow, grant, rig } from './support.mjs'

const lost = { lost: d => d.platform === 'alpha' }
const unknown = { status: 'UNKNOWN', visibility: null, workId: null }
const negative = { status: 'NOT_SENT', revision: 3, visibility: null, workId: null }
const withoutIndex = 'DROP TABLE observation_bindings; DROP INDEX observations_by_target;'

async function polls(t, order = 'late') {
  const r = rig(t, { platform: lost })
  const [a, sibling] = r.register()
  const id = a.targetId
  await assert.rejects(r.p.run(id, 0), /RESPONSE_LOST/)
  const target = r.p.target(id)
  const first = event(target, { ...unknown, revision: 1, workId: 'seen' })
  if (order === 'unordered') Object.assign(first, { revision: null, workId: null })
  if (order === 'equal') first.revision = 2
  const second = event(target, { ...unknown, revision: 2 })
  for (const e of order === 'superseded' ? [first, second] : [second, first]) r.adapter.emit(e)
  r.p.sync()
  assert.equal(r.p.target(id).operations[0].latest.eventId, second.eventId)
  assert.equal(r.p.target(id).observations.length, 2)
  return { ...r, id, target, sibling, first }
}

function remove(db, e) {
  const [row] = db('SELECT * FROM observations WHERE event=?', 'execution', e.eventId)
  db('DELETE FROM observations WHERE event=?', 'execution', e.eventId)
  return () => db('INSERT INTO observations VALUES(?,?,?,?,?,?,?)', 'execution', ...Object.values(row))
}

for (const order of ['superseded', 'late', 'equal', 'unordered']) {
  test('T08 T25 T69 missing poll blocks release across restart ' + order, async t => {
    const { p, dir, id, target, first, db, adapter, opts, host } = await polls(t, order)
    const restore = remove(db, first)
    const denial = event(target, negative)
    adapter.emit(denial)
    assert.throws(() => p.sync(), /MISSING_OBSERVATION/)
    assert.throws(() => inspect(dir, 'demo', host), /MISSING_OBSERVATION/)
    assert.throws(() => p.cancel(id, 0), /MISSING_OBSERVATION/)
    assert.equal(db('SELECT state FROM targets WHERE id=?', 'execution', id)[0].state, 'UNKNOWN')
    assert.equal(db("SELECT * FROM outcomes WHERE status='NOT_SENT'").length, 0)
    assert.equal(db('SELECT * FROM targets WHERE prior IS NOT NULL').length, 0)
    assert.deepEqual(host.inbox(), [denial])
    await p.close()
    const q = new Publisher(opts)
    t.after(() => q.close())
    assert.throws(() => q.recover(), /MISSING_OBSERVATION/)
    assert.deepEqual(host.inbox(), [denial])
    restore()
    q.recover()
    assert.equal(q.target(id).disputed, true)
    assert.equal(q.target(id).state, 'UNKNOWN')
    assert.equal(q.target(id).observations.length, 3)
    assert.deepEqual(host.inbox(), [])
    q.cancel(id, q.target(id).version)
    const next = follow(q.target(id))
    assert.throws(() => q.confirm(...grant(host, next, 'next')), /WORK_PROTECTED/)
    assert.equal(q.get('next'), null)
    assert.equal(adapter.hits().length, 1)
  })
}

for (const side of ['observations', 'observation_bindings']) {
  test('T24 T60 a missing work link cannot free that work for another video ' + side, async t => {
    const { p, id, adapter, register, db, first, host } = await polls(t)
    const other = input()
    other.video = asset('d')
    const [second] = register(other, 'other')
    await assert.rejects(p.run(second.targetId, 0), /RESPONSE_LOST/)
    const success = event(p.target(second.targetId), { workId: first.workId })
    const [row] = db('SELECT * FROM ' + side + ' WHERE event=?', 'execution', first.eventId)
    db('DELETE FROM ' + side + ' WHERE event=?', 'execution', first.eventId)
    adapter.emit(success)
    assert.throws(() => p.sync(), /MISSING_OBSERVATION/)
    assert.deepEqual(host.inbox(), [success])
    assert.equal(p.target(second.targetId).verified, false)
    assert.equal(db('SELECT * FROM proofs').length, 0)
    db('INSERT INTO ' + side + ' VALUES(' + Object.keys(row).map(() => '?').join(',') + ')',
      'execution', ...Object.values(row))
    p.recover()
    for (const target of [id, second.targetId]) assert.equal(p.target(target).disputed, true)
    assert.equal(adapter.hits().length, 2)
  })
}

test('T24 T60 unrelated subject can finish while another has lost evidence', async t => {
  const { p, id, adapter, sibling, db, first } = await polls(t)
  remove(db, first)
  assert.throws(() => p.target(id), /MISSING_OBSERVATION/)
  assert.equal((await p.run(sibling.targetId, 0)).target.verified, true)
  assert.equal(adapter.hits().length, 2)
})

test('T60 T69 resealed change to an unselected poll is detected', async t => {
  const { p, first, id, db } = await polls(t, 'unordered')
  const changed = { ...first, revision: 1 }
  db('UPDATE observations SET body=?,seal=? WHERE event=?', 'execution',
    JSON.stringify(changed), digest(changed), first.eventId)
  assert.throws(() => p.target(id), /OBSERVATION_MISMATCH/)
})

test('T69 equal counts cannot hide a substituted binding', async t => {
  const { p, first, id, db } = await polls(t)
  db("UPDATE observation_bindings SET event='substitute' WHERE event=?", 'execution', first.eventId)
  assert.throws(() => p.target(id), /OBSERVATION_MISMATCH/)
})

test('T60 T69 dropping only the binding table cannot restart enrollment', async t => {
  const { p, id, adapter, target, db, host } = await polls(t)
  db('DROP TABLE observation_bindings')
  adapter.emit(event(target, negative))
  assert.throws(() => p.sync(), /INCOMPLETE_EVIDENCE_INDEX/)
  assert.equal(host.inbox().length, 1)
  assert.throws(() => p.target(id), /INCOMPLETE_EVIDENCE_INDEX/)
})

test('T08 T64 ignored binding insert rolls back an unselected poll before ack', async t => {
  const { p, id, db, target, host, adapter } = await polls(t, 'superseded')
  const late = event(target, { ...unknown, revision: 0 })
  db('CREATE TRIGGER skip BEFORE INSERT ON observation_bindings BEGIN SELECT RAISE(IGNORE); END;')
  adapter.emit(late)
  assert.throws(() => p.sync(), /WRITE_NOT_CONFIRMED/)
  assert.deepEqual(host.inbox(), [late])
  assert.equal(p.target(id).observations.length, 2)
  db('DROP TRIGGER skip')
  p.recover()
  assert.deepEqual(host.inbox(), [])
  assert.equal(p.target(id).observations.length, 3)
  assert.equal(db('SELECT * FROM observation_bindings').length, 3)
})

test('T08 T69 earlier v2 checks superseded references before backfill', async t => {
  const { p, dir, host, db, target, adapter, first, id } = await polls(t, 'superseded')
  db(withoutIndex)
  const restore = remove(db, first)
  const exists = () => db("SELECT 1 FROM sqlite_schema WHERE name='observation_bindings'").length
  assert.throws(() => inspect(dir, 'demo', host), /MISSING_OBSERVATION/)
  adapter.emit(event(target, negative))
  assert.throws(() => p.sync(), /MISSING_OBSERVATION/)
  assert.equal(exists(), 0)
  restore()
  assert.equal(inspect(dir, 'demo', host).targets[0].observations.length, 2)
  assert.equal(exists(), 0)
  p.recover()
  assert.equal(p.target(id).disputed, true)
  assert.equal(db('SELECT * FROM observation_bindings').length, 3)
  assert.equal(db('PRAGMA user_version')[0].user_version, 2)
})

test('T08 T69 recovery protects unselected v2 polls before the next incoming receipt', async t => {
  const { p, opts, db, id, first, host } = await polls(t)
  await p.close()
  db(withoutIndex)
  const q = new Publisher(opts)
  t.after(() => q.close())
  assert.deepEqual(host.inbox(), [])
  q.recover()
  assert.equal(q.target(id).observations.length, 2)
  remove(db, first)
  assert.throws(() => q.target(id), /MISSING_OBSERVATION/)
})

test('T08 T25 T64 v2 backfill is atomic and covers unselected events', async t => {
  const { p, db, target, adapter, first, host, id } = await polls(t)
  db(withoutIndex)
  db('CREATE TRIGGER skip BEFORE INSERT ON observations BEGIN SELECT RAISE(IGNORE); END;')
  const next = event(target, { ...unknown, revision: 4 })
  adapter.emit(next)
  assert.throws(() => p.sync(), /WRITE_NOT_CONFIRMED/)
  assert.deepEqual(host.inbox(), [next])
  assert.equal(db("SELECT * FROM sqlite_schema WHERE name='observation_bindings'").length, 0)
  db('DROP TRIGGER skip')
  p.recover()
  assert.equal(p.target(id).observations.length, 3)
  remove(db, first)
  assert.throws(() => p.target(id), /MISSING_OBSERVATION/)
})

test('T08 T25 intact older polls allow a strictly newer negative without work', async t => {
  const { p, register, adapter } = rig(t, { platform: lost })
  const [a] = register()
  await assert.rejects(p.run(a.targetId, 0), /RESPONSE_LOST/)
  const target = p.target(a.targetId)
  for (const revision of [2, 1]) adapter.emit(event(target, { ...unknown, revision }))
  adapter.emit(event(target, negative))
  p.sync()
  assert.equal(p.target(a.targetId).state, 'NOT_SENT')
  p.cancel(a.targetId, p.target(a.targetId).version)
  assert.equal(register(follow(p.target(a.targetId)), 'next')[0].state, 'QUEUED')
  assert.equal(adapter.hits().length, 1)
})

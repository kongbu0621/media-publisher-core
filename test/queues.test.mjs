import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { Publisher } from '../dist/engine.js'
import { SimulatedHost, SimulatedPlatform } from '../dist/simulation.js'
import { event, follow, rig } from './support.mjs'

const roles = ['receiver', 'source', 'host']
const hostOptions = { clock: () => 100, current: nonce => ({ nonce, active: true, epoch: 'supervisor' }) }
const rejected = { status: 'REJECTED', visibility: null, workId: null }
const failed = /WRITE_NOT_CONFIRMED/
const missing = /QUEUE_MISMATCH/

// Leave just one owner of a late positive at each cut, after the
// upstream has already been acknowledged. The next plan is approved.
async function successor(t, role, mode = 'DIRECT') {
  const r = rig(t, { host: hostOptions, platform: { result: () => rejected } })
  const { p, adapter, register, host, db } = r
  const [a, sibling] = register()
  const prior = (await p.run(a.targetId, 0)).target
  p.cancel(a.targetId, prior.version)
  const [next] = register(follow(p.target(a.targetId), mode), 'next')
  const late = event(prior, { workId: 'late-proof' })
  adapter.emit(late)
  if (role === 'source') {
    db('CREATE TRIGGER skip BEFORE INSERT ON inbox BEGIN SELECT RAISE(IGNORE); END;', 'host')
    const other = new SimulatedHost(r.dir, adapter, hostOptions)
    try { assert.throws(() => other.synchronize(), failed) }
    finally { other.close(); db('DROP TRIGGER skip', 'host') }
  }
  if (role === 'host') host.synchronize()
  const queues = [adapter.pending(), db('SELECT * FROM inbox', 'source'), host.inbox()]
  assert.deepEqual(queues.map(rows => rows.length), roles.map(x => Number(x === role)))
  return { ...r, prior, next, late, sibling, role }
}

function drop({ db, role, late }) {
  if (role === 'receiver') {
    db('UPDATE events SET pending=0 WHERE event=?', role, late.eventId)
    return () => db('UPDATE events SET pending=1 WHERE event=?', role, late.eventId)
  }
  const [row] = db('SELECT * FROM inbox WHERE event=?', role, late.eventId)
  db('DELETE FROM inbox WHERE event=?', role, late.eventId)
  return () => db('INSERT INTO inbox VALUES(?,?,?)', role, row.event, row.data, row.seal)
}

async function reopen(t, r) {
  await r.p.close()
  const adapter = new SimulatedPlatform(r.dir)
  const host = new SimulatedHost(r.dir, adapter, hostOptions)
  const p = new Publisher({ ...r.opts, host, adapter })
  t.after(async () => { await p.close(); host.close(); adapter.close() })
  return { p, adapter, host }
}

for (const role of roles) {
  for (const mode of ['DIRECT', 'MANUAL']) {
    test('T25 T53 T58 missing late event blocks approved successor ' + role + ' ' + mode, async t => {
      const r = await successor(t, role, mode)
      const restore = drop(r)
      const { p, adapter, host } = await reopen(t, r)
      const run = () => mode === 'DIRECT' ? p.run(r.next.targetId, 0) : p.beginHandoff(r.next.targetId, 0)
      assert.throws(() => p.recover(), missing)
      await assert.rejects(run(), /RECOVERY_REQUIRED/)
      assert.equal(p.target(r.next.targetId).version, 0)
      assert.equal(adapter.hits().length, 1)
      restore()
      p.recover()
      p.recover()
      const previous = p.target(r.prior.targetId)
      assert.equal(previous.disputed, true)
      assert.equal(previous.observations.filter(e => e.eventId === r.late.eventId).length, 1)
      const after = p.target(r.next.targetId)
      assert.equal(after.disputed, true)
      assert.equal(after.operations.length, 0)
      await assert.rejects(run(), /VERSION_CONFLICT/)
      assert.equal(host.inbox().length, 0)
      assert.equal(adapter.hits().length, 1)
      assert.equal((await p.run(r.sibling.targetId, 0)).target.verified, true)
    })
  }

  test('T41 T58 live decision cannot treat a damaged queue as empty ' + role, async t => {
    const r = await successor(t, role)
    const { p, db, adapter, next } = r
    const restore = drop(r)
    await assert.rejects(p.run(next.targetId, next.version), missing)
    assert.equal(db('SELECT * FROM actions WHERE id=?', 'execution', next.targetId).length, 0)
    assert.equal(adapter.hits().length, 1)
    restore()
    p.recover()
    assert.equal(p.target(next.targetId).disputed, true)
  })
}

for (const role of ['source', 'host']) {
  test('T55 T59 different replay cannot replace missing original ' + role, async t => {
    const r = await successor(t, role)
    const { adapter, p, db, prior, next } = r
    const restore = drop(r)
    const unrelated = event(prior, { revision: 4, workId: 'other-work' })
    adapter.emit(unrelated)
    assert.throws(() => p.recover(), missing)
    assert.equal(db('SELECT * FROM inbox', role).length, 0)
    const upstream = role === 'source' ? adapter.pending() :
      db('SELECT data FROM inbox', 'source').map(row => JSON.parse(row.data))
    assert.deepEqual(upstream, [unrelated])
    restore()
    p.recover()
    assert.equal(p.target(prior.targetId).observations.length, 3)
    assert.equal(p.target(next.targetId).disputed, true)
    assert.equal(adapter.hits().length, 1)
  })
}

test('T55 T60 same row count cannot conceal a substituted pending event', async t => {
  const r = await successor(t, 'host')
  const { db, p, adapter, prior } = r
  const changed = event(prior, { revision: 3, ...rejected })
  adapter.emit(changed)
  const [row] = db('SELECT event,data,seal FROM events WHERE event=?', 'receiver', changed.eventId)
  db('UPDATE inbox SET event=?,data=?,seal=?', 'host', row.event, row.data, row.seal)
  assert.equal(db('SELECT * FROM inbox', 'host').length, 1)
  assert.throws(() => p.recover(), missing)
  assert.equal(p.target(prior.targetId).observations.length, 1)
  assert.equal(adapter.hits().length, 1)
})

for (const restart of [false, true]) {
  test('T42 T63 T70 lost pause cannot reopen authorization, restart ' + restart, async t => {
    const r = rig(t, { host: hostOptions })
    const [a, b] = r.register()
    const { db } = r
    db('CREATE TRIGGER skip BEFORE INSERT ON revoked BEGIN SELECT RAISE(IGNORE); END;', 'host')
    assert.throws(() => r.host.revoke('demo', a), failed)
    db('DROP TRIGGER skip', 'host')
    const [pause] = db('SELECT identity FROM pauses', 'source')
    db('DELETE FROM pauses', 'source')
    const { p, adapter, host } = restart ? await reopen(t, r) : r
    if (restart) assert.throws(() => p.recover(), missing)
    await assert.rejects(p.run(a.targetId, 0), restart ? /RECOVERY_REQUIRED/ : missing)
    assert.equal(adapter.hits().length, 0)
    db('INSERT INTO pauses VALUES(?)', 'source', pause.identity)
    p.recover()
    await assert.rejects(p.run(a.targetId, 0), /HOST_PAUSED/)
    host.revoke('demo', a)
    await assert.rejects(p.run(a.targetId, 0), /REVOKED/)
    assert.equal((await p.run(b.targetId, 0)).target.verified, true)
    assert.deepEqual(adapter.hits().map(d => d.targetId), [b.targetId])
  })
}

test('T42 T58 pause commits cannot bless an incomplete receipt queue', async t => {
  const r = await successor(t, 'source')
  const restore = drop(r)
  r.host.revoke('demo', r.sibling)
  assert.throws(() => r.p.recover(), missing)
  restore()
  r.p.recover()
  assert.equal(r.p.target(r.next.targetId).disputed, true)
  await assert.rejects(r.p.run(r.sibling.targetId, 0), /REVOKED/)
  assert.equal(r.adapter.hits().length, 1)
})

test('T13 T58 migration of UUID-only progress preserves a pending original', async t => {
  const r = await successor(t, 'host')
  for (const role of roles) {
    const old = randomUUID()
    r.db('UPDATE continuity SET current=?,previous=NULL', role, old)
    r.db('UPDATE witness SET stamp=? WHERE singleton=?', 'simulation-progress', old, role)
  }
  const { p, adapter } = await reopen(t, r)
  const restore = drop(r)
  assert.throws(() => p.recover(), missing)
  restore()
  p.recover()
  assert.equal(p.target(r.next.targetId).disputed, true)
  assert.equal(adapter.hits().length, 1)
})

test('T55 T58 a new arrival cannot conceal a missing receiver entry', async t => {
  const r = await successor(t, 'receiver')
  const restore = drop(r)
  const later = event(r.prior, { revision: 4, ...rejected })
  // Reject before invoking any receiver write, even one that would roll back.
  r.db("CREATE TRIGGER unexpected BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT,'unexpected arrival'); END;", 'receiver')
  assert.throws(() => r.adapter.emit(later), missing)
  r.db('DROP TRIGGER unexpected', 'receiver')
  assert.equal(r.db('SELECT * FROM events WHERE event=?', 'receiver', later.eventId).length, 0)
  restore()
  r.p.recover()
  assert.equal(r.p.target(r.next.targetId).disputed, true)
  assert.equal(r.adapter.hits().length, 1)
})

test('T55 T59 a valid empty queue accepts a second distinct delayed event', async t => {
  const r = await successor(t, 'source')
  const later = event(r.prior, { revision: 4, workId: 'another' })
  r.p.recover()
  r.adapter.emit(later)
  r.p.sync()
  const seen = r.p.target(r.prior.targetId).observations
  assert.deepEqual(seen.slice(1).map(e => e.eventId), [r.late.eventId, later.eventId])
  assert.equal(r.adapter.hits().length, 1)
})

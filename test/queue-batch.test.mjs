import { test } from 'node:test'
import assert from 'node:assert/strict'
import { event, rig } from './support.mjs'

async function burst(t, checkpoint) {
  const r = rig(t, { platform: { lost: () => true }, host: { checkpoint } })
  const [a] = r.register()
  await assert.rejects(r.p.run(a.targetId, 0), /RESPONSE_LOST/)
  const target = r.p.target(a.targetId)
  const poll = revision => event(target, { status: 'UNKNOWN', visibility: null, workId: null, revision })
  return { ...r, target, polls: [poll(2), poll(3), poll(4)], later: event(target, { revision: 5 }) }
}

function verified({ p, adapter, host, target, polls, later }) {
  assert.doesNotThrow(() => p.recover())
  assert.doesNotThrow(() => p.recover())
  const final = p.target(target.targetId)
  assert.equal(final.verified, true)
  assert.deepEqual(final.observations, [...polls, later])
  assert.equal(adapter.hits().length, 1)
  assert.deepEqual(adapter.pending(), [])
  assert.deepEqual(host.inbox(), [])
}

test('T55 T59 failed burst cannot retain a partial receiver prefix', async t => {
  const r = await burst(t)
  const { adapter, polls, later } = r
  const before = adapter.progress()
  assert.throws(() => adapter.emitBatch([...polls, polls[0]]), /UNIQUE/)
  assert.deepEqual(adapter.pending(), [])
  assert.equal(adapter.progress(), before)
  adapter.emitBatch([...polls, later])
  verified(r)
})

for (const stage of ['RETAINED', 'STAGED', 'ACK']) {
  test('T55 T58 T59 exact batch replay after ' + stage, async t => {
    let armed = true
    const r = await burst(t, point => {
      if (!armed || point !== stage) return
      armed = false
      throw Error('interruption')
    })
    const { adapter, polls, later, p, host, db, target } = r
    adapter.emitBatch(polls)
    assert.throws(() => p.sync(), /interruption/)
    assert.deepEqual(adapter.pending(), stage === 'RETAINED' ? polls : [])
    assert.deepEqual(db('SELECT data FROM inbox ORDER BY rowid', 'source').map(x => JSON.parse(x.data)),
      stage === 'ACK' ? [] : polls)
    assert.deepEqual(host.inbox(), stage === 'RETAINED' ? [] : polls)
    assert.deepEqual(p.target(target.targetId).observations, stage === 'ACK' ? polls : [])
    adapter.emit(later)
    verified(r)
  })
}

for (const file of ['receiver', 'source', 'host']) {
  test('T55 T59 T63 second acknowledgment fails and rolls back the entire batch on ' + file, async t => {
    const r = await burst(t)
    const { p, polls, later, adapter, db } = r
    adapter.emitBatch(polls)
    const action = file === 'receiver' ? 'UPDATE ON events' : 'DELETE ON inbox'
    db(`CREATE TRIGGER omit BEFORE ${action} WHEN OLD.event='${polls[1].eventId}'
      BEGIN SELECT RAISE(IGNORE); END;`, file)
    assert.throws(() => p.sync(), /WRITE_NOT_CONFIRMED/)
    const remaining = file === 'receiver' ? adapter.pending() :
      db('SELECT data FROM inbox ORDER BY rowid', file).map(x => JSON.parse(x.data))
    assert.deepEqual(remaining, polls)
    db('DROP TRIGGER omit', file)
    adapter.emit(later)
    verified(r)
  })
}

for (const side of ['sender', 'host']) {
  test('T38 T59 async batch confirmation cannot satisfy recovery on ' + side, async t => {
    const r = await burst(t)
    const { adapter, polls, later, p, host, target } = r
    const port = side === 'sender' ? adapter : host
    const cause = Error('ack unavailable')
    port.acknowledgeBatch = async () => { throw cause }
    adapter.emitBatch(polls)
    let failed
    assert.throws(() => p.sync(), error => { failed = error; return error.message === 'ASYNC_PORT' })
    await assert.rejects(failed.cause, error => error === cause)
    assert.deepEqual(p.target(target.targetId).observations, side === 'host' ? polls : [])
    assert.deepEqual(side === 'host' ? host.inbox() : adapter.pending(), polls)
    delete port.acknowledgeBatch
    adapter.emit(later)
    verified(r)
  })

  test('T55 T59 single-item fallback survives a partial confirmation on ' + side, async t => {
    const r = await burst(t)
    const { adapter, polls, later, p, host } = r
    const port = side === 'sender' ? adapter : host
    port.acknowledgeBatch = undefined
    const acknowledge = port.acknowledge.bind(port)
    port.acknowledge = e => {
      if (e.eventId === polls[1].eventId) throw Error('not confirmed')
      acknowledge(e)
    }
    adapter.emitBatch(polls)
    assert.throws(() => p.sync(), /not confirmed/)
    assert.deepEqual(side === 'host' ? host.inbox() : adapter.pending(), polls.slice(1))
    delete port.acknowledge
    adapter.emit(later)
    verified(r)
  })
}

test('T55 T59 unmatched original stays pinned when its neighbors are accepted', async t => {
  const r = await burst(t)
  const { p, adapter, host, polls, later, target } = r
  const orphan = event(target, { targetId: 'not-registered' })
  adapter.emitBatch([polls[0], orphan, ...polls.slice(1), later])
  p.sync()
  assert.deepEqual(p.target(target.targetId).observations, [...polls, later])
  assert.deepEqual(host.inbox(), [orphan])
  assert.doesNotThrow(() => p.recover())
  assert.deepEqual(host.inbox(), [orphan])
  assert.equal(adapter.hits().length, 1)
})

test('T55 T59 an arrival at the handoff cut remains owned by the sender', async t => {
  const r = await burst(t)
  const { p, adapter, polls, later } = r
  adapter.emitBatch(polls)
  const acknowledge = adapter.acknowledgeBatch.bind(adapter)
  adapter.acknowledgeBatch = events => {
    assert.deepEqual(events, polls)
    adapter.emit(later)
    acknowledge(events)
  }
  assert.throws(() => p.sync(), /INCOMPLETE_SYNC/)
  assert.deepEqual(adapter.pending(), [later])
  delete adapter.acknowledgeBatch
  verified(r)
})

for (const stage of ['RETAINED', 'STAGED']) {
  test('T55 T58 T60 lost destination copy can be restored before a new arrival ' + stage, async t => {
    const destination = stage === 'RETAINED' ? 'source' : 'host'
    let armed = true
    const r = await burst(t, point => {
      if (point !== stage || !armed) return
      armed = false
      r.db('DELETE FROM inbox WHERE event=?', destination, r.polls[1].eventId)
    })
    r.adapter.emitBatch(r.polls)
    assert.throws(() => r.p.sync(), /INBOX_NOT_SAVED/)
    const upstream = stage === 'RETAINED' ? r.adapter.pending() :
      r.db('SELECT data FROM inbox ORDER BY rowid', 'source').map(row => JSON.parse(row.data))
    assert.deepEqual(upstream, r.polls)
    r.adapter.emit(r.later)
    // The recovered row arrives after its surviving sibling. The original
    // revision, not insertion order, determines the settlement.
    verified({ ...r, polls: [r.polls[0], r.polls[2], r.polls[1]] })
  })
}

test('T55 T59 one acknowledgment for each distinct replayed sender envelope', async t => {
  const r = await burst(t)
  const { adapter, polls, later } = r
  adapter.emitBatch([...polls, later])
  const pending = adapter.pending.bind(adapter)
  adapter.pending = () => [...pending(), ...pending()]
  verified(r)
})

test('T55 T59 inconsistent duplicate sender envelope cannot be acknowledged', async t => {
  const r = await burst(t)
  const { adapter, polls, later, p, db } = r
  adapter.emitBatch([...polls, later])
  const pending = adapter.pending.bind(adapter)
  adapter.pending = () => [...pending(), { ...later, workId: 'other' }]
  // A custom sender can attest to each envelope without detecting the
  // contradiction between them. The recipient still owns that check.
  adapter.verify = () => true
  assert.throws(() => p.sync(), /OBSERVATION_MISMATCH/)
  assert.deepEqual(pending(), [...polls, later])
  assert.deepEqual(db('SELECT * FROM inbox', 'source'), [])
  delete adapter.pending
  delete adapter.verify
  verified(r)
})

test('T41 T53 T58 reusing a sender buffer cannot change an attested subject at admission', async t => {
  const { p, adapter, register } = rig(t)
  const [a] = register()
  const late = event({ ...a, operations: [{ operationId: 'unmatched',
    action: { step: 'FINAL_SUBMIT', slot: 0, partId: 0, offset: 0, length: 0 } }] }, { targetId: 'unmatched' })
  adapter.emit(late)
  const pending = adapter.pending.bind(adapter), verify = adapter.verify.bind(adapter)
  let buffer
  adapter.pending = () => {
    const rows = structuredClone(pending())
    buffer = rows[0]
    return rows
  }
  adapter.verify = e => {
    const ok = verify(e)
    if (buffer) buffer.stableAccountId = 'another'
    return ok
  }
  await assert.rejects(p.run(a.targetId, 0), /EVIDENCE_PENDING/)
  assert.equal(adapter.hits().length, 0)
  assert.deepEqual(pending(), [late])
})

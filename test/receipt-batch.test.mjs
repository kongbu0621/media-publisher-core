import assert from 'node:assert/strict'
import { DatabaseSync, StatementSync } from 'node:sqlite'
import { test } from 'node:test'
import { digest } from '@kongbu0621/media-platform-specs'
import { Publisher } from '../dist/engine.js'
import { asset, input } from '../examples/local.mjs'
import { event, follow, rig } from './support.mjs'

const lost = { lost: () => true }
async function unknown(p, t) {
  await assert.rejects(p.run(t.targetId, 0), /RESPONSE_LOST/)
  return p.target(t.targetId)
}
function poll(t, revision, workId = null) {
  return event(t, { status: 'UNKNOWN', visibility: null, workId, revision })
}

test('T08 T24 one command per pass for multiple targets of one request', async t => {
  const { p, register, adapter, db } = rig(t, { platform: lost })
  const n = Number(process.env.RECEIPT_TARGETS ?? 8)
  assert.ok(Number.isSafeInteger(n) && n >= 2)
  const data = input()
  data.targets = Array.from({ length: n }, (_, i) => {
    const target = structuredClone(data.targets[0])
    delete target.cover
    const c = target.capabilities
    c.stableAccountId = c.account.scope.stableAccountId = 'a-' + i
    return target
  })
  const targets = register(data)
  await Promise.all(targets.map(target => unknown(p, target)))
  const events = p.get('demo').targets.map(target => event(target))
  adapter.emitBatch(events.toReversed())
  const bytes = Buffer.byteLength(db('SELECT data FROM commands')[0].data)
  const get = StatementSync.prototype.get
  const reads = []
  const monitor = t.mock.method(StatementSync.prototype, 'get', function (...args) {
    const row = get.apply(this, args)
    if (this.sourceSQL.includes('FROM commands WHERE request=?')) reads.push(Buffer.byteLength(row.data))
    return row
  })
  try { assert.doesNotThrow(() => p.sync()) } finally { monitor.mock.restore() }
  t.diagnostic('targets=' + n + ' commands=' + reads.length + ' bytes=' + reads.reduce((a, b) => a + b, 0))
  assert.deepEqual(reads, [bytes, bytes])
  const saved = p.get('demo')
  assert.equal(saved.verified, n)
  assert.deepEqual(saved.targets.map(t => t.observations), events.map(e => [e]))
  assert.equal(adapter.hits().length, n)
})

test('T08 T64 independent readback rejects a changed command even with a valid seal', async t => {
  const { p, register, adapter, db, host } = rig(t, { platform: lost })
  const targets = await Promise.all(register().map(target => unknown(p, target)))
  const events = targets.map(target => event(target))
  adapter.emitBatch(events)
  const before = p.get('demo')
  const changed = JSON.parse(db('SELECT data FROM commands')[0].data)
  changed.batchId = 'changed-batch'
  // Inject a second, internally coherent record in the execution transaction
  // after both observations. Ordinary writes cannot replace a command.
  const prepare = DatabaseSync.prototype.prepare
  let injected = false
  const monitor = t.mock.method(DatabaseSync.prototype, 'prepare', function (sql) {
    if (!injected && sql.includes('FROM targets WHERE id=?') &&
      prepare.call(this, 'SELECT count(*) n FROM observations').get().n === events.length) {
      injected = true
      prepare.call(this, 'UPDATE commands SET data=?,batch=?,seal=? WHERE request=?')
        .run(JSON.stringify(changed), changed.batchId, digest(changed), 'demo')
    }
    return prepare.call(this, sql)
  })
  try { assert.throws(() => p.sync(), /COMMAND_MISMATCH/) } finally { monitor.mock.restore() }
  assert.equal(injected, true)
  assert.deepEqual(host.inbox(), events)
  assert.deepEqual(p.get('demo'), before)
  p.recover()
  assert.equal(p.get('demo').verified, 2)
  assert.deepEqual(host.inbox(), [])
  assert.equal(adapter.hits().length, 2)
})

test('T08 T24 one verified history pass per batch, including repeated work claims', async t => {
  const { p, register, adapter, db } = rig(t, { platform: lost })
  const a = await unknown(p, register()[0])
  const history = Array.from({ length: 32 }, (_, i) => poll(a, i + 1, 'work'))
  adapter.emitBatch(history)
  p.sync()
  const pending = history.map(e => poll(a, 32 + e.revision, 'work'))
  const publication = event(a, { workId: 'work', revision: 65 })
  adapter.emitBatch([...pending, publication])
  let rows = 0, claims = 0
  const all = StatementSync.prototype.all
  const monitor = t.mock.method(StatementSync.prototype, 'all', function (...args) {
    const result = all.apply(this, args)
    if (this.sourceSQL.includes('FROM observations WHERE id=? ORDER BY rowid')) rows += result.length
    if (this.sourceSQL.includes('FROM observations WHERE subject=? AND work=?')) claims++
    return result
  })
  try { p.sync() } finally { monitor.mock.restore() }
  // One complete read on entry and one before commit, regardless of how many
  // versions advanced. Old code reads every prefix before and after writing.
  assert.equal(rows, 32 + 65)
  assert.equal(claims, 1)
  const final = p.target(a.targetId)
  assert.equal(final.version, a.version + 65)
  assert.equal(final.verified, true)
  assert.deepEqual(final.observations, [...history, ...pending, publication])
  assert.deepEqual(db('SELECT event FROM outcomes WHERE event IS NOT NULL ORDER BY version')
    .map(row => row.event), final.observations.map(e => e.eventId))
  assert.equal(adapter.hits().length, 1)
})

test('T24 T69 repeated claims in one batch dispute every owner but isolate another account', async t => {
  const { p, register, db, adapter } = rig(t, { platform: lost })
  const [a, b] = register()
  const [c] = register({ ...input(), video: asset('d') }, 'second')
  const first = await unknown(p, a)
  const other = await unknown(p, b)
  const second = await unknown(p, c)
  const workId = 'same-platform-work'
  adapter.emitBatch([poll(first, 1, workId), poll(first, 2, workId), event(other, { workId }),
    poll(second, 3, workId), event(second, { workId, revision: 4 }), event(first, { workId, revision: 5 })])
  assert.doesNotThrow(() => p.sync())
  for (const owner of [a, c]) {
    const result = p.target(owner.targetId)
    assert.equal(result.disputed, true)
    assert.equal(result.verified, false)
  }
  assert.equal(p.target(b.targetId).verified, true)
  assert.equal(db('SELECT * FROM proofs').length, 1)
  assert.equal(db('SELECT * FROM observations').length, 6)
  assert.equal(db('SELECT * FROM observation_bindings').length, 6)
  assert.equal(adapter.hits().length, 3)
})

test('T24 T69 one historical work and two new owners across requests retain all four histories', async t => {
  const { p, register, db, adapter, host } = rig(t, { platform: lost })
  const [first, sibling] = register()
  const [second] = register({ ...input(), video: asset('d') }, 'second')
  const [third] = register({ ...input(), video: asset('b'), targets: [input().targets[0]] }, 'third')
  const [a, b, c, other] = await Promise.all([first, second, third, sibling].map(t => unknown(p, t)))
  const workId = 'work'
  const proof = event(a, { workId })
  adapter.emit(proof)
  p.sync()
  assert.equal(p.get('demo').verified, 1)
  const events = [poll(b, 2, workId), event(other, { workId }), event(c, { workId }),
    event(b, { workId, revision: 3 }), event(a, { workId, revision: 4 })]
  adapter.emitBatch(events)
  assert.doesNotThrow(() => p.sync())
  p.recover()
  for (const owner of [a, b, c, other]) {
    const actual = p.target(owner.targetId)
    assert.equal(actual.disputed, owner !== other)
    assert.equal(actual.verified, owner === other)
    assert.deepEqual(actual.observations, [proof, ...events].filter(e => e.targetId === owner.targetId))
  }
  assert.equal(db('SELECT * FROM proofs').length, 2)
  assert.equal(db("SELECT * FROM decisions WHERE kind='DISPUTE'").length, 3)
  assert.deepEqual(host.inbox(), [])
  assert.equal(adapter.hits().length, 4)
})

test('T08 T60 duplicate envelopes in one snapshot have exactly one acknowledgment', async t => {
  const { p, register, adapter, host } = rig(t, { platform: lost })
  const a = await unknown(p, register()[0])
  const proof = event(a)
  adapter.emit(proof)
  const inbox = host.inbox.bind(host)
  host.inbox = () => [...inbox(), ...inbox()]
  assert.doesNotThrow(() => p.sync())
  assert.deepEqual(inbox(), [])
  assert.deepEqual(p.target(a.targetId).observations, [proof])
  assert.equal(adapter.hits().length, 1)
})

for (const table of ['observation_bindings', 'outcomes', 'history']) {
  test('T13 T64 no partial execution batch when a middle write is omitted from ' + table, async t => {
    const { p, register, db, host, adapter } = rig(t, { platform: lost })
    const a = await unknown(p, register()[0])
    const pending = [poll(a, 1), poll(a, 2), event(a, { revision: 3 })]
    const when = table === 'history' ? 'NEW.version=' + (a.version + 2) : "NEW.event='" + pending[1].eventId + "'"
    db('CREATE TRIGGER skip BEFORE INSERT ON ' + table + ' WHEN ' + when + ' BEGIN SELECT RAISE(IGNORE); END;')
    adapter.emitBatch(pending)
    assert.throws(() => p.sync(), /WRITE_NOT_CONFIRMED/)
    assert.deepEqual(host.inbox(), pending)
    assert.deepEqual(p.target(a.targetId), a)
    db('DROP TRIGGER skip')
    p.recover()
    const resolved = p.target(a.targetId)
    assert.equal(resolved.verified, true)
    assert.deepEqual(resolved.observations, pending)
    assert.equal(resolved.version, a.version + 3)
    assert.equal(adapter.hits().length, 1)
  })
}

test('T08 T37 batch committed before witness failure replays exact evidence once', async t => {
  const { p, register, db, host, adapter, opts } = rig(t, { platform: lost })
  const a = await unknown(p, register()[0])
  const pending = [poll(a, 1), event(a), poll(a, 3)]
  adapter.emitBatch(pending)
  db('CREATE TRIGGER skip BEFORE UPDATE ON witness BEGIN SELECT RAISE(IGNORE); END;', 'continuity')
  assert.throws(() => p.sync(), /WRITE_NOT_CONFIRMED/)
  assert.deepEqual(host.inbox(), pending)
  const saved = p.target(a.targetId)
  assert.equal(saved.verified, true)
  assert.deepEqual(saved.observations, pending)
  await p.close()
  db('DROP TRIGGER skip', 'continuity')
  const q = new Publisher(opts)
  t.after(() => q.close())
  q.recover()
  assert.deepEqual(host.inbox(), [])
  assert.deepEqual(q.target(a.targetId), saved)
  assert.equal(adapter.hits().length, 1)
})

for (const split of [0, 1, 2, 3]) {
  test('T08 T25 T69 unversioned poll still vetoes a negative across batch split ' + split, async t => {
    const { p, register, adapter } = rig(t, { platform: lost })
    const a = await unknown(p, register()[0])
    const list = [poll(a, 2), poll(a, null), poll(a, 8), event(a, {
      status: 'NOT_SENT', revision: 10, workId: null, visibility: null
    })]
    adapter.emitBatch(list.slice(0, split))
    p.sync()
    adapter.emitBatch(list.slice(split))
    p.sync()
    const final = p.target(a.targetId)
    assert.equal(final.disputed, true)
    assert.equal(final.state, 'UNKNOWN')
    assert.deepEqual(final.observations, list)
    p.cancel(a.targetId, final.version)
    assert.throws(() => register(follow(p.target(a.targetId)), 'next'), /WORK_PROTECTED/)
    assert.equal(adapter.hits().length, 1)
  })
}

test('T08 T60 conflicting envelopes with one event ID cannot be acknowledged', async t => {
  const { p, register, adapter, host } = rig(t, { platform: lost })
  const a = await unknown(p, register()[0])
  const proof = event(a)
  adapter.emit(proof)
  host.synchronize()
  // Model a custom host that verified two different payloads for the same ID.
  host.inbox = () => [proof, { ...proof, revision: 3 }]
  host.verify = () => true
  assert.throws(() => p.sync(), /OBSERVATION_MISMATCH/)
  assert.deepEqual(p.target(a.targetId), a)
  delete host.inbox
  delete host.verify
  assert.deepEqual(host.inbox(), [proof])
  p.recover()
  assert.equal(p.target(a.targetId).verified, true)
  assert.equal(adapter.hits().length, 1)
})

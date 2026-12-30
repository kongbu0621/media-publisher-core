import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { Publisher } from '../dist/engine.js'
import { input } from '../examples/local.mjs'
import { event, grant, rig } from './support.mjs'

// Use a barrier after authorization, before the adapter can return evidence.
// The query owns its signal. A replayed earlier stop must not take it over.
async function pending(t, mode, reopen = false) {
  const { p: first, db, host, adapter, opts } = rig(t, { platform: { lost: () => true } })
  const data = input()
  const manual = mode === 'MANUAL'
  data.targets[0].mode = mode
  const args = grant(host, data)
  const [a, b] = first.confirm(...args).targets
  const id = a.targetId
  if (manual) await first.beginHandoff(id, 0)
  else await assert.rejects(first.run(id, 0), /RESPONSE_LOST/)
  const original = first.target(id)
  const decision = first.cancel(id, original.version)
  let p = first
  if (reopen) {
    await first.close()
    p = new Publisher(opts)
    t.after(() => p.close())
    p.recover()
  }
  const entered = Promise.withResolvers(), resume = Promise.withResolvers()
  const lookup = adapter.lookup.bind(adapter)
  let calls = 0
  adapter.lookup = async (d, signal) => {
    calls++
    assert.equal(d.operationId, original.operations[0].operationId)
    entered.resolve(signal)
    await resume.promise
    signal.throwIfAborted()
    if (manual) adapter.emit(event(original))
    else await lookup(d, signal)
  }
  const query = p.reconcile(id)
  const signal = await Promise.race([entered.promise, query.then(() => assert.fail('lookup not started'))])
  return { p, db, adapter, id, a, b, args, decision, original, signal, resume, query, calls: () => calls }
}

for (const mode of ['DIRECT', 'STAGED', 'MANUAL']) {
  for (const reopen of [false, true]) {
    test('T07 T09 T17 T40 repeated stop preserves a later lookup ' + mode + ' reopen=' + reopen, async t => {
      const { p, db, adapter, id, decision, original, signal, resume, query, calls } = await pending(t, mode, reopen)
      const before = p.target(id)
      const interrupted = []
      try {
        for (const version of [original.version, before.version, original.version]) {
          assert.deepEqual(p.cancel(id, version), decision)
          interrupted.push(signal.aborted)
        }
        assert.deepEqual(p.target(id), before)
      } finally { resume.resolve() }
      const [outcome] = await Promise.allSettled([query])
      assert.deepEqual(interrupted, [false, false, false])
      assert.equal(outcome.status, 'fulfilled')
      const current = p.target(id)
      assert.deepEqual(current.stop, decision)
      assert.equal(current.stopped, true)
      assert.equal(current.state, mode === 'STAGED' ? 'UPLOADED' : 'PUBLISHED')
      assert.equal(current.verified, mode !== 'STAGED')
      assert.equal(current.version, before.version + 1)
      assert.equal(current.observations.length, 1)
      assert.equal(current.next, 'NONE')
      assert.equal(calls(), 1)
      assert.equal(db("SELECT * FROM decisions WHERE kind='STOP'").length, 1)
      assert.equal(db('SELECT * FROM proofs').length, Number(mode !== 'STAGED'))
      assert.deepEqual(p.cancel(id, original.version), decision)
      await assert.rejects(p.run(id, current.version), /NOT_RUNNABLE/)
      assert.equal(adapter.hits().length, 1)
    })
  }
}

for (const mode of ['DIRECT', 'MANUAL']) {
  test('T09 T28 T40 T42 a new withdrawal still interrupts lookup after a local stop ' + mode, async t => {
    const { p, db, adapter, a, b, args, decision, id, signal, resume, query } = await pending(t, mode)
    const refused = assert.rejects(query, /aborted/i)
    try {
      p.withdraw(...args, a)
      assert.equal(signal.aborted, true)
    } finally { resume.resolve(); await refused }
    assert.deepEqual(p.target(id).stop, decision)
    assert.equal(db("SELECT * FROM decisions WHERE kind='STOP'").length, 1)
    assert.equal(p.target(b.targetId).stopped, false)
    await assert.rejects(p.reconcile(id), /REVOKED/)
    assert.equal(adapter.hits().length, 1)
  })
}

test('T09 T27 T40 controller shutdown still interrupts lookup after a replay', async t => {
  const { p, id, original, signal, resume, query } = await pending(t, 'DIRECT')
  const refused = assert.rejects(query, /aborted/i)
  p.cancel(id, original.version)
  const before = signal.aborted
  const closed = p.close()
  const after = signal.aborted
  resume.resolve()
  await Promise.all([refused, closed])
  assert.equal(before, false)
  assert.equal(after, true)
})

for (const phase of ['submit', 'lookup']) {
  test('T09 T13 T27 T40 T44 retry still owes the original borrower an interrupt ' + phase, async t => {
    const entered = Promise.withResolvers(), release = Promise.withResolvers()
    let aborts = 0
    const wait = async signal => {
      signal.addEventListener('abort', () => { aborts++ }, { once: true })
      entered.resolve(signal)
      await release.promise
    }
    const { p, db, register, adapter, dir } = rig(t, { platform: {
      lost: () => phase === 'lookup',
      accepted: (d, bytes, signal) => phase === 'submit' ? wait(signal) : undefined
    } })
    const [a] = register()
    const id = a.targetId
    if (phase === 'lookup') {
      await assert.rejects(p.run(id, 0), /RESPONSE_LOST/)
      adapter.lookup = async (d, signal) => { await wait(signal); signal.throwIfAborted() }
    }
    const task = phase === 'submit' ? p.run(id, 0) : assert.rejects(p.reconcile(id), /aborted/i)
    const signal = await entered.promise
    const v = p.target(id).version
    const prepare = DatabaseSync.prototype.prepare
    const error = Error('read failure')
    let dropped = false
    try {
      db('CREATE TRIGGER skip BEFORE UPDATE ON witness BEGIN SELECT RAISE(IGNORE); END;', 'continuity')
      DatabaseSync.prototype.prepare = function (sql) {
        if (!dropped && !this.isTransaction && this.location() === join(dir, 'execution.sqlite') &&
          sql.startsWith('SELECT * FROM targets WHERE id=') && db("SELECT * FROM decisions WHERE kind='STOP'").length) {
          dropped = true
          throw error
        }
        return prepare.call(this, sql)
      }
      try {
        assert.throws(() => p.cancel(id, v), e => {
          assert.equal(e.message, 'STOP_UNCONFIRMED')
          assert.equal(e.errors[0].message, 'WRITE_NOT_CONFIRMED')
          assert.equal(e.errors[1], error)
          return true
        })
      } finally { DatabaseSync.prototype.prepare = prepare }
      assert.equal(signal.aborted, false)
      db('DROP TRIGGER skip', 'continuity')
      const decision = p.target(id).stop
      assert.ok(decision)
      assert.deepEqual(p.cancel(id, v), decision)
      assert.equal(signal.aborted, true)
      assert.deepEqual(p.cancel(id, v), decision)
      assert.equal(aborts, 1)
      assert.equal(db("SELECT * FROM decisions WHERE kind='STOP'").length, 1)
    } finally { release.resolve(); await task }
    p.recover()
    assert.equal(p.target(id).stopped, true)
    assert.equal(p.target(id).state, phase === 'submit' ? 'PUBLISHED' : 'UNKNOWN')
    assert.equal(adapter.hits().length, 1)
  })
}

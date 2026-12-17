import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { Publisher } from '../dist/engine.js'
import { SimulatedHost, SimulatedPlatform } from '../dist/simulation.js'
import { input, media } from '../examples/local.mjs'
import { rig, directory, sql } from './support.mjs'

const current = nonce => ({ nonce, epoch: 'live', active: true })
function peer(dir, action, t) {
  const job = spawnSync(process.execPath, [fileURLToPath(new URL('./commit-peer.mjs', import.meta.url)),
    dir, action, t.platform, t.stableAccountId], { encoding: 'utf8', timeout: 15000 })
  assert.ifError(job.error)
  assert.equal(job.status, 0, job.stderr)
  return JSON.parse(job.stdout)
}

// No sleeps. Observe the original receiver connection at BEGIN and
// COMMIT, and the host's completed reply before the controller resumes.
function atSql(t, dir, before) {
  const exec = DatabaseSync.prototype.exec
  DatabaseSync.prototype.exec = function (statement) {
    if (this.location() === join(dir, 'receiver.sqlite')) before(statement, this)
    return Reflect.apply(exec, this, [statement])
  }
  t.after(() => { DatabaseSync.prototype.exec = exec })
}

for (const mode of ['DIRECT', 'MANUAL', 'STAGED', 'LOOKUP']) {
  for (const action of ['withdraw', 'revoke']) {
    for (const cut of ['dispatch', 'begin', 'reply', 'commit', 'after', 'sibling']) {
      test('T33 T41 T45 T53 commit order ' + [mode, action, cut].join(' '), async t => {
        const manual = mode === 'MANUAL', query = mode === 'LOOKUP'
        const { p, adapter, register, host, dir, db } = rig(t, { host: { current }, platform: { lost: () => query } })
        const data = input()
        if (!query) data.targets[0].mode = mode
        const [a, b] = register(data)
        const id = a.targetId
        if (query) await assert.rejects(p.run(id, 0), /RESPONSE_LOST/)
        const subject = cut === 'sibling' ? b : a
        const stamp = adapter.progress()
        let observed, armed = false, count = 0
        const inject = () => {
          assert.equal(observed, undefined)
          armed = false
          observed = peer(dir, action, subject)
        }
        const decide = host.decide.bind(host)
        host.decide = (q, apply) => {
          const value = decide(q, apply)
          if (['DELIVER', 'DISPLAY', 'LOOKUP'].includes(q.point) && ++count === 2 &&
              (cut === 'reply' || cut === 'sibling')) inject()
          return value
        }
        const port = query ? 'lookup' : manual ? 'handoff' : 'perform'
        const original = adapter[port].bind(adapter)
        adapter[port] = (...args) => {
          armed = true
          if (cut === 'dispatch') inject()
          const task = original(...args)
          if (cut === 'after') inject()
          return task
        }
        atSql(t, dir, (statement, db) => {
          if (!armed) return
          if (cut === 'begin' && statement === 'BEGIN IMMEDIATE') {
            assert.equal(db.isTransaction, false)
            inject()
          } else if (cut === 'commit' && statement === 'COMMIT' &&
              db.prepare(query ? 'SELECT 1 FROM events WHERE pending=1' : 'SELECT 1 FROM hits').get()) {
            assert.equal(db.isTransaction, true)
            inject()
          }
        })
        const job = query ? p.reconcile(id) : manual ? p.beginHandoff(id, 0) : p.run(id, 0)
        const [result] = await Promise.allSettled([job])
        const accepted = ['commit', 'after', 'sibling'].includes(cut)
        const blocked = cut === 'commit'
        const stopping = action === 'withdraw'
        assert.deepEqual(observed, { busy: blocked, hits: Number(query || cut === 'after'),
          queued: Number(cut === 'after' && !manual), revoked: Number(!blocked),
          withdrawals: Number(!blocked && stopping) })
        if (blocked) {
          // Neither reservation may silently release early. The failed
          // request is explicitly retried only after the commit.
          assert.equal(db('SELECT * FROM pauses', 'source').length, 0)
          assert.equal(p.target(id).stopped, false)
          const retry = peer(dir, action, subject)
          assert.deepEqual(retry, { busy: false, hits: 1, queued: 0, revoked: 1, withdrawals: Number(stopping) })
          p.sync()
        }
        assert.equal(result.status, accepted ? 'fulfilled' : 'rejected', result.reason?.stack)
        if (!accepted) {
          assert.equal(result.reason.message, 'REVOKED')
          assert.equal(adapter.progress(), stamp)
        }
        const view = p.target(id)
        assert.equal(view.stopped, stopping && cut !== 'sibling')
        assert.equal(p.target(b.targetId).stopped, stopping && cut === 'sibling')
        assert.equal(view.state, manual ? 'HANDOFF' : !accepted ? 'UNKNOWN' :
          mode === 'STAGED' ? 'UPLOADED' : 'PUBLISHED')
        assert.equal(view.verified, accepted && (query || mode === 'DIRECT'))
        assert.equal(adapter.hits().length, Number(accepted || query))
        assert.equal(view.observations.length, Number(accepted && !manual))
        assert.equal(db('SELECT * FROM permits').length, Number(!manual))
        p.recover()
        assert.deepEqual(p.target(id), view)
        assert.equal(host.withdrawals().length, 0)
        assert.equal(adapter.hits().length, Number(accepted || query))
      })
    }
  }
}

for (const point of ['before', 'after']) {
  test('T37 T42 T49 T53 kill ' + point + ' receiver COMMIT, withdraw and restart twice', async t => {
    const dir = directory(t)
    const script = fileURLToPath(new URL('./commit-worker.mjs', import.meta.url))
    const job = spawnSync(process.execPath, [script, dir, point], { encoding: 'utf8', timeout: 15000 })
    assert.ifError(job.error)
    assert.equal(job.signal, 'SIGKILL', job.stderr)
    const accepted = point === 'after'
    const hits = () => sql(dir, 'SELECT * FROM hits', 'receiver')
    assert.equal(hits().length, Number(accepted))
    assert.equal(sql(dir, 'SELECT * FROM events WHERE pending=1', 'receiver').length, Number(accepted))
    const [subject] = JSON.parse(sql(dir, 'SELECT data FROM grants', 'host')[0].data).plan.targets
    assert.equal(peer(dir, 'withdraw', subject).withdrawals, 1)
    for (let i = 0; i < 2; i++) {
      const adapter = new SimulatedPlatform(dir)
      const host = new SimulatedHost(dir, adapter, { current, clock: () => 100 })
      const p = new Publisher({ directory: dir, adapter, host, media })
      try {
        p.recover()
        const [a] = p.get('demo').targets
        assert.equal(a.stopped, true)
        assert.equal(a.state, accepted ? 'PUBLISHED' : 'UNKNOWN')
        assert.equal(a.verified, accepted)
        assert.equal(a.observations.length, Number(accepted))
        assert.equal(host.withdrawals().length, 0)
        assert.equal(adapter.pending().length, 0)
        await assert.rejects(p.run(a.targetId, a.version), /NOT_RUNNABLE/)
        assert.equal(hits().length, Number(accepted))
      } finally { await p.close(); host.close(); adapter.close() }
    }
  })
}

for (const [fault, reason] of [
  ['pause', /HOST_PAUSED/], ['clock', /CLOCK_CHANGED/], ['grant', /GRANT_MISMATCH/],
  ['copied challenge', /UNCOORDINATED_RECEIVER/], ['second authority', /UNCOORDINATED_RECEIVER/], ['bad reply', /NO_REPLY/],
  ['source busy', /locked/], ['host busy', /locked/]
]) {
  test('T38 T41 T45 T53 after terminal reply ' + fault, async t => {
    const { p, register, host, dir, adapter, db } = rig(t, { host: { current } })
    const [a] = register()
    const decide = host.decide.bind(host)
    let count = 0, writer
    host.decide = (q, apply) => {
      if (q.point !== 'DELIVER' || ++count !== 2) return decide(q, apply)
      decide(fault === 'copied challenge' ? structuredClone(q) : q, apply)
      if (fault === 'bad reply') return Promise.resolve()
      if (fault === 'grant') db("UPDATE grants SET binding='stale'", 'host')
      if (fault === 'clock' || fault === 'second authority') {
        const next = new SimulatedHost(dir, adapter, { clock: () => 101, current })
        try { next.synchronize(); next.decide(fault === 'clock' ? { ...q, nonce: 'other' } : q, () => {}) }
        finally { next.close() }
      }
      if (fault === 'pause') {
        // Pause persists even when the host write subsequently fails.
        db('CREATE TRIGGER omit BEFORE INSERT ON revoked BEGIN SELECT RAISE(IGNORE); END;', 'host')
        assert.throws(() => host.revoke('demo', a), /WRITE_NOT_CONFIRMED/)
        db('DROP TRIGGER omit', 'host')
      }
      if (fault.endsWith('busy')) {
        writer = new DatabaseSync(join(dir, fault.split(' ')[0] + '.sqlite'))
        writer.exec('BEGIN IMMEDIATE')
      }
    }
    const [result] = await Promise.allSettled([p.run(a.targetId, 0)])
    writer?.close()
    assert.equal(count, 2)
    assert.equal(result.status, 'rejected')
    const e = result.reason
    assert.match(e instanceof AggregateError ? e.errors[0].message : e.message, reason)
    assert.equal(adapter.hits().length, 0)
    assert.equal(p.target(a.targetId).state, 'UNKNOWN')
    if (fault !== 'grant') {
      host.revoke('demo', a)
      p.recover()
      assert.equal(adapter.hits().length, 0)
    }
  })
}

for (const mode of ['DIRECT', 'MANUAL', 'STAGED', 'LOOKUP']) {
  test('T38 T41 expiry at receiver BEGIN ' + mode, async t => {
    let now = 100
    const query = mode === 'LOOKUP', manual = mode === 'MANUAL'
    const { p, register, dir, adapter, db } = rig(t, {
      host: { clock: () => now, current }, platform: { lost: () => query }
    })
    const data = input()
    if (!query) data.targets[0].mode = mode
    const [a] = register(data)
    const id = a.targetId
    if (query) await assert.rejects(p.run(id, 0), /RESPONSE_LOST/)
    const stamp = adapter.progress()
    atSql(t, dir, statement => { if (statement === 'BEGIN IMMEDIATE') now = 1000 })
    await assert.rejects(query ? p.reconcile(id) : manual ? p.beginHandoff(id, 0) : p.run(id, 0), /EXPIRED_APPROVAL/)
    assert.equal(adapter.progress(), stamp)
    assert.equal(adapter.hits().length, Number(query))
    assert.equal(db('SELECT last FROM clock', 'host')[0].last, 1000)
  })
}

for (const role of ['host', 'source']) {
  test('T41 T53 receipt arrives at ' + role + ' after terminal reply', async t => {
    const { p, register, host, dir, adapter, db } = rig(t, { host: { current } })
    const [a, b] = register()
    const previous = (await p.run(b.targetId, 0)).target
    const [original] = previous.observations
    const decide = host.decide.bind(host)
    let count = 0
    host.decide = (q, apply) => {
      decide(q, apply)
      if (q.point !== 'DELIVER' || ++count !== 2) return
      // Redeliver a valid original through an independent sender. Its
      // queue is unrelated to the source of the current receiver lock.
      let pending = [original]
      const peer = new SimulatedHost(dir, {
        pending: () => pending, verify: e => adapter.verify(e), acknowledge() { pending = [] }
      }, { current, clock: () => 100, checkpoint(point) {
        if (role === 'source' && point === 'RETAINED') throw Error('retain only')
      } })
      try {
        if (role === 'source') assert.throws(() => peer.synchronize(), /retain only/)
        else peer.synchronize()
        assert.equal(db('SELECT event FROM inbox', role)[0].event, original.eventId)
      } finally { peer.close() }
    }
    await assert.rejects(p.run(a.targetId, 0), /EVIDENCE_CHANGED/)
    assert.equal(count, 2)
    assert.equal(p.target(a.targetId).state, 'UNKNOWN')
    assert.equal(adapter.hits().length, 1)
    assert.deepEqual(p.target(b.targetId), previous)
    assert.equal(host.inbox().length, 0)
  })
}

test('T41 another independent simulated receiver cannot take a managed delivery', async t => {
  const { p, register, adapter } = rig(t, { host: { current } })
  const [a] = register()
  const other = new SimulatedPlatform(directory(t), { initialize: true })
  t.after(() => other.close())
  adapter.perform = other.perform.bind(other)
  await assert.rejects(p.run(a.targetId, 0), /RECEIVER_MISMATCH/)
  assert.equal(adapter.hits().length, 0)
  assert.equal(other.hits().length, 0)
})

for (const cut of ['rollback', 'lost confirmation']) {
  test('T37 T42 T53 release both reservations on receiver ' + cut, async t => {
    const { p, register, dir, adapter, host, db } = rig(t, { host: { current } })
    const [a, b] = register()
    const committed = cut === 'lost confirmation'
    const exec = DatabaseSync.prototype.exec
    let fired = false
    DatabaseSync.prototype.exec = function (sql) {
      if (!fired && sql === 'COMMIT' && this.location() === join(dir, 'receiver.sqlite') &&
          this.prepare('SELECT 1 FROM hits').get()) {
        fired = true
        if (committed) Reflect.apply(exec, this, [sql])
        throw Error('SIMULATED_COMMIT_ERROR')
      }
      return Reflect.apply(exec, this, [sql])
    }
    try { await assert.rejects(p.run(a.targetId, 0), /SIMULATED_COMMIT_ERROR/) }
    finally { DatabaseSync.prototype.exec = exec }
    assert.equal(fired, true)
    assert.equal(adapter.hits().length, Number(committed))
    assert.equal(db('SELECT * FROM events', 'receiver').length, Number(committed))
    const stop = peer(dir, 'withdraw', a)
    assert.equal(stop.busy, false)
    assert.equal(stop.withdrawals, 1)
    p.recover()
    const result = p.target(a.targetId)
    assert.equal(result.stopped, true)
    assert.equal(result.state, committed ? 'PUBLISHED' : 'UNKNOWN')
    assert.equal(result.verified, committed)
    assert.equal(host.withdrawals().length, 0)
    assert.equal((await p.run(b.targetId, 0)).target.verified, true)
    assert.equal(adapter.hits().length, 1 + Number(committed))
  })
}

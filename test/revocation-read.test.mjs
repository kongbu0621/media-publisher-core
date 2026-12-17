import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync, StatementSync } from 'node:sqlite'
import { join } from 'node:path'
import { Publisher } from '../dist/engine.js'
import { SimulatedHost } from '../dist/simulation.js'
import { input } from '../examples/local.mjs'
import { grant, rig } from './support.mjs'

// Inject one read error before the grant's payload is known. All pause,
// progress and decision writes still run against real SQLite files.
function failRead(t, dir, invoke, check = (error, cause) => error === cause) {
  const cause = Error('grant storage unavailable')
  const prepare = DatabaseSync.prototype.prepare
  let armed = true
  const injection = t.mock.method(DatabaseSync.prototype, 'prepare', function (query) {
    if (armed && this.location() === join(dir, 'host.sqlite') && query.includes('FROM grants WHERE request=?')) {
      armed = false
      throw cause
    }
    return prepare.call(this, query)
  })
  try {
    assert.throws(invoke, error => check(error, cause))
    assert.equal(armed, false)
  } finally { injection.mock.restore() }
}

for (const withdraw of [false, true]) {
  test('T42 T63 T70 first grant read failure survives restart, withdrawal=' + withdraw, async t => {
    const options = { clock: () => 100, current: nonce => ({ nonce, active: true, epoch: 'supervisor' }) }
    const { p, host, adapter, dir, db, opts } = rig(t, { host: options })
    const args = grant(host)
    const [a, b] = p.confirm(...args).targets
    failRead(t, dir, () => withdraw ? p.withdraw(...args, a) : host.revoke('demo', a))
    const pauses = db('SELECT * FROM pauses', 'source')
    assert.equal(pauses.length, 1)
    assert.equal(db('SELECT * FROM revoked', 'host').length, 0)
    await assert.rejects(p.run(a.targetId, 0), withdraw ? /RECOVERY_REQUIRED/ : /HOST_PAUSED/)
    await p.close()
    const other = new SimulatedHost(dir, adapter, options)
    const q = new Publisher({ ...opts, host: other })
    t.after(async () => { await q.close(); other.close() })
    q.recover()
    await assert.rejects(q.run(a.targetId, 0), /HOST_PAUSED/)
    if (withdraw) {
      other.revoke('demo', a)
      assert.deepEqual(db('SELECT * FROM pauses', 'source'), pauses)
      await assert.rejects(q.run(b.targetId, 0), /HOST_PAUSED/)
      q.withdraw(...args, a)
      assert.equal(q.target(a.targetId).state, 'CANCELLED')
    } else {
      other.revoke('demo', a)
      await assert.rejects(q.run(a.targetId, 0), /REVOKED/)
    }
    assert.equal(db('SELECT * FROM pauses', 'source').length, 0)
    assert.equal((await q.run(b.targetId, 0)).target.verified, true)
    assert.deepEqual(adapter.hits().map(hit => hit.targetId), [b.targetId])
  })
}

test('T42 T70 invalid retry only clears its own unverified request', async t => {
  const { p, host, adapter, dir, db } = rig(t)
  const args = grant(host)
  const [a, b] = p.confirm(...args).targets
  const wrong = { ...a, stableAccountId: 'invalid' }
  const command = JSON.parse(db('SELECT data FROM grants', 'host')[0].data)
  const conflict = { ...command, payloadDigest: '0'.repeat(64) }
  const paused = () => db('SELECT * FROM pauses', 'source')
  assert.throws(() => host.revoke('demo', wrong), /WRONG_SUBJECT/)
  assert.throws(() => host.withdraw(command, wrong), /WRONG_SUBJECT/)
  assert.throws(() => host.revoke('missing', a), /NO_APPROVAL/)
  assert.deepEqual(paused(), [])
  failRead(t, dir, () => host.withdraw(command, a))
  const initial = paused()
  assert.equal(initial.length, 1)
  for (const [invalid, reason] of [
    [() => host.revoke('missing', a), /NO_APPROVAL/],
    [() => host.revoke('demo', wrong), /WRONG_SUBJECT/],
    [() => host.withdraw(conflict, a), /ID_CONFLICT/]
  ]) {
    failRead(t, dir, invalid)
    assert.equal(paused().length, 2)
    assert.throws(invalid, reason)
    assert.deepEqual(paused(), initial)
  }
  assert.equal(db('SELECT * FROM revoked', 'host').length, 0)
  await assert.rejects(p.run(a.targetId, 0), /HOST_PAUSED/)
  p.withdraw(...args, a)
  assert.deepEqual(paused(), [])
  assert.equal((await p.run(b.targetId, 0)).target.verified, true)
  assert.deepEqual(adapter.hits().map(hit => hit.targetId), [b.targetId])
})

test('T42 T44 failed grant read and busy pause writer keep both errors and local pause', async t => {
  const { p, host, adapter, dir, db } = rig(t)
  const args = grant(host)
  const [a, b] = p.confirm(...args).targets
  const lock = new DatabaseSync(join(dir, 'source.sqlite'))
  try {
    lock.exec('BEGIN IMMEDIATE')
    failRead(t, dir, () => host.revoke('demo', a), (error, cause) => {
      assert.ok(error instanceof AggregateError)
      assert.equal(error.errors.length, 2)
      assert.equal(error.errors[0], cause)
      assert.match(error.errors[1].message, /locked/)
      return true
    })
  } finally { lock.close() }
  assert.deepEqual(db('SELECT * FROM pauses', 'source'), [])
  p.recover()
  await assert.rejects(p.run(a.targetId, 0), /HOST_PAUSED/)
  p.withdraw(...args, a)
  assert.equal((await p.run(b.targetId, 0)).target.verified, true)
  assert.deepEqual(adapter.hits().map(hit => hit.targetId), [b.targetId])
})

test('T42 T70 a stale refusal cannot clear a pause on a newly created grant', async t => {
  const options = { clock: () => 100, current: nonce => ({ nonce, active: true, epoch: 'supervisor' }) }
  const { p, host, adapter, dir, db } = rig(t, { host: options })
  const other = new SimulatedHost(dir, adapter, options)
  t.after(() => other.close())
  const data = input()
  const selected = data.targets[0]
  const subject = { platform: selected.profile.selector.platform, stableAccountId: selected.capabilities.stableAccountId }
  let a, armed = true
  const get = StatementSync.prototype.get
  const interleave = t.mock.method(StatementSync.prototype, 'get', function (...args) {
    const row = get.apply(this, args)
    if (armed && !row && this.sourceSQL.includes('FROM grants WHERE request=?')) {
      armed = false
      a = p.confirm(...grant(other, data)).targets.find(t => t.platform === subject.platform)
      failRead(t, dir, () => other.revoke('demo', a))
    }
    return row
  })
  try {
    assert.throws(() => host.revoke('demo', subject), error => {
      assert.ok(error instanceof AggregateError)
      assert.deepEqual(error.errors.map(e => e.message), ['NO_APPROVAL', 'GRANT_CHANGED'])
      return true
    })
  } finally { interleave.mock.restore() }
  assert.equal(db('SELECT * FROM pauses', 'source').length, 1)
  await assert.rejects(p.run(a.targetId, 0), /HOST_PAUSED/)
  other.revoke('demo', a)
  assert.deepEqual(db('SELECT * FROM pauses', 'source'), [])
  await assert.rejects(p.run(a.targetId, 0), /REVOKED/)
  assert.equal(adapter.hits().length, 0)
})

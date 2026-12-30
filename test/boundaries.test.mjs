import { test } from 'node:test'
import assert from 'node:assert/strict'
import { copyFileSync, existsSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { Publisher, inspect } from '../dist/engine.js'
import { SimulatedHost, SimulatedPlatform } from '../dist/simulation.js'
import { input, media } from '../examples/local.mjs'
import { rig, grant, directory, sql, event, follow } from './support.mjs'

const current = nonce => ({ nonce, epoch: 'unchanged-supervisor', active: true })

for (const cause of ['revoked', 'evidence', 'offline']) {
  test('T38 T41 time sampled during refusal still fences rollback after restart ' + cause, async t => {
    let now = 100
    const options = { clock: () => now, current }
    const { p, register, db, adapter, dir, opts, host } = rig(t, { host: options })
    const [a, b] = register()
    if (cause === 'revoked') host.revoke('demo', a)
    if (cause === 'evidence') {
      const e = event({ ...a, operations: [{ operationId: 'unmatched',
        action: { step: 'FINAL_SUBMIT', slot: 0, partId: 0, offset: 0, length: 0 } }] })
      adapter.emit(e)
    }
    const pending = adapter.pending.bind(adapter)
    if (cause === 'offline') adapter.pending = () => { throw Error('source offline') }
    now = 1000
    await assert.rejects(p.run(a.targetId, 0), {
      message: { revoked: 'REVOKED', evidence: 'EVIDENCE_PENDING', offline: 'source offline' }[cause]
    })
    adapter.pending = pending
    await p.close()
    const second = new SimulatedHost(dir, adapter, options)
    const q = new Publisher({ ...opts, host: second })
    t.after(async () => { await q.close(); second.close() })
    q.recover()
    now = 999
    await assert.rejects(q.run(b.targetId, 0), /CLOCK_ROLLBACK/)
    assert.equal(db('SELECT last FROM clock', 'host')[0].last, 1000)
    now = 1000
    await assert.rejects(q.run(b.targetId, 0), /EXPIRED_APPROVAL/)
    assert.equal(adapter.hits().length, 0)
    assert.equal(q.target(b.targetId).stopped, false)
  })
}

for (const operation of ['register', 'stop', 'receipt', 'handoff']) {
  test('T13 T56 T63 last continuity write cannot erase ' + operation, async t => {
    const { p, host, adapter, db } = rig(t, {
      platform: { result: () => ({ status: 'UNKNOWN', workId: null, visibility: null }) }
    })
    const data = input()
    if (operation === 'handoff') data.targets[0].mode = 'MANUAL'
    const args = grant(host, data)
    const [a] = operation === 'register' ? [] : p.confirm(...args).targets
    const table = { register: 'guards', stop: 'decisions', handoff: 'decisions', receipt: 'observations' }[operation]
    db('CREATE TRIGGER extra AFTER UPDATE ON continuity BEGIN DELETE FROM ' + table + '; END;')
    const failure = /WRITE_NOT_CONFIRMED|ACK_SCOPE/
    if (operation === 'register') {
      assert.throws(() => p.confirm(...args), failure)
      assert.equal(p.get('demo'), null)
    } else if (operation === 'stop') {
      assert.throws(() => p.cancel(a.targetId, 0), failure)
      assert.equal(p.target(a.targetId).stopped, false)
    } else if (operation === 'receipt') {
      await assert.rejects(p.run(a.targetId, 0), failure)
      assert.equal(host.inbox().length, 1)
      assert.equal(db('SELECT * FROM observations').length, 0)
    } else {
      await assert.rejects(p.beginHandoff(a.targetId, 0), failure)
      assert.equal(p.target(a.targetId).state, 'HANDOFF_PENDING')
    }
    db('DROP TRIGGER extra')
    p.recover()
    if (operation === 'register') assert.equal(p.confirm(...args).targets.length, 2)
    if (operation === 'stop') assert.equal(p.cancel(a.targetId, 0).state, 'CANCELLED')
    if (operation === 'receipt') {
      const r = p.target(a.targetId)
      assert.equal(r.state, 'UNKNOWN')
      assert.equal(r.observations.length, 1)
      assert.equal(host.inbox().length, 0)
    }
    assert.equal(adapter.hits().length, Number(operation === 'receipt'))
  })
}

// Close every connection before exchanging a single database file.
// The current supervisor, command, controller and other files are unchanged.
function fixture(t, opts = {}) {
  const dir = directory(t)
  const open = (initialize = false) => {
    const platform = new SimulatedPlatform(dir, { initialize, ...opts.platform })
    let host, p
    const close = async () => {
      try { await p?.close() } finally { try { host?.close() } finally { platform.close() } }
    }
    try {
      host = new SimulatedHost(dir, platform, { initialize, current, clock: () => 100, ...opts.host })
      p = new Publisher({ directory: dir, media, adapter: platform, host, initialize })
      return { p, host, platform, close }
    } catch (error) {
      host?.close()
      platform.close()
      throw error
    }
  }
  const use = async (f, init = false) => {
    const r = open(init)
    try { r.p.recover(); return await f(r) } finally { await r.close() }
  }
  return { dir, use, db: (...args) => sql(dir, ...args) }
}

for (const cause of ['revoked', 'pending withdrawal', 'pause', 'late evidence', 'retained', 'staged']) {
  test('T13 T42 T53 T58 stale single simulation store cannot authorize delivery ' + cause, async t => {
    const late = ['late evidence', 'retained', 'staged'].includes(cause)
    const { dir, use, db } = fixture(t, { platform: { result: d => d.platform === 'alpha'
      ? { status: 'NOT_SENT', workId: null, visibility: null } : {} } })
    let old
    const [a, b] = await use(async ({ p, host }) => {
      const [first, sibling] = p.confirm(...grant(host)).targets
      if (!late) return [first, sibling]
      old = (await p.run(first.targetId, 0)).target
      p.cancel(first.targetId, old.version)
      const next = p.confirm(...grant(host, follow(p.target(first.targetId)), 'next'))
      return [next.targets[0], sibling]
    }, true)
    const name = { pause: 'source', 'late evidence': 'receiver', retained: 'source' }[cause] ?? 'host'
    const path = join(dir, name + '.sqlite')
    copyFileSync(path, path + '.old')
    await use(({ host, platform }) => {
      if (cause === 'revoked') host.revoke('demo', a)
      else if (cause === 'pending withdrawal') host.withdraw(JSON.parse(db('SELECT data FROM grants', 'host')[0].data), a)
      else if (cause === 'pause') {
        db('CREATE TRIGGER omit BEFORE INSERT ON revoked BEGIN SELECT RAISE(IGNORE); END;', 'host')
        assert.throws(() => host.revoke('demo', a), /WRITE_NOT_CONFIRMED/)
        db('DROP TRIGGER omit', 'host')
      } else {
        platform.emit(event(old))
        if (cause === 'retained') {
          db('CREATE TRIGGER omit BEFORE INSERT ON inbox BEGIN SELECT RAISE(IGNORE); END;', 'host')
          assert.throws(() => host.synchronize(), /WRITE_NOT_CONFIRMED/)
          db('DROP TRIGGER omit', 'host')
        } else if (cause === 'staged') host.synchronize()
        const copies = [platform.pending(), db('SELECT * FROM inbox', 'source'), host.inbox()]
        assert.deepEqual(copies.map(rows => rows.length),
          ['receiver', 'source', 'host'].map(r => Number(name === r)))
      }
    })
    renameSync(path, path + '.new')
    renameSync(path + '.old', path)
    assert.equal(inspect(dir, 'demo', { access: () => true }).targets.length, 2)
    for (const init of [false, true])
      await assert.rejects(use(({ p }) => p.run(a.targetId, 0), init), /STORE_ROLLBACK/)
    assert.equal(db('SELECT * FROM hits', 'receiver').length, Number(late))
    renameSync(path + '.new', path)
    await use(async ({ p, host, platform }) => {
      if (cause === 'pause') host.revoke('demo', a)
      const view = p.target(a.targetId)
      assert.equal(view.disputed, late)
      await assert.rejects(p.run(a.targetId, view.version), /REVOKED|NOT_RUNNABLE/)
      assert.equal((await p.run(b.targetId, 0)).target.verified, true)
      assert.deepEqual(platform.hits().map(x => x.targetId), late ? [old.targetId, b.targetId] : [b.targetId])
    })
  })
}

for (const name of ['simulation-progress', 'receiver', 'host', 'source']) {
  test('T13 T42 T58 initialize cannot recreate missing ' + name, async t => {
    const { dir, use } = fixture(t)
    await use(({ p, host }) => p.confirm(...grant(host)), true)
    const path = join(dir, name + '.sqlite')
    renameSync(path, path + '.new')
    for (const init of [false, true]) {
      await assert.rejects(use(() => assert.fail('opened incomplete history'), init), /MISSING_STORE/)
      assert.equal(existsSync(path), false)
    }
    renameSync(path + '.new', path)
    await use(({ p }) => assert.equal(p.get('demo').targets.length, 2))
  })
}

for (const point of ['permits', 'decisions', 'observations', 'history']) {
  test('T30 T56 T63 extra write cannot remove sibling protection at ' + point, async t => {
    const { p, register, db, adapter } = rig(t)
    const [a, b] = register()
    db("CREATE TRIGGER extra AFTER INSERT ON " + point +
      " BEGIN DELETE FROM guards WHERE owner='" + b.targetId + "'; END;")
    if (point === 'decisions') assert.throws(() => p.cancel(a.targetId, 0), /WRITE_NOT_CONFIRMED/)
    else await assert.rejects(p.run(a.targetId, 0), /WRITE_NOT_CONFIRMED/)
    assert.equal(db('SELECT * FROM guards').length, 2)
    db('DROP TRIGGER extra')
    p.recover()
    assert.equal(p.target(a.targetId).verified, point === 'observations')
    assert.equal((await p.run(b.targetId, 0)).target.verified, true)
    assert.equal(adapter.hits().length, point === 'observations' ? 2 : 1)
  })
}

test('T38 T39 local time cannot regress after a failed clock write', async t => {
  let now = 100
  const { p, register, db, adapter } = rig(t, { host: { clock: () => now } })
  const [a, b] = register()
  db("CREATE TRIGGER omit BEFORE UPDATE ON clock BEGIN SELECT RAISE(IGNORE); END;", 'host')
  now = 1000
  await assert.rejects(p.run(a.targetId, 0), /WRITE_NOT_CONFIRMED/)
  db('DROP TRIGGER omit', 'host')
  p.recover()
  now = 999
  await assert.rejects(p.run(b.targetId, 0), /CLOCK_ROLLBACK/)
  assert.equal(adapter.hits().length, 0)
})

for (const role of ['receiver', 'source', 'host']) {
  test('T39 T54 T59 failed progress update retains the original at ' + role, async t => {
    const { p, register, db, adapter, host } = rig(t)
    const [a] = register()
    db("CREATE TRIGGER omit BEFORE UPDATE ON witness WHEN NEW.singleton='" + role +
      "' BEGIN SELECT RAISE(IGNORE); END;", 'simulation-progress')
    await assert.rejects(p.run(a.targetId, 0), e =>
      (e instanceof AggregateError ? e.errors : [e]).every(error => error.message === 'WRITE_NOT_CONFIRMED'))
    const copies = [adapter.pending(), db('SELECT * FROM inbox', 'source'), host.inbox()]
    assert.ok(copies.some(rows => rows.length))
    assert.equal(adapter.hits().length, 1)
    const tip = db('SELECT current, previous FROM continuity', role)[0]
    const stamp = db('SELECT stamp FROM witness WHERE singleton=?', 'simulation-progress', role)[0].stamp
    assert.equal(stamp, tip.previous)
    db('DROP TRIGGER omit', 'simulation-progress')
    p.recover()
    assert.equal(p.target(a.targetId).verified, true)
    assert.equal(p.target(a.targetId).observations.length, 1)
    assert.equal(adapter.hits().length, 1)
    assert.equal(host.inbox().length, 0)
    assert.equal(adapter.pending().length, 0)
    assert.equal(db('SELECT * FROM inbox', 'source').length, 0)
  })
}

test('T38 T39 T44 failed decision and failed clock progress preserve both causes', async t => {
  let now = 100
  const { p, register, db, adapter } = rig(t, { host: { clock: () => now } })
  const [a, b] = register()
  db("CREATE TRIGGER omit BEFORE UPDATE ON witness WHEN NEW.singleton='host' " +
    "BEGIN SELECT RAISE(IGNORE); END;", 'simulation-progress')
  now = 1000
  await assert.rejects(p.run(a.targetId, 0), error => {
    assert.ok(error instanceof AggregateError)
    assert.deepEqual(error.errors.map(e => e.message), ['EXPIRED_APPROVAL', 'WRITE_NOT_CONFIRMED'])
    return true
  })
  db('DROP TRIGGER omit', 'simulation-progress')
  p.recover()
  now = 999
  await assert.rejects(p.run(b.targetId, 0), /CLOCK_ROLLBACK/)
  assert.equal(adapter.hits().length, 0)
})

test('T13 T42 T63 progress for one role cannot erase another', async t => {
  const { p, register, db, host, adapter } = rig(t)
  const [a] = register()
  db("CREATE TRIGGER extra AFTER UPDATE ON witness WHEN NEW.singleton='source' " +
    "BEGIN DELETE FROM witness WHERE singleton='receiver'; END;", 'simulation-progress')
  assert.throws(() => host.revoke('demo', a), /ACK_SCOPE/)
  assert.equal(db('SELECT * FROM witness', 'simulation-progress').length, 3)
  await assert.rejects(p.run(a.targetId, 0), /HOST_PAUSED/)
  db('DROP TRIGGER extra', 'simulation-progress')
  host.revoke('demo', a)
  p.recover()
  await assert.rejects(p.run(a.targetId, 0), /REVOKED/)
  assert.equal(adapter.hits().length, 0)
})

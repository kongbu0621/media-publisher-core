import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Publisher } from '../dist/engine.js'
import { SimulatedHost } from '../dist/simulation.js'
import { event, follow, grant, rig } from './support.mjs'

const receipt = (a, status, revision) => event(a, { status, revision, workId: null, visibility: null })

for (const status of ['NOT_SENT', 'REJECTED']) {
  test('T07 T08 T17 negative first cannot unlock an unresolved later result ' + status, async t => {
    for (const order of ['NU', 'UN']) for (const [n, u] of [[1, 10], [7, 7], [null, 1], [1, null], [null, null]]) {
      const { p, adapter, register, opts, host } = rig(t, { platform: { lost: () => true } })
      const [a] = register()
      await assert.rejects(p.run(a.targetId, 0), /RESPONSE_LOST/)
      const original = p.target(a.targetId)
      const items = { N: receipt(original, status, n), U: receipt(original, 'UNKNOWN', u) }
      adapter.emit(items[order[0]])
      p.sync()
      await p.close()
      const q = new Publisher(opts)
      t.after(() => q.close())
      q.recover()
      adapter.emit(items[order[1]])
      q.sync()
      const latest = q.target(a.targetId)
      assert.equal(latest.observations.length, 2)
      assert.equal(latest.next, 'VERIFY_ONLY', [status, order, n, u].join(' '))
      q.cancel(a.targetId, latest.version)
      for (const mode of ['DIRECT', 'MANUAL']) {
        const args = grant(host, follow(q.target(a.targetId), mode), mode)
        assert.throws(() => q.confirm(...args), /WORK_PROTECTED|TRANSFER_BLOCKED/)
      }
      assert.equal(adapter.hits().length, 1)
    }
  })
}

test('T08 T17 a strictly newer negative still permits explicitly approved continuation either way', async t => {
  for (const order of ['NU', 'UN']) {
    const { p, adapter, register } = rig(t, { platform: { lost: () => true } })
    const [a] = register()
    await assert.rejects(p.run(a.targetId, 0), /RESPONSE_LOST/)
    const original = p.target(a.targetId)
    for (const step of order)
      adapter.emit(step === 'N' ? receipt(original, 'REJECTED', 9) : receipt(original, 'UNKNOWN', 8))
    p.sync()
    const latest = p.target(a.targetId)
    assert.equal(latest.state, 'REJECTED')
    assert.equal(latest.disputed, false)
    p.cancel(a.targetId, latest.version)
    const [next] = register(follow(p.target(a.targetId)), 'next')
    assert.equal(next.next, 'RUN')
    assert.equal(adapter.hits().length, 1)
  }
})

for (const mode of ['DIRECT', 'MANUAL']) {
  test('T25 T53 T68 a late unresolved poll fences an approved successor at delivery ' + mode, async t => {
    let prior
    const { p, adapter, register } = rig(t, {
      engine: { checkpoint(stage) {
        if (prior && (stage === 'PERMITTED' || stage === 'HANDOFF')) {
          adapter.emit(receipt(prior, 'UNKNOWN', 12))
          p.sync()
        }
      } },
      platform: { result: () => ({ status: 'NOT_SENT', workId: null, visibility: null, revision: 3 }) }
    })
    const [a] = register()
    prior = (await p.run(a.targetId, 0)).target
    p.cancel(a.targetId, prior.version)
    const [b] = register(follow(p.target(a.targetId), mode), 'successor')
    await assert.rejects(mode === 'MANUAL' ? p.beginHandoff(b.targetId, 0) : p.run(b.targetId, 0),
      /WORK_PROTECTED|INVALID_CLAIM/)
    assert.ok(p.target(a.targetId).disputed && p.target(b.targetId).disputed)
    assert.equal(adapter.hits().length, 1)
  })
}

for (const checkpoint of ['RETAINED', 'STAGED']) {
  for (const damage of ['delete', 'alter']) {
    test('T55 T58 T59 T60 recheck destination before releasing source ' + checkpoint + ' ' + damage, async t => {
      let inject = true
      const destination = checkpoint === 'RETAINED' ? 'source' : 'host'
      const { p, adapter, host, register, db, opts } = rig(t, { host: { checkpoint(point) {
        if (!inject || checkpoint !== point) return
        inject = false
        db(damage === 'delete' ? 'DELETE FROM inbox' : "UPDATE inbox SET seal='wrong'", destination)
      } } })
      const [a] = register()
      await assert.rejects(p.run(a.targetId, 0), /INBOX_NOT_SAVED/)
      const originals = checkpoint === 'RETAINED' ? adapter.pending() :
        db('SELECT data FROM inbox', 'source').map(row => JSON.parse(row.data))
      assert.equal(originals.length, 1)
      assert.equal(originals[0].targetId, a.targetId)
      assert.equal(p.get('demo').verified, 0)
      await p.close()
      // Discard only the corrupted test copy. Recovery must use the upstream original.
      db('DELETE FROM inbox', destination)
      const q = new Publisher(opts)
      t.after(() => q.close())
      q.recover()
      assert.equal(q.target(a.targetId).observations[0].eventId, originals[0].eventId)
      assert.equal(q.get('demo').verified, 1)
      assert.equal(host.inbox().length, 0)
      assert.equal(adapter.hits().length, 1)
    })
  }
}

for (const file of ['receiver', 'source', 'host']) {
  test('T55 T59 T63 one acknowledgment cannot discard another event in ' + file, async t => {
    const { p, register, adapter, db } = rig(t, { platform: { lost: () => true } })
    const [a, b] = register()
    for (const target of [a, b]) {
      await assert.rejects(p.run(target.targetId, 0), /RESPONSE_LOST/)
    }
    const evidence = [a, b].map(target => event(p.target(target.targetId)))
    for (const e of evidence) adapter.emit(e)
    db(file === 'receiver'
      ? 'CREATE TRIGGER extra AFTER UPDATE ON events BEGIN UPDATE events SET pending=0 WHERE pending=1; END;'
      : 'CREATE TRIGGER extra AFTER DELETE ON inbox BEGIN DELETE FROM inbox; END;', file)
    assert.throws(() => p.sync(), /ACK_SCOPE/)
    assert.equal(file === 'receiver' ? adapter.pending().length : db('SELECT * FROM inbox', file).length, 2)
    db('DROP TRIGGER extra', file)
    p.recover()
    const batch = p.get('demo')
    assert.equal(batch.verified, 2)
    assert.deepEqual(batch.targets.flatMap(x => x.observations.map(e => e.eventId)), evidence.map(e => e.eventId))
    assert.equal(adapter.hits().length, 2)
  })
}

for (const damage of ['subject', 'missing', 'pending']) {
  test('T33 T42 T63 durable withdrawal must stay bound to the original target ' + damage, async t => {
    const current = nonce => ({ nonce, epoch: 'live', active: true })
    const { p, host, register, adapter, db, dir, opts } = rig(t, { host: { current } })
    const [a, b] = register()
    const c = JSON.parse(db('SELECT data FROM grants', 'host')[0].data)
    host.withdraw(c, a)
    const original = db('SELECT * FROM revoked', 'host')[0]
    if (damage === 'subject')
      db('UPDATE revoked SET subject=?', 'host', JSON.stringify([b.platform, b.stableAccountId]))
    if (damage === 'missing') db('DELETE FROM revoked', 'host')
    if (damage === 'pending') db('UPDATE revoked SET pending=0', 'host')
    await assert.rejects(p.run(a.targetId, 0), /REVOCATION_MISMATCH/)
    await p.close()
    const other = new SimulatedHost(dir, adapter, { clock: () => 100, current })
    const q = new Publisher({ ...opts, host: other })
    t.after(async () => { await q.close(); other.close() })
    assert.throws(() => q.recover(), /REVOCATION_MISMATCH/)
    assert.deepEqual(q.get('demo').targets.map(x => x.stopped), [false, false])
    assert.equal(adapter.hits().length, 0)
    db('DELETE FROM revoked', 'host')
    db('INSERT INTO revoked VALUES(?,?,?)', 'host', original.request, original.subject, original.pending)
    q.recover()
    assert.deepEqual(q.get('demo').targets.map(x => x.stopped), [true, false])
    assert.equal(other.withdrawals().length, 0)
    await q.run(b.targetId, 0)
    assert.deepEqual(adapter.hits().map(hit => hit.targetId), [b.targetId])
  })
}

test('T42 T70 confirmation of one stop cannot silently drop a second stop', async t => {
  const { p, host, register, adapter, db } = rig(t)
  const [a, b] = register()
  const c = JSON.parse(db('SELECT data FROM grants', 'host')[0].data)
  host.withdraw(c, a)
  host.withdraw(c, b)
  db('CREATE TRIGGER other AFTER UPDATE ON revoked WHEN NEW.pending=0 BEGIN UPDATE revoked SET pending=0 WHERE pending=1; END;', 'host')
  assert.throws(() => p.sync(), /REVOCATION_MISMATCH|ACK_SCOPE/)
  assert.equal(host.withdrawals().length, 2)
  db('DROP TRIGGER other', 'host')
  p.recover()
  assert.deepEqual(p.get('demo').targets.map(x => x.stopped), [true, true])
  assert.equal(host.withdrawals().length, 0)
  assert.equal(adapter.hits().length, 0)
})

for (const action of ['cancel', 'withdraw']) {
  test('T09 T13 T27 committed stop interrupts the borrower even if the witness fails ' + action, async t => {
    const entered = Promise.withResolvers(), release = Promise.withResolvers()
    let aborted = 0
    const { p, host, adapter, db } = rig(t, { platform: { async accepted(d, bytes, signal) {
      signal.addEventListener('abort', () => { aborted++ }, { once: true })
      entered.resolve(signal)
      await release.promise
    } } })
    const args = grant(host)
    const [a] = p.confirm(...args).targets
    const task = p.run(a.targetId, 0)
    const signal = await entered.promise
    try {
      db('CREATE TRIGGER skip BEFORE UPDATE ON witness BEGIN SELECT RAISE(IGNORE); END;', 'continuity')
      assert.throws(() => action === 'cancel' ? p.cancel(a.targetId, 1) : p.withdraw(...args, a),
        /WRITE_NOT_CONFIRMED/)
      assert.equal(p.target(a.targetId).stopped, true)
      assert.equal(signal.aborted, true)
    } finally {
      db('DROP TRIGGER skip', 'continuity')
      release.resolve()
      await task
    }
    p.recover()
    assert.equal(aborted, 1)
    assert.equal(p.target(a.targetId).verified, true)
    assert.equal(adapter.hits().length, 1)
  })
}

test('T09 T13 an uncommitted stop cannot interrupt another active operation', async t => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  const { p, register, adapter, db } = rig(t, { platform: { async accepted(d, bytes, signal) {
    entered.resolve(signal)
    await release.promise
  } } })
  const [a] = register()
  const task = p.run(a.targetId, 0)
  const signal = await entered.promise
  try {
    db('CREATE TABLE injection(id TEXT REFERENCES targets(id) DEFERRABLE INITIALLY DEFERRED);' +
      "CREATE TRIGGER skip AFTER INSERT ON decisions BEGIN INSERT INTO injection VALUES('missing'); END;")
    assert.throws(() => p.cancel(a.targetId, 1), /FOREIGN KEY/)
    assert.equal(p.target(a.targetId).stopped, false)
    assert.equal(signal.aborted, false)
  } finally { release.resolve(); await task }
  p.recover()
  assert.equal(p.target(a.targetId).verified, true)
  assert.equal(adapter.hits().length, 1)
})

test('T42 T70 another subject cannot erase an outstanding pause during cleanup', async t => {
  const { host, register, p, db, adapter } = rig(t)
  const [a, b] = register()
  db('CREATE TRIGGER skip BEFORE INSERT ON revoked BEGIN SELECT RAISE(IGNORE); END;', 'host')
  assert.throws(() => host.revoke('demo', a), /WRITE_NOT_CONFIRMED/)
  db('DROP TRIGGER skip', 'host')
  db('CREATE TRIGGER extra AFTER DELETE ON pauses BEGIN DELETE FROM pauses; END;', 'source')
  assert.throws(() => host.revoke('demo', b), /ACK_SCOPE/)
  assert.equal(db('SELECT * FROM pauses', 'source').length, 2)
  db('DROP TRIGGER extra', 'source')
  host.revoke('demo', b)
  assert.equal(db('SELECT * FROM pauses', 'source').length, 1)
  p.recover()
  await assert.rejects(p.run(a.targetId, 0), /HOST_PAUSED/)
  host.revoke('demo', a)
  await assert.rejects(p.run(a.targetId, 0), /REVOKED/)
  assert.equal(adapter.hits().length, 0)
})

test('T55 T60 a retained copy is locked until the sender acknowledges the exact event', async t => {
  const { adapter, db, p, register } = rig(t)
  const [a] = register()
  const ack = adapter.acknowledge.bind(adapter)
  let checked = 0
  adapter.acknowledge = e => {
    assert.throws(() => db('DELETE FROM inbox', 'source'), /locked/)
    assert.equal(db('SELECT event FROM inbox', 'source')[0].event, e.eventId)
    checked++
    ack(e)
  }
  assert.equal((await p.run(a.targetId, 0)).target.verified, true)
  assert.equal(checked, 1)
})

test('T42 T63 a missing revocation seal cannot be rebuilt from a modified row', async t => {
  const { host, p, register, db, adapter } = rig(t)
  const [a, b] = register()
  host.revoke('demo', a)
  const saved = db('SELECT * FROM revocation_seals', 'host')[0]
  db('DELETE FROM revocation_seals', 'host')
  assert.throws(() => host.revoke('demo', b), /REVOCATION_MISMATCH/)
  assert.equal(db('SELECT * FROM revoked', 'host').length, 1)
  assert.equal(db('SELECT * FROM revocation_seals', 'host').length, 0)
  db('INSERT INTO revocation_seals VALUES(?,?,?)', 'host', saved.request, saved.seal, saved.pending)
  host.revoke('demo', b)
  p.recover()
  await assert.rejects(p.run(a.targetId, 0), /REVOKED/)
  assert.equal(adapter.hits().length, 0)
})

for (const method of ['synchronize', 'withdrawals', 'inbox']) {
  test('T38 T55 T58 recovery cannot complete with an asynchronous host ' + method, async t => {
    const { p, host, register, adapter } = rig(t)
    const [a] = register()
    const gate = Promise.withResolvers()
    const original = host[method]
    host[method] = () => gate.promise
    try {
      assert.throws(() => p.recover(), e => e.message === 'ASYNC_PORT' && e.cause === gate.promise)
      await assert.rejects(p.run(a.targetId, 0), /RECOVERY_REQUIRED/)
      assert.equal(adapter.hits().length, 0)
    } finally {
      gate.resolve()
      host[method] = original
    }
    p.recover()
    assert.equal((await p.run(a.targetId, 0)).target.verified, true)
  })
}

for (const method of ['withdraw', 'confirmStop']) {
  test('T42 T63 unfinished host ' + method + ' cannot report withdrawal success', async t => {
    const { p, host, adapter } = rig(t)
    const args = grant(host)
    const [a, b] = p.confirm(...args).targets
    const gate = Promise.withResolvers()
    const original = host[method]
    host[method] = () => gate.promise
    try {
      assert.throws(() => p.withdraw(...args, a), /ASYNC_PORT/)
      assert.equal(p.target(a.targetId).stopped, method === 'confirmStop')
      await assert.rejects(p.run(b.targetId, 0), /RECOVERY_REQUIRED/)
    } finally {
      host[method] = original
      gate.resolve()
    }
    p.withdraw(...args, a)
    p.recover()
    assert.equal(p.target(a.targetId).stopped, true)
    assert.equal(adapter.hits().length, 0)
  })
}

for (const side of ['host', 'sender']) {
  test('T55 T59 rejected async acknowledgement keeps its cause and supports replay ' + side, async t => {
    const { p, host, register, adapter } = rig(t)
    const [a, b] = register()
    const port = side === 'host' ? host : adapter
    const original = port.acknowledge
    const cause = Error('ack unavailable')
    port.acknowledge = async () => { throw cause }
    const error = await p.run(a.targetId, 0).catch(error => error)
    assert.equal(error.message, 'ASYNC_PORT')
    await assert.rejects(error.cause, e => e === cause)
    assert.equal(p.target(a.targetId).verified, side === 'host')
    await assert.rejects(p.run(b.targetId, 0), /RECOVERY_REQUIRED/)
    port.acknowledge = original
    p.recover()
    assert.equal(p.get('demo').verified, 1)
    assert.equal(p.target(a.targetId).observations.length, 1)
    assert.equal(adapter.hits().length, 1)
  })
}

test('T38 T41 a thenable identity check blocks the final dispatch with its original cause', async t => {
  let armed = false
  const { p, register, adapter } = rig(t, { engine: { checkpoint(stage) { armed = stage === 'PERMITTED' } } })
  const [a] = register()
  const failure = Error('identity source disconnected')
  adapter.checkIdentity = target => armed ? { then(resolve, reject) { reject(failure) } } : target.stableAccountId
  const error = await p.run(a.targetId, 0).catch(e => e)
  assert.equal(error.message, 'ASYNC_PORT')
  await assert.rejects(error.cause, e => e === failure)
  assert.equal(adapter.hits().length, 0)
  assert.equal(p.target(a.targetId).state, 'UNKNOWN')
})

for (const timing of ['throw', 'reject']) {
  test('T07 T09 lookup records the receipt despite a later ' + timing, async t => {
    const { p, adapter, register } = rig(t, { platform: { lost: () => true } })
    const [a] = register()
    await assert.rejects(p.run(a.targetId, 0), /RESPONSE_LOST/)
    const previous = p.target(a.targetId)
    const received = event(previous)
    const failure = Error('lookup response lost')
    adapter.lookup = () => {
      adapter.emit(received)
      if (timing === 'throw') throw failure
      return Promise.reject(failure)
    }
    await assert.rejects(p.reconcile(a.targetId), e => e === failure)
    const latest = p.target(a.targetId)
    assert.equal(latest.verified, true)
    assert.equal(latest.observations[0].eventId, received.eventId)
    assert.equal(adapter.pending().length, 0)
    assert.equal(adapter.hits().length, 1)
  })
}

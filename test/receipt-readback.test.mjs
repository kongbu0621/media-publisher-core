import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { digest } from '@kongbu0621/media-platform-specs'
import { event, follow, rig } from './support.mjs'

for (const fault of ['lost pair', 'changed prior pair', 'reordered polls']) {
  test('T08 T13 T64 T69 batch readback protects ' + fault, async t => {
    const { p, register, adapter, host } = rig(t, { platform: { lost: () => true } })
    const [a] = register()
    await assert.rejects(p.run(a.targetId, 0), /RESPONSE_LOST/)
    const target = p.target(a.targetId)
    const poll = (revision, workId = null) => event(target, {
      status: 'UNKNOWN', visibility: null, workId, revision
    })
    const evidence = poll(1, 'work')
    const events = [poll(5), evidence, poll(2)]
    const split = fault === 'changed prior pair' ? 2 : 0
    if (split) {
      adapter.emitBatch(events.slice(0, split))
      p.sync()
    }
    const before = p.target(a.targetId)
    adapter.emitBatch(events.slice(split))

    // Fail between individual insert checks and the independent batch read.
    // The selected outcome and both copies of each surviving binding agree.
    const prepare = DatabaseSync.prototype.prepare
    let injected = false
    const monitor = t.mock.method(DatabaseSync.prototype, 'prepare', function (sql) {
      if (!injected && sql.includes('FROM targets WHERE id=?') &&
        prepare.call(this, 'SELECT count(*) n FROM observations').get().n === events.length) {
        injected = true
        const run = (query, ...args) => prepare.call(this, query).run(...args)
        if (fault === 'lost pair') {
          run('DELETE FROM observations WHERE event=?', evidence.eventId)
          run('DELETE FROM observation_bindings WHERE event=?', evidence.eventId)
        } else if (fault === 'changed prior pair') {
          const changed = { ...evidence, workId: null }
          run('UPDATE observations SET body=?, work=NULL, seal=? WHERE event=?',
            JSON.stringify(changed), digest(changed), evidence.eventId)
          run('UPDATE observation_bindings SET work=NULL, seal=? WHERE event=?',
            digest(changed), evidence.eventId)
        } else {
          run('UPDATE observations SET rowid=rowid+10 WHERE event=?', evidence.eventId)
        }
      }
      return prepare.call(this, sql)
    })
    try { assert.throws(() => p.sync(), /OBSERVATION_MISMATCH/) } finally { monitor.mock.restore() }
    assert.equal(injected, true)
    assert.deepEqual(host.inbox(), events.slice(split))
    assert.deepEqual(p.target(a.targetId), before)
    p.recover()
    assert.deepEqual(host.inbox(), [])
    assert.deepEqual(p.target(a.targetId).observations, events)
    adapter.emit(event(target, { status: 'REJECTED', workId: null, visibility: null, revision: 6 }))
    p.sync()
    const after = p.target(a.targetId)
    assert.equal(after.disputed, true)
    p.cancel(a.targetId, after.version)
    assert.throws(() => register(follow(p.target(a.targetId)), 'next'), /WORK_PROTECTED/)
    assert.equal(adapter.hits().length, 1)
  })
}

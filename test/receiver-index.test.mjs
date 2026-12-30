import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { SimulatedPlatform } from '../dist/simulation.js'
import { directory, sql } from './support.mjs'

test('receiver v2 pending indexes upgrade atomically, preserve progress and support both read orders', t => {
  const path = directory(t)
  const db = query => sql(path, query, 'receiver')
  const a = new SimulatedPlatform(path, { initialize: true })
  const previous = a.progress()
  a.close()
  db('DROP INDEX receiver_pending; DROP INDEX receiver_pending_rows; CREATE TABLE receiver_pending_rows(n INTEGER)')
  assert.throws(() => new SimulatedPlatform(path), /receiver_pending_rows/)
  assert.equal(db("SELECT name FROM sqlite_schema WHERE name='receiver_pending'").length, 0)
  db('DROP TABLE receiver_pending_rows')
  const b = new SimulatedPlatform(path)
  t.after(() => b.close())
  assert.deepEqual(b.progress(), previous)
  for (const order of ['event', 'rowid']) {
    const plan = db('EXPLAIN QUERY PLAN SELECT * FROM events WHERE pending=1 ORDER BY ' + order)
    assert.match(plan[0].detail, /SEARCH events USING INDEX receiver_pending/)
    assert.equal(plan.length, 1)
  }
})

for (const spec of ['hits(id)', 'events(event) WHERE pending=1', 'events(pending) WHERE pending=0', 'events(pending)']) {
  test('receiver rejects incompatible receiver_pending_rows on ' + spec, t => {
    const path = directory(t)
    const db = query => sql(path, query, 'receiver')
    const adapter = new SimulatedPlatform(path, { initialize: true })
    const stamp = adapter.progress()
    adapter.close()
    db('DROP INDEX receiver_pending; DROP INDEX receiver_pending_rows; CREATE INDEX receiver_pending_rows ON ' + spec)
    assert.throws(() => new SimulatedPlatform(path), /INVALID_RECEIVER_INDEX receiver_pending_rows/)
    assert.deepEqual(db("SELECT name FROM sqlite_schema WHERE name='receiver_pending'"), [])
    // Both names may already exist. A name count cannot prove correctness.
    db('CREATE INDEX receiver_pending ON events(pending,event) WHERE pending=1')
    assert.throws(() => new SimulatedPlatform(path), /INVALID_RECEIVER_INDEX receiver_pending_rows/)
    db('DROP INDEX receiver_pending_rows')
    const repaired = new SimulatedPlatform(path)
    try { assert.equal(repaired.progress(), stamp) } finally { repaired.close() }
    const lock = new DatabaseSync(join(path, 'receiver.sqlite'))
    try {
      lock.exec('BEGIN IMMEDIATE')
      // Reopening an already upgraded store must not acquire a writer.
      new SimulatedPlatform(path).close()
    } finally { lock.close() }
  })
}

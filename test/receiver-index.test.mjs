import { test } from 'node:test'
import assert from 'node:assert/strict'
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

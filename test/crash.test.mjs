import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fork, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { once } from 'node:events'
import { directory, sql } from './support.mjs'
const worker = fileURLToPath(new URL('./worker.mjs', import.meta.url))
const epoch = randomUUID()
function run(dir, mode, crash = false) {
  const r = spawnSync(process.execPath, [worker, dir, mode, epoch], { encoding: 'utf8', timeout: 15000 })
  assert.ifError(r.error)
  if (crash) assert.equal(r.signal, 'SIGKILL', r.stderr)
  else assert.equal(r.status, 0, r.stderr)
  if (r.stdout) return JSON.parse(r.stdout)
}
function check(dir, permits, hits) {
  const a = sql(dir, 'SELECT id,op FROM actions ORDER BY rowid')
  const p = sql(dir, 'SELECT op FROM permits ORDER BY rowid')
  const h = sql(dir, 'SELECT op,id FROM hits ORDER BY seq', 'receiver')
  assert.equal(p.length, permits)
  assert.equal(h.length, hits)
  assert.deepEqual(p.map(x => x.op), a.slice(0, permits).map(x => x.op))
  assert.deepEqual(h.map(x => [x.op, x.id]), a.slice(0, hits).map(x => [x.op, x.id]))
  assert.equal(new Set(h.map(x => x.id)).size, hits)
}
for (const [point, permits, hits, before, after] of [
  ['before', 1, 1, 'QUEUED', 'PUBLISHED'], ['INTENT', 1, 1, 'IN_FLIGHT', 'UNKNOWN'],
  ['witness', 2, 1, 'IN_FLIGHT', 'UNKNOWN'],
  ['PERMITTED', 2, 1, 'IN_FLIGHT', 'UNKNOWN'], ['received', 2, 2, 'IN_FLIGHT', 'UNKNOWN'],
  ['RETAINED', 2, 2, 'IN_FLIGHT', 'PUBLISHED'], ['STAGED', 2, 2, 'IN_FLIGHT', 'PUBLISHED'],
  ['ACK', 2, 2, 'PUBLISHED', 'PUBLISHED'],
  ...['receiver', 'source', 'host'].map(role => ['progress-' + role, 2, 2, 'IN_FLIGHT', 'PUBLISHED'])
]) test('T06 T07 T35 T54 T59 SIGKILL at ' + point, t => {
  const dir = directory(t)
  run(dir, point, true)
  check(dir, permits, hits)
  const states = sql(dir, 'SELECT state FROM targets ORDER BY rowid')
  assert.deepEqual(states.map(x => x.state), ['PUBLISHED', before])
  for (let i = 1; i <= 4; i++) {
    const last = i === 4 || point === 'before'
    assert.deepEqual(run(dir, last ? 'resolve' : 'resume'), ['PUBLISHED', last && point === 'received' ? 'PUBLISHED' : after])
    check(dir, point === 'INTENT' ? 1 : 2, point === 'before' ? 2 : hits)
    const stamps = sql(dir, 'SELECT * FROM witness', 'simulation-progress')
    assert.equal(stamps.length, 3)
    for (const row of stamps)
      assert.equal(sql(dir, 'SELECT current FROM continuity', row.singleton)[0].current, row.stamp)
    const proofs = sql(dir, 'SELECT op FROM proofs')
    assert.equal(proofs.length, after === 'PUBLISHED' || last && point === 'received' ? 2 : 1)
    assert.equal(sql(dir, 'SELECT * FROM observations').length, proofs.length)
    assert.deepEqual(sql(dir, 'SELECT * FROM observation_bindings ORDER BY event'),
      sql(dir, 'SELECT event,id,op,subject,work,seal FROM observations ORDER BY event'))
  }
})
test('T13 T21 T43 T47 independent reader and contender cannot recover a live owner', async t => {
  const dir = directory(t)
  const child = fork(worker, [dir, 'hold', epoch])
  t.after(() => { if (child.exitCode === null) child.kill('SIGKILL') })
  const exited = once(child, 'exit')
  assert.equal((await Promise.race([once(child, 'message'), exited]))[0], 'held')
  run(dir, 'contend')
  check(dir, 2, 1)
  child.send('release')
  assert.deepEqual(await exited, [0, null])
  check(dir, 2, 2)
})

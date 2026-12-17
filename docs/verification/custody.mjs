// Independent, finite two-owner model. Bit 0/1 are distinct subjects or
// originals. There is no imported product state or persistence code.
import assert from 'node:assert/strict'

const prefix = ['intent','pin','reverse','paired','receiver','ready']
const actors = ['A','B']
const start = { phase:0, owner:'', queued:0, stopped:0, pending:0, observed:0, sent:0, term:false }
const seen = new Set(), todo = [start], reached = new Set()
let edges = 0, refusals = 0
for (const s of todo) {
  const key = JSON.stringify(s)
  if (seen.has(key)) continue
  seen.add(key)
  assert.ok(!s.term || s.phase === prefix.length)
  assert.equal(s.sent, s.pending | s.observed)
  if (s.term && s.sent === 3 && s.observed === 3 && s.stopped === 3 && !s.queued) reached.add('settled')
  const add = change => { edges++; todo.push({...s,...change}) }
  if (s.term) add({term:false})
  for (const actor of actors) {
    if (s.owner && s.owner !== actor) { refusals++; continue }
    if (s.phase < prefix.length) {
      reached.add(prefix[s.phase])
      add({ owner:actor, phase:s.phase+1 })
      continue
    }
    if (!s.queued && !s.pending) add({term:true})
    for (const bit of [1,2]) {
      if (s.term && !((s.queued|s.stopped|s.sent)&bit))
        add({sent:s.sent|bit,pending:s.pending|bit})
      if (!(s.queued&bit)) add({queued:s.queued|bit})
      if (s.queued&bit) {
        add({stopped:s.stopped|bit})
        if (s.stopped&bit) add({queued:s.queued^bit})
      }
      if (s.pending&bit) {
        add({observed:s.observed|bit})
        if (s.observed&bit) add({pending:s.pending^bit})
      }
    }
  }
}
assert.deepEqual(reached,new Set([...prefix,'settled']))
assert.ok(refusals > 0)
// Compare the implementation-independent safety specification with a
// staged gate. Interrupted writes are prefixes, never multi-file commits.
let cases = 0, allowed = 0
const killed = new Set()
for (const phase of [0,1,2,3,4,5,6])
for (const owner of actors) for (const receiver of actors) for (const source of actors)
for (const queued of [0,1,2,3]) for (const shown of [0,1,2,3])
for (const original of [1,2]) for (const requested of [0,1,2])
for (const ack of [0,1,2]) {
  const safe = phase === 6 && owner+receiver+source === 'AAA' && shown === queued &&
    requested === original && ack === original && !!(queued&original)
  const checks = [phase >= prefix.length, owner === 'A', receiver === 'A', source === 'A',
    !(shown ^ queued), !!(shown & original), requested === original, ack === requested]
  assert.equal(checks.every(Boolean),safe)
  if (safe) allowed++
  else checks.forEach((_,i) => { if (checks.every((v,j) => i === j || v)) killed.add(i) })
  cases++
}
assert.ok(allowed > 0)
assert.equal(killed.size,8)
console.log({states:seen.size, edges, refusals, cases, allowed, deletedChecksDetected:killed.size})

// Independent design model. No imports from the engine, storage or adapters.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const spec = readFileSync(new URL('../AUTHORITY.md', import.meta.url), 'utf8')
const dimensions = Array.from(spec.matchAll(/^\| D(\d\d) /gm), m => Number(m[1]))
assert.deepEqual(dimensions, Array.from({length:12}, (_,i) => i+1))
const initial = Object.freeze({
  owner: 0, foreign: false, phase: 'queued', sent: 0, expired: false,
  withdrawn: false, pending: false, stopped: false, q: 'none',
  original: false, visible: false, recorded: false, acknowledged: false,
  crashed:false, late:false, query: false, pause: false, term: false
})

// A phase change is a durable effect except for the two live borrows and
// term. A crash can happen on either side of every edge.
function* next(s, fault) {
  const write = !s.expired && !s.withdrawn && !s.stopped
  const active = s.owner === 2 && !s.foreign
  const live = active && s.term && !s.pause
  const read = !s.pending && (s.q === 'new' || (s.q === 'none' && !s.expired && !s.withdrawn))
  if (!s.foreign && !s.owner) yield ['pin', {owner:1}]
  if (!s.foreign && s.owner === 1) yield ['pair', {owner:2}]
  if (!s.foreign) yield ['wrong directory', {foreign:true,term:false,query:false}]
  if (s.foreign) {
    yield ['return', {foreign:false}]
    if (fault === 'wrong ack' && s.pending) yield ['foreign ack', {pending:false}]
    if (fault === 'empty ledger' && s.sent) yield ['register elsewhere', {sent:s.sent+1}]
    return
  }
  if (!s.expired) yield ['expire', {expired:true}]
  if (!s.pause && !s.withdrawn) yield ['pause', {pause:true}]
  if (!s.withdrawn || s.q === 'new') yield ['withdraw', {
    pending:true, withdrawn:true, pause:false, q:s.q === 'none' ? 'none' : 'closed'
  }]
  if (active && s.pending) {
    if (!s.stopped) yield ['stop', {stopped:true}]
    if (s.stopped || fault === 'early ack') yield ['ack stop', {pending:false}]
  }
  if (active && !s.stopped) yield ['cancel', {stopped:true}]
  if (active && !s.term && !s.pending) yield ['recover', {term:true,
    phase:['dispatch','permit','intent'].includes(s.phase) ? 'unknown' : s.phase}]
  if (s.term) yield ['crash', {crashed:s.original || s.pending,term:false,query:false}]
  if (live && (write || (fault === 'query writes' && s.q === 'new'))) {
    if (s.q === 'new' && !write && fault === 'query writes') yield ['dispatch',{phase:'dispatch'}]
    if (s.phase === 'queued') yield ['claim', {phase:'intent'}]
    if (s.phase === 'intent') yield ['permit', {phase:'permit'}]
    if (s.phase === 'permit') yield ['dispatch', {phase:'dispatch'}]
    if (s.phase === 'unknown' && fault === 'resend') yield ['replay', {phase:'dispatch'}]
  }
  if (live && s.phase === 'dispatch' && (write || fault === 'stale')) {
    for (const visible of [true,false]) yield [visible ? 'receive' : 'lost reply',
      {phase:'unknown',sent:s.sent+1,original:true,visible}]
  }
  if (active && s.original && !s.recorded && !s.pending && s.q === 'none')
    yield ['read grant', {q:'new'}]
  if (s.q === 'new') yield ['read revoked', {q:'closed'}]
  if (live && s.original && !s.recorded && !s.query && read) yield ['query', {query:true}]
  if (live && s.query && (read || fault === 'cached query'))
    yield ['lookup', {visible:true,query:false}]
  if (active && s.original && !s.visible) yield ['late observation', {late:true,visible:true}]
  if (active && s.visible && !s.recorded) yield ['record', {recorded:true}]
  if (active && s.visible && !s.acknowledged && (s.recorded || fault === 'lost receipt'))
    yield ['ack receipt', {acknowledged:true}]
}

function violation(s, action, t) {
  if (t.sent > 1) return 'duplicate'
  if (s.pending && !t.pending && (s.foreign || !s.stopped || s.owner !== 2)) return 'unowned stop'
  if (t.acknowledged && !t.recorded) return 'evidence lost'
  if (t.recorded && !t.original) return 'false proof'
  if (t.term && t.owner !== 2) return 'unpaired'
  if (action === 'replay') return 'permit reused'
  if (['claim','permit','dispatch','receive','lost reply'].includes(action) &&
    (s.expired || s.withdrawn || s.stopped || s.pause || s.foreign || !s.term)) return 'forbidden write'
  if (action === 'lookup' && (s.q === 'closed' || s.pending ||
    (s.q !== 'new' && (s.withdrawn || s.expired)))) return 'forbidden query'
  if (s.sent && t.sent < s.sent) return 'lost effect'
}

function explore(fault) {
  const nodes = [{s:initial,path:[]}]
  const seen = new Set([JSON.stringify(initial)])
  const examples = new Map()
  let edges = 0
  for (const {s,path} of nodes) {
    for (const [action,patch] of next(s,fault)) {
      const t = {...s,...patch}
      const trace = [...path,action]
      edges++
      const bad = violation(s,action,t)
      if (bad) return {fault,bad,trace}
      const save = k => { if (!examples.has(k)) examples.set(k,trace) }
      if (action === 'lookup' && s.withdrawn && !s.visible) save('withdrawn lookup')
      if (action === 'lookup' && s.expired && !s.withdrawn && !s.visible) save('expired lookup')
      if (action === 'record' && s.stopped && s.withdrawn && s.late) save('passive')
      if (action === 'ack stop' && s.crashed) save('stop recovery')
      if (action === 'ack receipt' && s.crashed && path.indexOf('crash') > path.indexOf('dispatch')) save('receipt recovery')
      if (action === 'lookup' && s.stopped && !s.withdrawn && s.q === 'none') save('cancel lookup')
      const key = JSON.stringify(t)
      if (!seen.has(key)) { seen.add(key); nodes.push({s:t,path:trace}) }
    }
  }
  assert.equal(examples.size,6)
  return {states:seen.size,edges,witnesses:Object.fromEntries(examples)}
}

const normal = explore()
assert.ok(!normal.bad && normal.states > 100)
console.log(JSON.stringify(normal))
for (const fault of ['wrong ack','empty ledger','early ack','stale','query writes','cached query','lost receipt','resend']) {
  const result = explore(fault)
  assert.ok(result.bad, fault)
  console.log(JSON.stringify(result))
}

// Different representations. Enumerate all subsets of missing prerequisites
// once, then compare a routing policy with a matrix of independent vetoes.
const names = ['pair','term','live','identity','supervisor','capability','clean','original',
  'publish','read','scope','switched','withdrawn','pending','stopped','receipt']
const shared = ['pair','term','live','identity','supervisor','capability','clean']
const requirements = {
  publish:[...shared,'publish','!stopped','!withdrawn','!pending'],
  handoff:[...shared,'publish','!stopped','!withdrawn','!pending'],
  legacy:[...shared,'original','publish','!switched','!withdrawn','!pending'],
  lookup:[...shared,'original','read','scope','switched','!pending'],
  observe:['pair','receipt','original']
}
function route(kind,b) {
  if (!b.pair) return false
  if (kind === 'observe') return b.original && b.receipt
  if (b.pending || !b.clean || !b.term || !b.live || !b.identity || !b.capability || !b.supervisor) return false
  if (kind === 'lookup') return b.switched && b.original && b.scope && b.read
  if (!b.publish || b.withdrawn) return false
  return kind === 'legacy' ? b.original && !b.switched : !b.stopped
}
let cases=0
const permits = Object.fromEntries(Object.keys(requirements).map(k=>[k,0]))
for (let i=0;i<2**names.length;i++) {
  const b = Object.fromEntries(names.map((name,j)=>[name,!!(i & 2**j)]))
  for (const [kind,required] of Object.entries(requirements)) {
    const expected = required.every(x=>x[0] === '!' ? !b[x.slice(1)] : b[x])
    const result = route(kind,b)
    assert.equal(result,expected,kind+' '+i)
    if (result) permits[kind]++
    cases++
  }
}
assert.ok(Object.values(permits).every(n=>n>0))
console.log({dimensions:dimensions.length,cases,permits})

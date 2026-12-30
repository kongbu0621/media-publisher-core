import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Publisher } from '../dist/engine.js'
import { input } from '../examples/local.mjs'
import { event, rig, withRemoteDraft } from './support.mjs'

function objectReceipt(upload, revision) {
  return event(upload, {
    status: upload.state, object: upload.objects.at(-1), workId: null, visibility: null, revision
  })
}
function denial(upload, revision, status = 'REJECTED') {
  return event(upload, { status, workId: null, visibility: null, revision })
}

async function staged(t, stage = 'UPLOAD') {
  const r = rig(t)
  const data = input()
  const first = data.targets[0]
  first.mode = 'STAGED'
  if (stage === 'DRAFT') withRemoteDraft(first)
  if (stage === 'UPLOAD_PART') first.parts = [[50, 50], []]
  const [a] = r.register(data)
  const send = async x => (await r.p.run(x.targetId, x.version)).target
  let upload = await send(a)
  while (upload.operations.at(-1).action.step !== stage) upload = await send(upload)
  return { ...r, upload, send }
}

// A receipt that only corroborates an earlier step must not roll the
// current projection back or consume the version of an unrelated action.
for (const timing of ['before', 'after', 'batch', 'restart']) {
  test('T08 T14 T20 stale denial of corroborated upload preserves publication ' + timing, async t => {
    const { p, opts, adapter, upload, send } = await staged(t)
    const id = upload.targetId
    const proof = objectReceipt(upload, 5)
    const stale = denial(upload, 2)
    function renew() {
      adapter.emit(proof)
      p.sync()
    }
    if (timing === 'before') renew()
    const done = await send(await send(p.target(id)))
    assert.equal(done.verified, true)
    if (timing === 'after' || timing === 'restart') renew()
    let owner = p
    if (timing === 'restart') {
      await p.close()
      owner = new Publisher(opts)
      t.after(() => owner.close())
      owner.recover()
    }
    adapter.emitBatch(timing === 'batch' ? [proof, stale] : [stale])
    owner.sync()
    const current = owner.target(id)
    assert.equal(owner.get('demo').matched, 1)
    assert.equal(current.disputed, false)
    assert.equal(current.version, done.version)
    assert.deepEqual(current.operations, done.operations)
    assert.deepEqual(current.observations.filter(e => e.operationId === proof.operationId).slice(-2), [proof, stale])
    assert.equal(adapter.hits().length, 3)
  })
}

for (const stage of ['UPLOAD_PART', 'DRAFT']) {
  test('T08 T15 T20 keep the highest comparable object revision for ' + stage, async t => {
    const { p, adapter, upload, send } = await staged(t, stage)
    const current = await send(upload)
    const events = [9, null, 4].map(n => objectReceipt(upload, n))
    events.push(denial(upload, 8, 'NOT_SENT'))
    adapter.emitBatch(events)
    p.sync()
    const after = p.target(upload.targetId)
    assert.equal(after.disputed, false)
    assert.deepEqual(after.operations, current.operations)
    assert.deepEqual(after.observations.slice(-4), events)
    assert.equal(adapter.hits().length, current.operations.length)
  })
}

for (const revision of [null, 5, 6]) {
  test('T08 T14 T20 comparable proof cannot erase a conflicting denial ' + revision, async t => {
    const { p, adapter, upload, send } = await staged(t)
    const done = await send(await send(upload))
    const late = [objectReceipt(upload, 5), denial(upload, revision)]
    adapter.emitBatch(late)
    p.sync()
    const current = p.target(upload.targetId)
    assert.equal(current.disputed, true)
    assert.equal(current.verified, false)
    assert.deepEqual(current.operations, done.operations)
    assert.deepEqual(current.observations.slice(-2), late)
    assert.equal(adapter.hits().length, 3)
  })
}

test('T08 T20 higher revision of another object cannot settle this action', async t => {
  const { p, adapter, upload, send } = await staged(t)
  const cover = await send(upload)
  adapter.emitBatch([objectReceipt(cover, 5), denial(upload, 2)])
  p.sync()
  assert.equal(p.target(upload.targetId).disputed, true)
  assert.equal(adapter.hits().length, 2)
})

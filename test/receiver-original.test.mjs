import assert from 'node:assert/strict'
import { test } from 'node:test'
import { input } from '../examples/local.mjs'
import { rig } from './support.mjs'

// Indexed columns and sealed receipts still match. Only the original
// delivery body differs. A lookup must not publish or requeue this result.
for (const field of ['targetId', 'stableAccountId', 'contentDigest', 'title', 'malformed', 'part', 'handoff']) {
  test('T08 T17 T55 T60 lookup requires original delivery ' + field, async t => {
    const part = field === 'part'
    const manual = field === 'handoff'
    const { p, adapter, register, db } = rig(t, {
      platform: { lost: d => !part || d.action.partId === 2 }
    })
    const plan = input()
    if (manual) plan.targets[0].mode = 'MANUAL'
    if (part) Object.assign(plan.targets[0], { mode: 'STAGED', parts: [[50, 50], []] })
    const [{ targetId: id }] = register(plan)
    if (manual) await p.beginHandoff(id, 0)
    else {
      if (part) await p.run(id, 0)
      await assert.rejects(p.run(id, p.target(id).version), /RESPONSE_LOST/)
      if (field === 'title') p.cancel(id, p.target(id).version)
    }
    const before = p.target(id)
    const mark = adapter.progress()
    const [row] = db('SELECT seq,data FROM hits ORDER BY seq DESC LIMIT 1', 'receiver')
    const update = data => db('UPDATE hits SET data=? WHERE seq=?', 'receiver', data, row.seq)
    const changed = JSON.parse(row.data)
    if (part) changed.objects[0].remoteId = 'unrelated'
    else if (manual) changed.operationId = 'unrelated'
    else if (field === 'title') changed.target.input.fields.title = 'changed'
    else if (field !== 'malformed') changed[field] = '0'.repeat(64)
    update(field === 'malformed' ? '{' : JSON.stringify(changed))
    await assert.rejects(p.reconcile(id), /LOOKUP_MISMATCH/)
    assert.equal(adapter.progress(), mark)
    assert.deepEqual(adapter.pending(), [])
    assert.deepEqual(p.target(id), before)

    // Equivalent JSON with different key ordering is still recoverable.
    update(JSON.stringify(Object.fromEntries(Object.entries(JSON.parse(row.data)).reverse())))
    const recovered = (await p.reconcile(id)).target
    assert.equal(recovered.state, manual ? 'HANDOFF' : part ? 'UPLOADED' : 'PUBLISHED')
    assert.equal(adapter.hits().length, part ? 2 : 1)
  })
}

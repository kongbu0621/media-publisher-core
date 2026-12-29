import assert from 'node:assert/strict'
import { test } from 'node:test'
import { plan as preview } from '../dist/index.js'
import { createPlan } from '../dist/engine.js'
import { checkWindow, requireCurrentWrite } from '../dist/execution.js'
import { input } from '../examples/local.mjs'
import { rig, withRemoteDraft } from './support.mjs'

test('T15 draft intent and requested actions must agree in a staged plan', () => {
  for (const edit of [
    t => { t.capabilities.requested = ['UPLOAD'] },
    t => { t.capabilities.requested = ['UPLOAD', 'SUBMIT'] },
    t => { delete t.draft },
    t => { t.draft = false },
    t => { t.mode = 'DIRECT' },
    t => { t.mode = 'MANUAL' },
  ]) {
    const data = input()
    withRemoteDraft(data.targets[0])
    edit(data.targets[0])
    assert.throws(() => createPlan(data), /DRAFT_SCOPE_MISMATCH/)
  }
  for (const requested of [['DRAFT'], ['UPLOAD', 'SUBMIT', 'DRAFT'], ['UPLOAD', 'DRAFT', 'DRAFT']]) {
    const data = input()
    withRemoteDraft(data.targets[0])
    data.targets[0].capabilities.requested = requested
    assert.throws(() => createPlan(data), /UNSUPPORTED_PREVIEW_SCOPE/)
  }
})

test('T15 missing or denied draft evidence blocks approval before any upload', t => {
  const { register, adapter } = rig(t)
  for (const result of ['UNRESOLVED', 'BLOCK']) {
    const data = input()
    const first = data.targets[0]
    withRemoteDraft(first)
    if (result === 'BLOCK') first.capabilities.account.supports.DRAFT = 'UNSUPPORTED'
    else delete first.capabilities.adapter.supports.DRAFT
    const plan = createPlan(data)
    assert.equal(plan.state, 'BLOCKED')
    assert.equal(plan.targets[0].decision.actions.DRAFT, result)
    assert.equal(plan.targets[0].decision.actions.SUBMIT, 'ALLOW')
    assert.equal(plan.targets[1].decision.state, 'ALLOW')
    assert.throws(() => register(data), /UNAPPROVABLE_PLAN/)
  }
  assert.equal(adapter.hits().length, 0)
})

test('T15 draft write checks isolate each target and preserve query access', () => {
  const data = input()
  withRemoteDraft(data.targets[0])
  for (const change of [
    a => { a.input.capabilities.requested.splice(1, 1) },
    a => { delete a.decision.actions.DRAFT },
    a => { a.decision.actions.DRAFT = 'BLOCK' },
  ]) {
    const plan = structuredClone(createPlan(data))
    const [a, b] = plan.targets
    const c = { plan, approval: { startsAt: 100, expiresAt: 200 } }
    requireCurrentWrite(c, [a, b])
    change(a)
    assert.throws(() => requireCurrentWrite(c, [a]), /DRAFT_RECHECK_REQUIRED/)
    assert.throws(() => checkWindow(c, [a], 100, false), /DRAFT_RECHECK_REQUIRED/)
    checkWindow(c, [a], 100, true)
    requireCurrentWrite(c, [b])
  }
})

test('T15 evidence expiring after upload prevents draft creation at the boundary', async t => {
  let now = 100
  const { register, p, adapter } = rig(t, { host: { clock: () => now } })
  const data = input()
  withRemoteDraft(data.targets[0])
  data.targets[0].capabilities.account.expiresAt = 101
  let [s] = register(data)
  for (let i = 0; i < 2; i++) s = (await p.run(s.targetId, s.version)).target
  now = 101
  await assert.rejects(p.run(s.targetId, s.version), /EXPIRED_EVIDENCE/)
  assert.deepEqual(adapter.hits().map(hit => hit.action.step), ['UPLOAD', 'UPLOAD'])
})

test('T15 preview and execution agree on draft-only delivery without final submit', async t => {
  const { register, p, adapter } = rig(t)
  const data = input()
  data.targets.length = 1
  const target = data.targets[0]
  withRemoteDraft(target)
  const { profile, capabilities, fields, cover } = target
  const steps = () => preview({ ...data, targets: [{ profile, capabilities, fields, cover }] }).targets[0].steps
  assert.deepEqual(steps(), ['UPLOAD_VIDEO', 'UPLOAD_COVER', 'DRAFT', 'FINAL_SUBMIT'])
  capabilities.requested.pop()
  capabilities.account.supports.SUBMIT = 'UNSUPPORTED'
  assert.deepEqual(steps(), ['UPLOAD_VIDEO', 'UPLOAD_COVER', 'DRAFT'])
  let [s] = register(data)
  for (const state of ['UPLOADED', 'UPLOADED', 'DRAFTED']) {
    s = (await p.run(s.targetId, s.version)).target
    assert.equal(s.state, state)
    assert.equal(s.verified, false)
  }
  assert.equal(s.next, 'NONE')
  assert.deepEqual(adapter.hits().map(hit => hit.action.step), ['UPLOAD', 'UPLOAD', 'DRAFT'])
})

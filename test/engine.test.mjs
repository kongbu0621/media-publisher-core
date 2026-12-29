import { test } from 'node:test'
import assert from 'node:assert/strict'
import { input, asset } from '../examples/local.mjs'
import { plan as preview } from '../dist/index.js'
import { approvalFor, createPlan, Publisher } from '../dist/engine.js'
import { SimulatedHost } from '../dist/simulation.js'
import { event, follow, grant, rig, withRemoteDraft } from './support.mjs'

test('T01 T03 local text preview can omit visibility but delivery requires an immediate choice', () => {
  const data = input()
  data.targets.length = 1
  const { profile, capabilities, fields, cover } = data.targets[0]
  delete fields.visibility
  const card = preview({ ...data, targets: [{ profile, capabilities, fields, cover }] }).targets[0]
  assert.equal(card.decision.state, 'ALLOW')
  assert.equal(Object.hasOwn(card.fields, 'visibility'), false)
  assert.throws(() => createPlan(data), /INVALID_ID/)
  fields.visibility = 'private'
  assert.equal(createPlan(data).state, 'READY')
  fields.scheduleAt = 800
  assert.throws(() => createPlan(data), /UNKNOWN_FIELD/)
})

test('T01 T02 T03 T04 T18 T19 T26 T31 canonical plan and strict media evidence', t => {
  const { host, p, adapter } = rig(t)
  const raw = input(), a = createPlan(raw)
  raw.targets.reverse()
  raw.asOf++
  assert.equal(a.planDigest, createPlan(raw).planDigest)
  assert.ok(Object.isFrozen(a.targets[0].input.fields))
  assert.notEqual(a.targets[0].files[1].sha256, a.targets[1].files[1].sha256)
  for (const change of [
    d => d.video.sha256 = d.video.sha256.toUpperCase(), d => d.video.sha256 += ' ',
    d => d.video.sha256 = 'a', d => d.targets[0].capabilities.stableAccountId = '',
    d => d.targets[0].fields.scheduleAt = 100, d => d.targets[0].profile.newMode = true,
    d => d.targets[0].capabilities.account.extra = 1, d => d.video.report.newKey = true,
    d => d.targets.push(d.targets[0]), d => d.video.byteLength = 0,
    d => d.targets[0].cover.report = d.targets[1].cover.report,
    d => d.video.report.mode = 'SAMPLE', d => d.video.report.status = 'CANCELLED',
    d => d.video.report.streamInventory.push({ ...d.video.report.streamInventory[0], index: 1 }),
    d => d.targets[0].profile.declarationRequired = true, d => d.targets[0].fields.title = '12345',
    d => d.targets[0].profile.rules.expiresAt = 100
  ]) {
    const data = input()
    change(data)
    assert.throws(() => grant(host, data))
  }
  const data = input()
  data.targets[0].fields.title = '1234'
  data.targets[0].profile.duration = { durationBasis: 'PRIMARY_VIDEO', unit: 's', numerator: '5', denominator: '2', inclusive: true }
  data.video.report.streamInventory[0].streamDuration = { source: 'duration_ts', unit: 's', numerator: '2', denominator: '1' }
  data.video.report.containerDuration = { source: 'format.duration', unit: 's', numerator: '3', denominator: '1' }
  assert.equal(createPlan(data).state, 'READY')
  data.targets[0].profile.duration.durationBasis = 'CONTAINER'
  assert.equal(createPlan(data).state, 'BLOCKED')
  data.video.report.containerDuration = null
  assert.equal(createPlan(data).targets[0].decision.state, 'UNRESOLVED')
  const ok = approvalFor('req', 'grant', a, 1, 200, 'me', 'ref')
  assert.throws(() => p.confirm('req', a, ok), /NO_APPROVAL/)
  host.approve(a, ok)
  const fake = structuredClone(a)
  fake.targets[0].input.fields.title = 'abc'
  assert.throws(() => p.confirm('req', fake, ok), /UNAPPROVABLE/)
  assert.throws(() => p.confirm('req', a, { ...ok, extra: 0 }), /INVALID_APPROVAL/)
  assert.equal(adapter.hits().length, 0)
})
test('T05 T12 T16 same request replay and atomic conflict at last subject', t => {
  const { p, host, db, adapter } = rig(t)
  const raw = input()
  raw.targets.shift()
  const args = grant(host, raw)
  const b = p.confirm(...args)
  assert.deepEqual(p.confirm(...args), b)
  assert.throws(() => p.confirm('other', ...args.slice(1)), /INVALID_APPROVAL/)
  assert.throws(() => p.confirm(...grant(host, input(), 'new')), /DUPLICATE_WORK/)
  assert.equal(p.get('new'), null)
  assert.equal(db('SELECT * FROM guards').length, 1)
  const changed = input()
  changed.targets[0].fields.title = 'xx'
  const plan = createPlan(changed)
  assert.throws(() => p.confirm('demo', plan, approvalFor('demo', 'alt', plan, 1, 500, 'me', 'ref')), /ID_CONFLICT/)
  const extra = input()
  extra.targets.pop()
  const dest = extra.targets[0]
  for (const s of [dest.profile.selector, dest.profile.rules.scope, dest.capabilities.adapter.scope, dest.capabilities.account.scope]) s.platform = 'gamma'
  const x = grant(host, extra, 'third')
  adapter.describe = () => 'unknown'
  assert.throws(() => p.confirm(...x), /ADAPTER_CHANGED/)
  delete adapter.describe
  assert.equal(p.confirm(...x).targets[0].platform, 'gamma')
  assert.equal(p.get('demo').batchId, b.batchId)
})
test('T15 T20 staged part ranges and explicit draft never count as final', async t => {
  const slices = []
  const { p, register, adapter } = rig(t, { platform: { accepted: (d, b) => { slices.push([d.action.slot, d.action.partId, b[0]?.length, b[0]?.[0]]) } } })
  const data = input()
  withRemoteDraft(data.targets[0])
  data.targets[0].parts = [[40, 60], [20, 80]]
  let [s] = register(data)
  for (const state of ['UPLOADED', 'UPLOADED', 'UPLOADED', 'UPLOADED', 'DRAFTED', 'PUBLISHED']) {
    const old = s
    const step = p.run(s.targetId, s.version)
    await assert.doesNotReject(step)
    s = (await step).target
    assert.equal(s.state, state)
    assert.equal(s.verified, state === 'PUBLISHED')
    await assert.rejects(p.run(old.targetId, old.version), /VERSION_CONFLICT/)
  }
  assert.deepEqual(slices.slice(0, 4), [[1, 1, 40, 97], [1, 2, 60, 97], [2, 1, 20, 99], [2, 2, 80, 99]])
  assert.equal(adapter.hits().at(-1).objects.length, 5)
  assert.equal(adapter.hits().filter(x => x.action.step === 'FINAL_SUBMIT').length, 1)
  for (const sizes of [[0, 100], [50, 51], [99], [-1, 101]]) {
    data.targets[0].parts[0] = sizes
    assert.throws(() => createPlan(data), /INVALID/)
  }
})
test('T10 T15 upload only, transfer verified object, no duplicate upload', async t => {
  const { p, register, adapter } = rig(t)
  const d = input()
  d.targets[0].mode = 'STAGED'
  d.targets[0].capabilities.requested = ['UPLOAD']
  const [s] = register(d)
  const video = (await p.run(s.targetId, 0)).target
  const saved = (await p.run(s.targetId, video.version)).target
  assert.equal(saved.objects.length, 2)
  assert.equal(saved.next, 'NONE')
  assert.equal(saved.verified, false)
  p.cancel(s.targetId, saved.version)
  const next = follow(p.target(s.targetId), 'STAGED')
  const stale = structuredClone(next)
  stale.targets[0].previous.reuse[0].expiresAt = 100
  assert.equal(createPlan(stale).state, 'BLOCKED')
  next.targets[0].cover = asset('d', true)
  assert.throws(() => createPlan(next), /REUSE_CONTENT_CHANGED/)
  next.targets[0].previous.reuse = video.objects
  const [n] = register(next, 'changed')
  assert.equal((await p.run(n.targetId, 0)).target.state, 'UPLOADED')
  assert.equal((await p.run(n.targetId, p.target(n.targetId).version)).target.verified, true)
  assert.deepEqual(adapter.hits().map(d => d.action.slot), [1, 2, 2, 0])
})
test('T08 T14 T24 delayed, stale, changed visibility, duplicate and conflicting work', async t => {
  const { p, adapter, register } = rig(t, { platform: { result: () => ({ status: 'REVIEWING', workId: 'work', visibility: null }) } })
  const [a, b] = register()
  const r = (await p.run(a.targetId, 0)).target
  assert.equal(r.verified, false)
  for (const [revision, visibility, expected] of [[2, 'public', 'MISMATCH'], [3, null, 'UNVERIFIED'], [4, 'private', 'MATCH']]) {
    adapter.emit(event(r, { workId: 'work', revision, visibility }))
    p.sync()
    assert.equal(p.target(a.targetId).effect, expected)
    assert.equal(p.get('demo').verified, 1)
    assert.equal(p.get('demo').matched, Number(expected === 'MATCH'))
  }
  const version = p.target(a.targetId).version
  adapter.emit(event(r, { workId: 'work', revision: 2, status: 'ACCEPTED' }))
  p.sync()
  assert.equal(p.target(a.targetId).version, version)
  const other = (await p.run(b.targetId, 0)).target
  adapter.emit(event(other, { workId: 'work' }))
  p.sync()
  assert.equal(p.get('demo').matched, 2)
  adapter.emit(event(r, { workId: 'different' }))
  p.sync()
  assert.equal(p.target(a.targetId).disputed, true)
  assert.equal(p.get('demo').verified, 1)
  assert.equal(p.target(a.targetId).observations.length, 6)
})
test('T24 one work cannot prove two posts for the same account', async t => {
  const { register, adapter, p } = rig(t, { platform: { result: () => ({ workId: 'shared' }) } })
  const [a] = register()
  await p.run(a.targetId, 0)
  const [b] = register({ ...input(), video: asset('d') }, 'new')
  await assert.doesNotReject(p.run(b.targetId, 0))
  for (const x of [a, b]) {
    assert.equal(p.target(x.targetId).verified, false)
    assert.equal(p.target(x.targetId).disputed, true)
  }
  assert.equal(adapter.hits().length, 2)
})
test('T11 T17 T29 T34 manual report stays separate after restart and withdrawal', async t => {
  const { host, p, opts, adapter } = rig(t)
  const d = input()
  d.targets[0].mode = 'MANUAL'
  const args = grant(host, d)
  const [a] = p.confirm(...args).targets
  await assert.rejects(p.run(a.targetId, 0), /NOT_RUNNABLE/)
  await p.beginHandoff(a.targetId, 0)
  p.withdraw(...args, a)
  await p.close()
  const q = new Publisher(opts)
  t.after(() => q.close())
  q.recover()
  q.reportManual(a.targetId, { work: 'mine', time: 1, source: 'self' })
  assert.equal(q.get('demo').verified, 0)
  const r = q.target(a.targetId)
  assert.equal(r.reports.length, 1)
  assert.equal(r.state, 'HANDOFF')
  await assert.rejects(q.beginHandoff(a.targetId, r.version), /NOT_RUNNABLE/)
  assert.throws(() => q.confirm(...grant(host, follow(r), 'new')), /TRANSFER_BLOCKED/)
  adapter.emit(event(r, { workId: 'mine' }))
  q.sync()
  assert.equal(q.get('demo').verified, 1)
  assert.deepEqual(adapter.hits().map(d => d.action.step), ['HANDOFF'])
})
test('T28 T29 T32 lost confirmation, withdrawals before and after registration', async t => {
  const { host, p, adapter } = rig(t)
  const first = grant(host)
  assert.throws(() => p.withdraw(...first, { platform: 'abc', stableAccountId: 'demo-alpha' }), /WRONG_SUBJECT/)
  p.withdraw(...first, first[1].targets[0])
  assert.equal(p.confirm(...first).status, 'WITHDRAWN')
  const args = grant(host, input(), 'new')
  const [a, b] = p.confirm(...args).targets
  p.withdraw(...args, b)
  const cancelled = p.target(b.targetId)
  assert.equal(cancelled.state, 'CANCELLED')
  const [next] = p.confirm(...grant(host, follow(cancelled), 'next')).targets
  p.withdraw(...args, b)
  assert.equal(p.target(b.targetId).version, cancelled.version)
  assert.equal(p.target(next.targetId).stopped, false)
  await Promise.all([a, next].map(t => p.run(t.targetId, 0)))
  assert.equal(adapter.hits().length, 2)
})
test('T17 T38 T42 cold host cannot reuse old approval, read and stop remain available', async t => {
  const { p, opts, dir, adapter, register } = rig(t)
  const [a] = register()
  await p.close()
  const host = new SimulatedHost(dir, adapter, { clock: () => 200 })
  const q = new Publisher({ ...opts, host })
  t.after(async () => { await q.close(); host.close() })
  q.recover()
  await assert.rejects(q.run(a.targetId, 0), /HOST_CHANGED/)
  assert.equal(q.cancel(a.targetId, 0).state, 'CANCELLED')
  assert.equal(q.get('demo').targets[0].stopped, true)
  assert.equal(adapter.hits().length, 0)
})

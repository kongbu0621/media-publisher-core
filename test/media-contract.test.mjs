import { test } from 'node:test'
import assert from 'node:assert/strict'
import { check } from '@kongbu0621/media-quality-core'
import { assertSharedCovers } from '../dist/index.js'
import { createPlan, approvalFor } from '../dist/engine.js'
import { requireCurrentWrite } from '../dist/execution.js'
import { input } from '../examples/local.mjs'
import { rig } from './support.mjs'

test('T02 T04 obsolete inspection cannot become a formal plan or an approval', t => {
  const { host, adapter } = rig(t)
  for (const edit of [
    r => r.imageCheckVersion--, r => delete r.imageCheckVersion, r => r.imageCheckVersion++,
    r => delete r.imageAspectChecked, r => delete r.imageDisplayVersion,
    r => delete r.tools.binding, r => r.configDigest = 'e'.repeat(64),
    r => r.toolchainDigest = 'f'.repeat(64), r => r.tools.ffprobe = 'replacement',
    r => r.inspector = 'older', r => r.streamInventory[0].rotation = 90,
  ]) {
    const data = input()
    edit(data.targets[0].cover.report)
    const plan = createPlan(data)
    assert.equal(plan.state, 'BLOCKED')
    assert.equal(plan.targets[0].decision.actions.COVER, 'UNRESOLVED')
    assert.equal(plan.targets[1].decision.state, 'ALLOW')
    assert.throws(() => host.approve(plan, approvalFor('a','b', plan, 1, 200, 'user','ref')), /UNAPPROVABLE/)
  }
  const data = input()
  delete data.video.report.streamInventory[0].geometryFrames
  assert.equal(createPlan(data).state, 'BLOCKED')
  assert.equal(adapter.hits().length, 0)
})

test('T02 T04 fresh WebM evidence restores only targets within their own dimension limits', () => {
  const data = input()
  const { report } = data.video
  report.format = 'matroska,webm'
  delete report.containerIntegrity
  const [display, encoded] = data.targets
  display.profile.dimensions = { basis: 'DISPLAY', maxWidth: 120, maxHeight: 160 }
  encoded.profile.dimensions = { basis: 'ENCODED', maxWidth: 120, maxHeight: 160 }
  const stale = createPlan(data)
  assert.equal(stale.state, 'BLOCKED')
  for (const { decision } of stale.targets) {
    assert.equal(decision.actions.UPLOAD, 'UNRESOLVED')
    assert.ok(decision.issues.some(i => i.path === 'video.report.videoDisplayVersion'))
  }
  report.videoDisplayVersion = 1
  Object.assign(report.streamInventory[0], { rotation: 90, displayWidth: 160, displayHeight: 120 })
  const checked = createPlan(data)
  assert.deepEqual(checked.targets.map(t => t.decision.state), ['BLOCK', 'ALLOW'])
  assert.equal(checked.targets[0].decision.issues[0].path, 'video.report.streamInventory[0].displayWidth')
  display.profile.dimensions.maxWidth = 160
  assert.equal(createPlan(data).state, 'READY')
})

test('T02 T04 failed decoder starts leave a legacy DECODE plan pending without disabling queries', t => {
  const { host, adapter } = rig(t)
  const data = input()
  for (const target of data.targets) target.capabilities.requireQuery = true
  const { report } = data.video
  Object.assign(report, { status: 'INVALID', reason: 'DECODE' })
  const [video] = report.streamInventory
  delete video.geometryFrames
  report.streamInventory.push({
    ...video, index: 1, kind: 'audio', codec: 'aac', width: null, height: null,
    pixelAspect: null, displayWidth: null, displayHeight: null, timeBase: '1/44100'
  })
  const [first] = report.checkedStreams
  Object.assign(first, { status: 'INCOMPLETE', reason: 'TOOL_UNAVAILABLE', frames: 0, exitCode: null, range: null })
  report.checkedStreams.push({ ...first, index: 1 })

  for (const expected of ['UNRESOLVED', 'BLOCK']) {
    if (expected === 'BLOCK')
      Object.assign(report.checkedStreams[1], { status: 'INVALID', reason: 'DECODE_ERROR', exitCode: 1 })
    assert.equal(check(report).state, expected)
    const plan = createPlan(data)
    assert.equal(plan.state, 'BLOCKED')
    for (const { decision } of plan.targets) {
      assert.equal(decision.state, expected)
      assert.equal(decision.actions.UPLOAD, expected)
      assert.equal(decision.actions.SUBMIT, expected)
      assert.equal(decision.actions.QUERY, 'ALLOW')
    }
    const approval = approvalFor('decode', expected, plan, 1, 200, 'user', 'ref')
    assert.throws(() => host.approve(plan, approval), /UNAPPROVABLE_PLAN/)
  }
  assert.equal(adapter.hits().length, 0)
})

test('T02 T04 formal decisions locate a selection error separately from a conflicting report', () => {
  const data = input()
  data.video.primary = 1
  const video = createPlan(data)
  assert.equal(video.state, 'BLOCKED')
  for (const { decision } of video.targets) {
    assert.equal(decision.actions.UPLOAD, 'UNRESOLVED')
    assert.equal(decision.issues.find(i => i.code === 'VIDEO_MISSING')?.path, 'video.primary')
  }
  const fresh = input()
  fresh.targets[0].cover.report.byteLength++
  const cover = createPlan(fresh)
  assert.equal(cover.state, 'BLOCKED')
  const [first, second] = cover.targets
  assert.equal(first.decision.issues.find(i => i.code === 'BINDING')?.path, 'cover.report.byteLength')
  assert.equal(first.decision.actions.COVER, 'UNRESOLVED')
  assert.equal(second.decision.state, 'ALLOW')
})

test('T04 write gate checks only the affected target and cannot reuse an old verdict', () => {
  const plan = structuredClone(createPlan(input()))
  const [a, b] = plan.targets
  const c = {plan}
  requireCurrentWrite(c, [a, b])
  delete a.input.cover.report.imageCheckVersion
  assert.throws(() => requireCurrentWrite(c, [a]), /MEDIA_RECHECK_REQUIRED/)
  requireCurrentWrite(c, [b])
  delete plan.video.report.streamInventory[0].geometryFrames
  assert.throws(() => requireCurrentWrite(c, [b]), /MEDIA_RECHECK_REQUIRED/)
})

test('T04 diagnostics extend the envelope but cannot change an approved plan', t => {
  const { host, p } = rig(t)
  const data = input()
  const a = createPlan(data)
  const r = data.targets[0].cover.report
  r.diagnostics = { decoder: 'complete', hint: '说明' }
  const b = createPlan(data)
  assert.equal(b.state, 'READY')
  assert.notEqual(b.planDigest, a.planDigest)
  const grant = approvalFor('q','ok',a,1,200,'person','basis')
  host.approve(a, grant)
  assert.throws(() => p.confirm('q', b, grant), /INVALID_APPROVAL/)
  r.diagnostics.actions = ['SUBMIT']
  assert.throws(() => createPlan(data), /UNKNOWN_FIELD/)
  delete r.diagnostics
  r.requires = 'future'
  assert.throws(() => createPlan(data), /UNKNOWN_FIELD/)
})

test('T04 two current reports cannot disagree about a shared cover orientation in either order', () => {
  for (const rotation of [90, 180, 270]) {
    const data = input()
    const [a,b] = data.targets
    b.cover = structuredClone(a.cover)
    b.cover.report.diagnostics = { comment: 'alternative' }
    assert.equal(createPlan(data).state, 'READY')
    assert.doesNotThrow(() => assertSharedCovers([a.cover,b.cover]))
    const s = b.cover.report.streamInventory[0]
    s.rotation = rotation
    if (rotation !== 180) [s.displayWidth,s.displayHeight] = [s.height,s.width]
    assert.equal(createPlan({...data,targets:[b]}).state, 'READY')
    assert.throws(() => assertSharedCovers([a.cover,b.cover]), /CONFLICTING_COVER/)
    assert.throws(() => assertSharedCovers([b.cover,a.cover]), /CONFLICTING_COVER/)
    assert.throws(() => createPlan(data), /CONFLICTING_COVER/)
    data.targets.reverse()
    assert.throws(() => createPlan(data), /CONFLICTING_COVER/)
  }
})

test('T02 T04 renumbering the only image stream cannot separate conflicting shared covers', () => {
  for (const rotation of [0, 180]) {
    const data = input()
    const [a, b] = data.targets
    b.cover = structuredClone(a.cover)
    const { report } = b.cover
    b.cover.primary = report.streamInventory[0].index = report.checkedStreams[0].index = 1
    report.streamInventory[0].rotation = rotation
    // A lone image need not be numbered zero. Its comparable reports must agree.
    assert.equal(createPlan({ ...data, targets: [b] }).state, 'READY')
    for (const pair of [[a,b],[b,a]]) {
      assert.throws(() => assertSharedCovers(pair.map(t => t.cover)), /CONFLICTING_COVER/)
      assert.throws(() => createPlan({ ...data, targets: pair }), /CONFLICTING_COVER/)
    }
  }
})

test('T02 T04 another blocked or unresolved account cannot hide a shared cover conflict', () => {
  for (const kind of ['orientation', 'index', 'aspect']) {
    const data = input()
    const [a, b] = data.targets
    b.cover = structuredClone(a.cover)
    const { report } = b.cover
    if (kind === 'orientation') report.streamInventory[0].rotation = 180
    if (kind === 'index') b.cover.primary = report.streamInventory[0].index = report.checkedStreams[0].index = 1
    if (kind === 'aspect') {
      for (const [target, pixelAspect] of [[a, '2:1'], [b, '3:1']])
        Object.assign(target.cover.report.streamInventory[0], { pixelAspect, displayWidth: null, displayHeight: null })
    }
    const other = structuredClone(a)
    delete other.cover
    other.capabilities.stableAccountId = other.capabilities.account.scope.stableAccountId = 'another'
    for (const support of ['UNSUPPORTED', 'UNKNOWN']) {
      other.capabilities.account.supports.SUBMIT = support
      assert.equal(createPlan({ ...data, targets: [other] }).state, 'BLOCKED')
      for (const targets of [[b, other, a], [other, a, b]])
        assert.throws(() => createPlan({ ...data, targets }), /CONFLICTING_COVER/, kind)
    }
    b.profile.cover.maxWidth = 1
    assert.throws(() => createPlan(data), /CONFLICTING_COVER/, kind)
  }
})

test('T02 T04 only verified cover facts participate in cross-account checks', () => {
  for (const edit of [
    r => delete r.imageCheckVersion,
    r => { r.status = 'CANCELLED'; r.reason = 'ABORTED' },
    // An inspection reason can have the same text as a platform limit code.
    r => { r.status = 'INCOMPLETE'; r.reason = 'LIMIT' },
  ]) {
    const data = input()
    const [a, b] = data.targets
    b.cover = structuredClone(a.cover)
    const { report } = b.cover
    Object.assign(report.streamInventory[0], { rotation: 180, width: 121, displayWidth: 121 })
    edit(report)
    for (const targets of [[a, b], [b, a]]) {
      const plan = createPlan({ ...data, targets })
      assert.equal(plan.state, 'BLOCKED')
      assert.deepEqual(plan.targets.map(t => t.decision.state), ['ALLOW', 'UNRESOLVED'])
    }
  }
})

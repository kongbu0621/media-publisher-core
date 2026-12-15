import { test } from 'node:test'
import assert from 'node:assert/strict'
import { digest, evaluate } from '@kongbu0621/media-platform-specs'
import { comparePreview, plan, simulatedTargets } from '../dist/index.js'
function asset(ch = 'a', image = false) {
  const sha256 = ch.repeat(64)
  return {
    sha256,
    byteLength: 100,
    primary: 0,
    report: {
      inputSha256: sha256,
      byteLength: 100,
      schema: 'Inspection/v1',
      configDigest: 'c'.repeat(64),
      toolchainDigest: 'd'.repeat(64),
      mode: 'FULL',
      status: 'COMPLETE',
      inventoryComplete: true,
      format: image ? 'png_pipe' : 'mov',
      containerDuration: null,
      streamInventory: [
        { index: 0, attached: false, kind: 'video', width: 120, height: 160, streamDuration: null },
      ],
      checkedStreams: [
        { index: 0, status: 'COMPLETE', mode: 'FULL', reason: 'EOF', frames: image ? 1 : 10, exitCode: 0 },
      ],
    },
  }
}
function sample() {
  return {
    asOf: 100,
    video: asset(),
    targets: simulatedTargets().map((target, i) => ({
      ...target,
      fields: { title: '北碚游', description: '原稿', tags: ['旅行'], visibility: 'private' },
      cover: asset(i ? 'b' : 'c', true),
    })),
  }
}
test('two independent targets, no execution permission', () => {
  const preview = plan(sample())
  assert.equal(preview.mode, 'LOCAL_ONLY')
  assert.deepEqual(
    preview.targets.map((t) => t.decision.state),
    ['ALLOW', 'BLOCK']
  )
  assert.equal(preview.targets[1].decision.issues[0].actual, 9)
  assert.match(preview.planDigest, /^[0-9a-f]{64}$/)
  assert.notEqual(preview.targets[0].cover.sha256, preview.targets[1].cover.sha256)
  assert.throws(() => {
    preview.targets[0].fields.tags.push('more')
  }, TypeError)
})
test('target order and log time are irrelevant, approval inputs are not', () => {
  const q = sample(),
    p = plan(q)
  q.targets.reverse()
  q.asOf++
  assert.equal(comparePreview(p, q).same, true)
  for (const mutate of [
    (t) => (t.fields.title = '北碚'),
    (t) => t.fields.tags.push('new'),
    (t) => (t.fields.description = ''),
    (t) => (t.fields.visibility = 'public'),
    (t) => (t.profile.revision = 'r2'),
    (t) => (t.cover = asset('e', true)),
    (t) => (t.capabilities.account.expiresAt = 101),
    (t) => (t.capabilities.adapter.revoked = true),
    (t) => (t.capabilities.stableAccountId = 'changed'),
  ]) {
    const changed = structuredClone(q)
    mutate(changed.targets[0])
    assert.equal(comparePreview(p, changed).same, false)
  }
  q.video = asset('d')
  assert.equal(comparePreview(p, q).same, false)
})
test('an asset mismatch or expired evidence never preserves a passing result', () => {
  const q = sample()
  q.video.sha256 = '0'.repeat(64)
  assert.equal(plan(q).targets[0].decision.state, 'UNRESOLVED')
  q.video = asset()
  q.targets[0].capabilities.account.expiresAt = 101
  const p = plan(q)
  assert.equal(p.targets[0].decision.state, 'ALLOW')
  q.asOf = 101
  assert.equal(comparePreview(p, q).next.targets[0].decision.state, 'UNRESOLVED')
})
test('reject duplicate identity and unsupported scope, even if entries differ', () => {
  const q = sample()
  q.targets[1] = structuredClone(q.targets[0])
  q.targets[1].profile.selector.entry = 'other'
  assert.throws(() => plan(q), /DUPLICATE_TARGET/)
  q.targets.pop()
  q.targets[0].capabilities.requested = ['UPLOAD']
  assert.deepEqual(plan(q).targets[0].steps, ['UPLOAD_VIDEO', 'UPLOAD_COVER'])
  q.targets[0].capabilities.requested = ['SUBMIT']
  assert.throws(() => plan(q), /UNSUPPORTED_PREVIEW_SCOPE/)
  q.targets = []
  assert.throws(() => plan(q), /INVALID_PLAN/)
})
test('preview does not accept non-JSON input values or silently edit text', () => {
  const q = sample()
  q.targets[0].fields.title = ' e\u0301 '
  assert.equal(plan(q).targets[0].fields.title, ' e\u0301 ')
  q.targets[0].fields.title = '\uDFFF'
  assert.throws(() => plan(q), /INVALID_UNICODE/)
  q.targets[0].fields.title = 'ok'
  q.video.byteLength = Number.MAX_SAFE_INTEGER + 1
  assert.throws(() => plan(q), /UNSAFE_NUMBER/)
})

test('a supplied cover cannot silently turn into the no-cover preview', () => {
  for (const capability of ['SUPPORTED', 'UNSUPPORTED', 'UNKNOWN']) {
    const q = sample(),
      t = q.targets[0]
    delete t.cover
    t.capabilities.account.supports.COVER = capability
    const previous = plan(q)
    assert.equal(previous.targets[0].cover, null)
    assert.equal(previous.targets[0].decision.state, 'ALLOW')
    assert.ok(!previous.targets[0].steps.includes('UPLOAD_COVER'))
    for (const value of [false, null, 0, '', true, [], {}, { report: null }]) {
      t.cover = value
      assert.throws(() => plan(q), /INVALID_COVER/)
      assert.throws(() => comparePreview(previous, q), /INVALID_COVER/)
    }
    t.cover = asset('c', true)
    const { same, next } = comparePreview(previous, q)
    assert.equal(same, false)
    assert.ok(next.targets[0].steps.includes('UPLOAD_COVER'))
    assert.equal(
      next.targets[0].decision.state,
      { SUPPORTED: 'ALLOW', UNSUPPORTED: 'BLOCK', UNKNOWN: 'UNRESOLVED' }[capability]
    )
  }
})
test('a bound cover is evaluated independently without hiding its evidence', () => {
  const q = sample(),
    original = plan(q)
  for (const mutate of [
    (a) => (a.sha256 = 'e'.repeat(64)),
    (a) => (a.report.status = 'INCOMPLETE'),
    (a) => (a.report.format = 'mov'),
    (a) => (a.report.checkedStreams[0].frames = 2),
    (a) => (a.report.streamInventory[0].attached = true),
  ]) {
    const current = structuredClone(q)
    mutate(current.targets[0].cover)
    const { same, next } = comparePreview(original, current)
    assert.equal(same, false)
    assert.notEqual(next.targets[0].decision.state, 'ALLOW')
    assert.ok(next.targets[0].cover)
    assert.deepEqual(next.targets[1], original.targets[1])
  }
})

test('reject misplaced inputs and incomplete references before projecting a target', () => {
  const q = sample()
  const p = plan(q)
  for (const [error, change] of [
    [/INVALID_PLAN/, (x) => (x.cover = x.targets[0].cover)],
    [/INVALID_PLAN/, (x) => (x.scheduleAt = 1000)],
    [/INVALID_PLAN/, (x) => (x.targets = { length: 1 })],
    [/INVALID_VIDEO/, (x) => (x.video = null)],
    [/INVALID_VIDEO/, (x) => delete x.video.primary],
    [/INVALID_VIDEO/, (x) => (x.video.report.checkedStreams = null)],
    [/INVALID_TARGET/, (x) => (x.targets[1] = null)],
    [/INVALID_TARGET/, (x) => (x.targets[0].covers = [x.targets[0].cover])],
    [/INVALID_TARGET/, (x) => (x.targets[0].mode = 'HANDOFF')],
    [/INVALID_TARGET/, (x) => (x.targets[0].fields = null)],
    [/INVALID_TARGET/, (x) => (x.targets[0].profile.selector = null)],
    [/INVALID_TARGET/, (x) => (x.targets[0].capabilities = null)],
    [/INVALID_COVER/, (x) => delete x.targets[1].cover.report.format],
    [/INVALID_COVER/, (x) => delete x.targets[1].cover.byteLength],
    [/INVALID_COVER/, (x) => (x.targets[1].cover.report.streamInventory = {})],
    [/UNSUPPORTED_PREVIEW_SCOPE/, (x) => (x.targets[0].capabilities.requested = 'UPLOAD')],
  ]) {
    const changed = structuredClone(q)
    change(changed)
    assert.throws(() => comparePreview(p, changed), error)
  }
})
test('do not trust an old digest when the previous card has changed', () => {
  const q = sample(),
    p = plan(q)
  const replay = JSON.parse(JSON.stringify(p))
  q.asOf++
  assert.equal(comparePreview(replay, q).same, true)
  for (const change of [
    (r) => (r.schema = 'Plan/v1'),
    (r) => (r.mode = 'EXECUTE'),
    (r) => (r.approval = true),
    (r) => r.asOf++,
    (r) => r.targets[0].decision.asOf++,
    (r) => (r.video.primary = 9),
    (r) => r.targets.reverse(),
    (r) => r.targets.pop(),
    (r) => (r.targets[0].fields.title = '另一份标题'),
    (r) => (r.targets[0].cover = null),
    (r) => (r.targets[0].cover.checked[0].frames = 3),
    (r) => r.targets[0].steps.pop(),
    (r) => (r.targets[0].stableAccountId = 'changed'),
    (r) => (r.targets[1].decision.state = 'ALLOW'),
    (r) => (r.targets[0].decision.window = null),
    (r) => (r.planDigest = '0'.repeat(64)),
    (r) => {
      r.asOf = r.targets[0].decision.window.expiresAt
      for (const t of r.targets) t.decision.asOf = r.asOf
    },
  ]) {
    const altered = structuredClone(p)
    change(altered)
    const { same, next } = comparePreview(altered, q)
    assert.equal(same, false, String(change))
    assert.deepEqual(next, plan(q))
  }
  assert.equal(comparePreview({ planDigest: p.planDigest }, q).same, false)
})
test('both snapshots must be replayable JSON, without reading accessors or freezing caller data', () => {
  const q = sample()
  q.asOf = -0
  q.targets[0].cover.primary = -0
  q.video.report.streamInventory[0].index = -0
  const p = plan(q)
  assert.deepEqual(p, JSON.parse(JSON.stringify(p)))
  assert.equal(comparePreview(JSON.parse(JSON.stringify(p)), q).same, true)
  q.targets[0].fields.tags.push('new')
  q.video.report.streamInventory[0].width = 99
  assert.equal(p.video.inventory[0].width, 120)
  assert.deepEqual(p.targets[0].fields.tags, ['旅行'])
  for (const value of [
    p.video.inventory[0],
    p.targets[0].cover.checked[0],
    p.targets[0].decision.evidence.rules.supports,
    p.targets[1].decision.issues[0],
  ])
    assert.ok(Object.isFrozen(value))
  let reads = 0
  const getter = {
    get() {
      reads++
      return null
    },
    enumerable: true,
  }
  const old = structuredClone(p)
  Object.defineProperty(old, 'planDigest', getter)
  assert.throws(() => comparePreview(old, q), /JSON_DATA_REQUIRED/)
  Object.defineProperty(q.targets[0], 'cover', getter)
  assert.throws(() => plan(q), /JSON_DATA_REQUIRED/)
  assert.equal(reads, 0)
})
test('ordered write scope, optional query and per-account identity', () => {
  const q = sample()
  const a = q.targets[0],
    b = structuredClone(a)
  b.capabilities.stableAccountId = b.capabilities.account.scope.stableAccountId = 'account-2'
  b.capabilities.requested = ['UPLOAD']
  b.capabilities.requireQuery = true
  b.capabilities.adapter.supports.QUERY = 'UNKNOWN'
  q.targets = [a, b]
  const p = plan(q)
  assert.equal(p.targets[0].stableAccountId, 'account-2')
  assert.deepEqual(p.targets[0].steps, ['UPLOAD_VIDEO', 'UPLOAD_COVER'])
  assert.equal(p.targets[0].decision.actions.QUERY, 'UNRESOLVED')
  assert.equal(p.targets[0].decision.actions.UPLOAD, 'ALLOW')
  assert.equal(p.targets[0].decision.state, 'UNRESOLVED')
  assert.equal(p.targets[1].decision.state, 'ALLOW')
  q.targets.reverse()
  assert.equal(comparePreview(p, q).same, true)
  for (const requested of [
    [],
    ['SUBMIT', 'UPLOAD'],
    ['UPLOAD', 'UPLOAD'],
    ['UPLOAD', 'SUBMIT', 'SUBMIT'],
    ['UPLOAD', 'QUERY'],
    ['UPLOAD', 'COVER'],
    ['UPLOAD', 'SCHEDULE'],
  ]) {
    b.capabilities.requested = requested
    assert.throws(() => plan(q), /UNSUPPORTED_PREVIEW_SCOPE/)
  }
  b.capabilities.requested = ['UPLOAD']
  b.fields.scheduleAt = 0
  assert.throws(() => plan(q), /UNSUPPORTED_PREVIEW_SCOPE/)
})
test('preserve the scoped Specs decision and evidence through a cover change and restoration', () => {
  const q = sample(),
    t = q.targets[0]
  t.capabilities.requireQuery = true
  const p = plan(q)
  for (const [state, change] of [
    ['BLOCK', (a) => (a.report.streamInventory[0].width = 4097)],
    ['BLOCK', (a) => (a.report.status = 'INVALID')],
    ['UNRESOLVED', (a) => (a.report.checkedStreams[0].range = null)],
    ['UNRESOLVED', (a) => a.report.checkedStreams.push(a.report.checkedStreams[0])],
    ['UNRESOLVED', (a) => (a.report.streamInventory[0].declaredFrames = '2')],
    ['UNRESOLVED', (a) => a.report.byteLength++],
    ['UNRESOLVED', (a) => (a.report.reason = 'ABORTED')],
  ]) {
    const current = structuredClone(q),
      { cover, profile, fields, capabilities } = current.targets[0]
    change(cover)
    const { same, next } = comparePreview(p, current)
    assert.equal(same, false)
    const card = next.targets[0]
    assert.deepEqual(
      card.decision,
      evaluate(profile, { video: q.video, cover }, fields, capabilities, q.asOf)
    )
    assert.equal(card.decision.state, state)
    assert.equal(card.decision.actions.COVER, state)
    for (const action of ['QUERY', 'UPLOAD', 'SUBMIT']) assert.equal(card.decision.actions[action], 'ALLOW')
    assert.equal(card.cover.reportDigest, digest(cover.report))
    assert.deepEqual(next.targets[1], p.targets[1])
    assert.equal(comparePreview(next, JSON.parse(JSON.stringify(current))).same, true)
    assert.equal(comparePreview(next, q).same, false)
  }
  t.cover.sha256 = t.cover.report.inputSha256 = q.video.sha256
  const d = plan(q).targets[0].decision
  assert.equal(d.actions.UPLOAD, 'UNRESOLVED')
  assert.equal(d.actions.QUERY, 'ALLOW')
  assert.ok(d.issues.some((i) => i.code === 'CONFLICTING_ASSETS'))
})

test('audit time is ignored only while the actual decision and evidence stay the same', () => {
  const q = sample(),
    t = q.targets[0]
  q.targets = [t]
  t.profile.rules.verifiedAt = 90
  t.capabilities.account.verifiedAt = 100
  t.capabilities.account.expiresAt = 200
  t.capabilities.adapter.expiresAt = 150
  t.profile.cover = { maxWidth: 120, maxHeight: 160 }
  const p = plan(q)
  assert.deepEqual(p.targets[0].decision.window, { startsAt: 100, expiresAt: 150 })
  for (const time of [0, 89, 90, 99, 100, 101, 149, 150, 151, 200, Number.MAX_SAFE_INTEGER]) {
    const valid = time >= 100 && time < 150
    const current = { ...q, asOf: time }
    const { same, next } = comparePreview(p, current)
    assert.equal(same, valid)
    assert.equal(next.targets[0].decision.state, valid ? 'ALLOW' : 'UNRESOLVED')
    assert.equal(comparePreview(next, current).same, true)
  }
  // The source changed, even though the visible verdict remains ALLOW.
  t.capabilities.account.revision = 'fixture-2'
  const changed = comparePreview(p, q)
  assert.equal(changed.same, false)
  assert.equal(changed.next.targets[0].decision.state, 'ALLOW')
})

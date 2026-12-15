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

test('a missing evidence window does not make arbitrary audit times interchangeable', () => {
  for (const source of ['rules', 'account', 'adapter']) {
    for (const [at, old] of [
      [150, 149],
      [99, 100],
    ]) {
      const q = sample(),
        t = q.targets[0]
      q.asOf = at
      const e = source === 'rules' ? t.profile.rules : t.capabilities[source]
      e.verifiedAt = 100
      e.expiresAt = 150
      const previous = plan(q)
      assert.equal(previous.targets[0].decision.window, null)
      const replay = { ...q, asOf: old }
      const actual = plan(replay)
      assert.notEqual(actual.planDigest, previous.planDigest)
      const edited = structuredClone(previous)
      edited.asOf = old
      for (const card of edited.targets) card.decision.asOf = old
      assert.equal(comparePreview(edited, q).same, false, source)
      const samePeriod = { ...q, asOf: at === 99 ? 98 : 151 }
      assert.equal(comparePreview(previous, samePeriod).same, true)
      assert.equal(comparePreview(previous, replay).same, false)
      assert.deepEqual(comparePreview(previous, replay).next, actual)
    }
  }
})
test('one cover cannot present different byte counts, formats or encoded sizes across targets', () => {
  const q = sample()
  q.targets[1].fields.title = '北碚'
  q.targets[1].cover = structuredClone(q.targets[0].cover)
  const base = plan(q)
  assert.ok(base.targets.every((t) => t.decision.state === 'ALLOW'))
  for (const edit of [
    (a) => (a.report.byteLength = ++a.byteLength),
    (a) => (a.report.format = 'jpeg_pipe'),
    (a) => a.report.streamInventory[0].width++,
    (a) => a.report.streamInventory[0].height++,
  ]) {
    const changed = structuredClone(q)
    edit(changed.targets[1].cover)
    assert.throws(() => plan(changed), /CONFLICTING_COVER/)
    changed.targets.reverse()
    assert.throws(() => comparePreview(base, changed), /CONFLICTING_COVER/)
  }
  // Same bytes can have different evidence and independent platform limits.
  q.targets[1].cover.report.toolchainDigest = '1'.repeat(64)
  q.targets[1].profile.cover.maxHeight = 159
  const updated = comparePreview(base, q)
  assert.equal(updated.same, false)
  assert.deepEqual(
    updated.next.targets.map((c) => c.decision.state),
    ['ALLOW', 'BLOCK']
  )
  assert.deepEqual(updated.next.targets[0], base.targets[0])
  // A mismatched report is evidence about neither the other target nor its cover.
  q.targets[1].cover.report.inputSha256 = '3'.repeat(64)
  q.targets[1].cover.report.streamInventory[0].width++
  assert.deepEqual(
    plan(q).targets.map((c) => c.decision.state),
    ['ALLOW', 'UNRESOLVED']
  )
})
test('reject NUL in target identity even if every evidence source agrees', () => {
  for (const key of ['stableAccountId', 'platform', 'entry']) {
    const q = sample()
    const { profile, capabilities } = q.targets[0]
    const bad = 'a\0b'
    if (key === 'stableAccountId') capabilities.stableAccountId = bad
    else profile.selector[key] = bad
    for (const source of [profile.rules, capabilities.adapter, capabilities.account]) source.scope[key] = bad
    assert.throws(() => plan(q), /INVALID_TARGET/)
  }
  const q = sample()
  q.targets[1] = structuredClone(q.targets[0])
  q.targets[1].capabilities.stableAccountId = q.targets[1].capabilities.account.scope.stableAccountId =
    'Demo-alpha'
  assert.ok(plan(q).targets.every((t) => t.decision.state === 'ALLOW'))
})
test('a returned card can be read as typed, even for unsuccessful inspections', () => {
  const q = sample()
  const p = plan(q)
  for (const [field, value] of [
    ['tags', 'tag'],
    ['tags', [null]],
    ['description', {}],
    ['title', []],
    ['visibility', false],
    ['declaration', 'yes'],
  ]) {
    const input = structuredClone(q)
    input.targets[1].fields[field] = value
    assert.throws(() => comparePreview(p, input), /INVALID_FIELDS/)
  }
  for (const role of ['video', 'cover'])
    for (const edit of [
      (r) => (r.streamInventory[0] = null),
      (r) => (r.streamInventory[0].kind = {}),
      (r) => (r.streamInventory[0].width = []),
      (r) => (r.streamInventory[0].streamDuration = { numerator: [], denominator: {}, unit: 's' }),
      (r) => (r.containerDuration = { numerator: '1', denominator: [], unit: 's' }),
      (r) => (r.checkedStreams[0] = null),
      (r) => (r.checkedStreams[0].range = { start: 0, end: 1, timeBase: '1/25' }),
    ]) {
      const input = structuredClone(q)
      edit((role === 'video' ? input.video : input.targets[1].cover).report)
      assert.throws(() => plan(input), role === 'video' ? /INVALID_VIDEO/ : /INVALID_COVER/)
    }
  assert.equal(p.video.inventory[0].displayWidth, null)
  assert.equal(p.targets[0].cover.inventory[0].displayHeight, null)
  assert.equal(p.targets[0].cover.reportDigest, digest(q.targets[0].cover.report))
  assert.ok(!Object.hasOwn(q.targets[0].cover.report.streamInventory[0], 'displayHeight'))
  const report = q.targets[0].cover.report
  Object.assign(report, {
    status: 'INVALID',
    inventoryComplete: false,
    streamInventory: [],
    checkedStreams: [],
    format: null,
  })
  assert.equal(plan(q).targets[0].decision.actions.COVER, 'BLOCK')
})

test('a disputed report cannot supply shared facts against a healthy cover', () => {
  const q = sample()
  q.targets[1].fields.title = '北碚'
  q.targets[1].cover = structuredClone(q.targets[0].cover)
  const p = plan(q)
  for (const change of [
    (r) => (r.inputSha256 = '3'.repeat(64)),
    (r) => (r.configDigest = ''),
    (r) => (r.inventoryComplete = false),
    (r) => (r.checkedStreams = []),
    (r) => (r.checkedStreams[0].range = null),
    (r) => (r.checkedStreams[0].frames = 2),
    (r) => (r.format = 'mov'),
    (r) => (r.mode = 'PROBE'),
    (r) => (r.status = 'INVALID'),
  ]) {
    const input = structuredClone(q)
    const t = input.targets[1]
    t.cover.report.streamInventory[0].width++
    change(t.cover.report)
    const expected = evaluate(
      t.profile,
      { video: input.video, cover: t.cover },
      t.fields,
      t.capabilities,
      q.asOf
    )
    assert.notEqual(expected.state, 'ALLOW')
    const { same, next } = comparePreview(p, input)
    assert.equal(same, false)
    assert.deepEqual(next.targets[0], p.targets[0])
    assert.deepEqual(next.targets[1].decision, expected)
    input.targets.reverse()
    assert.equal(comparePreview(next, input).same, true)
  }
})

test('only preview data is projected, while decisions and digests still use original inputs', () => {
  const q = sample(),
    t = q.targets[0]
  const marker = 'local-diagnostics-only'
  const notes = { workDirectory: marker, details: [marker] }
  const time = { numerator: '20', denominator: '10', unit: 's' }
  for (const a of [q.video, t.cover]) {
    const r = a.report
    r.containerDuration = { ...time, source: 'format.duration', notes }
    Object.assign(r.streamInventory[0], {
      codec: 'example',
      language: null,
      startPts: '0',
      default: true,
      notes,
      streamDuration: { ...time, source: 'duration_ts', notes },
    })
    Object.assign(r.checkedStreams[0], { notes, range: { start: '0', end: '1', timeBase: '1/25', notes } })
  }
  const untouched = structuredClone(q)
  const p = plan(q)
  const card = p.targets[0]
  assert.equal(card.decision.state, 'ALLOW')
  assert.deepEqual(q, untouched)
  assert.ok(!JSON.stringify(p).includes(marker))
  for (const [view, source] of [
    [p.video, q.video],
    [card.cover, t.cover],
  ]) {
    assert.equal(view.reportDigest, digest(source.report))
    assert.deepEqual(view.containerDuration, { ...time, source: 'format.duration' })
    assert.deepEqual(view.inventory[0].streamDuration, { ...time, source: 'duration_ts' })
    assert.equal(view.inventory[0].codec, 'example')
    assert.equal(view.inventory[0].default, true)
    assert.equal(view.inventory[0].startPts, '0')
    assert.equal(view.inventory[0].language, null)
    assert.deepEqual(view.checked[0].range, { start: '0', end: '1', timeBase: '1/25' })
  }
  assert.equal(comparePreview(p, JSON.parse(JSON.stringify(q))).same, true)
  t.cover.report.checkedStreams[0].range.notes = { source: 'changed' }
  const { same, next } = comparePreview(p, q)
  assert.equal(same, false)
  assert.notEqual(next.targets[0].cover.reportDigest, card.cover.reportDigest)
  assert.deepEqual(next.targets[0].cover.checked, card.cover.checked)
  assert.deepEqual(next.targets[1], p.targets[1])
  // Filtering for display must never remove a finding from Specs.
  t.fields.editor = notes
  t.profile.duration = { ...time, durationBasis: 'CONTAINER', inclusive: true }
  const other = plan(q).targets[0]
  assert.ok(!JSON.stringify(other).includes(marker))
  assert.deepEqual(
    other.decision,
    evaluate(t.profile, { video: q.video, cover: t.cover }, t.fields, t.capabilities, q.asOf)
  )
  assert.equal(other.decision.state, 'UNRESOLVED')
  assert.ok(other.decision.issues.some((i) => i.code === 'UNKNOWN_FIELD'))
  assert.ok(other.decision.issues.some((i) => i.code === 'DURATION_UNKNOWN'))
})
test('reject impossible measurements even without platform limits, and preserve null or exact values', () => {
  const q = sample()
  delete q.targets[0].profile.cover
  const p = plan(q)
  for (const role of ['video', 'cover']) {
    for (const key of ['containerDuration', 'streamDuration']) {
      for (const [numerator, denominator] of [
        ['1', '0'],
        ['1', '00'],
        ['0', '-1'],
        ['-1', '1'],
        ['', '1'],
        ['1e4', '1'],
        ['1', 'NaN'],
        ['1', '1'.repeat(65)],
        ['1'.repeat(65), '1'],
      ]) {
        const current = structuredClone(q)
        const r = (role === 'video' ? current.video : current.targets[0].cover).report
        const entry = key === 'containerDuration' ? r : r.streamInventory[0]
        entry[key] = { numerator, denominator, unit: 's' }
        assert.throws(() => comparePreview(p, current), role === 'video' ? /INVALID_VIDEO/ : /INVALID_COVER/)
      }
    }
    for (const key of ['width', 'height', 'displayWidth', 'displayHeight'])
      for (const n of [-1, 0]) {
        const current = structuredClone(q)
        const r = (role === 'video' ? current.video : current.targets[0].cover).report
        r.streamInventory[0][key] = n
        assert.throws(() => plan(current), role === 'video' ? /INVALID_VIDEO/ : /INVALID_COVER/)
      }
  }
  const time = { numerator: '0', denominator: '1', unit: 's' }
  q.video.report.containerDuration = time
  q.video.report.streamInventory[0].streamDuration = {
    numerator: '9'.repeat(64),
    denominator: '7'.repeat(64),
    unit: 'ms',
  }
  q.targets[0].cover.report.streamInventory[0].width = null
  const preview = plan(q)
  assert.deepEqual(preview.video.containerDuration, time)
  assert.deepEqual(
    preview.video.inventory[0].streamDuration,
    q.video.report.streamInventory[0].streamDuration
  )
  assert.equal(preview.targets[0].cover.inventory[0].width, null)
  assert.equal(preview.targets[0].decision.state, 'ALLOW')
})

test('an unknown first measurement cannot mask later conflicts in a shared cover', () => {
  const q = sample()
  q.targets = [0, 1, 2, 3].map((i) => {
    const t = structuredClone(q.targets[0])
    t.capabilities.stableAccountId = t.capabilities.account.scope.stableAccountId = 'id-' + i
    if (i === 3) t.cover = asset('d', true)
    return t
  })
  const [unknown, first, second] = q.targets
  unknown.cover.report.streamInventory[0].width = null
  const original = plan(q)
  assert.deepEqual(
    original.targets.map((t) => t.decision.state),
    ['UNRESOLVED', 'ALLOW', 'ALLOW', 'ALLOW']
  )
  second.cover.report.streamInventory[0].width++
  for (const targets of [q.targets, q.targets.toReversed()]) {
    assert.throws(() => comparePreview(original, { ...q, targets }), /CONFLICTING_COVER/)
  }
  first.cover.report.checkedStreams = []
  const { same, next } = comparePreview(original, q)
  assert.equal(same, false)
  assert.deepEqual(
    next.targets.map((t) => t.decision.state),
    ['UNRESOLVED', 'UNRESOLVED', 'ALLOW', 'ALLOW']
  )
  assert.deepEqual(next.targets[3], original.targets[3])
})

test('an unrelated report cannot contribute measurements under the selected file identity', () => {
  const q = sample()
  q.targets[1].fields.title = '北碚'
  q.targets[1].cover = structuredClone(q.targets[0].cover)
  const time = { numerator: '3', denominator: '1', unit: 's', source: 'format.duration' }
  for (const a of [q.video, q.targets[0].cover]) a.report.containerDuration = time
  const original = plan(q)

  for (const role of ['video', 'cover']) {
    for (const mismatch of [
      (a) => (a.report.schema = 'Other/v1'),
      (a) => (a.report.inputSha256 = 'e'.repeat(64)),
      (a) => (a.report.inputSha256 = null),
      (a) => a.report.byteLength++,
      (a) => (a.report.byteLength = null),
      (a) => (a.sha256 = a.report.inputSha256 = ''),
      (a) => (a.byteLength = a.report.byteLength = -1),
    ]) {
      const input = structuredClone(q)
      const t = input.targets[0]
      const a = role === 'cover' ? t.cover : input.video
      mismatch(a)
      const { same, next } = comparePreview(original, input)
      const card = next.targets[0]
      const ref = role === 'cover' ? card.cover : next.video
      assert.equal(same, false)
      assert.deepEqual(ref, {
        sha256: a.sha256,
        byteLength: a.byteLength,
        primary: a.primary,
        reportDigest: digest(a.report),
        format: null,
        inventory: [],
        checked: [],
        containerDuration: null,
      })
      assert.deepEqual(
        card.decision,
        evaluate(t.profile, { video: input.video, cover: t.cover }, t.fields, t.capabilities, input.asOf)
      )
      assert.ok(card.decision.issues.some((i) => i.path === role && i.code === 'ASSET_MISMATCH'))
      if (role === 'cover') {
        assert.deepEqual(next.targets[1], original.targets[1])
        assert.deepEqual(next.video, original.video)
        assert.ok(card.steps.includes('UPLOAD_COVER'))
      } else {
        assert.ok(next.targets.every((c) => c.decision.actions.UPLOAD === 'UNRESOLVED'))
        assert.deepEqual(card.cover, original.targets[0].cover)
      }
      assert.equal(comparePreview(next, input).same, true)
      // The suppressed measurements are still part of the report digest.
      a.report.streamInventory[0].width++
      assert.equal(comparePreview(next, input).same, false)
    }
  }
  // Incomplete inspection of the right file still supplies useful diagnostics.
  q.targets[0].cover.report.status = 'INCOMPLETE'
  assert.deepEqual(plan(q).targets[0].cover.inventory, original.targets[0].cover.inventory)
})

test('a duration with an explicit source from the other clock is not displayed or substituted', () => {
  const q = sample()
  const stream = { numerator: '2000', denominator: '1', unit: 'ms', source: 'duration_ts' }
  const container = { numerator: '3', denominator: '1', unit: 's', source: 'format.duration' }
  const t = q.targets[0]
  for (const r of [q.video.report, t.cover.report]) {
    r.containerDuration = container
    r.streamInventory[0].streamDuration = stream
  }
  const original = plan(q)
  for (const swapStream of [true, false])
    for (const swapContainer of [true, false]) {
      const input = structuredClone(q)
      const target = input.targets[0]
      for (const r of [input.video.report, target.cover.report]) {
        if (swapStream) r.streamInventory[0].streamDuration = container
        if (swapContainer) r.containerDuration = stream
      }
      const { same, next } = comparePreview(original, input)
      assert.equal(same, !swapStream && !swapContainer)
      assert.equal(next.targets[0].decision.state, 'ALLOW')
      for (const ref of [next.video, next.targets[0].cover]) {
        assert.deepEqual(ref.containerDuration, swapContainer ? null : container)
        assert.deepEqual(ref.inventory[0].streamDuration, swapStream ? null : stream)
      }
      for (const durationBasis of ['PRIMARY_VIDEO', 'CONTAINER']) {
        target.profile.duration = {
          numerator: '5',
          denominator: '1',
          unit: 's',
          durationBasis,
          inclusive: true,
        }
        const card = plan(input).targets[0]
        const unknown = durationBasis === 'PRIMARY_VIDEO' ? swapStream : swapContainer
        assert.equal(
          card.decision.issues.some((i) => i.code === 'DURATION_UNKNOWN'),
          unknown
        )
        assert.deepEqual(
          card.decision,
          evaluate(
            target.profile,
            { video: input.video, cover: target.cover },
            target.fields,
            target.capabilities,
            input.asOf
          )
        )
        assert.equal(card.cover.reportDigest, digest(target.cover.report))
      }
    }
})

test('display axes need matching file evidence even when the target only limits encoded cover size', () => {
  for (const [metadata, display, expected] of [
    [{ rotation: 90 }, [160, 120], [160, 120]],
    [{ rotation: 270 }, [160, 9000], [160, null]],
    [{ rotation: 180 }, [1, 160], [null, 160]],
    [{ rotation: 0 }, [null, 160], [null, 160]],
    [{ rotation: null }, [120, 160], [null, null]],
    [{ rotation: 45 }, [120, 160], [null, null]],
    [{ pixelAspect: '2:1' }, [120, 160], [null, null]],
    [{ pixelAspect: null }, [120, 160], [null, null]],
    [{}, [160, 120], [160, 120]],
    [{}, [120, 120], [null, null]],
    [{ width: 160 }, [160, 160], [160, 160]],
    [{ width: null }, [120, 160], [null, 160]],
  ]) {
    const q = sample()
    const t = q.targets[0]
    const info = { ...metadata, displayWidth: display[0], displayHeight: display[1] }
    for (const a of [q.video, t.cover]) Object.assign(a.report.streamInventory[0], info)
    const p = plan(q)
    for (const ref of [p.video, p.targets[0].cover]) {
      const row = ref.inventory[0]
      assert.deepEqual([row.displayWidth, row.displayHeight], expected, JSON.stringify(info))
      assert.equal(row.width, q.video.report.streamInventory[0].width)
      assert.equal(row.height, 160)
    }
    assert.equal(p.targets[0].cover.reportDigest, digest(t.cover.report))
    assert.equal(p.targets[0].decision.actions.COVER, metadata.width === null ? 'UNRESOLVED' : 'ALLOW')
    // Selecting DISPLAY must not change the shared view. Check it against
    // the axes accepted by Specs, including an independent over-limit axis.
    t.profile.dimensions = { basis: 'DISPLAY', maxWidth: 100, maxHeight: 100 }
    const withLimits = plan(q)
    assert.deepEqual(withLimits.video, p.video)
    const d = withLimits.targets[0].decision
    assert.deepEqual(
      d,
      evaluate(t.profile, { video: q.video, cover: t.cover }, t.fields, t.capabilities, q.asOf)
    )
    assert.deepEqual(
      d.measurements.filter((m) => m.basis === 'DISPLAY').map((m) => m.actual),
      expected.filter((n) => n !== null)
    )
  }
})

test('stream durations use whole input ticks, independent of container time and decoder clock', () => {
  const q = sample()
  const t = q.targets[0]
  const r = q.video.report
  r.containerDuration = { numerator: '3', denominator: '1', unit: 's', source: 'format.duration' }
  r.checkedStreams[0].range = { start: '0', end: '10', timeBase: '1/25' }
  const original = plan(q)
  for (const [timeBase, numerator, denominator, unit, valid] of [
    ['1/25', '1001', '1', 'ms', false],
    ['1/30000', '1001', '1', 'ms', true],
    ['1001/30000', '1001', '1000', 's', true],
    ['1001/30000', '1', '1', 's', false],
    ['1/25', '0', '1', 's', true],
    ['1/1', '1' + '0'.repeat(62) + '1', '1' + '0'.repeat(63), 's', false],
    ['0/1', '1', '1', 's', false],
    ['1/0', '1', '1', 's', false],
    [null, '1', '1', 's', false],
  ]) {
    const time = { numerator, denominator, unit, source: 'duration_ts' }
    for (const a of [q.video, t.cover])
      Object.assign(a.report.streamInventory[0], { timeBase, streamDuration: time })
    delete t.profile.duration
    const { next } = comparePreview(original, q)
    assert.equal(next.targets[0].decision.state, 'ALLOW')
    for (const ref of [next.video, next.targets[0].cover])
      assert.deepEqual(ref.inventory[0].streamDuration, valid ? time : null)
    assert.deepEqual(next.video.containerDuration, r.containerDuration)
    assert.equal(next.video.reportDigest, digest(r))
    t.profile.duration = {
      durationBasis: 'PRIMARY_VIDEO',
      inclusive: true,
      numerator: '5',
      denominator: '1',
      unit: 's',
    }
    const preview = plan(q)
    assert.deepEqual(preview.video, next.video)
    assert.equal(preview.targets[0].decision.state, valid ? 'ALLOW' : 'UNRESOLVED')
    assert.deepEqual(
      preview.targets[0].decision,
      evaluate(t.profile, { video: q.video, cover: t.cover }, t.fields, t.capabilities, q.asOf)
    )
  }
})

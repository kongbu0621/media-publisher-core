import { test } from 'node:test'
import assert from 'node:assert/strict'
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

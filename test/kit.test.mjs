import assert from 'node:assert/strict'
import { test } from 'node:test'
import { asset } from '../examples/local.mjs'
import { prepareLocalKit } from '../dist/index.js'

function input() {
  return { platform: 'douyin', title: '北碚', description: '春\n夏', tags: ['两 个', '#话题'],
    video: asset(), cover: asset('b', true) }
}

test('local files have stable identities, separate tag boundaries and no delivery authority', () => {
  const source = input()
  source.video.report.diagnostics = { file: '/private/source' }
  const kit = prepareLocalKit(source)
  assert.equal(kit.destination.mode, 'LOCAL_ONLY')
  assert.equal(kit.destination.account, 'UNVERIFIED')
  assert.equal(kit.video.sha256, source.video.sha256)
  assert.equal(kit.cover.sha256, source.cover.sha256)
  assert.equal(kit.description, '春\n夏')
  assert.equal(JSON.stringify(kit).includes('/private/source'), false)
  assert.equal('steps' in kit || 'approval' in kit || 'status' in kit, false)
  assert.equal(prepareLocalKit(input()).digest, kit.digest)
  source.tags[0] = '改动'
  assert.deepEqual(kit.tags, ['两 个', '#话题'])
  for (const change of [{ tags: ['两 个 #话题'] }, { cover: undefined }, { platform: 'wechat-channels' },
    { title: '北碚二' }, { video: asset('d') }])
    assert.notEqual(prepareLocalKit({ ...input(), ...change }).digest, kit.digest)
})

test('a local kit requires complete bound evidence and explicit usable fields', () => {
  const incomplete = asset()
  incomplete.report.status = 'INCOMPLETE'
  for (const change of [{ video: incomplete }, { video: asset('c', true) }, { cover: asset() },
    { cover: { ...asset('c', true), byteLength: 1 } }, { video: { ...asset(), sha256: 'a'.repeat(64) } },
    { platform: 'alpha' }, { title: ' ' }, { tags: [''] }, { description: '\0' }, { tags: Array(1) }])
    assert.throws(() => prepareLocalKit({ ...input(), ...change }))
})

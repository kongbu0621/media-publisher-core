import { validateEvidence } from '@kongbu0621/media-quality-core/evidence'
import { digest, pilotFacts, type Asset, type PilotPlatform } from '@kongbu0621/media-platform-specs'
import { toUSVString } from 'node:util'

interface KitInput {
  platform: PilotPlatform
  video: Asset
  cover?: Asset
  title: string
  description: string
  tags: readonly string[]
}

function media(asset: Asset, role: 'VIDEO' | 'COVER') {
  const { sha256, byteLength, primary, report } = asset
  const check = validateEvidence(report, { role, primary, expected: { sha256, byteLength } })
  if (check.state !== 'ALLOW') throw Error(role === 'VIDEO' ? '请重新检测视频' : '请重新检测封面')
  return { sha256, byteLength, primary, format: report.format }
}

function text(value: unknown) {
  if (typeof value !== 'string' || toUSVString(value) !== value || value.includes('\0'))
    throw Error('请检查文案字符')
  return value
}

// No preflight ALLOW, delivery, intent, account, authorization or receipt.
// The caller must copy and verify each file against the returned identity.
export function prepareLocalKit(input: KitInput) {
  const { platform, video, cover, title, description, tags } = structuredClone(input)
  if (!text(title).trim() || !Array.isArray(tags) || Array.from(tags).some(t => !text(t).trim()))
    throw Error('请填写标题并移除空标签')
  const content = {
    schema: 'LocalKit/v1' as const, destination: pilotFacts(platform),
    video: media(video, 'VIDEO'), cover: cover === undefined ? null : media(cover, 'COVER'),
    title, description: text(description), tags: [...tags],
  }
  return { ...content, digest: digest(content) }
}
export type LocalKit = ReturnType<typeof prepareLocalKit>

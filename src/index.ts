import { digest, evaluate, exampleCapabilities, exampleProfiles } from '@kongbu0621/media-platform-specs'
import type { Asset, Capabilities, Decision, Fields, Profile } from '@kongbu0621/media-platform-specs'

export interface Target {
  profile: Profile
  capabilities: Capabilities
  /** Resolved final text, never a mutable reference to a draft. */
  fields: Fields
  cover?: Asset
}
export interface PreviewInput {
  video: Asset
  targets: readonly Target[]
  asOf: number
}
export interface PreviewCard {
  platform: string
  entry: string
  stableAccountId: string
  fields: Fields
  cover: ReturnType<typeof reference> | null
  steps: readonly string[]
  revision: string
  decision: Decision
}
export interface Preview {
  schema: 'PreviewPlan/v1'
  mode: 'LOCAL_ONLY'
  video: ReturnType<typeof reference>
  targets: readonly PreviewCard[]
  planDigest: string
  asOf: number
}
function reference(asset: Asset) {
  return {
    sha256: asset.sha256,
    byteLength: asset.byteLength,
    primary: asset.primary,
    format: asset.report.format,
    reportDigest: digest(asset.report),
    inventory: asset.report.streamInventory,
    checked: asset.report.checkedStreams,
    containerDuration: asset.report.containerDuration,
  }
}
function freeze<T>(value: T): Readonly<T> {
  if (value && typeof value === 'object') for (const item of Object.values(value)) freeze(item)
  return Object.freeze(value)
}
const compare = (a: string, b: string) => (a === b ? 0 : a < b ? -1 : 1)
const valid = (s: string) => typeof s === 'string' && !!s.trim() && s === s.trim()

/** Pure preflight. No credentials, approval, transport or remote write method. */
export function plan(input: PreviewInput): Readonly<Preview> {
  // Reject non-JSON numbers and malformed Unicode before taking a value snapshot.
  digest(input)
  const { video, targets, asOf } = structuredClone(input)
  if (!targets.length || !Number.isSafeInteger(asOf) || asOf < 0) throw TypeError('INVALID_PLAN')
  const ids = new Set<string>()
  const cards: PreviewCard[] = targets
    .map(({ profile, capabilities, fields, cover }) => {
      const { platform, entry } = profile.selector
      const { stableAccountId, requested } = capabilities
      if (![platform, entry, stableAccountId].every(valid)) throw TypeError('INVALID_TARGET')
      const key = JSON.stringify([platform, stableAccountId])
      if (ids.has(key)) throw Error('DUPLICATE_TARGET')
      ids.add(key)
      if (
        !requested.includes('UPLOAD') ||
        requested.some((a) => a !== 'UPLOAD' && a !== 'SUBMIT') ||
        new Set(requested).size !== requested.length ||
        requested[0] !== 'UPLOAD' ||
        fields.scheduleAt !== undefined
      )
        throw TypeError('UNSUPPORTED_PREVIEW_SCOPE')
      const decision = evaluate(profile, { video, ...(cover ? { cover } : {}) }, fields, capabilities, asOf)
      return {
        platform,
        entry,
        stableAccountId,
        fields,
        cover: cover ? reference(cover) : null,
        steps: [
          'UPLOAD_VIDEO',
          ...(cover ? ['UPLOAD_COVER'] : []),
          ...(requested.includes('SUBMIT') ? ['FINAL_SUBMIT'] : []),
        ],
        revision: profile.revision,
        decision,
      }
    })
    .sort((a, b) => compare(a.platform, b.platform) || compare(a.stableAccountId, b.stableAccountId))
  const content = {
    schema: 'PreviewPlan/v1',
    mode: 'LOCAL_ONLY',
    video: reference(video),
    targets: cards,
  } as const
  // The evaluation instant is audit metadata. The decision and its evidence window
  // remain in the digest, so expiry or a changed source invalidates the preview.
  const planDigest = digest({
    ...content,
    targets: cards.map(({ decision, ...card }) => {
      const { asOf: instant, ...bound } = decision
      return { ...card, decision: bound }
    }),
  })
  return freeze({ ...content, planDigest, asOf })
}

export function comparePreview(previous: Preview, current: PreviewInput) {
  const next = plan(current)
  return { same: previous.planDigest === next.planDigest, next }
}

/** Fixtures expose only local capability facts. They never open a platform. */
export function simulatedTargets(): Pick<Target, 'profile' | 'capabilities'>[] {
  return exampleProfiles().map((profile) => ({
    profile,
    capabilities: exampleCapabilities(profile, 'demo-' + profile.selector.platform),
  }))
}

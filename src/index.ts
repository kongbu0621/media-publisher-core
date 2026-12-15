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

type AssetReference = Pick<Asset, 'sha256' | 'byteLength' | 'primary'> &
  Pick<Asset['report'], 'format' | 'containerDuration'> & {
    reportDigest: string
    inventory: Asset['report']['streamInventory']
    checked: Asset['report']['checkedStreams']
  }

// Inputs remain the caller's. The preview is frozen at every level.
type Frozen<T> = T extends object ? { readonly [K in keyof T]: Frozen<T[K]> } : T
export type PreviewCard = Frozen<{
  platform: string
  entry: string
  stableAccountId: string
  fields: Fields
  cover: AssetReference | null
  steps: readonly string[]
  revision: string
  decision: Decision
}>
export type Preview = Frozen<{
  schema: 'PreviewPlan/v1'
  mode: 'LOCAL_ONLY'
  video: AssetReference
  targets: readonly PreviewCard[]
  planDigest: string
  asOf: number
}>

const record = (x: unknown) => x !== null && typeof x === 'object' && !Array.isArray(x)
const only = (x: object, keys: readonly string[]) =>
  record(x) && Object.keys(x).every((k) => keys.includes(k))
const valid = (s: string) => typeof s === 'string' && !!s.trim() && s === s.trim()
const instant = (n: number) => Number.isSafeInteger(n) && n >= 0

// Check only what we need to construct the reference. Specs owns the
// verdict on binding, stream coverage, media kind and platform limits.
function reference(asset: Asset, role: 'VIDEO' | 'COVER'): AssetReference {
  const report = asset?.report
  if (
    !only(asset, ['sha256', 'byteLength', 'primary', 'report']) ||
    typeof asset.sha256 !== 'string' ||
    !Number.isSafeInteger(asset.byteLength) ||
    !Number.isSafeInteger(asset.primary) ||
    !record(report) ||
    (report.format !== null && typeof report.format !== 'string') ||
    !Array.isArray(report.streamInventory) ||
    !Array.isArray(report.checkedStreams) ||
    (report.containerDuration !== null && !record(report.containerDuration))
  )
    throw TypeError('INVALID_' + role)
  return {
    sha256: asset.sha256,
    byteLength: asset.byteLength,
    primary: asset.primary,
    format: report.format,
    reportDigest: digest(report),
    inventory: report.streamInventory,
    checked: report.checkedStreams,
    containerDuration: report.containerDuration,
  }
}
function freeze<T>(value: T): Frozen<T> {
  if (value && typeof value === 'object') for (const item of Object.values(value)) freeze(item)
  return Object.freeze(value) as Frozen<T>
}
const compare = (a: string, b: string) => (a === b ? 0 : a < b ? -1 : 1)

function cardFor(target: Target, video: Asset, asOf: number, ids: Set<string>): PreviewCard {
  if (
    !only(target, ['profile', 'capabilities', 'fields', 'cover']) ||
    !record(target.profile?.selector) ||
    !record(target.capabilities) ||
    !record(target.fields)
  )
    throw TypeError('INVALID_TARGET')
  const { profile, capabilities, fields, cover } = target
  const { platform, entry } = profile.selector
  const { stableAccountId, requested } = capabilities
  if (![platform, entry, stableAccountId].every(valid) || typeof profile.revision !== 'string')
    throw TypeError('INVALID_TARGET')
  const key = JSON.stringify([platform, stableAccountId])
  if (ids.has(key)) throw Error('DUPLICATE_TARGET')
  ids.add(key)
  if (
    !Array.isArray(requested) ||
    requested[0] !== 'UPLOAD' ||
    !(requested.length === 1 || (requested.length === 2 && requested[1] === 'SUBMIT')) ||
    fields.scheduleAt !== undefined
  )
    throw TypeError('UNSUPPORTED_PREVIEW_SCOPE')

  // A missing cover is distinct from a supplied invalid cover. Use one
  // presence decision for the reference, the facts and the ordered steps.
  const facts = cover === undefined ? { video } : { video, cover }
  const coverRef = facts.cover === undefined ? null : reference(facts.cover, 'COVER')
  return {
    platform,
    entry,
    stableAccountId,
    fields,
    cover: coverRef,
    steps: [
      'UPLOAD_VIDEO',
      ...(coverRef === null ? [] : ['UPLOAD_COVER']),
      ...(requested.includes('SUBMIT') ? ['FINAL_SUBMIT'] : []),
    ],
    revision: profile.revision,
    decision: evaluate(profile, facts, fields, capabilities, asOf),
  }
}

/** Pure preflight. No credentials, approval, transport or remote write method. */
export function plan(input: PreviewInput): Preview {
  // Validate data descriptors before reading any values. Materialize the
  // JSON representation used for replay (including -0 as 0).
  digest(input)
  if (
    !only(input, ['video', 'targets', 'asOf']) ||
    !Array.isArray(input.targets) ||
    !input.targets.length ||
    !instant(input.asOf)
  )
    throw TypeError('INVALID_PLAN')
  const { video, targets, asOf } = JSON.parse(JSON.stringify(input)) as PreviewInput
  const videoRef = reference(video, 'VIDEO')
  const ids = new Set<string>()
  const cards = targets
    .map((target) => cardFor(target, video, asOf, ids))
    .sort((a, b) => compare(a.platform, b.platform) || compare(a.stableAccountId, b.stableAccountId))
  const content = {
    schema: 'PreviewPlan/v1',
    mode: 'LOCAL_ONLY',
    video: videoRef,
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

export function comparePreview(previous: Preview, current: PreviewInput): { same: boolean; next: Preview } {
  const next = plan(current)
  // A stored digest alone says nothing about the card actually displayed.
  // Compare every field with the fresh projection at the old audit instant.
  const stored = digest(previous)
  const asOf = previous?.asOf
  const same =
    instant(asOf) &&
    previous.planDigest === next.planDigest &&
    next.targets.every(
      ({ decision: { window } }) => !window || (asOf >= window.startsAt && asOf < window.expiresAt)
    ) &&
    stored ===
      digest({
        ...next,
        asOf,
        targets: next.targets.map(({ decision, ...card }) => ({ ...card, decision: { ...decision, asOf } })),
      })
  return { same, next }
}

/** Fixtures expose only local capability facts. They never open a platform. */
export function simulatedTargets(): Pick<Target, 'profile' | 'capabilities'>[] {
  return exampleProfiles().map((profile) => ({
    profile,
    capabilities: exampleCapabilities(profile, 'demo-' + profile.selector.platform),
  }))
}

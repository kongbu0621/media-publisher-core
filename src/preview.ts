import { digest, evaluate, evaluateVerified, exampleCapabilities, exampleProfiles } from '@kongbu0621/media-platform-specs'
import type { Asset, Capabilities, Decision, Fields, Profile } from '@kongbu0621/media-platform-specs'

import { type AssetReference, record, only, previewFields, reference } from './preview-data.js'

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

const valid = (s: string) => typeof s === 'string' && !!s.trim() && s === s.trim() && !s.includes('\0')
const instant = (n: number) => Number.isSafeInteger(n) && n >= 0

function freeze<T>(value: T): Frozen<T> {
  if (value && typeof value === 'object') for (const item of Object.values(value)) freeze(item)
  return Object.freeze(value) as Frozen<T>
}
const compare = (a: string, b: string) => (a === b ? 0 : a < b ? -1 : 1)

function cardFor(target: Target, video: Asset, asOf: number, ids: Set<string>, decide: typeof evaluate): PreviewCard {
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
    fields: previewFields(fields),
    cover: coverRef,
    steps: [
      'UPLOAD_VIDEO',
      ...(coverRef === null ? [] : ['UPLOAD_COVER']),
      ...(requested.includes('SUBMIT') ? ['FINAL_SUBMIT'] : []),
    ],
    revision: profile.revision,
    decision: decide(profile, facts, fields, capabilities, asOf),
  }
}

function snapshot(input: PreviewInput): PreviewInput {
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
  return JSON.parse(JSON.stringify(input)) as PreviewInput
}

// Compare only file facts supported by Specs, independent of platform limits
// or capability verdicts. A disputed input cannot invalidate another card.
function checkSharedCovers(cards: readonly PreviewCard[]) {
  type Facts = { byteLength: number; format: string | null; width: number | null; height: number | null }
  const seen = new Map<string, Facts>()
  for (const { cover, decision } of cards) {
    if (cover === null) continue
    // Limit and rule findings do not dispute the media. Missing dimensions
    // are handled one axis at a time, without inventing a measurement.
    const disputed = decision.issues.some(
      ({ path, code }) =>
        (path === 'cover' || path.startsWith('cover.')) &&
        !['LIMIT', 'DIMENSION_UNKNOWN', 'UNKNOWN_RULE'].includes(code)
    )
    if (disputed) continue
    const { sha256, byteLength, format, inventory } = cover
    const image = inventory[0]
    if (!image) continue
    const known = seen.get(sha256) ?? { byteLength, format, width: null, height: null }
    if (known.byteLength !== byteLength || known.format !== format) throw TypeError('CONFLICTING_COVER')
    for (const key of ['width', 'height'] as const) {
      const value = image[key]
      if (value === null || value <= 0) continue
      if (known[key] !== null && known[key] !== value) throw TypeError('CONFLICTING_COVER')
      known[key] = value
    }
    seen.set(sha256, known)
  }
}

function project({ video, targets }: PreviewInput, asOf: number, decide = evaluate): Preview {
  const videoRef = reference(video, 'VIDEO')
  const ids = new Set<string>()
  const cards = targets
    .map((target) => cardFor(target, video, asOf, ids, decide))
    .sort((a, b) => compare(a.platform, b.platform) || compare(a.stableAccountId, b.stableAccountId))
  checkSharedCovers(cards)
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

/** Pure preflight. No credentials, approval, transport or remote write method. */
export function plan(input: PreviewInput): Preview {
  const data = snapshot(input)
  return project(data, data.asOf)
}

export function comparePreview(previous: Preview, current: PreviewInput): { same: boolean; next: Preview } {
  const data = snapshot(current)
  const next = project(data, data.asOf)
  const stored = digest(previous)
  const asOf = previous?.asOf
  if (!instant(asOf) || previous.planDigest !== next.planDigest) return { same: false, next }

  // Re-evaluate the same inputs at the recorded instant. A null window
  // can mean one or more sources were expired, revoked or not yet valid.
  const replay = asOf === next.asOf ? next : project(data, asOf)
  return { same: stored === digest(replay), next }
}

/** Fixtures expose only local capability facts. They never open a platform. */
export function simulatedTargets(): Pick<Target, 'profile' | 'capabilities'>[] {
  return exampleProfiles().map((profile) => ({
    profile,
    capabilities: exampleCapabilities(profile, 'demo-' + profile.selector.platform),
  }))
}

// The engine requires a current full inspection for every write. A local
// preview can also be reconstructed from a historical projection.
export function forDelivery(input: PreviewInput): Preview {
  const data = snapshot(input)
  const preview = project(data, data.asOf, evaluateVerified)
  if (preview.targets.every(t => t.decision.state === 'ALLOW')) {
    // Cross-target agreement is a property of this plan. Validation of
    // each individual measurement belongs to the inspection provider.
    const directions = new Map<string, string>()
    for (const { cover } of data.targets) {
      if (!cover) continue
      const { sha256, primary, report } = cover
      const context = digest([sha256, primary, report.configDigest, report.toolchainDigest])
      const stream = report.streamInventory.find(row => row.index === primary)!
      const value = digest([stream.rotation ?? null, stream.displayWidth, stream.displayHeight])
      if (directions.has(context) && directions.get(context) !== value) throw TypeError('CONFLICTING_COVER')
      directions.set(context, value)
    }
  }
  return preview
}

import { digest } from '@kongbu0621/media-platform-specs'
import type { Asset, Fields } from '@kongbu0621/media-platform-specs'

export type AssetReference = Pick<Asset, 'sha256' | 'byteLength' | 'primary'> &
  Pick<Asset['report'], 'format' | 'containerDuration'> & {
    reportDigest: string
    inventory: Asset['report']['streamInventory']
    checked: Asset['report']['checkedStreams']
  }

export const record = (x: unknown) => x !== null && typeof x === 'object' && !Array.isArray(x)
export const only = (x: object, keys: readonly string[]) =>
  record(x) && Object.keys(x).every((k) => keys.includes(k))

const optionalText = (s: unknown) => s === undefined || typeof s === 'string'
const nullableNumber = (n: unknown) => n === null || Number.isSafeInteger(n)

// Only validate data exposed on a PreviewCard. A null measurement, a failed
// decode, or a type-correct but contradictory value still goes to Specs.
export function checkFields(f: Fields) {
  if (
    !optionalText(f.title) ||
    !optionalText(f.description) ||
    !optionalText(f.visibility) ||
    (f.declaration !== undefined && typeof f.declaration !== 'boolean') ||
    (f.tags !== undefined && (!Array.isArray(f.tags) || !f.tags.every((t) => typeof t === 'string')))
  )
    throw TypeError('INVALID_FIELDS')
}

type Report = Asset['report']
function duration(d: Report['containerDuration']) {
  return (
    d === null ||
    (record(d) &&
      typeof d.numerator === 'string' &&
      typeof d.denominator === 'string' &&
      (d.unit === 's' || d.unit === 'ms') &&
      (d.source === undefined || d.source === 'duration_ts' || d.source === 'format.duration'))
  )
}
function streamRow(s: Report['streamInventory'][number]) {
  return (
    record(s) &&
    Number.isSafeInteger(s.index) &&
    typeof s.kind === 'string' &&
    typeof s.attached === 'boolean' &&
    nullableNumber(s.width) &&
    nullableNumber(s.height) &&
    (s.displayWidth === undefined || nullableNumber(s.displayWidth)) &&
    (s.displayHeight === undefined || nullableNumber(s.displayHeight)) &&
    (s.rotation === undefined || nullableNumber(s.rotation)) &&
    (s.pixelAspect === null || optionalText(s.pixelAspect)) &&
    (s.timeBase === null || optionalText(s.timeBase)) &&
    (s.declaredFrames === null || optionalText(s.declaredFrames)) &&
    duration(s.streamDuration)
  )
}
function checkedRow(s: Report['checkedStreams'][number]) {
  if (
    !record(s) ||
    !Number.isSafeInteger(s.index) ||
    typeof s.mode !== 'string' ||
    typeof s.status !== 'string' ||
    !Number.isSafeInteger(s.frames) ||
    typeof s.reason !== 'string' ||
    !nullableNumber(s.exitCode)
  )
    return false
  const r = s.range
  return (
    r === undefined ||
    r === null ||
    (record(r) && typeof r.start === 'string' && typeof r.end === 'string' && typeof r.timeBase === 'string')
  )
}

// Check only what we need to construct the reference. Specs owns the
// verdict on binding, stream coverage, media kind and platform limits.
export function reference(asset: Asset, role: 'VIDEO' | 'COVER'): AssetReference {
  const report = asset?.report
  if (
    !only(asset, ['sha256', 'byteLength', 'primary', 'report']) ||
    typeof asset.sha256 !== 'string' ||
    !Number.isSafeInteger(asset.byteLength) ||
    !Number.isSafeInteger(asset.primary) ||
    !record(report) ||
    (report.format !== null && typeof report.format !== 'string') ||
    !Array.isArray(report.streamInventory) ||
    !report.streamInventory.every(streamRow) ||
    !Array.isArray(report.checkedStreams) ||
    !report.checkedStreams.every(checkedRow) ||
    !duration(report.containerDuration)
  )
    throw TypeError('INVALID_' + role)
  return {
    sha256: asset.sha256,
    byteLength: asset.byteLength,
    primary: asset.primary,
    format: report.format,
    reportDigest: digest(report),
    // Older JSON projections can omit display axes. Only the view exposes
    // these missing values as null. Keep the report and its digest intact.
    inventory: report.streamInventory.map((row: Report['streamInventory'][number]) => ({
      ...row,
      displayWidth: row.displayWidth ?? null,
      displayHeight: row.displayHeight ?? null,
    })),
    checked: report.checkedStreams,
    containerDuration: report.containerDuration,
  }
}

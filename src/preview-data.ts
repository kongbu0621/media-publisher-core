import { digest } from '@kongbu0621/media-platform-specs'
import type { Asset, Fields } from '@kongbu0621/media-platform-specs'

type Report = Asset['report']
// Optional facts emitted by Quality in addition to the Specs projection.
type Stream = Report['streamInventory'][number] & {
  default?: boolean
  codec?: string | null
  language?: string | null
  startPts?: string | null
}
type Checked = Report['checkedStreams'][number]

export type AssetReference = Pick<Asset, 'sha256' | 'byteLength' | 'primary'> &
  Pick<Asset['report'], 'format' | 'containerDuration'> & {
    reportDigest: string
    inventory: readonly Stream[]
    checked: Asset['report']['checkedStreams']
  }

export const record = (x: unknown) => x !== null && typeof x === 'object' && !Array.isArray(x)
export const only = (x: object, keys: readonly string[]) =>
  record(x) && Object.keys(x).every((k) => keys.includes(k))

// Only project contracted values onto the card. The original JSON, including
// any producer extensions, remains the input to evaluate() and digest().
function pick<T extends object, K extends keyof T>(source: T, keys: readonly K[]): Pick<T, K> {
  return Object.fromEntries(
    keys.filter((key) => Object.hasOwn(source, key)).map((key) => [key, source[key]])
  ) as Pick<T, K>
}

const optionalText = (s: unknown) => s === undefined || typeof s === 'string'
const dimension = (n: number | null) => n === null || (Number.isSafeInteger(n) && n > 0)
const nullableNumber = (n: unknown) => n === null || Number.isSafeInteger(n)

// Only validate data exposed on a PreviewCard. A null measurement, a failed
// decode, or a type-correct but contradictory value still goes to Specs.
export function previewFields(f: Fields): Fields {
  if (
    !optionalText(f.title) ||
    !optionalText(f.description) ||
    !optionalText(f.visibility) ||
    (f.declaration !== undefined && typeof f.declaration !== 'boolean') ||
    (f.tags !== undefined && (!Array.isArray(f.tags) || !f.tags.every((t) => typeof t === 'string')))
  )
    throw TypeError('INVALID_FIELDS')
  return pick(f, ['title', 'description', 'tags', 'visibility', 'declaration'])
}

function duration(d: Report['containerDuration']) {
  return (
    d === null ||
    (record(d) &&
      typeof d.numerator === 'string' &&
      /^\d{1,64}$/.test(d.numerator) &&
      typeof d.denominator === 'string' &&
      /^[1-9]\d{0,63}$/.test(d.denominator) &&
      (d.unit === 's' || d.unit === 'ms') &&
      (d.source === undefined || d.source === 'duration_ts' || d.source === 'format.duration'))
  )
}
function streamRow(s: Stream) {
  return (
    record(s) &&
    Number.isSafeInteger(s.index) &&
    typeof s.kind === 'string' &&
    typeof s.attached === 'boolean' &&
    dimension(s.width) &&
    dimension(s.height) &&
    (s.displayWidth === undefined || dimension(s.displayWidth)) &&
    (s.displayHeight === undefined || dimension(s.displayHeight)) &&
    (s.default === undefined || typeof s.default === 'boolean') &&
    (s.codec === null || optionalText(s.codec)) &&
    (s.language === null || optionalText(s.language)) &&
    (s.startPts === null || optionalText(s.startPts)) &&
    (s.rotation === undefined || nullableNumber(s.rotation)) &&
    (s.pixelAspect === null || optionalText(s.pixelAspect)) &&
    (s.timeBase === null || optionalText(s.timeBase)) &&
    (s.declaredFrames === null || optionalText(s.declaredFrames)) &&
    duration(s.streamDuration)
  )
}
function checkedRow(s: Checked) {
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

function timeView(time: Report['containerDuration'], expected: 'duration_ts' | 'format.duration') {
  // Older reports can omit the source. Never label an explicit measurement
  // from another clock as if it had been taken from this one.
  if (time === null || (time.source !== undefined && time.source !== expected)) return null
  return pick(time, ['unit', 'source', 'numerator', 'denominator'])
}
function streamView(row: Stream): Stream {
  return {
    ...pick(row, [
      'index',
      'kind',
      'attached',
      'width',
      'height',
      'rotation',
      'pixelAspect',
      'timeBase',
      'declaredFrames',
      'default',
      'codec',
      'language',
      'startPts',
    ]),
    // Older JSON projections may omit either axis.
    displayWidth: row.displayWidth ?? null,
    displayHeight: row.displayHeight ?? null,
    streamDuration: timeView(row.streamDuration, 'duration_ts'),
  }
}
function checkedView(row: Checked): Checked {
  const result: Checked = pick(row, ['index', 'mode', 'status', 'reason', 'frames', 'exitCode'])
  if (row.range !== undefined)
    result.range = row.range === null ? null : pick(row.range, ['start', 'end', 'timeBase'])
  return result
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
  const identity = { ...pick(asset, ['sha256', 'byteLength', 'primary']), reportDigest: digest(report) }
  // The view labels measurements with the selected file's identity. Keep
  // diagnostics for a partial inspection of that file, never for another file.
  if (
    report.schema !== 'Inspection/v1' ||
    !/^[0-9a-f]{64}$/.test(asset.sha256) ||
    asset.sha256 !== report.inputSha256 ||
    asset.byteLength < 0 ||
    asset.byteLength !== report.byteLength
  )
    return { ...identity, format: null, inventory: [], checked: [], containerDuration: null }
  return {
    ...identity,
    format: report.format,
    inventory: report.streamInventory.map(streamView),
    checked: report.checkedStreams.map(checkedView),
    containerDuration: timeView(report.containerDuration, 'format.duration'),
  }
}

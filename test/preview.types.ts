import { assertSharedCovers, plan, comparePreview, type PreviewInput, type PreviewCard } from '../dist/index.js'

// Compile against the generated declarations. A runtime Array.isArray guard
// must not erase the stream types in the public snapshot.
declare const input: PreviewInput
assertSharedCovers(input.targets.flatMap(t => t.cover ? [t.cover] : []))
const previous = plan(input)
const card: PreviewCard = comparePreview(previous, input).next.targets[0]!
const frames: number = card.cover!.checked[0]!.frames
const kind: string = previous.video.inventory[0]!.kind

const codec: string | null | undefined = card.cover!.inventory[0]!.codec
// @ts-expect-error optional Quality metadata is read-only
card.cover!.inventory[0]!.codec = codec ?? null
// @ts-expect-error stream fields are known
void previous.video.inventory[0]!.missingField
// @ts-expect-error individual checked rows are frozen too
card.cover!.checked[0]!.frames = frames
// @ts-expect-error a preview cannot be changed through a field reference
card.fields.title = kind
// @ts-expect-error a preview cannot be changed through a nested decision
card.decision.actions.COVER = 'ALLOW'
// @ts-expect-error omit the cover property instead of passing null
input.targets[0]!.cover = null

input.targets[0]!.fields.title = 'updated'
delete input.targets[0]!.cover

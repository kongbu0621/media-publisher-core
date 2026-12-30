import {
  Publisher, createPlan, approvalFor, type Destination, type PlanInput, type Receipt,
  type Media, type Options, type TargetView, type Sender, type Reply, type Challenge
} from '@kongbu0621/media-publisher-core/engine'
import { SimulatedHost, SimulatedPlatform } from '@kongbu0621/media-publisher-core/simulation'
import type { Preview, Target } from '@kongbu0621/media-publisher-core'
const text = { title: '北碚' }
const previewFields: Target['fields'] = text
const immediate: Destination['fields'] = { ...text, visibility: 'private' }
// @ts-expect-error a delivery target must choose visibility explicitly
const missingVisibility: Destination['fields'] = text
const scheduled = { ...immediate, scheduleAt: 800 }
// @ts-expect-error even a prebuilt fields object cannot schedule an immediate plan
const future: Destination['fields'] = scheduled
declare const input: PlanInput
declare const preview: Preview
declare const media: Media
declare const challenge: Challenge
const deadline: number | undefined = challenge.objectsExpireAt
// @ts-expect-error the exclusive deadline must be an integer timestamp
challenge.objectsExpireAt = '100'
const adapter = new SimulatedPlatform('test')
const host = new SimulatedHost('test', adapter)
const opts: Options = { directory: 'test', host, adapter, media }
const p = new Publisher(opts)
const liveStorage: void = p.assertStorage()
const plan = createPlan(input)
const approval = approvalFor('req', 'approval', plan, 0, 200, 'me', 'ref')
host.approve(plan, approval)
const t: TargetView = p.confirm('req', plan, approval).targets[0]!
const checked: void = p.assertRequestIndex(['req'] as const)
// @ts-expect-error index checks take request IDs, not target views
p.assertRequestIndex([t])
const r: Receipt = t.observations[0]!
void p.reconcile(t.targetId)
void p.run(t.targetId, t.version)
// @ts-expect-error a preview cannot be registered
p.confirm('req', preview, approval)
// @ts-expect-error no raw receipt injection port on the engine
p.observe(r)
// @ts-expect-error a write must include a version
void p.run(t.targetId)
// @ts-expect-error a trusted host must be supplied
new Publisher({ directory: 'test', adapter, media })
const sender: Sender = adapter
const reply: Reply = { nonce: 'n', allowed: true, now: 10 }
reply.pending = [{ targetId: r.targetId, operationId: r.operationId }]
// @ts-expect-error an unresolved link needs both IDs
reply.pending = [{ targetId: r.targetId }]
// @ts-expect-error a progress read is synchronous
sender.progress = async () => 'stamp'
const lookup = host.approveLookup(p.lookupScope(t.targetId),
  {lookupId:'query', startsAt:101, expiresAt:200, authorizationRef:'read', approvedBy:'user'})
void p.reconcile(t.targetId, t.version, lookup)
host.revokeLookup(lookup.lookupId)
// @ts-expect-error a query grant cannot approve submission
host.approve(plan, lookup)
// @ts-expect-error a publish grant cannot substitute for an explicit read grant
void p.reconcile(t.targetId, t.version, approval)

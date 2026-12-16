// Exercise a real alpha.2 through alpha.6 database, without reproducing its schema in the test.
// Usage: node test/upgrade.mjs /path/to/built/prior
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Publisher, inspect, createPlan } from '../dist/engine.js'
import { SimulatedHost, SimulatedPlatform } from '../dist/simulation.js'
import { media, input } from '../examples/local.mjs'
import { sql } from './support.mjs'

const prior = resolve(process.argv[2])
const here = fileURLToPath(new URL('../', import.meta.url))
const version = JSON.parse(readFileSync(join(prior,'package.json'))).version
const legacy = version === '0.1.0-alpha.2'
const renumbered = version === '0.1.0-alpha.4'
const aspect = version === '0.1.0-alpha.5' || version === '0.1.0-alpha.6'
assert.ok(legacy || version === '0.1.0-alpha.3' || renumbered || aspect)
const epoch = randomUUID()
function worker(root, dir, mode) {
  const r = spawnSync(process.execPath, [join(root, 'test/worker.mjs'), dir, mode, epoch], {encoding:'utf8'})
  assert.ifError(r.error)
  if (root === prior) assert.equal(r.signal, 'SIGKILL', r.stderr)
  else {
    assert.equal(r.status, 0, r.stderr)
    return JSON.parse(r.stdout)
  }
}

for (const mode of ['received', 'before']) {
  const directory = mkdtempSync(join(tmpdir(), 'p0br-upgrade-'))
  try {
    worker(prior, directory, mode)
    const hits = () => sql(directory,'SELECT subject,op FROM hits ORDER BY seq','receiver')
    const before = hits()
    assert.equal(before.length, mode === 'received' ? 2 : 1)
    if (mode === 'received') {
      for (let i = 0; i < 4; i++) {
        assert.deepEqual(worker(here, directory, 'resume'), ['PUBLISHED', 'UNKNOWN'])
        assert.deepEqual(hits(), before)
      }
      assert.deepEqual(worker(here, directory, 'resolve'), ['PUBLISHED', 'PUBLISHED'])
    }
    const adapter = new SimulatedPlatform(directory)
    const host = new SimulatedHost(directory, adapter, {clock: () => 100, current: nonce => ({nonce, epoch, active: true})})
    const old = inspect(directory, 'demo', host)
    assert.equal(old.verified, mode === 'received' ? 2 : 1)
    const p = new Publisher({directory, adapter, host, media})
    try {
      p.recover()
      const {command: {plan,approval}} = JSON.parse(sql(directory, 'SELECT data FROM commands')[0].data)
      if (legacy) assert.throws(() => host.approve(plan,approval), /UNAPPROVABLE_PLAN/)
      else host.approve(plan, approval)
      const batch = p.confirm('demo', plan, approval)
      assert.deepEqual(batch, old)
      const [first, second] = batch.targets
      assert.equal(first.verified,true)
      if (mode === 'before') {
        assert.equal(second.state,'QUEUED')
        if (legacy) {
          assert.equal(second.next,'NONE')
          await assert.rejects(p.run(second.targetId,second.version), /MEDIA_RECHECK_REQUIRED/)
        } else assert.equal(second.next, 'RUN')
        p.withdraw('demo', plan, approval, second)
        assert.equal(p.target(second.targetId).state, 'CANCELLED')
      }
      assert.deepEqual(hits(), before)
    } finally { await p.close(); host.close(); adapter.close() }
    console.log(version, '→ current', mode, 'verified', old.verified, 'receivers', before.length)
  } finally { rmSync(directory,{recursive:true,force:true}) }
}

// Alpha.3 admitted a report whose checked interval could not cover its
// declared stream duration. Alpha.4 accepted inconsistent stream identities
// for the same single-image cover. History must remain readable and stoppable.
// Alpha.5 and alpha.6 accepted conflicting measured pixel ratios when
// neither report provided display dimensions.
if (!legacy) {
  const directory = mkdtempSync(join(tmpdir(), 'coverage-upgrade-'))
  try {
    const priorModule = name => import(pathToFileURL(join(prior, 'dist', name + '.js')))
    const old = await priorModule('engine')
    const sim = await priorModule('simulation')
    const opts = { clock: () => 100, current: nonce => ({ nonce, epoch, active: true }) }
    const data = input()
    if (renumbered || aspect) {
      const [a, b] = data.targets
      const independent = structuredClone(b)
      const cap = independent.capabilities
      cap.stableAccountId = cap.account.scope.stableAccountId = 'other'
      data.targets.push(independent)
      b.cover = structuredClone(a.cover)
      if (aspect) {
        for (const [t, pixelAspect] of [[a, '2:1'], [b, '3:1']]) {
          Object.assign(t.cover.report.streamInventory[0], { pixelAspect, displayWidth: null, displayHeight: null })
        }
      } else {
        const { report } = b.cover
        b.cover.primary = report.streamInventory[0].index = report.checkedStreams[0].index = 1
        report.streamInventory[0].rotation = 180
      }
    } else {
      data.video.report.streamInventory[0].streamDuration =
        { source: 'duration_ts', unit: 's', numerator: '1', denominator: '1' }
      data.video.report.checkedStreams[0].range.end = '1'
    }
    const plan = old.createPlan(data)
    assert.equal(plan.state, 'READY')
    const approval = old.approvalFor('demo', 'ok', plan, 100, 1000, 'user', 'reference')
    const first = new sim.SimulatedPlatform(directory, { initialize: true })
    const origin = new sim.SimulatedHost(directory, first, { ...opts, initialize: true })
    const writer = new old.Publisher({ directory, host: origin, adapter: first, initialize: true, media })
    try {
      writer.recover()
      origin.approve(plan, approval)
      writer.confirm('demo', plan, approval)
    } finally { await writer.close(); origin.close(); first.close() }
    if (renumbered || aspect) assert.throws(() => createPlan(data), /CONFLICTING_COVER/)
    else assert.equal(createPlan(data).state, 'BLOCKED')
    const adapter = new SimulatedPlatform(directory)
    const host = new SimulatedHost(directory, adapter, opts)
    const p = new Publisher({ directory, adapter, host, media })
    try {
      p.recover()
      assert.throws(() => host.approve(plan, approval), renumbered || aspect ? /CONFLICTING_COVER/ : /UNAPPROVABLE_PLAN/)
      const batch = p.confirm('demo', plan, approval)
      const disputed = batch.targets.filter(t => t.stableAccountId !== 'other')
      assert.equal(disputed.length, 2)
      for (const a of disputed) {
        assert.equal(a.next, 'NONE')
        await assert.rejects(p.run(a.targetId, a.version), /MEDIA_RECHECK_REQUIRED/)
        p.withdraw('demo', plan, approval, a)
        assert.equal(p.target(a.targetId).state, 'CANCELLED')
      }
      assert.equal(adapter.hits().length, 0)
      if (renumbered || aspect) {
        const other = batch.targets.find(t => t.stableAccountId === 'other')
        assert.equal(other.next, 'RUN')
        assert.equal((await p.run(other.targetId, other.version)).target.verified, true)
        assert.equal(adapter.hits().length, 1)
      }
      console.log(version, '→ current, disputed media blocked, unaffected deliveries', adapter.hits().length)
    } finally { await p.close(); host.close(); adapter.close() }
  } finally { rmSync(directory, { recursive: true, force: true }) }
}

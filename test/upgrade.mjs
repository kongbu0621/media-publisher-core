// Exercise a real alpha.2 or alpha.3 database, without reproducing its schema in the test.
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
assert.ok(legacy || version === '0.1.0-alpha.3')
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
// declared stream duration. History must remain readable and stoppable.
if (!legacy) {
  const directory = mkdtempSync(join(tmpdir(), 'coverage-upgrade-'))
  try {
    const priorModule = name => import(pathToFileURL(join(prior, 'dist', name + '.js')))
    const old = await priorModule('engine')
    const sim = await priorModule('simulation')
    const opts = { clock: () => 100, current: nonce => ({ nonce, epoch, active: true }) }
    const data = input()
    data.video.report.streamInventory[0].streamDuration =
      { source: 'duration_ts', unit: 's', numerator: '1', denominator: '1' }
    data.video.report.checkedStreams[0].range.end = '1'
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
    assert.equal(createPlan(data).state, 'BLOCKED')
    const adapter = new SimulatedPlatform(directory)
    const host = new SimulatedHost(directory, adapter, opts)
    const p = new Publisher({ directory, adapter, host, media })
    try {
      p.recover()
      assert.throws(() => host.approve(plan, approval), /UNAPPROVABLE_PLAN/)
      const [a] = p.confirm('demo', plan, approval).targets
      assert.equal(a.next, 'NONE')
      await assert.rejects(p.run(a.targetId, a.version), /MEDIA_RECHECK_REQUIRED/)
      p.withdraw('demo', plan, approval, a)
      assert.equal(p.target(a.targetId).state, 'CANCELLED')
      assert.equal(adapter.hits().length, 0)
      console.log(version, '→ current, inconsistent coverage is read-only for delivery, hits 0')
    } finally { await p.close(); host.close(); adapter.close() }
  } finally { rmSync(directory, { recursive: true, force: true }) }
}

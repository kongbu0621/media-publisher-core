// Exercise a real alpha.2 through alpha.26 database, without reproducing its schema in the test.
// Usage: node test/upgrade.mjs /path/to/built/prior
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { cpSync, readFileSync, mkdtempSync, rmSync } from 'node:fs'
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
const bound = ['0.1.0-alpha.13', '0.1.0-alpha.14', '0.1.0-alpha.15', '0.1.0-alpha.16', '0.1.0-alpha.17', '0.1.0-alpha.18', '0.1.0-alpha.19', '0.1.0-alpha.20', '0.1.0-alpha.21', '0.1.0-alpha.22', '0.1.0-alpha.23', '0.1.0-alpha.24', '0.1.0-alpha.25', '0.1.0-alpha.26'].includes(version)
const paired = bound || version === '0.1.0-alpha.12'
const modern = paired || ['0.1.0-alpha.7', '0.1.0-alpha.8', '0.1.0-alpha.9', '0.1.0-alpha.10', '0.1.0-alpha.11'].includes(version)
assert.ok(legacy || version === '0.1.0-alpha.3' || renumbered || aspect || modern)
const epoch = randomUUID()
// The source is the isolated fixture just created by the old engine.
// Production migration must instead use a trusted deployment inventory.
const manifests = new Map()
function migration(dir) {
  if (!manifests.has(dir)) {
    const tip = role => sql(dir, 'SELECT current FROM continuity', role)[0].current
    manifests.set(dir, { legacyExecutionId: sql(dir, 'SELECT id FROM store_identity')[0].id,
      legacyCustody: { source:tip('source'), receiver:tip('receiver') } })
  }
  return manifests.get(dir)
}
function worker(root, dir, mode) {
  const r = spawnSync(process.execPath, [join(root, 'test/worker.mjs'), dir, mode, epoch, ...(root === prior || bound ? [] : [migration(dir).legacyExecutionId, JSON.stringify(migration(dir).legacyCustody)])], {encoding:'utf8'})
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
    if (modern && !paired && mode === 'before') {
      const probe = new SimulatedPlatform(directory)
      for (const options of [{}, {legacyExecutionId:'another'}]) {
        const wrong = new SimulatedHost(directory, probe, options)
        try {
          assert.throws(() => new Publisher({directory, adapter:probe, host:wrong, media}), /LEGACY_EXECUTION_REQUIRED/)
          assert.equal(sql(directory, 'PRAGMA user_version', 'host')[0].user_version, 2)
          assert.deepEqual(hits(), before)
        } finally { wrong.close() }
      }
      probe.close()
      console.log('unverified migration rejected', version)
    }
    if (paired) {
      const verified = migration(directory)
      // A stopped backup has the right tips but is not a new deployment.
      const copy = mkdtempSync(join(tmpdir(), 'p0br-moved-'))
      try {
        cpSync(directory, copy, { recursive: true })
        let moved, other, engine
        try {
          assert.throws(() => {
            moved = new SimulatedPlatform(copy)
            other = new SimulatedHost(copy, moved, { ...verified, executionDirectory: copy })
            engine = new Publisher({ directory: copy, adapter: moved, host: other, media })
          }, /EXECUTION_MISMATCH/)
          assert.deepEqual(sql(copy, 'SELECT subject,op FROM hits ORDER BY seq', 'receiver'), before)
          assert.deepEqual(hits(), before)
        } finally {
          await engine?.close()
          other?.close()
          moved?.close()
        }
      } finally { rmSync(copy, { recursive: true, force: true }) }
      console.log(version, mode, 'relocated copy refused, original unchanged')
    }
    if (paired && !bound) {
      const verified = migration(directory)
      const probe = new SimulatedPlatform(directory)
      for (const role of ['absent','source','receiver']) {
        const options = role === 'absent' ? {} : { legacyCustody: { ...verified.legacyCustody, [role]:'wrong' } }
        const wrong = new SimulatedHost(directory, probe, options)
        try {
          assert.throws(() => new Publisher({directory, adapter:probe, host:wrong, media}), /LEGACY_CUSTODY_REQUIRED|CUSTODY_MISMATCH/)
          assert.deepEqual(hits(),before)
        } finally { wrong.close() }
      }
      probe.close()
    }
    assert.equal(before.length, mode === 'received' ? 2 : 1)
    if (mode === 'received') {
      for (let i = 0; i < 4; i++) {
        assert.deepEqual(worker(here, directory, 'resume'), ['PUBLISHED', 'UNKNOWN'])
        assert.deepEqual(hits(), before)
      }
      assert.deepEqual(worker(here, directory, 'resolve'), ['PUBLISHED', 'PUBLISHED'])
    }
    const adapter = new SimulatedPlatform(directory)
    const host = new SimulatedHost(directory, adapter, {...(bound ? {} : migration(directory)), clock: () => 100, current: nonce => ({nonce, epoch, active: true})})
    const old = inspect(directory, 'demo', host)
    assert.equal(old.verified, mode === 'received' ? 2 : 1)
    const p = new Publisher({directory, adapter, host, media})
    try {
      p.recover()
      p.assertRequestIndex(['demo'])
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
if (!legacy && !modern) {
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
    const host = new SimulatedHost(directory, adapter, {...opts, ...migration(directory)})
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

// alpha.7 could persist a result supplied by the simulation hook for an
// unrelated operation. Exercise actual old writers at all three boundaries.
// The new reader must preserve the only pending copy and refuse a false proof.
if (version === '0.1.0-alpha.7' || version === '0.1.0-alpha.8') {
  const { rig, event } = await import(pathToFileURL(join(prior, 'test/support.mjs')))
  const repeated = version === '0.1.0-alpha.8'
  for (const owner of ['receiver', 'source', 'host']) {
    const clean = []
    let crossed
    const opts = { clock: () => 100, current: nonce => ({ nonce, active: true, epoch }) }
    const r = rig({ after: f => clean.unshift(f) }, {
      host: opts, platform: repeated ? { result: () => ({ workId: 'same' }) }
        : { result: () => crossed ?? {}, lost: () => !crossed }
    })
    try {
      const [a, b] = r.register()
      if (repeated) {
        // A buggy buffer forwarded one dispatch twice. Both old hits share
        // an operation and work ID but have their own event IDs.
        const receive = r.adapter.perform.bind(r.adapter)
        r.adapter.perform = async (...args) => { await receive(...args); await receive(...args) }
      } else {
        await assert.rejects(r.p.run(a.targetId, 0), /RESPONSE_LOST/)
        crossed = event(r.p.target(a.targetId))
      }
      if (owner === 'receiver') r.host.synchronize = () => { throw Error('interrupted') }
      if (owner === 'source')
        r.db('CREATE TRIGGER pause BEFORE INSERT ON inbox BEGIN SELECT RAISE(IGNORE); END;', 'host')
      if (owner === 'host') {
        const synchronize = r.host.synchronize.bind(r.host)
        r.host.synchronize = () => { synchronize(); throw Error('interrupted') }
      }
      await assert.rejects(r.p.run(b.targetId, 0), /interrupted|WRITE_NOT_CONFIRMED/)
      if (owner === 'source') r.db('DROP TRIGGER pause', 'host')
      const pending = () => [
        r.db('SELECT event FROM events WHERE pending=1 ORDER BY rowid', 'receiver'),
        r.db('SELECT event FROM inbox ORDER BY rowid', 'source'), r.db('SELECT event FROM inbox ORDER BY rowid', 'host')
      ].map(rows => rows.map(x => x.event))
      const events = repeated ? r.db('SELECT event FROM hits ORDER BY seq', 'receiver').map(x => x.event)
        : [crossed.eventId]
      if (repeated) {
        assert.equal(new Set(events).size, 2)
        assert.equal(new Set(r.adapter.hits().map(x => x.operationId)).size, 1)
      }
      const expected = ['receiver', 'source', 'host'].map(role => owner === role ? events : [])
      assert.deepEqual(pending(), expected)
      await clean.shift()()
      for (let i = 0; i < 2; i++) {
        const adapter = new SimulatedPlatform(r.dir)
        const host = new SimulatedHost(r.dir, adapter, {...opts, ...migration(r.dir)})
        const p = new Publisher({ directory: r.dir, adapter, host, media })
        try {
          assert.throws(() => p.recover(), /UNVERIFIED_SOURCE|UNVERIFIED_INBOX/)
          assert.equal(p.get('demo').verified, 0)
          assert.deepEqual(pending(), expected)
          assert.equal(adapter.hits().length, 2)
          assert.equal(r.db('SELECT * FROM proofs').length, 0)
        } finally { await p.close(); host.close(); adapter.close() }
      }
      console.log(version, '→ current, blocked', repeated ? 'duplicate operation' : 'crossed result', 'at', owner, 'through two restarts')
    } finally { for (const finish of clean) await finish() }
  }
}

if (version === '0.1.0-alpha.23') await import('./upgrade-display.mjs')

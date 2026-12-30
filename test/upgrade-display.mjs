// Run against a separate Core alpha.23, Specs alpha.15, Quality alpha.14 installation.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { Publisher, inspect, createPlan } from '../dist/engine.js'
import { SimulatedHost, SimulatedPlatform } from '../dist/simulation.js'
import { media } from '../examples/local.mjs'
import { directory as temporaryDirectory } from './support.mjs'

const prior = resolve(process.argv[2])
assert.equal(JSON.parse(readFileSync(resolve(prior, 'package.json'))).version, '0.1.0-alpha.23')
const previous = file => import(pathToFileURL(resolve(prior, file)))
const old = await previous('dist/engine.js')
const sim = await previous('dist/simulation.js')
const example = await previous('examples/local.mjs')
const { grant } = await previous('test/support.mjs')

for (const mode of ['DIRECT', 'STAGED', 'MANUAL']) {
  test('T04 T07 T29 Matroska upgrade preserves receipts but requires reinspection for ' + mode, async t => {
    const directory = temporaryDirectory(t)
    const epoch = randomUUID()
    const options = { clock: () => 100, current: nonce => ({ nonce, epoch, active: true }) }
    const receiver = new sim.SimulatedPlatform(directory, { initialize: true, lost: d => d.platform === 'beta' })
    const authority = new sim.SimulatedHost(directory, receiver, { ...options, initialize: true })
    const writer = new old.Publisher({ directory, adapter: receiver, host: authority, media: example.media, initialize: true })
    const data = example.input()
    data.targets[0].mode = mode
    data.targets[0].profile.dimensions = { basis: 'DISPLAY', maxWidth: 120, maxHeight: 160 }
    data.video.report.format = 'matroska,webm'
    delete data.video.report.containerIntegrity
    let args, hits
    try {
      writer.recover()
      args = grant(authority, data)
      const [a, b] = writer.confirm(...args).targets
      if (mode === 'STAGED') await writer.run(a.targetId, 0)
      await assert.rejects(writer.run(b.targetId, 0), /RESPONSE_LOST/)
      hits = receiver.hits()
    } finally {
      await writer.close()
      authority.close()
      receiver.close()
    }

    const adapter = new SimulatedPlatform(directory)
    const host = new SimulatedHost(directory, adapter, options)
    const p = new Publisher({ directory, adapter, host, media })
    t.after(async () => { await p.close(); host.close(); adapter.close() })
    const historical = inspect(directory, 'demo', host)
    p.recover()
    const replay = p.confirm(...args)
    assert.deepEqual(replay, historical)
    assert.equal(replay.planDigest, args[1].planDigest)
    assert.equal(createPlan(data).state, 'BLOCKED')
    assert.throws(() => host.approve(args[1], args[2]), /UNAPPROVABLE_PLAN/)
    const [a, b] = replay.targets
    assert.equal(a.next, 'NONE')
    assert.equal(a.objects.length, Number(mode === 'STAGED'))
    await assert.rejects(mode === 'MANUAL' ? p.beginHandoff(a.targetId, a.version) : p.run(a.targetId, a.version),
      /MEDIA_RECHECK_REQUIRED/)
    p.withdraw(...args, a)
    assert.equal(p.target(a.targetId).stopped, true)
    assert.equal(b.next, 'VERIFY_ONLY')
    assert.equal((await p.reconcile(b.targetId, b.version)).target.verified, true)
    assert.deepEqual(adapter.hits(), hits)
  })
}

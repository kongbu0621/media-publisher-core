// Run against a separately built alpha.14 + Specs alpha.6 installation.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test } from 'node:test'
import { Publisher, createPlan } from '../dist/engine.js'
import { SimulatedHost, SimulatedPlatform } from '../dist/simulation.js'
import { media, input as currentInput } from '../examples/local.mjs'
import { directory as tempDirectory, follow, grant, withRemoteDraft } from './support.mjs'

const prior = resolve(process.argv[2])
assert.equal(JSON.parse(readFileSync(resolve(prior, 'package.json'))).version, '0.1.0-alpha.14')
const old = await import(pathToFileURL(resolve(prior, 'test/support.mjs')))
const { input, media: previousMedia } = await import(pathToFileURL(resolve(prior, 'examples/local.mjs')))
const previous = await import(pathToFileURL(resolve(prior, 'dist/engine.js')))
const simulation = await import(pathToFileURL(resolve(prior, 'dist/simulation.js')))

test('T15 preserve complete alpha.14 plans that never requested a remote draft', () => {
  assert.deepEqual(currentInput(), input())
  for (const mode of ['DIRECT', 'MANUAL', 'STAGED', 'UPLOAD_ONLY']) {
    for (const cover of [false, true]) for (const requireQuery of [false, true]) {
      for (const support of ['SUPPORTED', 'UNKNOWN', 'UNSUPPORTED']) {
        const data = input()
        const first = data.targets[0]
        first.mode = mode === 'UPLOAD_ONLY' ? 'STAGED' : mode
        if (mode === 'UPLOAD_ONLY') first.capabilities.requested = ['UPLOAD']
        if (!cover) delete first.cover
        first.capabilities.requireQuery = requireQuery
        first.capabilities.account.supports.UPLOAD = support
        assert.deepEqual(createPlan(data), previous.createPlan(data))
      }
    }
  }
})

for (const lost of [false, true]) {
  test('T15 alpha.14 draft ' + (lost ? 'lost reply' : 'pending draft') + ' needs fresh authority', async t => {
    const epoch = randomUUID()
    const current = nonce => ({ nonce, epoch, active: true })
    const directory = tempDirectory(t)
    const receiver = new simulation.SimulatedPlatform(directory, {
      initialize: true, lost: d => d.action.step === 'DRAFT'
    })
    const authority = new simulation.SimulatedHost(directory, receiver, { initialize: true, clock: () => 100, current })
    const engine = new previous.Publisher({ directory, adapter: receiver, host: authority, media: previousMedia, initialize: true })
    const data = input()
    const first = data.targets[0]
    first.mode = 'STAGED'
    first.draft = true
    first.capabilities.requested = lost ? ['UPLOAD', 'SUBMIT'] : ['UPLOAD']
    let command, a, before
    try {
      engine.recover()
      command = old.grant(authority, data)
      a = engine.confirm(...command).targets[0]
      for (let i = 0; i < 2; i++) a = (await engine.run(a.targetId, a.version)).target
      if (lost) await assert.rejects(engine.run(a.targetId, a.version), /RESPONSE_LOST/)
      assert.equal(engine.target(a.targetId).state, lost ? 'UNKNOWN' : 'UPLOADED')
      before = receiver.hits()
    } finally {
      await engine.close()
      authority.close()
      receiver.close()
    }

    const adapter = new SimulatedPlatform(directory)
    const host = new SimulatedHost(directory, adapter, { clock: () => 100, current })
    const p = new Publisher({ directory, adapter, host, media })
    t.after(async () => { await p.close(); host.close(); adapter.close() })
    p.recover()
    const [replayed, sibling] = p.confirm(...command).targets
    assert.equal(replayed.targetId, a.targetId)
    assert.equal(replayed.next, lost ? 'VERIFY_ONLY' : 'NONE')
    if (lost) {
      a = (await p.reconcile(a.targetId)).target
      assert.equal(a.state, 'DRAFTED')
      assert.equal(a.verified, false)
    }
    const blocked = p.target(a.targetId)
    assert.equal(blocked.next, 'NONE')
    await assert.rejects(p.run(a.targetId, blocked.version), /DRAFT_RECHECK_REQUIRED/)
    assert.deepEqual(adapter.hits(), before)
    assert.equal((await p.run(sibling.targetId, sibling.version)).target.verified, true)
    p.cancel(a.targetId, p.target(a.targetId).version)
    const stopped = p.target(a.targetId)
    assert.equal(stopped.stopped, true)
    const replacement = follow(stopped, 'STAGED')
    withRemoteDraft(replacement.targets[0])
    const [fresh] = p.confirm(...grant(host, replacement, 'replacement')).targets
    let next = fresh
    for (const step of lost ? ['FINAL_SUBMIT'] : ['DRAFT', 'FINAL_SUBMIT']) {
      next = (await p.run(next.targetId, next.version)).target
      assert.equal(next.operations.at(-1).action.step, step)
    }
    assert.equal(next.verified, true)
    assert.equal(adapter.hits().filter(h => h.action.step === 'DRAFT').length, 1)
  })
}

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Publisher } from '../dist/engine.js'
import { SimulatedHost, SimulatedPlatform } from '../dist/simulation.js'
import { input, media } from '../examples/local.mjs'
import { grant, event } from './support.mjs'

function* orders(chains, prefix = '') {
  if (chains.every(s => !s)) yield prefix
  for (const [i, s] of chains.entries()) if (s) yield* orders(chains.with(i, s.slice(1)), prefix + s[0])
}
const cases = []
for (const [chain, other, count] of [
  ['CLGE', 'RW', 105], ['CH', 'RW', 30], ['CLGE', 'RWT', 840], ['CH', 'RWT', 180],
  ['LGE', 'RS', 60], ['H', 'RS', 12]
]) {
  const rows = [...orders([chain, other.slice(0, 2), 'X', other.slice(2)])]
  assert.equal(new Set(rows).size, count)
  cases.push(...rows)
}
assert.equal(cases.length, 1227)

// C confirm, L intent, G delivery, E evidence, H handoff, R revoke,
// W withdrawal, S cancel, X close and reopen, T exact expiry.
async function scenario(order) {
  const first = (a, b) => order.indexOf(a) < order.indexOf(b)
  const effective = a => !order.includes('T') || first(a, 'T')
  const manual = order.includes('H')
  const registered = first('C', 'R') && effective('C')
  const interrupted = first('L', 'X') && first('X', 'G')
  const sent = !manual && first('G', 'R') && effective('G') && !interrupted
  const shown = manual && first('H', 'R') && effective('H')
  const directory = mkdtempSync(join(tmpdir(), 'p0b-order-'))
  const d = input()
  if (manual) d.targets[1].mode = 'MANUAL'
  let now = 100, task, b
  const adapter = new SimulatedPlatform(directory, { initialize: true, lost: d => d.platform === 'beta' })
  const host = new SimulatedHost(directory, adapter, { initialize: true, clock: () => now })
  const intent = Promise.withResolvers(), release = Promise.withResolvers()
  const args = grant(host, d), subject = args[1].targets[1]
  const opts = {
    directory, adapter, host, media, async checkpoint(point, id) {
      if (point === 'INTENT' && id === b?.targetId) { intent.resolve(); await release.promise }
    }
  }
  let p = new Publisher({ ...opts, initialize: true })
  p.recover()
  const confirm = () => { b = p.confirm(...args).targets[1] }
  try {
    if (!order.includes('C')) confirm()
    for (const e of order) {
      if (e === 'C') {
        if (registered || first('W', 'C')) confirm()
        else assert.throws(confirm, /REVOKED|EXPIRED_APPROVAL/)
        assert.equal(!!b, registered)
      }
      if (e === 'L' && b) {
        task = p.run(b.targetId, 0).then(() => { throw Error('unexpected delivery response') }, error => error)
        await Promise.race([task, intent.promise])
        assert.equal(p.target(b.targetId).state === 'IN_FLIGHT', first('L', 'R') && effective('L'))
      }
      if (e === 'G' && task) {
        release.resolve()
        const failure = await task
        if (sent) assert.match(failure.message, /RESPONSE_LOST/)
        else assert.match(failure.name + ' ' + failure.message, /AbortError|aborted|REVOKED|EXPIRED_APPROVAL|NOT_RUNNABLE|VERSION_CONFLICT|RECOVERY_REQUIRED/)
        task = undefined
      }
      if (e === 'E' && sent) {
        const latest = p.target(b.targetId)
        assert.equal(latest.state, 'UNKNOWN')
        assert.equal(adapter.hits()[0].operationId, latest.operations[0].operationId)
        adapter.emit(event(latest))
        p.sync()
      }
      if (e === 'H' && b) {
        const start = p.beginHandoff(b.targetId, 0)
        if (shown) assert.equal((await start).target.state, 'HANDOFF')
        else await assert.rejects(start, /REVOKED|EXPIRED_APPROVAL|VERSION_CONFLICT|NOT_RUNNABLE/)
      }
      if (e === 'X') {
        const closing = p.close()
        if (task) release.resolve()
        await closing
        p = new Publisher(opts)
        p.recover()
      }
      if (e === 'T') now = 1000
      if (e === 'R') host.revoke('demo', subject)
      if (e === 'W') p.withdraw(...args, subject)
      if (e === 'S') {
        const id = b.targetId
        if (first(manual ? 'H' : 'L', 'R')) assert.throws(() => p.cancel(id, 0), /VERSION_CONFLICT/)
        const decision = p.cancel(id, p.target(id).version)
        assert.deepEqual(p.cancel(id, p.target(id).version), decision)
      }
    }
    const replay = p.confirm(...args)
    assert.equal(replay.status, registered ? 'REGISTERED' : 'WITHDRAWN')
    if (registered) {
      const [a, last] = replay.targets
      assert.ok(last.stopped)
      assert.equal(last.state === 'HANDOFF', shown)
      assert.equal(last.verified, sent)
      await assert.rejects(manual ? p.beginHandoff(last.targetId, last.version) : p.run(last.targetId, last.version), /NOT_RUNNABLE/)
      if (order.includes('T')) await assert.rejects(p.run(a.targetId, 0), /EXPIRED_APPROVAL/)
      else assert.ok((await p.run(a.targetId, 0)).target.verified)
    }
    const hits = adapter.hits()
    assert.equal(hits.filter(x => x.platform === 'alpha').length, Number(registered && !order.includes('T')))
    assert.equal(hits.filter(x => x.platform === 'beta' && x.action.step === 'FINAL_SUBMIT').length, Number(sent))
    assert.equal(hits.filter(x => x.action.step === 'HANDOFF').length, Number(shown))
  } catch (error) { throw Error(order, { cause: error }) }
  finally {
    release.resolve()
    await p.close()
    host.close()
    adapter.close()
    rmSync(directory, { recursive: true, force: true })
  }
}
const shards = 4
if (process.argv[2] === undefined) {
  const workers = Array.from({ length: shards }, (_, i) => spawn(process.execPath, [process.argv[1], String(i)], { stdio: 'inherit' }))
  const status = await Promise.all(workers.map(w => once(w, 'exit')))
  assert.ok(status.every(([code]) => code === 0))
  console.log(cases.length, 'product interleavings passed')
} else {
  for (let i = Number(process.argv[2]); i < cases.length; i += shards)await scenario(cases[i])
}

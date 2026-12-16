// Exercise a real alpha.2 database, without reproducing its schema in the test.
// Usage: node test/upgrade.mjs /path/to/built/alpha.2
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Publisher, inspect } from '../dist/engine.js'
import { SimulatedHost, SimulatedPlatform } from '../dist/simulation.js'
import { media } from '../examples/local.mjs'
import { sql } from './support.mjs'

const prior = resolve(process.argv[2])
const here = fileURLToPath(new URL('../', import.meta.url))
assert.equal(JSON.parse(readFileSync(join(prior,'package.json'))).version, '0.1.0-alpha.2')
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
      assert.throws(() => host.approve(plan,approval), /UNAPPROVABLE_PLAN/)
      const batch = p.confirm('demo', plan, approval)
      assert.deepEqual(batch, old)
      const [first, second] = batch.targets
      assert.equal(first.verified,true)
      if (mode === 'before') {
        assert.equal(second.state,'QUEUED')
        assert.equal(second.next,'NONE')
        await assert.rejects(p.run(second.targetId,second.version), /MEDIA_RECHECK_REQUIRED/)
        p.withdraw('demo', plan, approval, second)
        assert.equal(p.target(second.targetId).state, 'CANCELLED')
      }
      assert.deepEqual(hits(), before)
    } finally { await p.close(); host.close(); adapter.close() }
    console.log('alpha.2 → current', mode, 'verified', old.verified, 'receivers', before.length)
  } finally { rmSync(directory,{recursive:true,force:true}) }
}

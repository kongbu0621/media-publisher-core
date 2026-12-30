import { DatabaseSync } from 'node:sqlite'
import { Publisher, inspect } from '../dist/engine.js'
import { SimulatedPlatform, SimulatedHost } from '../dist/simulation.js'
import { grant } from './support.mjs'
import { input, media } from '../examples/local.mjs'
import assert from 'node:assert/strict'

const [directory, mode, epoch] = process.argv.slice(2)
const kill = () => process.kill(process.pid, 'SIGKILL')
const initialize = !['resume', 'resolve', 'contend'].includes(mode)
let armed = false
if (mode === 'witness') {
  const prepare = DatabaseSync.prototype.prepare
  let permitted = false
  DatabaseSync.prototype.prepare = function (sql) {
    if (armed && sql.startsWith('INSERT INTO permits')) permitted = true
    if (permitted && sql.startsWith('UPDATE witness')) kill()
    return prepare.call(this, sql)
  }
}
if (mode.startsWith('progress-')) {
  const role = mode.slice('progress-'.length)
  const prepare = DatabaseSync.prototype.prepare
  DatabaseSync.prototype.prepare = function (sql) {
    const stmt = prepare.call(this, sql)
    if (armed && sql.startsWith('UPDATE witness')) {
      const run = stmt.run.bind(stmt)
      stmt.run = (...params) => {
        if (params[1] === role) kill()
        return run(...params)
      }
    }
    return stmt
  }
}
const reached = Promise.withResolvers(), success = Promise.withResolvers()
const adapter = new SimulatedPlatform(directory, {
  initialize,
  lost: d => mode === 'received' && d.platform === 'beta',
  async accepted(d) {
    if (mode !== 'received' || d.platform !== 'beta') return
    reached.resolve()
    await success.promise
    kill()
  },
  offline: () => mode === 'resume'
})
const host = new SimulatedHost(directory, adapter, {
  initialize, legacyExecutionId:process.argv[5], legacyCustody:process.argv[6] && JSON.parse(process.argv[6]), clock: () => 100,
  current: nonce => ({ nonce, epoch, active: true }),
  checkpoint: point => { if (armed && point === mode) kill() }
})
const options = {
  directory, adapter, host, initialize, media, async checkpoint(point) {
    if (armed && mode === point) kill()
    if (armed && mode === 'hold' && point === 'PERMITTED') {
      process.send('held')
      await new Promise(resolve => process.once('message', resolve))
    }
  }
}
if (mode === 'contend') {
  assert.equal(inspect(directory, 'demo', host).targets[1].state, 'IN_FLIGHT')
  assert.throws(() => new Publisher(options), /CONTROLLER_BUSY/)
} else {
  const p = new Publisher(options)
  p.recover()
  if (initialize) {
    const [a, b] = p.confirm(...grant(host, input())).targets
    const first = p.run(a.targetId, 0)
    if (mode === 'received') {
      const second = p.run(b.targetId, 0)
      await reached.promise
      assert.equal((await first).target.verified, true)
      success.resolve()
      await second
    } else {
      await first
      if (mode === 'before') kill()
      armed = true
      await p.run(b.targetId, 0)
      if (mode !== 'hold') throw Error('missed checkpoint')
    }
  } else {
    const [a, b] = p.get('demo').targets
    assert.equal(a.verified, true)
    await assert.rejects(p.run(a.targetId, a.version), /NOT_RUNNABLE/)
    if (b.state === 'QUEUED') await p.run(b.targetId, b.version)
    else {
      await assert.rejects(p.run(b.targetId, b.version), /NOT_RUNNABLE/)
      if (b.state === 'UNKNOWN') {
        if (!b.operations[0].permit) await assert.rejects(p.reconcile(b.targetId), /NO_LOOKUP/)
        else if (mode === 'resolve') await p.reconcile(b.targetId)
        else await assert.rejects(p.reconcile(b.targetId), /OFFLINE/)
      }
    }
    console.log(JSON.stringify(p.get('demo').targets.map(t => t.state)))
  }
  await p.close()
}
host.close()
adapter.close()

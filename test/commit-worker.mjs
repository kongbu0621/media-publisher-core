// Kill only this fixture process. Both cuts happen before the independent
// receiver witness advances or any response is delivered to the publisher.
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { Publisher } from '../dist/engine.js'
import { SimulatedHost, SimulatedPlatform } from '../dist/simulation.js'
import { media } from '../examples/local.mjs'
import { grant } from './support.mjs'

const [directory, cut] = process.argv.slice(2)
const adapter = new SimulatedPlatform(directory, { initialize: true })
const host = new SimulatedHost(directory, adapter, { initialize: true, clock: () => 100,
  current: nonce => ({ nonce, epoch: 'live', active: true }) })
const p = new Publisher({ directory, adapter, host, media, initialize: true })
p.recover()
const [a] = p.confirm(...grant(host)).targets
const exec = DatabaseSync.prototype.exec
DatabaseSync.prototype.exec = function (sql) {
  const stop = sql === 'COMMIT' && this.location() === join(directory, 'receiver.sqlite') &&
    this.prepare('SELECT 1 FROM hits').get()
  if (stop && cut === 'before') process.kill(process.pid, 'SIGKILL')
  const result = Reflect.apply(exec, this, [sql])
  if (stop && cut === 'after') process.kill(process.pid, 'SIGKILL')
  return result
}
await p.run(a.targetId, 0)
throw Error('MISSED_RECEIVER_COMMIT')

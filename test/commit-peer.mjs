// Independent process. Use the public host, and report only committed
// receiver facts. Never infer success from a stopped execution record.
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { SimulatedHost, SimulatedPlatform } from '../dist/simulation.js'

const [dir, action, platform, stableAccountId] = process.argv.slice(2)
const receiver = new SimulatedPlatform(dir)
const host = new SimulatedHost(dir, receiver, { clock: () => 100,
  current: nonce => ({ nonce, epoch: 'live', active: true }) })
const db = new DatabaseSync(join(dir, 'host.sqlite'), { readOnly: true })
try {
  const command = JSON.parse(db.prepare('SELECT data FROM grants WHERE request=?').get('demo').data)
  const subject = { platform, stableAccountId }
  let busy = false
  try {
    if (action === 'withdraw') host.withdraw(command, subject)
    else host.revoke(command.requestId, subject)
  } catch (error) {
    const errors = error instanceof AggregateError ? error.errors : [error]
    if (!errors.every(e => e.errcode === 5)) throw error
    busy = true
  }
  console.log(JSON.stringify({ busy, hits: receiver.hits().length, queued: receiver.pending().length,
    revoked: db.prepare('SELECT count(*) AS n FROM revoked').get().n, withdrawals: host.withdrawals().length }))
} finally { db.close(); host.close(); receiver.close() }

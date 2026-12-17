import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Publisher } from '../dist/engine.js'
import { SimulatedHost, SimulatedPlatform } from '../dist/simulation.js'
import { media } from '../examples/local.mjs'
import { directory, sql } from './support.mjs'

test('T37 T45 interrupted host pin excludes another host before reverse commit', async t => {
  const dir = directory(t)
  const adapter = new SimulatedPlatform(dir,{initialize:true})
  const host = new SimulatedHost(dir,adapter,{initialize:true})
  const bind = host.bindExecution.bind(host)
  host.bindExecution = (...args) => { bind(...args); throw Error('cut') }
  const opts = {directory:dir, host, adapter, media}
  assert.throws(() => new Publisher({...opts,initialize:true}), /cut/)
  const first = sql(dir,'SELECT host, ledger, paired FROM authority','host')[0]
  assert.equal(first.paired,0)
  const other = new SimulatedHost(directory(t), adapter, {initialize:true,executionDirectory:dir})
  try {
    assert.throws(() => new Publisher({...opts,host:other}), /EXECUTION_MISMATCH/)
    host.bindExecution = bind
    const p = new Publisher(opts)
    try {
      p.recover()
      assert.equal(sql(dir,'SELECT host FROM execution_authority')[0].host,first.host)
      assert.equal(sql(dir,'SELECT paired FROM authority','host')[0].paired,1)
    } finally { await p.close() }
  } finally { other.close(); host.close(); adapter.close() }
})

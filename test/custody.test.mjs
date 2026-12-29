import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { copyFileSync } from 'node:fs'
import { Publisher } from '../dist/engine.js'
import { SimulatedHost, SimulatedPlatform } from '../dist/simulation.js'
import { media } from '../examples/local.mjs'
import { directory, event, grant, rig, sql } from './support.mjs'

const live = { clock: () => 100, current: nonce => ({ nonce, epoch: 'test', active: true }) }

async function history(t) {
  const r = rig(t, { host: live, platform: { lost: () => true } })
  const [a,b] = r.register()
  await assert.rejects(r.p.run(a.targetId, 0), /RESPONSE_LOST/)
  const late = event(r.p.target(a.targetId))
  return { ...r, a, b, late }
}

test('T37 T53 empty receiver cannot hide a late original or admit a sibling', async t => {
  const { p, adapter, dir, a, b, late } = await history(t)
  adapter.emit(late)
  await p.close()
  const empty = new SimulatedPlatform(directory(t), { initialize: true })
  let other, q
  try {
    await assert.rejects(async () => {
      other = new SimulatedHost(dir, empty, live)
      q = new Publisher({ directory: dir, host: other, adapter: empty, media })
      q.recover()
      await q.run(b.targetId, 0)
    }, /CUSTODY_MISMATCH/)
    assert.deepEqual(empty.hits(), [])
    assert.deepEqual(adapter.pending(), [late])
  } finally { await q?.close(); other?.close(); empty.close() }
  const host = new SimulatedHost(dir, adapter, live)
  const original = new Publisher({ directory: dir, host, adapter, media })
  try {
    original.recover()
    assert.equal(original.target(a.targetId).verified, true)
    assert.equal(adapter.hits().length, 1)
  } finally { await original.close(); host.close() }
})

test('T37 T55 empty source with its own consistent witness cannot erase a pause', async t => {
  const dir = directory(t), blank = directory(t)
  const adapter = new SimulatedPlatform(dir, { initialize: true })
  t.after(() => adapter.close())
  const host = new SimulatedHost(dir, adapter, { ...live, initialize: true })
  const p = new Publisher({ directory: dir, host, adapter, media, initialize: true })
  p.recover()
  const args = grant(host)
  const [a] = p.confirm(...args).targets
  sql(dir, "CREATE TRIGGER busy BEFORE INSERT ON revoked BEGIN SELECT RAISE(ABORT,'busy'); END;", 'host')
  assert.throws(() => p.withdraw(...args, a), /busy/)
  assert.equal(sql(dir,'SELECT * FROM pauses','source').length, 1)
  await p.close()
  host.close()
  const temp = new SimulatedHost(blank, adapter, { ...live, initialize: true })
  temp.close()
  copyFileSync(join(blank,'source.sqlite'), join(dir,'source.sqlite'))
  const stamp = sql(blank,"SELECT stamp FROM witness WHERE singleton='source'",'simulation-progress')[0].stamp
  sql(dir,"UPDATE witness SET stamp=? WHERE singleton='source'",'simulation-progress',stamp)
  let other, q
  try {
    await assert.rejects(async () => {
      other = new SimulatedHost(dir, adapter, live)
      q = new Publisher({ directory: dir, host: other, adapter, media })
      q.recover()
      await q.run(a.targetId, 0)
    }, /CUSTODY_MISMATCH/)
    assert.equal(adapter.hits().length, 0)
  } finally { await q?.close(); other?.close() }
})

test('T54 T59 another host cannot acknowledge a late receipt', async t => {
  const { p, adapter, late, a } = await history(t)
  adapter.emit(late)
  const other = new SimulatedHost(directory(t), adapter, { initialize: true })
  try {
    assert.throws(() => other.synchronize(), /CUSTODY_MISMATCH/)
    assert.deepEqual(adapter.pending(), [late])
    assert.deepEqual(other.inbox(), [])
    p.recover()
    p.recover()
    assert.deepEqual(p.target(a.targetId).observations, [late])
    assert.equal(adapter.hits().length, 1)
  } finally { other.close() }
})

test('T37 T42 wrong receiver is fenced before consuming a stop even behind a Sender wrapper', async t => {
  const { p, adapter, a, host, dir, db } = await history(t)
  await p.close()
  host.withdraw(JSON.parse(db('SELECT data FROM grants','host')[0].data),a)
  const empty = new SimulatedPlatform(directory(t),{initialize:true})
  const wrapped = Object.fromEntries(['progress','pending','verify','acknowledge'].map(k => [k,empty[k].bind(empty)]))
  const other = new SimulatedHost(dir, wrapped, live)
  const q = new Publisher({ directory:dir, adapter:empty, host:other, media })
  try {
    assert.throws(() => q.recover(), /CUSTODY_MISMATCH/)
    assert.equal(host.withdrawals().length,1)
    assert.equal(q.target(a.targetId).stopped,false)
    assert.equal(adapter.hits().length,1)
  } finally { await q.close(); other.close(); empty.close() }
})

test('T37 T54 paired second host cannot collect originals from a shared receiver', async t => {
  const { p, adapter, a, late } = await history(t)
  const dir = directory(t)
  const other = new SimulatedHost(dir, adapter, {initialize:true})
  const q = new Publisher({ directory:dir, host:other, adapter, media, initialize:true })
  try {
    adapter.emit(late)
    assert.throws(() => q.recover(), /CUSTODY_MISMATCH/)
    assert.throws(() => other.synchronize(), /CUSTODY_MISMATCH/)
    assert.deepEqual(adapter.pending(),[late])
    p.recover()
    assert.equal(p.target(a.targetId).verified,true)
    assert.equal(adapter.hits().length,1)
  } finally { await q.close(); other.close() }
})

test('T37 T55 a wrapped empty Sender cannot hide originals from the pinned receiver', async t => {
  const { p, dir, adapter, late, a } = await history(t)
  adapter.emit(late)
  await p.close()
  const empty = new SimulatedPlatform(directory(t), { initialize:true })
  const sender = Object.fromEntries(['pending','progress','verify','acknowledge'].map(k => [k,empty[k].bind(empty)]))
  const host = new SimulatedHost(dir,sender,live)
  const q = new Publisher({ directory:dir, host, adapter, media })
  try {
    assert.throws(() => q.recover(), /INCOMPLETE_SYNC|CUSTODY_MISMATCH/)
    assert.deepEqual(adapter.pending(),[late])
    assert.equal(q.target(a.targetId).verified,false)
    assert.equal(adapter.hits().length,1)
  } finally { await q.close(); host.close(); empty.close() }
})

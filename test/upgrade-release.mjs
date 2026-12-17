// Run with a built alpha.6 sibling. Use its real engine to write the old
// projection and exercise the current read/stop/run paths independently.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Publisher } from '../dist/engine.js'
import { SimulatedHost, SimulatedPlatform } from '../dist/simulation.js'
import { grant, follow, event } from './support.mjs'

const { rig } = await import(pathToFileURL(resolve(process.argv[2], 'test/support.mjs')))
const { Publisher: Old } = await import(pathToFileURL(resolve(process.argv[2], 'dist/engine.js')))
for (const mode of ['DIRECT', 'MANUAL']) {
  for (const timing of ['before', 'after', 'later', 'grandchild', 'valid']) {
    test('T08 T25 T51 alpha.6 release ' + mode + ' ' + timing, async t => {
      const live = {clock:()=>100, current:nonce=>({nonce,epoch:'fixture',active:true})}
      const cleanup = []
      let { p, host, opts, adapter, db, dir } = rig({after(fn){cleanup.push(fn)}}, {host:live})
      t.after(cleanup[0])
      await p.close()
      const old = new Old({ ...opts, checkpoint(stage) { if (stage === 'INTENT') throw Error('no permit') } })
      const args = grant(host)
      let a, sibling, request
      const emit = (target, status, revision) => adapter.emit(event(target, { status, revision, workId: null, visibility: null }))
      try {
        old.recover()
        ;[a, sibling] = old.confirm(...args).targets
        await assert.rejects(old.run(a.targetId, 0), /no permit/)
        old.cancel(a.targetId, 2)
        const stopped = old.target(a.targetId)
        emit(stopped, 'UNKNOWN', 10)
        emit(stopped, 'REJECTED', timing === 'valid' ? 11 : 1)
        old.sync()
        let parent = a
        if (timing === 'grandchild') {
          ;[parent] = old.confirm(...grant(host, follow(old.target(a.targetId)), 'middle')).targets
          old.cancel(parent.targetId, 0)
        }
        request = grant(host, follow(old.target(parent.targetId), mode), 'next')
        if (timing !== 'before') old.confirm(...request)
        if (timing === 'later') {
          emit(stopped, 'REJECTED', 11)
          old.sync()
        }
      } finally { await old.close() }

      const legacyExecutionId = db('SELECT id FROM store_identity')[0].id
      const tip = role => db('SELECT current FROM continuity',role)[0].current
      const legacyCustody = {source:tip('source'),receiver:tip('receiver')}
      await cleanup[1]()
      adapter = new SimulatedPlatform(dir)
      host = new SimulatedHost(dir, adapter, {...live,legacyExecutionId,legacyCustody})
      const current = new Publisher({...opts, adapter, host})
      t.after(async () => { await current.close(); host.close(); adapter.close() })
      current.recover()
      assert.equal(current.confirm(...args).targets[0].state, 'REJECTED')
      if (timing === 'before') assert.throws(() => current.confirm(...request), /TRANSFER_BLOCKED/)
      else {
        const [next] = current.confirm(...request).targets
        const call = mode === 'DIRECT' ? current.run(next.targetId, 0) : current.beginHandoff(next.targetId, 0)
        if (timing === 'valid') await call
        else {
          await assert.rejects(call, /TRANSFER_BLOCKED/)
          current.cancel(next.targetId, 0)
        }
      }
      emit(current.target(a.targetId), 'REJECTED', 16)
      current.sync()
      assert.equal(current.target(a.targetId).observations.at(-1).revision, 16)
      assert.equal((await current.run(sibling.targetId, 0)).target.verified, true)
      assert.equal(adapter.hits().length, timing === 'valid' ? 2 : 1)
    })
  }
}

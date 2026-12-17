import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { rig, directory, grant } from './support.mjs'
import { Publisher, approvalFor } from '../dist/engine.js'
import { SimulatedHost } from '../dist/simulation.js'
import { input } from '../examples/local.mjs'
const current = nonce => ({ nonce, epoch: 'live', active: true })
const outcome = async fn => {
  try { await fn(); return 'ok' } catch (error) { return error.message }
}

test('T37 Control / simultaneous controllers in the same directory', async t => {
  const { opts } = rig(t)
  assert.throws(() => new Publisher(opts), /CONTROLLER_BUSY/)
})

for (const same of [true, false]) for (const mode of ['DIRECT', 'STAGED', 'MANUAL']) {
  test('T08 T37 Repeat / ' + mode + (same ? ' / original ledger' : ' / new ledger'), async t => {
    const { p, host, adapter, opts, db } = rig(t, {host: {current}, platform: {lost: () => true}})
    const data = input()
    data.targets[0].mode = mode
    const args = grant(host, data)
    const [a] = p.confirm(...args).targets
    const run = (x, y) => mode === 'MANUAL' ? x.beginHandoff(y.targetId, y.version) : x.run(y.targetId,y.version)
    const first = await outcome(() => run(p,a))
    assert.equal(first, mode === 'MANUAL' ? 'ok' : 'RESPONSE_LOST')
    await p.close()
    const h = new SimulatedHost(opts.directory,adapter,{clock:()=>100,current})
    if (!same) {
      const dir = directory(t)
      t.after(() => h.close())
      assert.throws(() => new Publisher({...opts,host:h,directory:dir,initialize:true}), /EXECUTION_MISMATCH/)
      assert.equal(existsSync(join(dir,'execution.sqlite')),false)
      assert.equal(adapter.hits().length,1)
      return
    }
    const q = new Publisher({...opts, host:h})
    try {
      q.recover()
      const [b] = q.confirm(...args).targets
      const second = await outcome(() => run(q,b))
      const hits = adapter.hits()
      const grants = db('SELECT count(*) AS n FROM grants','host')[0].n
      const ops = new Set(hits.map(h => h.operationId)).size
      t.diagnostic(JSON.stringify({first, second, grants, ops, hits:hits.length, actions:hits.map(d => d.action)}))
      assert.equal(second, 'NOT_RUNNABLE')
      assert.equal(grants,1)
      assert.equal(a.targetId,b.targetId)
      assert.equal(hits.length,1)
      assert.equal(ops,hits.length)
    } finally { await q.close(); h.close() }
  })
}

for (const [same, active] of [[true,false],[false,true],[false,false]]) {
  test('T37 T42 Withdrawal / ' + (same ? 'original' : 'new') + ' ledger, first controller active ' + active, async t => {
    const { p, host, adapter, opts, db } = rig(t)
    const args = grant(host)
    const [a] = p.confirm(...args).targets
    host.withdraw(JSON.parse(db('SELECT data FROM grants','host')[0].data),a)
    assert.equal(host.withdrawals().length,1)
    if (!active) await p.close()
    if (same) {
      const other = new Publisher(opts)
      try { other.recover() } finally { await other.close() }
    } else {
      assert.throws(() => new Publisher({...opts,directory:directory(t),initialize:true}), /EXECUTION_MISMATCH/)
      assert.equal(host.withdrawals().length,1)
    }
    const pending = host.withdrawals().length
    const original = active ? p : new Publisher(opts)
    try {
      original.recover()
      const after = original.target(a.targetId)
      const attempt = await outcome(() => original.run(a.targetId,after.version))
      t.diagnostic(JSON.stringify({pending, stopped:after.stopped, state:after.state, attempt, hits:adapter.hits().length}))
      assert.equal(pending,Number(!same))
      assert.equal(host.withdrawals().length,0)
      assert.equal(after.stopped,true)
      assert.equal(attempt,'NOT_RUNNABLE')
      assert.equal(adapter.hits().length,0)
    } finally { if (!active) await original.close() }
  })
}

for (const cut of ['normal','cancel','withdraw','expire']) {
  test('T41 T53 Lost response / ' + cut, async t => {
    let now = 100
    const { p, host, adapter, opts, db } = rig(t, {host:{current,clock:()=>now},platform:{lost:()=>true}})
    const args = grant(host)
    const [a] = p.confirm(...args).targets
    const id = a.targetId
    await assert.rejects(p.run(id,0),/RESPONSE_LOST/)
    if (cut === 'withdraw') p.withdraw(...args,a)
    if (cut === 'cancel') p.cancel(id,p.target(id).version)
    if (cut === 'expire') now = 1000
    await p.close()
    const h = new SimulatedHost(opts.directory,adapter,{current,clock:()=>now})
    const q = new Publisher({...opts,host:h})
    try {
      q.recover()
      assert.equal(q.target(id).state,'UNKNOWN')
      const query = await outcome(() => q.reconcile(id))
      const expected = {normal:'ok',cancel:'ok',withdraw:'REVOKED',expire:'EXPIRED_APPROVAL'}[cut]
      assert.equal(query,expected)
      const state = q.target(id).state
      if (query !== 'ok') {
        assert.equal(state,'UNKNOWN')
        assert.throws(() => h.approve(args[1],approvalFor('demo','new-approval',args[1],100,2000,'user','reauth')),/ID_CONFLICT/)
        h.approve(args[1],approvalFor('new-request','fresh-approval',args[1],100,2000,'user','fresh'))
        assert.equal(await outcome(() => q.reconcile(id)),expected)
        assert.equal(typeof h.approveLookup, "function")
        const read = h.approveLookup(q.lookupScope(id), {
          lookupId:'read',startsAt:now,expiresAt:now+1, approvedBy:'user',authorizationRef:'read-only'
        })
        await q.reconcile(id,q.target(id).version,read)
        assert.equal(q.target(id).verified,true)
        assert.equal(adapter.hits().length,1)
        // A later passive replay must not add another submission.
        const original = JSON.parse(db('SELECT data FROM events','receiver')[0].data)
        adapter.emit({...original,eventId:'passive',revision:2})
        q.sync()
        q.recover()
      }
      assert.equal(q.target(id).verified,true)
      assert.equal(q.target(id).stopped,cut === 'cancel' || cut === 'withdraw')
      assert.equal(adapter.hits().length,1)
      t.diagnostic(JSON.stringify({query, state, final:q.target(id).state, stopped:q.target(id).stopped, hits:1}))
    } finally { await q.close(); h.close() }
  })
}

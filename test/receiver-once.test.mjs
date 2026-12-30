import { AsyncLocalStorage } from 'node:async_hooks'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { rig } from './support.mjs'
import { input } from '../examples/local.mjs'

for (const port of ['perform','handoff','lookup']) {
  for (const fault of ['replay','other port','other operation','other fields','equal copy']) {
    test('T17 T21 T41 T55 one receiver attempt ' + port + ' ' + fault, async t => {
      const manual = port === 'handoff', lookup = port === 'lookup'
      const { p, register, adapter, db } = rig(t, { platform: { lost: () => lookup } })
      const data = input()
      if (manual) data.targets[0].mode = 'MANUAL'
      const [a] = register(data)
      const id = a.targetId
      if (lookup) await assert.rejects(p.run(id, 0), /RESPONSE_LOST/)
      const original = adapter[port].bind(adapter)
      const allow = fault === 'equal copy' || fault === 'replay'
      adapter[port] = async (d, ...rest) => {
        if (fault === 'replay') {
          await original(d, ...rest)
          return original(d, ...rest)
        }
        if (fault === 'other port') {
          if (lookup) return adapter.perform(d, [], rest[0])
          if (manual) return adapter.lookup(d, rest[1])
          return adapter.handoff(d, ...rest)
        }
        const copy = structuredClone(d)
        if (fault === 'other operation') copy.operationId = 'other'
        if (fault === 'other fields') copy.target.input.fields.title = 'other'
        return original(copy, ...rest)
      }
      const run = lookup ? p.reconcile(id) : manual ? p.beginHandoff(id, 0) : p.run(id, 0)
      if (fault === 'equal copy') await assert.doesNotReject(run)
      else await assert.rejects(run, fault === 'replay' ? /RECEIVER_REPLAY/ : /DELIVERY_MISMATCH/)
      assert.equal(adapter.hits().length, Number(lookup || allow))
      assert.equal(p.target(id).verified, !manual && allow)
      assert.equal(db('SELECT * FROM permits').length, Number(!manual))
      assert.equal(db('SELECT * FROM proofs').length, Number(!manual && allow))
      if (!allow && lookup) {
        adapter.lookup = original
        assert.equal((await p.reconcile(id)).target.verified, true)
      }
      assert.equal(adapter.hits().length, Number(lookup || allow))
    })
  }
}

for (const mode of ['DIRECT','MANUAL','STAGED']) {
  for (const changed of ['bytes','empty','copy']) {
    test('T15 T17 T20 T41 received material ' + mode + ' ' + changed, async t => {
      const { p, register, adapter } = rig(t)
      const data = input()
      data.targets[0].mode = mode
      if (mode === 'STAGED') data.targets[0].parts = [[30, 70], []]
      const [a] = register(data)
      const manual = mode === 'MANUAL'
      const port = manual ? 'handoff' : 'perform'
      const original = adapter[port].bind(adapter)
      adapter[port] = (d, bytes, signal) => {
        const sent = bytes.map(v => v.slice())
        if (changed === 'bytes') sent.at(-1)[0] ^= 1
        if (changed === 'empty') sent.pop()
        return original(d, sent, signal)
      }
      const task = manual ? p.beginHandoff(a.targetId, 0) : p.run(a.targetId, 0)
      if (changed === 'copy') await task
      else await assert.rejects(task, /MEDIA_CHANGED/)
      assert.equal(adapter.hits().length, Number(changed === 'copy'))
    })
  }
}

test('T21 T41 reserve the attempt before nested offline callback', async t => {
  let saved, repeated
  const { p, register, adapter } = rig(t, { platform: { offline() {
    if (saved) {
      const replay = saved
      saved = null
      repeated = Promise.allSettled([replay()])
    }
    return false
  } } })
  const [a] = register()
  const original = adapter.perform.bind(adapter)
  adapter.perform = (...args) => {
    saved = () => original(...args)
    return original(...args)
  }
  const result = await p.run(a.targetId, 0)
  const [second] = await repeated
  assert.match(second.reason?.message, /RECEIVER_REPLAY/)
  assert.equal(result.target.verified, true)
  assert.equal(adapter.hits().length, 1)
})

test('T15 T41 bytes changed by the last hook never receive a proof', async t => {
  let cover
  const { p, register, adapter } = rig(t, { platform: { lost() { cover[0] ^= 1; return false } } })
  const [a] = register()
  const original = adapter.perform.bind(adapter)
  adapter.perform = (...args) => {
    cover = args[1][1]
    return original(...args)
  }
  await assert.rejects(p.run(a.targetId, 0), /MEDIA_CHANGED/)
  assert.equal(adapter.hits().length, 0)
  assert.equal(p.target(a.targetId).verified, false)
})

test('T21 T41 a forwarded original cannot silently replace its signal', async t => {
  const { p, register, adapter } = rig(t)
  const [a] = register()
  const original = adapter.perform.bind(adapter)
  adapter.perform = (d, bytes) => original(d, bytes, new AbortController().signal)
  await assert.rejects(p.run(a.targetId, 0), /DELIVERY_MISMATCH/)
  assert.equal(adapter.hits().length, 0)
})

test('T15 T41 only the checked bytes reach the receiver across the final clock sample', async t => {
  let held, mutations = 0, received
  const { p, register, adapter } = rig(t, {
    host: { clock() {
      if (held) { held.fill(1); mutations++; held = null }
      return 100
    } },
    platform: { accepted(d, bytes) { received = bytes[1][0] } }
  })
  const [a] = register()
  const original = adapter.perform.bind(adapter)
  adapter.perform = (...args) => {
    held = args[1][1]
    return original(...args)
  }
  const result = await p.run(a.targetId, 0)
  assert.equal(mutations, 1)
  assert.equal(received, 'c'.charCodeAt(0))
  assert.equal(result.target.verified, true)
})

for (const field of ['second hit','other operation','contentDigest','title']) {
  test('T21 T55 T60 queued response checks original ' + field, async t => {
    const { p, register, adapter, host, db } = rig(t)
    const [a] = register()
    host.synchronize = () => { throw Error('interrupted') }
    await assert.rejects(p.run(a.targetId, 0), /interrupted/)
    delete host.synchronize
    const [hit] = db('SELECT * FROM hits', 'receiver')
    const data = JSON.parse(hit.data)
    if (field === 'second hit') {
      db("INSERT INTO hits(op,id,subject,step,event,data) SELECT op,id,subject,step,'different',data FROM hits", 'receiver')
    } else if (field === 'other operation') {
      db("INSERT INTO hits(op,id,subject,step,event,data) SELECT 'different',id,subject,step,event,data FROM hits", 'receiver')
    } else {
      if (field === 'title') data.target.input.fields.title = 'different'
      else data.contentDigest = '0'.repeat(64)
      db('UPDATE hits SET data=?', 'receiver', JSON.stringify(data))
    }
    const original = adapter.pending()
    assert.throws(() => p.recover(), /UNVERIFIED_SOURCE/)
    assert.deepEqual(adapter.pending(), original)
    assert.equal(p.get('demo').verified, 0)
    assert.equal(db('SELECT * FROM proofs').length, 0)
    db('DELETE FROM hits WHERE seq<>?', 'receiver', hit.seq)
    db('UPDATE hits SET data=?', 'receiver', hit.data)
    p.recover()
    assert.equal(p.get('demo').verified, 1)
    assert.equal(adapter.hits().length, 1)
  })
}

test('T21 T41 a buffered copy cannot lose its controller signal', async t => {
  const { p, register, adapter, host } = rig(t)
  const [a] = register()
  const original = adapter.perform.bind(adapter)
  adapter.perform = (d, bytes) => {
    host.revoke('demo', a)
    return original(structuredClone(d), bytes, new AbortController().signal)
  }
  await assert.rejects(p.run(a.targetId, 0), /DELIVERY_MISMATCH/)
  assert.equal(adapter.hits().length, 0)
})

test('T09 T22 T41 closure while inspecting receiver bytes bars acceptance', async t => {
  const { p, register, adapter } = rig(t)
  const [a] = register()
  const externalClose = AsyncLocalStorage.bind(() => p.close())
  const original = adapter.perform.bind(adapter)
  let closed
  adapter.perform = (d, bytes, signal) => {
    Object.defineProperty(bytes, 'then', { get() { closed = externalClose() } })
    return original(d, bytes, signal)
  }
  const [result] = await Promise.allSettled([p.run(a.targetId, 0)])
  await closed
  assert.equal(adapter.hits().length, 0)
  assert.equal(result.reason?.name, 'AbortError')
})

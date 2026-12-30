import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Publisher } from '../dist/engine.js'
import { SimulatedHost, SimulatedPlatform } from '../dist/simulation.js'
import { directory, rig, grant, sql } from './support.mjs'
import { input, media } from '../examples/local.mjs'

const current = nonce => ({ nonce, epoch:'live', active:true })
const terms = (lookupId = 'only') => ({lookupId, startsAt:100, expiresAt:200, approvedBy:'reviewer', authorizationRef:'read'})
async function unknown(t, options = {}, data = input()) {
  const r = rig(t, {host:{current,...options}, platform:{lost:()=>true}})
  const args = grant(r.host, data)
  const [a,b] = r.p.confirm(...args).targets
  const id = a.targetId
  await assert.rejects(r.p.run(id,0), /RESPONSE_LOST/)
  const scope = r.p.lookupScope(id)
  const read = q => r.p.reconcile(id,r.p.target(id).version,q)
  const issue = n => r.host.approveLookup(scope,terms(n))
  return {...r,args,a,b,id,scope,read,issue}
}

for (const cut of ['pin','reverse','paired']) {
  test('T37 T45 pairing interruption ' + cut, async t => {
    const dir = directory(t)
    const child = spawnSync(process.execPath, ['--input-type=module','-e',`
      import { Publisher } from './dist/engine.js'
      import { SimulatedHost,SimulatedPlatform } from './dist/simulation.js'
      const [directory,cut] = process.argv.slice(1)
      const adapter = new SimulatedPlatform(directory,{initialize:true})
      const host = new SimulatedHost(directory,adapter,{initialize:true})
      const bind = host.bindExecution.bind(host)
      host.bindExecution = (...args) => {
        if (args[2] && cut === 'reverse') process.kill(process.pid,'SIGKILL')
        const result = bind(...args)
        if (cut === 'pin' || cut === 'paired' && args[2]) process.kill(process.pid,'SIGKILL')
        return result
      }
      new Publisher({directory,adapter,host,initialize:true})
    `,dir,cut],{cwd:fileURLToPath(new URL('..',import.meta.url)),encoding:'utf8'})
    assert.equal(child.signal,'SIGKILL',child.stderr)
    const adapter = new SimulatedPlatform(dir)
    const host = new SimulatedHost(dir,adapter)
    const before = sql(dir,'SELECT * FROM authority','host')[0]
    assert.equal(before.paired,Number(cut === 'paired'))
    assert.equal(before.ledger,sql(dir,'SELECT id FROM store_identity')[0].id)
    assert.throws(() => new Publisher({directory:directory(t),adapter,host,initialize:true,media}),/EXECUTION_MISMATCH/)
    const p = new Publisher({directory:dir,adapter,host,media})
    try {
      p.recover()
      const after = sql(dir,'SELECT * FROM authority','host')[0]
      assert.equal(after.paired,1)
      assert.equal(after.ledger,before.ledger)
      assert.equal(after.host,before.host)
      assert.equal(adapter.hits().length,0)
    } finally { await p.close(); host.close(); adapter.close() }
  })
}

for (const damage of ['remove','change','host','copy','replace']) {
  test('T37 T42 durable ownership ' + damage, async t => {
    const {p,host,opts,db,dir,adapter} = rig(t)
    const args = grant(host)
    const [a] = p.confirm(...args).targets
    await p.close()
    host.withdraw(JSON.parse(db('SELECT data FROM grants','host')[0].data),a)
    if (damage === 'remove') db('DROP TABLE execution_authority')
    if (damage === 'change') db("UPDATE execution_authority SET host='other'")
    if (damage === 'host') db("UPDATE authority SET seal='other'",'host')
    if (damage === 'copy') {
      const path = directory(t)
      for (const file of ['execution.sqlite','controller.sqlite','continuity.sqlite'])
        cpSync(join(dir,file),join(path,file))
      opts.directory = path
    }
    if (damage === 'replace') {
      const other = directory(t)
      for (const file of ['execution.sqlite','controller.sqlite','continuity.sqlite'])
        renameSync(join(dir,file),join(other,file))
    }
    assert.throws(() => new Publisher({...opts,initialize:true}), /EXECUTION_MISMATCH|MISSING_STORE/)
    if (damage === 'replace') assert.equal(existsSync(join(dir,'controller.sqlite')),false)
    assert.equal(host.withdrawals().length,1)
    assert.equal(adapter.hits().length,0)
  })
}

test('T37 reject replacement host and release lock on failure', async t => {
  const {p,adapter,opts,dir} = rig(t)
  await p.close()
  const other = new SimulatedHost(directory(t),adapter,{initialize:true,executionDirectory:dir})
  try { assert.throws(() => new Publisher({...opts,host:other}), /EXECUTION_MISMATCH/) }
  finally { other.close() }
  const reopened = new Publisher(opts)
  try { reopened.recover() } finally { await reopened.close() }
})

test('T37 split directories must keep the original ledger even after a fresh host process', async t => {
  const dir = directory(t), executionDirectory = directory(t)
  const adapter = new SimulatedPlatform(dir,{initialize:true})
  for (const initialize of [true,false]) {
    const host = new SimulatedHost(dir,adapter,{executionDirectory,initialize})
    const p = new Publisher({directory:executionDirectory,adapter,host,media,initialize})
    try { p.recover() } finally { await p.close(); host.close() }
  }
  const other = directory(t)
  const host = new SimulatedHost(dir,adapter,{executionDirectory:other})
  try {
    assert.throws(() => new Publisher({directory:other,adapter,host,media,initialize:true}),/MISSING_STORE|EXECUTION_MISMATCH/)
  } finally { host.close(); adapter.close() }
})

test('T42 pending withdrawal requires original durable stop before any new query', async t => {
  const {p,host,issue,a,read,db,adapter} = await unknown(t)
  const old = issue()
  host.withdraw(JSON.parse(db('SELECT data FROM grants','host')[0].data),a)
  assert.throws(() => host.confirmStop(host.withdrawals()[0]), /UNCONFIRMED_STOP/)
  assert.throws(() => issue('next'), /STOP_PENDING/)
  assert.equal(host.withdrawals().length,1)
  p.recover()
  await assert.rejects(read(old), /LOOKUP_REVOKED/)
  assert.equal((await read(issue('next'))).target.verified,true)
  assert.equal(adapter.hits().length,1)
})

test('T41 T53 explicit lookup never downgrades or revives', async t => {
  const {issue,read,p,b,host,adapter,scope} = await unknown(t)
  const first = issue()
  assert.deepEqual(issue(),first)
  await assert.rejects(read(), /LOOKUP_REQUIRED/)
  const second = issue('second')
  await assert.rejects(read(first), /LOOKUP_REVOKED/)
  assert.throws(() => issue(), /LOOKUP_REVOKED/)
  assert.throws(() => host.approveLookup(scope,{...terms('second'), expiresAt:201}),/ID_CONFLICT/)
  host.revokeLookup('second')
  host.revokeLookup('second')
  await assert.rejects(read(second), /LOOKUP_REVOKED/)
  await assert.rejects(read(), /LOOKUP_REQUIRED/)
  assert.equal(adapter.hits().length,1)
  await assert.rejects(p.run(b.targetId,0), /RESPONSE_LOST/)
  assert.equal(adapter.hits().length,2)
  assert.equal((await read(issue('third'))).target.verified,true)
})

for (const field of ['storeId','requestId','payloadDigest','platform','stableAccountId','targetId','operationId']) {
  test('T41 T53 lookup scope rejects changed ' + field, async t => {
    const {scope,read,issue,host,adapter} = await unknown(t)
    const q = issue()
    const wrong = {...scope,[field]:field === 'payloadDigest' ? 'd'.repeat(64) : 'other'}
    await assert.rejects(read({...q,scope:wrong}),/LOOKUP_SCOPE/)
    if (field === 'targetId' || field === 'operationId') {
      const foreign = host.approveLookup(wrong,terms('different'))
      await assert.rejects(read(foreign),/LOOKUP_SCOPE/)
    } else assert.throws(() => host.approveLookup(wrong,terms('different')),/LOOKUP_SCOPE|NO_APPROVAL|UNCOORDINATED_RECEIVER/)
    assert.equal((await read(q)).target.verified,true)
    assert.equal(adapter.hits().length,1)
  })
}

for (const damage of ['delete','scope','active']) {
  test('T37 T53 missing or changed lookup ' + damage, async t => {
    const {db,issue,read,host,adapter} = await unknown(t)
    const q = issue()
    host.revokeLookup(q.lookupId)
    db({delete:'DELETE FROM lookups',scope:"UPDATE lookups SET data='{}'",active:'UPDATE lookups SET active=1'}[damage],'host')
    await assert.rejects(read(),/LOOKUP_MISMATCH/)
    await assert.rejects(read(q),/LOOKUP_MISMATCH/)
    assert.equal(adapter.hits().length,1)
  })
}

for (const phase of ['dispatch','receipt']) for (const action of ['withdraw','revoke','replace','expire','epoch','sibling']) {
  test('T41 T45 T53 read cut ' + phase + ' ' + action, async t => {
    let now = 100, epoch = 'live'
    const {issue,read,host,adapter,db,dir,a,b} = await unknown(t,{clock:()=>now,current:nonce=>({nonce,epoch,active:true})})
    const q = issue()
    const decide = host.decide.bind(host)
    const original = adapter.lookup.bind(adapter)
    const peer = new SimulatedHost(dir,adapter,{current,clock:()=>now})
    let n = 0, calls = 0
    adapter.lookup = (...args) => { calls++; return original(...args) }
    host.decide = (challenge,apply) => {
      decide(challenge,apply)
      if (challenge.point !== 'LOOKUP' || ++n !== (phase === 'dispatch' ? 1 : 2)) return
      if (action === 'expire') now = q.expiresAt
      if (action === 'epoch') epoch = 'next'
      if (action === 'replace') peer.approveLookup(q.scope,terms('replace'))
      if (action === 'revoke') peer.revokeLookup(q.lookupId)
      if (action === 'sibling' || action === 'withdraw')
        peer.withdraw(JSON.parse(db('SELECT data FROM grants','host')[0].data),action === 'withdraw' ? a : b)
    }
    try {
      if (action === 'sibling') assert.equal((await read(q)).target.verified,true)
      else {
        await assert.rejects(read(q), /LOOKUP_REVOKED|REVOKED|EXPIRED_APPROVAL|HOST_CHANGED/)
        assert.equal(calls,Number(phase === 'receipt'))
        assert.equal(db('SELECT * FROM events WHERE pending=1','receiver').length,0)
        assert.equal(db('SELECT * FROM observations').length,0)
      }
      assert.equal(adapter.hits().length,1)
    } finally { peer.close() }
  })
}

test('T38 T45 T53 fresh supervisor may approve only a new read', async t => {
  let epoch = 'live'
  const {p,read,issue,adapter,b} = await unknown(t,{current:nonce=>({nonce,epoch,active:true})})
  const old = issue()
  epoch = 'new'
  await assert.rejects(read(old),/HOST_CHANGED/)
  assert.equal((await read(issue('replacement'))).target.verified,true)
  await assert.rejects(p.run(b.targetId,0),/HOST_CHANGED/)
  assert.equal(adapter.hits().length,1)
})

test('T38 T53 lookup must still honor current account evidence', async t => {
  let now = 100
  const data = input()
  data.targets[0].capabilities.account.expiresAt = 150
  const {issue,read,adapter} = await unknown(t,{clock:()=>now},data)
  now = 150
  await assert.rejects(read(issue()),/QUERY_UNAVAILABLE/)
  assert.equal(adapter.hits().length,1)
})

for (const mode of ['DIRECT','STAGED','MANUAL']) {
  test('T41 T53 lookup grants cannot write ' + mode, async t => {
    let now = 100
    const data = input()
    data.targets[1].mode = mode
    const {p,host,b,scope,read,adapter} = await unknown(t,{clock:()=>now},data)
    now = 1000
    const q = host.approveLookup(scope,{...terms(),startsAt:now,expiresAt:1001})
    assert.equal((await read(q)).target.verified,true)
    const submit = mode === 'MANUAL' ? p.beginHandoff(b.targetId,0) : p.run(b.targetId,0)
    await assert.rejects(submit,/EXPIRED_APPROVAL/)
    assert.equal(adapter.hits().length,1)
  })
}

for (const mode of ['STAGED','MANUAL']) {
  test('T41 T53 read original step after stop ' + mode, async t => {
    const {p,host,adapter} = rig(t,{platform:{lost:()=>true}})
    const data = input()
    data.targets[0].mode = mode
    const args = grant(host,data)
    const [a] = p.confirm(...args).targets
    const id = a.targetId
    assert.throws(() => p.lookupScope(id),/NO_LOOKUP/)
    if (mode === 'MANUAL') await p.beginHandoff(id,0)
    else await assert.rejects(p.run(id,0),/RESPONSE_LOST/)
    p.withdraw(...args,a)
    const q = host.approveLookup(p.lookupScope(id),terms())
    const {target} = await p.reconcile(id,p.target(id).version,q)
    assert.equal(target.stopped,true)
    assert.equal(target.verified,false)
    assert.equal(target.state,mode === 'MANUAL' ? 'HANDOFF' : 'UPLOADED')
    assert.equal(adapter.hits().length,1)
    assert.equal(adapter.hits()[0].operationId,q.scope.operationId)
  })
}

test('T41 T53 exact lookup terms and exclusive time boundaries', async t => {
  let now = 100
  const {host,scope,read,adapter} = await unknown(t,{clock:()=>now})
  for (const patch of [{startsAt:200},{expiresAt:0},{expiresAt:1.5},{lookupId:''},{authorizationRef:''},{role:'publish'}])
    assert.throws(() => host.approveLookup(scope,{...terms(),...patch}),/INVALID_|UNKNOWN_FIELD|UNSAFE_NUMBER/)
  const q = host.approveLookup(scope,{...terms(),startsAt:101})
  await assert.rejects(read(q),/EXPIRED_APPROVAL/)
  now = 101
  await assert.rejects(read({...q,expiresAt:201}),/LOOKUP_SCOPE/)
  await assert.rejects(read({...q,approvedBy:'different'}),/LOOKUP_SCOPE/)
  assert.equal((await read(q)).target.verified,true)
  assert.equal(adapter.hits().length,1)
})

test('T37 T42 wrong execution UUID at same path cannot consume a stop', async t => {
  const {p,dir,opts,host,db,adapter} = rig(t)
  const [a] = p.confirm(...grant(host)).targets
  await p.close()
  host.withdraw(JSON.parse(db('SELECT data FROM grants','host')[0].data),a)
  const save = directory(t)
  for (const name of ['controller.sqlite','execution.sqlite','continuity.sqlite'])
    renameSync(join(dir,name),join(save,name))
  // Provision an independent empty ledger at the very same canonical path.
  const fake = new SimulatedHost(directory(t),adapter,{initialize:true,executionDirectory:dir})
  const blank = new Publisher({...opts,host:fake,initialize:true})
  await blank.close()
  fake.close()
  assert.throws(() => new Publisher(opts), /EXECUTION_MISMATCH/)
  assert.equal(host.withdrawals().length,1)
  assert.equal(db('SELECT * FROM commands').length,0)
})

test('T41 T53 conditioned grant and withdrawal commit together on storage error', async t => {
  const {p,a,db,host,read,issue,adapter} = await unknown(t)
  const q = issue()
  db("CREATE TRIGGER fail_query BEFORE UPDATE ON lookups BEGIN SELECT RAISE(ABORT,'query failure'); END",'host')
  assert.throws(()=>host.revoke('demo',a),/query failure/)
  assert.equal(db('SELECT * FROM revoked','host').length,0)
  assert.equal(db('SELECT active FROM lookups','host')[0].active,1)
  await assert.rejects(read(q),/HOST_PAUSED/)
  db('DROP TRIGGER fail_query','host')
  host.revoke('demo',a)
  p.recover()
  assert.equal(db('SELECT active FROM lookups','host')[0].active,0)
  await assert.rejects(read(q),/LOOKUP_REVOKED/)
  assert.equal((await read(issue('fresh'))).target.verified,true)
  assert.equal(adapter.hits().length,1)
})

for (const phase of ['dispatch','receipt']) {
  test('T33 T41 matched ledger still requires original host object ' + phase, async t => {
    const {host,p,dir,register,adapter} = rig(t,{host:{current}})
    const [a] = register()
    const peer = new SimulatedHost(dir,adapter,{current,clock:()=>100})
    try {
      peer.synchronize()
      const decide = host.decide.bind(host)
      let checks = 0
      host.decide = (q,apply) => {
        if (q.point === 'DELIVER' && ++checks === (phase === 'dispatch' ? 1 : 2)) return peer.decide(q,apply)
        decide(q,apply)
      }
      await assert.rejects(p.run(a.targetId,0),/UNCOORDINATED_RECEIVER/)
      assert.equal(checks,phase === 'dispatch' ? 1 : 2)
      assert.equal(adapter.hits().length,0)
    } finally { peer.close() }
  })
}

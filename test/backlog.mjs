// Standalone Node 24 benchmark. Each measurement owns a process and fresh SQLite files.
import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { basename, resolve } from 'node:path'
import { DatabaseSync, StatementSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'

const sizes = [8, 16, 32, 64, 128, 256, 512, 1024]
const cases = ['unknown', 'normal', 'reverse', 'duplicate', 'late', 'conflict']
const extra = { media: [1, 2, 4], snapshot: [2], lineage: [4, 8, 16, 32], retained: [256, 2048, 16384] }
const available = [...cases, ...Object.keys(extra)]
const source = process.env.BACKLOG_ROOT || resolve(import.meta.dirname, '..')
const { input } = await import(pathToFileURL(resolve(source, 'examples/local.mjs')))
const { rig, event, follow } = await import(pathToFileURL(resolve(source, 'test/support.mjs')))
const round = n => Math.round(n * 10) / 10

// Read metrics count SQL API results, not physical storage or internal index scans.
// Record write lock duration on each database independently. No product hooks.
function measure(sync) {
  const stats = () => ({ queries: 0, rows: 0, writes: 0, maxWriteMs: 0 })
  const core = stats(), sim = stats()
  const dp = DatabaseSync.prototype, sp = StatementSync.prototype
  const { prepare, exec } = dp, { get, all, iterate } = sp
  const buckets = new WeakMap(), start = new WeakMap(), statements = new WeakMap()
  let queue = 0, history = 0
  function owner(db) {
    if (!buckets.has(db)) {
      const file = basename(db.location())
      buckets.set(db, ['execution.sqlite', 'controller.sqlite', 'continuity.sqlite'].includes(file) ? core : sim)
    }
    return buckets.get(db)
  }
  dp.prepare = function (sql, ...args) {
    const stmt = prepare.call(this, sql, ...args)
    statements.set(stmt, owner(this))
    return stmt
  }
  dp.exec = function (sql) {
    const result = exec.call(this, sql)
    if (sql === 'BEGIN IMMEDIATE') start.set(this, performance.now())
    if (start.has(this) && (sql === 'COMMIT' || sql === 'ROLLBACK')) {
      const b = owner(this)
      b.writes++
      b.maxWriteMs = Math.max(b.maxWriteMs, performance.now() - start.get(this))
      start.delete(this)
    }
    return result
  }
  function record(stmt, n) {
    const b = statements.get(stmt)
    b.queries++
    b.rows += n
    if (/FROM (events WHERE pending=1|inbox) ORDER BY event/.test(stmt.sourceSQL)) queue += n
    if (/SELECT \* FROM observations WHERE id=\? ORDER BY rowid/.test(stmt.sourceSQL)) history += n
  }
  sp.get = function (...args) {
    const result = get.apply(this, args)
    record(this, Number(result !== undefined))
    return result
  }
  sp.all = function (...args) {
    const result = all.apply(this, args)
    record(this, result.length)
    return result
  }
  sp.iterate = function* (...args) {
    let n = 0
    try {
      for (const row of iterate.apply(this, args)) { n++; yield row }
    } finally { record(this, n) }
  }
  const rss = process.memoryUsage.rss()
  const before = performance.now()
  try {
    sync()
    const ms = round(performance.now() - before)
    const rssDeltaMiB = round((process.memoryUsage.rss() - rss) / 1048576)
    const peakMiB = round(process.resourceUsage().maxRSS / 1024)
    for (const b of [core, sim]) b.maxWriteMs = round(b.maxWriteMs)
    return { queue, history, core, sim, ms, rssDeltaMiB, peakMiB }
  } finally {
    Object.assign(dp, { prepare, exec })
    Object.assign(sp, { get, all, iterate })
  }
}

async function sample(kind, n) {
  const done = []
  const { p, adapter, register, db, host } = rig({ after: f => done.unshift(f) }, { platform: { lost: () => true } })
  try {
    const [{ targetId }] = register()
    await assert.rejects(p.run(targetId, 0), /RESPONSE_LOST/)
    const old = p.target(targetId)
    assert.equal(old.state, 'UNKNOWN')
    if (kind === 'late') p.cancel(targetId, old.version)
    const items = Array.from({ length: n }, (_, i) => event(old, {
      revision: kind === 'reverse' ? n - i : i + 1,
      ...(kind === 'unknown' ? { status: 'UNKNOWN', workId: null, visibility: null } : {}),
      ...(kind === 'conflict' && i % 2 ? { workId: 'different' } : {})
    })).map(Object.freeze)
    Object.freeze(items)
    if (adapter.emitBatch) adapter.emitBatch(items)
    else for (const item of items) adapter.emit(item)
    if (kind === 'duplicate') {
      // Hold acknowledgements after durable ingestion. Redeliver the same IDs.
      host.acknowledge = () => {}
      host.acknowledgeBatch = () => {}
      if (process.argv.includes('--baseline')) p.sync()
      else assert.throws(() => p.sync(), /INCOMPLETE_SYNC/)
      delete host.acknowledge
      delete host.acknowledgeBatch
      assert.equal(host.inbox().length, n)
      assert.equal(p.target(targetId).observations.length, n)
    }
    const metrics = measure(() => p.sync())
    const target = p.target(targetId)
    assert.deepEqual(target.observations, items)
    assert.equal(db('SELECT count(*) AS n FROM observation_bindings')[0].n, n)
    assert.equal(adapter.pending().length, 0)
    assert.equal(host.inbox().length, 0)
    assert.equal(adapter.hits().length, 1)
    assert.equal(target.stopped, kind === 'late')
    assert.equal(target.disputed, kind === 'conflict')
    assert.equal(target.state, kind === 'unknown' ? 'UNKNOWN' : 'PUBLISHED')
    assert.equal(target.verified, kind !== 'unknown' && kind !== 'conflict')
    assert.deepEqual(target.operations.at(-1).latest,
      kind === 'conflict' || kind === 'reverse' ? items[0] : items.at(-1))
    assert.equal(target.next, target.verified ? 'NONE' : 'VERIFY_ONLY')
    assert.deepEqual(db('SELECT event,op,work FROM proofs').map(r => [r.event, r.op, r.work]),
      kind === 'unknown' ? [] : [[items[0].eventId, items[0].operationId, items[0].workId]])
    assert.deepEqual(db('PRAGMA foreign_key_check'), [])
    if (kind === 'duplicate' && !process.argv.includes('--baseline')) {
      await assert.rejects(p.run(targetId, target.version), /RECOVERY_REQUIRED/)
      p.recover()
      assert.deepEqual(p.target(targetId), target)
    }
    await assert.rejects(p.run(targetId, target.version), /NOT_RUNNABLE/)
    assert.equal(adapter.hits().length, 1)
    if (!process.argv.includes('--baseline')) {
      // Guard both the two original SQL paths and total result rows. A
      // renamed SELECT must not hide a reintroduced per-event full scan.
      assert.ok(metrics.queue > 0 && metrics.queue <= 16 * n, 'queue scan growth')
      assert.ok(metrics.history > 0 && metrics.history <= 3 * n, 'history scan growth')
      for (const b of [metrics.core, metrics.sim]) {
        assert.ok(b.rows > 0 && b.rows <= 64 * n + 256, 'result row growth')
        assert.ok(b.queries > 0 && b.queries <= 64 * n + 256, 'query growth')
      }
    }
    return { kind, n, ...metrics }
  } finally { for (const finish of done) await finish() }
}

// Isolate SQL work hidden by the result-row counts. Copy the receiver schema
// to a separate file so synthetic padding never reaches a business database.
async function retained(n) {
  const done = []
  const { dir, db } = rig({ after: f => done.unshift(f) })
  const file = new DatabaseSync(resolve(dir, 'retained.sqlite'))
  try {
    for (const { sql } of db("SELECT sql FROM sqlite_schema WHERE tbl_name='events' AND sql IS NOT NULL ORDER BY type DESC", 'receiver'))
      file.exec(sql)
    file.prepare(`WITH RECURSIVE rows(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM rows WHERE i<?)
      INSERT INTO events SELECT printf('%08x', i*2654435761 % 4294967296),
      printf('%01024d', i), printf('%064d', i), i>? FROM rows`).run(n + 8, n)
    const sql = ['SELECT event,data,seal FROM events WHERE pending=1 ORDER BY event',
      'SELECT * FROM events WHERE pending=1 ORDER BY rowid']
    const reads = sql.map(text => file.prepare(text))
    const plans = sql.map(text => file.prepare('EXPLAIN QUERY PLAN ' + text).all().map(r => r.detail))
    for (const stmt of reads) assert.equal(stmt.all().length, 8)
    const start = performance.now()
    for (let i = 0; i < 32; i++) for (const stmt of reads) assert.equal(stmt.all().length, 8)
    return { kind: 'retained', n, plans, ms: round(performance.now() - start) }
  } finally {
    file.close()
    for (const finish of done) await finish()
  }
}

// Time only the final transfer. Setting up the chain is deliberately separate.
async function lineage(n) {
  const done = []
  const { p, register, adapter } = rig({ after: f => done.unshift(f) })
  try {
    let [last] = register()
    for (let i = 1; i < n; ++i) {
      p.cancel(last.targetId, last.version)
      last = register(follow(p.target(last.targetId)), 'generation-' + i)[0]
    }
    p.cancel(last.targetId, last.version)
    const next = follow(p.target(last.targetId))
    const metrics = measure(() => { last = register(next, 'final')[0] })
    assert.equal(last.next, 'RUN')
    assert.equal(adapter.hits().length, 0)
    return { kind: 'lineage', n, ...metrics }
  } finally { for (const finish of done) await finish() }
}

// Hold every independent reader in use at the same time. The bytes here
// exercise snapshot isolation, not media decoding or file recognition.
async function media(n, small = false) {
  const done = [], gate = Promise.withResolvers(), ready = Promise.withResolvers()
  const raw = Buffer.alloc(small ? 100 : 16 * 1048576, 42), snapshots = new Set()
  if (small) for (let i = 0; i < raw.length; i++) raw[i] = i
  const { p, register, adapter } = rig({ after: f => done.unshift(f) }, {
    engine: { media: { async open() {
      return { async read() { return raw }, close() { closed++ } }
    } } },
    platform: { async accepted({ action, stableAccountId }, [bytes]) {
      const expected = small && stableAccountId !== 'local-0' ? 40 : raw.length
      assert.equal(action.offset, 0)
      assert.equal(action.length, expected)
      assert.equal(Buffer.compare(bytes, raw.subarray(0, expected)), 0)
      assert.equal(bytes.buffer.byteLength, bytes.byteLength, 'snapshot exposes a larger allocation')
      assert.notEqual(bytes.buffer, raw.buffer)
      assert.ok(!snapshots.has(bytes.buffer))
      snapshots.add(bytes.buffer)
      if (snapshots.size === n) ready.resolve()
      await gate.promise
    } }
  })
  let closed = 0
  try {
    const data = input()
    data.video.sha256 = data.video.report.inputSha256 = createHash('sha256').update(raw).digest('hex')
    data.video.byteLength = data.video.report.byteLength = raw.length
    const targets = Array.from({ length: n }, (_, i) => {
      data.targets.length = 1
      const t = data.targets[0]
      delete t.cover
      t.mode = 'STAGED'
      if (small && i > 0) t.parts = [[40, 60]]
      t.capabilities.stableAccountId = t.capabilities.account.scope.stableAccountId = 'local-' + i
      return register(data, 'media-' + i)[0]
    })
    const rss = process.memoryUsage.rss(), start = performance.now()
    const task = Promise.all(targets.map(t => p.run(t.targetId, t.version)))
    let result
    try {
      await Promise.race([task, ready.promise])
      assert.equal(snapshots.size, n)
      assert.equal(closed, 0)
      result = { kind: small ? 'snapshot' : 'media', n, inputBytes: raw.length, ms: round(performance.now() - start),
        rssDeltaMiB: round((process.memoryUsage.rss() - rss) / 1048576),
        peakMiB: round(process.resourceUsage().maxRSS / 1024) }
    } finally { gate.resolve() }
    const completed = await task
    assert.ok(completed.every(({ target, cleanup }) => target.state === 'UPLOADED' && cleanup.length === 0))
    assert.equal(closed, n)
    assert.equal(adapter.hits().length, n)
    return result
  } finally { for (const finish of done) await finish() }
}

if (process.argv[2] === '--one') {
  const kind = process.argv[3], n = Number(process.argv[4])
  assert.ok(available.includes(kind), 'unknown benchmark')
  assert.ok(Number.isSafeInteger(n) && n >= (kind === 'conflict' ? 2 : 1), 'invalid sample size')
  const run = cases.includes(kind) ? () => sample(kind, n) : { media, lineage, retained, snapshot: n => media(n, true) }[kind]
  console.log(JSON.stringify(await run(n)))
} else {
  const args = process.argv.slice(2).filter(k => k !== '--baseline')
  for (const kind of args.length ? args : cases) {
    assert.ok(available.includes(kind), 'unknown benchmark')
    for (const n of extra[kind] ?? sizes) {
      const argv = [import.meta.filename, '--one', kind, String(n)]
      if (process.argv.includes('--baseline')) argv.push('--baseline')
      process.stdout.write(execFileSync(process.execPath, argv, { encoding: 'utf8' }))
    }
  }
}

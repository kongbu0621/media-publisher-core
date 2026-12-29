import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { Publisher, approvalFor, createPlan } from '../dist/engine.js'
import { SimulatedPlatform, SimulatedHost } from '../dist/simulation.js'
import { input, media } from '../examples/local.mjs'

export function directory(t) {
  const path = mkdtempSync(join(tmpdir(), 'p0b-'))
  t.after(() => rmSync(path, { recursive: true, force: true }))
  return path
}
export function sql(path, query, name = 'execution', ...values) {
  const db = new DatabaseSync(join(path, name + '.sqlite'))
  try { return values.length || !query.includes(';') ? db.prepare(query).all(...values) : db.exec(query) }
  finally { db.close() }
}
// Inject at the actual SQLite commit boundary. A trigger on the business
// statement would now fail the independent row-count check before COMMIT.
export function deferredFailure(t, dir, table) {
  const path = join(dir, 'execution.sqlite')
  sql(dir, 'CREATE TABLE injection(id TEXT REFERENCES targets(id) DEFERRABLE INITIALLY DEFERRED)')
  const exec = DatabaseSync.prototype.exec
  let injected = false
  DatabaseSync.prototype.exec = function (statement) {
    if (!injected && statement === 'COMMIT' && this.location() === path &&
      this.prepare('SELECT 1 FROM ' + table).get()) {
      injected = true
      exec.call(this, "INSERT INTO injection VALUES('absent')")
    }
    return exec.call(this, statement)
  }
  t.after(() => { DatabaseSync.prototype.exec = exec })
}
export function withRemoteDraft(t) {
  t.mode = 'STAGED'
  t.draft = true
  t.capabilities.requested.splice(1, 0, 'DRAFT')
  for (const evidence of [t.profile.rules, t.capabilities.adapter, t.capabilities.account])
    evidence.supports.DRAFT = 'SUPPORTED'
}
export function grant(host, data = input(), request = 'demo') {
  const plan = createPlan(data)
  const approval = approvalFor(request, 'ok-' + request, plan, 100, 1000, 'user', 'reference')
  host.approve(plan, approval)
  return [request, plan, approval]
}
export function rig(t, options = {}) {
  const dir = directory(t)
  const adapter = new SimulatedPlatform(dir, { initialize: true, ...options.platform })
  const host = new SimulatedHost(dir, adapter, { initialize: true, clock: () => 100, ...options.host })
  const opts = { directory: dir, media, adapter, host, ...options.engine }
  const p = new Publisher({ ...opts, initialize: true })
  t.after(async () => { await p.close(); host.close(); adapter.close() })
  if (!options.cold) p.recover()
  const register = (data, request) => p.confirm(...grant(host, data, request)).targets
  return { p, host, adapter, dir, opts, register, db: (...args) => sql(dir, ...args) }
}
export function event(t, props = {}) {
  const op = t.operations.at(-1)
  return {
    schema: 'Receipt/v1', eventId: randomUUID(), source: 'local', operationId: op.operationId,
    requestRef: op.operationId, targetId: t.targetId, action: op.action, platform: t.platform,
    stableAccountId: t.stableAccountId, observedAt: 101, revision: 2, status: 'PUBLISHED', visibility: 'private',
    evidenceDigest: 'f'.repeat(64), workId: 'latest', object: null, ...props
  }
}
export function follow(t, mode = 'DIRECT') {
  const data = input()
  data.targets = data.targets.filter(x => x.profile.selector.platform === t.platform)
  Object.assign(data.targets[0], { mode, previous: { targetId: t.targetId, version: t.version, reuse: t.objects } })
  return data
}

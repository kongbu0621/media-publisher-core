import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { digest } from '@kongbu0621/media-platform-specs'
import { copy, exact, freeze, hash, id, integer, key, requireThat, type Command, type TargetKey } from './contract.js'
import { all, check, isolatedChange, one } from './sqlite.js'

export interface LookupScope extends TargetKey {
  storeId: string
  requestId: string
  payloadDigest: string
  targetId: string
  operationId: string
}
export interface LookupTerms {
  lookupId: string
  startsAt: number
  expiresAt: number
  approvedBy: string
  authorizationRef: string
}
export interface LookupApproval extends LookupTerms { scope: LookupScope }
export interface LookupRequest { scope: LookupScope; approval?: LookupApproval }

export function approvalSnapshot(value: LookupApproval) {
  const a = copy(value)
  exact(a, 'lookupId startsAt expiresAt approvedBy authorizationRef scope')
  exact(a.scope, 'storeId requestId payloadDigest platform stableAccountId targetId operationId')
  key(a.scope)
  hash(a.scope.payloadDigest)
  for (const field of [a.scope.storeId, a.scope.requestId, a.scope.targetId, a.scope.operationId,
    a.lookupId, a.approvedBy, a.authorizationRef]) id(field)
  integer(a.startsAt)
  integer(a.expiresAt)
  requireThat(a.startsAt < a.expiresAt, 'INVALID_WINDOW')
  return freeze(a)
}

// Persist the deployment choice before the first controller is allowed to
// enroll. An interrupted pairing can be completed only by that same store.
export function authoritySchema(location: string, host: string = randomUUID()) {
  return `CREATE TABLE authority(singleton INTEGER PRIMARY KEY CHECK(singleton=1),
    host TEXT NOT NULL, location TEXT NOT NULL, ledger TEXT, paired INTEGER NOT NULL CHECK(paired IN (0,1)),
    seal TEXT NOT NULL, queries TEXT NOT NULL) STRICT;
    INSERT INTO authority VALUES(1,'${host}','${location}',NULL,0,'${digest([host,location,null,0])}','${digest([])}');
    CREATE TABLE lookups(id TEXT PRIMARY KEY, data TEXT NOT NULL, epoch TEXT NOT NULL,
      active INTEGER NOT NULL CHECK(active IN (0,1)), seal TEXT NOT NULL) STRICT`
}

type Owner = {host:string; location:string; ledger:string|null; paired:number; seal:string; queries:string}
function owner(db: DatabaseSync, location: string) {
  const o = one<Owner>(db, 'SELECT * FROM authority WHERE singleton=1')
  check(o && o.location === location && o.seal === digest([o.host,location,o.ledger,o.paired]), 'EXECUTION_MISMATCH')
  return o
}
export function requireOwner(db: DatabaseSync, location: string, ledger: string) {
  const o = owner(db, location)
  requireThat(o.paired && o.ledger === ledger, 'UNCOORDINATED_RECEIVER')
  return o.host
}
// The old host has no UUID. Only a verified deployment may migrate, and
// the selection must survive rollback of the first host transaction.
function migrationOwner(location: string, ledger: string) {
  return digest(['legacy-host/v1', location, ledger])
}
export function selectOwner(db: DatabaseSync, location: string, ledger: string, legacy: string|undefined, empty: boolean) {
  if (one<{user_version:number}>(db, 'PRAGMA user_version')!.user_version === 2) {
    check(legacy === ledger, 'LEGACY_EXECUTION_REQUIRED')
    return migrationOwner(location, ledger)
  }
  const o = owner(db, location)
  check(!o.paired && (o.ledger === null ? empty : o.ledger === ledger), 'EXECUTION_MISMATCH')
  return o.host
}
export function pair(db: DatabaseSync, location: string, ledger: string, previous: string|null,
  write: (fn: () => string) => string, legacy: string|undefined, empty: boolean) {
  const state = () => one<{user_version:number}>(db, 'PRAGMA user_version')!.user_version
  if (state() === 4 && owner(db, location).paired) {
    const o = owner(db, location)
    check(o.ledger === ledger && previous === o.host, 'EXECUTION_MISMATCH')
    return o.host
  }
  return write(() => {
    if (state() === 2) {
      check(legacy === ledger && previous === null, 'LEGACY_EXECUTION_REQUIRED')
      db.exec(authoritySchema(location, migrationOwner(location, ledger)) + '; PRAGMA user_version=4')
    } else check(owner(db, location).ledger !== null || empty, 'EXECUTION_MISMATCH')
    const o = owner(db, location)
    check(!o.paired && (o.ledger === null || o.ledger === ledger) &&
      (previous === null || (previous === o.host && o.ledger === ledger)), 'EXECUTION_MISMATCH')
    const paired = Number(previous !== null)
    isolatedChange(db, 'UPDATE authority SET ledger=?,paired=?,seal=? WHERE singleton=1',
      ledger, paired, digest([o.host,location,ledger,paired]))
    const saved = owner(db, location)
    check(saved.ledger === ledger && saved.paired === paired)
    return saved.host
  })
}

// Keep closed grants as tombstones. A missing row must never reopen implicit
// access. Validate the complete small, local grant set before using or editing it.
type Row = {id:string; data:string; epoch:string; active:number; seal:string}
function queries(db: DatabaseSync, location: string) {
  const rows = all<Row>(db, 'SELECT * FROM lookups ORDER BY id')
  check(owner(db, location).queries === digest(rows.map(r => r.seal)), 'LOOKUP_MISMATCH')
  return rows.map(row => {
    const a = JSON.parse(row.data) as LookupApproval
    check(a.lookupId === row.id && row.seal === digest([a,row.epoch,row.active]), 'LOOKUP_MISMATCH')
    return {a, epoch:row.epoch, active:row.active}
  })
}
function sealQueries(db: DatabaseSync, location: string) {
  const seals = all<{seal:string}>(db, 'SELECT seal FROM lookups ORDER BY id')
  isolatedChange(db, 'UPDATE authority SET queries=? WHERE singleton=1', digest(seals.map(r => r.seal)))
  queries(db, location)
}
export function closeQueries(db: DatabaseSync, location: string, matches: (a: LookupApproval) => boolean) {
  const rows = queries(db, location).filter(r => matches(r.a))
  for (const {a,epoch,active} of rows) if (active)
    isolatedChange(db, 'UPDATE lookups SET active=0,seal=? WHERE id=? AND active=1', digest([a,epoch,0]), a.lookupId)
  if (rows.some(r => r.active)) sealQueries(db, location)
  return rows.length
}
function verifyScope(db: DatabaseSync, location: string, c: Command, s: LookupScope) {
  requireOwner(db, location, s.storeId)
  requireThat(c.requestId === s.requestId && c.payloadDigest === s.payloadDigest &&
    c.plan.targets.some(t => key(t) === key(s)), 'LOOKUP_SCOPE')
}
export function issueQuery(db: DatabaseSync, location: string, c: Command, a: LookupApproval, epoch: string) {
  verifyScope(db, location, c, a.scope)
  const prior = queries(db, location).find(r => r.a.lookupId === a.lookupId)
  if (prior) {
    requireThat(prior.epoch === epoch && digest(prior.a) === digest(a), 'ID_CONFLICT')
    requireThat(prior.active, 'LOOKUP_REVOKED')
    return
  }
  closeQueries(db, location, x => digest(x.scope) === digest(a.scope))
  isolatedChange(db, 'INSERT INTO lookups VALUES(?,?,?,1,?)', a.lookupId, JSON.stringify(a), epoch, digest([a,epoch,1]))
  sealQueries(db, location)
  check(queryEpoch(db, location, c, {scope:a.scope, approval:a}) === epoch)
}
export function queryEpoch(db: DatabaseSync, location: string, c: Command, request: LookupRequest) {
  const {scope,approval} = request
  verifyScope(db, location, c, scope)
  const rows = queries(db, location).filter(r => digest(r.a.scope) === digest(scope))
  if (!approval) {
    requireThat(!rows.length, 'LOOKUP_REQUIRED')
    return undefined
  }
  requireThat(digest(scope) === digest(approval.scope), 'LOOKUP_SCOPE')
  const row = rows.find(r => r.a.lookupId === approval.lookupId)
  requireThat(row && digest(row.a) === digest(approval), 'LOOKUP_SCOPE')
  requireThat(row.active, 'LOOKUP_REVOKED')
  return row.epoch
}

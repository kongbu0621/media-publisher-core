import { randomUUID } from 'node:crypto'
import { digest } from '@kongbu0621/media-platform-specs'
import type { SimulationStore } from './queue.js'
import { check, isolatedChange, one } from './sqlite.js'

// The role stamp changes with every commit. The custody identifier never
// changes. Bind it to the canonical directory as well as to its peer.
type Link = { id: string; peer: string|null; seal: string }
const table = 'CREATE TABLE custody(singleton INTEGER PRIMARY KEY CHECK(singleton=1), id TEXT NOT NULL, peer TEXT, seal TEXT NOT NULL) STRICT'
function seal(s: SimulationStore, id: string, peer: string|null) {
  return digest([s.db.location(), id, peer])
}
function read(s: SimulationStore) {
  if (!one(s.db, "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='custody'")) return null
  const link = one<Link>(s.db, 'SELECT * FROM custody WHERE singleton=1')
  check(link && link.id && link.seal === seal(s,link.id,link.peer), 'CUSTODY_MISMATCH')
  return link
}
function install(s: SimulationStore, id: string, peer: string|null) {
  s.db.exec(table)
  isolatedChange(s.db, 'INSERT INTO custody VALUES(1,?,?,?)', id, peer, seal(s,id,peer))
  check(read(s)?.id === id, 'CUSTODY_MISMATCH')
}

export function provisionReceiver(receiver: SimulationStore) {
  if (receiver.fresh) receiver.write(() => install(receiver, randomUUID(), null))
}

// A newly initialized host and its source share a unique, immutable
// pairing ID. Only a paired authority can claim the receiver in reverse.
export function provision(host: SimulationStore, source: SimulationStore, receiver?: SimulationStore) {
  if (!host.fresh) return
  const id = randomUUID()
  const r = receiver ? read(receiver) : null
  check(source.fresh && (!receiver || r), 'CUSTODY_MISMATCH')
  host.write(() => install(host,id,r?.id ?? null))
  source.write(() => install(source,id,null))
}

export interface LegacyCustody { source: string; receiver: string }

// Bind the exact old tips from a stopped, independently checked set.
// Preserve a durable prefix on each store, so a retry uses the same IDs
// even if the independent witness advanced before the interruption.
export function migrate(host: SimulationStore, source: SimulationStore, receiver: SimulationStore|undefined,
  legacy: LegacyCustody|undefined, owner: string) {
  if (read(host)) return
  check(legacy && receiver, 'LEGACY_CUSTODY_REQUIRED')
  const id = digest([owner,legacy.source,legacy.receiver])
  const rid = digest([id,'receiver'])
  function validate(store: SimulationStore, stamp: string, expected: string, peer: string|null) {
    const row = read(store)
    if (row) check(row.id === expected && row.peer === peer, 'CUSTODY_MISMATCH')
    else check(one(store.db, 'SELECT 1 FROM continuity WHERE singleton=1 AND current=?',stamp), 'CUSTODY_MISMATCH')
    return !row
  }
  // Reject a wrong second tip before writing even the first role.
  const roles = [[source,legacy.source,id,null], [receiver,legacy.receiver,rid,id]] as const
  for (const [s,stamp,key,peer] of roles) validate(s,stamp,key,peer)
  for (const [s,stamp,key,peer] of roles) s.write(() => {
    if (validate(s,stamp,key,peer)) install(s,key,peer)
  })
  host.write(() => install(host,id,rid))
}

export function checkSource(host: SimulationStore, source: SimulationStore) {
  const h = read(host)
  check(h && h.id === read(source)?.id, 'CUSTODY_MISMATCH')
  return h
}

export function custody(host: SimulationStore, source: SimulationStore, receiver: SimulationStore|undefined,
  claim = false) {
  const h = checkSource(host,source)
  if (!receiver) return h.peer
  const r = read(receiver)
  check(r && (!r.peer || r.peer === h.id), 'CUSTODY_MISMATCH')
  if (claim && h.peer === null) host.write(() => {
    isolatedChange(host.db, 'UPDATE custody SET peer=?,seal=? WHERE singleton=1 AND id=? AND peer IS NULL',
      r.id, seal(host,h.id,r.id),h.id)
    h.peer = read(host)!.peer
  })
  check(r.id === h.peer, 'CUSTODY_MISMATCH')
  if (claim && r.peer === null) receiver.write(() => {
    isolatedChange(receiver.db, 'UPDATE custody SET peer=?,seal=? WHERE singleton=1 AND id=? AND peer IS NULL',
      h.id,seal(receiver,r.id,h.id),r.id)
  })
  check((r.peer ?? read(receiver)?.peer) === h.id, 'CUSTODY_MISMATCH')
  return h.peer
}

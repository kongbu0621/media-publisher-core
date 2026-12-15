// Run explicitly with Node.js 24. Only disposable copies of the design probe are edited.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Label, unique source span, replacement, targeted test pattern, expected failures, evidence.
const faults = [
  ["state", "AND state='QUEUED'", "", "independent queue restrictions", 1, "ERR_ASSERTION"],
  ["recovery", "db.exec(\"UPDATE targets SET state='UNKNOWN',version=version+1 WHERE state='IN_FLIGHT'\")", "void 0", "recovery fence busy", 1, "ERR_ASSERTION"],
  ["version", "AND version=? AND stopped=0 AND disputed", "AND ? IS NOT NULL AND stopped=0 AND disputed", "current version", 1, "INCOMPLETE_CLAIM"],
  ["stop", "AND stopped=0 AND disputed=0 AND state='QUEUED'", "AND disputed=0 AND state='QUEUED'", "current version", 1, "ERR_ASSERTION"],
  ["account", "AND t.subject=? AND t.platform=?", "AND ? IS NOT NULL AND t.platform=?", "late receipt", 1, "INCOMPLETE_RECEIPT"],
  ["proof", "if (!matched) return false", "if (!matched) return true", "late receipt", 1, "ERR_ASSERTION"],
  ["part", "UNIQUE(id,step,slot,part)", "UNIQUE(id,step,slot,part,attempt)", "two assets", 1, "ERR_ASSERTION"],
  ["slot", "UNIQUE(id,step,slot,part)", "UNIQUE(id,step,part)", "two assets", 1, "constraint failed"],
  ["approval", "commands(id TEXT PRIMARY KEY, approval TEXT UNIQUE", "commands(id TEXT PRIMARY KEY, approval TEXT", "request identity", 1, "ERR_ASSERTION"],
  ["payload", "JSON.stringify([approval,rows])", "JSON.stringify([approval])", "request identity", 1, "ERR_ASSERTION"],
  ["rollback", "db.exec('ROLLBACK')", "db.exec('COMMIT')", "conflict on the last target", 1, "ERR_ASSERTION"],
  ["observer", "receipt.source!=='platform'", "false", "late receipt", 1, "ERR_ASSERTION"],
  ["dispatch-version", "AND t.version=? AND t.stopped=0 AND t.disputed=0", "AND ? IS NOT NULL AND t.stopped=0 AND t.disputed=0", "every action checks", 1, "ERR_ASSERTION"],
  ["dispatch-guard", "JOIN guards g ON g.owner=t.id", "", "stop between", 1, "ERR_ASSERTION"],
  ["dispatch-once", "ON CONFLICT(op) DO NOTHING RETURNING op", "ON CONFLICT(op) DO UPDATE SET op=excluded.op RETURNING op", "dispatch wins", 1, "ERR_ASSERTION"],
  ["dispatch-revoked", "allowed!==true || ", "", "stop between", 1, "ERR_ASSERTION"],
  ["post-stop", "afterIntent(db,id)", "// missed stop", "stop between", 1, "ERR_ASSERTION"],
  ["marker", "!matched.sent || ", "", "unresolved evidence", 1, "constraint failed"],
  ["stop-after", "WHEN state='IN_FLIGHT' AND NOT EXISTS", "WHEN state='IN_FLIGHT' OR NOT EXISTS", "dispatch wins", 1, "ERR_ASSERTION"],
  ["prior-version", "AND t.version=?\n          AND t.stopped", "AND ? IS NOT NULL\n          AND t.stopped", "transfer checks", 1, "ERR_ASSERTION"],
  ["prior-asset", "a.step!='FINAL_SUBMIT' OR ", "", "unresolved evidence", 1, "ERR_ASSERTION"],
  ["prior-locked", "AND t.stopped=1 AND t.disputed=0", "AND t.stopped=1", "independent queue restrictions", 1, "ERR_ASSERTION"],
  ["prior-state", "t.state='NOT_SENT' AND EXISTS", "1 AND EXISTS", "unresolved evidence", 1, "ERR_ASSERTION"],
  ["queued-lock", "AND disputed=0 AND state='QUEUED'", "AND state='QUEUED'", "independent queue restrictions", 1, "ERR_ASSERTION"],
  ["intent-lock", "AND t.stopped=0 AND t.disputed=0", "AND t.stopped=0", "a dispute independently", 1, "ERR_ASSERTION"],
  ["history-lock", "AND asset IN (", "AND id='A' AND asset IN (", "contradictory old", 3, "INCOMPLETE_DISPUTE"],
  ["trim", "value.trim()===value &&", "", "one work cannot", 1, "ERR_ASSERTION"],
  ["work", "(o.work=? AND o.op!=?)", "(o.work=? AND o.op!=? AND 0)", "one work cannot", 1, "constraint failed"],
  ["dispute-count", "disputed=1,version=version+1", "disputed=0,version=version+1", "one work cannot", 1, "INCOMPLETE_RECEIPT"],
  ["duplicate", "throw Error('MISSING_OBSERVATION')\n      return false", "throw Error('MISSING_OBSERVATION')\n      return true", "late receipt", 1, "ERR_ASSERTION"],
  ["same-account", "WHERE platform=? AND subject=? AND disputed=0", "WHERE platform=? AND ? IS NOT NULL AND disputed=0", "one work cannot", 1, "ERR_ASSERTION"],
  ["positive", "allowed!==true || ", "!allowed || ", "dispatch needs", 1, "ERR_ASSERTION"],
  ["withdrawn", "if (known) return known.withdrawn ? 'WITHDRAWN' : 'replayed'", "if (known) return 'replayed'", "withdraw at before", 1, "ERR_ASSERTION"],
  ["withdraw-subject", "rows.find(row=>row[1]===subject)", "rows[0]", "withdraw at queued", 1, "MISSING_TARGET"],
  ["withdraw-match", "if (!selected) throw", "if (false) throw", "withdrawal requires", 1, "ERR_ASSERTION"],
  ["withdraw-scope", "const target = original(db,selected[0])\n    if (!target || target.cmd!==key || target.subject!==subject) throw Error('MISSING_TARGET')", "const target = db.prepare(\"SELECT * FROM targets WHERE subject=? ORDER BY id DESC LIMIT 1\").get(subject)", "queued cancellation", 1, "ERR_ASSERTION"],
  ["cancel-state", "THEN 'CANCELLED'", "THEN 'QUEUED'", "queued cancellation", 1, "ERR_ASSERTION"],
  ["cancel-transfer", "t.state='CANCELLED' AND NOT EXISTS", "0 AND NOT EXISTS", "queued cancellation", 1, "TRANSFER_BLOCKED"],
  ["handoff-release", "WHEN state IN ('QUEUED','HANDOFF_PENDING') AND handoff IS NULL", "WHEN state IN ('QUEUED','HANDOFF_PENDING','HANDOFF')", "withdrawal requires", 1, "UNVERIFIED_HANDOFF"],
  ["noncanonical", "/^[0-9a-f]{64}$/.test", "/^[0-9A-Fa-f]{64}$/.test", "strict identities", 1, "ERR_ASSERTION"],
  ["extra", " || row.length>6", "", "strict identities", 1, "ERR_ASSERTION"],
  ["empty", "!identifier(id) || !identifier(subject) || !['QUEUED'", "!identifier(id) || !['QUEUED'", "strict identities", 1, "ERR_ASSERTION"],
  ["duplicates", "for (const column of [0,1])", "for (const column of [0])", "strict identities", 1, "ERR_ASSERTION"],
  ["host-before", "if (!canStart(version,5) || !allowedTarget(db,host,id,'QUEUED')) return false", "if (!canStart(version,5)) return false", "SQLITE_FULL during stop", 1, "ERR_ASSERTION"],
  ["host-after", "allowed!==true || reason", "allowed!==true", "host revocation", 1, "ERR_ASSERTION"],
  ["host-scope", "FROM revoked WHERE cmd=? AND subject=?", "FROM revoked WHERE ? IS NOT NULL AND subject=?", "SQLITE_FULL during stop", 1, "REVOKED"],
  ["post-error", "if (db.isTransaction) db.exec('ROLLBACK')", "db.exec('ROLLBACK')", "automatic rollback", 1, "ERR_ASSERTION"],
  ["subject-bind", "if (command && command.digest!==digest)", "if (false)", "withdrawal requires", 1, "ERR_ASSERTION"],
  ["batch-revoked", "subjects.some(subject=>revoked", "subjects.every(subject=>revoked", "preceding a delayed", 1, "ERR_ASSERTION"],
  ["request-fence", "WHERE cmd=? AND approval=? AND digest=?", "WHERE ? IS NOT NULL AND approval=? AND digest=?", "approval binds", 1, "ERR_ASSERTION"],
  ["approval-fence", "WHERE cmd=? AND approval=? AND digest=?", "WHERE cmd=? AND ? IS NOT NULL AND digest=?", "approval binds", 1, "ERR_ASSERTION"],
  ["digest-fence", "WHERE cmd=? AND approval=? AND digest=?", "WHERE cmd=? AND approval=? AND ? IS NOT NULL", "approval binds", 1, "ERR_ASSERTION"],
  ["withdraw-proof", "&& !withHost(db,host=>approved(host,key,approval,digest))", "&& false", "approval binds", 1, "ERR_ASSERTION"],
  ["admission-order", "sqlTransaction(host,()=>transaction(db,()=>fn(host)))", "transaction(db,()=>fn(host))", "middle of the dispatch", 1, "ERR_ASSERTION"],
  ["manual-state", "mode==='HANDOFF'?'HANDOFF_PENDING':mode", "mode", "pending manual", 1, "INCOMPLETE_BATCH"],
  ["manual-owner", "AND EXISTS(SELECT 1 FROM guards WHERE owner=targets.id)", "", "manual disclosure", 1, "ERR_ASSERTION"],
  ["manual-revoked", "if (!canStart(version,3) || !allowedTarget(db,host,id,'HANDOFF')) return false", "if (!canStart(version,3)) return false", "manual disclosure", 1, "ERR_ASSERTION"],
  ["manual-version", "version=? AND state='HANDOFF_PENDING'", "? IS NOT NULL AND state='HANDOFF_PENDING'", "manual disclosure", 1, "INCOMPLETE_DECISION"],
  ["manual-disputed", "AND disputed=0 AND EXISTS(SELECT 1 FROM guards", "AND EXISTS(SELECT 1 FROM guards", "manual disclosure", 1, "INCOMPLETE_DECISION"],
  ["manual-auto", "state='HANDOFF_PENDING' AND handoff IS NULL", "state IN ('HANDOFF_PENDING','QUEUED') AND handoff IS NULL", "frozen mode", 1, "ERR_ASSERTION"],
  ["manual-repeat", "state='HANDOFF_PENDING' AND handoff IS NULL", "state IN ('HANDOFF_PENDING','HANDOFF')", "independent queue restrictions", 1, "ERR_ASSERTION"],
  ["crash-point", "    exitAt('intent')", "    exitAt('intent')\n    exitAt('dispatch')", "^restart after dispatch", 1, "ERR_ASSERTION"],
  ["op-at-receiver", "statement.run(id,op)", "statement.run(id,'op-WRONG')", "^restart after accepted", 1, "ERR_ASSERTION"],
  ["mode", "!t || t.mode!==mode) return 'TARGET_MISMATCH'", "!t) return 'TARGET_MISMATCH'", "frozen mode", 1, "ERR_ASSERTION"],
  ["projection-subject", "t.subject!==row[1] ||", "false ||", "withdrawal resolves", 1, "ERR_ASSERTION"],
  ["projection-row", "rows.find(r=>r[0]===id)", "rows.find(r=>r[0]===id) ?? [id,t.subject,\"QUEUED\",t.asset,t.prior]", "unrelated live command", 1, "ERR_ASSERTION"],
  ["asset", "t.asset!==row[3] || ", "", "binding covers", 1, "ERR_ASSERTION"],
  ["prior", " || t.prior!==row[4]", "", "binding covers", 1, "ERR_ASSERTION"],
  ["platform", "t.platform!=='sample' || t.subject!==row[1]", "t.subject!==row[1]", "binding covers", 1, "ERR_ASSERTION"],
  ["payload-digest", " || sha256(t.payload)!==t.digest", "", "binding covers", 1, "ERR_ASSERTION"],
  ["observation-binding", "original(db,id)?.mode!=='QUEUED' || ", "", "a late observation", 1, "ERR_ASSERTION"],
  ["claim-lifetime", "CREATE TEMP TABLE live", "CREATE TABLE IF NOT EXISTS live", "only the live claimant", 1, "ERR_ASSERTION"],
  ["unsent-proof", "THEN 'NOT_SENT' ELSE 'UNKNOWN' END", "THEN 'NOT_SENT' ELSE 'NOT_SENT' END", "only the live claimant", 1, "ERR_ASSERTION"],
  ["claim-version", "SELECT op FROM live WHERE id=? AND version=?", "SELECT op FROM live WHERE id=? AND ? IS NOT NULL", "every action checks", 1, "ERR_ASSERTION"],
  ["claim-operation", "AND a.op=? AND t.handoff", "AND ? IS NOT NULL AND t.handoff", "every action checks", 1, "ERR_ASSERTION"],
  ["typed-version", "Number.isSafeInteger(v)", "Number.isSafeInteger(Number(v))", "every action checks", 1, "ERR_ASSERTION"],
  ["scope-directory", " || dir!==dirname(db.location())", "", "every action checks", 1, "ERR_ASSERTION"],
  ["extra-step", "AND NOT EXISTS(SELECT 1 FROM actions other WHERE other.id=t.id AND other.op!=a.op)", "", "unresolved evidence", 1, "ERR_ASSERTION"],
  ["admit-upload", "AND NOT EXISTS(SELECT 1 FROM actions WHERE id=targets.id AND step!='FINAL_SUBMIT')", "", "two assets", 1, "ERR_ASSERTION"],
  ["expiry", "clock.tick<binding.expires", "clock.tick<=binding.expires", "approval window", 1, "ERR_ASSERTION"],
  ["future", "binding.starts<=clock.tick && ", "", "approval window", 1, "ERR_ASSERTION"],
  ["clock-regression", " WHERE tick>=high", "", "approval window", 1, "ERR_ASSERTION"],
  ["write-fault", "suspended.has(dirname(db.location())) ? undefined : terms.get(db)", "terms.get(db)", "clearing a storage fault", 1, "ERR_ASSERTION"],
  ["stop-version", "WHERE id=? AND version=? AND stopped=0 RETURNING state`).get(currentTerm(db)?1:0,id,version)", "WHERE id=? AND ? IS NOT NULL AND stopped=0 RETURNING state`).get(currentTerm(db)?1:0,id,version)", "direct cancellation with a stale screen LGE", 1, "INCOMPLETE_STOP"],
  ["stop-once", "WHERE id=? AND version=? AND stopped=0 RETURNING state`).get(currentTerm(db)?1:0,id,version)", "WHERE id=? AND version=? RETURNING state`).get(currentTerm(db)?1:0,id,version)", "independent queue restrictions", 1, "ERR_ASSERTION"],
  ["delivery-time", "return !denial(host,t.cmd,t.approval,t.digest,[t.subject])", "return true", "delivery boundary", 2, "ERR_ASSERTION"],
  ["delivery-dispute", " || t.stopped || t.disputed) return false", " || t.stopped) return false", "delivery boundary", 2, "ERR_ASSERTION"],
  ["delivery-guard", "if (!db.prepare('SELECT 1 FROM guards WHERE owner=?').get(id)) return false", "", "delivery boundary", 2, "ERR_ASSERTION"],
  ["manual-action", "statement.run(id,op)", "statement.run(id,mode==='HANDOFF'?'other':op)", "delivery boundary HANDOFF", 1, "ERR_ASSERTION"],
  ["delivery-term", " || currentTerm(db)!==term", "", "interrupts both", 1, "ERR_ASSERTION"],
  ["lock-order", "if (!(db instanceof Ledger) || !db.acquire()) throw Error('CONTROLLER_BUSY')", "", "a competing process", 1, "ERR_ASSERTION"],
  ["lock-process", "lock.exec('BEGIN IMMEDIATE')", "lock.exec('BEGIN')", "a competing process", 1, "ERR_ASSERTION"],
  ["host-fault", "instance && !instance.pending.size", "instance", "host write failure", 1, "ERR_ASSERTION"],
  ["retry-scope", "instance.pending.delete(scope)\n  } finally", "instance.pending.clear()\n  } finally", "host write failure|stop and receipt failures", 2, "ERR_ASSERTION"],
  ["host-continuity", "if (!continuous) return 'HOST_UNAVAILABLE'", "", "cold host", 1, "ERR_ASSERTION"],
  ["unknown-stop", "!JSON.parse(record.payload)[1].some(row=>row[1]===subject)", "false", "host write failure", 1, "ERR_ASSERTION"],
  ["abandoned-marker", "    unresolved(db,id,grant.op)\n    return false", "    return false", "delivery boundary QUEUED", 1, "ERR_ASSERTION"],
  ["late-evidence", "WHERE id=? AND state='IN_FLIGHT' AND EXISTS(", "WHERE id=? AND EXISTS(", "abandoned delivery", 1, "ERR_ASSERTION"],
  ["first-error", "throw new AggregateError([error,secondary],'Delivery and recording failed',{cause:error})", "throw secondary", "abandoned delivery", 1, "ERR_ASSERTION"],
  ["nonowner", "return transaction(db, () => stopCurrent(db,id,version))", "return db.prepare('UPDATE targets SET stopped=1 WHERE id=?').run(id)", "every mutation requires", 1, "ERR_ASSERTION"],
  ["startup-copy", "payload===liveEpoch(dir)", "true", "live host auto after", 1, "ERR_ASSERTION"],
  ["stale-reply", "pending && pending.seq===reply?.seq", "pending", "lost or mismatched", 1, "ERR_ASSERTION"],
  ["truthy-reply", "reply.allow===true", "!!reply.allow", "lost or mismatched", 1, "ERR_ASSERTION"],
  ["silent-host", "==='timed-out') return false", "==='timed-out') return true", "lost or mismatched", 1, "ERR_ASSERTION"],
  ["broken-link", "process.on('disconnect',()=>finish(-1))", "process.on('disconnect',()=>finish(1))", "lost or mismatched", 1, "ERR_ASSERTION"],
  ["pause-scope", "SET state='NOT_SENT',version=version+1", "SET state='NOT_SENT',stopped=1,version=version+1", "host pause does not", 1, "ERR_ASSERTION"],
  ["repeat-denied", "AND NOT EXISTS(SELECT 1 FROM actions JOIN dispatches USING(op) WHERE id=targets.id)", "", "an earlier grant", 1, "ERR_ASSERTION"],
  ["raw-observer", "if (!(db instanceof Ledger) || !db.acquire())", "if (db instanceof Ledger && !db.acquire())", "every mutation requires", 1, "ERR_ASSERTION"],
  ["recovery-entry", "if (!currentTerm(db)) throw Error('RECOVERY_REQUIRED')", "", "recovery fence takeover", 1, "ERR_ASSERTION"],
  ["failed-begin", "  terms.delete(db)\n  transaction(db,()=>{", "  transaction(db,()=>{\n    terms.delete(db)", "recovery fence busy", 1, "ERR_ASSERTION"],
  ["failed-sweep", "  terms.delete(db)\n  transaction(db,()=>{", "  transaction(db,()=>{", "recovery fence rollback", 1, "ERR_ASSERTION"],
  ["before-commit", "    db.exec('DELETE FROM live')", "    terms.set(db,Symbol())\n    db.exec('DELETE FROM live')", "recovery fence commit", 1, "ERR_ASSERTION"],
  ["stop-without-term", "currentTerm(db)?1:0,id,version", "1,id,version", "recovery fence full", 1, "ERR_ASSERTION"],
  ["clear-live", "db.exec('DELETE FROM live')", "void 0", "recovery fence rollback", 1, "ERR_ASSERTION"],
  ["denial-as-stop", "if (reason==='TARGET_MISMATCH') return false", "if (reason==='TARGET_MISMATCH') return false\n        stopCurrent(db,id,version)", "denial never", 1, "ERR_ASSERTION"],
  ["automatic-budget", "!canStart(version,5)", "!canStart(version,4)", "version capacity", 1, "ERR_ASSERTION"],
  ["manual-budget", "!canStart(version,3)", "!canStart(version,2)", "version capacity", 1, "ERR_ASSERTION"],
  ["version-cap", "CHECK(version BETWEEN 0 AND 9007199254740991)", "", "version capacity", 1, "ERR_ASSERTION"],
  ["early-lock", "if (!currentTerm(db)) throw Error('RECOVERY_REQUIRED')", "db.acquire()\n  if (!currentTerm(db)) throw Error('RECOVERY_REQUIRED')", "unready calls", 1, "ERR_ASSERTION"],
  ["incomplete-claims", "db.prepare('SELECT 1 FROM live LIMIT 1').get() ||", "", "incomplete recovery", 1, "ERR_ASSERTION"],
  ["incomplete-targets", "db.prepare(\"SELECT 1 FROM targets WHERE state='IN_FLIGHT' LIMIT 1\").get()", "false", "incomplete recovery", 1, "ERR_ASSERTION"],
  ["receipt-staging", "if (isMainThread) stageReceipt(dirname(db.location()),receipt)", "if (isMainThread) void 0", "late receipt survives failed recording before QUEUED", 1, "RECEIPT_NOT_STAGED"],
  ["receipt-recovery", "  drainReceipts(db)\n  suspended.delete", "  suspended.delete", "receipt replay after process exit at staged", 1, "ERR_ASSERTION"],
  ["receipt-scope", "pending.some(row=>subjects.includes(row.subject))", "false", "pending evidence vetoes", 2, "ERR_ASSERTION"],
  ["receipt-wide", "pending.some(row=>subjects.includes(row.subject))", "pending.length", "pending evidence vetoes", 2, "ERR_ASSERTION"],
  ["receipt-key", "AND work=? AND digest=?`)\n      .run(id,op,platform,subject,work,receipt.digest)", "AND ? IS NOT NULL AND ? IS NOT NULL`)\n      .run(id,op,platform,subject,work,receipt.digest)", "acknowledge only", 1, "RECEIPT_NOT_ACKNOWLEDGED"],
  ["receipt-ack", "if (ack.changes!==1) throw Error('RECEIPT_NOT_ACKNOWLEDGED')", "", "acknowledge only", 1, "ERR_ASSERTION"],
  ["receipt-proof", "if (!recorded) throw Error('INCOMPLETE_RECEIPT')", "if (!recorded) return result", "no acknowledgement", 1, "ERR_ASSERTION"],
  ["receipt-owners", "if (recorded.disputed && db.prepare", "if (false && db.prepare", "late receipt survives failed recording before HANDOFF", 1, "ERR_ASSERTION"],
  ["receipt-pause", "pending?.add(key)", "void 0", "staging failure", 1, "ERR_ASSERTION"],
  ["receipt-unrelated", "pending?.delete(key)", "pending?.clear()", "staging failure|stop and receipt failures", 2, "ERR_ASSERTION"],
  ["receipt-mismatch", "if (matchReceipt(db,row.id,row)) consumeReceipt(db,row)", "if (matchReceipt(db,row.id,row)) consumeReceipt(db,row)\n    else withHost(db,h=>h.exec('DELETE FROM pending_receipts'))", "unmatched queued", 1, "ERR_ASSERTION"],
  ["custody-first", "  if (isMainThread) stageReceipt(dirname(db.location()),receipt)", "  if (!matchReceipt(db,id,receipt)) return false\n  if (isMainThread) stageReceipt(dirname(db.location()),receipt)", "ingress retains uncorrelated", 2, "ERR_ASSERTION"],
  ["custody-ready", " && instance.ready && offers.get(dir)", " && offers.get(dir)", "source custody across", 2, "ERR_ASSERTION"],
  ["custody-sync", "  for (const row of sourceRows(dir)) acceptRetained(dir,row)", "  void 0", "source custody across", 2, "SOURCE_NOT_DRAINED"],
  ["custody-before-ipc", "    if (!askHost('retain',receipt)) throw Error('SOURCE_UNAVAILABLE')", "    void 0", "producer replay after exit", 1, "ERR_ASSERTION"],
  ["custody-hold", "outstanding.some(row=>subjects.includes(row.subject))", "false", "producer replay after exit", 1, "ERR_ASSERTION"],
  ["custody-check", "  instance.ready = false", "  instance.ready = true", "unavailable producer", 1, "ERR_ASSERTION"],
  ["custody-replay", "throw Error('SOURCE_NOT_ACKNOWLEDGED')", "return", "source integrity and acknowledgement", 1, "ERR_ASSERTION"],
  ["custody-transport", "  withProducer(dir,p=>stored(p.prepare('SELECT * FROM outbox WHERE digest=?').get(key)))", "  void 0", "exact durable event", 1, "ERR_ASSERTION"],
  ["custody-proof", "const receipt = withHost(db,h=>staged(h,candidate))", "const receipt = candidate", "exact durable event", 1, "ERR_ASSERTION"],
  ["custody-digest", "(requireDigest || claimed!==undefined) && claimed!==digest", "false", "damaged inbox", 1, "ERR_ASSERTION"],
  ["custody-type", "receipt.status!=='PUBLISHED'", "false", "exact durable event", 1, "ERR_ASSERTION"],
  ["custody-scope", "const pending = inboxRows(host)", "const pending = host.prepare('SELECT * FROM pending_receipts').all()", "damaged inbox", 1, "ERR_ASSERTION"],
  ["custody-target", "(declared!==undefined && declared!==id)", "false", "exact durable event", 1, "ERR_ASSERTION"],
  ["verify-offer", "  sender.set(receipt.digest,receipt)", "  void 0", "sender holds failed", 2, "ERR_ASSERTION"],
  ["verify-pending", " && offers.get(dir)?.size===0", "", "sender holds failed", 2, "ERR_ASSERTION"],
  ["verify-offer-key", "sender.delete(receipt.digest)", "sender.clear()", "sender holds failed", 2, "ERR_ASSERTION"],
  ["verify-redelivery", "  for (const row of [...sender.values()]) retainSource(dir,row)", "  void 0", "sender holds failed", 2, "ERR_ASSERTION"],
  ["verify-sender", "  const sender = offers.get(dir)\n  if (!sender) throw Error('SOURCE_UNAVAILABLE')\n  for", "  const sender = offers.get(dir) ?? new Map()\n  for", "sender outlives", 1, "ERR_ASSERTION"],
  ["verify-root", "CREATE UNIQUE INDEX one_root", "CREATE INDEX one_root", "ownership history survives", 2, "ERR_ASSERTION"],
  ["verify-successor", "CREATE UNIQUE INDEX one_successor", "CREATE INDEX one_successor", "successor alone", 1, "ERR_ASSERTION"],
  ["verify-revocation", "      if (!revoked(host,key,subject)) throw Error('INCOMPLETE_REVOCATION')", "", "verified host stop", 2, "ERR_ASSERTION"],
  ["verify-withdrawal", "      verifyCommand(db,key,approval,digest,payload,1)", "", "verified host stop", 2, "ERR_ASSERTION"],
  ["verify-registration", "    verifyCommand(db,key,approval,digest,payload,0)", "", "verified whole registration", 2, "ERR_ASSERTION"],
  ["verify-batch", "    verifyBatch(db,key,rows)", "", "verified whole registration", 2, "ERR_ASSERTION"],
  ["verify-owner", "t.owner!==id || ", "", "verified whole registration", 2, "ERR_ASSERTION"],
  ["verify-claim", "throw Error('INCOMPLETE_CLAIM')", "return true", "verified claim and stop", 1, "ERR_ASSERTION"],
  ["verify-stop", "throw Error('INCOMPLETE_STOP')", "return true", "verified claim and stop", 1, "ERR_ASSERTION"],
  ["verify-subject", " AND p.subject=t.subject", "", "verified proof must", 1, "ERR_ASSERTION"],
  ["verify-platform", "AND p.platform=t.platform AND p.subject=t.subject", "AND p.subject=t.subject", "verified proof must", 1, "ERR_ASSERTION"],
  ["fact-stop", "    if (stop) return false", "", "stale queue cannot", 2, "ERR_ASSERTION"],
  ["fact-head", "    if (db.prepare('SELECT 1 FROM targets WHERE prior=?').get(t.id)) return false", "", "successor alone", 1, "ERR_ASSERTION"],
  ["fact-grant", "} else if (handoff) return false", "}", "handoff fact survives", 1, "constraint failed"],
  ["fact-handoff-stop", "  if (handoff && (target.handoff!==handoff.value", "  if (false && (target.handoff!==handoff.value", "handoff fact survives", 1, "UNVERIFIED_HANDOFF"],
  ["fact-seen", "  return !seen", "  return true", "historical evidence vetoes", 2, "ERR_ASSERTION"],
  ["fact-transfer", "    if (stop?.version!==t.version || stop.value!==t.state) return false", "", "a projected cancellation", 1, "ERR_ASSERTION"],
  ["fact-start", "  if (!historyAllows(db,t,'START')) return 'TARGET_MISMATCH'", "", "stale queue cannot", 2, "ERR_ASSERTION"],
  ["fact-delivery", "        if (!historyAllows(db,t,'DELIVER')) return false", "", "historical evidence vetoes", 2, "ERR_ASSERTION"],
  ["fact-handoff-value", "handoff?.version!==t.version || handoff.value!==t.handoff", "false", "final delivery requires the same", 1, "ERR_ASSERTION"],
  ["fact-retained", "fact?.version!==version || fact.value!==value || ", "", "decision write must", 1, "ERR_ASSERTION"],
  ["fact-confirmed", "    if (!recorded || recorded.version>target.version || (recorded.value!==target.state && !resolved))", "    if (!recorded || recorded.version>target.version)", "stop replay distinguishes", 1, "ERR_ASSERTION"],
  ["fact-result", "throw Error('UNVERIFIED_STOP_RESULT')", "return target.state", "stop replay distinguishes", 1, "ERR_ASSERTION"],
  ["fact-first", "    verifyStopResult(db,original(db,id))", "", "first stop cannot", 1, "ERR_ASSERTION"],
  ["fact-rewrite", "    recordDecision(db,id,'STOP',version+1,updated.state)", "    recordDecision(db,id,'STOP',version+1,original(db,id).state)", "first stop cannot", 1, "ERR_ASSERTION"],
]

const source = readFileSync(new URL('./recovery.test.mjs',import.meta.url),'utf8').replaceAll('\r\n','\n')
const dir = mkdtempSync(join(tmpdir(),'publish-faults-'))
function run(name,body,pattern) {
  const file = join(dir,name+'.mjs')
  writeFileSync(file,body,{flag:'wx'})
  const child = spawnSync(process.execPath,
    ['--test','--test-reporter=tap','--test-name-pattern='+pattern,file],
    {encoding:'utf8',timeout:90000})
  if (child.error) throw child.error
  const output = child.stdout+child.stderr
  assert.equal(child.signal,null,name+' interrupted')
  assert.doesNotMatch(output,/SyntaxError|syntax error|ETIMEDOUT|EAGAIN|no such (table|column)|column index out of range/i)
  return {status:child.status,output}
}

try {
  const clean = run('control',source,'.')
  assert.equal(clean.status,0,clean.output)
  const passed = new Set(Array.from(clean.output.matchAll(/^ok \d+ - (.+)$/gm),m=>m[1]))
  assert.ok(passed.size>0,'No control tests ran')
  for (const [name,before,after,pattern,count,evidence] of faults) {
    assert.equal(source.split(before).length,2,name+' must match exactly once')
    const {status,output} = run(name,source.replace(before,()=>after),pattern)
    // Evidence must belong to the failed test itself, not the next TAP record.
    const failures = output.split(/(?=^(?:not )?ok \d+ - )/m)
      .filter(block=>block.startsWith('not ok '))
    assert.equal(status,1,name+' did not fail as intended\n'+output)
    assert.equal(failures.length,count,name+' unexpected failure count\n'+output)
    for (const block of failures) {
      const title = block.split('\n')[0].replace(/^not ok \d+ - /,'')
      assert.ok(passed.has(title) && new RegExp(pattern).test(title),name+' failed outside its control test')
      assert.ok(block.includes(evidence),name+' missing expected evidence\n'+block)
    }
    console.log('detected',name,count)
  }
  console.log(passed.size,'control tests passed,',faults.length,'faults detected')
} finally {
  rmSync(dir,{recursive:true,force:true})
}

// Run explicitly with Node.js 24. Only disposable copies of the design probe are edited.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Label, unique source span, replacement, targeted test pattern, expected failures, evidence.
const faults = [
  ["state", "AND state='QUEUED'", "", "^restart after", 5, "ERR_ASSERTION"],
  ["recovery", "  recover(db)\n    exitAt('boot')", "    exitAt('boot')", "^restart after", 3, "ERR_ASSERTION"],
  ["version", "AND version=? AND stopped=0 AND disputed", "AND ? IS NOT NULL AND stopped=0 AND disputed", "current version", 1, "ERR_ASSERTION"],
  ["stop", "AND stopped=0 AND disputed=0 AND state='QUEUED'", "AND disputed=0 AND state='QUEUED'", "current version", 1, "ERR_ASSERTION"],
  ["account", "AND t.subject=? AND t.platform=?", "AND ? IS NOT NULL AND t.platform=?", "late receipt", 1, "ERR_ASSERTION"],
  ["proof", "if (!matched) return false", "if (!matched) return true", "late receipt", 1, "ERR_ASSERTION"],
  ["part", "UNIQUE(id,step,slot,part)", "UNIQUE(id,step,slot,part,attempt)", "two assets", 1, "ERR_ASSERTION"],
  ["slot", "UNIQUE(id,step,slot,part)", "UNIQUE(id,step,part)", "two assets", 1, "constraint failed"],
  ["approval", "commands(id TEXT PRIMARY KEY, approval TEXT UNIQUE", "commands(id TEXT PRIMARY KEY, approval TEXT", "request identity", 1, "ERR_ASSERTION"],
  ["payload", "[approval,rows]", "[approval]", "request identity", 1, "ERR_ASSERTION"],
  ["rollback", "db.exec('ROLLBACK')", "db.exec('COMMIT')", "conflict on the last target", 1, "ERR_ASSERTION"],
  ["observer", "receipt.source!=='platform'", "false", "late receipt", 1, "ERR_ASSERTION"],
  ["dispatch-version", "AND t.version=? AND t.stopped=0 AND t.disputed=0", "AND ? IS NOT NULL AND t.stopped=0 AND t.disputed=0", "stop between", 1, "ERR_ASSERTION"],
  ["dispatch-guard", "JOIN guards g ON g.owner=t.id", "", "stop between", 1, "ERR_ASSERTION"],
  ["dispatch-once", "ON CONFLICT(op) DO NOTHING RETURNING op", "ON CONFLICT(op) DO UPDATE SET op=excluded.op RETURNING op", "dispatch wins", 1, "ERR_ASSERTION"],
  ["dispatch-revoked", "if (allowed!==true) {", "if (false) {", "stop between", 1, "ERR_ASSERTION"],
  ["post-stop", "afterIntent(db,id)", "// missed stop", "stop between", 1, "ERR_ASSERTION"],
  ["marker", "!matched.sent || ", "", "unresolved evidence", 1, "constraint failed"],
  ["stop-after", "WHEN state='IN_FLIGHT' AND NOT EXISTS", "WHEN state='IN_FLIGHT' OR NOT EXISTS", "dispatch wins", 1, "ERR_ASSERTION"],
  ["prior-version", "AND t.version=?\n          AND t.stopped", "AND ? IS NOT NULL\n          AND t.stopped", "transfer checks", 1, "ERR_ASSERTION"],
  ["prior-asset", "a.step!='FINAL_SUBMIT' OR ", "", "unresolved evidence", 1, "ERR_ASSERTION"],
  ["prior-locked", "AND t.stopped=1 AND t.disputed=0", "AND t.stopped=1", "contradictory old", 1, "ERR_ASSERTION"],
  ["prior-state", "t.state='NOT_SENT' AND EXISTS", "1 AND EXISTS", "unresolved evidence", 1, "ERR_ASSERTION"],
  ["queued-lock", "AND disputed=0 AND state='QUEUED'", "AND state='QUEUED'", "contradictory old", 1, "ERR_ASSERTION"],
  ["intent-lock", "AND t.stopped=0 AND t.disputed=0", "AND t.stopped=0", "contradictory old", 1, "ERR_ASSERTION"],
  ["history-lock", "AND asset IN (", "AND id='A' AND asset IN (", "contradictory old", 3, "ERR_ASSERTION"],
  ["trim", "value.trim()===value &&", "", "one work cannot", 1, "ERR_ASSERTION"],
  ["work", "(o.work=? AND o.op!=?)", "(o.work=? AND o.op!=? AND 0)", "one work cannot", 1, "constraint failed"],
  ["dispute-count", "disputed=1,version=version+1", "disputed=0,version=version+1", "one work cannot", 1, "ERR_ASSERTION"],
  ["duplicate", "if (!added.changes) return false", "if (!added.changes) return true", "late receipt", 1, "ERR_ASSERTION"],
  ["same-account", "WHERE platform=? AND subject=? AND disputed=0", "WHERE platform=? AND ? IS NOT NULL AND disputed=0", "one work cannot", 1, "ERR_ASSERTION"],
  ["positive", "if (allowed!==true) {", "if (!allowed) {", "dispatch needs", 1, "ERR_ASSERTION"],
  ["withdrawn", "if (known) return known.withdrawn ? 'WITHDRAWN' : 'replayed'", "if (known) return 'replayed'", "withdraw at before", 1, "ERR_ASSERTION"],
  ["withdraw-subject", "AND subject=?`).get(key,subject)", "AND ? IS NOT NULL`).get(key,subject)", "withdraw at queued", 1, "ERR_ASSERTION"],
  ["withdraw-match", "if (!rows.some(row=>row[1]===subject))", "if (false)", "withdrawal requires", 1, "ERR_ASSERTION"],
  ["withdraw-scope", "WHERE cmd=? AND platform='sample' AND subject=?", "WHERE ? IS NOT NULL AND platform='sample' AND subject=? ORDER BY id DESC LIMIT 1", "queued cancellation", 1, "ERR_ASSERTION"],
  ["cancel-state", "THEN 'CANCELLED'", "THEN 'QUEUED'", "queued cancellation", 1, "ERR_ASSERTION"],
  ["cancel-transfer", "t.state='CANCELLED' AND NOT EXISTS", "0 AND NOT EXISTS", "queued cancellation", 1, "TRANSFER_BLOCKED"],
  ["handoff-release", "WHEN state IN ('QUEUED','HANDOFF_PENDING') AND handoff IS NULL", "WHEN state IN ('QUEUED','HANDOFF_PENDING','HANDOFF')", "withdrawal requires", 1, "ERR_ASSERTION"],
  ["noncanonical", "/^[0-9a-f]{64}$/.test", "/^[0-9A-Fa-f]{64}$/.test", "strict identities", 1, "ERR_ASSERTION"],
  ["extra", " || row.length>6", "", "strict identities", 1, "ERR_ASSERTION"],
  ["empty", " || !identifier(subject)", "", "strict identities", 1, "ERR_ASSERTION"],
  ["duplicates", "for (const column of [0,1])", "for (const column of [0])", "strict identities", 1, "ERR_ASSERTION"],
  ["host-before", "if (!allowedTarget(db,host,id)) return false\n    const r", "const r", "SQLITE_FULL during stop", 1, "ERR_ASSERTION"],
  ["host-after", "if (!allowedTarget(db,host,id)) {", "if (false) {", "host revocation", 1, "ERR_ASSERTION"],
  ["host-scope", "FROM revoked WHERE cmd=? AND subject=?", "FROM revoked WHERE ? IS NOT NULL AND subject=?", "SQLITE_FULL during stop", 1, "REVOKED"],
  ["post-error", "if (db.isTransaction) db.exec('ROLLBACK')", "db.exec('ROLLBACK')", "automatic rollback", 1, "ERR_ASSERTION"],
  ["subject-bind", "if (command && command.digest!==digest)", "if (false)", "withdrawal requires", 1, "ERR_ASSERTION"],
  ["batch-revoked", "rows.some(row=>revoked", "rows.every(row=>revoked", "preceding a delayed", 1, "ERR_ASSERTION"],
  ["request-fence", "WHERE cmd=? AND approval=? AND digest=?", "WHERE ? IS NOT NULL AND approval=? AND digest=?", "approval binds", 1, "ERR_ASSERTION"],
  ["approval-fence", "WHERE cmd=? AND approval=? AND digest=?", "WHERE cmd=? AND ? IS NOT NULL AND digest=?", "approval binds", 1, "ERR_ASSERTION"],
  ["digest-fence", "WHERE cmd=? AND approval=? AND digest=?", "WHERE cmd=? AND approval=? AND ? IS NOT NULL", "approval binds", 1, "ERR_ASSERTION"],
  ["withdraw-proof", "&& !withHost(db,host=>approved(host,key,approval,digest))", "&& false", "approval binds", 1, "ERR_ASSERTION"],
  ["admission-order", "transaction(host,()=>transaction(db,()=>fn(host)))", "transaction(db,()=>fn(host))", "middle of the dispatch", 1, "ERR_ASSERTION"],
  ["manual-state", "mode==='HANDOFF'?'HANDOFF_PENDING':mode", "mode", "pending manual", 1, "ERR_ASSERTION"],
  ["manual-owner", "AND EXISTS(SELECT 1 FROM guards WHERE owner=targets.id)", "", "manual disclosure", 1, "ERR_ASSERTION"],
  ["manual-revoked", "if (!allowedTarget(db,host,id)) return false\n    return db.prepare", "return db.prepare", "manual disclosure", 1, "ERR_ASSERTION"],
  ["manual-version", "version=? AND state='HANDOFF_PENDING'", "? IS NOT NULL AND state='HANDOFF_PENDING'", "manual disclosure", 1, "ERR_ASSERTION"],
  ["manual-disputed", "AND disputed=0 AND EXISTS(SELECT 1 FROM guards", "AND EXISTS(SELECT 1 FROM guards", "manual disclosure", 1, "ERR_ASSERTION"],
  ["manual-auto", "state='HANDOFF_PENDING' AND handoff IS NULL", "state IN ('HANDOFF_PENDING','QUEUED') AND handoff IS NULL", "manual disclosure", 1, "ERR_ASSERTION"],
  ["manual-repeat", "state='HANDOFF_PENDING' AND handoff IS NULL", "state IN ('HANDOFF_PENDING','HANDOFF')", "manual disclosure", 1, "ERR_ASSERTION"],
  ["crash-point", "    exitAt('intent')", "    exitAt('intent')\n    exitAt('dispatch')", "^restart after dispatch", 1, "ERR_ASSERTION"],
  ["op-at-receiver", ".run(id,grant.op)", ".run(id,'op-WRONG')", "^restart after accepted", 1, "ERR_ASSERTION"],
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

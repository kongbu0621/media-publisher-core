import { spawnSync } from 'node:child_process'
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import assert from 'node:assert/strict'

// Independent compiled copies. Only a failing assertion kills a mutation.
const mutations = [
  ['engine', 'reply?.nonce === nonce', 'true', 'races', 'T38 T46'],
  ['engine', 'reply.allowed === true', '!!reply.allowed', 'races', 'T38 T46'],
  ['execution', 'now < c.approval.expiresAt', 'now <= c.approval.expiresAt', 'races', 'INTENT expired'],
  ['engine', 'record.command.payloadDigest === c.payloadDigest', 'true', 'engine', 'T05 T12'],
  ['engine', "unsent ? 'NOT_SENT' : 'UNKNOWN'", "'NOT_SENT'", 'races', 'PERMITTED expired'],
  ['engine', 'if (cleanup.length)', 'if (false)', 'races', 'cleanup exceptions'],
  ['execution', "createHash('sha256').update(data).digest('hex') === file.sha256", 'true', 'races', 'snapshot rejects'],
  ['execution', 'a.offset + a.length', 'a.offset + a.length - 1', 'engine', 'T15 T20'],
  ['execution', 'now < w.expiresAt', 'now <= w.expiresAt', 'races', 'snapshot rejects'],
  ['execution', "d.actions.QUERY === 'ALLOW'", 'true', 'races', 'T07 no query'],
  ['ledger', 't.version === expected', 'true', 'races', 'INTENT stop'],
  ['ledger', 'Number.MAX_SAFE_INTEGER - room', 'Number.MAX_SAFE_INTEGER', 'storage', 'T52 version'],
  ['ledger', "!t.disputed && t.state === 'PUBLISHED'", "t.state === 'PUBLISHED'", 'engine', 'T24 one work'],
  ['ledger', 't.stopped && key(t) === key(target)', 'key(t) === key(target)', 'storage', 'missing actions DIRECT'],
  ['ledger', "latest.visibility === o.target.input.fields.visibility", 'true', 'engine', 'T08 T14'],
  ['events', 'e.revision < old.revision', 'false', 'engine', 'T08 T14'],
  ['events', 'if (others.length ||', 'if (false ||', 'engine', 'T24 one work'],
  ['events', 'ids.add(r.id)', 'ids.add(o.state.targetId)', 'storage', 'missing actions DIRECT'],
  ['host', '!this.#blocked.size && this.#synced', 'this.#synced', 'continuity', 'both writes fail'],
  ['host', 'now >= saved.last && now >= this.#lastSample', 'true', 'races', 'clocks at start'],
  ['host', '!events.some(e => key(e) === key(t))', 'true', 'admission', 'no local IDs'],
  ['host', 'this.#current(nonce) === epoch', 'true', 'races', 'PERMITTED epoch'],
  ['simulation', 'this.#hit(d, e.eventId);', 'this.#hit(d, e.eventId); this.#hit(d, e.eventId);', 'engine', 'T15 T20'],
  ['simulation', 'd.operationId, d.targetId, key(d), d.action.step, event', 'randomUUID(), d.targetId, key(d), d.action.step, event', 'crash', 'SIGKILL at received'],
  ['events', 'e.revision < old.revision', "old.status !== 'UNKNOWN' && e.revision < old.revision", 'recheck', 'older negative'],
  ['events', 'history.some(item => item.workId || item.object)', 'false', 'recheck', 'intervening unknown'],
  ['events', "history.every(item => item.status !== 'UNKNOWN' || older(item, e))", 'true', 'recheck', 'provably newer'],
  ['events', "if (!old || old.status === 'UNKNOWN')", "if (!old)", 'recheck', 'inconclusive poll'],
  ['ledger', 'one(this.db, identity)?.id === storedId', 'true', 'recheck', 'mismatched ledger'],
  ['ledger', '&& live(db, holder)', '', 'recheck', 'actual holder token'],
  ['ledger', 'verifyObservation(db, op.latest);', '', 'recheck', 'wrong latest observation|inherited objects at claim'],
  ['ledger', 'while (child.target.input.previous)', 'while (false)', 'recheck', 'inherited objects at dispatch'],
  ['engine', 'committed?.(result);', '', 'recheck', 'lost host reply'],
  ['host', 'this.#blocked.delete(digest([c.payloadDigest, k, false]));', 'void 0;', 'continuity', 'failed pause retains'],
  ['host', "!one(this.#source.db, 'SELECT 1 FROM pauses')", 'true', 'storage', 'restart ack DIRECT'],
  ['host', 'const plain = digest([c.payloadDigest, k, false])', 'const plain = identity', 'recheck', 'settles the same failed'],
  ['host', 'verifyCommand(db, row.binding, c);', '', 'continuity', 'replaced grant'],
  ['ledger', 'verifyCommand(db, row.seal, c);', '', 'continuity', 'resealed'],
  ['ledger', 't.stop.state === t.state && t.state === stoppedState(t)', 'true', 'continuity', 'invent a result PUBLISHED'],
  ['ledger', "manual || op.permit, 'MISSING_PERMIT'", "true, 'MISSING_PERMIT'", 'continuity', 'proof cannot conceal'],
  ['ledger', 'fact.status === op.status', 'true', 'continuity', 'lost pre-permit owner'],
  ['ledger', 'digest(objects) === digest(t.objects)', 'true', 'continuity', 'altered object'],
  ['ledger', 't.disputed === !!dispute', 'true', 'continuity', 'clearing a dispute'],
  ['sqlite', 'stamp === tip.previous', 'true', 'continuity', 'older execution file'],
  ['sqlite', 'this.#align(db) === next', 'true', 'continuity', 'busy witness'],
  ['engine', 'replies <= 1', 'true', 'continuity', 'swallowed duplicate'],
  ['engine', 'access(this.#host, request, purpose);', 'this.#deciding = false; access(this.#host, request, purpose);', 'continuity', 'access reentry'],
  ['events', "if (old.status !== 'UNKNOWN')", "if (old.workId !== e.workId) return 'dispute'; if (old.status !== 'UNKNOWN')", 'continuity', 'compatible UNKNOWN'],
  ['events', '(old && !older(e, old))', 'false', 'ordering', 'negative first'],
  ['events', 'old && !older(e, old)', 'old', 'ordering', 'strictly newer negative'],
  ['host', 'present(destination, e)', 'true', 'ordering', 'recheck destination'],
  ['host', 'proof?.seal === revocationDigest(c, rows)', 'true', 'ordering', 'original target subject'],
  ['host', ' UNION SELECT request FROM revocation_seals WHERE pending=1', '', 'ordering', 'original target missing'],
  ['host', 'const revoked = checkedRevocations(this.#db, c)', 'const revoked = revocations(this.#db, c)', 'ordering', 'original target pending'],
  ['sqlite', 'changes(db) === before + direct', 'true', 'ordering', 'one acknowledgment|another subject cannot erase'],
  ['engine', 'if (original(this.#store.db, id).state.stopped)', 'if (false)', 'ordering', 'committed stop interrupts'],
  ['engine', 'if (original(this.#store.db, id).state.stopped)', 'if (true)', 'ordering', 'uncommitted stop'],
  ['engine', 'syncResult(this.#host.synchronize());', 'this.#host.synchronize();', 'ordering', 'asynchronous host synchronize'],
  ['engine', 'syncResult(result);', 'void result;', 'ordering', 'unfinished host'],
  ['host', 'syncResult(acknowledge());', 'acknowledge();', 'ordering', 'async acknowledgement.*sender'],
  ['execution', 'syncResult(adapter.checkIdentity(t))', 'adapter.checkIdentity(t)', 'ordering', 'thenable identity'],
  ['engine', 'if (life.operationId !== null)', 'if (pending || owner)', 'ordering', 'lookup records.*throw'],
  ['host', 'now >= saved.last', 'true', 'boundaries', 'sampled during refusal'],
  ['host', 'now >= this.#lastSample', 'true', 'boundaries', 'failed clock write'],
  ['host', "new AggregateError([...failures, error], 'DECISION_FAILED')", 'error', 'boundaries', 'both causes'],
  ['sqlite', 'changes(db) === before + direct', "reason === 'WRITE_NOT_CONFIRMED' || changes(db) === before + direct",
    'boundaries', 'remove sibling protection'],
  ['sqlite', 'changes(db) === before + direct', "reason === 'ACK_SCOPE' || changes(db) === before + direct",
    'boundaries', 'last continuity write|one role cannot erase'],
  ['sqlite', 'stamp === tip.previous', 'this.#slot !== 1 || stamp === tip.previous', 'boundaries', 'stale single'],
  ['sqlite', "if (fresh && initialize)", "if (false)", 'boundaries', 'cannot recreate missing receiver'],
  ...['receiver', 'source', 'host'].map(role => ['sqlite', 'if (changes(db) !== before)',
    "if (this.#slot !== '" + role + "' && changes(db) !== before)", 'boundaries', 'failed progress update retains']),
  ['engine', 'checkPending(db, subjects, pending);', 'void 0;', 'admission', 'registration receiver both'],
  ['host', 'pending: links', 'pending: []', 'admission', 'registration source both'],
  ['ledger', 'link.targetId, link.operationId)', "'unknown', link.operationId)", 'admission', 'registration host target'],
  ['ledger', 'link.targetId, link.operationId)', "link.targetId, 'unknown')", 'admission', 'registration host operation'],
  ['ledger', 'id(link.operationId);', 'void 0;', 'admission', 'malformed pending'],
  ['host', 'const read = this.#sender.progress;', 'const read = undefined;', 'admission', 'async progress'],
  ['host', '[stamp, this.#source.progress()]', '[stamp, null]', 'admission', 'warm recovery source'],
  ['host', '!syncResult(this.#sender.pending()).length && !pending(this.#source.db).length', 'true',
    'admission', 'no acknowledgment'],
  ['host', "check(this.#evidenceVersion() === snapshot, 'EVIDENCE_CHANGED');", 'void 0;', 'admission', 'changing queue'],
  ['host', 'this.#unchanged(snapshot);\n                    const now = this.#decisionTime(epoch, saved);',
    'const now = this.#decisionTime(epoch, saved);', 'admission', 'unstable snapshot'],
  ['host', 'this.#unchanged(snapshot);\n                    if (isFinalCheck(q.point))',
    'if (isFinalCheck(q.point))', 'admission', 'inside the decision fences DELIVER'],
  ['host', 'return this.#host.snapshot(() => {', 'return (read => read())(() => {', 'admission', 'unverified withdrawal'],
  ['engine', 'errors.push(...cleanup.map(f => f.error));', 'void 0;', 'admission', 'cleanup exceptions survive'],
  ['ledger', 'while (child.target.input.previous)', 'while (child.target.input.previous?.reuse.length)',
    'lineage', 'missing grandparent decisions at claim DIRECT'],
  ['ledger', 'child = parent;', 'break;', 'lineage', 'missing grandparent outcomes at claim MANUAL'],
  ['ledger', 'checkGuard(db, o);\n    verifyLineage(db, o);', 'checkGuard(db, o);', 'lineage', 'lose release evidence at INTENT'],
  ['ledger', 'owns(db, o);\n    requireThat(!t.stopped && c.id', 'checkGuard(db, o);\n    requireThat(!t.stopped && c.id',
    'lineage', 'lose release evidence at PERMITTED|lose release evidence at HANDOFF'],
  ['ledger', 'releaseAt(db, parent.state, prior.version)', 'parent.state', 'lineage', 'after newer corroboration receipt'],
  ['ledger', 'if (version === t.version)', 'if (version <= t.version)', 'lineage', 'after newer corroboration outcome'],
  ['ledger', 'WHERE id=? AND version=? AND seal=?', 'WHERE id=? AND version=? AND ? IS NOT NULL',
    'lineage', 'after newer corroboration seal'],
  ['ledger', 'fact.event === null ? null', 'fact.event === null ? op.latest', 'lineage', 'local non-delivery'],
  ['ledger', 'let child = tip;', 'if (tip.state.stopped || tip.state.version === 0) return; let child = tip;',
    'lineage', 'broken earlier release'],
  ['host', "requireThat(this.#localVersion() === before, 'EVIDENCE_CHANGED');", 'void 0;',
    'decision', 'receiver commit during the registration sample'],
  ['host', "requireThat(this.#localVersion() === local, 'EVIDENCE_CHANGED');", 'void 0;',
    'decision', 'terminal sample after ledger'],
  ['host', 'const now = this.#decisionTime(epoch, saved);', 'const now = initial;',
    'decision', 'authority after queue scan REGISTER'],
  ['host', 'const end = this.#decisionTime(epoch, saved);', 'const end = now;',
    'decision', 'final authority DISPLAY ledger'],
  ['host', 'this.#requireEpoch(randomUUID(), epoch);', 'void 0;',
    'decision', 'authority after queue scan CLAIM'],
  ['host', 'this.#requireEpoch(randomUUID(), epoch);\n        return this.#sample(saved);',
    'const early = this.#sample(saved); this.#requireEpoch(randomUUID(), epoch); return early;',
    'decision', 'supervisor latency'],
  ['host', 'this.#saveTime(initial);', 'void 0;', 'decision', 'late refusal persists'],
  ['host', 'checkWindow(c, [target], end,', 'checkWindow(c, [target], now,', 'decision', 'final authority LOOKUP ledger'],
  ['host', 'end < q.objectsExpireAt', 'end <= q.objectsExpireAt', 'decision', 'earliest remote deadline'],
  ['engine', 'Math.min(end, o.expiresAt)', 'o.expiresAt', 'decision', 'earliest remote deadline belongs to slot 1'],
  ['engine', 'if (!final)\n                    attest();', 'void 0;', 'decision', 'authority after queue scan HANDOFF'],
  ['engine', 'if (final)\n                    attest();', 'void 0;', 'decision', 'identity check can expose a late revocation'],
  ['engine', 'new Lifetime(o.state.stopped)', 'new Lifetime(false)',
    'stop-replay', 'repeated stop preserves a later lookup DIRECT'],
  ['engine', "!active.startedStopped || reason === 'withdraw'", '!active.startedStopped',
    'stop-replay', 'a new withdrawal still interrupts lookup'],
  ['engine', '!active.startedStopped', '!t.stopped',
    'stop-replay', 'retry still owes the original borrower'],
  ['engine', "this.#commitStop('cancel',", "this.#commitStop('withdraw',",
    'stop-replay', 'repeated stop preserves a later lookup MANUAL']
]
const dir = mkdtempSync(join(tmpdir(), 'p0b-mutants-'))
try {
  for (const path of ['test', 'examples', 'dist', 'package.json']) cpSync(path, join(dir, path), { recursive: true })
  symlinkSync(resolve('node_modules'), join(dir, 'node_modules'), 'junction')
  const run = (args) => spawnSync(process.execPath, ['--test', '--test-reporter=spec', ...args], {
    cwd: dir, encoding: 'utf8', timeout: 60000
  })
  const baseline = run([...new Set(mutations.map(m => 'test/' + m[3] + '.test.mjs'))])
  assert.equal(baseline.status, 0, baseline.stdout + baseline.stderr)
  for (const [module, from, to, file, pattern] of mutations) {
    const path = join(dir, 'dist', module + '.js')
    const source = readFileSync(path, 'utf8')
    assert.equal(source.split(from).length, 2, from)
    writeFileSync(path, source.replace(from, to))
    const r = run(['--test-name-pattern=' + pattern, 'test/' + file + '.test.mjs'])
    writeFileSync(path, source)
    assert.ifError(r.error)
    assert.ok(r.status === 1 && /AssertionError|ERR_ASSERTION/.test(r.stdout) &&
      !/SyntaxError|timed out|cancelled by parent/.test(r.stdout + r.stderr), from + '\n' + r.stdout + r.stderr)
    console.log('detected', module, from)
  }
  console.log(mutations.length, 'runtime mutations detected')
} finally { rmSync(dir, { recursive: true, force: true }) }

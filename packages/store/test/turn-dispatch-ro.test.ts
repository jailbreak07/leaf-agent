import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { it, type TestContext } from 'node:test';
import {
  createTurnDispatchBudgetCommands,
  createTurnDispatchReads,
  isTurnDispatchReadRepository,
  readPinnedNotesFromSource,
  resolveTurnDispatchReads,
  resolveTurnDispatchStore,
} from '../src/index.ts';

function fixture(t: TestContext) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE actors(id TEXT PRIMARY KEY, kind TEXT, status TEXT, model TEXT, work_dir TEXT,
      parent_id TEXT, issue_id TEXT, workspace_json TEXT);
    CREATE TABLE inbox(seq INTEGER PRIMARY KEY, target_actor_id TEXT, sender_id TEXT DEFAULT 'owner',
      kind TEXT DEFAULT 'message', payload TEXT DEFAULT '{}', read_urgency TEXT DEFAULT 'now',
      created_at INTEGER DEFAULT 1, deliver_at INTEGER DEFAULT 1, delivered_at INTEGER, drained_at INTEGER, ref_id TEXT);
    CREATE TABLE turn_attempts(actor_id TEXT, attempt_id TEXT, turn_id TEXT, lease_epoch INTEGER, status TEXT,
      attempt_num INTEGER, max_attempts INTEGER, recovery_source TEXT, failure_reason TEXT, remote_receipt_epoch INTEGER,
      host_scope_json TEXT, started_at INTEGER DEFAULT 2, settled_at INTEGER);
    CREATE TABLE turn_attempt_inbox(actor_id TEXT, attempt_id TEXT, inbox_seq INTEGER, attempt_num INTEGER, status TEXT);
    INSERT INTO actors VALUES
      ('owner-actor','root','idle',NULL,NULL,NULL,NULL,NULL),
      ('worker','worker','idle','cli','repo ','owner-actor','issue','{}'),
      ('old','worker','closed',NULL,NULL,NULL,NULL,NULL);
  `);
  return { db, ...createTurnDispatchReads(db) };
}

it('reads all actors for reset, idle workers for placement and credentials before stale node presence', t => {
  const { db, actors, nodes } = fixture(t);
  db.exec(`
    CREATE TABLE nodes(node_id TEXT);
    CREATE TABLE node_credentials(node_id TEXT, status TEXT);
    INSERT INTO nodes VALUES ('legacy'), ('retired');
    INSERT INTO node_credentials VALUES ('retired', 'revoked'), ('paired', 'active');
  `);
  assert.deepEqual(actors.listIds().sort(), ['old', 'owner-actor', 'worker']);
  assert.deepEqual(actors.listIdleWorkerIds(), ['worker']);
  assert.equal(actors.getRootId(), 'owner-actor');
  assert.equal(actors.getKind('owner-actor'), 'root');
  assert.equal(actors.getRouting('absent'), undefined);
  assert.deepEqual({ ...actors.getRouting('worker') }, { kind: 'worker', model: 'cli' });
  assert.deepEqual({ ...actors.getParent('worker') }, { parent_id: 'owner-actor', kind: 'worker' });
  assert.deepEqual({ ...actors.getWorkspace('worker', true) }, { work_dir: 'repo ', workspace_json: '{}' });
  assert.deepEqual(nodes.listRegisteredPresence().map(r => [r.node_id, r.revoked]).sort(),
    [['legacy', 0], ['paired', 0], ['retired', 1]]);
  assert.deepEqual(nodes.listRegisteredPresence('retired').map(r => r.revoked), [1]);
  assert.deepEqual(nodes.listRegisteredPresence('missing'), []);
});

it('rechecks both ownership epochs and preserves an empty latest claim across receipt recovery', t => {
  const { db, turnAttempts, worktreeLeases, boundaries, routing } = fixture(t);
  db.exec(`
    CREATE TABLE worktree_leases(lease_id TEXT, lease_epoch INTEGER, turn_id TEXT, node_id TEXT,
      worktree_path TEXT, status TEXT, expires_at INTEGER);
    CREATE TABLE boundary_batches(actor_id TEXT, idempotency_key TEXT, response_json TEXT);
    INSERT INTO boundary_batches VALUES ('worker','key',' {"ok":true} ');
    INSERT INTO worktree_leases VALUES ('lease',5,'turn','node','repo','waiting_node',77);
    INSERT INTO turn_attempts(actor_id,attempt_id,turn_id,lease_epoch,status,attempt_num,max_attempts)
      VALUES ('worker','first','turn',2,'running',1,3), ('peer','first','other',9,'running',4,9);
    INSERT INTO turn_attempt_inbox VALUES ('worker','first',4,2,'interrupted'), ('worker','first',1,1,'interrupted');
  `);
  assert.equal(worktreeLeases.getStatus('missing'), undefined);
  assert.equal(worktreeLeases.getStatus('lease')?.expires_at, 77);
  assert.equal(worktreeLeases.getLatestForPath('repo')?.lease_epoch, 5);
  assert.equal(turnAttempts.getLatestOwner('worker')?.lease_epoch, 2);
  assert.deepEqual(routing.getAdoptedSeqs('worker', 'turn'), [1, 4]);
  db.exec(`
    INSERT INTO worktree_leases VALUES ('new',6,'turn','node','repo','released',99);
    INSERT INTO turn_attempts(actor_id,attempt_id,turn_id,lease_epoch,status,attempt_num,max_attempts,
      remote_receipt_epoch,recovery_source,failure_reason,settled_at)
      VALUES ('worker','second','turn',3,'interrupted',3,5,2,'restart','lost',12);
  `);
  assert.equal(turnAttempts.getLatestOwner('worker')?.lease_epoch, 3);
  assert.equal(worktreeLeases.getLatestForPath('repo')?.lease_epoch, 6);
  assert.equal(worktreeLeases.findLiveForTurn('turn', 'node')?.lease_id, 'lease');
  assert.equal(worktreeLeases.findLiveForTurn('turn', 'other'), undefined);
  assert.equal(turnAttempts.getLatest('worker', 'running')?.lease_epoch, 2);
  assert.equal(turnAttempts.getLatest('worker', 'all')?.lease_epoch, 3);
  assert.equal(turnAttempts.getRunningByTurn('turn')?.started_at, 2);
  assert.deepEqual({ ...turnAttempts.getStatus('worker', 'turn') },
    { status: 'interrupted', recovery_source: 'restart', failure_reason: 'lost', settled_at: 12 });
  assert.equal(turnAttempts.getInterruption('worker', 'turn', 2), undefined);
  assert.equal(turnAttempts.getInterruption('worker', 'turn', 3)?.failure_reason, 'lost');
  assert.deepEqual({ ...turnAttempts.getLimitsByTurn('worker', 'turn') }, { attempt_num: 3, max_attempts: 5 });
  assert.deepEqual({ ...turnAttempts.getLimitsByInboxSeq('worker', 4) }, { attempt_num: 2, max_attempts: 3 });
  assert.deepEqual(turnAttempts.listRunningPeerScopes('worker').map(p => [p.actor_id, p.work_dir]), [['peer', null]]);
  assert.equal(boundaries.getResponse('worker', 'key'), ' {"ok":true} ');
  assert.equal(boundaries.getResponse('peer', 'key'), undefined);
  assert.equal(turnAttempts.hasReceiptEpoch('worker', 'turn', 3, 2), true);
  assert.equal(turnAttempts.hasReceiptEpoch('worker', 'turn', 2, 3), false);
  assert.deepEqual(routing.getAdoptedSeqs('worker', 'turn'), []);
  assert.deepEqual(routing.getAdoptedSeqs('worker', 'turn', 2), [1, 4]);
  assert.equal(routing.getAdoptedSeqs('worker', 'turn', 1), undefined);
  assert.equal(routing.getAdoptedSeqs('worker', 'unknown'), undefined);
});

it('canonicalizes a symlinked local worktree parent when reading the latest lease', t => {
  const { db, worktreeLeases } = fixture(t);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-store-lease-path-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const physicalParent = path.join(root, 'physical');
  const symlinkParent = path.join(root, 'alias');
  const worktree = path.join(physicalParent, 'child');
  fs.mkdirSync(worktree, { recursive: true });
  fs.symlinkSync(physicalParent, symlinkParent, 'junction');
  db.exec(`
    CREATE TABLE worktree_leases(lease_id TEXT, lease_epoch INTEGER, turn_id TEXT, node_id TEXT,
      worktree_path TEXT, status TEXT, expires_at INTEGER);
  `);
  db.prepare('INSERT INTO worktree_leases VALUES (?, ?, ?, ?, ?, ?, ?)').run(
    'lease', 7, 'turn', 'node', fs.realpathSync(worktree), 'active', 99,
  );
  assert.equal(worktreeLeases.getLatestForPath(path.join(symlinkParent, 'child'))?.lease_epoch, 7);
  fs.rmdirSync(worktree);
  assert.equal(worktreeLeases.getLatestForPath(path.join(symlinkParent, 'child'))?.turn_id, 'turn');
});

it('filters delivery, cancellation and trusted senders before ordering pending and claimed inputs', t => {
  const { db, inbox, routing } = fixture(t);
  db.exec(`
    INSERT INTO inbox(seq,target_actor_id,sender_id,kind,payload,read_urgency,deliver_at,drained_at) VALUES
      (1,'worker','owner','delegate','{}','now',1,2),
      (2,'worker','owner','delegate','{}','now',2,NULL),
      (3,'worker','owner','goal','{"_schedule":{"cancelled":1}}','now',1,NULL),
      (4,'worker','owner','message','{}','next',1,NULL),
      (5,'worker','owner','message','{}','soon',1,NULL),
      (6,'worker','im:sender','user_msg','{}','interrupt',1,NULL),
      (7,'worker','owner-actor','task','{}','interrupt',1,NULL),
      (8,'worker','im:','message','{}','interrupt',1,NULL),
      (9,'worker','unknown','goal','{}','interrupt',1,NULL),
      (10,'worker','old','delegate','{}','interrupt',1,NULL),
      (11,'worker','im:sender','goal','{"effort":"high"}','now',1,NULL),
      (12,'worker','owner','issue_say','{}','now',1,NULL);
    INSERT INTO turn_attempts(actor_id,attempt_id,turn_id,lease_epoch,status) VALUES ('worker','first','turn',1,'interrupted');
    INSERT INTO turn_attempt_inbox VALUES
      ('worker','first',2,1,'interrupted'), ('worker','first',3,1,'interrupted'),
      ('worker','first',6,1,'interrupted'), ('worker','first',7,1,'interrupted');
    UPDATE inbox SET ref_id='other' WHERE seq=2;
  `);
  assert.equal(inbox.findReadyHead('worker', 10), 5);
  assert.equal(inbox.isUndrained(1), false);
  assert.equal(inbox.isUndrained(6), true);
  assert.equal(inbox.getUndrainedInput('worker', 1), undefined);
  assert.equal(inbox.getUndrainedInput('other', 6), undefined);
  assert.equal(inbox.getUndrainedInput('worker', 6)?.sender_id, 'im:sender');
  assert.equal(inbox.findPriorInterrupted('worker', 7), 2);
  assert.equal(inbox.findPriorInterrupted('worker', 7, 'issue'), 3);
  assert.equal(routing.getLatestInterruptedHead('worker'), 6);
  assert.deepEqual(routing.listAuthoritativeDelegates('worker', 10, 0).map(r => r.senderId), ['im:sender', 'owner']);
  assert.deepEqual(routing.listRoutingInputs('worker', 0, 10, 0, 11).map(r => r.seq), [11, 7, 6, 12]);
  assert.deepEqual(routing.listRoutingInputs('worker', 7, 10, 0).map(r => r.seq), [7, 11, 12]);
  assert.deepEqual(routing.listClaimedInputs('worker', [11, 1, 2, 3, 6, 6, 7, 8, 9, 10]).map(r => r.seq), [6, 7, 11]);
  db.exec('UPDATE inbox SET delivered_at=3 WHERE seq=2');
  assert.equal(routing.getLatestInterruptedHead('worker'), 2);
  assert.equal(inbox.findReadyHead('worker', 10), 2);
  db.exec("UPDATE turn_attempts SET status='running'");
  assert.equal(routing.getLatestInterruptedHead('worker'), null);
});

it('supports legacy columns, a full page plus lookahead and a frozen queue upper bound', t => {
  const { db, routing, actors } = fixture(t);
  db.exec(`
    ALTER TABLE actors DROP COLUMN workspace_json;
    ALTER TABLE inbox DROP COLUMN delivered_at;
    ALTER TABLE inbox DROP COLUMN ref_id;
    DROP TABLE turn_attempt_inbox;
    WITH RECURSIVE ids(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM ids WHERE i<257)
      INSERT INTO actors(id,kind,status) SELECT 'actor-'||i,'worker','idle' FROM ids;
    INSERT INTO inbox(target_actor_id,payload) SELECT id,'{"effort":"high"}' FROM actors WHERE id LIKE 'actor-%';
  `);
  assert.deepEqual({ ...actors.getWorkspace('worker', false) }, { work_dir: 'repo ' });
  assert.throws(() => actors.getWorkspace('worker', true), /workspace_json/);
  assert.equal(routing.getLatestInterruptedHead('worker'), undefined);
  const first = routing.listRunnablePage(1, 0, 0, Number.MAX_SAFE_INTEGER, 257);
  assert.equal(first.length, 257);
  assert.equal(first[0]!.workspaceJson, null);
  assert.equal(first[0]!.firstRoutingSeq, 1);
  assert.equal(routing.listRoutingInputs(first[0]!.actorId, 1, 1, 0)[0]!.refId, null);
  db.exec("INSERT INTO inbox(target_actor_id) VALUES ('worker')");
  const next = routing.listRunnablePage(1, 0, first[255]!.oldestInboxSeq, first[0]!.maxInboxSeq, 257);
  assert.deepEqual(next.map(r => r.oldestInboxSeq), [257]);
  assert.equal(next[0]!.maxInboxSeq, 258);
  db.exec(`
    ALTER TABLE inbox ADD COLUMN ref_id TEXT;
    UPDATE inbox SET ref_id='upgraded' WHERE seq=1;
  `);
  assert.equal(routing.listRoutingInputs(first[0]!.actorId, 1, 1, 0)[0]!.refId, 'upgraded');
});

it('propagates prepare and busy errors and retries on the same read-only connection', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-read-'));
  const file = path.join(dir, 'state.db');
  const writer = new DatabaseSync(file);
  writer.exec('PRAGMA journal_mode=DELETE; CREATE TABLE inbox(seq INTEGER, drained_at INTEGER); INSERT INTO inbox VALUES(1,NULL)');
  const reader = new DatabaseSync(file, { readOnly: true });
  t.after(() => {
    reader.close();
    writer.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  reader.exec('PRAGMA busy_timeout=0');
  const reads = createTurnDispatchReads(reader);
  assert.throws(() => reads.turnAttempts.getLatestOwner('worker'), /turn_attempts/);
  writer.exec('CREATE TABLE turn_attempts(actor_id TEXT, turn_id TEXT, lease_epoch INTEGER, status TEXT)');
  assert.equal(reads.turnAttempts.getLatestOwner('worker'), undefined);
  assert.equal(reads.inbox.isUndrained(1), true);
  writer.exec('BEGIN EXCLUSIVE; UPDATE inbox SET drained_at=4');
  try {
    assert.throws(() => reads.inbox.isUndrained(1), /locked/);
    assert.throws(() => reads.turnAttempts.getLatestOwner('worker'), /locked/);
  } finally {
    writer.exec('COMMIT');
  }
  assert.equal(reads.inbox.isUndrained(1), false);
});

it('exposes narrow read-only context/state/budget views, separate budget commands, and outer-boundary store resolution without leaking .db', t => {
  const { db } = fixture(t);
  db.exec(`
    CREATE TABLE kernel_meta(key TEXT PRIMARY KEY, val TEXT);
    CREATE TABLE messages_meta(id TEXT PRIMARY KEY, actor_id TEXT, turn_id TEXT, role TEXT, kind TEXT,
      summary TEXT, trace_id TEXT, token_count INTEGER DEFAULT 0, cost_cents INTEGER DEFAULT 0,
      created_at INTEGER DEFAULT 1, meta TEXT DEFAULT '{}');
    CREATE TABLE api_spend(accounting_id TEXT PRIMARY KEY, actor_id TEXT, turn_id TEXT, model TEXT,
      cost_microcents INTEGER DEFAULT 0, created_at INTEGER DEFAULT 1);
    INSERT INTO kernel_meta VALUES ('db_epoch', 'epoch-test-1');
    INSERT INTO messages_meta(id, actor_id, role, kind, summary, created_at, meta)
      VALUES ('note-1', 'owner-actor', 'system', 'note', 'Keep pure', 10,
        '{"systemPin":true,"scope":"global","topic":"Rule","content":"Keep pure"}');
  `);

  const reads = createTurnDispatchReads(db);
  assert.equal(isTurnDispatchReadRepository(reads), true);
  assert.equal(isTurnDispatchReadRepository(db), false);
  assert.equal(resolveTurnDispatchReads(reads), reads);
  assert.equal(resolveTurnDispatchReads(db), reads);

  assert.equal(reads.state.getLiveDbEpoch(), 'epoch-test-1');
  const snapshot = reads.state.readVersionSnapshot();
  assert.ok(snapshot !== null);
  assert.equal(reads.context.getDbFilePath(), null);
  assert.equal(reads.context.getLatestCompactBoundaryId('worker'), 'genesis');
  assert.equal(reads.context.listPinnedNotes({ id: 'worker', kind: 'worker' }, Infinity).length, 1);
  assert.equal(readPinnedNotesFromSource(reads, { id: 'worker', kind: 'worker' }, Infinity).length, 1);
  assert.equal(readPinnedNotesFromSource(db, { id: 'worker', kind: 'worker' }, Infinity).length, 1);
  assert.equal(
    readPinnedNotesFromSource(
      { listPinnedNotes: () => [] },
      { id: 'worker', kind: 'worker' },
      Infinity,
    ).length,
    0,
  );
  assert.equal(reads.withPinnedSchema(() => reads.actors.getKind('worker')), 'worker');
  assert.equal(typeof reads.createEmbedResolver({ viewerActorId: 'worker' }).resolve, 'function');

  // Separate budget commands reserve and release without mixing writes into TurnDispatchReadRepository
  assert.equal('reserve' in reads.budget, false);
  assert.equal('release' in reads.budget, false);
  const budgetCmds = createTurnDispatchBudgetCommands(db);
  const res = budgetCmds.reserve({ dailyBudgetCents: 100 }, { reservationId: 'res-1', actorId: 'worker', now: 1_000, ttlMs: 60_000 });
  assert.equal(res.ok, true);
  assert.ok(reads.budget.getInFlightCents(1_000) > 0);
  budgetCmds.release('res-1');
  assert.equal(reads.budget.getInFlightCents(1_000), 0);

  // Outer-boundary store resolver strips .db and preserves class prototype methods + kernel hook bindings
  class FakeStore {
    readonly db = db;
    readonly tracesDir = '/tmp/traces';
    private dv = 7;
    getDataVersion() { return this.dv; }
    getLatestSyncSeq() { return 42; }
  }
  const resolved = resolveTurnDispatchStore(new FakeStore(), (handle) => ({
    customHook: () => handle === db,
  }));
  assert.ok(resolved);
  assert.equal('db' in resolved, false);
  assert.equal(resolved.reads, reads);
  assert.equal(resolved.budgetCommands, budgetCmds);
  assert.equal(resolved.tracesDir, '/tmp/traces');
  assert.equal(resolved.getDataVersion?.(), 7);
  assert.equal(resolved.getLatestSyncSeq?.(), 42);
  assert.equal(resolved.customHook?.(), true);
});

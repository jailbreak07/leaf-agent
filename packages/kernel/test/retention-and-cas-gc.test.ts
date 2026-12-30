import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { describe, it } from 'node:test';
import { readTraceBlob, resolveMetaSteps } from '../../store/src/index.ts';
import {
  getTraceBlobPath,
  GroupCommitQueue,
  KernelServer,
  measureStateDbUsage,
  openKernelDb,
  putTrace,
  RetentionGc,
  runCasGcAsync,
  SpendLedgerMap,
  SWEEP_EXPIRED_TRACE_INDEX_SQL,
  TurnScheduler,
  writeTraceBlobAtomic,
  type KernelDb,
} from '../src/index.ts';
import {
  evaluateFrictionDigest,
  extractStepFrictionRecord,
  isStepFrictionRecord,
} from '../src/protocol/handlers/friction-digest.ts';
import { evaluateConservationInvariants } from '../src/protocol/handlers/diagnostics-invariants.ts';
import { IdleProjectSweeper } from '../src/scheduler/idle-sweep.ts';
import {
  DEFAULT_IDLE_WORKER_TTL_MS,
  DEFAULT_TERMINAL_VIEW_SWEEP_MAX_BATCHES_PER_CYCLE,
  DEFAULT_UNBOUND_MULTITURN_WORKER_TTL_MS,
  DEFAULT_WORKTREELESS_IDLE_WORKER_TTL_MS,
  prepareRetentionGcStatements,
  resolveRetentionGcOptions,
  TERMINAL_ACTORS_WITH_ACTIVE_VIEWS_SQL,
} from '../src/store/retention-gc-config.ts';
import { makeTmpDir, openTempKernelDb, startTestKernel } from './helpers.ts';

function writeRawBlob(tracesDir: string, content: string, mtimeMs: number): { sha256: string; filePath: string } {
  const buf = Buffer.from(content, 'utf8');
  const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
  const shardDir = path.join(tracesDir, sha256.slice(0, 2));
  fs.mkdirSync(shardDir, { recursive: true });
  const filePath = path.join(shardDir, sha256);
  fs.writeFileSync(filePath, buf);
  fs.utimesSync(filePath, mtimeMs / 1000, mtimeMs / 1000);
  return { sha256, filePath };
}

function getActorStatus(db: KernelDb, id: string): string | undefined {
  return (db.raw.prepare(`SELECT status FROM actors WHERE id = ?`).get(id) as { status: string } | undefined)?.status;
}

function seedAssistantTurns(db: KernelDb, actorId: string, turns: number, ts: number): void {
  const insMsg = db.raw.prepare(`
    INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, created_at)
    VALUES (?, ?, ?, 'assistant', 'say', 'turn output', ?)
  `);
  for (let i = 1; i <= turns; i += 1) {
    insMsg.run(`${actorId}-m${i}`, actorId, `${actorId}-t${i}`, ts - (turns - i) * 1000);
  }
}

function makeSampleFrictionSteps(padBytes = 0): unknown[] {
  const pad = padBytes > 0 ? 'x'.repeat(padBytes) : '';
  return [
    {
      toolName: 'run_command',
      detail: 'ctx sql "SELECT id FROM actors JOIN issues ON issues.assignee_id = actors.id"',
      status: 'done',
      output: 'ok',
    },
    {
      toolName: 'run_command',
      detail: 'ctx sql "PRAGMA table_info(actors)"',
      status: 'error',
      output: 'Command exited with code 1\nctx error: no such column: bogus_col',
    },
    {
      toolName: 'run_command',
      detail: 'ctx issue list --bad-flag',
      status: 'error',
      output: 'Command exited with code 1\nctx error: Unknown flag --bad-flag for "ctx issue"',
    },
    {
      toolName: 'run_command',
      detail: 'ctx issue --help',
      status: 'error',
      output: 'Command exited with code 1\nhelp output',
    },
    {
      toolName: 'run_command',
      detail: 'node --test packages/kernel/test/foo.test.ts',
      status: 'error',
      output: 'Command exited with code 1\nctx error: should be excluded',
    },
    {
      toolName: 'edit_file',
      detail: `patch file ${pad}`,
      status: 'error',
      output: 'target block not found: mismatch',
    },
  ];
}

describe('state.db content quota', () => {
  it('scales the default watermark with the resolved limit and respects overrides', () => {
    assert.equal(resolveRetentionGcOptions({ env: {}, stateDbMaxBytes: 1000 }).stateDbTargetBytes, 850);
    assert.equal(resolveRetentionGcOptions({ env: { LEAF_STATE_DB_MAX_BYTES: '2000' } }).stateDbTargetBytes, 1700);
    assert.equal(resolveRetentionGcOptions({
      env: { LEAF_STATE_DB_MAX_BYTES: '2000', LEAF_STATE_DB_TARGET_BYTES: '123' },
    }).stateDbTargetBytes, 123);
    assert.equal(resolveRetentionGcOptions({ env: {}, stateDbMaxBytes: 0 }).stateDbTargetBytes, 0);
  });

  it('keeps the SQLite POSIX lock across quota checks, inbox.post and actor mutations', async (t) => {
    if (process.platform !== 'linux' || !fs.existsSync('/proc/self/fdinfo')) {
      t.skip('requires Linux /proc/self/fdinfo POSIX lock reporting');
      return;
    }
    const env = { LEAF_STATE_DB_MAX_BYTES: String(Number.MAX_SAFE_INTEGER) };
    const k = await startTestKernel({ serverOptions: { env } });
    t.after(k.cleanup);
    const { client, db } = k;
    const assertLocked = () => {
      for (const fd of fs.readdirSync('/proc/self/fd')) {
        try {
          if (fs.readlinkSync(`/proc/self/fd/${fd}`) !== db.dbPath) continue;
          const info = fs.readFileSync(`/proc/self/fdinfo/${fd}`, 'utf8');
          if (/lock:.*POSIX\s+ADVISORY\s+READ.*1073741826 1073742335/.test(info)) return;
        } catch { /* a transient descriptor may already be gone */ }
      }
      assert.fail('state.db lost the SQLite shared byte range lock');
    };
    const actor = { id: 'root', kind: 'root', name: 'Root', status: 'idle' };
    await client.request({ op: 'actor.upsert', actor });
    assertLocked();

    const stats = t.mock.method(fs, 'statSync');
    const opens = t.mock.method(fs, 'openSync');
    const files = new Set([db.dbPath, db.dbPath + '-wal', db.dbPath + '-shm']);
    await client.request({
      op: 'inbox.post',
      message: { targetActorId: 'root', senderId: 'user', kind: 'user_message', payload: { body: 'lock check' } },
    });
    assertLocked();
    assert.ok(!stats.mock.calls.some(call => files.has(String(call.arguments[0]))), 'use live pages for admission');
    await client.request({ op: 'actor.upsert', actor: { ...actor, statusLine: 'updated' } });
    assertLocked();
    await client.request({ op: 'actor.patch', actorId: 'root', patch: { statusLine: 'patched' } });
    assertLocked();
    assert.ok(measureStateDbUsage(db).physicalDbBytes > 0);
    assertLocked();
    const sync = db.raw.prepare('PRAGMA synchronous').get()?.synchronous;
    db.syncWal();
    assert.equal(db.raw.prepare('PRAGMA synchronous').get()?.synchronous, sync);
    assertLocked();
    assert.ok(!opens.mock.calls.some(call => files.has(String(call.arguments[0]))));

    // A second connection in this process would share SQLite's inode bookkeeping.
    // Exercise the actual OS lock with a separate process and no active RPC.
    execFileSync(process.execPath, ['-e', `
      const db = new (require('node:sqlite').DatabaseSync)(process.argv[1], {timeout: 0});
      try {
        require('node:assert/strict').throws(
          () => db.exec('PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE'),
          { errcode: 5 },
        );
      } finally { db.close(); }
    `, db.dbPath]);
  });

  it('admits posts and issues despite overwrite frames and reusable pages in a legacy WAL database', async (t) => {
    const env: NodeJS.ProcessEnv = {};
    const k = await startTestKernel({ serverOptions: { env } });
    t.after(k.cleanup);
    const { client, db } = k;
    await client.request({ op: 'actor.upsert', actor: { id: 'root', kind: 'root', name: 'Root', status: 'idle' } });
    db.raw.exec(`
      PRAGMA auto_vacuum = NONE;
      VACUUM;
      CREATE TABLE scratch (payload BLOB);
      INSERT INTO scratch VALUES (zeroblob(262144));
    `);
    db.checkpoint('TRUNCATE');
    const max = measureStateDbUsage(db).effectivePageBytes + 64 * 1024;
    env.LEAF_STATE_DB_MAX_BYTES = String(max);
    db.raw.exec('UPDATE scratch SET payload = randomblob(262144)');
    const usage = measureStateDbUsage(db);
    assert.equal(db.raw.prepare('PRAGMA auto_vacuum').get()?.auto_vacuum, 0);
    assert.ok(usage.physicalDbBytes < max && usage.effectivePageBytes < max && usage.bytes > max);
    const reclaim = t.mock.method(db, 'reclaimStateDbSpace');
    await client.request({
      op: 'inbox.post',
      message: { targetActorId: 'root', senderId: 'user', kind: 'user_message', payload: { body: 'handshake' } },
    });
    db.raw.exec('DROP TABLE scratch');
    const freed = measureStateDbUsage(db);
    env.LEAF_STATE_DB_MAX_BYTES = String(freed.effectivePageBytes + 64 * 1024);
    assert.ok(freed.physicalDbBytes > Number(env.LEAF_STATE_DB_MAX_BYTES));
    await client.request({ op: 'issue.create', issue: { title: 'Still writable' } });
    assert.equal(reclaim.mock.callCount(), 0);
    const gc = new RetentionGc(db, { env, stateDbTargetBytes: Number(env.LEAF_STATE_DB_MAX_BYTES) });
    const res = await gc.runCycle(async fn => db.inTransaction(() => fn({ onCommit: () => {} })));
    assert.ok(measureStateDbUsage(db).effectivePageBytes < Number(env.LEAF_STATE_DB_MAX_BYTES));
    assert.equal(res.stateDbPressure, true);
  });

  it('relieves expired ledgers before admission and protects durable history, active views and sync cursors', async (t) => {
    const env: NodeJS.ProcessEnv = { LEAF_GC_RELEASED_TURN_ATTEMPTS_RETENTION_MS: '60000' };
    const k = await startTestKernel({ serverOptions: { env } });
    t.after(k.cleanup);
    const { db, client } = k;
    db.raw.exec(`
      INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('root', 'root', 'Root', 'idle', 1);
      INSERT INTO sync_actions (ts, entity_type, entity_id, op) VALUES (1, 'actor', 'old', 'upsert');
      INSERT INTO boundary_batches VALUES ('old', 'root', '{}', 1), ('latest', 'root', '{}', 2);
      INSERT INTO view_entries (actor_id, entry_id, entry_kind, position, active, created_at, updated_at)
        VALUES ('root', 'old', 'message', 1, 0, 1, 1), ('root', 'live', 'message', 2, 1, 1, 1);
      INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at)
        VALUES ('saved', 'root', 'assistant', 'note', 'keep', 1);
    `);
    db.appendSyncAction('actor', 'root', 'upsert', {}, Date.now());
    const max = measureStateDbUsage(db).effectivePageBytes + 64 * 1024;
    env.LEAF_STATE_DB_MAX_BYTES = String(max);
    db.raw.prepare(`INSERT INTO turn_attempts
      (actor_id, attempt_id, turn_id, lease_epoch, status, started_at, settled_at, updated_at, failure_reason)
      VALUES ('root', 'expired', 'first', 1, 'released', 1, ?, 1, printf('%0262144d', 0)),
             ('root', 'done', 'second', 2, 'completed', 1, 1, 1, NULL)`).run(Date.now() - 120_000);
    assert.ok(measureStateDbUsage(db).effectivePageBytes > max);
    await client.request({ op: 'issue.create', issue: { title: 'After relief' } });
    assert.deepEqual(db.raw.prepare('SELECT attempt_id FROM turn_attempts').all().map(r => r.attempt_id), ['done']);
    assert.deepEqual(db.raw.prepare('SELECT idempotency_key FROM boundary_batches').all().map(r => r.idempotency_key), ['latest']);
    assert.deepEqual(db.raw.prepare('SELECT entry_id FROM view_entries').all().map(r => r.entry_id), ['live']);
    assert.equal(db.raw.prepare('SELECT summary FROM messages_meta').get()?.summary, 'keep');
    assert.equal(db.raw.prepare("SELECT val FROM kernel_meta WHERE key = 'min_retained_sync_seq'").get()?.val, '2');
    assert.equal(db.raw.prepare('SELECT MIN(seq) AS first FROM sync_actions').get()?.first, 2);
  });

  it('drains released leases in indexed batches and upgrades NONE during idle compaction', async (t) => {
    const { db, cleanup } = openTempKernelDb();
    t.after(cleanup);
    const day = 86_400_000;
    const now = 5 * day;
    const gc = new RetentionGc(db);
    assert.equal(gc.opts.releasedTurnAttemptsRetentionMs, day);
    assert.equal(db.raw.prepare('PRAGMA auto_vacuum').get()?.auto_vacuum, 2);
    db.raw.exec(`
      PRAGMA auto_vacuum = NONE;
      VACUUM;
      WITH RECURSIVE nums(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM nums WHERE n < 4300)
      INSERT INTO turn_attempts (actor_id, attempt_id, turn_id, lease_epoch, status, started_at, settled_at, updated_at, failure_reason)
        SELECT 'root', 'a'||n, 't'||n, n, 'released', 1, 2, 2, printf('%04096d', 0) FROM nums;
      INSERT INTO turn_attempt_inbox (actor_id, attempt_id, inbox_seq, attempt_num, status, updated_at)
        SELECT actor_id, attempt_id, 1, 1, status, updated_at FROM turn_attempts;
      INSERT INTO turn_attempts (actor_id, attempt_id, turn_id, lease_epoch, status, started_at, settled_at, updated_at, had_progress)
        VALUES ('root', 'done', 'done', 4301, 'completed', 1, 2, 2, 0),
               ('root', 'failed', 'failed', 4302, 'failed', 1, 2, 2, 0),
               ('root', 'progress', 'progress', 4303, 'released', 1, 2, 2, 1),
               ('root', 'recent', 'recent', 4304, 'released', 1, ${now - day}, ${now}, 0),
               ('root', 'epoch', 'epoch', 4305, 'released', 1, 2, 2, 0);
    `);
    db.checkpoint('TRUNCATE');
    const before = measureStateDbUsage(db);
    assert.equal(db.raw.prepare('PRAGMA auto_vacuum').get()?.auto_vacuum, 0);
    const { releasedAttempts, otherAttempts } = prepareRetentionGcStatements(db);
    for (const stmts of [releasedAttempts, otherAttempts]) {
      assert.ok(stmts);
      for (const stmt of [stmts.probe, stmts.prune]) {
        const plan = db.raw.prepare('EXPLAIN QUERY PLAN ' + stmt.sourceSQL).all().map(r => r.detail).join(' | ');
        assert.match(plan, /SEARCH ta USING INDEX idx_turn_attempts_settled_gc/);
        assert.doesNotMatch(plan, /\bSCAN\b/);
      }
    }
    let writes = 0;
    const cycle = () => gc.runCycle(async fn => {
      writes++;
      return db.inTransaction(() => fn({ onCommit: () => {} }));
    }, now);
    const res = await cycle();
    assert.equal(res.turnAttemptsPruned, 4300);
    assert.equal(db.raw.prepare('SELECT count(*) AS n FROM turn_attempt_inbox').get()?.n, 0);
    assert.deepEqual(db.raw.prepare('SELECT attempt_id FROM turn_attempts ORDER BY lease_epoch').all().map(r => r.attempt_id),
      ['done', 'failed', 'progress', 'recent', 'epoch']);
    assert.equal(db.raw.prepare('PRAGMA auto_vacuum').get()?.auto_vacuum, 2);
    assert.equal(db.raw.prepare('PRAGMA freelist_count').get()?.freelist_count, 0);
    assert.ok(measureStateDbUsage(db).bytes < before.physicalDbBytes - 16 * 1024 * 1024);
    const busyWrites = writes;
    writes = 0;
    assert.equal((await cycle()).turnAttemptsPruned, 0);
    assert.equal(busyWrites - writes, 3);
  });

  it('rejects content growth at one byte but permits shrinking, closing, settlement and reset', async (t) => {
    const k = await startTestKernel({
      serverOptions: { env: { LEAF_STATE_DB_MAX_BYTES: '1' } },
      seed(db) {
        db.raw.exec(`INSERT INTO issues (id, num, title, body, status, priority, created_at, updated_at)
          VALUES ('I1', 1, 'Existing issue', 'short', 'doing', 1, 1, 1)`);
      },
    });
    t.after(k.cleanup);
    const { client, db } = k;
    await client.request({ op: 'actor.upsert', actor: { id: 'root', kind: 'root', name: 'Root', status: 'idle' } });
    const quota = { code: 'STATE_DB_QUOTA_EXCEEDED', message: /state.db quota exceeded/ };
    const reclaim = t.mock.method(db, 'reclaimFreePages');
    await assert.rejects(client.request({
      op: 'inbox.post',
      message: { targetActorId: 'root', senderId: 'user', kind: 'user_message', payload: { body: 'full' } },
    }), quota);
    assert.equal(reclaim.mock.callCount(), 1);
    await assert.rejects(client.request({ op: 'note.create', note: { actorId: 'root', content: 'full' } }), quota);
    await assert.rejects(client.request({ op: 'issue.create', issue: { title: 'full' } }), quota);
    await assert.rejects(client.request({ op: 'issue.update', issue: { id: 'I1', body: '新增' } }), quota);
    assert.equal(db.raw.prepare('SELECT body FROM issues').get()?.body, 'short');
    assert.equal(db.raw.prepare('SELECT COUNT(*) AS n FROM inbox').get()?.n, 0);
    assert.equal(db.raw.prepare('SELECT COUNT(*) AS n FROM messages_meta').get()?.n, 0);
    await client.request({ op: 'issue.update', issue: { id: 'I1', body: 'x' } });
    await client.request({ op: 'issue.close', close: { issueId: 'I1', status: 'done' } });
    assert.equal(db.raw.prepare('SELECT status FROM issues').get()?.status, 'done');
    const turn = { actorId: 'root', turnId: 'settlement' };
    const { leaseEpoch } = await client.request<{ leaseEpoch: number }>({ op: 'turn.acquire', ...turn });
    await client.request({
      op: 'boundary.commit',
      boundary: { ...turn, leaseEpoch, actorStatus: 'idle', messages: [
        { id: 'reply', role: 'assistant', kind: 'assistant', summary: 'settled' },
      ] },
    });
    await client.request({ op: 'turn.release', ...turn, leaseEpoch });
    assert.equal(db.raw.prepare('SELECT summary FROM messages_meta WHERE id = ?').get('reply')?.summary, 'settled');
    await client.request({ op: 'history.reset', target: { workspace: k.dbPath, confirm: true } });
    assert.equal(db.raw.prepare('SELECT COUNT(*) AS n FROM issues').get()?.n, 0);
  });

  it('cleans up only unreferenced note blobs when a queued write fills the remaining quota', async (t) => {
    const env: NodeJS.ProcessEnv = {};
    const k = await startTestKernel({ serverOptions: { env } });
    t.after(k.cleanup);
    const { client, db, tracesDir } = k;
    await client.request({ op: 'actor.upsert', actor: { id: 'root', kind: 'root', name: 'Root', status: 'idle' } });
    const original = db.inTransaction.bind(db);
    for (const mode of ['new', 'deduplicated', 'referenced']) {
      const content = 'queued note ' + mode;
      const sha = crypto.createHash('sha256').update(content).digest('hex');
      const blobPath = getTraceBlobPath(tracesDir, sha);
      if (mode === 'deduplicated') putTrace(db, tracesDir, 'existing', content);
      db.checkpoint('TRUNCATE');
      env.LEAF_STATE_DB_MAX_BYTES = String(measureStateDbUsage(db).bytes + 64 * 1024);
      const beforeWrite = t.mock.method(db, 'inTransaction', (fn: () => unknown) => {
        assert.ok(fs.existsSync(blobPath), 'the note is prewritten before the queued transaction');
        if (mode === 'referenced') putTrace(db, tracesDir, 'concurrent', content);
        db.raw.prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, payload, deliver_at, created_at)
          VALUES ('root', 'user', 'user_message', ?, 1, 1)`).run(JSON.stringify({ body: 'x'.repeat(128 * 1024) }));
        return original(fn);
      }, { times: 1 });
      await assert.rejects(client.request({ op: 'note.create', note: { actorId: 'root', content } }),
        { code: 'STATE_DB_QUOTA_EXCEEDED' });
      assert.equal(beforeWrite.mock.callCount(), 1);
      assert.equal(fs.existsSync(blobPath), mode !== 'new');
      beforeWrite.mock.restore();
    }
    assert.equal(db.raw.prepare("SELECT COUNT(*) AS n FROM messages_meta WHERE kind = 'note'").get()?.n, 0);
  });

  it('remeasures freed pages and WAL after history.delete and resumes posting at the same limit', async (t) => {
    const env: NodeJS.ProcessEnv = {};
    const k = await startTestKernel({
      serverOptions: { env },
      seed(db) {
        db.raw.exec(`INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('root', 'root', 'Root', 'idle', 1)`);
        db.checkpoint('TRUNCATE');
        env.LEAF_STATE_DB_MAX_BYTES = String(measureStateDbUsage(db).bytes + 64 * 1024);
        db.raw.prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, payload, deliver_at, created_at)
          VALUES ('root', 'user', 'user_message', ?, 1, 1)`).run(JSON.stringify({ body: 'x'.repeat(256 * 1024) }));
      },
    });
    t.after(k.cleanup);
    const post = (body: string) => k.client.request({
      op: 'inbox.post',
      message: { targetActorId: 'root', senderId: 'user', kind: 'user_message', payload: { body } },
    });
    await assert.rejects(post('blocked'), { code: 'STATE_DB_QUOTA_EXCEEDED' });
    assert.equal(await k.client.request({
      op: 'history.delete', target: { kind: 'inbox', key: '1', workspace: k.dbPath, confirm: true },
    }), true);
    await assert.rejects(post('x'.repeat(96 * 1024)), { code: 'STATE_DB_QUOTA_EXCEEDED' });
    await post('resumed');
    assert.match(String(k.db.raw.prepare('SELECT payload FROM inbox').get()?.payload), /resumed/);
  });
});

describe('CAS GC: raw + .zst blobs, indexed sweep plan, and step-friction hydration', () => {
  it('reclaims stale NULL-expiry trace rows while preserving active views and pinned rows (async)', async () => {
    const { dir, db, cleanup } = openTempKernelDb('leaf-i5351-trace-index-async-');
    const tracesDir = path.join(dir, 'traces');
    const now = 1_800_000_000_000;
    const staleCreatedAt = now - 15 * 24 * 60 * 60 * 1000;
    try {
      const orphan = putTrace(db, tracesDir, 'i5351-orphan-null-expiry', 'orphan', {
        expiresAt: null, now: staleCreatedAt,
      });
      const active = putTrace(db, tracesDir, 'i5351-active-view-null-expiry', 'active', {
        expiresAt: null, now: staleCreatedAt,
      });
      const pinned = putTrace(db, tracesDir, 'i5351-pinned-null-expiry', 'pinned', {
        expiresAt: null, pinned: true, now: staleCreatedAt,
      });
      db.raw.prepare(
        `INSERT INTO view_entries
           (actor_id, entry_id, entry_kind, position, active, token_count, trace_id, created_at, updated_at)
         VALUES ('i5351-actor', 'i5351-entry', 'tool_result', 0, 1, 1, ?, ?, ?)`,
      ).run(active.id, staleCreatedAt, staleCreatedAt);

      const stats = await runCasGcAsync(db, tracesDir, { now });
      assert.equal(stats.sweptIndexRows, 1, 'only the stale unreferenced NULL-expiry row is swept');
      assert.equal(db.raw.prepare(`SELECT 1 FROM trace_index WHERE id = ?`).get(orphan.id), undefined);
      assert.ok(db.raw.prepare(`SELECT 1 FROM trace_index WHERE id = ?`).get(active.id));
      assert.ok(db.raw.prepare(`SELECT 1 FROM trace_index WHERE id = ?`).get(pinned.id));
      assert.equal(fs.existsSync(orphan.blobPath), false, 'orphan blob is reclaimed with its index row');
      assert.equal(fs.existsSync(active.blobPath), true, 'active view blob remains live');
      assert.equal(fs.existsSync(pinned.blobPath), true, 'pinned blob remains live');
    } finally {
      cleanup();
    }
  });

  it('protects active node uploads and compacts stale upload ledger rows (async)', async () => {
    const { dir, db, cleanup } = openTempKernelDb('leaf-i5351-node-ledger-async-');
    const tracesDir = path.join(dir, 'traces');
    const now = 1_800_000_000_000;
    const graceMs = 30 * 60_000;
    try {
      const active = writeRawBlob(tracesDir, 'i5351-active-async', now - 5 * 60_000);
      const stale = writeRawBlob(tracesDir, 'i5351-stale-async', now - graceMs - 1_000);
      const ledgerPath = path.join(tracesDir, '.node-uploads.jsonl');
      fs.writeFileSync(ledgerPath, [
        JSON.stringify(['node-i5351', active.sha256, 1]),
        JSON.stringify(['node-i5351', stale.sha256, 1]),
      ].join('\n') + '\n');

      const stats = await runCasGcAsync(db, tracesDir, { now, unreferencedBlobGraceMs: graceMs });
      assert.ok(stats.sweptBlobFiles >= 1, 'stale upload is swept');
      assert.equal(fs.existsSync(active.filePath), true, 'active-window upload survives GC');
      assert.equal(fs.existsSync(stale.filePath), false, 'expired upload is removed');
      const ledger = fs.readFileSync(ledgerPath, 'utf8');
      assert.match(ledger, new RegExp(active.sha256));
      assert.doesNotMatch(ledger, new RegExp(stale.sha256));
    } finally {
      cleanup();
    }
  });

  it('sweeps old unreferenced raw CAS blobs while preserving fresh, referenced, and non-CAS files (async)', async () => {
    const { dir, db, cleanup } = openTempKernelDb('leaf-cas-raw-');
    const tracesDir = path.join(dir, 'traces');

    try {
      const now = 1_750_000_000_000;
      const graceMs = 30 * 60_000;
      const oldTime = now - 60 * 60_000;
      const freshTime = now - 5 * 60_000;

      const oldRaw = writeRawBlob(tracesDir, 'old-remote-cas-payload', oldTime);
      const freshRaw = writeRawBlob(tracesDir, 'in-flight-remote-cas-payload', freshTime);

      const liveTrace = putTrace(db, tracesDir, 'live_tool', 'shared-live-payload', { retentionDays: 14, now });
      const liveRawPath = path.join(tracesDir, liveTrace.sha256.slice(0, 2), liveTrace.sha256);
      fs.writeFileSync(liveRawPath, Buffer.from('shared-live-payload'));
      fs.utimesSync(liveRawPath, oldTime / 1000, oldTime / 1000);
      fs.utimesSync(liveTrace.blobPath, oldTime / 1000, oldTime / 1000);

      const oldDotRawSha = crypto.createHash('sha256').update('old-dot-raw-payload').digest('hex');
      const oldDotRawPath = path.join(tracesDir, oldDotRawSha.slice(0, 2), `${oldDotRawSha}.raw`);
      fs.mkdirSync(path.dirname(oldDotRawPath), { recursive: true });
      fs.writeFileSync(oldDotRawPath, Buffer.from('old-dot-raw-payload'));
      fs.utimesSync(oldDotRawPath, oldTime / 1000, oldTime / 1000);

      const ledgerPath = path.join(tracesDir, '.node-uploads.jsonl');
      fs.writeFileSync(ledgerPath, '["node1","' + 'a'.repeat(64) + '",10]\n');
      const otherShardDir = path.join(tracesDir, 'aa');
      fs.mkdirSync(otherShardDir, { recursive: true });
      const nonShaFile = path.join(otherShardDir, 'not-a-sha256-file');
      fs.writeFileSync(nonShaFile, 'keep-me');
      fs.utimesSync(nonShaFile, oldTime / 1000, oldTime / 1000);
      const mismatchedFile = path.join(otherShardDir, 'b'.repeat(64));
      fs.writeFileSync(mismatchedFile, 'wrong-shard-keep-me');
      fs.utimesSync(mismatchedFile, oldTime / 1000, oldTime / 1000);
      const nonHexSubdir = path.join(tracesDir, 'traces');
      fs.mkdirSync(nonHexSubdir, { recursive: true });
      const refFile = path.join(nonHexSubdir, 'tool1.ref');
      fs.writeFileSync(refFile, 'c'.repeat(64));
      fs.utimesSync(refFile, oldTime / 1000, oldTime / 1000);

      const dryStats = await runCasGcAsync(db, tracesDir, { now, unreferencedBlobGraceMs: graceMs, dryRun: true });
      assert.equal(dryStats.sweptBlobFiles, 2, 'dryRun should count oldRaw and oldDotRaw');
      assert.equal(dryStats.keptBlobFiles, 3, 'dryRun should count freshRaw, liveRaw, liveZst');
      assert.equal(fs.existsSync(oldRaw.filePath), true);
      assert.equal(fs.existsSync(oldDotRawPath), true);

      const asyncStats = await runCasGcAsync(db, tracesDir, { now, unreferencedBlobGraceMs: graceMs });
      assert.equal(asyncStats.sweptBlobFiles, 2);
      assert.equal(asyncStats.keptBlobFiles, 3);
      assert.equal(fs.existsSync(oldRaw.filePath), false, 'async GC must sweep old raw CAS blob');
      assert.equal(fs.existsSync(oldDotRawPath), false, 'async GC must sweep old .raw CAS blob');
      assert.equal(fs.existsSync(freshRaw.filePath), true, 'async GC must keep fresh raw CAS blob');
      assert.equal(fs.existsSync(liveRawPath), true, 'async GC must keep raw CAS blob referenced in trace_index');
      assert.equal(fs.existsSync(liveTrace.blobPath), true, 'async GC must keep live .zst blob');
      assert.equal(fs.existsSync(ledgerPath), true, 'async GC must keep .node-uploads.jsonl');
      assert.equal(fs.existsSync(nonShaFile), true, 'async GC must ignore non-sha files in shard dirs');
      assert.equal(fs.existsSync(mismatchedFile), true, 'async GC must ignore sha in wrong shard dir');
      assert.equal(fs.existsSync(refFile), true, 'async GC must ignore non-hex subdirectories');
    } finally {
      cleanup();
    }
  });

  it('SWEEP_EXPIRED_TRACE_INDEX_SQL uses dual covering index seeks (zero view_entries scan) and sweeps safely', async () => {
    const { dir, db, cleanup } = openTempKernelDb('leaf-cas-gc-plan-');
    try {
      const now = 1_700_000_000_000;
      const insertTrace = db.raw.prepare(
        `INSERT INTO trace_index (id, sha256, bytes, compressed_bytes, codec, pinned, created_at, expires_at)
         VALUES (?, ?, 100, 50, 'zstd', ?, ?, ?)`,
      );
      const insertView = db.raw.prepare(
        `INSERT INTO view_entries (actor_id, entry_id, entry_kind, position, active, token_count, trace_id, created_at, updated_at)
         VALUES (?, ?, 'tool_result', ?, ?, 10, ?, ?, ?)`,
      );
      db.inTransaction(() => {
        for (let i = 0; i < 400; i += 1) {
          insertTrace.run(`tr_exp_${i}`, String(i).padStart(64, 'a'), 0, now - 10_000, now - 1_000);
          insertView.run('actor1', `ve_${i}`, i, i < 50 ? 1 : 0, i < 100 ? `tr_exp_${i}` : null, now - 5_000, now - 5_000);
        }
        insertTrace.run('ve_entry_ref', 'b'.repeat(64), 0, now - 10_000, now - 1_000);
        insertView.run('actor1', 've_entry_ref', 500, 1, null, now - 5_000, now - 5_000);
        insertTrace.run('tr_pinned', 'c'.repeat(64), 1, now - 10_000, now - 1_000);
        const cutoff = now - 14 * 86_400_000;
        insertTrace.run('tr_default_due', 'd'.repeat(64), 0, cutoff, null);
        insertTrace.run('tr_default_recent', 'e'.repeat(64), 0, cutoff + 1, null);
        insertTrace.run('tr_explicit_future', 'f'.repeat(64), 0, cutoff, now + 1);
      });
      const expiryPlan = () => db.raw.prepare(`EXPLAIN QUERY PLAN ${SWEEP_EXPIRED_TRACE_INDEX_SQL}`)
        .all(now, 500).map(r => r.detail).join('\n');
      assert.match(expiryPlan(), /SEARCH t USING INDEX idx_trace_index_expires/);
      db.raw.exec('ANALYZE');
      assert.match(expiryPlan(), /SEARCH t USING INDEX idx_trace_index_expires/);

      const plan = (
        db.raw.prepare(`EXPLAIN QUERY PLAN ${SWEEP_EXPIRED_TRACE_INDEX_SQL}`).all(now, 500) as Array<{ detail: string }>
      ).map((r) => r.detail);

      assert.ok(
        plan.some((d) => d.includes('idx_view_entries_active_trace')),
        `Expected idx_view_entries_active_trace covering index seek, got:\n${plan.join('\n')}`,
      );
      assert.ok(
        plan.some((d) => d.includes('idx_view_entries_active_entry')),
        `Expected idx_view_entries_active_entry covering index seek, got:\n${plan.join('\n')}`,
      );
      assert.equal(
        plan.some((d) => /SCAN\s+v\b/i.test(d)),
        false,
        `SWEEP_EXPIRED_TRACE_INDEX_SQL must NEVER full-scan view_entries:\n${plan.join('\n')}`,
      );

      const gcRes = await runCasGcAsync(db, path.join(dir, 'traces'), { now, indexBatchLimit: 100 });
      assert.equal(gcRes.sweptIndexRows, 351);
      assert.deepEqual(db.raw.prepare("SELECT id FROM trace_index WHERE id LIKE 'tr_default_%' OR id = 'tr_explicit_future' ORDER BY id")
        .all().map(r => r.id), ['tr_default_recent', 'tr_explicit_future']);
      const remainingActiveTrace = db.raw
        .prepare(`SELECT COUNT(*) AS cnt FROM trace_index WHERE id GLOB 'tr_exp_*'`)
        .get() as { cnt: number };
      assert.equal(Number(remainingActiveTrace.cnt), 50);
      assert.ok(db.raw.prepare(`SELECT 1 FROM trace_index WHERE id = 've_entry_ref'`).get());
      assert.ok(db.raw.prepare(`SELECT 1 FROM trace_index WHERE id = 'tr_pinned'`).get());
    } finally {
      cleanup();
    }
  });

  it('preserves exact parity between inline steps, inline stepFriction on boundary.commit & RetentionGc, and CAS hydration', async () => {
    const k = await startTestKernel({ prefix: 'leaf-cas-friction-', serverOptions: { groupCommitMs: 1 } });
    const now = Date.now();

    try {
      const steps = makeSampleFrictionSteps();
      const extracted = extractStepFrictionRecord(steps);
      assert.equal(isStepFrictionRecord(extracted), true);
      assert.equal(extracted.v, 1);
      assert.equal(extracted.sqlCalls, 2);
      assert.equal(extracted.sqlErrors, 1);
      assert.equal(extracted.schemaDiscovery, 1);
      assert.equal(extracted.burstCount, 1);
      assert.equal(extracted.maxBurstLen, 2);
      assert.deepEqual(extracted.tables, ['actors', 'issues', 'actors']);
      assert.deepEqual(extracted.ctxErrors, [
        ['ctx sql', 'no such column'],
        ['ctx issue', 'Unknown flag'],
      ]);
      assert.deepEqual(extracted.toolErrors, [['edit_file', 'edit_mismatch']]);
      assert.ok(JSON.stringify(extracted).length < 300, 'stepFriction record must stay compact (<300B)');

      await k.client.request({
        op: 'actor.upsert',
        actor: { id: 'root', kind: 'root', name: 'Root', status: 'idle' },
      });
      for (let i = 1; i <= 3; i += 1) {
        const turnId = `t-boundary-${i}`;
        const acqB = await k.client.request<{ ok: boolean; leaseEpoch?: number }>({ op: 'turn.acquire', actorId: 'root', turnId });
        await k.client.request({
          op: 'boundary.commit',
          boundary: {
            actorId: 'root',
            turnId,
            leaseEpoch: acqB.leaseEpoch,
            actorStatus: 'idle',
            messages: [
              {
                id: `msg-b-${i}`,
                role: 'assistant',
                kind: 'assistant',
                summary: 'boundary reply',
                meta: { engine: 'pool:agy', steps },
              },
            ],
          },
        });
        await k.client.request({ op: 'turn.release', actorId: 'root', turnId, leaseEpoch: acqB.leaseEpoch });
      }

      const row1 = k.db.raw
        .prepare(`SELECT meta FROM messages_meta WHERE id = 'msg-b-1'`)
        .get() as { meta: string };
      const parsed1 = JSON.parse(row1.meta) as Record<string, unknown>;
      assert.equal(parsed1.steps, undefined);
      assert.match(String(parsed1.stepsCasSha256 ?? ''), /^[a-f0-9]{64}$/);
      assert.equal(parsed1.stepsCount, steps.length);
      assert.deepEqual(parsed1.stepFriction, extracted);

      const digestNoTraces = evaluateFrictionDigest(k.db.raw, { actorId: 'root', actorKind: 'root' }, now + 1000);
      assert.equal(digestNoTraces.ctxSql.totalCalls, 6);
      assert.equal(digestNoTraces.ctxSql.errorCalls, 3);
      assert.equal(digestNoTraces.ctxSql.burstCount, 3);
      assert.equal(digestNoTraces.ctxSql.maxBurstLen, 2);
      assert.equal(digestNoTraces.ctxSql.schemaDiscoveryCount, 3);
      assert.equal(digestNoTraces.ctxErrorClusters.length, 2);
      assert.equal(digestNoTraces.toolErrorClusters.length, 1);
      assert.equal(digestNoTraces.toolErrorClusters[0]?.signature, 'edit_mismatch');
    } finally {
      await k.cleanup();
    }
  });

  it('hydrates legacy CAS-only rows (without stepFriction) via tracesDir, respects maxCasHydrationsPerCall, caches missing/corrupt blobs, and exposes diagnostics', async () => {
    const { dir, db, cleanup } = openTempKernelDb('leaf-cas-hydrate-');
    const tracesDir = path.join(dir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });
    const now = Date.now();

    try {
      db.raw
        .prepare(`INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('root', 'root', 'Root', 'idle', ?)`)
        .run(now - 10_000);

      const steps = makeSampleFrictionSteps();
      const blob = writeTraceBlobAtomic(tracesDir, JSON.stringify(steps), now);
      const insMsg = db.raw.prepare(
        `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, created_at, meta)
         VALUES (?, 'root', ?, 'assistant', 'assistant', 'cas-only', ?, ?)`,
      );
      for (let i = 1; i <= 5; i += 1) {
        insMsg.run(
          `msg-cas-${i}`,
          `t-cas-${i}`,
          now - 5000 + i,
          JSON.stringify({ stepsCasSha256: blob.sha256, stepsCount: steps.length }),
        );
      }
      const missingSha = 'a'.repeat(64);
      const corruptSha = 'b'.repeat(64);
      const corruptDir = path.join(tracesDir, 'bb');
      fs.mkdirSync(corruptDir, { recursive: true });
      fs.writeFileSync(path.join(corruptDir, `${corruptSha}.zst`), Buffer.from('not-valid-zstd'));
      insMsg.run('msg-cas-missing', 't-miss', now - 4000, JSON.stringify({ stepsCasSha256: missingSha, stepsCount: 1 }));
      insMsg.run('msg-cas-corrupt', 't-corr', now - 3900, JSON.stringify({ stepsCasSha256: corruptSha, stepsCount: 1 }));

      const noTraces = evaluateFrictionDigest(db.raw, { actorId: 'root', actorKind: 'root' }, now);
      assert.equal(noTraces.ctxSql.totalCalls, 0);

      const c1 = evaluateFrictionDigest(db.raw, { actorId: 'root', actorKind: 'root' }, now, {
        tracesDir,
        maxCasHydrationsPerCall: 2,
      });
      const c2 = evaluateFrictionDigest(db.raw, { actorId: 'root', actorKind: 'root' }, now, {
        tracesDir,
        maxCasHydrationsPerCall: 2,
      });
      const c3 = evaluateFrictionDigest(db.raw, { actorId: 'root', actorKind: 'root' }, now, {
        tracesDir,
        maxCasHydrationsPerCall: 2,
      });
      const c4 = evaluateFrictionDigest(db.raw, { actorId: 'root', actorKind: 'root' }, now, {
        tracesDir,
        maxCasHydrationsPerCall: 2,
      });
      assert.ok(c2.ctxSql.totalCalls >= c1.ctxSql.totalCalls);
      assert.ok(c3.ctxSql.totalCalls >= c2.ctxSql.totalCalls);
      assert.equal(c4.ctxSql.totalCalls, 10, 'all 5 CAS-only rows must converge after bounded hydration passes');
      assert.equal(c4.ctxErrorClusters.length, 2);
      assert.equal(c4.ctxErrorClusters[0]?.count, 5);

      fs.unlinkSync(blob.blobPath);
      const cachedHit = evaluateFrictionDigest(db.raw, { actorId: 'root', actorKind: 'root' }, now, {
        tracesDir,
        maxCasHydrationsPerCall: 0,
      });
      assert.equal(cachedHit.ctxSql.totalCalls, 10);

      const blob2 = writeTraceBlobAtomic(tracesDir, JSON.stringify(steps), now);
      assert.equal(blob2.sha256, blob.sha256);
      const k2 = await startTestKernel({ dir, serverOptions: { groupCommitMs: 1 } });
      try {
        const diag = await k2.client.request<{
          selfAudit: { frictionDigest: { ctxSql: { totalCalls: number }; ctxErrorClusters: unknown[] } };
        }>({
          op: 'system.diagnostics',
          actorId: 'root',
          probeGateway: false,
          probeExecd: false,
          refresh: true,
        });
        assert.equal(diag.selfAudit.frictionDigest.ctxSql.totalCalls, 10);
        assert.equal(diag.selfAudit.frictionDigest.ctxErrorClusters.length, 2);
      } finally {
        await k2.cleanup();
      }
    } finally {
      cleanup();
    }
  });

  it('achieves <15ms warm latency across 2,000 rows while preserving cached oversizedMeta (>100KB)', () => {
    const { db, cleanup } = openTempKernelDb('leaf-cas-warm-perf-');
    const now = Date.now();
    try {
      db.raw
        .prepare(`INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('root', 'root', 'Root', 'idle', ?)`)
        .run(now);
      const friction = extractStepFrictionRecord(makeSampleFrictionSteps());
      const bigPadding = 'z'.repeat(110 * 1024);
      db.inTransaction(() => {
        const ins = db.raw.prepare(
          `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, created_at, meta)
           VALUES (?, 'root', ?, 'assistant', 'assistant', 'reply', ?, ?)`,
        );
        for (let i = 0; i < 2000; i += 1) {
          const meta =
            i < 3
              ? JSON.stringify({ stepFriction: friction, bigPadding })
              : i % 10 === 0
                ? JSON.stringify({ stepFriction: friction, stepsCount: 6 })
                : JSON.stringify({ engine: 'pool:agy', inputTokens: 100, contextTokens: 100 });
          ins.run(`m-${i}`, `t-${i}`, now - 10_000 + i, meta);
        }
      });

      const cold = evaluateFrictionDigest(db.raw, { actorId: 'root', actorKind: 'root' }, now + 1000);
      assert.equal(cold.scannedRows, 2000);
      assert.equal(cold.contextBloat.oversizedMeta.length, 1);
      assert.equal(cold.contextBloat.oversizedMeta[0]?.rowCount, 3);

      const warmSamples: number[] = [];
      let warm = cold;
      for (let r = 0; r < 3; r += 1) {
        const t0 = performance.now();
        warm = evaluateFrictionDigest(db.raw, { actorId: 'root', actorKind: 'root' }, now + 1000);
        warmSamples.push(performance.now() - t0);
      }
      warmSamples.sort((a, b) => a - b);
      const warmMs = warmSamples[1]!;
      assert.ok(warmMs < 15, `expected warm evaluateFrictionDigest median < 15ms, got ${warmMs.toFixed(2)}ms`);
      assert.equal(warm.ctxSql.totalCalls, cold.ctxSql.totalCalls);
      assert.deepEqual(warm.contextBloat.oversizedMeta, cold.contextBloat.oversizedMeta);
    } finally {
      cleanup();
    }
  });
});

describe('RetentionGc: idle worker reclamation, safety guards, and zombie/epic-slice TTLs', () => {
  it('preserves multi-turn (3 turns) done/cancelled worker at idle=30m and reclaims to closed at idle>=2h', () => {
    const { db, cleanup } = openTempKernelDb('leaf-retention-multiturn-');
    try {
      const now = 2_000_000_000_000;
      const minMs = 60_000;
      const hourMs = 3_600_000;

      const insIssue = db.raw.prepare(`
        INSERT INTO issues (id, num, title, status, priority, created_at, updated_at)
        VALUES (?, ?, ?, ?, 1, ?, ?)
      `);
      const insActor = db.raw.prepare(`
        INSERT INTO actors (id, kind, name, parent_id, project_id, status, issue_id, updated_at)
        VALUES (?, 'worker', ?, 'agent1', 'agent1', 'idle', ?, ?)
      `);

      insIssue.run('I100', 100, 'Done issue (warm)', 'done', now - 5 * hourMs, now - 30 * minMs);
      insIssue.run('I101', 101, 'Done issue (expired)', 'done', now - 5 * hourMs, now - 3 * hourMs);
      insIssue.run('I102', 102, 'Cancelled issue (expired)', 'cancelled', now - 5 * hourMs, now - 3 * hourMs);

      insActor.run('w-done-warm', 'w-done-warm', 'I100', now - 30 * minMs);
      seedAssistantTurns(db, 'w-done-warm', 3, now - 30 * minMs);

      insActor.run('w-done-reap', 'w-done-reap', 'I101', now - (2 * hourMs + 5 * minMs));
      seedAssistantTurns(db, 'w-done-reap', 3, now - (2 * hourMs + 5 * minMs));

      insActor.run('w-cancelled-reap', 'w-cancelled-reap', 'I102', now - 3 * hourMs);
      seedAssistantTurns(db, 'w-cancelled-reap', 3, now - 3 * hourMs);

      const gc = new RetentionGc(db);
      const res = gc.reapIdleWorkersInTx(now);

      assert.deepEqual(res.closedWorkerIds.sort(), ['w-cancelled-reap', 'w-done-reap']);
      assert.equal(getActorStatus(db, 'w-done-warm'), 'idle', 'warm cache window (30m < 1h) must preserve worker');
      assert.equal(getActorStatus(db, 'w-done-reap'), 'closed', 'multi-turn done-issue worker >= 1h must close');
      assert.equal(getActorStatus(db, 'w-cancelled-reap'), 'closed', 'multi-turn cancelled-issue worker >= 1h must close');
    } finally {
      cleanup();
    }
  });

  it('enforces BOTH actors.updated_at AND issues.updated_at >= completedIssueWorkerTtlMs (1h) before closing', () => {
    const { db, cleanup } = openTempKernelDb('leaf-retention-b4-');
    try {
      const now = 2_000_000_000_000;
      const minMs = 60_000;
      const hourMs = 3_600_000;

      const insIssue = db.raw.prepare(`
        INSERT INTO issues (id, num, title, status, priority, created_at, updated_at)
        VALUES (?, ?, ?, ?, 1, ?, ?)
      `);
      const insActor = db.raw.prepare(`
        INSERT INTO actors (id, kind, name, parent_id, project_id, status, issue_id, updated_at)
        VALUES (?, 'worker', ?, 'agent1', 'agent1', 'idle', ?, ?)
      `);

      insIssue.run('I301', 301, 'Just closed 1m ago', 'done', now - 5 * hourMs, now - 1 * minMs);
      insActor.run('w-just-closed', 'w-just-closed', 'I301', now - 3 * hourMs);
      seedAssistantTurns(db, 'w-just-closed', 3, now - 3 * hourMs);

      insIssue.run('I302', 302, 'Closed 3h ago', 'done', now - 5 * hourMs, now - 3 * hourMs);
      insActor.run('w-both-old', 'w-both-old', 'I302', now - 3 * hourMs);
      seedAssistantTurns(db, 'w-both-old', 3, now - 3 * hourMs);

      insIssue.run('I303', 303, 'Closed 3h ago (recent worker)', 'done', now - 5 * hourMs, now - 3 * hourMs);
      insActor.run('w-recent-activity', 'w-recent-activity', 'I303', now - 10 * minMs);
      seedAssistantTurns(db, 'w-recent-activity', 3, now - 10 * minMs);

      insIssue.run('I304', 304, 'Primary closed 3h ago', 'done', now - 5 * hourMs, now - 3 * hourMs);
      db.raw
        .prepare(
          `INSERT INTO issues (id, num, title, status, priority, assignee_id, created_at, updated_at)
           VALUES ('I305', 305, 'Secondary closed 1m ago', 'done', 1, 'w-second-recent', ?, ?)`,
        )
        .run(now - 5 * hourMs, now - 1 * minMs);
      insActor.run('w-second-recent', 'w-second-recent', 'I304', now - 3 * hourMs);
      seedAssistantTurns(db, 'w-second-recent', 3, now - 3 * hourMs);

      const gc = new RetentionGc(db);
      const res = gc.reapIdleWorkersInTx(now);
      assert.deepEqual(res.closedWorkerIds, ['w-both-old']);

      assert.equal(getActorStatus(db, 'w-just-closed'), 'idle', 'a=-3h, ci=-1m must preserve 1h post-completion grace');
      assert.equal(getActorStatus(db, 'w-both-old'), 'closed', 'a=-3h, ci=-3h must close');
      assert.equal(getActorStatus(db, 'w-recent-activity'), 'idle', 'ci=-3h, a=-10m must preserve worker');
      assert.equal(getActorStatus(db, 'w-second-recent'), 'idle', 'recently closed secondary bound issue must preserve worker');
    } finally {
      cleanup();
    }
  });

  it('protects multi-turn workers with active actor_waits, undrained inbox, active child, active lease, or doing issue', () => {
    const { db, cleanup } = openTempKernelDb('leaf-retention-guards-');
    try {
      const now = 2_000_000_000_000;
      const hourMs = 3_600_000;
      const dayMs = 86_400_000;

      const insIssue = db.raw.prepare(`
        INSERT INTO issues (id, num, title, status, priority, created_at, updated_at)
        VALUES (?, ?, ?, ?, 1, ?, ?)
      `);
      const insActor = db.raw.prepare(`
        INSERT INTO actors (id, kind, name, parent_id, project_id, status, issue_id, updated_at)
        VALUES (?, 'worker', ?, ?, 'agent1', ?, ?, ?)
      `);

      insIssue.run('I200', 200, 'Done issue', 'done', now - 10 * hourMs, now - 4 * hourMs);
      insIssue.run('I201', 201, 'Doing issue', 'doing', now - 30 * dayMs, now - 30 * dayMs);
      insIssue.run('I202', 202, 'Review issue', 'doing', now - 30 * dayMs, now - 30 * dayMs);

      const stale4h = now - 4 * hourMs;
      const stale30d = now - 30 * dayMs;

      insActor.run('w-waiter', 'w-waiter', 'agent1', 'idle', 'I200', stale4h);
      seedAssistantTurns(db, 'w-waiter', 3, stale4h);
      db.raw
        .prepare(
          `INSERT INTO actor_waits (id, actor_id, wait_kind, until_at, status, created_at)
           VALUES ('wait-self', 'w-waiter', 'until', ?, 'waiting', ?)`,
        )
        .run(now + hourMs, stale4h);

      insActor.run('w-wait-target', 'w-wait-target', 'agent1', 'idle', 'I200', stale4h);
      seedAssistantTurns(db, 'w-wait-target', 3, stale4h);
      db.raw
        .prepare(
          `INSERT INTO actor_waits (id, actor_id, wait_kind, target_id, status, created_at)
           VALUES ('wait-target', 'agent1', 'agent', 'w-wait-target', 'waiting', ?)`,
        )
        .run(stale4h);

      insActor.run('w-inbox', 'w-inbox', 'agent1', 'idle', 'I200', stale4h);
      seedAssistantTurns(db, 'w-inbox', 3, stale4h);
      db.raw
        .prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, deliver_at, drained_at, created_at)
           VALUES ('w-inbox', 'agent1', 'message', '{"text":"follow up"}', ?, NULL, ?)`,
        )
        .run(stale4h, stale4h);

      insActor.run('w-parent', 'w-parent', 'agent1', 'idle', 'I200', stale4h);
      seedAssistantTurns(db, 'w-parent', 3, stale4h);
      insActor.run('w-child-alive', 'w-child-alive', 'w-parent', 'idle', 'I201', now - 10 * 60_000);

      insActor.run('w-lease', 'w-lease', 'agent1', 'idle', 'I200', stale4h);
      seedAssistantTurns(db, 'w-lease', 3, stale4h);
      db.raw
        .prepare(
          `INSERT INTO worktree_leases (lease_id, node_id, actor_id, worktree_path, status, acquired_at, heartbeat_at, expires_at)
           VALUES ('wl-1', 'n1', 'w-lease', '/tmp/wt-lease', 'active', ?, ?, ?)`,
        )
        .run(stale4h, now, now + hourMs);

      insActor.run('w-doing', 'w-doing', 'agent1', 'idle', 'I201', stale30d);
      seedAssistantTurns(db, 'w-doing', 3, stale30d);
      insActor.run('w-review', 'w-review', 'agent1', 'idle', 'I202', stale30d);
      seedAssistantTurns(db, 'w-review', 3, stale30d);
      db.raw
        .prepare(`UPDATE actors SET workspace_json = ? WHERE id IN ('w-doing', 'w-review')`)
        .run(JSON.stringify({ kind: 'worktree', id: 'wt-open', root: '/tmp/wt-open', repo: '/tmp/repo', branch: 'leaf/open', writeScope: ['packages/'] }));

      insActor.run('w-unbound-45m', 'w-unbound-45m', 'agent1', 'idle', null, now - 45 * 60_000);
      seedAssistantTurns(db, 'w-unbound-45m', 3, now - 45 * 60_000);
      insActor.run('w-unbound-13h', 'w-unbound-13h', 'agent1', 'idle', null, now - 13 * hourMs);
      seedAssistantTurns(db, 'w-unbound-13h', 3, now - 13 * hourMs);

      const gc = new RetentionGc(db);
      const res = gc.reapIdleWorkersInTx(now);

      assert.deepEqual(res.closedWorkerIds, ['w-unbound-13h']);

      for (const protectedId of [
        'w-waiter',
        'w-wait-target',
        'w-inbox',
        'w-parent',
        'w-child-alive',
        'w-lease',
        'w-doing',
        'w-review',
        'w-unbound-45m',
      ]) {
        assert.equal(getActorStatus(db, protectedId), 'idle', `${protectedId} must remain idle`);
      }
      assert.equal(getActorStatus(db, 'w-unbound-13h'), 'closed', 'unbound multi-turn worker past TTL must not leak permanently');
    } finally {
      cleanup();
    }
  });

  it('reaps immortal non-assignee epic-slice idle workers after 12h while preserving assignees, <12h workers, and all safety guards', async () => {
    const { db, cleanup } = openTempKernelDb('leaf-epic-worker-gc-');
    const queue = new GroupCommitQueue(db, { windowMs: 1, maxBatchSize: 64 });
    const now = 2_000_000_000_000;
    const hourMs = 3_600_000;
    const dayMs = 86_400_000;

    try {
      db.raw
        .prepare(`INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('agent1', 'worker', 'Agent1', 'idle', ?)`)
        .run(now - 60_000);
      db.raw
        .prepare(
          `INSERT INTO issues (id, num, title, status, priority, assignee_id, created_at, updated_at)
           VALUES ('I519', 519, 'Long-lived parent epic', 'doing', 1, 'agent1', ?, ?)`,
        )
        .run(now - 5 * dayMs, now - hourMs);
      db.raw
        .prepare(
          `INSERT INTO issues (id, num, title, status, priority, assignee_id, created_at, updated_at)
           VALUES ('I610', 610, 'Worker-owned open issue', 'doing', 1, 'w-direct-assignee', ?, ?)`,
        )
        .run(now - 5 * dayMs, now - 48 * hourMs);

      const insWorker = db.raw.prepare(
        `INSERT INTO actors (id, kind, name, parent_id, project_id, status, issue_id, updated_at)
         VALUES (?, 'worker', ?, 'agent1', 'agent1', ?, ?, ?)`,
      );
      const insView = db.raw.prepare(
        `INSERT INTO view_entries (actor_id, entry_id, entry_kind, position, active, token_count, trace_id, created_at, updated_at)
         VALUES (?, ?, 'assistant', 1, 1, 150000, NULL, ?, ?)`,
      );

      insWorker.run('w-epic-43h', 'w-epic-43h', 'idle', 'I519', now - 43 * hourMs);
      insView.run('w-epic-43h', 've-epic-43h', now - 43 * hourMs, now - 43 * hourMs);

      insWorker.run('w-epic-45m', 'w-epic-45m', 'idle', 'I519', now - 45 * 60_000);
      insWorker.run('w-direct-assignee', 'w-direct-assignee', 'idle', 'I610', now - 48 * hourMs);

      insWorker.run('w-epic-waited', 'w-epic-waited', 'idle', 'I519', now - 48 * hourMs);
      db.raw
        .prepare(
          `INSERT INTO actor_waits (id, actor_id, wait_kind, target_id, status, created_at)
           VALUES ('wt-epic-1', 'agent1', 'agent', 'w-epic-waited', 'waiting', ?)`,
        )
        .run(now - 48 * hourMs);

      insWorker.run('w-epic-inbox', 'w-epic-inbox', 'idle', 'I519', now - 48 * hourMs);
      db.raw
        .prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, deliver_at, drained_at, created_at)
           VALUES ('w-epic-inbox', 'agent1', 'message', '{"text":"keep going"}', ?, NULL, ?)`,
        )
        .run(now - 48 * hourMs, now - 48 * hourMs);

      insWorker.run('w-epic-lease', 'w-epic-lease', 'idle', 'I519', now - 48 * hourMs);
      db.raw
        .prepare(
          `INSERT INTO worktree_leases (lease_id, node_id, actor_id, worktree_path, status, acquired_at, heartbeat_at, expires_at)
           VALUES ('wl-epic-1', 'n1', 'w-epic-lease', '/tmp/wt-epic', 'active', ?, ?, ?)`,
        )
        .run(now - 48 * hourMs, now, now + hourMs);

      insWorker.run('w-epic-closed-10d', 'w-epic-closed-10d', 'closed', 'I519', now - 10 * dayMs);

      const gc = new RetentionGc(db);
      const cycleRes = await gc.runCycle((fn) => queue.enqueue((_db, tx) => fn(tx)), now);

      assert.deepEqual(cycleRes.closedWorkerIds, ['w-epic-43h']);
      assert.deepEqual(cycleRes.deletedWorkerIds, ['w-epic-closed-10d']);
      assert.equal(cycleRes.terminalActiveViewsDeactivated, 1, 'closing epic worker must deactivate its >100k view in same cycle');

      assert.equal(getActorStatus(db, 'w-epic-43h'), 'closed');
      assert.equal(getActorStatus(db, 'w-epic-closed-10d'), undefined);
      assert.equal(getActorStatus(db, 'w-epic-45m'), 'idle');
      assert.equal(getActorStatus(db, 'w-direct-assignee'), 'idle');
      assert.equal(getActorStatus(db, 'w-epic-waited'), 'idle');
      assert.equal(getActorStatus(db, 'w-epic-inbox'), 'idle');
      assert.equal(getActorStatus(db, 'w-epic-lease'), 'idle');

      const activeLargeViews = db.raw
        .prepare(`SELECT COUNT(*) AS cnt FROM view_entries WHERE actor_id = 'w-epic-43h' AND active = 1`)
        .get() as { cnt: number };
      assert.equal(activeLargeViews.cnt, 0);
    } finally {
      await queue.close();
      cleanup();
    }
  });

  it('reaps worktree-less zombie idle workers after 1h even on open/unassigned issues while protecting unmerged worktrees and <1h warm workers', () => {
    assert.equal(DEFAULT_WORKTREELESS_IDLE_WORKER_TTL_MS, 60 * 60 * 1000);
    const envOpts = resolveRetentionGcOptions({
      env: { LEAF_GC_WORKTREELESS_IDLE_WORKER_TTL_MS: '5400000' },
    });
    assert.equal(envOpts.worktreelessIdleWorkerTtlMs, 5_400_000);

    const { db, cleanup } = openTempKernelDb('leaf-gc-zombie-');
    const now = 2_000_000_000_000;
    const minMs = 60_000;
    const hourMs = 3_600_000;
    const dayMs = 86_400_000;

    try {
      const insIssue = db.raw.prepare(
        `INSERT INTO issues (id, num, title, status, priority, assignee_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, 1, ?, ?, ?)`,
      );
      const insActor = db.raw.prepare(
        `INSERT INTO actors (id, kind, name, parent_id, project_id, status, issue_id, workspace_json, updated_at)
         VALUES (?, 'worker', ?, 'agent1', 'agent1', 'idle', ?, ?, ?)`,
      );

      insIssue.run('I-UNASSIGNED', 4301, 'Unassigned doing epic', 'doing', null, now - 10 * dayMs, now - 5 * minMs);
      insIssue.run('I-EPIC', 4302, 'Assigned doing epic', 'doing', 'agent1', now - 10 * dayMs, now - 5 * minMs);
      insIssue.run('I-WORKER-OWNED', 4303, 'Worker owned', 'doing', 'w-direct-assignee', now - 10 * dayMs, now - 5 * minMs);

      const wtJson = JSON.stringify({
        kind: 'worktree',
        id: 'wt-live',
        root: '/tmp/wt-live',
        repo: '/tmp/repo',
        branch: 'leaf/unmerged-work',
        writeScope: ['packages/'],
      });
      const dirJson = JSON.stringify({ kind: 'dir', root: '/tmp/repo' });
      const noneJson = JSON.stringify({ kind: 'none' });

      insActor.run('w-zombie-unassigned', 'w-zombie-unassigned', 'I-UNASSIGNED', null, now - 65 * minMs);
      insActor.run('w-zombie-epic-dir', 'w-zombie-epic-dir', 'I-EPIC', dirJson, now - 90 * minMs);
      insActor.run('w-zombie-merged-none', 'w-zombie-merged-none', 'I-EPIC', noneJson, now - 2 * hourMs);
      insActor.run('w-zombie-unbound', 'w-zombie-unbound', null, null, now - 70 * minMs);
      insActor.run('w-zombie-ancient', 'w-zombie-ancient', 'I-UNASSIGNED', null, now - 30 * dayMs);

      insActor.run('w-protect-worktree', 'w-protect-worktree', 'I-UNASSIGNED', wtJson, now - 48 * hourMs);
      insActor.run('w-protect-warm-45m', 'w-protect-warm-45m', 'I-UNASSIGNED', null, now - 45 * minMs);
      insActor.run('w-direct-assignee', 'w-direct-assignee', 'I-WORKER-OWNED', null, now - 48 * hourMs);
      insActor.run('w-protect-waited', 'w-protect-waited', 'I-UNASSIGNED', null, now - 5 * hourMs);
      db.raw
        .prepare(
          `INSERT INTO actor_waits (id, actor_id, wait_kind, target_id, status, created_at)
           VALUES ('wt-protect', 'agent1', 'agent', 'w-protect-waited', 'waiting', ?)`,
        )
        .run(now - 5 * hourMs);

      const gc = new RetentionGc(db);
      const res = gc.reapIdleWorkersInTx(now);

      assert.deepEqual(res.closedWorkerIds.sort(), [
        'w-zombie-ancient',
        'w-zombie-epic-dir',
        'w-zombie-merged-none',
        'w-zombie-unassigned',
        'w-zombie-unbound',
      ]);
      assert.deepEqual(res.deletedWorkerIds, [], 'newly closed ancient zombie must NOT be deleted in same GC cycle');

      const getRow = (id: string) =>
        db.raw.prepare(`SELECT status, updated_at FROM actors WHERE id = ?`).get(id) as
          | { status: string; updated_at: number }
          | undefined;

      for (const reapedId of res.closedWorkerIds) {
        const row = getRow(reapedId);
        assert.equal(row?.status, 'closed', `${reapedId} must be closed`);
        assert.ok(
          row && row.updated_at <= now - 60 * minMs,
          `${reapedId} updated_at must stay <= now - 60m so it never pops back into <world>'s 15m recent-finished window`,
        );
      }

      for (const keptId of [
        'w-protect-worktree',
        'w-protect-warm-45m',
        'w-direct-assignee',
        'w-protect-waited',
      ]) {
        assert.equal(getRow(keptId)?.status, 'idle', `${keptId} must remain idle`);
      }
    } finally {
      cleanup();
    }
  });
});

describe('RetentionGc: terminal active views, boot warmup, multi-batch drain, and ledgers', () => {
  it('idempotently deactivates active=1 view_entries for terminated actors (closed/killed/exited) without touching live actors', async () => {
    const { db, cleanup } = openTempKernelDb('leaf-gc-term-views-');
    const queue = new GroupCommitQueue(db, { windowMs: 1 });
    const now = 1_800_000_000_000;

    try {
      const insActor = db.raw.prepare(
        `INSERT INTO actors (id, kind, name, status, updated_at)
         VALUES (?, 'worker', ?, ?, ?)`,
      );
      insActor.run('w-closed', 'Closed', 'closed', now - 5_000);
      insActor.run('w-killed', 'Killed', 'killed', now - 5_000);
      insActor.run('w-exited', 'Exited', 'exited', now - 5_000);
      insActor.run('w-idle', 'Idle', 'idle', now - 5_000);

      const insTrace = db.raw.prepare(
        `INSERT INTO trace_index (id, sha256, bytes, compressed_bytes, codec, created_at, expires_at, pinned)
         VALUES (?, ?, 100, 50, 'zstd', ?, NULL, 1)`,
      );
      insTrace.run('tr-closed-only', 'a'.repeat(64), now - 10_000);
      insTrace.run('tr-shared-live', 'b'.repeat(64), now - 10_000);

      const insView = db.raw.prepare(
        `INSERT INTO view_entries (actor_id, entry_id, entry_kind, position, active, token_count, trace_id, created_at, updated_at)
         VALUES (?, ?, 'assistant', ?, 1, 100, ?, ?, ?)`,
      );
      insView.run('w-closed', 'e-c1', 1, 'tr-closed-only', now - 10_000, now - 5_000);
      insView.run('w-closed', 'e-c2', 2, 'tr-shared-live', now - 10_000, now - 5_000);
      insView.run('w-killed', 'e-k1', 1, null, now - 10_000, now - 5_000);
      insView.run('w-exited', 'e-x1', 1, null, now - 10_000, now - 5_000);
      insView.run('w-idle', 'e-i1', 1, 'tr-shared-live', now - 10_000, now - 5_000);

      const gc = new RetentionGc(db);
      const r1 = await gc.runCycle((fn) => queue.enqueue((_db, tx) => fn(tx)), now);
      assert.equal(r1.terminalActiveViewsDeactivated, 4);

      const termActive = db.raw
        .prepare(
          `SELECT COUNT(*) AS cnt FROM view_entries
           WHERE active = 1 AND actor_id IN ('w-closed', 'w-killed', 'w-exited')`,
        )
        .get() as { cnt: number };
      assert.equal(termActive.cnt, 0);

      const liveActive = db.raw
        .prepare(`SELECT COUNT(*) AS cnt FROM view_entries WHERE active = 1 AND actor_id = 'w-idle'`)
        .get() as { cnt: number };
      assert.equal(liveActive.cnt, 1);

      const trClosed = db.raw
        .prepare(`SELECT pinned, expires_at FROM trace_index WHERE id = 'tr-closed-only'`)
        .get() as { pinned: number; expires_at: number | null };
      assert.equal(trClosed.pinned, 0);
      assert.ok(trClosed.expires_at !== null);

      const trShared = db.raw
        .prepare(`SELECT pinned FROM trace_index WHERE id = 'tr-shared-live'`)
        .get() as { pinned: number };
      assert.equal(trShared.pinned, 1);

      const r2 = await gc.runCycle((fn) => queue.enqueue((_db, tx) => fn(tx)), now + 1000);
      assert.equal(r2.terminalActiveViewsDeactivated, 0);
    } finally {
      queue.close();
      cleanup();
    }
  });

  it('uses indexed query plan for TERMINAL_ACTORS_WITH_ACTIVE_VIEWS_SQL', () => {
    const { db, cleanup } = openTempKernelDb('leaf-gc-b3-');
    try {
      const b3Plan = db.raw
        .prepare(`EXPLAIN QUERY PLAN ${TERMINAL_ACTORS_WITH_ACTIVE_VIEWS_SQL}`)
        .all(100) as Array<{ detail: string }>;
      const b3Text = b3Plan.map((r) => r.detail).join('\n');
      assert.match(b3Text, /idx_view_entries_active_entry/, `expected idx_view_entries_active_entry in B3 plan:\n${b3Text}`);
      assert.match(b3Text, /sqlite_autoindex_actors_1/, `expected actors PK lookup in B3 plan:\n${b3Text}`);
      assert.doesNotMatch(b3Text, /SCAN (?:a|actors)\b/, `B3 plan must never full-scan actors:\n${b3Text}`);
    } finally {
      cleanup();
    }
  });

  it('tightens default idle-worker TTLs to 6h / 12h and supports multi-batch config & env overrides', () => {
    assert.equal(DEFAULT_IDLE_WORKER_TTL_MS, 6 * 60 * 60 * 1000);
    assert.equal(DEFAULT_UNBOUND_MULTITURN_WORKER_TTL_MS, 12 * 60 * 60 * 1000);
    assert.equal(DEFAULT_TERMINAL_VIEW_SWEEP_MAX_BATCHES_PER_CYCLE, 4);

    const defaults = resolveRetentionGcOptions({ env: {} });
    assert.equal(defaults.idleWorkerTtlMs, 6 * 60 * 60 * 1000);
    assert.equal(defaults.unboundMultiTurnWorkerTtlMs, 12 * 60 * 60 * 1000);
    assert.equal(defaults.terminalViewSweepMaxBatchesPerCycle, 4);

    const fromEnv = resolveRetentionGcOptions({
      env: {
        LEAF_GC_TERMINAL_VIEW_SWEEP_MAX_BATCHES_PER_CYCLE: '6',
      },
    });
    assert.equal(fromEnv.terminalViewSweepMaxBatchesPerCycle, 6);
  });

  it('enforces 6h one-shot and 12h unbound multi-turn idle worker TTLs while preserving WORKER_REAP_GUARDS_SQL', () => {
    const { db, cleanup } = openTempKernelDb('leaf-gc-6h-12h-');
    try {
      const now = 2_000_000_000_000;
      const hourMs = 3_600_000;

      const insActor = db.raw.prepare(`
        INSERT INTO actors (id, kind, name, parent_id, project_id, status, updated_at)
        VALUES (?, 'worker', ?, 'root', 'root', 'idle', ?)
      `);
      const insMsg = db.raw.prepare(`
        INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, created_at)
        VALUES (?, ?, ?, 'assistant', 'say', 'done', ?)
      `);

      insActor.run('w-1t-5h', 'w-1t-5h', now - 5 * hourMs);
      insMsg.run('m-1t-5h', 'w-1t-5h', 't1', now - 5 * hourMs);
      insActor.run('w-1t-7h', 'w-1t-7h', now - 7 * hourMs);
      insMsg.run('m-1t-7h', 'w-1t-7h', 't1', now - 7 * hourMs);

      insActor.run('w-mt-11h', 'w-mt-11h', now - 11 * hourMs);
      insMsg.run('m-mt-11h-1', 'w-mt-11h', 't1', now - 12 * hourMs);
      insMsg.run('m-mt-11h-2', 'w-mt-11h', 't2', now - 11 * hourMs);

      insActor.run('w-mt-13h', 'w-mt-13h', now - 13 * hourMs);
      insMsg.run('m-mt-13h-1', 'w-mt-13h', 't1', now - 14 * hourMs);
      insMsg.run('m-mt-13h-2', 'w-mt-13h', 't2', now - 13 * hourMs);

      insActor.run('w-guarded-15h', 'w-guarded-15h', now - 15 * hourMs);
      db.raw
        .prepare(
          `INSERT INTO worktree_leases (lease_id, node_id, actor_id, worktree_path, status, acquired_at, heartbeat_at, expires_at)
           VALUES ('wl-1', 'n1', 'w-guarded-15h', '/tmp/wt-g', 'active', ?, ?, ?)`,
        )
        .run(now - 15 * hourMs, now, now + hourMs);

      const gc = new RetentionGc(db, { worktreelessIdleWorkerTtlMs: 24 * hourMs });
      const res = gc.reapIdleWorkersInTx(now);
      assert.deepEqual(res.closedWorkerIds.sort(), ['w-1t-7h', 'w-mt-13h']);

      assert.equal(getActorStatus(db, 'w-1t-5h'), 'idle');
      assert.equal(getActorStatus(db, 'w-1t-7h'), 'closed');
      assert.equal(getActorStatus(db, 'w-mt-11h'), 'idle');
      assert.equal(getActorStatus(db, 'w-mt-13h'), 'closed');
      assert.equal(getActorStatus(db, 'w-guarded-15h'), 'idle');
    } finally {
      cleanup();
    }
  });

  it('drains up to 4 batches per cycle for terminalViewSweep and stops early when exhausted', async () => {
    const { dir, db, cleanup } = openTempKernelDb('leaf-gc-batches-');
    const tracesDir = path.join(dir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });
    const now = 2_000_000_000_000;
    const queue = new GroupCommitQueue(db, { windowMs: 1, maxBatchSize: 64 });

    try {
      db.raw
        .prepare(`INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('root', 'root', 'Root', 'idle', ?)`)
        .run(now - 10_000);

      const insActor = db.raw.prepare(
        `INSERT INTO actors (id, kind, name, status, updated_at) VALUES (?, 'worker', ?, 'closed', ?)`,
      );
      const insView = db.raw.prepare(
        `INSERT INTO view_entries (actor_id, entry_id, entry_kind, position, active, token_count, trace_id, created_at, updated_at)
         VALUES (?, ?, 'assistant', ?, 1, 100, NULL, ?, ?)`,
      );
      for (let i = 0; i < 14; i += 1) {
        const id = `w-term-${String(i).padStart(2, '0')}`;
        insActor.run(id, id, now - 60_000 + i);
        insView.run(id, `${id}-v1`, 1, now - 60_000, now - 60_000);
        insView.run(id, `${id}-v2`, 2, now - 60_000, now - 60_000);
      }

      const gc = new RetentionGc(db, {
        tracesDir,
        terminalViewSweepBatchLimit: 3,
      });

      const c1 = await gc.runCycle((fn) => queue.enqueue((_db, tx) => fn(tx)), now);
      assert.equal(c1.terminalActiveViewsDeactivated, 24, 'cycle 1 must drain 4 batches * 3 actors * 2 views = 24');

      const c2 = await gc.runCycle((fn) => queue.enqueue((_db, tx) => fn(tx)), now + 1000);
      assert.equal(c2.terminalActiveViewsDeactivated, 4, 'cycle 2 must drain remaining 2 actors * 2 views = 4');

      let c3Writes = 0;
      const c3 = await gc.runCycle((fn) => {
        c3Writes += 1;
        return queue.enqueue((_db, tx) => fn(tx));
      }, now + 2000);
      assert.equal(c3.terminalActiveViewsDeactivated, 0);
      assert.equal(c3Writes, 6, 'steady state must execute minimal 6 write chunks with early exit');
    } finally {
      await queue.close();
      cleanup();
    }
  });

  it('IdleProjectSweeper runs post-boot RetentionGc warmup without firing idle_sweep reminders, and cancels cleanly on close()', async () => {
    const { db, cleanup } = openTempKernelDb('leaf-gc-boot-');
    const now = Date.now();
    const dayMs = 86_400_000;

    db.raw
      .prepare(`INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('proj-boot', 'worker', 'proj-boot', 'idle', ?)`)
      .run(now - 60_000);
    db.raw
      .prepare(
        `INSERT INTO issues (id, num, title, status, priority, created_at, updated_at)
         VALUES ('I500', 500, 'Ready project work', 'todo', 1, ?, ?)`,
      )
      .run(now - 60_000, now - 60_000);
    db.appendSyncAction('actor', 'old-boot-1', 'upsert', {}, now - 10 * dayMs);
    db.appendSyncAction('actor', 'new-boot-1', 'upsert', {}, now - 1_000);

    const gq = new GroupCommitQueue(db, { windowMs: 1, maxBatchSize: 64 });
    const scheduler = new TurnScheduler(db, new SpendLedgerMap());
    let postedReminders = 0;
    const errors: Array<{ source: string; err: unknown }> = [];

    const sweeper = new IdleProjectSweeper(
      db,
      scheduler,
      {
        enqueueWrite: (fn) => gq.enqueue((_db, tx) => fn(tx)),
        postInboxInTx: () => {
          postedReminders += 1;
          return { inboxSeq: postedReminders, syncSeq: postedReminders };
        },
        onError: (source, err) => errors.push({ source, err }),
      },
      1_200_000,
      {
        syncActionsRetentionMs: 7 * dayMs,
        intervalMs: 60_000,
        retentionGcBootDelayMs: 25,
      },
    );

    try {
      sweeper.start();
      const deadline = Date.now() + 2_000;
      while (sweeper.getMetrics().totalRetentionGcRuns < 1 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 10));
      }
      const metrics = sweeper.getMetrics();
      assert.equal(metrics.totalRetentionGcRuns, 1, 'boot warmup timer must run RetentionGc once');
      assert.equal(metrics.totalSyncActionsPruned, 1, 'boot warmup GC must prune expired sync_actions');
      assert.equal(metrics.totalIdleSweeps, 0, 'boot warmup must NOT run idle_sweep');
      assert.equal(metrics.totalIdleProjectWakeups, 0, 'boot warmup must NOT wake idle projects');
      assert.equal(postedReminders, 0, 'boot warmup must NOT post idle_sweep reminders');
      assert.equal(errors.length, 0);
    } finally {
      sweeper.close();
      await gq.close();
      cleanup();
    }
  });

  it('IdleProjectSweeper skips default boot GC for fast unit-test intervals (<60s) and cancels boot timer on close()', async () => {
    const { db, cleanup } = openTempKernelDb('leaf-gc-boot-cancel-');
    const gq = new GroupCommitQueue(db, { windowMs: 1, maxBatchSize: 64 });
    const scheduler = new TurnScheduler(db, new SpendLedgerMap());

    const fastSweeper = new IdleProjectSweeper(
      db,
      scheduler,
      {
        enqueueWrite: (fn) => gq.enqueue((_db, tx) => fn(tx)),
        postInboxInTx: () => ({ inboxSeq: 1, syncSeq: 1 }),
      },
      10_000,
      { intervalMs: 60_000 },
    );

    const cancelSweeper = new IdleProjectSweeper(
      db,
      scheduler,
      {
        enqueueWrite: (fn) => gq.enqueue((_db, tx) => fn(tx)),
        postInboxInTx: () => ({ inboxSeq: 1, syncSeq: 1 }),
      },
      1_200_000,
      { intervalMs: 60_000, retentionGcBootDelayMs: 40 },
    );

    const disabledGcSweeper = new IdleProjectSweeper(
      db,
      scheduler,
      {
        enqueueWrite: (fn) => gq.enqueue((_db, tx) => fn(tx)),
        postInboxInTx: () => ({ inboxSeq: 1, syncSeq: 1 }),
      },
      1_200_000,
      { intervalMs: 0, retentionGcBootDelayMs: 25 },
    );

    try {
      fastSweeper.start();
      cancelSweeper.start();
      cancelSweeper.close();
      disabledGcSweeper.start();
      await new Promise((r) => setTimeout(r, 80));

      assert.equal(fastSweeper.getMetrics().totalRetentionGcRuns, 0);
      assert.equal(cancelSweeper.getMetrics().totalRetentionGcRuns, 0);
      assert.equal(disabledGcSweeper.getMetrics().totalRetentionGcRuns, 0);
    } finally {
      fastSweeper.close();
      cancelSweeper.close();
      disabledGcSweeper.close();
      await gq.close();
      cleanup();
    }
  });

  it('coalesces concurrent runRetentionGc() calls onto one in-flight promise and resets cleanly afterward', async () => {
    const { db, cleanup } = openTempKernelDb('leaf-gc-coalesce-');
    const now = 2_000_000_000_000;
    const gq = new GroupCommitQueue(db, { windowMs: 1, maxBatchSize: 64 });
    const scheduler = new TurnScheduler(db, new SpendLedgerMap());

    let enqueueCalls = 0;
    const sweeper = new IdleProjectSweeper(
      db,
      scheduler,
      {
        enqueueWrite: async (fn) => {
          enqueueCalls += 1;
          await new Promise((r) => setTimeout(r, 10));
          return gq.enqueue((_db, tx) => fn(tx));
        },
        postInboxInTx: () => ({ inboxSeq: 1, syncSeq: 1 }),
      },
      0,
      { intervalMs: 60_000 },
    );

    try {
      const [r1, r2] = await Promise.all([sweeper.runRetentionGc(now), sweeper.runRetentionGc(now + 100)]);
      assert.strictEqual(r1, r2, 'overlapping runRetentionGc() callers must coalesce onto the exact in-flight result');
      assert.equal(sweeper.getMetrics().totalRetentionGcRuns, 1, 'overlapping calls must execute only 1 GC cycle');
      const callsAfterFirst = enqueueCalls;
      assert.ok(callsAfterFirst > 0);

      const r3 = await sweeper.runRetentionGc(now + 200);
      assert.notStrictEqual(r3, r1);
      assert.equal(sweeper.getMetrics().totalRetentionGcRuns, 2);
      assert.equal(enqueueCalls, callsAfterFirst * 2);
    } finally {
      sweeper.close();
      await gq.close();
      cleanup();
    }
  });

  it('conservatively prunes 30d+ settled ledgers while preserving running, max lease_epoch, undrained inbox, and active waits', async () => {
    const { db, cleanup } = openTempKernelDb('leaf-retention-ledgers-');
    try {
      const now = 1_700_000_000_000;
      const oldTs = now - 45 * 24 * 60 * 60 * 1000;
      const recentTs = now - 5 * 24 * 60 * 60 * 1000;

      db.inTransaction(() => {
        db.raw
          .prepare(
            `INSERT INTO inbox (seq, target_actor_id, sender_id, kind, payload, deliver_at, drained_at, created_at)
             VALUES (1, 'a1', 'user', 'message', '{}', ?, ?, ?),
                    (2, 'a1', 'user', 'message', '{}', ?, NULL, ?)`,
          )
          .run(oldTs, oldTs, oldTs, oldTs, oldTs);
        db.raw
          .prepare(
            `INSERT INTO turn_attempts (attempt_id, actor_id, turn_id, lease_epoch, status, started_at, settled_at, updated_at)
             VALUES ('att_old_settled', 'a1', 't1', 10, 'completed', ?, ?, ?),
                    ('att_old_undrained_inbox', 'a1', 't2', 11, 'completed', ?, ?, ?),
                    ('att_old_running', 'a1', 't3', 12, 'running', ?, NULL, ?),
                    ('att_old_max_epoch', 'a1', 't4', 999, 'completed', ?, ?, ?),
                    ('att_recent', 'a1', 't5', 50, 'completed', ?, ?, ?)`,
          )
          .run(oldTs, oldTs, oldTs, oldTs, oldTs, oldTs, oldTs, oldTs, oldTs, oldTs, oldTs, recentTs, recentTs, recentTs);
        db.raw
          .prepare(
            `INSERT INTO turn_attempt_inbox (attempt_id, inbox_seq, actor_id, attempt_num, status, updated_at)
             VALUES ('att_old_settled', 1, 'a1', 1, 'completed', ?),
                    ('att_old_undrained_inbox', 2, 'a1', 1, 'completed', ?)`,
          )
          .run(oldTs, oldTs);
        db.raw.prepare(`INSERT INTO inbox (seq, target_actor_id, sender_id, kind, deliver_at, drained_at, created_at)
          VALUES (3, 'a1', 'parent', 'message', ?, ?, ?), (4, 'a1', 'parent', 'message', ?, ?, ?)`)
          .run(oldTs, oldTs, oldTs, oldTs, oldTs, oldTs);
        db.raw.exec(`INSERT INTO turn_attempt_takes (actor_id, attempt_id, inbox_seq)
          VALUES ('a1', 'att_old_running', 3), ('a1', 'att_recent', 4)`);
        db.raw
          .prepare(
            `INSERT INTO release_turn_outcomes (release_sha, turn_id, actor_id, actor_kind, outcome_class, started_at, settled_at)
             VALUES ('sha1', 't1', 'a1', 'worker', 'ok', ?, ?),
                    ('sha1', 't5', 'a1', 'worker', 'ok', ?, ?)`,
          )
          .run(oldTs, oldTs, recentTs, recentTs);
        db.raw
          .prepare(
            `INSERT INTO provider_spend_accounting (accounting_id, actor_id, turn_id, lease_epoch, kind, cost_cents, created_at)
             VALUES ('acc_1', 'a1', 't1', 10, 'main', 1, ?),
                    ('acc_2', 'a1', 't3', 12, 'main', 1, ?),
                    ('acc_3', 'a1', 't5', 50, 'main', 1, ?)`,
          )
          .run(oldTs, oldTs, recentTs);
        db.raw
          .prepare(
            `INSERT INTO actor_waits (id, actor_id, wait_kind, target_id, status, created_at, fired_at)
             VALUES ('w_old_fired', 'root', 'agent', 'w1', 'fired', ?, ?),
                    ('w_old_waiting', 'root', 'agent', 'w2', 'waiting', ?, NULL),
                    ('w_recent_fired', 'root', 'agent', 'w3', 'fired', ?, ?)`,
          )
          .run(oldTs, oldTs, oldTs, recentTs, recentTs);
      });

      const gc = new RetentionGc(db, {
        ledgerRetentionMs: 30 * 24 * 60 * 60 * 1000,
        ledgerBatchLimit: 100,
      });
      const res = await gc.runCycle(async (fn) => db.inTransaction(() => fn({ onCommit: () => {} })), now);

      assert.equal(res.turnAttemptsPruned, 1);
      assert.deepEqual(db.raw.prepare('SELECT seq FROM inbox WHERE seq >= 3').all().map(row => row.seq), [3]);
      assert.deepEqual(db.raw.prepare('SELECT inbox_seq FROM turn_attempt_takes').all().map(row => row.inbox_seq), [3]);
      assert.equal(res.releaseTurnOutcomesPruned, 1);
      assert.equal(res.providerSpendAccountingPruned, 1);
      assert.equal(res.settledActorWaitsPruned, 1);

      const remainingAttempts = (
        db.raw.prepare(`SELECT attempt_id FROM turn_attempts ORDER BY attempt_id`).all() as Array<{ attempt_id: string }>
      ).map((r) => r.attempt_id);
      assert.deepEqual(remainingAttempts, [
        'att_old_max_epoch',
        'att_old_running',
        'att_old_undrained_inbox',
        'att_recent',
      ]);

      const remainingWaits = (
        db.raw.prepare(`SELECT id FROM actor_waits ORDER BY id`).all() as Array<{ id: string }>
      ).map((r) => r.id);
      assert.deepEqual(remainingWaits, ['w_old_waiting', 'w_recent_fired']);
    } finally {
      cleanup();
    }
  });
});

describe('Kernel memory bounds, orphan command recovery, and SQL/vault hardening', () => {
  it('TurnScheduler bounds actorLastResumed, forgetActor cleans SpendLedgerMap while guarding active reservations', () => {
    const { db, cleanup } = openTempKernelDb('leaf-scheduler-maps-');
    try {
      const ledger = new SpendLedgerMap();
      const scheduler = new TurnScheduler(db, ledger, { maxActorLastResumed: 5 });

      for (let i = 0; i < 10; i += 1) {
        const actorId = `worker-${i}`;
        ledger.upsertActor(actorId, 100, 0);
        scheduler.recordActorResumed(actorId, 1000 + i);
      }
      assert.equal(scheduler.getTrackedActorResumeCount(), 5);
      assert.equal(scheduler.getActorResumeRecord('worker-0'), undefined);
      assert.ok(scheduler.getActorResumeRecord('worker-9'));

      const res = ledger.reserve('worker-9', 'res-1', 10, 2000, 'conn-1');
      assert.equal(res.ok, true);
      assert.equal(ledger.deleteActor('worker-9'), false);
      if (res.ok) ledger.releaseReservation(res.reservationId);

      assert.equal(scheduler.forgetActor('worker-9'), true);
      assert.equal(scheduler.getActorResumeRecord('worker-9'), undefined);
      assert.equal(ledger.getActor('worker-9'), undefined);

      scheduler.close();
    } finally {
      cleanup();
    }
  });

  it('diagnostics-invariants.ts enforces case-sensitive GLOB dedup_key matching and guards malformed JSON with CASE WHEN json_valid', () => {
    const { db, cleanup } = openTempKernelDb('leaf-invariants-r1-');
    const now = Date.now();

    try {
      db.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, status, updated_at) VALUES
            ('root', 'root', 'Root', 'idle', ?),
            ('proj-a', 'worker', 'ProjA', 'idle', ?),
            ('w-real', 'worker', 'WReal', 'idle', ?),
            ('w-upper', 'worker', 'WUpper', 'idle', ?),
            ('w-under', 'worker', 'WUnder', 'idle', ?)`,
        )
        .run(now, now, now, now, now);
      db.raw.prepare(`UPDATE actors SET parent_id = 'proj-a', project_id = 'proj-a' WHERE id IN ('w-real', 'w-upper', 'w-under')`).run();

      db.raw
        .prepare(
          `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, created_at, meta)
           VALUES ('m-malformed', 'w-real', 't-mal', 'assistant', 'assistant', 'bad json', ?, '{not valid json')`,
        )
        .run(now - 60_000);
      db.raw
        .prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, dedup_key, payload, deliver_at, created_at)
           VALUES
             ('proj-a', 'harness', 'alert', 'TURN_RETRY_EXHAUSTED:w-upper:1', '{"text":"upper case must NOT match GLOB"}', ?, ?),
             ('proj-a', 'harness', 'alert', 'turn_retry_exhausted_w-under:1', '{"text":"underscore must NOT match GLOB"}', ?, ?),
             ('proj-a', 'harness', 'alert', 'turn_retry_exhausted:w-real:1', '{malformed payload json', ?, ?)`,
        )
        .run(now - 50_000, now - 50_000, now - 40_000, now - 40_000, now - 30_000, now - 30_000);

      const projReport = evaluateConservationInvariants(
        db.raw,
        { actorId: 'proj-a', actorKind: 'project', projectId: 'proj-a' },
        now,
      );
      const storm = projReport.checks.find((c) => c.law === 'restart_failure_storm');
      assert.ok(storm);
      assert.equal(storm.status, 'violation');
      assert.equal(storm.count, 1, 'only exact lowercase turn_retry_exhausted:* must match');
      assert.deepEqual(storm.samples, ['w-real(retry_exhausted)']);
    } finally {
      cleanup();
    }
  });

  it('purges dead-worker messages_meta, FTS5 postings, and search_edges while preserving live actors, root, and systemPin notes, and compacts old spend tombstones', async () => {
    const { db, cleanup } = openTempKernelDb();
    const now = 2_000_000_000_000;
    const dayMs = 86_400_000;
    const queue = new GroupCommitQueue(db, { windowMs: 1, maxBatchSize: 64 });

    try {
      db.inTransaction(() => {
        db.raw
          .prepare(
            `INSERT INTO actors (id, kind, name, parent_id, project_id, status, spent_cents, updated_at) VALUES
              ('root', 'root', 'Root', NULL, NULL, 'idle', 50, ?),
              ('w-live', 'worker', 'LiveWorker', 'root', 'proj-1', 'running', 25, ?),
              ('w-dead-1', 'worker', 'DeadWorker1', 'root', 'proj-1', 'exited', 120, ?),
              ('w-dead-2', 'worker', 'DeadWorker2', 'root', 'proj-1', 'closed', 80, ?)`,
          )
          .run(now - 30 * dayMs, now - 1 * dayMs, now - 10 * dayMs, now - 10 * dayMs);

        // Pre-existing legacy dead worker already deleted from actors with a tombstone + orphan messages
        db.raw
          .prepare(
            `INSERT INTO actor_spend_tombstones (actor_id, project_id, spent_cents, deleted_at)
             VALUES ('w-legacy-dead', 'proj-2', 45, ?)`,
          )
          .run(now - 10 * dayMs);

        const insMsg = db.raw.prepare(
          `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, trace_id, created_at, meta)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        const insFts = db.raw.prepare(
          `INSERT INTO messages_meta_fts_v2 (rowid, id, kind, actor_id, text) VALUES (?, ?, ?, ?, ?)`,
        );
        const insEdge = db.raw.prepare(
          `INSERT INTO search_edges (src_kind, src_id, dst_kind, dst_id, edge_type, weight, valid_at, updated_at)
           VALUES (?, ?, ?, ?, 'mentions', 1.0, ?, ?)`,
        );

        const seedMessage = (
          id: string,
          actorId: string,
          kind: string,
          text: string,
          meta = '{}',
          traceId: string | null = null,
        ) => {
          const r = insMsg.run(id, actorId, 't1', 'assistant', kind, text, traceId, now - 10 * dayMs, meta);
          insFts.run(Number(r.lastInsertRowid), id, kind, actorId, text);
          insEdge.run('message', id, 'issue', 'I1', now - 10 * dayMs, now - 10 * dayMs);
          if (kind === 'note') {
            insEdge.run('note', id, 'issue', 'I1', now - 10 * dayMs, now - 10 * dayMs);
          }
        };

        seedMessage('msg-root', 'root', 'assistant', 'root_keep_token');
        seedMessage('msg-live', 'w-live', 'assistant', 'live_keep_token');
        seedMessage('msg-dead-1a', 'w-dead-1', 'assistant', 'dead_worker_orphan_token');
        seedMessage('msg-dead-1b', 'w-dead-1', 'note', 'dead_worker_note_token');
        seedMessage(
          'note-dead-pinned',
          'w-dead-1',
          'note',
          'pinned_memory_token',
          JSON.stringify({ systemPin: 1 }),
        );
        seedMessage('msg-dead-2a', 'w-dead-2', 'assistant', 'dead_worker_two_token');
        seedMessage('msg-legacy-orphan', 'w-legacy-dead', 'assistant', 'legacy_dead_orphan_token');
      });

      const gc = new RetentionGc(db, {
        terminalWorkerTtlMs: 7 * dayMs,
        ledgerRetentionMs: 30 * dayMs,
      });

      const res = await gc.runCycle((fn) => queue.enqueue((_db, tx) => fn(tx)), now);
      assert.deepEqual(res.deletedWorkerIds.sort(), ['w-dead-1', 'w-dead-2']);
      assert.equal(res.deadWorkerMessagesPruned, 1, 'pre-existing orphan from tombstoned dead worker must be swept');

      // Dead workers' non-pinned messages, FTS5 docsize entries, and search_edges must be completely gone
      const remainingMsgIds = (
        db.raw.prepare(`SELECT id FROM messages_meta ORDER BY id ASC`).all() as Array<{ id: string }>
      ).map((r) => r.id);
      assert.deepEqual(remainingMsgIds, ['msg-live', 'msg-root', 'note-dead-pinned']);

      const ftsHitsDead = (
        db.raw
          .prepare(`SELECT COUNT(*) AS cnt FROM messages_meta_fts_v2 WHERE messages_meta_fts_v2 MATCH 'dead_worker_orphan_token OR dead_worker_note_token OR dead_worker_two_token OR legacy_dead_orphan_token'`)
          .get() as { cnt: number }
      ).cnt;
      assert.equal(ftsHitsDead, 0, 'FTS5 must have 0 orphan rows for deleted dead workers');

      const ftsDocsizeCount = (
        db.raw.prepare(`SELECT COUNT(*) AS cnt FROM messages_meta_fts_v2_docsize`).get() as { cnt: number }
      ).cnt;
      assert.equal(ftsDocsizeCount, 3, 'only live, root, and pinned system note FTS5 docs may remain');

      const deadEdges = (
        db.raw
          .prepare(`SELECT COUNT(*) AS cnt FROM search_edges WHERE src_id IN ('msg-dead-1a', 'msg-dead-1b', 'msg-dead-2a', 'msg-legacy-orphan')`)
          .get() as { cnt: number }
      ).cnt;
      assert.equal(deadEdges, 0, 'orphan search_edges for deleted dead-worker messages must be purged');

      // Spend tombstones captured all 3 dead workers before compaction window expires
      const sumBefore = (
        db.raw.prepare(`SELECT SUM(spent_cents) AS total FROM actor_spend_tombstones`).get() as { total: number }
      ).total;
      assert.equal(sumBefore, 245);

      // Advance past 30d ledgerRetentionMs -> compact old tombstones into bounded per-project roll-up rows
      // (w-dead-1 still has pinned system note in messages_meta so stays uncompacted; w-dead-2 & w-legacy-dead compact cleanly)
      const resAfter35d = await gc.runCycle((fn) => queue.enqueue((_db, tx) => fn(tx)), now + 35 * dayMs);
      assert.equal(resAfter35d.spendTombstonesCompacted, 2);
      const sumAfter = (
        db.raw.prepare(`SELECT SUM(spent_cents) AS total FROM actor_spend_tombstones`).get() as { total: number }
      ).total;
      assert.equal(sumAfter, 245, 'compacted roll-up tombstones must preserve exact lifetime spent_cents');

      const proj1Sum = (
        db.raw.prepare(`SELECT SUM(spent_cents) AS total FROM actor_spend_tombstones WHERE project_id = 'proj-1'`).get() as {
          total: number;
        }
      ).total;
      const proj2Sum = (
        db.raw.prepare(`SELECT SUM(spent_cents) AS total FROM actor_spend_tombstones WHERE project_id = 'proj-2'`).get() as {
          total: number;
        }
      ).total;
      assert.equal(proj1Sum, 200);
      assert.equal(proj2Sum, 45);
    } finally {
      await queue.close();
      cleanup();
    }
  });

  it('preserves spend/usage/subscription/frozenHead/checkpoint-covering dead-worker messages while pruning zero-spend and mirrored apiSpend chatter', async () => {
    const { db, cleanup } = openTempKernelDb('leaf-dead-worker-spend-preserve-');
    const now = 2_000_000_000_000;
    const dayMs = 86_400_000;
    const queue = new GroupCommitQueue(db, { windowMs: 1, maxBatchSize: 64 });

    try {
      db.inTransaction(() => {
        db.raw
          .prepare(
            `INSERT INTO actors (id, kind, name, parent_id, project_id, status, spent_cents, updated_at) VALUES
              ('w-reap-spend', 'worker', 'ReapSpend', 'root', 'proj-spend', 'closed', 40, ?)`,
          )
          .run(now - 10 * dayMs);

        db.raw
          .prepare(
            `INSERT INTO actor_spend_tombstones (actor_id, project_id, spent_cents, deleted_at)
             VALUES ('w-orphan-spend', 'proj-orphan', 25, ?)`,
          )
          .run(now - 10 * dayMs);

        db.raw
          .prepare(
            `INSERT INTO provider_spend_accounting (accounting_id, actor_id, turn_id, lease_epoch, kind, cost_cents, created_at)
             VALUES ('acc-cov-1', 'w-reap-spend', 't-covered', 1, 'main', 12, ?)`,
          )
          .run(now - 10 * dayMs);

        const insMsg = db.raw.prepare(
          `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, cost_cents, created_at, meta)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        const insFts = db.raw.prepare(
          `INSERT INTO messages_meta_fts_v2 (rowid, id, kind, actor_id, text) VALUES (?, ?, ?, ?, ?)`,
        );
        const insEdge = db.raw.prepare(
          `INSERT INTO search_edges (src_kind, src_id, dst_kind, dst_id, edge_type, weight, valid_at, updated_at)
           VALUES ('message', ?, 'issue', 'I1', 'mentions', 1.0, ?, ?)`,
        );
        const seed = (
          id: string,
          actorId: string,
          turnId: string | null,
          role: string,
          kind: string,
          costCents: number,
          meta: string,
        ) => {
          const r = insMsg.run(id, actorId, turnId, role, kind, `${id}_tok`, costCents, now - 10 * dayMs, meta);
          insFts.run(Number(r.lastInsertRowid), id, kind, actorId, `${id}_tok`);
          insEdge.run(id, now - 10 * dayMs, now - 10 * dayMs);
        };

        // Reaped worker: spend/usage/frozenHead/checkpoint-covering rows must survive
        seed('keep-billed', 'w-reap-spend', 't-billed', 'assistant', 'assistant', 40, '{}');
        seed(
          'keep-sub',
          'w-reap-spend',
          't-sub',
          'assistant',
          'delegate',
          0,
          JSON.stringify({ billingMode: 'subscription_estimated', subscriptionEstimatedCents: 7 }),
        );
        seed(
          'keep-tokens',
          'w-reap-spend',
          't-tok',
          'assistant',
          'assistant',
          0,
          JSON.stringify({ billingMode: 'local_free', inputTokens: 1200 }),
        );
        seed(
          'keep-usage-obj',
          'w-reap-spend',
          't-usage',
          'assistant',
          'assistant',
          0,
          JSON.stringify({ usage: { outputTokens: 88 } }),
        );
        seed(
          'keep-frozen-head',
          'w-reap-spend',
          't-head',
          'assistant',
          'assistant',
          0,
          JSON.stringify({ prefixHash: 'p1', frozenHead: { spec: { model: 'gpt-5' } } }),
        );
        seed(
          'keep-covered-api-spend',
          'w-reap-spend',
          't-covered',
          'assistant',
          'assistant',
          12,
          JSON.stringify({ apiSpend: true, inputTokens: 500 }),
        );

        // Reaped worker: zero-spend chatter & already-mirrored apiSpend without checkpoint must be pruned
        seed('drop-user-chatter', 'w-reap-spend', 't-u', 'user', 'user', 0, JSON.stringify({ note: 'usage Tokens' }));
        seed('drop-tool-chatter', 'w-reap-spend', 't-tool', 'tool', 'tool', 0, '{}');
        seed('drop-zero-asst', 'w-reap-spend', 't-zero', 'assistant', 'assistant', 0, '{}');
        seed(
          'drop-mirrored-api-spend',
          'w-reap-spend',
          't-mirrored',
          'assistant',
          'assistant',
          15,
          JSON.stringify({ apiSpend: true, inputTokens: 900 }),
        );

        // Pre-existing tombstoned dead worker orphan sweep
        seed('keep-orphan-billed', 'w-orphan-spend', 't-o1', 'assistant', 'assistant', 25, '{}');
        seed(
          'keep-orphan-sub',
          'w-orphan-spend',
          't-o2',
          'assistant',
          'delegate',
          0,
          JSON.stringify({ subscriptionEstimatedCents: 3 }),
        );
        seed('drop-orphan-chatter', 'w-orphan-spend', 't-o3', 'assistant', 'assistant', 0, '{}');
      });

      const gc = new RetentionGc(db, {
        terminalWorkerTtlMs: 7 * dayMs,
        ledgerRetentionMs: 30 * dayMs,
      });

      const r1 = await gc.runCycle((fn) => queue.enqueue((_db, tx) => fn(tx)), now);
      assert.deepEqual(r1.deletedWorkerIds, ['w-reap-spend']);
      assert.equal(r1.deadWorkerMessagesPruned, 1, 'only zero-spend orphan chatter should be pruned');

      const keptIds = (
        db.raw.prepare(`SELECT id FROM messages_meta ORDER BY id ASC`).all() as Array<{ id: string }>
      ).map((r) => r.id);
      assert.deepEqual(keptIds, [
        'keep-billed',
        'keep-covered-api-spend',
        'keep-frozen-head',
        'keep-orphan-billed',
        'keep-orphan-sub',
        'keep-sub',
        'keep-tokens',
        'keep-usage-obj',
      ]);

      // Preserved rows keep their search_edges and FTS5 entries; pruned rows lose both
      const droppedEdges = (
        db.raw
          .prepare(
            `SELECT COUNT(*) AS cnt FROM search_edges
             WHERE src_id IN ('drop-user-chatter', 'drop-tool-chatter', 'drop-zero-asst', 'drop-mirrored-api-spend', 'drop-orphan-chatter')`,
          )
          .get() as { cnt: number }
      ).cnt;
      assert.equal(droppedEdges, 0);
      const keptEdges = (
        db.raw.prepare(`SELECT COUNT(*) AS cnt FROM search_edges`).get() as { cnt: number }
      ).cnt;
      assert.equal(keptEdges, keptIds.length);
      const ftsDocsizeCount = (
        db.raw.prepare(`SELECT COUNT(*) AS cnt FROM messages_meta_fts_v2_docsize`).get() as { cnt: number }
      ).cnt;
      assert.equal(ftsDocsizeCount, keptIds.length);

      // Steady-state second run does zero dead-worker orphan work
      const r2 = await gc.runCycle((fn) => queue.enqueue((_db, tx) => fn(tx)), now + 1000);
      assert.equal(r2.deadWorkerMessagesPruned, 0);

      // After 35d, provider_spend_accounting ages out, so keep-covered-api-spend becomes prunable while
      // spend-bearing rows and their worker tombstones remain intact for project attribution
      const r3 = await gc.runCycle((fn) => queue.enqueue((_db, tx) => fn(tx)), now + 35 * dayMs);
      assert.equal(r3.providerSpendAccountingPruned, 1);
      assert.equal(r3.deadWorkerMessagesPruned, 1, 'mirrored apiSpend reply becomes prunable once checkpoint ages out');
      assert.equal(r3.spendTombstonesCompacted, 0, 'tombstones stay uncompacted while preserved spend rows exist');
      assert.equal(
        db.raw.prepare(`SELECT 1 FROM messages_meta WHERE id = 'keep-covered-api-spend'`).get(),
        undefined,
      );
      assert.ok(db.raw.prepare(`SELECT 1 FROM messages_meta WHERE id = 'keep-billed'`).get());
      assert.ok(
        db.raw.prepare(`SELECT 1 FROM actor_spend_tombstones WHERE actor_id = 'w-reap-spend'`).get(),
      );
      assert.ok(
        db.raw.prepare(`SELECT 1 FROM actor_spend_tombstones WHERE actor_id = 'w-orphan-spend'`).get(),
      );
    } finally {
      await queue.close();
      cleanup();
    }
  });
});

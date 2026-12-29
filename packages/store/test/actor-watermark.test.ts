import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import {
  clearLiveActorContextTelemetry,
  flushLiveActorContextTelemetry,
  recordLiveActorContextTelemetry,
  resetLiveActorContextTelemetryMemoryForTests,
} from '../../platform/src/index.ts';
import {
  DEFAULT_COMPACT_AT_TOKENS,
  formatActorContextSummary,
  queryActorContextWatermark,
  queryActorObservation,
  queryActorObservationsBatch,
  queryActorStatusSnapshot,
  resolveCompactThresholds,
} from '../src/index.ts';

function createTestDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE actors (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      name TEXT NOT NULL,
      parent_id TEXT,
      project_id TEXT,
      status TEXT NOT NULL DEFAULT 'idle',
      model TEXT,
      work_dir TEXT,
      budget_cents INTEGER NOT NULL DEFAULT -1,
      spent_cents INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE messages_meta (
      id TEXT PRIMARY KEY,
      actor_id TEXT NOT NULL,
      turn_id TEXT,
      role TEXT NOT NULL,
      kind TEXT NOT NULL,
      summary TEXT NOT NULL DEFAULT '',
      trace_id TEXT,
      token_count INTEGER NOT NULL DEFAULT 0,
      cost_cents INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      meta TEXT NOT NULL DEFAULT '{}'
    );
    CREATE INDEX idx_messages_system_pin ON messages_meta(kind, json_extract(meta, '$.systemPin'), created_at DESC)
      WHERE kind = 'note' AND json_extract(meta, '$.systemPin') = 1;
    CREATE TABLE view_entries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      actor_id TEXT NOT NULL,
      entry_id TEXT NOT NULL,
      entry_kind TEXT NOT NULL,
      position INTEGER NOT NULL,
      active INTEGER NOT NULL DEFAULT 1,
      token_count INTEGER NOT NULL DEFAULT 0,
      trace_id TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE inbox (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      target_actor_id TEXT NOT NULL,
      sender_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      ref_id TEXT,
      payload TEXT NOT NULL DEFAULT '{}',
      deliver_at INTEGER NOT NULL,
      drained_at INTEGER,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE issues (
      id TEXT PRIMARY KEY,
      status TEXT NOT NULL DEFAULT 'todo'
    );
    CREATE TABLE actor_waits (
      id TEXT PRIMARY KEY,
      actor_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'waiting'
    );
  `);
  return db;
}

describe('actor-watermark post-compact query hardening (Stage 3)', () => {
  it('excludes abnormal post-compact turn settlements lacking compactedInTurn=true (failed/aborted/timedOut/turnRetry/pre-compact sessionId/deactivated view_entry/skewed pre-compact timestamp)', () => {
    const db = createTestDb();
    try {
      const baseTs = 1_770_000_000_000;
      db.prepare(`INSERT INTO actors (id, kind, name, status, updated_at) VALUES (?, ?, ?, ?, ?)`).run(
        'agent1',
        'root',
        'Master',
        'idle',
        baseTs,
      );

      const insertMsg = db.prepare(
        `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, token_count, cost_cents, created_at, meta)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
      );
      const insertView = db.prepare(
        `INSERT INTO view_entries (actor_id, entry_id, entry_kind, position, active, token_count, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );

      // 1. Pre-compact turn with clock-skewed timestamp (created_at > compact created_at, but rowid < compact rowid)
      //    and pre-compact session ID 'sid-pre-agy-1'
      insertMsg.run(
        'msg:pre:skewed',
        'agent1',
        't-pre-1',
        'assistant',
        'assistant',
        'pre-compact turn',
        200,
        baseTs + 500, // skewed future timestamp, committed BEFORE cmp:1!
        JSON.stringify({ agySessionId: 'sid-pre-agy-1', contextTokens: 194_000 }),
      );
      insertView.run('agent1', 'msg:pre:skewed', 'assistant', 1, 0, 200, baseTs + 100, baseTs + 200);

      // 2. Compact boundary row
      insertMsg.run(
        'cmp:1',
        'agent1',
        null,
        'system',
        'compact',
        'handoff',
        350,
        baseTs + 200,
        JSON.stringify({ compact: true, content: 'handoff' }),
      );
      insertView.run('agent1', 'cmp:1', 'compact', 2, 1, 350, baseTs + 200, baseTs + 200);

      // 3. Abnormal settlements committed AFTER cmp:1 that ALL lacked `compactedInTurn: true`:
      // 3a. Interrupted / aborted turn carrying partial step contextTokens
      insertMsg.run(
        'msg:abn:aborted',
        'agent1',
        't-abn-1',
        'assistant',
        'assistant',
        'aborted pre-compact tail',
        50,
        baseTs + 210,
        JSON.stringify({ aborted: true, contextTokens: 189_000 }),
      );
      // 3b. Timed-out delegate turn carrying stale contextTokens
      insertMsg.run(
        'msg:abn:timeout',
        'agent1',
        't-abn-2',
        'assistant',
        'delegate',
        'timed out',
        50,
        baseTs + 220,
        JSON.stringify({ timedOut: true, usage: { contextTokens: 187_000 } }),
      );
      // 3c. Retry attempt (`willRetry` with turnRetry object, failed=false/absent) carrying contextTokens
      insertMsg.run(
        'msg:abn:retry',
        'agent1',
        't-abn-3',
        'assistant',
        'assistant',
        'retrying',
        50,
        baseTs + 230,
        JSON.stringify({ turnRetry: { attempt: 1, maxAttempts: 3 }, contextTokens: 186_000 }),
      );
      // 3d. Error / turn_interrupted kind row carrying contextTokens
      insertMsg.run(
        'msg:abn:errkind',
        'agent1',
        't-abn-4',
        'assistant',
        'error',
        'runner error',
        0,
        baseTs + 240,
        JSON.stringify({ contextTokens: 185_000 }),
      );
      // 3e. Row referencing compactBoundaryId === 'cmp:1' without compactedInTurn: true
      insertMsg.run(
        'msg:abn:boundary-ref',
        'agent1',
        't-abn-5',
        'assistant',
        'delegate',
        'missing compactedInTurn flag',
        80,
        baseTs + 250,
        JSON.stringify({ compactBoundaryId: 'cmp:1', contextTokens: 184_000 }),
      );
      // 3f. In-flight pre-compact CLI session ('sid-pre-agy-1') settling after cmp:1 with exitCode=0,
      //     NO compactedInTurn flag, and NO view_entries row!
      insertMsg.run(
        'msg:abn:stale-session',
        'agent1',
        't-abn-6',
        'assistant',
        'assistant',
        'late pre-compact session commit',
        90,
        baseTs + 260,
        JSON.stringify({ agySessionId: 'sid-pre-agy-1', exitCode: 0, contextTokens: 183_000 }),
      );
      // 3g. Row that has a deactivated view_entry (active = 0) while cmp:1 is active (position = 2)
      insertMsg.run(
        'msg:abn:deactivated-ve',
        'agent1',
        't-abn-7',
        'assistant',
        'assistant',
        'deactivated entry',
        70,
        baseTs + 270,
        JSON.stringify({ agySessionId: 'sid-other', contextTokens: 182_000 }),
      );
      insertView.run('agent1', 'msg:abn:deactivated-ve', 'assistant', 1, 0, 70, baseTs + 270, baseTs + 270);

      // Every abnormal settlement above MUST be excluded -> fresh post-compact session (null)!
      const freshSnap = queryActorContextWatermark(db, 'agent1');
      assert.equal(freshSnap.compactAtTokens, DEFAULT_COMPACT_AT_TOKENS);
      assert.equal(freshSnap.compactCount, 1);
      assert.equal(freshSnap.contextWindowTokens, null);
      assert.equal(freshSnap.isFreshPostCompactSession, true);
      assert.match(formatActorContextSummary(freshSnap), /^fresh session \(handoff 350t/);
    } finally {
      db.close();
    }
  });

  it('excludes pi-core pre-compact $.sessionId carryover after compact while accepting fresh post-compact $.sessionId', () => {
    const db = createTestDb();
    try {
      const baseTs = 1_770_050_000_000;
      db.prepare(`INSERT INTO actors (id, kind, name, status, updated_at) VALUES (?, ?, ?, ?, ?)`).run(
        'pi-actor',
        'project',
        'PiProject',
        'idle',
        baseTs,
      );
      const insertMsg = db.prepare(
        `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, token_count, cost_cents, created_at, meta)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
      );
      const insertView = db.prepare(
        `INSERT INTO view_entries (actor_id, entry_id, entry_kind, position, active, token_count, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );

      // Step 1 pre-compact pi-core assistant message carrying meta.sessionId = 'pi-sess-pre-1'
      insertMsg.run(
        'msg:pi:a1',
        'pi-actor',
        't-pi-1',
        'assistant',
        'assistant',
        'step 1 grep',
        120,
        baseTs + 100,
        JSON.stringify({ sessionId: 'pi-sess-pre-1', contextTokens: 185_000 }),
      );
      insertView.run('pi-actor', 'msg:pi:a1', 'assistant', 1, 0, 120, baseTs + 100, baseTs + 200);

      // Compact row committed mid-turn
      insertMsg.run(
        'cmp:pi:1',
        'pi-actor',
        null,
        'system',
        'compact',
        'pi compact handoff',
        410,
        baseTs + 200,
        JSON.stringify({ compact: true, content: 'pi compact handoff' }),
      );
      insertView.run('pi-actor', 'cmp:pi:1', 'compact', 2, 1, 410, baseTs + 200, baseTs + 200);

      // Step 2 pre-compact pi-core assistant settlement arriving after cmp:pi:1 with SAME $.sessionId
      // (even if legacy row lacked compactedInTurn=true and lacked a view_entries row)
      insertMsg.run(
        'msg:pi:a2-carryover',
        'pi-actor',
        't-pi-1',
        'assistant',
        'assistant',
        'step 2 compact carryover',
        60,
        baseTs + 210,
        JSON.stringify({ sessionId: 'pi-sess-pre-1', contextTokens: 188_500 }),
      );

      const postCompactSnap = queryActorContextWatermark(db, 'pi-actor');
      assert.equal(postCompactSnap.compactCount, 1);
      assert.equal(postCompactSnap.contextWindowTokens, null);
      assert.equal(postCompactSnap.isFreshPostCompactSession, true);

      // Subsequent genuine post-compact pi-core step with rotated $.sessionId IS counted
      insertMsg.run(
        'msg:pi:a3-fresh',
        'pi-actor',
        't-pi-2',
        'assistant',
        'assistant',
        'fresh post-compact turn',
        95,
        baseTs + 300,
        JSON.stringify({ sessionId: 'pi-sess-fresh-2', contextTokens: 4_850 }),
      );
      insertView.run('pi-actor', 'msg:pi:a3-fresh', 'assistant', 3, 1, 95, baseTs + 300, baseTs + 300);

      const settledSnap = queryActorContextWatermark(db, 'pi-actor');
      assert.equal(settledSnap.contextWindowTokens, 4_850);
      assert.equal(settledSnap.isFreshPostCompactSession, false);
    } finally {
      db.close();
    }
  });

  it('preserves legitimate settled post-compact agy-cli turns, delegate turns without view_entries, and exited workers with deactivated view_entries', () => {
    const db = createTestDb();
    try {
      const baseTs = 1_770_100_000_000;
      const insertActor = db.prepare(
        `INSERT INTO actors (id, kind, name, parent_id, status, updated_at) VALUES (?, ?, ?, ?, ?, ?)`,
      );
      const insertMsg = db.prepare(
        `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, token_count, cost_cents, created_at, meta)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
      );
      const insertView = db.prepare(
        `INSERT INTO view_entries (actor_id, entry_id, entry_kind, position, active, token_count, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );

      // Case A: agy-cli actor with active compact view_entry + legitimate post-compact agy-cli turn (new session ID + active view_entry)
      insertActor.run('root', 'root', 'Master', null, 'idle', baseTs);
      insertMsg.run('cmp:root:1', 'root', null, 'system', 'compact', 'c1', 300, baseTs + 100, '{}');
      insertView.run('root', 'cmp:root:1', 'compact', 1, 1, 300, baseTs + 100, baseTs + 100);
      insertMsg.run(
        'msg:root:agy1',
        'root',
        't-1',
        'assistant',
        'assistant',
        'agy post-compact ok',
        110,
        baseTs + 200,
        JSON.stringify({
          runtimeMode: 'agy-cli',
          agySessionId: 'sid-fresh-agy-2',
          timedOut: false,
          aborted: false,
          contextTokens: 28_400,
        }),
      );
      insertView.run('root', 'msg:root:agy1', 'assistant', 2, 1, 110, baseTs + 200, baseTs + 200);

      const rootSnap = queryActorStatusSnapshot(db, 'root', baseTs + 300, 4);
      assert.equal(rootSnap.contextWindowTokens, 28_400);
      assert.equal(rootSnap.isFreshPostCompactSession, false);
      assert.equal(rootSnap.activeEntries, 2);

      // Case B: delegate actor whose post-compact settled turn exists in messages_meta WITHOUT a view_entries row
      insertActor.run('proj-del', 'worker', 'DelegateProj', 'root', 'idle', baseTs);
      insertMsg.run('cmp:del:1', 'proj-del', null, 'system', 'compact', 'c1', 260, baseTs + 100, '{}');
      insertView.run('proj-del', 'cmp:del:1', 'compact', 5, 1, 260, baseTs + 100, baseTs + 100);
      insertMsg.run(
        'msg:del:no-ve',
        'proj-del',
        't-del-1',
        'assistant',
        'delegate',
        'delegate settled without view_entry',
        95,
        baseTs + 200,
        JSON.stringify({
          delegateProvider: 'codex',
          externalSessionId: 'codex-fresh-sid',
          usage: { contextTokens: 31_250 },
        }),
      );

      const delSnap = queryActorContextWatermark(db, 'proj-del');
      assert.equal(delSnap.contextWindowTokens, 31_250);
      assert.equal(delSnap.isFreshPostCompactSession, false);

      // Case C: exited worker where boundary.commit deactivated ALL view_entries (active = 0) on terminal status
      insertActor.run('worker-done', 'worker', 'WorkerDone', 'root', 'closed', baseTs);
      insertMsg.run('cmp:w:1', 'worker-done', null, 'system', 'compact', 'wc1', 200, baseTs + 100, '{}');
      insertView.run('worker-done', 'cmp:w:1', 'compact', 1, 0, 200, baseTs + 100, baseTs + 300);
      insertMsg.run(
        'msg:w:final',
        'worker-done',
        't-w-2',
        'assistant',
        'delegate',
        'final settled turn before exit',
        120,
        baseTs + 250,
        JSON.stringify({ contextTokens: 19_800 }),
      );
      insertView.run('worker-done', 'msg:w:final', 'assistant', 2, 0, 120, baseTs + 250, baseTs + 300);

      const workerSnap = queryActorContextWatermark(db, 'worker-done');
      assert.equal(workerSnap.contextWindowTokens, 19_800);
      assert.equal(workerSnap.activeEntries, 0);
      assert.equal(workerSnap.isFreshPostCompactSession, false);
    } finally {
      db.close();
    }
  });

  it('unifies post-compact sessionId lookup with pre-compact session reuse guard & view_entries active check, and keeps sessionResumable=false when sessionId=null', () => {
    const db = createTestDb();
    try {
      const baseTs = 1_700_000_000_000;
      db.prepare(
        `INSERT INTO actors (id, kind, name, parent_id, status, updated_at)
         VALUES ('w-guard', 'worker', 'w-guard', 'root', 'running', ?)`,
      ).run(baseTs);
      const insertMsg = db.prepare(
        `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, token_count, created_at, meta)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const insertView = db.prepare(
        `INSERT INTO view_entries (actor_id, entry_id, entry_kind, position, active, token_count, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );

      // Pre-compact turn with session 'sid-pre-1'
      insertMsg.run(
        'msg:pre:1',
        'w-guard',
        't-1',
        'assistant',
        'delegate',
        'pre turn',
        100,
        baseTs + 100,
        JSON.stringify({ contextTokens: 80_000, externalSessionId: 'sid-pre-1' }),
      );
      insertView.run('w-guard', 'msg:pre:1', 'assistant', 1, 0, 100, baseTs + 100, baseTs + 200);

      // Compact boundary at position 2 (active)
      insertMsg.run('cmp:1', 'w-guard', null, 'system', 'compact', 'handoff', 200, baseTs + 200, '{}');
      insertView.run('w-guard', 'cmp:1', 'compact', 2, 1, 200, baseTs + 200, baseTs + 200);

      // Stale post-compact message that reused pre-compact session 'sid-pre-1' -> MUST BE IGNORED
      insertMsg.run(
        'msg:stale-reuse',
        'w-guard',
        't-2',
        'assistant',
        'delegate',
        'reused pre-compact sid',
        100,
        baseTs + 300,
        JSON.stringify({ contextTokens: 90_000, externalSessionId: 'sid-pre-1' }),
      );
      insertView.run('w-guard', 'msg:stale-reuse', 'assistant', 3, 1, 100, baseTs + 300, baseTs + 300);

      // Inactive post-compact view entry with a new session 'sid-inactive' -> MUST BE IGNORED
      insertMsg.run(
        'msg:inactive',
        'w-guard',
        't-3',
        'assistant',
        'delegate',
        'deactivated post turn',
        100,
        baseTs + 400,
        JSON.stringify({ contextTokens: 12_000, externalSessionId: 'sid-inactive' }),
      );
      insertView.run('w-guard', 'msg:inactive', 'assistant', 4, 0, 100, baseTs + 400, baseTs + 450);

      const wmBefore = queryActorContextWatermark(db, 'w-guard');
      assert.equal(wmBefore.latestPostCompactSessionId, null);

      const actorRow = db.prepare(`SELECT * FROM actors WHERE id = 'w-guard'`).get() as Record<string, unknown>;
      const obsBefore = queryActorObservation(db, actorRow, { precomputedWatermark: wmBefore });
      assert.equal(obsBefore.liveness.processState, 'running');
      assert.equal(obsBefore.liveness.sessionId, null);
      assert.equal(obsBefore.liveness.sessionResumable, false, 'running actor with null sessionId MUST report sessionResumable=false');

      // Fresh active post-compact turn with brand-new session 'sid-post-fresh' -> ACCEPTED
      insertMsg.run(
        'msg:post:fresh',
        'w-guard',
        't-4',
        'assistant',
        'delegate',
        'fresh post turn',
        100,
        baseTs + 500,
        JSON.stringify({ contextTokens: 14_500, externalSessionId: 'sid-post-fresh' }),
      );
      insertView.run('w-guard', 'msg:post:fresh', 'assistant', 5, 1, 100, baseTs + 500, baseTs + 500);

      const wmAfter = queryActorContextWatermark(db, 'w-guard');
      assert.equal(wmAfter.latestPostCompactSessionId, 'sid-post-fresh');
      const obsAfter = queryActorObservation(db, actorRow, { precomputedWatermark: wmAfter });
      assert.equal(obsAfter.liveness.sessionId, 'sid-post-fresh');
      assert.equal(obsAfter.liveness.sessionResumable, true);
    } finally {
      db.close();
    }
  });

  it('applies model-window-clamped T100 across queryActorContextWatermark, queryActorObservation, queryActorObservationsBatch, and queryActorStatusSnapshot', () => {
    const db = createTestDb();
    try {
      const baseTs = 1_770_200_000_000;
      const insActor = db.prepare(
        `INSERT INTO actors (id, kind, name, parent_id, status, updated_at) VALUES (?, 'worker', ?, 'root', 'running', ?)`,
      );
      const insMsg = db.prepare(
        `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, token_count, cost_cents, created_at, meta)
         VALUES (?, ?, ?, 'assistant', 'assistant', 'step', 100, 0, ?, ?)`,
      );
      const insView = db.prepare(
        `INSERT INTO view_entries (actor_id, entry_id, entry_kind, position, active, token_count, created_at, updated_at)
         VALUES (?, ?, 'assistant', 1, 1, 100, ?, ?)`,
      );

      insActor.run('w_200k', 'W200k', baseTs);
      insMsg.run('m:200k', 'w_200k', 't-200k', baseTs + 100, JSON.stringify({ contextTokens: 160_000, contextWindowTokens: 200_000 }));
      insView.run('w_200k', 'm:200k', baseTs + 100, baseTs + 100);

      insActor.run('w_128k', 'W128k', baseTs);
      insMsg.run('m:128k', 'w_128k', 't-128k', baseTs + 100, JSON.stringify({ contextTokens: 102_000, contextWindowTokens: 128_000 }));
      insView.run('w_128k', 'm:128k', baseTs + 100, baseTs + 100);

      const expected200 = resolveCompactThresholds({ contextWindowTokens: 200_000, compactAtTokens: 200_000 }).auto100Tokens;
      const expected128 = resolveCompactThresholds({ contextWindowTokens: 128_000, compactAtTokens: 200_000 }).auto100Tokens;
      assert.equal(expected200, 157_232);
      assert.equal(expected128, 85_232);

      const wm200 = queryActorContextWatermark(db, 'w_200k', 200_000);
      assert.equal(wm200.contextWindowTokens, 160_000);
      assert.equal(wm200.compactAtTokens, 157_232);
      assert.equal(wm200.contextUtilizationPct, 101.8);
      assert.match(formatActorContextSummary(wm200), /160,000 \/ 157,232 tokens \(101\.8%/);

      const wm128 = queryActorContextWatermark(db, 'w_128k', 200_000);
      assert.equal(wm128.contextWindowTokens, 102_000);
      assert.equal(wm128.compactAtTokens, 85_232);
      assert.equal(wm128.contextUtilizationPct, 119.7);

      const rows = db.prepare(`SELECT * FROM actors WHERE id IN ('w_200k', 'w_128k')`).all() as Array<Record<string, unknown>>;
      const batch = queryActorObservationsBatch(db, rows, { compactAtOpts: 200_000, probeGitStatus: false });
      assert.equal(batch.get('w_200k')?.context.cap, 157_232);
      assert.equal(batch.get('w_200k')?.context.utilizationPct, 101.8);
      assert.equal(batch.get('w_200k')?.context.ctx, '160000/157232');
      assert.equal(batch.get('w_128k')?.context.cap, 85_232);
      assert.equal(batch.get('w_128k')?.context.utilizationPct, 119.7);
      assert.equal(batch.get('w_128k')?.context.ctx, '102000/85232');

      const obs128 = queryActorObservation(db, rows.find((r) => r.id === 'w_128k')!, { compactAtOpts: 200_000 });
      assert.equal(obs128.context.cap, 85_232);
      assert.equal(obs128.context.utilizationPct, 119.7);

      const status200 = queryActorStatusSnapshot(db, 'w_200k', baseTs + 200, 4, 200_000);
      assert.equal(status200.compactAtTokens, 157_232);
      assert.equal(status200.contextUtilizationPct, 101.8);
    } finally {
      db.close();
    }
  });

  it('queryActorContextWatermark, queryActorObservation, and queryActorObservationsBatch surface fresh live-context-telemetry mid-turn (including Turn 1)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i5352-store-wm-'));
    const dbPath = path.join(dir, 'state.db');
    const db = new DatabaseSync(dbPath);
    resetLiveActorContextTelemetryMemoryForTests();
    try {
      db.exec(`
        CREATE TABLE actors (
          id TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL,
          parent_id TEXT, project_id TEXT, status TEXT NOT NULL DEFAULT 'idle',
          model TEXT, work_dir TEXT, budget_cents INTEGER NOT NULL DEFAULT -1,
          spent_cents INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL
        );
        CREATE TABLE messages_meta (
          id TEXT PRIMARY KEY, actor_id TEXT NOT NULL, turn_id TEXT,
          role TEXT NOT NULL, kind TEXT NOT NULL, summary TEXT NOT NULL DEFAULT '',
          trace_id TEXT, token_count INTEGER NOT NULL DEFAULT 0,
          cost_cents INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL,
          meta TEXT NOT NULL DEFAULT '{}'
        );
        CREATE TABLE view_entries (
          id INTEGER PRIMARY KEY AUTOINCREMENT, actor_id TEXT NOT NULL,
          entry_id TEXT NOT NULL, entry_kind TEXT NOT NULL, position INTEGER NOT NULL,
          active INTEGER NOT NULL DEFAULT 1, token_count INTEGER NOT NULL DEFAULT 0,
          trace_id TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
        );
      `);
      const now = Date.now();
      db.prepare(`INSERT INTO actors (id, kind, name, parent_id, status, updated_at) VALUES ('w-running-live', 'worker', 'Live', 'root', 'running', ?)`).run(now);

      recordLiveActorContextTelemetry({
        actorId: 'w-running-live',
        dbPath,
        contextTokens: 88_500,
        contextWindowTokens: 200_000,
        compactBoundary: 'genesis',
        turnId: 'turn-live-1',
        nowMs: now,
        env: {},
      });
      await flushLiveActorContextTelemetry();
      // Reset memory to prove disk sidecar is read cross-process too
      resetLiveActorContextTelemetryMemoryForTests();

      const wm = queryActorContextWatermark(db, 'w-running-live', { dbPath, env: {} });
      assert.equal(wm.contextWindowTokens, 88_500);
      assert.equal(wm.compactAtTokens, 157_232);
      assert.equal(wm.contextUtilizationPct, Math.round((88_500 / 157_232) * 1000) / 10);

      const row = db.prepare(`SELECT * FROM actors WHERE id = 'w-running-live'`).get() as Record<string, unknown>;
      const obs = queryActorObservation(db, row, { compactAtOpts: { dbPath, env: {} }, nowMs: now });
      assert.equal(obs.context.used, 88_500);
      assert.equal(obs.context.cap, 157_232);
      assert.equal(obs.context.ctx, '88500/157232');

      const batch = queryActorObservationsBatch(db, [row], { compactAtOpts: { dbPath, env: {} }, nowMs: now, probeGitStatus: false });
      assert.equal(batch.get('w-running-live')?.context.used, 88_500);
      assert.equal(batch.get('w-running-live')?.context.cap, 157_232);

      // Once a newer compact boundary exists, pre-compact live telemetry must be ignored
      db.prepare(
        `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, token_count, cost_cents, created_at, meta)
         VALUES ('cmp:live:1', 'w-running-live', NULL, 'system', 'compact', 'handoff', 200, 0, ?, '{}')`,
      ).run(now + 100);
      const afterCompact = queryActorContextWatermark(db, 'w-running-live', { dbPath, env: {} });
      assert.equal(afterCompact.contextWindowTokens, null);
      assert.equal(afterCompact.isFreshPostCompactSession, true);

      clearLiveActorContextTelemetry({ actorId: 'w-running-live', dbPath, turnId: 'turn-live-1', env: {} });
      await flushLiveActorContextTelemetry();
    } finally {
      resetLiveActorContextTelemetryMemoryForTests();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('retains post-compact handoff baseline tokens in actor observations while keeping fresh post-compact watermark null, then prefers real post-compact usage once reported', () => {
    const db = createTestDb();
    try {
      const baseTs = 1_770_200_000_000;
      db.prepare(`INSERT INTO actors (id, kind, name, status, model, updated_at) VALUES (?, 'worker', 'CompactedWorker', 'idle', 'codex/gpt-5.4', ?)`).run(
        'w-compact-base',
        baseTs,
      );
      db.prepare(
        `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, token_count, cost_cents, created_at, meta)
         VALUES ('cmp:base:1', 'w-compact-base', NULL, 'system', 'compact', 'handoff summary', 12400, 0, ?, ?)`,
      ).run(baseTs + 100, JSON.stringify({ compact: true, content: 'handoff summary' }));
      db.prepare(
        `INSERT INTO view_entries (actor_id, entry_id, entry_kind, position, active, token_count, created_at, updated_at)
         VALUES ('w-compact-base', 'cmp:base:1', 'compact', 1, 1, 12400, ?, ?)`,
      ).run(baseTs + 100, baseTs + 100);

      // 1. Positive: fresh post-compact watermark stays null/fresh, while observation & batch observation
      //    surface the 12,400-token handoff baseline instead of dropping to 0 / null.
      const wm = queryActorContextWatermark(db, 'w-compact-base');
      assert.equal(wm.compactCount, 1);
      assert.equal(wm.contextWindowTokens, null);
      assert.equal(wm.isFreshPostCompactSession, true);
      assert.equal(wm.viewTokens, 12_400);

      const actorRow = db.prepare(`SELECT * FROM actors WHERE id = 'w-compact-base'`).get() as Record<string, unknown>;
      const obs = queryActorObservation(db, actorRow, { nowMs: baseTs + 200 });
      assert.equal(obs.context.used, 12_400);
      assert.ok((obs.context.utilizationPct ?? 0) > 0);
      assert.ok(obs.context.ctx.startsWith('12400/'));

      const batchObs = queryActorObservationsBatch(db, [actorRow], { nowMs: baseTs + 200, probeGitStatus: false });
      assert.equal(batchObs.get('w-compact-base')?.context.used, 12_400);

      // 2. Negative: once a real post-compact turn reports actual contextTokens, real usage takes precedence.
      db.prepare(
        `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, token_count, cost_cents, created_at, meta)
         VALUES ('msg:post:real', 'w-compact-base', 't-post-1', 'assistant', 'assistant', 'next step', 300, 0, ?, ?)`,
      ).run(baseTs + 500, JSON.stringify({ codexThreadId: 'fresh-post-compact-thread', contextTokens: 48_500 }));
      db.prepare(
        `INSERT INTO view_entries (actor_id, entry_id, entry_kind, position, active, token_count, created_at, updated_at)
         VALUES ('w-compact-base', 'msg:post:real', 'assistant', 2, 1, 300, ?, ?)`,
      ).run(baseTs + 500, baseTs + 500);

      const wmAfter = queryActorContextWatermark(db, 'w-compact-base');
      assert.equal(wmAfter.contextWindowTokens, 48_500);
      assert.equal(wmAfter.isFreshPostCompactSession, false);
      const obsAfter = queryActorObservation(db, actorRow, { nowMs: baseTs + 600 });
      assert.equal(obsAfter.context.used, 48_500);
    } finally {
      db.close();
    }
  });
});

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { openKernelDb, RetentionGc } from '../src/index.ts';
import {
} from '../src/store/retention-gc-config.ts';
import { evaluateFrictionDigest } from '../src/protocol/handlers/friction-digest.ts';
import {
  createWriteDeltaState,
  scanGlobalMessageMetaHeaders,
  scanInvariantSignalRows,
  syncMessagesMetaRowCache,
} from '../src/protocol/handlers/diagnostics-invariants-cache.ts';
import type { KernelHandlerContext } from '../src/protocol/handlers/handler-context.ts';
import { execSystemDiagnostics } from '../src/protocol/handlers/system-diagnostics.ts';
import { makeTmpDir } from './helpers.ts';
import { makeDiagCtx } from './helpers/kernel.ts';

const LINUX_SHM_DIR = '/dev/shm';
const MIN_BENCH_SHM_FREE_BYTES = BigInt(256 * 1024 * 1024); // 256 MiB

interface BenchTmpDirProbeDeps {
  platform?: NodeJS.Platform;
  shmDir?: string;
  fallbackTmpDir?: () => string;
  existsSync?: (p: string) => boolean;
  accessSync?: (p: string, mode?: number) => void;
  statfsSync?: (p: string) => { bsize: number; bavail: number; frsize?: number };
}

function resolveBenchTmpBaseDir(deps: BenchTmpDirProbeDeps = {}): string {
  const platform = deps.platform ?? process.platform;
  const shmDir = deps.shmDir ?? LINUX_SHM_DIR;
  const fallbackTmpDir = deps.fallbackTmpDir ?? os.tmpdir;
  if (platform === 'linux') {
    try {
      const existsFn = deps.existsSync ?? fs.existsSync;
      const accessFn = deps.accessSync ?? fs.accessSync;
      const statfsFn = deps.statfsSync ?? fs.statfsSync;
      if (existsFn(shmDir)) {
        accessFn(shmDir, fs.constants.W_OK);
        const st = statfsFn(shmDir);
        const frsize = 'frsize' in st ? st.frsize : undefined;
        const blockBytes = typeof frsize === 'number' && frsize > 0 ? frsize : st.bsize;
        if (blockBytes > 0 && st.bavail > 0) {
          const freeBytes = BigInt(Math.trunc(st.bavail)) * BigInt(Math.trunc(blockBytes));
          if (freeBytes >= MIN_BENCH_SHM_FREE_BYTES) {
            return shmDir;
          }
        }
      }
    } catch {
      // Fall back cleanly to os.tmpdir() when /dev/shm is absent, non-writable, or restricted.
    }
  }
  return fallbackTmpDir();
}

function makeBenchTmpDir(prefix: string): string {
  const baseDir = resolveBenchTmpBaseDir();
  try {
    return fs.mkdtempSync(path.join(baseDir, prefix));
  } catch (err) {
    const fallbackDir = os.tmpdir();
    if (baseDir !== fallbackDir) {
      return fs.mkdtempSync(path.join(fallbackDir, prefix));
    }
    throw err;
  }
}

function median(values: readonly number[]): number {
  assert.ok(values.length > 0, 'median requires at least one sample');
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

describe('TEMP mutation tracker, 20k live-turn <15ms budget, idle worker retention & views>100k precision', () => {
  it('verifies all 10+ mutation cases in syncMessagesMetaRowCache with zero main schema changes', () => {
    const dir = makeTmpDir('i3613-mut-matrix-');
    const dbPath = path.join(dir, 'state.db');
    const db = openKernelDb(dbPath);
    const now = 1_900_000_000_000;
    try {
      const mainSchemaBefore = db.raw
        .prepare(`SELECT type, name FROM main.sqlite_master ORDER BY type, name`)
        .all();

      db.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, parent_id, project_id, status, updated_at)
           VALUES ('root', 'root', 'Root', NULL, NULL, 'idle', ?),
                  ('w1', 'worker', 'W1', 'root', NULL, 'idle', ?)`,
        )
        .run(now, now);
      const insMsg = db.raw.prepare(
        `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta)
         VALUES (?, 'w1', 'assistant', 'assistant', 'ok', ?, ?)`,
      );
      const metaA = JSON.stringify({ usage: { inputTokens: 100, contextTokens: 1000 }, tag: 'AAAA' });
      const metaB = JSON.stringify({ usage: { inputTokens: 100, contextTokens: 0 }, tag: 'BBBBBBB' });
      assert.equal(Buffer.byteLength(metaA, 'utf8'), Buffer.byteLength(metaB, 'utf8'));

      insMsg.run('m1', now - 30_000, metaA);
      insMsg.run('m2', now - 20_000, metaA);

      const state = createWriteDeltaState();
      const rowCache = new Map<number, string>([[1, 'cached-1'], [2, 'cached-2']]);

      // Initial cold sync
      assert.equal(syncMessagesMetaRowCache(db.raw, state, rowCache).kind, 'invalidated');
      assert.equal(state.mutTrackerActive, true);
      rowCache.set(1, 'cached-1');
      rowCache.set(2, 'cached-2');

      // Zero schema change on main DB!
      const mainSchemaAfter = db.raw
        .prepare(`SELECT type, name FROM main.sqlite_master ORDER BY type, name`)
        .all();
      assert.deepEqual(mainSchemaAfter, mainSchemaBefore, 'TEMP tracker must NEVER modify main.sqlite_master');

      // (a) Cross-table writes across inbox, actors, sync_actions, view_entries, issues -> 'unchanged'
      db.raw
        .prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, payload, deliver_at, created_at) VALUES ('root', 'w1', 'message', '{}', ?, ?)`)
        .run(now, now);
      db.raw.prepare(`UPDATE actors SET updated_at = ? WHERE id = 'w1'`).run(now + 1);
      db.appendSyncAction('actor', 'w1', 'upsert', { ok: true }, now + 2);
      db.raw
        .prepare(`INSERT INTO view_entries (actor_id, entry_id, entry_kind, position, active, token_count, created_at, updated_at) VALUES ('w1', 've1', 'msg', 1, 1, 500, ?, ?)`)
        .run(now, now);
      db.raw
        .prepare(`INSERT INTO issues (id, num, title, status, priority, created_at, updated_at) VALUES ('I900', 900, 'T', 'todo', 1, ?, ?)`)
        .run(now, now);
      const resA = syncMessagesMetaRowCache(db.raw, state, rowCache);
      assert.equal(resA.kind, 'unchanged', '(a) cross-table writes must return unchanged');
      assert.equal(rowCache.size, 2, '(a) rowCache must NOT be cleared on cross-table writes');

      // (b) Mixed turn transaction (INSERT messages_meta + UPDATE actors + INSERT sync_actions + UPDATE inbox) -> 'appended'
      db.inTransaction(() => {
        insMsg.run('m3', now - 10_000, metaA);
        db.raw.prepare(`UPDATE actors SET updated_at = ? WHERE id = 'w1'`).run(now + 10);
        db.appendSyncAction('message', 'm3', 'upsert', {}, now + 10);
        db.raw.prepare(`UPDATE inbox SET drained_at = ? WHERE target_actor_id = 'root'`).run(now + 10);
      });
      const resB = syncMessagesMetaRowCache(db.raw, state, rowCache);
      assert.equal(resB.kind, 'appended', '(b) mixed turn tx must return appended');
      if (resB.kind === 'appended') {
        assert.equal(resB.prevMaxRowid, 2);
        assert.equal(resB.newCount, 1);
      }
      assert.equal(rowCache.size, 2, '(b) existing rowCache entries survive mixed append');

      // (c) Same-byte-length UPDATE messages_meta SET meta = ... -> 'invalidated'
      db.raw.prepare(`UPDATE messages_meta SET meta = ? WHERE id = 'm1'`).run(metaB);
      const resC = syncMessagesMetaRowCache(db.raw, state, rowCache);
      assert.equal(resC.kind, 'invalidated', '(c) same-byte-length UPDATE must invalidate');
      assert.equal(rowCache.size, 0);
      rowCache.set(1, 'reloaded');

      // (d) DELETE FROM messages_meta -> 'invalidated'
      db.raw.prepare(`DELETE FROM messages_meta WHERE id = 'm2'`).run();
      const resD = syncMessagesMetaRowCache(db.raw, state, rowCache);
      assert.equal(resD.kind, 'invalidated', '(d) DELETE must invalidate');
      assert.equal(rowCache.size, 0);
      rowCache.set(1, 'reloaded');

      // (e1) INSERT OR REPLACE with PRAGMA recursive_triggers = OFF (auto rowid & explicit same rowid) -> 'invalidated'
      db.raw.exec(`PRAGMA recursive_triggers = OFF;`);
      db.raw
        .prepare(`INSERT OR REPLACE INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta) VALUES ('m3', 'w1', 'assistant', 'assistant', 'rep1', ?, ?)`)
        .run(now - 5_000, metaB);
      assert.equal(
        syncMessagesMetaRowCache(db.raw, state, rowCache).kind,
        'invalidated',
        '(e1) INSERT OR REPLACE (rec=OFF, auto rowid) must invalidate',
      );
      rowCache.set(1, 'reloaded');
      db.raw
        .prepare(`INSERT OR REPLACE INTO messages_meta (rowid, id, actor_id, role, kind, summary, created_at, meta) VALUES (1, 'm1', 'w1', 'assistant', 'assistant', 'rep-same-rid', ?, ?)`)
        .run(now - 4_000, metaA);
      assert.equal(
        syncMessagesMetaRowCache(db.raw, state, rowCache).kind,
        'invalidated',
        '(e1b) INSERT OR REPLACE (rec=OFF, explicit same rowid) must invalidate',
      );
      rowCache.set(1, 'reloaded');

      // (e2) INSERT OR REPLACE with PRAGMA recursive_triggers = ON -> 'invalidated'
      db.raw.exec(`PRAGMA recursive_triggers = ON;`);
      db.raw
        .prepare(`INSERT OR REPLACE INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta) VALUES ('m3', 'w1', 'assistant', 'assistant', 'rep2', ?, ?)`)
        .run(now - 3_000, metaA);
      assert.equal(
        syncMessagesMetaRowCache(db.raw, state, rowCache).kind,
        'invalidated',
        '(e2) INSERT OR REPLACE (rec=ON) must invalidate',
      );
      db.raw.exec(`PRAGMA recursive_triggers = OFF;`);
      rowCache.set(1, 'reloaded');

      // (f) Manual gap-fill INSERT INTO messages_meta(rowid, ...) with rowid <= lastMaxRowid -> 'invalidated'
      // rowid=2 was deleted in (d), while lastMaxRowid >= 3
      db.raw
        .prepare(`INSERT INTO messages_meta (rowid, id, actor_id, role, kind, summary, created_at, meta) VALUES (2, 'm2-gap', 'w1', 'assistant', 'assistant', 'gap', ?, ?)`)
        .run(now - 2_000, metaB);
      assert.equal(
        syncMessagesMetaRowCache(db.raw, state, rowCache).kind,
        'invalidated',
        '(f) manual gap-fill INSERT with rowid <= lastMaxRowid must invalidate',
      );
      rowCache.set(1, 'reloaded');

      // (g1) BEGIN ... UPDATE messages_meta ... ROLLBACK (read after rollback -> unchanged & coherent)
      db.raw.exec(`BEGIN;`);
      db.raw.prepare(`UPDATE messages_meta SET meta = ? WHERE id = 'm1'`).run(metaB);
      db.raw.exec(`ROLLBACK;`);
      assert.equal(
        syncMessagesMetaRowCache(db.raw, state, rowCache).kind,
        'unchanged',
        '(g1) rolled-back UPDATE before sync leaves state coherent & unchanged',
      );
      assert.equal(rowCache.size, 1);

      // (g2) BEGIN ... UPDATE ... sync mid-tx (invalidated + inTransaction) ... ROLLBACK ... sync after rollback (invalidated!)
      db.raw.exec(`BEGIN;`);
      db.raw.prepare(`UPDATE messages_meta SET meta = ? WHERE id = 'm1'`).run(metaB);
      const midTxRes = syncMessagesMetaRowCache(db.raw, state, rowCache);
      assert.equal(midTxRes.kind, 'invalidated', '(g2) mid-tx UPDATE invalidates');
      assert.equal(midTxRes.inTransaction, true, '(g2) mid-tx flags inTransaction');
      assert.equal(state.initialized, false, '(g2) mid-tx resets state.initialized');
      rowCache.set(1, 'uncommitted');
      db.raw.exec(`ROLLBACK;`);
      assert.equal(
        syncMessagesMetaRowCache(db.raw, state, rowCache).kind,
        'invalidated',
        '(g2) first post-ROLLBACK sync re-initializes from committed DB state',
      );
      assert.equal(rowCache.size, 0);
      rowCache.set(1, 'committed');

      // (h) External second DatabaseSync connection write (data_version bump) -> 'invalidated'
      const extDb = new DatabaseSync(dbPath);
      try {
        extDb
          .prepare(`INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta) VALUES ('m-ext', 'w1', 'assistant', 'assistant', 'ext', ?, ?)`)
          .run(now - 1_000, metaB);
      } finally {
        extDb.close();
      }
      assert.equal(
        syncMessagesMetaRowCache(db.raw, state, rowCache).kind,
        'invalidated',
        '(h) external connection write must invalidate via data_version',
      );
      assert.equal(rowCache.size, 0);

      // (i) Read-only DatabaseSync ({ readOnly: true }) AND PRAGMA query_only = 1 -> graceful fallback
      const roDb = new DatabaseSync(dbPath, { readOnly: true });
      const qoDb = new DatabaseSync(dbPath);
      qoDb.exec(`PRAGMA query_only = 1;`);
      try {
        const roState = createWriteDeltaState();
        assert.equal(syncMessagesMetaRowCache(roDb, roState).kind, 'invalidated');
        assert.equal(syncMessagesMetaRowCache(roDb, roState).kind, 'unchanged');

        const qoState = createWriteDeltaState();
        assert.equal(syncMessagesMetaRowCache(qoDb, qoState).kind, 'invalidated');
        assert.equal(qoState.mutTrackerActive, false, 'PRAGMA query_only=1 falls back gracefully without TEMP table');
        assert.equal(syncMessagesMetaRowCache(qoDb, qoState).kind, 'unchanged');

        // External write invalidates both read-only connections
        db.raw
          .prepare(`INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta) VALUES ('m-ext2', 'w1', 'assistant', 'assistant', 'ext2', ?, ?)`)
          .run(now, metaA);
        assert.equal(syncMessagesMetaRowCache(roDb, roState).kind, 'invalidated');
        assert.equal(syncMessagesMetaRowCache(qoDb, qoState).kind, 'invalidated');
      } finally {
        roDb.close();
        qoDb.close();
      }

      // (j) Bare DB lacking messages_meta initially, created later -> lazy install succeeds once table exists
      const bareDb = new DatabaseSync(':memory:');
      try {
        assert.equal(scanGlobalMessageMetaHeaders(bareDb, 10), null);
        bareDb.exec(`CREATE TABLE messages_meta (id TEXT PRIMARY KEY, actor_id TEXT, role TEXT, kind TEXT, summary TEXT, created_at INTEGER, meta TEXT);`);
        bareDb.prepare(`INSERT INTO messages_meta VALUES ('b1', 'w1', 'assistant', 'assistant', 'ok', ?, '{}')`).run(now);
        const hdrs = scanGlobalMessageMetaHeaders(bareDb, 10);
        assert.ok(hdrs && hdrs.length === 1);
        const bareState = createWriteDeltaState();
        assert.equal(syncMessagesMetaRowCache(bareDb, bareState).kind, 'invalidated');
        assert.equal(bareState.mutTrackerActive, true, 'lazy install must succeed once messages_meta is created');
      } finally {
        bareDb.close();
      }
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps system.diagnostics selfAudit.evalLatencyMs < 15ms under continuous live mixed turn writes on 20,000-row fixture', async () => {
    const tmpDir = makeBenchTmpDir('i3613-bench-20k-');
    let openedDb: ReturnType<typeof openKernelDb> | undefined;
    try {
      const db = openKernelDb(path.join(tmpDir, 'state.db'));
      openedDb = db;
      const now = Date.now();
      db.inTransaction(() => {
        const insActor = db.raw.prepare(
          `INSERT INTO actors (id, kind, name, parent_id, project_id, status, updated_at) VALUES (?, ?, ?, ?, ?, 'idle', ?)`,
        );
        insActor.run('root', 'root', 'Root', null, null, now);
        for (let i = 0; i < 12; i += 1) {
          insActor.run(`w-${i}`, 'worker', `W${i}`, 'root', 'root', now);
        }
        const insMsg = db.raw.prepare(
          `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, created_at, meta) VALUES (?, ?, ?, ?, ?, 'ok', ?, ?)`,
        );
        const pad4k = 'x'.repeat(4_000);
        const pad8k = 'y'.repeat(8_000);
        const clean4k = JSON.stringify({ usage: { inputTokens: 300, contextTokens: 4_000 }, pad: pad4k });
        const clean8k = JSON.stringify({ usage: { inputTokens: 350, contextTokens: 6_000 }, pad: pad8k });
        const frictionMeta = JSON.stringify({
          usage: { inputTokens: 300, contextTokens: 5_000 },
          pad: pad4k,
          stepFriction: {
            v: 1, sqlCalls: 2, sqlErrors: 0, schemaDiscovery: 0, burstCount: 0, maxBurstLen: 0,
            tables: ['inbox'], ctxErrors: [], toolErrors: [],
          },
        });
        for (let i = 0; i < 20_000; i += 1) {
          const actorId = `w-${i % 12}`;
          const ts = now - (20_000 - i) * 500;
          const meta = i >= 19_990 && i < 19_995 ? frictionMeta : i % 2 === 0 ? clean4k : clean8k;
          insMsg.run(`m-${i}`, actorId, `t-${i}`, 'assistant', i % 3 === 0 ? 'delegate' : 'assistant', ts, meta);
        }
      });

      const ctx = makeDiagCtx(db);
      // Cold warmup
      const cold = await execSystemDiagnostics(ctx, { actorId: 'root', refresh: true, probeGateway: false, probeExecd: false });
      assert.equal(cold.selfAudit.frictionDigest.ctxSql.totalCalls, 10);

      // Pure cross-table writes (inbox + actors + sync_actions) -> ZERO cache wipe, <15ms steady-state eval
      const EVAL_STEADY_BUDGET_MS = 15;
      const EVAL_HARD_CEILING_MS = 60;
      const WALL_STEADY_BUDGET_MS = 30;
      const WALL_HARD_CEILING_MS = 120;
      const crossTableEvalLatencies: number[] = [];
      for (let step = 1; step <= 3; step += 1) {
        db.inTransaction(() => {
          db.raw.prepare(`UPDATE actors SET updated_at = ? WHERE id = 'w-0'`).run(now + step * 100);
          db.appendSyncAction('actor', 'w-0', 'upsert', { step }, now + step * 100);
          db.raw
            .prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, payload, deliver_at, created_at) VALUES ('w-0', 'root', 'message', '{"text":"go"}', ?, ?)`)
            .run(now + step * 100, now + step * 100);
        });
        const afterCrossTable = await execSystemDiagnostics(ctx, { actorId: 'root', refresh: true, probeGateway: false, probeExecd: false });
        assert.equal(afterCrossTable.selfAudit.frictionDigest.ctxSql.totalCalls, 10);
        assert.ok(
          afterCrossTable.selfAudit.evalLatencyMs < EVAL_HARD_CEILING_MS,
          `cross-table step ${step}: in-worker selfAudit.evalLatencyMs exceeded hard ceiling ${EVAL_HARD_CEILING_MS}ms on 20k fixture (eval=${afterCrossTable.selfAudit.evalLatencyMs}ms)`,
        );
        crossTableEvalLatencies.push(afterCrossTable.selfAudit.evalLatencyMs);
      }
      const crossTableMedianEvalMs = median(crossTableEvalLatencies);
      assert.ok(
        crossTableMedianEvalMs < EVAL_STEADY_BUDGET_MS,
        `expected steady-state median selfAudit.evalLatencyMs < ${EVAL_STEADY_BUDGET_MS}ms after cross-table writes on 20k fixture, got median=${crossTableMedianEvalMs.toFixed(2)}ms samples=${JSON.stringify(crossTableEvalLatencies)}`,
      );

      // Continuous live mixed turns: INSERT messages_meta + UPDATE actors + INSERT sync_actions + UPDATE inbox
      const insLive = db.raw.prepare(
        `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, created_at, meta) VALUES (?, 'w-1', ?, 'assistant', 'assistant', 'live', ?, ?)`,
      );
      const writeMixedLiveTurn = (turnIdx: number, zeroContextTokens: boolean): void => {
        const ts = now + (turnIdx + 1) * 1000;
        const liveMeta = JSON.stringify({
          usage: { inputTokens: 250, contextTokens: zeroContextTokens ? 0 : 4_000 },
          stepFriction: {
            v: 1, sqlCalls: 1, sqlErrors: 0, schemaDiscovery: 0, burstCount: 0, maxBurstLen: 0,
            tables: ['actors'], ctxErrors: [], toolErrors: [],
          },
          pad: 'z'.repeat(4_000),
        });
        db.inTransaction(() => {
          insLive.run(`m-live-${turnIdx}`, `t-live-${turnIdx}`, ts, liveMeta);
          db.raw.prepare(`UPDATE actors SET updated_at = ? WHERE id = 'w-1'`).run(ts);
          db.appendSyncAction('message', `m-live-${turnIdx}`, 'upsert', {}, ts);
          db.raw.prepare(`UPDATE inbox SET drained_at = ? WHERE target_actor_id = 'w-0'`).run(ts);
        });
      };

      // Warm up the append-delta prepared statements and JIT path once before steady-state timing.
      writeMixedLiveTurn(0, false);
      const appendWarmup = await execSystemDiagnostics(ctx, { actorId: 'root', refresh: true, probeGateway: false, probeExecd: false });
      assert.equal(appendWarmup.selfAudit.frictionDigest.ctxSql.totalCalls, 11);
      assert.equal(
        appendWarmup.selfAudit.invariants.checks.find((c) => c.law === 'telemetry_conservation')!.count,
        0,
      );

      const liveEvalLatencies: number[] = [];
      const postViolationEvalLatencies: number[] = [];
      const liveWallLatencies: number[] = [];
      for (let turn = 1; turn <= 8; turn += 1) {
        writeMixedLiveTurn(turn, turn === 4);
        const t0 = performance.now();
        const res = await execSystemDiagnostics(ctx, { actorId: 'root', refresh: true, probeGateway: false, probeExecd: false });
        const wallMs = performance.now() - t0;
        const evalMs = res.selfAudit.evalLatencyMs;
        liveEvalLatencies.push(evalMs);
        if (turn >= 5) postViolationEvalLatencies.push(evalMs);
        liveWallLatencies.push(wallMs);
        assert.equal(res.selfAudit.frictionDigest.ctxSql.totalCalls, 11 + turn);
        assert.equal(
          res.selfAudit.invariants.checks.find((c) => c.law === 'telemetry_conservation')!.count,
          turn >= 4 ? 1 : 0,
        );
        assert.ok(
          evalMs < EVAL_HARD_CEILING_MS,
          `turn ${turn}: in-worker selfAudit.evalLatencyMs exceeded hard ceiling ${EVAL_HARD_CEILING_MS}ms on 20k fixture (eval=${evalMs}ms; end-to-end wall=${wallMs.toFixed(2)}ms)`,
        );
        assert.ok(
          wallMs < WALL_HARD_CEILING_MS,
          `turn ${turn}: end-to-end execSystemDiagnostics wallMs (cross-thread IPC + eval) exceeded hard ceiling ${WALL_HARD_CEILING_MS}ms on 20k fixture (wall=${wallMs.toFixed(2)}ms; eval=${evalMs}ms)`,
        );
      }

      // Sanity check signals parity with fresh DB handle
      const freshSignals = scanInvariantSignalRows(db.raw, '', 'root', true, now - 7 * 86_400_000, 5_000);
      assert.ok(freshSignals && freshSignals.length === 1);

      // Independent steady-state gates: enforce <15ms in-worker eval budget separately from cross-thread IPC wall budget.
      const medianEvalMs = median(liveEvalLatencies);
      const medianPostViolationEvalMs = median(postViolationEvalLatencies);
      const medianWallMs = median(liveWallLatencies);
      assert.ok(
        medianEvalMs < EVAL_STEADY_BUDGET_MS,
        `expected steady-state median selfAudit.evalLatencyMs < ${EVAL_STEADY_BUDGET_MS}ms on 20k fixture, got median=${medianEvalMs.toFixed(2)}ms samples=${JSON.stringify(liveEvalLatencies)}`,
      );
      assert.ok(
        medianPostViolationEvalMs < EVAL_STEADY_BUDGET_MS,
        `expected post-violation steady-state median selfAudit.evalLatencyMs < ${EVAL_STEADY_BUDGET_MS}ms (with retained invariant signals), got median=${medianPostViolationEvalMs.toFixed(2)}ms samples=${JSON.stringify(postViolationEvalLatencies)}`,
      );
      assert.ok(
        medianWallMs < WALL_STEADY_BUDGET_MS,
        `expected steady-state median end-to-end wallMs (cross-thread IPC + eval) < ${WALL_STEADY_BUDGET_MS}ms on 20k fixture, got median=${medianWallMs.toFixed(2)}ms evalMedian=${medianEvalMs.toFixed(2)}ms wallSamples=${JSON.stringify(liveWallLatencies.map((v) => Number(v.toFixed(2))))}`,
      );
    } finally {
      try {
        openedDb?.close();
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    }
  });

  it('prefers Linux /dev/shm tmpfs when writable with >= 256 MiB free space and falls back cleanly otherwise', () => {
    const fallback = () => '/fallback/tmp';
    assert.equal(
      resolveBenchTmpBaseDir({
        platform: 'linux',
        shmDir: '/dev/shm',
        fallbackTmpDir: fallback,
        existsSync: () => true,
        accessSync: () => {},
        statfsSync: () => ({ bsize: 4096, bavail: 65_536 }), // exactly 256 MiB
      }),
      '/dev/shm',
    );
    assert.equal(
      resolveBenchTmpBaseDir({
        platform: 'linux',
        shmDir: '/dev/shm',
        fallbackTmpDir: fallback,
        existsSync: () => true,
        accessSync: () => {},
        statfsSync: () => ({ bsize: 4096, bavail: 65_535 }), // < 256 MiB
      }),
      '/fallback/tmp',
    );
    assert.equal(
      resolveBenchTmpBaseDir({
        platform: 'linux',
        shmDir: '/dev/shm',
        fallbackTmpDir: fallback,
        existsSync: () => true,
        accessSync: () => {
          throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
        },
        statfsSync: () => ({ bsize: 4096, bavail: 1_000_000 }),
      }),
      '/fallback/tmp',
    );
    assert.equal(
      resolveBenchTmpBaseDir({
        platform: 'linux',
        shmDir: '/dev/shm',
        fallbackTmpDir: fallback,
        existsSync: () => false,
        accessSync: () => {},
        statfsSync: () => ({ bsize: 4096, bavail: 1_000_000 }),
      }),
      '/fallback/tmp',
    );
    assert.equal(
      resolveBenchTmpBaseDir({
        platform: 'darwin',
        shmDir: '/dev/shm',
        fallbackTmpDir: fallback,
        existsSync: () => true,
        accessSync: () => {},
        statfsSync: () => ({ bsize: 4096, bavail: 1_000_000 }),
      }),
      '/fallback/tmp',
    );
  });

  it('retains workers and filters completed idle workers from largeActiveViews & activeViewsGt100k', async () => {

    const dir = makeTmpDir('i3613-gc-and-views-');
    const db = openKernelDb(path.join(dir, 'state.db'));
    const now = 2_000_000_000_000;
    const minMs = 60_000;
    try {
      const insActor = db.raw.prepare(
        `INSERT INTO actors (id, kind, name, parent_id, project_id, status, issue_id, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const insIssue = db.raw.prepare(
        `INSERT INTO issues (id, num, title, status, priority, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)`,
      );
      const insView = db.raw.prepare(
        `INSERT INTO view_entries (actor_id, entry_id, entry_kind, position, active, token_count, created_at, updated_at) VALUES (?, ?, 'msg', 1, 1, 150000, ?, ?)`,
      );
      const insMsg = db.raw.prepare(
        `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, created_at) VALUES (?, ?, ?, 'assistant', 'say', 'ok', ?)`,
      );

      insActor.run('root', 'root', 'Root', null, null, 'idle', null, now);
      insActor.run('proj-1', 'worker', 'Proj1', 'root', 'proj-1', 'idle', null, now);

      insIssue.run('I-DONE-45M', 1001, 'Done 45m', 'done', now - 120 * minMs, now - 45 * minMs);
      insIssue.run('I-DONE-65M', 1002, 'Done 65m', 'done', now - 120 * minMs, now - 65 * minMs);
      insIssue.run('I-CANCEL-65M', 1003, 'Cancel 65m', 'cancelled', now - 120 * minMs, now - 65 * minMs);
      insIssue.run('I-DOING', 1004, 'Doing', 'doing', now - 120 * minMs, now - 10 * minMs);

      // Should be EXCLUDED from largeActiveViews & activeViewsGt100k:
      // 1) idle worker bound to done issue (45m, excluded from views>100k)
      insActor.run('w-done-45m', 'worker', 'W45', 'proj-1', 'proj-1', 'idle', 'I-DONE-45M', now - 45 * minMs);
      // 2) idle worker bound to done issue (65m) remains resumable and is excluded from views>100k
      insActor.run('w-done-65m', 'worker', 'W65', 'proj-1', 'proj-1', 'idle', 'I-DONE-65M', now - 65 * minMs);
      db.raw
        .prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, payload, deliver_at, drained_at, created_at) VALUES ('w-done-65m', 'proj-1', 'message', '{}', ?, ?, ?)`)
        .run(now - 70 * minMs, now - 65 * minMs, now - 70 * minMs);
      db.raw
        .prepare(`INSERT INTO actor_waits (id, actor_id, wait_kind, until_at, status, created_at, fired_at) VALUES ('wt-fired', 'w-done-65m', 'until', ?, 'fired', ?, ?)`)
        .run(now - 66 * minMs, now - 70 * minMs, now - 66 * minMs);
      // 3) idle worker bound to cancelled issue (65m) remains resumable and is excluded from views>100k
      insActor.run('w-cancel-65m', 'worker', 'WC65', 'proj-1', 'proj-1', 'idle', 'I-CANCEL-65M', now - 65 * minMs);

      // Should STAY INCLUDED in largeActiveViews & activeViewsGt100k:
      // 4) running worker even if bound to done issue
      insActor.run('w-running-done', 'worker', 'WRun', 'proj-1', 'proj-1', 'running', 'I-DONE-45M', now - 5 * minMs);
      // 5) idle worker bound to open (doing) issue
      insActor.run('w-open-doing', 'worker', 'WOpen', 'proj-1', 'proj-1', 'idle', 'I-DOING', now - 20 * minMs);
      // 6) idle worker bound to done issue WITH undrained inbox
      insActor.run('w-done-inbox', 'worker', 'WInbox', 'proj-1', 'proj-1', 'idle', 'I-DONE-65M', now - 65 * minMs);
      db.raw
        .prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, payload, deliver_at, drained_at, created_at) VALUES ('w-done-inbox', 'proj-1', 'message', '{}', ?, NULL, ?)`)
        .run(now - 65 * minMs, now - 65 * minMs);
      // 7) idle worker bound to done issue WITH waiting actor_wait
      insActor.run('w-done-wait', 'worker', 'WWait', 'proj-1', 'proj-1', 'idle', 'I-DONE-65M', now - 65 * minMs);
      db.raw
        .prepare(`INSERT INTO actor_waits (id, actor_id, wait_kind, until_at, status, created_at) VALUES ('wt-live', 'w-done-wait', 'until', ?, 'waiting', ?)`)
        .run(now + 60 * minMs, now - 65 * minMs);
      // 8) unbound idle worker (issue_id IS NULL)
      insActor.run('w-unbound', 'worker', 'WUnbound', 'proj-1', 'proj-1', 'idle', null, now - 65 * minMs);

      // Seed 3 turns for GC test workers so they're multi-turn
      for (const id of ['w-done-45m', 'w-done-65m', 'w-cancel-65m']) {
        for (let t = 1; t <= 3; t += 1) insMsg.run(`${id}-m${t}`, id, `${id}-t${t}`, now - 70 * minMs + t * 1000);
      }

      // Give EVERY actor (including root & proj-1) one active >100k view entry!
      const allActors = [
        'root', 'proj-1', 'w-done-45m', 'w-done-65m', 'w-cancel-65m',
        'w-running-done', 'w-open-doing', 'w-done-inbox', 'w-done-wait', 'w-unbound',
      ];
      for (const aId of allActors) insView.run(aId, `ve-${aId}`, now - 10 * minMs, now - 10 * minMs);

      // Expected included in global: root, proj-1, w-running-done, w-open-doing, w-done-inbox, w-done-wait, w-unbound (7 actors!)
      // Expected excluded: w-done-45m, w-done-65m, w-cancel-65m (3 completed-issue idle workers!)
      const ctx = makeDiagCtx(db);
      const diagRoot = await execSystemDiagnostics(ctx, { actorId: 'root', refresh: true, probeGateway: false, probeExecd: false });
      assert.equal(diagRoot.selfAudit.dbHealth.activeViewsGt100k, 7, 'global activeViewsGt100k must exclude 3 completed-issue idle workers');
      const globalIds = diagRoot.selfAudit.frictionDigest.contextBloat.largeActiveViews.map((v) => v.actorId);
      for (const excluded of ['w-done-45m', 'w-done-65m', 'w-cancel-65m']) {
        assert.ok(!globalIds.includes(excluded), `global largeActiveViews must exclude ${excluded}`);
      }

      // Legacy project actor is FORBIDDEN on system.diagnostics under
      await assert.rejects(
        () => execSystemDiagnostics(ctx, { actorId: 'proj-1', refresh: true, probeGateway: false, probeExecd: false }),
        (err: Error & { code?: string }) => err.code === 'FORBIDDEN',
      );

      const gc = new RetentionGc(db);
      const gcRes = gc.reapIdleWorkersInTx(now);
      assert.deepEqual(gcRes.closedWorkerIds, []);
      const getStatus = (id: string) =>
        (db.raw.prepare(`SELECT status FROM actors WHERE id = ?`).get(id) as { status: string }).status;
      assert.equal(getStatus('w-done-45m'), 'idle', '45m < 1h prompt-cache warmth window preserved');
      assert.equal(getStatus('w-done-65m'), 'idle');
      assert.equal(getStatus('w-cancel-65m'), 'idle');
      assert.equal(getStatus('w-done-inbox'), 'idle', 'worker with undrained inbox protected');
      assert.equal(getStatus('w-done-wait'), 'idle', 'worker with waiting wait protected');

      // Legacy minimal test DB omitting issues/inbox/actor_waits and actors.issue_id must degrade cleanly!
      const legacyDb = new DatabaseSync(':memory:');
      try {
        legacyDb.exec(`
          CREATE TABLE actors (id TEXT PRIMARY KEY, kind TEXT, status TEXT, parent_id TEXT, project_id TEXT);
          CREATE TABLE view_entries (actor_id TEXT, active INTEGER, token_count INTEGER);
          INSERT INTO actors VALUES ('root', 'root', 'idle', NULL, NULL), ('w-leg', 'worker', 'idle', 'root', NULL);
          INSERT INTO view_entries VALUES ('w-leg', 1, 120000);
        `);
        const legacyDigest = evaluateFrictionDigest(legacyDb, { actorId: 'root', actorKind: 'root' }, now);
        assert.equal(legacyDigest.contextBloat.largeActiveViews.length, 1);
        assert.equal(legacyDigest.contextBloat.largeActiveViews[0]?.actorId, 'w-leg');
      } finally {
        legacyDb.close();
      }
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('R1 B1: prevents mid-tx and mid-savepoint ROLLBACK + subsequent committed write from aliasing (mutGen, insGen) or poisoning caches', () => {
    const dir = makeTmpDir('i3613-r1-b1-tx-');
    const db = openKernelDb(path.join(dir, 'state.db'));
    const now = Date.now();
    try {
      db.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, parent_id, project_id, status, updated_at)
           VALUES ('root', 'root', 'Root', NULL, NULL, 'idle', ?),
                  ('w1', 'worker', 'W1', 'root', NULL, 'idle', ?),
                  ('w2', 'worker', 'W2', 'root', NULL, 'idle', ?)`,
        )
        .run(now, now, now);

      const cleanMeta = JSON.stringify({ usage: { inputTokens: 100, contextTokens: 2000 } });
      const badMeta = JSON.stringify({ usage: { inputTokens: 400, contextTokens: 0 } });
      const makeFrictionMeta = (sqlCalls: number) =>
        JSON.stringify({
          usage: { inputTokens: 100, contextTokens: 2000 },
          stepFriction: {
            v: 1, sqlCalls, sqlErrors: 0, schemaDiscovery: 0, burstCount: 0, maxBurstLen: 0,
            tables: ['inbox'], ctxErrors: [], toolErrors: [],
          },
        });

      const ins = db.raw.prepare(
        `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta)
         VALUES (?, ?, 'assistant', 'assistant', 's', ?, ?)`,
      );
      ins.run('m1', 'w1', now - 20_000, cleanMeta);
      ins.run('m2', 'w2', now - 19_000, cleanMeta);

      // Verify TEMP tracker is NOT installed when first sync occurs inside BEGIN
      db.raw.exec(`BEGIN;`);
      const firstInTxState = createWriteDeltaState();
      const firstInTxRes = syncMessagesMetaRowCache(db.raw, firstInTxState);
      assert.equal(firstInTxRes.kind, 'invalidated');
      assert.equal(firstInTxRes.inTransaction, true);
      const tempWhileInTx = db.raw
        .prepare(`SELECT name FROM sqlite_temp_master WHERE name = '__leaf_mm_mut'`)
        .get();
      assert.equal(tempWhileInTx, undefined, 'TEMP tracker must NOT be installed while inside a transaction');
      db.raw.exec(`ROLLBACK;`);

      // Warm all 3 caches outside transaction
      assert.equal(scanGlobalMessageMetaHeaders(db.raw, 50)!.length, 2);
      assert.equal(scanInvariantSignalRows(db.raw, '', 'root', true, now - 86_400_000, 50)!.length, 0);
      assert.equal(evaluateFrictionDigest(db.raw, { actorId: 'root', actorKind: 'root' }, now).ctxSql.totalCalls, 0);

      // 1. BEGIN -> INSERT dirty -> mid-tx scanGlobalMessageMetaHeaders & evaluateFrictionDigest -> ROLLBACK -> committed INSERT real
      db.raw.exec(`BEGIN;`);
      ins.run('m-DIRTY-UNCOMMITTED', 'w1', now - 5_000, makeFrictionMeta(7));
      const midTxHeaders = scanGlobalMessageMetaHeaders(db.raw, 50)!;
      assert.ok(midTxHeaders.some((r) => r[1] === 'm-DIRTY-UNCOMMITTED'), 'mid-tx scan returns live uncommitted row');
      const midTxDigest = evaluateFrictionDigest(db.raw, { actorId: 'root', actorKind: 'root' }, now);
      assert.equal(midTxDigest.ctxSql.totalCalls, 7, 'mid-tx friction digest reflects uncommitted row');
      db.raw.exec(`ROLLBACK;`);

      ins.run('m-REAL-COMMITTED', 'w2', now - 4_000, makeFrictionMeta(2));
      const postInsHeaders = scanGlobalMessageMetaHeaders(db.raw, 50)!;
      assert.equal(postInsHeaders.some((r) => r[1] === 'm-DIRTY-UNCOMMITTED'), false, 'must NOT retain rolled-back dirty header');
      assert.equal(postInsHeaders.some((r) => r[1] === 'm-REAL-COMMITTED'), true, 'must include real committed row');
      const postInsDigest = evaluateFrictionDigest(db.raw, { actorId: 'root', actorKind: 'root' }, now);
      assert.equal(postInsDigest.ctxSql.totalCalls, 2, 'must reflect committed friction (2), NOT rolled-back (7)');

      // 2. BEGIN -> UPDATE dirty on m1 -> mid-tx scanInvariantSignalRows -> ROLLBACK -> committed UPDATE on m2
      db.raw.exec(`BEGIN;`);
      db.raw.prepare(`UPDATE messages_meta SET meta = ? WHERE id = 'm1'`).run(badMeta);
      const midTxSignals = scanInvariantSignalRows(db.raw, '', 'root', true, now - 86_400_000, 50)!;
      assert.deepEqual(midTxSignals.map((r) => r[1]), ['w1'], 'mid-tx signal scan sees uncommitted w1 violation');
      db.raw.exec(`ROLLBACK;`);

      db.raw.prepare(`UPDATE messages_meta SET meta = ? WHERE id = 'm2'`).run(badMeta);
      const postUpdSignals = scanInvariantSignalRows(db.raw, '', 'root', true, now - 86_400_000, 50)!;
      assert.deepEqual(postUpdSignals.map((r) => r[1]), ['w2'], 'post-tx signal scan must report w2 and NOT rolled-back w1');

      // 3. SAVEPOINT sp1 -> INSERT/UPDATE dirty -> mid-savepoint scans -> ROLLBACK TO sp1 -> RELEASE sp1 -> committed write
      db.raw.exec(`SAVEPOINT sp1;`);
      ins.run('m-SP-DIRTY', 'w1', now - 3_000, makeFrictionMeta(9));
      db.raw.prepare(`UPDATE messages_meta SET meta = ? WHERE id = 'm1'`).run(badMeta);
      assert.ok(scanGlobalMessageMetaHeaders(db.raw, 50)!.some((r) => r[1] === 'm-SP-DIRTY'));
      assert.equal(evaluateFrictionDigest(db.raw, { actorId: 'root', actorKind: 'root' }, now).ctxSql.totalCalls, 11);
      assert.deepEqual(
        scanInvariantSignalRows(db.raw, '', 'root', true, now - 86_400_000, 50)!.map((r) => r[1]).sort(),
        ['w1', 'w2'],
      );
      db.raw.exec(`ROLLBACK TO sp1; RELEASE sp1;`);

      ins.run('m-SP-REAL', 'w2', now - 2_000, makeFrictionMeta(3));
      const postSpHeaders = scanGlobalMessageMetaHeaders(db.raw, 50)!;
      assert.equal(postSpHeaders.some((r) => r[1] === 'm-SP-DIRTY'), false, 'must NOT retain rolled-back savepoint row');
      assert.equal(postSpHeaders.some((r) => r[1] === 'm-SP-REAL'), true, 'must include post-savepoint committed row');
      assert.equal(evaluateFrictionDigest(db.raw, { actorId: 'root', actorKind: 'root' }, now).ctxSql.totalCalls, 5);
      assert.deepEqual(
        scanInvariantSignalRows(db.raw, '', 'root', true, now - 86_400_000, 50)!.map((r) => r[1]),
        ['w2'],
        'post-savepoint signal scan must NOT retain rolled-back w1 violation',
      );
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('R1 B2: monotonic mutTrackerEpoch invalidates ALL sibling cache buckets when temp.__leaf_mm_mut is dropped and lazily reinstalled', () => {
    const dir = makeTmpDir('i3613-r1-b2-epoch-');
    const db = openKernelDb(path.join(dir, 'state.db'));
    const now = Date.now();
    try {
      db.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, parent_id, project_id, status, updated_at)
           VALUES ('root', 'root', 'Root', NULL, NULL, 'idle', ?),
                  ('w1', 'worker', 'W1', 'root', NULL, 'idle', ?)`,
        )
        .run(now, now);
      const cleanMeta = JSON.stringify({ usage: { inputTokens: 100, contextTokens: 2000 } });
      const badMeta = JSON.stringify({ usage: { inputTokens: 400, contextTokens: 0 } });
      db.raw
        .prepare(
          `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta)
           VALUES ('m1', 'w1', 'assistant', 'assistant', 's', ?, ?)`,
        )
        .run(now - 10_000, cleanMeta);

      // Warm sibling delta states + globalHeaders + globalSignals
      const s1 = createWriteDeltaState();
      const s2 = createWriteDeltaState();
      const cache1 = new Map<number, string>([[1, 'v1']]);
      const cache2 = new Map<number, string>([[1, 'v1']]);
      assert.equal(syncMessagesMetaRowCache(db.raw, s1, cache1).kind, 'invalidated');
      assert.equal(syncMessagesMetaRowCache(db.raw, s2, cache2).kind, 'invalidated');
      cache1.set(1, 'v1');
      cache2.set(1, 'v1');
      assert.equal(scanGlobalMessageMetaHeaders(db.raw, 10)!.length, 1);
      assert.equal(scanInvariantSignalRows(db.raw, '', 'root', true, now - 86_400_000, 10)!.length, 0);
      const epochBefore = s1.lastTrackerEpoch;
      assert.ok(epochBefore >= 1);
      assert.equal(s2.lastTrackerEpoch, epochBefore);

      // Drop TEMP tracker table & triggers, then mutate messages_meta while triggers are absent!
      db.raw.exec(`
        DROP TRIGGER IF EXISTS temp.__leaf_mm_au;
        DROP TRIGGER IF EXISTS temp.__leaf_mm_ad;
        DROP TRIGGER IF EXISTS temp.__leaf_mm_ai;
        DROP TABLE IF EXISTS temp.__leaf_mm_mut;
      `);
      db.raw.prepare(`UPDATE messages_meta SET meta = ? WHERE id = 'm1'`).run(badMeta);

      // s1 triggers lazy reinstall -> epoch increments -> s1 invalidates
      assert.equal(syncMessagesMetaRowCache(db.raw, s1, cache1).kind, 'invalidated');
      assert.equal(cache1.size, 0);
      assert.equal(s1.lastTrackerEpoch, epochBefore + 1);

      // Sibling s2 MUST ALSO invalidate (NOT return 'unchanged' due to (0,0)===(0,0))!
      assert.equal(
        syncMessagesMetaRowCache(db.raw, s2, cache2).kind,
        'invalidated',
        'sibling bucket s2 must invalidate on monotonic mutTrackerEpoch mismatch',
      );
      assert.equal(cache2.size, 0);
      assert.equal(s2.lastTrackerEpoch, epochBefore + 1);

      // Sibling globalSignals bucket MUST ALSO invalidate and detect the UPDATE made while triggers were dropped!
      const signalsAfter = scanInvariantSignalRows(db.raw, '', 'root', true, now - 86_400_000, 10)!;
      assert.deepEqual(signalsAfter.map((r) => r[1]), ['w1']);
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('evicts retained invariant signals with exact tailLimit parity across single/batch appends and rowid gaps', () => {
    const dir = makeTmpDir('diag-window-eviction-');
    const dbPath = path.join(dir, 'state.db');
    const db = openKernelDb(dbPath);
    const now = Date.now();
    try {
      db.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, parent_id, project_id, status, updated_at)
           VALUES ('root', 'root', 'Root', NULL, NULL, 'idle', ?),
                  ('w1', 'worker', 'W1', 'root', NULL, 'idle', ?)`,
        )
        .run(now, now);
      const cleanMeta = JSON.stringify({ usage: { inputTokens: 100, contextTokens: 2000 } });
      const badMeta = JSON.stringify({ usage: { inputTokens: 400, contextTokens: 0 } });
      const ins = db.raw.prepare(
        `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta)
         VALUES (?, 'w1', 'assistant', 'assistant', 's', ?, ?)`,
      );

      const assertParity = (tailLimit: number, label: string) => {
        const cached = scanInvariantSignalRows(db.raw, '', 'root', true, now - 86_400_000, tailLimit)!;
        const freshDb = new DatabaseSync(dbPath, { readOnly: true });
        try {
          const fresh = scanInvariantSignalRows(freshDb, '', 'root', true, now - 86_400_000, tailLimit)!;
          assert.deepEqual(
            cached.map((r) => Number(r[0])),
            fresh.map((r) => Number(r[0])),
            `cached vs fresh signal rowid parity failed at: ${label}`,
          );
        } finally {
          freshDb.close();
        }
      };

      // Seed 4 rows (<= tailLimit=5), with violations at rowid 1 and 3
      ins.run('m1', now - 10_000, badMeta);
      ins.run('m2', now - 9_000, cleanMeta);
      ins.run('m3', now - 8_000, badMeta);
      ins.run('m4', now - 7_000, cleanMeta);
      assertParity(5, 'initial 4 rows <= tailLimit');

      // Append 1 clean row (total=5, still <= tailLimit)
      ins.run('m5', now - 6_000, cleanMeta);
      assertParity(5, 'exact tailLimit=5');

      // Append 1 clean row (total=6 > tailLimit=5 -> must evict rowid 1, keep rowid 3)
      ins.run('m6', now - 5_000, cleanMeta);
      assertParity(5, 'cross tailLimit by 1 (evict rowid 1)');

      // Batch append 2 rows (1 bad + 1 clean -> total=8 -> window is [4..8], must evict rowid 3 and include rowid 7)
      db.inTransaction(() => {
        ins.run('m7', now - 4_000, badMeta);
        ins.run('m8', now - 3_000, cleanMeta);
      });
      assertParity(5, 'batch append 2 (evict rowid 3, keep rowid 7)');

      // Create rowid gaps via DELETE, re-sync cold, then append incrementally across gaps
      db.raw.prepare(`DELETE FROM messages_meta WHERE id IN ('m2', 'm4', 'm6')`).run();
      assertParity(5, 'post-delete cold resync with rowid gaps');

      // Current rows: 1(bad), 3(bad), 5(clean), 7(bad), 8(clean) -> count=5
      ins.run('m9', now - 2_000, cleanMeta);
      assertParity(5, 'append 1 over gapped rowids (evict rowid 1)');
      ins.run('m10', now - 1_000, cleanMeta);
      assertParity(5, 'append 2 over gapped rowids (evict rowid 3)');
      ins.run('m11', now - 500, cleanMeta);
      ins.run('m12', now - 250, cleanMeta);
      assertParity(5, 'append 2 more over gapped rowids (evict rowid 7)');
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

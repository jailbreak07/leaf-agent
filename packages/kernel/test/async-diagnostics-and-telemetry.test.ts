import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import { KernelClient, KernelServer, openKernelDb, writeTraceBlobAtomic } from '../src/index.ts';
import { openReadOnlyDb } from '../../store/src/index.ts';
import { evaluateDreamConservationInvariants } from '../src/protocol/handlers/dream-invariants.ts';
import {
  captureMessagesMetaSyncHint,
  scanGlobalMessageMetaHeaders,
  scanInvariantSignalRows,
} from '../src/protocol/handlers/dream-invariants-cache.ts';
import type { KernelHandlerContext } from '../src/protocol/handlers/handler-context.ts';
import {
  checkSystemdUnitDriftMemoized,
  execSystemDiagnostics,
  getSystemdHashMemoStats,
  resetSystemdHashMemoCacheForTest,
  resolveDiagnosticsWorkerUrl,
  setDiagnosticsWorkerTestConfigForTest,
  shutdownSystemDiagnosticsWorker,
  type SystemDiagnosticsResult,
} from '../src/protocol/handlers/system-diagnostics.ts';
import { evaluateSelfAuditOnDb } from '../src/protocol/handlers/system-diagnostics-worker.ts';
import { prepareKernelStatements } from '../src/protocol/statements.ts';
import { executeNativeMode } from '../../runner/src/harness-turn-executors.ts';
import { createTurnStepCollector } from '../../runner/src/harness-turn-helpers.ts';
import { computeHarnessTurnContextTokens } from '../../runner/src/harness-turn-settlement.ts';
import {
  buildHarnessAssistantMeta,
  buildHarnessTurnAssistantPayload,
  createTurnTimingTracker,
} from '../../runner/src/turn-telemetry.ts';
import {
  createActiveToolKeyTracker,
  createStepBoundaryInterruptController,
  createTurnWatchdog,
} from '../../runner/src/turn-watchdog.ts';
import {
  buildApiStepUsageTelemetry,
  computePromptInputTokens,
  reconcileCumulativeSessionUsage,
} from '../../runner/src/usage-accounting.ts';
import { makeTmpDir } from './helpers.ts';
import { makeDiagCtx as makeBaseDiagCtx } from './helpers/kernel.ts';

function makeDiagCtx(db: ReturnType<typeof openKernelDb>, opts: { tracesDir?: string | null; runtimeEnv?: NodeJS.ProcessEnv } = {}) {
  return makeBaseDiagCtx(db, { fullStatements: true, runtimeEnv: { NODE_ENV: 'test' }, ...opts });
}

describe('off-thread system.diagnostics, systemd stat memoization & telemetry conservation', () => {
  it('offloads cold refresh selfAudit on a 5,000-row WAL DB + CAS off the main thread with <10ms event-loop blocking while serving concurrent inbox.post', async () => {
    const dir = makeTmpDir('i3624-nonblocking-');
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    const sockPath = path.join(dir, 'kernel.sock');
    const releaseDir = path.join(dir, 'systemd-release');
    const installedDir = path.join(dir, 'systemd-installed');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.mkdirSync(releaseDir, { recursive: true });
    fs.mkdirSync(installedDir, { recursive: true });
    for (const unit of ['leaf-kernel.service', 'leaf-execd.service', 'leaf-gateway.service', 'leaf-runner@.service']) {
      const body = `[Unit]\nDescription=${unit}\n# ${'x'.repeat(2048)}\n`;
      fs.writeFileSync(path.join(releaseDir, unit), body, 'utf8');
      fs.writeFileSync(path.join(installedDir, unit), body, 'utf8');
    }

    const db = openKernelDb(dbPath);
    const now = Date.now();
    try {
      const casHashes: string[] = [];
      for (let c = 0; c < 40; c += 1) {
        const steps = [
          { toolName: 'run_command', detail: `ctx sql "SELECT ${c} FROM inbox"`, status: 'done', output: 'ok' },
        ];
        casHashes.push(writeTraceBlobAtomic(tracesDir, JSON.stringify(steps), now).sha256);
      }

      db.inTransaction(() => {
        const insActor = db.raw.prepare(
          `INSERT INTO actors (id, kind, name, parent_id, project_id, status, updated_at) VALUES (?, ?, ?, ?, ?, 'idle', ?)`,
        );
        insActor.run('agent1', 'root', 'Agent1', null, null, now);
        for (let i = 0; i < 8; i += 1) {
          insActor.run(`w-${i}`, 'worker', `W${i}`, 'agent1', 'agent1', now);
        }
        const insMsg = db.raw.prepare(
          `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, created_at, meta)
           VALUES (?, ?, ?, 'assistant', 'assistant', 'ok', ?, ?)`,
        );
        const pad8k = 'p'.repeat(8_000);
        const normalMeta = JSON.stringify({
          usage: { inputTokens: 1_200, outputTokens: 200, contextTokens: 18_000 },
          contextTokens: 18_000,
          pad: pad8k,
        });
        for (let i = 0; i < 5_000; i += 1) {
          const actorId = `w-${i % 8}`;
          const ts = now - (5_000 - i) * 1_000;
          const meta =
            i >= 4_960
              ? JSON.stringify({
                  usage: { inputTokens: 1_200, outputTokens: 200, contextTokens: 18_000 },
                  contextTokens: 18_000,
                  stepsCasSha256: casHashes[i - 4_960],
                  stepsCount: 1,
                  pad: pad8k,
                })
              : normalMeta;
          insMsg.run(`m-${i}`, actorId, `t-${i}`, ts, meta);
        }
      });

      const server = new KernelServer(db, {
        socketPath: sockPath,
        tracesDir,
        sandboxMode: 'local',
        env: {
          ...process.env,
          NODE_ENV: 'test',
          LEAF_SYSTEMD_RELEASE_DIR: releaseDir,
          LEAF_SYSTEMD_INSTALLED_DIR: installedDir,
        },
      });
      await server.start();
      const clientA = new KernelClient(sockPath);
      const clientB = new KernelClient(sockPath);
      await clientA.connect();
      await clientB.connect();

      try {
        // Warm worker spawn with a tiny dummy call on a different DB? No — test cold scan directly!
        // Measure main-thread blocking strictly during the cold 5,000-row + 40 CAS + systemd refresh!
        const eld = monitorEventLoopDelay({ resolution: 1 });
        eld.enable();
        let maxTickGapMs = 0;
        let lastTick = performance.now();
        const tickTimer = setInterval(() => {
          const cur = performance.now();
          const gap = cur - lastTick - 2;
          if (gap > maxTickGapMs) maxTickGapMs = gap;
          lastTick = cur;
        }, 2);
        tickTimer.unref();

        let diagRes: SystemDiagnosticsResult;
        const inboxLatencies: number[] = [];
        try {
          const diagPromise = clientA.request<SystemDiagnosticsResult>({
            op: 'system.diagnostics',
            actorId: 'agent1',
            probeGateway: false,
            probeExecd: false,
            refresh: true,
          });

          // Fire concurrent inbox.post operations on Kernel main thread while worker runs selfAudit
          const inboxPromise = (async () => {
            for (let k = 0; k < 5; k += 1) {
              const t0 = performance.now();
              await clientB.request({
                op: 'inbox.post',
                message: {
                  targetActorId: 'w-0',
                  senderId: 'agent1',
                  kind: 'message',
                  payload: { text: `concurrent-${k}` },
                },
              });
              inboxLatencies.push(performance.now() - t0);
            }
          })();

          [diagRes] = await Promise.all([diagPromise, inboxPromise]);
        } finally {
          clearInterval(tickTimer);
          eld.disable();
        }

        assert.equal(diagRes.selfAudit.cached, false);
        assert.equal(diagRes.selfAudit.frictionDigest.ctxSql.totalCalls, 40);
        assert.equal(diagRes.systemdDrift?.status, 'ok');
        assert.equal(diagRes.systemdDrift?.matchedCount, 4);

        const p99DelayMs = eld.percentile(99) / 1e6;
        // Main-thread event loop must stay responsive (<10ms p99 event loop delay; timer gap <25ms)
        assert.ok(
          p99DelayMs < 10,
          `expected main-thread p99 event-loop delay < 10ms during cold 5k+CAS refresh, got ${p99DelayMs.toFixed(2)}ms (maxTickGap=${maxTickGapMs.toFixed(2)}ms, evalLatencyMs=${diagRes.selfAudit.evalLatencyMs}ms)`,
        );
        assert.ok(
          Math.max(...inboxLatencies) < 50,
          `concurrent inbox.post must not stall behind diagnostics; latencies=${inboxLatencies.map((v) => v.toFixed(1)).join(',')}`,
        );
      } finally {
        await clientA.close();
        await clientB.close();
        await server.close();
      }
    } finally {
      await shutdownSystemDiagnosticsWorker();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('coalesces concurrent same-scope evaluations via singleflight and falls back cleanly for :memory: DBs', async () => {
    const dir = makeTmpDir('i3624-singleflight-');
    const db = openKernelDb(path.join(dir, 'state.db'));
    const memDb = openKernelDb(':memory:');
    const now = Date.now();
    try {
      for (const targetDb of [db, memDb]) {
        targetDb.raw
          .prepare(`INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('agent1', 'root', 'Agent1', 'idle', ?)`)
          .run(now);
        targetDb.raw
          .prepare(
            `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta)
             VALUES ('m1', 'agent1', 'assistant', 'assistant', 'ok', ?, ?)`,
          )
          .run(now - 1000, JSON.stringify({ usage: { inputTokens: 100, contextTokens: 1000 }, contextTokens: 1000 }));
      }

      const ctx = makeDiagCtx(db);
      const concurrent = await Promise.all(
        Array.from({ length: 6 }, () =>
          execSystemDiagnostics(ctx, {
            actorId: 'agent1',
            probeGateway: false,
            probeExecd: false,
            refresh: true,
          }),
        ),
      );
      const evalTimestamps = new Set(concurrent.map((r) => r.selfAudit.evaluatedAt));
      const evalLatencies = new Set(concurrent.map((r) => r.selfAudit.evalLatencyMs));
      assert.equal(evalTimestamps.size, 1, 'all 6 concurrent requests must coalesce to one evaluation timestamp');
      assert.equal(evalLatencies.size, 1, 'all 6 concurrent requests must share one worker evaluation result');

      // Mutating one coalesced result must not affect sibling clones
      concurrent[0]!.selfAudit.scopeLabel = 'MUTATED';
      assert.equal(concurrent[1]!.selfAudit.scopeLabel, 'global');

      // :memory: DB evaluates cleanly in-process without worker errors
      const memCtx = makeDiagCtx(memDb);
      const memRes = await execSystemDiagnostics(memCtx, {
        actorId: 'agent1',
        probeGateway: false,
        probeExecd: false,
        refresh: true,
      });
      assert.equal(memRes.selfAudit.scopeLabel, 'global');
      assert.equal(memRes.selfAudit.dbHealth.walBytes, null);

      // Clean shutdown + lazy respawn works without errors
      await shutdownSystemDiagnosticsWorker();
      const respawnRes = await execSystemDiagnostics(ctx, {
        actorId: 'agent1',
        probeGateway: false,
        probeExecd: false,
        refresh: true,
      });
      assert.equal(respawnRes.selfAudit.scopeLabel, 'global');
    } finally {
      await shutdownSystemDiagnosticsWorker();
      db.close();
      memDb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('memoizes systemd unit SHA-256 digests by (mtimeMs, ctimeMs, size, ino) and invalidates immediately on change', () => {
    const dir = makeTmpDir('i3624-systemd-memo-');
    const releaseDir = path.join(dir, 'release');
    const installedDir = path.join(dir, 'installed');
    fs.mkdirSync(releaseDir, { recursive: true });
    fs.mkdirSync(installedDir, { recursive: true });
    try {
      const units = ['leaf-kernel.service', 'leaf-execd.service', 'leaf-gateway.service', 'leaf-dev.target'];
      for (const u of units) {
        const content = `[Unit]\nDescription=${u}\n# payload=${'A'.repeat(4096)}\n`;
        fs.writeFileSync(path.join(releaseDir, u), content, 'utf8');
        fs.writeFileSync(path.join(installedDir, u), content, 'utf8');
      }

      resetSystemdHashMemoCacheForTest();
      const first = checkSystemdUnitDriftMemoized({ releaseDir, installedDir, platform: 'linux', env: {} });
      assert.equal(first.status, 'ok');
      assert.equal(first.matchedCount, 4);
      const statsAfterFirst = getSystemdHashMemoStats();
      assert.equal(statsAfterFirst.misses, 8, '4 release + 4 installed files hashed on cold scan');
      assert.equal(statsAfterFirst.hits, 0);

      const tWarm = performance.now();
      const second = checkSystemdUnitDriftMemoized({ releaseDir, installedDir, platform: 'linux', env: {} });
      const warmMs = performance.now() - tWarm;
      assert.equal(second.status, 'ok');
      assert.equal(second.matchedCount, 4);
      const statsAfterSecond = getSystemdHashMemoStats();
      assert.equal(statsAfterSecond.misses, 8, 'unchanged files must NOT be re-hashed');
      assert.equal(statsAfterSecond.hits, 8, 'all 8 files must hit stat-fingerprint memo');
      assert.ok(warmMs < 10, `warm memoized systemd drift check should be <10ms, took ${warmMs.toFixed(2)}ms`);

      // Modify one installed unit file -> must immediately invalidate & detect drift
      const driftedPath = path.join(installedDir, 'leaf-execd.service');
      fs.writeFileSync(driftedPath, `[Unit]\nDescription=leaf-execd.service\n# drifted=1\n`, 'utf8');
      const third = checkSystemdUnitDriftMemoized({ releaseDir, installedDir, platform: 'linux', env: {} });
      assert.equal(third.status, 'drifted');
      assert.equal(third.driftedCount, 1);
      assert.equal(third.drifted[0]!.unit, 'leaf-execd.service');
      const statsAfterThird = getSystemdHashMemoStats();
      assert.equal(statsAfterThird.misses, 9, 'only the 1 modified file should re-hash');
      assert.equal(statsAfterThird.hits, 15, 'the 7 unchanged files should still hit memo');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('resolves worker URL with matching extension in both .ts source and compiled dist/*.js modes (including query/hash)', () => {
    const srcUrl = resolveDiagnosticsWorkerUrl('file:///opt/leaf/packages/kernel/src/protocol/handlers/system-diagnostics.ts');
    const srcQueryUrl = resolveDiagnosticsWorkerUrl('file:///opt/leaf/packages/kernel/src/protocol/handlers/system-diagnostics.ts?v=1#frag');
    const distUrl = resolveDiagnosticsWorkerUrl('file:///opt/leaf/packages/kernel/dist/protocol/handlers/system-diagnostics.js');
    assert.ok(srcUrl.pathname.endsWith('/system-diagnostics-worker.ts'));
    assert.ok(srcQueryUrl.pathname.endsWith('/system-diagnostics-worker.ts'));
    assert.ok(distUrl.pathname.endsWith('/system-diagnostics-worker.js'));
  });

  it('enforces no-fabrication on missing contextTokens while preserving single-step API and explicit contextTokens', () => {
    // 1. Cumulative session reset without explicit contextTokens MUST return 0 (never fabricate from cumulative inputTokens)
    const resetCtx = computeHarnessTurnContextTokens({
      sawStepUsage: false,
      lastStepContextTokens: 0,
      usage: { inputTokens: 18_500, outputTokens: 420, usageKind: 'cumulative_session' },
      usageTelemetry: {
        inputTokens: 18_500,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        inputTokensIncludesCache: false,
      },
      isDelegate: false,
      resumeSessionId: 'sess-prev',
      priorCumulativeInputTokens: 120_000,
      deltaAlreadyApplied: false,
    });
    assert.equal(resetCtx, 0);

    // 2. Explicit contextTokens: 0 in rawUsage without step usage MUST NOT fabricate contextTokens from inputTokens
    const zeroCtxGuard = computeHarnessTurnContextTokens({
      sawStepUsage: false,
      lastStepContextTokens: 0,
      usage: { inputTokens: 9_600, outputTokens: 300, contextTokens: 0, usageKind: 'cumulative_session' },
      usageTelemetry: {
        inputTokens: 9_600,
        cacheReadTokens: 2_400,
        cacheWriteTokens: 0,
        inputTokensIncludesCache: false,
      },
      isDelegate: false,
      resumeSessionId: 'sess-zero',
      priorCumulativeInputTokens: 12_000,
      deltaAlreadyApplied: false,
    });
    assert.equal(zeroCtxGuard, 0);

    // 3. computePromptInputTokens + buildApiStepUsageTelemetry when uncachedInputTokens=0 and inputTokens>0
    assert.equal(
      computePromptInputTokens({ inputTokens: 1_500, uncachedInputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }),
      1_500,
    );
    const apiTelemetry = buildApiStepUsageTelemetry({
      inputTokens: 1_500,
      outputTokens: 200,
      uncachedInputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    });
    assert.equal(apiTelemetry.inputTokens, 1_500);
    assert.equal(apiTelemetry.contextTokens, 1_500);

    // 4. reconcileCumulativeSessionUsage on non-monotonic reset & monotonic delta with contextTokens: 0 / omitted
    //    MUST NOT fabricate contextTokens from multi-step cumulative inputTokens or turn deltas!
    const recReset = reconcileCumulativeSessionUsage(
      { inputTokens: 14_000, outputTokens: 150, cacheReadTokens: 3_000, contextTokens: 0, usageKind: 'cumulative_session' },
      { inputTokens: 90_000, outputTokens: 2_000, cacheReadTokens: 50_000, cacheWriteTokens: 0, totalTokens: 142_000 },
      true,
      { turnSucceeded: true },
    );
    assert.equal(recReset.deltaApplied, false);
    assert.equal(recReset.persistedUsage.contextTokens, undefined);

    const recDelta = reconcileCumulativeSessionUsage(
      { inputTokens: 95_000, outputTokens: 2_200, cacheReadTokens: 55_000, contextTokens: 0, usageKind: 'cumulative_session' },
      { inputTokens: 90_000, outputTokens: 2_000, cacheReadTokens: 50_000, cacheWriteTokens: 0, totalTokens: 142_000 },
      true,
      { turnSucceeded: true },
    );
    assert.equal(recDelta.deltaApplied, true);
    assert.equal(recDelta.persistedUsage.inputTokens, 5_000);
    assert.equal(recDelta.persistedUsage.contextTokens, undefined);

    // 5. buildHarnessAssistantMeta does NOT fabricate contextTokens when contextTokens=0
    const timing = createTurnTimingTracker({ turnStartedAtMs: 1_000 }).finalize({ durationMs: 50 });
    const directMeta = buildHarnessAssistantMeta({
      isDelegate: false,
      rawCli: 'agy',
      engine: 'pool:agy',
      effectiveNativeRuntimeMode: 'agy-cli',
      targetContinuationKey: 'agy',
      turnId: 'turn-1',
      exitCode: 0,
      effectiveDurationMs: 50,
      turnIssueId: null,
      effectiveTimedOut: false,
      effectiveInterrupted: false,
      persistedSteps: [],
      compactedInTurn: false,
      postTurnCompactId: 'genesis',
      persistedSessionId: 'sid-1',
      isFailedExit: false,
      accountFatal: null,
      endedByCtxPost: false,
      contextTokens: 0,
      usageTelemetry: {
        inputTokens: 4_200,
        outputTokens: 310,
        cacheReadTokens: 1_800,
        cacheWriteTokens: 0,
        totalTokens: 6_310,
        contextTokens: 0,
        inputTokensIncludesCache: false,
        cacheHitRate: 0.3,
      },
      timing,
    });
    assert.equal(directMeta.contextTokens, undefined);
    assert.equal((directMeta.usage as { contextTokens?: number }).contextTokens, undefined);

    // Explicit step contextTokens IS preserved in both top-level and usage.contextTokens
    const payload = buildHarnessTurnAssistantPayload({
      isDelegate: false,
      rawCli: 'agy',
      engine: 'pool:agy',
      effectiveNativeRuntimeMode: 'agy-cli',
      targetContinuationKey: 'agy',
      turnId: 'turn-2',
      exitCode: 0,
      effectiveDurationMs: 80,
      turnIssueId: null,
      effectiveTimedOut: false,
      effectiveInterrupted: false,
      replyText: 'done',
      stderr: '',
      streamEventsCount: 2,
      toolCallDuringHandshake: false,
      isQuotaOrRateLimit: false,
      persistedSteps: [],
      compactedInTurn: false,
      postTurnCompactId: 'genesis',
      persistedSessionId: 'sid-2',
      isFailedExit: false,
      accountFatal: null,
      endedByCtxPost: false,
      usage: recReset.persistedUsage,
      rawUsage: { inputTokens: 14_000, outputTokens: 150, cacheReadTokens: 3_000, contextTokens: 0, usageKind: 'cumulative_session' },
      sawStepUsage: true,
      lastStepContextTokens: 8_500,
      resumeSessionId: 'sid-old',
      priorCumulativeInputTokens: 90_000,
      deltaAlreadyApplied: false,
      timingTracker: createTurnTimingTracker({ turnStartedAtMs: 1_000 }),
      promptTruncations: [],
    });
    assert.equal(payload.meta.contextTokens, 8_500);
    assert.equal((payload.meta.usage as { contextTokens?: number }).contextTokens, 8_500);

    // Verify end-to-end against SQLite evaluateDreamConservationInvariants for step + API rows
    const db = openKernelDb(':memory:');
    const now = Date.now();
    try {
      db.raw
        .prepare(`INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('agent1', 'root', 'Agent1', 'idle', ?)`)
        .run(now);
      const ins = db.raw.prepare(
        `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta) VALUES (?, 'agent1', 'assistant', 'assistant', 'ok', ?, ?)`,
      );
      ins.run('m-payload', now - 1000, JSON.stringify(payload.meta));
      ins.run('m-api', now - 500, JSON.stringify({ usage: apiTelemetry, contextTokens: apiTelemetry.contextTokens, inputTokens: apiTelemetry.inputTokens }));
      const report = evaluateDreamConservationInvariants(db.raw, { actorId: 'agent1', actorKind: 'root' }, now);
      const tel = report.checks.find((c) => c.law === 'telemetry_conservation')!;
      assert.equal(tel.status, 'ok', tel.summary);
      assert.equal(tel.count, 0);
    } finally {
      db.close();
    }

    // NB4: fractional inputTokens in (0, 1) floors consistently to 0 across buildApiStepUsageTelemetry
    const fractionalApi = buildApiStepUsageTelemetry({ inputTokens: 0.5, outputTokens: 10 });
    assert.equal(fractionalApi.inputTokens, 0);
    assert.equal(fractionalApi.contextTokens, 0);
    assert.equal(fractionalApi.uncachedInputTokens, 0);
  });

  it('R1 B1: prevents cross-thread WAL non-snapshot race, t0!=t1 syncHint skew, and duplicate-rid cache poisoning', () => {
    const dir = makeTmpDir('i3624-b1-wal-snapshot-');
    const dbPath = path.join(dir, 'state.db');
    const writerDb = openKernelDb(dbPath);
    const roDb = openReadOnlyDb(dbPath, { busyTimeoutMs: 5000, cacheSizeKb: 8192 });
    const now = Date.now();
    const actor = { id: 'agent1', kind: 'root', project_id: null };
    try {
      writerDb.inTransaction(() => {
        const insActor = writerDb.raw.prepare(
          `INSERT INTO actors (id, kind, name, parent_id, project_id, status, updated_at) VALUES (?, ?, ?, ?, ?, 'idle', ?)`,
        );
        insActor.run('agent1', 'root', 'Agent1', null, null, now);
        insActor.run('w1', 'worker', 'W1', 'agent1', 'agent1', now);
        const insMsg = writerDb.raw.prepare(
          `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta)
           VALUES (?, 'w1', 'assistant', 'assistant', 'ok', ?, ?)`,
        );
        const cleanMeta = JSON.stringify({ usage: { inputTokens: 100, contextTokens: 1000 }, contextTokens: 1000 });
        for (let i = 1; i <= 50; i += 1) {
          insMsg.run(`m-${i}`, now - (100 - i) * 1000, cleanMeta);
        }
      });

      const insMsg = writerDb.raw.prepare(
        `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta)
         VALUES (?, 'w1', 'assistant', 'assistant', ?, ?, ?)`,
      );
      const cleanMeta = JSON.stringify({ usage: { inputTokens: 100, contextTokens: 1000 }, contextTokens: 1000 });
      const singleFailMeta = JSON.stringify({ failed: true, abortReason: 'provider_error', usage: { inputTokens: 100, contextTokens: 1000 }, contextTokens: 1000 });

      // Warm roDb at 50 rows
      const h0 = captureMessagesMetaSyncHint(writerDb.raw);
      assert.ok(h0 && h0.maxRowid === 50);
      const warm = evaluateSelfAuditOnDb(roDb, dbPath, null, actor, now, h0);
      assert.equal(warm.invariants.checks.find((c) => c.law === 'restart_failure_storm')?.status, 'ok');

      // Reproduce t0 != t1 skew: insert clean row 51, capture h1 (maxRowid=51),
      // then commit a single failure row 52 BEFORE roDb evaluates with stale h1!
      insMsg.run('m-51', 'ok', now - 40_000, cleanMeta);
      const h1Stale = captureMessagesMetaSyncHint(writerDb.raw);
      assert.ok(h1Stale && h1Stale.maxRowid === 51);
      insMsg.run('m-52-single-fail', 'fail', now - 30_000, singleFailMeta);

      // Eval 1 with stale h1: detects maxRowid mismatch (51 vs 52) & never watermarks stale insGen
      const eval1 = evaluateSelfAuditOnDb(roDb, dbPath, null, actor, now, h1Stale);
      assert.equal(eval1.invariants.checks.find((c) => c.law === 'restart_failure_storm')?.status, 'ok');

      // Eval 2 with h2 (still only 1 failure in DB): MUST stay ok (never duplicated to failures:2!)
      const h2 = captureMessagesMetaSyncHint(writerDb.raw);
      assert.ok(h2 && h2.maxRowid === 52);
      const eval2 = evaluateSelfAuditOnDb(roDb, dbPath, null, actor, now, h2);
      assert.equal(eval2.invariants.checks.find((c) => c.law === 'restart_failure_storm')?.status, 'ok');

      // Eval 3 after appending clean row 53: MUST remain ok, matching writer ground truth
      insMsg.run('m-53', 'ok', now - 20_000, cleanMeta);
      const h3 = captureMessagesMetaSyncHint(writerDb.raw);
      const eval3 = evaluateSelfAuditOnDb(roDb, dbPath, null, actor, now, h3);
      const groundTruth = evaluateSelfAuditOnDb(writerDb.raw, dbPath, null, actor, now);
      assert.equal(
        eval3.invariants.checks.find((c) => c.law === 'restart_failure_storm')?.status,
        groundTruth.invariants.checks.find((c) => c.law === 'restart_failure_storm')?.status,
      );
      assert.equal(eval3.invariants.checks.find((c) => c.law === 'restart_failure_storm')?.status, 'ok');

      // Reproduce mid-eval writer INSERT+DELETE interleaved between sibling cache scans inside BEGIN DEFERRED:
      insMsg.run('m-54', 'ok', now - 15_000, cleanMeta);
      const h4 = captureMessagesMetaSyncHint(writerDb.raw);
      assert.ok(h4 && h4.maxRowid === 54);
      const batchHint = { ...h4 };
      roDb.exec('BEGIN DEFERRED');
      try {
        const sigs = scanInvariantSignalRows(roDb, '', 'agent1', true, now - 7 * 86_400_000, 5000, batchHint, true);
        assert.ok(sigs);
        // Concurrent writer commits a new failure row (rid=55) AND deletes m-1 mid-evaluation!
        insMsg.run('m-55-mid-eval', 'fail', now - 10_000, singleFailMeta);
        writerDb.raw.prepare(`DELETE FROM messages_meta WHERE id = 'm-1'`).run();

        const headers = scanGlobalMessageMetaHeaders(roDb, 2000, batchHint, true);
        assert.ok(headers);
        assert.equal(headers[0]![0], 54, 'BEGIN DEFERRED snapshot must NOT leak rid=55 committed mid-evaluation');
        assert.equal(new Set(headers.map((h) => h[0])).size, headers.length, 'headers must never contain duplicate rids');
      } finally {
        roDb.exec('ROLLBACK');
      }

      // Subsequent evaluation sees post-commit rid=55 + deleted m-1 cleanly (now 2 failures -> violation matching ground truth)
      const h5 = captureMessagesMetaSyncHint(writerDb.raw);
      const afterMidEval = evaluateSelfAuditOnDb(roDb, dbPath, null, actor, now, h5);
      const afterGroundTruth = evaluateSelfAuditOnDb(writerDb.raw, dbPath, null, actor, now);
      assert.equal(
        afterMidEval.invariants.checks.find((c) => c.law === 'restart_failure_storm')?.summary,
        afterGroundTruth.invariants.checks.find((c) => c.law === 'restart_failure_storm')?.summary,
      );
    } finally {
      roDb.close();
      writerDb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('R1 B2: executeNativeMode does not stamp cumulative session totals into usage.contextTokens (5k-delta & 0-delta aborted)', async () => {
    const dir = makeTmpDir('i3624-b2-cum-ctx-');
    try {
      const fakeDriver = {
        id: 'agy',
        continuationKey: 'agy',
        transport: 'stdio' as const,
        capabilities: () => ({
          supportsPersistentSession: false,
          supportsResume: true,
          supportsEffort: false,
          supportsSteering: false,
          emitsTurnStarted: false,
          supportsSandboxMode: false,
          supportsPermissionMode: false,
        }),
        normalizeModel: (m: string) => m.replace(/^agy\//, ''),
        async open() {
          const listeners = new Set<(frame: unknown) => void>();
          let seq = 0;
          return {
            driverId: 'agy',
            rootSessionId: 'sess-b2',
            externalSessionId: 'sess-b2',
            capabilities: {
              supportsPersistentSession: false,
              supportsResume: true,
              supportsEffort: false,
              supportsSteering: false,
              emitsTurnStarted: false,
            },
            subscribeRaw(fn: (frame: unknown) => void) {
              listeners.add(fn);
              return () => { listeners.delete(fn); };
            },
            async prompt(req: { inputId: string }) {
              queueMicrotask(() => {
                for (const fn of listeners) {
                  fn({
                    kind: 'frame',
                    seq: ++seq,
                    receivedAt: Date.now(),
                    sessionId: 'sess-b2',
                    agentPath: [],
                    frameType: 'stream-json/usage',
                    native: {},
                    events: [
                      { type: 'session_opened', externalSessionId: 'sess-b2' },
                      {
                        type: 'usage_updated',
                        usageKind: 'cumulative_session',
                        usage: {
                          inputTokens: 1_500_000,
                          outputTokens: 5_000,
                          cacheReadTokens: 800_000,
                          totalTokens: 2_305_000,
                          usageKind: 'cumulative_session',
                        },
                      },
                      { type: 'turn_ended', inputId: req.inputId, outcome: 'completed', finalText: 'ok' },
                    ],
                  });
                  fn({
                    kind: 'response',
                    seq: ++seq,
                    receivedAt: Date.now(),
                    sessionId: 'sess-b2',
                    agentPath: [],
                    requestId: req.inputId,
                    body: { status: 'exited', exitCode: 0 },
                  });
                }
              });
              return { ok: true as const };
            },
            async deliver() { return { landed: 'accepted' as const }; },
            async abort() {},
            async dispose() {},
          };
        },
      };

      const fakeRegistry = {
        require: () => fakeDriver,
      };
      const turnAbort = new AbortController();
      const watchdog = createTurnWatchdog({ setupTimeoutMs: 5000, idleNoOutputTimeoutMs: 5000, activeToolGraceMs: 5000, cancelGraceMs: 1000, hardTurnTimeoutMs: 5000 }, () => {});
      const stepInterrupt = createStepBoundaryInterruptController(1000, () => {});
      try {
        const outcome = await executeNativeMode({
          params: {
            actor: { id: 'agent1', kind: 'root', name: 'Agent1', workDir: dir },
            peekedInbox: [],
            turnId: 'turn-b2',
            turnAbort,
            tracesDir: dir,
            dbPath: path.join(dir, 'state.db'),
            client: { socketPath: path.join(dir, 'kernel.sock') },
            store: { dbPath: path.join(dir, 'state.db'), messages: { listByActor: () => [] } },
            live: { emit() {}, emitDelta() {}, flush() {} },
            harnessRegistry: fakeRegistry,
          } as unknown as Parameters<typeof executeNativeMode>[0]['params'],
          rawCli: 'agy',
          engine: 'pool:agy',
          driverId: 'agy',
          isHandshake: false,
          sandboxMode: 'workspace_write',
          cwd: dir,
          env: { NODE_ENV: 'test' },
          localRuntime: null,
          cliModel: 'gemini-4-neon',
          resolvedModelRaw: 'agy/gemini-4-neon',
          resumeSessionId: 'sess-b2',
          prompt: 'hello',
          buildFreshNativePrompt: () => 'hello',
          timeoutMs: 5000,
          watchdog,
          stepInterrupt,
          toolKeys: createActiveToolKeyTracker(),
          stepCollector: createTurnStepCollector(),
          toolNameByCallId: new Map(),
          watchdogTimedOutReason: () => null,
        });

        assert.ok(outcome.usage, 'expected raw cumulative usage from executeNativeMode');
        assert.equal(
          outcome.usage.contextTokens,
          undefined,
          'executeNativeMode must NEVER stamp 2,300,000 cumulative total onto usage.contextTokens',
        );

        // Case 1: 5k-delta resumed turn (1_495_000 -> 1_500_000 input, 790_000 -> 800_000 cacheRead)
        const rec5k = reconcileCumulativeSessionUsage(
          outcome.usage,
          { inputTokens: 1_495_000, outputTokens: 4_800, cacheReadTokens: 790_000, cacheWriteTokens: 0, totalTokens: 2_289_800 },
          true,
          { turnSucceeded: true },
        );
        assert.equal(rec5k.deltaApplied, true);
        assert.equal(rec5k.persistedUsage.inputTokens, 5_000);
        assert.equal(rec5k.persistedUsage.contextTokens, undefined);

        const payload5k = buildHarnessTurnAssistantPayload({
          isDelegate: false, rawCli: 'agy', engine: 'pool:agy', effectiveNativeRuntimeMode: 'agy-cli',
          targetContinuationKey: 'agy', turnId: 'turn-b2-5k', exitCode: 0, effectiveDurationMs: 50,
          turnIssueId: null, effectiveTimedOut: false, effectiveInterrupted: false, replyText: 'ok', stderr: '',
          streamEventsCount: 1, toolCallDuringHandshake: false, isQuotaOrRateLimit: false, persistedSteps: [],
          compactedInTurn: false, postTurnCompactId: 'genesis', persistedSessionId: 'sess-b2',
          sessionCumulativeUsage: rec5k.sessionCumulativeUsage, isFailedExit: false, accountFatal: null,
          endedByCtxPost: false, usage: rec5k.persistedUsage, rawUsage: outcome.usage,
          sawStepUsage: outcome.sawStepUsage, lastStepContextTokens: outcome.lastStepContextTokens,
          resumeSessionId: 'sess-b2', priorCumulativeInputTokens: 2_285_000,
          deltaAlreadyApplied: rec5k.deltaApplied, timingTracker: createTurnTimingTracker({ turnStartedAtMs: 1000 }),
          promptTruncations: [],
        });
        assert.equal(payload5k.meta.inputTokens, 5_000);
        assert.equal(payload5k.meta.contextTokens, undefined, 'I3692: 5k-delta turn without step usage must not fabricate contextTokens');
        assert.equal((payload5k.meta.usage as { contextTokens?: number }).contextTokens, undefined);

        // Case 2: 0-delta aborted turn (unchanged cumulative 1_500_000 / 800_000)
        const recZero = reconcileCumulativeSessionUsage(
          outcome.usage,
          { inputTokens: 1_500_000, outputTokens: 5_000, cacheReadTokens: 800_000, cacheWriteTokens: 0, totalTokens: 2_305_000 },
          true,
          { turnSucceeded: false },
        );
        assert.equal(recZero.deltaApplied, true);
        assert.equal(recZero.persistedUsage.inputTokens, 0);
        assert.equal(recZero.persistedUsage.contextTokens, undefined);

        const payloadZero = buildHarnessTurnAssistantPayload({
          isDelegate: false, rawCli: 'agy', engine: 'pool:agy', effectiveNativeRuntimeMode: 'agy-cli',
          targetContinuationKey: 'agy', turnId: 'turn-b2-zero', exitCode: null, effectiveDurationMs: 50,
          turnIssueId: null, effectiveTimedOut: false, effectiveInterrupted: true, replyText: '', stderr: '',
          streamEventsCount: 0, toolCallDuringHandshake: false, isQuotaOrRateLimit: false, persistedSteps: [],
          compactedInTurn: false, postTurnCompactId: 'genesis', persistedSessionId: 'sess-b2',
          sessionCumulativeUsage: recZero.sessionCumulativeUsage, isFailedExit: false, accountFatal: null,
          endedByCtxPost: false, usage: recZero.persistedUsage, rawUsage: outcome.usage,
          sawStepUsage: outcome.sawStepUsage, lastStepContextTokens: outcome.lastStepContextTokens,
          resumeSessionId: 'sess-b2', priorCumulativeInputTokens: 2_300_000,
          deltaAlreadyApplied: recZero.deltaApplied, timingTracker: createTurnTimingTracker({ turnStartedAtMs: 1000 }),
          promptTruncations: [],
        });
        assert.equal(payloadZero.meta.inputTokens, 0);
        assert.equal(payloadZero.meta.contextTokens, undefined, '0-delta aborted turn must NOT stamp 2.3M contextTokens');
        assert.equal((payloadZero.meta.usage as { contextTokens?: number }).contextTokens, undefined);
      } finally {
        watchdog.dispose();
        stepInterrupt.dispose();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('R1 B3: terminates wedged worker on timeout without main-thread fallback, isolates replacement worker from stale exit, and unpins WAL on KernelServer.close()', async () => {
    const dir = makeTmpDir('i3624-b3-lifecycle-');
    const dbPath = path.join(dir, 'state.db');
    const sockPath = path.join(dir, 'kernel.sock');
    const hangWorkerPath = path.join(dir, 'hang-worker.mjs');
    fs.writeFileSync(
      hangWorkerPath,
      `import { parentPort } from 'node:worker_threads';
       parentPort.on('message', (msg) => {
         if (msg?.type === 'shutdown') { parentPort.close(); return; }
         // Intentionally never respond to eval so timeout fires!
       });\n`,
      'utf8',
    );

    const db = openKernelDb(dbPath);
    const now = Date.now();
    try {
      db.raw
        .prepare(`INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('agent1', 'root', 'Agent1', 'idle', ?)`)
        .run(now);
      db.raw
        .prepare(
          `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta)
           VALUES ('m-b3', 'agent1', 'assistant', 'assistant', 'ok', ?, ?)`,
        )
        .run(now - 1000, JSON.stringify({ usage: { inputTokens: 100, contextTokens: 1000 }, contextTokens: 1000 }));

      // Part 1: Timeout detaches + terminates wedged worker and MUST NOT fall back synchronously to main thread!
      await shutdownSystemDiagnosticsWorker();
      setDiagnosticsWorkerTestConfigForTest({ evalTimeoutMs: 120, workerUrl: pathToFileURL(hangWorkerPath) });
      const ctx = makeDiagCtx(db);
      await assert.rejects(
        () =>
          execSystemDiagnostics(ctx, {
            actorId: 'agent1',
            probeGateway: false,
            probeExecd: false,
            probeSystemd: false,
            refresh: true,
          }),
        /diagnostics_worker_timeout_120ms/,
        'worker timeout must reject rather than falling back synchronously onto Kernel main thread',
      );

      // Part 2: Immediately replace with real worker while wedged Worker #1 is asynchronously terminating ->
      // late 'exit' from Worker #1 MUST NOT reject replacement Worker #2's pending eval!
      setDiagnosticsWorkerTestConfigForTest(null);
      const recovered = await execSystemDiagnostics(ctx, {
        actorId: 'agent1',
        probeGateway: false,
        probeExecd: false,
        probeSystemd: false,
        refresh: true,
      });
      assert.equal(recovered.selfAudit.scopeLabel, 'global');
      assert.equal(recovered.selfAudit.cached, false);

      // Part 3: KernelServer.close() releases worker read-only WAL handle so -wal/-shm are unpinned after db.close()
      // WITHOUT calling shutdownSystemDiagnosticsWorker()!
      const server = new KernelServer(db, {
        socketPath: sockPath,
        sandboxMode: 'local',
        env: { ...process.env, NODE_ENV: 'test' },
      });
      await server.start();
      const client = new KernelClient(sockPath);
      await client.connect();
      try {
        const res = await client.request<SystemDiagnosticsResult>({
          op: 'system.diagnostics',
          actorId: 'agent1',
          probeGateway: false,
          probeExecd: false,
          probeSystemd: false,
          refresh: true,
        });
        assert.equal(res.selfAudit.scopeLabel, 'global');
      } finally {
        await client.close();
        await server.close();
      }
      db.close();
      assert.equal(fs.existsSync(`${dbPath}-wal`), false, 'state.db-wal must be unpinned after server.close() + db.close()');
      assert.equal(fs.existsSync(`${dbPath}-shm`), false, 'state.db-shm must be unpinned after server.close() + db.close()');
    } finally {
      setDiagnosticsWorkerTestConfigForTest(null);
      await shutdownSystemDiagnosticsWorker();
      try { db.close(); } catch { /* already closed */ }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('R1 B4: singleflight coalescing never drops systemdDrift when probeSystemd:false and probeSystemd:true overlap', async () => {
    const dir = makeTmpDir('i3624-b4-singleflight-sysd-');
    const dbPath = path.join(dir, 'state.db');
    const releaseDir = path.join(dir, 'release');
    const installedDir = path.join(dir, 'installed');
    fs.mkdirSync(releaseDir, { recursive: true });
    fs.mkdirSync(installedDir, { recursive: true });
    for (const unit of ['leaf-kernel.service', 'leaf-execd.service']) {
      const body = `[Unit]\nDescription=${unit}\n`;
      fs.writeFileSync(path.join(releaseDir, unit), body, 'utf8');
      fs.writeFileSync(path.join(installedDir, unit), body, 'utf8');
    }

    const db = openKernelDb(dbPath);
    const now = Date.now();
    try {
      db.raw
        .prepare(`INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('agent1', 'root', 'Agent1', 'idle', ?)`)
        .run(now);
      const ctx = makeDiagCtx(db, {
        runtimeEnv: {
          NODE_ENV: 'test',
          LEAF_SYSTEMD_RELEASE_DIR: releaseDir,
          LEAF_SYSTEMD_INSTALLED_DIR: installedDir,
        },
      });

      // Concurrent probeSystemd: false THEN probeSystemd: true (refresh: false)
      const [resWithoutSysd, resWithSysd] = await Promise.all([
        execSystemDiagnostics(ctx, {
          actorId: 'agent1',
          probeGateway: false,
          probeExecd: false,
          probeSystemd: false,
        }),
        execSystemDiagnostics(ctx, {
          actorId: 'agent1',
          probeGateway: false,
          probeExecd: false,
          probeSystemd: true,
        }),
      ]);
      assert.equal(resWithoutSysd.systemdDrift, undefined, 'caller with probeSystemd:false must not receive systemdDrift');
      assert.ok(resWithSysd.systemdDrift, 'caller with probeSystemd:true must NOT have systemdDrift dropped by singleflight');
      assert.equal(resWithSysd.systemdDrift.status, 'ok');
      assert.equal(resWithSysd.systemdDrift.matchedCount, 2);

      // Reverse overlap: probeSystemd: true THEN probeSystemd: false (refresh: true) ->
      // second caller may coalesce onto first, but systemdDrift MUST be stripped for probeSystemd:false!
      const [resWithSysd2, resWithoutSysd2] = await Promise.all([
        execSystemDiagnostics(ctx, {
          actorId: 'agent1',
          probeGateway: false,
          probeExecd: false,
          probeSystemd: true,
          refresh: true,
        }),
        execSystemDiagnostics(ctx, {
          actorId: 'agent1',
          probeGateway: false,
          probeExecd: false,
          probeSystemd: false,
          refresh: true,
        }),
      ]);
      assert.equal(resWithSysd2.systemdDrift?.status, 'ok');
      assert.equal(resWithoutSysd2.systemdDrift, undefined, 'coalesced caller with probeSystemd:false must have systemdDrift stripped');
    } finally {
      await shutdownSystemDiagnosticsWorker();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('R2 B1: never poisons worker cache via lastRoDataVersion on concurrent in-place UPDATE or non-tail DELETE after t0 hint capture', () => {
    const dir = makeTmpDir('i3624-r2-b1-ro-dv-');
    const dbPath = path.join(dir, 'state.db');
    const writerDb = openKernelDb(dbPath);
    const roDb = openReadOnlyDb(dbPath, { busyTimeoutMs: 5000, cacheSizeKb: 8192 });
    const now = Date.now();
    const actor = { id: 'agent1', kind: 'root', project_id: null };
    try {
      const cleanMeta = JSON.stringify({ usage: { inputTokens: 100, contextTokens: 1000 }, contextTokens: 1000 });
      const badTelemetryMeta = JSON.stringify({ usage: { inputTokens: 100, contextTokens: 0 }, contextTokens: 0 });
      writerDb.inTransaction(() => {
        writerDb.raw
          .prepare(`INSERT INTO actors (id, kind, name, parent_id, project_id, status, updated_at) VALUES (?, ?, ?, ?, ?, 'idle', ?)`)
          .run('agent1', 'root', 'Agent1', null, null, now);
        writerDb.raw
          .prepare(`INSERT INTO actors (id, kind, name, parent_id, project_id, status, updated_at) VALUES (?, ?, ?, ?, ?, 'idle', ?)`)
          .run('w1', 'worker', 'W1', 'agent1', 'agent1', now);
        const ins = writerDb.raw.prepare(
          `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta)
           VALUES (?, 'w1', 'assistant', 'assistant', 'ok', ?, ?)`,
        );
        for (let i = 1; i <= 10; i += 1) {
          ins.run(`m-${i}`, now - (20 - i) * 1000, cleanMeta);
        }
      });

      // Warm roDb at 10 clean rows (lastRoDataVersion = dv0, mutGen = 0, insGen = 0)
      const h0 = captureMessagesMetaSyncHint(writerDb.raw);
      assert.ok(h0 && h0.maxRowid === 10);
      const warm = evaluateSelfAuditOnDb(roDb, dbPath, null, actor, now, h0);
      assert.equal(warm.invariants.checks.find((c) => c.law === 'telemetry_conservation')?.count, 0);

      // Case 1: Concurrent in-place UPDATE after t0 hint capture (maxRowid stays 10, localDv advances)
      const h1BeforeUpdate = captureMessagesMetaSyncHint(writerDb.raw);
      assert.ok(h1BeforeUpdate && h1BeforeUpdate.mutGen === 0 && h1BeforeUpdate.maxRowid === 10);
      writerDb.raw.prepare(`UPDATE messages_meta SET meta = ? WHERE id = 'm-3'`).run(badTelemetryMeta);

      // Eval 1 uses stale h1 (t0) -> MUST NOT stamp localDv as full-scanned!
      evaluateSelfAuditOnDb(roDb, dbPath, null, actor, now, h1BeforeUpdate);

      // Eval 2 uses fresh h2 (mutGen=1, same localDv as Eval 1) -> MUST detect UPDATE & report count=1!
      const h2AfterUpdate = captureMessagesMetaSyncHint(writerDb.raw);
      assert.ok(h2AfterUpdate && h2AfterUpdate.mutGen === 1 && h2AfterUpdate.maxRowid === 10);
      const eval2 = evaluateSelfAuditOnDb(roDb, dbPath, null, actor, now, h2AfterUpdate);
      assert.equal(
        eval2.invariants.checks.find((c) => c.law === 'telemetry_conservation')?.count,
        1,
        'Eval 2 must invalidate on mutGen=1 instead of short-circuiting via stale lastRoDataVersion',
      );

      // Eval 3 after appending clean row m-11 -> MUST match writer ground truth (count=1)
      writerDb.raw
        .prepare(
          `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta)
           VALUES ('m-11', 'w1', 'assistant', 'assistant', 'ok', ?, ?)`,
        )
        .run(now - 5000, cleanMeta);
      const h3AfterAppend = captureMessagesMetaSyncHint(writerDb.raw);
      const eval3 = evaluateSelfAuditOnDb(roDb, dbPath, null, actor, now, h3AfterAppend);
      const gtUpdate = evaluateSelfAuditOnDb(writerDb.raw, dbPath, null, actor, now);
      assert.equal(
        eval3.invariants.checks.find((c) => c.law === 'telemetry_conservation')?.count,
        gtUpdate.invariants.checks.find((c) => c.law === 'telemetry_conservation')?.count,
      );
      assert.equal(eval3.invariants.checks.find((c) => c.law === 'telemetry_conservation')?.count, 1);

      // Case 2: Concurrent non-tail DELETE after t0 hint capture (delete m-3 violation; maxRowid stays 11)
      const h4BeforeDelete = captureMessagesMetaSyncHint(writerDb.raw);
      assert.ok(h4BeforeDelete && h4BeforeDelete.mutGen === 1 && h4BeforeDelete.maxRowid === 11);
      writerDb.raw.prepare(`DELETE FROM messages_meta WHERE id = 'm-3'`).run();

      // Eval 1 uses stale h4 (t0) -> MUST NOT stamp post-delete localDv as full-scanned!
      evaluateSelfAuditOnDb(roDb, dbPath, null, actor, now, h4BeforeDelete);

      // Eval 2 uses fresh h5 (mutGen=2, same localDv as Eval 1) -> MUST clear deleted violation to count=0!
      const h5AfterDelete = captureMessagesMetaSyncHint(writerDb.raw);
      assert.ok(h5AfterDelete && h5AfterDelete.mutGen === 2 && h5AfterDelete.maxRowid === 11);
      const evalAfterDelete = evaluateSelfAuditOnDb(roDb, dbPath, null, actor, now, h5AfterDelete);
      assert.equal(
        evalAfterDelete.invariants.checks.find((c) => c.law === 'telemetry_conservation')?.count,
        0,
        'Eval 2 must invalidate on mutGen=2 and clear deleted non-tail violation',
      );
      const gtDelete = evaluateSelfAuditOnDb(writerDb.raw, dbPath, null, actor, now);
      assert.equal(
        evalAfterDelete.invariants.checks.find((c) => c.law === 'telemetry_conservation')?.count,
        gtDelete.invariants.checks.find((c) => c.law === 'telemetry_conservation')?.count,
      );
    } finally {
      roDb.close();
      writerDb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

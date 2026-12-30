// Consolidated runner auth-required hold & Feishu tiered alerts, root slot protection,
// multi-runner fairness, runner.hello/root slots receipt, and runner/CLI resilience contracts.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createRecordingKernel } from '../../runner/test/helpers/contracts.ts';
import {
  KernelClient,
  KernelServer,
  openKernelDb,
  startKernel,
  readEffectiveCapacityFromDb,
  RUNNER_CAPACITY_META_KEY,
} from '../../kernel/src/index.ts';
import { runFixtureTurn } from '../../runner/test/helpers/mock-turn.ts';
import { runTurnLoop } from '../../runner/src/runner-loop.ts';
import {
  BoundaryClient,
  DefaultFirstEnabledPolicy,
  ReadOnlyLocalStore,
  RuntimeRegistry,
  ScheduleWindowRotationPolicy,
  type RuntimeProfile,
  type RuntimeLease,
  type AgyCliExecRequest,
  type ShiftScheduleConfig,
  type TurnSummary,
  settleSlotAuthExpiredLease,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
} from '../../runner/src/index.ts';
import { settleRunnerTurnSummary, type RunnerTurnState, handleRunnerTurnFailure } from '../src/runner-turn-outcome.ts';
import crypto from 'node:crypto';
import http from 'node:http';
import { type AddressInfo } from 'node:net';
import { feishuControlPlugin } from '../../adapter-feishu/src/index.ts';
import { GatewayServer } from '../../gateway/src/index.ts';
import { startRunnerLoop, computePollErrorBackoffMs, pruneTerminalActorTurnState } from '../src/runner-daemon.ts';
import { DEFAULT_ROOT_RESERVED_SLOTS, RunnerSlotManager } from '../src/runner-slot-manager.ts';
import { waitFor, waitForCondition, waitForValue } from './helpers/async.ts';
import { PolicyStore } from '../../platform/src/index.ts';
import { git, initTempGitRepo } from './helpers/git.ts';
import { startCtxKernel } from './helpers/kernel.ts';
import { runCtx } from './helpers/stdio.ts';
import { loadLeafUpConfig, parseLeafSandboxMode } from '../src/config.ts';
import { resolveGatewayUrl } from '../src/ctx/commands/diag.ts';
import { parseDelegateNativeFlags } from '../src/ctx/commands/work-args.ts';
import { queryPipelineDbSnapshot } from '../src/ctx/commands/work-ps-pipeline.ts';
import { parseCliArgs } from '../src/ctx/env.ts';
import { runCtxMain } from '../src/ctx/index.ts';
import { buildLocalInlineEnv } from '../src/local-inline.ts';
import { readLocalInlineRuntimeState } from '../src/local-lifecycle.ts';
import { spawnManaged, startLeafStack, stopChild } from '../src/supervisor.ts';
import { cleanCtxTestEnv } from './helpers/clean-ctx-env.ts';
import { makeTmpDir } from './helpers/tmp.ts';

function makeSummary(actorId: string, reason: string, retryAfterMs?: number): TurnSummary {
  return {
    status: 'failed',
    reason,
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    actorId,
    sessionId: 'sess-auth-1',
    turnId: 'turn-auth-1',
    stepsCompleted: 0,
    drainedInboxSeqs: [],
    readTraceBodies: {},
    sealedCalls: 0,
    storeStats: { sqliteReads: 0, casReads: 0, casHits: 0, expiredPlaceholders: 0, ipcReads: 0 as const },
    ipcSent: {},
    committedSeq: 0,
  };
}

describe('P1-2: delegate_auth_required immediately holds actor when no healthy failover slot exists', () => {
  it('holds single-slot Devin worker on 1st delegate_auth_required:devin with 1 clear alert, stops cross-runner rescheduling, and recovers cleanly via actor.resume', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-p1-2-auth-hold-'));
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const sockPath = path.join(tmpDir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const cleanEnv = cleanCtxTestEnv({ HOME: tmpDir });
    const kdb = openKernelDb(dbPath);
    const server = new KernelServer(kdb, { socketPath: sockPath, tracesDir, groupCommitMs: 1, idleSweepIntervalMs: 0, env: cleanEnv, authToken: null });
    const kClient = new KernelClient(sockPath, { env: cleanEnv, authToken: null });
    const bClient = new BoundaryClient(sockPath, { env: cleanEnv, authToken: null });
    const roStore = new ReadOnlyLocalStore({ dbPath, tracesDir });

    try {
      await server.start();
      await kClient.connect();
      await bClient.connect();

      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle', model: 'agy/gemini-4-neon', workDir: tmpDir },
      });
      await kClient.request({
        op: 'actor.upsert',
        actor: {
          id: 'del-devin-1',
          kind: 'worker',
          name: 'DevinWorker',
          parentId: 'agent1',
          status: 'idle',
          model: 'delegate:devin/gpt-6-3',
          workDir: tmpDir,
        },
      });
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'del-devin-1', senderId: 'agent1', kind: 'input', payload: { text: 'run devin task' } },
      });

      const state: RunnerTurnState = {
        actorCooldownUntil: new Map(),
        actorFailures: new Map(),
        actorErrorStatusVisible: new Set(),
        actorFastFailoverHops: new Map(),
      };
      const emitted: Array<Record<string, unknown>> = [];

      // First failure (single-slot retryAfterMs=60_000 -> no healthy failover slot)
      await settleRunnerTurnSummary({
        summary: makeSummary('del-devin-1', 'delegate_auth_required:devin', 60_000),
        actorId: 'del-devin-1',
        actorName: 'DevinWorker',
        parentId: 'agent1',
        client: bClient,
        store: roStore,
        runnerId: 'runner-1',
        pollMs: 100,
        busySkipCooldownMs: 1_000,
        emit: (ev) => emitted.push(ev),
        signalWakeup: () => {},
        state,
        flags: { quarantinedDuringTurn: false, circuitBrokenDuringTurn: false, providerCircuitOpenDuringTurn: false },
      });

      assert.equal(emitted.length, 1);
      assert.equal(emitted[0]!.status, 'held');
      assert.equal(emitted[0]!.holdReason, 'auth_required:devin');
      assert.equal(emitted[0]!.backoffMs, 0);

      // Kernel DB MUST immediately mark actor status='held' so runner-2/runner-3 never re-claim it!
      const actorAfter = roStore.actors.get('del-devin-1');
      assert.equal(actorAfter?.status, 'held');
      assert.match(actorAfter?.statusLine ?? '', /auth_required:devin/);

      const candidates = roStore.findCandidateActors(Date.now() + 120_000);
      assert.equal(candidates.includes('del-devin-1'), false, 'held worker must never be re-dispatched by any runner');

      // Parent receives exactly ONE clear auth alert (even if settleRunnerTurnSummary were called again)
      const alerts = roStore.inbox.peek('agent1', 20).filter((m) => m.kind === 'alert');
      assert.equal(alerts.length, 1);
      assert.equal(alerts[0]!.dedupKey, 'runner_auth_hold:del-devin-1:devin');
      assert.match(String(alerts[0]!.payload.text ?? ''), /auth_required:devin/);
      assert.match(String(alerts[0]!.payload.text ?? ''), /devin/);

      // After human logs in and runs `ctx actor resume`, actor returns to idle and fault statusLine clears
      await kClient.request({ op: 'actor.resume', actorId: 'del-devin-1' });
      const resumed = roStore.actors.get('del-devin-1');
      assert.equal(resumed?.status, 'idle');
      assert.equal(resumed?.statusLine, null);
    } finally {
      roStore.close();
      await bClient.close().catch(() => {});
      await kClient.close().catch(() => {});
      await server.close();
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('preserves bounded fast failover when healthy authenticated slots exist, then immediately holds once failover hops are exhausted', async t => {
    const { client, store, requests } = await createRecordingKernel(t, ['w-multi-agy'], 'agent1');
    const state: RunnerTurnState = {
      actorCooldownUntil: new Map(),
      actorFailures: new Map(),
      actorErrorStatusVisible: new Set(),
      actorFastFailoverHops: new Map(),
    };
    const emitted: Array<Record<string, unknown>> = [];

    // 3 bounded fast failover hops (retryAfterMs=1000 -> healthy slot available in pool)
    for (let i = 1; i <= 3; i += 1) {
      await settleRunnerTurnSummary({
        summary: makeSummary('w-multi-agy', 'delegate_auth_required:agy', 1_000),
        actorId: 'w-multi-agy',
        parentId: 'agent1',
        client,
        store,
        runnerId: 'runner-1',
        pollMs: 100,
        busySkipCooldownMs: 1_000,
        emit: (ev) => emitted.push(ev),
        signalWakeup: () => {},
        state,
        flags: { quarantinedDuringTurn: false, circuitBrokenDuringTurn: false, providerCircuitOpenDuringTurn: false },
      });
      assert.equal(emitted.at(-1)?.status, 'backoff');
      assert.equal(emitted.at(-1)?.fastFailoverHop, i);
    }
    assert.equal(requests.filter((r) => r.op === 'inbox.post').length, 0, 'no login-hold alert while fast failover succeeds');

    // 4th failure exhausts fast failover hops -> immediately holds actor + sends 1 alert (never enters 429 retry loop)
    await settleRunnerTurnSummary({
      summary: makeSummary('w-multi-agy', 'delegate_auth_required:agy', 1_000),
      actorId: 'w-multi-agy',
      parentId: 'agent1',
      client,
      store,
      runnerId: 'runner-1',
      pollMs: 100,
      busySkipCooldownMs: 1_000,
      emit: (ev) => emitted.push(ev),
      signalWakeup: () => {},
      state,
      flags: { quarantinedDuringTurn: false, circuitBrokenDuringTurn: false, providerCircuitOpenDuringTurn: false },
    });

    assert.equal(emitted.at(-1)?.status, 'held');
    assert.equal(emitted.at(-1)?.holdReason, 'auth_required:agy');
    const finalQuarantine = [...requests].reverse().find((r) => r.op === 'actor.quarantine');
    assert.equal(finalQuarantine?.fatal, true);
    assert.equal(finalQuarantine?.countTowardsGlobalCb, false);
    assert.equal(finalQuarantine?.reason, 'auth_required:agy');
    assert.equal(store.actors.get('w-multi-agy')?.status, 'held');

    const alertPosts = requests.filter((r) => r.op === 'inbox.post');
    assert.equal(alertPosts.length, 1);
  });

  it('still delivers the deduplicated auth_required login alert even after prior non-auth failures set actorErrorStatusVisible (P2-4)', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-p2-4-auth-alert-'));
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const sockPath = path.join(tmpDir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const cleanEnv = cleanCtxTestEnv({ HOME: tmpDir });
    const kdb = openKernelDb(dbPath);
    const server = new KernelServer(kdb, { socketPath: sockPath, tracesDir, groupCommitMs: 1, idleSweepIntervalMs: 0, env: cleanEnv, authToken: null });
    const kClient = new KernelClient(sockPath, { env: cleanEnv, authToken: null });
    const bClient = new BoundaryClient(sockPath, { env: cleanEnv, authToken: null });
    const roStore = new ReadOnlyLocalStore({ dbPath, tracesDir });

    try {
      await server.start();
      await kClient.connect();
      await bClient.connect();

      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle', model: 'agy/gemini-4-neon', workDir: tmpDir },
      });
      await kClient.request({
        op: 'actor.upsert',
        actor: {
          id: 'del-devin-prior-fail',
          kind: 'worker',
          name: 'DevinPriorFail',
          parentId: 'agent1',
          status: 'idle',
          model: 'delegate:devin/gpt-6-3',
          workDir: tmpDir,
        },
      });

      const state: RunnerTurnState = {
        actorCooldownUntil: new Map(),
        actorFailures: new Map(),
        actorErrorStatusVisible: new Set(),
        actorFastFailoverHops: new Map(),
      };
      const emitted: Array<Record<string, unknown>> = [];

      // Trigger 2 prior non-auth failures (failures >= 2 sets actorErrorStatusVisible)
      for (let i = 0; i < 2; i += 1) {
        await settleRunnerTurnSummary({
          summary: { ...makeSummary('del-devin-prior-fail', 'delegate_exit_code:1'), failureDetail: 'invalid ACP option' },
          actorId: 'del-devin-prior-fail',
          actorName: 'DevinPriorFail',
          parentId: 'agent1',
          client: bClient,
          store: roStore,
          runnerId: 'runner-1',
          pollMs: 100,
          busySkipCooldownMs: 1_000,
          emit: (ev) => emitted.push(ev),
          signalWakeup: () => {},
          state,
          flags: { quarantinedDuringTurn: false, circuitBrokenDuringTurn: false, providerCircuitOpenDuringTurn: false },
        });
      }
      assert.equal(
        state.actorErrorStatusVisible.has('del-devin-prior-fail'),
        true,
        'prior >= 2 non-auth failures must mark actorErrorStatusVisible',
      );

      assert.equal(emitted[0]?.reason, 'delegate_exit_code:1');
      assert.equal(emitted[0]?.failureDetail, 'invalid ACP option');
      assert.match(roStore.actors.get('del-devin-prior-fail')?.statusLine ?? '', /invalid ACP option/);

      // Now hit delegate_auth_required:devin twice -> must hold AND emit exactly 1 deduplicated login alert!
      for (let i = 0; i < 2; i += 1) {
        await settleRunnerTurnSummary({
          summary: makeSummary('del-devin-prior-fail', 'delegate_auth_required:devin', 60_000),
          actorId: 'del-devin-prior-fail',
          actorName: 'DevinPriorFail',
          parentId: 'agent1',
          client: bClient,
          store: roStore,
          runnerId: 'runner-1',
          pollMs: 100,
          busySkipCooldownMs: 1_000,
          emit: (ev) => emitted.push(ev),
          signalWakeup: () => {},
          state,
          flags: { quarantinedDuringTurn: false, circuitBrokenDuringTurn: false, providerCircuitOpenDuringTurn: false },
        });
      }

      assert.equal(emitted.at(-1)?.status, 'held');
      assert.equal(emitted.at(-1)?.holdReason, 'auth_required:devin');

      const actorAfter = roStore.actors.get('del-devin-prior-fail');
      assert.equal(actorAfter?.status, 'held');
      assert.match(actorAfter?.statusLine ?? '', /auth_required:devin/);

      const authAlerts = roStore.inbox
        .peek('agent1', 20)
        .filter((m) => m.kind === 'alert' && m.dedupKey === 'runner_auth_hold:del-devin-prior-fail:devin');
      assert.equal(
        authAlerts.length,
        1,
        'parent must receive exactly 1 deduplicated auth_required login alert even after prior non-auth failures',
      );
      assert.match(String(authAlerts[0]!.payload.text ?? ''), /auth_required:devin/);
    } finally {
      roStore.close();
      await bClient.close().catch(() => {});
      await kClient.close().catch(() => {});
      await server.close();
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('does NOT permanently hold actor when slot A fails auth_required while slot B only has a temporary family 429 cooldown', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i3717-p1-04-cli-'));
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const sockPath = path.join(tmpDir, 'kernel.sock');
    const settingsPath = path.join(tmpDir, 'settings.json');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.writeFileSync(settingsPath, JSON.stringify({ rootRuntime: 'agy-cli' }));

    const seedA = path.join(tmpDir, 'seed-a');
    const seedB = path.join(tmpDir, 'seed-b');
    fs.mkdirSync(path.join(seedA, '.gemini'), { recursive: true });
    fs.mkdirSync(path.join(seedB, '.gemini'), { recursive: true });
    fs.writeFileSync(path.join(seedA, '.gemini', 'settings.json'), '{}');
    fs.writeFileSync(path.join(seedB, '.gemini', 'settings.json'), '{}');

    const cleanEnv = cleanCtxTestEnv({ HOME: tmpDir });
    const kdb = openKernelDb(dbPath);
    const server = new KernelServer(kdb, { socketPath: sockPath, tracesDir, groupCommitMs: 1, idleSweepIntervalMs: 0, env: cleanEnv, authToken: null });
    const kClient = new KernelClient(sockPath, { env: cleanEnv, authToken: null });
    const bClient = new BoundaryClient(sockPath, { env: cleanEnv, authToken: null });
    const roStore = new ReadOnlyLocalStore({ dbPath, tracesDir });

    try {
      await server.start();
      await kClient.connect();
      await bClient.connect();

      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle', model: 'agy/gemini-4-neon', workDir: tmpDir },
      });
      await kClient.request({
        op: 'issue.create',
        issue: { id: 'I3717', num: 3717, title: 'probe', status: 'doing', projectId: 'agent1' },
      });
      await kClient.request({
        op: 'actor.upsert',
        actor: {
          id: 'w-mixed-auth-cd',
          kind: 'worker',
          name: 'MixedWorker',
          parentId: 'agent1',
          status: 'idle',
          model: 'agy/gemini-4-neon',
          workDir: tmpDir,
          issueId: 'I3717',
        },
      });
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-mixed-auth-cd', senderId: 'agent1', kind: 'delegate', refId: 'I3717', payload: { goal: 'test' } },
      });

      const registry = new RuntimeRegistry({
        profiles: [
          { id: 'slot-a', agentType: 'agy', enabled: true, seedHomeDir: seedA, upstreamProxyUrl: 'http://127.0.0.1:19801', maxConcurrency: 1, weight: 1 },
          { id: 'slot-b', agentType: 'agy', enabled: true, seedHomeDir: seedB, upstreamProxyUrl: 'http://127.0.0.1:19802', maxConcurrency: 1, weight: 1 },
        ],
        policy: new DefaultFirstEnabledPolicy(),
        env: {},
      });
      registry.recordRateLimit429('slot-b', { modelFamily: 'gemini', retryAfterMs: 60_000, nowMs: Date.now() });

      const summary = await runTurnLoop({
        actorId: 'w-mixed-auth-cd',
        sessionId: 'sess-mixed-1',
        dbPath,
        socketPath: sockPath,
        tracesDir,
        settingsPath,
        existingClient: bClient,
        existingStore: roStore,
        runtimeRegistry: registry,
        env: {},
        agyCliExecutor: async () => ({
          exitCode: 1,
          stderr: "Error: authentication required. Run 'agy' to log in, then retry.",
          durationMs: 1,
        }),
      });

      assert.equal(summary.status, 'failed');
      assert.equal(summary.reason, 'agy_cli_rate_limited_429');
      assert.ok((summary.retryAfterMs ?? 0) > 30_000);

      const state: RunnerTurnState = {
        actorCooldownUntil: new Map(),
        actorFailures: new Map(),
        actorErrorStatusVisible: new Set(),
        actorFastFailoverHops: new Map(),
      };
      const emitted: Array<Record<string, unknown>> = [];
      await settleRunnerTurnSummary({
        summary,
        actorId: 'w-mixed-auth-cd',
        actorName: 'MixedWorker',
        parentId: 'agent1',
        client: bClient,
        store: roStore,
        runnerId: 'runner-1',
        pollMs: 100,
        busySkipCooldownMs: 1_000,
        emit: (ev) => emitted.push(ev),
        signalWakeup: () => {},
        state,
        flags: { quarantinedDuringTurn: false, circuitBrokenDuringTurn: false, providerCircuitOpenDuringTurn: false },
      });

      assert.equal(emitted.at(-1)?.status, 'backoff');
      assert.equal(roStore.actors.get('w-mixed-auth-cd')?.status, 'idle', 'actor must stay idle (temporary backoff), NOT permanently held');
      const later = Date.now() + 65_000;
      assert.equal(
        roStore.findCandidateActors(later).includes('w-mixed-auth-cd'),
        true,
        'actor must remain schedulable once slot-b cooldown expires',
      );
      const nextAcq = registry.acquire({
        agentType: 'agy',
        actorId: 'w-mixed-auth-cd',
        actorKind: 'worker',
        modelFamily: 'gemini',
        priorRuntimeId: null,
        priorSessionId: null,
        priorLastTurnAtMs: null,
        priorCompacted: false,
        nowMs: later,
      });
      assert.equal(nextAcq.ok, true);
      if (nextAcq.ok) {
        assert.equal(nextAcq.lease.runtime.id, 'slot-b');
        nextAcq.lease.release();
      }
    } finally {
      roStore.close();
      await bClient.close().catch(() => {});
      await kClient.close().catch(() => {});
      await server.close();
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('16-hop auth cap with full ScheduleWindowRotationPolicy shift (profile cap 2 / shift cap 1 AND control 1/1) settles busy/idle, never held', async () => {
    for (const s20ProfileCap of [2, 1] as const) {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `leaf-i3717-r3-p1-04-cap${s20ProfileCap}-`));
      const dbPath = path.join(tmpDir, 'state.db');
      const tracesDir = path.join(tmpDir, 'traces');
      const sockPath = path.join(tmpDir, 'kernel.sock');
      const settingsPath = path.join(tmpDir, 'settings.json');
      fs.mkdirSync(tracesDir, { recursive: true });
      fs.writeFileSync(settingsPath, JSON.stringify({ rootRuntime: 'agy-cli' }));

      const cleanEnv = cleanCtxTestEnv({ HOME: tmpDir });
      const kdb = openKernelDb(dbPath);
      const server = new KernelServer(kdb, { socketPath: sockPath, tracesDir, groupCommitMs: 1, idleSweepIntervalMs: 0, env: cleanEnv, authToken: null });
      await server.start();
      const kClient = new KernelClient(sockPath, { env: cleanEnv, authToken: null });
      const bClient = new BoundaryClient(sockPath, { env: cleanEnv, authToken: null });
      const roStore = new ReadOnlyLocalStore({ dbPath, tracesDir });

      try {
        await kClient.connect();
        await bClient.connect();
        await kClient.request({
          op: 'actor.upsert',
          actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle', model: 'agy/gemini-4-neon', workDir: tmpDir },
        });
        await kClient.request({
          op: 'issue.create',
          issue: { id: 'I3717', num: 3717, title: 'r3-p1-04', status: 'doing', projectId: 'agent1' },
        });
        await kClient.request({
          op: 'actor.upsert',
          actor: {
            id: 'w-shift-cap',
            kind: 'worker',
            name: 'ShiftCapWorker',
            parentId: 'agent1',
            status: 'idle',
            model: 'agy/gemini-4-neon',
            workDir: tmpDir,
            issueId: 'I3717',
          },
        });
        await kClient.request({
          op: 'inbox.post',
          message: { targetActorId: 'w-shift-cap', senderId: 'agent1', kind: 'delegate', refId: 'I3717', payload: { goal: 'shift-cap-work' } },
        });

        const profiles: RuntimeProfile[] = Array.from({ length: 20 }, (_, i) => {
          const id = `s${String(i + 1).padStart(2, '0')}`;
          const seed = path.join(tmpDir, `seed-${id}`);
          fs.mkdirSync(path.join(seed, '.gemini'), { recursive: true });
          fs.writeFileSync(path.join(seed, '.gemini', 'settings.json'), JSON.stringify({ runtime: id }));
          return {
            id,
            agentType: 'agy',
            enabled: true,
            seedHomeDir: seed,
            upstreamProxyUrl: `http://127.0.0.1:${19801 + i}`,
            maxConcurrency: i === 19 ? s20ProfileCap : 1,
            weight: 1,
          };
        });
        const schedule: ShiftScheduleConfig = {
          timezone: 'UTC',
          maxJitterMinutes: 0,
          hostMaxConcurrency: 20,
          shifts: profiles.map((p) => ({
            runtimeId: p.id,
            activeStart: '00:00',
            drainStart: '23:59',
            shiftEnd: '23:59',
            maxConcurrency: 1,
            weight: 1,
          })),
        };
        // Pin registry clock to yesterday's UTC midday: strictly ACTIVE for every 00:00..23:59 shift
        // and intentionally offset from wall-clock Date.now() so any split-brain clock drift fails immediately.
        const nowDate = new Date();
        const baseNow = Date.UTC(nowDate.getUTCFullYear(), nowDate.getUTCMonth(), nowDate.getUTCDate() - 1, 12, 0, 0);
        const registry = new RuntimeRegistry({
          profiles,
          policy: new ScheduleWindowRotationPolicy(schedule),
          now: () => baseNow,
          env: {},
        });

        // Hold 1 lease on s20 (occupying its full shift cap=1, even when profile cap=2)
        const holdS20 = registry.acquire({
          agentType: 'agy',
          actorId: 'holder-s20',
          actorKind: 'worker',
          modelFamily: 'gemini',
          priorRuntimeId: 's20',
          priorSessionId: null,
          priorLastTurnAtMs: null,
          priorCompacted: false,
          nowMs: baseNow,
        });
        assert.equal(holdS20.ok, true);
        if (holdS20.ok) assert.equal(holdS20.lease.runtime.id, 's20');

        const state: RunnerTurnState = {
          actorCooldownUntil: new Map(),
          actorFailures: new Map(),
          actorErrorStatusVisible: new Set(),
          actorFastFailoverHops: new Map(),
        };
        const emitted: Array<Record<string, unknown>> = [];
        let invocation = 0;
        const turn4Slots = new Set<string>();
        const runOneTurn = async (turnIdx: number) => {
          const summary = await runTurnLoop({
            actorId: 'w-shift-cap',
            sessionId: `sess-shift-${turnIdx}`,
            dbPath,
            socketPath: sockPath,
            tracesDir,
            settingsPath,
            existingClient: bClient,
            existingStore: roStore,
            runtimeRegistry: registry,
            env: {},
            agyCliExecutor: async (req) => {
              invocation += 1;
              const slotProxy = req.env.HTTPS_PROXY || req.env.HTTP_PROXY || '';
              if (turnIdx === 4 && slotProxy) turn4Slots.add(slotProxy);
              if (invocation <= 3) {
                return {
                  exitCode: 1,
                  stderr: 'HTTP 429 RESOURCE_EXHAUSTED Retry-After: 120',
                  durationMs: 1,
                };
              }
              return {
                exitCode: 1,
                stderr: "Error: authentication required. Run 'agy' to log in, then retry.",
                durationMs: 1,
              };
            },
          });
          await settleRunnerTurnSummary({
            summary,
            actorId: 'w-shift-cap',
            actorName: 'ShiftCapWorker',
            parentId: 'agent1',
            client: bClient,
            store: roStore,
            runnerId: 'runner-shift',
            pollMs: 100,
            busySkipCooldownMs: 1_000,
            emit: (ev) => emitted.push(ev),
            signalWakeup: () => {},
            state,
            flags: { quarantinedDuringTurn: false, circuitBrokenDuringTurn: false, providerCircuitOpenDuringTurn: false },
          });
          return summary;
        };

        // Turns 1..3 hit 429 on 3 distinct slots -> 1,000ms fast-failover hint consuming all 3 CLI fast hops
        for (let t = 1; t <= 3; t += 1) {
          const s = await runOneTurn(t);
          assert.equal(s.status, 'failed');
          assert.equal(s.reason, 'agy_cli_rate_limited_429');
          assert.equal(s.retryAfterMs, 1_000);
          const until = state.actorCooldownUntil.get('w-shift-cap') ?? 0;
          const waitMs = Math.max(0, until - Date.now()) + 60;
          await new Promise((r) => setTimeout(r, waitMs));
        }
        assert.equal(state.actorFastFailoverHops?.get('w-shift-cap'), 3, `cap=${s20ProfileCap}: 3 fast hops consumed before turn 4`);

        // Turn 4 invokes 16 distinct slots with auth failure -> hits 16-hop cap while s20 is at shift cap=1!
        const sum4 = await runOneTurn(4);
        assert.equal(turn4Slots.size, 16, `cap=${s20ProfileCap}: turn 4 must invoke 16 distinct slots`);
        assert.equal(sum4.status, 'busy', `cap=${s20ProfileCap}: must return busy (NOT failed/agy_cli_auth_required)`);
        assert.equal(sum4.reason, 'runtime_at_capacity', `cap=${s20ProfileCap}: must propagate live policy all_at_capacity`);
        assert.equal(sum4.drainedInboxSeqs.length, 0);

        // Actor MUST remain idle (NEVER held!), all 4 attempts 'released', message pending
        assert.equal(roStore.actors.get('w-shift-cap')?.status, 'idle', `cap=${s20ProfileCap}: actor must stay idle, NOT held`);
        const attemptStatuses = kdb.raw
          .prepare(`SELECT status FROM turn_attempt_inbox WHERE actor_id = ? ORDER BY attempt_id`)
          .all('w-shift-cap') as Array<{ status: string }>;
        assert.deepEqual(attemptStatuses.map((r) => r.status), ['released', 'released', 'released', 'released']);
        assert.equal(roStore.inbox.peek('w-shift-cap', 10).length, 1);

        // Free s20 holder -> s20 immediately grants AND actor is a schedulable candidate at +65s and +24h
        if (holdS20.ok) holdS20.lease.release();
        const now = Date.now();
        const acqAfterFree = registry.acquire({
          agentType: 'agy',
          actorId: 'w-shift-cap',
          actorKind: 'worker',
          modelFamily: 'gemini',
          priorRuntimeId: null,
          priorSessionId: null,
          priorLastTurnAtMs: null,
          priorCompacted: false,
          nowMs: baseNow,
        });
        assert.equal(acqAfterFree.ok, true, `cap=${s20ProfileCap}: s20 must grant immediately after holder releases`);
        if (acqAfterFree.ok) {
          assert.equal(acqAfterFree.lease.runtime.id, 's20');
          acqAfterFree.lease.release();
        }
        assert.equal(
          roStore.findCandidateActors(now + 65_000).includes('w-shift-cap'),
          true,
          `cap=${s20ProfileCap}: actor must be schedulable at +65s`,
        );
        assert.equal(
          roStore.findCandidateActors(now + 24 * 60 * 60_000).includes('w-shift-cap'),
          true,
          `cap=${s20ProfileCap}: actor must be schedulable at +24h`,
        );
      } finally {
        roStore.close();
        await bClient.close().catch(() => {});
        await kClient.close().catch(() => {});
        await server.close();
        kdb.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    }
  });
});

interface SentFeishuMessage {
  receiveId: string | null;
  msgType: string | null;
  text: string;
  uuid: string | null;
}

async function startMockFeishuServer(): Promise<{
  baseUrl: string;
  sent: SentFeishuMessage[];
  close(): Promise<void>;
}> {
  const sent: SentFeishuMessage[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const raw = Buffer.concat(chunks).toString('utf8');
      if (req.method === 'POST' && url.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 0, msg: 'ok', tenant_access_token: `tok_${crypto.randomBytes(4).toString('hex')}`, expire: 7200 }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/open-apis/im/v1/messages') {
        const body = JSON.parse(raw || '{}') as { receive_id?: string; msg_type?: string; content?: string; uuid?: string };
        let text = '';
        try {
          const parsed = JSON.parse(body.content ?? '{}') as {
            text?: string;
            zh_cn?: { content?: Array<Array<{ tag?: string; text?: string }>> };
          };
          text = parsed.text ?? parsed.zh_cn?.content?.[0]?.[0]?.text ?? '';
        } catch {
          text = '';
        }
        sent.push({
          receiveId: body.receive_id ?? null,
          msgType: body.msg_type ?? null,
          text,
          uuid: body.uuid ?? null,
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 0, msg: 'ok', data: { message_id: `om_i3765_${sent.length}` } }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${addr.port}/open-apis`,
    sent,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
  };
}

function makeFourAgyProfiles(baseDir: string): RuntimeProfile[] {
  return ['acct-1', 'acct-2', 'acct-3', 'acct-4'].map((id, idx) => {
    const seedHomeDir = path.join(baseDir, `seed-${id}`);
    fs.mkdirSync(path.join(seedHomeDir, '.gemini'), { recursive: true });
    fs.writeFileSync(path.join(seedHomeDir, '.gemini', 'settings.json'), '{}');
    return {
      id,
      agentType: 'agy',
      enabled: true,
      seedHomeDir,
      upstreamProxyUrl: `http://127.0.0.1:${19601 + idx}`,
      credentialSyncPaths: ['.gemini/settings.json'],
      maxConcurrency: 4,
      weight: 1,
    };
  });
}

describe('Feishu Owner notification under A/B/C tiered auth_required routing and root actor auto-hold', () => {
  it('suppresses Tier C single-slot alerts (remainingHealthy>0), routes Tier B sub-pool exhaustion to system_alert + parentAlert, and delivers Tier A root exhaustion + Master (agent1) held to Feishu with anti-spam dedup and post-recovery re-alerting', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i3765-e2e-'));
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const sockPath = path.join(tmpDir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const cleanEnv = cleanCtxTestEnv({ HOME: tmpDir });
    const kdb = openKernelDb(dbPath);
    const server = new KernelServer(kdb, { socketPath: sockPath, tracesDir, groupCommitMs: 1, idleSweepIntervalMs: 0, env: cleanEnv, authToken: null });
    const kClient = new KernelClient(sockPath, { env: cleanEnv, authToken: null });
    const bClient = new BoundaryClient(sockPath, { env: cleanEnv, authToken: null });
    const roStore = new ReadOnlyLocalStore({ dbPath, tracesDir });
    const mockFeishu = await startMockFeishuServer();

    let gw: GatewayServer | null = null;
    try {
      await server.start();
      await kClient.connect();
      await bClient.connect();

      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle', model: 'agy/gemini-4-neon', workDir: tmpDir },
      });
      await kClient.request({
        op: 'actor.upsert',
        actor: {
          id: 'del-sim-w1',
          kind: 'worker',
          name: 'WorkerAgy',
          parentId: 'agent1',
          status: 'idle',
          model: 'delegate:agy',
          workDir: tmpDir,
        },
      });

      gw = new GatewayServer({
        host: '127.0.0.1',
        port: 0,
        stateDbPath: dbPath,
        tracesDir,
        socketPath: sockPath,
        env: cleanEnv,
        requireAuth: false,
        plugins: [
          {
            plugin: feishuControlPlugin,
            config: {
              appId: 'cli_i3765',
              appSecret: 'sec_i3765',
              apiBase: mockFeishu.baseUrl,
              defaultChatId: 'oc_owner_chat',
              inboundMode: 'webhook',
            },
          },
        ],
        outbound: {
          pollMs: 60_000,
          log: () => {},
        },
      });
      await gw.start();

      // Reproduce live production state: older slots had previously expired days/weeks ago,
      // leaving their legacy `runtime_auth_required:<slot>` keys permanently in `im_delivery_keys`.
      gw.imStateStore.recordDeliveryKey('feishu', 'runtime_auth_required:acct-2', Date.now() - 86_400_000);
      gw.imStateStore.recordDeliveryKey('feishu', 'runtime_auth_required:acct-3', Date.now() - 86_400_000);
      gw.imStateStore.recordDeliveryKey('feishu', 'runtime_auth_required:acct-4', Date.now() - 86_400_000);

      let nowMs = Date.now();
      const registry = new RuntimeRegistry({
        profiles: makeFourAgyProfiles(tmpDir),
        policy: new DefaultFirstEnabledPolicy(),
        dataDir: path.join(tmpDir, 'runtime-state'),
        now: () => nowMs,
      });

      const masterActor = { id: 'agent1', parentId: null, kind: 'root' as const };
      const workerActor = { id: 'del-sim-w1', parentId: 'agent1', kind: 'worker' as const };
      const authFailure = {
        outcome: 'auth_expired' as const,
        reason: "CLI 'agy' requires login",
        errorCode: 'AUTH_REQUIRED',
      };
      const tierCLogs: Array<Record<string, unknown>> = [];

      // Step 1 (Tier C): First slot `acct-1` expires -> remainingHealthy=3, suppressed from Owner Feishu + structured log emitted
      const acq1 = registry.acquire({
        agentType: 'agy',
        actorId: 'del-sim-w1',
        actorKind: 'worker',
        priorRuntimeId: null,
        priorSessionId: null,
        priorLastTurnAtMs: null,
        priorCompacted: false,
        nowMs,
      });
      assert.equal(acq1.ok, true);
      if (!acq1.ok) return;
      assert.equal(acq1.lease.runtime.id, 'acct-1');

      const s1 = settleSlotAuthExpiredLease({
        runtimeLease: acq1.lease,
        slotAuth: authFailure,
        actor: workerActor,
        engine: 'delegate:agy',
        rawCli: 'agy',
        hostname: 'host-test-01',
        onStructuredLog: (rec) => tierCLogs.push(rec),
        nowMs,
      });
      assert.equal(s1.settlement.remainingHealthy, 3);
      assert.equal(s1.settlement.poolExhaustedAlertEmitted, false);
      assert.equal(s1.impactTier, 'C');
      assert.equal(s1.suppressedUserAlert, true);
      assert.equal(s1.alert, undefined, 'Tier C single-slot outage must NOT emit noisy user/Feishu alert');
      assert.equal(s1.parentAlert, undefined);
      assert.equal(tierCLogs.length, 1);
      assert.equal(tierCLogs[0]?.event, 'runner.runtime.auth_required.tier_c_suppressed');
      assert.equal(tierCLogs[0]?.runtimeId, 'acct-1');
      assert.equal(tierCLogs[0]?.remainingHealthy, 3);
      assert.equal(await gw.outbound.pollOnce(), 0);
      assert.equal(mockFeishu.sent.length, 0);

      // Step 2: Remaining 3 slots (`acct-2`, `acct-3`, `acct-4`) fail sequentially down to remainingHealthy=0.
      // Slots with remainingHealthy > 0 stay Tier C (suppressed); the final root-pool slot triggers Tier A to Owner Feishu.
      for (const [expectedSlot, expectedRemaining] of [
        ['acct-2', 2],
        ['acct-3', 1],
        ['acct-4', 0],
      ] as const) {
        nowMs += 1_000;
        const acq = registry.acquire({
          agentType: 'agy',
          actorId: 'agent1',
          actorKind: 'root',
          priorRuntimeId: null,
          priorSessionId: null,
          priorLastTurnAtMs: null,
          priorCompacted: false,
          nowMs,
        });
        assert.equal(acq.ok, true, `expected to acquire ${expectedSlot}`);
        if (!acq.ok) return;
        assert.equal(acq.lease.runtime.id, expectedSlot);

        const res = settleSlotAuthExpiredLease({
          runtimeLease: acq.lease,
          slotAuth: authFailure,
          actor: masterActor,
          engine: 'pool:agy',
          rawCli: 'agy',
          hostname: 'host-test-01',
          onStructuredLog: (rec) => tierCLogs.push(rec),
          nowMs,
        });
        assert.equal(res.settlement.remainingHealthy, expectedRemaining);
        if (expectedRemaining === 0) {
          assert.equal(res.impactTier, 'A');
          assert.equal(res.settlement.poolExhaustedAlertEmitted, true);
          assert.ok(res.alert, `slot ${expectedSlot} must emit Tier A pool-exhausted alert`);
          assert.equal(res.alert.kind, 'alert');
          assert.equal(res.alert.dedupKey, 'runtime_auth_exhausted:agy', 'exhausted dedupKey must be distinct from single-slot key');
          assert.ok(res.alert.payload && typeof res.alert.payload === 'object' && 'poolExhausted' in res.alert.payload && 'severity' in res.alert.payload);
          assert.equal(res.alert.payload.poolExhausted, true);
          assert.equal(res.alert.payload.severity, 'critical');
          assert.equal((res.alert.payload as Record<string, unknown>).impactTier, 'A');
          assert.equal((res.alert.payload as Record<string, unknown>).runtimeId, 'acct-4');
          assert.equal((res.alert.payload as Record<string, unknown>).hostname, 'host-test-01');
          await kClient.request({ op: 'inbox.post', message: res.alert });
        } else {
          assert.equal(res.impactTier, 'C');
          assert.equal(res.suppressedUserAlert, true);
          assert.equal(res.settlement.poolExhaustedAlertEmitted, false);
          assert.equal(res.alert, undefined, `Tier C slot ${expectedSlot} must suppress noisy Feishu alert`);
        }
      }

      assert.equal(tierCLogs.length, 3, 'all 3 Tier C degradations must be captured in structured logs');
      const deliveredSlots = await gw.outbound.pollOnce();
      assert.equal(deliveredSlots, 1, 'only the Tier A root pool-exhausted alert reaches Feishu despite historical im_delivery_keys');
      const exhaustedMsg = mockFeishu.sent.find((m) => m.text.includes('所有可用账号的登录认证都已失效'));
      assert.ok(exhaustedMsg, 'Owner Feishu must receive clear Chinese Tier A pool-exhausted alert');
      assert.match(exhaustedMsg.text, /主控使用的 agy/);
      assert.match(exhaustedMsg.text, /主对话和相关任务会暂时停住/);
      assert.match(exhaustedMsg.text, /主机：host-test-01/);
      assert.match(exhaustedMsg.text, /槽位：acct-4/);
      assert.match(exhaustedMsg.text, /重新登录：env HOME=.*seed-acct-4 agy/);
      for (const message of mockFeishu.sent) {
        assert.doesNotMatch(message.text, /acct-1|acct-2|acct-3|ctx actor resume/);
      }

      // Step 2b (Tier B): Non-root worker sub-pool hits 0 healthy slots -> non-panic `system_alert` + internal `parentAlert` to Master
      const codexSeedDir = path.join(tmpDir, 'seed-codex-sub');
      fs.mkdirSync(path.join(codexSeedDir, '.codex'), { recursive: true });
      fs.writeFileSync(path.join(codexSeedDir, '.codex', 'auth.json'), '{"tokens":{"access_token":"tok-1"}}');
      const codexRegistry = new RuntimeRegistry({
        profiles: [
          {
            id: 'codex-sub-1',
            agentType: 'codex',
            enabled: true,
            seedHomeDir: codexSeedDir,
            credentialSyncPaths: ['.codex/auth.json'],
            maxConcurrency: 2,
            weight: 1,
          },
        ],
        policy: new DefaultFirstEnabledPolicy(),
        dataDir: path.join(tmpDir, 'runtime-state-codex'),
        now: () => nowMs,
      });
      const codexAcq = codexRegistry.acquire({
        agentType: 'codex',
        actorId: 'del-model-w1',
        actorKind: 'worker',
        priorRuntimeId: null,
        priorSessionId: null,
        priorLastTurnAtMs: null,
        priorCompacted: false,
        nowMs,
      });
      assert.equal(codexAcq.ok, true);
      if (!codexAcq.ok) return;
      const tierBRes = settleSlotAuthExpiredLease({
        runtimeLease: codexAcq.lease,
        slotAuth: { outcome: 'auth_expired', reason: 'HTTP 401 Unauthorized', errorCode: 'AUTH_REQUIRED' },
        actor: { id: 'del-model-w1', parentId: 'agent1', kind: 'worker' },
        engine: 'delegate:codex',
        rawCli: 'codex',
        hostname: 'host-test-01',
        nowMs,
      });
      assert.equal(tierBRes.impactTier, 'B');
      assert.equal(tierBRes.settlement.remainingHealthy, 0);
      assert.equal(tierBRes.settlement.poolExhaustedAlertEmitted, true);
      assert.ok(tierBRes.alert, 'Tier B must emit non-panic system_alert');
      assert.equal(tierBRes.alert.kind, 'system_alert');
      assert.equal(tierBRes.alert.readUrgency, 'soon');
      assert.equal(tierBRes.alert.dedupKey, 'runtime_auth_exhausted:codex');
      const tierBPayload = tierBRes.alert.payload as Record<string, unknown>;
      assert.equal(tierBPayload.impactTier, 'B');
      assert.equal(tierBPayload.severity, 'warning');
      assert.match(String(tierBPayload.text ?? ''), /仅 codex 子模型池暂不可用，主控与其他模型正常运行/);
      assert.match(String(tierBPayload.text ?? ''), /主机：host-test-01，槽位：codex-sub-1/);
      assert.match(String(tierBPayload.text ?? ''), /codex login --device-auth/);
      assert.doesNotMatch(String(tierBPayload.text ?? ''), /对话和任务会暂时停住/);
      assert.ok(tierBRes.parentAlert, 'Tier B must also emit internal parentAlert so Master can route around sub-pool');
      assert.equal(tierBRes.parentAlert.targetActorId, 'agent1');
      assert.equal(tierBRes.parentAlert.dedupKey, 'runtime_auth_subpool_parent:codex');
      await kClient.request({ op: 'inbox.post', message: tierBRes.parentAlert });
      assert.equal(
        roStore.inbox.peek('agent1', 20).some((m) => m.dedupKey === 'runtime_auth_subpool_parent:codex'),
        true,
        'Master inbox must receive Tier B parentAlert',
      );
      assert.equal(await gw.outbound.pollOnce(), 0, 'Tier B parentAlert must stay internal and not spam Owner Feishu');

      // Anti-spam: another auth_required on already-exhausted pool emits ZERO extra pool-exhausted alerts
      nowMs += 500;
      const dupPoolRes = registry.recordAuthExpired('acct-4', { reason: authFailure.reason, nowMs });
      assert.equal(dupPoolRes.remainingHealthy, 0);
      assert.equal(dupPoolRes.poolExhaustedAlertEmitted, false);

      // Step 3: Master (agent1, kind='root', parentId=null) gets auto-held on `agy_cli_auth_required`
      const turnState: RunnerTurnState = {
        actorCooldownUntil: new Map(),
        actorFailures: new Map(),
        actorErrorStatusVisible: new Set(),
        actorFastFailoverHops: new Map(),
      };
      const emitted: Array<Record<string, unknown>> = [];

      await settleRunnerTurnSummary({
        summary: makeSummary('agent1', 'agy_cli_auth_required', 60_000),
        actorId: 'agent1',
        actorName: 'Master',
        actorKind: 'root',
        parentId: null,
        client: bClient,
        store: roStore,
        runnerId: 'runner-1',
        pollMs: 100,
        busySkipCooldownMs: 1_000,
        emit: (ev) => emitted.push(ev),
        signalWakeup: () => {},
        state: turnState,
        flags: { quarantinedDuringTurn: false, circuitBrokenDuringTurn: false, providerCircuitOpenDuringTurn: false },
        provider: 'pool:agy',
      });

      assert.equal(emitted.at(-1)?.status, 'held');
      assert.equal(emitted.at(-1)?.holdReason, 'auth_required:agy');
      assert.equal(roStore.actors.get('agent1')?.status, 'held');

      // Master's own inbox MUST NOT receive self-posted held alert!
      const masterSelfAlerts = roStore.inbox
        .peek('agent1', 20)
        .filter((m) => m.kind === 'alert' && m.dedupKey === 'runner_auth_hold:agent1:agy');
      assert.equal(masterSelfAlerts.length, 0, 'Master (agent1) must NOT self-post its own held alert to root/agent1');

      // Owner Feishu MUST receive the clear Chinese Master-held alert!
      const countBeforeHoldPoll = mockFeishu.sent.length;
      const deliveredHold = await gw.outbound.pollOnce();
      assert.equal(deliveredHold, 1);
      assert.equal(mockFeishu.sent.length, countBeforeHoldPoll + 1);
      const holdMsg = mockFeishu.sent.at(-1)!;
      assert.match(holdMsg.text, /【登录状态已过期，任务已暂停】/);
      assert.match(holdMsg.text, /agy/);
      assert.match(holdMsg.text, /设置 → 模型与凭据/);
      assert.match(holdMsg.text, /重新完成登录/);
      assert.doesNotMatch(holdMsg.text, /Master \(agent1\)|主控|auth_required:|设置 → 引擎|ctx actor resume/);

      // Step 4: Anti-spam during SAME outage (even AFTER first hold alert was already drained!)
      await settleRunnerTurnSummary({
        summary: makeSummary('agent1', 'agy_cli_auth_required', 60_000),
        actorId: 'agent1',
        actorName: 'Master',
        actorKind: 'root',
        parentId: null,
        client: bClient,
        store: roStore,
        runnerId: 'runner-2',
        pollMs: 100,
        busySkipCooldownMs: 1_000,
        emit: () => {},
        signalWakeup: () => {},
        state: turnState,
        flags: { quarantinedDuringTurn: false, circuitBrokenDuringTurn: false, providerCircuitOpenDuringTurn: false },
        provider: 'pool:agy',
      });
      assert.equal(await gw.outbound.pollOnce(), 0, 'duplicate hold during same outage must NOT spam Feishu');

      // Worker hold routes to parent agent1 (not spamming Owner Feishu)
      await settleRunnerTurnSummary({
        summary: makeSummary('del-sim-w1', 'delegate_auth_required:agy', 60_000),
        actorId: 'del-sim-w1',
        actorName: 'WorkerAgy',
        actorKind: 'worker',
        parentId: 'agent1',
        client: bClient,
        store: roStore,
        runnerId: 'runner-1',
        pollMs: 100,
        busySkipCooldownMs: 1_000,
        emit: () => {},
        signalWakeup: () => {},
        state: turnState,
        flags: { quarantinedDuringTurn: false, circuitBrokenDuringTurn: false, providerCircuitOpenDuringTurn: false },
      });
      assert.equal(await gw.outbound.pollOnce(), 0, 'worker hold alert must target parent agent1, not Owner Feishu');

      // Step 5: Recovery (operator re-logs in acct-1 + resumes Master) -> Second outage MUST alert Owner again!
      nowMs += 5_000;
      assert.equal(registry.clearAuthQuarantine('acct-1', nowMs), true);
      await kClient.request({ op: 'actor.resume', actorId: 'agent1' });
      assert.equal(roStore.actors.get('agent1')?.status, 'idle');

      nowMs += 5_000;
      const acqRecovered = registry.acquire({
        agentType: 'agy',
        actorId: 'agent1',
        actorKind: 'root',
        priorRuntimeId: null,
        priorSessionId: null,
        priorLastTurnAtMs: null,
        priorCompacted: false,
        nowMs,
      });
      assert.equal(acqRecovered.ok, true);
      if (!acqRecovered.ok) return;
      assert.equal(acqRecovered.lease.runtime.id, 'acct-1');

      // Second outage: acct-1 fails again -> remainingHealthy drops back to 0!
      const s2Outage = settleSlotAuthExpiredLease({
        runtimeLease: acqRecovered.lease,
        slotAuth: authFailure,
        actor: masterActor,
        engine: 'pool:agy',
        rawCli: 'agy',
        hostname: 'host-test-01',
        nowMs,
      });
      assert.equal(s2Outage.impactTier, 'A');
      assert.equal(s2Outage.settlement.remainingHealthy, 0);
      assert.equal(s2Outage.settlement.poolExhaustedAlertEmitted, true, 'pool exhaustion must re-alert after recovery');
      assert.ok(s2Outage.alert);
      assert.equal(s2Outage.alert.dedupKey, 'runtime_auth_exhausted:agy');
      await kClient.request({ op: 'inbox.post', message: s2Outage.alert });

      // Master gets held again on second outage (also testing fallback without explicit actorKind!)
      await settleRunnerTurnSummary({
        summary: makeSummary('agent1', 'agy_cli_auth_required', 60_000),
        actorId: 'agent1',
        actorName: 'Master',
        parentId: null,
        client: bClient,
        store: roStore,
        runnerId: 'runner-1',
        pollMs: 100,
        busySkipCooldownMs: 1_000,
        emit: () => {},
        signalWakeup: () => {},
        state: turnState,
        flags: { quarantinedDuringTurn: false, circuitBrokenDuringTurn: false, providerCircuitOpenDuringTurn: false },
        provider: 'pool:agy',
      });

      const countBeforeSecondOutage = mockFeishu.sent.length;
      const deliveredSecondOutage = await gw.outbound.pollOnce();
      assert.equal(deliveredSecondOutage, 2, 'both fresh pool-exhausted and Master-held alerts must deliver to Feishu after recovery');
      const secondOutageTexts = mockFeishu.sent.slice(countBeforeSecondOutage).map((m) => m.text);
      assert.ok(secondOutageTexts.some((t) => t.includes('所有可用账号的登录认证都已失效')), 'second outage must re-deliver pool-exhausted alert');
      assert.ok(secondOutageTexts.some((t) => t.includes('登录状态已过期，任务已暂停')), 'second outage must re-deliver auth-expired pause alert');
    } finally {
      if (gw) await gw.close();
      roStore.close();
      await bClient.close().catch(() => {});
      await kClient.close().catch(() => {});
      await server.close();
      kdb.close();
      await mockFeishu.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('still emits pool-exhausted alert when the last failing slot is suppressed by per-slot alertDedupMs, and routes root fatal circuit-break hold to Owner Feishu', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i3765-edge-'));
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const sockPath = path.join(tmpDir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const cleanEnv = cleanCtxTestEnv({ HOME: tmpDir });
    const kdb = openKernelDb(dbPath);
    const server = new KernelServer(kdb, { socketPath: sockPath, tracesDir, groupCommitMs: 1, idleSweepIntervalMs: 0, env: cleanEnv, authToken: null });
    const kClient = new KernelClient(sockPath, { env: cleanEnv, authToken: null });
    const bClient = new BoundaryClient(sockPath, { env: cleanEnv, authToken: null });
    const roStore = new ReadOnlyLocalStore({ dbPath, tracesDir });
    const mockFeishu = await startMockFeishuServer();

    let gw: GatewayServer | null = null;
    try {
      await server.start();
      await kClient.connect();
      await bClient.connect();

      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle', model: 'agy/gemini-4-neon', workDir: tmpDir },
      });

      gw = new GatewayServer({
        host: '127.0.0.1',
        port: 0,
        stateDbPath: dbPath,
        tracesDir,
        socketPath: sockPath,
        env: cleanEnv,
        requireAuth: false,
        plugins: [
          {
            plugin: feishuControlPlugin,
            config: {
              appId: 'cli_i3765_e',
              appSecret: 'sec_i3765_e',
              apiBase: mockFeishu.baseUrl,
              defaultChatId: 'oc_owner_edge',
              inboundMode: 'webhook',
            },
          },
        ],
        outbound: { pollMs: 60_000, log: () => {} },
      });
      await gw.start();

      // 1) Last slot already within per-slot alertDedupMs (TTL expired without recovery -> alertEmitted=false)
      let nowMs = 1_700_000_000_000;
      const twoSlots = makeFourAgyProfiles(tmpDir).slice(0, 2); // acct-1, acct-2
      const registry = new RuntimeRegistry({
        profiles: twoSlots,
        policy: new DefaultFirstEnabledPolicy(),
        now: () => nowMs,
      });

      // acct-2 fails with short 5s quarantine (while acct-1 is healthy -> remainingHealthy=1), setting lastAuthAlertAt
      const pre = registry.recordAuthExpired('acct-2', {
        reason: 'auth expired',
        quarantineMs: 5_000,
        alertDedupMs: 1_800_000,
        nowMs,
      });
      assert.equal(pre.alertEmitted, true);
      assert.equal(pre.remainingHealthy, 1);

      // Advance 6s so acct-2's quarantine TTL expires (NOT recovered, still within 30m alertDedupMs!)
      nowMs += 6_000;
      // Now acct-1 fails (remainingHealthy=1)
      registry.recordAuthExpired('acct-1', { reason: 'auth expired', nowMs });

      // Now acquire acct-2 and fail it -> per-slot alertEmitted is FALSE (within 30m dedup),
      // BUT remainingHealthy drops to 0 so poolExhaustedAlertEmitted MUST be TRUE!
      const acqLast = registry.acquire({
        agentType: 'agy',
        actorId: 'agent1',
        actorKind: 'root',
        priorRuntimeId: null,
        priorSessionId: null,
        priorLastTurnAtMs: null,
        priorCompacted: false,
        nowMs,
      });
      assert.equal(acqLast.ok, true);
      if (!acqLast.ok) return;
      assert.equal(acqLast.lease.runtime.id, 'acct-2');

      const settledLast = settleSlotAuthExpiredLease({
        runtimeLease: acqLast.lease,
        slotAuth: { outcome: 'auth_expired', reason: 'auth expired', errorCode: 'AUTH_REQUIRED' },
        actor: { id: 'agent1', parentId: null },
        engine: 'pool:agy',
        rawCli: 'agy',
        nowMs,
      });
      assert.equal(settledLast.impactTier, 'A');
      assert.equal(settledLast.settlement.alertEmitted, false, 'per-slot alert is within dedup window');
      assert.equal(settledLast.settlement.remainingHealthy, 0);
      assert.equal(settledLast.settlement.poolExhaustedAlertEmitted, true, 'pool exhaustion MUST override per-slot dedup');
      assert.ok(settledLast.alert, 'must still emit pool-exhausted alert when remainingHealthy hits 0');
      assert.equal(settledLast.alert.dedupKey, 'runtime_auth_exhausted:agy');

      // 2) Root actor fatal 400 circuit-break hold via handleRunnerTurnFailure -> routes to Owner Feishu (NOT self!)
      const turnState: RunnerTurnState = {
        actorCooldownUntil: new Map(),
        actorFailures: new Map(),
        actorErrorStatusVisible: new Set(),
        actorFastFailoverHops: new Map(),
      };
      await handleRunnerTurnFailure({
        client: bClient,
        store: roStore,
        runnerId: 'runner-1',
        emit: () => {},
        state: turnState,
        actorId: 'agent1',
        actorName: 'Master',
        actorKind: 'root',
        parentId: null,
        reason: 'HTTP 400 Bad Request: invalid_request_error malformed messages payload',
        flags: { quarantinedDuringTurn: false, circuitBrokenDuringTurn: false, providerCircuitOpenDuringTurn: false },
        isError: false,
        status: 'failed',
        stepsCompleted: 0,
        provider: 'api:anthropic',
      });

      assert.equal(roStore.actors.get('agent1')?.status, 'held');
      assert.equal(roStore.inbox.peek('agent1', 20).filter((m) => m.kind === 'alert').length, 0, 'root fatal hold must NOT self-post to agent1');
      assert.equal(await gw.outbound.pollOnce(), 1);
      assert.equal(mockFeishu.sent.length, 1);
      assert.match(mockFeishu.sent[0]!.text, /主控已自动挂起/);
      assert.match(mockFeishu.sent[0]!.text, /Master \(agent1\)/);
      assert.match(mockFeishu.sent[0]!.text, /api:anthropic/);
      assert.match(mockFeishu.sent[0]!.text, /ctx actor resume agent1/);
    } finally {
      if (gw) await gw.close();
      roStore.close();
      await bClient.close().catch(() => {});
      await kClient.close().catch(() => {});
      await server.close();
      kdb.close();
      await mockFeishu.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('RunnerSlotManager root interactive slot protection', () => {
  it('keeps the last worker slot available while root is running, even after a limit reduction', async () => {
    const mgr = new RunnerSlotManager(2);
    const workers = deferred<void>();
    const root = deferred<void>();
    assert.ok(mgr.launch('worker-1', 'first', () => workers.promise));
    assert.ok(mgr.launch('worker-2', 'second', () => workers.promise));
    mgr.setMaxConcurrency(1);
    assert.equal(mgr.availableSlots('root'), 1);
    assert.ok(mgr.launch('coordinator', 'chat', () => root.promise, undefined, { priority: 'root' }));
    assert.equal(mgr.availableSlots(), 0);
    workers.resolve();
    await Promise.all([mgr.getSlot('worker-1')!.promise, mgr.getSlot('worker-2')!.promise]);
    assert.equal(mgr.availableSlots(), 1);
    assert.equal(mgr.availableSlots('root'), 0);
    assert.ok(mgr.launch('worker-3', 'replacement', async () => {}));
    assert.equal(mgr.launch('worker-4', 'excess', async () => {}), false);
    root.resolve();
    assert.ok((await mgr.awaitDrain()).drainedCleanly);
    assert.equal(mgr.rootInFlightCount, 0);
  });

  it('allows root to launch and wake immediately even when workers saturate maxConcurrency', async () => {
    const mgr = new RunnerSlotManager(2);
    assert.equal(mgr.rootReservedSlots, DEFAULT_ROOT_RESERVED_SLOTS);

    const w1 = deferred<void>();
    const w2 = deferred<void>();
    const rootTurn = deferred<void>();

    assert.equal(mgr.launch('worker-1', 's-w1', async () => { await w1.promise; }), true);
    assert.equal(mgr.launch('worker-2', 's-w2', async () => { await w2.promise; }), true);

    // Normal worker slots are saturated (2/2)
    assert.equal(mgr.canAcceptMore(), false);
    assert.equal(mgr.availableSlots(), 0);
    assert.equal(mgr.launch('worker-3', 's-w3', async () => {}), false);

    // Root interactive channel still has dedicated reserved headroom
    assert.equal(mgr.canAcceptMore('root'), true);
    assert.equal(mgr.availableSlots('root'), 1);

    // While saturated by workers, pollMs timer still does NOT busy-poll...
    let woke = false;
    const waitP = mgr.waitForNextTick(15).then(() => { woke = true; });
    await sleep(40);
    assert.equal(woke, false, 'must not busy-poll on pollMs when worker slots are full');

    // ...but an explicit wakeup signal wakes waitForNextTick immediately so root can dispatch
    mgr.signalWakeup();
    await waitP;
    assert.equal(woke, true, 'signalWakeup must wake dispatch loop immediately for reserved root headroom');

    // Root launches immediately while both workers are still running
    assert.equal(
      mgr.launch('agent1', 's-root', async () => { await rootTurn.promise; }, undefined, { priority: 'root' }),
      true,
    );
    const snap = mgr.getSnapshot();
    assert.equal(snap.inFlightCount, 3);
    assert.equal(snap.rootInFlightCount, 1);
    assert.equal(snap.rootReservedSlots, 1);
    assert.equal(mgr.getSlot('agent1')?.priority, 'root');
    assert.equal(mgr.getSlot('worker-1')?.priority, 'normal');

    // Overflow is strictly bounded: neither another worker nor another root can exceed maxConcurrency + rootReservedSlots
    assert.equal(mgr.canAcceptMore(), false);
    assert.equal(mgr.canAcceptMore('root'), false);
    assert.equal(mgr.availableSlots('root'), 0);
    assert.equal(mgr.launch('worker-4', 's-w4', async () => {}), false);
    assert.equal(mgr.launch('agent2', 's-root-2', async () => {}, undefined, { priority: 'root' }), false);

    // Once root settles, root can immediately launch again even if workers are still running
    rootTurn.resolve();
    await sleep(10);
    assert.equal(mgr.rootInFlightCount, 0);
    assert.equal(mgr.inFlightCount, 2);
    assert.equal(mgr.canAcceptMore(), false);
    assert.equal(mgr.canAcceptMore('root'), true);

    w1.resolve();
    w2.resolve();
    await sleep(10);
    assert.equal(mgr.inFlightCount, 0);
    assert.equal(mgr.canAcceptMore(), true);
  });

  it('supports explicit rootReservedSlots=0 opt-out', async () => {
    const mgr = new RunnerSlotManager(1, { rootReservedSlots: 0 });
    const w1 = deferred<void>();
    assert.equal(mgr.launch('worker-1', 's-w1', async () => { await w1.promise; }), true);
    assert.equal(mgr.canAcceptMore('root'), false);
    assert.equal(mgr.availableSlots('root'), 0);
    assert.equal(mgr.launch('agent1', 's-root', async () => {}, undefined, { priority: 'root' }), false);
    w1.resolve();
    await sleep(10);
    assert.equal(mgr.inFlightCount, 0);
  });

  it('wires runner-daemon dispatch gate and slot priority so root runs immediately when workers saturate maxConcurrency', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r59-3-daemon-'));
    new PolicyStore({ dataDir: dir }).update({ runnerMaxConcurrency: 2 }, { actorId: 'agent1' });
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    const cleanEnv = cleanCtxTestEnv({ HOME: dir });
    const kernel = await startKernel(
      {
        stateDbPath: dbPath,
        tracesDir,
        socketPath: path.join(dir, 'kernel.sock'),
        idleSweepIntervalMs: 0,
        groupCommitMs: 2,
      },
      cleanEnv,
    );
    const socketPath = kernel.config.socketPath;
    const client = new KernelClient(socketPath, { env: cleanEnv, authToken: null });
    await client.connect();

    const w1Gate = deferred<void>();
    const w2Gate = deferred<void>();
    const rootGate = deferred<void>();
    const startedActors: string[] = [];
    const completedActors: string[] = [];
    let runner: Awaited<ReturnType<typeof startRunnerLoop>> | undefined;

    t.after(async () => {
      w1Gate.resolve();
      w2Gate.resolve();
      rootGate.resolve();
      await runner?.stop('test_cleanup').catch(() => {});
      await client.close().catch(() => {});
      await kernel.stop().catch(() => {});
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const provider: ModelProvider = {
      kind: 'mock',
      async generate(req: ModelRequest): Promise<ModelResponse> {
        const promptText = req.messages.map((m) => (typeof m.content === 'string' ? m.content : '')).join('\n');
        const tag = promptText.match(/ACTOR_TAG=([a-z0-9_-]+)/i)?.[1] ?? 'unknown';
        startedActors.push(tag);
        if (tag === 'worker-1') await w1Gate.promise;
        if (tag === 'worker-2') await w2Gate.promise;
        if (tag === 'agent1') await rootGate.promise;
        completedActors.push(tag);
        return {
          text: `done:${tag}`,
          toolCalls: [],
          usage: { inputTokens: 10, outputTokens: 5, costCents: 0 },
          stopReason: 'stop',
        };
      },
    };

    runner = await startRunnerLoop({
      runTurn: runFixtureTurn,
      runnerId: 'runner-r59-3-test',
      dbPath,
      tracesDir,
      socketPath,
      mode: 'api',
      provider,
      maxConcurrency: 2,
      pollMs: 15,
      autoDispatch: true,
      env: { HOME: dir, LEAF_HOME: dir },
      emitLogs: false,
    });

    for (const actor of [
      { id: 'worker-1', kind: 'worker' as const, name: 'worker-1' },
      { id: 'worker-2', kind: 'worker' as const, name: 'worker-2' },
      { id: 'worker-3', kind: 'worker' as const, name: 'worker-3' },
      { id: 'agent1', kind: 'root' as const, name: 'Master' },
    ]) {
      await client.request({
        op: 'actor.upsert',
        actor: {
          ...actor,
          status: 'idle',
          model: 'mock/test',
          budgetCents: 1000,
        },
      });
    }

    // Saturate maxConcurrency=2 with worker-1 and worker-2
    for (const id of ['worker-1', 'worker-2']) {
      await client.request({
        op: 'inbox.post',
        message: {
          targetActorId: id,
          senderId: 'agent1',
          kind: 'message',
          readUrgency: 'now',
          payload: { text: `ACTOR_TAG=${id}` },
        },
      });
    }

    await waitFor(
      () => startedActors.includes('worker-1') && startedActors.includes('worker-2'),
      5_000,
      'worker-1 and worker-2 should saturate normal slots',
    );
    const saturatedSnap = runner.getSnapshot();
    assert.equal(saturatedSnap.inFlightCount, 2);
    assert.equal(saturatedSnap.maxConcurrency, 2);
    assert.equal(saturatedSnap.rootReservedSlots, DEFAULT_ROOT_RESERVED_SLOTS);

    // Enqueue both a 3rd normal worker and an Owner message to root
    await client.request({
      op: 'inbox.post',
      message: {
        targetActorId: 'worker-3',
        senderId: 'agent1',
        kind: 'message',
        readUrgency: 'now',
        payload: { text: 'ACTOR_TAG=worker-3' },
      },
    });
    await client.request({
      op: 'inbox.post',
      message: {
        targetActorId: 'agent1',
        senderId: 'user',
        kind: 'user_message',
        readUrgency: 'now',
        payload: { text: 'ACTOR_TAG=agent1' },
      },
    });

    // Keep root in flight while a worker finishes and the queued worker takes its place.
    await waitFor(
      () => startedActors.includes('agent1'),
      5_000,
      'root actor must execute immediately via reserved root slot even when worker slots are saturated',
    );
    assert.equal(
      startedActors.includes('worker-3'),
      false,
      'normal worker-3 must NOT consume the reserved root overflow slot while worker-1 & worker-2 are still running',
    );

    w1Gate.resolve();
    await waitFor(
      () => completedActors.includes('worker-3'),
      5_000,
      'worker-3 should run once a normal slot frees up',
    );
    assert.equal(runner.getSnapshot().rootInFlightCount, 1);
    assert.equal(completedActors.includes('worker-2'), false);
    rootGate.resolve();
    await waitFor(() => completedActors.includes('agent1'), 5_000, 'root should complete independently');
  });
});

describe('multi-runner batch claiming fairness and actor_busy backoff', () => {
  it('real Kernel + three runners avoid zero-step saturation churn and drain after slot release', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'i5293-saturation-e2e-'));
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    const cleanEnv = cleanCtxTestEnv({ HOME: dir });
    const kernel = await startKernel(
      {
        stateDbPath: dbPath,
        tracesDir,
        socketPath: path.join(dir, 'kernel.sock'),
        idleSweepIntervalMs: 0,
        groupCommitMs: 1,
      },
      cleanEnv,
    );
    const socketPath = kernel.config.socketPath;
    const client = new KernelClient(socketPath, { env: cleanEnv, authToken: null });
    const db = openKernelDb(dbPath);
    const runners: Awaited<ReturnType<typeof startRunnerLoop>>[] = [];
    const completed: string[] = [];
    let busyLease: RuntimeLease | undefined;
    t.after(async () => {
      busyLease?.release();
      await Promise.all(runners.map((runner) => runner.stop('test_cleanup').catch(() => {})));
      await client.close().catch(() => {});
      db.close();
      await kernel.stop().catch(() => {});
      fs.rmSync(dir, { recursive: true, force: true });
    });
    await client.connect();

    const profiles: RuntimeProfile[] = Array.from({ length: 4 }, (_, i) => {
      const seedHomeDir = path.join(dir, `seed-${i}`);
      fs.mkdirSync(seedHomeDir, { recursive: true });
      return {
        id: `agy-${i}`,
        agentType: 'agy',
        enabled: true,
        seedHomeDir,
        upstreamProxyUrl: `http://127.0.0.1:${19700 + i}`,
        maxConcurrency: 1,
        weight: 1,
      };
    });
    const registry = new RuntimeRegistry({ profiles, policy: new DefaultFirstEnabledPolicy(), env: { HOME: dir } });
    const request = (actorId: string) => ({
      agentType: 'agy', actorId, actorKind: 'worker' as const, priorRuntimeId: null, priorSessionId: null,
      priorLastTurnAtMs: null, priorCompacted: false, nowMs: Date.now(),
    });
    for (let i = 0; i < 3; i += 1) {
      const lease = registry.acquire(request(`cooldown-${i}`));
      assert.equal(lease.ok, true);
      if (lease.ok) lease.lease.settle({ kind: 'rate_limit_429', retryAfterMs: 60_000, nowMs: Date.now() });
    }
    const busy = registry.acquire(request('busy-slot'));
    assert.equal(busy.ok, true);
    if (!busy.ok) return;
    busyLease = busy.lease;
    assert.equal(registry.getTotalInFlight(), 1);

    await client.request({
      op: 'actor.upsert',
      actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle', model: 'mock/test', workDir: dir },
    });
    for (let i = 1; i <= 6; i += 1) {
      const actorId = `del-sim-${i}`;
      await client.request({
        op: 'actor.upsert',
        actor: {
          id: actorId, kind: 'worker', name: actorId, parentId: 'agent1', status: 'idle',
          model: 'delegate:agy', workDir: dir,
        },
      });
      await client.request({
        op: 'inbox.post',
        message: { targetActorId: actorId, senderId: 'agent1', kind: 'message', readUrgency: 'now', payload: { text: actorId } },
      });
    }

    const fakeAgy = async (req: AgyCliExecRequest) => {
      req.onEvent({ type: 'result', sessionId: `agy-${Date.now()}`, text: 'ok', usage: { inputTokens: 1, outputTokens: 1, costCents: 0 } });
      return { exitCode: 0, signal: null, timedOut: false, aborted: false, stderr: '', durationMs: 1 };
    };
    const fakeDelegate = {
      async delegateRun(_req: unknown, onEvent?: (ev: Record<string, unknown>) => void) {
        onEvent?.({ type: 'session', sessionId: `agy-${Date.now()}` });
        return { exitCode: 0, text: 'ok', stderr: '', timedOut: false, aborted: false, signal: null, durationMs: 1 };
      },
    };
    for (let i = 1; i <= 3; i += 1) {
      runners.push(await startRunnerLoop({
        runnerId: `runner-i5293-${i}`,
        dbPath,
        tracesDir,
        socketPath,
        runtimeRegistry: registry,
        maxConcurrency: 2,
        pollMs: 20,
        autoDispatch: true,
        emitLogs: false,
        env: { HOME: dir, LEAF_HOME: dir },
        runTurn: async (cfg) => {
          const result = await runTurnLoop({ ...cfg, runtimeMode: 'agy-cli', agyCliExecutor: fakeAgy, delegateExecutor: fakeDelegate });
          if (result.status === 'completed') completed.push(cfg.actorId);
          return result;
        },
      }));
    }

    await new Promise((resolve) => setTimeout(resolve, 500));
    const saturatedRows = db.raw.prepare(
      "SELECT COUNT(*) AS n FROM turn_attempts WHERE status='released' AND steps_completed=0 AND failure_reason IS NULL",
    ).get() as { n: number };
    assert.equal(saturatedRows.n, 0, 'saturated pools must not write anonymous zero-step released attempts');

    await new Promise((resolve) => setTimeout(resolve, 2_000));
    const stillSaturatedRows = db.raw.prepare(
      "SELECT COUNT(*) AS n FROM turn_attempts WHERE status='released' AND steps_completed=0 AND failure_reason IS NULL",
    ).get() as { n: number };
    assert.equal(stillSaturatedRows.n, 0, 'saturation must stay quiet for the full reproduction window');

    busyLease.release();
    busyLease = undefined;
    await waitFor(() => completed.length === 6, 5_000, 'all queued agy tasks should drain after capacity release');
  });

it('four runners claim distinct batches on the first scan past 65 node-only workers and 65 delayed roots', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r70-fair-'));
  const dbPath = path.join(dir, 'state.db');
  const tracesDir = path.join(dir, 'traces');
  const cleanEnv = cleanCtxTestEnv({ HOME: dir });
  const kernel = await startKernel(
    {
      stateDbPath: dbPath, tracesDir, socketPath: path.join(dir, 'kernel.sock'),
      idleSweepIntervalMs: 0, groupCommitMs: 1,
    },
    cleanEnv,
  );
  const socketPath = kernel.config.socketPath;
  const client = new KernelClient(socketPath, { env: cleanEnv, authToken: null });
  const runners: Awaited<ReturnType<typeof startRunnerLoop>>[] = [];
  const gate = Promise.withResolvers<void>();
  const attempts: string[] = [];
  const completed: string[] = [];
  t.after(async () => {
    gate.resolve();
    await Promise.all(runners.map(r => r.stop('cleanup')));
    await client.close();
    await kernel.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await client.connect();
  const policyFilePath = path.join(dir, 'policy.json');
  new PolicyStore({ policyFilePath, env: {} }).update({
    runtimePolicy: {
      nodeDispatch: { mode: 'canary', fallbackDelayMs: 60_000, canaryActorKinds: ['root'] },
    },
  }, { actorId: 'agent1' });
  const delayed = Array.from({ length: 65 }, (_, i) => 'delayed-' + i);
  const local = Array.from({ length: 8 }, (_, i) => 'local-' + i);
  for (const id of ['agent1', ...delayed, ...Array.from({ length: 65 }, (_, i) => 'remote-' + i), ...local]) {
    await client.request({
      op: 'actor.upsert',
      actor: { id, name: id, kind: id === 'agent1' || id.startsWith('delayed-') ? 'root' : 'worker', status: 'idle', model: 'mock/test', budgetCents: 1000 },
    });
    if (id === 'agent1') continue;
    await client.request({
      op: 'inbox.post',
      message: {
        targetActorId: id, senderId: 'agent1', kind: 'message', readUrgency: 'now',
        payload: { text: id, ...(id.startsWith('remote-') ? { preferredNodeId: 'node-a' } : {}) },
      },
    });
  }
  // Hold all turn.acquire calls until all runners have selected from the same queue.
  for (let i = 1; i <= 4; i++) {
    runners.push(await startRunnerLoop({
      runnerId: 'runner-' + i, dbPath, tracesDir, socketPath, policyFilePath, mode: 'api',
      maxConcurrency: 2, pollMs: 30_000, autoDispatch: true, emitLogs: false,
      env: { HOME: dir, LEAF_HOME: dir },
      provider: {
        kind: 'mock',
        async generate() {
          return { text: 'done', toolCalls: [], usage: { inputTokens: 1, outputTokens: 1, costCents: 0 }, stopReason: 'stop' };
        },
      },
      async runTurn(cfg) {
        attempts.push(cfg.actorId);
        await gate.promise;
        const result = await runFixtureTurn(cfg);
        if (result.status === 'completed') completed.push(cfg.actorId);
        return result;
      },
    }));
  }
  await waitFor(() => attempts.length >= 8, 3000, 'initial selection');
  assert.deepEqual(attempts.slice().sort(), local);
  gate.resolve();
  await waitFor(() => completed.length >= 8, 5000, 'kernel-acquired turns');
  assert.deepEqual(completed.sort(), local);
  assert.equal(attempts.length, 8);
});

it('actor_busy expires within a poll while explicit retry delays remain binding', async t => {
  const { client, store } = await createRecordingKernel(t, ['w']);
  const state: RunnerTurnState = {
    actorCooldownUntil: new Map(), actorFailures: new Map(), actorErrorStatusVisible: new Set(),
  };
  for (const delay of [0, 3000]) {
    const before = Date.now();
    await settleRunnerTurnSummary({
      summary: { actorId: 'w', status: 'busy', reason: 'actor_busy:t1', retryAfterMs: delay } as TurnSummary,
      actorId: 'w', client, store,
      runnerId: 'runner-2', pollMs: 50, busySkipCooldownMs: 1000,
      emit: () => {}, signalWakeup: () => {}, state,
      flags: { quarantinedDuringTurn: false, circuitBrokenDuringTurn: false, providerCircuitOpenDuringTurn: false },
    });
    const until = state.actorCooldownUntil.get('w')!;
    assert.ok(until >= before + (delay || 50) && until <= Date.now() + (delay || 50));
  }
});
});

describe('runner-daemon runner.hello registration and 3-command root [slots | ready_todo] watermark receipt', () => {
  it('registers real maxConcurrency via runner.hello on startRunnerLoop connect, updates on PolicyStore hot-reload, and zeroes on stop', async () => {
    const h = await startCtxKernel({
      prefix: 'leaf-i4583-daemon-hello-',
      actors: [{ id: 'agent1', kind: 'root', name: 'Master', status: 'idle' }],
    });
    const env = h.envFor('agent1', {
      LEAF_RUNNER_MAX_CONCURRENCY: '8',
      LEAF_MODEL_PROVIDER: 'mock',
    });

    let runner: Awaited<ReturnType<typeof startRunnerLoop>> | null = null;
    try {
      runner = await startRunnerLoop({
        dbPath: h.dbPath,
        tracesDir: h.tracesDir,
        socketPath: h.sockPath,
        runnerId: 'runner-test-1',
        pollMs: 25,
        autoDispatch: false,
        env,
        emitLogs: false,
      });

      await waitForCondition(() => readEffectiveCapacityFromDb(h.db.raw).effectiveCapacity === 8, 3_000, 10);

      // Hot-reload runnerMaxConcurrency 8 -> 14 via PolicyStore
      const policyStore = new PolicyStore({ dbPath: h.dbPath, env });
      policyStore.update({ runnerMaxConcurrency: 14 }, { actorId: 'agent1' });
      await waitForCondition(() => readEffectiveCapacityFromDb(h.db.raw).effectiveCapacity === 14, 3_000, 25);

      // Exercise the actual owner route, across separate gateway and runner policy stores.
      const gateway = new GatewayServer({
        host: '127.0.0.1', port: 0, stateDbPath: h.dbPath, socketPath: h.sockPath,
        tracesDir: h.tracesDir, env, autoDiscoverPlugins: false,
      });
      try {
        const { url } = await gateway.start();
        for (const [settings, value] of [
          [{ maxConcurrent: 1 }, 1],
          [{ maxConcurrent: 6 }, 6],
          [{ onboardingCompleted: true, cliMaxConcurrent: { 'cli-codex': 2 } }, 2],
          [{ 'desktop.imports': { codingCliIds: ['cli-codex', 'cli-claude-code'] } }, 5],
          [{ cliMaxConcurrent: { 'cli-codex': 4, 'cli-claude-code': 8 } }, 12],
        ] as const) {
          const response = await fetch(`${url}/api/settings`, {
            method: 'PUT', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ settings }),
          });
          assert.equal(response.status, 200, await response.text());
          await waitForCondition(() => readEffectiveCapacityFromDb(h.db.raw).effectiveCapacity === value, 3_000, 25);
          assert.equal(runner.maxConcurrency, value);
        }
      } finally {
        await gateway.close();
      }

      // Stopping runner closes UDS connection -> Kernel prunes live runner registration to 0
      // (and drops runnerSlots to 0 when no workspace policy/settings override remains).
      fs.rmSync(path.join(h.dir, 'policy.json'), { force: true });
      fs.rmSync(path.join(h.dir, 'settings.json'), { force: true });
      await runner.stop('test_stop');
      runner = null;
      await waitForCondition(() => {
        const row = h.db.raw
          .prepare(`SELECT val FROM kernel_meta WHERE key = ? LIMIT 1`)
          .get(RUNNER_CAPACITY_META_KEY) as { val?: string | null } | undefined;
        const parsed = row?.val ? (JSON.parse(row.val) as { runnerCount?: number }) : null;
        return parsed?.runnerCount === 0 && readEffectiveCapacityFromDb(h.db.raw).runnerSlots === 0;
      }, 3_000, 25);
    } finally {
      if (runner) await runner.stop('cleanup').catch(() => {});
      await h.close();
      fs.rmSync(h.dir, { recursive: true, force: true });
    }
  });

  it('emits clean plain-text and JSON outputs without [slots: ...] tails on delegate, actor kill, and issue close', async () => {
    const h = await startCtxKernel({
      prefix: 'leaf-cli-clean-receipt-',
      actors: [{ id: 'agent1', kind: 'root', name: 'Master', status: 'running' }],
    });
    const repoDir = path.join(h.dir, 'repo');
    await initTempGitRepo(repoDir);

    try {
      // Seed registered 24-slot capacity + 2 ready todos (I1, I2)
      h.db.raw
        .prepare(`INSERT INTO kernel_meta (key, val, updated_at) VALUES (?, ?, ?)`)
        .run(
          RUNNER_CAPACITY_META_KEY,
          JSON.stringify({ totalMaxConcurrency: 24, runnerCount: 3, runners: [] }),
          Date.now(),
        );

      const wtBaseDir = path.join(h.dir, 'worktrees');
      const rootEnv = h.envFor('agent1', { LEAF_WORKTREE_BASE_DIR: wtBaseDir, LEAF_WORKTREE_ROOT: wtBaseDir });
      const c1 = await runCtx(
        ['issue', 'create', '--title', 'First secret-title todo', '--status', 'todo'],
        rootEnv,
        repoDir,
      );
      assert.equal(c1.code, 0);
      assert.doesNotMatch(c1.stdout, /\[slots:/, 'ctx issue create must NOT append slots receipt');

      const c2 = await runCtx(
        ['issue', 'create', '--title', 'Second secret-title todo', '--status', 'todo'],
        rootEnv,
        repoDir,
      );
      assert.equal(c2.code, 0);

      // 1. High-frequency non-slot-mutating commands MUST NEVER append [slots: ...]
      for (const argv of [
        ['show', 'I1'],
        ['issue', 'set', 'I1', '--priority', '1'],
        ['issue', 'say', 'I1', '-m', 'progress note'],
        ['post', '--to', 'agent1', '-m', 'self note'],
        ['inbox'],
        ['wait', 'until:10m', '--register-only'],
      ]) {
        const res = await runCtx(argv, rootEnv, repoDir);
        assert.equal(res.code, 0, `expected exit 0 for ctx ${argv.join(' ')}: ${res.stderr}`);
        assert.doesNotMatch(res.stdout, /\[slots:/, `ctx ${argv.join(' ')} must NEVER append [slots: ...]`);
      }

      // 2. ctx delegate (root, plain text) -> pure actor ID on stdout; empty stderr (zero slot tails or titles!)
      const del1 = await runCtx(
        ['delegate', 'agy', 'Implement I1', '--issue', 'I1', '--id', 'w-i1', '--worktree'],
        rootEnv,
        repoDir,
      );
      assert.equal(del1.code, 0, del1.stderr);
      assert.equal(del1.stdout, 'w-i1\n', 'ctx delegate plain-text stdout must output only the clean actor ID');
      assert.equal(del1.stderr, '');
      assert.doesNotMatch(del1.stdout + del1.stderr, /secret-title/, 'output must never repeat issue titles');

      // 2b. ctx delegate with --json (and global --json) -> pure JSON, zero [slots: ...] on stdout or stderr
      const delJson = await runCtx(
        ['--json', 'delegate', 'agy', 'Json worker', '--issue', 'I1', '--id', 'w-json'],
        rootEnv,
        repoDir,
      );
      assert.equal(delJson.code, 0, delJson.stderr);
      assert.doesNotMatch(delJson.stdout, /\[slots:/);
      assert.doesNotMatch(delJson.stderr, /\[slots:/);
      assert.equal((JSON.parse(delJson.stdout) as { id: string }).id, 'w-json');

      // Drain w-i1 inbox so w-i1 is idle after finishing a commit in its worktree
      h.db.raw.prepare(`UPDATE inbox SET drained_at = ? WHERE target_actor_id = 'w-i1'`).run(Date.now());
      const w1Row = h.db.raw
        .prepare(`SELECT work_dir FROM actors WHERE id = 'w-i1'`)
        .get() as { work_dir: string };
      fs.writeFileSync(path.join(w1Row.work_dir, 'feature.txt'), 'shipped\n', 'utf8');
      await git(w1Row.work_dir, ['add', 'feature.txt']);
      await git(w1Row.work_dir, ['commit', '-m', 'feat: ship I1']);

      // 3. Native Git integration leaves the actor alive until explicitly retired.
      await git(repoDir, ['merge', '--ff-only', 'leaf/w-i1/head']);
      const killed = await runCtx(['actor', 'kill', 'w-i1'], rootEnv, repoDir);
      assert.equal(killed.code, 0, killed.stderr);
      assert.equal(killed.stdout, 'killed w-i1\n');

      // 4. Retiring the remaining worker also outputs clean summary without [slots: ...] tail.
      const killJsonWorker = await runCtx(['actor', 'kill', 'w-json'], rootEnv, repoDir);
      assert.equal(killJsonWorker.code, 0, killJsonWorker.stderr);
      assert.equal(killJsonWorker.stdout, 'killed w-json\n');

      // 5. Worker and root calling ctx issue close both emit clean 1-line summary without [slots: ...] tail.
      await h.client.request({
        op: 'actor.upsert',
        actor: { id: 'w-closer', kind: 'worker', name: 'Closer', parentId: 'agent1', status: 'running', issueId: 'I1' },
      });
      const assignClose = await runCtx(['issue', 'set', 'I1', '--assignee', 'w-closer'], rootEnv, repoDir);
      assert.equal(assignClose.code, 0, assignClose.stderr);
      const workerClose = await runCtx(
        ['issue', 'close', 'I1', '-m', 'done by worker'],
        h.envFor('w-closer'),
        repoDir,
      );
      assert.equal(workerClose.code, 0, workerClose.stderr);
      assert.equal(workerClose.stdout, 'closed I1 (done)\n');

      await runCtx(['actor', 'kill', 'w-closer'], rootEnv, repoDir);
      const rootClose = await runCtx(
        ['issue', 'close', 'I2', '-m', 'done by root'],
        rootEnv,
        repoDir,
      );
      assert.equal(rootClose.code, 0, rootClose.stderr);
      assert.equal(rootClose.stdout, 'closed I2 (done)\n');
    } finally {
      await h.close();
      fs.rmSync(h.dir, { recursive: true, force: true });
    }
  });
});

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && typeof err === 'object' && 'code' in err && (err as { code?: unknown }).code === 'EPERM');
  }
}

describe('runner-daemon transient SQLite resilience, turnState pruning, and supervisor lifecycle', () => {
  it('survives transient SQLite poll errors with bounded backoff, emits poll_error/poll_recovered, and dispatches turns once healthy', async () => {
    assert.equal(computePollErrorBackoffMs(20, 1, 200), 20);
    assert.equal(computePollErrorBackoffMs(20, 2, 200), 40);
    assert.equal(computePollErrorBackoffMs(20, 3, 200), 80);
    assert.equal(computePollErrorBackoffMs(20, 10, 200), 200);

    const dir = makeTmpDir('leaf-i4141-poll-retry-');
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    const socketPath = path.join(dir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const cleanEnv = cleanCtxTestEnv({ HOME: dir });
    const kernel = await startKernel(
      {
        stateDbPath: dbPath,
        tracesDir,
        socketPath,
        idleSweepIntervalMs: 0,
        groupCommitMs: 2,
      },
      cleanEnv,
    );
    const client = new KernelClient(socketPath, { env: cleanEnv, authToken: null });
    await client.connect();

    const events: Array<Record<string, unknown>> = [];
    let pollAttempts = 0;

    try {
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'actor-recover', kind: 'worker', name: 'RecoverWorker', status: 'idle', model: 'mock/test', budgetCents: 1000 },
      });
      await client.request({
        op: 'inbox.post',
        message: { targetActorId: 'actor-recover', senderId: 'root', kind: 'message', payload: { text: 'hello after sqlite busy' } },
      });

      const runner = await startRunnerLoop({
        dbPath,
        tracesDir,
        socketPath,
        runnerId: 'runner-i4141-test',
        mode: 'local',
        pollMs: 20,
        pollErrorMaxBackoffMs: 60,
        autoDispatch: true,
        worktreeGcIntervalMs: 0,
        agyHomesGcIntervalMs: 0,
        emitLogs: false,
        env: cleanCtxTestEnv({ LEAF_MODEL_PROVIDER: 'mock' }),
        onEvent: (ev) => events.push(ev),
        findCandidateActors: (_now, excluded) => {
          pollAttempts += 1;
          if (pollAttempts <= 3) {
            throw new Error('database is locked (SQLITE_BUSY)');
          }
          return excluded.has('actor-recover') ? [] : ['actor-recover'];
        },
      });

      try {
        await waitForValue(
          () => events.some((ev) => ev.event === 'runner.turn' && ev.actorId === 'actor-recover' && ev.status === 'completed'),
          8_000,
        );

        const pollErrors = events.filter((ev) => ev.event === 'runner.poll_error');
        assert.equal(pollErrors.length, 3, 'expected exactly 3 transient poll_error events');
        assert.equal(pollErrors[0]?.consecutiveErrors, 1);
        assert.equal(pollErrors[0]?.backoffMs, 20);
        assert.equal(pollErrors[1]?.consecutiveErrors, 2);
        assert.equal(pollErrors[1]?.backoffMs, 40);
        assert.equal(pollErrors[2]?.consecutiveErrors, 3);
        assert.equal(pollErrors[2]?.backoffMs, 60);

        const recovered = events.find((ev) => ev.event === 'runner.poll_recovered');
        assert.ok(recovered, 'expected runner.poll_recovered after transient SQLite errors cleared');
        assert.equal(recovered.recoveredAfterErrors, 3);
      } finally {
        await runner.stop('TEST_DONE');
      }
    } finally {
      await client.close().catch(() => {});
      await kernel.stop().catch(() => {});
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('pruneTerminalActorTurnState evicts closed/exited/killed/missing actors while preserving live & active actors', () => {
    const state = {
      actorCooldownUntil: new Map<string, number>([
        ['live-idle', Date.now() + 10_000],
        ['dead-exited', Date.now() + 10_000],
      ]),
      actorFailures: new Map<string, number>([
        ['live-idle', 2],
        ['dead-exited', 3],
        ['dead-killed', 1],
        ['dead-missing', 4],
        ['active-inflight', 1],
      ]),
      actorErrorStatusVisible: new Set<string>([
        'live-idle',
        'dead-exited',
        'dead-closed',
        'dead-missing',
        'active-inflight',
      ]),
      actorFastFailoverHops: new Map<string, number>([
        ['live-idle', 1],
        ['dead-closed', 2],
      ]),
    };

    const statuses: Record<string, { status: string } | undefined> = {
      'live-idle': { status: 'idle' },
      'dead-exited': { status: 'exited' },
      'dead-killed': { status: 'killed' },
      'dead-closed': { status: 'closed' },
      'active-inflight': { status: 'exited' },
    };

    const pruned = pruneTerminalActorTurnState(
      state,
      { actors: { get: (id) => statuses[id] ?? null } },
      new Set(['active-inflight']),
    );

    assert.equal(pruned, 4);
    assert.equal(state.actorErrorStatusVisible.has('live-idle'), true);
    assert.equal(state.actorErrorStatusVisible.has('active-inflight'), true);
    assert.equal(state.actorErrorStatusVisible.has('dead-exited'), false);
    assert.equal(state.actorErrorStatusVisible.has('dead-closed'), false);
    assert.equal(state.actorErrorStatusVisible.has('dead-missing'), false);
    assert.equal(state.actorFailures.has('dead-killed'), false);
    assert.equal(state.actorFastFailoverHops.has('dead-closed'), false);
    assert.equal(state.actorCooldownUntil.has('dead-exited'), false);
    assert.equal(state.actorCooldownUntil.has('live-idle'), true);
  });

  it('spawnManaged handles async spawn errors without crashing, and stopChild clears timers & kills grandchild process tree on SIGKILL timeout', async () => {
    // 1. Async spawn ENOENT must throw cleanly without uncaught EventEmitter error
    assert.throws(
      () =>
        spawnManaged('missing-bin', 'runner', 'unused.ts', process.env, {
          execPath: path.join(os.tmpdir(), `nonexistent-leaf-bin-${Date.now()}`),
          args: [],
        }),
      /Failed to spawn missing-bin/,
    );
    await new Promise((r) => setTimeout(r, 30));

    // 2. stopChild on an immediately-exiting child completes swiftly without waiting out timeoutMs
    const quickChild = spawnManaged('quick-child', 'runner', 'inline', process.env, {
      execPath: process.execPath,
      args: ['-e', 'process.on("SIGTERM", () => process.exit(0)); setInterval(() => {}, 1000);'],
    });
    const t0 = Date.now();
    await stopChild(quickChild, 20_000);
    const quickElapsed = Date.now() - t0;
    assert.equal(quickChild.exited, true);
    assert.ok(quickElapsed < 5_000, `stopChild should not block on grace timer, took ${quickElapsed}ms`);

    // 3. stopChild SIGKILL escalation reaps grandchild process in the child's process group (POSIX)
    if (process.platform !== 'win32') {
      const dir = makeTmpDir('leaf-i4141-pgid-');
      const grandchildPidFile = path.join(dir, 'grandchild.pid');
      try {
        const stubbornScript = `
          const { spawn } = require('node:child_process');
          const fs = require('node:fs');
          process.on('SIGTERM', () => {});
          const gc = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
          fs.writeFileSync(${JSON.stringify(grandchildPidFile)}, String(gc.pid), 'utf8');
          setInterval(() => {}, 1000);
        `;
        const stubborn = spawnManaged('stubborn-runner', 'runner', 'inline', process.env, {
          execPath: process.execPath,
          args: ['-e', stubbornScript],
        });

        const gcPid = await waitForValue(() => {
          if (!fs.existsSync(grandchildPidFile)) return null;
          const raw = fs.readFileSync(grandchildPidFile, 'utf8').trim();
          const parsed = Number.parseInt(raw, 10);
          return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
        }, 5_000);
        assert.equal(isPidAlive(gcPid), true, 'grandchild must be alive before stopChild');

        await stopChild(stubborn, 120);
        assert.equal(stubborn.exited, true);
        await waitForValue(() => (!isPidAlive(gcPid) ? true : null), 3_000);
        assert.equal(isPidAlive(gcPid), false, 'grandchild must be killed when parent process group is SIGKILLed');
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it('startLeafStack (multi-process) detects unexpected post-boot child crash, tears down siblings, removes runtime state, and resolves stack.exited', async () => {
    const tmp = makeTmpDir('leaf-i4141-sup-crash-');
    const homeDir = path.join(tmp, 'home');
    const dataDir = path.join(tmp, 'data');
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });

    try {
      const env = cleanCtxTestEnv({
        HOME: homeDir,
        LEAF_MODE: 'local',
        LEAF_PROCESS_MODEL: 'multi',
        LEAF_REQUIRE_AUTH: '0',
        LEAF_CONSOLE_DIST_DIR: 'none',
        LEAF_MODEL_PROVIDER: 'mock',
        LEAF_SANDBOX_MODE: 'local',
        LEAF_TEST_FAST_SQLITE: '1',
      });

      const stack = await startLeafStack(
        {
          mode: 'local',
          processModel: 'multi',
          dataDir,
          gatewayHost: '127.0.0.1',
          gatewayPort: 0,
          runnerCount: 1,
          runnerPollMs: 30,
          startupTimeoutMs: 15_000,
          shutdownTimeoutMs: 5_000,
        },
        env,
      );

      assert.ok(stack.exited, 'multi-process stack must expose exited promise');
      assert.ok(readLocalInlineRuntimeState(dataDir), 'local-inline.json must exist while stack is running');

      const kernelPid = stack.ready.kernel.pid;
      const gatewayPid = stack.ready.gateway.pid;
      const runnerPid = stack.ready.runners[0]!.pid;

      // Simulate fatal crash of leaf-gateway after boot
      process.kill(gatewayPid, 'SIGKILL');

      let exitTimer: ReturnType<typeof setTimeout> | undefined;
      const exitInfo = await Promise.race([
        stack.exited,
        new Promise<never>((_, reject) => {
          exitTimer = setTimeout(
            () => reject(new Error('Timed out waiting for supervisor stack.exited after gateway crash')),
            10_000,
          );
          exitTimer.unref?.();
        }),
      ]).finally(() => {
        if (exitTimer !== undefined) clearTimeout(exitTimer);
      });

      assert.equal(exitInfo.unexpected, true);
      assert.equal(exitInfo.role, 'gateway');
      assert.equal(exitInfo.child, 'leaf-gateway');
      assert.equal(readLocalInlineRuntimeState(dataDir), null, 'local-inline.json must be removed after fatal child crash');

      await waitForValue(() => (!isPidAlive(kernelPid) && !isPidAlive(runnerPid) ? true : null), 5_000);
      assert.equal(isPidAlive(kernelPid), false, 'kernel sibling must be stopped after gateway crash');
      assert.equal(isPidAlive(runnerPid), false, 'runner sibling must be stopped after gateway crash');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('LEAF_SANDBOX_MODE=strict preserved without misleading deprecation', () => {
  it('preserves strict mode in parseLeafSandboxMode, loadLeafUpConfig, and buildLocalInlineEnv with zero stderr warning', () => {
    const stderrChunks: string[] = [];
    const origWrite = process.stderr.write.bind(process.stderr);
    (process.stderr as { write: typeof process.stderr.write }).write = ((chunk: string | Uint8Array) => {
      stderrChunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
      return true;
    }) as typeof process.stderr.write;

    try {
      assert.equal(parseLeafSandboxMode('strict', 'lightweight'), 'strict');
      assert.equal(parseLeafSandboxMode('STRICT', 'local'), 'strict');

      const cfg = loadLeafUpConfig({ mode: 'server' }, { LEAF_SANDBOX_MODE: 'strict' });
      assert.equal(cfg.sandboxMode, 'strict');

      const inlineEnv = buildLocalInlineEnv(cfg, {});
      assert.equal(inlineEnv.LEAF_SANDBOX_MODE, 'strict');
    } finally {
      process.stderr.write = origWrite;
    }

    assert.equal(
      stderrChunks.join(''),
      '',
      'parsing LEAF_SANDBOX_MODE=strict must not emit deprecated/lightweight warning',
    );
  });
});

describe('unified effort enum in ctx delegate', () => {
  it('accepts none, minimal, low, medium, high, xhigh, max, persistent and rejects unknown values with full enum hint', () => {
    for (const level of ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'persistent']) {
      const parsed = parseCliArgs(['--effort', level.toUpperCase()]);
      const flags = parseDelegateNativeFlags(parsed);
      assert.equal(flags.effort, level);
    }

    const invalid = parseCliArgs(['--effort', 'ultra']);
    assert.throws(
      () => parseDelegateNativeFlags(invalid),
      /expected none\|minimal\|low\|medium\|high\|xhigh\|max\|persistent/,
    );
  });
});

describe('gateway URL normalization, Kernel auth-fallback summary, and Kernel systemdDrift adoption', () => {
  it('resolveGatewayUrl aligns env precedence with Kernel, maps wildcards to loopback, and brackets bare IPv6', () => {
    assert.equal(
      resolveGatewayUrl(undefined, {
        LEAF_GATEWAY_BASE_URL: 'http://127.0.0.1:9100',
        LEAF_GATEWAY_URL: 'http://127.0.0.1:9200',
      }),
      'http://127.0.0.1:9100',
    );
    assert.equal(
      resolveGatewayUrl('http://127.0.0.1:9300', {
        LEAF_GATEWAY_BASE_URL: 'http://127.0.0.1:9100',
      }),
      'http://127.0.0.1:9300',
    );
    assert.equal(resolveGatewayUrl('http://[::]:8790', {}), 'http://[::1]:8790');
    assert.equal(
      resolveGatewayUrl(undefined, { LEAF_GATEWAY_HOST: '0.0.0.0', LEAF_GATEWAY_PORT: '8790' }),
      'http://127.0.0.1:8790',
    );
    assert.equal(
      resolveGatewayUrl(undefined, { LEAF_GATEWAY_HOST: '::', LEAF_GATEWAY_PORT: '8790' }),
      'http://[::1]:8790',
    );
    assert.equal(
      resolveGatewayUrl(undefined, { LEAF_GATEWAY_HOST: '[::]', LEAF_GATEWAY_PORT: '8790' }),
      'http://[::1]:8790',
    );
    assert.equal(
      resolveGatewayUrl(undefined, { LEAF_GATEWAY_HOST: '::1', LEAF_GATEWAY_PORT: '8790' }),
      'http://[::1]:8790',
    );
    assert.equal(
      resolveGatewayUrl(undefined, { LEAF_GATEWAY_HOST: '[::1]', LEAF_GATEWAY_PORT: '8790' }),
      'http://[::1]:8790',
    );
  });

  it('ctx status --diag --summary reports auth-required healthy Gateway (never unavailable) via Kernel fallback and adopts Kernel systemdDrift', async () => {
    const dir = makeTmpDir('leaf-i4156-diag-');
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    const kernelSock = path.join(dir, 'kernel.sock');
    const releaseDir = path.join(dir, 'release-systemd');
    const installedDir = path.join(dir, 'installed-systemd');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.mkdirSync(releaseDir, { recursive: true });
    fs.mkdirSync(installedDir, { recursive: true });

    fs.writeFileSync(path.join(releaseDir, 'leaf-kernel.service'), '[Unit]\nDescription=Release\n', 'utf8');
    fs.writeFileSync(path.join(installedDir, 'leaf-kernel.service'), '[Unit]\nDescription=Installed-Drifted\n', 'utf8');

    const mockGw = http.createServer((req, res) => {
      if (req.url === '/api/diagnostics') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      if (req.url === '/healthz') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, status: 'ok' }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => mockGw.listen(0, '127.0.0.1', () => resolve()));
    const gwAddr = mockGw.address();
    assert.ok(gwAddr && typeof gwAddr === 'object');
    const gwUrl = `http://127.0.0.1:${gwAddr.port}`;

    const db = openKernelDb(dbPath);
    db.raw
      .prepare(`INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('root', 'root', 'Master', 'idle', ?)`)
      .run(Date.now());
    const kernel = new KernelServer(db, {
      socketPath: kernelSock,
      tracesDir,
      sandboxMode: 'local',
      env: cleanCtxTestEnv({
        LEAF_GATEWAY_BASE_URL: gwUrl,
        LEAF_SYSTEMD_RELEASE_DIR: releaseDir,
        LEAF_SYSTEMD_INSTALLED_DIR: installedDir,
      }),
    });
    await kernel.start();

    try {
      // Caller has NO LEAF_SYSTEMD_* overrides and NO gateway token:
      // 1. CLI initialGateway hits 401 -> Kernel system.diagnostics falls back to /healthz (without diagnosticsAuthRequired)
      // 2. CLI must infer diagnosticsAuthRequired and NOT print `gateway /api/*: unavailable`
      // 3. CLI must adopt Kernel's systemdDrift (status='drifted') rather than discarding it
      const cliEnv = cleanCtxTestEnv({
        LEAF_CTX_PROXY_SOCK: '',
        LEAF_STATE_DB: dbPath,
        LEAF_KERNEL_SOCK: kernelSock,
        LEAF_ACTOR_ID: 'root',
        LEAF_GATEWAY_BASE_URL: gwUrl,
      });

      const summaryRes = await runCtxMain(['status', '--diag', '--summary'], { env: cliEnv, cwd: dir });
      assert.equal(summaryRes.exitCode, 0, summaryRes.stderr);
      assert.doesNotMatch(summaryRes.stdout, /^gateway \/api\/\*: unavailable$/m, summaryRes.stdout);
      assert.match(
        summaryRes.stdout,
        /gateway \/api\/\*: auth required \(healthz 200; detailed diagnostics require coordinator auth\)/,
        summaryRes.stdout,
      );

      if (process.platform === 'linux') {
        const jsonRes = await runCtxMain(['status', '--diag', '--json'], { env: cliEnv, cwd: dir });
        assert.equal(jsonRes.exitCode, 0, jsonRes.stderr);
        const report = JSON.parse(jsonRes.stdout) as Record<string, any>;
        assert.equal(report.gateway?.available, true);
        assert.equal(report.gateway?.diagnosticsAuthRequired, true);
        assert.equal(report.gateway?.diagnosticsStatus, 401);
        assert.equal(report.systemdDrift?.status, 'drifted');
        assert.equal(report.systemdDrift?.driftedCount, 1);
      }
    } finally {
      await kernel.close();
      db.close();
      await new Promise<void>((resolve) => mockGw.close(() => resolve()));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('ctx ps --pipeline excludes issues awaiting owner decision or unanswered delivered requests', () => {
  it('matches Kernel ready-issue semantics across the 6-issue owner-clearance matrix', () => {
    const dir = makeTmpDir('leaf-i4169-pipeline-');
    const dbPath = path.join(dir, 'state.db');
    const now = 1_700_000_000_000;
    const db = openKernelDb(dbPath);

    try {
      db.raw
        .prepare(`INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('agent1', 'root', 'Master', 'idle', ?)`)
        .run(now);

      const insertIssue = db.raw.prepare(
        `INSERT INTO issues (id, num, title, status, priority, assignee_id, owner_signal, defer_until, created_at, updated_at)
         VALUES (?, ?, ?, 'todo', ?, ?, ?, ?, ?, ?)`,
      );
      const insertInbox = db.raw.prepare(
        `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, created_at, deliver_at)
         VALUES ('user', 'agent1', 'owner_request', ?, '{}', ?, ?)`,
      );
      const insertReq = db.raw.prepare(
        `INSERT INTO owner_requests (inbox_seq, issue_id, request_num, sender_id, summary, created_at, resolved_at)
         VALUES (?, ?, ?, 'agent1', 'need input?', ?, ?)`,
      );

      // I201: answered owner_request -> READY
      insertIssue.run('I201', 201, 'Answered request', 1, null, null, null, now - 6000, now);
      const seq201 = Number(insertInbox.run('I201', now - 5000, now - 5000).lastInsertRowid);
      insertReq.run(seq201, 'I201', 1, now - 5000, now - 1000);

      // I202: scheduled owner_request not yet delivered (deliver_at > now) -> READY
      insertIssue.run('I202', 202, 'Future scheduled question', 2, null, null, null, now - 5000, now);
      const seq202 = Number(insertInbox.run('I202', now - 4000, now + 60_000).lastInsertRowid);
      insertReq.run(seq202, 'I202', 1, now - 4000, null);

      // I203: delivered unanswered owner_request (deliver_at <= now) -> EXCLUDED
      insertIssue.run('I203', 203, 'Delivered unanswered question', 1, null, null, null, now - 4000, now);
      const seq203 = Number(insertInbox.run('I203', now - 3000, now - 2000).lastInsertRowid);
      insertReq.run(seq203, 'I203', 1, now - 3000, null);

      // I204: owner_signal='needs_decision' -> EXCLUDED
      insertIssue.run('I204', 204, 'Explicit needs_decision signal', 1, null, 'needs_decision', null, now - 3000, now);

      // I205: permanently deferred (defer_until = -1) -> EXCLUDED
      insertIssue.run('I205', 205, 'Permanently deferred', 1, null, null, -1, now - 2000, now);

      // I206: blocked by open I201 -> EXCLUDED
      insertIssue.run('I206', 206, 'Blocked by I201', 1, null, null, null, now - 1000, now);
      db.raw
        .prepare(`INSERT INTO issue_deps (issue_id, blocked_by_id, created_at) VALUES ('I206', 'I201', ?)`)
        .run(now);

      // I207: unanswered owner_request whose inbox row is missing (ib.seq IS NULL) -> EXCLUDED
      insertIssue.run('I207', 207, 'Direct unanswered owner request', 1, null, null, null, now - 900, now);
      insertReq.run(999_999, 'I207', 1, now - 900, null);

      // I208: pending question excludes even an explicitly filtered executor
      insertIssue.run('I208', 208, 'Executor awaiting reply', 1, 'proj2', null, null, now - 800, now);
      insertReq.run(999_998, 'I208', 1, now - 800, null);

      const snap = queryPipelineDbSnapshot(db.raw, { nowMs: now });
      assert.deepEqual(
        snap.readyIssues.map((i) => i.id),
        ['I201', 'I202'],
      );

      const projectFilteredSnap = queryPipelineDbSnapshot(db.raw, { nowMs: now, parentFilter: 'proj2' });
      assert.ok(
        !projectFilteredSnap.readyIssues.some((i) => i.id === 'I208'),
        'pending request must block even the assigned project',
      );
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// Consolidated domain suite: runtime slot auth quarantine, model-family 429 cooldown isolation,
// execution safety guards (pre-dispatch replay, healthGen, hostMaxConcurrency, late-interrupt),
// and observability / all-slots 429 rate-limit spin guard.

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, it } from 'node:test';
import { isSlotAuthBackoffReason } from '../../cli/src/runner-daemon-helpers.ts';
import { settleRunnerTurnSummary, type RunnerTurnState } from '../../cli/src/runner-turn-outcome.ts';
import { ExecdClient } from '../../execd/src/index.ts';
import {
  AgyStreamJsonDriver,
  HarnessDriverRegistry,
  OarAcpDriver,
  buildAgyCliArgs,
  classifyFailure,
  normalizeAgyModelName,
  normalizeClaudeModelName,
  normalizeCodexModelName,
  normalizeOarModelName,
  type ProcessSpawner,
  type SpawnedProcessHandle,
} from '../../harness/src/index.ts';
import {
  KernelClient,
  KernelServer,
  classifyFaultDomain,
  isProviderCircuitBreakerReason,
  openKernelDb,
  startKernel,
  type ReleaseTurnOutcomeInput,
} from '../../kernel/src/index.ts';
import { assertProtocolHygiene } from '../../node/src/index.ts';
import {
  PolicyStore,
  evaluateActorRuntimePoolCooldown,
  getEarliestRuntimePoolRetryAt,
  readRuntimeStateSnapshotSync,
  withFileLock,
} from '../../platform/src/index.ts';
import {
  AgentRoundsReadOnlyQueries,
  ReadOnlyStoreContext,
  batchLoadAgentStats,
} from '../../store/src/index.ts';
import { resolveNativeDriverInvocation } from '../src/harness-turn-executors.ts';
import { finalizeHarnessTurnExecution } from '../src/harness-turn-finalize.ts';
import { createTurnStepCollector } from '../src/harness-turn-helpers.ts';
import {
  BoundaryClient,
  CO_DUTY_FAILOVER_RETRY_AFTER_MS,
  DEFAULT_AUTH_QUARANTINE_MS,
  DefaultFirstEnabledPolicy,
  LiveEventPublisher,
  MAX_RUNTIME_VENDOR_RETRY_AFTER_MS,
  MIN_RUNTIME_VENDOR_RETRY_AFTER_MS,
  PersistentWorkerLifecycleManager,
  ReadOnlyLocalStore,
  RuntimeRegistry,
  ScheduleWindowRotationPolicy,
  StickyWeightedRendezvousPolicy,
  canAutoReplayExecdDisconnect,
  classifySlotFailure,
  classifyTurnErrorCode,
  createRunnerHarnessRegistry,
  defaultAgyCliExecutor,
  detectSlotAuthExpiredFailure,
  isNotDispatchedExecdOutcome,
  normalizeModelFamily,
  parseSlotRetryAfterMs,
  reconcileKernelAccountFatal,
  resolveRuntimeModelFamily,
  runAgyCliTurn,
  runDelegateTurn,
  runTurnLoop,
  type AgyCliExecRequest,
  type DelegateExecutionRequest,
  type ModelProvider,
  type ModelRequest,
  type RuntimeProfile,
  type RuntimeRegistryAlert,
  type ShiftScheduleConfig,
  type TurnSummary,
} from '../src/index.ts';
import { ProviderHttpError } from '../src/pi-core/classify.ts';
import { estimateRequestTokens } from '../src/pi-core/key-pool.ts';
import { buildSystemPrompt } from '../src/prompt-builder.ts';
import {
  buildAllCooldownSpinDedupKey,
  clearAllCooldownSpinState,
  recordAllCooldownSpinAndMaybeBuildAlert,
  type AllCooldownSpinEntry,
} from '../src/rate-limit-spin-guard.ts';
import { createTurnOutcomeRecorder } from '../src/release-turn-outcome.ts';
import { resolveTurnRetryPolicy } from '../src/turn-retry-policy.ts';
import { createTurnTimingTracker } from '../src/turn-telemetry.ts';
import { createStepBoundaryInterruptController } from '../src/turn-watchdog.ts';
import { createTestExecdDaemon } from './helpers/execd.ts';
import { assertRecord } from './helpers/records.ts';
import { cstMs } from './helpers/async.ts';
import { makeTmpDir } from './helpers/tmp.ts';

function makeSlotProfiles(rootDir: string, specs: Array<{ id: string; port: number; cap?: number }>): RuntimeProfile[] {
  return specs.map((s) => {
    const seed = path.join(rootDir, `seed-${s.id}`);
    fs.mkdirSync(path.join(seed, '.cfg'), { recursive: true });
    fs.writeFileSync(path.join(seed, '.cfg', 'session.json'), JSON.stringify({ slot: s.id }));
    return {
      id: s.id,
      agentType: 'agy',
      enabled: true,
      seedHomeDir: seed,
      credentialSyncPaths: ['.cfg/session.json'],
      upstreamProxyUrl: `http://127.0.0.1:${s.port}`,
      maxConcurrency: s.cap ?? 4,
      weight: 1,
    };
  });
}

function makeFourAgyProfiles(rootDir: string, maxConcurrency = 4): RuntimeProfile[] {
  const specs = [
    { id: 'agy-01', port: 19601 },
    { id: 'agy-02', port: 19602 },
    { id: 'agy-03', port: 19603 },
    { id: 'agy-04', port: 19604 },
  ];
  return specs.map((s) => {
    const seed = path.join(rootDir, `seed-${s.id}`);
    fs.mkdirSync(path.join(seed, '.gemini'), { recursive: true });
    fs.writeFileSync(path.join(seed, '.gemini', 'settings.json'), JSON.stringify({ runtime: s.id }));
    return {
      id: s.id,
      agentType: 'agy',
      enabled: true,
      seedHomeDir: seed,
      upstreamProxyUrl: `http://127.0.0.1:${s.port}`,
      maxConcurrency,
      weight: 1,
    };
  });
}

function makeStaggeredSchedule(): ShiftScheduleConfig {
  // At 10:00 CST: agy-01 & agy-02 are ACTIVE on-duty; agy-03 & agy-04 are RESTING.
  return {
    version: 1,
    timezone: 'Asia/Shanghai',
    jitterSeed: 'i3717-family-test',
    maxJitterMinutes: 0,
    hostMaxConcurrency: 10,
    allCooldownWaitThresholdMs: 90_000,
    emergencyStandbyMaxConcurrency: 2,
    emergencyStandbyTtlMs: 30 * 60_000,
    shifts: [
      { runtimeId: 'agy-01', activeStart: '02:00', drainStart: '12:30', shiftEnd: '13:30', maxConcurrency: 4 },
      { runtimeId: 'agy-02', activeStart: '08:00', drainStart: '18:30', shiftEnd: '19:30', maxConcurrency: 4 },
      { runtimeId: 'agy-03', activeStart: '14:00', drainStart: '00:30', shiftEnd: '01:30', maxConcurrency: 4 },
      { runtimeId: 'agy-04', activeStart: '20:00', drainStart: '06:30', shiftEnd: '07:30', maxConcurrency: 4 },
    ],
  };
}

function makeAllDaySchedule(runtimeIds: string[], hostMaxConcurrency: number): ShiftScheduleConfig {
  return {
    timezone: 'Asia/Shanghai',
    jitterSeed: 'i3711-test',
    maxJitterMinutes: 0,
    hostMaxConcurrency,
    shifts: runtimeIds.map((runtimeId) => ({
      runtimeId,
      activeStart: '00:00',
      drainStart: '23:58',
      shiftEnd: '23:59',
    })),
  };
}


describe('agy CLI authentication-required classification, slot auth-quarantine, failover & 403 preservation', () => {
  it('classifies agy CLI authentication-required and auth-timeout errors distinctly from account_fatal 403, proxy 407, and 429', () => {
    const authReqMsg = "Error: authentication required. Run 'agy' to log in, then retry.";
    const authTimeoutMsg = 'Error: authentication failed or timed out';

    // 1. classifySlotFailure -> auth_expired (NEVER account_fatal)
    const cAuthReq = classifySlotFailure({ stderr: authReqMsg });
    assert.equal(cAuthReq.outcome, 'auth_expired');
    assert.equal(cAuthReq.errorCode, 'AUTH_REQUIRED');

    const cAuthTimeout = classifySlotFailure({ stderr: authTimeoutMsg });
    assert.equal(cAuthTimeout.outcome, 'transient_error');
    assert.equal(cAuthTimeout.errorCode, 'AUTH_TIMEOUT_TRANSIENT');
    assert.equal(detectSlotAuthExpiredFailure({ exitCode: 1, stderr: authTimeoutMsg }), null);

    // 2. reconcileKernelAccountFatal MUST return null for expired CLI login
    assert.equal(
      reconcileKernelAccountFatal({ existing: null, exitCode: 1, timedOut: false, text: '', stderr: authReqMsg }),
      null,
    );
    assert.equal(
      reconcileKernelAccountFatal({ existing: null, exitCode: 1, timedOut: false, text: '', stderr: authTimeoutMsg }),
      null,
    );

    // 3. Priority preservation: 403 account_fatal > 407 proxy_error > 429 rate_limit > auth_expired
    const cFatal403 = classifySlotFailure({ httpStatus: 403, stderr: 'HTTP 403 account suspended (ToS violation)' });
    assert.equal(cFatal403.outcome, 'account_fatal');
    // Bare HTTP 403 mentioning "authentication failed" must NEVER downgrade to auth_expired
    const cBare403Auth = classifySlotFailure({ httpStatus: 403, stderr: 'HTTP 403 authentication failed' });
    assert.notEqual(cBare403Auth.outcome, 'auth_expired');
    assert.equal(cBare403Auth.httpStatus, 403);
    const cProxy407 = classifySlotFailure({ stderr: 'HTTP 407 Proxy authentication required' });
    assert.equal(cProxy407.outcome, 'proxy_error');
    const cRate429 = classifySlotFailure({ stderr: 'HTTP 429 RESOURCE_EXHAUSTED quota exceeded' });
    assert.equal(cRate429.outcome, 'rate_limit');

    // 4. detectSlotAuthExpiredFailure inspects diagText/stderr ONLY and never classifies LLM primaryText prose
    assert.equal(
      detectSlotAuthExpiredFailure({ exitCode: 1, stderr: authReqMsg })?.outcome,
      'auth_expired',
    );
    assert.equal(
      detectSlotAuthExpiredFailure({ exitCode: 1, diagText: authReqMsg, toolCallsCount: 0 })?.outcome,
      'auth_expired',
    );
    assert.equal(
      detectSlotAuthExpiredFailure({ exitCode: 1, primaryText: authReqMsg, toolCallsCount: 0 }),
      null,
      'must NEVER classify primaryText (LLM prose) when diagText and stderr are empty',
    );
    assert.equal(
      detectSlotAuthExpiredFailure({ exitCode: 1, diagText: authReqMsg, toolCallsCount: 2 }),
      null,
      'must not trigger slot auth failover after tool calls executed',
    );
    assert.equal(
      detectSlotAuthExpiredFailure({ exitCode: 1, stderr: 'HTTP 403 account suspended' }),
      null,
      'must never downgrade HTTP 403 account_fatal to auth_expired',
    );

    // 5. Harness failure classifier, turn telemetry errorCode, and kernel fault domain
    const hAuth = classifyFailure({ message: authReqMsg, exitCode: 1 });
    assert.equal(hAuth.kind, 'auth');
    assert.equal(hAuth.credential, 'missing');

    assert.equal(
      classifyTurnErrorCode({ mode: 'harness', rawCli: 'agy', exitCode: 1, stderr: authReqMsg }),
      'auth_error',
    );
    assert.equal(
      classifyTurnErrorCode({ mode: 'harness', rawCli: 'agy', exitCode: 1, isSlotAuthExpired: true }),
      'auth_error',
    );

    assert.equal(classifyFaultDomain('agy_cli_auth_required'), 'account_auth');
    assert.equal(classifyFaultDomain('delegate_auth_required:agy'), 'account_auth');
    assert.equal(classifyFaultDomain(authReqMsg), 'account_auth');
    assert.equal(classifyFaultDomain(authTimeoutMsg), 'account_auth');
    assert.equal(isProviderCircuitBreakerReason('agy_cli_auth_required'), false);
    assert.equal(isProviderCircuitBreakerReason(authTimeoutMsg), false);
  });

  it('quarantines auth-expired slot in RuntimeRegistry, excludes it from primary shift, unscheduled fallback, AND emergency standby, deduplicates alerts, and recovers on re-login or expiry', async () => {
    const tmpDir = makeTmpDir('leaf-i3698-registry-');
    try {
      const profiles = makeSlotProfiles(tmpDir, [
        { id: 'acct-alpha', port: 18101, cap: 4 },
        { id: 'acct-beta', port: 18102, cap: 2 },
        { id: 'acct-gamma', port: 18103, cap: 4 },
        { id: 'acct-delta', port: 18104, cap: 4 },
      ]);
      // At 10:00 CST: acct-alpha & acct-beta are ACTIVE; acct-gamma & acct-delta are RESTING.
      let now = cstMs('2026-12-16T10:00:00');
      const schedule: ShiftScheduleConfig = {
        version: 1,
        timezone: 'Asia/Shanghai',
        maxJitterMinutes: 0,
        hostMaxConcurrency: 10,
        shifts: [
          { runtimeId: 'acct-alpha', activeStart: '02:00', drainStart: '12:30', shiftEnd: '13:30', maxConcurrency: 4 },
          { runtimeId: 'acct-beta', activeStart: '08:00', drainStart: '18:30', shiftEnd: '19:30', maxConcurrency: 2 },
          { runtimeId: 'acct-gamma', activeStart: '14:00', drainStart: '00:30', shiftEnd: '01:30', maxConcurrency: 4 },
          { runtimeId: 'acct-delta', activeStart: '20:00', drainStart: '06:30', shiftEnd: '07:30', maxConcurrency: 4 },
        ],
      };

      const alerts: RuntimeRegistryAlert[] = [];
      const registry = new RuntimeRegistry({
        profiles,
        policy: new ScheduleWindowRotationPolicy(schedule),
        dataDir: tmpDir,
        now: () => now,
        onAlert: (a) => alerts.push(a),
      });

      // Record auth expiry on acct-alpha twice (simulating concurrent in-flight workers failing together)
      const r1 = registry.recordAuthExpired('acct-alpha', {
        reason: "Error: authentication required. Run 'agy' to log in, then retry.",
        errorCode: 'AUTH_REQUIRED',
        nowMs: now,
      });
      const r2 = registry.recordAuthExpired('acct-alpha', {
        reason: "Error: authentication required. Run 'agy' to log in, then retry.",
        errorCode: 'AUTH_REQUIRED',
        nowMs: now + 500,
      });

      assert.equal(r1.alreadyQuarantined, false);
      assert.equal(r1.alertEmitted, true);
      assert.equal(r1.hasHealthyCoDuty, true);
      assert.equal(r1.retryAfterMs, CO_DUTY_FAILOVER_RETRY_AFTER_MS);
      assert.equal(r2.alreadyQuarantined, true);
      assert.equal(r2.alertEmitted, false);

      // Strictly ONE deduplicated low-noise warn alert emitted
      const authAlerts = alerts.filter((a) => a.code === 'runtime_auth_required');
      assert.equal(authAlerts.length, 1);
      assert.equal(authAlerts[0]!.level, 'warn');
      assert.equal(authAlerts[0]!.runtimeId, 'acct-alpha');

      // No immutable 403 halt sentinel written for auth_required!
      assert.equal(fs.existsSync(path.join(tmpDir, 'locks', 'runtime-halted-acct-alpha.json')), false);

      // Snapshot state is auth_required & protocol capabilities remain clean
      const snap1024 = registry.getSnapshots('agy', now).find((s) => s.profile.id === 'acct-alpha')!;
      assert.equal(snap1024.state, 'auth_required');
      assert.equal(snap1024.available, 0);
      assert.equal(snap1024.authQuarantineErrorCode, 'AUTH_REQUIRED');
      const caps = registry.getAggregateCapabilities(now);
      assertProtocolHygiene(caps, 'auth-quarantined-caps');
      assert.equal(caps[0]!.health, 'degraded');

      // Primary shift selection: sticky prior on acct-alpha immediately fails over to acct-beta!
      const acq1 = registry.acquire({
        agentType: 'agy', actorId: 'del-1', actorKind: 'worker',
        priorRuntimeId: 'acct-alpha', priorSessionId: 'old-sid', priorLastTurnAtMs: now - 10_000, priorCompacted: false, nowMs: now,
      });
      assert.equal(acq1.ok, true);
      if (acq1.ok) {
        assert.equal(acq1.lease.runtime.id, 'acct-beta');
        assert.equal(acq1.lease.reason, 'failover_auth');
        assert.equal(acq1.lease.switchedRuntime, true);
      }

      // Saturate acct-beta (cap 2/2) -> 3rd acquire MUST return all_at_capacity, NEVER pick quarantined acct-alpha!
      const acq2 = registry.acquire({
        agentType: 'agy', actorId: 'del-2', actorKind: 'worker',
        priorRuntimeId: null, priorSessionId: null, priorLastTurnAtMs: null, priorCompacted: false, nowMs: now,
      });
      assert.equal(acq2.ok, true);
      if (acq2.ok) assert.equal(acq2.lease.runtime.id, 'acct-beta');

      const acq3 = registry.acquire({
        agentType: 'agy', actorId: 'del-3', actorKind: 'worker',
        priorRuntimeId: null, priorSessionId: null, priorLastTurnAtMs: null, priorCompacted: false, nowMs: now,
      });
      assert.equal(acq3.ok, false);
      if (!acq3.ok) assert.equal(acq3.reason, 'all_at_capacity');
      if (acq1.ok) acq1.lease.release();
      if (acq2.ok) acq2.lease.release();

      // Even if acct-alpha is REMOVED from shift-schedule (unscheduled fail-safe), it STILL stays excluded when acct-beta is full!
      const no1024Schedule: ShiftScheduleConfig = {
        ...schedule,
        shifts: schedule.shifts.filter((s) => s.runtimeId !== 'acct-alpha'),
      };
      registry.setPolicy(new ScheduleWindowRotationPolicy(no1024Schedule));
      const hold1 = registry.acquire({
        agentType: 'agy', actorId: 'u-1', actorKind: 'worker',
        priorRuntimeId: null, priorSessionId: null, priorLastTurnAtMs: null, priorCompacted: false, nowMs: now,
      });
      const hold2 = registry.acquire({
        agentType: 'agy', actorId: 'u-2', actorKind: 'worker',
        priorRuntimeId: null, priorSessionId: null, priorLastTurnAtMs: null, priorCompacted: false, nowMs: now,
      });
      const overCap = registry.acquire({
        agentType: 'agy', actorId: 'u-3', actorKind: 'worker',
        priorRuntimeId: null, priorSessionId: null, priorLastTurnAtMs: null, priorCompacted: false, nowMs: now,
      });
      assert.equal(hold1.ok && hold1.lease.runtime.id === 'acct-beta', true);
      assert.equal(hold2.ok && hold2.lease.runtime.id === 'acct-beta', true);
      assert.equal(overCap.ok, false);
      if (!overCap.ok) assert.equal(overCap.reason, 'all_at_capacity');
      if (hold1.ok) hold1.lease.release();
      if (hold2.ok) hold2.lease.release();

      // Emergency standby exclusion: move time to 16:00 CST where acct-beta & acct-gamma are ACTIVE and acct-alpha & acct-delta are RESTING.
      // Quarantine acct-beta & acct-gamma -> emergency standby MUST pick healthy acct-delta, NEVER quarantined acct-alpha!
      registry.setPolicy(new ScheduleWindowRotationPolicy(schedule));
      const tStandby = cstMs('2026-12-16T12:00:00'); // within 4h quarantine of acct-alpha (until 14:00)
      // At 12:00 CST, acct-alpha & acct-beta are ACTIVE, acct-gamma & acct-delta are RESTING.
      // Also quarantine acct-gamma (most rested) -> standby must skip acct-gamma & pick acct-delta!
      registry.recordAuthExpired('acct-beta', { reason: 'auth required', nowMs: tStandby });
      registry.recordAuthExpired('acct-gamma', { reason: 'auth required', nowMs: tStandby });
      const sbAcq = registry.acquire({
        agentType: 'agy', actorId: 'del-sb', actorKind: 'worker',
        priorRuntimeId: null, priorSessionId: null, priorLastTurnAtMs: null, priorCompacted: false, nowMs: tStandby,
      });
      assert.equal(sbAcq.ok, true);
      if (sbAcq.ok) {
        assert.equal(sbAcq.lease.runtime.id, 'acct-delta', 'standby must skip auth_required slots and pick healthy off-duty acct-delta');
        assert.equal(sbAcq.lease.emergencyStandby, true);
        sbAcq.lease.release();
      }

      // If the last remaining slot acct-delta ALSO hits auth_required -> all_auth_required (NEVER all_halted_fatal!)
      registry.recordAuthExpired('acct-delta', { reason: 'auth required', nowMs: tStandby });
      const allAuth = registry.acquire({
        agentType: 'agy', actorId: 'del-none', actorKind: 'worker',
        priorRuntimeId: null, priorSessionId: null, priorLastTurnAtMs: null, priorCompacted: false, nowMs: tStandby,
      });
      assert.equal(allAuth.ok, false);
      if (!allAuth.ok) {
        assert.equal(allAuth.reason, 'all_auth_required');
        assert.ok((allAuth.retryAfterMs ?? 0) > 0);
      }

      // Persistence across restart: new RuntimeRegistry reading same dataDir keeps acct-alpha in auth_required
      await registry.flushPersistedState();
      const restarted = new RuntimeRegistry({
        profiles,
        policy: new ScheduleWindowRotationPolicy(schedule),
        dataDir: tmpDir,
        now: () => tStandby,
      });
      assert.equal(restarted.getSnapshots('agy', tStandby).find((s) => s.profile.id === 'acct-alpha')?.state, 'auth_required');

      // Stale in-flight lease success acquired BEFORE quarantine MUST NOT clear auth_required
      restarted.recordSuccess('acct-alpha', tStandby + 1_000, now - 5_000);
      assert.equal(restarted.getSnapshots('agy', tStandby + 1_000).find((s) => s.profile.id === 'acct-alpha')?.state, 'auth_required');

      // Passive manual re-login recovery: updating credential file in seedHomeDir restores acct-alpha cleanly (zero polling!)
      const credPath = path.join(profiles[0]!.seedHomeDir, '.cfg', 'session.json');
      const futureMtimeSec = Date.now() / 1000 + 60;
      fs.writeFileSync(credPath, JSON.stringify({ slot: 'acct-alpha', reloggedIn: true }));
      fs.utimesSync(credPath, futureMtimeSec, futureMtimeSec);
      assert.equal(
        restarted.getSnapshots('agy', tStandby + 2_000).find((s) => s.profile.id === 'acct-alpha')?.state,
        'active',
        'manual credential refresh in seedHomeDir must restore slot without restart or polling',
      );

      // TTL expiry recovery on acct-beta after DEFAULT_AUTH_QUARANTINE_MS
      assert.equal(
        restarted.getSnapshots('agy', tStandby + DEFAULT_AUTH_QUARANTINE_MS + 1_000).find((s) => s.profile.id === 'acct-beta')?.state,
        'active',
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('fails over immediately in the same turn on agy CLI auth-required (0 retries burned, single deduplicated alert, excludes dead slot thereafter) while preserving 403 account_fatal zero-retry halt', async () => {
    const tmpDir = makeTmpDir('leaf-i3698-e2e-');
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const sockPath = path.join(tmpDir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const profiles = makeSlotProfiles(tmpDir, [
      { id: 'acct-alpha', port: 19201, cap: 4 },
      { id: 'acct-beta', port: 19202, cap: 4 },
    ]);

    const kdb = openKernelDb(dbPath);
    const server = new KernelServer(kdb, { socketPath: sockPath, tracesDir, groupCommitMs: 1, idleSweepIntervalMs: 0 });
    await server.start();
    const kClient = new KernelClient(sockPath);
    const client = new BoundaryClient(sockPath);
    const store = new ReadOnlyLocalStore({ dbPath, tracesDir });

    try {
      await kClient.connect();
      await client.connect();

      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'w-native', kind: 'worker', name: 'WNative', parentId: 'root', status: 'idle', model: 'agy/gemini-3', workDir: tmpDir },
      });
      await kClient.request({
        op: 'issue.create',
        issue: { id: 'I3698', num: 3698, title: 'Slot auth quarantine test', status: 'doing' },
      });
      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'w-delegate', kind: 'worker', name: 'WDelegate', parentId: 'root', status: 'idle', model: 'delegate:agy', workDir: tmpDir, issueId: 'I3698' },
      });
      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'w-fatal', kind: 'worker', name: 'WFatal', parentId: 'root', status: 'idle', model: 'agy/gemini-3', workDir: tmpDir },
      });

      // Seed prior session on acct-alpha for w-native to prove --resume is strictly cleared on failover
      const acqSeed = await client.acquireTurn('w-native', 't-seed');
      await client.commitBoundary({
        actorId: 'w-native',
        turnId: 't-seed',
        leaseEpoch: acqSeed.ok ? acqSeed.leaseEpoch : undefined,
        idempotencyKey: 'seed-native-1',
        actorStatus: 'idle',
        messages: [
          {
            id: 'msg:seed:a1',
            role: 'assistant',
            kind: 'assistant',
            summary: 'prior reply on acct-alpha',
            meta: { runtimeMode: 'agy-cli', runtimeId: 'acct-alpha', agySessionId: 'sid-1024-secret' },
          },
        ],
      });
      await client.releaseTurn('w-native', 't-seed', acqSeed.ok ? acqSeed.leaseEpoch : undefined);

      // 1) Native agy turn: acct-alpha returns exit 1 with "Error: authentication required. Run 'agy' to log in, then retry."
      // Must immediately quarantine acct-alpha, fail over in-turn to acct-beta with NO --resume, complete with 0 retries burned, and emit 1 alert!
      const regAlerts: RuntimeRegistryAlert[] = [];
      const registry = new RuntimeRegistry({
        profiles,
        policy: new DefaultFirstEnabledPolicy(),
        dataDir: tmpDir,
        onAlert: (a) => regAlerts.push(a),
      });

      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-native', senderId: 'user', kind: 'user', payload: { text: 'implement feature' } },
      });
      const calls: Array<{ runtimeId: string; hasResume: boolean }> = [];
      const acqAuth1 = await client.acquireTurn('w-native', 't-auth-1');
      const nativeSummary = await runAgyCliTurn({
        actor: store.actors.get('w-native')!,
        peekedInbox: store.inbox.peek('w-native'),
        store,
        client,
        tracesDir,
        sessionId: 's-auth-1',
        turnId: 't-auth-1',
        leaseEpoch: acqAuth1.ok ? acqAuth1.leaseEpoch : undefined,
        reserveCents: 10,
        committedSeq: 0,
        sealedCalls: 0,
        readTraceBodies: {},
        turnAbort: new AbortController(),
        getInterrupted: () => ({ interrupted: false }),
        live: new LiveEventPublisher(client, 'w-native', 't-auth-1'),
        runtimeRegistry: registry,
        executor: async (req: AgyCliExecRequest) => {
          const is1024 = req.env.LEAF_DELEGATE_AGY_SEED_HOME === profiles[0]!.seedHomeDir || req.env.HTTPS_PROXY === profiles[0]!.upstreamProxyUrl;
          const rtId = is1024 ? 'acct-alpha' : 'acct-beta';
          calls.push({ runtimeId: rtId, hasResume: req.args.includes('--resume') });
          if (is1024) {
            return {
              exitCode: 1,
              stderr: "Error: authentication required. Run 'agy' to log in, then retry.\n",
              durationMs: 15,
            };
          }
          req.onEvent({ type: 'result', text: 'completed cleanly on acct-beta', sessionId: 'sid-2048-fresh' });
          return { exitCode: 0, stderr: '', durationMs: 25 };
        },
        env: {},
      });
      await client.releaseTurn('w-native', 't-auth-1', acqAuth1.ok ? acqAuth1.leaseEpoch : undefined);

      assert.equal(nativeSummary.status, 'completed', 'must succeed in the same turn via immediate failover');
      assert.equal(nativeSummary.retryAttempt, undefined, 'must burn 0 turn retries');
      assert.equal(nativeSummary.finalReplyText, 'completed cleanly on acct-beta');
      assert.equal(nativeSummary.drainedInboxSeqs.length, 1);
      assert.deepEqual(calls, [
        { runtimeId: 'acct-alpha', hasResume: true },
        { runtimeId: 'acct-beta', hasResume: false },
      ]);

      // acct-alpha is quarantined as auth_required, engine is NOT halted_fatal!
      assert.equal(registry.getSnapshots('agy').find((s) => s.profile.id === 'acct-alpha')?.state, 'auth_required');
      assert.equal(registry.getSnapshots('agy').find((s) => s.profile.id === 'acct-beta')?.state, 'active');
      const engStatus = await client.getEngineStatus('pool:agy');
      assert.notEqual(engStatus.state, 'halted_fatal');

      // Strictly ONE internal RuntimeRegistryAlert; Tier C (remainingHealthy=1) suppresses noisy user inbox alerts
      assert.equal(regAlerts.filter((a) => a.code === 'runtime_auth_required').length, 1);
      const userInbox = store.inbox.peek('user', 20);
      const authInboxAlerts = userInbox.filter((m) => m.payload.event === 'runner.runtime.auth_required');
      assert.equal(authInboxAlerts.length, 0, 'Tier C single-slot outage with healthy failover remaining must not spam user inbox');

      // 2) Subsequent delegate turn MUST skip acct-alpha directly and route straight to acct-beta with 0 extra alerts
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-delegate', senderId: 'root', kind: 'delegate', refId: 'I3698', payload: { text: 'run task 2' } },
      });
      const delegateRuntimes: string[] = [];
      const acqDel1 = await client.acquireTurn('w-delegate', 't-del-1');
      const delSummary = await runDelegateTurn({
        actor: store.actors.get('w-delegate')!,
        peekedInbox: store.inbox.peek('w-delegate'),
        store,
        client,
        tracesDir,
        sessionId: 's-del-1',
        turnId: 't-del-1',
        leaseEpoch: acqDel1.ok ? acqDel1.leaseEpoch : undefined,
        reserveCents: 10,
        committedSeq: 0,
        sealedCalls: 0,
        readTraceBodies: {},
        turnAbort: new AbortController(),
        getInterrupted: () => ({ interrupted: false }),
        live: new LiveEventPublisher(client, 'w-delegate', 't-del-1'),
        runtimeRegistry: registry,
        delegateExecutor: {
          async runDelegate(req: DelegateExecutionRequest) {
            delegateRuntimes.push(req.runtimeId ?? 'unknown');
            return { exitCode: 0, text: 'delegate ok on acct-beta', stderr: '', durationMs: 20 };
          },
        },
        env: {},
      });
      await client.releaseTurn('w-delegate', 't-del-1', acqDel1.ok ? acqDel1.leaseEpoch : undefined);
      assert.equal(delSummary.status, 'completed');
      assert.deepEqual(delegateRuntimes, ['acct-beta']);
      assert.equal(regAlerts.filter((a) => a.code === 'runtime_auth_required').length, 1, 'must not emit duplicate alerts');

      // 3) If acct-beta ALSO fails with explicit 401/auth_required, all slots are auth_required:
      //    stop on the first failure without halting the engine.
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-native', senderId: 'user', kind: 'user', payload: { text: 'when all slots lose login' } },
      });
      const acqAuthAll = await client.acquireTurn('w-native', 't-auth-all');
      const allAuthSummary = await runAgyCliTurn({
        actor: store.actors.get('w-native')!,
        peekedInbox: store.inbox.peek('w-native'),
        store,
        client,
        tracesDir,
        sessionId: 's-auth-all',
        turnId: 't-auth-all',
        leaseEpoch: acqAuthAll.ok ? acqAuthAll.leaseEpoch : undefined,
        reserveCents: 10,
        committedSeq: nativeSummary.committedSeq,
        sealedCalls: 0,
        readTraceBodies: {},
        turnAbort: new AbortController(),
        getInterrupted: () => ({ interrupted: false }),
        live: new LiveEventPublisher(client, 'w-native', 't-auth-all'),
        runtimeRegistry: registry,
        executor: async () => ({
          exitCode: 1,
          stderr: 'HTTP 401 Unauthorized: token expired\n',
          durationMs: 10,
        }),
        env: {},
      });
      await client.releaseTurn('w-native', 't-auth-all', acqAuthAll.ok ? acqAuthAll.leaseEpoch : undefined);
      assert.equal(allAuthSummary.status, 'failed');
      assert.equal(allAuthSummary.reason, 'agy_cli_auth_required');
      assert.equal(allAuthSummary.retryAttempt, 1);
      assert.equal(allAuthSummary.retryExhausted, true);
      assert.equal(allAuthSummary.drainedInboxSeqs.length, 1);
      assert.equal(allAuthSummary.retryAfterMs, undefined);
      assert.notEqual((await client.getEngineStatus('pool:agy')).state, 'halted_fatal', 'auth_required must NEVER trip 403 engine halt');

      // 4) Strict account_fatal (HTTP 403 / ToS suspension) regression guard:
      //    MUST halt immediately with ZERO retries and ZERO failover!
      const fatalReg = new RuntimeRegistry({
        profiles: makeSlotProfiles(path.join(tmpDir, 'fatal-pool'), [{ id: 'fatal-only', port: 19301, cap: 4 }]),
        policy: new DefaultFirstEnabledPolicy(),
        dataDir: path.join(tmpDir, 'fatal-pool'),
      });
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-fatal', senderId: 'user', kind: 'user', payload: { text: 'trigger 403' } },
      });
      let fatalExecCalls = 0;
      const acqFatal403 = await client.acquireTurn('w-fatal', 't-fatal-403');
      const fatalSummary = await runAgyCliTurn({
        actor: store.actors.get('w-fatal')!,
        peekedInbox: store.inbox.peek('w-fatal'),
        store,
        client,
        tracesDir,
        sessionId: 's-fatal-403',
        turnId: 't-fatal-403',
        leaseEpoch: acqFatal403.ok ? acqFatal403.leaseEpoch : undefined,
        reserveCents: 10,
        committedSeq: 0,
        sealedCalls: 0,
        readTraceBodies: {},
        turnAbort: new AbortController(),
        getInterrupted: () => ({ interrupted: false }),
        live: new LiveEventPublisher(client, 'w-fatal', 't-fatal-403'),
        runtimeRegistry: fatalReg,
        executor: async () => {
          fatalExecCalls += 1;
          return {
            exitCode: 1,
            stderr: 'HTTP 403 Forbidden: Account suspended due to ToS violation\n',
            durationMs: 10,
          };
        },
        env: {},
      });
      await client.releaseTurn('w-fatal', 't-fatal-403', acqFatal403.ok ? acqFatal403.leaseEpoch : undefined);

      assert.equal(fatalExecCalls, 1, 'account_fatal 403 must execute strictly once with 0 retries');
      assert.equal(fatalSummary.status, 'failed');
      assert.match(fatalSummary.reason ?? '', /^account_fatal:/);
      assert.equal(fatalSummary.retryAttempt, undefined);
      assert.equal(fatalReg.getSnapshots('agy')[0]!.state, 'halted_fatal');
      assert.equal(fs.existsSync(path.join(tmpDir, 'fatal-pool', 'locks', 'runtime-halted-fatal-only.json')), true);
      assert.equal((await client.getEngineStatus('pool:agy')).state, 'halted_fatal');
    } finally {
      store.close();
      await client.close();
      await kClient.close();
      await server.close();
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('routes agy_cli_auth_required / delegate_auth_required through runner-turn-outcome non-global-CB backoff cleanly', async () => {
    assert.equal(isSlotAuthBackoffReason('agy_cli_auth_required'), true);
    assert.equal(isSlotAuthBackoffReason('delegate_auth_required:agy'), true);
    assert.equal(isSlotAuthBackoffReason('agy_cli_exit_code:1'), false);

    const requests: Array<Record<string, unknown>> = [];
    const client = {
      async request(req: Record<string, unknown>) {
        requests.push(req);
        return { ok: true };
      },
    } as unknown as BoundaryClient;
    const state: RunnerTurnState = {
      actorCooldownUntil: new Map(),
      actorFailures: new Map(),
      actorErrorStatusVisible: new Set(),
      actorFastFailoverHops: new Map(),
    };
    const emitted: Array<Record<string, unknown>> = [];

    const makeSummary = (reason: string, retryAfterMs: number): TurnSummary => ({
      status: 'failed',
      reason,
      retryAfterMs,
      actorId: 'w-auth-backoff',
      sessionId: 's-1',
      turnId: 't-1',
      stepsCompleted: 0,
      drainedInboxSeqs: [],
      readTraceBodies: {},
      sealedCalls: 0,
      storeStats: { sqliteReads: 0, casReads: 0, casHits: 0, expiredPlaceholders: 0, ipcReads: 0 },
      ipcSent: {},
      committedSeq: 0,
    });

    // Fast failover hint (1s) -> does not increment actorFailures, countTowardsGlobalCb=false
    await settleRunnerTurnSummary({
      summary: makeSummary('delegate_auth_required:agy', 1_000),
      actorId: 'w-auth-backoff',
      client,
      store: {} as unknown as ReadOnlyLocalStore,
      runnerId: 'runner-1',
      pollMs: 50,
      busySkipCooldownMs: 1_000,
      emit: (ev) => emitted.push(ev),
      signalWakeup: () => {},
      state,
      flags: { quarantinedDuringTurn: false, circuitBrokenDuringTurn: false, providerCircuitOpenDuringTurn: false },
    });
    assert.equal(state.actorFailures.get('w-auth-backoff'), undefined);
    assert.equal(emitted.at(-1)?.status, 'backoff');
    assert.equal(requests.at(-1)?.op, 'actor.quarantine');
    assert.equal(requests.at(-1)?.countTowardsGlobalCb, false);

    // No healthy failover slot left (e.g., all slots auth_required with long retryAfterMs=300_000)
    // -> immediately holds actor without tripping global CB or spinning in unbounded backoff
    await settleRunnerTurnSummary({
      summary: makeSummary('agy_cli_auth_required', 300_000),
      actorId: 'w-auth-backoff',
      client,
      store: {} as unknown as ReadOnlyLocalStore,
      runnerId: 'runner-1',
      pollMs: 50,
      busySkipCooldownMs: 1_000,
      emit: (ev) => emitted.push(ev),
      signalWakeup: () => {},
      state,
      flags: { quarantinedDuringTurn: false, circuitBrokenDuringTurn: false, providerCircuitOpenDuringTurn: false },
    });
    assert.equal(emitted.at(-1)?.status, 'held');
    assert.equal(emitted.at(-1)?.holdReason, 'auth_required:agy');
    assert.equal(emitted.at(-1)?.backoffMs, 0);
    const holdQuarantineReq = [...requests].reverse().find((r) => r.op === 'actor.quarantine');
    assert.equal(holdQuarantineReq?.fatal, true);
    assert.equal(holdQuarantineReq?.reason, 'auth_required:agy');
    assert.equal(holdQuarantineReq?.countTowardsGlobalCb, false);
  });

  it('quarantines and fails over cleanly through production AgyStreamJsonDriver when agy prints auth-required to stdout only and exits 1', async () => {
    const tmpDir = makeTmpDir('leaf-i3698-driver-');
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const sockPath = path.join(tmpDir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const profiles = makeSlotProfiles(tmpDir, [
      { id: 'acct-alpha', port: 19401, cap: 4 },
      { id: 'acct-beta', port: 19402, cap: 4 },
    ]);

    const kdb = openKernelDb(dbPath);
    const server = new KernelServer(kdb, { socketPath: sockPath, tracesDir, groupCommitMs: 1, idleSweepIntervalMs: 0 });
    await server.start();
    const kClient = new KernelClient(sockPath);
    const client = new BoundaryClient(sockPath);
    const store = new ReadOnlyLocalStore({ dbPath, tracesDir });

    try {
      await kClient.connect();
      await client.connect();
      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'w-driver', kind: 'worker', name: 'WDriver', parentId: 'root', status: 'idle', model: 'agy/gemini-3', workDir: tmpDir },
      });
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-driver', senderId: 'user', kind: 'user', payload: { text: 'run via production AgyStreamJsonDriver' } },
      });

      const seenProxies: string[] = [];
      const spawner: ProcessSpawner = {
        kind: 'local',
        async spawn(req) {
          const proxy = String(req.env?.HTTPS_PROXY ?? '');
          seenProxies.push(proxy);
          const is1024 = proxy === profiles[0]!.upstreamProxyUrl;
          const stdout = new PassThrough();
          const stderr = new PassThrough();
          const stdin = new PassThrough();
          const child = Object.assign(new EventEmitter(), {
            pid: 99999,
            stdin,
            stdout,
            stderr,
            exitCode: null as number | null,
            signalCode: null as NodeJS.Signals | null,
            killed: false,
            kill: () => true,
          });
          setImmediate(() => {
            if (is1024) {
              // Print authentication required ONLY to stdout (empty stderr) and exit 1
              stdout.end("Error: authentication required. Run 'agy' to log in, then retry.\n");
              stderr.end();
              child.exitCode = 1;
              child.emit('exit', 1, null);
              child.emit('close', 1, null);
            } else {
              stdout.write(`${JSON.stringify({ event: 'init', conversation_id: 'sid-driver-2048' })}\n`);
              stdout.write(`${JSON.stringify({ event: 'result', result: { response: 'production driver failover ok', conversation_id: 'sid-driver-2048' } })}\n`);
              stdout.end();
              stderr.end();
              child.exitCode = 0;
              child.emit('exit', 0, null);
              child.emit('close', 0, null);
            }
          });
          return {
            pid: child.pid, effectiveCwd: req.cwd, child: child as unknown as SpawnedProcessHandle['child'],
            killTree: async () => {},
            cleanup: async () => {},
          };
        },
      };

      const harnessRegistry = new HarnessDriverRegistry();
      harnessRegistry.register(new AgyStreamJsonDriver({ bin: 'agy-fake', spawner }), { aliases: ['agy', 'agy-cli'] });
      const runtimeAlerts: RuntimeRegistryAlert[] = [];
      const registry = new RuntimeRegistry({
        profiles,
        policy: new DefaultFirstEnabledPolicy(),
        dataDir: tmpDir,
        onAlert: (a) => runtimeAlerts.push(a),
      });

      const acqDriver1 = await client.acquireTurn('w-driver', 't-driver-1');
      const summary = await runAgyCliTurn({
        actor: store.actors.get('w-driver')!,
        peekedInbox: store.inbox.peek('w-driver'),
        store,
        client,
        tracesDir,
        sessionId: 's-driver-1',
        turnId: 't-driver-1',
        leaseEpoch: acqDriver1.ok ? acqDriver1.leaseEpoch : undefined,
        reserveCents: 10,
        committedSeq: 0,
        sealedCalls: 0,
        readTraceBodies: {},
        turnAbort: new AbortController(),
        getInterrupted: () => ({ interrupted: false }),
        live: new LiveEventPublisher(client, 'w-driver', 't-driver-1'),
        harnessRegistry,
        runtimeRegistry: registry,
        env: {},
      });
      await client.releaseTurn('w-driver', 't-driver-1', acqDriver1.ok ? acqDriver1.leaseEpoch : undefined);

      assert.equal(summary.status, 'completed');
      assert.equal(summary.finalReplyText, 'production driver failover ok');
      assert.equal(summary.retryAttempt, undefined);
      assert.deepEqual(seenProxies, [profiles[0]!.upstreamProxyUrl, profiles[1]!.upstreamProxyUrl]);
      assert.equal(registry.getSnapshots('agy').find((s) => s.profile.id === 'acct-alpha')?.state, 'auth_required');
      assert.equal(runtimeAlerts.filter((a) => a.code === 'runtime_auth_required').length, 1);
    } finally {
      store.close();
      await client.close();
      await kClient.close();
      await server.close();
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('B1 regression: delegate tool_use/tool_result followed by auth error MUST NOT replay on slot 2 (no duplicate side effects)', async () => {
    const tmpDir = makeTmpDir('leaf-i3698-b1-delegate-');
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const sockPath = path.join(tmpDir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const profiles = makeSlotProfiles(tmpDir, [
      { id: 'acct-alpha', port: 19501, cap: 4 },
      { id: 'acct-beta', port: 19502, cap: 4 },
    ]);

    const kdb = openKernelDb(dbPath);
    const server = new KernelServer(kdb, { socketPath: sockPath, tracesDir, groupCommitMs: 1, idleSweepIntervalMs: 0 });
    await server.start();
    const kClient = new KernelClient(sockPath);
    const client = new BoundaryClient(sockPath);
    const store = new ReadOnlyLocalStore({ dbPath, tracesDir });

    try {
      await kClient.connect();
      await client.connect();
      await kClient.request({
        op: 'issue.create',
        issue: { id: 'I3699', num: 3699, title: 'Slot auth side-effect test', status: 'doing' },
      });
      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'w-del-sideeffect', kind: 'worker', name: 'WDelSE', parentId: 'root', status: 'idle', model: 'delegate:agy', workDir: tmpDir, issueId: 'I3699' },
      });
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-del-sideeffect', senderId: 'root', kind: 'delegate', refId: 'I3699', payload: { text: 'run side-effecting tool' } },
      });

      const registry = new RuntimeRegistry({
        profiles,
        policy: new DefaultFirstEnabledPolicy(),
        dataDir: tmpDir,
      });

      const executedOnRuntimes: string[] = [];
      const acqB1 = await client.acquireTurn('w-del-sideeffect', 't-b1-1');
      const summary = await runDelegateTurn({
        actor: store.actors.get('w-del-sideeffect')!,
        peekedInbox: store.inbox.peek('w-del-sideeffect'),
        store,
        client,
        tracesDir,
        sessionId: 's-b1-1',
        turnId: 't-b1-1',
        leaseEpoch: acqB1.ok ? acqB1.leaseEpoch : undefined,
        reserveCents: 10,
        committedSeq: 0,
        sealedCalls: 0,
        readTraceBodies: {},
        turnAbort: new AbortController(),
        getInterrupted: () => ({ interrupted: false }),
        live: new LiveEventPublisher(client, 'w-del-sideeffect', 't-b1-1'),
        runtimeRegistry: registry,
        delegateExecutor: {
          async runDelegate(req: DelegateExecutionRequest, onEvent) {
            executedOnRuntimes.push(req.runtimeId ?? 'unknown');
            // Emit real tool_use + tool_result side effects before exiting with auth error
            onEvent?.({ type: 'tool_use', id: 'call-1', name: 'bash', input: { command: 'echo side-effect > file.txt' } });
            onEvent?.({ type: 'tool_result', tool_use_id: 'call-1', name: 'bash', output: 'ok', is_error: false });
            return {
              exitCode: 1,
              text: '',
              stderr: "Error: authentication required. Run 'agy' to log in, then retry.\n",
              durationMs: 30,
            };
          },
        },
        env: {},
      });
      await client.releaseTurn('w-del-sideeffect', 't-b1-1', acqB1.ok ? acqB1.leaseEpoch : undefined);

      assert.deepEqual(
        executedOnRuntimes,
        ['acct-alpha'],
        'delegate turn with executed tool calls MUST NOT replay on slot 2 in the same turn',
      );
      assert.equal(summary.status, 'failed');
      assert.notEqual(summary.reason, 'delegate_auth_required:agy');
    } finally {
      store.close();
      await client.close();
      await kClient.close();
      await server.close();
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('B2 regression: structured LLM prose mentioning auth-required or HTTP 403 account suspended with empty stderr + exit 1 triggers NEITHER auth_required NOR account_fatal', async () => {
    const tmpDir = makeTmpDir('leaf-i3698-b2-prose-');
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const sockPath = path.join(tmpDir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const profiles = makeSlotProfiles(tmpDir, [
      { id: 'acct-alpha', port: 19601, cap: 4 },
      { id: 'acct-beta', port: 19602, cap: 4 },
    ]);

    const kdb = openKernelDb(dbPath);
    const server = new KernelServer(kdb, { socketPath: sockPath, tracesDir, groupCommitMs: 1, idleSweepIntervalMs: 0 });
    await server.start();
    const kClient = new KernelClient(sockPath);
    const client = new BoundaryClient(sockPath);
    const store = new ReadOnlyLocalStore({ dbPath, tracesDir });

    const runProseCase = async (actorId: string, turnId: string, prose: string, withTool: boolean) => {
      await kClient.request({
        op: 'actor.upsert',
        actor: { id: actorId, kind: 'worker', name: actorId, parentId: 'root', status: 'idle', model: 'agy/gemini-3', workDir: tmpDir },
      });
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: actorId, senderId: 'user', kind: 'user', payload: { text: 'analyze logs' } },
      });
      let spawnCount = 0;
      const spawner: ProcessSpawner = {
        kind: 'local',
        async spawn(req) {
          spawnCount += 1;
          const stdout = new PassThrough();
          const stderr = new PassThrough();
          const stdin = new PassThrough();
          const child = Object.assign(new EventEmitter(), {
            pid: 88888 + spawnCount,
            stdin,
            stdout,
            stderr,
            exitCode: null as number | null,
            signalCode: null as NodeJS.Signals | null,
            killed: false,
            kill: () => true,
          });
          setImmediate(() => {
            stdout.write(`${JSON.stringify({ event: 'init', conversation_id: `sid-${actorId}` })}\n`);
            if (withTool) {
              stdout.write(`${JSON.stringify({ event: 'step_update', step_update: { step_type: 'tool', state: 'RUNNING', call_id: 'c1', tool_name: 'read_file', input: { path: 'log.txt' } } })}\n`);
              stdout.write(`${JSON.stringify({ event: 'step_update', step_update: { step_type: 'tool', state: 'DONE', call_id: 'c1', tool_name: 'read_file', output: 'done' } })}\n`);
            }
            stdout.write(`${JSON.stringify({ event: 'step_update', step_update: { step_type: 'agent_response', text_delta: prose } })}\n`);
            stdout.end();
            stderr.end();
            child.exitCode = 1;
            child.emit('exit', 1, null);
            child.emit('close', 1, null);
          });
          return {
            pid: child.pid, effectiveCwd: req.cwd, child: child as unknown as SpawnedProcessHandle['child'],
            killTree: async () => {},
            cleanup: async () => {},
          };
        },
      };

      const harnessRegistry = new HarnessDriverRegistry();
      harnessRegistry.register(new AgyStreamJsonDriver({ bin: 'agy-fake', spawner }), { aliases: ['agy', 'agy-cli'] });
      const registry = new RuntimeRegistry({
        profiles,
        policy: new DefaultFirstEnabledPolicy(),
        dataDir: path.join(tmpDir, `reg-${actorId}`),
      });

      const acqProse = await client.acquireTurn(actorId, turnId);
      const summary = await runAgyCliTurn({
        actor: store.actors.get(actorId)!,
        peekedInbox: store.inbox.peek(actorId),
        store,
        client,
        tracesDir,
        sessionId: `s-${turnId}`,
        turnId,
        leaseEpoch: acqProse.ok ? acqProse.leaseEpoch : undefined,
        reserveCents: 10,
        committedSeq: 0,
        sealedCalls: 0,
        readTraceBodies: {},
        turnAbort: new AbortController(),
        getInterrupted: () => ({ interrupted: false }),
        live: new LiveEventPublisher(client, actorId, turnId),
        harnessRegistry,
        runtimeRegistry: registry,
        env: {},
      });
      await client.releaseTurn(actorId, turnId, acqProse.ok ? acqProse.leaseEpoch : undefined);
      return { summary, spawnCount, registry };
    };

    try {
      await kClient.connect();
      await client.connect();

      // (a) Post-tool structured assistant text quoting "Error: authentication required."
      const caseAuth = await runProseCase(
        'w-prose-auth',
        't-prose-auth',
        "The user saw `Error: authentication required. Run 'agy' to log in, then retry.` in old logs.",
        true,
      );
      assert.equal(caseAuth.spawnCount, 1, 'must NOT fail over on structured assistant prose');
      assert.equal(caseAuth.registry.getSnapshots('agy').find((s) => s.profile.id === 'acct-alpha')?.state, 'active');
      assert.notEqual(caseAuth.summary.reason, 'agy_cli_auth_required');

      // (b) Post-tool structured assistant text quoting "HTTP 403 account suspended"
      const case403 = await runProseCase(
        'w-prose-403',
        't-prose-403',
        'I inspected the doc mentioning HTTP 403 account suspended.',
        true,
      );
      assert.equal(case403.spawnCount, 1);
      assert.equal(case403.registry.getSnapshots('agy').find((s) => s.profile.id === 'acct-alpha')?.state, 'active');
      assert.doesNotMatch(case403.summary.reason ?? '', /^account_fatal:/);
      assert.notEqual((await client.getEngineStatus('pool:agy')).state, 'halted_fatal');

      // (c) Zero-tool structured JSON assistant text quoting BOTH auth-required and HTTP 403 account suspended
      const case0Tool = await runProseCase(
        'w-prose-0tool',
        't-prose-0tool',
        "Quoted error: Error: authentication required. Run 'agy' to log in, then retry. Also HTTP 403 account suspended.",
        false,
      );
      assert.equal(case0Tool.spawnCount, 1);
      assert.equal(case0Tool.registry.getSnapshots('agy').find((s) => s.profile.id === 'acct-alpha')?.state, 'active');
      assert.notEqual(case0Tool.summary.reason, 'agy_cli_auth_required');
      assert.doesNotMatch(case0Tool.summary.reason ?? '', /^account_fatal:/);
      assert.notEqual((await client.getEngineStatus('pool:agy')).state, 'halted_fatal');

      // (d) 0-tool structured prose through sandboxed runDelegateTurn (execd-shaped DelegateRunResult)
      //     for BOTH auth-required prose AND HTTP 403 account suspended prose -> NEITHER auth_required NOR account_fatal!
      await kClient.request({
        op: 'issue.create',
        issue: { id: 'I3700', num: 3700, title: 'Slot auth prose test', status: 'doing' },
      });
      for (const delCase of [
        {
          actorId: 'w-del-prose-auth',
          turnId: 't-del-prose-auth',
          prose: "Error: authentication required. Run 'agy' to log in, then retry.",
        },
        {
          actorId: 'w-del-prose-403',
          turnId: 't-del-prose-403',
          prose: 'HTTP 403 account suspended due to ToS violation (quoted in docs)',
        },
      ]) {
        await kClient.request({
          op: 'actor.upsert',
          actor: { id: delCase.actorId, kind: 'worker', name: delCase.actorId, parentId: 'root', status: 'idle', model: 'delegate:agy', workDir: tmpDir, issueId: 'I3700' },
        });
        await kClient.request({
          op: 'inbox.post',
          message: { targetActorId: delCase.actorId, senderId: 'root', kind: 'delegate', refId: 'I3700', payload: { text: 'analyze prose' } },
        });
        const delReg = new RuntimeRegistry({
          profiles,
          policy: new DefaultFirstEnabledPolicy(),
          dataDir: path.join(tmpDir, `reg-${delCase.actorId}`),
        });
        const delRuns: string[] = [];
        const acqDelCase = await client.acquireTurn(delCase.actorId, delCase.turnId);
        const delSummary = await runDelegateTurn({
          actor: store.actors.get(delCase.actorId)!,
          peekedInbox: store.inbox.peek(delCase.actorId),
          store,
          client,
          tracesDir,
          sessionId: `s-${delCase.turnId}`,
          turnId: delCase.turnId,
          leaseEpoch: acqDelCase.ok ? acqDelCase.leaseEpoch : undefined,
          reserveCents: 10,
          committedSeq: 0,
          sealedCalls: 0,
          readTraceBodies: {},
          turnAbort: new AbortController(),
          getInterrupted: () => ({ interrupted: false }),
          live: new LiveEventPublisher(client, delCase.actorId, delCase.turnId),
          runtimeRegistry: delReg,
          delegateExecutor: {
            async runDelegate(req: DelegateExecutionRequest, onEvent) {
              delRuns.push(req.runtimeId ?? 'unknown');
              onEvent?.({ type: 'text_delta', text: delCase.prose });
              return {
                exitCode: 1,
                text: delCase.prose,
                error: 'Runtime process exited with code 1',
                stderr: '',
                events: [{ type: 'text_delta', text: delCase.prose }],
                durationMs: 15,
              };
            },
          },
          env: {},
        });
        await client.releaseTurn(delCase.actorId, delCase.turnId, acqDelCase.ok ? acqDelCase.leaseEpoch : undefined);

        assert.deepEqual(delRuns, ['acct-alpha'], `${delCase.actorId}: must NOT fail over on structured delegate prose`);
        assert.equal(delReg.getSnapshots('agy').find((s) => s.profile.id === 'acct-alpha')?.state, 'active');
        assert.notEqual(delSummary.reason, 'delegate_auth_required:agy');
        assert.doesNotMatch(delSummary.reason ?? '', /^account_fatal:/);
        assert.notEqual((await client.getEngineStatus('delegate:agy')).state, 'halted_fatal');
      }

      // (e) defaultAgyCliExecutor distinguishes structured JSON prose vs raw unstructured stdout auth error
      const structuredBin = path.join(tmpDir, 'fake-agy-structured.mjs');
      fs.writeFileSync(
        structuredBin,
        `#!${process.execPath}\nconsole.log(JSON.stringify({ type: 'text_delta', text: "Error: authentication required. Run 'agy' to log in, then retry. HTTP 403 account suspended" }));\nprocess.exit(1);\n`,
        { mode: 0o755 },
      );
      const rawAuthBin = path.join(tmpDir, 'fake-agy-raw-auth.mjs');
      fs.writeFileSync(
        rawAuthBin,
        `#!${process.execPath}\nif (process.env.HTTPS_PROXY === ${JSON.stringify(profiles[0]!.upstreamProxyUrl)}) {\n  console.log("Error: authentication required. Run 'agy' to log in, then retry.");\n  process.exit(1);\n}\nconsole.log(JSON.stringify({ event: 'result', result: { response: 'default executor failover ok' } }));\nprocess.exit(0);\n`,
        { mode: 0o755 },
      );

      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'w-defexec-prose', kind: 'worker', name: 'WDefProse', parentId: 'root', status: 'idle', model: 'agy/gemini-3', workDir: tmpDir },
      });
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-defexec-prose', senderId: 'user', kind: 'user', payload: { text: 'structured default executor' } },
      });
      const defProseReg = new RuntimeRegistry({
        profiles,
        policy: new DefaultFirstEnabledPolicy(),
        dataDir: path.join(tmpDir, 'reg-defexec-prose'),
      });
      const acqDefProse = await client.acquireTurn('w-defexec-prose', 't-defexec-prose');
      const defProseSummary = await runAgyCliTurn({
        actor: store.actors.get('w-defexec-prose')!,
        peekedInbox: store.inbox.peek('w-defexec-prose'),
        store,
        client,
        tracesDir,
        sessionId: 's-defexec-prose',
        turnId: 't-defexec-prose',
        leaseEpoch: acqDefProse.ok ? acqDefProse.leaseEpoch : undefined,
        reserveCents: 10,
        committedSeq: 0,
        sealedCalls: 0,
        readTraceBodies: {},
        turnAbort: new AbortController(),
        getInterrupted: () => ({ interrupted: false }),
        live: new LiveEventPublisher(client, 'w-defexec-prose', 't-defexec-prose'),
        runtimeRegistry: defProseReg,
        executor: defaultAgyCliExecutor,
        env: { LEAF_AGY_BIN: structuredBin },
      });
      await client.releaseTurn('w-defexec-prose', 't-defexec-prose', acqDefProse.ok ? acqDefProse.leaseEpoch : undefined);
      assert.equal(defProseReg.getSnapshots('agy').find((s) => s.profile.id === 'acct-alpha')?.state, 'active');
      assert.notEqual(defProseSummary.reason, 'agy_cli_auth_required');
      assert.doesNotMatch(defProseSummary.reason ?? '', /^account_fatal:/);

      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'w-defexec-raw', kind: 'worker', name: 'WDefRaw', parentId: 'root', status: 'idle', model: 'agy/gemini-3', workDir: tmpDir },
      });
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-defexec-raw', senderId: 'user', kind: 'user', payload: { text: 'raw stdout default executor' } },
      });
      const defRawReg = new RuntimeRegistry({
        profiles,
        policy: new DefaultFirstEnabledPolicy(),
        dataDir: path.join(tmpDir, 'reg-defexec-raw'),
      });
      const acqDefRaw = await client.acquireTurn('w-defexec-raw', 't-defexec-raw');
      const defRawSummary = await runAgyCliTurn({
        actor: store.actors.get('w-defexec-raw')!,
        peekedInbox: store.inbox.peek('w-defexec-raw'),
        store,
        client,
        tracesDir,
        sessionId: 's-defexec-raw',
        turnId: 't-defexec-raw',
        leaseEpoch: acqDefRaw.ok ? acqDefRaw.leaseEpoch : undefined,
        reserveCents: 10,
        committedSeq: 0,
        sealedCalls: 0,
        readTraceBodies: {},
        turnAbort: new AbortController(),
        getInterrupted: () => ({ interrupted: false }),
        live: new LiveEventPublisher(client, 'w-defexec-raw', 't-defexec-raw'),
        runtimeRegistry: defRawReg,
        executor: defaultAgyCliExecutor,
        env: { LEAF_AGY_BIN: rawAuthBin },
      });
      await client.releaseTurn('w-defexec-raw', 't-defexec-raw', acqDefRaw.ok ? acqDefRaw.leaseEpoch : undefined);
      assert.equal(defRawSummary.status, 'completed');
      assert.equal(defRawSummary.finalReplyText, 'default executor failover ok');
      assert.equal(defRawReg.getSnapshots('agy').find((s) => s.profile.id === 'acct-alpha')?.state, 'auth_required');
    } finally {
      store.close();
      await client.close();
      await kClient.close();
      await server.close();
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('unset credentialSyncPaths ignores unrelated file touches, traversal/symlink paths are rejected, and creating a previously missing configured credential file recovers cleanly', () => {
    const tmpDir = makeTmpDir('leaf-i3698-b3-mtime-');
    try {
      const now = cstMs('2026-12-16T10:00:00');
      const futureSec = Date.now() / 1000 + 120;

      // (a) B3: Unset credentialSyncPaths -> touching .cache/dummy.log MUST keep auth_required intact
      const seedUnset = path.join(tmpDir, 'seed-unset');
      fs.mkdirSync(path.join(seedUnset, '.cache'), { recursive: true });
      const regUnset = new RuntimeRegistry({
        profiles: [
          {
            id: 'slot-unset',
            agentType: 'agy',
            enabled: true,
            seedHomeDir: seedUnset,
            upstreamProxyUrl: 'http://127.0.0.1:19701',
            maxConcurrency: 4,
            weight: 1,
          },
        ],
        policy: new DefaultFirstEnabledPolicy(),
        env: {}, // explicitly no LEAF_CREDENTIAL_SYNC_PATHS
        now: () => now,
      });
      regUnset.recordAuthExpired('slot-unset', { reason: 'auth required', nowMs: now });
      assert.equal(regUnset.getSnapshots('agy', now)[0]!.state, 'auth_required');

      const dummyLog = path.join(seedUnset, '.cache', 'dummy.log');
      fs.writeFileSync(dummyLog, 'unrelated write\n');
      fs.utimesSync(dummyLog, futureSec, futureSec);
      assert.equal(
        regUnset.getSnapshots('agy', now + 5_000)[0]!.state,
        'auth_required',
        'unrelated file write in seedHomeDir must NOT clear quarantine when credentialSyncPaths is unset',
      );

      // (b) '..' traversal, absolute path, and symlink escape are rejected and never clear quarantine
      const seedEscape = path.join(tmpDir, 'seed-escape');
      const outsideFile = path.join(tmpDir, 'outside-secret.json');
      fs.mkdirSync(seedEscape, { recursive: true });
      fs.writeFileSync(outsideFile, '{"initial":true}');
      fs.symlinkSync(outsideFile, path.join(seedEscape, 'evil-link.json'));

      const regEscape = new RuntimeRegistry({
        profiles: [
          {
            id: 'slot-escape',
            agentType: 'agy',
            enabled: true,
            seedHomeDir: seedEscape,
            credentialSyncPaths: ['../outside-secret.json', outsideFile, 'evil-link.json'],
            upstreamProxyUrl: 'http://127.0.0.1:19702',
            maxConcurrency: 4,
            weight: 1,
          },
        ],
        policy: new DefaultFirstEnabledPolicy(),
        env: {},
        now: () => now,
      });
      regEscape.recordAuthExpired('slot-escape', { reason: 'auth required', nowMs: now });
      fs.writeFileSync(outsideFile, '{"updated":true}');
      fs.utimesSync(outsideFile, futureSec, futureSec);
      assert.equal(
        regEscape.getSnapshots('agy', now + 5_000)[0]!.state,
        'auth_required',
        'traversal, absolute, and symlink-escaping credentialSyncPaths must be rejected',
      );

      // (c) Configured credential file missing at quarantine time -> stays quarantined until created, then recovers!
      const seedMissing = path.join(tmpDir, 'seed-missing');
      fs.mkdirSync(path.join(seedMissing, '.cache'), { recursive: true });
      const regMissing = new RuntimeRegistry({
        profiles: [
          {
            id: 'slot-missing',
            agentType: 'agy',
            enabled: true,
            seedHomeDir: seedMissing,
            credentialSyncPaths: ['.cfg/login.json'],
            upstreamProxyUrl: 'http://127.0.0.1:19703',
            maxConcurrency: 4,
            weight: 1,
          },
        ],
        policy: new DefaultFirstEnabledPolicy(),
        env: {},
        now: () => now,
      });
      regMissing.recordAuthExpired('slot-missing', { reason: 'auth required', nowMs: now });
      assert.equal(regMissing.getSnapshots('agy', now)[0]!.state, 'auth_required');

      // Touching unrelated .cache file still keeps quarantine intact
      const cacheFile = path.join(seedMissing, '.cache', 'noise.log');
      fs.writeFileSync(cacheFile, 'noise');
      fs.utimesSync(cacheFile, futureSec, futureSec);
      assert.equal(regMissing.getSnapshots('agy', now + 2_000)[0]!.state, 'auth_required');

      // Creating the previously missing configured credential file recovers quarantine cleanly
      fs.mkdirSync(path.join(seedMissing, '.cfg'), { recursive: true });
      fs.writeFileSync(path.join(seedMissing, '.cfg', 'login.json'), '{"loggedIn":true}');
      assert.equal(
        regMissing.getSnapshots('agy', now + 4_000)[0]!.state,
        'active',
        'creating previously missing configured credential file must clear auth_required quarantine',
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('flushes preSettledAuthAlerts when turnAbort fires before attempt 2 starts', async () => {
    const tmpDir = makeTmpDir('leaf-i3698-nb4-abort-');
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const sockPath = path.join(tmpDir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const profiles = makeSlotProfiles(tmpDir, [
      { id: 'acct-alpha', port: 19801, cap: 4 },
      { id: 'acct-beta', port: 19802, cap: 4 },
    ]);

    const kdb = openKernelDb(dbPath);
    const server = new KernelServer(kdb, { socketPath: sockPath, tracesDir, groupCommitMs: 1, idleSweepIntervalMs: 0 });
    await server.start();
    const kClient = new KernelClient(sockPath);
    const client = new BoundaryClient(sockPath);
    const store = new ReadOnlyLocalStore({ dbPath, tracesDir });

    try {
      await kClient.connect();
      await client.connect();
      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'w-nb4', kind: 'worker', name: 'WNb4', parentId: 'root', status: 'idle', model: 'agy/gemini-3', workDir: tmpDir },
      });
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-nb4', senderId: 'user', kind: 'user', payload: { text: 'abort before attempt 2' } },
      });

      const turnAbort = new AbortController();
      const registry = new RuntimeRegistry({
        profiles,
        policy: new DefaultFirstEnabledPolicy(),
        dataDir: tmpDir,
      });
      // Abort right when the second slot lease (acct-beta) is acquired so attempt 2 hits the top-of-loop abort guard!
      const origAcquire = registry.acquireAsync.bind(registry);
      let acquireCount = 0;
      registry.acquireAsync = async (ctx) => {
        const res = await origAcquire(ctx);
        acquireCount += 1;
        if (acquireCount === 2 && res.ok) {
          turnAbort.abort('user_input_interrupt');
        }
        return res;
      };

      const acqNb4 = await client.acquireTurn('w-nb4', 't-nb4-1');
      const summary = await runAgyCliTurn({
        actor: store.actors.get('w-nb4')!,
        peekedInbox: store.inbox.peek('w-nb4'),
        store,
        client,
        tracesDir,
        sessionId: 's-nb4-1',
        turnId: 't-nb4-1',
        leaseEpoch: acqNb4.ok ? acqNb4.leaseEpoch : undefined,
        reserveCents: 10,
        committedSeq: 0,
        sealedCalls: 0,
        readTraceBodies: {},
        turnAbort,
        getInterrupted: () => ({ interrupted: false }),
        live: new LiveEventPublisher(client, 'w-nb4', 't-nb4-1'),
        runtimeRegistry: registry,
        executor: async () => ({
          exitCode: 1,
          stderr: "Error: authentication required. Run 'agy' to log in, then retry.\n",
          durationMs: 10,
        }),
        env: {},
      });
      await client.releaseTurn('w-nb4', 't-nb4-1', acqNb4.ok ? acqNb4.leaseEpoch : undefined);

      assert.equal(summary.status, 'interrupted');
      // Tier C (remainingHealthy=1) suppresses noisy user alerts even on early attempt-2 abort,
      // while acct-alpha remains atomically quarantined in RuntimeRegistry.
      assert.equal(registry.getSnapshots('agy').find((s) => s.profile.id === 'acct-alpha')?.state, 'auth_required');
      const userAlerts = store.inbox.peek('user', 20).filter((m) => m.payload.event === 'runner.runtime.auth_required');
      assert.equal(userAlerts.length, 0, 'Tier C single-slot outage must stay silent in user inbox');
    } finally {
      store.close();
      await client.close();
      await kClient.close();
      await server.close();
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});


describe('Model-family scoped 429 rate-limit cooldown isolation on multi-model runtimes', () => {
  it('1. normalizeModelFamily & resolveRuntimeModelFamily deterministically separate claude, gemini, gpt, and unknown fallback', () => {
    // Claude variants
    assert.equal(normalizeModelFamily('claude-opus-5-5-high'), 'claude');
    assert.equal(normalizeModelFamily('agy/claude-opus-5-5-high'), 'claude');
    assert.equal(normalizeModelFamily('delegate:agy/claude-opus-5-5-high'), 'claude');
    assert.equal(normalizeModelFamily('agy-cli/claude-sonnet-4-6'), 'claude');
    assert.equal(normalizeModelFamily('anthropic/claude-3-7-sonnet'), 'claude');
    assert.equal(normalizeModelFamily('opus-4-6'), 'claude');
    assert.equal(normalizeModelFamily('haiku-4-5'), 'claude');
    assert.equal(normalizeModelFamily('CLAUDE'), 'claude');

    // Gemini variants
    assert.equal(normalizeModelFamily('gemini-4-neon'), 'gemini');
    assert.equal(normalizeModelFamily('agy/gemini-4-neon'), 'gemini');
    assert.equal(normalizeModelFamily('delegate:agy/gemini-4-neon'), 'gemini');
    assert.equal(normalizeModelFamily('google/gemini-2.5-pro'), 'gemini');
    assert.equal(normalizeModelFamily('gemma-3-27b'), 'gemini');
    assert.equal(normalizeModelFamily('gemini'), 'gemini');

    // GPT / Codex / o-series variants
    assert.equal(normalizeModelFamily('gpt-5.4'), 'gpt');
    assert.equal(normalizeModelFamily('agy/gpt-5.4-high'), 'gpt');
    assert.equal(normalizeModelFamily('codex'), 'gpt');
    assert.equal(normalizeModelFamily('codex-mini'), 'gpt');
    assert.equal(normalizeModelFamily('delegate:codex/gpt-5.4'), 'gpt');
    assert.equal(normalizeModelFamily('o3'), 'gpt');
    assert.equal(normalizeModelFamily('o3-mini'), 'gpt');
    assert.equal(normalizeModelFamily('o4-mini'), 'gpt');
    assert.equal(normalizeModelFamily('openai/o4'), 'gpt');

    // Empty, sentinels, and unknown models fall back to undefined (account-wide cooldown)
    assert.equal(normalizeModelFamily(undefined), undefined);
    assert.equal(normalizeModelFamily(null), undefined);
    assert.equal(normalizeModelFamily(''), undefined);
    assert.equal(normalizeModelFamily('   '), undefined);
    assert.equal(normalizeModelFamily('mock/leaf-agent'), undefined);
    assert.equal(normalizeModelFamily('mock/claude-fake'), undefined);
    assert.equal(normalizeModelFamily('agy'), undefined);
    assert.equal(normalizeModelFamily('agy/default'), undefined);
    assert.equal(normalizeModelFamily('delegate:agy'), undefined);
    assert.equal(normalizeModelFamily('custom-unknown-7b'), undefined);
    assert.equal(normalizeModelFamily('octopus-v2'), undefined);

    // Effective turn model-family resolution: agent1 (default agy / gemini-4-neon) vs del-sim-claude-opus-5-5-high-*
    const agent1Default = resolveRuntimeModelFamily({
      rawCli: 'agy',
      cliModel: undefined,
      resolvedModelRaw: 'mock/leaf-agent',
      actorModel: '',
    });
    const agent1Gemini = resolveRuntimeModelFamily({
      rawCli: 'agy',
      cliModel: 'gemini-4-neon',
      resolvedModelRaw: 'agy/gemini-4-neon',
      actorModel: 'agy/gemini-4-neon',
    });
    const delegateAgyDefault = resolveRuntimeModelFamily({
      rawCli: 'agy',
      cliModel: undefined,
      resolvedModelRaw: '',
      actorModel: 'delegate:agy',
    });
    const delegateAgyExplicitDefault = resolveRuntimeModelFamily({
      rawCli: 'agy',
      cliModel: 'default',
      resolvedModelRaw: 'default',
      actorModel: 'delegate:agy/default',
    });
    const delegateClaudeOpus = resolveRuntimeModelFamily({
      rawCli: 'agy',
      cliModel: 'claude-opus-5-5-high',
      resolvedModelRaw: 'claude-opus-5-5-high',
      actorModel: 'delegate:agy/claude-opus-5-5-high',
    });
    const explicitUnknownOnAgy = resolveRuntimeModelFamily({
      rawCli: 'agy',
      cliModel: 'deepseek-r1-distill',
      resolvedModelRaw: 'agy/deepseek-r1-distill',
      actorModel: 'delegate:agy/deepseek-r1-distill',
    });

    assert.equal(agent1Default, 'gemini');
    assert.equal(agent1Gemini, 'gemini');
    assert.equal(delegateAgyDefault, 'gemini');
    assert.equal(delegateAgyExplicitDefault, 'gemini');
    assert.equal(delegateClaudeOpus, 'claude');
    assert.notEqual(agent1Default, delegateClaudeOpus);
    assert.equal(explicitUnknownOnAgy, undefined, 'explicit unknown model must fall back to account-wide cooldown');
  });

  it('2. Production scenario (ScheduleWindowRotationPolicy): claude 429s across all on-duty agy accounts isolate claude without starving gemini (agent1) or disrupting standby', () => {
    const tmpDir = makeTmpDir('leaf-i3717-prod-scenario-');
    try {
      const profiles = makeFourAgyProfiles(tmpDir);
      let now = cstMs('2026-12-18T10:00:00');
      const alerts: RuntimeRegistryAlert[] = [];
      const policy = new ScheduleWindowRotationPolicy(makeStaggeredSchedule());
      const registry = new RuntimeRegistry({
        profiles,
        policy,
        dataDir: tmpDir,
        now: () => now,
        onAlert: (a) => alerts.push(a),
      });

      // (a) Short (<= 90s) claude 429 across BOTH on-duty accounts (agy-01, agy-02)
      const rl1 = registry.recordRateLimit429('agy-01', { retryAfterMs: 60_000, modelFamily: 'claude', nowMs: now });
      assert.equal(rl1.modelFamily, 'claude');
      assert.equal(rl1.hasHealthyCoDuty, true, 'agy-02 is still healthy for claude');
      assert.equal(rl1.retryAfterMs, CO_DUTY_FAILOVER_RETRY_AFTER_MS);

      const rl2 = registry.recordRateLimit429('agy-02', { retryAfterMs: 60_000, modelFamily: 'claude', nowMs: now });
      assert.equal(rl2.modelFamily, 'claude');
      assert.equal(rl2.hasHealthyCoDuty, false, 'both on-duty accounts cooled down for claude');
      assert.equal(rl2.emergencyStandbyEligible, false, '60s <= 90s wait threshold must not wake standby');
      assert.equal(rl2.retryAfterMs, 60_000);

      // Claude acquire -> all_cooldown
      const claudeBlocked = registry.acquire({
        agentType: 'agy',
        actorId: 'del-sim-claude-opus-5-5-high-1',
        actorKind: 'worker',
        modelFamily: 'claude',
        priorRuntimeId: null,
        priorSessionId: null,
        priorLastTurnAtMs: null,
        priorCompacted: false,
        nowMs: now,
      });
      assert.equal(claudeBlocked.ok, false);
      if (!claudeBlocked.ok) {
        assert.equal(claudeBlocked.reason, 'all_cooldown');
        assert.equal(claudeBlocked.retryAfterMs, 60_000);
      }

      // Gemini (agent1) acquires healthy on-duty agy-01 IMMEDIATELY with sticky_hit!
      const agent1Acq = registry.acquire({
        agentType: 'agy',
        actorId: 'agent1',
        actorKind: 'root',
        modelFamily: 'gemini',
        priorRuntimeId: 'agy-01',
        priorSessionId: 'sess-agent1',
        priorLastTurnAtMs: now - 5_000,
        priorCompacted: false,
        nowMs: now,
      });
      assert.equal(agent1Acq.ok, true);
      if (agent1Acq.ok) {
        assert.equal(agent1Acq.lease.runtime.id, 'agy-01');
        assert.equal(agent1Acq.lease.reason, 'sticky_hit');
        assert.equal(agent1Acq.lease.emergencyStandby, false);
        assert.equal(agent1Acq.lease.modelFamily, 'gemini');
        // Completing a gemini turn on agy-01 MUST NOT clear claude's active cooldown!
        const settleGemini = agent1Acq.lease.settle({ kind: 'success', nowMs: now + 500 });
        assert.equal(settleGemini.kind, 'success');
        if (settleGemini.kind === 'success') {
          assert.equal(settleGemini.clearedCooldown, false);
        }
      }

      // Claude must STILL be in cooldown on agy-01 after gemini succeeded!
      const claudeSnapAfterGemini = registry.observeSnapshots('agy', now + 1_000, 'claude');
      assert.equal(claudeSnapAfterGemini.find((s) => s.profile.id === 'agy-01')?.state, 'cooldown');
      assert.equal(claudeSnapAfterGemini.find((s) => s.profile.id === 'agy-02')?.state, 'cooldown');

      // Telemetry exposes cooldownByFamily while aggregate capabilities stay protocol-clean and healthy
      const caps = registry.getAggregateCapabilities(now + 1_000);
      assertProtocolHygiene(caps, 'i3717-caps');
      assert.equal(caps[0]?.health, 'healthy');
      const telemetry = registry.getRedactedTelemetry(now + 1_000);
      assert.ok(telemetry.runtimes.find((r) => r.id === 'agy-01')?.cooldownByFamily?.claude);

      // (b) Long (> 90s) claude 429 on both on-duty accounts -> wakes standby ONLY for claude!
      now += 2_000;
      const rlLong1 = registry.recordRateLimit429('agy-01', { retryAfterMs: 10 * 60_000, modelFamily: 'claude', nowMs: now });
      assert.equal(rlLong1.consecutive429s, 2);
      const rlLong2 = registry.recordRateLimit429('agy-02', { retryAfterMs: 10 * 60_000, modelFamily: 'claude', nowMs: now });
      assert.equal(rlLong2.emergencyStandbyEligible, true);
      assert.equal(rlLong2.retryAfterMs, CO_DUTY_FAILOVER_RETRY_AFTER_MS);

      const claudeStandbyAcq = registry.acquire({
        agentType: 'agy',
        actorId: 'del-sim-claude-opus-5-5-high-2',
        actorKind: 'worker',
        modelFamily: 'claude',
        priorRuntimeId: 'agy-01',
        priorSessionId: null,
        priorLastTurnAtMs: null,
        priorCompacted: true,
        nowMs: now,
      });
      assert.equal(claudeStandbyAcq.ok, true);
      let standbyRuntimeId = '';
      if (claudeStandbyAcq.ok) {
        standbyRuntimeId = claudeStandbyAcq.lease.runtime.id;
        assert.ok(standbyRuntimeId === 'agy-03' || standbyRuntimeId === 'agy-04', `expected resting standby, got ${standbyRuntimeId}`);
        assert.equal(claudeStandbyAcq.lease.reason, 'emergency_standby');
        assert.equal(claudeStandbyAcq.lease.emergencyStandby, true);
        claudeStandbyAcq.lease.release();
      }
      assert.equal(policy.getEmergencyStandbyState(now, 'agy', 'claude')?.runtimeId, standbyRuntimeId);
      assert.equal(policy.getEmergencyStandbyState(now, 'agy', 'gemini'), null);

      // Concurrent gemini (agent1) stays on healthy on-duty agy-01 and MUST NOT delete claude's active standby!
      const agent1DuringStandby = registry.acquire({
        agentType: 'agy',
        actorId: 'agent1',
        actorKind: 'root',
        modelFamily: 'gemini',
        priorRuntimeId: 'agy-01',
        priorSessionId: 'sess-agent1',
        priorLastTurnAtMs: now - 1_000,
        priorCompacted: false,
        nowMs: now + 1_000,
      });
      assert.equal(agent1DuringStandby.ok, true);
      if (agent1DuringStandby.ok) {
        assert.equal(agent1DuringStandby.lease.runtime.id, 'agy-01');
        assert.equal(agent1DuringStandby.lease.reason, 'sticky_hit');
        assert.equal(agent1DuringStandby.lease.emergencyStandby, false);
        agent1DuringStandby.lease.settle({ kind: 'success', nowMs: now + 1_500 });
      }
      assert.equal(
        policy.getEmergencyStandbyState(now + 2_000, 'agy', 'claude')?.runtimeId,
        standbyRuntimeId,
        'gemini turn on healthy on-duty runtime MUST NOT wipe claude emergency standby',
      );

      // Once claude's 10m cooldown expires and claude succeeds on agy-01, claude cooldown/streak clears and standby releases!
      now += 10 * 60_000 + 5_000;
      const claudeRecovered = registry.acquire({
        agentType: 'agy',
        actorId: 'del-sim-claude-opus-5-5-high-2',
        actorKind: 'worker',
        modelFamily: 'claude',
        priorRuntimeId: 'agy-01',
        priorSessionId: null,
        priorLastTurnAtMs: null,
        priorCompacted: true,
        nowMs: now,
      });
      assert.equal(claudeRecovered.ok, true);
      if (claudeRecovered.ok) {
        assert.equal(claudeRecovered.lease.runtime.id, 'agy-01');
        assert.equal(claudeRecovered.lease.emergencyStandby, false);
        const settled = claudeRecovered.lease.settle({ kind: 'success', nowMs: now + 1_000 });
        assert.equal(settled.kind, 'success');
        if (settled.kind === 'success') {
          assert.equal(settled.clearedCooldown, true);
        }
      }
      assert.equal(policy.getEmergencyStandbyState(now + 1_000, 'agy', 'claude'), null);
      const claudeSnapRecovered = registry.observeSnapshots('agy', now + 1_000, 'claude');
      assert.equal(claudeSnapRecovered.find((s) => s.profile.id === 'agy-01')?.consecutive429s, 0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('3. End-to-end turn execution: delegate claude-opus-5-5-high 429s never starve native agent1 (default agy / gemini-4-neon)', async () => {
    const tmpDir = makeTmpDir('leaf-i3717-e2e-');
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const sockPath = path.join(tmpDir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const profiles = makeFourAgyProfiles(tmpDir).slice(0, 2); // 2 on-duty accounts: agy-01 & agy-02
    const kdb = openKernelDb(dbPath);
    const server = new KernelServer(kdb, { socketPath: sockPath, tracesDir, groupCommitMs: 1, idleSweepIntervalMs: 0 });
    await server.start();
    const kClient = new KernelClient(sockPath);
    const client = new BoundaryClient(sockPath);
    const store = new ReadOnlyLocalStore({ dbPath, tracesDir });

    try {
      await kClient.connect();
      await client.connect();
      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle', model: '', workDir: tmpDir },
      });
      await kClient.request({
        op: 'issue.create',
        issue: { id: 'I3717', num: 3717, title: 'Model family cooldown isolation test', status: 'doing', projectId: 'agent1' },
      });
      await kClient.request({
        op: 'actor.upsert',
        actor: {
          id: 'del-sim-claude-opus-5-5-high-1',
          kind: 'worker',
          name: 'OpusReviewer',
          parentId: 'agent1',
          status: 'idle',
          model: 'delegate:agy/claude-opus-5-5-high',
          workDir: tmpDir,
          issueId: 'I3717',
        },
      });

      const registry = new RuntimeRegistry({
        profiles,
        policy: new DefaultFirstEnabledPolicy(),
        dataDir: tmpDir,
      });

      // Claude worker hits 429 on agy-01, then on agy-02 -> BOTH accounts enter claude-only cooldown
      await kClient.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'del-sim-claude-opus-5-5-high-1',
          senderId: 'agent1',
          kind: 'delegate', refId: 'I3717',
          payload: { goal: 'review PR' },
        },
      });
      const delSeenRuntimes: string[] = [];
      for (let attempt = 1; attempt <= 2; attempt += 1) {
        const acq = await client.acquireTurn('del-sim-claude-opus-5-5-high-1', `t-claude-${attempt}`);
        const res = await runDelegateTurn({
          actor: store.actors.get('del-sim-claude-opus-5-5-high-1')!,
          peekedInbox: store.inbox.peek('del-sim-claude-opus-5-5-high-1'),
          store,
          client,
          tracesDir,
          sessionId: `s-claude-${attempt}`,
          turnId: `t-claude-${attempt}`,
          leaseEpoch: acq.ok ? acq.leaseEpoch : undefined,
          reserveCents: 10,
          committedSeq: 0,
          sealedCalls: 0,
          readTraceBodies: {},
          turnAbort: new AbortController(),
          getInterrupted: () => ({ interrupted: false }),
          runtimeRegistry: registry,
          delegateExecutor: {
            async runDelegate(req: DelegateExecutionRequest) {
              delSeenRuntimes.push(req.runtimeId ?? '');
              return { exitCode: 1, text: '', stderr: 'HTTP 429 RESOURCE_EXHAUSTED Retry-After: 120' };
            },
          },
          env: {},
        });
        await client.releaseTurn('del-sim-claude-opus-5-5-high-1', `t-claude-${attempt}`, acq.ok ? acq.leaseEpoch : undefined);
        assert.equal(res.status, 'failed');
        assert.equal(res.reason, 'delegate_rate_limited_429:agy');
        // Clear atomic retry quarantine so the next simulated attempt can run immediately.
        await kClient.request({ op: 'actor.resume', actorId: 'del-sim-claude-opus-5-5-high-1' });
      }
      assert.deepEqual(delSeenRuntimes, ['agy-01', 'agy-02']);

      // 3rd Claude attempt is immediately rejected with all_cooldown without invoking executor
      const acq3 = await client.acquireTurn('del-sim-claude-opus-5-5-high-1', 't-claude-3');
      const res3 = await runDelegateTurn({
        actor: store.actors.get('del-sim-claude-opus-5-5-high-1')!,
        peekedInbox: store.inbox.peek('del-sim-claude-opus-5-5-high-1'),
        store,
        client,
        tracesDir,
        sessionId: 's-claude-3',
        turnId: 't-claude-3',
        leaseEpoch: acq3.ok ? acq3.leaseEpoch : undefined,
        reserveCents: 10,
        committedSeq: 0,
        sealedCalls: 0,
        readTraceBodies: {},
        turnAbort: new AbortController(),
        getInterrupted: () => ({ interrupted: false }),
        runtimeRegistry: registry,
        delegateExecutor: {
          async runDelegate() {
            throw new Error('claude executor must not run when all agy runtimes are in claude cooldown');
          },
        },
        env: {},
      });
      await client.releaseTurn('del-sim-claude-opus-5-5-high-1', 't-claude-3', acq3.ok ? acq3.leaseEpoch : undefined);
      assert.equal(res3.status, 'failed');
      assert.equal(res3.reason, 'delegate_rate_limited_429:agy');
      assert.ok(typeof res3.retryAfterMs === 'number' && res3.retryAfterMs > 60_000);

      // Immediately run agent1 (default agy -> gemini): MUST acquire agy-01 and complete with ZERO blackout!
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'agent1', senderId: 'user', kind: 'user', payload: { text: 'ping agent1' } },
      });
      const nativeCalls: AgyCliExecRequest[] = [];
      const acqA1 = await client.acquireTurn('agent1', 't-agent1-1');
      const resA1 = await runAgyCliTurn({
        actor: store.actors.get('agent1')!,
        peekedInbox: store.inbox.peek('agent1'),
        store,
        client,
        tracesDir,
        sessionId: 's-agent1-1',
        turnId: 't-agent1-1',
        leaseEpoch: acqA1.ok ? acqA1.leaseEpoch : undefined,
        reserveCents: 10,
        committedSeq: 0,
        sealedCalls: 0,
        readTraceBodies: {},
        turnAbort: new AbortController(),
        getInterrupted: () => ({ interrupted: false }),
        live: new LiveEventPublisher(client, 'agent1', 't-agent1-1'),
        runtimeMode: 'agy-cli',
        runtimeRegistry: registry,
        executor: async (req) => {
          nativeCalls.push(req);
          req.onEvent({ type: 'session', sessionId: 'sess-agent1-ok' });
          req.onEvent({ type: 'result', text: 'agent1 healthy on gemini!', sessionId: 'sess-agent1-ok' });
          return { exitCode: 0, stderr: '', durationMs: 5 };
        },
        env: {},
      });
      await client.releaseTurn('agent1', 't-agent1-1', acqA1.ok ? acqA1.leaseEpoch : undefined);
      assert.equal(resA1.status, 'completed');
      assert.equal(nativeCalls.length, 1);
      assert.equal(nativeCalls[0]!.env.HTTPS_PROXY, 'http://127.0.0.1:19601');

      // Agent1's gemini success MUST NOT clear claude's cooldown on agy-01
      const claudeSnaps = registry.observeSnapshots('agy', Date.now(), 'claude');
      assert.equal(claudeSnaps.find((s) => s.profile.id === 'agy-01')?.state, 'cooldown');
      assert.equal(claudeSnaps.find((s) => s.profile.id === 'agy-02')?.state, 'cooldown');
    } finally {
      await client.close();
      await kClient.close();
      await server.close();
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('4. Cross-process runtime-state.json persistence & merge for cooldownByFamily + backward-compatible legacy JSON load', async () => {
    const tmpDir = makeTmpDir('leaf-i3717-store-');
    try {
      const profiles = makeFourAgyProfiles(tmpDir).slice(0, 2);
      const statePath = path.join(tmpDir, 'runtime-state.json');
      let now = cstMs('2026-12-18T11:00:00');

      // (a) Legacy JSON without cooldownByFamily loads cleanly with zero alerts
      fs.writeFileSync(
        statePath,
        JSON.stringify(
          {
            version: 1,
            updatedAt: now - 5_000,
            runtimes: {
              'agy-01': { cooldownUntil: now + 90_000, consecutive429s: 2, lastUsedAt: now - 10_000, last429At: now - 5_000 },
              'agy-02': { cooldownUntil: null, consecutive429s: 0, lastUsedAt: now - 10_000, last429At: null },
            },
          },
          null,
          2,
        ),
      );
      const legacyAlerts: RuntimeRegistryAlert[] = [];
      const legacyReg = new RuntimeRegistry({
        profiles,
        dataDir: tmpDir,
        now: () => now,
        onAlert: (a) => legacyAlerts.push(a),
      });
      assert.equal(legacyAlerts.length, 0);
      assert.equal(legacyReg.observeSnapshots('agy', now, 'claude').find((s) => s.profile.id === 'agy-01')?.state, 'cooldown');
      assert.equal(legacyReg.observeSnapshots('agy', now, 'gemini').find((s) => s.profile.id === 'agy-01')?.state, 'cooldown');
      assert.equal(legacyReg.observeSnapshots('agy', now, 'gemini').find((s) => s.profile.id === 'agy-02')?.state, 'active');

      // (b) Fresh state with cross-process merge of distinct families (claude in proc A, gemini in proc B)
      fs.rmSync(statePath, { force: true });
      const procA = new RuntimeRegistry({ profiles, dataDir: tmpDir, now: () => now });
      const procB = new RuntimeRegistry({ profiles, dataDir: tmpDir, now: () => now });

      procA.recordRateLimit429('agy-01', { retryAfterMs: 180_000, modelFamily: 'claude', nowMs: now });
      await procA.flushPersistedState();

      // Proc B (which started before proc A wrote claude cooldown) writes gemini cooldown on the same runtime
      procB.recordRateLimit429('agy-01', { retryAfterMs: 120_000, modelFamily: 'gemini', nowMs: now + 1_000 });
      await procB.flushPersistedState();

      // Reload into proc C -> MUST contain BOTH claude and gemini cooldowns (neither overwritten!)
      const procC = new RuntimeRegistry({ profiles, dataDir: tmpDir, now: () => now + 2_000 });
      const snapClaude = procC.observeSnapshots('agy', now + 2_000, 'claude').find((s) => s.profile.id === 'agy-01')!;
      const snapGemini = procC.observeSnapshots('agy', now + 2_000, 'gemini').find((s) => s.profile.id === 'agy-01')!;
      const snapGpt = procC.observeSnapshots('agy', now + 2_000, 'gpt').find((s) => s.profile.id === 'agy-01')!;
      assert.equal(snapClaude.state, 'cooldown');
      assert.equal(snapClaude.cooldownUntil, now + 180_000);
      assert.equal(snapGemini.state, 'cooldown');
      assert.equal(snapGemini.cooldownUntil, now + 1_000 + 120_000);
      assert.equal(snapGpt.state, 'active');

      // (c) Clamping huge persisted cooldownUntil to now + MAX_RUNTIME_VENDOR_RETRY_AFTER_MS
      const rawJson = JSON.parse(fs.readFileSync(statePath, 'utf8')) as {
        version: number;
        updatedAt: number;
        runtimes: Record<string, { cooldownByFamily?: Record<string, { cooldownUntil: number; consecutive429s: number; last429AtMs?: number }> }>;
      };
      rawJson.runtimes['agy-01']!.cooldownByFamily!.claude!.cooldownUntil = now + 999 * 60 * 60_000;
      fs.writeFileSync(statePath, JSON.stringify(rawJson, null, 2));
      const procClamped = new RuntimeRegistry({ profiles, dataDir: tmpDir, now: () => now + 2_000 });
      const clampedUntil = procClamped.observeSnapshots('agy', now + 2_000, 'claude').find((s) => s.profile.id === 'agy-01')!.cooldownUntil!;
      assert.ok(clampedUntil <= now + 2_000 + MAX_RUNTIME_VENDOR_RETRY_AFTER_MS);

      // (d) Cross-process clear of claude MUST NOT erase gemini on disk
      const clearAt = now + 300_000;
      procA.recordSuccess('agy-01', clearAt, clearAt, undefined, 'claude');
      await procA.flushPersistedState();
      const afterClearDisk = JSON.parse(fs.readFileSync(statePath, 'utf8')) as {
        runtimes: Record<string, { cooldownByFamily?: Record<string, { cooldownUntil: number; consecutive429s: number; last429AtMs?: number }> }>;
      };
      assert.equal(afterClearDisk.runtimes['agy-01']?.cooldownByFamily?.claude, undefined, 'cleared claude family must be removed');
      assert.ok(afterClearDisk.runtimes['agy-01']?.cooldownByFamily?.gemini, 'untouched gemini family must be preserved');

      // (e) Cross-process newer 429 race: older local clear of claude MUST NOT wipe a newer disk claude 429
      const procD = new RuntimeRegistry({ profiles, dataDir: tmpDir, now: () => now + 400_000 });
      procD.recordRateLimit429('agy-01', { retryAfterMs: 120_000, modelFamily: 'claude', nowMs: now + 400_000 });
      await procD.flushPersistedState();
      // Proc E had claude cooldown from t=now+350_000 and clears it at t=now+390_000 (< disk's 400_000)
      const procE = new RuntimeRegistry({ profiles, dataDir: tmpDir, now: () => now + 350_000 });
      procE.recordRateLimit429('agy-01', { retryAfterMs: 60_000, modelFamily: 'claude', nowMs: now + 350_000 });
      procE.recordSuccess('agy-01', now + 390_000, now + 390_000, undefined, 'claude');
      await procE.flushPersistedState();
      const afterRaceDisk = JSON.parse(fs.readFileSync(statePath, 'utf8')) as {
        runtimes: Record<string, { cooldownByFamily?: Record<string, { cooldownUntil: number; consecutive429s: number; last429AtMs?: number }> }>;
      };
      assert.equal(
        afterRaceDisk.runtimes['agy-01']?.cooldownByFamily?.claude?.last429AtMs,
        now + 400_000,
        'newer disk 429 for claude MUST survive older local clear',
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('5. Preserves account-wide auth_required, halted_fatal, global 429, shared capacity, and per-family stale-success race protection', () => {
    const tmpDir = makeTmpDir('leaf-i3717-account-wide-');
    try {
      const profiles = makeFourAgyProfiles(tmpDir, 2).slice(0, 2);
      const now = cstMs('2026-12-18T12:00:00');
      const registry = new RuntimeRegistry({
        profiles,
        policy: new StickyWeightedRendezvousPolicy(),
        dataDir: tmpDir,
        now: () => now,
      });

      // (a) Global (unscoped) 429 blocks ALL families on agy-01
      registry.recordRateLimit429('agy-01', { retryAfterMs: 120_000, nowMs: now });
      assert.equal(registry.observeSnapshots('agy', now, 'claude').find((s) => s.profile.id === 'agy-01')?.state, 'cooldown');
      assert.equal(registry.observeSnapshots('agy', now, 'gemini').find((s) => s.profile.id === 'agy-01')?.state, 'cooldown');
      assert.equal(registry.observeSnapshots('agy', now, 'gpt').find((s) => s.profile.id === 'agy-01')?.state, 'cooldown');
      registry.recordSuccess('agy-01', now + 1_000, now + 1_000);

      // (b) auth_required blocks ALL families on agy-01
      registry.recordAuthExpired('agy-01', { reason: 'token expired', nowMs: now + 2_000 });
      assert.equal(registry.observeSnapshots('agy', now + 2_000, 'claude').find((s) => s.profile.id === 'agy-01')?.state, 'auth_required');
      assert.equal(registry.observeSnapshots('agy', now + 2_000, 'gemini').find((s) => s.profile.id === 'agy-01')?.state, 'auth_required');
      registry.clearAuthQuarantine('agy-01', now + 3_000);

      // (c) Shared capacity (maxConcurrency = 2) is enforced across families on agy-01
      const g1 = registry.acquire({
        agentType: 'agy', actorId: 'a-g1', modelFamily: 'gemini',
        priorRuntimeId: 'agy-01', priorSessionId: null, priorLastTurnAtMs: null, priorCompacted: false, nowMs: now + 4_000,
      });
      const g2 = registry.acquire({
        agentType: 'agy', actorId: 'a-g2', modelFamily: 'gemini',
        priorRuntimeId: 'agy-01', priorSessionId: null, priorLastTurnAtMs: null, priorCompacted: false, nowMs: now + 4_000,
      });
      assert.equal(g1.ok && g2.ok, true);
      const claudeOnFull = registry.acquire({
        agentType: 'agy', actorId: 'a-c1', modelFamily: 'claude',
        priorRuntimeId: 'agy-01', priorSessionId: null, priorLastTurnAtMs: null, priorCompacted: false, nowMs: now + 4_000,
      });
      assert.equal(claudeOnFull.ok, true);
      if (claudeOnFull.ok) {
        assert.equal(claudeOnFull.lease.runtime.id, 'agy-02', 'claude must respect gemini inFlight capacity on agy-01 and fail over to agy-02');
        claudeOnFull.lease.release();
      }
      if (g1.ok) g1.lease.release();
      if (g2.ok) g2.lease.release();

      // (d) Per-family stale-success race protection + cross-family clear isolation
      const leaseBefore429 = registry.acquire({
        agentType: 'agy', actorId: 'c-stale', modelFamily: 'claude',
        priorRuntimeId: 'agy-01', priorSessionId: null, priorLastTurnAtMs: null, priorCompacted: false, nowMs: now + 5_000,
      });
      assert.equal(leaseBefore429.ok, true);
      // Concurrent claude 429 and gemini 429 on agy-01 at the exact same millisecond
      registry.recordRateLimit429('agy-01', { retryAfterMs: 120_000, modelFamily: 'claude', nowMs: now + 5_000 });
      registry.recordRateLimit429('agy-01', { retryAfterMs: 120_000, modelFamily: 'gemini', nowMs: now + 5_000 });
      if (leaseBefore429.ok) {
        const staleRes = leaseBefore429.lease.settle({ kind: 'success', nowMs: now + 5_000 });
        assert.equal(staleRes.kind, 'success');
        if (staleRes.kind === 'success') {
          assert.equal(staleRes.clearedCooldown, false, 'stale pre-429 claude lease MUST NOT clear newer same-ms claude 429');
        }
      }
      assert.equal(registry.observeSnapshots('agy', now + 5_000, 'claude').find((s) => s.profile.id === 'agy-01')?.state, 'cooldown');
      assert.equal(registry.observeSnapshots('agy', now + 5_000, 'gemini').find((s) => s.profile.id === 'agy-01')?.state, 'cooldown');

      // Explicit claude success after expiry clears ONLY claude, leaving gemini cooldown intact!
      registry.recordSuccess('agy-01', now + 6_000, now + 6_000, undefined, 'claude');
      assert.equal(registry.observeSnapshots('agy', now + 6_000, 'claude').find((s) => s.profile.id === 'agy-01')?.state, 'active');
      assert.equal(registry.observeSnapshots('agy', now + 6_000, 'gemini').find((s) => s.profile.id === 'agy-01')?.state, 'cooldown');

      // (e) halted_fatal (403) blocks ALL families permanently
      registry.recordAccountFatal403('agy-01', { reason: 'account banned', nowMs: now + 7_000 });
      assert.equal(registry.observeSnapshots('agy', now + 7_000, 'claude').find((s) => s.profile.id === 'agy-01')?.state, 'halted_fatal');
      assert.equal(registry.observeSnapshots('agy', now + 7_000, 'gemini').find((s) => s.profile.id === 'agy-01')?.state, 'halted_fatal');
      assert.equal(registry.observeSnapshots('agy', now + 7_000, 'gpt').find((s) => s.profile.id === 'agy-01')?.state, 'halted_fatal');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('6. Driver-authoritative model family resolution never leaks pre-policy aliases and treats explicit unknown models (custom/leaf-vnext) as global fallback', async () => {
    // Unit-level verification of both hasEffectiveModel mode and fallback mode
    assert.equal(
      resolveRuntimeModelFamily({ rawCli: 'agy', effectiveModel: undefined, hasEffectiveModel: true }),
      'gemini',
    );
    assert.equal(
      resolveRuntimeModelFamily({ rawCli: 'agy', effectiveModel: 'custom', hasEffectiveModel: true }),
      undefined,
    );
    assert.equal(
      resolveRuntimeModelFamily({ rawCli: 'agy', effectiveModel: 'leaf-vnext', hasEffectiveModel: true }),
      undefined,
    );
    assert.equal(
      resolveRuntimeModelFamily({
        rawCli: 'agy',
        resolvedModelRaw: 'agy/default',
        actorModel: 'legacy-claude',
      }),
      'gemini',
      'policy remap to agy/default must NOT fall through to pre-policy legacy-claude alias',
    );
    assert.equal(
      resolveRuntimeModelFamily({
        rawCli: 'agy',
        resolvedModelRaw: 'oar-agy',
        actorModel: 'oar-agy',
      }),
      'gemini',
      'bare oar-agy defaults to gemini',
    );
    assert.equal(
      resolveRuntimeModelFamily({
        rawCli: 'agy',
        resolvedModelRaw: 'agy/custom',
        actorModel: 'agy/custom',
      }),
      undefined,
      'explicit agy/custom must fall back to global cooldown',
    );
    assert.equal(
      resolveRuntimeModelFamily({
        rawCli: 'agy',
        resolvedModelRaw: 'agy/leaf-vnext',
        actorModel: 'agy/leaf-vnext',
      }),
      undefined,
      'explicit agy/leaf-vnext must fall back to global cooldown',
    );

    // End-to-end real harness driver + PolicyStore + runTurnLoop verification
    const tmpDir = makeTmpDir('leaf-i3717-p1-01-');
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const socketPath = path.join(tmpDir, 'kernel.sock');
    const settingsPath = path.join(tmpDir, 'settings.json');
    const policyFilePath = path.join(tmpDir, 'policy.json');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.writeFileSync(settingsPath, JSON.stringify({ rootRuntime: 'agy-cli' }));
    new PolicyStore({ policyFilePath, env: {} }).update(
      { modelMap: { quick: 'agy', 'legacy-claude': 'agy/default' } },
      { actorId: 'agent1' },
    );

    const kdb = openKernelDb(dbPath);
    const server = new KernelServer(kdb, { socketPath, tracesDir, groupCommitMs: 1, idleSweepIntervalMs: 0 });
    await server.start();
    const client = new BoundaryClient(socketPath);
    const store = new ReadOnlyLocalStore({ dbPath, tracesDir });

    try {
      await client.connect();
      const profiles = makeFourAgyProfiles(tmpDir, 1).slice(0, 2);

      // (a) With both slots Claude-cooled, agent1 using policy alias `legacy-claude -> agy/default` MUST still succeed
      const cooledReg = new RuntimeRegistry({ profiles, policy: new DefaultFirstEnabledPolicy(), env: {} });
      cooledReg.recordRateLimit429('agy-01', { modelFamily: 'claude', retryAfterMs: 120_000, nowMs: Date.now() });
      cooledReg.recordRateLimit429('agy-02', { modelFamily: 'claude', retryAfterMs: 120_000, nowMs: Date.now() });
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'root', status: 'idle', model: 'legacy-claude', workDir: tmpDir },
      });
      await client.request({
        op: 'issue.create',
        issue: { id: 'I3717', num: 3717, title: 'probe', status: 'doing', projectId: 'agent1' },
      });
      await client.request({
        op: 'inbox.post',
        message: { targetActorId: 'agent1', senderId: 'user', kind: 'user', payload: { text: 'hello' } },
      });
      const legacyExecArgs: string[][] = [];
      const mappedRes = await runTurnLoop({
        actorId: 'agent1',
        sessionId: 's-mapped-1',
        dbPath,
        socketPath,
        tracesDir,
        policyFilePath,
        settingsPath,
        existingClient: client,
        existingStore: store,
        runtimeRegistry: cooledReg,
        env: {},
        agyCliExecutor: async (req) => {
          legacyExecArgs.push([...req.args]);
          req.onEvent({ type: 'result', text: 'ok' });
          return { exitCode: 0, stderr: '', durationMs: 1 };
        },
      });
      assert.equal(mappedRes.status, 'completed', 'legacy-claude remapped to agy/default must run through Claude exhaustion');
      assert.equal(legacyExecArgs.length, 1);
      assert.equal(legacyExecArgs[0]!.includes('--model'), false);

      // (b) All 9 driver invocation vs cooldown-bucket cases match 1:1
      const rateErr = 'HTTP 429 RESOURCE_EXHAUSTED Retry-After: 120';
      const harnessRegistry = createRunnerHarnessRegistry({});
      const opened: Array<[string, string | null]> = [];
      for (const key of ['agy', 'oar-agy']) {
        const driver = harnessRegistry.require({ driverId: key, env: {} });
        driver.open = async (opts) => {
          opened.push([driver.id, opts.model ?? null]);
          throw Object.assign(new Error(rateErr), { stderrTail: rateErr });
        };
      }
      const cases = [
        'agy',
        'agy/default',
        'oar-agy/default',
        'oar-agy',
        'quick',
        'legacy-claude',
        'agy/custom',
        'agy/leaf-vnext',
        'agy/unrecognized',
      ];
      const singleProfile = profiles.slice(0, 1);
      for (let i = 0; i < cases.length; i += 1) {
        const model = cases[i]!;
        const actorId = `alias-p1-01-${i}`;
        await client.request({
          op: 'actor.upsert',
          actor: { id: actorId, kind: 'worker', name: actorId, parentId: 'agent1', status: 'idle', model, workDir: tmpDir, issueId: 'I3717' },
        });
        await client.request({
          op: 'inbox.post',
          message: { targetActorId: actorId, senderId: 'agent1', kind: 'delegate', refId: 'I3717', payload: { goal: 'probe' } },
        });
        const rr = new RuntimeRegistry({ profiles: singleProfile, env: {} });
        const before = opened.length;
        const sum = await runTurnLoop({
          actorId,
          sessionId: `s-alias-${i}`,
          dbPath,
          socketPath,
          tracesDir,
          policyFilePath,
          settingsPath,
          existingClient: client,
          existingStore: store,
          runtimeRegistry: rr,
          harnessRegistry,
          env: {},
        });
        assert.equal(sum.reason, 'agy_cli_rate_limited_429');
        assert.equal(opened.length, before + 1);
        const sentModel = opened.at(-1)![1];
        const t = Date.now();
        const got = ['claude', 'gemini', 'gpt', undefined].map((f) => rr.observeSnapshots('agy', t, f)[0]!.state);
        const expected = sentModel
          ? ['cooldown', 'cooldown', 'cooldown', 'cooldown']
          : ['active', 'cooldown', 'active', 'active'];
        assert.deepEqual(got, expected, `driver model (${String(sentModel)}) vs cooldown mismatch for "${model}"`);
      }
    } finally {
      store.close();
      await client.close().catch(() => {});
      await server.close();
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('7. Live peer reconciliation, clock-skew-immune compare-and-clear, dirty-op log, and non-wiping unscoped success', async () => {
    const tmpDir = makeTmpDir('leaf-i3717-p1-02-03-');
    try {
      const profiles = makeFourAgyProfiles(tmpDir, 1).slice(0, 2);
      const singleProfile = profiles.slice(0, 1);
      const T = cstMs('2026-12-18T10:00:00');
      const statePath = path.join(tmpDir, 'runtime-state.json');

      // (a) Live peer reconciliation (A writes Claude 429; B settles Gemini and immediately sees A's Claude cooldown;
      //     C never flushes and ALSO immediately sees A's Claude cooldown on getSnapshots/acquire while observeSnapshots stays pure)
      const seed = new RuntimeRegistry({ profiles: singleProfile, dataDir: tmpDir, now: () => T - 60_000 });
      seed.recordRateLimit429('agy-01', { modelFamily: 'gemini', retryAfterMs: 30_000, nowMs: T - 60_000 });
      await seed.flushPersistedState();

      let nowA = T;
      let nowB = T;
      let nowC = T;
      const peerA = new RuntimeRegistry({ profiles, dataDir: tmpDir, now: () => nowA });
      const peerB = new RuntimeRegistry({ profiles: singleProfile, dataDir: tmpDir, now: () => nowB });
      const peerC = new RuntimeRegistry({ profiles: singleProfile, dataDir: tmpDir, now: () => nowC });

      const bGemini = peerB.acquire({
        agentType: 'agy', actorId: 'root', modelFamily: 'gemini',
        priorRuntimeId: null, priorSessionId: null, priorLastTurnAtMs: null, priorCompacted: false, nowMs: T,
      });
      assert.equal(bGemini.ok, true);

      nowA = T + 1;
      peerA.recordRateLimit429('agy-01', { modelFamily: 'claude', retryAfterMs: 30_000, nowMs: T + 1 });
      await peerA.flushPersistedState();

      // Pure observeSnapshots on C does NOT touch disk yet (still sees pre-sync active)
      assert.equal(peerC.observeSnapshots('agy', T + 2, 'claude')[0]!.state, 'active');

      // B settles Gemini success -> disk preserves A's Claude AND B immediately imports committed disk state
      nowB = T + 2;
      if (bGemini.ok) {
        const res = bGemini.lease.settle({ kind: 'success', nowMs: T + 2 });
        assert.equal(res.kind, 'success');
        if (res.kind === 'success') assert.equal(res.clearedCooldown, true);
      }
      await peerB.flushPersistedState();
      nowB = T + 3;
      assert.equal(peerB.getSnapshots('agy', T + 3, 'claude')[0]!.state, 'cooldown');
      const bClaude = peerB.acquire({
        agentType: 'agy', actorId: 'root', modelFamily: 'claude',
        priorRuntimeId: null, priorSessionId: null, priorLastTurnAtMs: null, priorCompacted: false, nowMs: T + 3,
      });
      assert.equal(bClaude.ok, false);
      if (!bClaude.ok) assert.equal(bClaude.reason, 'all_cooldown');

      // C (which never flushed) ALSO rejects Claude on acquire while still granting Gemini
      nowC = T + 3;
      const cClaude = peerC.acquire({
        agentType: 'agy', actorId: 'root', modelFamily: 'claude',
        priorRuntimeId: null, priorSessionId: null, priorLastTurnAtMs: null, priorCompacted: false, nowMs: T + 3,
      });
      assert.equal(cClaude.ok, false);
      const cGemini = peerC.acquire({
        agentType: 'agy', actorId: 'root', modelFamily: 'gemini',
        priorRuntimeId: null, priorSessionId: null, priorLastTurnAtMs: null, priorCompacted: false, nowMs: T + 3,
      });
      assert.equal(cGemini.ok, true);
      if (cGemini.ok) cGemini.lease.release();

      // (b) Third process clears expired Claude; peerA's unrelated GPT write on agy-02 MUST NOT resurrect agy-01 Claude!
      const peerD = new RuntimeRegistry({ profiles: singleProfile, dataDir: tmpDir, now: () => T + 31_000 });
      const dClaude = peerD.acquire({
        agentType: 'agy', actorId: 'root', modelFamily: 'claude',
        priorRuntimeId: null, priorSessionId: null, priorLastTurnAtMs: null, priorCompacted: false, nowMs: T + 31_000,
      });
      assert.equal(dClaude.ok, true);
      if (dClaude.ok) dClaude.lease.settle({ kind: 'success', nowMs: T + 31_001 });
      await peerD.flushPersistedState();
      const diskAfterD = JSON.parse(fs.readFileSync(statePath, 'utf8')) as {
        runtimes: Record<string, { cooldownByFamily?: Record<string, unknown> }>;
      };
      assert.equal(diskAfterD.runtimes['agy-01']?.cooldownByFamily?.claude, undefined);

      nowA = T + 32_000;
      peerA.recordRateLimit429('agy-02', { modelFamily: 'gpt', retryAfterMs: 30_000, nowMs: T + 32_000 });
      await peerA.flushPersistedState();
      const diskAfterUnrelated = JSON.parse(fs.readFileSync(statePath, 'utf8')) as {
        runtimes: Record<string, { cooldownByFamily?: Record<string, unknown> }>;
      };
      assert.equal(
        diskAfterUnrelated.runtimes['agy-01']?.cooldownByFamily?.claude,
        undefined,
        'unrelated write on agy-02 must NOT resurrect cleared claude streak on agy-01',
      );
      const afterRestart = new RuntimeRegistry({ profiles: singleProfile, dataDir: tmpDir, now: () => T + 33_000 });
      const nextClaude429 = afterRestart.recordRateLimit429('agy-01', { modelFamily: 'claude', nowMs: T + 33_000 });
      assert.equal(nextClaude429.cooldownMs, 120_000, 'next no-header claude 429 must start at ladder step 1 (120s)');

      // (c) Stale success vs newer cross-process 429 across skew +1, 0, and -1
      for (const skew of [1, 0, -1]) {
        const skewDir = makeTmpDir(`leaf-i3717-skew-${skew}-`);
        try {
          const skewProfiles = makeFourAgyProfiles(skewDir, 1).slice(0, 1);
          const writer = new RuntimeRegistry({ profiles: skewProfiles, dataDir: skewDir, now: () => T - 60_000 });
          writer.recordRateLimit429('agy-01', { modelFamily: 'claude', retryAfterMs: 30_000, nowMs: T - 60_000 });
          await writer.flushPersistedState();

          const local = new RuntimeRegistry({ profiles: skewProfiles, dataDir: skewDir, now: () => T });
          const priorAcq = local.acquire({
            agentType: 'agy', actorId: 'root', modelFamily: 'claude',
            priorRuntimeId: null, priorSessionId: null, priorLastTurnAtMs: null, priorCompacted: false, nowMs: T,
          });
          assert.equal(priorAcq.ok, true);

          // Peer commits a brand-new 429 at T + skew (even T+0 or T-1!)
          writer.recordRateLimit429('agy-01', { modelFamily: 'claude', retryAfterMs: 30_000, nowMs: T + skew });
          await writer.flushPersistedState();

          if (priorAcq.ok) priorAcq.lease.settle({ kind: 'success', nowMs: T + 2 });
          await local.flushPersistedState();

          const freshCheck = new RuntimeRegistry({ profiles: skewProfiles, dataDir: skewDir, now: () => T + 3 });
          const blocked = freshCheck.acquire({
            agentType: 'agy', actorId: 'root', modelFamily: 'claude',
            priorRuntimeId: null, priorSessionId: null, priorLastTurnAtMs: null, priorCompacted: false, nowMs: T + 3,
          });
          assert.equal(blocked.ok, false, `newer 429 must survive stale success at skew=${skew}`);
          if (!blocked.ok) assert.equal(blocked.reason, 'all_cooldown');
        } finally {
          fs.rmSync(skewDir, { recursive: true, force: true });
        }
      }

      // (d) Clear then re-hit queued while external file lock is held resets streak to 1 in memory AND disk
      const queueDir = makeTmpDir('leaf-i3717-queued-clear-rehit-');
      try {
        const qProfiles = makeFourAgyProfiles(queueDir, 1).slice(0, 1);
        const queued = new RuntimeRegistry({ profiles: qProfiles, dataDir: queueDir, now: () => T });
        queued.recordRateLimit429('agy-01', { modelFamily: 'claude', retryAfterMs: 30_000, nowMs: T - 70_000 });
        queued.recordRateLimit429('agy-01', { modelFamily: 'claude', retryAfterMs: 30_000, nowMs: T - 60_000 });
        await queued.flushPersistedState();
        await withFileLock(path.join(queueDir, 'locks', 'runtime-state.lock'), async () => {
          const acq = queued.acquire({
            agentType: 'agy', actorId: 'root', modelFamily: 'claude',
            priorRuntimeId: null, priorSessionId: null, priorLastTurnAtMs: null, priorCompacted: false, nowMs: T,
          });
          assert.equal(acq.ok, true);
          if (acq.ok) acq.lease.settle({ kind: 'success', nowMs: T + 1 });
          queued.recordRateLimit429('agy-01', { modelFamily: 'claude', retryAfterMs: 30_000, nowMs: T + 2 });
        });
        await queued.flushPersistedState();
        assert.equal(queued.observeSnapshots('agy', T + 3, 'claude')[0]!.consecutive429s, 1);
        const qDisk = JSON.parse(fs.readFileSync(path.join(queueDir, 'runtime-state.json'), 'utf8')) as {
          runtimes: Record<string, { cooldownByFamily?: Record<string, { consecutive429s: number }> }>;
        };
        assert.equal(qDisk.runtimes['agy-01']?.cooldownByFamily?.claude?.consecutive429s, 1);
      } finally {
        fs.rmSync(queueDir, { recursive: true, force: true });
      }

      // (e) Unscoped direct recordSuccess MUST NOT wipe active per-family cooldowns (matching unscoped lease semantics)
      const rUnscoped = new RuntimeRegistry({ profiles: singleProfile, env: {} });
      rUnscoped.recordRateLimit429('agy-01', { modelFamily: 'claude', retryAfterMs: 120_000, nowMs: T });
      rUnscoped.recordRateLimit429('agy-01', { modelFamily: 'gemini', retryAfterMs: 120_000, nowMs: T });
      const uLease = rUnscoped.acquire({
        agentType: 'agy', actorId: 'root', modelFamily: undefined,
        priorRuntimeId: null, priorSessionId: null, priorLastTurnAtMs: null, priorCompacted: false, nowMs: T + 1,
      });
      assert.equal(uLease.ok, true);
      if (uLease.ok) uLease.lease.settle({ kind: 'success', nowMs: T + 2 });
      rUnscoped.recordSuccess('agy-01', T + 3, T + 1);
      assert.equal(rUnscoped.observeSnapshots('agy', T + 3, 'claude')[0]!.state, 'cooldown');
      assert.equal(rUnscoped.observeSnapshots('agy', T + 3, 'gemini')[0]!.state, 'cooldown');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('8. Auth failure on slot A with family-cooled or busy slot B preserves per-slot auth alert without misclassifying as all-auth-exhausted', async () => {
    const tmpDir = makeTmpDir('leaf-i3717-p1-04-');
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const socketPath = path.join(tmpDir, 'kernel.sock');
    const settingsPath = path.join(tmpDir, 'settings.json');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.writeFileSync(settingsPath, JSON.stringify({ rootRuntime: 'agy-cli' }));

    const kdb = openKernelDb(dbPath);
    const server = new KernelServer(kdb, { socketPath, tracesDir, groupCommitMs: 1, idleSweepIntervalMs: 0 });
    await server.start();
    const client = new BoundaryClient(socketPath);
    const store = new ReadOnlyLocalStore({ dbPath, tracesDir });

    try {
      await client.connect();
      const profiles = makeFourAgyProfiles(tmpDir, 1).slice(0, 2);
      const T = cstMs('2026-12-18T10:00:00');
      const authStderr = "Error: authentication required. Run 'agy' to log in, then retry.";

      // (a) Registry-level auth probe uses leased modelFamily
      const mix = new RuntimeRegistry({ profiles, policy: new DefaultFirstEnabledPolicy(), env: {} });
      mix.recordRateLimit429('agy-02', { modelFamily: 'gemini', retryAfterMs: 60_000, nowMs: T });
      const acqA = mix.acquire({
        agentType: 'agy', actorId: 'root', modelFamily: 'gemini',
        priorRuntimeId: null, priorSessionId: null, priorLastTurnAtMs: null, priorCompacted: false, nowMs: T,
      });
      assert.equal(acqA.ok, true);
      if (acqA.ok) {
        const hint = acqA.lease.settle({ kind: 'auth_required', reason: 'login expired', nowMs: T });
        assert.equal(hint.kind, 'auth_required');
        const next = mix.acquire({
          agentType: 'agy', actorId: 'root', modelFamily: 'gemini',
          priorRuntimeId: null, priorSessionId: null, priorLastTurnAtMs: null, priorCompacted: false, nowMs: T,
        });
        assert.equal(next.ok, false);
        if (hint.kind === 'auth_required' && !next.ok) {
          assert.equal(hint.hasHealthyCoDuty, false);
          assert.equal(next.reason, 'all_cooldown');
          assert.equal(hint.retryAfterMs, next.retryAfterMs);
        }
      }

      await client.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'root', status: 'idle', model: 'agy/gemini-4-neon', workDir: tmpDir },
      });
      await client.request({
        op: 'issue.create',
        issue: { id: 'I3717', num: 3717, title: 'probe', status: 'doing', projectId: 'agent1' },
      });

      // (b) Auth on agy-01 + Claude-only cooldown on agy-02 -> Gemini turn fails over in-turn and succeeds on attempt 2
      const regClaude = new RuntimeRegistry({ profiles, policy: new DefaultFirstEnabledPolicy(), env: {} });
      regClaude.recordRateLimit429('agy-02', { modelFamily: 'claude', retryAfterMs: 60_000, nowMs: Date.now() });
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'w-auth-claude', kind: 'worker', name: 'w-auth-claude', parentId: 'agent1', status: 'idle', model: 'agy/gemini-4-neon', workDir: tmpDir, issueId: 'I3717' },
      });
      await client.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-auth-claude', senderId: 'agent1', kind: 'delegate', refId: 'I3717', payload: { goal: 'probe' } },
      });
      let claudeAttempts = 0;
      const sumClaude = await runTurnLoop({
        actorId: 'w-auth-claude',
        sessionId: 's-auth-c',
        dbPath,
        socketPath,
        tracesDir,
        settingsPath,
        existingClient: client,
        existingStore: store,
        runtimeRegistry: regClaude,
        env: {},
        agyCliExecutor: async (req) => {
          claudeAttempts += 1;
          if (claudeAttempts === 1) return { exitCode: 1, stderr: authStderr, durationMs: 1 };
          req.onEvent({ type: 'result', text: 'ok on b' });
          return { exitCode: 0, stderr: '', durationMs: 1 };
        },
      });
      assert.equal(claudeAttempts, 2);
      assert.equal(sumClaude.status, 'completed');

      // (c) Auth on agy-01 + Gemini cooldown on agy-02 -> returns retryable agy_cli_rate_limited_429 (~60s),
      //     does NOT record an extra 429 on agy-02, preserves inbox, and delivers agy-01's auth alert!
      const regGemini = new RuntimeRegistry({ profiles, policy: new DefaultFirstEnabledPolicy(), env: {} });
      const bBefore = regGemini.recordRateLimit429('agy-02', { modelFamily: 'gemini', retryAfterMs: 60_000, nowMs: Date.now() });
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'w-auth-gemini', kind: 'worker', name: 'w-auth-gemini', parentId: 'agent1', status: 'idle', model: 'agy/gemini-4-neon', workDir: tmpDir, issueId: 'I3717' },
      });
      await client.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-auth-gemini', senderId: 'agent1', kind: 'delegate', refId: 'I3717', payload: { goal: 'probe' } },
      });
      let geminiAttempts = 0;
      const sumGemini = await runTurnLoop({
        actorId: 'w-auth-gemini',
        sessionId: 's-auth-g',
        dbPath,
        socketPath,
        tracesDir,
        settingsPath,
        existingClient: client,
        existingStore: store,
        runtimeRegistry: regGemini,
        env: {},
        agyCliExecutor: async () => {
          geminiAttempts += 1;
          return { exitCode: 1, stderr: authStderr, durationMs: 1 };
        },
      });
      assert.equal(geminiAttempts, 1);
      assert.equal(sumGemini.status, 'failed');
      assert.equal(sumGemini.reason, 'agy_cli_rate_limited_429');
      assert.ok((sumGemini.retryAfterMs ?? 0) > 30_000 && (sumGemini.retryAfterMs ?? 0) <= 60_000);
      assert.equal(sumGemini.drainedInboxSeqs.length, 0, 'inbox must be retained for retry after cooldown');
      assert.equal(regGemini.observeSnapshots('agy', Date.now(), 'gemini').find((s) => s.profile.id === 'agy-01')?.state, 'auth_required');
      assert.equal(
        regGemini.observeSnapshots('agy', Date.now(), 'gemini').find((s) => s.profile.id === 'agy-02')?.consecutive429s,
        bBefore.consecutive429s,
        'must NOT record a spurious second 429 on agy-02',
      );
      const authAlerts = store.inbox.peek('user', 50).filter((m) => m.payload.event === 'runner.runtime.auth_required' && m.payload.runtimeId === 'agy-01');
      assert.ok(authAlerts.length >= 1, 'slot agy-01 auth_required alert must still be delivered to user');

      // (d) Auth on agy-01 + agy-02 healthy but at capacity -> returns status:'busy', reason:'runtime_at_capacity', inbox retained
      const regCap = new RuntimeRegistry({ profiles, policy: new DefaultFirstEnabledPolicy(), env: {} });
      const holdB = regCap.acquire({
        agentType: 'agy', actorId: 'holder', modelFamily: 'gemini',
        priorRuntimeId: 'agy-02', priorSessionId: null, priorLastTurnAtMs: null, priorCompacted: false, nowMs: Date.now(),
      });
      assert.equal(holdB.ok, true);
      if (holdB.ok) assert.equal(holdB.lease.runtime.id, 'agy-01');
      // Use StickyWeightedRendezvousPolicy so we can pin agy-02 specifically
      if (holdB.ok) holdB.lease.release();
      const regCapSticky = new RuntimeRegistry({ profiles, policy: new StickyWeightedRendezvousPolicy(), env: {} });
      const pinB = regCapSticky.acquire({
        agentType: 'agy', actorId: 'holder', modelFamily: 'gemini',
        priorRuntimeId: 'agy-02', priorSessionId: 'sess-hold-b', priorLastTurnAtMs: Date.now(), priorCompacted: false, nowMs: Date.now(),
      });
      assert.equal(pinB.ok, true);
      if (pinB.ok) assert.equal(pinB.lease.runtime.id, 'agy-02');
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'w-auth-cap', kind: 'worker', name: 'w-auth-cap', parentId: 'agent1', status: 'idle', model: 'agy/gemini-4-neon', workDir: tmpDir, issueId: 'I3717' },
      });
      await client.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-auth-cap', senderId: 'agent1', kind: 'delegate', refId: 'I3717', payload: { goal: 'probe' } },
      });
      const sumCap = await runTurnLoop({
        actorId: 'w-auth-cap',
        sessionId: 's-auth-cap',
        dbPath,
        socketPath,
        tracesDir,
        settingsPath,
        existingClient: client,
        existingStore: store,
        runtimeRegistry: regCapSticky,
        env: {},
        agyCliExecutor: async () => ({ exitCode: 1, stderr: authStderr, durationMs: 1 }),
      });
      if (pinB.ok) pinB.lease.release();
      assert.equal(sumCap.status, 'busy');
      assert.equal(sumCap.reason, 'runtime_at_capacity');
      assert.equal(sumCap.drainedInboxSeqs.length, 0);
      assert.equal(regCapSticky.observeSnapshots('agy', Date.now(), 'gemini').find((s) => s.profile.id === 'agy-01')?.state, 'auth_required');
    } finally {
      store.close();
      await client.close().catch(() => {});
      await server.close();
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('9. Failed readFileSync EIO during locked merge fails, requeues, and preserves committed health', async () => {
    const tmpDir = makeTmpDir('leaf-i3717-r2-p1-n1-');
    try {
      const profiles = makeFourAgyProfiles(tmpDir, 1).slice(0, 3);
      const T = cstMs('2026-12-18T10:00:00');
      const statePath = path.join(tmpDir, 'runtime-state.json');
      const alerts: RuntimeRegistryAlert[] = [];

      const reg = new RuntimeRegistry({
        profiles,
        policy: new DefaultFirstEnabledPolicy(),
        dataDir: tmpDir,
        now: () => T,
        onAlert: (a) => alerts.push(a),
      });
      // Commit rev 1 (Claude cooldown on agy-01) and rev 2 (auth quarantine on agy-02)
      reg.recordRateLimit429('agy-01', { modelFamily: 'claude', retryAfterMs: 120_000, nowMs: T });
      await reg.flushPersistedState();
      reg.recordAuthExpired('agy-02', { reason: 'login expired', nowMs: T });
      await reg.flushPersistedState();

      const beforeDisk = JSON.parse(fs.readFileSync(statePath, 'utf8')) as {
        stateRevision: number;
        runtimes: Record<string, { cooldownByFamily?: Record<string, unknown>; authQuarantinedUntil?: number | null }>;
      };
      assert.equal(beforeDisk.stateRevision, 2);
      assert.ok(beforeDisk.runtimes['agy-01']?.cooldownByFamily?.claude);
      assert.ok(beforeDisk.runtimes['agy-02']?.authQuarantinedUntil);

      // Inject a single EIO error on readFileSync(statePath) during a GPT hit on agy-03
      const origReadFileSync = fs.readFileSync;
      let injected = false;
      (fs as unknown as { readFileSync: typeof fs.readFileSync }).readFileSync = ((
        p: fs.PathOrFileDescriptor,
        ...rest: unknown[]
      ) => {
        if (!injected && typeof p === 'string' && p === statePath) {
          injected = true;
          const e = new Error('EIO: i/o error, read') as NodeJS.ErrnoException;
          e.code = 'EIO';
          throw e;
        }
        return (origReadFileSync as (...args: unknown[]) => unknown)(p, ...rest);
      }) as typeof fs.readFileSync;
      try {
        reg.recordRateLimit429('agy-03', { modelFamily: 'gpt', retryAfterMs: 120_000, nowMs: T + 1_000 });
        await reg.flushPersistedState();
      } finally {
        (fs as unknown as { readFileSync: typeof fs.readFileSync }).readFileSync = origReadFileSync;
      }

      assert.equal(injected, true, 'EIO fault must have fired during locked merge read');
      assert.equal(reg.getPersistErrorCount(), 1, 'EIO read failure must increment persistErrorCount');
      assert.equal(reg.getRedactedTelemetry(T + 1_000).lastPersistErrorCode, 'EIO');
      assert.ok(alerts.some((a) => a.code === 'runtime_state_persist_failed'));

      // Disk MUST retain revision 2 with BOTH agy-01 Claude cooldown AND agy-02 auth quarantine intact
      const afterEioDisk = JSON.parse(fs.readFileSync(statePath, 'utf8')) as {
        stateRevision: number;
        runtimes: Record<string, { cooldownByFamily?: Record<string, unknown>; authQuarantinedUntil?: number | null }>;
      };
      assert.equal(afterEioDisk.stateRevision, 2, 'failed read must NOT reset revision 2 -> 1');
      assert.ok(afterEioDisk.runtimes['agy-01']?.cooldownByFamily?.claude, 'agy-01 Claude cooldown must remain on disk');
      assert.ok(afterEioDisk.runtimes['agy-02']?.authQuarantinedUntil, 'agy-02 auth quarantine must remain on disk');

      // Live registry still denies Claude on agy-01 and auth-quarantines agy-02
      const liveSnaps = reg.getSnapshots('agy', T + 1_000, 'claude');
      assert.equal(liveSnaps.find((s) => s.profile.id === 'agy-01')?.state, 'cooldown');
      assert.equal(liveSnaps.find((s) => s.profile.id === 'agy-02')?.state, 'auth_required');

      // Restarted registry still denies Claude on agy-01 and auth-quarantines agy-02
      const restarted = new RuntimeRegistry({
        profiles,
        policy: new DefaultFirstEnabledPolicy(),
        dataDir: tmpDir,
        now: () => T + 2_000,
      });
      const restartedSnaps = restarted.getSnapshots('agy', T + 2_000, 'claude');
      assert.equal(restartedSnaps.find((s) => s.profile.id === 'agy-01')?.state, 'cooldown');
      assert.equal(restartedSnaps.find((s) => s.profile.id === 'agy-02')?.state, 'auth_required');

      // Once I/O recovers, a subsequent write flushes the requeued GPT hit on agy-03 while preserving agy-01 & agy-02
      reg.recordRateLimit429('agy-03', { modelFamily: 'gemini', retryAfterMs: 60_000, nowMs: T + 3_000 });
      await reg.flushPersistedState();
      const recoveredDisk = JSON.parse(fs.readFileSync(statePath, 'utf8')) as {
        stateRevision: number;
        runtimes: Record<string, { cooldownByFamily?: Record<string, unknown>; authQuarantinedUntil?: number | null }>;
      };
      assert.ok(recoveredDisk.stateRevision >= 4);
      assert.ok(recoveredDisk.runtimes['agy-01']?.cooldownByFamily?.claude);
      assert.ok(recoveredDisk.runtimes['agy-02']?.authQuarantinedUntil);
      assert.ok(recoveredDisk.runtimes['agy-03']?.cooldownByFamily?.gpt, 'requeued GPT hit must persist after recovery');
      assert.ok(recoveredDisk.runtimes['agy-03']?.cooldownByFamily?.gemini);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('10. Replayed failed expired 429 hit must NOT replace a peer failureId or defeat compare-and-clear', async () => {
    const tmpDir = makeTmpDir('leaf-i3717-r2-p1-03-');
    try {
      const singleProfile = makeFourAgyProfiles(tmpDir, 1).slice(0, 1);
      const T = cstMs('2026-12-18T10:00:00');
      const statePath = path.join(tmpDir, 'runtime-state.json');

      let nowA = T - 60_000;
      const procA = new RuntimeRegistry({
        profiles: singleProfile,
        policy: new DefaultFirstEnabledPolicy(),
        dataDir: tmpDir,
        now: () => nowA,
      });

      // Fail one atomic rename for a 30s Claude hit at T - 60s
      const origRenameSync = fs.renameSync;
      let renameFailed = false;
      (fs as unknown as { renameSync: typeof fs.renameSync }).renameSync = ((
        oldPath: fs.PathLike,
        newPath: fs.PathLike,
      ) => {
        if (!renameFailed && String(newPath) === statePath) {
          renameFailed = true;
          const e = new Error('EIO: simulated atomic rename failure') as NodeJS.ErrnoException;
          e.code = 'EIO';
          throw e;
        }
        return origRenameSync(oldPath, newPath);
      }) as typeof fs.renameSync;
      try {
        procA.recordRateLimit429('agy-01', { modelFamily: 'claude', retryAfterMs: 30_000, nowMs: T - 60_000 });
        await procA.flushPersistedState();
      } finally {
        (fs as unknown as { renameSync: typeof fs.renameSync }).renameSync = origRenameSync;
      }
      assert.equal(renameFailed, true);
      assert.equal(procA.getPersistErrorCount(), 1);
      assert.equal(fs.existsSync(statePath), false, 'failed initial rename must leave state file absent');

      // Acquire at T (the failed T-60s 30s cooldown has expired)
      nowA = T;
      const acq = procA.acquire({
        agentType: 'agy',
        actorId: 'root',
        modelFamily: 'claude',
        priorRuntimeId: null,
        priorSessionId: null,
        priorLastTurnAtMs: null,
        priorCompacted: false,
        nowMs: T,
      });
      assert.equal(acq.ok, true);

      // Peer commits a brand-new active Claude hit at T + 1ms (revision 1)
      const peer = new RuntimeRegistry({
        profiles: singleProfile,
        policy: new DefaultFirstEnabledPolicy(),
        dataDir: tmpDir,
        now: () => T + 1,
      });
      peer.recordRateLimit429('agy-01', { modelFamily: 'claude', retryAfterMs: 120_000, nowMs: T + 1 });
      await peer.flushPersistedState();
      const peerDisk = JSON.parse(fs.readFileSync(statePath, 'utf8')) as {
        stateRevision: number;
        runtimes: Record<string, { cooldownByFamily?: Record<string, { failureId?: string; cooldownUntil: number }> }>;
      };
      assert.equal(peerDisk.stateRevision, 1);
      const peerFailureId = peerDisk.runtimes['agy-01']?.cooldownByFamily?.claude?.failureId;
      assert.ok(peerFailureId);

      // Process A succeeds at T + 2ms and flushes -> MUST NOT replay old hit over peerFailureId or clear it!
      nowA = T + 2;
      if (acq.ok) acq.lease.settle({ kind: 'success', nowMs: T + 2 });
      await procA.flushPersistedState();

      const afterDisk = JSON.parse(fs.readFileSync(statePath, 'utf8')) as {
        stateRevision: number;
        runtimes: Record<string, { cooldownByFamily?: Record<string, { failureId?: string; cooldownUntil: number }> }>;
      };
      assert.equal(afterDisk.stateRevision, 1, 'unauthorized clear must NOT bump revision 1 -> 3');
      assert.equal(
        afterDisk.runtimes['agy-01']?.cooldownByFamily?.claude?.failureId,
        peerFailureId,
        'peer failureId must remain intact on disk',
      );
      assert.ok((afterDisk.runtimes['agy-01']?.cooldownByFamily?.claude?.cooldownUntil ?? 0) > T + 60_000);

      // Fresh admission MUST deny with all_cooldown (both on fresh registry and live procA)
      const fresh = new RuntimeRegistry({
        profiles: singleProfile,
        policy: new DefaultFirstEnabledPolicy(),
        dataDir: tmpDir,
        now: () => T + 3,
      });
      const freshAcq = fresh.acquire({
        agentType: 'agy',
        actorId: 'root',
        modelFamily: 'claude',
        priorRuntimeId: null,
        priorSessionId: null,
        priorLastTurnAtMs: null,
        priorCompacted: false,
        nowMs: T + 3,
      });
      assert.equal(freshAcq.ok, false);
      if (!freshAcq.ok) assert.equal(freshAcq.reason, 'all_cooldown');

      const liveAcq = procA.acquire({
        agentType: 'agy',
        actorId: 'root',
        modelFamily: 'claude',
        priorRuntimeId: null,
        priorSessionId: null,
        priorLastTurnAtMs: null,
        priorCompacted: false,
        nowMs: T + 3,
      });
      assert.equal(liveAcq.ok, false);
      if (!liveAcq.ok) assert.equal(liveAcq.reason, 'all_cooldown');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('11. Busy failover settles turn_attempt_inbox as released so subsequent 503 does not exhaust retry budget early', async () => {
    const tmpDir = makeTmpDir('leaf-i3717-r2-p1-n2-');
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const socketPath = path.join(tmpDir, 'kernel.sock');
    const settingsPath = path.join(tmpDir, 'settings.json');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.writeFileSync(settingsPath, JSON.stringify({ rootRuntime: 'agy-cli' }));

    const kdb = openKernelDb(dbPath);
    const server = new KernelServer(kdb, { socketPath, tracesDir, groupCommitMs: 1, idleSweepIntervalMs: 0 });
    await server.start();
    const client = new BoundaryClient(socketPath);
    const store = new ReadOnlyLocalStore({ dbPath, tracesDir });

    try {
      await client.connect();
      const profiles = makeFourAgyProfiles(tmpDir, 1).slice(0, 3); // agy-01 (a), agy-02 (b), agy-03 (c)
      const registry = new RuntimeRegistry({ profiles, policy: new StickyWeightedRendezvousPolicy(), env: {} });
      const authStderr = "Error: authentication required. Run 'agy' to log in, then retry.";

      await client.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'root', status: 'idle', model: 'agy/gemini-4-neon', workDir: tmpDir },
      });
      await client.request({
        op: 'issue.create',
        issue: { id: 'I3717', num: 3717, title: 'busy-failover', status: 'doing', projectId: 'agent1' },
      });
      await client.request({
        op: 'actor.upsert',
        actor: {
          id: 'w-busy-failover',
          kind: 'worker',
          name: 'w-busy-failover',
          parentId: 'agent1',
          status: 'idle',
          model: 'agy/gemini-4-neon',
          workDir: tmpDir,
          issueId: 'I3717',
        },
      });
      await client.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-busy-failover', senderId: 'agent1', kind: 'delegate', refId: 'I3717', payload: { goal: 'work' } },
      });

      // Hold b (agy-02) and c (agy-03) busy -> turn 1 fails auth on a (agy-01) -> summary 'busy'
      const holdB = registry.acquire({
        agentType: 'agy', actorId: 'holder-b', modelFamily: 'gemini',
        priorRuntimeId: 'agy-02', priorSessionId: 'sess-hold-b', priorLastTurnAtMs: Date.now(), priorCompacted: false, nowMs: Date.now(),
      });
      const holdC = registry.acquire({
        agentType: 'agy', actorId: 'holder-c', modelFamily: 'gemini',
        priorRuntimeId: 'agy-03', priorSessionId: 'sess-hold-c', priorLastTurnAtMs: Date.now(), priorCompacted: false, nowMs: Date.now(),
      });
      assert.equal(holdB.ok && holdB.lease.runtime.id, 'agy-02');
      assert.equal(holdC.ok && holdC.lease.runtime.id, 'agy-03');

      const sum1 = await runTurnLoop({
        actorId: 'w-busy-failover',
        sessionId: 's-bf-1',
        dbPath,
        socketPath,
        tracesDir,
        settingsPath,
        existingClient: client,
        existingStore: store,
        runtimeRegistry: registry,
        env: {},
        agyCliExecutor: async () => ({ exitCode: 1, stderr: authStderr, durationMs: 1 }),
      });
      assert.equal(sum1.status, 'busy');
      assert.equal(sum1.reason, 'runtime_at_capacity');
      assert.equal(sum1.drainedInboxSeqs.length, 0);

      // Free b (agy-02), keep c (agy-03) busy -> turn 2 fails auth on b -> summary 'busy'
      if (holdB.ok) holdB.lease.release();
      server.scheduler.notifyExternalWakeup('w-busy-failover', { reason: 'actor_resumed' });
      const sum2 = await runTurnLoop({
        actorId: 'w-busy-failover',
        sessionId: 's-bf-2',
        dbPath,
        socketPath,
        tracesDir,
        settingsPath,
        existingClient: client,
        existingStore: store,
        runtimeRegistry: registry,
        env: {},
        agyCliExecutor: async () => ({ exitCode: 1, stderr: authStderr, durationMs: 1 }),
      });
      assert.equal(sum2.status, 'busy');
      assert.equal(sum2.reason, 'runtime_at_capacity');
      assert.equal(sum2.drainedInboxSeqs.length, 0);

      // Both busy failover attempts MUST be persisted as 'released' (NOT 'failed')
      const statusesBeforeC = kdb.raw
        .prepare(`SELECT status FROM turn_attempt_inbox WHERE actor_id = ? ORDER BY attempt_id`)
        .all('w-busy-failover') as Array<{ status: string }>;
      assert.equal(statusesBeforeC.length, 2);
      assert.deepEqual(statusesBeforeC.map((r) => r.status), ['released', 'released']);

      // Free c (agy-03): its first HTTP 503 MUST be attempt 1/3 (pending retry), NOT exhausted 3/3 drained!
      if (holdC.ok) holdC.lease.release();
      server.scheduler.notifyExternalWakeup('w-busy-failover', { reason: 'actor_resumed' });
      const sum3 = await runTurnLoop({
        actorId: 'w-busy-failover',
        sessionId: 's-bf-3',
        dbPath,
        socketPath,
        tracesDir,
        settingsPath,
        existingClient: client,
        existingStore: store,
        runtimeRegistry: registry,
        env: {},
        agyCliExecutor: async () => ({ exitCode: 1, stderr: 'HTTP 503 Service Unavailable', durationMs: 1 }),
      });
      assert.equal(sum3.status, 'failed');
      assert.equal(sum3.retryAttempt, 1, 'first real HTTP 503 after two busy failovers must be attempt 1/3');
      assert.equal(sum3.retryExhausted, false, 'message must NOT exhaust retry budget early');
      assert.equal(sum3.drainedInboxSeqs.length, 0, 'inbox message must remain pending after attempt 1/3');
      assert.equal(store.inbox.peek('w-busy-failover', 10).length, 1);
    } finally {
      store.close();
      await client.close().catch(() => {});
      await server.close();
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('12. Hop-capped 17-slot auth failover propagates probe all_cooldown instead of mislabeling agy_cli_auth_required', async () => {
    const tmpDir = makeTmpDir('leaf-i3717-r2-p1-04-cap-');
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const socketPath = path.join(tmpDir, 'kernel.sock');
    const settingsPath = path.join(tmpDir, 'settings.json');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.writeFileSync(settingsPath, JSON.stringify({ rootRuntime: 'agy-cli' }));

    const kdb = openKernelDb(dbPath);
    const server = new KernelServer(kdb, { socketPath, tracesDir, groupCommitMs: 1, idleSweepIntervalMs: 0 });
    await server.start();
    const client = new BoundaryClient(socketPath);
    const store = new ReadOnlyLocalStore({ dbPath, tracesDir });

    try {
      await client.connect();
      const profiles17: RuntimeProfile[] = Array.from({ length: 17 }, (_, idx) => {
        const id = `agy-${String(idx + 1).padStart(2, '0')}`;
        const seed = path.join(tmpDir, `seed-${id}`);
        fs.mkdirSync(path.join(seed, '.gemini'), { recursive: true });
        fs.writeFileSync(path.join(seed, '.gemini', 'settings.json'), JSON.stringify({ runtime: id }));
        return {
          id,
          agentType: 'agy',
          enabled: true,
          seedHomeDir: seed,
          upstreamProxyUrl: `http://127.0.0.1:${19701 + idx}`,
          maxConcurrency: 1,
          weight: 1,
        };
      });

      let virtualNow = Date.now();
      const registry = new RuntimeRegistry({
        profiles: profiles17,
        policy: new DefaultFirstEnabledPolicy(),
        now: () => virtualNow,
        env: {},
      });
      // Slot 17 is Gemini-cooled for 60s
      registry.recordRateLimit429('agy-17', { modelFamily: 'gemini', retryAfterMs: 60_000, nowMs: virtualNow });

      await client.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'root', status: 'idle', model: 'agy/gemini-4-neon', workDir: tmpDir },
      });
      await client.request({
        op: 'issue.create',
        issue: { id: 'I3717', num: 3717, title: 'hop-cap', status: 'doing', projectId: 'agent1' },
      });
      await client.request({
        op: 'actor.upsert',
        actor: {
          id: 'w-hop-cap',
          kind: 'worker',
          name: 'w-hop-cap',
          parentId: 'agent1',
          status: 'idle',
          model: 'agy/gemini-4-neon',
          workDir: tmpDir,
          issueId: 'I3717',
        },
      });
      await client.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-hop-cap', senderId: 'agent1', kind: 'delegate', refId: 'I3717', payload: { goal: 'hop-cap-work' } },
      });

      const authStderr = "Error: authentication required. Run 'agy' to log in, then retry.";
      let attempts = 0;
      const sum = await runTurnLoop({
        actorId: 'w-hop-cap',
        sessionId: 's-hop-cap',
        dbPath,
        socketPath,
        tracesDir,
        settingsPath,
        existingClient: client,
        existingStore: store,
        runtimeRegistry: registry,
        env: {},
        agyCliExecutor: async () => {
          attempts += 1;
          return { exitCode: 1, stderr: authStderr, durationMs: 1 };
        },
      });

      assert.equal(attempts, 16, 'in-turn auth failover must stop at 16-hop cap');
      assert.equal(sum.status, 'failed');
      assert.equal(
        sum.reason,
        'agy_cli_rate_limited_429',
        'hop-capped failover with slot 17 Gemini-cooled MUST propagate all_cooldown (NOT agy_cli_auth_required)',
      );
      assert.ok((sum.retryAfterMs ?? 0) > 30_000 && (sum.retryAfterMs ?? 0) <= 60_000);
      assert.equal(sum.drainedInboxSeqs.length, 0);

      // At +65s, slot 17's Gemini cooldown expires and grants admission cleanly
      virtualNow += 65_000;
      const grant17 = registry.acquire({
        agentType: 'agy',
        actorId: 'w-hop-cap',
        modelFamily: 'gemini',
        priorRuntimeId: null,
        priorSessionId: null,
        priorLastTurnAtMs: null,
        priorCompacted: false,
        nowMs: virtualNow,
      });
      assert.equal(grant17.ok, true);
      if (grant17.ok) {
        assert.equal(grant17.lease.runtime.id, 'agy-17');
        grant17.lease.release();
      }
    } finally {
      store.close();
      await client.close().catch(() => {});
      await server.close();
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('13. Classify final emitted driver model: oar-agy/claude and agy/mock/leaf-agent both emit no model -> Gemini family', async () => {
    const tmpDir = makeTmpDir('leaf-i3717-r2-p1-01-');
    try {
      // (a) Driver normalizers must be strictly idempotent (f(f(x)) === f(x))
      assert.equal(normalizeOarModelName('antigravity', 'oar-agy/claude'), undefined);
      assert.equal(normalizeOarModelName('antigravity', 'oar-agy/claude-opus-5-5-high'), 'claude-opus-5-5-high');
      assert.equal(normalizeOarModelName('antigravity', 'oar-agy/mock/leaf-agent'), undefined);
      assert.equal(normalizeAgyModelName('agy/mock/leaf-agent'), undefined);
      assert.equal(normalizeAgyModelName('agy/claude-opus-5-5-high'), 'claude-opus-5-5-high');
      assert.equal(normalizeAgyModelName('agy/mock-model-v1'), 'mock-model-v1');
      assert.equal(normalizeClaudeModelName('claude/mock/leaf-agent'), undefined);
      assert.equal(normalizeCodexModelName('codex/mock/leaf-agent'), undefined);
      assert.deepEqual(
        buildAgyCliArgs({ model: 'agy/mock/leaf-agent' }).includes('--model'),
        false,
        'agy/mock/leaf-agent must emit no --model flag',
      );

      // (b) Stubbed upstream OAR runtime.session for oar-agy/claude receives NO model key
      const capturedSessionOpts: Array<Record<string, unknown>> = [];
      const stubOarDriver = new OarAcpDriver({
        engine: 'agy',
        bin: process.execPath,
        externalOarLoader: async () => ({
          antigravityRuntime: {
            id: 'antigravity',
            session: async (_inst: Record<string, unknown>, opts: Record<string, unknown>) => {
              capturedSessionOpts.push(opts);
              return {
                id: 'stub-oar-sess-1',
                prompt: async () => ({ ok: true }),
                queue: async () => ({ ok: true }),
                abort: async () => ({ ok: true }),
                rawEvents: () => () => {},
                dispose: async () => {},
              };
            },
          },
        }),
      });
      assert.equal(stubOarDriver.normalizeModel('oar-agy/claude'), '');

      const customRegistry = new HarnessDriverRegistry();
      customRegistry.register(stubOarDriver);
      customRegistry.register(new AgyStreamJsonDriver());

      const oarInv = resolveNativeDriverInvocation({
        harnessRegistry: customRegistry,
        driverId: 'oar-agy',
        effectiveRawCli: 'agy',
        resolvedModelRaw: 'oar-agy/claude',
        actorModel: 'oar-agy/claude',
        cliModel: 'claude',
        env: {},
      });
      assert.equal(oarInv.driver.id, 'oar-agy');
      assert.equal(oarInv.driverModel, undefined, 'oar-agy/claude final emitted model must be undefined');

      const oarFamily = resolveRuntimeModelFamily({
        rawCli: 'agy',
        effectiveModel: oarInv.driverModel,
        hasEffectiveModel: true,
      });
      assert.equal(oarFamily, 'gemini', 'oar-agy/claude with no emitted model must classify as agy default (gemini)');

      // Open through real OarAcpDriver -> external-bridge -> stub runtime.session to verify no `model` is emitted
      const spi = await stubOarDriver.open({
        cwd: tmpDir,
        env: { LEAF_OAR_ALLOW_UNSANDBOXED_TEST: '1' },
        ...(oarInv.driverModel ? { model: oarInv.driverModel } : {}),
        sandboxMode: 'full_access',
      });
      await spi.dispose().catch(() => {});
      assert.equal(capturedSessionOpts.length, 1);
      assert.equal('model' in capturedSessionOpts[0]!, false, 'upstream runtime.session must receive no model');

      // Verify RuntimeRegistry admission: Claude cooldown PERMITS oar-agy/claude; Gemini cooldown BLOCKS it
      const singleProfile = makeFourAgyProfiles(tmpDir, 1).slice(0, 1);
      const T = cstMs('2026-12-18T10:00:00');
      const regClaude = new RuntimeRegistry({ profiles: singleProfile, policy: new DefaultFirstEnabledPolicy(), env: {} });
      regClaude.recordRateLimit429('agy-01', { modelFamily: 'claude', retryAfterMs: 120_000, nowMs: T });
      const acqUnderClaudeCd = regClaude.acquire({
        agentType: 'agy', actorId: 'root', modelFamily: oarFamily,
        priorRuntimeId: null, priorSessionId: null, priorLastTurnAtMs: null, priorCompacted: false, nowMs: T,
      });
      assert.equal(acqUnderClaudeCd.ok, true, 'Claude cooldown must PERMIT oar-agy/claude (emits no model -> gemini)');
      if (acqUnderClaudeCd.ok) acqUnderClaudeCd.lease.release();

      const regGemini = new RuntimeRegistry({ profiles: singleProfile, policy: new DefaultFirstEnabledPolicy(), env: {} });
      regGemini.recordRateLimit429('agy-01', { modelFamily: 'gemini', retryAfterMs: 120_000, nowMs: T });
      const acqUnderGeminiCd = regGemini.acquire({
        agentType: 'agy', actorId: 'root', modelFamily: oarFamily,
        priorRuntimeId: null, priorSessionId: null, priorLastTurnAtMs: null, priorCompacted: false, nowMs: T,
      });
      assert.equal(acqUnderGeminiCd.ok, false, 'Gemini cooldown must BLOCK oar-agy/claude (emits no model -> gemini)');
      if (!acqUnderGeminiCd.ok) assert.equal(acqUnderGeminiCd.reason, 'all_cooldown');

      // (c) agy/mock/leaf-agent on AgyStreamJsonDriver emits no --model -> classifies as gemini, cools ONLY gemini
      const agyMockInv = resolveNativeDriverInvocation({
        harnessRegistry: customRegistry,
        driverId: 'agy-stream-json',
        effectiveRawCli: 'agy',
        resolvedModelRaw: 'agy/mock/leaf-agent',
        actorModel: 'agy/mock/leaf-agent',
        cliModel: undefined,
        env: {},
      });
      assert.equal(agyMockInv.driverModel, undefined);
      const agyMockFamily = resolveRuntimeModelFamily({
        rawCli: 'agy',
        effectiveModel: agyMockInv.driverModel,
        hasEffectiveModel: true,
      });
      assert.equal(agyMockFamily, 'gemini', 'agy/mock/leaf-agent emits no --model so must classify as gemini');

      const regMock = new RuntimeRegistry({ profiles: singleProfile, policy: new DefaultFirstEnabledPolicy(), env: {} });
      const mockLease = regMock.acquire({
        agentType: 'agy', actorId: 'root', modelFamily: agyMockFamily,
        priorRuntimeId: null, priorSessionId: null, priorLastTurnAtMs: null, priorCompacted: false, nowMs: T,
      });
      assert.equal(mockLease.ok, true);
      if (mockLease.ok) mockLease.lease.settle({ kind: 'rate_limit_429', retryAfterMs: 60_000, nowMs: T });
      assert.equal(regMock.observeSnapshots('agy', T, 'gemini')[0]!.state, 'cooldown', '429 on agy/mock/leaf-agent must cool gemini');
      assert.equal(regMock.observeSnapshots('agy', T, 'claude')[0]!.state, 'active', '429 on agy/mock/leaf-agent must NOT cool claude');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('14. Execd daemon-only LEAF_DELEGATE_AGY_ARGS pinned --model governs pre-acquisition admission & 429 family accounting', async () => {
    const tmpDir = makeTmpDir('leaf-i3717-r3-p1-n3-');
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const kernelSock = path.join(tmpDir, 'kernel.sock');
    const execdSock = path.join(tmpDir, 'execd.sock');
    const regDataDir = path.join(tmpDir, 'reg-data');
    const workDir = path.join(tmpDir, 'wt');
    const ephRoot = path.join(tmpDir, 'eph-homes');
    const delHomesDir = path.join(tmpDir, 'del-homes');
    const argvLogPath = path.join(workDir, 'argv-log.jsonl');
    const fakeAgyBin = path.join(tmpDir, 'fake-agy.mjs');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.mkdirSync(regDataDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(ephRoot, { recursive: true });
    fs.mkdirSync(delHomesDir, { recursive: true });

    // Local argv-recording AGY executable returning HTTP 429 Retry-After: 120
    fs.writeFileSync(
      fakeAgyBin,
      `#!/usr/bin/env node
import fs from 'node:fs';
fs.appendFileSync(${JSON.stringify(argvLogPath)}, JSON.stringify(process.argv.slice(2)) + '\\n');
process.stderr.write('HTTP 429 RESOURCE_EXHAUSTED Retry-After: 120\\n');
process.exit(1);
`,
      { mode: 0o755 },
    );

    const daemonEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: tmpDir,
      TMPDIR: tmpDir,
      LEAF_EPHEMERAL_HOME_ROOT: ephRoot,
      LEAF_DELEGATE_HOMES_DIR: delHomesDir,
      LEAF_DELEGATE_AGY_BIN: fakeAgyBin,
      LEAF_DELEGATE_AGY_ARGS: JSON.stringify([
        '--input-format',
        'stream-json',
        '--output-format',
        'stream-json',
        '--model',
        'claude-opus-5-5-high',
      ]),
    };

    const execdDaemon = createTestExecdDaemon({
      socketPath: execdSock,
      sandboxMode: 'lightweight',
      worktreeGc: false,
      env: daemonEnv,
      log: () => {},
    });
    const kdb = openKernelDb(dbPath);
    const kernelServer = new KernelServer(kdb, {
      socketPath: kernelSock,
      tracesDir,
      groupCommitMs: 1,
      idleSweepIntervalMs: 0,
    });
    const bClient = new BoundaryClient(kernelSock);
    const store = new ReadOnlyLocalStore({ dbPath, tracesDir });
    const execdClient = new ExecdClient({ socketPath: execdDaemon.socketPath });

    const readRecordedArgvs = (): string[][] => {
      if (!fs.existsSync(argvLogPath)) return [];
      return fs
        .readFileSync(argvLogPath, 'utf8')
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l) => JSON.parse(l) as string[]);
    };

    try {
      await execdDaemon.start();
      await kernelServer.start();
      await bClient.connect();
      await execdClient.connect();

      // Verify daemon-only plan resolution for both bare `agy` and conflicting `gemini-4-neon`
      const planBare = await execdClient.resolveDelegatePlan({ provider: 'agy', cwd: workDir });
      assert.equal(planBare.effectiveModel, 'claude-opus-5-5-high');
      assert.equal(planBare.usesCustomArgsTemplate, true);
      const planConflict = await execdClient.resolveDelegatePlan({
        provider: 'agy',
        model: 'gemini-4-neon',
        cwd: workDir,
      });
      assert.equal(planConflict.effectiveModel, 'claude-opus-5-5-high');

      // Verify fail-closed MODEL_PLAN_MISMATCH guard on direct delegate.run with stale/wrong expectedEffectiveModel
      await assert.rejects(
        () =>
          execdClient.runDelegate({
            provider: 'agy',
            prompt: 'should fail before spawn',
            worktreeRoot: workDir,
            cwd: workDir,
            actorId: 'w-mismatch',
            model: 'gemini-4-neon',
            expectedEffectiveModel: 'gemini-4-neon',
          }),
        /MODEL_PLAN_MISMATCH/,
        'delegate.run must fail closed before spawning if expectedEffectiveModel disagrees with resolved launch plan',
      );
      assert.equal(readRecordedArgvs().length, 0, 'mismatched delegate.run must NOT spawn child process');

      await bClient.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'root', status: 'idle', model: 'agy/gemini-4-neon', workDir },
      });
      await bClient.request({
        op: 'issue.create',
        issue: { id: 'I3717', num: 3717, title: 'p1-n3', status: 'doing', projectId: 'agent1' },
      });

      const singleProfile = makeFourAgyProfiles(tmpDir, 1).slice(0, 1);
      // Runner env deliberately omits LEAF_DELEGATE_AGY_ARGS (daemon-only override!)
      const runnerEnv: NodeJS.ProcessEnv = {
        PATH: process.env.PATH,
        HOME: tmpDir,
        TMPDIR: tmpDir,
        LEAF_EPHEMERAL_HOME_ROOT: ephRoot,
        LEAF_DELEGATE_HOMES_DIR: delHomesDir,
      };

      // (a) Clean slot + delegate:agy -> launches Claude, charges 429 ONLY to Claude (persisted across restart)
      const regClean = new RuntimeRegistry({
        profiles: singleProfile,
        policy: new DefaultFirstEnabledPolicy(),
        dataDir: regDataDir,
        env: {},
      });
      await bClient.request({
        op: 'actor.upsert',
        actor: {
          id: 'w-del-bare',
          kind: 'worker',
          name: 'w-del-bare',
          parentId: 'agent1',
          status: 'idle',
          model: 'delegate:agy',
          workDir,
          issueId: 'I3717',
        },
      });
      await bClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-del-bare', senderId: 'agent1', kind: 'delegate', refId: 'I3717', payload: { goal: 'clean-slot' } },
      });
      const sumClean = await runTurnLoop({
        actorId: 'w-del-bare',
        sessionId: 's-n3-clean',
        dbPath,
        socketPath: kernelSock,
        tracesDir,
        existingClient: bClient,
        existingStore: store,
        runtimeRegistry: regClean,
        delegateExecutor: execdClient,
        env: runnerEnv,
      });
      await regClean.flushPersistedState();
      assert.equal(sumClean.status, 'failed');
      assert.equal(sumClean.reason, 'delegate_rate_limited_429:agy');

      const argvsAfterClean = readRecordedArgvs();
      assert.equal(argvsAfterClean.length, 1);
      assert.ok(argvsAfterClean[0]!.includes('--model'));
      assert.ok(argvsAfterClean[0]!.includes('claude-opus-5-5-high'));

      // Reopen fresh RuntimeRegistry from disk: Claude=cooldown, Gemini=active, GPT=active
      const reopened = new RuntimeRegistry({
        profiles: singleProfile,
        policy: new DefaultFirstEnabledPolicy(),
        dataDir: regDataDir,
        env: {},
      });
      const checkNow = Date.now();
      assert.equal(reopened.getSnapshots('agy', checkNow, 'claude')[0]!.state, 'cooldown', 'reopened Claude must be in cooldown');
      assert.equal(reopened.getSnapshots('agy', checkNow, 'gemini')[0]!.state, 'active', 'reopened Gemini must stay active');
      assert.equal(reopened.getSnapshots('agy', checkNow, 'gpt')[0]!.state, 'active', 'reopened GPT must stay active');

      // (b) Pre-cool Claude only + delegate:agy -> BLOCKED before spawn (0 new children)
      const regClaudeCooled = new RuntimeRegistry({
        profiles: singleProfile,
        policy: new DefaultFirstEnabledPolicy(),
        env: {},
      });
      regClaudeCooled.recordRateLimit429('agy-01', { modelFamily: 'claude', retryAfterMs: 120_000, nowMs: Date.now() });
      await bClient.request({ op: 'actor.resume', actorId: 'w-del-bare' });
      const sumBlockedBare = await runTurnLoop({
        actorId: 'w-del-bare',
        sessionId: 's-n3-claude-cd',
        dbPath,
        socketPath: kernelSock,
        tracesDir,
        existingClient: bClient,
        existingStore: store,
        runtimeRegistry: regClaudeCooled,
        delegateExecutor: execdClient,
        env: runnerEnv,
      });
      assert.equal(sumBlockedBare.status, 'failed');
      assert.equal(sumBlockedBare.reason, 'delegate_rate_limited_429:agy');
      assert.equal(readRecordedArgvs().length, 1, 'pre-cooled Claude MUST prevent launching pinned Claude child');

      // (c) Explicit conflicting delegate:agy/gemini-4-neon under pre-cooled Claude -> STILL BLOCKED before spawn!
      await bClient.request({
        op: 'actor.upsert',
        actor: {
          id: 'w-del-conflict',
          kind: 'worker',
          name: 'w-del-conflict',
          parentId: 'agent1',
          status: 'idle',
          model: 'delegate:agy/gemini-4-neon',
          workDir,
          issueId: 'I3717',
        },
      });
      await bClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-del-conflict', senderId: 'agent1', kind: 'delegate', refId: 'I3717', payload: { goal: 'conflict' } },
      });
      const sumConflictBlocked = await runTurnLoop({
        actorId: 'w-del-conflict',
        sessionId: 's-n3-conflict-cd',
        dbPath,
        socketPath: kernelSock,
        tracesDir,
        existingClient: bClient,
        existingStore: store,
        runtimeRegistry: regClaudeCooled,
        delegateExecutor: execdClient,
        env: runnerEnv,
      });
      assert.equal(sumConflictBlocked.status, 'failed');
      assert.equal(sumConflictBlocked.reason, 'delegate_rate_limited_429:agy');
      assert.equal(readRecordedArgvs().length, 1, 'delegate:agy/gemini-4-neon with daemon-pinned Claude MUST NOT slip through Claude cooldown');

      // (d) Pre-cool Gemini only + delegate:agy -> PERMITTED, launches Claude, cools Claude (leaving GPT active)
      const regGeminiCooled = new RuntimeRegistry({
        profiles: singleProfile,
        policy: new DefaultFirstEnabledPolicy(),
        env: {},
      });
      regGeminiCooled.recordRateLimit429('agy-01', { modelFamily: 'gemini', retryAfterMs: 120_000, nowMs: Date.now() });
      const sumUnderGeminiCd = await runTurnLoop({
        actorId: 'w-del-bare',
        sessionId: 's-n3-gemini-cd',
        dbPath,
        socketPath: kernelSock,
        tracesDir,
        existingClient: bClient,
        existingStore: store,
        runtimeRegistry: regGeminiCooled,
        delegateExecutor: execdClient,
        env: runnerEnv,
      });
      assert.equal(sumUnderGeminiCd.status, 'failed');
      assert.equal(sumUnderGeminiCd.reason, 'delegate_rate_limited_429:agy');
      const argvsAfterGeminiCd = readRecordedArgvs();
      assert.equal(argvsAfterGeminiCd.length, 2, 'pre-cooled Gemini MUST permit daemon-pinned Claude child');
      assert.ok(argvsAfterGeminiCd[1]!.includes('claude-opus-5-5-high'));
      assert.equal(regGeminiCooled.observeSnapshots('agy', Date.now(), 'claude')[0]!.state, 'cooldown');
      assert.equal(regGeminiCooled.observeSnapshots('agy', Date.now(), 'gpt')[0]!.state, 'active');
    } finally {
      await execdClient.close().catch(() => {});
      store.close();
      await bClient.close().catch(() => {});
      await kernelServer.close();
      kdb.close();
      await execdDaemon.close().catch(() => {});
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('15. Rolling-restart compatibility: tolerates older Execd UNKNOWN_METHOD on delegate.resolve_plan while failing closed on other errors', async () => {
    const tmpDir = makeTmpDir('leaf-i3717-n4-');
    const kernelSock = path.join(tmpDir, 'k.sock');
    const dbPath = path.join(tmpDir, 'kernel.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const workDir = path.join(tmpDir, 'work');
    const ephRoot = path.join(tmpDir, 'eph');
    const delHomesDir = path.join(tmpDir, 'del-homes');
    const fakeExecdSock = path.join(tmpDir, 'execd-old.sock');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(ephRoot, { recursive: true });
    fs.mkdirSync(delHomesDir, { recursive: true });

    let resolvePlanErrorCode = 'UNKNOWN_METHOD';
    const seenMethods: string[] = [];
    const activeSockets = new Set<net.Socket>();
    const mockServer = net.createServer((sock) => {
      activeSockets.add(sock);
      sock.once('close', () => activeSockets.delete(sock));
      let buf = '';
      sock.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        let nl = buf.indexOf('\n');
        while (nl !== -1) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (line) {
            const req = JSON.parse(line) as { id: string; method: string; params?: Record<string, unknown> };
            seenMethods.push(req.method);
            if (req.method === 'delegate.resolve_plan') {
              sock.write(
                `${JSON.stringify({
                  id: req.id,
                  ok: false,
                  error: {
                    code: resolvePlanErrorCode,
                    message:
                      resolvePlanErrorCode === 'UNKNOWN_METHOD'
                        ? 'Unknown execd RPC method: "delegate.resolve_plan"'
                        : 'Simulated internal execd failure',
                  },
                })}\n`,
              );
            } else if (req.method === 'delegate.run') {
              sock.write(
                `${JSON.stringify({
                  id: req.id,
                  ok: true,
                  result: {
                    provider: 'agy',
                    command: 'agy',
                    args: ['--model', 'claude-opus-5-5-high'],
                    exitCode: 0,
                    signal: null,
                    timedOut: false,
                    aborted: false,
                    durationMs: 12,
                    text: 'ok-from-older-execd',
                    stderr: '',
                    events: [],
                    artifacts: [],
                  },
                })}\n`,
              );
            } else {
              sock.write(`${JSON.stringify({ id: req.id, ok: true, result: { ok: true } })}\n`);
            }
          }
          nl = buf.indexOf('\n');
        }
      });
    });

    const kdb = openKernelDb(dbPath);
    const kernelServer = new KernelServer(kdb, {
      socketPath: kernelSock,
      tracesDir,
      groupCommitMs: 1,
      idleSweepIntervalMs: 0,
    });
    const bClient = new BoundaryClient(kernelSock);
    const store = new ReadOnlyLocalStore({ dbPath, tracesDir });
    const execdClient = new ExecdClient({ socketPath: fakeExecdSock, defaultTimeoutMs: 5_000 });

    try {
      fs.mkdirSync(path.dirname(execdClient.socketPath), { recursive: true });
      await new Promise<void>((resolve, reject) => {
        mockServer.once('error', reject);
        mockServer.listen(execdClient.socketPath, () => resolve());
      });
      await kernelServer.start();
      await bClient.connect();
      await execdClient.connect();

      await bClient.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle', model: 'agy/gemini-4-neon', workDir },
      });
      await bClient.request({
        op: 'issue.create',
        issue: { id: 'I3717', num: 3717, title: 'p1-n4', status: 'doing', projectId: 'agent1' },
      });
      await bClient.request({
        op: 'actor.upsert',
        actor: {
          id: 'w-n4-rolling',
          kind: 'worker',
          name: 'w-n4-rolling',
          parentId: 'agent1',
          status: 'idle',
          model: 'delegate:agy/claude-opus-5-5-high',
          workDir,
          issueId: 'I3717',
        },
      });
      await bClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-n4-rolling', senderId: 'agent1', kind: 'delegate', refId: 'I3717', payload: { goal: 'rolling-ok' } },
      });

      const profiles = makeFourAgyProfiles(tmpDir, 2).slice(0, 1);
      const reg = new RuntimeRegistry({ profiles, policy: new DefaultFirstEnabledPolicy(), env: {} });
      const runnerEnv: NodeJS.ProcessEnv = {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        HOME: tmpDir,
        TMPDIR: tmpDir,
        LEAF_EPHEMERAL_HOME_ROOT: ephRoot,
        LEAF_DELEGATE_HOMES_DIR: delHomesDir,
      };

      // (a) Pre-f4b1bae42 execd returning UNKNOWN_METHOD on delegate.resolve_plan must fall back to local model family and run delegate.run
      const sumOk = await runTurnLoop({
        actorId: 'w-n4-rolling',
        sessionId: 's-n4-rolling-ok',
        dbPath,
        socketPath: kernelSock,
        tracesDir,
        existingClient: bClient,
        existingStore: store,
        runtimeRegistry: reg,
        delegateExecutor: execdClient,
        env: runnerEnv,
      });
      assert.equal(sumOk.status, 'completed', `expected rolling-restart turn to complete, got ${JSON.stringify(sumOk)}`);
      assert.ok(seenMethods.includes('delegate.resolve_plan'), 'must query delegate.resolve_plan');
      assert.ok(seenMethods.includes('delegate.run'), 'must proceed to delegate.run after UNKNOWN_METHOD');

      // (b) Non-UNKNOWN_METHOD / non-METHOD_NOT_FOUND errors must still fail closed before delegate.run
      seenMethods.length = 0;
      resolvePlanErrorCode = 'INTERNAL_ERROR';
      await bClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-n4-rolling', senderId: 'agent1', kind: 'delegate', refId: 'I3717', payload: { goal: 'fail-closed' } },
      });
      const sumFail = await runTurnLoop({
        actorId: 'w-n4-rolling',
        sessionId: 's-n4-fail-closed',
        dbPath,
        socketPath: kernelSock,
        tracesDir,
        existingClient: bClient,
        existingStore: store,
        runtimeRegistry: reg,
        delegateExecutor: execdClient,
        env: runnerEnv,
      });
      assert.equal(sumFail.status, 'failed');
      assert.deepEqual(seenMethods, ['delegate.resolve_plan'], 'INTERNAL_ERROR must fail closed before delegate.run');
    } finally {
      await execdClient.close().catch(() => {});
      for (const s of activeSockets) s.destroy();
      store.close();
      await bClient.close().catch(() => {});
      await kernelServer.close();
      kdb.close();
      if (mockServer.listening) {
        await new Promise<void>((resolve) => mockServer.close(() => resolve()));
      }
      try {
        fs.unlinkSync(execdClient.socketPath);
      } catch {
        // ignore
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('16. Handles all model flag forms (-c/--config/-m<val>) and fails closed on cross-family ambiguity while preserving same-family duplicates', async () => {
    const tmpDir = makeTmpDir('leaf-i3717-n3-r4-');
    const kernelSock = path.join(tmpDir, 'k.sock');
    const dbPath = path.join(tmpDir, 'kernel.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const workDir = path.join(tmpDir, 'work');
    const ephRoot = path.join(tmpDir, 'eph');
    const delHomesDir = path.join(tmpDir, 'del-homes');
    const argvLogPath = path.join(workDir, 'argv.jsonl');
    const fakeAgyBin = path.join(tmpDir, 'fake-agy.mjs');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(ephRoot, { recursive: true });
    fs.mkdirSync(delHomesDir, { recursive: true });

    fs.writeFileSync(
      fakeAgyBin,
      [
        `#!${process.execPath}`,
        'import fs from "node:fs";',
        `fs.appendFileSync(${JSON.stringify(argvLogPath)}, JSON.stringify(process.argv.slice(2)) + "\\n");`,
        'process.stderr.write("HTTP 429 RESOURCE_EXHAUSTED Retry-After: 120\\n");',
        'process.exit(1);',
      ].join('\n'),
      { mode: 0o755 },
    );

    const readRecordedArgvs = (): string[][] => {
      if (!fs.existsSync(argvLogPath)) return [];
      return fs
        .readFileSync(argvLogPath, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as string[]);
    };

    const kdb = openKernelDb(dbPath);
    const kernelServer = new KernelServer(kdb, {
      socketPath: kernelSock,
      tracesDir,
      groupCommitMs: 1,
      idleSweepIntervalMs: 0,
    });
    const bClient = new BoundaryClient(kernelSock);
    const store = new ReadOnlyLocalStore({ dbPath, tracesDir });

    const singleProfile = makeFourAgyProfiles(tmpDir, 2).slice(0, 1);
    const runnerEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: tmpDir,
      TMPDIR: tmpDir,
      LEAF_EPHEMERAL_HOME_ROOT: ephRoot,
      LEAF_DELEGATE_HOMES_DIR: delHomesDir,
    };

    const withDaemonArgs = async (
      tag: string,
      daemonArgs: string[],
      fn: (execdClient: ExecdClient) => Promise<void>,
    ): Promise<void> => {
      const sock = path.join(tmpDir, `execd-${tag}.sock`);
      const daemon = createTestExecdDaemon({
        socketPath: sock,
        sandboxMode: 'lightweight',
        worktreeGc: false,
        env: {
          PATH: process.env.PATH ?? '/usr/bin:/bin',
          HOME: tmpDir,
          TMPDIR: tmpDir,
          LEAF_EPHEMERAL_HOME_ROOT: ephRoot,
          LEAF_DELEGATE_HOMES_DIR: delHomesDir,
          LEAF_DELEGATE_AGY_BIN: fakeAgyBin,
          LEAF_DELEGATE_AGY_ARGS: JSON.stringify(daemonArgs),
        },
        log: () => {},
      });
      const client = new ExecdClient({ socketPath: daemon.socketPath, defaultTimeoutMs: 10_000 });
      try {
        await daemon.start();
        await client.connect();
        await fn(client);
      } finally {
        await client.close().catch(() => {});
        await daemon.close().catch(() => {});
      }
    };

    try {
      await kernelServer.start();
      await bClient.connect();

      await bClient.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle', model: 'agy/gemini-4-neon', workDir },
      });
      await bClient.request({
        op: 'issue.create',
        issue: { id: 'I3717', num: 3717, title: 'p1-n3-r4', status: 'doing', projectId: 'agent1' },
      });
      await bClient.request({
        op: 'actor.upsert',
        actor: {
          id: 'w-bare',
          kind: 'worker',
          name: 'w-bare',
          parentId: 'agent1',
          status: 'idle',
          model: 'delegate:agy',
          workDir,
          issueId: 'I3717',
        },
      });
      await bClient.request({
        op: 'actor.upsert',
        actor: {
          id: 'w-gem',
          kind: 'worker',
          name: 'w-gem',
          parentId: 'agent1',
          status: 'idle',
          model: 'delegate:agy/gemini-4-neon',
          workDir,
          issueId: 'I3717',
        },
      });
      await bClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-bare', senderId: 'agent1', kind: 'delegate', refId: 'I3717', payload: { goal: 'test-bare' } },
      });
      await bClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-gem', senderId: 'agent1', kind: 'delegate', refId: 'I3717', payload: { goal: 'test-gem' } },
      });

      // Case 1: Cross-family conflicting `--model gemini-4-neon --model claude-opus-5-5-high` MUST fail closed before spawn
      await withDaemonArgs(
        'cross-family',
        ['--input-format', 'stream-json', '--output-format', 'stream-json', '--model', 'gemini-4-neon', '--model', 'claude-opus-5-5-high'],
        async (execdClient) => {
          const beforeSpawns = readRecordedArgvs().length;
          const regClaudeCd = new RuntimeRegistry({ profiles: singleProfile, policy: new DefaultFirstEnabledPolicy(), env: {} });
          regClaudeCd.recordRateLimit429('agy-01', { modelFamily: 'claude', retryAfterMs: 120_000, nowMs: Date.now() });
          const sum = await runTurnLoop({
            actorId: 'w-bare',
            sessionId: 's-r4-cross-cd',
            dbPath,
            socketPath: kernelSock,
            tracesDir,
            existingClient: bClient,
            existingStore: store,
            runtimeRegistry: regClaudeCd,
            delegateExecutor: execdClient,
            env: runnerEnv,
          });
          assert.equal(sum.status, 'failed');
          assert.match(sum.reason ?? '', /^ambiguous_delegate_model_override:agy:/);
          assert.equal(readRecordedArgvs().length, beforeSpawns, 'cross-family conflicting flags MUST spawn 0 children');
          assert.equal(regClaudeCd.observeSnapshots('agy', Date.now(), 'gemini')[0]!.state, 'active', 'must not poison Gemini');
          assert.equal(regClaudeCd.observeSnapshots('agy', Date.now(), 'gpt')[0]!.state, 'active', 'must not poison GPT');
        },
      );

      // Case 2: `-c model=claude-opus-5-5-high` + explicit worker `delegate:agy/gemini-4-neon`
      await withDaemonArgs(
        'c-model-space',
        ['--input-format', 'stream-json', '--output-format', 'stream-json', '-c', 'model=claude-opus-5-5-high'],
        async (execdClient) => {
          const plan = await execdClient.resolveDelegatePlan({ provider: 'agy', model: 'gemini-4-neon', cwd: workDir });
          assert.equal(plan.effectiveModel, 'claude-opus-5-5-high');
          assert.equal(plan.ambiguousModel, undefined, '-c model=... must suppress duplicate --model injection');

          const beforeSpawns = readRecordedArgvs().length;
          const regClaudeCd = new RuntimeRegistry({ profiles: singleProfile, policy: new DefaultFirstEnabledPolicy(), env: {} });
          regClaudeCd.recordRateLimit429('agy-01', { modelFamily: 'claude', retryAfterMs: 120_000, nowMs: Date.now() });
          const sumBlocked = await runTurnLoop({
            actorId: 'w-gem',
            sessionId: 's-r4-c-cd',
            dbPath,
            socketPath: kernelSock,
            tracesDir,
            existingClient: bClient,
            existingStore: store,
            runtimeRegistry: regClaudeCd,
            delegateExecutor: execdClient,
            env: runnerEnv,
          });
          assert.equal(sumBlocked.status, 'failed');
          assert.equal(sumBlocked.reason, 'delegate_rate_limited_429:agy');
          assert.equal(readRecordedArgvs().length, beforeSpawns, 'pre-cooled Claude MUST block -c model=claude + worker gemini');

          const regClean = new RuntimeRegistry({ profiles: singleProfile, policy: new DefaultFirstEnabledPolicy(), env: {} });
          const sumClean = await runTurnLoop({
            actorId: 'w-gem',
            sessionId: 's-r4-c-clean',
            dbPath,
            socketPath: kernelSock,
            tracesDir,
            existingClient: bClient,
            existingStore: store,
            runtimeRegistry: regClean,
            delegateExecutor: execdClient,
            env: runnerEnv,
          });
          assert.equal(sumClean.status, 'failed');
          assert.equal(sumClean.reason, 'delegate_rate_limited_429:agy');
          const argvs = readRecordedArgvs();
          assert.equal(argvs.length, beforeSpawns + 1);
          const spawned = argvs[argvs.length - 1]!;
          assert.ok(spawned.includes('-c') && spawned.includes('model=claude-opus-5-5-high'));
          assert.ok(!spawned.includes('gemini-4-neon'), 'must NOT append worker --model gemini-4-neon alongside -c model=...');
          assert.equal(regClean.observeSnapshots('agy', Date.now(), 'claude')[0]!.state, 'cooldown');
          assert.equal(regClean.observeSnapshots('agy', Date.now(), 'gemini')[0]!.state, 'active');
          assert.equal(regClean.observeSnapshots('agy', Date.now(), 'gpt')[0]!.state, 'active');
        },
      );

      // Case 3: Same-family duplicates (`claude-sonnet-4-5` + `claude-opus-5-5-high`) stay in `claude` family
      await withDaemonArgs(
        'same-family-dup',
        ['--input-format', 'stream-json', '--output-format', 'stream-json', '--model', 'claude-sonnet-4-5', '--model', 'claude-opus-5-5-high'],
        async (execdClient) => {
          const beforeSpawns = readRecordedArgvs().length;
          const regClaudeCd = new RuntimeRegistry({ profiles: singleProfile, policy: new DefaultFirstEnabledPolicy(), env: {} });
          regClaudeCd.recordRateLimit429('agy-01', { modelFamily: 'claude', retryAfterMs: 120_000, nowMs: Date.now() });
          await bClient.request({ op: 'actor.resume', actorId: 'w-bare' });
          const sumBlocked = await runTurnLoop({
            actorId: 'w-bare',
            sessionId: 's-r4-samefam-cd',
            dbPath,
            socketPath: kernelSock,
            tracesDir,
            existingClient: bClient,
            existingStore: store,
            runtimeRegistry: regClaudeCd,
            delegateExecutor: execdClient,
            env: runnerEnv,
          });
          assert.equal(sumBlocked.status, 'failed');
          assert.equal(sumBlocked.reason, 'delegate_rate_limited_429:agy');
          assert.equal(readRecordedArgvs().length, beforeSpawns, 'same-family duplicate Claude flags MUST respect Claude cooldown');

          const regClean = new RuntimeRegistry({ profiles: singleProfile, policy: new DefaultFirstEnabledPolicy(), env: {} });
          await bClient.request({ op: 'actor.resume', actorId: 'w-bare' });
          const sumClean = await runTurnLoop({
            actorId: 'w-bare',
            sessionId: 's-r4-samefam-clean',
            dbPath,
            socketPath: kernelSock,
            tracesDir,
            existingClient: bClient,
            existingStore: store,
            runtimeRegistry: regClean,
            delegateExecutor: execdClient,
            env: runnerEnv,
          });
          assert.equal(sumClean.status, 'failed');
          assert.equal(sumClean.reason, 'delegate_rate_limited_429:agy');
          assert.equal(readRecordedArgvs().length, beforeSpawns + 1, 'same-family duplicate Claude flags must pass expectedEffectiveModel guard');
          assert.equal(regClean.observeSnapshots('agy', Date.now(), 'claude')[0]!.state, 'cooldown');
          assert.equal(regClean.observeSnapshots('agy', Date.now(), 'gemini')[0]!.state, 'active');
          assert.equal(regClean.observeSnapshots('agy', Date.now(), 'gpt')[0]!.state, 'active');
        },
      );

      // Case 4: Unhandled flag syntaxes (`--config=model=...`, `-c=model=...`, `-cmodel=...`, `-m<val>`)
      const extraSyntaxes: Array<[string, string[]]> = [
        ['config-eq', ['--input-format', 'stream-json', '--output-format', 'stream-json', '--config=model=claude-opus-5-5-high']],
        ['c-eq', ['--input-format', 'stream-json', '--output-format', 'stream-json', '-c=model=claude-opus-5-5-high']],
        ['c-attached', ['--input-format', 'stream-json', '--output-format', 'stream-json', '-cmodel=claude-opus-5-5-high']],
        ['m-attached', ['--input-format', 'stream-json', '--output-format', 'stream-json', '-mclaude-opus-5-5-high']],
      ];
      for (const [tag, daemonArgs] of extraSyntaxes) {
        await withDaemonArgs(tag, daemonArgs, async (execdClient) => {
          const beforeSpawns = readRecordedArgvs().length;
          // Pre-cooled Claude MUST block with 0 spawns
          const regClaudeCd = new RuntimeRegistry({ profiles: singleProfile, policy: new DefaultFirstEnabledPolicy(), env: {} });
          regClaudeCd.recordRateLimit429('agy-01', { modelFamily: 'claude', retryAfterMs: 120_000, nowMs: Date.now() });
          await bClient.request({ op: 'actor.resume', actorId: 'w-bare' });
          const sumBlocked = await runTurnLoop({
            actorId: 'w-bare',
            sessionId: `s-r4-${tag}-cd`,
            dbPath,
            socketPath: kernelSock,
            tracesDir,
            existingClient: bClient,
            existingStore: store,
            runtimeRegistry: regClaudeCd,
            delegateExecutor: execdClient,
            env: runnerEnv,
          });
          assert.equal(sumBlocked.status, 'failed');
          assert.equal(sumBlocked.reason, 'delegate_rate_limited_429:agy');
          assert.equal(readRecordedArgvs().length, beforeSpawns, `${tag}: pre-cooled Claude MUST block spawn`);

          // Clean slot -> spawns 1 child and cools ONLY claude (persisted across registry reopen)
          const regDir = path.join(tmpDir, `reg-${tag}`);
          fs.mkdirSync(regDir, { recursive: true });
          const regClean = new RuntimeRegistry({
            profiles: singleProfile,
            policy: new DefaultFirstEnabledPolicy(),
            dataDir: regDir,
            env: {},
          });
          await bClient.request({ op: 'actor.resume', actorId: 'w-bare' });
          const sumClean = await runTurnLoop({
            actorId: 'w-bare',
            sessionId: `s-r4-${tag}-clean`,
            dbPath,
            socketPath: kernelSock,
            tracesDir,
            existingClient: bClient,
            existingStore: store,
            runtimeRegistry: regClean,
            delegateExecutor: execdClient,
            env: runnerEnv,
          });
          await regClean.flushPersistedState();
          assert.equal(sumClean.status, 'failed');
          assert.equal(sumClean.reason, 'delegate_rate_limited_429:agy');
          assert.equal(readRecordedArgvs().length, beforeSpawns + 1, `${tag}: clean slot should spawn 1 child`);

          const reopened = new RuntimeRegistry({
            profiles: singleProfile,
            policy: new DefaultFirstEnabledPolicy(),
            dataDir: regDir,
            env: {},
          });
          const checkNow = Date.now();
          assert.equal(reopened.getSnapshots('agy', checkNow, 'claude')[0]!.state, 'cooldown', `${tag}: reopened Claude must be cooldown`);
          assert.equal(reopened.getSnapshots('agy', checkNow, 'gemini')[0]!.state, 'active', `${tag}: reopened Gemini must remain active`);
          assert.equal(reopened.getSnapshots('agy', checkNow, 'gpt')[0]!.state, 'active', `${tag}: reopened GPT must remain active`);
        });
      }
    } finally {
      store.close();
      await bClient.close().catch(() => {});
      await kernelServer.close();
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('17. Parses real-world AGY "Resets in 29m51s" (after prose "wait for...") and all duration variants with [30s, 4h] registry clamping', () => {
    const prodMessage =
      'transport error (ResourceExhausted, HTTP 429): 5-hour third-party usage limit reached. Switch to Gemini models or wait for your limit to reset. Resets in 29m51s. RESOURCE_EXHAUSTED (code 429)';

    // Margin in parseSlotRetryAfterMs is +15_000ms
    const expected29m51s = (29 * 60 + 51) * 1_000 + 15_000;
    assert.equal(parseSlotRetryAfterMs(prodMessage), expected29m51s);
    const classifiedProd = classifySlotFailure({ stderr: prodMessage });
    assert.equal(classifiedProd.outcome, 'rate_limit');
    assert.equal(classifiedProd.retryAfterMs, expected29m51s);

    assert.equal(parseSlotRetryAfterMs('Rate limited. Resets in 45s.'), 45 * 1_000 + 15_000);
    assert.equal(parseSlotRetryAfterMs('Rate limited. Resets in 5s.'), 5 * 1_000 + 15_000);
    assert.equal(parseSlotRetryAfterMs('Quota reached. Resets in 2h30m.'), (2 * 3600 + 30 * 60) * 1_000 + 15_000);
    assert.equal(parseSlotRetryAfterMs('Quota reached. Resets in 1h2m3s.'), (3600 + 2 * 60 + 3) * 1_000 + 15_000);
    assert.equal(parseSlotRetryAfterMs('Quota reached. Resets in 155h55m.'), (155 * 3600 + 55 * 60) * 1_000 + 15_000);
    assert.equal(parseSlotRetryAfterMs('Wait 2 times, then resets in 29m51s.'), expected29m51s);
    assert.equal(parseSlotRetryAfterMs('Please wait 5ms and retry'), null);
    assert.equal(parseSlotRetryAfterMs('Please wait 3 months'), null);

    // Verify end-to-end clamping in RuntimeRegistry.recordRateLimit429 ([30s, 4h])
    const tmpDir = makeTmpDir('leaf-i3717-resets-');
    try {
      const profiles: RuntimeProfile[] = [
        { id: 'agy-01', agentType: 'agy', enabled: true, seedHomeDir: tmpDir, upstreamProxyUrl: 'http://127.0.0.1:19943', maxConcurrency: 2, weight: 1 },
      ];
      const now = 1_760_000_000_000;
      const cases: Array<[string, number]> = [
        [prodMessage, expected29m51s],
        ['HTTP 429 Resets in 45s.', 60_000],
        ['HTTP 429 Resets in 5s.', MIN_RUNTIME_VENDOR_RETRY_AFTER_MS], // 5s + 15s = 20s -> clamped up to 30s
        ['HTTP 429 Resets in 2h30m.', (2 * 3600 + 30 * 60) * 1_000 + 15_000],
        ['HTTP 429 Resets in 1h2m3s.', (3600 + 2 * 60 + 3) * 1_000 + 15_000],
        ['HTTP 429 Resets in 155h55m.', MAX_RUNTIME_VENDOR_RETRY_AFTER_MS], // 155h55m -> clamped down to 4h
      ];
      for (const [msg, expectedMs] of cases) {
        const reg = new RuntimeRegistry({ profiles, policy: new DefaultFirstEnabledPolicy(), env: {} });
        const c = classifySlotFailure({ stderr: msg });
        assert.equal(c.outcome, 'rate_limit');
        const res = reg.recordRateLimit429('agy-01', { retryAfterMs: c.retryAfterMs, modelFamily: 'claude', nowMs: now });
        assert.equal(res.cooldownUntil - now, expectedMs, `cooldown mismatch for: ${msg}`);
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('18. Persists additive pools metadata in runtime-state.json so read-only SSOT readers see healthy siblings and cooldownByFamily accurately', async () => {
    const tmpDir = makeTmpDir('leaf-i3717-ssot-pools-');
    try {
      const profiles = makeFourAgyProfiles(tmpDir).slice(0, 2);
      const now = cstMs('2026-12-18T11:30:00');
      const reg = new RuntimeRegistry({ profiles, dataDir: tmpDir, now: () => now });

      // Only agy-01 hits a Claude 429; agy-02 is untouched and never appears in `runtimes`
      const rl1 = reg.recordRateLimit429('agy-01', { retryAfterMs: 60_000, modelFamily: 'claude', nowMs: now });
      await reg.flushPersistedState();

      const snap1 = readRuntimeStateSnapshotSync({ dataDir: tmpDir, nowMs: now });
      assert.equal(snap1.present, true);
      assert.equal(snap1.hasExplicitPools, true);
      assert.deepEqual(snap1.pools.get('agy')?.map((s) => s.id), ['agy-01', 'agy-02']);
      assert.equal(evaluateActorRuntimePoolCooldown(snap1, 'delegate:agy/claude-opus-5-5-high', now), null);
      assert.equal(getEarliestRuntimePoolRetryAt(snap1, now), null);

      // Now agy-02 ALSO hits a Claude 429 -> Claude is all-cooldown, Gemini remains healthy!
      reg.recordRateLimit429('agy-02', { retryAfterMs: 120_000, modelFamily: 'claude', nowMs: now });
      await reg.flushPersistedState();

      const snap2 = readRuntimeStateSnapshotSync({ dataDir: tmpDir, nowMs: now });
      const claudeProj = evaluateActorRuntimePoolCooldown(snap2, 'delegate:agy/claude-opus-5-5-high', now);
      assert.equal(claudeProj?.retryAt, rl1.cooldownUntil);
      assert.equal(claudeProj?.reason, 'all_cooldown:claude');
      assert.equal(evaluateActorRuntimePoolCooldown(snap2, 'delegate:agy/gemini-4-neon', now), null);
      assert.equal(getEarliestRuntimePoolRetryAt(snap2, now), rl1.cooldownUntil);

      // Once rl1 expires, read-only projection recovers automatically without requiring another disk write
      assert.equal(evaluateActorRuntimePoolCooldown(snap2, 'delegate:agy/claude-opus-5-5-high', rl1.cooldownUntil), null);
      assert.equal(getEarliestRuntimePoolRetryAt(snap2, rl1.cooldownUntil), null);

      // Disabling an entire pool removes that pool key from runtime-state.json; disabling ALL pools writes explicit `"pools": {}`
      const codexSeed = path.join(tmpDir, 'codex-seed');
      fs.mkdirSync(codexSeed, { recursive: true });
      const codexProfile: RuntimeProfile = {
        id: 'codex-01',
        agentType: 'codex',
        enabled: true,
        seedHomeDir: codexSeed,
        upstreamProxyUrl: 'http://127.0.0.1:19945',
        maxConcurrency: 2,
        weight: 1,
      };
      const mixedReg = new RuntimeRegistry({
        profiles: [profiles[0]!, codexProfile],
        dataDir: tmpDir,
        now: () => now,
      });
      mixedReg.recordRateLimit429('codex-01', { retryAfterMs: 90_000, modelFamily: 'gpt', nowMs: now });
      mixedReg.recordAccountFatal403('codex-01', { reason: '403 suspended', errorCode: 'ACCOUNT_FATAL_403', nowMs: now });
      await mixedReg.flushPersistedState();

      // Now disable codex-01 completely while keeping agy-01 enabled
      const codexDisabledReg = new RuntimeRegistry({
        profiles: [profiles[0]!, { ...codexProfile, enabled: false }],
        dataDir: tmpDir,
        now: () => now + 1_000,
      });
      codexDisabledReg.recordRateLimit429('agy-01', { retryAfterMs: 60_000, modelFamily: 'claude', nowMs: now + 1_000 });
      await codexDisabledReg.flushPersistedState();

      const diskAfterCodexDisabled = JSON.parse(fs.readFileSync(path.join(tmpDir, 'runtime-state.json'), 'utf8')) as {
        pools?: Record<string, string[]>;
      };
      assert.deepEqual(diskAfterCodexDisabled.pools, { agy: ['agy-01'] }, 'disabled codex pool must be deleted from runtime-state.json pools');
      const snapCodexDisabled = readRuntimeStateSnapshotSync({ dataDir: tmpDir, nowMs: now + 1_000 });
      assert.equal(snapCodexDisabled.hasExplicitPools, true);
      assert.equal(snapCodexDisabled.pools.has('codex'), false, 'disabled codex-01 and its 403 sentinel must not remain in snapshot.pools');
      assert.deepEqual(snapCodexDisabled.pools.get('agy')?.map((s) => s.id), ['agy-01']);

      // Now disable ALL pools (both agy-01 and codex-01 disabled) -> must write explicit `"pools": {}` so retired accounts & 403 sentinels never resurrect
      const allDisabledReg = new RuntimeRegistry({
        profiles: [
          { ...profiles[0]!, enabled: false },
          { ...codexProfile, enabled: false },
        ],
        dataDir: tmpDir,
        now: () => now + 2_000,
      });
      allDisabledReg.recordRateLimit429('agy-01', { retryAfterMs: 60_000, modelFamily: 'claude', nowMs: now + 2_000 });
      await allDisabledReg.flushPersistedState();

      const diskAllDisabled = JSON.parse(fs.readFileSync(path.join(tmpDir, 'runtime-state.json'), 'utf8')) as {
        pools?: Record<string, string[]>;
      };
      assert.deepEqual(diskAllDisabled.pools, {}, 'disabling all pools must serialize explicit empty pools:{}');
      const snapAllDisabled = readRuntimeStateSnapshotSync({ dataDir: tmpDir, nowMs: now + 2_000 });
      assert.equal(snapAllDisabled.present, true);
      assert.equal(snapAllDisabled.hasExplicitPools, true);
      assert.equal(snapAllDisabled.pools.size, 0, 'all-disabled pools:{} must exclude all retired runtimes and 403 sentinels');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});


describe('Runner execution safety fixes', () => {
  const dirs: string[] = [];

  function makeTmpDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    dirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const d of dirs.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it('only pre-dispatch disconnects or read-only/idempotent tools are auto-replayable', () => {
    // Non-idempotent tools with outcome='unknown' (dispatched, socket closed mid-RPC) -> NEVER auto-replay
    for (const tool of ['bash', 'edit', 'write', 'post']) {
      assert.equal(
        canAutoReplayExecdDisconnect(
          {
            isError: true,
            text: 'Execd socket closed\nExecution outcome unknown',
            meta: { assistantId: 'a1', callId: 'c1', tool, outcome: 'unknown', execdDisconnected: true },
          },
          tool,
        ),
        false,
        `${tool} with unknown outcome must NOT be auto-replayed`,
      );
    }

    // Idempotent read tool with outcome='unknown' -> safe to auto-replay
    assert.equal(
      canAutoReplayExecdDisconnect(
        {
          isError: true,
          text: 'Execd socket closed',
          meta: { assistantId: 'a1', callId: 'c1', tool: 'read', outcome: 'unknown', execdDisconnected: true },
        },
        'read',
      ),
      true,
    );

    // Non-idempotent bash proven notDispatched (CONNECTION_FAILED / ENOENT before send) -> safe to auto-replay
      assert.equal(
        canAutoReplayExecdDisconnect(
          {
            isError: true,
            text: 'Failed to connect to leaf-execd at "/tmp/execd.sock": connect ENOENT',
            meta: {
              assistantId: 'a1',
              callId: 'c1',
              tool: 'bash',
              outcome: 'error',
              execdDisconnected: true,
              notDispatched: true,
            },
          },
          'bash',
        ),
        true,
      );

      // Nit #2: Executed bash command that printed "Failed to connect to leaf-execd" and exited non-zero
      // MUST NOT be misclassified as not-dispatched or auto-replayed!
      const executedBashMatchingText = {
        isError: true,
        text: 'Failed to connect to leaf-execd at "/tmp/execd.sock": connect ENOENT',
        meta: {
          assistantId: 'a1',
          callId: 'c2',
          tool: 'bash',
          outcome: 'error' as const,
          exitCode: 1,
        },
      };
      assert.equal(isNotDispatchedExecdOutcome(executedBashMatchingText), false);
      assert.equal(canAutoReplayExecdDisconnect(executedBashMatchingText, 'bash'), false);
  });

  it('quarantines auth-expired slot BEFORE release() and BEFORE await evictSession() so concurrent turns cannot acquire dead slot', async () => {
    const tmpDir = makeTmpDir('leaf-i3711-p15-quarantine-');
    const kernel = await startKernel({
      stateDbPath: path.join(tmpDir, 'state.db'),
      tracesDir: path.join(tmpDir, 'traces'),
      socketPath: path.join(tmpDir, 'kernel.sock'),
      groupCommitMs: 2,
    });
    const admin = new BoundaryClient(kernel.config.socketPath);
    await admin.connect();
    const ro = new ReadOnlyLocalStore({ dbPath: kernel.config.stateDbPath, tracesDir: kernel.config.tracesDir });

    const seedA = path.join(tmpDir, 'seed-a');
    const seedB = path.join(tmpDir, 'seed-b');
    fs.mkdirSync(seedA, { recursive: true });
    fs.mkdirSync(seedB, { recursive: true });

    const profiles: RuntimeProfile[] = [
      { id: 'slot-a', agentType: 'agy', enabled: true, seedHomeDir: seedA, upstreamProxyUrl: 'http://127.0.0.1:19801', maxConcurrency: 1, weight: 1 },
      { id: 'slot-b', agentType: 'agy', enabled: true, seedHomeDir: seedB, upstreamProxyUrl: 'http://127.0.0.1:19802', maxConcurrency: 1, weight: 1 },
    ];
    const registry = new RuntimeRegistry({
      profiles,
      policy: new DefaultFirstEnabledPolicy(),
    });

    // Observe synchronous 'released' event AND async evictSession() window: slot-a MUST already be quarantined!
    let slotStateAtRelease: string | null = null;
    let concurrentAcquireDuringEvict: string | null = null;
    const hibernatedSlots: string[] = [];
    registry.onStateChange((ev) => {
      if (ev.kind === 'released' && ev.runtimeId === 'slot-a' && slotStateAtRelease === null) {
        slotStateAtRelease = registry.getSnapshots('agy').find((s) => s.profile.id === 'slot-a')?.state ?? null;
      }
    });

    const lifecycle = new PersistentWorkerLifecycleManager();
    lifecycle.hibernateIdleSlotSessions = async (id) => { hibernatedSlots.push(id); return []; };
    const evictSession = lifecycle.evictSession.bind(lifecycle);
    lifecycle.evictSession = async (...args) => {
      await new Promise((r) => setTimeout(r, 25));
      const probeAcq = registry.acquire({
        agentType: 'agy',
        actorId: 'concurrent-bystander',
        actorKind: 'worker',
        priorRuntimeId: null,
        priorSessionId: null,
        priorLastTurnAtMs: null,
        priorCompacted: false,
        nowMs: Date.now(),
      });
      if (probeAcq.ok) {
        concurrentAcquireDuringEvict = probeAcq.lease.runtime.id;
        probeAcq.lease.release();
      } else {
        concurrentAcquireDuringEvict = `denied:${probeAcq.reason}`;
      }
      return evictSession(...args);
    };

    try {
      await admin.upsertActor({
        id: 'w-auth-race',
        kind: 'worker',
        name: 'AuthRaceWorker',
        model: 'gemini-4-neon',
        workDir: tmpDir,
        budgetCents: 500,
      });
      await admin.postInbox({
        targetActorId: 'w-auth-race',
        senderId: 'user',
        kind: 'message',
        payload: { text: 'trigger auth failover' },
      });
      const lock = await admin.acquireTurn('w-auth-race', 'turn-auth-race');
      assert.equal(lock.ok, true);
      const actor = ro.actors.get('w-auth-race')!;
      const peekedInbox = ro.inbox.peek('w-auth-race', 10);

      let attempt = 0;
      const executor = async (req: AgyCliExecRequest) => {
        attempt += 1;
        if (attempt === 1) {
          return {
            exitCode: 1,
            stdout: '',
            stderr: "Error: authentication required. Run 'agy' to log in, then retry.",
            timedOut: false,
            aborted: false,
            durationMs: 10,
          };
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({ event: 'result', result: { conversation_id: 'sid-b', response: `ok on ${req.env?.HOME ?? 'b'}` } }),
          stderr: '',
          timedOut: false,
          aborted: false,
          durationMs: 10,
        };
      };

      const summary = await runAgyCliTurn({
        actor,
        peekedInbox,
        store: ro,
        client: admin,
        tracesDir: kernel.config.tracesDir,
        sessionId: 'sess-auth-race',
        turnId: 'turn-auth-race',
        leaseEpoch: lock.ok ? lock.leaseEpoch : undefined,
        reserveCents: 10,
        committedSeq: 0,
        sealedCalls: 0,
        readTraceBodies: {},
        turnAbort: new AbortController(),
        getInterrupted: () => ({ interrupted: false }),
        live: new LiveEventPublisher(admin, actor.id, 'turn-auth-race'),
        runtimeRegistry: registry,
        workerLifecycle: lifecycle,
        executor,
        runtimeMode: 'agy-cli',
        env: {},
      });

      assert.equal(summary.status, 'completed');
      assert.equal(slotStateAtRelease, 'auth_required', 'slot-a MUST already be auth_required before release() fires');
      assert.equal(concurrentAcquireDuringEvict, 'slot-b', 'concurrent acquire during evictSession() MUST NOT re-acquire dead slot-a');
      assert.deepEqual(hibernatedSlots, ['slot-a']);
      await admin.releaseTurn('w-auth-race', 'turn-auth-race', lock.ok ? lock.leaseEpoch : undefined);
    } finally {
      await lifecycle.shutdown();
      ro.close();
      await admin.close();
      await kernel.stop();
    }
  });

  it('monotonic healthGen prevents same-millisecond pre-fault lease recordSuccess from clearing newer quarantine or 429', () => {
    const tmpDir = makeTmpDir('leaf-i3711-p15-gen-');
    const seedA = path.join(tmpDir, 'seed-a');
    fs.mkdirSync(seedA, { recursive: true });
    const sameMs = 1_760_000_000_000;
    const registry = new RuntimeRegistry({
      profiles: [{ id: 'rt-a', agentType: 'agy', enabled: true, seedHomeDir: seedA, maxConcurrency: 4, weight: 1 }],
      policy: new DefaultFirstEnabledPolicy(),
      now: () => sameMs,
    });

    // 1) Auth quarantine same-ms race
    const leaseBeforeAuth = registry.acquire({
      agentType: 'agy', actorId: 'a1', priorRuntimeId: null, priorSessionId: null,
      priorLastTurnAtMs: null, priorCompacted: false, nowMs: sameMs,
    });
    assert.equal(leaseBeforeAuth.ok, true);
    if (!leaseBeforeAuth.ok) return;

    registry.recordAuthExpired('rt-a', { reason: 'auth expired', nowMs: sameMs });
    registry.recordSuccess('rt-a', sameMs, leaseBeforeAuth.lease.acquiredAt, leaseBeforeAuth.lease.healthGeneration);
    assert.equal(
      registry.getSnapshots('agy', sameMs)[0]!.state,
      'auth_required',
      'same-ms completion of pre-quarantine lease MUST NOT clear newer auth quarantine',
    );
    leaseBeforeAuth.lease.release();

    // Clear auth, test 429 same-ms race
    registry.clearAuthQuarantine('rt-a', sameMs);
    const leaseBefore429 = registry.acquire({
      agentType: 'agy', actorId: 'a2', priorRuntimeId: null, priorSessionId: null,
      priorLastTurnAtMs: null, priorCompacted: false, nowMs: sameMs,
    });
    assert.equal(leaseBefore429.ok, true);
    if (!leaseBefore429.ok) return;

    registry.recordRateLimit429('rt-a', { retryAfterMs: 60_000, nowMs: sameMs });
    registry.recordSuccess('rt-a', sameMs, leaseBefore429.lease.acquiredAt, leaseBefore429.lease.healthGeneration);
    assert.equal(
      registry.getSnapshots('agy', sameMs)[0]!.state,
      'cooldown',
      'same-ms completion of pre-429 lease MUST NOT clear newer 429 cooldown',
    );
    leaseBefore429.lease.release();
  });

  it('auto-clears auth_required when authQuarantineSeedMtimeMs was null and fresh credential file appears', () => {
    const tmpDir = makeTmpDir('leaf-i3705-null-mtime-');
    const dataDir = path.join(tmpDir, 'data');
    const seedDir = path.join(tmpDir, 'seed-null');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(seedDir, { recursive: true });

    const quarantinedAt = Date.now() - 10_000;
    const quarantinedUntil = quarantinedAt + 4 * 3600_000;
    // Persist quarantined state with authQuarantineSeedMtimeMs: null (e.g. credential file / path missing at quarantine time)
    fs.writeFileSync(
      path.join(dataDir, 'runtime-state.json'),
      JSON.stringify({
        version: 1,
        updatedAt: quarantinedAt,
        runtimes: {
          'slot-null': {
            cooldownUntil: null,
            consecutive429s: 0,
            lastUsedAt: quarantinedAt,
            last429At: null,
            authQuarantinedAt: quarantinedAt,
            authQuarantinedUntil: quarantinedUntil,
            authQuarantineReason: 'auth required',
            authQuarantineErrorCode: 'AUTH_REQUIRED',
            authQuarantineSeedMtimeMs: null,
            lastAuthAlertAt: quarantinedAt,
          },
        },
      }),
    );

    const events: string[] = [];
    const registry = new RuntimeRegistry({
      dataDir,
      profiles: [
        {
          id: 'slot-null',
          agentType: 'agy',
          enabled: true,
          seedHomeDir: seedDir,
          credentialSyncPaths: ['.cfg/token.json'],
          maxConcurrency: 2,
          weight: 1,
        },
      ],
      policy: new DefaultFirstEnabledPolicy(),
      onStateChange: (ev) => events.push(ev.kind),
    });

    // Before credential file exists -> stays quarantined
    assert.equal(registry.getSnapshots('agy')[0]!.state, 'auth_required');

    // Stale file older than quarantinedAt -> MUST stay quarantined
    fs.mkdirSync(path.join(seedDir, '.cfg'), { recursive: true });
    const credPath = path.join(seedDir, '.cfg', 'token.json');
    fs.writeFileSync(credPath, '{"stale":true}');
    const olderSec = Math.floor((quarantinedAt - 5_000) / 1000);
    fs.utimesSync(credPath, olderSec, olderSec);
    assert.equal(registry.getSnapshots('agy')[0]!.state, 'auth_required', 'stale pre-quarantine file must not clear quarantine');

    // Newly written/updated credential file (mtime > quarantinedAt) -> immediately auto-clears!
    const freshSec = Math.floor((Date.now() + 2_000) / 1000);
    fs.writeFileSync(credPath, '{"fresh":true}');
    fs.utimesSync(credPath, freshSec, freshSec);
    assert.equal(registry.getSnapshots('agy')[0]!.state, 'active', 'fresh credential file must auto-clear null-baseline quarantine');
    assert.ok(events.includes('auth_quarantine_cleared'));
  });

  it('flushPersistedState() loops until queued follow-up writes finish draining to disk', async () => {
    const tmpDir = makeTmpDir('leaf-i3711-flush-drain-');
    const dataDir = path.join(tmpDir, 'data');
    const seedA = path.join(tmpDir, 'seed-a');
    const seedB = path.join(tmpDir, 'seed-b');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(seedA, { recursive: true });
    fs.mkdirSync(seedB, { recursive: true });

    const now = Date.now();
    const registry = new RuntimeRegistry({
      dataDir,
      profiles: [
        { id: 'rt-a', agentType: 'agy', enabled: true, seedHomeDir: seedA, upstreamProxyUrl: 'http://127.0.0.1:19811', maxConcurrency: 2, weight: 1 },
        { id: 'rt-b', agentType: 'agy', enabled: true, seedHomeDir: seedB, upstreamProxyUrl: 'http://127.0.0.1:19812', maxConcurrency: 2, weight: 1 },
      ],
      policy: new DefaultFirstEnabledPolicy(),
      now: () => now,
    });

    // Enqueue 2 rapid writes: first starts persistInFlight, second sets pendingPersist=true
    registry.recordRateLimit429('rt-a', { retryAfterMs: 60_000, nowMs: now });
    registry.recordRateLimit429('rt-b', { retryAfterMs: 90_000, nowMs: now + 1 });

    // Single flushPersistedState() MUST NOT return until pass 2 (rt-b) is also flushed to disk!
    await registry.flushPersistedState();

    const disk = JSON.parse(fs.readFileSync(path.join(dataDir, 'runtime-state.json'), 'utf8')) as {
      runtimes: Record<string, { consecutive429s: number; cooldownUntil: number | null }>;
    };
    assert.equal(disk.runtimes['rt-a']?.consecutive429s, 1);
    assert.equal(disk.runtimes['rt-b']?.consecutive429s, 1, 'queued second write (rt-b) must be on disk when flushPersistedState() resolves');
    assert.ok((disk.runtimes['rt-b']?.cooldownUntil ?? 0) > now);
  });

  it('cross-CLI hostMaxConcurrency cap blocks codex when agy fills the host cap', () => {
    const tmpDir = makeTmpDir('leaf-i3711-host-cap-');
    const seedAgy = path.join(tmpDir, 'seed-agy');
    const seedCodex = path.join(tmpDir, 'seed-codex');
    fs.mkdirSync(seedAgy, { recursive: true });
    fs.mkdirSync(seedCodex, { recursive: true });

    const now = cstMs('2026-12-16T12:00:00');
    const policy = new ScheduleWindowRotationPolicy(makeAllDaySchedule(['agy-1', 'codex-1'], 2));
    const registry = new RuntimeRegistry({
      profiles: [
        { id: 'agy-1', agentType: 'agy', enabled: true, seedHomeDir: seedAgy, maxConcurrency: 4, weight: 1 },
        { id: 'codex-1', agentType: 'codex', enabled: true, seedHomeDir: seedCodex, maxConcurrency: 4, weight: 1 },
      ],
      policy,
      now: () => now,
    });

    const l1 = registry.acquire({
      agentType: 'agy', actorId: 'w1', priorRuntimeId: null, priorSessionId: null,
      priorLastTurnAtMs: null, priorCompacted: false, nowMs: now,
    });
    const l2 = registry.acquire({
      agentType: 'agy', actorId: 'w2', priorRuntimeId: null, priorSessionId: null,
      priorLastTurnAtMs: null, priorCompacted: false, nowMs: now,
    });
    assert.equal(l1.ok, true);
    assert.equal(l2.ok, true);
    assert.equal(registry.getTotalInFlight(), 2);

    // Host cap=2 is now full from agy -> codex MUST be denied with all_at_capacity!
    const codexBlocked = registry.acquire({
      agentType: 'codex', actorId: 'w3', priorRuntimeId: null, priorSessionId: null,
      priorLastTurnAtMs: null, priorCompacted: false, nowMs: now,
    });
    assert.equal(codexBlocked.ok, false);
    if (!codexBlocked.ok) {
      assert.equal(codexBlocked.reason, 'all_at_capacity');
    }

    // Aggregate capabilities for codex must also report availableConcurrency === 0
    const codexCap = registry.getAggregateCapabilities(now).find((c) => c.agentType === 'codex')!;
    assert.equal(codexCap.availableConcurrency, 0);

    // Releasing 1 agy lease frees 1 host slot for codex
    if (l1.ok) l1.lease.release();
    const codexAllowed = registry.acquire({
      agentType: 'codex', actorId: 'w3', priorRuntimeId: null, priorSessionId: null,
      priorLastTurnAtMs: null, priorCompacted: false, nowMs: now,
    });
    assert.equal(codexAllowed.ok, true);
    if (l2.ok) l2.lease.release();
    if (codexAllowed.ok) codexAllowed.lease.release();
  });

  it('protected worker on saturated ACTIVE slot returns all_at_capacity instead of failover-migrating to another runtime', () => {
    const tmpDir = makeTmpDir('leaf-i3711-protected-order-');
    const seedA = path.join(tmpDir, 'seed-a');
    const seedB = path.join(tmpDir, 'seed-b');
    fs.mkdirSync(seedA, { recursive: true });
    fs.mkdirSync(seedB, { recursive: true });

    const now = cstMs('2026-12-16T12:00:00');
    const policy = new ScheduleWindowRotationPolicy(makeAllDaySchedule(['rt-a', 'rt-b'], 8));
    const registry = new RuntimeRegistry({
      profiles: [
        { id: 'rt-a', agentType: 'agy', enabled: true, seedHomeDir: seedA, upstreamProxyUrl: 'http://127.0.0.1:19821', maxConcurrency: 1, weight: 1 },
        { id: 'rt-b', agentType: 'agy', enabled: true, seedHomeDir: seedB, upstreamProxyUrl: 'http://127.0.0.1:19822', maxConcurrency: 4, weight: 1 },
      ],
      policy,
      now: () => now,
    });

    // Saturate ACTIVE slot rt-a (cap=1) while rt-b still has 4 free slots
    const filler = registry.acquire({
      agentType: 'agy', actorId: 'filler', priorRuntimeId: 'rt-a', priorSessionId: 's-fill',
      priorLastTurnAtMs: now, priorCompacted: false, nowMs: now,
    });
    assert.equal(filler.ok, true);
    if (!filler.ok) return;
    assert.equal(filler.lease.runtime.id, 'rt-a');

    // Protected worker (activeBackgroundTasks > 0) with priorRuntimeId='rt-a' MUST NOT migrate to rt-b!
    const protectedAcq = registry.acquire({
      agentType: 'agy', actorId: 'w-protected', actorKind: 'worker',
      priorRuntimeId: 'rt-a', priorSessionId: 's-prot', priorLastTurnAtMs: now, priorCompacted: false,
      activeBackgroundTasks: 1, workerLifecycleState: 'waiting_background', nowMs: now,
    });
    assert.equal(protectedAcq.ok, false);
    if (!protectedAcq.ok) {
      assert.equal(protectedAcq.reason, 'all_at_capacity');
    }

    // Unprotected worker with priorRuntimeId='rt-a' DOES failover to rt-b
    const normalAcq = registry.acquire({
      agentType: 'agy', actorId: 'w-normal', actorKind: 'worker',
      priorRuntimeId: 'rt-a', priorSessionId: 's-norm', priorLastTurnAtMs: now, priorCompacted: false,
      activeBackgroundTasks: 0, nowMs: now,
    });
    assert.equal(normalAcq.ok, true);
    if (normalAcq.ok) {
      assert.equal(normalAcq.lease.runtime.id, 'rt-b');
      assert.equal(normalAcq.lease.reason, 'failover_capacity');
      normalAcq.lease.release();
    }
    filler.lease.release();
  });

  it('Late-interrupt turnId filter: ignores stale interrupts carrying an older turnId while honoring active turnId', async () => {
    const tmpDir = makeTmpDir('leaf-i3711-turnid-filter-');
    const kernel = await startKernel({
      stateDbPath: path.join(tmpDir, 'state.db'),
      tracesDir: path.join(tmpDir, 'traces'),
      socketPath: path.join(tmpDir, 'kernel.sock'),
      groupCommitMs: 2,
    });
    const admin = new BoundaryClient(kernel.config.socketPath);
    await admin.connect();
    const sharedClient = new BoundaryClient(kernel.config.socketPath);
    await sharedClient.connect();
    const ro = new ReadOnlyLocalStore({ dbPath: kernel.config.stateDbPath, tracesDir: kernel.config.tracesDir });

    try {
      await admin.upsertActor({
        id: 'w-int',
        kind: 'worker',
        name: 'IntFilterWorker',
        model: 'openai/gpt-5.4',
        budgetCents: 500,
      });
      await admin.postInbox({
        targetActorId: 'w-int',
        senderId: 'user',
        kind: 'message',
        payload: { text: 'complete despite stale interrupt' },
      });

      const emitNotify = (notify: Record<string, unknown>) => {
        const handlers = (sharedClient as unknown as { notifyHandlers: Set<(n: Record<string, unknown>) => void> }).notifyHandlers;
        for (const h of handlers) h(notify);
      };

      const provider1: ModelProvider = {
        kind: 'mock',
        async generate(_req, signal) {
          // Deliver a stale immediate interrupt from an OLDER turn on the reused connection
          emitNotify({
            event: 'interrupt',
            actorId: 'w-int',
            reason: 'inbox_interrupt',
            payload: { actorId: 'w-int', turnId: 'turn:stale-previous', reason: 'inbox_interrupt', mode: 'immediate' },
          });
          await new Promise((r) => setTimeout(r, 20));
          assert.equal(signal?.aborted, false, 'stale turnId interrupt MUST NOT abort active turn');
          return { text: 'survived stale interrupt', toolCalls: [], usage: { inputTokens: 20, outputTokens: 10, costCents: 1 }, stopReason: 'stop' };
        },
      };

      const summary1 = await runTurnLoop({
        dbPath: kernel.config.stateDbPath,
        tracesDir: kernel.config.tracesDir,
        socketPath: kernel.config.socketPath,
        actorId: 'w-int',
        sessionId: 'sess-int-1',
        turnId: 'turn:active-new',
        provider: provider1,
        existingClient: sharedClient,
        existingStore: ro,
      });
      assert.equal(summary1.status, 'completed');
      assert.equal(summary1.finalReplyText, 'survived stale interrupt');

      // Now verify an interrupt with the MATCHING turnId DOES abort the active turn
      await admin.postInbox({
        targetActorId: 'w-int',
        senderId: 'user',
        kind: 'message',
        payload: { text: 'abort on matching turnId' },
      });
      const provider2: ModelProvider = {
        kind: 'mock',
        async generate(_req, signal) {
          emitNotify({
            event: 'interrupt',
            actorId: 'w-int',
            reason: 'inbox_interrupt',
            payload: { actorId: 'w-int', turnId: 'turn:active-match', reason: 'inbox_interrupt', mode: 'immediate' },
          });
          await new Promise((r) => setTimeout(r, 10));
          assert.equal(signal?.aborted, true, 'matching turnId interrupt MUST abort active turn');
          throw new Error('aborted');
        },
      };
      const summary2 = await runTurnLoop({
        dbPath: kernel.config.stateDbPath,
        tracesDir: kernel.config.tracesDir,
        socketPath: kernel.config.socketPath,
        actorId: 'w-int',
        sessionId: 'sess-int-2',
        turnId: 'turn:active-match',
        provider: provider2,
        existingClient: sharedClient,
        existingStore: ro,
      });
      assert.equal(summary2.status, 'interrupted');
      assert.equal(summary2.reason, 'inbox_interrupt');
    } finally {
      ro.close();
      await sharedClient.close();
      await admin.close();
      await kernel.stop();
    }
  });

  it('accounts for auto-compact summarizer usage & cost on both normal completion and post-compact failure', async () => {
    const tmpDir = makeTmpDir('leaf-i3711-p14-compact-usage-');
    const kernel = await startKernel({
      stateDbPath: path.join(tmpDir, 'state.db'),
      tracesDir: path.join(tmpDir, 'traces'),
      socketPath: path.join(tmpDir, 'kernel.sock'),
      groupCommitMs: 2,
    });
    const admin = new BoundaryClient(kernel.config.socketPath);
    await admin.connect();
    const ro = new ReadOnlyLocalStore({ dbPath: kernel.config.stateDbPath, tracesDir: kernel.config.tracesDir });

    try {
      // Case A: Auto-compact summarizer succeeds (cost=4c) -> main call succeeds (cost=2c) -> total spent=6c
      await admin.upsertActor({
        id: 'w-compact-ok',
        kind: 'worker',
        name: 'CompactOk',
        model: 'openai/gpt-5.4',
        budgetCents: 500,
      });
      await admin.postInbox({
        targetActorId: 'w-compact-ok',
        senderId: 'user',
        kind: 'message',
        payload: { text: 'Trigger reactive auto-compact then complete' },
      });

      let callsA = 0;
      const providerA: ModelProvider = {
        kind: 'mock',
        async generate(req) {
          callsA += 1;
          if (callsA === 1) {
            throw new ProviderHttpError({ provider: 'mock', status: 400, body: 'context_length_exceeded' });
          }
          if (req.toolChoice === 'none') {
            return {
              text: 'Concise compact summary',
              toolCalls: [],
              usage: { inputTokens: 800, uncachedInputTokens: 600, outputTokens: 120, cacheReadTokens: 200, costCents: 4 },
              stopReason: 'stop',
            };
          }
          return {
            text: 'Final answer after compact',
            toolCalls: [],
            usage: { inputTokens: 300, uncachedInputTokens: 300, outputTokens: 50, costCents: 2 },
            stopReason: 'stop',
          };
        },
      };

      const sumA = await runTurnLoop({
        dbPath: kernel.config.stateDbPath,
        tracesDir: kernel.config.tracesDir,
        socketPath: kernel.config.socketPath,
        actorId: 'w-compact-ok',
        sessionId: 'sess-compact-ok',
        provider: providerA,
        contextWindowTokens: 50_000,
      });

      assert.equal(sumA.status, 'completed');
      assert.equal(sumA.autoCompacted, true);
      assert.equal(sumA.usage?.inputTokens, 1_100, 'turn usage must sum summarizer (800) + main (300)');
      assert.equal(sumA.usage?.outputTokens, 170, 'turn usage must sum summarizer (120) + main (50)');
      assert.equal(sumA.usage?.cacheReadTokens, 200);
      assert.equal(sumA.usage?.contextTokens, 300, 'point-in-time contextTokens must stay post-compact (300), not inflated');
      assert.equal(sumA.usage?.costCents, 6, 'turn cost must include summarizer (4c) + main (2c)');

      const actorA = ro.actors.get('w-compact-ok')!;
      assert.equal(actorA.spentCents, 6, 'actors.spent_cents must charge both summarizer and main call');
      const asstA = ro.messages.listByActor('w-compact-ok').find((m) => m.role === 'assistant')!;
      assert.equal(asstA.costCents, 6);
      assert.equal(asstA.meta?.contextTokens, 300);
      assert.equal((asstA.meta?.autoCompactUsage as { costCents?: number; inputTokens?: number; outputTokens?: number })?.costCents, 4);
      assert.equal((asstA.meta?.autoCompactUsage as { inputTokens?: number })?.inputTokens, 800);
      assert.equal((asstA.meta?.autoCompactUsage as { outputTokens?: number })?.outputTokens, 120);

      // Case B: Auto-compact summarizer succeeds (cost=5c) -> main call fails with HTTP 500 -> summarizer 5c MUST STILL be billed!
      await admin.upsertActor({
        id: 'w-compact-fail',
        kind: 'worker',
        name: 'CompactFail',
        model: 'openai/gpt-5.4',
        budgetCents: 500,
      });
      await admin.postInbox({
        targetActorId: 'w-compact-fail',
        senderId: 'user',
        kind: 'message',
        payload: { text: 'Trigger reactive auto-compact then fail main call' },
      });

      let callsB = 0;
      const providerB: ModelProvider = {
        kind: 'mock',
        async generate(req) {
          callsB += 1;
          if (callsB === 1) {
            throw new ProviderHttpError({ provider: 'mock', status: 400, body: 'context_length_exceeded' });
          }
          if (req.toolChoice === 'none') {
            return {
              text: 'Compact summary before main failure',
              toolCalls: [],
              usage: { inputTokens: 1_000, outputTokens: 200, costCents: 5 },
              stopReason: 'stop',
            };
          }
          throw new ProviderHttpError({ provider: 'mock', status: 500, body: 'upstream_boom' });
        },
      };

      const sumB = await runTurnLoop({
        dbPath: kernel.config.stateDbPath,
        tracesDir: kernel.config.tracesDir,
        socketPath: kernel.config.socketPath,
        actorId: 'w-compact-fail',
        sessionId: 'sess-compact-fail',
        provider: providerB,
        contextWindowTokens: 50_000,
      });

      assert.equal(sumB.status, 'failed');
      assert.equal(sumB.usage?.costCents, 5, 'failed turn summary must still report summarizer usage');
      assert.equal(sumB.usage?.inputTokens, 1_000);
      assert.equal(sumB.usage?.outputTokens, 200);
      const actorB = ro.actors.get('w-compact-fail')!;
      assert.equal(actorB.spentCents, 5, 'actors.spent_cents must retain summarizer 5c even when main call fails');

      // Post-compact failure cost settlement MUST NOT insert a bogus compact_usage messages_meta row
      // or pollute Gateway/Console listAgentRounds or agents-batch-ro lastMsg!
      const compactAuditMsg = ro.messages.listByActor('w-compact-fail').find((m) => m.kind === 'compact_usage');
      assert.equal(compactAuditMsg, undefined, 'must not insert synthetic compact_usage messages_meta row');
      const storeCtx = new ReadOnlyStoreContext({ dbPath: kernel.config.stateDbPath, tracesDir: kernel.config.tracesDir });
      try {
        const roundsRes = new AgentRoundsReadOnlyQueries(storeCtx).listAgentRounds('w-compact-fail', 20);
        assert.ok(
          !roundsRes.rounds.some((r) => String(r.final ?? '').includes('Auto-compact summarizer usage') || r.kind === 'compact_usage'),
          'listAgentRounds must not contain bogus compact_usage harness rounds',
        );
        const batchStats = batchLoadAgentStats(storeCtx.db, ['w-compact-fail']);
        const lastMsg = batchStats.lastMsgMap.get('w-compact-fail');
        assert.notEqual(
          lastMsg?.kind,
          'compact_usage',
          'agents-batch-ro lastMsg must not be overwritten by compact_usage',
        );
      } finally {
        storeCtx.close();
      }
    } finally {
      ro.close();
      await admin.close();
      await kernel.stop();
    }
  });

  it('oversized or barely-fitting compacted attachments roll back cleanly without shredding handoffMessage.content', async () => {
    const dir = makeTmpDir('leaf-i3711-r1-p0-');
    const kernel = await startKernel({
      stateDbPath: path.join(dir, 'state.db'),
      tracesDir: path.join(dir, 'traces'),
      socketPath: path.join(dir, 'kernel.sock'),
      groupCommitMs: 2,
    });
    const admin = new BoundaryClient(kernel.config.socketPath);
    await admin.connect();
    const ro = new ReadOnlyLocalStore({ dbPath: kernel.config.stateDbPath, tracesDir: kernel.config.tracesDir });

    try {
      // Subcase A: 12 image attachments (3,072 est. tokens) exceed a 2,000-token headroom window,
      // while the compacted text summary fits cleanly. Rolling back attachments MUST NOT shred handoff content.
      await admin.upsertActor({
        id: 'w-att-overflow',
        kind: 'worker',
        name: 'AttOverflow',
        model: 'openai/gpt-5.4',
        budgetCents: 500,
      });
      const sysPromptA = buildSystemPrompt({
        actor: ro.actors.get('w-att-overflow')!,
        model: 'openai/gpt-5.4',
        store: ro,
      });
      const baseSysA = estimateRequestTokens({
        model: 'openai/gpt-5.4',
        system: sysPromptA,
        messages: [],
        tools: [],
      });
      const anchorA = 'CRITICAL_USER_INSTRUCTION_ANCHOR_P0';
      const twelveImages = Array.from({ length: 12 }, (_, idx) => ({
        type: 'image' as const,
        mimeType: 'image/png',
        base64: Buffer.from(`img-${idx}`).toString('base64'),
      }));
      await admin.postInbox({
        targetActorId: 'w-att-overflow',
        senderId: 'user',
        kind: 'input',
        payload: {
          text: `${anchorA}: Investigate memory leak in worker pool ${'detail '.repeat(220)}`,
          attachments: twelveImages,
        },
      });

      const seenReqsA: ModelRequest[] = [];
      const providerA: ModelProvider = {
        kind: 'mock',
        async generate(req) {
          if (req.toolChoice === 'none') {
            return {
              text: `${anchorA}: Compact summary covering full investigation checklist and reproduction steps.`,
              toolCalls: [],
              usage: { inputTokens: 300, outputTokens: 40, costCents: 1 },
              stopReason: 'stop',
            };
          }
          seenReqsA.push({ ...req, messages: req.messages.map((m) => ({ ...m })) });
          return {
            text: 'Completed investigation.',
            toolCalls: [],
            usage: { inputTokens: 400, outputTokens: 30, costCents: 1 },
            stopReason: 'stop',
          };
        },
      };

      const resA = await runTurnLoop({
        dbPath: kernel.config.stateDbPath,
        tracesDir: kernel.config.tracesDir,
        socketPath: kernel.config.socketPath,
        actorId: 'w-att-overflow',
        sessionId: 'sess-att-overflow',
        provider: providerA,
        contextWindowTokens: baseSysA + 2_000,
      });

      assert.equal(resA.status, 'completed', `Expected completed, got ${resA.status} (${resA.reason})`);
      assert.equal(resA.autoCompacted, true);
      assert.equal(seenReqsA.length, 1);
      const msg0A = seenReqsA[0]!.messages[0]!;
      assert.equal(msg0A.attachments?.length ?? 0, 0, 'overflowing attachments must be omitted cleanly');
      assert.ok(
        msg0A.content.includes(anchorA),
        `handoffMessage.content must remain intact after attachment rollback (len=${msg0A.content.length}): ${msg0A.content.slice(0, 160)}`,
      );
      assert.ok(
        msg0A.content.length > 200,
        `handoffMessage.content must NOT be shredded to a ~60-char stub (got len=${msg0A.content.length})`,
      );
      assert.ok(
        msg0A.content.includes('[compacted-attachments] 12 binary attachment(s) omitted'),
        'omitted attachments must leave an explicit inline note',
      );

      // Subcase B: 4 image attachments (1,024 est. tokens) barely fit inside baseSysB + 1,024 + 56
      // with `tools: []` (so fixedTokens = baseSysB + 1,024, rawHeadroom = 56, fitBudget = 40:
      // strictly in [16, minAttachmentTextFloor=96)). Without the minTextTokens floor, fitHandoffContent
      // would crush `<compact-handoff>` down to 40 tokens and keep all 4 attachments; with the floor,
      // attachments are rejected and the full >= 96-token summary survives intact.
      await admin.upsertActor({
        id: 'w-att-floor',
        kind: 'worker',
        name: 'AttFloor',
        model: 'openai/gpt-5.4',
        budgetCents: 500,
      });
      const sysPromptB = buildSystemPrompt({
        actor: ro.actors.get('w-att-floor')!,
        model: 'openai/gpt-5.4',
        store: ro,
      });
      const baseSysB = estimateRequestTokens({
        model: 'openai/gpt-5.4',
        system: sysPromptB,
        messages: [],
        tools: [],
      });
      const anchorB = 'BARELY_FITTING_TEXT_FLOOR_ANCHOR';
      const tailAnchorB = 'BARELY_FITTING_TEXT_TAIL_ANCHOR';
      const fourImages = Array.from({ length: 4 }, (_, idx) => ({
        type: 'image' as const,
        mimeType: 'image/png',
        base64: Buffer.from(`floor-${idx}`).toString('base64'),
      }));
      await admin.postInbox({
        targetActorId: 'w-att-floor',
        senderId: 'user',
        kind: 'input',
        payload: {
          text: `${anchorB}: Preserve full deployment rollback plan ${'step '.repeat(200)} ${tailAnchorB}`,
          attachments: fourImages,
        },
      });

      const summaryTextB = `${anchorB}: Detailed deployment rollback checklist preserved cleanly without being crushed by attachments. ${'Verify canary health, drain traffic, snapshot state, and confirm metrics. '.repeat(6)}${tailAnchorB}`;
      assert.ok(
        estimateRequestTokens({ model: 'openai/gpt-5.4', system: '', messages: [{ role: 'user', content: summaryTextB }], tools: [] }) >= 96,
        'Subcase B summary must be >= minHandoffReserveTokens (96) so minAttachmentTextFloor === 96',
      );

      const seenReqsB: ModelRequest[] = [];
      const providerB: ModelProvider = {
        kind: 'mock',
        async generate(req) {
          if (req.toolChoice === 'none') {
            return {
              text: summaryTextB,
              toolCalls: [],
              usage: { inputTokens: 250, outputTokens: 140, costCents: 1 },
              stopReason: 'stop',
            };
          }
          seenReqsB.push({ ...req, messages: req.messages.map((m) => ({ ...m })) });
          return {
            text: 'Preserved rollback plan.',
            toolCalls: [],
            usage: { inputTokens: 300, outputTokens: 25, costCents: 1 },
            stopReason: 'stop',
          };
        },
      };

      const resB = await runTurnLoop({
        dbPath: kernel.config.stateDbPath,
        tracesDir: kernel.config.tracesDir,
        socketPath: kernel.config.socketPath,
        actorId: 'w-att-floor',
        sessionId: 'sess-att-floor',
        provider: providerB,
        tools: [],
        contextWindowTokens: baseSysB + 1_024 + 56,
      });

      assert.equal(resB.status, 'completed', `Expected completed, got ${resB.status} (${resB.reason})`);
      assert.equal(resB.autoCompacted, true);
      assert.equal(seenReqsB.length, 1);
      const msg0B = seenReqsB[0]!.messages[0]!;
      assert.equal(msg0B.attachments?.length ?? 0, 0, 'barely-fitting attachments must not crush handoff text below floor');
      assert.ok(msg0B.content.includes(anchorB), 'handoff text start anchor must survive intact above minimum text floor');
      assert.ok(msg0B.content.includes(tailAnchorB), 'handoff text tail anchor must survive intact without truncation');
      assert.ok(msg0B.content.length >= summaryTextB.length, 'full >=96-token summary must survive intact');
      assert.ok(msg0B.content.includes('[compacted-attachments] 4 binary attachment(s) omitted'));
    } finally {
      ro.close();
      await admin.close();
      await kernel.stop();
    }
  });

  it('reactive context_length_exceeded on short-text + multi-attachment input omits binary attachments so retry shrinks and succeeds', async () => {
    const dir = makeTmpDir('leaf-i3711-r1-p1-');
    const kernel = await startKernel({
      stateDbPath: path.join(dir, 'state.db'),
      tracesDir: path.join(dir, 'traces'),
      socketPath: path.join(dir, 'kernel.sock'),
      groupCommitMs: 2,
    });
    const admin = new BoundaryClient(kernel.config.socketPath);
    await admin.connect();
    const ro = new ReadOnlyLocalStore({ dbPath: kernel.config.stateDbPath, tracesDir: kernel.config.tracesDir });

    try {
      await admin.upsertActor({
        id: 'w-reactive-att',
        kind: 'worker',
        name: 'ReactiveAtt',
        model: 'openai/gpt-5.4',
        budgetCents: 500,
      });
      const fourImages = Array.from({ length: 4 }, (_, idx) => ({
        type: 'image' as const,
        mimeType: 'image/png',
        base64: Buffer.from(`screenshot-${idx}`).toString('base64'),
      }));
      await admin.postInbox({
        targetActorId: 'w-reactive-att',
        senderId: 'user',
        kind: 'input',
        payload: {
          text: 'Inspect these 4 screenshots for layout regressions',
          attachments: fourImages,
        },
      });

      const taskReqs: Array<{ totalAtts: number; text: string }> = [];
      const provider: ModelProvider = {
        kind: 'mock',
        async generate(req) {
          if (req.toolChoice === 'none') {
            return {
              text: 'User asked to inspect 4 screenshots for layout regressions.',
              toolCalls: [],
              usage: { inputTokens: 200, outputTokens: 20, costCents: 1 },
              stopReason: 'stop',
            };
          }
          const totalAtts = req.messages.reduce((sum, m) => sum + (m.attachments?.length ?? 0), 0);
          taskReqs.push({ totalAtts, text: req.messages.map((m) => m.content).join('\n') });
          if (totalAtts >= 4) {
            throw new ProviderHttpError({ provider: 'mock', status: 400, body: 'context_length_exceeded' });
          }
          return {
            text: 'Reported omitted screenshots cleanly.',
            toolCalls: [],
            usage: { inputTokens: 250, outputTokens: 25, costCents: 1 },
            stopReason: 'stop',
          };
        },
      };

      const res = await runTurnLoop({
        dbPath: kernel.config.stateDbPath,
        tracesDir: kernel.config.tracesDir,
        socketPath: kernel.config.socketPath,
        actorId: 'w-reactive-att',
        sessionId: 'sess-reactive-att',
        provider,
        contextWindowTokens: 50_000,
      });

      assert.equal(res.status, 'completed', `Expected completed after reactive compact, got ${res.status} (${res.reason})`);
      assert.equal(res.autoCompacted, true);
      assert.equal(taskReqs.length, 2, 'must perform initial call then strictly smaller post-compact retry');
      assert.equal(taskReqs[0]!.totalAtts, 4);
      assert.equal(taskReqs[1]!.totalAtts, 0, 'post-compact retry must omit attachments when text did not shrink');
      assert.ok(taskReqs[1]!.text.includes('4 screenshots'), 'user request text must survive in compacted handoff');
      assert.ok(
        taskReqs[1]!.text.includes('[compacted-attachments] 4 binary attachment(s) omitted'),
        'post-compact retry must include explicit attachment omission note',
      );
    } finally {
      ro.close();
      await admin.close();
      await kernel.stop();
    }
  });

  it('multi-message initial batch with short Owner text + attachments does not pin binary attachments past reactive stripping', async () => {
    const dir = makeTmpDir('leaf-i3711-r2-p2-');
    const kernel = await startKernel({
      stateDbPath: path.join(dir, 'state.db'),
      tracesDir: path.join(dir, 'traces'),
      socketPath: path.join(dir, 'kernel.sock'),
      groupCommitMs: 2,
    });
    const admin = new BoundaryClient(kernel.config.socketPath);
    await admin.connect();
    const ro = new ReadOnlyLocalStore({ dbPath: kernel.config.stateDbPath, tracesDir: kernel.config.tracesDir });

    try {
      await admin.upsertActor({
        id: 'w-reactive-multi-att',
        kind: 'worker',
        name: 'ReactiveMultiAtt',
        model: 'openai/gpt-5.4',
        budgetCents: 500,
      });
      const fourImages = Array.from({ length: 4 }, (_, idx) => ({
        type: 'image' as const,
        mimeType: 'image/png',
        base64: Buffer.from(`multi-shot-${idx}`).toString('base64'),
      }));
      // Initial batch > 1 message: [worker_short_update, owner_short_text_with_4_images].
      // Short Owner text with attachments MUST NOT be pinned verbatim past reactive attachment stripping.
      await admin.postInbox({
        targetActorId: 'w-reactive-multi-att',
        senderId: 'worker-helper',
        kind: 'message',
        payload: { text: 'Worker helper short update: metrics cache warmed.' },
      });
      await admin.postInbox({
        targetActorId: 'w-reactive-multi-att',
        senderId: 'user',
        kind: 'input',
        payload: {
          text: 'Owner short note: inspect these 4 UI screenshots.',
          attachments: fourImages,
        },
      });

      const taskReqs: Array<{ totalAtts: number; text: string }> = [];
      const provider: ModelProvider = {
        kind: 'mock',
        async generate(req) {
          if (req.toolChoice === 'none') {
            return {
              text: 'Worker helper warmed metrics cache; Owner asked to inspect 4 UI screenshots.',
              toolCalls: [],
              usage: { inputTokens: 210, outputTokens: 25, costCents: 1 },
              stopReason: 'stop',
            };
          }
          const totalAtts = req.messages.reduce((sum, m) => sum + (m.attachments?.length ?? 0), 0);
          taskReqs.push({ totalAtts, text: req.messages.map((m) => m.content).join('\n') });
          if (totalAtts >= 4) {
            throw new ProviderHttpError({ provider: 'mock', status: 400, body: 'context_length_exceeded' });
          }
          return {
            text: 'Acknowledged omitted screenshots.',
            toolCalls: [],
            usage: { inputTokens: 240, outputTokens: 20, costCents: 1 },
            stopReason: 'stop',
          };
        },
      };

      const res = await runTurnLoop({
        dbPath: kernel.config.stateDbPath,
        tracesDir: kernel.config.tracesDir,
        socketPath: kernel.config.socketPath,
        actorId: 'w-reactive-multi-att',
        sessionId: 'sess-reactive-multi-att',
        provider,
        contextWindowTokens: 50_000,
      });

      assert.equal(res.status, 'completed', `Expected completed after reactive compact, got ${res.status} (${res.reason})`);
      assert.equal(res.autoCompacted, true);
      assert.equal(taskReqs.length, 2, 'must retry after reactive compact strips attachments');
      assert.equal(taskReqs[0]!.totalAtts, 4);
      assert.equal(taskReqs[1]!.totalAtts, 0, 'owner attachments must NOT be pinned verbatim past reactive stripping');
      assert.ok(taskReqs[1]!.text.includes('4 UI screenshots'), 'owner request text must survive in compacted handoff');
      assert.ok(
        taskReqs[1]!.text.includes('[compacted-attachments] 4 binary attachment(s) omitted'),
        'retry must include explicit attachment omission note',
      );
    } finally {
      ro.close();
      await admin.close();
      await kernel.stop();
    }
  });
});


describe('timeout_step0 progress accounting + all-slots 429 parent alert guard', () => {
  const tempDirs: string[] = [];

  function makeTmpDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  function makeTwoAgyProfiles(rootDir: string): RuntimeProfile[] {
    return [1, 2].map((i) => {
      const seedHomeDir = path.join(rootDir, `seed-agy-0${i}`);
      fs.mkdirSync(seedHomeDir, { recursive: true });
      return {
        id: `agy-0${i}`,
        agentType: 'agy',
        enabled: true,
        seedHomeDir,
        upstreamProxyUrl: `http://127.0.0.${i}:8080`,
        maxConcurrency: 2,
        weight: 1,
      };
    });
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('attempt steps match outcomes across retries and distinguish timeout from timeout_step0', async () => {
    const tmpDir = makeTmpDir('leaf-i3755-timeout-');
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const sockPath = path.join(tmpDir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const kdb = openKernelDb(dbPath);
    const server = new KernelServer(kdb, { socketPath: sockPath, tracesDir, groupCommitMs: 1, idleSweepIntervalMs: 0 });
    await server.start();
    const kClient = new KernelClient(sockPath);
    const client = new BoundaryClient(sockPath);
    const store = new ReadOnlyLocalStore({ dbPath, tracesDir });

    const postTask = async (actorId: string) => {
      await kClient.request({
        op: 'actor.upsert',
        actor: { id: actorId, kind: 'worker', name: actorId, parentId: 'agent1', status: 'idle', model: 'delegate:agy', workDir: tmpDir, issueId: 'I3755' },
      });
      return kClient.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: { targetActorId: actorId, senderId: 'agent1', kind: 'delegate', refId: 'I3755', payload: { goal: 'run long task' } },
      });
    };

    const runCase = async (opts: {
      actorId: string;
      turnId: string;
      retryInboxSeq?: number;
      timedOut: boolean;
      exitCode: number | null;
      toolCallsCount?: number;
      streamEventsCount: number;
      setupSteps?: (collector: ReturnType<typeof createTurnStepCollector>) => void;
    }) => {
      const posted = opts.retryInboxSeq === undefined ? await postTask(opts.actorId) : { inboxSeq: opts.retryInboxSeq };
      const acq = await client.acquireTurn(opts.actorId, opts.turnId);
      assert.equal(acq.ok, true);
      const actor = store.actors.get(opts.actorId)!;
      const recordedOutcomes: ReleaseTurnOutcomeInput[] = [];
      const outcomeRecorder = createTurnOutcomeRecorder({
        client: {
          recordReleaseTurnOutcome: async (payload) => {
            recordedOutcomes.push(payload);
            return { id: 1, releaseSha: payload.releaseSha ?? 'test', settledAt: payload.settledAt ?? Date.now() };
          },
        },
        turnId: opts.turnId,
        actorId: opts.actorId,
        actorKind: actor.kind,
        isHandshake: false,
        startedAt: Date.now() - 1000,
        env: {},
      });
      const stepCollector = createTurnStepCollector();
      opts.setupSteps?.(stepCollector);
      const stepInterrupt = createStepBoundaryInterruptController(100, () => {});
      const summary = await finalizeHarnessTurnExecution({
        params: {
          actor,
          peekedInbox: [{ seq: posted.inboxSeq, targetActorId: opts.actorId, senderId: 'agent1', kind: 'delegate', payload: { goal: 'run long task' }, createdAt: Date.now() }],
          store,
          client,
          tracesDir,
          sessionId: `sess-${opts.turnId}`,
          turnId: opts.turnId,
          leaseEpoch: acq.ok ? acq.leaseEpoch : undefined,
          reserveCents: 10,
          sealedCalls: 0,
          readTraceBodies: {},
          committedSeq: 0,
          turnAbort: new AbortController(),
          getInterrupted: () => ({ interrupted: false }),
          live: { emit() {}, emitDelta() {}, flush() {}, getIssueId: () => null, setIssueId() {} },
        } as never,
        isDelegate: true,
        isHandshake: false,
        env: {},
        rawCli: 'agy',
        engine: 'delegate:agy',
        effectiveNativeRuntimeMode: 'agy-cli',
        targetContinuationKey: 'agy',
        turnIssueId: null,
        compactBoundary: 'genesis',
        compactSeq: 0,
        priorNative: null,
        pendingInboxPersist: [],
        pendingDrainSeqs: [posted.inboxSeq],
        nextViewPos: 1,
        actorSyncSeq: store.actorLatestSyncSeq(opts.actorId),
        preTurnSnapshot: store.readActorContextSnapshot(opts.actorId),
        localRuntime: null,
        runtimeLease: null,
        delegateExec: null,
        reservationId: `res-${opts.turnId}`,
        retryPolicy: resolveTurnRetryPolicy({}),
        currentAttempt: opts.retryInboxSeq === undefined ? 1 : 2,
        runtimeChanged: false,
        resumeSessionId: null,
        turnStartedAt: Date.now() - 1000,
        timingTracker: createTurnTimingTracker({ turnStartedAtMs: Date.now() - 1000 }),
        stepCollector,
        stepInterrupt,
        watchdogTimedOutReason: opts.timedOut ? 'turn_timeout:hard_limit' : null,
        execOutcome: {
          exitCode: opts.exitCode,
          timedOut: opts.timedOut,
          aborted: false,
          durationMs: 1000,
          primaryText: opts.timedOut ? '' : 'done',
          diagText: opts.timedOut ? 'hard timeout' : '',
          stderr: '',
          capturedSessionId: null,
          lastStepContextTokens: 0,
          sawStepUsage: false,
          accountFatal: null,
          endedByCtxPost: false,
          streamEventsCount: opts.streamEventsCount,
          ...(opts.toolCallsCount !== undefined ? { toolCallsCount: opts.toolCallsCount } : {}),
        },
        promptTruncations: [],
        drainedInboxSeqs: [],
        spilledTraceIds: [],
        committedSeq: 0,
        recordOutcome: outcomeRecorder,
        makeResult: (status, extra) => ({ status, stepsCompleted: 0, ...extra } as never),
        onCommitted: () => {},
      });
      stepInterrupt.dispose();
      await client.releaseTurn(opts.actorId, opts.turnId, acq.ok ? acq.leaseEpoch : undefined);
      assert.equal(recordedOutcomes.length, 1);
      const attempt = assertRecord(kdb.raw.prepare(
        'SELECT status, steps_completed FROM turn_attempts WHERE actor_id = ? AND turn_id = ?',
      ).get(opts.actorId, opts.turnId));
      assert.equal(attempt.steps_completed, recordedOutcomes[0]!.stepsCompleted, opts.turnId);
      return { summary, outcome: recordedOutcomes[0]!, attempt, inboxSeq: posted.inboxSeq };
    };

    try {
      await kClient.connect();
      await client.connect();
      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle', workDir: tmpDir },
      });
      await kClient.request({
        op: 'issue.create',
        issue: { id: 'I3755', num: 3755, title: 'Timeout step0 test', status: 'doing', projectId: 'agent1' },
      });

      // (a) High-progress timeout (121 tool calls, 245 stream events) -> 'timeout', NOT 'timeout_step0'
      const highProgress = await runCase({
        actorId: 'w-to-progress',
        turnId: 't-to-progress',
        timedOut: true,
        exitCode: null,
        toolCallsCount: 121,
        streamEventsCount: 245,
      });
      assert.equal(highProgress.outcome.outcomeClass, 'local_fault');
      assert.equal(highProgress.outcome.failureKind, 'timeout');
      assert.equal(highProgress.outcome.stepsCompleted, 121);
      assert.equal(highProgress.outcome.toolCallsCount, 121);
      assert.equal(highProgress.summary.stepsCompleted, 121);

      // Retry the same inbox item and count only this successful attempt's work.
      assert.equal(highProgress.attempt.status, 'failed');
      // Clear atomic retry quarantine from timed-out attempt 1 before immediate retry acquisition
      await kClient.request({ op: 'actor.resume', actorId: 'w-to-progress' });
      const retry = await runCase({
        actorId: 'w-to-progress',
        turnId: 't-retry-success',
        retryInboxSeq: highProgress.inboxSeq,
        timedOut: false,
        exitCode: 0,
        toolCallsCount: 41,
        streamEventsCount: 83,
      });
      assert.equal(retry.attempt.status, 'completed');
      assert.equal(retry.outcome.stepsCompleted, 41);

      // (b) Timeout after stepCollector recorded tool steps (even if execOutcome.toolCallsCount is omitted & streamEventsCount=0) -> 'timeout'
      const stepCollectorProgress = await runCase({
        actorId: 'w-to-steps',
        turnId: 't-to-steps',
        timedOut: true,
        exitCode: null,
        streamEventsCount: 0,
        setupSteps: (c) => {
          c.onToolStart('bash', 'npm test', 'c1');
          c.onToolEnd('bash', 'ok', false, 'c1');
          c.onToolStart('read_file', 'foo.ts', 'c2');
          c.onToolEnd('read_file', 'ok', false, 'c2');
        },
      });
      assert.equal(stepCollectorProgress.outcome.failureKind, 'timeout');
      assert.equal(stepCollectorProgress.outcome.stepsCompleted, 2);
      assert.equal(stepCollectorProgress.outcome.toolCallsCount, 2);

      // (c) True 0-step timeout (0 tools, 0 steps, 0 stream events) -> 'timeout_step0'
      const zeroProgress = await runCase({
        actorId: 'w-to-step0',
        turnId: 't-to-step0',
        timedOut: true,
        exitCode: null,
        toolCallsCount: 0,
        streamEventsCount: 0,
      });
      assert.equal(zeroProgress.outcome.outcomeClass, 'local_fault');
      assert.equal(zeroProgress.outcome.failureKind, 'timeout_step0');
      assert.equal(zeroProgress.outcome.stepsCompleted, 0);
      assert.equal(zeroProgress.summary.stepsCompleted, 0);

      // (d) True 0-step timeout with init stream events only (0 tools, 0 steps, streamEventsCount=2) -> 'timeout_step0'
      const zeroProgressWithInit = await runCase({
        actorId: 'w-to-step0-init',
        turnId: 't-to-step0-init',
        timedOut: true,
        exitCode: null,
        toolCallsCount: 0,
        streamEventsCount: 2,
      });
      assert.equal(zeroProgressWithInit.outcome.failureKind, 'timeout_step0');
      assert.equal(zeroProgressWithInit.outcome.stepsCompleted, 0);

      // (e) Clean completed turn with 0 tools still reports stepsCompleted = 1, outcomeClass = 'ok'
      const cleanCompleted = await runCase({
        actorId: 'w-ok-0tools',
        turnId: 't-ok-0tools',
        timedOut: false,
        exitCode: 0,
        toolCallsCount: 0,
        streamEventsCount: 3,
      });
      assert.equal(cleanCompleted.outcome.outcomeClass, 'ok');
      assert.equal(cleanCompleted.outcome.failureKind, null);
      assert.equal(cleanCompleted.outcome.stepsCompleted, 1);
    } finally {
      await client.close();
      await kClient.close();
      store.close();
      await server.close();
      kdb.close();
    }
  });

  it('optionally restores only consecutive recent cooldown attempts and suppresses an existing alert', t => {
    const dir = makeTmpDir('leaf-spin-history-');
    const dbPath = path.join(dir, 'state.db');
    const db = openKernelDb(dbPath);
    const store = new ReadOnlyLocalStore({ dbPath, tracesDir: dir });
    t.after(() => { store.close(); db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
    const actor = { id: 'worker', kind: 'worker' as const, name: 'Worker', parentId: 'parent', model: 'delegate:agy' };
    const nowMs = Date.now();
    const write = db.raw.prepare(`INSERT INTO turn_attempts
      (actor_id, attempt_id, turn_id, lease_epoch, status, started_at, settled_at, updated_at, failure_reason)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const add = (n: number, ageMinutes: number, status = 'released') => {
      const at = nowMs - ageMinutes * 60_000;
      write.run(actor.id, 'a'+n, 't'+n, n, status, at, status === 'running' ? null : at, at,
        status === 'released' ? 'delegate_rate_limited_429:agy' : null);
    };
    add(1, 40);
    add(2, 30, 'completed');
    add(3, 20);
    add(4, 10);
    add(5, 0, 'running');
    const restart = (enabled: boolean) => recordAllCooldownSpinAndMaybeBuildAlert({
      actor, store, engine: 'delegate:agy', rawCli: 'agy', nowMs, tracker: new Map<string, AllCooldownSpinEntry>(),
      env: enabled ? { LEAF_ALL_COOLDOWN_HYDRATE_ATTEMPTS: '1' } : {},
    });
    assert.equal(restart(false).consecutiveHits, 1);
    const restored = restart(true);
    assert.equal(restored.consecutiveHits, 3);
    assert.equal(restored.elapsedMs, 20 * 60_000);
    assert.ok(restored.alert);
    db.raw.prepare(`INSERT INTO inbox (sender_id, target_actor_id, kind, dedup_key, created_at, deliver_at)
      VALUES (?, 'parent', 'alert', ?, ?, ?)`).run(actor.id, restored.alert.dedupKey!, nowMs, nowMs);
    assert.equal(restart(true).alert, null);
    db.raw.prepare("UPDATE turn_attempts SET status = 'completed' WHERE actor_id = ? AND lease_epoch = 5").run(actor.id);
    assert.equal(restart(true).consecutiveHits, 1);
  });

  it('Fix #3 (unit): all-slots 429 spin guard triggers exactly once on threshold crossing with stable dedupKey, suppresses spam, supports rollback & recovery reset', async () => {
    const tmpDir = makeTmpDir('leaf-i3755-spin-unit-');
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });
    const kdb = openKernelDb(dbPath);
    kdb.raw
      .prepare(`INSERT INTO actors (id, kind, name, status, work_dir, updated_at) VALUES ('agent1', 'root', 'Master', 'idle', ?, ?)`)
      .run(tmpDir, Date.now());
    const store = new ReadOnlyLocalStore({ dbPath, tracesDir });

    try {
      const tracker = new Map<string, AllCooldownSpinEntry>();
      const worker = {
        id: 'del-sim-opus-1',
        name: 'OpusWorker',
        kind: 'worker' as const,
        parentId: 'agent1',
        model: 'delegate:agy/claude-opus-5-5-high',
      };
      const t0 = 1_700_000_000_000;

      // Hit 1 at t=0 -> below hit threshold
      const r1 = recordAllCooldownSpinAndMaybeBuildAlert({
        store, actor: worker, engine: 'delegate:agy', rawCli: 'agy',
        modelFamily: 'claude', resolvedModel: 'claude-opus-5-5-high',
        retryAfterMs: 120_000, issueId: 'I3755', nowMs: t0, tracker, env: {},
      });
      assert.equal(r1.thresholdCrossed, false);
      assert.equal(r1.alert, null);
      assert.equal(r1.consecutiveHits, 1);

      // Hit 2 at t=5m -> still below hit threshold (3)
      const r2 = recordAllCooldownSpinAndMaybeBuildAlert({
        store, actor: worker, engine: 'delegate:agy', rawCli: 'agy',
        modelFamily: 'claude', resolvedModel: 'claude-opus-5-5-high',
        retryAfterMs: 300_000, issueId: 'I3755', nowMs: t0 + 5 * 60_000, tracker, env: {},
      });
      assert.equal(r2.thresholdCrossed, false);
      assert.equal(r2.alert, null);

      // Hit 3 at t=10m -> hits=3, but elapsed=10m < 15m -> no premature alert on brief blip
      const r3 = recordAllCooldownSpinAndMaybeBuildAlert({
        store, actor: worker, engine: 'delegate:agy', rawCli: 'agy',
        modelFamily: 'claude', resolvedModel: 'claude-opus-5-5-high',
        retryAfterMs: 600_000, issueId: 'I3755', nowMs: t0 + 10 * 60_000, tracker, env: {},
      });
      assert.equal(r3.thresholdCrossed, false);
      assert.equal(r3.alert, null);
      assert.equal(r3.consecutiveHits, 3);

      // Hit 4 at t=16m -> crosses threshold (hits=4 >= 3, elapsed=16m >= 15m) -> alerts ONCE!
      const r4 = recordAllCooldownSpinAndMaybeBuildAlert({
        store, actor: worker, engine: 'delegate:agy', rawCli: 'agy',
        modelFamily: 'claude', resolvedModel: 'claude-opus-5-5-high',
        retryAfterMs: 900_000, issueId: 'I3755', nowMs: t0 + 16 * 60_000, tracker, env: {},
      });
      assert.equal(r4.thresholdCrossed, true);
      assert.ok(r4.alert);
      assert.equal(r4.alert.targetActorId, 'agent1');
      assert.equal(r4.alert.kind, 'alert');
      assert.equal(r4.alert.refId, 'I3755');
      assert.equal(
        r4.alert.dedupKey,
        buildAllCooldownSpinDedupKey('del-sim-opus-1', 'delegate:agy', 'claude'),
      );
      assert.equal(assertRecord(r4.alert.payload).event, 'runner.rate_limit.all_slots_cooldown');
      assert.equal(assertRecord(r4.alert.payload).consecutiveHits, 4);
      assert.equal(assertRecord(r4.alert.payload).retryAfterMs, 900_000);
      assert.match(String(assertRecord(r4.alert.payload).text), /ctx actor hold del-sim-opus-1/);

      // Rollback simulation: if delivery failed, next hit re-emits once
      r4.rollbackAlert();
      const r5 = recordAllCooldownSpinAndMaybeBuildAlert({
        store, actor: worker, engine: 'delegate:agy', rawCli: 'agy',
        modelFamily: 'claude', resolvedModel: 'claude-opus-5-5-high',
        retryAfterMs: 900_000, issueId: 'I3755', nowMs: t0 + 20 * 60_000, tracker, env: {},
      });
      assert.equal(r5.thresholdCrossed, true);
      assert.ok(r5.alert);

      // Hits 6..15 over the next hours -> strictly ZERO spam!
      for (let i = 1; i <= 10; i += 1) {
        const rSpam = recordAllCooldownSpinAndMaybeBuildAlert({
          store, actor: worker, engine: 'delegate:agy', rawCli: 'agy',
          modelFamily: 'claude', resolvedModel: 'claude-opus-5-5-high',
          retryAfterMs: 900_000, issueId: 'I3755', nowMs: t0 + (20 + i * 15) * 60_000, tracker, env: {},
        });
        assert.equal(rSpam.thresholdCrossed, false);
        assert.equal(rSpam.alert, null);
      }

      // After recovery (clearAllCooldownSpinState), a new independent outage can alert once again
      clearAllCooldownSpinState({ store, actorId: worker.id, tracker });
      const tNew = t0 + 10 * 60 * 60_000;
      const n1 = recordAllCooldownSpinAndMaybeBuildAlert({
        store, actor: worker, engine: 'delegate:agy', rawCli: 'agy',
        modelFamily: 'claude', resolvedModel: 'claude-opus-5-5-high',
        nowMs: tNew, tracker, env: {},
      });
      const n2 = recordAllCooldownSpinAndMaybeBuildAlert({
        store, actor: worker, engine: 'delegate:agy', rawCli: 'agy',
        modelFamily: 'claude', resolvedModel: 'claude-opus-5-5-high',
        nowMs: tNew + 8 * 60_000, tracker, env: {},
      });
      const n3 = recordAllCooldownSpinAndMaybeBuildAlert({
        store, actor: worker, engine: 'delegate:agy', rawCli: 'agy',
        modelFamily: 'claude', resolvedModel: 'claude-opus-5-5-high',
        nowMs: tNew + 16 * 60_000, tracker, env: {},
      });
      assert.equal(n1.alert, null);
      assert.equal(n2.alert, null);
      assert.ok(n3.alert, 'fresh outage after recovery must alert once on crossing threshold');

      // Release canary handshake actor must NEVER emit alerts
      const canary = recordAllCooldownSpinAndMaybeBuildAlert({
        store,
        actor: { id: '__leaf_release_canary__', name: 'canary', kind: 'worker', parentId: 'agent1', model: 'delegate:agy' },
        engine: 'delegate:agy', rawCli: 'agy', modelFamily: 'claude',
        nowMs: tNew, tracker, env: { LEAF_ALL_COOLDOWN_ALERT_MIN_HITS: '1', LEAF_ALL_COOLDOWN_ALERT_MIN_ELAPSED_MS: '0' },
      });
      assert.equal(canary.alert, null);
    } finally {
      store.close();
      kdb.close();
    }
  });

  it('Fix #3 (E2E): runDelegateTurn + RuntimeRegistry ignores single-slot 429 with healthy co-duty, alerts parent ONCE across all-slots 429 spin (pre-acquire & post-exec), and re-arms after recovery', async () => {
    const tmpDir = makeTmpDir('leaf-i3755-spin-e2e-');
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const sockPath = path.join(tmpDir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    let fakeNow = 1_750_000_000_000;
    const profiles = makeTwoAgyProfiles(tmpDir);
    const kdb = openKernelDb(dbPath);
    const server = new KernelServer(kdb, { socketPath: sockPath, tracesDir, groupCommitMs: 1, idleSweepIntervalMs: 0 });
    await server.start();
    const kClient = new KernelClient(sockPath);
    const client = new BoundaryClient(sockPath);
    const store = new ReadOnlyLocalStore({ dbPath, tracesDir });

    try {
      await kClient.connect();
      await client.connect();
      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle', model: '', workDir: tmpDir },
      });
      await kClient.request({
        op: 'issue.create',
        issue: { id: 'I3755', num: 3755, title: 'All-slots 429 alert E2E', status: 'doing', assigneeId: 'agent1' },
      });
      await kClient.request({
        op: 'actor.upsert',
        actor: {
          id: 'del-sim-opus-spin',
          kind: 'worker',
          name: 'OpusSpinWorker',
          parentId: 'agent1',
          status: 'idle',
          model: 'delegate:agy/claude-opus-5-5-high',
          workDir: tmpDir,
          issueId: 'I3755',
        },
      });
      await kClient.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'del-sim-opus-spin',
          senderId: 'agent1',
          kind: 'delegate',
          refId: 'I3755',
          payload: { goal: 'verify rate limit spin guard' },
        },
      });

      const registry = new RuntimeRegistry({
        profiles,
        policy: new DefaultFirstEnabledPolicy(),
        dataDir: tmpDir,
        now: () => fakeNow,
      });

      const runOneDelegateTurn = async (turnIdx: number, mode: '429' | 'ok') => {
        const turnId = `t-spin-${turnIdx}`;
        const acq = await client.acquireTurn('del-sim-opus-spin', turnId);
        assert.equal(acq.ok, true);
        const res = await runDelegateTurn({
          actor: store.actors.get('del-sim-opus-spin')!,
          peekedInbox: store.inbox.peek('del-sim-opus-spin'),
          store,
          client,
          tracesDir,
          sessionId: `s-spin-${turnIdx}`,
          turnId,
          leaseEpoch: acq.ok ? acq.leaseEpoch : undefined,
          reserveCents: 10,
          committedSeq: 0,
          sealedCalls: 0,
          readTraceBodies: {},
          turnAbort: new AbortController(),
          getInterrupted: () => ({ interrupted: false }),
          runtimeRegistry: registry,
          delegateExecutor: {
            async runDelegate(_req: DelegateExecutionRequest) {
              if (mode === 'ok') {
                return { exitCode: 0, text: 'recovered cleanly', stderr: '' };
              }
              return { exitCode: 1, text: '', stderr: 'HTTP 429 RESOURCE_EXHAUSTED Retry-After: 600' };
            },
          },
          env: {},
        });
        await client.releaseTurn('del-sim-opus-spin', turnId, acq.ok ? acq.leaseEpoch : undefined);
        // Clear wall-clock retry quarantine so simulated fakeNow turns can acquire without real-time sleeping
        await kClient.request({ op: 'actor.resume', actorId: 'del-sim-opus-spin' });
        return res;
      };

      const getParentRateLimitAlerts = () =>
        kdb.raw
          .prepare(`SELECT seq, dedup_key, ref_id, payload, drained_at FROM inbox WHERE target_actor_id = 'agent1' AND kind = 'alert' ORDER BY seq ASC`)
          .all() as Array<{ seq: number; dedup_key: string | null; ref_id: string | null; payload: string; drained_at: number | null }>;

      // Turn 1: agy-01 hits 429, agy-02 is STILL healthy (hasHealthyCoDuty=true) -> NOT all-slots 429, 0 alerts
      const r1 = await runOneDelegateTurn(1, '429');
      assert.equal(r1.status, 'failed');
      assert.equal(getParentRateLimitAlerts().length, 0);

      // Turn 2: agy-02 hits 429 -> NOW all slots are in cooldown (all-slots hit #1 at t=0) -> below threshold, 0 alerts
      const r2 = await runOneDelegateTurn(2, '429');
      assert.equal(r2.status, 'failed');
      assert.equal(getParentRateLimitAlerts().length, 0);

      // Turn 3 at t+5m: pre-acquire all_cooldown (all-slots hit #2) -> still below threshold, 0 alerts
      fakeNow += 5 * 60_000;
      const r3 = await runOneDelegateTurn(3, '429');
      assert.equal(r3.status, 'failed');
      assert.equal(getParentRateLimitAlerts().length, 0);

      // Turn 4 at t+16m (cooldown expired, agy-01 retries & hits 429 again; agy-02 expired too so turn 4 has co-duty, turn 5 puts all back in cooldown)
      // First advance to t+9m (still within 10m cooldown -> pre-acquire all_cooldown hit #3, elapsed 9m < 15m -> 0 alerts)
      fakeNow += 4 * 60_000;
      const r4 = await runOneDelegateTurn(4, '429');
      assert.equal(r4.status, 'failed');
      assert.equal(getParentRateLimitAlerts().length, 0);

      // Advance past 10m cooldown (t+16m) -> agy-01 429s (co-duty agy-02), then agy-02 429s (all-slots hit #4, elapsed 16m >= 15m) -> ALERTS ONCE!
      fakeNow += 7 * 60_000;
      await runOneDelegateTurn(5, '429'); // agy-01 429 (agy-02 healthy) -> still 0
      assert.equal(getParentRateLimitAlerts().length, 0);
      await runOneDelegateTurn(6, '429'); // agy-02 429 (all slots cooled, hit #4, elapsed 16m) -> crosses threshold!
      const alertsAfterThreshold = getParentRateLimitAlerts();
      assert.equal(alertsAfterThreshold.length, 1, 'must emit exactly 1 parent alert upon crossing all-slots 429 threshold');
      assert.equal(alertsAfterThreshold[0]!.dedup_key, 'rate_limit_all_cooldown:del-sim-opus-spin:delegate:agy:claude');
      assert.equal(alertsAfterThreshold[0]!.ref_id, 'I3755');
      const alertPayload = JSON.parse(alertsAfterThreshold[0]!.payload) as Record<string, unknown>;
      assert.equal(alertPayload.event, 'runner.rate_limit.all_slots_cooldown');
      assert.equal(alertPayload.modelFamily, 'claude');

      // Simulate parent draining the alert, then 5 more all-cooldown spin turns -> MUST NOT spam!
      kdb.raw.prepare(`UPDATE inbox SET drained_at = ? WHERE seq = ?`).run(fakeNow, alertsAfterThreshold[0]!.seq);
      for (let extra = 7; extra <= 11; extra += 1) {
        fakeNow += 60_000;
        const rExtra = await runOneDelegateTurn(extra, '429');
        assert.equal(rExtra.status, 'failed');
      }
      assert.equal(
        getParentRateLimitAlerts().length,
        1,
        'subsequent all-cooldown spin turns must NEVER spam parent even after initial alert was drained',
      );

      // Advance past cooldown -> turn succeeds -> spin state resets cleanly
      fakeNow += 60 * 60_000;
      const rOk = await runOneDelegateTurn(12, 'ok');
      assert.equal(rOk.status, 'completed');

      // Post new goal and simulate a fresh independent all-slots 429 outage -> re-armed and alerts once again
      await kClient.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'del-sim-opus-spin',
          senderId: 'agent1',
          kind: 'delegate',
          refId: 'I3755',
          payload: { goal: 'second task after recovery' },
        },
      });
      await runOneDelegateTurn(13, '429'); // agy-01 429 (co-duty)
      await runOneDelegateTurn(14, '429'); // agy-02 429 (all-slots hit #1)
      fakeNow += 5 * 60_000;
      await runOneDelegateTurn(15, '429'); // pre-acquire all_cooldown (hit #2)
      fakeNow += 11 * 60_000; // cooldown expired, elapsed 16m
      await runOneDelegateTurn(16, '429'); // agy-01 429 (co-duty)
      await runOneDelegateTurn(17, '429'); // agy-02 429 (all-slots hit #3, elapsed 16m) -> 2nd alert!
      assert.equal(
        getParentRateLimitAlerts().length,
        2,
        'fresh independent outage after completed recovery must trigger 1 new alert',
      );
    } finally {
      clearAllCooldownSpinState({ store, actorId: 'del-sim-opus-spin' });
      await client.close();
      await kClient.close();
      store.close();
      await server.close();
      kdb.close();
    }
  });
});

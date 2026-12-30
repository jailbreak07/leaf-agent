import { createSandboxDriver } from '../../execd/src/index.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { FeishuAdapter } from '../../adapter-feishu/src/index.ts';
import {
  createAdmissionController,
  prepareWorkerProxySandboxPolicy,
  sanitizeWorkerKernelRequest,
  ROOT_ALLOWED_KERNEL_OPS,
  WORKER_ALLOWED_KERNEL_OPS,
} from '../../execd/src/index.ts';
import { loadGatewayConfig, startGateway } from '../../gateway/src/index.ts';
import {
  KernelClient,
  KernelServer,
  mintRootToken,
  openKernelDb,
  verifyRootToken,
} from '../../kernel/src/index.ts';
import { PolicyStore } from '../../platform/src/index.ts';
import {
  DefaultFirstEnabledPolicy,
  RuntimeRegistry,
  ScheduleWindowRotationPolicy,
  loadShiftScheduleConfig,
  resolveActorModel,
} from '../../runner/src/index.ts';
import { buildAgyChildEnv } from '../../runner/src/harness-turn-env.ts';
import { readRuntimeCompactAtTokens } from '../../runner/src/pi-core/compact.ts';
import { waitFor } from './helpers/async.ts';
import { runLeafPolicyCli } from '../src/leaf-policy.ts';
import { buildToolRuntimeEnv, RunnerSlotManager, startRunnerLoop } from '../src/runner-daemon.ts';

async function runLeafPolicyMain(
  argv: string[],
  opts: { env?: NodeJS.ProcessEnv; cwd?: string } = {},
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const exitCode = await runLeafPolicyCli(argv, {
    ...opts,
    stdout: (chunk) => out.push(chunk),
    stderr: (chunk) => err.push(chunk),
  });
  return { exitCode, stdout: out.join(''), stderr: err.join('') };
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

describe('leaf policy CLI integration and 4-daemon hot-reload hooks', () => {
  it('executes leaf policy get | diff | set | --unset end-to-end with root token and rejects non-root actors', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-ctx-policy-'));
    const dbPath = path.join(dir, 'state.db');
    const sockPath = path.join(dir, 'kernel.sock');
    const secret = 'cli-policy-secret-abcdef123456';

    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, {
      socketPath: sockPath,
      rootTokenSecret: secret,
      env: { HOME: dir, LEAF_DATA_DIR: dir },
      walCheckpointIntervalMs: 0,
      logStream: { write: () => {} },
    });
    await server.start();

    const client = new KernelClient(sockPath);
    await client.connect();
    await client.request({
      op: 'actor.upsert',
      actor: { id: 'root-cli', kind: 'root', name: 'Root', status: 'idle' },
    });
    await client.request({
      op: 'actor.upsert',
      actor: { id: 'worker-cli', kind: 'worker', name: 'Worker', parentId: 'root-cli', status: 'idle' },
    });
    await client.close();

    cleanups.push(async () => {
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const rootToken = mintRootToken('root-cli', secret);
    const workerToken = mintRootToken('worker-cli', secret);
    const rootEnv: NodeJS.ProcessEnv = {
      HOME: dir,
      LEAF_WORKTREE_ROOT: dir,
      LEAF_DATA_DIR: dir,
      LEAF_STATE_DB: dbPath,
      LEAF_KERNEL_SOCK: sockPath,
      LEAF_ACTOR_ID: 'root-cli',
      LEAF_ROOT_TOKEN: rootToken,
    };

    // 1. leaf policy get --json on absent policy.json
    const get0 = await runLeafPolicyMain(['get', '--json'], { env: rootEnv });
    assert.equal(get0.exitCode, 0, get0.stderr);
    const snap0 = JSON.parse(get0.stdout) as { exists: boolean; revision: number };
    assert.equal(snap0.exists, false);
    assert.equal(snap0.revision, 0);

    // 2. leaf policy diff compactAtTokens 120000 --json
    const diff0 = await runLeafPolicyMain(['diff', 'compactAtTokens', '120000', '--json'], {
      env: rootEnv,
    });
    assert.equal(diff0.exitCode, 0, diff0.stderr);
    const diffParsed = JSON.parse(diff0.stdout) as {
      revision: number;
      changes: Array<{ path: string; before: unknown; after: unknown }>;
    };
    assert.equal(diffParsed.revision, 0);
    assert.deepEqual(diffParsed.changes, [
      { path: 'compactAtTokens', after: 120_000 },
    ]);

    // 3. leaf policy set compactAtTokens 120000 --expected-revision 0 --json
    const set1 = await runLeafPolicyMain(
      ['set', 'compactAtTokens', '120000', '--expected-revision', '0', '--json'],
      { env: rootEnv },
    );
    assert.equal(set1.exitCode, 0, set1.stderr);
    const snap1 = JSON.parse(set1.stdout) as { revision: number; policy: { compactAtTokens: number } };
    assert.equal(snap1.revision, 1);
    assert.equal(snap1.policy.compactAtTokens, 120_000);

    // 4. Nested dot path with plain string value (unquoted)
    const set2 = await runLeafPolicyMain(
      ['set', 'runtimePolicy.selector', 'sticky-hrw', '--expected-revision', '1'],
      { env: rootEnv },
    );
    assert.equal(set2.exitCode, 0, set2.stderr);
    assert.match(set2.stdout, /policy updated to rev=2/);

    // 5. Stale --expected-revision fails cleanly
    const conflict = await runLeafPolicyMain(
      ['set', 'runnerMaxConcurrency', '16', '--expected-revision', '1'],
      { env: rootEnv },
    );
    assert.equal(conflict.exitCode, 1);
    assert.match(conflict.stderr, /revision conflict/i);

    // 6. Secret value rejected fail-closed
    const secretFail = await runLeafPolicyMain(
      ['set', 'defaultModel', 'sk-ant-' + 'api03-1234567890abcdef'],
      { env: rootEnv },
    );
    assert.equal(secretFail.exitCode, 1);
    assert.match(secretFail.stderr, /Secret pattern/i);

    // 7. --unset removes field cleanly
    const unsetRes = await runLeafPolicyMain(
      ['set', 'compactAtTokens', '--unset', '--expected-revision', '2', '--json'],
      { env: rootEnv },
    );
    assert.equal(unsetRes.exitCode, 0, unsetRes.stderr);
    const snap3 = JSON.parse(unsetRes.stdout) as { revision: number; policy: { compactAtTokens?: number } };
    assert.equal(snap3.revision, 3);
    assert.equal(snap3.policy.compactAtTokens, undefined);

    // 8. Worker actor rejected
    const workerDeny = await runLeafPolicyMain(['set', 'runnerMaxConcurrency', '4'], {
      env: { ...rootEnv, LEAF_ACTOR_ID: 'worker-cli', LEAF_ROOT_TOKEN: workerToken },
    });
    assert.equal(workerDeny.exitCode, 1);
    assert.match(workerDeny.stderr, /worker_forbidden|restricted to root/i);
  });

  it('hot-reloads Gateway workFileRoots/workPathAliases, Execd psiThresholds, and Runner compactAtTokens/modelMap/concurrency/runtimePolicy', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-4daemon-policy-'));
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    const sockPath = path.join(dir, 'kernel.sock');
    const policyPath = path.join(dir, 'policy.json');
    const rootA = path.join(dir, 'root-a');
    const rootB = path.join(dir, 'root-b');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.mkdirSync(rootA, { recursive: true });
    fs.mkdirSync(rootB, { recursive: true });

    const store = new PolicyStore({ policyPath });
    const env: NodeJS.ProcessEnv = {
      HOME: dir,
      LEAF_WORKTREE_ROOT: dir,
      LEAF_DATA_DIR: dir,
      LEAF_POLICY_FILE: policyPath,
      LEAF_PSI_CPU_MAX_AVG10: '60',
      LEAF_RUNNER_MAX_CONCURRENCY: '4',
      LEAF_DEFAULT_MODEL: 'openai/gpt-4o',
    };

    // Gateway config falls back to env when policy.json is absent; explicit LEAF_WORK_FILE_ROOTS stays pinned
    const gwCfgPinned = loadGatewayConfig({}, { ...env, LEAF_WORK_FILE_ROOTS: rootA });
    assert.ok(gwCfgPinned.workFileRoots.includes(path.resolve(rootA)));
    const gwCfg = loadGatewayConfig({}, env);
    assert.deepEqual(gwCfg.workPathAliases, {});

    // Execd AdmissionController falls back to env when policy.json is absent
    const admission = createAdmissionController({ env, policyPath });
    assert.equal(admission.psiThresholds.cpuSomeAvg10, 60);

    // Runner compactAtTokens & resolveActorModel fall back to settings/env when absent
    const settingsPath = path.join(dir, 'settings.json');
    fs.writeFileSync(settingsPath, JSON.stringify({ compactAtTokens: 210_000 }), 'utf8');
    assert.equal(readRuntimeCompactAtTokens({ dbPath, settingsPath, env }), 210_000);
    assert.equal(resolveActorModel(null, env, { dbPath }), 'openai/gpt-4o');

    // Start Kernel + RunnerLoop with injectable RuntimeRegistry
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, walCheckpointIntervalMs: 0, env, logStream: { write: () => {} } });
    await server.start();
    cleanups.push(async () => {
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const rt1Home = path.join(dir, 'rt-1-home');
    const rt2Home = path.join(dir, 'rt-2-home');
    fs.mkdirSync(rt1Home, { recursive: true });
    fs.mkdirSync(rt2Home, { recursive: true });
    const registry = new RuntimeRegistry({
      profiles: [
        { id: 'rt-1', agentType: 'agy', seedHomeDir: rt1Home, upstreamProxyUrl: 'http://127.0.0.1:18081', enabled: true, maxConcurrency: 4, weight: 1 },
        { id: 'rt-2', agentType: 'agy', seedHomeDir: rt2Home, upstreamProxyUrl: 'http://127.0.0.1:18082', enabled: true, maxConcurrency: 4, weight: 1 },
      ],
      policy: new DefaultFirstEnabledPolicy(),
      dataDir: dir,
    });

    const events: Array<Record<string, unknown>> = [];
    const runner = await startRunnerLoop({
      dbPath,
      tracesDir,
      socketPath: sockPath,
      runnerId: 'runner-hot-reload',
      pollMs: 25,
      autoDispatch: false,
      runtimeRegistry: registry,
      env,
      emitLogs: false,
      onEvent: (ev) => events.push(ev),
    });

    cleanups.push(async () => {
      await runner.stop('test_done');
    });

    assert.equal(runner.maxConcurrency, 4);
    assert.equal(registry.policyName, 'default');

    // Write policy.json atomically -> all 4 daemons hot-reload after 250ms stat cache window!
    store.update(
      {
        workFileRoots: [rootB],
        workPathAliases: { '@deliver': rootB },
        psiThresholds: { cpuSomeAvg10: 85, memorySomeAvg10: 55, memoryFullAvg10: 25 },
        compactAtTokens: 175_000,
        defaultModel: 'google/gemini-2.5-pro',
        modelMap: { 'legacy/*': 'anthropic/claude-sonnet' },
        runnerMaxConcurrency: 12,
        runtimePolicy: { selector: 'sticky-hrw' },
      },
      { actorId: 'root' },
    );

    await waitFor(() => runner.maxConcurrency === 12 && registry.policyName === 'sticky-hrw' &&
      gwCfg.workFileRoots.includes(path.resolve(rootB)) && admission.psiThresholds.cpuSomeAvg10 === 85 &&
      readRuntimeCompactAtTokens({ dbPath, settingsPath, env }) === 175_000 &&
      resolveActorModel(null, env, { dbPath }) === 'google/gemini-2.5-pro' &&
      events.some((e) => e.event === 'runner.policy.reloaded' && e.field === 'runnerMaxConcurrency') &&
      events.some((e) => e.event === 'runner.policy.reloaded' && e.field === 'runtimePolicy'), 3000, 'all policy readers');

    // Gateway hot-reloaded without restart (while explicit LEAF_WORK_FILE_ROOTS remains pinned)
    assert.deepEqual(gwCfg.workFileRoots, [path.resolve(rootB)]);
    assert.deepEqual(gwCfgPinned.workFileRoots, [path.resolve(rootA)]);
    assert.deepEqual(gwCfg.workPathAliases, { '@deliver': path.resolve(rootB) });

    // Execd hot-reloaded without restart
    assert.equal(admission.psiThresholds.cpuSomeAvg10, 85);
    assert.equal(admission.psiThresholds.memorySomeAvg10, 55);
    assert.equal(admission.psiThresholds.memoryFullAvg10, 25);

    // Runner compactAtTokens (policy.json > settings.json) & modelMap/defaultModel hot-reloaded
    assert.equal(readRuntimeCompactAtTokens({ dbPath, settingsPath, env }), 175_000);
    assert.equal(resolveActorModel(null, env, { dbPath }), 'google/gemini-2.5-pro');
    assert.equal(resolveActorModel('legacy/v1', env, { dbPath }), 'anthropic/claude-sonnet');

    // Runner daemon hot-reloaded maxConcurrency & runtimePolicy without restart!
    assert.equal(runner.maxConcurrency, 12);
    assert.equal(runner.getSnapshot().maxConcurrency, 12);
    assert.equal(registry.policyName, 'sticky-hrw');
    assert.ok(events.some((e) => e.event === 'runner.policy.reloaded' && e.field === 'runnerMaxConcurrency'));
    assert.ok(events.some((e) => e.event === 'runner.policy.reloaded' && e.field === 'runtimePolicy'));
  });

  it('hot-reloads running runner-daemon into schedule-window + runnerMaxConcurrency=2 via PolicyStore without restart, retains working policy on bad schedule, and honors startup precedence', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-runner-shift-hotreload-'));
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    const sockPath = path.join(dir, 'kernel.sock');
    const schedulePath = path.join(dir, 'shift-schedule.json');
    const rtAHome = path.join(dir, 'home-a');
    const rtBHome = path.join(dir, 'home-b');
    const rtCHome = path.join(dir, 'home-c');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.mkdirSync(rtAHome, { recursive: true });
    fs.mkdirSync(rtBHome, { recursive: true });
    fs.mkdirSync(rtCHome, { recursive: true });

    fs.writeFileSync(
      schedulePath,
      JSON.stringify(
        {
          version: 1,
          timezone: 'UTC',
          maxJitterMinutes: 0,
          shifts: [
            { runtimeId: 'acct-a', activeStart: '00:00', drainStart: '08:00', shiftEnd: '09:00', maxConcurrency: 2 },
            { runtimeId: 'acct-b', activeStart: '08:00', drainStart: '16:00', shiftEnd: '17:00', maxConcurrency: 2 },
            { runtimeId: 'acct-c', activeStart: '16:00', drainStart: '23:00', shiftEnd: '23:59', maxConcurrency: 2 },
          ],
        },
        null,
        2,
      ),
      'utf8',
    );

    const runtimesJson = JSON.stringify([
      { id: 'acct-a', seedHomeDir: rtAHome, upstreamProxyUrl: 'http://127.0.0.1:18101', enabled: true, maxConcurrency: 4, weight: 1 },
      { id: 'acct-b', seedHomeDir: rtBHome, upstreamProxyUrl: 'http://127.0.0.1:18102', enabled: true, maxConcurrency: 4, weight: 1 },
      { id: 'acct-c', seedHomeDir: rtCHome, upstreamProxyUrl: 'http://127.0.0.1:18103', enabled: true, maxConcurrency: 4, weight: 1 },
    ]);

    // Use LEAF_STATE_DB only (no LEAF_DATA_DIR / LEAF_POLICY_FILE) to also prove canonical 4-daemon resolution parity
    const env: NodeJS.ProcessEnv = {
      HOME: dir,
      LEAF_WORKTREE_ROOT: dir,
      LEAF_STATE_DB: dbPath,
      LEAF_RUNNER_MAX_CONCURRENCY: '6',
      LEAF_RUNTIME_POLICY: 'default',
      LEAF_DELEGATE_AGY_ACCOUNTS_JSON: runtimesJson,
    };

    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, walCheckpointIntervalMs: 0, env, logStream: { write: () => {} } });
    await server.start();
    cleanups.push(async () => {
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    // Verify canonical resolvePolicyFilePath parity across Kernel, Gateway, and Execd via LEAF_STATE_DB
    const expectedPolicyPath = path.join(dir, 'policy.json');
    assert.equal(server.policyStore.policyPath, expectedPolicyPath);
    const gwCfg = loadGatewayConfig({}, env);
    assert.equal(gwCfg.policyFilePath, expectedPolicyPath);
    const admission = createAdmissionController({ env });
    assert.equal(admission.psiThresholds.cpuSomeAvg10, 60);

    const events: Array<Record<string, unknown>> = [];
    const runner = await startRunnerLoop({
      dbPath,
      tracesDir,
      socketPath: sockPath,
      runnerId: 'runner-shift-live',
      pollMs: 25,
      autoDispatch: false,
      env,
      emitLogs: false,
      onEvent: (ev) => events.push(ev),
    });
    cleanups.push(async () => {
      await runner.stop('test_done');
    });

    const readyEv = events.find((e) => e.event === 'runner.ready');
    assert.ok(readyEv);
    assert.equal(readyEv.runtimePolicy, 'default');
    assert.equal(readyEv.runtimeCount, 3);
    assert.equal(runner.maxConcurrency, 6);

    // Write schedule-window + scheduleConfigPath + runnerMaxConcurrency=2 via PolicyStore
    const policyStore = new PolicyStore({ dbPath, env });
    assert.equal(policyStore.policyPath, expectedPolicyPath);
    policyStore.update(
      {
        runnerMaxConcurrency: 2,
        psiThresholds: { cpuSomeAvg10: 77 },
        runtimePolicy: {
          selector: 'schedule-window',
          scheduleConfigPath: schedulePath,
          emergencyStandbyCap: 2,
          emergencyStandbyTtlMs: 600_000,
          idleCacheTtlMs: { coordinator: 1_200_000, persistent_worker: 600_000 },
        },
      },
      { actorId: 'root' },
    );

    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(expectedPolicyPath).mode & 0o777, 0o640);
    }

    await waitFor(() => runner.maxConcurrency === 2 && admission.psiThresholds.cpuSomeAvg10 === 77 &&
      events.some((e) => e.event === 'runner.policy.reloaded' && e.next === 'schedule-window') &&
      events.some((e) => e.event === 'runner.policy.reloaded' && e.field === 'runnerMaxConcurrency' && e.previous === 6 && e.next === 2), 3000, 'schedule cutover');

    assert.equal(runner.maxConcurrency, 2);
    assert.equal(runner.getSnapshot().maxConcurrency, 2);
    assert.equal(admission.psiThresholds.cpuSomeAvg10, 77);
    const reloadedPolicyEv = events.find(
      (e) => e.event === 'runner.policy.reloaded' && e.field === 'runtimePolicy' && e.next === 'schedule-window',
    );
    assert.ok(reloadedPolicyEv, 'expected runner.policy.reloaded for schedule-window');
    assert.equal(reloadedPolicyEv.previous, 'default');
    assert.equal(reloadedPolicyEv.scheduleConfigPath, schedulePath);
    assert.ok(
      events.some(
        (e) =>
          e.event === 'runner.policy.reloaded' &&
          e.field === 'runnerMaxConcurrency' &&
          e.previous === 6 &&
          e.next === 2,
      ),
    );

    // Fail-safe: point scheduleConfigPath to a missing file -> retains previous working schedule-window + emits critical alert, NEVER crashes
    policyStore.update(
      {
        runtimePolicy: {
          selector: 'schedule-window',
          scheduleConfigPath: path.join(dir, 'does-not-exist-shifts.json'),
        },
      },
      { actorId: 'root' },
    );
    await waitFor(() => events.some((e) => e.event === 'runner.policy.reload_failed'), 3000, 'missing schedule');

    assert.equal(runner.getSnapshot().state, 'running');
    const failEv = events.find((e) => e.event === 'runner.policy.reload_failed');
    assert.ok(failEv, 'expected runner.policy.reload_failed critical event');
    assert.equal(failEv.level, 'critical');
    assert.equal(failEv.retainedPolicy, 'schedule-window');
    assert.ok(
      events.some(
        (e) => e.event === 'runner.runtime_registry.alert' && e.level === 'critical' && e.code === 'shift_schedule_load_error',
      ),
    );

    // Restore valid policy.json and verify initial startup precedence: explicit opts > policy.json > LEAF_* env
    policyStore.update(
      {
        runnerMaxConcurrency: 3,
        runtimePolicy: { selector: 'schedule-window', scheduleConfigPath: schedulePath },
      },
      { actorId: 'root' },
    );

    const startupEvents: Array<Record<string, unknown>> = [];
    const runnerFromPolicy = await startRunnerLoop({
      dbPath,
      tracesDir,
      socketPath: sockPath,
      runnerId: 'runner-startup-policy',
      pollMs: 25,
      autoDispatch: false,
      env,
      emitLogs: false,
      onEvent: (ev) => startupEvents.push(ev),
    });
    cleanups.push(async () => {
      await runnerFromPolicy.stop('test_done');
    });
    assert.equal(runnerFromPolicy.maxConcurrency, 3);
    assert.equal(startupEvents.find((e) => e.event === 'runner.ready')?.runtimePolicy, 'schedule-window');

    const runnerExplicitOpt = await startRunnerLoop({
      dbPath,
      tracesDir,
      socketPath: sockPath,
      runnerId: 'runner-startup-explicit',
      maxConcurrency: 5,
      pollMs: 25,
      autoDispatch: false,
      env,
      emitLogs: false,
    });
    cleanups.push(async () => {
      await runnerExplicitOpt.stop('test_done');
    });
    assert.equal(runnerExplicitOpt.maxConcurrency, 5);
  });

  it('preserves inFlight leases, 429 cooldowns, and 403 sentinels across RuntimeRegistry.setPolicy and soft-clamps RunnerSlotManager.setMaxConcurrency', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-setpolicy-softclamp-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const h1 = path.join(dir, 'h1');
    const h2 = path.join(dir, 'h2');
    const h3 = path.join(dir, 'h3');
    fs.mkdirSync(h1, { recursive: true });
    fs.mkdirSync(h2, { recursive: true });
    fs.mkdirSync(h3, { recursive: true });

    let nowMs = Date.UTC(2026, 11, 11, 10, 0, 0);
    const registry = new RuntimeRegistry({
      profiles: [
        { id: 'rt-1', agentType: 'agy', seedHomeDir: h1, upstreamProxyUrl: 'http://127.0.0.1:18201', enabled: true, maxConcurrency: 3, weight: 1 },
        { id: 'rt-2', agentType: 'agy', seedHomeDir: h2, upstreamProxyUrl: 'http://127.0.0.1:18202', enabled: true, maxConcurrency: 3, weight: 1 },
        { id: 'rt-3', agentType: 'agy', seedHomeDir: h3, upstreamProxyUrl: 'http://127.0.0.1:18203', enabled: true, maxConcurrency: 3, weight: 1 },
      ],
      policy: new DefaultFirstEnabledPolicy(),
      dataDir: dir,
      now: () => nowMs,
    });

    const acq = registry.acquire({
      agentType: 'agy',
      actorId: 'actor-1',
      priorRuntimeId: null,
      priorSessionId: null,
      priorLastTurnAtMs: null,
      priorCompacted: false,
      nowMs,
    });
    assert.equal(acq.ok, true);
    assert.equal(acq.lease.runtime.id, 'rt-1');

    registry.recordRateLimit429('rt-2', { nowMs });
    const fatalRes = registry.recordAccountFatal403('rt-3', { reason: 'account_suspended', nowMs });
    assert.ok(fatalRes.sentinelPath && fs.existsSync(fatalRes.sentinelPath));

    // Swap policy atomically to ScheduleWindowRotationPolicy
    registry.setPolicy(
      new ScheduleWindowRotationPolicy({
        timezone: 'UTC',
        maxJitterMinutes: 0,
        shifts: [
          { runtimeId: 'rt-1', activeStart: '00:00', drainStart: '12:00', shiftEnd: '13:00' },
          { runtimeId: 'rt-2', activeStart: '08:00', drainStart: '20:00', shiftEnd: '21:00' },
          { runtimeId: 'rt-3', activeStart: '12:00', drainStart: '23:00', shiftEnd: '23:59' },
        ],
      }),
    );

    assert.equal(registry.policyName, 'schedule-window');
    const snaps = registry.getSnapshots('agy', nowMs);
    assert.equal(snaps.find((s) => s.profile.id === 'rt-1')?.inFlight, 1);
    assert.equal(snaps.find((s) => s.profile.id === 'rt-2')?.state, 'cooldown');
    assert.equal(snaps.find((s) => s.profile.id === 'rt-3')?.state, 'halted_fatal');
    acq.lease.release();
    assert.equal(registry.getSnapshots('agy', nowMs).find((s) => s.profile.id === 'rt-1')?.inFlight, 0);

    // RunnerSlotManager.setMaxConcurrency soft clamp: never aborts in-flight slots
    const mgr = new RunnerSlotManager(4);
    const releases: Array<() => void> = [];
    for (const id of ['a1', 'a2', 'a3']) {
      assert.equal(
        mgr.launch(id, `s-${id}`, () => new Promise<void>((resolve) => { releases.push(resolve); })),
        true,
      );
    }
    assert.equal(mgr.inFlightCount, 3);

    mgr.setMaxConcurrency(2);
    assert.equal(mgr.maxConcurrency, 2);
    assert.equal(mgr.inFlightCount, 3);
    for (const id of ['a1', 'a2', 'a3']) {
      assert.equal(mgr.getSlot(id)?.abort.signal.aborted, false, `${id} must NOT be aborted on soft clamp`);
    }
    assert.equal(mgr.canAcceptMore(), false);
    assert.equal(mgr.availableSlots(), 0);
    assert.equal(mgr.launch('a4', 's-a4', async () => {}), false);

    // Release 2 of 3 slots -> drops below 2 -> new slot allowed
    const released = [mgr.getSlot('a1')!.promise, mgr.getSlot('a2')!.promise];
    releases.shift()!();
    releases.shift()!();
    await Promise.all(released);
    assert.equal(mgr.inFlightCount, 1);
    assert.equal(mgr.canAcceptMore(), true);
    assert.equal(mgr.availableSlots(), 1);
    assert.equal(mgr.launch('a4', 's-a4', async () => {}), true);
    releases.shift()!();
    await mgr.awaitDrain({ drainGraceMs: 500, abortGraceMs: 500 });
  });

  it('supports two-step selector -> scheduleConfigPath cutover, in-place schedule JSON edit hot-reload, startup recovery, and override verification', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-twostep-schedule-'));
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    const sockPath = path.join(dir, 'kernel.sock');
    const schedulePath = path.join(dir, 'shift-schedule.json');
    const rtAHome = path.join(dir, 'home-a');
    const rtBHome = path.join(dir, 'home-b');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.mkdirSync(rtAHome, { recursive: true });
    fs.mkdirSync(rtBHome, { recursive: true });

    const runtimesJson = JSON.stringify([
      { id: 'acct-a', seedHomeDir: rtAHome, upstreamProxyUrl: 'http://127.0.0.1:18301', enabled: true, maxConcurrency: 4, weight: 1 },
      { id: 'acct-b', seedHomeDir: rtBHome, upstreamProxyUrl: 'http://127.0.0.1:18302', enabled: true, maxConcurrency: 4, weight: 1 },
    ]);
    const env: NodeJS.ProcessEnv = {
      HOME: dir,
      LEAF_WORKTREE_ROOT: dir,
      LEAF_DATA_DIR: dir,
      LEAF_STATE_DB: dbPath,
      LEAF_RUNTIME_POLICY: 'default',
      LEAF_DELEGATE_AGY_ACCOUNTS_JSON: runtimesJson,
    };

    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, walCheckpointIntervalMs: 0, env, logStream: { write: () => {} } });
    await server.start();
    cleanups.push(async () => {
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const events: Array<Record<string, unknown>> = [];
    const runner = await startRunnerLoop({
      dbPath,
      tracesDir,
      socketPath: sockPath,
      runnerId: 'runner-twostep',
      pollMs: 25,
      autoDispatch: false,
      env,
      emitLogs: false,
      onEvent: (ev) => events.push(ev),
    });
    cleanups.push(async () => { await runner.stop('test_done'); });

    const policyStore = new PolicyStore({ dataDir: dir });

    // Step 1: set selector = schedule-window BEFORE scheduleConfigPath exists -> fails safe, retains default
    policyStore.update({ runtimePolicy: { selector: 'schedule-window' } }, { actorId: 'root' });
    await waitFor(() => events.some((e) => e.event === 'runner.policy.reload_failed'), 3000, 'incomplete selector');
    assert.ok(events.some((e) => e.event === 'runner.policy.reload_failed' && e.retainedPolicy === 'default'));

    // Step 2: write schedule file & set scheduleConfigPath -> cleanly hot-reloads into schedule-window
    const scheduleV1 = {
      version: 1,
      timezone: 'UTC',
      maxJitterMinutes: 0,
      shifts: [
        { runtimeId: 'acct-a', activeStart: '00:00', drainStart: '12:00', shiftEnd: '13:00', maxConcurrency: 2 },
        { runtimeId: 'acct-b', activeStart: '12:00', drainStart: '23:00', shiftEnd: '23:59', maxConcurrency: 2 },
      ],
    };
    fs.writeFileSync(schedulePath, JSON.stringify(scheduleV1, null, 2), 'utf8');
    policyStore.update(
      { runtimePolicy: { selector: 'schedule-window', scheduleConfigPath: schedulePath } },
      { actorId: 'root' },
    );
    await waitFor(() => events.some((e) => e.event === 'runner.policy.reloaded' && e.field === 'runtimePolicy'),
      3000, 'schedule configured');
    const reloadsAfterStep2 = events.filter((e) => e.event === 'runner.policy.reloaded' && e.field === 'runtimePolicy');
    assert.equal(reloadsAfterStep2.length, 1);
    assert.equal(reloadsAfterStep2[0]!.next, 'schedule-window');

    // Step 3: in-place edit of schedule JSON without touching policy.json -> hot-reloads automatically!
    const scheduleV2 = {
      ...scheduleV1,
      shifts: [
        { runtimeId: 'acct-a', activeStart: '00:00', drainStart: '11:00', shiftEnd: '12:00', maxConcurrency: 3 },
        { runtimeId: 'acct-b', activeStart: '11:00', drainStart: '23:00', shiftEnd: '23:59', maxConcurrency: 3 },
      ],
    };
    fs.writeFileSync(schedulePath, JSON.stringify(scheduleV2, null, 2), 'utf8');
    await waitFor(() => events.filter((e) => e.event === 'runner.policy.reloaded' && e.field === 'runtimePolicy').length >= 2,
      3000, 'schedule edited in place');
    const reloadsAfterInPlace = events.filter((e) => e.event === 'runner.policy.reloaded' && e.field === 'runtimePolicy');
    assert.ok(reloadsAfterInPlace.length >= 2, 'Expected in-place schedule JSON edit to trigger runner.policy.reloaded');

    // Verify emergencyStandbyCap / emergencyStandbyTtlMs / idleCacheTtlMs overrides take effect
    const overriddenCfg = loadShiftScheduleConfig(env, {
      scheduleConfigPath: schedulePath,
      emergencyStandbyCap: 2,
      emergencyStandbyTtlMs: 420_000,
      idleCacheTtlMs: { coordinator: 120_000, persistent_worker: 60_000, ephemeral: 0 },
    });
    assert.equal(overriddenCfg.emergencyStandbyMaxConcurrency, 2);
    assert.equal(overriddenCfg.emergencyStandbyTtlMs, 420_000);
    assert.deepEqual(overriddenCfg.idleCacheTtlMs, { coordinator: 120_000, persistent_worker: 60_000, ephemeral: 0 });
    const shiftPol = new ScheduleWindowRotationPolicy(overriddenCfg);
    const nowUtc = Date.UTC(2026, 11, 11, 2, 0, 0); // acct-a ACTIVE, acct-b RESTING
    const standbyOutcome = shiftPol.select(
      [
        { profile: { id: 'acct-a', agentType: 'agy', seedHomeDir: rtAHome, enabled: true, maxConcurrency: 4, weight: 1 }, state: 'halted_fatal', lastUsedAt: null, last429At: null, haltReason: null, haltErrorCode: null, available: 0, inFlight: 0, consecutive429s: 0, cooldownUntil: null, haltedAt: nowUtc },
        { profile: { id: 'acct-b', agentType: 'agy', seedHomeDir: rtBHome, enabled: true, maxConcurrency: 4, weight: 1 }, state: 'active', lastUsedAt: null, last429At: null, haltReason: null, haltErrorCode: null, available: 4, inFlight: 0, consecutive429s: 0, cooldownUntil: null, haltedAt: null },
      ],
      { agentType: 'agy', actorId: 'root', actorKind: 'root', priorRuntimeId: null, priorSessionId: null, priorLastTurnAtMs: null, priorCompacted: false, nowMs: nowUtc },
    );
    assert.equal(standbyOutcome.ok, true);
    const standbyState = shiftPol.getEmergencyStandbyState(nowUtc);
    assert.equal(standbyState?.maxConcurrency, 2);
    assert.equal(standbyState ? standbyState.expiresAt - standbyState.activatedAt : 0, 420_000);

    // Startup failure recovery: boot with broken schedule -> repair file in-place -> recovers automatically
    fs.writeFileSync(schedulePath, '{ broken json', 'utf8');
    const recoveryEvents: Array<Record<string, unknown>> = [];
    const runnerRecover = await startRunnerLoop({
      dbPath,
      tracesDir,
      socketPath: sockPath,
      runnerId: 'runner-boot-recover',
      pollMs: 25,
      autoDispatch: false,
      env,
      emitLogs: false,
      onEvent: (ev) => recoveryEvents.push(ev),
    });
    cleanups.push(async () => { await runnerRecover.stop('test_done'); });
    assert.equal(recoveryEvents.find((e) => e.event === 'runner.ready')?.runtimePolicy, 'default');

    fs.writeFileSync(schedulePath, JSON.stringify(scheduleV2, null, 2), 'utf8');
    await waitFor(() => recoveryEvents.some((e) => e.event === 'runner.policy.reloaded' && e.next === 'schedule-window'),
      3000, 'schedule repaired');
    assert.ok(
      recoveryEvents.some((e) => e.event === 'runner.policy.reloaded' && e.field === 'runtimePolicy' && e.next === 'schedule-window'),
      'Expected startup-failed schedule policy to auto-recover when schedule file is repaired',
    );
  });

  it('wakes saturated runner dispatch immediately when runnerMaxConcurrency is bumped via policy.json', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-saturated-bump-'));
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    const sockPath = path.join(dir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const env: NodeJS.ProcessEnv = { HOME: dir, LEAF_WORKTREE_ROOT: dir, LEAF_DATA_DIR: dir, LEAF_STATE_DB: dbPath, LEAF_RUNNER_MAX_CONCURRENCY: '1' };
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, walCheckpointIntervalMs: 0, env, logStream: { write: () => {} } });
    await server.start();
    const client = new KernelClient(sockPath);
    await client.connect();
    for (const id of ['actor-1', 'actor-2']) {
      await client.request({ op: 'actor.upsert', actor: { id, kind: 'worker', name: id, status: 'idle' } });
      await client.request({
        op: 'inbox.post',
        message: { targetActorId: id, senderId: 'user', kind: 'user_message', readUrgency: 'now', payload: { text: `hi ${id}` } },
      });
    }
    await client.close();
    cleanups.push(async () => {
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const started: string[] = [];
    const resolvers = new Map<string, () => void>();
    const runner = await startRunnerLoop({
      dbPath,
      tracesDir,
      socketPath: sockPath,
      runnerId: 'runner-saturated',
      pollMs: 60_000, // Long pollMs proves wakeup is driven by setMaxConcurrency(), NOT poll interval
      autoDispatch: true,
      env,
      emitLogs: false,
      runTurn: async (cfg) => {
        started.push(cfg.actorId);
        await new Promise<void>((resolve) => { resolvers.set(cfg.actorId, resolve); });
        return {
          status: 'completed',
          actorId: cfg.actorId,
          sessionId: cfg.sessionId,
          turnId: cfg.turnId ?? 't1',
          stepsCompleted: 1,
          drainedInboxSeqs: [],
          readTraceBodies: {},
          sealedCalls: 0,
          storeStats: { sqliteReads: 0, casReads: 0, casHits: 0, expiredPlaceholders: 0, ipcReads: 0 as const },
          ipcSent: {},
          committedSeq: 0,
        };
      },
    });
    cleanups.push(async () => {
      for (const r of resolvers.values()) r();
      await runner.stop('test_done');
    });

    // Wait for first actor to saturate concurrency=1
    await waitFor(() => started.length > 0, 1500, 'first actor occupying the only slot');
    assert.equal(started.length, 1);
    assert.equal(runner.getSnapshot().inFlightCount, 1);

    // Bump runnerMaxConcurrency to 2 via policy.json -> should wake dispatch within ~400ms (well before 60s pollMs!)
    new PolicyStore({ dataDir: dir }).update({ runnerMaxConcurrency: 2 }, { actorId: 'root' });
    await waitFor(() => started.length >= 2, 1500, 'dispatch after concurrency increase');
    assert.equal(started.length, 2, 'Expected saturated runner to wake and launch 2nd actor after concurrency bump');
    for (const r of resolvers.values()) r();
  });

  it('supports root agent1 token minting without LEAF_ROOT_ALLOWED_ACTORS, dotted modelMap CLI, strict CLI arg validation, Gateway/Feishu dynamic hot-reload, and execd defense-in-depth', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-p0p2-regressions-'));
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    const sockPath = path.join(dir, 'kernel.sock');
    const rootA = path.join(dir, 'root-a');
    const rootB = path.join(dir, 'root-b');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.mkdirSync(rootA, { recursive: true });
    fs.mkdirSync(rootB, { recursive: true });
    const secret = 'agent1-root-secret-0123456789abcdef';

    // 1. Root agent1 token minting WITHOUT LEAF_ROOT_ALLOWED_ACTORS
    const toolEnv = buildToolRuntimeEnv({
      dbPath,
      tracesDir,
      socketPath: sockPath,
      actorId: 'agent1',
      actorKind: 'root',
      worktreeRoot: dir,
      env: { LEAF_ROOT_TOKEN_SECRET: secret },
    });
    assert.ok(toolEnv.LEAF_ROOT_TOKEN, 'Expected LEAF_ROOT_TOKEN minted for root agent1 without LEAF_ROOT_ALLOWED_ACTORS');
    assert.equal(verifyRootToken(toolEnv.LEAF_ROOT_TOKEN, secret).ok, true);

    const workerEnv = buildToolRuntimeEnv({
      dbPath,
      tracesDir,
      socketPath: sockPath,
      actorId: 'worker-1',
      actorKind: 'worker',
      worktreeRoot: dir,
      env: { LEAF_ROOT_TOKEN_SECRET: secret },
    });
    assert.equal(workerEnv.LEAF_ROOT_TOKEN, undefined);

    const agyEnv = await buildAgyChildEnv({
      baseEnv: { LEAF_ROOT_TOKEN_SECRET: secret },
      actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle', parentId: null, projectId: null, model: null, workDir: dir, readOnly: false, budgetCents: 0, spentCents: 0, createdAt: 0, updatedAt: 0 } as never,
      client: { socketPath: sockPath } as never,
      store: { dbPath } as never,
      tracesDir,
      cwd: dir,
      turnId: 'turn-1',
      runtime: null,
    });
    assert.ok(agyEnv.LEAF_ROOT_TOKEN, 'Expected buildAgyChildEnv to mint LEAF_ROOT_TOKEN for root agent1');
    assert.equal(agyEnv.LEAF_ROOT_TOKEN_SECRET, undefined);

    // 2. ctx policy auto-mints 60s token from LEAF_ROOT_TOKEN_SECRET + dotted modelMap set/unset + strict arg validation
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, walCheckpointIntervalMs: 0, rootTokenSecret: secret, env: { HOME: dir, LEAF_DATA_DIR: dir }, logStream: { write: () => {} } });
    await server.start();
    const client = new KernelClient(sockPath);
    await client.connect();
    await client.request({ op: 'actor.upsert', actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle' } });
    await client.close();
    cleanups.push(async () => {
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const autoMintEnv: NodeJS.ProcessEnv = {
      LEAF_DATA_DIR: dir,
      LEAF_STATE_DB: dbPath,
      LEAF_KERNEL_SOCK: sockPath,
      LEAF_ACTOR_ID: 'agent1',
      LEAF_ROOT_TOKEN_SECRET: secret,
    };
    const dotSet = await runLeafPolicyMain(['set', 'modelMap.claude-3.5-sonnet', 'anthropic/claude-sonnet-4', '--json'], { env: autoMintEnv });
    assert.equal(dotSet.exitCode, 0, dotSet.stderr);
    const dotSnap = JSON.parse(dotSet.stdout) as { policy: { modelMap?: Record<string, string> } };
    assert.deepEqual(dotSnap.policy.modelMap, { 'claude-3.5-sonnet': 'anthropic/claude-sonnet-4' });

    const dotUnset = await runLeafPolicyMain(['set', 'modelMap.claude-3.5-sonnet', '--unset', '--json'], { env: autoMintEnv });
    assert.equal(dotUnset.exitCode, 0, dotUnset.stderr);
    assert.equal((JSON.parse(dotUnset.stdout) as { policy: { modelMap?: unknown } }).policy.modelMap, undefined);

    // Reject extra positional args & --expected-revision on get/diff (POSIX usage exit code 2)
    assert.equal((await runLeafPolicyMain(['get', 'extraArg'], { env: autoMintEnv })).exitCode, 2);
    assert.equal((await runLeafPolicyMain(['get', '--expected-revision', '0'], { env: autoMintEnv })).exitCode, 2);
    assert.equal((await runLeafPolicyMain(['diff', 'defaultModel', 'openai/gpt-5', '--expected-revision', '0'], { env: autoMintEnv })).exitCode, 2);
    assert.equal((await runLeafPolicyMain(['diff', 'defaultModel', 'openai/gpt-5', 'extraArg'], { env: autoMintEnv })).exitCode, 2);

    // 3. Gateway dynamic defaultModel / availableModels + FeishuAdapter dynamic workFileRoots
    const settingsPath = path.join(dir, 'settings.json');
    fs.writeFileSync(settingsPath, JSON.stringify({ defaultModel: 'settings/model' }), 'utf8');
    new PolicyStore({ dataDir: dir }).update({ workFileRoots: [rootA] }, { actorId: 'agent1' });
    const gwEnv: NodeJS.ProcessEnv = {
      HOME: dir,
      LEAF_WORKTREE_ROOT: dir,
      LEAF_DATA_DIR: dir,
      LEAF_STATE_DB: dbPath,
      LEAF_SETTINGS_PATH: settingsPath,
      LEAF_DEFAULT_MODEL: 'env/model',
    };
    const gw = await startGateway({ host: '127.0.0.1', port: 0, stateDbPath: dbPath, tracesDir, socketPath: sockPath, settingsPath, env: gwEnv });
    cleanups.push(async () => { await gw.close(); });
    assert.equal(gw.config.defaultModel, 'env/model');
    assert.deepEqual(gw.config.workFileRoots, [path.resolve(rootA)]);

    // A policy update should refresh the Gateway model list and Feishu upload roots.
    const feishu = new FeishuAdapter({
      appId: 'cli_test',
      appSecret: 'sec_test',
      getWorkFileRoots: () => gw.config.workFileRoots,
    });
    const fileInB = path.join(rootB, 'report.txt');
    fs.writeFileSync(fileInB, 'hello', 'utf8');

    new PolicyStore({ dataDir: dir }).update(
      {
        defaultModel: 'policy/hot-model',
        modelMap: { 'alias/v1': 'policy/mapped-model' },
        workFileRoots: [rootB],
      },
      { actorId: 'agent1' },
    );
    await waitFor(() => gw.config.defaultModel === 'policy/hot-model' && gw.config.workFileRoots.includes(path.resolve(rootB)),
      3000, 'gateway configured');

    assert.equal(gw.config.defaultModel, 'policy/hot-model');
    assert.ok(gw.config.availableModels.includes('policy/hot-model'));
    assert.ok(gw.config.availableModels.includes('policy/mapped-model'));

    // FeishuAdapter dynamic workFileRoots now permits rootB (and denies rootA)
    const cfgInternal = (feishu as unknown as { config: { uploadRoots: string[] } }).config;
    assert.ok(cfgInternal.uploadRoots.includes(path.resolve(rootB)));
    assert.ok(!cfgInternal.uploadRoots.includes(path.resolve(rootA)));

    // 4. execd defense-in-depth: policy.json in denyWrite, policy.get/diff/set excluded from WORKER_ALLOWED_KERNEL_OPS, unconditional actorId pinning
    assert.equal(WORKER_ALLOWED_KERNEL_OPS.has('policy.get'), false);
    assert.equal(WORKER_ALLOWED_KERNEL_OPS.has('policy.diff'), false);
    assert.equal(WORKER_ALLOWED_KERNEL_OPS.has('policy.set'), false);
    const sanPolicy = sanitizeWorkerKernelRequest(
      { op: 'policy.get' },
      { actorId: 'agent1', parentId: null, actorKind: 'root' },
      ROOT_ALLOWED_KERNEL_OPS,
    );
    assert.equal(sanPolicy.ok, true);
    if (sanPolicy.ok) assert.equal(sanPolicy.sanitized.actorId, 'agent1');

    const prepared = await prepareWorkerProxySandboxPolicy(
      { actorId: 'worker-1', actorKind: 'worker', parentId: 'agent1', cwd: dir, sandbox: createSandboxDriver({ mode: 'local' }), worktreeRoot: dir, writeScope: ['.'], env: { LEAF_DATA_DIR: dir, LEAF_STATE_DB: dbPath } },
      dir,
    );
    if (prepared.ctxProxy) await prepared.ctxProxy.close();
    assert.ok(
      prepared.policy.denyWrite?.some((p) => p.endsWith('policy.json')),
      'Expected resolved policy.json in worker denyWrite list',
    );
  });
});

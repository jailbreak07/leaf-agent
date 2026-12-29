import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it, type TestContext } from 'node:test';
import { buildPersistentDelegateKey, type RetainedDelegateSession } from '../../execd/src/delegate/persistent-pool.ts';
import { createExecdDaemon } from '../../execd/src/index.ts';
import { KernelClient } from '../../kernel/src/index.ts';
import { readRuntimeStateSnapshotSync } from '../../platform/src/index.ts';
import { resolveSlotReauthEpoch } from '../../runner/src/harness-turn-executors.ts';
import { createRunnerHarnessRegistry, type DelegateExecutionRequest, type PersistentCliSessionHandle, PersistentWorkerLifecycleManager, resolveLocalRuntimeEnv, runTurnLoop } from '../../runner/src/index.ts';
import { RuntimeRegistry } from '../../runner/src/runtime-registry.ts';
import { clearCliOnboardingActionsForTests, type CliOnboardingActionJob, createExecdSlotReauthenticatedHook, type GatewayCliOnboardingActionRunner, type GatewaySlotReauthenticatedHook } from '../src/index.ts';
import { waitFor } from './helpers/async.ts';
import { seedDefaultActors } from './helpers/fixtures.ts';
import { fetchJson, postJson } from './helpers/http.ts';
import { startGatewayStack } from './helpers/stack.ts';
import { createTmpDirTracker, writeJson } from './helpers/tmp.ts';

describe("Single-account CLI reauth eviction and stale handle rotation", () => {
  async function singleAccount(t: TestContext, onSlotReauthenticated?: GatewaySlotReauthenticatedHook) {
    let finishLogin: (() => void) | undefined;
    const stack = await startGatewayStack({
      prefix: 'i5501-',
      createWorkDir: true,
      seed(db, paths) {
        seedDefaultActors(db);
        db.raw.prepare('UPDATE actors SET work_dir = ?').run(paths.workDir);
      },
      gatewayOptions({ dir, workDir }) {
        const bin = path.join(dir, 'bin');
        fs.mkdirSync(bin);
        if (process.platform === 'win32') fs.writeFileSync(path.join(bin, 'codex.cmd'), '@exit /b 0\r\n');
        else fs.writeFileSync(path.join(bin, 'codex'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
        return {
          env: { HOME: workDir, PATH: bin, LEAF_NODE_ID: 'local', LEAF_DATA_DIR: dir },
          onSlotReauthenticated,
          runCliOnboardingAction(_spec, _opts, callbacks) {
            finishLogin = () => callbacks.onFinish({ ok: true, exitCode: 0 });
            return { cancel() {} };
          },
        };
      },
    });
    t.after(async () => {
      await stack.cleanup();
      clearCliOnboardingActionsForTests();
    });
    const env = {
      HOME: stack.workDir, PATH: path.join(stack.dir, 'bin'), TMPDIR: stack.workDir,
      LEAF_DATA_DIR: stack.dir, LEAF_STATE_DB: stack.dbPath,
      LEAF_KERNEL_SOCK: stack.socketPath, LEAF_KERNEL_SOCKET: stack.socketPath, LEAF_TRACES_DIR: stack.tracesDir,
    };
    assert.equal(resolveLocalRuntimeEnv('codex', env), null);
    const reauth = async (duringLogin?: () => void) => {
      const url = stack.baseUrl + '/api/runtime-pools';
      const start = await postJson<{ job: CliOnboardingActionJob }>(url + '/local/codex:default/reauth', {});
      assert.equal(start.status, 200, start.rawText);
      assert.ok(finishLogin);
      duringLogin?.();
      finishLogin();
      finishLogin = undefined;
      const done = await waitFor(async () => {
        const result = await fetchJson<{ job: CliOnboardingActionJob }>(url + '/reauth/' + start.body.job.jobId);
        assert.equal(result.status, 200, result.rawText);
        return result.body.job.status === 'running' ? null : result;
      });
      assert.equal(done.body.job.status, 'succeeded', done.rawText);
      return done.body.job;
    };
    return { ...stack, env, reauth, statePath: path.join(stack.dir, 'runtime-state.json') };
  }

  function handle(worktreeRoot: string, cli = 'codex', runtimeId: string | null = null, reauthEpoch: number | null = null): PersistentCliSessionHandle {
    let closed = false;
    return {
      driverId: cli, continuationKey: cli, runtimeId, worktreeRoot, reauthEpoch, externalSessionId: 'session',
      abortTurn: () => assert.fail('reauth must not abort an active turn'),
      isExited: () => closed,
      closeProcess: () => { closed = true; },
    };
  }

  it('hibernates only the requested CLI default, letting in-flight turns finish and keeping their session IDs', async t => {
    const runner = new PersistentWorkerLifecycleManager({ env: {} });
    t.after(() => runner.shutdown());
    const { workDir, reauth } = await singleAccount(t, async ({ slotId, cli }) => ({
      recycledCount: (await runner.hibernateIdleSlotSessions(slotId, { cliFamily: cli })).length,
    }));
    const idle = handle(workDir, 'oar-codex');
    const active = handle(workDir);
    const waiting = handle(workDir);
    const opening = handle(workDir);
    const named = handle(workDir, 'codex', 'codex-2');
    const other = handle(workDir, 'claude');
    runner.beginTurn('opening', { turnId: 't1', driverId: 'codex', runtimeId: null });
    for (const [actorId, sessionHandle] of Object.entries({ idle, active, waiting, named, other })) {
      runner.beginTurn(actorId, { turnId: 't1', driverId: sessionHandle.driverId, runtimeId: sessionHandle.runtimeId });
      runner.attachSessionHandle(actorId, sessionHandle, { turnId: 't1' });
      if (sessionHandle === waiting) runner.registerCtxWait(actorId, 'w1');
      if (sessionHandle !== active) await runner.onTurnEnd(actorId, { turnId: 't1' });
    }
    const job = await reauth();
    assert.equal(job.processesRecycled, 1);
    assert.equal(idle.isExited(), true);
    assert.equal(runner.get('idle')?.state, 'hibernated');
    assert.equal(active.isExited(), false);
    await runner.onTurnEnd('active', { turnId: 't1', sessionHandle: active });
    assert.equal(active.isExited(), true);
    assert.equal(runner.get('active')?.sessionId, 'session');
    await runner.onTurnEnd('opening', { turnId: 't1', sessionHandle: opening });
    assert.equal(opening.isExited(), true);
    assert.equal(waiting.isExited(), false);
    runner.clearCtxWait('waiting', 'w1');
    assert.equal((await runner.hibernateIfEligible('waiting')).hibernated, true);
    assert.equal(waiting.isExited(), true);
    assert.equal(named.isExited(), false);
    assert.equal(other.isExited(), false);
  });

  it('blocks stale reuse during an idle probe and leaves a replacement handle intact', async t => {
    const gate = Promise.withResolvers<void>();
    let hold = false;
    const runner = new PersistentWorkerLifecycleManager({
      env: {},
      async processEnvelopeProbe() {
        if (hold) await gate.promise;
        return { alive: true, activeDescendantPids: [], checkedAt: Date.now() };
      },
    });
    t.after(() => runner.shutdown());
    for (const id of ['idle', 'racing']) {
      runner.beginTurn(id, { turnId: 't1', driverId: 'codex' });
      await runner.onTurnEnd(id, { turnId: 't1', sessionHandle: handle(process.cwd()) });
    }
    hold = true;
    const evicting = runner.hibernateIdleSlotSessions('codex:default', { cliFamily: 'codex' });
    const next = runner.beginTurn('racing', { turnId: 't2', driverId: 'codex' });
    hold = false;
    const fresh = handle(process.cwd());
    await runner.onTurnEnd('racing', { turnId: 't2', sessionHandle: fresh });
    gate.resolve();
    assert.deepEqual(await evicting, ['idle']);
    assert.equal(next.reusedWarmSession, false);
    assert.equal(next.resumeSessionId, 'session');
    assert.equal(runner.getLiveSessionHandle('racing'), fresh);
  });

  it('evicts implicit Execd slots immediately when idle and seals checked-out sessions on return', async t => {
    const rpcEnv = { LEAF_EXECD_AUTH_TOKEN: 'i5501-test', LEAF_EXECD_SOCK: '' };
    const { dir, env, workDir, reauth } = await singleAccount(t, createExecdSlotReauthenticatedHook(rpcEnv));
    const daemon = createExecdDaemon({
      socketPath: process.platform === 'win32' ? `\\\\.\\pipe\\leaf-${path.basename(dir)}` : path.join(dir, 'execd.sock'),
      authToken: rpcEnv.LEAF_EXECD_AUTH_TOKEN, sandboxMode: 'local', worktreeGc: false, env, log: () => {},
    });
    rpcEnv.LEAF_EXECD_SOCK = daemon.socketPath;
    await daemon.start();
    t.after(() => daemon.close());
    const pool = daemon.delegateAdapter.persistentPool;
    const sealed: string[] = [];
    const retain = async (actorId: string, provider = 'codex', runtimeId?: string) => {
      const key = buildPersistentDelegateKey({
        actorId, provider, runtimeId, worktreeRoot: workDir, sandboxMode: 'none', interactionMode: 'headless', bin: provider,
      });
      const entry: RetainedDelegateSession = {
        key, actorId, provider, seededHome: null, persistedSessionWatermark: 'wm', lastUsedAt: Date.now(),
        session: {
          isSealed: false, status: () => ({ value: { state: 'idle' } }),
          async seal() { sealed.push(actorId); },
        } as RetainedDelegateSession['session'],
      };
      await pool.retain(entry);
      return entry;
    };
    const idle = await retain('idle');
    const busy = await retain('busy', 'codex', '');
    await retain('other', 'claude');
    await retain('named', 'codex', 'codex-2');
    const checkout = (key: string) => pool.checkoutReusable(key, { persistedSessionWatermark: 'wm' });
    assert.equal(checkout(busy.key), busy);
    const job = await reauth();
    assert.equal(job.processesRecycled, 1);
    assert.deepEqual(sealed, ['idle']);
    assert.equal(checkout(idle.key), null);
    assert.equal(busy.evictOnRelease, true);
    await pool.retain(busy);
    assert.deepEqual(sealed, ['idle', 'busy']);
    assert.equal(checkout(busy.key), null);
    assert.equal(pool.size, 2);
  });

  it('rotates stale handles on the next turn even if the hook is absent and another CLI has flushed pools', async t => {
    const { dbPath, workDir, env, reauth, statePath } = await singleAccount(t);
    const runner = new PersistentWorkerLifecycleManager({ env });
    t.after(() => runner.shutdown());
    const runtimeId = resolveLocalRuntimeEnv('codex', env)?.id ?? null;
    const begin = (turnId: string) => runner.beginTurn('a1', {
      turnId, driverId: 'codex', runtimeId, worktreeRoot: workDir, resumeSessionId: 'session',
      reauthEpoch: resolveSlotReauthEpoch(dbPath, env, runtimeId, 'codex'),
    });
    const old = handle(workDir);
    begin('t1');
    await runner.onTurnEnd('a1', { turnId: 't1', sessionHandle: old });
    assert.equal(begin('t2').reusedWarmSession, true);
    await runner.onTurnEnd('a1', { turnId: 't2' });
    const job = await reauth();
    assert.ok(job.reauthEpoch);
    const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    state.runtimes['codex-2'] = { reauthEpoch: 100 };
    writeJson(statePath, { ...state, pools: { claude: ['claude-1'] } });
    assert.equal(readRuntimeStateSnapshotSync({ dataDir: env.LEAF_DATA_DIR }).pools.has('codex'), false);
    const next = begin('t3');
    assert.equal(next.reusedWarmSession, false);
    assert.equal(next.recycledReason, 'rescope_preserve_session');
    assert.equal(next.resumeSessionId, 'session');
    await next.detachedClosePromise;
    assert.equal(old.isExited(), true);
    assert.equal(resolveSlotReauthEpoch(dbPath, {}, undefined, 'codex'), job.reauthEpoch);
    assert.equal(resolveSlotReauthEpoch(null, { LEAF_RUNTIME_STATE_PATH: statePath }, null, 'oar-codex'), job.reauthEpoch);
    assert.equal(resolveSlotReauthEpoch(dbPath, env, null, 'claude'), null);
    assert.equal(resolveSlotReauthEpoch(dbPath, env, 'codex-2', 'codex'), null);
    const fresh = handle(workDir, 'codex', null, job.reauthEpoch);
    await runner.onTurnEnd('a1', { turnId: 't3', sessionHandle: fresh });
    assert.equal(begin('t4').sessionHandle, fresh);
  });

  it('loads the host reauth epoch in a native Runner turn and keeps the physical runtime unset', async t => {
    const { baseUrl, dbPath, socketPath, tracesDir, env, reauth } = await singleAccount(t);
    const workerLifecycle = new PersistentWorkerLifecycleManager({ env });
    t.after(() => workerLifecycle.shutdown());
    const harnessRegistry = createRunnerHarnessRegistry(env);
    const mock = harnessRegistry.require({ driverId: 'mock' });
    const open = t.mock.method(harnessRegistry.require({ driverId: 'codex' }), 'open', async (opts: Parameters<typeof mock.open>[0]) => {
      const spi = await mock.open(opts);
      const capabilities = { ...spi.capabilities, supportsPersistentSession: true };
      return new Proxy(spi, {
        get(target, prop) {
          if (prop === 'capabilities') return capabilities;
          const value = Reflect.get(target, prop, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    });
    const run = async (sessionId: string) => {
      const sent = await postJson(baseUrl + '/api/say', { text: 'test' });
      assert.equal(sent.status, 200, sent.rawText);
      const turn = await runTurnLoop({
        actorId: 'agent1', sessionId, model: 'codex-cli/default', runtimeMode: 'codex-cli',
        harnessDriverId: 'codex', harnessRegistry, workerLifecycle, env, dbPath, socketPath, tracesDir,
        retryMaxAttempts: 1, timeoutMs: 5000,
      });
      assert.equal(turn.status, 'completed', turn.reason);
      const retained = workerLifecycle.getLiveSessionHandle('agent1');
      assert.ok(retained);
      assert.equal(retained.runtimeId, null);
      return retained;
    };
    const old = await run('s1');
    assert.equal(old.reauthEpoch, null);
    await run('s2');
    assert.equal(open.mock.callCount(), 1);
    const job = await reauth();
    assert.ok(job.reauthEpoch);
    const fresh = await run('s3');
    assert.notEqual(fresh, old);
    assert.equal(fresh.reauthEpoch, job.reauthEpoch);
    assert.equal(open.mock.callCount(), 2);
  });

  it('forwards the default slot epoch from a real Runner turn to the Execd request', async t => {
    const { baseUrl, dbPath, socketPath, tracesDir, env, reauth } = await singleAccount(t);
    const job = await reauth();
    assert.ok(job.reauthEpoch);
    const sent = await postJson(baseUrl + '/api/say', { text: 'test' });
    assert.equal(sent.status, 200, sent.rawText);
    const requests: DelegateExecutionRequest[] = [];
    const turn = await runTurnLoop({
      actorId: 'agent1', sessionId: 's1', model: 'delegate:codex', env, dbPath, socketPath, tracesDir,
      delegateExecutor: { async runDelegate(req: DelegateExecutionRequest) {
        requests.push(req);
        return { exitCode: 0, text: 'done' };
      } },
    });
    assert.equal(turn.status, 'completed', turn.reason);
    assert.equal(requests[0]?.provider, 'codex');
    assert.equal(requests[0].runtimeId, undefined);
    assert.equal(requests[0].reauthEpoch, job.reauthEpoch);
  });

  it('clears a persisted host slot and runs the hook after pools change during the second login', async t => {
    const epochs: number[] = [];
    const { statePath, reauth } = await singleAccount(t, async ({ reauthEpoch }) => {
      epochs.push(reauthEpoch);
      return { recycledCount: 1 };
    });
    const first = await reauth();
    assert.ok(first.reauthEpoch);
    const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    state.runtimes['codex:default'].authQuarantinedAt = Date.now();
    state.runtimes['codex:default'].authQuarantineReason = 'expired';
    writeJson(statePath, state);
    const second = await reauth(() => {
      writeJson(statePath, { ...state, pools: { claude: ['claude-1'] } });
    });
    assert.equal(second.authCleared, true, second.message);
    assert.equal(second.slotStatus, 'healthy');
    assert.ok(second.reauthEpoch && second.reauthEpoch > first.reauthEpoch);
    assert.deepEqual(epochs, [first.reauthEpoch, second.reauthEpoch]);
    const updated = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    assert.deepEqual(updated.pools, { claude: ['claude-1'], codex: ['codex:default'] });
    assert.equal(updated.runtimes['codex:default'].reauthEpoch, second.reauthEpoch);
    assert.equal(updated.runtimes['codex:default'].authQuarantinedAt, undefined);
  });
});

describe("Fatal halt sentinel recovery and probation strike reset", () => {
  const { makeTmpDir, cleanup: cleanupTmpDirs } = createTmpDirTracker('leaf-i5528-');
  const gateways: Array<{ close: () => Promise<void> }> = [];

  afterEach(async () => {
    while (gateways.length > 0) await gateways.pop()!.close().catch(() => undefined);
    cleanupTmpDirs();
  });

  function makeFakeBin(tmp: string): string {
    const binDir = path.join(tmp, 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(path.join(binDir, 'codex'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    return binDir;
  }

  function makeRegistry(dataDir: string, seedHomeDir: string, runtimeId = 'codex-a'): RuntimeRegistry {
    return new RuntimeRegistry({
      dataDir,
      env: { LEAF_DATA_DIR: dataDir },
      profiles: [{
        id: runtimeId,
        agentType: 'codex',
        enabled: true,
        seedHomeDir,
        maxConcurrency: 1,
        weight: 1,
      }],
    });
  }

  function acquire(registry: RuntimeRegistry): ReturnType<RuntimeRegistry['acquire']> {
    return registry.acquire({
      agentType: 'codex',
      actorId: 'worker-i5528',
      actorKind: 'worker',
      priorRuntimeId: null,
      priorSessionId: null,
      priorLastTurnAtMs: null,
      priorCompacted: false,
      nowMs: Date.now(),
    });
  }

  describe('fatal halt recovery and probation reset', () => {
    it('clears the fatal sentinel through clear-auth, reauth, and engine.reset without a Runner restart', async () => {
      const tmp = makeTmpDir('fatal-');
      const seedHome = path.join(tmp, 'seed');
      fs.mkdirSync(seedHome, { recursive: true });
      const binDir = makeFakeBin(tmp);
      const poolsFile = path.join(tmp, 'slot-pools.json');
      writeJson(poolsFile, {
        pools: { codex: { slots: [{ id: 'codex-a', seedHomeDir: seedHome, enabled: true }] } },
      });

      const registry = makeRegistry(tmp, seedHome);
      registry.recordAccountFatal403('codex-a', {
        reason: 'account suspended',
        errorCode: 'ACCOUNT_FATAL_403',
        nowMs: Date.now(),
      });
      await registry.flushPersistedState();
      assert.equal(acquire(registry).ok, false);
      assert.equal(fs.existsSync(path.join(tmp, 'locks', 'runtime-halted-codex-a.json')), true);

      const controls: Array<{ onFinish: (outcome: { ok: boolean; exitCode: number | null; message?: string }) => void }> = [];
      const runner: GatewayCliOnboardingActionRunner = (_spec, _opts, callbacks) => {
        controls.push({ onFinish: callbacks.onFinish });
        return { cancel: () => undefined };
      };
      const stack = await startGatewayStack({
        dir: tmp,
        kernelOptions: { dataDir: tmp, disableTimers: true },
        gatewayOptions: {
          runCliOnboardingAction: runner,
          env: { HOME: tmp, PATH: binDir, LEAF_DATA_DIR: tmp, LEAF_NODE_ID: 'node-i5528', LEAF_SLOT_POOLS_FILE: poolsFile },
        },
      });
      gateways.push({ close: stack.cleanup });

      const peer = path.join(tmp, 'locks', 'runtime-halted-codex-b.json');
      writeJson(peer, { runtimeId: 'codex-b', agentType: 'codex', haltedAt: Date.now() });
      const haltPool = () => stack.kernel.scheduler.haltEngine({ engine: 'delegate:codex', reason: 'all_runtimes_halted_fatal' });
      const checkRecovered = () => {
        assert.equal(stack.kernel.scheduler.getEngineStatus('pool:codex').state, 'healthy');
        assert.equal(stack.kernel.scheduler.engineHealth.findHaltedForEngine('delegate:codex'), null);
        assert.equal(fs.existsSync(peer), true, 'only the authenticated slot may lose its sentinel');
      };
      haltPool();
      const clear = await postJson<{ ok: boolean; cleared: boolean; slot: { status: string } }>(
        `${stack.baseUrl}/api/runtime-pools/node-i5528/codex-a/clear-auth`,
        {},
      );
      assert.equal(clear.status, 200);
      assert.equal(clear.body.cleared, true);
      assert.equal(clear.body.slot.status, 'healthy');
      assert.equal(fs.existsSync(path.join(tmp, 'locks', 'runtime-halted-codex-a.json')), false);
      checkRecovered();
      const afterClear = acquire(registry);
      assert.equal(afterClear.ok, true, 'online Runner must recover after clear-auth');
      if (afterClear.ok) afterClear.lease.release();

      haltPool();
      registry.recordAccountFatal403('codex-a', { reason: 'second fatal', nowMs: Date.now() });
      await registry.flushPersistedState();
      const reauthStart = await postJson<{ ok: boolean; pollUrl: string; job: CliOnboardingActionJob }>(
        `${stack.baseUrl}/api/runtime-pools/node-i5528/codex-a/reauth`,
        {},
      );
      assert.equal(reauthStart.status, 200);
      assert.equal(controls.length, 1);
      controls[0]!.onFinish({ ok: true, exitCode: 0, message: 'login complete' });
      const reauthDone = await fetch(`${stack.baseUrl}${reauthStart.body.pollUrl}`);
      const reauthBody = (await reauthDone.json()) as { job: CliOnboardingActionJob };
      assert.equal(reauthBody.job.status, 'succeeded');
      assert.equal(reauthBody.job.authCleared, true);
      assert.equal(fs.existsSync(path.join(tmp, 'locks', 'runtime-halted-codex-a.json')), false);
      checkRecovered();
      const afterReauth = acquire(registry);
      assert.equal(afterReauth.ok, true, 'online Runner must recover after reauth');
      if (afterReauth.ok) afterReauth.lease.release();

      registry.recordAccountFatal403('codex-a', { reason: 'third fatal', nowMs: Date.now() });
      await registry.flushPersistedState();
      const client = new KernelClient(stack.socketPath);
      await client.connect();
      try {
        const halt = await client.request<{ state: string }>({
          op: 'engine.halt',
          engine: 'pool:codex',
          reason: 'fatal slot observed',
          errorCode: 'ACCOUNT_FATAL_403',
        });
        assert.equal(halt.state, 'halted_fatal');
        const reset = await client.request<{ state: string; previousState: string }>({
          op: 'engine.reset',
          engine: 'pool:codex',
          reason: 'account replaced',
        });
        assert.equal(reset.state, 'healthy');
        assert.equal(reset.previousState, 'halted_fatal');
      } finally {
        await client.close();
      }
      assert.equal(fs.existsSync(path.join(tmp, 'locks', 'runtime-halted-codex-a.json')), false);
      assert.equal(fs.existsSync(peer), false, 'explicit reset clears the entire pool');
      const afterReset = acquire(registry);
      assert.equal(afterReset.ok, true, 'online Runner must recover after engine.reset');
      if (afterReset.ok) afterReset.lease.release();
    });

    it('allows clear-auth to recover an unconfigured single-account default fatal slot', async () => {
      const tmp = makeTmpDir('single-account-fatal-');
      const seedHome = path.join(tmp, 'seed');
      fs.mkdirSync(seedHome, { recursive: true });
      const registry = makeRegistry(tmp, seedHome, 'codex:default');
      registry.recordAccountFatal403('codex:default', {
        reason: 'single-account suspended',
        errorCode: 'ACCOUNT_FATAL_403',
        nowMs: Date.now(),
      });
      await registry.flushPersistedState();

      const stack = await startGatewayStack({
        dir: tmp,
        kernelOptions: { dataDir: tmp, disableTimers: true },
        gatewayOptions: {
          env: { HOME: tmp, LEAF_DATA_DIR: tmp, LEAF_NODE_ID: 'node-i5528' },
        },
      });
      gateways.push({ close: stack.cleanup });

      const clear = await postJson<{ ok: boolean; cleared: boolean; slot: { status: string } }>(
        `${stack.baseUrl}/api/runtime-pools/node-i5528/codex:default/clear-auth`,
        {},
      );
      assert.equal(clear.status, 200);
      assert.equal(clear.body.cleared, true);
      assert.equal(clear.body.slot.status, 'healthy');
      assert.equal(fs.existsSync(path.join(tmp, 'locks', 'runtime-halted-codex_default.json')), false);
      const recovered = acquire(registry);
      assert.equal(recovered.ok, true, 'single-account default Runner must recover after clear-auth');
      if (recovered.ok) recovered.lease.release();
    });

    it('removes all probation fields so one later jitter starts at strike one online and after restart', async () => {
      const tmp = makeTmpDir('probation-');
      const seedHome = path.join(tmp, 'seed');
      fs.mkdirSync(seedHome, { recursive: true });
      const poolsFile = path.join(tmp, 'slot-pools.json');
      writeJson(poolsFile, {
        pools: { codex: { slots: [{ id: 'codex-a', seedHomeDir: seedHome, enabled: true }] } },
        },
      );
      const now = Date.now();
      writeJson(path.join(tmp, 'runtime-state.json'), {
        version: 1,
        stateRevision: 4,
        updatedAt: now - 1_000,
        pools: { codex: ['codex-a'] },
        runtimes: {
          'codex-a': {
            cooldownUntil: null,
            consecutive429s: 0,
            lastUsedAt: null,
            last429At: null,
            authProbationAt: now - 1_000,
            authProbationUntil: now + 40_000,
            authProbationReason: 'old transient',
            authProbationStrikes: 2,
            authProbationId: 'old-probation-id',
            authProbationRev: 2,
          },
        },
      });

      const onlineRegistry = makeRegistry(tmp, seedHome);
      const stack = await startGatewayStack({
        dir: tmp,
        kernelOptions: { dataDir: tmp, disableTimers: true },
        gatewayOptions: {
          env: { HOME: tmp, LEAF_DATA_DIR: tmp, LEAF_NODE_ID: 'node-i5528', LEAF_SLOT_POOLS_FILE: poolsFile },
        },
      });
      gateways.push({ close: stack.cleanup });
      const clear = await postJson<{ ok: boolean; cleared: boolean }>(
        `${stack.baseUrl}/api/runtime-pools/node-i5528/codex-a/clear-auth`,
        {},
      );
      assert.equal(clear.status, 200);
      assert.equal(clear.body.cleared, true);
      const disk = JSON.parse(fs.readFileSync(path.join(tmp, 'runtime-state.json'), 'utf8')) as {
        runtimes: Record<string, Record<string, unknown>>;
      };
      for (const field of ['authProbationAt', 'authProbationUntil', 'authProbationReason', 'authProbationStrikes', 'authProbationId', 'authProbationRev']) {
        assert.equal(disk.runtimes['codex-a']?.[field], undefined, `clear-auth must remove ${field}`);
      }

      const online = onlineRegistry.recordAuthProbation('codex-a', { nowMs: Date.now(), reason: 'new transient' });
      assert.equal(online.strikes, 1);
      await onlineRegistry.flushPersistedState();

      // Clear the single new probation and construct a fresh Registry to model a
      // Runner restart. Its first jitter must also begin at strike one.
      const clearAgain = await postJson<{ ok: boolean; cleared: boolean }>(
        `${stack.baseUrl}/api/runtime-pools/node-i5528/codex-a/clear-auth`,
        {},
      );
      assert.equal(clearAgain.status, 200);
      const restartedRegistry = makeRegistry(tmp, seedHome);
      const restarted = restartedRegistry.recordAuthProbation('codex-a', { nowMs: Date.now(), reason: 'restart transient' });
      assert.equal(restarted.strikes, 1);
      await restartedRegistry.flushPersistedState();
    });
  });
});

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { NodeRegistry, openKernelDb } from '../../kernel/src/index.ts';
import {
  LeaseStateMachine,
  type DispatchTurnResult,
  type RegisteredNodeState,
  type TurnLeaseRecord,
} from '../../node/src/index.ts';
import { withFileLock } from '../../platform/src/index.ts';
import {
  cancelCliOnboardingActionJobAsync,
  clearCliOnboardingActionsForTests,
  defaultCliOnboardingActionRunner,
  findActiveCliOnboardingActionJob,
  getCliOnboardingActionJobAsync,
  resolveCliOnboardingActionSpec,
  startCliOnboardingActionJob,
  type CliOnboardingActionCommandSpec,
  type CliOnboardingActionJob,
  type GatewayCliOnboardingActionRunner,
  type RuntimePoolSlotView,
} from '../src/index.ts';
import {
  GatewayNodeTurnDispatcher,
  type NodeTurnDispatchBridge,
  type NodeTurnResultRecord,
  type NodeTurnResultStore,
  type PersistedDispatchedTurnMeta,
  type RunnableActorCandidate,
  type SchedulerStateSnapshot,
} from '../../node/src/index.ts';
import { GatewayRoStore } from '../src/ro-store.ts';
import { sleep, waitFor } from './helpers/async.ts';
import { createMockBridge, makeNode } from './helpers/bridge.ts';
import { startGatewayStack, type GatewayStackHandle } from './helpers/stack.ts';
import { createTmpDirTracker, makeTmpDir, writeJson } from './helpers/tmp.ts';

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    return (err as NodeJS.ErrnoException | null)?.code === 'EPERM';
  }
}

function setupRuntimePoolFixture(tmp: string, slotId: string, cli: 'codex' | 'claude' = 'codex') {
  const dbPath = path.join(tmp, 'state.db');
  openKernelDb(dbPath).close();
  const binDir = path.join(tmp, 'bin');
  const seedHome = path.join(tmp, 'seeds', slotId);
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, 'package.json'), '{"type":"commonjs"}\n', 'utf8');
  fs.mkdirSync(seedHome, { recursive: true });

  const poolsFile = path.join(tmp, 'slot-pools.json');
  writeJson(poolsFile, { pools: { [cli]: { slots: [{ id: slotId, enabled: true, seedHomeDir: seedHome }] } } });

  const writeQuarantinedState = (stateRevision = 2, authNum = 1) => {
    const now = Date.now();
    writeJson(path.join(tmp, 'runtime-state.json'), {
      version: 1,
      stateRevision,
      updatedAt: now - 1_000,
      pools: { [cli]: [slotId] },
      runtimes: {
        [slotId]: {
          cooldownUntil: null,
          consecutive429s: 0,
          lastUsedAt: now - 5_000,
          last429At: null,
          authQuarantinedAt: now - 2_000,
          authQuarantinedUntil: now + 3_600_000,
          authQuarantineReason: '401 Unauthorized',
          authQuarantineErrorCode: 'AUTH_REQUIRED',
          authId: `auth-${authNum}`,
          authRev: authNum,
        },
      },
    });
  };
  writeQuarantinedState();

  return {
    dbPath,
    binDir,
    seedHome,
    poolsFile,
    slotCredLockPath: path.join(tmp, 'locks', `slot-cred-${slotId}.lock`),
    runtimeStateLockPath: path.join(tmp, 'locks', 'runtime-state.lock'),
    writeQuarantinedState,
  };
}

function createInMemoryTurnResultStore(opts?: {
  onGetDispatchedTurn?: (turnId: string, meta: PersistedDispatchedTurnMeta | null) => void;
}) {
  const results = new Map<string, NodeTurnResultRecord>();
  const dispatched = new Map<string, PersistedDispatchedTurnMeta>();
  const store: NodeTurnResultStore = {
    get: (turnId) => results.get(turnId) ?? null,
    set: (turnId, record) => {
      results.set(turnId, { ...record, ...(record.inboxSeqs ? { inboxSeqs: [...record.inboxSeqs] } : {}) });
    },
    list: ({ actorId, limit = 50 } = {}) =>
      [...results.values()]
        .filter((r) => !actorId || r.actorId === actorId)
        .sort((a, b) => b.completedAt - a.completedAt)
        .slice(0, limit),
    saveDispatchedTurn: (meta) => {
      dispatched.set(meta.turnId, { ...meta, ...(meta.inboxSeqs ? { inboxSeqs: [...meta.inboxSeqs] } : {}) });
    },
    getDispatchedTurn: (turnId) => {
      const val = dispatched.get(turnId) ?? null;
      opts?.onGetDispatchedTurn?.(turnId, val);
      return val;
    },
    deleteDispatchedTurn: (turnId) => {
      dispatched.delete(turnId);
    },
  };
  return { store, results, dispatched };
}

function makeActiveWorktreeLease(overrides: {
  leaseId: string;
  nodeId: string;
  actorId: string;
  turnId: string;
  worktreePath: string;
  branch?: string | null;
  leaseEpoch?: number;
  nowMs?: number;
  ttlMs?: number;
}) {
  const now = overrides.nowMs ?? Date.now();
  return {
    leaseId: overrides.leaseId,
    nodeId: overrides.nodeId,
    actorId: overrides.actorId,
    turnId: overrides.turnId,
    worktreePath: overrides.worktreePath,
    branch: overrides.branch ?? null,
    leaseEpoch: overrides.leaseEpoch ?? 1,
    status: 'active',
    acquiredAt: now,
    heartbeatAt: now,
    expiresAt: now + (overrides.ttlMs ?? 60_000),
    releasedAt: null,
  };
}

describe('Reauth credential lock & CLI onboarding action lifecycle', () => {
  const stacks: GatewayStackHandle[] = [];
  const tmpTracker = createTmpDirTracker('leaf-reauth-');

  async function bootReauthGateway(
    tmp: string,
    fx: ReturnType<typeof setupRuntimePoolFixture>,
    opts: { nodeId: string; lockTimeoutMs?: string; runner?: GatewayCliOnboardingActionRunner },
  ) {
    const stack = await startGatewayStack({
      dir: tmp,
      gatewayOptions: {
        ...(opts.runner ? { runCliOnboardingAction: opts.runner } : {}),
        env: {
          HOME: tmp,
          PATH: fx.binDir,
          LEAF_NODE_ID: opts.nodeId,
          LEAF_SLOT_POOLS_FILE: fx.poolsFile,
          ...(opts.lockTimeoutMs ? { LEAF_REAUTH_CREDENTIAL_LOCK_TIMEOUT_MS: opts.lockTimeoutMs } : {}),
        },
      },
    });
    stacks.push(stack);
    return { gw: stack.gateway, base: stack.baseUrl };
  }

  afterEach(async () => {
    while (stacks.length > 0) {
      const stack = stacks.pop()!;
      clearCliOnboardingActionsForTests(stack.gateway.store);
      await stack.cleanup();
    }
    tmpTracker.cleanup();
  });

  it('concurrent POST /reauth never leaks slot-cred lock when first job finishes during second request lock wait', async () => {
    const tmp = tmpTracker.makeTmpDir('leaf-reauth-concurrent-');
    const fx = setupRuntimePoolFixture(tmp, 'slot-codex-race', 'codex');
    fs.writeFileSync(path.join(fx.binDir, 'codex'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    const runs: Array<{ onFinish: (outcome: { ok: boolean; exitCode: number | null; message?: string }) => void }> = [];
    const { base } = await bootReauthGateway(tmp, fx, {
      nodeId: 'node-i4279',
      lockTimeoutMs: '500',
      runner: (_spec, _opts, callbacks) => {
        runs.push({ onFinish: callbacks.onFinish });
        return { cancel: () => undefined };
      },
    });

    let releaseRuntimeStateLock!: () => void;
    const runtimeStateHeld = new Promise<void>((r) => { releaseRuntimeStateLock = r; });
    let runtimeLockAcquired!: () => void;
    const waitRuntimeLock = new Promise<void>((r) => { runtimeLockAcquired = r; });
    const runtimeLockPromise = withFileLock(
      fx.runtimeStateLockPath,
      async () => {
        runtimeLockAcquired();
        await runtimeStateHeld;
      },
      { timeoutMs: 2_000 },
    );
    await waitRuntimeLock;

    const postReauth = () =>
      fetch(`${base}/api/runtime-pools/node-i4279/slot-codex-race/reauth`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });

    const res1 = await postReauth();
    assert.equal(res1.status, 200);
    const body1 = (await res1.json()) as { job: CliOnboardingActionJob };
    assert.equal(runs.length, 1);

    runs[0]!.onFinish({ ok: true, exitCode: 0, message: 'Codex CLI 登录完成' });
    const p2 = postReauth();

    await sleep(60);
    await assert.rejects(() => withFileLock(fx.slotCredLockPath, () => undefined, { timeoutMs: 40, pollMs: 10 }), /Timed out|lock/i);
    assert.equal(runs.length, 1);

    releaseRuntimeStateLock();
    await runtimeLockPromise;

    const res2 = await p2;
    assert.equal(res2.status, 200);
    const body2 = (await res2.json()) as { job: CliOnboardingActionJob };
    assert.notEqual(body2.job.jobId, body1.job.jobId);
    assert.equal(runs.length, 2);

    const poll1 = (await (await fetch(`${base}/api/runtime-pools/reauth/${body1.job.jobId}`)).json()) as { job: CliOnboardingActionJob };
    assert.equal(poll1.job.status, 'succeeded');
    assert.equal(poll1.job.authCleared, true);

    runs[1]!.onFinish({ ok: true, exitCode: 0, message: 'Codex CLI 登录完成 (second)' });
    const poll2 = (await (await fetch(`${base}/api/runtime-pools/reauth/${body2.job.jobId}`)).json()) as { job: CliOnboardingActionJob };
    assert.equal(poll2.job.status, 'succeeded');

    await withFileLock(fx.slotCredLockPath, () => undefined, { timeoutMs: 500, pollMs: 10 });

    const [b1, b2] = await Promise.all([postReauth(), postReauth()]);
    while (runs.length > 2) runs.pop()!.onFinish({ ok: true, exitCode: 0, message: 'Codex CLI 登录完成 (burst)' });
    assert.equal(b1.status, 200);
    assert.equal(b2.status, 200);
    const burstBody1 = (await b1.json()) as { job: CliOnboardingActionJob };
    const burstBody2 = (await b2.json()) as { job: CliOnboardingActionJob };
    await fetch(`${base}/api/runtime-pools/reauth/${burstBody1.job.jobId}`);
    await fetch(`${base}/api/runtime-pools/reauth/${burstBody2.job.jobId}`);
    await withFileLock(fx.slotCredLockPath, () => undefined, { timeoutMs: 500, pollMs: 10 });
  });

  it('startCliOnboardingActionJob releases caller onSettled immediately on dedup hit, runner throw, and spec-resolution failure', async () => {
    const tmp = tmpTracker.makeTmpDir('leaf-reauth-dedup-');
    const binDir = path.join(tmp, 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(path.join(binDir, 'codex'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    let finishFirst!: (outcome: { ok: boolean; exitCode: number | null }) => void;
    const storeBucket = {};
    const ctx = {
      store: storeBucket,
      env: { HOME: tmp, PATH: binDir },
      runCliOnboardingAction: (_spec, _opts, callbacks) => {
        finishFirst = callbacks.onFinish;
        return { cancel: () => undefined };
      },
    } as unknown as Parameters<typeof startCliOnboardingActionJob>[0]['ctx'];

    try {
      let settled1 = 0;
      let settled2 = 0;
      const job1 = await startCliOnboardingActionJob({ ctx, cliId: 'cli-codex', action: 'login', nodeId: 'n1', slotId: 's1', onSettled: async () => { settled1 += 1; } });
      assert.equal(job1.status, 'running');
      assert.equal(settled1, 0);

      const job2 = await startCliOnboardingActionJob({ ctx, cliId: 'cli-codex', action: 'login', nodeId: 'n1', slotId: 's1', onSettled: async () => { settled2 += 1; } });
      assert.equal(job2.jobId, job1.jobId);
      assert.equal(settled2, 1);
      assert.equal(settled1, 0);

      finishFirst({ ok: true, exitCode: 0 });
      assert.equal((await getCliOnboardingActionJobAsync(ctx, job1.jobId))?.status, 'succeeded');
      assert.equal(settled1, 1);

      let settledThrow = 0;
      const throwCtx = {
        store: storeBucket,
        env: { HOME: tmp, PATH: binDir },
        runCliOnboardingAction: () => { throw new Error('simulated spawn failure'); },
      } as unknown as Parameters<typeof startCliOnboardingActionJob>[0]['ctx'];
      await assert.rejects(
        () => startCliOnboardingActionJob({ ctx: throwCtx, cliId: 'cli-codex', action: 'login', nodeId: 'n1', slotId: 's-throw', onSettled: async () => { settledThrow += 1; } }),
        /simulated spawn failure/,
      );
      assert.equal(settledThrow, 1);

      const emptyPathEnv = { HOME: tmp, PATH: path.join(tmp, 'empty-bin') };
      const missingCliId = (['cli-opencode', 'cli-claude-code', 'cli-devin', 'cli-codex', 'cli-antigravity'] as const).find(
        (id) => !resolveCliOnboardingActionSpec(id, 'login', { env: emptyPathEnv }).ok,
      );
      if (missingCliId) {
        let settledMissing = 0;
        const missingCtx = { store: storeBucket, env: emptyPathEnv } as unknown as Parameters<typeof startCliOnboardingActionJob>[0]['ctx'];
        const failedJob = await startCliOnboardingActionJob({
          ctx: missingCtx, cliId: missingCliId, action: 'login', nodeId: 'n1', slotId: 's-missing',
          onSettled: async () => { settledMissing += 1; },
        });
        assert.equal(failedJob.status, 'failed');
        assert.equal(settledMissing, 1);
      }
    } finally {
      clearCliOnboardingActionsForTests(storeBucket);
    }
  });

  it('cancel keeps slot-cred lock held until login subprocess actually exits and never flips cancelled back to succeeded', async () => {
    const tmp = tmpTracker.makeTmpDir('leaf-reauth-cancel-');
    const fx = setupRuntimePoolFixture(tmp, 'slot-codex-cancel', 'codex');
    const pidFile = path.join(tmp, 'child.pid');
    const sigtermFile = path.join(tmp, 'sigterm.txt');
    fs.writeFileSync(
      path.join(fx.binDir, 'codex'),
      `#!${process.execPath}\nconst fs = require('node:fs');\nprocess.on('SIGTERM', () => {\n  fs.writeFileSync(${JSON.stringify(sigtermFile)}, 'got-sigterm', 'utf8');\n  setTimeout(() => process.exit(0), 260);\n});\nfs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid), 'utf8');\nsetInterval(() => {}, 1000);\n`,
      { mode: 0o755 },
    );

    const { base } = await bootReauthGateway(tmp, fx, { nodeId: 'node-i4293', lockTimeoutMs: '150' });
    const startRes = await fetch(`${base}/api/runtime-pools/node-i4293/slot-codex-cancel/reauth`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    });
    assert.equal(startRes.status, 200);
    const startBody = (await startRes.json()) as { job: CliOnboardingActionJob };
    assert.equal(startBody.job.status, 'running');

    await waitFor(() => fs.existsSync(pidFile), 2_000, 15);
    const childPid = Number.parseInt(fs.readFileSync(pidFile, 'utf8').trim(), 10);
    assert.equal(isProcessAlive(childPid), true);

    const cancelPromise = fetch(`${base}/api/runtime-pools/reauth/${startBody.job.jobId}/cancel`, { method: 'POST' });
    await waitFor(() => fs.existsSync(sigtermFile), 2_000, 15);
    assert.equal(isProcessAlive(childPid), true);
    await assert.rejects(() => withFileLock(fx.slotCredLockPath, () => undefined, { timeoutMs: 40, pollMs: 10 }), /Timed out|lock/i);

    const cancelRes = await cancelPromise;
    assert.equal(cancelRes.status, 200);
    const cancelBody = (await cancelRes.json()) as { job: CliOnboardingActionJob };
    assert.equal(cancelBody.job.status, 'cancelled');
    assert.equal(cancelBody.job.authCleared, undefined);
    assert.equal(isProcessAlive(childPid), false);

    await withFileLock(fx.slotCredLockPath, () => undefined, { timeoutMs: 500, pollMs: 10 });
    const poolsAfter = (await (await fetch(`${base}/api/runtime-pools`)).json()) as { slots: RuntimePoolSlotView[] };
    assert.equal(poolsAfter.slots.find((s) => s.slotId === 'slot-codex-cancel')?.status, 'auth_required');
  });

  it('timeout keeps slot-cred lock held until timed-out subprocess exits (and SIGKILLs SIGTERM-ignoring child)', async () => {
    const tmp = tmpTracker.makeTmpDir('leaf-reauth-timeout-');
    const fx = setupRuntimePoolFixture(tmp, 'slot-codex-timeout', 'codex');
    const pidFile = path.join(tmp, 'timeout-child.pid');
    const sigtermFile = path.join(tmp, 'timeout-sigterm.txt');
    fs.writeFileSync(
      path.join(fx.binDir, 'codex'),
      `#!${process.execPath}\nconst fs = require('node:fs');\nprocess.on('SIGTERM', () => {\n  fs.writeFileSync(${JSON.stringify(sigtermFile)}, 'got-sigterm', 'utf8');\n  setTimeout(() => process.exit(0), 260);\n});\nfs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid), 'utf8');\nsetInterval(() => {}, 1000);\n`,
      { mode: 0o755 },
    );

    const { base } = await bootReauthGateway(tmp, fx, {
      nodeId: 'node-i4293-to',
      runner: (spec, opts, callbacks) => defaultCliOnboardingActionRunner({ ...spec, timeoutMs: 400 }, opts, callbacks),
    });

    const startRes = await fetch(`${base}/api/runtime-pools/node-i4293-to/slot-codex-timeout/reauth`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    });
    assert.equal(startRes.status, 200);
    const startBody = (await startRes.json()) as { job: CliOnboardingActionJob };

    await waitFor(() => fs.existsSync(sigtermFile), 2_000, 15);
    const childPid = Number.parseInt(fs.readFileSync(pidFile, 'utf8').trim(), 10);
    assert.equal(isProcessAlive(childPid), true);
    await assert.rejects(() => withFileLock(fx.slotCredLockPath, () => undefined, { timeoutMs: 40, pollMs: 10 }), /Timed out|lock/i);

    let finalJob: CliOnboardingActionJob = startBody.job;
    await waitFor(async () => {
      const poll = (await (await fetch(`${base}/api/runtime-pools/reauth/${startBody.job.jobId}`)).json()) as { job: CliOnboardingActionJob };
      finalJob = poll.job;
      return finalJob.status !== 'running';
    }, 3_000, 15);

    assert.equal(finalJob.status, 'failed');
    assert.match(finalJob.message, /超时/);
    assert.equal(finalJob.authCleared, undefined);
    assert.equal(isProcessAlive(childPid), false);
    await withFileLock(fx.slotCredLockPath, () => undefined, { timeoutMs: 500, pollMs: 10 });

    const ignorePidFile = path.join(tmp, 'ignore-sigterm.pid');
    const ignoreScript = path.join(tmp, 'ignore-sigterm.cjs');
    fs.writeFileSync(
      ignoreScript,
      `const fs = require('node:fs');\nprocess.on('SIGTERM', () => {});\nfs.writeFileSync(${JSON.stringify(ignorePidFile)}, String(process.pid), 'utf8');\nsetInterval(() => {}, 1000);\n`,
      'utf8',
    );
    const spec: CliOnboardingActionCommandSpec = {
      cliId: 'cli-codex', action: 'login', displayName: 'Codex CLI',
      command: process.execPath, args: [ignoreScript], fallbackCommand: 'codex login', timeoutMs: 400,
    };
    let finishOutcome: { ok: boolean; exitCode: number | null; message?: string } | null = null;
    const handle = defaultCliOnboardingActionRunner(
      spec,
      { cwd: tmp, env: process.env, signal: new AbortController().signal },
      { onOutput: () => undefined, onFinish: (outcome) => { finishOutcome = outcome; } },
    );

    await waitFor(() => fs.existsSync(ignorePidFile), 2_000, 15);
    const ignorePid = Number.parseInt(fs.readFileSync(ignorePidFile, 'utf8').trim(), 10);
    assert.equal(isProcessAlive(ignorePid), true);
    await sleep(500);
    assert.equal(isProcessAlive(ignorePid), true);
    assert.equal(finishOutcome, null);

    assert.ok(handle.exited);
    await handle.exited;
    assert.equal(isProcessAlive(ignorePid), false);
    assert.ok(finishOutcome);
    assert.equal((finishOutcome as { ok: boolean }).ok, false);
    assert.match((finishOutcome as { message?: string }).message ?? '', /超时/);
  });

  it('cancel arriving during async onFinish post-success window never flips cancelled->succeeded (and vice versa)', async () => {
    const tmp = tmpTracker.makeTmpDir('leaf-reauth-race-');
    const fx = setupRuntimePoolFixture(tmp, 'slot-codex-race2', 'codex');
    fs.writeFileSync(path.join(fx.binDir, 'codex'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    const controls: Array<{ onFinish: (outcome: { ok: boolean; exitCode: number | null; message?: string }) => void; cancelled: boolean }> = [];
    const { gw, base } = await bootReauthGateway(tmp, fx, {
      nodeId: 'node-i4293-race',
      runner: (_spec, _opts, callbacks) => {
        const ctrl = { onFinish: callbacks.onFinish, cancelled: false };
        controls.push(ctrl);
        return { cancel: () => { ctrl.cancelled = true; } };
      },
    });

    let releaseRuntimeStateLock!: () => void;
    const runtimeStateHeld = new Promise<void>((r) => { releaseRuntimeStateLock = r; });
    let runtimeLockAcquired!: () => void;
    const waitRuntimeLock = new Promise<void>((r) => { runtimeLockAcquired = r; });
    const runtimeLockPromise = withFileLock(
      fx.runtimeStateLockPath,
      async () => { runtimeLockAcquired(); await runtimeStateHeld; },
      { timeoutMs: 2_000 },
    );
    await waitRuntimeLock;

    const startRes = await fetch(`${base}/api/runtime-pools/node-i4293-race/slot-codex-race2/reauth`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    });
    assert.equal(startRes.status, 200);
    const startBody = (await startRes.json()) as { job: CliOnboardingActionJob };
    controls[0]!.onFinish({ ok: true, exitCode: 0, message: 'Codex CLI 登录完成' });

    const asyncCancelPromise = cancelCliOnboardingActionJobAsync(
      { store: gw.store } as unknown as Parameters<typeof cancelCliOnboardingActionJobAsync>[0],
      startBody.job.jobId,
    );
    assert.equal(controls[0]!.cancelled, false);

    const httpCancelPromise = fetch(`${base}/api/runtime-pools/reauth/${startBody.job.jobId}/cancel`, { method: 'POST' });
    await sleep(60);
    releaseRuntimeStateLock();
    await runtimeLockPromise;

    const asyncCancelView = await asyncCancelPromise;
    assert.equal(asyncCancelView?.status, 'succeeded');
    assert.equal(asyncCancelView?.authCleared, true);

    const httpCancelBody = (await (await httpCancelPromise).json()) as { job: CliOnboardingActionJob };
    assert.equal(httpCancelBody.job.status, 'succeeded');
    assert.equal(httpCancelBody.job.authCleared, true);
    assert.equal(httpCancelBody.job.slotStatus, 'healthy');
    const pollAfterA = (await (await fetch(`${base}/api/runtime-pools/reauth/${startBody.job.jobId}`)).json()) as { job: CliOnboardingActionJob };
    assert.equal(pollAfterA.job.status, 'succeeded');
    await withFileLock(fx.slotCredLockPath, () => undefined, { timeoutMs: 500, pollMs: 10 });

    fx.writeQuarantinedState(10, 2);
    const startRes2 = await fetch(`${base}/api/runtime-pools/node-i4293-race/slot-codex-race2/reauth`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    });
    const startBody2 = (await startRes2.json()) as { job: CliOnboardingActionJob };
    const cancelBody2 = (await (await fetch(`${base}/api/runtime-pools/reauth/${startBody2.job.jobId}/cancel`, { method: 'POST' })).json()) as { job: CliOnboardingActionJob };
    assert.equal(cancelBody2.job.status, 'cancelled');

    controls[1]!.onFinish({ ok: true, exitCode: 0, message: 'Late success' });
    const pollAfterB = (await (await fetch(`${base}/api/runtime-pools/reauth/${startBody2.job.jobId}`)).json()) as { job: CliOnboardingActionJob };
    assert.equal(pollAfterB.job.status, 'cancelled');
    assert.equal(pollAfterB.job.authCleared, undefined);
    const poolsAfterB = (await (await fetch(`${base}/api/runtime-pools`)).json()) as { slots: RuntimePoolSlotView[] };
    assert.equal(poolsAfterB.slots.find((s) => s.slotId === 'slot-codex-race2')?.status, 'auth_required');
  });

  it('cancel arriving during async runner startup cancels the spawned handle and waits for handle.exited before settling', async () => {
    const tmp = tmpTracker.makeTmpDir('leaf-reauth-async-start-');
    const binDir = path.join(tmp, 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(path.join(binDir, 'codex'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    let resolveRunner!: (handle: { cancel: () => Promise<void>; exited: Promise<void> }) => void;
    let resolveExited!: () => void;
    const exited = new Promise<void>((r) => { resolveExited = r; });
    let cancelCalled = false;
    let settledCount = 0;
    const storeBucket = {};
    const ctx = {
      store: storeBucket,
      env: { HOME: tmp, PATH: binDir },
      runCliOnboardingAction: () => new Promise<{ cancel: () => Promise<void>; exited: Promise<void> }>((r) => { resolveRunner = r; }),
    } as unknown as Parameters<typeof startCliOnboardingActionJob>[0]['ctx'];

    try {
      const startPromise = startCliOnboardingActionJob({
        ctx, cliId: 'cli-codex', action: 'login', nodeId: 'n-async', slotId: 's-async',
        onSettled: async () => { settledCount += 1; },
      });
      await sleep(10);
      const active = findActiveCliOnboardingActionJob(ctx, { cliId: 'cli-codex', action: 'login', nodeId: 'n-async', slotId: 's-async' });
      assert.ok(active);

      const cancelPromise = cancelCliOnboardingActionJobAsync(ctx, active.jobId);
      await sleep(15);
      assert.equal(settledCount, 0);

      resolveRunner({ cancel: () => { cancelCalled = true; return exited; }, exited });
      await sleep(15);
      assert.equal(cancelCalled, true);
      assert.equal(settledCount, 0);

      resolveExited();
      const [startedJob, cancelledJob] = await Promise.all([startPromise, cancelPromise]);
      assert.equal(startedJob.status, 'cancelled');
      assert.equal(cancelledJob?.status, 'cancelled');
      assert.equal(settledCount, 1);
    } finally {
      clearCliOnboardingActionsForTests(storeBucket);
    }
  });
});

describe('Adopted worktree lease stale race & guard/drain convergence', () => {
  it('re-queries fresh lease after await resolveAdoptedTurnInbox when turn.complete arrives mid-await and node disconnects', async (t) => {
    const tmp = makeTmpDir('leaf-adopt-complete-race-');
    const wtDir = path.join(tmp, 'xwt', 'repo', 'worker-race-1');
    fs.mkdirSync(wtDir, { recursive: true });
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const node = makeNode('node-race-1', [{ agentType: 'default', maxConcurrency: 2, availableConcurrency: 1, health: 'healthy' }], { transportMode: 'remote-cas', placement: 'server' });
    const { bridge, nodes, leaseMachine } = createMockBridge([node]);
    const released: Array<{ leaseId: unknown; leaseEpoch: unknown }> = [];
    let heartbeatCount = 0;
    const drainCalls: Array<{ seqs: number[]; actorId: string }> = [];

    let enterListRunnable!: () => void;
    const enteredListRunnable = new Promise<void>((r) => { enterListRunnable = r; });
    let releaseListRunnable!: () => void;
    const listRunnableGate = new Promise<void>((r) => { releaseListRunnable = r; });

    const dispatcher = new GatewayNodeTurnDispatcher({
      nodeBridge: bridge,
      getNodeDispatchPolicy: () => ({ mode: 'active' }),
      getSchedulerState: () => ({ draining: false }),
      listRunnable: async (): Promise<readonly RunnableActorCandidate[]> => {
        enterListRunnable();
        await listRunnableGate;
        return [{ actorId: 'worker-race-1', kind: 'worker', workDir: wtDir, inboxSeqs: [42] }];
      },
      drainInbox: async (seqs, actorId) => { drainCalls.push({ seqs: [...seqs], actorId }); return { ok: true }; },
      worktreeLeaseTtlMs: 2_000,
      worktreeLeaseHeartbeatMs: 30,
      kernelRequest: async <T>(req: Record<string, unknown> & { op: string }): Promise<T> => {
        if (req.op === 'worktree_lease.list') {
          return { leases: [makeActiveWorktreeLease({ leaseId: 'wl-race-complete', nodeId: 'node-race-1', actorId: 'worker-race-1', turnId: 'turn-race-complete', worktreePath: wtDir, branch: 'leaf/worker-race-1', leaseEpoch: 5, ttlMs: 2_000 })] } as T;
        }
        if (req.op === 'worktree_lease.release') { released.push({ leaseId: req.leaseId, leaseEpoch: req.leaseEpoch }); return { ok: true, released: true, lease: null } as T; }
        if (req.op === 'worktree_lease.heartbeat') { heartbeatCount += 1; return { ok: true, lease: { leaseId: req.leaseId, leaseEpoch: req.leaseEpoch, status: 'active' } } as T; }
        return { ok: true } as T;
      },
      env: {},
    });

    dispatcher.start();
    assert.ok(leaseMachine.adoptActiveLease('turn-race-complete', 'node-race-1', 1));
    dispatcher.onNodeRegistered(node);
    await enteredListRunnable;

    const sha = 'a'.repeat(64);
    leaseMachine.completeTurn('turn-race-complete', 'node-race-1', 1, 'ok', sha);
    dispatcher.onTurnComplete('turn-race-complete', 'ok', { outputSha256: sha });
    nodes.get('node-race-1')!.connected = false;
    dispatcher.onNodeDisconnected('node-race-1');
    releaseListRunnable();

    await waitFor(() => released.length === 1 && drainCalls.length === 1, 1_500);
    await sleep(100);
    assert.deepEqual(released, [{ leaseId: 'wl-race-complete', leaseEpoch: 5 }]);
    assert.equal(heartbeatCount, 0);
    assert.equal(dispatcher.getMetrics().inFlightGuardedActors, 0);
    assert.equal(dispatcher.getActiveActorTurn('worker-race-1'), null);
    assert.deepEqual(drainCalls, [{ seqs: [42], actorId: 'worker-race-1' }]);
    assert.equal(dispatcher.getTurnResult('turn-race-complete')?.actorId, 'worker-race-1');
    assert.deepEqual(dispatcher.getTurnResult('turn-race-complete')?.inboxSeqs, [42]);
    assert.equal(dispatcher.getTurnResult('turn-race-complete')?.outputSha256, sha);
    await dispatcher.stop();
  });

  it('does not duplicate remote-cas drain or onTurnResult when handleLeaseTransition already drained during resolveAdoptedTurnInbox', async (t) => {
    const tmp = makeTmpDir('leaf-adopt-persisted-race-');
    const wtDir = path.join(tmp, 'xwt', 'repo', 'worker-race-2');
    fs.mkdirSync(wtDir, { recursive: true });
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const node = makeNode('node-race-2', [{ agentType: 'default', maxConcurrency: 2, availableConcurrency: 1, health: 'healthy' }], { transportMode: 'remote-cas', placement: 'server' });
    const { bridge, leaseMachine } = createMockBridge([node]);
    const released: Array<{ leaseId: unknown; leaseEpoch: unknown }> = [];
    let heartbeatCount = 0;
    const observedResults: NodeTurnResultRecord[] = [];
    const drainCalls: Array<{ seqs: number[]; actorId: string }> = [];

    let releaseDrain!: () => void;
    const drainGate = new Promise<void>((r) => { releaseDrain = r; });

    let triggeredMidAwaitComplete = false;
    const { store: turnResultStore, dispatched } = createInMemoryTurnResultStore({
      onGetDispatchedTurn: (turnId) => {
        if (turnId === 'turn-persisted-race' && !triggeredMidAwaitComplete) {
          triggeredMidAwaitComplete = true;
          queueMicrotask(() => { leaseMachine.completeTurn('turn-persisted-race', 'node-race-2', 1, 'ok', 'b'.repeat(64)); });
        }
      },
    });
    dispatched.set('turn-persisted-race', {
      turnId: 'turn-persisted-race', actorId: 'worker-race-2', nodeId: 'node-race-2',
      transportMode: 'remote-cas', oldestInboxSeq: 77, inboxSeqs: [77, 78], dispatchedAt: Date.now() - 300,
    });

    const dispatcher = new GatewayNodeTurnDispatcher({
      nodeBridge: bridge,
      turnResultStore,
      onTurnResult: (rec) => observedResults.push(rec),
      getNodeDispatchPolicy: () => ({ mode: 'active' }),
      getSchedulerState: () => ({ draining: false }),
      listRunnable: () => [],
      drainInbox: async (seqs, actorId) => { drainCalls.push({ seqs: [...seqs], actorId }); await drainGate; return { ok: true }; },
      worktreeLeaseTtlMs: 2_000,
      worktreeLeaseHeartbeatMs: 30,
      kernelRequest: async <T>(req: Record<string, unknown> & { op: string }): Promise<T> => {
        if (req.op === 'worktree_lease.list') {
          return { leases: [makeActiveWorktreeLease({ leaseId: 'wl-persisted-race', nodeId: 'node-race-2', actorId: 'worker-race-2', turnId: 'turn-persisted-race', worktreePath: wtDir, branch: 'leaf/worker-race-2', leaseEpoch: 3, ttlMs: 2_000 })] } as T;
        }
        if (req.op === 'worktree_lease.release') { released.push({ leaseId: req.leaseId, leaseEpoch: req.leaseEpoch }); return { ok: true, released: true, lease: null } as T; }
        if (req.op === 'worktree_lease.heartbeat') { heartbeatCount += 1; return { ok: true, lease: { leaseId: req.leaseId, leaseEpoch: req.leaseEpoch, status: 'active' } } as T; }
        return { ok: true } as T;
      },
      env: {},
    });

    dispatcher.start();
    assert.ok(leaseMachine.adoptActiveLease('turn-persisted-race', 'node-race-2', 1));
    dispatcher.onNodeRegistered(node);

    await waitFor(() => released.length === 1 && drainCalls.length === 1, 1_500);
    await dispatcher.tickOnce();
    await sleep(90);

    assert.equal(triggeredMidAwaitComplete, true);
    assert.deepEqual(released, [{ leaseId: 'wl-persisted-race', leaseEpoch: 3 }]);
    assert.equal(heartbeatCount, 0);
    assert.equal(dispatcher.getMetrics().inFlightGuardedActors, 0);
    assert.equal(drainCalls.length, 1);
    assert.deepEqual(drainCalls[0], { seqs: [77, 78], actorId: 'worker-race-2' });
    assert.equal(observedResults.length, 1);
    assert.equal(dispatched.has('turn-persisted-race'), false);

    releaseDrain();
    await dispatcher.stop();
  });

  it('re-queries fresh lease when turn.cancel arrives mid-await and releases worktree lease without zombie guard', async (t) => {
    const tmp = makeTmpDir('leaf-adopt-cancel-race-');
    const wtDir = path.join(tmp, 'xwt', 'repo', 'worker-cancel');
    fs.mkdirSync(wtDir, { recursive: true });
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const node = makeNode('node-cancel', [{ agentType: 'default', maxConcurrency: 2, availableConcurrency: 1, health: 'healthy' }], { transportMode: 'remote-cas', placement: 'server' });
    const { bridge, leaseMachine } = createMockBridge([node]);
    const released: Array<{ leaseId: unknown; leaseEpoch: unknown }> = [];
    let heartbeatCount = 0;
    let drainCount = 0;

    let enterListRunnable!: () => void;
    const enteredListRunnable = new Promise<void>((r) => { enterListRunnable = r; });
    let releaseListRunnable!: () => void;
    const listRunnableGate = new Promise<void>((r) => { releaseListRunnable = r; });

    const dispatcher = new GatewayNodeTurnDispatcher({
      nodeBridge: bridge,
      getNodeDispatchPolicy: () => ({ mode: 'active' }),
      getSchedulerState: () => ({ draining: false }),
      listRunnable: async (): Promise<readonly RunnableActorCandidate[]> => {
        enterListRunnable();
        await listRunnableGate;
        return [{ actorId: 'worker-cancel', kind: 'worker', workDir: wtDir, inboxSeqs: [99] }];
      },
      drainInbox: async () => { drainCount += 1; return { ok: true }; },
      worktreeLeaseTtlMs: 2_000,
      worktreeLeaseHeartbeatMs: 30,
      kernelRequest: async <T>(req: Record<string, unknown> & { op: string }): Promise<T> => {
        if (req.op === 'worktree_lease.list') {
          return { leases: [makeActiveWorktreeLease({ leaseId: 'wl-race-cancel', nodeId: 'node-cancel', actorId: 'worker-cancel', turnId: 'turn-race-cancel', worktreePath: wtDir, branch: 'leaf/worker-cancel', leaseEpoch: 7, ttlMs: 2_000 })] } as T;
        }
        if (req.op === 'worktree_lease.release') { released.push({ leaseId: req.leaseId, leaseEpoch: req.leaseEpoch }); return { ok: true, released: true, lease: null } as T; }
        if (req.op === 'worktree_lease.heartbeat') { heartbeatCount += 1; return { ok: true, lease: { leaseId: req.leaseId, leaseEpoch: req.leaseEpoch, status: 'active' } } as T; }
        return { ok: true } as T;
      },
      env: {},
    });

    dispatcher.start();
    assert.ok(leaseMachine.adoptActiveLease('turn-race-cancel', 'node-cancel', 1));
    dispatcher.onNodeRegistered(node);

    await enteredListRunnable;
    leaseMachine.cancelTurn('turn-race-cancel', 'user_cancelled');
    releaseListRunnable();

    await waitFor(() => released.length === 1, 1_500);
    await sleep(90);
    assert.deepEqual(released, [{ leaseId: 'wl-race-cancel', leaseEpoch: 7 }]);
    assert.equal(heartbeatCount, 0);
    assert.equal(drainCount, 0);
    assert.equal(dispatcher.getMetrics().inFlightGuardedActors, 0);
    assert.equal(dispatcher.getActiveActorTurn('worker-cancel'), null);
    await dispatcher.stop();
  });

  it('prunes stale dispatched guards in tickOnce and runDispatchPass even when connectedNodeIds is empty', async (t) => {
    const tmp = makeTmpDir('leaf-adopt-prune-offline-');
    const wtDir = path.join(tmp, 'xwt', 'repo', 'worker-offline');
    fs.mkdirSync(wtDir, { recursive: true });
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    let nowMs = 10_000;
    const node = makeNode('node-off-1', [{ agentType: 'default', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }], { transportMode: 'local-fs', placement: 'server' });
    const nodes = new Map<string, RegisteredNodeState>([[node.nodeId, node]]);
    const leases = new Map<string, TurnLeaseRecord>();
    const released: Array<{ leaseId: unknown; leaseEpoch: unknown }> = [];
    let schedulerCalls = 0;
    let listRunnableCalls = 0;

    const bridge: NodeTurnDispatchBridge = {
      connectedNodeIds: () => [...nodes.values()].filter((n) => n.connected).map((n) => n.nodeId),
      listNodes: () => [...nodes.values()],
      getNode: (id) => nodes.get(id) ?? null,
      getTurnLease: (turnId) => { const r = leases.get(turnId); return r ? { ...r } : null; },
      dispatchTurn: (nodeId, frame): DispatchTurnResult => {
        const lease: TurnLeaseRecord = { turnId: frame.turnId, nodeId, leaseEpoch: 1, state: 'connected', assignedAt: nowMs, updatedAt: nowMs };
        leases.set(frame.turnId, lease);
        return { ok: true, lease: { ...lease } };
      },
    };

    const dispatcher = new GatewayNodeTurnDispatcher({
      nodeBridge: bridge,
      now: () => nowMs,
      getNodeDispatchPolicy: () => ({ mode: 'active' }),
      getSchedulerState: () => { schedulerCalls += 1; return { draining: false }; },
      listRunnable: () => { listRunnableCalls += 1; return [{ actorId: 'worker-offline', kind: 'worker', workDir: wtDir, oldestInboxSeq: 1 }]; },
      worktreeLeaseTtlMs: 5_000,
      worktreeLeaseHeartbeatMs: 5_000,
      kernelRequest: async <T>(req: Record<string, unknown> & { op: string }): Promise<T> => {
        if (req.op === 'worktree_lease.acquire') {
          return { ok: true, reacquired: false, lease: makeActiveWorktreeLease({ leaseId: 'wl-offline-1', nodeId: 'node-off-1', actorId: 'worker-offline', turnId: String(req.turnId), worktreePath: wtDir, nowMs, ttlMs: 5_000 }) } as T;
        }
        if (req.op === 'worktree_lease.release') { released.push({ leaseId: req.leaseId, leaseEpoch: req.leaseEpoch }); return { ok: true, released: true, lease: null } as T; }
        return { ok: true } as T;
      },
      env: {},
    });

    assert.equal(await dispatcher.tickOnce(), 1);
    assert.equal(dispatcher.getMetrics().inFlightGuardedActors, 1);
    const activeTurn = dispatcher.getActiveActorTurn('worker-offline')!;
    assert.ok(activeTurn);

    node.connected = false;
    leases.set(activeTurn.turnId, { ...leases.get(activeTurn.turnId)!, state: 'completed', outcome: 'ok', completedAt: nowMs + 50, updatedAt: nowMs + 50 });

    const listCallsBefore = listRunnableCalls;
    const schedCallsBefore = schedulerCalls;
    nowMs += 100;
    assert.equal(await dispatcher.tickOnce(), 0);
    await waitFor(() => released.length === 1, 1_500);
    assert.equal(dispatcher.getMetrics().inFlightGuardedActors, 0);
    assert.deepEqual(released, [{ leaseId: 'wl-offline-1', leaseEpoch: 1 }]);
    // With kernelRequest configured, runDispatchPass still inspects runnable actors
    // to surface impossible/revoked placements while skipping scheduler.metrics RPC.
    assert.equal(listRunnableCalls, listCallsBefore + 1);
    assert.equal(schedulerCalls, schedCallsBefore);

    // Without kernelRequest (rpcFn unset), empty connectedNodeIds short-circuits before listRunnable.
    let offlineNoRpcListCalls = 0;
    const noRpcDispatcher = new GatewayNodeTurnDispatcher({
      nodeBridge: bridge,
      now: () => nowMs,
      getNodeDispatchPolicy: () => ({ mode: 'active' }),
      getSchedulerState: () => ({ draining: false }),
      listRunnable: () => { offlineNoRpcListCalls += 1; return []; },
      env: {},
    });
    assert.equal(await noRpcDispatcher.tickOnce(), 0);
    assert.equal(offlineNoRpcListCalls, 0);
    await noRpcDispatcher.stop();

    const node2 = makeNode('node-off-2', [{ agentType: 'default', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }], { transportMode: 'local-fs', placement: 'server' });
    nodes.set(node2.nodeId, node2);
    const lease2: TurnLeaseRecord = { turnId: 'turn-run-pass-prune', nodeId: node2.nodeId, leaseEpoch: 1, state: 'connected', assignedAt: nowMs, updatedAt: nowMs };
    leases.set(lease2.turnId, lease2);

    let releaseAdoptList!: () => void;
    const adoptListGate = new Promise<void>((r) => { releaseAdoptList = r; });
    const released2: string[] = [];
    const disp2 = new GatewayNodeTurnDispatcher({
      nodeBridge: { ...bridge, listActiveTurnLeases: (nid) => (nid === node2.nodeId ? [lease2] : []) },
      now: () => nowMs,
      getNodeDispatchPolicy: () => ({ mode: 'active' }),
      getSchedulerState: () => ({ draining: false }),
      listRunnable: () => [{ actorId: 'worker-runpass', kind: 'worker', workDir: wtDir, oldestInboxSeq: 2 }],
      kernelRequest: async <T>(req: Record<string, unknown> & { op: string }): Promise<T> => {
        if (req.op === 'worktree_lease.acquire') {
          return { ok: true, reacquired: false, lease: makeActiveWorktreeLease({ leaseId: 'wl-runpass', nodeId: node2.nodeId, actorId: 'worker-runpass', turnId: String(req.turnId), worktreePath: wtDir, leaseEpoch: 2, nowMs, ttlMs: 5_000 }) } as T;
        }
        if (req.op === 'worktree_lease.list') { await adoptListGate; return { leases: [] } as T; }
        if (req.op === 'worktree_lease.release') { released2.push(String(req.leaseId)); return { ok: true, released: true, lease: null } as T; }
        return { ok: true } as T;
      },
      env: {},
    });

    assert.equal(await disp2.tickOnce(), 1);
    const guardedTurn = disp2.getActiveActorTurn('worker-runpass')!;
    disp2.onNodeRegistered(node2);
    const tickPromise = disp2.tickOnce();
    leases.set(guardedTurn.turnId, { ...leases.get(guardedTurn.turnId)!, state: 'completed', outcome: 'ok', completedAt: nowMs + 50, updatedAt: nowMs + 50 });
    node2.connected = false;
    releaseAdoptList();

    assert.equal(await tickPromise, 0);
    await waitFor(() => released2.length === 1, 1_500);
    assert.equal(disp2.getMetrics().inFlightGuardedActors, 0);
    assert.deepEqual(released2, ['wl-runpass']);

    await disp2.stop();
    await dispatcher.stop();
  });

  it('settleGuardedTurn skips duplicate drainRemoteCasInbox when turnId is already in drainedTurnIds', async (t) => {
    const tmp = makeTmpDir('leaf-adopt-settle-dedup-');
    const wtDir = path.join(tmp, 'xwt', 'repo', 'worker-dedup');
    fs.mkdirSync(wtDir, { recursive: true });
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const node = makeNode('node-dedup', [{ agentType: 'default', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }], { transportMode: 'remote-cas', placement: 'server', capabilities: ['desktop'] });
    const leaseMachine = new LeaseStateMachine({ disableRealTimers: true });
    const leases = new Map<string, TurnLeaseRecord>();
    const released: string[] = [];
    const drainCalls: Array<{ seqs: number[]; actorId: string }> = [];
    let releaseFirstDrain!: () => void;
    const firstDrainGate = new Promise<void>((r) => { releaseFirstDrain = r; });

    const { store: turnResultStore, dispatched } = createInMemoryTurnResultStore();
    const dupTurnId = 'turn-dedup-shared';
    dispatched.set(dupTurnId, {
      turnId: dupTurnId, actorId: 'worker-dedup', nodeId: 'node-dedup',
      transportMode: 'remote-cas', oldestInboxSeq: 55, inboxSeqs: [55], dispatchedAt: Date.now() - 100,
    });

    const bridge: NodeTurnDispatchBridge = {
      connectedNodeIds: () => ['node-dedup'],
      listNodes: () => [node],
      getNode: () => node,
      getTurnLease: (turnId) => leases.get(turnId) ?? leaseMachine.getLease(turnId),
      dispatchTurn: (nodeId, frame): DispatchTurnResult => {
        const lease: TurnLeaseRecord = { turnId: frame.turnId, nodeId, leaseEpoch: 1, state: 'connected', assignedAt: Date.now(), updatedAt: Date.now() };
        leases.set(frame.turnId, lease);
        return { ok: true, lease: { ...lease } };
      },
      wssServer: { leaseMachine },
    };

    let runnableReady = false;
    const dispatcher = new GatewayNodeTurnDispatcher({
      nodeBridge: bridge,
      turnResultStore,
      generateTurnId: () => dupTurnId,
      getNodeDispatchPolicy: () => ({ mode: 'active' }),
      getSchedulerState: () => ({ draining: false }),
      listRunnable: () =>
        runnableReady
          ? [{ actorId: 'worker-dedup-guarded', kind: 'worker', workDir: wtDir, blobRefs: ['a'.repeat(64)], requiredCapabilities: ['desktop'], inboxSeqs: [55] }]
          : [],
      drainInbox: async (seqs, actorId) => { drainCalls.push({ seqs: [...seqs], actorId }); await firstDrainGate; return { ok: true }; },
      kernelRequest: async <T>(req: Record<string, unknown> & { op: string }): Promise<T> => {
        if (req.op === 'worktree_lease.acquire') {
          return { ok: true, reacquired: false, lease: makeActiveWorktreeLease({ leaseId: 'wl-dedup-1', nodeId: 'node-dedup', actorId: String(req.actorId), turnId: String(req.turnId), worktreePath: wtDir, ttlMs: 5_000 }) } as T;
        }
        if (req.op === 'worktree_lease.release') { released.push(String(req.leaseId)); return { ok: true, released: true, lease: null } as T; }
        return { ok: true } as T;
      },
      env: {},
    });

    dispatcher.start();
    assert.ok(leaseMachine.adoptActiveLease(dupTurnId, 'node-dedup', 1));
    leaseMachine.completeTurn(dupTurnId, 'node-dedup', 1, 'ok', 'c'.repeat(64));
    await waitFor(() => drainCalls.length === 1, 1_500);

    runnableReady = true;
    await dispatcher.tickOnce();
    await waitFor(() => dispatcher.getMetrics().inFlightGuardedActors === 1, 1_500);
    assert.equal(dispatcher.getActiveActorTurn('worker-dedup-guarded')?.turnId, dupTurnId);

    runnableReady = false;
    dispatcher.onTurnComplete(dupTurnId, 'ok', { outputSha256: 'c'.repeat(64) });
    await waitFor(() => released.length === 1, 1_500);
    await sleep(50);

    assert.equal(dispatcher.getMetrics().inFlightGuardedActors, 0);
    assert.deepEqual(released, ['wl-dedup-1']);
    assert.equal(drainCalls.length, 1);

    releaseFirstDrain();
    await dispatcher.stop();
  });
});

describe('GatewayNodeTurnDispatcher terminal reconciliation & zombie turn cancellation', () => {
  it('ignores plain/stale idle sync actions, and cancels remote-cas turn only on turnId-matched recovery while releasing worktree_lease', async (t) => {
    const tmp = makeTmpDir('leaf-zombie-remote-idle-');
    const worktreePath = path.join(tmp, 'wt-remote');
    fs.mkdirSync(worktreePath, { recursive: true });
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    let nowMs = 500_000;

    const { bridge, dispatches, cancelledTurns } = createMockBridge(
      [makeNode('mac-remote-1', [{ agentType: 'codex-cli', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }], { transportMode: 'remote-cas', placement: 'desktop', capabilities: ['macos'], lastSeenAt: nowMs })],
      { now: () => nowMs },
    );

    const releasedLeaseIds: string[] = [];
    const runnable: RunnableActorCandidate[] = [
      { actorId: 'w-remote', kind: 'worker', model: 'codex-cli/gpt-5', requiredCapabilities: ['macos'], inputManifestSha256: 'a'.repeat(64), worktreePath, workspace: { kind: 'worktree', root: worktreePath, branch: 'feat/i4435' }, oldestInboxSeq: 10 },
    ];
    let turnSeq = 0;
    const dispatcher = new GatewayNodeTurnDispatcher({
      nodeBridge: bridge,
      getNodeDispatchPolicy: () => ({ mode: 'active' }),
      getSchedulerState: () => ({ draining: false }),
      listRunnable: () => runnable,
      kernelRequest: async <T = unknown>(req: Record<string, unknown> & { op: string }): Promise<T> => {
        if (req.op === 'worktree_lease.acquire') {
          return { ok: true, lease: makeActiveWorktreeLease({ leaseId: String(req.leaseId), nodeId: String(req.nodeId), actorId: String(req.actorId), turnId: String(req.turnId), worktreePath: String(req.worktreePath), branch: (req.branch as string | null) ?? null, nowMs }) } as T;
        }
        if (req.op === 'worktree_lease.release') { releasedLeaseIds.push(String(req.leaseId)); return { ok: true, released: true } as T; }
        return { ok: true } as T;
      },
      generateTurnId: () => `gw-turn-remote-${++turnSeq}`,
      baseBackoffMs: 5_000,
      now: () => nowMs,
      log: () => {},
      env: {},
    });

    assert.equal(await dispatcher.tickOnce(), 1);
    const attempt1TurnId = dispatches[0]!.frame.turnId;
    const attempt1LeaseId = dispatches[0]!.frame.worktreeLeaseId!;
    assert.equal(attempt1TurnId, 'gw-turn-remote-1');
    assert.ok(attempt1LeaseId.startsWith('wl-'));

    const handleCancel = (action: unknown) =>
      (dispatcher as unknown as { handleCancelSyncAction(a: unknown): void }).handleCancelSyncAction(action);
    handleCancel({ entity_type: 'actor', entity_id: 'w-remote', op: 'upsert', payload: { id: 'w-remote', status: 'idle' } });
    handleCancel({ entity_type: 'actor', entity_id: 'w-remote', op: 'upsert', payload: { id: 'w-remote', status: 'idle', recoverySource: 'kernel_restart', reason: 'kernel_restart_mid_turn', turnId: 'gw-turn-stale-previous' } });
    assert.equal(cancelledTurns.length, 0);
    assert.equal(dispatcher.getActiveActorTurn('w-remote')?.turnId, attempt1TurnId);

    dispatcher.onTurnAck(attempt1TurnId, true);
    handleCancel({ entity_type: 'actor', entity_id: 'w-remote', op: 'upsert', payload: { id: 'w-remote', status: 'idle', recoverySource: 'kernel_restart', reason: 'kernel_restart_mid_turn', turnId: attempt1TurnId } });
    assert.ok(cancelledTurns.some((c) => c.nodeId === 'mac-remote-1' && c.turnId === attempt1TurnId && c.reason === 'kernel_restart_mid_turn'));
    assert.equal(dispatcher.getActiveActorTurn('w-remote'), null);

    assert.equal(await dispatcher.tickOnce(), 1);
    assert.equal(dispatches.length, 2);
    assert.equal(dispatches[1]!.frame.turnId, 'gw-turn-remote-2');
    assert.deepEqual(dispatcher.cancelActorTurn('w-remote', 'owner_stop', { expectedTurnId: attempt1TurnId }), { cancelled: false, reason: 'turn_changed' });
    assert.equal(dispatcher.getActiveActorTurn('w-remote')?.turnId, 'gw-turn-remote-2');
    assert.ok(releasedLeaseIds.includes(attempt1LeaseId));
    await dispatcher.stop();
  });

  it('preserves normal in-flight completion grace when new inbox arrives, and cancels terminal interrupted turn_attempts in SQLite', async (t) => {
    const tmp = makeTmpDir('leaf-zombie-db-reconcile-');
    const dbPath = path.join(tmp, 'state.db');
    const worktreePath = path.join(tmp, 'wt-db');
    fs.mkdirSync(worktreePath, { recursive: true });
    const kdb = openKernelDb(dbPath);
    t.after(() => {
      kdb.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    });
    let nowMs = 600_000;

    kdb.inTransaction(() => {
      kdb.raw
        .prepare(`INSERT INTO actors (id, kind, name, status, model, work_dir, read_only, workspace_json, updated_at) VALUES ('w-db', 'worker', 'DB Worker', 'idle', 'agy/gemini-4-neon', ?, 0, ?, ?)`)
        .run(worktreePath, JSON.stringify({ kind: 'worktree', id: 'wt-db-1', root: worktreePath, repo: tmp, branch: 'feat/db', writeScope: ['.'] }), nowMs);
      kdb.raw
        .prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, created_at) VALUES ('w-db', 'agent1', 'message', '{"text":"run task"}', 'immediate', ?, ?)`)
        .run(nowMs, nowMs);
    });

    const { bridge, dispatches, cancelledTurns } = createMockBridge(
      [makeNode('node-local-1', [{ agentType: 'agy', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }], { transportMode: 'local-fs', lastSeenAt: nowMs })],
      { now: () => nowMs },
    );

    const activeLeases = new Map<string, string>();
    const releasedLeaseIds: string[] = [];
    let turnSeq = 0;

    const dispatcher = new GatewayNodeTurnDispatcher({
      nodeBridge: bridge,
      store: { db: kdb.raw },
      getNodeDispatchPolicy: () => ({ mode: 'active' }),
      getSchedulerState: () => ({ draining: false, activeTurnActors: [] }),
      kernelRequest: async <T = unknown>(req: Record<string, unknown> & { op: string }): Promise<T> => {
        if (req.op === 'worktree_lease.acquire') {
          const wt = String(req.worktreePath);
          if (activeLeases.has(wt)) return { ok: false, reason: 'worktree_locked', holderLeaseId: activeLeases.get(wt), holderNodeId: 'node-local-1' } as T;
          const leaseId = String(req.leaseId);
          activeLeases.set(wt, leaseId);
          return { ok: true, lease: makeActiveWorktreeLease({ leaseId, nodeId: String(req.nodeId), actorId: String(req.actorId), turnId: String(req.turnId), worktreePath: wt, branch: (req.branch as string | null) ?? null, nowMs }) } as T;
        }
        if (req.op === 'worktree_lease.release') {
          const leaseId = String(req.leaseId);
          releasedLeaseIds.push(leaseId);
          for (const [wt, holder] of activeLeases.entries()) if (holder === leaseId) activeLeases.delete(wt);
          return { ok: true, released: true } as T;
        }
        return { ok: true } as T;
      },
      generateTurnId: () => `gw-turn-db-${++turnSeq}`,
      claimGraceMs: 1_500,
      now: () => nowMs,
      log: () => {},
      env: {},
    });

    assert.equal(await dispatcher.tickOnce(), 1);
    const attempt1TurnId = dispatches[0]!.frame.turnId;
    const attempt1LeaseId = dispatches[0]!.frame.worktreeLeaseId!;
    assert.ok(attempt1LeaseId.startsWith('wl-'));
    dispatcher.onTurnAck(attempt1TurnId, true);

    kdb.raw
      .prepare(`INSERT INTO turn_attempts (attempt_id, actor_id, turn_id, lease_epoch, attempt_num, max_attempts, status, owner_conn_id, had_progress, steps_completed, started_at, updated_at) VALUES (?, 'w-db', ?, 1, 1, 3, 'running', 'conn:1', 0, 0, ?, ?)`)
      .run(`att:w-db:${attempt1TurnId}:e1`, attempt1TurnId, nowMs, nowMs);
    kdb.raw.prepare(`UPDATE actors SET status = 'running', updated_at = ? WHERE id = 'w-db'`).run(nowMs);

    nowMs += 3_000;
    assert.equal(await dispatcher.tickOnce(), 0);
    assert.equal(cancelledTurns.length, 0);

    kdb.raw.prepare(`UPDATE turn_attempts SET status = 'completed', settled_at = ?, updated_at = ? WHERE actor_id = 'w-db' AND turn_id = ?`).run(nowMs, nowMs, attempt1TurnId);
    kdb.raw.prepare(`UPDATE actors SET status = 'idle', updated_at = ? WHERE id = 'w-db'`).run(nowMs);
    (dispatcher as unknown as { handleCancelSyncAction(a: unknown): void }).handleCancelSyncAction({ entity_type: 'actor', entity_id: 'w-db', op: 'upsert', payload: { id: 'w-db', status: 'idle' } });
    nowMs += 200;
    assert.equal(await dispatcher.tickOnce(), 0);
    assert.equal(cancelledTurns.length, 0);

    kdb.raw.prepare(`UPDATE turn_attempts SET status = 'interrupted', failure_reason = 'kernel_restart_mid_turn', recovery_source = 'kernel_restart', settled_at = ?, updated_at = ? WHERE actor_id = 'w-db' AND turn_id = ?`).run(nowMs, nowMs, attempt1TurnId);
    assert.equal(await dispatcher.tickOnce(), 1);
    assert.ok(cancelledTurns.some((c) => c.turnId === attempt1TurnId && c.reason === 'kernel_restart_mid_turn'));
    assert.ok(releasedLeaseIds.includes(attempt1LeaseId));
    assert.equal(dispatches.length, 2);
    assert.equal(dispatches[1]!.frame.turnId, 'gw-turn-db-2');
    await dispatcher.stop();
  });

  it('never false-kills slow-starting local-fs turns or degraded RPC responses, and cancels once observed active then lost', async () => {
    let nowMs = 700_000;
    const { bridge, dispatches, cancelledTurns } = createMockBridge(
      [makeNode('node-local-2', [{ agentType: 'agy', maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' }], { transportMode: 'local-fs', lastSeenAt: nowMs })],
      { now: () => nowMs },
    );

    let metricsResponse: Record<string, unknown> = { draining: false, activeTurnActors: [] };
    const runnable: RunnableActorCandidate[] = [{ actorId: 'w-local', kind: 'worker', model: 'agy/gemini-4-neon', oldestInboxSeq: 42 }];
    let turnSeq = 0;

    const dispatcher = new GatewayNodeTurnDispatcher({
      nodeBridge: bridge,
      getNodeDispatchPolicy: () => ({ mode: 'active' }),
      kernelRequest: async <T = unknown>(req: Record<string, unknown> & { op: string }): Promise<T> =>
        (req.op === 'scheduler.metrics' ? metricsResponse : { ok: true }) as T,
      listRunnable: () => runnable,
      generateTurnId: () => `gw-turn-local-${++turnSeq}`,
      claimGraceMs: 1_500,
      now: () => nowMs,
      log: () => {},
      env: {},
    });

    assert.equal(await dispatcher.tickOnce(), 1);
    const attempt1TurnId = dispatches[0]!.frame.turnId;
    dispatcher.onTurnAck(attempt1TurnId, true);

    nowMs += 5_000;
    assert.equal(await dispatcher.tickOnce(), 0);
    assert.equal(cancelledTurns.length, 0);
    assert.equal(dispatcher.getActiveActorTurn('w-local')?.turnId, attempt1TurnId);

    nowMs += 500;
    metricsResponse = { draining: false, activeTurnActors: ['w-local'] };
    assert.equal(await dispatcher.tickOnce(), 0);
    assert.equal(cancelledTurns.length, 0);

    nowMs += 500;
    metricsResponse = { draining: false };
    assert.equal(await dispatcher.tickOnce(), 0);
    assert.equal(cancelledTurns.length, 0);

    nowMs += 500;
    metricsResponse = { draining: false, activeTurnActors: [] };
    assert.equal(await dispatcher.tickOnce(), 1);
    assert.ok(cancelledTurns.some((c) => c.turnId === attempt1TurnId && c.reason === 'kernel_turn_inactive'));
    assert.equal(dispatches.length, 2);
    assert.equal(dispatches[1]!.frame.turnId, 'gw-turn-local-2');
    await dispatcher.stop();
  });

  it('awaits delayed per-worktree lease release before Attempt 2 acquire and handles failed release cleanly', async (t) => {
    const tmp = makeTmpDir('leaf-zombie-delayed-release-');
    const worktreePath = path.join(tmp, 'wt-delayed');
    fs.mkdirSync(worktreePath, { recursive: true });
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    let nowMs = 800_000;

    const { bridge, dispatches } = createMockBridge(
      [makeNode('mac-delay-1', [{ agentType: 'codex-cli', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }], { transportMode: 'remote-cas', placement: 'desktop', capabilities: ['macos'], lastSeenAt: nowMs })],
      { now: () => nowMs },
    );

    let holderLeaseId: string | null = null;
    let releaseShouldFail = false;
    let lockedCount = 0;
    let turnSeq = 0;
    const runnable: RunnableActorCandidate[] = [
      { actorId: 'w-delay', kind: 'worker', model: 'codex-cli/gpt-5', requiredCapabilities: ['macos'], inputManifestSha256: 'b'.repeat(64), worktreePath, workspace: { kind: 'worktree', root: worktreePath, branch: 'feat/delay' }, oldestInboxSeq: 77 },
    ];

    const dispatcher = new GatewayNodeTurnDispatcher({
      nodeBridge: bridge,
      getNodeDispatchPolicy: () => ({ mode: 'active' }),
      getSchedulerState: () => ({ draining: false }),
      listRunnable: () => runnable,
      kernelRequest: async <T = unknown>(req: Record<string, unknown> & { op: string }): Promise<T> => {
        if (req.op === 'worktree_lease.acquire') {
          if (holderLeaseId) { lockedCount += 1; return { ok: false, reason: 'worktree_locked', holderLeaseId, holderNodeId: 'mac-delay-1' } as T; }
          holderLeaseId = String(req.leaseId);
          return { ok: true, lease: makeActiveWorktreeLease({ leaseId: holderLeaseId, nodeId: String(req.nodeId), actorId: String(req.actorId), turnId: String(req.turnId), worktreePath: String(req.worktreePath), branch: (req.branch as string | null) ?? null, nowMs }) } as T;
        }
        if (req.op === 'worktree_lease.release') {
          await sleep(30);
          if (releaseShouldFail) throw new Error('transient_release_rpc_failure');
          if (holderLeaseId === String(req.leaseId)) holderLeaseId = null;
          return { ok: true, released: true } as T;
        }
        return { ok: true } as T;
      },
      generateTurnId: () => `gw-turn-delay-${++turnSeq}`,
      now: () => nowMs,
      log: () => {},
      env: {},
    });

    assert.equal(await dispatcher.tickOnce(), 1);
    const attempt1TurnId = dispatches[0]!.frame.turnId;
    const handleCancel = (action: unknown) =>
      (dispatcher as unknown as { handleCancelSyncAction(a: unknown): void }).handleCancelSyncAction(action);
    handleCancel({ entity_type: 'actor', entity_id: 'w-delay', op: 'upsert', payload: { id: 'w-delay', status: 'idle', recoverySource: 'kernel_restart', reason: 'kernel_restart_mid_turn', turnId: attempt1TurnId } });
    assert.equal(await dispatcher.tickOnce(), 1);
    assert.equal(lockedCount, 0);
    assert.equal(dispatches.length, 2);

    releaseShouldFail = true;
    handleCancel({ entity_type: 'actor', entity_id: 'w-delay', op: 'upsert', payload: { id: 'w-delay', status: 'idle', recoverySource: 'kernel_restart', reason: 'kernel_restart_mid_turn', turnId: dispatches[1]!.frame.turnId } });
    assert.equal(await dispatcher.tickOnce(), 0);
    assert.equal(lockedCount, 1);
    await dispatcher.stop();
  });

  it('stale activeTurnDetails with prior turnId must not cancel newly dispatched turn until positive supersession proof', async () => {
    let nowMs = 900_000;
    const { bridge, dispatches, cancelledTurns } = createMockBridge(
      [makeNode('node-sup-1', [{ agentType: 'agy', maxConcurrency: 4, availableConcurrency: 4, health: 'healthy' }], { transportMode: 'local-fs', lastSeenAt: nowMs })],
      { now: () => nowMs },
    );

    let schedulerState: SchedulerStateSnapshot = { draining: false, activeTurnActors: [], activeTurnDetails: [] };
    let runnable: RunnableActorCandidate[] = [{ actorId: 'w-sup', kind: 'worker', model: 'agy/gemini-4-neon', oldestInboxSeq: 1 }];
    let turnSeq = 0;

    const dispatcher = new GatewayNodeTurnDispatcher({
      nodeBridge: bridge,
      getNodeDispatchPolicy: () => ({ mode: 'active' }),
      getSchedulerState: () => schedulerState,
      listRunnable: () => runnable,
      generateTurnId: (actorId) => `gw-turn-${actorId}-${++turnSeq}`,
      claimGraceMs: 1_500,
      now: () => nowMs,
      log: () => {},
      env: {},
    });

    assert.equal(await dispatcher.tickOnce(), 1);
    const supTurn1 = dispatches[0]!.frame.turnId;

    runnable = [
      { actorId: 'w-sup', kind: 'worker', model: 'agy/gemini-4-neon', oldestInboxSeq: 1 },
      { actorId: 'w-other', kind: 'worker', model: 'agy/gemini-4-neon', oldestInboxSeq: 2 },
    ];
    schedulerState = { draining: false, activeTurnActors: ['w-sup'], activeTurnDetails: [{ actorId: 'w-sup', turnId: 'gw-turn-old-stale-0' }] };
    assert.equal(await dispatcher.tickOnce(), 1);
    assert.equal(cancelledTurns.some((c) => c.turnId === supTurn1), false);
    assert.equal(dispatcher.getActiveActorTurn('w-sup')?.turnId, supTurn1);

    runnable = [
      { actorId: 'w-sup', kind: 'worker', model: 'agy/gemini-4-neon', oldestInboxSeq: 1 },
      { actorId: 'w-trigger-1', kind: 'worker', model: 'agy/gemini-4-neon', oldestInboxSeq: 3 },
    ];
    schedulerState = { draining: false, activeTurnActors: ['w-sup'], activeTurnDetails: [{ actorId: 'w-sup', turnId: supTurn1 }] };
    assert.equal(await dispatcher.tickOnce(), 1);
    assert.equal(cancelledTurns.length, 0);

    runnable = [
      { actorId: 'w-sup', kind: 'worker', model: 'agy/gemini-4-neon', oldestInboxSeq: 1 },
      { actorId: 'w-trigger-2', kind: 'worker', model: 'agy/gemini-4-neon', oldestInboxSeq: 4 },
    ];
    schedulerState = { draining: false, activeTurnActors: ['w-sup'], activeTurnDetails: [{ actorId: 'w-sup', turnId: 'gw-turn-w-sup-newer' }] };
    assert.equal(await dispatcher.tickOnce(), 1);
    assert.ok(cancelledTurns.some((c) => c.turnId === supTurn1 && c.reason === 'kernel_turn_superseded'));
    await dispatcher.stop();
  });

  it('transient SQLite error in turn_attempts lookup fails safe and keeps guard until retry succeeds', async () => {
    let nowMs = 950_000;
    const { bridge, dispatches, cancelledTurns } = createMockBridge(
      [makeNode('node-err-1', [{ agentType: 'agy', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }], { transportMode: 'local-fs', lastSeenAt: nowMs })],
      { now: () => nowMs },
    );

    let dbShouldThrow = true;
    let dbRow: { status: string; failure_reason: string | null; recovery_source: string | null; settled_at: number | null } | undefined;
    const mockDb = {
      prepare: (sql: string) =>
        sql.includes('turn_attempts')
          ? { get: () => { if (dbShouldThrow) throw new Error('SQLITE_BUSY: database is locked'); return dbRow; } }
          : { get: () => undefined, all: () => [] },
    };

    let schedulerState: SchedulerStateSnapshot = { draining: false, activeTurnActors: [] };
    let runnable: RunnableActorCandidate[] = [{ actorId: 'w-err', kind: 'worker', model: 'agy/gemini-4-neon', oldestInboxSeq: 5 }];
    let turnSeq = 0;

    const dispatcher = new GatewayNodeTurnDispatcher({
      nodeBridge: bridge,
      store: { db: mockDb as unknown as import('node:sqlite').DatabaseSync },
      getNodeDispatchPolicy: () => ({ mode: 'active' }),
      getSchedulerState: () => schedulerState,
      listRunnable: () => runnable,
      generateTurnId: () => `gw-turn-err-${++turnSeq}`,
      claimGraceMs: 1_500,
      now: () => nowMs,
      log: () => {},
      env: {},
    });

    assert.equal(await dispatcher.tickOnce(), 1);
    const attempt1TurnId = dispatches[0]!.frame.turnId;
    dispatcher.onTurnAck(attempt1TurnId, true);

    runnable = [
      { actorId: 'w-err', kind: 'worker', model: 'agy/gemini-4-neon', oldestInboxSeq: 5 },
      { actorId: 'w-other', kind: 'worker', model: 'agy/gemini-4-neon', oldestInboxSeq: 6 },
    ];
    schedulerState = { draining: false, activeTurnActors: ['w-err'] };
    assert.equal(await dispatcher.tickOnce(), 1);

    nowMs += 2_000;
    runnable = [{ actorId: 'w-err', kind: 'worker', model: 'agy/gemini-4-neon', oldestInboxSeq: 5 }];
    schedulerState = { draining: false, activeTurnActors: [] };
    assert.equal(await dispatcher.tickOnce(), 0);
    assert.equal(cancelledTurns.length, 0);
    assert.equal(dispatcher.getActiveActorTurn('w-err')?.turnId, attempt1TurnId);

    dbShouldThrow = false;
    dbRow = { status: 'interrupted', failure_reason: 'kernel_restart_mid_turn', recovery_source: 'kernel_restart', settled_at: nowMs };
    assert.equal(await dispatcher.tickOnce(), 1);
    assert.ok(cancelledTurns.some((c) => c.turnId === attempt1TurnId));
    assert.equal(dispatches.at(-1)?.frame.turnId, 'gw-turn-err-3');
    await dispatcher.stop();
  });

  it('synchronous throw from worktree_lease.release RPC does not trigger TDZ ReferenceError or unhandledRejection', async (t) => {
    const tmp = makeTmpDir('leaf-zombie-sync-throw-');
    const worktreePath = path.join(tmp, 'wt-sync-throw');
    fs.mkdirSync(worktreePath, { recursive: true });
    let nowMs = 990_000;
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    t.after(() => {
      process.off('unhandledRejection', onUnhandled);
      fs.rmSync(tmp, { recursive: true, force: true });
    });

    const { bridge, dispatches } = createMockBridge(
      [makeNode('mac-sync-1', [{ agentType: 'codex-cli', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }], { transportMode: 'remote-cas', placement: 'desktop', capabilities: ['macos'], lastSeenAt: nowMs })],
      { now: () => nowMs },
    );

    const logs: Array<Record<string, unknown>> = [];
    const dispatcher = new GatewayNodeTurnDispatcher({
      nodeBridge: bridge,
      getNodeDispatchPolicy: () => ({ mode: 'active' }),
      getSchedulerState: () => ({ draining: false }),
      listRunnable: () => [{ actorId: 'w-sync-throw', kind: 'worker', model: 'codex-cli/gpt-5', requiredCapabilities: ['macos'], inputManifestSha256: 'c'.repeat(64), worktreePath, workspace: { kind: 'worktree', root: worktreePath, branch: 'feat/sync-throw' }, oldestInboxSeq: 88 }],
      kernelRequest: <T = unknown>(req: Record<string, unknown> & { op: string }): Promise<T> => {
        if (req.op === 'worktree_lease.acquire') {
          return Promise.resolve({ ok: true, lease: makeActiveWorktreeLease({ leaseId: String(req.leaseId), nodeId: String(req.nodeId), actorId: String(req.actorId), turnId: String(req.turnId), worktreePath: String(req.worktreePath), branch: (req.branch as string | null) ?? null, nowMs }) } as T);
        }
        if (req.op === 'worktree_lease.release') throw new Error('sync_release_boom');
        return Promise.resolve({ ok: true } as T);
      },
      now: () => nowMs,
      log: (entry) => { logs.push(entry); },
      env: {},
    });

    assert.equal(await dispatcher.tickOnce(), 1);
    const turn1 = dispatches[0]!.frame.turnId;
    assert.doesNotThrow(() => { dispatcher.cancelActorTurn('w-sync-throw', 'operator_cancel'); });

    await dispatcher.stop();
    await sleep(10);
    assert.equal(unhandled.length, 0);
    assert.ok(logs.some((l) => l.event === 'gateway.node_turn_dispatcher.worktree_lease_release_error' && l.turnId === turn1 && l.error === 'sync_release_boom'));
  });

  it('expires remote worktree_lease after >90s disconnect -> immediately converges dispatchedByActor, WSS lease, and Kernel turn_attempts via sync action without 45m lockout', async (t) => {
    const tmp = makeTmpDir('leaf-i4889-sync-expire-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const worktreePath = path.join(tmp, 'xwt', 'repo', 'worker-sleep');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.mkdirSync(worktreePath, { recursive: true });

    let nowMs = 1_000_000;
    const kdb = openKernelDb(dbPath);
    const registry = new NodeRegistry(kdb, {
      disableReapTimer: true,
      defaultLeaseTtlMs: 60_000,
      waitingNodeGraceMs: 90_000,
    });
    const roStore = new GatewayRoStore({ dbPath, tracesDir });
    t.after(() => {
      roStore.close();
      registry.close();
      kdb.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    });

    registry.registerNode(
      { nodeId: 'mac-sleep', os: 'darwin', arch: 'arm64', transportMode: 'remote-cas', placement: 'desktop', capabilities: ['macos'], runtimes: [] },
      nowMs,
    );
    registry.registerNode(
      { nodeId: 'mac-backup', os: 'darwin', arch: 'arm64', transportMode: 'remote-cas', placement: 'desktop', capabilities: ['macos'], runtimes: [] },
      nowMs,
    );
    kdb.raw
      .prepare(
        `INSERT INTO inbox (seq, target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, drained_at, created_at)
         VALUES (42, 'w-sleep', 'root', 'message', '{"text":"run task"}', 'now', ?, NULL, ?)`,
      )
      .run(nowMs, nowMs);

    const { bridge, nodes, dispatches, leaseMachine } = createMockBridge(
      [
        makeNode('mac-sleep', [{ agentType: 'codex-cli', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }], {
          transportMode: 'remote-cas', placement: 'desktop', capabilities: ['macos'], lastSeenAt: nowMs,
        }),
        makeNode('mac-backup', [{ agentType: 'codex-cli', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }], {
          transportMode: 'remote-cas', placement: 'desktop', capabilities: ['macos'], lastSeenAt: nowMs, connected: false,
        }),
      ],
      { useLeaseMachine: true, now: () => nowMs },
    );

    const releasedTurns: Array<{ actorId: string; turnId: string; leaseEpoch: number; outcome: string; failureReason?: string }> = [];
    let nextKernelEpoch = 10;
    const kernelRequest = async <T = unknown>(req: Record<string, unknown> & { op: string }): Promise<T> => {
      if (req.op === 'worktree_lease.acquire') {
        return registry.acquireWorktreeLease(
          {
            leaseId: String(req.leaseId),
            nodeId: String(req.nodeId),
            actorId: String(req.actorId),
            turnId: String(req.turnId),
            worktreePath: String(req.worktreePath),
            branch: typeof req.branch === 'string' ? req.branch : undefined,
            ttlMs: typeof req.ttlMs === 'number' ? req.ttlMs : 60_000,
            remote: true,
          },
          nowMs,
        ) as T;
      }
      if (req.op === 'worktree_lease.release') {
        return registry.releaseWorktreeLease(
          { leaseId: String(req.leaseId), leaseEpoch: typeof req.leaseEpoch === 'number' ? req.leaseEpoch : undefined },
          nowMs,
        ) as T;
      }
      if (req.op === 'worktree_lease.heartbeat') {
        return registry.heartbeatWorktreeLease(
          { leaseId: String(req.leaseId), leaseEpoch: typeof req.leaseEpoch === 'number' ? req.leaseEpoch : undefined, ttlMs: typeof req.ttlMs === 'number' ? req.ttlMs : 60_000 },
          nowMs,
        ) as T;
      }
      if (req.op === 'turn.acquire') {
        const leaseEpoch = ++nextKernelEpoch;
        kdb.raw
          .prepare(
            `INSERT INTO turn_attempts (
               attempt_id, actor_id, turn_id, lease_epoch, attempt_num, max_attempts,
               status, owner_conn_id, had_progress, steps_completed, remote_node_id,
               started_at, updated_at
             ) VALUES (?, ?, ?, ?, 1, 3, 'running', 'conn:gw', 0, 0, ?, ?, ?)`,
          )
          .run(`att-${leaseEpoch}`, String(req.actorId), String(req.turnId), leaseEpoch, String(req.remoteNodeId), nowMs, nowMs);
        return { ok: true, leaseEpoch } as T;
      }
      if (req.op === 'turn.release') {
        const outcome = String(req.outcome ?? 'released');
        const failureReason = typeof req.failureReason === 'string' ? req.failureReason : undefined;
        releasedTurns.push({
          actorId: String(req.actorId),
          turnId: String(req.turnId),
          leaseEpoch: Number(req.leaseEpoch),
          outcome,
          failureReason,
        });
        kdb.raw
          .prepare(`UPDATE turn_attempts SET status = ?, failure_reason = ?, settled_at = ?, updated_at = ? WHERE actor_id = ? AND turn_id = ? AND lease_epoch = ?`)
          .run(outcome, failureReason ?? null, nowMs, nowMs, String(req.actorId), String(req.turnId), Number(req.leaseEpoch));
        return { ok: true } as T;
      }
      return { ok: true } as T;
    };

    const dispatcher = new GatewayNodeTurnDispatcher({
      nodeBridge: bridge,
      store: roStore,
      kernelRequest,
      getNodeDispatchPolicy: () => ({ mode: 'active' }),
      getSchedulerState: () => ({ draining: false }),
      listRunnable: () => [
        {
          actorId: 'w-sleep',
          kind: 'worker',
          model: 'codex-cli/gpt-5',
          requiredCapabilities: ['macos'],
          inputManifestSha256: 'd'.repeat(64),
          worktreePath,
          workspace: { kind: 'worktree', root: worktreePath, branch: 'feat/sleep' },
          oldestInboxSeq: 42,
        },
      ],
      worktreeLeaseTtlMs: 60_000,
      worktreeLeaseHeartbeatMs: 60_000,
      maxTurnDurationMs: 45 * 60 * 1_000,
      tickMs: 60_000,
      syncPollMs: 25,
      now: () => nowMs,
      log: () => {},
      env: {},
    });
    dispatcher.start();
    t.after(() => dispatcher.stop());

    // 1. Dispatch turn onto mac-sleep (acquires worktree_lease + Kernel 45m turn lease).
    await waitFor(() => dispatches.length === 1, 2_000);
    const firstDispatch = dispatches[0]!;
    assert.equal(firstDispatch.nodeId, 'mac-sleep');
    const turn1 = firstDispatch.frame.turnId;
    const lease1Id = firstDispatch.frame.worktreeLeaseId!;
    assert.ok(lease1Id);
    assert.equal(dispatcher.getActiveActorTurn('w-sleep')?.turnId, turn1);

    // 2. mac-sleep disconnects (sleep/network drop). Both nodes offline temporarily so we can observe clean convergence first.
    nodes.get('mac-sleep')!.connected = false;
    nodes.get('mac-backup')!.connected = false;
    leaseMachine.onNodeDisconnected('mac-sleep', nowMs);
    registry.disconnectNode('mac-sleep', { markLeasesWaiting: true }, nowMs);
    dispatcher.onNodeDisconnected('mac-sleep');

    // Within 90s grace (t + 30s): guard & Kernel turn lease must remain held.
    nowMs += 30_000;
    assert.equal(await dispatcher.tickOnce(), 0);
    assert.equal(dispatcher.getActiveActorTurn('w-sleep')?.turnId, turn1);
    assert.equal(releasedTurns.length, 0);

    // 3. Disconnect exceeds 90s (t + 91s, far short of 45m): Kernel reap marks worktree_lease expired and writes sync action.
    nowMs += 61_000;
    const reaped = registry.reapExpiredWorktreeLeases(nowMs);
    assert.deepEqual(reaped.expiredLeaseIds, [lease1Id]);

    // Dispatcher sync poller immediately observes the worktree_lease expired sync action and releases both actor guard & Kernel turn_attempts!
    await waitFor(() => dispatcher.getActiveActorTurn('w-sleep') === null && releasedTurns.length === 1, 2_000);
    assert.equal(leaseMachine.getLease(turn1)?.state, 'cancelled');
    assert.equal(leaseMachine.getLease(turn1)?.cancelReason, 'worktree_lease_expired');
    assert.deepEqual(releasedTurns[0], {
      actorId: 'w-sleep',
      turnId: turn1,
      leaseEpoch: 11,
      outcome: 'interrupted',
      failureReason: 'worktree_lease_expired',
    });
    assert.equal(dispatcher.getMetrics().backedOffActors, 0, 'expired worktree lease failover must not impose actor backoff');

    // 4. Backup node comes online -> actor immediately re-dispatches on mac-backup with bumped worktree epoch (no 45m lock).
    nodes.get('mac-backup')!.connected = true;
    nodes.get('mac-backup')!.lastSeenAt = nowMs;
    assert.equal(await dispatcher.tickOnce(), 1);
    assert.equal(dispatches.length, 2);
    assert.equal(dispatches[1]!.nodeId, 'mac-backup');
    assert.equal(dispatches[1]!.frame.leaseEpoch, 2);

    // 5. Sleeping node wakes up later and tries to reconcile stale turn1 -> BOTH WSS and Kernel reject with cancel_stale!
    const wssRec = leaseMachine.reconcileNodeHandshake('mac-sleep', [{ turnId: turn1, leaseEpoch: 1 }], nowMs + 1_000);
    assert.deepEqual(wssRec.staleTurnIds, [turn1]);
    assert.equal(wssRec.directives[0]?.action, 'cancel_stale');
    const kernelRec = registry.reconcileNodeWorktreeLeases('mac-sleep', { activeLeases: [{ turnId: turn1, leaseEpoch: 1 }] }, nowMs + 1_000);
    assert.deepEqual(kernelRec.cancelTurnIds, [turn1]);
    assert.equal(kernelRec.directives[0]?.action, 'cancel_stale');
  });

  it('converges expired worktree_lease via handleLeaseTransition(waiting_node) and pruneDispatchedGuards even before sync/reap, and ignores stale sync epochs', async (t) => {
    const tmp = makeTmpDir('leaf-i4889-guard-prune-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const wtA = path.join(tmp, 'xwt', 'repo', 'worker-a');
    const wtB = path.join(tmp, 'xwt', 'repo', 'worker-b');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.mkdirSync(wtA, { recursive: true });
    fs.mkdirSync(wtB, { recursive: true });

    let nowMs = 2_000_000;
    const kdb = openKernelDb(dbPath);
    const registry = new NodeRegistry(kdb, {
      disableReapTimer: true,
      defaultLeaseTtlMs: 60_000,
      waitingNodeGraceMs: 90_000,
    });
    const roStore = new GatewayRoStore({ dbPath, tracesDir });
    t.after(() => {
      roStore.close();
      registry.close();
      kdb.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    });

    registry.registerNode(
      { nodeId: 'mac-1', os: 'darwin', arch: 'arm64', transportMode: 'remote-cas', placement: 'desktop', capabilities: ['macos'], runtimes: [] },
      nowMs,
    );
    kdb.raw
      .prepare(
        `INSERT INTO inbox (seq, target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, drained_at, created_at)
         VALUES
           (1, 'w-a', 'root', 'message', '{"text":"task a"}', 'now', ?, NULL, ?),
           (2, 'w-b', 'root', 'message', '{"text":"task b"}', 'now', ?, NULL, ?)`,
      )
      .run(nowMs, nowMs, nowMs, nowMs);

    const { bridge, nodes, dispatches, leaseMachine } = createMockBridge(
      [
        makeNode('mac-1', [{ agentType: 'codex-cli', maxConcurrency: 4, availableConcurrency: 4, health: 'healthy' }], {
          transportMode: 'remote-cas', placement: 'desktop', capabilities: ['macos'], lastSeenAt: nowMs,
        }),
      ],
      { useLeaseMachine: true, now: () => nowMs },
    );

    const releasedTurns: Array<{ actorId: string; turnId: string; outcome: string; failureReason?: string }> = [];
    let nextEpoch = 20;
    const kernelRequest = async <T = unknown>(req: Record<string, unknown> & { op: string }): Promise<T> => {
      if (req.op === 'worktree_lease.acquire') {
        return registry.acquireWorktreeLease(
          {
            leaseId: String(req.leaseId),
            nodeId: String(req.nodeId),
            actorId: String(req.actorId),
            turnId: String(req.turnId),
            worktreePath: String(req.worktreePath),
            ttlMs: typeof req.ttlMs === 'number' ? req.ttlMs : 60_000,
            remote: true,
          },
          nowMs,
        ) as T;
      }
      if (req.op === 'worktree_lease.release') {
        return registry.releaseWorktreeLease(
          { leaseId: String(req.leaseId), leaseEpoch: typeof req.leaseEpoch === 'number' ? req.leaseEpoch : undefined },
          nowMs,
        ) as T;
      }
      if (req.op === 'turn.acquire') {
        const leaseEpoch = ++nextEpoch;
        kdb.raw
          .prepare(
            `INSERT INTO turn_attempts (
               attempt_id, actor_id, turn_id, lease_epoch, attempt_num, max_attempts,
               status, owner_conn_id, had_progress, steps_completed, remote_node_id,
               started_at, updated_at
             ) VALUES (?, ?, ?, ?, 1, 3, 'running', 'conn:gw', 0, 0, ?, ?, ?)`,
          )
          .run(`att-${leaseEpoch}`, String(req.actorId), String(req.turnId), leaseEpoch, String(req.remoteNodeId), nowMs, nowMs);
        return { ok: true, leaseEpoch } as T;
      }
      if (req.op === 'turn.release') {
        releasedTurns.push({
          actorId: String(req.actorId),
          turnId: String(req.turnId),
          outcome: String(req.outcome ?? 'released'),
          failureReason: typeof req.failureReason === 'string' ? req.failureReason : undefined,
        });
        return { ok: true } as T;
      }
      return { ok: true } as T;
    };

    const dispatcher = new GatewayNodeTurnDispatcher({
      nodeBridge: bridge,
      store: { db: roStore.db }, // Intentionally omit getSync/getDataVersion to verify handleLeaseTransition + pruneDispatchedGuards directly
      kernelRequest,
      getNodeDispatchPolicy: () => ({ mode: 'active' }),
      getSchedulerState: () => ({ draining: false }),
      listRunnable: () => [
        {
          actorId: 'w-a', kind: 'worker', model: 'codex-cli/gpt-5', requiredCapabilities: ['macos'],
          inputManifestSha256: 'e'.repeat(64), worktreePath: wtA,
          workspace: { kind: 'worktree', root: wtA, branch: 'feat/a' }, oldestInboxSeq: 1,
        },
        {
          actorId: 'w-b', kind: 'worker', model: 'codex-cli/gpt-5', requiredCapabilities: ['macos'],
          inputManifestSha256: 'f'.repeat(64), worktreePath: wtB,
          workspace: { kind: 'worktree', root: wtB, branch: 'feat/b' }, oldestInboxSeq: 2,
        },
      ],
      worktreeLeaseTtlMs: 60_000,
      worktreeLeaseHeartbeatMs: 60_000,
      maxTurnDurationMs: 45 * 60 * 1_000,
      tickMs: 60_000,
      now: () => nowMs,
      log: () => {},
      env: {},
    });
    dispatcher.start();
    t.after(() => dispatcher.stop());

    await waitFor(() => dispatches.length === 2, 2_000);
    const dispA = dispatches.find((d) => d.frame.actorId === 'w-a')!;
    const dispB = dispatches.find((d) => d.frame.actorId === 'w-b')!;

    // Stale sync action without leaseEpoch while active in DB MUST NOT cancel w-a.
    (dispatcher as unknown as { handleCancelSyncAction(a: unknown): void }).handleCancelSyncAction({
      entity_type: 'worktree_lease',
      entity_id: dispA.frame.worktreeLeaseId!,
      op: 'upsert',
      payload: { leaseId: dispA.frame.worktreeLeaseId!, nodeId: 'mac-1', status: 'expired' },
    });
    assert.equal(dispatcher.getActiveActorTurn('w-a')?.turnId, dispA.frame.turnId);

    // Give w-b a longer worktree TTL (115s) than the 90s WSS grace so we test BOTH paths:
    // - w-a expires at t0 + 90s -> handleLeaseTransition(waiting_node) cancels w-a immediately!
    // - w-b is still valid at t0 + 90s (25s left) -> stays guarded at 90s, then pruneDispatchedGuards cancels w-b at t0 + 116s even with 0 connected nodes!
    registry.heartbeatWorktreeLease({ leaseId: dispB.frame.worktreeLeaseId!, leaseEpoch: 1, ttlMs: 115_000 }, nowMs);

    nodes.get('mac-1')!.connected = false;
    leaseMachine.onNodeDisconnected('mac-1', nowMs);
    registry.disconnectNode('mac-1', { markLeasesWaiting: true }, nowMs);
    dispatcher.onNodeDisconnected('mac-1');

    // Advance 90_000ms -> LeaseStateMachine fires grace_disconnected -> waiting_node (Kernel reap has NOT run yet!)
    nowMs += 90_000;
    leaseMachine.advanceTime(nowMs);

    // w-a's worktree lease reached expires_at (90s) -> handleLeaseTransition immediately cancels w-a!
    await waitFor(() => releasedTurns.some((r) => r.actorId === 'w-a'), 2_000);
    assert.equal(dispatcher.getActiveActorTurn('w-a'), null);
    assert.equal(leaseMachine.getLease(dispA.frame.turnId)?.state, 'cancelled');
    assert.equal(releasedTurns.find((r) => r.actorId === 'w-a')?.failureReason, 'worktree_lease_expired');

    // w-b still has 25s left on its worktree lease -> MUST still be guarded at t0 + 90s!
    assert.equal(dispatcher.getActiveActorTurn('w-b')?.turnId, dispB.frame.turnId);
    assert.equal(leaseMachine.getLease(dispB.frame.turnId)?.state, 'waiting_node');

    // Advance past w-b's 115s worktree lease expiry with ZERO connected nodes -> pruneDispatchedGuards in tickOnce() cancels w-b immediately!
    nowMs += 26_000;
    assert.equal(await dispatcher.tickOnce(), 0);
    await waitFor(() => releasedTurns.some((r) => r.actorId === 'w-b'), 2_000);
    assert.equal(dispatcher.getActiveActorTurn('w-b'), null);
    assert.equal(leaseMachine.getLease(dispB.frame.turnId)?.state, 'cancelled');
    assert.equal(releasedTurns.find((r) => r.actorId === 'w-b')?.failureReason, 'worktree_lease_expired');
  });
});

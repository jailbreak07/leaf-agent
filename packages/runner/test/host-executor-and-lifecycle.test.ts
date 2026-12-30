import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import { ExecdClient } from '../../execd/src/index.ts';
import { tryResolveLiveBwrap } from '../../execd/test/helpers/bwrap.ts';
import { openKernelDb } from '../../kernel/src/index.ts';
import { createHostTurnExecutor } from '../src/host-turn-executor.ts';
import {
  HostTurnExecutor,
  PersistentWorkerLifecycleManager,
  ScheduleWindowRotationPolicy,
  createRunnerHarnessRegistry,
  resolveActorRuntimeMode,
  resolveNativeHarnessTarget,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type PersistentCliSessionHandle,
  type RunnerLoopConfig,
  type RuntimeSnapshot,
  type ShiftScheduleConfig,
} from '../src/index.ts';
import { runFixtureTurn } from './helpers/mock-turn.ts';
import { createTestKernel } from './helpers/kernel.ts';
import { withTmpDir } from './helpers/tmp.ts';

function makeCapturingProvider(kind: string, captured: ModelRequest[], replyText = 'ok'): ModelProvider {
  return {
    kind,
    async generate(req: ModelRequest): Promise<ModelResponse> {
      captured.push(req);
      return { text: replyText, toolCalls: [], stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5 } };
    },
  };
}

function makeStubTurnSummary(cfg: RunnerLoopConfig, fallbackTurnId: string) {
  return {
    status: 'completed' as const,
    actorId: cfg.actorId,
    sessionId: cfg.sessionId,
    turnId: cfg.turnId ?? fallbackTurnId,
    stepsCompleted: 1,
    drainedInboxSeqs: [] as number[],
    readTraceBodies: {},
    sealedCalls: 0,
    storeStats: { sqliteReads: 0, casReads: 0, casHits: 0, expiredPlaceholders: 0, ipcReads: 0 },
    ipcSent: {},
    committedSeq: 1,
  };
}

function makeLifecycleHandle(overrides: Partial<PersistentCliSessionHandle> = {}): PersistentCliSessionHandle & { closedCount: number } {
  let closed = false;
  let closedCount = 0;
  return {
    driverId: 'oar-claude',
    continuationKey: 'claude',
    runtimeId: 'rt-1',
    worktreeRoot: '/tmp/wt-1',
    model: 'claude-sonnet-4-6',
    effort: 'medium',
    sandboxMode: 'full_access',
    permissionMode: 'full_access',
    pid: 4242,
    externalSessionId: 'ext-sess-1',
    get closedCount() { return closedCount; },
    isExited: () => closed,
    abortTurn: async () => {},
    closeProcess: async () => { closed = true; closedCount += 1; },
    ...overrides,
  };
}

async function withMissingSocketExecutorEnv<T>(
  fn: (fixture: { tmp: string; dbPath: string; tracesDir: string; missingSocketPath: string }) => Promise<T>,
): Promise<T> {
  return await withTmpDir('leaf-host-close-', async (tmp) => {
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const missingSocketPath = path.join(tmp, 'nonexistent-kernel.sock');
    await fsp.mkdir(tracesDir, { recursive: true });
    const db = openKernelDb(dbPath);
    db.close();
    return await fn({ tmp, dbPath, tracesDir, missingSocketPath });
  });
}

describe('HostTurnExecutor Connect/Close Lifecycle', () => {
  it('aborts connect() mid-retry within <100ms without exhausting maxAttempts', async () => {
    await withMissingSocketExecutorEnv(async (fixture) => {
      const executor = await createHostTurnExecutor({
        dbPath: fixture.dbPath, tracesDir: fixture.tracesDir, socketPath: fixture.missingSocketPath,
        workerId: 'worker-mid-retry', idleSweepIntervalMs: 0, env: { ...process.env, LEAF_DATA_DIR: fixture.tmp },
      });

      let attempts = 0;
      const origConnect = executor.client.connect.bind(executor.client);
      executor.client.connect = async () => { attempts += 1; return origConnect(); };

      const connectPromise = executor.connect(50, 200);
      await new Promise((r) => setTimeout(r, 15));
      const closeStartedAt = Date.now();
      const closePromise = executor.close();

      await assert.rejects(
        connectPromise,
        (err: unknown) => err instanceof Error && (err as { code?: string }).code === 'EXECUTOR_CLOSED' && /closed/i.test(err.message),
      );
      const abortElapsedMs = Date.now() - closeStartedAt;
      await closePromise;

      assert.ok(abortElapsedMs < 100, `expected <100ms abort, took ${abortElapsedMs}ms`);
      assert.ok(attempts >= 1 && attempts <= 3, `expected 1..3 attempts, got ${attempts}`);
    });
  });

  it('rejects immediately with 0 attempts if connect() is called after close()', async () => {
    await withMissingSocketExecutorEnv(async (fixture) => {
      const executor = await createHostTurnExecutor({
        dbPath: fixture.dbPath, tracesDir: fixture.tracesDir, socketPath: fixture.missingSocketPath,
        workerId: 'worker-already-closed', idleSweepIntervalMs: 0, env: { ...process.env, LEAF_DATA_DIR: fixture.tmp },
      });

      let attempts = 0;
      executor.client.connect = async () => { attempts += 1; throw new Error('should never be invoked after close'); };

      await executor.close();
      const startedAt = Date.now();
      await assert.rejects(
        executor.connect(50, 200),
        (err: unknown) => err instanceof Error && (err as { code?: string }).code === 'EXECUTOR_CLOSED',
      );
      assert.equal(attempts, 0);
      assert.ok(Date.now() - startedAt < 50);
    });
  });

  it('closes client and aborts without retrying if close() races with an in-flight connect() attempt', async () => {
    await withMissingSocketExecutorEnv(async (fixture) => {
      const executor = await createHostTurnExecutor({
        dbPath: fixture.dbPath, tracesDir: fixture.tracesDir, socketPath: fixture.missingSocketPath,
        workerId: 'worker-inflight-race', idleSweepIntervalMs: 0, env: { ...process.env, LEAF_DATA_DIR: fixture.tmp },
      });

      let attempts = 0;
      let releaseConnect!: () => void;
      const inFlightConnectStarted = new Promise<void>((resolve) => {
        executor.client.connect = async () => {
          attempts += 1;
          resolve();
          await new Promise<void>((r) => { releaseConnect = r; });
          throw new Error('ECONNREFUSED');
        };
      });

      const connectPromise = executor.connect(50, 500);
      await inFlightConnectStarted;

      const closeStartedAt = Date.now();
      const closePromise = executor.close();
      releaseConnect();

      await assert.rejects(
        connectPromise,
        (err: unknown) => err instanceof Error && (err as { code?: string }).code === 'EXECUTOR_CLOSED',
      );
      const abortElapsedMs = Date.now() - closeStartedAt;
      await closePromise;

      assert.equal(attempts, 1);
      assert.ok(abortElapsedMs < 100);
    });
  });
});

describe('HostTurnExecutor Model & Worktree Override Threading', () => {
  for (const external of [true, false]) {
    it(external ? 'honors LEAF_EXECD_SOCK without starting a second daemon'
      : 'starts one private Pi daemon on demand and removes its state on close', async t => {
      if (!external && process.platform === 'linux' && !tryResolveLiveBwrap()) {
        return t.skip('[CAPABILITY_SKIP] Linux bwrap unavailable');
      }
      const k = await createTestKernel('leaf-pi-host-');
      t.after(k.cleanup);
      const actorId = 'pi-worker';
      await k.client.upsertActor({ id: actorId, kind: 'worker', name: actorId, model: 'openai/gpt-5', workDir: k.workDir });
      const privateDirs = async () => (await fsp.readdir(k.dir)).filter(name => name.startsWith('pi-execd-'));
      const socket = path.join(k.dir, 'external.sock');
      const host = await HostTurnExecutor.create({
        dbPath: k.dbPath, tracesDir: k.tracesDir, socketPath: k.sockPath, workerId: 'pi-host',
        policyFilePath: path.join(k.dir, 'policy.json'), idleSweepIntervalMs: 0,
        env: { LEAF_DATA_DIR: k.dir, PATH: process.env.PATH, ...(external ? { LEAF_EXECD_SOCK: socket } : {}) },
        runTurn: async cfg => {
          assert.deepEqual(await privateDirs(), []);
          if (external) {
            assert.ok(cfg.delegateExecutor instanceof ExecdClient);
            assert.equal(cfg.delegateExecutor, cfg.execdClient);
            assert.equal(cfg.getBundledPiExecutor, undefined);
          } else {
            assert.equal(cfg.delegateExecutor, undefined);
            assert.ok(cfg.getBundledPiExecutor);
            const [first, second] = await Promise.all([cfg.getBundledPiExecutor(), cfg.getBundledPiExecutor()]);
            assert.equal(first, second);
            assert.ok(first instanceof ExecdClient);
            assert.equal((await first.ping()).ok, true);
            assert.equal((await privateDirs()).length, 1);
          }
          return makeStubTurnSummary(cfg, 'pi-turn');
        },
      });
      try {
        await host.connect();
        await host.executeTurn({ actorId, sessionId: 'pi-session' });
      } finally {
        await host.close();
      }
      assert.deepEqual(await privateDirs(), []);
    });
  }

  it('honors cross-provider req.model override without mismatching provider and model (including overriding CLI-prefixed actor.model)', async () => {
    const k = await createTestKernel('leaf-host-model-override-');
    try {
      await k.client.upsertActor({ id: 'w-cross-provider', kind: 'worker', name: 'w-cross-provider', model: 'openai/gpt-5', workDir: k.workDir });
      await k.client.postInbox({ targetActorId: 'w-cross-provider', senderId: 'user', kind: 'message', payload: { text: 'hello cross provider' } });
      await k.client.upsertActor({ id: 'w-cli-to-api', kind: 'worker', name: 'w-cli-to-api', model: 'agy-cli/gemini-2.5-pro', workDir: k.workDir });
      await k.client.postInbox({ targetActorId: 'w-cli-to-api', senderId: 'user', kind: 'message', payload: { text: 'override cli model to anthropic api' } });

      const host = await HostTurnExecutor.create({
        dbPath: k.dbPath, tracesDir: k.tracesDir, socketPath: k.sockPath,
        policyFilePath: path.join(k.dir, 'policy.json'), workerId: 'runner-model', idleSweepIntervalMs: 0, runTurn: runFixtureTurn,
        env: { LEAF_DATA_DIR: k.dir, LEAF_OPENAI_KEYS: 'sk-openai-test-key', LEAF_ANTHROPIC_KEYS: 'sk-ant-' + 'test-key' },
      });

      try {
        await host.connect();

        const captured1: ModelRequest[] = [];
        let selectedProviderKind1: string | undefined;
        let wrapCtx1: { effectiveModel: string; provider: string } | undefined;
        const res1 = await host.executeTurn({
          actorId: 'w-cross-provider', sessionId: 'sess-cross-1', model: 'anthropic/claude-sonnet-4',
          wrapProvider: (effectiveProvider, ctx) => {
            selectedProviderKind1 = effectiveProvider?.kind;
            wrapCtx1 = { effectiveModel: ctx.effectiveModel, provider: ctx.provider };
            return makeCapturingProvider(effectiveProvider?.kind ?? 'unknown', captured1, 'anthropic-ok');
          },
        });
        assert.equal(res1.summary.status, 'completed', `turn failed: ${res1.summary.reason}`);
        assert.equal(selectedProviderKind1, 'anthropic');
        assert.equal(wrapCtx1?.effectiveModel, 'anthropic/claude-sonnet-4');
        assert.equal(wrapCtx1?.provider, 'api:anthropic');
        assert.equal(res1.effectiveModel, 'anthropic/claude-sonnet-4');
        assert.equal(res1.provider, 'api:anthropic');
        assert.equal(captured1.length, 1);
        assert.equal(captured1[0]!.model, 'anthropic/claude-sonnet-4');
        assert.ok(captured1[0]!.system.includes('- Model: anthropic/claude-sonnet-4'));

        const captured2: ModelRequest[] = [];
        let selectedProviderKind2: string | undefined;
        let wrapCtx2: { effectiveModel: string; provider: string } | undefined;
        const res2 = await host.executeTurn({
          actorId: 'w-cli-to-api', sessionId: 'sess-cli-override-1', model: 'anthropic/claude-sonnet-4',
          wrapProvider: (effectiveProvider, ctx) => {
            selectedProviderKind2 = effectiveProvider?.kind;
            wrapCtx2 = { effectiveModel: ctx.effectiveModel, provider: ctx.provider };
            return makeCapturingProvider(effectiveProvider?.kind ?? 'unknown', captured2, 'cli-to-api-ok');
          },
        });
        assert.equal(res2.summary.status, 'completed', `turn failed: ${res2.summary.reason}`);
        assert.equal(selectedProviderKind2, 'anthropic');
        assert.equal(wrapCtx2?.provider, 'api:anthropic');
        assert.equal(res2.provider, 'api:anthropic');
        assert.equal(captured2.length, 1);
        assert.equal(captured2[0]!.model, 'anthropic/claude-sonnet-4');
      } finally {
        await host.close();
      }
    } finally {
      await k.cleanup();
    }
  });

  it('honors req.worktreePath override in API turns (system prompt, tool cwd) and delegate turns (cwd + workspace root while preserving writeScope)', async () => {
    const k = await createTestKernel('leaf-host-wt-override-');
    const repoDir = path.join(k.dir, 'repo');
    const storedWtDir = path.join(k.dir, 'wt-stored');
    const overrideWtDir = path.join(k.dir, 'wt-override');
    await Promise.all([fsp.mkdir(repoDir, { recursive: true }), fsp.mkdir(storedWtDir, { recursive: true }), fsp.mkdir(overrideWtDir, { recursive: true })]);
    await fsp.writeFile(path.join(overrideWtDir, 'marker.txt'), 'from-override-worktree\n', 'utf8');
    await fsp.writeFile(path.join(storedWtDir, 'marker.txt'), 'from-stored-worktree\n', 'utf8');

    try {
      await k.client.upsertActor({
        id: 'w-api-wt', kind: 'worker', name: 'w-api-wt', model: 'mock/leaf-agent', workDir: storedWtDir,
        workspace: { kind: 'worktree', id: 'wt-api-1', root: storedWtDir, repo: repoDir, branch: 'leaf/w-api-wt', writeScope: ['src/**'] },
      });
      await k.client.postInbox({ targetActorId: 'w-api-wt', senderId: 'user', kind: 'message', payload: { text: 'check working directory' } });

      await k.client.upsertActor({
        id: 'w-delegate-wt', kind: 'worker', name: 'w-delegate-wt', model: 'openai/gpt-5', workDir: storedWtDir,
        workspace: { kind: 'worktree', id: 'wt-del-1', root: storedWtDir, repo: repoDir, branch: 'leaf/w-delegate-wt', writeScope: ['src/**'] },
      });
      await k.client.postInbox({ targetActorId: 'w-delegate-wt', senderId: 'user', kind: 'message', payload: { text: 'run delegated work in override worktree' } });

      const apiCaptured: ModelRequest[] = [];
      let apiToolOutputObserved = '';
      const apiToolProvider: ModelProvider = {
        kind: 'mock',
        async generate(req: ModelRequest): Promise<ModelResponse> {
          apiCaptured.push(req);
          if (apiCaptured.length === 1) {
            return { text: '', toolCalls: [{ callId: 'call-read-marker', tool: 'read', args: { path: 'marker.txt' } }], stopReason: 'tool_use', usage: { inputTokens: 10, outputTokens: 5 } };
          }
          const lastToolMsg = [...req.messages].reverse().find((m) => m.role === 'tool');
          apiToolOutputObserved = typeof lastToolMsg?.content === 'string' ? lastToolMsg.content : '';
          return { text: 'api-wt-ok', toolCalls: [], stopReason: 'end_turn', usage: { inputTokens: 12, outputTokens: 5 } };
        },
      };
      let delegateReqObserved: Record<string, unknown> | undefined;
      const fakeExecdClient = {
        runDelegate: async (req: Record<string, unknown>) => {
          delegateReqObserved = req;
          return { ok: true, status: 'completed', exitCode: 0, finalText: 'delegate done', durationMs: 5, usage: { inputTokens: 12, outputTokens: 6 } };
        },
        cancelDelegate: async () => ({ ok: true }),
        bgList: async () => ({ ok: true, tasks: [] }),
        close: async () => {},
      } as unknown as ExecdClient;

      const host = await HostTurnExecutor.create({
        dbPath: k.dbPath, tracesDir: k.tracesDir, socketPath: k.sockPath,
        policyFilePath: path.join(k.dir, 'policy.json'), workerId: 'runner-wt', idleSweepIntervalMs: 0,
        runTurn: runFixtureTurn, execdClient: fakeExecdClient, provider: apiToolProvider, env: { LEAF_DATA_DIR: k.dir },
      });

      try {
        await host.connect();

        const apiRes = await host.executeTurn({ actorId: 'w-api-wt', sessionId: 'sess-api-wt-1', worktreePath: overrideWtDir });
        assert.equal(apiRes.summary.status, 'completed', `api turn failed: ${apiRes.summary.reason}`);
        assert.equal(apiRes.worktreeRoot, path.resolve(overrideWtDir));
        assert.equal(apiCaptured.length, 2);
        assert.ok(apiCaptured[0]!.system.includes(`- Working directory: ${path.resolve(overrideWtDir)}`));
        assert.ok(!apiCaptured[0]!.system.includes(`- Working directory: ${path.resolve(storedWtDir)}`));
        assert.ok(apiToolOutputObserved.includes('from-override-worktree'));

        const delRes = await host.executeTurn({
          actorId: 'w-delegate-wt', sessionId: 'sess-del-wt-1', model: 'delegate:codex/gpt-5.4', worktreePath: overrideWtDir,
        });
        assert.equal(delRes.summary.status, 'completed', `delegate turn failed: ${delRes.summary.reason}`);
        assert.equal(delRes.worktreeRoot, path.resolve(overrideWtDir));
        assert.equal(delRes.effectiveModel, 'delegate:codex/gpt-5.4');
        assert.ok(delegateReqObserved);
        assert.equal(delegateReqObserved.cwd, path.resolve(overrideWtDir));
        assert.equal(delegateReqObserved.workDir, path.resolve(overrideWtDir));
        assert.equal(delegateReqObserved.worktreeRoot, path.resolve(overrideWtDir));
        assert.deepEqual(delegateReqObserved.writeScope, ['src/**']);
        assert.equal(delegateReqObserved.engine, 'delegate:codex');
        assert.equal(delegateReqObserved.provider, 'codex');
        assert.equal(delegateReqObserved.model, 'gpt-5.4');
      } finally {
        await host.close();
      }
    } finally {
      await k.cleanup();
    }
  });

  it('rejects read-only release req.worktreePath overrides and omits model/worktreePath when callers omit them', async () => {
    const k = await createTestKernel('leaf-host-guard-');
    const releasesDir = path.join(k.dir, 'releases');
    const forbiddenWt = path.join(releasesDir, 'v1.0.0');
    await fsp.mkdir(forbiddenWt, { recursive: true });

    try {
      await k.client.upsertActor({ id: 'w-guard', kind: 'worker', name: 'w-guard', model: 'openai/gpt-5', workDir: k.workDir });

      const observedConfigs: RunnerLoopConfig[] = [];
      const host = await HostTurnExecutor.create({
        dbPath: k.dbPath, tracesDir: k.tracesDir, socketPath: k.sockPath,
        policyFilePath: path.join(k.dir, 'policy.json'), workerId: 'runner-guard', idleSweepIntervalMs: 0,
        env: { LEAF_DATA_DIR: k.dir, LEAF_RELEASES_DIR: releasesDir },
        runTurn: async (cfg) => {
          observedConfigs.push(cfg);
          return makeStubTurnSummary(cfg, 't-guard');
        },
      });

      try {
        await host.connect();

        const r1 = await host.executeTurn({ actorId: 'w-guard', sessionId: 's-omitted' });
        assert.equal(r1.worktreeRoot, path.resolve(k.workDir));
        assert.equal('model' in observedConfigs[0]!, false);
        assert.equal('worktreePath' in observedConfigs[0]!, false);

        const r2 = await host.executeTurn({ actorId: 'w-guard', sessionId: 's-forbidden', worktreePath: forbiddenWt, model: '   ' });
        assert.equal(r2.worktreeRoot, path.resolve(k.workDir));
        assert.equal('model' in observedConfigs[1]!, false);
        assert.equal('worktreePath' in observedConfigs[1]!, false);

        const validWt = path.join(k.dir, 'valid-wt');
        await fsp.mkdir(validWt, { recursive: true });
        const r3 = await host.executeTurn({
          actorId: 'w-guard', sessionId: 's-valid', model: '  anthropic/claude-sonnet-4  ', worktreePath: `  ${validWt}  `,
        });
        assert.equal(r3.worktreeRoot, path.resolve(validWt));
        assert.equal(observedConfigs[2]!.model, 'anthropic/claude-sonnet-4');
        assert.equal(observedConfigs[2]!.worktreePath, path.resolve(validWt));
      } finally {
        await host.close();
      }
    } finally {
      await k.cleanup();
    }
  });
});

describe('Worker Lifecycle Wiring, Hibernation Guards & Shift Rotation Protection', () => {
  it('HostTurnExecutor instantiates PersistentWorkerLifecycleManager, threads it to runTurnLoop, and shuts down cleanly', async () => {
    const k = await createTestKernel('leaf-host-wl-');
    let receivedLifecycle: PersistentWorkerLifecycleManager | undefined;
    try {
      await k.client.upsertActor({ id: 'w-host-1', kind: 'worker', name: 'w-host-1', model: 'claude/sonnet', workDir: k.dir });
      const host = await HostTurnExecutor.create({
        dbPath: k.dbPath, tracesDir: k.tracesDir, socketPath: k.sockPath,
        workerId: 'runner-test-1', idleSweepIntervalMs: 60_000,
        runTurn: async (cfg) => {
          receivedLifecycle = cfg.workerLifecycle;
          return makeStubTurnSummary(cfg, 't1');
        },
      });
      assert.ok(host.workerLifecycle instanceof PersistentWorkerLifecycleManager);
      await host.connect();
      await host.executeTurn({ actorId: 'w-host-1', sessionId: 's-1' });
      assert.equal(receivedLifecycle, host.workerLifecycle);

      const h = makeLifecycleHandle({ worktreeRoot: k.dir });
      host.workerLifecycle.beginTurn('w-host-1', { turnId: 't-live', driverId: 'oar-claude', continuationKey: 'claude', worktreeRoot: k.dir });
      await host.workerLifecycle.onTurnEnd('w-host-1', { turnId: 't-live', sessionHandle: h, sessionId: 'ext-1' });
      assert.equal(host.workerLifecycle.get('w-host-1')?.hasLiveProcess, true);

      await host.closeWorker('w-host-1', 'issue_closed');
      assert.equal(h.closedCount, 1);
      assert.equal(host.workerLifecycle.get('w-host-1')?.state, 'closed');
      await host.close();
    } finally {
      await k.cleanup();
    }
  });

  it('protects spontaneous wake turns from hibernation, dedupes seq, closes incompatible handles, and guards async hibernate TOCTOU', async () => {
    let now = 1_000_000;
    let resolveProbe!: () => void;
    let probeStarted!: () => void;
    const probeGate = new Promise<void>((r) => { resolveProbe = r; });
    const probeEntered = new Promise<void>((r) => { probeStarted = r; });

    const mgr = new PersistentWorkerLifecycleManager({
      idleHibernationMs: 5_000,
      now: () => now,
      processEnvelopeProbe: async () => {
        probeStarted();
        await probeGate;
        return { alive: true, activeDescendantPids: [], checkedAt: now };
      },
    });

    mgr.beginTurn('w-1', { turnId: 't-1', driverId: 'oar-claude', continuationKey: 'claude', runtimeId: 'rt-1', worktreeRoot: '/tmp/wt-1', model: 'claude-sonnet-4-6' });
    mgr.observeEvent('w-1', { kind: 'frame', seq: 10, agentPath: [], events: [{ type: 'task_started', taskId: 'bg-1', taskType: 'shell', background: true }] });
    mgr.observeEvent('w-1', { kind: 'frame', seq: 10, agentPath: [], events: [{ type: 'task_ended', taskId: 'bg-1', status: 'completed' }] });
    assert.equal(mgr.get('w-1')?.activeBackgroundTasks, 1);

    const h1 = makeLifecycleHandle();
    const mgr2 = new PersistentWorkerLifecycleManager({ idleHibernationMs: 5_000, now: () => now });
    mgr2.beginTurn('w-2', { turnId: 't-1', driverId: 'oar-claude', continuationKey: 'claude', runtimeId: 'rt-1', worktreeRoot: '/tmp/wt-1', model: 'claude-sonnet-4-6' });
    await mgr2.onTurnEnd('w-2', { turnId: 't-1', sessionHandle: h1, sessionId: 'ext-sess-1', nowMs: now });
    mgr2.observeEvent('w-2', { kind: 'frame', seq: 20, agentPath: [], events: [{ type: 'turn_started', spontaneous: true }] }, now);
    assert.equal(mgr2.get('w-2')?.state, 'active_turn');
    assert.equal(mgr2.isProtectedFromEviction('w-2'), true);
    now += 60_000;
    const hibDuringWake = await mgr2.hibernateIfEligible('w-2', now);
    assert.equal(hibDuringWake.hibernated, false);
    assert.equal(hibDuringWake.reason, 'active_turn');

    mgr2.observeEvent('w-2', { kind: 'frame', seq: 21, agentPath: [], events: [{ type: 'turn_ended', outcome: 'completed' }] }, now);
    assert.equal(mgr2.get('w-2')?.state, 'idle_warm');

    const beginIncompat = mgr2.beginTurn('w-2', {
      turnId: 't-2', driverId: 'oar-claude', continuationKey: 'claude', runtimeId: 'rt-1',
      worktreeRoot: '/tmp/wt-1', model: 'claude-opus-4-6', forceFreshSession: true,
    });
    assert.equal(beginIncompat.reusedWarmSession, false);
    assert.equal(beginIncompat.resumeSessionId, null);
    assert.equal(h1.closedCount, 1);

    const h2 = makeLifecycleHandle();
    const mgr3 = new PersistentWorkerLifecycleManager({
      idleHibernationMs: 5_000,
      now: () => now,
      processEnvelopeProbe: async () => {
        probeStarted();
        await probeGate;
        return { alive: true, activeDescendantPids: [], checkedAt: now };
      },
    });
    mgr3.attachSessionHandle('w-toctou', h2);
    const hibPromise = mgr3.hibernateIfEligible('w-toctou', now + 60_000);
    await probeEntered;
    mgr3.beginTurn('w-toctou', { turnId: 't-concurrent', driverId: 'oar-claude', continuationKey: 'claude', runtimeId: 'rt-1', worktreeRoot: '/tmp/wt-1', model: 'claude-sonnet-4-6' });
    resolveProbe();
    const toctouRes = await hibPromise;
    assert.equal(toctouRes.hibernated, false);
    assert.equal(toctouRes.reason, 'active_turn');
    assert.equal(h2.closedCount, 0);
  });

  it('strips secrets for opencode/agy registry, routes native opencode, and protects waiting_background in ShiftRotationPolicy', () => {
    const reg = createRunnerHarnessRegistry({
      PATH: process.env.PATH,
      LEAF_ADMIN_TOKEN: 'admin-leak',
      LEAF_GATEWAY_TOKEN: 'gw-leak',
      LEAF_CUSTOM_GATEWAY_API_KEY: 'custom-gw-leak',
      ANTHROPIC_API_KEY: 'ant-leak',
      CLAUDECODE: '1',
      CLAUDE_CODE_SESSION_ID: 'nested-1',
    });
    assert.equal(reg.resolve('opencode')?.id, 'oar-opencode');
    assert.equal(reg.resolve('oar-agy')?.id, 'oar-agy');

    assert.equal(resolveActorRuntimeMode({ id: 'w1', kind: 'worker', model: 'opencode/gpt-5' }, { env: {} }), 'opencode');
    assert.equal(resolveActorRuntimeMode({ id: 'w1', kind: 'worker', model: 'opencode' }, { env: {} }), 'opencode');
    const target = resolveNativeHarnessTarget({ resolvedModelRaw: 'opencode/gpt-5', harnessRegistry: reg, env: {} });
    assert.equal(target.rawCli, 'opencode');
    assert.equal(target.engine, 'pool:opencode');
    assert.equal(target.continuationKey, 'opencode');
    assert.equal(target.runtimeMode, 'opencode');

    const sched: ShiftScheduleConfig = {
      timezone: 'UTC',
      maxJitterMinutes: 0,
      shifts: [
        { runtimeId: 'rt-a', activeStart: '00:00', drainStart: '11:00', shiftEnd: '12:00' },
        { runtimeId: 'rt-b', activeStart: '11:00', drainStart: '23:00', shiftEnd: '23:59' },
      ],
    };
    const policy = new ScheduleWindowRotationPolicy(sched);
    const noonPlus = Date.UTC(2026, 0, 1, 13, 0, 0);
    const snaps: RuntimeSnapshot[] = [
      {
        profile: { id: 'rt-a', agentType: 'claude', enabled: true, seedHomeDir: '/tmp/a', maxConcurrency: 1, weight: 1 },
        state: 'active', inFlight: 0, available: 1, cooldownUntil: null, consecutive429s: 0, lastUsedAt: null, last429At: null, haltedAt: null, haltReason: null, haltErrorCode: null,
      },
      {
        profile: { id: 'rt-b', agentType: 'claude', enabled: true, seedHomeDir: '/tmp/b', maxConcurrency: 2, weight: 1 },
        state: 'active', inFlight: 0, available: 2, cooldownUntil: null, consecutive429s: 0, lastUsedAt: null, last429At: null, haltedAt: null, haltReason: null, haltErrorCode: null,
      },
    ];

    const stayNullSid = policy.select(snaps, {
      agentType: 'claude', actorId: 'w-bg', actorKind: 'worker', priorRuntimeId: 'rt-a', priorSessionId: null,
      priorLastTurnAtMs: noonPlus - 10_000, priorCompacted: false, activeBackgroundTasks: 1, workerLifecycleState: 'waiting_background', nowMs: noonPlus,
    });
    assert.equal(stayNullSid.ok, true);
    if (stayNullSid.ok) {
      assert.equal(stayNullSid.runtime.id, 'rt-a');
      assert.equal(stayNullSid.switchedRuntime, false);
    }

    const satRes = policy.select([{ ...snaps[0]!, inFlight: 1, available: 0 }, snaps[1]!], {
      agentType: 'claude', actorId: 'w-bg', actorKind: 'worker', priorRuntimeId: 'rt-a', priorSessionId: 'sess-a',
      priorLastTurnAtMs: noonPlus - 10_000, priorCompacted: false, activeBackgroundTasks: 1, workerLifecycleState: 'waiting_background', nowMs: noonPlus,
    });
    assert.equal(satRes.ok, false);
    if (!satRes.ok) assert.equal(satRes.reason, 'all_at_capacity');
  });
});

describe('HostTurnExecutor local worktree_lease mutual exclusion & split-brain protection', () => {
  it('keeps the winning turn and its heartbeat alive when two local runners race for one managed worker', async (t) => {
    const k = await createTestKernel('leaf-local-wt-race-');
    const actorId = 'w-race';
    const opts = {
      dbPath: k.dbPath, tracesDir: k.tracesDir, socketPath: k.sockPath,
      runTurn: runFixtureTurn, idleSweepIntervalMs: 0, worktreeLeaseHeartbeatMs: 100, env: { LEAF_DATA_DIR: k.dir },
    };
    const finish = Promise.withResolvers<void>();
    const provider: ModelProvider = {
      kind: 'mock',
      async generate() {
        await finish.promise;
        return { text: 'done', toolCalls: [], stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5 } };
      },
    };
    const a = await HostTurnExecutor.create({ ...opts, workerId: 'runner-a', provider });
    const b = await HostTurnExecutor.create({ ...opts, workerId: 'runner-b', provider });
    try {
      await k.client.upsertActor({
        id: actorId, kind: 'worker', name: actorId, model: 'mock/leaf-agent', workDir: k.workDir,
        workspace: { kind: 'worktree', id: 'wt-race', root: k.workDir, repo: k.dir, branch: 'leaf/race', writeScope: ['**'] },
      });
      await k.client.postInbox({ targetActorId: actorId, senderId: 'user', kind: 'message', payload: { text: 'go' } });
      await Promise.all([a.connect(), b.connect()]);

      // Both runners see the idle worker. Keep the winner in the provider until the loser has unwound.
      const turns = [a, b].map(host => host.executeTurn({ actorId, sessionId: host.workerId }));
      try {
        const loser = await Promise.race(turns);
        assert.equal(loser.summary.status, 'busy');
        await t.waitFor(() => assert.ok(k.server.scheduler.getActiveTurn(actorId)));
        const leases = () => k.server.nodeRegistry.listWorktreeLeases({ actorId }).leases;
        const initial = leases();
        assert.equal(initial.length, 1, 'the contender must not replace the original lease');
        const [held] = initial;
        assert.equal(held.status, 'active');
        assert.equal(loser.summary.reason, 'worktree_locked:local');
        const contender = loser.summary.sessionId === a.workerId ? a : b;
        // Retry after turn.acquire has committed, while the same lease is still active.
        const retry = await contender.executeTurn({ actorId, sessionId: 'retry' });
        assert.equal(retry.summary.reason, 'worktree_locked:local');
        assert.equal(contender.client.sent.get('worktree_lease.acquire'), 2);
        assert.equal(contender.client.sent.get('turn.acquire'), undefined);
        assert.equal(contender.client.sent.get('worktree_lease.release'), undefined);
        await t.waitFor(() => assert.ok(leases()[0].heartbeatAt > held.heartbeatAt));
        assert.equal(leases()[0].leaseId, held.leaseId);
        assert.equal(leases()[0].leaseEpoch, held.leaseEpoch);
        finish.resolve();
        const results = await Promise.all(turns);
        assert.deepEqual(results.map(r => r.summary.status).sort(), ['busy', 'completed']);
        assert.equal(leases()[0].status, 'released');
      } finally {
        finish.resolve();
        await Promise.allSettled(turns);
      }
    } finally {
      await Promise.all([a.close(), b.close()]);
      await k.cleanup();
    }
  });

  it('blocks local execution while remote node holds active or waiting_node lease, acquires/releases local lease on managed worktree, fences remote during local turn, and aborts on lost lease', async () => {
    const k = await createTestKernel('leaf-r62-wt-lease-');
    const repoDir = path.join(k.dir, 'repo');
    const managedWtDir = path.join(await fsp.realpath(k.dir), 'wt-managed');
    await Promise.all([
      fsp.mkdir(repoDir, { recursive: true }),
      fsp.mkdir(managedWtDir, { recursive: true }),
    ]);

    try {
      await k.client.request({
        op: 'node.register',
        nodeId: 'node-remote-1',
        os: 'darwin',
        arch: 'arm64',
        placement: 'desktop',
        transportMode: 'remote-cas',
        runtimes: [{ agentType: 'claude', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }],
      });
      await k.client.upsertActor({
        id: 'w-hybrid',
        kind: 'worker',
        name: 'w-hybrid',
        model: 'mock/leaf-agent',
        workDir: managedWtDir,
        workspace: { kind: 'worktree', id: 'wt-1', root: managedWtDir, repo: repoDir, branch: 'leaf/w-hybrid', writeScope: ['**'] },
      });

      let turnRunCount = 0;
      let releaseMidTurn!: () => void;
      let midTurnReached!: () => void;
      const midTurnGate = new Promise<void>((r) => { midTurnReached = r; });
      const holdTurnGate = new Promise<void>((r) => { releaseMidTurn = r; });
      let observedAbortReason: unknown;

      const host = await HostTurnExecutor.create({
        dbPath: k.dbPath,
        tracesDir: k.tracesDir,
        socketPath: k.sockPath,
        policyFilePath: path.join(k.dir, 'policy.json'),
        workerId: 'runner-local-1',
        idleSweepIntervalMs: 0,
        worktreeLeaseTtlMs: 5_000,
        worktreeLeaseHeartbeatMs: 120,
        env: { LEAF_DATA_DIR: k.dir },
        runTurn: (async (cfg) => {
          turnRunCount += 1;
          if (cfg.sessionId === 'sess-hold') {
            midTurnReached();
            await holdTurnGate;
          } else if (cfg.sessionId === 'sess-abort') {
            await new Promise<void>((resolve) => {
              if (cfg.externalSignal?.aborted) {
                observedAbortReason = cfg.externalSignal.reason;
                resolve();
                return;
              }
              cfg.externalSignal?.addEventListener('abort', () => {
                observedAbortReason = cfg.externalSignal?.reason;
                resolve();
              }, { once: true });
            });
          }
          return {
            status: 'completed',
            actorId: cfg.actorId,
            sessionId: cfg.sessionId,
            turnId: cfg.turnId ?? 't-stub',
            stepsCompleted: 1,
            drainedInboxSeqs: [],
            readTraceBodies: {},
            sealedCalls: 0,
          };
        }) as Parameters<typeof HostTurnExecutor.create>[0]['runTurn'],
      });

      try {
        await host.connect();

        // 1. Remote node holds ACTIVE lease on managedWtDir for the SAME actor -> local runner MUST return busy without running turn
        const remoteAcq = await k.client.request<{ ok: true; lease: { leaseId: string; leaseEpoch: number } }>({
          op: 'worktree_lease.acquire',
          leaseId: 'wl-remote-1',
          nodeId: 'node-remote-1',
          actorId: 'w-hybrid',
          turnId: 'turn-r1',
          worktreePath: managedWtDir,
          ttlMs: 30_000,
        });
        assert.equal(remoteAcq.ok, true);
        assert.equal(remoteAcq.lease.leaseEpoch, 1);

        const blockedActive = await host.executeTurn({ actorId: 'w-hybrid', sessionId: 'sess-blocked-active' });
        assert.equal(blockedActive.summary.status, 'busy');
        assert.equal(blockedActive.summary.reason, 'worktree_locked:node-remote-1');
        assert.equal(blockedActive.summary.committedSeq, 0);
        assert.equal(blockedActive.summary.storeStats.ipcReads, 0);
        assert.equal(blockedActive.summary.ipcSent['worktree_lease.acquire'], 1);
        assert.equal(turnRunCount, 0);

        // 2. Remote node transitions to WAITING_NODE -> local runner MUST STILL be blocked
        await k.client.request({ op: 'worktree_lease.mark_waiting_node', nodeId: 'node-remote-1' });
        const blockedWaiting = await host.executeTurn({ actorId: 'w-hybrid', sessionId: 'sess-blocked-waiting' });
        assert.equal(blockedWaiting.summary.status, 'busy');
        assert.equal(blockedWaiting.summary.reason, 'worktree_locked:node-remote-1');
        assert.equal(turnRunCount, 0);

        // 3. Caller-managed lease (e.g. LocalFsTurnTransportAdapter) bypasses double-acquire cleanly
        const managedRes = await host.executeTurn({
          actorId: 'w-hybrid',
          sessionId: 'sess-caller-managed',
          worktreeLeaseManaged: true,
        });
        assert.equal(managedRes.summary.status, 'completed');
        assert.equal(turnRunCount, 1);

        // 4. Release remote lease -> local runner acquires lease (epoch 2), blocks remote node mid-turn, and releases on finish
        await k.client.request({ op: 'worktree_lease.release', leaseId: 'wl-remote-1', leaseEpoch: 1 });
        const localHoldPromise = host.executeTurn({ actorId: 'w-hybrid', sessionId: 'sess-hold' });
        await midTurnGate;

        const activeLeasesMidTurn = await k.client.request<{ leases: Array<{ leaseId: string; nodeId: string; leaseEpoch: number; status: string }> }>({
          op: 'worktree_lease.list',
          activeOnly: true,
        });
        assert.equal(activeLeasesMidTurn.leases.length, 1);
        assert.equal(activeLeasesMidTurn.leases[0]!.nodeId, 'local');
        assert.equal(activeLeasesMidTurn.leases[0]!.leaseEpoch, 2);

        const remoteBlockedByLocal = await k.client.request<{ ok: false; reason: string; holderNodeId: string }>({
          op: 'worktree_lease.acquire',
          nodeId: 'node-remote-1',
          actorId: 'w-hybrid',
          worktreePath: managedWtDir,
        });
        assert.equal(remoteBlockedByLocal.ok, false);
        assert.equal(remoteBlockedByLocal.reason, 'worktree_locked');
        assert.equal(remoteBlockedByLocal.holderNodeId, 'local');

        releaseMidTurn();
        const holdRes = await localHoldPromise;
        assert.equal(holdRes.summary.status, 'completed');

        // Lease MUST be released after local turn finishes, allowing remote to acquire at epoch 3
        const activeAfterLocal = await k.client.request<{ leases: unknown[] }>({ op: 'worktree_lease.list', activeOnly: true });
        assert.equal(activeAfterLocal.leases.length, 0);

        const remoteAfterLocal = await k.client.request<{ ok: true; lease: { leaseId: string; leaseEpoch: number } }>({
          op: 'worktree_lease.acquire',
          leaseId: 'wl-remote-2',
          nodeId: 'node-remote-1',
          actorId: 'w-hybrid',
          worktreePath: managedWtDir,
        });
        assert.equal(remoteAfterLocal.ok, true);
        assert.equal(remoteAfterLocal.lease.leaseEpoch, 3);
        await k.client.request({ op: 'worktree_lease.release', leaseId: 'wl-remote-2', leaseEpoch: 3 });

        // 5. Heartbeat lease loss mid-turn aborts externalSignal cleanly
        const abortTurnPromise = host.executeTurn({ actorId: 'w-hybrid', sessionId: 'sess-abort' });
        let abortLease: { leaseId: string; leaseEpoch: number } | undefined;
        for (let i = 0; i < 40; i += 1) {
          const list = await k.client.request<{ leases: Array<{ leaseId: string; leaseEpoch: number }> }>({
            op: 'worktree_lease.list',
            activeOnly: true,
          });
          if (list.leases.length === 1) {
            abortLease = list.leases[0];
            break;
          }
          await new Promise((r) => setTimeout(r, 15));
        }
        assert.ok(abortLease, 'expected local lease to be acquired for sess-abort');
        await k.client.request({ op: 'worktree_lease.release', leaseId: abortLease!.leaseId, leaseEpoch: abortLease!.leaseEpoch });
        const abortRes = await abortTurnPromise;
        assert.equal(abortRes.summary.status, 'completed');
        assert.equal(observedAbortReason, 'worktree_lease_lease_not_active');
      } finally {
        await host.close();
      }
    } finally {
      await k.cleanup();
    }
  });
});

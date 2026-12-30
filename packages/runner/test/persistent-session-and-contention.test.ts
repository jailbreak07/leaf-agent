// Consolidated domain suite: persistent session lifecycle, warm handle eviction,
// cross-process lease contention, dual-channel delivery, and hard-limit/lifecycle races.

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { promisify } from 'node:util';
import {
  adaptExternalOarSession,
  AgyStreamJsonDriver,
  OarClaudeDriver,
  OarCodexDriver,
  createHarnessDriverRegistry,
  createHarnessSession,
  HarnessDriverRegistry,
  type ExternalOarSession,
  type HarnessDriver,
  type HarnessOpenOptions,
  type HarnessSessionSpi,
  type RawRecord,
} from '../../harness/src/index.ts';
import {
  KernelClient,
  KernelServer,
  mintRootToken,
  openKernelDb,
  startKernel,
  verifyRootToken,
} from '../../kernel/src/index.ts';
import { queryIssueDetail, queryOwnerLeftRail } from '../../store/src/index.ts';
import { BoundaryClient, LiveEventPublisher } from '../src/boundary-client.ts';
import {
  ensurePersistentActorHome,
  isAuthorizedForRootToken,
  parseRootTokenExpiresAtMs,
} from '../src/harness-child-env.ts';
import {
  createRunnerHarnessRegistry,
  executeNativeMode,
  resolveHeadlessOpenSecurity,
  runDirectHarnessDelegateAttempt,
} from '../src/harness-turn-executors.ts';
import { createTurnStepCollector } from '../src/harness-turn-helpers.ts';
import { buildToolRuntimeEnv } from '../src/host-turn-env.ts';
import { runFixtureTurn } from './helpers/mock-turn.ts';
import { runTurnLoop } from '../src/runner-loop.ts';
import {
  PersistentWorkerLifecycleManager,
  ReadOnlyLocalStore,
  RuntimeRegistry,
  createActiveToolKeyTracker,
  createStepBoundaryInterruptController,
  runHarnessTurn,
  startRunnerCtxProxy,
  type PersistentCliSessionHandle,
  type TurnWatchdogHandle,
} from '../src/index.ts';
import { clearEmittedCompactHints, resolveCompactThresholds } from '../src/pi-core/compact.ts';
import type { ModelProvider } from '../src/pi-core/provider.ts';
import { readPersistedSessionWatermark } from '../src/session-watermark.ts';
import { waitFor } from './helpers/async.ts';
import {
  createPersistentStubDriver as createPersistentStubDriverBase,
  makeStubDriver,
  createSessionFixture,
} from './helpers/drivers.ts';
import { createTestStore } from './helpers/kernel.ts';
import { makeFakeWatchdog } from './helpers/records.ts';
import { makeTestHarnessEnv, makeTmpDir } from './helpers/tmp.ts';

const execFileAsync = promisify(execFile);
const CTX_CLI_ENTRY = path.resolve(import.meta.dirname, '../../cli/bin/ctx.mjs');

function makeShortTmpDir(prefix: string): string {
  // Keep fixture sockets within sun_path even when the worker TMPDIR is long.
  return fs.mkdtempSync(path.join('/tmp', prefix));
}

function sendNdjsonRpc(sockPath: string, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const client = net.createConnection(sockPath);
    let buf = '';
    client.once('error', reject);
    client.once('connect', () => {
      client.write(`${JSON.stringify(payload)}\n`);
    });
    client.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const idx = buf.indexOf('\n');
      if (idx !== -1) {
        client.destroy();
        resolve(JSON.parse(buf.slice(0, idx)) as Record<string, unknown>);
      }
    });
  });
}

function createPersistentStubDriver(
  opts: Parameters<typeof createPersistentStubDriverBase>[0],
) {
  return createPersistentStubDriverBase({
    ...opts,
    awaitPrompt: true,
    supportsPersistentSession: true,
  });
}

async function runCtxChild(args: string[], env: NodeJS.ProcessEnv, cwd: string) {
  const childEnv: NodeJS.ProcessEnv = {
    ...(process.env.NODE_COMPILE_CACHE ? { NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE } : {}),
    ...(process.env.NODE_DISABLE_COMPILE_CACHE ? { NODE_DISABLE_COMPILE_CACHE: process.env.NODE_DISABLE_COMPILE_CACHE } : {}),
    ...(process.env.LEAF_TEST_FAST_SQLITE ? { LEAF_TEST_FAST_SQLITE: process.env.LEAF_TEST_FAST_SQLITE } : {}),
    ...env,
  };
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CTX_CLI_ENTRY, ...args], { env: childEnv, cwd, timeout: 15_000 });
    return { exitCode: 0, stdout, stderr };
  } catch (err: unknown) {
    const e = err as { code?: number | string; stdout?: string; stderr?: string };
    return { exitCode: typeof e.code === 'number' ? e.code : 1, stdout: e.stdout ?? '', stderr: e.stderr ?? String(err) };
  }
}

function makeWritebackHarnessDriver(opts: {
  id: string;
  continuationKey: string;
  sessionPrefix: string;
  onTurnWriteback: (turnIndex: number, env: Record<string, string>) => Promise<void>;
}) {
  const openCalls: HarnessOpenOptions[] = [];
  let openCount = 0;
  let turnIndex = 0;
  const caps = {
    transport: 'in-process' as const,
    supportsResume: true,
    supportsFork: false,
    supportsSteer: 'none' as const,
    supportsInteractiveApprovals: false,
    supportsUserQuestions: false,
    supportsArtifacts: false,
    supportsNativeSandbox: true,
    supportsPersistentSession: true,
    attribution: 'none' as const,
    queue: { durable: false },
    refusedOptions: {},
  };
  const driver: HarnessDriver = {
    id: opts.id,
    transport: 'in-process',
    continuationKey: opts.continuationKey,
    probe: async () => ({ driverId: opts.id, transport: 'in-process', available: true }),
    capabilities: () => caps,
    open: async (openOpts: HarnessOpenOptions): Promise<HarnessSessionSpi> => {
      openCalls.push({ ...openOpts });
      const extSid = openOpts.sessionId ?? `${opts.sessionPrefix}-${++openCount}`;
      const rootSid = `${opts.id}-root-${openCount}`;
      // Runner has already removed the direct kernel route from this session.
      const sessionEnv = { ...openOpts.env };
      const observers = new Set<(rec: RawRecord) => void>();
      const records: RawRecord[] = [];
      let seq = 0;
      const emit = (rec: RawRecord) => { records.push(rec); for (const fn of observers) fn(rec); };
      return {
        driverId: opts.id,
        rootSessionId: rootSid,
        get externalSessionId() { return extSid; },
        capabilities: caps,
        setInteractionHandler: () => {},
        subscribeRaw: (fn) => { observers.add(fn); return () => observers.delete(fn); },
        records: () => records,
        prompt: async (input) => {
          const idx = ++turnIndex;
          const now = Date.now();
          emit({
            kind: 'frame', sessionId: rootSid, agentPath: [], seq: ++seq, receivedAt: now,
            frameType: `${opts.id}/open`, native: {},
            events: [
              { type: 'session_opened', externalSessionId: extSid, resumed: Boolean(openOpts.sessionId) },
              { type: 'turn_started', inputId: input.inputId },
            ],
          });
          await opts.onTurnWriteback(idx, sessionEnv);
          emit({
            kind: 'frame', sessionId: rootSid, agentPath: [], seq: ++seq, receivedAt: now,
            frameType: `${opts.id}/usage`, native: {},
            events: [{
              type: 'usage_updated', usageKind: 'turn_total', contextTokens: 160,
              usage: { inputTokens: 120, outputTokens: 40, totalTokens: 160, contextTokens: 160, costCents: 1, usageKind: 'turn_total' },
            }],
          });
          emit({
            kind: 'frame', sessionId: rootSid, agentPath: [], seq: ++seq, receivedAt: now,
            frameType: `${opts.id}/done`, native: {},
            events: [{ type: 'turn_ended', outcome: 'completed', finalText: `${opts.id}-turn-${idx}` }],
          });
          return { ok: true, requestId: input.inputId };
        },
        queue: async (input) => ({ ok: false, code: 'unsupported', message: 'unsupported', requestId: input.inputId }),
        abort: async () => ({ ok: true, requestId: 'abort' }),
        dispose: async () => { observers.clear(); },
      };
    },
  };
  return { driver, openCalls, get openCount() { return openCount; } };
}

interface Deferred<T = void> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T | PromiseLike<T>) => void;
}

function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function makeFakeSessionHandle(opts?: {
  driverId?: string;
  externalSessionId?: string | null;
  pid?: number | null;
  onAbort?: () => Promise<void> | void;
  onClose?: () => Promise<void> | void;
}): PersistentCliSessionHandle & { markExited(): void } {
  let exited = false;
  return {
    driverId: opts?.driverId ?? 'agy-stream-json',
    continuationKey: 'agy',
    runtimeId: 'slot-1',
    worktreeRoot: '/tmp/wt-i3801',
    externalSessionId: opts?.externalSessionId ?? 'sid-i3801',
    pid: opts?.pid ?? 4242,
    isExited: () => exited,
    markExited: () => {
      exited = true;
    },
    async abortTurn() {
      await opts?.onAbort?.();
    },
    async closeProcess() {
      await opts?.onClose?.();
      exited = true;
    },
  };
}


describe('Persistent agy session lifecycle (root token refresh, compact eviction, back-to-back race)', () => {
  it('RunnerCtxProxy refreshes expired LEAF_ROOT_TOKEN on policy.set for authorized platform actors and stays 100% fail-closed for workers', async () => {
    const tmp = makeShortTmpDir('i3571-ctx-proxy-root-');
    const upstreamSock = path.join(tmp, 'mock-kernel.sock');
    const proxyDir = path.join(tmp, 'proxies');
    fs.mkdirSync(proxyDir, { recursive: true });
    const secret = 'i3571-root-hmac-secret-01';
    const observedUpstream: Array<Record<string, unknown>> = [];

    const mockUpstream = net.createServer((sock) => {
      sock.setEncoding('utf8');
      let buf = '';
      sock.on('data', (chunk: string) => {
        buf += chunk;
        let idx = buf.indexOf('\n');
        while (idx !== -1) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (line) {
            const req = JSON.parse(line) as Record<string, unknown>;
            observedUpstream.push(req);
            const op = String(req.op ?? '');
            if (op.startsWith('policy.')) {
              const verified = verifyRootToken(
                typeof req.rootToken === 'string' ? req.rootToken : null,
                secret,
              );
              if (!verified.ok) {
                sock.write(`${JSON.stringify({ id: req.id, ok: false, error: { code: 'UNAUTHORIZED', message: verified.reason } })}\n`);
              } else {
                sock.write(`${JSON.stringify({ id: req.id, ok: true, data: { verifiedActorId: verified.actorId, expiresAtMs: verified.expiresAtMs } })}\n`);
              }
            } else {
              sock.write(`${JSON.stringify({ id: req.id, ok: true, data: { op } })}\n`);
            }
          }
          idx = buf.indexOf('\n');
        }
      });
    });
    await new Promise<void>((resolve) => mockUpstream.listen(upstreamSock, resolve));

    const hostEnv: NodeJS.ProcessEnv = {
      LEAF_ROOT_TOKEN_SECRET: secret,
      LEAF_ROOT_ALLOWED_ACTORS: 'agent1,proj-allowed,worker-even-if-listed',
      LEAF_CTX_PROXY_DIR: proxyDir,
    };

    const expiredToken = mintRootToken('agent1', secret, {
      nowMs: Date.now() - 20 * 60_000,
      ttlMs: 15 * 60_000,
    });
    assert.equal(verifyRootToken(expiredToken, secret).ok, false, 'fixture token must be expired');

    const rootProxy = await startRunnerCtxProxy({
      kernelSockPath: upstreamSock,
      actorId: 'agent1',
      actorKind: 'root',
      env: hostEnv,
    });
    const workerProxy = await startRunnerCtxProxy({
      kernelSockPath: upstreamSock,
      actorId: 'worker-even-if-listed',
      actorKind: 'worker',
      parentId: 'agent1',
      env: hostEnv,
    });
    const unlistedProjectProxy = await startRunnerCtxProxy({
      kernelSockPath: upstreamSock,
      actorId: 'proj-denied',
      actorKind: 'project',
      parentId: 'agent1',
      env: hostEnv,
    });
    const allowlistedProjectProxy = await startRunnerCtxProxy({
      kernelSockPath: upstreamSock,
      actorId: 'proj-allowed',
      actorKind: 'project',
      parentId: 'agent1',
      env: hostEnv,
    });

    try {
      // Host secret must NEVER leak into runtimeEnv
      assert.equal(rootProxy.runtimeEnv.LEAF_ROOT_TOKEN_SECRET, undefined);
      assert.equal(workerProxy.runtimeEnv.LEAF_ROOT_TOKEN_SECRET, undefined);
      assert.equal(rootProxy.runtimeEnv.LEAF_KERNEL_SOCK, undefined);

      // Root actor sending an EXPIRED token (simulating >15m persistent process) succeeds with freshly refreshed token
      const policyRes = await sendNdjsonRpc(rootProxy.proxySocketPath!, {
        id: 'r2',
        op: 'policy.set',
        actorId: 'spoofed-actor',
        patch: {},
        rootToken: expiredToken,
      });
      assert.equal(policyRes.ok, true, `expected policy.set refresh to succeed: ${JSON.stringify(policyRes)}`);
      assert.equal((policyRes.data as { verifiedActorId: string }).verifiedActorId, 'agent1');

      // Allowlisted project actor is STILL denied root-only policy.set before reaching upstream
      const upstreamCountBeforeDenied = observedUpstream.length;
      const projAllowedRes = await sendNdjsonRpc(allowlistedProjectProxy.proxySocketPath!, {
        id: 'p1',
        op: 'policy.set',
        actorId: 'proj-allowed',
        patch: {},
        rootToken: expiredToken,
      });
      assert.equal(projAllowedRes.ok, false, JSON.stringify(projAllowedRes));
      assert.equal((projAllowedRes.error as { code: string }).code, 'PERMISSION_DENIED');

      // Worker actor (even when mistakenly listed in LEAF_ROOT_ALLOWED_ACTORS) is strictly DENIED
      const workerPolicyRes = await sendNdjsonRpc(workerProxy.proxySocketPath!, {
        id: 'w2',
        op: 'policy.set',
        actorId: 'agent1',
        patch: {},
      });
      assert.equal(workerPolicyRes.ok, false);
      assert.equal((workerPolicyRes.error as { code: string }).code, 'PERMISSION_DENIED');

      // Unlisted project actor is also strictly DENIED policy.set
      const projDeniedRes = await sendNdjsonRpc(unlistedProjectProxy.proxySocketPath!, {
        id: 'p2',
        op: 'policy.set',
        actorId: 'proj-denied',
        patch: {},
      });
      assert.equal(projDeniedRes.ok, false);
      assert.equal((projDeniedRes.error as { code: string }).code, 'PERMISSION_DENIED');

      assert.equal(
        observedUpstream.length,
        upstreamCountBeforeDenied,
        'denied worker/project RPCs must never reach upstream kernel',
      );
    } finally {
      await rootProxy.close();
      await workerProxy.close();
      await unlistedProjectProxy.close();
      await allowlistedProjectProxy.close();
      await new Promise<void>((resolve) => mockUpstream.close(() => resolve()));
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('PersistentWorkerLifecycleManager recycles long-lived persistent OS process before LEAF_ROOT_TOKEN TTL expires while preserving resumeSessionId', async () => {
    const tmp = makeShortTmpDir('i3571-token-recycle-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sockPath = path.join(tmp, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });
    const secret = 'i3571-recycle-secret-02';

    const kernel = await startKernel({
      stateDbPath: dbPath,
      tracesDir,
      socketPath: sockPath,
      idleSweepIntervalMs: 0,
    });
    const client = new KernelClient(sockPath);

    let fakeNow = Date.now();
    const workerLifecycle = new PersistentWorkerLifecycleManager({
      now: () => fakeNow,
      idleHibernationMs: 60 * 60_000,
    });

    const stub = createPersistentStubDriver({
      id: 'agy-stream-json',
      continuationKey: 'agy',
      onPrompt: ({ openIndex, turnIndex, emit }) => {
        emit({
          kind: 'frame',
          sessionId: 'conv-persist-1',
          agentPath: [],
          seq: 1,
          receivedAt: fakeNow,
          frameType: 'agy/init',
          native: {},
          events: [{ type: 'session_opened', externalSessionId: 'conv-persist-1', resumed: openIndex > 1 }],
        });
        emit({
          kind: 'frame',
          sessionId: 'conv-persist-1',
          agentPath: [],
          seq: 2,
          receivedAt: fakeNow,
          frameType: 'agy/result',
          native: {},
          events: [{ type: 'turn_ended', outcome: 'completed', finalText: `ok-turn-${turnIndex}-open-${openIndex}` }],
        });
      },
    });
    const harnessRegistry = createHarnessDriverRegistry({ includeBuiltins: false, drivers: [{ driver: stub.driver, aliases: ['agy', 'agy-cli'] }] });

    try {
      await client.connect();
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Root', status: 'idle', model: 'agy-cli/gemini-4-neon', workDir: tmp },
      });

      const runOneTurn = async (text: string, sessTag: string) => {
        await client.request({
          op: 'inbox.post',
          message: { targetActorId: 'agent1', senderId: 'user', kind: 'user', payload: { text } },
        });
        return await runTurnLoop({
          dbPath,
          tracesDir,
          socketPath: sockPath,
          actorId: 'agent1',
          sessionId: sessTag,
          harnessRegistry,
          workerLifecycle,
          env: { LEAF_ROOT_TOKEN_SECRET: secret, LEAF_ROOT_ALLOWED_ACTORS: 'agent1' },
        });
      };

      // Turn 1 at T0: spawns process #1 with fresh LEAF_ROOT_TOKEN
      const t1 = await runOneTurn('turn 1', 's1');
      assert.equal(t1.status, 'completed');
      assert.equal(stub.openCount, 1);
      assert.equal(stub.disposeCount, 0);
      const tok1 = stub.openCalls[0]?.env?.LEAF_ROOT_TOKEN;
      assert.ok(tok1, 'Turn 1 must receive minted LEAF_ROOT_TOKEN');
      const exp1 = parseRootTokenExpiresAtMs(tok1);
      assert.ok(exp1 && exp1 > fakeNow);

      // Turn 2 at T0 + 5m: reuses warm process #1 (within TTL)
      fakeNow = exp1 - 10 * 60_000;
      const t2 = await runOneTurn('turn 2', 's2');
      assert.equal(t2.status, 'completed');
      assert.equal(stub.openCount, 1, 'must reuse warm persistent process while root token is still fresh');
      assert.equal(stub.disposeCount, 0);

      // Turn 3 at T0 + 13m30s (within 2m refresh margin of 15m TTL): recycles process #1 and spawns #2 with fresh token & same sessionId
      fakeNow = exp1 - 90_000;
      const t3 = await runOneTurn('turn 3', 's3');
      assert.equal(t3.status, 'completed');
      assert.equal(stub.disposeCount, 1, 'must dispose expiring persistent OS process');
      assert.equal(stub.openCount, 2, 'must spawn fresh persistent OS process with refreshed token');
      assert.equal(stub.openCalls[1]?.sessionId, 'conv-persist-1', 'must preserve resumeSessionId across root-token recycle');
      const tok2 = stub.openCalls[1]?.env?.LEAF_ROOT_TOKEN;
      assert.ok(tok2 && tok2 !== tok1, 'Turn 3 must receive newly minted LEAF_ROOT_TOKEN');
      assert.equal(stub.openCalls[1]?.env?.LEAF_ROOT_TOKEN_SECRET, undefined);
    } finally {
      await workerLifecycle.shutdown();
      await client.close();
      await kernel.stop();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('2: Stale persistent process is evicted on mid-turn ctx compact, forceFreshSession, and cross-runner session switch before opening new session', async () => {
    const tmp = makeShortTmpDir('i3571-compact-evict-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sockPath = path.join(tmp, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const kernel = await startKernel({
      stateDbPath: dbPath,
      tracesDir,
      socketPath: sockPath,
      idleSweepIntervalMs: 0,
    });
    const client = new KernelClient(sockPath);
    const workerLifecycle = new PersistentWorkerLifecycleManager();
    const eventsLog: string[] = [];

    const stub = createPersistentStubDriver({
      id: 'agy-stream-json',
      continuationKey: 'agy',
      eventsLog,
      onDispose: async () => {
        await new Promise((r) => setTimeout(r, 25));
      },
      onPrompt: async ({ openIndex, turnIndex, emit }) => {
        const sid = openIndex === 1 ? 'conv-old' : openIndex === 2 ? 'conv-post-compact' : 'conv-other-runner';
        if (turnIndex === 1) {
          // Simulate mid-turn `ctx compact` committing a compact boundary in kernel DB!
          const active = kernel.server.scheduler.getActiveTurn('agent1');
          await client.request({
            op: 'compact.commit',
            compact: {
              actorId: 'agent1',
              ...(active ? { turnId: active.turnId, leaseEpoch: active.leaseEpoch } : {}),
              notes: [{ content: 'Fresh post-compact handoff' }],
              idempotencyKey: 'cmp-mid-turn-1',
            },
          });
        }
        emit({
          kind: 'frame',
          sessionId: sid,
          agentPath: [],
          seq: 1,
          receivedAt: Date.now(),
          frameType: 'agy/init',
          native: {},
          events: [{ type: 'session_opened', externalSessionId: sid, resumed: false }],
        });
        emit({
          kind: 'frame',
          sessionId: sid,
          agentPath: [],
          seq: 2,
          receivedAt: Date.now(),
          frameType: 'agy/result',
          native: {},
          events: [{ type: 'turn_ended', outcome: 'completed', finalText: `done-${turnIndex}` }],
        });
      },
    });
    const harnessRegistry = createHarnessDriverRegistry({ includeBuiltins: false, drivers: [{ driver: stub.driver, aliases: ['agy', 'agy-cli'] }] });

    try {
      await client.connect();
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Root', status: 'idle', model: 'agy-cli/gemini-4-neon', workDir: tmp },
      });

      // Turn 1 triggers mid-turn compact -> runner must immediately evict pre-compact process!
      await client.request({
        op: 'inbox.post',
        message: { targetActorId: 'agent1', senderId: 'user', kind: 'user', payload: { text: 'turn 1 with compact' } },
      });
      const r1 = await runTurnLoop({
        dbPath, tracesDir, socketPath: sockPath, actorId: 'agent1', sessionId: 's1', harnessRegistry, workerLifecycle,
      });
      assert.equal(r1.status, 'completed');
      assert.equal(stub.disposeCount, 1, 'pre-compact persistent process must be disposed immediately on mid-turn compact');
      assert.equal(workerLifecycle.get('agent1')?.hasLiveProcess, false);
      assert.equal(workerLifecycle.get('agent1')?.sessionId, null);

      // Turn 2 after compact must open fresh session (NO --resume conv-old!)
      await client.request({
        op: 'inbox.post',
        message: { targetActorId: 'agent1', senderId: 'user', kind: 'user', payload: { text: 'turn 2 post-compact' } },
      });
      const r2 = await runTurnLoop({
        dbPath, tracesDir, socketPath: sockPath, actorId: 'agent1', sessionId: 's2', harnessRegistry, workerLifecycle,
      });
      assert.equal(r2.status, 'completed');
      assert.equal(stub.openCount, 2);
      assert.equal(stub.openCalls[1]?.sessionId, undefined, 'post-compact turn must NOT pass pre-compact sessionId');
      assert.equal(workerLifecycle.get('agent1')?.hasLiveProcess, true);
      assert.equal(workerLifecycle.get('agent1')?.sessionId, 'conv-post-compact');

      // Simulate ANOTHER runner compacting + completing a turn that persists `conv-other-runner` in DB,
      // while Runner A's workerLifecycle still caches `conv-post-compact` in memory!
      const now = Date.now();
      kernel.db.raw
        .prepare(
          `INSERT INTO messages_meta (id, actor_id, role, kind, summary, trace_id, token_count, cost_cents, meta, created_at)
           VALUES (?, ?, 'assistant', 'assistant', 'other runner turn', NULL, 10, 0, ?, ?)`,
        )
        .run(
          'msg:other-runner:a1',
          'agent1',
          JSON.stringify({
            runtimeMode: 'agy-cli',
            engine: 'pool:agy',
            continuationKey: 'agy',
            agySessionId: 'conv-other-runner',
            externalSessionId: 'conv-other-runner',
            conversationId: 'conv-other-runner',
          }),
          now + 1000,
        );

      await client.request({
        op: 'inbox.post',
        message: { targetActorId: 'agent1', senderId: 'user', kind: 'user', payload: { text: 'turn 3 back on runner A' } },
      });
      const r3 = await runTurnLoop({
        dbPath, tracesDir, socketPath: sockPath, actorId: 'agent1', sessionId: 's3', harnessRegistry, workerLifecycle,
      });
      assert.equal(r3.status, 'completed');
      assert.equal(stub.disposeCount, 2, 'must evict stale process when DB session switched on another runner');
      assert.equal(stub.openCount, 3);
      assert.equal(stub.openCalls[2]?.sessionId, 'conv-other-runner', 'must open new process bound to conv-other-runner');

      // Verify async dispose completed STRICTLY BEFORE open:3 began!
      const dispose2EndIdx = eventsLog.indexOf('dispose-end:2');
      const open3Idx = eventsLog.indexOf('open:3:conv-other-runner');
      assert.ok(dispose2EndIdx !== -1 && open3Idx !== -1 && dispose2EndIdx < open3Idx, `expected dispose-end:2 before open:3, got ${JSON.stringify(eventsLog)}`);
    } finally {
      await workerLifecycle.shutdown();
      await client.close();
      await kernel.stop();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('Back-to-back (<10ms) turns on AgyStreamJsonDriver with 80ms child teardown serialize cleanly, refresh LEAF_ROOT_TOKEN per turn, and record 0 local_fault', async () => {
    const tmp = makeShortTmpDir('i3571-stream-json-serial-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sockPath = path.join(tmp, 'kernel.sock');
    const capturePath = path.join(tmp, 'invocations.jsonl');
    const fakeAgyScript = path.join(tmp, 'fake-agy.mjs');
    fs.mkdirSync(tracesDir, { recursive: true });
    const secret = 'i3571-stream-secret-03';
    const sha = 'sha-i3571-serial';

    // Fake agy CLI: emits init + result immediately on first stdin line, then deliberately delays exit by 80ms
    // after stdin EOF (reproducing live production ~70-90ms agy teardown race).
    fs.writeFileSync(
      fakeAgyScript,
      `#!/usr/bin/env node
import fs from 'node:fs';
const capturePath = ${JSON.stringify(capturePath)};
const record = {
  args: process.argv.slice(2),
  turnId: process.env.LEAF_TURN_ID || null,
  rootToken: process.env.LEAF_ROOT_TOKEN || null,
  rootSecret: process.env.LEAF_ROOT_TOKEN_SECRET || null,
};
fs.appendFileSync(capturePath, JSON.stringify(record) + '\\n');
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  if (buf.includes('\\n')) {
    process.stdout.write(JSON.stringify({ event: 'init', conversation_id: 'conv-agy-real-1', init: { model: 'gemini-4-neon' } }) + '\\n');
    process.stdout.write(JSON.stringify({ event: 'result', result: { conversation_id: 'conv-agy-real-1', response: 'ok:' + record.turnId } }) + '\\n');
  }
});
process.stdin.on('end', () => {
  setTimeout(() => process.exit(0), 80);
});
`,
      { mode: 0o755 },
    );

    const kernel = await startKernel(
      { stateDbPath: dbPath, tracesDir, socketPath: sockPath, idleSweepIntervalMs: 0 },
      { LEAF_RELEASE_SHA: sha },
    );
    const client = new KernelClient(sockPath);
    const workerLifecycle = new PersistentWorkerLifecycleManager();
    const agyDriver = new AgyStreamJsonDriver({ bin: process.execPath, baseArgs: [fakeAgyScript], persistentStdin: false });
    const harnessRegistry = createHarnessDriverRegistry({
      includeBuiltins: false,
      drivers: [{ driver: agyDriver, aliases: ['agy', 'agy-cli', 'agy-stream-json'] }],
    });

    try {
      await client.connect();
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Root', status: 'idle', model: 'agy-cli/gemini-4-neon', workDir: tmp },
      });

      const runTurn = async (text: string, sid: string) => {
        await client.request({
          op: 'inbox.post',
          message: { targetActorId: 'agent1', senderId: 'user', kind: 'user', payload: { text } },
        });
        return await runTurnLoop({
          dbPath,
          tracesDir,
          socketPath: sockPath,
          actorId: 'agent1',
          sessionId: sid,
          harnessRegistry,
          workerLifecycle,
          env: {
            LEAF_RELEASE_SHA: sha,
            LEAF_ROOT_TOKEN_SECRET: secret,
            LEAF_ROOT_ALLOWED_ACTORS: 'agent1',
          },
        });
      };

      // Fire Turn 1 and IMMEDIATELY fire Turn 2 (<5ms later, well inside the 80ms child exit window!)
      const r1 = await runTurn('first message', 's-back2back-1');
      const r2 = await runTurn('second message immediately', 's-back2back-2');

      assert.equal(r1.status, 'completed', `Turn 1 failed: ${JSON.stringify(r1)}`);
      assert.equal(r2.status, 'completed', `Turn 2 failed: ${JSON.stringify(r2)}`);

      const invocations = fs
        .readFileSync(capturePath, 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as { args: string[]; turnId: string | null; rootToken: string | null; rootSecret: string | null });
      assert.equal(invocations.length, 2, 'exactly 2 agy invocations (zero retries)');
      assert.equal(invocations[0]!.rootSecret, null);
      assert.equal(invocations[1]!.rootSecret, null);
      assert.ok(invocations[0]!.rootToken && invocations[1]!.rootToken);
      assert.notEqual(
        invocations[0]!.rootToken,
        invocations[1]!.rootToken,
        'Turn 2 on reused StreamJsonSessionSpi MUST receive a freshly minted LEAF_ROOT_TOKEN',
      );
      assert.notEqual(
        invocations[0]!.turnId,
        invocations[1]!.turnId,
        'Turn 2 on reused StreamJsonSessionSpi MUST receive fresh LEAF_TURN_ID',
      );
      assert.ok(invocations[1]!.args.includes('--resume') && invocations[1]!.args.includes('conv-agy-real-1'));

      // Verify release_turn_outcomes has 2 clean 'ok' rows and ZERO 'local_fault' rows
      const outcomes = (await client.request({
        op: 'release.query_turn_outcomes',
        query: { releaseSha: sha, actorId: 'agent1' },
      })) as { rows: Array<{ outcomeClass: string; failureKind: string | null }> };
      assert.equal(outcomes.rows.length, 2);
      assert.ok(outcomes.rows.every((row) => row.outcomeClass === 'ok' && row.failureKind === null), JSON.stringify(outcomes.rows));
    } finally {
      await workerLifecycle.shutdown();
      await client.close();
      await kernel.stop();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('Persistent driver returning "A turn is already active" (0 tools) recovers transparently on attempt 1 without poisoning release_turn_outcomes', async () => {
    const tmp = makeShortTmpDir('i3571-busy-recover-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sockPath = path.join(tmp, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });
    const sha = 'sha-i3571-busy-recover';

    const kernel = await startKernel(
      { stateDbPath: dbPath, tracesDir, socketPath: sockPath, idleSweepIntervalMs: 0 },
      { LEAF_RELEASE_SHA: sha },
    );
    const client = new KernelClient(sockPath);
    const workerLifecycle = new PersistentWorkerLifecycleManager();

    // Stub behavior:
    // - Turn 1 (open 1, prompt 1): completes cleanly with conv-busy-1
    // - Turn 2 (open 1, prompt 2): first prompt rejects with "A turn is already active", second prompt (after brief settle) succeeds!
    // - Turn 3 (open 1, prompt 4 & 5): warm handle stays stuck returning "A turn is already active" -> runner evicts & respawns open 2 with --resume conv-busy-1 -> succeeds on attempt 1!
    let open1BusyCount = 0;
    const stub = createPersistentStubDriver({
      id: 'agy-stream-json',
      continuationKey: 'agy',
      onPrompt: ({ openIndex, turnIndex, emit }) => {
        if (openIndex === 1 && turnIndex === 2) {
          open1BusyCount += 1;
          return { ok: false, code: 'busy', message: 'A turn is already active' };
        }
        if (openIndex === 1 && turnIndex >= 4) {
          open1BusyCount += 1;
          return { ok: false, code: 'busy', message: 'A turn is already active' };
        }
        emit({
          kind: 'frame',
          sessionId: 'conv-busy-1',
          agentPath: [],
          seq: 1,
          receivedAt: Date.now(),
          frameType: 'agy/init',
          native: {},
          events: [{ type: 'session_opened', externalSessionId: 'conv-busy-1', resumed: openIndex > 1 }],
        });
        emit({
          kind: 'frame',
          sessionId: 'conv-busy-1',
          agentPath: [],
          seq: 2,
          receivedAt: Date.now(),
          frameType: 'agy/result',
          native: {},
          events: [{ type: 'turn_ended', outcome: 'completed', finalText: `recovered-open-${openIndex}-turn-${turnIndex}` }],
        });
      },
    });
    const harnessRegistry = createHarnessDriverRegistry({ includeBuiltins: false, drivers: [{ driver: stub.driver, aliases: ['agy', 'agy-cli'] }] });

    try {
      await client.connect();
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Root', status: 'idle', model: 'agy-cli/gemini-4-neon', workDir: tmp },
      });

      const runTurn = async (text: string, sid: string) => {
        await client.request({
          op: 'inbox.post',
          message: { targetActorId: 'agent1', senderId: 'user', kind: 'user', payload: { text } },
        });
        return await runTurnLoop({
          dbPath,
          tracesDir,
          socketPath: sockPath,
          actorId: 'agent1',
          sessionId: sid,
          harnessRegistry,
          workerLifecycle,
          env: { LEAF_RELEASE_SHA: sha },
        });
      };

      const r1 = await runTurn('turn 1', 's1');
      assert.equal(r1.status, 'completed');
      assert.equal(stub.openCount, 1);

      // Turn 2: brief settle retry succeeds on warm handle #1 without respawn!
      const r2 = await runTurn('turn 2 brief busy', 's2');
      assert.equal(r2.status, 'completed', `Turn 2 failed: ${JSON.stringify(r2)}`);
      assert.equal(stub.openCount, 1, 'brief busy settle should preserve warm handle without respawn');

      // Turn 3: persistent busy on warm handle #1 triggers transparent evict + fresh respawn with --resume conv-busy-1
      const r3 = await runTurn('turn 3 stuck busy', 's3');
      assert.equal(r3.status, 'completed', `Turn 3 failed: ${JSON.stringify(r3)}`);
      assert.equal(stub.openCount, 2, 'stuck busy warm handle should trigger fresh respawn');
      assert.equal(stub.disposeCount, 1);
      assert.equal(stub.openCalls[1]?.sessionId, 'conv-busy-1');
      assert.ok(open1BusyCount >= 3);

      // All 3 turns must be recorded as 'ok' in release_turn_outcomes (ZERO local_fault!)
      const outcomes = (await client.request({
        op: 'release.query_turn_outcomes',
        query: { releaseSha: sha, actorId: 'agent1' },
      })) as { rows: Array<{ outcomeClass: string; failureKind: string | null }> };
      assert.equal(outcomes.rows.length, 3);
      assert.ok(outcomes.rows.every((row) => row.outcomeClass === 'ok' && row.failureKind === null), JSON.stringify(outcomes.rows));
    } finally {
      await workerLifecycle.shutdown();
      await client.close();
      await kernel.stop();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('4A: [B1/B2] In-process WorkerCapabilityProxy mintRootToken uses 0 lrr-*.sock relays, strips secrets, and strictly denies omitted/unknown/non-platform actorKind & dotted actorId', async () => {
    const tmp = makeShortTmpDir('i3571-b1-b2-inproc-');
    const upstreamSock = path.join(tmp, 'mock-kernel.sock');
    const proxyDir = path.join(tmp, 'proxies');
    fs.mkdirSync(proxyDir, { recursive: true });
    const secret = 'i3571-b1-b2-secret';
    let upstreamHits = 0;

    const mockUpstream = net.createServer((sock) => {
      sock.setEncoding('utf8');
      let buf = '';
      sock.on('data', (chunk: string) => {
        buf += chunk;
        let idx = buf.indexOf('\n');
        while (idx !== -1) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (line) {
            upstreamHits += 1;
            const req = JSON.parse(line) as Record<string, unknown>;
            const verified = verifyRootToken(typeof req.rootToken === 'string' ? req.rootToken : null, secret);
            sock.write(`${JSON.stringify({ id: req.id, ok: verified.ok, ...(verified.ok ? { data: { actorId: verified.actorId } } : { error: { code: 'UNAUTHORIZED', message: verified.reason } }) })}\n`);
          }
          idx = buf.indexOf('\n');
        }
      });
    });
    await new Promise<void>((resolve) => mockUpstream.listen(upstreamSock, resolve));

    const hostEnv: NodeJS.ProcessEnv = {
      LEAF_ROOT_TOKEN_SECRET: secret,
      LEAF_ROOT_ALLOWED_ACTORS: 'agent1,proj-ok,omitted-kind,unknown-kind,other-1,cmd-1,bad.actor',
      LEAF_CTX_PROXY_DIR: proxyDir,
    };

    // Fail-closed unit assertions on isAuthorizedForRootToken
    assert.equal(isAuthorizedForRootToken('agent1', 'root', hostEnv), true);
    assert.equal(isAuthorizedForRootToken('proj-ok', 'project', hostEnv), false);
    assert.equal(isAuthorizedForRootToken('omitted-kind', undefined, hostEnv), false);
    assert.equal(isAuthorizedForRootToken('omitted-kind', null, hostEnv), false);
    assert.equal(isAuthorizedForRootToken('omitted-kind', '', hostEnv), false);
    assert.equal(isAuthorizedForRootToken('unknown-kind', 'unknown', hostEnv), false);
    assert.equal(isAuthorizedForRootToken('other-1', 'other', hostEnv), false);
    assert.equal(isAuthorizedForRootToken('cmd-1', 'command', hostEnv), false);
    assert.equal(isAuthorizedForRootToken('worker-1', 'worker', hostEnv), false);
    assert.equal(isAuthorizedForRootToken('bad.actor', 'root', hostEnv), false);
    assert.equal(isAuthorizedForRootToken('   ', 'root', hostEnv), false);

    const rootProxy = await startRunnerCtxProxy({
      kernelSockPath: upstreamSock,
      actorId: 'agent1',
      actorKind: 'root',
      baseRuntimeEnv: { LEAF_ROOT_TOKEN_SECRET: secret, LEAF_KERNEL_SOCK: upstreamSock },
      env: hostEnv,
    });
    const omittedKindProxy = await startRunnerCtxProxy({
      kernelSockPath: upstreamSock,
      actorId: 'omitted-kind',
      env: hostEnv,
    });
    const unknownKindProxy = await startRunnerCtxProxy({
      kernelSockPath: upstreamSock,
      actorId: 'unknown-kind',
      actorKind: 'other',
      env: hostEnv,
    });

    try {
      // Zero extra lrr-*.sock relay sockets created anywhere in proxyDir!
      const sockFiles = fs.readdirSync(proxyDir);
      assert.equal(sockFiles.filter((f) => f.startsWith('lrr-')).length, 0, `expected 0 lrr-*.sock relays, found: ${JSON.stringify(sockFiles)}`);
      assert.equal(sockFiles.length, 3, 'expected exactly 1 proxy socket per started proxy');

      // Defensive secret + kernel sock stripping in runtimeEnv
      assert.equal(rootProxy.runtimeEnv.LEAF_ROOT_TOKEN_SECRET, undefined);
      assert.equal(rootProxy.runtimeEnv.LEAF_KERNEL_SOCK, undefined);

      // Root succeeds in-process with freshly minted token
      const okRes = await sendNdjsonRpc(rootProxy.proxySocketPath!, {
        id: 'ok1',
        op: 'policy.set',
        actorId: 'spoofed',
        patch: {},
      });
      assert.equal(okRes.ok, true, JSON.stringify(okRes));
      assert.equal((okRes.data as { actorId: string }).actorId, 'agent1');
      const hitsBeforeDenied = upstreamHits;

      // Omitted & unknown actorKind are strictly denied before upstream
      const deniedOmitted = await sendNdjsonRpc(omittedKindProxy.proxySocketPath!, {
        id: 'd1',
        op: 'policy.set',
        patch: {},
      });
      assert.equal(deniedOmitted.ok, false);
      assert.equal((deniedOmitted.error as { code: string }).code, 'PERMISSION_DENIED');

      const deniedOther = await sendNdjsonRpc(unknownKindProxy.proxySocketPath!, {
        id: 'd2',
        op: 'policy.set',
        patch: {},
      });
      assert.equal(deniedOther.ok, false);
      assert.equal((deniedOther.error as { code: string }).code, 'PERMISSION_DENIED');
      assert.equal(upstreamHits, hitsBeforeDenied, 'denied omitted/unknown actorKind must never reach upstream');
    } finally {
      await rootProxy.close();
      await omittedKindProxy.close();
      await unknownKindProxy.close();
      await new Promise<void>((resolve) => mockUpstream.close(() => resolve()));
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('4B: [B3] OAR persistent sessions keep launch env fixed across turns and strip ambient host secrets', async () => {
    const tmp = makeShortTmpDir('i3571-b3-oar-env-');
    const claudeCapture = path.join(tmp, 'claude.jsonl');
    const codexCapture = path.join(tmp, 'codex.jsonl');
    const fakeClaude = path.join(tmp, 'fake-claude.mjs');
    const fakeCodex = path.join(tmp, 'fake-codex.mjs');

    // OAR Claude uses a persistent stream-json control/user protocol. The child
    // records its launch environment on every user turn so this test can verify
    // that OAR keeps the open-time environment stable instead of exposing
    // StreamJsonSessionSpi.setTurnEnv().
    fs.writeFileSync(
      fakeClaude,
      `#!/usr/bin/env node
import fs from 'node:fs';
import readline from 'node:readline';

const capturePath = ${JSON.stringify(claudeCapture)};
const sessionId = 'claude-oar-env-1';
let turn = 0;
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
const textOf = (msg) => {
  const content = msg.message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.filter((part) => part?.type === 'text').map((part) => part.text || '').join('');
  return '';
};
const capture = (text) => fs.appendFileSync(capturePath, JSON.stringify({
  text,
  pid: process.pid,
  turnId: process.env.LEAF_TURN_ID || null,
  rootToken: process.env.LEAF_ROOT_TOKEN || null,
  rootSecret: process.env.LEAF_ROOT_TOKEN_SECRET || null,
  kernelSock: process.env.LEAF_KERNEL_SOCK || null,
  home: process.env.HOME || null,
  claudeConfigDir: process.env.CLAUDE_CONFIG_DIR || null,
}) + '\\n');

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === 'control_request') {
    const req = msg.request || {};
    const id = msg.request_id;
    if (req.subtype === 'initialize') {
      send({ type: 'control_response', response: { subtype: 'success', request_id: id, response: {
        session_id: sessionId,
        model: 'claude-sonnet-4-6',
        account: { email: 'test@example.invalid' },
      } } });
      return;
    }
    if (req.subtype === 'get_settings') {
      send({ type: 'control_response', response: { subtype: 'success', request_id: id, response: { applied: { effort: null } } } });
      return;
    }
    if (req.subtype === 'get_status') {
      send({ type: 'control_response', response: { subtype: 'success', request_id: id, response: {
        session_id: sessionId,
        model: 'claude-sonnet-4-6',
        sections: [],
      } } });
      return;
    }
    if (req.subtype === 'get_usage') {
      send({ type: 'control_response', response: { subtype: 'success', request_id: id, response: { session: { model_usage: {} } } } });
      return;
    }
    send({ type: 'control_response', response: { subtype: 'success', request_id: id, response: {} } });
    return;
  }
  if (msg.type !== 'user') return;
  turn += 1;
  const text = textOf(msg);
  capture(text);
  const result = 'PID=' + process.pid + ' TURN=' + turn + ' PROMPT=' + text;
  send({ type: 'assistant', session_id: sessionId, message: { id: 'm-' + turn, content: [{ type: 'text', text: result }] } });
  send({ type: 'result', session_id: sessionId, subtype: 'success', result, is_error: false });
});
`,
      { mode: 0o755 },
    );

    // OAR Codex uses app-server JSON-RPC initialize/thread.start/turn.start.
    fs.writeFileSync(
      fakeCodex,
      `#!/usr/bin/env node
import fs from 'node:fs';
import readline from 'node:readline';

const capturePath = ${JSON.stringify(codexCapture)};
const threadId = 'codex-oar-env-1';
let turn = 0;
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
const capture = (text) => fs.appendFileSync(capturePath, JSON.stringify({
  text,
  pid: process.pid,
  turnId: process.env.LEAF_TURN_ID || null,
  rootToken: process.env.LEAF_ROOT_TOKEN || null,
  rootSecret: process.env.LEAF_ROOT_TOKEN_SECRET || null,
  kernelSock: process.env.LEAF_KERNEL_SOCK || null,
  home: process.env.HOME || null,
  codexHome: process.env.CODEX_HOME || null,
}) + '\\n');

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  const { id, method, params = {} } = msg;
  if (method === 'initialize') {
    send({ id, result: { userAgent: 'codex/0.179.0' } });
    return;
  }
  if (method === 'initialized') return;
  if (method === 'thread/start') {
    send({ id, result: { thread: { id: threadId }, model: params.model || 'gpt-6.3-astra' } });
    return;
  }
  if (method === 'turn/start') {
    turn += 1;
    const text = params.input?.[0]?.text || '';
    capture(text);
    const turnId = 'turn-' + turn;
    send({ id, result: { turn: { id: turnId } } });
    send({ method: 'turn/started', params: { threadId, turn: { id: turnId } } });
    send({ method: 'item/agentMessage/delta', params: { threadId, turnId, itemId: 'm-' + turn, delta: 'PID=' + process.pid + ' TURN=' + turn + ' PROMPT=' + text } });
    send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } });
    return;
  }
  if (method === 'turn/interrupt') {
    send({ id, result: { interrupted: true } });
    return;
  }
});
`,
      { mode: 0o755 },
    );

    const prevSecret = process.env.LEAF_ROOT_TOKEN_SECRET;
    const prevKernelSock = process.env.LEAF_KERNEL_SOCK;
    process.env.LEAF_ROOT_TOKEN_SECRET = 'ambient-must-never-leak';
    process.env.LEAF_KERNEL_SOCK = '/tmp/ambient-must-never-leak.sock';

    const waitTurnEnded = (spi: HarnessSessionSpi): Promise<void> =>
      new Promise((resolve) => {
        const unsub = spi.subscribeRaw((rec) => {
          if (rec.kind === 'frame' && rec.events.some((ev) => ev.type === 'turn_ended')) {
            unsub();
            resolve();
          }
        });
      });

    const readCapture = (capturePath: string): Array<Record<string, string | number | null>> =>
      fs.readFileSync(capturePath, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line) as Record<string, string | number | null>);

    try {
      const claudeDriver = new OarClaudeDriver({ bin: process.execPath, baseArgs: [fakeClaude] });
      const claudeSpi = await claudeDriver.open({
        cwd: tmp,
        homeIsolation: { mode: 'ephemeral', ephemeralRootDir: tmp, actorId: 'c1' },
        env: { LEAF_TURN_ID: 'turn-c1', LEAF_ROOT_TOKEN: 'tok-c1' },
      });
      try {
        assert.equal('setTurnEnv' in claudeSpi, false, 'OAR SPI must not claim per-turn env mutation support');
        const done1 = waitTurnEnded(claudeSpi);
        assert.equal((await claudeSpi.prompt({ inputId: 'turn-c1', text: 'hi 1' })).ok, true);
        await done1;
        const done2 = waitTurnEnded(claudeSpi);
        assert.equal((await claudeSpi.prompt({ inputId: 'turn-c2', text: 'hi 2' })).ok, true);
        await done2;
      } finally {
        await claudeSpi.dispose();
      }

      const claudeRuns = readCapture(claudeCapture);
      assert.equal(claudeRuns.length, 2);
      assert.equal(claudeRuns[0]!.text, 'hi 1');
      assert.equal(claudeRuns[1]!.text, 'hi 2');
      assert.equal(claudeRuns[1]!.pid, claudeRuns[0]!.pid, 'OAR Claude must keep one child process across turns');
      assert.equal(claudeRuns[0]!.turnId, 'turn-c1');
      assert.equal(claudeRuns[1]!.turnId, 'turn-c1', 'OAR launch env stays fixed across turns');
      assert.equal(claudeRuns[0]!.rootToken, 'tok-c1');
      assert.equal(claudeRuns[1]!.rootToken, 'tok-c1');
      assert.equal(claudeRuns[0]!.rootSecret, null);
      assert.equal(claudeRuns[1]!.rootSecret, null);
      assert.equal(claudeRuns[0]!.kernelSock, null);
      assert.equal(claudeRuns[1]!.kernelSock, null);
      assert.equal(claudeRuns[1]!.home, claudeRuns[0]!.home);
      assert.equal(claudeRuns[1]!.claudeConfigDir, path.join(String(claudeRuns[0]!.home), '.claude'));

      const codexDriver = new OarCodexDriver({ bin: process.execPath, baseArgs: [fakeCodex] });
      const codexSpi = await codexDriver.open({
        cwd: tmp,
        homeIsolation: { mode: 'ephemeral', ephemeralRootDir: tmp, actorId: 'x1' },
        env: { LEAF_TURN_ID: 'turn-x1', LEAF_ROOT_TOKEN: 'tok-x1' },
      });
      try {
        assert.equal('setTurnEnv' in codexSpi, false, 'OAR SPI must not claim per-turn env mutation support');
        const done1 = waitTurnEnded(codexSpi);
        assert.equal((await codexSpi.prompt({ inputId: 'turn-x1', text: 'hi 1' })).ok, true);
        await done1;
        const done2 = waitTurnEnded(codexSpi);
        assert.equal((await codexSpi.prompt({ inputId: 'turn-x2', text: 'hi 2' })).ok, true);
        await done2;
      } finally {
        await codexSpi.dispose();
      }

      const codexRuns = readCapture(codexCapture);
      assert.equal(codexRuns.length, 2);
      assert.equal(codexRuns[0]!.text, 'hi 1');
      assert.equal(codexRuns[1]!.text, 'hi 2');
      assert.equal(codexRuns[1]!.pid, codexRuns[0]!.pid, 'OAR Codex must keep one child process across turns');
      assert.equal(codexRuns[0]!.turnId, 'turn-x1');
      assert.equal(codexRuns[1]!.turnId, 'turn-x1', 'OAR launch env stays fixed across turns');
      assert.equal(codexRuns[0]!.rootToken, 'tok-x1');
      assert.equal(codexRuns[1]!.rootToken, 'tok-x1');
      assert.equal(codexRuns[0]!.rootSecret, null);
      assert.equal(codexRuns[1]!.rootSecret, null);
      assert.equal(codexRuns[0]!.kernelSock, null);
      assert.equal(codexRuns[1]!.kernelSock, null);
      assert.equal(codexRuns[1]!.home, codexRuns[0]!.home);
      assert.equal(codexRuns[1]!.codexHome, path.join(String(codexRuns[0]!.home), '.codex'));
    } finally {
      if (prevSecret === undefined) delete process.env.LEAF_ROOT_TOKEN_SECRET;
      else process.env.LEAF_ROOT_TOKEN_SECRET = prevSecret;
      if (prevKernelSock === undefined) delete process.env.LEAF_KERNEL_SOCK;
      else process.env.LEAF_KERNEL_SOCK = prevKernelSock;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('4C: [B4] hibernateIfEligible <-> beginTurn pendingClosePromise serialization, bounded evictSession close + protocol cleanup, and bounded external OAR dispose', async () => {
    const mgr = new PersistentWorkerLifecycleManager({ idleHibernationMs: 1_000, closeTimeoutMs: 60 });
    let releaseClose!: () => void;
    let closeFinished = false;
    const handle1: PersistentCliSessionHandle = {
      driverId: 'agy-stream-json',
      continuationKey: 'agy',
      runtimeId: 'rt1',
      worktreeRoot: '/tmp/wt1',
      externalSessionId: 'sid-hib-1',
      isExited: () => closeFinished,
      abortTurn: () => {},
      closeProcess: () =>
        new Promise<void>((resolve) => {
          releaseClose = () => {
            closeFinished = true;
            resolve();
          };
        }),
    };

    mgr.beginTurn('actor-hib', { turnId: 't1', driverId: 'agy-stream-json', continuationKey: 'agy', runtimeId: 'rt1', worktreeRoot: '/tmp/wt1', nowMs: 1_000 });
    await mgr.onTurnEnd('actor-hib', { turnId: 't1', sessionId: 'sid-hib-1', sessionHandle: handle1, nowMs: 1_000 });

    // Start hibernateIfEligible while closeProcess() is suspended
    const hibP = mgr.hibernateIfEligible('actor-hib', 5_000);
    // Immediately beginTurn concurrently — MUST receive pendingClosePromise from in-flight hibernateIfEligible!
    const begin2 = mgr.beginTurn('actor-hib', { turnId: 't2', driverId: 'agy-stream-json', continuationKey: 'agy', runtimeId: 'rt1', worktreeRoot: '/tmp/wt1', nowMs: 5_010 });
    assert.ok(begin2.detachedClosePromise, 'concurrent beginTurn must receive pendingClosePromise from in-flight hibernateIfEligible');

    let closeAwaited = false;
    const waitP = begin2.detachedClosePromise!.then(() => { closeAwaited = true; });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(closeAwaited, false, 'detachedClosePromise must not resolve before handle1.closeProcess finishes');
    releaseClose();
    await waitP;
    const hibRes = await hibP;
    assert.equal(closeAwaited, true);
    assert.equal(hibRes.hibernated, false);
    assert.equal(hibRes.reason, 'active_turn');
    assert.equal(mgr.get('actor-hib')?.state, 'active_turn');

    // Bounded evictSession with a hung closeProcess() + stale protocol tasks + spontaneousTurnActive
    const hungHandle: PersistentCliSessionHandle = {
      driverId: 'agy-stream-json',
      continuationKey: 'agy',
      runtimeId: 'rt1',
      worktreeRoot: '/tmp/wt1',
      externalSessionId: 'sid-hung',
      isExited: () => false,
      abortTurn: () => {},
      closeProcess: () => new Promise<void>(() => {}), // never resolves!
    };
    await mgr.onTurnEnd('actor-hib', { turnId: 't2', sessionId: 'sid-hung', sessionHandle: hungHandle, nowMs: 6_000 });
    mgr.registerBackgroundTask('actor-hib', { taskId: 'proto-1', kind: 'bash', source: 'protocol' }, 6_001);
    mgr.registerCtxWait('actor-hib', 'wait-1', 'keep ctx wait', 6_002);
    mgr.observeEvent('actor-hib', { kind: 'frame', seq: 99, events: [{ type: 'turn_started', spontaneous: true }] }, 6_003);
    assert.equal(mgr.get('actor-hib')?.state, 'active_turn');

    const evictStart = Date.now();
    const evicted = await mgr.evictSession('actor-hib', { closeTimeoutMs: 50, nowMs: 6_100 });
    const evictElapsed = Date.now() - evictStart;
    assert.equal(evicted, true);
    assert.ok(evictElapsed < 1_000, `evictSession must be bounded by closeTimeoutMs, took ${evictElapsed}ms`);
    const postEvict = mgr.get('actor-hib')!;
    assert.equal(postEvict.activeTurn, false, 'evictSession must clear spontaneousTurnActive');
    assert.equal(postEvict.backgroundTasks.some((t) => t.source === 'protocol'), false, 'evictSession must clear stale protocol tasks');
    assert.deepEqual(postEvict.pendingCtxWaits, ['wait-1'], 'evictSession must preserve kernel ctx_wait entries');

    // Bounded external OAR dispose()
    let onDisposeCalled = false;
    const hungOar: ExternalOarSession = {
      id: 'ext-oar-hung',
      prompt: async () => ({ request: { id: 'r1' }, response: { body: { kind: 'accepted' } } }),
      queue: async () => ({ request: { id: 'q1' }, response: { body: { kind: 'accepted' } } }),
      abort: async () => ({ request: { id: 'a1' }, response: { body: { kind: 'accepted' } } }),
      rawEvents: () => () => {},
      dispose: () => new Promise<void>(() => {}), // never resolves!
    };
    const adapted = adaptExternalOarSession('oar-test', {
      transport: 'stdio', supportsResume: true, supportsFork: false, supportsSteer: 'none',
      supportsInteractiveApprovals: false, supportsUserQuestions: false, supportsArtifacts: false,
      supportsNativeSandbox: false, attribution: 'none', queue: { durable: false }, refusedOptions: {},
    }, hungOar, {
      disposeTimeoutMs: 40,
      onDispose: () => { onDisposeCalled = true; },
    });
    const disposeStart = Date.now();
    await adapted.dispose();
    const disposeElapsed = Date.now() - disposeStart;
    assert.ok(disposeElapsed < 1_000, `external OAR dispose must be bounded, took ${disposeElapsed}ms`);
    assert.equal(onDisposeCalled, true, 'onDispose must still run after bounded timeout');
  });

  it('4D: [B5] timeoutMs abort during waitForPriorTurnTeardown cancels without spawning Turn 2, and warm-handle trailing Turn-1 teardown lines do not bleed into Turn 2', async () => {
    const tmp = makeShortTmpDir('i3571-b5-teardown-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sockPath = path.join(tmp, 'kernel.sock');
    const capturePath = path.join(tmp, 'spawns.jsonl');
    const fakeAgy = path.join(tmp, 'fake-agy-slow-exit.mjs');
    fs.mkdirSync(tracesDir, { recursive: true });

    // Turn 1 emits result immediately, then flushes trailing stdout/stderr lines during a 160ms teardown delay.
    fs.writeFileSync(
      fakeAgy,
      `#!/usr/bin/env node
import fs from 'node:fs';
const turnId = process.env.LEAF_TURN_ID || 'unknown';
fs.appendFileSync(${JSON.stringify(capturePath)}, JSON.stringify({ turnId }) + '\\n');
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  if (buf.includes('\\n')) {
    process.stdout.write(JSON.stringify({ event: 'init', conversation_id: 'conv-teardown-1' }) + '\\n');
    process.stdout.write(JSON.stringify({ event: 'result', result: { conversation_id: 'conv-teardown-1', response: 'reply:' + turnId } }) + '\\n');
  }
});
process.stdin.on('end', () => {
  setTimeout(() => {
    process.stdout.write('TRAILING_LEAK_STDOUT_' + turnId + '\\n');
    process.stderr.write('TRAILING_LEAK_STDERR_' + turnId + '\\n');
  }, 25);
  setTimeout(() => process.exit(0), 160);
});
`,
      { mode: 0o755 },
    );

    const driver = new AgyStreamJsonDriver({ bin: process.execPath, baseArgs: [fakeAgy], cancelGraceMs: 60, persistentStdin: false });
    // Part 1: direct StreamJsonSessionSpi test for timeout abort('stop') during waitForPriorTurnTeardown
    const spi = await driver.open({ cwd: tmp, env: { LEAF_TURN_ID: 'spi-t1' } });
    try {
      const t1Done = new Promise<void>((resolve) => {
        const unsub = spi.subscribeRaw((rec) => {
          if (rec.kind === 'frame' && rec.events.some((ev) => ev.type === 'turn_ended')) {
            unsub();
            resolve();
          }
        });
      });
      assert.equal((await spi.prompt({ inputId: 'spi-t1', text: 'first' })).ok, true);
      await t1Done;

      // Immediately start Turn 2 (now awaiting 160ms prior teardown) and fire session.abort('stop') after 20ms (simulating timeoutMs)
      const abortTimer = setTimeout(() => { void spi.abort('stop'); }, 20);
      const t2Outcome = await spi.prompt({ inputId: 'spi-t2', text: 'second' });
      clearTimeout(abortTimer);
      assert.equal(t2Outcome.ok, false);
      assert.equal(t2Outcome.code, 'cancelled');
      assert.equal(t2Outcome.message, 'Prompt aborted');
      const spawnsAfterAbort = fs.readFileSync(capturePath, 'utf8').trim().split('\n');
      assert.equal(spawnsAfterAbort.length, 1, 'timed-out Turn 2 aborted during teardown MUST NOT spawn a child process');
    } finally {
      await spi.dispose();
    }

    // Part 2: end-to-end runner warm-handle gating ensures Turn-1 trailing stdout/stderr do NOT bleed into Turn 2
    fs.writeFileSync(capturePath, '');
    const kernel = await startKernel({
      stateDbPath: dbPath, tracesDir, socketPath: sockPath, idleSweepIntervalMs: 0,
    });
    const client = new KernelClient(sockPath);
    const workerLifecycle = new PersistentWorkerLifecycleManager();
    const harnessRegistry = createHarnessDriverRegistry({
      includeBuiltins: false,
      drivers: [{ driver, aliases: ['agy', 'agy-cli', 'agy-stream-json'] }],
    });
    const turn2TextDeltas: string[] = [];
    try {
      await client.connect();
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Root', status: 'idle', model: 'agy-cli/gemini-4-neon', workDir: tmp },
      });

      await client.request({ op: 'inbox.post', message: { targetActorId: 'agent1', senderId: 'user', kind: 'user', payload: { text: 't1' } } });
      const r1 = await runTurnLoop({ dbPath, tracesDir, socketPath: sockPath, actorId: 'agent1', sessionId: 's1', harnessRegistry, workerLifecycle });
      assert.equal(r1.status, 'completed');

      await client.request({ op: 'inbox.post', message: { targetActorId: 'agent1', senderId: 'user', kind: 'user', payload: { text: 't2' } } });
      const r2 = await runTurnLoop({
        dbPath, tracesDir, socketPath: sockPath, actorId: 'agent1', sessionId: 's2', harnessRegistry, workerLifecycle,
        onEvent: (ev) => {
          if (ev.type === 'text_delta' && typeof ev.text === 'string') turn2TextDeltas.push(ev.text);
        },
      });
      assert.equal(r2.status, 'completed');
      assert.equal(turn2TextDeltas.join('').includes('TRAILING_LEAK_STDOUT'), false, `Turn 1 trailing stdout bled into Turn 2: ${JSON.stringify(turn2TextDeltas)}`);
      assert.equal((r2.finalReplyText ?? '').includes('TRAILING_LEAK_STDOUT'), false);
    } finally {
      await workerLifecycle.shutdown();
      await client.close();
      await kernel.stop();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('4E: [B5] Negative guard: unseen tool_ended (toolCallsCount >= 1) or recorded thinking step (stepCollector >= 1) NEVER triggers busy-turn respawn', async () => {
    const tmp = makeShortTmpDir('i3571-b5-no-respawn-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sockPath = path.join(tmp, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const kernel = await startKernel({
      stateDbPath: dbPath, tracesDir, socketPath: sockPath, idleSweepIntervalMs: 0,
    });
    const client = new KernelClient(sockPath);
    const workerLifecycle = new PersistentWorkerLifecycleManager();

    // Stub behavior:
    // - Turn 1: succeeds cleanly (retains warm handle #1)
    // - Turn 2: emits an UNSEEN tool_ended (no prior tool_started!) then fails with "turn is already active" -> MUST NOT respawn! (failed warm handle #1 is evicted after Turn 2)
    // - Turn 3: succeeds cleanly on fresh session (retains warm handle #2)
    // - Turn 4: emits a thinking_delta step (stepCollector.getSteps().length >= 1) on warm handle #2 then fails with "turn is already active" -> MUST NOT respawn!
    const stub = createPersistentStubDriver({
      id: 'agy-stream-json',
      continuationKey: 'agy',
      onPrompt: ({ turnIndex, emit }) => {
        if (turnIndex === 1) {
          emit({
            kind: 'frame', sessionId: 'conv-guard-1', agentPath: [], seq: 1, receivedAt: Date.now(),
            frameType: 'agy/init', native: {}, events: [{ type: 'session_opened', externalSessionId: 'conv-guard-1', resumed: false }],
          });
          emit({
            kind: 'frame', sessionId: 'conv-guard-1', agentPath: [], seq: 2, receivedAt: Date.now(),
            frameType: 'agy/result', native: {}, events: [{ type: 'turn_ended', outcome: 'completed', finalText: 'ok-1' }],
          });
          return;
        }
        if (turnIndex === 2) {
          emit({
            kind: 'frame', sessionId: 'conv-guard-1', agentPath: [], seq: 3, receivedAt: Date.now(),
            frameType: 'agy/tool_result', native: {},
            events: [{ type: 'tool_ended', callId: 'unseen-call-1', toolName: 'bash', output: { raw: 'side-effect-done', stdout: 'side-effect-done', isError: false } }],
          });
          emit({
            kind: 'frame', sessionId: 'conv-guard-1', agentPath: [], seq: 4, receivedAt: Date.now(),
            frameType: 'agy/error', native: {},
            events: [{ type: 'turn_ended', outcome: 'failed', failure: { kind: 'unknown', message: 'A turn is already active', retryable: false } }],
          });
          return;
        }
        if (turnIndex === 3) {
          emit({
            kind: 'frame', sessionId: 'conv-guard-1', agentPath: [], seq: 5, receivedAt: Date.now(),
            frameType: 'agy/init', native: {}, events: [{ type: 'session_opened', externalSessionId: 'conv-guard-1', resumed: true }],
          });
          emit({
            kind: 'frame', sessionId: 'conv-guard-1', agentPath: [], seq: 6, receivedAt: Date.now(),
            frameType: 'agy/result', native: {}, events: [{ type: 'turn_ended', outcome: 'completed', finalText: 'ok-2' }],
          });
          return;
        }
        emit({
          kind: 'frame', sessionId: 'conv-guard-1', agentPath: [], seq: 7, receivedAt: Date.now(),
          frameType: 'agy/thinking', native: {},
          events: [{ type: 'thinking_delta', text: 'already reasoned about side effect' }],
        });
        emit({
          kind: 'frame', sessionId: 'conv-guard-1', agentPath: [], seq: 8, receivedAt: Date.now(),
          frameType: 'agy/error', native: {},
          events: [{ type: 'turn_ended', outcome: 'failed', failure: { kind: 'unknown', message: 'A turn is already active', retryable: false } }],
        });
      },
    });
    const harnessRegistry = createHarnessDriverRegistry({ includeBuiltins: false, drivers: [{ driver: stub.driver, aliases: ['agy', 'agy-cli'] }] });

    try {
      await client.connect();
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Root', status: 'idle', model: 'agy-cli/gemini-4-neon', workDir: tmp },
      });

      const runTurn = async (text: string, sid: string) => {
        await client.request({ op: 'inbox.post', message: { targetActorId: 'agent1', senderId: 'user', kind: 'user', payload: { text } } });
        return await runTurnLoop({ dbPath, tracesDir, socketPath: sockPath, actorId: 'agent1', sessionId: sid, harnessRegistry, workerLifecycle });
      };

      const r1 = await runTurn('turn 1', 's1');
      assert.equal(r1.status, 'completed');
      assert.equal(stub.openCount, 1);

      const r2 = await runTurn('turn 2 unseen tool_ended', 's2');
      assert.notEqual(r2.status, 'completed');
      assert.equal(stub.openCount, 1, 'unseen tool_ended (toolCallsCount >= 1) MUST NOT trigger busy-turn respawn');
      assert.equal(workerLifecycle.getLiveSessionHandle('agent1'), null, 'failed warm handle must be evicted after Turn 2');

      // Clear atomic retry quarantine so Turn 3 can re-warm immediately.
      await client.request({ op: 'actor.resume', actorId: 'agent1' });

      const r3 = await runTurn('turn 3 re-warm', 's3');
      assert.equal(r3.status, 'completed');
      assert.equal(stub.openCount, 2);

      const r4 = await runTurn('turn 4 thinking step', 's4');
      assert.notEqual(r4.status, 'completed');
      assert.equal(stub.openCount, 2, 'recorded stepCollector step MUST NOT trigger busy-turn respawn');
      assert.equal(workerLifecycle.getLiveSessionHandle('agent1'), null, 'failed warm handle must be evicted after Turn 4');
    } finally {
      await workerLifecycle.shutdown();
      await client.close();
      await kernel.stop();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('4F: Ambient LEAF_CTX_PROXY_SOCK / LEAF_BG_PROXY_SOCK in host env is stripped so native warm handles still mint a scoped RunnerCtxProxy and reuse across turns', async () => {
    const tmp = makeShortTmpDir('i3571-ambient-proxy-isolation-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sockPath = path.join(tmp, 'kernel.sock');
    const foreignProxySock = path.join(tmp, 'foreign-outer-actor.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const kernel = await startKernel({
      stateDbPath: dbPath, tracesDir, socketPath: sockPath, idleSweepIntervalMs: 0,
    });
    const client = new KernelClient(sockPath);
    const workerLifecycle = new PersistentWorkerLifecycleManager();

    const stub = createPersistentStubDriver({
      id: 'agy-stream-json',
      continuationKey: 'agy',
      onPrompt: ({ turnIndex, emit }) => {
        if (turnIndex === 1) {
          emit({
            kind: 'frame', sessionId: 'conv-ambient-1', agentPath: [], seq: 1, receivedAt: Date.now(),
            frameType: 'agy/init', native: {}, events: [{ type: 'session_opened', externalSessionId: 'conv-ambient-1', resumed: false }],
          });
          emit({
            kind: 'frame', sessionId: 'conv-ambient-1', agentPath: [], seq: 2, receivedAt: Date.now(),
            frameType: 'agy/result', native: {}, events: [{ type: 'turn_ended', outcome: 'completed', finalText: 'ok-1' }],
          });
          return;
        }
        emit({
          kind: 'frame', sessionId: 'conv-ambient-1', agentPath: [], seq: 3, receivedAt: Date.now(),
          frameType: 'agy/tool_result', native: {},
          events: [{ type: 'tool_ended', callId: 'unseen-call-ambient', toolName: 'bash', output: { raw: 'side-effect', stdout: 'side-effect', isError: false } }],
        });
        emit({
          kind: 'frame', sessionId: 'conv-ambient-1', agentPath: [], seq: 4, receivedAt: Date.now(),
          frameType: 'agy/error', native: {},
          events: [{ type: 'turn_ended', outcome: 'failed', failure: { kind: 'unknown', message: 'A turn is already active', retryable: false } }],
        });
      },
    });
    const harnessRegistry = createHarnessDriverRegistry({ includeBuiltins: false, drivers: [{ driver: stub.driver, aliases: ['agy', 'agy-cli'] }] });

    const pollutedEnv: NodeJS.ProcessEnv = {
      ...process.env,
      LEAF_CTX_PROXY_SOCK: foreignProxySock,
      LEAF_BG_PROXY_SOCK: path.join(tmp, 'foreign-bg.sock'),
      LEAF_KERNEL_SOCK: path.join(tmp, 'wrong-ambient-kernel.sock'),
      LEAF_STATE_DB: path.join(tmp, 'wrong-ambient-state.db'),
      LEAF_TRACES_DIR: path.join(tmp, 'wrong-ambient-traces'),
      LEAF_LEASE_EPOCH: '999999',
    };

    try {
      await client.connect();
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Root', status: 'idle', model: 'agy-cli/gemini-4-neon', workDir: tmp },
      });

      const runTurn = async (text: string, sid: string) => {
        await client.request({ op: 'inbox.post', message: { targetActorId: 'agent1', senderId: 'user', kind: 'user', payload: { text } } });
        return await runTurnLoop({
          dbPath, tracesDir, socketPath: sockPath, actorId: 'agent1', sessionId: sid,
          harnessRegistry, workerLifecycle, env: pollutedEnv,
        });
      };

      const r1 = await runTurn('turn 1 under polluted env', 's1');
      assert.equal(r1.status, 'completed');
      assert.equal(stub.openCount, 1);
      const open1Env = stub.openCalls[0]?.env ?? {};
      assert.ok(open1Env.LEAF_CTX_PROXY_SOCK, 'native warm turn MUST mint a dedicated RunnerCtxProxy socket');
      assert.notEqual(open1Env.LEAF_CTX_PROXY_SOCK, foreignProxySock, 'ambient foreign LEAF_CTX_PROXY_SOCK MUST NOT leak into child env');
      assert.equal(open1Env.LEAF_BG_PROXY_SOCK, undefined, 'ambient LEAF_BG_PROXY_SOCK MUST be stripped');
      assert.equal(open1Env.LEAF_KERNEL_SOCK, undefined, 'proxied child env MUST strip LEAF_KERNEL_SOCK');
      assert.equal(open1Env.LEAF_STATE_DB, dbPath, 'authoritative dbPath MUST override ambient LEAF_STATE_DB');
      assert.equal(open1Env.LEAF_TRACES_DIR, tracesDir, 'authoritative tracesDir MUST override ambient LEAF_TRACES_DIR');

      const r2 = await runTurn('turn 2 reuses warm handle under polluted env', 's2');
      assert.notEqual(r2.status, 'completed');
      assert.equal(stub.openCount, 1, 'Turn 2 MUST reuse Turn 1 warm handle and MUST NOT trigger busy-turn respawn after unseen tool_ended');
      assert.equal(workerLifecycle.getLiveSessionHandle('agent1'), null);
    } finally {
      await workerLifecycle.shutdown();
      await client.close();
      await kernel.stop();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('HarnessSessionKernel settles steerState after teardown-wait abort so Turn 3 abort dispatches cleanly without spawning', async () => {
    const tmp = makeShortTmpDir('i3571-r2-b1-');
    const capturePath = path.join(tmp, 'spawns.jsonl');
    const fakeAgy = path.join(tmp, 'fake-agy-slow-teardown.mjs');

    // Turn 1 emits result immediately, then ignores SIGTERM for 220ms before exiting cleanly.
    fs.writeFileSync(
      fakeAgy,
      `#!/usr/bin/env node
import fs from 'node:fs';
fs.appendFileSync(${JSON.stringify(capturePath)}, JSON.stringify({ pid: process.pid }) + '\\n');
process.on('SIGTERM', () => {});
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  if (buf.includes('\\n')) {
    process.stdout.write(JSON.stringify({ event: 'init', conversation_id: 'conv-r2b1-1' }) + '\\n');
    process.stdout.write(JSON.stringify({ event: 'result', result: { conversation_id: 'conv-r2b1-1', response: 'ok' } }) + '\\n');
  }
});
process.stdin.on('end', () => {
  setTimeout(() => process.exit(0), 220);
});
`,
      { mode: 0o755 },
    );

    const driver = new AgyStreamJsonDriver({ bin: process.execPath, baseArgs: [fakeAgy], cancelGraceMs: 250, persistentStdin: false });
    const spi = await driver.open({ cwd: tmp });
    const session = createHarnessSession(spi, { cwd: tmp });
    try {
      const waitTurnEnded = () =>
        new Promise<void>((resolve) => {
          const unsub = session.events((ev) => {
            if (ev.type === 'turn_ended') {
              unsub();
              resolve();
            }
          });
        });

      const t1Done = waitTurnEnded();
      assert.equal((await session.prompt({ inputId: 't1', text: 'first' })).ok, true);
      await t1Done;

      // Turn 2 enters waitForPriorTurnTeardown and gets aborted via session.abort('stop') (timeoutMs simulation).
      const t2AbortTimer = setTimeout(() => { void session.abort('stop'); }, 15);
      const t2Outcome = await session.prompt({ inputId: 't2', text: 'second' });
      clearTimeout(t2AbortTimer);
      assert.equal(t2Outcome.ok, false);
      assert.equal(t2Outcome.code, 'cancelled');
      assert.equal(fs.readFileSync(capturePath, 'utf8').trim().split('\n').length, 1);

      // Turn 3 reuses the SAME retained session while Turn 1 child is still dying and ALSO hits timeoutMs abort('stop').
      // Ensure steerState does not stay wedged in 'cancelling' for 't2', which would cause session.abort('stop') to no-op and Turn 3 to spawn!
      const t3AbortTimer = setTimeout(() => { void session.abort('stop'); }, 15);
      const t3Outcome = await session.prompt({ inputId: 't3', text: 'third' });
      clearTimeout(t3AbortTimer);
      assert.equal(t3Outcome.ok, false);
      assert.equal(t3Outcome.code, 'cancelled');
      assert.equal(
        fs.readFileSync(capturePath, 'utf8').trim().split('\n').length,
        1,
        'Turn 3 aborted during teardown MUST NOT spawn a child process',
      );

      // After Turn 1 finishes exiting, Turn 4 succeeds cleanly on the same session.
      await new Promise((r) => setTimeout(r, 260));
      const t4Done = waitTurnEnded();
      assert.equal((await session.prompt({ inputId: 't4', text: 'fourth' })).ok, true);
      await t4Done;
      assert.equal(fs.readFileSync(capturePath, 'utf8').trim().split('\n').length, 2);
    } finally {
      await session.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('Agy stream driver & createRunnerHarnessRegistry block ambient LEAF_ROOT_TOKEN / LEAF_KERNEL_SOCK leaks and preserve seededHome XDG_* on Turn 2', async () => {
    const tmp = makeShortTmpDir('i3571-r2-b2-nb3-');
    const fakeCli = path.join(tmp, 'fake-env-dump.mjs');
    const capturePath = path.join(tmp, 'env-captures.jsonl');

    // Agy stream-json fake used for the per-turn env refresh contract. OAR
    // sessions are covered above with their native persistent protocols and do
    // not expose setTurnEnv.
    fs.writeFileSync(
      fakeCli,
      `#!/usr/bin/env node
import fs from 'node:fs';
const capturePath = ${JSON.stringify(capturePath)};
const rec = {
  tag: process.env.TEST_TAG || null,
  rootToken: process.env.LEAF_ROOT_TOKEN ?? null,
  rootSecret: process.env.LEAF_ROOT_TOKEN_SECRET ?? null,
  kernelSock: process.env.LEAF_KERNEL_SOCK ?? null,
  proxySock: process.env.LEAF_CTX_PROXY_SOCK ?? null,
  home: process.env.HOME ?? null,
  xdgConfig: process.env.XDG_CONFIG_HOME ?? null,
  xdgData: process.env.XDG_DATA_HOME ?? null,
  xdgCache: process.env.XDG_CACHE_HOME ?? null,
  xdgState: process.env.XDG_STATE_HOME ?? null,
};
fs.appendFileSync(capturePath, JSON.stringify(rec) + '\\n');
const emit = () => {
  process.stdout.write(JSON.stringify({ event: 'init', conversation_id: 'ag-c1' }) + '\\n');
  process.stdout.write(JSON.stringify({ event: 'result', result: { conversation_id: 'ag-c1', response: 'ok' } }) + '\\n');
};
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  if (buf.includes('\\n')) {
    emit();
    process.exit(0);
  }
});
`,
      { mode: 0o755 },
    );

    const prevRootToken = process.env.LEAF_ROOT_TOKEN;
    const prevRootSecret = process.env.LEAF_ROOT_TOKEN_SECRET;
    const prevKernelSock = process.env.LEAF_KERNEL_SOCK;
    process.env.LEAF_ROOT_TOKEN = 'ambient-host-root-token';
    process.env.LEAF_ROOT_TOKEN_SECRET = 'ambient-host-root-secret';
    process.env.LEAF_KERNEL_SOCK = '/var/lib/leaf/ambient-kernel.sock';

    const runTwoTurns = async (
      driver: HarnessDriver,
      mode: 'agy',
      opts: { withSeededHome: boolean; tagPrefix: string; extraTurn2Env?: Record<string, string> },
    ) => {
      fs.writeFileSync(capturePath, '');
      const spi = await driver.open({
        cwd: tmp,
        ...(opts.withSeededHome ? { homeIsolation: { mode: 'ephemeral', ephemeralRootDir: tmp } } : {}),
        env: {
          FAKE_DRIVER_MODE: mode,
          TEST_TAG: `${opts.tagPrefix}-t1`,
          LEAF_ACTOR_ID: 'worker-1',
          LEAF_CTX_PROXY_SOCK: '/tmp/worker-proxy.sock',
        },
      });
      try {
        const waitEnded = () =>
          new Promise<void>((resolve) => {
            const unsub = spi.subscribeRaw((rec) => {
              if (rec.kind === 'frame' && rec.events.some((ev) => ev.type === 'turn_ended')) {
                unsub();
                resolve();
              }
            });
          });
        const d1 = waitEnded();
        assert.equal((await spi.prompt({ inputId: `${opts.tagPrefix}-t1`, text: 'hi' })).ok, true);
        await d1;

        (spi as typeof spi & { setTurnEnv: (e: NodeJS.ProcessEnv | null) => void }).setTurnEnv({
          FAKE_DRIVER_MODE: mode,
          TEST_TAG: `${opts.tagPrefix}-t2`,
          LEAF_ACTOR_ID: 'worker-1',
          LEAF_CTX_PROXY_SOCK: '/tmp/worker-proxy.sock',
          ...(opts.extraTurn2Env ?? {}),
        });
        const d2 = waitEnded();
        assert.equal((await spi.prompt({ inputId: `${opts.tagPrefix}-t2`, text: 'hi2' })).ok, true);
        await d2;
      } finally {
        await spi.dispose();
      }
      return fs
        .readFileSync(capturePath, 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as Record<string, string | null>);
    };

    try {
      const driverSpecs: Array<{ mode: 'agy'; make: (defaultEnv?: NodeJS.ProcessEnv) => HarnessDriver }> = [
        { mode: 'agy', make: (defaultEnv) => new AgyStreamJsonDriver({ bin: process.execPath, baseArgs: [fakeCli], ...(defaultEnv ? { defaultEnv } : {}) }) },
      ];

      // 1. Drivers instantiated WITHOUT defaultEnv must NEVER leak ambient process.env.LEAF_ROOT_TOKEN / LEAF_KERNEL_SOCK / LEAF_ROOT_TOKEN_SECRET
      for (const spec of driverSpecs) {
        for (const withSeededHome of [false, true]) {
          const rows = await runTwoTurns(spec.make(), spec.mode, {
            withSeededHome,
            tagPrefix: `ambient-${spec.mode}-${withSeededHome ? 'seeded' : 'plain'}`,
            extraTurn2Env: withSeededHome
              ? {
                  HOME: '/host/overwritten-home',
                  XDG_CONFIG_HOME: '/host/overwritten-xdg-config',
                  XDG_DATA_HOME: '/host/overwritten-xdg-data',
                  XDG_CACHE_HOME: '/host/overwritten-xdg-cache',
                  XDG_STATE_HOME: '/host/overwritten-xdg-state',
                }
              : undefined,
          });
          assert.equal(rows.length, 2);
          for (const row of rows) {
            assert.equal(row.rootToken, null, `ambient LEAF_ROOT_TOKEN leaked in ${row.tag}`);
            assert.equal(row.rootSecret, null, `ambient LEAF_ROOT_TOKEN_SECRET leaked in ${row.tag}`);
            assert.equal(row.kernelSock, null, `ambient LEAF_KERNEL_SOCK leaked in ${row.tag}`);
            assert.equal(row.proxySock, '/tmp/worker-proxy.sock');
          }
          if (withSeededHome) {
            // Turn 2 MUST preserve seededHome's isolated HOME and XDG_* over ctx.turnEnv!
            assert.equal(rows[1]!.home, rows[0]!.home, `Turn 2 HOME overwritten in ${spec.mode}`);
            assert.equal(rows[1]!.xdgConfig, rows[0]!.xdgConfig, `Turn 2 XDG_CONFIG_HOME overwritten in ${spec.mode}`);
            assert.equal(rows[1]!.xdgData, rows[0]!.xdgData, `Turn 2 XDG_DATA_HOME overwritten in ${spec.mode}`);
            assert.equal(rows[1]!.xdgCache, rows[0]!.xdgCache, `Turn 2 XDG_CACHE_HOME overwritten in ${spec.mode}`);
            assert.equal(rows[1]!.xdgState, rows[0]!.xdgState, `Turn 2 XDG_STATE_HOME overwritten in ${spec.mode}`);
            assert.ok(rows[1]!.xdgConfig?.startsWith(rows[0]!.home!), `XDG_CONFIG_HOME must stay inside seededHome: ${rows[1]!.xdgConfig}`);
          }
        }
      }

      // 2. Drivers instantiated WITH defaultEnv carrying LEAF_KERNEL_SOCK + LEAF_ROOT_TOKEN still strip LEAF_KERNEL_SOCK on Turn 1 & both on Turn 2 when proxied
      const poisonedDefaultEnv: NodeJS.ProcessEnv = {
        PATH: process.env.PATH,
        LEAF_KERNEL_SOCK: '/var/lib/leaf/default-kernel.sock',
        LEAF_ROOT_TOKEN: 'default-root-token',
        LEAF_ROOT_TOKEN_SECRET: 'default-root-secret',
      };
      for (const spec of driverSpecs) {
        for (const withSeededHome of [false, true]) {
          const rows = await runTwoTurns(spec.make(poisonedDefaultEnv), spec.mode, {
            withSeededHome,
            tagPrefix: `defaultenv-${spec.mode}-${withSeededHome ? 'seeded' : 'plain'}`,
          });
          assert.equal(rows.length, 2);
          assert.equal(rows[0]!.kernelSock, null, `Turn 1 LEAF_KERNEL_SOCK leaked from defaultEnv in ${rows[0]!.tag}`);
          assert.equal(rows[1]!.kernelSock, null, `Turn 2 LEAF_KERNEL_SOCK leaked from defaultEnv in ${rows[1]!.tag}`);
          assert.equal(rows[1]!.rootToken, null, `Turn 2 LEAF_ROOT_TOKEN leaked from defaultEnv in ${rows[1]!.tag}`);
          assert.equal(rows[0]!.rootSecret, null);
          assert.equal(rows[1]!.rootSecret, null);
        }
      }

      // 3. createRunnerHarnessRegistry MUST strip LEAF_KERNEL_SOCK, LEAF_ROOT_TOKEN, and LEAF_ROOT_TOKEN_SECRET from sanitizedDefaultEnv
      const wrapperDir = path.join(tmp, 'reg-bins');
      fs.mkdirSync(wrapperDir, { recursive: true });
      const regBin = path.join(wrapperDir, 'fake-reg-bin.sh');
      fs.writeFileSync(regBin, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fakeCli)} "$@"\n`, { mode: 0o755 });
      const registry = createRunnerHarnessRegistry({
        PATH: process.env.PATH,
        LEAF_AGY_BIN: regBin,
        LEAF_CLAUDE_BIN: regBin,
        LEAF_CODEX_BIN: regBin,
        LEAF_KERNEL_SOCK: '/var/lib/leaf/host-kernel.sock',
        LEAF_ROOT_TOKEN: 'host-registry-token',
        LEAF_ROOT_TOKEN_SECRET: 'host-registry-secret',
      });
      for (const { id, mode } of [
        { id: 'agy-stream-json', mode: 'agy' as const },
      ]) {
        const drv = registry.get(id)!;
        assert.ok(drv, `registry missing ${id}`);
        for (const withSeededHome of [false, true]) {
          const rows = await runTwoTurns(drv, mode, {
            withSeededHome,
            tagPrefix: `registry-${id}-${withSeededHome ? 'seeded' : 'plain'}`,
          });
          assert.equal(rows.length, 2);
          for (const row of rows) {
            assert.equal(row.kernelSock, null, `createRunnerHarnessRegistry leaked LEAF_KERNEL_SOCK in ${row.tag}`);
            assert.equal(row.rootToken, null, `createRunnerHarnessRegistry leaked LEAF_ROOT_TOKEN in ${row.tag}`);
            assert.equal(row.rootSecret, null, `createRunnerHarnessRegistry leaked LEAF_ROOT_TOKEN_SECRET in ${row.tag}`);
          }
        }
      }
    } finally {
      if (prevRootToken === undefined) delete process.env.LEAF_ROOT_TOKEN;
      else process.env.LEAF_ROOT_TOKEN = prevRootToken;
      if (prevRootSecret === undefined) delete process.env.LEAF_ROOT_TOKEN_SECRET;
      else process.env.LEAF_ROOT_TOKEN_SECRET = prevRootSecret;
      if (prevKernelSock === undefined) delete process.env.LEAF_KERNEL_SOCK;
      else process.env.LEAF_KERNEL_SOCK = prevKernelSock;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('buildToolRuntimeEnv uses fail-closed isAuthorizedForRootToken & mintRootToken (blocks unrecognized roles, null, undefined, and dotted actorId)', () => {
    const secret = 'r2-b3-root-secret-0123456789abcdef';
    const baseOpts = {
      dbPath: '/tmp/state.db',
      tracesDir: '/tmp/traces',
      socketPath: '/tmp/kernel.sock',
      worktreeRoot: '/tmp/wt',
    };
    const envWithAllowlist: NodeJS.ProcessEnv = {
      PATH: '/usr/bin',
      LEAF_ROOT_TOKEN_SECRET: secret,
      LEAF_ROOT_ALLOWED_ACTORS: 'agent1,proj-ok,other-actor,null-actor,undef-actor,dot.actor',
    };

    for (const badCase of [
      { actorId: 'other-actor', actorKind: 'other' },
      { actorId: 'null-actor', actorKind: null },
      { actorId: 'undef-actor', actorKind: undefined },
      { actorId: 'proj-ok', actorKind: 'worker' },
      { actorId: 'dot.actor', actorKind: 'root' },
      { actorId: 'dot.actor', actorKind: 'project' },
    ]) {
      const env = buildToolRuntimeEnv({
        ...baseOpts,
        actorId: badCase.actorId,
        actorKind: badCase.actorKind,
        env: envWithAllowlist,
      });
      assert.equal(
        env.LEAF_ROOT_TOKEN,
        undefined,
        `buildToolRuntimeEnv MUST NOT mint LEAF_ROOT_TOKEN for actorId=${badCase.actorId} actorKind=${String(badCase.actorKind)}`,
      );
    }

    const rootEnv = buildToolRuntimeEnv({ ...baseOpts, actorId: 'agent1', actorKind: 'root', env: envWithAllowlist });
    assert.ok(rootEnv.LEAF_ROOT_TOKEN);
    assert.equal(verifyRootToken(rootEnv.LEAF_ROOT_TOKEN, secret).ok, true);

    const projEnv = buildToolRuntimeEnv({ ...baseOpts, actorId: 'proj-ok', actorKind: 'project', env: envWithAllowlist });
    assert.equal(projEnv.LEAF_ROOT_TOKEN, undefined);
  });

  it('Bounded/deduplicated eviction fallback close, and closeWorker()/shutdown() await pendingClosePromise before archiving', async () => {
    // Part 1: closeWorker() awaits in-flight pendingClosePromise before running archiveAndRemoveWorktree
    const order: string[] = [];
    let releasePriorClose!: () => void;
    let priorClosed = false;
    const mgr = new PersistentWorkerLifecycleManager({
      idleHibernationMs: 1_000,
      closeTimeoutMs: 500,
      archiveAndRemoveWorktree: async () => {
        order.push('archive');
      },
    });
    const priorHandle: PersistentCliSessionHandle = {
      driverId: 'agy-stream-json',
      continuationKey: 'agy',
      runtimeId: 'rt1',
      worktreeRoot: '/tmp/wt-nb2',
      externalSessionId: 'sid-nb2-1',
      isExited: () => priorClosed,
      abortTurn: () => {},
      closeProcess: () =>
        new Promise<void>((resolve) => {
          releasePriorClose = () => {
            priorClosed = true;
            order.push('prior_close_done');
            resolve();
          };
        }),
    };
    mgr.beginTurn('actor-nb2', { turnId: 't1', driverId: 'agy-stream-json', continuationKey: 'agy', runtimeId: 'rt1', worktreeRoot: '/tmp/wt-nb2', nowMs: 1_000 });
    await mgr.onTurnEnd('actor-nb2', { turnId: 't1', sessionId: 'sid-nb2-1', sessionHandle: priorHandle, nowMs: 1_000 });

    // Start evictSession (detaches handle into pendingClosePromise) then immediately call closeWorker()
    const evictP = mgr.evictSession('actor-nb2', { nowMs: 2_000 });
    const closeP = mgr.closeWorker('actor-nb2', { reason: 'issue_closed', nowMs: 2_010 });
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(order, [], 'archiveAndRemoveWorktree must wait for in-flight pendingClosePromise');
    releasePriorClose();
    await Promise.all([evictP, closeP]);
    assert.deepEqual(order, ['prior_close_done', 'archive'], 'prior close must finish before worktree archive runs');

    // Part 2: shutdown() awaits in-flight pendingClosePromise (bounded by closeTimeoutMs)
    let releaseShutdownPrior!: () => void;
    let shutdownPriorDone = false;
    const mgr2 = new PersistentWorkerLifecycleManager({ closeTimeoutMs: 500 });
    const h2: PersistentCliSessionHandle = {
      driverId: 'agy-stream-json',
      continuationKey: 'agy',
      runtimeId: 'rt1',
      worktreeRoot: '/tmp/wt-nb2-sd',
      externalSessionId: 'sid-nb2-2',
      isExited: () => shutdownPriorDone,
      abortTurn: () => {},
      closeProcess: () =>
        new Promise<void>((resolve) => {
          releaseShutdownPrior = () => {
            shutdownPriorDone = true;
            resolve();
          };
        }),
    };
    mgr2.beginTurn('actor-sd', { turnId: 't1', driverId: 'agy-stream-json', continuationKey: 'agy', runtimeId: 'rt1', worktreeRoot: '/tmp/wt-nb2-sd', nowMs: 1_000 });
    await mgr2.onTurnEnd('actor-sd', { turnId: 't1', sessionId: 'sid-nb2-2', sessionHandle: h2, nowMs: 1_000 });
    const evict2P = mgr2.evictSession('actor-sd', { nowMs: 1_500 });
    let shutdownResolved = false;
    const sdP = mgr2.shutdown().then(() => { shutdownResolved = true; });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(shutdownResolved, false, 'shutdown() must wait for in-flight pendingClosePromise');
    releaseShutdownPrior();
    await Promise.all([evict2P, sdP]);
    assert.equal(shutdownResolved, true);

    // Part 3: Busy-turn eviction in harness-turn-executors does not hang or double-close when handle.closeProcess() hangs
    const tmp = makeShortTmpDir('i3571-nb1-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sockPath = path.join(tmp, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });
    const kernel = await startKernel({
      stateDbPath: dbPath, tracesDir, socketPath: sockPath, idleSweepIntervalMs: 0,
    });
    const client = new KernelClient(sockPath);
    const workerLifecycle = new PersistentWorkerLifecycleManager({ closeTimeoutMs: 40 });
    let disposeCallsOnOpen1 = 0;
    const stub = createPersistentStubDriver({
      id: 'agy-stream-json',
      continuationKey: 'agy',
      onPrompt: ({ openIndex, turnIndex, emit }) => {
        if (openIndex === 1 && turnIndex >= 2) {
          return { ok: false, code: 'busy', message: 'A turn is already active' };
        }
        emit({
          kind: 'frame', sessionId: 'conv-nb1', agentPath: [], seq: 1, receivedAt: Date.now(),
          frameType: 'agy/init', native: {}, events: [{ type: 'session_opened', externalSessionId: 'conv-nb1', resumed: openIndex > 1 }],
        });
        emit({
          kind: 'frame', sessionId: 'conv-nb1', agentPath: [], seq: 2, receivedAt: Date.now(),
          frameType: 'agy/result', native: {}, events: [{ type: 'turn_ended', outcome: 'completed', finalText: `ok-${openIndex}` }],
        });
      },
    });
    // Wrap stub.driver.open so open #1's dispose() hangs forever!
    const origOpen = stub.driver.open.bind(stub.driver);
    let opens = 0;
    const hangingDriver: HarnessDriver = {
      ...stub.driver,
      async open(o) {
        opens += 1;
        const myOpen = opens;
        const spi = await origOpen(o);
        if (myOpen === 1) {
          return {
            ...spi,
            get externalSessionId() { return spi.externalSessionId; },
            dispose: () => {
              disposeCallsOnOpen1 += 1;
              return new Promise<void>(() => {}); // hangs forever
            },
          };
        }
        return spi;
      },
    };
    const harnessRegistry = createHarnessDriverRegistry({ includeBuiltins: false, drivers: [{ driver: hangingDriver, aliases: ['agy', 'agy-cli'] }] });
    try {
      await client.connect();
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Root', status: 'idle', model: 'agy-cli/gemini-4-neon', workDir: tmp },
      });
      await client.request({ op: 'inbox.post', message: { targetActorId: 'agent1', senderId: 'user', kind: 'user', payload: { text: 't1' } } });
      const r1 = await runTurnLoop({ dbPath, tracesDir, socketPath: sockPath, actorId: 'agent1', sessionId: 's1', harnessRegistry, workerLifecycle });
      assert.equal(r1.status, 'completed');

      await client.request({ op: 'inbox.post', message: { targetActorId: 'agent1', senderId: 'user', kind: 'user', payload: { text: 't2' } } });
      const t2Start = Date.now();
      const r2 = await runTurnLoop({ dbPath, tracesDir, socketPath: sockPath, actorId: 'agent1', sessionId: 's2', harnessRegistry, workerLifecycle });
      const t2Elapsed = Date.now() - t2Start;
      assert.equal(r2.status, 'completed');
      assert.ok(t2Elapsed < 2_000, `NB1 busy eviction with hung closeProcess must stay bounded, took ${t2Elapsed}ms`);
      assert.equal(disposeCallsOnOpen1, 1, 'NB1 must deduplicate closeProcess after evictSession');
    } finally {
      await workerLifecycle.shutdown();
      await client.close();
      await kernel.stop();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('Pre-aborted input.signal skips spawn when prior === null, and cancelled prompt reports aborted/interrupted (not exitCode=1 failure)', async () => {
    const tmp = makeShortTmpDir('i3571-nb4-');
    const capturePath = path.join(tmp, 'spawns.jsonl');
    const fakeAgy = path.join(tmp, 'fake-agy-nb4.mjs');
    fs.writeFileSync(
      fakeAgy,
      `#!/usr/bin/env node
import fs from 'node:fs';
fs.appendFileSync(${JSON.stringify(capturePath)}, 'spawned\\n');
process.exit(0);
`,
      { mode: 0o755 },
    );

    const driver = new AgyStreamJsonDriver({ bin: process.execPath, baseArgs: [fakeAgy] });
    const spi = await driver.open({ cwd: tmp });
    try {
      const preAborted = new AbortController();
      preAborted.abort('already-cancelled');
      const outcome = await spi.prompt({ inputId: 'pre-aborted-1', text: 'never spawn', signal: preAborted.signal });
      assert.equal(outcome.ok, false);
      assert.equal(outcome.code, 'cancelled');
      assert.equal(fs.existsSync(capturePath), false, 'pre-aborted prompt when prior === null MUST NOT spawn');
    } finally {
      await spi.dispose();
    }

    // Runner path: cancelled prompt rejection with !timedOut sets aborted=true / exitCode=null (interrupted, not failed)
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sockPath = path.join(tmp, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });
    const kernel = await startKernel({
      stateDbPath: dbPath, tracesDir, socketPath: sockPath, idleSweepIntervalMs: 0,
    });
    const client = new KernelClient(sockPath);
    const stub = createPersistentStubDriver({
      id: 'agy-stream-json',
      continuationKey: 'agy',
      onPrompt: () => ({ ok: false, code: 'cancelled', message: 'Prompt aborted' }),
    });
    const harnessRegistry = createHarnessDriverRegistry({ includeBuiltins: false, drivers: [{ driver: stub.driver, aliases: ['agy', 'agy-cli'] }] });
    try {
      await client.connect();
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Root', status: 'idle', model: 'agy-cli/gemini-4-neon', workDir: tmp },
      });
      await client.request({ op: 'inbox.post', message: { targetActorId: 'agent1', senderId: 'user', kind: 'user', payload: { text: 'aborted prompt' } } });
      const res = await runTurnLoop({ dbPath, tracesDir, socketPath: sockPath, actorId: 'agent1', sessionId: 's-nb4', harnessRegistry });
      assert.equal(res.status, 'interrupted', `cancelled prompt must surface as interrupted/aborted, got ${JSON.stringify(res)}`);
    } finally {
      await client.close();
      await kernel.stop();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});


describe('cross-process contention, lease-fenced writeback & dual-channel exactly-once delivery', { concurrency: 4 }, () => {
  const tempDirs: string[] = [];

  function makeSandbox(prefix = 'leaf-i3748-e2e-') {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    const dbPath = path.join(dir, 'state.db');
    const socketPath = path.join(dir, 'kernel.sock');
    const tracesDir = path.join(dir, 'traces');
    const workDir = path.join(dir, 'repo');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });
    return { dir, dbPath, socketPath, tracesDir, workDir };
  }

  after(() => {
    for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('1. independent executor process reads user main-chat + issue messages and delivers exactly once to both channels via real ctx CLI', async () => {
    const { dbPath, socketPath, tracesDir, workDir } = makeSandbox('leaf-i3748-s1-');
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath, tracesDir, groupCommitMs: 2, idleSweepIntervalMs: 0 });
    await server.start();
    const client = new KernelClient(socketPath);
    try {
      await client.connect();
      await client.request({ op: 'actor.upsert', actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle', workDir } });
      await client.request({
        op: 'issue.create',
        issue: { id: 'I3748', num: 3748, title: 'Dual delivery verification', createdBy: 'user', assigneeId: 'agent1' },
      });
      const uMain = await client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: { targetActorId: 'agent1', senderId: 'user', kind: 'user', payload: { text: '主聊验收消息' } },
      });
      const uIssue = await client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'agent1', senderId: 'user', kind: 'issue_say', refId: 'I3748',
          payload: { issueId: 'I3748', text: '工单验收消息', from: 'user' },
        },
      });
      const acq = await client.request<{ ok: true; leaseEpoch: number }>({
        op: 'turn.acquire', actorId: 'agent1', turnId: 'turn-s1-1', leaseTtlMs: 15_000,
      });
      assert.equal(acq.ok, true);

      const proxy = await startRunnerCtxProxy({
        kernelSockPath: socketPath,
        actorId: 'agent1',
        actorKind: 'root',
        executionLease: { turnId: 'turn-s1-1', leaseEpoch: acq.leaseEpoch },
        baseRuntimeEnv: {
          PATH: process.env.PATH ?? '', LEAF_ACTOR_ID: 'agent1', LEAF_STATE_DB: dbPath,
          LEAF_TRACES_DIR: tracesDir, LEAF_TURN_ID: 'turn-s1-1', LEAF_LEASE_EPOCH: String(acq.leaseEpoch),
        },
      });
      try {
        assert.ok(proxy.proxySocketPath);
        assert.equal(proxy.runtimeEnv.LEAF_KERNEL_SOCK, undefined, 'child executor must use proxy, not raw kernel.sock');

        const inboxRes = await runCtxChild(['inbox', '--json'], proxy.runtimeEnv, workDir);
        assert.equal(inboxRes.exitCode, 0, inboxRes.stderr);
        // turn.acquire has already claimed both inputs. Pending must hide them while
        // the executor can still retrieve their exact bodies through inbox history.
        assert.deepEqual(JSON.parse(inboxRes.stdout).queued, []);
        const history = await runCtxChild(['inbox', '--history', '--json'], proxy.runtimeEnv, workDir);
        assert.equal(history.exitCode, 0, history.stderr);
        const { items } = JSON.parse(history.stdout) as {
          items: Array<{ seq: number; kind: string; refId?: string; body: string; drainedAt: number | null }>;
        };
        assert.deepEqual(items.map(({ seq, kind, refId, body, drainedAt }) => [seq, kind, refId, body, drainedAt]), [
          [uIssue.inboxSeq, 'issue_say', 'I3748', '工单验收消息', null],
          [uMain.inboxSeq, 'user', undefined, '主聊验收消息', null],
        ]);

        const mainPost = await runCtxChild(['post', '--to', 'user', '--idempotency-key', 's1-main-1', '主聊精准一次回复', '--json'], proxy.runtimeEnv, workDir);
        assert.equal(mainPost.exitCode, 0, mainPost.stderr);
        const issueSay = await runCtxChild(['issue', 'say', 'I3748', '工单精准一次回复', '--to', 'user', '--needs-reply', '--idempotency-key', 's1-issue-1', '--json'], proxy.runtimeEnv, workDir);
        assert.equal(issueSay.exitCode, 0, issueSay.stderr);
      } finally {
        await proxy.close();
      }

      await client.request({
        op: 'boundary.commit',
        boundary: {
          actorId: 'agent1', turnId: 'turn-s1-1', leaseEpoch: acq.leaseEpoch,
          drainedInboxSeqs: [uMain.inboxSeq, uIssue.inboxSeq],
          messages: [{ id: 'asst-s1-1', role: 'assistant', kind: 'assistant', summary: 'dual delivered' }],
        },
      });
      await client.request({ op: 'turn.release', actorId: 'agent1', turnId: 'turn-s1-1', leaseEpoch: acq.leaseEpoch });

      const mainRows = db.raw.prepare(`SELECT payload FROM inbox WHERE target_actor_id = 'user' AND kind = 'message'`).all() as Array<{ payload: string }>;
      assert.equal(mainRows.length, 1);
      assert.equal((JSON.parse(mainRows[0]!.payload) as { body?: string }).body, '主聊精准一次回复');
      assert.equal(db.raw.prepare(`SELECT seq FROM inbox WHERE target_actor_id = 'user' AND kind = 'issue_say' AND ref_id = 'I3748'`).all().length, 1);

      const agentReplies = queryIssueDetail(db.raw, 'I3748', 20)!.replies.filter((r) => r.from === 'agent1');
      assert.equal(agentReplies.length, 1);
      assert.equal(agentReplies[0]!.text, '工单精准一次回复');

      const rail = queryOwnerLeftRail(db.raw);
      assert.equal(rail.pending.length, 1);
      assert.equal(rail.pending[0]!.openRequests.length, 1);
      assert.equal(rail.pending[0]!.openRequests[0]!.requestRef, 'Q1');
    } finally {
      await client.close().catch(() => {});
      await server.close().catch(() => {});
      db.close();
    }
  });

  it('2. cross-process lease contention rejects late stale executor writebacks on both channels while new executor delivers exactly once with idempotent replay', async () => {
    const { dbPath, socketPath, tracesDir, workDir } = makeSandbox('leaf-i3748-s2-');
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath, tracesDir, disableTimers: true, groupCommitMs: 2, defaultTurnLeaseTtlMs: 60_000 });
    const tracker = (server as unknown as { inflightTracker: { handleExpiredTurnLeases: () => void } }).inflightTracker;
    const origHandleExpired = tracker.handleExpiredTurnLeases.bind(tracker);
    tracker.handleExpiredTurnLeases = () => {};
    await server.start();

    const client1 = new KernelClient(socketPath);
    const client2 = new KernelClient(socketPath);
    const c1Interrupts: Array<{ turnId?: string; reason?: string }> = [];
    client1.onNotify((n) => { if (n.event === 'interrupt') c1Interrupts.push({ turnId: n.turnId, reason: n.reason }); });

    try {
      await client1.connect();
      await client2.connect();
      await client1.request({ op: 'actor.upsert', actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle', workDir } });
      await client1.request({ op: 'issue.create', issue: { id: 'I3748', num: 3748, title: 'Contention test', createdBy: 'user', assigneeId: 'agent1' } });
      await client1.request({ op: 'inbox.post', message: { targetActorId: 'agent1', senderId: 'user', kind: 'user', payload: { text: '主聊争用消息' } } });

      const acq1 = await client1.request<{ ok: true; leaseEpoch: number }>({
        op: 'turn.acquire', actorId: 'agent1', turnId: 'turn-p1', leaseTtlMs: 45, maxAttempts: 3,
      });
      assert.equal(acq1.ok, true);
      const proxy1 = await startRunnerCtxProxy({
        kernelSockPath: socketPath, actorId: 'agent1', actorKind: 'root',
        executionLease: { turnId: 'turn-p1', leaseEpoch: acq1.leaseEpoch },
        baseRuntimeEnv: { PATH: process.env.PATH ?? '', LEAF_ACTOR_ID: 'agent1', LEAF_STATE_DB: dbPath, LEAF_TRACES_DIR: tracesDir, LEAF_TURN_ID: 'turn-p1', LEAF_LEASE_EPOCH: String(acq1.leaseEpoch) },
      });

      await new Promise((r) => setTimeout(r, 80));
      const acq2 = await client2.request<{ ok: true; leaseEpoch: number; attemptNum: number }>({
        op: 'turn.acquire', actorId: 'agent1', turnId: 'turn-p2', leaseTtlMs: 15_000, maxAttempts: 3,
      });
      assert.equal(acq2.ok, true);
      assert.ok(acq2.leaseEpoch > acq1.leaseEpoch);
      assert.equal(acq2.attemptNum, 2);
      await waitFor(() => c1Interrupts.some((i) => i.turnId === 'turn-p1' && i.reason === 'turn_lease_expired'));

      const proxy2 = await startRunnerCtxProxy({
        kernelSockPath: socketPath, actorId: 'agent1', actorKind: 'root',
        executionLease: { turnId: 'turn-p2', leaseEpoch: acq2.leaseEpoch },
        baseRuntimeEnv: { PATH: process.env.PATH ?? '', LEAF_ACTOR_ID: 'agent1', LEAF_STATE_DB: dbPath, LEAF_TRACES_DIR: tracesDir, LEAF_TURN_ID: 'turn-p2', LEAF_LEASE_EPOCH: String(acq2.leaseEpoch) },
      });

      try {
        // Late stale Process 1 writebacks on both channels + boundary.commit MUST fail with TURN_NOT_OWNED
        const staleMain = await runCtxChild(['post', '--to', 'user', '--idempotency-key', 'p1-stale-main', '旧进程迟到主聊回复'], proxy1.runtimeEnv, workDir);
        assert.notEqual(staleMain.exitCode, 0);
        assert.match(staleMain.stderr, /TURN_NOT_OWNED|not the active lease|lease expired/i);

        const staleIssue = await runCtxChild(['issue', 'say', 'I3748', '旧进程迟到工单回复', '--to', 'user', '--needs-reply', '--idempotency-key', 'p1-stale-issue'], proxy1.runtimeEnv, workDir);
        assert.notEqual(staleIssue.exitCode, 0);
        assert.match(staleIssue.stderr, /TURN_NOT_OWNED|not the active lease|lease expired/i);

        await assert.rejects(
          client1.request({
            op: 'boundary.commit',
            boundary: { actorId: 'agent1', turnId: 'turn-p1', leaseEpoch: acq1.leaseEpoch, messages: [{ id: 'stale-asst', role: 'assistant', kind: 'assistant', summary: 'stale' }] },
          }),
          /TURN_NOT_OWNED|not the active lease/i,
        );

        // New Process 2 delivers to both channels with idempotency keys, then replays after drain
        const p2Main1 = await runCtxChild(['post', '--to', 'user', '--idempotency-key', 'p2-main-once', '新进程接手主聊回复', '--json'], proxy2.runtimeEnv, workDir);
        assert.equal(p2Main1.exitCode, 0, p2Main1.stderr);
        const p2MainSeq = (JSON.parse(p2Main1.stdout) as { posted: { inboxSeq: number } }).posted.inboxSeq;

        const p2Issue1 = await runCtxChild(['issue', 'say', 'I3748', '新进程接手工单回复', '--to', 'user', '--needs-reply', '--idempotency-key', 'p2-issue-once', '--json'], proxy2.runtimeEnv, workDir);
        assert.equal(p2Issue1.exitCode, 0, p2Issue1.stderr);
        const p2IssueDelivered = (JSON.parse(p2Issue1.stdout) as { delivered: Array<{ targetActorId: string; inboxSeq: number }> }).delivered.map((d) => [d.targetActorId, d.inboxSeq]);

        db.raw.prepare(`UPDATE inbox SET drained_at = ? WHERE target_actor_id = 'user'`).run(Date.now());

        const p2MainReplay = await runCtxChild(['post', '--to', 'user', '--idempotency-key', 'p2-main-once', '新进程接手主聊回复', '--json'], proxy2.runtimeEnv, workDir);
        assert.equal(p2MainReplay.exitCode, 0, p2MainReplay.stderr);
        assert.equal((JSON.parse(p2MainReplay.stdout) as { posted: { inboxSeq: number } }).posted.inboxSeq, p2MainSeq);

        const p2IssueReplay = await runCtxChild(['issue', 'say', 'I3748', '新进程接手工单回复', '--to', 'user', '--needs-reply', '--idempotency-key', 'p2-issue-once', '--json'], proxy2.runtimeEnv, workDir);
        assert.equal(p2IssueReplay.exitCode, 0, p2IssueReplay.stderr);
        assert.deepEqual(
          (JSON.parse(p2IssueReplay.stdout) as { delivered: Array<{ targetActorId: string; inboxSeq: number }> }).delivered.map((d) => [d.targetActorId, d.inboxSeq]),
          p2IssueDelivered,
        );

        // Idle retained proxy with cleared executionLease MUST also reject inbox.post fail-closed
        proxy2.proxy!.setExecutionLease(null);
        const idlePost = await runCtxChild(['post', '--to', 'user', '空闲期非法写回'], proxy2.runtimeEnv, workDir);
        assert.notEqual(idlePost.exitCode, 0);
        assert.match(idlePost.stderr, /TURN_NOT_OWNED|no active execution lease/i);
      } finally {
        await proxy1.close();
        await proxy2.close();
      }

      const mainRows = db.raw.prepare(`SELECT payload FROM inbox WHERE target_actor_id = 'user' AND kind = 'message'`).all() as Array<{ payload: string }>;
      assert.equal(mainRows.length, 1);
      assert.equal((JSON.parse(mainRows[0]!.payload) as { body?: string }).body, '新进程接手主聊回复');
      const detail = queryIssueDetail(db.raw, 'I3748', 20)!;
      assert.equal(detail.replies.length, 1);
      assert.equal(detail.replies[0]!.text, '新进程接手工单回复');
      assert.equal(queryOwnerLeftRail(db.raw).pending[0]!.openRequests.length, 1);
    } finally {
      tracker.handleExpiredTurnLeases = origHandleExpired;
      await client1.close().catch(() => {});
      await client2.close().catch(() => {});
      await server.close().catch(() => {});
      db.close();
    }
  });

  it('3. mid-run account switch and model switch deliver cleanly to both main chat and issue without stale session contamination', async () => {
    const { dir, dbPath, socketPath, tracesDir, workDir } = makeSandbox('leaf-i3748-s3-');
    const seedA = path.join(dir, 'seed-acct-a');
    const seedB = path.join(dir, 'seed-acct-b');
    fs.mkdirSync(seedA, { recursive: true });
    fs.mkdirSync(seedB, { recursive: true });

    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath, tracesDir, groupCommitMs: 2 });
    await server.start();
    const client = new BoundaryClient(socketPath);
    const admin = new KernelClient(socketPath);
    const mgr = new PersistentWorkerLifecycleManager();
    const store = new ReadOnlyLocalStore({ dbPath, tracesDir });

    try {
      await client.connect();
      await admin.connect();
      await client.upsertActor({
        id: 'agent1', kind: 'root', name: 'Master', parentId: null, projectId: null,
        model: 'claude/claude-sonnet-4-6', status: 'idle', budgetCents: 500, workDir,
      });
      await admin.request({
        op: 'issue.create',
        issue: { id: 'I3748', num: 3748, title: 'Switch model/account delivery', createdBy: 'user', assigneeId: 'agent1' },
      });

      const writeBoth = async (tag: string, env: Record<string, string>) => {
        assert.ok(env.LEAF_CTX_PROXY_SOCK, `${tag} requires a Runner proxy`);
        assert.equal(env.LEAF_KERNEL_SOCK, undefined);
        assert.equal(env.NODE_TEST_CONTEXT, process.env.NODE_TEST_CONTEXT);
        const rMain = await runCtxChild(['post', '--to', 'user', '--idempotency-key', `${tag}-main`, `${tag}-main`, '--json'], env, workDir);
        assert.equal(rMain.exitCode, 0, `${tag} main post failed: ${rMain.stderr}`);
        const rIssue = await runCtxChild(['issue', 'say', 'I3748', `${tag}-issue`, '--to', 'user', '--idempotency-key', `${tag}-issue`, '--json'], env, workDir);
        assert.equal(rIssue.exitCode, 0, `${tag} issue say failed: ${rIssue.stderr}`);
      };

      const claudeStub = makeWritebackHarnessDriver({
        id: 'stub-claude', continuationKey: 'claude', sessionPrefix: 'claude-sess',
        onTurnWriteback: async (idx, env) => writeBoth(idx === 1 ? 'T1-acctA-claude' : 'T2-acctB-claude', env),
      });
      const codexStub = makeWritebackHarnessDriver({
        id: 'stub-codex', continuationKey: 'codex', sessionPrefix: 'codex-sess',
        onTurnWriteback: async (_idx, env) => writeBoth('T3-codex', env),
      });
      const registry = createHarnessDriverRegistry({
        includeBuiltins: false,
        drivers: [
          { driver: claudeStub.driver, aliases: ['claude', 'claude-cli'] },
          { driver: codexStub.driver, aliases: ['codex', 'codex-cli'] },
        ],
      });

      const runOneTurn = async (turnNum: number, envExtra: NodeJS.ProcessEnv) => {
        const msg = await admin.request<{ inboxSeq: number }>({
          op: 'inbox.post',
          message: { targetActorId: 'agent1', senderId: 'user', kind: 'user', payload: { text: `turn-${turnNum}-input` } },
        });
        const actor = store.actors.get('agent1')!;
        const acq = await client.acquireTurn('agent1', `turn-s3-${turnNum}`);
        assert.equal(acq.ok, true);
        try {
          return await runHarnessTurn('native', {
            actor,
            peekedInbox: [{ seq: msg.inboxSeq, senderId: 'user', kind: 'user', refId: null, payload: { text: `turn-${turnNum}-input` }, createdAt: Date.now() }] as never,
            store, client, tracesDir, sessionId: `sess-s3-${turnNum}`, turnId: `turn-s3-${turnNum}`,
            leaseEpoch: acq.ok ? acq.leaseEpoch : undefined,
            reserveCents: 20, committedSeq: turnNum - 1, sealedCalls: 0, readTraceBodies: {},
            turnAbort: new AbortController(), getInterrupted: () => ({ interrupted: false }),
            live: { emit() {}, emitDelta() {}, flush() {}, getIssueId: () => null, setIssueId() {} } as never,
            harnessRegistry: registry, workerLifecycle: mgr,
            env: {
              PATH: process.env.PATH, HOME: dir, TMPDIR: dir, NODE_TEST_CONTEXT: process.env.NODE_TEST_CONTEXT,
              LEAF_KERNEL_SOCK: socketPath, ...envExtra,
            },
          });
        } finally {
          await client.releaseTurn('agent1', `turn-s3-${turnNum}`, acq.ok ? acq.leaseEpoch : undefined);
        }
      };

      const s1 = await runOneTurn(1, { LEAF_DELEGATE_CLAUDE_ACCOUNTS_JSON: JSON.stringify([{ id: 'acct-a', seedHomeDir: seedA }]) });
      assert.equal(s1.status, 'completed', `Turn 1 failed: ${JSON.stringify(s1)}`);
      assert.equal(claudeStub.openCount, 1);

      const s2 = await runOneTurn(2, { LEAF_DELEGATE_CLAUDE_ACCOUNTS_JSON: JSON.stringify([{ id: 'acct-b', seedHomeDir: seedB }]) });
      assert.equal(s2.status, 'completed', `Turn 2 failed: ${JSON.stringify(s2)}`);
      assert.equal(claudeStub.openCount, 2);
      assert.equal(claudeStub.openCalls[1]?.sessionId, undefined, 'Account B must NOT inherit Account A sessionId');

      await client.upsertActor({
        id: 'agent1', kind: 'root', name: 'Master', parentId: null, projectId: null,
        model: 'codex/gpt-5', status: 'idle', budgetCents: 500, workDir,
      });
      const s3 = await runOneTurn(3, {});
      assert.equal(s3.status, 'completed', `Turn 3 failed: ${JSON.stringify(s3)}`);
      assert.equal(codexStub.openCount, 1);
      assert.equal(codexStub.openCalls[0]?.sessionId, undefined, 'Codex must NOT inherit Claude sessionId');

      const mainBodies = (
        db.raw.prepare(`SELECT payload FROM inbox WHERE target_actor_id = 'user' AND kind = 'message' ORDER BY seq ASC`).all() as Array<{ payload: string }>
      ).map((r) => (JSON.parse(r.payload) as { body?: string }).body);
      assert.deepEqual(mainBodies, ['T1-acctA-claude-main', 'T2-acctB-claude-main', 'T3-codex-main']);
      assert.deepEqual(queryIssueDetail(db.raw, 'I3748', 20)!.replies.map((r) => r.text), ['T1-acctA-claude-issue', 'T2-acctB-claude-issue', 'T3-codex-issue']);
    } finally {
      await mgr.shutdown();
      store.close();
      await client.close().catch(() => {});
      await admin.close().catch(() => {});
      await server.close().catch(() => {});
      db.close();
    }
  });

  it('4. reused WorkerCapabilityProxy (P1 -> null -> P2) rejects stale P1 env writebacks and legacy payload.turnId bypass with TURN_NOT_OWNED while P2 succeeds', async () => {
    const { dbPath, socketPath, tracesDir, workDir } = makeSandbox('leaf-i3748-s4-');
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath, tracesDir, groupCommitMs: 2, idleSweepIntervalMs: 0 });
    await server.start();
    const client = new KernelClient(socketPath);
    try {
      await client.connect();
      await client.request({ op: 'actor.upsert', actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle', workDir } });
      await client.request({
        op: 'issue.create',
        issue: { id: 'I3748', num: 3748, title: 'Reused proxy lease mismatch', createdBy: 'user', assigneeId: 'agent1' },
      });

      const acq1 = await client.request<{ ok: true; leaseEpoch: number }>({
        op: 'turn.acquire', actorId: 'agent1', turnId: 'turn-r1', leaseTtlMs: 15_000,
      });
      assert.equal(acq1.ok, true);

      // Single retained proxy reused across P1 -> idle(null) -> P2
      const sharedProxy = await startRunnerCtxProxy({
        kernelSockPath: socketPath,
        actorId: 'agent1',
        actorKind: 'root',
        executionLease: { turnId: 'turn-r1', leaseEpoch: acq1.leaseEpoch },
        baseRuntimeEnv: { PATH: process.env.PATH ?? '', LEAF_ACTOR_ID: 'agent1', LEAF_STATE_DB: dbPath, LEAF_TRACES_DIR: tracesDir },
      });

      try {
        const p1Env: NodeJS.ProcessEnv = {
          ...sharedProxy.runtimeEnv,
          LEAF_TURN_ID: 'turn-r1',
          LEAF_LEASE_EPOCH: String(acq1.leaseEpoch),
        };

        // Transition P1 -> idle(null) -> release P1 -> acquire P2 -> rebind SAME proxy to P2
        sharedProxy.proxy!.setExecutionLease(null);
        await client.request({ op: 'turn.release', actorId: 'agent1', turnId: 'turn-r1', leaseEpoch: acq1.leaseEpoch });

        const acq2 = await client.request<{ ok: true; leaseEpoch: number }>({
          op: 'turn.acquire', actorId: 'agent1', turnId: 'turn-r2', leaseTtlMs: 15_000,
        });
        assert.equal(acq2.ok, true);
        assert.ok(acq2.leaseEpoch > acq1.leaseEpoch);
        sharedProxy.proxy!.setExecutionLease({ turnId: 'turn-r2', leaseEpoch: acq2.leaseEpoch });

        const p2Env: NodeJS.ProcessEnv = {
          ...sharedProxy.runtimeEnv,
          LEAF_TURN_ID: 'turn-r2',
          LEAF_LEASE_EPOCH: String(acq2.leaseEpoch),
        };

        // A retained proxy must not restamp a stale ctx inbox --take as P2.
        const { inboxSeq } = await client.request<{ inboxSeq: number }>({
          op: 'inbox.post',
          message: { targetActorId: 'agent1', senderId: 'user', kind: 'user', payload: { text: 'P2 task' } },
        });
        const staleTake = await runCtxChild(['inbox', '--take', '--json'], p1Env, workDir);
        assert.notEqual(staleTake.exitCode, 0);
        assert.match(staleTake.stderr, /TURN_NOT_OWNED|no matching execution lease/i);
        const row = db.raw.prepare('SELECT drained_at FROM inbox WHERE seq = ?');
        assert.equal(row.get(inboxSeq)?.drained_at, null);
        const currentTake = await runCtxChild(['inbox', '--take', '--json'], p2Env, workDir);
        assert.equal(currentTake.exitCode, 0, currentTake.stderr);
        assert.equal(typeof row.get(inboxSeq)?.drained_at, 'number');

        // Lingering P1 child process using SAME reused proxy with P1 env MUST be rejected (never restamped as P2!)
        const staleMain = await runCtxChild(['post', '--to', 'user', '--idempotency-key', 'r1-stale-main', 'P1残留主聊脏写'], p1Env, workDir);
        assert.notEqual(staleMain.exitCode, 0, 'stale P1 ctx post over reused proxy MUST fail');
        assert.match(staleMain.stderr, /TURN_NOT_OWNED|does not match active execution lease/i);

        const staleIssue = await runCtxChild(['issue', 'say', 'I3748', 'P1残留工单脏写', '--to', 'user', '--idempotency-key', 'r1-stale-issue'], p1Env, workDir);
        assert.notEqual(staleIssue.exitCode, 0, 'stale P1 ctx issue say over reused proxy MUST fail');
        assert.match(staleIssue.stderr, /TURN_NOT_OWNED|does not match active execution lease/i);

        // Legacy direct inbox.post carrying ONLY payload.turnId='turn-r1' (no top-level turnId/leaseEpoch) MUST also be rejected
        await assert.rejects(
          client.request({
            op: 'inbox.post',
            message: {
              targetActorId: 'user',
              senderId: 'agent1',
              kind: 'message',
              payload: { body: '旧客户端payload.turnId绕过', turnId: 'turn-r1' },
            },
          }),
          /TURN_NOT_OWNED|not the active lease/i,
        );

        // P2 normal writebacks over the same reused proxy MUST succeed cleanly
        const okMain = await runCtxChild(['post', '--to', 'user', '--idempotency-key', 'r2-ok-main', 'P2正常主聊回复', '--json'], p2Env, workDir);
        assert.equal(okMain.exitCode, 0, okMain.stderr);
        const okIssue = await runCtxChild(['issue', 'say', 'I3748', 'P2正常工单回复', '--to', 'user', '--idempotency-key', 'r2-ok-issue', '--json'], p2Env, workDir);
        assert.equal(okIssue.exitCode, 0, okIssue.stderr);
      } finally {
        await sharedProxy.close();
      }

      const mainBodies = (
        db.raw.prepare(`SELECT payload FROM inbox WHERE target_actor_id = 'user' AND kind = 'message'`).all() as Array<{ payload: string }>
      ).map((r) => (JSON.parse(r.payload) as { body?: string }).body);
      assert.deepEqual(mainBodies, ['P2正常主聊回复']);
      assert.deepEqual(queryIssueDetail(db.raw, 'I3748', 20)!.replies.map((r) => r.text), ['P2正常工单回复']);
    } finally {
      await client.close().catch(() => {});
      await server.close().catch(() => {});
      db.close();
    }
  });

  it('persistent agy posts through two leases on one PID and loses write access on takeover', { timeout: 45_000 }, async () => {
    const { dbPath, socketPath, tracesDir, workDir } = makeSandbox('leaf-i4384-');
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath, tracesDir, groupCommitMs: 2, idleSweepIntervalMs: 0 });
    await server.start();
    const client = new KernelClient(socketPath);
    try {
      await client.connect();
      const actorId = 'agent1';
      await client.request({ op: 'actor.upsert', actor: { id: actorId, kind: 'root', name: 'Master', status: 'idle', workDir } });
      async function acquire(turnId: string) {
        await client.request({
          op: 'inbox.post',
          message: { targetActorId: actorId, senderId: 'user', kind: 'user', payload: { text: turnId } },
        });
        const res = await client.request<{ ok: boolean; leaseEpoch: number }>({
          op: 'turn.acquire', actorId, turnId, leaseTtlMs: 30_000,
        });
        assert.equal(res.ok, true);
        return { turnId, leaseEpoch: res.leaseEpoch };
      }
      const first = await acquire('first');
      const proxy = await startRunnerCtxProxy({
        kernelSockPath: socketPath, actorId, actorKind: 'root', executionLease: first,
        baseRuntimeEnv: {
          PATH: process.env.PATH ?? '',
          ...(process.env.NODE_COMPILE_CACHE ? { NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE } : {}),
          ...(process.env.LEAF_TEST_FAST_SQLITE ? { LEAF_TEST_FAST_SQLITE: process.env.LEAF_TEST_FAST_SQLITE } : {}),
          LEAF_ACTOR_ID: actorId, LEAF_STATE_DB: dbPath, LEAF_TRACES_DIR: tracesDir,
          LEAF_TURN_ID: first.turnId, LEAF_LEASE_EPOCH: String(first.leaseEpoch),
        },
      });
      try {
        const mock = path.join(workDir, 'agy.mjs');
        fs.writeFileSync(mock, `
          import { spawnSync } from 'node:child_process';
          import { createInterface } from 'node:readline';
          const emit = frame => console.log(JSON.stringify(frame));
          let n = 0;
          for await (const line of createInterface({ input: process.stdin })) {
            if (!line.trim()) continue;
            if (++n === 1) emit({ event: 'init', conversation_id: 'session' });
            emit({ event: 'step_update', step_update: { step_type: 'user_input', state: 'DONE' } });
            const { status, stderr } = spawnSync(process.execPath,
              [${JSON.stringify(CTX_CLI_ENTRY)}, 'post', '--to', 'user', 'post-' + n],
              { encoding: 'utf8', timeout: 10000 });
            const response = status === 0 ? 'posted' : 'failed ' + stderr;
            emit({ event: 'result', result: { conversation_id: 'session', response } });
          }
        `);
        const driver = new AgyStreamJsonDriver({ bin: process.execPath, baseArgs: [mock] });
        const spi = await driver.open({
          cwd: workDir,
          env: { ...proxy.runtimeEnv, LEAF_KERNEL_SOCK: '', LEAF_KERNEL_SOCKET: '' },
          homeIsolation: { mode: 'inherit' },
        });
        const session = createHarnessSession(spi, { cwd: workDir });
        async function post(inputId: string) {
          const result = Promise.withResolvers<string>();
          const unsubscribe = session.events((ev) => {
            if (ev.type === 'turn_ended') result.resolve(ev.finalText ?? '');
          }, { afterSeq: session.status().seq });
          try {
            assert.ok((await session.prompt({ inputId, text: inputId })).ok);
            return await result.promise;
          } finally {
            unsubscribe();
          }
        }
        try {
          assert.equal(await post('first'), 'posted');
          const pid = session.pid;
          assert.ok(pid);
          proxy.proxy!.setExecutionLease(null);
          await client.request({ op: 'turn.release', actorId, ...first });
          const second = await acquire('second');
          proxy.proxy!.setExecutionLease(second);
          assert.equal(await post('second'), 'posted');
          assert.equal(session.pid, pid);

          // The old proxy still believes it owns the second lease. The kernel must fence it.
          await client.request({ op: 'turn.release', actorId, ...second });
          const third = await acquire('replacement');
          assert.ok(third.leaseEpoch > second.leaseEpoch);
          assert.match(await post('late'), /failed .*not the active lease/is);
          assert.equal(session.pid, pid);
          proxy.proxy!.setExecutionLease(null);
          assert.match(await post('idle'), /failed .*no active execution lease/is);
          const rows = db.raw.prepare("SELECT payload FROM inbox WHERE target_actor_id = 'user' AND kind = 'message' ORDER BY seq").all();
          assert.deepEqual(rows.map(row => JSON.parse(String(row.payload)).body), ['post-1', 'post-2']);
        } finally {
          await session.dispose();
        }
      } finally {
        await proxy.close();
      }
    } finally {
      await client.close().catch(() => {});
      await server.close();
      db.close();
    }
  });
});


describe('Runner silent-swallow guards, credential refresh, and warm handle poisoning eviction', () => {
  it('Issue 2: ensurePersistentActorHome refreshes updated seed credentials after re-login while preserving actor files', async () => {
    const tmp = makeTmpDir('leaf-i3752-cred-refresh-');
    const seedDir = path.join(tmp, 'seed-home');
    const dbPath = path.join(tmp, 'state.db');
    try {
      fs.mkdirSync(path.join(seedDir, '.gemini', 'antigravity-cli'), { recursive: true });
      fs.mkdirSync(path.join(seedDir, '.codex'), { recursive: true });
      fs.writeFileSync(path.join(seedDir, '.gemini', 'oauth_creds.json'), '{"access_token":"expired-v1"}');
      fs.writeFileSync(path.join(seedDir, '.codex', 'auth.json'), '{"tokens":{"access_token":"expired-v1"}}');
      fs.writeFileSync(path.join(seedDir, '.gemini', 'antigravity-cli', 'settings.json'), '{"theme":"default"}');

      const home1 = await ensurePersistentActorHome({
        seedHomeDir: seedDir,
        slotId: 'slot-1',
        actorId: 'agent1',
        dbPath,
        engine: 'agy',
        baseEnv: {},
      });
      assert.equal(fs.readFileSync(path.join(home1, '.gemini', 'oauth_creds.json'), 'utf8'), '{"access_token":"expired-v1"}');
      // Actor customizes non-credential file
      fs.writeFileSync(path.join(home1, '.gemini', 'antigravity-cli', 'settings.json'), '{"theme":"actor-custom"}');

      // Operator re-logs in slot -> seed credentials updated
      fs.writeFileSync(path.join(seedDir, '.gemini', 'oauth_creds.json'), '{"access_token":"fresh-v2"}');
      fs.writeFileSync(path.join(seedDir, '.codex', 'auth.json'), '{"tokens":{"access_token":"fresh-v2"}}');

      const home2 = await ensurePersistentActorHome({
        seedHomeDir: seedDir,
        slotId: 'slot-1',
        actorId: 'agent1',
        dbPath,
        engine: 'agy',
        baseEnv: {},
      });
      assert.equal(home2, home1);
      assert.equal(
        fs.readFileSync(path.join(home2, '.gemini', 'oauth_creds.json'), 'utf8'),
        '{"access_token":"fresh-v2"}',
        'native persistent HOME MUST refresh updated oauth_creds.json after re-login',
      );
      assert.equal(
        fs.readFileSync(path.join(home2, '.codex', 'auth.json'), 'utf8'),
        '{"tokens":{"access_token":"fresh-v2"}}',
        'native persistent HOME MUST refresh updated auth.json after re-login',
      );
      assert.equal(
        fs.readFileSync(path.join(home2, '.gemini', 'antigravity-cli', 'settings.json'), 'utf8'),
        '{"theme":"actor-custom"}',
        'non-credential actor files MUST remain untouched',
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('Issue 3: executeNativeMode & runDirectHarnessDelegateAttempt evict and close failed/timed-out/aborted warm handles', async () => {
    const { dir: tmp, store, cleanup } = createTestStore('leaf-i3752-warm-evict-');
    try {
      // 3a. Native warm handle fails (turn_ended outcome='failed' while process stays alive) -> MUST evict & close!
      {
        const stub = createSessionFixture({
          driverId: 'stub-cli',
          onPrompt({ inputId, emit, nextSeq }) {
            queueMicrotask(() => {
              emit({
                kind: 'frame', sessionId: 'sess-stub-1', agentPath: [], seq: nextSeq(), receivedAt: Date.now(),
                frameType: 'oar/turn_started', native: {}, events: [{ type: 'turn_started', inputId }],
              });
              emit({
                kind: 'frame', sessionId: 'sess-stub-1', agentPath: [], seq: nextSeq(), receivedAt: Date.now(),
                frameType: 'oar/turn_ended', native: {},
                events: [{ type: 'turn_ended', outcome: 'failed', failure: { kind: 'provider', retryable: true, message: '502 poisoned' } }],
              });
            });
            return { ok: true };
          },
        });
        const driver = makeStubDriver('stub-cli', async () => { throw new Error('expected existing warm handle'); });
        const reg = createHarnessDriverRegistry();
        reg.register(driver);
        const sec = resolveHeadlessOpenSecurity(driver, { env: {} });
        const sess = createHarnessSession(stub.spi, { cwd: tmp });
        let closeCalls = 0;
        const warmHandle: PersistentCliSessionHandle = {
          persistedSessionWatermark: readPersistedSessionWatermark(store, 'w-nat-fail', { requirePersistedDb: true }).watermark,
          driverId: 'stub-cli', continuationKey: 'stub-cli', runtimeId: null, worktreeRoot: tmp,
          model: null, effort: null, sandboxMode: sec.sandboxMode, permissionMode: sec.permissionMode,
          compactBoundary: null, hasRootToken: false, rootTokenExpiresAtMs: null,
          supportsPerTurnEnv: true, emitsTurnStarted: true, session: sess,
          isExited: () => false,
          abortTurn: async () => {},
          closeProcess: async () => { closeCalls += 1; await sess.dispose(); },
        };
        const lifecycle = new PersistentWorkerLifecycleManager();
        lifecycle.attachSessionHandle('w-nat-fail', warmHandle);

        const out = await executeNativeMode({
          params: {
            reserveCents: 0, committedSeq: 0, sealedCalls: 0, readTraceBodies: {},
            actor: { id: 'w-nat-fail', kind: 'worker', name: 'w', parentId: 'agent1', projectId: null, status: 'running', model: 'stub-cli/m', workDir: tmp, budgetCents: -1, spentCents: 0, updatedAt: 0 },
            peekedInbox: [],
            store,
            client: new BoundaryClient(''),
            tracesDir: tmp,
            sessionId: 's-1',
            turnId: 't-nat-fail',
            turnAbort: new AbortController(),
            getInterrupted: () => ({ interrupted: false }),
            live: new LiveEventPublisher(new BoundaryClient('unused'), 'w-nat-fail', 't-nat-fail'),
            harnessRegistry: reg,
          },
          rawCli: 'stub-cli', driverId: 'stub-cli', workerLifecycle: lifecycle, cwd: tmp, env: {},
          localRuntime: null, resolvedModelRaw: 'stub-cli/m', prompt: 'fail me', buildFreshNativePrompt: () => 'fail me',
          timeoutMs: 3_000, watchdog: makeFakeWatchdog(),
          stepInterrupt: createStepBoundaryInterruptController(1_000, () => {}),
          toolKeys: createActiveToolKeyTracker(), stepCollector: createTurnStepCollector(),
          toolNameByCallId: new Map(), watchdogTimedOutReason: () => null,
        });
        assert.equal(out.exitCode, 1);
        assert.match(out.diagText, /502 poisoned/);
        assert.equal(lifecycle.getLiveSessionHandle('w-nat-fail'), null, 'failed native warm handle MUST be evicted from workerLifecycle');
        assert.ok(closeCalls >= 1, 'failed native warm handle MUST be closed');
      }

      // 3b. Upstream cancelled without local abort MUST NOT masquerade as local abort and MUST evict warm handle
      {
        const stub = createSessionFixture({
          driverId: 'stub-cli',
          onPrompt({ inputId, emit, nextSeq }) {
            queueMicrotask(() => {
              emit({
                kind: 'frame', sessionId: 'sess-stub-1', agentPath: [], seq: nextSeq(), receivedAt: Date.now(),
                frameType: 'oar/turn_started', native: {}, events: [{ type: 'turn_started', inputId }],
              });
              emit({
                kind: 'frame', sessionId: 'sess-stub-1', agentPath: [], seq: nextSeq(), receivedAt: Date.now(),
                frameType: 'oar/turn_ended', native: {},
                events: [{ type: 'turn_ended', outcome: 'cancelled', failure: { kind: 'cancelled', retryable: false, message: 'gRPC context canceled by upstream' } }],
              });
            });
            return { ok: true };
          },
        });
        const driver = makeStubDriver('stub-cli', async () => stub.spi);
        const reg = createHarnessDriverRegistry();
        reg.register(driver);
        const lifecycle = new PersistentWorkerLifecycleManager();

        const out = await executeNativeMode({
          params: {
            reserveCents: 0, committedSeq: 0, sealedCalls: 0, readTraceBodies: {},
            actor: { id: 'w-up-cancel', kind: 'worker', name: 'w', parentId: 'agent1', projectId: null, status: 'running', model: 'stub-cli/m', workDir: tmp, budgetCents: -1, spentCents: 0, updatedAt: 0 },
            peekedInbox: [],
            store,
            client: new BoundaryClient(''),
            tracesDir: tmp,
            sessionId: 's-2',
            turnId: 't-up-cancel',
            turnAbort: new AbortController(), // NOT locally aborted!
            getInterrupted: () => ({ interrupted: false }),
            live: new LiveEventPublisher(new BoundaryClient('unused'), 'w-up-cancel', 't-up-cancel'),
            harnessRegistry: reg,
          },
          rawCli: 'stub-cli', driverId: 'stub-cli', workerLifecycle: lifecycle, cwd: tmp, env: {},
          localRuntime: null, resolvedModelRaw: 'stub-cli/m', prompt: 'upstream cancel', buildFreshNativePrompt: () => 'upstream cancel',
          timeoutMs: 3_000, watchdog: makeFakeWatchdog(),
          stepInterrupt: createStepBoundaryInterruptController(1_000, () => {}),
          toolKeys: createActiveToolKeyTracker(), stepCollector: createTurnStepCollector(),
          toolNameByCallId: new Map(), watchdogTimedOutReason: () => null,
        });
        assert.equal(out.aborted, false, 'upstream cancelled without local abort MUST NOT masquerade as local abort');
        assert.equal(out.exitCode, 1, 'upstream cancelled without local abort MUST produce non-zero exitCode');
        assert.match(out.diagText, /context canceled/i, 'upstream failure reason MUST be preserved');
        assert.equal(lifecycle.getLiveSessionHandle('w-up-cancel'), null, 'upstream-cancelled session MUST NOT be retained');
      }

      // 3c. Direct delegate warm handle fails -> MUST NOT be retained
      {
        const stub = createSessionFixture({
          driverId: 'stub-cli',
          onPrompt({ inputId, emit, nextSeq }) {
            queueMicrotask(() => {
              emit({
                kind: 'frame', sessionId: 'sess-stub-1', agentPath: [], seq: nextSeq(), receivedAt: Date.now(),
                frameType: 'oar/turn_started', native: {}, events: [{ type: 'turn_started', inputId }],
              });
              emit({
                kind: 'frame', sessionId: 'sess-stub-1', agentPath: [], seq: nextSeq(), receivedAt: Date.now(),
                frameType: 'oar/turn_ended', native: {},
                events: [{ type: 'turn_ended', outcome: 'failed', failure: { kind: 'provider', retryable: true, message: 'direct delegate 500' } }],
              });
            });
            return { ok: true };
          },
        });
        const driver = makeStubDriver('stub-cli', async () => { throw new Error('expected existing warm handle'); });
        const reg = createHarnessDriverRegistry();
        reg.register(driver);
        const sess = createHarnessSession(stub.spi, { cwd: tmp });
        let closeCalls = 0;
        const warmHandle: PersistentCliSessionHandle = {
          persistedSessionWatermark: readPersistedSessionWatermark(store, 'w-del-fail', { requirePersistedDb: true }).watermark,
          driverId: 'stub-cli', continuationKey: 'stub-cli', runtimeId: null, worktreeRoot: tmp,
          supportsPerTurnEnv: true, emitsTurnStarted: true, session: sess,
          isExited: () => false,
          abortTurn: async () => {},
          closeProcess: async () => { closeCalls += 1; await sess.dispose(); },
        };
        const lifecycle = new PersistentWorkerLifecycleManager();
        lifecycle.attachSessionHandle('w-del-fail', warmHandle);

        const out = await runDirectHarnessDelegateAttempt({
          params: {
            reserveCents: 0, committedSeq: 0, sealedCalls: 0, readTraceBodies: {},
            actor: { id: 'w-del-fail', kind: 'worker', name: 'w', parentId: 'agent1', projectId: null, status: 'running', model: 'delegate:stub-cli', workDir: tmp, budgetCents: -1, spentCents: 0, updatedAt: 0 },
            peekedInbox: [],
            store,
            client: new BoundaryClient(''),
            tracesDir: tmp,
            sessionId: 's-3',
            turnId: 't-del-fail',
            turnAbort: new AbortController(),
            getInterrupted: () => ({ interrupted: false }),
            live: new LiveEventPublisher(new BoundaryClient('unused'), 'w-del-fail', 't-del-fail'),
            harnessRegistry: reg,
          },
          rawCli: 'stub-cli', effectiveSandboxMode: 'workspace_write',
          workerLifecycle: lifecycle, reusableWarmHandle: warmHandle,
          wtInfo: { worktreeRoot: tmp, delegateCwd: tmp },
          env: {}, runtimeEnv: {}, localRuntime: null, hasRootToken: false, rootTokenExpiresAtMs: null,
          resumeSid: null, attemptPrompt: 'fail direct', attemptStartedAt: Date.now(),
          watchdog: makeFakeWatchdog(), watchdogTimedOutReason: () => null,
          registry: { resolve: () => driver },
          resolveSecurity: () => ({ sandboxMode: 'workspace_write', permissionMode: 'auto' }),
          onDelegateEvent: () => {},
        });
        assert.equal(out.result.exitCode, 1);
        assert.match(out.result.stderr ?? '', /direct delegate 500/);
        assert.equal(out.retainedSessionHandle, null, 'failed direct delegate session MUST NOT be returned as retainedSessionHandle');
        assert.equal(lifecycle.getLiveSessionHandle('w-del-fail'), null, 'failed direct delegate session MUST be evicted from workerLifecycle');
        assert.ok(closeCalls >= 1, 'failed direct delegate warm handle MUST be closed');
      }

      // 3d. Stage-2 cooperative step_boundary interrupt via stepInterrupt (without getInterrupted().reason) retains healthy warm handle
      {
        const turnAbort = new AbortController();
        const stepInterrupt = createStepBoundaryInterruptController(1_000, (reason) => {
          if (!turnAbort.signal.aborted) turnAbort.abort(reason);
        });
        let activeInputId = '';
        let emitRef: ((rec: RawRecord) => void) | null = null;
        let nextSeqRef: (() => number) | null = null;
        let ended = false;
        const stub = createSessionFixture({
          driverId: 'stub-cli',
          onPrompt({ inputId, emit, nextSeq }) {
            activeInputId = inputId;
            emitRef = emit;
            nextSeqRef = nextSeq;
            ended = false;
            queueMicrotask(() => {
              emit({
                kind: 'frame', sessionId: 'sess-stub-1', agentPath: [], seq: nextSeq(), receivedAt: Date.now(),
                frameType: 'oar/turn_started', native: {}, events: [{ type: 'turn_started', inputId }],
              });
              emit({
                kind: 'frame', sessionId: 'sess-stub-1', agentPath: [], seq: nextSeq(), receivedAt: Date.now(),
                frameType: 'oar/tool_start', native: {}, events: [{ type: 'tool_started', callId: 'c-step-1', toolName: 'read_file' }],
              });
              // Simulate runner-loop applyInterrupt('user_input_interrupt', 'step_boundary'):
              // only stepInterrupt receives the reason; getInterrupted() stays { interrupted: false }.
              stepInterrupt.requestInterrupt('user_input_interrupt');
              emit({
                kind: 'frame', sessionId: 'sess-stub-1', agentPath: [], seq: nextSeq(), receivedAt: Date.now(),
                frameType: 'oar/tool_end', native: {}, events: [{ type: 'tool_ended', callId: 'c-step-1', toolName: 'read_file', output: { raw: 'ok' } }],
              });
            });
            return { ok: true };
          },
        });
        const wrappedSpi: HarnessSessionSpi = {
          ...stub.spi,
          async abort() {
            if (!ended && emitRef && nextSeqRef) {
              ended = true;
              emitRef({
                kind: 'frame', sessionId: 'sess-stub-1', agentPath: [], seq: nextSeqRef(), receivedAt: Date.now(),
                frameType: 'oar/turn_ended', native: {},
                events: [{ type: 'turn_ended', outcome: 'cancelled', inputId: activeInputId } as never],
              });
            }
            return { ok: true, requestId: 'abort' };
          },
        };
        const driver = makeStubDriver('stub-cli', async () => wrappedSpi);
        const reg = createHarnessDriverRegistry();
        reg.register(driver);
        const sec = resolveHeadlessOpenSecurity(driver, { env: {} });
        const sess = createHarnessSession(wrappedSpi, { cwd: tmp });
        let closeCalls = 0;
        const warmHandle: PersistentCliSessionHandle = {
          persistedSessionWatermark: readPersistedSessionWatermark(store, 'w-nat-step-int', { requirePersistedDb: true }).watermark,
          driverId: 'stub-cli', continuationKey: 'stub-cli', runtimeId: null, worktreeRoot: tmp,
          model: null, effort: null, sandboxMode: sec.sandboxMode, permissionMode: sec.permissionMode,
          compactBoundary: null, hasRootToken: false, rootTokenExpiresAtMs: null,
          supportsPerTurnEnv: true, emitsTurnStarted: true, session: sess,
          isExited: () => false,
          abortTurn: async () => {},
          closeProcess: async () => { closeCalls += 1; await sess.dispose(); },
        };
        const lifecycle = new PersistentWorkerLifecycleManager();
        lifecycle.attachSessionHandle('w-nat-step-int', warmHandle);

        const out = await executeNativeMode({
          params: {
            reserveCents: 0, committedSeq: 0, sealedCalls: 0, readTraceBodies: {},
            actor: { id: 'w-nat-step-int', kind: 'worker', name: 'w', parentId: 'agent1', projectId: null, status: 'running', model: 'stub-cli/m', workDir: tmp, budgetCents: -1, spentCents: 0, updatedAt: 0 },
            peekedInbox: [],
            store,
            client: new BoundaryClient(''),
            tracesDir: tmp,
            sessionId: 's-4',
            turnId: 't-nat-step-int',
            turnAbort,
            getInterrupted: () => ({ interrupted: false }),
            live: new LiveEventPublisher(new BoundaryClient('unused'), 'w-nat-step-int', 't-nat-step-int'),
            harnessRegistry: reg,
          },
          rawCli: 'stub-cli', driverId: 'stub-cli', workerLifecycle: lifecycle, cwd: tmp, env: {},
          localRuntime: null, resolvedModelRaw: 'stub-cli/m', prompt: 'preempt at step boundary', buildFreshNativePrompt: () => 'preempt at step boundary',
          timeoutMs: 3_000, watchdog: makeFakeWatchdog(),
          stepInterrupt,
          toolKeys: createActiveToolKeyTracker(), stepCollector: createTurnStepCollector(),
          toolNameByCallId: new Map(), watchdogTimedOutReason: () => null,
        });
        assert.equal(stepInterrupt.wasTriggered(), true);
        assert.equal(stepInterrupt.getReason(), 'user_input_interrupt');
        assert.equal(out.aborted, true);
        assert.equal(out.exitCode, null);
        assert.equal(
          lifecycle.getLiveSessionHandle('w-nat-step-int'),
          warmHandle,
          'healthy warm handle MUST be retained on cooperative Stage-2 step_boundary interrupt',
        );
        assert.equal(closeCalls, 0, 'retained warm handle MUST NOT be closed');
        await sess.dispose();
      }
    } finally {
      cleanup();
    }
  });

  it('Root zero-delivery clean exit triggers observable guardrail (Harness + API)', async () => {
    const tmp = makeTmpDir('leaf-i3752-root-guards-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const socketPath = path.join(tmp, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const kernel = await startKernel({
      stateDbPath: dbPath,
      tracesDir,
      socketPath,
      groupCommitMs: 1,
      idleSweepIntervalMs: 0,
    });
    const admin = new KernelClient(socketPath);
    let store: ReadOnlyLocalStore | null = null;
    const boundary = new BoundaryClient(socketPath);

    try {
      store = new ReadOnlyLocalStore({ dbPath, tracesDir });
      await admin.connect();
      await boundary.connect();
      await admin.request({
        op: 'actor.upsert',
        actor: { id: 'root', kind: 'root', name: 'Master', status: 'idle', model: 'agy-cli/test', workDir: tmp },
      });

      const db = openKernelDb(dbPath);
      try {
        // 1b. Harness mode: root handles Owner message, exits cleanly (exitCode=0) with ZERO outbound delivery -> MUST emit zero-delivery guardrail alert to 'user'
        const silentDriver = makeStubDriver('agy-stream-json', async () => {
          const { spi } = createSessionFixture({
            driverId: 'agy-stream-json',
            externalSessionId: 'sess-silent-1',
            onPrompt({ inputId, emit, nextSeq }) {
              queueMicrotask(() => {
                emit({
                  kind: 'frame', sessionId: 'sess-silent-1', agentPath: [], seq: nextSeq(), receivedAt: Date.now(),
                  frameType: 'agy/turn_started', native: {}, events: [{ type: 'turn_started', inputId }],
                });
                emit({
                  kind: 'frame', sessionId: 'sess-silent-1', agentPath: [], seq: nextSeq(), receivedAt: Date.now(),
                  frameType: 'agy/tool_start', native: {}, events: [{ type: 'tool_started', callId: 'c1', toolName: 'bash', input: { raw: { command: 'ctx post --to user' } } }],
                });
                emit({
                  kind: 'frame', sessionId: 'sess-silent-1', agentPath: [], seq: nextSeq(), receivedAt: Date.now(),
                  frameType: 'agy/tool_end', native: {}, events: [{ type: 'tool_ended', callId: 'c1', toolName: 'bash', output: { raw: 'ctx post failed', isError: true } }],
                });
                emit({
                  kind: 'frame', sessionId: 'sess-silent-1', agentPath: [], seq: nextSeq(), receivedAt: Date.now(),
                  frameType: 'agy/result', native: {},
                  events: [{ type: 'turn_ended', outcome: 'completed', finalText: 'I tried to reply but forgot ctx post' }],
                });
              });
              return { ok: true };
            },
          });
          return spi;
        });
        const silentReg = new HarnessDriverRegistry();
        silentReg.register(silentDriver);

        await admin.request({
          op: 'inbox.post',
          message: { targetActorId: 'root', senderId: 'user', kind: 'user', readUrgency: 'now', payload: { text: 'Please reply to me' } },
        });
        const silentSummary = await runTurnLoop({
          actorId: 'root',
          sessionId: 'sess-i3752-silent-harness',
          dbPath,
          tracesDir,
          socketPath,
          existingStore: store, existingClient: boundary,
          harnessRegistry: silentReg,
          env: { ...process.env, HOME: tmp },
        });
        assert.equal(silentSummary.status, 'completed');

        const zeroHarnessAlerts = db.raw
          .prepare(`SELECT kind, sender_id, payload FROM inbox WHERE target_actor_id = 'user' AND payload LIKE '%turn.zero_delivery_guard%'`)
          .all() as Array<{ kind: string; sender_id: string; payload: string }>;
        assert.equal(zeroHarnessAlerts.length, 1, 'root clean-exit with zero delivery on Owner message MUST emit zero-delivery guardrail alert');
        const harnessAlertPayload = JSON.parse(zeroHarnessAlerts[0]!.payload) as { zeroDeliveryGuard?: boolean; toolErrorCount?: number; text?: string };
        assert.equal(harnessAlertPayload.zeroDeliveryGuard, true);
        assert.equal(harnessAlertPayload.toolErrorCount, 1);
        const harnessAlertText = String(harnessAlertPayload.text ?? '');
        assert.match(harnessAlertText, /未能正常发出回复/);
        assert.equal(harnessAlertText.includes('ALERT:'), false);
        assert.equal(harnessAlertText.includes('zero-delivery guard'), false);
        assert.equal(harnessAlertText.includes('Unposted turn output:'), false);
        assert.equal(harnessAlertText.includes('(root)'), false);

        // 1c. API mode (runner-loop.ts): root handles Owner message, finishes cleanly with ZERO outbound delivery -> MUST emit zero-delivery guardrail alert!
        await admin.request({
          op: 'actor.upsert',
          actor: { id: 'root-api', kind: 'root', name: 'MasterAPI', status: 'idle', model: 'api:openai/gpt-4o', workDir: tmp },
        });
        await admin.request({
          op: 'inbox.post',
          message: { targetActorId: 'root-api', senderId: 'user', kind: 'user', readUrgency: 'now', payload: { text: 'API owner message' } },
        });
        const fakeApiProvider: ModelProvider = {
          kind: 'mock',
          async generate() {
            return {
              text: 'API answer forgotten to be posted via tool',
              stopReason: 'stop', toolCalls: [],
              usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120, costCents: 1 },
            };
          },
        };
        const apiSummary = await runFixtureTurn({
          actorId: 'root-api',
          sessionId: 'sess-i3752-silent-api',
          dbPath,
          tracesDir,
          socketPath,
          existingStore: store, existingClient: boundary,
          provider: fakeApiProvider,
          env: { ...process.env, HOME: tmp },
        });
        assert.equal(apiSummary.status, 'completed', `unexpected apiSummary: ${JSON.stringify(apiSummary)}`);

        const apiZeroAlerts = db.raw
          .prepare(`SELECT kind, sender_id, payload FROM inbox WHERE target_actor_id = 'user' AND sender_id = 'root-api' AND payload LIKE '%turn.zero_delivery_guard%'`)
          .all() as Array<{ kind: string; sender_id: string; payload: string }>;
        assert.equal(apiZeroAlerts.length, 0, 'I5104: API-mode root clean-exit miss MUST NOT leak system alert to user');
        const apiDeliveryHints = db.raw
          .prepare(`SELECT kind, read_urgency, payload FROM inbox WHERE target_actor_id = 'root-api' AND kind = 'delivery_hint' AND drained_at IS NULL`)
          .all() as Array<{ kind: string; read_urgency: string; payload: string }>;
        assert.equal(apiDeliveryHints.length, 1, 'API-mode root clean-exit miss MUST emit waking delivery_hint to model');
        assert.equal(apiDeliveryHints[0]!.read_urgency, 'now');
        assert.match(apiDeliveryHints[0]!.payload, /ctx post --to user/);
        assert.equal(apiDeliveryHints[0]!.payload.includes('API answer forgotten to be posted via tool'), false);

        // 1d. Positive control: API-mode root DOES reply via outboundInbox -> drains delivery_hint & emits zero alerts!
        await admin.request({
          op: 'inbox.post',
          message: { targetActorId: 'root-api', senderId: 'user', kind: 'user', readUrgency: 'now', payload: { text: 'API owner message with reply' } },
        });
        let apiStep = 0;
        const replyingApiProvider: ModelProvider = {
          kind: 'mock',
          async generate() {
            apiStep += 1;
            if (apiStep === 1) {
              return {
                text: '',
                stopReason: 'tool_calls', toolCalls: [{ callId: 'tc-reply', tool: 'post_message', args: { to: 'user', text: 'Real reply' } }],
                usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120, costCents: 1 },
              };
            }
            return {
              text: 'done', stopReason: 'stop',
              toolCalls: [],
              usage: { inputTokens: 100, outputTokens: 10, totalTokens: 110, costCents: 1 },
            };
          },
        };
        await runFixtureTurn({
          actorId: 'root-api',
          sessionId: 'sess-i3752-replied-api',
          dbPath,
          tracesDir,
          socketPath,
          existingStore: store,
          existingClient: boundary,
          provider: replyingApiProvider,
          toolExecutor: {
            async executeCall(_batch, tc) {
              return {
                record: { id: tc.callId, assistantId: _batch.assistantId, callId: tc.callId, tool: tc.tool, text: 'sent', isError: false,
                  meta: { assistantId: _batch.assistantId, callId: tc.callId, tool: tc.tool, outcome: 'ok' } },
                outboundInbox: [{ targetActorId: 'user', senderId: 'root-api', kind: 'message', readUrgency: 'now', payload: { text: 'Real reply' } }],
                endTurn: true,
              };
            },
          },
          env: { ...process.env, HOME: tmp },
        });
        const apiZeroAlertsAfter = db.raw
          .prepare(`SELECT COUNT(*) AS cnt FROM inbox WHERE target_actor_id = 'user' AND sender_id = 'root-api' AND payload LIKE '%turn.zero_delivery_guard%'`)
          .get() as { cnt: number };
        assert.equal(apiZeroAlertsAfter.cnt, 0, 'positive control: replying root MUST NOT emit zero-delivery alert');
        const remainingApiHints = db.raw
          .prepare(`SELECT COUNT(*) AS cnt FROM inbox WHERE target_actor_id = 'root-api' AND kind = 'delivery_hint' AND drained_at IS NULL`)
          .get() as { cnt: number };
        assert.equal(remainingApiHints.cnt, 0, 'positive control: replying root drains prior delivery_hint and emits no new hint');
      } finally {
        db.close();
      }
    } finally {
      await boundary.close().catch(() => {});
      await admin.close().catch(() => {});
      store?.close();
      await kernel.stop().catch(() => {});
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});


describe('Crossing the CLI policy cap preserves 429 / slot auth / 5xx / unreconciled 403 and user inbox', () => {
  async function runOverCapFailureScenario(opts: {
    scenario: 'rate_limit_429' | 'auth_required' | 'transient_5xx' | 'unreconciled_403';
    multiSlot?: boolean;
  }) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `leaf-i3798-${opts.scenario}-`));
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const sockPath = path.join(tmpDir, 'kernel.sock');
    const settingsPath = path.join(tmpDir, 'settings.json');
    const mockBin = path.join(tmpDir, `mock-agy-${opts.scenario}.mjs`);
    const callsLog = path.join(tmpDir, 'calls.jsonl');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.writeFileSync(settingsPath, JSON.stringify({ runtimeMode: 'agy-cli', compactAtTokens: 100_000 }), 'utf8');

    // Report above-cap usage before the real provider error in the same process.
    fs.writeFileSync(
      mockBin,
      [
        '#!/usr/bin/env node',
        'import fs from "node:fs";',
        'import readline from "node:readline";',
        `const callsLog = ${JSON.stringify(callsLog)};`,
        `const scenario = ${JSON.stringify(opts.scenario)};`,
        'const argv = process.argv.slice(2);',
        'const isResumed = argv.includes("--resume");',
        'const rl = readline.createInterface({ input: process.stdin });',
        'process.on("SIGTERM", () => {',
        '  console.log(JSON.stringify({ event: "result", result: { conversation_id: "sid-hl-1", status: "ERROR", finished_reason: "interrupted" } }));',
        '  process.exit(1);',
        '});',
        'rl.once("line", (line) => {',
        '  const parsed = JSON.parse(line);',
        '  const prevCount = fs.existsSync(callsLog) ? fs.readFileSync(callsLog, "utf8").trim().split("\\n").filter(Boolean).length : 0;',
        '  fs.appendFileSync(callsLog, JSON.stringify({ idx: prevCount, isResumed, argv, content: parsed.message?.content ?? "" }) + "\\n");',
        '  if (!isResumed && prevCount === 0) {',
        '    console.log(JSON.stringify({ event: "init", conversation_id: "sid-hl-1", init: { model: "gemini-4-neon" } }));',
        '    console.log(JSON.stringify({ event: "step_update", step_update: { conversation_id: "sid-hl-1", step_index: 1, state: "DONE", step_type: "agent_response", usage: { input_tokens: 5000, output_tokens: 20, cache_read_tokens: 100000 } } }));',
        '  }',
        '  if (!isResumed && prevCount > 0) {',
        '    console.log(JSON.stringify({ event: "init", conversation_id: "sid-hl-failover", init: { model: "gemini-4-neon" } }));',
        '    console.log(JSON.stringify({ event: "result", result: { conversation_id: "sid-hl-failover", status: "SUCCESS", response: "FAILOVER_SLOT_SUCCEEDED" } }));',
        '    process.exit(0);',
        '    return;',
        '  }',
        '  if (scenario === "rate_limit_429") {',
        '    console.error("HTTP 429 RESOURCE_EXHAUSTED: quota exceeded, retry after 90s");',
        '    process.exit(1);',
        '  } else if (scenario === "auth_required") {',
        '    console.error("Error: authentication required. Run \'agy\' to log in, then retry.");',
        '    process.exit(1);',
        '  } else if (scenario === "transient_5xx") {',
        '    console.error("HTTP 503 Service Unavailable: upstream gateway reset");',
        '    process.exit(1);',
        '  } else if (scenario === "unreconciled_403") {',
        '    console.error("HTTP 403 Forbidden: Your account has been suspended due to Terms of Service violation.");',
        '    process.exit(1);',
        '  }',
        '});',
      ].join('\n'),
      { mode: 0o755 },
    );

    const kdb = openKernelDb(dbPath);
    const server = new KernelServer(kdb, { socketPath: sockPath, tracesDir });
    const kClient = new KernelClient(sockPath);
    const slotADir = path.join(tmpDir, 'slot-a');
    const slotBDir = path.join(tmpDir, 'slot-b');
    fs.mkdirSync(slotADir, { recursive: true });
    fs.mkdirSync(slotBDir, { recursive: true });
    const profiles = opts.multiSlot
      ? [
          { id: 'slot-a', agentType: 'agy', enabled: true, weight: 1, maxConcurrency: 4, seedHomeDir: slotADir, upstreamProxyUrl: 'http://127.0.0.1:18201' },
          { id: 'slot-b', agentType: 'agy', enabled: true, weight: 1, maxConcurrency: 4, seedHomeDir: slotBDir, upstreamProxyUrl: 'http://127.0.0.1:18202' },
        ]
      : [
          { id: 'slot-a', agentType: 'agy', enabled: true, weight: 1, maxConcurrency: 4, seedHomeDir: slotADir, upstreamProxyUrl: 'http://127.0.0.1:18201' },
        ];
    const runtimeRegistry = new RuntimeRegistry({ profiles });

    try {
      await server.start();
      await kClient.connect();
      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle', model: 'agy/gemini-4-neon', workDir: tmpDir },
      });

      const env = makeTestHarnessEnv(tmpDir, { LEAF_AGY_BIN: mockBin });
      const harnessRegistry = createHarnessDriverRegistry({ includeBuiltins: false });
      harnessRegistry.register(new AgyStreamJsonDriver({ bin: mockBin, defaultEnv: env }), { aliases: ['agy'] });

      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'agent1', senderId: 'user', kind: 'input', payload: { text: `user-msg:${opts.scenario}` } },
      });

      const res = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'agent1',
        sessionId: `s-i3798-${opts.scenario}`,
        settingsPath,
        env,
        harnessRegistry,
        runtimeRegistry,
        compactAtTokens: 100_000,
      });

      const telemetry = runtimeRegistry.getRedactedTelemetry();
      const postAcquireGemini = runtimeRegistry.acquire({
        priorRuntimeId: null, priorSessionId: null, priorLastTurnAtMs: null, priorCompacted: false, nowMs: Date.now(),
        agentType: 'agy',
        actorId: 'agent1',
        actorKind: 'root',
        modelFamily: 'gemini',
      });
      if (postAcquireGemini.ok) postAcquireGemini.lease.release();
      const ro = new ReadOnlyLocalStore({ dbPath, tracesDir });
      let pendingInboxCount = 0;
      try {
        pendingInboxCount = ro.inbox.peek('agent1').length;
      } finally {
        ro.close();
      }
      const calls = fs.existsSync(callsLog)
        ? fs.readFileSync(callsLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
        : [];
      return { res, telemetry, postAcquireGemini, pendingInboxCount, calls };
    } finally {
      clearEmittedCompactHints(`${dbPath}::agent1`);
      await kClient.close();
      await server.close();
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  it('e2e: 429 rate limit above the CLI policy cap enters slot cooldown and preserves user inbox message', async () => {
    const { res, telemetry, postAcquireGemini, pendingInboxCount, calls } = await runOverCapFailureScenario({
      scenario: 'rate_limit_429',
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].isResumed, false);
    assert.match(res.reason ?? '', /rate_limited_429/, `expected rate_limited_429 reason, got ${res.reason}`);
    const slotA = telemetry.runtimes[0];
    assert.ok(slotA);
    const hasFamilyCooldown = Object.values(slotA.cooldownByFamily ?? {}).some((c) => c.consecutive429s >= 1 && c.cooldownUntil > Date.now());
    assert.ok(
      slotA.state === 'cooldown' || hasFamilyCooldown,
      `slot-a must enter slot or model-family cooldown on 429; got ${JSON.stringify(slotA)}`,
    );
    assert.equal(postAcquireGemini.ok, false, 'subsequent acquire for the cooled-down model family must be blocked');
    if (!postAcquireGemini.ok) {
      assert.equal(postAcquireGemini.reason, 'all_cooldown');
    }
    assert.equal(pendingInboxCount, 1, 'triggering user inbox message must NOT be silently drained on 429');
  });

  it('e2e: slot AUTH_REQUIRED above the CLI policy cap quarantines slot and fails over to healthy slot', async () => {
    const { res, telemetry, calls } = await runOverCapFailureScenario({
      scenario: 'auth_required',
      multiSlot: true,
    });
    assert.equal(calls.length, 2, 'same-turn failover on healthy slot');
    assert.equal(res.status, 'completed');
    assert.equal(res.finalReplyText, 'FAILOVER_SLOT_SUCCEEDED');
    const slotA = telemetry.runtimes.find((r) => r.id === 'slot-a');
    const slotB = telemetry.runtimes.find((r) => r.id === 'slot-b');
    assert.equal(slotA?.state, 'auth_required', 'failed slot-a must be quarantined as auth_required');
    assert.equal(slotB?.state, 'active', 'healthy slot-b must remain active');
  });

  it('e2e: 5xx failure above the CLI policy cap preserves real exit failure and does not drain user inbox', async () => {
    const { res, pendingInboxCount, calls } = await runOverCapFailureScenario({
      scenario: 'transient_5xx',
    });
    assert.equal(calls.length, 1);
    assert.equal(res.status, 'failed');
    assert.equal(pendingInboxCount, 1, 'triggering user inbox message must NOT be silently drained on 5xx');
  });

  it('e2e: unreconciled stderr 403 account_fatal above the CLI policy cap triggers immediate fatal halt with zero retries', async () => {
    const { res, telemetry, calls } = await runOverCapFailureScenario({
      scenario: 'unreconciled_403',
    });
    assert.equal(calls.length, 1);
    assert.match(res.reason ?? '', /^account_fatal:/, `expected account_fatal reason, got ${res.reason}`);
    assert.equal(res.retryAttempt, undefined, 'account_fatal must have zero retries');
    assert.equal(telemetry.runtimes[0]?.state, 'halted_fatal', 'slot-a must be halted_fatal on 403');
  });
});

describe('PersistentWorkerLifecycleManager cross-await TOCTOU state-machine races', () => {
  it('interruptTurn() re-verifies turn/lease ownership after async abort so stale Turn 1 cannot wipe Turn 2 active state or eviction protection', async () => {
    const mgr = new PersistentWorkerLifecycleManager({ idleHibernationMs: 5_000 });
    const abortGate = createDeferred<void>();

    const h1 = makeFakeSessionHandle({ externalSessionId: 'sid-t1', pid: 1001 });
    mgr.beginTurn('w-int', { turnId: 't1', leaseEpoch: 1, driverId: 'agy-stream-json', nowMs: 1_000 });
    mgr.attachSessionHandle('w-int', h1, { turnId: 't1', leaseEpoch: 1, nowMs: 1_000 });

    // Start Turn 1 interruptTurn(), pausing across await opts.abortActiveTurn().
    const intPromise = mgr.interruptTurn('w-int', {
      turnId: 't1',
      leaseEpoch: 1,
      nowMs: 1_100,
      abortActiveTurn: async () => {
        await abortGate.promise;
      },
    });

    // Meanwhile Turn 1's lease expired and Turn 2 takes over the worker via beginTurn().
    const h2 = makeFakeSessionHandle({ externalSessionId: 'sid-t2', pid: 1002 });
    mgr.beginTurn('w-int', {
      turnId: 't2',
      leaseEpoch: 2,
      driverId: 'agy-stream-json',
      resumeSessionId: 'sid-t2',
      nowMs: 1_200,
    });
    mgr.attachSessionHandle('w-int', h2, { turnId: 't2', leaseEpoch: 2, nowMs: 1_200 });

    // Now Turn 1's async abort finishes.
    abortGate.resolve();
    await intPromise;

    const rec = mgr.get('w-int');
    assert.ok(rec);
    assert.equal(rec.activeTurn, true, 'Turn 1 interrupt completion must NOT clear Turn 2 activeTurn');
    assert.equal(rec.activeTurnId, 't2', 'Turn 2 activeTurnId must remain intact');
    assert.equal(rec.state, 'active_turn', 'Turn 2 must remain in active_turn (not flipped to idle_warm)');
    assert.equal(mgr.isProtectedFromEviction('w-int'), true, 'Turn 2 eviction protection must remain active');

    // Confirm activeLeaseEpochByActor was NOT deleted: another stale Turn 1 call is still rejected by leaseEpoch=2.
    const staleEnd = await mgr.onTurnEnd('w-int', { turnId: 't1', leaseEpoch: 1, nowMs: 1_300 });
    assert.equal(staleEnd.record.activeTurn, true, 'Turn 2 lease epoch guard must still reject stale Turn 1 calls');
    assert.equal(staleEnd.record.activeTurnId, 't2');
  });

  it('onTurnEnd() re-verifies closed / new-turn / hibernated state after async processEnvelopeProbe before writing lastDescendantPids or recomputing state', async () => {
    // Subcase A: closeWorker() runs while onTurnEnd() awaits processEnvelopeProbe.
    {
      const probeGate = createDeferred<void>();
      const mgr = new PersistentWorkerLifecycleManager({
        idleHibernationMs: 5_000,
        processEnvelopeProbe: async () => {
          await probeGate.promise;
          return { alive: true, checkedAt: 2_000, activeDescendantPids: [9991, 9992] };
        },
      });
      mgr.beginTurn('w-close', { turnId: 't1', leaseEpoch: 1, nowMs: 1_000 });
      const endPromise = mgr.onTurnEnd('w-close', { turnId: 't1', leaseEpoch: 1, nowMs: 1_500 });

      await mgr.closeWorker('w-close', { reason: 'actor_closed', nowMs: 1_600 });
      probeGate.resolve();
      await endPromise;

      const rec = mgr.get('w-close');
      assert.equal(rec?.state, 'closed');
      assert.deepEqual(rec?.lastDescendantPids, [], 'stale probe PIDs must NOT pollute a closed worker');
    }

    // Subcase B: Turn 2 begins via beginTurn() while Turn 1 onTurnEnd() awaits processEnvelopeProbe.
    {
      const probeGate = createDeferred<void>();
      const mgr = new PersistentWorkerLifecycleManager({
        idleHibernationMs: 5_000,
        processEnvelopeProbe: async () => {
          await probeGate.promise;
          return { alive: true, checkedAt: 2_000, activeDescendantPids: [8881] };
        },
      });
      mgr.beginTurn('w-next', { turnId: 't1', leaseEpoch: 1, nowMs: 1_000 });
      const endPromise = mgr.onTurnEnd('w-next', { turnId: 't1', leaseEpoch: 1, nowMs: 1_500 });

      mgr.beginTurn('w-next', { turnId: 't2', leaseEpoch: 2, nowMs: 1_600 });
      probeGate.resolve();
      await endPromise;

      const rec = mgr.get('w-next');
      assert.equal(rec?.state, 'active_turn');
      assert.equal(rec?.activeTurn, true);
      assert.equal(rec?.activeTurnId, 't2');
      assert.deepEqual(rec?.lastDescendantPids, [], 'stale Turn 1 probe PIDs must NOT overwrite Turn 2 state');
    }

    // Subcase C: worker hibernates while onTurnEnd() awaits processEnvelopeProbe.
    {
      const probeGate = createDeferred<void>();
      let probeCalls = 0;
      const mgr = new PersistentWorkerLifecycleManager({
        idleHibernationMs: 1_000,
        processEnvelopeProbe: async () => {
          probeCalls += 1;
          if (probeCalls === 1) {
            await probeGate.promise;
            return { alive: true, checkedAt: 2_000, activeDescendantPids: [7771] };
          }
          return { alive: true, checkedAt: 5_000, activeDescendantPids: [] };
        },
      });
      mgr.beginTurn('w-hib', { turnId: 't1', leaseEpoch: 1, nowMs: 1_000 });
      const endPromise = mgr.onTurnEnd('w-hib', { turnId: 't1', leaseEpoch: 1, nowMs: 1_500 });

      const hib = await mgr.hibernateIfEligible('w-hib', 5_000);
      assert.equal(hib.hibernated, true);
      assert.equal(mgr.get('w-hib')?.state, 'hibernated');

      probeGate.resolve();
      await endPromise;

      const rec = mgr.get('w-hib');
      assert.equal(rec?.state, 'hibernated', 'stale probe must NOT flip hibernated worker into waiting_background');
      assert.deepEqual(rec?.lastDescendantPids, []);
    }
  });

  it('hibernateIfEligible() re-checks newly registered ctx waits and background tasks after async handle close', async () => {
    for (const registerKind of ['ctx_wait', 'background_task'] as const) {
      const closeGate = createDeferred<void>();
      const mgr = new PersistentWorkerLifecycleManager({
        idleHibernationMs: 1_000,
        closeTimeoutMs: 5_000,
      });

      const handle = makeFakeSessionHandle({
        externalSessionId: `sid-hib-${registerKind}`,
        onClose: async () => {
          await closeGate.promise;
        },
      });
      mgr.beginTurn('w-hib-race', { turnId: 't1', leaseEpoch: 1, nowMs: 1_000 });
      await mgr.onTurnEnd('w-hib-race', { turnId: 't1', leaseEpoch: 1, sessionHandle: handle, nowMs: 1_500 });

      // Start hibernation past idle threshold; pauses in await waitForCloseBounded(closePromise).
      const hibPromise = mgr.hibernateIfEligible('w-hib-race', 5_000);

      // Concurrently register a live ctx wait / background task while handle.closeProcess() is in flight.
      if (registerKind === 'ctx_wait') {
        mgr.registerCtxWait('w-hib-race', 'wait-1', 'waiting for subagent', 5_010);
      } else {
        mgr.registerBackgroundTask('w-hib-race', { taskId: 'bg-1', kind: 'bash', source: 'manual' }, 5_010);
      }
      assert.equal(mgr.get('w-hib-race')?.state, 'waiting_background');

      closeGate.resolve();
      const hibRes = await hibPromise;

      assert.equal(hibRes.hibernated, false, `[${registerKind}] must NOT hibernate with live background task/wait`);
      assert.equal(hibRes.reason, 'waiting_background');
      assert.equal(mgr.get('w-hib-race')?.state, 'waiting_background', `[${registerKind}] state must stay waiting_background`);
      assert.equal(mgr.isProtectedFromEviction('w-hib-race'), true);
    }
  });
});

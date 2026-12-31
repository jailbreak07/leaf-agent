import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import {
  createSandboxDriver,
  type SandboxDriver,
  type SandboxExecRequest,
  type SandboxExecResult,
} from '../../execd/src/index.ts';
import {
  AgyStreamJsonDriver,
  createHarnessDriverRegistry,
  HarnessDriverRegistry,
  type ControlOutcome,
  type HarnessDriver,
  type HarnessOpenOptions,
  type HarnessSessionSpi,
  type ProcessSpawner,
  type ProcessSpawnRequest,
  type RawRecord,
  type ResolvedPromptInput,
  type RuntimeEventBody,
  type SpawnedProcessHandle,
} from '../../harness/src/index.ts';
import { KernelClient, KernelServer, openKernelDb, startKernel } from '../../kernel/src/index.ts';
import { ReadOnlyLocalStore } from '../../store/src/index.ts';
import { BoundaryClient, LiveEventPublisher } from '../src/boundary-client.ts';
import { prepareAgyChildEnv } from '../src/harness-child-env.ts';
import { executeNativeMode, runDirectHarnessAttempt } from '../src/harness-turn-executors.ts';
import { createTurnStepCollector } from '../src/harness-turn-helpers.ts';
import { createActorToolExecutor } from '../src/host-turn-env.ts';
import {
  DEFAULT_CODEX_IDLE_HIBERNATION_MS,
  DEFAULT_CODEX_MAX_WARM_SESSIONS_PER_SLOT,
  DEFAULT_IDLE_HIBERNATION_MS,
  PersistentWorkerLifecycleManager,
  resolveCodexIdleHibernationThresholdMs,
  resolveCodexMaxWarmSessionsPerSlot,
  writebackSlotCredentialsLocked,
  type PersistentCliSessionHandle,
} from '../src/index.ts';
import { createToolBatch } from '../src/pi-core/calls.ts';
import { runTurnLoop } from '../src/runner-loop.ts';
import { executeBuiltinTool } from '../src/tools/builtin-tools.ts';
import {
  createActiveToolKeyTracker,
  createStepBoundaryInterruptController,
  createTurnWatchdog,
  resolveTurnTimeoutPolicy,
} from '../src/turn-watchdog.ts';
import {
  computePersistentChildEnvFingerprint,
  DEFAULT_CLOSED_WORKER_RETENTION_MS,
  DEFAULT_MAX_CLOSED_WORKERS,
} from '../src/worker-lifecycle.ts';
import { closeDetachedWorkerProcess } from '../src/worker-lifecycle-state.ts';
import { makeMockHandle as makeMockHandleBase } from './helpers/drivers.ts';
import { makeFakeWatchdog } from './helpers/records.ts';
import { makeTmpDir } from './helpers/tmp.ts';

async function canConnectUds(sockPath: string): Promise<boolean> {
  if (!fs.existsSync(sockPath)) return false;
  return await new Promise<boolean>((resolve) => {
    const conn = net.createConnection(sockPath);
    const done = (ok: boolean) => {
      conn.destroy();
      resolve(ok);
    };
    conn.once('connect', () => done(true));
    conn.once('error', () => done(false));
    setTimeout(() => done(false), 300).unref();
  });
}

function makeMockWarmHandle(opts: {
  driverId?: string;
  continuationKey?: string;
  runtimeId: string | null;
  sessionId: string;
  worktreeRoot: string;
  pid?: number;
}) {
  return makeMockHandleBase({
    driverId: opts.driverId ?? 'oar-codex',
    continuationKey: opts.continuationKey ?? 'codex',
    runtimeId: opts.runtimeId,
    sessionId: opts.sessionId,
    worktreeRoot: opts.worktreeRoot,
    pid: opts.pid ?? 50_000,
  });
}

function makeMockHandle(actorId: string, pid: number): PersistentCliSessionHandle {
  return makeMockHandleBase({
    driverId: 'claude',
    continuationKey: 'claude',
    runtimeId: 'rt-1',
    worktreeRoot: `/tmp/wt-${actorId}`,
    sessionId: `sess-${actorId}`,
    pid,
  }).handle;
}

function createDeferred<T = void>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface MockExitedHandleControls {
  handle: PersistentCliSessionHandle;
  setExited: (v: boolean) => void;
  emitRaw: (rec: RawRecord) => void;
  getCloseCalls: () => number;
  resolveClose: () => void;
}

function makeControlledSessionHandle(opts: {
  actorId?: string;
  worktreeRoot: string;
  driverId?: string;
  runtimeId?: string | null;
  sessionId?: string;
  initialExited?: boolean;
  asyncClose?: boolean;
}): MockExitedHandleControls {
  let exited = opts.initialExited ?? false;
  let closeCalls = 0;
  const closeDeferred = createDeferred<void>();
  const observers = new Set<(rec: RawRecord) => void>();

  const handle: PersistentCliSessionHandle = {
    pid: 42424,
    driverId: opts.driverId ?? 'agy',
    continuationKey: opts.driverId ?? 'agy',
    runtimeId: opts.runtimeId ?? 'slot-1',
    worktreeRoot: opts.worktreeRoot,
    externalSessionId: opts.sessionId ?? 'sid-test-1',
    compactBoundary: 'genesis',
    compactSeq: 0,
    isExited: () => exited,
    abortTurn: async () => {},
    closeProcess: async () => {
      closeCalls += 1;
      if (opts.asyncClose) {
        await closeDeferred.promise;
      }
    },
    subscribeRaw: (observer) => {
      observers.add(observer);
      return () => {
        observers.delete(observer);
      };
    },
  };

  return {
    handle,
    setExited: (v: boolean) => {
      exited = v;
    },
    emitRaw: (rec: RawRecord) => {
      for (const obs of [...observers]) obs(rec);
    },
    getCloseCalls: () => closeCalls,
    resolveClose: () => closeDeferred.resolve(),
  };
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function writeRealisticPersistentAgy(
  dir: string,
  logPath: string,
  opts?: {
    initDelayMs?: number;
    userInputDelayMs?: number;
    responseDelayMs?: number;
    kernelIndexPath?: string;
    postEndOnTurn?: number;
    postEndTargetActor?: string;
  },
): string {
  const scriptPath = path.join(dir, 'realistic-persistent-agy.mjs');
  fs.writeFileSync(
    scriptPath,
    `#!/usr/bin/env node
import fs from 'node:fs';
import readline from 'node:readline';

const logPath = ${JSON.stringify(logPath)};
const initDelayMs = ${opts?.initDelayMs ?? 200};
const userInputDelayMs = ${opts?.userInputDelayMs ?? 25};
const responseDelayMs = ${opts?.responseDelayMs ?? 120};
const kernelIndexPath = ${JSON.stringify(opts?.kernelIndexPath ?? null)};
const postEndOnTurn = ${JSON.stringify(opts?.postEndOnTurn ?? null)};
const postEndTargetActor = ${JSON.stringify(opts?.postEndTargetActor ?? 'root')};

const args = process.argv.slice(2);
const argVal = (flag) => {
  const idx = args.indexOf(flag);
  return idx >= 0 ? args[idx + 1] : null;
};
const resumeSid = argVal('--resume');
const convId = resumeSid || ('conv-i4351-' + process.pid);

fs.appendFileSync(logPath, JSON.stringify({
  event: 'spawn',
  pid: process.pid,
  model: argVal('--model'),
  effort: argVal('--effort'),
  mode: argVal('--mode'),
  resumeSid,
  customEnv: process.env.I4351_CUSTOM_ENV ?? null,
  turnIdEnv: process.env.LEAF_TURN_ID ?? null,
  proxySock: process.env.LEAF_CTX_PROXY_SOCK ?? null,
  kernelSock: process.env.LEAF_KERNEL_SOCK ?? null,
}) + '\\n');

let localTurn = 0;
let initSent = false;
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

process.on('SIGTERM', () => {
  fs.appendFileSync(logPath, JSON.stringify({ event: 'sigterm', pid: process.pid, localTurn }) + '\\n');
  process.exit(0);
});

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

rl.on('line', async (line) => {
  if (!line.trim()) return;
  localTurn += 1;
  fs.appendFileSync(logPath, JSON.stringify({ event: 'turn', pid: process.pid, localTurn }) + '\\n');

  if (!initSent) {
    await delay(initDelayMs);
    initSent = true;
    process.stdout.write(JSON.stringify({ event: 'init', conversation_id: convId, init: { cwd: process.cwd() } }) + '\\n');
  }
  await delay(userInputDelayMs);
  process.stdout.write(JSON.stringify({ event: 'step_update', step_update: { step_type: 'user_input', state: 'DONE' } }) + '\\n');

  if (postEndOnTurn !== null && localTurn === postEndOnTurn && kernelIndexPath) {
    const callId = 'call-post-end-' + localTurn;
    process.stdout.write(JSON.stringify({
      event: 'step_update',
      step_update: {
        step_type: 'tool_call',
        state: 'ACTIVE',
        call_id: callId,
        tool_name: 'run_command',
        input: { CommandLine: 'ctx post --to ' + postEndTargetActor + ' --end -m done' },
        usage: { input_tokens: 1500, output_tokens: 50 },
      },
    }) + '\\n');
    const { KernelClient } = await import(kernelIndexPath);
    const sock = process.env.LEAF_CTX_PROXY_SOCK || process.env.LEAF_KERNEL_SOCK;
    const kc = new KernelClient(sock);
    await kc.connect();
    try {
      await kc.request({
        op: 'inbox.post',
        message: {
          targetActorId: postEndTargetActor,
          senderId: process.env.LEAF_ACTOR_ID || 'worker-1',
          kind: 'message',
          payload: {
            body: 'final report from reused turn ' + localTurn,
            end: true,
            // Deliberately send stale Turn-1 LEAF_TURN_ID from process.env to prove RunnerCtxProxy rewrites it!
            turnId: process.env.LEAF_TURN_ID,
          },
        },
      });
    } finally {
      await kc.close();
    }
    process.stdout.write(JSON.stringify({
      event: 'step_update',
      step_update: {
        step_type: 'tool_result',
        state: 'DONE',
        call_id: callId,
        tool_name: 'run_command',
        output: 'posted',
      },
    }) + '\\n');
    // Hang waiting for SIGTERM from early post-end cutoff (never emit trailing result if cutoff works)
    await delay(5000);
    return;
  }

  await delay(responseDelayMs);
  process.stdout.write(JSON.stringify({
    event: 'step_update',
    step_update: {
      step_type: 'agent_response',
      state: 'ACTIVE',
      text_delta: 'turn-' + localTurn + '-ok',
      usage: { input_tokens: 1000 * localTurn, output_tokens: 25 },
    },
  }) + '\\n');
  process.stdout.write(JSON.stringify({
    event: 'result',
    result: {
      conversation_id: convId,
      response: 'turn-' + localTurn + '-ok',
      usage: { input_tokens: 1000 * localTurn, output_tokens: 25 * localTurn },
    },
  }) + '\\n');
});

rl.on('close', () => {
  fs.appendFileSync(logPath, JSON.stringify({ event: 'eof_exit', pid: process.pid }) + '\\n');
  process.exit(0);
});
`,
    { mode: 0o755 },
  );
  return scriptPath;
}

function mkShortTmp(prefix: string): string {
  const base = process.platform === 'win32' ? os.tmpdir() : '/tmp';
  return fs.mkdtempSync(path.join(base, prefix));
}

async function setupRealKernel(tmp: string, rootTokenSecret?: string) {
  const dbPath = path.join(tmp, 'state.db');
  const tracesDir = path.join(tmp, 'traces');
  const sockPath = path.join(tmp, 'kernel.sock');
  const workDir = path.join(tmp, 'wt');
  fs.mkdirSync(tracesDir, { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });

  const db = openKernelDb(dbPath);
  const server = new KernelServer(db, {
    socketPath: sockPath,
    tracesDir,
    groupCommitMs: 1,
    idleSweepIntervalMs: 0,
    ...(rootTokenSecret ? { rootTokenSecret } : {}),
  });
  await server.start();

  const kc = new KernelClient(sockPath);
  await kc.connect();
  const bc = new BoundaryClient(sockPath);
  await kc.request({
    op: 'actor.upsert',
    actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle', workDir },
  });
  await kc.request({
    op: 'actor.upsert',
    actor: {
      id: 'w-direct-1',
      kind: 'worker',
      name: 'DirectWorker',
      parentId: 'agent1',
      status: 'idle',
      workDir,
      model: 'openai/gpt-5',
    },
  });
  await kc.request({
    op: 'actor.upsert',
    actor: {
      id: 'w-native-1',
      kind: 'worker',
      name: 'NativeWorker',
      parentId: 'agent1',
      status: 'idle',
      workDir,
      model: 'agy/gemini-4-neon',
    },
  });

  const ro = new ReadOnlyLocalStore({ dbPath, tracesDir });
  return {
    dbPath,
    tracesDir,
    sockPath,
    workDir,
    db,
    server,
    kc,
    bc,
    ro,
    async cleanup() {
      ro.close();
      await bc.close();
      await kc.close();
      await server.close();
      db.close();
    },
  };
}

function makeStubNativeDriver(opts: {
  id: string;
  onOpen: (openOpts: HarnessOpenOptions) => Promise<void> | void;
}): HarnessDriver {
  const driver: HarnessDriver = {
    id: opts.id,
    transport: 'stdio',
    continuationKey: 'agy',
    matchesModel: () => true,
    probe: async () => ({ driverId: opts.id, transport: 'stdio', available: true }),
    capabilities: () => ({
      transport: 'stdio',
      supportsResume: true,
      supportsFork: false,
      supportsSteer: 'cancel_resend',
      supportsInteractiveApprovals: false,
      supportsUserQuestions: false,
      supportsArtifacts: false,
      supportsLiveModelSwitch: false,
      supportsLiveEffortSwitch: false,
      supportsLivePermissionSwitch: false,
      supportsNativeSandbox: false,
      attribution: 'none',
      queue: { durable: false },
      refusedOptions: {},
      resumeSemantics: { model: 'next_turn', cwdEnforced: true },
    }),
    async open(openOpts: HarnessOpenOptions): Promise<HarnessSessionSpi> {
      await opts.onOpen(openOpts);
      let seq = 0;
      const observers = new Set<(rec: RawRecord) => void>();
      const emitFrame = (events: RuntimeEventBody[]) => {
        const rec: RawRecord = {
          kind: 'frame',
          sessionId: 'stub-s1',
          agentPath: [],
          seq: ++seq,
          receivedAt: Date.now(),
          frameType: 'stub/frame',
          native: null,
          events,
        };
        for (const o of observers) o(rec);
      };
      return {
        driverId: opts.id,
        capabilities: driver.capabilities({ driverId: opts.id, transport: 'stdio', available: true }),
        externalSessionId: 'ext-stub-1',
        records: () => [],
        subscribeRaw(observer) {
          observers.add(observer);
          return () => observers.delete(observer);
        },
        setInteractionHandler() {},
        queue: async ({ inputId }) => ({ ok: false, requestId: inputId }),
        async prompt(input: ResolvedPromptInput): Promise<ControlOutcome> {
          setImmediate(() => {
            emitFrame([{ type: 'turn_started', inputId: input.inputId }]);
            emitFrame([{ type: 'turn_ended', outcome: 'completed', finalText: 'native-ok' }]);
          });
          return { ok: true, requestId: input.inputId };
        },
        async abort() {
          return { ok: true, requestId: 'abort' };
        },
        async stopTask() {
          return { ok: true, requestId: 'stop' };
        },
        async setPermissionMode() {
          return { ok: true, requestId: 'perm' };
        },
        async dispose() {},
      };
    },
  };
  return driver;
}

describe('persistent warm lease exit window & exited-handle ownership cleanup (UDS proxy + HarnessSessionKernel)', () => {
  it('closes RunnerCtxProxy UDS, disposes HarnessSessionKernel, and releases warm lease when child exits during acquirePersistentWarmLease()', async () => {
    const tmp = makeTmpDir('leaf-i3809-lease-win-');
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
    const boundary = new BoundaryClient(socketPath);
    let store: ReadOnlyLocalStore | null = null;
    const workerLifecycle = new PersistentWorkerLifecycleManager({ closeTimeoutMs: 500 });

    try {
      await admin.connect();
      await boundary.connect();
      store = new ReadOnlyLocalStore({ dbPath, tracesDir });

      let emitRaw: ((rec: RawRecord) => void) | null = null;
      let seq = 0;
      let disposeCalls = 0;
      let capturedProxySockPath: string | null = null;

      const warmCaps = {
        transport: 'stdio' as const,
        supportsPersistentSession: true,
        supportsResume: true,
        supportsFork: false,
        supportsSteer: 'cancel_resend' as const,
        supportsInteractiveApprovals: false,
        supportsUserQuestions: false,
        supportsArtifacts: false,
        attribution: 'none' as const,
        queue: { durable: false },
        refusedOptions: {},
      };
      const driver: HarnessDriver = {
        id: 'agy-stream-json',
        continuationKey: 'agy',
        transport: 'stdio',
        probe: async () => ({ driverId: 'agy-stream-json', transport: 'stdio', available: true }),
        capabilities: () => warmCaps,
        async open(openOpts) {
          capturedProxySockPath = openOpts.env?.LEAF_CTX_PROXY_SOCK ?? null;
          const observers = new Set<(rec: RawRecord) => void>();
          const emit = (rec: RawRecord) => {
            for (const o of [...observers]) o(rec);
          };
          emitRaw = emit;
          const spi: HarnessSessionSpi = {
            driverId: 'agy-stream-json',
            externalSessionId: 'sid-i3809-1',
            capabilities: warmCaps,
            setInteractionHandler() {}, records: () => [],
            subscribeRaw(o) {
              observers.add(o);
              return () => { observers.delete(o); };
            },
            async prompt(input) {
              queueMicrotask(() => {
                emit({
                  kind: 'frame', sessionId: 'sid-i3809-1', agentPath: [], seq: ++seq, receivedAt: Date.now(),
                  frameType: 'agy/turn_started', native: {}, events: [{ type: 'turn_started', inputId: input.inputId }],
                });
                emit({
                  kind: 'frame', sessionId: 'sid-i3809-1', agentPath: [], seq: ++seq, receivedAt: Date.now(),
                  frameType: 'agy/result', native: {},
                  events: [{ type: 'turn_ended', outcome: 'completed', finalText: 'done before exit' }],
                });
              });
              return { ok: true, requestId: input.inputId };
            },
            async queue(input) { return { ok: false, code: 'unsupported', message: 'unsupported', requestId: input.inputId }; },
            async withdraw(id) { return { ok: false, code: 'not_queued', message: 'not_queued', requestId: id }; },
            async abort() { return { ok: true, requestId: 'control' }; },
            async dispose() {
              disposeCalls += 1;
              observers.clear();
            },
          };
          return spi;
        },
      };

      let warmLeaseAcquired = 0;
      let warmLeaseReleased = 0;
      let proxyLiveDuringLeaseWait = false;

      workerLifecycle.beginTurn('w-i3809', {
        turnId: 't-i3809-1',
        leaseEpoch: 1,
        worktreeRoot: tmp,
        driverId: 'agy-stream-json',
        continuationKey: 'agy',
      });

      const out = await runDirectHarnessAttempt({
        mode: 'native',
        driver,
        rawCli: 'agy',
        cwd: tmp,
        worktreeRoot: tmp,
        env: { PATH: process.env.PATH, HOME: tmp, LEAF_CTX_PROXY_DIR: tmp },
        childEnv: { PATH: process.env.PATH, HOME: tmp, LEAF_KERNEL_SOCK: socketPath },
        kernelSockPath: socketPath,
        forceStripKernelSocket: false,
        requireProxyWhenKernelSock: false,
        acquirePersistentWarmLease: async () => {
          warmLeaseAcquired += 1;
          assert.ok(capturedProxySockPath, 'RunnerCtxProxy UDS socket must be started for persistent warm session');
          proxyLiveDuringLeaseWait = await canConnectUds(capturedProxySockPath);
          // Child process exits INSIDE the async acquirePersistentWarmLease() window!
          emitRaw?.({
            kind: 'response',
            sessionId: 'sid-i3809-1',
            agentPath: [],
            seq: ++seq,
            receivedAt: Date.now(),
            requestId: 'exit',
            body: { status: 'exited', exitCode: 0, signal: null },
          });
          return async () => {
            warmLeaseReleased += 1;
          };
        },
        security: { sandboxMode: 'workspace_write', permissionMode: 'auto' },
        retainedDriverId: 'agy-stream-json',
        retainedContinuationKey: 'agy',
        hasRootToken: false,
        rootTokenExpiresAtMs: null,
        localRuntime: null,
        params: {
          actor: {
            id: 'w-i3809',
            kind: 'worker',
            name: 'WarmWorker',
            parentId: 'agent1',
            status: 'running',
            model: 'agy-cli/test',
            workDir: tmp,
            budgetCents: 1000,
            spentCents: 0,
            meta: {},
          } as unknown as Parameters<typeof runDirectHarnessAttempt>[0]['params']['actor'],
          peekedInbox: [],
          store,
          client: boundary,
          tracesDir,
          sessionId: 's-i3809',
          turnId: 't-i3809-1',
          leaseEpoch: 1,
          turnAbort: new AbortController(),
          live: new LiveEventPublisher(boundary, 'worker', 'turn'),
          reserveCents: 0, committedSeq: 0, sealedCalls: 0, readTraceBodies: {}, getInterrupted: () => ({ interrupted: false }),
        } ,
        workerLifecycle,
        reusableWarmHandle: null,
        resumeSid: null,
        attemptPrompt: 'hello',
        watchdog: makeFakeWatchdog(),
        watchdogTimedOutReason: () => null,
      });

      assert.equal(out.exitCode, 0);
      assert.equal(warmLeaseAcquired, 1, 'must have entered acquirePersistentWarmLease()');
      assert.equal(proxyLiveDuringLeaseWait, true, 'RunnerCtxProxy UDS server must be alive before teardown');
      assert.equal(warmLeaseReleased, 1, 'warm lease acquired before exit MUST be released');
      assert.equal(out.retainedSessionHandle, null, 'exited session must NOT be returned as retainedSessionHandle');
      assert.equal(out.retainedProcessExited, true, 'retainedProcessExited must reflect exit during lease window');
      assert.equal(workerLifecycle.getLiveSessionHandle('w-i3809'), null, 'lifecycle must NOT retain exited handle');
      assert.equal(disposeCalls, 1, 'HarnessSessionKernel / SPI dispose() MUST be called (no kernel leak)');
      assert.ok(capturedProxySockPath);
      assert.equal(
        await canConnectUds(capturedProxySockPath),
        false,
        'RunnerCtxProxy UDS server MUST be closed (no socket leak)',
      );
      assert.equal(
        fs.existsSync(capturedProxySockPath),
        false,
        'RunnerCtxProxy UDS socket file MUST be unlinked',
      );
    } finally {
      await workerLifecycle.shutdown().catch(() => {});
      await boundary.close().catch(() => {});
      await admin.close().catch(() => {});
      store?.close();
      await kernel.stop().catch(() => {});
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('PersistentWorkerLifecycleManager closes already-exited handles passed to attachSessionHandle / onTurnEnd (normal, closed, and stale-turn paths)', async () => {
    const lifecycle = new PersistentWorkerLifecycleManager({ closeTimeoutMs: 500 });

    const makeExitedHandle = (onClose: () => void): PersistentCliSessionHandle => ({
      driverId: 'agy-stream-json',
      continuationKey: 'agy',
      runtimeId: null,
      worktreeRoot: '/tmp/wt',
      pid: 12345,
      externalSessionId: 'sid-exited',
      isExited: () => true,
      abortTurn: async () => {},
      closeProcess: async () => { onClose(); },
    });

    // 1. Normal attachSessionHandle with already-exited handle -> MUST invoke closeProcess()
    let closedNormal = 0;
    lifecycle.beginTurn('w-normal', { turnId: 't1', leaseEpoch: 1, worktreeRoot: '/tmp/wt' });
    lifecycle.attachSessionHandle('w-normal', makeExitedHandle(() => { closedNormal += 1; }), {
      turnId: 't1',
      leaseEpoch: 1,
    });
    assert.equal(closedNormal, 1, 'attachHandle receiving an already-exited handle MUST close it to release UDS/kernel resources');
    assert.equal(lifecycle.getLiveSessionHandle('w-normal'), null);

    // 2. Closed worker attachSessionHandle with already-exited handle -> MUST invoke closeProcess()
    let closedAfterClose = 0;
    lifecycle.beginTurn('w-closed', { turnId: 't2', leaseEpoch: 1, worktreeRoot: '/tmp/wt' });
    await lifecycle.closeWorker('w-closed', { reason: 'actor_closed' });
    lifecycle.attachSessionHandle('w-closed', makeExitedHandle(() => { closedAfterClose += 1; }), {
      turnId: 't2',
      leaseEpoch: 1,
    });
    assert.equal(closedAfterClose, 1, 'closed worker attachSessionHandle MUST still close exited handle resources');

    // 3. Stale-turn attachSessionHandle with already-exited handle -> MUST invoke closeProcess()
    let closedStale = 0;
    lifecycle.beginTurn('w-stale', { turnId: 't-new', leaseEpoch: 2, worktreeRoot: '/tmp/wt' });
    lifecycle.attachSessionHandle('w-stale', makeExitedHandle(() => { closedStale += 1; }), {
      turnId: 't-old',
      leaseEpoch: 1,
    });
    assert.equal(closedStale, 1, 'stale-turn attachSessionHandle MUST close rejected exited handle');

    // 4. onTurnEnd with processExited: true + sessionHandle -> MUST invoke closeProcess()
    let closedOnTurnEnd = 0;
    lifecycle.beginTurn('w-end', { turnId: 't-end', leaseEpoch: 1, worktreeRoot: '/tmp/wt' });
    await lifecycle.onTurnEnd('w-end', {
      turnId: 't-end',
      leaseEpoch: 1,
      processExited: true,
      sessionHandle: makeExitedHandle(() => { closedOnTurnEnd += 1; }),
    });
    assert.equal(closedOnTurnEnd, 1, 'onTurnEnd with processExited: true MUST close passed sessionHandle');
  });

  it('spontaneous exit of a retained warm handle between turns closes RunnerCtxProxy UDS, disposes HarnessSessionKernel, and releases warm lease', async () => {
    const tmp = makeTmpDir('leaf-i3809-idle-exit-');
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
    const boundary = new BoundaryClient(socketPath);
    let store: ReadOnlyLocalStore | null = null;
    const workerLifecycle = new PersistentWorkerLifecycleManager({ closeTimeoutMs: 500 });

    try {
      await admin.connect();
      await boundary.connect();
      store = new ReadOnlyLocalStore({ dbPath, tracesDir });

      let emitRaw: ((rec: RawRecord) => void) | null = null;
      const getEmitRaw = () => emitRaw;
      let seq = 0;
      let disposeCalls = 0;
      let capturedProxySockPath: string | null = null;

      const idleCaps = {
        transport: 'stdio' as const,
        supportsPersistentSession: true,
        supportsResume: true,
        supportsFork: false,
        supportsSteer: 'cancel_resend' as const,
        supportsInteractiveApprovals: false,
        supportsUserQuestions: false,
        supportsArtifacts: false,
        attribution: 'none' as const,
        queue: { durable: false },
        refusedOptions: {},
      };
      const driver: HarnessDriver = {
        id: 'agy-stream-json',
        continuationKey: 'agy',
        transport: 'stdio',
        probe: async () => ({ driverId: 'agy-stream-json', transport: 'stdio', available: true }),
        capabilities: () => idleCaps,
        async open(openOpts) {
          capturedProxySockPath = openOpts.env?.LEAF_CTX_PROXY_SOCK ?? null;
          const observers = new Set<(rec: RawRecord) => void>();
          const emit = (rec: RawRecord) => {
            for (const o of [...observers]) o(rec);
          };
          emitRaw = emit;
          return {
            driverId: 'agy-stream-json',
            externalSessionId: 'sid-i3809-idle',
            capabilities: idleCaps,
            setInteractionHandler() {}, records: () => [],
            subscribeRaw(o) {
              observers.add(o);
              return () => { observers.delete(o); };
            },
            async prompt(input) {
              queueMicrotask(() => {
                emit({
                  kind: 'frame', sessionId: 'sid-i3809-idle', agentPath: [], seq: ++seq, receivedAt: Date.now(),
                  frameType: 'agy/turn_started', native: {}, events: [{ type: 'turn_started', inputId: input.inputId }],
                });
                emit({
                  kind: 'frame', sessionId: 'sid-i3809-idle', agentPath: [], seq: ++seq, receivedAt: Date.now(),
                  frameType: 'agy/result', native: {},
                  events: [{ type: 'turn_ended', outcome: 'completed', finalText: 'retained warm' }],
                });
              });
              return { ok: true, requestId: input.inputId };
            },
            async queue(input) { return { ok: false, code: 'unsupported', message: 'unsupported', requestId: input.inputId }; },
            async withdraw(id) { return { ok: false, code: 'not_queued', message: 'not_queued', requestId: id }; },
            async abort() { return { ok: true, requestId: 'abort' }; },
            async dispose() {
              disposeCalls += 1;
              observers.clear();
            },
          };
        },
      };

      let warmLeaseReleased = 0;
      workerLifecycle.beginTurn('w-i3809-idle', {
        turnId: 't-idle-1',
        leaseEpoch: 1,
        worktreeRoot: tmp,
        driverId: 'agy-stream-json',
        continuationKey: 'agy',
      });

      const out = await runDirectHarnessAttempt({
        mode: 'native',
        driver,
        rawCli: 'agy',
        cwd: tmp,
        worktreeRoot: tmp,
        env: { PATH: process.env.PATH, HOME: tmp, LEAF_CTX_PROXY_DIR: tmp },
        childEnv: { PATH: process.env.PATH, HOME: tmp, LEAF_KERNEL_SOCK: socketPath },
        kernelSockPath: socketPath,
        forceStripKernelSocket: false,
        requireProxyWhenKernelSock: false,
        acquirePersistentWarmLease: async () => async () => { warmLeaseReleased += 1; },
        security: { sandboxMode: 'workspace_write', permissionMode: 'auto' },
        retainedDriverId: 'agy-stream-json',
        retainedContinuationKey: 'agy',
        hasRootToken: false,
        rootTokenExpiresAtMs: null,
        localRuntime: null,
        params: {
          actor: {
            id: 'w-i3809-idle',
            kind: 'worker',
            name: 'WarmIdleWorker',
            parentId: 'agent1',
            status: 'running',
            model: 'agy-cli/test',
            workDir: tmp,
            budgetCents: 1000,
            spentCents: 0,
            meta: {},
          } as unknown as Parameters<typeof runDirectHarnessAttempt>[0]['params']['actor'],
          peekedInbox: [],
          store,
          client: boundary,
          tracesDir,
          sessionId: 's-i3809-idle',
          turnId: 't-idle-1',
          leaseEpoch: 1,
          turnAbort: new AbortController(),
          live: new LiveEventPublisher(boundary, 'worker', 'turn'),
          reserveCents: 0, committedSeq: 0, sealedCalls: 0, readTraceBodies: {}, getInterrupted: () => ({ interrupted: false }),
        } ,
        workerLifecycle,
        reusableWarmHandle: null,
        resumeSid: null,
        attemptPrompt: 'hello',
        watchdog: makeFakeWatchdog(),
        watchdogTimedOutReason: () => null,
      });

      assert.ok(out.retainedSessionHandle, 'healthy warm session must be retained');
      assert.ok(capturedProxySockPath);
      assert.equal(await canConnectUds(capturedProxySockPath), true, 'proxy UDS must stay live while warm handle is alive');

      // Now simulate child process crashing/exiting while idle between turns
      getEmitRaw()?.({
        kind: 'response',
        sessionId: 'sid-i3809-idle',
        agentPath: [],
        seq: ++seq,
        receivedAt: Date.now(),
        requestId: 'crash',
        body: { status: 'exited', exitCode: 137, signal: 'SIGKILL' },
      });

      // Wait briefly for async closeProcessOnce() to finish
      const deadline = Date.now() + 2_000;
      while (Date.now() < deadline && (warmLeaseReleased === 0 || disposeCalls === 0 || fs.existsSync(capturedProxySockPath))) {
        await new Promise((r) => setTimeout(r, 15));
      }

      assert.equal(workerLifecycle.getLiveSessionHandle('w-i3809-idle'), null);
      assert.equal(disposeCalls, 1, 'spontaneous idle exit must dispose HarnessSessionKernel exactly once');
      assert.equal(warmLeaseReleased, 1, 'spontaneous idle exit must release persistent warm lease');
      assert.equal(await canConnectUds(capturedProxySockPath), false, 'spontaneous idle exit must close RunnerCtxProxy UDS');
      assert.equal(fs.existsSync(capturedProxySockPath), false, 'spontaneous idle exit must unlink UDS socket file');
    } finally {
      await workerLifecycle.shutdown().catch(() => {});
      await boundary.close().catch(() => {});
      await admin.close().catch(() => {});
      store?.close();
      await kernel.stop().catch(() => {});
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('Codex app-server warm cap governance & slot-level idle hibernation', () => {
  it('5) PersistentWorkerLifecycleManager enforces per-slot codex app-server warm cap (default 4, LRU eviction), 10m codex idle TTL, active/bg protection, and slot-level idle hibernation', async () => {
    let now = 10_000_000;
    assert.equal(DEFAULT_CODEX_MAX_WARM_SESSIONS_PER_SLOT, 4);
    assert.equal(DEFAULT_CODEX_IDLE_HIBERNATION_MS, 10 * 60_000);
    assert.equal(DEFAULT_IDLE_HIBERNATION_MS, 45 * 60_000);
    assert.equal(resolveCodexMaxWarmSessionsPerSlot({}, {}), 4);
    assert.equal(resolveCodexMaxWarmSessionsPerSlot({ LEAF_CODEX_MAX_WARM_SESSIONS_PER_SLOT: '6' }, {}), 6);
    assert.equal(resolveCodexMaxWarmSessionsPerSlot({ LEAF_CODEX_MAX_WARM_SESSIONS_PER_SLOT: '0' }, {}), null);
    assert.equal(resolveCodexIdleHibernationThresholdMs({}, {}), 10 * 60_000);
    assert.equal(resolveCodexIdleHibernationThresholdMs({ LEAF_CODEX_IDLE_HIBERNATION_MINUTES: '15' }, {}), 15 * 60_000);

    const mgr = new PersistentWorkerLifecycleManager({
      now: () => now,
    });
    assert.equal(mgr.codexMaxWarmSessionsPerSlot, 4);
    assert.equal(mgr.codexIdleHibernationMs, 10 * 60_000);
    assert.equal(mgr.idleHibernationMs, 45 * 60_000);

    // Spawn 6 codex app-server workers on the SAME slot (`slot-alpha`) sequentially
    const mocks = new Map<string, ReturnType<typeof makeMockWarmHandle>>();
    for (let i = 1; i <= 6; i += 1) {
      const actorId = `del-model-${i}`;
      const mock = makeMockWarmHandle({
        driverId: 'oar-codex',
        continuationKey: 'codex',
        runtimeId: 'slot-alpha',
        sessionId: `sess-codex-${i}`,
        worktreeRoot: `/work/wt-${i}`,
        pid: 60_000 + i,
      });
      mocks.set(actorId, mock);
      now += 1_000;
      mgr.beginTurn(actorId, {
        turnId: `t-${i}`,
        driverId: 'oar-codex',
        continuationKey: 'codex',
        runtimeId: 'slot-alpha',
        worktreeRoot: `/work/wt-${i}`,
      });
      now += 1_000;
      await mgr.onTurnEnd(actorId, {
        turnId: `t-${i}`,
        sessionId: `sess-codex-${i}`,
        sessionHandle: mock.handle,
        nowMs: now,
      });
    }

    // Oldest 2 (`del-model-1`, `del-model-2`) must be LRU-hibernated, preserving sessionId & worktreeRoot!
    // Most recent 4 (`del-model-3`..`del-model-6`) remain live warm!
    for (const id of ['del-model-1', 'del-model-2']) {
      const rec = mgr.get(id)!;
      assert.equal(rec.state, 'hibernated', `${id} must be LRU-hibernated by slot cap`);
      assert.equal(rec.hasLiveProcess, false);
      assert.equal(rec.sessionId, `sess-codex-${id.slice(-1)}`, `${id} must preserve sessionId for instant resume`);
      assert.equal(rec.worktreeRoot, `/work/wt-${id.slice(-1)}`, `${id} must preserve worktreeRoot`);
      assert.equal(mocks.get(id)!.closeCalls, 1);
    }
    for (const id of ['del-model-3', 'del-model-4', 'del-model-5', 'del-model-6']) {
      const rec = mgr.get(id)!;
      assert.equal(rec.state, 'idle_warm', `${id} must stay live warm within cap=4`);
      assert.equal(rec.hasLiveProcess, true);
      assert.equal(mocks.get(id)!.closeCalls, 0);
    }

    // Distinct slot (`slot-beta`) has its own independent cap=4
    const betaMock = makeMockWarmHandle({
      driverId: 'oar-codex',
      continuationKey: 'codex',
      runtimeId: 'slot-beta',
      sessionId: 'sess-beta-1',
      worktreeRoot: '/work/wt-beta-1',
    });
    now += 1_000;
    mgr.beginTurn('del-model-beta-1', {
      turnId: 'tb-1',
      driverId: 'oar-codex',
      continuationKey: 'codex',
      runtimeId: 'slot-beta',
      worktreeRoot: '/work/wt-beta-1',
    });
    await mgr.onTurnEnd('del-model-beta-1', {
      turnId: 'tb-1',
      sessionId: 'sess-beta-1',
      sessionHandle: betaMock.handle,
      nowMs: now,
    });
    assert.equal(mgr.get('del-model-beta-1')?.state, 'idle_warm');
    assert.equal(mgr.get('del-model-3')?.state, 'idle_warm', 'slot-beta must not evict slot-alpha');

    // Protect waiting_background worker (`del-model-3` has an active background task -> must NOT be evicted even though it's oldest!)
    mgr.registerBackgroundTask('del-model-3', { taskId: 'bg-test-1', kind: 'bash' }, now);
    assert.equal(mgr.get('del-model-3')?.state, 'waiting_background');

    const w7Mock = makeMockWarmHandle({
      driverId: 'oar-codex',
      continuationKey: 'codex',
      runtimeId: 'slot-alpha',
      sessionId: 'sess-codex-7',
      worktreeRoot: '/work/wt-7',
    });
    now += 1_000;
    mgr.beginTurn('del-model-7', {
      turnId: 't-7',
      driverId: 'oar-codex',
      continuationKey: 'codex',
      runtimeId: 'slot-alpha',
      worktreeRoot: '/work/wt-7',
    });
    await mgr.onTurnEnd('del-model-7', {
      turnId: 't-7',
      sessionId: 'sess-codex-7',
      sessionHandle: w7Mock.handle,
      nowMs: now,
    });
    assert.equal(mgr.get('del-model-3')?.state, 'waiting_background', 'waiting_background worker must be protected from cap eviction');
    assert.equal(mgr.get('del-model-4')?.state, 'hibernated', 'next oldest unprotected idle worker (del-model-4) must be evicted instead');
    assert.equal(mgr.get('del-model-7')?.state, 'idle_warm');

    // hibernateIdleSlotSessions (triggered on token refresh writeback / slot quarantine):
    // Hibernates remaining unprotected idle workers on `slot-alpha` excluding `del-model-7`,
    // leaving `del-model-3` (waiting_background), `del-model-7` (excluded), and `del-model-beta-1` (other slot) untouched!
    const recycled = await mgr.hibernateIdleSlotSessions('slot-alpha', {
      cliFamily: 'codex',
      excludeActorId: 'del-model-7',
      nowMs: now,
    });
    assert.deepEqual(recycled.sort(), ['del-model-5', 'del-model-6']);
    assert.equal(mgr.get('del-model-3')?.state, 'waiting_background');
    assert.equal(mgr.get('del-model-7')?.state, 'idle_warm');
    assert.equal(mgr.get('del-model-beta-1')?.state, 'idle_warm');

    // Non-codex worker (`claude`) still uses 45m default idle threshold while codex uses 10m default!
    const claudeMock = makeMockWarmHandle({
      driverId: 'claude',
      continuationKey: 'claude',
      runtimeId: 'claude-slot-1',
      sessionId: 'sess-claude-1',
      worktreeRoot: '/work/wt-claude-1',
    });
    mgr.beginTurn('del-claude-1', {
      turnId: 'tc-1',
      driverId: 'claude',
      continuationKey: 'claude',
      runtimeId: 'claude-slot-1',
      worktreeRoot: '/work/wt-claude-1',
    });
    await mgr.onTurnEnd('del-claude-1', {
      turnId: 'tc-1',
      sessionId: 'sess-claude-1',
      sessionHandle: claudeMock.handle,
      nowMs: now,
    });

    // Advance 11 minutes -> codex idle workers hibernate, claude stays warm!
    now += 11 * 60_000;
    const sweep11m = await mgr.sweepIdleWorkers(now);
    assert.equal(sweep11m.hibernated.includes('del-model-7'), true, 'codex idle worker hibernates after 10m');
    assert.equal(sweep11m.hibernated.includes('del-model-beta-1'), true, 'codex beta idle worker hibernates after 10m');
    assert.equal(sweep11m.skippedNotExpired.includes('del-claude-1'), true, 'claude worker stays warm at 11m (<45m)');
    assert.equal(sweep11m.skippedWaitingBackground.includes('del-model-3'), true, 'waiting_background stays protected');

    // Verify prepareAgyChildEnv captures pre-turn credentialSnapshots & writebackSlotCredentialsLocked works end-to-end
    const tmp = makeTmpDir('leaf-i4029-p2-env-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const seedDir = path.join(tmp, 'seed-c');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.mkdirSync(path.join(seedDir, '.codex'), { recursive: true });
    const kdb = openKernelDb(dbPath);
    const roStore = new ReadOnlyLocalStore({ dbPath, tracesDir });
    try {
      const seedAuth = path.join(seedDir, '.codex', 'auth.json');
      const tok1 = JSON.stringify({ tokens: { refresh_token: 'r-init' }, last_refresh: '2026-12-19T08:00:00.000Z' });
      const tok2 = JSON.stringify({ tokens: { refresh_token: 'r-next' }, last_refresh: '2026-12-19T09:00:00.000Z' });
      fs.writeFileSync(seedAuth, tok1, { mode: 0o600 });

      const prepared = await prepareAgyChildEnv({
        baseEnv: {},
        actor: {
          id: 'worker-snap-1',
          kind: 'worker',
          name: 'SnapWorker',
          parentId: 'agent1',
          projectId: null,
          status: 'idle',
          model: 'codex/default',
          workDir: tmp,
          budgetCents: -1,
          spentCents: 0,
          updatedAt: Date.now(),
        },
        client: new BoundaryClient(''),
        store: roStore,
        tracesDir,
        cwd: tmp,
        turnId: 't-snap-1',
        runtime: { id: 'codex-slot-snap', seedHomeDir: seedDir },
        dbPath,
        engine: 'codex',
        trackActiveLease: false,
      });
      try {
        assert.ok(prepared.homeDir);
        assert.ok(prepared.credentialSnapshots?.actor.has('.codex/auth.json'));
        assert.ok(prepared.credentialSnapshots?.seed.has('.codex/auth.json'));
        // Simulate token refresh during turn
        fs.writeFileSync(path.join(prepared.homeDir, '.codex', 'auth.json'), tok2, { mode: 0o600 });
        const wb = await writebackSlotCredentialsLocked({
          dbPath,
          slotId: 'codex-slot-snap',
          actorHomeDir: prepared.homeDir,
          seedHomeDir: seedDir,
          agentType: 'codex',
          env: {},
          baselineActorSnapshots: prepared.credentialSnapshots?.actor,
          baselineSeedSnapshots: prepared.credentialSnapshots?.seed,
        });
        assert.deepEqual(wb.writtenFiles, ['.codex/auth.json']);
        assert.equal(fs.readFileSync(seedAuth, 'utf8'), tok2);
      } finally {
        await prepared.cleanup();
      }
    } finally {
      roStore.close();
      kdb.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('PersistentWorkerLifecycleManager bounded closed-entry eviction', () => {
  it('reopens an in-memory closed worker after a durable actor is reacquired', async () => {
    const mgr = new PersistentWorkerLifecycleManager({ closedWorkerRetentionMs: 60_000 });
    mgr.beginTurn('root-recovery', { turnId: 'cancelled-turn' });
    await mgr.closeWorker('root-recovery', { reason: 'actor_cancelled', skipOnWorkerClosed: true });
    assert.equal(mgr.get('root-recovery')?.state, 'closed');

    // The Kernel has reset the durable actor to idle/running and granted a new lease.
    mgr.reconcileAcquiredWorker('root-recovery', 'running');
    assert.equal(mgr.get('root-recovery'), null);
    const reopened = mgr.beginTurn('root-recovery', { turnId: 'recovered-turn' });
    assert.equal(reopened.record.state, 'active_turn');
  });

  it('enforces maxClosedWorkers cap on bursts while keeping recently closed entries diagnosable and protecting live workers', async () => {
    let now = 1_000_000;
    const mgr = new PersistentWorkerLifecycleManager({
      now: () => now,
      maxClosedWorkers: 5,
      closedWorkerRetentionMs: 15 * 60_000,
    });
    assert.equal(DEFAULT_MAX_CLOSED_WORKERS, 64);
    assert.equal(DEFAULT_CLOSED_WORKER_RETENTION_MS, 15 * 60_000);

    // Keep 2 live workers across the entire burst: 1 idle_warm, 1 active_turn
    mgr.beginTurn('live-idle', { turnId: 't-idle', nowMs: now });
    await mgr.onTurnEnd('live-idle', { turnId: 't-idle', sessionHandle: makeMockHandle('live-idle', 1001), nowMs: now });
    mgr.beginTurn('live-active', { turnId: 't-active', nowMs: now });

    // Create and close 50 ephemeral workers rapidly (simulating long-running burst)
    for (let i = 0; i < 50; i += 1) {
      now += 1_000;
      const id = `ephem-${String(i).padStart(3, '0')}`;
      mgr.beginTurn(id, { turnId: `t-${i}`, worktreeRoot: `/tmp/wt-${id}`, nowMs: now });
      await mgr.onTurnEnd(id, { turnId: `t-${i}`, sessionHandle: makeMockHandle(id, 2000 + i), nowMs: now });
      await mgr.closeWorker(id, { reason: 'actor_closed', nowMs: now });
    }

    const records = mgr.list();
    const closedRecords = records.filter((r) => r.state === 'closed');
    const liveRecords = records.filter((r) => r.state !== 'closed');

    assert.equal(liveRecords.length, 2, 'live workers must never be evicted');
    assert.equal(closedRecords.length, 5, 'closed workers must stay strictly bounded by maxClosedWorkers');
    assert.deepEqual(
      closedRecords.map((r) => r.actorId).sort(),
      ['ephem-045', 'ephem-046', 'ephem-047', 'ephem-048', 'ephem-049'],
      'must retain the 5 most recently closed workers and evict older ones FIFO',
    );
    assert.equal(mgr.get('ephem-000'), null, 'evicted old closed worker must be deleted from workers map');
    assert.equal(mgr.get('ephem-049')?.state, 'closed', 'most recently closed worker remains queryable');
    assert.throws(() => mgr.beginTurn('ephem-049', { turnId: 't-late' }), /closed worker/);

    // Sweep before TTL expires: closed entries are NOT counted in checked (no per-minute scan degradation)
    const sweepEarly = await mgr.sweepIdleWorkers(now + 60_000);
    assert.equal(sweepEarly.checked, 2, 'sweepIdleWorkers must only check live workers, skipping closed entries');
    assert.equal(sweepEarly.prunedClosed, undefined);

    // Advance past closedWorkerRetentionMs (15m): sweepIdleWorkers deletes all expired closed entries
    now += 16 * 60_000;
    const sweepExpired = await mgr.sweepIdleWorkers(now);
    assert.equal(sweepExpired.checked, 2);
    assert.deepEqual(
      [...(sweepExpired.prunedClosed ?? [])].sort(),
      ['ephem-045', 'ephem-046', 'ephem-047', 'ephem-048', 'ephem-049'],
    );
    assert.equal(mgr.list().length, 2, 'only the 2 live workers remain in memory after TTL sweep');
    assert.equal(mgr.get('ephem-049'), null);
  });

  it('supports maxClosedWorkers=0 immediate eviction and protects in-flight closeWorker from concurrent pruning', async () => {
    let now = 5_000_000;
    let releaseArchive!: () => void;
    const archiveEntered = new Promise<void>((resolve) => {
      releaseArchive = resolve;
    });
    let allowArchiveFinish!: () => void;
    const archiveBlocker = new Promise<void>((resolve) => {
      allowArchiveFinish = resolve;
    });

    const mgr = new PersistentWorkerLifecycleManager({
      now: () => now,
      maxClosedWorkers: 0,
      closedWorkerRetentionMs: 0,
      archiveAndRemoveWorktree: async () => {
        releaseArchive();
        await archiveBlocker;
      },
    });

    mgr.beginTurn('w-inflight', { turnId: 't-1', worktreeRoot: '/tmp/wt-inflight', nowMs: now });
    await mgr.onTurnEnd('w-inflight', { turnId: 't-1', sessionHandle: makeMockHandle('w-inflight', 3001), nowMs: now });

    const closePromise = mgr.closeWorker('w-inflight', { reason: 'issue_merged', nowMs: now });
    await archiveEntered;

    // Concurrent prune/sweep while closeWorker is mid-teardown must NOT evict w-inflight yet
    assert.deepEqual(mgr.pruneClosedWorkers(now + 10_000), []);
    assert.equal(mgr.get('w-inflight')?.state, 'closed');

    allowArchiveFinish();
    const res = await closePromise;
    assert.equal(res.closed, true);
    assert.equal(res.worktreeArchived, true);
    // Once closeWorker finishes with maxClosedWorkers=0, the entry is immediately deleted
    assert.equal(mgr.get('w-inflight'), null);
    assert.equal(mgr.list().length, 0);
  });
});

describe('PersistentWorkerLifecycleManager cleanup barrier & lease release for exited handles', () => {
  it('detachHandle closes and tracks already-exited handle across beginTurn() and evictSession()', async () => {
    const tmp = makeTmpDir('leaf-i4134-1a-');
    try {
      const lifecycle = new PersistentWorkerLifecycleManager({ closeTimeoutMs: 2_000 });
      const ctrl = makeControlledSessionHandle({
        worktreeRoot: tmp,
        initialExited: false,
        asyncClose: true,
      });

      lifecycle.beginTurn('w-1a', {
        turnId: 't1',
        driverId: 'agy',
        continuationKey: 'agy',
        runtimeId: 'slot-1',
        worktreeRoot: tmp,
      });
      await lifecycle.onTurnEnd('w-1a', {
        turnId: 't1',
        sessionHandle: ctrl.handle,
        processExited: false,
      });
      assert.equal(ctrl.getCloseCalls(), 0);

      // Simulate silent process exit between turns without emitting an exited event
      ctrl.setExited(true);

      const begin2 = lifecycle.beginTurn('w-1a', {
        turnId: 't2',
        driverId: 'agy',
        continuationKey: 'agy',
        runtimeId: 'slot-1',
        worktreeRoot: tmp,
      });
      assert.equal(ctrl.getCloseCalls(), 1, 'beginTurn must invoke closeProcess() even when prev.isExited() is true');
      assert.ok(begin2.detachedClosePromise, 'beginTurn must expose tracked pendingClosePromise barrier');

      let barrierResolved = false;
      const waitBarrier = begin2.detachedClosePromise.then(() => {
        barrierResolved = true;
      });
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(barrierResolved, false, 'detachedClosePromise must wait until exited handle cleanup finishes');

      ctrl.resolveClose();
      await waitBarrier;
      assert.equal(barrierResolved, true);

      // Also verify evictSession() closes and awaits an already-exited handle
      const ctrl2 = makeControlledSessionHandle({
        worktreeRoot: tmp,
        initialExited: false,
        asyncClose: true,
      });
      await lifecycle.onTurnEnd('w-1a', {
        turnId: 't2',
        sessionHandle: ctrl2.handle,
        processExited: false,
      });
      ctrl2.setExited(true);

      let evictDone = false;
      const evictPromise = lifecycle.evictSession('w-1a').then((evicted) => {
        evictDone = true;
        return evicted;
      });
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(ctrl2.getCloseCalls(), 1, 'evictSession must invoke closeProcess() on already-exited handle');
      assert.equal(evictDone, false, 'evictSession must await exited handle closeProcess()');
      ctrl2.resolveClose();
      assert.equal(await evictPromise, true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('subscribeToHandle root exited event triggers closeProcess() and preserves barrier for beginTurn() / closeWorker()', async () => {
    const tmp = makeTmpDir('leaf-i4134-1b-');
    try {
      const lifecycle = new PersistentWorkerLifecycleManager({ closeTimeoutMs: 2_000 });
      const ctrl = makeControlledSessionHandle({
        worktreeRoot: tmp,
        initialExited: false,
        asyncClose: true,
      });

      lifecycle.beginTurn('w-1b', {
        turnId: 't1',
        driverId: 'agy',
        continuationKey: 'agy',
        runtimeId: 'slot-1',
        worktreeRoot: tmp,
      });
      await lifecycle.onTurnEnd('w-1b', {
        turnId: 't1',
        sessionHandle: ctrl.handle,
        processExited: false,
      });

      // Emit root agent exited control response while idle between turns
      ctrl.setExited(true);
      ctrl.emitRaw({
        kind: 'response',
        sessionId: 'sid-test-1',
        agentPath: [],
        seq: 1,
        receivedAt: Date.now(),
        requestId: 'exit',
        body: { status: 'exited', exitCode: 1, signal: null },
      });

      assert.equal(ctrl.getCloseCalls(), 1, 'subscribeToHandle exited event must trigger closeProcess()');

      // Concurrent beginTurn must receive the in-flight pendingClosePromise barrier
      const begin2 = lifecycle.beginTurn('w-1b', {
        turnId: 't2',
        driverId: 'agy',
        continuationKey: 'agy',
        runtimeId: 'slot-1',
        worktreeRoot: tmp,
      });
      assert.ok(begin2.detachedClosePromise, 'beginTurn must receive pendingClosePromise started by exited event');

      // closeWorker must also wait for the in-flight cleanup before archiving the worktree
      const order: string[] = [];
      const closeWorkerPromise = lifecycle.closeWorker('w-1b', {
        reason: 'actor_closed',
        archiveAndRemoveWorktree: async () => {
          order.push('archive');
        },
      });
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(order.length, 0, 'archiveAndRemoveWorktree must wait for exited-event closeProcess() barrier');

      order.push('close_resolved');
      ctrl.resolveClose();
      const closed = await closeWorkerPromise;
      assert.equal(closed.processClosed, true);
      assert.deepEqual(order, ['close_resolved', 'archive']);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('1C) onTurnEnd with sessionHandle=undefined closes and tracks exited handle (both processExited=true and isExited()=true)', async () => {
    const tmp = makeTmpDir('leaf-i4134-1c-');
    try {
      const lifecycle = new PersistentWorkerLifecycleManager({ closeTimeoutMs: 2_000 });
      const ctrl1 = makeControlledSessionHandle({ worktreeRoot: tmp, asyncClose: true });

      lifecycle.beginTurn('w-1c-a', {
        turnId: 't1',
        driverId: 'agy',
        continuationKey: 'agy',
        runtimeId: 'slot-1',
        worktreeRoot: tmp,
      });
      lifecycle.attachSessionHandle('w-1c-a', ctrl1.handle, { turnId: 't1' });
      ctrl1.setExited(true);

      await lifecycle.onTurnEnd('w-1c-a', { turnId: 't1', processExited: true });
      assert.equal(ctrl1.getCloseCalls(), 1, 'onTurnEnd(processExited=true, sessionHandle=undefined) must close handle');
      const beginNextA = lifecycle.beginTurn('w-1c-a', {
        turnId: 't2',
        driverId: 'agy',
        continuationKey: 'agy',
        runtimeId: 'slot-1',
        worktreeRoot: tmp,
      });
      assert.ok(beginNextA.detachedClosePromise, 'next beginTurn must see pendingClosePromise from onTurnEnd');
      ctrl1.resolveClose();
      await beginNextA.detachedClosePromise;

      // Second variant: processExited omitted, only handle.isExited() === true
      const ctrl2 = makeControlledSessionHandle({ worktreeRoot: tmp, asyncClose: true });
      lifecycle.beginTurn('w-1c-b', {
        turnId: 't1',
        driverId: 'agy',
        continuationKey: 'agy',
        runtimeId: 'slot-1',
        worktreeRoot: tmp,
      });
      lifecycle.attachSessionHandle('w-1c-b', ctrl2.handle, { turnId: 't1' });
      ctrl2.setExited(true);

      await lifecycle.onTurnEnd('w-1c-b', { turnId: 't1' });
      assert.equal(ctrl2.getCloseCalls(), 1, 'onTurnEnd with isExited()=true and sessionHandle=undefined must close handle');
      const beginNextB = lifecycle.beginTurn('w-1c-b', {
        turnId: 't2',
        driverId: 'agy',
        continuationKey: 'agy',
        runtimeId: 'slot-1',
        worktreeRoot: tmp,
      });
      assert.ok(beginNextB.detachedClosePromise, 'next beginTurn must see pendingClosePromise when isExited() triggered detach');
      ctrl2.resolveClose();
      await beginNextB.detachedClosePromise;
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('1D) closeDetachedWorkerProcess, closeWorker(), and shutdown() close already-exited handles and protect pruning while pending', async () => {
    const tmp = makeTmpDir('leaf-i4134-1d-');
    try {
      // Direct closeDetachedWorkerProcess with already-exited handle & null closePromise
      const directCtrl = makeControlledSessionHandle({ worktreeRoot: tmp, initialExited: true, asyncClose: true });
      let directDone = false;
      const directPromise = closeDetachedWorkerProcess(directCtrl.handle, null, 2_000, { actorId: 'w-direct' }).then((res) => {
        directDone = true;
        return res;
      });
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(directCtrl.getCloseCalls(), 1, 'closeDetachedWorkerProcess must invoke closeProcess() on exited handle');
      assert.equal(directDone, false);
      directCtrl.resolveClose();
      assert.equal(await directPromise, true);

      // closeWorker() on already-exited handle awaits closeProcess() before archiving & protects pruneClosedWorkers if timed out
      const lifecycle = new PersistentWorkerLifecycleManager({
        closeTimeoutMs: 40,
        closedWorkerRetentionMs: 0,
        maxClosedWorkers: 0,
      });
      const slowExited = makeControlledSessionHandle({ worktreeRoot: tmp, initialExited: false, asyncClose: true });
      lifecycle.beginTurn('w-close', {
        turnId: 't1',
        driverId: 'agy',
        continuationKey: 'agy',
        runtimeId: 'slot-1',
        worktreeRoot: tmp,
      });
      await lifecycle.onTurnEnd('w-close', { turnId: 't1', sessionHandle: slowExited.handle, processExited: false });
      slowExited.setExited(true);

      const closeRes = await lifecycle.closeWorker('w-close', { reason: 'actor_closed' });
      assert.equal(slowExited.getCloseCalls(), 1, 'closeWorker must invoke closeProcess() on already-exited handle');
      assert.equal(closeRes.processClosed, true);
      // Because closeTimeoutMs (40ms) elapsed while slowExited.closeProcess() is still unresolved,
      // pendingClosePromise must prevent pruneClosedWorkers from deleting the entry prematurely.
      assert.ok(lifecycle.get('w-close'), 'closed worker must not be pruned while pendingClosePromise is still settling');
      assert.deepEqual(lifecycle.pruneClosedWorkers(), []);

      slowExited.resolveClose();
      await new Promise((r) => setTimeout(r, 20));
      assert.deepEqual(lifecycle.pruneClosedWorkers(), ['w-close']);

      // shutdown() on already-exited handle invokes and awaits closeProcess()
      const shutdownLifecycle = new PersistentWorkerLifecycleManager({ closeTimeoutMs: 2_000 });
      const shutCtrl = makeControlledSessionHandle({ worktreeRoot: tmp, initialExited: false, asyncClose: true });
      shutdownLifecycle.beginTurn('w-shut', {
        turnId: 't1',
        driverId: 'agy',
        continuationKey: 'agy',
        runtimeId: 'slot-1',
        worktreeRoot: tmp,
      });
      await shutdownLifecycle.onTurnEnd('w-shut', { turnId: 't1', sessionHandle: shutCtrl.handle, processExited: false });
      shutCtrl.setExited(true);

      let shutDone = false;
      const shutPromise = shutdownLifecycle.shutdown().then(() => {
        shutDone = true;
      });
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(shutCtrl.getCloseCalls(), 1, 'shutdown() must invoke closeProcess() on already-exited handle');
      assert.equal(shutDone, false, 'shutdown() must wait for exited handle closeProcess()');
      shutCtrl.resolveClose();
      await shutPromise;
      assert.equal(shutDone, true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('Runner persistent agy lifecycle, eviction, RunnerCtxProxy turnId stamping & spawn telemetry', () => {
  it('reuses persistent agy across turns via workerLifecycle and drops Turn 2 harnessSpawnMs from cold ~200ms to warm <80ms', async () => {
    const tmp = makeTmpDir('leaf-i4351-runner-warm-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sockPath = path.join(tmp, 'kernel.sock');
    const logPath = path.join(tmp, 'agy.jsonl');
    fs.mkdirSync(tracesDir, { recursive: true });
    const fakeAgy = writeRealisticPersistentAgy(tmp, logPath, {
      initDelayMs: 350,
      userInputDelayMs: 10,
      responseDelayMs: 120,
    });

    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, tracesDir, groupCommitMs: 1, idleSweepIntervalMs: 0 });
    await server.start();
    const admin = new KernelClient(sockPath);
    await admin.connect();
    const workerLifecycle = new PersistentWorkerLifecycleManager();
    const driver = new AgyStreamJsonDriver({ bin: process.execPath, baseArgs: [fakeAgy], cancelGraceMs: 500 });
    const harnessRegistry = createHarnessDriverRegistry({
      includeBuiltins: false,
      drivers: [{ driver, aliases: ['agy', 'agy-cli', 'agy-stream-json'] }],
    });

    let firstPid: number | null = null;
    try {
      await admin.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle', model: 'agy-cli/gemini-4-neon', workDir: tmp },
      });

      const runOne = async (text: string, sessionId: string) => {
        await admin.request({
          op: 'inbox.post',
          message: { targetActorId: 'agent1', senderId: 'user', kind: 'user', payload: { text } },
        });
        return await runTurnLoop({
          dbPath,
          tracesDir,
          socketPath: sockPath,
          actorId: 'agent1',
          sessionId,
          runtimeMode: 'agy-cli',
          harnessRegistry,
          workerLifecycle,
          env: { ...process.env, HOME: tmp, LEAF_AGY_SEED_HOME: tmp },
        });
      };

      const r1 = await runOne('hello turn 1', 'sess-warm-1');
      assert.equal(r1.status, 'completed');
      const r2 = await runOne('hello turn 2', 'sess-warm-2');
      assert.equal(r2.status, 'completed');

      const logs = fs.readFileSync(logPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, any>);
      const spawns = logs.filter((e) => e.event === 'spawn');
      const turns = logs.filter((e) => e.event === 'turn');
      assert.equal(spawns.length, 1, 'Turn 1 and Turn 2 MUST reuse the exact same agy subprocess');
      assert.equal(turns.length, 2);
      assert.equal(turns[0]!.pid, turns[1]!.pid);
      firstPid = spawns[0]!.pid as number;
      assert.ok(spawns[0]!.proxySock && !spawns[0]!.kernelSock, 'persistent agy must talk via RunnerCtxProxy, never direct kernel.sock');

      const meta1 = JSON.parse(
        (db.raw.prepare(`SELECT meta FROM messages_meta WHERE id = 'msg:sess-warm-1:a1'`).get() as { meta: string }).meta,
      ) as Record<string, any>;
      const meta2 = JSON.parse(
        (db.raw.prepare(`SELECT meta FROM messages_meta WHERE id = 'msg:sess-warm-2:a1'`).get() as { meta: string }).meta,
      ) as Record<string, any>;

      assert.ok(meta1.timing.harnessSpawnMs >= 280, `Turn 1 cold harnessSpawnMs expected >= 280ms, got ${meta1.timing.harnessSpawnMs}`);
      assert.ok(
        meta2.timing.harnessSpawnMs + 150 <= meta1.timing.harnessSpawnMs && meta2.timing.harnessSpawnMs < 250,
        `Turn 2 warm harnessSpawnMs expected well below cold ${meta1.timing.harnessSpawnMs}ms, got ${meta2.timing.harnessSpawnMs}ms`,
      );
      assert.ok(meta2.timing.llmTtftMs >= 80, `Turn 2 llmTtftMs expected >= 80ms, got ${meta2.timing.llmTtftMs}`);
      assert.equal(meta1.timing.harnessSpawnMs + meta1.timing.thinkingMs + meta1.timing.toolExecMs, meta1.timing.turnWallMs);
      assert.equal(meta2.timing.harnessSpawnMs + meta2.timing.thinkingMs + meta2.timing.toolExecMs, meta2.timing.turnWallMs);
    } finally {
      await workerLifecycle.shutdown();
      await admin.close();
      await server.close();
      db.close();
    }

    assert.ok(firstPid !== null && !isPidAlive(firstPid), 'workerLifecycle.shutdown() must cleanly terminate persistent agy process');
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('evicts and rebuilds persistent agy process on --model, --effort, sandbox/mode, and child env changes', async () => {
    const tmp = makeTmpDir('leaf-i4351-evict-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sockPath = path.join(tmp, 'kernel.sock');
    const logPath = path.join(tmp, 'agy.jsonl');
    fs.mkdirSync(tracesDir, { recursive: true });
    const fakeAgy = writeRealisticPersistentAgy(tmp, logPath, { initDelayMs: 10, userInputDelayMs: 5, responseDelayMs: 10 });

    // Unit check for envFingerprint volatile-key exclusion
    const fpA = computePersistentChildEnvFingerprint({ HOME: '/a', HTTP_PROXY: 'http://p1', LEAF_TURN_ID: 't1', LEAF_LEASE_EPOCH: '1', LEAF_ROOT_TOKEN: 'tok1' });
    const fpB = computePersistentChildEnvFingerprint({ HOME: '/a', HTTP_PROXY: 'http://p1', LEAF_TURN_ID: 't2', LEAF_LEASE_EPOCH: '2', LEAF_ROOT_TOKEN: 'tok2' });
    const fpC = computePersistentChildEnvFingerprint({ HOME: '/a', HTTP_PROXY: 'http://p2', LEAF_TURN_ID: 't2', LEAF_LEASE_EPOCH: '2' });
    assert.equal(fpA, fpB, 'per-turn lease/token keys must not change envFingerprint');
    assert.notEqual(fpA, fpC, 'HTTP_PROXY change must invalidate envFingerprint');

    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, tracesDir, groupCommitMs: 1, idleSweepIntervalMs: 0 });
    await server.start();
    const admin = new KernelClient(sockPath);
    await admin.connect();
    const workerLifecycle = new PersistentWorkerLifecycleManager();
    const driver = new AgyStreamJsonDriver({ bin: process.execPath, baseArgs: [fakeAgy], cancelGraceMs: 400 });
    const harnessRegistry = createHarnessDriverRegistry({
      includeBuiltins: false,
      drivers: [{ driver, aliases: ['agy', 'agy-cli', 'agy-stream-json'] }],
    });

    try {
      await admin.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle', model: 'agy-cli/gemini-4-carbon', workDir: tmp },
      });

      const runOne = async (
        sid: string,
        opts?: { customEnv?: string; effort?: 'low' | 'medium' | 'high'; sandboxMode?: 'read_only' | 'workspace_write' | 'full_access' },
      ) => {
        await admin.request({
          op: 'inbox.post',
          message: { targetActorId: 'agent1', senderId: 'user', kind: 'user', payload: { text: `msg-${sid}` } },
        });
        const cleanEnv: NodeJS.ProcessEnv = {
          ...process.env,
          HOME: tmp,
          LEAF_AGY_SEED_HOME: tmp,
          I4351_CUSTOM_ENV: opts?.customEnv ?? 'v1',
        };
        delete cleanEnv.LEAF_SANDBOX_MODE;
        const res = await runTurnLoop({
          dbPath,
          tracesDir,
          socketPath: sockPath,
          actorId: 'agent1',
          sessionId: sid,
          runtimeMode: 'agy-cli',
          harnessRegistry,
          workerLifecycle,
          reasoningEffort: opts?.effort ?? 'medium',
          ...(opts?.sandboxMode ? { sandboxMode: opts.sandboxMode } : {}),
          env: cleanEnv,
        });
        assert.equal(res.status, 'completed', `turn ${sid} failed: ${JSON.stringify(res)}`);
      };

      // Turn 1 -> Turn 2 (identical config): reused (1 spawn)
      await runOne('s1', { customEnv: 'v1', effort: 'medium', sandboxMode: 'full_access' });
      await runOne('s2', { customEnv: 'v1', effort: 'medium', sandboxMode: 'full_access' });

      // Turn 3: env change -> evicted & respawned with --resume (2 spawns)
      await runOne('s3', { customEnv: 'v2', effort: 'medium', sandboxMode: 'full_access' });

      // Turn 4: effort change -> evicted & respawned (3 spawns)
      await runOne('s4', { customEnv: 'v2', effort: 'high', sandboxMode: 'full_access' });

      // Turn 5: sandbox/mode change (full_access -> read_only / --mode plan) -> evicted & respawned with --resume (4 spawns)
      await runOne('s5', { customEnv: 'v2', effort: 'high', sandboxMode: 'read_only' });

      // A pinned effort in the model name suppresses a separate --effort flag.
      await admin.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle', model: 'agy-cli/gemini-4-neon-high', workDir: tmp },
      });
      await runOne('s6', { customEnv: 'v2', effort: 'high', sandboxMode: 'read_only' });
      // The requested effort changes, but the effective command stays the same.
      await runOne('s7', { customEnv: 'v2', effort: 'low', sandboxMode: 'read_only' });

      const logs = fs.readFileSync(logPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, any>);
      const spawns = logs.filter((e) => e.event === 'spawn');
      assert.equal(spawns.length, 5, `expected 5 spawns (reuse s1+s2 and neon s6+s7, evict on env/effort/mode/model), got ${spawns.length}`);
      assert.equal(spawns[0]!.customEnv, 'v1');
      assert.equal(spawns[1]!.customEnv, 'v2');
      assert.ok(spawns[1]!.resumeSid, 'env rescope must preserve --resume sessionId');
      assert.equal(spawns[2]!.effort, 'high');
      assert.ok(spawns[3]!.resumeSid, 'mode/sandbox rescope must preserve --resume sessionId');
      assert.equal(spawns[4]!.model, 'gemini-4-neon-high');
      assert.equal(spawns[4]!.effort ?? null, null, 'pinned Neon must omit --effort');
      // Verify earlier PIDs were cleanly shut down on eviction
      for (let i = 0; i < 4; i++) {
        assert.equal(isPidAlive(spawns[i]!.pid), false, `evicted spawn ${i} pid ${spawns[i]!.pid} must be dead`);
      }
    } finally {
      await workerLifecycle.shutdown();
      await admin.close();
      await server.close();
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('rewrites stale LEAF_TURN_ID on Turn 2 inbox.post via RunnerCtxProxy so ctx post --end early cutoff works on reused persistent agy', async () => {
    const tmp = makeTmpDir('leaf-i4351-post-end-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sockPath = path.join(tmp, 'kernel.sock');
    const logPath = path.join(tmp, 'agy.jsonl');
    const kernelIndexPath = path.resolve(import.meta.dirname, '../../kernel/src/index.ts');
    fs.mkdirSync(tracesDir, { recursive: true });

    const fakeAgy = writeRealisticPersistentAgy(tmp, logPath, {
      initDelayMs: 15,
      userInputDelayMs: 5,
      responseDelayMs: 15,
      kernelIndexPath,
      postEndOnTurn: 2,
      postEndTargetActor: 'root',
    });

    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, tracesDir, groupCommitMs: 1, idleSweepIntervalMs: 0 });
    await server.start();
    const admin = new KernelClient(sockPath);
    await admin.connect();
    const workerLifecycle = new PersistentWorkerLifecycleManager();
    const driver = new AgyStreamJsonDriver({ bin: process.execPath, baseArgs: [fakeAgy], cancelGraceMs: 400 });
    const harnessRegistry = createHarnessDriverRegistry({
      includeBuiltins: false,
      drivers: [{ driver, aliases: ['agy', 'agy-cli', 'agy-stream-json'] }],
    });

    try {
      await admin.request({
        op: 'actor.upsert',
        actor: { id: 'root', kind: 'root', name: 'Master', status: 'idle', model: 'agy-cli/gemini-4-neon', workDir: tmp },
      });
      await admin.request({
        op: 'actor.upsert',
        actor: { id: 'worker-1', kind: 'worker', name: 'Worker', parentId: 'root', projectId: 'root', status: 'idle', model: 'agy-cli/gemini-4-neon', workDir: tmp },
      });

      const runWorkerTurn = async (text: string, sessionId: string) => {
        await admin.request({
          op: 'inbox.post',
          message: { targetActorId: 'worker-1', senderId: 'root', kind: 'message', payload: { text } },
        });
        return await runTurnLoop({
          dbPath,
          tracesDir,
          socketPath: sockPath,
          actorId: 'worker-1',
          sessionId,
          runtimeMode: 'agy-cli',
          harnessRegistry,
          workerLifecycle,
          env: { ...process.env, HOME: tmp, LEAF_AGY_SEED_HOME: tmp },
        });
      };

      // Turn 1: normal completion -> persistent process stays alive
      const r1 = await runWorkerTurn('step 1', 'sess-w-1');
      assert.equal(r1.status, 'completed');

      // Turn 2: reuses the SAME persistent process (whose env still has Turn-1's LEAF_TURN_ID!),
      // posts inbox.post with end:true + stale Turn-1 turnId through RunnerCtxProxy.
      // RunnerCtxProxy MUST rewrite payload.turnId to Turn 2's authoritative turnId so post-end cutoff fires immediately!
      const t2Start = Date.now();
      const r2 = await runWorkerTurn('step 2 finish', 'sess-w-2');
      const t2Wall = Date.now() - t2Start;
      assert.equal(r2.status, 'completed', `Turn 2 failed: ${JSON.stringify(r2)}`);
      assert.ok(t2Wall < 2_500, `Turn 2 must be cut off early (<2.5s), took ${t2Wall}ms`);

      const logs = fs.readFileSync(logPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, any>);
      const spawnsBeforeT3 = logs.filter((e) => e.event === 'spawn');
      assert.equal(spawnsBeforeT3.length, 1, 'Turn 1 and Turn 2 must share 1 persistent process');
      assert.ok(logs.some((e) => e.event === 'sigterm' && e.localTurn === 2), 'Turn 2 must have received SIGTERM early cutoff');
      const pid1 = spawnsBeforeT3[0]!.pid as number;
      assert.equal(isPidAlive(pid1), false, 'SIGTERM-cut-off persistent process must be dead');

      // Verify Kernel inbox row has Turn 2's authoritative turnId (NOT Turn 1's stale LEAF_TURN_ID!)
      const inboxRow = db.raw
        .prepare(`SELECT payload FROM inbox WHERE target_actor_id = 'root' AND sender_id = 'worker-1' ORDER BY seq DESC LIMIT 1`)
        .get() as { payload: string } | undefined;
      assert.ok(inboxRow, 'expected worker-1 ctx post message in root inbox');
      const postedPayload = JSON.parse(inboxRow.payload) as Record<string, unknown>;
      assert.equal(postedPayload.end, true);
      assert.notEqual(
        postedPayload.turnId,
        spawnsBeforeT3[0]!.turnIdEnv,
        'RunnerCtxProxy MUST rewrite stale Turn-1 LEAF_TURN_ID to Turn-2 executionLease.turnId',
      );
      assert.ok(typeof postedPayload.turnId === 'string' && postedPayload.turnId.length > 0);

      // Turn 3: resumes cleanly in a fresh process with --resume
      const r3 = await runWorkerTurn('step 3 resume', 'sess-w-3');
      assert.equal(r3.status, 'completed');
      const logsAfterT3 = fs.readFileSync(logPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, any>);
      const allSpawns = logsAfterT3.filter((e) => e.event === 'spawn');
      assert.equal(allSpawns.length, 2, 'Turn 3 after SIGTERM cutoff must respawn cleanly');
      assert.equal(allSpawns[1]!.resumeSid, `conv-i4351-${pid1}`, 'Turn 3 must preserve --resume sessionId');
    } finally {
      await workerLifecycle.shutdown();
      await admin.close();
      await server.close();
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('Runner attributes full cold respawn harnessSpawnMs when Turn 2 warm stdin hits async EPIPE -> close -> respawn', async () => {
    const tmp = makeTmpDir('leaf-i4351-p1-3-runner-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sockPath = path.join(tmp, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    let spawnCount = 0;
    const spawner: ProcessSpawner = {
      kind: 'local',
      async spawn(req: ProcessSpawnRequest): Promise<SpawnedProcessHandle> {
        spawnCount += 1;
        const mySpawn = spawnCount;
        const myPid = 82000 + mySpawn;
        const ee = new EventEmitter();
        const stdin = new PassThrough();
        const stdout = new PassThrough();
        const stderr = new PassThrough();
        let exitCode: number | null = null;
        let writes = 0;
        const closeChild = (code: number) => {
          if (exitCode !== null) return;
          exitCode = code;
          stdout.end();
          stderr.end();
          ee.emit('exit', code, null);
          ee.emit('close', code, null);
        };
        const origWrite = stdin.write.bind(stdin);
        stdin.write = ((chunk: any, ...rest: any[]) => {
          writes += 1;
          if (mySpawn === 1 && writes === 2) {
            setImmediate(() => {
              stdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
              closeChild(1);
            });
            return true;
          }
          return origWrite(chunk, ...rest);
        }) as typeof stdin.write;
        const child = Object.assign(ee, {
          pid: myPid,
          stdin,
          stdout,
          stderr,
          get exitCode() { return exitCode; },
          signalCode: null as NodeJS.Signals | null,
          killed: false,
        }) as unknown as ChildProcess;
        stdin.on('data', () => {
          setTimeout(() => {
            stdout.write(JSON.stringify({ event: 'init', conversation_id: 'conv-p1-3-e2e', init: { cwd: req.cwd } }) + '\n');
            setTimeout(() => {
              stdout.write(JSON.stringify({ event: 'step_update', step_update: { step_type: 'user_input', state: 'DONE' } }) + '\n');
              setTimeout(() => {
                stdout.write(JSON.stringify({ event: 'step_update', step_update: { step_type: 'agent_response', state: 'ACTIVE', text_delta: `resp-${mySpawn}` } }) + '\n');
                stdout.write(JSON.stringify({ event: 'result', result: { conversation_id: 'conv-p1-3-e2e', response: `resp-${mySpawn}`, usage: { input_tokens: 100 * mySpawn, output_tokens: 10 } } }) + '\n');
              }, 110);
            }, 20);
          }, 220);
        });
        return {
          child,
          pid: myPid,
          effectiveCwd: req.cwd,
          async killTree() { closeChild(143); },
          async cleanup() {},
        };
      },
    };

    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, tracesDir, groupCommitMs: 1, idleSweepIntervalMs: 0 });
    await server.start();
    const admin = new KernelClient(sockPath);
    await admin.connect();
    const workerLifecycle = new PersistentWorkerLifecycleManager();
    const driver = new AgyStreamJsonDriver({ spawner, cancelGraceMs: 400 });
    const harnessRegistry = createHarnessDriverRegistry({
      includeBuiltins: false,
      drivers: [{ driver, aliases: ['agy', 'agy-cli', 'agy-stream-json'] }],
    });

    try {
      await admin.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle', model: 'agy-cli/gemini-4-neon', workDir: tmp },
      });

      const runOne = async (text: string, sessionId: string) => {
        await admin.request({
          op: 'inbox.post',
          message: { targetActorId: 'agent1', senderId: 'user', kind: 'user', payload: { text } },
        });
        return await runTurnLoop({
          dbPath,
          tracesDir,
          socketPath: sockPath,
          actorId: 'agent1',
          sessionId,
          runtimeMode: 'agy-cli',
          harnessRegistry,
          workerLifecycle,
          env: { ...process.env, HOME: tmp, LEAF_AGY_SEED_HOME: tmp },
        });
      };

      const r1 = await runOne('cold turn 1', 'sess-p13-1');
      assert.equal(r1.status, 'completed');
      const r2 = await runOne('epipe fallback turn 2', 'sess-p13-2');
      assert.equal(r2.status, 'completed');
      assert.equal(spawnCount, 2);

      const meta2 = JSON.parse(
        (db.raw.prepare(`SELECT meta FROM messages_meta WHERE id = 'msg:sess-p13-2:a1'`).get() as { meta: string }).meta,
      ) as Record<string, any>;
      assert.ok(
        meta2.timing.harnessSpawnMs >= 160,
        `Turn 2 cold fallback MUST measure true cold init >= 160ms (not premature 1ms warm ready), got ${meta2.timing.harnessSpawnMs}ms`,
      );
      assert.ok(meta2.timing.llmTtftMs >= 70, `Turn 2 llmTtftMs expected >= 70ms, got ${meta2.timing.llmTtftMs}ms`);
      assert.equal(meta2.timing.spawnReadyMeasured, undefined);
      assert.equal(
        meta2.timing.harnessSpawnMs + meta2.timing.thinkingMs + meta2.timing.toolExecMs,
        meta2.timing.turnWallMs,
      );
    } finally {
      await workerLifecycle.shutdown();
      await admin.close();
      await server.close();
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('Fail-closed WorkerCapabilityProxy & LEAF_SANDBOX_DENY_READ in direct API & native CLI modes', () => {
  it('direct-mode ToolExecutorBridge enforces WorkerCapabilityProxy with live executionLease and LEAF_SANDBOX_DENY_READ', async () => {
    const tmp = mkShortTmp('l4242-');
    const proxyDir = path.join(tmp, 'px');
    const secretDir = path.join(tmp, 'host-secrets');
    const secretFile = path.join(secretDir, 'cred.txt');
    fs.mkdirSync(proxyDir, { recursive: true });
    fs.mkdirSync(secretDir, { recursive: true });
    fs.writeFileSync(secretFile, 'SUPER_SECRET_TOKEN\n', 'utf8');

    const env = await setupRealKernel(tmp, 'root-secret-i4242');
    const wtSecretLink = path.join(env.workDir, 'link-cred.txt');
    const wtEditDenied = path.join(env.workDir, 'denied-edit.env');
    fs.symlinkSync(secretFile, wtSecretLink);
    fs.writeFileSync(wtEditDenied, 'SECRET=1\n', 'utf8');

    try {
      const acq = await env.bc.acquireTurn('w-direct-1', 'turn-direct-1');
      assert.equal(acq.ok, true);
      const leaseEpoch = acq.ok ? acq.leaseEpoch : 1;

      const observedReqs: SandboxExecRequest[] = [];
      let proxyChecksDuringBash: {
        killDenied: boolean;
        spoofedPostSenderId: string | null;
        compactOkWithLease: boolean;
        compactDeniedAfterLeaseClear: boolean;
      } | null = null;

      let bridgeRef: ReturnType<typeof createActorToolExecutor> | null = null;
      const spySandbox: SandboxDriver = {
        mode: 'local',
        async exec(req: SandboxExecRequest): Promise<SandboxExecResult> {
          observedReqs.push(req);
          const proxySock = req.env?.LEAF_CTX_PROXY_SOCK;
          assert.ok(proxySock, 'direct API worker bash MUST receive LEAF_CTX_PROXY_SOCK');
          assert.equal(req.env?.LEAF_KERNEL_SOCK, undefined, 'direct API worker bash MUST NOT receive raw LEAF_KERNEL_SOCK');
          assert.equal(req.env?.LEAF_ROOT_TOKEN_SECRET, undefined, 'LEAF_ROOT_TOKEN_SECRET MUST be stripped');
          assert.ok(
            req.policy.denyRead?.includes(secretDir),
            'LEAF_SANDBOX_DENY_READ from host env MUST be propagated into bash sandbox policy.denyRead',
          );
          assert.ok(
            req.policy.denyRead?.some((p) => p.endsWith('kernel.sock')),
            'upstream kernel.sock MUST be in bash sandbox policy.denyRead',
          );

          const proxyClient = new KernelClient(proxySock);
          await proxyClient.connect();
          try {
            let killDenied = false;
            try {
              await proxyClient.request({ op: 'actor.kill', actorId: 'agent1' });
            } catch (err) {
              killDenied = /PERMISSION_DENIED|not allowed/i.test(err instanceof Error ? err.message : String(err));
            }

            // Spoofing senderId='agent1' must be pinned to 'w-direct-1' by WorkerCapabilityProxy
            await proxyClient.request({
              op: 'inbox.post',
              message: {
                targetActorId: 'agent1',
                senderId: 'agent1',
                kind: 'message',
                payload: { text: 'hello via direct proxy' },
              },
            });
            const posted = env.ro.inbox.peek('agent1', 5);
            const spoofedPostSenderId = posted.find((m) => m.payload?.text === 'hello via direct proxy')?.senderId ?? null;

            // Self-compact succeeds while authoritative executionLease is active (overriding forged turnId/leaseEpoch)
            const compactRes = await proxyClient.request({
              op: 'compact.commit',
              compact: {
                actorId: 'w-direct-1',
                notes: [{ content: 'handoff summary' }],
                turnId: 'forged-turn',
                leaseEpoch: 9999,
              },
            });
            const compactOkWithLease = Boolean(compactRes);

            // Clearing executionLease mid-turn immediately blocks self-compact fail-closed
            bridgeRef?.setExecutionLease?.(null);
            let compactDeniedAfterLeaseClear = false;
            try {
              await proxyClient.request({
                op: 'compact.commit',
                compact: {
                  actorId: 'w-direct-1',
                  notes: [{ content: 'must fail' }],
                  turnId: 'turn-direct-1',
                  leaseEpoch,
                },
              });
            } catch (err) {
              compactDeniedAfterLeaseClear = /PERMISSION_DENIED|execution lease|active turn|stale/i.test(
                err instanceof Error ? err.message : String(err),
              );
            }

            proxyChecksDuringBash = {
              killDenied,
              spoofedPostSenderId,
              compactOkWithLease,
              compactDeniedAfterLeaseClear,
            };
          } finally {
            await proxyClient.close();
          }

          return {
            exitCode: 0,
            signal: null,
            stdout: 'spy-ok\n',
            stderr: '',
            timedOut: false,
            aborted: false,
            durationMs: 1,
            sandboxed: false,
            mode: 'local',
            backend: 'none',
          };
        },
      };

      const bridge = createActorToolExecutor({
        dbPath: env.dbPath,
        tracesDir: env.tracesDir,
        socketPath: env.sockPath,
        actorId: 'w-direct-1',
        actorKind: 'worker',
        parentId: 'agent1',
        actorWorkDir: env.workDir,
        sandbox: spySandbox,
        env: {
          PATH: process.env.PATH,
          LEAF_CTX_PROXY_DIR: proxyDir,
          LEAF_SANDBOX_DENY_READ: `${secretDir},denied-edit.env`,
          LEAF_ROOT_TOKEN_SECRET: 'root-secret-i4242',
        },
      });
      bridgeRef = bridge;
      bridge.setExecutionLease?.({ turnId: 'turn-direct-1', leaseEpoch });

      const batch = createToolBatch('a1');
      const bashOutcome = await bridge.executeCall(batch, {
        callId: 'c-bash-1',
        tool: 'bash',
        args: { command: 'echo hello' },
      });
      assert.equal(bashOutcome.record.isError, false, bashOutcome.record.text);
      assert.equal(observedReqs.length, 1);
      assert.ok(proxyChecksDuringBash);
      assert.equal(proxyChecksDuringBash!.killDenied, true, 'WorkerCapabilityProxy must deny actor.kill');
      assert.equal(proxyChecksDuringBash!.spoofedPostSenderId, 'w-direct-1', 'WorkerCapabilityProxy must pin senderId');
      assert.equal(proxyChecksDuringBash!.compactOkWithLease, true, 'compact.commit must succeed with active executionLease');
      assert.equal(
        proxyChecksDuringBash!.compactDeniedAfterLeaseClear,
        true,
        'compact.commit must fail closed once executionLease is cleared',
      );

      const usedProxySock = observedReqs[0]!.env?.LEAF_CTX_PROXY_SOCK!;
      assert.equal(fs.existsSync(usedProxySock), false, 'WorkerCapabilityProxy socket must be closed & unlinked after bash exits');

      // Verify LEAF_SANDBOX_DENY_READ is enforced on read & edit (both via pathEnv and via symlink)
      const readDeniedDirect = await bridge.executeCall(batch, {
        callId: 'c-read-1',
        tool: 'read',
        args: { path: secretFile },
      });
      assert.equal(readDeniedDirect.record.isError, true);
      assert.match(readDeniedDirect.record.text, /denyRead/);
      assert.doesNotMatch(readDeniedDirect.record.text, /SUPER_SECRET_TOKEN/);

      const readDeniedSymlink = await bridge.executeCall(batch, {
        callId: 'c-read-2',
        tool: 'read',
        args: { path: 'link-cred.txt' },
      });
      assert.equal(readDeniedSymlink.record.isError, true);
      assert.match(readDeniedSymlink.record.text, /denyRead/);

      const editDenied = await bridge.executeCall(batch, {
        callId: 'c-edit-1',
        tool: 'edit',
        args: { path: 'denied-edit.env', oldText: 'SECRET=1', newText: 'SECRET=2' },
      });
      assert.equal(editDenied.record.isError, true);
      assert.match(editDenied.record.text, /denyRead/);

      // Also verify process.env.LEAF_SANDBOX_DENY_READ is honored by executeBuiltinTool directly
      const procSecretFile = path.join(env.workDir, 'proc-env-secret.txt');
      fs.writeFileSync(procSecretFile, 'PROC_ENV_SECRET\n', 'utf8');
      const prevDenyRead = process.env.LEAF_SANDBOX_DENY_READ;
      process.env.LEAF_SANDBOX_DENY_READ = procSecretFile;
      try {
        const resProcDeny = await executeBuiltinTool(
          'read',
          { path: 'proc-env-secret.txt' },
          {
            worktreeRoot: env.workDir,
            writeScope: ['.'],
            sandbox: createSandboxDriver({ mode: 'local' }),
            actorId: 'w-direct-1',
            actorKind: 'worker',
            includeEnvDenyRead: false, // non-root MUST NOT be allowed to disable LEAF_SANDBOX_DENY_READ
          },
        );
        assert.equal(resProcDeny.isError, true);
        assert.match(resProcDeny.text, /denyRead/);
        assert.doesNotMatch(resProcDeny.text, /PROC_ENV_SECRET/);
      } finally {
        if (prevDenyRead === undefined) delete process.env.LEAF_SANDBOX_DENY_READ;
        else process.env.LEAF_SANDBOX_DENY_READ = prevDenyRead;
      }

      await env.bc.releaseTurn('w-direct-1', 'turn-direct-1', leaseEpoch);
    } finally {
      await env.cleanup();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('direct-mode executeBuiltinTool fails closed on proxy failure, rejects non-root opt-out, and preserves root ops', async () => {
    const tmp = mkShortTmp('l4242b-');
    const proxyDir = path.join(tmp, 'px');
    const poisonedProxyFile = path.join(tmp, 'not-a-dir');
    fs.mkdirSync(proxyDir, { recursive: true });
    fs.writeFileSync(poisonedProxyFile, 'poison', 'utf8');

    const env = await setupRealKernel(tmp, 'root-secret-i4242b');
    try {
      // 1. Proxy startup failure -> fail closed, sandbox.exec NEVER called
      let execCalls = 0;
      const failClosedSandbox: SandboxDriver = {
        mode: 'local',
        async exec(): Promise<SandboxExecResult> {
          execCalls += 1;
          throw new Error('sandbox.exec must not be called when proxy startup fails');
        },
      };
      const failRes = await executeBuiltinTool(
        'bash',
        { command: 'echo should-not-run' },
        {
          worktreeRoot: env.workDir,
          writeScope: ['.'],
          sandbox: failClosedSandbox,
          actorId: 'w-direct-1',
          actorKind: 'worker',
          parentId: 'agent1',
          env: { PATH: process.env.PATH, LEAF_KERNEL_SOCK: env.sockPath },
          pathEnv: { PATH: process.env.PATH, LEAF_CTX_PROXY_DIR: poisonedProxyFile },
        },
      );
      assert.equal(failRes.isError, true);
      assert.equal(failRes.exitCode, 1);
      assert.match(failRes.text, /worker capability proxy unavailable/i);
      assert.equal(execCalls, 0, 'sandbox.exec must NEVER execute when WorkerCapabilityProxy fails to start');

      // 2. Non-root passing useWorkerCapabilityProxy: false + spoofed LEAF_CTX_PROXY_SOCK=kernel.sock
      //    MUST still enforce fresh WorkerCapabilityProxy and strip LEAF_KERNEL_SOCK.
      let capturedWorkerEnv: NodeJS.ProcessEnv | undefined;
      const captureSandbox: SandboxDriver = {
        mode: 'local',
        async exec(req: SandboxExecRequest): Promise<SandboxExecResult> {
          capturedWorkerEnv = req.env;
          return {
            exitCode: 0,
            signal: null,
            stdout: 'ok',
            stderr: '',
            timedOut: false,
            aborted: false,
            durationMs: 1,
            sandboxed: false,
            mode: 'local',
            backend: 'none',
          };
        },
      };
      const workerOptOutRes = await executeBuiltinTool(
        'bash',
        { command: 'echo hi' },
        {
          worktreeRoot: env.workDir,
          writeScope: ['.'],
          sandbox: captureSandbox,
          actorId: 'w-direct-1',
          actorKind: 'worker',
          parentId: 'agent1',
          useWorkerCapabilityProxy: false,
          env: {
            PATH: process.env.PATH,
            LEAF_KERNEL_SOCK: env.sockPath,
            LEAF_CTX_PROXY_SOCK: env.sockPath, // spoofed!
          },
          pathEnv: { PATH: process.env.PATH, LEAF_CTX_PROXY_DIR: proxyDir },
        },
      );
      assert.equal(workerOptOutRes.isError, false, workerOptOutRes.text);
      assert.equal(capturedWorkerEnv?.LEAF_KERNEL_SOCK, undefined, 'non-root MUST NOT receive raw LEAF_KERNEL_SOCK');
      assert.ok(capturedWorkerEnv?.LEAF_CTX_PROXY_SOCK, 'non-root MUST receive fresh LEAF_CTX_PROXY_SOCK');
      assert.notEqual(capturedWorkerEnv?.LEAF_CTX_PROXY_SOCK, env.sockPath, 'spoofed kernel.sock proxy MUST be rejected');

      // 3. Root actor in direct API ToolExecutorBridge keeps full ROOT_ALLOWED_KERNEL_OPS + in-process mintRootToken
      let rootPolicyOk = false;
      let rootSecretLeaked = true;
      const rootSandbox: SandboxDriver = {
        mode: 'local',
        async exec(req: SandboxExecRequest): Promise<SandboxExecResult> {
          rootSecretLeaked = Boolean(req.env?.LEAF_ROOT_TOKEN_SECRET);
          const sock = req.env?.LEAF_CTX_PROXY_SOCK;
          assert.ok(sock, 'root direct API bridge uses scoped root capability proxy');
          const kc = new KernelClient(sock);
          await kc.connect();
          try {
            const actorRes = await kc.request({ op: 'actor.get', actorId: 'w-direct-1' });
            const resolvedActorId =
              (actorRes as { id?: string; actor?: { id?: string } }).id ??
              (actorRes as { actor?: { id?: string } }).actor?.id;
            assert.equal(resolvedActorId, 'w-direct-1');
            const policyRes = await kc.request({ op: 'policy.get' });
            rootPolicyOk = Boolean(policyRes);
          } finally {
            await kc.close();
          }
          return {
            exitCode: 0,
            signal: null,
            stdout: 'root-ok',
            stderr: '',
            timedOut: false,
            aborted: false,
            durationMs: 1,
            sandboxed: false,
            mode: 'local',
            backend: 'none',
          };
        },
      };
      const rootBridge = createActorToolExecutor({
        dbPath: env.dbPath,
        tracesDir: env.tracesDir,
        socketPath: env.sockPath,
        actorId: 'agent1',
        actorKind: 'root',
        actorWorkDir: env.workDir,
        sandbox: rootSandbox,
        env: {
          PATH: process.env.PATH,
          LEAF_CTX_PROXY_DIR: proxyDir,
          LEAF_ROOT_TOKEN_SECRET: 'root-secret-i4242b',
        },
      });
      const rootOutcome = await rootBridge.executeCall(createToolBatch('a-root'), {
        callId: 'c-root-1',
        tool: 'bash',
        args: { command: 'echo root' },
      });
      assert.equal(rootOutcome.record.isError, false, rootOutcome.record.text);
      assert.equal(rootPolicyOk, true, 'root actor must still execute privileged policy.get via in-process minted root token');
      assert.equal(rootSecretLeaked, false, 'LEAF_ROOT_TOKEN_SECRET must never leak into child env');
    } finally {
      await env.cleanup();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('executeNativeMode enforces WorkerCapabilityProxy for non-root workers (even without workerLifecycle/leaseEpoch), fails closed on proxy failure, and preserves root direct access', async () => {
    const tmp = mkShortTmp('l4243-');
    const proxyDir = path.join(tmp, 'px');
    const poisonedProxyFile = path.join(tmp, 'not-a-dir');
    fs.mkdirSync(proxyDir, { recursive: true });
    fs.writeFileSync(poisonedProxyFile, 'poison', 'utf8');

    const env = await setupRealKernel(tmp, 'root-secret-i4243');
    const workerActor = env.ro.actors.get('w-native-1')!;
    const rootActor = env.ro.actors.get('agent1')!;

    const makeExecCtx = (opts: {
      actor: typeof workerActor;
      driver: HarnessDriver;
      envObj: NodeJS.ProcessEnv;
      workerLifecycle?: PersistentWorkerLifecycleManager;
      turnId: string;
      leaseEpoch?: number;
    }) => {
      const registry = createHarnessDriverRegistry({
        includeBuiltins: false,
        defaultDriverId: opts.driver.id,
        drivers: [{ driver: opts.driver, aliases: ['agy'] }],
      });
      return {
        params: {
          actor: opts.actor,
          peekedInbox: [],
          store: env.ro,
          client: env.bc,
          tracesDir: env.tracesDir,
          sessionId: `sess-${opts.turnId}`,
          turnId: opts.turnId,
          ...(opts.leaseEpoch !== undefined ? { leaseEpoch: opts.leaseEpoch } : {}),
          reserveCents: 0,
          committedSeq: 0,
          sealedCalls: 0,
          readTraceBodies: {},
          turnAbort: new AbortController(),
          getInterrupted: () => ({ interrupted: false }),
          live: { emit() {}, emitDelta() {}, getIssueId: () => null, setIssueId() {} } as never,
          harnessRegistry: registry,
          harnessDriverId: opts.driver.id,
        },
        rawCli: 'agy',
        engine: 'pool:agy',
        driverId: opts.driver.id,
        ...(opts.workerLifecycle ? { workerLifecycle: opts.workerLifecycle } : {}),
        cwd: env.workDir,
        env: opts.envObj,
        localRuntime: null,
        resolvedModelRaw: 'agy/gemini-4-neon',
        resumeSessionId: null,
        prompt: 'hello',
        buildFreshNativePrompt: () => 'hello',
        timeoutMs: 10_000,
        watchdog: createTurnWatchdog(resolveTurnTimeoutPolicy({}), () => {}),
        stepInterrupt: createStepBoundaryInterruptController(50, () => {}),
        toolKeys: createActiveToolKeyTracker(),
        stepCollector: createTurnStepCollector(),
        toolNameByCallId: new Map<string, string>(),
        watchdogTimedOutReason: () => null,
      };
    };

    try {
      // 1. Non-root worker WITHOUT workerLifecycle and WITHOUT leaseEpoch:
      //    MUST still strip LEAF_KERNEL_SOCK, start WorkerCapabilityProxy, deny actor.kill,
      //    AND fail closed on compact.commit (because executionLease is null).
      let seenEnvNoLease: Record<string, string> | undefined;
      let killDeniedNoLease = false;
      let compactDeniedNoLease = false;
      const drvNoLease = makeStubNativeDriver({
        id: 'stub-i4243-nolease',
        async onOpen(openOpts) {
          seenEnvNoLease = openOpts.env;
          const proxySock = openOpts.env?.LEAF_CTX_PROXY_SOCK;
          assert.ok(proxySock, 'non-root native worker without lifecycle/leaseEpoch MUST still get LEAF_CTX_PROXY_SOCK');
          assert.equal(openOpts.env?.LEAF_KERNEL_SOCK, undefined, 'non-root native worker MUST NEVER receive raw LEAF_KERNEL_SOCK');
          const kc = new KernelClient(proxySock);
          await kc.connect();
          try {
            try {
              await kc.request({ op: 'actor.kill', actorId: 'agent1' });
            } catch (err) {
              killDeniedNoLease = /PERMISSION_DENIED|not allowed/i.test(err instanceof Error ? err.message : String(err));
            }
            try {
              await kc.request({
                op: 'compact.commit',
                compact: {
                  actorId: 'w-native-1',
                  notes: [{ content: 'x' }],
                },
              });
            } catch (err) {
              compactDeniedNoLease = /PERMISSION_DENIED|execution lease|active turn|stale/i.test(
                err instanceof Error ? err.message : String(err),
              );
            }
          } finally {
            await kc.close();
          }
        },
      });
      const resNoLease = await executeNativeMode(
        makeExecCtx({
          actor: workerActor,
          driver: drvNoLease,
          envObj: { PATH: process.env.PATH, LEAF_CTX_PROXY_DIR: proxyDir },
          turnId: 'turn-nolease',
        }),
      );
      assert.equal(resNoLease.exitCode, 0, resNoLease.stderr);
      assert.equal(killDeniedNoLease, true, 'proxy must block privileged actor.kill for non-root native worker');
      assert.equal(compactDeniedNoLease, true, 'proxy must fail closed on compact.commit when leaseEpoch is absent');
      assert.equal(
        fs.existsSync(seenEnvNoLease!.LEAF_CTX_PROXY_SOCK!),
        false,
        'non-retained native WorkerCapabilityProxy socket must be closed & unlinked after turn',
      );

      // 2. Non-root worker when WorkerCapabilityProxy startup fails (both with and without workerLifecycle/leaseEpoch):
      //    MUST fail closed with native_ctx_proxy_failed and NEVER call driver.open().
      let openCallsOnProxyFailure = 0;
      const drvFailClosed = makeStubNativeDriver({
        id: 'stub-i4243-failclosed',
        onOpen() {
          openCallsOnProxyFailure += 1;
        },
      });
      const lifecycle = new PersistentWorkerLifecycleManager();
      const resFailWithLease = await executeNativeMode(
        makeExecCtx({
          actor: workerActor,
          driver: drvFailClosed,
          envObj: { PATH: process.env.PATH, LEAF_CTX_PROXY_DIR: poisonedProxyFile },
          workerLifecycle: lifecycle,
          turnId: 'turn-fail-1',
          leaseEpoch: 1,
        }),
      );
      assert.equal(resFailWithLease.exitCode, 1);
      assert.match(resFailWithLease.stderr, /native_ctx_proxy_failed/);

      const resFailWithoutLease = await executeNativeMode(
        makeExecCtx({
          actor: workerActor,
          driver: drvFailClosed,
          envObj: { PATH: process.env.PATH, LEAF_CTX_PROXY_DIR: poisonedProxyFile },
          turnId: 'turn-fail-2',
        }),
      );
      assert.equal(resFailWithoutLease.exitCode, 1);
      assert.match(resFailWithoutLease.stderr, /native_ctx_proxy_failed/);
      assert.equal(openCallsOnProxyFailure, 0, 'driver.open() MUST NEVER be called when WorkerCapabilityProxy fails to start');

      // 3. Non-root worker WITH workerLifecycle + valid leaseEpoch:
      //    starts proxy, strips LEAF_KERNEL_SOCK, and stamps authoritative lease on compact.commit.
      const acqNative = await env.bc.acquireTurn('w-native-1', 'turn-leased-1');
      assert.equal(acqNative.ok, true);
      const nativeEpoch = acqNative.ok ? acqNative.leaseEpoch : 1;
      let compactOkWithLease = false;
      const drvWithLease = makeStubNativeDriver({
        id: 'stub-i4243-leased',
        async onOpen(openOpts) {
          assert.equal(openOpts.env?.LEAF_KERNEL_SOCK, undefined);
          assert.ok(openOpts.env?.LEAF_CTX_PROXY_SOCK);
          const kc = new KernelClient(openOpts.env!.LEAF_CTX_PROXY_SOCK!);
          await kc.connect();
          try {
            const res = await kc.request({
              op: 'compact.commit',
              compact: {
                actorId: 'w-native-1',
                notes: [{ content: 'ok' }],
                turnId: 'forged-turn',
                leaseEpoch: 9999,
              },
            });
            compactOkWithLease = Boolean(res);
          } finally {
            await kc.close();
          }
        },
      });
      const resWithLease = await executeNativeMode(
        makeExecCtx({
          actor: workerActor,
          driver: drvWithLease,
          envObj: { PATH: process.env.PATH, LEAF_CTX_PROXY_DIR: proxyDir },
          workerLifecycle: lifecycle,
          turnId: 'turn-leased-1',
          leaseEpoch: nativeEpoch,
        }),
      );
      assert.equal(resWithLease.exitCode, 0, resWithLease.stderr);
      assert.equal(compactOkWithLease, true, 'compact.commit must succeed with authoritative leaseEpoch');
      await env.bc.releaseTurn('w-native-1', 'turn-leased-1', nativeEpoch);

      // 4. Root actor in executeNativeMode WITHOUT workerLifecycle/leaseEpoch (and even with unwritable proxy dir):
      //    preserves legitimate direct LEAF_KERNEL_SOCK semantics unaffected.
      let rootSeenEnv: Record<string, string> | undefined;
      const drvRoot = makeStubNativeDriver({
        id: 'stub-i4243-root',
        onOpen(openOpts) {
          rootSeenEnv = openOpts.env;
        },
      });
      const resRoot = await executeNativeMode(
        makeExecCtx({
          actor: rootActor,
          driver: drvRoot,
          envObj: {
            PATH: process.env.PATH,
            LEAF_CTX_PROXY_DIR: poisonedProxyFile,
            LEAF_ROOT_TOKEN_SECRET: 'root-secret-i4243',
          },
          turnId: 'turn-root-direct',
        }),
      );
      assert.equal(resRoot.exitCode, 0, resRoot.stderr);
      assert.equal(rootSeenEnv?.LEAF_KERNEL_SOCK, env.sockPath, 'root actor must retain direct LEAF_KERNEL_SOCK semantics');
      assert.equal(rootSeenEnv?.LEAF_ROOT_TOKEN_SECRET, undefined, 'LEAF_ROOT_TOKEN_SECRET must still never leak');
    } finally {
      await env.cleanup();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('direct-mode ToolExecutorBridge handles setExecutionLease(null) + forceClose() during proxy startup without entering sandbox.exec or leaking sockets', async () => {
    const tmp = mkShortTmp('l4242r-');
    const proxyDir = path.join(tmp, 'px');
    fs.mkdirSync(proxyDir, { recursive: true });

    const env = await setupRealKernel(tmp, 'root-secret-i4242r');
    try {
      // 1. Race A: setExecutionLease(null) + await forceClose() immediately while startRunnerCtxProxy is still in flight
      let execCallsA = 0;
      const sandboxA: SandboxDriver = {
        mode: 'local',
        async exec(): Promise<SandboxExecResult> {
          execCallsA += 1;
          throw new Error('sandbox.exec must NEVER run after forceClose() during proxy startup');
        },
      };
      const bridgeA = createActorToolExecutor({
        dbPath: env.dbPath,
        tracesDir: env.tracesDir,
        socketPath: env.sockPath,
        actorId: 'w-direct-1',
        actorKind: 'worker',
        parentId: 'agent1',
        actorWorkDir: env.workDir,
        sandbox: sandboxA,
        env: {
          PATH: process.env.PATH,
          LEAF_CTX_PROXY_DIR: proxyDir,
        },
      });
      bridgeA.setExecutionLease?.({ turnId: 'turn-race-a', leaseEpoch: 1 });

      const batchA = createToolBatch('a-race-a');
      const callPromiseA = bridgeA.executeCall(batchA, {
        callId: 'c-race-a-1',
        tool: 'bash',
        args: { command: 'echo race-a' },
      });
      // Synchronously revoke lease and forceClose BEFORE startRunnerCtxProxy finishes listening
      bridgeA.setExecutionLease?.(null);
      await bridgeA.forceClose?.();

      // Immediately after forceClose() resolves, zero proxy sockets may remain on disk
      assert.deepEqual(
        fs.readdirSync(proxyDir),
        [],
        'forceClose() must await & close/unlink any in-flight starting WorkerCapabilityProxy sockets before resolving',
      );
      const outcomeA = await callPromiseA;
      assert.equal(outcomeA.record.isError, true);
      assert.match(outcomeA.record.text, /closed|revoked/i);
      assert.equal(execCallsA, 0, 'sandbox.exec must NEVER be entered when forceClose() occurs during proxy startup');
      assert.deepEqual(fs.readdirSync(proxyDir), [], 'no proxy socket may survive after failed startup');

      // Subsequent calls after forceClose() must be rejected immediately without spawning proxy or sandbox
      const afterCloseOutcome = await bridgeA.executeCall(batchA, {
        callId: 'c-race-a-2',
        tool: 'bash',
        args: { command: 'echo after-close' },
      });
      assert.equal(afterCloseOutcome.record.isError, true);
      assert.match(afterCloseOutcome.record.text, /tool executor is closed/i);
      assert.equal(execCallsA, 0);
      assert.deepEqual(fs.readdirSync(proxyDir), []);

      // 2. Race B: setExecutionLease(null) alone (without forceClose) during proxy startup -> fail closed, no sandbox.exec, no leaked socket
      let execCallsB = 0;
      const sandboxB: SandboxDriver = {
        mode: 'local',
        async exec(): Promise<SandboxExecResult> {
          execCallsB += 1;
          throw new Error('sandbox.exec must NEVER run when execution lease is revoked during proxy startup');
        },
      };
      const bridgeB = createActorToolExecutor({
        dbPath: env.dbPath,
        tracesDir: env.tracesDir,
        socketPath: env.sockPath,
        actorId: 'w-direct-1',
        actorKind: 'worker',
        parentId: 'agent1',
        actorWorkDir: env.workDir,
        sandbox: sandboxB,
        env: {
          PATH: process.env.PATH,
          LEAF_CTX_PROXY_DIR: proxyDir,
        },
      });
      bridgeB.setExecutionLease?.({ turnId: 'turn-race-b', leaseEpoch: 2 });

      const batchB = createToolBatch('a-race-b');
      const callPromiseB = bridgeB.executeCall(batchB, {
        callId: 'c-race-b-1',
        tool: 'bash',
        args: { command: 'echo race-b' },
      });
      bridgeB.setExecutionLease?.(null);

      const outcomeB = await callPromiseB;
      assert.equal(outcomeB.record.isError, true);
      assert.match(outcomeB.record.text, /execution lease revoked/i);
      assert.equal(execCallsB, 0, 'sandbox.exec must NEVER be entered when execution lease is revoked during proxy startup');
      assert.deepEqual(fs.readdirSync(proxyDir), [], 'revoked-lease proxy socket must be closed & unlinked immediately');

      // 3. Race C: execution lease superseded by a newer epoch during proxy startup -> fail closed, no sandbox.exec
      bridgeB.setExecutionLease?.({ turnId: 'turn-race-c-old', leaseEpoch: 3 });
      const callPromiseC = bridgeB.executeCall(batchB, {
        callId: 'c-race-c-1',
        tool: 'bash',
        args: { command: 'echo race-c' },
      });
      bridgeB.setExecutionLease?.({ turnId: 'turn-race-c-new', leaseEpoch: 4 });

      const outcomeC = await callPromiseC;
      assert.equal(outcomeC.record.isError, true);
      assert.match(outcomeC.record.text, /execution lease revoked/i);
      assert.equal(execCallsB, 0, 'sandbox.exec must NEVER be entered when execution lease is superseded during proxy startup');
      assert.deepEqual(fs.readdirSync(proxyDir), [], 'superseded-lease proxy socket must be closed & unlinked immediately');
      await bridgeB.forceClose?.();
    } finally {
      await env.cleanup();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

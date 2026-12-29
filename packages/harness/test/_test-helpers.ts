import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { pathToFileURL } from 'node:url';
import {
  BUILTIN_CLI_PROVIDER_SPECS,
  type CancelReason,
  type CliProviderSpec,
  type ControlOutcome,
  type HarnessCapabilities,
  type HarnessEvent,
  type HarnessSessionSpi,
  type ProcessSpawnRequest,
  type ProcessSpawner,
  type RawRecord,
  type RuntimeEventBody,
  type SpawnedProcessHandle,
} from '../src/index.ts';
import type { createHarnessSession } from '../src/index.ts';

export interface TempDirTracker {
  mkTmp(prefix: string): string;
  track(dir: string): string;
  cleanup(): void;
}

export function createTempDirTracker(): TempDirTracker {
  const dirs: string[] = [];
  return {
    mkTmp(prefix: string): string {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
      dirs.push(dir);
      return dir;
    },
    track(dir: string): string {
      dirs.push(dir);
      return dir;
    },
    cleanup(): void {
      for (const dir of dirs.splice(0)) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  };
}

export interface Deferred<T = void> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T | PromiseLike<T>) => void;
}

export function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

export interface FakeChildControl {
  readonly stdout: PassThrough;
  readonly stderr: PassThrough;
  readonly stdin: PassThrough;
  readonly child: ChildProcess;
  close(code: number | null, signal?: NodeJS.Signals | null): void;
}

export function createFakeChild(pid = 42424): FakeChildControl {
  const ee = new EventEmitter() as EventEmitter & {
    pid: number;
    stdin: PassThrough;
    stdout: PassThrough;
    stderr: PassThrough;
    exitCode: number | null;
    signalCode: NodeJS.Signals | null;
    killed: boolean;
    kill: () => boolean;
  };
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  ee.pid = pid;
  ee.stdin = stdin;
  ee.stdout = stdout;
  ee.stderr = stderr;
  ee.exitCode = null;
  ee.signalCode = null;
  ee.killed = false;
  ee.kill = () => {
    ee.killed = true;
    return true;
  };
  let closed = false;
  return {
    stdout,
    stderr,
    stdin,
    child: ee as unknown as ChildProcess,
    close(code: number | null, signal: NodeJS.Signals | null = null) {
      if (closed) return;
      closed = true;
      ee.exitCode = code;
      ee.signalCode = signal;
      stdout.end();
      stderr.end();
      ee.emit('exit', code, signal);
      ee.emit('close', code, signal);
    },
  };
}

export function createScriptedSpawner(
  onSpawn: (req: ProcessSpawnRequest, ctrl: FakeChildControl) => void,
  opts?: { basePid?: number; onKillTree?: (ctrl: FakeChildControl) => void },
): ProcessSpawner {
  let nextPid = opts?.basePid ?? 42400;
  return {
    kind: 'local',
    async spawn(req: ProcessSpawnRequest): Promise<SpawnedProcessHandle> {
      const ctrl = createFakeChild(++nextPid);
      onSpawn(req, ctrl);
      return {
        child: ctrl.child,
        pid: ctrl.child.pid,
        effectiveCwd: req.cwd,
        async killTree() {
          if (opts?.onKillTree) opts.onKillTree(ctrl);
          else ctrl.close(null, 'SIGTERM');
        },
        async cleanup() {},
      };
    },
  };
}

export async function withTmpDir<T>(prefix: string, fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

export async function writeExecutableScript(dir: string, filename: string, body: string): Promise<string> {
  const filePath = path.join(dir, filename);
  await fsp.writeFile(filePath, body, { mode: 0o755 });
  return filePath;
}

export function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function getBuiltinCliSpec(provider: string): CliProviderSpec {
  const spec = BUILTIN_CLI_PROVIDER_SPECS.find((s) => s.provider === provider);
  assert.ok(spec, `missing builtin CLI spec for ${provider}`);
  return spec;
}

export function waitForEvent(
  session: ReturnType<typeof createHarnessSession>,
  predicate: (ev: HarnessEvent) => boolean,
  timeoutMs = 8_000,
): Promise<HarnessEvent> {
  return new Promise<HarnessEvent>((resolve, reject) => {
    let done = false;
    let unsub: (() => void) | null = null;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      unsub?.();
      reject(new Error(`Timed out after ${timeoutMs}ms waiting for event`));
    }, timeoutMs);
    timer.unref?.();
    unsub = session.events(
      (ev) => {
        if (done) return;
        if (predicate(ev)) {
          done = true;
          clearTimeout(timer);
          unsub?.();
          resolve(ev);
        }
      },
      { afterSeq: 0 },
    );
  });
}

export function createCapturingSpawner(
  stdoutLines: readonly string[] = [],
  opts?: { onStdinFinish?: boolean; exitCode?: number },
): {
  readonly spawner: ProcessSpawner;
  readonly spawns: ProcessSpawnRequest[];
} {
  const spawns: ProcessSpawnRequest[] = [];
  const exitCode = opts?.exitCode ?? 0;
  const spawner = createScriptedSpawner((req, ctrl) => {
    spawns.push(req);
    const emitAndClose = () => {
      for (const line of stdoutLines) {
        ctrl.stdout.write(`${line}\n`);
      }
      ctrl.close(exitCode, null);
    };
    if (opts?.onStdinFinish) {
      ctrl.stdin.on('finish', emitAndClose);
    } else {
      setImmediate(emitAndClose);
    }
  });
  return { spawner, spawns };
}

export function waitForTurnEnded(
  sess: ReturnType<typeof createHarnessSession>,
): Promise<Extract<HarnessEvent, { type: 'turn_ended' }>> {
  return new Promise((resolve) => {
    const unsub = sess.events(
      (ev) => {
        if (ev.type === 'turn_ended') {
          unsub();
          resolve(ev);
        }
      },
      { afterSeq: 0 },
    );
  });
}

export const DEFAULT_FAKE_SPI_CAPS: HarnessCapabilities = {
  transport: 'in-process',
  supportsResume: true,
  supportsFork: false,
  supportsSteer: 'cancel_resend',
  supportsInteractiveApprovals: false,
  supportsUserQuestions: false,
  supportsArtifacts: true,
  attribution: 'none',
  queue: { durable: false },
  refusedOptions: {},
};

export interface FakeSessionSpiOptions {
  driverId?: string;
  rootSessionId?: string;
  externalSessionId?: string;
  capabilities?: Partial<HarnessCapabilities>;
  disposeDeferred?: Deferred<void>;
  emitTurnStartedOnPrompt?: boolean | 'spontaneous' | 'request_only';
  onAbort?: (reason: CancelReason, emitFrame: (events: readonly RuntimeEventBody[]) => void) => Promise<ControlOutcome> | ControlOutcome | void;
}

export function createFakeSessionSpi(opts: FakeSessionSpiOptions = {}) {
  const rootSessionId = opts.rootSessionId ?? 'root-test';
  const capabilities: HarnessCapabilities = { ...DEFAULT_FAKE_SPI_CAPS, ...opts.capabilities };
  let seq = 0;
  const records: RawRecord[] = [];
  const observers = new Set<(r: RawRecord) => void>();
  const calls = {
    prompt: [] as string[],
    steer: [] as string[],
    queue: [] as string[],
    withdraw: [] as string[],
    abort: [] as CancelReason[],
    setPermissionMode: [] as string[],
    stopTask: [] as string[],
    dispose: 0,
  };

  const emitRecord = (rec: RawRecord) => {
    records.push(rec);
    for (const obs of [...observers]) obs(rec);
  };
  const nextSeq = () => ++seq;
  const emitFrame = (
    events: readonly RuntimeEventBody[],
    frameOpts: { sessionId?: string; agentPath?: readonly string[] } = {},
  ) => {
    const s = nextSeq();
    emitRecord({
      kind: 'frame',
      sessionId: frameOpts.sessionId ?? rootSessionId,
      agentPath: frameOpts.agentPath ?? [],
      seq: s,
      receivedAt: 1_000 + s * 10,
      frameType: 'test/frame',
      native: { seq: s },
      events,
    });
  };
  const emitPromptRequest = (inputId: string, text: string) => {
    const s = nextSeq();
    emitRecord({
      kind: 'request',
      sessionId: rootSessionId,
      agentPath: [],
      seq: s,
      receivedAt: 1_000 + s * 10,
      id: inputId,
      direction: 'toRuntime',
      body: { op: 'prompt', inputId, text },
    });
  };

  const spi: HarnessSessionSpi = {
    driverId: opts.driverId ?? 'fake-test-spi',
    rootSessionId,
    externalSessionId: opts.externalSessionId ?? 'ext-test',
    capabilities,
    async prompt(input): Promise<ControlOutcome> {
      calls.prompt.push(input.inputId);
      if (opts.emitTurnStartedOnPrompt === 'request_only') {
        emitPromptRequest(input.inputId, input.text);
      } else if (opts.emitTurnStartedOnPrompt === 'spontaneous') {
        emitFrame([{ type: 'turn_started', spontaneous: true }]);
      } else if (opts.emitTurnStartedOnPrompt !== false) {
        emitFrame([{ type: 'turn_started', inputId: input.inputId }]);
      }
      return { ok: true, requestId: input.inputId };
    },
    async steer(input): Promise<ControlOutcome> {
      calls.steer.push(input.inputId);
      return { ok: true, requestId: input.inputId };
    },
    async queue(input): Promise<ControlOutcome> {
      calls.queue.push(input.inputId);
      return { ok: true, requestId: input.inputId };
    },
    async withdraw(inputId): Promise<ControlOutcome> {
      calls.withdraw.push(inputId);
      return { ok: true, requestId: inputId };
    },
    abort(reason: CancelReason = 'stop'): Promise<ControlOutcome> {
      calls.abort.push(reason);
      if (opts.onAbort) {
        const res = opts.onAbort(reason, emitFrame);
        if (res) return Promise.resolve(res);
      }
      return Promise.resolve({ ok: true, requestId: `abort-${calls.abort.length}` });
    },
    async setPermissionMode(mode): Promise<ControlOutcome> {
      calls.setPermissionMode.push(mode);
      return { ok: true, requestId: `perm-${calls.setPermissionMode.length}` };
    },
    async stopTask(taskId): Promise<ControlOutcome> {
      calls.stopTask.push(taskId);
      return { ok: true, requestId: `stop-${taskId}` };
    },
    setInteractionHandler() {},
    subscribeRaw(obs, subOpts) {
      observers.add(obs);
      if (subOpts?.afterSeq !== undefined) {
        for (const r of records) if (r.seq > subOpts.afterSeq) obs(r);
      }
      return () => {
        observers.delete(obs);
      };
    },
    records: () => records,
    async dispose() {
      calls.dispose += 1;
      if (opts.disposeDeferred) await opts.disposeDeferred.promise;
    },
  };

  return { spi, emitFrame, emitRecord, emitPromptRequest, nextSeq, calls };
}

/**
 * Resolves a subpath inside `@botiverse/oar/dist/` with linked-worktree `.git` fallback
 * (mirrors `packages/harness/src/oar/external-bridge.ts`).
 */
export function resolveOarDistSubpathUrl(relPath: string): string {
  try {
    return new URL(relPath, import.meta.resolve('@botiverse/oar')).href;
  } catch {
    let dir = process.cwd();
    for (let i = 0; i < 8; i++) {
      const gitPath = path.join(dir, '.git');
      try {
        const stat = fs.statSync(gitPath);
        if (stat.isFile()) {
          const gitdirMatch = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(gitPath, 'utf8'));
          if (gitdirMatch) {
            const gitdir = path.resolve(dir, gitdirMatch[1].trim());
            const commondirFile = path.join(gitdir, 'commondir');
            const commonGitDir = fs.existsSync(commondirFile)
              ? path.resolve(gitdir, fs.readFileSync(commondirFile, 'utf8').trim())
              : path.resolve(gitdir, '..', '..');
            const mainRoot = path.dirname(commonGitDir);
            const candidate = path.join(mainRoot, 'node_modules', '@botiverse', 'oar', 'dist', relPath);
            if (fs.existsSync(candidate)) {
              return pathToFileURL(candidate).href;
            }
          }
        }
      } catch {
        // continue walking up
      }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    throw new Error(`Cannot resolve @botiverse/oar subpath "${relPath}" from cwd or linked worktree main root`);
  }
}

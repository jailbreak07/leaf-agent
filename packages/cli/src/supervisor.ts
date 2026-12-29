import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { enableCliCompileCache, isDistTreeFresh } from '../bin/cli-runtime.mjs';
import {
  isContainerIsolatedBoundary,
  isWindowsNamedPipe,
  provisionInstanceHmacSecrets,
  readEnvVar,
  readProcessIdentity,
  resolveLeafRuntimeRoot,
  shouldRequireSandboxedDelegate,
  shouldRunnerOwnWorktreeGc,
  type LocalRuntimeRunnersState,
  type ProcessIdentity,
  killProcessGroupBestEffort,
  reapProcessTree,
  sendGracefulShutdown,
  RotatingLog,
  StallSampler,
  serviceLogName,
} from '../../platform/src/index.ts';
import { createStartupAbortedError, resolveHealthzProbeUrl } from './local-runtime-state.ts';
import { withLocalRuntimeStartup, removeLocalInlineRuntimeState, writeLocalInlineRuntimeState } from './local-lifecycle.ts';
import type { WorktreeGcCoordinatorHandle } from '../../runner/src/index.ts';
import { buildKernelReadyInfo, buildLeafStackEnv, ensureLeafDataPermissions, resolveStackKernelAuthToken, type LeafUpConfig } from './config.ts';
export { runLeafUpCli, startLeafStack } from './up.ts';

const __filename = fileURLToPath(import.meta.url);
const REPO_ROOT = resolveLeafRuntimeRoot(import.meta.url, '../../..');
const CODE_EXT = path.extname(__filename) === '.js' ? '.js' : '.ts';
// The root launcher enables this before importing the CLI. Keep the supervisor
// safe when imported directly by tests or another host process as well.
enableCliCompileCache();

function resolveChildEntry(packageName: string, fileName: string): string {
  // Re-evaluate at each spawn. Long-lived supervisors can survive source edits
  // and must not keep launching a dist tree that became stale after startup.
  if (CODE_EXT === '.js' || isDistTreeFresh(REPO_ROOT)) {
    return path.join(REPO_ROOT, 'packages', packageName, 'dist', `${fileName}.js`);
  }
  return path.join(REPO_ROOT, 'packages', packageName, 'src', `${fileName}.ts`);
}

export interface ManagedChildExit {
  code: number | null;
  signal: NodeJS.Signals | null;
  error?: Error;
}

export interface ManagedChild {
  name: string;
  role: 'kernel' | 'runner' | 'gateway';
  child: ChildProcess;
  pid: number;
  detached: boolean;
  exited: boolean;
  exitPromise: Promise<ManagedChildExit>;
  appendOutput?: (stream: 'stdout' | 'stderr', line: string) => void;
}

export interface StackExitInfo {
  readonly forced?: boolean;
  readonly reason: string;
  readonly unexpected: boolean;
  readonly child?: string;
  readonly role?: ManagedChild['role'];
  readonly code?: number | null;
  readonly signal?: NodeJS.Signals | null;
  readonly error?: string;
}

export interface ReadyInfo {
  event: 'leaf.ready';
  ts: number;
  mode: LeafUpConfig['mode'];
  worktreeGcMounted?: boolean;
  gateway: {
    url: string;
    pid: number;
  };
  kernel: {
    /** In-process only, never serialized in leaf.ready. */
    readonly authToken?: string;
    pid: number;
    socketPath: string;
    stateDbPath: string;
    tracesDir: string;
  };
  runners: Array<{
    id: string;
    pid: number;
  }>;
  config: {
    // Compatibility for local-inline.ts, which still serializes this optional ready-payload key.
    worktreeDriver?: never;
    sandboxMode: string;
    admissionMode: string;
    toolRetentionDays: number;
  };
}

function emitJson(obj: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

export function spawnManaged(
  name: string,
  role: ManagedChild['role'],
  entryScript: string,
  env: NodeJS.ProcessEnv,
  opts: { execPath?: string; args?: string[]; detached?: boolean } = {},
): ManagedChild {
  const execPath = opts.execPath ?? process.execPath;
  const args = opts.args ?? [entryScript];
  const detached = opts.detached ?? process.platform !== 'win32';
  const child = spawn(execPath, args, {
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    detached,
    windowsHide: true,
  });

  let exited = false;
  let errRl: readline.Interface | null = null;
  let resolveExit!: (exit: ManagedChildExit) => void;
  const exitPromise = new Promise<ManagedChildExit>((resolve) => {
    resolveExit = resolve;
  });

  const settleExit = (exit: ManagedChildExit): void => {
    if (exited) return;
    exited = true;
    errRl?.close();
    resolveExit(exit);
  };

  child.once('exit', (code, signal) => {
    settleExit({ code, signal });
  });
  child.once('error', (error) => {
    settleExit({ code: null, signal: null, error });
  });

  if (!child.pid) {
    throw new Error(`Failed to spawn ${name} (${entryScript})`);
  }

  const managed: ManagedChild = {
    name,
    role,
    child,
    pid: child.pid,
    detached,
    get exited() {
      return exited;
    },
    set exited(v: boolean) {
      exited = v;
    },
    exitPromise,
  };
  const dataDir = env.LEAF_DATA_DIR?.trim();
  const serviceLog = dataDir ? new RotatingLog(path.join(dataDir, 'logs', `${serviceLogName(name)}.log`)) : null;
  managed.appendOutput = (stream, line) => {
    serviceLog?.append(`${new Date().toISOString()} ${stream} ${line}\n`);
  };

  if (child.stderr) {
    errRl = readline.createInterface({ input: child.stderr });
    errRl.on('line', (line) => {
      if (line.trim()) {
        managed.appendOutput?.('stderr', line);
        process.stderr.write(
          `${JSON.stringify({
            event: 'child.stderr',
            ts: Date.now(),
            child: name,
            pid: managed.pid,
            line,
          })}\n`,
        );
      }
    });
  }

  return managed;
}

function waitForJsonEvent<T extends Record<string, unknown>>(
  managed: ManagedChild,
  expectedEvent: string,
  timeoutMs: number,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (!managed.child.stdout) {
      reject(new Error(`${managed.name} stdout is not piped`));
      return;
    }

    let settled = false;
    const rl = readline.createInterface({ input: managed.child.stdout });

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      rl.close();
      reject(new Error(`Timed out waiting ${timeoutMs}ms for ${managed.name} event "${expectedEvent}"`));
    }, timeoutMs);

    const onLine = (line: string) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      managed.appendOutput?.('stdout', trimmed);
      try {
        const parsed = JSON.parse(trimmed) as Record<string, unknown>;
        if (parsed.event === expectedEvent) {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(parsed as T);
        }
      } catch {
        // Ignore non-JSON log lines during boot
      }
    };

    rl.on('line', onLine);

    managed.exitPromise.then(({ code, signal }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rl.close();
      reject(
        new Error(
          `${managed.name} exited prematurely before "${expectedEvent}" (code=${code}, signal=${signal})`,
        ),
      );
    });
  });
}

export { resolveHealthzProbeUrl };

export async function waitForHealthz(
  gatewayUrl: string,
  timeoutMs: number,
  fetchFn: typeof fetch = globalThis.fetch,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  const healthUrl = resolveHealthzProbeUrl(gatewayUrl);
  let lastError = 'unknown';

  while (Date.now() < deadline) {
    try {
      const res = await fetchFn(healthUrl, { signal: AbortSignal.timeout(1500) });
      if (res.ok) {
        const body = (await res.json()) as { ok?: boolean };
        if (body.ok) return;
        lastError = `healthz returned ok=${String(body.ok)}`;
      } else {
        lastError = `HTTP ${res.status}`;
      }
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
    await new Promise((r) => setTimeout(r, 40));
  }

  throw new Error(`Gateway /healthz did not become ready within ${timeoutMs}ms (${lastError})`);
}

export interface SupervisorRunnerShutdownBudgets {
  readonly reserveMs: number;
  readonly runnerStopBudgetMs: number;
  readonly drainGraceMs: number;
  readonly abortGraceMs: number;
}

/**
 * Splits supervisor `shutdownTimeoutMs` across multi-process stage reserves and
 * runner two-phase graceful drain (80% Phase 1 drain, 20% Phase 2 abort) so in-flight
 * turns transition `draining -> aborting` (`drain_timeout`) and settle before `stopChild`
 * escalates to `SIGKILL`.
 */
export function computeSupervisorRunnerShutdownBudgets(
  shutdownTimeoutMs: number,
): SupervisorRunnerShutdownBudgets {
  const budget = Math.max(100, Math.floor(shutdownTimeoutMs));
  const reserveMs = Math.min(200, budget * 0.04);
  const runnerStopBudgetMs = Math.max(0, Math.floor(budget - 2.5 * reserveMs));
  const childExitReserveMs = Math.min(150, Math.floor(runnerStopBudgetMs * 0.08));
  const runnerDrainAbortBudgetMs = Math.max(0, runnerStopBudgetMs - childExitReserveMs);
  const drainGraceMs = Math.floor(runnerDrainAbortBudgetMs * 0.8);
  const abortGraceMs = Math.max(0, runnerDrainAbortBudgetMs - drainGraceMs);
  return {
    reserveMs,
    runnerStopBudgetMs,
    drainGraceMs,
    abortGraceMs,
  };
}

/** Returns true if the supervisor escalated to SIGKILL. */
export async function stopChild(managed: ManagedChild, timeoutMs: number): Promise<boolean> {
  if (managed.exited) return false;

  sendGracefulShutdown(managed.child, 'supervisor_shutdown');

  let graceTimer: ReturnType<typeof setTimeout> | undefined;
  const exitedGracefully = await Promise.race([
    managed.exitPromise.then(() => true),
    new Promise<boolean>((resolve) => {
      graceTimer = setTimeout(() => resolve(false), timeoutMs);
      graceTimer.unref?.();
    }),
  ]).finally(() => {
    if (graceTimer !== undefined) clearTimeout(graceTimer);
  });

  if (!exitedGracefully && !managed.exited) {
    if (process.platform === 'win32') {
      reapProcessTree(managed.pid, { graceMs: 50, detached: managed.detached });
      try {
        managed.child.kill('SIGKILL');
      } catch {
        // Already dead
      }
    } else {
      const signaled = killProcessGroupBestEffort(managed.pid, 'SIGKILL', managed.detached);
      if (!signaled) {
        try {
          managed.child.kill('SIGKILL');
        } catch {
          // Already dead
        }
      }
    }
    let killWaitTimer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      managed.exitPromise,
      new Promise<void>((resolve) => {
        killWaitTimer = setTimeout(resolve, 2_000);
        killWaitTimer.unref?.();
      }),
    ]).finally(() => {
      if (killWaitTimer !== undefined) clearTimeout(killWaitTimer);
    });
    return true;
  }
  return false;
}

export interface RunnerRestartPolicy {
  readonly baseBackoffMs: number;
  readonly maxBackoffMs: number;
  readonly maxRestartsInWindow: number;
  readonly restartWindowMs: number;
  readonly circuitCooldownMs: number;
  readonly maxCircuitCooldownMs: number;
}

export const DEFAULT_RUNNER_RESTART_POLICY: RunnerRestartPolicy = {
  baseBackoffMs: 500,
  maxBackoffMs: 30_000,
  maxRestartsInWindow: 5,
  restartWindowMs: 60_000,
  circuitCooldownMs: 60_000,
  maxCircuitCooldownMs: 300_000,
};

export interface RunnerRestartDecision {
  readonly action: 'restart' | 'circuit_open';
  readonly attempt: number;
  readonly backoffMs: number;
  readonly restartsInWindow: number;
  readonly recentTimestamps: number[];
}

function parseNonNegIntEnv(raw: string | undefined, fallback: number, min: number): number {
  if (!raw?.trim()) return fallback;
  const parsed = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(parsed) && parsed >= min ? parsed : fallback;
}

export function resolveRunnerRestartPolicy(
  env: NodeJS.ProcessEnv,
  overrides?: Partial<RunnerRestartPolicy>,
): RunnerRestartPolicy {
  const baseBackoffMs = Math.max(
    10,
    Math.floor(
      overrides?.baseBackoffMs ??
        parseNonNegIntEnv(env.LEAF_RUNNER_RESTART_BASE_MS, DEFAULT_RUNNER_RESTART_POLICY.baseBackoffMs, 10),
    ),
  );
  const maxBackoffMs = Math.max(
    baseBackoffMs,
    Math.floor(
      overrides?.maxBackoffMs ??
        parseNonNegIntEnv(env.LEAF_RUNNER_RESTART_MAX_MS, DEFAULT_RUNNER_RESTART_POLICY.maxBackoffMs, baseBackoffMs),
    ),
  );
  const maxRestartsInWindow = Math.max(
    0,
    Math.floor(
      overrides?.maxRestartsInWindow ??
        parseNonNegIntEnv(
          env.LEAF_RUNNER_RESTART_MAX_ATTEMPTS,
          DEFAULT_RUNNER_RESTART_POLICY.maxRestartsInWindow,
          0,
        ),
    ),
  );
  const restartWindowMs = Math.max(
    100,
    Math.floor(
      overrides?.restartWindowMs ??
        parseNonNegIntEnv(env.LEAF_RUNNER_RESTART_WINDOW_MS, DEFAULT_RUNNER_RESTART_POLICY.restartWindowMs, 100),
    ),
  );
  const rawCircuitCooldownMs =
    overrides?.circuitCooldownMs ??
    parseNonNegIntEnv(env.LEAF_RUNNER_CIRCUIT_COOLDOWN_MS, restartWindowMs, 0);
  const circuitCooldownMs = rawCircuitCooldownMs === 0 ? 0 : Math.max(50, Math.floor(rawCircuitCooldownMs));
  const defaultMaxCooldownMs =
    circuitCooldownMs === 0
      ? 0
      : Math.max(circuitCooldownMs, DEFAULT_RUNNER_RESTART_POLICY.maxCircuitCooldownMs);
  const maxCircuitCooldownMs =
    circuitCooldownMs === 0
      ? 0
      : Math.max(
          circuitCooldownMs,
          Math.floor(
            overrides?.maxCircuitCooldownMs ??
              parseNonNegIntEnv(
                env.LEAF_RUNNER_CIRCUIT_MAX_COOLDOWN_MS,
                defaultMaxCooldownMs,
                circuitCooldownMs,
              ),
          ),
        );
  return {
    baseBackoffMs,
    maxBackoffMs,
    maxRestartsInWindow,
    restartWindowMs,
    circuitCooldownMs,
    maxCircuitCooldownMs,
  };
}

export function computeRunnerCircuitCooldownMs(
  consecutiveOpens: number,
  policy: Pick<RunnerRestartPolicy, 'circuitCooldownMs' | 'maxCircuitCooldownMs'>,
): number {
  if (policy.circuitCooldownMs <= 0) return 0;
  const exp = Math.max(0, Math.min(10, Math.floor(consecutiveOpens) - 1));
  return Math.min(policy.maxCircuitCooldownMs, policy.circuitCooldownMs * 2 ** exp);
}

export function evaluateRunnerRestartAttempt(
  priorTimestamps: readonly number[],
  nowMs: number,
  policy: RunnerRestartPolicy,
): RunnerRestartDecision {
  const recent = priorTimestamps.filter((ts) => nowMs - ts <= policy.restartWindowMs);
  if (recent.length >= policy.maxRestartsInWindow) {
    return {
      action: 'circuit_open',
      attempt: recent.length,
      backoffMs: 0,
      restartsInWindow: recent.length,
      recentTimestamps: recent,
    };
  }
  const nextTimestamps = [...recent, nowMs];
  const attempt = nextTimestamps.length;
  const backoffMs = Math.min(policy.maxBackoffMs, policy.baseBackoffMs * 2 ** (attempt - 1));
  return {
    action: 'restart',
    attempt,
    backoffMs,
    restartsInWindow: attempt,
    recentTimestamps: nextTimestamps,
  };
}

export interface RunningLeafStack {
  config: LeafUpConfig;
  ready: ReadyInfo;
  worktreeGcCoordinator?: WorktreeGcCoordinatorHandle | null;
  exited?: Promise<StackExitInfo>;
  stop: (signal?: string) => Promise<void>;
}

export async function startMultiProcessStack(
  config: LeafUpConfig,
  baseEnv: NodeJS.ProcessEnv,
  opts: { signal?: AbortSignal } = {},
): Promise<RunningLeafStack> {
  return withLocalRuntimeStartup(
    config.dataDir,
    baseEnv,
    (token) => bootStack(config, baseEnv, token, opts.signal),
    opts,
  );
}

async function bootStack(
  config: LeafUpConfig,
  baseEnv: NodeJS.ProcessEnv,
  shutdownToken?: string,
  signal?: AbortSignal,
): Promise<RunningLeafStack> {
  if (signal?.aborted) throw createStartupAbortedError(signal.reason);
  mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
  mkdirSync(path.dirname(config.stateDbPath), { recursive: true });
  ensureLeafDataPermissions(config);
  mkdirSync(config.tracesDir, { recursive: true });
  if (!isWindowsNamedPipe(config.socketPath)) {
    mkdirSync(path.dirname(config.socketPath), { recursive: true });
  }

  const sharedEnv = buildLeafStackEnv(config, baseEnv);
  delete sharedEnv[['LEAF', 'WORKTREE', 'DRIVER'].join('_')];
  if (sharedEnv.LEAF_SHUTDOWN_ON_STDIN_EOF === undefined) {
    sharedEnv.LEAF_SHUTDOWN_ON_STDIN_EOF = '1';
  }
  Object.assign(sharedEnv, provisionInstanceHmacSecrets(config.dataDir, sharedEnv));
  const kernelAuthToken = resolveStackKernelAuthToken(config, sharedEnv);
  if (kernelAuthToken) {
    sharedEnv.LEAF_KERNEL_AUTH_TOKEN = kernelAuthToken;
  }

  // Keep the supervisor's own event-loop stalls beside the runner log. The
  // sampler is disabled automatically in test runtimes unless explicitly
  // enabled, and its worker is unref'd so diagnostics never hold shutdown open.
  const supervisorLog = new RotatingLog(path.join(config.dataDir, 'logs', 'runner.log'));
  const stallSampler = new StallSampler({
    onCapture: (capture) => supervisorLog.append(`${JSON.stringify({ event: 'main_thread_stall', ts: Date.now(), ...capture })}\n`),
  });
  stallSampler.start();

  if (config.mode === 'server') {
    const hasExecdSock = Boolean(sharedEnv.LEAF_EXECD_SOCK?.trim());
    const explicitSandboxMode = Boolean(baseEnv.LEAF_SANDBOX_MODE?.trim());
    if (
      config.sandboxMode === 'local' &&
      !explicitSandboxMode &&
      !hasExecdSock &&
      !isContainerIsolatedBoundary(sharedEnv)
    ) {
      process.stderr.write(
        'leaf up warning: Running server mode on bare host without LEAF_EXECD_SOCK or LEAF_CONTAINER_ISOLATED=1; defaulted to LEAF_SANDBOX_MODE=local so ctx delegate and --worktree work out of the box. For OS-level sandbox isolation, start leaf-execd and set LEAF_EXECD_SOCK (or run inside a container with LEAF_CONTAINER_ISOLATED=1).\n',
      );
    } else if (
      shouldRequireSandboxedDelegate({ sandboxMode: config.sandboxMode, env: sharedEnv }) &&
      !hasExecdSock
    ) {
      process.stderr.write(
        `leaf up warning: LEAF_SANDBOX_MODE=${config.sandboxMode} requires leaf-execd, but LEAF_EXECD_SOCK is not set; ctx delegate turns will fail closed until LEAF_EXECD_SOCK is configured${config.sandboxMode === 'lightweight' ? ' (or set LEAF_CONTAINER_ISOLATED=1 in a container / LEAF_SANDBOX_MODE=local on a trusted bare host)' : ''}.\n`,
      );
    }
  }

  let kernel: ManagedChild | null = null;
  const runners: ManagedChild[] = [];
  let gateway: ManagedChild | null = null;
  let stopping = false;
  let stopPromise: Promise<void> | null = null;
  let runtimeStateWritten = false;
  let forced = false;
  let exitSettled = false;
  let resolveExited!: (info: StackExitInfo) => void;
  const exited = new Promise<StackExitInfo>((resolve) => {
    resolveExited = resolve;
  });
  const instance = randomUUID();
  const owner = readProcessIdentity(process.pid);
  const children: ProcessIdentity[] = [];
  const startedAt = Date.now();
  let gatewayAddress = { host: '127.0.0.1', port: 0, url: 'http://127.0.0.1:0' };
  const runnerSlots = new Map<string, number>();
  const readyRunnerPids = new Set<number>();
  const restartPolicy = resolveRunnerRestartPolicy(baseEnv);
  const restartHistory = new Map<string, number[]>();
  const circuitOpenRunners = new Set<string>();
  const circuitOpenCycles = new Map<string, number>();
  const lastRecoveryReadyAt = new Map<string, number>();
  const recoveringRunners = new Set<string>();
  const nextRecoveryAtByRunner = new Map<string, number>();
  const pendingRestartTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const activeRespawns = new Set<Promise<void>>();

  const getActiveRunnerCount = (): number =>
    runners.filter((r) => !r.exited && readyRunnerPids.has(r.pid)).length;

  const buildRunnersState = (): LocalRuntimeRunnersState => {
    const active = getActiveRunnerCount();
    const openIds = [...circuitOpenRunners].sort();
    const circuitOpen = openIds.length > 0;
    const recovering = recoveringRunners.size > 0 || activeRespawns.size > 0;
    let nextRecoveryAt: number | null = null;
    for (const ts of nextRecoveryAtByRunner.values()) {
      if (nextRecoveryAt === null || ts < nextRecoveryAt) {
        nextRecoveryAt = ts;
      }
    }
    const degraded = config.runnerCount > 0 && (active === 0 || circuitOpen);
    return {
      configured: config.runnerCount,
      active,
      degraded,
      circuitOpen,
      circuitOpenRunners: openIds,
      recovering,
      nextRecoveryAt,
    };
  };

  const runnerBudgets = computeSupervisorRunnerShutdownBudgets(config.shutdownTimeoutMs);
  const hasExplicitDrainMs = Boolean(readEnvVar(sharedEnv, 'LEAF_RUNNER_DRAIN_MS')?.trim());
  const hasExplicitAbortMs = Boolean(readEnvVar(sharedEnv, 'LEAF_RUNNER_ABORT_GRACE_MS')?.trim());
  const hasExplicitGcLeader = Boolean(readEnvVar(sharedEnv, 'LEAF_WORKTREE_GC_LEADER')?.trim());
  const buildRunnerEnv = (runnerId: string): NodeJS.ProcessEnv => ({
    ...sharedEnv,
    LEAF_RUNNER_ID: runnerId,
    LEAF_RUNNER_AUTO_DISPATCH: baseEnv.LEAF_RUNNER_AUTO_DISPATCH ?? '1',
    LEAF_SHUTDOWN_TIMEOUT_MS: String(config.shutdownTimeoutMs),
    ...(!hasExplicitDrainMs ? { LEAF_RUNNER_DRAIN_MS: String(runnerBudgets.drainGraceMs) } : {}),
    ...(!hasExplicitAbortMs ? { LEAF_RUNNER_ABORT_GRACE_MS: String(runnerBudgets.abortGraceMs) } : {}),
    ...(!hasExplicitGcLeader && runnerId !== 'runner-1' ? { LEAF_WORKTREE_GC_LEADER: '0' } : {}),
  });
  const isRunnerGcEnabled = (runnerId: string): boolean => {
    const rEnv = buildRunnerEnv(runnerId);
    const rawInterval = readEnvVar(rEnv, 'LEAF_WORKTREE_GC_INTERVAL_MS')?.trim();
    if (rawInterval) {
      const parsed = Number.parseInt(rawInterval, 10);
      if (Number.isFinite(parsed) && parsed === 0) return false;
    }
    return shouldRunnerOwnWorktreeGc(runnerId, rEnv);
  };
  const isWorktreeGcMounted = (): boolean =>
    runners.some((r) => !r.exited && readyRunnerPids.has(r.pid) && isRunnerGcEnabled(r.name));

  const publish = () => {
    const { host, port, url: gatewayUrl } = gatewayAddress;
    writeLocalInlineRuntimeState(config.dataDir, {
      pid: process.pid, mode: config.mode, processModel: 'multi', shutdownToken,
      ...(owner && { ownerStartTime: owner.startTime }),
      ...(forced && { forced }),
      instance, children, gatewayUrl, host, port,
      dataDir: config.dataDir, stateDbPath: config.stateDbPath, socketPath: config.socketPath,
      startedAt, worktreeGcMounted: isWorktreeGcMounted(),
      runners: buildRunnersState(),
    });
    runtimeStateWritten = true;
  };
  // Publish before waiting for readiness so a crash during startup is recoverable too.
  const track = (child: ManagedChild) => {
    const identity = readProcessIdentity(child.pid);
    if (!identity || identity.ppid !== process.pid) throw new Error(`Cannot identify ${child.name}`);
    children.push(identity);
    publish();
  };
  const untrack = (pid: number, opts: { publish?: boolean } = {}) => {
    const idx = children.findIndex((c) => c.pid === pid);
    if (idx >= 0) {
      children.splice(idx, 1);
      if (opts.publish !== false && runtimeStateWritten && !stopping) {
        publish();
      }
    }
  };
  const launch = (name: string, role: ManagedChild['role'], entry: string, env: NodeJS.ProcessEnv) =>
    spawnManaged(name, role, entry, env, { args: [entry, `--leaf-instance=${instance}`] });

  const settleExited = (info: StackExitInfo): void => {
    if (exitSettled) return;
    exitSettled = true;
    resolveExited(info);
  };

  const stopAll = (signal = 'SIGTERM', exitInfo?: StackExitInfo): Promise<void> => {
    if (stopPromise) {
      if (process.platform !== 'win32' && (signal === 'SIGINT' || signal === 'SIGTERM')) {
        for (const r of runners) {
          if (!r.exited) {
            try { r.child.kill('SIGTERM'); } catch { /* already exited */ }
          }
        }
      }
      return stopPromise;
    }
    stopping = true;
    stallSampler.stop();
    for (const timer of pendingRestartTimers.values()) {
      clearTimeout(timer);
    }
    pendingRestartTimers.clear();
    nextRecoveryAtByRunner.clear();
    recoveringRunners.clear();
    stopPromise = (async () => {
      // One deadline. Leave up to 200ms each for Gateway and Kernel, plus
      // 100ms for supervisor exit. Unused time flows to the next stage.
      const budget = config.shutdownTimeoutMs;
      const reserve = runnerBudgets.reserveMs;
      const deadline = performance.now() + budget - reserve / 2;
      const drain = async (child: ManagedChild, stagesLeft: number) => {
        const remaining = Math.max(0, deadline - performance.now() - stagesLeft * reserve);
        if (await stopChild(child, remaining)) forced = true;
      };

      await Promise.all(runners.map(r => drain(r, 2)));
      await Promise.allSettled([...activeRespawns]);
      if (gateway) await drain(gateway, 1);
      if (kernel) await drain(kernel, 0);

      if (runtimeStateWritten) {
        // leaf stop observes the supervisor PID, not its children. Preserve
        // escalation for the waiter to consume after exit (or next startup).
        if (forced) publish();
        else removeLocalInlineRuntimeState(config.dataDir, process.pid);
        runtimeStateWritten = false;
      }
      emitJson({
        event: 'leaf.stopped',
        ts: Date.now(),
        mode: config.mode,
        signal,
        ...(forced ? { forced: true } : {}),
      });
      settleExited({
        ...(exitInfo ?? { reason: signal, unexpected: false }),
        ...(forced ? { forced: true } : {}),
      });
    })();
    return stopPromise;
  };

  const awaitBootStep = <T>(step: Promise<T>): Promise<T> => {
    if (!signal) return step;
    if (signal.aborted) {
      void step.catch(() => {});
      return Promise.reject(createStartupAbortedError(signal.reason));
    }
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => {
        const abortSig = typeof signal.reason === 'string' && signal.reason.trim() ? signal.reason.trim() : 'SIGTERM';
        void stopAll(abortSig).catch(() => {});
        reject(createStartupAbortedError(signal.reason));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      step.then(
        (val) => {
          signal.removeEventListener('abort', onAbort);
          if (signal.aborted) {
            reject(createStartupAbortedError(signal.reason));
          } else {
            resolve(val);
          }
        },
        (err) => {
          signal.removeEventListener('abort', onAbort);
          reject(signal.aborted ? createStartupAbortedError(signal.reason) : err);
        },
      );
    });
  };

  try {
    if (signal?.aborted) throw createStartupAbortedError(signal.reason);
    // 1. Start leaf-kernel (single writer + Unix Socket)
    kernel = launch('leaf-kernel', 'kernel', resolveChildEntry('kernel', 'index'), sharedEnv);
    track(kernel);
    await awaitBootStep(waitForJsonEvent(kernel, 'kernel.started', config.startupTimeoutMs));

    // 2. Start N independent OS leaf-runner processes
    const runnerInfos: Array<{ id: string; pid: number }> = [];
    for (let i = 1; i <= config.runnerCount; i += 1) {
      if (signal?.aborted) throw createStartupAbortedError(signal.reason);
      const runnerId = `runner-${i}`;
      const rChild = launch(
        runnerId,
        'runner',
        resolveChildEntry('cli', 'runner-daemon'),
        buildRunnerEnv(runnerId),
      );
      runnerSlots.set(runnerId, runners.length);
      runners.push(rChild);
      track(rChild);
    }

    await awaitBootStep(
      Promise.all(
        runners.map((r) => waitForJsonEvent(r, 'runner.ready', config.startupTimeoutMs)),
      ),
    );
    for (const r of runners) {
      readyRunnerPids.add(r.pid);
      runnerInfos.push({ id: r.name, pid: r.pid });
    }

    // 3. Start @leaf/gateway (HTTP/SSE; plugin auto-discovery & declarative config handled by gateway core)
    if (signal?.aborted) throw createStartupAbortedError(signal.reason);
    gateway = launch('leaf-gateway', 'gateway', resolveChildEntry('gateway', 'index'), sharedEnv);
    track(gateway);
    const gwStarted = await awaitBootStep(
      waitForJsonEvent<typeof gatewayAddress>(
        gateway,
        'gateway.started',
        config.startupTimeoutMs,
      ),
    );

    // 4. Health check probe before declaring ready
    await awaitBootStep(waitForHealthz(gwStarted.url, config.startupTimeoutMs));

    gatewayAddress = gwStarted;
    publish();

    const ready: ReadyInfo = {
      event: 'leaf.ready',
      ts: Date.now(),
      mode: config.mode,
      worktreeGcMounted: isWorktreeGcMounted(),
      gateway: {
        url: gwStarted.url,
        pid: gateway.pid,
      },
      kernel: buildKernelReadyInfo(config, kernel.pid, kernelAuthToken),
      runners: runnerInfos,
      config: {
        sandboxMode: config.sandboxMode,
        admissionMode: config.admissionMode,
        toolRetentionDays: config.toolRetentionDays,
      },
    };

    const emitRunnersDegraded = (
      recovering: boolean,
      nowMs: number,
      nextRecoveryAt: number | null,
    ): void => {
      if (getActiveRunnerCount() !== 0) return;
      process.stderr.write(
        `${JSON.stringify({
          event: 'leaf.runners_degraded',
          ts: nowMs,
          remainingRunners: 0,
          totalRunners: config.runnerCount,
          recovering,
          circuitOpenRunners: [...circuitOpenRunners],
          ...(nextRecoveryAt !== null ? { nextRecoveryAt } : {}),
          controlPlaneHealthy: true,
        })}\n`,
      );
    };

    const scheduleRunnerTimer = (runnerId: string, delayMs: number, fn: () => void): void => {
      const existing = pendingRestartTimers.get(runnerId);
      if (existing) clearTimeout(existing);
      const timer = setTimeout(() => {
        if (pendingRestartTimers.get(runnerId) === timer) {
          pendingRestartTimers.delete(runnerId);
        }
        if (stopping) return;
        fn();
      }, delayMs);
      timer.unref?.();
      pendingRestartTimers.set(runnerId, timer);
    };

    const launchRunnerRespawn = (
      runnerId: string,
      slotIndex: number,
      mode: { readonly kind: 'restart'; readonly attempt: number } | { readonly kind: 'circuit_recovery'; readonly cycle: number },
    ): void => {
      if (stopping) return;
      recoveringRunners.add(runnerId);
      nextRecoveryAtByRunner.delete(runnerId);
      if (mode.kind === 'circuit_recovery') {
        process.stderr.write(
          `${JSON.stringify({
            event: 'leaf.runner_circuit_recovering',
            ts: Date.now(),
            child: runnerId,
            role: 'runner',
            cycle: mode.cycle,
            remainingRunners: getActiveRunnerCount(),
            controlPlaneHealthy: true,
          })}\n`,
        );
        publish();
      }
      const respawnTask = (async () => {
        let newRunner: ManagedChild | null = null;
        try {
          newRunner = launch(
            runnerId,
            'runner',
            resolveChildEntry('cli', 'runner-daemon'),
            buildRunnerEnv(runnerId),
          );
          runners[slotIndex] = newRunner;
          track(newRunner);
          await waitForJsonEvent(newRunner, 'runner.ready', config.startupTimeoutMs);
          // stopAll already owns this slot. A second signal can abort its drain.
          if (stopping) return;
          readyRunnerPids.add(newRunner.pid);
          const readyEntry = ready.runners.find((entry) => entry.id === runnerId);
          if (readyEntry) {
            readyEntry.pid = newRunner.pid;
          }
          const recoveredFromCircuitOpen = mode.kind === 'circuit_recovery' || circuitOpenRunners.has(runnerId);
          circuitOpenRunners.delete(runnerId);
          recoveringRunners.delete(runnerId);
          nextRecoveryAtByRunner.delete(runnerId);
          if (recoveredFromCircuitOpen) {
            restartHistory.set(runnerId, []);
            lastRecoveryReadyAt.set(runnerId, Date.now());
          }
          publish();
          process.stderr.write(
            `${JSON.stringify({
              event: 'leaf.runner_restarted',
              ts: Date.now(),
              child: runnerId,
              role: 'runner',
              pid: newRunner.pid,
              attempt: mode.kind === 'restart' ? mode.attempt : 1,
              ...(recoveredFromCircuitOpen
                ? {
                    recoveredFromCircuitOpen: true,
                    ...(mode.kind === 'circuit_recovery' ? { cycle: mode.cycle } : {}),
                  }
                : {}),
              aliveRunners: getActiveRunnerCount(),
            })}\n`,
          );
          watchChild(newRunner);
        } catch (err) {
          recoveringRunners.delete(runnerId);
          if (stopping) return;
          if (newRunner && !newRunner.exited) {
            await stopChild(newRunner, config.shutdownTimeoutMs).catch(() => {});
          }
          if (newRunner) {
            readyRunnerPids.delete(newRunner.pid);
            untrack(newRunner.pid, { publish: false });
          }
          if (stopping) return;
          process.stderr.write(
            `${JSON.stringify({
              event: 'leaf.runner_restart_failed',
              ts: Date.now(),
              child: runnerId,
              role: 'runner',
              attempt: mode.kind === 'restart' ? mode.attempt : 1,
              ...(mode.kind === 'circuit_recovery' ? { recoveryProbe: true, cycle: mode.cycle } : {}),
              error: err instanceof Error ? err.message : String(err),
              remainingRunners: getActiveRunnerCount(),
            })}\n`,
          );
          if (mode.kind === 'circuit_recovery') {
            openRunnerCircuit(runnerId, slotIndex, restartPolicy.maxRestartsInWindow);
          } else {
            scheduleRunnerRestart(runnerId, slotIndex);
          }
        }
      })();
      activeRespawns.add(respawnTask);
      void respawnTask.finally(() => {
        activeRespawns.delete(respawnTask);
        if (!stopping) publish();
      });
    };

    const openRunnerCircuit = (
      runnerId: string,
      slotIndex: number,
      restartsInWindow: number,
    ): void => {
      if (stopping) return;
      const nowMs = Date.now();
      const aliveRunners = getActiveRunnerCount();
      circuitOpenRunners.add(runnerId);
      recoveringRunners.delete(runnerId);
      const cycle = (circuitOpenCycles.get(runnerId) ?? 0) + 1;
      circuitOpenCycles.set(runnerId, cycle);

      const canAutoRecover = restartPolicy.maxRestartsInWindow > 0 && restartPolicy.circuitCooldownMs > 0;
      const cooldownMs = canAutoRecover
        ? computeRunnerCircuitCooldownMs(cycle, restartPolicy)
        : null;
      const nextRecoveryAt = cooldownMs !== null ? nowMs + cooldownMs : null;
      if (nextRecoveryAt !== null) {
        nextRecoveryAtByRunner.set(runnerId, nextRecoveryAt);
      } else {
        nextRecoveryAtByRunner.delete(runnerId);
      }
      publish();

      process.stderr.write(
        `${JSON.stringify({
          event: 'leaf.runner_circuit_open',
          ts: nowMs,
          child: runnerId,
          role: 'runner',
          restartsInWindow,
          maxRestarts: restartPolicy.maxRestartsInWindow,
          windowMs: restartPolicy.restartWindowMs,
          cycle,
          recoveryScheduled: cooldownMs !== null,
          ...(cooldownMs !== null ? { cooldownMs, nextRecoveryAt } : {}),
          remainingRunners: aliveRunners,
          controlPlaneHealthy: true,
        })}\n`,
      );
      emitRunnersDegraded(false, nowMs, nextRecoveryAt);

      if (cooldownMs !== null) {
        scheduleRunnerTimer(runnerId, cooldownMs, () => {
          launchRunnerRespawn(runnerId, slotIndex, { kind: 'circuit_recovery', cycle });
        });
      }
    };

    const scheduleRunnerRestart = (runnerId: string, slotIndex: number): void => {
      if (stopping) return;
      const nowMs = Date.now();
      const lastReadyAt = lastRecoveryReadyAt.get(runnerId);
      const stablePeriodMs = Math.max(restartPolicy.restartWindowMs, restartPolicy.circuitCooldownMs);
      if (lastReadyAt !== undefined && nowMs - lastReadyAt >= stablePeriodMs) {
        circuitOpenCycles.delete(runnerId);
        lastRecoveryReadyAt.delete(runnerId);
      }

      const aliveRunners = getActiveRunnerCount();
      const decision = evaluateRunnerRestartAttempt(restartHistory.get(runnerId) ?? [], nowMs, restartPolicy);
      restartHistory.set(runnerId, decision.recentTimestamps);

      if (decision.action === 'circuit_open') {
        openRunnerCircuit(runnerId, slotIndex, decision.restartsInWindow);
        return;
      }

      recoveringRunners.add(runnerId);
      const nextRecoveryAt = nowMs + decision.backoffMs;
      nextRecoveryAtByRunner.set(runnerId, nextRecoveryAt);
      publish();

      process.stderr.write(
        `${JSON.stringify({
          event: 'leaf.runner_restarting',
          ts: nowMs,
          child: runnerId,
          role: 'runner',
          attempt: decision.attempt,
          maxRestarts: restartPolicy.maxRestartsInWindow,
          backoffMs: decision.backoffMs,
          remainingRunners: aliveRunners,
        })}\n`,
      );
      emitRunnersDegraded(true, nowMs, nextRecoveryAt);

      scheduleRunnerTimer(runnerId, decision.backoffMs, () => {
        launchRunnerRespawn(runnerId, slotIndex, { kind: 'restart', attempt: decision.attempt });
      });
    };

    const watchChild = (managed: ManagedChild): void => {
      void managed.exitPromise.then((exit) => {
        if (stopping) return;
        if (managed.role === 'runner') {
          readyRunnerPids.delete(managed.pid);
        }
        const aliveRunners = getActiveRunnerCount();
        // Runner failures are isolated and self-healed; never tear down healthy kernel/gateway.
        const isFatal = managed.role === 'kernel' || managed.role === 'gateway';
        process.stderr.write(
          `${JSON.stringify({
            event: 'leaf.child_exited',
            ts: Date.now(),
            child: managed.name,
            role: managed.role,
            pid: managed.pid,
            code: exit.code,
            signal: exit.signal,
            ...(exit.error ? { error: exit.error.message } : {}),
            unexpected: true,
            fatal: isFatal,
            ...(managed.role === 'runner' ? { remainingRunners: aliveRunners } : {}),
          })}\n`,
        );
        if (managed.role === 'runner') {
          const slotIndex = runnerSlots.get(managed.name);
          untrack(managed.pid, { publish: slotIndex === undefined });
          if (slotIndex !== undefined) {
            scheduleRunnerRestart(managed.name, slotIndex);
          }
          return;
        }
        const crashReason = `CHILD_EXIT:${managed.name}`;
        const info: StackExitInfo = {
          reason: crashReason,
          unexpected: true,
          child: managed.name,
          role: managed.role,
          code: exit.code,
          signal: exit.signal,
          ...(exit.error ? { error: exit.error.message } : {}),
        };
        void stopAll(crashReason, info).catch(() => {
          settleExited(info);
        });
      });
    };

    watchChild(kernel);
    for (const r of runners) watchChild(r);
    watchChild(gateway);

    return {
      config,
      ready,
      exited,
      stop: (signal?: string) => stopAll(signal),
    };
  } catch (err) {
    await stopAll('BOOT_FAILURE').catch(() => {});
    throw err;
  }
}

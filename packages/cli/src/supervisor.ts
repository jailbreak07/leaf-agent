import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { enableCliCompileCache, isDistTreeFresh } from '../bin/cli-runtime.mjs';
import {
  isContainerIsolatedBoundary,
  isWindowsNamedPipe,
  provisionInstanceHmacSecrets,
  readEnvVar,
  readProcessIdentity,
  removeKernelIpcAuthTokenFile,
  resolveLeafRuntimeRoot,
  shouldRequireSandboxedDelegate,
  shouldRunnerOwnWorktreeGc,
  writeKernelIpcAuthTokenFile,
  type ProcessIdentity,
  RotatingLog,
  StallSampler,
} from '../../platform/src/index.ts';
import {
  createStartupAbortedError,
  removeLocalInlineRuntimeState,
  resolveHealthzProbeUrl,
  withLocalRuntimeStartup,
  writeLocalInlineRuntimeState,
} from './local-runtime-state.ts';
import type { WorktreeGcCoordinatorHandle } from '../../runner/src/index.ts';
import { buildKernelReadyInfo, buildLeafStackEnv, ensureLeafDataPermissions, resolveStackKernelAuthToken, type LeafUpConfig } from './config.ts';
export { runLeafUpCli, startLeafStack } from './up.ts';
import { createChildSupervision } from './supervisor/child-supervision.ts';
import { spawnManaged, stopChild, waitForHealthz, waitForJsonEvent, type ManagedChild } from './supervisor/managed-child.ts';
import { computeSupervisorRunnerShutdownBudgets } from './supervisor/runner-policy.ts';

export { spawnManaged, stopChild, waitForHealthz, resolveHealthzProbeUrl, type ManagedChild };
export type { ManagedChildExit } from './supervisor/managed-child.ts';
export {
  computeRunnerCircuitCooldownMs,
  computeSupervisorRunnerShutdownBudgets,
  DEFAULT_RUNNER_RESTART_POLICY,
  evaluateRunnerRestartAttempt,
  resolveRunnerRestartPolicy,
  type RunnerRestartDecision,
  type RunnerRestartPolicy,
  type SupervisorRunnerShutdownBudgets,
} from './supervisor/runner-policy.ts';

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
  const hasExplicitKernelAuthToken = Boolean(readEnvVar(sharedEnv, 'LEAF_KERNEL_AUTH_TOKEN')?.trim());
  const kernelAuthToken = resolveStackKernelAuthToken(config, sharedEnv);
  let kernelAuthTokenWritten = false;
  if (kernelAuthToken) {
    sharedEnv.LEAF_KERNEL_AUTH_TOKEN = kernelAuthToken;
    if (!hasExplicitKernelAuthToken) {
      writeKernelIpcAuthTokenFile(config.dataDir, kernelAuthToken);
      kernelAuthTokenWritten = true;
    }
  }

  // Supervisor only spawns and monitors child processes. Keep the 20Hz
  // worker_threads StallSampler opt-in so idle multi-process runtimes do not
  // pay an extra V8 isolate and constant context switches.
  let stallSampler: StallSampler | null = null;
  if (readEnvVar(sharedEnv, 'LEAF_SUPERVISOR_STALL_SAMPLER')?.trim() === '1') {
    const supervisorLog = new RotatingLog(path.join(config.dataDir, 'logs', 'runner.log'));
    stallSampler = new StallSampler({
      onCapture: (capture) => supervisorLog.append(`${JSON.stringify({ event: 'main_thread_stall', ts: Date.now(), ...capture })}\n`),
    });
    stallSampler.start();
  }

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
    runners.some((r) => supervision.isReady(r) && isRunnerGcEnabled(r.name));

  const publish = () => {
    const { host, port, url: gatewayUrl } = gatewayAddress;
    writeLocalInlineRuntimeState(config.dataDir, {
      pid: process.pid, mode: config.mode, processModel: 'multi', shutdownToken,
      ...(owner && { ownerStartTime: owner.startTime }),
      ...(forced && { forced }),
      instance, children, gatewayUrl, host, port,
      dataDir: config.dataDir, stateDbPath: config.stateDbPath, socketPath: config.socketPath,
      startedAt, worktreeGcMounted: isWorktreeGcMounted(),
      runners: supervision.buildRunnersState(),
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

  const supervision = createChildSupervision({
    config, baseEnv, track, untrack, publish,
    launchRunner: (id) => launch(id, 'runner', resolveChildEntry('cli', 'runner-daemon'), buildRunnerEnv(id)),
    onFatal: (info) => {
      void stopAll(info.reason, info).catch(() => settleExited(info));
    },
  });
  const { runners } = supervision;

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
    stallSampler?.stop();
    supervision.cancelRestarts();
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
      await supervision.waitForRespawns();
      if (gateway) await drain(gateway, 1);
      if (kernel) await drain(kernel, 0);

      if (kernelAuthTokenWritten && kernelAuthToken) {
        removeKernelIpcAuthTokenFile(config.dataDir, kernelAuthToken);
        kernelAuthTokenWritten = false;
      }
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

    // 2. Start N independent OS leaf-runner processes and @leaf/gateway in parallel.
    // Both depend only on Kernel IPC readiness and are mutually independent at startup.
    for (let i = 1; i <= config.runnerCount; i += 1) {
      if (signal?.aborted) throw createStartupAbortedError(signal.reason);
      supervision.startRunner(`runner-${i}`);
    }
    if (signal?.aborted) throw createStartupAbortedError(signal.reason);
    gateway = launch('leaf-gateway', 'gateway', resolveChildEntry('gateway', 'index'), sharedEnv);
    track(gateway);

    const runnersReadyPromise = Promise.all(
      runners.map((r) => waitForJsonEvent(r, 'runner.ready', config.startupTimeoutMs)),
    );
    const gatewayReadyPromise = (async () => {
      const gwStarted = await waitForJsonEvent<typeof gatewayAddress>(
        gateway!,
        'gateway.started',
        config.startupTimeoutMs,
      );
      await waitForHealthz(gwStarted.url, config.startupTimeoutMs);
      return gwStarted;
    })();

    const [, gwStarted] = await awaitBootStep(Promise.all([runnersReadyPromise, gatewayReadyPromise]));
    const runnerInfos = supervision.markRunnersReady();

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

    supervision.monitor(ready, kernel, gateway);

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

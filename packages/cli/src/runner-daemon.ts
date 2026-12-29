// Persistent OS child-process leaf-runner worker daemon.
// Connects read-only to state.db + traces/ (zero read IPC) and over Unix Socket to leaf-kernel.
// Shares HostTurnExecutor with `leaf node connect` and supports Stage 3 hot-standby fallback
// via `LEAF_RUNNER_FALLBACK_DELAY_MS` + `policy.runtimePolicy.nodeDispatch`.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  applyGlobalFetchProxyFromEnv,
  EventLoopDelayTracker,
  isMainModuleUrl,
  readProcessIdentity,
  resolveNodeDispatchPolicy,
  validateDelegateModelSyntax,
  writeAtomicPrivateFileSync,
  type EventLoopDelaySnapshot,
  type ResolvedNodeDispatchPolicy,
} from '../../platform/src/index.ts';
import {
  createHostTurnExecutor,
  DEFAULT_SOON_WAKEUP_MS,
  resolveRunnerMaxAccountsPerProxy,
  resolveSettingsFilePath,
  runTurnLoop,
  shouldRunnerOwnAgyHomesGc,
  shouldRunnerOwnWorktreeGc,
  startAgyHomesGcCoordinator,
  startWorktreeGcCoordinator,
  type AgyHomesGcCoordinatorHandle,
  type ModelProvider,
  type RuntimeRegistry,
  type WorktreeGcCoordinatorHandle,
} from '../../runner/src/index.ts';
import {
  buildToolRuntimeEnv,
  computeActorInboxWaitMs,
  computeFailureBackoffMs,
  createInboxWaitReader,
  createNodeRequirementReader,
  createActorToolExecutor,
  createEngineHaltAlertHandler,
  createShutdownEscalationController,
  emitJson,
  evaluateRunnerFallbackEligibility,
  findCandidateActorsWithPendingInbox,
  findNextActorWithPendingInbox,
  installEscalatingShutdownListener,
  isExecdDisconnectedReason,
  isFatalClient400Reason,
  isLocalNonProviderFailureReason,
  isPermanentFailureReason,
  isProviderCircuitBreakerReason,
  isProviderHttpFailureReason,
  isRateLimitBackoffReason,
  isSlotAuthBackoffReason,
  isReadOnlyReleasePath,
  isSchedulerSkipReason,
  MAX_FAILURE_BACKOFF_MS,
  PAIRED_STDIN_SIGTERM_GRACE_MS,
  PERMANENT_FAILURE_BACKOFF_MS,
  quarantineActor,
  resolveActorWorktreeRoot,
  resolveModelProviderFromEnv,
  resolveProviderForActorModel,
  resolveReadOnlyReleasePaths,
  type ActorToolExecutor,
  type CreateActorToolExecutorOptions,
  type RunnerFallbackEligibility,
  type ToolRuntimeEnvOptions,
} from './runner-daemon-helpers.ts';
import { createRunnerAffinity } from './runner-affinity.ts';
import {
  clampMaxConcurrency,
  DEFAULT_ABORT_GRACE_MS,
  DEFAULT_DRAIN_GRACE_MS,
  DEFAULT_RUNNER_MAX_CONCURRENCY,
  RunnerSlotManager,
  type DrainOptions,
  type DrainResult,
  type InFlightTurnSlot,
  type RunnerLifecycleState,
  type RunnerSlotManagerSnapshot,
  type TurnSlotPhase,
  type TurnSlotPriority,
} from './runner-slot-manager.ts';
import {
  createGuardedModelProvider,
  handleRunnerTurnFailure,
  pruneTerminalActorTurnState,
  reconcileWorkspaceBudgetWaits,
  settleRunnerTurnSummary,
  stillDeniedCli,
  type RunnerTurnState,
  type TurnFailureFlags,
  type WorkspaceBudgetWaitEntry,
} from './runner-turn-outcome.ts';

const RECOVERY_WAKEUP_REASONS = new Set<string>([
  'provider_circuit_recovered',
  'capacity_recovered',
  'actor_resumed',
  'disconnect_recovery',
  'lease_expired_recovery',
]);

export function clearActorCooldownOnRecoveryWakeup(
  state: Pick<RunnerTurnState, 'actorCooldownUntil' | 'actorBudgetBlocked'>,
  msg: { event?: string; notify?: string; actorId?: unknown; reason?: unknown },
): boolean {
  const legacyNotify = msg.notify;
  if (msg.event !== 'wakeup' && legacyNotify !== 'actor.wakeup') return false;
  const targetActorId = typeof msg.actorId === 'string' ? msg.actorId.trim() : '';
  if (!targetActorId) return false;
  if (state.actorBudgetBlocked?.has(targetActorId)) return false;
  const reason = typeof msg.reason === 'string' ? msg.reason.trim() : '';
  if (!RECOVERY_WAKEUP_REASONS.has(reason)) return false;
  return state.actorCooldownUntil.delete(targetActorId);
}

export {
  buildToolRuntimeEnv,
  clampMaxConcurrency,
  computeActorInboxWaitMs,
  computeFailureBackoffMs,
  createActorToolExecutor,
  createEngineHaltAlertHandler,
  createShutdownEscalationController,
  DEFAULT_ABORT_GRACE_MS,
  DEFAULT_DRAIN_GRACE_MS,
  DEFAULT_RUNNER_MAX_CONCURRENCY,
  DEFAULT_SOON_WAKEUP_MS,
  evaluateRunnerFallbackEligibility,
  findCandidateActorsWithPendingInbox,
  findNextActorWithPendingInbox,
  isExecdDisconnectedReason,
  isFatalClient400Reason,
  isLocalNonProviderFailureReason,
  isPermanentFailureReason,
  isProviderCircuitBreakerReason,
  isProviderHttpFailureReason,
  isRateLimitBackoffReason,
  isSlotAuthBackoffReason,
  isReadOnlyReleasePath,
  isSchedulerSkipReason,
  MAX_FAILURE_BACKOFF_MS,
  PAIRED_STDIN_SIGTERM_GRACE_MS,
  PERMANENT_FAILURE_BACKOFF_MS,
  quarantineActor,
  resolveActorWorktreeRoot,
  resolveModelProviderFromEnv,
  resolveProviderForActorModel,
  resolveReadOnlyReleasePaths,
  resolveRunnerMaxAccountsPerProxy,
  pruneTerminalActorTurnState,
  RunnerSlotManager,
  type ActorToolExecutor,
  type CreateActorToolExecutorOptions,
  type DrainOptions,
  type DrainResult,
  type InFlightTurnSlot,
  type RunnerFallbackEligibility,
  type RunnerLifecycleState,
  type RunnerSlotManagerSnapshot,
  type ToolRuntimeEnvOptions,
  type TurnSlotPhase,
};

function parseNonNegInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

export const DEFAULT_POLL_ERROR_MAX_BACKOFF_MS = 5_000;
export const DEFAULT_IDLE_POLL_MAX_BACKOFF_MS = 1_000;
const DEFAULT_TURN_STATE_PRUNE_INTERVAL_MS = 60_000;
const TURN_STATE_PRUNE_SIZE_THRESHOLD = 64;
const IDLE_POLL_BACKOFF_MULTIPLIERS = [1, 2, 5, 10, 20] as const;

export function computePollErrorBackoffMs(
  pollMs: number,
  consecutiveErrors: number,
  maxBackoffMs: number = DEFAULT_POLL_ERROR_MAX_BACKOFF_MS,
): number {
  const baseMs = Math.max(10, Math.floor(pollMs));
  const capMs = Math.max(baseMs, Math.floor(maxBackoffMs));
  const exp = Math.max(0, Math.min(10, Math.floor(consecutiveErrors) - 1));
  return Math.min(capMs, baseMs * (2 ** exp));
}

export function computeIdlePollBackoffMs(
  pollMs: number,
  consecutiveIdleTicks: number,
  maxBackoffMs: number = DEFAULT_IDLE_POLL_MAX_BACKOFF_MS,
): number {
  const baseMs = Math.max(10, Math.floor(pollMs));
  const capMs = Math.max(baseMs, Math.floor(maxBackoffMs));
  const idleTicks = Math.max(0, Math.floor(consecutiveIdleTicks));
  const idx = Math.min(idleTicks, IDLE_POLL_BACKOFF_MULTIPLIERS.length - 1);
  return Math.min(capMs, baseMs * IDLE_POLL_BACKOFF_MULTIPLIERS[idx]!);
}

export interface RunnerLoopOptions {
  dbPath: string;
  settingsPath?: string;
  tracesDir: string;
  socketPath: string;
  runnerId: string;
  mode?: string;
  pollMs?: number;
  soonWakeupMs?: number;
  autoDispatch?: boolean;
  initialDispatchPaused?: boolean;
  maxConcurrency?: number;
  drainGraceMs?: number;
  abortGraceMs?: number;
  /** Optional explicit fallback delay override (ms) for Stage 3 hot-standby node cutover. */
  fallbackDelayMs?: number;
  /** Optional periodic interval (ms) for authoritative runner -> execd worktree GC pushes (0 disables). */
  worktreeGcIntervalMs?: number;
  /** Optional initial delay (ms) before the first runner -> execd worktree GC push. */
  worktreeGcInitialDelayMs?: number;
  /** Optional periodic interval (ms) for leader-owned `agy-homes` GC (0 disables). */
  agyHomesGcIntervalMs?: number;
  /** Optional initial delay (ms) before the first leader-owned `agy-homes` GC pass. */
  agyHomesGcInitialDelayMs?: number;
  /** Optional explicit policy.json path (overrides env/dataDir/dbPath resolution). */
  policyFilePath?: string;
  /** Optional injected ModelProvider (defaults to env-resolved provider / mock). */
  provider?: ModelProvider;
  /** Refuse silent DeterministicMockProvider fallback when no real model provider is configured. */
  rejectUnconfiguredMockFallback?: boolean;
  /** Optional injected RuntimeRegistry (defaults to env-resolved multi-runtime registry if configured). */
  runtimeRegistry?: RuntimeRegistry;
  /** Optional injected turn runner (defaults to runTurnLoop). */
  runTurn?: typeof runTurnLoop;
  /** Optional bounded max backoff (ms) on transient scheduler poll errors (default: 5000ms). */
  pollErrorMaxBackoffMs?: number;
  /** Optional bounded max backoff (ms) when completely idle with no active turns or DB writes (default: 1000ms). */
  idlePollMaxBackoffMs?: number;
  /** Optional interval (ms) for pruning terminal actors from in-memory turnState (default: 60000ms). */
  turnStatePruneIntervalMs?: number;
  /** Optional candidate-actor reader override (defaults to `store.iterateCandidateActors`). */
  findCandidateActors?: (
    now: number,
    excluded: ReadonlySet<string>,
    soonWakeupMs: number,
    limit: number,
  ) => Iterable<string>;
  /** Optional structured lifecycle event hook (invoked alongside stdout emitLogs). */
  onEvent?: (event: Record<string, unknown>) => void;
  env?: NodeJS.ProcessEnv;
  /** Whether to emit JSON lifecycle logs to stdout (true for standalone daemon, false for inline mode). */
  emitLogs?: boolean;
}

export interface RunnerMemorySnapshot {
  readonly rssBytes: number;
  readonly heapUsedBytes: number;
  readonly heapTotalBytes: number;
}

export interface RunnerDiagnosticsSnapshot extends RunnerSlotManagerSnapshot {
  readonly pid: number;
  readonly memory: RunnerMemorySnapshot;
  readonly eventLoopDelay: EventLoopDelaySnapshot;
  readonly activeWarmSessions: number;
}

export interface RunningRunnerLoop {
  readonly runnerId: string;
  readonly maxConcurrency: number;
  readonly done: Promise<void>;
  getSnapshot(): RunnerDiagnosticsSnapshot;
  setDispatchPaused(paused: boolean, reason?: string): void;
  isDispatchPaused(): boolean;
  recycleRuntimeSlot(slotId: string, cli?: string): Promise<number>;
  stop(reason?: string): Promise<void>;
}

function nodeDispatchKey(nd: ResolvedNodeDispatchPolicy): string {
  return `${nd.mode}:${nd.fallbackDelayMs}:${nd.canaryActorKinds.join(',')}`;
}

/**
 * Embeddable multi-slot runner loop shared between standalone `leaf-runner` daemon and `--mode local` inline mode.
 */
export async function startRunnerLoop(opts: RunnerLoopOptions): Promise<RunningRunnerLoop> {
  const env = opts.settingsPath
    ? { ...(opts.env ?? process.env), LEAF_SETTINGS_PATH: opts.settingsPath }
    : opts.env ?? process.env;
  const { dbPath, tracesDir, socketPath, runnerId } = opts;
  const mode = opts.mode || env.LEAF_MODE || 'local';
  const pollMs = Math.max(10, opts.pollMs ?? (Number.parseInt(env.LEAF_RUNNER_POLL_MS || '50', 10) || 50));
  const soonWakeupMs = Math.max(
    1,
    opts.soonWakeupMs ?? (Number.parseInt(env.LEAF_SOON_WAKEUP_MS || String(DEFAULT_SOON_WAKEUP_MS), 10) || DEFAULT_SOON_WAKEUP_MS),
  );
  const autoDispatch = opts.autoDispatch ?? env.LEAF_RUNNER_AUTO_DISPATCH === '1';
  let dispatchPaused = opts.initialDispatchPaused === true;
  let fallbackDrainGraceMs = DEFAULT_DRAIN_GRACE_MS;
  let fallbackAbortGraceMs = DEFAULT_ABORT_GRACE_MS;
  const rawShutdownTimeout = env.LEAF_SHUTDOWN_TIMEOUT_MS?.trim();
  if (rawShutdownTimeout) {
    const parsedShutdownTimeout = Number.parseInt(rawShutdownTimeout, 10);
    if (Number.isFinite(parsedShutdownTimeout) && parsedShutdownTimeout >= 100) {
      const shutdownReserveMs = Math.min(400, Math.floor(parsedShutdownTimeout * 0.1));
      const runnerShutdownBudgetMs = Math.max(50, parsedShutdownTimeout - shutdownReserveMs);
      fallbackDrainGraceMs = Math.floor(runnerShutdownBudgetMs * 0.8);
      fallbackAbortGraceMs = Math.max(0, runnerShutdownBudgetMs - fallbackDrainGraceMs);
    }
  }
  const drainGraceMs =
    opts.drainGraceMs !== undefined
      ? Math.max(0, Math.floor(opts.drainGraceMs))
      : parseNonNegInt(env.LEAF_RUNNER_DRAIN_MS, fallbackDrainGraceMs);
  const abortGraceMs =
    opts.abortGraceMs !== undefined
      ? Math.max(0, Math.floor(opts.abortGraceMs))
      : parseNonNegInt(env.LEAF_RUNNER_ABORT_GRACE_MS, fallbackAbortGraceMs);

  const emit = (obj: Record<string, unknown>) => {
    if (opts.onEvent) {
      try {
        opts.onEvent(obj);
      } catch {
        // Isolate observer callback failures from runner loop
      }
    }
    if (opts.emitLogs !== false) emitJson(obj);
  };

  const host = await createHostTurnExecutor({
    dbPath,
    tracesDir,
    socketPath,
    workerId: runnerId,
    eventPrefix: 'runner',
    mode,
    policyFilePath: opts.policyFilePath,
    provider: opts.provider,
    ...(opts.rejectUnconfiguredMockFallback ? { rejectUnconfiguredMockFallback: true } : {}),
    runtimeRegistry: opts.runtimeRegistry,
    runTurn: opts.runTurn,
    emit,
    env,
  });

  const initialPolicy = host.policyStore.getSnapshot().policy;
  const envMaxConcurrency = env.LEAF_RUNNER_MAX_CONCURRENCY?.trim()
    ? Number.parseInt(env.LEAF_RUNNER_MAX_CONCURRENCY, 10)
    : undefined;
  const maxConcurrency = clampMaxConcurrency(
    opts.maxConcurrency ?? initialPolicy.runnerMaxConcurrency ?? envMaxConcurrency,
    DEFAULT_RUNNER_MAX_CONCURRENCY,
  );
  let activeNodeDispatch = resolveNodeDispatchPolicy(initialPolicy, {
    env,
    fallbackDelayMsOverride: opts.fallbackDelayMs,
  });
  let lastNodeDispatchKey = nodeDispatchKey(activeNodeDispatch);

  try {
    await host.connect(50, 50);
  } catch (err) {
    await host.close();
    throw err;
  }

  const { store, client, runtimeRegistry, execdClient: sharedExecdClient } = host;
  const requiresNode = createNodeRequirementReader(store);
  const readInboxWaitMs = createInboxWaitReader(store, soonWakeupMs);
  const settingsPath = resolveSettingsFilePath({ settingsPath: opts.settingsPath, dbPath, env });
  const slots = new RunnerSlotManager(maxConcurrency);
  const eventLoopDelay = new EventLoopDelayTracker();
  eventLoopDelay.start();
  const countActiveWarmSessions = (): number => {
    let count = 0;
    try {
      for (const rec of host.workerLifecycle.list()) {
        if (rec.state !== 'closed' && rec.hasLiveProcess) {
          count += 1;
        }
      }
    } catch {
      // Best-effort diagnostics read
    }
    return count;
  };
  const buildRunnerSnapshot = (): RunnerDiagnosticsSnapshot => {
    const mem = process.memoryUsage();
    return {
      ...slots.getSnapshot(),
      pid: process.pid,
      memory: {
        rssBytes: mem.rss,
        heapUsedBytes: mem.heapUsed,
        heapTotalBytes: mem.heapTotal,
      },
      eventLoopDelay: eventLoopDelay.snapshot(),
      activeWarmSessions: countActiveWarmSessions(),
    };
  };
  const diagDataDir = env.LEAF_DATA_DIR?.trim() || path.dirname(path.resolve(dbPath));
  const diagFilePath = diagDataDir
    ? path.join(
        path.resolve(diagDataDir),
        'run',
        `runner-diag-${crypto.createHash('sha256').update(`${runnerId}:${process.pid}`).digest('hex').slice(0, 16)}.json`,
      )
    : null;
  const ownerStartTime = readProcessIdentity(process.pid)?.startTime;
  const publishRunnerDiagnosticsSnapshot = (): void => {
    if (!diagFilePath) return;
    try {
      const snap = buildRunnerSnapshot();
      const payload = {
        version: 1,
        runnerId,
        pid: snap.pid,
        ...(ownerStartTime ? { ownerStartTime } : {}),
        updatedAt: Date.now(),
        state: snap.state,
        maxConcurrency: snap.maxConcurrency,
        inFlightCount: snap.inFlightCount,
        rootInFlightCount: snap.rootInFlightCount,
        memory: snap.memory,
        eventLoopDelay: snap.eventLoopDelay,
        activeWarmSessions: snap.activeWarmSessions,
      };
      writeAtomicPrivateFileSync(diagFilePath, `${JSON.stringify(payload)}\n`, {
        mode: 0o600,
        ensureDir: true,
      });
    } catch {
      // Best-effort diagnostics sidecar; never disrupt runner loop on read-only paths.
    }
  };
  const diagPublishTimer = setInterval(() => {
    if (slots.state === 'running') {
      publishRunnerDiagnosticsSnapshot();
    }
  }, 5_000);
  diagPublishTimer.unref?.();
  let localWorktreePruner: ReturnType<(typeof import('./local-worktree-gc.ts'))['createLocalWorktreePruner']> | null =
    null;
  const effectiveGcExecdClient: NonNullable<Parameters<typeof startWorktreeGcCoordinator>[0]['execdClient']> =
    sharedExecdClient ?? {
      async pruneWorktrees(params) {
        if (slots.state !== 'running') throw new Error('Runner loop stopping');
        if (!localWorktreePruner) {
          const { createLocalWorktreePruner } = await import('./local-worktree-gc.ts');
          if (slots.state !== 'running') throw new Error('Runner loop stopping');
          localWorktreePruner = createLocalWorktreePruner({
            dataDir: env.LEAF_DATA_DIR?.trim() || path.dirname(dbPath),
            stateDbPath: dbPath,
            settingsPath,
            env: { ...env },
          });
        }
        return localWorktreePruner.pruneWorktrees(params);
      },
    };
  const worktreeGcCoordinator: WorktreeGcCoordinatorHandle | null =
    shouldRunnerOwnWorktreeGc(runnerId, env) && opts.worktreeGcIntervalMs !== 0
      ? startWorktreeGcCoordinator({
          client,
          store,
          execdClient: effectiveGcExecdClient,
          dbPath,
          runnerId,
          env,
          ...(opts.worktreeGcIntervalMs !== undefined ? { intervalMs: opts.worktreeGcIntervalMs } : {}),
          ...(opts.worktreeGcInitialDelayMs !== undefined
            ? { initialDelayMs: opts.worktreeGcInitialDelayMs }
            : {}),
          emit,
        })
      : null;
  const agyHomesGcCoordinator: AgyHomesGcCoordinatorHandle | null =
    shouldRunnerOwnAgyHomesGc(runnerId, env) && opts.agyHomesGcIntervalMs !== 0
      ? startAgyHomesGcCoordinator({
          dbPath,
          runnerId,
          env,
          ...(opts.agyHomesGcIntervalMs !== undefined ? { intervalMs: opts.agyHomesGcIntervalMs } : {}),
          ...(opts.agyHomesGcInitialDelayMs !== undefined
            ? { initialDelayMs: opts.agyHomesGcInitialDelayMs }
            : {}),
          emit,
        })
      : null;
  // Runtime slot releases and cooldown transitions should wake all local runners
  // immediately, while the bounded cooldown timer below handles processes that
  // do not receive the transition event.
  const unsubscribeRuntimeState = runtimeRegistry?.onStateChange(() => slots.signalWakeup());
  let runnerHelloDirty = true;
  let runnerHelloInFlight: Promise<void> | null = null;
  const syncRunnerHello = (): Promise<void> => {
    if (!runnerHelloDirty || !client.isConnected()) return Promise.resolve();
    if (runnerHelloInFlight) return runnerHelloInFlight;
    runnerHelloInFlight = (async () => {
      try {
        const res = await client.request<{ ok?: boolean }>({
          op: 'runner.hello',
          runnerId,
          maxConcurrency: slots.maxConcurrency,
        });
        if (res?.ok !== false) {
          runnerHelloDirty = false;
        }
      } catch (err) {
        const code = (err as { code?: string } | null)?.code;
        if (code === 'UNKNOWN_OP' || code === 'INVALID_REQUEST') {
          // Rolling upgrade against an older Kernel without runner.hello: avoid tight-loop retries.
          runnerHelloDirty = false;
        }
      } finally {
        runnerHelloInFlight = null;
      }
    })();
    return runnerHelloInFlight;
  };
  void syncRunnerHello();
  const turnState: RunnerTurnState = {
    actorCooldownUntil: new Map<string, number>(),
    actorFailures: new Map<string, number>(),
    actorErrorStatusVisible: new Set<string>(),
    actorFastFailoverHops: new Map<string, number>(),
    actorBudgetBlocked: new Map<string, WorkspaceBudgetWaitEntry>(),
  };

  let consecutiveIdleTicks = 0;
  let wakeupSignaledBeforeScan = false;
  const deferredSlotWakeups = new Set<string>();
  const signalCoalescedWakeup = (): void => {
    consecutiveIdleTicks = 0;
    if (wakeupSignaledBeforeScan) return;
    wakeupSignaledBeforeScan = true;
    slots.signalWakeup();
  };
  let lastObservedDataVersion = -1;
  let policyHintUntil = 0;
  const policyWatchers = new Map<string, fs.FSWatcher>();
  const watchedPolicyDirs = new Map<string, Set<string>>();

  const watchPolicyFile = (filePath: string | undefined): void => {
    if (!filePath || !filePath.trim()) return;
    const resolved = path.resolve(filePath.trim());
    const dir = path.dirname(resolved);
    const base = path.basename(resolved);
    let names = watchedPolicyDirs.get(dir);
    if (!names) {
      names = new Set<string>();
      watchedPolicyDirs.set(dir, names);
    }
    names.add(base);
    if (policyWatchers.has(dir)) return;
    try {
      const watcher = fs.watch(dir, { persistent: false }, (_eventType, filename) => {
        if (slots.state !== 'running') return;
        const rawName = typeof filename === 'string' ? filename : filename ? String(filename) : '';
        const tracked = watchedPolicyDirs.get(dir);
        if (
          rawName &&
          tracked &&
          !tracked.has(rawName) &&
          ![...tracked].some((name) => rawName.startsWith(`${name}.`))
        ) {
          return;
        }
        policyHintUntil = Date.now() + 400;
        consecutiveIdleTicks = 0;
        slots.signalWakeup();
      });
      watcher.on('error', () => {
        // Best-effort hint watcher; main loop still polls policy on every tick.
      });
      policyWatchers.set(dir, watcher);
    } catch {
      // Directory may not exist yet or fs.watch unsupported; main loop still refreshes policy.
    }
  };
  watchPolicyFile(settingsPath);
  watchPolicyFile(host.policyStore.policyPath);
  watchPolicyFile(initialPolicy.runtimePolicy?.scheduleConfigPath?.trim() || env.LEAF_RUNTIME_SHIFT_SCHEDULE_FILE?.trim());

  const unsubscribe = client.onNotify((msg) => {
    const legacyNotify = (msg as unknown as { notify?: string }).notify;
    if (msg.event === 'wakeup' || legacyNotify === 'actor.wakeup') {
      clearActorCooldownOnRecoveryWakeup(turnState, msg as {
        event?: string;
        notify?: string;
        actorId?: unknown;
        reason?: unknown;
      });
      if (!autoDispatch || dispatchPaused || slots.state !== 'running') return;
      const targetActorId = typeof msg.actorId === 'string' ? msg.actorId.trim() : '';
      if (targetActorId) {
        const activeSlot = slots.getSlot(targetActorId);
        if (activeSlot) {
          if (!deferredSlotWakeups.has(targetActorId)) {
            deferredSlotWakeups.add(targetActorId);
            void activeSlot.promise.finally(() => {
              deferredSlotWakeups.delete(targetActorId);
              if (autoDispatch && !dispatchPaused && slots.state === 'running') {
                const until = turnState.actorCooldownUntil.get(targetActorId);
                if (until === undefined || until <= Date.now()) {
                  signalCoalescedWakeup();
                }
              }
            });
          }
          return;
        }
        const cooldownUntil = turnState.actorCooldownUntil.get(targetActorId);
        if (cooldownUntil !== undefined && cooldownUntil > Date.now()) {
          return;
        }
      }
      signalCoalescedWakeup();
    }
  });

  let drainNotice: Promise<void> | undefined;
  const drainHooks: DrainOptions = {
    drainGraceMs,
    abortGraceMs,
    onDraining: (snapshot, signal) => {
      if (signal !== 'loop_exit') drainNotice = host.beginDrain();
      const ts = Date.now();
      emit({
        event: 'runner.draining', ts, runnerId, pid: process.pid, signal,
        inFlightCount: snapshot.inFlightCount, inFlightActors: snapshot.inFlightActors, drainGraceMs,
      });
      emit({
        event: 'runner.stopping', ts, runnerId, pid: process.pid, signal,
        inFlightCount: snapshot.inFlightCount,
      });
    },
    onAborting: (snapshot, abortReason) => {
      emit({
        event: 'runner.aborting', ts: Date.now(), runnerId, pid: process.pid, reason: abortReason,
        inFlightCount: snapshot.inFlightCount, inFlightActors: snapshot.inFlightActors, abortGraceMs,
      });
    },
    onAbortSlot: async (slot, abortReason) => {
      if (sharedExecdClient) {
        await sharedExecdClient.cancelDelegate({ actorId: slot.actorId, reason: abortReason }).catch(() => {});
      }
    },
  };

  const unsubscribeDisconnect = client.onDisconnect((disconnectReason) => {
    runnerHelloDirty = true;
    const abortReason = `kernel_uds_disconnected:${disconnectReason}`;
    const abortedActors = slots.abortInFlight(abortReason, drainHooks.onAbortSlot);
    if (abortedActors.length > 0) {
      emit({
        event: 'runner.uds_disconnected', ts: Date.now(), runnerId, pid: process.pid,
        reason: disconnectReason, abortedActors,
      });
    }
  });

  const requestStop = (signal: string) => {
    if (slots.state === 'running') {
      slots.beginDrain(signal, drainHooks);
      return;
    }
    if (slots.state === 'draining') {
      slots.escalateAbort(`runner_${signal.toLowerCase()}`, drainHooks);
    }
  };

  if (runtimeRegistry) {
    emit({
      event: 'runner.runtime_registry.ready',
      ts: Date.now(),
      runnerId,
      pid: process.pid,
      telemetry: runtimeRegistry.getRedactedTelemetry(),
      capabilities: runtimeRegistry.getAggregateCapabilities(),
    });
  }

  emit({
    event: 'runner.ready', ts: Date.now(), runnerId, pid: process.pid,
    mode, providerKind: host.providerKind, maxConcurrency: slots.maxConcurrency,
    nodeDispatchMode: activeNodeDispatch.mode,
    fallbackDelayMs: activeNodeDispatch.fallbackDelayMs,
    ...(runtimeRegistry ? { runtimePolicy: runtimeRegistry.policyName, runtimeCount: runtimeRegistry.listProfiles().length } : {}),
    stateDbPath: dbPath, tracesDir, socketPath,
  });
  publishRunnerDiagnosticsSnapshot();

  let turnCounter = 0;
  let lastReconnectAttemptAt = 0;
  const runnerBootId = `${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  const busySkipCooldownMs = Math.max(pollMs * 20, 1_000);

  const launchActorTurn = (
    actorId: string,
    sessionId: string,
    priority: TurnSlotPriority = 'normal',
  ): boolean => {
    const flags: TurnFailureFlags = {
      quarantinedDuringTurn: false,
      circuitBrokenDuringTurn: false,
      providerCircuitOpenDuringTurn: false,
    };
    let turnProvider: string | undefined;
    return slots.launch(
      actorId,
      sessionId,
      async ({ abort, setPhase }) => {
        const res = await host.executeTurn({
          actorId,
          sessionId,
          externalSignal: abort.signal,
          onPhaseChange: setPhase,
          wrapProvider: (effectiveProvider, ctx) => {
            turnProvider = ctx.provider;
            return createGuardedModelProvider({
              actorId,
              effectiveProvider,
              provider: ctx.provider,
              client,
              actorFailures: turnState.actorFailures,
              flags,
            });
          },
        });
        turnProvider = res.provider;

        await settleRunnerTurnSummary({
          summary: res.summary,
          actorId,
          actorName: res.actorRow?.name ?? null,
          actorKind: res.actorRow?.kind ?? null,
          parentId: res.actorRow?.parentId ?? null,
          client,
          store,
          runnerId,
          pollMs,
          busySkipCooldownMs,
          emit,
          signalWakeup: () => slots.signalWakeup(),
          state: turnState,
          flags,
          provider: res.provider,
          settingsPath: opts.settingsPath,
          dbPath,
          env,
        });
      },
      async (failedActorId, err) => {
        const errorMsg = err instanceof Error ? err.message : String(err);
        const actorRow = (() => {
          try {
            return store.actors.get(failedActorId) ?? null;
          } catch {
            return null;
          }
        })();
        await handleRunnerTurnFailure({
          client, store, runnerId, emit, state: turnState,
          actorId: failedActorId,
          actorName: actorRow?.name ?? null,
          actorKind: actorRow?.kind ?? null,
          parentId: actorRow?.parentId ?? null,
          reason: errorMsg,
          flags,
          isError: true, status: 'failed', stepsCompleted: 0,
          ...(turnProvider ? { provider: turnProvider } : {}),
        });
      },
      { priority },
    );
  };

  const applyHotReloadedPolicy = async (): Promise<void> => {
    const { snapshot: snap } = await host.refreshPolicy();
    watchPolicyFile(snap.policy.runtimePolicy?.scheduleConfigPath?.trim() || env.LEAF_RUNTIME_SHIFT_SCHEDULE_FILE?.trim());
    if (opts.maxConcurrency === undefined) {
      const desired = clampMaxConcurrency(
        snap.policy.runnerMaxConcurrency ?? envMaxConcurrency,
        DEFAULT_RUNNER_MAX_CONCURRENCY,
      );
      if (desired !== slots.maxConcurrency) {
        const prev = slots.maxConcurrency;
        slots.setMaxConcurrency(desired);
        consecutiveIdleTicks = 0;
        runnerHelloDirty = true;
        await syncRunnerHello();
        emit({
          event: 'runner.policy.reloaded', ts: Date.now(), runnerId, pid: process.pid,
          revision: snap.revision, field: 'runnerMaxConcurrency', previous: prev, next: desired,
        });
      }
    }
    const nextNodeDispatch = resolveNodeDispatchPolicy(snap.policy, {
      env,
      fallbackDelayMsOverride: opts.fallbackDelayMs,
    });
    const nextNdKey = nodeDispatchKey(nextNodeDispatch);
    if (nextNdKey !== lastNodeDispatchKey) {
      const prevMode = activeNodeDispatch.mode;
      const prevDelay = activeNodeDispatch.fallbackDelayMs;
      activeNodeDispatch = nextNodeDispatch;
      lastNodeDispatchKey = nextNdKey;
      emit({
        event: 'runner.policy.reloaded', ts: Date.now(), runnerId, pid: process.pid,
        revision: snap.revision, field: 'runtimePolicy.nodeDispatch',
        previous: { mode: prevMode, fallbackDelayMs: prevDelay },
        next: { mode: nextNodeDispatch.mode, fallbackDelayMs: nextNodeDispatch.fallbackDelayMs },
      });
      consecutiveIdleTicks = 0;
      slots.signalWakeup();
    }
  };

  let policyWatchTimer: ReturnType<typeof setInterval> | null = null;
  const syncPolicyWatchTimer = (): void => {
    // Only run the 250ms sidecar policy timer while normal slots are saturated (when the main
    // loop parks in waitForNextTick without a poll timer). When idle, the main loop already
    // invokes applyHotReloadedPolicy() on each backed-off tick with zero extra wakeups.
    const shouldWatch = slots.state === 'running' && !slots.canAcceptMore();
    if (shouldWatch && policyWatchTimer === null) {
      policyWatchTimer = setInterval(() => {
        if (slots.state === 'running') {
          void applyHotReloadedPolicy().catch((err) => {
            emit({
              event: 'runner.policy_reload_error',
              ts: Date.now(),
              runnerId,
              pid: process.pid,
              error: err instanceof Error ? err.message : String(err),
            });
          });
        }
      }, 250);
      policyWatchTimer.unref?.();
    } else if (!shouldWatch && policyWatchTimer !== null) {
      clearInterval(policyWatchTimer);
      policyWatchTimer = null;
    }
  };

  const pollErrorMaxBackoffMs =
    opts.pollErrorMaxBackoffMs !== undefined && Number.isFinite(opts.pollErrorMaxBackoffMs)
      ? Math.max(pollMs, Math.floor(opts.pollErrorMaxBackoffMs))
      : DEFAULT_POLL_ERROR_MAX_BACKOFF_MS;
  const idlePollMaxBackoffMs =
    opts.idlePollMaxBackoffMs !== undefined && Number.isFinite(opts.idlePollMaxBackoffMs)
      ? Math.max(pollMs, Math.floor(opts.idlePollMaxBackoffMs))
      : Math.max(pollMs, parseNonNegInt(env.LEAF_RUNNER_IDLE_MAX_POLL_MS, DEFAULT_IDLE_POLL_MAX_BACKOFF_MS));
  const turnStatePruneIntervalMs =
    opts.turnStatePruneIntervalMs !== undefined && Number.isFinite(opts.turnStatePruneIntervalMs)
      ? Math.max(50, Math.floor(opts.turnStatePruneIntervalMs))
      : DEFAULT_TURN_STATE_PRUNE_INTERVAL_MS;
  // Supervisor IDs are runner-1, runner-2, ... . Spread custom IDs too.
  const ordinal = /^runner-([1-9]\d*)$/.exec(runnerId);
  const affinity = createRunnerAffinity(Number(ordinal?.[1]), Number(env.LEAF_RUNNER_POOL_SIZE), pollMs);
  let workerWave = ordinal
    ? Number(ordinal[1]) - 1
    : crypto.createHash('sha256').update(runnerId).digest().readUInt32LE();

  let consecutivePollErrors = 0;
  let lastTurnStatePruneAt = Date.now();
  let lastBudgetReconcileAt = 0;
  const BUDGET_RECONCILE_INTERVAL_MS = 2_000;

  const loopDone = (async () => {
    let drainSummary: DrainResult | null = null;
    try {
      while (slots.state === 'running') {
        let sawCandidates = false;
        let dispatchedAny = false;
        let dbChanged = false;
        let earliestCooldownUntil = Infinity;
        try {
          await applyHotReloadedPolicy();
          if (!client.isConnected()) {
            wakeupSignaledBeforeScan = false;
            consecutiveIdleTicks = 0;
            const reconnectNow = Date.now();
            if (reconnectNow - lastReconnectAttemptAt >= 500) {
              lastReconnectAttemptAt = reconnectNow;
              await host.ensureConnected().catch(() => {});
            }
            if (!client.isConnected()) {
              syncPolicyWatchTimer();
              if (slots.state === 'running') await slots.waitForNextTick(pollMs);
              continue;
            }
          }
          if (runnerHelloDirty) {
            await syncRunnerHello();
          }

          wakeupSignaledBeforeScan = false;
          const currentDataVersion = store.getDataVersion();
          dbChanged = currentDataVersion !== lastObservedDataVersion;
          lastObservedDataVersion = currentDataVersion;

          const now = Date.now();
          const runtimeCooldownUntil = runtimeRegistry?.getEarliestCooldownUntil() ?? null;
          if (runtimeCooldownUntil !== null && runtimeCooldownUntil < earliestCooldownUntil) {
            earliestCooldownUntil = runtimeCooldownUntil;
          }
          if (
            (turnState.actorBudgetBlocked?.size ?? 0) > 0 &&
            now - lastBudgetReconcileAt >= BUDGET_RECONCILE_INTERVAL_MS
          ) {
            lastBudgetReconcileAt = now;
            await reconcileWorkspaceBudgetWaits({
              state: turnState,
              policy: host.policyStore.getSnapshot().policy,
              isLocalProvider: model => host.resolveProvider(model)?.localFree,
              store,
              client,
              runnerId,
              settingsPath: opts.settingsPath,
              dbPath,
              env,
              emit,
              signalWakeup: () => slots.signalWakeup(),
              now,
            });
          }
          if (
            turnState.actorErrorStatusVisible.size > 0 ||
            turnState.actorFailures.size > 0 ||
            (turnState.actorFastFailoverHops?.size ?? 0) > 0 ||
            (turnState.actorBudgetBlocked?.size ?? 0) > 0
          ) {
            if (
              now - lastTurnStatePruneAt >= turnStatePruneIntervalMs ||
              turnState.actorErrorStatusVisible.size >= TURN_STATE_PRUNE_SIZE_THRESHOLD
            ) {
              lastTurnStatePruneAt = now;
              pruneTerminalActorTurnState(turnState, store, slots.getActiveActorIds());
            }
          }

          if (autoDispatch && !dispatchPaused && (slots.canAcceptMore() || slots.canAcceptMore('root'))) {
            const excluded = new Set<string>(slots.getActiveActorIds());
            for (const [id, until] of turnState.actorCooldownUntil.entries()) {
              if (until > now) {
                excluded.add(id);
                if (until < earliestCooldownUntil) earliestCooldownUntil = until;
              } else {
                turnState.actorCooldownUntil.delete(id);
              }
            }

            const available = Math.max(slots.availableSlots(), slots.availableSlots('root'));
            if (available > 0) {
              const useFallbackFilter =
                activeNodeDispatch.mode === 'canary' || activeNodeDispatch.mode === 'active';
              const candidates: Iterable<string> = (function* (): IterableIterator<string> {
                if (!opts.findCandidateActors) {
                  yield* store.iterateCandidateActors(now, excluded, soonWakeupMs);
                  return;
                }
                const pageLimit = Math.max(available, 64);
                const seen = new Set<string>(excluded);
                while (true) {
                  const batch = opts.findCandidateActors(now, seen, soonWakeupMs, pageLimit);
                  if (!Array.isArray(batch)) {
                    for (const id of batch) {
                      if (!seen.has(id)) {
                        seen.add(id);
                        yield id;
                      }
                    }
                    return;
                  }
                  let yieldedInPage = 0;
                  for (const id of batch) {
                    if (seen.has(id)) continue;
                    seen.add(id);
                    yieldedInPage += 1;
                    yield id;
                  }
                  if (yieldedInPage === 0 || batch.length < Math.min(pageLimit, 64)) return;
                }
              })();
              const shouldDefer = affinity?.(performance.now());
              let saturated: Set<string> | undefined;
              const workers: Array<() => void> = [];
              for (const actorId of candidates) {
                if (!slots.canAcceptMore() && !slots.canAcceptMore('root')) break;
                const actorRow = store.actors.get(actorId);
                if (actorRow?.statusLine?.includes('cli_not_authorized') && stillDeniedCli(actorRow, {
                  store, dbPath, settingsPath, env, policy: host.policyStore.getSnapshot().policy,
                })) continue;
                sawCandidates = true;
                const priority: TurnSlotPriority = actorRow?.kind === 'root' ? 'root' : 'normal';
                if (!slots.canAcceptMore(priority)) {
                  // Only the store guarantees root-first ordering. A busy root
                  // slot must never hide candidates for idle worker slots.
                  if (priority === 'normal' && !opts.findCandidateActors) break;
                  continue;
                }
                if (requiresNode(actorId, now, actorRow?.kind)) continue;
                if (runtimeRegistry && priority === 'normal') {
                  const target = validateDelegateModelSyntax(actorRow?.model);
                  if (target?.ok) {
                    saturated ??= runtimeRegistry.getSaturatedAgentTypes();
                    if (saturated.has(target.engine)) continue;
                  }
                }
                let fallbackEvent: Record<string, unknown> | undefined;
                if (useFallbackFilter) {
                  const waitMs = readInboxWaitMs(actorId, now);
                  const decision = evaluateRunnerFallbackEligibility({
                    actorKind: actorRow?.kind,
                    waitMs,
                    nodeDispatch: activeNodeDispatch,
                  });
                  if (!decision.claim) continue;
                  if (decision.isFallback) {
                    // Avoid taking a kernel turn just to return busy on a known-full
                    // delegate pool. Recheck atomically at acquire for every path,
                    // including inferred models, root overflow and concurrent polls.
                    if (runtimeRegistry && priority === 'normal') {
                      const target = validateDelegateModelSyntax(actorRow?.model);
                      if (target?.ok) {
                        saturated ??= runtimeRegistry.getSaturatedAgentTypes();
                        if (saturated.has(target.engine)) continue;
                      }
                    }
                    fallbackEvent = {
                      event: 'runner.node_fallback_claim',
                      ts: now,
                      runnerId,
                      pid: process.pid,
                      actorId,
                      actorKind: actorRow?.kind ?? null,
                      nodeDispatchMode: decision.mode,
                      waitMs: decision.waitMs,
                      fallbackDelayMs: decision.fallbackDelayMs,
                    };
                  }
                }
                if (shouldDefer?.(actorId)) continue;
                const launch = () => {
                  if (fallbackEvent) emit(fallbackEvent);
                  turnCounter += 1;
                  if (launchActorTurn(actorId, `${runnerId}:${runnerBootId}:s${turnCounter}`, priority)) {
                    dispatchedAny = true;
                  }
                };
                if (priority === 'root') launch();
                else {
                  workers.push(launch);
                  if (workers.length >= 4 * slots.availableSlots()) break;
                }
              }
              // Rotate a bounded window of eligible workers in slot-sized batches.
              // Advance after dispatch so a single runner also revisits the oldest batch.
              const count = Math.min(slots.availableSlots(), workers.length);
              if (count > 0) {
                const start = (workerWave++ * count) % workers.length;
                for (let i = 0; i < count; i++) workers[(start + i) % workers.length]!();
              }
            }
          }

          if (consecutivePollErrors > 0) {
            emit({
              event: 'runner.poll_recovered',
              ts: Date.now(),
              runnerId,
              pid: process.pid,
              recoveredAfterErrors: consecutivePollErrors,
            });
            consecutivePollErrors = 0;
          }
        } catch (err) {
          wakeupSignaledBeforeScan = false;
          consecutiveIdleTicks = 0;
          consecutivePollErrors += 1;
          const backoffMs = computePollErrorBackoffMs(pollMs, consecutivePollErrors, pollErrorMaxBackoffMs);
          emit({
            event: 'runner.poll_error',
            ts: Date.now(),
            runnerId,
            pid: process.pid,
            consecutiveErrors: consecutivePollErrors,
            backoffMs,
            error: err instanceof Error ? err.message : String(err),
          });
          syncPolicyWatchTimer();
          if (slots.state === 'running') {
            await slots.waitForNextTick(backoffMs);
          }
          continue;
        }

        if (slots.state === 'running') {
          syncPolicyWatchTimer();
          const nowAfterTick = Date.now();
          const isIdleTick =
            slots.inFlightCount === 0 &&
            !dispatchedAny &&
            !sawCandidates &&
            !dbChanged &&
            nowAfterTick >= policyHintUntil &&
            (turnState.actorBudgetBlocked?.size ?? 0) === 0;
          if (isIdleTick) {
            consecutiveIdleTicks += 1;
          } else {
            consecutiveIdleTicks = 0;
          }
          let nextWaitMs = computeIdlePollBackoffMs(pollMs, consecutiveIdleTicks, idlePollMaxBackoffMs);
          if (earliestCooldownUntil < Infinity) {
            nextWaitMs = Math.min(nextWaitMs, Math.max(10, earliestCooldownUntil - Date.now()));
          }
          if (!opts.findCandidateActors) {
            const nextDueAt = store.getEmptyCandidatesNextDueAt();
            if (nextDueAt !== null) {
              nextWaitMs = Math.min(nextWaitMs, Math.max(10, nextDueAt - Date.now()));
            }
          }
          let rootWakeTimer: ReturnType<typeof setTimeout> | null = null;
          if (!slots.canAcceptMore() && slots.canAcceptMore('root')) {
            rootWakeTimer = setTimeout(() => {
              slots.signalWakeup();
            }, Math.max(pollMs, 100));
            rootWakeTimer.unref?.();
          }
          try {
            await slots.waitForNextTick(nextWaitMs);
          } finally {
            if (rootWakeTimer !== null) clearTimeout(rootWakeTimer);
          }
        }
      }
    } finally {
      clearInterval(diagPublishTimer);
      eventLoopDelay.stop();
      if (diagFilePath) {
        try {
          fs.unlinkSync(diagFilePath);
        } catch {
          // Ignore ENOENT if already removed
        }
      }
      for (const watcher of policyWatchers.values()) {
        try {
          watcher.close();
        } catch {
          // ignore watcher close error
        }
      }
      policyWatchers.clear();
      watchedPolicyDirs.clear();
      if (policyWatchTimer !== null) {
        clearInterval(policyWatchTimer);
        policyWatchTimer = null;
      }
      worktreeGcCoordinator?.stop();
      agyHomesGcCoordinator?.stop();
      if (slots.state === 'running') slots.beginDrain('loop_exit', drainHooks);
      drainSummary = await slots.awaitDrain(drainHooks);
      const sidecarIdleBudgetMs = Math.min(
        1_500,
        Math.max(50, Math.floor((drainGraceMs + abortGraceMs) * 0.15)),
      );
      let sidecarIdleTimer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.allSettled([
          drainNotice,
          worktreeGcCoordinator?.whenIdle(),
          agyHomesGcCoordinator?.whenIdle(),
        ]),
        new Promise<void>((resolve) => {
          sidecarIdleTimer = setTimeout(resolve, sidecarIdleBudgetMs);
          sidecarIdleTimer.unref?.();
        }),
      ]).finally(() => {
        if (sidecarIdleTimer !== undefined) clearTimeout(sidecarIdleTimer);
      });
      unsubscribe();
      unsubscribeDisconnect();
      unsubscribeRuntimeState?.();
      await host.close();
      emit({
        event: 'runner.stopped', ts: Date.now(), runnerId, pid: process.pid,
        drainedCleanly: drainSummary.drainedCleanly,
        escalatedToAbort: drainSummary.escalatedToAbort,
        abortedActors: drainSummary.abortedActors,
        remainingActors: drainSummary.remainingActors,
        durationMs: drainSummary.durationMs,
      });
    }
  })();

  return {
    runnerId,
    get maxConcurrency() {
      return slots.maxConcurrency;
    },
    done: loopDone,
    getSnapshot: () => buildRunnerSnapshot(),
    setDispatchPaused(paused: boolean, reason?: string): void {
      const next = Boolean(paused);
      if (dispatchPaused === next) return;
      dispatchPaused = next;
      emit({
        event: next ? 'runner.dispatch_paused' : 'runner.dispatch_resumed',
        ts: Date.now(),
        runnerId,
        pid: process.pid,
        ...(reason ? { reason } : {}),
        inFlightCount: slots.inFlightCount,
      });
      if (!next && slots.state === 'running') {
        consecutiveIdleTicks = 0;
        slots.signalWakeup();
      }
    },
    isDispatchPaused: () => dispatchPaused,
    async recycleRuntimeSlot(slotId: string, cli?: string): Promise<number> {
      const hibernated = await host.workerLifecycle.hibernateIdleSlotSessions(slotId, {
        ...(cli ? { cliFamily: cli } : {}),
      });
      return hibernated.length;
    },
    async stop(reason = 'SIGTERM'): Promise<void> {
      requestStop(reason);
      await loopDone;
    },
  };
}

export async function runRunnerDaemon(): Promise<void> {
  await applyGlobalFetchProxyFromEnv(process.env);
  const dbPath = process.env.LEAF_STATE_DB;
  const tracesDir = process.env.LEAF_TRACES_DIR;
  const socketPath = process.env.LEAF_KERNEL_SOCK;
  const runnerId = process.env.LEAF_RUNNER_ID || `runner-${process.pid}`;

  if (!dbPath || !tracesDir || !socketPath) {
    process.stderr.write(
      `${JSON.stringify({
        event: 'runner.error', ts: Date.now(), runnerId,
        error: 'missing required env vars: LEAF_STATE_DB, LEAF_TRACES_DIR, LEAF_KERNEL_SOCK',
      })}\n`,
    );
    process.exit(2);
  }

  const explicitMockMode =
    process.env.LEAF_MODEL_PROVIDER?.trim().toLowerCase() === 'mock' ||
    process.env.LEAF_TEST_FORCE_DRIVER?.trim().toLowerCase() === 'mock';
  const running = await startRunnerLoop({
    dbPath,
    tracesDir,
    socketPath,
    runnerId,
    rejectUnconfiguredMockFallback: !explicitMockMode,
    env: process.env,
    emitLogs: true,
  });

  const uninstallShutdown = installEscalatingShutdownListener((sig) => {
    void running.stop(sig);
  });
  try {
    await running.done;
  } finally {
    uninstallShutdown();
  }
}

if (isMainModuleUrl(import.meta.url)) {
  runRunnerDaemon()
    .then(() => process.exit(0))
    .catch((err) => {
      process.stderr.write(
        `${JSON.stringify({
          event: 'runner.fatal', ts: Date.now(), pid: process.pid,
          error: err instanceof Error ? err.message : String(err),
        })}\n`,
      );
      process.exit(1);
    });
}

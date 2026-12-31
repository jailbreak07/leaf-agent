import type { EventLoopDelaySnapshot } from '../../../platform/src/index.ts';
import {
  DEFAULT_SOON_WAKEUP_MS,
  type runTurnLoop,
  type ModelProvider,
  type RuntimeRegistry,
} from '../../../runner/src/index.ts';
import {
  DEFAULT_ABORT_GRACE_MS,
  DEFAULT_DRAIN_GRACE_MS,
  type RunnerSlotManagerSnapshot,
} from '../runner-slot-manager.ts';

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
  /** Optional monotonic deadline (performance.now()) for inline cleanup. */
  stop(reason?: string, deadline?: number): Promise<void>;
}

function parseNonNegInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

export const DEFAULT_POLL_ERROR_MAX_BACKOFF_MS = 5_000;
export const DEFAULT_IDLE_POLL_MAX_BACKOFF_MS = 1_000;
const DEFAULT_TURN_STATE_PRUNE_INTERVAL_MS = 60_000;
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

export function resolveRunnerOptions(opts: RunnerLoopOptions) {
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
  const dispatchPaused = opts.initialDispatchPaused === true;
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
  return {
    env, dbPath, tracesDir, socketPath, runnerId, mode,
    pollMs, soonWakeupMs, autoDispatch, dispatchPaused, drainGraceMs, abortGraceMs,
  };
}

export function resolvePollBounds(opts: RunnerLoopOptions, env: NodeJS.ProcessEnv, pollMs: number) {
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
  return { pollErrorMaxBackoffMs, idlePollMaxBackoffMs, turnStatePruneIntervalMs };
}

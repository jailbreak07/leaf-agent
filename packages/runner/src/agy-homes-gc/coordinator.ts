// Periodic cross-process `agy-homes` GC coordinator and leadership/interval configuration.

import fs from 'node:fs';
import { errorMessage } from '../runner-primitives.ts';
import { resolveGcLockPath, runWithGcCoordinatorLock } from '../worktree-gc-coordinator.ts';
import { type AgyHomesGcReport, resolveDefaultAgyHomesDir } from './gc-inputs.ts';
import { sweepStaleRunnerOneShotHomes } from './oneshot-sweeper.ts';
import { runAgyHomesGc } from './run-gc.ts';

export const DEFAULT_AGY_HOMES_GC_INTERVAL_MS = 30 * 60 * 1000; // 30 minutes
export const DEFAULT_AGY_HOMES_GC_INITIAL_MIN_DELAY_MS = 30_000;
export const DEFAULT_AGY_HOMES_GC_INITIAL_MAX_DELAY_MS = 90_000;

/**
 * Strict allowlist selecting which runner owns periodic `agy-homes` GC:
 * Only `runner-1` and `runner-inline-1` unless overridden via `LEAF_AGY_HOMES_GC_LEADER=1|0`
 * (or disabled globally via `LEAF_AGY_HOMES_GC_ENABLED=0|false`).
 */
export function shouldRunnerOwnAgyHomesGc(
  runnerId: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const enabled = env.LEAF_AGY_HOMES_GC_ENABLED?.trim().toLowerCase();
  if (enabled === '0' || enabled === 'false') return false;
  const leader = env.LEAF_AGY_HOMES_GC_LEADER?.trim().toLowerCase();
  if (leader === '1' || leader === 'true') return true;
  if (leader === '0' || leader === 'false') return false;
  return ['runner-1', 'runner-inline-1'].includes(runnerId.trim());
}

/**
 * Selects whether a local-mode `leaf-node` daemon owns periodic `agy-homes` & ephemeral
 * one-shot home GC. Defaults to `true` (safe to coexist with `runner-1` via cross-process
 * file lock + peer cooldown) unless disabled via `LEAF_AGY_HOMES_GC_ENABLED=0|false` or
 * `LEAF_AGY_HOMES_GC_LEADER=0|false`.
 */
export function shouldNodeOwnAgyHomesGc(
  _nodeId: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const enabled = env.LEAF_AGY_HOMES_GC_ENABLED?.trim().toLowerCase();
  if (enabled === '0' || enabled === 'false') return false;
  const leader = env.LEAF_AGY_HOMES_GC_LEADER?.trim().toLowerCase();
  if (leader === '1' || leader === 'true') return true;
  if (leader === '0' || leader === 'false') return false;
  return true;
}

export function isAgyHomesGcDryRun(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.LEAF_AGY_HOMES_GC_DRY_RUN?.trim().toLowerCase();
  return raw === '1' || raw === 'true';
}

export function resolveAgyHomesGcIntervalMs(
  explicit?: number,
  env: NodeJS.ProcessEnv = process.env,
): number {
  if (typeof explicit === 'number' && Number.isFinite(explicit)) {
    return Math.max(0, Math.floor(explicit));
  }
  const raw = env.LEAF_AGY_HOMES_GC_INTERVAL_MS?.trim();
  if (raw) {
    const parsed = Number.parseInt(raw, 10);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  return DEFAULT_AGY_HOMES_GC_INTERVAL_MS;
}

export function resolveAgyHomesGcInitialDelayMs(
  explicit?: number,
  env: NodeJS.ProcessEnv = process.env,
): number {
  if (typeof explicit === 'number' && Number.isFinite(explicit)) {
    return Math.max(0, Math.floor(explicit));
  }
  const raw = env.LEAF_AGY_HOMES_GC_INITIAL_DELAY_MS?.trim();
  if (raw) {
    const parsed = Number.parseInt(raw, 10);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  const span = DEFAULT_AGY_HOMES_GC_INITIAL_MAX_DELAY_MS - DEFAULT_AGY_HOMES_GC_INITIAL_MIN_DELAY_MS;
  return DEFAULT_AGY_HOMES_GC_INITIAL_MIN_DELAY_MS + Math.floor(Math.random() * span);
}

export interface AgyHomesGcCoordinatorOptions {
  readonly dbPath: string;
  readonly runnerId: string;
  readonly lockPath?: string;
  readonly lockTimeoutMs?: number;
  readonly eventPrefix?: 'runner' | 'node';
  readonly env?: NodeJS.ProcessEnv;
  readonly homesDir?: string;
  readonly intervalMs?: number;
  readonly initialDelayMs?: number;
  readonly emit?: (event: Record<string, unknown>) => void;
}

export interface AgyHomesGcCoordinatorHandle {
  runOnce(override?: { respectPeerCooldown?: boolean }): Promise<AgyHomesGcReport | null>;
  whenIdle(): Promise<void>;
  stop(): void;
}

/**
 * Periodic host `agy-homes` & crash-orphan one-shot ephemeral home GC loop (default 30m).
 * Supports `LEAF_AGY_HOMES_GC_DRY_RUN=1` for report-only rollouts, fails closed on DB/filesystem
 * errors, serializes across coexisting `leaf-runner` / `leaf-node` daemons via cross-process file
 * lock, and skips quietly if `agy-homes` has not been created yet.
 */
export function startAgyHomesGcCoordinator(
  opts: AgyHomesGcCoordinatorOptions,
): AgyHomesGcCoordinatorHandle {
  const env = opts.env ?? process.env;
  const intervalMs = resolveAgyHomesGcIntervalMs(opts.intervalMs, env);
  if (intervalMs <= 0) {
    return { runOnce: async () => null, whenIdle: async () => {}, stop() {} };
  }
  const initialDelayMs = resolveAgyHomesGcInitialDelayMs(opts.initialDelayMs, env);
  const dryRun = isAgyHomesGcDryRun(env);
  const eventPrefix = opts.eventPrefix ?? 'runner';
  const lockPath = resolveGcLockPath('agy-homes-gc.lock', {
    lockPath: opts.lockPath,
    dbPath: opts.dbPath,
    env: opts.env,
  });
  let stopped = false;
  let inFlight = false;
  let activeRunPromise: Promise<AgyHomesGcReport | null> | null = null;

  const executePass = async (override?: { respectPeerCooldown?: boolean }): Promise<AgyHomesGcReport | null> => {
    try {
      const locked = await runWithGcCoordinatorLock<{ report: AgyHomesGcReport | null; sweptOneShot: number }>({
        lockPath,
        ownerId: opts.runnerId,
        lockTimeoutMs: opts.lockTimeoutMs,
        respectPeerCooldown: override?.respectPeerCooldown === true,
        peerCooldownMs: Math.floor(intervalMs * 0.5),
        shouldRecordStamp: (res) => res.report !== null || res.sweptOneShot > 0,
        fn: async () => {
          if (stopped) return { report: null, sweptOneShot: 0 };
          const oneshotReport = await sweepStaleRunnerOneShotHomes({ env, dryRun }).catch(() => null);
          const sweptOneShot = oneshotReport?.removed ?? 0;
          const homesDir = opts.homesDir?.trim() || resolveDefaultAgyHomesDir(opts.dbPath, env);
          if (!fs.existsSync(homesDir)) {
            if (opts.emit && sweptOneShot > 0) {
              opts.emit({
                event: `${eventPrefix}.agy_homes_gc.completed`,
                ts: Date.now(),
                runnerId: opts.runnerId,
                mode: dryRun ? 'dry-run' : 'apply',
                dryRun,
                homesDir,
                scanned: 0,
                reclaimableCount: 0,
                reclaimableBytes: 0,
                deletedCount: 0,
                deletedBytes: 0,
                reapedOneShotEphemeralCount: sweptOneShot,
              });
            }
            return { report: null, sweptOneShot };
          }
          const report = await runAgyHomesGc({ dbPath: opts.dbPath, homesDir, apply: !dryRun });
          const hasActivity = dryRun
            ? report.reclaimableCount > 0 ||
              report.reclaimableConversationsCount > 0 ||
              report.reclaimableSummariesCount > 0 ||
              sweptOneShot > 0
            : report.deletedCount > 0 ||
              report.prunedConversationsCount > 0 ||
              report.prunedSummariesCount > 0 ||
              sweptOneShot > 0;
          if (opts.emit && (dryRun || hasActivity)) {
            opts.emit({
              event: `${eventPrefix}.agy_homes_gc.completed`,
              ts: Date.now(),
              runnerId: opts.runnerId,
              mode: report.mode,
              dryRun,
              homesDir: report.homesDir,
              scanned: report.scanned,
              reclaimableCount: report.reclaimableCount,
              reclaimableBytes: report.reclaimableBytes,
              deletedCount: report.deletedCount,
              deletedBytes: report.deletedBytes,
              reclaimableConversationsCount: report.reclaimableConversationsCount,
              reclaimableConversationsBytes: report.reclaimableConversationsBytes,
              prunedConversationsCount: report.prunedConversationsCount,
              prunedConversationsBytes: report.prunedConversationsBytes,
              reclaimableSummariesCount: report.reclaimableSummariesCount,
              reclaimableSummariesBytes: report.reclaimableSummariesBytes,
              prunedSummariesCount: report.prunedSummariesCount,
              prunedSummariesBytes: report.prunedSummariesBytes,
              ...(sweptOneShot > 0 ? { reapedOneShotEphemeralCount: sweptOneShot } : {}),
            });
          }
          return { report, sweptOneShot };
        },
      });
      if (!locked.acquired) {
        opts.emit?.({
          event: `${eventPrefix}.agy_homes_gc.skipped`,
          ts: Date.now(),
          runnerId: opts.runnerId,
          reason: locked.reason,
        });
        return null;
      }
      if (locked.skippedByPeerCooldown) {
        opts.emit?.({
          event: `${eventPrefix}.agy_homes_gc.skipped`,
          ts: Date.now(),
          runnerId: opts.runnerId,
          reason: 'recently_completed_by_peer',
          peerOwnerId: locked.peerOwnerId,
        });
        return null;
      }
      return locked.value.report;
    } catch (err) {
      opts.emit?.({
        event: `${eventPrefix}.agy_homes_gc.failed`,
        ts: Date.now(),
        runnerId: opts.runnerId,
        homesDir: opts.homesDir?.trim() || resolveDefaultAgyHomesDir(opts.dbPath, env),
        error: errorMessage(err),
      });
      return null;
    }
  };

  const runOnce: AgyHomesGcCoordinatorHandle['runOnce'] = (override) => {
    if (stopped || inFlight) return Promise.resolve(null);
    inFlight = true;
    const task = executePass(override).finally(() => {
      inFlight = false;
      if (activeRunPromise === task) activeRunPromise = null;
    });
    activeRunPromise = task;
    return task;
  };

  let intervalTimer: ReturnType<typeof setInterval> | null = null;
  const initialTimer = setTimeout(() => {
    if (stopped) return;
    void runOnce({ respectPeerCooldown: true });
    intervalTimer = setInterval(() => {
      void runOnce({ respectPeerCooldown: true });
    }, intervalMs);
    intervalTimer.unref?.();
  }, initialDelayMs);
  initialTimer.unref?.();

  return {
    runOnce,
    async whenIdle() {
      if (activeRunPromise) await activeRunPromise.catch(() => {});
    },
    stop() {
      stopped = true;
      clearTimeout(initialTimer);
      if (intervalTimer) {
        clearInterval(intervalTimer);
        intervalTimer = null;
      }
    },
  };
}

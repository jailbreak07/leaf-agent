import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  EventLoopDelayTracker,
  readProcessIdentity,
  writeAtomicPrivateFileSync,
} from '../../../platform/src/index.ts';
import {
  shouldRunnerOwnAgyHomesGc,
  shouldRunnerOwnWorktreeGc,
  startAgyHomesGcCoordinator,
  startWorktreeGcCoordinator,
  type AgyHomesGcCoordinatorHandle,
  type WorktreeGcCoordinatorHandle,
} from '../../../runner/src/index.ts';
import type { RunnerDiagnosticsSnapshot } from './options.ts';
import type { RunnerContext } from './loop.ts';

export function startRunnerSidecars({
  opts, host, slots, dbPath, runnerId, env, settingsPath, emit,
}: RunnerContext) {
  const { store, client, execdClient: sharedExecdClient } = host;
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
  const ACTIVE_DIAG_PUBLISH_INTERVAL_MS = 5_000;
  const IDLE_DIAG_PUBLISH_INTERVAL_MS = 30_000;
  let diagPublishTimer: ReturnType<typeof setTimeout> | null = null;
  let diagStopped = false;
  const scheduleNextDiagPublish = (): void => {
    if (diagStopped || slots.state !== 'running') return;
    const delayMs = slots.inFlightCount > 0 ? ACTIVE_DIAG_PUBLISH_INTERVAL_MS : IDLE_DIAG_PUBLISH_INTERVAL_MS;
    diagPublishTimer = setTimeout(() => {
      diagPublishTimer = null;
      if (diagStopped || slots.state !== 'running') return;
      publishRunnerDiagnosticsSnapshot();
      scheduleNextDiagPublish();
    }, delayMs);
    diagPublishTimer.unref?.();
  };
  scheduleNextDiagPublish();
  let localWorktreePruner: ReturnType<(typeof import('../local-worktree-gc.ts'))['createLocalWorktreePruner']> | null =
    null;
  const effectiveGcExecdClient: NonNullable<Parameters<typeof startWorktreeGcCoordinator>[0]['execdClient']> =
    sharedExecdClient ?? {
      async pruneWorktrees(params) {
        if (slots.state !== 'running') throw new Error('Runner loop stopping');
        if (!localWorktreePruner) {
          const { createLocalWorktreePruner } = await import('../local-worktree-gc.ts');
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

  function stopDiagnostics(): void {
    diagStopped = true;
    if (diagPublishTimer !== null) {
      clearTimeout(diagPublishTimer);
      diagPublishTimer = null;
    }
    eventLoopDelay.stop();
    if (diagFilePath) {
      try {
        fs.unlinkSync(diagFilePath);
      } catch {
        // Ignore ENOENT if already removed
      }
    }
  }

  return {
    buildRunnerSnapshot,
    publishRunnerDiagnosticsSnapshot,
    stopDiagnostics,
    worktreeGcCoordinator,
    agyHomesGcCoordinator,
  };
}

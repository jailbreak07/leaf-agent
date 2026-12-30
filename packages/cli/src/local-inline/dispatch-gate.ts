import fs from 'node:fs';
import path from 'node:path';
import type { KernelRequest, RunningKernel } from '../../../kernel/src/index.ts';
import {
  DEFAULT_SOON_WAKEUP_MS,
  hasTableColumn,
  inboxDeliveryReadySql,
  soonInboxReadySql,
} from '../../../store/src/index.ts';
import type { RunningRunnerLoop } from '../runner-daemon.ts';
import {
  isDesktopExecutionGateReason,
  readDesktopHoldReason,
} from './settings-and-backend.ts';
import type { InlineDesktopHoldReason } from './types.ts';

export interface InlineDispatchGateOptions {
  kernel: RunningKernel;
  inlineEnv: NodeJS.ProcessEnv;
  settingsPath: string;
  initialDesktopHoldReason: InlineDesktopHoldReason | undefined;
  isStopping: () => boolean;
  getKernel: () => RunningKernel | null;
  getRunner: () => RunningRunnerLoop | null;
}

export interface InlineDispatchGate {
  syncInitialGate(): Promise<void>;
  startSettingsWatcher(): void;
  stopSettingsWatcher(): void;
  findInlineCandidateActors(
    now: number,
    excluded: ReadonlySet<string>,
    soonWakeupMs: number,
  ): IterableIterator<string>;
  resolveInlineAcquireInboxSeqs(actorId: string, now: number): number[] | undefined;
  refreshDesktopHold(): { paused: boolean; reason?: string };
  handleUpdateDrainChange(opts: { draining: boolean; reason?: string }): {
    draining: boolean;
    activeTurnCount: number;
  };
}

export function createInlineDispatchGate(opts: InlineDispatchGateOptions): InlineDispatchGate {
  const { inlineEnv, settingsPath, isStopping, getKernel, getRunner } = opts;
  let updateDraining = false;
  let desktopHoldReason: InlineDesktopHoldReason | undefined = opts.initialDesktopHoldReason;
  let desktopGateSyncChain: Promise<void> = Promise.resolve();
  let settingsWatcher: fs.FSWatcher | null = null;

  const queueDesktopGateSync = (hold: InlineDesktopHoldReason | undefined): Promise<void> => {
    const next = desktopGateSyncChain.then(async () => {
      const activeKernel = getKernel();
      if (!activeKernel || isStopping()) return;
      await activeKernel.server.handleRequest(
        {
          id: 'inproc:local-inline',
          op: 'execution.gate',
          draining: hold !== undefined,
          reason: hold ?? 'desktop_execution_gate',
        } as KernelRequest,
        'inproc:local-inline',
      );
    });
    desktopGateSyncChain = next.catch(() => {});
    return next;
  };

  const activeKernelForDispatch = opts.kernel;
  const hasDeliveredAtCol = hasTableColumn(activeKernelForDispatch.db.raw, 'inbox', 'delivered_at');
  const stmtNormalInlineCandidates = activeKernelForDispatch.db.raw.prepare(
    `SELECT i.target_actor_id
     FROM inbox i
     INNER JOIN actors a ON a.id = i.target_actor_id
     WHERE i.drained_at IS NULL
       AND i.target_actor_id != 'user'
       AND i.deliver_at <= ?
       AND ${inboxDeliveryReadySql('i', hasDeliveredAtCol)}
       AND i.read_urgency != 'next'
       AND ${soonInboxReadySql('i')}
       AND a.status NOT IN ('running', 'held', 'exited', 'killed', 'closed')
     GROUP BY i.target_actor_id
     ORDER BY (lower(trim(a.kind)) = 'root') DESC, MIN(i.seq) ASC`,
  );
  // During software update drain (orthogonal to panic_stop / node_paused holds),
  // block brand-new external/user/timer/autopilot work while still allowing in-flight
  // worker/command turns and worker/command/bg_task/wait -> coordinator handoffs to settle.
  const updateDrainHandoffPredicateSql = `
    i.sender_id != 'user'
    AND lower(trim(i.kind)) NOT IN ('timer', 'autopilot_once', 'idle_sweep', 'discovery_hint')
    AND (
      lower(trim(a.kind)) = 'worker'
      OR (
        lower(trim(a.kind)) = 'root'
        AND (
          EXISTS (
            SELECT 1 FROM actors s
            WHERE s.id = i.sender_id
              AND s.id != a.id
              AND lower(trim(s.kind)) = 'worker'
          )
          OR lower(trim(i.kind)) LIKE 'bg_task.%'
          OR lower(trim(i.kind)) LIKE 'wait.%'
          OR lower(trim(i.kind)) IN ('worker_exit', 'worker_done')
        )
      )
    )
  `;
  const stmtUpdateDrainHandoffCandidates = activeKernelForDispatch.db.raw.prepare(
    `SELECT i.target_actor_id
     FROM inbox i
     INNER JOIN actors a ON a.id = i.target_actor_id
     WHERE i.drained_at IS NULL
       AND i.target_actor_id != 'user'
       AND i.deliver_at <= ?
       AND ${inboxDeliveryReadySql('i', hasDeliveredAtCol)}
       AND i.read_urgency != 'next'
       AND ${soonInboxReadySql('i')}
       AND a.status NOT IN ('running', 'held', 'exited', 'killed', 'closed')
       AND (${updateDrainHandoffPredicateSql})
     GROUP BY i.target_actor_id
     ORDER BY (lower(trim(a.kind)) = 'root') DESC, MIN(i.seq) ASC`,
  );
  const stmtUpdateDrainEligibleInboxSeqs = activeKernelForDispatch.db.raw.prepare(
    `SELECT i.seq,
            (i.read_urgency != 'next' AND ${soonInboxReadySql('i')}) AS is_waking
     FROM inbox i
     INNER JOIN actors a ON a.id = i.target_actor_id
     WHERE i.target_actor_id = ?
       AND i.drained_at IS NULL
       AND i.deliver_at <= ?
       AND ${inboxDeliveryReadySql('i', hasDeliveredAtCol)}
       AND (${updateDrainHandoffPredicateSql})
     ORDER BY is_waking DESC, i.seq ASC
     LIMIT 256`,
  );
  const stmtBusyActors = activeKernelForDispatch.db.raw.prepare(
    `SELECT id FROM actors WHERE status IN ('running', 'waiting')`,
  );
  const inlineSoonWakeupMs = Math.max(
    1,
    Number.parseInt(inlineEnv.LEAF_SOON_WAKEUP_MS || String(DEFAULT_SOON_WAKEUP_MS), 10) || DEFAULT_SOON_WAKEUP_MS,
  );

  const findInlineCandidateActors = function* (
    now: number,
    excluded: ReadonlySet<string>,
    soonWakeupMs: number,
  ): IterableIterator<string> {
    if (isStopping() || !getKernel() || desktopHoldReason) return;
    const soonCutoff = now - Math.max(0, Math.floor(soonWakeupMs));
    const stmt = updateDraining ? stmtUpdateDrainHandoffCandidates : stmtNormalInlineCandidates;
    let rows: Array<{ target_actor_id: string }>;
    try {
      rows = stmt.all(now, soonCutoff) as Array<{ target_actor_id: string }>;
    } catch {
      return;
    }
    for (const row of rows) {
      if (isStopping() || !getKernel() || desktopHoldReason) return;
      const id = row.target_actor_id;
      if (!excluded.has(id)) {
        yield id;
      }
    }
  };

  const resolveInlineAcquireInboxSeqs = (actorId: string, now: number): number[] | undefined => {
    if (isStopping() || !getKernel() || desktopHoldReason) return [];
    if (!updateDraining) return undefined;
    const soonCutoff = now - inlineSoonWakeupMs;
    try {
      const rows = stmtUpdateDrainEligibleInboxSeqs.all(soonCutoff, actorId, now) as Array<{
        seq: number;
        is_waking: number;
      }>;
      if (rows.length === 0 || !rows.some((r) => Number(r.is_waking) === 1)) {
        return [];
      }
      return rows.map((r) => Number(r.seq)).sort((a, b) => a - b);
    } catch {
      return [];
    }
  };

  const countActiveUpdateDrainWork = (now = Date.now()): number => {
    const snap = getRunner()?.getSnapshot();
    const inFlightIds = new Set<string>(snap?.inFlightActors ?? []);
    const inFlightCount = snap?.inFlightCount ?? 0;
    if (isStopping() || !getKernel()) return inFlightCount;
    try {
      const soonCutoff = now - inlineSoonWakeupMs;
      for (const row of stmtBusyActors.all() as Array<{ id: string }>) {
        if (row.id) inFlightIds.add(row.id);
      }
      for (const row of stmtUpdateDrainHandoffCandidates.all(now, soonCutoff) as Array<{ target_actor_id: string }>) {
        if (row.target_actor_id) inFlightIds.add(row.target_actor_id);
      }
    } catch {
      // Fall back to runner in-flight snapshot during shutdown.
    }
    return Math.max(inFlightCount, inFlightIds.size);
  };

  const wakeQueuedInlineCandidates = (): void => {
    const activeKernel = getKernel();
    if (isStopping() || !activeKernel || desktopHoldReason || updateDraining) return;
    const now = Date.now();
    try {
      const rows = stmtNormalInlineCandidates.all(now, now - inlineSoonWakeupMs) as Array<{
        target_actor_id: string;
      }>;
      for (const row of rows) {
        activeKernel.server.scheduler.notifyExternalWakeup(row.target_actor_id, {
          reason: 'actor_resumed',
          now,
          requirePendingInbox: true,
        });
      }
    } catch {
      // Best-effort immediate wakeup after update_drain cancellation.
    }
  };

  const computeEffectiveDispatchPause = (): { paused: boolean; reason?: string } => {
    // Desktop execution holds (panic_stop / node_paused) hard-pause the runner.
    // Software update_drain gates new external/timer work in `findInlineCandidateActors`
    // without pausing internal worker -> root settlement handoffs.
    if (desktopHoldReason) return { paused: true, reason: desktopHoldReason };
    return { paused: false };
  };

  const syncRunnerDispatchPause = (): void => {
    const activeRunner = getRunner();
    if (!activeRunner) return;
    const effective = computeEffectiveDispatchPause();
    activeRunner.setDispatchPaused(effective.paused, effective.reason);
  };

  const startSettingsWatcher = (): void => {
    try {
      const settingsDir = path.dirname(settingsPath);
      const settingsBase = path.basename(settingsPath);
      fs.mkdirSync(settingsDir, { recursive: true });
      const watcher = fs.watch(settingsDir, { persistent: false }, (_eventType, filename) => {
        if (isStopping()) return;
        if (filename && String(filename) !== settingsBase) return;
        const nextHold = readDesktopHoldReason(settingsPath, desktopHoldReason);
        if (nextHold !== desktopHoldReason) {
          desktopHoldReason = nextHold;
          if (desktopHoldReason || updateDraining) inlineEnv.LEAF_LOCAL_INLINE_DISPATCH_HOLD = '1';
          else delete inlineEnv.LEAF_LOCAL_INLINE_DISPATCH_HOLD;
          syncRunnerDispatchPause();
          void queueDesktopGateSync(nextHold).catch(() => {
            // The next settings write or Gateway hook retries the serialized sync.
          });
        }
      });
      watcher.on('error', () => {
        // Best-effort live watcher; Gateway hook also updates pause state synchronously.
      });
      watcher.unref?.();
      settingsWatcher = watcher;
    } catch {
      // Ignore if fs.watch is unavailable on the host filesystem.
    }
  };

  const stopSettingsWatcher = (): void => {
    settingsWatcher?.close();
    settingsWatcher = null;
  };

  const refreshDesktopHold = (): { paused: boolean; reason?: string } => {
    desktopHoldReason = readDesktopHoldReason(settingsPath, desktopHoldReason);
    return computeEffectiveDispatchPause();
  };

  const handleUpdateDrainChange = ({ draining, reason }: { draining: boolean; reason?: string }) => {
    const wasUpdateDraining = updateDraining;
    if (isDesktopExecutionGateReason(reason)) {
      if (draining) {
        desktopHoldReason =
          reason === 'panic_stop'
            ? 'panic_stop'
            : (readDesktopHoldReason(settingsPath, desktopHoldReason) ?? 'node_paused');
      } else {
        desktopHoldReason = readDesktopHoldReason(settingsPath);
      }
    } else {
      updateDraining = draining;
      desktopHoldReason = readDesktopHoldReason(settingsPath, desktopHoldReason);
    }
    // The inline runner intentionally keeps software update draining local
    // so worker -> root settlement handoffs can finish. The Gateway node
    // dispatcher must nevertheless observe both this hold and a desktop
    // pause synchronously, so publish one process-local dispatch latch via
    // the shared environment object it was started with.
    if (desktopHoldReason || updateDraining) inlineEnv.LEAF_LOCAL_INLINE_DISPATCH_HOLD = '1';
    else delete inlineEnv.LEAF_LOCAL_INLINE_DISPATCH_HOLD;
    syncRunnerDispatchPause();
    if (wasUpdateDraining && !updateDraining && !desktopHoldReason) {
      wakeQueuedInlineCandidates();
    }
    const activeRunner = getRunner();
    return {
      draining: updateDraining,
      activeTurnCount: updateDraining
        ? countActiveUpdateDrainWork()
        : (activeRunner ? activeRunner.getSnapshot().inFlightCount : 0),
    };
  };

  return {
    // Synchronize the durable Kernel latch before the inline Runner is allowed
    // to claim work. A clear desktop hold preserves an unrelated update drain.
    syncInitialGate: () => queueDesktopGateSync(desktopHoldReason),
    startSettingsWatcher,
    stopSettingsWatcher,
    findInlineCandidateActors,
    resolveInlineAcquireInboxSeqs,
    refreshDesktopHold,
    handleUpdateDrainChange,
  };
}

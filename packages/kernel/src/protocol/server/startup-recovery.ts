import { recoverAutopilotInTx } from '../../scheduler/autopilot.ts';
import { RUNNER_CAPACITY_META_KEY } from '../../scheduler/capacity-snapshot.ts';
import { recoverLocalCommandGroups } from '../../scheduler/local-command-groups.ts';
import { DEFAULT_LOCAL_NODE_ID, type NodeRegistry } from '../../scheduler/node-registry.ts';
import type { TimerScheduler } from '../../scheduler/timers.ts';
import { recoverInterruptedActorsInTx, type TurnRecoveryResult } from '../../scheduler/turn-recovery.ts';
import type { ProviderCircuitRecoveredEvent, TurnScheduler } from '../../scheduler/turn-scheduler.ts';
import type { KernelDb } from '../../store/db.ts';
import type { GroupCommitQueue, GroupCommitTx } from '../../store/group-commit.ts';
import { reconcileWorkspaceStaging } from '../../store/workspace-staging.ts';
import { execHoldAffectedAndNotifyMaster } from '../handlers/actors.ts';
import type { KernelHandlerContext } from '../handlers/handler-context.ts';
import { reconcileHistoryDeleteStaging } from '../handlers/history.ts';
import { clearStaleUpdateDrainOnStartup } from '../handlers/turns.ts';
import type { KernelStatements } from '../statements.ts';

export interface StartupRecoveryDeps {
  readonly db: KernelDb;
  readonly ctx: KernelHandlerContext;
  readonly nodeRegistry: NodeRegistry;
  readonly scheduler: TurnScheduler;
  readonly isClosed: () => boolean;
  readonly resetRunnerConnections: () => void;
  readonly releaseLocalWorktreeLeasesInTx: (
    leases: readonly { leaseId: string; leaseEpoch: number }[],
    now: number,
    tx?: GroupCommitTx,
  ) => string[];
  readonly recordBackgroundError: (
    source: string,
    err: unknown,
    extra?: Record<string, unknown>,
  ) => void;
}

export interface StartupRecoveryOutcome {
  readonly now: number;
  readonly startupRecovery: TurnRecoveryResult;
  readonly startupCommitHooks: Array<() => void>;
}

export async function runStartupRecovery(deps: StartupRecoveryDeps): Promise<StartupRecoveryOutcome> {
  if (!deps.isClosed()) await recoverLocalCommandGroups(deps.db);
  if (deps.isClosed()) {
    const err = new Error('Kernel server closed during start') as Error & { code: string };
    err.code = 'KERNEL_CLOSED';
    throw err;
  }

  // Reconcile any orphaned history.delete `.delete-*` staging directories
  // against committed SQLite state before serving RPCs.
  try {
    const historyReconcile = reconcileHistoryDeleteStaging(deps.db, {
      uploadsDir: deps.ctx.uploadsDir,
      attachmentsDir: deps.ctx.attachmentsDir,
    });
    for (const errMsg of historyReconcile.errors) {
      deps.recordBackgroundError('history_delete_staging_reconcile', new Error(errMsg));
    }
  } catch (err) {
    deps.recordBackgroundError('history_delete_staging_reconcile', err);
  }

  try {
    for (const message of reconcileWorkspaceStaging(deps.db, 'restore')) {
      deps.recordBackgroundError('workspace_restore_reconcile', new Error(message));
    }
  } catch (err) {
    deps.recordBackgroundError('workspace_restore_reconcile', err);
  }

  const now = Date.now();
  const staleRunning = deps.db.raw
    .prepare(
      `SELECT id, name, kind, parent_id AS parentId
       FROM actors
       WHERE kind IN ('root', 'worker')
         AND (
           status = 'running'
           OR id IN (SELECT DISTINCT actor_id FROM turn_attempts WHERE status = 'running')
         )`,
    )
    .all() as Array<{ id: string; name: string; kind: string; parentId: string | null }>;

  let startupRecovery: TurnRecoveryResult = { resumedActorIds: [], exhaustedActorIds: [] };
  const startupCommitHooks: Array<() => void> = [];
  const startupTx: GroupCommitTx = {
    onCommit: (hook) => {
      startupCommitHooks.push(hook);
    },
  };

  deps.resetRunnerConnections();
  deps.db.inTransaction(() => {
    // updateDraining is owned by the updater process. No updater survives
    // a fresh Kernel lifecycle, so clear an orphaned durable latch while
    // preserving independent panic/node-paused holds.
    clearStaleUpdateDrainOnStartup(deps.db, now);
    deps.db.raw
      .prepare(`DELETE FROM kernel_meta WHERE key = ?`)
      .run(RUNNER_CAPACITY_META_KEY);
    // No local runner connection survives a restart. Clear its leases before
    // recovered workers compete for the same paths, even before turn.acquire.
    const local = deps.nodeRegistry.listWorktreeLeases({ nodeId: DEFAULT_LOCAL_NODE_ID, activeOnly: true });
    deps.releaseLocalWorktreeLeasesInTx(local.leases, now, startupTx);
    // Upgrades and offline expiry must not replay old automatic nudges
    // when the timer scheduler rehydrates the undrained inbox.
    recoverAutopilotInTx(deps.db.raw, now);
    if (staleRunning.length > 0) {
      startupRecovery = recoverInterruptedActorsInTx(deps.ctx, staleRunning, 'kernel_restart', now, startupTx);
    }
    // Sweep any remaining orphaned running attempts (e.g. for deleted or command actors)
    // so zero orphaned 'running' rows ever survive kernel startup.
    deps.db.raw
      .prepare(
        `UPDATE turn_attempts
         SET status = 'interrupted',
             failure_reason = COALESCE(failure_reason, 'kernel_restart_orphan_sweep'),
             recovery_source = COALESCE(recovery_source, 'kernel_restart'),
             settled_at = ?,
             updated_at = ?
         WHERE status = 'running'`,
      )
      .run(now, now);
    deps.db.raw
      .prepare(
        `UPDATE turn_attempt_inbox
         SET status = 'interrupted', updated_at = ?
         WHERE status = 'running'`,
      )
      .run(now);
  });

  return { now, startupRecovery, startupCommitHooks };
}

export function finalizeStartupRecovery(
  deps: Pick<StartupRecoveryDeps, 'scheduler' | 'recordBackgroundError'>,
  outcome: StartupRecoveryOutcome,
): void {
  for (const hook of outcome.startupCommitHooks) {
    try {
      hook();
    } catch (err) {
      deps.recordBackgroundError('startup_recovery_hook', err);
    }
  }
  for (const actorId of outcome.startupRecovery.resumedActorIds) {
    deps.scheduler.notifyExternalWakeup(actorId, {
      reason: 'disconnect_recovery',
      now: outcome.now,
      requirePendingInbox: true,
    });
  }
}

export interface ActorStatusSyncDeps {
  readonly db: KernelDb;
  readonly stmts: KernelStatements;
  readonly scheduler: TurnScheduler;
  readonly timers: TimerScheduler;
}

export function syncActorRunningStatus(
  deps: ActorStatusSyncDeps,
  actorId: string,
  next: 'running' | 'idle',
  now: number,
  tx?: GroupCommitTx,
): void {
  const hasActiveTurn = Boolean(deps.scheduler.getActiveTurn(actorId));
  if (next === 'idle' && hasActiveTurn) return;
  if (next === 'running' && !hasActiveTurn) return;
  const row = deps.stmts.stmtSelectActorStatus.get(actorId) as
    | { status: string; kind: string }
    | undefined;
  if (!row || (next === 'running' ? row.status !== 'idle' : row.status !== 'running')) {
    return;
  }
  deps.stmts.stmtUpdateActorStatus.run(next, now, actorId);
  let clearedTransientStatusLine = false;
  if (next === 'running') {
    const lineRow = deps.stmts.stmtSelectActorStatusLine.get(actorId) as { status_line: string | null } | undefined;
    if (lineRow?.status_line && /^\s*\[(?:cooldown|at_capacity|retrying)\b/i.test(lineRow.status_line)) {
      deps.stmts.stmtClearActorStatusLine.run(now, actorId);
      clearedTransientStatusLine = true;
    }
  }
  deps.db.appendSyncAction(
    'actor',
    actorId,
    'upsert',
    { id: actorId, status: next, ...(clearedTransientStatusLine ? { statusLine: null } : {}) },
    now,
  );
  if (next === 'running' && row.kind === 'worker') {
    if (tx) {
      tx.onCommit(() => {
        deps.timers.onWorkerActivated(now);
      });
    } else {
      deps.timers.onWorkerActivated(now);
    }
  }
  if (next === 'idle' && tx) deps.timers.onActorExited(actorId, 'idle', now, tx);
}

export interface ProviderCircuitRecoveryDeps {
  readonly queue: GroupCommitQueue;
  readonly getCtx: () => KernelHandlerContext;
  readonly isClosed: () => boolean;
  readonly recordBackgroundError: (
    source: string,
    err: unknown,
    extra?: Record<string, unknown>,
  ) => void;
}

export function scheduleProviderCircuitRecovery(
  deps: ProviderCircuitRecoveryDeps,
  event: ProviderCircuitRecoveredEvent,
): void {
  if (deps.isClosed()) return;
  void deps.queue
    .enqueue((_db, tx) => {
      execHoldAffectedAndNotifyMaster(
        deps.getCtx(),
        {
          affectedActorIds: event.affectedActors,
          rootActorId: event.rootActorId,
          ...(event.provider && event.provider !== 'default'
            ? { dedupSuffix: event.provider, provider: event.provider }
            : {}),
          circuitState: event.circuitState,
          reason: event.reason,
          recoveryGen: event.recoveryGen,
        },
        event.recoveredAt,
        tx,
      );
    })
    .catch((err) =>
      deps.recordBackgroundError('provider_circuit_recovered', err, {
        provider: event.provider,
        reason: event.reason,
      }),
    );
}

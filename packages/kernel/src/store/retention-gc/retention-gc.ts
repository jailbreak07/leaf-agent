// Bounded retention GC orchestrator for Kernel state.db:
// - Layer 1: `sync_actions` windowed pruning (age + row cap) with monotonic `min_retained_sync_seq` watermark
// - Layer 2: consumed `inbox` (`drained_at IS NOT NULL`) pruning (NEVER deletes unconsumed rows)
// - Layer 3a: expired `boundary_batches` (>7d TTL, always retaining recent & latest batch per actor)
// - Layer 3b: expired inactive `view_entries` (`active = 0`, >14d TTL, NEVER touches `active = 1`)
// - Layer 3c: terminal actor orphaned `view_entries` (`active = 1` -> `0` + trace unpin)
// - Layer 4a: expired holds and old terminal workers only. Idle workers keep their identity and view.

import type { KernelDb } from '../db.ts';
import type { GroupCommitTx } from '../group-commit.ts';
import type {
  BoundaryBatchesPruneResult,
  ConsumedInboxPruneResult,
  InactiveViewEntriesPruneResult,
  LedgerTablePruneResult,
  ResolvedRetentionGcOptions,
  RetentionGcOptions,
  RetentionGcRunResult,
  SyncActionsPruneResult,
  TerminalActorViewsSweepResult,
  WorkerReapResult,
} from '../retention-gc-config.ts';
import {
  createRetentionGcContext,
  getAttemptPolicy,
  type RetentionGcContext,
} from './context.ts';
import { measureStateDbUsage, type WorkDirProbeResult } from './db-usage-and-workdir.ts';
import {
  compactOldSpendTombstonesInTx,
  pruneBoundaryBatchesInTx,
  pruneConsumedInboxInTx,
  pruneExpiredForContentWrite,
  pruneInactiveViewEntriesInTx,
  pruneNodePairingTokensInTx,
  pruneOrphanDeadWorkerMessagesInTx,
  pruneProviderSpendAccountingInTx,
  pruneReleaseTurnOutcomesInTx,
  pruneSettledActorWaitsInTx,
  pruneSettledTurnAttemptsInTx,
  pruneSyncActionsInTx,
  pruneWorktreeLeasesInTx,
} from './ledger-pruners.ts';
import {
  prepareHeldWorkerWorkDirProbes,
  reapIdleWorkersInTx,
  sweepTerminalActorActiveViewsInTx,
} from './worker-reaper.ts';

async function runBoundedPruneLoop(
  enqueueWrite: <T>(fn: (tx: GroupCommitTx) => T) => Promise<T>,
  maxBatches: number,
  batchLimit: number,
  pruneFn: () => { pruned: number },
): Promise<number> {
  let total = 0;
  for (let i = 0; i < maxBatches; i += 1) {
    const res = await enqueueWrite(pruneFn);
    total += res.pruned;
    if (res.pruned < batchLimit) break;
  }
  return total;
}

export class RetentionGc {
  private readonly ctx: RetentionGcContext;
  readonly opts: ResolvedRetentionGcOptions;

  constructor(db: KernelDb, opts: RetentionGcOptions = {}) {
    this.ctx = createRetentionGcContext(db, opts);
    this.opts = this.ctx.opts;
  }

  pruneOrphanDeadWorkerMessagesInTx(): LedgerTablePruneResult {
    return pruneOrphanDeadWorkerMessagesInTx(this.ctx);
  }

  compactOldSpendTombstonesInTx(now: number): LedgerTablePruneResult {
    return compactOldSpendTombstonesInTx(this.ctx, now);
  }

  pruneSyncActionsInTx(now: number, expiredOnly = false): SyncActionsPruneResult {
    return pruneSyncActionsInTx(this.ctx, now, expiredOnly);
  }

  pruneConsumedInboxInTx(now: number): ConsumedInboxPruneResult {
    return pruneConsumedInboxInTx(this.ctx, now);
  }

  pruneBoundaryBatchesInTx(now: number): BoundaryBatchesPruneResult {
    return pruneBoundaryBatchesInTx(this.ctx, now);
  }

  pruneInactiveViewEntriesInTx(now: number): InactiveViewEntriesPruneResult {
    return pruneInactiveViewEntriesInTx(this.ctx, now);
  }

  pruneSettledTurnAttemptsInTx(
    now: number,
    scope?: 'released' | 'other',
    firstBatch = true,
  ): LedgerTablePruneResult {
    return pruneSettledTurnAttemptsInTx(this.ctx, now, scope, firstBatch);
  }

  /** One batch per expired operational table. Never run history or worker GC during admission. */
  pruneExpiredForContentWrite(now: number): void {
    pruneExpiredForContentWrite(this.ctx, now);
  }

  pruneReleaseTurnOutcomesInTx(now: number): LedgerTablePruneResult {
    return pruneReleaseTurnOutcomesInTx(this.ctx, now);
  }

  pruneProviderSpendAccountingInTx(now: number): LedgerTablePruneResult {
    return pruneProviderSpendAccountingInTx(this.ctx, now);
  }

  pruneSettledActorWaitsInTx(now: number): LedgerTablePruneResult {
    return pruneSettledActorWaitsInTx(this.ctx, now);
  }

  pruneWorktreeLeasesInTx(now: number): LedgerTablePruneResult {
    return pruneWorktreeLeasesInTx(this.ctx, now);
  }

  pruneNodePairingTokensInTx(now: number): LedgerTablePruneResult {
    return pruneNodePairingTokensInTx(this.ctx, now);
  }

  sweepTerminalActorActiveViewsInTx(now: number): TerminalActorViewsSweepResult {
    return sweepTerminalActorActiveViewsInTx(this.ctx, now);
  }

  prepareHeldWorkerWorkDirProbes(now: number): Map<string, WorkDirProbeResult> {
    return prepareHeldWorkerWorkDirProbes(this.ctx, now);
  }

  reapIdleWorkersInTx(
    now: number,
    isActorActive?: (actorId: string) => boolean,
    onActorClosed?: (actorId: string, now: number) => void,
    preprobedWorkDirs?: ReadonlyMap<string, WorkDirProbeResult>,
  ): WorkerReapResult {
    return reapIdleWorkersInTx(this.ctx, now, isActorActive, onActorClosed, preprobedWorkDirs);
  }

  async runCycle(
    enqueueWrite: <T>(fn: (tx: GroupCommitTx) => T) => Promise<T>,
    now: number = Date.now(),
    isActorActive?: (actorId: string) => boolean,
    onActorClosed?: (actorId: string, now: number, tx: GroupCommitTx) => void,
    onActorDeleted?: (actorId: string, now: number) => void,
  ): Promise<RetentionGcRunResult> {
    const { db, opts, stmts } = this.ctx;

    let syncActionsPruned = 0;
    let minRetainedSyncSeq = 0;
    for (let i = 0; i < opts.syncActionsMaxBatchesPerCycle; i += 1) {
      const syncRes = await enqueueWrite(() => this.pruneSyncActionsInTx(now));
      syncActionsPruned += syncRes.pruned;
      minRetainedSyncSeq = Math.max(minRetainedSyncSeq, syncRes.minRetainedSyncSeq);
      if (syncRes.pruned < opts.syncActionsBatchLimit) break;
    }
    const inboxRes = await enqueueWrite(() => this.pruneConsumedInboxInTx(now));
    const boundaryBatchesPruned = await runBoundedPruneLoop(
      enqueueWrite,
      opts.boundaryBatchesMaxBatchesPerCycle,
      opts.boundaryBatchesBatchLimit,
      () => this.pruneBoundaryBatchesInTx(now),
    );
    const inactiveViewEntriesPruned = await runBoundedPruneLoop(
      enqueueWrite,
      opts.inactiveViewEntriesMaxBatchesPerCycle,
      opts.inactiveViewEntriesBatchLimit,
      () => this.pruneInactiveViewEntriesInTx(now),
    );
    // Probe candidate held worker work_dirs OUTSIDE the SQLite write lock so slow/stale fs stats never stall BEGIN IMMEDIATE.
    const preprobedHeldWorkDirs = this.prepareHeldWorkerWorkDirProbes(now);
    const workerRes = await enqueueWrite((tx) => {
      const res = this.reapIdleWorkersInTx(
        now,
        isActorActive,
        onActorClosed ? (actorId, ts) => onActorClosed(actorId, ts, tx) : undefined,
        preprobedHeldWorkDirs,
      );
      if (onActorDeleted && res.deletedWorkerIds.length > 0) {
        const deletedIds = [...res.deletedWorkerIds];
        tx.onCommit(() => {
          for (const actorId of deletedIds) onActorDeleted(actorId, now);
        });
      }
      return res;
    });
    let terminalActiveViewsDeactivated = 0;
    for (let i = 0; i < opts.terminalViewSweepMaxBatchesPerCycle; i += 1) {
      const terminalViewRes = await enqueueWrite(() => this.sweepTerminalActorActiveViewsInTx(now));
      terminalActiveViewsDeactivated += terminalViewRes.deactivated;
      if (terminalViewRes.actorsCleaned < opts.terminalViewSweepBatchLimit) break;
    }
    // Conservative bounded retention pruning for settled high-growth execution ledgers & historical waits.
    // Probe outside the write lock first so steady-state cycles with 0 expired rows enqueue zero extra write txns.
    const ledgerCutoff = now - opts.ledgerRetentionMs;
    const pruneLedgerIf = (hasExpired: boolean, fn: () => { pruned: number }) =>
      hasExpired
        ? runBoundedPruneLoop(enqueueWrite, opts.ledgerMaxBatchesPerCycle, opts.ledgerBatchLimit, fn)
        : Promise.resolve(0);
    let turnAttemptsPruned = 0;
    for (const scope of ['released', 'other'] as const) {
      const { statements, retentionMs, limit, batches } = getAttemptPolicy(this.ctx, scope);
      for (let i = 0; i < batches; i++) {
        if (!statements?.probe.get(now - retentionMs)) break;
        const { pruned } = await enqueueWrite(() => this.pruneSettledTurnAttemptsInTx(now, scope, turnAttemptsPruned === 0));
        turnAttemptsPruned += pruned;
        if (pruned < limit) break;
      }
    }
    const releaseTurnOutcomesPruned = await pruneLedgerIf(
      stmts.stmtHasOldReleaseTurnOutcomes?.get(ledgerCutoff) !== undefined,
      () => this.pruneReleaseTurnOutcomesInTx(now),
    );
    const providerSpendAccountingPruned = await pruneLedgerIf(
      stmts.stmtHasOldProviderSpendAccounting?.get(ledgerCutoff) !== undefined,
      () => this.pruneProviderSpendAccountingInTx(now),
    );
    const settledActorWaitsPruned = await pruneLedgerIf(
      stmts.stmtHasOldSettledActorWaits.get(ledgerCutoff) !== undefined,
      () => this.pruneSettledActorWaitsInTx(now),
    );
    const worktreeLeasesPruned = await pruneLedgerIf(
      stmts.stmtHasOldWorktreeLeases?.get(now - opts.worktreeLeasesRetentionMs) !== undefined,
      () => this.pruneWorktreeLeasesInTx(now),
    );
    const nodePairingTokensPruned = await pruneLedgerIf(
      stmts.stmtHasOldNodePairingTokens?.get(now - opts.nodePairingTokensRetentionMs) !== undefined,
      () => this.pruneNodePairingTokensInTx(now),
    );
    const deadWorkerMessagesPruned = await pruneLedgerIf(
      stmts.stmtHasOrphanDeadWorkerMessages.get() !== undefined,
      () => this.pruneOrphanDeadWorkerMessagesInTx(),
    );
    const spendTombstonesCompacted = await pruneLedgerIf(
      stmts.stmtHasCompactableSpendTombstones.get(ledgerCutoff) !== undefined,
      () => this.compactOldSpendTombstonesInTx(now),
    );

    // Run page reclamation only after all retention writes have committed.
    // KernelDb bounds incremental work and skips busy/transactional databases.
    // Capacity pressure is reported from the same cycle so callers can surface
    // a clear warning rather than silently deleting human-authored history.
    db.reclaimFreePages(4096);
    const stateDbUsage = measureStateDbUsage(db);
    const stateDbTarget = opts.stateDbMaxBytes > 0
      ? Math.min(opts.stateDbMaxBytes, opts.stateDbTargetBytes)
      : 0;

    return {
      ranAt: now,
      syncActionsPruned,
      minRetainedSyncSeq,
      consumedInboxPruned: inboxRes.pruned,
      boundaryBatchesPruned,
      inactiveViewEntriesPruned,
      terminalActiveViewsDeactivated,
      idleWorkersClosed: 0,
      heldWorkersClosed: workerRes.closedHeldWorkerIds.length,
      terminalWorkersDeleted: workerRes.deletedWorkerIds.length,
      closedWorkerIds: workerRes.closedWorkerIds,
      closedHeldWorkerIds: workerRes.closedHeldWorkerIds,
      deletedWorkerIds: workerRes.deletedWorkerIds,
      turnAttemptsPruned,
      releaseTurnOutcomesPruned,
      providerSpendAccountingPruned,
      settledActorWaitsPruned,
      worktreeLeasesPruned,
      nodePairingTokensPruned,
      deadWorkerMessagesPruned,
      spendTombstonesCompacted,
      stateDbBytes: stateDbUsage.bytes,
      stateDbPressure: stateDbTarget > 0 && stateDbUsage.bytes >= stateDbTarget,
    };
  }
}

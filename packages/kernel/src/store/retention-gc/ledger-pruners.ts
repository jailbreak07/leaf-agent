// Transactional retention pruners for sync_actions, consumed inbox, boundary batches,
// inactive view entries, spend tombstones/accounting, dead worker messages, and execution ledgers.

import {
  MIN_RETAINED_SYNC_SEQ_KEY,
  getMinRetainedSyncSeq,
  type BoundaryBatchesPruneResult,
  type ConsumedInboxPruneResult,
  type InactiveViewEntriesPruneResult,
  type LedgerTablePruneResult,
  type SyncActionsPruneResult,
} from '../retention-gc-config.ts';
import {
  cleanupDeletedWorkerMessagesInTx,
  cleanupOrphanInboxRefsInTx,
  getAttemptPolicy,
  pruneWithStmt,
  unpinTracesInTx,
  type RetentionGcContext,
} from './context.ts';

export function pruneOrphanDeadWorkerMessagesInTx(ctx: RetentionGcContext): LedgerTablePruneResult {
  const deleted = ctx.stmts.stmtDeleteOrphanDeadWorkerMessagesBatch.all(
    ctx.opts.ledgerBatchLimit,
  ) as Array<{ id?: string; trace_id?: string | null }>;
  if (deleted.length > 0) {
    const traceRows = cleanupDeletedWorkerMessagesInTx(ctx, deleted);
    if (traceRows.length > 0) unpinTracesInTx(ctx, traceRows);
  }
  return { pruned: deleted.length };
}

export function compactOldSpendTombstonesInTx(ctx: RetentionGcContext, now: number): LedgerTablePruneResult {
  const rows = ctx.stmts.stmtSelectCompactableSpendTombstones.all(
    now - ctx.opts.ledgerRetentionMs,
    ctx.opts.ledgerBatchLimit,
  ) as Array<{
    actor_id: string;
    project_id: string | null;
    spent_cents: number;
    deleted_at: number;
  }>;
  if (rows.length === 0) return { pruned: 0 };

  const rollups = new Map<string, { projectId: string | null; spentCents: number; deletedAt: number }>();
  for (const row of rows) {
    const rollupActorId = `__rollup:${row.project_id ?? ''}`;
    const existing = rollups.get(rollupActorId);
    const spent = Math.max(0, Math.trunc(Number(row.spent_cents ?? 0)));
    const deletedAt = Math.trunc(Number(row.deleted_at ?? now));
    if (existing) {
      existing.spentCents += spent;
      if (deletedAt > existing.deletedAt) existing.deletedAt = deletedAt;
    } else {
      rollups.set(rollupActorId, { projectId: row.project_id ?? null, spentCents: spent, deletedAt });
    }
  }

  for (const [rollupActorId, acc] of rollups) {
    ctx.stmts.stmtUpsertSpendTombstoneRollup.run(rollupActorId, acc.projectId, acc.spentCents, acc.deletedAt);
  }
  let compacted = 0;
  for (const row of rows) {
    compacted += Number(ctx.stmts.stmtDeleteSpendTombstoneByActorId.run(row.actor_id).changes ?? 0);
  }
  return { pruned: compacted };
}

export function pruneSyncActionsInTx(
  ctx: RetentionGcContext,
  now: number,
  expiredOnly = false,
): SyncActionsPruneResult {
  const cutoffTs = now - ctx.opts.syncActionsRetentionMs;
  const totalRows = Number((ctx.stmts.stmtCountSyncActions.get() as { cnt?: number } | undefined)?.cnt ?? 0);
  if (totalRows <= 1) {
    return { pruned: 0, maxPrunedSeq: null, minRetainedSyncSeq: getMinRetainedSyncSeq(ctx.db.raw) };
  }

  const maxSeq = Number((ctx.stmts.stmtMaxSyncSeq.get() as { max_seq?: number } | undefined)?.max_seq ?? 0);
  const minInWindow = (ctx.stmts.stmtMinSeqAtOrAfterTs.get(cutoffTs) as { min_seq?: number | null } | undefined)?.min_seq;
  const timeExclusiveSeq = minInWindow === null || minInWindow === undefined ? maxSeq : Number(minInWindow);

  let countExclusiveSeq = 0;
  if (!expiredOnly && totalRows > ctx.opts.syncActionsMaxRows) {
    const keepRow = ctx.stmts.stmtKeepFromSeq.get(ctx.opts.syncActionsMaxRows - 1) as { seq?: number } | undefined;
    if (keepRow?.seq !== undefined) countExclusiveSeq = Number(keepRow.seq);
  }

  const pruneExclusiveSeq = Math.min(Math.max(timeExclusiveSeq, countExclusiveSeq), maxSeq);
  if (pruneExclusiveSeq <= 1) {
    return { pruned: 0, maxPrunedSeq: null, minRetainedSyncSeq: getMinRetainedSyncSeq(ctx.db.raw) };
  }

  const batch = ctx.stmts.stmtSelectSyncPruneBatch.get(pruneExclusiveSeq, ctx.opts.syncActionsBatchLimit) as
    | { max_seq?: number | null; cnt?: number }
    | undefined;
  const count = Number(batch?.cnt ?? 0);
  const maxPrunedSeq = batch?.max_seq !== null && batch?.max_seq !== undefined ? Number(batch.max_seq) : null;
  if (count === 0 || maxPrunedSeq === null) {
    return { pruned: 0, maxPrunedSeq: null, minRetainedSyncSeq: getMinRetainedSyncSeq(ctx.db.raw) };
  }

  const pruned = Number(ctx.stmts.stmtDeleteSyncUpTo.run(maxPrunedSeq).changes ?? 0);
  const existingWmRow = ctx.stmts.stmtGetMeta.get(MIN_RETAINED_SYNC_SEQ_KEY) as { val?: string } | undefined;
  const existingWm =
    existingWmRow?.val !== undefined && Number.isFinite(Number(existingWmRow.val))
      ? Math.trunc(Number(existingWmRow.val))
      : 0;
  const nextWatermark = Math.max(existingWm, maxPrunedSeq + 1);
  ctx.stmts.stmtUpsertMeta.run(MIN_RETAINED_SYNC_SEQ_KEY, String(nextWatermark), now);
  return {
    pruned,
    maxPrunedSeq,
    minRetainedSyncSeq: Math.max(nextWatermark, getMinRetainedSyncSeq(ctx.db.raw)),
  };
}

export function pruneConsumedInboxInTx(ctx: RetentionGcContext, now: number): ConsumedInboxPruneResult {
  const deleted = ctx.stmtDeleteConsumedInboxReturning.all(
    now - ctx.opts.consumedInboxRetentionMs,
    ctx.opts.consumedInboxBatchLimit,
  ) as Array<{ seq?: number }>;
  if (deleted.length > 0) {
    cleanupOrphanInboxRefsInTx(ctx, deleted);
  }
  return { pruned: deleted.length };
}

export function pruneBoundaryBatchesInTx(ctx: RetentionGcContext, now: number): BoundaryBatchesPruneResult {
  return pruneWithStmt(
    ctx.stmts.stmtDeleteExpiredBoundaryBatches,
    ctx.opts.boundaryBatchesRetentionMs,
    ctx.opts.boundaryBatchesBatchLimit,
    now,
  );
}

export function pruneInactiveViewEntriesInTx(ctx: RetentionGcContext, now: number): InactiveViewEntriesPruneResult {
  return pruneWithStmt(
    ctx.stmts.stmtDeleteInactiveViewEntries,
    ctx.opts.inactiveViewEntriesRetentionMs,
    ctx.opts.inactiveViewEntriesBatchLimit,
    now,
  );
}

export function pruneSettledTurnAttemptsInTx(
  ctx: RetentionGcContext,
  now: number,
  scope?: 'released' | 'other',
  firstBatch = true,
): LedgerTablePruneResult {
  // Without statistics SQLite can scan every claim for the actor on each
  // cascading delete. KernelDb bounds ANALYZE to a sample of 400 rows.
  if (firstBatch) ctx.stmts.stmtAnalyzeAttemptInbox?.run();
  let pruned = 0;
  for (const kind of ['released', 'other'] as const) {
    if (scope && kind !== scope) continue;
    const { statements, retentionMs, limit } = getAttemptPolicy(ctx, kind);
    pruned += pruneWithStmt(statements?.prune, retentionMs, limit, now).pruned;
  }
  return { pruned };
}

/** One batch per expired operational table. Never run history or worker GC during admission. */
export function pruneExpiredForContentWrite(ctx: RetentionGcContext, now: number): void {
  ctx.db.inTransaction(() => {
    if (ctx.stmts.releasedAttempts?.probe.get(now - ctx.opts.releasedTurnAttemptsRetentionMs)) {
      pruneSettledTurnAttemptsInTx(ctx, now, 'released');
    }
    pruneSyncActionsInTx(ctx, now, true);
    pruneBoundaryBatchesInTx(ctx, now);
    pruneInactiveViewEntriesInTx(ctx, now);
  });
}

export function pruneReleaseTurnOutcomesInTx(ctx: RetentionGcContext, now: number): LedgerTablePruneResult {
  return pruneWithStmt(ctx.stmts.stmtDeleteOldReleaseTurnOutcomes, ctx.opts.ledgerRetentionMs, ctx.opts.ledgerBatchLimit, now);
}

export function pruneProviderSpendAccountingInTx(ctx: RetentionGcContext, now: number): LedgerTablePruneResult {
  if (!ctx.stmts.stmtSelectOldProviderSpendAccounting || !ctx.stmts.stmtDeleteProviderSpendAccountingById) {
    return { pruned: 0 };
  }
  const candidates = ctx.stmts.stmtSelectOldProviderSpendAccounting.all(
    now - ctx.opts.ledgerRetentionMs,
    ctx.opts.ledgerBatchLimit,
  ) as Array<{
    accounting_id: string;
    actor_id: string;
    turn_id: string;
    cost_cents: number;
    input_tokens: number;
    output_tokens: number;
    created_at: number;
  }>;
  if (candidates.length === 0) return { pruned: 0 };

  let pruned = 0;
  for (const row of candidates) {
    const costCents = Math.max(0, Math.trunc(Number(row.cost_cents ?? 0)));
    const inputTokens = Math.max(0, Math.trunc(Number(row.input_tokens ?? 0)));
    const outputTokens = Math.max(0, Math.trunc(Number(row.output_tokens ?? 0)));
    const hasAccountingValue = costCents > 0 || inputTokens > 0 || outputTokens > 0;
    // Preserve unmirrored, unsuperseded historical provider charges in permanent
    // `api_spend` before pruning the 30-day replay cache so `window=all` totals
    // and token counts never shrink across RetentionGc cycles.
    if (
      hasAccountingValue &&
      ctx.stmts.stmtArchiveProviderSpendToApiSpend &&
      ctx.stmts.stmtHasApiSpendByAccountingId &&
      ctx.stmts.providerSpendSupersession &&
      !ctx.stmts.stmtHasApiSpendByAccountingId.get(row.accounting_id) &&
      !ctx.stmts.providerSpendSupersession.isSuperseded(row)
    ) {
      const meta = JSON.stringify({
        model: 'provider/unknown',
        billingMode: 'billed',
        inputTokens,
        outputTokens,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        inputTokensIncludesCache: true,
      });
      ctx.stmts.stmtArchiveProviderSpendToApiSpend.run(
        row.accounting_id,
        row.actor_id,
        costCents * 1_000_000,
        costCents,
        row.actor_id,
        row.created_at,
        meta,
      );
    }
    pruned += Number(ctx.stmts.stmtDeleteProviderSpendAccountingById.run(row.accounting_id).changes ?? 0);
  }
  return { pruned };
}

export function pruneSettledActorWaitsInTx(ctx: RetentionGcContext, now: number): LedgerTablePruneResult {
  return pruneWithStmt(ctx.stmts.stmtDeleteOldSettledActorWaits, ctx.opts.ledgerRetentionMs, ctx.opts.ledgerBatchLimit, now);
}

export function pruneWorktreeLeasesInTx(ctx: RetentionGcContext, now: number): LedgerTablePruneResult {
  return pruneWithStmt(ctx.stmts.stmtDeleteOldWorktreeLeases, ctx.opts.worktreeLeasesRetentionMs, ctx.opts.ledgerBatchLimit, now);
}

export function pruneNodePairingTokensInTx(ctx: RetentionGcContext, now: number): LedgerTablePruneResult {
  return pruneWithStmt(ctx.stmts.stmtDeleteOldNodePairingTokens, ctx.opts.nodePairingTokensRetentionMs, ctx.opts.ledgerBatchLimit, now);
}

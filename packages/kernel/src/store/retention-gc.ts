// Bounded retention GC for Kernel state.db:
// - Layer 1: `sync_actions` windowed pruning (age + row cap) with monotonic `min_retained_sync_seq` watermark
// - Layer 2: consumed `inbox` (`drained_at IS NOT NULL`) pruning (NEVER deletes unconsumed rows)
// - Layer 3a: expired `boundary_batches` (>7d TTL, always retaining recent & latest batch per actor)
// - Layer 3b: expired inactive `view_entries` (`active = 0`, >14d TTL, NEVER touches `active = 1`)
// - Layer 3c: terminal actor orphaned `view_entries` (`active = 1` -> `0` + trace unpin)
// - Layer 4a: 1-turn idle one-shot worker auto-close & old terminal worker auto-reap (NEVER touches root/project/active)

import fs from 'node:fs';
import type { StatementSync } from 'node:sqlite';
import type { KernelDb } from './db.ts';
import type { GroupCommitTx } from './group-commit.ts';
import {
  HELD_WORKER_SCAN_CURSOR_KEY,
  MIN_RETAINED_SYNC_SEQ_KEY,
  getMinRetainedSyncSeq,
  prepareRetentionGcStatements,
  resolveRetentionGcOptions,
  type BoundaryBatchesPruneResult,
  type ConsumedInboxPruneResult,
  type InactiveViewEntriesPruneResult,
  type LedgerTablePruneResult,
  type ResolvedRetentionGcOptions,
  type RetentionGcOptions,
  type RetentionGcRunResult,
  type RetentionGcStatements,
  type SyncActionsPruneResult,
  type TerminalActorViewsSweepResult,
  type WorkerReapResult,
} from './retention-gc-config.ts';

export * from './retention-gc-config.ts';

export type WorkDirProbeResult =
  | { state: 'ok' }
  | { state: 'missing'; reason: 'missing' | 'not_a_directory'; errno?: string }
  | { state: 'inaccessible'; errno: string; message?: string };

// Released leases can arrive much faster than the other ledgers. Yield the
// writer between batches and limit synchronous admission to a single batch.
const RELEASED_ATTEMPTS_BATCH_LIMIT = 2_000;
const RELEASED_ATTEMPTS_BATCHES_PER_CYCLE = 32;

const DEFINITE_MISSING_WORKDIR_ERRNOS = new Set<string>(['ENOENT', 'ENOTDIR']);

export interface StateDbUsage {
  /** SQLite pages that are currently in use, excluding freelist pages. */
  effectivePageBytes: number;
  /** Main database file size on disk. */
  physicalDbBytes: number;
  /** WAL sidecar size on disk, when present. */
  walBytes: number;
  /** Background pressure includes physical disk space awaiting reclamation. */
  bytes: number;
}

function effectiveStateDbBytes(db: KernelDb): number {
  let pageSize = 0;
  let pageCount = 0;
  let freelistCount = 0;
  try {
    pageSize = Number((db.raw.prepare('PRAGMA page_size').get() as { page_size?: unknown } | undefined)?.page_size ?? 0);
    pageCount = Number((db.raw.prepare('PRAGMA page_count').get() as { page_count?: unknown } | undefined)?.page_count ?? 0);
    freelistCount = Number((db.raw.prepare('PRAGMA freelist_count').get() as { freelist_count?: unknown } | undefined)?.freelist_count ?? 0);
  } catch {
    // A closed or legacy connection reports zero logical usage. Physical sizes
    // below remain useful when available.
  }
  return Number.isSafeInteger(pageSize) && pageSize > 0 && Number.isSafeInteger(pageCount) && pageCount >= 0
      ? Math.max(0, pageCount - Math.max(0, freelistCount)) * pageSize
      : 0;
}

// Closing any independent descriptor for the main DB inode releases SQLite's
// process-wide POSIX locks. Use stat(2) even when a connection is already open.
function fileSize(filePath: string): number {
  try {
    return fs.statSync(filePath, { throwIfNoEntry: false })?.size ?? 0;
  } catch {
    return 0;
  }
}

/** Content admission counts live pages only, falling back to the main file. */
export function measureLiveStateDbBytes(db: KernelDb): number {
  const bytes = effectiveStateDbBytes(db);
  return bytes > 0 || db.dbPath === ':memory:' ? bytes : fileSize(db.dbPath);
}

/**
 * Measure state.db without opening a second connection or forcing a blocking
 * checkpoint. The effective page count catches logical growth while db+WAL
 * catches bytes that still occupy disk before the next checkpoint.
 */
export function measureStateDbUsage(db: KernelDb): StateDbUsage {
  const effectivePageBytes = effectiveStateDbBytes(db);
  const physicalDbBytes = db.dbPath === ':memory:' ? 0 : fileSize(db.dbPath);
  const walBytes = db.dbPath === ':memory:' ? 0 : fileSize(`${db.dbPath}-wal`);
  return {
    effectivePageBytes,
    physicalDbBytes,
    walBytes,
    bytes: Math.max(effectivePageBytes, physicalDbBytes + walBytes),
  };
}

export function probeWorkDir(dirPath: string): WorkDirProbeResult {
  try {
    const stat = fs.statSync(dirPath);
    if (stat.isDirectory()) return { state: 'ok' };
    return { state: 'missing', reason: 'not_a_directory' };
  } catch (err) {
    const e = err as NodeJS.ErrnoException | null;
    const errno = typeof e?.code === 'string' && e.code.trim().length > 0 ? e.code.trim() : 'UNKNOWN';
    if (DEFINITE_MISSING_WORKDIR_ERRNOS.has(errno)) {
      return { state: 'missing', reason: 'missing', errno };
    }
    return {
      state: 'inaccessible',
      errno,
      ...(typeof e?.message === 'string' && e.message.trim().length > 0 ? { message: e.message } : {}),
    };
  }
}

interface HeldWorkerScanCursor {
  updatedAt: number;
  id: string;
}

type HeldWorkerCandidate = {
  id: string;
  name: string;
  parent_id: string | null;
  project_id: string | null;
  model: string | null;
  work_dir: string | null;
  hold_reason: string | null;
  updated_at: number;
};

export class RetentionGc {
  private readonly db: KernelDb;
  readonly opts: ResolvedRetentionGcOptions;
  private readonly stmts: RetentionGcStatements;
  private readonly stmtDeleteConsumedInboxReturning: StatementSync;
  private readonly stmtDeleteActorDrainedInboxReturning: StatementSync;
  private readonly stmtDeleteDeliverablesForInboxSeqs: StatementSync | null;
  private readonly stmtDeleteIssueCloseEventsForInboxSeqs: StatementSync | null;

  constructor(db: KernelDb, opts: RetentionGcOptions = {}) {
    this.db = db;
    this.opts = resolveRetentionGcOptions(opts);
    this.stmts = prepareRetentionGcStatements(db);
    const appendReturningSeq = (stmt: StatementSync): StatementSync => {
      const sql = stmt.sourceSQL.trim().replace(/;+$/, '');
      return db.raw.prepare(/\bRETURNING\b/i.test(sql) ? sql : `${sql} RETURNING seq`);
    };
    const tableExists = (name: string): boolean =>
      Boolean(db.raw.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1`).get(name));
    this.stmtDeleteConsumedInboxReturning = appendReturningSeq(this.stmts.stmtDeleteConsumedInbox);
    this.stmtDeleteActorDrainedInboxReturning = appendReturningSeq(this.stmts.stmtDeleteActorDrainedInbox);
    this.stmtDeleteDeliverablesForInboxSeqs = tableExists('deliverables')
      ? db.raw.prepare(`
          DELETE FROM deliverables
          WHERE message_id IN (SELECT 'inbox:' || CAST(value AS TEXT) FROM json_each(?))
             OR (source_kind = 'inbox' AND source_id IN (SELECT CAST(value AS TEXT) FROM json_each(?)))
        `)
      : null;
    this.stmtDeleteIssueCloseEventsForInboxSeqs = tableExists('issue_close_events')
      ? db.raw.prepare(`
          DELETE FROM issue_close_events
          WHERE inbox_seq IN (SELECT CAST(value AS INTEGER) FROM json_each(?))
        `)
      : null;
  }

  private cleanupOrphanInboxRefsInTx(deletedRows: ReadonlyArray<{ seq?: number }>): void {
    if (deletedRows.length === 0) return;
    const seqs: number[] = [];
    for (const row of deletedRows) {
      const seq = Number(row.seq);
      if (Number.isSafeInteger(seq)) seqs.push(seq);
    }
    if (seqs.length === 0) return;
    const seqsJson = JSON.stringify(seqs);
    this.stmtDeleteDeliverablesForInboxSeqs?.run(seqsJson, seqsJson);
    this.stmtDeleteIssueCloseEventsForInboxSeqs?.run(seqsJson);
  }

  private cleanupDeletedWorkerMessagesInTx(
    deletedMsgs: ReadonlyArray<{ id?: string; trace_id?: string | null }>,
  ): Array<{ trace_id: string }> {
    if (deletedMsgs.length === 0) return [];
    const messageIds: string[] = [];
    const traceRows: Array<{ trace_id: string }> = [];
    const seenTraceIds = new Set<string>();
    for (const row of deletedMsgs) {
      if (typeof row.id === 'string' && row.id.length > 0) {
        messageIds.push(row.id);
        const stepsTraceId = `steps:${row.id}`;
        if (!seenTraceIds.has(stepsTraceId)) {
          seenTraceIds.add(stepsTraceId);
          traceRows.push({ trace_id: stepsTraceId });
        }
      }
      if (typeof row.trace_id === 'string' && row.trace_id.length > 0 && !seenTraceIds.has(row.trace_id)) {
        seenTraceIds.add(row.trace_id);
        traceRows.push({ trace_id: row.trace_id });
      }
    }
    if (messageIds.length > 0 && this.stmts.stmtDeleteMessageSearchEdges) {
      const idsJson = JSON.stringify(messageIds);
      this.stmts.stmtDeleteMessageSearchEdges.run(idsJson, idsJson);
    }
    return traceRows;
  }

  pruneOrphanDeadWorkerMessagesInTx(): LedgerTablePruneResult {
    const deleted = this.stmts.stmtDeleteOrphanDeadWorkerMessagesBatch.all(
      this.opts.ledgerBatchLimit,
    ) as Array<{ id?: string; trace_id?: string | null }>;
    if (deleted.length > 0) {
      const traceRows = this.cleanupDeletedWorkerMessagesInTx(deleted);
      if (traceRows.length > 0) this.unpinTracesInTx(traceRows);
    }
    return { pruned: deleted.length };
  }

  compactOldSpendTombstonesInTx(now: number): LedgerTablePruneResult {
    const rows = this.stmts.stmtSelectCompactableSpendTombstones.all(
      now - this.opts.ledgerRetentionMs,
      this.opts.ledgerBatchLimit,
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
      this.stmts.stmtUpsertSpendTombstoneRollup.run(rollupActorId, acc.projectId, acc.spentCents, acc.deletedAt);
    }
    let compacted = 0;
    for (const row of rows) {
      compacted += Number(this.stmts.stmtDeleteSpendTombstoneByActorId.run(row.actor_id).changes ?? 0);
    }
    return { pruned: compacted };
  }

  pruneSyncActionsInTx(now: number, expiredOnly = false): SyncActionsPruneResult {
    const cutoffTs = now - this.opts.syncActionsRetentionMs;
    const totalRows = Number((this.stmts.stmtCountSyncActions.get() as { cnt?: number } | undefined)?.cnt ?? 0);
    if (totalRows <= 1) {
      return { pruned: 0, maxPrunedSeq: null, minRetainedSyncSeq: getMinRetainedSyncSeq(this.db.raw) };
    }

    const maxSeq = Number((this.stmts.stmtMaxSyncSeq.get() as { max_seq?: number } | undefined)?.max_seq ?? 0);
    const minInWindow = (this.stmts.stmtMinSeqAtOrAfterTs.get(cutoffTs) as { min_seq?: number | null } | undefined)?.min_seq;
    const timeExclusiveSeq = minInWindow === null || minInWindow === undefined ? maxSeq : Number(minInWindow);

    let countExclusiveSeq = 0;
    if (!expiredOnly && totalRows > this.opts.syncActionsMaxRows) {
      const keepRow = this.stmts.stmtKeepFromSeq.get(this.opts.syncActionsMaxRows - 1) as { seq?: number } | undefined;
      if (keepRow?.seq !== undefined) countExclusiveSeq = Number(keepRow.seq);
    }

    const pruneExclusiveSeq = Math.min(Math.max(timeExclusiveSeq, countExclusiveSeq), maxSeq);
    if (pruneExclusiveSeq <= 1) {
      return { pruned: 0, maxPrunedSeq: null, minRetainedSyncSeq: getMinRetainedSyncSeq(this.db.raw) };
    }

    const batch = this.stmts.stmtSelectSyncPruneBatch.get(pruneExclusiveSeq, this.opts.syncActionsBatchLimit) as
      | { max_seq?: number | null; cnt?: number }
      | undefined;
    const count = Number(batch?.cnt ?? 0);
    const maxPrunedSeq = batch?.max_seq !== null && batch?.max_seq !== undefined ? Number(batch.max_seq) : null;
    if (count === 0 || maxPrunedSeq === null) {
      return { pruned: 0, maxPrunedSeq: null, minRetainedSyncSeq: getMinRetainedSyncSeq(this.db.raw) };
    }

    const pruned = Number(this.stmts.stmtDeleteSyncUpTo.run(maxPrunedSeq).changes ?? 0);
    const existingWmRow = this.stmts.stmtGetMeta.get(MIN_RETAINED_SYNC_SEQ_KEY) as { val?: string } | undefined;
    const existingWm =
      existingWmRow?.val !== undefined && Number.isFinite(Number(existingWmRow.val))
        ? Math.trunc(Number(existingWmRow.val))
        : 0;
    const nextWatermark = Math.max(existingWm, maxPrunedSeq + 1);
    this.stmts.stmtUpsertMeta.run(MIN_RETAINED_SYNC_SEQ_KEY, String(nextWatermark), now);
    return {
      pruned,
      maxPrunedSeq,
      minRetainedSyncSeq: Math.max(nextWatermark, getMinRetainedSyncSeq(this.db.raw)),
    };
  }

  private pruneWithStmt(
    stmt: { run: (...args: number[]) => { changes?: number | bigint } } | null | undefined,
    retentionMs: number,
    batchLimit: number,
    now: number,
  ): { pruned: number } {
    if (!stmt) return { pruned: 0 };
    return { pruned: Number(stmt.run(now - retentionMs, batchLimit).changes ?? 0) };
  }

  private async runBoundedPruneLoop(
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

  pruneConsumedInboxInTx(now: number): ConsumedInboxPruneResult {
    const deleted = this.stmtDeleteConsumedInboxReturning.all(
      now - this.opts.consumedInboxRetentionMs,
      this.opts.consumedInboxBatchLimit,
    ) as Array<{ seq?: number }>;
    if (deleted.length > 0) {
      this.cleanupOrphanInboxRefsInTx(deleted);
    }
    return { pruned: deleted.length };
  }

  pruneBoundaryBatchesInTx(now: number): BoundaryBatchesPruneResult {
    return this.pruneWithStmt(this.stmts.stmtDeleteExpiredBoundaryBatches, this.opts.boundaryBatchesRetentionMs, this.opts.boundaryBatchesBatchLimit, now);
  }

  pruneInactiveViewEntriesInTx(now: number): InactiveViewEntriesPruneResult {
    return this.pruneWithStmt(this.stmts.stmtDeleteInactiveViewEntries, this.opts.inactiveViewEntriesRetentionMs, this.opts.inactiveViewEntriesBatchLimit, now);
  }

  private attemptPolicy(scope: 'released' | 'other') {
    return scope === 'released' ? {
      statements: this.stmts.releasedAttempts,
      retentionMs: this.opts.releasedTurnAttemptsRetentionMs,
      limit: RELEASED_ATTEMPTS_BATCH_LIMIT,
      batches: RELEASED_ATTEMPTS_BATCHES_PER_CYCLE,
    } : {
      statements: this.stmts.otherAttempts,
      retentionMs: this.opts.ledgerRetentionMs,
      limit: this.opts.ledgerBatchLimit,
      batches: this.opts.ledgerMaxBatchesPerCycle,
    };
  }

  pruneSettledTurnAttemptsInTx(
    now: number,
    scope?: 'released' | 'other',
    firstBatch = true,
  ): LedgerTablePruneResult {
    // Without statistics SQLite can scan every claim for the actor on each
    // cascading delete. KernelDb bounds ANALYZE to a sample of 400 rows.
    if (firstBatch) this.stmts.stmtAnalyzeAttemptInbox?.run();
    let pruned = 0;
    for (const kind of ['released', 'other'] as const) {
      if (scope && kind !== scope) continue;
      const { statements, retentionMs, limit } = this.attemptPolicy(kind);
      pruned += this.pruneWithStmt(statements?.prune, retentionMs, limit, now).pruned;
    }
    return { pruned };
  }

  /** One batch per expired operational table. Never run history or worker GC during admission. */
  pruneExpiredForContentWrite(now: number): void {
    this.db.inTransaction(() => {
      if (this.stmts.releasedAttempts?.probe.get(now - this.opts.releasedTurnAttemptsRetentionMs)) {
        this.pruneSettledTurnAttemptsInTx(now, 'released');
      }
      this.pruneSyncActionsInTx(now, true);
      this.pruneBoundaryBatchesInTx(now);
      this.pruneInactiveViewEntriesInTx(now);
    });
  }

  pruneReleaseTurnOutcomesInTx(now: number): LedgerTablePruneResult {
    return this.pruneWithStmt(this.stmts.stmtDeleteOldReleaseTurnOutcomes, this.opts.ledgerRetentionMs, this.opts.ledgerBatchLimit, now);
  }

  pruneProviderSpendAccountingInTx(now: number): LedgerTablePruneResult {
    if (!this.stmts.stmtSelectOldProviderSpendAccounting || !this.stmts.stmtDeleteProviderSpendAccountingById) {
      return { pruned: 0 };
    }
    const candidates = this.stmts.stmtSelectOldProviderSpendAccounting.all(
      now - this.opts.ledgerRetentionMs,
      this.opts.ledgerBatchLimit,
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
        this.stmts.stmtArchiveProviderSpendToApiSpend &&
        this.stmts.stmtHasApiSpendByAccountingId &&
        this.stmts.providerSpendSupersession &&
        !this.stmts.stmtHasApiSpendByAccountingId.get(row.accounting_id) &&
        !this.stmts.providerSpendSupersession.isSuperseded(row)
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
        this.stmts.stmtArchiveProviderSpendToApiSpend.run(
          row.accounting_id,
          row.actor_id,
          costCents * 1_000_000,
          costCents,
          row.actor_id,
          row.created_at,
          meta,
        );
      }
      pruned += Number(this.stmts.stmtDeleteProviderSpendAccountingById.run(row.accounting_id).changes ?? 0);
    }
    return { pruned };
  }

  pruneSettledActorWaitsInTx(now: number): LedgerTablePruneResult {
    return this.pruneWithStmt(this.stmts.stmtDeleteOldSettledActorWaits, this.opts.ledgerRetentionMs, this.opts.ledgerBatchLimit, now);
  }

  pruneWorktreeLeasesInTx(now: number): LedgerTablePruneResult {
    return this.pruneWithStmt(this.stmts.stmtDeleteOldWorktreeLeases, this.opts.worktreeLeasesRetentionMs, this.opts.ledgerBatchLimit, now);
  }

  pruneNodePairingTokensInTx(now: number): LedgerTablePruneResult {
    return this.pruneWithStmt(this.stmts.stmtDeleteOldNodePairingTokens, this.opts.nodePairingTokensRetentionMs, this.opts.ledgerBatchLimit, now);
  }

  private unpinTracesInTx(traceRows: ReadonlyArray<{ trace_id: string }>): void {
    for (const tr of traceRows) {
      this.stmts.stmtUnpinTraceIfUnreferenced.run(
        this.opts.traceRetentionMs,
        tr.trace_id,
        tr.trace_id,
        tr.trace_id,
      );
    }
  }

  private emitClosedWorkerSyncAction(
    w: {
      id: string;
      name: string;
      parent_id: string | null;
      project_id: string | null;
      model: string | null;
      work_dir: string | null;
    },
    now: number,
    extra?: Record<string, unknown>,
  ): void {
    this.db.appendSyncAction(
      'actor',
      w.id,
      'upsert',
      {
        id: w.id,
        kind: 'worker',
        name: w.name,
        parentId: w.parent_id,
        projectId: w.project_id,
        status: 'closed',
        model: w.model,
        workDir: w.work_dir,
        updatedAt: now,
        reapedBy: 'retention_gc',
        ...extra,
      },
      now,
    );
  }

  sweepTerminalActorActiveViewsInTx(now: number): TerminalActorViewsSweepResult {
    const actors = this.stmts.stmtTerminalActorsWithActiveViews.all(this.opts.terminalViewSweepBatchLimit) as Array<{
      id: string;
    }>;
    let deactivated = 0;
    let actorsCleaned = 0;
    for (const actor of actors) {
      const traceRows = this.stmts.stmtSelectActiveTraceIdsByActor.all(actor.id) as Array<{ trace_id: string }>;
      const changed = Number(this.stmts.stmtDeactivateActorViewEntries.run(now, actor.id).changes ?? 0);
      if (changed > 0) {
        deactivated += changed;
        actorsCleaned += 1;
        this.unpinTracesInTx(traceRows);
      }
    }
    return { deactivated, actorsCleaned };
  }

  private resolveIncomingAgentWaitsInTx(
    actorId: string,
    now: number,
    onActorClosed?: (actorId: string, now: number) => void,
  ): void {
    if (onActorClosed) {
      onActorClosed(actorId, now);
      return;
    }
    const waiting = this.stmts.stmtWaitingAgentWaitsForTarget.all(actorId) as Array<{ id: string; actor_id: string }>;
    for (const wait of waiting) {
      if (Number(this.stmts.stmtFireAgentWait.run(now, wait.id).changes ?? 0) > 0) {
        this.db.appendSyncAction(
          'wait',
          wait.id,
          'event',
          { id: wait.id, actorId: wait.actor_id, status: 'fired', trigger: 'agent_reaped_by_gc' },
          now,
        );
      }
    }
  }

  private readHeldScanCursor(): { cursor: HeldWorkerScanCursor | null; hasMetaRow: boolean } {
    const row = this.stmts.stmtGetMeta.get(HELD_WORKER_SCAN_CURSOR_KEY) as { val?: string } | undefined;
    if (!row || row.val === undefined) return { cursor: null, hasMetaRow: false };
    try {
      const parsed = JSON.parse(row.val) as { updatedAt?: unknown; id?: unknown };
      if (
        parsed &&
        typeof parsed === 'object' &&
        typeof parsed.updatedAt === 'number' &&
        Number.isFinite(parsed.updatedAt) &&
        typeof parsed.id === 'string' &&
        parsed.id.length > 0
      ) {
        return { cursor: { updatedAt: parsed.updatedAt, id: parsed.id }, hasMetaRow: true };
      }
    } catch {
      // Corrupt cursor metadata resets cleanly on next write.
    }
    return { cursor: null, hasMetaRow: true };
  }

  private selectHeldWorkerCandidates(now: number): {
    heldCandidates: HeldWorkerCandidate[];
    hasMetaRow: boolean;
    heldCutoff: number;
    heldMissingWorkDirCutoff: number;
    batchLimit: number;
  } {
    const heldCutoff = now - this.opts.heldWorkerTtlMs;
    const heldMissingWorkDirCutoff = now - this.opts.heldMissingWorkDirWorkerTtlMs;
    const batchLimit = this.opts.workerBatchLimit;
    const { cursor: persistedCursor, hasMetaRow } = this.readHeldScanCursor();
    let heldCandidates = persistedCursor
      ? (this.stmts.stmtStaleHeldWorkersAfterCursor.all(
          heldCutoff,
          heldMissingWorkDirCutoff,
          persistedCursor.updatedAt,
          persistedCursor.updatedAt,
          persistedCursor.id,
          batchLimit,
        ) as HeldWorkerCandidate[])
      : [];
    if (heldCandidates.length === 0) {
      heldCandidates = this.stmts.stmtStaleHeldWorkers.all(
        heldCutoff,
        heldMissingWorkDirCutoff,
        batchLimit,
      ) as HeldWorkerCandidate[];
    }
    return { heldCandidates, hasMetaRow, heldCutoff, heldMissingWorkDirCutoff, batchLimit };
  }

  prepareHeldWorkerWorkDirProbes(now: number): Map<string, WorkDirProbeResult> {
    const { heldCandidates } = this.selectHeldWorkerCandidates(now);
    const probes = new Map<string, WorkDirProbeResult>();
    for (const w of heldCandidates) {
      const trimmedWorkDir = typeof w.work_dir === 'string' ? w.work_dir.trim() : '';
      if (trimmedWorkDir.length > 0 && !probes.has(trimmedWorkDir)) {
        probes.set(trimmedWorkDir, probeWorkDir(trimmedWorkDir));
      }
    }
    return probes;
  }

  reapIdleWorkersInTx(
    now: number,
    isActorActive?: (actorId: string) => boolean,
    onActorClosed?: (actorId: string, now: number) => void,
    preprobedWorkDirs?: ReadonlyMap<string, WorkDirProbeResult>,
  ): WorkerReapResult {
    const closedWorkerIds: string[] = [];
    const closedHeldWorkerIds: string[] = [];
    const deletedWorkerIds: string[] = [];

    const completedIssueCutoff = now - this.opts.completedIssueWorkerTtlMs;
    const idleCutoff = now - this.opts.idleWorkerTtlMs;
    const worktreelessIdleCutoff = now - this.opts.worktreelessIdleWorkerTtlMs;
    const unboundMultiTurnCutoff = now - this.opts.unboundMultiTurnWorkerTtlMs;
    const idleCloseFloorTs = now - Math.min(Math.floor(this.opts.terminalWorkerTtlMs / 2), 60 * 60 * 1000);
    const idleCandidates = this.stmts.stmtIdleOneShotWorkers.all(
      completedIssueCutoff,
      completedIssueCutoff,
      completedIssueCutoff,
      idleCutoff,
      worktreelessIdleCutoff,
      unboundMultiTurnCutoff,
      idleCutoff,
      unboundMultiTurnCutoff,
      this.opts.workerBatchLimit,
    ) as Array<{
      id: string;
      name: string;
      parent_id: string | null;
      project_id: string | null;
      model: string | null;
      work_dir: string | null;
    }>;

    for (const w of idleCandidates) {
      if (isActorActive?.(w.id)) continue;
      if (Number(this.stmts.stmtCloseIdleWorker.run(now, idleCloseFloorTs, w.id).changes ?? 0) > 0) {
        closedWorkerIds.push(w.id);
        this.resolveIncomingAgentWaitsInTx(w.id, now, onActorClosed);
        this.emitClosedWorkerSyncAction(w, now);
      }
    }

    const { heldCandidates, hasMetaRow, heldCutoff, heldMissingWorkDirCutoff, batchLimit } =
      this.selectHeldWorkerCandidates(now);

    const nextHeldCursor: HeldWorkerScanCursor | null =
      heldCandidates.length >= batchLimit
        ? {
            updatedAt: Number(heldCandidates[heldCandidates.length - 1]!.updated_at ?? 0),
            id: heldCandidates[heldCandidates.length - 1]!.id,
          }
        : null;
    if (nextHeldCursor) {
      this.stmts.stmtUpsertMeta.run(HELD_WORKER_SCAN_CURSOR_KEY, JSON.stringify(nextHeldCursor), now);
    } else if (hasMetaRow) {
      this.stmts.stmtDeleteMeta.run(HELD_WORKER_SCAN_CURSOR_KEY);
    }

    for (const w of heldCandidates) {
      if (isActorActive?.(w.id)) continue;
      const updatedAt = Number(w.updated_at ?? 0);
      const trimmedWorkDir = typeof w.work_dir === 'string' ? w.work_dir.trim() : '';
      const workDirProbe =
        trimmedWorkDir.length > 0
          ? preprobedWorkDirs
            ? (preprobedWorkDirs.get(trimmedWorkDir) ?? null)
            : probeWorkDir(trimmedWorkDir)
          : null;
      const missingWorkDir = workDirProbe?.state === 'missing';
      const expiredByAge = updatedAt < heldCutoff;
      const expiredByMissingWorkDir = missingWorkDir && updatedAt < heldMissingWorkDirCutoff;
      if (!expiredByAge && !expiredByMissingWorkDir) continue;

      if (Number(this.stmts.stmtCloseHeldWorker.run(now, w.id).changes ?? 0) > 0) {
        closedWorkerIds.push(w.id);
        closedHeldWorkerIds.push(w.id);
        this.resolveIncomingAgentWaitsInTx(w.id, now, onActorClosed);
        this.stmts.stmtDrainActorPendingInbox.run(now, w.id);
        this.stmts.stmtCancelActorOwnedWaits.run(w.id);
        this.emitClosedWorkerSyncAction(w, now, {
          holdReason: null,
          previousHoldReason: w.hold_reason ?? null,
          reapReason: expiredByMissingWorkDir ? 'held_missing_work_dir' : 'held_ttl_expired',
        });
      }
    }

    const terminalCandidates = this.stmts.stmtOldTerminalWorkers.all(
      now - this.opts.terminalWorkerTtlMs,
      this.opts.workerBatchLimit,
    ) as Array<{ id: string }>;

    for (const w of terminalCandidates) {
      if (isActorActive?.(w.id)) continue;
      if (Number(this.stmts.stmtDeleteActor.run(w.id).changes ?? 0) > 0) {
        this.stmts.stmtUpdateActorSpendTombstoneDeletedAt.run(now, w.id);
        this.resolveIncomingAgentWaitsInTx(w.id, now, onActorClosed);
        const traceRows = this.stmts.stmtSelectActorTraceIds.all(w.id) as Array<{ trace_id: string }>;
        this.stmts.stmtDeleteActorViewEntries.run(w.id);
        const deletedMsgs = this.stmts.stmtDeleteDeadWorkerMessages.all(w.id) as Array<{
          id?: string;
          trace_id?: string | null;
        }>;
        const msgTraceRows = this.cleanupDeletedWorkerMessagesInTx(deletedMsgs);
        if (traceRows.length > 0 || msgTraceRows.length > 0) {
          const seenTraceIds = new Set(traceRows.map((r) => r.trace_id));
          const mergedTraceRows = [...traceRows];
          for (const tr of msgTraceRows) {
            if (!seenTraceIds.has(tr.trace_id)) {
              seenTraceIds.add(tr.trace_id);
              mergedTraceRows.push(tr);
            }
          }
          this.unpinTracesInTx(mergedTraceRows);
        }
        this.stmts.stmtDeleteActorWaits.run(w.id);
        const deletedInbox = this.stmtDeleteActorDrainedInboxReturning.all(w.id) as Array<{ seq?: number }>;
        if (deletedInbox.length > 0) {
          this.cleanupOrphanInboxRefsInTx(deletedInbox);
        }
        deletedWorkerIds.push(w.id);
        this.db.appendSyncAction('actor', w.id, 'delete', { id: w.id, reason: 'retention_gc' }, now);
      }
    }

    return { closedWorkerIds, closedHeldWorkerIds, deletedWorkerIds };
  }

  async runCycle(
    enqueueWrite: <T>(fn: (tx: GroupCommitTx) => T) => Promise<T>,
    now: number = Date.now(),
    isActorActive?: (actorId: string) => boolean,
    onActorClosed?: (actorId: string, now: number, tx: GroupCommitTx) => void,
    onActorDeleted?: (actorId: string, now: number) => void,
  ): Promise<RetentionGcRunResult> {
    let syncActionsPruned = 0;
    let minRetainedSyncSeq = 0;
    for (let i = 0; i < this.opts.syncActionsMaxBatchesPerCycle; i += 1) {
      const syncRes = await enqueueWrite(() => this.pruneSyncActionsInTx(now));
      syncActionsPruned += syncRes.pruned;
      minRetainedSyncSeq = Math.max(minRetainedSyncSeq, syncRes.minRetainedSyncSeq);
      if (syncRes.pruned < this.opts.syncActionsBatchLimit) break;
    }
    const inboxRes = await enqueueWrite(() => this.pruneConsumedInboxInTx(now));
    const boundaryBatchesPruned = await this.runBoundedPruneLoop(
      enqueueWrite,
      this.opts.boundaryBatchesMaxBatchesPerCycle,
      this.opts.boundaryBatchesBatchLimit,
      () => this.pruneBoundaryBatchesInTx(now),
    );
    const inactiveViewEntriesPruned = await this.runBoundedPruneLoop(
      enqueueWrite,
      this.opts.inactiveViewEntriesMaxBatchesPerCycle,
      this.opts.inactiveViewEntriesBatchLimit,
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
    for (let i = 0; i < this.opts.terminalViewSweepMaxBatchesPerCycle; i += 1) {
      const terminalViewRes = await enqueueWrite(() => this.sweepTerminalActorActiveViewsInTx(now));
      terminalActiveViewsDeactivated += terminalViewRes.deactivated;
      if (terminalViewRes.actorsCleaned < this.opts.terminalViewSweepBatchLimit) break;
    }
    // Conservative bounded retention pruning for settled high-growth execution ledgers & historical waits.
    // Probe outside the write lock first so steady-state cycles with 0 expired rows enqueue zero extra write txns.
    const ledgerCutoff = now - this.opts.ledgerRetentionMs;
    const pruneLedgerIf = (hasExpired: boolean, fn: () => { pruned: number }) =>
      hasExpired
        ? this.runBoundedPruneLoop(enqueueWrite, this.opts.ledgerMaxBatchesPerCycle, this.opts.ledgerBatchLimit, fn)
        : Promise.resolve(0);
    let turnAttemptsPruned = 0;
    for (const scope of ['released', 'other'] as const) {
      const { statements, retentionMs, limit, batches } = this.attemptPolicy(scope);
      for (let i = 0; i < batches; i++) {
        if (!statements?.probe.get(now - retentionMs)) break;
        const { pruned } = await enqueueWrite(() => this.pruneSettledTurnAttemptsInTx(now, scope, turnAttemptsPruned === 0));
        turnAttemptsPruned += pruned;
        if (pruned < limit) break;
      }
    }
    const releaseTurnOutcomesPruned = await pruneLedgerIf(
      this.stmts.stmtHasOldReleaseTurnOutcomes?.get(ledgerCutoff) !== undefined,
      () => this.pruneReleaseTurnOutcomesInTx(now),
    );
    const providerSpendAccountingPruned = await pruneLedgerIf(
      this.stmts.stmtHasOldProviderSpendAccounting?.get(ledgerCutoff) !== undefined,
      () => this.pruneProviderSpendAccountingInTx(now),
    );
    const settledActorWaitsPruned = await pruneLedgerIf(
      this.stmts.stmtHasOldSettledActorWaits.get(ledgerCutoff) !== undefined,
      () => this.pruneSettledActorWaitsInTx(now),
    );
    const worktreeLeasesPruned = await pruneLedgerIf(
      this.stmts.stmtHasOldWorktreeLeases?.get(now - this.opts.worktreeLeasesRetentionMs) !== undefined,
      () => this.pruneWorktreeLeasesInTx(now),
    );
    const nodePairingTokensPruned = await pruneLedgerIf(
      this.stmts.stmtHasOldNodePairingTokens?.get(now - this.opts.nodePairingTokensRetentionMs) !== undefined,
      () => this.pruneNodePairingTokensInTx(now),
    );
    const deadWorkerMessagesPruned = await pruneLedgerIf(
      this.stmts.stmtHasOrphanDeadWorkerMessages.get() !== undefined,
      () => this.pruneOrphanDeadWorkerMessagesInTx(),
    );
    const spendTombstonesCompacted = await pruneLedgerIf(
      this.stmts.stmtHasCompactableSpendTombstones.get(ledgerCutoff) !== undefined,
      () => this.compactOldSpendTombstonesInTx(now),
    );

    // Run page reclamation only after all retention writes have committed.
    // KernelDb bounds incremental work and skips busy/transactional databases.
    // Capacity pressure is reported from the same cycle so callers can surface
    // a clear warning rather than silently deleting human-authored history.
    this.db.reclaimFreePages(4096);
    const stateDbUsage = measureStateDbUsage(this.db);
    const stateDbTarget = this.opts.stateDbMaxBytes > 0
      ? Math.min(this.opts.stateDbMaxBytes, this.opts.stateDbTargetBytes)
      : 0;

    return {
      ranAt: now,
      syncActionsPruned,
      minRetainedSyncSeq,
      consumedInboxPruned: inboxRes.pruned,
      boundaryBatchesPruned,
      inactiveViewEntriesPruned,
      terminalActiveViewsDeactivated,
      idleWorkersClosed: workerRes.closedWorkerIds.length - workerRes.closedHeldWorkerIds.length,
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

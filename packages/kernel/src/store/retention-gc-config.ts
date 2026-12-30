import type { DatabaseSync } from 'node:sqlite';

export { prepareRetentionGcStatements, type RetentionGcStatements } from './retention-gc-config/statements.ts';
export { TERMINAL_ACTORS_WITH_ACTIVE_VIEWS_SQL } from './retention-gc-config/worker-statements.ts';

export const MIN_RETAINED_SYNC_SEQ_KEY = 'min_retained_sync_seq';
export const HELD_WORKER_SCAN_CURSOR_KEY = 'held_worker_scan_cursor';

export const DEFAULT_SYNC_ACTIONS_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const DEFAULT_SYNC_ACTIONS_MAX_ROWS = 50_000;
export const DEFAULT_SYNC_ACTIONS_BATCH_LIMIT = 2_000;
export const DEFAULT_SYNC_ACTIONS_MAX_BATCHES_PER_CYCLE = 16;

export const DEFAULT_CONSUMED_INBOX_RETENTION_MS = 14 * 24 * 60 * 60 * 1000;
export const DEFAULT_CONSUMED_INBOX_BATCH_LIMIT = 500;

export const DEFAULT_BOUNDARY_BATCHES_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const DEFAULT_BOUNDARY_BATCHES_BATCH_LIMIT = 500;
export const DEFAULT_BOUNDARY_BATCHES_MAX_BATCHES_PER_CYCLE = 8;

export const DEFAULT_INACTIVE_VIEW_ENTRIES_RETENTION_MS = 14 * 24 * 60 * 60 * 1000;
export const DEFAULT_INACTIVE_VIEW_ENTRIES_BATCH_LIMIT = 500;
export const DEFAULT_INACTIVE_VIEW_ENTRIES_MAX_BATCHES_PER_CYCLE = 8;

// Kept as compatibility knobs for callers that still pass the pre-revivability
// idle-GC settings. Idle workers are no longer closed from these values.
export const DEFAULT_COMPLETED_ISSUE_WORKER_TTL_MS = 1 * 60 * 60 * 1000;
export const DEFAULT_IDLE_WORKER_TTL_MS = 6 * 60 * 60 * 1000;
export const DEFAULT_WORKTREELESS_IDLE_WORKER_TTL_MS = 1 * 60 * 60 * 1000;
export const DEFAULT_UNBOUND_MULTITURN_WORKER_TTL_MS = 12 * 60 * 60 * 1000;
export const DEFAULT_HELD_WORKER_TTL_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_HELD_MISSING_WORKDIR_WORKER_TTL_MS = 1 * 60 * 60 * 1000;
export const DEFAULT_TERMINAL_WORKER_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const DEFAULT_WORKER_REAP_BATCH_LIMIT = 100;

export const DEFAULT_TERMINAL_VIEW_SWEEP_BATCH_LIMIT = 100;
export const DEFAULT_TERMINAL_VIEW_SWEEP_MAX_BATCHES_PER_CYCLE = 4;

export const DEFAULT_RETENTION_GC_INTERVAL_MS = 15 * 60 * 1000;
export const DEFAULT_GC_TRACE_RETENTION_MS = 14 * 24 * 60 * 60 * 1000;
export const DEFAULT_LEDGER_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export const DEFAULT_RELEASED_TURN_ATTEMPTS_RETENTION_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_LEDGER_BATCH_LIMIT = 500;
export const DEFAULT_LEDGER_MAX_BATCHES_PER_CYCLE = 4;
export const DEFAULT_WORKTREE_LEASES_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const DEFAULT_NODE_PAIRING_TOKENS_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
/** Independent state.db quota for durable input, issue and note history. */
export const DEFAULT_STATE_DB_MAX_BYTES = 1 * 1024 * 1024 * 1024;
export const DEFAULT_STATE_DB_TARGET_WATERMARK_RATIO = 0.85;

export interface RetentionGcOptions {
  syncActionsRetentionMs?: number;
  syncActionsMaxRows?: number;
  syncActionsBatchLimit?: number;
  syncActionsMaxBatchesPerCycle?: number;
  consumedInboxRetentionMs?: number;
  consumedInboxBatchLimit?: number;
  boundaryBatchesRetentionMs?: number;
  boundaryBatchesBatchLimit?: number;
  boundaryBatchesMaxBatchesPerCycle?: number;
  inactiveViewEntriesRetentionMs?: number;
  inactiveViewEntriesBatchLimit?: number;
  inactiveViewEntriesMaxBatchesPerCycle?: number;
  /** @deprecated Retained for API compatibility. Idle workers remain resumable. */
  completedIssueWorkerTtlMs?: number;
  /** @deprecated Retained for API compatibility. Idle workers remain resumable. */
  idleWorkerTtlMs?: number;
  /** @deprecated Retained for API compatibility. Idle workers remain resumable. */
  worktreelessIdleWorkerTtlMs?: number;
  /** @deprecated Retained for API compatibility. Idle workers remain resumable. */
  unboundMultiTurnWorkerTtlMs?: number;
  heldWorkerTtlMs?: number;
  heldMissingWorkDirWorkerTtlMs?: number;
  terminalWorkerTtlMs?: number;
  workerBatchLimit?: number;
  terminalViewSweepBatchLimit?: number;
  terminalViewSweepMaxBatchesPerCycle?: number;
  ledgerRetentionMs?: number;
  releasedTurnAttemptsRetentionMs?: number;
  ledgerBatchLimit?: number;
  ledgerMaxBatchesPerCycle?: number;
  worktreeLeasesRetentionMs?: number;
  nodePairingTokensRetentionMs?: number;
  /** Live SQLite page quota (`LEAF_STATE_DB_MAX_BYTES`, default 1 GiB; `0` disables). */
  stateDbMaxBytes?: number;
  /** Target watermark used by capacity-pressure retention (`LEAF_STATE_DB_TARGET_BYTES`). */
  stateDbTargetBytes?: number;
  tracesDir?: string | null;
  traceRetentionMs?: number;
  intervalMs?: number;
  env?: NodeJS.ProcessEnv;
}

export interface ResolvedRetentionGcOptions extends Required<Omit<RetentionGcOptions, 'env'>> {}

export interface SyncActionsPruneResult {
  pruned: number;
  maxPrunedSeq: number | null;
  minRetainedSyncSeq: number;
}

export interface ConsumedInboxPruneResult { pruned: number; }
export interface BoundaryBatchesPruneResult { pruned: number; }
export interface InactiveViewEntriesPruneResult { pruned: number; }
export interface TerminalActorViewsSweepResult { deactivated: number; actorsCleaned: number; }
export interface WorkerReapResult {
  closedWorkerIds: string[];
  closedHeldWorkerIds: string[];
  deletedWorkerIds: string[];
}
export interface LedgerTablePruneResult { pruned: number; }

export interface RetentionGcRunResult {
  ranAt: number;
  syncActionsPruned: number;
  minRetainedSyncSeq: number;
  consumedInboxPruned: number;
  boundaryBatchesPruned: number;
  inactiveViewEntriesPruned: number;
  terminalActiveViewsDeactivated: number;
  /** Always zero. Idle workers are retained and never closed by retention GC. */
  idleWorkersClosed: number;
  heldWorkersClosed: number;
  terminalWorkersDeleted: number;
  closedWorkerIds: string[];
  closedHeldWorkerIds: string[];
  deletedWorkerIds: string[];
  turnAttemptsPruned: number;
  releaseTurnOutcomesPruned: number;
  providerSpendAccountingPruned: number;
  settledActorWaitsPruned: number;
  worktreeLeasesPruned: number;
  nodePairingTokensPruned: number;
  deadWorkerMessagesPruned?: number;
  spendTombstonesCompacted?: number;
  stateDbBytes?: number;
  stateDbPressure?: boolean;
}

function parseNonNegInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : fallback;
}

function parsePosInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

function parseByteLimit(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : fallback;
}

export function resolveStateDbMaxBytes(opts: RetentionGcOptions): number {
  return opts.stateDbMaxBytes !== undefined
    ? Math.max(0, Math.trunc(opts.stateDbMaxBytes))
    : parseByteLimit((opts.env ?? process.env).LEAF_STATE_DB_MAX_BYTES, DEFAULT_STATE_DB_MAX_BYTES);
}

export function resolveRetentionGcOptions(opts: RetentionGcOptions = {}): ResolvedRetentionGcOptions {
  const env = opts.env ?? process.env;
  const pos = (v: number | undefined, key: string, d: number): number => v ?? parsePosInt(env[key], d);
  const rawTracesDir = opts.tracesDir !== undefined ? opts.tracesDir : null;
  const tracesDir = typeof rawTracesDir === 'string' && rawTracesDir.trim().length > 0 ? rawTracesDir.trim() : null;
  const stateDbMaxBytes = resolveStateDbMaxBytes(opts);
  return {
    syncActionsRetentionMs: pos(opts.syncActionsRetentionMs, 'LEAF_GC_SYNC_ACTIONS_RETENTION_MS', DEFAULT_SYNC_ACTIONS_RETENTION_MS),
    syncActionsMaxRows: pos(opts.syncActionsMaxRows, 'LEAF_GC_SYNC_ACTIONS_MAX_ROWS', DEFAULT_SYNC_ACTIONS_MAX_ROWS),
    syncActionsBatchLimit: pos(opts.syncActionsBatchLimit, 'LEAF_GC_SYNC_ACTIONS_BATCH_LIMIT', DEFAULT_SYNC_ACTIONS_BATCH_LIMIT),
    syncActionsMaxBatchesPerCycle: pos(opts.syncActionsMaxBatchesPerCycle, 'LEAF_GC_SYNC_ACTIONS_MAX_BATCHES_PER_CYCLE', DEFAULT_SYNC_ACTIONS_MAX_BATCHES_PER_CYCLE),
    consumedInboxRetentionMs: pos(opts.consumedInboxRetentionMs, 'LEAF_GC_INBOX_RETENTION_MS', DEFAULT_CONSUMED_INBOX_RETENTION_MS),
    consumedInboxBatchLimit: pos(opts.consumedInboxBatchLimit, 'LEAF_GC_INBOX_BATCH_LIMIT', DEFAULT_CONSUMED_INBOX_BATCH_LIMIT),
    boundaryBatchesRetentionMs: pos(opts.boundaryBatchesRetentionMs, 'LEAF_GC_BOUNDARY_BATCHES_RETENTION_MS', DEFAULT_BOUNDARY_BATCHES_RETENTION_MS),
    boundaryBatchesBatchLimit: pos(opts.boundaryBatchesBatchLimit, 'LEAF_GC_BOUNDARY_BATCHES_BATCH_LIMIT', DEFAULT_BOUNDARY_BATCHES_BATCH_LIMIT),
    boundaryBatchesMaxBatchesPerCycle: pos(opts.boundaryBatchesMaxBatchesPerCycle, 'LEAF_GC_BOUNDARY_BATCHES_MAX_BATCHES_PER_CYCLE', DEFAULT_BOUNDARY_BATCHES_MAX_BATCHES_PER_CYCLE),
    inactiveViewEntriesRetentionMs: pos(opts.inactiveViewEntriesRetentionMs, 'LEAF_GC_INACTIVE_VIEW_ENTRIES_RETENTION_MS', DEFAULT_INACTIVE_VIEW_ENTRIES_RETENTION_MS),
    inactiveViewEntriesBatchLimit: pos(opts.inactiveViewEntriesBatchLimit, 'LEAF_GC_INACTIVE_VIEW_ENTRIES_BATCH_LIMIT', DEFAULT_INACTIVE_VIEW_ENTRIES_BATCH_LIMIT),
    inactiveViewEntriesMaxBatchesPerCycle: pos(opts.inactiveViewEntriesMaxBatchesPerCycle, 'LEAF_GC_INACTIVE_VIEW_ENTRIES_MAX_BATCHES_PER_CYCLE', DEFAULT_INACTIVE_VIEW_ENTRIES_MAX_BATCHES_PER_CYCLE),
    // These values are resolved for callers that inspect the old options shape,
    // but are intentionally not consulted by RetentionGc.reapIdleWorkersInTx.
    completedIssueWorkerTtlMs: pos(opts.completedIssueWorkerTtlMs, 'LEAF_GC_COMPLETED_ISSUE_WORKER_TTL_MS', DEFAULT_COMPLETED_ISSUE_WORKER_TTL_MS),
    idleWorkerTtlMs: pos(opts.idleWorkerTtlMs, 'LEAF_GC_IDLE_WORKER_TTL_MS', DEFAULT_IDLE_WORKER_TTL_MS),
    worktreelessIdleWorkerTtlMs: pos(opts.worktreelessIdleWorkerTtlMs, 'LEAF_GC_WORKTREELESS_IDLE_WORKER_TTL_MS', DEFAULT_WORKTREELESS_IDLE_WORKER_TTL_MS),
    unboundMultiTurnWorkerTtlMs: pos(opts.unboundMultiTurnWorkerTtlMs, 'LEAF_GC_UNBOUND_MULTITURN_WORKER_TTL_MS', DEFAULT_UNBOUND_MULTITURN_WORKER_TTL_MS),
    heldWorkerTtlMs: pos(opts.heldWorkerTtlMs, 'LEAF_GC_HELD_WORKER_TTL_MS', DEFAULT_HELD_WORKER_TTL_MS),
    heldMissingWorkDirWorkerTtlMs: pos(opts.heldMissingWorkDirWorkerTtlMs, 'LEAF_GC_HELD_MISSING_WORKDIR_WORKER_TTL_MS', DEFAULT_HELD_MISSING_WORKDIR_WORKER_TTL_MS),
    terminalWorkerTtlMs: pos(opts.terminalWorkerTtlMs, 'LEAF_GC_TERMINAL_WORKER_TTL_MS', DEFAULT_TERMINAL_WORKER_TTL_MS),
    workerBatchLimit: pos(opts.workerBatchLimit, 'LEAF_GC_WORKER_BATCH_LIMIT', DEFAULT_WORKER_REAP_BATCH_LIMIT),
    terminalViewSweepBatchLimit: pos(opts.terminalViewSweepBatchLimit, 'LEAF_GC_TERMINAL_VIEW_SWEEP_BATCH_LIMIT', DEFAULT_TERMINAL_VIEW_SWEEP_BATCH_LIMIT),
    terminalViewSweepMaxBatchesPerCycle: pos(opts.terminalViewSweepMaxBatchesPerCycle, 'LEAF_GC_TERMINAL_VIEW_SWEEP_MAX_BATCHES_PER_CYCLE', DEFAULT_TERMINAL_VIEW_SWEEP_MAX_BATCHES_PER_CYCLE),
    ledgerRetentionMs: pos(opts.ledgerRetentionMs, 'LEAF_GC_LEDGER_RETENTION_MS', DEFAULT_LEDGER_RETENTION_MS),
    releasedTurnAttemptsRetentionMs: pos(
      opts.releasedTurnAttemptsRetentionMs,
      'LEAF_GC_RELEASED_TURN_ATTEMPTS_RETENTION_MS',
      DEFAULT_RELEASED_TURN_ATTEMPTS_RETENTION_MS,
    ),
    ledgerBatchLimit: pos(opts.ledgerBatchLimit, 'LEAF_GC_LEDGER_BATCH_LIMIT', DEFAULT_LEDGER_BATCH_LIMIT),
    ledgerMaxBatchesPerCycle: pos(opts.ledgerMaxBatchesPerCycle, 'LEAF_GC_LEDGER_MAX_BATCHES_PER_CYCLE', DEFAULT_LEDGER_MAX_BATCHES_PER_CYCLE),
    worktreeLeasesRetentionMs: pos(
      opts.worktreeLeasesRetentionMs,
      'LEAF_GC_WORKTREE_LEASES_RETENTION_MS',
      DEFAULT_WORKTREE_LEASES_RETENTION_MS,
    ),
    nodePairingTokensRetentionMs: pos(
      opts.nodePairingTokensRetentionMs,
      'LEAF_GC_NODE_PAIRING_TOKENS_RETENTION_MS',
      DEFAULT_NODE_PAIRING_TOKENS_RETENTION_MS,
    ),
    stateDbMaxBytes,
    stateDbTargetBytes:
      opts.stateDbTargetBytes !== undefined
        ? Math.max(0, Math.trunc(opts.stateDbTargetBytes))
        : parseByteLimit(
            env.LEAF_STATE_DB_TARGET_BYTES,
            Math.floor(stateDbMaxBytes * DEFAULT_STATE_DB_TARGET_WATERMARK_RATIO),
          ),
    tracesDir,
    traceRetentionMs:
      opts.traceRetentionMs !== undefined && Number.isFinite(opts.traceRetentionMs) && opts.traceRetentionMs >= 0
        ? Math.trunc(opts.traceRetentionMs)
        : DEFAULT_GC_TRACE_RETENTION_MS,
    intervalMs: opts.intervalMs ?? parseNonNegInt(env.LEAF_GC_INTERVAL_MS, DEFAULT_RETENTION_GC_INTERVAL_MS),
  };
}

export function getMinRetainedSyncSeq(rawDb: DatabaseSync): number {
  let tableMin = 0;
  try {
    const row = rawDb.prepare(`SELECT COALESCE(MIN(seq), 0) AS min_seq FROM sync_actions`).get() as
      | { min_seq?: number }
      | undefined;
    tableMin = Number(row?.min_seq ?? 0);
  } catch {
    tableMin = 0;
  }

  let watermark = 0;
  try {
    const row = rawDb
      .prepare(`SELECT val FROM kernel_meta WHERE key = ? LIMIT 1`)
      .get(MIN_RETAINED_SYNC_SEQ_KEY) as { val?: string } | undefined;
    const parsed = row?.val !== undefined ? Number(row.val) : 0;
    if (Number.isFinite(parsed) && parsed > 0) watermark = Math.trunc(parsed);
  } catch {
    // kernel_meta may not exist on legacy DBs
  }

  return Math.max(tableMin, watermark);
}

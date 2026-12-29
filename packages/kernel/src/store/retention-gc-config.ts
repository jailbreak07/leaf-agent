// Configuration constants, option resolution, watermark reader, and prepared statements
// for Kernel bounded RetentionGc.

import type { DatabaseSync } from 'node:sqlite';
import { createProviderSpendSupersessionLookup } from '../../../store/src/index.ts';
import { PRUNABLE_INBOX_WHERE } from './schema.ts';
import type { KernelDb } from './db.ts';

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
  completedIssueWorkerTtlMs?: number;
  idleWorkerTtlMs?: number;
  worktreelessIdleWorkerTtlMs?: number;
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

export type RetentionGcStatements = ReturnType<typeof prepareRetentionGcStatements>;

const WORKER_HAS_ACTIVE_WORKTREE_SQL = `(
  a.workspace_json IS NOT NULL
  AND json_valid(a.workspace_json) = 1
  AND (
    json_extract(a.workspace_json, '$.kind') = 'worktree'
    OR (
      json_extract(a.workspace_json, '$.kind') IS NULL
      AND COALESCE(TRIM(CAST(json_extract(a.workspace_json, '$.branch') AS TEXT)), '') != ''
    )
  )
)`;

const SHARED_WORKER_REAP_GUARDS_SQL = `
  AND NOT EXISTS (SELECT 1 FROM actors c WHERE c.parent_id = a.id AND c.status NOT IN ('exited', 'killed', 'closed'))
  AND NOT EXISTS (SELECT 1 FROM worktree_leases wl WHERE wl.actor_id = a.id AND wl.status IN ('active', 'waiting_node'))
`;

const HELD_WORKER_REAP_GUARDS_SQL = `
  AND NOT EXISTS (
    SELECT 1 FROM issues i
    WHERE i.status NOT IN ('done', 'cancelled')
      AND (
        i.assignee_id = a.id
        OR (a.issue_id IS NOT NULL AND i.id = a.issue_id AND COALESCE(TRIM(i.assignee_id), '') = '')
      )
  )
  ${SHARED_WORKER_REAP_GUARDS_SQL}
`;

const WORKER_REAP_GUARDS_SQL = `
  ${HELD_WORKER_REAP_GUARDS_SQL}
  AND NOT EXISTS (SELECT 1 FROM inbox ib WHERE ib.target_actor_id = a.id AND ib.drained_at IS NULL)
  AND NOT EXISTS (SELECT 1 FROM actor_waits w WHERE w.status = 'waiting' AND w.actor_id = a.id)
`;

// Idle workers without an active worktree branch must not linger forever on open/unassigned issues,
// while workers holding an unmerged worktree (`kind = 'worktree'`), direct open-issue ownership, active waits,
// unread inbox or active children remain strictly protected.
const IDLE_WORKER_REAP_GUARDS_SQL = `
  AND NOT EXISTS (
    SELECT 1 FROM issues i
    WHERE i.status NOT IN ('done', 'cancelled')
      AND (i.assignee_id = a.id)
  )
  AND NOT ${WORKER_HAS_ACTIVE_WORKTREE_SQL}
  ${SHARED_WORKER_REAP_GUARDS_SQL}
  AND NOT EXISTS (SELECT 1 FROM inbox ib WHERE ib.target_actor_id = a.id AND ib.drained_at IS NULL)
  AND NOT EXISTS (SELECT 1 FROM actor_waits w WHERE w.status = 'waiting' AND w.actor_id = a.id)
`;

const STALE_HELD_WORKERS_WHERE_SQL = `
  WHERE a.kind = 'worker' AND a.id != 'root' AND a.status = 'held'
    ${HELD_WORKER_REAP_GUARDS_SQL}
    AND (
      a.updated_at < ?
      OR (
        a.updated_at < ?
        AND a.work_dir IS NOT NULL
        AND TRIM(a.work_dir) != ''
      )
    )
`;

export const TERMINAL_ACTORS_WITH_ACTIVE_VIEWS_SQL = `
  SELECT v.actor_id AS id
  FROM view_entries v
  CROSS JOIN actors a ON a.id = v.actor_id
  WHERE v.active = 1 AND v.entry_id >= ''
    AND a.status IN ('closed', 'killed', 'exited')
  GROUP BY +v.actor_id
  LIMIT ?
`;

function deadWorkerPreservedMessageSql(tableRef: string, hasProviderSpendAccountingTable: boolean): string {
  const p = `${tableRef}.`;
  // Mirror `gateway-monitor-spend-ro.ts` (`SPEND_ROW_USAGE_FILTER_SQL` + `MESSAGE_SPEND_SQL`)
  // and `workspace-budget.ts` so dead-worker GC never wipes rows still required for
  // historical spend, token/subscription attribution, frozenHead model lookup, or
  // `provider_spend_accounting` checkpoint supersession.
  const notMirroredApiSpendSql =
    `(CASE WHEN json_valid(${p}meta) = 1 THEN json_extract(${p}meta, '$.apiSpend') IS NOT 1 ELSE 1 END)`;
  const spendUsageFilterSql = `(
    ${p}cost_cents > 0
    OR (
      length(${p}meta) > 2
      AND (
        instr(${p}meta, 'Tokens') > 0
        OR instr(${p}meta, 'usage') > 0
        OR instr(${p}meta, 'subscriptionEstimatedCents') > 0
      )
    )
  )`;
  const providerSupersessionSql = hasProviderSpendAccountingTable
    ? `OR (
        ${p}kind IN ('assistant', 'delegate')
        AND ${p}turn_id IS NOT NULL
        AND EXISTS (
          SELECT 1 FROM provider_spend_accounting psa
          WHERE psa.actor_id = ${p}actor_id
            AND psa.turn_id = ${p}turn_id
        )
      )`
    : '';
  return `(
    (${p}kind = 'note' AND json_valid(${p}meta) = 1 AND COALESCE(json_extract(${p}meta, '$.systemPin'), 0) = 1)
    OR (${p}role = 'assistant' AND instr(${p}meta, '"contextManifestCasSha256"') > 0)
    OR (${p}kind IN ('assistant', 'delegate') AND ${spendUsageFilterSql} AND ${notMirroredApiSpendSql})
    OR (${p}kind = 'assistant' AND instr(${p}meta, '"frozenHead"') > 0 AND json_valid(${p}meta) = 1 AND ${notMirroredApiSpendSql})
    ${providerSupersessionSql}
  )`;
}

export function prepareRetentionGcStatements(db: KernelDb) {
  db.raw.exec(`
    CREATE TABLE IF NOT EXISTS kernel_meta (
      key TEXT PRIMARY KEY,
      val TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    ) STRICT;
  `);

  // Retention deletes worker rows physically. Preserve their project and
  // lifetime debit before the DELETE so historical ledger rows remain
  // attributable after the actor is gone.
  db.raw.exec(`
    CREATE TABLE IF NOT EXISTS actor_spend_tombstones (
      actor_id TEXT PRIMARY KEY,
      project_id TEXT,
      spent_cents INTEGER NOT NULL CHECK(spent_cents >= 0),
      deleted_at INTEGER NOT NULL
    ) STRICT;
    CREATE TRIGGER IF NOT EXISTS actors_capture_spend_tombstone
    BEFORE DELETE ON actors
    WHEN OLD.kind = 'worker'
    BEGIN
      INSERT INTO actor_spend_tombstones(actor_id, project_id, spent_cents, deleted_at)
      VALUES (OLD.id, OLD.project_id, MAX(0, OLD.spent_cents), CAST(strftime('%s','now') AS INTEGER) * 1000)
      ON CONFLICT(actor_id) DO UPDATE SET
        project_id = excluded.project_id,
        spent_cents = excluded.spent_cents,
        deleted_at = excluded.deleted_at;
    END;
  `);

  const tableExists = (name: string): boolean =>
    Boolean(
      db.raw.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1`).get(name),
    );
  const hasTurnAttemptsTable = tableExists('turn_attempts');
  const hasTurnAttemptInboxTable = tableExists('turn_attempt_inbox');
  const protectRunningTakes = tableExists('turn_attempt_takes')
    ? `AND NOT EXISTS (
        SELECT 1 FROM turn_attempts a JOIN turn_attempt_takes t USING (actor_id, attempt_id)
        WHERE a.actor_id = inbox.target_actor_id AND a.status = 'running' AND t.inbox_seq = inbox.seq
      )` : '';
  const hasReleaseTurnOutcomesTable = tableExists('release_turn_outcomes');
  const hasProviderSpendAccountingTable = tableExists('provider_spend_accounting');
  const hasApiSpendTable = tableExists('api_spend');
  const hasSearchEdgesTable = tableExists('search_edges');
  const hasWorktreeLeasesTable = tableExists('worktree_leases');
  const hasNodePairingTokensTable = tableExists('node_pairing_tokens');

  // Keep the settled_at range directly searchable by idx_turn_attempts_settled_gc
  // for both TTLs. The highest epoch seeds the scheduler after restart.
  const prepareAttemptPrune = (condition: string) => {
    if (!hasTurnAttemptsTable) return null;
    const candidates = `SELECT ta.actor_id, ta.attempt_id FROM turn_attempts ta
      WHERE ta.status != 'running' AND ta.settled_at IS NOT NULL AND ta.settled_at < ?
        AND ${condition}
        AND ta.lease_epoch < (SELECT COALESCE(MAX(lease_epoch), 0) FROM turn_attempts)
        ${hasTurnAttemptInboxTable ? `AND NOT EXISTS (
          SELECT 1 FROM turn_attempt_inbox tai JOIN inbox ib ON ib.seq = tai.inbox_seq
          WHERE tai.actor_id = ta.actor_id AND tai.attempt_id = ta.attempt_id AND ib.drained_at IS NULL
        )` : ''}
      ORDER BY ta.settled_at, ta.lease_epoch`;
    // Both turn_attempt_inbox and turn_attempt_takes cascade on the composite key.
    return {
      probe: db.raw.prepare(`${candidates} LIMIT 1`),
      prune: db.raw.prepare(`DELETE FROM turn_attempts WHERE (actor_id, attempt_id) IN (${candidates} LIMIT ?)`),
    };
  };
  const released = "ta.status = 'released' AND ta.had_progress = 0";
  const stmtHasOldReleaseTurnOutcomes = hasReleaseTurnOutcomesTable
    ? db.raw.prepare(`SELECT 1 AS ok FROM release_turn_outcomes WHERE settled_at < ? LIMIT 1`)
    : null;
  const stmtDeleteOldReleaseTurnOutcomes = hasReleaseTurnOutcomesTable
    ? db.raw.prepare(`
        DELETE FROM release_turn_outcomes
        WHERE id IN (
          SELECT id FROM release_turn_outcomes
          WHERE settled_at < ?
          ORDER BY settled_at ASC LIMIT ?
        )
      `)
    : null;
  const stmtHasOldProviderSpendAccounting = hasProviderSpendAccountingTable
    ? db.raw.prepare(`SELECT 1 AS ok FROM provider_spend_accounting WHERE created_at < ? LIMIT 1`)
    : null;
  const hasProviderInputTokens =
    hasProviderSpendAccountingTable &&
    (db.raw.prepare(`PRAGMA table_info(provider_spend_accounting)`).all() as Array<{ name?: string }>).some(
      (c) => c.name === 'input_tokens',
    );
  const hasProviderOutputTokens =
    hasProviderSpendAccountingTable &&
    (db.raw.prepare(`PRAGMA table_info(provider_spend_accounting)`).all() as Array<{ name?: string }>).some(
      (c) => c.name === 'output_tokens',
    );
  const hasApiSpendMicrocents =
    hasApiSpendTable &&
    (db.raw.prepare(`PRAGMA table_info(api_spend)`).all() as Array<{ name?: string }>).some(
      (c) => c.name === 'cost_microcents',
    );
  const stmtSelectOldProviderSpendAccounting = hasProviderSpendAccountingTable
    ? db.raw.prepare(
        hasTurnAttemptsTable
          ? `SELECT p.accounting_id, p.actor_id, p.turn_id, p.cost_cents,
                    ${hasProviderInputTokens ? 'p.input_tokens' : '0 AS input_tokens'},
                    ${hasProviderOutputTokens ? 'p.output_tokens' : '0 AS output_tokens'},
                    p.created_at
             FROM provider_spend_accounting p
             WHERE p.created_at < ?
               AND NOT EXISTS (
                 SELECT 1 FROM turn_attempts ta
                 WHERE ta.actor_id = p.actor_id
                   AND ta.turn_id = p.turn_id
                   AND ta.status = 'running'
               )
             ORDER BY p.created_at ASC LIMIT ?`
          : `SELECT p.accounting_id, p.actor_id, p.turn_id, p.cost_cents,
                    ${hasProviderInputTokens ? 'p.input_tokens' : '0 AS input_tokens'},
                    ${hasProviderOutputTokens ? 'p.output_tokens' : '0 AS output_tokens'},
                    p.created_at
             FROM provider_spend_accounting p
             WHERE p.created_at < ?
             ORDER BY p.created_at ASC LIMIT ?`,
      )
    : null;
  const stmtHasApiSpendByAccountingId = hasApiSpendMicrocents
    ? db.raw.prepare(`SELECT 1 AS ok FROM api_spend WHERE accounting_id = ? LIMIT 1`)
    : null;
  const stmtArchiveProviderSpendToApiSpend = hasApiSpendMicrocents
    ? db.raw.prepare(`
        INSERT OR IGNORE INTO api_spend (
          accounting_id, actor_id, cost_microcents, cost_cents, remainder, created_at, meta
        ) VALUES (
          ?, ?, ?, ?,
          COALESCE((SELECT remainder FROM api_spend WHERE actor_id = ? ORDER BY rowid DESC LIMIT 1), 0),
          ?, ?
        )
      `)
    : null;
  const stmtDeleteProviderSpendAccountingById = hasProviderSpendAccountingTable
    ? db.raw.prepare(`DELETE FROM provider_spend_accounting WHERE accounting_id = ?`)
    : null;
  const providerSpendSupersession = hasProviderSpendAccountingTable
    ? createProviderSpendSupersessionLookup(db.raw)
    : null;

  const stmtHasOldWorktreeLeases = hasWorktreeLeasesTable
    ? db.raw.prepare(`
        SELECT 1 AS ok FROM worktree_leases
        WHERE status IN ('released', 'expired')
          AND COALESCE(released_at, expires_at) < ?
        LIMIT 1
      `)
    : null;
  const stmtDeleteOldWorktreeLeases = hasWorktreeLeasesTable
    ? db.raw.prepare(`
        DELETE FROM worktree_leases
        WHERE lease_id IN (
          SELECT lease_id FROM worktree_leases
          WHERE status IN ('released', 'expired')
            AND COALESCE(released_at, expires_at) < ?
          ORDER BY COALESCE(released_at, expires_at) ASC LIMIT ?
        )
      `)
    : null;
  const stmtHasOldNodePairingTokens = hasNodePairingTokensTable
    ? db.raw.prepare(`SELECT 1 AS ok FROM node_pairing_tokens WHERE expires_at < ? LIMIT 1`)
    : null;
  const stmtDeleteOldNodePairingTokens = hasNodePairingTokensTable
    ? db.raw.prepare(`
        DELETE FROM node_pairing_tokens
        WHERE pair_id IN (
          SELECT pair_id FROM node_pairing_tokens
          WHERE expires_at < ?
          ORDER BY expires_at ASC LIMIT ?
        )
      `)
    : null;

  const hasOwnerRequestsTable = Boolean(
    db.raw.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'owner_requests' LIMIT 1`).get(),
  );
  const openOwnerRequestProtectionSql = hasOwnerRequestsTable
    ? `AND NOT EXISTS (
            SELECT 1 FROM owner_requests r
            WHERE r.inbox_seq = inbox.seq
              AND r.resolved_at IS NULL
          )`
    : '';
  // Each cmid: row is a permanent delivery receipt, including every member
  // of a fan-out. Ordinary --key rows only supersede pending messages.
  const prunableInbox = `${PRUNABLE_INBOX_WHERE} AND (dedup_key IS NULL OR dedup_key NOT GLOB 'cmid:*')`;

  return {
    stmtGetMeta: db.raw.prepare(`SELECT val FROM kernel_meta WHERE key = ? LIMIT 1`),
    stmtUpsertMeta: db.raw.prepare(`
      INSERT INTO kernel_meta (key, val, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET val = excluded.val, updated_at = excluded.updated_at
    `),
    stmtDeleteMeta: db.raw.prepare(`DELETE FROM kernel_meta WHERE key = ?`),
    stmtCountSyncActions: db.raw.prepare(`SELECT COUNT(*) AS cnt FROM sync_actions`),
    // `+ 0` disables SQLite's rowid MIN() full-table-prefix scan so planner uses covering index idx_sync_actions_ts(ts).
    stmtMinSeqAtOrAfterTs: db.raw.prepare(`SELECT MIN(seq + 0) AS min_seq FROM sync_actions WHERE ts >= ?`),
    stmtMaxSyncSeq: db.raw.prepare(`SELECT COALESCE(MAX(seq), 0) AS max_seq FROM sync_actions`),
    stmtKeepFromSeq: db.raw.prepare(`SELECT seq FROM sync_actions ORDER BY seq DESC LIMIT 1 OFFSET ?`),
    stmtSelectSyncPruneBatch: db.raw.prepare(`
      SELECT MAX(seq) AS max_seq, COUNT(*) AS cnt
      FROM (SELECT seq FROM sync_actions WHERE seq < ? ORDER BY seq ASC LIMIT ?)
    `),
    stmtDeleteSyncUpTo: db.raw.prepare(`DELETE FROM sync_actions WHERE seq <= ?`),
    // F09 & F17: Exempt `issue.closed` timeline events AND any inbox row referenced by an
    // unresolved `owner_requests` row so GC never deletes close history or turns unanswered asks obsolete.
    stmtDeleteConsumedInbox: db.raw.prepare(`
      DELETE FROM inbox
      WHERE seq IN (
        SELECT seq FROM inbox INDEXED BY idx_inbox_gc_due
        WHERE drained_at IS NOT NULL AND drained_at < ?
          AND ${prunableInbox}
          ${openOwnerRequestProtectionSql}
          ${protectRunningTakes}
        ORDER BY drained_at, seq LIMIT ?
      )
    `),
    stmtDeleteExpiredBoundaryBatches: db.raw.prepare(`
      DELETE FROM boundary_batches
      WHERE rowid IN (
        SELECT b.rowid FROM boundary_batches b
        WHERE b.committed_at < ?
          AND EXISTS (
            SELECT 1 FROM boundary_batches newer
            WHERE newer.actor_id = b.actor_id AND newer.committed_at >= b.committed_at
              AND (newer.committed_at > b.committed_at OR (newer.committed_at = b.committed_at AND newer.rowid > b.rowid))
          )
        ORDER BY b.committed_at ASC, b.rowid ASC LIMIT ?
      )
    `),
    stmtDeleteInactiveViewEntries: db.raw.prepare(`
      DELETE FROM view_entries
      WHERE id IN (SELECT id FROM view_entries WHERE active = 0 AND updated_at < ? ORDER BY updated_at ASC, id ASC LIMIT ?)
        AND active = 0
    `),
    stmtTerminalActorsWithActiveViews: db.raw.prepare(TERMINAL_ACTORS_WITH_ACTIVE_VIEWS_SQL),
    stmtSelectActiveTraceIdsByActor: db.raw.prepare(`
      SELECT DISTINCT trace_id FROM view_entries WHERE actor_id = ? AND active = 1 AND trace_id IS NOT NULL
    `),
    stmtDeactivateActorViewEntries: db.raw.prepare(`
      UPDATE view_entries SET active = 0, updated_at = ? WHERE actor_id = ? AND active = 1
    `),
    stmtIdleOneShotWorkers: db.raw.prepare(`
      SELECT a.id, a.name, a.parent_id, a.project_id, a.model, a.work_dir
      FROM actors a
      WHERE a.kind = 'worker' AND a.id != 'root' AND a.status = 'idle'
        ${IDLE_WORKER_REAP_GUARDS_SQL}
        AND NOT EXISTS (
          SELECT 1 FROM issues ri
          WHERE (ri.assignee_id = a.id OR ri.id = a.issue_id)
            AND ri.status IN ('done', 'cancelled')
            AND ri.updated_at >= ?
        )
        AND (
          (
            a.issue_id IS NOT NULL
            AND EXISTS (SELECT 1 FROM issues ci WHERE ci.id = a.issue_id AND ci.status IN ('done', 'cancelled') AND ci.updated_at < ?)
            AND a.updated_at < ?
            AND (a.updated_at < ? OR NOT EXISTS (SELECT 1 FROM actor_waits wt WHERE wt.status = 'waiting' AND wt.wait_kind = 'agent' AND wt.target_id = a.id))
          )
          OR (
            a.updated_at < ?
            AND NOT EXISTS (SELECT 1 FROM actor_waits wt WHERE wt.status = 'waiting' AND wt.wait_kind = 'agent' AND wt.target_id = a.id)
          )
          OR (
            (a.issue_id IS NULL OR NOT EXISTS (SELECT 1 FROM issues mi WHERE mi.id = a.issue_id))
            AND (
              a.updated_at < ?
              OR (a.updated_at < ? AND (SELECT COUNT(DISTINCT m.turn_id) FROM messages_meta m WHERE m.actor_id = a.id AND m.turn_id IS NOT NULL) <= 1)
            )
          )
          OR (
            a.issue_id IS NOT NULL
            AND EXISTS (
              SELECT 1 FROM issues oi
              WHERE oi.id = a.issue_id AND oi.status NOT IN ('done', 'cancelled')
                AND COALESCE(oi.assignee_id, '') != a.id
            )
            AND a.updated_at < ?
            AND NOT EXISTS (SELECT 1 FROM actor_waits wt WHERE wt.status = 'waiting' AND wt.wait_kind = 'agent' AND wt.target_id = a.id)
          )
        )
      ORDER BY a.updated_at ASC LIMIT ?
    `),
    stmtCloseIdleWorker: db.raw.prepare(`
      UPDATE actors
      SET status = 'closed',
          updated_at = MIN(?, MAX(updated_at, ?))
      WHERE id = ? AND kind = 'worker' AND status = 'idle'
    `),
    stmtStaleHeldWorkers: db.raw.prepare(`
      SELECT a.id, a.name, a.parent_id, a.project_id, a.model, a.work_dir, a.hold_reason, a.updated_at
      FROM actors a
      ${STALE_HELD_WORKERS_WHERE_SQL}
      ORDER BY a.updated_at ASC, a.id ASC LIMIT ?
    `),
    stmtStaleHeldWorkersAfterCursor: db.raw.prepare(`
      SELECT a.id, a.name, a.parent_id, a.project_id, a.model, a.work_dir, a.hold_reason, a.updated_at
      FROM actors a
      ${STALE_HELD_WORKERS_WHERE_SQL}
        AND (a.updated_at > ? OR (a.updated_at = ? AND a.id > ?))
      ORDER BY a.updated_at ASC, a.id ASC LIMIT ?
    `),
    stmtCloseHeldWorker: db.raw.prepare(`
      UPDATE actors SET status = 'closed', hold_reason = NULL, updated_at = ?
      WHERE id = ? AND kind = 'worker' AND status = 'held'
    `),
    stmtDrainActorPendingInbox: db.raw.prepare(`
      UPDATE inbox SET drained_at = ?
      WHERE target_actor_id = ? AND drained_at IS NULL AND target_actor_id != 'user'
    `),
    stmtCancelActorOwnedWaits: db.raw.prepare(`
      UPDATE actor_waits SET status = 'cancelled'
      WHERE actor_id = ? AND status = 'waiting'
    `),
    stmtOldTerminalWorkers: db.raw.prepare(`
      SELECT a.id FROM actors a
      WHERE a.kind = 'worker' AND a.id != 'root' AND a.status IN ('exited', 'killed', 'closed') AND a.updated_at < ?
        ${WORKER_REAP_GUARDS_SQL}
      ORDER BY a.updated_at ASC LIMIT ?
    `),
    stmtDeleteActor: db.raw.prepare(`DELETE FROM actors WHERE id = ? AND kind = 'worker' AND status IN ('exited', 'killed', 'closed')`),
    stmtUpdateActorSpendTombstoneDeletedAt: db.raw.prepare(
      `UPDATE actor_spend_tombstones SET deleted_at = ? WHERE actor_id = ?`,
    ),
    stmtDeleteDeadWorkerMessages: db.raw.prepare(`
      DELETE FROM messages_meta
      WHERE messages_meta.actor_id = ?
        AND NOT ${deadWorkerPreservedMessageSql('messages_meta', hasProviderSpendAccountingTable)}
      RETURNING id, trace_id
    `),
    stmtHasOrphanDeadWorkerMessages: db.raw.prepare(`
      SELECT 1 AS ok
      FROM messages_meta m
      WHERE m.actor_id != 'root'
        AND m.actor_id != 'user'
        AND NOT EXISTS (SELECT 1 FROM actors a WHERE a.id = m.actor_id)
        AND EXISTS (SELECT 1 FROM actor_spend_tombstones t WHERE t.actor_id = m.actor_id)
        AND NOT ${deadWorkerPreservedMessageSql('m', hasProviderSpendAccountingTable)}
      LIMIT 1
    `),
    stmtDeleteOrphanDeadWorkerMessagesBatch: db.raw.prepare(`
      DELETE FROM messages_meta
      WHERE id IN (
        SELECT m.id
        FROM messages_meta m
        WHERE m.actor_id != 'root'
          AND m.actor_id != 'user'
          AND NOT EXISTS (SELECT 1 FROM actors a WHERE a.id = m.actor_id)
          AND EXISTS (SELECT 1 FROM actor_spend_tombstones t WHERE t.actor_id = m.actor_id)
          AND NOT ${deadWorkerPreservedMessageSql('m', hasProviderSpendAccountingTable)}
        LIMIT ?
      )
      RETURNING id, trace_id
    `),
    stmtDeleteMessageSearchEdges: hasSearchEdgesTable
      ? db.raw.prepare(`
          DELETE FROM search_edges
          WHERE (src_kind = 'message' AND src_id IN (SELECT CAST(value AS TEXT) FROM json_each(?)))
             OR (dst_kind = 'message' AND dst_id IN (SELECT CAST(value AS TEXT) FROM json_each(?)))
        `)
      : null,
    stmtHasCompactableSpendTombstones: db.raw.prepare(`
      SELECT 1 AS ok
      FROM actor_spend_tombstones t
      WHERE t.deleted_at < ?
        AND t.actor_id NOT LIKE '__rollup:%'
        AND NOT EXISTS (SELECT 1 FROM messages_meta m WHERE m.actor_id = t.actor_id)
        ${hasApiSpendTable ? 'AND NOT EXISTS (SELECT 1 FROM api_spend a WHERE a.actor_id = t.actor_id)' : ''}
        ${hasProviderSpendAccountingTable ? 'AND NOT EXISTS (SELECT 1 FROM provider_spend_accounting p WHERE p.actor_id = t.actor_id)' : ''}
      LIMIT 1
    `),
    stmtSelectCompactableSpendTombstones: db.raw.prepare(`
      SELECT t.actor_id, t.project_id, t.spent_cents, t.deleted_at
      FROM actor_spend_tombstones t
      WHERE t.deleted_at < ?
        AND t.actor_id NOT LIKE '__rollup:%'
        AND NOT EXISTS (SELECT 1 FROM messages_meta m WHERE m.actor_id = t.actor_id)
        ${hasApiSpendTable ? 'AND NOT EXISTS (SELECT 1 FROM api_spend a WHERE a.actor_id = t.actor_id)' : ''}
        ${hasProviderSpendAccountingTable ? 'AND NOT EXISTS (SELECT 1 FROM provider_spend_accounting p WHERE p.actor_id = t.actor_id)' : ''}
      ORDER BY t.deleted_at ASC, t.actor_id ASC
      LIMIT ?
    `),
    stmtUpsertSpendTombstoneRollup: db.raw.prepare(`
      INSERT INTO actor_spend_tombstones (actor_id, project_id, spent_cents, deleted_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(actor_id) DO UPDATE SET
        spent_cents = actor_spend_tombstones.spent_cents + excluded.spent_cents,
        deleted_at = MAX(actor_spend_tombstones.deleted_at, excluded.deleted_at)
    `),
    stmtDeleteSpendTombstoneByActorId: db.raw.prepare(
      `DELETE FROM actor_spend_tombstones WHERE actor_id = ?`,
    ),
    stmtSelectActorTraceIds: db.raw.prepare(`SELECT DISTINCT trace_id FROM view_entries WHERE actor_id = ? AND trace_id IS NOT NULL`),
    stmtDeleteActorViewEntries: db.raw.prepare(`DELETE FROM view_entries WHERE actor_id = ?`),
    stmtUnpinTraceIfUnreferenced: db.raw.prepare(`
      UPDATE trace_index
      SET pinned = 0, expires_at = COALESCE(expires_at, created_at + ?)
      WHERE id = ? AND pinned = 1
        AND NOT EXISTS (SELECT 1 FROM view_entries WHERE active = 1 AND trace_id IS NOT NULL AND trace_id = ?)
        AND NOT EXISTS (SELECT 1 FROM view_entries WHERE active = 1 AND entry_id = ?)
        AND NOT EXISTS (SELECT 1 FROM messages_meta m WHERE m.id = trace_index.id AND m.kind = 'note' AND json_valid(m.meta) = 1 AND json_extract(m.meta, '$.systemPin') = 1)
        AND NOT EXISTS (SELECT 1 FROM messages_meta m WHERE m.trace_id = trace_index.id AND m.trace_id IS NOT NULL AND m.kind = 'note' AND json_valid(m.meta) = 1 AND json_extract(m.meta, '$.systemPin') = 1)
    `),
    stmtDeleteActorWaits: db.raw.prepare(`DELETE FROM actor_waits WHERE actor_id = ? AND status != 'waiting'`),
    stmtWaitingAgentWaitsForTarget: db.raw.prepare(`SELECT id, actor_id FROM actor_waits WHERE status = 'waiting' AND wait_kind = 'agent' AND target_id = ?`),
    stmtFireAgentWait: db.raw.prepare(`UPDATE actor_waits SET status = 'fired', fired_at = ? WHERE id = ? AND status = 'waiting'`),
    stmtDeleteActorDrainedInbox: db.raw.prepare(`
      DELETE FROM inbox
      WHERE target_actor_id = ? AND drained_at IS NOT NULL
        AND ${prunableInbox}
    `),
    stmtAnalyzeAttemptInbox: hasTurnAttemptInboxTable ? db.raw.prepare('ANALYZE turn_attempt_inbox') : null,
    releasedAttempts: prepareAttemptPrune(released),
    otherAttempts: prepareAttemptPrune(`NOT (${released})`),
    stmtHasOldReleaseTurnOutcomes,
    stmtDeleteOldReleaseTurnOutcomes,
    stmtHasOldProviderSpendAccounting,
    stmtSelectOldProviderSpendAccounting,
    stmtHasApiSpendByAccountingId,
    stmtArchiveProviderSpendToApiSpend,
    stmtDeleteProviderSpendAccountingById,
    providerSpendSupersession,
    stmtHasOldSettledActorWaits: db.raw.prepare(`
      SELECT 1 AS ok FROM actor_waits
      WHERE status IN ('fired', 'cancelled')
        AND COALESCE(fired_at, created_at) < ?
      LIMIT 1
    `),
    stmtDeleteOldSettledActorWaits: db.raw.prepare(`
      DELETE FROM actor_waits
      WHERE id IN (
        SELECT id FROM actor_waits
        WHERE status IN ('fired', 'cancelled')
          AND COALESCE(fired_at, created_at) < ?
        ORDER BY COALESCE(fired_at, created_at) ASC LIMIT ?
      )
    `),
    stmtHasOldWorktreeLeases,
    stmtDeleteOldWorktreeLeases,
    stmtHasOldNodePairingTokens,
    stmtDeleteOldNodePairingTokens,
  };
}

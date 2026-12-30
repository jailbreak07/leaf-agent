import { chatStopScope } from '../../../platform/src/owner-inbox.ts';
import { inboxDueSql, ownerInboxSqlPredicate } from '../../../store/src/owner-inbox.ts';
// Durable TurnAttempt persistence, immutable inbox-batch claiming, and Kernel-owned
// retry projection. `messages_meta.meta.turnRetry` is strictly a write-only
// audit view; `turn_attempts` + `turn_attempt_inbox` are the SINGLE authoritative execution ledger.

import type { DatabaseSync, SQLInputValue, SQLOutputValue, StatementSync } from 'node:sqlite';

interface CachedStatementHandle {
  get(...params: SQLInputValue[]): Record<string, SQLOutputValue> | undefined;
  all(...params: SQLInputValue[]): Record<string, SQLOutputValue>[];
  run(...params: SQLInputValue[]): ReturnType<StatementSync['run']>;
}

interface TurnAttemptsStmtCache {
  recordInboxTake?: CachedStatementHandle;
  restoreInterruptedTakes?: CachedStatementHandle;
  findPriorAttempts?: CachedStatementHandle;
  findPriorAttemptsExcluding?: CachedStatementHandle;
  remoteReceiptLatest?: CachedStatementHandle;
  remoteReceiptInbox?: CachedStatementHandle;
  findRecoverableActor?: CachedStatementHandle;
  findRecoverableLatest?: CachedStatementHandle;
  findRecoverableInbox?: CachedStatementHandle;
  claimExistingAttempt?: CachedStatementHandle;
  claimExistingChildren?: CachedStatementHandle;
  claimExistingRoutes?: CachedStatementHandle;
  claimPriorRunning?: CachedStatementHandle;
  claimInterruptTa?: CachedStatementHandle;
  claimInterruptTai?: CachedStatementHandle;
  claimSuperTa?: CachedStatementHandle;
  claimSuperTai?: CachedStatementHandle;
  claimSelectDueInbox?: CachedStatementHandle;
  claimSelectExplicitInbox?: CachedStatementHandle;
  claimInsertAttempt?: CachedStatementHandle;
  claimInsertInbox?: CachedStatementHandle;
  getRunningAttempt?: CachedStatementHandle;
  getRunningChildren?: CachedStatementHandle;
  assertRunningAttempt?: CachedStatementHandle;
  progressSelectAttempt?: CachedStatementHandle;
  progressSettleAttempt?: CachedStatementHandle;
  progressSettlePerSeq?: CachedStatementHandle;
  progressMarkDrainedTerminal?: CachedStatementHandle;
  progressSettleRemaining?: CachedStatementHandle;
  progressUpdateNonTerminal?: CachedStatementHandle;
  progressMarkDrainedNonTerminal?: CachedStatementHandle;
  releaseSelectByIdentity?: CachedStatementHandle;
  releaseSelectAllRunning?: CachedStatementHandle;
  releaseUpdateTa?: CachedStatementHandle;
  releaseUpdateTai?: CachedStatementHandle;
  receiptSyncRows?: CachedStatementHandle;
  receiptSyncInsert?: CachedStatementHandle;
}

const stmtCacheByDb = new WeakMap<DatabaseSync, TurnAttemptsStmtCache>();

function isFinalizedStatementError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as { code?: unknown }).code;
  const message = typeof (err as { message?: unknown }).message === 'string'
    ? (err as { message: string }).message
    : '';
  return code === 'ERR_INVALID_STATE' && /finalized|not open/i.test(message);
}

function getStmtCache(raw: DatabaseSync): TurnAttemptsStmtCache {
  let cache = stmtCacheByDb.get(raw);
  if (!cache) {
    cache = {};
    stmtCacheByDb.set(raw, cache);
  }
  return cache;
}

function cachedStmt(
  raw: DatabaseSync,
  key: keyof TurnAttemptsStmtCache,
  sql: string,
): CachedStatementHandle {
  const cache = getStmtCache(raw);
  let handle = cache[key];
  if (!handle) {
    let stmt = raw.prepare(sql);
    const reprepare = (): StatementSync => {
      stmtCacheByDb.delete(raw);
      stmt = raw.prepare(sql);
      getStmtCache(raw)[key] = handle!;
      return stmt;
    };
    handle = {
      get(...params: SQLInputValue[]) {
        try {
          return stmt.get(...params) as Record<string, SQLOutputValue> | undefined;
        } catch (err) {
          if (isFinalizedStatementError(err) && raw.isOpen) {
            return reprepare().get(...params) as Record<string, SQLOutputValue> | undefined;
          }
          throw err;
        }
      },
      all(...params: SQLInputValue[]) {
        try {
          return stmt.all(...params) as Record<string, SQLOutputValue>[];
        } catch (err) {
          if (isFinalizedStatementError(err) && raw.isOpen) {
            return reprepare().all(...params) as Record<string, SQLOutputValue>[];
          }
          throw err;
        }
      },
      run(...params: SQLInputValue[]) {
        try {
          return stmt.run(...params);
        } catch (err) {
          if (isFinalizedStatementError(err) && raw.isOpen) {
            return reprepare().run(...params);
          }
          throw err;
        }
      },
    };
    cache[key] = handle;
  }
  return handle;
}

export const DEFAULT_TURN_ATTEMPT_MAX_ATTEMPTS = 3;
export const DEFAULT_TURN_ATTEMPT_INBOX_BATCH_LIMIT = 64;

// Keep a receipt for new mail taken under this lease. The drain sync event
// may be pruned before recovery. Neither scheduled cancellations nor the
// immutable acquire batch should be replayed as fresh mail.
// NOT INDEXED keeps both inbox queries on seq (INTEGER PRIMARY KEY) instead
// of scanning the actor's entire history via a target_actor_id index.
export function recordInboxTakeInTx(
  raw: DatabaseSync, actorId: string, attemptId: string, drainedSeqs: readonly number[], now: number,
): void {
  cachedStmt(
    raw,
    'recordInboxTake',
    `INSERT INTO turn_attempt_takes (actor_id, attempt_id, inbox_seq)
     SELECT target_actor_id, ?, seq FROM inbox NOT INDEXED
     WHERE seq IN (SELECT value FROM json_each(?)) AND target_actor_id = ? AND ${inboxDueSql()}
       AND NOT EXISTS (
         SELECT 1 FROM turn_attempt_inbox
         WHERE actor_id = inbox.target_actor_id AND attempt_id = ? AND inbox_seq = inbox.seq
       )`,
  ).run(attemptId, JSON.stringify(drainedSeqs), actorId, now, attemptId);
}

// A normal release or a completed attempt leaves history consumed.
export function restoreInterruptedTakesInTx(raw: DatabaseSync, actorId: string, attemptId: string): boolean {
  return cachedStmt(
    raw,
    'restoreInterruptedTakes',
    `UPDATE inbox NOT INDEXED SET drained_at = NULL
     WHERE target_actor_id = ? AND seq IN (
       SELECT inbox_seq FROM turn_attempt_takes WHERE actor_id = ? AND attempt_id = ?
     )`,
  ).run(actorId, actorId, attemptId).changes > 0;
}

/**
 * Re-publish the receipt projection for claimed owner chat rows that are still
 * undrained after an attempt leaves the running state. The receipt is derived
 * from the durable attempt rows by read-only sync projections, so an SSE client
 * needs a fresh inbox upsert to clear a transient claimed `readAt` just like a
 * client that performs a fresh `/api/sync` read.
 *
 * This helper intentionally writes the sync row through `raw`. All callers are
 * already inside the surrounding Kernel transaction, while the scheduler layer
 * does not own the `KernelDb` watermark flags used by `appendSyncAction`.
 */
export function emitUndrainedClaimReceiptSyncInTx(
  raw: DatabaseSync,
  actorId: string,
  attemptId: string,
  now: number,
): number {
  const rows = cachedStmt(
    raw,
    'receiptSyncRows',
    `SELECT i.seq
     FROM inbox i
     INNER JOIN turn_attempt_inbox tai
       ON tai.actor_id = i.target_actor_id AND tai.inbox_seq = i.seq
     WHERE tai.actor_id = ?
       AND tai.attempt_id = ?
       AND i.drained_at IS NULL
       AND ${ownerInboxSqlPredicate('i')}
       AND i.kind IN ('user_message', 'user', 'issue_say')
       AND i.read_urgency != 'next'
     ORDER BY i.seq ASC`,
  ).all(actorId, attemptId) as Array<{ seq: number }>;
  if (rows.length === 0) return 0;

  const insert = cachedStmt(
    raw,
    'receiptSyncInsert',
    `INSERT INTO sync_actions (ts, entity_type, entity_id, op, payload)
     VALUES (?, 'inbox', ?, 'upsert', ?)`,
  );
  for (const row of rows) {
    const seq = Number(row.seq);
    if (!Number.isSafeInteger(seq) || seq <= 0) continue;
    insert.run(now, String(seq), JSON.stringify({ seq, receiptOnly: true }));
  }
  return rows.length;
}

/** Canonical execution identity validators shared across acquire, boundary, compact, and release. */
export function isValidTurnId(turnId: unknown): turnId is string {
  return typeof turnId === 'string' && turnId.trim().length > 0;
}

export function isValidLeaseEpoch(leaseEpoch: unknown): leaseEpoch is number {
  return typeof leaseEpoch === 'number' && Number.isInteger(leaseEpoch) && leaseEpoch > 0;
}

export function isValidExecutionIdentity(
  turnId: unknown,
  leaseEpoch: unknown,
): boolean {
  return isValidTurnId(turnId) && isValidLeaseEpoch(leaseEpoch);
}

export type TurnAttemptStatus =
  | 'running'
  | 'completed'
  | 'failed'
  | 'interrupted'
  | 'exhausted'
  | 'superseded'
  | 'released';

export interface TurnAttemptRecord {
  attemptId: string;
  actorId: string;
  turnId: string;
  leaseEpoch: number;
  attemptNum: number;
  maxAttempts: number;
  inboxSeqs: number[];
  status: TurnAttemptStatus;
  ownerConnId: string | null;
  hadProgress: boolean;
  stepsCompleted: number;
  failureReason: string | null;
  errorSignature: string | null;
  consecutiveSameErrorCount: number;
  recoverySource: string | null;
  releaseSha: string | null;
  startedAt: number;
  settledAt: number | null;
  updatedAt: number;
}

export interface KernelSeqPriorRetry {
  attempt: number;
  reason: string;
  interrupted: boolean;
  exhausted: boolean;
  errorSignature?: string;
  consecutiveSameErrorCount?: number;
  hadProgress?: boolean;
  ts: number;
}

export interface KernelPriorTurnRetry {
  /** Charged attempts in storage. turn.acquire sends at least 1 for legacy recovery banners. */
  attempt: number;
  maxAttempts: number;
  inboxSeqs: number[];
  seqAttempts: Record<string, number>;
  /** Strictly per-seq independent retry & error history (never shared across unrelated seqs). */
  perSeqPrior?: Record<string, KernelSeqPriorRetry>;
  reason: string;
  interrupted: boolean;
  exhausted: boolean;
  errorSignature?: string;
  consecutiveSameErrorCount?: number;
  hadProgress?: boolean;
  recoverySource?: string;
  ts: number;
}

export interface PerSeqSettlementErrorMeta {
  errorSignature?: string;
  consecutiveSameErrorCount?: number;
  hadProgress?: boolean;
  failureReason?: string;
}

const ALLOWED_TERMINAL_SETTLEMENT_STATUSES = new Set<string>([
  'completed',
  'failed',
  'interrupted',
  'exhausted',
  'released',
]);

function assertAllowedSettlementStatus(status: unknown, field: string): void {
  if (typeof status !== 'string' || !ALLOWED_TERMINAL_SETTLEMENT_STATUSES.has(status)) {
    const err = new Error(
      `Invalid ${field} status "${String(status)}"; expected one of completed, failed, interrupted, exhausted, released`,
    ) as Error & { code?: string };
    err.code = 'INVALID_ARGUMENT';
    throw err;
  }
}

export interface TurnAttemptSettlementInput {
  status: 'completed' | 'failed' | 'interrupted' | 'exhausted' | 'released';
  /** Optional per-seq disposition overrides (e.g. mixed batch where seq A is 'exhausted' and seq B is 'failed'). */
  perSeqStatus?: Record<string, TurnAttemptStatus>;
  /** Optional per-seq independent error signature / consecutive-error / progress metadata. */
  perSeqErrorMeta?: Record<string, PerSeqSettlementErrorMeta>;
  hadProgress?: boolean;
  stepsCompleted?: number;
  failureReason?: string;
  errorSignature?: string;
  consecutiveSameErrorCount?: number;
  recoverySource?: string;
}

export interface ClaimTurnAttemptInput {
  remoteNodeId?: string;
  /** Only delivery leases refer back to the original node execution. */
  remoteReceiptEpoch?: number;
  hostScope?: { workDir: string | null; issueId: string | null; deliverablesDir: string | null };
  actorId: string;
  turnId: string;
  leaseEpoch: number;
  attemptId: string;
  ownerConnId: string;
  now: number;
  releaseSha?: string;
  explicitInboxSeqs?: readonly number[];
  maxInboxBatch?: number;
  maxAttempts?: number;
  priorRunningStatus?: 'superseded' | 'interrupted';
  priorFailureReason?: string;
  priorRecoverySource?: string;
}

// A history deletion removes both inbox and delivery rows. Keep just the
// routing fields for scoped Stop for the lifetime of the local lease.
export const STOP_ROUTING_COLUMNS = `seq, ref_id, created_at,
  CASE
    WHEN substr(dedup_key, 1, 5) = 'cmid:' AND length(dedup_key) > 8 AND substr(dedup_key, -3) = ':cc'
      THEN substr(dedup_key, 6, length(dedup_key) - 8)
    WHEN substr(dedup_key, 1, 5) = 'cmid:' THEN substr(dedup_key, 6)
  END AS mutation_id,
  (${ownerInboxSqlPredicate()} AND kind IN ('user_message', 'user', 'issue_say')
    AND read_urgency != 'next') AS main_chat,
  (${ownerInboxSqlPredicate()} OR lower(trim(coalesce(read_urgency, ''))) = 'next'
    OR (json_valid(payload) AND coalesce(json_extract(payload, '$.cc'), 0) IN (1, '1'))) AS chat_bound`;

// Directory-bound tasks need their own execution context. Keep every other
// input pending for the next claim, including ordinary chat on the same issue.
export const TASK_DIRECTORY_INPUT_SQL = `CASE
  WHEN sender_id = 'user' AND kind = 'issue_say' AND json_valid(payload)
    THEN json_type(payload, '$.taskCwd') IS NOT NULL
  WHEN sender_id = 'system' AND kind = 'delivery_hint' AND json_valid(payload)
    THEN json_type(payload, '$.taskInputSeq') IS NOT NULL
  ELSE 0 END`;

const CLAIM_COLUMNS = `${STOP_ROUTING_COLUMNS}, ${TASK_DIRECTORY_INPUT_SQL} AS task_cwd`;

export type ClaimedInputRoute = {
  seq: number;
  ref_id: string | null;
  created_at: number;
  mutation_id: string | null;
  main_chat: number;
  chat_bound?: number;
};

export interface ClaimTurnAttemptResult {
  routes: ClaimedInputRoute[];
  attemptId: string;
  claimedInboxSeqs: number[];
  attemptNum: number;
  maxAttempts: number;
  seqPriorAttempts: Record<string, number>;
  priorRetry: KernelPriorTurnRetry | null;
}

interface TurnAttemptRow {
  attempt_id: string;
  actor_id: string;
  turn_id: string;
  lease_epoch: number;
  attempt_num: number;
  max_attempts: number;
  status: TurnAttemptStatus;
  owner_conn_id: string | null;
  had_progress: number;
  steps_completed: number;
  failure_reason: string | null;
  error_signature: string | null;
  consecutive_same_error: number;
  recovery_source: string | null;
  release_sha: string | null;
  started_at: number;
  settled_at: number | null;
  updated_at: number;
}

function mapTurnAttemptRow(row: TurnAttemptRow, inboxSeqs: number[]): TurnAttemptRecord {
  return {
    attemptId: row.attempt_id,
    actorId: row.actor_id,
    turnId: row.turn_id,
    leaseEpoch: Number(row.lease_epoch),
    attemptNum: Number(row.attempt_num),
    maxAttempts: Number(row.max_attempts),
    inboxSeqs,
    status: row.status,
    ownerConnId: row.owner_conn_id ?? null,
    hadProgress: Number(row.had_progress) !== 0,
    stepsCompleted: Number(row.steps_completed ?? 0),
    failureReason: row.failure_reason ?? null,
    errorSignature: row.error_signature ?? null,
    consecutiveSameErrorCount: Number(row.consecutive_same_error ?? 0),
    recoverySource: row.recovery_source ?? null,
    releaseSha: row.release_sha ?? null,
    startedAt: Number(row.started_at),
    settledAt: row.settled_at !== null && row.settled_at !== undefined ? Number(row.settled_at) : null,
    updatedAt: Number(row.updated_at),
  };
}

// Bare runner disconnects and expired leases still count towards the limit.
export const SHUTDOWN_INTERRUPTION_REASONS: readonly string[] = [
  'kernel_restart_mid_turn', 'kernel_restart_orphan_sweep', 'runner_disconnected_during_drain',
  'drain_timeout', 'runner_sigterm', 'runner_sigint', 'node_sigterm', 'node_sigint',
];

export function isShutdownInterruption(reason: string | null | undefined): boolean {
  return SHUTDOWN_INTERRUPTION_REASONS.includes(reason?.trim().toLowerCase() ?? '');
}

/**
 * Authoritative Kernel lookup of prior failed/interrupted/exhausted attempts for a set of inbox seqs.
 * Reads EXCLUSIVELY from `turn_attempt_inbox` + `turn_attempts` (`messages_meta.meta.turnRetry` is
 * strictly a write-only audit projection and is NEVER scanned on claim or recovery).
 * Errors propagate to fail closed and roll back any enclosing transaction.
 */
export function findPriorAttemptsBySeqInDb(
  raw: DatabaseSync,
  actorId: string,
  seqs: readonly number[],
  excludeAttemptId?: string,
): { priorBySeq: Map<number, number>; priorRetry: KernelPriorTurnRetry | null } {
  const cleanSeqs = [...new Set(seqs.filter((s) => Number.isInteger(s) && s > 0))];
  const priorBySeq = new Map<number, number>();
  if (cleanSeqs.length === 0) return { priorBySeq, priorRetry: null };

  const seqsJson = JSON.stringify(cleanSeqs);
  const perSeqRows = (excludeAttemptId
    ? cachedStmt(
        raw,
        'findPriorAttemptsExcluding',
        `SELECT tai.inbox_seq, tai.attempt_num, tai.status AS seq_status,
                tai.error_signature AS seq_error_signature,
                tai.consecutive_same_error AS seq_consecutive_same_error,
                tai.had_progress AS seq_had_progress,
                tai.failure_reason AS seq_failure_reason,
                ta.attempt_id, ta.max_attempts, ta.status AS parent_status,
                ta.had_progress AS parent_had_progress,
                ta.failure_reason AS parent_failure_reason,
                ta.error_signature AS parent_error_signature,
                ta.consecutive_same_error AS parent_consecutive_same_error,
                ta.recovery_source, ta.settled_at, ta.updated_at
         FROM turn_attempt_inbox tai
         INNER JOIN turn_attempts ta
           ON ta.actor_id = tai.actor_id AND ta.attempt_id = tai.attempt_id
         WHERE tai.actor_id = ?
           AND tai.inbox_seq IN (SELECT value FROM json_each(?))
           AND tai.status IN ('failed', 'interrupted', 'exhausted')
           AND tai.attempt_id != ?
         ORDER BY ta.lease_epoch ASC, ta.updated_at ASC`,
      ).all(actorId, seqsJson, excludeAttemptId)
    : cachedStmt(
        raw,
        'findPriorAttempts',
        `SELECT tai.inbox_seq, tai.attempt_num, tai.status AS seq_status,
                tai.error_signature AS seq_error_signature,
                tai.consecutive_same_error AS seq_consecutive_same_error,
                tai.had_progress AS seq_had_progress,
                tai.failure_reason AS seq_failure_reason,
                ta.attempt_id, ta.max_attempts, ta.status AS parent_status,
                ta.had_progress AS parent_had_progress,
                ta.failure_reason AS parent_failure_reason,
                ta.error_signature AS parent_error_signature,
                ta.consecutive_same_error AS parent_consecutive_same_error,
                ta.recovery_source, ta.settled_at, ta.updated_at
         FROM turn_attempt_inbox tai
         INNER JOIN turn_attempts ta
           ON ta.actor_id = tai.actor_id AND ta.attempt_id = tai.attempt_id
         WHERE tai.actor_id = ?
           AND tai.inbox_seq IN (SELECT value FROM json_each(?))
           AND tai.status IN ('failed', 'interrupted', 'exhausted')
         ORDER BY ta.lease_epoch ASC, ta.updated_at ASC`,
      ).all(actorId, seqsJson)) as Array<{
    inbox_seq: number;
    attempt_num: number;
    seq_status: TurnAttemptStatus;
    seq_error_signature: string | null;
    seq_consecutive_same_error: number;
    seq_had_progress: number;
    seq_failure_reason: string | null;
    attempt_id: string;
    max_attempts: number;
    parent_status: TurnAttemptStatus;
    parent_had_progress: number;
    parent_failure_reason: string | null;
    parent_error_signature: string | null;
    parent_consecutive_same_error: number;
    recovery_source: string | null;
    settled_at: number | null;
    updated_at: number;
  }>;

  if (perSeqRows.length === 0) {
    return { priorBySeq, priorRetry: null };
  }

  // Walk oldest first. Old kernels included shutdowns in later attempt_num
  // values. After the first shutdown, count actual dispositions instead (GC
  // retains all attempts for pending inbox rows). Preserve sparse legacy
  // ordinals before that point. Never let shutdown overwrite breaker history.
  const interruptedByShutdown = new Set<number>();
  const history = new Map<number, typeof perSeqRows[number]>();
  let latestAttempt = perSeqRows[0]!;
  for (const row of perSeqRows) {
    const seq = Number(row.inbox_seq);
    if (row.seq_status === 'interrupted' &&
        isShutdownInterruption(row.seq_failure_reason ?? row.parent_failure_reason)) {
      interruptedByShutdown.add(seq);
      // Keep a recovery notice even with zero charged failures.
      if (priorBySeq.has(seq)) continue;
    } else {
      const count = (priorBySeq.get(seq) ?? 0) + 1;
      priorBySeq.set(seq, interruptedByShutdown.has(seq) ? count : Math.max(count, Number(row.attempt_num)));
    }
    latestAttempt = row;
    history.set(seq, row);
  }

  const perSeqPrior: Record<string, KernelSeqPriorRetry> = {};
  for (const r of history.values()) {
    const seq = Number(r.inbox_seq);
    const key = String(seq);
    const errSig = r.seq_error_signature ?? r.parent_error_signature;
    // R3-P1-7: Distinguish legacy NULL child columns from explicit 0/false per-seq values.
    const hasExplicitSeqConsec =
      r.seq_consecutive_same_error !== null && r.seq_consecutive_same_error !== undefined;
    const consec = hasExplicitSeqConsec
      ? Number(r.seq_consecutive_same_error)
      : Number(r.parent_consecutive_same_error ?? 0);
    const hasExplicitSeqProg = r.seq_had_progress !== null && r.seq_had_progress !== undefined;
    const hadProg = hasExplicitSeqProg
      ? Number(r.seq_had_progress) !== 0
      : Number(r.parent_had_progress ?? 0) !== 0;
    const reason = (r.seq_failure_reason ?? r.parent_failure_reason)?.trim() || 'previous_attempt_failed';
    perSeqPrior[key] = {
      attempt: priorBySeq.get(seq) ?? 0,
      reason,
      interrupted: r.seq_status === 'interrupted',
      exhausted: r.seq_status === 'exhausted',
      ...(errSig ? { errorSignature: errSig } : {}),
      ...(hasExplicitSeqConsec || consec > 0 ? { consecutiveSameErrorCount: consec } : {}),
      hadProgress: hadProg,
      ts: Number(r.settled_at ?? r.updated_at ?? 0),
    };
  }

  const matchedSeqs = [...history.keys()].sort((a, b) => a - b);
  const seqAttempts = Object.fromEntries(matchedSeqs.map(seq => [seq, priorBySeq.get(seq) ?? 0]));
  const latest = perSeqPrior[String(latestAttempt.inbox_seq)]!;
  const priorRetry: KernelPriorTurnRetry = {
    attempt: Math.max(0, ...priorBySeq.values()),
    maxAttempts: Math.max(1, Number(latestAttempt.max_attempts ?? DEFAULT_TURN_ATTEMPT_MAX_ATTEMPTS)),
    inboxSeqs: matchedSeqs,
    seqAttempts,
    perSeqPrior,
    reason: latest.reason,
    interrupted: latestAttempt.parent_status === 'interrupted',
    exhausted: latestAttempt.parent_status === 'exhausted',
    ...(latest.errorSignature ? { errorSignature: latest.errorSignature } : {}),
    ...(latest.consecutiveSameErrorCount !== undefined
      ? { consecutiveSameErrorCount: latest.consecutiveSameErrorCount } : {}),
    hadProgress: latest.hadProgress,
    ...(latestAttempt.recovery_source ? { recoverySource: latestAttempt.recovery_source } : {}),
    ts: latest.ts,
  };

  return { priorBySeq, priorRetry };
}

const RECOVERABLE_REMOTE_COMPLETION_RECOVERY_SOURCES = new Set([
  'kernel_restart',
  'turn_lease_expired',
  'runner_disconnect',
  'runner_drain',
]);

const RECOVERABLE_REMOTE_COMPLETION_FAILURE_REASONS = new Set([
  'kernel_restart_mid_turn',
  'kernel_restart_orphan_sweep',
  'turn_lease_expired_mid_turn',
  'runner_disconnected_mid_turn',
  'runner_disconnected_during_drain',
  'node_disconnected',
  'turn_timeout',
  'turn_ack_timeout',
  'claim_grace_pruned',
  'adopted_lease_missing',
  'adopted_already_cancelled',
  'kernel_attempt_interrupted',
  'turn_attempt_interrupted',
  'kernel_turn_inactive',
  'kernel_turn_not_owned',
  'kernel_turn_turn_not_owned',
  'kernel_turn_lease_expired',
  'kernel_turn_attempt_already_settled',
  'kernel_reconcile:lease_expired',
  'kernel_reconcile:already_cancelled',
  'kernel_reconcile:unknown_turn',
  'actor_idle:kernel_restart',
  'actor_idle:turn_lease_expired',
  'actor_idle:runner_disconnect',
  'actor_idle:runner_drain',
]);

export function isRecoverableRemoteCompletionInterruption(
  recoverySource: string | null | undefined,
  failureReason: string | null | undefined,
): boolean {
  const src = typeof recoverySource === 'string' ? recoverySource.trim() : '';
  if (src !== '' && !RECOVERABLE_REMOTE_COMPLETION_RECOVERY_SOURCES.has(src)) {
    return false;
  }
  const reason = typeof failureReason === 'string' ? failureReason.trim() : '';
  if (!reason) return false;
  if (RECOVERABLE_REMOTE_COMPLETION_FAILURE_REASONS.has(reason)) return true;
  if (reason.startsWith('worktree_lease_')) return true;
  return false;
}

// Compare and claim in the same transaction. A later execution can reuse the
// turn ID, but only a delivery of this receipt can inherit its original epoch.
export function remoteReceiptClaimInTx(
  raw: DatabaseSync,
  input: { actorId: string; turnId: string; receiptEpoch: number; remoteNodeId: string; inboxSeqs: number[] },
  now: number,
): { maxAttempts: number; activeEpoch?: number } | null {
  if (!isValidLeaseEpoch(input.receiptEpoch) || !input.remoteNodeId ||
      !Array.isArray(input.inboxSeqs) || !input.inboxSeqs.length || input.inboxSeqs.length > 256) return null;
  const latest = cachedStmt(
    raw,
    'remoteReceiptLatest',
    `SELECT t.attempt_id, t.turn_id, t.lease_epoch, t.remote_node_id, t.remote_receipt_epoch,
      t.status, t.recovery_source, t.failure_reason, t.max_attempts, a.status AS actor_status
    FROM turn_attempts t JOIN actors a ON a.id=t.actor_id WHERE t.actor_id=?
    ORDER BY t.lease_epoch DESC LIMIT 1`,
  ).get(input.actorId);
  if (!latest || latest.turn_id !== input.turnId || latest.remote_node_id !== input.remoteNodeId ||
      (latest.remote_receipt_epoch ?? latest.lease_epoch) !== input.receiptEpoch) return null;
  const active = latest.status === 'running';
  if (active) {
    if (!latest.remote_receipt_epoch || latest.actor_status !== 'running') return null;
  } else if (
    latest.status !== 'interrupted' ||
    !isRecoverableRemoteCompletionInterruption(
      latest.recovery_source as string | null | undefined,
      latest.failure_reason as string | null | undefined,
    ) ||
    latest.actor_status !== 'idle'
  ) {
    return null;
  }

  // Never deliver a partial batch, consume a follow-up, or revive stopped inputs.
  const rows = cachedStmt(
    raw,
    'remoteReceiptInbox',
    `SELECT tai.inbox_seq, tai.status, i.seq FROM turn_attempt_inbox tai
    LEFT JOIN inbox i ON i.target_actor_id=tai.actor_id AND i.seq=tai.inbox_seq
      AND i.drained_at IS NULL AND ${inboxDueSql('i')}
    WHERE tai.actor_id=? AND tai.attempt_id=? ORDER BY tai.inbox_seq`,
  ).all(now, input.actorId, latest.attempt_id);
  if (rows.length !== input.inboxSeqs.length ||
      rows.some((r, i) => r.status !== latest.status || r.seq !== input.inboxSeqs[i])) return null;
  return { maxAttempts: Number(latest.max_attempts), ...(active ? { activeEpoch: Number(latest.lease_epoch) } : {}) };
}

export interface RecoverableKernelRestartRemoteAttempt {
  actorId: string;
  attemptId: string;
  leaseEpoch: number;
  receiptEpoch: number;
  startedAt: number;
  inboxSeqs: number[];
}

/**
 * Checks whether a remote-cas turn interrupted by `kernel_restart_mid_turn` is still inside a valid
 * recovery window (same remote node, latest attempt for an idle actor, and every claimed inbox seq
 * is still interrupted, undrained, and delivery-ready). Mirrors `remoteReceiptClaimInTx` so
 * `worktree_lease.reconcile_node`, Gateway recovery guards, and `turn.recover_remote_receipt`
 * enforce the exact same boundary.
 */
export function findRecoverableKernelRestartRemoteAttemptInDb(
  raw: DatabaseSync,
  input: { turnId: string; remoteNodeId: string; actorId?: string },
  now: number,
): RecoverableKernelRestartRemoteAttempt | null {
  const turnId = input.turnId.trim();
  const remoteNodeId = input.remoteNodeId.trim();
  if (!turnId || !remoteNodeId) return null;

  let actorId = input.actorId?.trim() || '';
  if (!actorId) {
    const candidate = cachedStmt(
      raw,
      'findRecoverableActor',
      `SELECT actor_id
       FROM turn_attempts
       WHERE turn_id = ? AND remote_node_id = ?
       ORDER BY lease_epoch DESC
       LIMIT 1`,
    ).get(turnId, remoteNodeId) as { actor_id?: unknown } | undefined;
    if (!candidate || typeof candidate.actor_id !== 'string' || !candidate.actor_id.trim()) return null;
    actorId = candidate.actor_id.trim();
  }

  const latest = cachedStmt(
    raw,
    'findRecoverableLatest',
    `SELECT t.attempt_id, t.turn_id, t.lease_epoch, t.remote_node_id, t.remote_receipt_epoch,
            t.status, t.recovery_source, t.failure_reason, t.started_at, a.status AS actor_status
     FROM turn_attempts t
     JOIN actors a ON a.id = t.actor_id
     WHERE t.actor_id = ?
     ORDER BY t.lease_epoch DESC
     LIMIT 1`,
  ).get(actorId) as {
    attempt_id: string;
    turn_id: string;
    lease_epoch: number;
    remote_node_id: string | null;
    remote_receipt_epoch: number | null;
    status: string;
    recovery_source: string | null;
    failure_reason: string | null;
    started_at: number;
    actor_status: string;
  } | undefined;

  if (
    !latest ||
    latest.turn_id !== turnId ||
    latest.remote_node_id !== remoteNodeId ||
    latest.status !== 'interrupted' ||
    !isRecoverableRemoteCompletionInterruption(latest.recovery_source, latest.failure_reason) ||
    latest.actor_status !== 'idle'
  ) {
    return null;
  }

  const rows = cachedStmt(
    raw,
    'findRecoverableInbox',
    `SELECT tai.inbox_seq, tai.status, i.seq
     FROM turn_attempt_inbox tai
     LEFT JOIN inbox i
       ON i.target_actor_id = tai.actor_id
      AND i.seq = tai.inbox_seq
      AND i.drained_at IS NULL
      AND ${inboxDueSql('i')}
     WHERE tai.actor_id = ? AND tai.attempt_id = ?
     ORDER BY tai.inbox_seq`,
  ).all(now, actorId, latest.attempt_id) as Array<{
    inbox_seq: number;
    status: string;
    seq: number | null;
  }>;

  if (rows.length === 0 || rows.length > 256) return null;
  if (rows.some((r) => r.status !== 'interrupted' || r.seq === null || Number(r.seq) !== Number(r.inbox_seq))) {
    return null;
  }

  const leaseEpoch = Number(latest.lease_epoch);
  const receiptEpoch = Number(latest.remote_receipt_epoch ?? latest.lease_epoch);
  if (!isValidLeaseEpoch(leaseEpoch) || !isValidLeaseEpoch(receiptEpoch)) return null;
  return {
    actorId,
    attemptId: latest.attempt_id,
    leaseEpoch,
    receiptEpoch,
    startedAt: Number(latest.started_at),
    inboxSeqs: rows.map((r) => Number(r.inbox_seq)),
  };
}

/**
 * Persist an immutable `TurnAttempt` row + its claimed `turn_attempt_inbox` rows inside `turn.acquire`.
 * - Immutable on `attempt_id` conflict: returns the persisted claim unchanged without re-reading live inbox.
 * - Supersedes ANY prior still-running attempt for `actor_id` with `lease_epoch < input.leaseEpoch`.
 * - Propagates ALL SQLite errors so the enclosing transaction rolls back atomically.
 */
export function claimTurnAttemptInTx(
  raw: DatabaseSync,
  input: ClaimTurnAttemptInput,
): ClaimTurnAttemptResult {
  const existing = cachedStmt(
    raw,
    'claimExistingAttempt',
    `SELECT attempt_id, actor_id, turn_id, lease_epoch, attempt_num, max_attempts,
            status, owner_conn_id, had_progress, steps_completed,
            failure_reason, error_signature, consecutive_same_error, recovery_source, release_sha,
            started_at, settled_at, updated_at
     FROM turn_attempts
     WHERE actor_id = ? AND attempt_id = ?`,
  ).get(input.actorId, input.attemptId) as TurnAttemptRow | undefined;

  if (existing) {
    const persistedChildren = cachedStmt(
      raw,
      'claimExistingChildren',
      `SELECT inbox_seq, attempt_num
       FROM turn_attempt_inbox
       WHERE actor_id = ? AND attempt_id = ?
       ORDER BY inbox_seq ASC`,
    ).all(existing.actor_id, existing.attempt_id) as Array<{ inbox_seq: number; attempt_num: number }>;
    const claimedInboxSeqs = persistedChildren.map((r) => Number(r.inbox_seq));
    const seqPriorAttempts: Record<string, number> = {};
    for (const r of persistedChildren) {
      seqPriorAttempts[String(r.inbox_seq)] = Math.max(0, Number(r.attempt_num) - 1);
    }
    const { priorRetry } = findPriorAttemptsBySeqInDb(
      raw,
      existing.actor_id,
      claimedInboxSeqs,
      existing.attempt_id,
    );
    // Rebuild Stop routing only for the original claim, even if more input is now due.
    const routes = cachedStmt(
      raw,
      'claimExistingRoutes',
      `SELECT ${STOP_ROUTING_COLUMNS} FROM inbox
       WHERE target_actor_id = ? AND seq IN (SELECT value FROM json_each(?))
       ORDER BY seq ASC`,
    ).all(existing.actor_id, JSON.stringify(claimedInboxSeqs)) as ClaimedInputRoute[];
    return {
      routes,
      attemptId: existing.attempt_id,
      claimedInboxSeqs,
      attemptNum: Number(existing.attempt_num),
      maxAttempts: Number(existing.max_attempts),
      seqPriorAttempts,
      priorRetry,
    };
  }

  const maxBatch = Math.max(
    1,
    Math.min(256, Math.floor(input.maxInboxBatch ?? DEFAULT_TURN_ATTEMPT_INBOX_BATCH_LIMIT)),
  );
  const maxAttempts = Math.max(
    1,
    Math.floor(input.maxAttempts ?? DEFAULT_TURN_ATTEMPT_MAX_ATTEMPTS),
  );

  // Settle ANY prior still-running attempt for this actor from a strictly older leaseEpoch
  // (upholding idx_one_running_attempt_per_actor across reconnects and expired-lease takeovers).
  // Expired-lease takeovers mark prior attempts as 'interrupted' so retry/maxAttempts accounting
  // counts them identically to scheduleLeaseExpiryRecovery instead of resetting attempt counts.
  const priorRunning = cachedStmt(
    raw,
    'claimPriorRunning',
    `SELECT attempt_id FROM turn_attempts
     WHERE actor_id = ? AND status = 'running' AND lease_epoch < ?`,
  ).all(input.actorId, input.leaseEpoch) as Array<{ attempt_id: string }>;
  if (priorRunning.length > 0) {
    if (input.priorRunningStatus === 'interrupted') {
      const failureReason = input.priorFailureReason ?? 'turn_lease_expired_mid_turn';
      const recoverySource = input.priorRecoverySource ?? 'turn_lease_expired';
      const stmtInterruptTa = cachedStmt(
        raw,
        'claimInterruptTa',
        `UPDATE turn_attempts
         SET status = 'interrupted',
             failure_reason = COALESCE(failure_reason, ?),
             recovery_source = COALESCE(recovery_source, ?),
             settled_at = ?,
             updated_at = ?
         WHERE actor_id = ? AND attempt_id = ? AND status = 'running'`,
      );
      const stmtInterruptTai = cachedStmt(
        raw,
        'claimInterruptTai',
        `UPDATE turn_attempt_inbox
         SET status = 'interrupted',
             failure_reason = COALESCE(failure_reason, ?),
             updated_at = ?
         WHERE actor_id = ? AND attempt_id = ? AND status = 'running'`,
      );
      for (const r of priorRunning) {
        restoreInterruptedTakesInTx(raw, input.actorId, r.attempt_id);
        stmtInterruptTa.run(failureReason, recoverySource, input.now, input.now, input.actorId, r.attempt_id);
        stmtInterruptTai.run(failureReason, input.now, input.actorId, r.attempt_id);
        emitUndrainedClaimReceiptSyncInTx(raw, input.actorId, r.attempt_id, input.now);
      }
    } else {
      const stmtSuperTa = cachedStmt(
        raw,
        'claimSuperTa',
        `UPDATE turn_attempts SET status = 'superseded', settled_at = ?, updated_at = ?
         WHERE actor_id = ? AND attempt_id = ? AND status = 'running'`,
      );
      const stmtSuperTai = cachedStmt(
        raw,
        'claimSuperTai',
        `UPDATE turn_attempt_inbox SET status = 'superseded', updated_at = ?
         WHERE actor_id = ? AND attempt_id = ? AND status = 'running'`,
      );
      for (const r of priorRunning) {
        stmtSuperTa.run(input.now, input.now, input.actorId, r.attempt_id);
        stmtSuperTai.run(input.now, input.actorId, r.attempt_id);
        emitUndrainedClaimReceiptSyncInTx(raw, input.actorId, r.attempt_id, input.now);
      }
    }
  }

  // Distinguish explicitInboxSeqs === undefined (implicit due batch) vs explicitInboxSeqs === [] (empty claim).
  // Both modes enforce deliver_at <= now and the bounded maxBatch cap (1..256).
  // Query valid pending rows BEFORE capping at maxBatch so invalid/stale/future seqs cannot crowd out valid ones.
  // Rank across the entire eligible set (including explicit batches larger than
  // SQLite's bind limit), then restore chronological order for immutable replay.
  const explicit = input.explicitInboxSeqs?.filter((seq) => Number.isSafeInteger(seq) && seq > 0);
  const candidates = (explicit
    ? cachedStmt(
        raw,
        'claimSelectExplicitInbox',
        `SELECT ${CLAIM_COLUMNS} FROM inbox
         WHERE target_actor_id = ? AND drained_at IS NULL AND ${inboxDueSql()}
           AND seq IN (SELECT value FROM json_each(?))
         ORDER BY CASE
           WHEN ${ownerInboxSqlPredicate()} THEN 0
           WHEN read_urgency = 'interrupt' OR kind IN ('alert', 'engine_halt_alert') THEN 1
           WHEN read_urgency = 'now' THEN 2
           ELSE 3 END, seq ASC
         LIMIT ?`,
      ).all(input.actorId, input.now, JSON.stringify(explicit), maxBatch)
    : cachedStmt(
        raw,
        'claimSelectDueInbox',
        `SELECT ${CLAIM_COLUMNS} FROM inbox
         WHERE target_actor_id = ? AND drained_at IS NULL AND ${inboxDueSql()}
         ORDER BY CASE
           WHEN ${ownerInboxSqlPredicate()} THEN 0
           WHEN read_urgency = 'interrupt' OR kind IN ('alert', 'engine_halt_alert') THEN 1
           WHEN read_urgency = 'now' THEN 2
           ELSE 3 END, seq ASC
         LIMIT ?`,
      ).all(input.actorId, input.now, maxBatch)) as (ClaimedInputRoute & { task_cwd?: number })[];
  const first = candidates.find(row => row.main_chat) ?? candidates[0];
  const rows = first?.task_cwd ? [first] : candidates.filter(row => !row.task_cwd);
  for (const row of rows) delete row.task_cwd;
  rows.sort((a, b) => a.seq - b.seq);
  const claimedInboxSeqs = rows.map((row) => row.seq);

  const { priorBySeq, priorRetry } = findPriorAttemptsBySeqInDb(
    raw,
    input.actorId,
    claimedInboxSeqs,
    input.attemptId,
  );
  const seqPriorAttempts: Record<string, number> = {};
  let maxPrior = 0;
  for (const seq of claimedInboxSeqs) {
    const prior = priorBySeq.get(seq) ?? 0;
    seqPriorAttempts[String(seq)] = prior;
    if (prior > maxPrior) maxPrior = prior;
  }
  const attemptNum = maxPrior + 1;

  cachedStmt(
    raw,
    'claimInsertAttempt',
    `INSERT INTO turn_attempts (
       attempt_id, actor_id, turn_id, lease_epoch, attempt_num, max_attempts,
       status, owner_conn_id, had_progress, steps_completed,
       started_at, updated_at, release_sha, host_scope_json, remote_node_id, remote_receipt_epoch
     ) VALUES (?, ?, ?, ?, ?, ?, 'running', ?, 0, 0, ?, ?, ?, ?, ?, ?)`,
  ).run(
    input.attemptId,
    input.actorId,
    input.turnId,
    input.leaseEpoch,
    attemptNum,
    maxAttempts,
    input.ownerConnId,
    input.now,
    input.now,
    input.releaseSha?.trim() || null,
    input.hostScope ? JSON.stringify(input.hostScope) : null,
    input.remoteNodeId ?? null,
    input.remoteReceiptEpoch ?? null,
  );

  if (claimedInboxSeqs.length > 0) {
    const stmtInsInbox = cachedStmt(
      raw,
      'claimInsertInbox',
      `INSERT INTO turn_attempt_inbox (
         attempt_id, actor_id, inbox_seq, attempt_num, status, updated_at
       ) VALUES (?, ?, ?, ?, 'running', ?)`,
    );
    for (const seq of claimedInboxSeqs) {
      const nextForSeq = (priorBySeq.get(seq) ?? 0) + 1;
      stmtInsInbox.run(input.attemptId, input.actorId, seq, nextForSeq, input.now);
    }
  }

  return {
    attemptId: input.attemptId,
    claimedInboxSeqs,
    routes: rows,
    attemptNum,
    maxAttempts,
    seqPriorAttempts,
    priorRetry,
  };
}

export function getRunningTurnAttemptInDb(
  raw: DatabaseSync,
  actorId: string,
): TurnAttemptRecord | null {
  const row = cachedStmt(
    raw,
    'getRunningAttempt',
    `SELECT attempt_id, actor_id, turn_id, lease_epoch, attempt_num, max_attempts,
            status, owner_conn_id, had_progress, steps_completed,
            failure_reason, error_signature, consecutive_same_error, recovery_source, release_sha,
            started_at, settled_at, updated_at
     FROM turn_attempts
     WHERE actor_id = ? AND status = 'running'
     ORDER BY lease_epoch DESC, updated_at DESC
     LIMIT 1`,
  ).get(actorId) as TurnAttemptRow | undefined;
  if (!row) return null;
  const childRows = cachedStmt(
    raw,
    'getRunningChildren',
    `SELECT inbox_seq FROM turn_attempt_inbox
     WHERE actor_id = ? AND attempt_id = ?
     ORDER BY inbox_seq ASC`,
  ).all(row.actor_id, row.attempt_id) as Array<{ inbox_seq: number }>;
  return mapTurnAttemptRow(
    row,
    childRows.map((c) => Number(c.inbox_seq)),
  );
}

/**
 * Pre-side-effect terminal guard:
 * Asserts inside the active SQLite write transaction that the exact `(actorId, turnId, leaseEpoch)`
 * row exists in `turn_attempts` and is strictly in `status = 'running'`.
 * Rejects any post-terminal boundary/compact with a new idempotencyKey BEFORE spend, messages,
 * view entries, inbox drain, outbound, or waits can run.
 */
export function assertRunningTurnAttemptInTx(
  raw: DatabaseSync,
  actorId: string,
  turnId: string,
  leaseEpoch: number,
): { attemptId: string } {
  const row = cachedStmt(
    raw,
    'assertRunningAttempt',
    `SELECT attempt_id, status, failure_reason
     FROM turn_attempts
     WHERE actor_id = ? AND turn_id = ? AND lease_epoch = ?
     LIMIT 1`,
  ).get(actorId, turnId, leaseEpoch) as { attempt_id: string; status: TurnAttemptStatus; failure_reason: string | null } | undefined;
  if (!row) {
    const err = new Error(
      `Durable TurnAttempt missing for actor ${actorId} turn ${turnId} (epoch=${leaseEpoch})`,
    ) as Error & { code?: string; data?: unknown };
    err.code = 'TURN_NOT_OWNED';
    err.data = { actorId, turnId, leaseEpoch, reason: 'attempt_not_found' };
    throw err;
  }
  if (row.status !== 'running') {
    const err = new Error(
      `TurnAttempt ${row.attempt_id} for actor ${actorId} is already terminal (status=${row.status}); rejecting additional side effects`,
    ) as Error & { code?: string; data?: unknown };
    err.code = row.status === 'released' && chatStopScope(row.failure_reason)
      ? 'TURN_NOT_OWNED' : 'ATTEMPT_ALREADY_SETTLED';
    err.data = { actorId, turnId, leaseEpoch, attemptId: row.attempt_id, status: row.status };
    throw err;
  }
  return { attemptId: row.attempt_id };
}

/**
 * Advance or terminally settle a `running` TurnAttempt inside a boundary.commit transaction.
 * Enforces exact `(actorId, turnId, leaseEpoch)` identity and strict terminal state machine:
 * - Only `status = 'running'` attempts can transition.
 * - Already-'completed' child `turn_attempt_inbox` rows are NEVER overwritten by a later failure.
 * - Per-seq error metadata (`error_signature`, `consecutive_same_error`, `had_progress`, `failure_reason`)
 *   is stored independently per seq in `turn_attempt_inbox`.
 * - SQLite errors propagate so the entire boundary.commit transaction rolls back atomically.
 */
export function recordTurnAttemptBoundaryProgressInTx(
  raw: DatabaseSync,
  opts: {
    actorId: string;
    turnId: string;
    leaseEpoch: number;
    now: number;
    settlement?: TurnAttemptSettlementInput;
    drainedSeqs?: readonly number[];
    stepsIncrement?: number;
    hadProgress?: boolean;
    finalActorStatus?: string;
    hasFailureOutcome?: boolean;
  },
): void {
  const attemptRow = cachedStmt(
    raw,
    'progressSelectAttempt',
    `SELECT attempt_id, status, had_progress, steps_completed
     FROM turn_attempts
     WHERE actor_id = ? AND turn_id = ? AND lease_epoch = ?
     LIMIT 1`,
  ).get(opts.actorId, opts.turnId, opts.leaseEpoch) as
    | { attempt_id: string; status: TurnAttemptStatus; had_progress: number; steps_completed: number }
    | undefined;

  if (!attemptRow || attemptRow.status !== 'running') return;

  const nextHadProgress =
    Number(attemptRow.had_progress) !== 0 ||
    Boolean(opts.hadProgress) ||
    Boolean(opts.settlement?.hadProgress)
      ? 1
      : 0;
  const nextSteps =
    opts.settlement?.stepsCompleted !== undefined
      ? Math.max(Number(attemptRow.steps_completed ?? 0), Math.max(0, Math.floor(opts.settlement.stepsCompleted)))
      : Number(attemptRow.steps_completed ?? 0) + Math.max(0, Math.floor(opts.stepsIncrement ?? 0));

  if (opts.settlement) {
    assertAllowedSettlementStatus(opts.settlement.status, 'settlement.status');
    if (opts.settlement.perSeqStatus) {
      for (const [rawSeq, seqStatus] of Object.entries(opts.settlement.perSeqStatus)) {
        const seq = Number(rawSeq);
        if (!Number.isInteger(seq) || seq <= 0) continue;
        assertAllowedSettlementStatus(seqStatus, `settlement.perSeqStatus[${rawSeq}]`);
      }
    }
  }

  let nextStatus: TurnAttemptStatus | null = opts.settlement?.status ?? null;
  if (
    nextStatus === null &&
    !opts.hasFailureOutcome &&
    (opts.finalActorStatus === 'idle' || opts.finalActorStatus === 'closed') &&
    (opts.drainedSeqs?.length ?? 0) > 0
  ) {
    nextStatus = 'completed';
  }

  if (nextStatus !== null) {
    const res = cachedStmt(
      raw,
      'progressSettleAttempt',
      `UPDATE turn_attempts
       SET status = ?,
           had_progress = ?,
           steps_completed = ?,
           failure_reason = COALESCE(?, failure_reason),
           error_signature = COALESCE(?, error_signature),
           consecutive_same_error = CASE WHEN ? > 0 THEN ? ELSE consecutive_same_error END,
           recovery_source = COALESCE(?, recovery_source),
           settled_at = ?,
           updated_at = ?
       WHERE actor_id = ? AND attempt_id = ? AND status = 'running'`,
    ).run(
      nextStatus,
      nextHadProgress,
      nextSteps,
      opts.settlement?.failureReason ?? null,
      opts.settlement?.errorSignature ?? null,
      opts.settlement?.consecutiveSameErrorCount ?? 0,
      opts.settlement?.consecutiveSameErrorCount ?? 0,
      opts.settlement?.recoverySource ?? null,
      opts.now,
      opts.now,
      opts.actorId,
      attemptRow.attempt_id,
    );
    if (Number(res.changes) === 0) return;

    if (opts.settlement?.perSeqStatus) {
      const stmtPerSeq = cachedStmt(
        raw,
        'progressSettlePerSeq',
        `UPDATE turn_attempt_inbox
         SET status = ?,
             error_signature = COALESCE(?, error_signature),
             consecutive_same_error = ?,
             had_progress = ?,
             failure_reason = COALESCE(?, failure_reason),
             updated_at = ?
         WHERE actor_id = ? AND inbox_seq = ? AND attempt_id = ? AND status = 'running'`,
      );
      for (const [rawSeq, seqStatus] of Object.entries(opts.settlement.perSeqStatus)) {
        const seq = Number(rawSeq);
        if (!Number.isInteger(seq) || seq <= 0) continue;
        const seqMeta = opts.settlement.perSeqErrorMeta?.[rawSeq];
        const isSeqFail =
          seqStatus === 'failed' || seqStatus === 'interrupted' || seqStatus === 'exhausted';
        const seqErrSig = isSeqFail ? (seqMeta?.errorSignature ?? null) : null;
        const seqConsec = isSeqFail
          ? Math.max(0, Math.floor(seqMeta?.consecutiveSameErrorCount ?? 0))
          : 0;
        const seqProg =
          seqMeta?.hadProgress !== undefined
            ? seqMeta.hadProgress
              ? 1
              : 0
            : isSeqFail
              ? 0
              : nextHadProgress;
        const seqReason = isSeqFail ? (seqMeta?.failureReason ?? null) : null;
        stmtPerSeq.run(
          seqStatus,
          seqErrSig,
          seqConsec,
          seqProg,
          seqReason,
          opts.now,
          opts.actorId,
          seq,
          attemptRow.attempt_id,
        );
      }
    }

    // Only mark actually drained seqs as 'completed' (never blindly mark undrained claimed seqs 'completed').
    if (opts.drainedSeqs && opts.drainedSeqs.length > 0 && !opts.hasFailureOutcome) {
      const stmtDone = cachedStmt(
        raw,
        'progressMarkDrainedTerminal',
        `UPDATE turn_attempt_inbox
         SET status = 'completed',
             had_progress = CASE WHEN ? != 0 THEN 1 ELSE had_progress END,
             updated_at = ?
         WHERE actor_id = ? AND inbox_seq = ? AND attempt_id = ? AND status = 'running'`,
      );
      for (const seq of opts.drainedSeqs) {
        if (!Number.isInteger(seq) || seq <= 0) continue;
        stmtDone.run(nextHadProgress, opts.now, opts.actorId, seq, attemptRow.attempt_id);
      }
    }

    // Preserve any already-'completed' (or per-seq-settled) child dispositions by filtering status = 'running'.
    // Any still-running undrained seq on a 'completed' attempt transitions to 'released' (reclaimable, not 'completed').
    // When perSeqErrorMeta is present, do not bleed parent-level aggregate error metadata onto unlisted seqs.
    const remainingStatus: TurnAttemptStatus = nextStatus === 'completed' ? 'released' : nextStatus;
    const isRemainingFail =
      remainingStatus === 'failed' || remainingStatus === 'interrupted' || remainingStatus === 'exhausted';
    const hasPerSeqErrorMeta =
      opts.settlement?.perSeqErrorMeta !== undefined &&
      Object.keys(opts.settlement.perSeqErrorMeta).length > 0;
    const applyParentErrorMeta = isRemainingFail && !hasPerSeqErrorMeta;
    // Preserve the stop cause on each released delivery without assigning retry metadata.
    const userStopped = remainingStatus === 'released' && chatStopScope(opts.settlement?.failureReason) !== null;
    cachedStmt(
      raw,
      'progressSettleRemaining',
      `UPDATE turn_attempt_inbox
       SET status = ?,
           error_signature = COALESCE(?, error_signature),
           consecutive_same_error = CASE WHEN ? > 0 THEN ? ELSE consecutive_same_error END,
           had_progress = CASE WHEN ? != 0 THEN 1 ELSE had_progress END,
           failure_reason = COALESCE(?, failure_reason),
           updated_at = ?
       WHERE actor_id = ? AND attempt_id = ? AND status = 'running'`,
    ).run(
      remainingStatus,
      applyParentErrorMeta ? (opts.settlement?.errorSignature ?? null) : null,
      applyParentErrorMeta ? (opts.settlement?.consecutiveSameErrorCount ?? 0) : 0,
      applyParentErrorMeta ? (opts.settlement?.consecutiveSameErrorCount ?? 0) : 0,
      applyParentErrorMeta || !isRemainingFail ? nextHadProgress : 0,
      applyParentErrorMeta || userStopped ? (opts.settlement?.failureReason ?? null) : null,
      opts.now,
      opts.actorId,
      attemptRow.attempt_id,
    );
    emitUndrainedClaimReceiptSyncInTx(raw, opts.actorId, attemptRow.attempt_id, opts.now);
  } else {
    const res = cachedStmt(
      raw,
      'progressUpdateNonTerminal',
      `UPDATE turn_attempts
       SET had_progress = ?, steps_completed = ?, updated_at = ?
       WHERE actor_id = ? AND attempt_id = ? AND status = 'running'`,
    ).run(nextHadProgress, nextSteps, opts.now, opts.actorId, attemptRow.attempt_id);
    if (Number(res.changes) === 0) return;
    if (opts.drainedSeqs && opts.drainedSeqs.length > 0 && !opts.hasFailureOutcome) {
      const stmtDone = cachedStmt(
        raw,
        'progressMarkDrainedNonTerminal',
        `UPDATE turn_attempt_inbox SET status = 'completed', updated_at = ?
         WHERE actor_id = ? AND inbox_seq = ? AND attempt_id = ? AND status = 'running'`,
      );
      for (const seq of opts.drainedSeqs) {
        stmtDone.run(opts.now, opts.actorId, seq, attemptRow.attempt_id);
      }
    }
  }
}

export function settleRunningTurnAttemptOnReleaseInTx(
  raw: DatabaseSync,
  opts: {
    actorId: string;
    turnId?: string;
    leaseEpoch?: number;
    /** Explicit administrative sweep ONLY when caller has verified no active turn exists in scheduler. */
    administrativeNoActiveTurn?: boolean;
    now: number;
    status?: 'completed' | 'released' | 'failed' | 'interrupted';
    failureReason?: string;
  },
): number {
  const finalStatus = opts.status ?? 'released';
  let rows: Array<{ attempt_id: string; had_progress?: number | null }>;
  if (isValidExecutionIdentity(opts.turnId, opts.leaseEpoch)) {
    rows = cachedStmt(
      raw,
      'releaseSelectByIdentity',
      `SELECT attempt_id, had_progress FROM turn_attempts
       WHERE actor_id = ? AND turn_id = ? AND lease_epoch = ? AND status = 'running'`,
    ).all(opts.actorId, opts.turnId!, opts.leaseEpoch!) as Array<{ attempt_id: string; had_progress: number }>;
  } else if (opts.administrativeNoActiveTurn === true) {
    rows = cachedStmt(
      raw,
      'releaseSelectAllRunning',
      `SELECT attempt_id, had_progress FROM turn_attempts WHERE actor_id = ? AND status = 'running'`,
    ).all(opts.actorId) as Array<{ attempt_id: string; had_progress: number }>;
  } else {
    return 0;
  }
  if (rows.length === 0) return 0;
  const stmtTa = cachedStmt(
    raw,
    'releaseUpdateTa',
    `UPDATE turn_attempts
     SET status = ?,
         failure_reason = COALESCE(?, failure_reason),
         settled_at = ?,
         updated_at = ?
     WHERE actor_id = ? AND attempt_id = ? AND status = 'running'`,
  );
  const stmtTai = cachedStmt(
    raw,
    'releaseUpdateTai',
    `UPDATE turn_attempt_inbox
     SET status = ?,
         had_progress = CASE WHEN ? != 0 THEN 1 ELSE had_progress END,
         failure_reason = COALESCE(?, failure_reason),
         updated_at = ?
     WHERE actor_id = ? AND attempt_id = ? AND status = 'running'`,
  );
  const reason = opts.failureReason ?? null;
  let settled = 0;
  for (const r of rows) {
    const res = stmtTa.run(finalStatus, reason, opts.now, opts.now, opts.actorId, r.attempt_id);
    if (Number(res.changes) > 0) {
      stmtTai.run(finalStatus, Number(r.had_progress ?? 0), reason, opts.now, opts.actorId, r.attempt_id);
      emitUndrainedClaimReceiptSyncInTx(raw, opts.actorId, r.attempt_id, opts.now);
      settled += 1;
    }
  }
  return settled;
}

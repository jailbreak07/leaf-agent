import { ownerInboxSqlPredicate } from '../../../../store/src/owner-inbox.ts';

export const DEFAULT_TURN_ATTEMPT_MAX_ATTEMPTS = 3;
export const DEFAULT_TURN_ATTEMPT_INBOX_BATCH_LIMIT = 64;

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

export function assertAllowedSettlementStatus(status: unknown, field: string): void {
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
  (json_valid(payload) AND COALESCE(json_extract(payload,'$.cc'),0) IN (1,'1')) AS passive_cc,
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

export const CLAIM_COLUMNS = `${STOP_ROUTING_COLUMNS}, ${TASK_DIRECTORY_INPUT_SQL} AS task_cwd`;

export type ClaimedInputRoute = {
  seq: number;
  ref_id: string | null;
  created_at: number;
  mutation_id: string | null;
  main_chat: number;
  chat_bound?: number;
  passive_cc?: number;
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

export interface RecoverableKernelRestartRemoteAttempt {
  actorId: string;
  attemptId: string;
  leaseEpoch: number;
  receiptEpoch: number;
  startedAt: number;
  inboxSeqs: number[];
}

export interface TurnAttemptRow {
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

export function mapTurnAttemptRow(row: TurnAttemptRow, inboxSeqs: number[]): TurnAttemptRecord {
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

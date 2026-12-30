import type { StatementSync } from 'node:sqlite';
import type { KernelDb } from '../../store/db.ts';
import type { GroupCommitTx } from '../../store/group-commit.ts';
import { TIMER_INBOX_WHERE } from '../../store/schema.ts';
import type { InboxPostInput } from '../../protocol/types.ts';
import type { SoonBatches, SoonAlarm } from '../soon-batches.ts';
import type { ParsedConditionSchedule } from '../time-parser.ts';
import type { TurnScheduler, WakeupReason } from '../turn-scheduler.ts';
import type { WaitTracker } from '../wait-tracker.ts';

export const MAX_TIMEOUT_MS = 2_147_483_647;
export const DEFAULT_CONDITION_POLL_MS = 5_000;
export const DEFAULT_TIMER_ERROR_RETRY_MS = 1_000;
export const MAX_CANCELLED_INBOX_SEQS = 4096;

const NON_RETRYABLE_TIMER_ERROR_CODES = new Set<string>([
  'FAILED_PRECONDITION',
  'NOT_FOUND',
  'INVALID_ARGUMENT',
  'BAD_REQUEST',
  'PERMISSION_DENIED',
]);

export function isNonRetryableTimerError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' && NON_RETRYABLE_TIMER_ERROR_CODES.has(code);
}

export function buildCancelledInboxPayload(parsed: Record<string, unknown> | null, reason: string): string {
  const base: Record<string, unknown> = parsed ? { ...parsed } : {};
  const sched =
    base._schedule && typeof base._schedule === 'object' && !Array.isArray(base._schedule)
      ? { ...(base._schedule as Record<string, unknown>), cancelled: true }
      : undefined;
  return JSON.stringify({
    ...base,
    cancelled: true,
    cancelledReason: reason,
    ...(sched ? { _schedule: sched } : {}),
  });
}

export interface TimerSchedulerCallbacks {
  enqueueWrite: <T>(fn: (tx: GroupCommitTx) => T) => Promise<T>;
  onWorkerDelivery?: (target: string, sender: string, kind: string, refId: string | null, payload: unknown, now: number, tx: GroupCommitTx) => void;
  postInboxInTx: (msg: InboxPostInput, now: number, tx: GroupCommitTx, wakeupReason: WakeupReason) => { inboxSeq: number; syncSeq: number };
}

export interface TimerSchedulerOptions {
  idleSweepIntervalMs?: number; soonWakeupDelayMs?: number; minPeriodMs?: number; conditionPollMs?: number;
  errorRetryMs?: number;
  execdSockPath?: string | null; execdAuthToken?: string;
  hasActiveBackgroundTasks?: (actorId: string) => Promise<boolean> | boolean;
  execdBgActiveTimeoutMs?: number;
  env?: NodeJS.ProcessEnv; tracesDir?: string | null; traceRetentionMs?: number;
  discoveryShadowEvalThrottleMs?: number;
  discoveryHintEnabled?: boolean;
  logStream?: { write: (chunk: string) => unknown };
  errorLogStream?: { write: (chunk: string) => unknown };
  onBackgroundError?: (source: string, err: unknown, extra?: Record<string, unknown>) => void;
}

export interface TimerSchedulerMetrics {
  armedInboxTimers: number; armedWaitTimers: number;
  totalTimerWakeups: number; totalWaitWakeups: number; totalIdleSweeps: number; totalIdleProjectWakeups: number;
  totalBackgroundErrors: number;
  backgroundErrorCounts: Record<string, number>;
}

export type InboxSchedule = {
  kind?: string;
  everyMs?: number;
  raw?: string;
  rearmed?: boolean;
  cancelled?: boolean;
  condition?: ParsedConditionSchedule;
};

export interface InboxTimerEntry {
  timer: NodeJS.Timeout;
  targetActorId: string;
  dedupKey: string | null;
}

export type SoonTimerEntry = SoonAlarm & { timer: NodeJS.Timeout };

export interface ConditionalTimerEntry {
  timer: NodeJS.Timeout;
  satisfiedSince: number | null;
  targetActorId: string;
  condition: ParsedConditionSchedule;
  checkNow: () => void;
}

export interface DueInboxRow {
  seq: number;
  target_actor_id: string;
  sender_id: string;
  kind: string;
  ref_id: string | null;
  payload: string;
  read_urgency: string;
  dedup_key: string | null;
  console_seen_at?: number | null;
  delivered_at?: number | null;
  created_at?: number;
}

export interface TimerPreparedStatements {
  stmtUndrainedInbox: StatementSync;
  stmtUndrainedInboxBySender: StatementSync;
  stmtInboxBySeq: StatementSync;
  stmtHasNewerDedupRow: StatementSync;
  stmtDrainInboxBySeq: StatementSync;
  stmtMarkInboxDelivered: StatementSync;
  stmtCancelInboxRow: StatementSync;
  stmtClearInboxDedupBySeq: StatementSync;
  stmtUpdateInboxDeliverAndPayload: StatementSync;
  stmtMarkPeriodicInboxRearmed: StatementSync;
  stmtActorStatus: StatementSync;
  stmtSelectIssueIdExists: StatementSync;
  stmtSelectIssueForDelivery: StatementSync;
  stmtUpdateIssueOnScheduledDelivery: StatementSync;
  stmtHasDeliveredInboxSyncAction: StatementSync;
  stmtHasOwnerReplyAtOrAfter: StatementSync;
  stmtSelectOwnerRequestForInbox: StatementSync | null;
  stmtLatchIssueOwnerExposed: StatementSync;
  stmtAlignOwnerRequestCreatedAt: StatementSync;
}

export function prepareTimerStatements(db: KernelDb): TimerPreparedStatements {
  let ownerReqStmt: StatementSync | null = null;
  try {
    ownerReqStmt = db.raw.prepare(`SELECT request_num, resolved_at, resolved_reason FROM owner_requests WHERE inbox_seq = ? LIMIT 1`);
  } catch {
    ownerReqStmt = null;
  }

  return {
    stmtUndrainedInbox: db.raw.prepare(`SELECT seq, target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, dedup_key, console_seen_at, delivered_at, created_at FROM inbox WHERE ${TIMER_INBOX_WHERE} ORDER BY deliver_at ASC, seq ASC`),
    stmtUndrainedInboxBySender: db.raw.prepare(`SELECT seq, target_actor_id, payload FROM inbox WHERE sender_id = ? AND target_actor_id != ? AND drained_at IS NULL`),
    stmtInboxBySeq: db.raw.prepare(`SELECT seq, target_actor_id, sender_id, kind, ref_id, payload, read_urgency, dedup_key, drained_at, console_seen_at, delivered_at, deliver_at, created_at FROM inbox WHERE seq = ?`),
    stmtHasNewerDedupRow: db.raw.prepare(`SELECT 1 AS ok FROM inbox WHERE target_actor_id = ? AND dedup_key = ? AND sender_id = ? AND seq != ? AND drained_at IS NULL LIMIT 1`),
    stmtDrainInboxBySeq: db.raw.prepare(`UPDATE inbox SET drained_at = ? WHERE seq = ? AND drained_at IS NULL`),
    stmtMarkInboxDelivered: db.raw.prepare(`UPDATE inbox SET delivered_at = COALESCE(delivered_at, ?) WHERE seq = ?`),
    stmtCancelInboxRow: db.raw.prepare(
      `UPDATE inbox SET drained_at = COALESCE(drained_at, ?), console_seen_at = COALESCE(console_seen_at, ?), payload = ? WHERE seq = ? AND drained_at IS NULL AND delivered_at IS NULL`,
    ),
    stmtClearInboxDedupBySeq: db.raw.prepare(`UPDATE inbox SET dedup_key = NULL WHERE seq = ?`),
    stmtUpdateInboxDeliverAndPayload: db.raw.prepare(`UPDATE inbox SET deliver_at = ?, payload = ? WHERE seq = ? AND drained_at IS NULL`),
    stmtMarkPeriodicInboxRearmed: db.raw.prepare(`UPDATE inbox SET deliver_at = ?, payload = ? WHERE seq = ?`),
    stmtActorStatus: db.raw.prepare(`SELECT kind, status, parent_id FROM actors WHERE id = ?`),
    stmtSelectIssueIdExists: db.raw.prepare(`SELECT id FROM issues WHERE id = ? LIMIT 1`),
    stmtSelectIssueForDelivery: db.raw.prepare(`SELECT id, status, owner_signal, notify_at FROM issues WHERE id = ? LIMIT 1`),
    stmtUpdateIssueOnScheduledDelivery: db.raw.prepare(`UPDATE issues SET updated_at = MAX(updated_at, ?), owner_signal = ?, notify_at = ? WHERE id = ?`),
    stmtHasDeliveredInboxSyncAction: db.raw.prepare(`SELECT 1 FROM sync_actions WHERE entity_type = 'inbox' AND entity_id = ? AND op = 'upsert' AND ts >= ? LIMIT 1`),
    stmtHasOwnerReplyAtOrAfter: db.raw.prepare(
      `SELECT 1 FROM inbox
       WHERE ref_id = ?
         AND kind = 'issue_say'
         AND seq > ?
         AND created_at >= ?
         AND (LOWER(TRIM(sender_id)) IN ('user', 'owner') OR sender_id LIKE 'im:%')
       LIMIT 1`,
    ),
    stmtSelectOwnerRequestForInbox: ownerReqStmt,
    stmtLatchIssueOwnerExposed: db.raw.prepare(`UPDATE issues SET owner_exposed_at = COALESCE(owner_exposed_at, ?) WHERE id = ? AND owner_exposed_at IS NULL`),
    stmtAlignOwnerRequestCreatedAt: db.raw.prepare(`UPDATE owner_requests SET created_at = MIN(created_at, ?) WHERE inbox_seq = ? AND resolved_at IS NULL`),
  };
}

export interface TimerMutableState {
  closed: boolean;
  clockOffset: number;
  minPeriodMs: number;
  conditionPollMs: number;
  errorRetryMs: number;
  loadAvgProvider: () => [number, number, number];
  totalTimerWakeups: number;
}

export interface TimerRuntimeContext {
  readonly db: KernelDb;
  readonly scheduler: TurnScheduler;
  readonly cb: TimerSchedulerCallbacks;
  readonly waitTracker: WaitTracker;
  readonly soon: SoonBatches;
  readonly stmts: TimerPreparedStatements;
  readonly inboxTimers: Map<number, InboxTimerEntry>;
  readonly inboxDedupSeq: Map<string, Set<number>>;
  readonly cancelledInboxSeqs: Set<number>;
  readonly inFlightInboxSeqs: Map<number, number>;
  readonly soonTimers: Map<string, SoonTimerEntry>;
  readonly rechecking: Set<string>;
  readonly conditionalTimers: Map<number, ConditionalTimerEntry>;
  readonly state: TimerMutableState;
  recordError: (source: string, err: unknown, extra?: Record<string, unknown>) => void;
  cancelInboxSeq: (seq: number) => void;
  armInboxTimerInternal: (
    seq: number,
    targetActorId: string,
    deliverAt: number,
    refId: string | null,
    dedupKey: string | null,
    reason: WakeupReason,
    delayOverride?: number,
  ) => void;
  trackInFlightInbox: (seq: number) => () => void;
  onInboxFromOwner: (
    targetActorId: string,
    senderId: string,
    readUrgency: string,
    now: number,
    tx?: GroupCommitTx,
    kind?: string | null,
    payload?: unknown,
    inboxSeq?: number,
  ) => void;
}

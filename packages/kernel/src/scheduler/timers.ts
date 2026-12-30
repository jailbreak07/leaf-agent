import os from 'node:os';
import { performance } from 'node:perf_hooks';
import type { StatementSync } from 'node:sqlite';
import {
  AUTOPILOT_WRAPUP,
  isClosedIssueStatus,
  isTrustedOwnerSenderId,
  normalizeIssueId,
  normalizeOwnerSignal,
  shouldExposeIssueForInboxMessage,
} from '../../../store/src/index.ts';
import type { KernelDb } from '../store/db.ts';
import type { GroupCommitTx } from '../store/group-commit.ts';
import { deleteInboxFtsInTx } from '../store/search-index-writer.ts';
import { TIMER_INBOX_WHERE, isTerminalActorStatus, normalizeReadUrgency } from '../store/schema.ts';
import type { KernelCallerIdentity } from '../protocol/handlers/subtree-authz.ts';
import type { InboxPostInput, WaitRegisterInput } from '../protocol/types.ts';
import type { TurnScheduler, WakeupReason } from './turn-scheduler.ts';
import {
  cancelExecdActorDelegates,
  DEFAULT_EXECD_BG_ACTIVE_TIMEOUT_MS,
  queryExecdActorHasActiveBgTasks,
} from './command-executors.ts';
import { DEFAULT_IDLE_SWEEP_INTERVAL_MS } from '../config.ts';
import { closeAutopilotInTx } from './autopilot.ts';
import { IdleProjectSweeper } from './idle-sweep.ts';
import {
  isValidConditionSchedule,
  MIN_PERIODIC_INTERVAL_MS,
  nextPeriodicTime,
  parsePositiveMs,
  stepConditionCheck,
  tryParseJsonObj,
  type ParsedConditionSchedule,
} from './time-parser.ts';
import { SoonBatches, type SoonAlarm } from './soon-batches.ts';
import { WaitTracker } from './wait-tracker.ts';

export {
  computeFailureSignature, DEFAULT_CONDITION_TIMEOUT_MS, evaluateConditionClauses,
  isValidConditionSchedule, MAX_CONDITION_CLAUSES, MAX_CONDITION_TIMEOUT_MS,
  MIN_PERIODIC_INTERVAL_MS, parseDurationMs, parseWaitSpec, parseWhenSchedule,
  parseWhenTime, stepConditionCheck, validateConditionSchedule, validateWaitTargetId,
  type ConditionClause, type ConditionEvalContext, type ConditionOp,
  type ParsedConditionSchedule, type ParsedWaitSpec, type ParsedWhenSchedule,
} from './time-parser.ts';

const MAX_TIMEOUT_MS = 2_147_483_647;
const DEFAULT_CONDITION_POLL_MS = 5_000;
const DEFAULT_TIMER_ERROR_RETRY_MS = 1_000;
const NON_RETRYABLE_TIMER_ERROR_CODES = new Set<string>([
  'FAILED_PRECONDITION',
  'NOT_FOUND',
  'INVALID_ARGUMENT',
  'BAD_REQUEST',
  'PERMISSION_DENIED',
]);

function isNonRetryableTimerError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' && NON_RETRYABLE_TIMER_ERROR_CODES.has(code);
}

function buildCancelledInboxPayload(parsed: Record<string, unknown> | null, reason: string): string {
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

type InboxSchedule = { kind?: string; everyMs?: number; raw?: string; rearmed?: boolean; cancelled?: boolean };

export class TimerScheduler {
  private readonly db: KernelDb;
  private readonly scheduler: TurnScheduler;
  private readonly cb: TimerSchedulerCallbacks;
  private readonly idleSweeper: IdleProjectSweeper;
  private readonly waitTracker: WaitTracker;

  private static readonly MAX_CANCELLED_INBOX_SEQS = 4096;

  private readonly inboxTimers = new Map<number, { timer: NodeJS.Timeout; targetActorId: string; dedupKey: string | null }>();
  private readonly inboxDedupSeq = new Map<string, Set<number>>();
  private readonly cancelledInboxSeqs = new Set<number>();
  private readonly inFlightInboxSeqs = new Map<number, number>();
  private readonly soon: SoonBatches;
  private readonly soonTimers = new Map<string, SoonAlarm & { timer: NodeJS.Timeout }>();
  private clockOffset = Date.now() - performance.now();
  private readonly rechecking = new Set<string>();
  private readonly conditionalTimers = new Map<number, { timer: NodeJS.Timeout; satisfiedSince: number | null; targetActorId: string; condition: ParsedConditionSchedule; checkNow: () => void }>();
  private readonly unsubTurnRelease: () => void;
  private minPeriodMs: number;
  private conditionPollMs: number;
  private errorRetryMs: number;
  private loadAvgProvider: () => [number, number, number] = () => os.loadavg() as [number, number, number];
  private closed = false;
  private readonly errorLogStream: { write: (chunk: string) => unknown };
  private readonly onBackgroundError?: (source: string, err: unknown, extra?: Record<string, unknown>) => void;

  private totalTimerWakeups = 0;
  private totalBackgroundErrors = 0;
  private readonly backgroundErrorCounts = new Map<string, number>();

  private readonly stmtUndrainedInbox: StatementSync;
  private readonly stmtUndrainedInboxBySender: StatementSync;
  private readonly stmtInboxBySeq: StatementSync;
  private readonly stmtHasNewerDedupRow: StatementSync;
  private readonly stmtDrainInboxBySeq: StatementSync;
  private readonly stmtMarkInboxDelivered: StatementSync;
  private readonly stmtCancelInboxRow: StatementSync;
  private readonly stmtClearInboxDedupBySeq: StatementSync;
  private readonly stmtUpdateInboxDeliverAndPayload: StatementSync;
  private readonly stmtMarkPeriodicInboxRearmed: StatementSync;
  private readonly stmtActorStatus: StatementSync;
  private readonly stmtSelectIssueIdExists: StatementSync;
  private readonly stmtSelectIssueForDelivery: StatementSync;
  private readonly stmtUpdateIssueOnScheduledDelivery: StatementSync;
  private readonly stmtHasDeliveredInboxSyncAction: StatementSync;
  private readonly stmtHasOwnerReplyAtOrAfter: StatementSync;
  private readonly stmtSelectOwnerRequestForInbox: StatementSync | null;
  private readonly stmtLatchIssueOwnerExposed: StatementSync;
  private readonly stmtAlignOwnerRequestCreatedAt: StatementSync;

  constructor(db: KernelDb, scheduler: TurnScheduler, cb: TimerSchedulerCallbacks, opts: TimerSchedulerOptions = {}) {
    this.db = db;
    this.scheduler = scheduler;
    this.cb = cb;

    const env = opts.env ?? process.env;
    const envDelay = parsePositiveMs(env.LEAF_SOON_WAKEUP_MS, 0);
    if (opts.soonWakeupDelayMs !== undefined) scheduler.setSoonWakeupMs(opts.soonWakeupDelayMs);
    else if (scheduler.adaptiveSoon && envDelay) scheduler.setSoonWakeupMs(envDelay);
    this.soon = new SoonBatches(db.raw, scheduler);
    this.minPeriodMs = opts.minPeriodMs ?? parsePositiveMs(env.LEAF_MIN_PERIOD_MS, MIN_PERIODIC_INTERVAL_MS);
    this.conditionPollMs = opts.conditionPollMs ?? parsePositiveMs(env.LEAF_CONDITION_POLL_MS, DEFAULT_CONDITION_POLL_MS);
    this.errorRetryMs =
      typeof opts.errorRetryMs === 'number' && Number.isFinite(opts.errorRetryMs) && opts.errorRetryMs >= 5
        ? Math.min(Math.floor(opts.errorRetryMs), MAX_TIMEOUT_MS)
        : DEFAULT_TIMER_ERROR_RETRY_MS;
    this.errorLogStream = opts.errorLogStream ?? process.stderr;
    this.onBackgroundError = opts.onBackgroundError;

    this.stmtUndrainedInbox = db.raw.prepare(`SELECT seq, target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, dedup_key, console_seen_at, delivered_at, created_at FROM inbox WHERE ${TIMER_INBOX_WHERE} ORDER BY deliver_at ASC, seq ASC`);
    this.stmtUndrainedInboxBySender = db.raw.prepare(`SELECT seq, target_actor_id, payload FROM inbox WHERE sender_id = ? AND target_actor_id != ? AND drained_at IS NULL`);
    this.stmtInboxBySeq = db.raw.prepare(`SELECT seq, target_actor_id, sender_id, kind, ref_id, payload, read_urgency, dedup_key, drained_at, console_seen_at, delivered_at, deliver_at, created_at FROM inbox WHERE seq = ?`);
    this.stmtHasNewerDedupRow = db.raw.prepare(`SELECT 1 AS ok FROM inbox WHERE target_actor_id = ? AND dedup_key = ? AND sender_id = ? AND seq != ? AND drained_at IS NULL LIMIT 1`);
    this.stmtDrainInboxBySeq = db.raw.prepare(`UPDATE inbox SET drained_at = ? WHERE seq = ? AND drained_at IS NULL`);
    this.stmtMarkInboxDelivered = db.raw.prepare(`UPDATE inbox SET delivered_at = COALESCE(delivered_at, ?) WHERE seq = ?`);
    this.stmtCancelInboxRow = db.raw.prepare(
      `UPDATE inbox SET drained_at = COALESCE(drained_at, ?), console_seen_at = COALESCE(console_seen_at, ?), payload = ? WHERE seq = ? AND drained_at IS NULL AND delivered_at IS NULL`,
    );
    this.stmtClearInboxDedupBySeq = db.raw.prepare(`UPDATE inbox SET dedup_key = NULL WHERE seq = ?`);
    this.stmtUpdateInboxDeliverAndPayload = db.raw.prepare(`UPDATE inbox SET deliver_at = ?, payload = ? WHERE seq = ? AND drained_at IS NULL`);
    this.stmtMarkPeriodicInboxRearmed = db.raw.prepare(`UPDATE inbox SET deliver_at = ?, payload = ? WHERE seq = ?`);
    this.stmtActorStatus = db.raw.prepare(`SELECT kind, status, parent_id FROM actors WHERE id = ?`);
    this.stmtSelectIssueIdExists = db.raw.prepare(`SELECT id FROM issues WHERE id = ? LIMIT 1`);
    this.stmtSelectIssueForDelivery = db.raw.prepare(`SELECT id, status, owner_signal, notify_at FROM issues WHERE id = ? LIMIT 1`);
    this.stmtUpdateIssueOnScheduledDelivery = db.raw.prepare(`UPDATE issues SET updated_at = MAX(updated_at, ?), owner_signal = ?, notify_at = ? WHERE id = ?`);
    this.stmtHasDeliveredInboxSyncAction = db.raw.prepare(`SELECT 1 FROM sync_actions WHERE entity_type = 'inbox' AND entity_id = ? AND op = 'upsert' AND ts >= ? LIMIT 1`);
    this.stmtHasOwnerReplyAtOrAfter = db.raw.prepare(
      `SELECT 1 FROM inbox
       WHERE ref_id = ?
         AND kind = 'issue_say'
         AND seq > ?
         AND created_at >= ?
         AND (LOWER(TRIM(sender_id)) IN ('user', 'owner') OR sender_id LIKE 'im:%')
       LIMIT 1`,
    );
    let ownerReqStmt: StatementSync | null = null;
    try {
      ownerReqStmt = db.raw.prepare(`SELECT request_num, resolved_at, resolved_reason FROM owner_requests WHERE inbox_seq = ? LIMIT 1`);
    } catch {
      ownerReqStmt = null;
    }
    this.stmtSelectOwnerRequestForInbox = ownerReqStmt;
    this.stmtLatchIssueOwnerExposed = db.raw.prepare(`UPDATE issues SET owner_exposed_at = COALESCE(owner_exposed_at, ?) WHERE id = ? AND owner_exposed_at IS NULL`);
    this.stmtAlignOwnerRequestCreatedAt = db.raw.prepare(`UPDATE owner_requests SET created_at = MIN(created_at, ?) WHERE inbox_seq = ? AND resolved_at IS NULL`);

    const hasActiveBackgroundTasks =
      opts.hasActiveBackgroundTasks ??
      (typeof opts.execdSockPath === 'string' && opts.execdSockPath.trim().length > 0
        ? (actorId: string) =>
            queryExecdActorHasActiveBgTasks(
              opts.execdSockPath,
              opts.execdAuthToken,
              actorId,
              opts.execdBgActiveTimeoutMs ?? DEFAULT_EXECD_BG_ACTIVE_TIMEOUT_MS,
            )
        : undefined);

    this.waitTracker = new WaitTracker(db, scheduler, {
      enqueueWrite: cb.enqueueWrite,
      postInboxInTx: cb.postInboxInTx,
      isActorTerminal: (actorId) => this.isActorTerminal(actorId),
      onActorTerminal: (actorId) => this.onActorTerminal(actorId),
      recordError: (source, err, extra) => this.recordError(source, err, extra),
      ...(hasActiveBackgroundTasks ? { hasActiveBackgroundTasks } : {}),
    });

    const idleSweepIntervalMs = opts.idleSweepIntervalMs ?? DEFAULT_IDLE_SWEEP_INTERVAL_MS;
    this.idleSweeper = new IdleProjectSweeper(
      db, scheduler,
      {
        enqueueWrite: cb.enqueueWrite, postInboxInTx: cb.postInboxInTx,
        // Retention only reports expired holds and physical deletion. Idle
        // workers must never enter this terminal delegate teardown path.
        onActorClosed: (actorId, now, tx) => {
          this.onActorExited(actorId, 'closed', now, tx);
          if (opts.execdSockPath) {
            tx.onCommit(() => {
              void cancelExecdActorDelegates(
                opts.execdSockPath,
                opts.execdAuthToken,
                actorId,
                'actor_closed',
                4_000,
                { terminal: true },
              ).catch(() => {});
            });
          }
        },
        syncSoonWakeup: (actorId) => this.syncSoonWakeup(actorId),
        canFlushSoon: (actorId, now) => this.soon.canDrain(actorId, now),
        onError: (source, err) => this.recordError(source, err),
      },
      idleSweepIntervalMs,
      {
        ...(opts.env ? { env: opts.env } : {}),
        ...(opts.tracesDir !== undefined ? { tracesDir: opts.tracesDir } : {}),
        ...(opts.traceRetentionMs !== undefined ? { traceRetentionMs: opts.traceRetentionMs } : {}),
      },
      {
        ...(opts.logStream ? { logStream: opts.logStream } : {}),
        ...(opts.discoveryShadowEvalThrottleMs !== undefined
          ? { discoveryShadowEvalThrottleMs: opts.discoveryShadowEvalThrottleMs }
          : {}),
        ...(opts.discoveryHintEnabled !== undefined
          ? { discoveryHintEnabled: opts.discoveryHintEnabled }
          : {}),
      },
    );
    this.unsubTurnRelease = scheduler.onTurnReleased((actorId, now) => {
      const row = this.stmtActorStatus.get(actorId) as { kind: string; status: string } | undefined;
      if (row?.kind === 'worker') {
        this.idleSweeper.onWorkerTurnReleased(actorId, now);
      } else if (row?.kind === 'root') {
        this.idleSweeper.onRootTurnReleased(actorId, now);
      }
      this.recheckAfterRelease(actorId);
      this.waitTracker.maybeFireIdleWorkerWaits(actorId, now);
    });
  }

  /** Rehydrate persistent timers, waits, periodic commands, and start idle sweep. Called on KernelServer.start(). */
  start(): void {
    this.closed = false;
    const now = Date.now();
    this.waitTracker.start(now);
    this.hydrateInboxTimers(now);
    this.idleSweeper.start();
  }

  close(): void {
    this.closed = true;
    this.unsubTurnRelease();
    this.idleSweeper.close();
    for (const entry of this.inboxTimers.values()) clearTimeout(entry.timer);
    this.inboxTimers.clear();
    this.inboxDedupSeq.clear();
    this.cancelledInboxSeqs.clear();
    this.inFlightInboxSeqs.clear();
    for (const s of this.soonTimers.values()) clearTimeout(s.timer);
    this.soonTimers.clear();
    for (const c of this.conditionalTimers.values()) clearTimeout(c.timer);
    this.conditionalTimers.clear();
    this.waitTracker.close();
  }

  setSoonWakeupDelayMs(ms: number): void {
    this.scheduler.setSoonWakeupMs(ms);
    for (const actorId of this.soonTimers.keys()) this.recheckSoon(actorId);
  }
  setMinPeriodMs(ms: number): void { this.minPeriodMs = Math.max(1, Math.floor(ms)); }
  getMinPeriodMs(): number { return this.minPeriodMs; }
  setConditionPollMs(ms: number): void { this.conditionPollMs = Math.max(5, Math.floor(ms)); }
  setErrorRetryMs(ms: number): void {
    if (Number.isFinite(ms) && ms >= 5) {
      this.errorRetryMs = Math.min(Math.floor(ms), MAX_TIMEOUT_MS);
    }
  }
  setLoadAvgProvider(fn: () => [number, number, number]): void { this.loadAvgProvider = fn; }

  // Decide and mark the exact deliveries in the same transaction. Never
  // publish an alarm or a wakeup from a rolled-back group-commit operation.
  reconcileSoonInTx(actorId: string, now: number, tx?: GroupCommitTx, alarm?: SoonAlarm): void {
    if (this.closed || actorId === 'user') return;
    const current = this.soonTimers.get(actorId);
    if (alarm && current !== alarm) return;
    if (this.isActorTerminal(actorId)) {
      this.soon.closeInTx(actorId);
      if (tx) tx.onCommit(() => this.cancelSoonWakeup(actorId));
      else this.cancelSoonWakeup(actorId);
      return;
    }
    const ready = this.soon.checkInTx(actorId, now, current, !!alarm);
    const committed = () => {
      if (this.closed) return;
      const delivery = ready ?? current?.retryWakeup;
      try {
        this.syncSoonWakeup(actorId, alarm);
        if (!delivery || !this.scheduler.hasPendingInbox(actorId, now)) return;
        const { seq: inboxSeq, ref_id: refId } = delivery;
        if (!alarm) {
          this.scheduler.notifyInboxEnqueued(actorId, { inboxSeq, refId, now, reason: 'inbox' });
        } else if (this.scheduler.notifyExternalWakeup(actorId, { inboxSeq, refId, now, reason: 'timer', requirePendingInbox: true })) {
          this.totalTimerWakeups += 1;
        }
      } catch (err) {
        // The transaction already committed. Retry notification against
        // the current queue without depending on the row still being unmarked.
        this.recordError('soon_wakeup', err, { actorId });
        const pending = this.soonTimers.get(actorId) ?? current;
        this.armSoonTimer(actorId, {
          epoch: null, fireAt: now, inboxSeq: delivery?.seq ?? 0, refId: delivery?.ref_id ?? null, ...pending,
          delay: this.errorRetryMs, retryWakeup: delivery,
        });
      }
    };
    if (tx) tx.onCommit(committed);
    else committed();
  }

  // A turn can settle at a boundary before its lease is released. Recheck
  // after both events and let an already queued idle sweep carry its hint.
  recheckAfterRelease(actorId: string): void {
    if (this.closed || !this.scheduler.adaptiveSoon || !this.soonTimers.size) return;
    const parent = this.stmtActorStatus.get(actorId)?.parent_id;
    for (const target of [actorId, parent]) {
      if (typeof target !== 'string' || !this.soonTimers.get(target)?.budget || this.rechecking.has(target)) continue;
      this.rechecking.add(target);
      queueMicrotask(() => {
        this.rechecking.delete(target);
        if (!this.closed && this.soonTimers.get(target)?.budget) this.recheckSoon(target);
      });
    }
  }

  // Some platforms pause Node timers during suspend. A gap on the
  // next request prompts a check against uptime, never a wall-clock flush.
  checkSoonAfterClockChange(monotonicNow: number): void {
    if (!this.soonTimers.size || !this.scheduler.adaptiveSoon) return;
    const offset = Date.now() - monotonicNow;
    if (Math.abs(offset - this.clockOffset) < 1000) return;
    this.clockOffset = offset;
    for (const [actorId, alarm] of this.soonTimers) {
      if (alarm.budget) this.recheckSoon(actorId, alarm);
    }
  }

  private recheckSoon(actorId: string, alarm?: SoonAlarm): void {
    void this.cb.enqueueWrite(tx => this.reconcileSoonInTx(actorId, Date.now(), tx, alarm)).catch(err => {
      this.recordError('soon_wakeup', err, { actorId });
      const current = this.soonTimers.get(actorId);
      if (!this.closed && current && (!alarm || current === alarm)) {
        this.armSoonTimer(actorId, { ...current, delay: this.errorRetryMs });
      }
    });
  }

  syncSoonWakeup(actorId: string, fired?: SoonAlarm): void {
    if (this.closed) return;
    const existing = this.soonTimers.get(actorId);
    const next = this.soon.nextAlarm(actorId, Date.now(), existing);
    if (!next || this.isActorTerminal(actorId)) return this.cancelSoonWakeup(actorId);
    if (existing !== fired && existing?.epoch === next.epoch && existing.fireAt === next.fireAt &&
        existing.inboxSeq === next.inboxSeq && next.delay > 0) return;
    this.armSoonTimer(actorId, next);
  }

  private armSoonTimer(actorId: string, alarm: SoonAlarm): void {
    this.cancelSoonWakeup(actorId);
    const delay = Math.min(Math.max(0, Math.ceil(alarm.delay)), MAX_TIMEOUT_MS);
    const timer = setTimeout(() => {
      const current = this.soonTimers.get(actorId);
      if (this.closed || current?.timer !== timer) return;
      this.recheckSoon(actorId, current);
    }, delay);
    timer.unref();
    this.soonTimers.set(actorId, { ...alarm, timer });
  }

  cancelSoonWakeup(targetActorId: string): void {
    const existing = this.soonTimers.get(targetActorId);
    if (existing) { clearTimeout(existing.timer); this.soonTimers.delete(targetActorId); }
  }

  private recordError(source: string, err: unknown, extra?: Record<string, unknown>): void {
    this.totalBackgroundErrors += 1;
    this.backgroundErrorCounts.set(source, (this.backgroundErrorCounts.get(source) ?? 0) + 1);
    const message = err instanceof Error ? err.message : String(err);
    try {
      this.errorLogStream.write(`${JSON.stringify({ event: 'kernel.timer.error', source, ts: Date.now(), message, ...(extra ?? {}) })}\n`);
    } catch { /* never crash kernel on stderr write error */ }
    this.onBackgroundError?.(`timer.${source}`, err, extra);
  }

  private isActorTerminal(actorId: string): boolean {
    const actor = this.stmtActorStatus.get(actorId) as { status: string } | undefined;
    return Boolean(actor && isTerminalActorStatus(actor.status));
  }

  private isRootOrProjectPeriodicTarget(targetActorId: string, sched: InboxSchedule | undefined): boolean {
    if (sched?.kind !== 'periodic') return false;
    const target = this.stmtActorStatus.get(targetActorId) as { kind?: string } | undefined;
    return targetActorId === 'root' || target?.kind === 'root' || target?.kind === 'project';
  }

  private isPeriodicSenderTerminal(
    row: { sender_id: string; target_actor_id: string },
    sched: InboxSchedule | undefined,
  ): boolean {
    if (sched?.kind !== 'periodic') return false;
    const senderId = typeof row.sender_id === 'string' ? row.sender_id.trim() : '';
    if (!senderId || senderId === row.target_actor_id) return false;
    const sender = this.stmtActorStatus.get(senderId) as { status?: string } | undefined;
    if (!sender?.status || !isTerminalActorStatus(sender.status)) return false;
    // Preserve root/project periodic timers when a worker exits cleanly ('exited'),
    // while forcefully killed/closed senders still cancel their periodic timers.
    if (sender.status === 'exited' && this.isRootOrProjectPeriodicTarget(row.target_actor_id, sched)) {
      return false;
    }
    return true;
  }

  private cancelPeriodicSenderTerminalAsync(
    seq: number,
    targetActorId: string,
    parsed: Record<string, unknown> | null,
    now: number,
  ): void {
    if (this.closed) return;
    const cancelledPayload = buildCancelledInboxPayload(parsed, 'sender_terminal');
    void this.cb
      .enqueueWrite(() => {
        if (this.closed) return;
        const res = this.stmtCancelInboxRow.run(now, now, cancelledPayload, seq);
        if (Number(res.changes) === 0) {
          this.stmtUpdateInboxDeliverAndPayload.run(now, cancelledPayload, seq);
          this.stmtDrainInboxBySeq.run(now, seq);
        }
        deleteInboxFtsInTx(this.db.raw, seq);
      })
      .catch((err) => this.recordError('cancel_terminal_sender_periodic_inbox', err, { seq, targetActorId }));
  }

  private cancelPeriodicTimersByTerminalSenderInTx(
    senderId: string,
    exitStatus: string,
    now: number,
    tx: GroupCommitTx,
  ): void {
    const rows = this.stmtUndrainedInboxBySender.all(senderId, senderId) as Array<{
      seq: number;
      target_actor_id: string;
      payload: string;
    }>;
    const cancelledSeqs: number[] = [];
    for (const row of rows) {
      const parsed = tryParseJsonObj(row.payload);
      const sched = parsed?._schedule as InboxSchedule | undefined;
      if (sched?.kind !== 'periodic' || parsed?.cancelled === true || sched?.cancelled === true) {
        continue;
      }
      if (exitStatus === 'exited' && this.isRootOrProjectPeriodicTarget(row.target_actor_id, sched)) {
        continue;
      }
      const seq = Number(row.seq);
      const cancelledPayload = buildCancelledInboxPayload(parsed, 'sender_terminal');
      const res = this.stmtCancelInboxRow.run(now, now, cancelledPayload, seq);
      if (Number(res.changes) === 0) {
        this.stmtUpdateInboxDeliverAndPayload.run(now, cancelledPayload, seq);
        this.stmtDrainInboxBySeq.run(now, seq);
      }
      deleteInboxFtsInTx(this.db.raw, seq);
      cancelledSeqs.push(seq);
    }
    if (cancelledSeqs.length > 0) {
      tx.onCommit(() => {
        for (const seq of cancelledSeqs) {
          this.cancelInboxSeq(seq);
        }
      });
    }
  }

  private isReferencedIssueClosed(refId: string | null, allowDone = false): boolean {
    const rawRef = typeof refId === 'string' && refId.trim() ? refId.trim() : null;
    if (!rawRef) return false;
    const candidateRef = /^i\d+$/i.test(rawRef) ? rawRef.toUpperCase() : rawRef;
    const issueRow = this.stmtSelectIssueForDelivery.get(candidateRef) as { id: string; status: string } | undefined;
    if (!issueRow || !isClosedIssueStatus(issueRow.status)) return false;
    if (allowDone && issueRow.status === 'done') return false;
    return true;
  }

  private deliveryIssueClosed(
    row: { kind: string; ref_id: string | null; target_actor_id?: string },
    payload: Record<string, unknown> | null,
  ): boolean {
    const sched = payload?._schedule as InboxSchedule | undefined;
    const allowDone = Boolean(
      row.target_actor_id && this.isRootOrProjectPeriodicTarget(row.target_actor_id, sched),
    );
    if (this.isReferencedIssueClosed(row.ref_id, allowDone)) return true;
    if (row.kind.trim().toLowerCase() !== 'delegate' || !Array.isArray(payload?.issueIds)) return false;
    return payload.issueIds.some(raw => {
      const id = normalizeIssueId(raw);
      const issue = id && this.stmtSelectIssueForDelivery.get(id);
      return !issue || isClosedIssueStatus(String(issue.status));
    });
  }

  isInboxRowAlreadyDelivered(
    row: {
      seq: number;
      drained_at?: number | null;
      console_seen_at?: number | null;
      delivered_at?: number | null;
      created_at?: number;
    },
    deliverAt: number,
    parsed: Record<string, unknown> | null,
    sched = parsed?._schedule as InboxSchedule | undefined,
  ): boolean {
    if (row.delivered_at !== null && row.delivered_at !== undefined) {
      return true;
    }
    if (row.created_at !== undefined && deliverAt <= Number(row.created_at) && sched?.kind !== 'conditional') {
      return true;
    }
    if (
      row.console_seen_at !== null &&
      row.console_seen_at !== undefined &&
      Number(row.console_seen_at) >= deliverAt
    ) {
      return true;
    }
    if (sched?.kind === 'periodic' && sched.rearmed === true) {
      return true;
    }
    if (
      sched?.kind === 'conditional' &&
      (parsed?.conditionSatisfiedAt !== undefined || parsed?.timedOut === true)
    ) {
      return true;
    }
    const seq = Number(row.seq);
    if (this.stmtSelectOwnerRequestForInbox) {
      try {
        const reqRow = this.stmtSelectOwnerRequestForInbox.get(seq) as
          | { resolved_at: number | null; resolved_reason: string | null }
          | undefined;
        if (
          reqRow &&
          reqRow.resolved_at !== null &&
          reqRow.resolved_at !== undefined &&
          reqRow.resolved_reason !== 'issue_closed'
        ) {
          return true;
        }
      } catch {
        // ignore on minimal fixtures
      }
    }
    if (Boolean(this.stmtHasDeliveredInboxSyncAction.get(String(seq), deliverAt))) {
      return true;
    }
    return false;
  }

  private cancelClosedIssueInboxRowAsync(
    seq: number,
    targetActorId: string,
    parsed: Record<string, unknown> | null,
    now: number,
  ): void {
    if (this.closed) return;
    const cancelledPayload = buildCancelledInboxPayload(parsed, 'issue_closed');
    void this.cb
      .enqueueWrite(() => {
        if (!this.closed) {
          const res = this.stmtCancelInboxRow.run(now, now, cancelledPayload, seq);
          if (Number(res.changes) > 0) deleteInboxFtsInTx(this.db.raw, seq);
        }
      })
      .catch((err) => this.recordError('cancel_closed_issue_inbox', err, { seq, targetActorId }));
  }

  private drainTerminalInboxRowAsync(seq: number, targetActorId: string, now: number): void {
    if (this.closed) return;
    void this.cb
      .enqueueWrite(() => { if (!this.closed) this.stmtDrainInboxBySeq.run(now, seq); })
      .catch((err) => this.recordError('drain_terminal_inbox', err, { seq, targetActorId }));
  }

  private wakeTargetForInboxRow(
    row: { target_actor_id: string; ref_id: string | null; read_urgency: string; created_at?: number },
    seq: number,
    deliverAt: number,
    fireNow: number,
    reason: WakeupReason,
  ): void {
    if (this.isActorTerminal(row.target_actor_id)) return;
    if (row.read_urgency === 'next') return;
    if (row.read_urgency === 'soon') {
      this.syncSoonWakeup(row.target_actor_id);
      return;
    }
    if (this.scheduler.notifyExternalWakeup(row.target_actor_id, {
      reason, refId: row.ref_id, inboxSeq: seq, now: fireNow,
    })) {
      this.totalTimerWakeups += 1;
    }
  }

  // Both immediate posts and timer firings own their occurrence in the current
  // write transaction. Move the dedup key and persist the successor before any
  // reader can consume the delivery. Only the new timer is armed on commit.
  rearmPeriodicInboxInTx(
    row: {
      seq: number; target_actor_id: string; sender_id: string; kind: string;
      ref_id: string | null; read_urgency: string; dedup_key: string | null;
    },
    payload: Record<string, unknown>,
    deliverAt: number,
    now: number,
    tx: GroupCommitTx,
    // A queued firing already checked both actors in this same transaction.
    stopped = this.deliveryIssueClosed(row, payload) || this.isActorTerminal(row.target_actor_id) ||
      this.isPeriodicSenderTerminal(row, payload._schedule as InboxSchedule),
  ): boolean {
    const sched = payload._schedule as InboxSchedule | undefined;
    if (sched?.kind !== 'periodic' || sched.rearmed || sched.cancelled || payload.cancelled === true) return false;
    const everyMs = typeof sched.everyMs === 'number' && Number.isFinite(sched.everyMs)
      ? Math.floor(sched.everyMs) : 0;
    const marked = JSON.stringify({ ...payload, _schedule: { ...sched, rearmed: true } });
    if (everyMs < this.minPeriodMs || stopped) {
      this.stmtMarkPeriodicInboxRearmed.run(deliverAt, marked, row.seq);
      return false;
    }
    if (row.dedup_key) {
      if (this.stmtHasNewerDedupRow.get(row.target_actor_id, row.dedup_key, row.sender_id, row.seq)) return false;
      this.stmtClearInboxDedupBySeq.run(row.seq);
    }
    const next = nextPeriodicTime(deliverAt, now, everyMs, sched.raw);
    // The original post was lease-checked. Later occurrences are scheduler
    // writes and must not claim the creating turn's now-expired identity.
    const nextPayload: Record<string, unknown> = { ...payload, _schedule: { ...sched, everyMs } };
    delete nextPayload.turnId;
    this.stmtMarkPeriodicInboxRearmed.run(deliverAt, marked, row.seq);
    this.cb.postInboxInTx({
      targetActorId: row.target_actor_id, senderId: row.sender_id, kind: row.kind,
      refId: row.ref_id, payload: nextPayload,
      readUrgency: normalizeReadUrgency(row.read_urgency), deliverAt: next, dedupKey: row.dedup_key,
    }, now, tx, 'timer');
    return true;
  }

  private deliverDueInboxRow(
    row: {
      seq: number; target_actor_id: string; sender_id: string; kind: string;
      ref_id: string | null; payload: string; read_urgency: string;
      dedup_key: string | null; console_seen_at?: number | null;
      delivered_at?: number | null; created_at?: number;
    },
    deliverAt: number,
    fireNow: number,
    reason: WakeupReason,
  ): void {
    const seq = Number(row.seq);
    if (this.cancelledInboxSeqs.has(seq)) {
      this.cancelledInboxSeqs.delete(seq);
      return;
    }
    if (this.isActorTerminal(row.target_actor_id)) {
      this.drainTerminalInboxRowAsync(seq, row.target_actor_id, fireNow);
      return;
    }
    const parsed = tryParseJsonObj(row.payload);
    const sched = parsed?._schedule as InboxSchedule | undefined;
    if (parsed?.cancelled === true || sched?.cancelled === true) {
      return;
    }
    if (this.isPeriodicSenderTerminal(row, sched)) {
      this.cancelPeriodicSenderTerminalAsync(seq, row.target_actor_id, parsed, fireNow);
      return;
    }
    const isFutureScheduledRow = row.created_at !== undefined && deliverAt > Number(row.created_at);
    const hasDeliveredAt = row.delivered_at !== null && row.delivered_at !== undefined;
    const alreadyDelivered = this.isInboxRowAlreadyDelivered(row, deliverAt, parsed, sched);
    const needsConditionalTimeout = Boolean(
      !alreadyDelivered &&
        sched?.kind === 'conditional' &&
        parsed?.timedOut !== true &&
        parsed?.conditionSatisfiedAt === undefined,
    );
    if (
      !alreadyDelivered &&
      (isFutureScheduledRow || needsConditionalTimeout) &&
      this.deliveryIssueClosed(row, parsed)
    ) {
      this.cancelClosedIssueInboxRowAsync(seq, row.target_actor_id, parsed, fireNow);
      return;
    }
    // defense-in-depth: never rearm periodic schedules below minPeriodMs (blocks legacy/direct-DB 1ms loops).
    const needsPeriodicRearm =
      sched?.kind === 'periodic' &&
      typeof sched.everyMs === 'number' &&
      Number.isFinite(sched.everyMs) &&
      sched.everyMs >= this.minPeriodMs &&
      !sched.rearmed && !sched.cancelled;
    // Hydration wakes actors for undrained mail, but delivery already
    // settled the waits that existed then. Replaying it can steal a new
    // wait and overwrite the original hint on an old completion report.
    const needsWaitNotify = !alreadyDelivered && this.waitTracker.hasMatchingInboxWait(
      row.target_actor_id, row.sender_id, row.read_urgency, row.kind, parsed ?? row.payload,
    );
    const existingIssueRef = this.resolveExposureIssueRefForRow(row, parsed);
    const needsExposureLatch = Boolean(
      !hasDeliveredAt &&
        existingIssueRef !== null &&
        (row.created_at === undefined || deliverAt >= Number(row.created_at)),
    );
    const needsScheduledSyncDelivery =
      !hasDeliveredAt && this.shouldEmitScheduledSyncDelivery(row, deliverAt, parsed);
    const needsDeliveredStamp = Boolean(!hasDeliveredAt && isFutureScheduledRow);
    if (
      needsPeriodicRearm ||
      needsConditionalTimeout ||
      needsWaitNotify ||
      needsExposureLatch ||
      needsScheduledSyncDelivery ||
      needsDeliveredStamp
    ) {
      const releaseInFlight = this.trackInFlightInbox(seq);
      void this.cb
        .enqueueWrite((tx) => {
          if (this.closed) return false;
          if (this.cancelledInboxSeqs.has(seq)) {
            return false;
          }
          if (this.isActorTerminal(row.target_actor_id)) {
            this.stmtDrainInboxBySeq.run(fireNow, seq);
            return false;
          }
          const fresh = this.stmtInboxBySeq.get(seq) as
            | {
                payload: string;
                drained_at: number | null;
                console_seen_at: number | null;
                delivered_at: number | null;
                deliver_at: number;
                dedup_key: string | null;
              }
            | undefined;
          if (!fresh || (fresh.drained_at !== null && Number(fresh.drained_at) < deliverAt)) {
            return false;
          }
          if (Number(fresh.deliver_at) !== deliverAt) {
            return false;
          }
          const freshParsed = tryParseJsonObj(fresh.payload);
          const freshSched = freshParsed?._schedule as InboxSchedule | undefined;
          if (freshParsed?.cancelled === true || freshSched?.cancelled === true) {
            return false;
          }
          if (this.isPeriodicSenderTerminal(row, freshSched ?? sched)) {
            const cancelledPayload = buildCancelledInboxPayload(freshParsed ?? parsed, 'sender_terminal');
            const res = this.stmtCancelInboxRow.run(fireNow, fireNow, cancelledPayload, seq);
            if (Number(res.changes) === 0) {
              this.stmtMarkPeriodicInboxRearmed.run(deliverAt, cancelledPayload, seq);
              this.stmtDrainInboxBySeq.run(fireNow, seq);
            }
            deleteInboxFtsInTx(this.db.raw, seq);
            return false;
          }
          const freshHasDeliveredAt = fresh.delivered_at !== null && fresh.delivered_at !== undefined;
          const freshAlreadyDelivered = this.isInboxRowAlreadyDelivered(
            {
              ...row,
              drained_at: fresh.drained_at,
              console_seen_at: fresh.console_seen_at,
              delivered_at: fresh.delivered_at,
            },
            deliverAt,
            freshParsed ?? parsed,
            freshSched ?? sched,
          );
          const issueClosedNow = this.deliveryIssueClosed(row, freshParsed ?? parsed);
          if (issueClosedNow && !freshAlreadyDelivered && (isFutureScheduledRow || needsConditionalTimeout)) {
            const res = this.stmtCancelInboxRow.run(
              fireNow,
              fireNow,
              buildCancelledInboxPayload(freshParsed ?? parsed, 'issue_closed'),
              seq,
            );
            if (Number(res.changes) > 0) deleteInboxFtsInTx(this.db.raw, seq);
            return false;
          }
          if (needsConditionalTimeout && !freshAlreadyDelivered) {
            if (fresh.drained_at !== null) return false;
            if (freshParsed && freshParsed.timedOut !== true && freshParsed.conditionSatisfiedAt === undefined) {
              freshParsed.timedOut = true;
              const upd = this.stmtUpdateInboxDeliverAndPayload.run(deliverAt, JSON.stringify(freshParsed), seq);
              if (Number(upd.changes) === 0) return false;
            }
          }
          if (needsPeriodicRearm) {
            if (freshSched?.rearmed) {
              return fresh.drained_at === null;
            }
            if (row.dedup_key && fresh.dedup_key !== row.dedup_key) return false;
            const payload = freshParsed ?? parsed;
            if (!payload || !this.rearmPeriodicInboxInTx(row, payload, deliverAt, fireNow, tx, issueClosedNow)) return false;
          } else if (fresh.drained_at !== null) {
            return false;
          }
          if (!issueClosedNow && !freshHasDeliveredAt && row.read_urgency !== 'next' && !(freshParsed ?? parsed)?.cc) {
            this.cb.onWorkerDelivery?.(row.target_actor_id, row.sender_id, row.kind, row.ref_id, freshParsed ?? parsed, fireNow, tx);
          }
          if (!freshAlreadyDelivered) {
            this.onInboxFromOwner(
              row.target_actor_id,
              row.sender_id,
              row.read_urgency,
              fireNow,
              tx,
              row.kind,
              freshParsed ?? parsed ?? fresh.payload,
              seq,
            );
          }
          if (issueClosedNow && freshAlreadyDelivered && !freshHasDeliveredAt) {
            this.stmtMarkInboxDelivered.run(deliverAt, seq);
          }
          if (!issueClosedNow && !freshHasDeliveredAt && needsExposureLatch && existingIssueRef) {
            this.stmtLatchIssueOwnerExposed.run(fireNow, existingIssueRef);
          }
          if (!issueClosedNow && !freshHasDeliveredAt && needsScheduledSyncDelivery) {
            this.emitScheduledDeliverySyncInTx(
              {
                ...row,
                drained_at: fresh.drained_at,
                console_seen_at: fresh.console_seen_at,
                delivered_at: fresh.delivered_at,
              },
              seq,
              deliverAt,
              fireNow,
              freshParsed ?? parsed,
              existingIssueRef,
            );
          } else if (!issueClosedNow && !freshHasDeliveredAt && (isFutureScheduledRow || needsConditionalTimeout)) {
            this.stmtMarkInboxDelivered.run(fireNow, seq);
          }
          if (row.sender_id === 'harness' && fresh.dedup_key === AUTOPILOT_WRAPUP && !freshHasDeliveredAt) {
            closeAutopilotInTx(this.db.raw, fireNow, deliverAt);
          }
          if (fresh.drained_at === null && row.read_urgency === 'soon') {
            this.reconcileSoonInTx(row.target_actor_id, fireNow, tx);
            return false;
          }
          return fresh.drained_at === null;
        })
        .then((shouldWake) => {
          if (shouldWake && !this.closed && !this.cancelledInboxSeqs.has(seq)) {
            this.wakeTargetForInboxRow(row, seq, deliverAt, fireNow, reason);
          }
        })
        .catch((err) => {
          const errSource = needsConditionalTimeout
            ? 'conditional_inbox_fire'
            : needsPeriodicRearm
              ? 'periodic_rearm'
              : 'deliver_inbox_wait';
          this.recordError(errSource, err, { seq, targetActorId: row.target_actor_id });
          if (!this.closed && !this.cancelledInboxSeqs.has(seq) && !isNonRetryableTimerError(err)) {
            this.armInboxTimerInternal(seq, row.target_actor_id, deliverAt, row.ref_id, row.dedup_key, reason, this.errorRetryMs);
          }
        })
        .finally(releaseInFlight);
      return;
    }
    const fresh = this.stmtInboxBySeq.get(seq) as { drained_at: number | null } | undefined;
    if (fresh && fresh.drained_at === null) {
      this.wakeTargetForInboxRow(row, seq, deliverAt, fireNow, reason);
    }
  }

  private removeInboxDedupEntry(targetActorId: string, dedupKey: string | null, seq: number): void {
    if (!dedupKey) return;
    const mapKey = `${targetActorId}\0${dedupKey}`;
    const set = this.inboxDedupSeq.get(mapKey);
    if (!set) return;
    set.delete(seq);
    if (set.size === 0) this.inboxDedupSeq.delete(mapKey);
  }

  private onActorTerminal(actorId: string): void {
    this.cancelSoonWakeup(actorId);
    const now = Date.now();
    for (const [seq, entry] of [...this.inboxTimers.entries()]) {
      if (entry.targetActorId === actorId) {
        clearTimeout(entry.timer);
        this.inboxTimers.delete(seq);
        this.removeInboxDedupEntry(actorId, entry.dedupKey, seq);
        this.drainTerminalInboxRowAsync(seq, actorId, now);
      }
    }
    const actorDedupPrefix = `${actorId}\0`;
    for (const [mapKey, set] of [...this.inboxDedupSeq.entries()]) {
      if (!mapKey.startsWith(actorDedupPrefix)) continue;
      for (const seq of [...set]) {
        if (!this.conditionalTimers.has(seq) && !this.inboxTimers.has(seq)) {
          set.delete(seq);
        }
      }
      if (set.size === 0) this.inboxDedupSeq.delete(mapKey);
    }
    for (const entry of [...this.conditionalTimers.values()]) {
      if (
        entry.targetActorId === actorId ||
        entry.condition.clauses.some((c) => c.kind === 'agent_idle' && c.actorId === actorId)
      ) {
        clearTimeout(entry.timer);
        entry.checkNow();
      }
    }
  }

  armConditionalInboxTimer(
    seq: number,
    targetActorId: string,
    condition: ParsedConditionSchedule,
    refId: string | null,
    dedupKey: string | null,
  ): void {
    if (this.closed) return;
    this.cancelledInboxSeqs.delete(seq);
    if (this.isActorTerminal(targetActorId)) {
      this.drainTerminalInboxRowAsync(seq, targetActorId, Date.now());
      return;
    }
    const prev = this.conditionalTimers.get(seq);
    if (prev) { clearTimeout(prev.timer); this.conditionalTimers.delete(seq); }
    const dedupMapKey = dedupKey ? `${targetActorId}\0${dedupKey}` : null;
    const trackDedup = () => {
      if (!dedupMapKey) return;
      let set = this.inboxDedupSeq.get(dedupMapKey);
      if (!set) {
        set = new Set<number>();
        this.inboxDedupSeq.set(dedupMapKey, set);
      }
      set.add(seq);
    };
    const clearDedup = () => {
      if (!dedupMapKey) return;
      const set = this.inboxDedupSeq.get(dedupMapKey);
      if (!set) return;
      set.delete(seq);
      if (set.size === 0) this.inboxDedupSeq.delete(dedupMapKey);
    };
    trackDedup();
    const runCheck = () => {
      if (this.closed) { this.conditionalTimers.delete(seq); return; }
      if (this.cancelledInboxSeqs.has(seq)) {
        this.cancelledInboxSeqs.delete(seq);
        this.conditionalTimers.delete(seq);
        clearDedup();
        return;
      }
      let row:
        | {
            seq: number; target_actor_id: string; sender_id: string; kind: string;
            ref_id: string | null; payload: string; read_urgency: string;
            drained_at: number | null; console_seen_at?: number | null;
            delivered_at?: number | null; deliver_at: number; created_at?: number;
          }
        | undefined;
      let fireNow: number;
      let step: ReturnType<typeof stepConditionCheck>;
      try {
        row = this.stmtInboxBySeq.get(seq) as typeof row;
        if (!row || row.drained_at !== null) { this.conditionalTimers.delete(seq); clearDedup(); return; }
        const parsedRow = tryParseJsonObj(row.payload);
        const rowSched = parsedRow?._schedule as InboxSchedule | undefined;
        if (
          parsedRow?.cancelled === true ||
          rowSched?.cancelled === true ||
          this.isInboxRowAlreadyDelivered(row, Number(row.deliver_at), parsedRow, rowSched)
        ) {
          this.conditionalTimers.delete(seq);
          clearDedup();
          return;
        }
        if (this.isActorTerminal(row.target_actor_id)) {
          this.conditionalTimers.delete(seq);
          clearDedup();
          this.drainTerminalInboxRowAsync(seq, row.target_actor_id, Date.now());
          return;
        }
        if (this.deliveryIssueClosed(row, parsedRow)) {
          this.conditionalTimers.delete(seq);
          clearDedup();
          this.cancelClosedIssueInboxRowAsync(seq, row.target_actor_id, parsedRow, Date.now());
          return;
        }

        fireNow = Date.now();
        const [load1, load5] = this.loadAvgProvider();
        step = stepConditionCheck(
          condition,
          {
            load1, load5,
            isActorIdle: (actorId) =>
              !this.scheduler.getActiveTurn(actorId) &&
              !this.scheduler.isActorRecovering(actorId) &&
              (this.stmtActorStatus.get(actorId) as { status: string } | undefined)?.status === 'idle',
            isActorTerminal: (actorId) => this.isActorTerminal(actorId),
          },
          state.satisfiedSince, fireNow,
        );
      } catch (err) {
        this.recordError('conditional_inbox_check', err, { seq, targetActorId });
        if (!this.closed && this.conditionalTimers.get(seq) === state) {
          scheduleTick(Math.min(this.conditionPollMs, this.errorRetryMs));
        }
        return;
      }

      state.satisfiedSince = step.satisfiedSince;
      if (!step.shouldFire) { scheduleTick(); return; }

      this.conditionalTimers.delete(seq);
      clearDedup();
      const parsedPayload = tryParseJsonObj(row.payload);
      const exposureIssueRef = this.resolveExposureIssueRefForRow(
        { ...row, ref_id: row.ref_id ?? refId },
        parsedPayload,
      );
      const releaseInFlight = this.trackInFlightInbox(seq);
      void this.cb
        .enqueueWrite((tx) => {
          if (this.closed || this.cancelledInboxSeqs.has(seq) || this.isActorTerminal(row.target_actor_id)) return false;
          const fresh = this.stmtInboxBySeq.get(seq) as
            | {
                payload: string;
                drained_at: number | null;
                console_seen_at: number | null;
                delivered_at: number | null;
                deliver_at: number;
              }
            | undefined;
          if (!fresh || fresh.drained_at !== null) return false;
          const freshParsed = tryParseJsonObj(fresh.payload);
          const freshSched = freshParsed?._schedule as InboxSchedule | undefined;
          if (
            freshParsed?.cancelled === true ||
            freshSched?.cancelled === true ||
            this.isInboxRowAlreadyDelivered(
              {
                ...row,
                drained_at: fresh.drained_at,
                console_seen_at: fresh.console_seen_at,
                delivered_at: fresh.delivered_at,
              },
              Number(fresh.deliver_at),
              freshParsed ?? parsedPayload,
              freshSched,
            )
          ) {
            return false;
          }
          if (this.deliveryIssueClosed(row, freshParsed ?? parsedPayload)) {
            const res = this.stmtCancelInboxRow.run(
              fireNow,
              fireNow,
              buildCancelledInboxPayload(freshParsed ?? parsedPayload, 'issue_closed'),
              seq,
            );
            if (Number(res.changes) > 0) deleteInboxFtsInTx(this.db.raw, seq);
            return false;
          }
          const deliveredPayload: Record<string, unknown> = {
            ...(freshParsed ?? parsedPayload),
            ...(step.terminatedActorId
              ? { timedOut: true, terminatedReason: 'watched_actor_terminal', terminatedActorId: step.terminatedActorId }
              : step.timedOut ? { timedOut: true } : { conditionSatisfiedAt: fireNow }),
          };
          const upd = this.stmtUpdateInboxDeliverAndPayload.run(fireNow, JSON.stringify(deliveredPayload), seq);
          if (Number(upd.changes) === 0) return false;
          if (row.read_urgency !== 'next' && !deliveredPayload.cc) {
            this.cb.onWorkerDelivery?.(row.target_actor_id, row.sender_id, row.kind, row.ref_id, deliveredPayload, fireNow, tx);
          }
          this.onInboxFromOwner(
            row.target_actor_id,
            row.sender_id,
            row.read_urgency,
            fireNow,
            tx,
            row.kind,
            deliveredPayload,
            seq,
          );
          // F01/F02: Latch `owner_exposed_at` on satisfied conditional fire path too (parity with deliverDueInboxRow).
          if (exposureIssueRef) {
            this.stmtLatchIssueOwnerExposed.run(fireNow, exposureIssueRef);
          }
          try {
            this.stmtAlignOwnerRequestCreatedAt.run(fireNow, seq);
          } catch {
            // ignore on minimal fixtures without owner_requests table
          }
          this.emitScheduledDeliverySyncInTx(
            {
              ...row,
              ref_id: row.ref_id ?? refId,
              drained_at: fresh.drained_at,
              console_seen_at: fresh.console_seen_at,
              delivered_at: fresh.delivered_at,
            },
            seq,
            fireNow,
            fireNow,
            deliveredPayload,
            exposureIssueRef,
            true,
          );
          this.stmtMarkInboxDelivered.run(fireNow, seq);
          if (row.read_urgency === 'soon') {
            this.reconcileSoonInTx(row.target_actor_id, fireNow, tx);
            return false;
          }
          return true;
        })
        .then((fired) => {
          if (fired && !this.closed && !this.cancelledInboxSeqs.has(seq)) {
            this.wakeTargetForInboxRow({ ...row, ref_id: row.ref_id ?? refId }, seq, fireNow, fireNow, 'timer');
          }
        })
        .catch((err) => {
          this.recordError('conditional_inbox_fire', err, { seq, targetActorId });
          if (
            !this.closed &&
            !this.cancelledInboxSeqs.has(seq) &&
            !this.conditionalTimers.has(seq) &&
            !isNonRetryableTimerError(err)
          ) {
            this.conditionalTimers.set(seq, state);
            trackDedup();
            scheduleTick(Math.min(this.conditionPollMs, this.errorRetryMs));
          }
        })
        .finally(releaseInFlight);
    };

    const state = { timer: setTimeout(() => {}, 0), satisfiedSince: null as number | null, targetActorId, condition, checkNow: runCheck };
    clearTimeout(state.timer);

    const scheduleTick = (delayMs: number = this.conditionPollMs) => {
      if (this.closed) return;
      const safeDelay = Number.isFinite(delayMs) ? Math.max(0, delayMs) : this.errorRetryMs;
      const targetAt = Date.now() + safeDelay;
      const armStep = () => {
        if (this.closed || this.conditionalTimers.get(seq) !== state) return;
        const remaining = targetAt - Date.now();
        const clamped = Math.min(Math.max(0, remaining), MAX_TIMEOUT_MS);
        state.timer = setTimeout(() => {
          if (this.closed || this.conditionalTimers.get(seq) !== state) return;
          if (Date.now() < targetAt) {
            armStep();
            return;
          }
          runCheck();
        }, clamped);
        state.timer.unref();
      };
      armStep();
    };
    this.conditionalTimers.set(seq, state);
    scheduleTick();
  }

  private hydrateInboxTimers(now: number): void {
    const targets = this.soon.pendingTargets();
    if (targets.length) {
      const hooks: Array<() => void> = [];
      this.db.inTransaction(() => {
        for (const actorId of targets) this.reconcileSoonInTx(actorId, now, { onCommit: hook => hooks.push(hook) });
      });
      for (const hook of hooks) hook();
    }
    const rows = this.stmtUndrainedInbox.all() as Array<{
      seq: number; target_actor_id: string; sender_id: string; kind: string;
      ref_id: string | null; payload: string; read_urgency: string;
      deliver_at: number; dedup_key: string | null; console_seen_at: number | null;
      delivered_at: number | null; created_at: number;
    }>;

    for (const row of rows) {
      const seq = Number(row.seq);
      const deliverAt = Number(row.deliver_at);
      if (this.isActorTerminal(row.target_actor_id)) {
        this.drainTerminalInboxRowAsync(seq, row.target_actor_id, now);
        continue;
      }
      const parsed = tryParseJsonObj(row.payload);
      const sched = parsed?._schedule as { kind?: string; condition?: ParsedConditionSchedule; rearmed?: boolean; cancelled?: boolean } | undefined;
      if (parsed?.cancelled === true || sched?.cancelled === true) {
        continue;
      }
      if (this.isPeriodicSenderTerminal(row, sched)) {
        this.cancelPeriodicSenderTerminalAsync(seq, row.target_actor_id, parsed, now);
        continue;
      }
      const alreadyDelivered = this.isInboxRowAlreadyDelivered(row, deliverAt, parsed, sched);
      if (sched?.kind === 'conditional' && sched.condition && deliverAt > now) {
        if (alreadyDelivered) {
          continue;
        }
        if (this.deliveryIssueClosed(row, parsed)) {
          this.cancelClosedIssueInboxRowAsync(seq, row.target_actor_id, parsed, now);
          continue;
        }
        if (isValidConditionSchedule(sched.condition, now)) {
          this.armConditionalInboxTimer(seq, row.target_actor_id, sched.condition, row.ref_id, row.dedup_key);
        }
        continue;
      }
      if (deliverAt <= now) {
        this.deliverDueInboxRow(row, deliverAt, now, 'timer');
      } else if (!alreadyDelivered) {
        if (this.deliveryIssueClosed(row, parsed)) {
          this.cancelClosedIssueInboxRowAsync(seq, row.target_actor_id, parsed, now);
          continue;
        }
        this.armInboxTimer(seq, row.target_actor_id, deliverAt, row.ref_id, row.dedup_key, 'timer');
      }
    }
  }

  private trackInFlightInbox(seq: number): () => void {
    this.inFlightInboxSeqs.set(seq, (this.inFlightInboxSeqs.get(seq) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = (this.inFlightInboxSeqs.get(seq) ?? 1) - 1;
      if (next <= 0) {
        this.inFlightInboxSeqs.delete(seq);
        this.cancelledInboxSeqs.delete(seq);
      } else {
        this.inFlightInboxSeqs.set(seq, next);
      }
    };
  }

  private markInboxSeqCancelled(seq: number): void {
    if (!this.inFlightInboxSeqs.has(seq)) {
      this.cancelledInboxSeqs.delete(seq);
      return;
    }
    this.cancelledInboxSeqs.delete(seq);
    this.cancelledInboxSeqs.add(seq);
    while (this.cancelledInboxSeqs.size > TimerScheduler.MAX_CANCELLED_INBOX_SEQS) {
      const oldest = this.cancelledInboxSeqs.values().next().value;
      if (oldest === undefined) break;
      this.cancelledInboxSeqs.delete(oldest);
    }
  }

  private shouldEmitScheduledSyncDelivery(
    row: { target_actor_id: string; sender_id: string; kind: string; created_at?: number },
    deliverAt: number,
    parsedPayload: Record<string, unknown> | null,
    forceDelayed = false,
  ): boolean {
    if (!forceDelayed && !(row.created_at !== undefined && deliverAt > Number(row.created_at))) {
      return false;
    }
    if (parsedPayload?.cc === true) return false;
    const kind = (row.kind || '').trim().toLowerCase();
    if (kind === 'alarm' || kind === 'idle_sweep' || kind === 'wait.satisfied' || kind === 'issue.read') {
      return false;
    }
    return row.target_actor_id === 'user' || isTrustedOwnerSenderId(row.sender_id);
  }

  /**
   * Emits fresh monotonic `sync_actions` rows when a future-scheduled (`deliver_at > created_at`)
   * or conditional Owner-facing message/ask becomes due, updating `issues.owner_signal`/`notify_at`
   * so already-synced `/api/sync` and SSE clients receive the newly delivered message, updated
   * issue state, and red-dot immediately without requiring a full `/api/bootstrap` reload.
   */
  private emitScheduledDeliverySyncInTx(
    row: {
      target_actor_id: string;
      sender_id: string;
      kind: string;
      ref_id: string | null;
      created_at?: number;
      drained_at?: number | null;
      console_seen_at?: number | null;
      delivered_at?: number | null;
    },
    seq: number,
    deliverAt: number,
    fireNow: number,
    parsedPayload: Record<string, unknown> | null,
    exposureIssueRef: string | null,
    forceDelayed = false,
  ): void {
    if (!this.shouldEmitScheduledSyncDelivery(row, deliverAt, parsedPayload, forceDelayed)) {
      return;
    }
    // Check durable source-of-truth tables (`inbox.delivered_at`, `inbox.drained_at`,
    // `owner_requests` terminal state, `inbox.console_seen_at`) BEFORE falling back to prunable `sync_actions`,
    // so `RetentionGc.pruneSyncActionsInTx` + restart hydration NEVER resurrects delivered/answered asks.
    if (row.delivered_at !== null && row.delivered_at !== undefined) {
      return;
    }
    if (row.drained_at !== null && row.drained_at !== undefined) {
      this.stmtMarkInboxDelivered.run(Number(row.drained_at), seq);
      return;
    }

    let openRequestRef: string | null = null;
    if (this.stmtSelectOwnerRequestForInbox) {
      try {
        const reqRow = this.stmtSelectOwnerRequestForInbox.get(seq) as
          | { request_num: number; resolved_at: number | null; resolved_reason: string | null }
          | undefined;
        if (reqRow) {
          if (reqRow.resolved_at !== null && reqRow.resolved_at !== undefined) {
            this.stmtMarkInboxDelivered.run(Math.min(Number(reqRow.resolved_at), fireNow), seq);
            return;
          }
          if (Number.isFinite(Number(reqRow.request_num))) {
            openRequestRef = `Q${Number(reqRow.request_num)}`;
          }
        }
      } catch {
        // ignore on minimal fixtures
      }
    }

    if (
      row.console_seen_at !== null &&
      row.console_seen_at !== undefined &&
      Number(row.console_seen_at) >= deliverAt
    ) {
      this.stmtMarkInboxDelivered.run(Number(row.console_seen_at), seq);
      return;
    }

    let issueId = exposureIssueRef;
    if (!issueId && row.kind === 'issue_say' && typeof row.ref_id === 'string' && row.ref_id.trim()) {
      const rawRef = row.ref_id.trim();
      const cand = /^i\d+$/i.test(rawRef) ? rawRef.toUpperCase() : rawRef;
      issueId = (this.stmtSelectIssueIdExists.get(cand) as { id: string } | undefined)?.id ?? null;
    }

    if (
      openRequestRef === null &&
      issueId &&
      row.kind === 'issue_say' &&
      row.target_actor_id === 'user' &&
      Boolean(this.stmtHasOwnerReplyAtOrAfter.get(issueId, seq, deliverAt))
    ) {
      this.stmtMarkInboxDelivered.run(deliverAt, seq);
      return;
    }

    const alreadySynced = Boolean(this.stmtHasDeliveredInboxSyncAction.get(String(seq), deliverAt));
    if (alreadySynced) {
      this.stmtMarkInboxDelivered.run(deliverAt, seq);
      return;
    }

    // Latch durable delivery timestamp atomically with issue/sync updates so future restarts
    // never depend on `sync_actions` retention.
    this.stmtMarkInboxDelivered.run(fireNow, seq);

    const rawSignal = normalizeOwnerSignal(parsedPayload?.signal);
    const effectiveSignal =
      openRequestRef !== null || parsedPayload?.needsReply === true || rawSignal === 'needs_decision'
        ? 'needs_decision'
        : rawSignal;

    let nextOwnerSignal: string | null = null;
    let nextNotifyAt = 0;
    if (issueId && row.kind === 'issue_say' && row.target_actor_id === 'user') {
      const issueRow = this.stmtSelectIssueForDelivery.get(issueId) as
        | { id: string; status: string; owner_signal: string | null; notify_at: number }
        | undefined;
      if (issueRow && !isClosedIssueStatus(issueRow.status)) {
        const curSignal = normalizeOwnerSignal(issueRow.owner_signal);
        const curNotifyAt = Number(issueRow.notify_at ?? 0);
        nextOwnerSignal = curSignal;
        nextNotifyAt = curNotifyAt;
        if (effectiveSignal === 'needs_decision') {
          nextOwnerSignal = 'needs_decision';
          nextNotifyAt = Math.max(curNotifyAt, fireNow);
        } else if (effectiveSignal === 'notify') {
          nextOwnerSignal =
            curSignal === 'needs_decision'
              ? 'needs_decision'
              : 'notify';
          nextNotifyAt = Math.max(curNotifyAt, fireNow);
        }
        this.stmtUpdateIssueOnScheduledDelivery.run(fireNow, nextOwnerSignal, nextNotifyAt, issueId);
      }
    }

    this.db.appendSyncAction(
      'inbox',
      String(seq),
      'upsert',
      {
        seq,
        targetActorId: row.target_actor_id,
        senderId: row.sender_id,
        kind: row.kind,
        refId: issueId ?? row.ref_id,
        deliveredAt: fireNow,
        ...(effectiveSignal ? { signal: effectiveSignal } : {}),
        ...(typeof parsedPayload?.replyTo === 'string' && parsedPayload.replyTo
          ? { replyTo: parsedPayload.replyTo }
          : {}),
        ...(openRequestRef ? { needsReply: true, requestRef: openRequestRef } : {}),
      },
      fireNow,
    );

    if (issueId) {
      this.db.appendSyncAction(
        'issue',
        issueId,
        'event',
        {
          id: issueId,
          updatedAt: fireNow,
          touchOnly: true,
          deliveredInboxSeq: seq,
          ...(nextOwnerSignal ? { ownerSignal: nextOwnerSignal } : {}),
          ...(nextNotifyAt > 0 ? { notifyAt: nextNotifyAt } : {}),
        },
        fireNow,
      );
    }
  }

  private resolveExposureIssueRefForRow(
    row: { ref_id: string | null; kind: string; target_actor_id: string; sender_id: string },
    parsedPayload: Record<string, unknown> | null,
  ): string | null {
    const rawRef = typeof row.ref_id === 'string' && row.ref_id.trim() ? row.ref_id.trim() : null;
    const candidateRef = rawRef && /^i\d+$/i.test(rawRef) ? rawRef.toUpperCase() : rawRef;
    if (!candidateRef) return null;
    const issueRow = this.stmtSelectIssueForDelivery.get(candidateRef) as
      | { id: string; status: string }
      | undefined;
    if (!issueRow || isClosedIssueStatus(issueRow.status)) return null;
    const existingIssueRef = issueRow.id;
    return shouldExposeIssueForInboxMessage({
      refId: existingIssueRef,
      kind: row.kind,
      targetActorId: row.target_actor_id,
      senderId: row.sender_id,
      signal: typeof parsedPayload?.signal === 'string' ? parsedPayload.signal : null,
      cc: parsedPayload?.cc,
    })
      ? existingIssueRef
      : null;
  }

  cancelInboxSeq(seq: number): void {
    const prevTimer = this.inboxTimers.get(seq);
    if (prevTimer) { clearTimeout(prevTimer.timer); this.inboxTimers.delete(seq); }
    const prevCond = this.conditionalTimers.get(seq);
    if (prevCond) { clearTimeout(prevCond.timer); this.conditionalTimers.delete(seq); }
    for (const [k, set] of this.inboxDedupSeq.entries()) {
      set.delete(seq);
      if (set.size === 0) this.inboxDedupSeq.delete(k);
    }
    this.markInboxSeqCancelled(seq);
  }

  cancelInboxDedup(targetActorId: string, dedupKey: string, onlySeqs?: readonly number[]): void {
    if (onlySeqs !== undefined) {
      for (const s of onlySeqs) {
        this.cancelInboxSeq(s);
      }
      return;
    }
    const mapKey = `${targetActorId}\0${dedupKey}`;
    const prevSeqs = this.inboxDedupSeq.get(mapKey);
    if (!prevSeqs || prevSeqs.size === 0) return;
    const toCancel = [...prevSeqs];
    this.inboxDedupSeq.delete(mapKey);
    for (const prevSeq of toCancel) {
      const prevTimer = this.inboxTimers.get(prevSeq);
      if (prevTimer) { clearTimeout(prevTimer.timer); this.inboxTimers.delete(prevSeq); }
      const prevCond = this.conditionalTimers.get(prevSeq);
      if (prevCond) { clearTimeout(prevCond.timer); this.conditionalTimers.delete(prevSeq); }
      this.markInboxSeqCancelled(prevSeq);
    }
  }

  armInboxTimer(
    seq: number,
    targetActorId: string,
    deliverAt: number,
    refId: string | null,
    dedupKey: string | null,
    reason: WakeupReason = 'timer',
  ): void {
    this.armInboxTimerInternal(seq, targetActorId, deliverAt, refId, dedupKey, reason);
  }

  private armInboxTimerInternal(
    seq: number,
    targetActorId: string,
    deliverAt: number,
    refId: string | null,
    dedupKey: string | null,
    reason: WakeupReason,
    delayOverride?: number,
  ): void {
    if (this.closed) return;
    this.cancelledInboxSeqs.delete(seq);
    if (delayOverride === undefined && this.isActorTerminal(targetActorId)) {
      this.drainTerminalInboxRowAsync(seq, targetActorId, Date.now());
      return;
    }

    const existing = this.inboxTimers.get(seq);
    if (existing) {
      clearTimeout(existing.timer);
      this.inboxTimers.delete(seq);
      if (existing.dedupKey && (existing.targetActorId !== targetActorId || existing.dedupKey !== dedupKey)) {
        this.removeInboxDedupEntry(existing.targetActorId, existing.dedupKey, seq);
      }
    }
    if (dedupKey) {
      const mapKey = `${targetActorId}\0${dedupKey}`;
      let set = this.inboxDedupSeq.get(mapKey);
      if (!set) {
        set = new Set<number>();
        this.inboxDedupSeq.set(mapKey, set);
      }
      set.add(seq);
    }

    const now = Date.now();
    const rawDelay = delayOverride !== undefined ? delayOverride : deliverAt - now;
    const delay = Number.isFinite(rawDelay) ? Math.min(Math.max(0, rawDelay), MAX_TIMEOUT_MS) : this.errorRetryMs;

    const timer = setTimeout(() => {
      const cur = this.inboxTimers.get(seq);
      if (cur?.timer === timer) this.inboxTimers.delete(seq);
      if (this.closed) return;
      if (this.cancelledInboxSeqs.has(seq)) {
        this.cancelledInboxSeqs.delete(seq);
        return;
      }

      const fireNow = Date.now();
      if (fireNow < deliverAt) {
        this.armInboxTimerInternal(seq, targetActorId, deliverAt, refId, dedupKey, reason);
        return;
      }

      if (dedupKey) {
        const mapKey = `${targetActorId}\0${dedupKey}`;
        const set = this.inboxDedupSeq.get(mapKey);
        if (set) {
          set.delete(seq);
          if (set.size === 0) this.inboxDedupSeq.delete(mapKey);
        }
      }
      try {
        const row = this.stmtInboxBySeq.get(seq) as {
          seq: number; target_actor_id: string; sender_id: string; kind: string;
          ref_id: string | null; payload: string; read_urgency: string;
          dedup_key: string | null; drained_at: number | null;
          console_seen_at?: number | null; delivered_at?: number | null;
          deliver_at: number; created_at?: number;
        } | undefined;
        if (!row || (row.drained_at !== null && Number(row.drained_at) < deliverAt)) return;
        if (Number(row.deliver_at) !== deliverAt) return;
        const parsedRow = tryParseJsonObj(row.payload);
        const rowSched = parsedRow?._schedule as InboxSchedule | undefined;
        if (parsedRow?.cancelled === true || rowSched?.cancelled === true) return;
        if (this.isActorTerminal(row.target_actor_id)) {
          this.drainTerminalInboxRowAsync(seq, row.target_actor_id, fireNow);
          return;
        }
        if (this.isPeriodicSenderTerminal(row, rowSched)) {
          this.cancelPeriodicSenderTerminalAsync(seq, row.target_actor_id, parsedRow, fireNow);
          return;
        }
        this.deliverDueInboxRow(row, deliverAt, fireNow, reason);
      } catch (err) {
        this.recordError('inbox_timer', err, { seq, targetActorId });
        if (!this.closed && !this.cancelledInboxSeqs.has(seq)) {
          this.armInboxTimerInternal(seq, targetActorId, deliverAt, refId, dedupKey, reason, this.errorRetryMs);
        }
      }
    }, delay);

    timer.unref();
    this.inboxTimers.set(seq, { timer, targetActorId, dedupKey });
  }

  // 2. Persistent waits (delegated to WaitTracker)
  shouldPrecheckActiveBgTasksForAgentWait(actorId: string): boolean {
    return this.waitTracker.hasActiveBgCheckerConfigured() && this.waitTracker.isIdleCompletedWorkerSync(actorId);
  }
  checkActorHasActiveBgTasks(actorId: string): Promise<boolean> {
    return this.waitTracker.checkActorHasActiveBgTasks(actorId);
  }
  execRegisterWait(
    input: WaitRegisterInput,
    now: number,
    tx: GroupCommitTx,
    caller?: KernelCallerIdentity,
    opts?: { precheckedHasActiveBg?: boolean },
  ): { id: string; status: 'waiting' | 'fired' | 'cancelled'; seq: number } {
    return this.waitTracker.execRegisterWait(input, now, tx, caller, opts);
  }
  execCancelWait(
    waitId: string,
    now: number,
    tx: GroupCommitTx,
    caller?: KernelCallerIdentity,
  ): { cancelled: boolean; seq: number } {
    return this.waitTracker.execCancelWait(waitId, now, tx, caller);
  }
  onIssueClosed(issueId: string, now: number, tx: GroupCommitTx): number {
    return this.waitTracker.onIssueClosed(issueId, now, tx);
  }

  private clearInMemoryInboxTimers(): void {
    for (const entry of this.inboxTimers.values()) clearTimeout(entry.timer);
    this.inboxTimers.clear();
    this.inboxDedupSeq.clear();
    this.cancelledInboxSeqs.clear();
    this.inFlightInboxSeqs.clear();
    for (const s of this.soonTimers.values()) clearTimeout(s.timer);
    this.soonTimers.clear();
    for (const c of this.conditionalTimers.values()) clearTimeout(c.timer);
    this.conditionalTimers.clear();
  }

  onHistoryRestored(): void {
    this.clearInMemoryInboxTimers();
    if (!this.closed) this.hydrateInboxTimers(Date.now());
    this.idleSweeper.scheduleNextRevisit();
  }

  onHistoryReset(): void {
    this.clearInMemoryInboxTimers();
    this.idleSweeper.scheduleNextRevisit();
  }

  onIssueScheduled(deferUntil: number | null, meta: Record<string, unknown>): void {
    this.idleSweeper.onIssueScheduled(deferUntil, meta);
  }
  onAutopilotStarted(): void {
    this.idleSweeper.onAutopilotStarted();
  }
  onWorkerActivated(now: number = Date.now()): void {
    this.idleSweeper.observeActiveWorkers(now);
  }
  onActorExited(
    actorId: string,
    exitStatus: string,
    now: number,
    tx: GroupCommitTx,
    opts?: { holdReason?: string | null; reason?: string | null },
  ): number {
    const fired = this.waitTracker.onActorExited(actorId, exitStatus, now, tx, opts);
    if (exitStatus !== 'running') tx.onCommit(() => this.recheckAfterRelease(actorId));
    if (isTerminalActorStatus(exitStatus)) {
      this.soon.closeInTx(actorId);
      tx.onCommit(() => this.cancelSoonWakeup(actorId));
      this.cancelPeriodicTimersByTerminalSenderInTx(actorId, exitStatus, now, tx);
    }
    return fired;
  }
  onInboxFromOwner(
    targetActorId: string,
    senderId: string,
    readUrgency: string,
    now: number,
    tx?: GroupCommitTx,
    kind?: string | null,
    payload?: unknown,
    inboxSeq?: number,
  ): void {
    this.waitTracker.onInboxFromOwner(targetActorId, senderId, readUrgency, now, tx, kind, payload, inboxSeq);
  }

  pruneExpiredForContentWrite(now: number): void {
    this.idleSweeper.retentionGc.pruneExpiredForContentWrite(now);
  }

  // Idle project sweep
  sweepIdleProjects(now = Date.now()): Promise<{ swept: number; wokenProjects: string[]; revisitedIssues: string[] }> {
    return this.idleSweeper.sweepIdleProjects(now);
  }
  flushDiscoveryShadowPersist(): Promise<void> {
    return this.idleSweeper.flushDiscoveryShadowPersist();
  }
  getMetrics(): TimerSchedulerMetrics {
    const idleMetrics = this.idleSweeper.getMetrics();
    const waitMetrics = this.waitTracker.getMetrics();
    return {
      armedInboxTimers: this.inboxTimers.size,
      armedWaitTimers: waitMetrics.armedWaitTimers,
      totalTimerWakeups: this.totalTimerWakeups,
      totalWaitWakeups: waitMetrics.totalWaitWakeups,
      totalIdleSweeps: idleMetrics.totalIdleSweeps,
      totalIdleProjectWakeups: idleMetrics.totalIdleProjectWakeups,
      totalBackgroundErrors: this.totalBackgroundErrors,
      backgroundErrorCounts: Object.fromEntries(this.backgroundErrorCounts),
    };
  }
}

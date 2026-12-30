import os from 'node:os';
import { performance } from 'node:perf_hooks';
import { DEFAULT_IDLE_SWEEP_INTERVAL_MS } from '../../config.ts';
import type { KernelCallerIdentity } from '../../protocol/handlers/subtree-authz.ts';
import type { WaitRegisterInput } from '../../protocol/types.ts';
import type { KernelDb } from '../../store/db.ts';
import type { GroupCommitTx } from '../../store/group-commit.ts';
import { isTerminalActorStatus } from '../../store/schema.ts';
import {
  cancelExecdActorDelegates,
  DEFAULT_EXECD_BG_ACTIVE_TIMEOUT_MS,
  queryExecdActorHasActiveBgTasks,
} from '../command-executors.ts';
import { IdleProjectSweeper } from '../idle-sweep.ts';
import { SoonBatches, type SoonAlarm } from '../soon-batches.ts';
import {
  MIN_PERIODIC_INTERVAL_MS,
  parsePositiveMs,
  type ParsedConditionSchedule,
} from '../time-parser.ts';
import type { TurnScheduler, WakeupReason } from '../turn-scheduler.ts';
import { WaitTracker } from '../wait-tracker.ts';
import { armConditionalInboxTimer } from './conditional-timers.ts';
import {
  armInboxTimerInternal,
  cancelInboxDedup,
  cancelInboxSeq,
  clearInMemoryInboxTimers,
  hydrateInboxTimers,
  onActorTerminal,
  trackInFlightInbox,
} from './inbox-timer-registry.ts';
import {
  cancelPeriodicTimersByTerminalSenderInTx,
  isActorTerminal,
  rearmPeriodicInboxInTx,
} from './periodic-and-terminal-guards.ts';
import { isInboxRowAlreadyDelivered } from './scheduled-sync-delivery.ts';
import {
  cancelSoonWakeup,
  checkSoonAfterClockChange,
  recheckAfterRelease,
  recheckSoon,
  reconcileSoonInTx,
  syncSoonWakeup,
} from './soon-wakeup-controller.ts';
import {
  DEFAULT_CONDITION_POLL_MS,
  DEFAULT_TIMER_ERROR_RETRY_MS,
  MAX_TIMEOUT_MS,
  prepareTimerStatements,
  type ConditionalTimerEntry,
  type InboxSchedule,
  type InboxTimerEntry,
  type SoonTimerEntry,
  type TimerMutableState,
  type TimerRuntimeContext,
  type TimerSchedulerCallbacks,
  type TimerSchedulerMetrics,
  type TimerSchedulerOptions,
} from './types.ts';

export class TimerScheduler {
  private readonly scheduler: TurnScheduler;
  private readonly idleSweeper: IdleProjectSweeper;
  private readonly waitTracker: WaitTracker;
  private readonly inboxTimers = new Map<number, InboxTimerEntry>();
  private readonly inboxDedupSeq = new Map<string, Set<number>>();
  private readonly cancelledInboxSeqs = new Set<number>();
  private readonly inFlightInboxSeqs = new Map<number, number>();
  private readonly soon: SoonBatches;
  private readonly soonTimers = new Map<string, SoonTimerEntry>();
  private readonly rechecking = new Set<string>();
  private readonly conditionalTimers = new Map<number, ConditionalTimerEntry>();
  private readonly state: TimerMutableState;
  private readonly ctx: TimerRuntimeContext;
  private readonly unsubTurnRelease: () => void;
  private readonly errorLogStream: { write: (chunk: string) => unknown };
  private readonly onBackgroundError?: (source: string, err: unknown, extra?: Record<string, unknown>) => void;

  private totalBackgroundErrors = 0;
  private readonly backgroundErrorCounts = new Map<string, number>();

  constructor(db: KernelDb, scheduler: TurnScheduler, cb: TimerSchedulerCallbacks, opts: TimerSchedulerOptions = {}) {
    this.scheduler = scheduler;

    const env = opts.env ?? process.env;
    const envDelay = parsePositiveMs(env.LEAF_SOON_WAKEUP_MS, 0);
    if (opts.soonWakeupDelayMs !== undefined) scheduler.setSoonWakeupMs(opts.soonWakeupDelayMs);
    else if (scheduler.adaptiveSoon && envDelay) scheduler.setSoonWakeupMs(envDelay);
    this.soon = new SoonBatches(db.raw, scheduler);
    this.state = {
      closed: false,
      clockOffset: Date.now() - performance.now(),
      minPeriodMs: opts.minPeriodMs ?? parsePositiveMs(env.LEAF_MIN_PERIOD_MS, MIN_PERIODIC_INTERVAL_MS),
      conditionPollMs: opts.conditionPollMs ?? parsePositiveMs(env.LEAF_CONDITION_POLL_MS, DEFAULT_CONDITION_POLL_MS),
      errorRetryMs:
        typeof opts.errorRetryMs === 'number' && Number.isFinite(opts.errorRetryMs) && opts.errorRetryMs >= 5
          ? Math.min(Math.floor(opts.errorRetryMs), MAX_TIMEOUT_MS)
          : DEFAULT_TIMER_ERROR_RETRY_MS,
      loadAvgProvider: () => os.loadavg() as [number, number, number],
      totalTimerWakeups: 0,
    };
    this.errorLogStream = opts.errorLogStream ?? process.stderr;
    this.onBackgroundError = opts.onBackgroundError;

    const stmts = prepareTimerStatements(db);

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
      isActorTerminal: (actorId) => isActorTerminal(this.ctx, actorId),
      onActorTerminal: (actorId) => onActorTerminal(this.ctx, actorId),
      recordError: (source, err, extra) => this.recordError(source, err, extra),
      ...(hasActiveBackgroundTasks ? { hasActiveBackgroundTasks } : {}),
    });

    this.ctx = {
      db,
      scheduler,
      cb,
      waitTracker: this.waitTracker,
      soon: this.soon,
      stmts,
      inboxTimers: this.inboxTimers,
      inboxDedupSeq: this.inboxDedupSeq,
      cancelledInboxSeqs: this.cancelledInboxSeqs,
      inFlightInboxSeqs: this.inFlightInboxSeqs,
      soonTimers: this.soonTimers,
      rechecking: this.rechecking,
      conditionalTimers: this.conditionalTimers,
      state: this.state,
      recordError: (source, err, extra) => this.recordError(source, err, extra),
      cancelInboxSeq: (seq) => cancelInboxSeq(this.ctx, seq),
      armInboxTimerInternal: (seq, targetActorId, deliverAt, refId, dedupKey, reason, delayOverride) =>
        armInboxTimerInternal(this.ctx, seq, targetActorId, deliverAt, refId, dedupKey, reason, delayOverride),
      trackInFlightInbox: (seq) => trackInFlightInbox(this.ctx, seq),
      onInboxFromOwner: (targetActorId, senderId, readUrgency, now, tx, kind, payload, inboxSeq) =>
        this.onInboxFromOwner(targetActorId, senderId, readUrgency, now, tx, kind, payload, inboxSeq),
    };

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
      const row = stmts.stmtActorStatus.get(actorId) as { kind: string; status: string } | undefined;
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
    this.state.closed = false;
    const now = Date.now();
    this.waitTracker.start(now);
    this.hydrateInboxTimers(now);
    this.idleSweeper.start();
  }

  close(): void {
    this.state.closed = true;
    this.unsubTurnRelease();
    this.idleSweeper.close();
    clearInMemoryInboxTimers(this.ctx);
    this.waitTracker.close();
  }

  setSoonWakeupDelayMs(ms: number): void {
    this.scheduler.setSoonWakeupMs(ms);
    for (const actorId of this.soonTimers.keys()) recheckSoon(this.ctx, actorId);
  }
  setMinPeriodMs(ms: number): void { this.state.minPeriodMs = Math.max(1, Math.floor(ms)); }
  getMinPeriodMs(): number { return this.state.minPeriodMs; }
  setConditionPollMs(ms: number): void { this.state.conditionPollMs = Math.max(5, Math.floor(ms)); }
  setErrorRetryMs(ms: number): void {
    if (Number.isFinite(ms) && ms >= 5) {
      this.state.errorRetryMs = Math.min(Math.floor(ms), MAX_TIMEOUT_MS);
    }
  }
  setLoadAvgProvider(fn: () => [number, number, number]): void { this.state.loadAvgProvider = fn; }

  reconcileSoonInTx(actorId: string, now: number, tx?: GroupCommitTx, alarm?: SoonAlarm): void {
    reconcileSoonInTx(this.ctx, actorId, now, tx, alarm);
  }

  recheckAfterRelease(actorId: string): void {
    recheckAfterRelease(this.ctx, actorId);
  }

  checkSoonAfterClockChange(monotonicNow: number): void {
    checkSoonAfterClockChange(this.ctx, monotonicNow);
  }

  syncSoonWakeup(actorId: string, fired?: SoonAlarm): void {
    syncSoonWakeup(this.ctx, actorId, fired);
  }

  cancelSoonWakeup(targetActorId: string): void {
    cancelSoonWakeup(this.ctx, targetActorId);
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
    return isInboxRowAlreadyDelivered(this.ctx, row, deliverAt, parsed, sched);
  }

  rearmPeriodicInboxInTx(
    row: {
      seq: number; target_actor_id: string; sender_id: string; kind: string;
      ref_id: string | null; read_urgency: string; dedup_key: string | null;
    },
    payload: Record<string, unknown>,
    deliverAt: number,
    now: number,
    tx: GroupCommitTx,
    stopped?: boolean,
  ): boolean {
    return rearmPeriodicInboxInTx(this.ctx, row, payload, deliverAt, now, tx, stopped);
  }

  armConditionalInboxTimer(
    seq: number,
    targetActorId: string,
    condition: ParsedConditionSchedule,
    refId: string | null,
    dedupKey: string | null,
  ): void {
    armConditionalInboxTimer(this.ctx, seq, targetActorId, condition, refId, dedupKey);
  }

  private hydrateInboxTimers(now: number): void {
    hydrateInboxTimers(this.ctx, now);
  }

  cancelInboxSeq(seq: number): void {
    cancelInboxSeq(this.ctx, seq);
  }

  cancelInboxDedup(targetActorId: string, dedupKey: string, onlySeqs?: readonly number[]): void {
    cancelInboxDedup(this.ctx, targetActorId, dedupKey, onlySeqs);
  }

  armInboxTimer(
    seq: number,
    targetActorId: string,
    deliverAt: number,
    refId: string | null,
    dedupKey: string | null,
    reason: WakeupReason = 'timer',
  ): void {
    armInboxTimerInternal(this.ctx, seq, targetActorId, deliverAt, refId, dedupKey, reason);
  }

  // Persistent waits (delegated to WaitTracker)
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

  onHistoryRestored(): void {
    clearInMemoryInboxTimers(this.ctx);
    if (!this.state.closed) this.hydrateInboxTimers(Date.now());
    this.idleSweeper.scheduleNextRevisit();
  }

  onHistoryReset(): void {
    clearInMemoryInboxTimers(this.ctx);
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
      cancelPeriodicTimersByTerminalSenderInTx(this.ctx, actorId, exitStatus, now, tx);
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
      totalTimerWakeups: this.state.totalTimerWakeups,
      totalWaitWakeups: waitMetrics.totalWaitWakeups,
      totalIdleSweeps: idleMetrics.totalIdleSweeps,
      totalIdleProjectWakeups: idleMetrics.totalIdleProjectWakeups,
      totalBackgroundErrors: this.totalBackgroundErrors,
      backgroundErrorCounts: Object.fromEntries(this.backgroundErrorCounts),
    };
  }
}

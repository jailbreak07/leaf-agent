import { AUTOPILOT_CONTINUOUS, autopilotDirection, parseJsonObject, readAutopilotDiscovery, readAutopilotUntil } from '../../../store/src/index.ts';
import type { KernelDb } from '../store/db.ts';
import { DEFAULT_IDLE_SWEEP_INTERVAL_MS } from '../config.ts';
import type { GroupCommitTx } from '../store/group-commit.ts';
import {
  RetentionGc,
  type RetentionGcOptions,
  type RetentionGcRunResult,
} from '../store/retention-gc.ts';
import type { InboxPostInput } from '../protocol/types.ts';
import type { TurnScheduler, WakeupReason } from './turn-scheduler.ts';
import { readEffectiveCapacityFromDb } from './capacity-snapshot.ts';
import {
  extractRevisitAtMs,
  REVISIT_WAKE_LIMIT,
  prepareIdleSweepStatements,
  wakeDueDeferredAndParkedIssues,
  type IdleSweepStatements,
} from './idle-sweep-sql.ts';
import {
  buildDiscoveryHint,
  DEFAULT_DISCOVERY_DISPATCH_WINDOW_MS,
  DEFAULT_DISCOVERY_PEAK_WINDOW_MS,
  DEFAULT_DISCOVERY_RUNNING_DURATION_MS,
  DISCOVERY_HINT_INBOX_KIND,
  DISCOVERY_HINT_STATE_META_KEY,
  DISCOVERY_TRIGGER_SHADOW_META_KEY,
  DiscoveryShadowTracker,
  type ActiveDirectWorkerSample,
  type BuildDiscoveryHintOptions,
  type DiscoveryHintPayload,
  type DiscoveryShadowEvent,
  type DiscoveryShadowRule,
} from './discovery-shadow.ts';

export {
  buildDiscoveryHint,
  DEFAULT_DISCOVERY_DISPATCH_WINDOW_MS,
  DEFAULT_DISCOVERY_PEAK_WINDOW_MS,
  DEFAULT_DISCOVERY_RUNNING_DURATION_MS,
  DISCOVERY_HINT_INBOX_KIND,
  DISCOVERY_HINT_STATE_META_KEY,
  DISCOVERY_TRIGGER_SHADOW_META_KEY,
  type BuildDiscoveryHintOptions,
  type DiscoveryHintPayload,
  type DiscoveryShadowEvent,
  type DiscoveryShadowRule,
};

export const DEFAULT_RE_REMIND_COOLDOWN_MS = DEFAULT_IDLE_SWEEP_INTERVAL_MS;
export const DEFAULT_SHORT_TIMER_WINDOW_MS = 2 * 60_000;
export const DEFAULT_LONG_HORIZON_SPAN_MS = 6 * 60 * 60_000;
export const DEFAULT_WAVE_HIGH_WATERMARK = 3;
export const DEFAULT_WAVE_LOW_THRESHOLD = 1;
export const DEFAULT_RETENTION_GC_BOOT_DELAY_MS = 15_000;
export const DEFAULT_DISCOVERY_SHADOW_EVAL_THROTTLE_MS = 60_000;

export interface IdleSweepOptions {
  reRemindCooldownMs?: number;
  shortTimerWindowMs?: number;
  waveHighWatermark?: number;
  waveLowThreshold?: number;
  retentionGcBootDelayMs?: number;
  discoveryHintEnabled?: boolean;
  discoveryShadowEvalThrottleMs?: number;
  discoveryPeakWindowMs?: number;
  discoveryDispatchWindowMs?: number;
  discoveryRunningDurationMs?: number;
  logStream?: { write: (chunk: string) => unknown };
}

export interface IdleProjectSweeperCallbacks {
  enqueueWrite: <T>(fn: (tx: GroupCommitTx) => T) => Promise<T>;
  postInboxInTx: (
    msg: InboxPostInput,
    now: number,
    tx: GroupCommitTx,
    wakeupReason: WakeupReason,
  ) => { inboxSeq: number; syncSeq: number };
  onActorClosed?: (actorId: string, now: number, tx: GroupCommitTx) => void;
  syncSoonWakeup?: (actorId: string) => void;
  canFlushSoon?: (actorId: string, now: number) => boolean;
  onError?: (source: string, err: unknown) => void;
}

type DiscoveryTransition = NonNullable<ReturnType<DiscoveryShadowTracker['observe']>>;
type DiscoveryBatch = Map<string, DiscoveryTransition>;

interface ActiveWorkerSnapshot {
  liveRoots: Array<{ id: string; status: string }>;
  liveRootIds: string[];
  anyRootBusy: boolean;
  activeCount: number;
  activeWorkerIds: Set<string>;
  releasedRootId?: string;
  direct: Map<string, ActiveDirectWorkerSample[]>;
  activeWorkerIssueIds: Set<string>;
}

export class IdleProjectSweeper {
  private readonly db: KernelDb;
  private readonly scheduler: TurnScheduler;
  private readonly cb: IdleProjectSweeperCallbacks;
  private readonly idleSweepIntervalMs: number;
  private readonly reRemindCooldownMs: number;
  private readonly shortTimerWindowMs: number;
  private readonly waveHighWatermark: number;
  private readonly waveLowThreshold: number;
  private readonly retentionGcBootDelayMs?: number;
  private readonly discoveryShadowEvalThrottleMs: number;
  private readonly stmts: IdleSweepStatements;
  private readonly stmtHasPendingAutopilotNudge: ReturnType<KernelDb['raw']['prepare']>;

  private started = false;
  private revisitTimer: { at: number; timer: NodeJS.Timeout } | null = null;
  private idleSweepTimer: NodeJS.Timeout | null = null;
  private bootGcTimer: NodeJS.Timeout | null = null;
  private retentionGcInFlight: Promise<RetentionGcRunResult> | null = null;
  private pendingDiscoveryShadowPersist: Promise<void> | null = null;
  private lastTurnReleaseShadowEvalAt = 0;
  private activationPending = false;
  private closed = false;

  private totalIdleSweeps = 0;
  private totalIdleProjectWakeups = 0;
  readonly retentionGc: RetentionGc;
  private readonly trackers = new Map<string, DiscoveryShadowTracker>();
  private readonly createTracker: () => DiscoveryShadowTracker;
  private lastRetentionGcAt = 0;
  private totalRetentionGcRuns = 0;
  private totalSyncActionsPruned = 0;
  private totalConsumedInboxPruned = 0;
  private totalIdleWorkersClosed = 0;
  private totalTerminalWorkersDeleted = 0;
  private readonly lastRemindedByActor = new Map<
    string,
    { signature: string; maxNonSweepSeq: number; remindedAt: number; retried: boolean }
  >();
  private readonly rootWaveStateByActor = new Map<
    string,
    { peakActiveWorkers: number; notifiedLow: boolean; pendingObservedPeak: number }
  >();

  constructor(
    db: KernelDb,
    scheduler: TurnScheduler,
    cb: IdleProjectSweeperCallbacks,
    idleSweepIntervalMs: number,
    retentionGcOpts?: RetentionGcOptions & IdleSweepOptions,
    idleSweepOpts?: IdleSweepOptions,
  ) {
    this.db = db;
    this.scheduler = scheduler;
    this.cb = cb;
    this.idleSweepIntervalMs = idleSweepIntervalMs;
    const rawCooldown = idleSweepOpts?.reRemindCooldownMs ?? retentionGcOpts?.reRemindCooldownMs;
    this.reRemindCooldownMs =
      typeof rawCooldown === 'number' && Number.isFinite(rawCooldown) && rawCooldown >= 0
        ? rawCooldown
        : DEFAULT_RE_REMIND_COOLDOWN_MS;
    const rawShortTimerWindow =
      idleSweepOpts?.shortTimerWindowMs ?? retentionGcOpts?.shortTimerWindowMs;
    this.shortTimerWindowMs =
      typeof rawShortTimerWindow === 'number' && Number.isFinite(rawShortTimerWindow) && rawShortTimerWindow >= 0
        ? rawShortTimerWindow
        : DEFAULT_SHORT_TIMER_WINDOW_MS;
    const rawWaveHigh =
      idleSweepOpts?.waveHighWatermark ?? retentionGcOpts?.waveHighWatermark;
    this.waveHighWatermark =
      typeof rawWaveHigh === 'number' && Number.isInteger(rawWaveHigh) && rawWaveHigh >= 2
        ? rawWaveHigh
        : DEFAULT_WAVE_HIGH_WATERMARK;
    const rawWaveLow =
      idleSweepOpts?.waveLowThreshold ?? retentionGcOpts?.waveLowThreshold;
    this.waveLowThreshold =
      typeof rawWaveLow === 'number' &&
      Number.isInteger(rawWaveLow) &&
      rawWaveLow >= 1 &&
      rawWaveLow < this.waveHighWatermark
        ? rawWaveLow
        : Math.min(DEFAULT_WAVE_LOW_THRESHOLD, this.waveHighWatermark - 1);
    const rawBootDelay =
      idleSweepOpts?.retentionGcBootDelayMs ?? retentionGcOpts?.retentionGcBootDelayMs;
    this.retentionGcBootDelayMs =
      typeof rawBootDelay === 'number' && Number.isFinite(rawBootDelay) && rawBootDelay >= 0
        ? rawBootDelay
        : undefined;
    const rawShadowThrottle =
      idleSweepOpts?.discoveryShadowEvalThrottleMs ?? retentionGcOpts?.discoveryShadowEvalThrottleMs;
    this.discoveryShadowEvalThrottleMs =
      typeof rawShadowThrottle === 'number' && Number.isFinite(rawShadowThrottle) && rawShadowThrottle >= 0
        ? rawShadowThrottle
        : DEFAULT_DISCOVERY_SHADOW_EVAL_THROTTLE_MS;
    this.retentionGc = new RetentionGc(db, retentionGcOpts);
    this.stmts = prepareIdleSweepStatements(db);
    this.stmtHasPendingAutopilotNudge = db.raw.prepare(`
      SELECT 1 FROM inbox
      WHERE target_actor_id = ? AND kind IN ('idle_sweep', 'discovery_hint') AND drained_at IS NULL
      LIMIT 1
    `);
    this.createTracker = () => new DiscoveryShadowTracker(db, scheduler, {
      liveHintEnabled: idleSweepOpts?.discoveryHintEnabled ?? retentionGcOpts?.discoveryHintEnabled,
      peakWindowMs: idleSweepOpts?.discoveryPeakWindowMs ?? retentionGcOpts?.discoveryPeakWindowMs,
      dispatchWindowMs:
        idleSweepOpts?.discoveryDispatchWindowMs ?? retentionGcOpts?.discoveryDispatchWindowMs,
      runningDurationMs:
        idleSweepOpts?.discoveryRunningDurationMs ?? retentionGcOpts?.discoveryRunningDurationMs,
      logStream: idleSweepOpts?.logStream ?? retentionGcOpts?.logStream,
    });
  }

  start(): void {
    this.closed = false;
    this.started = true;
    this.scheduleNextRevisit();
    if (this.idleSweepTimer) {
      clearInterval(this.idleSweepTimer);
      this.idleSweepTimer = null;
    }
    if (this.bootGcTimer) {
      clearTimeout(this.bootGcTimer);
      this.bootGcTimer = null;
    }
    if (this.idleSweepIntervalMs > 0) {
      this.idleSweepTimer = setInterval(() => {
        if (this.closed) return;
        void this.sweepIdleProjects().catch((err) => {
          this.cb.onError?.('idle_sweep', err);
        });
      }, this.idleSweepIntervalMs);
      this.idleSweepTimer.unref();
    }
    const bootDelay =
      this.retentionGc.opts.intervalMs > 0
        ? (this.retentionGcBootDelayMs ??
          (this.idleSweepIntervalMs >= 60_000 ? DEFAULT_RETENTION_GC_BOOT_DELAY_MS : 0))
        : 0;
    if (bootDelay > 0 && this.lastRetentionGcAt === 0) {
      this.bootGcTimer = setTimeout(() => {
        this.bootGcTimer = null;
        if (this.closed || this.lastRetentionGcAt !== 0) return;
        void this.runRetentionGc().catch((err) => {
          this.cb.onError?.('retention_gc', err);
        });
      }, bootDelay);
      this.bootGcTimer.unref();
    }
  }

  close(): void {
    this.closed = true;
    if (this.revisitTimer) clearTimeout(this.revisitTimer.timer);
    this.revisitTimer = null;
    if (this.idleSweepTimer) {
      clearInterval(this.idleSweepTimer);
      this.idleSweepTimer = null;
    }
    if (this.bootGcTimer) {
      clearTimeout(this.bootGcTimer);
      this.bootGcTimer = null;
    }
  }

  private hasShortTermScheduledTimer(actorId: string, now: number): boolean {
    if (this.shortTimerWindowMs <= 0) return false;
    const maxSpanMs = Math.max(DEFAULT_LONG_HORIZON_SPAN_MS, this.shortTimerWindowMs);
    return Boolean(
      this.stmts.stmtHasScheduledTimer.get(
        actorId,
        now,
        now + this.shortTimerWindowMs,
        maxSpanMs,
        this.shortTimerWindowMs,
      ),
    );
  }

  private getOrCreateRootWaveState(rootId: string): {
    peakActiveWorkers: number;
    notifiedLow: boolean;
    pendingObservedPeak: number;
  } {
    let state = this.rootWaveStateByActor.get(rootId);
    if (!state) {
      state = { peakActiveWorkers: 0, notifiedLow: false, pendingObservedPeak: 0 };
      this.rootWaveStateByActor.set(rootId, state);
    }
    return state;
  }

  private recordPeakForLiveRoots(
    liveRoots: ReadonlyArray<{ id: string }>,
    activeCount: number,
  ): void {
    const liveIds = new Set<string>();
    for (const root of liveRoots) {
      liveIds.add(root.id);
      const state = this.getOrCreateRootWaveState(root.id);
      if (activeCount > state.pendingObservedPeak) {
        state.pendingObservedPeak = activeCount;
      }
    }
    for (const trackedRootId of this.rootWaveStateByActor.keys()) {
      if (!liveIds.has(trackedRootId)) {
        this.rootWaveStateByActor.delete(trackedRootId);
      }
    }
  }

  private collectActiveWorkerSnapshot(
    now: number,
    releasedActorId?: string,
  ): ActiveWorkerSnapshot {
    const liveRoots = this.stmts.stmtLiveRoots.all() as Array<{ id: string; status: string }>;
    const liveRootIds = liveRoots.map((r) => r.id);
    const liveRootIdSet = new Set(liveRootIds);
    const liveWorkers = this.stmts.stmtLiveWorkers.all() as Array<{
      id: string;
      status: string;
      issue_id: string | null;
      parent_id: string | null;
      updated_at: number;
    }>;
    const soonCutoff = now - this.scheduler.getSoonWakeupMs();
    const idleCandidateIds: string[] = [];
    for (const r of liveRoots) {
      if (r.status === 'idle' && !this.scheduler.getActiveTurn(r.id)) {
        idleCandidateIds.push(r.id);
      }
    }
    for (const w of liveWorkers) {
      if (w.status === 'idle' && !this.scheduler.getActiveTurn(w.id)) {
        idleCandidateIds.push(w.id);
      }
    }
    const actorsWithPendingInbox =
      idleCandidateIds.length > 0
        ? new Set(
            (
              this.stmts.stmtActorsWithPendingInbox.all(
                JSON.stringify(idleCandidateIds),
                now,
                soonCutoff,
              ) as Array<{ actor_id: string }>
            ).map((row) => String(row.actor_id)),
          )
        : null;
    const isBusy = (actor: { id: string; status: string }): boolean =>
      actor.status === 'running' ||
      Boolean(this.scheduler.getActiveTurn(actor.id)) ||
      (actor.status === 'idle' && Boolean(actorsWithPendingInbox?.has(actor.id)));

    const anyRootBusy = liveRoots.some(isBusy);
    const activeWorkerIds = new Set<string>();
    let releasedRootId: string | undefined;
    const direct = new Map<string, ActiveDirectWorkerSample[]>();
    for (const id of liveRootIds) direct.set(id, []);
    const activeWorkerIssueIds = new Set<string>();
    for (const w of liveWorkers) {
      if (isBusy(w)) {
        activeWorkerIds.add(w.id);
        if (w.issue_id && w.issue_id.trim()) {
          activeWorkerIssueIds.add(w.issue_id.trim());
        }
        if (w.parent_id !== null && liveRootIdSet.has(w.parent_id)) {
          direct.get(w.parent_id)!.push({ id: w.id, status: w.status, updated_at: Number(w.updated_at ?? 0) });
        }
      }
    }
    if (activeWorkerIds.size > 0) {
      const activeIdsJson = JSON.stringify([...activeWorkerIds]);
      if (this.stmts.stmtActiveWorkerBoundIssues) {
        try {
          const boundRows = this.stmts.stmtActiveWorkerBoundIssues.all(activeIdsJson) as Array<{
            issue_id: string | null;
          }>;
          for (const row of boundRows) {
            if (row.issue_id && row.issue_id.trim()) {
              activeWorkerIssueIds.add(row.issue_id.trim());
            }
          }
        } catch {
          // Ignore on minimal fixtures without actor_issues table.
        }
      }
      if (this.stmts.stmtActiveWorkerAssignedIssues) {
        try {
          const assignedRows = this.stmts.stmtActiveWorkerAssignedIssues.all(activeIdsJson) as Array<{
            id: string | null;
          }>;
          for (const row of assignedRows) {
            if (row.id && row.id.trim()) {
              activeWorkerIssueIds.add(row.id.trim());
            }
          }
        } catch {
          // Ignore on minimal fixtures without issues table.
        }
      }
    }
    // Only the peak includes the released worker. Readiness uses the live set.
    let activeCount = activeWorkerIds.size;
    if (releasedActorId && !activeWorkerIds.has(releasedActorId)) {
      const row = this.stmts.stmtActorKind.get(releasedActorId) as
        | { kind: string; parent_id?: string | null }
        | undefined;
      if (row?.kind === 'worker') {
        activeCount += 1;
        if (row.parent_id != null && this.trackers.get(row.parent_id)?.wasActive(releasedActorId)) {
          releasedRootId = row.parent_id;
        }
      }
    }
    return {
      liveRoots,
      liveRootIds,
      anyRootBusy,
      activeCount,
      activeWorkerIds,
      releasedRootId,
      direct,
      activeWorkerIssueIds,
    };
  }

  private processSnapshot(
    snap: ActiveWorkerSnapshot,
    now: number,
    mode: 'start' | 'release' | 'sweep' | 'activation',
    checkIdle: boolean,
  ) {
    const pending: DiscoveryBatch = new Map();
    const activatedRootIds = new Set<string>();
    const diagnostics = mode === 'sweep' || (mode === 'release' &&
      (!this.lastTurnReleaseShadowEvalAt || now < this.lastTurnReleaseShadowEvalAt ||
        now - this.lastTurnReleaseShadowEvalAt >= this.discoveryShadowEvalThrottleMs));
    // An explicit start can find an empty workspace before the first worker wave.
    // Respect the same waits, pending deliveries and short timers as a ready-work sweep.
    // A busy root can miss the only kickoff in an empty workspace. Retry
    // on release or the next eligible sweep unless a worker wave took over.
    const effectiveCapacity = readEffectiveCapacityFromDb(this.db.raw).effectiveCapacity;
    const hasSpareCapacity = effectiveCapacity === null
      ? snap.activeWorkerIds.size <= this.waveLowThreshold
      : effectiveCapacity > 0 && snap.activeWorkerIds.size < effectiveCapacity;
    if (mode === 'activation') {
      this.activationPending = readAutopilotUntil(this.db.raw, now) !== null && hasSpareCapacity;
    }
    if (this.activationPending && (readAutopilotUntil(this.db.raw, now) === null || !hasSpareCapacity)) {
      this.activationPending = false;
    }
    const kickoff = this.activationPending && checkIdle && !snap.anyRootBusy
      ? new Set(this.stmts.stmtIdleRoots.all(Number(snap.activeWorkerIds.size > 0)).map(row => String(row.id)))
      : null;
    for (const id of this.trackers.keys()) {
      if (!snap.direct.has(id)) this.trackers.delete(id);
    }
    const queuedTrackers: DiscoveryShadowTracker[] = [];
    for (const [id, workers] of snap.direct) {
      let tracker = this.trackers.get(id);
      if (!tracker) {
        tracker = this.createTracker();
        this.trackers.set(id, tracker);
      }
      const observed = workers.length + Number(id === snap.releasedRootId);
      try {
        const activate = Boolean(kickoff?.has(id)) &&
          !this.hasShortTermScheduledTimer(id, now) &&
          !this.stmtHasPendingAutopilotNudge.get(id);
        if (activate) activatedRootIds.add(id);
        const trigger = activate ? 'activation' : mode === 'activation' ? 'start' : mode;
        const transition = tracker.observe(id, workers, snap.activeWorkerIssueIds, observed, now, trigger, diagnostics);
        if (transition) {
          tracker.markTransitionQueued();
          queuedTrackers.push(tracker);
          pending.set(id, transition);
        }
        if (mode === 'release' && diagnostics && tracker.getPeakActive30m(now) >= 2) {
          this.lastTurnReleaseShadowEvalAt = now;
        }
      } catch (err) {
        this.cb.onError?.('discovery_shadow', err);
      }
    }

    // Ordinary reminders take their transition synchronously, before any await.
    // All other observations enter the same FIFO group commit queue immediately.
    if (activatedRootIds.size > 0) this.activationPending = false;
    const idle = checkIdle ? this.evaluateIdleRoots(snap, now, pending, activatedRootIds)
      : Promise.resolve({ swept: 0, wokenProjects: [] as string[] });
    const writes = snap.liveRoots.flatMap(({ id, status }) => {
      const transition = pending.get(id);
      if (!transition) return [];
      // close() stops new observations. GroupCommitQueue.close() still drains
      // accepted transitions, including the final release before shutdown.
      return this.cb.enqueueWrite(tx => {
        transition(status === 'idle' || status === 'running'
          ? hint => this.postDiscoveryHint(id, hint, now, tx)
          : null);
      }).catch(err => {
        if (err?.code !== 'FAILED_PRECONDITION') this.cb.onError?.('discovery_shadow', err);
      });
    });
    const settleQueuedTrackers = () => {
      for (const tracker of queuedTrackers) tracker.markTransitionSettled();
    };
    const result = Promise.all([idle, ...writes] as const).then(
      ([outcome]) => {
        settleQueuedTrackers();
        return outcome;
      },
      (err) => {
        settleQueuedTrackers();
        throw err;
      },
    );
    if (checkIdle || writes.length > 0) {
      const prev = this.pendingDiscoveryShadowPersist;
      const flush = (prev ? Promise.allSettled([prev, result]) : result.then(() => {}, () => {})).then(() => {});
      this.pendingDiscoveryShadowPersist = flush;
      void flush.then(() => {
        if (this.pendingDiscoveryShadowPersist === flush) this.pendingDiscoveryShadowPersist = null;
      });
    }
    return result;
  }

  flushDiscoveryShadowPersist(): Promise<void> {
    return this.pendingDiscoveryShadowPersist ?? Promise.resolve();
  }

  /**
   * Passively record peak active worker concurrency between sweep ticks per live root
   * so wave-drain transitions (>= waveHighWatermark -> <= waveLowThreshold or >= 1 -> 0)
   * are never missed when workers start and finish between periodic idle sweeps.
   */
  observeActiveWorkers(now: number = Date.now(), releasedActorId?: string): void {
    if (this.closed) return;
    const snap = this.collectActiveWorkerSnapshot(now, releasedActorId);
    void this.processSnapshot(snap, now, 'start', false);
    if (snap.activeCount <= 0) return;
    this.recordPeakForLiveRoots(snap.liveRoots, snap.activeCount);
  }

  /**
   * Invoked on worker turn release (`TurnScheduler.onTurnReleased`):
   * Evaluate a low-water transition independently of the read-only discovery throttle.
   */
  onWorkerTurnReleased(actorId: string, now: number = Date.now()): void {
    if (this.closed) return;
    const snap = this.collectActiveWorkerSnapshot(now, actorId);
    if (snap.activeCount > 0) {
      this.recordPeakForLiveRoots(snap.liveRoots, snap.activeCount);
    }

    const remaining = snap.activeWorkerIds.size;
    // Gate on an armed peak, not elapsed time. evaluateIdleRoots consumes it
    // synchronously before enqueueing, so a burst cannot repeat the same drop.
    const checkIdle = remaining < snap.activeCount && remaining <= this.waveLowThreshold &&
      (remaining === 0 || snap.liveRootIds.some((id) => {
        const state = this.getOrCreateRootWaveState(id);
        return Math.max(state.pendingObservedPeak, state.peakActiveWorkers) >= this.waveHighWatermark;
      }));
    void this.processSnapshot(snap, now, 'release', checkIdle)
      .catch(err => this.cb.onError?.('wave_drop', err));
  }

  /**
   * Invoked on root turn release (`TurnScheduler.onTurnReleased`):
   * If all workers have already drained to 0 while the root was running and left
   * undelivered `soon` worker reports behind, flush them immediately instead of
   * waiting the batch deadline.
   */
  onRootTurnReleased(rootId: string, now: number = Date.now()): void {
    if (this.closed) return;
    // Time spent working on the reminder is not silence.
    const last = this.lastRemindedByActor.get(rootId);
    if (last) last.remindedAt = Math.max(last.remindedAt, now);
    const snap = this.collectActiveWorkerSnapshot(now);
    if (snap.activeWorkerIds.size > 0) return;
    if (!this.activationPending && !this.stmts.stmtPendingWorkerSoonInbox.get(rootId)) return;
    void this.processSnapshot(snap, now, 'release', true)
      .catch(err => this.cb.onError?.('root_turn_release_soon_flush', err));
  }

  private postDiscoveryHint(actorId: string, hint: DiscoveryHintPayload, now: number, tx: GroupCommitTx) {
    const piggyback = this.stmts.stmtHasDueSoonInbox.get(actorId, now);
    this.cb.postInboxInTx({
      targetActorId: actorId,
      senderId: 'harness',
      kind: DISCOVERY_HINT_INBOX_KIND,
      refId: null,
      ...(piggyback ? { readUrgency: 'next' as const } : {}),
      payload: { ...hint },
      dedupKey: `${DISCOVERY_HINT_INBOX_KIND}:${actorId}`,
    }, now, tx, 'discovery_hint');
    tx.onCommit(() => {
      // Keep a silence-fallback clock for an empty board. A fallback is
      // allowed once after the cooldown, then stays quiet until new input or
      // a worker wave changes the state.
      const maxNonSweepSeq = Number(
        (this.stmts.stmtMaxNonSweepInboxSeq.get(actorId) as { max_seq: number } | undefined)?.max_seq ?? 0,
      );
      this.lastRemindedByActor.set(actorId, {
        signature: '',
        maxNonSweepSeq,
        remindedAt: now,
        retried: hint.triggerReason === 'silence_fallback',
      });
      this.trackers.get(actorId)?.recordLiveHint();
    });
  }

  private emptyDiscoveryFallbackDue(actorId: string, now: number): boolean {
    const previous = this.lastRemindedByActor.get(actorId);
    if (!previous || previous.signature !== '') return false;
    const maxNonSweepSeq = Number(
      (this.stmts.stmtMaxNonSweepInboxSeq.get(actorId) as { max_seq: number } | undefined)?.max_seq ?? 0,
    );
    if (previous.maxNonSweepSeq !== maxNonSweepSeq) {
      // A new ordinary delivery starts a fresh silence window once it has
      // been handled. Do not inherit the old fallback deadline.
      previous.maxNonSweepSeq = maxNonSweepSeq;
      previous.remindedAt = now;
      previous.retried = false;
      return false;
    }
    return !previous.retried && now - previous.remindedAt >= this.reRemindCooldownMs;
  }

  private queueEmptyDiscoveryFallback(
    actorId: string,
    pending: DiscoveryBatch,
    activeWorkerIssueIds: ReadonlySet<string>,
    now: number,
  ): boolean {
    const tracker = this.trackers.get(actorId);
    if (!tracker) return false;
    const transition = tracker.observe(
      actorId,
      [],
      activeWorkerIssueIds,
      0,
      now,
      'silence_fallback',
      true,
    );
    if (!transition) return false;
    tracker.markTransitionQueued();
    pending.set(actorId, transition);
    return true;
  }

  private async flushPendingWorkerSoonInbox(
    actorId: string,
    pending: DiscoveryBatch,
    now: number,
  ): Promise<boolean> {
    if (this.scheduler.getActiveTurn(actorId)) return false;
    if (!this.scheduler.isActorWakeupEligible(actorId, now)) return false;
    const initial = this.stmts.stmtPendingWorkerSoonInbox.get(actorId) as
      | { seq: number; ref_id: string | null }
      | undefined;
    if (!initial) return false;

    const transition = pending.get(actorId);
    pending.delete(actorId);
    try {
      const flushed = await this.cb.enqueueWrite((tx) => {
        const fresh = this.stmts.stmtPendingWorkerSoonInbox.get(actorId) as
          | { seq: number; ref_id: string | null }
          | undefined;
        if (!fresh || this.cb.canFlushSoon?.(actorId, now) === false) return false;
        const res = this.stmts.stmtFlushWorkerSoonInbox.run(now, actorId);
        if (Number(res.changes) === 0) return false;
        this.stmts.stmtCloseSoonBatch.run(actorId);
        transition?.(hint => this.postDiscoveryHint(actorId, hint, now, tx));
        tx.onCommit(() => {
          this.cb.syncSoonWakeup?.(actorId);
          this.scheduler.notifyExternalWakeup(actorId, {
            reason: 'inbox',
            refId: fresh.ref_id ?? null,
            inboxSeq: Number(fresh.seq),
            now,
            requirePendingInbox: true,
          });
        });
        return true;
      });
      if (flushed) {
        this.totalIdleProjectWakeups += 1;
      }
      return flushed;
    } catch (err) {
      if ((err as Error & { code?: string })?.code === 'FAILED_PRECONDITION') {
        return false;
      }
      throw err;
    }
  }

  private async maybeRemindIdleActor(
    actorId: string,
    pending: DiscoveryBatch,
    readyIssues: Array<{ id: string; title: string; priority: number }>,
    now: number,
    waveCtx: {
      mode: 'zero_workers' | 'wave_drop' | 'autopilot_activation';
      activeWorkers: number;
      previousPeakWorkers: number;
      effectiveCapacity?: number | null;
    } = { mode: 'zero_workers', activeWorkers: 0, previousPeakWorkers: 0 },
  ): Promise<'reminded' | 'skipped' | 'precondition_failed'> {
    const until = readAutopilotUntil(this.db.raw, now);
    if (until === null) return 'skipped';
    const isZeroWorkers = waveCtx.mode === 'zero_workers';
    if (this.stmts.stmtHasPendingIdleSweep.get(actorId)) return 'skipped';
    if (this.hasShortTermScheduledTimer(actorId, now)) {
      if (isZeroWorkers) this.lastRemindedByActor.delete(actorId);
      return 'skipped';
    }
    if (readyIssues.length === 0) {
      // Discovery-disabled leases remain fully silent when there is no ready
      // work. Opted-in leases use the tracker-backed 15-minute fallback below.
      if (isZeroWorkers && !readAutopilotDiscovery(this.db.raw, until)) {
        this.lastRemindedByActor.delete(actorId);
      }
      return 'skipped';
    }

    const readyIssueIds = readyIssues.map((r) => r.id);
    let signature = '';
    let maxNonSweepSeq = 0;
    let retried = false;
    if (isZeroWorkers) {
      signature = readyIssueIds.join(',');
      maxNonSweepSeq = Number(
        (this.stmts.stmtMaxNonSweepInboxSeq.get(actorId) as { max_seq: number } | undefined)?.max_seq ?? 0,
      );
      const prevReminded = this.lastRemindedByActor.get(actorId);
      if (
        prevReminded &&
        prevReminded.signature === signature &&
        prevReminded.maxNonSweepSeq === maxNonSweepSeq
      ) {
        if (prevReminded.retried || now - prevReminded.remindedAt < this.reRemindCooldownMs) return 'skipped';
        // Permit one silence fallback, then require a changed board or new input.
        retried = true;
      }
    }

    const timerTarget = /^[a-zA-Z0-9_.-]+$/.test(actorId) ? actorId : '"$LEAF_ACTOR_ID"';
    const payload =
      waveCtx.mode === 'wave_drop'
        ? {
            projectId: null,
            actorId,
            actorKind: 'root' as const,
            readyIssueIds,
            count: readyIssues.length,
            activeWorkers: waveCtx.activeWorkers,
            previousPeakWorkers: waveCtx.previousPeakWorkers,
            waveTransition: 'concurrency_drop' as const,
            text: `[harness-reminder] Active workers dropped (${waveCtx.previousPeakWorkers} -> ${waveCtx.activeWorkers}), with ${readyIssues.length} unblocked ready issue(s) (${readyIssueIds.join(', ')}). One-shot wave-drain notice.`,
          }
        : waveCtx.mode === 'autopilot_activation'
        ? {
            projectId: null,
            actorId,
            actorKind: 'root' as const,
            readyIssueIds,
            count: readyIssues.length,
            activeWorkers: waveCtx.activeWorkers,
            ...(waveCtx.effectiveCapacity !== null && waveCtx.effectiveCapacity !== undefined
              ? { effectiveCapacity: waveCtx.effectiveCapacity } : {}),
            waveTransition: 'autopilot_activation' as const,
            text: `[harness-reminder] Autopilot activated with ${waveCtx.activeWorkers} active worker(s) and ${readyIssues.length} unblocked ready issue(s) (${readyIssueIds.join(', ')}). Dispatch non-conflicting ready work in isolated worktrees now.`,
          }
        : {
            projectId: null,
            actorId,
            actorKind: 'root' as const,
            readyIssueIds,
            count: readyIssues.length,
            activeWorkers: 0,
            ...(waveCtx.previousPeakWorkers >= 1
              ? {
                  previousPeakWorkers: waveCtx.previousPeakWorkers,
                  waveTransition: 'drained_to_zero' as const,
                }
              : {}),
            text: `[harness-reminder] ${
              waveCtx.previousPeakWorkers >= 1
                ? `Wave drained (${waveCtx.previousPeakWorkers} -> 0 active workers)`
                : '0 active workers'
            }, ${readyIssues.length} unblocked ready issue(s) (${readyIssueIds.join(', ')}), and no active wait or wakeup timer. Dispatch non-conflicting ready work in isolated worktrees now; if an issue truly waits on an external prerequisite or later window, record --blocked-by or --defer-until on it (or schedule an explicit revisit timer via ctx post --to ${timerTarget} --when 10m --body revisit).`,
          };

    const transition = pending.get(actorId);
    pending.delete(actorId);
    try {
      const posted = await this.cb.enqueueWrite((tx) => {
        // A stop or expiry can win while this observation waits for group commit.
        const until = readAutopilotUntil(this.db.raw, Math.max(now, Date.now()));
        if (until === null) {
          transition?.(null);
          return false;
        }
        this.cb.postInboxInTx(
          {
            targetActorId: actorId,
            senderId: 'harness',
            kind: 'idle_sweep',
            refId: readyIssues[0].id,
            payload: { ...payload, text: autopilotDirection(until === AUTOPILOT_CONTINUOUS ? 'continuous' : 'timed', readAutopilotDiscovery(this.db.raw, until)) + ' ' + payload.text },
            dedupKey: `idle_sweep:${actorId}`,
          },
          now,
          tx,
          'idle_sweep',
        );
        transition?.('covered');
        return true;
      });
      if (!posted) return 'skipped';
    } catch (err) {
      if ((err as Error & { code?: string })?.code === 'FAILED_PRECONDITION') {
        if (isZeroWorkers) this.lastRemindedByActor.delete(actorId);
        return 'precondition_failed';
      }
      throw err;
    }
    if (isZeroWorkers) {
      this.lastRemindedByActor.set(actorId, { signature, maxNonSweepSeq, remindedAt: now, retried });
    }
    this.totalIdleProjectWakeups += 1;
    return 'reminded';
  }

  private async evaluateIdleRoots(
    { liveRoots, anyRootBusy, activeWorkerIds, activeWorkerIssueIds }: ActiveWorkerSnapshot,
    now: number,
    pending: DiscoveryBatch,
    activatedRootIds: ReadonlySet<string> = new Set(),
  ) {
    const reminders: Promise<void>[] = [];
    const wokenProjects: string[] = [];
    let sweptCount = 0;
    const activeWorkerCount = activeWorkerIds.size;
    if (!anyRootBusy) {
      // When active workers have drained to 0, flush any undelivered `soon` worker reports
      // immediately so root is woken without waiting out the batch deadline.
      const flushedRootIds = new Set<string>();
      if (activeWorkerCount === 0) {
        for (const root of liveRoots) {
          if (root.status !== 'idle' || this.scheduler.getActiveTurn(root.id)) continue;
          if (!this.stmts.stmtPendingWorkerSoonInbox.get(root.id)) continue;
          flushedRootIds.add(root.id);
          const state = this.getOrCreateRootWaveState(root.id);
          state.pendingObservedPeak = 0;
          state.peakActiveWorkers = 0;
          state.notifiedLow = false;
          this.lastRemindedByActor.delete(root.id);
          reminders.push(
            this.flushPendingWorkerSoonInbox(root.id, pending, now).then((flushed) => {
              if (flushed) wokenProjects.push(root.id);
            }),
          );
        }
      }

      // Sweep idle root coordinator(s):
      // - activeWorkers === 0: standard anti-stall reminder (plus wave-drain metadata when dropping from >= 1 -> 0)
      // - 0 < activeWorkers <= waveLowThreshold after peaking at >= waveHighWatermark: one-shot wave-drain reminder
      // Root only wakes for ready issues not bound to currently active workers.
      const allowAgentWait = activeWorkerCount > 0 && activeWorkerCount <= this.waveLowThreshold;
      const effectiveCapacity = readEffectiveCapacityFromDb(this.db.raw).effectiveCapacity;
      const activationHasSpareCapacity = effectiveCapacity === null
        ? activeWorkerCount <= this.waveLowThreshold
        : effectiveCapacity > 0 && activeWorkerCount < effectiveCapacity;
      const idleRoots = this.stmts.stmtIdleRoots.all(Number(
        allowAgentWait || (activatedRootIds.size > 0 && activationHasSpareCapacity),
      )) as Array<{ id: string }>;
      sweptCount += idleRoots.length;
      if (idleRoots.length > 0) {
        const activeWorkerIdsJson = JSON.stringify([...activeWorkerIds]);
        const activeWorkerIssueIdsJson = JSON.stringify([...activeWorkerIssueIds]);
        for (const root of idleRoots) {
          if (flushedRootIds.has(root.id)) continue;
          if (this.scheduler.getActiveTurn(root.id)) continue;

          // Atomically consume this root's pending peak BEFORE any await so concurrent
          // observeActiveWorkers() calls during the write never get clobbered.
          const state = this.getOrCreateRootWaveState(root.id);
          const consumedPendingPeak = state.pendingObservedPeak;
          state.pendingObservedPeak = 0;

          const effectivePeak = Math.max(state.peakActiveWorkers, consumedPendingPeak, activeWorkerCount);
          const rearmed = Math.max(consumedPendingPeak, activeWorkerCount) >= this.waveHighWatermark;
          const notifiedLow = rearmed ? false : state.notifiedLow;

          if (activeWorkerCount > this.waveLowThreshold) {
            this.lastRemindedByActor.delete(root.id);
            state.peakActiveWorkers = effectivePeak;
            state.notifiedLow = notifiedLow;
            continue;
          }

          if (activeWorkerCount > 0) {
            this.lastRemindedByActor.delete(root.id);
            if (effectiveCapacity !== null && activeWorkerCount >= effectiveCapacity) {
              state.peakActiveWorkers = effectivePeak;
              state.notifiedLow = notifiedLow;
              continue;
            }
            const activation = activatedRootIds.has(root.id) && activationHasSpareCapacity;
            if (activation || (effectivePeak >= this.waveHighWatermark && !notifiedLow)) {
              const waveDrop = !activation;
              state.peakActiveWorkers = activeWorkerCount;
              state.notifiedLow = waveDrop;

              const readyIssues = this.stmts.stmtReadyRootIssues.all(
                root.id,
                root.id,
                activeWorkerIdsJson,
                activeWorkerIssueIdsJson,
                now,
                now,
                now,
              ) as Array<{ id: string; title: string; priority: number }>;

              reminders.push(this.maybeRemindIdleActor(root.id, pending, readyIssues, now, {
                mode: activation ? 'autopilot_activation' : 'wave_drop',
                activeWorkers: activeWorkerCount,
                previousPeakWorkers: effectivePeak,
                effectiveCapacity,
              }).then(outcome => {
                if (outcome === 'reminded') wokenProjects.push(root.id);
                else if (outcome === 'precondition_failed') this.rootWaveStateByActor.delete(root.id);
              }));
            } else {
              state.peakActiveWorkers = activeWorkerCount;
              state.notifiedLow = notifiedLow;
            }
            continue;
          }

          // activeWorkerCount === 0: clear cooldown on >= 1 -> 0 drop so wave completion wakes promptly.
          if (effectivePeak >= 1) {
            this.lastRemindedByActor.delete(root.id);
          }
          state.peakActiveWorkers = 0;
          state.notifiedLow = false;

          const readyIssues = this.stmts.stmtReadyRootIssues.all(
            root.id,
            root.id,
            '[]',
            '[]',
            now,
            now,
            now,
          ) as Array<{ id: string; title: string; priority: number }>;
          const until = readAutopilotUntil(this.db.raw, now);
          const discoveryFallback = Boolean(
            until !== null &&
            readAutopilotDiscovery(this.db.raw, until) &&
            readyIssues.length === 0 &&
            this.emptyDiscoveryFallbackDue(root.id, now) &&
            !this.stmtHasPendingAutopilotNudge.get(root.id),
          );
          if (discoveryFallback && this.queueEmptyDiscoveryFallback(root.id, pending, activeWorkerIssueIds, now)) {
            wokenProjects.push(root.id);
          } else {
            reminders.push(this.maybeRemindIdleActor(root.id, pending, readyIssues, now, {
              mode: 'zero_workers',
              activeWorkers: 0,
              previousPeakWorkers: effectivePeak,
            }).then(outcome => {
              if (outcome === 'reminded') wokenProjects.push(root.id);
            }));
          }
        }
      }
    }

    await Promise.all(reminders);
    return { swept: sweptCount, wokenProjects };
  }

  onAutopilotStarted(): void {
    if (this.closed || readAutopilotUntil(this.db.raw) === null) return;
    this.lastRemindedByActor.clear();
    const now = Date.now();
    void this.processSnapshot(this.collectActiveWorkerSnapshot(now), now, 'activation', true)
      .catch(err => this.cb.onError?.('idle_sweep', err));
  }

  // Commit hooks only need to bring the next check forward. A stale deadline
  // after cancellation or postponement is harmless: the database decides who wakes.
  onIssueScheduled(deferUntil: number | null, meta: Record<string, unknown>): void {
    const at = deferUntil ?? (meta.stage === 'parked' ? extractRevisitAtMs(meta) : null);
    if (at !== null && at > 0) this.armRevisit(at);
  }

  scheduleNextRevisit(after = 0): void {
    if (this.closed) return;
    const row = this.stmts.stmtNextIssueDefer.get(after) as { at: number | null };
    let next = row.at;
    for (const { meta } of this.stmts.stmtParkedDeadlines.iterate()) {
      const at = extractRevisitAtMs(parseJsonObject(String(meta)));
      if (at !== null && at > after && (next === null || at < next)) next = at;
    }
    if (next !== null) this.armRevisit(next);
  }

  private armRevisit(at: number): void {
    if (!this.started || this.closed || (this.revisitTimer && this.revisitTimer.at <= at)) return;
    if (this.revisitTimer) clearTimeout(this.revisitTimer.timer);
    const timer = setTimeout(() => {
      this.revisitTimer = null;
      if (this.closed) return;
      const now = Date.now();
      if (now < at) return this.armRevisit(at); // long delay or clock adjustment
      void this.wakeRevisits(now).then(ids => {
        // Continue full batches. Otherwise leave already-due, ineligible rows to
        // idle_sweep so a blocked issue cannot spin or hide the next deadline.
        this.scheduleNextRevisit(ids.length >= REVISIT_WAKE_LIMIT ? 0 : now);
      }).catch(err => {
        this.cb.onError?.('issue.revisit', err);
        this.armRevisit(Date.now() + 1_000);
      });
    }, Math.min(2_147_483_647, Math.max(1, at - Date.now())));
    this.revisitTimer = { at, timer: timer.unref() };
  }

  private async wakeRevisits(now: number): Promise<string[]> {
    const { revisitedIssues, wakeups } = await wakeDueDeferredAndParkedIssues(
      {
        db: this.db,
        scheduler: this.scheduler,
        stmts: this.stmts,
        enqueueWrite: this.cb.enqueueWrite,
        postInboxInTx: this.cb.postInboxInTx,
      },
      now,
    );
    this.totalIdleProjectWakeups += wakeups;
    return revisitedIssues;
  }

  async sweepIdleProjects(
    now: number = Date.now(),
  ): Promise<{ swept: number; wokenProjects: string[]; revisitedIssues: string[] }> {
    if (this.closed) return { swept: 0, wokenProjects: [], revisitedIssues: [] };
    this.totalIdleSweeps += 1;

    const snap = this.collectActiveWorkerSnapshot(now);
    this.recordPeakForLiveRoots(snap.liveRoots, snap.activeWorkerIds.size);
    const { swept, wokenProjects } = await this.processSnapshot(snap, now, 'sweep', true);

    // 2 & 3. Wake deferred issues (defer_until <= now) and legacy parked revisit issues
    const revisitedIssues = await this.wakeRevisits(now);

    // 4. Bounded periodic retention GC (sync_actions, consumed inbox, 1-turn idle & old terminal workers)
    if (
      this.retentionGc.opts.intervalMs > 0 &&
      (this.lastRetentionGcAt === 0 || now - this.lastRetentionGcAt >= this.retentionGc.opts.intervalMs)
    ) {
      try {
        await this.runRetentionGc(now);
      } catch (err) {
        this.cb.onError?.('retention_gc', err);
      }
    }

    return { swept, wokenProjects, revisitedIssues };
  }

  async runRetentionGc(now: number = Date.now()): Promise<RetentionGcRunResult> {
    if (this.retentionGcInFlight) return this.retentionGcInFlight;
    this.lastRetentionGcAt = now;
    const runPromise = (async () => {
      const res = await this.retentionGc.runCycle(
        this.cb.enqueueWrite,
        now,
        (actorId) => Boolean(this.scheduler.getActiveTurn(actorId)),
        this.cb.onActorClosed,
        (actorId) => {
          this.scheduler.forgetActor(actorId);
          this.lastRemindedByActor.delete(actorId);
          this.rootWaveStateByActor.delete(actorId);
          for (const tracker of this.trackers.values()) tracker.forgetActor(actorId);
        },
      );
      this.totalRetentionGcRuns += 1;
      this.totalSyncActionsPruned += res.syncActionsPruned;
      this.totalConsumedInboxPruned += res.consumedInboxPruned;
      this.totalIdleWorkersClosed += res.idleWorkersClosed;
      this.totalTerminalWorkersDeleted += res.terminalWorkersDeleted;
      return res;
    })();
    this.retentionGcInFlight = runPromise;
    try {
      return await runPromise;
    } finally {
      if (this.retentionGcInFlight === runPromise) {
        this.retentionGcInFlight = null;
      }
    }
  }

  getMetrics(): {
    totalIdleSweeps: number;
    totalIdleProjectWakeups: number;
    totalRetentionGcRuns: number;
    totalSyncActionsPruned: number;
    totalConsumedInboxPruned: number;
    totalIdleWorkersClosed: number;
    totalTerminalWorkersDeleted: number;
  } {
    return {
      totalIdleSweeps: this.totalIdleSweeps,
      totalIdleProjectWakeups: this.totalIdleProjectWakeups,
      totalRetentionGcRuns: this.totalRetentionGcRuns,
      totalSyncActionsPruned: this.totalSyncActionsPruned,
      totalConsumedInboxPruned: this.totalConsumedInboxPruned,
      totalIdleWorkersClosed: this.totalIdleWorkersClosed,
      totalTerminalWorkersDeleted: this.totalTerminalWorkersDeleted,
    };
  }
}

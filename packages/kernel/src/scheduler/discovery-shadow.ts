import type { StatementSync } from 'node:sqlite';
import { AUTOPILOT_CONTINUOUS, autopilotDirection, readAutopilotDiscovery, readAutopilotUntil } from '../../../store/src/index.ts';
import { configureDiscoveryInTx, DISCOVERY_HINT_STATE_META_KEY } from './autopilot.ts';
import type { KernelDb } from '../store/db.ts';
import { tryPrepareStmt } from '../store/schema.ts';
import type { TurnScheduler } from './turn-scheduler.ts';
import { readEffectiveCapacityFromDb } from './capacity-snapshot.ts';
import { READY_ISSUE_OWNER_CLEARANCE_SQL, READY_ISSUE_SCHEDULE_AND_DEPS_SQL } from './idle-sweep-sql.ts';

export const DISCOVERY_TRIGGER_SHADOW_META_KEY = 'discovery_trigger_shadow';
export { DISCOVERY_HINT_STATE_META_KEY };
export const DISCOVERY_HINT_INBOX_KIND = 'discovery_hint';
export const DEFAULT_DISCOVERY_PEAK_WINDOW_MS = 30 * 60_000;
export const DEFAULT_DISCOVERY_DISPATCH_WINDOW_MS = 10 * 60_000;
export const DEFAULT_DISCOVERY_RUNNING_DURATION_MS = 5 * 60_000;
export const DEFAULT_DISCOVERY_SHADOW_MAX_PERSISTED = 200;

export type DiscoveryShadowRule = 'A' | 'B';

export interface DiscoveryShadowEvent {
  rootId?: string;
  event: 'discovery_trigger_shadow';
  ts: number;
  rule: DiscoveryShadowRule;
  active: number;
  peakActive30m: number;
  readyTodoCount: number;
  recentDispatch10m: number;
  running5mCount: number;
  halfRunning5m: boolean;
  reviewActiveCount: number;
  halfReviewOrRework: boolean;
}

export interface DiscoveryHintPayload {
  event: 'discovery_hint';
  ts: number;
  rules: DiscoveryShadowRule[];
  triggerReason: string;
  activeWorkers: number;
  /** Historical wire name. Live hints report the wave peak, frozen until refill. */
  peakWorkers30m: number;
  effectiveCapacity?: number | null;
  readyTodoCount: number;
  recentDispatch10m: number;
  running5mCount: number;
  reviewActiveCount: number;
  text: string;
}

export interface BuildDiscoveryHintOptions {
  effectiveCapacity?: number | null;
  mode?: 'timed' | 'continuous';
  triggerReason?: 'drained_to_zero' | 'autopilot_activation' | 'silence_fallback';
}

export interface DiscoveryShadowOptions {
  peakWindowMs?: number;
  dispatchWindowMs?: number;
  runningDurationMs?: number;
  liveHintEnabled?: boolean;
  maxPersistedEvents?: number;
  logStream?: { write: (chunk: string) => unknown };
}

interface Wave {
  peak: number;
  phase: 'armed' | 'drained';
  baselineMaxIssueNum?: number;
  consecutiveEmptyDiscoveryRounds?: number;
}

function observeWave(prior: Wave | undefined, active: number, observed: number): Wave {
  if (!prior || prior.phase !== 'drained') {
    return { phase: 'armed', peak: Math.max(prior?.peak ?? 0, observed) };
  }
  return active > 0 ? { phase: 'armed', peak: active } : { phase: 'drained', peak: prior.peak };
}

export function buildDiscoveryHint(
  events: ReadonlyArray<DiscoveryShadowEvent>,
  opts: BuildDiscoveryHintOptions = {},
): DiscoveryHintPayload | null {
  const triggerReason = opts.triggerReason ?? 'drained_to_zero';
  const rawCap = opts.effectiveCapacity;
  const effectiveCapacity =
    typeof rawCap === 'number' && Number.isFinite(rawCap) && rawCap > 0
      ? Math.floor(rawCap)
      : null;

  const sample = events.find((ev) => ev.rule === 'A' && ev.readyTodoCount === 0 &&
    (triggerReason === 'autopilot_activation' ?
      (effectiveCapacity === null || ev.active < effectiveCapacity) : ev.active === 0));
  if (!sample) return null;

  const summary = `Autopilot idle check (${triggerReason}): active=${sample.active} workers, ready_todo=${sample.readyTodoCount}.`;
  const text = opts.mode ? `${summary} ${autopilotDirection(opts.mode, true)}` : summary;

  return {
    event: 'discovery_hint',
    ts: sample.ts,
    rules: ['A'],
    triggerReason,
    activeWorkers: sample.active,
    peakWorkers30m: sample.peakActive30m,
    ...(effectiveCapacity !== null ? { effectiveCapacity } : {}),
    readyTodoCount: sample.readyTodoCount,
    recentDispatch10m: sample.recentDispatch10m,
    running5mCount: sample.running5mCount,
    reviewActiveCount: sample.reviewActiveCount,
    text,
  };
}

export interface ActiveDirectWorkerSample {
  id: string;
  status: string;
  updated_at: number;
}

const BRIEF_EXCERPT_MAX_CHARS = 200;

/**
 * Cheap heuristic matching Astra's 7-day backtest review/rework classification
 * on the first ~200 chars of a root-sent delegate/message brief (0 model calls).
 */
const REVIEW_OR_REWORK_RE =
  /冷审|审阅|审查|修订|返修|独立[\s\S]*审|no[\s_-]?go|复审|盲审|adversarial|review|(?:^|[^a-z0-9])r[1-9]\b|打回|修净/i;

export function isReviewOrReworkBrief(text: string | null | undefined): boolean {
  if (typeof text !== 'string' || text.length === 0) return false;
  return REVIEW_OR_REWORK_RE.test(text.slice(0, BRIEF_EXCERPT_MAX_CHARS));
}

function tryPrepare(db: KernelDb, sql: string): StatementSync | null {
  return tryPrepareStmt(db.raw, sql);
}

function normalizeNonNegativeMs(raw: number | undefined, fallback: number): number {
  return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? raw : fallback;
}

function normalizePositiveInt(raw: number | undefined, fallback: number): number {
  return typeof raw === 'number' && Number.isInteger(raw) && raw >= 1 ? raw : fallback;
}

const BRIEF_EXCERPT_SQL = `
  substr(
    CASE
      WHEN json_valid(ib.payload) THEN COALESCE(
        json_extract(ib.payload, '$.goal'),
        json_extract(ib.payload, '$.body'),
        json_extract(ib.payload, '$.text'),
        json_extract(ib.payload, '$.message'),
        ''
      )
      ELSE ib.payload
    END,
    1,
    ${BRIEF_EXCERPT_MAX_CHARS}
  )
`;

/** One tracker per live root. Only diagnostic events use the sliding peak. */
export class DiscoveryShadowTracker {
  private readonly db: KernelDb;
  private readonly scheduler: TurnScheduler;
  private readonly peakWindowMs: number;
  private readonly dispatchWindowMs: number;
  private readonly runningDurationMs: number;
  private readonly liveHintEnabled: boolean;
  private readonly maxPersistedEvents: number;
  private readonly logStream: { write: (chunk: string) => unknown };

  private readonly stmtMaxIssueNum: StatementSync;
  private readonly stmtReadyTodoCount: StatementSync;
  private readonly stmtRecentDelegates: StatementSync;
  private readonly stmtLatestBriefByWorkers: StatementSync;
  private readonly stmtRunningAttemptStartedAt: StatementSync | null;
  private readonly stmtGetMeta: StatementSync | null;
  private readonly stmtUpsertMeta: StatementSync | null;
  private readonly stmtHasPendingDiscoveryHint: StatementSync | null;

  /** Monotonic decreasing deque of `{ ts, count }` for exact O(1) 30m sliding-window peak. */
  private readonly peakDeque: Array<{ ts: number; count: number }> = [];
  /** Continuous running start timestamp per currently active direct child worker. */
  private readonly runningSinceByWorker = new Map<string, number>();
  private cachedHintState: {
    rawVal: string | null;
    waves: Map<string, Wave>;
  } | null = null;
  private inFlightTransitions = 0;
  private matched = 0;
  private totalLiveHintsEmitted = 0;
  private readonly totalEventsByRule: Record<DiscoveryShadowRule, number> = {
    A: 0,
    B: 0,
  };

  constructor(
    db: KernelDb,
    scheduler: TurnScheduler,
    opts: DiscoveryShadowOptions = {},
  ) {
    this.db = db;
    this.scheduler = scheduler;
    this.peakWindowMs = normalizeNonNegativeMs(opts.peakWindowMs, DEFAULT_DISCOVERY_PEAK_WINDOW_MS);
    this.dispatchWindowMs = normalizeNonNegativeMs(
      opts.dispatchWindowMs,
      DEFAULT_DISCOVERY_DISPATCH_WINDOW_MS,
    );
    this.runningDurationMs = normalizeNonNegativeMs(
      opts.runningDurationMs,
      DEFAULT_DISCOVERY_RUNNING_DURATION_MS,
    );
    this.liveHintEnabled = opts.liveHintEnabled !== false;
    this.maxPersistedEvents = normalizePositiveInt(
      opts.maxPersistedEvents,
      DEFAULT_DISCOVERY_SHADOW_MAX_PERSISTED,
    );
    this.logStream = opts.logStream ?? process.stdout;

    this.stmtMaxIssueNum = db.raw.prepare('SELECT COALESCE(MAX(num), 0) AS num FROM issues');
    this.stmtReadyTodoCount = db.raw.prepare(`
      SELECT COUNT(*) AS count
      FROM issues i
      WHERE i.status = 'todo'
        ${READY_ISSUE_OWNER_CLEARANCE_SQL}
        AND (
          i.assignee_id IS NULL
          OR TRIM(i.assignee_id) = ''
          OR i.assignee_id = ?
        )
        AND i.id NOT IN (SELECT value FROM json_each(?))
        ${READY_ISSUE_SCHEDULE_AND_DEPS_SQL}
    `);

    this.stmtRecentDelegates = db.raw.prepare(`
      SELECT ib.seq, ${BRIEF_EXCERPT_SQL} AS brief_excerpt
      FROM inbox ib
      JOIN actors w ON w.id = ib.target_actor_id
      WHERE ib.kind = 'delegate'
        AND ib.sender_id = ?
        AND w.kind = 'worker'
        AND w.parent_id = ib.sender_id
        AND ib.created_at > ?
        AND ib.created_at <= ?
      ORDER BY ib.seq DESC
      LIMIT 200
    `);

    this.stmtLatestBriefByWorkers = db.raw.prepare(`
      SELECT a.value AS actor_id,
        (
          SELECT ${BRIEF_EXCERPT_SQL}
          FROM inbox ib
          WHERE ib.target_actor_id = a.value
            AND ib.sender_id = ?
            AND ib.kind IN ('delegate', 'message')
            AND ib.created_at <= ?
          ORDER BY ib.seq DESC
          LIMIT 1
        ) AS brief_excerpt
      FROM json_each(?) a
    `);

    this.stmtRunningAttemptStartedAt = tryPrepare(
      db,
      `SELECT started_at FROM turn_attempts WHERE actor_id = ? AND status = 'running' LIMIT 1`,
    );
    this.stmtGetMeta = tryPrepare(db, `SELECT val FROM kernel_meta WHERE key = ? LIMIT 1`);
    this.stmtUpsertMeta = tryPrepare(
      db,
      `INSERT INTO kernel_meta (key, val, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET val = excluded.val, updated_at = excluded.updated_at`,
    );
    this.stmtHasPendingDiscoveryHint = tryPrepare(
      db,
      `SELECT 1 AS ok FROM inbox
       WHERE target_actor_id = ? AND kind = 'discovery_hint' AND drained_at IS NULL
       LIMIT 1`,
    );
  }

  private prunePeakDeque(now: number): void {
    const cutoff = now - this.peakWindowMs;
    while (this.peakDeque.length > 0 && this.peakDeque[0]!.ts < cutoff) {
      this.peakDeque.shift();
    }
  }

  private pushPeakSample(now: number, count: number): number {
    this.prunePeakDeque(now);
    const normalized = Math.max(0, Math.floor(count));
    while (this.peakDeque.length > 0 && this.peakDeque[this.peakDeque.length - 1]!.count <= normalized) {
      this.peakDeque.pop();
    }
    this.peakDeque.push({ ts: now, count: normalized });
    return this.peakDeque[0]?.count ?? 0;
  }

  private resolveRunningSince(worker: ActiveDirectWorkerSample, now: number): number {
    const activeTurn = this.scheduler.getActiveTurn(worker.id);
    if (activeTurn && Number.isFinite(activeTurn.startedAt) && activeTurn.startedAt <= now) {
      return activeTurn.startedAt;
    }
    const tracked = this.runningSinceByWorker.get(worker.id);
    if (tracked !== undefined && tracked <= now) {
      return tracked;
    }
    if (this.stmtRunningAttemptStartedAt) {
      try {
        const row = this.stmtRunningAttemptStartedAt.get(worker.id) as
          | { started_at?: number }
          | undefined;
        if (typeof row?.started_at === 'number' && Number.isFinite(row.started_at) && row.started_at <= now) {
          return row.started_at;
        }
      } catch {
        // Fallback below if turn_attempts is unavailable.
      }
    }
    if (
      worker.status === 'running' &&
      typeof worker.updated_at === 'number' &&
      Number.isFinite(worker.updated_at) &&
      worker.updated_at > 0 &&
      worker.updated_at <= now
    ) {
      return worker.updated_at;
    }
    return now;
  }

  private syncRunningWorkers(
    activeDirectWorkers: ReadonlyArray<ActiveDirectWorkerSample>,
    now: number,
  ): void {
    const activeSet = new Set<string>();
    for (const w of activeDirectWorkers) {
      activeSet.add(w.id);
      const startedAt = this.resolveRunningSince(w, now);
      this.runningSinceByWorker.set(w.id, startedAt);
    }
    for (const trackedId of this.runningSinceByWorker.keys()) {
      if (!activeSet.has(trackedId)) {
        this.runningSinceByWorker.delete(trackedId);
      }
    }
  }

  private sample(
    rootId: string,
    activeDirectWorkers: ReadonlyArray<ActiveDirectWorkerSample>,
    activeWorkerIssueIds: ReadonlySet<string>,
    now: number,
    peakActive30m: number,
  ): DiscoveryShadowEvent {
    const active = activeDirectWorkers.length;
    const activeWorkerIssueIdsJson = JSON.stringify([...activeWorkerIssueIds]);

    const readyRow = this.stmtReadyTodoCount.get(
      now,
      rootId,
      activeWorkerIssueIdsJson,
      now,
      now,
      now,
    ) as { count?: number } | undefined;
    const readyTodoCount = Number(readyRow?.count ?? 0);

    const recentDelegates = this.stmtRecentDelegates.all(
      rootId,
      now - this.dispatchWindowMs,
      now,
    ) as Array<{ seq: number; brief_excerpt: string | null }>;
    let recentDispatch10m = 0;
    for (const row of recentDelegates) {
      if (!isReviewOrReworkBrief(row.brief_excerpt)) {
        recentDispatch10m += 1;
      }
    }

    let running5mCount = 0;
    for (const w of activeDirectWorkers) {
      const startedAt = this.runningSinceByWorker.get(w.id) ?? now;
      if (now - startedAt >= this.runningDurationMs) {
        running5mCount += 1;
      }
    }
    const halfRunning5m = active > 0 && running5mCount * 2 >= active;

    let reviewActiveCount = 0;
    if (active > 0) {
      const activeWorkerIdsJson = JSON.stringify(activeDirectWorkers.map((w) => w.id));
      const briefRows = this.stmtLatestBriefByWorkers.all(
        rootId,
        now,
        activeWorkerIdsJson,
      ) as Array<{ actor_id: string; brief_excerpt: string | null }>;
      for (const row of briefRows) {
        if (isReviewOrReworkBrief(row.brief_excerpt)) {
          reviewActiveCount += 1;
        }
      }
    }
    const halfReviewOrRework = active > 0 && reviewActiveCount * 2 >= active;

    return {
      rootId,
      rule: 'A',
      event: 'discovery_trigger_shadow',
      ts: now,
      active,
      peakActive30m,
      readyTodoCount,
      recentDispatch10m,
      running5mCount,
      halfRunning5m,
      reviewActiveCount,
      halfReviewOrRework,
    };
  }

  private evaluateAndEmit(sample: DiscoveryShadowEvent): DiscoveryShadowEvent[] {
    const { active, peakActive30m, readyTodoCount, recentDispatch10m, halfRunning5m, halfReviewOrRework } = sample;
    const a = active <= Math.floor(peakActive30m / 2);
    const b = readyTodoCount + recentDispatch10m < peakActive30m &&
      (active === 0 || halfRunning5m || halfReviewOrRework);
    const matches = Number(a) | (Number(b) << 1);
    const rising = matches & ~this.matched;
    this.matched = matches;
    const fired: DiscoveryShadowEvent[] = [];
    if (rising & 1) fired.push(sample);
    if (rising & 2) fired.push({ ...sample, rule: 'B' });

    for (const ev of fired) {
      this.totalEventsByRule[ev.rule]++;
      try {
        this.logStream.write(`${JSON.stringify(ev)}\n`);
      } catch {
        // Never disrupt idle sweep on log stream write errors.
      }
    }

    return fired;
  }

  /**
   * Appends fired shadow events into a bounded JSON array stored in
   * `kernel_meta['discovery_trigger_shadow']` so operators can query them via `ctx sql`.
   */
  private persistEventsInTx(events: ReadonlyArray<DiscoveryShadowEvent>, now: number): void {
    if (events.length === 0 || !this.stmtGetMeta || !this.stmtUpsertMeta) return;
    let existing: DiscoveryShadowEvent[] = [];
    try {
      const row = this.stmtGetMeta.get(DISCOVERY_TRIGGER_SHADOW_META_KEY) as
        | { val: string }
        | undefined;
      if (row?.val) {
        const parsed = JSON.parse(row.val) as unknown;
        if (Array.isArray(parsed)) {
          existing = parsed as DiscoveryShadowEvent[];
        }
      }
    } catch {
      existing = [];
    }
    const combined = [...existing, ...events];
    const trimmed =
      combined.length > this.maxPersistedEvents
        ? combined.slice(combined.length - this.maxPersistedEvents)
        : combined;
    this.stmtUpsertMeta.run(DISCOVERY_TRIGGER_SHADOW_META_KEY, JSON.stringify(trimmed), now);
  }

  // Terminal boundaries may remove multiple workers before their releases
  // arrive. A drained snapshot clears membership even if a lease is still held.
  wasActive(workerId: string): boolean {
    return this.runningSinceByWorker.has(workerId);
  }

  markTransitionQueued(): void {
    this.inFlightTransitions += 1;
  }

  markTransitionSettled(): void {
    if (this.inFlightTransitions > 0) this.inFlightTransitions -= 1;
  }

  private readCachedHintState(): {
    rawVal: string | null;
    waves: Map<string, Wave>;
  } {
    const row = this.stmtGetMeta?.get(DISCOVERY_HINT_STATE_META_KEY) as { val: string } | undefined;
    const rawVal = row?.val ?? null;
    if (this.cachedHintState && this.cachedHintState.rawVal === rawVal) {
      return this.cachedHintState;
    }
    let waves = new Map<string, Wave>();
    if (rawVal !== null) {
      try {
        const parsed = JSON.parse(rawVal);
        if (parsed?.roots && typeof parsed.roots === 'object') {
          waves = new Map(Object.entries(parsed.roots as Record<string, Wave>));
        }
      } catch {
        /* Invalid metadata starts a fresh observation. */
      }
    }
    const snapshot = { rawVal, waves };
    this.cachedHintState = snapshot;
    return snapshot;
  }

  // Capture observations synchronously. The group commit queue serializes the
  // returned transitions, including rapid refills and releases between sweeps.
  observe(
    rootId: string,
    workers: ActiveDirectWorkerSample[],
    issueIds: ReadonlySet<string>,
    observed: number,
    now: number,
    mode: 'start' | 'release' | 'sweep' | 'activation' | 'silence_fallback',
    diagnostics: boolean,
  ): ((post: ((hint: DiscoveryHintPayload) => void) | 'covered' | null) => void) | null {
    const active = workers.length;
    this.syncRunningWorkers(workers, now);
    const recentPeak = this.pushPeakSample(now, observed);
    if (recentPeak < 2) this.matched = 0;
    else if (active > Math.floor(recentPeak / 2)) this.matched &= ~1; // Refills can occur between diagnostic evaluations.
    const sample = diagnostics && recentPeak >= 2
      ? this.sample(rootId, workers, issueIds, now, recentPeak) : null;
    const events = sample ? this.evaluateAndEmit(sample) : [];

    if (events.length === 0) {
      if (!this.liveHintEnabled || !this.stmtGetMeta || !this.stmtUpsertMeta) return null;
      if (this.inFlightTransitions === 0) {
        if (!readAutopilotDiscovery(this.db.raw, readAutopilotUntil(this.db.raw, Math.max(now, Date.now())))) return null;
        const cachedState = this.readCachedHintState();
        const prior = cachedState.waves.get(rootId);
        let { peak, phase } = observeWave(prior, active, observed);
        const canSkipStart = mode === 'start';
        const canSkipSteadyNonStart =
          mode !== 'activation' &&
          mode !== 'silence_fallback' &&
          (active > 0 || (phase === 'drained' && peak === 0));
        if (canSkipStart || canSkipSteadyNonStart) {
          if (!active) {
            phase = 'drained';
          }
          const unchanged = prior ? prior.phase === phase && prior.peak === peak : !peak;
          if (unchanged) return null;
        }
      }
    }

    return (post: ((hint: DiscoveryHintPayload) => void) | 'covered' | null) => {
      this.persistEventsInTx(events, now);
      if (!this.liveHintEnabled || !this.stmtGetMeta || !this.stmtUpsertMeta) return;
      const until = readAutopilotUntil(this.db.raw, Math.max(now, Date.now()));
      if (until === null || !readAutopilotDiscovery(this.db.raw, until)) return;
      const leaseMode = until === AUTOPILOT_CONTINUOUS ? 'continuous' : 'timed';
      const state = this.readCachedHintState();
      const prior = state.waves.get(rootId);
      let { peak, phase } = observeWave(prior, active, observed);

      let baselineMaxIssueNum = prior?.baselineMaxIssueNum;
      let consecutiveEmptyDiscoveryRounds = prior?.consecutiveEmptyDiscoveryRounds ?? 0;
      const hasPendingHint = (!active || mode === 'activation') && this.stmtHasPendingDiscoveryHint?.get(rootId);
      // Only a real refill and drain following a consumed hint completes a
      // discovery round. Repeated polls and ordinary work before the first
      // hint never consume the budget. Count even issues closed mid-round.
      if (!active && peak > 0 && mode !== 'start' && !hasPendingHint && baselineMaxIssueNum !== undefined) {
        consecutiveEmptyDiscoveryRounds = Number(this.stmtMaxIssueNum.get()!.num) > baselineMaxIssueNum
          ? 0 : consecutiveEmptyDiscoveryRounds + 1;
        baselineMaxIssueNum = undefined;
        if (consecutiveEmptyDiscoveryRounds >= 2) {
          configureDiscoveryInTx(this.db.raw, now, until, until, false);
          return;
        }
      }

      // Emit a one-shot anti-stall discovery_hint when workers drain to zero,
      // or immediately on activation while spare capacity remains.
      // Retain an unserved peak while root is held or ready todos still exist.
      const activationWithSpare = active > 0 && mode === 'activation';
      const silenceFallback = mode === 'silence_fallback';
      if ((!active && (peak >= 1 || mode === 'activation' || silenceFallback) || activationWithSpare) && mode !== 'start') {
        if (post === 'covered') {
          peak = 0;
        } else if (post) {
          if (hasPendingHint) {
            peak = 0;
          } else {
            const current = sample ?? this.sample(rootId, workers, issueIds, now, recentPeak);
            if (current.readyTodoCount === 0) {
              const effectiveCapacity = readEffectiveCapacityFromDb(this.db.raw).effectiveCapacity;
              const hint = buildDiscoveryHint(
                [{ ...current, peakActive30m: peak }],
                {
                  effectiveCapacity,
                  mode: leaseMode,
                  triggerReason: activationWithSpare
                    ? 'autopilot_activation'
                    : silenceFallback
                    ? 'silence_fallback'
                    : 'drained_to_zero',
                },
              );
              if (hint) {
                baselineMaxIssueNum = Number(this.stmtMaxIssueNum.get()!.num);
                post(hint);
                peak = 0;
              }
            }
          }
        }
      }

      if (!active) {
        phase = 'drained';
      }
      if ((prior ? prior.phase === phase && prior.peak === peak : !peak) &&
          prior?.baselineMaxIssueNum === baselineMaxIssueNum &&
          (prior?.consecutiveEmptyDiscoveryRounds ?? 0) === consecutiveEmptyDiscoveryRounds) return;
      const waves = new Map(state.waves);
      waves.set(rootId, { peak, phase, baselineMaxIssueNum, consecutiveEmptyDiscoveryRounds });
      const nextRawVal = JSON.stringify({ roots: Object.fromEntries(waves) });
      this.stmtUpsertMeta.run(DISCOVERY_HINT_STATE_META_KEY, nextRawVal, now);
      this.cachedHintState = { rawVal: nextRawVal, waves };
    };
  }

  recordLiveHint(): void {
    this.totalLiveHintsEmitted++;
  }

  forgetActor(actorId: string): void {
    this.runningSinceByWorker.delete(actorId);
  }

  getPeakActive30m(now: number): number {
    this.prunePeakDeque(now);
    return this.peakDeque[0]?.count ?? 0;
  }

  getStats(): { totalRuleA: number; totalRuleB: number; totalLiveHints: number } {
    return {
      totalRuleA: this.totalEventsByRule.A,
      totalRuleB: this.totalEventsByRule.B,
      totalLiveHints: this.totalLiveHintsEmitted,
    };
  }
}

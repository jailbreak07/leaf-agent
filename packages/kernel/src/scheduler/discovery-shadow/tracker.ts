import { AUTOPILOT_CONTINUOUS, readAutopilotDiscovery, readAutopilotUntil } from "../../../../store/src/index.ts";
import { configureDiscoveryInTx, DISCOVERY_HINT_STATE_META_KEY } from "../autopilot.ts";
import { readEffectiveCapacityFromDb } from "../capacity-snapshot.ts";
import type { DiscoveryHintPayload, DiscoveryShadowEvent, ActiveDirectWorkerSample, Wave } from "./types.ts";
import { buildDiscoveryHint, isReviewOrReworkBrief, observeWave, DISCOVERY_TRIGGER_SHADOW_META_KEY } from "./types.ts";
import { DiscoveryShadowBase } from "./base.ts";

export class DiscoveryShadowTracker extends DiscoveryShadowBase {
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
        const row = this.stmtRunningAttemptStartedAt.get(worker.id) as { started_at?: number } | undefined;
        if (typeof row?.started_at === "number" && Number.isFinite(row.started_at) && row.started_at <= now) {
          return row.started_at;
        }
      } catch {
        // Fallback below if turn_attempts is unavailable.
      }
    }
    if (
      worker.status === "running" &&
      typeof worker.updated_at === "number" &&
      Number.isFinite(worker.updated_at) &&
      worker.updated_at > 0 &&
      worker.updated_at <= now
    ) {
      return worker.updated_at;
    }
    return now;
  }

  private syncRunningWorkers(activeDirectWorkers: ReadonlyArray<ActiveDirectWorkerSample>, now: number): void {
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

    const readyRow = this.stmtReadyTodoCount.get(now, rootId, activeWorkerIssueIdsJson, now, now, now) as { count?: number } | undefined;
    const readyTodoCount = Number(readyRow?.count ?? 0);

    const recentDelegates = this.stmtRecentDelegates.all(rootId, now - this.dispatchWindowMs, now) as Array<{
      seq: number;
      brief_excerpt: string | null;
    }>;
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
      const briefRows = this.stmtLatestBriefByWorkers.all(rootId, now, activeWorkerIdsJson) as Array<{
        actor_id: string;
        brief_excerpt: string | null;
      }>;
      for (const row of briefRows) {
        if (isReviewOrReworkBrief(row.brief_excerpt)) {
          reviewActiveCount += 1;
        }
      }
    }
    const halfReviewOrRework = active > 0 && reviewActiveCount * 2 >= active;

    return {
      rootId,
      rule: "A",
      event: "discovery_trigger_shadow",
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
    const b = readyTodoCount + recentDispatch10m < peakActive30m && (active === 0 || halfRunning5m || halfReviewOrRework);
    const matches = Number(a) | (Number(b) << 1);
    const rising = matches & ~this.matched;
    this.matched = matches;
    const fired: DiscoveryShadowEvent[] = [];
    if (rising & 1) fired.push(sample);
    if (rising & 2) fired.push({ ...sample, rule: "B" });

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
      const row = this.stmtGetMeta.get(DISCOVERY_TRIGGER_SHADOW_META_KEY) as { val: string } | undefined;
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
    const trimmed = combined.length > this.maxPersistedEvents ? combined.slice(combined.length - this.maxPersistedEvents) : combined;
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
        if (parsed?.roots && typeof parsed.roots === "object") {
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
    mode: "start" | "release" | "sweep" | "activation" | "silence_fallback",
    diagnostics: boolean,
  ): ((post: ((hint: DiscoveryHintPayload) => void) | "covered" | null) => void) | null {
    const active = workers.length;
    this.syncRunningWorkers(workers, now);
    const recentPeak = this.pushPeakSample(now, observed);
    if (recentPeak < 2) this.matched = 0;
    else if (active > Math.floor(recentPeak / 2)) this.matched &= ~1; // Refills can occur between diagnostic evaluations.
    const sample = diagnostics && recentPeak >= 2 ? this.sample(rootId, workers, issueIds, now, recentPeak) : null;
    const events = sample ? this.evaluateAndEmit(sample) : [];

    if (events.length === 0) {
      if (!this.liveHintEnabled || !this.stmtGetMeta || !this.stmtUpsertMeta) return null;
      if (this.inFlightTransitions === 0) {
        if (!readAutopilotDiscovery(this.db.raw, readAutopilotUntil(this.db.raw, Math.max(now, Date.now())))) return null;
        const cachedState = this.readCachedHintState();
        const prior = cachedState.waves.get(rootId);
        let { peak, phase } = observeWave(prior, active, observed);
        const canSkipStart = mode === "start";
        const canSkipSteadyNonStart =
          mode !== "activation" && mode !== "silence_fallback" && (active > 0 || (phase === "drained" && peak === 0));
        if (canSkipStart || canSkipSteadyNonStart) {
          if (!active) {
            phase = "drained";
          }
          const unchanged = prior ? prior.phase === phase && prior.peak === peak : !peak;
          if (unchanged) return null;
        }
      }
    }

    return (post: ((hint: DiscoveryHintPayload) => void) | "covered" | null) => {
      this.persistEventsInTx(events, now);
      if (!this.liveHintEnabled || !this.stmtGetMeta || !this.stmtUpsertMeta) return;
      const until = readAutopilotUntil(this.db.raw, Math.max(now, Date.now()));
      if (until === null || !readAutopilotDiscovery(this.db.raw, until)) return;
      const leaseMode = until === AUTOPILOT_CONTINUOUS ? "continuous" : "timed";
      const state = this.readCachedHintState();
      const prior = state.waves.get(rootId);
      let { peak, phase } = observeWave(prior, active, observed);

      let baselineMaxIssueNum = prior?.baselineMaxIssueNum;
      let consecutiveEmptyDiscoveryRounds = prior?.consecutiveEmptyDiscoveryRounds ?? 0;
      const hasPendingHint = (!active || mode === "activation") && this.stmtHasPendingDiscoveryHint?.get(rootId);
      // Only a real refill and drain following a consumed hint completes a
      // discovery round. Repeated polls and ordinary work before the first
      // hint never consume the budget. Count even issues closed mid-round.
      if (!active && peak > 0 && mode !== "start" && !hasPendingHint && baselineMaxIssueNum !== undefined) {
        consecutiveEmptyDiscoveryRounds =
          Number(this.stmtMaxIssueNum.get()!.num) > baselineMaxIssueNum ? 0 : consecutiveEmptyDiscoveryRounds + 1;
        baselineMaxIssueNum = undefined;
        if (consecutiveEmptyDiscoveryRounds >= 2) {
          configureDiscoveryInTx(this.db.raw, now, until, until, false);
          return;
        }
      }

      // Emit a one-shot anti-stall discovery_hint when workers drain to zero,
      // or immediately on activation while spare capacity remains.
      // Retain an unserved peak while root is held or ready todos still exist.
      const activationWithSpare = active > 0 && mode === "activation";
      const silenceFallback = mode === "silence_fallback";
      if (((!active && (peak >= 1 || mode === "activation" || silenceFallback)) || activationWithSpare) && mode !== "start") {
        if (post === "covered") {
          peak = 0;
        } else if (post) {
          if (hasPendingHint) {
            peak = 0;
          } else {
            const current = sample ?? this.sample(rootId, workers, issueIds, now, recentPeak);
            if (current.readyTodoCount === 0) {
              const effectiveCapacity = readEffectiveCapacityFromDb(this.db.raw).effectiveCapacity;
              const hint = buildDiscoveryHint([{ ...current, peakActive30m: peak }], {
                effectiveCapacity,
                mode: leaseMode,
                triggerReason: activationWithSpare ? "autopilot_activation" : silenceFallback ? "silence_fallback" : "drained_to_zero",
              });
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
        phase = "drained";
      }
      if (
        (prior ? prior.phase === phase && prior.peak === peak : !peak) &&
        prior?.baselineMaxIssueNum === baselineMaxIssueNum &&
        (prior?.consecutiveEmptyDiscoveryRounds ?? 0) === consecutiveEmptyDiscoveryRounds
      )
        return;
      const waves = new Map(state.waves);
      waves.set(rootId, {
        peak,
        phase,
        baselineMaxIssueNum,
        consecutiveEmptyDiscoveryRounds,
      });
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

  getStats(): {
    totalRuleA: number;
    totalRuleB: number;
    totalLiveHints: number;
  } {
    return {
      totalRuleA: this.totalEventsByRule.A,
      totalRuleB: this.totalEventsByRule.B,
      totalLiveHints: this.totalLiveHintsEmitted,
    };
  }
}

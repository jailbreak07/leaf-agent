import { DEFAULT_PROVIDER_CIRCUIT_KEY, normalizeProviderCircuitKey } from './engine-health.ts';

export const DEFAULT_PROVIDER_CB_WINDOW_MS = 60_000;
export const DEFAULT_PROVIDER_CB_THRESHOLD = 5;
export const DEFAULT_PROVIDER_CB_PAUSE_MS = 300_000;
export const DEFAULT_PROVIDER_CB_MAX_PAUSE_MS = 1_800_000;
export const DEFAULT_PROVIDER_CB_HALF_OPEN_RETRY_MS = 2_500;
const MAX_BLOCKED_WAITERS_PER_PROVIDER = 4_096;
const MAX_TIMEOUT_MS = 2_147_483_647;

export type ProviderCircuitState = 'closed' | 'open' | 'half_open';

export interface ProviderCircuitSnapshot {
  provider: string;
  state: ProviderCircuitState;
  failuresInWindow: number;
  consecutiveOpens: number;
  openUntil: number | null;
  retryAfterMs: number;
  probeActorId: string | null;
  probeTurnId: string | null;
  probeStartedAt: number | null;
  lastReason: string | null;
  lastTrippedAt: number | null;
  lastRecoveredAt: number | null;
  totalTrips: number;
}

export interface ProviderCircuitProbeIdentity {
  actorId: string;
  turnId: string;
  leaseEpoch: number;
}

export interface ProviderCircuitRecoveryNotification {
  provider: string;
  circuitState: 'half_open' | 'closed';
  affectedActorEntries: ReadonlyArray<{ actorId: string; actorResumeGen: number }>;
  recoveredAt: number;
  reason: 'cooldown_expired' | 'manual_reset';
  excludeActorId?: string;
}

export interface ProviderCircuitWaitersReleasedNotification {
  provider: string;
  circuitState: 'half_open' | 'closed';
  waiterActorIds: string[];
  releasedAt: number;
  reason: 'cooldown_expired' | 'probe_succeeded' | 'probe_released' | 'manual_reset';
}

export type ProviderCircuitAccessDecision =
  | {
      allowed: true;
      provider: string;
      state: 'closed' | 'half_open';
      isProbeEligible: boolean;
    }
  | {
      allowed: false;
      provider: string;
      state: 'open' | 'half_open';
      retryAfterMs: number;
      failuresInWindow: number;
    };

export interface ProviderCircuitFailurePreview {
  provider: string;
  state: ProviderCircuitState;
  providerCircuitOpen: boolean;
  failuresInWindow: number;
  retryAfterMs: number;
}

export interface ProviderCircuitFailureOutcome {
  provider: string;
  state: ProviderCircuitState;
  providerCircuitOpen: boolean;
  tripped: boolean;
  failuresInWindow: number;
  retryAfterMs: number;
  consecutiveOpens: number;
}

export interface ProviderCircuitBreakerOptions {
  windowMs?: number;
  threshold?: number;
  basePauseMs?: number;
  maxPauseMs?: number;
  probeTimeoutMs?: number;
  halfOpenRetryMs?: number;
  logStream?: { write: (chunk: string) => unknown };
  getActorResumeGen?: (actorId: string) => number;
  onCircuitRecovered?: (notification: ProviderCircuitRecoveryNotification) => void;
  onCircuitWaitersReleased?: (notification: ProviderCircuitWaitersReleasedNotification) => void;
}

interface ProviderFailureEvent {
  ts: number;
  actorId: string;
  actorResumeGen: number;
}

interface InternalProviderCircuit {
  provider: string;
  state: ProviderCircuitState;
  failures: ProviderFailureEvent[];
  affectedActors: Map<string, number>;
  blockedWaiters: Set<string>;
  openUntil: number;
  consecutiveOpens: number;
  probeActorId: string | null;
  probeTurnId: string | null;
  probeLeaseEpoch: number | null;
  probeStartedAt: number | null;
  lastReason: string | null;
  lastTrippedAt: number | null;
  lastRecoveredAt: number | null;
  totalTrips: number;
  recoveryTimer: NodeJS.Timeout | null;
}

/**
 * Per-provider independent circuit breaker (`closed` -> `open` -> `half_open` -> `closed`).
 *
 * Isolation guarantees:
 * - Every provider key (`pool:agy`, `pool:claude`, `pool:codex`, `pool:devin`, `api:anthropic`, etc.)
 *   owns its own independent failure window, open cooldown, backoff exponent, half-open probe slot,
 *   recovery timer, and affected-actor set.
 * - Opening one provider's circuit NEVER blocks, slows, or poisons any other provider.
 * - After cooldown expires, transitions `open -> half_open` and admits at most one controlled probe;
 *   probe success closes the circuit (`consecutiveOpens = 0`), while probe failure re-opens with
 *   capped exponential backoff (`min(maxPauseMs, basePauseMs * 2^(consecutiveOpens - 1))`).
 */
export class ProviderCircuitBreaker {
  readonly windowMs: number;
  readonly threshold: number;
  readonly basePauseMs: number;
  readonly maxPauseMs: number;
  readonly probeTimeoutMs: number;
  readonly halfOpenRetryMs: number;

  private readonly logStream: { write: (chunk: string) => unknown };
  private readonly getActorResumeGen: (actorId: string) => number;
  private readonly onCircuitRecovered?: (notification: ProviderCircuitRecoveryNotification) => void;
  private readonly onCircuitWaitersReleased?: (notification: ProviderCircuitWaitersReleasedNotification) => void;
  private readonly circuits = new Map<string, InternalProviderCircuit>();
  private closed = false;

  constructor(opts: ProviderCircuitBreakerOptions = {}) {
    this.windowMs = Math.max(1, Math.floor(opts.windowMs ?? DEFAULT_PROVIDER_CB_WINDOW_MS));
    this.threshold = Math.max(1, Math.floor(opts.threshold ?? DEFAULT_PROVIDER_CB_THRESHOLD));
    this.basePauseMs = Math.max(1, Math.floor(opts.basePauseMs ?? DEFAULT_PROVIDER_CB_PAUSE_MS));
    const defaultMaxPause = Math.max(
      this.basePauseMs,
      Math.min(DEFAULT_PROVIDER_CB_MAX_PAUSE_MS, this.basePauseMs * 8),
    );
    this.maxPauseMs = Math.max(
      this.basePauseMs,
      Math.floor(opts.maxPauseMs ?? defaultMaxPause),
    );
    this.probeTimeoutMs = Math.max(
      1_000,
      Math.floor(opts.probeTimeoutMs ?? Math.max(this.basePauseMs, 60_000)),
    );
    this.halfOpenRetryMs = Math.max(
      100,
      Math.min(5_000, Math.floor(opts.halfOpenRetryMs ?? DEFAULT_PROVIDER_CB_HALF_OPEN_RETRY_MS)),
    );
    this.logStream = opts.logStream ?? process.stdout;
    this.getActorResumeGen = opts.getActorResumeGen ?? (() => 0);
    this.onCircuitRecovered = opts.onCircuitRecovered;
    this.onCircuitWaitersReleased = opts.onCircuitWaitersReleased;
  }

  private getOrCreate(rawProvider: string): InternalProviderCircuit {
    const provider = normalizeProviderCircuitKey(rawProvider);
    let entry = this.circuits.get(provider);
    if (!entry) {
      entry = {
        provider,
        state: 'closed',
        failures: [],
        affectedActors: new Map(),
        blockedWaiters: new Set(),
        openUntil: 0,
        consecutiveOpens: 0,
        probeActorId: null,
        probeTurnId: null,
        probeLeaseEpoch: null,
        probeStartedAt: null,
        lastReason: null,
        lastTrippedAt: null,
        lastRecoveredAt: null,
        totalTrips: 0,
        recoveryTimer: null,
      };
      this.circuits.set(provider, entry);
    }
    return entry;
  }

  private pruneFailures(entry: InternalProviderCircuit, now: number): number {
    const cutoff = now - this.windowMs;
    while (entry.failures.length > 0 && entry.failures[0]!.ts < cutoff) {
      entry.failures.shift();
    }
    return entry.failures.length;
  }

  private countActiveFailuresReadOnly(entry: InternalProviderCircuit | undefined, now: number): number {
    if (!entry) return 0;
    const cutoff = now - this.windowMs;
    let count = 0;
    for (const ev of entry.failures) {
      if (ev.ts >= cutoff) count += 1;
    }
    return count;
  }

  private computeBackoffPauseMs(consecutiveOpens: number): number {
    const exp = Math.max(0, consecutiveOpens - 1);
    const raw = this.basePauseMs * 2 ** Math.min(exp, 20);
    return Math.min(this.maxPauseMs, Math.max(this.basePauseMs, Math.floor(raw)));
  }

  private clearTimer(entry: InternalProviderCircuit): void {
    if (entry.recoveryTimer) {
      clearTimeout(entry.recoveryTimer);
      entry.recoveryTimer = null;
    }
  }

  private scheduleRecoveryTimer(entry: InternalProviderCircuit, delayMs: number): void {
    this.clearTimer(entry);
    if (this.closed) return;
    const safeDelay = Number.isFinite(delayMs) ? Math.max(1, delayMs) : this.basePauseMs;
    const targetAt = Date.now() + safeDelay;
    const armStep = () => {
      if (this.closed) return;
      const now = Date.now();
      const target = Math.max(targetAt, entry.openUntil);
      const remaining = target - now;
      const clamped = Math.min(Math.max(1, remaining), MAX_TIMEOUT_MS);
      entry.recoveryTimer = setTimeout(() => {
        entry.recoveryTimer = null;
        if (this.closed || entry.state !== 'open') return;
        const firedAt = Date.now();
        if (firedAt < entry.openUntil || firedAt < targetAt) {
          armStep();
          return;
        }
        this.transitionOpenToHalfOpen(entry, firedAt);
      }, clamped);
      entry.recoveryTimer.unref();
    };
    armStep();
  }

  private clearProbeFields(entry: InternalProviderCircuit): void {
    entry.probeActorId = null;
    entry.probeTurnId = null;
    entry.probeLeaseEpoch = null;
    entry.probeStartedAt = null;
  }

  private matchesActiveProbe(
    entry: InternalProviderCircuit,
    probe?: ProviderCircuitProbeIdentity,
  ): boolean {
    return Boolean(
      probe &&
        entry.state === 'half_open' &&
        entry.probeActorId !== null &&
        entry.probeTurnId !== null &&
        entry.probeLeaseEpoch !== null &&
        entry.probeActorId === probe.actorId &&
        entry.probeTurnId === probe.turnId &&
        entry.probeLeaseEpoch === probe.leaseEpoch,
    );
  }

  private recordBlockedWaiter(entry: InternalProviderCircuit, actorId: string): void {
    const trimmed = actorId.trim();
    if (!trimmed) return;
    if (entry.blockedWaiters.has(trimmed)) return;
    if (entry.blockedWaiters.size >= MAX_BLOCKED_WAITERS_PER_PROVIDER) {
      const oldest = entry.blockedWaiters.values().next().value;
      if (oldest !== undefined) entry.blockedWaiters.delete(oldest);
    }
    entry.blockedWaiters.add(trimmed);
  }

  private emitWaitersReleased(
    entry: InternalProviderCircuit,
    circuitState: 'half_open' | 'closed',
    reason: ProviderCircuitWaitersReleasedNotification['reason'],
    releasedAt: number,
    excludeActorId?: string,
  ): void {
    if (entry.blockedWaiters.size === 0) return;
    const waiterActorIds: string[] = [];
    for (const id of entry.blockedWaiters) {
      if (excludeActorId && id === excludeActorId) continue;
      waiterActorIds.push(id);
    }
    entry.blockedWaiters.clear();
    if (waiterActorIds.length === 0) return;
    this.onCircuitWaitersReleased?.({
      provider: entry.provider,
      circuitState,
      waiterActorIds,
      releasedAt,
      reason,
    });
  }

  private drainAffectedActors(entry: InternalProviderCircuit): Array<{ actorId: string; actorResumeGen: number }> {
    const drained: Array<{ actorId: string; actorResumeGen: number }> = [];
    for (const [actorId, actorResumeGen] of entry.affectedActors.entries()) {
      drained.push({ actorId, actorResumeGen });
    }
    entry.affectedActors.clear();
    return drained;
  }

  private transitionOpenToHalfOpen(entry: InternalProviderCircuit, now: number): void {
    this.clearTimer(entry);
    if (entry.state !== 'open') return;
    entry.state = 'half_open';
    entry.openUntil = 0;
    entry.failures.length = 0;
    this.clearProbeFields(entry);
    const affectedActorEntries = this.drainAffectedActors(entry);
    this.logStream.write(
      `${JSON.stringify({
        event: 'kernel.provider.circuit_half_open',
        ts: now,
        provider: entry.provider,
        consecutiveOpens: entry.consecutiveOpens,
      })}\n`,
    );
    this.onCircuitRecovered?.({
      provider: entry.provider,
      circuitState: 'half_open',
      affectedActorEntries,
      recoveredAt: now,
      reason: 'cooldown_expired',
    });
    this.emitWaitersReleased(entry, 'half_open', 'cooldown_expired', now);
  }

  private expireStaleProbeIfNeeded(entry: InternalProviderCircuit, now: number): void {
    if (
      entry.state === 'half_open' &&
      entry.probeActorId !== null &&
      entry.probeStartedAt !== null &&
      now - entry.probeStartedAt >= this.probeTimeoutMs
    ) {
      this.clearProbeFields(entry);
    }
  }

  /**
   * Check whether an actor bound to `rawProvider` is allowed to proceed right now.
   * Lazily transitions an expired `open` circuit to `half_open`.
   */
  checkAccess(
    rawProvider: string,
    actorId: string,
    now: number = Date.now(),
    expectedProbe?: ProviderCircuitProbeIdentity,
  ): ProviderCircuitAccessDecision {
    const provider = normalizeProviderCircuitKey(rawProvider);
    const entry = this.circuits.get(provider);
    if (!entry || entry.state === 'closed') {
      return { allowed: true, provider, state: 'closed', isProbeEligible: false };
    }

    if (entry.state === 'open') {
      if (entry.openUntil > now) {
        this.recordBlockedWaiter(entry, actorId);
        return {
          allowed: false,
          provider,
          state: 'open',
          retryAfterMs: Math.max(1, entry.openUntil - now),
          failuresInWindow: this.pruneFailures(entry, now),
        };
      }
      this.transitionOpenToHalfOpen(entry, now);
    }

    // State is now 'half_open'
    this.expireStaleProbeIfNeeded(entry, now);
    if (entry.probeActorId === null) {
      return { allowed: true, provider, state: 'half_open', isProbeEligible: true };
    }
    if (
      expectedProbe &&
      expectedProbe.actorId === actorId &&
      this.matchesActiveProbe(entry, expectedProbe)
    ) {
      return { allowed: true, provider, state: 'half_open', isProbeEligible: true };
    }
    this.recordBlockedWaiter(entry, actorId);
    const elapsed = entry.probeStartedAt !== null ? Math.max(0, now - entry.probeStartedAt) : 0;
    const remainingProbeMs = Math.max(100, this.probeTimeoutMs - elapsed);
    const retryAfterMs = Math.min(this.halfOpenRetryMs, remainingProbeMs);
    return {
      allowed: false,
      provider,
      state: 'half_open',
      retryAfterMs,
      failuresInWindow: 0,
    };
  }

  /**
   * Claim the single `half_open` probe slot when an actor acquires a turn on a `half_open` provider.
   * Returns true if this turn is now the active probe.
   * When a probe is already held, refuses to overwrite unless this is either an idempotent restore
   * of the exact `(actorId, turnId, leaseEpoch)` or an authorized same-turn reconnect matching
   * `expectedCurrentProbe`.
   */
  claimProbe(
    rawProvider: string,
    actorId: string,
    turnId: string,
    leaseEpoch: number,
    now: number = Date.now(),
    expectedCurrentProbe?: ProviderCircuitProbeIdentity,
  ): boolean {
    const provider = normalizeProviderCircuitKey(rawProvider);
    const entry = this.circuits.get(provider);
    if (!entry || entry.state !== 'half_open') return false;
    this.expireStaleProbeIfNeeded(entry, now);
    if (entry.probeActorId !== null) {
      const sameIdentity =
        entry.probeActorId === actorId &&
        entry.probeTurnId === turnId &&
        entry.probeLeaseEpoch === leaseEpoch;
      const matchesExpected = Boolean(
        expectedCurrentProbe &&
          expectedCurrentProbe.actorId === actorId &&
          expectedCurrentProbe.turnId === turnId &&
          this.matchesActiveProbe(entry, expectedCurrentProbe),
      );
      if (!sameIdentity && !matchesExpected) return false;
    }
    entry.probeActorId = actorId;
    entry.probeTurnId = turnId;
    entry.probeLeaseEpoch = leaseEpoch;
    entry.probeStartedAt = now;
    entry.blockedWaiters.delete(actorId);
    return true;
  }

  /**
   * Release a `half_open` probe slot without closing or re-opening the circuit
   * (e.g. SQLite rollback, benign user_abort, local error, or connection disconnect).
   */
  releaseProbe(
    rawProvider: string,
    actorId: string,
    turnId?: string,
    leaseEpoch?: number,
    opts?: { now?: number; silent?: boolean },
  ): boolean {
    const provider = normalizeProviderCircuitKey(rawProvider);
    const entry = this.circuits.get(provider);
    if (!entry || entry.probeActorId !== actorId) return false;
    if (turnId !== undefined && entry.probeTurnId !== null && entry.probeTurnId !== turnId) return false;
    if (
      leaseEpoch !== undefined &&
      entry.probeLeaseEpoch !== null &&
      entry.probeLeaseEpoch !== leaseEpoch
    ) {
      return false;
    }
    this.clearProbeFields(entry);
    if (!opts?.silent && entry.state === 'half_open' && entry.probeActorId === null) {
      this.emitWaitersReleased(entry, 'half_open', 'probe_released', opts?.now ?? Date.now());
    }
    return true;
  }

  /**
   * Record a verified successful turn/request on `rawProvider`.
   * Strictly fenced by full active probe identity `(actorId, turnId, leaseEpoch)` so an
   * unrelated actor, stale epoch, or uncommitted release can NEVER close `half_open`.
   */
  recordSuccess(
    rawProvider: string,
    now: number = Date.now(),
    probe?: ProviderCircuitProbeIdentity,
  ): boolean {
    const provider = normalizeProviderCircuitKey(rawProvider);
    const entry = this.circuits.get(provider);
    if (!entry || entry.state !== 'half_open') return false;
    if (!this.matchesActiveProbe(entry, probe)) return false;

    this.clearTimer(entry);
    entry.state = 'closed';
    entry.openUntil = 0;
    entry.consecutiveOpens = 0;
    entry.failures.length = 0;
    entry.affectedActors.clear();
    this.clearProbeFields(entry);
    entry.lastRecoveredAt = now;
    this.logStream.write(
      `${JSON.stringify({
        event: 'kernel.provider.circuit_closed',
        ts: now,
        provider: entry.provider,
        reason: 'probe_succeeded',
        ...(probe?.actorId ? { probeActorId: probe.actorId } : {}),
      })}\n`,
    );
    this.emitWaitersReleased(entry, 'closed', 'probe_succeeded', now, probe?.actorId);
    return true;
  }

  /**
   * Pure read-only preview of `recordFailure` so `GroupCommitQueue` Pass 1 rollbacks never
   * mutate per-provider failure windows or double-count failures.
   */
  previewFailure(
    rawProvider: string,
    countsForCb: boolean,
    now: number = Date.now(),
    probe?: ProviderCircuitProbeIdentity,
  ): ProviderCircuitFailurePreview {
    const provider = normalizeProviderCircuitKey(rawProvider);
    const entry = this.circuits.get(provider);
    const activeFailures = this.countActiveFailuresReadOnly(entry, now);

    const halfOpenPreview: ProviderCircuitFailurePreview = {
      provider,
      state: 'half_open',
      providerCircuitOpen: false,
      failuresInWindow: 0,
      retryAfterMs: 0,
    };

    if (entry && entry.state === 'open') {
      if (entry.openUntil > now) {
        return {
          provider,
          state: 'open',
          providerCircuitOpen: true,
          failuresInWindow: countsForCb ? activeFailures + 1 : activeFailures,
          retryAfterMs: Math.max(0, entry.openUntil - now),
        };
      }
      // Cooldown expired: late pre-open failure never re-opens without an active probe.
      return halfOpenPreview;
    }

    if (entry && entry.state === 'half_open') {
      if (countsForCb && this.matchesActiveProbe(entry, probe)) {
        const nextPause = this.computeBackoffPauseMs(entry.consecutiveOpens + 1);
        return {
          provider,
          state: 'open',
          providerCircuitOpen: true,
          failuresInWindow: 1,
          retryAfterMs: nextPause,
        };
      }
      return halfOpenPreview;
    }

    const failuresInWindow = countsForCb ? activeFailures + 1 : activeFailures;
    const tripsCircuit = countsForCb && failuresInWindow >= this.threshold;
    return {
      provider,
      state: tripsCircuit ? 'open' : 'closed',
      providerCircuitOpen: tripsCircuit,
      failuresInWindow,
      retryAfterMs: tripsCircuit ? this.basePauseMs : 0,
    };
  }

  /**
   * Record an eligible provider-outage failure for `rawProvider`.
   * - In `closed`: increments sliding window and opens at `threshold` with `basePauseMs`.
   * - In `open` (cooldown active): preserves existing `openUntil` (late in-flight failures never extend an open window).
   * - In `open` (cooldown expired): lazily enters `half_open` WITHOUT re-opening or escalating backoff
   *   from a late pre-open failure.
   * - In `half_open`: strictly fenced by full active probe identity `(actorId, turnId, leaseEpoch)`;
   *   ONLY the active probe's failure re-opens with capped exponential backoff (`consecutiveOpens + 1`),
   *   while late/non-probe failures NEVER wipe the active probe or escalate backoff.
   */
  recordFailure(
    rawProvider: string,
    actorId: string,
    reason: string,
    actorResumeGen: number,
    now: number = Date.now(),
    opts?: { probe?: ProviderCircuitProbeIdentity; halfOpenProbeOnly?: boolean },
  ): ProviderCircuitFailureOutcome {
    if (opts?.halfOpenProbeOnly) {
      const provider = normalizeProviderCircuitKey(rawProvider);
      const existing = this.circuits.get(provider);
      if (!existing || existing.state !== 'half_open' || !this.matchesActiveProbe(existing, opts.probe)) {
        const snap = this.getSnapshot(provider, now);
        return {
          provider: snap.provider,
          state: snap.state,
          providerCircuitOpen: snap.state === 'open' && snap.retryAfterMs > 0,
          tripped: false,
          failuresInWindow: snap.failuresInWindow,
          retryAfterMs: snap.retryAfterMs,
          consecutiveOpens: snap.consecutiveOpens,
        };
      }
    }

    const entry = this.getOrCreate(rawProvider);

    const recordAffected = (id: string, resumeGen: number) => {
      const currentResumeGen = this.getActorResumeGen(id);
      if (currentResumeGen <= resumeGen) {
        const prev = entry.affectedActors.get(id);
        if (prev === undefined || resumeGen > prev) {
          entry.affectedActors.set(id, resumeGen);
        }
      }
    };

    if (entry.state === 'open') {
      if (entry.openUntil <= now) {
        // Cooldown expired: transition to half_open, do NOT treat a late pre-open failure as a failed probe.
        this.transitionOpenToHalfOpen(entry, now);
        return {
          provider: entry.provider,
          state: 'half_open',
          providerCircuitOpen: false,
          tripped: false,
          failuresInWindow: 0,
          retryAfterMs: 0,
          consecutiveOpens: entry.consecutiveOpens,
        };
      }
      entry.failures.push({ ts: now, actorId, actorResumeGen });
      const failuresInWindow = this.pruneFailures(entry, now);
      recordAffected(actorId, actorResumeGen);
      return {
        provider: entry.provider,
        state: 'open',
        providerCircuitOpen: true,
        tripped: false,
        failuresInWindow,
        retryAfterMs: Math.max(0, entry.openUntil - now),
        consecutiveOpens: entry.consecutiveOpens,
      };
    }

    if (entry.state === 'half_open') {
      if (!this.matchesActiveProbe(entry, opts?.probe)) {
        return {
          provider: entry.provider,
          state: 'half_open',
          providerCircuitOpen: false,
          tripped: false,
          failuresInWindow: 0,
          retryAfterMs: 0,
          consecutiveOpens: entry.consecutiveOpens,
        };
      }
      entry.state = 'open';
      entry.consecutiveOpens += 1;
      const pauseMs = this.computeBackoffPauseMs(entry.consecutiveOpens);
      entry.openUntil = now + pauseMs;
      entry.lastReason = reason;
      entry.lastTrippedAt = now;
      entry.totalTrips += 1;
      this.clearProbeFields(entry);
      entry.blockedWaiters.clear();
      entry.failures = [{ ts: now, actorId, actorResumeGen }];
      recordAffected(actorId, actorResumeGen);
      this.scheduleRecoveryTimer(entry, pauseMs);
      this.logStream.write(
        `${JSON.stringify({
          event: 'kernel.provider.circuit_open',
          ts: now,
          provider: entry.provider,
          state: 'open',
          fromHalfOpen: true,
          consecutiveOpens: entry.consecutiveOpens,
          failuresInWindow: 1,
          windowMs: this.windowMs,
          pauseMs,
          triggerActorId: actorId,
          reason,
        })}\n`,
      );
      return {
        provider: entry.provider,
        state: 'open',
        providerCircuitOpen: true,
        tripped: true,
        failuresInWindow: 1,
        retryAfterMs: pauseMs,
        consecutiveOpens: entry.consecutiveOpens,
      };
    }

    // State is 'closed'
    entry.failures.push({ ts: now, actorId, actorResumeGen });
    const failuresInWindow = this.pruneFailures(entry, now);
    if (failuresInWindow >= this.threshold) {
      entry.state = 'open';
      entry.consecutiveOpens = 1;
      const pauseMs = this.computeBackoffPauseMs(1);
      entry.openUntil = now + pauseMs;
      entry.lastReason = reason;
      entry.lastTrippedAt = now;
      entry.totalTrips += 1;
      this.clearProbeFields(entry);
      for (const ev of entry.failures) {
        recordAffected(ev.actorId, ev.actorResumeGen);
      }
      this.scheduleRecoveryTimer(entry, pauseMs);
      this.logStream.write(
        `${JSON.stringify({
          event: 'kernel.provider.circuit_open',
          ts: now,
          provider: entry.provider,
          state: 'open',
          consecutiveOpens: entry.consecutiveOpens,
          failuresInWindow,
          windowMs: this.windowMs,
          pauseMs,
          triggerActorId: actorId,
          reason,
        })}\n`,
      );
      return {
        provider: entry.provider,
        state: 'open',
        providerCircuitOpen: true,
        tripped: true,
        failuresInWindow,
        retryAfterMs: pauseMs,
        consecutiveOpens: entry.consecutiveOpens,
      };
    }

    return {
      provider: entry.provider,
      state: 'closed',
      providerCircuitOpen: false,
      tripped: false,
      failuresInWindow,
      retryAfterMs: 0,
      consecutiveOpens: entry.consecutiveOpens,
    };
  }

  /** Reset a single provider's circuit back to `closed` (leaves all other providers untouched). */
  resetProvider(
    rawProvider: string,
    now: number = Date.now(),
    excludeActorId?: string,
  ): boolean {
    const provider = normalizeProviderCircuitKey(rawProvider);
    const entry = this.circuits.get(provider);
    if (!entry) return false;
    this.clearTimer(entry);
    const hadState =
      entry.state !== 'closed' ||
      entry.openUntil > 0 ||
      entry.affectedActors.size > 0 ||
      entry.blockedWaiters.size > 0 ||
      entry.failures.length > 0;
    entry.state = 'closed';
    entry.openUntil = 0;
    entry.consecutiveOpens = 0;
    entry.failures.length = 0;
    this.clearProbeFields(entry);
    const affectedActorEntries = this.drainAffectedActors(entry);
    if (!hadState) return false;
    entry.lastRecoveredAt = now;
    this.onCircuitRecovered?.({
      provider: entry.provider,
      circuitState: 'closed',
      affectedActorEntries,
      recoveredAt: now,
      reason: 'manual_reset',
      excludeActorId,
    });
    this.emitWaitersReleased(entry, 'closed', 'manual_reset', now, excludeActorId);
    return true;
  }

  /** Reset all provider circuits back to `closed`. */
  resetAll(now: number = Date.now(), excludeActorId?: string): void {
    for (const provider of [...this.circuits.keys()]) {
      this.resetProvider(provider, now, excludeActorId);
    }
  }

  clearAffectedActor(actorId: string): boolean {
    let removed = false;
    for (const entry of this.circuits.values()) {
      if (entry.affectedActors.delete(actorId)) removed = true;
      entry.blockedWaiters.delete(actorId);
    }
    return removed;
  }

  isActorAffected(actorId: string): boolean {
    for (const entry of this.circuits.values()) {
      if (entry.affectedActors.has(actorId)) return true;
    }
    return false;
  }

  /**
   * Returns true if the given provider (or ANY provider when omitted) is actively `open`
   * with remaining cooldown (`openUntil > now`).
   */
  isOpen(now: number = Date.now(), rawProvider?: string): boolean {
    if (rawProvider !== undefined) {
      const provider = normalizeProviderCircuitKey(rawProvider);
      const entry = this.circuits.get(provider);
      return Boolean(entry && entry.state === 'open' && entry.openUntil > now);
    }
    for (const entry of this.circuits.values()) {
      if (entry.state === 'open' && entry.openUntil > now) return true;
    }
    return false;
  }

  getTotalFailuresInWindow(now: number = Date.now()): number {
    let total = 0;
    for (const entry of this.circuits.values()) {
      total += this.pruneFailures(entry, now);
    }
    return total;
  }

  getSnapshot(rawProvider: string = DEFAULT_PROVIDER_CIRCUIT_KEY, now: number = Date.now()): ProviderCircuitSnapshot {
    const provider = normalizeProviderCircuitKey(rawProvider);
    const entry = this.circuits.get(provider);
    if (!entry) {
      return {
        provider,
        state: 'closed',
        failuresInWindow: 0,
        consecutiveOpens: 0,
        openUntil: null,
        retryAfterMs: 0,
        probeActorId: null,
        probeTurnId: null,
        probeStartedAt: null,
        lastReason: null,
        lastTrippedAt: null,
        lastRecoveredAt: null,
        totalTrips: 0,
      };
    }
    const effectiveState: ProviderCircuitState =
      entry.state === 'open' && entry.openUntil <= now ? 'half_open' : entry.state;
    const isOpenNow = effectiveState === 'open' && entry.openUntil > now;
    const probeTimedOut =
      effectiveState === 'half_open' &&
      entry.probeActorId !== null &&
      entry.probeStartedAt !== null &&
      now - entry.probeStartedAt >= this.probeTimeoutMs;
    const probeActorId = effectiveState === 'half_open' && !probeTimedOut ? entry.probeActorId : null;
    const probeTurnId = probeActorId ? entry.probeTurnId : null;
    const probeStartedAt = probeActorId ? entry.probeStartedAt : null;
    return {
      provider: entry.provider,
      state: effectiveState,
      failuresInWindow: this.countActiveFailuresReadOnly(entry, now),
      consecutiveOpens: entry.consecutiveOpens,
      openUntil: isOpenNow ? entry.openUntil : null,
      retryAfterMs: isOpenNow ? Math.max(0, entry.openUntil - now) : 0,
      probeActorId,
      probeTurnId,
      probeStartedAt,
      lastReason: entry.lastReason,
      lastTrippedAt: entry.lastTrippedAt,
      lastRecoveredAt: entry.lastRecoveredAt,
      totalTrips: entry.totalTrips,
    };
  }

  listSnapshots(now: number = Date.now()): ProviderCircuitSnapshot[] {
    return [...this.circuits.keys()]
      .sort()
      .map((provider) => this.getSnapshot(provider, now));
  }

  listOpenProviders(now: number = Date.now()): string[] {
    const out: string[] = [];
    for (const entry of this.circuits.values()) {
      if (entry.state === 'open' && entry.openUntil > now) {
        out.push(entry.provider);
      }
    }
    return out.sort();
  }

  listHalfOpenProviders(now: number = Date.now()): string[] {
    const out: string[] = [];
    for (const entry of this.circuits.values()) {
      if (entry.state === 'half_open' || (entry.state === 'open' && entry.openUntil <= now)) {
        out.push(entry.provider);
      }
    }
    return out.sort();
  }

  toSnapshotMap(now: number = Date.now()): Record<string, ProviderCircuitSnapshot> {
    const out: Record<string, ProviderCircuitSnapshot> = {};
    for (const snap of this.listSnapshots(now)) {
      out[snap.provider] = snap;
    }
    return out;
  }

  close(): void {
    this.closed = true;
    for (const entry of this.circuits.values()) {
      this.clearTimer(entry);
    }
  }
}

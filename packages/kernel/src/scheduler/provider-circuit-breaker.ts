import { DEFAULT_PROVIDER_CIRCUIT_KEY, normalizeProviderCircuitKey } from './engine-health.ts';
import {
  previewProviderCircuitFailure,
  recordProviderCircuitFailure,
  resetProviderCircuit,
} from './provider-circuit-breaker/failure-and-recovery.ts';
import {
  clearCircuitAffectedActor,
  getProviderCircuitSnapshot,
  getTotalCircuitFailuresInWindow,
  isCircuitActorAffected,
  isProviderCircuitOpen,
  listHalfOpenCircuitProviders,
  listOpenCircuitProviders,
  listProviderCircuitSnapshots,
  toProviderCircuitSnapshotMap,
} from './provider-circuit-breaker/snapshots.ts';
import {
  clearProbeFields,
  clearRecoveryTimer,
  emitWaitersReleased,
  expireStaleProbeIfNeeded,
  matchesActiveProbe,
  pruneFailures,
  recordBlockedWaiter,
  transitionOpenToHalfOpen,
} from './provider-circuit-breaker/state-helpers.ts';
import {
  DEFAULT_PROVIDER_CB_HALF_OPEN_RETRY_MS,
  DEFAULT_PROVIDER_CB_MAX_PAUSE_MS,
  DEFAULT_PROVIDER_CB_PAUSE_MS,
  DEFAULT_PROVIDER_CB_THRESHOLD,
  DEFAULT_PROVIDER_CB_WINDOW_MS,
  type InternalProviderCircuit,
  type ProviderCircuitAccessDecision,
  type ProviderCircuitBreakerOptions,
  type ProviderCircuitFailureOutcome,
  type ProviderCircuitFailurePreview,
  type ProviderCircuitProbeIdentity,
  type ProviderCircuitRecoveryNotification,
  type ProviderCircuitRuntimeContext,
  type ProviderCircuitSnapshot,
  type ProviderCircuitState,
  type ProviderCircuitWaitersReleasedNotification,
} from './provider-circuit-breaker/types.ts';

export {
  DEFAULT_PROVIDER_CB_HALF_OPEN_RETRY_MS,
  DEFAULT_PROVIDER_CB_MAX_PAUSE_MS,
  DEFAULT_PROVIDER_CB_PAUSE_MS,
  DEFAULT_PROVIDER_CB_THRESHOLD,
  DEFAULT_PROVIDER_CB_WINDOW_MS,
  type ProviderCircuitAccessDecision,
  type ProviderCircuitBreakerOptions,
  type ProviderCircuitFailureOutcome,
  type ProviderCircuitFailurePreview,
  type ProviderCircuitProbeIdentity,
  type ProviderCircuitRecoveryNotification,
  type ProviderCircuitSnapshot,
  type ProviderCircuitState,
  type ProviderCircuitWaitersReleasedNotification,
};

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

  private readonly circuits = new Map<string, InternalProviderCircuit>();
  private readonly ctx: ProviderCircuitRuntimeContext;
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
    this.ctx = {
      config: {
        windowMs: this.windowMs,
        threshold: this.threshold,
        basePauseMs: this.basePauseMs,
        maxPauseMs: this.maxPauseMs,
        probeTimeoutMs: this.probeTimeoutMs,
        halfOpenRetryMs: this.halfOpenRetryMs,
      },
      logStream: opts.logStream ?? process.stdout,
      getActorResumeGen: opts.getActorResumeGen ?? (() => 0),
      onCircuitRecovered: opts.onCircuitRecovered,
      onCircuitWaitersReleased: opts.onCircuitWaitersReleased,
      circuits: this.circuits,
      isClosed: () => this.closed,
    };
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
        recordBlockedWaiter(entry, actorId);
        return {
          allowed: false,
          provider,
          state: 'open',
          retryAfterMs: Math.max(1, entry.openUntil - now),
          failuresInWindow: pruneFailures(entry, this.windowMs, now),
        };
      }
      transitionOpenToHalfOpen(this.ctx, entry, now);
    }

    // State is now 'half_open'
    expireStaleProbeIfNeeded(entry, this.probeTimeoutMs, now);
    if (entry.probeActorId === null) {
      return { allowed: true, provider, state: 'half_open', isProbeEligible: true };
    }
    if (
      expectedProbe &&
      expectedProbe.actorId === actorId &&
      matchesActiveProbe(entry, expectedProbe)
    ) {
      return { allowed: true, provider, state: 'half_open', isProbeEligible: true };
    }
    recordBlockedWaiter(entry, actorId);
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
    expireStaleProbeIfNeeded(entry, this.probeTimeoutMs, now);
    if (entry.probeActorId !== null) {
      const sameIdentity =
        entry.probeActorId === actorId &&
        entry.probeTurnId === turnId &&
        entry.probeLeaseEpoch === leaseEpoch;
      const matchesExpected = Boolean(
        expectedCurrentProbe &&
          expectedCurrentProbe.actorId === actorId &&
          expectedCurrentProbe.turnId === turnId &&
          matchesActiveProbe(entry, expectedCurrentProbe),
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
    clearProbeFields(entry);
    if (!opts?.silent && entry.state === 'half_open' && entry.probeActorId === null) {
      emitWaitersReleased(this.ctx, entry, 'half_open', 'probe_released', opts?.now ?? Date.now());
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
    if (!matchesActiveProbe(entry, probe)) return false;

    clearRecoveryTimer(entry);
    entry.state = 'closed';
    entry.openUntil = 0;
    entry.consecutiveOpens = 0;
    entry.failures.length = 0;
    entry.affectedActors.clear();
    clearProbeFields(entry);
    entry.lastRecoveredAt = now;
    this.ctx.logStream.write(
      `${JSON.stringify({
        event: 'kernel.provider.circuit_closed',
        ts: now,
        provider: entry.provider,
        reason: 'probe_succeeded',
        ...(probe?.actorId ? { probeActorId: probe.actorId } : {}),
      })}\n`,
    );
    emitWaitersReleased(this.ctx, entry, 'closed', 'probe_succeeded', now, probe?.actorId);
    return true;
  }

  previewFailure(
    rawProvider: string,
    countsForCb: boolean,
    now: number = Date.now(),
    probe?: ProviderCircuitProbeIdentity,
  ): ProviderCircuitFailurePreview {
    return previewProviderCircuitFailure(this.ctx, rawProvider, countsForCb, now, probe);
  }

  recordFailure(
    rawProvider: string,
    actorId: string,
    reason: string,
    actorResumeGen: number,
    now: number = Date.now(),
    opts?: { probe?: ProviderCircuitProbeIdentity; halfOpenProbeOnly?: boolean },
  ): ProviderCircuitFailureOutcome {
    return recordProviderCircuitFailure(this.ctx, rawProvider, actorId, reason, actorResumeGen, now, opts);
  }

  resetProvider(
    rawProvider: string,
    now: number = Date.now(),
    excludeActorId?: string,
  ): boolean {
    return resetProviderCircuit(this.ctx, rawProvider, now, excludeActorId);
  }

  resetAll(now: number = Date.now(), excludeActorId?: string): void {
    for (const provider of [...this.circuits.keys()]) {
      this.resetProvider(provider, now, excludeActorId);
    }
  }

  clearAffectedActor(actorId: string): boolean {
    return clearCircuitAffectedActor(this.ctx, actorId);
  }

  isActorAffected(actorId: string): boolean {
    return isCircuitActorAffected(this.ctx, actorId);
  }

  isOpen(now: number = Date.now(), rawProvider?: string): boolean {
    return isProviderCircuitOpen(this.ctx, now, rawProvider);
  }

  getTotalFailuresInWindow(now: number = Date.now()): number {
    return getTotalCircuitFailuresInWindow(this.ctx, now);
  }

  getSnapshot(
    rawProvider: string = DEFAULT_PROVIDER_CIRCUIT_KEY,
    now: number = Date.now(),
  ): ProviderCircuitSnapshot {
    return getProviderCircuitSnapshot(this.ctx, rawProvider, now);
  }

  listSnapshots(now: number = Date.now()): ProviderCircuitSnapshot[] {
    return listProviderCircuitSnapshots(this.ctx, now);
  }

  listOpenProviders(now: number = Date.now()): string[] {
    return listOpenCircuitProviders(this.ctx, now);
  }

  listHalfOpenProviders(now: number = Date.now()): string[] {
    return listHalfOpenCircuitProviders(this.ctx, now);
  }

  toSnapshotMap(now: number = Date.now()): Record<string, ProviderCircuitSnapshot> {
    return toProviderCircuitSnapshotMap(this.ctx, now);
  }

  close(): void {
    this.closed = true;
    for (const entry of this.circuits.values()) {
      clearRecoveryTimer(entry);
    }
  }
}

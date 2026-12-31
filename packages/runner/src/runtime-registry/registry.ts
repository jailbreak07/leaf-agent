import type { RuntimeReservation } from '../runtime-capacity.ts';
import {
  normalizeModelFamily,
  projectAggregateCapabilities,
  projectSnapshotForActor,
  type CredentialObservation,
  type RecordModelUnavailableResult,
  type RecordAccountFatal403Result,
  type RecordAuthExpiredResult,
  type RecordAuthProbationResult,
  type RecordRateLimit429Result,
  type RedactedRuntimeTelemetry,
  type RuntimeAcquireResult,
  type RuntimeCapability,
  type RuntimeProfile,
  type RuntimeRegistryOptions,
  type RuntimeRegistryStateChangeEvent,
  type RuntimeSelectionContext,
  type RuntimeSelectorPolicy,
  type RuntimeSnapshot,
} from '../runtime-registry-policies.ts';
import { probeSeedCredentialObservation, hasSeedCredentialUpdated } from './credentials.ts';
import { RuntimePool } from './pool.ts';
import { RuntimeRouting } from './routing.ts';
import { applySuccessTransition } from './success.ts';
import { finishAcquire } from './lease.ts';
import {
  recordAuthExpired,
  recordAuthProbation,
  clearAuthQuarantine,
  type AuthExpiredOptions,
  type AuthProbationOptions,
} from './auth.ts';
import {
  recordModelUnavailable,
  recordRateLimit429,
  recordAccountFatal403,
  type ModelUnavailableOptions,
  type RateLimit429Options,
  type AccountFatal403Options,
} from './failures.ts';

export class RuntimeRegistry {
  private readonly pool: RuntimePool;
  private readonly routing: RuntimeRouting;

  constructor(opts: RuntimeRegistryOptions) {
    this.pool = new RuntimePool(opts);
    this.routing = new RuntimeRouting(this.pool, (...args) => this.observeSnapshots(...args));
  }

  get policyName(): string { return this.pool.policy.name; }
  nowMs(): number { return this.pool.now(); }
  getHealthGeneration(): number { return this.pool.healthGeneration; }
  getPersistErrorCount(): number { return this.pool.persistence.persistErrorCount; }
  getLastCredentialObservation(runtimeId: string): CredentialObservation | null {
    return this.pool.lastCredentialObservations.get(runtimeId) ?? null;
  }
  onStateChange(listener: (event: RuntimeRegistryStateChangeEvent) => void): () => void {
    this.pool.stateChangeListeners.add(listener);
    return () => { this.pool.stateChangeListeners.delete(listener); };
  }

  setPolicy(next: RuntimeSelectorPolicy): void {
    if (!next || typeof next.select !== 'function' || typeof next.name !== 'string') {
      throw new Error('RuntimeRegistry.setPolicy requires a valid RuntimeSelectorPolicy');
    }
    this.pool.policy = next;
    this.pool.emitStateChange('policy_changed');
  }

  hasRuntimesFor(agentType: string): boolean {
    const key = agentType.trim().toLowerCase();
    return this.pool.profiles.some((p) => p.agentType === key && p.enabled);
  }

  listProfiles(agentType?: string): RuntimeProfile[] {
    if (!agentType) return [...this.pool.profiles];
    const key = agentType.trim().toLowerCase();
    return this.pool.profiles.filter((p) => p.agentType === key);
  }

  /** Leases owned by this registry only. Selection and node capabilities include peers. */
  getTotalInFlight(): number {
    let total = 0;
    for (const st of this.pool.states.values()) {
      total += st.inFlight;
    }
    return total;
  }

  flushPersistedState(): Promise<void> {
    return this.pool.persistence.flushPersistedState();
  }

  /**
   * Pure, side-effect-free local snapshot projection. Node pre-acquire accounting
   * must subtract only this registry's own leases from pending node assignments.
   * Guarantees ZERO state mutations, ZERO filesystem probes, ZERO persistState() calls,
   * and ZERO emitted state-change events or alerts.
   */
  observeSnapshots(agentType?: string, nowMs: number = this.pool.now(), modelFamily?: string, model?: string): RuntimeSnapshot[] {
    const filter = agentType ? agentType.trim().toLowerCase() : null;
    return this.pool.profiles
      .filter((p) => !filter || p.agentType === filter)
      .map((p) => this.routing.projectSnapshot(p, nowMs, modelFamily, model));
  }

  /**
   * Explicit lifecycle state advancement: syncs cross-process halt sentinels, expires elapsed
   * cooldown/auth-quarantine timers, and probes configured seed credentials for quarantined slots.
   */
  refreshState(agentType?: string, nowMs: number = this.pool.now()): void {
    this.pool.refreshProfiles(agentType, nowMs);
  }

  getSnapshots(agentType?: string, nowMs: number = this.pool.now(), modelFamily?: string): RuntimeSnapshot[] {
    this.refreshState(agentType, nowMs);
    return this.routing.hostSnapshots(agentType, nowMs, modelFamily).snapshots;
  }

  async getSnapshotsAsync(agentType?: string, nowMs: number = this.pool.now(), modelFamily?: string): Promise<RuntimeSnapshot[]> {
    this.refreshState(agentType, nowMs);
    const local = this.observeSnapshots(agentType, nowMs, modelFamily);
    if (!this.pool.capacity) return local;
    return this.pool.capacity.projectAsync(local).catch(() => local.map(s => ({ ...s, available: 0 })));
  }

  /** Poll-time hint only. Never defer on health, schedule or model-family state
   * here: those require the full per-turn selection context. */
  getSaturatedAgentTypes(): Set<string> {
    const nowMs = this.pool.now();
    const host = this.routing.hostSnapshots(undefined, nowMs);
    // A failed shared-capacity read is deliberately not advertised as saturated here.
    // The admission path still fails closed, while polling must retain its existing
    // retry behavior instead of permanently filtering every actor.
    if (!host.verified) return new Set<string>();
    const dispatchable = new Set<string>();
    const busy = new Set<string>();
    const seen = new Set<string>();
    for (const snap of host.snapshots.map((s) => projectSnapshotForActor(s, { actorKind: 'worker' }))) {
      const { profile, available, state, inFlight } = snap;
      if (!profile.enabled) continue;
      seen.add(profile.agentType);
      if (available > 0) dispatchable.add(profile.agentType);
      // A zero-in-flight pool with every slot quarantined, cooling down, or
      // fatally halted must reach acquire() so it can preserve its specific
      // settlement path. Only a genuinely busy non-halted slot is a capacity
      // saturation hint for pre-dispatch filtering.
      if (state !== 'halted_fatal' && inFlight > 0) busy.add(profile.agentType);
    }
    return new Set([...seen].filter((type) => !dispatchable.has(type) && busy.has(type)));
  }

  /** True only for genuine capacity saturation, where a non-halted slot is busy. */
  isSaturatedAtCapacity(agentType: string, modelFamily?: string): boolean {
    if (!this.hasRuntimesFor(agentType)) return false;
    const snapshots = this.getSnapshots(agentType, this.pool.now(), modelFamily)
      .map((snapshot) => projectSnapshotForActor(snapshot, { actorKind: 'worker' }));
    return !snapshots.some((snapshot) => snapshot.available > 0) && snapshots.some(
      (snapshot) => snapshot.profile.enabled && snapshot.state !== 'halted_fatal' && snapshot.inFlight > 0,
    );
  }

  /** Earliest known cooldown/quarantine expiry, used to bound runner sleep. */
  getEarliestCooldownUntil(agentType?: string): number | null {
    const nowMs = this.pool.now();
    const snapshots = this.getSnapshots(agentType, nowMs);
    let earliest: number | null = null;
    for (const snapshot of snapshots) {
      for (const until of [snapshot.cooldownUntil, snapshot.authQuarantinedUntil ?? null]) {
        if (until !== null && until > nowMs && (earliest === null || until < earliest)) earliest = until;
      }
    }
    return earliest;
  }

  /**
   * Bounded passive credential re-check invoked when `acquire()` hits `all_auth_required`.
   * Re-probes quarantined slots' seed credential files (honoring built-in CLI defaults and SHA-256/mtime
   * change detection) and immediately calls `clearAuthQuarantine()` for any slot whose credentials updated.
   */
  private reprobeAllAuthRequiredSlots(agentType: string, nowMs: number): boolean {
    const normAgent = agentType.trim().toLowerCase();
    const lastReprobeAt = this.pool.lastAllAuthReprobeAtByAgent.get(normAgent);
    if (
      lastReprobeAt !== undefined &&
      this.pool.allAuthReprobeIntervalMs > 0 &&
      nowMs - lastReprobeAt < this.pool.allAuthReprobeIntervalMs
    ) {
      return false;
    }
    this.pool.lastAllAuthReprobeAtByAgent.set(normAgent, nowMs);
    let clearedAny = false;
    for (const profile of this.pool.profiles) {
      if (profile.agentType !== normAgent || !profile.enabled) continue;
      const st = this.pool.states.get(profile.id);
      if (!st || st.haltedAt !== null) continue;
      if (st.authQuarantinedUntil === null || st.authQuarantinedUntil <= nowMs) continue;
      const currentObs = probeSeedCredentialObservation(profile, this.pool.env);
      this.pool.lastCredentialObservations.set(profile.id, currentObs);
      const baselineObs = this.pool.authQuarantineSeedObservations.get(profile.id);
      const updated = hasSeedCredentialUpdated(
        baselineObs,
        st.authQuarantineSeedMtimeMs,
        st.authQuarantinedAt,
        currentObs,
        st.authQuarantineSeedHash,
      );
      if (updated && this.clearAuthQuarantine(profile.id, nowMs)) {
        clearedAny = true;
      }
    }
    return clearedAny;
  }

  acquire(ctx: RuntimeSelectionContext): RuntimeAcquireResult {
    const leaseModelFamily = normalizeModelFamily(ctx.modelFamily);
    this.refreshState(ctx.agentType, ctx.nowMs);
    const effectiveCtx = { ...ctx, modelFamily: leaseModelFamily };
    let reservation = this.routing.reserve(effectiveCtx);
    if (!reservation.outcome.ok && reservation.outcome.reason === 'all_auth_required' &&
        this.reprobeAllAuthRequiredSlots(ctx.agentType, ctx.nowMs)) {
      reservation = this.routing.reserve(effectiveCtx);
    }
    return finishAcquire(this.pool, this, effectiveCtx, reservation);
  }

  async acquireAsync(ctx: RuntimeSelectionContext): Promise<RuntimeAcquireResult> {
    const capacity = this.pool.capacity;
    if (!capacity) return this.acquire(ctx);
    const effective = { ...ctx, modelFamily: normalizeModelFamily(ctx.modelFamily) };
    // Refresh after waiting for peer admissions so a concurrent cooldown or
    // credential change cannot be hidden by a snapshot taken before the wait.
    const reserve = () => capacity.reserveAsync(() => {
      this.refreshState(effective.agentType, effective.nowMs);
      return this.observeSnapshots(undefined, effective.nowMs, effective.modelFamily);
    }, this.routing.hostSelector(effective), effective.actorKind);
    let reservation: RuntimeReservation;
    try {
      reservation = await reserve();
      if (!reservation.outcome.ok && reservation.outcome.reason === 'all_auth_required' &&
          this.reprobeAllAuthRequiredSlots(ctx.agentType, ctx.nowMs)) {
        reservation = await reserve();
      }
    } catch (err) {
      this.pool.emitCapacityError(err, ctx.nowMs);
      return { ok: false, reason: 'all_at_capacity' };
    }
    return finishAcquire(this.pool, this, effective, reservation);
  }

  recordSuccess(
    runtimeId: string,
    nowMs: number = this.pool.now(),
    acquiredAtMs?: number,
    healthGeneration?: number,
    modelFamily?: string,
  ): void {
    applySuccessTransition(
      this.pool,
      runtimeId,
      nowMs,
      healthGeneration,
      acquiredAtMs,
      modelFamily,
    );
  }

  /**
   * Records that a pooled slot rejected a known model family. The incompatibility
   * is scoped to that family, so the same account remains eligible for its other
   * supported families. There is no expiry because the account entitlement does
   * not change during a turn. A later successful lease for the same family clears
   * the entry through the compare-and-clear path in `applySuccessTransition`.
   */
  recordModelUnavailable(runtimeId: string, opts: ModelUnavailableOptions = {}): RecordModelUnavailableResult {
    return recordModelUnavailable(this.routing, runtimeId, opts);
  }

  /**
   * Quarantine a runtime whose CLI login/auth session expired or is missing (distinct from
   * HTTP 403 `account_fatal` ToS bans). Excludes the slot from BOTH normal shift selection and
   * emergency standby until manually re-logged-in (seed credential mtime update / explicit clear)
   * or quarantine TTL expiry. Emits at most one deduplicated low-noise warn alert per transition.
   */
  recordAuthExpired(runtimeId: string, opts: AuthExpiredOptions = {}): RecordAuthExpiredResult {
    return recordAuthExpired(this.routing, runtimeId, opts);
  }

  /**
   * Short probation handler for ambiguous startup auth-timeout failures (e.g., `"authentication failed or timed out"`
   * without explicit HTTP 401 or server revocation signal).
   * - Strike 1 (or concurrent hits within the active probation window): places the slot into a short local
   *   cooldown (`DEFAULT_AUTH_PROBATION_COOLDOWN_MS`, 45s) so the turn fails over cleanly without triggering
   *   a 4-hour `auth_required` quarantine or external user alerts.
   * - Strike 2+ AFTER the probation cooldown has elapsed (within `AUTH_PROBATION_WINDOW_MS`): returns
   *   `promotedToAuthRequired: true` so the caller can escalate to full `auth_required` quarantine.
   */
  recordAuthProbation(runtimeId: string, opts: AuthProbationOptions = {}): RecordAuthProbationResult {
    return recordAuthProbation(this.routing, runtimeId, opts);
  }

  /** Explicit operator recovery: clear auth-required quarantine for a re-authenticated runtime slot. */
  clearAuthQuarantine(runtimeId: string, nowMs: number = this.pool.now()): boolean {
    return clearAuthQuarantine(this.pool, runtimeId, nowMs);
  }

  recordRateLimit429(runtimeId: string, opts: RateLimit429Options = {}): RecordRateLimit429Result {
    return recordRateLimit429(this.routing, runtimeId, opts);
  }

  recordAccountFatal403(runtimeId: string, opts: AccountFatal403Options): RecordAccountFatal403Result {
    return recordAccountFatal403(this.routing, runtimeId, opts);
  }

  /** Strictly `{ agentType, maxConcurrency, availableConcurrency, health }` — zero forbidden control-plane keys. */
  getAggregateCapabilities(nowMs: number = this.pool.now()): RuntimeCapability[] {
    const { snapshots, verified } = this.routing.hostSnapshots(undefined, nowMs);
    const caps = projectAggregateCapabilities(snapshots, this.pool.policy, nowMs);
    return verified ? caps : caps.map((cap) => ({ ...cap, availableConcurrency: 0 }));
  }

  /** Redacted observability snapshot — NEVER exposes proxy URLs, passwords, or seed paths. */
  getRedactedTelemetry(nowMs: number = this.pool.now()): RedactedRuntimeTelemetry {
    const { persistErrorCount, lastPersistErrorAt, lastPersistErrorCode } = this.pool.persistence;
    return {
      policy: this.pool.policy.name,
      persistErrorCount,
      lastPersistErrorAt,
      ...(lastPersistErrorCode !== null ? { lastPersistErrorCode } : {}),
      runtimes: this.observeSnapshots(undefined, nowMs).map((s) => {
        const lastCredObs = this.pool.lastCredentialObservations.get(s.profile.id);
        return {
          id: s.profile.id, agentType: s.profile.agentType, enabled: s.profile.enabled, state: s.state,
          inFlight: s.inFlight, maxConcurrency: s.profile.maxConcurrency, weight: s.profile.weight,
          hasProxy: Boolean(s.profile.upstreamProxyUrl), consecutive429s: s.consecutive429s,
          cooldownUntil: s.cooldownUntil, haltedAt: s.haltedAt,
          ...(s.authQuarantinedAt !== null && s.authQuarantinedAt !== undefined ? { authQuarantinedAt: s.authQuarantinedAt } : {}),
          ...(s.authQuarantinedUntil !== null && s.authQuarantinedUntil !== undefined ? { authQuarantinedUntil: s.authQuarantinedUntil } : {}),
          ...(s.authProbationUntil !== null && s.authProbationUntil !== undefined ? { authProbationUntil: s.authProbationUntil } : {}),
          ...(s.authProbationReason !== null && s.authProbationReason !== undefined ? { authProbationReason: s.authProbationReason } : {}),
          ...(lastCredObs ? { credentialObservationKind: lastCredObs.kind } : {}),
          ...(s.cooldownByFamily ? { cooldownByFamily: s.cooldownByFamily } : {}),
          ...(s.modelUnavailableByFamily ? { modelUnavailableByFamily: s.modelUnavailableByFamily } : {}),
        };
      }),
    };
  }
}

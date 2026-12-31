import type { RuntimeReservation } from '../runtime-capacity.ts';
import { errorMessage } from '../runner-primitives.ts';
import {
  loadRuntimeSelectorPolicyImpl,
  type LoadRuntimeSelectorPolicyOptions,
} from '../runtime-policy-loader.ts';
import {
  CO_DUTY_FAILOVER_RETRY_AFTER_MS,
  DefaultFirstEnabledPolicy,
  HALF_OPEN_PROBE_MAX_CONCURRENCY,
  ROOT_RESERVED_OVERFLOW_SLOTS,
  StickyWeightedRendezvousPolicy,
  getBaseSlotMaxConcurrency,
  getEffectiveSlotMaxConcurrency,
  normalizeModelFamily,
  projectSnapshotForActor,
  projectSnapshotForModelFamily,
  type ModelFamilyCooldownState,
  type ModelFamilyUnavailableState,
  type RuntimeOperationalState,
  type RuntimeProfile,
  type RuntimeSelectionContext,
  type RuntimeSelectionOutcome,
  type RuntimeSelectorPolicy,
  type RuntimeSnapshot,
} from '../runtime-registry-policies.ts';
import type { RuntimePool } from './pool.ts';

export type { LoadRuntimeSelectorPolicyOptions };

/**
 * Pluggable policy loader: defaults to StickyWeightedRendezvousPolicy (`sticky-hrw`)
 * when unconfigured, with Redline 1 fail-safe fallback to DefaultFirstEnabledPolicy on errors.
 */
export async function loadRuntimeSelectorPolicy(
  env: NodeJS.ProcessEnv = process.env,
  opts?: LoadRuntimeSelectorPolicyOptions,
): Promise<RuntimeSelectorPolicy> {
  return loadRuntimeSelectorPolicyImpl(
    env,
    { createDefaultPolicy: () => new DefaultFirstEnabledPolicy(), createStickyHrwPolicy: () => new StickyWeightedRendezvousPolicy() },
    opts,
  );
}

export type FailoverProbeContext = {
  model?: string;
  releasingLease?: boolean;
  actorId?: string;
  actorKind?: RuntimeSelectionContext['actorKind'];
  actorRole?: RuntimeSelectionContext['actorRole'];
  hostMaxConcurrency?: number;
  activeBackgroundTasks?: number;
  workerLifecycleState?: RuntimeSelectionContext['workerLifecycleState'];
};

/** Selection and failover probes share the same policy and host capacity view. */
export class RuntimeRouting {
  private readonly fallbackPolicy = new DefaultFirstEnabledPolicy();
  readonly pool: RuntimePool;
  readonly observeSnapshots: (agentType?: string, nowMs?: number, modelFamily?: string, model?: string) => RuntimeSnapshot[];

  constructor(pool: RuntimePool, observeSnapshots: RuntimeRouting['observeSnapshots']) {
    this.pool = pool;
    this.observeSnapshots = observeSnapshots;
  }

  private resolveEffectiveProfile(profile: RuntimeProfile): RuntimeProfile {
    if (!this.pool.policy.resolveProfileOverrides) return profile;
    try {
      const overrides = this.pool.policy.resolveProfileOverrides(profile);
      if (!overrides) return profile;
      const nextMax =
        typeof overrides.maxConcurrency === 'number' &&
        Number.isFinite(overrides.maxConcurrency) &&
        overrides.maxConcurrency >= 1
          ? Math.floor(overrides.maxConcurrency)
          : profile.maxConcurrency;
      const nextWeight =
        typeof overrides.weight === 'number' &&
        Number.isFinite(overrides.weight) &&
        overrides.weight > 0
          ? overrides.weight
          : profile.weight;
      if (nextMax === profile.maxConcurrency && nextWeight === profile.weight) return profile;
      return { ...profile, maxConcurrency: nextMax, weight: nextWeight };
    } catch {
      return profile;
    }
  }

  projectSnapshot(profile: RuntimeProfile, nowMs: number, modelFamily?: string, model?: string): RuntimeSnapshot {
    const effectiveProfile = this.resolveEffectiveProfile(profile);
    const st = this.pool.states.get(profile.id)!;
    const authActive = st.authQuarantinedUntil !== null && st.authQuarantinedUntil > nowMs;
    const globalCooldownActive = st.cooldownUntil !== null && st.cooldownUntil > nowMs;
    const probationUntil = st.authProbationUntil ?? null;
    const probationActive = probationUntil !== null && probationUntil > nowMs;
    const effectiveCooldownUntil =
      globalCooldownActive && probationActive
        ? Math.max(st.cooldownUntil!, probationUntil)
        : globalCooldownActive
          ? st.cooldownUntil
          : probationActive
            ? probationUntil
            : null;
    const effectiveCooldownActive = effectiveCooldownUntil !== null && effectiveCooldownUntil > nowMs;
    let activeCooldownByFamily: Record<string, ModelFamilyCooldownState> | undefined;
    let modelUnavailableByFamily: Record<string, ModelFamilyUnavailableState> | undefined;
    let consecutive429sByFamily: Record<string, number> | undefined;
    let last429AtByFamily: Record<string, number> | undefined;
    if (st.cooldownByFamily) {
      for (const [fam, famSt] of Object.entries(st.cooldownByFamily)) {
        if (famSt.cooldownUntil !== null && famSt.cooldownUntil > nowMs) {
          if (!activeCooldownByFamily) activeCooldownByFamily = {};
          activeCooldownByFamily[fam] = {
            cooldownUntil: famSt.cooldownUntil,
            consecutive429s: famSt.consecutive429s,
            ...(famSt.last429AtMs !== null ? { last429AtMs: famSt.last429AtMs } : {}),
          };
        }
        if (famSt.consecutive429s > 0) {
          if (!consecutive429sByFamily) consecutive429sByFamily = {};
          consecutive429sByFamily[fam] = famSt.consecutive429s;
        }
        if (famSt.last429AtMs !== null) {
          if (!last429AtByFamily) last429AtByFamily = {};
          last429AtByFamily[fam] = famSt.last429AtMs;
        }
      }
    }
    if (st.modelUnavailableByFamily) {
      for (const [fam, famSt] of Object.entries(st.modelUnavailableByFamily)) {
        if (!modelUnavailableByFamily) modelUnavailableByFamily = {};
        modelUnavailableByFamily[fam] = {
          unavailableAtMs: famSt.unavailableAtMs,
          ...(famSt.model ? { model: famSt.model } : {}),
          ...(famSt.errorCode ? { errorCode: famSt.errorCode } : {}),
          ...(famSt.reason ? { reason: famSt.reason } : {}),
        };
        // Keep the historical family-shaped snapshot field readable for clients while
        // retaining exact model keys as the source of truth for projection.
        const entryFamily = normalizeModelFamily(famSt.model);
        if (entryFamily && !modelUnavailableByFamily[entryFamily]) {
          modelUnavailableByFamily[entryFamily] = modelUnavailableByFamily[fam];
        }
      }
    }
    const baseState: RuntimeOperationalState = !effectiveProfile.enabled ? 'disabled'
      : st.haltedAt !== null ? 'halted_fatal'
      : authActive ? 'auth_required'
      : effectiveCooldownActive ? 'cooldown'
      : 'active';
    const baseEffectiveCap =
      baseState === 'active' && effectiveCooldownUntil === null && st.consecutive429s > 0
        ? Math.min(effectiveProfile.maxConcurrency, HALF_OPEN_PROBE_MAX_CONCURRENCY)
        : effectiveProfile.maxConcurrency;
    const baseSnapshot: RuntimeSnapshot = {
      profile: effectiveProfile,
      state: baseState,
      inFlight: st.inFlight,
      ...(st.rootInFlightCount && st.rootInFlightCount > 0 ? { rootInFlightCount: st.rootInFlightCount } : {}),
      available: baseState === 'active' ? Math.max(0, baseEffectiveCap - st.inFlight) : 0,
      cooldownUntil: effectiveCooldownUntil,
      consecutive429s: st.consecutive429s,
      lastUsedAt: st.lastUsedAt,
      last429At: st.last429At,
      haltedAt: st.haltedAt,
      haltReason: st.haltReason,
      haltErrorCode: st.haltErrorCode,
      authQuarantinedAt: authActive ? st.authQuarantinedAt : null,
      authQuarantinedUntil: authActive ? st.authQuarantinedUntil : null,
      authQuarantineReason: authActive ? st.authQuarantineReason : null,
      authQuarantineErrorCode: authActive ? st.authQuarantineErrorCode : null,
      ...(probationActive
        ? {
            authProbationUntil: probationUntil,
            authProbationReason: st.authProbationReason ?? null,
          }
        : {}),
      ...(activeCooldownByFamily ? { cooldownByFamily: activeCooldownByFamily } : {}),
      ...(modelUnavailableByFamily ? { modelUnavailableByFamily } : {}),
      ...(consecutive429sByFamily ? { consecutive429sByFamily } : {}),
      ...(last429AtByFamily ? { last429AtByFamily } : {}),
    };
    const normFam = normalizeModelFamily(modelFamily);
    if (!normFam) return baseSnapshot;
    return projectSnapshotForModelFamily(baseSnapshot, normFam, nowMs, model);
  }

  hostSnapshots(agentType: string | undefined, nowMs: number, modelFamily?: string, model?: string) {
    const local = this.observeSnapshots(agentType, nowMs, modelFamily, model);
    try {
      return { snapshots: this.pool.capacity?.project(local) ?? local, verified: true };
    } catch {
      // Don't invent peer counts or suppress the next admission (which reports
      // the storage error). Keep the node from advertising unverified slots.
      return { snapshots: local.map((s) => ({ ...s, available: 0 })), verified: false };
    }
  }

  private safeSelect(snapshots: readonly RuntimeSnapshot[], ctx: RuntimeSelectionContext): RuntimeSelectionOutcome {
    try {
      const outcome = this.pool.policy.select(snapshots, ctx);
      if (outcome.ok) {
        const rawSnap = snapshots.find((s) => s.profile.id === outcome.runtime.id);
        const snap =
          rawSnap && ctx.modelFamily ? projectSnapshotForModelFamily(rawSnap, ctx.modelFamily, ctx.nowMs, ctx.model) : rawSnap;
        const resolvedMax = Math.max(1, outcome.runtime.maxConcurrency || snap?.profile.maxConcurrency || 1);
        const cap = snap ? getEffectiveSlotMaxConcurrency(snap, ctx, resolvedMax) : 0;
        if (!snap || !snap.profile.enabled || snap.state !== 'active' || snap.inFlight >= cap) {
          throw new Error(`Policy "${this.pool.policy.name}" selected non-active or at-capacity runtime "${outcome.runtime.id}"`);
        }
      }
      return outcome;
    } catch (err) {
      this.pool.emitAlert({
        level: 'critical',
        code: 'policy_runtime_error',
        message: `Runtime policy "${this.pool.policy.name}" failed (${errorMessage(err)}); falling back to DefaultFirstEnabledPolicy`,
        ts: ctx.nowMs,
      });
      const fallback = this.fallbackPolicy.select(snapshots, ctx);
      return fallback.ok ? { ...fallback, reason: 'fallback_default' } : fallback;
    }
  }

  hostSelector(ctx: RuntimeSelectionContext) {
    const type = ctx.agentType.trim().toLowerCase();
    return (host: RuntimeSnapshot[]): RuntimeSelectionOutcome => {
      const snapshots = host.filter((s) => s.profile.agentType === type);
      if (!snapshots.length) return { ok: false, reason: 'no_runtimes_configured' };
      const roleSnapshots = snapshots.map((snapshot) => projectSnapshotForActor(snapshot, ctx));
      const rawTotal = host.reduce((n, s) => n + s.inFlight, 0);
      const rawRoot = host.reduce((n, s) => n + Math.max(0, s.rootInFlightCount ?? 0), 0);
      const observedRawHost = ctx.hostInFlight === undefined
        ? rawTotal
        : this.pool.capacity
          ? Math.max(rawTotal, ctx.hostInFlight)
          : ctx.hostInFlight;
      if (ctx.actorKind === 'root' && rawRoot >= ROOT_RESERVED_OVERFLOW_SLOTS) {
        return { ok: false, reason: 'all_at_capacity' };
      }
      const projectedHostInFlight = ctx.actorKind === 'root'
        ? observedRawHost
        : Math.max(0, observedRawHost - rawRoot);
      return this.safeSelect(roleSnapshots, {
        ...ctx,
        hostInFlight: projectedHostInFlight,
      });
    };
  }

  reserve(ctx: RuntimeSelectionContext): RuntimeReservation {
    const local = this.observeSnapshots(undefined, ctx.nowMs, ctx.modelFamily, ctx.model);
    const select = this.hostSelector(ctx);
    if (!this.pool.capacity) return { outcome: select(local) };
    try {
      return this.pool.capacity.reserve(local, select, ctx.actorKind);
    } catch (err) {
      // Contention or storage failure must never fall back to a private quota.
      this.pool.emitCapacityError(err, ctx.nowMs);
      return { outcome: { ok: false, reason: 'all_at_capacity' } };
    }
  }

  probeFailoverAvailability(
    agentType: string,
    failedRuntimeId: string,
    nowMs: number,
    fallbackRetryAfterMs: number,
    probeActorId: string,
    modelFamily?: string,
    liveProbeOpts?: FailoverProbeContext,
    model?: string,
  ): {
    remainingHealthy: number;
    hasHealthyCoDuty: boolean;
    emergencyStandbyEligible: boolean;
    retryAfterMs: number;
    unavailableReason?:
      | 'no_runtimes_configured'
      | 'all_halted_fatal'
      | 'all_cooldown'
      | 'all_auth_required'
      | 'all_model_unavailable'
      | 'all_at_capacity';
  } {
    const normFam = normalizeModelFamily(modelFamily);
    // Skip re-advancing `failedRuntimeId` (caller just transitioned and probed it at `nowMs`),
    // avoiding a duplicate seed-credential filesystem probe during `recordAuthExpired`.
    this.pool.refreshProfiles(agentType, nowMs, failedRuntimeId);
    const { snapshots: host } = this.hostSnapshots(undefined, nowMs, normFam, model);
    const snaps = host.filter((s) => s.profile.agentType === agentType.trim().toLowerCase());
    const remainingHealthy = snaps.filter((s) => s.profile.enabled && s.state === 'active').length;
    const probeSnapshots: RuntimeSnapshot[] = snaps.map((s) => ({
      ...s,
      inFlight: 0,
      available: s.state === 'active' ? getBaseSlotMaxConcurrency(s) : 0,
    }));
    const probe = this.safeSelect(probeSnapshots, {
      agentType,
      actorId: probeActorId,
      ...(normFam ? { modelFamily: normFam } : {}),
      ...(model ? { model } : {}),
      priorRuntimeId: null,
      priorSessionId: null,
      priorLastTurnAtMs: null,
      priorCompacted: false,
      nowMs,
      hostInFlight: 0,
      probeOnly: true,
    });
    const hasHealthyCoDuty =
      (probe.ok && probe.runtime.id !== failedRuntimeId && !probe.emergencyStandby) ||
      (!probe.ok && probe.reason === 'all_at_capacity');
    const emergencyStandbyEligible = probe.ok && Boolean(probe.emergencyStandby);
    let retryAfterMs =
      hasHealthyCoDuty || emergencyStandbyEligible
        ? CO_DUTY_FAILOVER_RETRY_AFTER_MS
        : !probe.ok && probe.retryAfterMs !== undefined
          ? probe.retryAfterMs
          : fallbackRetryAfterMs;

    let unavailableReason:
      | 'no_runtimes_configured'
      | 'all_halted_fatal'
      | 'all_cooldown'
      | 'all_auth_required'
      | 'all_model_unavailable'
      | 'all_at_capacity'
      | undefined;
    if (!probe.ok) {
      unavailableReason = probe.reason;
    } else if (liveProbeOpts) {
      // Non-mutating selection against live load using the policy's real effective capacity
      // (including shift/standby/host caps), accounting for the lease currently being released.
      const releasing = liveProbeOpts.releasingLease === true;
      const liveSnapshots: RuntimeSnapshot[] = releasing
        ? snaps.map((s) => {
            if (s.profile.id !== failedRuntimeId) return s;
            const nextInFlight = Math.max(0, s.inFlight - 1);
            return {
              ...s,
              inFlight: nextInFlight,
              available: s.state === 'active' ? Math.max(0, getBaseSlotMaxConcurrency(s) - nextInFlight) : 0,
            };
          })
        : snaps;
      const liveHostInFlight = Math.max(0, host.reduce((n, s) => n + s.inFlight, 0) - (releasing ? 1 : 0));
      const liveSelection = this.safeSelect(liveSnapshots, {
        agentType,
        actorId: liveProbeOpts.actorId ?? probeActorId,
        ...(liveProbeOpts.actorKind !== undefined ? { actorKind: liveProbeOpts.actorKind } : {}),
        ...(liveProbeOpts.actorRole !== undefined ? { actorRole: liveProbeOpts.actorRole } : {}),
        ...(normFam ? { modelFamily: normFam } : {}),
        ...(liveProbeOpts.model || model ? { model: liveProbeOpts.model ?? model } : {}),
        priorRuntimeId: null,
        priorSessionId: null,
        priorLastTurnAtMs: null,
        priorCompacted: true,
        nowMs,
        hostInFlight: liveHostInFlight,
        ...(liveProbeOpts.hostMaxConcurrency !== undefined ? { hostMaxConcurrency: liveProbeOpts.hostMaxConcurrency } : {}),
        ...(liveProbeOpts.activeBackgroundTasks !== undefined ? { activeBackgroundTasks: liveProbeOpts.activeBackgroundTasks } : {}),
        ...(liveProbeOpts.workerLifecycleState !== undefined ? { workerLifecycleState: liveProbeOpts.workerLifecycleState } : {}),
        probeOnly: true,
      });
      if (!liveSelection.ok) {
        unavailableReason = liveSelection.reason;
        if (liveSelection.reason === 'all_cooldown' && liveSelection.retryAfterMs !== undefined) {
          retryAfterMs = liveSelection.retryAfterMs;
        }
      }
    }
    return {
      remainingHealthy,
      hasHealthyCoDuty,
      emergencyStandbyEligible,
      retryAfterMs,
      ...(unavailableReason ? { unavailableReason } : {}),
    };
  }
}

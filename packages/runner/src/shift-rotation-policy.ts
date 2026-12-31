// Config-driven staggered shift rotation policy with deterministic daily triangular jitter,
// 4-branch sticky prompt-cache handover, weighted bounded-load HRW, and reactive emergency standby.
// Pure OSS: zero hardcoded account IDs, proxies, ports, or host paths.

import {
  HALF_OPEN_PROBE_MAX_CONCURRENCY,
  classifyUnavailableSnapshots,
  effectiveRuntimeMaxConcurrency,
  getBaseSlotMaxConcurrency,
  getEffectiveSlotMaxConcurrency,
  isHalfOpenProbeSnapshot,
  isRootInteractiveActor,
  normalizeModelFamily,
  projectSnapshotForModelFamily,
  selectWeightedBoundedLoadHrw,
  type ActorRoleClass,
  type RuntimeHealth,
  type RuntimeProfile,
  type RuntimeRegistryAlert,
  type RuntimeSelectionOutcome,
  type RuntimeSelectionReason,
  type RuntimeSelectorPolicy,
  type RuntimeSnapshot,
} from './runtime-registry.ts';
import {
  compileShiftWindowMinutes,
  computeDailyTriangularJitterMinutes,
  DEFAULT_SHIFT_DEFAULTS,
  evaluateCompiledShiftState,
  inferActorRoleClass,
  loadShiftScheduleConfig,
  parseShiftScheduleConfig,
  parseShiftTimeMinutes,
  type CompiledShiftSpec,
  type EmergencyStandbyState,
  type ResolvedShiftWindow,
  type ScheduleWindowRotationPolicyOptions,
  type ShiftEdge,
  type ShiftPhase,
  type ShiftPhaseEvaluation,
  type ShiftRuntimeSelectionContext,
  type ShiftScheduleConfig,
  type ShiftSchedulePolicyOverrides,
  type ShiftWindowSpec,
} from './shift-schedule-config.ts';
import type { PersistentWorkerLifecycleManager } from './worker-lifecycle.ts';

export {
  computeDailyTriangularJitterMinutes,
  DEFAULT_SHIFT_DEFAULTS,
  inferActorRoleClass,
  loadShiftScheduleConfig,
  parseShiftScheduleConfig,
  parseShiftTimeMinutes,
  type EmergencyStandbyState,
  type ResolvedShiftWindow,
  type ScheduleWindowRotationPolicyOptions,
  type ShiftEdge,
  type ShiftPhase,
  type ShiftPhaseEvaluation,
  type ShiftRuntimeSelectionContext,
  type ShiftScheduleConfig,
  type ShiftSchedulePolicyOverrides,
  type ShiftWindowSpec,
};

/**
 * Select the least-loaded accepting runtime for a fresh actor with no cache affinity.
 * Minimizes projected weighted load `(inFlight + 1) / weight`, breaking ties by
 * lowest slot utilization (`inFlight / cap`), oldest `lastUsedAt` (never-used first),
 * and lexicographical `profile.id`.
 */
function selectWeightedLeastLoadedRuntime(
  candidates: readonly RuntimeSnapshot[],
  capMap: ReadonlyMap<string, number>,
): RuntimeSnapshot | null {
  let best: RuntimeSnapshot | null = null;
  let bestWeightedLoad = Number.POSITIVE_INFINITY;
  let bestUtil = Number.POSITIVE_INFINITY;
  let bestLastUsedAt = Number.POSITIVE_INFINITY;
  for (const snap of candidates) {
    const cap = capMap.get(snap.profile.id) ?? snap.profile.maxConcurrency;
    if (snap.inFlight >= cap) continue;
    const inFlight = Math.max(0, snap.inFlight);
    const weight = Number.isFinite(snap.profile.weight) && snap.profile.weight > 0 ? snap.profile.weight : 1;
    const weightedLoad = (inFlight + 1) / weight;
    const util = inFlight / Math.max(1, cap);
    const lastUsedAt = snap.lastUsedAt === null ? Number.NEGATIVE_INFINITY : snap.lastUsedAt;
    const loadCmp = Math.abs(weightedLoad - bestWeightedLoad) <= 1e-12 ? 0 : weightedLoad < bestWeightedLoad ? -1 : 1;
    const utilCmp = Math.abs(util - bestUtil) <= 1e-12 ? 0 : util < bestUtil ? -1 : 1;
    if (
      best === null ||
      loadCmp < 0 ||
      (loadCmp === 0 &&
        (utilCmp < 0 ||
          (utilCmp === 0 &&
            (lastUsedAt < bestLastUsedAt ||
              (lastUsedAt === bestLastUsedAt && snap.profile.id < best.profile.id)))))
    ) {
      best = snap;
      bestWeightedLoad = weightedLoad;
      bestUtil = util;
      bestLastUsedAt = lastUsedAt;
    }
  }
  return best;
}

export class ScheduleWindowRotationPolicy implements RuntimeSelectorPolicy {
  readonly name = 'schedule-window';

  private readonly timezone: string;
  private readonly jitterSeed: string;
  private readonly maxJitterMinutes: number;
  private readonly idleCacheTtlMs: Readonly<Record<ActorRoleClass, number>>;
  private readonly hardDrainOffsetMs: Readonly<Record<ActorRoleClass, number>>;
  private readonly maxOverflowMs: number;
  private readonly suggestCompactLeadMs: number;
  private readonly allCooldownWaitThresholdMs: number;
  private readonly emergencyStandbyMaxConcurrency: number;
  private readonly emergencyStandbyTtlMs: number;
  private readonly alertDedupMs: number;
  private readonly hostMaxConcurrency: number;
  private readonly workerLifecycle?: Pick<PersistentWorkerLifecycleManager, 'isProtectedFromEviction' | 'get'>;
  private readonly compiledByRuntime = new Map<string, CompiledShiftSpec>();

  private readonly emergencyStandbyByAgent = new Map<string, EmergencyStandbyState>();
  private readonly standbyBlockedUntilByAgent = new Map<string, Map<string, number>>();
  private readonly warnedUnscheduled = new Set<string>();
  private readonly lastEmergencyAlertAtByAgent = new Map<string, number>();

  constructor(rawConfig: ShiftScheduleConfig, opts?: ScheduleWindowRotationPolicyOptions) {
    const cfg = parseShiftScheduleConfig(rawConfig);
    this.workerLifecycle = opts?.workerLifecycle;
    this.timezone = cfg.timezone ?? DEFAULT_SHIFT_DEFAULTS.timezone;
    this.jitterSeed = cfg.jitterSeed ?? DEFAULT_SHIFT_DEFAULTS.jitterSeed;
    this.maxJitterMinutes = cfg.maxJitterMinutes ?? DEFAULT_SHIFT_DEFAULTS.maxJitterMinutes;
    this.idleCacheTtlMs = { ...DEFAULT_SHIFT_DEFAULTS.idleCacheTtlMs, ...(cfg.idleCacheTtlMs ?? {}) };
    this.hardDrainOffsetMs = { ...DEFAULT_SHIFT_DEFAULTS.hardDrainOffsetMs, ...(cfg.hardDrainOffsetMs ?? {}) };
    this.maxOverflowMs = Math.max(0, ...Object.values(this.hardDrainOffsetMs));
    this.suggestCompactLeadMs = cfg.suggestCompactLeadMs ?? DEFAULT_SHIFT_DEFAULTS.suggestCompactLeadMs;
    this.allCooldownWaitThresholdMs = cfg.allCooldownWaitThresholdMs ?? DEFAULT_SHIFT_DEFAULTS.allCooldownWaitThresholdMs;
    this.emergencyStandbyMaxConcurrency = cfg.emergencyStandbyMaxConcurrency ?? DEFAULT_SHIFT_DEFAULTS.emergencyStandbyMaxConcurrency;
    this.emergencyStandbyTtlMs = cfg.emergencyStandbyTtlMs ?? DEFAULT_SHIFT_DEFAULTS.emergencyStandbyTtlMs;
    this.alertDedupMs = cfg.alertDedupMs ?? DEFAULT_SHIFT_DEFAULTS.alertDedupMs;
    this.hostMaxConcurrency = cfg.hostMaxConcurrency ?? DEFAULT_SHIFT_DEFAULTS.hostMaxConcurrency;

    for (const spec of cfg.shifts) {
      const { activeStartMin, drainStartMin, shiftEndMin } = compileShiftWindowMinutes(
        spec.runtimeId, spec.activeStart, spec.drainStart, spec.shiftEnd, spec.runtimeId,
      );
      this.compiledByRuntime.set(spec.runtimeId, { spec, activeStartMin, drainStartMin, shiftEndMin });
    }
  }

  isWorkerProtectedFromEviction(ctx: ShiftRuntimeSelectionContext): boolean {
    if ((ctx.activeBackgroundTasks ?? 0) > 0) return true;
    if (ctx.workerLifecycleState === 'waiting_background' || ctx.workerLifecycleState === 'active_turn') return true;
    return this.workerLifecycle?.isProtectedFromEviction(ctx.actorId) === true;
  }

  evaluateShiftState(runtimeId: string, nowMs: number): ShiftPhaseEvaluation {
    return evaluateCompiledShiftState({
      runtimeId,
      compiled: this.compiledByRuntime.get(runtimeId),
      timezone: this.timezone,
      jitterSeed: this.jitterSeed,
      maxJitterMinutes: this.maxJitterMinutes,
      maxOverflowMs: this.maxOverflowMs,
      nowMs,
    });
  }

  private normalizeAgentKey(agentType?: string): string {
    return (agentType ?? '').trim().toLowerCase() || 'default';
  }

  private normalizeStandbyKey(agentType?: string, modelFamily?: string): string {
    const agentKey = this.normalizeAgentKey(agentType);
    const fam = normalizeModelFamily(modelFamily);
    return fam ? `${agentKey}:${fam}` : agentKey;
  }

  private getStandbyBlockedMap(standbyKey: string): Map<string, number> {
    let m = this.standbyBlockedUntilByAgent.get(standbyKey);
    if (!m) {
      m = new Map<string, number>();
      this.standbyBlockedUntilByAgent.set(standbyKey, m);
    }
    return m;
  }

  getEmergencyStandbyState(nowMs?: number, agentType?: string, modelFamily?: string): EmergencyStandbyState | null {
    const isLive = (sb: EmergencyStandbyState | undefined): sb is EmergencyStandbyState =>
      Boolean(sb && (nowMs === undefined || nowMs < sb.expiresAt));
    if (agentType !== undefined) {
      const agentKey = this.normalizeAgentKey(agentType);
      const fam = normalizeModelFamily(modelFamily);
      if (fam) {
        const sb = this.emergencyStandbyByAgent.get(`${agentKey}:${fam}`);
        return isLive(sb) ? { ...sb } : null;
      }
      const exact = this.emergencyStandbyByAgent.get(agentKey);
      if (isLive(exact)) return { ...exact };
      const prefix = `${agentKey}:`;
      for (const [k, sb] of this.emergencyStandbyByAgent.entries()) {
        if (k.startsWith(prefix) && isLive(sb)) {
          return { ...sb };
        }
      }
      return null;
    }
    for (const sb of this.emergencyStandbyByAgent.values()) {
      if (isLive(sb)) {
        return { ...sb };
      }
    }
    return null;
  }

  resolveProfileOverrides(
    profile: RuntimeProfile,
  ): { readonly maxConcurrency?: number; readonly weight?: number } | undefined {
    const spec = this.compiledByRuntime.get(profile.id)?.spec;
    if (!spec) return undefined;
    if (spec.maxConcurrency === undefined && spec.weight === undefined) return undefined;
    return {
      ...(spec.maxConcurrency !== undefined ? { maxConcurrency: spec.maxConcurrency } : {}),
      ...(spec.weight !== undefined ? { weight: spec.weight } : {}),
    };
  }

  private getEffectiveCap(snap: RuntimeSnapshot, standbyId: string | null): number {
    const shiftCap = this.compiledByRuntime.get(snap.profile.id)?.spec.maxConcurrency;
    let cap = shiftCap !== undefined ? shiftCap : snap.profile.maxConcurrency;
    if (standbyId === snap.profile.id) {
      cap = Math.min(cap, this.emergencyStandbyMaxConcurrency);
    }
    if (isHalfOpenProbeSnapshot(snap)) {
      cap = Math.min(cap, HALF_OPEN_PROBE_MAX_CONCURRENCY);
    }
    return Math.max(1, cap);
  }

  private withEffectiveProfileOverrides(snaps: readonly RuntimeSnapshot[]): RuntimeSnapshot[] {
    return snaps.map((s) => {
      const spec = this.compiledByRuntime.get(s.profile.id)?.spec;
      if (!spec) return s;
      const nextWeight = spec.weight !== undefined ? spec.weight : s.profile.weight;
      const nextMax = spec.maxConcurrency !== undefined ? spec.maxConcurrency : s.profile.maxConcurrency;
      if (nextWeight === s.profile.weight && nextMax === s.profile.maxConcurrency) return s;
      const nextProfile: RuntimeProfile = { ...s.profile, weight: nextWeight, maxConcurrency: nextMax };
      const nextCap = getBaseSlotMaxConcurrency({ ...s, profile: nextProfile }, nextMax);
      return {
        ...s,
        profile: nextProfile,
        available: s.state === 'active' ? Math.max(0, nextCap - s.inFlight) : 0,
      };
    });
  }

  private resolveAcceptingSet(
    enabled: readonly RuntimeSnapshot[],
    phaseById: ReadonlyMap<string, ShiftPhaseEvaluation>,
    nowMs: number,
    probeOnly: boolean,
    standbyKey: string,
    modelFamily?: string,
  ): {
    accepting: RuntimeSnapshot[];
    standbyId: string | null;
    waitCooldownMs?: number;
    alert?: RuntimeRegistryAlert;
  } {
    const scheduledActive = enabled.filter((s) => phaseById.get(s.profile.id)?.phase === 'ACTIVE');
    const healthyScheduledActive = scheduledActive.filter((s) => s.state === 'active');
    const standbyBlockedUntil = this.getStandbyBlockedMap(standbyKey);
    const familyTag = modelFamily ? ` (family=${modelFamily})` : '';

    // On-duty recovered: immediately release emergency standby and clear rotation blocks for this scope.
    if (healthyScheduledActive.length > 0) {
      if (!probeOnly) {
        this.emergencyStandbyByAgent.delete(standbyKey);
        standbyBlockedUntil.clear();
      }
      return { accepting: healthyScheduledActive, standbyId: null };
    }

    // Check already-awake emergency standby BEFORE <=90s wait threshold so active standby traffic never freezes.
    let expiredStandbyId: string | null = null;
    const currentStandby = this.emergencyStandbyByAgent.get(standbyKey) ?? null;
    if (currentStandby) {
      const sb = currentStandby;
      const sbSnap = enabled.find((s) => s.profile.id === sb.runtimeId) ?? null;
      const expired = nowMs >= sb.expiresAt;
      const invalid = !sbSnap || sbSnap.state !== 'active' || phaseById.get(sbSnap.profile.id)?.phase === 'ACTIVE';
      if (expired || invalid) {
        if (expired) expiredStandbyId = sb.runtimeId;
        if (!probeOnly) {
          if (expired) standbyBlockedUntil.set(sb.runtimeId, nowMs + this.emergencyStandbyTtlMs);
          this.emergencyStandbyByAgent.delete(standbyKey);
        }
      } else {
        let alert: RuntimeRegistryAlert | undefined;
        const lastAlertAt = this.lastEmergencyAlertAtByAgent.get(standbyKey) ?? Number.NEGATIVE_INFINITY;
        if (!probeOnly && nowMs - lastAlertAt >= this.alertDedupMs) {
          this.lastEmergencyAlertAtByAgent.set(standbyKey, nowMs);
          alert = {
            level: 'warn',
            code: 'emergency_standby_activated',
            runtimeId: sbSnap.profile.id,
            message: `All on-duty runtimes unavailable${familyTag}; standby "${sbSnap.profile.id}" remains active (cap ${sb.maxConcurrency}, TTL ${Math.round(this.emergencyStandbyTtlMs / 60_000)}m)`,
            ts: nowMs,
          };
        }
        return { accepting: [sbSnap], standbyId: sbSnap.profile.id, ...(alert ? { alert } : {}) };
      }
    }

    // No standby currently awake: only prevent WAKING a sleeping account when on-duty cooldown <= 90s.
    const cooldownOnDuty = scheduledActive.filter((s) => s.state === 'cooldown');
    if (cooldownOnDuty.length > 0) {
      let minRem = Number.POSITIVE_INFINITY;
      for (const c of cooldownOnDuty) {
        if (c.cooldownUntil !== null) {
          minRem = Math.min(minRem, Math.max(1_000, c.cooldownUntil - nowMs));
        }
      }
      const minCooldownRemainingMs = Number.isFinite(minRem) ? minRem : 120_000;
      if (minCooldownRemainingMs <= this.allCooldownWaitThresholdMs) {
        return { accepting: [], standbyId: null, waitCooldownMs: minCooldownRemainingMs };
      }
    }

    if (!probeOnly) {
      for (const [id, until] of standbyBlockedUntil.entries()) {
        if (until <= nowMs) standbyBlockedUntil.delete(id);
      }
    }
    const isBlocked = (id: string): boolean =>
      (expiredStandbyId !== null && id === expiredStandbyId) ||
      (standbyBlockedUntil.get(id) ?? 0) > nowMs;

    // > 90s all-on-duty cooldown (or all on-duty halted_fatal / schedule gap): wake single most-rested unblocked runtime.
    const allHealthyOffDuty = enabled
      .filter((s) => s.state === 'active' && phaseById.get(s.profile.id)?.phase !== 'ACTIVE')
      .sort((a, b) => {
        const restA = phaseById.get(a.profile.id)?.restedMs ?? 0;
        const restB = phaseById.get(b.profile.id)?.restedMs ?? 0;
        if (restB !== restA) return restB - restA;
        return a.profile.id < b.profile.id ? -1 : a.profile.id > b.profile.id ? 1 : 0;
      });
    const eligibleOffDuty = allHealthyOffDuty.filter((s) => !isBlocked(s.profile.id));
    let standbySnap = eligibleOffDuty[0] ?? null;
    if (!standbySnap && allHealthyOffDuty.length > 0) {
      // Sole healthy off-duty fallback (or all healthy off-duty slots currently carry rotation blocks):
      // prefer a slot other than the just-expired standby if multiple exist, otherwise renew the sole
      // healthy standby instead of self-locking the entire pool into a 30-minute blackout.
      standbySnap =
        allHealthyOffDuty.find((s) => s.profile.id !== expiredStandbyId) ??
        allHealthyOffDuty[0]!;
      if (!probeOnly) {
        standbyBlockedUntil.delete(standbySnap.profile.id);
      }
    }

    if (!standbySnap) {
      return { accepting: [], standbyId: null };
    }

    let alert: RuntimeRegistryAlert | undefined;
    if (!probeOnly) {
      const standbyCap = this.getEffectiveCap(standbySnap, standbySnap.profile.id);
      this.emergencyStandbyByAgent.set(standbyKey, {
        runtimeId: standbySnap.profile.id,
        activatedAt: nowMs,
        expiresAt: nowMs + this.emergencyStandbyTtlMs,
        maxConcurrency: standbyCap,
        ...(modelFamily ? { modelFamily } : {}),
      });
      const lastAlertAt = this.lastEmergencyAlertAtByAgent.get(standbyKey) ?? Number.NEGATIVE_INFINITY;
      if (nowMs - lastAlertAt >= this.alertDedupMs) {
        this.lastEmergencyAlertAtByAgent.set(standbyKey, nowMs);
        alert = {
          level: 'warn',
          code: 'emergency_standby_activated',
          runtimeId: standbySnap.profile.id,
          message: `All on-duty runtimes unavailable${familyTag}; woke most-rested standby "${standbySnap.profile.id}" (cap ${standbyCap}, TTL ${Math.round(this.emergencyStandbyTtlMs / 60_000)}m)`,
          ts: nowMs,
        };
      }
    }

    return { accepting: [standbySnap], standbyId: standbySnap.profile.id, ...(alert ? { alert } : {}) };
  }

  select(snapshots: readonly RuntimeSnapshot[], ctx: ShiftRuntimeSelectionContext): RuntimeSelectionOutcome {
    const modelFamily = normalizeModelFamily(ctx.modelFamily);
    const overriddenSnapshots = this.withEffectiveProfileOverrides(snapshots);
    const scopedSnapshots = modelFamily
      ? overriddenSnapshots.map((s) => projectSnapshotForModelFamily(s, modelFamily, ctx.nowMs, ctx.model))
      : overriddenSnapshots;
    const enabled = scopedSnapshots.filter((s) => s.profile.enabled);
    if (enabled.length === 0) return { ok: false, reason: 'no_runtimes_configured' };

    const roleProjectedInFlight = scopedSnapshots.reduce((acc, s) => {
      const rootLoad = s.rootInFlightCount ?? 0;
      return acc + (isRootInteractiveActor(ctx) ? s.inFlight : Math.max(0, s.inFlight - rootLoad));
    }, 0);
    const totalInFlight = ctx.hostInFlight ?? roleProjectedInFlight;
    const baseHostCap = ctx.hostMaxConcurrency ?? this.hostMaxConcurrency;
    const effectiveHostCap = effectiveRuntimeMaxConcurrency(baseHostCap, ctx);
    if (totalInFlight >= effectiveHostCap) return { ok: false, reason: 'all_at_capacity' };
    const hostAtNormalCap = totalInFlight >= baseHostCap;

    let unscheduledAlert: RuntimeRegistryAlert | undefined;
    const phaseById = new Map<string, ShiftPhaseEvaluation>();
    for (const s of enabled) {
      if (!ctx.probeOnly && !this.compiledByRuntime.has(s.profile.id) && !this.warnedUnscheduled.has(s.profile.id) && !unscheduledAlert) {
        this.warnedUnscheduled.add(s.profile.id);
        unscheduledAlert = {
          level: 'critical',
          code: 'shift_schedule_unmatched_runtime',
          runtimeId: s.profile.id,
          message: `Enabled runtime "${s.profile.id}" is missing from shift schedule (check for runtimeId typo); treating as fail-safe ACTIVE`,
          ts: ctx.nowMs,
        };
      }
      phaseById.set(s.profile.id, this.evaluateShiftState(s.profile.id, ctx.nowMs));
    }

    const standbyKey = this.normalizeStandbyKey(ctx.agentType || enabled[0]?.profile.agentType, modelFamily);
    const { accepting, standbyId, waitCooldownMs, alert: standbyAlert } = this.resolveAcceptingSet(
      enabled,
      phaseById,
      ctx.nowMs,
      Boolean(ctx.probeOnly),
      standbyKey,
      modelFamily,
    );
    const alert = unscheduledAlert ?? standbyAlert;
    const isStandby = standbyId !== null;
    const capMap = new Map<string, number>();
    for (const s of enabled) capMap.set(s.profile.id, this.getEffectiveCap(s, standbyId));
    const rootCapMap = isRootInteractiveActor(ctx)
      ? new Map<string, number>(
          enabled.map((s) => [s.profile.id, getEffectiveSlotMaxConcurrency(s, ctx, capMap.get(s.profile.id)!)]),
        )
      : undefined;
    const weightedAccepting = accepting;

    const pickFromAccepting = (
      reason: RuntimeSelectionReason,
      priorId: string | null,
      rootStickyFallback?: { readonly snap: RuntimeSnapshot; readonly reason: RuntimeSelectionReason; readonly suggestCompactHint?: boolean },
    ): RuntimeSelectionOutcome => {
      if (weightedAccepting.length === 0) {
        if (waitCooldownMs !== undefined) {
          return {
            ok: false,
            reason: 'all_cooldown',
            retryAfterMs: waitCooldownMs,
            minCooldownRemainingMs: waitCooldownMs,
            ...(alert ? { alert } : {}),
          };
        }
        const acceptedIds = new Set(accepting.map((s) => s.profile.id));
        const classifiable = enabled.filter(
          (s) => s.state !== 'active' || phaseById.get(s.profile.id)?.phase === 'ACTIVE' || acceptedIds.has(s.profile.id),
        );
        const unavail = classifyUnavailableSnapshots(
          classifiable.length > 0 ? classifiable : enabled.filter((s) => s.state !== 'active'),
          ctx.nowMs,
        );
        return alert ? { ...unavail, alert } : unavail;
      }
      const selectFromPool = (poolCapMap: ReadonlyMap<string, number>): RuntimeSnapshot | null =>
        reason === 'fresh_assign'
          ? selectWeightedLeastLoadedRuntime(weightedAccepting, poolCapMap)
          : selectWeightedBoundedLoadHrw(weightedAccepting, ctx.actorId, poolCapMap);
      const normalChosen = !hostAtNormalCap
        ? selectFromPool(capMap)
        : null;
      if (normalChosen) {
        return {
          ok: true,
          runtime: normalChosen.profile,
          reason: isStandby ? 'emergency_standby' : reason,
          switchedRuntime: priorId !== null && normalChosen.profile.id !== priorId,
          ...(isStandby ? { emergencyStandby: true } : {}),
          ...(alert ? { alert } : {}),
        };
      }
      if (rootCapMap) {
        if (rootStickyFallback) {
          const rootStickyCap = rootCapMap.get(rootStickyFallback.snap.profile.id) ?? 0;
          if (rootStickyFallback.snap.inFlight < rootStickyCap) {
            const stickyIsStandby = isStandby && standbyId === rootStickyFallback.snap.profile.id;
            return {
              ok: true,
              runtime: rootStickyFallback.snap.profile,
              reason: stickyIsStandby ? 'emergency_standby' : rootStickyFallback.reason,
              switchedRuntime: false,
              ...(stickyIsStandby ? { emergencyStandby: true } : {}),
              ...(rootStickyFallback.suggestCompactHint ? { suggestCompactHint: true } : {}),
              ...(alert ? { alert } : {}),
            };
          }
        }
        const rootChosen = selectFromPool(rootCapMap);
        if (rootChosen) {
          return {
            ok: true,
            runtime: rootChosen.profile,
            reason: isStandby ? 'emergency_standby' : reason,
            switchedRuntime: priorId !== null && rootChosen.profile.id !== priorId,
            ...(isStandby ? { emergencyStandby: true } : {}),
            ...(alert ? { alert } : {}),
          };
        }
      }
      return { ok: false, reason: 'all_at_capacity', ...(alert ? { alert } : {}) };
    };

    // Branch 1: Fresh assignment (never assign new actors to DRAINING)
    if (ctx.priorRuntimeId === null) {
      return pickFromAccepting('fresh_assign', null);
    }

    const prior = enabled.find((s) => s.profile.id === ctx.priorRuntimeId) ?? null;

    // Branch 3: Prior missing, disabled, cooldown, auth_required, or halted_fatal -> immediate reactive failover
    if (!prior || prior.state !== 'active') {
      return pickFromAccepting(
        prior?.state === 'auth_required' ? 'failover_auth' : 'failover_cooldown',
        ctx.priorRuntimeId,
      );
    }

    const priorPhase = phaseById.get(prior.profile.id)!;
    const priorCap = capMap.get(prior.profile.id) ?? getBaseSlotMaxConcurrency(prior);
    const priorIsAccepting = accepting.some((s) => s.profile.id === prior.profile.id);
    const protectedFromEviction = this.isWorkerProtectedFromEviction(ctx);

    // Branch 2: Prior is ACTIVE & healthy & within capacity -> stay sticky
    if (priorIsAccepting) {
      if (!hostAtNormalCap && prior.inFlight < priorCap) {
        return {
          ok: true,
          runtime: prior.profile,
          reason: isStandby ? 'emergency_standby' : 'sticky_hit',
          switchedRuntime: false,
          ...(isStandby ? { emergencyStandby: true } : {}),
          ...(alert ? { alert } : {}),
        };
      }
      // Never migrate a protected waiting_background / active_turn worker onto another runtime on capacity saturation.
      if (protectedFromEviction) {
        if (rootCapMap && prior.inFlight < (rootCapMap.get(prior.profile.id) ?? priorCap)) {
          return {
            ok: true,
            runtime: prior.profile,
            reason: isStandby ? 'emergency_standby' : 'sticky_hit',
            switchedRuntime: false,
            ...(isStandby ? { emergencyStandby: true } : {}),
            ...(alert ? { alert } : {}),
          };
        }
        return { ok: false, reason: 'all_at_capacity', ...(alert ? { alert } : {}) };
      }
      return pickFromAccepting('failover_capacity', ctx.priorRuntimeId, { snap: prior, reason: 'sticky_hit' });
    }

    // Branch 4: Prior is DRAINING / DRAIN_OVERFLOW / RESTING (and healthy)
    const role = ctx.actorRole ?? inferActorRoleClass(ctx.actorKind);
    const idleTtl = this.idleCacheTtlMs[role];
    const hardDeadlineMs = priorPhase.window
      ? priorPhase.window.shiftEndMs + this.hardDrainOffsetMs[role]
      : Number.NEGATIVE_INFINITY;

    // (i) Compact boundary -> 0 cache wasted migration (never evict active/background-waiting worker for null sessionId)
    if (ctx.priorCompacted || (!protectedFromEviction && ctx.priorSessionId === null)) {
      return pickFromAccepting('handover_compact', ctx.priorRuntimeId);
    }

    // (ii) Idle TTL expiry -> upstream prefix cache naturally expired -> 0 cache wasted migration
    // Workers in waiting_background (activeBackgroundTasks > 0 or ctx wait) are NEVER idle-evicted.
    const idleMs = ctx.priorLastTurnAtMs !== null ? Math.max(0, ctx.nowMs - ctx.priorLastTurnAtMs) : Number.POSITIVE_INFINITY;
    if (!protectedFromEviction && (idleTtl <= 0 || idleMs >= idleTtl)) {
      return pickFromAccepting('handover_idle_expired', ctx.priorRuntimeId);
    }

    // (iii) Hard drain deadline (or already RESTING) -> force migrate (unless protected by active background tasks)
    if (!protectedFromEviction && (priorPhase.phase === 'RESTING' || ctx.nowMs >= hardDeadlineMs)) {
      return pickFromAccepting('handover_hard_deadline', ctx.priorRuntimeId);
    }

    // (iv) Warm & within drain window (or protected waiting_background) -> stay sticky on P
    const suggestCompactHint = role === 'coordinator' && hardDeadlineMs - ctx.nowMs <= this.suggestCompactLeadMs;
    if (!hostAtNormalCap && prior.inFlight < priorCap) {
      return {
        ok: true,
        runtime: prior.profile,
        reason: 'sticky_drain_grace',
        switchedRuntime: false,
        ...(suggestCompactHint ? { suggestCompactHint: true } : {}),
        ...(alert ? { alert } : {}),
      };
    }

    // Never migrate a protected waiting_background / active_turn worker onto another runtime on capacity saturation.
    if (protectedFromEviction) {
      if (rootCapMap && prior.inFlight < (rootCapMap.get(prior.profile.id) ?? priorCap)) {
        return {
          ok: true,
          runtime: prior.profile,
          reason: 'sticky_drain_grace',
          switchedRuntime: false,
          ...(suggestCompactHint ? { suggestCompactHint: true } : {}),
          ...(alert ? { alert } : {}),
        };
      }
      return { ok: false, reason: 'all_at_capacity', ...(alert ? { alert } : {}) };
    }

    return pickFromAccepting('failover_capacity', ctx.priorRuntimeId, {
      snap: prior,
      reason: 'sticky_drain_grace',
      suggestCompactHint,
    });
  }

  getEffectiveCapacity(
    snapshots: readonly RuntimeSnapshot[],
    nowMs: number,
    agentType?: string,
  ): { maxConcurrency: number; availableConcurrency: number; health: RuntimeHealth } {
    const filterKey = agentType !== undefined ? this.normalizeAgentKey(agentType) : null;
    const enabled = snapshots.filter(
      (s) => s.profile.enabled && (filterKey === null || this.normalizeAgentKey(s.profile.agentType) === filterKey),
    );
    if (enabled.length === 0) {
      return { maxConcurrency: 0, availableConcurrency: 0, health: 'unavailable' };
    }
    const phaseById = new Map<string, ShiftPhaseEvaluation>();
    const enabledByAgent = new Map<string, RuntimeSnapshot[]>();
    for (const s of enabled) {
      phaseById.set(s.profile.id, this.evaluateShiftState(s.profile.id, nowMs));
      const key = this.normalizeAgentKey(s.profile.agentType);
      const group = enabledByAgent.get(key);
      if (group) group.push(s);
      else enabledByAgent.set(key, [s]);
    }

    let rawMax = 0;
    let rawAvail = 0;
    let totalAccepting = 0;
    let totalScheduledActive = 0;
    let totalHealthyScheduled = 0;
    let anyStandby = false;
    let anyGroupUnavailable = false;
    const anyHalted = enabled.some((s) => s.state === 'halted_fatal' || s.state === 'auth_required');

    for (const [agentKey, groupEnabled] of enabledByAgent.entries()) {
      const groupScheduled = groupEnabled.filter((s) => phaseById.get(s.profile.id)?.phase === 'ACTIVE');
      totalScheduledActive += groupScheduled.length;
      totalHealthyScheduled += groupScheduled.filter((s) => s.state === 'active').length;

      const { accepting, standbyId } = this.resolveAcceptingSet(groupEnabled, phaseById, nowMs, true, agentKey);
      if (accepting.length === 0) {
        anyGroupUnavailable = true;
      } else {
        totalAccepting += accepting.length;
        if (standbyId !== null) anyStandby = true;
        for (const s of accepting) {
          const cap = this.getEffectiveCap(s, standbyId);
          rawMax += cap;
          rawAvail += Math.max(0, cap - s.inFlight);
        }
      }
    }

    const totalInFlight = snapshots.reduce((acc, s) => acc + s.inFlight, 0);
    const maxConcurrency = Math.min(this.hostMaxConcurrency, rawMax);
    const availableConcurrency = Math.max(0, Math.min(maxConcurrency, rawAvail, this.hostMaxConcurrency - totalInFlight));

    const health: RuntimeHealth =
      totalAccepting === 0
        ? 'unavailable'
        : anyGroupUnavailable || anyStandby || anyHalted || totalHealthyScheduled < totalScheduledActive
          ? 'degraded'
          : 'healthy';

    return { maxConcurrency, availableConcurrency, health };
  }
}

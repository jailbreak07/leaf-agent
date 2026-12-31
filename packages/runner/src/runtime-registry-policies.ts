// Core types, constants, HRW selection helpers, capability projection, and built-in OSS
// selector policies for RuntimeRegistry.

import crypto from 'node:crypto';
import {
  normalizeModelFamily,
  resolveRuntimeModelFamily,
  type KnownModelFamily,
} from '../../platform/src/index.ts';
import {
  ROOT_RESERVED_OVERFLOW_SLOTS,
  effectiveRuntimeMaxConcurrency,
  getBaseSlotMaxConcurrency,
  getEffectiveSlotMaxConcurrency,
  isHalfOpenProbeSnapshot,
  isRootInteractiveActor,
  profilesFromParsedLocalRuntimes,
  projectAggregateCapabilities,
  projectSnapshotForActor,
  projectSnapshotForModelFamily,
} from './runtime-registry-policies/projection.ts';
import {
  AUTH_PROBATION_WINDOW_MS,
  CO_DUTY_FAILOVER_RETRY_AFTER_MS,
  COOLDOWN_LADDER_MS,
  DEFAULT_ALL_AUTH_REPROBE_INTERVAL_MS,
  DEFAULT_AUTH_ALERT_DEDUP_MS,
  DEFAULT_AUTH_PROBATION_COOLDOWN_MS,
  DEFAULT_AUTH_QUARANTINE_MS,
  DEFAULT_RUNTIME_MAX_CONCURRENCY,
  HALF_OPEN_PROBE_MAX_CONCURRENCY,
  MAX_AUTH_QUARANTINE_MS,
  MAX_RUNTIME_VENDOR_RETRY_AFTER_MS,
  MODEL_UNAVAILABLE_TTL_MS,
  MIN_RUNTIME_VENDOR_RETRY_AFTER_MS,
  type ActorRoleClass,
  type CredentialObservation,
  type CredentialObservationKind,
  type ModelFamilyCooldownState,
  type ModelFamilyUnavailableState,
  type RecordAccountFatal403Result,
  type RecordAuthExpiredResult,
  type RecordAuthProbationResult,
  type RecordModelUnavailableResult,
  type RecordRateLimit429Result,
  type RedactedRuntimeEntryTelemetry,
  type RedactedRuntimeTelemetry,
  type RuntimeAcquireResult,
  type RuntimeCapability,
  type RuntimeHealth,
  type RuntimeLease,
  type RuntimeLeaseOutcome,
  type RuntimeLeaseSettlement,
  type RuntimeOperationalState,
  type RuntimeProfile,
  type RuntimeRegistryAlert,
  type RuntimeRegistryChangeKind,
  type RuntimeRegistryOptions,
  type RuntimeRegistryStateChangeEvent,
  type RuntimeSelectionContext,
  type RuntimeSelectionOutcome,
  type RuntimeSelectionReason,
  type RuntimeSelectorPolicy,
  type RuntimeSnapshot,
  normalizeModelIdentifier,
} from './runtime-registry-policies/types.ts';

export {
  AUTH_PROBATION_WINDOW_MS,
  CO_DUTY_FAILOVER_RETRY_AFTER_MS,
  COOLDOWN_LADDER_MS,
  DEFAULT_ALL_AUTH_REPROBE_INTERVAL_MS,
  DEFAULT_AUTH_ALERT_DEDUP_MS,
  DEFAULT_AUTH_PROBATION_COOLDOWN_MS,
  DEFAULT_AUTH_QUARANTINE_MS,
  DEFAULT_RUNTIME_MAX_CONCURRENCY,
  HALF_OPEN_PROBE_MAX_CONCURRENCY,
  MAX_AUTH_QUARANTINE_MS,
  MAX_RUNTIME_VENDOR_RETRY_AFTER_MS,
  MODEL_UNAVAILABLE_TTL_MS,
  MIN_RUNTIME_VENDOR_RETRY_AFTER_MS,
  ROOT_RESERVED_OVERFLOW_SLOTS,
  effectiveRuntimeMaxConcurrency,
  getBaseSlotMaxConcurrency,
  getEffectiveSlotMaxConcurrency,
  isHalfOpenProbeSnapshot,
  isRootInteractiveActor,
  normalizeModelFamily,
  profilesFromParsedLocalRuntimes,
  projectAggregateCapabilities,
  projectSnapshotForActor,
  projectSnapshotForModelFamily,
  normalizeModelIdentifier,
  resolveRuntimeModelFamily,
  type ActorRoleClass,
  type CredentialObservation,
  type CredentialObservationKind,
  type KnownModelFamily,
  type ModelFamilyCooldownState,
  type ModelFamilyUnavailableState,
  type RecordAccountFatal403Result,
  type RecordAuthExpiredResult,
  type RecordAuthProbationResult,
  type RecordModelUnavailableResult,
  type RecordRateLimit429Result,
  type RedactedRuntimeEntryTelemetry,
  type RedactedRuntimeTelemetry,
  type RuntimeAcquireResult,
  type RuntimeCapability,
  type RuntimeHealth,
  type RuntimeLease,
  type RuntimeLeaseOutcome,
  type RuntimeLeaseSettlement,
  type RuntimeOperationalState,
  type RuntimeProfile,
  type RuntimeRegistryAlert,
  type RuntimeRegistryChangeKind,
  type RuntimeRegistryOptions,
  type RuntimeRegistryStateChangeEvent,
  type RuntimeSelectionContext,
  type RuntimeSelectionOutcome,
  type RuntimeSelectionReason,
  type RuntimeSelectorPolicy,
  type RuntimeSnapshot,
};

/** Deterministic uniform open-interval draw u in (0, 1) from SHA-256(key). */
export function uniform01Sha256(key: string): number {
  const digest = crypto.createHash('sha256').update(key).digest();
  return (Number(digest.readBigUInt64BE(0) >> 12n) + 0.5) / 2 ** 52;
}

/** Weighted Bounded-Load HRW rendezvous selection. */
export function selectWeightedBoundedLoadHrw(
  candidates: readonly RuntimeSnapshot[],
  actorId: string,
  maxConcurrencyOverrides?: ReadonlyMap<string, number>,
): RuntimeSnapshot | null {
  let best: RuntimeSnapshot | null = null;
  let bestScore = Number.NEGATIVE_INFINITY;
  for (const snap of candidates) {
    const cap = maxConcurrencyOverrides?.get(snap.profile.id) ?? snap.profile.maxConcurrency;
    if (snap.inFlight >= cap) continue;
    const loadFactor = 1 - 0.5 * (snap.inFlight / Math.max(1, cap));
    const score = -Math.max(0.05, snap.profile.weight * loadFactor) / Math.log(uniform01Sha256(`${actorId}\0${snap.profile.id}`));
    if (score > bestScore || (score === bestScore && best && snap.profile.id < best.profile.id)) {
      best = snap;
      bestScore = score;
    }
  }
  return best;
}

/**
 * Select the least-loaded accepting runtime for a fresh actor.
 *
 * HRW is useful for stable failover, but a fresh actor has no cache affinity
 * to preserve. Choosing the smallest in-flight count first keeps a pool level,
 * while `lastUsedAt` provides a deterministic oldest-first round-robin tie
 * break. A profile id tie-break is retained for snapshots that have no usage
 * history yet.
 */
export function selectLeastLoadedRuntime(
  candidates: readonly RuntimeSnapshot[],
  maxConcurrencyOverrides?: ReadonlyMap<string, number>,
): RuntimeSnapshot | null {
  let best: RuntimeSnapshot | null = null;
  let bestInFlight = Number.POSITIVE_INFINITY;
  let bestLastUsedAt = Number.POSITIVE_INFINITY;
  for (const snap of candidates) {
    const cap = maxConcurrencyOverrides?.get(snap.profile.id) ?? snap.profile.maxConcurrency;
    if (snap.inFlight >= cap) continue;
    const inFlight = Math.max(0, snap.inFlight);
    // Never-used runtimes must win over any runtime with an acquisition mark.
    const lastUsedAt = snap.lastUsedAt === null ? Number.NEGATIVE_INFINITY : snap.lastUsedAt;
    if (
      best === null ||
      inFlight < bestInFlight ||
      (inFlight === bestInFlight &&
        (lastUsedAt < bestLastUsedAt ||
          (lastUsedAt === bestLastUsedAt && snap.profile.id < best.profile.id)))
    ) {
      best = snap;
      bestInFlight = inFlight;
      bestLastUsedAt = lastUsedAt;
    }
  }
  return best;
}

export function classifyUnavailableSnapshots(
  snapshots: readonly RuntimeSnapshot[],
  nowMs: number,
): Extract<RuntimeSelectionOutcome, { ok: false }> {
  const enabled = snapshots.filter((s) => s.profile.enabled);
  if (enabled.length === 0) return { ok: false, reason: 'no_runtimes_configured' };
  if (enabled.some((s) => s.state === 'active')) return { ok: false, reason: 'all_at_capacity' };

  const cooldowns = enabled.filter((s) => s.state === 'cooldown');
  if (cooldowns.length > 0) {
    let minRem = Number.POSITIVE_INFINITY;
    for (const c of cooldowns) {
      if (c.cooldownUntil !== null) minRem = Math.min(minRem, Math.max(1_000, c.cooldownUntil - nowMs));
    }
    const minCooldownRemainingMs = Number.isFinite(minRem) ? minRem : COOLDOWN_LADDER_MS[0];
    return { ok: false, reason: 'all_cooldown', retryAfterMs: minCooldownRemainingMs, minCooldownRemainingMs };
  }
  const authQuarantined = enabled.filter((s) => s.state === 'auth_required');
  if (authQuarantined.length > 0) {
    let minRem = Number.POSITIVE_INFINITY;
    for (const a of authQuarantined) {
      if (typeof a.authQuarantinedUntil === 'number' && Number.isFinite(a.authQuarantinedUntil)) {
        minRem = Math.min(minRem, Math.max(1_000, a.authQuarantinedUntil - nowMs));
      }
    }
    const minCooldownRemainingMs = Number.isFinite(minRem) ? minRem : DEFAULT_AUTH_QUARANTINE_MS;
    return { ok: false, reason: 'all_auth_required', retryAfterMs: minCooldownRemainingMs, minCooldownRemainingMs };
  }
  if (enabled.every((s) => s.state === 'model_unavailable')) {
    return { ok: false, reason: 'all_model_unavailable' };
  }
  return { ok: false, reason: 'all_halted_fatal' };
}

/** 100% backwards-compatible default OSS policy: selects the first enabled healthy runtime with capacity. */
export class DefaultFirstEnabledPolicy implements RuntimeSelectorPolicy {
  readonly name = 'default';

  select(snapshots: readonly RuntimeSnapshot[], ctx: RuntimeSelectionContext): RuntimeSelectionOutcome {
    const scoped = ctx.modelFamily
      ? snapshots.map((s) => projectSnapshotForModelFamily(s, ctx.modelFamily, ctx.nowMs, ctx.model))
      : snapshots;
    const enabled = scoped.filter((s) => s.profile.enabled);
    if (enabled.length === 0) return { ok: false, reason: 'no_runtimes_configured' };
    for (const snap of enabled) {
      if (snap.state === 'active' && snap.inFlight < getBaseSlotMaxConcurrency(snap)) {
        return {
          ok: true,
          runtime: snap.profile,
          reason: 'default_first_enabled',
          switchedRuntime: Boolean(ctx.priorRuntimeId !== null && ctx.priorRuntimeId !== snap.profile.id),
        };
      }
    }
    if (isRootInteractiveActor(ctx)) {
      for (const snap of enabled) {
        if (snap.state === 'active' && snap.inFlight < getEffectiveSlotMaxConcurrency(snap, ctx)) {
          return {
            ok: true,
            runtime: snap.profile,
            reason: 'default_first_enabled',
            switchedRuntime: Boolean(ctx.priorRuntimeId !== null && ctx.priorRuntimeId !== snap.profile.id),
          };
        }
      }
    }
    return classifyUnavailableSnapshots(scoped, ctx.nowMs);
  }
}

/** Built-in OSS multi-runtime policy: sticky affinity on healthy prior + weighted bounded-load HRW. */
export class StickyWeightedRendezvousPolicy implements RuntimeSelectorPolicy {
  readonly name = 'sticky-hrw';

  select(snapshots: readonly RuntimeSnapshot[], ctx: RuntimeSelectionContext): RuntimeSelectionOutcome {
    const scoped = ctx.modelFamily
      ? snapshots.map((s) => projectSnapshotForModelFamily(s, ctx.modelFamily, ctx.nowMs, ctx.model))
      : snapshots;
    const enabled = scoped.filter((s) => s.profile.enabled);
    if (enabled.length === 0) return { ok: false, reason: 'no_runtimes_configured' };
    const active = enabled.filter((s) => s.state === 'active');
    if (active.length === 0) return classifyUnavailableSnapshots(scoped, ctx.nowMs);

    const baseOverrides = new Map(active.map((s) => [s.profile.id, getBaseSlotMaxConcurrency(s)]));
    const rootOverrides = isRootInteractiveActor(ctx)
      ? new Map(active.map((s) => [s.profile.id, getEffectiveSlotMaxConcurrency(s, ctx)]))
      : undefined;

    const hasResumableAffinity =
      ctx.priorRuntimeId !== null &&
      !ctx.priorCompacted &&
      (ctx.priorSessionId !== null ||
        ctx.actorKind === 'root' ||
        active.some((s) => s.profile.id === ctx.priorRuntimeId && s.consecutive429s > 0));

    if (hasResumableAffinity) {
      const prior = enabled.find((s) => s.profile.id === ctx.priorRuntimeId) ?? null;
      if (prior && prior.state === 'active' && prior.inFlight < getBaseSlotMaxConcurrency(prior)) {
        return { ok: true, runtime: prior.profile, reason: 'sticky_hit', switchedRuntime: false };
      }
      const failover = selectWeightedBoundedLoadHrw(active, ctx.actorId, baseOverrides);
      if (failover) {
        return {
          ok: true,
          runtime: failover.profile,
          reason: prior && prior.state === 'active'
            ? 'failover_capacity'
            : prior && prior.state === 'auth_required'
              ? 'failover_auth'
              : 'failover_cooldown',
          switchedRuntime: failover.profile.id !== ctx.priorRuntimeId,
        };
      }
      if (rootOverrides) {
        if (prior && prior.state === 'active' && prior.inFlight < getEffectiveSlotMaxConcurrency(prior, ctx)) {
          return { ok: true, runtime: prior.profile, reason: 'sticky_hit', switchedRuntime: false };
        }
        const rootFailover = selectWeightedBoundedLoadHrw(active, ctx.actorId, rootOverrides);
        if (rootFailover) {
          return {
            ok: true,
            runtime: rootFailover.profile,
            reason: prior && prior.state === 'active'
              ? 'failover_capacity'
              : prior && prior.state === 'auth_required'
                ? 'failover_auth'
                : 'failover_cooldown',
            switchedRuntime: rootFailover.profile.id !== ctx.priorRuntimeId,
          };
        }
      }
      return { ok: false, reason: 'all_at_capacity' };
    }

    const chosen =
      selectLeastLoadedRuntime(active, baseOverrides) ??
      (rootOverrides ? selectLeastLoadedRuntime(active, rootOverrides) : null);
    if (!chosen) return { ok: false, reason: 'all_at_capacity' };
    return { ok: true, runtime: chosen.profile, reason: 'fresh_assign', switchedRuntime: false };
  }
}

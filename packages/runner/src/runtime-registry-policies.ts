// Core types, constants, HRW selection helpers, capability projection, and built-in OSS
// selector policies for RuntimeRegistry.

import crypto from 'node:crypto';
import {
  normalizeModelFamily,
  resolveRuntimeModelFamily,
  type KnownModelFamily,
} from '../../platform/src/index.ts';
import type { ParsedLocalRuntime } from './local-runtime-env.ts';
import type { ProviderErrorRule } from './provider-error-classifier.ts';
import type { WorkerLifecycleState } from './worker-lifecycle-helpers.ts';

export { normalizeModelFamily, resolveRuntimeModelFamily, type KnownModelFamily };

export type RuntimeHealth = 'healthy' | 'degraded' | 'unavailable';
export type RuntimeOperationalState =
  | 'active'
  | 'cooldown'
  | 'auth_required'
  | 'model_unavailable'
  | 'halted_fatal'
  | 'disabled';
export type ActorRoleClass = 'coordinator' | 'persistent_worker' | 'ephemeral';
export type RuntimeSelectionReason =
  | 'default_first_enabled' | 'fresh_assign' | 'sticky_hit' | 'failover_cooldown' | 'failover_auth'
  | 'failover_capacity' | 'handover_compact' | 'handover_idle_expired'
  | 'handover_hard_deadline' | 'sticky_drain_grace' | 'emergency_standby' | 'fallback_default';

export interface ModelFamilyCooldownState {
  readonly cooldownUntil: number;
  readonly consecutive429s: number;
  readonly last429AtMs?: number;
}

export interface ModelFamilyUnavailableState {
  readonly unavailableAtMs: number;
  readonly model?: string;
  readonly errorCode?: string;
  readonly reason?: string;
}

export interface RuntimeCapability {
  agentType: string; maxConcurrency: number; availableConcurrency: number; health: RuntimeHealth;
}

export interface RuntimeProfile {
  readonly id: string;
  readonly agentType: string;
  readonly enabled: boolean;
  readonly seedHomeDir: string;
  readonly upstreamProxyUrl?: string;
  readonly credentialSyncPaths?: readonly string[];
  readonly errorRules?: readonly ProviderErrorRule[];
  readonly maxConcurrency: number;
  readonly weight: number;
  readonly group?: string;
  readonly requireUniqueProxy?: boolean;
}

export interface RuntimeSnapshot {
  readonly profile: RuntimeProfile;
  readonly state: RuntimeOperationalState;
  readonly inFlight: number;
  /** Number of in-flight coordinator/root leases included in `inFlight`. */
  readonly rootInFlightCount?: number;
  readonly available: number;
  readonly cooldownUntil: number | null;
  readonly consecutive429s: number;
  readonly lastUsedAt: number | null;
  readonly last429At: number | null;
  readonly haltedAt: number | null;
  readonly haltReason: string | null;
  readonly haltErrorCode: string | null;
  readonly authQuarantinedAt?: number | null;
  readonly authQuarantinedUntil?: number | null;
  readonly authQuarantineReason?: string | null;
  readonly authQuarantineErrorCode?: string | null;
  readonly authProbationUntil?: number | null;
  readonly authProbationReason?: string | null;
  readonly cooldownByFamily?: Readonly<Record<string, ModelFamilyCooldownState>>;
  readonly modelUnavailableByFamily?: Readonly<Record<string, ModelFamilyUnavailableState>>;
  readonly consecutive429sByFamily?: Readonly<Record<string, number>>;
  readonly last429AtByFamily?: Readonly<Record<string, number>>;
}

export interface RuntimeSelectionContext {
  readonly agentType: string;
  readonly actorId: string;
  readonly actorKind?: 'root' | 'worker' | 'command';
  readonly actorRole?: ActorRoleClass;
  readonly modelFamily?: string;
  readonly priorRuntimeId: string | null;
  readonly priorSessionId: string | null;
  readonly priorLastTurnAtMs: number | null;
  readonly priorCompacted: boolean;
  readonly nowMs: number;
  readonly hostInFlight?: number;
  readonly hostMaxConcurrency?: number;
  readonly probeOnly?: boolean;
  readonly activeBackgroundTasks?: number;
  readonly workerLifecycleState?: WorkerLifecycleState;
}

export interface RuntimeRegistryAlert {
  readonly level: 'warn' | 'error' | 'critical';
  readonly code: string;
  readonly message: string;
  readonly runtimeId?: string;
  readonly ts: number;
}

export type RuntimeSelectionOutcome =
  | {
      readonly ok: true;
      readonly runtime: RuntimeProfile;
      readonly reason: RuntimeSelectionReason;
      readonly switchedRuntime: boolean;
      readonly suggestCompactHint?: boolean;
      readonly emergencyStandby?: boolean;
      readonly alert?: RuntimeRegistryAlert;
    }
  | {
      readonly ok: false;
      readonly reason:
        | 'no_runtimes_configured'
        | 'all_halted_fatal'
        | 'all_cooldown'
        | 'all_auth_required'
        | 'all_model_unavailable'
        | 'all_at_capacity';
      readonly retryAfterMs?: number;
      readonly minCooldownRemainingMs?: number;
      readonly alert?: RuntimeRegistryAlert;
    };

export interface RuntimeSelectorPolicy {
  readonly name: string;
  select(snapshots: readonly RuntimeSnapshot[], ctx: RuntimeSelectionContext): RuntimeSelectionOutcome;
  resolveProfileOverrides?(
    profile: RuntimeProfile,
  ): { readonly maxConcurrency?: number; readonly weight?: number } | undefined;
  getEffectiveCapacity?(
    snapshots: readonly RuntimeSnapshot[],
    nowMs: number,
    agentType?: string,
  ): { maxConcurrency: number; availableConcurrency: number; health: RuntimeHealth };
}

export type RuntimeLeaseOutcome =
  | { readonly kind: 'success'; readonly modelFamily?: string; readonly nowMs?: number }
  | { readonly kind: 'neutral'; readonly nowMs?: number }
  | {
      readonly kind: 'rate_limit_429';
      readonly retryAfterMs?: number | null;
      readonly reason?: string;
      readonly modelFamily?: string;
      readonly nowMs?: number;
    }
  | {
      readonly kind: 'auth_required';
      readonly reason?: string;
      readonly errorCode?: string;
      readonly quarantineMs?: number;
      readonly alertDedupMs?: number;
      readonly nowMs?: number;
    }
  | {
      readonly kind: 'model_unavailable';
      readonly reason?: string;
      readonly model?: string;
      readonly errorCode?: string;
      readonly modelFamily?: string;
      readonly nowMs?: number;
    }
  | {
      readonly kind: 'account_fatal_403';
      readonly reason: string;
      readonly errorCode?: string;
      readonly nowMs?: number;
    };

export type RuntimeLeaseSettlement =
  | {
      readonly kind: 'success';
      readonly runtimeId: string;
      readonly alreadySettled: boolean;
      readonly clearedCooldown: boolean;
      readonly clearedAuthQuarantine: boolean;
      readonly clearedModelUnavailable: boolean;
      readonly healthGeneration: number;
    }
  | {
      readonly kind: 'neutral';
      readonly runtimeId: string;
      readonly alreadySettled: boolean;
      readonly healthGeneration: number;
    }
  | ({
      readonly kind: 'rate_limit_429';
      readonly runtimeId: string;
      readonly alreadySettled: boolean;
      readonly healthGeneration: number;
    } & RecordRateLimit429Result)
  | ({
      readonly kind: 'auth_required';
      readonly runtimeId: string;
      readonly alreadySettled: boolean;
      readonly healthGeneration: number;
    } & RecordAuthExpiredResult)
  | ({
      readonly kind: 'model_unavailable';
      readonly runtimeId: string;
      readonly alreadySettled: boolean;
      readonly healthGeneration: number;
    } & RecordModelUnavailableResult)
  | ({
      readonly kind: 'account_fatal_403';
      readonly runtimeId: string;
      readonly alreadySettled: boolean;
      readonly healthGeneration: number;
    } & RecordAccountFatal403Result);

export interface RuntimeLease {
  readonly runtime: RuntimeProfile;
  readonly reason: RuntimeSelectionReason;
  readonly switchedRuntime: boolean;
  readonly suggestCompactHint: boolean;
  readonly emergencyStandby: boolean;
  readonly acquiredAt: number;
  readonly modelFamily?: string;
  /** Monotonic registry health generation captured when this lease was acquired. */
  readonly healthGeneration: number;
  readonly settled: boolean;
  /**
   * Atomically applies any slot health transition BEFORE decrementing `inFlight`
   * and emitting `released`, eliminating release-before-quarantine and same-ms races.
   * Idempotent: subsequent calls return the initial settlement with `alreadySettled: true`.
   */
  settle(outcome: RuntimeLeaseOutcome): RuntimeLeaseSettlement;
  /** Neutral idempotent release (equivalent to `settle({ kind: 'neutral' })`). */
  release(): void;
}

export type RuntimeAcquireResult =
  | { readonly ok: true; readonly lease: RuntimeLease }
  | {
      readonly ok: false;
      readonly reason:
        | 'no_runtimes_configured'
        | 'all_halted_fatal'
        | 'all_cooldown'
        | 'all_auth_required'
        | 'all_model_unavailable'
        | 'all_at_capacity';
      readonly retryAfterMs?: number;
      readonly minCooldownRemainingMs?: number;
    };

export interface RecordRateLimit429Result {
  readonly cooldownMs: number;
  readonly cooldownUntil: number;
  readonly consecutive429s: number;
  readonly hasHealthyCoDuty: boolean;
  readonly emergencyStandbyEligible: boolean;
  readonly retryAfterMs: number;
  readonly modelFamily?: string;
  readonly unavailableReason?:
    | 'no_runtimes_configured'
    | 'all_halted_fatal'
    | 'all_cooldown'
    | 'all_auth_required'
    | 'all_model_unavailable'
    | 'all_at_capacity';
}

export interface RecordModelUnavailableResult {
  readonly modelFamily?: string;
  readonly unavailableAtMs: number;
  readonly alreadyUnavailable: boolean;
  readonly remainingHealthy: number;
  readonly hasHealthyCoDuty: boolean;
  readonly emergencyStandbyEligible: boolean;
  readonly retryAfterMs: number;
  readonly unavailableReason?:
    | 'no_runtimes_configured'
    | 'all_halted_fatal'
    | 'all_cooldown'
    | 'all_auth_required'
    | 'all_model_unavailable'
    | 'all_at_capacity';
}

export interface RecordAuthExpiredResult {
  readonly quarantineMs: number;
  readonly quarantinedUntil: number;
  readonly alreadyQuarantined: boolean;
  readonly alertEmitted: boolean;
  /** True once per pool-wide auth exhaustion outage when `remainingHealthy` reaches 0 (resets on recovery). */
  readonly poolExhaustedAlertEmitted?: boolean;
  readonly remainingHealthy: number;
  readonly hasHealthyCoDuty: boolean;
  readonly emergencyStandbyEligible: boolean;
  readonly retryAfterMs: number;
  readonly unavailableReason?:
    | 'no_runtimes_configured'
    | 'all_halted_fatal'
    | 'all_cooldown'
    | 'all_auth_required'
    | 'all_model_unavailable'
    | 'all_at_capacity';
}

export interface RecordAuthProbationResult {
  readonly promotedToAuthRequired: boolean;
  readonly probationMs: number;
  readonly cooldownUntil: number;
  readonly strikes: number;
  readonly remainingHealthy: number;
  readonly hasHealthyCoDuty: boolean;
  readonly emergencyStandbyEligible: boolean;
  readonly retryAfterMs: number;
  readonly unavailableReason?:
    | 'no_runtimes_configured'
    | 'all_halted_fatal'
    | 'all_cooldown'
    | 'all_auth_required'
    | 'all_model_unavailable'
    | 'all_at_capacity';
}

export interface RecordAccountFatal403Result {
  readonly remainingNonHalted: number;
  readonly shouldHaltEngine: boolean;
  readonly sentinelPath: string | null;
}

export type CredentialObservationKind = 'unconfigured' | 'absent' | 'unreadable' | 'present';

export type CredentialObservation =
  | { readonly kind: 'unconfigured' }
  | { readonly kind: 'absent'; readonly configuredCount: number }
  | {
      readonly kind: 'unreadable';
      readonly configuredCount: number;
      readonly unreadablePaths: readonly string[];
      readonly errorCodes: readonly string[];
      readonly fileMtimesMs?: Readonly<Record<string, number>>;
      readonly fileHashes?: Readonly<Record<string, string>>;
      readonly signature: string;
    }
  | {
      readonly kind: 'present';
      readonly configuredCount: number;
      readonly fileMtimesMs: Readonly<Record<string, number>>;
      readonly fileHashes?: Readonly<Record<string, string>>;
      readonly signature: string;
      readonly maxMtimeMs: number;
    };

export interface RedactedRuntimeEntryTelemetry {
  readonly id: string;
  readonly agentType: string;
  readonly enabled: boolean;
  readonly state: RuntimeOperationalState;
  readonly inFlight: number;
  readonly maxConcurrency: number;
  readonly weight: number;
  readonly hasProxy: boolean;
  readonly consecutive429s: number;
  readonly cooldownUntil: number | null;
  readonly haltedAt: number | null;
  readonly authQuarantinedAt?: number | null;
  readonly authQuarantinedUntil?: number | null;
  readonly authProbationUntil?: number | null;
  readonly authProbationReason?: string | null;
  readonly credentialObservationKind?: CredentialObservationKind;
  readonly cooldownByFamily?: Readonly<Record<string, ModelFamilyCooldownState>>;
  readonly modelUnavailableByFamily?: Readonly<Record<string, ModelFamilyUnavailableState>>;
}

export interface RedactedRuntimeTelemetry {
  readonly policy: string;
  readonly persistErrorCount: number;
  readonly lastPersistErrorAt: number | null;
  readonly lastPersistErrorCode?: string | null;
  readonly runtimes: readonly RedactedRuntimeEntryTelemetry[];
}

export type RuntimeRegistryChangeKind =
  | 'policy_changed'
  | 'acquired'
  | 'released'
  | 'rate_limit_429'
  | 'auth_required'
  | 'auth_quarantine_cleared'
  | 'model_unavailable'
  | 'account_fatal_403'
  | 'cooldown_cleared';

export interface RuntimeRegistryStateChangeEvent {
  readonly kind: RuntimeRegistryChangeKind; readonly runtimeId?: string; readonly agentType?: string; readonly modelFamily?: string; readonly ts: number;
}

export interface RuntimeRegistryOptions {
  readonly profiles: readonly RuntimeProfile[];
  readonly policy?: RuntimeSelectorPolicy;
  readonly dataDir?: string;
  readonly validateIsolation?: boolean;
  readonly maxAccountsPerProxy?: number;
  readonly allAuthReprobeIntervalMs?: number;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: () => number;
  readonly onAlert?: (alert: RuntimeRegistryAlert) => void;
  readonly onStateChange?: (event: RuntimeRegistryStateChangeEvent) => void;
}

export const DEFAULT_RUNTIME_MAX_CONCURRENCY = 5;
export const COOLDOWN_LADDER_MS = [2 * 60_000, 5 * 60_000, 15 * 60_000, 30 * 60_000, 60 * 60_000] as const;
export const MIN_RUNTIME_VENDOR_RETRY_AFTER_MS = 30_000;
export const MAX_RUNTIME_VENDOR_RETRY_AFTER_MS = 4 * 60 * 60_000;
export const DEFAULT_AUTH_QUARANTINE_MS = 4 * 60 * 60_000;
export const MAX_AUTH_QUARANTINE_MS = 24 * 60 * 60_000;
export const DEFAULT_AUTH_ALERT_DEDUP_MS = 30 * 60_000;
export const DEFAULT_AUTH_PROBATION_COOLDOWN_MS = 45_000;
export const AUTH_PROBATION_WINDOW_MS = 5 * 60_000;
export const DEFAULT_ALL_AUTH_REPROBE_INTERVAL_MS = 5_000;
export const CO_DUTY_FAILOVER_RETRY_AFTER_MS = 1_000;
export const HALF_OPEN_PROBE_MAX_CONCURRENCY = 1;

const VALID_RUNTIME_HEALTH = new Set<RuntimeHealth>(['healthy', 'degraded', 'unavailable']);

export function isHalfOpenProbeSnapshot(
  snap: Pick<RuntimeSnapshot, 'state' | 'cooldownUntil' | 'consecutive429s'>,
): boolean {
  return snap.state === 'active' && snap.cooldownUntil === null && snap.consecutive429s > 0;
}

/**
 * Pure projection layering a specific `modelFamily`'s active cooldown (or post-cooldown half-open
 * `consecutive429s > 0` probe state) onto a `RuntimeSnapshot` without altering account-wide states
 * (`disabled`, `halted_fatal`, `auth_required`).
 */
export function projectSnapshotForModelFamily(
  snap: RuntimeSnapshot,
  modelFamily: string | undefined,
  nowMs: number,
): RuntimeSnapshot {
  const fam = normalizeModelFamily(modelFamily);
  if (!fam) return snap;
  if (snap.state === 'disabled' || snap.state === 'halted_fatal' || snap.state === 'auth_required') {
    return snap;
  }
  const modelUnavailable = snap.modelUnavailableByFamily?.[fam];
  if (modelUnavailable && snap.state === 'active') {
    return {
      ...snap,
      state: 'model_unavailable',
      available: 0,
    };
  }
  const famCd = snap.cooldownByFamily?.[fam];
  if (famCd && famCd.cooldownUntil > nowMs) {
    const nextUntil = snap.cooldownUntil !== null ? Math.max(snap.cooldownUntil, famCd.cooldownUntil) : famCd.cooldownUntil;
    const nextConsecutive = Math.max(snap.consecutive429s, famCd.consecutive429s);
    const nextLast429At =
      snap.last429At === null
        ? (famCd.last429AtMs ?? null)
        : famCd.last429AtMs !== undefined
          ? Math.max(snap.last429At, famCd.last429AtMs)
          : snap.last429At;
    if (
      snap.state === 'cooldown' &&
      snap.available === 0 &&
      snap.cooldownUntil === nextUntil &&
      snap.consecutive429s === nextConsecutive &&
      snap.last429At === nextLast429At
    ) {
      return snap;
    }
    return {
      ...snap,
      state: 'cooldown',
      available: 0,
      cooldownUntil: nextUntil,
      consecutive429s: nextConsecutive,
      last429At: nextLast429At,
    };
  }

  const famConsecutive = snap.consecutive429sByFamily?.[fam] ?? 0;
  const famLast429At = snap.last429AtByFamily?.[fam];
  const nextConsecutive = Math.max(snap.consecutive429s, famConsecutive);
  const nextLast429At =
    snap.last429At === null
      ? (famLast429At ?? null)
      : famLast429At !== undefined
        ? Math.max(snap.last429At, famLast429At)
        : snap.last429At;
  const nextAvailable =
    snap.state === 'active' && snap.cooldownUntil === null && nextConsecutive > 0
      ? Math.max(0, Math.min(snap.profile.maxConcurrency, HALF_OPEN_PROBE_MAX_CONCURRENCY) - snap.inFlight)
      : snap.available;
  if (
    snap.consecutive429s === nextConsecutive &&
    snap.last429At === nextLast429At &&
    snap.available === nextAvailable
  ) {
    return snap;
  }
  return {
    ...snap,
    available: nextAvailable,
    consecutive429s: nextConsecutive,
    last429At: nextLast429At,
  };
}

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

export const ROOT_RESERVED_OVERFLOW_SLOTS = 1;

export function isRootInteractiveActor(
  ctx: Pick<RuntimeSelectionContext, 'actorKind'>,
): boolean {
  return ctx.actorKind === 'root';
}

export function effectiveRuntimeMaxConcurrency(
  profileMaxConcurrency: number,
  ctx: Pick<RuntimeSelectionContext, 'actorKind'>,
): number {
  return isRootInteractiveActor(ctx)
    ? profileMaxConcurrency + ROOT_RESERVED_OVERFLOW_SLOTS
    : profileMaxConcurrency;
}

export function getBaseSlotMaxConcurrency(
  snap: Pick<RuntimeSnapshot, 'profile' | 'state' | 'cooldownUntil' | 'consecutive429s'>,
  rawCap: number = snap.profile.maxConcurrency,
): number {
  const normalizedCap = Math.max(1, rawCap);
  return isHalfOpenProbeSnapshot(snap)
    ? Math.min(normalizedCap, HALF_OPEN_PROBE_MAX_CONCURRENCY)
    : normalizedCap;
}

export function getEffectiveSlotMaxConcurrency(
  snap: Pick<RuntimeSnapshot, 'profile' | 'state' | 'cooldownUntil' | 'consecutive429s'>,
  ctx: Pick<RuntimeSelectionContext, 'actorKind'>,
  rawCap: number = snap.profile.maxConcurrency,
): number {
  const baseCap = getBaseSlotMaxConcurrency(snap, rawCap);
  if (isHalfOpenProbeSnapshot(snap)) return baseCap;
  return effectiveRuntimeMaxConcurrency(baseCap, ctx);
}

/**
 * Project aggregate runtime load into the view used by one actor class.
 * Root leases occupy the single overflow slot and therefore do not consume a
 * worker slot. A second root lease is still rejected even when the aggregate
 * profile cap has room for the overflow slot.
 */
export function projectSnapshotForActor(
  snap: RuntimeSnapshot,
  ctx: Pick<RuntimeSelectionContext, 'actorKind'>,
): RuntimeSnapshot {
  if (ctx.actorKind === undefined) return snap;
  const rootInFlight = Math.max(0, snap.rootInFlightCount ?? 0);
  const cap = getEffectiveSlotMaxConcurrency(snap, ctx);
  const halfOpen = isHalfOpenProbeSnapshot(snap);
  const roleInFlight = ctx.actorKind === 'root'
    ? rootInFlight >= ROOT_RESERVED_OVERFLOW_SLOTS
      ? Math.max(snap.inFlight, cap)
      : Math.max(0, snap.inFlight)
    : halfOpen
      ? Math.max(0, snap.inFlight)
      : Math.max(0, snap.inFlight - rootInFlight);
  return {
    ...snap,
    inFlight: roleInFlight,
    rootInFlightCount: ctx.actorKind === 'root' || halfOpen ? rootInFlight : 0,
    available: snap.state === 'active' ? Math.max(0, cap - roleInFlight) : 0,
  };
}

/** 100% backwards-compatible default OSS policy: selects the first enabled healthy runtime with capacity. */
export class DefaultFirstEnabledPolicy implements RuntimeSelectorPolicy {
  readonly name = 'default';

  select(snapshots: readonly RuntimeSnapshot[], ctx: RuntimeSelectionContext): RuntimeSelectionOutcome {
    const scoped = ctx.modelFamily
      ? snapshots.map((s) => projectSnapshotForModelFamily(s, ctx.modelFamily, ctx.nowMs))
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
      ? snapshots.map((s) => projectSnapshotForModelFamily(s, ctx.modelFamily, ctx.nowMs))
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

export function profilesFromParsedLocalRuntimes(
  entries: readonly ParsedLocalRuntime[],
  defaultMaxConcurrency: number = DEFAULT_RUNTIME_MAX_CONCURRENCY,
): RuntimeProfile[] {
  const safeDefault = Math.max(1, Math.floor(defaultMaxConcurrency));
  return entries.map((e) => ({
    id: e.id,
    agentType: e.agentType,
    enabled: e.enabled,
    seedHomeDir: e.seedHomeDir,
    ...(e.upstreamProxyUrl ? { upstreamProxyUrl: e.upstreamProxyUrl } : {}),
    ...(e.credentialSyncPaths?.length ? { credentialSyncPaths: e.credentialSyncPaths } : {}),
    ...(e.errorRules?.length ? { errorRules: e.errorRules } : {}),
    maxConcurrency: e.maxConcurrency !== undefined ? Math.max(1, Math.floor(e.maxConcurrency)) : safeDefault,
    weight: e.weight !== undefined && e.weight > 0 ? e.weight : 1,
    ...(e.group ? { group: e.group } : {}),
    ...(typeof e.requireUniqueProxy === 'boolean' ? { requireUniqueProxy: e.requireUniqueProxy } : {}),
  }));
}

/** Project protocol-clean `{ agentType, maxConcurrency, availableConcurrency, health }` from snapshots. */
export function projectAggregateCapabilities(
  snapshots: readonly RuntimeSnapshot[],
  policy: RuntimeSelectorPolicy,
  nowMs: number,
): RuntimeCapability[] {
  const byAgent = new Map<string, RuntimeSnapshot[]>();
  for (const snap of snapshots) {
    const list = byAgent.get(snap.profile.agentType) ?? [];
    list.push(snap);
    byAgent.set(snap.profile.agentType, list);
  }

  const out: RuntimeCapability[] = [];
  for (const [agentType, snaps] of byAgent.entries()) {
    let proj: { maxConcurrency: number; availableConcurrency: number; health: RuntimeHealth } | null = null;
    if (policy.getEffectiveCapacity) {
      try { proj = policy.getEffectiveCapacity(snapshots, nowMs, agentType); } catch { proj = null; }
      if (
        proj &&
        (typeof proj.maxConcurrency !== 'number' ||
          !Number.isFinite(proj.maxConcurrency) ||
          typeof proj.availableConcurrency !== 'number' ||
          !Number.isFinite(proj.availableConcurrency) ||
          !VALID_RUNTIME_HEALTH.has(proj.health))
      ) {
        proj = null;
      }
    }
    if (!proj) {
      const enabled = snaps.filter((s) => s.profile.enabled);
      const nonHalted = enabled.filter((s) => s.state !== 'halted_fatal' && s.state !== 'auth_required');
      const active = nonHalted.filter((s) => s.state === 'active');
      proj = {
        maxConcurrency: nonHalted.reduce((acc, s) => acc + s.profile.maxConcurrency, 0),
        availableConcurrency: active.reduce((acc, s) => acc + s.available, 0),
        health: active.length === 0 ? 'unavailable' : active.length < enabled.length ? 'degraded' : 'healthy',
      };
    }
    const maxConcurrency = Math.max(0, Math.floor(proj.maxConcurrency));
    const availableConcurrency = Math.max(0, Math.min(maxConcurrency, Math.floor(proj.availableConcurrency)));
    out.push({ agentType, maxConcurrency, availableConcurrency, health: proj.health });
  }
  return out;
}

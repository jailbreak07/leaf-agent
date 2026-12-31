// Core types, contracts, and timing/concurrency constants for RuntimeRegistry policies.

import type { ProviderErrorRule } from '../provider-error-classifier.ts';
import type { WorkerLifecycleState } from '../worker-lifecycle-helpers.ts';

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

/** Stable key for a concrete model quarantine. Vendor cooldowns still use the family key. */
export function normalizeModelIdentifier(model: string | null | undefined): string | undefined {
  const value = typeof model === 'string' ? model.trim().toLowerCase() : '';
  return value || undefined;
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
  /** Concrete model requested for this turn, when known. */
  readonly model?: string;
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
  readonly model?: string;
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
export const MODEL_UNAVAILABLE_TTL_MS = 6 * 60 * 60_000;
export const DEFAULT_AUTH_QUARANTINE_MS = 4 * 60 * 60_000;
export const MAX_AUTH_QUARANTINE_MS = 24 * 60 * 60_000;
export const DEFAULT_AUTH_ALERT_DEDUP_MS = 30 * 60_000;
export const DEFAULT_AUTH_PROBATION_COOLDOWN_MS = 45_000;
export const AUTH_PROBATION_WINDOW_MS = 5 * 60_000;
export const DEFAULT_ALL_AUTH_REPROBE_INTERVAL_MS = 5_000;
export const CO_DUTY_FAILOVER_RETRY_AFTER_MS = 1_000;
export const HALF_OPEN_PROBE_MAX_CONCURRENCY = 1;

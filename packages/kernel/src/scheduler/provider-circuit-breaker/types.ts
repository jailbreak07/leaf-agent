export const DEFAULT_PROVIDER_CB_WINDOW_MS = 60_000;
export const DEFAULT_PROVIDER_CB_THRESHOLD = 5;
export const DEFAULT_PROVIDER_CB_PAUSE_MS = 300_000;
export const DEFAULT_PROVIDER_CB_MAX_PAUSE_MS = 1_800_000;
export const DEFAULT_PROVIDER_CB_HALF_OPEN_RETRY_MS = 2_500;
export const MAX_BLOCKED_WAITERS_PER_PROVIDER = 4_096;
export const MAX_TIMEOUT_MS = 2_147_483_647;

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

export interface InternalProviderCircuit {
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

export interface ProviderCircuitConfig {
  readonly windowMs: number;
  readonly threshold: number;
  readonly basePauseMs: number;
  readonly maxPauseMs: number;
  readonly probeTimeoutMs: number;
  readonly halfOpenRetryMs: number;
}

export interface ProviderCircuitRuntimeContext {
  readonly config: ProviderCircuitConfig;
  readonly logStream: { write: (chunk: string) => unknown };
  readonly getActorResumeGen: (actorId: string) => number;
  readonly onCircuitRecovered?: (notification: ProviderCircuitRecoveryNotification) => void;
  readonly onCircuitWaitersReleased?: (notification: ProviderCircuitWaitersReleasedNotification) => void;
  readonly circuits: Map<string, InternalProviderCircuit>;
  readonly isClosed: () => boolean;
}

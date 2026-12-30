import { DEFAULT_SOON_WAKEUP_MS, inboxDueSql, soonInboxReadySql } from '../../../../store/src/index.ts';
import { areEngineKeysEquivalent, type LeafRuntimePolicy } from '../../../../platform/src/index.ts';
import fs from 'node:fs';
import path from 'node:path';
import type { StatementSync } from 'node:sqlite';
import type { KernelDb } from '../../store/db.ts';
import type { GroupCommitTx, SpendLedgerMap } from '../../store/group-commit.ts';
import { isTerminalActorStatus, NON_NOTIFIABLE_ACTOR_STATUS_SET } from '../../store/schema.ts';
import {
  DEFAULT_PROVIDER_CIRCUIT_KEY, EngineHealthStore,
  isLocalNonProviderFailureReason, isProviderCircuitBreakerReason, normalizeEngineId,
  normalizeProviderCircuitKey, resolveActorProviderCircuitKey, resolveProviderCircuitKey,
  type EngineHaltInput, type EngineHaltResult, type EngineHealthRecord,
  type EngineResetResult, type FaultDomain,
} from '../engine-health.ts';
import { DEFAULT_WAITING_NODE_GRACE_MS } from '../node-leases.ts';
import {
  DEFAULT_PROVIDER_CB_HALF_OPEN_RETRY_MS,
  DEFAULT_PROVIDER_CB_PAUSE_MS, DEFAULT_PROVIDER_CB_THRESHOLD, DEFAULT_PROVIDER_CB_WINDOW_MS,
  ProviderCircuitBreaker, type ProviderCircuitProbeIdentity,
  type ProviderCircuitRecoveryNotification,
  type ProviderCircuitSnapshot, type ProviderCircuitState,
} from '../provider-circuit-breaker.ts';
import {
  isValidExecutionIdentity,
  isValidTurnId,
  type KernelPriorTurnRetry,
  type ClaimedInputRoute,
} from '../turn-attempts.ts';

const ZERO_STEP_RELEASE_WINDOW_MS = 1_000;
const ZERO_STEP_RELEASE_BACKOFF_MS = [500, 2_000, 5_000] as const;
const LEASE_SLEEP_JUMP_DETECTION_THRESHOLD_MS = 1_000;
export const DEFAULT_DRAINING_TTL_MS = 5 * 60 * 1000;
export const MAX_DRAINING_TTL_MS = 30 * 60 * 1000;
/**
 * Default renewable active-turn lease TTL (45 minutes):
 * - Exceeds normal turn hard ceiling (30m) and persistent active-tool grace (40m), preventing false kills
 *   on legacy runners that have not yet adopted explicit `turn.heartbeat`.
 * - Bounds frozen-event-loop lockouts while live runners extend seamlessly via `turn.heartbeat`
 *   or active turn/connection RPC traffic.
 */
export const DEFAULT_TURN_LEASE_TTL_MS = 45 * 60 * 1000;
export const MAX_TURN_LEASE_TTL_MS = 4 * 60 * 60 * 1000;

export interface SetDrainingOptions {
  ttlMs?: number;
  now?: number;
  /** Optional durable hold reason. Used to preserve update-drain handoff semantics. */
  reason?: string | null;
}

export interface SetDrainingResult {
  draining: boolean;
  drainingUntil: number | null;
  activeTurns: number;
  activeTurnActors: string[];
}

function parsePositiveIntEnv(raw: string | undefined, fallback: number): number {
  if (!raw || !raw.trim()) return fallback;
  const parsed = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export interface ProviderCircuitRecoveredEvent {
  provider: string;
  circuitState: 'half_open' | 'closed';
  rootActorId: string | null;
  affectedActors: string[];
  recoveredAt: number;
  reason: 'cooldown_expired' | 'manual_reset';
  recoveryGen: number;
}

export interface ActorQuarantineEntry {
  actorId: string;
  reason: string;
  fatal: boolean;
  until: number;
  createdAt: number;
  /** Workspace epoch in which this in-memory entry was created. */
  dbEpoch?: string;
  providerOutage?: boolean;
  provider?: string;
}

export interface ZeroStepReleaseState {
  count: number;
  lastAt: number;
  until: number;
}

export interface QuarantineActorResult {
  actorId: string;
  reason: string;
  fatal: boolean;
  until: number;
  provider: string;
  circuitState: ProviderCircuitState;
  providerCircuitOpen: boolean;
  failuresInWindow: number;
  retryAfterMs: number;
}

export interface QuarantinePreviewResult {
  backoffMs: number;
  quarantinedUntil: number | null;
  provider: string;
  circuitState: ProviderCircuitState;
  providerCircuitOpen: boolean;
  failuresInWindow: number;
  retryAfterMs: number;
}

export type WakeupReason =
  | 'inbox' | 'issue.unblocked' | 'issue.children_closed' | 'turn_released_pending_inbox'
  | 'disconnect_recovery' | 'lease_expired_recovery' | 'timer' | 'wait.satisfied' | 'idle_sweep'
  | 'discovery_hint' | 'capacity_recovered' | 'provider_circuit_recovered' | 'actor_resumed'
  | 'external';

export interface WakeupEvent {
  actorId: string; reason: WakeupReason; refId?: string | null; inboxSeq?: number; ts: number;
}

export interface ActiveTurn {
  /** Captured at admission so recovery and rollback keep the same slot accounting. */
  isRoot?: boolean;
  remoteNodeId?: string;
  gatewayDisconnected?: boolean;
  claimedRoutes?: readonly ClaimedInputRoute[];
  actorId: string;
  turnId: string;
  leaseEpoch: number;
  attemptId: string;
  ownerConnId: string;
  startedAt: number;
  lastHeartbeatAt: number;
  lastProgressAt?: number;
  leaseTtlMs: number;
  expiresAt: number;
  /** Last wall/monotonic samples used to distinguish suspend from awake time. */
  leaseClockWallAt?: number;
  leaseClockMonotonicAt?: number;
  providerKey?: string;
  isCircuitProbe?: boolean;
}

export interface AcquireTurnOptions {
  remoteNodeId?: string;
  leaseTtlMs?: number;
  /**
   * When true, defers incrementing `totalLeaseExpirations` and emitting the
   * `kernel.scheduler.turn_lease_expired` log until the enclosing SQLite
   * transaction commits via `recordSupersededLeaseExpiry`.
   */
  deferLeaseExpiryCommit?: boolean;
}

export interface HeartbeatTurnOptions {
  remoteNodeId?: string;
  ttlMs?: number;
  now?: number;
  ownerConnId?: string;
  /** False for bare transport keepalives without turn execution progress. */
  progressObserved?: boolean;
}

export type HeartbeatTurnResult =
  | {
      ok: true;
      actorId: string;
      turnId: string;
      leaseEpoch: number;
      lastHeartbeatAt: number;
      leaseTtlMs: number;
      leaseExpiresAt: number;
    }
  | { ok: false; reason: 'invalid_identity'; actorId: string }
  | { ok: false; reason: 'not_active'; actorId: string }
  | { ok: false; reason: 'not_owned'; actorId: string; activeTurnId: string; activeLeaseEpoch: number }
  | { ok: false; reason: 'lease_expired'; actorId: string; expiredAt: number }
  | { ok: false; reason: 'attempt_terminal'; actorId: string; status: string };

export interface ActiveTurnMetricsDetail {
  actorId: string;
  isRoot?: boolean;
  turnId: string;
  leaseEpoch: number;
  ownerConnId: string;
  startedAt: number;
  lastHeartbeatAt: number;
  lastProgressAt?: number;
  leaseTtlMs: number;
  expiresAt: number;
  ageMs: number;
  idleMs: number;
  expired: boolean;
}

export interface TurnSchedulerOptions {
  env?: NodeJS.ProcessEnv;
  providerCbWindowMs?: number;
  providerCbThreshold?: number;
  providerCbPauseMs?: number;
  providerCbMaxPauseMs?: number;
  providerCbProbeTimeoutMs?: number;
  providerCbHalfOpenRetryMs?: number;
  soonWakeupMs?: number;
  defaultDrainingTtlMs?: number;
  maxDrainingTtlMs?: number;
  defaultTurnLeaseTtlMs?: number;
  maxTurnLeaseTtlMs?: number;
  /** Maximum duration a bare keepalive heartbeat (progressObserved=false) may extend a lease without progress. */
  remoteNoProgressLeaseCapMs?: number;
  maxActorLastResumed?: number;
  logStream?: { write: (chunk: string) => unknown };
  resolveModel?: (rawModel: string | null) => string | null;
  getPolicy?: () => LeafRuntimePolicy | null;
  getSettings?: () => Record<string, unknown> | null;
  onProviderCircuitRecovered?: (event: ProviderCircuitRecoveredEvent) => void;
  onTurnLeaseExpired?: (expiredTurns: ActiveTurn[], now: number) => void;
  /** Injectable clocks keep suspend recovery deterministic in scheduler tests. */
  leaseClock?: {
    wallNow: () => number;
    monotonicNow: () => number;
  };
}

export type AcquireTurnResult =
  | {
      ok: true;
      actorId: string;
      turnId: string;
      leaseEpoch: number;
      attemptId: string;
      leaseTtlMs: number;
      leaseExpiresAt: number;
      claimedInboxSeqs?: number[];
      attemptNum?: number;
      maxAttempts?: number;
      seqPriorAttempts?: Record<string, number>;
      priorRetry?: KernelPriorTurnRetry | null;
    }
  | { ok: false; reason: 'connection_closed'; actorId: string }
  | { ok: false; reason: 'invalid_turn_id'; actorId: string }
  | { ok: false; reason: 'actor_busy'; actorId: string; activeTurnId: string }
  | { ok: false; reason: 'writeback_busy'; actorId: string }
  | { ok: false; reason: 'actor_not_found'; actorId: string }
  | { ok: false; reason: 'actor_held'; actorId: string }
  | { ok: false; reason: 'scheduler_draining'; actorId: string }
  | { ok: false; reason: 'actor_terminal'; actorId: string; status: string }
  | { ok: false; reason: 'actor_quarantined'; actorId: string; retryAfterMs: number; quarantineReason?: string }
  | {
      ok: false;
      reason: 'provider_circuit_open';
      actorId: string;
      provider?: string;
      circuitState?: 'open' | 'half_open';
      retryAfterMs: number;
      failuresInWindow: number;
    }
  | {
      ok: false; reason: 'engine_halted_fatal'; code: 'ENGINE_HALTED_FATAL';
      actorId: string; engine: string; haltReason: string; errorCode: string; trippedAt: number;
    };

export interface ReleaseTurnResult {
  released: boolean;
  actorId: string;
  hasPendingInbox: boolean;
  reason?: 'not_active' | 'invalid_identity' | 'not_owned';
}

export interface DisconnectCleanupResult {
  releasedReservations: number; releasedTurns: string[]; wokenActors: string[];
}

export interface TurnSchedulerMetrics {
  activeTurns: number; activeTurnActors: string[]; activeTurnDetails: ActiveTurnMetricsDetail[];
  draining: boolean; drainingUntil: number | null;
  quarantinedActors: number; quarantinedActorIds: string[]; providerCircuitOpen: boolean; providerFailuresInWindow: number;
  openProviderCircuits: string[]; halfOpenProviderCircuits: string[];
  providerCircuits: Record<string, ProviderCircuitSnapshot>;
  haltedEngines: string[]; totalAcquires: number; totalContended: number;
  totalReleases: number; totalWakeups: number; totalDisconnectCleanups: number;
  totalTurnHeartbeats: number; totalLeaseExpirations: number;
  totalUnblockedWakeups: number; totalChildrenClosedNotifications: number;
}

export type WakeupListener = (event: WakeupEvent) => void;


export interface SchedulerContext { [key: string]: any; }

export { DEFAULT_SOON_WAKEUP_MS, inboxDueSql, soonInboxReadySql, areEngineKeysEquivalent,
  isTerminalActorStatus, NON_NOTIFIABLE_ACTOR_STATUS_SET,
  DEFAULT_WAITING_NODE_GRACE_MS,
  DEFAULT_PROVIDER_CB_HALF_OPEN_RETRY_MS, DEFAULT_PROVIDER_CB_PAUSE_MS,
  DEFAULT_PROVIDER_CB_THRESHOLD, DEFAULT_PROVIDER_CB_WINDOW_MS,
  DEFAULT_PROVIDER_CIRCUIT_KEY, EngineHealthStore, isLocalNonProviderFailureReason,
  isProviderCircuitBreakerReason, normalizeEngineId, normalizeProviderCircuitKey,
  resolveActorProviderCircuitKey, resolveProviderCircuitKey, ProviderCircuitBreaker,
  isValidExecutionIdentity, isValidTurnId };
export type { LeafRuntimePolicy, StatementSync, KernelDb, GroupCommitTx, SpendLedgerMap,
  EngineHaltInput, EngineHaltResult, EngineHealthRecord, EngineResetResult, FaultDomain,
  ProviderCircuitProbeIdentity, ProviderCircuitRecoveryNotification, ProviderCircuitSnapshot,
  ProviderCircuitState, KernelPriorTurnRetry, ClaimedInputRoute };

export { parsePositiveIntEnv, ZERO_STEP_RELEASE_WINDOW_MS, ZERO_STEP_RELEASE_BACKOFF_MS,
  LEASE_SLEEP_JUMP_DETECTION_THRESHOLD_MS };

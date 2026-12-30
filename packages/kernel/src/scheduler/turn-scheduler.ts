import { DEFAULT_SOON_WAKEUP_MS, inboxDueSql, soonInboxReadySql } from '../../../store/src/index.ts';
import { areEngineKeysEquivalent, type LeafRuntimePolicy } from '../../../platform/src/index.ts';
import fs from 'node:fs';
import path from 'node:path';
import type { StatementSync } from 'node:sqlite';
import type { KernelDb } from '../store/db.ts';
import type { GroupCommitTx, SpendLedgerMap } from '../store/group-commit.ts';
import { isTerminalActorStatus, NON_NOTIFIABLE_ACTOR_STATUS_SET } from '../store/schema.ts';
import {
  DEFAULT_PROVIDER_CIRCUIT_KEY, EngineHealthStore,
  isLocalNonProviderFailureReason, isProviderCircuitBreakerReason, normalizeEngineId,
  normalizeProviderCircuitKey, resolveActorProviderCircuitKey, resolveProviderCircuitKey,
  type EngineHaltInput, type EngineHaltResult, type EngineHealthRecord,
  type EngineResetResult, type FaultDomain,
} from './engine-health.ts';
import { DEFAULT_WAITING_NODE_GRACE_MS } from './node-leases.ts';
import {
  DEFAULT_PROVIDER_CB_HALF_OPEN_RETRY_MS,
  DEFAULT_PROVIDER_CB_PAUSE_MS, DEFAULT_PROVIDER_CB_THRESHOLD, DEFAULT_PROVIDER_CB_WINDOW_MS,
  ProviderCircuitBreaker, type ProviderCircuitProbeIdentity,
  type ProviderCircuitRecoveryNotification,
  type ProviderCircuitSnapshot, type ProviderCircuitState,
} from './provider-circuit-breaker.ts';
import {
  isValidExecutionIdentity,
  isValidTurnId,
  type KernelPriorTurnRetry,
  type ClaimedInputRoute,
} from './turn-attempts.ts';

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

interface ZeroStepReleaseState {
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

export class TurnScheduler {
  readonly engineHealth: EngineHealthStore;
  readonly providerCircuits: ProviderCircuitBreaker;
  private readonly db: KernelDb;
  private readonly ledger: SpendLedgerMap;
  private readonly env: NodeJS.ProcessEnv;
  private readonly resolveModel: (rawModel: string | null) => string | null;
  private readonly customGetPolicy?: () => LeafRuntimePolicy | null;
  private readonly customGetSettings?: () => Record<string, unknown> | null;
  private cachedSettingsPath: string | null = null;
  private cachedSettingsSig = '';
  private cachedSettingsDoc: Record<string, unknown> | null = null;
  private settingsCachePopulated = false;
  private readonly stmtHasPendingInbox: StatementSync;
  private readonly stmtPendingActorsForUndrain: StatementSync;
  private readonly stmtUpdateDrainHandoff: StatementSync;
  private readonly stmtActorStatus: StatementSync;
  private readonly stmtDbEpoch: StatementSync;
  private readonly stmtRootActor: StatementSync;
  private readonly stmtTurnAttemptStatus: StatementSync;
  private readonly stmtTurnAttemptProgress: StatementSync;
  private readonly onProviderCircuitRecovered?: (event: ProviderCircuitRecoveredEvent) => void;
  private readonly providerCbPauseMs: number;
  private readonly logStream: { write: (chunk: string) => unknown };
  private static readonly DEFAULT_MAX_ACTOR_LAST_RESUMED = 4096;

  private readonly actorQuarantine = new Map<string, ActorQuarantineEntry>();
  /**
   * In-memory guard for a runner that repeatedly acquires and releases without
   * completing a step. It is deliberately separate from provider quarantine so
   * a UI/runtime recovery cannot be mistaken for a provider outage.
   */
  private readonly zeroStepReleaseState = new Map<string, ZeroStepReleaseState>();
  private readonly rollbackZeroStepByTurn = new WeakMap<ActiveTurn, ZeroStepReleaseState | undefined>();
  private suppressProviderCircuitRecovery = false;
  private resumeGeneration = 0;
  private readonly actorLastResumed = new Map<string, { gen: number; ts: number }>();
  private readonly maxActorLastResumed: number;
  private soonOverrideMs: number | undefined;

  private readonly activeTurns = new Map<string, ActiveTurn>();
  private readonly recoveringTurns = new Map<string, ActiveTurn>();
  private readonly eagerLeaseExpiryEpochByActor = new Map<string, number>();
  private leaseEpochSeq = 0;
  private readonly defaultTurnLeaseTtlMs: number;
  private readonly maxTurnLeaseTtlMs: number;
  private readonly remoteNoProgressLeaseCapMs: number;
  private readonly onTurnLeaseExpired?: (expiredTurns: ActiveTurn[], now: number) => void;
  private readonly leaseClock: NonNullable<TurnSchedulerOptions['leaseClock']>;
  private turnLeaseExpiryTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly drainingRunners = new Set<string>();
  private draining = false;
  private drainingUntil: number | null = null;
  private drainingReason: string | null = null;
  private drainingExpiryTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly defaultDrainingTtlMs: number;
  private readonly maxDrainingTtlMs: number;
  private readonly listeners = new Set<WakeupListener>();
  private readonly turnReleaseListeners = new Set<(actorId: string, now: number) => void>();
  /** Actors released by the current post-commit batch awaiting one capacity sweep. */
  private readonly pendingCapacityReleaseActors = new Set<string>();
  private pendingCapacityReleaseNow = 0;
  private capacityReleaseSweepQueued = false;

  private totalAcquires = 0;
  private totalContended = 0;
  private totalReleases = 0;
  private totalWakeups = 0;
  private totalDisconnectCleanups = 0;
  private totalTurnHeartbeats = 0;
  private totalLeaseExpirations = 0;
  private totalUnblockedWakeups = 0;
  private totalChildrenClosedNotifications = 0;

  constructor(db: KernelDb, ledger: SpendLedgerMap, opts: TurnSchedulerOptions = {}) {
    this.db = db;
    this.ledger = ledger;
    this.leaseClock = opts.leaseClock ?? {
      wallNow: () => Date.now(),
      monotonicNow: () => Number(process.hrtime.bigint() / 1_000_000n),
    };
    const env = opts.env ?? process.env;
    this.env = env;
    this.resolveModel = opts.resolveModel ?? ((m) => m || this.env.LEAF_DEFAULT_MODEL || null);
    this.customGetPolicy = opts.getPolicy;
    this.customGetSettings = opts.getSettings;
    this.soonOverrideMs = opts.soonWakeupMs ?? (parsePositiveIntEnv(env.LEAF_SOON_WAKEUP_MS, 0) || undefined);
    this.remoteNoProgressLeaseCapMs =
      typeof opts.remoteNoProgressLeaseCapMs === 'number' &&
      Number.isFinite(opts.remoteNoProgressLeaseCapMs) &&
      opts.remoteNoProgressLeaseCapMs > 0
        ? Math.floor(opts.remoteNoProgressLeaseCapMs)
        : parsePositiveIntEnv(env.LEAF_REMOTE_TURN_NO_PROGRESS_TIMEOUT_MS, 20 * 60_000);
    const maxDrain =
      typeof opts.maxDrainingTtlMs === 'number' && Number.isFinite(opts.maxDrainingTtlMs) && opts.maxDrainingTtlMs >= 1
        ? Math.floor(opts.maxDrainingTtlMs)
        : MAX_DRAINING_TTL_MS;
    this.maxDrainingTtlMs = maxDrain;
    const rawDefaultDrain =
      typeof opts.defaultDrainingTtlMs === 'number' &&
      Number.isFinite(opts.defaultDrainingTtlMs) &&
      opts.defaultDrainingTtlMs >= 1
        ? Math.floor(opts.defaultDrainingTtlMs)
        : parsePositiveIntEnv(env.LEAF_DRAINING_TTL_MS, DEFAULT_DRAINING_TTL_MS);
    this.defaultDrainingTtlMs = Math.min(rawDefaultDrain, this.maxDrainingTtlMs);
    const maxTurnLease =
      typeof opts.maxTurnLeaseTtlMs === 'number' &&
      Number.isFinite(opts.maxTurnLeaseTtlMs) &&
      opts.maxTurnLeaseTtlMs >= 1
        ? Math.floor(opts.maxTurnLeaseTtlMs)
        : parsePositiveIntEnv(env.LEAF_TURN_LEASE_MAX_TTL_MS, MAX_TURN_LEASE_TTL_MS);
    this.maxTurnLeaseTtlMs = Math.max(1, maxTurnLease);
    const rawDefaultTurnLease =
      typeof opts.defaultTurnLeaseTtlMs === 'number' &&
      Number.isFinite(opts.defaultTurnLeaseTtlMs) &&
      opts.defaultTurnLeaseTtlMs >= 1
        ? Math.floor(opts.defaultTurnLeaseTtlMs)
        : parsePositiveIntEnv(env.LEAF_TURN_LEASE_TTL_MS, DEFAULT_TURN_LEASE_TTL_MS);
    this.defaultTurnLeaseTtlMs = Math.min(Math.max(1, rawDefaultTurnLease), this.maxTurnLeaseTtlMs);
    this.onTurnLeaseExpired = opts.onTurnLeaseExpired;
    this.maxActorLastResumed =
      typeof opts.maxActorLastResumed === 'number' && Number.isInteger(opts.maxActorLastResumed) && opts.maxActorLastResumed >= 1
        ? opts.maxActorLastResumed
        : TurnScheduler.DEFAULT_MAX_ACTOR_LAST_RESUMED;
    this.engineHealth = new EngineHealthStore(db);
    this.stmtHasPendingInbox = db.raw.prepare(
      `SELECT 1 AS ok FROM inbox
       WHERE target_actor_id = ? AND drained_at IS NULL AND ${inboxDueSql()}
         AND read_urgency != 'next'
         AND ${soonInboxReadySql()}
       LIMIT 1`,
    );
    this.stmtPendingActorsForUndrain = db.raw.prepare(
      `SELECT a.id, a.kind FROM actors a
       WHERE a.status IN ('idle', 'running')
         AND EXISTS (
           SELECT 1 FROM inbox i INDEXED BY idx_inbox_pending
           WHERE i.target_actor_id = a.id
             AND i.drained_at IS NULL
             AND ${inboxDueSql('i')}
             AND i.read_urgency != 'next'
             AND ${soonInboxReadySql('i')}
         )`,
    );
    this.stmtUpdateDrainHandoff = db.raw.prepare(
      `SELECT 1 AS ok
       FROM inbox i
       INNER JOIN actors a ON a.id = i.target_actor_id
       WHERE i.target_actor_id = ?
         AND i.drained_at IS NULL
         AND ${inboxDueSql('i')}
         AND i.read_urgency != 'next'
         AND ${soonInboxReadySql('i')}
         AND i.sender_id != 'user'
         AND lower(trim(i.kind)) NOT IN ('timer', 'autopilot_once', 'idle_sweep', 'discovery_hint')
         AND (
           (
             lower(trim(a.kind)) = 'worker'
           )
           OR (
             lower(trim(a.kind)) = 'root'
             AND (
               EXISTS (
                 SELECT 1 FROM actors s
                 WHERE s.id = i.sender_id
                   AND s.id != a.id
                   AND lower(trim(s.kind)) = 'worker'
               )
               OR lower(trim(i.kind)) LIKE 'bg_task.%'
               OR lower(trim(i.kind)) LIKE 'wait.%'
               OR lower(trim(i.kind)) IN ('worker_exit', 'worker_done')
             )
           )
         )
       LIMIT 1`,
    );
    this.stmtActorStatus = db.raw.prepare(`SELECT id, kind, status, model, parent_id FROM actors WHERE id = ?`);
    this.stmtDbEpoch = db.raw.prepare(`SELECT val FROM kernel_meta WHERE key = 'db_epoch' LIMIT 1`);
    this.stmtRootActor = db.raw.prepare(
      `SELECT id FROM actors WHERE kind = 'root' AND status NOT IN ('exited', 'killed', 'closed') ORDER BY updated_at DESC LIMIT 1`,
    );
    this.stmtTurnAttemptStatus = db.raw.prepare(
      `SELECT status FROM turn_attempts WHERE actor_id = ? AND turn_id = ? AND lease_epoch = ? LIMIT 1`,
    );
    this.stmtTurnAttemptProgress = db.raw.prepare(
      `SELECT steps_completed, had_progress, failure_reason
       FROM turn_attempts
       WHERE actor_id = ? AND turn_id = ? AND lease_epoch = ? AND status = 'running'
       LIMIT 1`,
    );
    this.onProviderCircuitRecovered = opts.onProviderCircuitRecovered;
    const providerCbWindowMs = opts.providerCbWindowMs ?? parsePositiveIntEnv(env.LEAF_PROVIDER_CB_WINDOW_MS, DEFAULT_PROVIDER_CB_WINDOW_MS);
    const providerCbThreshold = opts.providerCbThreshold ?? parsePositiveIntEnv(env.LEAF_PROVIDER_CB_THRESHOLD, DEFAULT_PROVIDER_CB_THRESHOLD);
    this.providerCbPauseMs = opts.providerCbPauseMs ?? parsePositiveIntEnv(env.LEAF_PROVIDER_CB_PAUSE_MS, DEFAULT_PROVIDER_CB_PAUSE_MS);
    const providerCbMaxPauseMs =
      opts.providerCbMaxPauseMs ??
      (env.LEAF_PROVIDER_CB_MAX_PAUSE_MS?.trim()
        ? parsePositiveIntEnv(env.LEAF_PROVIDER_CB_MAX_PAUSE_MS, this.providerCbPauseMs)
        : undefined);
    const providerCbProbeTimeoutMs =
      opts.providerCbProbeTimeoutMs ??
      (env.LEAF_PROVIDER_CB_PROBE_TIMEOUT_MS?.trim()
        ? parsePositiveIntEnv(env.LEAF_PROVIDER_CB_PROBE_TIMEOUT_MS, Math.max(this.providerCbPauseMs, 60_000))
        : undefined);
    const providerCbHalfOpenRetryMs =
      opts.providerCbHalfOpenRetryMs ??
      (env.LEAF_PROVIDER_CB_HALF_OPEN_RETRY_MS?.trim()
        ? parsePositiveIntEnv(env.LEAF_PROVIDER_CB_HALF_OPEN_RETRY_MS, DEFAULT_PROVIDER_CB_HALF_OPEN_RETRY_MS)
        : undefined);
    this.logStream = opts.logStream ?? process.stdout;
    this.providerCircuits = new ProviderCircuitBreaker({
      windowMs: providerCbWindowMs,
      threshold: providerCbThreshold,
      basePauseMs: this.providerCbPauseMs,
      ...(providerCbMaxPauseMs !== undefined ? { maxPauseMs: providerCbMaxPauseMs } : {}),
      ...(providerCbProbeTimeoutMs !== undefined ? { probeTimeoutMs: providerCbProbeTimeoutMs } : {}),
      ...(providerCbHalfOpenRetryMs !== undefined ? { halfOpenRetryMs: providerCbHalfOpenRetryMs } : {}),
      logStream: this.logStream,
      getActorResumeGen: (id) => this.actorLastResumed.get(id)?.gen ?? 0,
      onCircuitRecovered: (notification) => this.handleProviderCircuitRecovered(notification),
      onCircuitWaitersReleased: (notification) => {
        if (this.suppressProviderCircuitRecovery) return;
        for (const waiterId of notification.waiterActorIds) {
          this.notifyExternalWakeup(waiterId, {
            reason: 'provider_circuit_recovered',
            now: notification.releasedAt,
          });
        }
      },
    });
    const row = db.raw
      .prepare(`SELECT COALESCE(MAX(lease_epoch), 0) AS max_epoch FROM turn_attempts`)
      .get() as { max_epoch?: number } | undefined;
    this.leaseEpochSeq = Number(row?.max_epoch ?? 0);
  }

  /**
   * Refreshes the runtime settings cache strictly OUTSIDE SQLite `BEGIN IMMEDIATE`
   * so `tryAcquireTurn` inside a write transaction performs zero `fs.statSync`/`fs.readFileSync`.
   */
  refreshRuntimeSettingsCache(): void {
    this.readRuntimeSettingsCached(true);
  }

  private readRuntimeSettingsCached(forceProbe = false): Record<string, unknown> | null {
    if (this.customGetSettings) return this.customGetSettings();
    if (!forceProbe && this.db.raw.isTransaction && this.settingsCachePopulated) {
      return this.cachedSettingsDoc;
    }
    const envSettings = this.env.LEAF_SETTINGS_PATH?.trim();
    const envDataDir = this.env.LEAF_DATA_DIR?.trim();
    const candidatePath = envSettings
      ? path.resolve(envSettings)
      : this.db.dbPath && !this.db.dbPath.startsWith(':') && !this.db.dbPath.startsWith('file:')
        ? path.join(path.dirname(path.resolve(this.db.dbPath)), 'settings.json')
        : envDataDir
          ? path.join(path.resolve(envDataDir), 'settings.json')
          : null;
    if (!candidatePath) {
      this.settingsCachePopulated = true;
      return null;
    }
    try {
      const st = fs.statSync(candidatePath);
      const sig = `${st.mtimeMs}:${st.ctimeMs}:${st.size}:${st.ino}`;
      if (this.cachedSettingsPath === candidatePath && this.cachedSettingsSig === sig) {
        this.settingsCachePopulated = true;
        return this.cachedSettingsDoc;
      }
      const parsed = JSON.parse(fs.readFileSync(candidatePath, 'utf8')) as unknown;
      this.cachedSettingsPath = candidatePath;
      this.cachedSettingsSig = sig;
      this.cachedSettingsDoc =
        parsed && typeof parsed === 'object' && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : null;
      this.settingsCachePopulated = true;
      return this.cachedSettingsDoc;
    } catch {
      this.cachedSettingsPath = candidatePath;
      this.cachedSettingsSig = '';
      this.cachedSettingsDoc = null;
      this.settingsCachePopulated = true;
      return null;
    }
  }

  private readActorStatus(actorId: string) {
    return this.stmtActorStatus.get(actorId) as
      | { id: string; kind: string; status: string; model: string | null }
      | undefined;
  }

  private resolveActorRowProviderKey(row: { id: string; kind: string; model: string | null }): string {
    const resolvedModel = this.resolveModel(row.model);
    const defaultModel = this.resolveModel(null);
    return resolveActorProviderCircuitKey(row, {
      resolvedModel,
      defaultModel,
      policy: this.customGetPolicy?.() ?? null,
      settings: this.readRuntimeSettingsCached(),
      env: this.env,
    });
  }

  private getActiveProbeIdentity(actorId: string): ProviderCircuitProbeIdentity | undefined {
    const active = this.activeTurns.get(actorId);
    if (!active || !active.isCircuitProbe) return undefined;
    return { actorId, turnId: active.turnId, leaseEpoch: active.leaseEpoch };
  }

  resolveActorProviderKey(actorId: string, explicitProvider?: string | null): string {
    if (explicitProvider && explicitProvider.trim().length > 0) {
      return normalizeProviderCircuitKey(explicitProvider);
    }
    const row = this.readActorStatus(actorId);
    const defaultModel = this.resolveModel(null);
    if (!row) {
      return resolveProviderCircuitKey(null, defaultModel);
    }
    return this.resolveActorRowProviderKey(row);
  }

  private readDbEpoch(): string | null {
    try {
      const row = this.stmtDbEpoch.get() as { val?: unknown } | undefined;
      return typeof row?.val === 'string' && row.val.trim().length > 0 ? row.val : null;
    } catch {
      return null;
    }
  }

  private shouldEvictQuarantineEntry(
    entry: ActorQuarantineEntry,
    dbEpoch: string | null,
  ): boolean {
    // Reset/restore rotates db_epoch. Any entry created in the previous epoch is
    // an in-memory remnant and cannot describe the newly loaded workspace.
    // The durable actor status is intentionally not consulted here. A fatal
    // quarantine is scheduler state and may legitimately coexist with an idle
    // row, for example while awaiting the master recovery resume decision.
    return Boolean(dbEpoch && entry.dbEpoch && entry.dbEpoch !== dbEpoch);
  }

  private clearZeroStepReleaseState(actorId: string): boolean {
    return this.zeroStepReleaseState.delete(actorId);
  }

  /**
   * Observe the durable attempt before release mutates the in-memory lease.
   * A release with no completed step is harmless once, but repeated releases in
   * one second indicate an admission loop. Escalate only after the second
   * observation so ordinary empty turns retain their existing behavior.
   */
  private noteZeroStepRelease(
    actorId: string,
    turnId: string,
    leaseEpoch: number,
    now: number,
    hasPendingInbox: boolean,
    failureReason?: string,
    outcome: 'released' | 'failed' | 'interrupted' = 'released',
  ): void {
    let row: { steps_completed?: number | bigint; had_progress?: number | bigint; failure_reason?: string | null } | undefined;
    try {
      row = this.stmtTurnAttemptProgress.get(actorId, turnId, leaseEpoch) as typeof row;
    } catch {
      // Minimal/legacy databases may not expose the durable progress row. The
      // normal release path remains authoritative in that case.
      row = undefined;
    }
    const explicitReason = `${failureReason ?? row?.failure_reason ?? ''}`.trim();
    const explicitAdmissionFailure = /(?:^|\b)(?:all_cooldown|runtime_at_capacity)(?:\b|:)/i.test(explicitReason);
    if (!hasPendingInbox && !explicitAdmissionFailure) {
      this.clearZeroStepReleaseState(actorId);
      return;
    }
    if (outcome === 'failed' && !explicitAdmissionFailure) {
      return;
    }
    if (!row && !explicitAdmissionFailure) return;
    const steps = Number(row?.steps_completed ?? 0);
    const hadProgress = Number(row?.had_progress ?? 0) !== 0;
    if (!explicitAdmissionFailure && (hadProgress || (Number.isFinite(steps) && steps > 0))) {
      this.clearZeroStepReleaseState(actorId);
      return;
    }

    const previous = this.zeroStepReleaseState.get(actorId);
    const count = explicitAdmissionFailure
      ? Math.max(2, previous && now - previous.lastAt < ZERO_STEP_RELEASE_WINDOW_MS ? previous.count + 1 : 2)
      : previous && now - previous.lastAt < ZERO_STEP_RELEASE_WINDOW_MS
      ? previous.count + 1
      : 1;
    const backoffIndex = Math.min(Math.max(0, count - 2), ZERO_STEP_RELEASE_BACKOFF_MS.length - 1);
    const until = count >= 2 ? now + ZERO_STEP_RELEASE_BACKOFF_MS[backoffIndex]! : now;
    this.zeroStepReleaseState.set(actorId, { count, lastAt: now, until });
  }

  private getActiveZeroStepRelease(actorId: string, now: number): ZeroStepReleaseState | undefined {
    const state = this.zeroStepReleaseState.get(actorId);
    if (!state) return undefined;
    if (state.until > now) return state;
    // Keep the recent release streak after a backoff expires. A runner that
    // wakes exactly at the deadline and immediately releases again must reach
    // the next 2s/5s rung instead of silently restarting at 500ms. The next
    // release resets the streak itself once the 1s observation window elapses,
    // while fresh inbox/resume paths clear it explicitly.
    return undefined;
  }

  /**
   * Check whether an actor is eligible to be scheduled or woken up right now.
   * Returns null if eligible, or the rejection AcquireTurnResult if blocked.
   * Per-provider circuit isolation: checks ONLY the circuit for this actor's provider.
   */
  checkActorSchedulable(
    actorId: string,
    now: number = Date.now(),
    expectedProbe?: ProviderCircuitProbeIdentity,
    providerKeyOverride?: string,
  ): Exclude<AcquireTurnResult, { ok: true } | { ok: false; reason: 'actor_busy' }> | null {
    const row = this.readActorStatus(actorId);
    if (!row) return { ok: false, reason: 'actor_not_found', actorId };
    const providerKey = providerKeyOverride?.trim()
      ? normalizeProviderCircuitKey(providerKeyOverride)
      : this.resolveActorRowProviderKey(row);
    const haltedEngine = this.engineHealth.findHaltedForEngine(providerKey);
    if (haltedEngine) {
      return {
        ok: false, reason: 'engine_halted_fatal', code: 'ENGINE_HALTED_FATAL', actorId,
        engine: haltedEngine.engine,
        haltReason: haltedEngine.reason ?? 'engine_halted_fatal',
        errorCode: haltedEngine.errorCode ?? 'ENGINE_HALTED_FATAL',
        trippedAt: haltedEngine.trippedAt ?? haltedEngine.updatedAt,
      };
    }
    if (row.status === 'held') return { ok: false, reason: 'actor_held', actorId };
    if (isTerminalActorStatus(row.status)) return { ok: false, reason: 'actor_terminal', actorId, status: row.status };

    let q = this.actorQuarantine.get(actorId);
    if (q && this.shouldEvictQuarantineEntry(q, this.readDbEpoch())) {
      this.actorQuarantine.delete(actorId);
      this.providerCircuits.clearAffectedActor(actorId);
      q = undefined;
    }

    const access = this.providerCircuits.checkAccess(providerKey, actorId, now, expectedProbe);
    if (!access.allowed) {
      return {
        ok: false,
        reason: 'provider_circuit_open',
        actorId,
        provider: access.provider,
        circuitState: access.state,
        retryAfterMs: access.retryAfterMs,
        failuresInWindow: access.failuresInWindow,
      };
    }

    const zeroStep = this.getActiveZeroStepRelease(actorId, now);
    if (zeroStep) {
      return {
        ok: false,
        reason: 'actor_quarantined',
        actorId,
        retryAfterMs: Math.max(1, zeroStep.until - now),
        quarantineReason: 'zero_step_release',
      };
    }

    // Provider recovery callbacks may clear this actor's quarantine while the
    // access check lazily transitions an open circuit to half-open. Re-read the
    // map so a stale local reference cannot keep the actor fenced.
    q = this.actorQuarantine.get(actorId);
    if (!q) return null;
    if (q.until > now) {
      return {
        ok: false, reason: 'actor_quarantined', actorId,
        retryAfterMs: Number.isFinite(q.until) ? q.until - now : this.providerCbPauseMs,
        quarantineReason: q.reason,
      };
    }
    this.actorQuarantine.delete(actorId);
    return null;
  }

  get adaptiveSoon(): boolean { return this.soonOverrideMs === undefined; }
  getSoonWakeupMs(): number { return this.soonOverrideMs ?? DEFAULT_SOON_WAKEUP_MS; }
  setSoonWakeupMs(ms: number): void { this.soonOverrideMs = Math.max(1, Math.floor(ms)); }
  isActorWakeupEligible(actorId: string, now: number = Date.now()): boolean { return this.checkActorSchedulable(actorId, now) === null; }

  /**
   * Pure read-only pre-commit preview of `quarantineActor` so `GroupCommitQueue`
   * Pass 1 rollbacks never mutate `actorQuarantine` or double-count per-provider failures.
   */
  private static countsTowardsProviderCb(opts: { reason: string; faultDomain?: FaultDomain; countTowardsGlobalCb?: boolean }): boolean {
    return (
      !isLocalNonProviderFailureReason(opts.reason) &&
      ((opts.faultDomain === 'provider_outage' && opts.countTowardsGlobalCb !== false) ||
        (opts.faultDomain === undefined && opts.countTowardsGlobalCb === true && isProviderCircuitBreakerReason(opts.reason)))
    );
  }

  previewQuarantine(opts: {
    actorId?: string;
    provider?: string;
    probe?: ProviderCircuitProbeIdentity;
    reason: string;
    fatal?: boolean;
    backoffMs?: number;
    countTowardsGlobalCb?: boolean;
    faultDomain?: FaultDomain;
    now?: number;
  }): QuarantinePreviewResult {
    const now = opts.now ?? Date.now();
    const fatal = Boolean(opts.fatal);
    const backoffMs = fatal ? 0 : Math.max(0, opts.backoffMs ?? 5_000);
    const quarantinedUntil = fatal ? null : now + backoffMs;
    const active = opts.actorId ? this.activeTurns.get(opts.actorId) : undefined;
    const explicitOrActiveProvider = opts.provider?.trim() ? opts.provider : active?.providerKey;
    const providerKey = explicitOrActiveProvider
      ? normalizeProviderCircuitKey(explicitOrActiveProvider)
      : opts.actorId
        ? this.resolveActorProviderKey(opts.actorId)
        : resolveProviderCircuitKey(null, this.resolveModel(null));
    const countsForProviderCb = TurnScheduler.countsTowardsProviderCb(opts);
    const activeProbe = opts.probe ?? (opts.actorId ? this.getActiveProbeIdentity(opts.actorId) : undefined);
    const cbPreview = this.providerCircuits.previewFailure(providerKey, countsForProviderCb, now, activeProbe);
    const retryAfterMs = cbPreview.providerCircuitOpen
      ? cbPreview.retryAfterMs
      : fatal
        ? 0
        : backoffMs;
    return {
      backoffMs,
      quarantinedUntil,
      provider: cbPreview.provider,
      circuitState: cbPreview.state,
      providerCircuitOpen: cbPreview.providerCircuitOpen,
      failuresInWindow: cbPreview.failuresInWindow,
      retryAfterMs,
    };
  }

  quarantineActor(
    actorId: string,
    opts: {
      reason: string; fatal?: boolean; backoffMs?: number;
      countTowardsGlobalCb?: boolean; faultDomain?: FaultDomain; provider?: string;
      probe?: ProviderCircuitProbeIdentity; now?: number;
    },
  ): QuarantineActorResult {
    const now = opts.now ?? Date.now();
    const fatal = Boolean(opts.fatal);
    const backoffMs = fatal ? 0 : Math.max(0, opts.backoffMs ?? 5_000);
    const until = fatal ? Number.POSITIVE_INFINITY : now + backoffMs;
    const dbEpoch = this.readDbEpoch();
    const active = this.activeTurns.get(actorId);
    const providerKey = this.resolveActorProviderKey(
      actorId,
      opts.provider?.trim() ? opts.provider : active?.providerKey,
    );
    const countsForProviderCb = TurnScheduler.countsTowardsProviderCb(opts);

    // Never let a short normal cooldown overwrite an existing fatal=true permanent quarantine
    // or shorten an already-longer active cooldown.
    const existing = this.actorQuarantine.get(actorId);
    let effectiveFatal = fatal;
    let effectiveReason = opts.reason;
    let effectiveUntil = until;
    if (existing && existing.fatal && !fatal) {
      effectiveFatal = true;
      effectiveReason = existing.reason;
      effectiveUntil = existing.until;
    } else if (existing && !existing.fatal && !fatal && existing.until > until) {
      effectiveUntil = existing.until;
      effectiveReason = existing.reason;
      this.actorQuarantine.set(actorId, {
        ...existing,
        provider: existing.provider ?? providerKey,
      });
    } else {
      this.actorQuarantine.set(actorId, {
        actorId,
        reason: opts.reason,
        fatal,
        until,
        createdAt: now,
        ...(dbEpoch ? { dbEpoch } : {}),
        providerOutage: countsForProviderCb,
        provider: providerKey,
      });
    }

    let providerCircuitOpen: boolean;
    let circuitState: ProviderCircuitState;
    let failuresInWindow: number;
    let circuitRetryAfterMs = 0;
    const activeProbe = opts.probe ?? this.getActiveProbeIdentity(actorId);

    if (countsForProviderCb) {
      const actorResumeGen = this.actorLastResumed.get(actorId)?.gen ?? 0;
      const outcome = this.providerCircuits.recordFailure(
        providerKey,
        actorId,
        opts.reason,
        actorResumeGen,
        now,
        { probe: activeProbe },
      );
      providerCircuitOpen = outcome.providerCircuitOpen;
      circuitState = outcome.state;
      failuresInWindow = outcome.failuresInWindow;
      circuitRetryAfterMs = outcome.retryAfterMs;
    } else {
      // Non-provider failures (local infra, user_abort, client 400, tool error) NEVER trip or
      // re-open a provider circuit; release ONLY if this actor actively holds the fenced probe.
      if (activeProbe) {
        this.providerCircuits.releaseProbe(providerKey, activeProbe.actorId, activeProbe.turnId, activeProbe.leaseEpoch);
      }
      const snap = this.providerCircuits.getSnapshot(providerKey, now);
      providerCircuitOpen = snap.state === 'open' && snap.retryAfterMs > 0;
      circuitState = snap.state;
      failuresInWindow = snap.failuresInWindow;
      circuitRetryAfterMs = snap.retryAfterMs;
    }

    const retryAfterMs = providerCircuitOpen
      ? circuitRetryAfterMs
      : effectiveFatal
        ? 0
        : Math.max(0, effectiveUntil - now);
    return {
      actorId,
      reason: effectiveReason,
      fatal: effectiveFatal,
      until: effectiveUntil,
      provider: providerKey,
      circuitState,
      providerCircuitOpen,
      failuresInWindow,
      retryAfterMs,
    };
  }

  getResumeGeneration(): number {
    return this.resumeGeneration;
  }

  getActorResumeRecord(actorId: string): { gen: number; ts: number } | undefined {
    return this.actorLastResumed.get(actorId);
  }

  recordActorResumed(actorId: string, now: number = Date.now()): { gen: number; ts: number } {
    // An explicit resume is an operator intent to retry. Clear only the local
    // zero-step admission guard and preserve provider/fatal quarantines.
    this.clearZeroStepReleaseState(actorId);
    this.resumeGeneration += 1;
    const rec = { gen: this.resumeGeneration, ts: now };
    this.actorLastResumed.delete(actorId);
    this.actorLastResumed.set(actorId, rec);
    while (this.actorLastResumed.size > this.maxActorLastResumed) {
      const oldest = this.actorLastResumed.keys().next().value;
      if (oldest === undefined) break;
      this.actorLastResumed.delete(oldest);
    }
    this.providerCircuits.clearAffectedActor(actorId);
    return rec;
  }

  /**
   * Drop all actor-scoped scheduler state from the previous workspace epoch.
   *
   * history.reset/history.restore rotate `kernel_meta.db_epoch` and rewrite
   * durable actor/history rows in one SQLite commit. The scheduler lives for
   * the process lifetime, so its fatal quarantine map and provider breaker can
   * otherwise continue to fence actors that no longer exist in that epoch.
   */
  clearWorkspaceEpochState(now: number = Date.now()): void {
    // resetAll emits recovery callbacks synchronously. Suppress those callbacks
    // because their capacity-recovery writes belong to the discarded epoch.
    this.suppressProviderCircuitRecovery = true;
    try {
      this.providerCircuits.resetAll(now);
    } finally {
      this.suppressProviderCircuitRecovery = false;
    }
    // Clear the maps again after resetAll because provider recovery may derive
    // temporary actor entries in future breaker implementations.
    this.actorQuarantine.clear();
    this.zeroStepReleaseState.clear();
    this.actorLastResumed.clear();
    this.eagerLeaseExpiryEpochByActor.clear();
    this.resumeGeneration += 1;
  }

  /**
   * Release per-actor in-memory scheduler & budget ledger state when an actor is
   * permanently deleted (e.g. by RetentionGc). Never touches actors with an active
   * or recovering turn.
   */
  forgetActor(actorId: string): boolean {
    if (this.activeTurns.has(actorId) || this.recoveringTurns.has(actorId)) return false;
    const removedResumed = this.actorLastResumed.delete(actorId);
    const removedQuarantine = this.actorQuarantine.delete(actorId);
    const removedZeroStep = this.clearZeroStepReleaseState(actorId);
    const removedAffected = this.providerCircuits.clearAffectedActor(actorId);
    const removedLedger = this.ledger.deleteActor(actorId);
    return removedResumed || removedQuarantine || removedZeroStep || removedAffected || removedLedger;
  }

  getTrackedActorResumeCount(): number {
    return this.actorLastResumed.size;
  }

  wasActorResumedSince(actorId: string, sinceGen: number): boolean {
    const rec = this.actorLastResumed.get(actorId);
    return Boolean(rec && rec.gen > sinceGen);
  }

  wasActorResumedSinceTs(actorId: string, sinceTs: number): boolean {
    const rec = this.actorLastResumed.get(actorId);
    return Boolean(rec && rec.ts >= sinceTs);
  }

  clearQuarantine(actorId: string): boolean {
    const clearedQuarantine = this.actorQuarantine.delete(actorId);
    const clearedAffected = this.providerCircuits.clearAffectedActor(actorId);
    return clearedQuarantine || clearedAffected;
  }

  isProviderCircuitAffectedActor(actorId: string): boolean {
    if (this.providerCircuits.isActorAffected(actorId)) return true;
    const q = this.actorQuarantine.get(actorId);
    return Boolean(q && (q.reason === 'awaiting_master_recovery_resume' || isProviderCircuitBreakerReason(q.reason)));
  }

  isProviderCircuitOpen(now: number = Date.now(), provider?: string): boolean {
    return this.providerCircuits.isOpen(now, provider);
  }

  getProviderCircuitStatus(provider: string = DEFAULT_PROVIDER_CIRCUIT_KEY, now: number = Date.now()): ProviderCircuitSnapshot {
    return this.providerCircuits.getSnapshot(provider, now);
  }

  listProviderCircuits(now: number = Date.now()): ProviderCircuitSnapshot[] {
    return this.providerCircuits.listSnapshots(now);
  }

  /**
   * Reset a provider circuit to `closed`.
   * - If `provider` is explicitly specified, resets ONLY that provider.
   * - Else if `excludeActorId` is specified, resolves that actor's provider and resets ONLY that provider.
   * - Else resets all provider circuits.
   */
  resetProviderCircuit(excludeActorId?: string, provider?: string): void {
    const now = Date.now();
    if (provider !== undefined) {
      this.providerCircuits.resetProvider(provider, now, excludeActorId);
      return;
    }
    if (excludeActorId !== undefined) {
      const targetProvider = this.resolveActorProviderKey(excludeActorId);
      this.providerCircuits.resetProvider(targetProvider, now, excludeActorId);
      return;
    }
    this.providerCircuits.resetAll(now);
  }

  /**
   * Post-commit turn outcome hook driving `half_open` single-probe settlement:
   * - `completed` (strictly from committed `boundary.commit`): closes `half_open` probe -> `closed`
   *   ONLY when full probe identity `(actorId, turnId, leaseEpoch)` matches.
   * - `released` / `interrupted`: NEVER closes `half_open` and NEVER trips/re-opens; releases the
   *   fenced probe slot cleanly (e.g. inbox_empty, all_cooldown, budget_exceeded, user_abort).
   * - `failed`: if `reason` is an upstream provider outage AND full probe identity matches the
   *   active `half_open` probe, immediately re-opens that provider's circuit with capped exponential
   *   backoff; otherwise releases the probe slot without tripping.
   */
  recordProviderTurnOutcome(
    actorId: string,
    outcome: 'completed' | 'released' | 'interrupted' | 'failed',
    now: number = Date.now(),
    opts?: { turnId?: string; leaseEpoch?: number; reason?: string; provider?: string },
  ): void {
    const providerKey = this.resolveActorProviderKey(
      actorId,
      opts?.provider?.trim() ? opts.provider : this.activeTurns.get(actorId)?.providerKey,
    );
    const probe: ProviderCircuitProbeIdentity | undefined =
      opts?.turnId !== undefined && opts?.leaseEpoch !== undefined
        ? { actorId, turnId: opts.turnId, leaseEpoch: opts.leaseEpoch }
        : undefined;

    if (outcome === 'completed') {
      if (probe) {
        this.providerCircuits.recordSuccess(providerKey, now, probe);
      }
      return;
    }
    if (outcome === 'released' || outcome === 'interrupted') {
      this.providerCircuits.releaseProbe(providerKey, actorId, opts?.turnId, opts?.leaseEpoch);
      return;
    }
    // outcome === 'failed'
    const reason = opts?.reason ?? '';
    const isProviderFailure =
      reason.length > 0 && !isLocalNonProviderFailureReason(reason) && isProviderCircuitBreakerReason(reason);
    if (isProviderFailure && probe) {
      const actorResumeGen = this.actorLastResumed.get(actorId)?.gen ?? 0;
      const res = this.providerCircuits.recordFailure(providerKey, actorId, reason, actorResumeGen, now, {
        probe,
        halfOpenProbeOnly: true,
      });
      if (res.tripped) return;
    }
    this.providerCircuits.releaseProbe(providerKey, actorId, opts?.turnId, opts?.leaseEpoch);
  }
  haltEngine(input: EngineHaltInput, tx?: GroupCommitTx): EngineHaltResult {
    return this.engineHealth.haltEngine(input, tx);
  }
  getEngineStatus(engine: string): EngineHealthRecord { return this.engineHealth.getStatus(engine); }
  listEngineHealth(): EngineHealthRecord[] { return this.engineHealth.listAll(); }
  resetEngine(engine: string, now: number = Date.now(), tx?: GroupCommitTx): EngineResetResult {
    return this.engineHealth.resetEngine(engine, now, tx);
  }

  /** Return all active turns whose actor is bound to the given engine (optionally excluding the tripping actor). */
  getActiveTurnsForEngine(rawEngine: string, excludeActorId?: string): ActiveTurn[] {
    const targetEngine = normalizeEngineId(rawEngine);
    if (!targetEngine) return [];
    const matches: ActiveTurn[] = [];
    for (const [actorId, turn] of this.activeTurns) {
      if (excludeActorId && actorId === excludeActorId) continue;
      const row = this.stmtActorStatus.get(actorId) as { id: string; kind: string; status: string; model: string | null } | undefined;
      if (!row) continue;
      const actorEngine = turn.providerKey
        ? normalizeProviderCircuitKey(turn.providerKey)
        : this.resolveActorRowProviderKey(row);
      if (areEngineKeysEquivalent(actorEngine, targetEngine)) {
        matches.push(turn);
      }
    }
    return matches;
  }

  onWakeup(listener: WakeupListener): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  onTurnReleased(listener: (actorId: string, now: number) => void): () => void {
    this.turnReleaseListeners.add(listener);
    return () => { this.turnReleaseListeners.delete(listener); };
  }

  private emitTurnReleased(actorId: string, now: number): void {
    for (const listener of this.turnReleaseListeners) {
      try { listener(actorId, now); } catch { /* isolate listener errors */ }
    }
  }

  private clearDrainingExpiryTimer(): void {
    if (this.drainingExpiryTimer !== null) {
      clearTimeout(this.drainingExpiryTimer);
      this.drainingExpiryTimer = null;
    }
  }

  private scheduleDrainingExpiryTimer(delayMs: number): void {
    this.clearDrainingExpiryTimer();
    const safeDelay = Math.max(1, Math.min(Math.floor(delayMs), 2_147_483_647));
    this.drainingExpiryTimer = setTimeout(() => {
      this.drainingExpiryTimer = null;
      const fireNow = Date.now();
      if (this.isDraining(fireNow) && this.drainingUntil !== null) {
        this.scheduleDrainingExpiryTimer(this.drainingUntil - fireNow);
      }
    }, safeDelay);
    this.drainingExpiryTimer.unref();
  }

  private logDrainingExpired(now: number, drainingUntil: number): void {
    try {
      this.logStream.write(
        `${JSON.stringify({ event: 'kernel.scheduler.draining_expired', drainingUntil, expiredAt: now, ts: now })}\n`,
      );
    } catch {
      // Never allow log stream errors to disrupt scheduler recovery
    }
  }

  private wakePendingActorsAfterUndrain(now: number): void {
    try {
      const rows = this.stmtPendingActorsForUndrain.all(now, now - this.getSoonWakeupMs()) as Array<{ id: string }>;
      for (const row of rows) {
        this.notifyExternalWakeup(row.id, { reason: 'capacity_recovered', now });
      }
    } catch {
      // Best-effort wakeup after undrain/lease expiry; ignore on closed/minimal DB
    }
  }

  /** Only ordinary turns compete for workspace slots. Undrain still wakes both kinds. */
  private wakePendingActorsAfterCapacityRelease(now: number, releasedActorIds: ReadonlySet<string>): void {
    try {
      const nonRootReleasedIds = new Set<string>();
      for (const actorId of releasedActorIds) {
        if (this.readActorStatus(actorId)?.kind !== 'root') nonRootReleasedIds.add(actorId);
      }
      if (nonRootReleasedIds.size === 0) return;
      const rows = this.stmtPendingActorsForUndrain.all(now, now - this.getSoonWakeupMs()) as Array<{ id: string; kind: string }>;
      for (const row of rows) {
        if (nonRootReleasedIds.has(row.id) || row.kind === 'root') continue;
        this.notifyExternalWakeup(row.id, { reason: 'capacity_recovered', now });
      }
    } catch {
      // Best-effort wakeup after a release; ignore on closed/minimal DB.
    }
  }

  /**
   * Coalesce the global capacity probe for all release hooks in one commit.
   * GroupCommitQueue runs post-commit hooks synchronously, so a microtask sees
   * the complete hook batch while preserving the existing immediate wakeup
   * behavior for the released actor itself.
   */
  private queueCapacityReleaseSweep(now: number, releasedActorId: string): void {
    this.pendingCapacityReleaseActors.add(releasedActorId);
    this.pendingCapacityReleaseNow = Math.max(this.pendingCapacityReleaseNow, now);
    if (this.capacityReleaseSweepQueued) return;
    this.capacityReleaseSweepQueued = true;
    queueMicrotask(() => {
      this.capacityReleaseSweepQueued = false;
      const actorIds = new Set(this.pendingCapacityReleaseActors);
      const sweepNow = this.pendingCapacityReleaseNow || Date.now();
      this.pendingCapacityReleaseActors.clear();
      this.pendingCapacityReleaseNow = 0;
      this.wakePendingActorsAfterCapacityRelease(sweepNow, actorIds);
    });
  }

  private hasUpdateDrainHandoff(actorId: string, now: number): boolean {
    try {
      const row = this.stmtUpdateDrainHandoff.get(actorId, now, now - this.getSoonWakeupMs()) as { ok?: number } | undefined;
      return row?.ok === 1;
    } catch {
      // Minimal/legacy databases retain the conservative drain behavior.
      return false;
    }
  }

  private resolveWorkspaceMaxConcurrency(): number | null {
    const policyLimit = this.customGetPolicy?.()?.runnerMaxConcurrency;
    if (typeof policyLimit === 'number' && Number.isFinite(policyLimit) && policyLimit > 0) {
      return Math.max(1, Math.floor(policyLimit));
    }
    const settings = this.customGetSettings?.() ?? this.readRuntimeSettingsCached();
    const settingsLimit = settings?.maxConcurrent;
    if (typeof settingsLimit === 'number' && Number.isFinite(settingsLimit) && settingsLimit > 0) {
      return Math.max(1, Math.floor(settingsLimit));
    }
    return null;
  }

  /** Workspace-wide admission limit used by both turn admission and runner.hello. */
  getWorkspaceMaxConcurrency(): number | null {
    return this.resolveWorkspaceMaxConcurrency();
  }

  private isWorkspaceAtCapacity(now: number): boolean {
    const limit = this.resolveWorkspaceMaxConcurrency();
    if (limit === null) return false;
    const activeActors = new Set<string>();
    for (const turns of [this.activeTurns, this.recoveringTurns]) {
      for (const [id, turn] of turns) {
        if (!turn.isRoot && !this.isTurnLeaseExpired(turn, now)) activeActors.add(id);
      }
    }
    return activeActors.size >= limit;
  }

  // The server assigns a fresh ID to each connection, even for the same runner.
  beginRunnerDrain(connId: string): void {
    this.drainingRunners.add(connId);
  }

  consumeRunnerDrainOnDisconnect(connId: string): boolean {
    return this.drainingRunners.delete(connId);
  }

  isDraining(now: number = Date.now()): boolean {
    if (!this.draining) return false;
    if (this.drainingUntil !== null && now >= this.drainingUntil) {
      const expiredUntil = this.drainingUntil;
      this.draining = false;
      this.drainingUntil = null;
      this.drainingReason = null;
      this.clearDrainingExpiryTimer();
      this.logDrainingExpired(now, expiredUntil);
      this.wakePendingActorsAfterUndrain(now);
      return false;
    }
    return true;
  }

  /**
   * Return whether the scheduler drain blocks a specific actor. During an
   * update drain, a durable worker/command -> root/project handoff is allowed
   * to settle, matching tryAcquireTurn's actor-scoped admission check. Other
   * scheduler drains remain global holds.
   */
  isDrainingForActor(actorId: string, now: number = Date.now()): boolean {
    if (!this.isDraining(now)) return false;
    if (this.drainingReason?.startsWith('update_') && this.hasUpdateDrainHandoff(actorId, now)) return false;
    return true;
  }

  setDraining(draining: boolean, opts?: SetDrainingOptions): SetDrainingResult {
    const hasCustomNow = typeof opts?.now === 'number' && Number.isFinite(opts.now);
    const now = hasCustomNow ? opts.now! : Date.now();
    if (!draining) {
      const wasDraining = this.isDraining(now);
      this.draining = false;
      this.drainingUntil = null;
      this.drainingReason = null;
      this.clearDrainingExpiryTimer();
      if (wasDraining) {
        this.wakePendingActorsAfterUndrain(now);
      }
      return {
        draining: false,
        drainingUntil: null,
        activeTurns: this.activeTurns.size,
        activeTurnActors: [...this.activeTurns.keys()],
      };
    }
    const rawTtl = opts?.ttlMs;
    const ttlMs =
      typeof rawTtl === 'number' && Number.isFinite(rawTtl) && rawTtl > 0
        ? Math.min(Math.max(1, Math.floor(rawTtl)), this.maxDrainingTtlMs)
        : this.defaultDrainingTtlMs;
    this.draining = true;
    if (opts && Object.hasOwn(opts, 'reason')) {
      const reason = typeof opts.reason === 'string' ? opts.reason.trim().toLowerCase() : '';
      this.drainingReason = reason || null;
    }
    this.drainingUntil = now + ttlMs;
    if (!hasCustomNow) {
      this.scheduleDrainingExpiryTimer(ttlMs);
    } else {
      this.clearDrainingExpiryTimer();
    }
    return {
      draining: true,
      drainingUntil: this.drainingUntil,
      activeTurns: this.activeTurns.size,
      activeTurnActors: [...this.activeTurns.keys()],
    };
  }

  private resolveTurnLeaseTtlMs(rawTtlMs?: number): number {
    if (typeof rawTtlMs === 'number' && Number.isFinite(rawTtlMs) && rawTtlMs > 0) {
      return Math.min(Math.max(1, Math.floor(rawTtlMs)), this.maxTurnLeaseTtlMs);
    }
    return this.defaultTurnLeaseTtlMs;
  }

  private observeLeaseClock(turn: ActiveTurn, wallNow: number): void {
    const monotonicNow = this.leaseClock.monotonicNow();
    const previousWall = turn.leaseClockWallAt;
    const previousMonotonic = turn.leaseClockMonotonicAt;
    turn.leaseClockWallAt = wallNow;
    turn.leaseClockMonotonicAt = monotonicNow;
    if (previousWall === undefined || previousMonotonic === undefined) return;
    const wallDelta = wallNow - previousWall;
    const monotonicDelta = Math.max(0, monotonicNow - previousMonotonic);
    if (
      wallDelta <= LEASE_SLEEP_JUMP_DETECTION_THRESHOLD_MS ||
      wallDelta <= monotonicDelta + LEASE_SLEEP_JUMP_DETECTION_THRESHOLD_MS
    ) return;

    // Wall time includes time spent suspended while the monotonic process clock
    // may barely advance. Shift the deadline by the apparent suspend interval,
    // and retain at least one runner heartbeat interval for the first wake tick.
    const sleepGap = wallDelta - monotonicDelta;
    const wakeGraceMs = Math.max(1, Math.min(3 * 60_000, Math.floor(turn.leaseTtlMs / 3)));
    turn.expiresAt = Math.max(turn.expiresAt + sleepGap, wallNow + wakeGraceMs);
  }

  isTurnLeaseExpired(turn: ActiveTurn, now?: number): boolean {
    const wallNow = now ?? this.leaseClock.wallNow();
    const sampledWallNow = this.leaseClock.wallNow();
    const syntheticNow = now !== undefined &&
      Math.abs(now - sampledWallNow) > LEASE_SLEEP_JUMP_DETECTION_THRESHOLD_MS * 2;
    if (!syntheticNow) this.observeLeaseClock(turn, wallNow);
    return wallNow >= turn.expiresAt;
  }

  private clearTurnLeaseExpiryTimer(): void {
    if (this.turnLeaseExpiryTimer !== null) {
      clearTimeout(this.turnLeaseExpiryTimer);
      this.turnLeaseExpiryTimer = null;
    }
  }

  private scheduleNextLeaseExpiryTimer(): void {
    if (!this.onTurnLeaseExpired) return;
    let earliestExpiresAt = Number.POSITIVE_INFINITY;
    for (const [actorId, turn] of this.activeTurns) {
      if (this.recoveringTurns.has(actorId)) continue;
      if (turn.expiresAt < earliestExpiresAt) {
        earliestExpiresAt = turn.expiresAt;
      }
    }
    if (!Number.isFinite(earliestExpiresAt)) {
      this.clearTurnLeaseExpiryTimer();
      return;
    }
    const delayMs = Math.max(1, Math.min(Math.floor(earliestExpiresAt - this.leaseClock.wallNow()), 2_147_483_647));
    this.clearTurnLeaseExpiryTimer();
    this.turnLeaseExpiryTimer = setTimeout(() => {
      this.turnLeaseExpiryTimer = null;
      const fireNow = this.leaseClock.wallNow();
      const expired = this.listExpiredActiveTurns();
      if (expired.length > 0) {
        try {
          this.onTurnLeaseExpired?.(expired, fireNow);
        } catch {
          // Never allow lease-expiry callback errors to crash scheduler timer
        }
      }
      this.scheduleNextLeaseExpiryTimer();
    }, delayMs);
    this.turnLeaseExpiryTimer.unref();
  }

  private logTurnLeaseExpired(turn: ActiveTurn, now: number, source: 'reaper' | 'acquire_supersede'): void {
    try {
      this.logStream.write(
        `${JSON.stringify({
          event: 'kernel.scheduler.turn_lease_expired',
          source,
          actorId: turn.actorId,
          turnId: turn.turnId,
          leaseEpoch: turn.leaseEpoch,
          ownerConnId: turn.ownerConnId,
          startedAt: turn.startedAt,
          lastHeartbeatAt: turn.lastHeartbeatAt,
          leaseTtlMs: turn.leaseTtlMs,
          expiresAt: turn.expiresAt,
          expiredAt: now,
          idleMs: Math.max(0, now - turn.lastHeartbeatAt),
          ageMs: Math.max(0, now - turn.startedAt),
          ts: now,
        })}\n`,
      );
    } catch {
      // Never allow log stream errors to disrupt scheduler recovery
    }
  }

  listExpiredActiveTurns(now?: number): ActiveTurn[] {
    const wallNow = now ?? this.leaseClock.wallNow();
    const expired: ActiveTurn[] = [];
    for (const [actorId, turn] of this.activeTurns) {
      if (this.recoveringTurns.has(actorId)) continue;
      if (this.isTurnLeaseExpired(turn, now === undefined ? undefined : wallNow)) {
        expired.push(turn);
      }
    }
    return expired;
  }

  /**
   * Explicitly renew an active turn lease.
   * Strictly fenced by `(actorId, turnId, leaseEpoch)` (and optional `ownerConnId`) and refuses
   * to resurrect an already-expired or recovering lease.
   */
  heartbeatTurn(
    actorId: string,
    turnId: string,
    leaseEpoch: number,
    opts?: HeartbeatTurnOptions,
  ): HeartbeatTurnResult {
    const usesSyntheticNow = opts?.now !== undefined;
    const now = opts?.now ?? this.leaseClock.wallNow();
    if (!isValidExecutionIdentity(turnId, leaseEpoch)) {
      return { ok: false, reason: 'invalid_identity', actorId };
    }
    const existing = this.activeTurns.get(actorId);
    if (!existing) {
      return { ok: false, reason: 'not_active', actorId };
    }
    if (
      existing.turnId !== turnId ||
      existing.leaseEpoch !== leaseEpoch ||
      (opts?.ownerConnId !== undefined && existing.ownerConnId !== opts.ownerConnId &&
        !(existing.gatewayDisconnected && existing.remoteNodeId && existing.remoteNodeId === opts.remoteNodeId))
    ) {
      return {
        ok: false,
        reason: 'not_owned',
        actorId,
        activeTurnId: existing.turnId,
        activeLeaseEpoch: existing.leaseEpoch,
      };
    }
    if (
      this.recoveringTurns.has(actorId) ||
      this.isTurnLeaseExpired(existing, usesSyntheticNow ? now : undefined)
    ) {
      return { ok: false, reason: 'lease_expired', actorId, expiredAt: existing.expiresAt };
    }
    const attemptRow = this.stmtTurnAttemptStatus.get(actorId, turnId, leaseEpoch) as
      | { status: string }
      | undefined;
    if (existing.gatewayDisconnected && !attemptRow) return { ok: false, reason: 'not_active', actorId };
    if (attemptRow && attemptRow.status !== 'running') {
      // Do NOT delete `this.activeTurns` here (F3): an in-flight `turn.heartbeat` arriving
      // right after `actor.interrupt(cancelPending)` settled `turn_attempts` must refuse renewal
      // while leaving `activeTurns` intact so the upcoming `turn.release` persists `stoppedApiHistory`
      // and fires post-release notifications cleanly.
      return { ok: false, reason: 'attempt_terminal', actorId, status: attemptRow.status };
    }
    const effectiveTtlMs = opts?.ttlMs !== undefined ? this.resolveTurnLeaseTtlMs(opts.ttlMs) : existing.leaseTtlMs;
    const progressObserved = opts?.progressObserved !== false;
    const progressAnchor = existing.lastProgressAt ?? existing.startedAt;
    if (existing.gatewayDisconnected && opts?.ownerConnId) {
      existing.ownerConnId = opts.ownerConnId;
      delete existing.gatewayDisconnected;
    }
    if (progressObserved) {
      existing.lastProgressAt = now;
      existing.lastHeartbeatAt = now;
      existing.leaseTtlMs = effectiveTtlMs;
      existing.expiresAt = now + effectiveTtlMs;
    } else {
      // Bare transport keepalive (e.g. remote node WS ping): never reset `lastHeartbeatAt`
      // so `idleMs` reflects true execution silence, and refuse renewal past the no-progress cap.
      const noProgressDeadline = progressAnchor + this.remoteNoProgressLeaseCapMs;
      if (now >= noProgressDeadline) {
        return { ok: false, reason: 'lease_expired', actorId, expiredAt: noProgressDeadline };
      }
      existing.leaseTtlMs = effectiveTtlMs;
      existing.expiresAt = Math.min(now + effectiveTtlMs, noProgressDeadline);
    }
    this.totalTurnHeartbeats += 1;
    this.scheduleNextLeaseExpiryTimer();
    return {
      ok: true,
      actorId,
      turnId: existing.turnId,
      leaseEpoch: existing.leaseEpoch,
      lastHeartbeatAt: existing.lastHeartbeatAt,
      leaseTtlMs: existing.leaseTtlMs,
      leaseExpiresAt: existing.expiresAt,
    };
  }

  /**
   * Read-only liveness check for `turn.verify_authority`: returns true ONLY when
   * `(actorId, turnId, leaseEpoch)` is the current active turn in memory, is NOT
   * undergoing disconnect/expiry recovery, and has NOT expired.
   */
  hasLiveTurnLease(
    actorId: string,
    turnId: string,
    leaseEpoch: number,
    now: number = Date.now(),
  ): boolean {
    const existing = this.activeTurns.get(actorId);
    if (!existing) return false;
    if (existing.turnId !== turnId || existing.leaseEpoch !== leaseEpoch) return false;
    if (this.recoveringTurns.has(actorId) || this.isTurnLeaseExpired(existing, now)) return false;
    return true;
  }

  /**
   * Implicit liveness renewal for a specific actor's active turn when genuine actor-scoped
   * traffic (`live.publish`, `boundary.commit`, `compact.commit`, `budget.reserve`) arrives
   * from its owning connection prior to lease expiry.
   */
  touchActiveTurn(
    actorId: string,
    ownerConnId: string,
    now: number = Date.now(),
    identity?: { turnId?: string; leaseEpoch?: number },
  ): boolean {
    const existing = this.activeTurns.get(actorId);
    if (!existing || existing.ownerConnId !== ownerConnId) return false;
    if (this.recoveringTurns.has(actorId) || this.isTurnLeaseExpired(existing, now)) return false;
    if (identity?.turnId !== undefined && existing.turnId !== identity.turnId) return false;
    if (identity?.leaseEpoch !== undefined && existing.leaseEpoch !== identity.leaseEpoch) return false;
    existing.lastHeartbeatAt = now;
    existing.expiresAt = now + existing.leaseTtlMs;
    this.scheduleNextLeaseExpiryTimer();
    return true;
  }

  /**
   * Single-actor single-active-turn mutex with monotonic `leaseEpoch` fencing,
   * renewable lease TTL expiry, hard actor status, quarantine, and global provider
   * circuit-breaker enforcement.
   * Re-acquiring the same `turnId` (e.g. on reconnect) or superseding an expired lease mints
   * a strictly higher `leaseEpoch`, fencing out the previous executor's stale epoch and connection.
   */
  tryAcquireTurn(
    actorId: string,
    turnId: string,
    ownerConnId: string,
    now: number = Date.now(),
    opts?: AcquireTurnOptions,
  ): AcquireTurnResult {
    // R3-P1-9: Reject blank/whitespace turnId using canonical identity validator before any state mutation.
    if (!isValidTurnId(turnId)) {
      return { ok: false, reason: 'invalid_turn_id', actorId };
    }
    const recovering = this.recoveringTurns.get(actorId);
    if (recovering) {
      this.totalContended += 1;
      return { ok: false, reason: 'actor_busy', actorId, activeTurnId: recovering.turnId };
    }
    // Rejected acquires have no transaction callbacks. Keep expired leases visible
    // to the recovery timer until a replacement can actually take ownership.
    const previous = this.activeTurns.get(actorId);
    const expired = previous && this.isTurnLeaseExpired(previous, now) ? previous : undefined;
    const existing = expired ? undefined : previous;
    const updateDrainHandoff =
      this.drainingReason?.startsWith('update_') === true && this.hasUpdateDrainHandoff(actorId, now);
    if (
      this.drainingRunners.has(ownerConnId) ||
      (this.isDraining(now) && existing?.turnId !== turnId && !updateDrainHandoff)
    ) {
      return { ok: false, reason: 'scheduler_draining', actorId };
    }
    const isSameTurnReacquire = Boolean(existing && existing.turnId === turnId);
    const actor = this.readActorStatus(actorId);
    if (!actor) return { ok: false, reason: 'actor_not_found', actorId };
    const isRoot = actor.kind === 'root';
    if (!isSameTurnReacquire && !isRoot && this.isWorkspaceAtCapacity(now)) {
      // Keep the public rejection shape stable. A capacity rejection is a
      // transient scheduler hold and does not engage the durable drain latch.
      return { ok: false, reason: 'scheduler_draining', actorId };
    }
    const expectedProbe: ProviderCircuitProbeIdentity | undefined =
      isSameTurnReacquire && existing?.isCircuitProbe
        ? { actorId, turnId: existing.turnId, leaseEpoch: existing.leaseEpoch }
        : undefined;
    const pinnedProviderKey = isSameTurnReacquire ? existing?.providerKey : undefined;
    const blocked = this.checkActorSchedulable(
      actorId, now, expired?.isCircuitProbe ? expired : expectedProbe, pinnedProviderKey,
    );
    if (blocked) return blocked;

    if (existing && existing.turnId !== turnId) {
      this.totalContended += 1;
      return { ok: false, reason: 'actor_busy', actorId, activeTurnId: existing.turnId };
    }
    if (expired) {
      if (expired.isCircuitProbe && expired.providerKey) {
        this.providerCircuits.releaseProbe(expired.providerKey, actorId, expired.turnId, expired.leaseEpoch);
      }
      if (!opts?.deferLeaseExpiryCommit) {
        this.totalLeaseExpirations += 1;
        this.logTurnLeaseExpired(expired, now, 'acquire_supersede');
      }
    }
    this.leaseEpochSeq += 1;
    const leaseEpoch = this.leaseEpochSeq;
    const attemptId = `att:${actorId}:${turnId}:e${leaseEpoch}`;
    const providerKey = pinnedProviderKey ?? this.resolveActorRowProviderKey(actor);
    const isCircuitProbe = this.providerCircuits.claimProbe(
      providerKey,
      actorId,
      turnId,
      leaseEpoch,
      now,
      expectedProbe,
    );
    const leaseTtlMs = this.resolveTurnLeaseTtlMs(opts?.leaseTtlMs);
    const leaseExpiresAt = now + leaseTtlMs;
    const leaseClockWallAt = this.leaseClock.wallNow();
    const leaseClockMonotonicAt = this.leaseClock.monotonicNow();
    this.activeTurns.set(actorId, {
      actorId,
      isRoot,
      turnId,
      leaseEpoch,
      attemptId,
      ownerConnId,
      ...(opts?.remoteNodeId ? { remoteNodeId: opts.remoteNodeId } : {}),
      startedAt: now,
      lastHeartbeatAt: now,
      lastProgressAt: now,
      leaseTtlMs,
      expiresAt: leaseExpiresAt,
      leaseClockWallAt,
      leaseClockMonotonicAt,
      providerKey,
      isCircuitProbe,
    });
    if (expired && !opts?.deferLeaseExpiryCommit) {
      this.eagerLeaseExpiryEpochByActor.set(actorId, leaseEpoch);
    } else {
      this.eagerLeaseExpiryEpochByActor.delete(actorId);
    }
    this.totalAcquires += 1;
    this.scheduleNextLeaseExpiryTimer();
    return { ok: true, actorId, turnId, leaseEpoch, attemptId, leaseTtlMs, leaseExpiresAt };
  }

  private canReconnectRemoteTurn(turn: ActiveTurn): boolean {
    if (!turn.remoteNodeId || this.recoveringTurns.has(turn.actorId)) return false;
    try {
      return this.stmtTurnAttemptStatus.get(turn.actorId, turn.turnId, turn.leaseEpoch)?.status === 'running';
    } catch (err) {
      // A read error must neither kill a remote turn nor skip other actors'
      // disconnect recovery. Rebinding still checks the durable attempt.
      this.logDisconnectCleanupError('canReconnectRemoteTurn', turn.actorId, err);
      return true;
    }
  }

  /** Mark disconnected runners recovering and bound the grace for remote executors. */
  markOwnedTurnsRecovering(
    ownerConnId: string,
    excludeActors?: ReadonlySet<string>,
  ): ActiveTurn[] {
    const matched: ActiveTurn[] = [];
    const now = Date.now();
    let detached = false;
    for (const [actorId, turn] of this.activeTurns) {
      if (turn.ownerConnId !== ownerConnId) continue;
      if (excludeActors?.has(actorId)) continue;
      // Only the proxy disconnected. Keep the remote executor's epoch fenced
      // until a matching heartbeat rebinds it or the normal lease reaper wins.
      if (this.canReconnectRemoteTurn(turn)) {
        turn.gatewayDisconnected = true;
        turn.expiresAt = Math.min(turn.expiresAt, now + DEFAULT_WAITING_NODE_GRACE_MS);
        detached = true;
        continue;
      }
      this.recoveringTurns.set(actorId, turn);
      matched.push(turn);
    }
    if (detached || matched.length > 0) this.scheduleNextLeaseExpiryTimer();
    return matched;
  }

  /**
   * Mark a single active turn as recovering if still owned by `ownerConnId`.
   */
  markTurnRecoveringIfOwned(actorId: string, ownerConnId: string): ActiveTurn | undefined {
    const turn = this.activeTurns.get(actorId);
    if (!turn || turn.ownerConnId !== ownerConnId) return undefined;
    this.recoveringTurns.set(actorId, turn);
    this.scheduleNextLeaseExpiryTimer();
    return turn;
  }

  /**
   * Mark an active turn as recovering if it still matches `(turnId, leaseEpoch)` and its lease has expired.
   */
  markTurnRecoveringIfExpired(
    actorId: string,
    turnId: string,
    leaseEpoch: number,
    now: number = Date.now(),
  ): ActiveTurn | undefined {
    if (this.recoveringTurns.has(actorId)) return undefined;
    const turn = this.activeTurns.get(actorId);
    if (!turn || turn.turnId !== turnId || turn.leaseEpoch !== leaseEpoch) return undefined;
    if (!this.isTurnLeaseExpired(turn, now)) return undefined;
    this.recoveringTurns.set(actorId, turn);
    this.scheduleNextLeaseExpiryTimer();
    return turn;
  }

  /**
   * Atomically detach an expired active turn for serialized lease-expiry recovery inside a GroupCommit tx.
   */
  detachTurnForLeaseExpiry(
    actorId: string,
    turnId: string,
    leaseEpoch: number,
    now: number = Date.now(),
  ): ActiveTurn | undefined {
    const existing = this.activeTurns.get(actorId);
    if (
      !existing ||
      existing.turnId !== turnId ||
      existing.leaseEpoch !== leaseEpoch ||
      !this.isTurnLeaseExpired(existing, now)
    ) {
      return undefined;
    }
    this.activeTurns.delete(actorId);
    this.eagerLeaseExpiryEpochByActor.delete(actorId);
    if (existing.isCircuitProbe && existing.providerKey) {
      this.providerCircuits.releaseProbe(existing.providerKey, actorId, existing.turnId, existing.leaseEpoch);
    }
    this.recoveringTurns.set(actorId, existing);
    this.scheduleNextLeaseExpiryTimer();
    return existing;
  }

  /**
   * Record post-commit metrics and structured log after a `turn.acquire` transaction
   * with `deferLeaseExpiryCommit: true` commits and supersedes an expired prior lease.
   */
  recordSupersededLeaseExpiry(expiredTurn: ActiveTurn, now: number = Date.now()): void {
    this.totalLeaseExpirations += 1;
    this.logTurnLeaseExpired(expiredTurn, now, 'acquire_supersede');
  }

  /**
   * Clear `recovering` state post-commit once durable lease-expiry recovery has committed.
   */
  finishLeaseExpiryRecovery(
    actorId: string,
    expectedLeaseEpoch: number,
    detachedTurn?: ActiveTurn,
    now: number = Date.now(),
  ): void {
    const rec = this.recoveringTurns.get(actorId);
    if (rec && rec.leaseEpoch === expectedLeaseEpoch) {
      this.recoveringTurns.delete(actorId);
      if (detachedTurn) {
        this.totalLeaseExpirations += 1;
        this.logTurnLeaseExpired(detachedTurn, now, 'reaper');
      }
      this.scheduleNextLeaseExpiryTimer();
    }
  }

  /**
   * Return an already-recovering turn snapshot if owned by `ownerConnId`.
   * Used when a deferred actor's turn was frozen on disconnect before an in-flight boundary finished.
   */
  getRecoveringTurnIfOwned(actorId: string, ownerConnId: string): ActiveTurn | undefined {
    const turn = this.recoveringTurns.get(actorId);
    if (!turn || turn.ownerConnId !== ownerConnId) return undefined;
    return turn;
  }

  /**
   * Atomically detach an active turn for serialized disconnect recovery inside a GroupCommit tx.
   * Caller MUST register `restoreTurnAfterRecoveryRollback(turn)` on `tx.onRollback` and
   * `finishDisconnectRecovery(actorId, turn.leaseEpoch)` on `tx.onCommit`.
   */
  detachTurnForDisconnectRecovery(
    actorId: string,
    ownerConnId: string,
    expectedLeaseEpoch: number,
  ): ActiveTurn | undefined {
    const existing = this.activeTurns.get(actorId);
    if (
      !existing ||
      existing.ownerConnId !== ownerConnId ||
      existing.leaseEpoch !== expectedLeaseEpoch
    ) {
      return undefined;
    }
    this.activeTurns.delete(actorId);
    this.eagerLeaseExpiryEpochByActor.delete(actorId);
    if (existing.isCircuitProbe && existing.providerKey) {
      this.providerCircuits.releaseProbe(existing.providerKey, actorId, existing.turnId, existing.leaseEpoch);
    }
    this.recoveringTurns.set(actorId, existing);
    this.scheduleNextLeaseExpiryTimer();
    return existing;
  }

  /**
   * Roll back an uncommitted disconnect-recovery detach when the enclosing SQLite transaction
   * fails (e.g. SQLITE_BUSY), preserving the lease in `recovering` state so automatic retry can
   * recover it without letting a new acquire supersede the crashed attempt for free.
   */
  restoreTurnAfterRecoveryRollback(turn: ActiveTurn): void {
    if (!this.activeTurns.has(turn.actorId)) {
      this.activeTurns.set(turn.actorId, turn);
    }
    if (turn.isCircuitProbe && turn.providerKey) {
      this.providerCircuits.claimProbe(
        turn.providerKey,
        turn.actorId,
        turn.turnId,
        turn.leaseEpoch,
        turn.startedAt,
      );
    }
    this.recoveringTurns.set(turn.actorId, turn);
    this.scheduleNextLeaseExpiryTimer();
  }

  /**
   * Clear `recovering` state post-commit once durable disconnect recovery has committed.
   */
  finishDisconnectRecovery(actorId: string, expectedLeaseEpoch: number): void {
    const rec = this.recoveringTurns.get(actorId);
    if (rec && rec.leaseEpoch === expectedLeaseEpoch) {
      this.recoveringTurns.delete(actorId);
      this.totalDisconnectCleanups += 1;
      this.scheduleNextLeaseExpiryTimer();
    }
  }

  isActorRecovering(actorId: string): boolean {
    return this.recoveringTurns.has(actorId);
  }

  /**
   * Roll back an uncommitted in-memory acquire when its enclosing SQLite transaction fails.
   * Restores the exact prior owner (if any) — including an already-expired prior turn lease,
   * because SQLite still holds that turn running and its owner connection may still hold
   * budget reservations; keeping it in `activeTurns` preserves Pass-2 retry cleanup and
   * ensures `listExpiredActiveTurns()` and the lease reaper can still reclaim it.
   */
  restoreActiveTurnOnRollback(
    actorId: string,
    failedLeaseEpoch: number,
    previousTurn?: ActiveTurn,
    _now: number = Date.now(),
  ): void {
    const current = this.activeTurns.get(actorId);
    if (!current || current.leaseEpoch !== failedLeaseEpoch) return;
    if (current.isCircuitProbe && current.providerKey) {
      this.providerCircuits.releaseProbe(current.providerKey, actorId, current.turnId, current.leaseEpoch, {
        silent: Boolean(previousTurn?.isCircuitProbe),
      });
    }
    if (this.eagerLeaseExpiryEpochByActor.get(actorId) === failedLeaseEpoch) {
      this.eagerLeaseExpiryEpochByActor.delete(actorId);
      this.totalLeaseExpirations = Math.max(0, this.totalLeaseExpirations - 1);
    }
    if (previousTurn) {
      this.activeTurns.set(actorId, previousTurn);
      if (previousTurn.isCircuitProbe && previousTurn.providerKey) {
        this.providerCircuits.claimProbe(
          previousTurn.providerKey,
          actorId,
          previousTurn.turnId,
          previousTurn.leaseEpoch,
          previousTurn.startedAt,
        );
      }
    } else {
      this.activeTurns.delete(actorId);
    }
    this.totalAcquires = Math.max(0, this.totalAcquires - 1);
    this.scheduleNextLeaseExpiryTimer();
  }

  // A final boundary can settle the attempt and set the actor idle
  // before the runner releases its lease. Preserve the idle sweep guard.
  hasActiveChildTurn(parent: string): boolean {
    for (const id of this.activeTurns.keys()) {
      const row = this.stmtActorStatus.get(id);
      if (row?.kind === 'worker' && row.parent_id === parent) return true;
    }
    return false;
  }

  getActiveTurn(actorId: string): ActiveTurn | undefined { return this.activeTurns.get(actorId); }

  /**
   * Return a rejection for the RPC dispatcher fast path without attempting to
   * mint or mutate a lease. Actor contention keeps the historical metric
   * contract used by callers that intentionally probe an already-held actor.
   */
  rejectFastAcquire(actorId: string, reason: 'actor_busy' | 'scheduler_draining'): AcquireTurnResult {
    if (reason === 'actor_busy') {
      this.totalContended += 1;
      const active = this.activeTurns.get(actorId) ?? this.recoveringTurns.get(actorId);
      return {
        ok: false,
        reason,
        actorId,
        activeTurnId: active?.turnId ?? '',
      };
    }
    return { ok: false, reason, actorId };
  }

  /**
   * Release an active turn lease.
   * Strictly mandatory fencing (R2-P0-3): releasing an active turn ALWAYS requires BOTH a non-empty
   * `turnId` matching `existing.turnId` AND a valid integer `leaseEpoch` matching `existing.leaseEpoch`.
   * Omitting either or both fields NEVER releases an active execution lease.
   * All throwable SQLite reads execute BEFORE mutating `activeTurns` (R2-P1-1).
   */
  releaseTurn(
    actorId: string,
    turnId?: string,
    now: number = Date.now(),
    leaseEpoch?: number,
    deferNotifications = false,
    deferProbeRelease = false,
    failureReason?: string,
    outcome: 'released' | 'failed' | 'interrupted' = 'released',
  ): ReleaseTurnResult {
    const existing = this.activeTurns.get(actorId);
    const hasPending = this.hasPendingInbox(actorId, now);
    if (!existing) {
      return { released: false, actorId, hasPendingInbox: hasPending, reason: 'not_active' };
    }
    if (!isValidExecutionIdentity(turnId, leaseEpoch)) {
      return { released: false, actorId, hasPendingInbox: hasPending, reason: 'invalid_identity' };
    }
    if (existing.turnId !== turnId || existing.leaseEpoch !== leaseEpoch) {
      return { released: false, actorId, hasPendingInbox: hasPending, reason: 'not_owned' };
    }
    const prevZeroStep = this.zeroStepReleaseState.get(actorId);
    this.rollbackZeroStepByTurn.set(existing, prevZeroStep ? { ...prevZeroStep } : undefined);
    this.noteZeroStepRelease(
      actorId,
      existing.turnId,
      existing.leaseEpoch,
      now,
      hasPending,
      failureReason,
      outcome,
    );
    this.activeTurns.delete(actorId);
    this.eagerLeaseExpiryEpochByActor.delete(actorId);
    if (existing.isCircuitProbe && existing.providerKey && !deferProbeRelease) {
      this.providerCircuits.releaseProbe(existing.providerKey, actorId, existing.turnId, existing.leaseEpoch);
    }
    this.totalReleases += 1;
    this.scheduleNextLeaseExpiryTimer();

    if (!deferNotifications) {
      this.wakePendingActorsAfterCapacityRelease(now, new Set([actorId]));
      if (hasPending && this.isActorWakeupEligible(actorId, now)) {
        this.emitWakeup({ actorId, reason: 'turn_released_pending_inbox', ts: now });
      } else if (!hasPending) {
        this.emitTurnReleased(actorId, now);
      }
    }
    return { released: true, actorId, hasPendingInbox: hasPending };
  }

  /** Restore a released turn lease if the enclosing SQLite settlement transaction rolls back. */
  restoreReleasedTurnOnRollback(previousTurn: ActiveTurn): void {
    if (!this.activeTurns.has(previousTurn.actorId)) {
      const priorZeroStep = this.rollbackZeroStepByTurn.get(previousTurn);
      if (priorZeroStep) {
        this.zeroStepReleaseState.set(previousTurn.actorId, priorZeroStep);
      } else {
        this.zeroStepReleaseState.delete(previousTurn.actorId);
      }
      this.rollbackZeroStepByTurn.delete(previousTurn);
      this.activeTurns.set(previousTurn.actorId, previousTurn);
      if (previousTurn.isCircuitProbe && previousTurn.providerKey) {
        this.providerCircuits.claimProbe(
          previousTurn.providerKey,
          previousTurn.actorId,
          previousTurn.turnId,
          previousTurn.leaseEpoch,
          previousTurn.startedAt,
        );
      }
      this.totalReleases = Math.max(0, this.totalReleases - 1);
      this.scheduleNextLeaseExpiryTimer();
    }
  }

  /** Emit post-commit wakeup/released notification after a deferred-notification releaseTurn commits. */
  emitPostReleaseNotifications(actorId: string, now: number = Date.now(), deferCapacitySweep = false): void {
    if (this.activeTurns.has(actorId) || this.recoveringTurns.has(actorId)) return;
    if (this.readActorStatus(actorId)?.kind !== 'root') {
      if (deferCapacitySweep) {
        this.queueCapacityReleaseSweep(now, actorId);
      } else {
        this.wakePendingActorsAfterCapacityRelease(now, new Set([actorId]));
      }
    }
    const hasPending = this.hasPendingInbox(actorId, now);
    if (hasPending && this.isActorWakeupEligible(actorId, now)) {
      this.emitWakeup({ actorId, reason: 'turn_released_pending_inbox', ts: now });
    } else if (!hasPending) {
      this.emitTurnReleased(actorId, now);
    }
  }

  /**
   * Called synchronously when a runner Unix socket disconnects (normal exit or SIGKILL).
   * Atomically releases all dangling budget reservations and active turn locks held by that socket
   * (except any explicitly deferred while a queued boundary.commit is still flushing),
   * and wakes any actor that still has undrained inbox messages so no session ever gets stuck.
   *
   * Two-phase exception safety (R9 / P1-R8-2):
   *   Phase 1 (pure in-memory, infallible): reclaim ALL non-deferred owned turns first so a
   *     transient SQLite read error on one actor can NEVER strand sibling actors on the same socket.
   *   Phase 2 (per-actor error-isolated): run pending-inbox / eligibility checks and notifications
   *     inside per-actor try/catch blocks so every unaffected actor still receives its wakeup.
   */
  onConnectionClosed(
    ownerConnId: string,
    now: number = Date.now(),
    defer?: { actorIds?: ReadonlySet<string>; reservationIds?: ReadonlySet<string>; deferWakeup?: boolean },
  ): DisconnectCleanupResult {
    const releasedRes = this.ledger.releaseByOwner(ownerConnId, defer?.reservationIds, defer?.actorIds);
    const releasedTurns: string[] = [];
    const wokenActors: string[] = [];

    // Phase 1: Pure in-memory ownership reclamation (zero throwable SQLite calls).
    for (const [actorId, turn] of this.activeTurns) {
      if (turn.ownerConnId === ownerConnId) {
        if (defer?.actorIds?.has(actorId)) continue;
        this.activeTurns.delete(actorId);
        this.eagerLeaseExpiryEpochByActor.delete(actorId);
        if (turn.isCircuitProbe && turn.providerKey) {
          this.providerCircuits.releaseProbe(turn.providerKey, actorId, turn.turnId, turn.leaseEpoch);
        }
        releasedTurns.push(actorId);
      }
    }

    if (releasedRes.length > 0 || releasedTurns.length > 0) this.totalDisconnectCleanups += 1;
    if (releasedTurns.length > 0) this.scheduleNextLeaseExpiryTimer();

    // Phase 2: Per-actor error-isolated SQLite checks and notifications.
    for (const actorId of releasedTurns) {
      try {
        const hasPending = this.hasPendingInbox(actorId, now);
        if (hasPending && this.isActorWakeupEligible(actorId, now)) {
          wokenActors.push(actorId);
        } else if (!hasPending) {
          this.emitTurnReleased(actorId, now);
        }
      } catch (err) {
        this.logDisconnectCleanupError('onConnectionClosed', actorId, err);
      }
    }

    if (!defer?.deferWakeup) {
      for (const actorId of wokenActors) {
        try {
          this.emitWakeup({ actorId, reason: 'disconnect_recovery', ts: now });
        } catch (err) {
          this.logDisconnectCleanupError('onConnectionClosed.emitWakeup', actorId, err);
        }
      }
    }
    return { releasedReservations: releasedRes.length, releasedTurns, wokenActors };
  }

  /**
   * Deferred disconnect cleanup: release an actor's turn lock after its in-flight
   * boundary.commit has settled in GroupCommitQueue, iff still owned by ownerConnId.
   * Post-release SQLite reads/notifications are error-isolated so callers always complete cleanup.
   */
  releaseTurnIfOwned(
    actorId: string,
    ownerConnId: string,
    now: number = Date.now(),
    deferWakeup = false,
  ): boolean {
    const existing = this.activeTurns.get(actorId);
    if (!existing || existing.ownerConnId !== ownerConnId) return false;
    this.activeTurns.delete(actorId);
    this.eagerLeaseExpiryEpochByActor.delete(actorId);
    if (existing.isCircuitProbe && existing.providerKey) {
      this.providerCircuits.releaseProbe(existing.providerKey, actorId, existing.turnId, existing.leaseEpoch);
    }
    this.totalDisconnectCleanups += 1;
    this.scheduleNextLeaseExpiryTimer();
    try {
      const hasPending = this.hasPendingInbox(actorId, now);
      if (!deferWakeup && hasPending && this.isActorWakeupEligible(actorId, now)) {
        this.emitWakeup({ actorId, reason: 'disconnect_recovery', ts: now });
      } else if (!hasPending) {
        this.emitTurnReleased(actorId, now);
      }
    } catch (err) {
      this.logDisconnectCleanupError('releaseTurnIfOwned', actorId, err);
    }
    return true;
  }

  private logDisconnectCleanupError(source: string, actorId: string, err: unknown): void {
    try {
      const error = err instanceof Error ? err.message : String(err);
      this.logStream.write(
        `${JSON.stringify({ event: 'kernel.scheduler.disconnect_cleanup_error', source, actorId, error, ts: Date.now() })}\n`,
      );
    } catch {
      // Never allow log stream errors to disrupt disconnect cleanup
    }
  }

  /** Triggered post-commit when an inbox message is enqueued for an actor. */
  notifyInboxEnqueued(
    targetActorId: string,
    opts: { reason?: WakeupReason; refId?: string | null; inboxSeq?: number; deliverAt?: number; now?: number } = {},
  ): void {
    const now = opts.now ?? Date.now();
    // A genuinely new inbox row is a fresh unit of work and must immediately
    // clear the local anti-spin guard, even when it is future-dated or the actor
    // still owns the previous lease.
    this.clearZeroStepReleaseState(targetActorId);
    const deliverAt = opts.deliverAt ?? now;
    const reason = opts.reason ?? 'inbox';

    if (reason === 'issue.unblocked') this.totalUnblockedWakeups += 1;
    if (reason === 'issue.children_closed') this.totalChildrenClosedNotifications += 1;

    if (deliverAt > now) {
      // Future-dated inbox items are scheduled by TimerScheduler.armInboxTimer.
      return;
    }

    if (
      !this.activeTurns.has(targetActorId) &&
      !this.recoveringTurns.has(targetActorId) &&
      this.isActorWakeupEligible(targetActorId, now)
    ) {
      this.emitWakeup({ actorId: targetActorId, reason, refId: opts.refId ?? null, inboxSeq: opts.inboxSeq, ts: now });
    }
  }

  /**
   * Emit a wakeup event if the target actor does not currently hold an active turn
   * and is eligible for scheduling (not held/terminal/quarantined/circuit-open).
   * Used by TimerScheduler for persistent timers, waits, idle sweeps, and command events.
   */
  notifyExternalWakeup(
    targetActorId: string,
    opts: { reason: WakeupReason; refId?: string | null; inboxSeq?: number; now?: number; requirePendingInbox?: boolean },
  ): boolean {
    const now = opts.now ?? Date.now();
    if (opts.reason === 'actor_resumed') this.clearZeroStepReleaseState(targetActorId);
    if (this.activeTurns.has(targetActorId) || this.recoveringTurns.has(targetActorId)) return false;
    if (opts.requirePendingInbox && !this.hasPendingInbox(targetActorId, now)) return false;
    if (!this.isActorWakeupEligible(targetActorId, now)) return false;
    this.emitWakeup({ actorId: targetActorId, reason: opts.reason, refId: opts.refId ?? null, inboxSeq: opts.inboxSeq, ts: now });
    return true;
  }

  findPendingNonRootActorsForEngine(engine: string, now: number = Date.now()): string[] {
    const normalized = normalizeEngineId(engine);
    if (normalized === null) return [];
    const rows = this.db.raw
      .prepare(
        `SELECT DISTINCT a.id, a.kind, a.model FROM actors a JOIN inbox i ON i.target_actor_id = a.id
         WHERE a.kind != 'root' AND a.status IN ('idle', 'running')
           AND i.drained_at IS NULL
           AND ${inboxDueSql('i')}
           AND i.read_urgency != 'next'
           AND ${soonInboxReadySql('i')}`,
      )
      .all(now, now - this.getSoonWakeupMs()) as Array<{ id: string; kind: string; model: string | null }>;
    return rows
      .filter((r) => areEngineKeysEquivalent(this.resolveActorRowProviderKey(r), normalized))
      .map((r) => r.id);
  }

  hasPendingInbox(actorId: string, now: number = Date.now()): boolean {
    const row = this.stmtHasPendingInbox.get(actorId, now, now - this.getSoonWakeupMs()) as { ok: number } | undefined;
    return row !== undefined;
  }

  /**
   * Resolve who should receive an automated harness notification for an issue:
   * Prefer live registered actors in order: assignee -> created_by -> participants -> root.
   * Excludes held/exited/closed/killed actors and unregistered IDs so issue.update never throws ACTOR_NOT_FOUND.
   */
  resolveIssueNotificationTarget(
    assigneeId: string | null,
    createdBy?: string | null,
    participants?: readonly string[],
  ): string | null {
    const inspect = (id: string | null | undefined): string | null => {
      if (!id) return null;
      const trimmed = id.trim();
      if (!trimmed || trimmed === 'user' || trimmed === 'owner') return null;
      let actor = this.stmtActorStatus.get(trimmed) as { id: string; status: string } | undefined;
      if (!actor && trimmed === 'root') {
        const rootRow = this.stmtRootActor.get() as { id: string } | undefined;
        if (rootRow) actor = this.stmtActorStatus.get(rootRow.id) as { id: string; status: string } | undefined;
      }
      if (!actor || NON_NOTIFIABLE_ACTOR_STATUS_SET.has(actor.status)) return null;
      return actor.id;
    };
    for (const raw of [assigneeId, createdBy, ...(participants ?? [])]) {
      const target = inspect(raw);
      if (target) return target;
    }
    const root = this.stmtRootActor.get() as { id: string } | undefined;
    return inspect(root?.id);
  }

  close(): void {
    this.drainingRunners.clear();
    this.zeroStepReleaseState.clear();
    this.pendingCapacityReleaseActors.clear();
    this.pendingCapacityReleaseNow = 0;
    this.clearDrainingExpiryTimer();
    this.clearTurnLeaseExpiryTimer();
    this.providerCircuits.close();
    this.listeners.clear();
    this.turnReleaseListeners.clear();
  }

  getMetrics(now: number = Date.now()): TurnSchedulerMetrics {
    const draining = this.isDraining(now);
    const quarantinedActorIds = this.listQuarantinedActorIds(now);
    const openProviderCircuits = this.providerCircuits.listOpenProviders(now);
    const halfOpenProviderCircuits = this.providerCircuits.listHalfOpenProviders(now);
    const activeTurnDetails: ActiveTurnMetricsDetail[] = [...this.activeTurns.values()]
      .sort((a, b) => a.actorId.localeCompare(b.actorId))
      .map((t) => ({
        actorId: t.actorId,
        isRoot: t.isRoot,
        turnId: t.turnId,
        leaseEpoch: t.leaseEpoch,
        ownerConnId: t.ownerConnId,
        startedAt: t.startedAt,
        lastHeartbeatAt: t.lastHeartbeatAt,
        leaseTtlMs: t.leaseTtlMs,
        expiresAt: t.expiresAt,
        ageMs: Math.max(0, now - t.startedAt),
        idleMs: Math.max(0, now - t.lastHeartbeatAt),
        expired: this.isTurnLeaseExpired(t, now),
      }));
    return {
      activeTurns: this.activeTurns.size,
      activeTurnActors: [...this.activeTurns.keys()],
      activeTurnDetails,
      draining,
      drainingUntil: draining ? this.drainingUntil : null,
      quarantinedActors: quarantinedActorIds.length,
      quarantinedActorIds,
      providerCircuitOpen: openProviderCircuits.length > 0,
      providerFailuresInWindow: this.providerCircuits.getTotalFailuresInWindow(now),
      openProviderCircuits,
      halfOpenProviderCircuits,
      providerCircuits: this.providerCircuits.toSnapshotMap(now),
      haltedEngines: this.engineHealth.listHaltedEngines(),
      totalAcquires: this.totalAcquires,
      totalContended: this.totalContended,
      totalReleases: this.totalReleases,
      totalWakeups: this.totalWakeups,
      totalDisconnectCleanups: this.totalDisconnectCleanups,
      totalTurnHeartbeats: this.totalTurnHeartbeats,
      totalLeaseExpirations: this.totalLeaseExpirations,
      totalUnblockedWakeups: this.totalUnblockedWakeups,
      totalChildrenClosedNotifications: this.totalChildrenClosedNotifications,
    };
  }

  private listQuarantinedActorIds(now: number): string[] {
    const active = new Set<string>();
    const dbEpoch = this.readDbEpoch();
    for (const [actorId, q] of this.actorQuarantine.entries()) {
      if (this.shouldEvictQuarantineEntry(q, dbEpoch)) {
        this.actorQuarantine.delete(actorId);
        this.providerCircuits.clearAffectedActor(actorId);
        continue;
      }
      if (q.until > now) active.add(actorId);
      else this.actorQuarantine.delete(actorId);
    }
    for (const actorId of this.zeroStepReleaseState.keys()) {
      const state = this.zeroStepReleaseState.get(actorId);
      if (!state) continue;
      if (state.until > now) active.add(actorId);
      else this.zeroStepReleaseState.delete(actorId);
    }
    return [...active];
  }

  private handleProviderCircuitRecovered(notification: ProviderCircuitRecoveryNotification): void {
    if (this.suppressProviderCircuitRecovery) return;
    const now = notification.recoveredAt;
    const dbEpoch = this.readDbEpoch();
    const root = this.stmtRootActor.get() as { id: string } | undefined;
    const rootActorId = root?.id ?? null;
    if (rootActorId) {
      const rootQ = this.actorQuarantine.get(rootActorId);
      const rootProvider = this.resolveActorProviderKey(rootActorId);
      const rootAffectedByThisProvider =
        rootProvider === notification.provider ||
        notification.affectedActorEntries.some((entry) => entry.actorId === rootActorId);
      let clearedOrUnquarantined = !rootQ;
      // Only clear a root quarantine caused by THIS provider's outage; never wipe unrelated quarantines.
      if (
        rootAffectedByThisProvider &&
        rootQ &&
        !rootQ.fatal &&
        (rootQ.providerOutage === true || (rootQ.providerOutage !== false && isProviderCircuitBreakerReason(rootQ.reason)))
      ) {
        this.actorQuarantine.delete(rootActorId);
        clearedOrUnquarantined = true;
      }
      if (rootAffectedByThisProvider && clearedOrUnquarantined) {
        this.notifyExternalWakeup(rootActorId, {
          reason: 'provider_circuit_recovered',
          now,
          requirePendingInbox: true,
        });
      }
    }
    const recoveryGen = this.resumeGeneration;
    const affectedActors: string[] = [];
    for (const { actorId: id, actorResumeGen } of notification.affectedActorEntries) {
      if (id === rootActorId || id === notification.excludeActorId) continue;
      const currentResumeGen = this.actorLastResumed.get(id)?.gen ?? 0;
      if (currentResumeGen > actorResumeGen) continue;
      affectedActors.push(id);
    }
    if (rootActorId) {
      for (const id of affectedActors) {
        const existingQ = this.actorQuarantine.get(id);
        if (
          existingQ &&
          existingQ.fatal &&
          existingQ.providerOutage !== true &&
          existingQ.reason !== 'awaiting_master_recovery_resume' &&
          !isProviderCircuitBreakerReason(existingQ.reason)
        ) {
          // Preserve unrelated permanent fatal quarantine on this actor.
          continue;
        }
        this.actorQuarantine.set(id, {
          actorId: id, reason: 'awaiting_master_recovery_resume', fatal: true,
          until: Number.POSITIVE_INFINITY, createdAt: now,
          ...(dbEpoch ? { dbEpoch } : {}),
          providerOutage: true,
          provider: notification.provider,
        });
      }
    }
    this.onProviderCircuitRecovered?.({
      provider: notification.provider,
      circuitState: notification.circuitState,
      rootActorId,
      affectedActors,
      recoveredAt: now,
      reason: notification.reason,
      recoveryGen,
    });
  }

  private emitWakeup(event: WakeupEvent): void {
    if (!this.isActorWakeupEligible(event.actorId, event.ts)) return;
    this.totalWakeups += 1;
    for (const listener of this.listeners) {
      try { listener(event); } catch { /* Never allow a listener exception to break scheduler state */ }
    }
  }
}

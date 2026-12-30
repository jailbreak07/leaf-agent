import { type SchedulerContext, parsePositiveIntEnv, MAX_DRAINING_TTL_MS, DEFAULT_DRAINING_TTL_MS, MAX_TURN_LEASE_TTL_MS, DEFAULT_TURN_LEASE_TTL_MS, isLocalNonProviderFailureReason, isProviderCircuitBreakerReason, type TurnSchedulerOptions, type ProviderCircuitRecoveredEvent, type WakeupListener, type ActiveTurn, type SetDrainingResult, type EngineHaltInput, type LeafRuntimePolicy, type KernelDb, type SpendLedgerMap, type StatementSync, type ClaimedInputRoute, type ActorQuarantineEntry, type FaultDomain, type ZeroStepReleaseState, DEFAULT_SOON_WAKEUP_MS, inboxDueSql, soonInboxReadySql, EngineHealthStore, ProviderCircuitBreaker, DEFAULT_PROVIDER_CB_WINDOW_MS, DEFAULT_PROVIDER_CB_THRESHOLD, DEFAULT_PROVIDER_CB_PAUSE_MS, DEFAULT_PROVIDER_CB_HALF_OPEN_RETRY_MS } from './shared.ts';
import { quarantine_circuit, type QuarantineCircuitMethods } from './quarantine-circuit.ts';
import { drain_wakeup, type DrainWakeupMethods } from './drain-wakeup.ts';
import { lease, type LeaseMethods } from './lease.ts';
import { lease_recovery, type LeaseRecoveryMethods } from './lease-recovery.ts';
import { release_wakeup, type ReleaseWakeupMethods } from './release-wakeup.ts';
import { metrics, type MetricsMethods } from './metrics.ts';

import fs from 'node:fs';
import path from 'node:path';
import type { GroupCommitTx, EngineHealthRecord, EngineResetResult, ProviderCircuitRecoveryNotification } from './shared.ts';

export interface TurnScheduler extends SchedulerContext, QuarantineCircuitMethods, DrainWakeupMethods, LeaseMethods, LeaseRecoveryMethods, ReleaseWakeupMethods, MetricsMethods {}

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

  private static countsTowardsProviderCb(opts: { reason: string; faultDomain?: FaultDomain; countTowardsGlobalCb?: boolean }): boolean {
    return (
      !isLocalNonProviderFailureReason(opts.reason) &&
      ((opts.faultDomain === 'provider_outage' && opts.countTowardsGlobalCb !== false) ||
        (opts.faultDomain === undefined && opts.countTowardsGlobalCb === true && isProviderCircuitBreakerReason(opts.reason)))
    );
  }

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


}

Object.assign(TurnScheduler.prototype, quarantine_circuit, drain_wakeup, lease, lease_recovery, release_wakeup, metrics);
Object.defineProperty(TurnScheduler.prototype, 'adaptiveSoon', { configurable: true, get() { return this.soonOverrideMs === undefined; } });

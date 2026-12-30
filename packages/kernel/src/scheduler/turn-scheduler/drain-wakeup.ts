import fs from 'node:fs';
import path from 'node:path';
import { type SchedulerContext, parsePositiveIntEnv, ZERO_STEP_RELEASE_WINDOW_MS, ZERO_STEP_RELEASE_BACKOFF_MS, LEASE_SLEEP_JUMP_DETECTION_THRESHOLD_MS, DEFAULT_DRAINING_TTL_MS, MAX_DRAINING_TTL_MS, DEFAULT_TURN_LEASE_TTL_MS, MAX_TURN_LEASE_TTL_MS, DEFAULT_SOON_WAKEUP_MS, inboxDueSql, soonInboxReadySql, areEngineKeysEquivalent, isTerminalActorStatus, NON_NOTIFIABLE_ACTOR_STATUS_SET, DEFAULT_WAITING_NODE_GRACE_MS, DEFAULT_PROVIDER_CB_HALF_OPEN_RETRY_MS, DEFAULT_PROVIDER_CB_PAUSE_MS, DEFAULT_PROVIDER_CB_THRESHOLD, DEFAULT_PROVIDER_CB_WINDOW_MS, DEFAULT_PROVIDER_CIRCUIT_KEY, EngineHealthStore, isLocalNonProviderFailureReason, isProviderCircuitBreakerReason, normalizeEngineId, normalizeProviderCircuitKey, resolveActorProviderCircuitKey, resolveProviderCircuitKey, ProviderCircuitBreaker, isValidExecutionIdentity, isValidTurnId, type LeafRuntimePolicy, type StatementSync, type KernelDb, type GroupCommitTx, type SpendLedgerMap, type EngineHaltInput, type EngineHaltResult, type EngineHealthRecord, type EngineResetResult, type FaultDomain, type ProviderCircuitProbeIdentity, type ProviderCircuitRecoveryNotification, type ProviderCircuitSnapshot, type ProviderCircuitState, type KernelPriorTurnRetry, type ClaimedInputRoute, type SetDrainingOptions, type SetDrainingResult, type ProviderCircuitRecoveredEvent, type ActorQuarantineEntry, type QuarantineActorResult, type QuarantinePreviewResult, type WakeupReason, type WakeupEvent, type ActiveTurn, type AcquireTurnOptions, type HeartbeatTurnOptions, type HeartbeatTurnResult, type ActiveTurnMetricsDetail, type TurnSchedulerOptions, type AcquireTurnResult, type ReleaseTurnResult, type DisconnectCleanupResult, type TurnSchedulerMetrics, type WakeupListener } from './shared.ts';

export const drain_wakeup = {
  haltEngine(this: SchedulerContext, input: EngineHaltInput, tx?: GroupCommitTx): EngineHaltResult {
    return this.engineHealth.haltEngine(input, tx);
  },

  getEngineStatus(this: SchedulerContext, engine: string): EngineHealthRecord { return this.engineHealth.getStatus(engine); },

  listEngineHealth(this: SchedulerContext, ): EngineHealthRecord[] { return this.engineHealth.listAll(); },

  resetEngine(this: SchedulerContext, engine: string, now: number = Date.now(), tx?: GroupCommitTx): EngineResetResult {
    return this.engineHealth.resetEngine(engine, now, tx);
  },

  getActiveTurnsForEngine(this: SchedulerContext, rawEngine: string, excludeActorId?: string): ActiveTurn[] {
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
  },

  onWakeup(this: SchedulerContext, listener: WakeupListener): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  },

  onTurnReleased(this: SchedulerContext, listener: (actorId: string, now: number) => void): () => void {
    this.turnReleaseListeners.add(listener);
    return () => { this.turnReleaseListeners.delete(listener); };
  },

  emitTurnReleased(this: SchedulerContext, actorId: string, now: number): void {
    for (const listener of this.turnReleaseListeners) {
      try { listener(actorId, now); } catch { /* isolate listener errors */ }
    }
  },

  clearDrainingExpiryTimer(this: SchedulerContext, ): void {
    if (this.drainingExpiryTimer !== null) {
      clearTimeout(this.drainingExpiryTimer);
      this.drainingExpiryTimer = null;
    }
  },

  scheduleDrainingExpiryTimer(this: SchedulerContext, delayMs: number): void {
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
  },

  logDrainingExpired(this: SchedulerContext, now: number, drainingUntil: number): void {
    try {
      this.logStream.write(
        `${JSON.stringify({ event: 'kernel.scheduler.draining_expired', drainingUntil, expiredAt: now, ts: now })}\n`,
      );
    } catch {
      // Never allow log stream errors to disrupt scheduler recovery
    }
  },

  wakePendingActorsAfterUndrain(this: SchedulerContext, now: number): void {
    try {
      const rows = this.stmtPendingActorsForUndrain.all(now, now - this.getSoonWakeupMs()) as Array<{ id: string }>;
      for (const row of rows) {
        this.notifyExternalWakeup(row.id, { reason: 'capacity_recovered', now });
      }
    } catch {
      // Best-effort wakeup after undrain/lease expiry; ignore on closed/minimal DB
    }
  },

  wakePendingActorsAfterCapacityRelease(this: SchedulerContext, now: number, releasedActorIds: ReadonlySet<string>): void {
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
  },

  queueCapacityReleaseSweep(this: SchedulerContext, now: number, releasedActorId: string): void {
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
  },

  hasUpdateDrainHandoff(this: SchedulerContext, actorId: string, now: number): boolean {
    try {
      const row = this.stmtUpdateDrainHandoff.get(actorId, now, now - this.getSoonWakeupMs()) as { ok?: number } | undefined;
      return row?.ok === 1;
    } catch {
      // Minimal/legacy databases retain the conservative drain behavior.
      return false;
    }
  },

  resolveWorkspaceMaxConcurrency(this: SchedulerContext, ): number | null {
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
  },

  getWorkspaceMaxConcurrency(this: SchedulerContext, ): number | null {
    return this.resolveWorkspaceMaxConcurrency();
  },

  isWorkspaceAtCapacity(this: SchedulerContext, now: number): boolean {
    const limit = this.resolveWorkspaceMaxConcurrency();
    if (limit === null) return false;
    const activeActors = new Set<string>();
    for (const turns of [this.activeTurns, this.recoveringTurns]) {
      for (const [id, turn] of turns) {
        if (!turn.isRoot && !this.isTurnLeaseExpired(turn, now)) activeActors.add(id);
      }
    }
    return activeActors.size >= limit;
  },

  beginRunnerDrain(this: SchedulerContext, connId: string): void {
    this.drainingRunners.add(connId);
  },

  consumeRunnerDrainOnDisconnect(this: SchedulerContext, connId: string): boolean {
    return this.drainingRunners.delete(connId);
  },

  isDraining(this: SchedulerContext, now: number = Date.now()): boolean {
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
  },

  isDrainingForActor(this: SchedulerContext, actorId: string, now: number = Date.now()): boolean {
    if (!this.isDraining(now)) return false;
    if (this.drainingReason?.startsWith('update_') && this.hasUpdateDrainHandoff(actorId, now)) return false;
    return true;
  },

  setDraining(this: SchedulerContext, draining: boolean, opts?: SetDrainingOptions): SetDrainingResult {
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
  },
};

export type DrainWakeupMethods = typeof drain_wakeup;

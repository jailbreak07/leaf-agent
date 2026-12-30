import fs from 'node:fs';
import path from 'node:path';
import { type SchedulerContext, parsePositiveIntEnv, ZERO_STEP_RELEASE_WINDOW_MS, ZERO_STEP_RELEASE_BACKOFF_MS, LEASE_SLEEP_JUMP_DETECTION_THRESHOLD_MS, DEFAULT_DRAINING_TTL_MS, MAX_DRAINING_TTL_MS, DEFAULT_TURN_LEASE_TTL_MS, MAX_TURN_LEASE_TTL_MS, DEFAULT_SOON_WAKEUP_MS, inboxDueSql, soonInboxReadySql, areEngineKeysEquivalent, isTerminalActorStatus, NON_NOTIFIABLE_ACTOR_STATUS_SET, DEFAULT_WAITING_NODE_GRACE_MS, DEFAULT_PROVIDER_CB_HALF_OPEN_RETRY_MS, DEFAULT_PROVIDER_CB_PAUSE_MS, DEFAULT_PROVIDER_CB_THRESHOLD, DEFAULT_PROVIDER_CB_WINDOW_MS, DEFAULT_PROVIDER_CIRCUIT_KEY, EngineHealthStore, isLocalNonProviderFailureReason, isProviderCircuitBreakerReason, normalizeEngineId, normalizeProviderCircuitKey, resolveActorProviderCircuitKey, resolveProviderCircuitKey, ProviderCircuitBreaker, isValidExecutionIdentity, isValidTurnId, type LeafRuntimePolicy, type StatementSync, type KernelDb, type GroupCommitTx, type SpendLedgerMap, type EngineHaltInput, type EngineHaltResult, type EngineHealthRecord, type EngineResetResult, type FaultDomain, type ProviderCircuitProbeIdentity, type ProviderCircuitRecoveryNotification, type ProviderCircuitSnapshot, type ProviderCircuitState, type KernelPriorTurnRetry, type ClaimedInputRoute, type SetDrainingOptions, type SetDrainingResult, type ProviderCircuitRecoveredEvent, type ActorQuarantineEntry, type QuarantineActorResult, type QuarantinePreviewResult, type WakeupReason, type WakeupEvent, type ActiveTurn, type AcquireTurnOptions, type HeartbeatTurnOptions, type HeartbeatTurnResult, type ActiveTurnMetricsDetail, type TurnSchedulerOptions, type AcquireTurnResult, type ReleaseTurnResult, type DisconnectCleanupResult, type TurnSchedulerMetrics, type WakeupListener } from './shared.ts';

export const metrics = {
  close(this: SchedulerContext, ): void {
    this.drainingRunners.clear();
    this.zeroStepReleaseState.clear();
    this.pendingCapacityReleaseActors.clear();
    this.pendingCapacityReleaseNow = 0;
    this.clearDrainingExpiryTimer();
    this.clearTurnLeaseExpiryTimer();
    this.providerCircuits.close();
    this.listeners.clear();
    this.turnReleaseListeners.clear();
  },

  getMetrics(this: SchedulerContext, now: number = Date.now()): TurnSchedulerMetrics {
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
  },

  listQuarantinedActorIds(this: SchedulerContext, now: number): string[] {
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
  },

  handleProviderCircuitRecovered(this: SchedulerContext, notification: ProviderCircuitRecoveryNotification): void {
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
  },

  emitWakeup(this: SchedulerContext, event: WakeupEvent): void {
    if (!this.isActorWakeupEligible(event.actorId, event.ts)) return;
    this.totalWakeups += 1;
    for (const listener of this.listeners) {
      try { listener(event); } catch { /* Never allow a listener exception to break scheduler state */ }
    }
  },
};

export type MetricsMethods = typeof metrics;

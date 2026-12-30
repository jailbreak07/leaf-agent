import fs from 'node:fs';
import path from 'node:path';
import { type SchedulerContext, parsePositiveIntEnv, ZERO_STEP_RELEASE_WINDOW_MS, ZERO_STEP_RELEASE_BACKOFF_MS, LEASE_SLEEP_JUMP_DETECTION_THRESHOLD_MS, DEFAULT_DRAINING_TTL_MS, MAX_DRAINING_TTL_MS, DEFAULT_TURN_LEASE_TTL_MS, MAX_TURN_LEASE_TTL_MS, DEFAULT_SOON_WAKEUP_MS, inboxDueSql, soonInboxReadySql, areEngineKeysEquivalent, isTerminalActorStatus, NON_NOTIFIABLE_ACTOR_STATUS_SET, DEFAULT_WAITING_NODE_GRACE_MS, DEFAULT_PROVIDER_CB_HALF_OPEN_RETRY_MS, DEFAULT_PROVIDER_CB_PAUSE_MS, DEFAULT_PROVIDER_CB_THRESHOLD, DEFAULT_PROVIDER_CB_WINDOW_MS, DEFAULT_PROVIDER_CIRCUIT_KEY, EngineHealthStore, isLocalNonProviderFailureReason, isProviderCircuitBreakerReason, normalizeEngineId, normalizeProviderCircuitKey, resolveActorProviderCircuitKey, resolveProviderCircuitKey, ProviderCircuitBreaker, isValidExecutionIdentity, isValidTurnId, type LeafRuntimePolicy, type StatementSync, type KernelDb, type GroupCommitTx, type SpendLedgerMap, type EngineHaltInput, type EngineHaltResult, type EngineHealthRecord, type EngineResetResult, type FaultDomain, type ProviderCircuitProbeIdentity, type ProviderCircuitRecoveryNotification, type ProviderCircuitSnapshot, type ProviderCircuitState, type KernelPriorTurnRetry, type ClaimedInputRoute, type SetDrainingOptions, type SetDrainingResult, type ProviderCircuitRecoveredEvent, type ActorQuarantineEntry, type QuarantineActorResult, type QuarantinePreviewResult, type WakeupReason, type WakeupEvent, type ActiveTurn, type AcquireTurnOptions, type HeartbeatTurnOptions, type HeartbeatTurnResult, type ActiveTurnMetricsDetail, type TurnSchedulerOptions, type AcquireTurnResult, type ReleaseTurnResult, type DisconnectCleanupResult, type TurnSchedulerMetrics, type WakeupListener } from './shared.ts';

export const lease_recovery = {
  canReconnectRemoteTurn(this: SchedulerContext, turn: ActiveTurn): boolean {
    if (!turn.remoteNodeId || this.recoveringTurns.has(turn.actorId)) return false;
    try {
      return this.stmtTurnAttemptStatus.get(turn.actorId, turn.turnId, turn.leaseEpoch)?.status === 'running';
    } catch (err) {
      // A read error must neither kill a remote turn nor skip other actors'
      // disconnect recovery. Rebinding still checks the durable attempt.
      this.logDisconnectCleanupError('canReconnectRemoteTurn', turn.actorId, err);
      return true;
    }
  },

  markOwnedTurnsRecovering(this: SchedulerContext, 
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
  },

  markTurnRecoveringIfOwned(this: SchedulerContext, actorId: string, ownerConnId: string): ActiveTurn | undefined {
    const turn = this.activeTurns.get(actorId);
    if (!turn || turn.ownerConnId !== ownerConnId) return undefined;
    this.recoveringTurns.set(actorId, turn);
    this.scheduleNextLeaseExpiryTimer();
    return turn;
  },

  markTurnRecoveringIfExpired(this: SchedulerContext, 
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
  },

  detachTurnForLeaseExpiry(this: SchedulerContext, 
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
  },

  recordSupersededLeaseExpiry(this: SchedulerContext, expiredTurn: ActiveTurn, now: number = Date.now()): void {
    this.totalLeaseExpirations += 1;
    this.logTurnLeaseExpired(expiredTurn, now, 'acquire_supersede');
  },

  finishLeaseExpiryRecovery(this: SchedulerContext, 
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
  },

  getRecoveringTurnIfOwned(this: SchedulerContext, actorId: string, ownerConnId: string): ActiveTurn | undefined {
    const turn = this.recoveringTurns.get(actorId);
    if (!turn || turn.ownerConnId !== ownerConnId) return undefined;
    return turn;
  },

  detachTurnForDisconnectRecovery(this: SchedulerContext, 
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
  },

  restoreTurnAfterRecoveryRollback(this: SchedulerContext, turn: ActiveTurn): void {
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
  },

  finishDisconnectRecovery(this: SchedulerContext, actorId: string, expectedLeaseEpoch: number): void {
    const rec = this.recoveringTurns.get(actorId);
    if (rec && rec.leaseEpoch === expectedLeaseEpoch) {
      this.recoveringTurns.delete(actorId);
      this.totalDisconnectCleanups += 1;
      this.scheduleNextLeaseExpiryTimer();
    }
  },

  isActorRecovering(this: SchedulerContext, actorId: string): boolean {
    return this.recoveringTurns.has(actorId);
  },

  restoreActiveTurnOnRollback(this: SchedulerContext, 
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
  },
};

export type LeaseRecoveryMethods = typeof lease_recovery;

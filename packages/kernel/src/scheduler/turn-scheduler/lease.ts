import fs from 'node:fs';
import path from 'node:path';
import { type SchedulerContext, parsePositiveIntEnv, ZERO_STEP_RELEASE_WINDOW_MS, ZERO_STEP_RELEASE_BACKOFF_MS, LEASE_SLEEP_JUMP_DETECTION_THRESHOLD_MS, DEFAULT_DRAINING_TTL_MS, MAX_DRAINING_TTL_MS, DEFAULT_TURN_LEASE_TTL_MS, MAX_TURN_LEASE_TTL_MS, DEFAULT_SOON_WAKEUP_MS, inboxDueSql, soonInboxReadySql, areEngineKeysEquivalent, isTerminalActorStatus, NON_NOTIFIABLE_ACTOR_STATUS_SET, DEFAULT_WAITING_NODE_GRACE_MS, DEFAULT_PROVIDER_CB_HALF_OPEN_RETRY_MS, DEFAULT_PROVIDER_CB_PAUSE_MS, DEFAULT_PROVIDER_CB_THRESHOLD, DEFAULT_PROVIDER_CB_WINDOW_MS, DEFAULT_PROVIDER_CIRCUIT_KEY, EngineHealthStore, isLocalNonProviderFailureReason, isProviderCircuitBreakerReason, normalizeEngineId, normalizeProviderCircuitKey, resolveActorProviderCircuitKey, resolveProviderCircuitKey, ProviderCircuitBreaker, isValidExecutionIdentity, isValidTurnId, type LeafRuntimePolicy, type StatementSync, type KernelDb, type GroupCommitTx, type SpendLedgerMap, type EngineHaltInput, type EngineHaltResult, type EngineHealthRecord, type EngineResetResult, type FaultDomain, type ProviderCircuitProbeIdentity, type ProviderCircuitRecoveryNotification, type ProviderCircuitSnapshot, type ProviderCircuitState, type KernelPriorTurnRetry, type ClaimedInputRoute, type SetDrainingOptions, type SetDrainingResult, type ProviderCircuitRecoveredEvent, type ActorQuarantineEntry, type QuarantineActorResult, type QuarantinePreviewResult, type WakeupReason, type WakeupEvent, type ActiveTurn, type AcquireTurnOptions, type HeartbeatTurnOptions, type HeartbeatTurnResult, type ActiveTurnMetricsDetail, type TurnSchedulerOptions, type AcquireTurnResult, type ReleaseTurnResult, type DisconnectCleanupResult, type TurnSchedulerMetrics, type WakeupListener } from './shared.ts';

export const lease = {
  resolveTurnLeaseTtlMs(this: SchedulerContext, rawTtlMs?: number): number {
    if (typeof rawTtlMs === 'number' && Number.isFinite(rawTtlMs) && rawTtlMs > 0) {
      return Math.min(Math.max(1, Math.floor(rawTtlMs)), this.maxTurnLeaseTtlMs);
    }
    return this.defaultTurnLeaseTtlMs;
  },

  observeLeaseClock(this: SchedulerContext, turn: ActiveTurn, wallNow: number): void {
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
  },

  isTurnLeaseExpired(this: SchedulerContext, turn: ActiveTurn, now?: number): boolean {
    const wallNow = now ?? this.leaseClock.wallNow();
    const sampledWallNow = this.leaseClock.wallNow();
    const syntheticNow = now !== undefined &&
      Math.abs(now - sampledWallNow) > LEASE_SLEEP_JUMP_DETECTION_THRESHOLD_MS * 2;
    if (!syntheticNow) this.observeLeaseClock(turn, wallNow);
    return wallNow >= turn.expiresAt;
  },

  clearTurnLeaseExpiryTimer(this: SchedulerContext, ): void {
    if (this.turnLeaseExpiryTimer !== null) {
      clearTimeout(this.turnLeaseExpiryTimer);
      this.turnLeaseExpiryTimer = null;
    }
  },

  scheduleNextLeaseExpiryTimer(this: SchedulerContext, ): void {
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
  },

  logTurnLeaseExpired(this: SchedulerContext, turn: ActiveTurn, now: number, source: 'reaper' | 'acquire_supersede'): void {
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
  },

  listExpiredActiveTurns(this: SchedulerContext, now?: number): ActiveTurn[] {
    const wallNow = now ?? this.leaseClock.wallNow();
    const expired: ActiveTurn[] = [];
    for (const [actorId, turn] of this.activeTurns) {
      if (this.recoveringTurns.has(actorId)) continue;
      if (this.isTurnLeaseExpired(turn, now === undefined ? undefined : wallNow)) {
        expired.push(turn);
      }
    }
    return expired;
  },

  heartbeatTurn(this: SchedulerContext, 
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
  },

  hasLiveTurnLease(this: SchedulerContext, 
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
  },

  touchActiveTurn(this: SchedulerContext, 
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
  },

  tryAcquireTurn(this: SchedulerContext, 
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
  },
};

export type LeaseMethods = typeof lease;

import fs from 'node:fs';
import path from 'node:path';
import { type SchedulerContext, parsePositiveIntEnv, ZERO_STEP_RELEASE_WINDOW_MS, ZERO_STEP_RELEASE_BACKOFF_MS, LEASE_SLEEP_JUMP_DETECTION_THRESHOLD_MS, DEFAULT_DRAINING_TTL_MS, MAX_DRAINING_TTL_MS, DEFAULT_TURN_LEASE_TTL_MS, MAX_TURN_LEASE_TTL_MS, DEFAULT_SOON_WAKEUP_MS, inboxDueSql, soonInboxReadySql, areEngineKeysEquivalent, isTerminalActorStatus, NON_NOTIFIABLE_ACTOR_STATUS_SET, DEFAULT_WAITING_NODE_GRACE_MS, DEFAULT_PROVIDER_CB_HALF_OPEN_RETRY_MS, DEFAULT_PROVIDER_CB_PAUSE_MS, DEFAULT_PROVIDER_CB_THRESHOLD, DEFAULT_PROVIDER_CB_WINDOW_MS, DEFAULT_PROVIDER_CIRCUIT_KEY, EngineHealthStore, isLocalNonProviderFailureReason, isProviderCircuitBreakerReason, normalizeEngineId, normalizeProviderCircuitKey, resolveActorProviderCircuitKey, resolveProviderCircuitKey, ProviderCircuitBreaker, isValidExecutionIdentity, isValidTurnId, type LeafRuntimePolicy, type StatementSync, type KernelDb, type GroupCommitTx, type SpendLedgerMap, type EngineHaltInput, type EngineHaltResult, type EngineHealthRecord, type EngineResetResult, type FaultDomain, type ProviderCircuitProbeIdentity, type ProviderCircuitRecoveryNotification, type ProviderCircuitSnapshot, type ProviderCircuitState, type KernelPriorTurnRetry, type ClaimedInputRoute, type SetDrainingOptions, type SetDrainingResult, type ProviderCircuitRecoveredEvent, type ActorQuarantineEntry, type QuarantineActorResult, type QuarantinePreviewResult, type WakeupReason, type WakeupEvent, type ActiveTurn, type AcquireTurnOptions, type HeartbeatTurnOptions, type HeartbeatTurnResult, type ActiveTurnMetricsDetail, type TurnSchedulerOptions, type AcquireTurnResult, type ReleaseTurnResult, type DisconnectCleanupResult, type TurnSchedulerMetrics, type WakeupListener } from './shared.ts';

export const release_wakeup = {
  hasActiveChildTurn(this: SchedulerContext, parent: string): boolean {
    for (const id of this.activeTurns.keys()) {
      const row = this.stmtActorStatus.get(id);
      if (row?.kind === 'worker' && row.parent_id === parent) return true;
    }
    return false;
  },

  getActiveTurn(this: SchedulerContext, actorId: string): ActiveTurn | undefined { return this.activeTurns.get(actorId); },

  rejectFastAcquire(this: SchedulerContext, actorId: string, reason: 'actor_busy' | 'scheduler_draining'): AcquireTurnResult {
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
  },

  releaseTurn(this: SchedulerContext, 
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
  },

  restoreReleasedTurnOnRollback(this: SchedulerContext, previousTurn: ActiveTurn): void {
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
  },

  emitPostReleaseNotifications(this: SchedulerContext, actorId: string, now: number = Date.now(), deferCapacitySweep = false): void {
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
  },

  onConnectionClosed(this: SchedulerContext, 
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
  },

  releaseTurnIfOwned(this: SchedulerContext, 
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
  },

  logDisconnectCleanupError(this: SchedulerContext, source: string, actorId: string, err: unknown): void {
    try {
      const error = err instanceof Error ? err.message : String(err);
      this.logStream.write(
        `${JSON.stringify({ event: 'kernel.scheduler.disconnect_cleanup_error', source, actorId, error, ts: Date.now() })}\n`,
      );
    } catch {
      // Never allow log stream errors to disrupt disconnect cleanup
    }
  },

  notifyInboxEnqueued(this: SchedulerContext, 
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
  },

  notifyExternalWakeup(this: SchedulerContext, 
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
  },

  findPendingNonRootActorsForEngine(this: SchedulerContext, engine: string, now: number = Date.now()): string[] {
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
  },

  hasPendingInbox(this: SchedulerContext, actorId: string, now: number = Date.now()): boolean {
    const row = this.stmtHasPendingInbox.get(actorId, now, now - this.getSoonWakeupMs()) as { ok: number } | undefined;
    return row !== undefined;
  },

  resolveIssueNotificationTarget(this: SchedulerContext, 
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
  },
};

export type ReleaseWakeupMethods = typeof release_wakeup;

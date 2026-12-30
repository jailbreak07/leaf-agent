import { queryLiveDbEpoch } from '../../../store/src/index.ts';
import {
  isActorEngineHalted, isDispatchRelevantSyncAction, type NodeTurnDispatcherMetrics, type NodeTurnResultStore,
} from '../node-turn-routing.ts';
import type { TurnRuntime } from './runtime.ts';
import { setBoundedLru } from './bounded.ts';
import { NODE_STARTUP_GRACE_MS } from './dispatch.ts';

const DEFAULT_SYSTEM_WAKE_CLOCK_JUMP_THRESHOLD_MS = 15_000;
const DEFAULT_SYSTEM_WAKE_RECONNECT_GRACE_MS = 90_000;

const NATIVE_DATE_NOW = Date.now;

const TERMINAL_ACTOR_STATUS_SET = new Set(['exited', 'killed', 'closed']);
const CANCELLABLE_ACTOR_STATUS_SET = new Set(['exited', 'killed', 'closed', 'held']);

function extractPrunableActorIdFromSyncAction(action: {
  entity_type?: unknown; entityType?: unknown; entity_id?: unknown; entityId?: unknown; op?: unknown; payload?: unknown;
}): string | null {
  const entity = typeof action.entity_type === 'string' ? action.entity_type : typeof action.entityType === 'string' ? action.entityType : '';
  if (entity !== 'actor') return null;
  const payload = action.payload && typeof action.payload === 'object' ? (action.payload as Record<string, unknown>) : null;
  const op = typeof action.op === 'string' ? action.op.toLowerCase() : '';
  const status = typeof payload?.status === 'string' ? payload.status.toLowerCase() : '';
  if (op !== 'delete' && !TERMINAL_ACTOR_STATUS_SET.has(status)) return null;
  const rawId =
    typeof action.entity_id === 'string' ? action.entity_id
      : typeof action.entityId === 'string' ? action.entityId
        : typeof payload?.id === 'string' ? payload.id
          : '';
  const trimmed = rawId.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function createTurnPolling(runtime: TurnRuntime) {
  function hasWorkForTickTimer(): boolean {
    if (!runtime.running || runtime.stopping) return false;
    if (runtime.pendingTurnReleases.size || runtime.pendingDrains.size || runtime.dispatchedByActor.size) return true;
    if (runtime.nodeBridge.connectedNodeIds().length === 0) return false;
    return runtime.resolvePolicy().mode !== 'off';
  }

  function hasWorkForSyncTimer(): boolean {
    if (!runtime.running || runtime.stopping || !runtime.store?.getDataVersion || !runtime.store?.getSync) return false;
    if (runtime.dispatchedByActor.size > 0) return true;
    if (runtime.nodeBridge.connectedNodeIds().length === 0) return false;
    const mode = runtime.resolvePolicy().mode;
    return mode !== 'off' && mode !== 'shadow';
  }

  function syncPollingTimers(): void {
    // Keep the normal tick and sync polls stopped with zero connections. A
    // sparse safety check covers new pinned work even with no live WS events.
    const checkOffline = runtime.running && !runtime.stopping && runtime.rpcFn && runtime.store?.db &&
      !runtime.nodeBridge.connectedNodeIds().length && runtime.dispatch.workerDispatchEnabled();
    if (checkOffline && !runtime.offlineCheck) {
      runtime.offlineCheck = setTimeout(() => {
        runtime.offlineCheck = null;
        if (runtime.running && !runtime.stopping) void tickOnce();
      }, NODE_STARTUP_GRACE_MS);
      runtime.offlineCheck.unref();
    } else if (!checkOffline && runtime.offlineCheck) {
      clearTimeout(runtime.offlineCheck);
      runtime.offlineCheck = null;
    }
    const needTick = hasWorkForTickTimer();
    if (needTick && !runtime.timer) {
      runtime.timer = setInterval(() => {
        if (!runtime.running) return;
        if (runtime.pendingDrains.size) {
          runtime.leases.maybeRefreshActiveRemoteCasBlobs(runtime.now());
          runtime.receipt.resumeDrains();
        }
        if (!hasWorkForTickTimer()) {
          syncPollingTimers();
          return;
        }
        if (!runtime.pendingTurnReleases.size && !runtime.dispatchedByActor.size && !runtime.nodeBridge.connectedNodeIds().length) return;
        if (runtime.budget.shouldSkipTimerTickDueToBudgetExhaustion()) return;
        void tickOnce();
      }, runtime.tickMs);
      runtime.timer.unref?.();
    } else if (!needTick && runtime.timer) {
      clearInterval(runtime.timer);
      runtime.timer = null;
    }

    const needSync = hasWorkForSyncTimer();
    if (needSync && !runtime.syncTimer) {
      runtime.lastSyncDv = -1;
      runtime.syncTimer = setInterval(() => pollSyncActions(), runtime.syncPollMs);
      runtime.syncTimer.unref?.();
    } else if (!needSync && runtime.syncTimer) {
      clearInterval(runtime.syncTimer);
      runtime.syncTimer = null;
    }
  }

  function start(): void {
    if (runtime.running) return;
    runtime.stopping = false; runtime.running = true;
    runtime.unsubscribeLease ??= runtime.leaseView.subscribe((ev) => runtime.settlement.handleLeaseTransition(ev));
    runtime.receipt.restorePendingDrains();
    if (runtime.workspaceStore?.cas) {
      runtime.leases.trackLeaseOp(runtime.receipt.sweepOrphanUndoBlobs());
      runtime.casKeepaliveTimer = setInterval(() => {
        if (!runtime.running || runtime.stopping) return;
        if (runtime.dispatchedByActor.size === 0 && runtime.pendingDrains.size === 0) return;
        runtime.leases.touchActiveRemoteCasBlobs(runtime.now());
      }, runtime.casKeepaliveMs);
      runtime.casKeepaliveTimer.unref?.();
    }
    if (runtime.store?.getDataVersion && runtime.store?.getSync) {
      try { runtime.syncCursor = runtime.store.getLatestSyncSeq?.() ?? 0; runtime.lastSyncDv = runtime.store.getDataVersion(); } catch { /* ignore */ }
    }
    runtime.lastDbEpoch = readStoreDbEpoch();
    syncPollingTimers();
    if (runtime.nodeBridge.connectedNodeIds().length > 0) {
      let adopting = false;
      for (const nodeId of runtime.nodeBridge.connectedNodeIds()) {
        runtime.sessions.flushPendingWorkspaceCleanups(nodeId);
        if (runtime.reconnect.adoptUntrackedNodeWorktreeLeases(nodeId, { wakeOnDone: true })) adopting = true;
      }
      if (!adopting) wake();
    } else if (runtime.offlineCheck) wake();
  }

  async function stop(): Promise<void> {
    runtime.running = false; runtime.stopping = true; runtime.reschedulePending = false;
    const closingPreparations = runtime.dispatch.closePreparations();
    if (runtime.offlineCheck) clearTimeout(runtime.offlineCheck);
    runtime.offlineCheck = null;
    runtime.adoptingNodeRecheck.clear();
    for (const timer of runtime.adoptionRetries.values()) clearTimeout(timer);
    runtime.adoptionRetries.clear();
    if (runtime.timer) { clearInterval(runtime.timer); runtime.timer = null; }
    if (runtime.syncTimer) { clearInterval(runtime.syncTimer); runtime.syncTimer = null; }
    if (runtime.casKeepaliveTimer) { clearInterval(runtime.casKeepaliveTimer); runtime.casKeepaliveTimer = null; }
    for (const t of runtime.delayedWakeTimers) clearTimeout(t);
    runtime.delayedWakeTimers.clear();
    for (const t of runtime.leaseHeartbeatTimers.values()) clearInterval(t);
    runtime.leaseHeartbeatTimers.clear();
    runtime.leaseHeartbeatInFlight.clear();
    if (runtime.unsubscribeLease) { runtime.unsubscribeLease(); runtime.unsubscribeLease = null; }
    if (runtime.inFlightTickPromise) { try { await runtime.inFlightTickPromise; } catch { /* ignore */ } }
    await closingPreparations;
    if (runtime.inFlightDrains.size > 0) { await Promise.allSettled([...runtime.inFlightDrains]); }
    if (runtime.inFlightLeaseOps.size > 0) { await Promise.allSettled([...runtime.inFlightLeaseOps]); }
    for (const turnId of runtime.pendingBudgetTurns.keys()) runtime.budget.releaseTurnBudgetReservation(turnId);
    if (runtime.inFlightLeaseOps.size > 0) { await Promise.allSettled([...runtime.inFlightLeaseOps]); }
    runtime.budget.invalidateBudgetExhaustedState();
    runtime.reopenedCancelledTurnIds.clear();
    runtime.reconciledNodeWakeEpoch.clear();
    runtime.budgetBlockedNotified.clear();
    if (runtime.ownedRpcClient) await runtime.ownedRpcClient.close().catch(() => {});
  }

  function notifySystemWake(sleepMs: number, now = runtime.now()): { shiftedTurns: number; graceUntil: number } {
    const cleanSleepMs = Number.isFinite(sleepMs) ? Math.max(0, Math.floor(sleepMs)) : 0;
    const graceUntil = Math.max(runtime.wakeGraceUntil, now + DEFAULT_SYSTEM_WAKE_RECONNECT_GRACE_MS);
    if (cleanSleepMs <= 0) {
      return { shiftedTurns: 0, graceUntil: Math.max(runtime.wakeGraceUntil, now) };
    }
    runtime.wakeEpoch += 1;
    runtime.reconciledNodeWakeEpoch.clear();
    runtime.wakeGraceUntil = graceUntil;
    let shiftedTurns = 0;
    for (const rec of runtime.dispatchedByActor.values()) {
      const mutable = rec as { dispatchedAt: number; ackedAt: number | null };
      mutable.dispatchedAt = Math.min(now, rec.dispatchedAt + cleanSleepMs);
      if (rec.ackedAt !== null) {
        mutable.ackedAt = Math.min(now, rec.ackedAt + cleanSleepMs);
      }
      shiftedTurns += 1;
    }
    if (runtime.workspaceStore?.cas && (runtime.dispatchedByActor.size > 0 || runtime.pendingDrains.size > 0)) {
      runtime.leases.touchActiveRemoteCasBlobs(now);
    }
    runtime.log({
      event: 'gateway.node_turn_dispatcher.system_wake',
      ts: now,
      sleepMs: cleanSleepMs,
      shiftedTurns,
      graceUntil,
    });
    return { shiftedTurns, graceUntil };
  }

  function maybeDetectSystemWake(now: number): number {
    if (runtime.hasCustomNow || Date.now !== NATIVE_DATE_NOW || !Number.isFinite(now)) return 0;
    const monoNow = process.hrtime.bigint();
    if (runtime.lastLiveWallClockAt !== null && runtime.lastLiveMonotonicNs !== null) {
      const wallDeltaMs = now - runtime.lastLiveWallClockAt;
      const monoDeltaMs = Math.max(0, Number(monoNow - runtime.lastLiveMonotonicNs) / 1_000_000);
      runtime.lastLiveWallClockAt = now;
      runtime.lastLiveMonotonicNs = monoNow;
      const sleepDeltaMs = Math.floor(wallDeltaMs - monoDeltaMs);
      if (sleepDeltaMs >= DEFAULT_SYSTEM_WAKE_CLOCK_JUMP_THRESHOLD_MS) {
        notifySystemWake(sleepDeltaMs, now);
        return sleepDeltaMs;
      }
      return 0;
    }
    runtime.lastLiveWallClockAt = now;
    runtime.lastLiveMonotonicNs = monoNow;
    return 0;
  }

  function wake(): void {
    runtime.budgetExhaustedIdleBackoff = null;
    if (!runtime.running || runtime.stopping) return;
    syncPollingTimers();
    if (!runtime.offlineCheck && !runtime.nodeBridge.connectedNodeIds().length && !runtime.dispatchedByActor.size) return;
    if (runtime.tickInFlight) { runtime.reschedulePending = true; return; }
    void tickOnce();
  }

  function scheduleDelayedWake(delayMs: number): void {
    if (!runtime.running || runtime.stopping) return;
    const t = setTimeout(() => { runtime.delayedWakeTimers.delete(t); wake(); }, Math.max(10, Math.min(runtime.maxBackoffMs, Math.floor(delayMs))));
    t.unref?.();
    runtime.delayedWakeTimers.add(t);
  }

  function readStoreDbEpoch(): string | null {
    return queryLiveDbEpoch(runtime.store?.db);
  }

  function maybeReconcileStoreEpoch(replaySyncFromZero: boolean): boolean {
    const currentDbEpoch = readStoreDbEpoch();
    if (currentDbEpoch !== null) {
      if (runtime.lastDbEpoch === null) {
        runtime.lastDbEpoch = currentDbEpoch;
      } else if (currentDbEpoch !== runtime.lastDbEpoch) {
        onWorkspaceEpochChange(currentDbEpoch, { replaySyncFromZero, wake: false });
        return true;
      }
    }
    if (typeof runtime.store?.getLatestSyncSeq === 'function') {
      try {
        const latestSeq = runtime.store.getLatestSyncSeq();
        if (typeof latestSeq === 'number' && Number.isFinite(latestSeq) && latestSeq >= 0 && latestSeq < runtime.syncCursor) {
          onWorkspaceEpochChange(currentDbEpoch, { replaySyncFromZero, wake: false });
          return true;
        }
      } catch {
        // Ignore transient read errors.
      }
    }
    return false;
  }

  function onWorkspaceEpochChange(dbEpoch?: string | null, opts?: { replaySyncFromZero?: boolean; wake?: boolean }): void {
    runtime.dispatch.invalidatePreparations();
    const knownActors = new Set<string>(['agent1']);
    for (const actorId of runtime.dispatchedByActor.keys()) knownActors.add(actorId);
    for (const actorId of runtime.remoteSessionKeysByActor.keys()) knownActors.add(actorId);
    for (const session of runtime.remoteSessions.values()) knownActors.add(session.actorId);
    for (const actorId of runtime.stickyNodeByActor.keys()) knownActors.add(actorId);
    for (const actorId of runtime.actorBackoff.keys()) knownActors.add(actorId);
    for (const actorId of runtime.busyUntil.keys()) knownActors.add(actorId);
    for (const actorId of runtime.lastOkSeqByActor.keys()) knownActors.add(actorId);
    for (const item of runtime.turnResultsById.values()) if (item.actorId) knownActors.add(item.actorId);
    for (const item of runtime.pendingDrains.values()) if (item.actorId) knownActors.add(item.actorId);
    try {
      for (const item of runtime.turnResultStore?.list?.({ limit: 500 }) ?? []) {
        if (item.actorId) knownActors.add(item.actorId);
      }
    } catch { /* best-effort */ }
    try {
      for (const item of runtime.turnResultStore?.pendingDrains?.() ?? []) {
        if (item.actorId) knownActors.add(item.actorId);
      }
    } catch { /* best-effort */ }
    if (runtime.dispatchReads) {
      try {
        for (const id of runtime.dispatchReads.actors.listIds()) {
          if (typeof id === 'string' && id.trim()) knownActors.add(id.trim());
        }
      } catch { /* optional in mock stores */ }
    }

    const knownTurnIds = new Set<string>();
    for (const rec of runtime.dispatchedByActor.values()) knownTurnIds.add(rec.turnId);
    for (const turnId of runtime.actorByTurnId.keys()) knownTurnIds.add(turnId);
    for (const turnId of runtime.turnResultsById.keys()) knownTurnIds.add(turnId);
    for (const turnId of runtime.pendingDrains.keys()) knownTurnIds.add(turnId);
    for (const turnId of runtime.settledTurnIds.keys()) knownTurnIds.add(turnId);
    for (const turnId of runtime.kernelTurnLeases.keys()) knownTurnIds.add(turnId);

    for (const [actorId, rec] of [...runtime.dispatchedByActor.entries()]) {
      knownTurnIds.add(rec.turnId);
      runtime.leases.cancelActorTurn(actorId, 'workspace_epoch_changed', { skipBackoff: true, wake: false });
    }
    runtime.leaseView.reset('workspace_epoch_changed');
    runtime.dispatchedByActor.clear();
    runtime.resolvedCliIdByActor.clear();
    runtime.actorByTurnId.clear();
    runtime.nodeRepoSyncedCommits.clear();
    runtime.gitCommonDirByTurnId.clear();
    runtime.gitCommonDirByRoot.clear();
    for (const timer of runtime.leaseHeartbeatTimers.values()) clearInterval(timer);
    runtime.leaseHeartbeatTimers.clear();
    runtime.leaseHeartbeatInFlight.clear();

    for (const actorId of knownActors) {
      const cleanActor = actorId.trim();
      if (!cleanActor) continue;
      runtime.sessions.cleanupActorWorkspace(cleanActor, undefined, 'workspace_epoch_changed');
      try {
        runtime.turnResultStore?.deleteRemoteSession?.(cleanActor);
      } catch { /* best-effort */ }
    }

    for (const [turnId, pending] of [...runtime.pendingDrains.entries()]) {
      if (runtime.pendingUndo.has(turnId) || runtime.turnResultStore?.getHostUndo?.(turnId)) {
        try { runtime.turnResultStore?.quarantineDrain?.(pending, true); } catch { /* ignore */ }
      }
      try { runtime.turnResultStore?.finishDrain?.(turnId); } catch { /* ignore */ }
    }
    for (const turnId of knownTurnIds) {
      runtime.results.deletePersistedDispatchedTurn(turnId);
    }

    const cleanEpoch = typeof dbEpoch === 'string' && dbEpoch.trim() ? dbEpoch.trim() : readStoreDbEpoch();
    const epochAwareStore = runtime.turnResultStore as (NodeTurnResultStore & {
      onWorkspaceEpochChange?: (dbEpoch?: string) => void;
      clear?: () => void;
    }) | undefined;
    try {
      if (typeof epochAwareStore?.onWorkspaceEpochChange === 'function') {
        epochAwareStore.onWorkspaceEpochChange(cleanEpoch ?? undefined);
      } else if (typeof epochAwareStore?.clear === 'function') {
        epochAwareStore.clear();
      }
    } catch { /* best-effort */ }

    for (const turnId of runtime.pendingBudgetTurns.keys()) {
      runtime.budget.releaseTurnBudgetReservation(turnId);
    }
    runtime.budget.invalidateBudgetExhaustedState();
    runtime.pendingUndo.clear();
    runtime.pendingDrains.clear();
    runtime.preAcquireFailureBaselineEpoch.clear();
    runtime.pendingTurnReleases.clear();
    runtime.kernelTurnLeases.clear();
    runtime.remoteSessions.clear();
    runtime.remoteSessionKeysByActor.clear();
    runtime.stickyNodeByActor.clear();
    runtime.actorBackoff.clear();
    runtime.busyUntil.clear();
    runtime.lastOkSeqByActor.clear();
    runtime.blockedActorsByWorktree.clear();
    runtime.budgetBlockedNotified.clear();
    runtime.reopenedCancelledTurnIds.clear();
    runtime.reconciledNodeWakeEpoch.clear();
    runtime.turnResultsById.clear();
    runtime.settledTurnIds.clear();
    runtime.nodeRuntimeNackCooldown.clear();
    runtime.placementGrace.clear();
    runtime.revokedNodes.clear();
    delete runtime.runnableCursor.afterSeq;
    delete runtime.runnableCursor.throughSeq;

    runtime.lastDbEpoch = cleanEpoch;
    let latestSeq = 0;
    if (!opts?.replaySyncFromZero) {
      try { latestSeq = runtime.store?.getLatestSyncSeq?.() ?? 0; } catch { latestSeq = 0; }
    }
    runtime.syncCursor = Math.max(0, latestSeq);
    runtime.lastSyncDv = -1;
    runtime.log({
      event: 'gateway.node_turn_dispatcher.workspace_epoch_changed',
      ts: runtime.now(),
      ...(cleanEpoch ? { dbEpoch: cleanEpoch } : {}),
      syncCursor: runtime.syncCursor,
    });
    syncPollingTimers();
    if (opts?.wake !== false && runtime.running && !runtime.stopping) {
      wake();
    }
  }

  function pollSyncActions(): void {
    if (!runtime.running || runtime.stopping || !runtime.store?.getDataVersion || !runtime.store?.getSync) return;
    maybeDetectSystemWake(runtime.now());
    if (!hasWorkForSyncTimer()) {
      syncPollingTimers();
      return;
    }
    const mode = runtime.resolvePolicy().mode;
    try {
      const dv = runtime.store.getDataVersion();
      const epochSwitched = maybeReconcileStoreEpoch(true);
      if (!epochSwitched && dv === runtime.lastSyncDv) return;
      let shouldWake = epochSwitched;
      let hasMore = false;
      for (let pageIdx = 0; pageIdx < 5; pageIdx += 1) {
        const page = runtime.store.getSync(runtime.syncCursor, 100);
        const prevCursor = runtime.syncCursor;
        for (const action of page.actions) {
          runtime.syncCursor = Math.max(runtime.syncCursor, action.seq);
          handleCancelSyncAction(action);
          const prunableActorId = extractPrunableActorIdFromSyncAction(action);
          if (prunableActorId) runtime.sessions.forgetActor(prunableActorId);
          if (isDispatchRelevantSyncAction(action)) shouldWake = true;
        }
        if (typeof page.seq === 'number' && page.seq > runtime.syncCursor) runtime.syncCursor = page.seq;
        hasMore = page.hasMore === true && runtime.syncCursor > prevCursor;
        if (!hasMore) break;
      }
      if (!hasMore) runtime.lastSyncDv = dv;
      if (shouldWake && mode !== 'off' && mode !== 'shadow') wake();
    } catch { /* ignore transient RO SQLite read error */ }
  }

  function handleCancelSyncAction(action: {
    entity_type?: unknown; entityType?: unknown; entity_id?: unknown; entityId?: unknown; op?: unknown; payload?: unknown;
  }): void {
    if (!runtime.tickInFlight && runtime.dispatchedByActor.size === 0 && runtime.blockedActorsByWorktree.size === 0) return;
    const entity = typeof action.entity_type === 'string' ? action.entity_type : typeof action.entityType === 'string' ? action.entityType : '';
    const payload = action.payload && typeof action.payload === 'object' ? (action.payload as Record<string, unknown>) : null;
    if (entity === 'worktree_lease') {
      const op = typeof action.op === 'string' ? action.op.toLowerCase() : '';
      const status = typeof payload?.status === 'string' ? payload.status.toLowerCase() : '';
      if (op !== 'delete' && status !== 'expired' && status !== 'released') return;
      const rawLeaseId =
        typeof action.entity_id === 'string' ? action.entity_id
          : typeof action.entityId === 'string' ? action.entityId
            : typeof payload?.leaseId === 'string' ? payload.leaseId
              : '';
      const leaseId = rawLeaseId.trim();
      const payloadActorId = typeof payload?.actorId === 'string' ? payload.actorId.trim() : '';
      const payloadTurnId = typeof payload?.turnId === 'string' ? payload.turnId.trim() : '';
      const payloadWorktreePath = typeof payload?.worktreePath === 'string' ? payload.worktreePath.trim() : '';
      const rawEpoch = payload?.leaseEpoch;
      const payloadLeaseEpoch =
        typeof rawEpoch === 'number' && Number.isInteger(rawEpoch) && rawEpoch > 0 ? rawEpoch : undefined;
      const reasonSuffix =
        typeof payload?.reason === 'string' && payload.reason.trim()
          ? payload.reason.trim()
          : status || op || 'lost';
      const reason = `worktree_lease_${reasonSuffix}`;

      let matchedAny = false;
      for (const [actorId, rec] of [...runtime.dispatchedByActor.entries()]) {
        if (!rec.worktreeLease) continue;
        const matchesLeaseId = Boolean(leaseId && rec.worktreeLease.leaseId === leaseId);
        const matchesTurn = Boolean(payloadTurnId && rec.turnId === payloadTurnId);
        if (!matchesLeaseId && !matchesTurn) continue;
        if (payloadActorId && payloadActorId !== actorId) continue;
        if (payloadLeaseEpoch !== undefined && payloadLeaseEpoch < rec.worktreeLease.leaseEpoch) {
          continue;
        }
        if (payloadLeaseEpoch === undefined || payloadLeaseEpoch === rec.worktreeLease.leaseEpoch) {
          // Guard against delayed or pre-revival sync actions when the exact lease epoch is active/waiting in DB.
          const current = runtime.leases.queryWorktreeLeaseStatus(rec.worktreeLease.leaseId);
          if (
            current.state === 'found' &&
            current.leaseEpoch === rec.worktreeLease.leaseEpoch &&
            (current.status === 'active' ||
              (current.status === 'waiting_node' && (current.expiresAt <= 0 || runtime.now() < current.expiresAt)))
          ) {
            continue;
          }
        }
        if (runtime.leases.isAwaitingPostWakeNodeReconcile(actorId, rec)) {
          continue;
        }
        matchedAny = true;
        runtime.leases.cancelActorTurn(actorId, reason, { expectedTurnId: rec.turnId, skipBackoff: true, wake: true });
      }
      if (!matchedAny && payloadWorktreePath) {
        runtime.leases.unblockWorktreeWaiters(payloadWorktreePath);
      }
      return;
    }
    if (!runtime.tickInFlight && runtime.dispatchedByActor.size === 0) return;
    if (entity === 'actor') {
      const op = typeof action.op === 'string' ? action.op.toLowerCase() : '';
      const status = typeof payload?.status === 'string' ? payload.status.toLowerCase() : '';
      const isIdleReset = op !== 'delete' && status === 'idle';
      if (op !== 'delete' && !isIdleReset && !CANCELLABLE_ACTOR_STATUS_SET.has(status)) return;
      const rawId =
        typeof action.entity_id === 'string' ? action.entity_id
          : typeof action.entityId === 'string' ? action.entityId
            : typeof payload?.id === 'string' ? payload.id
              : '';
      const actorId = rawId.trim();
      if (!actorId) return;
      const rec = runtime.dispatchedByActor.get(actorId);
      if (!rec) {
        if (!isIdleReset) runtime.dispatch.cancelPreparation(actorId);
        return;
      }
      if (isIdleReset) {
        const eventTurnId =
          typeof payload?.turnId === 'string' && payload.turnId.trim() ? payload.turnId.trim() : null;
        const recoverySource =
          typeof payload?.recoverySource === 'string' && payload.recoverySource.trim()
            ? payload.recoverySource.trim()
            : null;
        // Never let a delayed idle event for a different turnId cancel a newly dispatched turn.
        if (eventTurnId !== null && eventTurnId !== rec.turnId) return;

        const lookup = runtime.leases.queryTurnAttemptStatus(actorId, rec.turnId);
        if (lookup.state === 'error') {
          // Transient SQLite read error: fail-safe keep guard and retry on subsequent ticks.
          return;
        }
        if (lookup.state === 'found') {
          if (lookup.status === 'running') {
            rec.observedKernelActive = true;
            return;
          }
          // Normal completion in flight: wait for the node's WSS turn.complete frame.
          if (lookup.status === 'completed' || lookup.status === 'committed' || lookup.status === 'released') {
            return;
          }
          // Completed remote-cas checkpoint recovering across a Kernel restart or sleep/wake window:
          // let the node finish uploading and deliver its original turn.complete frame.
          if (
            runtime.leases.isAwaitingKernelRestartCompletion(actorId, rec, undefined, lookup) ||
            runtime.leases.isAwaitingPostWakeNodeReconcile(actorId, rec, undefined, lookup)
          ) {
            return;
          }
          // Confirmed DB terminal-aborted state (interrupted/failed/exhausted/superseded) for this exact turnId.
          const reason =
            typeof payload?.reason === 'string' && payload.reason.trim()
              ? payload.reason.trim()
              : lookup.failureReason
                ? lookup.failureReason
                : `turn_attempt_${lookup.status}`;
          runtime.leases.cancelActorTurn(actorId, reason, { skipBackoff: true, wake: true });
          return;
        }

        // Fail-safe when no DB attempt row exists (e.g. remote-cas or pre-claim window):
        // ONLY cancel when the recovery event explicitly identifies THIS exact dispatched turnId.
        if (eventTurnId !== null && eventTurnId === rec.turnId && recoverySource !== null) {
          if (runtime.leases.isAwaitingPostWakeNodeReconcile(actorId, rec)) return;
          const reason =
            typeof payload?.reason === 'string' && payload.reason.trim()
              ? payload.reason.trim()
              : `actor_idle:${recoverySource}`;
          runtime.leases.cancelActorTurn(actorId, reason, { skipBackoff: true, wake: true });
        }
        return;
      }
      const reason =
        typeof payload?.reason === 'string' && payload.reason.trim()
          ? payload.reason.trim()
          : typeof payload?.holdReason === 'string' && payload.holdReason.trim()
            ? `actor_held:${payload.holdReason.trim()}`
            : `actor_${status || op}`;
      runtime.leases.cancelActorTurn(actorId, reason);
      return;
    }
    if (entity === 'inbox' && payload) {
      const urgency = typeof payload.read_urgency === 'string'
        ? payload.read_urgency
        : typeof payload.readUrgency === 'string'
          ? payload.readUrgency
          : '';
      if (urgency !== 'interrupt') return;
      const targetRaw = typeof payload.target_actor_id === 'string'
        ? payload.target_actor_id
        : typeof payload.targetActorId === 'string'
          ? payload.targetActorId
          : '';
      const actorId = targetRaw.trim();
      if (!actorId) return;
      const rec = runtime.dispatchedByActor.get(actorId);
      const rawSeq = payload.seq ?? action.entity_id ?? action.entityId;
      const seqNum = typeof rawSeq === 'number' ? rawSeq : typeof rawSeq === 'string' ? Number.parseInt(rawSeq, 10) : NaN;
      if (!rec) {
        runtime.dispatch.cancelPreparation(actorId, undefined, seqNum);
        return;
      }
      if (Number.isFinite(seqNum) && seqNum > 0) {
        if (rec.oldestInboxSeq === seqNum || rec.dispatchedInboxSeqs?.includes(seqNum)) return;
      }
      runtime.leases.cancelActorTurn(actorId, 'inbox_interrupt');
      return;
    }
    if (entity === 'engine_health' && payload && (payload.state === 'halted' || payload.state === 'halted_fatal')) {
      const engine = typeof payload.engine === 'string' ? payload.engine.trim() : '';
      const siblings = Array.isArray(payload.siblingActorIds)
        ? new Set(payload.siblingActorIds.filter((s): s is string => typeof s === 'string'))
        : null;
      const reason = engine ? `engine_halted:${engine}` : 'engine_halted';
      for (const [actorId, rec] of [...runtime.dispatchedByActor.entries()]) {
        const matchesSibling = siblings?.has(actorId) === true;
        const matchesEngine = Boolean(engine && isActorEngineHalted([rec.agentType], [engine]));
        if (matchesSibling || matchesEngine) {
          runtime.leases.cancelActorTurn(actorId, reason);
        }
      }
    }
  }

  function onKernelLiveEvent(event: unknown): void {
    if (runtime.stopping || !event || typeof event !== 'object') return;
    const ev = event as {
      kind?: unknown;
      actorId?: unknown;
      turnId?: unknown;
      text?: unknown;
      meta?: unknown;
    };
    if (ev.kind !== 'status') return;
    const meta = ev.meta && typeof ev.meta === 'object' ? (ev.meta as Record<string, unknown>) : null;
    if (meta?.interrupt === true && typeof ev.actorId === 'string' && ev.actorId.trim()) {
      const actorId = ev.actorId.trim();
      const rec = runtime.dispatchedByActor.get(actorId);
      const eventTurnId = typeof ev.turnId === 'string' && ev.turnId.trim() ? ev.turnId.trim() : undefined;
      const inboxSeq = typeof meta.inboxSeq === 'number' && Number.isFinite(meta.inboxSeq) ? meta.inboxSeq : undefined;
      if (!rec) runtime.dispatch.cancelPreparation(actorId, eventTurnId, inboxSeq);
      if (rec) {
        if (eventTurnId && rec.turnId !== eventTurnId) return;
        if (inboxSeq !== undefined && (rec.oldestInboxSeq === inboxSeq || rec.dispatchedInboxSeqs?.includes(inboxSeq))) {
          return;
        }
        const reason =
          typeof meta.reason === 'string' && meta.reason.trim()
            ? meta.reason.trim()
            : typeof ev.text === 'string' && ev.text.trim()
              ? ev.text.trim()
              : 'interrupted';
        runtime.leases.cancelActorTurn(actorId, reason);
      }
      return;
    }
    if (runtime.running) wake();
  }

  function recordActorBackoff(actorId: string, now: number, lastOldestInboxSeq: number | null, scheduleWake: boolean): void {
    const attempts = (runtime.actorBackoff.get(actorId)?.attempts ?? 0) + 1;
    const delayMs = Math.min(runtime.maxBackoffMs, runtime.baseBackoffMs * 2 ** Math.min(attempts - 1, 10));
    setBoundedLru(runtime.actorBackoff, actorId, { attempts, cooldownUntil: now + delayMs, lastOldestInboxSeq }, runtime.maxTrackedActors);
    if (scheduleWake) scheduleDelayedWake(delayMs);
  }

  function isInboxSeqStillUndrained(seq: number): boolean {
    if (!runtime.dispatchReads) return false;
    try {
      return runtime.dispatchReads.inbox.isUndrained(seq);
    } catch {
      // A transient SQLite read error is not evidence of a successful drain.
      return true;
    }
  }

  async function tickOnce(): Promise<number> {
    if (runtime.stopping) return 0;
    maybeDetectSystemWake(runtime.now());
    if (runtime.tickInFlight) { runtime.reschedulePending = true; return 0; }
    maybeReconcileStoreEpoch(false);
    // Release retries remain necessary when dispatch is off or the last node left.
    for (const [key, pending] of runtime.pendingTurnReleases) {
      if (!pending.inFlight && pending.retryAt <= runtime.now()) void runtime.leases.sendTurnRelease(key, pending);
    }
    const policy = runtime.resolvePolicy();
    if (policy.mode === 'off' || policy.mode === 'shadow') {
      if (runtime.dispatchedByActor.size > 0) runtime.leases.pruneDispatchedGuards(runtime.now());
      syncPollingTimers();
      return 0;
    }
    if (!runtime.rpcFn && !runtime.nodeBridge.connectedNodeIds().length) {
      if (runtime.dispatchedByActor.size > 0) runtime.leases.pruneDispatchedGuards(runtime.now());
      syncPollingTimers();
      return 0;
    }
    runtime.tickInFlight = true;
    const task = (async (): Promise<number> => {
      try { return await runtime.dispatch.runDispatchPass(policy); }
      catch (err) {
        runtime.lastError = err instanceof Error ? err.message : String(err);
        runtime.log({ event: 'gateway.node_turn_dispatcher.tick_error', ts: runtime.now(), error: runtime.lastError });
        return 0;
      } finally {
        runtime.tickInFlight = false; runtime.inFlightTickPromise = null;
        syncPollingTimers();
        if (runtime.reschedulePending && runtime.running && !runtime.stopping) { runtime.reschedulePending = false; void tickOnce(); }
      }
    })();
    runtime.inFlightTickPromise = task;
    return task;
  }

  function getMetrics(): NodeTurnDispatcherMetrics {
    return {
      running: runtime.running, mode: runtime.resolvePolicy().mode, dispatchedCount: runtime.dispatchedCount,
      skippedCount: runtime.skippedCount, failedDispatchCount: runtime.failedDispatchCount,
      inFlightGuardedActors: runtime.dispatchedByActor.size, stickyActors: runtime.stickyNodeByActor.size,
      backedOffActors: runtime.actorBackoff.size, nackCooledRuntimes: runtime.nodeRuntimeNackCooldown.size,
      lastDispatchedAt: runtime.lastDispatchedAt, lastError: runtime.lastError,
    };
  }

  return {
    start, stop, notifySystemWake, wake, onWorkspaceEpochChange, onKernelLiveEvent, tickOnce, getMetrics,
    pollSyncActions, handleCancelSyncAction, syncPollingTimers, scheduleDelayedWake, maybeDetectSystemWake,
    recordActorBackoff, isInboxSeqStillUndrained,
  };
}

import type { NodeTurnResultStore } from '../../node-turn-routing.ts';
import type { TurnRuntime } from '../runtime.ts';

export interface PollingEpochDeps {
  syncPollingTimers: () => void;
  wake: () => void;
}

export function createPollingEpoch(runtime: TurnRuntime, deps: PollingEpochDeps) {
  function readStoreDbEpoch(): string | null {
    return runtime.dispatchReads?.state.getLiveDbEpoch() ?? null;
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
    deps.syncPollingTimers();
    if (opts?.wake !== false && runtime.running && !runtime.stopping) {
      deps.wake();
    }
  }

  return {
    readStoreDbEpoch,
    maybeReconcileStoreEpoch,
    onWorkspaceEpochChange,
  };
}

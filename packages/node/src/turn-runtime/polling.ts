import type { NodeTurnDispatcherMetrics } from '../node-turn-routing.ts';
import type { TurnRuntime } from './runtime.ts';
import { setBoundedLru } from './bounded.ts';
import { NODE_STARTUP_GRACE_MS } from './dispatch.ts';
import { createPollingEpoch } from './polling/epoch.ts';
import { createPollingSyncActions } from './polling/sync-actions.ts';

const DEFAULT_SYSTEM_WAKE_CLOCK_JUMP_THRESHOLD_MS = 15_000;
const DEFAULT_SYSTEM_WAKE_RECONNECT_GRACE_MS = 90_000;
const NATIVE_DATE_NOW = Date.now;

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
    const checkOffline = runtime.running && !runtime.stopping && runtime.rpcFn && runtime.dispatchReads &&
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
      runtime.syncTimer = setInterval(() => syncActions.pollSyncActions(), runtime.syncPollMs);
      runtime.syncTimer.unref?.();
    } else if (!needSync && runtime.syncTimer) {
      clearInterval(runtime.syncTimer);
      runtime.syncTimer = null;
    }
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

  const epoch = createPollingEpoch(runtime, { syncPollingTimers, wake });
  const syncActions = createPollingSyncActions(runtime, {
    hasWorkForSyncTimer,
    syncPollingTimers,
    maybeDetectSystemWake,
    maybeReconcileStoreEpoch: epoch.maybeReconcileStoreEpoch,
    wake,
  });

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
    runtime.lastDbEpoch = epoch.readStoreDbEpoch();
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
    epoch.maybeReconcileStoreEpoch(false);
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
    start,
    stop,
    notifySystemWake,
    wake,
    onWorkspaceEpochChange: epoch.onWorkspaceEpochChange,
    onKernelLiveEvent: syncActions.onKernelLiveEvent,
    tickOnce,
    getMetrics,
    pollSyncActions: syncActions.pollSyncActions,
    handleCancelSyncAction: syncActions.handleCancelSyncAction,
    syncPollingTimers,
    scheduleDelayedWake,
    maybeDetectSystemWake,
    recordActorBackoff,
    isInboxSeqStillUndrained,
  };
}

import type { WorktreeLeaseHeartbeatResponse } from '../../../../kernel/src/index.ts';
import { redactSecrets } from '../../../../platform/src/index.ts';
import type { DispatchedActorRecord, DispatchedWorktreeLease } from '../../node-turn-routing.ts';
import type { TurnRuntime, PendingTurnRelease } from '../runtime.ts';
import { addBoundedSetFifo } from '../bounded.ts';
import { canonicalWorktreeKey, matchesTurnLease, type LeaseQueries } from './fencing-and-queries.ts';
import type { CasKeepalive } from './cas-keepalive.ts';

export function createLeaseLifecycle(
  runtime: TurnRuntime,
  queries: LeaseQueries,
  casKeepalive: CasKeepalive,
) {
  function trackLeaseOp(task: Promise<void>): void {
    runtime.inFlightLeaseOps.add(task);
    void task.finally(() => { runtime.inFlightLeaseOps.delete(task); });
  }

  function cancelActorTurn(
    actorId: string,
    reason = 'cancelled',
    opts?: { skipBackoff?: boolean; wake?: boolean; expectedTurnId?: string },
  ): { cancelled: boolean; turnId?: string; nodeId?: string; reason?: string } {
    const cleanActorId = actorId.trim();
    if (!cleanActorId) return { cancelled: false, reason: 'invalid_actor_id' };
    const rec = runtime.dispatchedByActor.get(cleanActorId);
    if (!rec) return runtime.dispatch.cancelPreparation(cleanActorId, opts?.expectedTurnId) ??
      { cancelled: false, reason: 'no_active_node_turn' };
    if (opts?.expectedTurnId && rec.turnId !== opts.expectedTurnId) {
      return { cancelled: false, reason: 'turn_changed' };
    }
    const lease = runtime.nodeBridge.getTurnLease(rec.turnId);
    if (lease && !matchesTurnLease(rec, lease)) {
      const mismatchReason = lease.nodeId !== rec.nodeId ? 'node_mismatch' : 'stale_epoch';
      return { cancelled: false, turnId: rec.turnId, nodeId: rec.nodeId, reason: mismatchReason };
    }
    const cleanReason = reason.trim() || 'cancelled';
    if (opts?.skipBackoff === true) runtime.skipBackoffCancelTurns.add(rec.turnId);
    let bridgeResult: { cancelled?: boolean; reason?: string } | undefined;
    try {
      bridgeResult =
        typeof runtime.nodeBridge.cancelTurn === 'function'
          ? (runtime.nodeBridge.cancelTurn(rec.nodeId, rec.turnId, cleanReason, rec.leaseEpoch) as
              | { cancelled?: boolean; reason?: string }
              | undefined)
          : undefined;
    } finally {
      if (opts?.skipBackoff === true) runtime.skipBackoffCancelTurns.delete(rec.turnId);
    }
    if (bridgeResult?.cancelled === false &&
        (bridgeResult.reason === 'node_mismatch' || bridgeResult.reason === 'stale_epoch')) {
      return { cancelled: false, turnId: rec.turnId, nodeId: rec.nodeId, reason: bridgeResult.reason };
    }
    if (runtime.dispatchedByActor.get(cleanActorId)?.turnId === rec.turnId) {
      runtime.settlement.settleGuardedTurn(
        cleanActorId,
        rec,
        'cancelled',
        cleanReason,
        runtime.now(),
        opts?.wake === true,
        undefined,
        opts?.skipBackoff === true,
      );
    }
    runtime.log({
      event: 'gateway.node_turn_dispatcher.turn_cancelled',
      ts: runtime.now(),
      actorId: cleanActorId,
      nodeId: rec.nodeId,
      turnId: rec.turnId,
      reason: cleanReason,
    });
    return { cancelled: true, turnId: rec.turnId, nodeId: rec.nodeId };
  }

  function cancelNodeTurns(
    nodeId: string,
    reason = 'node_cancelled',
  ): Array<{ actorId?: string; turnId: string; cancelled: boolean }> {
    const cleanNodeId = nodeId.trim();
    if (!cleanNodeId) return [];
    const cleanReason = reason.trim() || 'node_cancelled';
    runtime.dispatch.invalidatePreparations(cleanNodeId);
    // This is the authenticated revoke route, including revocation of an
    // already disconnected node. Never trust a peer-supplied close reason.
    const revoked = cleanReason === 'credential_revoked';
    if (revoked) addBoundedSetFifo(runtime.revokedNodes, cleanNodeId, runtime.maxTrackedActors);
    const results: Array<{ actorId?: string; turnId: string; cancelled: boolean }> = [];
    const handledTurnIds = new Set<string>();
    for (const [actorId, rec] of [...runtime.dispatchedByActor.entries()]) {
      if (rec.nodeId !== cleanNodeId) continue;
      handledTurnIds.add(rec.turnId);
      const res = cancelActorTurn(actorId, cleanReason, { expectedTurnId: rec.turnId, skipBackoff: revoked });
      results.push({ actorId, turnId: rec.turnId, cancelled: res.cancelled });
    }
    if (typeof runtime.nodeBridge.cancelTurn === 'function') {
      for (const lease of runtime.leaseView.listActive(cleanNodeId)) {
        if (handledTurnIds.has(lease.turnId)) continue;
        handledTurnIds.add(lease.turnId);
        const res = runtime.nodeBridge.cancelTurn(cleanNodeId, lease.turnId, cleanReason, lease.leaseEpoch) as
          | { cancelled?: boolean }
          | undefined;
        results.push({ turnId: lease.turnId, cancelled: res?.cancelled !== false });
      }
    }
    if (revoked) {
      runtime.dispatch.holdIdleWorkersOnRevokedNode(cleanNodeId);
      runtime.polling.wake();
    }
    return results;
  }

  function heartbeatRemoteTurn(
    actorId: string,
    rec: DispatchedActorRecord,
    opts?: { progressObserved?: boolean },
  ): void {
    if (rec.transportMode !== 'remote-cas' || !rec.kernelTurnLeaseEpoch || !runtime.rpcFn || runtime.stopping) return;
    if (queries.isAwaitingKernelRestartCompletion(actorId, rec) || queries.isAwaitingPostWakeNodeReconcile(actorId, rec)) return;
    const progressObserved = opts?.progressObserved !== false;
    trackLeaseOp(runtime.rpcFn<{ ok: boolean; reason?: string }>({
      op: 'turn.heartbeat', actorId, turnId: rec.turnId,
      leaseEpoch: rec.kernelTurnLeaseEpoch, remoteNodeId: rec.nodeId,
      progressObserved,
    }).then(res => {
      if (res?.ok !== false || runtime.stopping || runtime.dispatchedByActor.get(actorId) !== rec) return;
      if (queries.isAwaitingKernelRestartCompletion(actorId, rec) || queries.isAwaitingPostWakeNodeReconcile(actorId, rec)) return;
      runtime.log({ event: 'gateway.node_turn_dispatcher.turn_heartbeat_rejected',
        ts: runtime.now(), actorId, turnId: rec.turnId, reason: res.reason });
      cancelActorTurn(actorId, 'kernel_turn_' + (res.reason ?? 'not_owned'), {
        expectedTurnId: rec.turnId, skipBackoff: true, wake: true,
      });
    }, err => runtime.log({
      event: 'gateway.node_turn_dispatcher.turn_heartbeat_error',
      ts: runtime.now(), actorId, turnId: rec.turnId, error: String(err),
    })));
  }

  function sendTurnRelease(key: string, pending: PendingTurnRelease): Promise<void> {
    const rpc = runtime.rpcFn!;
    const task = Promise.resolve()
      .then(() => rpc(pending.request))
      .then(
        () => {
          // A definitive not_active/not_owned also settles a lost reply.
          runtime.pendingTurnReleases.delete(key);
          if (pending.request.failureReason === 'credential_revoked') runtime.polling.wake();
        },
        (err) => {
          pending.inFlight = null;
          pending.failures++;
          const delay = runtime.baseBackoffMs * 2 ** Math.min(pending.failures - 1, 10);
          pending.retryAt = runtime.now() + Math.min(runtime.maxBackoffMs, delay);
          runtime.polling.syncPollingTimers();
          const { actorId, turnId, leaseEpoch, outcome } = pending.request;
          runtime.log({
            event: 'gateway.node_turn_dispatcher.turn_release_error',
            ts: runtime.now(), actorId, turnId, leaseEpoch, outcome,
            error: err instanceof Error ? err.message : String(err),
          });
        },
      );
    pending.inFlight = task;
    trackLeaseOp(task);
    return task;
  }

  function releaseKernelTurnLease(
    actorId: string,
    turnId: string,
    outcome: 'released' | 'failed' | 'interrupted',
    failureReason?: string,
  ): Promise<void> {
    const lease = runtime.kernelTurnLeases.get(turnId);
    if (!lease || !runtime.rpcFn) return Promise.resolve();
    // Retiring leases must not authorize writeback. Keep their exact epochs
    // separately, since recovery can grant a new epoch for the same turnId.
    runtime.kernelTurnLeases.delete(turnId);
    const key = `${turnId}:${lease.leaseEpoch}`;
    const existing = runtime.pendingTurnReleases.get(key);
    if (existing) return existing.inFlight ?? Promise.resolve();
    const cleanReason =
      typeof failureReason === 'string' && failureReason.trim().length > 0
        ? redactSecrets(failureReason.trim()).slice(0, 500)
        : undefined;
    const pending: PendingTurnRelease = {
      request: {
        op: 'turn.release', actorId: lease.actorId || actorId, turnId, leaseEpoch: lease.leaseEpoch, outcome,
        ...(cleanReason ? { failureReason: cleanReason } : {}),
      },
      inFlight: null, failures: 0, retryAt: 0,
    };
    runtime.pendingTurnReleases.set(key, pending);
    return sendTurnRelease(key, pending);
  }

  function stopWorktreeLeaseHeartbeat(turnId: string): void {
    const timer = runtime.leaseHeartbeatTimers.get(turnId);
    if (timer) { clearInterval(timer); runtime.leaseHeartbeatTimers.delete(turnId); }
    runtime.leaseHeartbeatInFlight.delete(turnId);
  }

  function unblockWorktreeWaiters(worktreePath: string): void {
    const wtKey = canonicalWorktreeKey(worktreePath);
    const waiters = runtime.blockedActorsByWorktree.get(wtKey);
    if (!waiters || waiters.size === 0) return;
    runtime.blockedActorsByWorktree.delete(wtKey);
    for (const waiterActorId of waiters) {
      runtime.actorBackoff.delete(waiterActorId);
    }
    if (runtime.running && !runtime.stopping) runtime.polling.wake();
  }

  function stopAndReleaseWorktreeLease(
    turnId: string,
    lease: DispatchedWorktreeLease | undefined,
    reason: string,
  ): void {
    stopWorktreeLeaseHeartbeat(turnId);
    if (!lease || !runtime.rpcFn) return;
    const rpc = runtime.rpcFn;
    const wtKey = canonicalWorktreeKey(lease.worktreePath);
    let pendingSet = runtime.pendingWorktreeReleases.get(wtKey);
    if (!pendingSet) {
      pendingSet = new Set();
      runtime.pendingWorktreeReleases.set(wtKey, pendingSet);
    }
    const task: Promise<void> = Promise.resolve()
      .then(() =>
        rpc({
          op: 'worktree_lease.release',
          leaseId: lease.leaseId,
          leaseEpoch: lease.leaseEpoch,
        }),
      )
      .then(
        () => undefined,
        (err) => {
          runtime.log({
            event: 'gateway.node_turn_dispatcher.worktree_lease_release_error',
            ts: runtime.now(), turnId, leaseId: lease.leaseId, leaseEpoch: lease.leaseEpoch, reason,
            error: err instanceof Error ? err.message : String(err),
          });
        },
      )
      .finally(() => {
        const current = runtime.pendingWorktreeReleases.get(wtKey);
        if (current) {
          current.delete(task);
          if (current.size === 0) runtime.pendingWorktreeReleases.delete(wtKey);
        }
        unblockWorktreeWaiters(lease.worktreePath);
      });
    pendingSet.add(task);
    trackLeaseOp(task);
  }

  function startWorktreeLeaseHeartbeat(
    actorId: string,
    turnId: string,
    nodeId: string,
    lease: DispatchedWorktreeLease,
  ): void {
    if (!runtime.rpcFn) return;
    stopWorktreeLeaseHeartbeat(turnId);
    const rpc = runtime.rpcFn;
    const timer = setInterval(() => {
      if (runtime.stopping || runtime.dispatchedByActor.get(actorId)?.turnId !== turnId) {
        stopWorktreeLeaseHeartbeat(turnId);
        return;
      }
      // Keep active Remote-CAS blobs fresh even if the node is temporarily disconnected.
      casKeepalive.maybeRefreshActiveRemoteCasBlobs(runtime.now());
      if (runtime.leaseHeartbeatInFlight.has(turnId)) return;
      // Preserve Kernel `waiting_node` while disconnected; resume once node reconnects and reconciles.
      const wssLease = runtime.nodeBridge.getTurnLease(turnId);
      if (wssLease && wssLease.state !== 'connected') return;
      if (!runtime.nodeBridge.connectedNodeIds().includes(nodeId)) return;

      runtime.leaseHeartbeatInFlight.add(turnId);
      const task = (async () => {
        try {
          const hbRes = await rpc<WorktreeLeaseHeartbeatResponse>({
            op: 'worktree_lease.heartbeat',
            leaseId: lease.leaseId,
            leaseEpoch: lease.leaseEpoch,
            ttlMs: lease.ttlMs,
          });
          if (hbRes && hbRes.ok === false) {
            const activeRec = runtime.dispatchedByActor.get(actorId);
            if (activeRec?.turnId !== turnId || activeRec.nodeId !== nodeId ||
                activeRec.worktreeLease?.leaseId !== lease.leaseId ||
                activeRec.worktreeLease.leaseEpoch !== lease.leaseEpoch ||
                queries.isAwaitingPostWakeNodeReconcile(actorId, activeRec)) {
              return;
            }
            stopWorktreeLeaseHeartbeat(turnId);
            runtime.log({
              event: 'gateway.node_turn_dispatcher.worktree_lease_lost',
              ts: runtime.now(), actorId, nodeId, turnId,
              leaseId: lease.leaseId, leaseEpoch: lease.leaseEpoch, reason: hbRes.reason,
            });
            if (runtime.dispatchedByActor.get(actorId)?.turnId === turnId) {
              cancelActorTurn(actorId, `worktree_lease_${hbRes.reason}`, {
                expectedTurnId: turnId,
                skipBackoff: true,
                wake: true,
              });
            }
          }
        } catch (err) {
          runtime.log({
            event: 'gateway.node_turn_dispatcher.worktree_lease_heartbeat_error',
            ts: runtime.now(), actorId, nodeId, turnId, leaseId: lease.leaseId,
            error: err instanceof Error ? err.message : String(err),
          });
        } finally {
          runtime.leaseHeartbeatInFlight.delete(turnId);
        }
      })();
      trackLeaseOp(task);
    }, runtime.worktreeLeaseHeartbeatMs);
    timer.unref?.();
    runtime.leaseHeartbeatTimers.set(turnId, timer);
  }

  function onTurnReleased(turnId: string): void {
    const actorId = runtime.actorByTurnId.get(turnId);
    if (!actorId) {
      runtime.budget.releaseTurnBudgetReservation(turnId);
      return;
    }
    runtime.actorByTurnId.delete(turnId);
    const rec = runtime.dispatchedByActor.get(actorId);
    if (rec?.turnId === turnId) {
      runtime.dispatchedByActor.delete(actorId);
      runtime.resolvedCliIdByActor.delete(actorId);
      runtime.budget.releaseTurnBudgetReservation(turnId);
      stopAndReleaseWorktreeLease(turnId, rec.worktreeLease, 'turn_released');
      void releaseKernelTurnLease(actorId, turnId, 'released', 'turn_released');
    }
  }

  function applyNodeNackCooldown(actorId: string, rec: DispatchedActorRecord, _reason: string, now: number): void {
    if (runtime.dispatchedByActor.get(actorId)?.turnId === rec.turnId) {
      runtime.dispatchedByActor.delete(actorId);
      runtime.resolvedCliIdByActor.delete(actorId);
    }
    runtime.actorByTurnId.delete(rec.turnId);
    runtime.budget.releaseTurnBudgetReservation(rec.turnId);
    runtime.results.deletePersistedDispatchedTurn(rec.turnId);
    stopAndReleaseWorktreeLease(rec.turnId, rec.worktreeLease, 'node_nack');
    void releaseKernelTurnLease(actorId, rec.turnId, 'released', `node_nack:${_reason}`);
    const currentNode = runtime.nodeBridge.getNode?.(rec.nodeId) ?? runtime.nodeBridge.listNodes().find((n) => n.nodeId === rec.nodeId);
    const nackedAtNodeLastSeenAt = Math.max(rec.nodeLastSeenAt, currentNode?.lastSeenAt ?? 0, now);
    runtime.nodeRuntimeNackCooldown.set(`${rec.nodeId}\0${rec.agentType}`, { cooldownUntil: now + runtime.nackCooldownMs, nackedAtNodeLastSeenAt });
    if (runtime.nodeBridge.connectedNodeIds().some((id) => id !== rec.nodeId)) runtime.polling.wake();
    else runtime.polling.scheduleDelayedWake(runtime.nackCooldownMs);
  }

  return {
    trackLeaseOp,
    cancelActorTurn,
    cancelNodeTurns,
    heartbeatRemoteTurn,
    sendTurnRelease,
    releaseKernelTurnLease,
    stopWorktreeLeaseHeartbeat,
    unblockWorktreeWaiters,
    stopAndReleaseWorktreeLease,
    startWorktreeLeaseHeartbeat,
    onTurnReleased,
    applyNodeNackCooldown,
  };
}

export type LeaseLifecycle = ReturnType<typeof createLeaseLifecycle>;

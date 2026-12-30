import type { TurnRuntime } from '../runtime.ts';
import { createLeaseQueries } from './fencing-and-queries.ts';
import { createCasKeepalive } from './cas-keepalive.ts';
import { createLeaseLifecycle } from './release-and-heartbeat.ts';
import { createLeaseProgressAndReconcile } from './progress-and-reconcile.ts';

export function createTurnLeases(runtime: TurnRuntime) {
  const queries = createLeaseQueries(runtime);
  const casKeepalive = createCasKeepalive(runtime);
  const lifecycle = createLeaseLifecycle(runtime, queries, casKeepalive);
  const progress = createLeaseProgressAndReconcile(runtime, queries, lifecycle);

  return {
    getActiveActorTurn: queries.getActiveActorTurn,
    getDispatchedTurnSummary: queries.getDispatchedTurnSummary,
    getDispatchedTurnOwnership: queries.getDispatchedTurnOwnership,
    cancelActorTurn: lifecycle.cancelActorTurn,
    cancelNodeTurns: lifecycle.cancelNodeTurns,
    onNodeHeartbeat: progress.onNodeHeartbeat,
    onTurnAck: progress.onTurnAck,
    onTurnProgress: progress.onTurnProgress,
    onTurnReleased: lifecycle.onTurnReleased,
    touchActiveRemoteCasBlobs: casKeepalive.touchActiveRemoteCasBlobs,
    resolveNoProgressTimeoutMs: queries.resolveNoProgressTimeoutMs,
    pruneDispatchedGuards: progress.pruneDispatchedGuards,
    stopAndReleaseWorktreeLease: lifecycle.stopAndReleaseWorktreeLease,
    releaseKernelTurnLease: lifecycle.releaseKernelTurnLease,
    queryRunningTurnAttemptByTurnId: queries.queryRunningTurnAttemptByTurnId,
    queryRecoverableKernelRestartAttemptByTurnId: queries.queryRecoverableKernelRestartAttemptByTurnId,
    ensureKernelTurnLeaseTracked: queries.ensureKernelTurnLeaseTracked,
    stopWorktreeLeaseHeartbeat: lifecycle.stopWorktreeLeaseHeartbeat,
    heartbeatRemoteTurn: lifecycle.heartbeatRemoteTurn,
    touchTurnCasBlobs: casKeepalive.touchTurnCasBlobs,
    startWorktreeLeaseHeartbeat: lifecycle.startWorktreeLeaseHeartbeat,
    trackLeaseOp: lifecycle.trackLeaseOp,
    applyNodeNackCooldown: lifecycle.applyNodeNackCooldown,
    clearRemoteLiveContextTelemetry: progress.clearRemoteLiveContextTelemetry,
    emitRemoteLiveEvent: progress.emitRemoteLiveEvent,
    resolveLostWorktreeLeaseReason: queries.resolveLostWorktreeLeaseReason,
    queryWorktreeLeaseStatus: queries.queryWorktreeLeaseStatus,
    queryTurnAttemptStatus: queries.queryTurnAttemptStatus,
    queryActiveTurnAttemptId: queries.queryActiveTurnAttemptId,
    queryLatestTurnAttemptId: queries.queryLatestTurnAttemptId,
    touchOutputReceiptBlobs: casKeepalive.touchOutputReceiptBlobs,
    maybeRefreshActiveRemoteCasBlobs: casKeepalive.maybeRefreshActiveRemoteCasBlobs,
    isAwaitingPostWakeNodeReconcile: queries.isAwaitingPostWakeNodeReconcile,
    unblockWorktreeWaiters: lifecycle.unblockWorktreeWaiters,
    isAwaitingKernelRestartCompletion: queries.isAwaitingKernelRestartCompletion,
    sendTurnRelease: lifecycle.sendTurnRelease,
    awaitingTurnReport: queries.awaitingTurnReport,
  };
}

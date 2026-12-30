import type { RecoverableKernelRestartRemoteAttempt } from '../../../../kernel/src/index.ts';
import { isActiveLeaseState, type TurnLeaseRecord } from '../../lease-state.ts';
import { canonicalizeExistingRootPrefix } from '../../../../platform/src/index.ts';
import type { DispatchedActorRecord, DispatchedWorktreeLease } from '../../node-turn-routing.ts';
import type { TurnRuntime } from '../runtime.ts';

const RECOVERABLE_REMOTE_COMPLETION_SOURCES = new Set([
  'kernel_restart',
  'turn_lease_expired',
  'runner_disconnect',
  'runner_drain',
]);

const RECOVERABLE_REMOTE_COMPLETION_REASONS = new Set([
  'kernel_restart_mid_turn',
  'kernel_restart_orphan_sweep',
  'turn_lease_expired_mid_turn',
  'runner_disconnected_mid_turn',
  'runner_disconnected_during_drain',
  'node_disconnected',
  'turn_timeout',
  'turn_ack_timeout',
  'claim_grace_pruned',
  'adopted_lease_missing',
  'adopted_already_cancelled',
  'kernel_attempt_interrupted',
  'turn_attempt_interrupted',
  'kernel_turn_inactive',
  'kernel_turn_not_owned',
  'kernel_turn_turn_not_owned',
  'kernel_turn_lease_expired',
  'kernel_turn_attempt_already_settled',
  'kernel_reconcile:lease_expired',
  'kernel_reconcile:already_cancelled',
  'kernel_reconcile:unknown_turn',
  'actor_idle:kernel_restart',
  'actor_idle:turn_lease_expired',
  'actor_idle:runner_disconnect',
  'actor_idle:runner_drain',
]);

export function isRecoverableRemoteAttemptInterruption(recoverySource: unknown, failureReason: unknown): boolean {
  const src = typeof recoverySource === 'string' ? recoverySource.trim() : '';
  if (src !== '' && !RECOVERABLE_REMOTE_COMPLETION_SOURCES.has(src)) return false;
  const reason = typeof failureReason === 'string' ? failureReason.trim() : '';
  if (!reason) return false;
  return RECOVERABLE_REMOTE_COMPLETION_REASONS.has(reason) || reason.startsWith('worktree_lease_');
}

export const canonicalWorktreeKey = canonicalizeExistingRootPrefix;

export interface TurnAttemptStatus {
  readonly state: 'found';
  readonly status: string;
  readonly failureReason: string | null;
  readonly recoverySource: string | null;
  readonly settledAt: number | null;
}

// Kernel groups plain releases, interruptions and superseded attempts
// under already_cancelled. Stops and recovery are terminal fences too.
function isPlainLocalRelease(
  dispatch: Pick<DispatchedActorRecord, 'transportMode' | 'worktreeLease'>,
  attempt: TurnAttemptStatus,
): boolean {
  return dispatch.transportMode !== 'remote-cas' && !dispatch.worktreeLease &&
    attempt.status === 'released' && !attempt.failureReason && !attempt.recoverySource;
}

function withinDisconnectGrace(lease: TurnLeaseRecord, now: number): boolean {
  return lease.state === 'grace_disconnected' && lease.graceExpiresAt !== null && now < lease.graceExpiresAt;
}

/** The transport epoch fences reused turn IDs, including local-fs turns
 * without a worktree lease. Never compare it to the Kernel attempt epoch. */
export function matchesTurnLease(
  owner: { turnId: string; nodeId: string; leaseEpoch?: number },
  report: { turnId: string; nodeId?: string; leaseEpoch?: number },
): boolean {
  return owner.turnId === report.turnId &&
    (report.nodeId === undefined || owner.nodeId === report.nodeId) &&
    (owner.leaseEpoch === undefined || report.leaseEpoch === undefined || owner.leaseEpoch === report.leaseEpoch);
}

export function createLeaseQueries(runtime: TurnRuntime) {
  function getActiveActorTurn(
    actorId: string,
    includeInputs = false,
  ): { turnId: string; nodeId: string; issueId?: string; startedAt?: number; inboxSeqs?: number[] } | null {
    const cleanActorId = actorId.trim();
    if (!cleanActorId) return null;
    const rec = runtime.dispatchedByActor.get(cleanActorId);
    if (!rec) return null;
    const seqs = includeInputs && rec.transportMode === 'remote-cas'
      ? rec.dispatchedInboxSeqs ?? (rec.oldestInboxSeq !== null ? [rec.oldestInboxSeq] : []) : [];
    return {
      turnId: rec.turnId,
      nodeId: rec.nodeId,
      ...(rec.issueId ? { issueId: rec.issueId } : {}),
      startedAt: rec.dispatchedAt,
      ...(seqs.length ? { inboxSeqs: [...seqs] } : {}),
    };
  }

  function getDispatchedTurnSummary(
    turnId: string,
  ): { actorId: string; nodeId: string; issueId?: string; startedAt: number } | null {
    const cleanTurnId = turnId.trim();
    if (!cleanTurnId) return null;
    const actorId = runtime.actorByTurnId.get(cleanTurnId);
    const rec = actorId ? runtime.dispatchedByActor.get(actorId) : undefined;
    if (actorId && rec && rec.turnId === cleanTurnId) {
      return {
        actorId,
        nodeId: rec.nodeId,
        ...(rec.issueId ? { issueId: rec.issueId } : {}),
        startedAt: rec.dispatchedAt,
      };
    }
    const persisted = runtime.results.getPersistedDispatchedTurn(cleanTurnId);
    if (persisted?.actorId && persisted.nodeId) {
      return {
        actorId: persisted.actorId,
        nodeId: persisted.nodeId,
        ...(persisted.issueId ? { issueId: persisted.issueId } : {}),
        startedAt: persisted.dispatchedAt,
      };
    }
    return null;
  }

  function queryWorktreeLeaseStatus(
    leaseId: string,
  ):
    | {
        readonly state: 'found';
        readonly status: string;
        readonly leaseEpoch: number;
        readonly expiresAt: number;
      }
    | { readonly state: 'missing' }
    | { readonly state: 'unavailable' }
    | { readonly state: 'error' } {
    if (!runtime.dispatchReads) return { state: 'unavailable' };
    try {
      const row = runtime.dispatchReads.worktreeLeases.getStatus(leaseId);
      if (!row || typeof row.status !== 'string' || !row.status.trim()) return { state: 'missing' };
      const leaseEpoch = Number(row.lease_epoch);
      const expiresAt = Number(row.expires_at);
      return {
        state: 'found',
        status: row.status.trim().toLowerCase(),
        leaseEpoch: Number.isFinite(leaseEpoch) ? leaseEpoch : 0,
        expiresAt: Number.isFinite(expiresAt) ? expiresAt : 0,
      };
    } catch {
      return { state: 'error' };
    }
  }

  function resolveLostWorktreeLeaseReason(
    worktreeLease: DispatchedWorktreeLease,
    now: number,
  ): string | null {
    const lookup = queryWorktreeLeaseStatus(worktreeLease.leaseId);
    if (lookup.state !== 'found') return null;
    if (lookup.status === 'expired') return 'worktree_lease_expired';
    if (lookup.status === 'released') return 'worktree_lease_released';
    if (lookup.leaseEpoch > worktreeLease.leaseEpoch) return 'worktree_lease_stale_epoch';
    // Once a disconnected `waiting_node` worktree lease passes its Kernel expires_at,
    // any concurrent acquire can inline-expire and reuse the worktree immediately.
    if (lookup.status === 'waiting_node' && lookup.expiresAt > 0 && now >= lookup.expiresAt) {
      return 'worktree_lease_expired';
    }
    return null;
  }

  function queryTurnAttemptStatus(
    actorId: string,
    turnId: string,
  ):
    | TurnAttemptStatus
    | { readonly state: 'missing' }
    | { readonly state: 'unavailable' }
    | { readonly state: 'error' } {
    if (!runtime.dispatchReads) return { state: 'unavailable' };
    try {
      const row = runtime.dispatchReads.turnAttempts.getStatus(actorId, turnId);
      if (!row || typeof row.status !== 'string' || !row.status.trim()) return { state: 'missing' };
      return {
        state: 'found',
        status: row.status.trim().toLowerCase(),
        failureReason: typeof row.failure_reason === 'string' && row.failure_reason.trim() ? row.failure_reason.trim() : null,
        recoverySource: typeof row.recovery_source === 'string' && row.recovery_source.trim() ? row.recovery_source.trim() : null,
        settledAt: typeof row.settled_at === 'number' && Number.isFinite(row.settled_at) ? row.settled_at : null,
      };
    } catch {
      return { state: 'error' };
    }
  }

  function getDispatchedTurnOwnership(turnId: string): { nodeId?: string; leaseEpoch?: number; releasedLocally?: boolean } | null {
    const cleanTurnId = turnId.trim();
    if (!cleanTurnId) return null;
    const actorId = runtime.actorByTurnId.get(cleanTurnId);
    const rec = actorId ? runtime.dispatchedByActor.get(actorId) : undefined;
    const active = rec?.turnId === cleanTurnId ? rec : undefined;
    const persisted = active
      ? undefined
      : (runtime.results.getPersistedDispatchedTurn(cleanTurnId) ?? runtime.reconnect.recoverCancelledRemoteTurnMeta(cleanTurnId) ?? undefined);
    const dispatch = active ?? persisted;
    const dispatchActorId = active ? actorId : persisted?.actorId;
    if (!dispatch || !dispatchActorId) return null;
    const lease = runtime.nodeBridge.getTurnLease(cleanTurnId);
    const leaseEpoch = active ? active.leaseEpoch ?? active.worktreeLease?.leaseEpoch ?? lease?.leaseEpoch : persisted?.leaseEpoch;
    const attempt = dispatch.transportMode !== 'remote-cas' && !active?.worktreeLease
      ? queryTurnAttemptStatus(dispatchActorId, cleanTurnId) : undefined;
    return {
      ...(dispatch.nodeId ? { nodeId: dispatch.nodeId } : {}),
      ...(leaseEpoch !== undefined ? { leaseEpoch } : {}),
      ...(attempt?.state === 'found' && isPlainLocalRelease(dispatch, attempt) &&
        (!lease || lease.state === 'connected' || withinDisconnectGrace(lease, runtime.now()))
        ? { releasedLocally: true } : {}),
    };
  }

  function resolveNoProgressTimeoutMs(rec: DispatchedActorRecord): number {
    // Local-fs turns have a direct process lifecycle and their own TurnWatchdog.
    // This lease heartbeat timeout is exclusively a remote WebSocket safeguard.
    if (rec.transportMode !== 'remote-cas') return 0;
    if (runtime.remoteNoProgressTimeoutMs <= 0) return 0;
    const base =
      rec.effort === 'persistent'
        ? Math.max(runtime.remoteNoProgressTimeoutMs, 40 * 60_000)
        : runtime.remoteNoProgressTimeoutMs;
    const effectiveMax = rec.maxDurationMs ?? runtime.maxTurnDurationMs;
    return effectiveMax > 0 ? Math.min(base, effectiveMax) : base;
  }

  function queryTurnAttemptId(
    actorId: string,
    onlyRunning: boolean,
  ):
    | { readonly state: 'found'; readonly turnId: string; readonly leaseEpoch: number }
    | { readonly state: 'missing' }
    | { readonly state: 'unavailable' }
    | { readonly state: 'error' } {
    if (!runtime.dispatchReads) return { state: 'unavailable' };
    try {
      const row = runtime.dispatchReads.turnAttempts.getLatest(actorId, onlyRunning ? 'running' : 'all');
      if (!row || typeof row.turn_id !== 'string' || !row.turn_id.trim()) return { state: 'missing' };
      const leaseEpoch = Number(row.lease_epoch);
      return {
        state: 'found',
        turnId: row.turn_id.trim(),
        leaseEpoch: Number.isFinite(leaseEpoch) && leaseEpoch > 0 ? Math.trunc(leaseEpoch) : 0,
      };
    } catch {
      return { state: 'error' };
    }
  }

  function queryActiveTurnAttemptId(actorId: string) {
    return queryTurnAttemptId(actorId, true);
  }

  function queryLatestTurnAttemptId(actorId: string) {
    return queryTurnAttemptId(actorId, false);
  }

  function queryRunningTurnAttemptByTurnId(
    turnId: string,
  ): { readonly actorId: string; readonly leaseEpoch: number; readonly startedAt: number } | null {
    if (!runtime.dispatchReads) return null;
    try {
      const row = runtime.dispatchReads.turnAttempts.getRunningByTurn(turnId);
      if (!row || typeof row.actor_id !== 'string' || !row.actor_id.trim()) return null;
      const leaseEpoch = Number(row.lease_epoch);
      if (!Number.isInteger(leaseEpoch) || leaseEpoch <= 0) return null;
      const startedAt = Number(row.started_at);
      return {
        actorId: row.actor_id.trim(),
        leaseEpoch,
        startedAt: Number.isFinite(startedAt) && startedAt > 0 ? Math.floor(startedAt) : runtime.now(),
      };
    } catch {
      return null;
    }
  }

  function queryRecoverableKernelRestartAttemptByTurnId(
    turnId: string,
    nodeId: string,
    actorId?: string,
  ): RecoverableKernelRestartRemoteAttempt | null {
    if (!runtime.findRecoverableKernelRestartAttempt) return null;
    try {
      return runtime.findRecoverableKernelRestartAttempt(
        { turnId, remoteNodeId: nodeId, ...(actorId ? { actorId } : {}) },
        runtime.now(),
      );
    } catch {
      return null;
    }
  }

  function isAwaitingKernelRestartCompletion(
    actorId: string,
    rec: Pick<DispatchedActorRecord, 'turnId' | 'nodeId' | 'transportMode'>,
    lease = runtime.nodeBridge.getTurnLease(rec.turnId),
    lookup?: TurnAttemptStatus,
  ): boolean {
    if (rec.transportMode !== 'remote-cas') return false;
    if (!lease || !isActiveLeaseState(lease.state) || lease.completing !== true || lease.nodeId !== rec.nodeId) {
      return false;
    }
    if (lookup && lookup.status !== 'interrupted') {
      return false;
    }
    return queryRecoverableKernelRestartAttemptByTurnId(rec.turnId, rec.nodeId, actorId) !== null;
  }

  function isAwaitingPostWakeNodeReconcile(
    actorId: string,
    rec: Pick<DispatchedActorRecord, 'turnId' | 'nodeId' | 'transportMode'>,
    lease = runtime.nodeBridge.getTurnLease(rec.turnId),
    lookup?: TurnAttemptStatus,
    now = runtime.now(),
  ): boolean {
    if (rec.transportMode !== 'remote-cas') return false;
    if (runtime.wakeEpoch <= 0 || now >= runtime.wakeGraceUntil) return false;
    if ((runtime.reconciledNodeWakeEpoch.get(rec.nodeId) ?? 0) >= runtime.wakeEpoch) return false;
    if (!lease || !isActiveLeaseState(lease.state) || lease.nodeId !== rec.nodeId) return false;
    if (lookup) {
      if (lookup.status === 'running' || lookup.status === 'completed' || lookup.status === 'committed') return true;
      if (lookup.status !== 'interrupted') return false;
      if (!isRecoverableRemoteAttemptInterruption(lookup.recoverySource, lookup.failureReason)) return false;
    }
    if (queryRunningTurnAttemptByTurnId(rec.turnId)?.actorId === actorId) return true;
    return queryRecoverableKernelRestartAttemptByTurnId(rec.turnId, rec.nodeId, actorId) !== null;
  }

  function ensureKernelTurnLeaseTracked(
    actorId: string,
    turnId: string,
    preferredLeaseEpoch?: number,
    remoteNodeId?: string,
  ): { actorId: string; leaseEpoch: number } | undefined {
    const existing = runtime.kernelTurnLeases.get(turnId);
    if (existing) return existing;
    let leaseEpoch =
      typeof preferredLeaseEpoch === 'number' && Number.isInteger(preferredLeaseEpoch) && preferredLeaseEpoch > 0
        ? preferredLeaseEpoch
        : undefined;
    let resolvedActorId = actorId.trim();
    if (leaseEpoch === undefined || !resolvedActorId) {
      const running = queryRunningTurnAttemptByTurnId(turnId);
      if (running) {
        if (!resolvedActorId) resolvedActorId = running.actorId;
        if (leaseEpoch === undefined) leaseEpoch = running.leaseEpoch;
      } else if (remoteNodeId) {
        const restart = queryRecoverableKernelRestartAttemptByTurnId(turnId, remoteNodeId, resolvedActorId || undefined);
        if (restart) {
          if (!resolvedActorId) resolvedActorId = restart.actorId;
          if (leaseEpoch === undefined) leaseEpoch = restart.receiptEpoch;
        }
      }
    }
    if (!resolvedActorId || leaseEpoch === undefined) return undefined;
    const entry = { actorId: resolvedActorId, leaseEpoch };
    runtime.kernelTurnLeases.set(turnId, entry);
    return entry;
  }

  function awaitingTurnReport(
    entry: DispatchedActorRecord, attempt: TurnAttemptStatus, now: number,
    lease = runtime.nodeBridge.getTurnLease(entry.turnId),
  ): boolean {
    if (attempt.status !== 'completed' && attempt.status !== 'committed' && attempt.status !== 'released') return false;
    if (now - (attempt.settledAt ?? entry.dispatchedAt) < runtime.claimGraceMs) return true;
    if (!lease || lease.nodeId !== entry.nodeId || !isPlainLocalRelease(entry, attempt)) return false;
    // Local release precedes the node's report. Keep its transport lease
    // through disconnect grace, then allow one claim window for replay.
    // A connected lease's updatedAt tracks handshake, not heartbeat.
    return withinDisconnectGrace(lease, now) ||
      (lease.state === 'connected' && now - lease.updatedAt < runtime.claimGraceMs);
  }

  return {
    getActiveActorTurn,
    getDispatchedTurnSummary,
    getDispatchedTurnOwnership,
    resolveNoProgressTimeoutMs,
    queryWorktreeLeaseStatus,
    resolveLostWorktreeLeaseReason,
    queryTurnAttemptStatus,
    queryActiveTurnAttemptId,
    queryLatestTurnAttemptId,
    queryRunningTurnAttemptByTurnId,
    queryRecoverableKernelRestartAttemptByTurnId,
    isAwaitingKernelRestartCompletion,
    isAwaitingPostWakeNodeReconcile,
    ensureKernelTurnLeaseTracked,
    awaitingTurnReport,
  };
}

export type LeaseQueries = ReturnType<typeof createLeaseQueries>;

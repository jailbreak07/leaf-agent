// Managed worktree lease acquisition, periodic heartbeat renewal, abort forwarding,
// and release cleanup for single-turn host execution.

import crypto from 'node:crypto';
import type {
  WorktreeLeaseAcquireResponse,
  WorktreeLeaseHeartbeatResponse,
} from '../../../kernel/src/index.ts';
import { resolveActorManagedWorktree } from '../../../platform/src/index.ts';
import type { BoundaryClient } from '../boundary-client.ts';
import type { ActorRecord } from '../store-ro.ts';

export interface WorktreeLeaseAcquisitionResult {
  readonly ok: true;
  readonly effectiveExternalSignal: AbortSignal | undefined;
  readonly releaseAndCleanup: () => Promise<void>;
}

export interface WorktreeLeaseBusyResult {
  readonly ok: false;
  readonly reason: string;
  readonly turnIdPrefix: string;
}

export async function acquireAndTrackWorktreeLease(opts: {
  actorId: string;
  turnId?: string;
  actorRow: ActorRecord | null;
  requestedWorktreeOverride: string | undefined;
  worktreeLeaseManaged?: boolean;
  externalSignal?: AbortSignal;
  client: BoundaryClient;
  ensureConnected: () => Promise<void>;
  isClosed: () => boolean;
  localNodeId: string;
  worktreeLeaseTtlMs: number;
  worktreeLeaseHeartbeatMs: number;
  eventPrefix: 'runner' | 'node';
  workerId: string;
  emit: (event: Record<string, unknown>) => void;
  env: NodeJS.ProcessEnv;
}): Promise<WorktreeLeaseAcquisitionResult | WorktreeLeaseBusyResult> {
  const {
    actorId, turnId, actorRow, requestedWorktreeOverride, worktreeLeaseManaged, externalSignal,
    client, ensureConnected, isClosed, localNodeId, worktreeLeaseTtlMs, worktreeLeaseHeartbeatMs,
    eventPrefix, workerId, emit, env,
  } = opts;

  const effectiveWorkspace =
    requestedWorktreeOverride && actorRow?.workspace && (actorRow.workspace.kind === 'worktree' || actorRow.workspace.kind === 'dir')
      ? { ...actorRow.workspace, root: requestedWorktreeOverride }
      : actorRow?.workspace;
  const managedWorktree = !worktreeLeaseManaged
    ? resolveActorManagedWorktree(
        {
          workspace: effectiveWorkspace,
          worktreePath: requestedWorktreeOverride,
          workDir: actorRow?.workDir,
        },
        env,
      )
    : null;

  let acquiredWorktreeLease: { leaseId: string; leaseEpoch: number; worktreePath: string } | undefined;
  if (managedWorktree) {
    let acqRes: WorktreeLeaseAcquireResponse;
    try {
      if (!client.isConnected()) {
        await ensureConnected();
      }
      acqRes = await client.request<WorktreeLeaseAcquireResponse>({
        op: 'worktree_lease.acquire',
        leaseId: `wl-${crypto.randomUUID()}`,
        nodeId: localNodeId,
        actorId,
        ...(turnId ? { turnId } : {}),
        worktreePath: managedWorktree.worktreePath,
        ...(managedWorktree.branch ? { branch: managedWorktree.branch } : {}),
        ttlMs: worktreeLeaseTtlMs,
      });
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      emit({
        event: `${eventPrefix}.worktree_lease_error`,
        ts: Date.now(),
        workerId,
        actorId,
        worktreePath: managedWorktree.worktreePath,
        error: errMsg,
      });
      return { ok: false, reason: 'worktree_lease_error', turnIdPrefix: 'wt-lease-err' };
    }

    if (!acqRes || acqRes.ok !== true || !acqRes.lease) {
      const lock = acqRes?.ok === false && acqRes.reason === 'worktree_locked' ? acqRes : null;
      const reason = lock
        ? `worktree_locked:${lock.holderNodeId}`
        : `worktree_lease_denied:${acqRes && 'reason' in acqRes ? acqRes.reason : 'unknown'}`;
      emit({
        event: `${eventPrefix}.worktree_lease_denied`,
        ts: Date.now(),
        workerId,
        actorId,
        worktreePath: managedWorktree.worktreePath,
        reason,
        ...(lock ? { holderLeaseId: lock.holderLeaseId, holderNodeId: lock.holderNodeId } : {}),
      });
      return { ok: false, reason, turnIdPrefix: 'wt-lease-denied' };
    }

    acquiredWorktreeLease = {
      leaseId: acqRes.lease.leaseId,
      leaseEpoch: acqRes.lease.leaseEpoch,
      worktreePath: acqRes.lease.worktreePath,
    };
  }

  const leaseTurnAbort = acquiredWorktreeLease ? new AbortController() : undefined;
  const effectiveExternalSignal = leaseTurnAbort ? leaseTurnAbort.signal : externalSignal;
  let leaseHbTimer: ReturnType<typeof setInterval> | null = null;
  let leaseHbInFlight = false;
  const stopLeaseHeartbeat = () => {
    if (leaseHbTimer) {
      clearInterval(leaseHbTimer);
      leaseHbTimer = null;
    }
    leaseHbInFlight = false;
  };
  const onForwardExternalAbort = () => {
    if (leaseTurnAbort && !leaseTurnAbort.signal.aborted) {
      leaseTurnAbort.abort(externalSignal?.reason ?? 'turn_cancelled');
    }
  };
  if (leaseTurnAbort && externalSignal) {
    if (externalSignal.aborted) onForwardExternalAbort();
    else externalSignal.addEventListener('abort', onForwardExternalAbort, { once: true });
  }
  if (acquiredWorktreeLease && leaseTurnAbort) {
    const leased = acquiredWorktreeLease;
    leaseHbTimer = setInterval(() => {
      if (leaseTurnAbort.signal.aborted || leaseHbInFlight || isClosed() || !client.isConnected()) return;
      leaseHbInFlight = true;
      void client
        .request<WorktreeLeaseHeartbeatResponse>({
          op: 'worktree_lease.heartbeat',
          leaseId: leased.leaseId,
          leaseEpoch: leased.leaseEpoch,
          ttlMs: worktreeLeaseTtlMs,
        })
        .then((hbRes) => {
          if (hbRes && hbRes.ok === false) {
            stopLeaseHeartbeat();
            if (!leaseTurnAbort.signal.aborted) {
              leaseTurnAbort.abort(`worktree_lease_${hbRes.reason}`);
            }
          }
        })
        .catch(() => {})
        .finally(() => {
          leaseHbInFlight = false;
        });
    }, worktreeLeaseHeartbeatMs);
    leaseHbTimer.unref?.();
  }

  return {
    ok: true,
    effectiveExternalSignal,
    releaseAndCleanup: async () => {
      stopLeaseHeartbeat();
      if (leaseTurnAbort && externalSignal) {
        externalSignal.removeEventListener('abort', onForwardExternalAbort);
      }
      if (acquiredWorktreeLease && client.isConnected()) {
        await client
          .request({
            op: 'worktree_lease.release',
            leaseId: acquiredWorktreeLease.leaseId,
            leaseEpoch: acquiredWorktreeLease.leaseEpoch,
          })
          .catch(() => {});
      }
    },
  };
}

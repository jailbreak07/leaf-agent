// Cohesive SQLite control-plane worktree lease store extracted from NodeRegistry.

import type {
  ActiveWorktreeLeaseToken,
  WorktreeLeaseAcquireResponse,
  WorktreeLeaseHeartbeatResponse,
  WorktreeLeaseListResponse,
  WorktreeLeaseMarkWaitingNodeResponse,
  WorktreeLeaseReconcileNodeResponse,
  WorktreeLeaseReleaseResponse,
  WorktreeLeaseStatus,
} from '../protocol/node-types.ts';
import type { KernelDb } from '../store/db.ts';
import {
  acquireWorktreeLease,
  countWorktreeLeases,
  heartbeatWorktreeLease,
  listWorktreeLeases,
  markWorktreeLeasesWaitingNode,
  reapExpiredWorktreeLeases,
  releaseLiveLeasesForNodeInTx,
  releaseWorktreeLease,
  transitionActiveLeasesToWaitingInTx,
} from './node-leases/lifecycle.ts';
import { reconcileNodeWorktreeLeases } from './node-leases/reconcile.ts';
import {
  DEFAULT_LOCAL_NODE_ID,
  DEFAULT_SYSTEM_WAKE_CLOCK_JUMP_THRESHOLD_MS,
  DEFAULT_WAITING_NODE_GRACE_MS,
  DEFAULT_WORKTREE_LEASE_TTL_MS,
  MAX_WORKTREE_LEASE_TTL_MS,
  MIN_WORKTREE_LEASE_TTL_MS,
  prepareLeaseStatements,
  type LeaseStoreContext,
  type WorktreeLeaseStoreOptions,
} from './node-leases/statements.ts';
import {
  extendLeasesForSystemWake,
  maybeCompensateSystemWake,
  type SystemWakeClockState,
} from './node-leases/wake-compensation.ts';

export {
  DEFAULT_LOCAL_NODE_ID,
  DEFAULT_SYSTEM_WAKE_CLOCK_JUMP_THRESHOLD_MS,
  DEFAULT_WAITING_NODE_GRACE_MS,
  DEFAULT_WORKTREE_LEASE_TTL_MS,
  MAX_WORKTREE_LEASE_TTL_MS,
  MIN_WORKTREE_LEASE_TTL_MS,
  type WorktreeLeaseStoreOptions,
};

export class WorktreeLeaseStore {
  private readonly wakeState: SystemWakeClockState = {
    lastLiveWallClockAt: null,
    lastLiveMonotonicNs: null,
  };
  private readonly ctx: LeaseStoreContext;

  constructor(db: KernelDb, opts: WorktreeLeaseStoreOptions) {
    const stmts = prepareLeaseStatements(db);
    this.ctx = {
      db,
      stmts,
      localNodeId: opts.localNodeId,
      defaultLeaseTtlMs: opts.defaultLeaseTtlMs,
      maxLeaseTtlMs: opts.maxLeaseTtlMs,
      waitingNodeGraceMs: opts.waitingNodeGraceMs,
      maybeCompensateSystemWake: (now: number) => maybeCompensateSystemWake(this.ctx, this.wakeState, now),
    };
  }

  extendLeasesForSystemWake(
    sleepMs: number,
    now: number = Date.now(),
  ): { extendedLeaseIds: string[]; graceUntil: number } {
    return extendLeasesForSystemWake(this.ctx, sleepMs, now);
  }

  transitionActiveLeasesToWaitingInTx(nodeId: string, now: number): string[] {
    return transitionActiveLeasesToWaitingInTx(this.ctx, nodeId, now);
  }

  releaseLiveLeasesForNodeInTx(nodeId: string, now: number, reason = 'fast_release'): string[] {
    return releaseLiveLeasesForNodeInTx(this.ctx, nodeId, now, reason);
  }

  acquireWorktreeLease(
    input: {
      leaseId?: string;
      nodeId: string;
      actorId: string;
      turnId?: string | null;
      worktreePath: string;
      branch?: string | null;
      ttlMs?: number;
      remote?: boolean;
    },
    now: number = Date.now(),
  ): WorktreeLeaseAcquireResponse {
    return acquireWorktreeLease(this.ctx, input, now);
  }

  heartbeatWorktreeLease(
    input: { leaseId: string; leaseEpoch?: number; ttlMs?: number },
    now: number = Date.now(),
  ): WorktreeLeaseHeartbeatResponse {
    return heartbeatWorktreeLease(this.ctx, input, now);
  }

  releaseWorktreeLease(
    input: { leaseId: string; leaseEpoch?: number },
    now: number = Date.now(),
  ): WorktreeLeaseReleaseResponse {
    return releaseWorktreeLease(this.ctx, input, now);
  }

  markWorktreeLeasesWaitingNode(
    input: { nodeId?: string; leaseId?: string },
    now: number = Date.now(),
  ): WorktreeLeaseMarkWaitingNodeResponse {
    return markWorktreeLeasesWaitingNode(this.ctx, input, now);
  }

  reconcileNodeWorktreeLeases(
    nodeIdRaw: string,
    reported:
      | readonly string[]
      | readonly ActiveWorktreeLeaseToken[]
      | { activeLeases?: readonly ActiveWorktreeLeaseToken[]; activeTurnIds?: readonly string[] },
    now: number = Date.now(),
  ): WorktreeLeaseReconcileNodeResponse {
    return reconcileNodeWorktreeLeases(this.ctx, nodeIdRaw, reported, now);
  }

  listWorktreeLeases(
    filter: { nodeId?: string; actorId?: string; status?: WorktreeLeaseStatus; activeOnly?: boolean } = {},
  ): WorktreeLeaseListResponse {
    return listWorktreeLeases(this.ctx, filter);
  }

  reapExpiredWorktreeLeases(now: number = Date.now()): { expiredLeaseIds: string[] } {
    return reapExpiredWorktreeLeases(this.ctx, now);
  }

  countLeases(): { active: number; waiting: number } {
    return countWorktreeLeases(this.ctx);
  }
}

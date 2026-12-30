import type {
  ActiveWorktreeLeaseToken,
  WorktreeLeaseReconcileDirective,
  WorktreeLeaseReconcileNodeResponse,
} from '../../protocol/node-types.ts';
import {
  parseReconcileReported,
  requireNonEmpty,
  type NodeDbRow,
  type WorktreeLeaseDbRow,
} from '../node-registry-helpers.ts';
import { findRecoverableKernelRestartRemoteAttemptInDb } from '../turn-attempts.ts';
import {
  expireExpiredLeasesByNodeInTx,
  type LeaseStoreContext,
} from './statements.ts';

type ParsedReconcile = ReturnType<typeof parseReconcileReported>;
type ParsedReconcileEntry = ParsedReconcile['entries'][number];

interface ReconcileCollector {
  continuedTurnIds: string[];
  cancelTurnIds: string[];
  directives: WorktreeLeaseReconcileDirective[];
}

function reconcileUnmatchedWorktreeLeaseInTx(
  ctx: LeaseStoreContext,
  nodeId: string,
  now: number,
  parsedMode: ParsedReconcile['mode'],
  entry: ParsedReconcileEntry,
  wlRow: WorktreeLeaseDbRow,
  isRemoteCasNode: boolean,
  expiredTurnsOnNode: Set<string>,
  out: ReconcileCollector,
): void {
  if (isRemoteCasNode && entry.state === 'completing' && wlRow.node_id === nodeId) {
    const wlEpoch = Number(wlRow.lease_epoch);
    if (parsedMode === 'leases' && entry.leaseEpoch !== undefined && wlEpoch !== entry.leaseEpoch) {
      out.cancelTurnIds.push(entry.turnId);
      out.directives.push({
        turnId: entry.turnId,
        action: 'cancel_stale',
        reason: 'stale_epoch',
        expectedLeaseEpoch: wlEpoch,
        reportedLeaseEpoch: entry.leaseEpoch,
      });
      return;
    }
    const activeOnPath = ctx.stmts.selectActiveLeaseByPath.get(wlRow.worktree_path) as
      | WorktreeLeaseDbRow
      | undefined;
    const maxEpochOnPath = Number(
      (ctx.stmts.selectMaxEpochByPath.get(wlRow.worktree_path) as { max_epoch: number }).max_epoch,
    );
    const pathUncontested =
      (!activeOnPath || activeOnPath.lease_id === wlRow.lease_id) && maxEpochOnPath === wlEpoch;
    const attemptRow = ctx.stmts.selectLatestTurnAttemptByTurn.get(entry.turnId, nodeId) as
      | { status?: string }
      | undefined;
    const attemptRecoverable =
      attemptRow?.status === 'running' ||
      (attemptRow?.status === 'interrupted' &&
        findRecoverableKernelRestartRemoteAttemptInDb(
          ctx.db.raw,
          { turnId: entry.turnId, remoteNodeId: nodeId, actorId: wlRow.actor_id },
          now,
        ) !== null);
    if (pathUncontested && attemptRecoverable) {
      const revivedExpiresAt = now + ctx.defaultLeaseTtlMs;
      ctx.stmts.reviveCompletingLease.run(now, revivedExpiresAt, wlRow.lease_id);
      ctx.db.appendSyncAction(
        'worktree_lease',
        wlRow.lease_id,
        'upsert',
        {
          leaseId: wlRow.lease_id,
          nodeId,
          actorId: wlRow.actor_id,
          turnId: entry.turnId,
          leaseEpoch: wlEpoch,
          worktreePath: wlRow.worktree_path,
          status: 'active',
          expiresAt: revivedExpiresAt,
        },
        now,
      );
      out.continuedTurnIds.push(entry.turnId);
      out.directives.push({
        turnId: entry.turnId,
        action: 'continue',
        expectedLeaseEpoch: wlEpoch,
        ...(entry.leaseEpoch !== undefined ? { reportedLeaseEpoch: entry.leaseEpoch } : {}),
      });
      return;
    }
    if (attemptRow?.status === 'completed') {
      out.cancelTurnIds.push(entry.turnId);
      out.directives.push({
        turnId: entry.turnId,
        action: 'cancel_stale',
        reason: 'already_completed',
        ...(entry.leaseEpoch !== undefined ? { reportedLeaseEpoch: entry.leaseEpoch } : {}),
      });
      return;
    }
  }
  if (expiredTurnsOnNode.has(entry.turnId)) {
    out.cancelTurnIds.push(entry.turnId);
    out.directives.push({
      turnId: entry.turnId,
      action: 'cancel_stale',
      reason: 'lease_expired',
      ...(entry.leaseEpoch !== undefined ? { reportedLeaseEpoch: entry.leaseEpoch } : {}),
    });
    return;
  }
  out.cancelTurnIds.push(entry.turnId);
  out.directives.push({
    turnId: entry.turnId,
    action: 'cancel_stale',
    reason: 'unknown_turn',
    ...(entry.leaseEpoch !== undefined ? { reportedLeaseEpoch: entry.leaseEpoch } : {}),
  });
}

function reconcileNonWorktreeTurnInTx(
  ctx: LeaseStoreContext,
  nodeId: string,
  now: number,
  entry: ParsedReconcileEntry,
  isLocalFsNode: boolean,
  isRemoteCasNode: boolean,
  out: ReconcileCollector,
): void {
  // Non-worktree remote turns (workspace.kind === 'dir' | 'none') do not hold a
  // worktree_leases row; reconcile them against Kernel's active turn_attempts table.
  let attemptRow = ctx.stmts.selectLatestTurnAttemptByTurn.get(entry.turnId, nodeId) as
    | { status?: string }
    | undefined;
  if (!attemptRow && isLocalFsNode) {
    const localAttempt = ctx.stmts.selectLatestLocalTurnAttemptByTurn.get(entry.turnId) as
      | { status?: string; remote_node_id?: string | null }
      | undefined;
    if (localAttempt && localAttempt.remote_node_id === null) {
      attemptRow = localAttempt;
    }
  }
  if (attemptRow?.status === 'running') {
    out.continuedTurnIds.push(entry.turnId);
    out.directives.push({
      turnId: entry.turnId,
      action: 'continue',
      ...(entry.leaseEpoch !== undefined ? { reportedLeaseEpoch: entry.leaseEpoch } : {}),
    });
    return;
  }
  // Allow a remote-cas node carrying a completed checkpoint (`state === 'completing'`)
  // to deliver its original output, files, and usage when Kernel+Gateway restarted mid-turn,
  // while keeping genuine cancellations and superseded/drained turns strictly `already_cancelled`.
  if (
    attemptRow?.status === 'interrupted' &&
    isRemoteCasNode &&
    entry.state === 'completing' &&
    findRecoverableKernelRestartRemoteAttemptInDb(
      ctx.db.raw,
      { turnId: entry.turnId, remoteNodeId: nodeId },
      now,
    ) !== null
  ) {
    out.continuedTurnIds.push(entry.turnId);
    out.directives.push({
      turnId: entry.turnId,
      action: 'continue',
      ...(entry.leaseEpoch !== undefined ? { reportedLeaseEpoch: entry.leaseEpoch } : {}),
    });
    return;
  }
  if (attemptRow?.status) {
    const terminalReason: WorktreeLeaseReconcileDirective['reason'] =
      attemptRow.status === 'completed'
        ? 'already_completed'
        : attemptRow.status === 'interrupted' ||
            attemptRow.status === 'superseded' ||
            attemptRow.status === 'released'
          ? 'already_cancelled'
          : 'already_terminal';
    out.cancelTurnIds.push(entry.turnId);
    out.directives.push({
      turnId: entry.turnId,
      action: 'cancel_stale',
      reason: terminalReason,
      ...(entry.leaseEpoch !== undefined ? { reportedLeaseEpoch: entry.leaseEpoch } : {}),
    });
    return;
  }
  out.cancelTurnIds.push(entry.turnId);
  out.directives.push({
    turnId: entry.turnId,
    action: 'cancel_stale',
    reason: 'unknown_turn',
    ...(entry.leaseEpoch !== undefined ? { reportedLeaseEpoch: entry.leaseEpoch } : {}),
  });
}

export function reconcileNodeWorktreeLeases(
  ctx: LeaseStoreContext,
  nodeIdRaw: string,
  reported:
    | readonly string[]
    | readonly ActiveWorktreeLeaseToken[]
    | { activeLeases?: readonly ActiveWorktreeLeaseToken[]; activeTurnIds?: readonly string[] },
  now: number,
): WorktreeLeaseReconcileNodeResponse {
  const nodeId = requireNonEmpty(nodeIdRaw, 'nodeId');
  ctx.maybeCompensateSystemWake(now);
  const parsed = parseReconcileReported(reported);
  const reportedSet = new Set(parsed.entries.map((e) => e.turnId));

  return ctx.db.inTransaction((): WorktreeLeaseReconcileNodeResponse => {
    const nodeRow = ctx.stmts.selectNode.get(nodeId) as NodeDbRow | undefined;
    const isLocalFsNode = nodeRow?.transport_mode === 'local-fs';
    const isRemoteCasNode = nodeRow?.transport_mode === 'remote-cas';
    const expiredTurnsOnNode = expireExpiredLeasesByNodeInTx(ctx, nodeId, now);

    const liveRows = ctx.stmts.selectLiveLeasesByNode.all(nodeId) as unknown as WorktreeLeaseDbRow[];
    const liveByTurn = new Map<string, WorktreeLeaseDbRow[]>();
    for (const row of liveRows) {
      if (!row.turn_id) {
        ctx.stmts.releaseLease.run(now, row.lease_id);
        ctx.db.appendSyncAction(
          'worktree_lease',
          row.lease_id,
          'upsert',
          {
            leaseId: row.lease_id,
            nodeId,
            actorId: row.actor_id,
            leaseEpoch: Number(row.lease_epoch),
            worktreePath: row.worktree_path,
            status: 'released',
            reason: 'orphan_reconnect',
          },
          now,
        );
        continue;
      }
      const bucket = liveByTurn.get(row.turn_id) ?? [];
      bucket.push(row);
      liveByTurn.set(row.turn_id, bucket);
    }

    const out: ReconcileCollector = {
      continuedTurnIds: [],
      cancelTurnIds: [],
      directives: [],
    };
    const missingTurnIds: string[] = [];

    for (const entry of parsed.entries) {
      const matched = liveByTurn.get(entry.turnId);
      if (!matched || matched.length === 0) {
        const wlRow = ctx.stmts.selectLatestWorktreeLeaseByTurn.get(entry.turnId) as WorktreeLeaseDbRow | undefined;
        if (wlRow !== undefined) {
          reconcileUnmatchedWorktreeLeaseInTx(
            ctx,
            nodeId,
            now,
            parsed.mode,
            entry,
            wlRow,
            isRemoteCasNode,
            expiredTurnsOnNode,
            out,
          );
        } else {
          reconcileNonWorktreeTurnInTx(ctx, nodeId, now, entry, isLocalFsNode, isRemoteCasNode, out);
        }
        continue;
      }

      if (parsed.mode === 'leases' && entry.leaseEpoch !== undefined) {
        const mismatched = matched.find((row) => Number(row.lease_epoch) !== entry.leaseEpoch);
        if (mismatched) {
          out.cancelTurnIds.push(entry.turnId);
          out.directives.push({
            turnId: entry.turnId,
            action: 'cancel_stale',
            reason: 'stale_epoch',
            expectedLeaseEpoch: Number(mismatched.lease_epoch),
            reportedLeaseEpoch: entry.leaseEpoch,
          });
          continue;
        }
      }

      for (const row of matched) {
        ctx.stmts.heartbeatLease.run(now, Math.max(Number(row.expires_at), now + ctx.defaultLeaseTtlMs), row.lease_id);
      }
      out.continuedTurnIds.push(entry.turnId);
      out.directives.push({
        turnId: entry.turnId,
        action: 'continue',
        expectedLeaseEpoch: Number(matched[0]!.lease_epoch),
        ...(entry.leaseEpoch !== undefined ? { reportedLeaseEpoch: entry.leaseEpoch } : {}),
      });
    }

    for (const [turnId, rows] of liveByTurn) {
      if (!reportedSet.has(turnId)) {
        missingTurnIds.push(turnId);
        for (const row of rows) {
          ctx.stmts.releaseLease.run(now, row.lease_id);
          ctx.db.appendSyncAction(
            'worktree_lease',
            row.lease_id,
            'upsert',
            {
              leaseId: row.lease_id,
              nodeId,
              actorId: row.actor_id,
              ...(row.turn_id ? { turnId: row.turn_id } : {}),
              leaseEpoch: Number(row.lease_epoch),
              worktreePath: row.worktree_path,
              status: 'released',
              reason: 'missing_on_reconnect',
            },
            now,
          );
        }
      }
    }

    return {
      ok: true,
      continuedTurnIds: out.continuedTurnIds,
      missingTurnIds,
      cancelTurnIds: out.cancelTurnIds,
      directives: out.directives,
    };
  });
}

import path from 'node:path';
import { canonicalHostRoot } from '../../../../kernel/src/store/db/writeback-locks.ts';
import {
  cleanupDeliverablesBackups, cleanupHostUndoBlobs, collectHostUndoBlobIds, sweepOrphanHostUndoBlobs,
} from '../../remote-cas-workspace.ts';
import {
  isValidSha256Hex, queryAdoptedActorInboxSeqsFromDb, type NodeTurnResultRecord, type PendingHostUndo,
} from '../../node-turn-routing.ts';
import type { TurnRuntime } from '../runtime.ts';
import { setBoundedLru } from '../bounded.ts';
import { isRecoverableRemoteAttemptInterruption } from '../leases.ts';
import { normalizeTurnResultRecord } from '../results.ts';

export function isTurnNotOwnedError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as { code?: unknown }).code;
  if (code === 'TURN_NOT_OWNED' || code === 'ATTEMPT_ALREADY_SETTLED') return true;
  const msg = err instanceof Error ? err.message : String(err);
  return /TURN_NOT_OWNED|ATTEMPT_ALREADY_SETTLED|is not the active lease|lease expired|is already terminal \(status=/i.test(msg);
}


export function createReceiptRecovery(runtime: TurnRuntime, resumeDrains: () => void) {
  function restorePendingDrains(): void {
    if (runtime.dispatchReads && (runtime.commitBoundary || runtime.customDrainInbox || runtime.rpcFn)) {
      for (const receipt of runtime.turnResultStore?.pendingDrains?.() ?? []) {
        const saved = normalizeTurnResultRecord(receipt);
        if (saved.transportMode !== 'remote-cas' || saved.outcome === 'cancelled') continue;
        // Older versions saved only the node lease. A later execution may
        // reuse the turn ID, so never assign its epoch to an old receipt.
        if (!saved.actorId || !saved.kernelTurnLeaseEpoch) {
          runtime.turnResultStore?.quarantineDrain?.(saved);
          runtime.log({ event: 'gateway.node_turn_dispatcher.remote_cas_drain_quarantined',
            level: 'warn', ts: runtime.now(), turnId: saved.turnId, reason: 'missing_execution_epoch' });
          continue;
        }
        const { actorId, turnId, kernelTurnLeaseEpoch } = saved;
        const claimed = queryAdoptedActorInboxSeqsFromDb(runtime.dispatchReads, runtime.stmtCache, actorId, turnId, kernelTurnLeaseEpoch);
        const record = claimed ? normalizeTurnResultRecord({ ...saved, inboxSeqs: claimed }) : saved;
        const result = runtime.results.readPersistedTurnResult(turnId);
        if (!result || (claimed && result.kernelTurnLeaseEpoch === kernelTurnLeaseEpoch &&
            result.inboxSeqs?.join() !== record.inboxSeqs?.join())) {
          const corrected = result ? { ...result, inboxSeqs: record.inboxSeqs } : record;
          setBoundedLru(runtime.turnResultsById, turnId, corrected, runtime.maxStoredTurnResults);
          runtime.results.persistTurnResult(corrected);
        }
        runtime.leases.ensureKernelTurnLeaseTracked(actorId, turnId, kernelTurnLeaseEpoch);
        setBoundedLru(runtime.settledTurnIds, turnId, runtime.now(), runtime.maxTrackedActors);
        runtime.pendingDrains.set(turnId, record);
      }
      if (runtime.pendingDrains.size > 0) runtime.leases.touchActiveRemoteCasBlobs(runtime.now());
      resumeDrains();
    }
  }

  async function verifyRemoteCasLeaseBeforeWrite(
    actorId: string,
    turnId: string,
    kernelLease?: { actorId: string; leaseEpoch: number },
    remoteNodeId?: string,
  ): Promise<{ readonly valid: true } | { readonly valid: false; readonly reason: string; readonly error?: string }> {
    if (kernelLease && runtime.rpcFn) {
      try {
        const hb = await runtime.rpcFn<{ ok?: boolean; reason?: string }>({
          op: 'turn.heartbeat',
          remoteNodeId,
          actorId: kernelLease.actorId || actorId,
          turnId,
          leaseEpoch: kernelLease.leaseEpoch,
        });
        if (hb && hb.ok === false) {
          const reason = typeof hb.reason === 'string' && hb.reason.trim() ? hb.reason.trim() : 'turn_not_owned';
          return { valid: false, reason };
        }
      } catch (err) {
        if (isTurnNotOwnedError(err)) {
          return {
            valid: false,
            reason: 'turn_not_owned',
            error: err instanceof Error ? err.message : String(err),
          };
        }
        throw err;
      }
    }
    if (runtime.dispatchReads) {
      if (kernelLease) {
        const attempt = runtime.leases.queryTurnAttemptStatus(actorId, turnId);
        if (attempt.state === 'found' && attempt.status !== 'running') {
          return { valid: false, reason: `turn_attempt_${attempt.status}` };
        }
      }
      const active = runtime.leases.queryActiveTurnAttemptId(actorId);
      if (active.state === 'found' && active.turnId !== turnId) {
        return { valid: false, reason: 'turn_preempted_by_active_attempt' };
      }
      const preAcquireBaselineEpoch = !kernelLease ? runtime.preAcquireFailureBaselineEpoch.get(turnId) : undefined;
      const latest = runtime.leases.queryLatestTurnAttemptId(actorId);
      if (preAcquireBaselineEpoch !== undefined) {
        if (latest.state === 'found' && latest.leaseEpoch > preAcquireBaselineEpoch) {
          return { valid: false, reason: 'turn_superseded_by_newer_attempt' };
        }
      } else if (latest.state === 'found' && latest.turnId !== turnId) {
        return { valid: false, reason: 'turn_superseded_by_newer_attempt' };
      }
    }
    return { valid: true };
  }

  function interruptedByKernelRestart(receipt: NodeTurnResultRecord | undefined, epoch: number | undefined): boolean {
    if (!runtime.dispatchReads || !receipt?.actorId || !epoch || receipt.outcome !== 'ok') return false;
    const row = runtime.dispatchReads.turnAttempts.getInterruption(receipt.actorId, receipt.turnId, epoch);
    return Boolean(row && isRecoverableRemoteAttemptInterruption(row.recovery_source, row.failure_reason));
  }

  async function recoverRemoteReceipt(receipt: NodeTurnResultRecord, seqs: number[]) {
    const { actorId, turnId, nodeId, kernelTurnLeaseEpoch: receiptEpoch } = receipt;
    if (!runtime.rpcFn || !runtime.commitBoundary || !actorId || !nodeId || !receiptEpoch ||
        !receipt.outputSha256 || !isValidSha256Hex(receipt.outputSha256) ||
        !interruptedByKernelRestart(receipt, receiptEpoch)) return;
    // Never promote an arbitrary stale epoch. The Kernel checks again inside
    // the claim transaction, including the latest attempt and exact membership.
    const grant = await runtime.rpcFn<{ ok: boolean; reason?: string; leaseEpoch: number }>({
      op: 'turn.recover_remote_receipt', actorId, turnId, remoteNodeId: nodeId, receiptEpoch, inboxSeqs: seqs,
    });
    if (grant.reason === 'stale_receipt') return;
    if (!grant.ok || !Number.isSafeInteger(grant.leaseEpoch) || grant.leaseEpoch <= receiptEpoch) {
      // Contention and transport errors leave the outbox intact.
      throw new Error('remote_cas_receipt_recovery: ' + (grant.reason ?? 'invalid_epoch'));
    }
    const lease = { actorId, leaseEpoch: grant.leaseEpoch, receiptEpoch };
    runtime.kernelTurnLeases.set(turnId, lease);
    return lease;
  }

  function abandonStaleRemoteCasDrain(
    actorId: string,
    turnId: string,
    seqs: number[],
    details: {
      readonly stage: 'pre_write_lease_check' | 'commit_boundary';
      readonly reason: string;
      readonly leaseEpoch?: number;
      readonly error?: string;
    },
  ): void {
    const wasPreAcquireFailure = runtime.preAcquireFailureBaselineEpoch.has(turnId);
    runtime.kernelTurnLeases.delete(turnId);
    const pending = runtime.pendingDrains.get(turnId);
    if (pending && (runtime.pendingUndo.has(turnId) || runtime.turnResultStore?.getHostUndo?.(turnId))) {
      // A stale epoch can never safely resume compensation. Preserve its
      // evidence outside the delivery queue, including unfinished rollback.
      runtime.turnResultStore?.quarantineDrain?.(pending, true);
    }
    finishDrain(turnId);
    if (wasPreAcquireFailure) {
      runtime.polling.recordActorBackoff(actorId, runtime.now(), seqs[0] ?? null, false);
    }
    runtime.log({
      event: 'gateway.node_turn_dispatcher.remote_cas_stale_commit_abandoned',
      level: 'warn',
      ts: runtime.now(),
      actorId,
      turnId,
      ...(details.leaseEpoch !== undefined ? { leaseEpoch: details.leaseEpoch } : {}),
      seqs,
      stage: details.stage,
      reason: details.reason,
      ...(details.error ? { error: details.error } : {}),
    });
  }

  async function cleanupUndoBlobs(turnId: string, undo?: PendingHostUndo): Promise<void> {
    if (!runtime.workspaceStore || !undo) return;
    for (const part of [undo.workspace, undo.deliverables]) {
      if (!part) continue;
      try {
        await cleanupHostUndoBlobs(part, runtime.workspaceStore);
      } catch (err) {
        runtime.log({ event: 'gateway.node_turn_dispatcher.remote_cas_undo_blob_cleanup_error',
          ts: runtime.now(), turnId, error: String(err) });
      }
    }
  }

  async function sweepOrphanUndoBlobs(): Promise<void> {
    if (!runtime.workspaceStore || !runtime.turnResultStore?.listReferencedHostUndoBlobs) return;
    try {
      const referenced = runtime.turnResultStore.listReferencedHostUndoBlobs();
      for (const undo of runtime.pendingUndo.values()) {
        collectHostUndoBlobIds(undo.workspace, referenced);
        collectHostUndoBlobIds(undo.deliverables, referenced);
      }
      await sweepOrphanHostUndoBlobs(runtime.workspaceStore, referenced, { nowMs: runtime.now() });
    } catch (err) {
      runtime.log({ event: 'gateway.node_turn_dispatcher.remote_cas_undo_blob_sweep_error',
        ts: runtime.now(), error: String(err) });
    }
  }

  async function cleanupCommittedBackups(receipt: NodeTurnResultRecord, undo?: PendingHostUndo): Promise<void> {
    if (receipt.deliverablesBinding && undo?.deliverables) {
      try {
        await cleanupDeliverablesBackups(undo.deliverables, receipt.deliverablesBinding);
      } catch (err) {
        runtime.log({ event: 'gateway.node_turn_dispatcher.remote_cas_backup_cleanup_error',
          ts: runtime.now(), turnId: receipt.turnId, error: String(err) });
      }
    }
    await cleanupUndoBlobs(receipt.turnId, undo);
  }

  function finishDrain(turnId: string): void {
    runtime.pendingUndo.delete(turnId);
    runtime.pendingDrains.delete(turnId);
    runtime.preAcquireFailureBaselineEpoch.delete(turnId);
    runtime.turnResultStore?.finishDrain?.(turnId);
    runtime.budget.releaseTurnBudgetReservation(turnId);
    runtime.polling.syncPollingTimers();
  }

  // Check grants that predate our exclusive lock. Other actors can own
  // the same plain directory or issue without a worktree lease. A remote
  // executor tracked by this dispatcher can only publish through this lock.
  function assertNoOtherHostWriter(actorId: string, receipt: NodeTurnResultRecord): void {
    const reads = runtime.dispatchReads;
    if (!reads) return;
    const roots = [receipt.workspaceBinding?.root, receipt.deliverablesBinding?.hostDir]
      .filter((dir): dir is string => !!dir).map(canonicalHostRoot);
    const issueId = receipt.deliverablesBinding?.issueId;
    const contains = (parent: string, child: string) => {
      const rel = path.relative(parent, child);
      return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep);
    };
    const overlaps = (dir: string) => roots.some(root => contains(root, dir) || contains(dir, root));
    const peers = reads.turnAttempts.listRunningPeerScopes(actorId);
    for (const peer of peers) {
      const other = runtime.dispatchedByActor.get(String(peer.actor_id));
      const pending = runtime.pendingDrains.get(String(peer.turn_id));
      if ((other?.transportMode === 'remote-cas' && other.turnId === peer.turn_id &&
          other.kernelTurnLeaseEpoch === peer.lease_epoch) ||
          (pending?.transportMode === 'remote-cas' && pending.actorId === peer.actor_id &&
          runtime.kernelTurnLeases.get(pending.turnId)?.leaseEpoch === peer.lease_epoch)) continue;
      const scope = typeof peer.host_scope_json === 'string' ? JSON.parse(peer.host_scope_json) : null;
      // Pre-upgrade local grants cannot prove disjointness. Include both
      // the canonical grant-time path (never resolve it again) and the
      // current binding. Root/project workdirs also cover reports.
      const reports = peer.issue_id && reads.context.resolveHostDeliverablesDir(String(peer.actor_id), runtime.env, 'grant');
      if (!scope || [scope, ...(scope.additional ?? [])].some(grant =>
          (grant.workDir && overlaps(grant.workDir)) ||
          (grant.deliverablesDir && overlaps(grant.deliverablesDir)) ||
          (issueId && issueId === grant.issueId)) ||
          (typeof peer.work_dir === 'string' && peer.work_dir.trim() && overlaps(canonicalHostRoot(peer.work_dir.trim()))) ||
          (reports && overlaps(canonicalHostRoot(reports.hostDir))) ||
          (issueId && issueId === peer.issue_id)) {
        throw new Error('remote_cas_writeback_busy');
      }
    }
  }

  // An execution epoch and a worktree epoch are independent. In particular,
  // a completed node releases its worktree lease before boundary.commit.
  // A newer path lease (even one since released) fences compensation too.
  function hostWriteGuard(actorId: string, receipt: NodeTurnResultRecord, epoch?: number): () => void {
    const reads = runtime.dispatchReads;
    if (!reads) return () => {};
    const workspace = receipt.workspaceBinding;
    return () => {
      const turn = reads.turnAttempts.getLatestOwner(actorId);
      const lease = workspace?.worktree && reads.worktreeLeases.getLatestForPath(workspace.root);
      const turnChanged = turn && (turn.turn_id !== receipt.turnId ||
        (epoch !== undefined && (turn.lease_epoch !== epoch || turn.status !== 'running')));
      const pathChanged = lease && (lease.turn_id !== receipt.turnId || lease.lease_epoch !== receipt.leaseEpoch);
      // The socket-backed dispatcher and the Kernel share the same durable
      // store. Missing evidence there cannot authorize a host mutation.
      const missingOwner = runtime.ownedRpcClient && (!epoch || !turn || (workspace?.worktree && !lease));
      if (missingOwner || turnChanged || pathChanged) {
        throw Object.assign(new Error('TURN_NOT_OWNED: host writeback superseded'), { code: 'TURN_NOT_OWNED' });
      }
    };
  }

  return {
    restorePendingDrains, finishDrain, verifyRemoteCasLeaseBeforeWrite, interruptedByKernelRestart,
    recoverRemoteReceipt, abandonStaleRemoteCasDrain, cleanupUndoBlobs, sweepOrphanUndoBlobs,
    cleanupCommittedBackups, assertNoOtherHostWriter, hostWriteGuard,
  };
}

import fsp from 'node:fs/promises';
import { parseActorWorkspaceBindingJson, redactSecrets } from '../../../platform/src/index.ts';
import {
  prepareDeliverablesApply, prepareWorkspaceApply, rollbackHostUndo, type StagedApplyPlan,
} from '../remote-cas-workspace.ts';
import type { DispatchedActorRecord, NodeTurnResultRecord, PendingHostUndo } from '../node-turn-routing.ts';
import type { TurnRuntime } from './runtime.ts';
import { setBoundedLru } from './bounded.ts';
import { createReceiptBoundary } from './receipt/boundary.ts';
import { createReceiptRecovery, isTurnNotOwnedError } from './receipt/recovery.ts';

export function createTurnReceipt(runtime: TurnRuntime) {
  const { remoteBoundary, hasCommittedBoundary, readRemoteCasOutputAsync, reconcileNonTerminalRemoteSpend } =
    createReceiptBoundary(runtime);
  const {
    restorePendingDrains, finishDrain, verifyRemoteCasLeaseBeforeWrite, interruptedByKernelRestart,
    recoverRemoteReceipt, abandonStaleRemoteCasDrain, cleanupUndoBlobs, sweepOrphanUndoBlobs,
    cleanupCommittedBackups, assertNoOtherHostWriter, hostWriteGuard,
  } = createReceiptRecovery(runtime, resumeDrains);

  function resumeDrains(): void {
    for (const receipt of runtime.pendingDrains.values()) {
      const { actorId, turnId, inboxSeqs } = receipt;
      if (!actorId || runtime.drainingActors.has(actorId)) continue;
      if ((runtime.actorBackoff.get(actorId)?.cooldownUntil ?? 0) > runtime.now()) continue;
      const seqs = (inboxSeqs ?? []).filter((seq) => runtime.polling.isInboxSeqStillUndrained(seq));
      const committed = receipt.kernelTurnLeaseEpoch && hasCommittedBoundary({
        actorId, turnId, leaseEpoch: receipt.kernelTurnLeaseEpoch, idempotencyKey: 'remote-cas:' + turnId,
      });
      if (seqs.length === 0 || committed) {
        const undo = runtime.pendingUndo.get(turnId) ?? runtime.turnResultStore?.getHostUndo?.(turnId);
        if (committed && undo?.phase === 'published') {
          runtime.leases.trackLeaseOp(cleanupCommittedBackups(receipt, undo));
        } else if (!committed && undo) {
          runtime.turnResultStore?.quarantineDrain?.(receipt, true);
        }
        void runtime.leases.releaseKernelTurnLease(actorId, turnId, 'released');
        finishDrain(turnId);
      } else drainRemoteCasInbox(actorId, { turnId, oldestInboxSeq: seqs[0]! }, seqs, runtime.running);
    }
  }

  function queueRemoteFailure(receipt: NodeTurnResultRecord): void {
    runtime.pendingDrains.set(receipt.turnId, receipt);
    runtime.polling.syncPollingTimers();
    runtime.leases.touchOutputReceiptBlobs(receipt, runtime.now());
    try {
      runtime.turnResultStore?.queueFailure?.(receipt);
    } catch (err) {
      runtime.log({ event: 'gateway.node_turn_dispatcher.turn_result_persist_error',
        ts: runtime.now(), turnId: receipt.turnId, error: String(err) });
    }
    resumeDrains();
  }

  function drainRemoteCasInbox(
    actorId: string,
    rec: Pick<DispatchedActorRecord, 'turnId' | 'oldestInboxSeq'>,
    seqs: number[],
    allowWake: boolean,
  ): void {
    const drainFn = runtime.customDrainInbox
      ? (s: number[]) => runtime.customDrainInbox!(s, actorId)
      : runtime.rpcFn
        ? (s: number[]) => runtime.rpcFn!({ op: 'inbox.drain', seqs: s, ownerActorId: actorId })
        : null;
    if (!drainFn && !runtime.commitBoundary) return;
    if (runtime.dispatchReads && !runtime.pendingDrains.has(rec.turnId)) {
      const receipt = runtime.turnResultsById.get(rec.turnId);
      if (receipt?.outcome === 'ok') {
        runtime.pendingDrains.set(rec.turnId, receipt);
        runtime.leases.touchOutputReceiptBlobs(receipt, runtime.now());
      }
    }
    runtime.drainingActors.add(actorId);
    const task = (async () => {
      let shouldWake = false;
      let preparingResult = false;
      let artifactOverflow = false;
      let boundaryCommitted = false;
      const receipt = runtime.pendingDrains.get(rec.turnId) ?? runtime.turnResultsById.get(rec.turnId);
      const lockHost = () => {
        if (!runtime.tryLockHostWriteback || !(receipt?.workspaceBinding || receipt?.deliverablesBinding)) return () => {};
        const unlock = runtime.tryLockHostWriteback({
          actorId,
          workspaceRoot: receipt.workspaceBinding?.root ?? null,
          issueId: receipt.deliverablesBinding?.issueId ?? null,
          mode: 'publish',
          deliverablesDir: receipt.deliverablesBinding?.hostDir,
        });
        if (!unlock) throw new Error('remote_cas_writeback_busy');
        try {
          assertNoOtherHostWriter(actorId, receipt);
          return unlock;
        } catch (err) {
          unlock();
          throw err;
        }
      };
      try {
        let kernelLease = runtime.kernelTurnLeases.get(rec.turnId);
        if (receipt?.kernelTurnLeaseEpoch && (!kernelLease ||
            (kernelLease.receiptEpoch ?? kernelLease.leaseEpoch) !== receipt.kernelTurnLeaseEpoch ||
            kernelLease.actorId !== actorId)) {
          abandonStaleRemoteCasDrain(actorId, rec.turnId, seqs, {
            stage: 'pre_write_lease_check', reason: 'execution_epoch_mismatch', leaseEpoch: receipt.kernelTurnLeaseEpoch,
          });
          return;
        }
        let leaseCheck = await verifyRemoteCasLeaseBeforeWrite(actorId, rec.turnId, kernelLease, receipt?.nodeId);
        if (!leaseCheck.valid && receipt) {
          const recovered = await recoverRemoteReceipt(receipt, seqs);
          if (recovered) {
            kernelLease = recovered;
            leaseCheck = { valid: true };
          }
        }
        if (!leaseCheck.valid) {
          abandonStaleRemoteCasDrain(actorId, rec.turnId, seqs, {
            stage: 'pre_write_lease_check',
            reason: leaseCheck.reason,
            leaseEpoch: kernelLease?.leaseEpoch,
            error: leaseCheck.error,
          });
          return;
        }
        preparingResult = true;

        const previous = runtime.pendingUndo.get(rec.turnId) ?? runtime.turnResultStore?.getHostUndo?.(rec.turnId);
        const executionEpoch = kernelLease?.receiptEpoch ?? kernelLease?.leaseEpoch;
        if (previous && (previous.actorId !== actorId || previous.epoch !== executionEpoch)) {
          throw new Error('TURN_NOT_OWNED: undo epoch mismatch');
        }
        const undo: PendingHostUndo = previous ?? { actorId, epoch: executionEpoch ?? 0 };
        const saveUndo = (phase: PendingHostUndo['phase']) => {
          if (!undo.workspace && !undo.deliverables) return;
          undo.phase = phase;
          runtime.pendingUndo.set(rec.turnId, undo);
          runtime.turnResultStore?.saveHostUndo?.(rec.turnId, undo);
        };
        const assertOwner = receipt && (receipt.workspaceBinding || receipt.deliverablesBinding)
          ? hostWriteGuard(actorId, receipt, kernelLease?.leaseEpoch) : () => {};
        const rollbackLocked = async (stage: string) => {
          for (const target of ['deliverables', 'workspace'] as const) {
            const part = undo[target];
            if (!part) continue;
            const binding = target === 'workspace' ? receipt?.workspaceBinding : receipt?.deliverablesBinding;
            try {
              if (!binding) throw new Error('remote_cas_rollback_binding_missing');
              await rollbackHostUndo(part, binding, assertOwner, link => {
                runtime.turnResultStore?.saveHostUndo?.(rec.turnId, undo, { target, link });
              }, runtime.workspaceStore);
            } catch (err) {
              runtime.log({ event: 'gateway.node_turn_dispatcher.remote_cas_rollback_error',
                ts: runtime.now(), actorId, turnId: rec.turnId, stage, target, error: String(err) });
              throw err;
            }
          }
          // Replay is idempotent across partially completed compensation.
          // Never discard the only preimages until *both* targets succeeded.
          if (runtime.pendingUndo.has(rec.turnId)) {
            runtime.turnResultStore?.saveHostUndo?.(rec.turnId, null);
            runtime.pendingUndo.delete(rec.turnId);
            await cleanupUndoBlobs(rec.turnId, undo);
          }
        };
        const rollbackApplied = async (stage: string) => {
          if (boundaryCommitted || !(undo.workspace || undo.deliverables)) return;
          saveUndo('rollback'); // before lock acquisition, which may fail
          const unlock = lockHost();
          try { await rollbackLocked(stage); } finally { unlock(); }
        };
        if (previous) runtime.pendingUndo.set(rec.turnId, previous);
        const compensating = previous?.phase === 'publishing' || previous?.phase === 'rollback';

        // Phase 1: Validate & stage BOTH workspace and deliverables (plus boundary payload)
        // completely asynchronously BEFORE mutating any host file or Git branch HEAD.
        let workspacePlan: StagedApplyPlan<void> | null = null;
        if (receipt?.outcome === 'ok' && receipt.workspaceBinding) {
          if (!runtime.workspaceStore) throw new Error('remote_cas_store_unavailable');
          if (runtime.dispatchReads) {
            const binding = receipt.workspaceBinding;
            const actor = runtime.dispatchReads.actors.getWorkspace(actorId, Boolean(binding.worktree));
            if (binding.worktree) {
              const current = parseActorWorkspaceBindingJson(typeof actor?.workspace_json === 'string' ? actor.workspace_json : null);
              if (current?.kind !== 'worktree' || current.branch !== binding.worktree.branch ||
                  (await fsp.realpath(current.root)) !== binding.root || JSON.stringify(current.writeScope) !== JSON.stringify(binding.writeScope)) {
                throw new Error('remote_cas_workspace_rebound');
              }
            }
            if (typeof actor?.work_dir !== 'string' || (await fsp.realpath(actor.work_dir)) !== receipt.workspaceBinding.root) {
              throw new Error('remote_cas_workspace_rebound');
            }
          }
          if (!previous) workspacePlan = await prepareWorkspaceApply(runtime.workspaceStore, receipt.workspaceBinding, receipt);
        }

        // Failed diagnostics may omit identity fields. Only recover a completed
        // answer and independent reports from an explicitly bound overflow result.
        const useBoundary = Boolean(receipt && runtime.commitBoundary && runtime.dispatchReads);
        const output = !compensating && useBoundary && receipt
          ? await readRemoteCasOutputAsync(receipt, rec.turnId, actorId, receipt.outcome === 'error')
          : null;
        artifactOverflow = receipt?.outcome === 'error' && !!receipt.error?.startsWith('remote_cas_snapshot_too_large:')
          && output?.errorCode === 'remote_cas_snapshot_too_large' && output.outcome === 'error' && output.schemaVersion === 1
          && output.turnId === rec.turnId && output.actorId === actorId && output.nodeId === receipt.nodeId
          && Array.isArray(output.artifacts) && output.artifacts.length === 0;
        let deliverablesPlan: StagedApplyPlan<string[]> | null = null;
        const checkDeliverablesBinding = (purpose: 'remote' | 'publish') => {
          const binding = receipt?.deliverablesBinding;
          if (!runtime.dispatchReads || !binding) return;
          const expected = runtime.dispatchReads.context.resolveHostDeliverablesDir(actorId, runtime.env, purpose);
          if (!expected || expected.hostDir !== binding.hostDir || expected.issueId !== binding.issueId) {
            throw new Error('remote_cas_deliverables_rebound');
          }
        };
        if (receipt?.deliverablesBinding && (receipt.outcome === 'ok' || artifactOverflow || undo.deliverables)) {
          if (!runtime.workspaceStore) throw new Error('remote_cas_store_unavailable');
          checkDeliverablesBinding('remote');
          if (!previous) deliverablesPlan = await prepareDeliverablesApply(runtime.workspaceStore, receipt.deliverablesBinding, receipt);
        }

        if (compensating) {
          // No RPC was possible before the published checkpoint, or Kernel
          // already rejected it. Complete compensation before any redelivery.
          preparingResult = false;
          await rollbackApplied('resume');
          runtime.polling.recordActorBackoff(actorId, runtime.now(), rec.oldestInboxSeq, allowWake && !runtime.stopping);
          return;
        }

        const boundary = useBoundary
          ? remoteBoundary(actorId, receipt!, seqs, output, artifactOverflow, kernelLease)
          : undefined;
        if (!useBoundary && (!drainFn || receipt?.outcome === 'error')) {
          throw new Error('remote_cas_boundary_unavailable');
        }

        // A binding grants a destination even for text-only turns. Lock only
        // for staged writes or a prior publication with outstanding undo.
        const unlock = workspacePlan?.writesHost || deliverablesPlan?.writesHost || previous ? lockHost() : undefined;
        try {
          assertOwner();
          // 'publish' can provision the managed report root for Git coordinators.
          if (deliverablesPlan?.writesHost) checkDeliverablesBinding('publish');
          // A publishing checkpoint precedes each destructive syscall.
          // Only a fully published result can be sent to Kernel or replayed.
          if (workspacePlan) {
            const applied = await workspacePlan.commit(assertOwner, part => {
              undo.workspace = part;
              saveUndo('publishing');
            });
            undo.workspace = applied.undo;
          }
          if (deliverablesPlan) {
            const applied = await deliverablesPlan.commit(assertOwner, part => {
              undo.deliverables = part;
              saveUndo('publishing');
            });
            undo.deliverables = applied.undo;
          }
          if (!previous) saveUndo('published');
        } catch (err) {
          if (!previous && runtime.pendingUndo.has(rec.turnId)) {
            saveUndo('rollback');
            await rollbackLocked('apply_host');
          }
          throw err;
        } finally {
          unlock?.();
        }

        preparingResult = false;
        if (useBoundary) {
          if (boundary) {
            try {
              await runtime.commitBoundary!(boundary);
              boundaryCommitted = true;
            } catch (commitErr) {
              if (hasCommittedBoundary(boundary)) {
                boundaryCommitted = true;
                runtime.log({
                  event: 'gateway.node_turn_dispatcher.remote_cas_commit_reconciled',
                  ts: runtime.now(), actorId, turnId: rec.turnId, leaseEpoch: kernelLease?.leaseEpoch,
                });
              } else if (isTurnNotOwnedError(commitErr)) {
                // A rejection can race a successor. Never compensate on its lease.
                const owner = await verifyRemoteCasLeaseBeforeWrite(actorId, rec.turnId, kernelLease, receipt?.nodeId);
                // Restart between heartbeat and commit. Leave the published
                // checkpoint intact for a fresh claim on the next drain.
                if (!owner.valid && interruptedByKernelRestart(receipt, kernelLease?.leaseEpoch)) throw commitErr;
                if (owner.valid) await rollbackApplied('commit_boundary');
                abandonStaleRemoteCasDrain(actorId, rec.turnId, seqs, {
                  stage: 'commit_boundary',
                  reason: 'turn_not_owned',
                  leaseEpoch: kernelLease?.leaseEpoch,
                  error: commitErr instanceof Error ? commitErr.message : String(commitErr),
                });
                return;
              } else {
                // Keep the receipt and host files on an unknown transport
                // outcome. The next delivery uses the same idempotency key.
                if (commitErr instanceof Error && 'kernelRejected' in commitErr && commitErr.kernelRejected) {
                  await rollbackApplied('commit_boundary');
                }
                throw commitErr;
              }
            }
          } else {
            boundaryCommitted = true;
          }
          await runtime.leases.releaseKernelTurnLease(
            actorId,
            rec.turnId,
            receipt!.outcome === 'error' ? 'failed' : 'released',
            receipt!.outcome === 'error' ? receipt!.error : undefined,
          );
        } else {
          try {
            await drainFn!(seqs);
            boundaryCommitted = true;
          } catch (drainErr) {
            if (runtime.dispatchReads && seqs.every(seq => !runtime.polling.isInboxSeqStillUndrained(seq))) {
              boundaryCommitted = true;
            } else {
              if (drainErr instanceof Error && 'kernelRejected' in drainErr && drainErr.kernelRejected) {
                await rollbackApplied('drain_inbox');
              }
              throw drainErr;
            }
          }
          await runtime.leases.releaseKernelTurnLease(actorId, rec.turnId, 'released');
        }
        if (receipt) await cleanupCommittedBackups(receipt, undo);
        if (receipt?.outcome !== 'error' && runtime.dispatchReads && seqs.some((s) => runtime.polling.isInboxSeqStillUndrained(s))) {
          runtime.polling.recordActorBackoff(actorId, runtime.now(), rec.oldestInboxSeq, allowWake && !runtime.stopping);
          return;
        }
        finishDrain(rec.turnId);
        runtime.actorBackoff.delete(actorId);
        if (!runtime.dispatchReads && rec.oldestInboxSeq !== null) {
          setBoundedLru(runtime.lastOkSeqByActor, actorId, rec.oldestInboxSeq, runtime.maxTrackedActors);
        }
        shouldWake = allowWake && !runtime.stopping;
      } catch (err) {
        if (err instanceof Error && err.message === 'remote_cas_writeback_busy') {
          runtime.polling.recordActorBackoff(actorId, runtime.now(), rec.oldestInboxSeq, allowWake && !runtime.stopping);
          return;
        }
        if (preparingResult && isTurnNotOwnedError(err)) {
          const leaseEpoch = runtime.kernelTurnLeases.get(rec.turnId)?.leaseEpoch;
          if (interruptedByKernelRestart(receipt, leaseEpoch)) {
            runtime.polling.recordActorBackoff(actorId, runtime.now(), rec.oldestInboxSeq, allowWake && !runtime.stopping);
            return;
          }
          // A newer path lease need not have superseded the actor lease yet.
          await runtime.leases.releaseKernelTurnLease(actorId, rec.turnId, 'interrupted', 'host_writeback_superseded');
          abandonStaleRemoteCasDrain(actorId, rec.turnId, seqs, {
            stage: 'pre_write_lease_check', reason: 'host_writeback_superseded', leaseEpoch,
          });
          return;
        }
        runtime.lastError = err instanceof Error ? err.message : String(err);
        const pending = runtime.pendingDrains.get(rec.turnId);
        // Only processing failures exhaust the task. A Kernel outage retries
        // delivery of the same receipt without running the node again.
        if (preparingResult && !runtime.pendingUndo.has(rec.turnId) && pending?.outcome === 'ok' &&
            runtime.settlement.terminalRemoteError(actorId, seqs[0]!, runtime.lastError, rec.turnId)) {
          queueRemoteFailure({ ...pending, outcome: 'error', error: runtime.lastError });
        } else if (preparingResult && !runtime.pendingUndo.has(rec.turnId) && pending?.deliverablesBinding && artifactOverflow) {
          // A rejected report must not prevent settlement of the completed model call.
          queueRemoteFailure({ ...pending, deliverablesBinding: undefined,
            error: `${pending.error}，报告未写入（${redactSecrets(runtime.lastError).slice(0, 500)}）` });
        }
        runtime.log({
          event: 'gateway.node_turn_dispatcher.remote_cas_drain_error',
          ts: runtime.now(), actorId, turnId: rec.turnId, seqs, error: runtime.lastError,
        });
        runtime.polling.recordActorBackoff(actorId, runtime.now(), rec.oldestInboxSeq, allowWake && !runtime.stopping);
      } finally {
        runtime.drainingActors.delete(actorId);
      }
      if (shouldWake) runtime.polling.wake();
    })();
    runtime.inFlightDrains.add(task);
    void task.finally(() => {
      runtime.inFlightDrains.delete(task);
    });
  }

  return {
    queueRemoteFailure, reconcileNonTerminalRemoteSpend, drainRemoteCasInbox, resumeDrains,
    restorePendingDrains, sweepOrphanUndoBlobs,
  };
}

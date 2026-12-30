import crypto from 'node:crypto';
import type { WorktreeLeaseAcquireResponse } from '../../../../kernel/src/index.ts';
import type { DeliverablesBinding, WorkspaceBinding } from '../../remote-cas-workspace.ts';
import type { BridgeTurnAssignInput } from '../../kernel-bridge.ts';
import {
  buildActorTurnAssignInput,
  type DispatchedWorktreeLease,
  type RunnableActorCandidate,
} from '../../node-turn-routing.ts';
import type { TurnRuntime } from '../runtime.ts';
import { reconcileClaimedRemoteCasBatch } from './remote-cas-prep.ts';
import type { PackagedManifestBase, PlannedCandidateDispatch } from './types.ts';

export async function acquireWorktreeLeaseForTurn(
  runtime: TurnRuntime,
  plan: PlannedCandidateDispatch,
  turnId: string,
  workspaceBinding: WorkspaceBinding | undefined,
  interrupted: () => boolean,
  inputDrained: () => boolean | undefined,
  releaseReservedSlot: (remKey: string) => void,
): Promise<{ readonly ok: true; readonly lease: DispatchedWorktreeLease } | { readonly ok: false }> {
  const { actorId, candidateSeq, placement, remKey, managedWorktree, wtKey } = plan;
  if (!managedWorktree || !wtKey || !runtime.rpcFn) return { ok: false };

  const pendingReleases = runtime.pendingWorktreeReleases.get(wtKey);
  if (pendingReleases && pendingReleases.size > 0) {
    await Promise.allSettled([...pendingReleases]);
    if (interrupted()) {
      releaseReservedSlot(remKey);
      return { ok: false };
    }
    if (inputDrained()) {
      releaseReservedSlot(remKey);
      return { ok: false };
    }
  }
  let acqRes: WorktreeLeaseAcquireResponse;
  try {
    acqRes = await runtime.rpcFn<WorktreeLeaseAcquireResponse>({
      op: 'worktree_lease.acquire',
      leaseId: `wl-${crypto.randomUUID()}`,
      nodeId: placement.node.nodeId,
      actorId,
      turnId,
      // A remote executor leases the host worktree captured in its receipt.
      // The Kernel treats remote paths lexically, so pin the same physical root here.
      worktreePath: workspaceBinding?.worktree ? workspaceBinding.root : managedWorktree.worktreePath,
      ...(managedWorktree.branch ? { branch: managedWorktree.branch } : {}),
      ttlMs: runtime.worktreeLeaseTtlMs,
      ...(placement.node.transportMode === 'remote-cas' ? { remote: true } : {}),
    });
  } catch (err) {
    const errNow = runtime.now();
    releaseReservedSlot(remKey);
    runtime.failedDispatchCount += 1;
    runtime.lastError = err instanceof Error ? err.message : String(err);
    runtime.polling.recordActorBackoff(actorId, errNow, candidateSeq, runtime.running);
    runtime.log({
      event: 'gateway.node_turn_dispatcher.worktree_lease_error',
      ts: errNow, actorId, nodeId: placement.node.nodeId, turnId,
      worktreePath: managedWorktree.worktreePath, error: runtime.lastError,
    });
    return { ok: false };
  }
  if (!acqRes || acqRes.ok !== true || !acqRes.lease) {
    const deniedNow = runtime.now();
    releaseReservedSlot(remKey);
    if (acqRes && acqRes.ok === false && acqRes.reason === 'worktree_locked') {
      let waiters = runtime.blockedActorsByWorktree.get(wtKey);
      if (!waiters) { waiters = new Set(); runtime.blockedActorsByWorktree.set(wtKey, waiters); }
      waiters.add(actorId);
      runtime.skippedCount += 1;
      runtime.polling.recordActorBackoff(actorId, deniedNow, candidateSeq, runtime.running);
      runtime.log({
        event: 'gateway.node_turn_dispatcher.worktree_lease_locked',
        ts: deniedNow, actorId, nodeId: placement.node.nodeId, turnId,
        worktreePath: managedWorktree.worktreePath,
        holderLeaseId: acqRes.holderLeaseId, holderNodeId: acqRes.holderNodeId,
      });
    } else {
      runtime.failedDispatchCount += 1;
      runtime.log({
        event: 'gateway.node_turn_dispatcher.worktree_lease_denied',
        ts: deniedNow, actorId, nodeId: placement.node.nodeId, turnId,
        worktreePath: managedWorktree.worktreePath,
        reason: acqRes && 'reason' in acqRes ? acqRes.reason : 'unknown',
      });
    }
    return { ok: false };
  }
  return {
    ok: true,
    lease: {
      leaseId: acqRes.lease.leaseId,
      leaseEpoch: acqRes.lease.leaseEpoch,
      worktreePath: acqRes.lease.worktreePath,
      ttlMs: runtime.worktreeLeaseTtlMs,
    },
  };
}

export type KernelTurnLeaseAcquireOutcome =
  | {
      readonly ok: true;
      readonly leaseEpoch?: number;
      readonly inputCandidate: RunnableActorCandidate;
      readonly workspaceBinding?: WorkspaceBinding;
      readonly deliverablesBinding?: DeliverablesBinding;
      readonly assignInput: BridgeTurnAssignInput;
      readonly effectiveDispatchedInboxSeqs?: readonly number[];
      readonly effectiveCandidateSeq: number | null;
      readonly effectiveRemotePrompt?: string;
      readonly effectiveSandboxMode?: NonNullable<RunnableActorCandidate['sandboxMode']>;
    }
  | { readonly ok: false };

export async function acquireKernelTurnLeaseForTurn(
  runtime: TurnRuntime,
  input: {
    readonly plan: PlannedCandidateDispatch;
    readonly turnId: string;
    readonly turnMaxDurationMs: number;
    readonly remoteTurnTimeoutMs: number | undefined;
    readonly dispatchedInboxSeqs: readonly number[] | undefined;
    readonly inputCandidate: RunnableActorCandidate;
    readonly workspaceBinding: WorkspaceBinding | undefined;
    readonly deliverablesBinding: DeliverablesBinding | undefined;
    readonly packagedManifestBase: PackagedManifestBase | undefined;
    readonly acquiredLease: DispatchedWorktreeLease | undefined;
    readonly assignInput: BridgeTurnAssignInput;
    readonly effectiveCandidateSeq: number | null;
    readonly effectiveRemotePrompt: string | undefined;
    readonly effectiveSandboxMode: NonNullable<RunnableActorCandidate['sandboxMode']> | undefined;
    readonly interrupted: () => boolean;
    readonly releaseAcquiredResources: (reason: string, options?: { releaseBudget?: boolean; releaseKernel?: boolean }) => void;
  },
): Promise<KernelTurnLeaseAcquireOutcome> {
  const {
    plan,
    turnId,
    turnMaxDurationMs,
    remoteTurnTimeoutMs,
    dispatchedInboxSeqs,
    packagedManifestBase,
    acquiredLease,
    interrupted,
    releaseAcquiredResources,
  } = input;
  const { candidate, actorId, candidateSeq, routing, placement, effectiveIssueId, agentType } = plan;
  let {
    inputCandidate,
    workspaceBinding,
    deliverablesBinding,
    assignInput,
    effectiveCandidateSeq,
    effectiveRemotePrompt,
    effectiveSandboxMode,
  } = input;
  let effectiveDispatchedInboxSeqs = dispatchedInboxSeqs;
  const truncation = workspaceBinding?.workspaceTruncation;
  let acquiredKernelTurnLeaseEpoch: number | undefined;

  try {
    const acqTurnRes = await runtime.rpcFn!<{
      ok?: boolean;
      reason?: string;
      leaseEpoch?: number;
      claimedInboxSeqs?: unknown;
    }>({
      op: 'turn.acquire',
      remoteNodeId: placement.node.nodeId,
      actorId,
      turnId,
      ...(dispatchedInboxSeqs && dispatchedInboxSeqs.length > 0 ? { inboxSeqs: dispatchedInboxSeqs } : {}),
      ...(turnMaxDurationMs > 0 ? { leaseTtlMs: Math.max(turnMaxDurationMs + 60_000, 300_000) } : {}),
    }, { timeoutMs: 15_000 });
    if (acqTurnRes && acqTurnRes.ok === false) {
      const deniedNow = runtime.now();
      const reason = `turn_acquire_${acqTurnRes.reason ?? 'denied'}`;
      releaseAcquiredResources(reason, { releaseKernel: true });
      runtime.skippedCount += 1;
      runtime.polling.recordActorBackoff(actorId, deniedNow, candidateSeq, runtime.running);
      runtime.log({
        event: 'gateway.node_turn_dispatcher.turn_acquire_denied',
        ts: deniedNow, actorId, nodeId: placement.node.nodeId, turnId,
        reason: acqTurnRes.reason ?? 'unknown',
      });
      return { ok: false };
    }
    if (
      acqTurnRes &&
      acqTurnRes.ok === true &&
      typeof acqTurnRes.leaseEpoch === 'number' &&
      Number.isInteger(acqTurnRes.leaseEpoch) &&
      acqTurnRes.leaseEpoch > 0
    ) {
      acquiredKernelTurnLeaseEpoch = acqTurnRes.leaseEpoch;
      runtime.kernelTurnLeases.set(turnId, { actorId, leaseEpoch: acquiredKernelTurnLeaseEpoch });
      if (interrupted()) {
        releaseAcquiredResources('dispatcher_stopping', { releaseKernel: true });
        return { ok: false };
      }
    }
    if (acqTurnRes && acqTurnRes.ok === true && Array.isArray(acqTurnRes.claimedInboxSeqs)) {
      const claimedInboxSeqs = [...new Set(
        acqTurnRes.claimedInboxSeqs
          .map((seq) => Number(seq))
          .filter((seq) => Number.isSafeInteger(seq) && seq > 0),
      )].sort((a, b) => a - b);
      if (claimedInboxSeqs.length === 0) {
        const emptyNow = runtime.now();
        releaseAcquiredResources('no_claimed_inbox', { releaseKernel: true });
        runtime.skippedCount += 1;
        if (candidateSeq !== null && runtime.dispatchReads && runtime.polling.isInboxSeqStillUndrained(candidateSeq)) {
          runtime.polling.recordActorBackoff(actorId, emptyNow, candidateSeq, runtime.running);
        }
        runtime.log({
          event: 'gateway.node_turn_dispatcher.turn_acquire_empty_claim',
          ts: emptyNow, actorId, nodeId: placement.node.nodeId, turnId,
          requestedInboxSeqs: dispatchedInboxSeqs ?? [],
        });
        return { ok: false };
      }
      const requestedMatchesClaimed =
        dispatchedInboxSeqs !== undefined &&
        dispatchedInboxSeqs.length === claimedInboxSeqs.length &&
        dispatchedInboxSeqs.every((seq, idx) => seq === claimedInboxSeqs[idx]);
      if (!requestedMatchesClaimed) {
        if (dispatchedInboxSeqs === undefined && !runtime.dispatchReads) {
          effectiveDispatchedInboxSeqs = claimedInboxSeqs;
          effectiveCandidateSeq = claimedInboxSeqs[0] ?? candidateSeq;
        } else {
          const reconciled = await reconcileClaimedRemoteCasBatch(runtime, {
            actorId,
            nodeId: placement.node.nodeId,
            effectiveIssueId,
            candidate,
            inputCandidate,
            effectiveSandboxMode,
            claimedInboxSeqs,
            packagedManifestBase,
            remoteTurnTimeoutMs,
            interrupted,
          });
          if (!reconciled.ok) {
            if (reconciled.reason === 'dispatcher_stopping') {
              releaseAcquiredResources('dispatcher_stopping', { releaseKernel: true });
              return { ok: false };
            }
            const mismatchNow = runtime.now();
            releaseAcquiredResources(reconciled.reason, { releaseKernel: true });
            runtime.skippedCount += 1;
            runtime.reschedulePending = true;
            runtime.log({
              event: 'gateway.node_turn_dispatcher.turn_acquire_claim_mismatch',
              ts: mismatchNow, actorId, nodeId: placement.node.nodeId, turnId,
              reason: reconciled.reason,
              requestedInboxSeqs: dispatchedInboxSeqs ?? [],
              claimedInboxSeqs,
            });
            return { ok: false };
          }
          inputCandidate = reconciled.inputCandidate;
          if (workspaceBinding) workspaceBinding = { ...workspaceBinding, manifest: reconciled.manifest };
          if (deliverablesBinding) deliverablesBinding = { ...deliverablesBinding, manifest: reconciled.manifest };
          effectiveDispatchedInboxSeqs = claimedInboxSeqs;
          effectiveCandidateSeq = claimedInboxSeqs[0]!;
          effectiveRemotePrompt = reconciled.remotePrompt;
          effectiveSandboxMode = reconciled.sandboxMode;
          assignInput = buildActorTurnAssignInput(
            inputCandidate, agentType, turnId, routing.effectiveModel, acquiredLease?.leaseId, acquiredLease?.leaseEpoch,
          );
          if (truncation) assignInput.workspaceTruncation = { ...truncation };
        }
      }
    }
    return {
      ok: true,
      leaseEpoch: acquiredKernelTurnLeaseEpoch,
      inputCandidate,
      workspaceBinding,
      deliverablesBinding,
      assignInput,
      effectiveDispatchedInboxSeqs,
      effectiveCandidateSeq,
      effectiveRemotePrompt,
      effectiveSandboxMode,
    };
  } catch (err) {
    const errNow = runtime.now();
    releaseAcquiredResources('turn_acquire_error', { releaseKernel: acquiredKernelTurnLeaseEpoch !== undefined });
    runtime.failedDispatchCount += 1;
    runtime.lastError = err instanceof Error ? err.message : String(err);
    runtime.polling.recordActorBackoff(actorId, errNow, candidateSeq, runtime.running);
    runtime.log({
      event: 'gateway.node_turn_dispatcher.turn_acquire_error',
      ts: errNow, actorId, nodeId: placement.node.nodeId, turnId,
      error: runtime.lastError,
    });
    return { ok: false };
  }
}

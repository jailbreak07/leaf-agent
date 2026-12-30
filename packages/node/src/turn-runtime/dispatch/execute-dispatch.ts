import { cliDispatchBlockCode, cliDispatchBlockReason } from '../../cli-dispatch.ts';
import type { DeliverablesBinding, WorkspaceBinding } from '../../remote-cas-workspace.ts';
import type { BridgeTurnAssignInput } from '../../kernel-bridge.ts';
import type { DispatchTurnResult } from '../../wss-server.ts';
import {
  budgetLimits,
  workspaceTurnReservationId,
  type WorkspaceBudgetReserveResult,
} from '../../../../store/src/index.ts';
import {
  MAX_REMOTE_NODE_TURN_TIMEOUT_MS,
  buildActorTurnAssignInput,
  resolveNodeTurnMaxDurationMs,
  resolveRemoteNodeTurnTimeoutMs,
  selectNodePlacement,
  type DispatchedActorRecord,
  type DispatchedWorktreeLease,
} from '../../node-turn-routing.ts';
import type { TurnRuntime } from '../runtime.ts';
import { setBoundedLru } from '../bounded.ts';
import { MAX_NODE_REPO_SYNCED_ENTRIES } from '../sessions.ts';
import { prepareRemoteCasInput } from './remote-cas-prep.ts';
import { acquireKernelTurnLeaseForTurn, acquireWorktreeLeaseForTurn } from './lease-acquire.ts';
import type { PackagedManifestBase, PlannedCandidateDispatch } from './types.ts';

export function createAssignmentTransport(runtime: TurnRuntime) {
  // A transport can deliver an ACK or completion inside dispatchTurn. Buffer
  // only that synchronous send, until the returned lease and actor are bound.
  // A failed send discards its callbacks. No queue survives an async boundary.
  let sending: { turnId: string; replies: Array<() => void> } | undefined;

  function sendAssignment(nodeId: string, frame: BridgeTurnAssignInput, replies: Array<() => void>): DispatchTurnResult {
    sending = { turnId: frame.turnId, replies };
    try {
      return runtime.nodeBridge.dispatchTurn(nodeId, frame);
    } finally {
      sending = undefined;
    }
  }

  function deferReply(turnId: string, apply: () => void): boolean {
    if (sending?.turnId !== turnId) return false;
    sending.replies.push(apply);
    return true;
  }

  return { sendAssignment, deferReply };
}

export function groupPlannedDispatches(plannedDispatches: readonly PlannedCandidateDispatch[]): PlannedCandidateDispatch[][] {
  const groups: PlannedCandidateDispatch[][] = [];
  const groupByWorktree = new Map<string, PlannedCandidateDispatch[]>();
  for (const plan of plannedDispatches) {
    if (!plan.wtKey) {
      groups.push([plan]);
      continue;
    }
    let group = groupByWorktree.get(plan.wtKey);
    if (!group) {
      group = [];
      groupByWorktree.set(plan.wtKey, group);
      groups.push(group);
    }
    group.push(plan);
  }
  return groups;
}

function verifyLiveRemotePlacement(
  runtime: TurnRuntime,
  plan: PlannedCandidateDispatch,
  releaseReservedSlot: (remKey: string) => void,
): boolean {
  const { candidate, actorId, candidateSeq, routing, placement, remKey } = plan;
  // Workspace/git packaging can take seconds. Re-read the node registry after that
  // await and re-run the complete placement check before acquiring a worktree or
  // execution lease. This covers disconnects, revocation, runtime changes and
  // capability changes, including candidates with no explicit capabilities.
  const liveNode = runtime.nodeBridge.getNode?.(placement.node.nodeId) ??
    runtime.nodeBridge.listNodes().find((n) => n.nodeId === placement.node.nodeId);
  const liveEligible = liveNode && liveNode.sessionId === placement.node.sessionId &&
    liveNode.transportMode === 'remote-cas' && !runtime.revokedNodes.has(liveNode.nodeId) && liveNode.connected !== false &&
    liveNode.status !== 'draining' && liveNode.status !== 'offline' ? liveNode : undefined;
  const liveRemaining = new Map<string, number>([[remKey, 1]]);
  let capabilityRevoked = false;
  const livePlacement = liveEligible
    ? selectNodePlacement(candidate, routing, [liveEligible], liveRemaining,
      runtime.stickyNodeByActor, runtime.nodeRuntimeNackCooldown, runtime.now(),
      reason => { capabilityRevoked ||= /^capability_(missing|denied):/.test(reason); })
    : null;
  if (!livePlacement) {
    const deniedNow = runtime.now();
    releaseReservedSlot(remKey);
    runtime.lastError = `remote_cas_node_unavailable: ${placement.node.nodeId}`;
    runtime.polling.recordActorBackoff(actorId, deniedNow, candidateSeq, runtime.running);
    runtime.reschedulePending = true;
    runtime.log({
      event: capabilityRevoked ? 'gateway.node_turn_dispatcher.remote_capability_revoked'
        : 'gateway.node_turn_dispatcher.remote_node_changed_during_prepare',
      ts: deniedNow, actorId, nodeId: placement.node.nodeId,
      plannedManifestRev: placement.node.manifestRev, liveManifestRev: liveNode?.manifestRev,
      requiredCapabilities: candidate.requiredCapabilities,
    });
    return false;
  }
  return true;
}

export async function executePlannedDispatch(
  runtime: TurnRuntime,
  plan: PlannedCandidateDispatch,
  settings: Record<string, unknown> | null,
  releaseReservedSlot: (remKey: string) => void,
): Promise<number> {
  const {
    candidate,
    actorId,
    candidateSeq,
    routing,
    placement,
    effectiveIssueId,
    cli,
    billing,
    agentType,
    resolvedCliId,
    remKey,
    managedWorktree,
    wtKey,
  } = plan;
  const preparation = plan.preparation;
  const interrupted = () => runtime.stopping || preparation?.controller.signal.aborted ||
    runtime.env.LEAF_LOCAL_INLINE_DISPATCH_HOLD === '1';
  const inputDrained = () => runtime.dispatchReads &&
    preparation?.inboxSeqs?.some(seq => !runtime.polling.isInboxSeqStillUndrained(seq));
  if (interrupted()) {
    releaseReservedSlot(remKey);
    return 0;
  }

  const turnMaxDurationMs = resolveNodeTurnMaxDurationMs({
    baseMaxDurationMs: runtime.maxTurnDurationMs,
    persistentMaxDurationMs: runtime.persistentMaxTurnDurationMs,
    effort: candidate.effort,
    timeoutMs: candidate.timeoutMs,
  });
  const remoteTurnTimeoutMs =
    placement.node.transportMode === 'remote-cas'
      ? resolveRemoteNodeTurnTimeoutMs({
          defaultTimeoutMs: runtime.remoteTurnTimeoutMs,
          maxTimeoutMs: MAX_REMOTE_NODE_TURN_TIMEOUT_MS,
          turnMaxDurationMs,
          effort: candidate.effort,
          timeoutMs: candidate.timeoutMs,
        })
      : undefined;
  let inputCandidate = plan.initialInputCandidate;
  let workspaceBinding: WorkspaceBinding | undefined;
  let deliverablesBinding: DeliverablesBinding | undefined;
  let packagedManifestBase: PackagedManifestBase | undefined;
  let packagedGitCommonDir: string | undefined;
  if (preparation && !candidate.inputManifestSha256) {
    const prep = await prepareRemoteCasInput(
      runtime,
      plan,
      preparation,
      remoteTurnTimeoutMs,
      interrupted,
      inputDrained,
      releaseReservedSlot,
    );
    if (!prep.ok) return 0;
    inputCandidate = prep.inputCandidate;
    workspaceBinding = prep.workspaceBinding;
    deliverablesBinding = prep.deliverablesBinding;
    packagedManifestBase = prep.packagedManifestBase;
    packagedGitCommonDir = prep.packagedGitCommonDir;
  }

  if (interrupted() || runtime.dispatchedByActor.has(actorId) || runtime.drainingActors.has(actorId)) {
    releaseReservedSlot(remKey);
    return 0;
  }

  if (placement.node.transportMode === 'remote-cas' && !verifyLiveRemotePlacement(runtime, plan, releaseReservedSlot)) {
    return 0;
  }

  const turnId = runtime.generateTurnId(actorId);
  if (preparation) preparation.turnId = turnId;
  const dispatchedInboxSeqs = preparation?.inboxSeqs;
  let effectiveDispatchedInboxSeqs = dispatchedInboxSeqs;
  let effectiveCandidateSeq = candidateSeq;
  let effectiveRemotePrompt = candidate.remotePrompt;
  let effectiveSandboxMode = candidate.sandboxMode ?? undefined;
  // Preparation and the live-node recheck can yield while Stop drains input.
  // Do this before acquiring a worktree lease so a drained turn owns no lease.
  if (inputDrained()) {
    releaseReservedSlot(remKey);
    return 0;
  }
  let acquiredLease: DispatchedWorktreeLease | undefined;
  // Every aborted path releases in dependency order. Budget reservations
  // authorize the execution lease, which in turn protects the worktree
  // lease, and the scheduler slot is returned last.
  const releaseAcquiredResources = (
    reason: string,
    options: { releaseBudget?: boolean; releaseKernel?: boolean } = {},
  ): void => {
    if (options.releaseBudget) runtime.budget.releaseTurnBudgetReservation(turnId);
    if (options.releaseKernel) void runtime.leases.releaseKernelTurnLease(actorId, turnId, 'released', reason);
    runtime.leases.stopAndReleaseWorktreeLease(turnId, acquiredLease, reason);
    releaseReservedSlot(remKey);
  };
  if (managedWorktree && wtKey && runtime.rpcFn) {
    const wtLease = await acquireWorktreeLeaseForTurn(
      runtime, plan, turnId, workspaceBinding, interrupted, inputDrained, releaseReservedSlot,
    );
    if (!wtLease.ok) return 0;
    acquiredLease = wtLease.lease;
    if (interrupted()) {
      releaseAcquiredResources('dispatcher_stopping');
      return 0;
    }
  }

  if (remoteTurnTimeoutMs !== undefined) {
    inputCandidate = { ...inputCandidate, timeoutMs: remoteTurnTimeoutMs };
  }
  let assignInput = buildActorTurnAssignInput(
    inputCandidate, agentType, turnId, routing.effectiveModel, acquiredLease?.leaseId, acquiredLease?.leaseEpoch,
  );
  const truncation = workspaceBinding?.workspaceTruncation;
  if (truncation) {
    assignInput.workspaceTruncation = { ...truncation };
    runtime.log({
      event: 'gateway.node_turn_dispatcher.remote_workspace_truncated', level: 'warn', ts: runtime.now(),
      actorId, turnId, nodeId: placement.node.nodeId, files: truncation.includedFiles, bytes: truncation.includedBytes,
      workspaceTruncation: { ...truncation }, message: 'Remote workspace is incomplete. Some files may be missing.',
    });
  }
  // The worktree acquire itself can yield while Stop commits.
  if (inputDrained()) {
    releaseAcquiredResources('input_drained');
    return 0;
  }
  let acquiredKernelTurnLeaseEpoch: number | undefined;
  if (placement.node.transportMode === 'remote-cas' && runtime.rpcFn) {
    const kernelLease = await acquireKernelTurnLeaseForTurn(runtime, {
      plan,
      turnId,
      turnMaxDurationMs,
      remoteTurnTimeoutMs,
      dispatchedInboxSeqs,
      inputCandidate,
      workspaceBinding,
      deliverablesBinding,
      packagedManifestBase,
      acquiredLease,
      assignInput,
      effectiveCandidateSeq,
      effectiveRemotePrompt,
      effectiveSandboxMode,
      interrupted,
      releaseAcquiredResources,
    });
    if (!kernelLease.ok) return 0;
    acquiredKernelTurnLeaseEpoch = kernelLease.leaseEpoch;
    inputCandidate = kernelLease.inputCandidate;
    workspaceBinding = kernelLease.workspaceBinding;
    deliverablesBinding = kernelLease.deliverablesBinding;
    assignInput = kernelLease.assignInput;
    effectiveDispatchedInboxSeqs = kernelLease.effectiveDispatchedInboxSeqs;
    effectiveCandidateSeq = kernelLease.effectiveCandidateSeq;
    effectiveRemotePrompt = kernelLease.effectiveRemotePrompt;
    effectiveSandboxMode = kernelLease.effectiveSandboxMode;
  }
  if (interrupted() || runtime.dispatchedByActor.has(actorId) || runtime.drainingActors.has(actorId)) {
    releaseAcquiredResources('actor_busy', { releaseKernel: true });
    return 0;
  }
  let res: DispatchTurnResult;
  const earlyReplies: Array<() => void> = [];
  try {
    const latestSettings = runtime.getSettings() ?? settings ?? {};
    const denied = cliDispatchBlockReason(latestSettings, cli);
    if (denied) {
      runtime.lastError = denied;
      releaseAcquiredResources(cliDispatchBlockCode(cli), { releaseKernel: true });
      runtime.skippedCount += 1;
      return 0;
    }
    // Atomically check and reserve in-flight workspace budget before dispatching so
    // concurrent turns in the same tick or overlapping remote turns cannot bypass the cap.
    const limits = budgetLimits(latestSettings);
    if ((runtime.budgetCommands || runtime.rpcFn) && billing !== 'local_free' && billing !== 'subscription_estimated' &&
        (limits.dailyBudgetCents || limits.monthlyBudgetCents)) {
      const budgetNow = runtime.now();
      if (acquiredKernelTurnLeaseEpoch === undefined) runtime.pendingBudgetTurns.set(turnId, actorId);
      const reservation = runtime.rpcFn
        ? await runtime.rpcFn<WorkspaceBudgetReserveResult>({
            op: 'workspace_budget.reserve', actorId, turnId, ...limits,
            ...(acquiredKernelTurnLeaseEpoch !== undefined
              ? { leaseEpoch: acquiredKernelTurnLeaseEpoch }
              : { ttlMs: runtime.ackTimeoutMs + 60_000 }),
          })
        : runtime.budgetCommands!.reserve(latestSettings, {
            reservationId: workspaceTurnReservationId(actorId, turnId), actorId, now: budgetNow,
            ...(turnMaxDurationMs > 0 ? { ttlMs: turnMaxDurationMs + 60_000 } : {}),
          });
      if (!reservation.ok) {
        runtime.pendingBudgetTurns.delete(turnId);
        runtime.budget.notifyBudgetBlocked(reservation.detail, actorId, effectiveIssueId, budgetNow);
        releaseAcquiredResources('budget_blocked', { releaseKernel: true });
        runtime.skippedCount += 1;
        return 0;
      }
      runtime.budget.clearBudgetBlockedNotice(actorId);
    }
    // A disconnect, revoke or inline pause may race the final budget RPC.
    if (interrupted() || runtime.dispatchedByActor.has(actorId) || runtime.drainingActors.has(actorId)) {
      releaseAcquiredResources('actor_busy', { releaseBudget: true, releaseKernel: true });
      return 0;
    }
    res = runtime.dispatch.sendAssignment(placement.node.nodeId, assignInput, earlyReplies);
  } catch (err) {
    const errNow = runtime.now();
    releaseAcquiredResources('dispatch_error', { releaseBudget: true, releaseKernel: true });
    runtime.failedDispatchCount += 1;
    runtime.lastError = err instanceof Error ? err.message : String(err);
    runtime.log({ event: 'gateway.node_turn_dispatcher.dispatch_error', ts: errNow, actorId, nodeId: placement.node.nodeId, turnId, error: runtime.lastError });
    return 0;
  }
  if (res.ok) {
    const rawDispatchNow = runtime.now();
    runtime.polling.maybeDetectSystemWake(rawDispatchNow);
    const dispatchedAt =
      !runtime.hasCustomNow && typeof res.lease?.createdAt === 'number' && Number.isFinite(res.lease.createdAt)
        ? Math.max(rawDispatchNow, res.lease.createdAt)
        : rawDispatchNow;
    const currentNode =
      runtime.nodeBridge.getNode?.(placement.node.nodeId) ??
      runtime.nodeBridge.listNodes().find((n) => n.nodeId === placement.node.nodeId);
    const nodeLastSeenAt = Math.max(placement.node.lastSeenAt, currentNode?.lastSeenAt ?? 0);
    const { inputManifestSha256, blobRefs } = assignInput;
    const casInputs = {
      ...(inputManifestSha256 ? { inputManifestSha256 } : {}),
      ...(blobRefs?.length ? { blobRefs } : {}),
    };
    const rawPreferred = candidate.preferredNodeId?.trim() || undefined;
    const pinnedNodeId =
      rawPreferred && (candidate.strictNodePin === true || candidate.preferRemoteCas !== true)
        ? rawPreferred
        : undefined;
    const dispatchedLeaseEpoch = res.lease?.leaseEpoch ?? acquiredLease?.leaseEpoch;
    const dispatchedRec: DispatchedActorRecord = {
      ...(dispatchedLeaseEpoch !== undefined ? { leaseEpoch: dispatchedLeaseEpoch } : {}),
      turnId, nodeId: placement.node.nodeId, agentType, dispatchedAt,
      isRoot: candidate.kind.trim().toLowerCase() === 'root',
      ...(pinnedNodeId ? { pinnedNodeId } : {}),
      ...(effectiveIssueId ? { issueId: effectiveIssueId } : {}),
      ...(effectiveRemotePrompt ? { remotePrompt: effectiveRemotePrompt } : {}),
      ...(candidate.requiredCapabilities?.length ? { requiredCapabilities: [...candidate.requiredCapabilities] } : {}),
      ...(effectiveSandboxMode ? { sandboxMode: effectiveSandboxMode } : {}),
      nodeLastSeenAt, oldestInboxSeq: effectiveCandidateSeq, ackedAt: null,
      ...(workspaceBinding ? { workspaceBinding } : {}),
      ...(deliverablesBinding ? { deliverablesBinding } : {}),
      ...casInputs,
      transportMode: placement.node.transportMode,
      ...(effectiveDispatchedInboxSeqs && effectiveDispatchedInboxSeqs.length > 0 ? { dispatchedInboxSeqs: effectiveDispatchedInboxSeqs } : {}),
      ...(acquiredLease ? { worktreeLease: acquiredLease } : {}),
      ...(acquiredKernelTurnLeaseEpoch !== undefined ? { kernelTurnLeaseEpoch: acquiredKernelTurnLeaseEpoch } : {}),
      maxDurationMs: turnMaxDurationMs,
      ...(inputCandidate.effort !== undefined ? { effort: inputCandidate.effort } : {}),
    };
    if (packagedGitCommonDir && workspaceBinding) {
      setBoundedLru(runtime.gitCommonDirByRoot, workspaceBinding.root, packagedGitCommonDir, MAX_NODE_REPO_SYNCED_ENTRIES);
      setBoundedLru(runtime.gitCommonDirByTurnId, turnId, packagedGitCommonDir, runtime.maxTrackedActors);
    }
    runtime.dispatchedByActor.set(actorId, dispatchedRec);
    runtime.resolvedCliIdByActor.set(actorId, resolvedCliId);
    runtime.actorByTurnId.set(turnId, actorId);
    runtime.results.savePersistedDispatchedTurn({
      turnId,
      actorId,
      ...(effectiveIssueId ? { issueId: effectiveIssueId } : {}),
      nodeId: placement.node.nodeId,
      ...(pinnedNodeId ? { pinnedNodeId } : {}),
      ...(dispatchedLeaseEpoch !== undefined ? { leaseEpoch: dispatchedLeaseEpoch } : {}),
      ...(acquiredKernelTurnLeaseEpoch !== undefined ? { kernelTurnLeaseEpoch: acquiredKernelTurnLeaseEpoch } : {}),
      ...(workspaceBinding ? { workspaceBinding } : {}),
      ...(deliverablesBinding ? { deliverablesBinding } : {}),
      ...casInputs,
      transportMode: placement.node.transportMode,
      ...(resolvedCliId ? { cliId: resolvedCliId } : {}),
      oldestInboxSeq: effectiveCandidateSeq,
      ...(effectiveDispatchedInboxSeqs && effectiveDispatchedInboxSeqs.length > 0 ? { inboxSeqs: effectiveDispatchedInboxSeqs } : {}),
      ...(effectiveRemotePrompt ? { remotePrompt: effectiveRemotePrompt } : {}),
      ...(candidate.requiredCapabilities?.length ? { requiredCapabilities: [...candidate.requiredCapabilities] } : {}),
      ...(effectiveSandboxMode ? { sandboxMode: effectiveSandboxMode } : {}),
      dispatchedAt,
    });
    if (placement.node.transportMode === 'remote-cas') {
      runtime.leases.touchTurnCasBlobs(dispatchedRec, dispatchedAt);
    }
    if (acquiredLease) {
      runtime.leases.startWorktreeLeaseHeartbeat(actorId, turnId, placement.node.nodeId, acquiredLease);
    }
    if (placement.node.transportMode === 'remote-cas') {
      runtime.sessions.clearPendingWorkspaceCleanupOnDispatch(placement.node.nodeId, actorId, effectiveIssueId);
      runtime.leases.emitRemoteLiveEvent({
        actorId,
        turnId,
        kind: 'status',
        ts: dispatchedAt,
        text: 'running',
        meta: {
          nodeId: placement.node.nodeId,
          transportMode: 'remote-cas',
          ...(effectiveIssueId ? { issueId: effectiveIssueId } : {}),
        },
      });
    }
    setBoundedLru(runtime.stickyNodeByActor, actorId, placement.node.nodeId, runtime.maxTrackedActors);
    runtime.dispatchedCount += 1; runtime.lastDispatchedAt = dispatchedAt; runtime.lastError = null;
    for (const apply of earlyReplies) apply();
    return 1;
  } else {
    releaseAcquiredResources(`dispatch_${res.reason}`, { releaseBudget: true, releaseKernel: true });
    runtime.failedDispatchCount += 1;
    return 0;
  }
}

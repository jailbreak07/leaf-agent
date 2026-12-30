import {
  resolveActorManagedWorktree,
  stripAmbientProviderApiKeys,
  turnBillingMode,
  type ResolvedNodeDispatchPolicy,
} from '../../../../platform/src/index.ts';
import { isApiOrLocalRuntime } from '@leaf/platform/provider-descriptors';
import { cliDispatchBlockReason } from '../../cli-dispatch.ts';
import { remoteRuntimeId } from '../../setup/drivers.ts';
import { normalizeCliCatalogId } from '../../scan/cli-models.ts';
import type { WorkspaceBudgetBlockDetail } from '../../../../store/src/index.ts';
import {
  buildRemainingConcurrencyMap,
  isActorEngineHalted,
  isActorProviderCircuitOpen,
  resolveExpectedRemoteRuntimeId,
  selectNodePlacement,
  type SchedulerStateSnapshot,
} from '../../node-turn-routing.ts';
import type { TurnRuntime } from '../runtime.ts';
import { canonicalWorktreeKey } from '../leases.ts';
import { resolveDispatchedInboxSeqs } from '../reconnect.ts';
import { createPreparationController } from './remote-cas-prep.ts';
import {
  createAssignmentTransport,
  executePlannedDispatch,
  groupPlannedDispatches,
} from './execute-dispatch.ts';
import {
  fetchRunnableActors,
  fetchSchedulerState,
  holdIdleWorkersOnRevokedNode,
  reconcileDispatchedWithScheduler,
  screenRunnableCandidates,
  workerDispatchEnabled,
} from './placement-reconcile.ts';
import type { PlannedCandidateDispatch } from './types.ts';

function parseCliConcurrencyLimits(settings: Record<string, unknown> | null): Map<string, number> {
  const cliLimits = new Map<string, number>();
  const rawCliLimits = settings?.cliMaxConcurrent;
  if (rawCliLimits && typeof rawCliLimits === 'object' && !Array.isArray(rawCliLimits)) {
    for (const [rawId, rawLimit] of Object.entries(rawCliLimits)) {
      const id = normalizeCliCatalogId(rawId);
      if (id && typeof rawLimit === 'number' && Number.isInteger(rawLimit) && rawLimit > 0) {
        cliLimits.set(id, rawLimit);
      }
    }
  }
  return cliLimits;
}

function computeWorkspaceRemaining(
  runtime: TurnRuntime,
  configuredWorkspaceLimit: number | null,
  schedulerState: SchedulerStateSnapshot,
): number {
  if (configuredWorkspaceLimit === null) return Number.POSITIVE_INFINITY;
  const rootHint = new Map<string, boolean>();
  const isRootActor = (actorId: string, hint?: boolean): boolean => {
    if (hint === true) return true;
    const cached = rootHint.get(actorId);
    if (cached !== undefined) return cached;
    const root = runtime.dispatchedByActor.get(actorId)?.isRoot === true || runtime.reconnect.isAdoptedRoot(actorId);
    rootHint.set(actorId, root);
    return root;
  };
  const busy = new Set<string>();
  for (const rawId of schedulerState.activeTurnActors ?? []) {
    if (typeof rawId !== 'string' || !rawId.trim()) continue;
    const id = rawId.trim();
    if (isRootActor(id)) busy.delete(id);
    else busy.add(id);
  }
  for (const [actorId, rec] of runtime.dispatchedByActor) {
    if (isRootActor(actorId, rec.isRoot)) busy.delete(actorId);
    else busy.add(actorId);
  }
  for (const detail of schedulerState.activeTurnDetails ?? []) {
    if (typeof detail.actorId !== 'string' || !detail.actorId.trim()) continue;
    const id = detail.actorId.trim();
    if (isRootActor(id, detail.isRoot)) busy.delete(id);
    else busy.add(id);
  }
  return Math.max(0, configuredWorkspaceLimit - busy.size);
}

export function createTurnDispatch(runtime: TurnRuntime) {
  const { sendAssignment, deferReply } = createAssignmentTransport(runtime);
  const {
    pending,
    prepareSnapshot,
    cancelPreparation,
    invalidatePreparations,
    closePreparations,
  } = createPreparationController(runtime);

  async function runDispatchPass(policy: ResolvedNodeDispatchPolicy): Promise<number> {
    if (runtime.adoptingNodePromises.size > 0) {
      await Promise.allSettled([...runtime.adoptingNodePromises.values()]);
    }
    if (runtime.stopping) return 0;

    // Fast path: run cheap local guard pruning, local RO SQLite runnable
    // lookup, and local routing/placement pre-screening BEFORE issuing the `scheduler.metrics`
    // Kernel UDS RPC. Only definitive placement failures need a hold RPC
    // when no candidate is routable to an eligible node.
    const now = runtime.now();
    runtime.leases.maybeRefreshActiveRemoteCasBlobs(now);
    const prunedTerminal = runtime.leases.pruneDispatchedGuards(now);
    if (prunedTerminal && runtime.inFlightLeaseOps.size > 0) {
      await Promise.allSettled([...runtime.inFlightLeaseOps]);
      if (runtime.stopping) return 0;
    }
    if (runtime.pendingDrains.size) runtime.receipt.resumeDrains();
    const connectedIds = runtime.nodeBridge.connectedNodeIds();
    if (runtime.stopping) return 0;
    const runnable = await fetchRunnableActors(runtime, now);
    if (runtime.stopping || runnable.length === 0) return 0;

    const connectedSet = new Set(connectedIds);
    const nodes = runtime.nodeBridge.listNodes().filter(n => !runtime.revokedNodes.has(n.nodeId));
    const eligibleNodes = nodes.filter(n =>
      n.connected !== false && connectedSet.has(n.nodeId) && n.status !== 'draining' && n.status !== 'offline');

    let remaining = buildRemainingConcurrencyMap(
      eligibleNodes,
      runtime.dispatchedByActor.values(),
      runtime.crossingHbAckMarginMs,
      runtime.crossingHbUnackedMarginMs,
    );
    const policyDoc = runtime.resolveCurrentPolicyDoc();
    const settings = runtime.getSettings() ?? null;
    // Workspace and per-CLI limits are shared settings. Node advertisements
    // describe physical capacity only and must never raise these policy caps.
    const configuredWorkspaceLimit = (() => {
      const raw = settings?.maxConcurrent ?? policyDoc?.runnerMaxConcurrency;
      return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : null;
    })();
    const cliLimits = parseCliConcurrencyLimits(settings);
    const cliInFlight = new Map<string, number>();
    const recomputeCliInFlight = (): void => {
      cliInFlight.clear();
      if (cliLimits.size === 0) return;
      for (const [actorId, rec] of runtime.dispatchedByActor) {
        const id = runtime.resolvedCliIdByActor.has(actorId)
          ? runtime.resolvedCliIdByActor.get(actorId) ?? null
          : normalizeCliCatalogId(rec.agentType);
        if (id && cliLimits.has(id)) cliInFlight.set(id, (cliInFlight.get(id) ?? 0) + 1);
      }
    };
    recomputeCliInFlight();

    const screened = await screenRunnableCandidates(runtime, {
      runnable,
      policy,
      policyDoc,
      settings,
      nodes,
      eligibleNodes,
      remaining,
      now,
    });
    if (screened.stopped) return 0;
    const { localCandidates, reconcilableDispatched } = screened;
    let preSkipped = screened.preSkipped;

    if (localCandidates.length === 0 && reconcilableDispatched.length === 0) {
      runtime.skippedCount += preSkipped;
      runtime.budgetExhaustedIdleBackoff = null;
      return 0;
    }

    const schedulerState = await fetchSchedulerState(runtime);
    const hasPerProviderCircuits = Array.isArray(schedulerState.openProviderCircuits);
    if (runtime.stopping || schedulerState.draining || (!hasPerProviderCircuits && schedulerState.providerCircuitOpen)) {
      return 0;
    }

    // Count each non-root actor once, including dispatches awaiting a Kernel
    // claim. Keep root in the full liveness snapshot for lease reconciliation.
    const recomputeWorkspaceRemaining = (): number =>
      computeWorkspaceRemaining(runtime, configuredWorkspaceLimit, schedulerState);
    let workspaceRemaining = recomputeWorkspaceRemaining();
    const activeTurnActors = new Set(schedulerState.activeTurnActors ?? []);

    const reconciled = await reconcileDispatchedWithScheduler(runtime, {
      schedulerState,
      activeTurnActors,
      reconcilableDispatched,
      localCandidates,
      eligibleNodes,
      policyDoc,
      settings,
      now,
      recomputeWorkspaceRemaining,
      recomputeCliInFlight,
    });
    preSkipped += reconciled.addedPreSkipped;
    if (reconciled.stopped) return 0;
    if (reconciled.cancelledReconciled) {
      if (reconciled.remaining) remaining = reconciled.remaining;
      if (reconciled.workspaceRemaining !== undefined) workspaceRemaining = reconciled.workspaceRemaining;
    }

    runtime.skippedCount += preSkipped;
    if (localCandidates.length === 0) {
      runtime.budgetExhaustedIdleBackoff = null;
      return 0;
    }
    let passBilledBudgetChecked = false;
    let passBilledBudgetDetail: WorkspaceBudgetBlockDetail | null = null;
    let budgetBlockedCount = 0;
    const blocked = (
      billing: ReturnType<typeof turnBillingMode>,
      actorId: string,
      issueId?: string,
    ) => {
      if (!runtime.dispatchReads) return false;
      if (billing === 'local_free' || billing === 'subscription_estimated') {
        runtime.budget.clearBudgetBlockedNotice(actorId);
        return false;
      }
      if (!passBilledBudgetChecked) {
        passBilledBudgetDetail = runtime.budget.resolveBilledWorkspaceBudgetBlock(settings ?? {}, now);
        passBilledBudgetChecked = true;
      }
      if (!passBilledBudgetDetail) {
        runtime.budget.clearBudgetBlockedNotice(actorId);
        return false;
      }
      runtime.budget.notifyBudgetBlocked(passBilledBudgetDetail, actorId, issueId, now);
      budgetBlockedCount += 1;
      return true;
    };
    const cliBillingEnv = stripAmbientProviderApiKeys(runtime.env);
    const quarantinedSet = new Set<string>(schedulerState.quarantinedActorIds ?? []);
    const claimedActors = new Set<string>();
    let skippedDueToPlacement = false;

    const plannedDispatches: PlannedCandidateDispatch[] = [];
    for (const { candidate, actorId, candidateSeq, routing } of localCandidates) {
      if (runtime.stopping) break;
      if (
        activeTurnActors.has(actorId) ||
        quarantinedSet.has(actorId) ||
        runtime.dispatchedByActor.has(actorId) ||
        runtime.drainingActors.has(actorId) ||
        claimedActors.has(actorId)
      ) {
        runtime.skippedCount += 1;
        continue;
      }
      if (isActorEngineHalted(routing.engineCandidates, schedulerState.haltedEngines)) { runtime.skippedCount += 1; continue; }
      if (isActorProviderCircuitOpen(routing.providerKey, schedulerState.openProviderCircuits)) { runtime.skippedCount += 1; continue; }
      const placement = selectNodePlacement(candidate, routing, eligibleNodes, remaining, runtime.stickyNodeByActor, runtime.nodeRuntimeNackCooldown, now);
      if (!placement) { runtime.skippedCount += 1; skippedDueToPlacement = true; continue; }

      let initialInputCandidate = candidate;
      const effectiveIssueId = candidate.issueId?.trim() || undefined;
      const expectedRuntimeId = placement.node.transportMode === 'remote-cas'
        ? resolveExpectedRemoteRuntimeId(placement.choice.runtime.agentType, routing, initialInputCandidate)
        : undefined;
      // Remote CAS can pin a driver independently of the local actor runtime.
      const cli = placement.node.transportMode === 'remote-cas'
        ? (expectedRuntimeId && isApiOrLocalRuntime(expectedRuntimeId)
          ? null : expectedRuntimeId ?? routing.executionPlan.rawCli ?? 'default')
        : routing.executionPlan.rawCli;
      const denied = cliDispatchBlockReason(settings, cli);
      if (denied) { runtime.lastError = denied; runtime.skippedCount += 1; continue; }
      const billing = turnBillingMode(expectedRuntimeId ?? placement.choice.runtime.agentType, cliBillingEnv);
      if (blocked(billing, actorId, effectiveIssueId)) { runtime.skippedCount += 1; continue; }
      const remoteSession = placement.node.transportMode === 'remote-cas'
        ? runtime.sessions.resolveRemoteSession(actorId, effectiveIssueId)
        : null;
      const runtimeCompatible =
        !remoteSession?.runtimeId ||
        !expectedRuntimeId ||
        remoteRuntimeId(remoteSession.runtimeId) === remoteRuntimeId(expectedRuntimeId);
      const reusableSessionId =
        remoteSession &&
        remoteSession.nodeId === placement.node.nodeId &&
        runtimeCompatible &&
        remoteSession.driverSessionId
          ? remoteSession.driverSessionId
          : undefined;
      const priorTurns = remoteSession?.turns.length ? remoteSession.turns : undefined;
      if (placement.node.transportMode === 'remote-cas' && reusableSessionId && !initialInputCandidate.sessionId) {
        initialInputCandidate = { ...initialInputCandidate, sessionId: reusableSessionId };
      }

      const agentType = placement.choice.runtime.agentType;
      const isRoot = candidate.kind.trim().toLowerCase() === 'root';
      if (!isRoot && workspaceRemaining <= 0) {
        runtime.skippedCount += 1;
        continue;
      }
      // Generic remote-cas nodes advertise agentType="default". The resolved
      // CLI/expected runtime is the authoritative identity for cliMaxConcurrent.
      const cliId = normalizeCliCatalogId(cli ?? expectedRuntimeId ?? agentType);
      const cliLimit = cliId ? cliLimits.get(cliId) : undefined;
      if (cliLimit !== undefined && (cliInFlight.get(cliId!) ?? 0) >= cliLimit) {
        runtime.skippedCount += 1;
        continue;
      }
      const remKey = `${placement.node.nodeId}\0${agentType}`;
      remaining.set(remKey, Math.max(0, (remaining.get(remKey) ?? 1) - 1));
      if (!isRoot) workspaceRemaining -= 1;
      if (cliId && cliLimit !== undefined) cliInFlight.set(cliId, (cliInFlight.get(cliId) ?? 0) + 1);
      claimedActors.add(actorId);

      const managedWorktree = resolveActorManagedWorktree(
        { workspace: candidate.workspace, worktreePath: candidate.worktreePath, workDir: candidate.workDir, branch: candidate.branch },
        runtime.env,
      );
      const wtKey = managedWorktree ? canonicalWorktreeKey(managedWorktree.worktreePath) : null;

      plannedDispatches.push({
        preparation: placement.node.transportMode === 'remote-cas' ? {
          controller: new AbortController(), nodeId: placement.node.nodeId,
          inboxSeqs: resolveDispatchedInboxSeqs(candidate, candidateSeq),
        } : undefined,
        candidate,
        actorId,
        candidateSeq,
        routing,
        placement,
        effectiveIssueId,
        remoteSession,
        cli,
        billing,
        reusableSessionId,
        priorTurns,
        initialInputCandidate,
        agentType,
        resolvedCliId: cliId,
        remKey,
        managedWorktree,
        wtKey,
      });
    }

    if (plannedDispatches.length === 0) {
      runtime.budget.updateBudgetExhaustedIdleBackoff({
        allBudgetBlocked: budgetBlockedCount > 0 && budgetBlockedCount === localCandidates.length && reconcilableDispatched.length === 0,
        detail: passBilledBudgetDetail,
        settings: settings ?? {},
        connectedIds,
        policyMode: policy.mode,
        policyDoc,
        now,
      });
      return 0;
    }
    runtime.budgetExhaustedIdleBackoff = null;

    const releaseReservedSlot = (remKey: string): void => {
      remaining.set(remKey, (remaining.get(remKey) ?? 0) + 1);
      if (skippedDueToPlacement || preSkipped > 0) {
        runtime.reschedulePending = true;
      }
    };

    // Group candidates that target the exact same managed worktree so they run sequentially
    // in deterministic priority order, while distinct worktrees/repos/nodes prepare and dispatch
    // concurrently up to `dispatchPrepareConcurrency` without head-of-line blocking.
    const groups = groupPlannedDispatches(plannedDispatches);

    // Register queued plans too. A disconnect and immediate reconnect must
    // invalidate work still waiting behind another actor in this pass.
    for (const plan of plannedDispatches) {
      if (plan.preparation) pending.set(plan.actorId, plan.preparation);
    }
    let nextGroupIdx = 0;
    const workerCount = Math.min(runtime.dispatchPrepareConcurrency, groups.length);
    const workers = Array.from({ length: workerCount }, async () => {
      let count = 0;
      while (nextGroupIdx < groups.length) {
        for (const plan of groups[nextGroupIdx++]!) {
          try {
            count += await executePlannedDispatch(runtime, plan, settings, releaseReservedSlot);
          } finally {
            pending.delete(plan.actorId);
          }
        }
      }
      return count;
    });
    // Don't clear cancellation handles or allow a new poll while another
    // group is still unwinding after a dispatch failure.
    const results = await Promise.allSettled(workers);
    pending.clear();
    return results.reduce((count, result) => {
      if (result.status === 'rejected') throw result.reason;
      return count + result.value;
    }, 0);
  }

  return {
    sendAssignment,
    deferReply,
    holdIdleWorkersOnRevokedNode: (nodeId: string) => holdIdleWorkersOnRevokedNode(runtime, nodeId),
    workerDispatchEnabled: () => workerDispatchEnabled(runtime),
    runDispatchPass,
    prepareSnapshot,
    cancelPreparation,
    invalidatePreparations,
    closePreparations,
  };
}

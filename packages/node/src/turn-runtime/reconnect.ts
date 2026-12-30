import type { WorktreeLeaseListResponse } from '../../../kernel/src/index.ts';
import { isActiveLeaseState } from '../lease-state.ts';
import { normalizeCliCatalogId } from '../scan/cli-models.ts';
import type { RegisteredNodeState } from '../wss-server.ts';
import {
  queryActorTurnTimeoutOptionsFromDb, queryAdoptedActorInboxSeqsFromDb, resolveActorRoutingPlan,
  resolveNodeTurnMaxDurationMs, type DispatchedActorRecord, type DispatchedWorktreeLease,
  type PersistedDispatchedTurnMeta, type RunnableActorCandidate,
} from '../node-turn-routing.ts';
import type { TurnRuntime } from './runtime.ts';
import { matchesTurnLease } from './leases.ts';
import { setBoundedLru, addBoundedSetFifo } from './bounded.ts';

export type AdoptedTurnInbox = Pick<DispatchedActorRecord,
  'oldestInboxSeq' | 'workspaceBinding' | 'deliverablesBinding' | 'inputManifestSha256' | 'blobRefs' | 'dispatchedInboxSeqs' | 'transportMode'>;

const MAX_RECONCILED_NODE_WAKE_EPOCH_ENTRIES = 1024;
const MAX_REOPENED_CANCELLED_TURN_IDS = 1024;

export function resolveDispatchedInboxSeqs(candidate: Pick<RunnableActorCandidate, 'inboxSeqs'>, fallbackSeq: number | null): number[] | undefined {
  const seqSet = new Set<number>();
  if (Array.isArray(candidate.inboxSeqs) && candidate.inboxSeqs.length > 0) {
    for (const raw of candidate.inboxSeqs) {
      const n = Number(raw);
      if (Number.isFinite(n) && n > 0) seqSet.add(Math.trunc(n));
    }
  } else if (fallbackSeq !== null && Number.isFinite(fallbackSeq) && fallbackSeq > 0) {
    seqSet.add(Math.trunc(fallbackSeq));
  }
  return seqSet.size > 0 ? [...seqSet].sort((a, b) => a - b) : undefined;
}

export function createTurnReconnect(runtime: TurnRuntime) {
  function onNodeRegistered(node?: RegisteredNodeState): void {
    runtime.polling.syncPollingTimers();
    const nodeIds = node?.nodeId ? [node.nodeId] : runtime.nodeBridge.connectedNodeIds();
    let adopting = false;
    for (const nodeId of nodeIds) {
      runtime.revokedNodes.delete(nodeId);
      if (runtime.wakeEpoch > 0) {
        setBoundedLru(runtime.reconciledNodeWakeEpoch, nodeId, runtime.wakeEpoch, MAX_RECONCILED_NODE_WAKE_EPOCH_ENTRIES);
      }
      runtime.sessions.flushPendingWorkspaceCleanups(nodeId, node?.nodeId === nodeId ? node : undefined);
      if (adoptUntrackedNodeWorktreeLeases(nodeId, { node: node?.nodeId === nodeId ? node : undefined, wakeOnDone: true })) {
        adopting = true;
      }
    }
    if (!adopting) runtime.polling.wake();
  }

  function onNodeDisconnected(nodeId: string): void {
    runtime.dispatch.invalidatePreparations(nodeId);
    runtime.polling.maybeDetectSystemWake(runtime.now());
    clearTimeout(runtime.adoptionRetries.get(nodeId));
    runtime.adoptionRetries.delete(nodeId);
    let releasedAny = false;
    for (const [actorId, rec] of runtime.dispatchedByActor.entries()) {
      if (rec.nodeId !== nodeId) continue;
      const lease = runtime.nodeBridge.getTurnLease(rec.turnId);
      if (lease === null || !isActiveLeaseState(lease.state)) {
        runtime.dispatchedByActor.delete(actorId); runtime.resolvedCliIdByActor.delete(actorId); runtime.actorByTurnId.delete(rec.turnId); releasedAny = true;
        runtime.budget.releaseTurnBudgetReservation(rec.turnId);
        runtime.leases.stopAndReleaseWorktreeLease(rec.turnId, rec.worktreeLease, 'node_disconnected');
        void runtime.leases.releaseKernelTurnLease(actorId, rec.turnId, 'interrupted', 'node_disconnected');
      }
    }
    const prefix = `${nodeId}\0`;
    for (const key of runtime.nodeRuntimeNackCooldown.keys()) {
      if (key.startsWith(prefix)) runtime.nodeRuntimeNackCooldown.delete(key);
    }
    if (releasedAny || runtime.rpcFn) runtime.polling.wake();
    else runtime.polling.syncPollingTimers();
  }

  function recoverCancelledRemoteTurnMeta(turnId: string, nodeId?: string): PersistedDispatchedTurnMeta | null {
    const cleanTurnId = turnId.trim();
    if (!cleanTurnId || runtime.pendingDrains.has(cleanTurnId)) return null;
    const prior = runtime.turnResultsById.get(cleanTurnId) ?? runtime.results.readPersistedTurnResult(cleanTurnId);
    if (!prior || prior.outcome !== 'cancelled' || prior.transportMode !== 'remote-cas' || !prior.actorId) {
      return null;
    }
    const effectiveNodeId = nodeId?.trim() || prior.nodeId;
    if (!effectiveNodeId || (prior.nodeId && prior.nodeId !== effectiveNodeId)) {
      return null;
    }
    const running = runtime.leases.queryRunningTurnAttemptByTurnId(cleanTurnId);
    const recoverable = running
      ? null
      : runtime.leases.queryRecoverableKernelRestartAttemptByTurnId(cleanTurnId, effectiveNodeId, prior.actorId);
    if (!running && !recoverable) return null;
    const actorId = running?.actorId ?? recoverable?.actorId ?? prior.actorId;
    if (actorId !== prior.actorId) return null;
    const seqs = prior.inboxSeqs?.length ? [...prior.inboxSeqs] : recoverable?.inboxSeqs;
    return {
      turnId: cleanTurnId,
      actorId,
      ...(prior.issueId ? { issueId: prior.issueId } : {}),
      nodeId: effectiveNodeId,
      ...(prior.pinnedNodeId ? { pinnedNodeId: prior.pinnedNodeId } : {}),
      ...(prior.leaseEpoch !== undefined ? { leaseEpoch: prior.leaseEpoch } : {}),
      ...((running?.leaseEpoch ?? recoverable?.receiptEpoch ?? prior.kernelTurnLeaseEpoch) !== undefined
        ? { kernelTurnLeaseEpoch: running?.leaseEpoch ?? recoverable?.receiptEpoch ?? prior.kernelTurnLeaseEpoch }
        : {}),
      ...(prior.workspaceBinding ? { workspaceBinding: prior.workspaceBinding } : {}),
      ...(prior.deliverablesBinding ? { deliverablesBinding: prior.deliverablesBinding } : {}),
      transportMode: 'remote-cas',
      oldestInboxSeq: seqs?.[0] ?? null,
      ...(seqs?.length ? { inboxSeqs: seqs } : {}),
      dispatchedAt: running?.startedAt ?? recoverable?.startedAt ?? prior.completedAt,
    };
  }

  function maybeReopenCancelledRemoteTurn(turnId: string, nodeId?: string): PersistedDispatchedTurnMeta | null {
    const meta = recoverCancelledRemoteTurnMeta(turnId, nodeId);
    if (!meta) return null;
    runtime.settledTurnIds.delete(meta.turnId);
    addBoundedSetFifo(runtime.reopenedCancelledTurnIds, meta.turnId, MAX_REOPENED_CANCELLED_TURN_IDS);
    return meta;
  }

  async function resolveAdoptedTurnInbox(
    actorId: string,
    turnId: string,
    acquiredAt: number,
    resolvedNode: RegisteredNodeState | null,
    fallbackPersisted?: PersistedDispatchedTurnMeta | null,
  ): Promise<AdoptedTurnInbox> {
    const saved = runtime.results.getPersistedDispatchedTurn(turnId) ?? fallbackPersisted ?? null;
    const persisted = saved?.actorId === actorId ? saved : null;
    const transportMode = resolvedNode?.transportMode ?? persisted?.transportMode;
    const claimed = runtime.dispatchReads && transportMode === 'remote-cas'
      ? queryAdoptedActorInboxSeqsFromDb(runtime.dispatchReads, runtime.stmtCache, actorId, turnId)
      : undefined;
    if (claimed || persisted) {
      const seqs = claimed ?? (persisted && resolveDispatchedInboxSeqs(persisted, persisted.oldestInboxSeq));
      return {
        workspaceBinding: persisted?.workspaceBinding,
        deliverablesBinding: persisted?.deliverablesBinding,
        ...(Array.isArray(persisted?.blobRefs) ? { blobRefs: persisted.blobRefs } : {}),
        ...(persisted?.inputManifestSha256 ? { inputManifestSha256: persisted.inputManifestSha256 } : {}),
        oldestInboxSeq: seqs?.[0] ?? null,
        ...(transportMode === 'remote-cas' && seqs?.length ? { dispatchedInboxSeqs: seqs } : {}),
        ...(transportMode ? { transportMode } : {}),
      };
    }

    if (!runtime.dispatchReads && runtime.customListRunnable) {
      try {
        const runnable = await runtime.customListRunnable({
          now: Number.isFinite(acquiredAt) && acquiredAt > 0 ? Math.floor(acquiredAt) : runtime.now(),
          limit: runtime.batchLimit,
          soonWakeupMs: runtime.soonWakeupMs,
        });
        const match = runnable.find((c) => c.actorId?.trim() === actorId);
        if (match) {
          const candidateSeq = match.inboxSeqs?.[0] ?? match.oldestInboxSeq ?? null;
          const seqs =
            transportMode === 'remote-cas'
              ? resolveDispatchedInboxSeqs(match, candidateSeq)
              : undefined;
          return {
            oldestInboxSeq: candidateSeq,
            ...(seqs && seqs.length > 0 ? { dispatchedInboxSeqs: seqs } : {}),
            ...(transportMode ? { transportMode } : {}),
          };
        }
      } catch {
        // Ignore custom listRunnable failures during adoption fallback.
      }
    }

    return {
      oldestInboxSeq: null,
      ...(transportMode ? { transportMode } : {}),
    };
  }

  function isAdoptedRoot(actorId: string): boolean {
    try {
      return runtime.dispatchReads?.actors.getKind(actorId) === 'root';
    } catch {
      return false;
    }
  }

  function resolveAdoptedCliId(
    actorId: string,
    persisted: PersistedDispatchedTurnMeta | null | undefined,
    resolvedNode: RegisteredNodeState | null,
  ): string | null {
    // Persisted dispatch metadata is authoritative. This is required for
    // generic remote-cas runtimes whose advertised agentType is `default`.
    const persistedCliId = normalizeCliCatalogId(persisted?.cliId);
    if (persistedCliId) return persistedCliId;

    // Legacy records may predate cliId. Re-run the normal actor routing plan
    // when the Kernel DB is available so the fallback follows current model /
    // settings policy instead of trusting a generic node advertisement.
    if (runtime.dispatchReads) {
      try {
        const row = runtime.dispatchReads.actors.getRouting(actorId);
        const candidate: RunnableActorCandidate = {
          actorId,
          kind: typeof row?.kind === 'string' && row.kind.trim() ? row.kind.trim() : 'worker',
          model: typeof row?.model === 'string' && row.model.trim() ? row.model.trim() : null,
          ...(persisted?.issueId ? { issueId: persisted.issueId } : {}),
        };
        const settings = runtime.getSettings() ?? null;
        const routing = resolveActorRoutingPlan(candidate, {
          policy: runtime.resolveCurrentPolicyDoc(), settings, env: runtime.env,
        });
        const routeCliId = normalizeCliCatalogId(routing.executionPlan.rawCli);
        if (routeCliId) return routeCliId;
      } catch {
        // Fall through to the advertised runtime for legacy/minimal stores.
      }
    }

    // A concrete runtime is a safe final fallback. Never let `default` erase
    // a known persisted or route-derived CLI identity.
    return normalizeCliCatalogId(resolvedNode?.runtimes[0]?.agentType);
  }

  function adoptUntrackedNodeWorktreeLeases(
    nodeId: string,
    opts?: { node?: RegisteredNodeState; hintTurnIds?: readonly string[]; wakeOnDone?: boolean },
  ): boolean {
    if (runtime.stopping || !runtime.rpcFn) return false;
    const untrackedTurnIds = new Set<string>();
    for (const turnId of opts?.hintTurnIds ?? []) {
      if (turnId && !runtime.actorByTurnId.has(turnId)) untrackedTurnIds.add(turnId);
    }
    for (const lease of runtime.leaseView.listActive(nodeId)) {
      if (!runtime.actorByTurnId.has(lease.turnId)) untrackedTurnIds.add(lease.turnId);
    }
    if (untrackedTurnIds.size === 0) return false;

    const inFlightSet = runtime.adoptingNodeTurnIds.get(nodeId);
    if (runtime.adoptingNodePromises.has(nodeId)) {
      let hasNew = false;
      for (const turnId of untrackedTurnIds) {
        if (!inFlightSet?.has(turnId)) {
          inFlightSet?.add(turnId);
          hasNew = true;
        }
      }
      if (hasNew) runtime.adoptingNodeRecheck.add(nodeId);
      return true;
    }

    clearTimeout(runtime.adoptionRetries.get(nodeId));
    runtime.adoptionRetries.delete(nodeId);
    const trackedSet = new Set<string>(untrackedTurnIds);
    runtime.adoptingNodeTurnIds.set(nodeId, trackedSet);
    const rpc = runtime.rpcFn;
    const task = (async () => {
      try {
        const res = await rpc<WorktreeLeaseListResponse>({
          op: 'worktree_lease.list',
          nodeId,
          activeOnly: true,
        });
        if (runtime.stopping) return;
        const leases = Array.isArray(res?.leases) ? res.leases : [];
        const resolvedNode =
          opts?.node ??
          runtime.nodeBridge.getNode?.(nodeId) ??
          runtime.nodeBridge.listNodes().find((n) => n.nodeId === nodeId) ??
          null;
        const adoptedWorktreeTurnIds = new Set<string>();
        for (const wl of leases) {
          const turnId = wl.turnId?.trim();
          if (!turnId || wl.nodeId !== nodeId) continue;
          if (wl.status !== 'active' && wl.status !== 'waiting_node') continue;
          adoptedWorktreeTurnIds.add(turnId);
          if (runtime.actorByTurnId.has(turnId)) continue;

          const turnLease = runtime.nodeBridge.getTurnLease(turnId);
          const matched = (turnLease !== null && turnLease.nodeId === nodeId) || trackedSet.has(turnId);
          if (!matched) continue;

          const reopenedWorktreeMeta =
            turnLease?.completing === true && runtime.settledTurnIds.has(turnId) && !runtime.pendingDrains.has(turnId)
              ? maybeReopenCancelledRemoteTurn(turnId, nodeId)
              : null;
          const persistedForWorktree = runtime.results.getPersistedDispatchedTurn(turnId) ?? reopenedWorktreeMeta;
          const adoptedWorktreeLease: DispatchedWorktreeLease = {
            leaseId: wl.leaseId,
            leaseEpoch: wl.leaseEpoch,
            worktreePath: wl.worktreePath,
            ttlMs: runtime.worktreeLeaseTtlMs,
          };
          const adoptedInbox = await resolveAdoptedTurnInbox(
            wl.actorId,
            turnId,
            wl.acquiredAt,
            resolvedNode,
            persistedForWorktree,
          );
          if (runtime.stopping) return;
          if (runtime.actorByTurnId.has(turnId)) continue;
          if (runtime.settlement.hasSettledTurn(turnId)) {
            runtime.leases.stopAndReleaseWorktreeLease(turnId, adoptedWorktreeLease, 'adopted_already_settled');
            continue;
          }
          // Resolving the inbox yielded to connection replacement. Only adopt
          // the execution whose owner was observed before that await.
          const latestTurnLease = runtime.nodeBridge.getTurnLease(turnId);
          if (latestTurnLease && !matchesTurnLease({ turnId, nodeId, leaseEpoch: turnLease?.leaseEpoch }, latestTurnLease)) continue;
          const trackedKernelLease = runtime.leases.ensureKernelTurnLeaseTracked(
            wl.actorId,
            turnId,
            persistedForWorktree?.kernelTurnLeaseEpoch,
            nodeId,
          );
          if (latestTurnLease === null && turnLease !== null) {
            runtime.leases.stopAndReleaseWorktreeLease(turnId, adoptedWorktreeLease, 'adopted_lease_missing');
            void runtime.leases.releaseKernelTurnLease(wl.actorId, turnId, 'interrupted', 'adopted_lease_missing');
            runtime.results.deletePersistedDispatchedTurn(turnId);
            continue;
          }
          const effectiveTurnLease = latestTurnLease ?? turnLease;
          if (effectiveTurnLease && !isActiveLeaseState(effectiveTurnLease.state)) {
            runtime.leases.stopAndReleaseWorktreeLease(turnId, adoptedWorktreeLease, `adopted_already_${effectiveTurnLease.state}`);
            runtime.settlement.settleRecoveredTurn(wl.actorId, effectiveTurnLease, persistedForWorktree, adoptedInbox);
            continue;
          }
          const existingActorRec = runtime.dispatchedByActor.get(wl.actorId);
          if (existingActorRec && existingActorRec.turnId !== turnId) {
            const existingLease = runtime.nodeBridge.getTurnLease(existingActorRec.turnId);
            if (existingLease && isActiveLeaseState(existingLease.state)) continue;
            runtime.actorByTurnId.delete(existingActorRec.turnId);
            runtime.leases.stopWorktreeLeaseHeartbeat(existingActorRec.turnId);
          }
          const adoptNow = runtime.now();
          const reflectedAckedAt = Math.min(wl.acquiredAt, adoptNow - runtime.crossingHbAckMarginMs);
          const reflectedNodeLastSeenAt = resolvedNode ? Math.max(0, resolvedNode.lastSeenAt - 1) : 0;
          const adoptedTimeoutOpts = runtime.dispatchReads
            ? queryActorTurnTimeoutOptionsFromDb(runtime.dispatchReads, runtime.stmtCache, wl.actorId, adoptNow, runtime.soonWakeupMs)
            : {};
          const adoptedMaxDurationMs = resolveNodeTurnMaxDurationMs({
            baseMaxDurationMs: runtime.maxTurnDurationMs,
            persistentMaxDurationMs: runtime.persistentMaxTurnDurationMs,
            effort: adoptedTimeoutOpts.effort,
            timeoutMs: adoptedTimeoutOpts.timeoutMs,
          });
          const adoptedRec: DispatchedActorRecord = {
            turnId, leaseEpoch: effectiveTurnLease?.leaseEpoch ?? wl.leaseEpoch,
            isRoot: isAdoptedRoot(wl.actorId),
            nodeId,
            agentType: resolvedNode?.runtimes[0]?.agentType ?? 'default',
            dispatchedAt: wl.acquiredAt,
            ...adoptedInbox,
            nodeLastSeenAt: reflectedNodeLastSeenAt,
            ackedAt: reflectedAckedAt,
            worktreeLease: adoptedWorktreeLease,
            ...(trackedKernelLease ? { kernelTurnLeaseEpoch: trackedKernelLease.leaseEpoch } : {}),
            maxDurationMs: adoptedMaxDurationMs,
            ...(adoptedTimeoutOpts.effort !== undefined ? { effort: adoptedTimeoutOpts.effort } : {}),
          };
          runtime.dispatchedByActor.set(wl.actorId, adoptedRec);
          runtime.resolvedCliIdByActor.set(
            wl.actorId,
            resolveAdoptedCliId(wl.actorId, persistedForWorktree, resolvedNode),
          );
          runtime.leases.heartbeatRemoteTurn(wl.actorId, adoptedRec);
          runtime.actorByTurnId.set(turnId, wl.actorId);
          setBoundedLru(runtime.stickyNodeByActor, wl.actorId, nodeId, runtime.maxTrackedActors);
          runtime.leases.touchTurnCasBlobs(adoptedRec, adoptNow);
          runtime.leases.startWorktreeLeaseHeartbeat(wl.actorId, turnId, nodeId, adoptedWorktreeLease);
        }

        // Adopt non-worktree remote turns (workspace.kind === 'dir' | 'none') that were
        // reconciled as active via Kernel turn_attempts / Gateway persisted dispatch metadata.
        for (const turnId of trackedSet) {
          if (runtime.stopping) return;
          if (adoptedWorktreeTurnIds.has(turnId) || runtime.actorByTurnId.has(turnId)) continue;
          const turnLease = runtime.nodeBridge.getTurnLease(turnId);
          if (turnLease !== null && turnLease.nodeId !== nodeId) continue;
          const reopenedNonWorktreeMeta =
            turnLease?.completing === true && runtime.settledTurnIds.has(turnId) && !runtime.pendingDrains.has(turnId)
              ? maybeReopenCancelledRemoteTurn(turnId, nodeId)
              : null;
          if (runtime.settlement.hasSettledTurn(turnId)) continue;

          const saved =
            runtime.results.getPersistedDispatchedTurn(turnId) ??
            reopenedNonWorktreeMeta ??
            (turnLease?.completing === true ? recoverCancelledRemoteTurnMeta(turnId, nodeId) : null);
          const runningAttempt = runtime.leases.queryRunningTurnAttemptByTurnId(turnId);
          const restartAttempt =
            runningAttempt === null && turnLease?.completing === true
              ? runtime.leases.queryRecoverableKernelRestartAttemptByTurnId(turnId, nodeId)
              : null;
          const actorId = runningAttempt?.actorId ?? restartAttempt?.actorId ?? saved?.actorId;
          if (!actorId) continue;
          const persisted = saved?.actorId === actorId ? saved : null;
          if (persisted?.nodeId && persisted.nodeId !== nodeId) continue;

          const acquiredAt = persisted?.dispatchedAt ?? runningAttempt?.startedAt ?? restartAttempt?.startedAt ?? runtime.now();
          const adoptedInbox = await resolveAdoptedTurnInbox(
            actorId,
            turnId,
            acquiredAt,
            resolvedNode,
            persisted,
          );
          if (runtime.stopping) return;
          if (runtime.actorByTurnId.has(turnId) || runtime.settlement.hasSettledTurn(turnId)) continue;
          // Resolving the inbox yielded to connection replacement. Only adopt
          // the execution whose owner was observed before that await.
          const latestTurnLease = runtime.nodeBridge.getTurnLease(turnId);
          if (latestTurnLease && !matchesTurnLease({ turnId, nodeId, leaseEpoch: turnLease?.leaseEpoch }, latestTurnLease)) continue;
          const trackedKernelLease = runtime.leases.ensureKernelTurnLeaseTracked(
            actorId,
            turnId,
            runningAttempt?.leaseEpoch ?? restartAttempt?.receiptEpoch ?? persisted?.kernelTurnLeaseEpoch,
            nodeId,
          );
          if (latestTurnLease === null && turnLease !== null) {
            void runtime.leases.releaseKernelTurnLease(actorId, turnId, 'interrupted', 'adopted_lease_missing');
            runtime.results.deletePersistedDispatchedTurn(turnId);
            continue;
          }
          const effectiveTurnLease = latestTurnLease ?? turnLease;
          if (effectiveTurnLease && !isActiveLeaseState(effectiveTurnLease.state)) {
            runtime.settlement.settleRecoveredTurn(actorId, effectiveTurnLease, persisted, adoptedInbox);
            continue;
          }
          const existingActorRec = runtime.dispatchedByActor.get(actorId);
          if (existingActorRec && existingActorRec.turnId !== turnId) {
            const existingLease = runtime.nodeBridge.getTurnLease(existingActorRec.turnId);
            if (existingLease && isActiveLeaseState(existingLease.state)) continue;
            runtime.actorByTurnId.delete(existingActorRec.turnId);
            runtime.leases.stopWorktreeLeaseHeartbeat(existingActorRec.turnId);
          }
          const adoptNow = runtime.now();
          const reflectedAckedAt = Math.min(acquiredAt, adoptNow - runtime.crossingHbAckMarginMs);
          const reflectedNodeLastSeenAt = resolvedNode ? Math.max(0, resolvedNode.lastSeenAt - 1) : 0;
          const adoptedTimeoutOpts = runtime.dispatchReads
            ? queryActorTurnTimeoutOptionsFromDb(runtime.dispatchReads, runtime.stmtCache, actorId, adoptNow, runtime.soonWakeupMs)
            : {};
          const adoptedMaxDurationMs = resolveNodeTurnMaxDurationMs({
            baseMaxDurationMs: runtime.maxTurnDurationMs,
            persistentMaxDurationMs: runtime.persistentMaxTurnDurationMs,
            effort: adoptedTimeoutOpts.effort,
            timeoutMs: adoptedTimeoutOpts.timeoutMs,
          });
          const adoptedRec: DispatchedActorRecord = {
            turnId, leaseEpoch: effectiveTurnLease?.leaseEpoch ?? persisted?.leaseEpoch,
            isRoot: isAdoptedRoot(actorId),
            nodeId,
            agentType: resolvedNode?.runtimes[0]?.agentType ?? 'default',
            dispatchedAt: acquiredAt,
            ...(persisted?.pinnedNodeId ? { pinnedNodeId: persisted.pinnedNodeId } : {}),
            ...(persisted?.issueId ? { issueId: persisted.issueId } : {}),
            ...(persisted?.remotePrompt ? { remotePrompt: persisted.remotePrompt } : {}),
            ...(persisted?.requiredCapabilities?.length ? { requiredCapabilities: [...persisted.requiredCapabilities] } : {}),
            ...(persisted?.sandboxMode ? { sandboxMode: persisted.sandboxMode } : {}),
            ...adoptedInbox,
            nodeLastSeenAt: reflectedNodeLastSeenAt,
            ackedAt: reflectedAckedAt,
            ...(trackedKernelLease ? { kernelTurnLeaseEpoch: trackedKernelLease.leaseEpoch } : {}),
            maxDurationMs: adoptedMaxDurationMs,
            ...(adoptedTimeoutOpts.effort !== undefined ? { effort: adoptedTimeoutOpts.effort } : {}),
          };
          runtime.dispatchedByActor.set(actorId, adoptedRec);
          runtime.resolvedCliIdByActor.set(
            actorId,
            resolveAdoptedCliId(actorId, persisted, resolvedNode),
          );
          runtime.leases.heartbeatRemoteTurn(actorId, adoptedRec);
          runtime.actorByTurnId.set(turnId, actorId);
          setBoundedLru(runtime.stickyNodeByActor, actorId, nodeId, runtime.maxTrackedActors);
          runtime.leases.touchTurnCasBlobs(adoptedRec, adoptNow);
        }
      } catch (err) {
        runtime.log({
          event: 'gateway.node_turn_dispatcher.adopt_worktree_leases_error',
          ts: runtime.now(), nodeId, error: err instanceof Error ? err.message : String(err),
        });
        // Registration and reconciliation may coalesce into a single failed
        // list. Retry even if the node has no additional turns to announce.
        if (!runtime.stopping && runtime.nodeBridge.connectedNodeIds().includes(nodeId)) {
          const timer = setTimeout(() => {
            runtime.adoptionRetries.delete(nodeId);
            if (runtime.nodeBridge.connectedNodeIds().includes(nodeId)) {
              adoptUntrackedNodeWorktreeLeases(nodeId, { wakeOnDone: true });
            }
          }, 500);
          timer.unref();
          runtime.adoptionRetries.set(nodeId, timer);
        }
      } finally {
        runtime.adoptingNodePromises.delete(nodeId);
        runtime.adoptingNodeTurnIds.delete(nodeId);
        const shouldRecheck = runtime.adoptingNodeRecheck.delete(nodeId);
        const rechecked = shouldRecheck && !runtime.stopping
          ? adoptUntrackedNodeWorktreeLeases(nodeId, { node: opts?.node, wakeOnDone: opts?.wakeOnDone })
          : false;
        if (!rechecked && opts?.wakeOnDone !== false && runtime.running && !runtime.stopping) {
          runtime.polling.wake();
        }
      }
    })();
    runtime.adoptingNodePromises.set(nodeId, task);
    runtime.leases.trackLeaseOp(task);
    return true;
  }

  return {
    onNodeRegistered, onNodeDisconnected, recoverCancelledRemoteTurnMeta, adoptUntrackedNodeWorktreeLeases,
    maybeReopenCancelledRemoteTurn, isAdoptedRoot,
  };
}

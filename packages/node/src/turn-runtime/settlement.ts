import { TURN_BUSY_REASON } from '../protocol.ts';
import { isActiveLeaseState, type LeaseTransitionEvent, type TurnLeaseRecord } from '../lease-state.ts';
import { isStaleRemoteSessionError } from '../setup/drivers.ts';
import { redactSecrets } from '../../../platform/src/index.ts';
import {
  buildRemainingConcurrencyMap, queryAdoptedActorInboxSeqsFromDb, resolveActorRoutingPlan, selectNodePlacement,
  type DispatchedActorRecord, type DispatchedWorktreeLease, type NodeTurnCompleteMeta,
  type PersistedDispatchedTurnMeta, type RunnableActorCandidate,
} from '../node-turn-routing.ts';
import type { TurnRuntime } from './runtime.ts';
import { matchesTurnLease } from './leases.ts';
import { setBoundedLru } from './bounded.ts';
import { isBusyCompletion } from './results.ts';
import type { AdoptedTurnInbox } from './reconnect.ts';

const DEFAULT_DISK_FULL_NODE_COOLDOWN_MS = 60_000;

const REMOTE_DISK_FULL_ERROR_RE = /\b(?:ENOSPC|EDQUOT|disk_full)\b|no space left on device|disk quota exceeded/i;

export function isRemoteDiskFullError(error: string | undefined): boolean {
  return typeof error === 'string' && REMOTE_DISK_FULL_ERROR_RE.test(error);
}

export function createTurnSettlement(runtime: TurnRuntime) {
  function onTurnComplete(turnId: string, outcome: 'ok' | 'error' | 'cancelled' = 'ok', meta?: NodeTurnCompleteMeta): void {
    if (runtime.dispatch.deferReply(turnId, () => onTurnComplete(turnId, outcome, meta))) return;
    const cleanTurnId = turnId.trim();
    if (!cleanTurnId) return;
    const actorId = runtime.actorByTurnId.get(cleanTurnId);
    const rec = actorId ? runtime.dispatchedByActor.get(actorId) : undefined;
    const lease = runtime.nodeBridge.getTurnLease(cleanTurnId);
    const report = { turnId: cleanTurnId, nodeId: meta?.nodeId, leaseEpoch: meta?.leaseEpoch };
    if (lease && !matchesTurnLease(lease, report)) return;
    if (actorId && rec && rec.turnId === cleanTurnId) {
      if (!matchesTurnLease(rec, report) || (lease && !matchesTurnLease(rec, lease))) return;
      settleGuardedTurn(actorId, rec, outcome, undefined, runtime.now(), true, meta);
      return;
    }
    if (outcome !== 'cancelled' && !runtime.pendingDrains.has(cleanTurnId) && runtime.settledTurnIds.has(cleanTurnId)) {
      runtime.reconnect.maybeReopenCancelledRemoteTurn(cleanTurnId, meta?.nodeId ?? lease?.nodeId);
    }
    if (lease && !isActiveLeaseState(lease.state) && !hasSettledTurn(cleanTurnId) &&
        trySettleUntrackedTurn(lease, meta)) return;
    // The lease transition may already have released the dispatch guard.
    if (isBusyCompletion(outcome, meta?.error ?? lease?.error)) return;
    runtime.results.recordTurnResult({
      turnId: cleanTurnId,
      ...(meta?.actorId !== undefined ? { actorId: meta.actorId } : {}),
      ...(meta?.nodeId !== undefined ? { nodeId: meta.nodeId } : lease?.nodeId !== undefined ? { nodeId: lease.nodeId } : {}),
      ...(meta?.leaseEpoch !== undefined ? { leaseEpoch: meta.leaseEpoch } : lease?.leaseEpoch !== undefined ? { leaseEpoch: lease.leaseEpoch } : {}),
      outcome,
      ...(meta?.outputSha256 !== undefined ? { outputSha256: meta.outputSha256 } : lease?.outputSha256 !== undefined ? { outputSha256: lease.outputSha256 } : {}),
      ...(meta?.error !== undefined ? { error: meta.error } : lease?.error !== undefined ? { error: lease.error } : {}),
      completedAt: meta?.completedAt ?? lease?.completedAt ?? runtime.now(),
    });
  }

  function releaseBusyTurn(actorId: string, turnId: string, now: number, allowWake = true): void {
    void runtime.leases.releaseKernelTurnLease(actorId, turnId, 'released');
    // Replayed completion and worktree adoption can both observe the same lease.
    // Hold only this actor across heartbeat/adoption wakes, leaving root eligible.
    if ((runtime.busyUntil.get(actorId) ?? 0) > now) return;
    setBoundedLru(runtime.busyUntil, actorId, now + runtime.nackCooldownMs, runtime.maxTrackedActors);
    if (allowWake) runtime.polling.scheduleDelayedWake(runtime.nackCooldownMs);
  }

  function releaseAdoptedTurn(actorId: string, lease: TurnLeaseRecord): void {
    // Checkpoint delivery may have taken over settlement while adoption
    // awaited the lease list or inbox. It owns release even after finishing.
    if (hasSettledTurn(lease.turnId)) return;
    setBoundedLru(runtime.settledTurnIds, lease.turnId, runtime.now(), runtime.maxTrackedActors);
    if (isBusyCompletion(lease.outcome, lease.error)) {
      releaseBusyTurn(actorId, lease.turnId, runtime.now());
      return;
    }
    const outcome = lease.state === 'cancelled' ? 'interrupted' : lease.outcome === 'error' ? 'failed' : 'released';
    void runtime.leases.releaseKernelTurnLease(actorId, lease.turnId, outcome, lease.cancelReason ?? lease.error);
  }

  function hasExhaustedTurnAttempts(actorId: string, seq: number, turnId?: string): boolean {
    if (!runtime.dispatchReads) return false;
    const isExhausted = (row: { attempt_num?: unknown; max_attempts?: unknown } | undefined): boolean => {
      if (!row) return false;
      const attemptNum = Number(row.attempt_num);
      const maxAttempts = Number(row.max_attempts);
      return Number.isFinite(attemptNum) && Number.isFinite(maxAttempts) && maxAttempts > 0 && attemptNum >= maxAttempts;
    };
    if (turnId) {
      try {
        if (isExhausted(runtime.dispatchReads.turnAttempts.getLimitsByTurn(actorId, turnId))) return true;
      } catch {
        // Minimal/legacy DB without turn_attempts table.
      }
    }
    try {
      if (isExhausted(runtime.dispatchReads.turnAttempts.getLimitsByInboxSeq(actorId, seq))) return true;
    } catch {
      // Minimal/legacy DB without turn_attempt_inbox/turn_attempts tables.
    }
    return false;
  }

  function markNodeDiskFullCooldown(nodeId: string, agentType: string | undefined, now: number): void {
    const cleanNodeId = nodeId.trim();
    if (!cleanNodeId) return;
    const cooldownMs = Math.max(runtime.nackCooldownMs, DEFAULT_DISK_FULL_NODE_COOLDOWN_MS);
    const cooldownUntil = now + cooldownMs;
    const currentNode =
      runtime.nodeBridge.getNode?.(cleanNodeId) ?? runtime.nodeBridge.listNodes().find((n) => n.nodeId === cleanNodeId);
    // Keep nackedAtNodeLastSeenAt >= cooldownUntil so periodic `healthy` heartbeats from a full node
    // do not prematurely clear the disk-full routing cooldown before space is reclaimed or failover runs.
    const nackedAtNodeLastSeenAt = Math.max(currentNode?.lastSeenAt ?? 0, cooldownUntil);
    const agents = new Set<string>();
    if (agentType?.trim()) agents.add(agentType.trim());
    for (const rt of currentNode?.runtimes ?? []) {
      if (rt.agentType?.trim()) agents.add(rt.agentType.trim());
    }
    if (agents.size === 0) agents.add('default');
    for (const ag of agents) {
      runtime.nodeRuntimeNackCooldown.set(`${cleanNodeId}\0${ag}`, { cooldownUntil, nackedAtNodeLastSeenAt });
    }
  }

  function isNodeDiskFullCooledDown(nodeId: string, now: number): boolean {
    const prefix = `${nodeId.trim()}\0`;
    if (prefix === '\0') return false;
    for (const [key, cd] of runtime.nodeRuntimeNackCooldown.entries()) {
      if (key.startsWith(prefix) && now < cd.cooldownUntil && cd.nackedAtNodeLastSeenAt >= cd.cooldownUntil) {
        return true;
      }
    }
    return false;
  }

  function hasAlternateNodeForDiskFullFailover(
    actorId: string,
    rec: Pick<DispatchedActorRecord, 'pinnedNodeId' | 'issueId' | 'requiredCapabilities' | 'sandboxMode'>,
    failedNodeId: string,
    now: number,
  ): boolean {
    if (rec.pinnedNodeId && rec.pinnedNodeId === failedNodeId) return false;
    const connectedSet = new Set(runtime.nodeBridge.connectedNodeIds());
    const otherNodes = runtime.nodeBridge
      .listNodes()
      .filter(
        (n) =>
          n.nodeId !== failedNodeId &&
          n.connected !== false &&
          connectedSet.has(n.nodeId) &&
          n.status !== 'draining' &&
          n.status !== 'offline',
      );
    if (otherNodes.length === 0) return false;
    let actorKind = 'worker';
    let actorModel: string | null = null;
    if (runtime.dispatchReads) {
      try {
        const row = runtime.dispatchReads.actors.getRouting(actorId);
        if (typeof row?.kind === 'string' && row.kind.trim()) actorKind = row.kind.trim();
        if (typeof row?.model === 'string' && row.model.trim()) actorModel = row.model.trim();
      } catch { /* ignore */ }
    }
    const probeCandidate: RunnableActorCandidate = {
      actorId,
      kind: actorKind,
      model: actorModel,
      ...(rec.issueId ? { issueId: rec.issueId } : {}),
      ...(rec.requiredCapabilities?.length ? { requiredCapabilities: [...rec.requiredCapabilities] } : {}),
      ...(rec.sandboxMode ? { sandboxMode: rec.sandboxMode } : {}),
      preferRemoteCas: true,
    };
    const remaining = buildRemainingConcurrencyMap(
      otherNodes,
      runtime.dispatchedByActor.values(),
      runtime.crossingHbAckMarginMs,
      runtime.crossingHbUnackedMarginMs,
    );
    const policyDoc = runtime.resolveCurrentPolicyDoc();
    const settings = runtime.getSettings() ?? null;
    const routing = resolveActorRoutingPlan(probeCandidate, { policy: policyDoc, settings, env: runtime.env });
    return (
      selectNodePlacement(
        probeCandidate,
        routing,
        otherNodes,
        remaining,
        runtime.stickyNodeByActor,
        runtime.nodeRuntimeNackCooldown,
        now,
      ) !== null
    );
  }

  function terminalRemoteError(actorId: string, seq: number, error: string, turnId?: string): boolean {
    if (!runtime.commitBoundary || !runtime.dispatchReads) return false;
    if (turnId && runtime.terminalDiskFullTurns.has(turnId)) return true;
    const prior = runtime.actorBackoff.get(actorId);
    return /^remote_cas_snapshot_too_large\b/.test(error)
      || /remote_cas_(no_supported_runtime|capability_denied|unsafe_root|workspace_conflict|workspace_rebound|deliverables_rebound|deliverables_dir_unsafe|invalid_deliverables|git_sync_(?:bundle_too_large|patch_too_large|untracked_too_large|too_many_untracked_files)|manifest_too_large|invalid_attachment|missing_prompt)\b/.test(error)
      || /\bAUTH_REQUIRED\b/i.test(error)
      || (prior?.lastOldestInboxSeq === seq && prior.attempts >= 2)
      || hasExhaustedTurnAttempts(actorId, seq, turnId);
  }

  function settleGuardedTurn(
    actorId: string, rec: DispatchedActorRecord, outcome: 'ok' | 'error' | 'cancelled',
    cancelReason: string | undefined, now: number, allowWake: boolean,
    meta?: NodeTurnCompleteMeta,
    skipBackoff = false,
  ): void {
    const alreadySettled = hasSettledTurn(rec.turnId);
    setBoundedLru(runtime.settledTurnIds, rec.turnId, now, runtime.maxTrackedActors);
    if (cancelReason?.startsWith('node_nack:')) { runtime.leases.applyNodeNackCooldown(actorId, rec, cancelReason, now); return; }
    if (runtime.dispatchedByActor.get(actorId)?.turnId === rec.turnId) {
      runtime.dispatchedByActor.delete(actorId);
      runtime.resolvedCliIdByActor.delete(actorId);
    }
    runtime.actorByTurnId.delete(rec.turnId);
    runtime.leases.clearRemoteLiveContextTelemetry(actorId, rec.turnId);
    const lease = runtime.nodeBridge.getTurnLease(rec.turnId);
    // A reconnect may deliver turn.complete before worktree_lease.list returns.
    // Resolve the same Kernel membership for the receipt and the actual drain.
    const claimed = rec.transportMode === 'remote-cas' && runtime.dispatchReads
      ? queryAdoptedActorInboxSeqsFromDb(runtime.dispatchReads, runtime.stmtCache, actorId, rec.turnId,
          runtime.kernelTurnLeases.get(rec.turnId)?.leaseEpoch ?? rec.kernelTurnLeaseEpoch)
      : undefined;
    const resultInboxSeqs = claimed ?? rec.dispatchedInboxSeqs ??
      (rec.oldestInboxSeq !== null ? [rec.oldestInboxSeq] : undefined);
    const outputSha256 = meta?.outputSha256 ?? lease?.outputSha256;
    const sessionId = meta?.sessionId ?? lease?.sessionId;
    const errorMsg = meta?.error ?? lease?.error ?? cancelReason;
    if (isBusyCompletion(outcome, errorMsg)) {
      runtime.results.deletePersistedDispatchedTurn(rec.turnId);
      runtime.leases.stopAndReleaseWorktreeLease(rec.turnId, rec.worktreeLease, TURN_BUSY_REASON);
      runtime.budget.releaseTurnBudgetReservation(rec.turnId);
      releaseBusyTurn(actorId, rec.turnId, now, allowWake);
      return;
    }
    const completedAt = meta?.completedAt ?? lease?.completedAt ?? now;
    const failureDiagnostics =
      outcome === 'error' && rec.transportMode === 'remote-cas'
        ? runtime.results.buildFailureDiagnostics({
            turnId: rec.turnId,
            actorId,
            nodeId: meta?.nodeId ?? rec.nodeId,
            outputSha256,
            progressTail: rec.progressTail,
            existingDiagnostics: meta?.diagnostics,
          })
        : undefined;
    const { record } = runtime.results.recordTurnResult({
      turnId: rec.turnId,
      transportMode: rec.transportMode,
      workspaceBinding: rec.workspaceBinding,
      deliverablesBinding: rec.deliverablesBinding,
      actorId,
      ...(rec.issueId ? { issueId: rec.issueId } : {}),
      nodeId: meta?.nodeId ?? rec.nodeId,
      ...(meta?.leaseEpoch !== undefined ? { leaseEpoch: meta.leaseEpoch } : lease?.leaseEpoch !== undefined ? { leaseEpoch: lease.leaseEpoch } : {}),
      outcome,
      ...(outputSha256 !== undefined ? { outputSha256 } : {}),
      ...(sessionId !== undefined ? { sessionId } : {}),
      ...(errorMsg !== undefined ? { error: errorMsg } : {}),
      ...(failureDiagnostics !== undefined ? { diagnostics: failureDiagnostics } : {}),
      completedAt,
      ...(resultInboxSeqs ? { inboxSeqs: resultInboxSeqs } : {}),
    });
    if (rec.transportMode === 'remote-cas') {
      runtime.leases.emitRemoteLiveEvent({
        actorId,
        turnId: rec.turnId,
        kind: 'status',
        ts: completedAt,
        text: outcome === 'ok' ? 'completed' : outcome === 'cancelled' ? 'cancelled' : 'failed',
        meta: {
          nodeId: meta?.nodeId ?? rec.nodeId,
          transportMode: 'remote-cas',
          ...(rec.issueId ? { issueId: rec.issueId } : {}),
          outcome,
          ...(errorMsg ? { error: redactSecrets(errorMsg).slice(0, 500) } : {}),
        },
      });
    }
    if (rec.transportMode === 'remote-cas' && outcome === 'ok') {
      runtime.sessions.recordRemoteSessionTurnComplete({
        actorId,
        issueId: rec.issueId,
        nodeId: meta?.nodeId ?? rec.nodeId,
        ...(rec.pinnedNodeId ? { pinnedNodeId: rec.pinnedNodeId } : {}),
        turnId: rec.turnId,
        prompt: rec.remotePrompt,
        outputSha256,
        sessionId,
        requiredCapabilities: rec.requiredCapabilities,
        sandboxMode: rec.sandboxMode,
        workspaceRoot: rec.workspaceBinding?.root,
        outcome,
        completedAt,
      });
    } else if (rec.transportMode === 'remote-cas' && outcome === 'error') {
      runtime.log({
        event: 'gateway.node_turn_dispatcher.remote_turn_error_diagnostics',
        ts: completedAt,
        actorId,
        nodeId: meta?.nodeId ?? rec.nodeId,
        turnId: rec.turnId,
        ...(errorMsg ? { error: redactSecrets(errorMsg).slice(0, 1000) } : {}),
        ...(outputSha256 ? { outputSha256 } : {}),
        ...(failureDiagnostics ? { diagnostics: failureDiagnostics } : {}),
      });
      if (isStaleRemoteSessionError(errorMsg)) {
        runtime.sessions.invalidateRemoteSessionDriverId(actorId, rec.issueId, completedAt);
      }
      if (typeof errorMsg === 'string' && errorMsg.includes('remote_cas_git_sync_base_missing')) {
        runtime.sessions.invalidateRemoteSessionGitSync(actorId, rec.issueId, completedAt);
        const failedGitCommonDir =
          runtime.gitCommonDirByTurnId.get(rec.turnId) ??
          (rec.workspaceBinding?.root ? runtime.gitCommonDirByRoot.get(rec.workspaceBinding.root) : undefined);
        runtime.sessions.invalidateNodeRepoSyncedCommits(meta?.nodeId ?? rec.nodeId, failedGitCommonDir);
      }
    }
    runtime.gitCommonDirByTurnId.delete(rec.turnId);
    runtime.results.deletePersistedDispatchedTurn(rec.turnId);
    runtime.leases.stopAndReleaseWorktreeLease(rec.turnId, rec.worktreeLease, `turn_${outcome}`);
    if (outcome !== 'ok') {
      let diskFullFailoverReady = false;
      if (rec.transportMode === 'remote-cas' && outcome === 'error' && isRemoteDiskFullError(errorMsg)) {
        const failedNodeId = meta?.nodeId ?? rec.nodeId;
        if (runtime.stickyNodeByActor.get(actorId) === failedNodeId) {
          runtime.stickyNodeByActor.delete(actorId);
        }
        markNodeDiskFullCooldown(failedNodeId, rec.agentType, now);
        if (hasAlternateNodeForDiskFullFailover(actorId, rec, failedNodeId, now)) {
          diskFullFailoverReady = true;
        } else {
          runtime.terminalDiskFullTurns.add(rec.turnId);
        }
      }
      const isTerminalErr =
        rec.transportMode === 'remote-cas' &&
        outcome === 'error' &&
        Boolean(resultInboxSeqs?.length) &&
        terminalRemoteError(actorId, resultInboxSeqs![0]!, errorMsg ?? '', rec.turnId);
      runtime.terminalDiskFullTurns.delete(rec.turnId);
      if (isTerminalErr) {
        runtime.receipt.queueRemoteFailure(record);
        return;
      }
      // The Kernel lease also holds the estimate. Do not reopen the slot
      // between a failed remote call and accounting for its partial usage.
      const release = () => {
        runtime.budget.releaseTurnBudgetReservation(rec.turnId);
        return runtime.leases.releaseKernelTurnLease(actorId, rec.turnId, outcome === 'cancelled' ? 'interrupted' : 'failed', errorMsg);
      };
      const reconciliation = rec.transportMode === 'remote-cas' && runtime.receipt.reconcileNonTerminalRemoteSpend(actorId, rec.turnId, record);
      if (reconciliation) runtime.leases.trackLeaseOp(reconciliation.finally(release));
      else void release();
      if (skipBackoff) {
        runtime.actorBackoff.delete(actorId);
        if (allowWake) runtime.polling.wake();
      } else if (diskFullFailoverReady) {
        const attempts = (runtime.actorBackoff.get(actorId)?.attempts ?? 0) + 1;
        setBoundedLru(
          runtime.actorBackoff,
          actorId,
          { attempts, cooldownUntil: now, lastOldestInboxSeq: rec.oldestInboxSeq },
          runtime.maxTrackedActors,
        );
        if (allowWake) runtime.polling.wake();
      } else {
        runtime.polling.recordActorBackoff(actorId, now, rec.oldestInboxSeq, allowWake);
      }
      return;
    }
    if (rec.transportMode === 'remote-cas' && (runtime.commitBoundary || runtime.customDrainInbox || runtime.rpcFn)) {
      if (alreadySettled) {
        // The first settlement owns its Kernel lease until writeback ends.
        if (!runtime.drainingActors.has(actorId) && allowWake) runtime.polling.wake();
        return;
      }
      const candidateSeqs = [...(resultInboxSeqs ?? [])];
      const seqsToDrain = runtime.dispatchReads
        ? candidateSeqs.filter((seq) => runtime.polling.isInboxSeqStillUndrained(seq))
        : candidateSeqs;
      if (seqsToDrain.length > 0) {
        runtime.receipt.drainRemoteCasInbox(actorId, rec, seqsToDrain, allowWake);
        return;
      }
      runtime.budget.releaseTurnBudgetReservation(rec.turnId);
      void runtime.leases.releaseKernelTurnLease(actorId, rec.turnId, 'released');
      runtime.actorBackoff.delete(actorId);
      if (allowWake) runtime.polling.wake();
      return;
    }
    runtime.budget.releaseTurnBudgetReservation(rec.turnId);
    void runtime.leases.releaseKernelTurnLease(actorId, rec.turnId, 'released');
    if (rec.oldestInboxSeq !== null) {
      if (runtime.dispatchReads) {
        if (runtime.polling.isInboxSeqStillUndrained(rec.oldestInboxSeq)) { runtime.polling.recordActorBackoff(actorId, now, rec.oldestInboxSeq, allowWake); return; }
        runtime.actorBackoff.delete(actorId);
      } else setBoundedLru(runtime.lastOkSeqByActor, actorId, rec.oldestInboxSeq, runtime.maxTrackedActors);
    } else runtime.actorBackoff.delete(actorId);
    if (allowWake) runtime.polling.wake();
  }

  function handleLeaseTransition(ev: LeaseTransitionEvent): void {
    if (runtime.dispatch.deferReply(ev.turnId, () => handleLeaseTransition(ev))) return;
    runtime.polling.maybeDetectSystemWake(runtime.now());
    if (ev.to === 'connected' && ev.reason === 'adopted_on_reconnect') {
      if (!runtime.actorByTurnId.has(ev.turnId)) {
        runtime.reconnect.adoptUntrackedNodeWorktreeLeases(ev.nodeId, { hintTurnIds: [ev.turnId], wakeOnDone: true });
      }
      return;
    }
    const actorId = runtime.actorByTurnId.get(ev.turnId);
    const rec = actorId ? runtime.dispatchedByActor.get(actorId) : undefined;
    const lease = runtime.nodeBridge.getTurnLease(ev.turnId);
    if ((rec && !matchesTurnLease(rec, ev)) || (lease && !matchesTurnLease(lease, ev))) return;
    if (ev.to === 'connected' && ev.reason === 'reconciled_reconnect') {
      // The handshake matched the node, turn and epoch. Record receipt before
      // registration wakes the dispatcher, even if turn.ack was lost.
      if (rec?.turnId === ev.turnId && rec.nodeId === ev.nodeId) rec.ackedAt ??= runtime.now();
      return;
    }
    if (ev.to === 'waiting_node') {
      if (actorId && rec && rec.turnId === ev.turnId && rec.worktreeLease) {
        const now = runtime.now();
        const lostReason = runtime.leases.resolveLostWorktreeLeaseReason(rec.worktreeLease, now);
        if (lostReason) {
          runtime.leases.cancelActorTurn(actorId, lostReason, { expectedTurnId: rec.turnId, skipBackoff: true, wake: true });
        } else {
          const wtStatus = runtime.leases.queryWorktreeLeaseStatus(rec.worktreeLease.leaseId);
          if (wtStatus.state === 'found' && wtStatus.status === 'waiting_node' && wtStatus.expiresAt > now) {
            runtime.polling.scheduleDelayedWake(wtStatus.expiresAt - now + 1);
          }
        }
      }
      return;
    }
    if (ev.to !== 'completed' && ev.to !== 'cancelled') return;
    const meta: NodeTurnCompleteMeta = {
      nodeId: ev.nodeId,
      leaseEpoch: ev.leaseEpoch,
      completedAt: ev.ts,
      ...(ev.outputSha256 !== undefined ? { outputSha256: ev.outputSha256 } : lease?.outputSha256 !== undefined ? { outputSha256: lease.outputSha256 } : {}),
      ...(ev.sessionId !== undefined ? { sessionId: ev.sessionId } : lease?.sessionId !== undefined ? { sessionId: lease.sessionId } : {}),
      ...(ev.error !== undefined ? { error: ev.error } : lease?.error !== undefined ? { error: lease.error } : {}),
    };
    if (actorId && rec && rec.turnId === ev.turnId) {
      settleGuardedTurn(
        actorId,
        rec,
        lease?.outcome ?? (ev.to === 'cancelled' ? 'cancelled' : 'ok'),
        lease?.cancelReason ?? (ev.to === 'cancelled' ? ev.reason : undefined),
        runtime.now(),
        true,
        meta,
        runtime.skipBackoffCancelTurns.has(ev.turnId),
      );
      return;
    }
    if (ev.to === 'completed' && !runtime.pendingDrains.has(ev.turnId) && runtime.settledTurnIds.has(ev.turnId)) {
      runtime.reconnect.maybeReopenCancelledRemoteTurn(ev.turnId, ev.nodeId);
    }
    if (hasSettledTurn(ev.turnId)) return;
    if (lease && trySettleUntrackedTurn(lease, meta)) return;
    if (isBusyCompletion(lease?.outcome, meta.error)) {
      runtime.budget.releaseTurnBudgetReservation(ev.turnId);
      return;
    }
    if (ev.to === 'completed') {
      // Legacy bridges may only identify the actor after async adoption.
      runtime.results.recordTurnResult({ ...meta, turnId: ev.turnId, outcome: lease?.outcome ?? 'ok', completedAt: ev.ts });
    }
  }

  function hasSettledTurn(turnId: string): boolean {
    return runtime.settledTurnIds.has(turnId) || runtime.pendingDrains.has(turnId);
  }

  function trySettleUntrackedTurn(lease: TurnLeaseRecord, meta?: NodeTurnCompleteMeta): boolean {
    const { turnId } = lease;
    const running = runtime.leases.queryRunningTurnAttemptByTurnId(turnId);
    const restart = running ? null : runtime.leases.queryRecoverableKernelRestartAttemptByTurnId(turnId, lease.nodeId);
    const reopened = !isActiveLeaseState(lease.state) && lease.state === 'completed'
      ? runtime.reconnect.maybeReopenCancelledRemoteTurn(turnId, lease.nodeId)
      : null;
    const saved = runtime.results.getPersistedDispatchedTurn(turnId) ?? reopened;
    const actorId = running?.actorId ?? restart?.actorId ?? saved?.actorId;
    if (!actorId) return false;
    const persisted = saved?.actorId === actorId ? saved : null;
    if (persisted?.nodeId && !matchesTurnLease(lease, persisted)) return false;
    runtime.leases.ensureKernelTurnLeaseTracked(
      actorId,
      turnId,
      running?.leaseEpoch ?? restart?.receiptEpoch ?? persisted?.kernelTurnLeaseEpoch,
      lease.nodeId,
    );
    settleRecoveredTurn(actorId, lease, persisted, undefined, meta);
    return true;
  }

  function queryLiveWorktreeLeaseForTurn(turnId: string, nodeId: string): DispatchedWorktreeLease | undefined {
    if (!runtime.dispatchReads) return undefined;
    try {
      const row = runtime.dispatchReads.worktreeLeases.findLiveForTurn(turnId, nodeId);
      if (!row || typeof row.lease_id !== 'string' || typeof row.worktree_path !== 'string') return undefined;
      const leaseEpoch = Number(row.lease_epoch);
      if (!Number.isInteger(leaseEpoch) || leaseEpoch <= 0) return undefined;
      return {
        leaseId: row.lease_id,
        leaseEpoch,
        worktreePath: row.worktree_path,
        ttlMs: runtime.worktreeLeaseTtlMs,
      };
    } catch {
      return undefined;
    }
  }

  function settleRecoveredTurn(
    actorId: string, lease: TurnLeaseRecord, persisted: PersistedDispatchedTurnMeta | null,
    adopted?: AdoptedTurnInbox,
    meta?: NodeTurnCompleteMeta,
  ): void {
    const { turnId, nodeId } = lease;
    const transportMode = adopted?.transportMode ?? persisted?.transportMode ??
      runtime.nodeBridge.getNode?.(nodeId)?.transportMode ??
      runtime.nodeBridge.listNodes().find(node => node.nodeId === nodeId)?.transportMode;
    // Only a successful remote delivery needs to take over settlement from
    // adoption. Preserve the adoption release and busy cooldown for the rest.
    if (adopted && (transportMode !== 'remote-cas' || lease.state !== 'completed' || lease.outcome !== 'ok' ||
        adopted.oldestInboxSeq === null || !(runtime.commitBoundary || runtime.customDrainInbox || runtime.rpcFn))) {
      runtime.results.deletePersistedDispatchedTurn(turnId);
      releaseAdoptedTurn(actorId, lease);
      return;
    }
    const recoveredWorktreeLease = queryLiveWorktreeLeaseForTurn(turnId, nodeId);
    const rec: DispatchedActorRecord = {
      ...persisted, ...adopted, turnId, nodeId, transportMode,
      agentType: 'default', dispatchedAt: persisted?.dispatchedAt ?? lease.createdAt,
      nodeLastSeenAt: 0, ackedAt: lease.createdAt,
      oldestInboxSeq: adopted ? adopted.oldestInboxSeq : persisted?.oldestInboxSeq ?? null,
      dispatchedInboxSeqs: adopted ? adopted.dispatchedInboxSeqs : persisted?.inboxSeqs,
      ...(recoveredWorktreeLease ? { worktreeLease: recoveredWorktreeLease } : {}),
    };
    settleGuardedTurn(actorId, rec, lease.outcome ?? (lease.state === 'cancelled' ? 'cancelled' : 'ok'),
      lease.cancelReason, runtime.now(), true, meta);
  }

  return {
    onTurnComplete, isNodeDiskFullCooledDown, settleGuardedTurn, hasSettledTurn, settleRecoveredTurn,
    terminalRemoteError, handleLeaseTransition,
  };
}

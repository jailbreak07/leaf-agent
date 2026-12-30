import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  stripAmbientProviderApiKeys, turnBillingMode, formatUnsafeRemoteWorkspaceRootMessage,
  matchUnsafeRemoteWorkspaceRoot, redactSecrets, resolveActorManagedWorktree, type ResolvedNodeDispatchPolicy,
} from '../../../platform/src/index.ts';
import { isApiOrLocalRuntime } from '@leaf/platform/provider-descriptors';
import { remoteContextAsync } from '../remote-cas-context.ts';
import type { WorktreeLeaseAcquireResponse } from '../../../kernel/src/index.ts';
import { GIT_SYNC_FEATURE } from '../protocol.ts';
import { cliDispatchBlockCode, cliDispatchBlockReason } from '../cli-dispatch.ts';
import { remoteRuntimeId } from '../setup/drivers.ts';
import { normalizeCliCatalogId } from '../scan/cli-models.ts';
import { resolveGitCommonDir, type DeliverablesBinding, type WorkspaceBinding } from '../remote-cas-workspace.ts';
import { PrepWorkerPool } from '../remote-cas/prep-worker-pool.ts';
import type { PrepRequest, PrepResult } from '../remote-cas/prepare.ts';
import type { BridgeTurnAssignInput } from '../kernel-bridge.ts';
import type { DispatchTurnResult, RegisteredNodeState } from '../wss-server.ts';
import {
  budgetLimits, workspaceTurnReservationId, type WorkspaceBudgetBlockDetail, type WorkspaceBudgetReserveResult,
} from '../../../store/src/index.ts';
import {
  MAX_REMOTE_NODE_TURN_TIMEOUT_MS, buildActorTurnAssignInput, buildRemainingConcurrencyMap, isActorEngineHalted,
  isActorProviderCircuitOpen, isRuntimeHealthy, isValidActorKind, queryActorTurnTimeoutOptionsFromDb,
  queryClaimedRemoteBatchFromDb, queryRunnableActorsFromDb, resolveActorRoutingPlan,
  resolveExpectedRemoteRuntimeId, resolveNodeTurnMaxDurationMs, resolveRemoteNodeTurnTimeoutMs,
  selectNodePlacement, tightenSandboxMode, type DispatchedActorRecord, type DispatchedWorktreeLease,
  type RemoteTurnHistoryEntry, type RemoteWorkerSessionState, type RunnableActorCandidate,
  type SchedulerStateSnapshot,
} from '../node-turn-routing.ts';
import type { TurnRuntime } from './runtime.ts';
import { setBoundedLru } from './bounded.ts';
import { MAX_NODE_REPO_SYNCED_ENTRIES } from './sessions.ts';
import { canonicalWorktreeKey } from './leases.ts';
import { resolveDispatchedInboxSeqs } from './reconnect.ts';

export const NODE_STARTUP_GRACE_MS = 5_000;

interface PendingPreparation {
  readonly controller: AbortController;
  readonly nodeId: string;
  readonly inboxSeqs?: readonly number[];
  turnId?: string;
}

interface PlannedCandidateDispatch {
  readonly preparation?: PendingPreparation;
  readonly candidate: RunnableActorCandidate;
  readonly actorId: string;
  readonly candidateSeq: number | null;
  readonly routing: ReturnType<typeof resolveActorRoutingPlan>;
  readonly placement: NonNullable<ReturnType<typeof selectNodePlacement>>;
  readonly effectiveIssueId: string | undefined;
  readonly remoteSession: RemoteWorkerSessionState | null;
  readonly billing: ReturnType<typeof turnBillingMode>;
  readonly cli: string | null;
  readonly reusableSessionId: string | undefined;
  readonly priorTurns: readonly RemoteTurnHistoryEntry[] | undefined;
  readonly initialInputCandidate: RunnableActorCandidate;
  readonly agentType: string;
  readonly resolvedCliId: string | null;
  readonly remKey: string;
  readonly managedWorktree: ReturnType<typeof resolveActorManagedWorktree>;
  readonly wtKey: string | null;
}

function groupPlannedDispatches(plannedDispatches: readonly PlannedCandidateDispatch[]): PlannedCandidateDispatch[][] {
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

async function executePlannedDispatch(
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
    remoteSession,
    cli,
    billing,
    reusableSessionId,
    priorTurns,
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
  let packagedManifestBase: {
    readonly gitSync?: NonNullable<PrepResult['gitSnapshot']>['gitSync'];
    readonly files?: NonNullable<PrepResult['snapshot']>['files'];
    readonly workspaceWarning?: string;
    readonly omittedUntracked?: NonNullable<PrepResult['gitSnapshot']>['omittedUntracked'];
    readonly skippedSymlinks?: NonNullable<PrepResult['gitSnapshot']>['skippedSymlinks'];
    readonly resolvedDeliverables: { readonly issueId: string; readonly hostDir: string } | null;
    readonly reportsFiles?: NonNullable<PrepResult['snapshot']>['files'];
    readonly reportsTruncated?: boolean;
    readonly sessionPayload: Record<string, unknown>;
    readonly metadata: Record<string, unknown>;
  } | undefined;
  let packagedGitCommonDir: string | undefined;
  if (preparation && !candidate.inputManifestSha256) {
    const latestBeforePrepare = runtime.leases.queryLatestTurnAttemptId(actorId);
    const preAcquireBaselineEpoch =
      latestBeforePrepare.state === 'found' ? latestBeforePrepare.leaseEpoch : 0;
    try {
      if (!candidate.remotePrompt?.trim() && !candidate.blobRefs?.length) throw new Error('remote_cas_missing_prompt');
      const signal = preparation.controller.signal;
      const worktreeRef = candidate.workspace?.kind === 'worktree' && candidate.sandboxMode !== 'read_only'
        ? { branch: candidate.workspace.branch, root: candidate.workspace.root } : undefined;
      const dir = candidate.workspace?.kind !== 'none' && runtime.workspaceStore ? candidate.workDir ?? undefined : undefined;
      let git: PrepRequest['git'];
      if (dir) {
        const unsafeRoot = matchUnsafeRemoteWorkspaceRoot(dir, { env: runtime.env });
        if (unsafeRoot) {
          throw new Error(`remote_cas_unsafe_root: ${formatUnsafeRemoteWorkspaceRootMessage(dir, unsafeRoot)}`);
        }
        if (placement.node.features?.includes(GIT_SYNC_FEATURE)) {
          // Session history and node acknowledgements belong to this runtime.
          const realWorkDir = await fsp.realpath(dir).catch(() => undefined);
          const commonDir = realWorkDir ? await resolveGitCommonDir(realWorkDir, signal) : undefined;
          signal.throwIfAborted();
          git = {
            lastSyncedCommit: remoteSession?.nodeId === placement.node.nodeId && realWorkDir &&
              remoteSession.lastSyncedRepoRoot === realWorkDir ? remoteSession.lastSyncedCommit : undefined,
            syncedCommits: runtime.sessions.getNodeRepoSyncedCommits(placement.node.nodeId, commonDir),
          };
        }
      }
      const { gitSnapshot, snapshot, worktree }: PrepResult = runtime.workspaceStore && (dir || worktreeRef)
        ? await runtime.dispatch.prepareSnapshot({ kind: 'workspace', dir, git, worktree: worktreeRef }, signal)
        : {};
      signal.throwIfAborted();
      packagedGitCommonDir = gitSnapshot?.gitCommonDir;
      if (snapshot && snapshot.skippedUnreadable.count > 0) {
        runtime.log({
          event: 'gateway.node_turn_dispatcher.remote_workspace_unreadable_entries',
          level: 'warn',
          ts: runtime.now(),
          actorId,
          nodeId: placement.node.nodeId,
          skippedUnreadableCount: snapshot.skippedUnreadable.count,
          skippedUnreadableSamples: snapshot.skippedUnreadable.entries.map((e) => `${e.path} (${e.code})`),
          message: 'Skipped unreadable entries while snapshotting remote workspace.',
        });
      }
      // Owner Stop can drain a pending inbox row before a turn ID exists.
      if (interrupted() || inputDrained()) {
        releaseReservedSlot(remKey);
        return 0;
      }
      const resolvedDeliverables = runtime.dispatchReads
        ? runtime.dispatchReads.context.resolveHostDeliverablesDir(actorId, runtime.env)
        : null;
      if (candidate.remotePrompt?.trim() || gitSnapshot || snapshot || resolvedDeliverables) {
        if (!runtime.putInputManifest) throw new Error('remote_cas_store_unavailable');
        const reports = resolvedDeliverables && runtime.workspaceStore
          ? (await runtime.dispatch.prepareSnapshot({ kind: 'deliverables', dir: resolvedDeliverables.hostDir }, signal)).snapshot
          : undefined;
        signal.throwIfAborted();
        const workspaceWarning = gitSnapshot?.workspaceWarning ?? snapshot?.workspaceWarning;
        const omittedUntracked = gitSnapshot?.omittedUntracked;
        const skippedSymlinks = gitSnapshot?.skippedSymlinks ?? snapshot?.skippedSymlinks;
        const metadata = {
          ...(snapshot?.workspaceTruncation.truncated ? { workspaceTruncation: snapshot.workspaceTruncation } : {}),
          ...(workspaceWarning ? { workspaceWarning } : {}),
          ...(omittedUntracked?.length ? { omittedUntracked } : {}),
          ...(skippedSymlinks?.length ? { skippedSymlinks } : {}),
        };
        const sessionPayload = {
          resumeSession: Boolean(reusableSessionId),
          ...(reusableSessionId ? { sessionId: reusableSessionId } : {}),
          ...(reusableSessionId && remoteSession?.runtimeId ? { sessionRuntimeId: remoteSession.runtimeId } : {}),
          ...(priorTurns ? { priorTurns } : {}),
        };
        packagedManifestBase = {
          ...(gitSnapshot ? { gitSync: gitSnapshot.gitSync } : {}),
          ...(snapshot ? { files: snapshot.files } : {}),
          resolvedDeliverables,
          ...(reports ? { reportsFiles: reports.files, reportsTruncated: reports.workspaceTruncation.truncated } : {}),
          sessionPayload,
          metadata,
        };
        const bytes = Buffer.from(JSON.stringify({
          prompt: candidate.remotePrompt,
          ...(remoteTurnTimeoutMs !== undefined ? { timeoutMs: remoteTurnTimeoutMs } : {}),
          ...(candidate.effort !== undefined ? { effort: candidate.effort } : {}),
          ...(candidate.subagents !== undefined ? { subagents: candidate.subagents } : {}),
          ...(await remoteContextAsync(candidate, runtime.dispatchReads, runtime.workspaceStore, resolvedDeliverables?.issueId)),
          ...(gitSnapshot ? { gitSync: gitSnapshot.gitSync } : snapshot ? { files: snapshot.files } : {}),
          ...(resolvedDeliverables ? { deliverables: {
            issueId: resolvedDeliverables.issueId,
            files: reports?.files ?? [],
            ...(reports?.workspaceTruncation.truncated ? { truncated: true } : {}),
          } } : {}),
          ...sessionPayload,
          ...metadata,
        }));
        if (bytes.length > 2 * 1024 * 1024) throw new Error('remote_cas_manifest_too_large');
        if (interrupted() || inputDrained()) {
          releaseReservedSlot(remKey);
          return 0;
        }
        const manifest = await runtime.putInputManifest(bytes);
        signal.throwIfAborted();
        inputCandidate = { ...inputCandidate, inputManifestSha256: manifest };
        if (resolvedDeliverables) {
          deliverablesBinding = {
            issueId: resolvedDeliverables.issueId,
            hostDir: resolvedDeliverables.hostDir,
            manifest,
          };
        }
        const scope = candidate.workspace?.kind === 'none' || candidate.sandboxMode === 'read_only'
          ? [] : candidate.workspace?.writeScope;
        if (gitSnapshot) {
          workspaceBinding = {
            ...gitSnapshot.binding,
            manifest,
            writeScope: scope,
            gitSync: {
              baseCommit: gitSnapshot.gitSync.baseCommit,
              ...(gitSnapshot.gitSync.head ? { head: gitSnapshot.gitSync.head } : {}),
              ...(gitSnapshot.gitSync.branch ? { branch: gitSnapshot.gitSync.branch } : {}),
              ...(gitSnapshot.gitSync.shallow ? { shallow: true } : {}),
              ...(gitSnapshot.gitSync.incremental ? { incremental: true } : {}),
              ...(gitSnapshot.gitSync.parentCommit ? { parentCommit: gitSnapshot.gitSync.parentCommit } : {}),
              ...(gitSnapshot.gitSync.workspaceSubdir ? { workspaceSubdir: gitSnapshot.gitSync.workspaceSubdir } : {}),
            },
          };
        } else if (snapshot) {
          workspaceBinding = { ...snapshot.binding, manifest, writeScope: scope, ...metadata };
        }
        if (worktree && candidate.workspace?.kind === 'worktree') {
          if (!workspaceBinding || workspaceBinding.root !== (await fsp.realpath(candidate.workspace.root)) ||
              (gitSnapshot && gitSnapshot.gitSync.baseCommit !== worktree.head)) throw new Error('remote_cas_workspace_rebound');
          workspaceBinding.worktree = worktree;
        }
      }
    } catch (err) {
      const errNow = runtime.now();
      releaseReservedSlot(remKey);
      if (interrupted()) return 0;
      runtime.failedDispatchCount += 1;
      runtime.lastError = err instanceof Error ? err.message : String(err);
      if (runtime.stopping || (candidateSeq !== null && runtime.dispatchReads && !runtime.polling.isInboxSeqStillUndrained(candidateSeq))) {
        runtime.log({ event: 'gateway.node_turn_dispatcher.remote_input_error', ts: errNow, actorId, error: runtime.lastError });
        return 0;
      }
      if (candidateSeq !== null && runtime.settlement.terminalRemoteError(actorId, candidateSeq, runtime.lastError)) {
        const { record } = runtime.results.recordTurnResult({
          turnId: runtime.generateTurnId(actorId), actorId, nodeId: placement.node.nodeId,
          transportMode: 'remote-cas', issueId: effectiveIssueId, inboxSeqs: [candidateSeq],
          outcome: 'error', error: runtime.lastError, completedAt: errNow,
        });
        runtime.preAcquireFailureBaselineEpoch.set(record.turnId, preAcquireBaselineEpoch);
        runtime.receipt.queueRemoteFailure(record);
      } else {
        runtime.polling.recordActorBackoff(actorId, errNow, candidateSeq, runtime.running);
      }
      runtime.log({ event: 'gateway.node_turn_dispatcher.remote_input_error', ts: errNow, actorId, error: runtime.lastError });
      return 0;
    }
  }

  if (interrupted() || runtime.dispatchedByActor.has(actorId) || runtime.drainingActors.has(actorId)) {
    releaseReservedSlot(remKey);
    return 0;
  }

  // Workspace/git packaging can take seconds. Re-read the node registry after that
  // await and re-run the complete placement check before acquiring a worktree or
  // execution lease. This covers disconnects, revocation, runtime changes and
  // capability changes, including candidates with no explicit capabilities.
  if (placement.node.transportMode === 'remote-cas') {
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
      return 0;
    }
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
    const pendingReleases = runtime.pendingWorktreeReleases.get(wtKey);
    if (pendingReleases && pendingReleases.size > 0) {
      await Promise.allSettled([...pendingReleases]);
      if (interrupted()) {
        releaseReservedSlot(remKey);
        return 0;
      }
      if (inputDrained()) {
        releaseReservedSlot(remKey);
        return 0;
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
      return 0;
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
      return 0;
    }
    acquiredLease = {
      leaseId: acqRes.lease.leaseId,
      leaseEpoch: acqRes.lease.leaseEpoch,
      worktreePath: acqRes.lease.worktreePath,
      ttlMs: runtime.worktreeLeaseTtlMs,
    };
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
    try {
      const acqTurnRes = await runtime.rpcFn<{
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
        return 0;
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
          return 0;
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
          return 0;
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
            const abortClaimMismatch = (reason: string): number => {
              const mismatchNow = runtime.now();
              releaseAcquiredResources(reason, { releaseKernel: true });
              runtime.skippedCount += 1;
              runtime.reschedulePending = true;
              runtime.log({
                event: 'gateway.node_turn_dispatcher.turn_acquire_claim_mismatch',
                ts: mismatchNow, actorId, nodeId: placement.node.nodeId, turnId,
                reason,
                requestedInboxSeqs: dispatchedInboxSeqs ?? [],
                claimedInboxSeqs,
              });
              return 0;
            };
            const rebuilt =
              runtime.dispatchReads && packagedManifestBase && !candidate.inputManifestSha256 && runtime.putInputManifest
                ? queryClaimedRemoteBatchFromDb(runtime.dispatchReads, runtime.stmtCache, actorId, claimedInboxSeqs, {
                    allowPlainHead: true,
                    issueId: effectiveIssueId,
                    nodeId: placement.node.nodeId,
                  })
                : null;
            const candidateCapSet = new Set(candidate.requiredCapabilities ?? []);
            const rebuiltSeqsMatch =
              rebuilt !== null &&
              rebuilt.inboxSeqs.length === claimedInboxSeqs.length &&
              rebuilt.inboxSeqs.every((seq, idx) => seq === claimedInboxSeqs[idx]);
            const rebuiltCompatible =
              rebuilt !== null &&
              rebuiltSeqsMatch &&
              Boolean(rebuilt.prompt?.trim()) &&
              !rebuilt.inputManifestSha256 &&
              rebuilt.blobRefs.length === 0 &&
              (candidate.blobRefs?.length ?? 0) === 0 &&
              (rebuilt.issueId === undefined || rebuilt.issueId === effectiveIssueId) &&
              (rebuilt.preferredNodeId === undefined || rebuilt.preferredNodeId === placement.node.nodeId) &&
              rebuilt.requiredCapabilities.every((cap) => candidateCapSet.has(cap));
            if (!rebuiltCompatible || !rebuilt || !packagedManifestBase || !runtime.putInputManifest) {
              return abortClaimMismatch('claimed_inbox_mismatch');
            }
            const { systemPrompt: _sp, images: _im, files: _fl, attachments: _at, ...baseCandidate } = inputCandidate;
            const nextSandboxMode = tightenSandboxMode(effectiveSandboxMode, rebuilt.sandboxMode);
            const nextEffort = rebuilt.effort ?? baseCandidate.effort;
            const nextSubagents = rebuilt.subagents ?? baseCandidate.subagents;
            const reconciledCandidate: RunnableActorCandidate = {
              ...baseCandidate,
              ...rebuilt.context,
              ...(rebuilt.prompt ? { remotePrompt: rebuilt.prompt } : {}),
              ...(nextSandboxMode !== undefined ? { sandboxMode: nextSandboxMode } : {}),
              ...(nextEffort !== undefined ? { effort: nextEffort } : {}),
              ...(nextSubagents !== undefined ? { subagents: nextSubagents } : {}),
              inboxSeqs: claimedInboxSeqs,
              oldestInboxSeq: claimedInboxSeqs[0]!,
            };
            const rebuiltBytes = Buffer.from(JSON.stringify({
              prompt: reconciledCandidate.remotePrompt,
              ...(remoteTurnTimeoutMs !== undefined ? { timeoutMs: remoteTurnTimeoutMs } : {}),
              ...(nextEffort !== undefined ? { effort: nextEffort } : {}),
              ...(nextSubagents !== undefined ? { subagents: nextSubagents } : {}),
              ...(await remoteContextAsync(
                reconciledCandidate,
                runtime.dispatchReads,
                runtime.workspaceStore,
                packagedManifestBase.resolvedDeliverables?.issueId,
              )),
              ...(packagedManifestBase.gitSync
                ? { gitSync: packagedManifestBase.gitSync }
                : packagedManifestBase.files
                  ? { files: packagedManifestBase.files }
                  : {}),
              ...(packagedManifestBase.resolvedDeliverables ? {
                deliverables: {
                  issueId: packagedManifestBase.resolvedDeliverables.issueId,
                  files: packagedManifestBase.reportsFiles ?? [],
                  ...(packagedManifestBase.reportsTruncated ? { truncated: true } : {}),
                },
              } : {}),
              ...packagedManifestBase.sessionPayload,
              ...packagedManifestBase.metadata,
            }));
            if (rebuiltBytes.length > 2 * 1024 * 1024) {
              return abortClaimMismatch('remote_cas_manifest_too_large');
            }
            const rebuiltManifest = await runtime.putInputManifest(rebuiltBytes);
            if (interrupted()) {
              releaseAcquiredResources('dispatcher_stopping', { releaseKernel: true });
              return 0;
            }
            inputCandidate = { ...reconciledCandidate, inputManifestSha256: rebuiltManifest };
            if (workspaceBinding) workspaceBinding = { ...workspaceBinding, manifest: rebuiltManifest };
            if (deliverablesBinding) deliverablesBinding = { ...deliverablesBinding, manifest: rebuiltManifest };
            effectiveDispatchedInboxSeqs = claimedInboxSeqs;
            effectiveCandidateSeq = claimedInboxSeqs[0]!;
            effectiveRemotePrompt = rebuilt.prompt;
            effectiveSandboxMode = nextSandboxMode;
            assignInput = buildActorTurnAssignInput(
              inputCandidate, agentType, turnId, routing.effectiveModel, acquiredLease?.leaseId, acquiredLease?.leaseEpoch,
            );
            if (truncation) assignInput.workspaceTruncation = { ...truncation };
          }
        }
      }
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
      return 0;
    }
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
  }
  catch (err) {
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

export function createTurnDispatch(runtime: TurnRuntime) {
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

  let pool: PrepWorkerPool | undefined;
  const pending = new Map<string, PendingPreparation>();

  function prepareSnapshot(request: PrepRequest, signal: AbortSignal): Promise<PrepResult> {
    signal.throwIfAborted();
    pool ??= new PrepWorkerPool(runtime.workspaceStore!, runtime.dispatchPrepareConcurrency);
    return pool.run(request, signal);
  }

  function cancelPreparation(actorId: string, expectedTurnId?: string, inboxSeq?: number) {
    const entry = pending.get(actorId);
    if (!entry || entry.controller.signal.aborted || (expectedTurnId && expectedTurnId !== entry.turnId) ||
        (inboxSeq !== undefined && entry.inboxSeqs?.includes(inboxSeq))) return;
    entry.controller.abort();
    return { cancelled: true, turnId: entry.turnId, nodeId: entry.nodeId };
  }

  function invalidatePreparations(nodeId?: string): void {
    for (const entry of pending.values()) {
      if (nodeId === undefined || entry.nodeId === nodeId) entry.controller.abort();
    }
  }

  async function closePreparations(): Promise<void> {
    invalidatePreparations();
    const closing = pool;
    if (!closing) return;
    await closing.close();
    if (pool === closing) pool = undefined;
  }

  async function fetchSchedulerState(): Promise<SchedulerStateSnapshot> {
    if (runtime.customGetSchedulerState) {
      const state = await runtime.customGetSchedulerState();
      return {
        ...state,
        // Keep the inline sibling latch authoritative even when embedding
        // callers provide scheduler metrics directly instead of a Kernel RPC.
        draining: state.draining === true || runtime.env.LEAF_LOCAL_INLINE_DISPATCH_HOLD === '1',
      };
    }
    if (!runtime.rpcFn) return { draining: false, quarantinedActorIds: [] };
    const res = await runtime.rpcFn<{
      draining?: boolean; activeTurnActors?: string[];
      activeTurnDetails?: Array<{ actorId?: string; turnId?: string; isRoot?: boolean }>;
      providerCircuitOpen?: boolean;
      openProviderCircuits?: string[];
      haltedEngines?: string[]; quarantinedActors?: number; quarantinedActorIds?: string[];
    }>({ op: 'scheduler.metrics' });
    const activeTurnDetails = Array.isArray(res?.activeTurnDetails)
      ? res.activeTurnDetails
          .filter((d): d is { actorId: string; turnId: string; isRoot?: boolean } =>
            Boolean(d && typeof d.actorId === 'string' && d.actorId.trim() && typeof d.turnId === 'string' && d.turnId.trim()),
          )
          .map((d) => ({ actorId: d.actorId.trim(), turnId: d.turnId.trim(), isRoot: d.isRoot === true }))
      : undefined;
    return {
      // local-inline deliberately keeps update_drain out of the durable
      // scheduler gate so worker handoffs can settle. Its shared env object is
      // the authoritative sibling latch for the remote `/ws/node` dispatcher.
      // The same latch covers node_paused, which must freeze remote dispatch
      // even though inline execution treats that hold separately.
      draining: res?.draining === true || runtime.env.LEAF_LOCAL_INLINE_DISPATCH_HOLD === '1',
      ...(Array.isArray(res?.activeTurnActors) ? { activeTurnActors: res.activeTurnActors } : {}),
      ...(activeTurnDetails ? { activeTurnDetails } : {}),
      providerCircuitOpen: res?.providerCircuitOpen === true,
      ...(Array.isArray(res?.openProviderCircuits) ? { openProviderCircuits: res.openProviderCircuits } : {}),
      haltedEngines: Array.isArray(res?.haltedEngines) ? res.haltedEngines : [],
      quarantinedActors: typeof res?.quarantinedActors === 'number' ? res.quarantinedActors : undefined,
      quarantinedActorIds: Array.isArray(res?.quarantinedActorIds) ? res.quarantinedActorIds : [],
    };
  }

  async function fetchRunnableActors(now: number): Promise<readonly RunnableActorCandidate[]> {
    if (runtime.customListRunnable) return await runtime.customListRunnable({ now, limit: runtime.batchLimit, soonWakeupMs: runtime.soonWakeupMs });
    if (runtime.dispatchReads) return queryRunnableActorsFromDb(
      runtime.dispatchReads, runtime.stmtCache, now, runtime.soonWakeupMs, runtime.batchLimit,
      (actorId, issueId) => runtime.sessions.remoteSessionForCandidate(actorId, issueId),
      runtime.runnableCursor,
    );
    return [];
  }

  function workerDispatchEnabled(): boolean {
    const policy = runtime.resolvePolicy();
    return policy.mode === 'active' || (policy.mode === 'canary' && policy.canaryActorKinds.includes('worker'));
  }

  async function holdPlacement(actorId: string, placementInboxSeq: number | null, detail: string): Promise<void> {
    if (!runtime.rpcFn || runtime.stopping) return;
    const reason = redactSecrets(detail).slice(0, 500);
    try {
      await runtime.rpcFn({ op: 'actor.hold', actorId, holdReason: 'recovery_gate', reason, placementInboxSeq });
      runtime.placementGrace.delete(actorId);
      runtime.lastError = reason;
      runtime.log({ event: 'gateway.node_turn_dispatcher.placement_held', actorId, reason, ts: runtime.now() });
    } catch (error) {
      runtime.log({ event: 'gateway.node_turn_dispatcher.placement_hold_failed', actorId, reason,
        error: error instanceof Error ? error.message : String(error), ts: runtime.now() });
    }
  }

  function holdIdleWorkersOnRevokedNode(nodeId: string): void {
    // A revoked pin blocks both queued workers and workers between turns.
    // Match the Kernel's placement guard without waiting for a dispatch tick.
    const reads = runtime.dispatchReads;
    if (!reads || !runtime.rpcFn || !workerDispatchEnabled()) return;
    const now = runtime.now();
    for (const actorId of reads.actors.listIdleWorkerIds()) {
      const opts = queryActorTurnTimeoutOptionsFromDb(reads, runtime.stmtCache, actorId, now, runtime.soonWakeupMs);
      if (opts.preferredNodeId === nodeId) {
        const head = reads.inbox.findReadyHead(actorId, now);
        runtime.leases.trackLeaseOp(holdPlacement(actorId, head ?? null, `credential_revoked: ${nodeId}`));
      }
    }
  }

  function placementFailure(
    candidate: RunnableActorCandidate, routing: ReturnType<typeof resolveActorRoutingPlan>,
    eligible: readonly RegisteredNodeState[], nodes: readonly RegisteredNodeState[], now: number,
  ): string | undefined {
    const pin = candidate.strictNodePin || !candidate.preferRemoteCas ? candidate.preferredNodeId : undefined;
    const { actorId, oldestInboxSeq: seq } = candidate;
    if (!runtime.rpcFn || candidate.kind !== 'worker' || !seq || (!pin && !candidate.requiredCapabilities?.length)) return;
    if (pin && runtime.revokedNodes.has(pin)) return `credential_revoked: ${pin}`;

    // Probe the *same* model, sandbox and capability checks with free slots
    // and no NACK cooldown. A busy match always stays queued, even if another
    // runtime or node in the same pool produced an explicit rejection.
    let rejection: string | undefined;
    const capacity = new Map<string, number>();
    for (const node of nodes) {
      for (const rt of node.runtimes) capacity.set(`${node.nodeId}\0${rt.agentType}`, rt.maxConcurrency);
    }
    const possible = selectNodePlacement(candidate, routing, eligible, capacity, runtime.stickyNodeByActor,
      new Map(), now, reason => { rejection = reason; });
    if (possible) {
      runtime.placementGrace.delete(actorId);
      return;
    }

    const targets = pin ? nodes.filter(n => n.nodeId === pin) : nodes;
    let reconnecting = targets.some(n => !eligible.includes(n) || n.runtimes.some(rt => !isRuntimeHealthy(rt)));
    if (runtime.dispatchReads && (!pin || !targets.length)) {
      // The WSS cache starts empty and can evict disconnected nodes. Count
      // paired nodes even before hello and legacy nodes without credentials.
      const registered = runtime.dispatchReads.nodes.listRegisteredPresence(pin);
      if (pin && registered.some(row => row.revoked)) return `credential_revoked: ${pin}`;
      reconnecting ||= registered.some(row => !row.revoked && !nodes.some(n => n.nodeId === row.node_id));
    }
    if (reconnecting || !targets.length) {
      // A new delegation may arrive before first hello. Once paired, allow
      // the full lease reconnect interval even if the first check was earlier.
      const previous = runtime.placementGrace.get(actorId);
      const since = previous?.seq === seq ? previous.since : now;
      const grace = reconnecting
        ? runtime.leaseView.graceDisconnectMs
        : NODE_STARTUP_GRACE_MS;
      setBoundedLru(runtime.placementGrace, actorId, { seq, since }, runtime.maxTrackedActors);
      if (now < Math.max(since + grace, runtime.wakeGraceUntil)) return;
      if (pin && !reconnecting) return `pinned_node_unknown: ${pin}`;
    }
    return rejection ?? `no_matching_node: ${candidate.requiredCapabilities?.join(', ')}`;
  }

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
    const runnable = await fetchRunnableActors(now);
    if (runtime.stopping || runnable.length === 0) return 0;

    const connectedSet = new Set(connectedIds);
    const nodes = runtime.nodeBridge.listNodes().filter(n => !runtime.revokedNodes.has(n.nodeId));
    const eligibleNodes = nodes.filter(n =>
      n.connected !== false && connectedSet.has(n.nodeId) && n.status !== 'draining' && n.status !== 'offline');

    let remaining = buildRemainingConcurrencyMap(eligibleNodes, runtime.dispatchedByActor.values(), runtime.crossingHbAckMarginMs, runtime.crossingHbUnackedMarginMs);
    const canaryKinds = new Set<string>(policy.canaryActorKinds.map((k) => k.toLowerCase()));
    const policyDoc = runtime.resolveCurrentPolicyDoc();
    const settings = runtime.getSettings() ?? null;
    // Workspace and per-CLI limits are shared settings.  Node advertisements
    // describe physical capacity only and must never raise these policy caps.
    const configuredWorkspaceLimit = (() => {
      const raw = settings?.maxConcurrent ?? policyDoc?.runnerMaxConcurrency;
      return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : null;
    })();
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
    const seenActors = new Set<string>();
    for (const receipt of runtime.pendingDrains.values()) if (receipt.actorId) seenActors.add(receipt.actorId);
    const localCandidates: Array<{
      readonly candidate: RunnableActorCandidate;
      readonly actorId: string;
      readonly candidateSeq: number | null;
      readonly routing: ReturnType<typeof resolveActorRoutingPlan>;
    }> = [];
    const reconcilableDispatched: Array<{
      readonly candidate: RunnableActorCandidate;
      readonly actorId: string;
      readonly candidateSeq: number | null;
    }> = [];
    let preSkipped = 0;

    for (const candidate of runnable) {
      if (runtime.stopping) return 0;
      const actorId = candidate.actorId?.trim();
      if (!actorId || seenActors.has(actorId)) continue;
      seenActors.add(actorId);
      const kind = (candidate.kind ?? '').trim().toLowerCase();
      if (policy.mode === 'canary' ? !canaryKinds.has(kind) : !isValidActorKind(kind)) { preSkipped += 1; continue; }
      if (runtime.drainingActors.has(actorId)) { preSkipped += 1; continue; }
      const dispatchedRec = runtime.dispatchedByActor.get(actorId);
      if (dispatchedRec) {
        if (
          dispatchedRec.transportMode !== 'remote-cas' &&
          dispatchedRec.ackedAt !== null &&
          now - dispatchedRec.ackedAt >= runtime.claimGraceMs &&
          (dispatchedRec.observedKernelActive === true || !runtime.dispatchReads)
        ) {
          const candidateSeq = candidate.inboxSeqs?.[0] ?? candidate.oldestInboxSeq ?? null;
          reconcilableDispatched.push({ candidate, actorId, candidateSeq });
        } else {
          preSkipped += 1;
        }
        continue;
      }

      const candidateSeq = candidate.inboxSeqs?.[0] ?? candidate.oldestInboxSeq ?? null;
      const busyUntil = runtime.busyUntil.get(actorId);
      if (busyUntil !== undefined) {
        if (now < busyUntil) { preSkipped += 1; continue; }
        runtime.busyUntil.delete(actorId);
      }
      const lastOkSeq = runtime.lastOkSeqByActor.get(actorId);
      if (lastOkSeq !== undefined) {
        runtime.lastOkSeqByActor.delete(actorId);
        if (candidateSeq !== null && candidateSeq === lastOkSeq) {
          runtime.polling.recordActorBackoff(actorId, now, candidateSeq, runtime.running);
          preSkipped += 1;
          continue;
        }
        runtime.actorBackoff.delete(actorId);
      }
      const backoff = runtime.actorBackoff.get(actorId);
      if (backoff) {
        if (candidateSeq !== null && backoff.lastOldestInboxSeq !== null && candidateSeq !== backoff.lastOldestInboxSeq) runtime.actorBackoff.delete(actorId);
        else if (now < backoff.cooldownUntil) { preSkipped += 1; continue; }
      }

      const effectiveCandidate = runtime.sessions.applyCandidateExecutionDefaults(
        runtime.sessions.hydrateRemoteCandidate(candidate, actorId, now),
        policyDoc,
        settings,
      );

      const routing = resolveActorRoutingPlan(effectiveCandidate, { policy: policyDoc, settings, env: runtime.env });
      let rejection: string | undefined;
      const placement = selectNodePlacement(effectiveCandidate, routing, eligibleNodes, remaining,
        runtime.stickyNodeByActor, runtime.nodeRuntimeNackCooldown, now, (reason) => { rejection = reason; });
      if (!placement) {
        if (rejection) runtime.lastError = rejection;
        const failure = placementFailure(effectiveCandidate, routing, eligibleNodes, nodes, now);
        if (failure && effectiveCandidate.oldestInboxSeq) {
          await holdPlacement(actorId, effectiveCandidate.oldestInboxSeq, failure);
        }
        preSkipped += 1;
        continue;
      }
      runtime.placementGrace.delete(actorId);
      localCandidates.push({ candidate: effectiveCandidate, actorId, candidateSeq: effectiveCandidate.inboxSeqs?.[0] ?? candidateSeq, routing });
    }

    if (localCandidates.length === 0 && reconcilableDispatched.length === 0) {
      runtime.skippedCount += preSkipped;
      runtime.budgetExhaustedIdleBackoff = null;
      return 0;
    }

    const schedulerState = await fetchSchedulerState();
    const hasPerProviderCircuits = Array.isArray(schedulerState.openProviderCircuits);
    if (runtime.stopping || schedulerState.draining || (!hasPerProviderCircuits && schedulerState.providerCircuitOpen)) {
      return 0;
    }

    // Count each non-root actor once, including dispatches awaiting a Kernel
    // claim. Keep root in the full liveness snapshot for lease reconciliation.
    const recomputeWorkspaceRemaining = (): number => {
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
    };
    let workspaceRemaining = recomputeWorkspaceRemaining();

    const activeTurnActors = new Set(schedulerState.activeTurnActors ?? []);
    const activeTurnIdByActor = new Map<string, string>();
    if (Array.isArray(schedulerState.activeTurnDetails)) {
      for (const detail of schedulerState.activeTurnDetails) {
        if (detail.actorId && detail.turnId) activeTurnIdByActor.set(detail.actorId, detail.turnId);
      }
    }

    // Reconcile dispatched turns against Kernel scheduler state:
    // 1. Observe active Kernel liveness for dispatched turns so slow-starting turns that have not
    //    claimed yet are never mistaken for zombies.
    // 2. If Kernel reports a different active turnId for an actor, the older dispatched turn is superseded.
    // 3. Only if a local-fs turn was previously observed active in Kernel, is now runnable (idle) and
    //    absent from Kernel's explicit activeTurnActors list, AND is not a normal completion within
    //    its settledAt grace window, cancel the zombie turn and unblock Attempt 2.
    let cancelledReconciled = false;
    const hasExplicitActiveTurnActors = Array.isArray(schedulerState.activeTurnActors);
    const reconciledCandidates: Array<{
      readonly candidate: RunnableActorCandidate;
      readonly actorId: string;
      readonly candidateSeq: number | null;
    }> = [];
    for (const [actorId, rec] of [...runtime.dispatchedByActor.entries()]) {
      const kernelTurnId = activeTurnIdByActor.get(actorId);
      if (kernelTurnId) {
        if (kernelTurnId === rec.turnId) {
          rec.observedKernelActive = true;
        } else {
          // Only cancel as superseded when we have positive proof rec.turnId was actually superseded
          // (either rec was previously observed active in Kernel, or DB confirms rec.turnId is terminal).
          // Stale metrics still reporting a prior turnId must never cancel a newly dispatched turn.
          const lookup = rec.observedKernelActive === true
            ? null
            : runtime.leases.queryTurnAttemptStatus(actorId, rec.turnId);
          const confirmedSuperseded =
            rec.observedKernelActive === true ||
            (lookup !== null && lookup.state === 'found' && lookup.status !== 'running');
          if (
            confirmedSuperseded &&
            runtime.leases.cancelActorTurn(actorId, 'kernel_turn_superseded', { skipBackoff: true, wake: false }).cancelled
          ) {
            cancelledReconciled = true;
          }
        }
      } else if (hasExplicitActiveTurnActors && activeTurnActors.has(actorId)) {
        rec.observedKernelActive = true;
      }
    }
    for (const item of reconcilableDispatched) {
      const rec = runtime.dispatchedByActor.get(item.actorId);
      if (!rec) {
        reconciledCandidates.push(item);
        continue;
      }
      if (hasExplicitActiveTurnActors && !activeTurnActors.has(item.actorId) && rec.observedKernelActive === true) {
        const lookup = runtime.leases.queryTurnAttemptStatus(item.actorId, rec.turnId);
        if (lookup.state === 'error') {
          // Transient SQLite read error: fail-safe keep guard and retry on subsequent ticks.
          preSkipped += 1;
          continue;
        }
        if (lookup.state === 'found') {
          if (lookup.status === 'running') {
            preSkipped += 1;
            continue;
          }
          if (
            runtime.leases.awaitingTurnReport(rec, lookup, now) ||
            runtime.leases.isAwaitingKernelRestartCompletion(item.actorId, rec, undefined, lookup)
          ) {
            preSkipped += 1;
            continue;
          }
        }
        if (runtime.leases.cancelActorTurn(item.actorId, 'kernel_turn_inactive', { skipBackoff: true, wake: false }).cancelled) {
          cancelledReconciled = true;
          reconciledCandidates.push(item);
        } else {
          preSkipped += 1;
        }
      } else {
        preSkipped += 1;
      }
    }
    if (cancelledReconciled) {
      if (runtime.inFlightLeaseOps.size > 0) {
        await Promise.allSettled([...runtime.inFlightLeaseOps]);
        if (runtime.stopping) return 0;
      }
      remaining = buildRemainingConcurrencyMap(eligibleNodes, runtime.dispatchedByActor.values(), runtime.crossingHbAckMarginMs, runtime.crossingHbUnackedMarginMs);
      workspaceRemaining = recomputeWorkspaceRemaining();
      recomputeCliInFlight();
      for (const { candidate, actorId, candidateSeq } of reconciledCandidates) {
        if (runtime.dispatchedByActor.has(actorId) || runtime.drainingActors.has(actorId)) continue;
        const effectiveCandidate = runtime.sessions.applyCandidateExecutionDefaults(candidate, policyDoc, settings);
        const routing = resolveActorRoutingPlan(effectiveCandidate, { policy: policyDoc, settings, env: runtime.env });
        let rejection: string | undefined;
        const placement = selectNodePlacement(effectiveCandidate, routing, eligibleNodes, remaining,
          runtime.stickyNodeByActor, runtime.nodeRuntimeNackCooldown, now, (reason) => { rejection = reason; });
        if (!placement) {
          if (rejection) runtime.lastError = rejection;
          preSkipped += 1;
          continue;
        }
        localCandidates.push({ candidate: effectiveCandidate, actorId, candidateSeq, routing });
      }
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
    sendAssignment, deferReply, holdIdleWorkersOnRevokedNode, workerDispatchEnabled, runDispatchPass,
    prepareSnapshot, cancelPreparation, invalidatePreparations, closePreparations,
  };
}

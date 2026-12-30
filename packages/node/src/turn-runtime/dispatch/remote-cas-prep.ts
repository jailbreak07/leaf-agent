import fsp from 'node:fs/promises';
import {
  formatUnsafeRemoteWorkspaceRootMessage,
  matchUnsafeRemoteWorkspaceRoot,
} from '../../../../platform/src/index.ts';
import { remoteContextAsync } from '../../remote-cas-context.ts';
import { GIT_SYNC_FEATURE } from '../../protocol.ts';
import { resolveGitCommonDir, type DeliverablesBinding, type WorkspaceBinding } from '../../remote-cas-workspace.ts';
import { PrepWorkerPool } from '../../remote-cas/prep-worker-pool.ts';
import type { PrepRequest, PrepResult } from '../../remote-cas/prepare.ts';
import {
  queryClaimedRemoteBatchFromDb,
  tightenSandboxMode,
  type RunnableActorCandidate,
} from '../../node-turn-routing.ts';
import type { TurnRuntime } from '../runtime.ts';
import type { PackagedManifestBase, PendingPreparation, PlannedCandidateDispatch } from './types.ts';

const MAX_REMOTE_CAS_MANIFEST_BYTES = 2 * 1024 * 1024;

export function createPreparationController(runtime: TurnRuntime) {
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

  return {
    pending,
    prepareSnapshot,
    cancelPreparation,
    invalidatePreparations,
    closePreparations,
  };
}

export type RemoteCasPrepOutcome =
  | {
      readonly ok: true;
      readonly inputCandidate: RunnableActorCandidate;
      readonly workspaceBinding?: WorkspaceBinding;
      readonly deliverablesBinding?: DeliverablesBinding;
      readonly packagedManifestBase?: PackagedManifestBase;
      readonly packagedGitCommonDir?: string;
    }
  | { readonly ok: false };

export async function prepareRemoteCasInput(
  runtime: TurnRuntime,
  plan: PlannedCandidateDispatch,
  preparation: PendingPreparation,
  remoteTurnTimeoutMs: number | undefined,
  interrupted: () => boolean,
  inputDrained: () => boolean | undefined,
  releaseReservedSlot: (remKey: string) => void,
): Promise<RemoteCasPrepOutcome> {
  const {
    candidate,
    actorId,
    candidateSeq,
    placement,
    effectiveIssueId,
    remoteSession,
    reusableSessionId,
    priorTurns,
    remKey,
  } = plan;
  let inputCandidate = plan.initialInputCandidate;
  let workspaceBinding: WorkspaceBinding | undefined;
  let deliverablesBinding: DeliverablesBinding | undefined;
  let packagedManifestBase: PackagedManifestBase | undefined;
  let packagedGitCommonDir: string | undefined;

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
      return { ok: false };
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
      if (bytes.length > MAX_REMOTE_CAS_MANIFEST_BYTES) throw new Error('remote_cas_manifest_too_large');
      if (interrupted() || inputDrained()) {
        releaseReservedSlot(remKey);
        return { ok: false };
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
    return {
      ok: true,
      inputCandidate,
      workspaceBinding,
      deliverablesBinding,
      packagedManifestBase,
      packagedGitCommonDir,
    };
  } catch (err) {
    const errNow = runtime.now();
    releaseReservedSlot(remKey);
    if (interrupted()) return { ok: false };
    runtime.failedDispatchCount += 1;
    runtime.lastError = err instanceof Error ? err.message : String(err);
    if (runtime.stopping || (candidateSeq !== null && runtime.dispatchReads && !runtime.polling.isInboxSeqStillUndrained(candidateSeq))) {
      runtime.log({ event: 'gateway.node_turn_dispatcher.remote_input_error', ts: errNow, actorId, error: runtime.lastError });
      return { ok: false };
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
    return { ok: false };
  }
}

export type ReconciledRemoteBatchOutcome =
  | {
      readonly ok: true;
      readonly inputCandidate: RunnableActorCandidate;
      readonly manifest: string;
      readonly remotePrompt: string | undefined;
      readonly sandboxMode: NonNullable<RunnableActorCandidate['sandboxMode']> | undefined;
    }
  | { readonly ok: false; readonly reason: string };

export async function reconcileClaimedRemoteCasBatch(
  runtime: TurnRuntime,
  input: {
    readonly actorId: string;
    readonly nodeId: string;
    readonly effectiveIssueId: string | undefined;
    readonly candidate: RunnableActorCandidate;
    readonly inputCandidate: RunnableActorCandidate;
    readonly effectiveSandboxMode: NonNullable<RunnableActorCandidate['sandboxMode']> | undefined;
    readonly claimedInboxSeqs: readonly number[];
    readonly packagedManifestBase: PackagedManifestBase | undefined;
    readonly remoteTurnTimeoutMs: number | undefined;
    readonly interrupted: () => boolean;
  },
): Promise<ReconciledRemoteBatchOutcome> {
  const {
    actorId,
    nodeId,
    effectiveIssueId,
    candidate,
    inputCandidate,
    effectiveSandboxMode,
    claimedInboxSeqs,
    packagedManifestBase,
    remoteTurnTimeoutMs,
    interrupted,
  } = input;
  const rebuilt =
    runtime.dispatchReads && packagedManifestBase && !candidate.inputManifestSha256 && runtime.putInputManifest
      ? queryClaimedRemoteBatchFromDb(runtime.dispatchReads, runtime.stmtCache, actorId, claimedInboxSeqs, {
          allowPlainHead: true,
          issueId: effectiveIssueId,
          nodeId,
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
    (rebuilt.preferredNodeId === undefined || rebuilt.preferredNodeId === nodeId) &&
    rebuilt.requiredCapabilities.every((cap) => candidateCapSet.has(cap));
  if (!rebuiltCompatible || !rebuilt || !packagedManifestBase || !runtime.putInputManifest) {
    return { ok: false, reason: 'claimed_inbox_mismatch' };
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
  if (rebuiltBytes.length > MAX_REMOTE_CAS_MANIFEST_BYTES) {
    return { ok: false, reason: 'remote_cas_manifest_too_large' };
  }
  const rebuiltManifest = await runtime.putInputManifest(rebuiltBytes);
  if (interrupted()) {
    return { ok: false, reason: 'dispatcher_stopping' };
  }
  return {
    ok: true,
    inputCandidate: { ...reconciledCandidate, inputManifestSha256: rebuiltManifest },
    manifest: rebuiltManifest,
    remotePrompt: rebuilt.prompt,
    sandboxMode: nextSandboxMode,
  };
}

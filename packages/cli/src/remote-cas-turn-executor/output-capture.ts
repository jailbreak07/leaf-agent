import { errorMessage } from '../cli-output.ts';
import { reconcileUsageAndCost } from '../../../runner/src/index.ts';
import {
  LocalCasBlobStore,
  SnapshotTooLargeError,
  collectDeliverables,
  collectGitWorkspaceChanges,
  deliverablesUnchanged,
  gitWorkspaceMatchesBefore,
  readTurnUsage,
  sanitizeCliExecuteEnv,
  sanitizeOutboundText,
  snapshotWorkspace,
  uploadWorkspaceChanges,
  type CollectedDeliverables,
  type DiscoveryContext,
  type GitSyncManifest,
  type GitSyncOutputMeta,
  type RuntimeDriver,
  type TurnAssignFrame,
  type TurnExecutionOutcome,
  type TurnTelemetry,
  type WorkspaceSymlinkInfo,
  type WorkspaceTruncation,
} from '../../../node/src/index.ts';
import {
  MAX_REMOTE_PRIOR_TURNS,
  MAX_REMOTE_PRIOR_TURN_TEXT_CHARS,
  RemoteCasWorkspaceManager,
  type AcquiredRemoteWorkspace,
  type RemoteWorkspacePriorTurn,
} from '../remote-cas-workspace-manager.ts';
import type { TurnTransportPrepareResult } from '../node-transport-adapters.ts';
import type { DriverAttemptResult } from './driver-attempt.ts';
import {
  MAX_DELTA_BUFFER_BYTES,
  OUTPUT_TRUNCATION_NOTICE,
  type ParsedRemoteTurnManifest,
  type RemoteCasTurnHooks,
  type ReportBaseEntry,
} from './types.ts';

export function snapshotEquals(
  a: ReturnType<typeof snapshotWorkspace>,
  b: ReturnType<typeof snapshotWorkspace>,
): boolean {
  if (a.files.size !== b.files.size) return false;
  for (const [k, v] of a.files) {
    const bv = b.files.get(k);
    if (!bv || bv.sha256 !== v.sha256 || bv.executable !== v.executable) return false;
  }
  return true;
}

export async function isStaleSessionDefinitelyUnexecuted(input: {
  attempt: DriverAttemptResult;
  activeGitSync: GitSyncManifest | undefined;
  workspaceDir: string;
  deliverablesDir: string | undefined;
  reportBases: ReadonlyMap<string, ReportBaseEntry>;
  signal: AbortSignal;
}): Promise<boolean> {
  const { attempt, activeGitSync, workspaceDir, deliverablesDir, reportBases, signal } = input;
  const workspaceUnchanged = activeGitSync && attempt.gitBefore
    ? await gitWorkspaceMatchesBefore(workspaceDir, attempt.gitBefore, signal)
    : Boolean(attempt.before && snapshotEquals(attempt.before, snapshotWorkspace(workspaceDir)));
  return (
    !attempt.completedText &&
    !attempt.usage?.inputTokens && !attempt.usage?.outputTokens && !attempt.usage?.costUsd &&
    !attempt.usage?.cacheReadTokens && !attempt.usage?.cacheWriteTokens &&
    attempt.deltaChunks.length === 0 &&
    !signal.aborted &&
    workspaceUnchanged &&
    (!deliverablesDir || deliverablesUnchanged(deliverablesDir, reportBases))
  );
}

export function reconcileRemoteTurnAccounting(input: {
  attempt: DriverAttemptResult;
  driver: RuntimeDriver;
  discoveryCtx: DiscoveryContext;
  env: NodeJS.ProcessEnv;
  activeResumeSessionId: string | undefined;
  effectiveSessionId: string | undefined;
  priorMeta: AcquiredRemoteWorkspace['meta'];
  interrupted: boolean;
}) {
  const {
    attempt,
    driver,
    discoveryCtx,
    env,
    activeResumeSessionId,
    effectiveSessionId,
    priorMeta,
    interrupted,
  } = input;
  const runtimeId = driver.id;
  const raw = readTurnUsage(attempt.usage);
  // AGY result counters span the native session. Never apply a watermark
  // from another runtime or a session abandoned during stale-resume retry.
  const accounting = raw && reconcileUsageAndCost({
    rawUsage: {
      ...raw,
      costCents: raw.costUsd === undefined ? undefined : raw.costUsd * 100,
      ...(attempt.stepUsage && runtimeId === 'agy' ? { usageKind: 'step' } : {}),
    },
    rawCli: runtimeId,
    model: attempt.completedModel ?? runtimeId,
    targetContinuationKey: runtimeId,
    modelUsage: attempt.modelUsage,
    // Only credentials visible to the CLI affect billing. Pricing stays on the node.
    env: driver.kind === 'cli'
      ? { ...sanitizeCliExecuteEnv(discoveryCtx.env), LEAF_MODEL_PRICING_JSON: env.LEAF_MODEL_PRICING_JSON }
      : env,
    ownerSessionId: effectiveSessionId ?? null,
    turnSucceeded: !attempt.errorCode && !interrupted,
    sawStepUsage: attempt.stepUsage,
    lookupPriorWatermark: (sid) =>
      sid === activeResumeSessionId && sid === priorMeta.sessionId && priorMeta.runtimeId === runtimeId
        ? priorMeta.sessionCumulativeUsage ?? null
        : null,
    runningWatermarks: new Map(),
  });
  // A failed cumulative result may be rolled back to zero by reconciliation.
  // Keep upstream sub-cent precision on ordinary per-turn charges.
  let costUsd: number | undefined;
  if (accounting?.billingMode === 'billed' && raw?.costUsd !== undefined) {
    const useDelta = accounting.deltaApplied || (!attempt.stepUsage && (attempt.errorCode || interrupted) && accounting.computedWatermark);
    costUsd = useDelta ? accounting.costCents / 100 : raw.costUsd;
  }
  const usage = accounting && readTurnUsage({ ...accounting.usage, costUsd });
  const turnMetrics: TurnTelemetry = {
    ...(attempt.completedModel ? { model: sanitizeOutboundText(attempt.completedModel, 256) } : {}),
    ...(usage ? { usage } : {}),
  };
  return { accounting, turnMetrics };
}

export function buildFailureDiagnosticOutcome(input: {
  outcome: 'error' | 'cancelled';
  code: string;
  message: string;
  phase?: string;
  turn: TurnAssignFrame;
  prepared: TurnTransportPrepareResult;
  nodeId: string;
  startedAt: number;
  queueMs: number;
  now: () => number;
  blobStore: LocalCasBlobStore;
  driverMetrics: TurnTelemetry;
  driverRuntimeId: string | undefined;
  subscriptionEstimatedCents: number | undefined;
  driverStderr: string | undefined;
  partialText: () => string;
}): TurnExecutionOutcome {
  const {
    outcome,
    code,
    message,
    phase,
    turn,
    prepared,
    nodeId,
    startedAt,
    queueMs,
    now,
    blobStore,
    driverMetrics,
    driverRuntimeId,
    subscriptionEstimatedCents,
    driverStderr,
    partialText,
  } = input;
  const completedAt = now();
  const durationMs = driverMetrics.durationMs || Math.max(0, completedAt - startedAt);
  let outputSha256: string | undefined;
  try {
    const stdout = sanitizeOutboundText(partialText(), 4_096);
    const diagDoc = {
      schemaVersion: 1,
      turnId: turn.turnId,
      actorId: prepared.actorId,
      nodeId,
      runtimeId: driverRuntimeId ?? turn.agentType,
      outcome,
      phase,
      errorCode: code,
      ...driverMetrics,
      durationMs,
      subscriptionEstimatedCents,
      stderr: sanitizeOutboundText(driverStderr || message, 4_096),
      ...(stdout ? { stdout } : {}),
      completedAt,
      latencyMs: durationMs,
    };
    outputSha256 = blobStore.putSync(Buffer.from(JSON.stringify(diagDoc), 'utf8')).sha256;
  } catch {
    // Diagnostic failure must not mask the original outcome.
  }
  return {
    outcome,
    ...(driverRuntimeId ? { runtimeId: driverRuntimeId } : {}),
    ...(outputSha256 ? { outputSha256 } : {}),
    error: sanitizeOutboundText(message),
    telemetry: { queueMs, ...driverMetrics, durationMs, exitAttribution: code },
  };
}

export async function captureAndUploadTurnOutputs(input: {
  turn: TurnAssignFrame;
  prepared: TurnTransportPrepareResult;
  nodeId: string;
  runtimeId: string;
  startedAt: number;
  queueMs: number;
  now: () => number;
  workspaceDir: string;
  deliverablesDir: string | undefined;
  reportBases: ReadonlyMap<string, ReportBaseEntry>;
  activeGitSync: GitSyncManifest | undefined;
  effectiveWorkspaceTruncation: WorkspaceTruncation | undefined;
  manifest: ParsedRemoteTurnManifest | null;
  orderedShas: readonly string[];
  body: string;
  priorTurns: readonly RemoteWorkspacePriorTurn[];
  acquiredWorkspace: AcquiredRemoteWorkspace;
  workspaceManager: RemoteCasWorkspaceManager;
  attempt: DriverAttemptResult;
  effectiveSessionId: string | undefined;
  sessionWasReset: boolean;
  driverSupportsResume: boolean;
  turnMetrics: TurnTelemetry;
  computedWatermark: ReturnType<typeof reconcileUsageAndCost>['computedWatermark'] | undefined;
  subscriptionEstimatedCents: number | undefined;
  blobStore: LocalCasBlobStore;
  signal: AbortSignal;
  hooks?: RemoteCasTurnHooks;
}): Promise<TurnExecutionOutcome> {
  const {
    turn,
    prepared,
    nodeId,
    runtimeId,
    startedAt,
    queueMs,
    now,
    workspaceDir,
    deliverablesDir,
    reportBases,
    activeGitSync,
    effectiveWorkspaceTruncation,
    manifest,
    orderedShas,
    body,
    priorTurns,
    acquiredWorkspace,
    workspaceManager,
    attempt,
    effectiveSessionId,
    sessionWasReset,
    driverSupportsResume,
    turnMetrics,
    computedWatermark,
    subscriptionEstimatedCents,
    blobStore,
    signal,
    hooks,
  } = input;

  const rawOutputText =
    attempt.completedText || `${attempt.deltaChunks.join('')}${attempt.deltaTruncated ? OUTPUT_TRUNCATION_NOTICE : ''}`;
  const boundedOutputText =
    Buffer.byteLength(rawOutputText, 'utf8') > MAX_DELTA_BUFFER_BYTES
      ? `${Buffer.from(rawOutputText, 'utf8').subarray(0, MAX_DELTA_BUFFER_BYTES).toString('utf8')}${OUTPUT_TRUNCATION_NOTICE}`
      : rawOutputText;
  const finalText = sanitizeOutboundText(boundedOutputText);

  let gitSyncOutput: GitSyncOutputMeta | undefined;
  const skippedSymlinks: WorkspaceSymlinkInfo[] = [];
  let omittedUntracked: readonly { path: string; sizeBytes: number; reason: string }[] = [];
  let workspaceWarning: string | undefined = manifest?.workspaceWarning;
  if (manifest?.omittedUntracked?.length) omittedUntracked = manifest.omittedUntracked;
  if (manifest?.skippedSymlinks?.length) skippedSymlinks.push(...manifest.skippedSymlinks);
  let artifacts: Awaited<ReturnType<typeof uploadWorkspaceChanges>> = [];
  let overflowError: string | undefined;

  try {
    if (activeGitSync && attempt.gitBefore) {
      const collected = await collectGitWorkspaceChanges(
        workspaceDir, attempt.gitBefore, blobStore, signal, hooks?.deferUpload,
        { onSymlink: (info) => skippedSymlinks.push(info) },
      );
      gitSyncOutput = {
        baseCommit: activeGitSync.baseCommit,
        syncedCommit: activeGitSync.baseCommit,
        headCommit: collected.headCommit,
      };
      artifacts = collected.artifacts;
      if (collected.omittedUntracked?.length) omittedUntracked = collected.omittedUntracked;
      if (collected.warning) workspaceWarning = sanitizeOutboundText(collected.warning);
    } else {
      artifacts = await uploadWorkspaceChanges(
        workspaceDir, attempt.before!, blobStore, signal, hooks?.deferUpload,
        { onSymlink: (info) => skippedSymlinks.push(info) },
      );
    }
  } catch (err) {
    // The driver completed. Keep its answer and independent reports even if
    // workspace synchronization rejects one artifact. The warning remains in
    // the immutable output so the coordinator can surface the exact failure.
    const message = sanitizeOutboundText(err instanceof Error ? err.message : String(err), 2_048);
    workspaceWarning = workspaceWarning ? `${workspaceWarning}; ${message}` : message;
    if (err instanceof SnapshotTooLargeError) overflowError = message;
  }

  let reports: CollectedDeliverables = { deliverables: [] };
  const uploadReportsNow =
    Boolean(deliverablesDir) &&
    typeof blobStore.syncManyToRemote === 'function' &&
    (await blobStore.syncManyToRemote([], { signal }).catch(() => false));
  if (deliverablesDir) {
    try {
      // Upload optional reports before publishing the completion frame when the
      // node owns the remote CAS connection. `resilient: true` filters disallowed/scratch
      // files, retries transient PUT failures, and isolates per-file rejections so one
      // rejected deliverable never drops sibling reports or discards committed git work.
      reports = await collectDeliverables(
        deliverablesDir, blobStore, signal,
        uploadReportsNow ? false : hooks?.deferUpload,
        reportBases,
        { resilient: true },
      );
    } catch (err) {
      if (signal.aborted) throw err;
      // The model and workspace collection already completed. Keep the answer, usage,
      // and committed workspace changes intact while surfacing the deliverable warning.
      const sanitizedErr = sanitizeOutboundText(errorMessage(err), 512);
      if (overflowError) {
        overflowError += `, deliverables: ${sanitizedErr}`;
      } else {
        reports = { deliverables: [], warning: `deliverables collection failed: ${sanitizedErr}` };
      }
    }
  }
  signal.throwIfAborted();

  const { deliverables, deletedDeliverables, overflow } = reports;
  const deliverablesWarning = reports.warning || (overflow ? sanitizeOutboundText(overflow.message) : undefined);
  if (overflow && overflowError) {
    // Workspace already overflowed (`artifacts` is empty and `gitSyncOutput` is unset).
    // Combine deliverable omission details onto the existing workspace overflow error.
    overflowError = `${overflowError}, ${overflow.message}`;
  }
  const outcome: RemoteWorkspacePriorTurn['outcome'] = overflowError ? 'error' : 'ok';
  const completedAt = now();
  const nextLastSyncedCommit = activeGitSync?.baseCommit ?? acquiredWorkspace.meta.lastSyncedCommit;
  const nextPriorTurns: RemoteWorkspacePriorTurn[] = [
    ...priorTurns,
    {
      turnId: turn.turnId,
      prompt: sanitizeOutboundText(body, MAX_REMOTE_PRIOR_TURN_TEXT_CHARS),
      ...(finalText ? { response: sanitizeOutboundText(finalText, MAX_REMOTE_PRIOR_TURN_TEXT_CHARS) } : {}),
      outcome,
      completedAt,
    },
  ].slice(-MAX_REMOTE_PRIOR_TURNS);

  workspaceManager.saveMeta(acquiredWorkspace.workspaceKey, {
    sessionCumulativeUsage: computedWatermark,
    schemaVersion: acquiredWorkspace.meta.schemaVersion,
    workspaceKey: acquiredWorkspace.meta.workspaceKey,
    actorId: acquiredWorkspace.meta.actorId,
    ...(acquiredWorkspace.meta.issueId ? { issueId: acquiredWorkspace.meta.issueId } : {}),
    createdAt: acquiredWorkspace.meta.createdAt,
    runtimeId,
    ...(effectiveSessionId ? { sessionId: effectiveSessionId } : {}),
    supportsSessionResume: driverSupportsResume,
    turnCount: acquiredWorkspace.meta.turnCount + 1,
    lastUsedAt: completedAt,
    ...(nextLastSyncedCommit ? { lastSyncedCommit: nextLastSyncedCommit } : {}),
    priorTurns: nextPriorTurns,
  });

  const durationMs = attempt.latencyMs || Math.max(0, completedAt - startedAt);
  // Keep the reconciled usage (including the undifferenced contextTokens)
  // identical in the immutable CAS output and the live completion frame.
  const metrics: TurnTelemetry = {
    durationMs,
    ...turnMetrics,
  };
  const outputDoc = {
    ...(overflowError ? { outcome, errorCode: 'remote_cas_snapshot_too_large', error: overflowError } : {}),
    artifacts,
    ...(deliverables.length > 0 ? { deliverables } : {}),
    ...(deletedDeliverables?.length ? { deletedDeliverables } : {}),
    ...(overflow ? { omittedDeliverables: overflow.omitted } : {}),
    ...(deliverablesWarning ? { deliverablesWarning } : {}),
    ...(workspaceWarning ? { workspaceWarning } : {}),
    ...(omittedUntracked.length > 0 ? { omittedUntracked } : {}),
    ...(gitSyncOutput ? { gitSync: gitSyncOutput } : {}),
    ...(effectiveWorkspaceTruncation?.truncated ? { workspaceTruncation: effectiveWorkspaceTruncation } : {}),
    ...(skippedSymlinks.length > 0 ? { skippedSymlinks } : {}),
    schemaVersion: 1,
    turnId: turn.turnId,
    actorId: prepared.actorId,
    nodeId,
    runtimeId,
    ...metrics,
    subscriptionEstimatedCents,
    ...(effectiveSessionId ? { sessionId: effectiveSessionId } : {}),
    ...(sessionWasReset ? { sessionReset: true } : {}),
    supportsSessionResume: driverSupportsResume,
    workspaceKey: acquiredWorkspace.workspaceKey,
    ...(attempt.steps.length > 0 ? { steps: attempt.steps } : {}),
    text: finalText,
    inputBlobRefs: orderedShas,
    completedAt,
    latencyMs: durationMs,
  };
  const outputBuf = Buffer.from(JSON.stringify(outputDoc), 'utf8');
  const putRes = typeof blobStore.put === 'function' ? await blobStore.put(outputBuf) : blobStore.putSync(outputBuf);
  const artifactPaths: Record<string, string> = {};
  if (hooks?.deferUpload) {
    for (const a of artifacts) {
      if (a.sha256 && !artifactPaths[a.sha256]) artifactPaths[a.sha256] = a.path;
    }
    if (!uploadReportsNow) {
      for (const d of deliverables) {
        const label = `deliverables/${manifest?.deliverables?.issueId ?? 'issue'}/${d.path}`;
        for (const sha of d.chunks?.length ? d.chunks : [d.sha256]) {
          if (!artifactPaths[sha]) artifactPaths[sha] = label;
        }
      }
    }
  }
  return {
    outcome,
    runtimeId,
    ...(overflowError ? { error: overflowError } : {}),
    outputSha256: putRes.sha256,
    ...(effectiveSessionId ? { sessionId: effectiveSessionId } : {}),
    ...(hooks?.deferUpload ? {
      artifactDigests: [...new Set([
        ...artifacts.flatMap((a) => a.sha256 ? [a.sha256] : []),
        ...(uploadReportsNow
          ? []
          : deliverables.flatMap((d) => (d.chunks?.length ? d.chunks : [d.sha256]))),
      ])],
      ...(Object.keys(artifactPaths).length > 0 ? { artifactPaths } : {}),
    } : {}),
    telemetry: {
      queueMs,
      ...metrics,
      exitAttribution: overflowError ? 'remote_cas_snapshot_too_large' : 'completed',
    },
  };
}

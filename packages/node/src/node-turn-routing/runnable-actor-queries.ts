// Store-backed dispatch read queries for runnable actors, authoritative delegate timeout
// options, pending remote prompts, claimed remote batches, and adopted inbox sequences.

import {
  resolveTurnDispatchReads,
  type TurnDispatchReadSource,
} from '../../../store/src/index.ts';
import {
  appendValidCapabilities,
  inboxRequiredCapabilities,
  isTrustedRoutingInboxRow,
  parseActorWorkspaceBindingJson,
  type PolicyRoleName,
} from '../../../platform/src/index.ts';
import type { TurnEffort, TurnSandboxMode } from '../protocol.ts';
import {
  VALID_SANDBOX_MODES,
  extractTimeoutOptionsFromObject,
  extractValidPreferredNodeId,
  tightenSandboxMode,
  type ActorTurnTimeoutOptions,
  type ClaimedRemoteBatch,
  type RemoteMessageContext,
  type RemoteWorkerSessionState,
  type RunnableActorCandidate,
  type RunnableActorCursor,
  type RunnableQueryStmtCache,
} from './contracts.ts';
import {
  appendValidBlobRefs,
  isAuthoritativeDelegateTimeoutRow,
  parseTrustedRoutingInboxRows,
  remoteBatchContent,
  selectRemotePayloadRows,
  type ParsedInboxRoutingRow,
} from './inbox-payload-routing.ts';

/**
 * Looks up persistent Turn-1 `effort: 'persistent'`/`timeoutMs` options from the newest
 * authoritative `delegate`/`goal` inbox row for `actorId` (covers Turn 1 delegations,
 * Turn 2+ follow-ups, and post-restart lease adoption without allowing self-escalation).
 */
export function queryActorTurnTimeoutOptionsFromDb(
  source: TurnDispatchReadSource,
  _stmtCache: RunnableQueryStmtCache,
  actorId: string,
  now: number,
  soonWakeupMs: number,
): ActorTurnTimeoutOptions {
  const cleanActorId = actorId.trim();
  if (!cleanActorId) return {};
  try {
    const rows = resolveTurnDispatchReads(source).routing.listAuthoritativeDelegates(
      cleanActorId, now, now - Math.max(0, Math.floor(soonWakeupMs)),
    );
    for (const row of rows) {
      if (!isAuthoritativeDelegateTimeoutRow(cleanActorId, row.senderId, row.kind, row.senderActorKind)) continue;
      if (typeof row.payload !== 'string' || !row.payload || row.payload === '{}') return {};
      try {
        const parsed = JSON.parse(row.payload);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const obj = parsed as Record<string, unknown>;
          const timeoutOpts = extractTimeoutOptionsFromObject(obj);
          const trusted = isTrustedRoutingInboxRow(row.senderId, row.kind, row.senderActorKind);
          const preferredNodeId = trusted ? extractValidPreferredNodeId(obj) : undefined;
          const requiredCapabilities = trusted ? inboxRequiredCapabilities(obj) : [];
          return {
            ...timeoutOpts,
            ...(requiredCapabilities.length ? { requiredCapabilities } : {}),
            ...(preferredNodeId !== undefined ? { preferredNodeId } : {}),
          };
        }
      } catch {
        // Ignore malformed JSON on the newest authoritative delegate row
      }
      return {};
    }
  } catch {
    // Best-effort DB lookup
  }
  return {};
}

export function queryRunnableActorsFromDb(
  source: TurnDispatchReadSource, stmtCache: RunnableQueryStmtCache,
  now: number, soonWakeupMs: number, limit: number,
  sessionFor?: (actorId: string, issueId?: string) => Pick<RemoteWorkerSessionState, 'nodeId' | 'issueId'> | null,
  cursor?: RunnableActorCursor,
): RunnableActorCandidate[] {
  const reads = resolveTurnDispatchReads(source);
  stmtCache.initialized = true;
  const soonCutoff = now - Math.max(0, Math.floor(soonWakeupMs));
  const pageSize = Math.max(1, Math.min(256, Math.floor(limit)));
  const rows = reads.routing.listRunnablePage(
    now, soonCutoff, cursor?.afterSeq ?? 0, cursor?.throughSeq ?? Number.MAX_SAFE_INTEGER,
    cursor ? pageSize + 1 : pageSize,
  );
  // Advance even when placement rejects the whole page. Use the grouped queue
  // key, since routing below may select a later message for the same actor.
  if (cursor) {
    if (rows.length > pageSize) {
      rows.pop();
      cursor.afterSeq = rows[pageSize - 1]!.oldestInboxSeq;
      // Freeze the upper bound so arrivals cannot postpone retrying the head.
      cursor.throughSeq ??= rows[0]!.maxInboxSeq;
    } else {
      delete cursor.afterSeq;
      delete cursor.throughSeq;
    }
  }
  return reads.withPinnedSchema(() => rows.map((r) => {
    const workspace = parseActorWorkspaceBindingJson(r.workspaceJson);
    const capsOut: string[] = [];
    const capsSeen = new Set<string>();
    const blobsOut: string[] = [];
    const blobsSeen = new Set<string>();
    const inboxState: {
      preferredNodeId?: string;
      inputManifestSha256?: string;
      sandboxMode?: TurnSandboxMode;
      effort?: TurnEffort;
      subagents?: boolean;
      role?: PolicyRoleName;
      timeoutMs?: number;
    } = {};
    const selectedInboxSeqs: number[] = [];
    let remotePrompt: string | undefined;
    let context: RemoteMessageContext | undefined;
    let selectedIssueId: string | undefined = typeof r.actorIssueId === 'string' && r.actorIssueId.trim() ? r.actorIssueId.trim() : undefined;

    if (r.actorRequiredCapabilities) {
      appendValidCapabilities(r.actorRequiredCapabilities, capsOut, capsSeen, true);
    }
    if (r.actorBlobRefs) {
      appendValidBlobRefs(r.actorBlobRefs, blobsOut, blobsSeen, true);
    }
    const persistedOpts = r.kind === 'worker'
      ? queryActorTurnTimeoutOptionsFromDb(reads, stmtCache, r.actorId, now, soonWakeupMs)
      : {};
    const retryHead = r.firstRoutingSeq != null || r.hasInterrupt
      ? reads.routing.getLatestInterruptedHead(r.actorId)
      : undefined;
    const from = retryHead ?? r.firstRoutingSeq;
    if (from != null) {
      const payloadRows = reads.routing.listRoutingInputs(r.actorId, from, now, soonCutoff);
      const trustedRows = parseTrustedRoutingInboxRows(payloadRows);

      const applyRowMeta = (row: ParsedInboxRoutingRow): void => {
        if (row.preferredNodeId !== undefined) {
          inboxState.preferredNodeId = row.preferredNodeId;
        }
        appendValidCapabilities(row.requiredCapabilities, capsOut, capsSeen);
        appendValidBlobRefs(row.blobRefs, blobsOut, blobsSeen);
        if (row.inputManifestSha256 !== undefined) {
          inboxState.inputManifestSha256 = row.inputManifestSha256;
        }
        if (row.sandboxMode !== undefined) {
          inboxState.sandboxMode = tightenSandboxMode(inboxState.sandboxMode, row.sandboxMode);
        }
        if (row.effort !== undefined) inboxState.effort = row.effort;
        if (row.subagents !== undefined) inboxState.subagents = row.subagents;
        if (row.role !== undefined) inboxState.role = row.role;
        if (row.timeoutMs !== undefined) inboxState.timeoutMs = row.timeoutMs;
      };

      const retry = retryHead != null && trustedRows[0]?.seq === retryHead;
      const session = retry ? sessionFor?.(r.actorId, trustedRows[0]?.refId ?? selectedIssueId) : null;
      selectedIssueId ??= session?.issueId;
      const nodeId = persistedOpts.preferredNodeId ?? session?.nodeId;
      const selectedRemoteRows = selectRemotePayloadRows(trustedRows, {
        retry,
        allowPlainHead: retry && Boolean(nodeId),
        issueId: selectedIssueId,
        nodeId,
      });
      if (selectedRemoteRows.length > 0) {
        const primary = selectedRemoteRows[0]!;
        const batch = remoteBatchContent(selectedRemoteRows, reads, r.actorId, stmtCache.tracesDir);
        remotePrompt = batch.prompt;
        context = batch.context;
        if (primary.refId) selectedIssueId = primary.refId;
        for (const row of selectedRemoteRows) {
          selectedInboxSeqs.push(row.seq);
          applyRowMeta(row);
        }
      } else {
        for (const row of trustedRows) {
          if (!selectedIssueId && row.refId) selectedIssueId = row.refId;
          applyRowMeta(row);
        }
      }
    }
    inboxState.effort ??= persistedOpts.effort;
    inboxState.subagents ??= persistedOpts.subagents;
    inboxState.role ??= persistedOpts.role;
    inboxState.timeoutMs ??= persistedOpts.timeoutMs;
    inboxState.preferredNodeId ??= persistedOpts.preferredNodeId;
    // The local runner also honors the last trusted delegation on plain follow-ups.
    if (!capsOut.length) appendValidCapabilities(persistedOpts.requiredCapabilities, capsOut, capsSeen);
    const actorIsReadOnly =
      Number(r.readOnly) === 1 ||
      workspace?.kind === 'none' ||
      ((workspace?.kind === 'dir' || workspace?.kind === 'worktree') &&
        Array.isArray(workspace.writeScope) &&
        workspace.writeScope.length === 0);
    const actorConfiguredSandbox: TurnSandboxMode | undefined =
      typeof r.actorSandboxMode === 'string' && VALID_SANDBOX_MODES.has(r.actorSandboxMode as TurnSandboxMode)
        ? (r.actorSandboxMode as TurnSandboxMode)
        : undefined;
    const baseSandbox: TurnSandboxMode | undefined = actorIsReadOnly ? 'read_only' : actorConfiguredSandbox;
    const sandboxMode = tightenSandboxMode(baseSandbox, inboxState.sandboxMode);
    const effectiveOldestSeq = selectedInboxSeqs.length > 0 ? selectedInboxSeqs[0]! : Number(r.oldestInboxSeq);

    return {
      actorId: r.actorId, kind: r.kind, model: r.model, workDir: r.workDir,
      ...(selectedIssueId ? { issueId: selectedIssueId } : {}),
      ...(workspace !== null ? { workspace } : {}),
      ...(workspace?.kind === 'worktree' ? { worktreePath: workspace.root, branch: workspace.branch } : {}),
      ...(sandboxMode !== undefined ? { sandboxMode } : {}),
      ...(inboxState.preferredNodeId !== undefined ? { preferredNodeId: inboxState.preferredNodeId, strictNodePin: true } : {}),
      ...(capsOut.length > 0 ? { requiredCapabilities: capsOut } : {}),
      ...(blobsOut.length > 0 ? { blobRefs: blobsOut } : {}),
      ...(inboxState.inputManifestSha256 !== undefined ? { inputManifestSha256: inboxState.inputManifestSha256 } : {}),
      ...(inboxState.effort !== undefined ? { effort: inboxState.effort } : {}),
      ...(inboxState.subagents !== undefined ? { subagents: inboxState.subagents } : {}),
      ...(inboxState.role !== undefined ? { role: inboxState.role } : {}),
      ...(inboxState.timeoutMs !== undefined ? { timeoutMs: inboxState.timeoutMs } : {}),
      ...(selectedInboxSeqs.length > 0 ? { inboxSeqs: selectedInboxSeqs } : {}),
      ...context,
      ...(r.projectId ? { projectId: r.projectId } : {}),
      ...(remotePrompt && !inboxState.inputManifestSha256 ? { remotePrompt } : {}),
      oldestInboxSeq: effectiveOldestSeq,
    };
  }));
}

/** Fetch the pending prompt batch for a worker with a persistent node pin or remote session. */
export function queryActorPendingRemotePromptFromDb(
  source: TurnDispatchReadSource,
  stmtCache: RunnableQueryStmtCache,
  actorId: string,
  now: number,
  soonWakeupMs: number,
  issueId?: string,
  oldestInboxSeq?: number,
) {
  const cleanActorId = actorId.trim();
  if (!cleanActorId) return null;
  try {
    const reads = resolveTurnDispatchReads(source);
    const soonCutoff = now - Math.max(0, Math.floor(soonWakeupMs));
    const rows = reads.routing.listRoutingInputs(cleanActorId, 0, now, soonCutoff, oldestInboxSeq ?? 0);
    const selected = selectRemotePayloadRows(parseTrustedRoutingInboxRows(rows), { allowPlainHead: true, issueId });
    const primary = selected[0];
    if (!primary) return null;
    return {
      ...remoteBatchContent(selected, reads, cleanActorId, stmtCache.tracesDir),
      seq: primary.seq,
      inboxSeqs: selected.map(row => row.seq),
      issueId: primary.refId,
      sandboxMode: selected.reduce<TurnSandboxMode | undefined>((mode, row) => tightenSandboxMode(mode, row.sandboxMode), undefined),
    };
  } catch {
    // Best-effort DB lookup
  }
  return null;
}

/**
 * Re-read and assemble a remote-cas prompt/context batch strictly for the exact
 * `claimedInboxSeqs` granted by Kernel `turn.acquire`.
 */
export function queryClaimedRemoteBatchFromDb(
  source: TurnDispatchReadSource,
  stmtCache: RunnableQueryStmtCache,
  actorId: string,
  claimedInboxSeqs: readonly number[],
  opts?: { allowPlainHead?: boolean; issueId?: string; nodeId?: string },
): ClaimedRemoteBatch | null {
  const cleanActorId = actorId.trim();
  const cleanSeqs = [...new Set(
    claimedInboxSeqs
      .map((seq) => Number(seq))
      .filter((seq) => Number.isSafeInteger(seq) && seq > 0),
  )].sort((a, b) => a - b);
  if (!cleanActorId || cleanSeqs.length === 0) return null;
  try {
    const reads = resolveTurnDispatchReads(source);
    const rows = reads.routing.listClaimedInputs(cleanActorId, cleanSeqs);
    const trustedRows = parseTrustedRoutingInboxRows(rows);
    const selected = selectRemotePayloadRows(trustedRows, {
      allowPlainHead: opts?.allowPlainHead ?? true,
      issueId: opts?.issueId,
      nodeId: opts?.nodeId,
    });
    const primary = selected[0];
    if (!primary) return null;
    const capsOut: string[] = [];
    const capsSeen = new Set<string>();
    const blobsOut: string[] = [];
    const blobsSeen = new Set<string>();
    let preferredNodeId: string | undefined;
    let inputManifestSha256: string | undefined;
    let sandboxMode: TurnSandboxMode | undefined;
    let effort: TurnEffort | undefined;
    let subagents: boolean | undefined;
    let timeoutMs: number | undefined;
    for (const row of selected) {
      if (row.preferredNodeId !== undefined) preferredNodeId = row.preferredNodeId;
      appendValidCapabilities(row.requiredCapabilities, capsOut, capsSeen);
      appendValidBlobRefs(row.blobRefs, blobsOut, blobsSeen);
      if (row.inputManifestSha256 !== undefined) inputManifestSha256 = row.inputManifestSha256;
      sandboxMode = tightenSandboxMode(sandboxMode, row.sandboxMode);
      if (row.effort !== undefined) effort = row.effort;
      if (row.subagents !== undefined) subagents = row.subagents;
      if (row.timeoutMs !== undefined) timeoutMs = row.timeoutMs;
    }
    const batch = remoteBatchContent(selected, reads, cleanActorId, stmtCache.tracesDir);
    return {
      ...(batch.prompt ? { prompt: batch.prompt } : {}),
      ...(Object.keys(batch.context).length > 0 ? { context: batch.context } : {}),
      seq: primary.seq,
      inboxSeqs: selected.map((row) => row.seq),
      ...(primary.refId ? { issueId: primary.refId } : {}),
      ...(preferredNodeId !== undefined ? { preferredNodeId } : {}),
      requiredCapabilities: capsOut,
      blobRefs: blobsOut,
      ...(inputManifestSha256 !== undefined ? { inputManifestSha256 } : {}),
      ...(sandboxMode !== undefined ? { sandboxMode } : {}),
      ...(effort !== undefined ? { effort } : {}),
      ...(subagents !== undefined ? { subagents } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    };
  } catch {
    return null;
  }
}

// Packaging precedes turn.acquire. Even rows created before the lease may
// be absent from its manifest. Never infer membership from wall-clock time.
export function queryAdoptedActorInboxSeqsFromDb(
  source: TurnDispatchReadSource,
  _stmtCache: RunnableQueryStmtCache,
  actorId: string,
  turnId: string,
  kernelTurnLeaseEpoch?: number,
): number[] | undefined {
  try {
    return resolveTurnDispatchReads(source).routing.getAdoptedSeqs(actorId, turnId, kernelTurnLeaseEpoch);
  } catch {
    // Legacy stores may lack the ledger. Only persisted dispatch data can substitute.
  }
  return undefined;
}

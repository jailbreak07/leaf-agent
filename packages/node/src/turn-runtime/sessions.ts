import { remoteRuntimeId } from '../setup/drivers.ts';
import { isValidGitCommitSha } from '../git-sync.ts';
import type { RegisteredNodeState } from '../wss-server.ts';
import {
  clampSandboxModeWithRolePolicy, normalizePolicyEffort, redactSecrets, resolveActorRoleModelPolicy,
  type LeafRuntimePolicy,
} from '../../../platform/src/index.ts';
import {
  isValidSha256Hex, queryActorPendingRemotePromptFromDb, tightenSandboxMode, type DispatchedActorRecord,
  type RemoteTurnHistoryEntry, type RemoteWorkerSessionState, type RunnableActorCandidate,
} from '../node-turn-routing.ts';
import type { TurnRuntime } from './runtime.ts';
import { setBoundedLru } from './bounded.ts';

const MAX_REMOTE_SESSION_HISTORY_TURNS = 8;
const MAX_REMOTE_SESSION_TEXT_CHARS = 2_048;

export const MAX_NODE_REPO_SYNCED_ENTRIES = 256;
const MAX_NODE_REPO_COMMITS_PER_ENTRY = 16;

function remoteSessionKey(actorId: string, issueId?: string): string {
  return `${actorId.trim()}\0${issueId?.trim() ?? ''}`;
}

function nodeRepoSyncKey(nodeId: string, gitCommonDir: string): string {
  return `${nodeId.trim()}\0${gitCommonDir}`;
}

function sanitizeHistoryText(raw: string | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const clean = redactSecrets(trimmed);
  return clean.length > MAX_REMOTE_SESSION_TEXT_CHARS ? clean.slice(0, MAX_REMOTE_SESSION_TEXT_CHARS) : clean;
}

export function createTurnSessions(runtime: TurnRuntime) {
  function getNodeRepoSyncedCommits(nodeId: string, gitCommonDir: string | undefined): readonly string[] {
    if (!nodeId.trim() || !gitCommonDir) return [];
    const key = nodeRepoSyncKey(nodeId, gitCommonDir);
    const commits = runtime.nodeRepoSyncedCommits.get(key);
    if (!commits || commits.length === 0) return [];
    // Refresh LRU order on read.
    runtime.nodeRepoSyncedCommits.delete(key);
    runtime.nodeRepoSyncedCommits.set(key, commits);
    return [...commits];
  }

  function recordNodeRepoSyncedCommit(nodeId: string, gitCommonDir: string | undefined, commitSha: string | undefined): void {
    if (!nodeId.trim() || !gitCommonDir || !isValidGitCommitSha(commitSha)) return;
    const normalized = commitSha.toLowerCase();
    const key = nodeRepoSyncKey(nodeId, gitCommonDir);
    const prev = runtime.nodeRepoSyncedCommits.get(key) ?? [];
    const next = [normalized, ...prev.filter((sha) => sha !== normalized)].slice(0, MAX_NODE_REPO_COMMITS_PER_ENTRY);
    setBoundedLru(runtime.nodeRepoSyncedCommits, key, next, MAX_NODE_REPO_SYNCED_ENTRIES);
  }

  function invalidateNodeRepoSyncedCommits(nodeId: string, gitCommonDir?: string): void {
    const cleanNode = nodeId.trim();
    if (!cleanNode) return;
    if (gitCommonDir) {
      runtime.nodeRepoSyncedCommits.delete(nodeRepoSyncKey(cleanNode, gitCommonDir));
      return;
    }
    const prefix = `${cleanNode}\0`;
    for (const key of [...runtime.nodeRepoSyncedCommits.keys()]) {
      if (key.startsWith(prefix)) runtime.nodeRepoSyncedCommits.delete(key);
    }
  }

  function resolveRemoteSession(actorId: string, issueId?: string): RemoteWorkerSessionState | null {
    const cleanActor = actorId.trim();
    if (!cleanActor) return null;
    const cleanIssue = issueId?.trim() || undefined;
    const key = remoteSessionKey(cleanActor, cleanIssue);
    const cached = runtime.remoteSessions.get(key);
    if (cached) return cached;
    try {
      const persisted = runtime.turnResultStore?.getRemoteSession?.(cleanActor, cleanIssue) ?? null;
      if (persisted) {
        setBoundedLru(runtime.remoteSessions, key, persisted, runtime.maxTrackedActors);
        let keys = runtime.remoteSessionKeysByActor.get(cleanActor);
        if (!keys) runtime.remoteSessionKeysByActor.set(cleanActor, (keys = new Set()));
        keys.add(key);
        return persisted;
      }
    } catch { /* best-effort */ }
    return null;
  }

  function findAnyRemoteSessionForActor(actorId: string): RemoteWorkerSessionState | null {
    const cleanActor = actorId.trim();
    if (!cleanActor) return null;
    let latest: RemoteWorkerSessionState | null = null;
    const keys = runtime.remoteSessionKeysByActor.get(cleanActor);
    if (keys) {
      for (const k of keys) {
        const s = runtime.remoteSessions.get(k);
        if (s && (!latest || s.updatedAt > latest.updatedAt)) latest = s;
      }
    }
    if (latest) return latest;
    try {
      const persistedList = runtime.turnResultStore?.listRemoteSessions?.(cleanActor) ?? [];
      for (const s of persistedList) {
        const key = remoteSessionKey(s.actorId, s.issueId);
        setBoundedLru(runtime.remoteSessions, key, s, runtime.maxTrackedActors);
        let actorKeys = runtime.remoteSessionKeysByActor.get(cleanActor);
        if (!actorKeys) runtime.remoteSessionKeysByActor.set(cleanActor, (actorKeys = new Set()));
        actorKeys.add(key);
        if (!latest || s.updatedAt > latest.updatedAt) latest = s;
      }
    } catch { /* best-effort */ }
    return latest;
  }

  function recordRemoteSessionTurnComplete(input: {
    actorId: string;
    issueId?: string;
    nodeId: string;
    pinnedNodeId?: string;
    turnId: string;
    prompt?: string;
    outputSha256?: string;
    sessionId?: string;
    requiredCapabilities?: readonly string[];
    sandboxMode?: DispatchedActorRecord['sandboxMode'];
    workspaceRoot?: string;
    outcome: 'ok' | 'error' | 'cancelled';
    completedAt: number;
  }): void {
    const cleanActor = input.actorId.trim();
    if (!cleanActor) return;
    const cleanIssue = input.issueId?.trim() || undefined;
    let driverSessionId =
      typeof input.sessionId === 'string' && input.sessionId.trim() && !input.sessionId.trim().startsWith('node:')
        ? input.sessionId.trim()
        : undefined;
    let runtimeId: string | undefined;
    let supportsNativeResume: boolean | undefined;
    let responseText: string | undefined;
    let sessionReset = false;
    let syncedCommit: string | undefined;

    if (input.outputSha256 && isValidSha256Hex(input.outputSha256) && runtime.workspaceStore?.cas) {
      try {
        const blob = runtime.workspaceStore.cas.getSync(input.outputSha256);
        if (blob) {
          const parsed = JSON.parse(blob.data.toString('utf8')) as Record<string, unknown>;
          if (!driverSessionId && typeof parsed.sessionId === 'string' && parsed.sessionId.trim() && !parsed.sessionId.trim().startsWith('node:')) {
            driverSessionId = parsed.sessionId.trim();
          }
          if (typeof parsed.runtimeId === 'string' && parsed.runtimeId.trim()) {
            runtimeId = parsed.runtimeId.trim();
          }
          if (typeof parsed.supportsSessionResume === 'boolean') {
            supportsNativeResume = parsed.supportsSessionResume;
          }
          if (parsed.sessionReset === true) {
            sessionReset = true;
          }
          if (typeof parsed.text === 'string' && parsed.text.trim()) {
            responseText = sanitizeHistoryText(parsed.text);
          }
          const gs = parsed.gitSync;
          if (gs && typeof gs === 'object' && !Array.isArray(gs)) {
            const rawSynced = (gs as Record<string, unknown>).syncedCommit;
            if (isValidGitCommitSha(rawSynced)) {
              syncedCommit = rawSynced;
            }
          }
        }
      } catch { /* best-effort CAS metadata read */ }
    }

    const turnGitCommonDir =
      runtime.gitCommonDirByTurnId.get(input.turnId) ??
      (input.workspaceRoot ? runtime.gitCommonDirByRoot.get(input.workspaceRoot) : undefined);
    if (syncedCommit && turnGitCommonDir) {
      recordNodeRepoSyncedCommit(input.nodeId, turnGitCommonDir, syncedCommit);
    }

    const existing = resolveRemoteSession(cleanActor, cleanIssue);
    const sameNode = existing?.nodeId === input.nodeId;
    const sameRuntime =
      !runtimeId ||
      !existing?.runtimeId ||
      remoteRuntimeId(runtimeId) === remoteRuntimeId(existing.runtimeId);
    const effectiveDriverSessionId =
      driverSessionId ?? (!sessionReset && sameNode && sameRuntime ? existing?.driverSessionId : undefined);
    const effectiveRuntimeId = runtimeId ?? (sameNode ? existing?.runtimeId : undefined);
    const effectiveSupportsResume = supportsNativeResume ?? (sameNode && sameRuntime ? existing?.supportsNativeResume : undefined);
    const effectiveLastSyncedCommit = syncedCommit ?? (sameNode ? existing?.lastSyncedCommit : undefined);
    const effectiveLastSyncedRepoRoot = syncedCommit
      ? (input.workspaceRoot ?? (sameNode ? existing?.lastSyncedRepoRoot : undefined))
      : (sameNode ? existing?.lastSyncedRepoRoot : undefined);
    const cleanPrompt = sanitizeHistoryText(input.prompt);
    const prevTurns = existing?.turns ?? [];
    const nextTurns: RemoteTurnHistoryEntry[] = cleanPrompt
      ? [
          ...prevTurns.filter((t) => t.turnId !== input.turnId),
          {
            turnId: input.turnId,
            ...(cleanIssue ? { issueId: cleanIssue } : {}),
            prompt: cleanPrompt,
            ...(responseText ? { response: responseText } : {}),
            outcome: input.outcome,
            completedAt: input.completedAt,
          },
        ].slice(-MAX_REMOTE_SESSION_HISTORY_TURNS)
      : [...prevTurns];

    const nextState: RemoteWorkerSessionState = {
      actorId: cleanActor,
      ...(cleanIssue ? { issueId: cleanIssue } : {}),
      nodeId: input.nodeId,
      ...(input.pinnedNodeId ? { pinnedNodeId: input.pinnedNodeId } : existing?.pinnedNodeId ? { pinnedNodeId: existing.pinnedNodeId } : {}),
      ...(effectiveRuntimeId ? { runtimeId: effectiveRuntimeId } : {}),
      ...(effectiveDriverSessionId ? { driverSessionId: effectiveDriverSessionId } : {}),
      ...(effectiveSupportsResume !== undefined ? { supportsNativeResume: effectiveSupportsResume } : {}),
      ...(input.requiredCapabilities?.length
        ? { requiredCapabilities: [...input.requiredCapabilities] }
        : existing?.requiredCapabilities?.length
          ? { requiredCapabilities: [...existing.requiredCapabilities] }
          : {}),
      ...(input.sandboxMode
        ? { sandboxMode: input.sandboxMode }
        : existing?.sandboxMode
          ? { sandboxMode: existing.sandboxMode }
          : {}),
      ...(effectiveLastSyncedCommit ? { lastSyncedCommit: effectiveLastSyncedCommit } : {}),
      ...(effectiveLastSyncedRepoRoot ? { lastSyncedRepoRoot: effectiveLastSyncedRepoRoot } : {}),
      turns: nextTurns,
      updatedAt: input.completedAt,
    };

    const key = remoteSessionKey(cleanActor, cleanIssue);
    setBoundedLru(runtime.remoteSessions, key, nextState, runtime.maxTrackedActors);
    let keys = runtime.remoteSessionKeysByActor.get(cleanActor);
    if (!keys) runtime.remoteSessionKeysByActor.set(cleanActor, (keys = new Set()));
    keys.add(key);
    try {
      runtime.turnResultStore?.saveRemoteSession?.(nextState);
    } catch { /* best-effort */ }
  }

  function mutateRemoteSession(
    actorId: string,
    issueId: string | undefined,
    now: number,
    shouldMutate: (existing: RemoteWorkerSessionState) => boolean,
    omit: { readonly driverSessionId?: boolean; readonly gitSync?: boolean },
  ): void {
    const cleanActor = actorId.trim();
    if (!cleanActor) return;
    const cleanIssue = issueId?.trim() || undefined;
    const existing = resolveRemoteSession(cleanActor, cleanIssue);
    if (!existing || !shouldMutate(existing)) return;
    const nextState: RemoteWorkerSessionState = {
      actorId: existing.actorId,
      ...(existing.issueId ? { issueId: existing.issueId } : {}),
      nodeId: existing.nodeId,
      ...(existing.pinnedNodeId ? { pinnedNodeId: existing.pinnedNodeId } : {}),
      ...(existing.runtimeId ? { runtimeId: existing.runtimeId } : {}),
      ...(!omit.driverSessionId && existing.driverSessionId ? { driverSessionId: existing.driverSessionId } : {}),
      ...(existing.supportsNativeResume !== undefined ? { supportsNativeResume: existing.supportsNativeResume } : {}),
      ...(existing.requiredCapabilities?.length ? { requiredCapabilities: [...existing.requiredCapabilities] } : {}),
      ...(existing.sandboxMode ? { sandboxMode: existing.sandboxMode } : {}),
      ...(!omit.gitSync && existing.lastSyncedCommit ? { lastSyncedCommit: existing.lastSyncedCommit } : {}),
      ...(!omit.gitSync && existing.lastSyncedRepoRoot ? { lastSyncedRepoRoot: existing.lastSyncedRepoRoot } : {}),
      turns: existing.turns,
      updatedAt: now,
    };
    const key = remoteSessionKey(cleanActor, cleanIssue);
    setBoundedLru(runtime.remoteSessions, key, nextState, runtime.maxTrackedActors);
    try {
      runtime.turnResultStore?.saveRemoteSession?.(nextState);
    } catch { /* best-effort */ }
  }

  function invalidateRemoteSessionDriverId(actorId: string, issueId: string | undefined, now: number): void {
    mutateRemoteSession(actorId, issueId, now, (s) => Boolean(s.driverSessionId), { driverSessionId: true });
  }

  function invalidateRemoteSessionGitSync(actorId: string, issueId: string | undefined, now: number): void {
    mutateRemoteSession(
      actorId,
      issueId,
      now,
      (s) => Boolean(s.lastSyncedCommit || s.lastSyncedRepoRoot),
      { gitSync: true },
    );
  }

  function remoteSessionForCandidate(actorId: string, candidateIssue?: string): RemoteWorkerSessionState | null {
    const exact = resolveRemoteSession(actorId, candidateIssue);
    if (exact) return exact;
    const fallback = findAnyRemoteSessionForActor(actorId);
    return fallback && (!candidateIssue || !fallback.issueId || fallback.issueId === candidateIssue) ? fallback : null;
  }

  function hydrateRemoteCandidate(candidate: RunnableActorCandidate, actorId: string, now: number): RunnableActorCandidate {
    const candidateIssue = candidate.issueId?.trim() || undefined;
    const existingRemote = remoteSessionForCandidate(actorId, candidateIssue);
    if (!existingRemote && !(candidate.strictNodePin && candidate.preferredNodeId && runtime.putInputManifest)) {
      return candidate;
    }
    const hasExplicitRemoteInput = Boolean(
      candidate.inputManifestSha256 || candidate.blobRefs?.length || candidate.requiredCapabilities?.length,
    );
    if (!hasExplicitRemoteInput && !runtime.putInputManifest) return candidate;

    // A persistent pin works even before the first successful session. Both
    // paths must dispatch and acknowledge the same complete follow-up batch.
    const needsPrompt = !candidate.remotePrompt && !candidate.inputManifestSha256 && !candidate.blobRefs?.length;
    const pending = needsPrompt && runtime.dispatchReads
      ? queryActorPendingRemotePromptFromDb(runtime.dispatchReads, runtime.stmtCache, actorId, now, runtime.soonWakeupMs, candidateIssue, candidate.oldestInboxSeq)
      : null;
    const issueId = pending?.issueId ?? candidateIssue ?? existingRemote?.issueId;
    const sandboxMode = tightenSandboxMode(candidate.sandboxMode ?? existingRemote?.sandboxMode, pending?.sandboxMode);
    const hydrated = {
      ...candidate,
      ...(issueId ? { issueId } : {}),
      ...(sandboxMode ? { sandboxMode } : {}),
      ...pending?.context,
      ...(pending?.prompt ? { remotePrompt: pending.prompt } : {}),
      ...(pending ? { inboxSeqs: pending.inboxSeqs, oldestInboxSeq: pending.seq } : {}),
    };
    if (!existingRemote) return hydrated;
    const explicitPreferredNodeId = candidate.preferredNodeId?.trim() || undefined;
    const pinnedNodeId = explicitPreferredNodeId ?? (existingRemote.pinnedNodeId?.trim() || undefined);
    const effectiveStrictPin = Boolean(explicitPreferredNodeId || candidate.strictNodePin || existingRemote.pinnedNodeId);
    const stickySessionNodeId =
      !effectiveStrictPin && runtime.settlement.isNodeDiskFullCooledDown(existingRemote.nodeId, now)
        ? undefined
        : existingRemote.nodeId;
    const effectivePreferredNodeId = pinnedNodeId ?? stickySessionNodeId;
    return {
      ...hydrated,
      ...(effectivePreferredNodeId ? { preferredNodeId: effectivePreferredNodeId } : {}),
      ...(effectiveStrictPin ? { strictNodePin: true } : {}),
      preferRemoteCas: true,
      ...(!candidate.requiredCapabilities?.length && existingRemote.requiredCapabilities?.length
        ? { requiredCapabilities: [...existingRemote.requiredCapabilities] }
        : {}),
    };
  }

  function applyCandidateExecutionDefaults(
    candidate: RunnableActorCandidate,
    policyDoc: LeafRuntimePolicy | null,
    settings: Record<string, unknown> | null | undefined,
  ): RunnableActorCandidate {
    const rolePolicy = policyDoc
      ? resolveActorRoleModelPolicy(policyDoc, { id: candidate.actorId, kind: candidate.kind }, candidate.role)
      : undefined;
    const effectiveEffort =
      candidate.effort ??
      normalizePolicyEffort(rolePolicy?.effort) ??
      normalizePolicyEffort(settings?.reasoningEffort);
    const effectiveSandboxMode = clampSandboxModeWithRolePolicy(
      candidate.sandboxMode ?? undefined,
      rolePolicy?.sandboxMode,
    );
    if (effectiveEffort === candidate.effort && effectiveSandboxMode === (candidate.sandboxMode ?? undefined)) {
      return candidate;
    }
    return {
      ...candidate,
      ...(effectiveEffort !== undefined ? { effort: effectiveEffort } : {}),
      ...(effectiveSandboxMode !== undefined ? { sandboxMode: effectiveSandboxMode } : {}),
    };
  }

  function queuePendingWorkspaceCleanup(nodeId: string, actorId: string, issueId: string | undefined, reason: string): void {
    let byKey = runtime.pendingWorkspaceCleanups.get(nodeId);
    if (!byKey) {
      byKey = new Map();
      runtime.pendingWorkspaceCleanups.set(nodeId, byKey);
    }
    const wholeActorKey = remoteSessionKey(actorId, undefined);
    if (issueId && byKey.has(wholeActorKey)) return;
    if (!issueId) {
      for (const [k, existing] of [...byKey.entries()]) {
        if (existing.actorId === actorId && existing.issueId !== undefined) {
          byKey.delete(k);
        }
      }
    }
    const key = remoteSessionKey(actorId, issueId);
    setBoundedLru(
      byKey,
      key,
      {
        actorId,
        ...(issueId ? { issueId } : {}),
        reason,
        queuedAt: runtime.now(),
      },
      Math.max(runtime.maxTrackedActors, 1_000),
    );
    runtime.log({
      event: 'gateway.node_turn_dispatcher.workspace_cleanup_deferred',
      ts: runtime.now(),
      nodeId,
      actorId,
      ...(issueId ? { issueId } : {}),
      reason,
    });
  }

  function clearPendingWorkspaceCleanup(nodeId: string, actorId: string, issueId?: string): void {
    const byKey = runtime.pendingWorkspaceCleanups.get(nodeId);
    if (!byKey) return;
    if (issueId) {
      byKey.delete(remoteSessionKey(actorId, issueId));
    } else {
      for (const [k, existing] of [...byKey.entries()]) {
        if (existing.actorId === actorId) byKey.delete(k);
      }
    }
    if (byKey.size === 0) runtime.pendingWorkspaceCleanups.delete(nodeId);
  }

  function clearPendingWorkspaceCleanupOnDispatch(nodeId: string, actorId: string, issueId?: string): void {
    const byKey = runtime.pendingWorkspaceCleanups.get(nodeId);
    if (!byKey) return;
    byKey.delete(remoteSessionKey(actorId, undefined));
    if (issueId) byKey.delete(remoteSessionKey(actorId, issueId));
    if (byKey.size === 0) runtime.pendingWorkspaceCleanups.delete(nodeId);
  }

  function listDeferredCleanupNodesForActor(actorId: string, issueId?: string): Set<string> {
    const deferred = new Set<string>();
    const wholeActorKey = remoteSessionKey(actorId, undefined);
    const issueKey = issueId ? remoteSessionKey(actorId, issueId) : undefined;
    for (const [nodeId, byKey] of runtime.pendingWorkspaceCleanups.entries()) {
      if (byKey.has(wholeActorKey)) {
        deferred.add(nodeId);
        continue;
      }
      if (issueKey) {
        if (byKey.has(issueKey)) deferred.add(nodeId);
      } else {
        for (const entry of byKey.values()) {
          if (entry.actorId === actorId) {
            deferred.add(nodeId);
            break;
          }
        }
      }
    }
    return deferred;
  }

  function deleteSingleRemoteSession(actorId: string, issueId: string): void {
    const k = remoteSessionKey(actorId, issueId);
    runtime.remoteSessions.delete(k);
    const actorKeys = runtime.remoteSessionKeysByActor.get(actorId);
    if (actorKeys) {
      actorKeys.delete(k);
      if (actorKeys.size === 0) runtime.remoteSessionKeysByActor.delete(actorId);
    }
    try { runtime.turnResultStore?.deleteRemoteSession?.(actorId, issueId); } catch { /* ignore */ }
  }

  function pruneRemoteSessionsForCleanup(
    actorId: string,
    issueId: string | undefined,
    deferredNodes: ReadonlySet<string>,
  ): void {
    if (issueId) {
      if (deferredNodes.size > 0) {
        const k = remoteSessionKey(actorId, issueId);
        const existing = runtime.remoteSessions.get(k) ?? runtime.turnResultStore?.getRemoteSession?.(actorId, issueId) ?? null;
        if (existing && deferredNodes.has(existing.nodeId)) return;
      }
      deleteSingleRemoteSession(actorId, issueId);
      return;
    }

    const actorKeys = runtime.remoteSessionKeysByActor.get(actorId);
    if (deferredNodes.size === 0) {
      if (actorKeys) {
        for (const k of actorKeys) runtime.remoteSessions.delete(k);
        runtime.remoteSessionKeysByActor.delete(actorId);
      }
      try { runtime.turnResultStore?.deleteRemoteSession?.(actorId); } catch { /* ignore */ }
      return;
    }

    if (actorKeys) {
      for (const k of [...actorKeys]) {
        const s = runtime.remoteSessions.get(k);
        if (!s || !deferredNodes.has(s.nodeId)) {
          runtime.remoteSessions.delete(k);
          actorKeys.delete(k);
        }
      }
      if (actorKeys.size === 0) runtime.remoteSessionKeysByActor.delete(actorId);
    }
    try {
      for (const s of runtime.turnResultStore?.listRemoteSessions?.(actorId) ?? []) {
        if (!deferredNodes.has(s.nodeId) && s.issueId) {
          runtime.turnResultStore?.deleteRemoteSession?.(actorId, s.issueId);
        }
      }
    } catch { /* ignore */ }
  }

  function flushPendingWorkspaceCleanups(nodeId: string, node?: RegisteredNodeState): number {
    const cleanNodeId = nodeId.trim();
    if (!cleanNodeId) return 0;
    const byKey = runtime.pendingWorkspaceCleanups.get(cleanNodeId);
    if (!byKey || byKey.size === 0) return 0;
    const resolvedNode =
      node ?? runtime.nodeBridge.getNode?.(cleanNodeId) ?? runtime.nodeBridge.listNodes().find((n) => n.nodeId === cleanNodeId);
    if (resolvedNode && resolvedNode.transportMode !== 'remote-cas') {
      runtime.pendingWorkspaceCleanups.delete(cleanNodeId);
      return 0;
    }
    if (typeof runtime.nodeBridge.cleanupWorkspace !== 'function') return 0;
    let flushed = 0;
    for (const [key, entry] of [...byKey.entries()]) {
      const sent = runtime.nodeBridge.cleanupWorkspace(cleanNodeId, {
        actorId: entry.actorId,
        ...(entry.issueId ? { issueId: entry.issueId } : {}),
        reason: entry.reason,
      });
      if (!sent) continue;
      byKey.delete(key);
      flushed += 1;
      const remainingDeferred = listDeferredCleanupNodesForActor(entry.actorId, entry.issueId);
      pruneRemoteSessionsForCleanup(entry.actorId, entry.issueId, remainingDeferred);
      runtime.log({
        event: 'gateway.node_turn_dispatcher.workspace_cleanup_flushed',
        ts: runtime.now(),
        nodeId: cleanNodeId,
        actorId: entry.actorId,
        ...(entry.issueId ? { issueId: entry.issueId } : {}),
        reason: entry.reason,
      });
    }
    if (byKey.size === 0) runtime.pendingWorkspaceCleanups.delete(cleanNodeId);
    return flushed;
  }

  function cleanupActorWorkspace(actorId: string, issueId?: string, reason = 'workspace_cleanup'): boolean {
    const cleanActor = actorId.trim();
    if (!cleanActor) return false;
    const cleanIssue = issueId?.trim() || undefined;
    const targetNodes = new Set<string>();
    const sticky = runtime.stickyNodeByActor.get(cleanActor);
    if (sticky) targetNodes.add(sticky);
    const keys = runtime.remoteSessionKeysByActor.get(cleanActor);
    if (keys) {
      for (const k of keys) {
        const s = runtime.remoteSessions.get(k);
        if (s && (!cleanIssue || s.issueId === cleanIssue)) targetNodes.add(s.nodeId);
      }
    }
    try {
      for (const s of runtime.turnResultStore?.listRemoteSessions?.(cleanActor) ?? []) {
        if (!cleanIssue || s.issueId === cleanIssue) targetNodes.add(s.nodeId);
      }
    } catch { /* best-effort */ }

    let sent = false;
    const deferredNodes = new Set<string>();
    if (typeof runtime.nodeBridge.cleanupWorkspace === 'function') {
      for (const nodeId of targetNodes) {
        const node = runtime.nodeBridge.getNode?.(nodeId) ?? runtime.nodeBridge.listNodes().find((n) => n.nodeId === nodeId);
        if (node && node.transportMode !== 'remote-cas') continue;
        if (runtime.nodeBridge.cleanupWorkspace(nodeId, { actorId: cleanActor, ...(cleanIssue ? { issueId: cleanIssue } : {}), reason })) {
          sent = true;
          clearPendingWorkspaceCleanup(nodeId, cleanActor, cleanIssue);
        } else {
          deferredNodes.add(nodeId);
          queuePendingWorkspaceCleanup(nodeId, cleanActor, cleanIssue, reason);
        }
      }
    }
    for (const nodeId of listDeferredCleanupNodesForActor(cleanActor, cleanIssue)) {
      deferredNodes.add(nodeId);
    }
    pruneRemoteSessionsForCleanup(cleanActor, cleanIssue, deferredNodes);
    return sent;
  }

  function forgetActor(actorId: string): void {
    runtime.dispatch.cancelPreparation(actorId);
    runtime.placementGrace.delete(actorId);
    cleanupActorWorkspace(actorId, undefined, 'actor_terminal');
    runtime.stickyNodeByActor.delete(actorId);
    runtime.actorBackoff.delete(actorId);
    runtime.busyUntil.delete(actorId);
    runtime.lastOkSeqByActor.delete(actorId);
    runtime.budgetBlockedNotified.delete(actorId);
    for (const [wtKey, waiters] of runtime.blockedActorsByWorktree.entries()) {
      waiters.delete(actorId);
      if (waiters.size === 0) runtime.blockedActorsByWorktree.delete(wtKey);
    }
  }

  return {
    cleanupActorWorkspace, forgetActor, flushPendingWorkspaceCleanups, recordRemoteSessionTurnComplete,
    invalidateRemoteSessionDriverId, invalidateRemoteSessionGitSync, invalidateNodeRepoSyncedCommits,
    remoteSessionForCandidate, applyCandidateExecutionDefaults, hydrateRemoteCandidate, resolveRemoteSession,
    getNodeRepoSyncedCommits, clearPendingWorkspaceCleanupOnDispatch,
  };
}

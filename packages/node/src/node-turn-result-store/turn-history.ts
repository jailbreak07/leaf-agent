import type {
  NodeTurnResultRecord,
  PersistedDispatchedTurnMeta,
  RemoteWorkerSessionState,
} from '../node-turn-routing.ts';
import {
  ACTOR_KV_PREFIX,
  DISPATCHED_KV_PREFIX,
  encodeRemoteSessionKvKey,
  isValidPersistedDispatchedTurn,
  isValidPersistedRemoteSession,
  MAX_PERSISTED_TURNS_PER_ACTOR,
  type NodeTurnKvAccess,
  readIdList,
  readPersistedTurnResult,
  RECENT_ACTORS_KEY,
  REMOTE_SESSION_KV_PREFIX,
} from './contracts.ts';
import type { ExternalUndoBlobStore } from './undo-blobs.ts';

export interface TurnHistoryStoreConfig {
  readonly kv: NodeTurnKvAccess;
  readonly undoBlobs: ExternalUndoBlobStore;
  readonly cap: number;
  readonly actorCap: number;
  readonly maxEntryAgeMs: number;
  readonly terminalActorGraceMs: number;
  readonly sweepIntervalWrites: number;
  readonly isTerminalActor?: (actorId: string) => boolean;
  readonly now: () => number;
}

export class TurnHistoryStore {
  private readonly kv: NodeTurnKvAccess;
  private readonly undoBlobs: ExternalUndoBlobStore;
  private readonly cap: number;
  private readonly actorCap: number;
  private readonly maxEntryAgeMs: number;
  private readonly terminalActorGraceMs: number;
  private readonly sweepIntervalWrites: number;
  private readonly isTerminalActor?: (actorId: string) => boolean;
  private readonly now: () => number;
  private writesSinceSweep = 0;

  constructor(config: TurnHistoryStoreConfig) {
    this.kv = config.kv;
    this.undoBlobs = config.undoBlobs;
    this.cap = config.cap;
    this.actorCap = config.actorCap;
    this.maxEntryAgeMs = config.maxEntryAgeMs;
    this.terminalActorGraceMs = config.terminalActorGraceMs;
    this.sweepIntervalWrites = config.sweepIntervalWrites;
    this.isTerminalActor = config.isTerminalActor;
    this.now = config.now;
  }

  sweep(): void {
    if (this.kv.isClosed()) return;
    const nowMs = this.now();
    const cutoffMs = this.maxEntryAgeMs > 0 ? nowMs - this.maxEntryAgeMs : null;

    const rawRecent = readIdList(this.kv, 'recent');
    const keptRecent: string[] = [];
    const seenRecent = new Set<string>();
    let recentChanged = false;
    for (const id of rawRecent) {
      if (seenRecent.has(id)) {
        recentChanged = true;
        continue;
      }
      seenRecent.add(id);
      const rec = readPersistedTurnResult(this.kv, id);
      if (!rec) {
        recentChanged = true;
        continue;
      }
      if (keptRecent.length >= this.cap || (cutoffMs !== null && rec.completedAt < cutoffMs)) {
        this.kv.deleteRawKey(`turn:${id}`);
        recentChanged = true;
        continue;
      }
      keptRecent.push(id);
    }
    if (recentChanged) {
      this.kv.setRawKey('recent', keptRecent, nowMs);
    }

    const liveTurnSet = new Set(keptRecent);
    const isLiveTurn = (id: string): boolean => {
      if (liveTurnSet.has(id)) return true;
      const rec = readPersistedTurnResult(this.kv, id);
      if (!rec) return false;
      if (cutoffMs !== null && rec.completedAt < cutoffMs) {
        this.kv.deleteRawKey(`turn:${id}`);
        return false;
      }
      return true;
    };

    const actorRows = this.kv.listKeysByPrefix(ACTOR_KV_PREFIX);
    const keptActors: string[] = [];
    for (const row of actorRows) {
      const actorId = row.key.slice(ACTOR_KV_PREFIX.length);
      const turnIds = readIdList(this.kv, row.key);
      const surviving = turnIds.filter(isLiveTurn).slice(0, MAX_PERSISTED_TURNS_PER_ACTOR);
      const terminalExpired =
        Boolean(actorId) &&
        typeof this.isTerminalActor === 'function' &&
        nowMs - row.updatedAt >= this.terminalActorGraceMs &&
        this.isTerminalActor(actorId);
      if (surviving.length === 0 || terminalExpired || keptActors.length >= this.actorCap) {
        this.kv.deleteRawKey(row.key);
        continue;
      }
      keptActors.push(actorId);
      if (surviving.length !== turnIds.length) {
        this.kv.setRawKey(row.key, surviving, row.updatedAt || nowMs);
      }
    }
    if (actorRows.length > 0 || readIdList(this.kv, RECENT_ACTORS_KEY).length > 0) {
      this.kv.setRawKey(RECENT_ACTORS_KEY, keptActors, nowMs);
    }

    const dispatchedRows = this.kv.listKeysByPrefix(DISPATCHED_KV_PREFIX);
    let keptDispatched = 0;
    for (const row of dispatchedRows) {
      const meta = this.kv.getRawKey<unknown>(row.key);
      if (
        !isValidPersistedDispatchedTurn(meta) ||
        (cutoffMs !== null && meta.dispatchedAt < cutoffMs) ||
        keptDispatched >= this.cap
      ) {
        this.kv.deleteRawKey(row.key);
        continue;
      }
      keptDispatched += 1;
    }

    const sessionRows = this.kv.listKeysByPrefix(REMOTE_SESSION_KV_PREFIX);
    let keptSessions = 0;
    for (const row of sessionRows) {
      const state = this.kv.getRawKey<unknown>(row.key);
      const terminalExpired =
        isValidPersistedRemoteSession(state) &&
        typeof this.isTerminalActor === 'function' &&
        nowMs - state.updatedAt >= this.terminalActorGraceMs &&
        this.isTerminalActor(state.actorId);
      if (
        !isValidPersistedRemoteSession(state) ||
        (cutoffMs !== null && state.updatedAt < cutoffMs) ||
        terminalExpired ||
        keptSessions >= this.actorCap
      ) {
        this.kv.deleteRawKey(row.key);
        continue;
      }
      keptSessions += 1;
    }

    this.undoBlobs.pruneExternalUndoBlobs(undefined, true);
  }

  get(turnId: string): NodeTurnResultRecord | null {
    return readPersistedTurnResult(this.kv, turnId);
  }

  set(turnId: string, record: NodeTurnResultRecord): void {
    if (this.kv.isClosed()) return;
    const clean = turnId.trim();
    if (!clean) return;
    const nowMs = this.now();
    const currentActorId = record.actorId?.trim() || '';
    // Keep outstanding deliveries independent of the bounded result history.
    if (
      record.transportMode === 'remote-cas' &&
      record.outcome === 'ok' &&
      currentActorId &&
      record.inboxSeqs?.length
    ) {
      this.kv.setRawKey('drain:' + clean, record, nowMs);
    }
    this.kv.setRawKey(`turn:${clean}`, record, nowMs);
    const recent = [clean, ...readIdList(this.kv, 'recent').filter((id) => id !== clean)];
    const evictedByActor = new Map<string, Set<string>>();
    if (recent.length > this.cap) {
      for (const evicted of recent.splice(this.cap)) {
        const evictedRec = readPersistedTurnResult(this.kv, evicted);
        const evictedActorId = evictedRec?.actorId?.trim();
        if (evictedActorId) {
          let set = evictedByActor.get(evictedActorId);
          if (!set) evictedByActor.set(evictedActorId, (set = new Set()));
          set.add(evicted);
        }
        this.kv.deleteRawKey(`turn:${evicted}`);
      }
    }
    this.kv.setRawKey('recent', recent, nowMs);
    const recentSet = new Set(recent);
    let recentActors = readIdList(this.kv, RECENT_ACTORS_KEY);
    let recentActorsChanged = false;

    if (evictedByActor.size > 0) {
      for (const [evictedActorId, evictedTurnSet] of evictedByActor) {
        if (evictedActorId === currentActorId) continue;
        const actorKey = `${ACTOR_KV_PREFIX}${evictedActorId}`;
        const remaining = readIdList(this.kv, actorKey).filter(
          (id) => !evictedTurnSet.has(id) && recentSet.has(id),
        );
        if (remaining.length === 0) {
          this.kv.deleteRawKey(actorKey);
          const nextActors = recentActors.filter((id) => id !== evictedActorId);
          if (nextActors.length !== recentActors.length) {
            recentActors = nextActors;
            recentActorsChanged = true;
          }
        } else {
          const latestRemainingAt = readPersistedTurnResult(this.kv, remaining[0]!)?.completedAt ?? nowMs;
          this.kv.setRawKey(actorKey, remaining, latestRemainingAt);
        }
      }
    }

    if (currentActorId) {
      const actorKey = `${ACTOR_KV_PREFIX}${currentActorId}`;
      const actorIds = [
        clean,
        ...readIdList(this.kv, actorKey).filter((id) => id !== clean && recentSet.has(id)),
      ].slice(0, MAX_PERSISTED_TURNS_PER_ACTOR);
      this.kv.setRawKey(actorKey, actorIds, nowMs);
      recentActors = [currentActorId, ...recentActors.filter((id) => id !== currentActorId)];
      if (recentActors.length > this.actorCap) {
        for (const evictedActorId of recentActors.splice(this.actorCap)) {
          this.kv.deleteRawKey(`${ACTOR_KV_PREFIX}${evictedActorId}`);
        }
      }
      recentActorsChanged = true;
    }

    if (recentActorsChanged) {
      this.kv.setRawKey(RECENT_ACTORS_KEY, recentActors, nowMs);
    }

    this.writesSinceSweep += 1;
    if (this.writesSinceSweep >= this.sweepIntervalWrites) {
      this.writesSinceSweep = 0;
      this.sweep();
    }
  }

  list(opts?: { actorId?: string; limit?: number }): NodeTurnResultRecord[] {
    const limit = Math.max(1, Math.min(500, Math.floor(opts?.limit ?? 50)));
    const actorId = opts?.actorId?.trim() || '';
    const key = actorId ? `${ACTOR_KV_PREFIX}${actorId}` : 'recent';
    const ids = readIdList(this.kv, key);
    const out: NodeTurnResultRecord[] = [];
    for (const id of ids) {
      if (out.length >= limit) break;
      const rec = readPersistedTurnResult(this.kv, id);
      if (rec) out.push(rec);
    }
    if (actorId && ids.length > 0 && out.length === 0) {
      this.kv.deleteRawKey(key);
    }
    return out;
  }

  saveDispatchedTurn(meta: PersistedDispatchedTurnMeta): void {
    if (this.kv.isClosed()) return;
    const cleanTurnId = meta.turnId.trim();
    const cleanActorId = meta.actorId.trim();
    if (!cleanTurnId || !cleanActorId) return;
    const cleanSeqs = Array.isArray(meta.inboxSeqs)
      ? [
          ...new Set(
            meta.inboxSeqs.filter((s) => Number.isFinite(s) && s > 0).map((s) => Math.trunc(s)),
          ),
        ].sort((a, b) => a - b)
      : undefined;
    const cleanOldest =
      meta.oldestInboxSeq !== null && Number.isFinite(meta.oldestInboxSeq) && meta.oldestInboxSeq > 0
        ? Math.trunc(meta.oldestInboxSeq)
        : (cleanSeqs?.[0] ?? null);
    const record: PersistedDispatchedTurnMeta = {
      turnId: cleanTurnId,
      actorId: cleanActorId,
      ...(meta.cliId?.trim() ? { cliId: meta.cliId.trim() } : {}),
      ...(meta.issueId?.trim() ? { issueId: meta.issueId.trim() } : {}),
      ...(meta.workspaceBinding ? { workspaceBinding: meta.workspaceBinding } : {}),
      ...(meta.deliverablesBinding ? { deliverablesBinding: meta.deliverablesBinding } : {}),
      ...(meta.blobRefs?.length ? { blobRefs: [...meta.blobRefs] } : {}),
      ...(meta.inputManifestSha256?.trim() ? { inputManifestSha256: meta.inputManifestSha256.trim() } : {}),
      ...(meta.nodeId?.trim() ? { nodeId: meta.nodeId.trim() } : {}),
      ...(typeof meta.leaseEpoch === 'number' && Number.isInteger(meta.leaseEpoch) && meta.leaseEpoch > 0
        ? { leaseEpoch: meta.leaseEpoch }
        : {}),
      ...(typeof meta.kernelTurnLeaseEpoch === 'number' &&
      Number.isInteger(meta.kernelTurnLeaseEpoch) &&
      meta.kernelTurnLeaseEpoch > 0
        ? { kernelTurnLeaseEpoch: meta.kernelTurnLeaseEpoch }
        : {}),
      ...(meta.transportMode ? { transportMode: meta.transportMode } : {}),
      oldestInboxSeq: cleanOldest,
      ...(cleanSeqs && cleanSeqs.length > 0 ? { inboxSeqs: cleanSeqs } : {}),
      ...(meta.remotePrompt ? { remotePrompt: meta.remotePrompt } : {}),
      ...(meta.requiredCapabilities?.length ? { requiredCapabilities: [...meta.requiredCapabilities] } : {}),
      ...(meta.sandboxMode ? { sandboxMode: meta.sandboxMode } : {}),
      dispatchedAt: Number.isFinite(meta.dispatchedAt) ? Math.floor(meta.dispatchedAt) : this.now(),
    };
    this.kv.setRawKey(`${DISPATCHED_KV_PREFIX}${cleanTurnId}`, record, this.now());
  }

  getDispatchedTurn(turnId: string): PersistedDispatchedTurnMeta | null {
    if (this.kv.isClosed()) return null;
    const cleanTurnId = turnId.trim();
    if (!cleanTurnId) return null;
    const raw = this.kv.getRawKey<unknown>(`${DISPATCHED_KV_PREFIX}${cleanTurnId}`);
    return isValidPersistedDispatchedTurn(raw) ? raw : null;
  }

  deleteDispatchedTurn(turnId: string): void {
    if (this.kv.isClosed()) return;
    const cleanTurnId = turnId.trim();
    if (!cleanTurnId) return;
    this.kv.deleteRawKey(`${DISPATCHED_KV_PREFIX}${cleanTurnId}`);
  }

  saveRemoteSession(state: RemoteWorkerSessionState): void {
    if (this.kv.isClosed()) return;
    const cleanActorId = state.actorId.trim();
    if (!cleanActorId || !state.nodeId.trim()) return;
    const key = encodeRemoteSessionKvKey(cleanActorId, state.issueId);
    this.kv.setRawKey(key, state, state.updatedAt || this.now());
  }

  getRemoteSession(actorId: string, issueId?: string): RemoteWorkerSessionState | null {
    if (this.kv.isClosed()) return null;
    const cleanActorId = actorId.trim();
    if (!cleanActorId) return null;
    const raw = this.kv.getRawKey<unknown>(encodeRemoteSessionKvKey(cleanActorId, issueId));
    return isValidPersistedRemoteSession(raw) ? raw : null;
  }

  listRemoteSessions(actorId: string): RemoteWorkerSessionState[] {
    if (this.kv.isClosed()) return [];
    const cleanActorId = actorId.trim();
    if (!cleanActorId) return [];
    const prefix = `${REMOTE_SESSION_KV_PREFIX}${encodeURIComponent(cleanActorId)}:`;
    const out: RemoteWorkerSessionState[] = [];
    for (const row of this.kv.listKeysByPrefix(prefix)) {
      const raw = this.kv.getRawKey<unknown>(row.key);
      if (isValidPersistedRemoteSession(raw)) out.push(raw);
    }
    return out;
  }

  deleteRemoteSession(actorId: string, issueId?: string): void {
    if (this.kv.isClosed()) return;
    const cleanActorId = actorId.trim();
    if (!cleanActorId) return;
    if (issueId?.trim()) {
      this.kv.deleteRawKey(encodeRemoteSessionKvKey(cleanActorId, issueId));
      return;
    }
    const prefix = `${REMOTE_SESSION_KV_PREFIX}${encodeURIComponent(cleanActorId)}:`;
    for (const row of this.kv.listKeysByPrefix(prefix)) {
      this.kv.deleteRawKey(row.key);
    }
  }
}

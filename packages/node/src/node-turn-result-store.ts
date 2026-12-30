import path from 'node:path';
import {
  DEFAULT_NODE_TURN_WAL_CHECKPOINT_INTERVAL_MS,
  DEFAULT_NODE_TURN_WAL_TRUNCATE_THRESHOLD_BYTES,
  openNodeTurnResultsRwStore,
  resolveNodeTurnResultsDbPath,
  type NodeTurnResultsRwStore,
  type NodeTurnWalCheckpointMode,
  type NodeTurnWalCheckpointResult,
} from '../../store/src/index.ts';
import type {
  NodeTurnResultRecord,
  NodeTurnResultStore,
  PendingHostUndo,
  PersistedDispatchedTurnMeta,
  RemoteWorkerSessionState,
} from './node-turn-routing.ts';
import type { RestoreLink } from './remote-cas-workspace.ts';
import {
  ACTOR_KV_PREFIX,
  DEFAULT_INLINE_UNDO_MAX_BYTES,
  DEFAULT_MAX_PERSISTED_TURN_RESULT_ACTORS,
  DEFAULT_MAX_PERSISTED_TURN_RESULT_AGE_MS,
  DEFAULT_MAX_PERSISTED_TURN_RESULTS,
  DEFAULT_TERMINAL_ACTOR_GRACE_MS,
  DEFAULT_TURN_RESULT_SWEEP_INTERVAL_WRITES,
  DEFAULT_UNDO_BLOB_ORPHAN_GRACE_MS,
  DISPATCHED_KV_PREFIX,
  type NodeTurnResultStoreOptions,
  RECENT_ACTORS_KEY,
  REMOTE_SESSION_KV_PREFIX,
  resolveNodeTurnUndoBlobsDir,
} from './node-turn-result-store/contracts.ts';
import { HostUndoJournalStore } from './node-turn-result-store/host-undo-journal.ts';
import { TurnHistoryStore } from './node-turn-result-store/turn-history.ts';
import { ExternalUndoBlobStore } from './node-turn-result-store/undo-blobs.ts';

export {
  DEFAULT_INLINE_UNDO_MAX_BYTES,
  DEFAULT_NODE_TURN_WAL_CHECKPOINT_INTERVAL_MS,
  DEFAULT_NODE_TURN_WAL_TRUNCATE_THRESHOLD_BYTES,
  resolveNodeTurnResultsDbPath,
  resolveNodeTurnUndoBlobsDir,
  type NodeTurnResultStoreOptions,
  type NodeTurnWalCheckpointResult,
};

export class NodeTurnResultStoreDb implements NodeTurnResultStore {
  readonly dbPath: string;
  readonly undoBlobDir: string | null;

  private readonly kv: NodeTurnResultsRwStore;
  private readonly now: () => number;
  private readonly undoBlobs: ExternalUndoBlobStore;
  private readonly undoJournal: HostUndoJournalStore;
  private readonly history: TurnHistoryStore;
  private walCheckpointTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    dbPath?: string | null,
    maxEntriesOrOpts: number | NodeTurnResultStoreOptions = DEFAULT_MAX_PERSISTED_TURN_RESULTS,
  ) {
    const opts: NodeTurnResultStoreOptions =
      typeof maxEntriesOrOpts === 'number' ? { maxEntries: maxEntriesOrOpts } : maxEntriesOrOpts;

    this.kv = openNodeTurnResultsRwStore(dbPath, {
      walTruncateThresholdBytes: opts.walTruncateThresholdBytes,
    });
    this.dbPath = this.kv.dbPath;

    this.undoBlobDir =
      opts.undoBlobDir !== undefined
        ? opts.undoBlobDir?.trim()
          ? path.resolve(opts.undoBlobDir.trim())
          : null
        : resolveNodeTurnUndoBlobsDir(this.dbPath);

    const cap = Math.max(16, Math.floor(opts.maxEntries ?? DEFAULT_MAX_PERSISTED_TURN_RESULTS));
    const actorCap = Math.min(
      cap,
      Math.max(4, Math.floor(opts.maxActors ?? DEFAULT_MAX_PERSISTED_TURN_RESULT_ACTORS)),
    );
    const maxEntryAgeMs =
      opts.maxEntryAgeMs !== undefined
        ? Math.max(0, Math.floor(opts.maxEntryAgeMs))
        : DEFAULT_MAX_PERSISTED_TURN_RESULT_AGE_MS;
    const terminalActorGraceMs =
      opts.terminalActorGraceMs !== undefined
        ? Math.max(0, Math.floor(opts.terminalActorGraceMs))
        : DEFAULT_TERMINAL_ACTOR_GRACE_MS;
    const sweepIntervalWrites = Math.max(
      1,
      Math.floor(opts.sweepIntervalWrites ?? DEFAULT_TURN_RESULT_SWEEP_INTERVAL_WRITES),
    );
    const inlineUndoMaxBytes =
      opts.inlineUndoMaxBytes !== undefined
        ? Math.max(0, Math.floor(opts.inlineUndoMaxBytes))
        : DEFAULT_INLINE_UNDO_MAX_BYTES;
    const undoBlobOrphanGraceMs =
      opts.undoBlobOrphanGraceMs !== undefined
        ? Math.max(0, Math.floor(opts.undoBlobOrphanGraceMs))
        : DEFAULT_UNDO_BLOB_ORPHAN_GRACE_MS;
    this.now = opts.now ?? Date.now;

    this.undoBlobs = new ExternalUndoBlobStore({
      kv: this,
      undoBlobDir: this.undoBlobDir,
      inlineUndoMaxBytes,
      undoBlobOrphanGraceMs,
      now: this.now,
    });
    this.undoJournal = new HostUndoJournalStore({
      kv: this,
      undoBlobs: this.undoBlobs,
      now: this.now,
    });
    this.history = new TurnHistoryStore({
      kv: this,
      undoBlobs: this.undoBlobs,
      cap,
      actorCap,
      maxEntryAgeMs,
      terminalActorGraceMs,
      sweepIntervalWrites,
      isTerminalActor: opts.isTerminalActor,
      now: this.now,
    });

    // Reclaim orphaned or expired buckets on startup.
    try {
      this.sweep();
    } catch (err) {
      this.kv.close();
      throw err;
    }

    if (this.dbPath !== ':memory:') {
      const rawInterval = opts.walCheckpointIntervalMs;
      const intervalMs =
        typeof rawInterval === 'number' && Number.isFinite(rawInterval) && rawInterval >= 0
          ? Math.floor(rawInterval)
          : DEFAULT_NODE_TURN_WAL_CHECKPOINT_INTERVAL_MS;
      if (intervalMs > 0) {
        this.walCheckpointTimer = setInterval(() => {
          try {
            this.checkpointWal('PASSIVE');
          } catch {
            // Best-effort periodic checkpoint; never crash the gateway on transient busy/IO errors.
          }
        }, intervalMs);
        this.walCheckpointTimer.unref();
      }
    }
  }

  getRawKey<T = unknown>(key: string): T | null {
    return this.kv.getKvJson<T>(key);
  }

  setRawKey(key: string, value: unknown, updatedAt?: number): void {
    this.kv.setKvJson(key, value, updatedAt ?? this.now());
  }

  deleteRawKey(key: string): void {
    this.kv.deleteKv(key);
  }

  listKeysByPrefix(prefix: string, limit = 10_000): Array<{ key: string; updatedAt: number }> {
    return this.kv.listKeysByPrefix(prefix, limit);
  }

  sweep(): void {
    this.history.sweep();
  }

  queueFailure(record: NodeTurnResultRecord): void {
    this.undoJournal.queueFailure(record);
  }

  pendingDrains(): NodeTurnResultRecord[] {
    return this.undoJournal.pendingDrains();
  }

  saveHostUndo(
    turnId: string,
    undo: PendingHostUndo | null,
    restore?: { target: 'workspace' | 'deliverables'; link: RestoreLink },
  ): void {
    this.undoJournal.saveHostUndo(turnId, undo, restore);
  }

  getHostUndo(turnId: string): PendingHostUndo | null {
    return this.undoJournal.getHostUndo(turnId);
  }

  listReferencedHostUndoBlobs(): Set<string> {
    return this.undoJournal.listReferencedHostUndoBlobs();
  }

  quarantineDrain(record: NodeTurnResultRecord, preserveUndo?: boolean): void {
    this.undoJournal.quarantineDrain(record, preserveUndo);
  }

  finishDrain(turnId: string): void {
    this.undoJournal.finishDrain(turnId);
  }

  get(turnId: string): NodeTurnResultRecord | null {
    return this.history.get(turnId);
  }

  set(turnId: string, record: NodeTurnResultRecord): void {
    this.history.set(turnId, record);
  }

  list(opts?: { actorId?: string; limit?: number }): NodeTurnResultRecord[] {
    return this.history.list(opts);
  }

  saveDispatchedTurn(meta: PersistedDispatchedTurnMeta): void {
    this.history.saveDispatchedTurn(meta);
  }

  getDispatchedTurn(turnId: string): PersistedDispatchedTurnMeta | null {
    return this.history.getDispatchedTurn(turnId);
  }

  deleteDispatchedTurn(turnId: string): void {
    this.history.deleteDispatchedTurn(turnId);
  }

  saveRemoteSession(state: RemoteWorkerSessionState): void {
    this.history.saveRemoteSession(state);
  }

  getRemoteSession(actorId: string, issueId?: string): RemoteWorkerSessionState | null {
    return this.history.getRemoteSession(actorId, issueId);
  }

  listRemoteSessions(actorId: string): RemoteWorkerSessionState[] {
    return this.history.listRemoteSessions(actorId);
  }

  deleteRemoteSession(actorId: string, issueId?: string): void {
    this.history.deleteRemoteSession(actorId, issueId);
  }

  /**
   * Purge workspace-epoch-bound turn history, dispatched leases, and remote CLI sessions
   * while preserving quarantined host-undo journals for manual/diagnostic safety.
   */
  onWorkspaceEpochChange(_dbEpoch?: string): void {
    if (this.kv.isClosed()) return;
    this.kv.withImmediateTx(() => {
      for (const prefix of ['turn:', ACTOR_KV_PREFIX, DISPATCHED_KV_PREFIX, REMOTE_SESSION_KV_PREFIX]) {
        this.kv.deleteKeysByPrefix(prefix);
      }
      this.kv.deleteKv('recent');
      this.kv.deleteKv(RECENT_ACTORS_KEY);
    });
  }

  checkpointWal(mode: NodeTurnWalCheckpointMode = 'PASSIVE'): NodeTurnWalCheckpointResult | null {
    return this.kv.checkpointWal(mode);
  }

  isClosed(): boolean {
    return this.kv.isClosed();
  }

  close(): void {
    if (this.kv.isClosed()) return;
    if (this.walCheckpointTimer) {
      clearInterval(this.walCheckpointTimer);
      this.walCheckpointTimer = null;
    }
    this.kv.close();
  }
}

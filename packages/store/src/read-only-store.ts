// ReadOnlyLocalStore: zero-IPC synchronous read layer for independent leaf-runner OS processes.
// Opens real kernel state.db with node:sqlite { readOnly: true } and reads traces/ zstd CAS locally.
// Expired or GC'd toolN traces silently return EXPIRED_TOOL_PLACEHOLDER with zero errors and zero warnings.

import type { DatabaseSync } from 'node:sqlite';
import {
  EXPIRED_TOOL_PLACEHOLDER,
  traceFilePath,
  type ReadBodyResult,
} from './cas-ro.ts';
import { openReadOnlyDb } from './db.ts';
import {
  DEFAULT_PINNED_NOTE_LIMIT,
  type PinnedScopeFilterOptions,
} from './pinned-notes.ts';
import { ReadOnlyEntitiesReader } from './read-only-store/entities-and-snapshots.ts';
import {
  DEFAULT_SOON_WAKEUP_MS,
  ReadOnlyInboxReader,
  type ReadOnlyStoreMetrics,
} from './read-only-store/inbox-candidates.ts';
import {
  DEFAULT_CAS_CACHE_MAX_BYTES,
  DEFAULT_CAS_CACHE_MAX_ENTRIES,
  ReadOnlyMessagesAndCasReader,
} from './read-only-store/messages-and-cas.ts';
import type {
  ActorContextSnapshot,
  ActorRecord,
  InboxRecord,
  IssueRecord,
  ListRecentMessagesOptions,
  MemoryRecord,
  MessageMetaRecord,
  ReadOnlyLocalStoreOptions,
  ReadOnlyStoreStats,
  TraceIndexRecord,
  ViewEntryRecord,
} from './types.ts';

export { EXPIRED_TOOL_PLACEHOLDER, traceFilePath, type ReadBodyResult };
export { DEFAULT_SOON_WAKEUP_MS };
export { DEFAULT_CAS_CACHE_MAX_BYTES, DEFAULT_CAS_CACHE_MAX_ENTRIES };
export type {
  ActorContextSnapshot,
  ActorRecord,
  ActorSummaryRecord,
  InboxRecord,
  IssueRecord,
  ListRecentMessagesOptions,
  MemoryRecord,
  MessageMetaRecord,
  ReadOnlyLocalStoreOptions,
  ReadOnlyStoreStats,
  TraceIndexRecord,
  ViewEntryRecord,
} from './types.ts';

export class ReadOnlyLocalStore {
  readonly dbPath: string;
  readonly tracesDir: string;
  readonly db: DatabaseSync;
  private readonly now: () => number;
  private readonly metrics: ReadOnlyStoreMetrics = {
    sqliteReads: 0,
    casReads: 0,
    casHits: 0,
    expiredPlaceholders: 0,
  };
  private readonly inboxReader: ReadOnlyInboxReader;
  private readonly messagesCasReader: ReadOnlyMessagesAndCasReader;
  private readonly entitiesReader: ReadOnlyEntitiesReader;
  private closed = false;

  constructor(options: ReadOnlyLocalStoreOptions) {
    this.dbPath = options.dbPath;
    this.tracesDir = options.tracesDir;
    this.now = options.now ?? (() => Date.now());
    this.db = openReadOnlyDb(options.dbPath, {
      busyTimeoutMs: options.busyTimeoutMs,
    });

    this.inboxReader = new ReadOnlyInboxReader(this.db, this.now, this.metrics);
    this.messagesCasReader = new ReadOnlyMessagesAndCasReader({
      db: this.db,
      tracesDir: this.tracesDir,
      now: this.now,
      metrics: this.metrics,
      casCacheMaxEntries: options.casCacheMaxEntries,
      casCacheMaxBytes: options.casCacheMaxBytes,
    });
    this.entitiesReader = new ReadOnlyEntitiesReader(this.db, this.metrics, (actorId) =>
      this.messagesCasReader.queryLatestCompactIdRaw(actorId),
    );
  }

  readonly actors = {
    get: (actorId: string): ActorRecord | undefined => this.entitiesReader.getActor(actorId),
    isIdleArchive: (actorId: string): boolean => this.entitiesReader.isIdleArchive(actorId),
  };

  readonly memories = {
    listByScopes: (
      scopes: readonly string[],
      limit = DEFAULT_PINNED_NOTE_LIMIT,
      opts?: PinnedScopeFilterOptions,
    ): MemoryRecord[] => this.entitiesReader.listMemoriesByScopes(scopes, limit, opts),
  };

  readonly inbox = {
    peek: (actorId: string, limit = 64): InboxRecord[] => this.inboxReader.peek(actorId, limit),
    hasWaking: (actorId: string): boolean => this.inboxReader.hasWaking(actorId),
    peekWaking: (actorId: string, limit = 64): InboxRecord[] => this.inboxReader.peekWaking(actorId, limit),
    getBySeqs: (actorId: string, seqs: readonly number[], opts?: { includeDrained?: boolean }): InboxRecord[] =>
      this.inboxReader.getBySeqs(actorId, seqs, opts?.includeDrained),
    latestSeq: (): number => this.inboxReader.latestSeq(),
    userPostDedup: (sender: string, key: string, kind: string, refId?: string | null) =>
      this.inboxReader.userPostDedup(sender, key, kind, refId),
    isCloseNotification: (row: InboxRecord): boolean => this.inboxReader.isCloseNotification(row),
    takenDuringTurn: (actorId: string, turnId: string, leaseEpoch: number, startedAt: number) =>
      this.inboxReader.takenDuringTurn(actorId, turnId, leaseEpoch, startedAt),
    conversationStops: (actorId: string, seqs: readonly number[]) =>
      this.inboxReader.conversationStops(actorId, seqs),
    retryReplyStates: (actorId: string, seqs: readonly number[]) =>
      this.inboxReader.retryReplyStates(actorId, seqs),
    sentSince: (senderId: string, sinceMs: number, afterSeq = 0): InboxRecord[] =>
      this.inboxReader.listSentSince(senderId, sinceMs, afterSeq),
  };

  readonly messages = {
    prefetch: (ids: ReadonlySet<string>): void => this.messagesCasReader.prefetchMessages(ids),
    get: (id: string): MessageMetaRecord | undefined => this.messagesCasReader.getMessage(id),
    listByActor: (actorId: string): MessageMetaRecord[] => this.messagesCasReader.listMessagesByActor(actorId),
    listRecentByActor: (
      actorId: string,
      opts?: ListRecentMessagesOptions,
    ): MessageMetaRecord[] => this.messagesCasReader.listRecentByActor(actorId, opts),
    findLatestCompactId: (actorId: string): string | null => this.messagesCasReader.findLatestCompactId(actorId),
    readBody: (id: string): ReadBodyResult => this.messagesCasReader.readMessageOrTraceBody(id),
  };

  readonly traces = {
    get: (id: string): TraceIndexRecord | undefined => this.messagesCasReader.getTrace(id),
    readBody: (id: string): ReadBodyResult => this.messagesCasReader.readTraceBody(id),
    readBlob: (sha256: string, codec = 'zstd'): Buffer | undefined => this.messagesCasReader.readBlob(sha256, codec),
    readBlobText: (sha256: string, codec = 'zstd'): string | undefined =>
      this.messagesCasReader.readBlobText(sha256, codec),
  };

  readonly view = {
    entries: (actorId: string, activeOnly = true): ViewEntryRecord[] =>
      this.entitiesReader.getViewEntries(actorId, activeOnly),
  };

  readonly issues = {
    get: (id: string): IssueRecord | undefined => this.entitiesReader.getIssue(id),
    listBlockedBy: (id: string): string[] => this.entitiesReader.listIssueBlockers(id),
    listChildren: (parentId: string): IssueRecord[] => this.entitiesReader.listIssueChildren(parentId),
  };

  withReadBatch<T>(fn: () => T): T {
    return this.messagesCasReader.withReadBatch(fn);
  }

  /**
   * Run `fn` inside a single SQLite MVCC read transaction (`BEGIN` ... `COMMIT`) AND
   * read-batch cache so context hydration (`view_entries`, `messages_meta`, `inbox`) and
   * `readActorContextSnapshot()` observe the exact same point-in-time WAL snapshot.
   */
  withReadSnapshot<T>(fn: () => T): T {
    if (this.db.isTransaction) {
      return this.withReadBatch(fn);
    }
    this.db.exec('BEGIN');
    try {
      const result = this.withReadBatch(fn);
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore rollback error
      }
      throw err;
    }
  }

  lastSyncSeq(): number {
    return this.entitiesReader.lastSyncSeq();
  }

  actorLatestSyncSeq(actorId: string): number {
    return this.entitiesReader.actorLatestSyncSeq(actorId);
  }

  readActorContextSnapshot(actorId: string): ActorContextSnapshot {
    return this.entitiesReader.readActorContextSnapshot(actorId);
  }

  getDataVersion(): number {
    return this.inboxReader.getDataVersion();
  }

  getEmptyCandidatesNextDueAt(): number | null {
    return this.inboxReader.getEmptyCandidatesNextDueAt();
  }

  *iterateCandidateActors(
    now: number,
    excludedActorIds: ReadonlySet<string>,
    soonWakeupMs: number,
  ): IterableIterator<string> {
    yield* this.inboxReader.iterateCandidateActors(now, excludedActorIds, soonWakeupMs);
  }

  findCandidateActors(
    now: number = this.now(),
    excludedActorIds: ReadonlySet<string> = new Set(),
    soonWakeupMs: number = DEFAULT_SOON_WAKEUP_MS,
    limit: number = 16,
  ): string[] {
    return this.inboxReader.findCandidateActors(now, excludedActorIds, soonWakeupMs, limit);
  }

  findLatestCompactId(actorId: string): string | null {
    return this.messagesCasReader.findLatestCompactId(actorId);
  }

  listRecentByActor(
    actorId: string,
    opts?: ListRecentMessagesOptions,
  ): MessageMetaRecord[] {
    return this.messagesCasReader.listRecentByActor(actorId, opts);
  }

  stats(): ReadOnlyStoreStats {
    return {
      sqliteReads: this.metrics.sqliteReads,
      casReads: this.metrics.casReads,
      casHits: this.metrics.casHits,
      expiredPlaceholders: this.metrics.expiredPlaceholders,
      ipcReads: 0,
    };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.messagesCasReader.clearCasCache();
    this.db.close();
  }
}

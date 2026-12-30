import { inboxDueSql, soonFlushedSql } from './owner-inbox.ts';
import {
  findSupersededInboxSeqs, soonBatchPendingSql, inboxDeliveryReadySql, isIdempotentInboxDedup, SELECT_INBOX_BY_DEDUP_KEY, soonInboxReadySql,
} from './queries.ts';
// ReadOnlyLocalStore: zero-IPC synchronous read layer for independent leaf-runner OS processes.
// Opens real kernel state.db with node:sqlite { readOnly: true } and reads traces/ zstd CAS locally.
// Expired or GC'd toolN traces silently return EXPIRED_TOOL_PLACEHOLDER with zero errors and zero warnings.

import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { chatStopScope } from '../../platform/src/index.ts';
import {
  EXPIRED_TOOL_PLACEHOLDER,
  readTraceBlob,
  traceFilePath,
  type ReadBodyResult,
} from './cas-ro.ts';
import { forEachChunk, getTableIndexes, hasTable, hasTableColumn, openReadOnlyDb, sqlPlaceholders, prepareInboxQuery } from './db.ts';
import {
  DEFAULT_PINNED_NOTE_LIMIT,
  listPinnedNotesByScopes,
  type PinnedScopeFilterOptions,
} from './pinned-notes.ts';
import {
  mapActorRow,
  mapInboxRow,
  mapIssueRow,
  mapMessageRow,
  mapTraceRow,
  mapViewEntryRow,
  type ActorRow,
  type InboxRow,
  type IssueRow,
  type MessageRow,
  type TraceRow,
  type ViewEntryRow,
} from './row-mappers.ts';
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

export const DEFAULT_SOON_WAKEUP_MS = 30 * 60_000;
export const DEFAULT_CAS_CACHE_MAX_ENTRIES = 256;
export const DEFAULT_CAS_CACHE_MAX_BYTES = 32 * 1024 * 1024;

const MESSAGE_COLUMNS = 'id, actor_id, turn_id, role, kind, summary, trace_id, token_count, cost_cents, created_at, meta';
const LEGACY_MESSAGE_ID = /^(?:note|mem)-/i;

function findCandidatesSql(hasActorDueIndex: boolean, hasDeliveredAt = true, excludedCount = 0): string {
  const exclusion = excludedCount ? `AND i.target_actor_id NOT IN (${sqlPlaceholders(excludedCount)})` : '';
  return `SELECT i.target_actor_id
 FROM inbox i${hasActorDueIndex ? ' INDEXED BY idx_inbox_actor_due' : ''}
 INNER JOIN actors a ON a.id = i.target_actor_id
 WHERE i.drained_at IS NULL
   AND i.target_actor_id != 'user'
   AND ${inboxDueSql('i', hasDeliveredAt)}
   AND i.read_urgency != 'next'
   AND ${soonInboxReadySql('i')}
   AND a.status NOT IN ('running', 'held', 'exited', 'killed', 'closed')
   ${exclusion}
 GROUP BY i.target_actor_id
 ORDER BY (a.kind = 'root') DESC, MIN(i.seq) ASC
 LIMIT ?`;
}

function nextCandidateDueAtSql(hasActorDueIndex: boolean, hasDeliveredAt: boolean, hasBatches: boolean): string {
  // This deadline is only a poll hint. Once it passes, wait for the
  // marking transaction to change data_version instead of busy polling.
  const deadline = hasBatches ? `(SELECT due_at FROM soon_batches
    WHERE actor_id = i.target_actor_id AND epoch = json_extract(i.payload, '$._soonBatch') AND due_at > ?)` : 'NULL';
  return `SELECT MIN(
   CASE
     WHEN i.read_urgency = 'soon' AND NOT ${soonFlushedSql('i')} THEN
       CASE WHEN ${soonBatchPendingSql('i')} THEN ${deadline} ELSE MAX(i.created_at, i.deliver_at) + ? END
     ELSE i.deliver_at
   END
 ) AS next_due_at
 FROM inbox i${hasActorDueIndex ? ' INDEXED BY idx_inbox_actor_due' : ''}
 INNER JOIN actors a ON a.id = i.target_actor_id
 WHERE i.drained_at IS NULL
   AND i.target_actor_id != 'user'
   AND ${inboxDeliveryReadySql('i', hasDeliveredAt)}
   AND i.read_urgency != 'next'
   AND a.status NOT IN ('running', 'held', 'exited', 'killed', 'closed')`;
}

const TOOL_ID_RE = /^tool\d+$/;

export class ReadOnlyLocalStore {
  readonly dbPath: string;
  readonly tracesDir: string;
  readonly db: DatabaseSync;
  private readonly now: () => number;

  // Immutable CAS blob text LRU cache (keyed by sha256, oldest entry first)
  private readonly casCache = new Map<string, { text: string; bytes: number }>();
  private casCacheBytes = 0;
  private readonly casCacheMaxEntries: number;
  private readonly casCacheMaxBytes: number;
  private batchTraceCache: Map<string, TraceIndexRecord | undefined> | null = null;
  private batchMsgCache: Map<string, MessageMetaRecord | undefined> | null = null;

  private sqliteReads = 0;
  private casReads = 0;
  private casHits = 0;
  private expiredPlaceholders = 0;
  private closed = false;

  private readonly stmtActorById: StatementSync;
  private stmtInboxPeek: StatementSync;
  private stmtInboxHasWaking: StatementSync;
  private stmtInboxPeekWaking: StatementSync;
  private readonly stmtInboxSentSince: StatementSync;
  private readonly stmtMsgById: StatementSync;
  private readonly stmtMsgByLegacyId: StatementSync;
  private readonly stmtMsgsByActor: StatementSync;
  private readonly stmtMsgsRecentByActor: StatementSync;
  private readonly stmtLatestCompactId: StatementSync;
  private readonly stmtViewEntriesActive: StatementSync;
  private readonly stmtViewEntriesAll: StatementSync;
  private readonly stmtTraceById: StatementSync;
  private readonly stmtIssueById: StatementSync;
  private readonly stmtIssueBlockers: StatementSync;
  private readonly stmtIssueChildren: StatementSync;
  private readonly stmtMaxSyncSeq: StatementSync;
  private readonly stmtActorMaxSyncSeq: StatementSync;
  private readonly stmtActorContextGen: StatementSync | null;
  private readonly stmtMaxActiveViewPos: StatementSync;
  private readonly stmtDataVersion: StatementSync;
  private hasActorDueIndex: boolean;
  private hasSoonBatches = false;
  private hasDeliveredAtCol: boolean;
  private stmtFindCandidates: StatementSync | null = null;
  private stmtNextCandidateDueAt: StatementSync | null = null;
  private emptyCandidatesCache: {
    dataVersion: number;
    nextDueAt: number | null;
    soonWakeupMs: number;
  } | null = null;

  constructor(options: ReadOnlyLocalStoreOptions) {
    this.dbPath = options.dbPath;
    this.tracesDir = options.tracesDir;
    this.now = options.now ?? (() => Date.now());
    const rawMaxEntries = options.casCacheMaxEntries;
    this.casCacheMaxEntries =
      typeof rawMaxEntries === 'number' && Number.isFinite(rawMaxEntries)
        ? Math.max(0, Math.floor(rawMaxEntries))
        : DEFAULT_CAS_CACHE_MAX_ENTRIES;
    const rawMaxBytes = options.casCacheMaxBytes;
    this.casCacheMaxBytes =
      typeof rawMaxBytes === 'number' && Number.isFinite(rawMaxBytes)
        ? Math.max(0, Math.floor(rawMaxBytes))
        : DEFAULT_CAS_CACHE_MAX_BYTES;
    this.db = openReadOnlyDb(options.dbPath, {
      busyTimeoutMs: options.busyTimeoutMs,
    });

    this.hasActorDueIndex = getTableIndexes(this.db, 'inbox').has('idx_inbox_actor_due');
    this.hasDeliveredAtCol = hasTableColumn(this.db, 'inbox', 'delivered_at');
    const statusLineSelect = hasTableColumn(this.db, 'actors', 'status_line')
      ? 'status_line'
      : 'NULL AS status_line';
    const issueIdSelect = hasTableColumn(this.db, 'actors', 'issue_id')
      ? 'issue_id'
      : 'NULL AS issue_id';
    const workspaceJsonSelect = hasTableColumn(this.db, 'actors', 'workspace_json')
      ? 'workspace_json'
      : 'NULL AS workspace_json';
    const contextGenSelect = hasTableColumn(this.db, 'actors', 'context_generation')
      ? 'context_generation'
      : '0 AS context_generation';
    this.stmtActorById = this.db.prepare(
      `SELECT id, kind, name, parent_id, project_id, status, ${statusLineSelect}, model, work_dir, budget_cents, spent_cents, ${issueIdSelect}, ${workspaceJsonSelect}, ${contextGenSelect}, updated_at
       FROM actors WHERE id = ?`,
    );
    this.stmtInboxPeek = this.prepareInboxPeekStmt(this.hasDeliveredAtCol);
    this.stmtInboxHasWaking = this.prepareInboxHasWakingStmt(this.hasDeliveredAtCol);
    this.stmtInboxPeekWaking = this.prepareInboxPeekWakingStmt(this.hasDeliveredAtCol);
    this.stmtInboxSentSince = this.db.prepare(
      `SELECT seq, target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, dedup_key, drained_at, created_at
       FROM inbox
       WHERE sender_id = ? AND created_at >= ? AND seq > ?
       ORDER BY seq ASC`,
    );
    this.stmtMsgById = this.db.prepare(
      `SELECT ${MESSAGE_COLUMNS}
       FROM messages_meta WHERE id = ?`,
    );
    this.stmtMsgByLegacyId = this.db.prepare(
      `SELECT ${MESSAGE_COLUMNS}
       FROM messages_meta
       WHERE kind IN ('note', 'compact') AND json_valid(meta) AND json_extract(meta, '$.legacyId') = ?
       LIMIT 1`,
    );
    this.stmtMsgsByActor = this.db.prepare(
      `SELECT ${MESSAGE_COLUMNS}
       FROM messages_meta WHERE actor_id = ? ORDER BY created_at ASC, rowid ASC`,
    );
    this.stmtMsgsRecentByActor = this.db.prepare(
      `SELECT ${MESSAGE_COLUMNS}
       FROM messages_meta WHERE actor_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?`,
    );
    this.stmtLatestCompactId = this.db.prepare(
      `SELECT id FROM messages_meta WHERE actor_id = ? AND kind = 'compact' ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    );
    this.stmtViewEntriesActive = this.db.prepare(
      `SELECT id, actor_id, entry_id, entry_kind, position, active, token_count, trace_id, created_at, updated_at
       FROM view_entries
       WHERE actor_id = ? AND active = 1
       ORDER BY position ASC, id ASC`,
    );
    this.stmtViewEntriesAll = this.db.prepare(
      `SELECT id, actor_id, entry_id, entry_kind, position, active, token_count, trace_id, created_at, updated_at
       FROM view_entries
       WHERE actor_id = ?
       ORDER BY position ASC, id ASC`,
    );
    this.stmtTraceById = this.db.prepare(
      `SELECT id, sha256, bytes, compressed_bytes, codec, created_at, expires_at, pinned
       FROM trace_index WHERE id = ?`,
    );
    this.stmtIssueById = this.db.prepare(
      `SELECT id, num, title, body, status, priority, assignee_id, parent_id, created_at, updated_at, meta
       FROM issues WHERE id = ?`,
    );
    this.stmtIssueBlockers = this.db.prepare(
      `SELECT blocked_by_id FROM issue_deps WHERE issue_id = ? ORDER BY blocked_by_id ASC`,
    );
    this.stmtIssueChildren = this.db.prepare(
      `SELECT id, num, title, body, status, priority, assignee_id, parent_id, created_at, updated_at, meta
       FROM issues WHERE parent_id = ? ORDER BY num ASC`,
    );
    this.stmtMaxSyncSeq = this.db.prepare(`SELECT COALESCE(MAX(seq), 0) AS seq FROM sync_actions`);
    this.stmtActorMaxSyncSeq = this.db.prepare(
      `SELECT COALESCE(MAX(seq), 0) AS seq FROM sync_actions WHERE entity_type IN ('actor', 'view_entry') AND entity_id = ?`,
    );
    this.stmtActorContextGen = hasTableColumn(this.db, 'actors', 'context_generation')
      ? this.db.prepare(`SELECT context_generation FROM actors WHERE id = ?`)
      : null;
    this.stmtMaxActiveViewPos = this.db.prepare(
      `SELECT COALESCE(MAX(position), 0) AS max_pos FROM view_entries WHERE actor_id = ? AND active = 1`,
    );
    this.stmtDataVersion = this.db.prepare(`PRAGMA data_version`);
  }

  readonly actors = {
    get: (actorId: string): ActorRecord | undefined => this.getActor(actorId),
    isIdleArchive: (actorId: string): boolean => hasTable(this.db, 'idle_worker_archives') &&
      Boolean(this.db.prepare('SELECT 1 FROM idle_worker_archives WHERE actor_id = ?').get(actorId)),
  };

  readonly memories = {
    listByScopes: (
      scopes: readonly string[],
      limit = DEFAULT_PINNED_NOTE_LIMIT,
      opts?: PinnedScopeFilterOptions,
    ): MemoryRecord[] => this.listMemoriesByScopes(scopes, limit, opts),
  };

  readonly inbox = {
    peek: (actorId: string, limit = 64): InboxRecord[] => this.peekInbox(actorId, limit),
    hasWaking: (actorId: string): boolean => this.hasWakingInbox(actorId),
    peekWaking: (actorId: string, limit = 64): InboxRecord[] => this.peekWakingInbox(actorId, limit),
    getBySeqs: (actorId: string, seqs: readonly number[], opts?: { includeDrained?: boolean }): InboxRecord[] =>
      this.getInboxBySeqs(actorId, seqs, opts?.includeDrained),
    latestSeq: (): number => {
      this.sqliteReads++;
      return Number(this.db.prepare('SELECT MAX(seq) AS seq FROM inbox').get()?.seq ?? 0);
    },
    userPostDedup: (sender: string, key: string, kind: string, refId?: string | null) => {
      this.sqliteReads++;
      if (isIdempotentInboxDedup(key, kind)) {
        const prior = this.db.prepare(SELECT_INBOX_BY_DEDUP_KEY).get('user', key, sender);
        return { idempotent: true as const, priorSeq: prior ? Number(prior.seq) : null };
      }
      return { idempotent: false as const, replaced: findSupersededInboxSeqs(this.db, 'user', key, sender, refId) };
    },
    isCloseNotification: (row: InboxRecord): boolean => {
      const { closeEventId } = row.payload;
      if (typeof closeEventId !== 'number' || !Number.isSafeInteger(closeEventId) || closeEventId <= 0) return false;
      this.sqliteReads++;
      return !!this.db.prepare(
        'SELECT 1 FROM issue_close_events WHERE id = ? AND issue_id = ? AND inbox_seq = ?',
      ).get(closeEventId, row.refId, row.seq);
    },
    takenDuringTurn: (actorId: string, turnId: string, leaseEpoch: number, startedAt: number) => {
      this.sqliteReads++;
      const rows = this.db.prepare(`
        SELECT payload FROM sync_actions INDEXED BY idx_sync_actions_ts
        WHERE ts >= ? AND entity_type = 'inbox' AND op = 'event'
          AND json_extract(payload, '$.actorId') = ? AND json_extract(payload, '$.turnId') = ?
          AND json_extract(payload, '$.leaseEpoch') = ? AND json_extract(payload, '$.takenThrough') IS NOT NULL
        ORDER BY ts, seq
      `).all(startedAt, actorId, turnId, leaseEpoch);
      const taken = new Map<number, number>();
      for (const row of rows) {
        const { seqs, takenThrough } = JSON.parse(String(row.payload));
        for (const seq of seqs) if (!taken.has(seq)) taken.set(seq, takenThrough);
      }
      return taken;
    },
    // A released batch can contain both cancelled and reclaimable inputs.
    // Only the selected deliveries carry the conversation stop reason.
    conversationStops: (actorId: string, seqs: readonly number[]) => {
      if (!seqs.length) return [];
      this.sqliteReads++;
      const rows = this.db.prepare(`
        SELECT i.inbox_seq, i.failure_reason, a.turn_id
        FROM turn_attempt_inbox i JOIN turn_attempts a USING (actor_id, attempt_id)
        WHERE i.actor_id = ? AND i.inbox_seq IN (SELECT value FROM json_each(?))
          AND i.status = 'released' AND i.failure_reason IS NOT NULL
      `).all(actorId, JSON.stringify(seqs));
      return rows.filter(row => chatStopScope(String(row.failure_reason)) === 'conversation')
        .map(row => ({ seq: Number(row.inbox_seq), turnId: String(row.turn_id) }));
    },
    // Retry membership comes from the execution ledger. Never borrow the last
    // assistant message of another turn merely because it used the same actor.
    retryReplyStates: (actorId: string, seqs: readonly number[]) => {
      this.sqliteReads++;
      const rows = this.db.prepare(`
        SELECT DISTINCT state FROM (
          SELECT json_extract(m.meta, '$.ownerReplyState') AS state,
            row_number() OVER (PARTITION BY i.inbox_seq ORDER BY a.lease_epoch DESC, m.rowid DESC) AS n
          FROM turn_attempt_inbox i
          JOIN turn_attempts a ON a.actor_id = i.actor_id AND a.attempt_id = i.attempt_id
          JOIN messages_meta m ON m.turn_id = a.turn_id AND m.actor_id = a.actor_id
          WHERE i.actor_id = ? AND i.inbox_seq IN (SELECT value FROM json_each(?))
            AND i.status IN ('failed','interrupted') AND m.role = 'assistant'
            AND json_type(m.meta, '$.ownerReplyState') = 'object'
        ) WHERE n = 1
      `).all(actorId, JSON.stringify(seqs));
      return rows.map(row => JSON.parse(String(row.state)) as {
        answered: number[]; pending: number[]; keyed?: [number, number[]][];
      });
    },
    sentSince: (senderId: string, sinceMs: number, afterSeq = 0): InboxRecord[] =>
      this.listInboxSentSince(senderId, sinceMs, afterSeq),
  };

  readonly messages = {
    prefetch: (ids: ReadonlySet<string>): void => this.prefetchMessages(ids),
    get: (id: string): MessageMetaRecord | undefined => this.getMessage(id),
    listByActor: (actorId: string): MessageMetaRecord[] => this.listMessagesByActor(actorId),
    listRecentByActor: (
      actorId: string,
      opts?: ListRecentMessagesOptions,
    ): MessageMetaRecord[] => this.listRecentByActor(actorId, opts),
    findLatestCompactId: (actorId: string): string | null => this.findLatestCompactId(actorId),
    readBody: (id: string): ReadBodyResult => this.readMessageOrTraceBody(id),
  };

  readonly traces = {
    get: (id: string): TraceIndexRecord | undefined => this.getTrace(id),
    readBody: (id: string): ReadBodyResult => this.readTraceBody(id),
    readBlob: (sha256: string, codec = 'zstd'): Buffer | undefined => this.readBlob(sha256, codec),
    readBlobText: (sha256: string, codec = 'zstd'): string | undefined =>
      this.readBlobText(sha256, codec),
  };

  readonly view = {
    entries: (actorId: string, activeOnly = true): ViewEntryRecord[] =>
      this.getViewEntries(actorId, activeOnly),
  };

  readonly issues = {
    get: (id: string): IssueRecord | undefined => this.getIssue(id),
    listBlockedBy: (id: string): string[] => this.listIssueBlockers(id),
    listChildren: (parentId: string): IssueRecord[] => this.listIssueChildren(parentId),
  };

  withReadBatch<T>(fn: () => T): T {
    if (this.batchTraceCache !== null) return fn();
    this.batchTraceCache = new Map();
    this.batchMsgCache = new Map();
    try {
      return fn();
    } finally {
      this.batchTraceCache = null;
      this.batchMsgCache = null;
    }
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
    this.sqliteReads += 1;
    const row = this.stmtMaxSyncSeq.get() as { seq: number };
    return Number(row.seq);
  }

  actorLatestSyncSeq(actorId: string): number {
    this.sqliteReads += 1;
    const row = this.stmtActorMaxSyncSeq.get(actorId) as { seq: number };
    return Number(row.seq);
  }

  /**
   * Sample `(contextGeneration, compactBoundaryId, viewWatermarkPos, actorVersion)` together
   * inside a single SQLite read snapshot (MVCC WAL transaction) before constructing a model request.
   */
  readActorContextSnapshot(actorId: string): ActorContextSnapshot {
    const readInSnapshot = (): ActorContextSnapshot => {
      this.sqliteReads += 1;
      const syncRow = this.stmtActorMaxSyncSeq.get(actorId) as { seq: number };
      const wmRow = this.stmtMaxActiveViewPos.get(actorId) as { max_pos: number };
      const compactRow = this.stmtLatestCompactId.get(actorId) as { id: string } | undefined;
      let contextGeneration = 0;
      if (this.stmtActorContextGen) {
        const genRow = this.stmtActorContextGen.get(actorId) as
          | { context_generation: number }
          | undefined;
        contextGeneration = Number(genRow?.context_generation ?? 0);
      } else {
        const cntRow = this.db
          .prepare(`SELECT COUNT(*) AS cnt FROM messages_meta WHERE actor_id = ? AND kind = 'compact'`)
          .get(actorId) as { cnt: number };
        contextGeneration = Number(cntRow.cnt ?? 0);
      }
      return {
        actorVersion: Number(syncRow.seq ?? 0),
        contextGeneration,
        compactBoundaryId: compactRow?.id ?? 'genesis',
        viewWatermarkPos: Number(wmRow.max_pos ?? 0),
      };
    };
    if (this.db.isTransaction) return readInSnapshot();
    this.db.exec('BEGIN');
    try {
      const snap = readInSnapshot();
      this.db.exec('COMMIT');
      return snap;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore rollback error
      }
      throw err;
    }
  }

  getDataVersion(): number {
    const row = this.stmtDataVersion.get() as { data_version?: number } | undefined;
    return Number(row?.data_version ?? 0);
  }

  getEmptyCandidatesNextDueAt(): number | null {
    return this.emptyCandidatesCache?.nextDueAt ?? null;
  }

  // Routing eligibility lives in the runner. Stream one ordered snapshot so a
  // blocked prefix cannot exhaust a page or require growing SQL exclusion lists.
  *iterateCandidateActors(
    now: number,
    excludedActorIds: ReadonlySet<string>,
    soonWakeupMs: number,
  ): IterableIterator<string> {
    const safeSoonWakeupMs = Math.max(0, Math.floor(soonWakeupMs));
    const dv = this.getDataVersion();
    const cached = this.emptyCandidatesCache;
    if (
      cached !== null &&
      cached.dataVersion === dv &&
      (cached.nextDueAt === null || (now < cached.nextDueAt && safeSoonWakeupMs >= cached.soonWakeupMs))
    ) {
      return;
    }

    const hasDeliveredAt = this.resolveHasDeliveredAtCol();
    this.sqliteReads += 1;
    this.stmtFindCandidates ??= prepareInboxQuery(this.db, findCandidatesSql(this.hasActorDueIndex, hasDeliveredAt));
    const soonCutoff = now - safeSoonWakeupMs;
    let sawSqlRow = false;
    for (const row of this.stmtFindCandidates.iterate(now, soonCutoff, -1)) {
      if (!sawSqlRow) {
        sawSqlRow = true;
        this.emptyCandidatesCache = null;
      }
      const id = row.target_actor_id as string;
      if (!excludedActorIds.has(id)) yield id;
    }
    if (!sawSqlRow) {
      if (!this.stmtNextCandidateDueAt) {
        this.hasSoonBatches = hasTable(this.db, 'soon_batches');
        this.stmtNextCandidateDueAt = prepareInboxQuery(this.db,
          nextCandidateDueAtSql(this.hasActorDueIndex, hasDeliveredAt, this.hasSoonBatches));
      }
      const params = this.hasSoonBatches ? [now, safeSoonWakeupMs] : [safeSoonWakeupMs];
      const dueRow = this.stmtNextCandidateDueAt.get(...params) as
        | { next_due_at: number | null }
        | undefined;
      const nextDueAt =
        typeof dueRow?.next_due_at === 'number' && Number.isFinite(dueRow.next_due_at)
          ? dueRow.next_due_at
          : null;
      this.emptyCandidatesCache = { dataVersion: dv, nextDueAt, soonWakeupMs: safeSoonWakeupMs };
    }
  }

  findCandidateActors(
    now: number = this.now(),
    excludedActorIds: ReadonlySet<string> = new Set(),
    soonWakeupMs: number = DEFAULT_SOON_WAKEUP_MS,
    limit: number = 16,
  ): string[] {
    const hasDeliveredAt = this.resolveHasDeliveredAtCol();
    this.sqliteReads += 1;
    const soonCutoff = now - Math.max(0, Math.floor(soonWakeupMs));
    const safeLimit = Math.max(1, Math.min(64, Math.floor(limit)));
    if (excludedActorIds.size === 0) {
      if (!this.stmtFindCandidates) {
        this.stmtFindCandidates = prepareInboxQuery(this.db, findCandidatesSql(this.hasActorDueIndex, hasDeliveredAt));
      }
      const rows = this.stmtFindCandidates.all(now, soonCutoff, safeLimit) as Array<{ target_actor_id: string }>;
      return rows.map((r) => r.target_actor_id);
    }
    const excluded = [...excludedActorIds];
    const rows = prepareInboxQuery(this.db, findCandidatesSql(this.hasActorDueIndex, hasDeliveredAt, excluded.length))
      .all(now, soonCutoff, ...excluded, safeLimit) as Array<{ target_actor_id: string }>;
    return rows.map((r) => r.target_actor_id);
  }

  findLatestCompactId(actorId: string): string | null {
    this.sqliteReads += 1;
    const row = this.stmtLatestCompactId.get(actorId) as { id: string } | undefined;
    return row ? row.id : null;
  }

  listRecentByActor(
    actorId: string,
    opts?: ListRecentMessagesOptions,
  ): MessageMetaRecord[] {
    if (opts?.kinds !== undefined && opts.kinds.length === 0) return [];
    const rawLimit = opts?.limit;
    const safeLimit =
      typeof rawLimit === 'number' && Number.isFinite(rawLimit)
        ? Math.max(1, Math.min(1000, Math.floor(rawLimit)))
        : 50;
    this.sqliteReads += 1;
    const hasKinds = Boolean(opts?.kinds && opts.kinds.length > 0);
    const hasAfterSeq = typeof opts?.afterSeq === 'number' && Number.isFinite(opts.afterSeq);
    if (!hasKinds && !hasAfterSeq) {
      const rows = this.stmtMsgsRecentByActor.all(actorId, safeLimit) as unknown as MessageRow[];
      return rows.map(mapMessageRow);
    }
    const clauses = ['actor_id = ?'];
    const params: Array<string | number> = [actorId];
    if (hasKinds && opts?.kinds) {
      const placeholders = sqlPlaceholders(opts.kinds.length);
      clauses.push(`kind IN (${placeholders})`);
      params.push(...opts.kinds);
    }
    if (hasAfterSeq && opts?.afterSeq !== undefined) {
      clauses.push('rowid > ?');
      params.push(Math.floor(opts.afterSeq));
    }
    params.push(safeLimit);
    const rows = this.db
      .prepare(
        `SELECT ${MESSAGE_COLUMNS}
         FROM messages_meta
         WHERE ${clauses.join(' AND ')}
         ORDER BY created_at DESC, rowid DESC
         LIMIT ?`,
      )
      .all(...params) as unknown as MessageRow[];
    return rows.map(mapMessageRow);
  }

  stats(): ReadOnlyStoreStats {
    return {
      sqliteReads: this.sqliteReads,
      casReads: this.casReads,
      casHits: this.casHits,
      expiredPlaceholders: this.expiredPlaceholders,
      ipcReads: 0,
    };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.casCache.clear();
    this.casCacheBytes = 0;
    this.db.close();
  }

  private getActor(actorId: string): ActorRecord | undefined {
    this.sqliteReads += 1;
    const row = this.stmtActorById.get(actorId) as ActorRow | undefined;
    return row ? mapActorRow(row) : undefined;
  }

  private listMemoriesByScopes(
    scopes: readonly string[],
    limit: number,
    opts?: PinnedScopeFilterOptions,
  ): MemoryRecord[] {
    if ((scopes.length === 0 && !opts?.actorId && !opts?.projectId) || limit <= 0) return [];
    this.sqliteReads += 1;
    return listPinnedNotesByScopes(this.db, scopes, limit, opts).map((r) => ({
      id: r.id,
      scope: r.scope,
      topic: r.topic,
      content: r.content,
      sourceIds: r.sourceIds,
      pinnedBy: r.pinnedBy,
      source: r.source,
    }));
  }

  private prepareInboxPeekStmt(hasDeliveredAt: boolean): StatementSync {
    return this.db.prepare(
      `SELECT seq, target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, dedup_key, drained_at, created_at
       FROM inbox
       WHERE target_actor_id = ? AND drained_at IS NULL AND ${inboxDueSql('inbox', hasDeliveredAt)}
       ORDER BY seq ASC
       LIMIT ?`,
    );
  }

  private prepareInboxHasWakingStmt(hasDeliveredAt: boolean): StatementSync {
    return this.db.prepare(
      `SELECT 1 AS ok
       FROM inbox
       WHERE target_actor_id = ? AND drained_at IS NULL AND ${inboxDueSql('inbox', hasDeliveredAt)} AND read_urgency != 'next'
       LIMIT 1`,
    );
  }

  private prepareInboxPeekWakingStmt(hasDeliveredAt: boolean): StatementSync {
    return this.db.prepare(
      `SELECT seq, target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, dedup_key, drained_at, created_at
       FROM inbox
       WHERE target_actor_id = ? AND drained_at IS NULL AND ${inboxDueSql('inbox', hasDeliveredAt)} AND read_urgency != 'next'
       ORDER BY seq ASC
       LIMIT ?`,
    );
  }

  private resolveHasDeliveredAtCol(): boolean {
    if (this.hasDeliveredAtCol) return true;
    if (!hasTableColumn(this.db, 'inbox', 'delivered_at')) return false;
    this.hasDeliveredAtCol = true;
    this.hasActorDueIndex = getTableIndexes(this.db, 'inbox').has('idx_inbox_actor_due');
    this.stmtInboxPeek = this.prepareInboxPeekStmt(true);
    this.stmtInboxHasWaking = this.prepareInboxHasWakingStmt(true);
    this.stmtInboxPeekWaking = this.prepareInboxPeekWakingStmt(true);
    this.stmtFindCandidates = null;
    this.stmtNextCandidateDueAt = null;
    this.emptyCandidatesCache = null;
    return true;
  }

  private peekInbox(actorId: string, limit: number): InboxRecord[] {
    this.resolveHasDeliveredAtCol();
    this.sqliteReads += 1;
    const rows = this.stmtInboxPeek.all(actorId, this.now(), limit) as unknown as InboxRow[];
    return rows.map(mapInboxRow);
  }

  private hasWakingInbox(actorId: string): boolean {
    this.resolveHasDeliveredAtCol();
    this.sqliteReads += 1;
    const row = this.stmtInboxHasWaking.get(actorId, this.now()) as { ok?: number } | undefined;
    return row !== undefined;
  }

  private peekWakingInbox(actorId: string, limit: number): InboxRecord[] {
    this.resolveHasDeliveredAtCol();
    this.sqliteReads += 1;
    const rows = this.stmtInboxPeekWaking.all(actorId, this.now(), limit) as unknown as InboxRow[];
    return rows.map(mapInboxRow);
  }

  private getInboxBySeqs(actorId: string, seqs: readonly number[], includeDrained = false): InboxRecord[] {
    const clean = [...new Set(seqs.filter((s) => typeof s === 'number' && Number.isInteger(s) && s > 0))];
    if (clean.length === 0) return [];
    const hasDeliveredAt = this.resolveHasDeliveredAtCol();
    this.sqliteReads += 1;
    const placeholders = sqlPlaceholders(clean.length);
    const rows = this.db
      .prepare(
        `SELECT seq, target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, dedup_key, drained_at, created_at
         FROM inbox
         WHERE target_actor_id = ? ${includeDrained ? '' : 'AND drained_at IS NULL'} AND ${inboxDeliveryReadySql('inbox', hasDeliveredAt)} AND seq IN (${placeholders})
         ORDER BY seq ASC`,
      )
      .all(actorId, ...clean) as unknown as InboxRow[];
    return rows.map(mapInboxRow);
  }

  private listInboxSentSince(senderId: string, sinceMs: number, afterSeq: number): InboxRecord[] {
    this.sqliteReads += 1;
    const rows = this.stmtInboxSentSince.all(senderId, sinceMs, afterSeq) as unknown as InboxRow[];
    return rows.map(mapInboxRow);
  }

  // Populate only the current snapshot. Readers still walk view order and
  // share the same records (including negative lookups) across passes.
  private prefetchMessages(ids: ReadonlySet<string>): void {
    const cache = this.batchMsgCache;
    if (!cache) return;
    forEachChunk([...ids].filter(id => !cache.has(id)), 500, chunk => {
      this.sqliteReads++;
      const rows = this.db.prepare(
        `SELECT ${MESSAGE_COLUMNS} FROM messages_meta WHERE id IN (${sqlPlaceholders(chunk.length)})`,
      ).all(...chunk) as unknown as MessageRow[];
      for (const row of rows) cache.set(row.id, mapMessageRow(row));
      const aliases: string[] = [];
      for (const id of chunk) {
        if (cache.has(id)) continue;
        cache.set(id, undefined);
        if (LEGACY_MESSAGE_ID.test(id)) aliases.push(id);
      }
      if (!aliases.length) return;
      // Preserve direct-ID precedence and the single lookup's first legacy match.
      this.sqliteReads++;
      const legacy = this.db.prepare(
        `SELECT ${MESSAGE_COLUMNS}, json_extract(meta, '$.legacyId') AS alias
         FROM messages_meta WHERE kind IN ('note', 'compact') AND json_valid(meta)
         AND json_extract(meta, '$.legacyId') IN (${sqlPlaceholders(aliases.length)})`,
      ).all(...aliases) as unknown as (MessageRow & { alias: string })[];
      for (const row of legacy) if (!cache.get(row.alias)) cache.set(row.alias, mapMessageRow(row));
    });
  }

  private getMessage(id: string): MessageMetaRecord | undefined {
    if (this.batchMsgCache?.has(id)) return this.batchMsgCache.get(id);
    this.sqliteReads += 1;
    let row = this.stmtMsgById.get(id) as MessageRow | undefined;
    if (!row && LEGACY_MESSAGE_ID.test(id)) {
      this.sqliteReads += 1;
      row = this.stmtMsgByLegacyId.get(id) as MessageRow | undefined;
    }
    const rec = row ? mapMessageRow(row) : undefined;
    if (this.batchMsgCache) this.batchMsgCache.set(id, rec);
    return rec;
  }

  private listMessagesByActor(actorId: string): MessageMetaRecord[] {
    this.sqliteReads += 1;
    const rows = this.stmtMsgsByActor.all(actorId) as unknown as MessageRow[];
    return rows.map(mapMessageRow);
  }

  private getViewEntries(actorId: string, activeOnly: boolean): ViewEntryRecord[] {
    this.sqliteReads += 1;
    const stmt = activeOnly ? this.stmtViewEntriesActive : this.stmtViewEntriesAll;
    const rows = stmt.all(actorId) as unknown as ViewEntryRow[];
    return rows.map(mapViewEntryRow);
  }

  private getTrace(id: string): TraceIndexRecord | undefined {
    if (this.batchTraceCache?.has(id)) return this.batchTraceCache.get(id);
    this.sqliteReads += 1;
    const row = this.stmtTraceById.get(id) as TraceRow | undefined;
    const rec = row ? mapTraceRow(row) : undefined;
    if (this.batchTraceCache) this.batchTraceCache.set(id, rec);
    return rec;
  }

  private readMessageOrTraceBody(id: string): ReadBodyResult {
    const msg = this.getMessage(id);
    if (msg) {
      const text =
        typeof msg.meta?.content === 'string' && msg.meta.content.length > 0
          ? msg.meta.content
          : msg.summary;
      const inlineResult = (): ReadBodyResult => ({
        text,
        corrupt: false,
        expired: false,
        fromCache: false,
        bytes: Buffer.byteLength(text, 'utf8'),
      });
      if (msg.traceId) {
        const isToolMsg =
          msg.kind === 'tool' || TOOL_ID_RE.test(msg.id) || msg.id.startsWith('tool');
        const tr = this.readTraceBody(msg.traceId, {
          countExpiredPlaceholder: isToolMsg || text.length === 0,
        });
        if (!tr.expired && !tr.corrupt) return tr;
        if (!isToolMsg && text.length > 0) return inlineResult();
        return tr;
      }
      return inlineResult();
    }
    return this.readTraceBody(id);
  }

  private readTraceBody(
    id: string,
    opts?: { countExpiredPlaceholder?: boolean },
  ): ReadBodyResult {
    const isTool = TOOL_ID_RE.test(id);
    const trace = this.getTrace(id);
    const countExpired = opts?.countExpiredPlaceholder ?? true;

    if (!trace) {
      if (isTool) return this.makeExpiredPlaceholderResult(countExpired);
      return { text: '', corrupt: true, expired: false, fromCache: false, bytes: 0 };
    }

    if (!trace.pinned && trace.expiresAt !== null && trace.expiresAt <= this.now()) {
      return this.makeExpiredPlaceholderResult(countExpired);
    }

    const cached = this.getCasCache(trace.sha256);
    if (cached !== undefined) {
      this.casHits += 1;
      return {
        text: cached.text,
        corrupt: false,
        expired: false,
        fromCache: true,
        bytes: cached.bytes,
      };
    }

    let raw: Buffer | undefined;
    try {
      raw = this.readBlob(trace.sha256, trace.codec);
    } catch {
      raw = undefined;
    }
    if (raw !== undefined) {
      const text = raw.toString('utf8');
      const bytes = Buffer.byteLength(text, 'utf8');
      this.setCasCache(trace.sha256, text, bytes);
      return {
        text,
        corrupt: false,
        expired: false,
        fromCache: false,
        bytes: raw.byteLength,
      };
    }

    // Missing/GC'd/corrupt blob -> silent placeholder for toolN (zero error, zero warning)
    if (isTool) return this.makeExpiredPlaceholderResult(countExpired);
    return { text: '', corrupt: true, expired: false, fromCache: false, bytes: 0 };
  }

  private makeExpiredPlaceholderResult(countPlaceholder = true): ReadBodyResult {
    if (countPlaceholder) {
      this.expiredPlaceholders += 1;
    }
    return {
      text: EXPIRED_TOOL_PLACEHOLDER,
      corrupt: false,
      expired: true,
      fromCache: false,
      bytes: Buffer.byteLength(EXPIRED_TOOL_PLACEHOLDER, 'utf8'),
    };
  }

  private readBlob(sha256: string, codec = 'zstd'): Buffer | undefined {
    this.casReads += 1;
    return readTraceBlob(this.tracesDir, sha256, codec);
  }

  private getCasCache(sha256: string): { text: string; bytes: number } | undefined {
    const entry = this.casCache.get(sha256);
    if (entry === undefined) return undefined;
    this.casCache.delete(sha256);
    this.casCache.set(sha256, entry);
    return entry;
  }

  private setCasCache(sha256: string, text: string, bytes: number): void {
    if (this.casCacheMaxEntries <= 0 || this.casCacheMaxBytes <= 0 || bytes > this.casCacheMaxBytes) {
      return;
    }
    const existing = this.casCache.get(sha256);
    if (existing !== undefined) {
      this.casCacheBytes -= existing.bytes;
      this.casCache.delete(sha256);
    }
    while (
      this.casCache.size > 0 &&
      (this.casCache.size >= this.casCacheMaxEntries ||
        this.casCacheBytes + bytes > this.casCacheMaxBytes)
    ) {
      const oldestKey = this.casCache.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.casCache.get(oldestKey);
      this.casCache.delete(oldestKey);
      if (oldest) this.casCacheBytes -= oldest.bytes;
    }
    this.casCache.set(sha256, { text, bytes });
    this.casCacheBytes += bytes;
  }

  private readBlobText(sha256: string, codec = 'zstd'): string | undefined {
    const cached = this.getCasCache(sha256);
    if (cached !== undefined) {
      this.casHits += 1;
      return cached.text;
    }
    const buf = this.readBlob(sha256, codec);
    if (buf === undefined) return undefined;
    const text = buf.toString('utf8');
    this.setCasCache(sha256, text, Buffer.byteLength(text, 'utf8'));
    return text;
  }

  private getIssue(id: string): IssueRecord | undefined {
    this.sqliteReads += 1;
    const row = this.stmtIssueById.get(id) as IssueRow | undefined;
    return row ? mapIssueRow(row) : undefined;
  }

  private listIssueBlockers(id: string): string[] {
    this.sqliteReads += 1;
    const rows = this.stmtIssueBlockers.all(id) as Array<{ blocked_by_id: string }>;
    return rows.map((r) => r.blocked_by_id);
  }

  private listIssueChildren(parentId: string): IssueRecord[] {
    this.sqliteReads += 1;
    const rows = this.stmtIssueChildren.all(parentId) as unknown as IssueRow[];
    return rows.map(mapIssueRow);
  }
}

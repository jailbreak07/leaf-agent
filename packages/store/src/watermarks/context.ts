import type { DatabaseSync, StatementSync } from 'node:sqlite';
import {
  getTableColumns,
  getTableIndexes,
  hasTable,
  hasTableColumn,
  openReadOnlyDb,
  prepareInboxQuery,
  tryPrepareStatement,
} from '../db.ts';
import { CLOSED_ISSUE_SQL } from '../issue-status.ts';
import { buildActorSelectCols, buildIssueColumnVariants } from './bootstrap-sql.ts';
import { UNREAD_CUTOVER_KEY, encodeFeedInboxCursor } from './cursors.ts';
import { DelayedUserInboxCache } from './delayed-user-inbox.ts';
import {
  FEED_INBOX_AT_WHERE,
  HIST_FEED_ROWS_SQL,
  buildCountShadowedDelayedInboxSql,
  buildLatestUnreadSeqByIssueSql,
  prepareHistFeedQuery,
} from './feed-sql.ts';
import {
  queryOwnerIssueStateBatch,
  queryOwnerIssueStateById,
  type OwnerIssueStateRecord,
} from './owner-issue-state.ts';

export interface ReadOnlyStoreContextOptions {
  dbPath: string;
  tracesDir: string;
  buildId?: string;
  busyTimeoutMs?: number;
  cacheSizeKb?: number;
  /** Optional pre-opened read-only SQLite handle (caller retains ownership on close). */
  db?: DatabaseSync;
  /** Exclude closed issues (unless marked `closedUnread`) from `queryUnreadInfoByIssue`. */
  excludeClosedFromUnread?: boolean;
}

export interface RoActorRow {
  id: string;
  kind: string;
  name: string;
  parent_id: string | null;
  project_id: string | null;
  issue_id: string | null;
  delegatedAt?: number | null;
  status: string;
  status_line?: string | null;
  hold_reason?: string | null;
  model: string | null;
  work_dir: string | null;
  budget_cents: number;
  spent_cents: number;
  updated_at: number;
}

export interface MessagesMetaWatermarkParts {
  maxRowid: number;
  count: number;
  msgSyncSeq: number;
}

/**
 * Shared read-only SQLite handle, lazy schema probing, watermark queries,
 * and core prepared statements for Layer-1 read-only projections.
 */
export class ReadOnlyStoreContext {
  readonly db: DatabaseSync;
  readonly dbPath: string;
  readonly tracesDir: string;
  readonly buildId: string;
  readonly hasInboxDeliveredAt: boolean;
  private readonly _hasOwnerSignalCols: boolean;
  private readonly _hasOwnerIssueStateTable: boolean;
  private readonly _hasOwnerIssueStateStarredCol: boolean;
  private readonly issueColumns: { plain: string; aliased: string; list: string; bootstrap: string };
  private readonly _consoleSeenCol: 'console_seen_at' | 'drained_at';
  private readonly _actorSelectCols: string;
  readonly stmtActorById: StatementSync;
  private readonly unreadStatements = new Map<string, StatementSync>();
  private _cachedUnreadCutoverAt: number | null = null;
  private _stmtDbEpoch: StatementSync | null = null;
  private _stmtSyncMinSeqWithMeta: StatementSync | null = null;
  private _stmtSyncMinSeqOnly: StatementSync | null = null;
  private readonly delayedUserInbox: DelayedUserInboxCache;
  private readonly stmtInboxSeqBounds: StatementSync;
  private readonly stmtKernelMetaTableExists: StatementSync;

  readonly stmtDataVersion: StatementSync;
  readonly stmtMaxSyncSeq: StatementSync;
  readonly stmtMaxInboxSeq: StatementSync;
  readonly stmtLatestVisibleFeedInbox: StatementSync;
  readonly stmtInboxBaseAtBySeq: StatementSync;
  readonly stmtInboxFallbackImmediateBaseAt: StatementSync;
  readonly stmtInboxFallbackAnyBaseAt: StatementSync;
  readonly stmtCountShadowedDelayedInbox: StatementSync;
  readonly hasInboxFeedIndex: boolean;
  private readonly inboxIndexes: Set<string>;
  readonly hasInboxScheduledIndex: boolean;
  readonly hasInboxDrainedAtIndex: boolean;
  readonly stmtMaxHistFeedRowid: StatementSync;
  readonly stmtMaxMessagesMetaRowid: StatementSync;
  readonly stmtCountMessagesMeta: StatementSync;
  readonly stmtMaxMessageSyncSeq: StatementSync;
  readonly stmtRootActorId: StatementSync;
  readonly stmtCountIssuesByState: StatementSync;
  readonly stmtMessageById: StatementSync;

  private readonly ownsDb: boolean;
  private readonly _excludeClosedFromUnread: boolean;
  private readonly closeListeners = new Set<() => void>();
  private closed = false;

  constructor(opts: ReadOnlyStoreContextOptions) {
    this.dbPath = opts.dbPath;
    this.tracesDir = opts.tracesDir;
    this.buildId = opts.buildId ?? 'leaf-agent';
    this.ownsDb = !opts.db;
    this._excludeClosedFromUnread = opts.excludeClosedFromUnread === true;
    this.db =
      opts.db ??
      openReadOnlyDb(opts.dbPath, {
        busyTimeoutMs: opts.busyTimeoutMs ?? 5000,
        cacheSizeKb: opts.cacheSizeKb ?? 8192,
      });

    this.stmtKernelMetaTableExists = this.db.prepare(
      `SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'kernel_meta' LIMIT 1`,
    );
    const inboxCols = getTableColumns(this.db, 'inbox');
    this._consoleSeenCol = inboxCols.has('console_seen_at') ? 'console_seen_at' : 'drained_at';
    this.hasInboxDeliveredAt = inboxCols.has('delivered_at');
    const actorCols = getTableColumns(this.db, 'actors');
    this._actorSelectCols = buildActorSelectCols({
      hasIssueId: actorCols.has('issue_id'),
      hasStatusLine: actorCols.has('status_line'),
      hasHoldReason: actorCols.has('hold_reason'),
    });
    const issueCols = getTableColumns(this.db, 'issues');
    this._hasOwnerSignalCols = issueCols.has('owner_signal') && issueCols.has('notify_at');
    this._hasOwnerIssueStateTable = hasTable(this.db, 'owner_issue_state');
    this._hasOwnerIssueStateStarredCol =
      this._hasOwnerIssueStateTable && hasTableColumn(this.db, 'owner_issue_state', 'starred');
    this.issueColumns = buildIssueColumnVariants({
      hasCreatedBy: issueCols.has('created_by'),
      hasOwnerSignal: this._hasOwnerSignalCols,
      hasExposure: issueCols.has('owner_exposed_at'),
      hasLead: issueCols.has('lead_actor_id') && issueCols.has('lead_epoch'),
    });

    const inboxIndexNames = getTableIndexes(this.db, 'inbox');
    this.stmtDataVersion = this.db.prepare(`PRAGMA data_version`);
    this.stmtInboxSeqBounds = this.db.prepare(
      `SELECT COALESCE((SELECT MIN(seq) FROM inbox), 0) AS min_seq, COALESCE((SELECT MAX(seq) FROM inbox), 0) AS max_seq`,
    );
    this.delayedUserInbox = new DelayedUserInboxCache(
      this.db,
      inboxIndexNames,
      this.stmtInboxSeqBounds,
    );
    this.stmtMaxSyncSeq = this.db.prepare(
      `SELECT COALESCE(MAX(seq), 0) AS seq FROM sync_actions`,
    );
    this.stmtMaxInboxSeq = this.db.prepare(
      `SELECT COALESCE(MAX(seq), 0) AS seq FROM inbox`,
    );
    this.stmtLatestVisibleFeedInbox = prepareInboxQuery(
      this.db,
      `SELECT seq, MAX(created_at, deliver_at) AS base_at
       FROM inbox${inboxIndexNames.has('idx_inbox_feed') ? ' INDEXED BY idx_inbox_feed' : ''}
       WHERE ${FEED_INBOX_AT_WHERE}
       ORDER BY seq DESC
       LIMIT 1`,
    );
    this.stmtInboxBaseAtBySeq = this.db.prepare(
      `SELECT MAX(created_at, deliver_at) AS base_at FROM inbox WHERE seq = ?`,
    );
    this.stmtInboxFallbackImmediateBaseAt = this.db.prepare(
      `SELECT COALESCE(MAX(created_at), 0) AS base_at
       FROM inbox
       WHERE seq <= ? AND deliver_at <= created_at`,
    );
    this.stmtInboxFallbackAnyBaseAt = this.db.prepare(
      `SELECT COALESCE(MAX(created_at), 0) AS base_at
       FROM inbox
       WHERE seq <= ?`,
    );
    this.inboxIndexes = inboxIndexNames;
    this.hasInboxFeedIndex = inboxIndexNames.has('idx_inbox_feed');
    this.hasInboxScheduledIndex = inboxIndexNames.has('idx_inbox_scheduled');
    this.hasInboxDrainedAtIndex = inboxIndexNames.has('idx_inbox_drained_at');
    this.stmtCountShadowedDelayedInbox = this.db.prepare(
      buildCountShadowedDelayedInboxSql({
        lockScheduledIndex: this.hasInboxScheduledIndex,
        lockDrainedIndex: this.hasInboxDrainedAtIndex,
      }),
    );
    this.stmtMaxHistFeedRowid = prepareHistFeedQuery(
      this.db,
      `SELECT COALESCE((SELECT rowid ${HIST_FEED_ROWS_SQL} ORDER BY rowid DESC LIMIT 1), 0) AS rowid`,
    );
    this.stmtMaxMessagesMetaRowid = this.db.prepare(
      `SELECT COALESCE(MAX(rowid), 0) AS rowid FROM messages_meta`,
    );
    this.stmtCountMessagesMeta = this.db.prepare(
      `SELECT COUNT(*) AS cnt FROM messages_meta`,
    );
    this.stmtMaxMessageSyncSeq = this.db.prepare(
      `SELECT COALESCE(MAX(seq), 0) AS seq
       FROM sync_actions
       WHERE entity_type = 'message'`,
    );
    this.stmtRootActorId = this.db.prepare(
      `SELECT id FROM actors WHERE kind = 'root' ORDER BY updated_at DESC LIMIT 1`,
    );
    this.stmtActorById = this.db.prepare(`SELECT ${this._actorSelectCols} FROM actors WHERE id = ?`);
    this.stmtCountIssuesByState = this.db.prepare(
      `SELECT
         COALESCE(SUM(CASE WHEN status NOT IN ${CLOSED_ISSUE_SQL} THEN 1 ELSE 0 END), 0) AS open_cnt,
         COALESCE(SUM(CASE WHEN status IN ${CLOSED_ISSUE_SQL} THEN 1 ELSE 0 END), 0) AS closed_cnt,
         COUNT(*) AS total_cnt
       FROM issues`,
    );
    this.stmtMessageById = this.db.prepare(
      `SELECT id, actor_id, role, kind, summary, trace_id, created_at, meta
       FROM messages_meta
       WHERE id = ?`,
    );
  }

  private prepareLatestUnreadSeqByIssue(
    col: 'console_seen_at' | 'drained_at',
    scoped: boolean,
  ): StatementSync {
    const excludeClosed = this.excludeClosedFromUnread;
    const byRef = 'idx_inbox_unseen_ref';
    const delayed = 'idx_inbox_delayed_user';
    const useIndex =
      col === 'drained_at'
        ? this.inboxIndexes.has('idx_inbox_pending')
        : scoped && this.inboxIndexes.has(byRef);
    const query = buildLatestUnreadSeqByIssueSql(col, {
      scoped,
      excludeClosed,
      useIndex,
    });
    if (!excludeClosed || col !== 'console_seen_at') return prepareInboxQuery(this.db, query);
    // Gateway filters closed issues and notifications in both branches
    // of the same snapshot, including pre-due reads below the issue cursor.
    const premature = buildLatestUnreadSeqByIssueSql(col, {
      scoped,
      excludeClosed,
      premature: true,
      useIndex: this.inboxIndexes.has(delayed),
    });
    return prepareInboxQuery(this.db, `${query} UNION ALL ${premature}`);
  }

  protected get excludeClosedFromUnread(): boolean {
    return this._excludeClosedFromUnread;
  }

  /**
   * Returns current number of tracked active delayed Owner inbox entries (for tests/diagnostics).
   */
  getDelayedUserInboxCacheSize(): number {
    return this.delayedUserInbox.size;
  }

  hasOwnerSignalCols(): boolean {
    return this._hasOwnerSignalCols;
  }

  hasOwnerIssueStateTable(): boolean {
    return this._hasOwnerIssueStateTable;
  }

  get issueSelectCols(): string {
    return this.issueColumns.plain;
  }

  get aliasedIssueSelectCols(): string {
    return this.issueColumns.aliased;
  }

  get aliasedIssueListSelectCols(): string {
    return this.issueColumns.list;
  }

  getUnreadCutoverAt(): number {
    if (this._cachedUnreadCutoverAt !== null && this._cachedUnreadCutoverAt > 0) {
      return this._cachedUnreadCutoverAt;
    }
    if (!this.stmtKernelMetaTableExists.get()) return 0;
    try {
      const row = this.db
        .prepare(`SELECT val FROM kernel_meta WHERE key = ? LIMIT 1`)
        .get(UNREAD_CUTOVER_KEY) as { val?: string } | undefined;
      const parsed = row?.val !== undefined ? Number(row.val) : 0;
      if (Number.isFinite(parsed) && parsed > 0) {
        this._cachedUnreadCutoverAt = Math.trunc(parsed);
        return this._cachedUnreadCutoverAt;
      }
    } catch {
      // Gracefully fall back to 0 on legacy DBs without kernel_meta
    }
    return 0;
  }

  batchLoadOwnerIssueState(issueIds?: readonly string[]): Map<string, OwnerIssueStateRecord> {
    if (!this._hasOwnerIssueStateTable) return new Map();
    return queryOwnerIssueStateBatch(this.db, this._hasOwnerIssueStateStarredCol, issueIds);
  }

  getOwnerIssueState(issueId: string): OwnerIssueStateRecord | null {
    if (!issueId || !this._hasOwnerIssueStateTable) return null;
    return queryOwnerIssueStateById(this.db, this._hasOwnerIssueStateStarredCol, issueId);
  }

  /**
   * Batched `GROUP BY ref_id` over `idx_inbox_console_unseen` returning the latest unseen
   * Owner inbox seq per issue, strictly excluding `payload.signal = 'quiet'`, `cc = 1`, and
   * undelivered/pre-due-cancelled rows (F03).
   */
  queryLatestUnreadSeqByIssue(issueIds?: readonly string[]): Map<string, number> {
    const { latestUnreadSeqs } = this.queryUnreadInfoByIssue(issueIds);
    return latestUnreadSeqs;
  }

  /**
   * Returns BOTH latest unseen seq per issue AND the set of issues that have an unseen delayed
   * delivery (`deliver_at > created_at AND console_seen_at IS NULL`) so delayed holes where
   * `seq <= lastReadSeq` still project a Console unread red-dot (F04).
   */
  queryUnreadInfoByIssue(issueIds?: readonly string[]): {
    latestUnreadSeqs: Map<string, number>;
    unseenDelayedIssues: Set<string>;
  } {
    if (issueIds?.length === 0) return { latestUnreadSeqs: new Map(), unseenDelayedIssues: new Set() };
    const col = this.resolveConsoleSeenCol();
    const cutoverAt = this.getUnreadCutoverAt();
    const key = `${col}:${issueIds !== undefined}`;
    let stmt = this.unreadStatements.get(key);
    if (!stmt) {
      stmt = this.prepareLatestUnreadSeqByIssue(col, issueIds !== undefined);
      this.unreadStatements.set(key, stmt);
    }
    const rows = (issueIds ? stmt.all(cutoverAt, JSON.stringify(issueIds)) : stmt.all(cutoverAt)) as unknown as Array<{
      ref_id: string | null;
      seq: number;
      is_delayed?: number;
    }>;
    const filterSet = issueIds !== undefined ? new Set(issueIds) : null;
    const latestUnreadSeqs = new Map<string, number>();
    const unseenDelayedIssues = new Set<string>();
    const foldRow = (refId: string | null, seq: number, isDelayed: boolean) => {
      if (!refId) return;
      if (filterSet && !filterSet.has(refId)) return;
      const prev = latestUnreadSeqs.get(refId);
      if (prev === undefined || seq > prev) {
        latestUnreadSeqs.set(refId, seq);
      }
      if (isDelayed) {
        unseenDelayedIssues.add(refId);
      }
    };
    for (const r of rows) {
      foldRow(r.ref_id, Number(r.seq), Number(r.is_delayed ?? 0) > 0);
    }
    if (!this.excludeClosedFromUnread && col === 'console_seen_at') {
      this.delayedUserInbox.sync(cutoverAt);
      if (this.delayedUserInbox.size > 0) {
        const nowMs = Date.now();
        for (const [seq, entry] of this.delayedUserInbox.entries()) {
          if (
            entry.consoleSeenAt !== null &&
            entry.consoleSeenAt < entry.deliverAt &&
            entry.deliverAt <= nowMs &&
            entry.deliverAt >= cutoverAt
          ) {
            foldRow(entry.refId, seq, true);
          }
        }
      }
    }
    return { latestUnreadSeqs, unseenDelayedIssues };
  }

  get consoleSeenCol(): 'console_seen_at' | 'drained_at' {
    return this._consoleSeenCol;
  }

  resolveConsoleSeenCol(): 'console_seen_at' | 'drained_at' {
    return this._consoleSeenCol;
  }

  resolveActorSelectCols(): string {
    return this._actorSelectCols;
  }

  get actorSelectCols(): string {
    return this._actorSelectCols;
  }

  getDataVersion(): number {
    const row = this.stmtDataVersion.get() as { data_version: number } | undefined;
    return Number(row?.data_version ?? 0);
  }

  getDbEpoch(): string | null {
    if (!this._stmtDbEpoch) {
      if (!this.stmtKernelMetaTableExists.get()) return null;
      this._stmtDbEpoch = this.db.prepare(`SELECT val FROM kernel_meta WHERE key = 'db_epoch' LIMIT 1`);
    }
    try {
      const row = this._stmtDbEpoch.get() as { val?: unknown } | undefined;
      return typeof row?.val === 'string' && row.val.trim().length > 0 ? row.val.trim() : null;
    } catch {
      return null;
    }
  }

  getLatestInboxSeq(): number {
    const row = this.stmtMaxInboxSeq.get() as { seq: number };
    return Number(row.seq);
  }

  getInboxCursorBaseAt(rawSeq: number): number {
    if (!Number.isFinite(rawSeq) || rawSeq <= 0) return 0;
    const seq = Math.trunc(rawSeq);
    const exact = this.stmtInboxBaseAtBySeq.get(seq) as { base_at: number } | undefined;
    if (exact) return Number(exact.base_at);
    const imm = this.stmtInboxFallbackImmediateBaseAt.get(seq) as { base_at: number } | undefined;
    if (imm && Number(imm.base_at) > 0) return Number(imm.base_at);
    const anyRow = this.stmtInboxFallbackAnyBaseAt.get(seq) as { base_at: number } | undefined;
    return Number(anyRow?.base_at ?? 0);
  }

  countShadowedDelayedInbox(rawSeq: number, baseAt?: number, now = Date.now()): number {
    if (!Number.isFinite(rawSeq) || rawSeq <= 1) return 0;
    const seq = Math.trunc(rawSeq);
    const effectiveBaseAt = baseAt ?? this.getInboxCursorBaseAt(seq);
    if (!Number.isFinite(effectiveBaseAt) || !Number.isFinite(now) || effectiveBaseAt >= now) {
      return 0;
    }
    const row = this.stmtCountShadowedDelayedInbox.get(seq, effectiveBaseAt, now) as { cnt: number };
    return Number(row.cnt);
  }

  resolveInboxFeedCursor(rawSeq: number, baseAt?: number, now = Date.now()): number {
    if (!Number.isFinite(rawSeq) || rawSeq <= 0) return 0;
    const seq = Math.trunc(rawSeq);
    const delayedRank = this.countShadowedDelayedInbox(seq, baseAt, now);
    return encodeFeedInboxCursor(seq, delayedRank);
  }

  getLatestFeedSeq(): number {
    const now = Date.now();
    const latestInbox = this.stmtLatestVisibleFeedInbox.get(now) as
      | { seq: number; base_at: number }
      | undefined;
    if (latestInbox) {
      return this.resolveInboxFeedCursor(Number(latestInbox.seq), Number(latestInbox.base_at), now);
    }
    const histRow = this.stmtMaxHistFeedRowid.get() as { rowid: number };
    return Number(histRow.rowid);
  }

  getRootActorId(): string {
    const row = this.stmtRootActorId.get() as { id: string } | undefined;
    return row?.id ?? 'root';
  }

  getLatestSyncSeq(): number {
    const row = this.stmtMaxSyncSeq.get() as { seq: number };
    return Number(row.seq);
  }

  getSyncMinSeq(): number {
    if (!this._stmtSyncMinSeqWithMeta && this.stmtKernelMetaTableExists.get()) {
      this._stmtSyncMinSeqWithMeta = tryPrepareStatement(
        this.db,
        `SELECT COALESCE((SELECT MIN(seq) FROM sync_actions), 0) AS min_seq,
                COALESCE((SELECT CAST(val AS INTEGER) FROM kernel_meta WHERE key = 'min_retained_sync_seq' LIMIT 1), 0) AS retained_seq`,
      );
    }
    if (this._stmtSyncMinSeqWithMeta) {
      try {
        const row = this._stmtSyncMinSeqWithMeta.get() as { min_seq?: number; retained_seq?: number } | undefined;
        const tableMin = Number(row?.min_seq ?? 0);
        const wm = Number(row?.retained_seq ?? 0);
        return Math.max(Number.isFinite(tableMin) ? tableMin : 0, Number.isFinite(wm) && wm > 0 ? wm : 0);
      } catch {
        // Fallback below if kernel_meta becomes unavailable
      }
    }
    if (!this._stmtSyncMinSeqOnly) {
      this._stmtSyncMinSeqOnly = tryPrepareStatement(
        this.db,
        `SELECT COALESCE(MIN(seq), 0) AS min_seq FROM sync_actions`,
      );
    }
    if (!this._stmtSyncMinSeqOnly) return 0;
    const row = this._stmtSyncMinSeqOnly.get() as { min_seq?: number } | undefined;
    const tableMin = Number(row?.min_seq ?? 0);
    return Number.isFinite(tableMin) ? tableMin : 0;
  }

  getMessagesMetaWatermarkParts(): MessagesMetaWatermarkParts {
    const r1 = this.stmtMaxMessagesMetaRowid.get() as { rowid: number };
    const r2 = this.stmtCountMessagesMeta.get() as { cnt: number };
    const r3 = this.stmtMaxMessageSyncSeq.get() as { seq: number };
    return {
      maxRowid: Number(r1.rowid),
      count: Number(r2.cnt),
      msgSyncSeq: Number(r3.seq),
    };
  }

  getActorRow(id: string): RoActorRow | null {
    const row = this.stmtActorById.get(id) as unknown as RoActorRow | undefined;
    return row ?? null;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  onClose(listener: () => void): () => void {
    if (this.closed) {
      listener();
      return () => {};
    }
    this.closeListeners.add(listener);
    return () => {
      this.closeListeners.delete(listener);
    };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const listener of this.closeListeners) {
      try {
        listener();
      } catch {
        // Best-effort cleanup
      }
    }
    this.closeListeners.clear();
    if (this.ownsDb) {
      this.db.close();
    }
  }
}

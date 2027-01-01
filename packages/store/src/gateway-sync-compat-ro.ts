import type { DatabaseSync } from 'node:sqlite';
import {
  getCachedPreparedStatement,
  getDbSchemaVersion,
  getTableColumns,
  hasTable,
  sqlPlaceholders,
  withPinnedDbSchema,
} from './db.ts';
import { buildRootBacklogState } from './queries-issues.ts';
import { inboxReceiptSelect } from './receipts-ro.ts';
import type { RawIssueProjectionRow } from './record-helpers.ts';
import {
  BOOTSTRAP_RECENT_EXITED_ACTOR_NAMES_SQL,
  buildAllIssuesBootstrapSql,
  buildBootstrapActiveActorsSql,
  buildIssueColumnVariants,
  buildOpenIssuesBootstrapSql,
  type RoActorRow,
} from './watermarks.ts';

export function hasReadyTodo(db: DatabaseSync, nowMs: number): boolean {
  const backlog = buildRootBacklogState(db, { nowMs });
  return backlog.hasIssues && Boolean(db.prepare(
    `SELECT 1 FROM issues i WHERE i.status = 'todo' AND ${backlog.backlogWhereSql} LIMIT 1`,
  ).get(...backlog.backlogWhereParams));
}

// actors.issue_id only carries the primary binding of a multi-issue delegation.
function syncActorColumns(db: DatabaseSync | null | undefined, columns: string): string {
  return !db || !hasTable(db, 'actor_issues') ? columns : `${columns},
    CASE WHEN actors.kind = 'worker' AND actors.status IN ('running', 'idle') THEN
      (SELECT json_group_array(issue_id) FROM actor_issues WHERE actor_id = actors.id)
    END AS boundIssuesJson`;
}

export interface BootstrapRawSnapshot {
  readonly activeActors: RoActorRow[];
  readonly recentExitedActorNames: Array<{ id: string; name: string }>;
  readonly issueRows: RawIssueProjectionRow[];
  readonly hasOlderIssues: boolean;
}

interface BootstrapSqlCacheEntry {
  schemaVersion: number;
  openIssuesSql: string;
  allIssuesSql: string;
}

const bootstrapSqlCacheByDb = new WeakMap<DatabaseSync, BootstrapSqlCacheEntry>();

function getBootstrapIssueSql(db: DatabaseSync): { openIssuesSql: string; allIssuesSql: string } {
  const sv = getDbSchemaVersion(db) ?? -1;
  const cached = bootstrapSqlCacheByDb.get(db);
  if (cached && sv >= 0 && cached.schemaVersion === sv) {
    return cached;
  }
  const issueCols = getTableColumns(db, 'issues');
  const variants = buildIssueColumnVariants({
    hasCreatedBy: issueCols.has('created_by'),
    hasOwnerSignal: issueCols.has('owner_signal') && issueCols.has('notify_at'),
    hasExposure: issueCols.has('owner_exposed_at'),
    hasLead: issueCols.has('lead_actor_id') && issueCols.has('lead_epoch'),
  });
  const entry: BootstrapSqlCacheEntry = {
    schemaVersion: sv,
    openIssuesSql: buildOpenIssuesBootstrapSql(variants.bootstrap, hasTable(db, 'owner_requests')),
    allIssuesSql: buildAllIssuesBootstrapSql(variants.bootstrap),
  };
  if (sv >= 0) bootstrapSqlCacheByDb.set(db, entry);
  return entry;
}

/**
 * Direct raw-row bootstrap snapshot for `/api/bootstrap`: skips the intermediate `mapRawIssueRow`
 * allocation (`DecodedIssueRecord`) and avoids fetching full actor columns / correlated `delegatedAt`
 * subqueries for historical exited actors when only `(id, name)` is needed for feed sender names.
 */
export function queryBootstrapRawSnapshot(
  db: DatabaseSync,
  opts: { includeClosed?: boolean; limit?: number; actorSelectCols?: string } = {},
): BootstrapRawSnapshot {
  return withPinnedDbSchema(db, () => {
    const includeClosed = opts.includeClosed ?? false;
    const defaultLimit = includeClosed ? 500 : 1000;
    const limit = Math.max(1, Math.min(opts.limit ?? defaultLimit, 5000));
    const actorSelectCols = opts.actorSelectCols ?? '*';
    const activeActorsSql = buildBootstrapActiveActorsSql(syncActorColumns(db, actorSelectCols));
    const activeActorsStmt = getCachedPreparedStatement(db, activeActorsSql) ?? db.prepare(activeActorsSql);
    const activeActors = activeActorsStmt.all() as unknown as RoActorRow[];

    const exitedNamesStmt =
      getCachedPreparedStatement(db, BOOTSTRAP_RECENT_EXITED_ACTOR_NAMES_SQL) ??
      db.prepare(BOOTSTRAP_RECENT_EXITED_ACTOR_NAMES_SQL);
    const recentExitedActorNames = exitedNamesStmt.all(64) as unknown as Array<{ id: string; name: string }>;

    const { openIssuesSql, allIssuesSql } = getBootstrapIssueSql(db);
    const issuesSql = includeClosed ? allIssuesSql : openIssuesSql;
    const issuesStmt = getCachedPreparedStatement(db, issuesSql) ?? db.prepare(issuesSql);
    const fetchedIssueRows = issuesStmt.all(limit + 1) as unknown as RawIssueProjectionRow[];
    const hasOlderIssues = fetchedIssueRows.length > limit;
    const issueRows = hasOlderIssues ? fetchedIssueRows.slice(0, limit) : fetchedIssueRows;

    return { activeActors, recentExitedActorNames, issueRows, hasOlderIssues };
  });
}

export interface SyncIssueDepEdgeRow {
  readonly issue_id: string;
  readonly blocked_by_id: string;
  readonly created_at: number;
}

export interface SyncIssueDepPairRow {
  readonly issue_id: string;
  readonly blocked_by_id: string;
}

export interface SyncInboxFeedExtraRow {
  readonly seq: number;
  readonly payload: string;
  readonly console_seen_at: number | null;
}

const SYNC_MIN_SEQ_SQL = `SELECT COALESCE(MIN(seq), 0) AS min_seq FROM sync_actions`;
const SYNC_MIN_SEQ_WITH_META_SQL = `SELECT
  COALESCE((SELECT MIN(seq) FROM sync_actions), 0) AS min_seq,
  COALESCE((SELECT CAST(val AS INTEGER) FROM kernel_meta WHERE key = 'min_retained_sync_seq' LIMIT 1), 0) AS retained_seq`;
const ALL_SYNC_ISSUE_DEPS_SQL = `SELECT issue_id, blocked_by_id, created_at FROM issue_deps ORDER BY created_at ASC`;

const SYNC_BATCH_CHUNK_SIZE = 500;
type SyncSqlBindValue = string | number | null | Uint8Array;

function querySyncChunks<T>(
  db: DatabaseSync | null | undefined,
  ids: readonly (string | number)[],
  buildSql: (placeholders: string) => string,
  optional = false,
  extraArgs: readonly SyncSqlBindValue[] = [],
): T[] {
  if (ids.length === 0 || !db || typeof db.prepare !== 'function') return [];
  const out: T[] = [];
  for (let i = 0; i < ids.length; i += SYNC_BATCH_CHUNK_SIZE) {
    const chunk = ids.slice(i, i + SYNC_BATCH_CHUNK_SIZE);
    const sql = buildSql(sqlPlaceholders(chunk.length));
    try {
      const stmt = chunk.length === 1 ? getCachedPreparedStatement(db, sql) : db.prepare(sql);
      if (!stmt) {
        if (!optional) throw new Error('Failed batch query');
        return out;
      }
      const rows = stmt.all(...chunk, ...extraArgs) as unknown as T[];
      for (const r of rows) out.push(r);
    } catch {
      if (!optional) throw new Error('Failed batch query');
      return out;
    }
  }
  return out;
}

export function querySyncMinSeq(db: DatabaseSync | null | undefined): number {
  if (!db || typeof db.prepare !== 'function') return 0;
  return withPinnedDbSchema(db, () => {
    const combinedStmt = getCachedPreparedStatement(db, SYNC_MIN_SEQ_WITH_META_SQL);
    if (combinedStmt) {
      try {
        const row = combinedStmt.get() as { min_seq?: number; retained_seq?: number } | undefined;
        const tableMin = Number(row?.min_seq ?? 0);
        const wm = Number(row?.retained_seq ?? 0);
        return Math.max(Number.isFinite(tableMin) ? tableMin : 0, Number.isFinite(wm) && wm > 0 ? wm : 0);
      } catch {
        // Fallback below if kernel_meta was dropped or unavailable
      }
    }
    const minStmt = getCachedPreparedStatement(db, SYNC_MIN_SEQ_SQL);
    if (!minStmt) return 0;
    const tableMin = Number((minStmt.get() as { min_seq?: number } | undefined)?.min_seq ?? 0);
    return Number.isFinite(tableMin) ? tableMin : 0;
  });
}

export function queryAllSyncIssueDeps(db: DatabaseSync | null | undefined): SyncIssueDepEdgeRow[] {
  if (!db || typeof db.prepare !== 'function') return [];
  const stmt = getCachedPreparedStatement(db, ALL_SYNC_ISSUE_DEPS_SQL);
  if (!stmt) return [];
  return stmt.all() as unknown as SyncIssueDepEdgeRow[];
}

export function batchLoadSyncInboxFeedExtras(
  db: DatabaseSync | null | undefined,
  seqs: readonly number[],
  consoleSeenCol: string,
): SyncInboxFeedExtraRow[] {
  return querySyncChunks<SyncInboxFeedExtraRow>(
    db,
    seqs,
    (ph) => `SELECT seq, payload, ${consoleSeenCol} AS console_seen_at FROM inbox WHERE seq IN (${ph})`,
    true,
  );
}

export function batchLoadSyncIssuesByIds<T = Record<string, unknown>>(
  db: DatabaseSync | null | undefined,
  issueIds: readonly string[],
): T[] {
  return querySyncChunks<T>(
    db,
    issueIds,
    (ph) => `SELECT i.* FROM issues i WHERE i.id IN (${ph})`,
    false,
  );
}

export function batchLoadSyncIssueDepsByIds(
  db: DatabaseSync | null | undefined,
  issueIds: readonly string[],
): SyncIssueDepPairRow[] {
  return querySyncChunks<SyncIssueDepPairRow>(
    db,
    issueIds,
    (ph) => `SELECT issue_id, blocked_by_id FROM issue_deps WHERE issue_id IN (${ph}) ORDER BY created_at ASC`,
    true,
  );
}

export function batchLoadSyncInboxRowsBySeqs<T = Record<string, unknown>>(
  db: DatabaseSync | null | undefined,
  seqs: readonly number[],
  consoleSeenCol: string,
): T[] {
  if (seqs.length === 0 || !db || typeof db.prepare !== 'function') return [];
  const receiptSelect = inboxReceiptSelect(db);
  return querySyncChunks<T>(
    db,
    seqs,
    (ph) =>
      `SELECT seq, target_actor_id, sender_id, kind, ref_id, payload, created_at, deliver_at, drained_at, ${receiptSelect}, ${consoleSeenCol} AS console_seen_at FROM inbox WHERE seq IN (${ph})`,
    true,
  );
}

export function batchLoadSyncMessageMetaByIds<T = Record<string, unknown>>(
  db: DatabaseSync | null | undefined,
  messageIds: readonly string[],
): T[] {
  return querySyncChunks<T>(
    db,
    messageIds,
    (ph) => `SELECT id, actor_id, role, kind, summary, trace_id, created_at, meta FROM messages_meta WHERE id IN (${ph})`,
    true,
  );
}

/** Return Owner-visible outbound report inbox seqs for settled turns.
 *
 * Reports are stored in `inbox` and can be posted before their turn's
 * `messages_meta` row is committed. The bounded turn-id lookup lets the Kernel
 * append a second inbox sync action after settlement so connected clients
 * rehydrate the same message with its now-persisted trace metadata.
 */
export function batchLoadSyncOwnerReportSeqsByTurnIds(
  db: DatabaseSync | null | undefined,
  turnIds: readonly string[],
  opts: { senderId?: string; sinceCreatedAt?: number } = {},
): number[] {
  const senderId = typeof opts.senderId === 'string' ? opts.senderId.trim() : '';
  const senderIds = senderId && senderId !== 'root' ? [senderId, 'root'] : senderId ? [senderId] : [];
  const sinceCreatedAt = Number.isFinite(opts.sinceCreatedAt) ? Math.max(0, Number(opts.sinceCreatedAt)) : undefined;
  const extraArgs: SyncSqlBindValue[] = [...senderIds, ...(sinceCreatedAt !== undefined ? [sinceCreatedAt] : [])];
  return querySyncChunks<{ seq?: unknown }>(
    db,
    turnIds,
    (ph) => `SELECT seq FROM inbox
             WHERE target_actor_id = 'user'
               AND json_valid(payload)
               AND json_extract(payload, '$.turnId') IN (${ph})
               ${senderIds.length > 0 ? `AND sender_id IN (${senderIds.map(() => '?').join(', ')})` : ''}
               ${sinceCreatedAt !== undefined ? 'AND created_at >= ?' : ''}
               AND COALESCE(json_extract(payload, '$.cc'), 0) != 1
             ORDER BY seq ASC`,
    true,
    extraArgs,
  ).map((row) => Number(row.seq)).filter((seq) => Number.isSafeInteger(seq) && seq > 0);
}

export function batchLoadSyncActorsByIds<T = Record<string, unknown>>(
  db: DatabaseSync | null | undefined,
  actorIds: readonly string[],
  actorSelectCols = '*',
): T[] {
  return querySyncChunks<T>(
    db,
    actorIds,
    (ph) => `SELECT ${syncActorColumns(db, actorSelectCols)} FROM actors WHERE id IN (${ph})`,
    false,
  );
}

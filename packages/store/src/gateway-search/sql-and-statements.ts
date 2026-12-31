import type { DatabaseSync } from 'node:sqlite';
import { tryPrepareStatement } from '../db.ts';
import { ownerInboxSqlPredicate } from '../owner-inbox.ts';
import type { PreparedSearchStatements } from './types.ts';

export const ISSUE_COLS = 'id, num, title, body, status, priority, updated_at';
export const INBOX_COLS = 'seq, target_actor_id, sender_id, kind, ref_id, payload, created_at';
export const DELIV_COLS =
  'source_kind, source_id, file_n, file_path, file_name, file_format, file_role, message_id, from_actor, at, from_feed, title';
export const MSG_COLS = 'id, actor_id, kind, summary, created_at, meta';

export const ISSUE_ALIASED = ISSUE_COLS.replaceAll(/\b(\w+)\b/g, 'i.$1');
export const INBOX_ALIASED = INBOX_COLS.replaceAll(/\b(\w+)\b/g, 'ib.$1');
export const DELIV_ALIASED = DELIV_COLS.replaceAll(/\b(\w+)\b/g, 'd.$1');
export const MSG_ALIASED = MSG_COLS.replaceAll(/\b(\w+)\b/g, 'm.$1');

function inboxPayloadActiveGuardSql(alias = ''): string {
  const p = alias ? `${alias}.` : '';
  return `((instr(${p}payload, '"cc"') = 0 AND instr(${p}payload, 'cancelled') = 0 AND instr(${p}payload, '\\u') = 0) OR NOT json_valid(${p}payload) OR (COALESCE(json_extract(${p}payload, '$.cc'), 0) != 1 AND COALESCE(json_extract(${p}payload, '$.cancelled'), 0) != 1 AND COALESCE(json_extract(${p}payload, '$._schedule.cancelled'), 0) != 1))`;
}

export function inboxBaseWhereSql(alias = ''): string {
  const p = alias ? `${alias}.` : '';
  return `${p}kind NOT IN ('idle_sweep', 'issue.read') AND NOT (${p}drained_at IS NOT NULL AND ${p}drained_at < ${p}deliver_at) AND ${inboxPayloadActiveGuardSql(alias)}`;
}

/**
 * Search-path equivalent of `FEED_INBOX_WHERE` with cheap column checks first and an
 * `instr`-guarded JSON predicate so normal payloads skip `json_valid` / `json_extract`.
 */
export function consoleFeedInboxSearchFilterSql(alias = ''): string {
  const p = alias ? `${alias}.` : '';
  return `((${ownerInboxSqlPredicate(alias)} OR (${p}target_actor_id = 'user' AND ${p}kind NOT IN ('alarm', 'idle_sweep', 'wait.satisfied'))) AND ${p}kind NOT IN ('issue.read', 'issue.request') AND (${p}deliver_at <= ${p}created_at OR ${p}deliver_at <= CAST(unixepoch('subsec') * 1000 AS INTEGER)) AND NOT (${p}drained_at IS NOT NULL AND ${p}drained_at < ${p}deliver_at) AND ${inboxPayloadActiveGuardSql(alias)})`;
}

/**
 * Ranks pure `inbox_fts_v2` matches by BM25 + recency in a bounded `LIMIT ? OFFSET ?`
 * window before touching `inbox.payload`. The `LEFT JOIN` keeps row-count accounting
 * intact for window exhaustion detection while nulling filtered-out rows so rejected
 * multi-KB payloads are never materialized across the SQLite boundary.
 */
export function buildWindowedInboxFtsSql(filterWhereSql: string): string {
  return `SELECT f.__search_rowid, f.__search_rank, ${INBOX_ALIASED}
    FROM (
      SELECT inbox_fts_v2.rowid AS __search_rowid,
             bm25(inbox_fts_v2, 1.0, 1.0, 6.0, 1.0, 2.0) AS __search_rank
      FROM inbox_fts_v2
      WHERE inbox_fts_v2 MATCH ?
      ORDER BY __search_rank, inbox_fts_v2.rowid DESC
      LIMIT ? OFFSET ?
    ) f
    LEFT JOIN inbox ib ON ib.seq = f.__search_rowid AND (${filterWhereSql})`;
}
export const INBOX_BASE_WHERE = inboxBaseWhereSql();
export const MSG_BASE_WHERE = `role != 'tool' AND kind NOT IN ('tool', 'tool_result', 'tool_call', 'tool_output', 'command', 'note-files')`;

/**
 * Builds an FTS5 candidate query with SQLite doing relevance ranking before the result limit.
 * The former rowid-ended window made every match between the newest and oldest slices
 * invisible once a common term occurred more than a few hundred times. Keeping the rank and
 * rowid as private projections avoids changing any public search row shape. Candidate joins
 * and predicates stay inside the FTS subquery so visibility and temporal filters apply first.
 */
export function buildBoundedFtsSql(opts: {
  ftsTable: string;
  bm25Weights: string;
  projectedCols: string;
  resultJoinSql: string;
  candidateJoinSql?: string;
  candidateWhereSql?: string | null;
}): string {
  const candidateJoin = opts.candidateJoinSql ? ` ${opts.candidateJoinSql}` : '';
  const candidateWhere = opts.candidateWhereSql ? ` AND (${opts.candidateWhereSql})` : '';
  // Keep the FTS coroutine as the outer side of the result join. A planner may otherwise
  // choose a full scan of the projected content table after ANALYZE, even though the join
  // key is the INTEGER PRIMARY KEY rowid.
  const resultJoin = opts.resultJoinSql.replace(/^JOIN\b/i, 'CROSS JOIN');
  return `SELECT ${opts.projectedCols}, f.__search_rank, f.__search_rowid
    FROM (
      SELECT ${opts.ftsTable}.rowid AS __search_rowid,
             bm25(${opts.ftsTable}, ${opts.bm25Weights}) AS __search_rank
      FROM ${opts.ftsTable}${candidateJoin}
      WHERE ${opts.ftsTable} MATCH ?${candidateWhere}
      ORDER BY __search_rank, ${opts.ftsTable}.rowid DESC
      LIMIT ?
    ) f ${resultJoin}`;
}

/**
 * FTS5 v2 SQL for notes/compact and non-note messages. `kind` column weight is 0.0 in
 * `bm25(...)` so `note` vs `compact` IDF never skews ranking.
 */
export const SEARCH_NOTES_FTS_V2_SQL = buildBoundedFtsSql({
  ftsTable: 'messages_meta_fts_v2',
  bm25Weights: '15.0, 0.0, 1.0, 2.0',
  projectedCols: MSG_ALIASED,
  candidateJoinSql: 'JOIN messages_meta m_candidate ON m_candidate.rowid = messages_meta_fts_v2.rowid',
  candidateWhereSql: `m_candidate.role != 'tool' AND m_candidate.kind NOT IN ('tool', 'tool_result', 'tool_call', 'tool_output', 'command', 'note-files') AND m_candidate.kind IN ('note', 'compact')`,
  resultJoinSql: 'JOIN messages_meta m ON m.rowid = f.__search_rowid',
});

export const SEARCH_MESSAGES_FTS_V2_SQL = buildBoundedFtsSql({
  ftsTable: 'messages_meta_fts_v2',
  bm25Weights: '15.0, 0.0, 1.0, 2.0',
  projectedCols: MSG_ALIASED,
  candidateJoinSql: 'JOIN messages_meta m_candidate ON m_candidate.rowid = messages_meta_fts_v2.rowid',
  candidateWhereSql: `m_candidate.role != 'tool' AND m_candidate.kind NOT IN ('tool', 'tool_result', 'tool_call', 'tool_output', 'command', 'note-files') AND m_candidate.kind NOT IN ('note', 'compact') AND m_candidate.id NOT LIKE 'inbox:%'`,
  resultJoinSql: 'JOIN messages_meta m ON m.rowid = f.__search_rowid',
});

export function wrapNotesFtsMatchQuery(queryStr: string): string {
  return `kind : ("note" OR "compact") AND (${queryStr})`;
}

export function wrapSystemPinNoteFtsMatchQuery(queryStr: string): string {
  return `kind : "note" AND (${queryStr})`;
}

export function wrapMessagesFtsMatchQuery(queryStr: string): string {
  return `(${queryStr}) NOT kind : ("note" OR "compact") NOT id : ^"inbox"`;
}

export const SCOPE_WEIGHTS = {
  issues: 1.02,
  notes: 1.04,
  docs: 1.01,
  inbox: 1.0,
  memories: 1.0,
  deliverables: 0.99,
  messages: 0.98,
} as const;

export function prepareSearchStatements(db: DatabaseSync): PreparedSearchStatements {
  const buildIssueFts = () =>
    tryPrepareStatement(
      db,
      buildBoundedFtsSql({
        ftsTable: 'issues_fts_v2',
        bm25Weights: '10.0, 5.0, 1.0',
        projectedCols: ISSUE_ALIASED,
        resultJoinSql: 'JOIN issues i ON i.rowid = f.__search_rowid',
      }),
    );
  const buildInboxFts = () =>
    tryPrepareStatement(
      db,
      buildBoundedFtsSql({
        ftsTable: 'inbox_fts_v2',
        bm25Weights: '1.0, 1.0, 6.0, 1.0, 2.0',
        projectedCols: INBOX_ALIASED,
        candidateJoinSql: 'JOIN inbox ib_candidate ON ib_candidate.seq = inbox_fts_v2.rowid',
        candidateWhereSql: inboxBaseWhereSql('ib_candidate'),
        resultJoinSql: 'JOIN inbox ib ON ib.seq = f.__search_rowid',
      }),
    );
  const buildDeliverablesFts = (includeRemoved: boolean) =>
    tryPrepareStatement(
      db,
      buildBoundedFtsSql({
        ftsTable: 'deliverables_fts_v3',
        bm25Weights: '10.0, 5.0, 2.0, 1.0',
        projectedCols: DELIV_ALIASED,
        candidateJoinSql: 'JOIN deliverables d_candidate ON d_candidate.rowid = deliverables_fts_v3.rowid',
        candidateWhereSql: includeRemoved ? null : 'd_candidate.removed_from_source = 0',
        resultJoinSql: 'JOIN deliverables d ON d.rowid = f.__search_rowid',
      }),
    );
  const stmtSearchDeliverablesFtsV3Active = buildDeliverablesFts(false);
  const stmtSearchDeliverablesFtsV3All = buildDeliverablesFts(true);
  const stmtSearchDeliverablesLikeActive = tryPrepareStatement(
    db,
    `SELECT ${DELIV_COLS} FROM deliverables WHERE (title LIKE ? ESCAPE '\\' OR file_name LIKE ? ESCAPE '\\' OR file_path LIKE ? ESCAPE '\\' OR source_id LIKE ? ESCAPE '\\' OR from_actor LIKE ? ESCAPE '\\') AND removed_from_source = 0 ORDER BY at DESC LIMIT ?`,
  );
  const stmtSearchDeliverablesLikeAll = tryPrepareStatement(
    db,
    `SELECT ${DELIV_COLS} FROM deliverables WHERE title LIKE ? ESCAPE '\\' OR file_name LIKE ? ESCAPE '\\' OR file_path LIKE ? ESCAPE '\\' OR source_id LIKE ? ESCAPE '\\' OR from_actor LIKE ? ESCAPE '\\' ORDER BY at DESC LIMIT ?`,
  );
  return {
    stmtSearchIssuesFtsV2: buildIssueFts(),
    stmtSearchIssuesLike: db.prepare(
      `SELECT ${ISSUE_COLS} FROM issues WHERE id LIKE ? ESCAPE '\\' OR title LIKE ? ESCAPE '\\' OR body LIKE ? ESCAPE '\\' ORDER BY updated_at DESC LIMIT ?`,
    ),
    stmtSearchInboxFtsV2: buildInboxFts(),
    stmtSearchInboxFtsV2Windowed: tryPrepareStatement(
      db,
      buildWindowedInboxFtsSql(inboxBaseWhereSql('ib')),
    ),
    stmtSearchInboxLike: db.prepare(
      `SELECT ${INBOX_COLS} FROM inbox WHERE ${INBOX_BASE_WHERE} AND (payload LIKE ? ESCAPE '\\' OR ref_id LIKE ? ESCAPE '\\' OR sender_id LIKE ? ESCAPE '\\') ORDER BY created_at DESC LIMIT ?`,
    ),
    stmtSearchDeliverablesFtsV3: stmtSearchDeliverablesFtsV3Active ?? stmtSearchDeliverablesFtsV3All,
    stmtSearchDeliverablesFtsV3All,
    stmtSearchDeliverablesLike: stmtSearchDeliverablesLikeActive ?? stmtSearchDeliverablesLikeAll,
    stmtSearchDeliverablesLikeAll,
    deliverablesHasRemovedColumn: stmtSearchDeliverablesLikeActive !== null,
    stmtSearchNotesFtsV2: tryPrepareStatement(db, SEARCH_NOTES_FTS_V2_SQL),
    stmtSearchNotesLike: db.prepare(
      `SELECT ${MSG_COLS} FROM messages_meta WHERE ${MSG_BASE_WHERE} AND kind IN ('note', 'compact') AND (id LIKE ? ESCAPE '\\' OR summary LIKE ? ESCAPE '\\' OR actor_id LIKE ? ESCAPE '\\' OR meta LIKE ? ESCAPE '\\') ORDER BY created_at DESC LIMIT ?`,
    ),
    stmtSearchMessagesFtsV2: tryPrepareStatement(db, SEARCH_MESSAGES_FTS_V2_SQL),
    stmtSearchMessagesLike: db.prepare(
      `SELECT ${MSG_COLS} FROM messages_meta WHERE ${MSG_BASE_WHERE} AND kind NOT IN ('note', 'compact') AND id NOT LIKE 'inbox:%' AND (summary LIKE ? ESCAPE '\\' OR kind LIKE ? ESCAPE '\\' OR actor_id LIKE ? ESCAPE '\\' OR meta LIKE ? ESCAPE '\\') ORDER BY created_at DESC LIMIT ?`,
    ),
  };
}

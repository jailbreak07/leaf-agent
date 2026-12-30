import type { StatementSync } from 'node:sqlite';
import {
  buildLexicalFtsQuery,
  escapeLikePattern,
} from '../../../platform/src/index.ts';
import { hasTable, readDbVersionSnapshot } from '../db.ts';
import { issueListStatusFilter } from '../issue-list-status.ts';
import { CLOSED_ISSUE_SQL } from '../issue-status.ts';
import { HANDLED_INBOX_WHERE, HANDLED_ISSUE_WHERE } from '../inbox-hot-paths.ts';
import type { RawIssueProjectionRow } from '../record-helpers.ts';
import type { ReadOnlyStoreContext } from '../watermarks.ts';

const MAX_SEARCH_TOKENS = 24;
const MAX_ISSUE_COUNT_CACHE_ENTRIES = 64;

interface IssueCountCacheState {
  dv: number;
  sv: number;
  tc: number;
  counts: Map<string, number>;
}

const issueCountCacheByDb = new WeakMap<ReadOnlyStoreContext['db'], IssueCountCacheState>();

export interface RoIssueListFilter {
  state?: 'open' | 'active' | 'closed' | 'handled' | 'all' | 'todo' | 'doing' | 'done' | 'cancelled';
  status?: string;
  sort?: 'priority' | 'updated';
  q?: string;
  assignee?: string;
  parent?: string;
  cursor?: number;
  limit?: number;
  /** When true, selects and returns full `body` on list items (default false). */
  includeBody?: boolean;
}

export interface RoIssueListQueryResult {
  at: number;
  counts: { open: number; closed: number };
  rows: RawIssueProjectionRow[];
  more: boolean;
  offset: number;
  limit: number;
  total: number;
}

export function queryIssueListPage(
  ctx: ReadOnlyStoreContext,
  filter: RoIssueListFilter = {},
): RoIssueListQueryResult {
  if (ctx.db.isTransaction) return readIssueListPage(ctx, filter);
  ctx.db.exec('BEGIN');
  try {
    const page = readIssueListPage(ctx, filter);
    ctx.db.exec('COMMIT');
    return page;
  } catch (err) {
    if (ctx.db.isTransaction) ctx.db.exec('ROLLBACK');
    throw err;
  }
}

function readIssueListPage(ctx: ReadOnlyStoreContext, filter: RoIssueListFilter): RoIssueListQueryResult {
  const stateFilter = (filter.status ?? filter.state ?? 'open').trim().toLowerCase();
  const limit = Math.max(1, Math.min(filter.limit ?? 50, 500));
  const offset = Math.max(0, filter.cursor ?? 0);
  const q = filter.q?.trim() ?? '';

  const where: string[] = [];
  const params: (string | number)[] = [];

  const fromSql = 'issues i';
  let orderSql = 'ORDER BY i.priority ASC, i.updated_at DESC, i.num DESC';

  if (stateFilter === 'handled') {
    where.push(`NOT (i.status NOT IN ${CLOSED_ISSUE_SQL} AND EXISTS (SELECT 1 FROM owner_requests r WHERE r.issue_id=i.id AND r.resolved_at IS NULL))`);
    // Build one set of qualifying IDs. IN deduplicates matches across both sources.
    where.push(`i.id IN (
      SELECT id FROM issues WHERE ${HANDLED_ISSUE_WHERE}
      UNION ALL
      SELECT ib.ref_id FROM inbox ib WHERE ib.ref_id IS NOT NULL AND ${HANDLED_INBOX_WHERE}
    )`);
    orderSql = 'ORDER BY i.updated_at DESC, i.num DESC';
  } else {
    const status = issueListStatusFilter(stateFilter, { onUnknown: 'empty' });
    if (status.sql) where.push(status.sql);
    params.push(...status.params);
  }

  if (filter.sort === 'updated') {
    orderSql = 'ORDER BY i.updated_at DESC, i.num DESC';
  } else if (filter.sort === 'priority') {
    orderSql = 'ORDER BY i.priority ASC, i.updated_at DESC, i.num DESC';
  }

  if (filter.assignee) {
    where.push(`i.assignee_id = ?`);
    params.push(filter.assignee);
  }
  if (filter.parent) {
    where.push(`i.parent_id = ?`);
    params.push(filter.parent);
  }

  const selectCols =
    filter.includeBody === true ? ctx.aliasedIssueSelectCols : ctx.aliasedIssueListSelectCols;

  const snap = readDbVersionSnapshot(ctx.db);
  let countCache: Map<string, number> | null = null;
  if (snap) {
    let entry = issueCountCacheByDb.get(ctx.db);
    if (!entry || entry.dv !== snap.dataVersion || entry.sv !== snap.schemaVersion || entry.tc !== snap.totalChanges) {
      entry = {
        dv: snap.dataVersion,
        sv: snap.schemaVersion,
        tc: snap.totalChanges,
        counts: new Map<string, number>(),
      };
      issueCountCacheByDb.set(ctx.db, entry);
    }
    countCache = entry.counts;
  }

  const runIssuePage = (
    curFrom: string,
    curWhere: readonly string[],
    curParams: readonly (string | number)[],
    curOrder: string,
  ): { allRows: RawIssueProjectionRow[]; total: number } => {
    const whereSql = curWhere.length > 0 ? `WHERE ${curWhere.join(' AND ')}` : '';
    const listSql = `SELECT ${selectCols} FROM ${curFrom} ${whereSql} ${curOrder} LIMIT ? OFFSET ?`;
    const allRows = ctx.db
      .prepare(listSql)
      .all(...curParams, limit + 1, offset) as unknown as RawIssueProjectionRow[];
    const countSql = `SELECT COUNT(*) AS cnt FROM ${curFrom} ${whereSql}`;
    const cacheKey = countCache ? `${countSql}\0${JSON.stringify(curParams)}` : '';
    if (countCache) {
      const cachedTotal = countCache.get(cacheKey);
      if (cachedTotal !== undefined) {
        return { allRows, total: cachedTotal };
      }
    }
    const countRow = ctx.db
      .prepare(countSql)
      .get(...curParams) as { cnt: number };
    const total = Number(countRow.cnt);
    if (countCache) {
      if (countCache.size >= MAX_ISSUE_COUNT_CACHE_ENTRIES && !countCache.has(cacheKey)) {
        const oldest = countCache.keys().next().value;
        if (oldest !== undefined) countCache.delete(oldest);
      }
      countCache.set(cacheKey, total);
    }
    return { allRows, total };
  };

  let pageResult: { allRows: RawIssueProjectionRow[]; total: number } | null = null;
  if (q) {
    const lexicalFts = buildLexicalFtsQuery(q);
    if (lexicalFts && hasTable(ctx.db, 'issues_fts_v2')) {
      try {
        pageResult = runIssuePage(
          'issues_fts_v2 f JOIN issues i ON i.rowid = f.rowid',
          [...where, 'issues_fts_v2 MATCH ?'],
          [...params, lexicalFts],
          'ORDER BY bm25(issues_fts_v2, 10.0, 5.0, 1.0), i.updated_at DESC',
        );
      } catch {
        pageResult = null;
      }
    }
    if (!pageResult) {
      const likeWhere = [...where];
      const likeParams = [...params];
      const tokens = [...new Set(q.split(/\s+/).filter(Boolean))].slice(0, MAX_SEARCH_TOKENS);
      for (const tok of tokens) {
        const pat = escapeLikePattern(tok);
        likeWhere.push(`(i.id LIKE ? ESCAPE '\\' OR i.title LIKE ? ESCAPE '\\' OR i.body LIKE ? ESCAPE '\\')`);
        likeParams.push(pat, pat, pat);
      }
      pageResult = runIssuePage(fromSql, likeWhere, likeParams, orderSql);
    }
  } else {
    pageResult = runIssuePage(fromSql, where, params, orderSql);
  }

  const allRows = pageResult.allRows;
  const more = allRows.length > limit;
  const rows = more ? allRows.slice(0, limit) : allRows;
  const countRow = { cnt: pageResult.total };
  const stateCounts = ctx.stmtCountIssuesByState.get() as {
    open_cnt: number;
    closed_cnt: number;
    total_cnt: number;
  };

  return {
    at: ctx.getLatestSyncSeq(),
    counts: {
      open: Number(stateCounts.open_cnt),
      closed: Number(stateCounts.closed_cnt),
    },
    rows,
    more,
    offset,
    limit,
    total: Number(countRow.cnt),
  };
}

export function queryIssueRowByIdOrNum(
  stmtById: StatementSync,
  stmtByNum: StatementSync,
  idOrNum: string,
): RawIssueProjectionRow | null {
  const trimmed = idOrNum.trim();
  if (!trimmed) return null;
  let row = stmtById.get(trimmed) as unknown as RawIssueProjectionRow | undefined;
  if (!row) {
    const numMatch = /^I?(\d+)$/i.exec(trimmed);
    if (numMatch) {
      row = stmtByNum.get(Number.parseInt(numMatch[1]!, 10)) as unknown as RawIssueProjectionRow | undefined;
    }
  }
  return row ?? null;
}

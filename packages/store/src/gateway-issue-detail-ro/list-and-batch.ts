import { buildLexicalFtsQuery, escapeLikePattern } from '../../../platform/src/index.ts';
import { hasTable, sqlPlaceholders } from '../db.ts';
import {
  batchLoadIssueDeps,
  projectIssueListItem,
  queryIssueListPage,
  type ProjectedIssueListItem,
  type RoIssueListFilter,
} from '../gateway-issues-ro.ts';
import { HANDLED_INBOX_WHERE, HANDLED_ISSUE_WHERE } from '../inbox-hot-paths.ts';
import { issueListStatusFilter } from '../issue-list-status.ts';
import { CLOSED_ISSUE_SQL } from '../issue-status.ts';
import { batchLoadOpenOwnerRequests, buildOwnerIssueStateProjection } from '../owner-rail-ro.ts';
import type { RawIssueProjectionRow } from '../record-helpers.ts';
import type { ReadOnlyStoreContext } from '../watermarks.ts';
import {
  MAX_BATCH_ISSUE_SUMMARY_IDS,
  type RoIssueBatchFilter,
  type WireIssueListResult,
} from './types.ts';

export function projectIssueListRows(
  ctx: ReadOnlyStoreContext,
  openIssueIds: ReadonlySet<string>,
  rows: readonly RawIssueProjectionRow[],
  includeBody: boolean,
): ProjectedIssueListItem[] {
  if (rows.length === 0) return [];
  const rootId = ctx.getRootActorId();
  const pageIds = rows.map((r) => r.id);
  const { blockedByMap, blocksMap } = batchLoadIssueDeps(ctx.db, pageIds);
  const ownerStates = ctx.batchLoadOwnerIssueState(pageIds);
  const { latestUnreadSeqs, unseenDelayedIssues } = ctx.queryUnreadInfoByIssue(pageIds);
  const openReqsByIssue = batchLoadOpenOwnerRequests(ctx.db, pageIds);
  return rows.map((row) => {
    const item = projectIssueListItem(row, rootId, openIssueIds, blockedByMap, blocksMap, { includeBody });
    const openReqCount = openReqsByIssue.get(row.id)?.length ?? 0;
    return {
      ...item,
      ...buildOwnerIssueStateProjection(
        item,
        ownerStates.get(row.id),
        latestUnreadSeqs.get(row.id),
        openReqCount,
        unseenDelayedIssues.has(row.id),
      ),
    };
  });
}

export function listIssuesPage(
  ctx: ReadOnlyStoreContext,
  getOpenIssueIds: () => ReadonlySet<string>,
  filter: RoIssueListFilter = {},
): WireIssueListResult {
  const includeBody = filter.includeBody === true;
  const page = queryIssueListPage(ctx, filter);
  const issues = projectIssueListRows(ctx, getOpenIssueIds(), page.rows, includeBody);
  const next = page.more ? String(page.offset + page.limit) : null;
  return { at: page.at, counts: page.counts, issues, more: page.more, next, cursor: next, total: page.total };
}

export function listIssuesByIdsWithSnapshot(
  ctx: ReadOnlyStoreContext,
  getOpenIssueIds: () => ReadonlySet<string>,
  filter: RoIssueBatchFilter,
): WireIssueListResult {
  const run = (): WireIssueListResult => listIssuesByIdsInSnapshot(ctx, getOpenIssueIds, filter);
  if (ctx.db.isTransaction) return run();
  ctx.db.exec('BEGIN');
  try {
    const result = run();
    ctx.db.exec('COMMIT');
    return result;
  } catch (err) {
    if (ctx.db.isTransaction) ctx.db.exec('ROLLBACK');
    throw err;
  }
}

function listIssuesByIdsInSnapshot(
  ctx: ReadOnlyStoreContext,
  getOpenIssueIds: () => ReadonlySet<string>,
  filter: RoIssueBatchFilter,
): WireIssueListResult {
  const requestedIds: string[] = [];
  const seenIds = new Set<string>();
  for (const raw of filter.ids) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed || seenIds.has(trimmed)) continue;
    seenIds.add(trimmed);
    requestedIds.push(trimmed);
    if (requestedIds.length >= MAX_BATCH_ISSUE_SUMMARY_IDS) break;
  }

  const stateCounts = ctx.stmtCountIssuesByState.get() as {
    open_cnt: number;
    closed_cnt: number;
    total_cnt: number;
  };
  const counts = {
    open: Number(stateCounts.open_cnt),
    closed: Number(stateCounts.closed_cnt),
  };
  const at = ctx.getLatestSyncSeq();
  if (requestedIds.length === 0) {
    return { at, counts, issues: [], more: false, next: null, cursor: null, total: 0 };
  }

  const stateFilter = (filter.status ?? filter.state ?? 'all').trim().toLowerCase();
  const where: string[] = [];
  const params: (string | number)[] = [];

  if (stateFilter === 'handled') {
    where.push(`NOT (i.status NOT IN ${CLOSED_ISSUE_SQL} AND EXISTS (SELECT 1 FROM owner_requests r WHERE r.issue_id=i.id AND r.resolved_at IS NULL))`);
    where.push(`i.id IN (
      SELECT id FROM issues WHERE ${HANDLED_ISSUE_WHERE}
      UNION ALL
      SELECT ib.ref_id FROM inbox ib WHERE ib.ref_id IS NOT NULL AND ${HANDLED_INBOX_WHERE}
    )`);
  } else {
    const status = issueListStatusFilter(stateFilter, { onUnknown: 'empty' });
    if (status.sql === '1 = 0') {
      return { at, counts, issues: [], more: false, next: null, cursor: null, total: 0 };
    }
    if (status.sql) where.push(status.sql);
    params.push(...status.params);
  }

  if (filter.assignee) {
    where.push(`i.assignee_id = ?`);
    params.push(filter.assignee);
  }
  if (filter.parent) {
    where.push(`i.parent_id = ?`);
    params.push(filter.parent);
  }

  const includeBody = filter.includeBody === true;
  const selectCols = includeBody ? ctx.aliasedIssueSelectCols : ctx.aliasedIssueListSelectCols;
  const q = filter.q?.trim() ?? '';

  const runBatchQuery = (
    idColumn: 'i.id' | 'i.num',
    idValues: readonly (string | number)[],
  ): RawIssueProjectionRow[] => {
    if (idValues.length === 0) return [];
    const idPredicate = `${idColumn} IN (${sqlPlaceholders(idValues.length)})`;
    if (q) {
      const lexicalFts = buildLexicalFtsQuery(q);
      if (lexicalFts && hasTable(ctx.db, 'issues_fts_v2')) {
        try {
          const ftsWhere = [idPredicate, ...where, 'issues_fts_v2 MATCH ?'];
          return ctx.db
            .prepare(
              `SELECT ${selectCols}
               FROM issues_fts_v2 f JOIN issues i ON i.rowid = f.rowid
               WHERE ${ftsWhere.join(' AND ')}`,
            )
            .all(...idValues, ...params, lexicalFts) as unknown as RawIssueProjectionRow[];
        } catch {
          // Fall through to LIKE matching when FTS query cannot execute
        }
      }
      const likeWhere = [idPredicate, ...where];
      const likeParams: (string | number)[] = [...idValues, ...params];
      const tokens = [...new Set(q.split(/\s+/).filter(Boolean))].slice(0, 24);
      for (const tok of tokens) {
        const pat = escapeLikePattern(tok);
        likeWhere.push(`(i.id LIKE ? ESCAPE '\\' OR i.title LIKE ? ESCAPE '\\' OR i.body LIKE ? ESCAPE '\\')`);
        likeParams.push(pat, pat, pat);
      }
      return ctx.db
        .prepare(`SELECT ${selectCols} FROM issues i WHERE ${likeWhere.join(' AND ')}`)
        .all(...likeParams) as unknown as RawIssueProjectionRow[];
    }
    const allWhere = [idPredicate, ...where];
    return ctx.db
      .prepare(`SELECT ${selectCols} FROM issues i WHERE ${allWhere.join(' AND ')}`)
      .all(...idValues, ...params) as unknown as RawIssueProjectionRow[];
  };

  const byIdRows = runBatchQuery('i.id', requestedIds);
  const matchedById = new Set(byIdRows.map((row) => row.id));
  let rows: RawIssueProjectionRow[] = byIdRows;

  if (matchedById.size < requestedIds.length) {
    const fallbackNums: number[] = [];
    const seenNums = new Set<number>();
    for (const token of requestedIds) {
      if (matchedById.has(token)) continue;
      const m = /^I?(\d+)$/i.exec(token);
      if (!m) continue;
      const num = Number.parseInt(m[1]!, 10);
      if (Number.isSafeInteger(num) && num > 0 && !seenNums.has(num)) {
        seenNums.add(num);
        fallbackNums.push(num);
      }
    }
    if (fallbackNums.length > 0) {
      const numRows = runBatchQuery('i.num', fallbackNums);
      if (numRows.length > 0) {
        rows = [...byIdRows];
        for (const row of numRows) {
          if (!matchedById.has(row.id)) {
            matchedById.add(row.id);
            rows.push(row);
          }
        }
      }
    }
  }

  if (rows.length > 1) {
    if (filter.sort === 'updated') {
      rows.sort((a, b) => Number(b.updated_at) - Number(a.updated_at) || Number(b.num) - Number(a.num));
    } else if (filter.sort === 'priority') {
      rows.sort(
        (a, b) =>
          Number(a.priority) - Number(b.priority) ||
          Number(b.updated_at) - Number(a.updated_at) ||
          Number(b.num) - Number(a.num),
      );
    } else {
      const orderById = new Map<string, number>();
      const orderByNum = new Map<number, number>();
      requestedIds.forEach((token, idx) => {
        if (!orderById.has(token)) orderById.set(token, idx);
        const m = /^I?(\d+)$/i.exec(token);
        if (m) {
          const num = Number.parseInt(m[1]!, 10);
          if (Number.isSafeInteger(num) && num > 0 && !orderByNum.has(num)) {
            orderByNum.set(num, idx);
          }
        }
      });
      const rankOf = (row: RawIssueProjectionRow): number => {
        const byId = orderById.get(row.id);
        if (byId !== undefined) return byId;
        const byNum = orderByNum.get(Number(row.num));
        return byNum !== undefined ? byNum : Number.MAX_SAFE_INTEGER;
      };
      rows.sort((a, b) => rankOf(a) - rankOf(b));
    }
  }

  const issues = projectIssueListRows(ctx, getOpenIssueIds(), rows, includeBody);
  return { at, counts, issues, more: false, next: null, cursor: null, total: issues.length };
}

import type { DatabaseSync } from 'node:sqlite';
import { hasTable, hasTableColumn } from '../db.ts';
import { issueListStatusFilter, LEGACY_CLOSED_SQL } from '../issue-list-status.ts';
import { parseParticipants, resolveEffectiveOwnerSignal } from '../issue-status.ts';
import { buildRootBacklogState } from './backlog.ts';

const ISSUE_LIST_COLS =
  'id, num, title, status, priority, assignee_id, parent_id, created_by, participants, defer_until, updated_at';

const MAX_GREP_ALTERNATION_BRANCHES = 16;

export interface IssueListFilter {
  backlog?: boolean;
  rootId?: string;
  page?: number;
  status?: string;
  assigneeId?: string;
  participantId?: string;
  parentId?: string;
  grep?: string;
  onlyParked?: boolean;
  limit?: number;
  nowMs?: number;
}

export interface IssueListRow extends Record<string, unknown> {
  participants: string[];
}

export interface IssueListGrepBuilders {
  buildLexicalFtsQuery: (rawQuery: string) => string | null;
  buildMultiTokenLikeWhere: (
    columns: readonly string[],
    tokens: readonly string[],
  ) => { whereSql: string; params: string[] };
}

function splitGrepAlternationBranches(q: string): string[] {
  if (!q.includes('|')) return [q];
  const seen = new Set<string>();
  const branches: string[] = [];
  for (const raw of q.split('|')) {
    const part = raw.trim();
    if (!part || seen.has(part)) continue;
    seen.add(part);
    branches.push(part);
    if (branches.length >= MAX_GREP_ALTERNATION_BRANCHES) break;
  }
  return branches.length > 0 ? branches : [q];
}

function buildAlternationLikeWhere(
  columns: readonly string[],
  branches: readonly string[],
  buildMultiTokenLikeWhere: IssueListGrepBuilders['buildMultiTokenLikeWhere'],
): { whereSql: string; params: string[] } {
  if (branches.length === 1) {
    return buildMultiTokenLikeWhere(columns, branches[0]!.split(/\s+/).filter(Boolean));
  }
  const branchClauses: string[] = [];
  const params: string[] = [];
  for (const branch of branches) {
    const tokens = branch.split(/\s+/).filter(Boolean);
    if (tokens.length === 0) continue;
    const sub = buildMultiTokenLikeWhere(columns, tokens);
    if (!sub.whereSql) continue;
    branchClauses.push(`(${sub.whereSql})`);
    params.push(...sub.params);
  }
  return { whereSql: branchClauses.join(' OR '), params };
}

function buildAlternationFtsQuery(
  branches: readonly string[],
  builder: (term: string) => string | null,
): string | null {
  if (branches.length === 1) {
    return builder(branches[0]!);
  }
  const parts: string[] = [];
  for (const branch of branches) {
    const built = builder(branch);
    // If any alternation branch cannot be represented by this FTS index (e.g. <3-char trigram),
    // fall back rather than silently dropping matches from that branch.
    if (!built) return null;
    parts.push(`(${built})`);
  }
  return parts.length > 0 ? parts.join(' OR ') : null;
}

export function executeQueryIssueList(
  db: DatabaseSync,
  filter: IssueListFilter,
  grepBuilders: IssueListGrepBuilders,
): IssueListRow[] {
  const statusRaw = (filter.status ?? 'active').trim().toLowerCase();
  const { assigneeId, participantId, parentId, grep, onlyParked = false } = filter;
  const limit = filter.limit ?? 50;
  const offset = ((filter.page ?? 1) - 1) * limit;
  const now = filter.nowMs ?? Date.now();

  const clauses: string[] = [];
  const params: Array<string | number> = [];

  const status = issueListStatusFilter(statusRaw, { includeLegacyClosed: true, onUnknown: 'throw' });
  if (status.sql) clauses.push(status.sql);
  params.push(...status.params);
  if (filter.backlog) {
    const backlog = buildRootBacklogState(db, { rootId: filter.rootId, nowMs: now });
    clauses.push(backlog.backlogWhereSql);
    params.push(...backlog.backlogWhereParams);
  }
  if (assigneeId === 'none') {
    clauses.push('i.assignee_id IS NULL');
  } else if (assigneeId) {
    clauses.push('i.assignee_id = ?');
    params.push(assigneeId);
  }
  if (parentId) {
    clauses.push('i.parent_id = ?');
    params.push(parentId);
  }
  if (onlyParked) {
    clauses.push('(i.defer_until = -1 OR i.defer_until > ?)');
    params.push(now);
  }
  if (participantId) {
    clauses.push(
      'json_valid(i.participants) AND EXISTS (SELECT 1 FROM json_each(i.participants) WHERE value = ?)',
    );
    params.push(participantId);
  }

  const hasSignalCols = hasTableColumn(db, 'issues', 'owner_signal') && hasTableColumn(db, 'issues', 'notify_at');
  const listCols = ISSUE_LIST_COLS + (hasSignalCols ? ', owner_signal, notify_at' : '') +
    (hasTableColumn(db, 'issues', 'lead_actor_id') ? ', lead_actor_id, lead_epoch' : '');
  const aliasedCols = listCols.split(', ')
    .map((c) => `i.${c}`)
    .join(', ');

  let fetched: Array<Record<string, unknown>> | null = null;
  const q = grep?.trim();
  if (q) {
    const branches = splitGrepAlternationBranches(q);
    const hasMetaCol = hasTableColumn(db, 'issues', 'meta');
    const hasCloseEvents = hasTable(db, 'issue_close_events');
    // Mirror resolveCanonicalIssueResult. An empty latest summary supersedes meta.result.
    const legacy = hasMetaCol
      ? `CASE WHEN json_valid(i.meta) THEN
           CASE WHEN json_type(i.meta, '$.result') = 'text' THEN json_extract(i.meta, '$.result') END
         END`
      : 'NULL';
    const latestCloseSummaryExpr = `(SELECT summary FROM issue_close_events WHERE issue_id = i.id
                   ORDER BY created_at DESC, id DESC LIMIT 1)`;
    const result = hasCloseEvents
      ? `COALESCE(${latestCloseSummaryExpr}, ${legacy})`
      : legacy;
    const currentResult = `(CASE WHEN i.status IN ${LEGACY_CLOSED_SQL} THEN ${result} END)`;
    const ftsMatch = buildAlternationFtsQuery(branches, grepBuilders.buildLexicalFtsQuery);
    if (ftsMatch && hasTable(db, 'issues_fts_v2')) {
      const canMatchClosed =
        status.sql === '' ||
        status.sql.includes(`i.status IN ${LEGACY_CLOSED_SQL}`) ||
        status.params.some(
          (p) => p === 'done' || p === 'cancelled' || p === 'closed' || p === 'not_planned',
        );
      try {
        if (!canMatchClosed) {
          const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
          fetched = db.prepare(
            `WITH hits AS MATERIALIZED (
               SELECT rowid, bm25(issues_fts_v2, 10.0, 5.0, 1.0) AS score
               FROM issues_fts_v2
               WHERE issues_fts_v2 MATCH ?
             )
             SELECT ${aliasedCols}
             FROM hits
             JOIN issues i ON i.rowid = hits.rowid
             ${where}
             ORDER BY hits.score, i.updated_at DESC, i.num ASC
             LIMIT ? OFFSET ?`,
          ).all(ftsMatch, ...params, limit, offset) as Array<Record<string, unknown>>;
        } else {
          const unionParts: string[] = ['SELECT rowid, score FROM fts_hits'];
          const unionParams: Array<string | number> = [ftsMatch];
          if (hasCloseEvents) {
            const summaryLike = buildAlternationLikeWhere(['summary'], branches, grepBuilders.buildMultiTokenLikeWhere);
            const latestSummaryLike = buildAlternationLikeWhere([latestCloseSummaryExpr], branches, grepBuilders.buildMultiTokenLikeWhere);
            unionParts.push(
              `SELECT i.rowid, 0.0 AS score
               FROM (
                 SELECT DISTINCT issue_id FROM issue_close_events WHERE (${summaryLike.whereSql})
               ) ce
               JOIN issues i ON i.id = ce.issue_id
               WHERE i.status IN ${LEGACY_CLOSED_SQL}
                 AND (${latestSummaryLike.whereSql})`,
            );
            unionParams.push(...summaryLike.params, ...latestSummaryLike.params);
          }
          if (hasMetaCol) {
            const legacyLike = buildAlternationLikeWhere([legacy], branches, grepBuilders.buildMultiTokenLikeWhere);
            const noCloseEventsSql = hasCloseEvents
              ? 'AND NOT EXISTS (SELECT 1 FROM issue_close_events ce WHERE ce.issue_id = i.id)'
              : '';
            unionParts.push(
              `SELECT i.rowid, 0.0 AS score
               FROM issues i
               WHERE i.status IN ${LEGACY_CLOSED_SQL}
                 AND i.meta IS NOT NULL
                 AND (instr(i.meta, 'result') > 0 OR instr(i.meta, '\\u') > 0)
                 ${noCloseEventsSql}
                 AND (${legacyLike.whereSql})`,
            );
            unionParams.push(...legacyLike.params);
          }
          const outerWhere = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
          fetched = db.prepare(
            `WITH fts_hits AS MATERIALIZED (
               SELECT rowid, bm25(issues_fts_v2, 10.0, 5.0, 1.0) AS score
               FROM issues_fts_v2
               WHERE issues_fts_v2 MATCH ?
             ),
             ranked AS (
               SELECT rowid, MIN(score) AS score
               FROM (${unionParts.join(' UNION ALL ')})
               GROUP BY rowid
             )
             SELECT ${aliasedCols}
             FROM ranked
             JOIN issues i ON i.rowid = ranked.rowid
             ${outerWhere}
             ORDER BY ranked.score, i.updated_at DESC, i.num ASC
             LIMIT ? OFFSET ?`,
          ).all(...unionParams, ...params, limit, offset) as Array<Record<string, unknown>>;
        }
      } catch {
        // Fall back to the unindexed LIKE scan.
      }
    }
    if (fetched === null) {
      const like = buildAlternationLikeWhere(
        ['i.id', 'i.title', 'i.body', currentResult],
        branches,
        grepBuilders.buildMultiTokenLikeWhere,
      );
      const where = [...clauses, `(${like.whereSql})`];
      fetched = db.prepare(
        `SELECT ${aliasedCols} FROM issues i WHERE ${where.join(' AND ')} ORDER BY i.updated_at DESC, i.num ASC LIMIT ? OFFSET ?`,
      ).all(...params, ...like.params, limit, offset);
    }
  } else {
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const orderBySql = filter.backlog
      ? "CASE WHEN i.status = 'todo' THEN 0 ELSE 1 END ASC, COALESCE(i.priority, 2) ASC, COALESCE(i.num, 0) ASC, i.id ASC"
      : 'i.priority ASC, i.updated_at DESC, i.num ASC';
    fetched = db
      .prepare(
        `SELECT ${aliasedCols} FROM issues i ${whereSql} ORDER BY ${orderBySql} LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset) as Array<Record<string, unknown>>;
  }

  return fetched.map((r) => ({
    ...r,
    participants: parseParticipants(r.participants),
    owner_signal: resolveEffectiveOwnerSignal({
      status: typeof r.status === 'string' ? r.status : null,
      owner_signal: typeof r.owner_signal === 'string' ? r.owner_signal : null,
      assignee_id: typeof r.assignee_id === 'string' ? r.assignee_id : null,
    }),
    notify_at: typeof r.notify_at === 'number' && Number.isFinite(r.notify_at) ? r.notify_at : 0,
  }));
}

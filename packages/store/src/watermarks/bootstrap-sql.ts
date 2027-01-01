import { CLOSED_ISSUE_SQL } from '../issue-status.ts';
import { deliveredInboxNowSqlPredicate } from './feed-sql.ts';

export function buildActorSelectCols(flags: {
  hasIssueId: boolean;
  hasStatusLine: boolean;
  hasHoldReason: boolean;
}): string {
  const issueCol = flags.hasIssueId ? 'issue_id' : 'NULL AS issue_id';
  const statusLineCol = flags.hasStatusLine ? 'status_line' : 'NULL AS status_line';
  const holdReasonCol = flags.hasHoldReason ? 'hold_reason' : 'NULL AS hold_reason';
  // The latest actual assignment, independent of progress, drain and review status.
  const delegatedAt = flags.hasIssueId
    ? `CASE WHEN actors.kind = 'worker' AND actors.issue_id IS NOT NULL THEN (
    SELECT ib.created_at FROM inbox ib
    WHERE ib.ref_id = actors.issue_id AND ib.target_actor_id = actors.id
      AND ib.sender_id = actors.parent_id AND ib.kind = 'delegate'
      AND ${deliveredInboxNowSqlPredicate('ib')}
    ORDER BY ib.seq DESC LIMIT 1
  ) END`
    : 'NULL';
  return `id, kind, name, parent_id, project_id, ${issueCol}, ${delegatedAt} AS delegatedAt, status, ${statusLineCol}, ${holdReasonCol}, model, work_dir, budget_cents, spent_cents, updated_at`;
}

/**
 * Bounded SQL projection for issue list queries (`includeBody !== true`): avoids transferring
 * unbounded `i.body` text across SQLite -> JS -> JSON while preserving `makeIssuePreview(..., 300)`
 * and `hasBody` semantics (trims ASCII whitespace, NBSP, and CJK ideographic space).
 */
const ISSUE_LIST_BODY_PREVIEW_SQL =
  `'' AS body, SUBSTR(TRIM(COALESCE(i.body, ''), char(9, 10, 11, 12, 13, 32, 160, 12288)), 1, 300) AS body_preview`;

/**
 * Bounded SQL projection for bootstrap issue queries: transfers full `i.body` ONLY when
 * it contains `![[` artifact embeds (needed by `extractIssueArtifactTabs`), and otherwise
 * projects a trimmed 300-char preview so multi-KiB issue bodies do not bloat `/api/bootstrap`.
 */
const ISSUE_BOOTSTRAP_BODY_SQL =
  `CASE WHEN instr(COALESCE(i.body, ''), '![[') > 0 THEN i.body ELSE SUBSTR(TRIM(COALESCE(i.body, ''), char(9, 10, 11, 12, 13, 32, 160, 12288)), 1, 300) END AS body`;

export function buildIssueColumnVariants(flags: {
  hasCreatedBy: boolean;
  hasOwnerSignal: boolean;
  hasExposure: boolean;
  hasLead?: boolean;
}): { plain: string; aliased: string; list: string; bootstrap: string } {
  const lead = flags.hasLead ? ', lead_actor_id, lead_epoch' : '';
  const base = flags.hasCreatedBy
    ? `id, num, title, body, status, priority, assignee_id${lead}, parent_id, created_by, participants, defer_until, created_at, updated_at, meta`
    : `id, num, title, body, status, priority, assignee_id${lead}, parent_id, created_at, updated_at, meta`;
  const plain =
    base +
    (flags.hasOwnerSignal ? ', owner_signal, notify_at' : '') +
    (flags.hasExposure ? ', owner_exposed_at' : '');
  const cols = plain.split(', ');
  return {
    plain,
    aliased: cols.map((c) => `i.${c}`).join(', '),
    list: cols.map((c) => (c === 'body' ? ISSUE_LIST_BODY_PREVIEW_SQL : `i.${c}`)).join(', '),
    bootstrap: cols.map((c) => (c === 'body' ? ISSUE_BOOTSTRAP_BODY_SQL : `i.${c}`)).join(', '),
  };
}

export function buildOpenIssuesBootstrapSql(aliasedCols: string, hasOwnerRequests: boolean): string {
  // needs_reply is an unresolved, delivered Owner request, even on a todo.
  // Databases predating owner_requests only have the issue status.
  const active = hasOwnerRequests
    ? `i.status <> 'todo' OR EXISTS (
         SELECT 1 FROM owner_requests r LEFT JOIN inbox ib ON ib.seq = r.inbox_seq
         WHERE r.issue_id = i.id AND r.resolved_at IS NULL
           AND (ib.seq IS NULL OR ${deliveredInboxNowSqlPredicate('ib')})
       )`
    : "i.status <> 'todo'";
  // Stream each tier from idx_issues_open_sort. A single ORDER BY CASE would
  // sort the whole backlog, including issue bodies, before applying the limit.
  const tier = (predicate: string) => `
      SELECT ${aliasedCols}
      FROM issues i
      WHERE i.status NOT IN ${CLOSED_ISSUE_SQL} AND (${predicate})
      ORDER BY i.priority ASC, i.updated_at DESC, i.num DESC`;
  return `SELECT * FROM (${tier(active)})
       UNION ALL
       SELECT * FROM (${tier(`NOT (${active})`)})
       LIMIT ?`;
}

export function buildAllIssuesBootstrapSql(aliasedCols: string): string {
  return `SELECT ${aliasedCols}
       FROM issues i
       ORDER BY i.updated_at DESC
       LIMIT ?`;
}

export function buildBootstrapActiveActorsSql(actorCols: string): string {
  return `SELECT ${actorCols} FROM actors
       WHERE kind = 'root' OR status NOT IN ('exited', 'closed', 'killed')
       ORDER BY updated_at DESC`;
}

export const BOOTSTRAP_RECENT_EXITED_ACTOR_NAMES_SQL = `SELECT id, name FROM actors
       WHERE kind != 'root' AND status IN ('exited', 'closed', 'killed')
       ORDER BY updated_at DESC
       LIMIT ?`;

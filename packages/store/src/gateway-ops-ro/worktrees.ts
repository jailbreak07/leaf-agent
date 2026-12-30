import type { DatabaseSync } from 'node:sqlite';
import { getCachedPreparedStatement, hasTable, hasTableColumn } from '../db.ts';

export interface IssueDiffTestMessageRow {
  readonly id: string;
  readonly turn_id: string | null;
  readonly role: string;
  readonly kind: string;
  readonly summary: string;
  readonly created_at: number;
  readonly meta: string;
}

export interface DiscardWorktreeActorRow {
  readonly id: string;
  readonly kind: string | null;
  readonly status: string | null;
  readonly work_dir: string | null;
  readonly workspace_json: string | null;
}

export interface ActiveWorktreeLeaseRow {
  readonly lease_id: string;
  readonly actor_id: string;
  readonly turn_id: string | null;
  readonly worktree_path: string;
  readonly branch: string | null;
  readonly lease_epoch: number;
  readonly status: string;
}

export interface IssueWorktreeCandidateRow {
  readonly id: string;
  readonly issue_id: string | null;
  readonly workspace_json: string | null;
}

const ISSUE_DIFF_TEST_MESSAGES_SQL = `
  SELECT id, turn_id, role, kind, summary, created_at, meta
  FROM messages_meta
  WHERE actor_id = ?
    AND kind != 'turn_interrupted'
    AND NOT (COALESCE(json_valid(meta), 0) = 1 AND json_extract(meta, '$.turnRetry') IS NOT NULL)
  ORDER BY created_at DESC, id DESC
  LIMIT ?
`;

const DISCARD_ACTORS_WITH_WS_SQL = `
  SELECT id, kind, status, work_dir, workspace_json
  FROM actors
  WHERE id = ? OR work_dir IS NOT NULL OR workspace_json IS NOT NULL
`;

const DISCARD_ACTORS_NO_WS_SQL = `
  SELECT id, kind, status, work_dir, NULL AS workspace_json
  FROM actors
  WHERE id = ? OR work_dir IS NOT NULL OR 0 = 1
`;

const ACTIVE_WORKTREE_LEASES_SQL = `
  SELECT lease_id, actor_id, turn_id, worktree_path, branch, lease_epoch, status
  FROM worktree_leases
  WHERE status IN ('active', 'waiting_node') AND expires_at > ?
`;

const ACTIVE_ROOT_WORKSPACES_SQL = `
  SELECT workspace_json
  FROM actors
  WHERE kind = 'root'
    AND status NOT IN ('closed', 'killed', 'exited')
    AND workspace_json IS NOT NULL
  ORDER BY updated_at DESC
  LIMIT ?
`;

const ISSUE_WORKTREE_CANDIDATES_WITH_ISSUE_ID_SQL = `
  SELECT id, issue_id, workspace_json
  FROM actors
  WHERE (workspace_json IS NOT NULL OR kind = 'worker')
    AND (UPPER(TRIM(COALESCE(issue_id, ''))) = UPPER(?)
         OR (id = ? AND (issue_id IS NULL OR TRIM(issue_id) = '')))
  ORDER BY updated_at DESC, id ASC
`;

const ISSUE_WORKTREE_CANDIDATES_BY_ID_SQL = `
  SELECT id, NULL AS issue_id, workspace_json
  FROM actors
  WHERE id = ? AND workspace_json IS NOT NULL
`;

export function queryIssueDiffTestMessages(
  db: DatabaseSync | null | undefined,
  actorId: string,
  limit = 200,
): IssueDiffTestMessageRow[] | null {
  if (!db || typeof db.prepare !== 'function') return null;
  try {
    const stmt = getCachedPreparedStatement(db, ISSUE_DIFF_TEST_MESSAGES_SQL);
    if (!stmt) return null;
    return stmt.all(actorId, limit) as unknown as IssueDiffTestMessageRow[];
  } catch {
    return null;
  }
}

export function queryDiscardWorktreeActorRows(
  db: DatabaseSync | null | undefined,
  primaryActorId: string,
): DiscardWorktreeActorRow[] {
  if (!db || typeof db.prepare !== 'function') return [];
  const sql = hasTableColumn(db, 'actors', 'workspace_json')
    ? DISCARD_ACTORS_WITH_WS_SQL
    : DISCARD_ACTORS_NO_WS_SQL;
  const stmt = getCachedPreparedStatement(db, sql);
  if (!stmt) return [];
  return stmt.all(primaryActorId) as unknown as DiscardWorktreeActorRow[];
}

export function queryActiveWorktreeLeases(
  db: DatabaseSync | null | undefined,
  nowMs: number,
): ActiveWorktreeLeaseRow[] {
  if (!db || typeof db.prepare !== 'function') return [];
  if (!hasTable(db, 'worktree_leases')) return [];
  const stmt = getCachedPreparedStatement(db, ACTIVE_WORKTREE_LEASES_SQL);
  if (!stmt) return [];
  return stmt.all(nowMs) as unknown as ActiveWorktreeLeaseRow[];
}

export function queryActiveRootWorkspaceJsons(
  db: DatabaseSync | null | undefined,
  limit = 16,
): string[] {
  if (!db || typeof db.prepare !== 'function') return [];
  try {
    if (!hasTableColumn(db, 'actors', 'workspace_json')) return [];
    const stmt = getCachedPreparedStatement(db, ACTIVE_ROOT_WORKSPACES_SQL);
    if (!stmt) return [];
    const rows = stmt.all(limit) as Array<{ workspace_json: string | null }>;
    const out: string[] = [];
    for (const r of rows) {
      if (typeof r.workspace_json === 'string' && r.workspace_json) {
        out.push(r.workspace_json);
      }
    }
    return out;
  } catch {
    return [];
  }
}

export function queryIssueWorktreeCandidateRows(
  db: DatabaseSync | null | undefined,
  issueId: string,
  assigneeId: string | null,
): IssueWorktreeCandidateRow[] {
  if (!db || typeof db.prepare !== 'function') return [];
  if (!hasTableColumn(db, 'actors', 'workspace_json')) return [];
  if (hasTableColumn(db, 'actors', 'issue_id')) {
    const stmt = getCachedPreparedStatement(db, ISSUE_WORKTREE_CANDIDATES_WITH_ISSUE_ID_SQL);
    if (!stmt) return [];
    return stmt.all(issueId, assigneeId) as unknown as IssueWorktreeCandidateRow[];
  }
  if (!assigneeId) return [];
  const stmt = getCachedPreparedStatement(db, ISSUE_WORKTREE_CANDIDATES_BY_ID_SQL);
  if (!stmt) return [];
  return stmt.all(assigneeId) as unknown as IssueWorktreeCandidateRow[];
}

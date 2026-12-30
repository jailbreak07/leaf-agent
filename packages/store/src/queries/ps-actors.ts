import type { DatabaseSync } from 'node:sqlite';
import { hasTable, hasTableColumn, sqlPlaceholders } from '../db.ts';
import { normalizeIssueId } from '../issue-status.ts';

export interface ActorHierarchyNode {
  id: string;
  name: string;
  parent_id: string | null;
}

export function buildActorPath(
  actorId: string,
  actorMap: Map<string, ActorHierarchyNode>,
): string {
  const segments: string[] = [];
  const visited = new Set<string>();
  let currentId: string | null = actorId;
  while (currentId && !visited.has(currentId)) {
    visited.add(currentId);
    const node = actorMap.get(currentId);
    if (!node) {
      segments.push(currentId);
      break;
    }
    segments.push(node.name || node.id);
    currentId = node.parent_id;
  }
  return segments.reverse().join(' / ');
}

export interface RunningRetry {
  attempt: number;
  maxAttempts: number;
  startedAt: number;
  lastError: string;
}

// Each acquire has a new turn id and may batch fresh messages with retries. Follow
// the same per-inbox membership as claim, never a worker's unrelated last failure.
export function queryRunningRetries(db: DatabaseSync, actorIds: readonly string[]): Map<string, RunningRetry> {
  const retries = new Map<string, RunningRetry>();
  if (!actorIds.length) return retries;
  try {
    const rows = db.prepare(`SELECT cur.actor_id, cur.attempt_num, cur.max_attempts,
          cur.started_at, prev.started_at AS first_at,
          COALESCE(old.failure_reason, prev.failure_reason, old.status) AS reason
        FROM turn_attempts cur
        JOIN turn_attempt_inbox claim USING (actor_id, attempt_id)
        JOIN turn_attempt_inbox old ON old.actor_id = claim.actor_id AND old.inbox_seq = claim.inbox_seq
        JOIN turn_attempts prev ON prev.actor_id = old.actor_id AND prev.attempt_id = old.attempt_id
        WHERE cur.status = 'running' AND cur.attempt_num > 1
          AND cur.actor_id IN (SELECT value FROM json_each(?))
          AND claim.status = 'running' AND claim.attempt_num > 1
          AND old.status IN ('failed', 'interrupted', 'exhausted')
          AND prev.lease_epoch < cur.lease_epoch
        ORDER BY prev.lease_epoch DESC, prev.updated_at DESC, old.inbox_seq ASC`)
      .all(JSON.stringify(actorIds)) as Array<{
        actor_id: string; attempt_num: number; max_attempts: number;
        started_at: number; first_at: number; reason: string;
      }>;
    for (const row of rows) {
      const prior = retries.get(row.actor_id);
      if (prior) {
        prior.startedAt = Math.min(prior.startedAt, row.first_at);
        continue;
      }
      // failure_reason can contain shell guidance or arbitrary provider text.
      // Expose only a bounded category, never the command, details or inbox ids.
      const code = /^([a-z][a-z0-9_]{1,48})(?=:|$)/.exec(row.reason)?.[1];
      const lastError = /^(?:turn_timeout:(?:hard_limit|no_output|setup_no_output|admission_queue_timeout)|[a-z_]+_exit_code:-?\d{1,4})(?=\s|$)/.exec(row.reason)?.[0];
      retries.set(row.actor_id, {
        attempt: row.attempt_num, maxAttempts: row.max_attempts,
        startedAt: Math.min(row.started_at, row.first_at), lastError: lastError ?? code ?? 'unknown',
      });
    }
  } catch {
    // Older snapshots may lack the attempt ledger. Keep the normal actor list usable.
  }
  return retries;
}

export interface PsActorsSnapshotOptions {
  showAll?: boolean;
  showFull?: boolean;
  projectFilter?: string;
  statuses?: readonly string[];
  kinds?: readonly string[];
  limit?: number;
  offset?: number;
}

export interface PsActorsSnapshot {
  actors: Array<Record<string, unknown>>;
  hasMore?: boolean;
  total?: number;
}

export function queryPsActorsSnapshot(
  db: DatabaseSync,
  opts: PsActorsSnapshotOptions = {},
): PsActorsSnapshot {
  const { showAll = false, showFull = false, projectFilter, statuses, kinds, limit, offset } = opts;
  const clauses: string[] = [];
  const whereParams: Array<string | number> = [];
  const normStatuses = statuses?.map((s) => s.trim()).filter(Boolean) ?? [];
  const normKinds = kinds?.map((k) => k.trim()).filter(Boolean) ?? [];
  if (normStatuses.length > 0) {
    clauses.push(`status IN (${sqlPlaceholders(normStatuses.length)})`);
    whereParams.push(...normStatuses);
  } else if (!showAll) {
    clauses.push(`status NOT IN ('exited', 'closed', 'killed')`);
  }
  if (normKinds.length > 0) {
    clauses.push(`kind IN (${sqlPlaceholders(normKinds.length)})`);
    whereParams.push(...normKinds);
  }
  if (projectFilter) {
    clauses.push(`project_id = ?`);
    whereParams.push(projectFilter);
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const safeLimit = typeof limit === 'number' && Number.isInteger(limit) && limit > 0 ? limit : undefined;
  const safeOffset = typeof offset === 'number' && Number.isInteger(offset) && offset > 0 ? offset : 0;
  const params: Array<string | number> = [...whereParams];
  let limitClause = '';
  if (safeLimit !== undefined) {
    limitClause = safeOffset > 0 ? ' LIMIT ? OFFSET ?' : ' LIMIT ?';
    params.push(safeLimit + 1);
    if (safeOffset > 0) params.push(safeOffset);
  } else if (safeOffset > 0) {
    limitClause = ' LIMIT -1 OFFSET ?';
    params.push(safeOffset);
  }
  const contextGenSelect = hasTableColumn(db, 'actors', 'context_generation')
    ? 'context_generation'
    : '0 AS context_generation';
  const workspaceJsonSelect = hasTableColumn(db, 'actors', 'workspace_json')
    ? 'workspace_json'
    : 'NULL AS workspace_json';
  const issueIdSelect = hasTableColumn(db, 'actors', 'issue_id')
    ? 'issue_id'
    : 'NULL AS issue_id';
  const fetchedActors = db
    .prepare(
      `SELECT id, kind, name, parent_id, project_id, ${issueIdSelect}, status, status_line, model, work_dir, budget_cents, spent_cents, ${contextGenSelect}, ${workspaceJsonSelect}, updated_at
       FROM actors ${where}
       ORDER BY updated_at DESC, id ASC${limitClause}`,
    )
    .all(...params) as Array<Record<string, unknown>>;
  const hasMore = safeLimit !== undefined ? fetchedActors.length > safeLimit : undefined;
  const rawActors = hasMore ? fetchedActors.slice(0, safeLimit) : fetchedActors;
  let total: number | undefined;
  if (hasMore || safeOffset > 0) {
    const countRow = db
      .prepare(`SELECT COUNT(*) AS c FROM actors ${where}`)
      .get(...whereParams) as { c?: number } | undefined;
    total = Number(countRow?.c ?? rawActors.length);
  } else if (safeLimit !== undefined) {
    total = rawActors.length;
  }

  const boundIssuesByActor = new Map<string, string[]>();
  if (rawActors.length > 0 && hasTable(db, 'actor_issues')) {
    try {
      const actorIdsJson = JSON.stringify(rawActors.map((a) => String(a.id)));
      const boundRows = db
        .prepare(
          `SELECT actor_id, issue_id FROM actor_issues
           WHERE actor_id IN (SELECT value FROM json_each(?))
           ORDER BY created_at ASC, issue_id ASC`,
        )
        .all(actorIdsJson) as Array<{ actor_id: string; issue_id: string }>;
      for (const row of boundRows) {
        const norm = normalizeIssueId(row.issue_id);
        if (!norm) continue;
        let list = boundIssuesByActor.get(row.actor_id);
        if (!list) {
          list = [];
          boundIssuesByActor.set(row.actor_id, list);
        }
        if (!list.includes(norm)) list.push(norm);
      }
    } catch {
      // Older DB without actor_issues table
    }
  }

  const retries = queryRunningRetries(
    db,
    rawActors
      .filter((a) => a.kind === 'worker' && a.status !== 'closed' && a.status !== 'killed' && a.status !== 'exited')
      .map((a) => String(a.id)),
  );
  let actors: PsActorsSnapshot['actors'] = rawActors.map((a) => {
    const id = String(a.id);
    const merged: string[] = [];
    const primary = normalizeIssueId(a.issue_id);
    if (primary) merged.push(primary);
    for (const extra of boundIssuesByActor.get(id) ?? []) {
      if (!merged.includes(extra)) merged.push(extra);
    }
    const retry = retries.get(id);
    return { ...a, ...(merged.length ? { issue_ids: merged } : {}), ...(retry ? { retry } : {}) };
  });
  if (showFull) {
    const allNodes = db.prepare(`SELECT id, name, parent_id FROM actors`).all() as unknown as ActorHierarchyNode[];
    const actorMap = new Map(allNodes.map((n) => [n.id, n]));
    actors = actors.map((a) => ({ ...a, path: buildActorPath(String(a.id), actorMap) }));
  }

  return {
    actors,
    ...(hasMore !== undefined ? { hasMore } : {}),
    ...(total !== undefined ? { total } : {}),
  };
}

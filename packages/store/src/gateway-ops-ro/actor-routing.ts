import type { DatabaseSync } from 'node:sqlite';
import { getCachedPreparedStatement } from '../db.ts';

export interface ActiveActorHierarchyRow {
  readonly id: string;
  readonly parent_id?: string | null;
  readonly status?: string | null;
}

export interface ActiveIssueWorkerRow {
  readonly shared: number;
  readonly id: string;
  readonly status: string;
}

export interface ActorNameLookupRow {
  readonly id?: string;
  readonly kind?: string;
  readonly name?: string;
  readonly status?: string;
}

export const RUNNING_ACTORS_SQL =
  "SELECT id FROM actors WHERE kind IN ('root', 'worker') AND status = 'running'";

const ACTIVE_ACTOR_HIERARCHY_SQL =
  `SELECT id, parent_id, status FROM actors WHERE status NOT IN ('closed', 'killed', 'exited')`;

// The active claim outranks every binding, including the original delegate
// issue. Only an unambiguously dedicated worker can inherit an empty claim.
const ACTIVE_ISSUE_WORKERS_SQL = `WITH
  bindings AS (
    SELECT actor_id,issue_id FROM actor_issues
    UNION SELECT id,issue_id FROM actors WHERE kind='worker' AND issue_id IS NOT NULL
  ),
  claimed AS (
    SELECT c.actor_id,i.ref_id FROM turn_attempt_inbox c JOIN inbox i ON i.seq=c.inbox_seq
    WHERE c.status='running' AND i.read_urgency!='next'
      AND CASE WHEN json_valid(i.payload) THEN COALESCE(json_extract(i.payload,'$.cc'),0)=0 ELSE 1 END
  ),
  pending AS (
    SELECT target_actor_id actor_id,ref_id FROM inbox
    WHERE drained_at IS NULL AND target_actor_id!='user' AND read_urgency!='next' AND deliver_at<=?
      AND CASE WHEN json_valid(payload) THEN COALESCE(json_extract(payload,'$.cc'),0)=0
        AND COALESCE(json_extract(payload,'$.cancelled'),0)=0 ELSE 1 END
  )
  SELECT a.id,a.status,
    (EXISTS (SELECT 1 FROM bindings b WHERE b.actor_id=a.id AND b.issue_id!=? COLLATE NOCASE)
      OR EXISTS (SELECT 1 FROM claimed c WHERE c.actor_id=a.id AND c.ref_id IS NOT ?)
      OR EXISTS (SELECT 1 FROM pending p WHERE p.actor_id=a.id AND p.ref_id IS NOT ?)) shared
  FROM actors a WHERE a.kind='worker' AND a.id!=? AND a.status NOT IN ('closed','killed','exited')
    AND CASE
      WHEN EXISTS (SELECT 1 FROM claimed c WHERE c.actor_id=a.id AND c.ref_id IS NOT NULL)
        THEN EXISTS (SELECT 1 FROM claimed c WHERE c.actor_id=a.id AND c.ref_id=? COLLATE NOCASE)
      WHEN NOT EXISTS (SELECT 1 FROM turn_attempts t WHERE t.actor_id=a.id AND t.status='running')
          AND EXISTS (SELECT 1 FROM pending p WHERE p.actor_id=a.id AND p.ref_id IS NOT NULL)
        THEN EXISTS (SELECT 1 FROM pending p WHERE p.actor_id=a.id AND p.ref_id=? COLLATE NOCASE)
      ELSE EXISTS (SELECT 1 FROM bindings b WHERE b.actor_id=a.id AND b.issue_id=? COLLATE NOCASE)
        AND NOT EXISTS (SELECT 1 FROM bindings b WHERE b.actor_id=a.id AND b.issue_id!=? COLLATE NOCASE)
    END`;

const REROUTED_ISSUE_SAY_TARGETS_SQL = `SELECT DISTINCT target_actor_id AS id FROM inbox
  WHERE ref_id IS NOT NULL AND ref_id IN (?, ?, ?) AND kind = 'issue_say' AND target_actor_id != ?
    AND dedup_key IN (SELECT 'cmid:' || value FROM json_each(?))`;

const HAS_REROUTED_ISSUE_SAY_SQL = `SELECT 1 FROM inbox
  WHERE ref_id IS NOT NULL AND ref_id IN (?, ?, ?) AND kind = 'issue_say' AND target_actor_id != ?
    AND dedup_key IN (SELECT 'cmid:' || value FROM json_each(?)) LIMIT 1`;

const ACTOR_BY_NAME_PRIORITY_SQL =
  `SELECT id, kind, name, status FROM actors WHERE name = ? ORDER BY CASE status WHEN 'running' THEN 0 WHEN 'idle' THEN 1 WHEN 'held' THEN 2 ELSE 3 END, updated_at DESC LIMIT 1`;

const ACTIVE_ACTOR_NAME_COLLISION_SQL = `SELECT id FROM actors
  WHERE id != ?
    AND status NOT IN ('closed', 'killed', 'exited')
    AND (LOWER(TRIM(id)) = ? OR (kind = 'root' AND LOWER(TRIM(name)) = ?))
  LIMIT 1`;

const ACTOR_STATUS_SQL = `SELECT status FROM actors WHERE id = ?`;

const HAS_UNRESOLVED_PENDING_OWNER_REQUEST_SQL = `
  SELECT 1
  FROM owner_requests r
  LEFT JOIN inbox ib ON ib.seq = r.inbox_seq
  WHERE r.issue_id = ?
    AND r.resolved_at IS NULL
    AND (ib.seq IS NULL OR ib.drained_at IS NULL OR ib.deliver_at <= ?)
  LIMIT 1
`;

export function isTerminalActorInDb(db: DatabaseSync, actorId: string): boolean {
  try {
    const stmt = getCachedPreparedStatement(db, ACTOR_STATUS_SQL);
    if (!stmt) return false;
    const row = stmt.get(actorId) as { status?: string } | undefined;
    if (!row) return true;
    return row.status === 'exited' || row.status === 'closed' || row.status === 'killed';
  } catch {
    return false;
  }
}

export function queryRunningActorIds(db: DatabaseSync | null | undefined): Set<string> | null {
  if (!db || typeof db.prepare !== 'function') return null;
  try {
    const stmt = getCachedPreparedStatement(db, RUNNING_ACTORS_SQL);
    if (!stmt) return null;
    const rows = stmt.all() as Array<{ id: unknown }>;
    return new Set(rows.map((row) => String(row.id)));
  } catch {
    return null;
  }
}

export function queryActiveActorHierarchyRows(
  db: DatabaseSync | null | undefined,
): ActiveActorHierarchyRow[] | null {
  if (!db || typeof db.prepare !== 'function') return null;
  try {
    const stmt = getCachedPreparedStatement(db, ACTIVE_ACTOR_HIERARCHY_SQL);
    if (!stmt) return null;
    return stmt.all() as unknown as ActiveActorHierarchyRow[];
  } catch {
    return null;
  }
}

export function queryActiveIssueWorkerRows(
  db: DatabaseSync | null | undefined,
  issueId: string,
  excludeActorId: string,
): ActiveIssueWorkerRow[] {
  if (!db || typeof db.prepare !== 'function') return [];
  const norm = /^i\d+$/i.test(issueId) ? issueId.toUpperCase() : issueId;
  const stmt = getCachedPreparedStatement(db, ACTIVE_ISSUE_WORKERS_SQL);
  if (!stmt) return [];
  return stmt.all(Date.now(), norm, norm, norm, excludeActorId, norm, norm, norm, norm) as unknown as ActiveIssueWorkerRow[];
}

export function queryReroutedIssueSayTargetActorIds(
  db: DatabaseSync | null | undefined,
  issueId: string,
  excludeActorId: string,
  clientMutationIds: readonly string[],
): string[] {
  if (!db || typeof db.prepare !== 'function' || clientMutationIds.length === 0) return [];
  const trimmed = issueId.trim();
  if (!trimmed) return [];
  const stmt = getCachedPreparedStatement(db, REROUTED_ISSUE_SAY_TARGETS_SQL);
  if (!stmt) return [];
  const rows = stmt.all(
    trimmed.toUpperCase(),
    trimmed.toLowerCase(),
    issueId,
    excludeActorId,
    JSON.stringify(clientMutationIds),
  ) as Array<{ id: string }>;
  return rows.map((r) => r.id);
}

export function hasReroutedIssueSayInflight(
  db: DatabaseSync | null | undefined,
  issueId: string,
  excludeActorId: string,
  clientMutationIds: readonly string[],
): boolean {
  if (!db || typeof db.prepare !== 'function' || clientMutationIds.length === 0) return false;
  const trimmed = issueId.trim();
  if (!trimmed) return false;
  const stmt = getCachedPreparedStatement(db, HAS_REROUTED_ISSUE_SAY_SQL);
  if (!stmt) return false;
  return Boolean(
    stmt.get(
      trimmed.toUpperCase(),
      trimmed.toLowerCase(),
      issueId,
      excludeActorId,
      JSON.stringify(clientMutationIds),
    ),
  );
}

export function queryActorByNamePriority(
  db: DatabaseSync | null | undefined,
  name: string,
): ActorNameLookupRow | null {
  if (!db || typeof db.prepare !== 'function') return null;
  try {
    const stmt = getCachedPreparedStatement(db, ACTOR_BY_NAME_PRIORITY_SQL);
    if (!stmt) return null;
    return (stmt.get(name) as ActorNameLookupRow | undefined) ?? null;
  } catch {
    return null;
  }
}

export function hasActiveActorNameCollisionInDb(
  db: DatabaseSync | null | undefined,
  selfActorId: string,
  lowerCandidateName: string,
): boolean | null {
  if (!db || typeof db.prepare !== 'function') return null;
  try {
    const stmt = getCachedPreparedStatement(db, ACTIVE_ACTOR_NAME_COLLISION_SQL);
    if (!stmt) return null;
    const hit = stmt.get(selfActorId, lowerCandidateName, lowerCandidateName) as { id?: string } | undefined;
    return Boolean(hit?.id);
  } catch {
    return null;
  }
}

export function hasUnresolvedPendingOwnerRequest(
  db: DatabaseSync | null | undefined,
  issueId: string,
  nowMs: number,
): boolean {
  if (!db || typeof db.prepare !== 'function') return false;
  try {
    const stmt = getCachedPreparedStatement(db, HAS_UNRESOLVED_PENDING_OWNER_REQUEST_SQL);
    if (!stmt) return false;
    return Boolean(stmt.get(issueId, nowMs));
  } catch {
    return false;
  }
}

export function queryActiveRootActorRows<T = Record<string, unknown>>(
  db: DatabaseSync | null | undefined,
  actorSelectCols = '*',
): T[] | null {
  if (!db || typeof db.prepare !== 'function') return null;
  try {
    const stmt = getCachedPreparedStatement(
      db,
      `SELECT ${actorSelectCols} FROM actors WHERE kind = 'root' AND status NOT IN ('closed', 'exited', 'killed')`,
    );
    if (!stmt) return null;
    return stmt.all() as unknown as T[];
  } catch {
    return null;
  }
}

export function queryHeldOrActiveActorRows<T = Record<string, unknown>>(
  db: DatabaseSync | null | undefined,
  includeIdle: boolean,
  actorSelectCols = '*',
): T[] | null {
  if (!db || typeof db.prepare !== 'function') return null;
  try {
    const sql = includeIdle
      ? `SELECT ${actorSelectCols} FROM actors WHERE status NOT IN ('closed', 'exited', 'killed')`
      : `SELECT ${actorSelectCols} FROM actors WHERE status = 'held'`;
    const stmt = getCachedPreparedStatement(db, sql);
    if (!stmt) return null;
    return stmt.all() as unknown as T[];
  } catch {
    return null;
  }
}

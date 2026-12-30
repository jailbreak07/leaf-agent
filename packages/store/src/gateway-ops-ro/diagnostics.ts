import type { DatabaseSync } from 'node:sqlite';
import { getCachedPreparedStatement } from '../db.ts';

export interface DiagnosticsRecentFailureRow {
  readonly settled_at: unknown;
  readonly status: unknown;
  readonly attempt_num: unknown;
  readonly steps_completed: unknown;
  readonly duration: unknown;
  readonly reason: unknown;
  readonly actor_id: unknown;
  readonly turn_id: unknown;
  readonly id: unknown;
  readonly kind: unknown;
  readonly model: unknown;
}

export interface DiagnosticsTurnTelemetryRow {
  readonly mode?: unknown;
  readonly driver?: unknown;
  readonly rejection?: unknown;
}

export interface DiagnosticsEngineHealthRow {
  readonly engine?: unknown;
  readonly error_code?: unknown;
  readonly reason?: unknown;
  readonly tripped_at?: unknown;
  readonly updated_at?: unknown;
}

export interface DiagnosticsAlertRow {
  readonly created_at?: unknown;
  readonly reason?: unknown;
  readonly code?: unknown;
  readonly event?: unknown;
}

export interface DiagnosticsFailedAttemptRow {
  readonly settled_at?: unknown;
  readonly status?: unknown;
  readonly reason?: unknown;
}

const LIVE_DB_EPOCH_SQL = `SELECT val FROM kernel_meta WHERE key = 'db_epoch'`;
const COUNT_ISSUES_SQL = `SELECT count(*) AS n FROM issues`;
const COUNT_INBOX_SQL = `SELECT count(*) AS n FROM inbox`;
const COUNT_MESSAGES_META_SQL = `SELECT count(*) AS n FROM messages_meta`;

const ACTIONABLE_QUEUE_DEPTH_SQL = `SELECT COUNT(*) AS cnt
  FROM inbox i
  JOIN actors a ON a.id = i.target_actor_id
  WHERE i.drained_at IS NULL
    AND i.target_actor_id != 'user'
    AND i.deliver_at <= ?
    AND a.status NOT IN ('held', 'killed', 'stopped', 'closed', 'exited')`;

const DIAGNOSTICS_RECENT_FAILURES_SQL = `
  SELECT recent.settled_at, recent.status, recent.attempt_num, recent.steps_completed,
         recent.duration, recent.reason, recent.actor_id, recent.turn_id, a.id, a.kind, substr(a.model, 1, 160) AS model
  FROM (
    SELECT actor_id, turn_id, settled_at, status, attempt_num, steps_completed, settled_at - started_at AS duration,
           substr(failure_reason, 1, 240) AS reason
    FROM turn_attempts WHERE status != 'running' AND settled_at IS NOT NULL
    ORDER BY settled_at DESC LIMIT ?
  ) recent LEFT JOIN actors a ON a.id = recent.actor_id
  WHERE recent.status IN ('failed','exhausted','interrupted','blocked','released')
  ORDER BY recent.settled_at DESC
`;

const DIAGNOSTICS_ASSISTANT_TELEMETRY_SQL = `
  SELECT json_extract(data, '$.runtimeMode') AS mode, json_extract(data, '$.driverId') AS driver,
         json_extract(data, '$.configRejectionCode') AS rejection
  FROM (
    SELECT CASE WHEN json_valid(meta) THEN meta ELSE '{}' END AS data
    FROM messages_meta WHERE actor_id = ? AND turn_id = ? AND role = 'assistant'
    ORDER BY created_at DESC, rowid DESC LIMIT 1
  )
`;

const DIAGNOSTICS_RUNNER_COUNT_SQL =
  `SELECT json_extract(val, '$.runnerCount') AS n FROM kernel_meta WHERE key='runner_capacity'`;

const DIAGNOSTICS_ENGINE_HEALTH_SQL = `
  SELECT engine, error_code, reason, tripped_at, updated_at
  FROM engine_health
  WHERE state != 'healthy'
  ORDER BY updated_at DESC LIMIT ?
`;

const DIAGNOSTICS_SYSTEM_ALERTS_SQL = `
  SELECT created_at,
         CASE WHEN json_valid(payload) THEN json_extract(payload, '$.reason') ELSE NULL END AS reason,
         CASE WHEN json_valid(payload) THEN json_extract(payload, '$.code') ELSE NULL END AS code,
         CASE WHEN json_valid(payload) THEN json_extract(payload, '$.event') ELSE NULL END AS event
  FROM inbox
  WHERE kind = 'alert'
  ORDER BY created_at DESC, seq DESC LIMIT ?
`;

const DIAGNOSTICS_FAILED_ATTEMPTS_SQL = `
  SELECT settled_at, status, substr(failure_reason, 1, 240) AS reason
  FROM turn_attempts
  WHERE status IN ('failed','exhausted','interrupted','blocked','released') AND settled_at IS NOT NULL
  ORDER BY settled_at DESC LIMIT ?
`;

const HEALTHZ_STALLED_TURNS_SQL = `
  SELECT COUNT(*) AS n
  FROM turn_attempts
  WHERE status = 'running'
    AND (? - COALESCE(updated_at, started_at)) >= ?
`;

const HEALTHZ_NODES_STATUS_SQL = `SELECT node_id, status FROM nodes`;

export function queryLiveDbEpoch(db: DatabaseSync | null | undefined): string | null {
  if (!db || typeof db.prepare !== 'function') return null;
  try {
    const stmt = getCachedPreparedStatement(db, LIVE_DB_EPOCH_SQL);
    if (!stmt) return null;
    const row = stmt.get() as { val?: unknown } | undefined;
    return typeof row?.val === 'string' && row.val ? row.val : null;
  } catch {
    return null;
  }
}

export function queryLiveHistoryCounts(db: DatabaseSync): { issues: number; messages: number } {
  try {
    const issuesStmt = getCachedPreparedStatement(db, COUNT_ISSUES_SQL);
    const inboxStmt = getCachedPreparedStatement(db, COUNT_INBOX_SQL);
    const metaStmt = getCachedPreparedStatement(db, COUNT_MESSAGES_META_SQL);
    if (!issuesStmt || !inboxStmt || !metaStmt) return { issues: 0, messages: 0 };
    const issues = Number((issuesStmt.get() as { n?: number } | undefined)?.n ?? 0);
    const inbox = Number((inboxStmt.get() as { n?: number } | undefined)?.n ?? 0);
    const meta = Number((metaStmt.get() as { n?: number } | undefined)?.n ?? 0);
    return { issues, messages: inbox + meta };
  } catch {
    return { issues: 0, messages: 0 };
  }
}

export function queryActionableQueueDepth(db: DatabaseSync, nowMs: number): number | null {
  try {
    const stmt = getCachedPreparedStatement(db, ACTIONABLE_QUEUE_DEPTH_SQL);
    if (!stmt) return null;
    const n = Number((stmt.get(nowMs) as { cnt?: unknown } | undefined)?.cnt);
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}

export function queryDiagnosticsRecentFailures(
  db: DatabaseSync,
  limit = 500,
): DiagnosticsRecentFailureRow[] {
  const stmt = getCachedPreparedStatement(db, DIAGNOSTICS_RECENT_FAILURES_SQL);
  if (!stmt) throw new Error('diagnostics_recent_failures_unavailable');
  return stmt.all(limit) as unknown as DiagnosticsRecentFailureRow[];
}

export function queryDiagnosticsAssistantTurnTelemetry(
  db: DatabaseSync,
  actorId: string,
  turnId: string,
): DiagnosticsTurnTelemetryRow | null {
  const stmt = getCachedPreparedStatement(db, DIAGNOSTICS_ASSISTANT_TELEMETRY_SQL);
  if (!stmt) return null;
  return (stmt.get(actorId, turnId) as DiagnosticsTurnTelemetryRow | undefined) ?? null;
}

export function queryDiagnosticsRunnerCount(db: DatabaseSync): unknown {
  const stmt = getCachedPreparedStatement(db, DIAGNOSTICS_RUNNER_COUNT_SQL);
  if (!stmt) return undefined;
  return (stmt.get() as { n?: unknown } | undefined)?.n;
}

export function queryDiagnosticsEngineHealthErrors(
  db: DatabaseSync,
  limit = 4,
): DiagnosticsEngineHealthRow[] {
  try {
    const stmt = getCachedPreparedStatement(db, DIAGNOSTICS_ENGINE_HEALTH_SQL);
    if (!stmt) return [];
    return stmt.all(limit) as unknown as DiagnosticsEngineHealthRow[];
  } catch {
    return [];
  }
}

export function queryDiagnosticsSystemAlerts(
  db: DatabaseSync,
  limit = 6,
): DiagnosticsAlertRow[] {
  try {
    const stmt = getCachedPreparedStatement(db, DIAGNOSTICS_SYSTEM_ALERTS_SQL);
    if (!stmt) return [];
    return stmt.all(limit) as unknown as DiagnosticsAlertRow[];
  } catch {
    return [];
  }
}

export function queryDiagnosticsFailedTurnAttempts(
  db: DatabaseSync,
  limit = 40,
): DiagnosticsFailedAttemptRow[] {
  try {
    const stmt = getCachedPreparedStatement(db, DIAGNOSTICS_FAILED_ATTEMPTS_SQL);
    if (!stmt) return [];
    return stmt.all(limit) as unknown as DiagnosticsFailedAttemptRow[];
  } catch {
    return [];
  }
}

export function queryHealthzStalledTurnsCount(db: DatabaseSync, nowMs: number, thresholdMs: number): number {
  try {
    const stmt = getCachedPreparedStatement(db, HEALTHZ_STALLED_TURNS_SQL);
    if (!stmt) return 0;
    const row = stmt.get(nowMs, thresholdMs) as { n?: unknown } | undefined;
    return Math.max(0, Number(row?.n ?? 0) || 0);
  } catch {
    return 0;
  }
}

export function queryHealthzNodeStatuses(db: DatabaseSync): Array<{ node_id: string; status: string }> {
  try {
    const stmt = getCachedPreparedStatement(db, HEALTHZ_NODES_STATUS_SQL);
    if (!stmt) return [];
    return stmt.all() as unknown as Array<{ node_id: string; status: string }>;
  } catch {
    return [];
  }
}

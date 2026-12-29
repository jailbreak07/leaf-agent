import type { DatabaseSync } from 'node:sqlite';
import { getCachedPreparedStatement, hasTable, hasTableColumn } from './db.ts';
import { deriveNoteTopic } from './pinned-notes.ts';
import {
  MESSAGE_TOKEN_JSON_EXTRACT_PATHS_SQL,
  extractPromptTokensFromTuple,
  parseExtractedJsonTuple,
} from './turn-telemetry-ro.ts';
import {
  MESSAGE_SPEND_SQL,
  createProviderSpendSupersessionLookup,
  filterProviderSpendRows,
  type ProviderSpendAccountingRow,
} from './workspace-budget.ts';

export interface ActiveResourceWorkerRow {
  readonly id: string;
  readonly name: string;
  readonly kind: string;
  readonly project_id: string | null;
  readonly status: string;
  readonly work_dir: string | null;
  readonly updated_at: number;
  readonly active_turn_started_at?: number | null;
}

export interface ActiveResourceWorkersSnapshot {
  readonly activeRows: ActiveResourceWorkerRow[];
  readonly tokenMap: Map<string, { tokens: number; rows: number }>;
}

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

export interface ActiveActorHierarchyRow {
  readonly id: string;
  readonly parent_id?: string | null;
  readonly status?: string | null;
}

export interface ActiveIssueWorkerRow {
  readonly id: string;
  readonly status: string;
}

export interface ActorNameLookupRow {
  readonly id?: string;
  readonly kind?: string;
  readonly name?: string;
  readonly status?: string;
}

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

export interface DiscoveryInputRow {
  readonly drained_at: number | null;
  readonly status: string | null;
  readonly turn_id: string | null;
  readonly attempt_status: string | null;
  readonly lease_epoch: number | null;
}

export const RUNNING_ACTORS_SQL =
  "SELECT id FROM actors WHERE kind IN ('root', 'worker') AND status = 'running'";

const ACTIVE_ACTOR_HIERARCHY_SQL =
  `SELECT id, parent_id, status FROM actors WHERE status NOT IN ('closed', 'killed', 'exited')`;

const ACTIVE_ISSUE_WORKERS_SQL = `SELECT id, status FROM actors WHERE kind = 'worker' AND issue_id = ? COLLATE NOCASE AND id != ?
  AND status NOT IN ('closed', 'killed', 'exited')`;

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

const ACTIVE_RESOURCE_WORKERS_SQL = `SELECT id, name, kind, project_id, status, work_dir, updated_at FROM actors
  WHERE status NOT IN ('exited', 'closed', 'killed')
  ORDER BY CASE WHEN status = 'running' THEN 0 WHEN status = 'waiting' THEN 1 ELSE 2 END, updated_at DESC LIMIT ?`;

const WORKER_TOKEN_WINDOW_MSG_SQL = `SELECT actor_id, token_count,
  CASE WHEN json_valid(meta) THEN json_extract(
    meta,
    ${MESSAGE_TOKEN_JSON_EXTRACT_PATHS_SQL},
    '$.thinkingTokens',
    '$.usage.thinkingTokens'
  ) END AS ext
FROM messages_meta
WHERE kind IN ('assistant', 'delegate')
  AND created_at >= ?
  AND ${MESSAGE_SPEND_SQL}`;

const WORKER_TOKEN_WINDOW_API_SQL = `SELECT actor_id,
  CASE WHEN json_valid(meta) THEN json_extract(
    meta,
    ${MESSAGE_TOKEN_JSON_EXTRACT_PATHS_SQL},
    '$.thinkingTokens',
    '$.usage.thinkingTokens'
  ) END AS ext
FROM api_spend
WHERE created_at >= ?`;
const RUNNING_TURN_STARTED_AT_SQL = `SELECT actor_id, started_at FROM turn_attempts
  WHERE status = 'running'
  ORDER BY lease_epoch DESC, updated_at DESC`;
// Unary `+actor_id` suppresses SQLite's ANY(actor_id) skip-scan on idx_messages_actor_created
// so windowed scans always use the covering index idx_messages_created_at(created_at, actor_id, token_count).
export const WORKER_TOKEN_WINDOW_SQL =
  `SELECT actor_id, SUM(token_count) AS tokens, COUNT(*) AS rows FROM messages_meta WHERE created_at >= ? GROUP BY +actor_id`;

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

const HAS_UNRESOLVED_PENDING_OWNER_REQUEST_SQL = `
  SELECT 1
  FROM owner_requests r
  LEFT JOIN inbox ib ON ib.seq = r.inbox_seq
  WHERE r.issue_id = ?
    AND r.resolved_at IS NULL
    AND (ib.seq IS NULL OR ib.drained_at IS NULL OR ib.deliver_at <= ?)
  LIMIT 1
`;

const UNPINNED_NOTE_IDS_SQL = `
  SELECT id
  FROM messages_meta
  WHERE kind = 'note' AND (NOT json_valid(meta) OR COALESCE(json_extract(meta, '$.systemPin'), 0) != 1)
  ORDER BY
    CASE WHEN json_valid(meta) AND (json_extract(meta, '$.systemPin') = 0 OR json_extract(meta, '$.unpinnedAt') IS NOT NULL) THEN 0 ELSE 1 END ASC,
    COALESCE(CASE WHEN json_valid(meta) THEN CAST(json_extract(meta, '$.unpinnedAt') AS INTEGER) END, created_at) DESC,
    rowid DESC
  LIMIT ?
`;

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

const LATEST_DISCOVERY_INPUT_SQL = `
  SELECT i.drained_at, link.status, a.turn_id, a.status AS attempt_status, a.lease_epoch
  FROM inbox i
  LEFT JOIN turn_attempt_inbox link ON link.actor_id = i.target_actor_id AND link.inbox_seq = i.seq
  LEFT JOIN turn_attempts a ON a.actor_id = link.actor_id AND a.attempt_id = link.attempt_id
  WHERE i.seq = ? AND i.target_actor_id = ? AND i.sender_id = 'user'
    AND CASE WHEN json_valid(i.payload) THEN json_extract(i.payload, '$.discovery.id') END = ?
  ORDER BY link.updated_at DESC, a.lease_epoch DESC, link.attempt_num DESC LIMIT 1
`;

const DISCOVERY_REPLY_WITHOUT_TURN_SQL = `
  SELECT 1 FROM inbox
  WHERE seq > ? AND target_actor_id = 'user'
    AND sender_id IN (?, 'root') AND ref_id IS NULL
  LIMIT 1
`;

const DISCOVERY_REPLY_WITH_TURN_SQL = `
  SELECT 1 FROM inbox i
  WHERE i.seq > ? AND i.target_actor_id = 'user' AND i.ref_id IS NULL
    AND (
      (i.sender_id IN (?, 'root') AND (
        NOT json_valid(i.payload)
        OR json_extract(i.payload, '$.turnId') IS NULL
        OR json_extract(i.payload, '$.turnId') = ?
        OR (? = 1 AND EXISTS (
          SELECT 1 FROM turn_attempts ta
          WHERE ta.actor_id = ? AND ta.turn_id = json_extract(i.payload, '$.turnId')
            AND ta.lease_epoch >= ?
        ))
      ))
      OR (i.sender_id = 'system' AND (
        (json_valid(i.payload) AND json_extract(i.payload, '$.turnId') = ?)
        OR (i.dedup_key IS NOT NULL AND instr(i.dedup_key, ':' || ? || ':') > 0)
      ))
    )
  LIMIT 1
`;

const DISCOVERY_ACTIVE_WORK_SQL = `
  SELECT 1 FROM actors WHERE (id = ? AND status IN ('running', 'waiting'))
    OR (parent_id IN (?, 'root') AND kind = 'worker' AND status IN ('running', 'waiting')
        AND id != ? AND id NOT GLOB 'dream-*')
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

function extractRealUsageTokensFromTuple(ext: unknown): number {
  const tuple = parseExtractedJsonTuple(ext);
  if (!tuple) return 0;
  const extracted = extractPromptTokensFromTuple(tuple);
  const u =
    tuple[0] && typeof tuple[0] === 'object' && !Array.isArray(tuple[0])
      ? (tuple[0] as Record<string, unknown>)
      : null;
  const rawThinking = tuple[15] ?? tuple[14];
  const thinking =
    typeof rawThinking === 'number' && Number.isFinite(rawThinking) && rawThinking > 0
      ? Math.floor(rawThinking)
      : 0;
  const rawExplicitTotal = u?.totalTokens ?? tuple[7];
  const explicitTotal =
    typeof rawExplicitTotal === 'number' && Number.isFinite(rawExplicitTotal) && rawExplicitTotal > 0
      ? Math.floor(rawExplicitTotal)
      : 0;
  return Math.max(explicitTotal, extracted.promptTokens + extracted.outputTokens + thinking);
}

export function queryActiveResourceWorkers(
  db: DatabaseSync,
  tokenWindowSinceMs: number,
  limit = 30,
): ActiveResourceWorkersSnapshot | null {
  try {
    const actorsStmt = getCachedPreparedStatement(db, ACTIVE_RESOURCE_WORKERS_SQL);
    const msgTokStmt = getCachedPreparedStatement(db, WORKER_TOKEN_WINDOW_MSG_SQL);
    if (!actorsStmt || !msgTokStmt) return null;
    const rawRows = actorsStmt.all(limit) as unknown as ActiveResourceWorkerRow[];
    const startedAtByActor = new Map<string, number>();
    try {
      if (hasTable(db, 'turn_attempts')) {
        const runningStmt = getCachedPreparedStatement(db, RUNNING_TURN_STARTED_AT_SQL);
        if (runningStmt) {
          for (const r of runningStmt.all() as Array<{ actor_id: string; started_at: number }>) {
            const startedAt = Number(r.started_at);
            if (!startedAtByActor.has(r.actor_id) && Number.isFinite(startedAt) && startedAt > 0) {
              startedAtByActor.set(r.actor_id, startedAt);
            }
          }
        }
      }
    } catch {
      // minimal/legacy DB without turn_attempts
    }
    const activeRows: ActiveResourceWorkerRow[] = rawRows.map((row) => {
      const startedAt = startedAtByActor.get(row.id) ?? null;
      return startedAt !== null ? { ...row, active_turn_started_at: startedAt } : row;
    });
    const tokenMap = new Map<string, { tokens: number; rows: number }>();
    const addTokens = (actorId: string, tokens: number) => {
      const prev = tokenMap.get(actorId);
      if (prev) {
        prev.tokens += tokens;
        prev.rows += 1;
      } else {
        tokenMap.set(actorId, { tokens, rows: 1 });
      }
    };

    const msgRows = msgTokStmt.all(tokenWindowSinceMs) as Array<{
      actor_id: string;
      token_count: number;
      ext: unknown;
    }>;
    for (const r of msgRows) {
      const usageTokens = extractRealUsageTokensFromTuple(r.ext);
      const fallbackTokens = Math.max(0, Number(r.token_count ?? 0));
      addTokens(r.actor_id, usageTokens > 0 ? usageTokens : fallbackTokens);
    }

    const hasApiSpend = hasTableColumn(db, 'api_spend', 'meta') && hasTableColumn(db, 'api_spend', 'created_at');
    if (hasApiSpend) {
      const apiStmt = getCachedPreparedStatement(db, WORKER_TOKEN_WINDOW_API_SQL);
      if (apiStmt) {
        const apiRows = apiStmt.all(tokenWindowSinceMs) as Array<{ actor_id: string; ext: unknown }>;
        for (const r of apiRows) {
          const usageTokens = extractRealUsageTokensFromTuple(r.ext);
          if (usageTokens > 0) addTokens(r.actor_id, usageTokens);
        }
      }
    }

    if (
      hasTable(db, 'provider_spend_accounting') &&
      hasTableColumn(db, 'provider_spend_accounting', 'input_tokens') &&
      hasTableColumn(db, 'provider_spend_accounting', 'output_tokens') &&
      hasTableColumn(db, 'provider_spend_accounting', 'created_at')
    ) {
      const hasAccountingId = hasTableColumn(db, 'provider_spend_accounting', 'accounting_id');
      const hasTurnId = hasTableColumn(db, 'provider_spend_accounting', 'turn_id');
      const mirrorPred =
        hasAccountingId && hasTableColumn(db, 'api_spend', 'accounting_id')
          ? `AND NOT EXISTS (SELECT 1 FROM api_spend a WHERE a.accounting_id = p.accounting_id)`
          : '';
      const providerSql = `SELECT ${hasAccountingId ? 'p.accounting_id' : "'' AS accounting_id"},
          p.actor_id, ${hasTurnId ? 'p.turn_id' : "'' AS turn_id"}, p.cost_cents,
          p.input_tokens, p.output_tokens, p.created_at
        FROM provider_spend_accounting p
        WHERE p.created_at >= ?
          AND (p.input_tokens > 0 OR p.output_tokens > 0)
          ${mirrorPred}`;
      const provStmt = getCachedPreparedStatement(db, providerSql);
      if (provStmt) {
        const candidates = provStmt.all(tokenWindowSinceMs) as unknown as ProviderSpendAccountingRow[];
        if (candidates.length > 0) {
          const visible = filterProviderSpendRows(candidates, createProviderSpendSupersessionLookup(db));
          for (const p of visible) {
            const tokens = Math.max(0, Number(p.input_tokens ?? 0)) + Math.max(0, Number(p.output_tokens ?? 0));
            if (tokens > 0) addTokens(p.actor_id, tokens);
          }
        }
      }
    }

    return { activeRows, tokenMap };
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
  return stmt.all(norm, excludeActorId) as unknown as ActiveIssueWorkerRow[];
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

export function queryUnpinnedNoteIds(
  db: DatabaseSync | null | undefined,
  limit = 200,
): string[] {
  if (!db || typeof db.prepare !== 'function') return [];
  try {
    const stmt = getCachedPreparedStatement(db, UNPINNED_NOTE_IDS_SQL);
    if (!stmt) return [];
    const rows = stmt.all(limit) as Array<{ id: string }>;
    return rows.map((r) => r.id);
  } catch {
    return [];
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

export function queryLatestDiscoveryInput(
  db: DatabaseSync | null | undefined,
  seq: number,
  targetActorId: string,
  discoveryId: string,
): DiscoveryInputRow | undefined {
  if (!db || typeof db.prepare !== 'function') return undefined;
  const stmt = getCachedPreparedStatement(db, LATEST_DISCOVERY_INPUT_SQL);
  if (!stmt) return undefined;
  return stmt.get(seq, targetActorId, discoveryId) as DiscoveryInputRow | undefined;
}

export function hasDiscoveryReplyInDb(
  db: DatabaseSync | null | undefined,
  seq: number,
  targetActorId: string,
  row: DiscoveryInputRow,
): boolean {
  if (!db || typeof db.prepare !== 'function') return false;
  if (row.turn_id === null) {
    const stmt = getCachedPreparedStatement(db, DISCOVERY_REPLY_WITHOUT_TURN_SQL);
    if (!stmt) return false;
    return Boolean(stmt.get(seq, targetActorId));
  }
  const settled = row.status !== 'running' || row.attempt_status !== 'running';
  const leaseEpoch = row.lease_epoch ?? 0;
  const stmt = getCachedPreparedStatement(db, DISCOVERY_REPLY_WITH_TURN_SQL);
  if (!stmt) return false;
  return Boolean(
    stmt.get(
      seq,
      targetActorId,
      row.turn_id,
      settled ? 1 : 0,
      targetActorId,
      leaseEpoch,
      row.turn_id,
      row.turn_id,
    ),
  );
}

export function hasActiveDiscoveryWorkInDb(
  db: DatabaseSync | null | undefined,
  targetActorId: string,
  excludeActorId: string,
): boolean {
  if (!db || typeof db.prepare !== 'function') return false;
  const stmt = getCachedPreparedStatement(db, DISCOVERY_ACTIVE_WORK_SQL);
  if (!stmt) return false;
  return Boolean(stmt.get(targetActorId, targetActorId, excludeActorId));
}

export interface PinnedNoteSummaryRow {
  id: string;
  text: string;
}

export interface PinnedNoteEditMeta {
  actorId: string;
  scope: string;
  sources?: string[];
  topic?: string;
  pinnedBy: string;
}

const PINNED_NOTES_SUMMARY_SQL = `
  SELECT id, COALESCE(NULLIF(json_extract(meta, '$.content'), ''), summary) AS text
  FROM messages_meta
  WHERE kind = 'note' AND json_valid(meta) AND json_extract(meta, '$.systemPin') = 1
  ORDER BY created_at DESC, rowid DESC
`;

const PINNED_NOTE_META_BY_ID_SQL = `
  SELECT meta, actor_id, summary
  FROM messages_meta
  WHERE id = ? AND kind = 'note'
    AND json_valid(meta) AND json_extract(meta, '$.systemPin') = 1
`;

export function queryPinnedNotesSummary(db: DatabaseSync): PinnedNoteSummaryRow[] {
  const stmt = getCachedPreparedStatement(db, PINNED_NOTES_SUMMARY_SQL);
  if (!stmt) return [];
  return stmt.all() as unknown as PinnedNoteSummaryRow[];
}

export function queryPinnedNoteMeta(db: DatabaseSync, id: string): PinnedNoteEditMeta | null {
  const stmt = getCachedPreparedStatement(db, PINNED_NOTE_META_BY_ID_SQL);
  if (!stmt) return null;
  const row = stmt.get(id) as { meta?: unknown; actor_id?: unknown; summary?: unknown } | undefined;
  if (!row) return null;
  const meta = JSON.parse(String(row.meta)) as Record<string, unknown>;
  // Older pins have no provenance. Compare against the pre-edit body only.
  const explicit =
    meta.topicSource === 'explicit' ||
    (meta.topicSource == null && meta.topic !== deriveNoteTopic(String(meta.content || row.summary || ''), id));
  const sources = Array.isArray(meta.sources)
    ? meta.sources.filter((s): s is string => typeof s === 'string')
    : undefined;
  return {
    actorId: String(row.actor_id),
    scope: typeof meta.scope === 'string' && meta.scope ? meta.scope : 'global',
    sources,
    topic: explicit && typeof meta.topic === 'string' ? meta.topic : undefined,
    pinnedBy: typeof meta.pinnedBy === 'string' && meta.pinnedBy ? meta.pinnedBy : String(row.actor_id),
  };
}

const HEALTHZ_STALLED_TURNS_SQL = `
  SELECT COUNT(*) AS n
  FROM turn_attempts
  WHERE status = 'running'
    AND (? - COALESCE(updated_at, started_at)) >= ?
`;

const HEALTHZ_NODES_STATUS_SQL = `SELECT node_id, status FROM nodes`;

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

export function queryRunningTurnStartedAtByActor(
  db: DatabaseSync,
  runningActorIds: readonly string[],
): Map<string, number> {
  const out = new Map<string, number>();
  if (runningActorIds.length === 0) return out;
  try {
    const ph = runningActorIds.map(() => '?').join(', ');
    const rows = db
      .prepare(
        `SELECT actor_id, started_at FROM turn_attempts
         WHERE status = 'running' AND actor_id IN (${ph})
         ORDER BY lease_epoch DESC, updated_at DESC`,
      )
      .all(...runningActorIds) as Array<{ actor_id: string; started_at: number }>;
    for (const r of rows) {
      const startedAt = Number(r.started_at);
      if (!out.has(r.actor_id) && Number.isFinite(startedAt) && startedAt > 0) {
        out.set(r.actor_id, startedAt);
      }
    }
  } catch {
    // ignore on minimal/legacy schema without turn_attempts
  }
  return out;
}

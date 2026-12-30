import type { DatabaseSync } from 'node:sqlite';
import { getCachedPreparedStatement, hasTable, hasTableColumn } from '../db.ts';
import {
  MESSAGE_TOKEN_JSON_EXTRACT_PATHS_SQL,
  extractPromptTokensFromTuple,
  parseExtractedJsonTuple,
} from '../turn-telemetry-ro.ts';
import {
  MESSAGE_SPEND_SQL,
  createProviderSpendSupersessionLookup,
  filterProviderSpendRows,
  type ProviderSpendAccountingRow,
} from '../workspace-budget.ts';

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

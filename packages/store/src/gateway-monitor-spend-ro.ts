import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { hasTable, hasTableColumn } from './db.ts';
import { MESSAGE_TOKEN_JSON_EXTRACT_PATHS_SQL } from './turn-telemetry-ro.ts';
import {
  createProviderSpendSupersessionLookup,
  filterProviderSpendRows,
  MESSAGE_SPEND_SQL,
  type ProviderSpendAccountingRow,
  type ProviderSpendSupersessionLookup,
} from './workspace-budget.ts';

export interface SpendActorBaseRow {
  id: string;
  kind: string;
  name: string;
  project_id: string | null;
  status: string;
  model: string | null;
  budget_cents: number;
  base_spent_cents: number;
  latest_remainder?: number;
  updated_at: number;
  issue_id: string | null;
}

export interface SpendMessageRow {
  rowid?: number;
  actor_id: string;
  cost_cents: number;
  created_at: number;
  ext: string | null;
}

export interface SpendTombstoneRow {
  rowid: number;
  actor_id: string;
  project_id: string | null;
  spent_cents: number;
  latest_remainder?: number;
}

export interface SpendActorsWatermarkRow {
  cnt: number;
  max_u: number;
  sum_s: number;
  sum_b: number;
  inactive_cnt: number;
  model_len: number;
}

export interface SpendApiRemainderDeltaRow {
  actor_id: string;
  remainder: number;
}

/**
 * Prefilter rows in SQL before invoking `json_valid` and `json_extract`.
 * Some subscription CLIs only report equivalent cost, without token counts.
 */
const SPEND_ROW_USAGE_FILTER_SQL =
  `(mm.cost_cents > 0 OR (length(mm.meta) > 2 AND (instr(mm.meta, 'Tokens') > 0 OR instr(mm.meta, 'usage') > 0 OR instr(mm.meta, 'subscriptionEstimatedCents') > 0)))`;

const SPEND_EXT_SELECT_SQL = `CASE WHEN json_valid(mm.meta) THEN json_extract(
    mm.meta,
    ${MESSAGE_TOKEN_JSON_EXTRACT_PATHS_SQL},
    '$.issueId',
    '$.model',
    '$.billingMode',
    '$.subscriptionEstimatedCents',
    '$.localFree',
    '$.baseUrl',
    '$.frozenHead.spec.model',
    '$.prefixHash',
    '$.pricingUnknown',
    '$.driverId'
  ) END AS ext`;

export const MONITOR_SPEND_MSG_WINDOW_SQL = `SELECT
  mm.actor_id,
  mm.cost_cents,
  mm.created_at,
  ${SPEND_EXT_SELECT_SQL}
FROM messages_meta mm
WHERE mm.kind IN ('assistant', 'delegate')
  AND mm.created_at >= ?
  AND ${SPEND_ROW_USAGE_FILTER_SQL} AND ${MESSAGE_SPEND_SQL}`;

export const MONITOR_SPEND_MSG_ALL_SQL = `SELECT
  mm.actor_id,
  mm.cost_cents,
  mm.created_at,
  ${SPEND_EXT_SELECT_SQL}
FROM messages_meta mm
WHERE mm.kind IN ('assistant', 'delegate')
  AND mm.created_at >= 0
  AND ${SPEND_ROW_USAGE_FILTER_SQL} AND ${MESSAGE_SPEND_SQL}`;

export const MONITOR_SPEND_MSG_WINDOW_CHUNK_SQL = `SELECT
  mm.rowid,
  mm.actor_id,
  mm.cost_cents,
  mm.created_at,
  ${SPEND_EXT_SELECT_SQL}
FROM messages_meta mm
WHERE mm.kind = ?
  AND (mm.created_at, mm.rowid) > (?, ?)
  AND ${SPEND_ROW_USAGE_FILTER_SQL} AND ${MESSAGE_SPEND_SQL}
ORDER BY mm.created_at ASC, mm.rowid ASC
LIMIT ?`;

export const MONITOR_SPEND_MSG_ALL_ROWID_CHUNK_SQL = `SELECT
  mm.rowid,
  mm.actor_id,
  mm.cost_cents,
  mm.created_at,
  ${SPEND_EXT_SELECT_SQL}
FROM messages_meta mm NOT INDEXED
WHERE mm.rowid > ? AND mm.rowid <= ?
  AND mm.kind IN ('assistant', 'delegate')
  AND ${SPEND_ROW_USAGE_FILTER_SQL} AND ${MESSAGE_SPEND_SQL}
ORDER BY mm.rowid ASC
LIMIT ?`;

const MONITOR_SPEND_MSG_FROM_CHUNK_SQL = `SELECT
  mm.rowid,
  mm.actor_id,
  mm.cost_cents,
  mm.created_at,
  ${SPEND_EXT_SELECT_SQL}
FROM messages_meta mm
WHERE mm.kind = ?
  AND (mm.created_at, mm.rowid) > (?, ?)
  AND +mm.rowid <= ?
  AND ${SPEND_ROW_USAGE_FILTER_SQL} AND ${MESSAGE_SPEND_SQL}
ORDER BY mm.created_at ASC, mm.rowid ASC
LIMIT ?`;

const MONITOR_SPEND_MSG_RANGE_CHUNK_SQL = `SELECT
  mm.rowid,
  mm.actor_id,
  mm.cost_cents,
  mm.created_at,
  ${SPEND_EXT_SELECT_SQL}
FROM messages_meta mm
WHERE mm.kind = ?
  AND (mm.created_at, mm.rowid) > (?, ?)
  AND mm.created_at < ?
  AND +mm.rowid <= ?
  AND ${SPEND_ROW_USAGE_FILTER_SQL} AND ${MESSAGE_SPEND_SQL}
ORDER BY mm.created_at ASC, mm.rowid ASC
LIMIT ?`;

interface ProviderCoverageRow {
  rowid: number;
  actor_id: string;
  turn_id: string | null;
  accounting_id: string | null;
}

interface RawSpendStmts {
  actors: StatementSync;
  actorsBase: StatementSync;
  actorsWm: StatementSync;
  maxMsgCreatedAt: StatementSync;
  frozenModel: StatementSync;
  apiRemainderDelta?: StatementSync;
  apiFromChunk?: StatementSync;
  apiRangeChunk?: StatementSync;
  apiAll?: StatementSync;
  msgFromChunk: StatementSync;
  msgRangeChunk: StatementSync;
  msgAllRowidChunk: StatementSync;
  providerReplyDelta?: StatementSync;
  providerApiDelta?: StatementSync;
  providerAll?: StatementSync;
  providerFromChunk?: StatementSync;
  providerRangeChunk?: StatementSync;
  providerSupersession?: ProviderSpendSupersessionLookup;
  tombstones?: StatementSync;
}

export interface MonitorSpendReadOnlyQueries {
  readonly hasApiSpend: boolean;
  readonly hasApiRemainderDelta: boolean;
  readonly hasProviderSpend: boolean;
  readonly hasTombstones: boolean;
  readActorsWatermark(): SpendActorsWatermarkRow;
  readActorsWithRemainder(): SpendActorBaseRow[];
  readActorsBase(): SpendActorBaseRow[];
  readApiRemainderDelta(afterRowid: number, maxRowid: number): SpendApiRemainderDeltaRow[];
  readTombstonesChunk(afterRowid: number, maxRowid: number, limit: number): SpendTombstoneRow[];
  readMaxMessageCreatedAt(): number | null;
  readFrozenModelByPrefix(prefixHash: string): string;
  readMessagesAllChunk(afterRowid: number, maxRowid: number, limit: number): SpendMessageRow[];
  readMessagesFromChunk(
    kind: 'assistant' | 'delegate',
    afterAt: number,
    afterRowid: number,
    maxRowid: number,
    limit: number,
  ): SpendMessageRow[];
  readMessagesRangeChunk(
    kind: 'assistant' | 'delegate',
    afterAt: number,
    afterRowid: number,
    beforeAt: number,
    maxRowid: number,
    limit: number,
  ): SpendMessageRow[];
  readApiAllChunk(afterRowid: number, maxRowid: number, limit: number): SpendMessageRow[];
  readApiFromChunk(afterAt: number, afterRowid: number, maxRowid: number, limit: number): SpendMessageRow[];
  readApiRangeChunk(
    afterAt: number,
    afterRowid: number,
    beforeAt: number,
    maxRowid: number,
    limit: number,
  ): SpendMessageRow[];
  readProviderAllChunk(afterRowid: number, maxRowid: number, limit: number): SpendMessageRow[];
  readProviderFromChunk(
    afterAt: number,
    afterRowid: number,
    maxRowid: number,
    limit: number,
  ): SpendMessageRow[];
  readProviderRangeChunk(
    afterAt: number,
    afterRowid: number,
    beforeAt: number,
    maxRowid: number,
    limit: number,
  ): SpendMessageRow[];
  filterProviderRows(rows: SpendMessageRow[]): (SpendMessageRow & ProviderSpendAccountingRow)[];
  readProviderCoverageChunk(
    source: 'messages' | 'api',
    afterRowid: number,
    maxRowid: number,
    limit: number,
  ): ProviderCoverageRow[];
}

const monitorSpendQueriesCache = new WeakMap<DatabaseSync, MonitorSpendReadOnlyQueries>();

function prepareSpendStmts(db: DatabaseSync): RawSpendStmts {
  const hasActorIssueId = hasTableColumn(db, 'actors', 'issue_id');
  const actorIssueSelect = hasActorIssueId ? 'issue_id' : 'NULL AS issue_id';
  const hasApiRemainder = hasTableColumn(db, 'api_spend', 'remainder');
  // Each actor's integer debit is rounded independently. Restore the latest
  // balance (idx_api_spend_actor) before summing across workers and projects.
  const latestRemainderSelect = hasApiRemainder
    ? `COALESCE((SELECT remainder FROM api_spend WHERE actor_id = actors.id
        ORDER BY rowid DESC LIMIT 1), 0) AS latest_remainder`
    : '0 AS latest_remainder';
  const hasApiMicrocents = hasTableColumn(db, 'api_spend', 'cost_microcents');
  const hasProviderSpend = hasTable(db, 'provider_spend_accounting');
  const hasProviderRequiredColumns =
    hasProviderSpend &&
    hasTableColumn(db, 'provider_spend_accounting', 'actor_id') &&
    hasTableColumn(db, 'provider_spend_accounting', 'cost_cents') &&
    hasTableColumn(db, 'provider_spend_accounting', 'created_at');
  const hasTombstones =
    hasTable(db, 'actor_spend_tombstones') &&
    hasTableColumn(db, 'actor_spend_tombstones', 'actor_id') &&
    hasTableColumn(db, 'actor_spend_tombstones', 'project_id') &&
    hasTableColumn(db, 'actor_spend_tombstones', 'spent_cents') &&
    hasTableColumn(db, 'actor_spend_tombstones', 'deleted_at');
  const hasProviderAccountingId = hasTableColumn(db, 'provider_spend_accounting', 'accounting_id');
  const hasProviderTurnId = hasTableColumn(db, 'provider_spend_accounting', 'turn_id');
  const hasProviderInputTokens = hasTableColumn(db, 'provider_spend_accounting', 'input_tokens');
  const hasProviderOutputTokens = hasTableColumn(db, 'provider_spend_accounting', 'output_tokens');
  const providerMirrorPredicate =
    hasProviderAccountingId && hasTableColumn(db, 'api_spend', 'accounting_id')
      ? 'AND NOT EXISTS (SELECT 1 FROM api_spend a WHERE a.accounting_id = p.accounting_id)'
      : '';
  const providerColumn = (column: string, present: boolean, fallback: string) =>
    present ? `p.${column} AS ${column}` : `${fallback} AS ${column}`;
  const providerExpr = (column: string, present: boolean, fallback: string) =>
    present ? `p.${column}` : fallback;

  const providerRows = `SELECT p.rowid, ${providerColumn('accounting_id', hasProviderAccountingId, "''")},
           p.actor_id, ${providerColumn('turn_id', hasProviderTurnId, "''")}, p.cost_cents,
           ${providerColumn('input_tokens', hasProviderInputTokens, '0')},
           ${providerColumn('output_tokens', hasProviderOutputTokens, '0')}, p.created_at,
           json_array(NULL, ${providerExpr('input_tokens', hasProviderInputTokens, '0')}, NULL, 0, 0,
             ${providerExpr('output_tokens', hasProviderOutputTokens, '0')}, NULL, NULL, 0,
             NULL, NULL, NULL, NULL, NULL, NULL, 'provider/unknown', 'billed', NULL, NULL, NULL, NULL, NULL, NULL, NULL) AS ext
    FROM provider_spend_accounting p`;
  const apiRows = `SELECT mm.rowid, mm.actor_id, mm.cost_microcents / 1000000.0 AS cost_cents,
    mm.created_at, ${SPEND_EXT_SELECT_SQL} FROM api_spend mm`;

  return {
    frozenModel: db.prepare(`SELECT json_extract(meta, '$.frozenHead.spec.model') AS model
      FROM messages_meta WHERE kind = 'assistant' AND instr(meta, '"frozenHead"') > 0 AND json_valid(meta)
      AND json_extract(meta, '$.prefixHash') = ? LIMIT 1`),
    ...(hasApiMicrocents
      ? {
          ...(hasApiRemainder
            ? {
                apiRemainderDelta: db.prepare(
                  'SELECT actor_id, remainder FROM api_spend WHERE rowid > ? AND rowid <= ? ORDER BY rowid ASC',
                ),
              }
            : {}),
          apiAll: db.prepare(`${apiRows} WHERE mm.rowid > ? AND mm.rowid <= ? ORDER BY mm.rowid LIMIT ?`),
          apiFromChunk: db.prepare(`${apiRows} WHERE (mm.created_at, mm.rowid) > (?, ?)
            AND +mm.rowid <= ?
            ORDER BY mm.created_at, mm.rowid LIMIT ?`),
          apiRangeChunk: db.prepare(`${apiRows} WHERE (mm.created_at, mm.rowid) > (?, ?)
            AND mm.created_at < ?
            AND +mm.rowid <= ?
            ORDER BY mm.created_at, mm.rowid LIMIT ?`),
        }
      : {}),
    actors: db.prepare(
      `SELECT id, kind, name, project_id, status, model, budget_cents, spent_cents AS base_spent_cents, ${latestRemainderSelect}, updated_at, ${actorIssueSelect} FROM actors`,
    ),
    actorsBase: db.prepare(
      `SELECT id, kind, name, project_id, status, model, budget_cents, spent_cents AS base_spent_cents, updated_at, ${actorIssueSelect} FROM actors`,
    ),
    actorsWm: db.prepare(
      `SELECT COUNT(*) AS cnt,
              COALESCE(MAX(updated_at), 0) AS max_u,
              COALESCE(SUM(spent_cents), 0) AS sum_s,
              COALESCE(SUM(budget_cents), 0) AS sum_b,
              COALESCE(SUM(CASE WHEN status IN ('exited', 'closed', 'killed') THEN 1 ELSE 0 END), 0) AS inactive_cnt,
              COALESCE(SUM(length(COALESCE(model, ''))), 0) AS model_len
       FROM actors`,
    ),
    // Covering index seek on idx_messages_kind_created (kind, created_at) — ~0.03ms.
    maxMsgCreatedAt: db.prepare(
      `SELECT MAX(created_at) AS max_at FROM messages_meta WHERE kind IN ('assistant', 'delegate')`,
    ),
    msgFromChunk: db.prepare(MONITOR_SPEND_MSG_FROM_CHUNK_SQL),
    msgRangeChunk: db.prepare(MONITOR_SPEND_MSG_RANGE_CHUNK_SQL),
    msgAllRowidChunk: db.prepare(MONITOR_SPEND_MSG_ALL_ROWID_CHUNK_SQL),
    ...(hasProviderRequiredColumns
      ? {
          // Use the same high-water rowid for every page. Window reads seek on
          // created_at, while catch-up must include backdated appends.
          providerAll: db.prepare(`${providerRows}
            WHERE p.rowid > ? AND p.rowid <= ? ${providerMirrorPredicate}
            ORDER BY p.rowid LIMIT ?`),
          providerFromChunk: db.prepare(`${providerRows}
            WHERE (p.created_at, p.rowid) > (?, ?) AND +p.rowid <= ? ${providerMirrorPredicate}
            ORDER BY p.created_at, p.rowid LIMIT ?`),
          providerRangeChunk: db.prepare(`${providerRows}
            WHERE (p.created_at, p.rowid) > (?, ?) AND p.created_at < ?
              AND +p.rowid <= ? ${providerMirrorPredicate}
            ORDER BY p.created_at, p.rowid LIMIT ?`),
          providerSupersession: createProviderSpendSupersessionLookup(db),
          // A free reply or an API-backed reply can cover a checkpoint even
          // when the billing query excludes the message. Read only identities.
          providerReplyDelta: hasTableColumn(db, 'messages_meta', 'turn_id')
            ? db.prepare(`SELECT rowid, actor_id, turn_id, NULL AS accounting_id
                FROM messages_meta NOT INDEXED WHERE rowid > ? AND rowid <= ?
                  AND turn_id IS NOT NULL AND kind IN ('assistant', 'delegate')
                ORDER BY rowid LIMIT ?`)
            : undefined,
          providerApiDelta: hasTableColumn(db, 'api_spend', 'accounting_id')
            ? db.prepare(`SELECT rowid, actor_id, NULL AS turn_id, accounting_id
                FROM api_spend WHERE rowid > ? AND rowid <= ? ORDER BY rowid LIMIT ?`)
            : undefined,
        }
      : {}),
    ...(hasTombstones
      ? {
          tombstones: db.prepare(`SELECT t.rowid, t.actor_id, t.project_id, t.spent_cents,
            ${
              hasApiRemainder
                ? `COALESCE((SELECT a.remainder FROM api_spend a
                    WHERE a.actor_id = t.actor_id ORDER BY a.rowid DESC LIMIT 1), 0)`
                : '0'
            } AS latest_remainder
            FROM actor_spend_tombstones t
            WHERE t.rowid > ? AND t.rowid <= ?
            ORDER BY t.rowid LIMIT ?`),
        }
      : {}),
  };
}

export function getMonitorSpendQueries(db: DatabaseSync): MonitorSpendReadOnlyQueries {
  let cached = monitorSpendQueriesCache.get(db);
  if (cached) return cached;

  const stmts = prepareSpendStmts(db);
  cached = {
    hasApiSpend: Boolean(stmts.apiAll),
    hasApiRemainderDelta: Boolean(stmts.apiRemainderDelta),
    hasProviderSpend: Boolean(stmts.providerAll),
    hasTombstones: Boolean(stmts.tombstones),
    readActorsWatermark() {
      return stmts.actorsWm.get() as unknown as SpendActorsWatermarkRow;
    },
    readActorsWithRemainder() {
      return stmts.actors.all() as unknown as SpendActorBaseRow[];
    },
    readActorsBase() {
      return stmts.actorsBase.all() as unknown as SpendActorBaseRow[];
    },
    readApiRemainderDelta(afterRowid, maxRowid) {
      if (!stmts.apiRemainderDelta) return [];
      return stmts.apiRemainderDelta.all(afterRowid, maxRowid) as unknown as SpendApiRemainderDeltaRow[];
    },
    readTombstonesChunk(afterRowid, maxRowid, limit) {
      if (!stmts.tombstones) return [];
      return stmts.tombstones.all(afterRowid, maxRowid, limit) as unknown as SpendTombstoneRow[];
    },
    readMaxMessageCreatedAt() {
      const row = stmts.maxMsgCreatedAt.get() as { max_at?: number | null } | undefined;
      return row?.max_at ?? null;
    },
    readFrozenModelByPrefix(prefixHash) {
      const row = stmts.frozenModel.get(prefixHash) as { model?: string } | undefined;
      return String(row?.model ?? '');
    },
    readMessagesAllChunk(afterRowid, maxRowid, limit) {
      return stmts.msgAllRowidChunk.all(afterRowid, maxRowid, limit) as unknown as SpendMessageRow[];
    },
    readMessagesFromChunk(kind, afterAt, afterRowid, maxRowid, limit) {
      return stmts.msgFromChunk.all(kind, afterAt, afterRowid, maxRowid, limit) as unknown as SpendMessageRow[];
    },
    readMessagesRangeChunk(kind, afterAt, afterRowid, beforeAt, maxRowid, limit) {
      return stmts.msgRangeChunk.all(
        kind,
        afterAt,
        afterRowid,
        beforeAt,
        maxRowid,
        limit,
      ) as unknown as SpendMessageRow[];
    },
    readApiAllChunk(afterRowid, maxRowid, limit) {
      if (!stmts.apiAll) return [];
      return stmts.apiAll.all(afterRowid, maxRowid, limit) as unknown as SpendMessageRow[];
    },
    readApiFromChunk(afterAt, afterRowid, maxRowid, limit) {
      if (!stmts.apiFromChunk) return [];
      return stmts.apiFromChunk.all(afterAt, afterRowid, maxRowid, limit) as unknown as SpendMessageRow[];
    },
    readApiRangeChunk(afterAt, afterRowid, beforeAt, maxRowid, limit) {
      if (!stmts.apiRangeChunk) return [];
      return stmts.apiRangeChunk.all(afterAt, afterRowid, beforeAt, maxRowid, limit) as unknown as SpendMessageRow[];
    },
    readProviderAllChunk(afterRowid, maxRowid, limit) {
      if (!stmts.providerAll) return [];
      return stmts.providerAll.all(afterRowid, maxRowid, limit) as unknown as SpendMessageRow[];
    },
    readProviderFromChunk(afterAt, afterRowid, maxRowid, limit) {
      if (!stmts.providerFromChunk) return [];
      return stmts.providerFromChunk.all(afterAt, afterRowid, maxRowid, limit) as unknown as SpendMessageRow[];
    },
    readProviderRangeChunk(afterAt, afterRowid, beforeAt, maxRowid, limit) {
      if (!stmts.providerRangeChunk) return [];
      return stmts.providerRangeChunk.all(
        afterAt,
        afterRowid,
        beforeAt,
        maxRowid,
        limit,
      ) as unknown as SpendMessageRow[];
    },
    readProviderCoverageChunk(source, afterRowid, maxRowid, limit) {
      const stmt = source === 'messages' ? stmts.providerReplyDelta : stmts.providerApiDelta;
      return stmt ? stmt.all(afterRowid, maxRowid, limit) as unknown as ProviderCoverageRow[] : [];
    },
    filterProviderRows(rows) {
      if (!stmts.providerSupersession) return [];
      return filterProviderSpendRows(
        rows as (SpendMessageRow & ProviderSpendAccountingRow)[],
        stmts.providerSupersession,
      );
    },
  };
  monitorSpendQueriesCache.set(db, cached);
  return cached;
}

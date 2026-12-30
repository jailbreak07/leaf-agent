// Exact SQL GROUP BY actor aggregation & keyset cursor-based pagination helpers.
// Owned by @leaf/store and shared with @leaf/gateway routes so actor counts and
// listings are never silently truncated at hardcoded limits (e.g. 1,000).

import type { DatabaseSync } from 'node:sqlite';
import type {
  ActorAggregateSummary,
  ActorModelAggregateRow,
  CursorActorPage,
  PaginatedActorItem,
} from '../../../platform/src/index.ts';

export type {
  ActorAggregateSummary,
  ActorModelAggregateRow,
  CursorActorPage,
  PaginatedActorItem,
};

export const DEFAULT_ACTOR_PAGE_LIMIT = 100;
export const MAX_ACTOR_PAGE_LIMIT = 500;

export interface ActorCursorSpec {
  updatedAt?: number;
  rowid: number;
}

export type ParseActorCursorResult =
  | { ok: true; value: ActorCursorSpec | null }
  | { ok: false; error: 'invalid_cursor' };

export class InvalidCursorError extends Error {
  readonly status = 400;
  readonly code = 'INVALID_CURSOR';
  constructor(message = 'invalid_cursor') {
    super(message);
    this.name = 'InvalidCursorError';
  }
}

const CANONICAL_CLI_PROVIDERS = new Set(['codex', 'agy', 'opencode', 'devin', 'kimi', 'pi']);

export function classifyModelProvider(modelName: string): string {
  const trimmed = modelName.trim();
  if (!trimmed || trimmed === 'default') return 'default';
  if (trimmed === 'unknown') return 'unknown';
  const slashIdx = trimmed.indexOf('/');
  if (slashIdx > 0) return trimmed.slice(0, slashIdx);
  if (CANONICAL_CLI_PROVIDERS.has(trimmed)) return trimmed;
  if (trimmed.startsWith('claude')) return 'anthropic';
  if (trimmed.startsWith('gpt') || trimmed.startsWith('o1') || trimmed.startsWith('o3')) return 'openai';
  if (trimmed.startsWith('gemini')) return 'google';
  if (trimmed.startsWith('deepseek')) return 'deepseek';
  if (trimmed.startsWith('delegate:')) return trimmed;
  return 'default';
}

export function encodeActorCursor(updatedAt: number, rowid: number): string {
  return `${Math.floor(updatedAt)}:${Math.floor(rowid)}`;
}

export function parseActorCursor(raw: string | null | undefined): ParseActorCursorResult {
  if (raw === undefined || raw === null) return { ok: true, value: null };
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: null };
  const composite = /^(\d+):(\d+)$/.exec(trimmed);
  if (composite) {
    const updatedAt = Number(composite[1]!);
    const rowid = Number(composite[2]!);
    if (
      Number.isSafeInteger(updatedAt) &&
      updatedAt >= 0 &&
      Number.isSafeInteger(rowid) &&
      rowid > 0
    ) {
      return { ok: true, value: { updatedAt, rowid } };
    }
    return { ok: false, error: 'invalid_cursor' };
  }
  if (/^\d+$/.test(trimmed)) {
    const rowid = Number(trimmed);
    if (Number.isSafeInteger(rowid) && rowid > 0) {
      return { ok: true, value: { rowid } };
    }
  }
  return { ok: false, error: 'invalid_cursor' };
}

/**
 * Exact SQL GROUP BY aggregation over the entire `actors` table (no row cap).
 */
export function queryActorAggregateSummary(db: DatabaseSync): ActorAggregateSummary {
  const statusRows = db
    .prepare(`SELECT status, COUNT(*) AS cnt FROM actors GROUP BY status`)
    .all() as Array<{ status: string; cnt: number }>;
  const roleRows = db
    .prepare(`SELECT kind, COUNT(*) AS cnt FROM actors GROUP BY kind`)
    .all() as Array<{ kind: string; cnt: number }>;
  const modelRows = db
    .prepare(
      `SELECT COALESCE(NULLIF(TRIM(model), ''), 'default') AS model,
              COUNT(*) AS cnt,
              COALESCE(SUM(spent_cents), 0) AS spent_cents
       FROM actors
       GROUP BY COALESCE(NULLIF(TRIM(model), ''), 'default')`,
    )
    .all() as Array<{ model: string; cnt: number; spent_cents: number }>;

  let total = 0;
  let running = 0;
  let idle = 0;
  let exited = 0;
  const byStatus: Record<string, number> = {};
  for (const row of statusRows) {
    const status = String(row.status ?? 'unknown');
    const cnt = Number(row.cnt ?? 0);
    byStatus[status] = cnt;
    total += cnt;
    if (status === 'running') running += cnt;
    else if (status === 'exited' || status === 'closed' || status === 'killed') exited += cnt;
    else idle += cnt;
  }

  const byRole: Record<string, number> = {};
  for (const row of roleRows) {
    byRole[String(row.kind ?? 'unknown')] = Number(row.cnt ?? 0);
  }

  const byEngine: Record<string, number> = {};
  const models: ActorModelAggregateRow[] = [];
  for (const row of modelRows) {
    const model = String(row.model ?? 'default');
    const cnt = Number(row.cnt ?? 0);
    const spentCents = Number(row.spent_cents ?? 0);
    const provider = classifyModelProvider(model);
    byEngine[provider] = (byEngine[provider] ?? 0) + cnt;
    models.push({ model, provider, actors: cnt, spentCents });
  }

  return { total, running, idle, exited, byStatus, byRole, byEngine, models };
}

export interface QueryActorPageOptions {
  cursor?: string | null;
  limit?: number;
  defaultLimit?: number;
  maxLimit?: number;
  status?: string;
  kind?: string;
  project?: string;
  minUpdatedAt?: number;
}

/**
 * Deterministic keyset cursor pagination over `actors` with exact SQL `COUNT(*)`.
 */
export function queryActorPage(
  db: DatabaseSync,
  opts: QueryActorPageOptions = {},
): CursorActorPage {
  const maxLimit = opts.maxLimit ?? MAX_ACTOR_PAGE_LIMIT;
  const defaultLimit = opts.defaultLimit ?? DEFAULT_ACTOR_PAGE_LIMIT;
  const rawLimit =
    typeof opts.limit === 'number' && Number.isFinite(opts.limit)
      ? Math.floor(opts.limit)
      : defaultLimit;
  const limit = Math.max(1, Math.min(rawLimit, maxLimit));
  const parsed = parseActorCursor(opts.cursor);
  if (!parsed.ok) throw new InvalidCursorError();
  const parsedCursor = parsed.value;

  const baseWhere: string[] = [];
  const baseParams: Array<string | number> = [];

  if (opts.status) {
    baseWhere.push(`status = ?`);
    baseParams.push(opts.status);
  }
  if (opts.kind) {
    baseWhere.push(`kind = ?`);
    baseParams.push(opts.kind);
  }
  if (opts.project) {
    baseWhere.push(`project_id = ?`);
    baseParams.push(opts.project);
  }
  if (opts.minUpdatedAt !== undefined && Number.isFinite(opts.minUpdatedAt)) {
    baseWhere.push(`updated_at >= ?`);
    baseParams.push(Math.floor(opts.minUpdatedAt));
  }

  const baseWhereSql = baseWhere.length > 0 ? `WHERE ${baseWhere.join(' AND ')}` : '';
  const totalRow = db
    .prepare(`SELECT COUNT(*) AS cnt FROM actors ${baseWhereSql}`)
    .get(...baseParams) as { cnt: number };
  const total = Number(totalRow?.cnt ?? 0);

  const pageWhere = [...baseWhere];
  const pageParams = [...baseParams];
  let orderSql = 'ORDER BY updated_at DESC, rowid DESC';
  if (parsedCursor) {
    if (parsedCursor.updatedAt !== undefined) {
      pageWhere.push(`(updated_at < ? OR (updated_at = ? AND rowid < ?))`);
      pageParams.push(parsedCursor.updatedAt, parsedCursor.updatedAt, parsedCursor.rowid);
    } else {
      pageWhere.push(`rowid < ?`);
      pageParams.push(parsedCursor.rowid);
      orderSql = 'ORDER BY rowid DESC';
    }
  }

  const pageWhereSql = pageWhere.length > 0 ? `WHERE ${pageWhere.join(' AND ')}` : '';
  const rows = db
    .prepare(
      `SELECT rowid, id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at
       FROM actors
       ${pageWhereSql}
       ${orderSql}
       LIMIT ?`,
    )
    .all(...pageParams, limit + 1) as unknown as Array<PaginatedActorItem & { rowid: number }>;

  const more = rows.length > limit;
  const slice = more ? rows.slice(0, limit) : rows;
  const last = slice.at(-1);
  const nextCursor =
    more && last
      ? parsedCursor && parsedCursor.updatedAt === undefined
        ? String(Number(last.rowid))
        : encodeActorCursor(Number(last.updated_at), Number(last.rowid))
      : null;

  const items: PaginatedActorItem[] = slice.map((r) => ({
    id: r.id,
    kind: r.kind,
    name: r.name,
    parent_id: r.parent_id ?? null,
    project_id: r.project_id ?? null,
    status: r.status,
    model: r.model ?? null,
    work_dir: r.work_dir ?? null,
    budget_cents: Number(r.budget_cents ?? 0),
    spent_cents: Number(r.spent_cents ?? 0),
    updated_at: Number(r.updated_at ?? 0),
  }));

  return { items, total, limit, more, nextCursor };
}

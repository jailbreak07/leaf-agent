// Exact SQL GROUP BY actor aggregation & keyset cursor-based pagination helpers.
// Shared across @leaf/gateway routes and @leaf/platform diagnostics so actor counts
// and listings are never silently truncated at hardcoded limits (e.g. 1,000).

import os from 'node:os';
import type { DatabaseSync } from 'node:sqlite';

export const DEFAULT_ACTOR_PAGE_LIMIT = 100;
export const MAX_ACTOR_PAGE_LIMIT = 500;

export interface ActorModelAggregateRow {
  model: string;
  provider: string;
  actors: number;
  spentCents: number;
}

export interface ActorAggregateSummary {
  total: number;
  running: number;
  idle: number;
  exited: number;
  byStatus: Record<string, number>;
  byRole: Record<string, number>;
  byEngine: Record<string, number>;
  models: ActorModelAggregateRow[];
}

export interface PaginatedActorItem {
  id: string;
  kind: string;
  name: string;
  parent_id: string | null;
  project_id: string | null;
  status: string;
  model: string | null;
  work_dir: string | null;
  budget_cents: number;
  spent_cents: number;
  updated_at: number;
}

export interface CursorActorPage {
  items: PaginatedActorItem[];
  total: number;
  limit: number;
  more: boolean;
  nextCursor: string | null;
}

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

export type ResourcesRange = '24h' | '7d' | '30d' | 'all';

export const RESOURCES_RANGE_MS: Readonly<Record<ResourcesRange, number | null>> = {
  '24h': 86_400_000,
  '7d': 7 * 86_400_000,
  '30d': 30 * 86_400_000,
  all: null,
};

export function normalizeResourcesRange(raw?: string | null): ResourcesRange {
  const norm = (raw ?? '').trim().toLowerCase();
  if (norm === '7d' || norm === '30d' || norm === 'all' || norm === '24h') return norm;
  return '24h';
}

export interface GatewayResourcesSpendModelEntry {
  id: string;
  billedCostCents: number;
  subscriptionEstimatedCents: number;
  estimatedEquivalentCents: number;
}

export interface GatewayResourcesSpendInput {
  window: ResourcesRange;
  billedCostCents: number;
  subscriptionEstimatedCents: number;
  estimatedEquivalentCents: number;
  lifetimeSpentCents: number;
  byModel: readonly GatewayResourcesSpendModelEntry[];
  byActor: readonly { actorId: string; billedCostCents: number }[];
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

const sumCents = (a: number, b: number): number => Math.round((a + b) * 1e6) / 1e6;

function dbHasTable(db: DatabaseSync, table: string): boolean {
  try {
    return Boolean(
      db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1`).get(table),
    );
  } catch {
    return false;
  }
}

function dbHasColumn(db: DatabaseSync, table: string, column: string): boolean {
  if (!dbHasTable(db, table)) return false;
  try {
    const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: string }>;
    return rows.some((r) => r.name === column);
  } catch {
    return false;
  }
}

function hasAnySpendLedgerRows(db: DatabaseSync): boolean {
  if (dbHasTable(db, 'api_spend') && db.prepare(`SELECT 1 FROM api_spend LIMIT 1`).get()) {
    return true;
  }
  if (
    dbHasTable(db, 'provider_spend_accounting') &&
    db.prepare(`SELECT 1 FROM provider_spend_accounting LIMIT 1`).get()
  ) {
    return true;
  }
  if (dbHasTable(db, 'messages_meta')) {
    const hit = db
      .prepare(
        `SELECT 1 FROM messages_meta
         WHERE kind IN ('assistant', 'delegate')
           AND (cost_cents > 0 OR (length(meta) > 2 AND (instr(meta, 'Tokens') > 0 OR instr(meta, 'usage') > 0 OR instr(meta, 'subscriptionEstimatedCents') > 0)))
         LIMIT 1`,
      )
      .get();
    if (hit) return true;
  }
  return false;
}

interface ActorLifetimeRow {
  id: string;
  model: string | null;
  spent_cents: number;
  updated_at: number;
  latest_remainder: number;
}

interface TombstoneLifetimeRow {
  actor_id: string;
  spent_cents: number;
  deleted_at: number;
  latest_remainder: number;
}

function readActorLifetimeRows(db: DatabaseSync): ActorLifetimeRow[] {
  const hasApiRem = dbHasColumn(db, 'api_spend', 'remainder');
  const remSql = hasApiRem
    ? `COALESCE((SELECT a.remainder FROM api_spend a WHERE a.actor_id = actors.id ORDER BY a.rowid DESC LIMIT 1), 0)`
    : '0';
  return db
    .prepare(
      `SELECT id, model, spent_cents, updated_at, ${remSql} AS latest_remainder FROM actors`,
    )
    .all() as unknown as ActorLifetimeRow[];
}

function readTombstoneLifetimeRows(db: DatabaseSync): TombstoneLifetimeRow[] {
  if (!dbHasTable(db, 'actor_spend_tombstones')) return [];
  const hasApiRem = dbHasColumn(db, 'api_spend', 'remainder');
  const remSql = hasApiRem
    ? `COALESCE((SELECT a.remainder FROM api_spend a WHERE a.actor_id = t.actor_id ORDER BY a.rowid DESC LIMIT 1), 0)`
    : '0';
  return db
    .prepare(
      `SELECT t.actor_id, t.spent_cents, t.deleted_at, ${remSql} AS latest_remainder
       FROM actor_spend_tombstones t`,
    )
    .all() as unknown as TombstoneLifetimeRow[];
}

function readLedgerSpendFallback(
  db: DatabaseSync,
  range: ResourcesRange,
  cutoff: number | null,
): GatewayResourcesSpendInput {
  const byModelMap = new Map<
    string,
    { id: string; billedCostCents: number; subscriptionEstimatedCents: number; estimatedEquivalentCents: number }
  >();
  const byActorMap = new Map<string, number>();
  let billedCostCents = 0;
  let subscriptionEstimatedCents = 0;

  const recordTurn = (actorId: string, model: string, billed: number, subEst: number) => {
    const cleanModel = model.trim() || 'unknown';
    const b = Math.max(0, Number.isFinite(billed) ? billed : 0);
    const s = Math.max(0, Number.isFinite(subEst) ? subEst : 0);
    if (b <= 0 && s <= 0) return;
    billedCostCents = sumCents(billedCostCents, b);
    subscriptionEstimatedCents = sumCents(subscriptionEstimatedCents, s);
    if (b > 0) byActorMap.set(actorId, sumCents(byActorMap.get(actorId) ?? 0, b));
    let entry = byModelMap.get(cleanModel);
    if (!entry) {
      entry = { id: cleanModel, billedCostCents: 0, subscriptionEstimatedCents: 0, estimatedEquivalentCents: 0 };
      byModelMap.set(cleanModel, entry);
    }
    entry.billedCostCents = sumCents(entry.billedCostCents, b);
    entry.subscriptionEstimatedCents = sumCents(entry.subscriptionEstimatedCents, s);
    entry.estimatedEquivalentCents = sumCents(entry.billedCostCents, entry.subscriptionEstimatedCents);
  };

  if (dbHasTable(db, 'messages_meta')) {
    const rows = db
      .prepare(
        `SELECT actor_id, cost_cents,
                CASE WHEN json_valid(meta) THEN COALESCE(NULLIF(TRIM(json_extract(meta, '$.model')), ''), NULLIF(TRIM(json_extract(meta, '$.frozenHead.spec.model')), ''), 'unknown') ELSE 'unknown' END AS model,
                CASE WHEN json_valid(meta) THEN json_extract(meta, '$.subscriptionEstimatedCents') ELSE NULL END AS sub_est
         FROM messages_meta
         WHERE kind IN ('assistant', 'delegate')
           AND (${cutoff === null ? '1 = 1' : 'created_at >= ?'})
           AND CASE WHEN json_valid(meta) THEN json_extract(meta, '$.apiSpend') IS NOT 1 ELSE 1 END
           AND (cost_cents > 0 OR (length(meta) > 2 AND instr(meta, 'subscriptionEstimatedCents') > 0))`,
      )
      .all(...(cutoff === null ? [] : [cutoff])) as Array<{
      actor_id: string;
      cost_cents: number;
      model: string;
      sub_est: unknown;
    }>;
    for (const r of rows) {
      const billed = Math.max(0, Number(r.cost_cents ?? 0));
      const subEst =
        billed === 0 && typeof r.sub_est === 'number' && Number.isFinite(r.sub_est) && r.sub_est > 0
          ? r.sub_est
          : 0;
      recordTurn(r.actor_id, String(r.model ?? 'unknown'), billed, subEst);
    }
  }

  const hasApiSpend = dbHasColumn(db, 'api_spend', 'cost_microcents');
  if (hasApiSpend) {
    const rows = db
      .prepare(
        `SELECT actor_id, cost_microcents / 1000000.0 AS cost_cents,
                CASE WHEN json_valid(meta) THEN COALESCE(NULLIF(TRIM(json_extract(meta, '$.model')), ''), 'unknown') ELSE 'unknown' END AS model,
                CASE WHEN json_valid(meta) THEN json_extract(meta, '$.subscriptionEstimatedCents') ELSE NULL END AS sub_est
         FROM api_spend
         WHERE ${cutoff === null ? '1 = 1' : 'created_at >= ?'}`,
      )
      .all(...(cutoff === null ? [] : [cutoff])) as Array<{
      actor_id: string;
      cost_cents: number;
      model: string;
      sub_est: unknown;
    }>;
    for (const r of rows) {
      const billed = Math.max(0, Number(r.cost_cents ?? 0));
      const subEst =
        billed === 0 && typeof r.sub_est === 'number' && Number.isFinite(r.sub_est) && r.sub_est > 0
          ? r.sub_est
          : 0;
      recordTurn(r.actor_id, String(r.model ?? 'unknown'), billed, subEst);
    }
  }

  if (
    dbHasTable(db, 'provider_spend_accounting') &&
    dbHasColumn(db, 'provider_spend_accounting', 'cost_cents')
  ) {
    const mirrorPred =
      hasApiSpend && dbHasColumn(db, 'api_spend', 'accounting_id')
        ? `AND NOT EXISTS (SELECT 1 FROM api_spend a WHERE a.accounting_id = p.accounting_id)`
        : '';
    const replyPred =
      dbHasColumn(db, 'messages_meta', 'turn_id') && dbHasColumn(db, 'provider_spend_accounting', 'turn_id')
        ? `AND NOT EXISTS (SELECT 1 FROM messages_meta m WHERE m.actor_id = p.actor_id AND m.turn_id = p.turn_id AND m.kind IN ('assistant', 'delegate'))`
        : '';
    const rows = db
      .prepare(
        `SELECT p.actor_id, p.cost_cents
         FROM provider_spend_accounting p
         WHERE p.cost_cents > 0
           AND (${cutoff === null ? '1 = 1' : 'p.created_at >= ?'})
           ${mirrorPred}
           ${replyPred}`,
      )
      .all(...(cutoff === null ? [] : [cutoff])) as Array<{ actor_id: string; cost_cents: number }>;
    for (const r of rows) {
      recordTurn(r.actor_id, 'provider/unknown', Math.max(0, Number(r.cost_cents ?? 0)), 0);
    }
  }

  return {
    window: range,
    billedCostCents,
    subscriptionEstimatedCents,
    estimatedEquivalentCents: sumCents(billedCostCents, subscriptionEstimatedCents),
    lifetimeSpentCents: 0,
    byModel: [...byModelMap.values()],
    byActor: [...byActorMap.entries()].map(([actorId, billed]) => ({ actorId, billedCostCents: billed })),
  };
}

export function buildGatewayResourcesPayload(
  db: DatabaseSync,
  opts: {
    now?: number;
    range?: string;
    canonicalDeliverableHost?: string;
    availableModels?: readonly string[];
    defaultModel?: string | null;
    openIssuesCount: number;
    cursor?: string | null;
    limit?: number;
    spend?: GatewayResourcesSpendInput;
  },
): Record<string, unknown> {
  const now = opts.now ?? Date.now();
  const range = normalizeResourcesRange(opts.range);
  const rangeMs = RESOURCES_RANGE_MS[range];
  const cutoff = rangeMs !== null ? Math.floor(now - rangeMs) : null;

  const summary = queryActorAggregateSummary(db);
  const actorPage = queryActorPage(db, {
    cursor: opts.cursor,
    limit: opts.limit,
    defaultLimit: DEFAULT_ACTOR_PAGE_LIMIT,
    maxLimit: MAX_ACTOR_PAGE_LIMIT,
  });
  const mem = process.memoryUsage();
  const loadAvg = os.loadavg();

  const providerMap = new Map<
    string,
    {
      provider: string;
      models: Set<string>;
      actors: number;
      spentCents: number;
      billedCostCents: number;
      subscriptionEstimatedCents: number;
      estimatedEquivalentCents: number;
      status: 'configured' | 'archived';
    }
  >();

  const ensureProvider = (provider: string, status: 'configured' | 'archived' = 'configured') => {
    let entry = providerMap.get(provider);
    if (!entry) {
      entry = {
        provider,
        models: new Set(),
        actors: 0,
        spentCents: 0,
        billedCostCents: 0,
        subscriptionEstimatedCents: 0,
        estimatedEquivalentCents: 0,
        status,
      };
      providerMap.set(provider, entry);
    }
    return entry;
  };

  const addProviderActors = (modelName: string, actors: number) => {
    const trimmed = modelName.trim();
    if (!trimmed || trimmed === 'default') return;
    const provider = classifyModelProvider(trimmed);
    const entry = ensureProvider(provider);
    if (trimmed !== 'unknown' && trimmed !== 'provider/unknown') entry.models.add(trimmed);
    entry.actors += actors;
  };

  const addProviderSpend = (
    modelName: string,
    billedCents: number,
    subEstCents: number,
    status: 'configured' | 'archived' = 'configured',
  ) => {
    const trimmed = modelName.trim();
    const billed = Math.max(0, Number.isFinite(billedCents) ? billedCents : 0);
    const subEst = Math.max(0, Number.isFinite(subEstCents) ? subEstCents : 0);
    if (billed <= 0 && subEst <= 0) return;
    const provider =
      status === 'archived'
        ? 'archived'
        : !trimmed || trimmed === 'default'
          ? opts.defaultModel
            ? classifyModelProvider(opts.defaultModel)
            : 'unknown'
          : classifyModelProvider(trimmed);
    const entry = ensureProvider(provider, status);
    if (status !== 'archived' && trimmed && trimmed !== 'default' && trimmed !== 'unknown' && trimmed !== 'provider/unknown') {
      entry.models.add(trimmed);
    }
    entry.billedCostCents = sumCents(entry.billedCostCents, billed);
    entry.spentCents = entry.billedCostCents;
    entry.subscriptionEstimatedCents = sumCents(entry.subscriptionEstimatedCents, subEst);
    entry.estimatedEquivalentCents = sumCents(entry.billedCostCents, entry.subscriptionEstimatedCents);
  };

  for (const m of opts.availableModels ?? []) addProviderActors(m, 0);
  if (opts.defaultModel) addProviderActors(opts.defaultModel, 0);
  for (const m of summary.models) {
    if (m.model !== 'default') {
      addProviderActors(m.model, m.actors);
    } else if (opts.defaultModel) {
      addProviderActors(opts.defaultModel, m.actors);
    }
  }

  const actorRows = readActorLifetimeRows(db);
  const tombstoneRows = readTombstoneLifetimeRows(db);

  let totalTombstoneSpentCents = 0;
  for (const t of tombstoneRows) {
    const spent = Math.max(0, Number(t.spent_cents ?? 0) + Number(t.latest_remainder ?? 0) / 1_000_000);
    totalTombstoneSpentCents = sumCents(totalTombstoneSpentCents, spent);
  }
  let computedLifetimeSpentCents = totalTombstoneSpentCents;
  for (const a of actorRows) {
    const spent = Math.max(0, Number(a.spent_cents ?? 0) + Number(a.latest_remainder ?? 0) / 1_000_000);
    computedLifetimeSpentCents = sumCents(computedLifetimeSpentCents, spent);
  }

  let totalBilledCostCents = 0;
  let totalSubscriptionEstimatedCents = 0;
  let lifetimeSpentCents = Math.round(computedLifetimeSpentCents);

  const hasLedger = hasAnySpendLedgerRows(db);
  if (!hasLedger) {
    // Pure legacy/seeded DB without ledger tables populated: filter actors & tombstones by range cutoff.
    let legacyTombstoneCents = 0;
    for (const a of actorRows) {
      if (cutoff !== null && Number(a.updated_at ?? 0) < cutoff) continue;
      const spent = Math.max(0, Number(a.spent_cents ?? 0) + Number(a.latest_remainder ?? 0) / 1_000_000);
      if (spent <= 0) continue;
      const model = a.model && a.model.trim() && a.model.trim() !== 'default' ? a.model.trim() : (opts.defaultModel ?? 'unknown');
      addProviderSpend(model, spent, 0);
      totalBilledCostCents = sumCents(totalBilledCostCents, spent);
    }
    for (const t of tombstoneRows) {
      if (cutoff !== null && Number(t.deleted_at ?? 0) < cutoff) continue;
      const spent = Math.max(0, Number(t.spent_cents ?? 0) + Number(t.latest_remainder ?? 0) / 1_000_000);
      if (spent <= 0) continue;
      legacyTombstoneCents = sumCents(legacyTombstoneCents, spent);
    }
    if (legacyTombstoneCents > 0) {
      addProviderSpend('archived', legacyTombstoneCents, 0, 'archived');
      totalBilledCostCents = sumCents(totalBilledCostCents, legacyTombstoneCents);
    }
  } else {
    const spend =
      opts.spend && opts.spend.window === range
        ? opts.spend
        : readLedgerSpendFallback(db, range, cutoff);
    if (opts.spend && opts.spend.window === range && Number.isFinite(opts.spend.lifetimeSpentCents)) {
      lifetimeSpentCents = opts.spend.lifetimeSpentCents;
    }

    for (const m of spend.byModel) {
      const billed = Math.max(0, Number(m.billedCostCents ?? 0));
      const subEst = Math.max(0, Number(m.subscriptionEstimatedCents ?? 0));
      addProviderSpend(m.id, billed, subEst);
      totalBilledCostCents = sumCents(totalBilledCostCents, billed);
      totalSubscriptionEstimatedCents = sumCents(totalSubscriptionEstimatedCents, subEst);
    }

    // For `range=all`, reconcile any lifetime spend on tombstones or live actors that is not
    // already backed by ledger rows (e.g. legacy reaped workers or compacted tombstone rollups).
    if (range === 'all') {
      const ledgerBilledByActor = new Map<string, number>();
      for (const a of spend.byActor) {
        ledgerBilledByActor.set(a.actorId, sumCents(ledgerBilledByActor.get(a.actorId) ?? 0, a.billedCostCents));
      }
      let unbackedTombstoneCents = 0;
      for (const t of tombstoneRows) {
        const tSpent = Math.max(0, Number(t.spent_cents ?? 0) + Number(t.latest_remainder ?? 0) / 1_000_000);
        const unbacked = sumCents(tSpent, -(ledgerBilledByActor.get(t.actor_id) ?? 0));
        if (unbacked >= 0.0001) {
          unbackedTombstoneCents = sumCents(unbackedTombstoneCents, unbacked);
        }
      }
      if (unbackedTombstoneCents > 0) {
        addProviderSpend('archived', unbackedTombstoneCents, 0, 'archived');
        totalBilledCostCents = sumCents(totalBilledCostCents, unbackedTombstoneCents);
      }
      for (const a of actorRows) {
        const aSpent = Math.max(0, Number(a.spent_cents ?? 0) + Number(a.latest_remainder ?? 0) / 1_000_000);
        const unbacked = sumCents(aSpent, -(ledgerBilledByActor.get(a.id) ?? 0));
        if (unbacked >= 0.0001) {
          const model = a.model && a.model.trim() && a.model.trim() !== 'default' ? a.model.trim() : (opts.defaultModel ?? 'unknown');
          addProviderSpend(model, unbacked, 0);
          totalBilledCostCents = sumCents(totalBilledCostCents, unbacked);
        }
      }
    }
  }

  const providers = [...providerMap.values()]
    .sort((a, b) => a.provider.localeCompare(b.provider))
    .map((p) => ({
      provider: p.provider,
      models: [...p.models].sort(),
      actors: p.actors,
      spentCents: p.spentCents,
      billedCostCents: p.billedCostCents,
      subscriptionEstimatedCents: p.subscriptionEstimatedCents,
      estimatedEquivalentCents: p.estimatedEquivalentCents,
      status: p.status,
    }));

  const machines = [
    {
      id: opts.canonicalDeliverableHost || os.hostname(),
      host: os.hostname(),
      platform: process.platform,
      arch: process.arch,
      cpus: os.cpus().length,
      loadAvg,
      totalMemBytes: os.totalmem(),
      freeMemBytes: os.freemem(),
      rssBytes: mem.rss,
      heapUsedBytes: mem.heapUsed,
      uptimeSec: Math.floor(process.uptime()),
      actors: {
        total: summary.total,
        running: summary.running,
        idle: summary.idle,
        exited: summary.exited,
        byStatus: summary.byStatus,
        byRole: summary.byRole,
        byEngine: summary.byEngine,
      },
    },
  ];

  const samples = [
    {
      at: now,
      rssBytes: mem.rss,
      heapUsedBytes: mem.heapUsed,
      load1m: loadAvg[0] ?? 0,
      runningActors: summary.running,
      openIssues: opts.openIssuesCount,
    },
  ];

  return {
    at: now,
    range,
    spend: {
      range,
      billedCostCents: totalBilledCostCents,
      subscriptionEstimatedCents: totalSubscriptionEstimatedCents,
      estimatedEquivalentCents: sumCents(totalBilledCostCents, totalSubscriptionEstimatedCents),
      lifetimeSpentCents,
      tombstoneSpentCents: totalTombstoneSpentCents,
    },
    providers,
    machines,
    samples,
    actors: actorPage,
  };
}

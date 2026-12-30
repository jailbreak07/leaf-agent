import type { DatabaseSync } from 'node:sqlite';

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

export const sumCents = (a: number, b: number): number => Math.round((a + b) * 1e6) / 1e6;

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

export function hasAnySpendLedgerRows(db: DatabaseSync): boolean {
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

export interface ActorLifetimeRow {
  id: string;
  model: string | null;
  spent_cents: number;
  updated_at: number;
  latest_remainder: number;
}

export interface TombstoneLifetimeRow {
  actor_id: string;
  spent_cents: number;
  deleted_at: number;
  latest_remainder: number;
}

export function readActorLifetimeRows(db: DatabaseSync): ActorLifetimeRow[] {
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

export function readTombstoneLifetimeRows(db: DatabaseSync): TombstoneLifetimeRow[] {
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

export function readLedgerSpendFallback(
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

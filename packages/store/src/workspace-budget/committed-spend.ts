import type { DatabaseSync } from 'node:sqlite';
import { getCachedPreparedStatement, hasTableColumn, readDbVersionSnapshot } from '../db.ts';
import {
  createProviderSpendSupersessionLookup,
  filterProviderSpendRows,
  type ProviderSpendAccountingRow,
} from './spend-ledger.ts';

export const budgetKeys = ['dailyBudgetCents', 'monthlyBudgetCents'] as const;

export function validBudget(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= 100_000_000;
}

export function budgetLimits(settings: Record<string, unknown>) {
  const { dailyBudgetCents, monthlyBudgetCents } = settings;
  return {
    dailyBudgetCents: validBudget(dailyBudgetCents) ? dailyBudgetCents : null,
    monthlyBudgetCents: validBudget(monthlyBudgetCents) ? monthlyBudgetCents : null,
  };
}

export const sumCents = (a: number, b: number) => Math.round((a + b) * 1e6) / 1e6;

export function period(spentCents: number, limitCents: number | null, inFlightCents = 0) {
  const effectiveCents = sumCents(spentCents, inFlightCents);
  const percent = limitCents === null ? null : effectiveCents * 100 / limitCents;
  const exceeded = limitCents !== null && effectiveCents >= limitCents;
  return {
    spentCents,
    inFlightCents,
    effectiveCents,
    limitCents,
    percent,
    exceeded,
    warning: !exceeded && percent !== null && percent >= 90,
  };
}

// Fixed UTC+8 calendar boundaries, independent of the host timezone and chart window.
export function budgetDay(now = Date.now()) {
  const offset = 8 * 3600_000;
  return Math.floor((now + offset) / 86400_000) * 86400_000 - offset;
}

/** Next UTC+8 calendar reset timestamp (ms) for a daily or monthly budget window. */
export function nextBudgetResetAt(periodKind: 'daily' | 'monthly', now = Date.now()): number {
  const day = budgetDay(now);
  if (periodKind === 'daily') return day + 86400_000;
  const date = new Date(day + 8 * 3600_000);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1, -8);
}

// Only kernel-tagged replies mirror a separate API usage record. Keep older
// messages and explicit CLI charges in both historical and budget reports.
export const MESSAGE_SPEND_SQL = `CASE WHEN json_valid(meta) THEN json_extract(meta, '$.apiSpend') IS NOT 1 ELSE 1 END`;

// Separate per-table aggregates avoid UNION ALL coroutine materialization over
// tens of thousands of api_spend rows and leverage COVERING INDEX idx_api_spend_created_cost
// plus partial index idx_messages_budget. The scalar min(created_at) probes track the earliest
// future-dated spend entry (if any) so DB-version-keyed caching remains exact across clock advances.
export const WORKSPACE_BUDGET_SPEND_SQL = `SELECT
  m.daily + a.daily AS daily,
  m.monthly + a.monthly AS monthly,
  CASE
    WHEN f.m_next_a IS NULL AND f.m_next_d IS NULL THEN f.a_next
    ELSE min(
      coalesce(f.m_next_a, 9223372036854775807),
      coalesce(f.m_next_d, 9223372036854775807),
      coalesce(f.a_next, 9223372036854775807)
    )
  END AS next_future_at
FROM (
  SELECT
    coalesce(sum(cost_cents) FILTER (WHERE created_at >= ?), 0) * 1000000 AS daily,
    coalesce(sum(cost_cents), 0) * 1000000 AS monthly
  FROM messages_meta
  WHERE kind IN ('assistant','delegate') AND created_at BETWEEN ? AND ? AND cost_cents > 0
    AND ${MESSAGE_SPEND_SQL}
) m, (
  SELECT
    coalesce(sum(cost_microcents) FILTER (WHERE created_at >= ?), 0) AS daily,
    coalesce(sum(cost_microcents), 0) AS monthly
  FROM api_spend
  WHERE created_at BETWEEN ? AND ?
) a, (
  SELECT
    (SELECT min(created_at) FROM messages_meta
      WHERE kind IN ('assistant','delegate') AND kind = 'assistant' AND created_at > ? AND cost_cents > 0 AND ${MESSAGE_SPEND_SQL}) AS m_next_a,
    (SELECT min(created_at) FROM messages_meta
      WHERE kind IN ('assistant','delegate') AND kind = 'delegate' AND created_at > ? AND cost_cents > 0 AND ${MESSAGE_SPEND_SQL}) AS m_next_d,
    (SELECT min(created_at) FROM api_spend WHERE created_at > ?) AS a_next
) f`;

interface CommittedSpendCacheEntry {
  readonly dataVersion: number;
  readonly schemaVersion: number;
  readonly totalChanges: number;
  readonly day: number;
  readonly month: number;
  readonly now: number;
  readonly nextFutureAt: number | null;
  readonly dailyCents: number;
  readonly monthlyCents: number;
}

const committedSpendCache = new WeakMap<DatabaseSync, CommittedSpendCacheEntry>();

function readUnmirroredProviderSpendRows(db: DatabaseSync, month: number): ProviderSpendAccountingRow[] {
  const providerRequired = ['cost_cents', 'created_at', 'actor_id'];
  if (!providerRequired.every((column) => hasTableColumn(db, 'provider_spend_accounting', column))) return [];
  const providerAccountingId = hasTableColumn(db, 'provider_spend_accounting', 'accounting_id');
  const providerTurnId = hasTableColumn(db, 'provider_spend_accounting', 'turn_id');
  const providerInputTokens = hasTableColumn(db, 'provider_spend_accounting', 'input_tokens');
  const providerOutputTokens = hasTableColumn(db, 'provider_spend_accounting', 'output_tokens');
  const hasApiSpend = providerAccountingId && hasTableColumn(db, 'api_spend', 'accounting_id');
  const mirrorPredicate = hasApiSpend
    ? 'AND NOT EXISTS (SELECT 1 FROM api_spend a WHERE a.accounting_id = p.accounting_id)'
    : '';
  const providerColumn = (column: string, present: boolean, fallback: string) =>
    present ? `p.${column}` : `${fallback} AS ${column}`;
  const sql = `SELECT
      p.rowid, ${providerColumn('accounting_id', providerAccountingId, "''")},
      p.actor_id, ${providerColumn('turn_id', providerTurnId, "''")}, p.cost_cents,
      ${providerColumn('input_tokens', providerInputTokens, '0')},
      ${providerColumn('output_tokens', providerOutputTokens, '0')}, p.created_at
    FROM provider_spend_accounting p
    WHERE p.created_at >= ? AND p.cost_cents > 0 ${mirrorPredicate}
    ORDER BY p.created_at, p.rowid`;
  const stmt = getCachedPreparedStatement(db, sql) ?? db.prepare(sql);
  const candidates = stmt.all(month) as unknown as ProviderSpendAccountingRow[];
  return filterProviderSpendRows(candidates, createProviderSpendSupersessionLookup(db));
}

export function queryCommittedWorkspaceSpend(
  db: DatabaseSync,
  now: number,
): { dailyCents: number; monthlyCents: number } {
  const day = budgetDay(now);
  const date = new Date(day + 8 * 3600_000);
  const month = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1, -8);
  // A kernel group commit can roll back after this read. SQLite total_changes()
  // does not rewind on rollback, so never cache uncommitted spend.
  const version = db.isTransaction ? null : readDbVersionSnapshot(db);
  if (version !== null) {
    const cached = committedSpendCache.get(db);
    if (
      cached &&
      cached.dataVersion === version.dataVersion &&
      cached.schemaVersion === version.schemaVersion &&
      cached.totalChanges === version.totalChanges &&
      cached.day === day &&
      cached.month === month &&
      now >= cached.now &&
      (cached.nextFutureAt === null || now < cached.nextFutureAt)
    ) {
      return { dailyCents: cached.dailyCents, monthlyCents: cached.monthlyCents };
    }
  }
  const stmt = getCachedPreparedStatement(db, WORKSPACE_BUDGET_SPEND_SQL) ?? db.prepare(WORKSPACE_BUDGET_SPEND_SQL);
  const row = stmt.get(day, month, now, day, month, now, now, now, now) as {
    daily: number;
    monthly: number;
    next_future_at: number | null;
  };
  let dailyMicrocents = Number(row.daily ?? 0);
  let monthlyMicrocents = Number(row.monthly ?? 0);
  // provider_spend_accounting also contains discarded/failover invocations
  // that may have no messages_meta or api_spend mirror. Count only those
  // provider rows not already represented by either durable ledger.
  let providerNextFutureAt: number | null = null;
  for (const provider of readUnmirroredProviderSpendRows(db, month)) {
    const at = Number(provider.created_at ?? 0);
    if (at > now) {
      providerNextFutureAt = providerNextFutureAt === null ? at : Math.min(providerNextFutureAt, at);
      continue;
    }
    const amount = Number(provider.cost_cents ?? 0) * 1_000_000;
    monthlyMicrocents += amount;
    if (at >= day) dailyMicrocents += amount;
  }
  const dailyCents = dailyMicrocents / 1e6;
  const monthlyCents = monthlyMicrocents / 1e6;
  if (version !== null) {
    const rawNext = row.next_future_at;
    const rowNextFutureAt = rawNext !== null && rawNext !== undefined && Number.isFinite(Number(rawNext))
      ? Number(rawNext)
      : null;
    const nextFutureAt = rowNextFutureAt === null
      ? providerNextFutureAt
      : providerNextFutureAt === null
        ? rowNextFutureAt
        : Math.min(rowNextFutureAt, providerNextFutureAt);
    committedSpendCache.set(db, {
      dataVersion: version.dataVersion,
      schemaVersion: version.schemaVersion,
      totalChanges: version.totalChanges,
      day,
      month,
      now,
      nextFutureAt,
      dailyCents,
      monthlyCents,
    });
  }
  return { dailyCents, monthlyCents };
}

import { createHash } from 'node:crypto';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { getCachedPreparedStatement, hasTable, hasTableColumn, readDbVersionSnapshot } from './db.ts';

/**
 * Durable provider accounting rows that have not been mirrored into api_spend.
 * The monitor and workspace budget deliberately consume the same row shape and
 * supersession predicate so a replay cannot be charged differently by either
 * read path.
 */
export interface ProviderSpendAccountingRow {
  rowid?: number;
  accounting_id: string;
  actor_id: string;
  turn_id: string;
  cost_cents: number;
  input_tokens?: number;
  output_tokens?: number;
  created_at: number;
}

export interface ProviderSpendSupersessionLookup {
  isSuperseded(row: Pick<ProviderSpendAccountingRow, 'accounting_id' | 'actor_id' | 'turn_id'>): boolean;
}

/** Keep this parser byte-for-byte aligned with kernel recordApiSpend legacyCheckpoint. */
export function providerSpendStep(accountingId: string): string | undefined {
  return /:s(\d+):(?:call\d+|cmp\d+:c\d+)$/.exec(accountingId)?.[1];
}

/** Keep this identity aligned with preserveMessageSpend in kernel api-spend.ts. */
export function deletedReplySpendPrefix(actor: string, turn: string): string {
  return `deleted-reply:${createHash('sha256').update(JSON.stringify([actor, turn])).digest('hex')}:`;
}

/**
 * Build the one supersession relation used by both monitor-spend and budget
 * accounting. A legacy provider checkpoint is covered by the assistant reply
 * for the same turn, narrowed to the matching step when its accounting id has
 * the canonical `:sN:callM` or `:sN:cmpM:cN` suffix. Deleted replies are covered
 * by the hashed api_spend id emitted by preserveMessageSpend.
 */
export function createProviderSpendSupersessionLookup(db: DatabaseSync): ProviderSpendSupersessionLookup {
  const hasMessages = hasTableColumn(db, 'messages_meta', 'id') &&
    hasTableColumn(db, 'messages_meta', 'turn_id') &&
    hasTableColumn(db, 'messages_meta', 'actor_id') &&
    hasTableColumn(db, 'messages_meta', 'kind');
  const hasApiSpend = hasTableColumn(db, 'api_spend', 'accounting_id');
  const replyStmt: StatementSync | null = hasMessages
    ? db.prepare(`SELECT 1 AS covered
        FROM messages_meta
        WHERE actor_id = ? AND turn_id = ? AND kind = ? AND id LIKE ?
        LIMIT 1`)
    : null;
  const deletedReplyStmt: StatementSync | null = hasApiSpend
    ? db.prepare('SELECT 1 AS covered FROM api_spend WHERE accounting_id GLOB ? LIMIT 1')
    : null;
  return {
    isSuperseded(row) {
      const id = String(row.accounting_id);
      // harness-turn-finalize persists only the main charge on the reply.
      // Discarded invocations are separately billed even for the same turn.
      const cli = /:e\d+:(delegate|harness)(:a\d+)?$/.exec(id);
      if (cli?.[2]) return false;
      const replyKind = cli?.[1] === 'delegate' ? 'delegate' : 'assistant';
      const step = providerSpendStep(id);
      const replyPattern = step === undefined ? '%' : `%:a${step}`;
      if (replyStmt?.get(String(row.actor_id), String(row.turn_id), replyKind, replyPattern)) return true;
      if (!deletedReplyStmt) return false;
      const prefix = deletedReplySpendPrefix(String(row.actor_id), String(row.turn_id));
      const glob = step === undefined ? `${prefix}*` : `${prefix}${step}:*`;
      return Boolean(deletedReplyStmt.get(glob));
    },
  };
}

export function filterProviderSpendRows<T extends ProviderSpendAccountingRow>(
  rows: readonly T[],
  lookup: ProviderSpendSupersessionLookup,
): T[] {
  return rows.filter((row) => !lookup.isSuperseded(row));
}

export interface SpendWatermarkPart {
  /** NULL means empty. Explicit SQLite rowids can include zero and negative values. */
  last: number | null;
  revision: number | string;
}

const SPEND_SOURCES = {
  messages: { table: 'messages_meta', primaryKey: 'id' },
  api: { table: 'api_spend', primaryKey: 'accounting_id' },
  provider: { table: 'provider_spend_accounting', primaryKey: 'accounting_id' },
  tombstones: { table: 'actor_spend_tombstones', primaryKey: 'actor_id' },
} as const;

type SpendSource = keyof typeof SPEND_SOURCES;
export type SpendFreshnessWatermark = Record<SpendSource, SpendWatermarkPart>;

// A zero-cost reply may still supply subscription usage, a frozen model or a
// match for a provider checkpoint. Ignore unrelated note edits, but always
// invalidate identity changes (including UPDATE OR REPLACE collisions).
function spendUpdateGuard(key: SpendSource, primaryKey: string): string {
  const changed = (...columns: string[]) => columns.map(c => `OLD.${c} IS NOT NEW.${c}`).join(' OR ');
  const identity = changed('rowid', primaryKey);
  switch (key) {
    case 'messages':
      return `${identity} OR OLD.cost_cents IS NOT NEW.cost_cents OR (
        (OLD.kind IN ('assistant','delegate') OR NEW.kind IN ('assistant','delegate'))
        AND (${changed('kind', 'actor_id', 'turn_id', 'created_at', 'meta')})
      )`;
    case 'api':
      return `${identity} OR ${changed('actor_id', 'cost_microcents', 'cost_cents', 'remainder', 'created_at', 'meta')}`;
    case 'provider':
      return `${identity} OR ${changed('actor_id', 'turn_id', 'lease_epoch', 'kind', 'cost_cents', 'input_tokens', 'output_tokens', 'created_at')}`;
    case 'tombstones':
      return `${identity} OR ${changed('project_id', 'spent_cents', 'deleted_at')}`;
  }
}

// Plain appends advance MAX(rowid) without a second write. Detect conflicts
// before SQLite removes the old row because REPLACE can allocate a new rowid
// and connections with recursive_triggers disabled skip the DELETE trigger.
// This conservatively invalidates even if a conflicting INSERT uses IGNORE.
// Check for gaps after INSERT, when even an auto-assigned rowid is known.
// Only a rowid collision at the ceiling itself escapes that check.
const SPEND_REVISIONS_DDL = `
  CREATE TABLE IF NOT EXISTS spend_revisions (
    id INTEGER PRIMARY KEY CHECK(id = 1),
    messages INTEGER NOT NULL DEFAULT 0,
    api INTEGER NOT NULL DEFAULT 0,
    provider INTEGER NOT NULL DEFAULT 0,
    tombstones INTEGER NOT NULL DEFAULT 0
  ) STRICT;
  INSERT OR IGNORE INTO spend_revisions(id) VALUES (1);
  ${Object.entries(SPEND_SOURCES).map(([key, { table, primaryKey }]) => {
    const bump = `BEGIN
        UPDATE spend_revisions SET ${key} = ${key} + 1 WHERE id = 1;
      END;`;
    return `
      DROP TRIGGER IF EXISTS spend_${key}_update;
      CREATE TRIGGER spend_${key}_update AFTER UPDATE ON ${table}
      WHEN ${spendUpdateGuard(key as SpendSource, primaryKey)}
      ${bump}
      CREATE TRIGGER IF NOT EXISTS spend_${key}_delete AFTER DELETE ON ${table}
      ${bump}
      CREATE TRIGGER IF NOT EXISTS spend_${key}_conflict BEFORE INSERT ON ${table}
      WHEN EXISTS (SELECT 1 FROM ${table} WHERE ${primaryKey} = NEW.${primaryKey})
        OR NEW.rowid = (SELECT MAX(rowid) FROM ${table})
      ${bump}
      CREATE TRIGGER IF NOT EXISTS spend_${key}_backfill AFTER INSERT ON ${table}
      WHEN EXISTS (SELECT 1 FROM ${table} WHERE rowid > NEW.rowid)
      ${bump}
    `;
  }).join('')}
`;

const SPEND_WATERMARK_SQL = `SELECT
    ${Object.entries(SPEND_SOURCES).map(([key, { table }]) =>
      `${key}, (SELECT MAX(rowid) FROM ${table}) AS ${key}_last`
    ).join(',\n    ')}
  FROM spend_revisions WHERE id = 1`;

// An older schema may already have spend_revisions but lack INSERT triggers.
// getCachedPreparedStatement replaces the statement on schema changes, so
// inspect the catalog only when preparing against a new schema.
const spendRevisionSupport = new WeakMap<StatementSync, boolean>();

function spendWatermarkStatement(db: DatabaseSync): StatementSync | null {
  const stmt = getCachedPreparedStatement(db, SPEND_WATERMARK_SQL);
  if (!stmt) return null;
  let ready = spendRevisionSupport.get(stmt);
  if (ready === undefined) {
    const triggers = new Set(db.prepare(`SELECT name FROM sqlite_master
      WHERE type = 'trigger' AND name GLOB 'spend_*'`).all().map(row => row.name));
    ready = Object.keys(SPEND_SOURCES).every(key =>
      ['update', 'delete', 'conflict', 'backfill'].every(op => triggers.has(`spend_${key}_${op}`)),
    );
    spendRevisionSupport.set(stmt, ready);
  }
  return ready ? stmt : null;
}

/** Read all four revision counters and rowid ceilings in one SQLite snapshot. */
export function readSpendFreshnessWatermark(db: DatabaseSync): SpendFreshnessWatermark {
  const row = spendWatermarkStatement(db)?.get();

  // A read-only Gateway can still encounter an older DB before the kernel
  // migrates it. Any write must invalidate that cache, including edits to
  // rows below MAX(rowid). Do not create schema objects on this connection.
  const version = row ? null : readDbVersionSnapshot(db);
  const part = (key: SpendSource, costColumn: string): SpendWatermarkPart => {
    if (row) {
      const last = row[`${key}_last`];
      return { last: last == null ? null : Number(last), revision: Number(row[key]) };
    }
    const { table } = SPEND_SOURCES[key];
    if (!hasTableColumn(db, table, costColumn)) return { last: null, revision: 0 };
    const last = db.prepare(`SELECT MAX(rowid) AS last FROM ${table}`).get()?.last;
    return { last: last == null ? null : Number(last), revision: `${version?.dataVersion}:${version?.totalChanges}` };
  };
  return {
    messages: part('messages', 'cost_cents'),
    api: part('api', 'cost_microcents'),
    provider: part('provider', 'cost_cents'),
    tombstones: part('tombstones', 'spent_cents'),
  };
}

export interface ApiSpendUsage {
  costMicrocents: number;
  /** Dispatch time in Unix milliseconds. Absent on older ledger entries. */
  occurredAt?: number;
  localFree?: boolean;
  /** A subscription quote, including zero, is never debited from the API budget. */
  subscriptionEstimatedCents?: number;
  inputTokensIncludesCache?: boolean;
  /** True when a custom/third-party model has no configured or built-in pricing table entry. */
  pricingUnknown?: boolean;
  model: string;
  issueId?: string;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export function validApiSpendUsage(value: unknown, costCents: number): value is ApiSpendUsage {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const { costMicrocents, model, issueId, cacheReadTokens, cacheWriteTokens, localFree, pricingUnknown,
    subscriptionEstimatedCents, inputTokensIncludesCache } = value as ApiSpendUsage;
  return Number.isSafeInteger(costMicrocents) && costMicrocents >= 0 &&
    Math.round(costMicrocents / 1e6) === costCents && typeof model === 'string' &&
    (localFree === undefined || localFree === false || (localFree === true && costMicrocents === 0)) &&
    (pricingUnknown === undefined || pricingUnknown === false || (pricingUnknown === true && costMicrocents === 0)) &&
    (inputTokensIncludesCache === undefined || typeof inputTokensIncludesCache === 'boolean') &&
    (subscriptionEstimatedCents === undefined || (Number.isSafeInteger(subscriptionEstimatedCents) &&
      subscriptionEstimatedCents >= 0 && costMicrocents === 0 && !localFree && !pricingUnknown)) &&
    (issueId === undefined || typeof issueId === 'string') &&
    Number.isSafeInteger(cacheReadTokens) && cacheReadTokens >= 0 &&
    Number.isSafeInteger(cacheWriteTokens) && cacheWriteTokens >= 0;
}

// Preserve the old identity tuple for entries written before precise API usage.
export function apiSpendIdentity(usage?: ApiSpendUsage) {
  if (!usage) return [];
  return [usage.costMicrocents, usage.model, usage.issueId ?? null, usage.cacheReadTokens, usage.cacheWriteTokens,
    ...(usage.localFree ? ['local_free'] : []),
    ...(usage.subscriptionEstimatedCents !== undefined ? ['subscription_estimated', usage.subscriptionEstimatedCents] : []),
    ...(usage.inputTokensIncludesCache === false ? ['additive'] : []),
    ...(usage.pricingUnknown ? ['pricing_unknown'] : [])];
}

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

const sumCents = (a: number, b: number) => Math.round((a + b) * 1e6) / 1e6;

function period(spentCents: number, limitCents: number | null, inFlightCents = 0) {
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

export const DEFAULT_WORKSPACE_BUDGET_RESERVE_CENTS = 25;
export const DEFAULT_WORKSPACE_BUDGET_RESERVATION_TTL_MS = 30 * 60_000;

// A dispatch awaiting a local runner has a TTL. Once bound to a running
// attempt, its renewable turn lease owns the row until terminal settlement.
const RESERVATIONS_TABLE_DDL = `
  CREATE TABLE IF NOT EXISTS workspace_budget_reservations (
    reservation_id TEXT PRIMARY KEY,
    actor_id TEXT,
    lease_epoch INTEGER,
    reserved_microcents INTEGER NOT NULL CHECK (reserved_microcents > 0),
    created_at INTEGER NOT NULL,
    expires_at INTEGER,
    CHECK ((lease_epoch IS NULL AND expires_at IS NOT NULL)
        OR (lease_epoch IS NOT NULL AND actor_id IS NOT NULL AND expires_at IS NULL))
  ) STRICT, WITHOUT ROWID;
`;

// Kernel migrations include this block in the schema fingerprint. Direct
// reservation callers can also run on a partial schema without spend tables.
export const WORKSPACE_BUDGET_RESERVATIONS_DDL = RESERVATIONS_TABLE_DDL + SPEND_REVISIONS_DDL;

/**
 * Unclaimed workspace reservations are a short-lived hand-off between a
 * Gateway and a Runner.  Keep the issuer identity beside the SQLite row while
 * it is unclaimed so a different RPC connection cannot cancel the hand-off by
 * guessing its actor/turn tuple.  The map is deliberately per DatabaseSync
 * handle.  It is process-local, and an entry that outlives a Kernel process is
 * rejected until the normal reservation TTL removes the durable row.
 */
const workspaceBudgetReservationOwners = new WeakMap<DatabaseSync, Map<string, string>>();

function workspaceBudgetReservationOwnerMap(db: DatabaseSync): Map<string, string> {
  let owners = workspaceBudgetReservationOwners.get(db);
  if (!owners) {
    owners = new Map<string, string>();
    workspaceBudgetReservationOwners.set(db, owners);
  }
  return owners;
}

interface WorkspaceBudgetReservationRow {
  lease_epoch?: number | bigint | null;
  expires_at?: number | bigint | null;
}

function readWorkspaceBudgetReservationRow(
  db: DatabaseSync,
  reservationId: string,
): WorkspaceBudgetReservationRow | undefined {
  if (!hasTable(db, 'workspace_budget_reservations')) return undefined;
  return db.prepare(`SELECT lease_epoch, expires_at
    FROM workspace_budget_reservations WHERE reservation_id = ? LIMIT 1`).get(reservationId) as
    | WorkspaceBudgetReservationRow
    | undefined;
}

/** Remove an owner entry once the durable reservation is gone or claimed. */
function pruneWorkspaceBudgetReservationOwner(
  db: DatabaseSync,
  reservationId: string,
  now = Date.now(),
  pruneExpired = true,
): WorkspaceBudgetReservationRow | undefined {
  const row = readWorkspaceBudgetReservationRow(db, reservationId);
  if (!row || row.lease_epoch !== null && row.lease_epoch !== undefined ||
      pruneExpired && row.expires_at !== null && row.expires_at !== undefined && Number(row.expires_at) <= now) {
    workspaceBudgetReservationOwners.get(db)?.delete(reservationId);
    return undefined;
  }
  return row;
}

function workspaceBudgetReservationOwnerConflict(): Error & { code: string } {
  return Object.assign(
    new Error('Workspace budget reservation belongs to another connection'),
    { code: 'WORKSPACE_BUDGET_RESERVATION_NOT_OWNED' },
  );
}

// A local-fs dispatch and its runner share a turn, but two actors may
// independently receive the same turnId.
export function workspaceTurnReservationId(actorId: string, turnId: string): string {
  return JSON.stringify([actorId, turnId]);
}

export interface WorkspaceBudgetReserveOptions {
  reservationId: string;
  reserveCents?: number;
  billingMode?: 'local_free' | 'subscription_estimated' | 'billed';
  actorId?: string;
  leaseEpoch?: number;
  now?: number;
  ttlMs?: number;
  /** Process-local issuer identity for an unclaimed RPC hand-off. */
  ownerId?: string;
}

export type WorkspaceBudgetReserveResult =
  | {
      ok: true;
      reservationId: string;
      reservedCents: number;
      inFlightCents: number;
      dailySpentCents: number;
      monthlySpentCents: number;
    }
  | {
      ok: false;
      detail: WorkspaceBudgetBlockDetail;
      inFlightCents: number;
    };

const IN_FLIGHT_SQL = `SELECT coalesce(sum(reserved_microcents), 0) AS total
  FROM workspace_budget_reservations
  WHERE created_at <= ? AND (expires_at IS NULL OR expires_at > ?)
    AND reservation_id IS NOT ?`;

export function getWorkspaceBudgetInFlightCents(
  db: DatabaseSync,
  now = Date.now(),
  excludeReservationId?: string,
): number {
  const stmt = getCachedPreparedStatement(db, IN_FLIGHT_SQL);
  // Pre-migration read-only handles must never try to create or prune rows.
  if (!stmt && !hasTable(db, 'workspace_budget_reservations')) return 0;
  const row = (stmt ?? db.prepare(IN_FLIGHT_SQL)).get(now, now, excludeReservationId ?? null);
  return Number(row!.total) / 1e6;
}

// Only unclaimed dispatches can be released by id. A late Gateway cancel
// must not drop the live runner's lease or a newer attempt of the same turn.
// When ownerId is supplied, it must match the connection that created the
// unclaimed reservation. Calls without ownerId remain compatible with legacy
// and direct-store rows that have no connection binding.
export function releaseWorkspaceBudgetReservation(
  db: DatabaseSync,
  reservationId: string,
  ownerId?: string,
): boolean {
  const cleanId = reservationId.trim();
  if (!cleanId || !hasTable(db, 'workspace_budget_reservations')) {
    workspaceBudgetReservationOwners.get(db)?.delete(cleanId);
    return false;
  }
  // Release has no caller-supplied clock. Preserve the historical direct-store
  // behavior of releasing an existing row even when its test/harness timestamp
  // is older than wall time. Reservation admission still prunes expired rows.
  const row = pruneWorkspaceBudgetReservationOwner(db, cleanId, Date.now(), false);
  if (!row) return false;
  const owner = workspaceBudgetReservationOwners.get(db)?.get(cleanId);
  if (owner !== undefined && owner !== ownerId) return false;
  if (owner === undefined && ownerId !== undefined) return false;
  const released = db.prepare('DELETE FROM workspace_budget_reservations WHERE reservation_id = ? AND lease_epoch IS NULL')
    .run(cleanId).changes > 0;
  if (released) workspaceBudgetReservationOwners.get(db)?.delete(cleanId);
  return released;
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

export interface WorkspaceBudgetBlockDetail {
  reason: string;
  /** Blocking period that must reset (or have its limit raised) before execution can resume. */
  period: 'daily' | 'monthly';
  resetAt: number;
  dailyBudgetCents: number | null;
  monthlyBudgetCents: number | null;
  dailySpentCents: number;
  monthlySpentCents: number;
  inFlightCents: number;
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

function queryCommittedWorkspaceSpend(db: DatabaseSync, now: number): { dailyCents: number; monthlyCents: number } {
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

export function workspaceBudget(
  db: DatabaseSync, limits: ReturnType<typeof budgetLimits>, now = Date.now(), excludeReservationId?: string,
) {
  const { dailyCents, monthlyCents } = queryCommittedWorkspaceSpend(db, now);
  const inFlightCents = getWorkspaceBudgetInFlightCents(db, now, excludeReservationId);
  return {
    daily: period(dailyCents, limits.dailyBudgetCents, inFlightCents),
    monthly: period(monthlyCents, limits.monthlyBudgetCents, inFlightCents),
  };
}

function admissionBlock(
  limits: ReturnType<typeof budgetLimits>,
  { daily, monthly }: ReturnType<typeof workspaceBudget>,
  requestedCents: number,
  now: number,
): WorkspaceBudgetBlockDetail | null {
  // Let the first turn use even a small balance. Concurrent turns must
  // each fit their whole estimate in both periods.
  const blocked = (p: typeof daily) => p.exceeded || (p.inFlightCents > 0 && p.limitCents !== null &&
    sumCents(p.effectiveCents, requestedCents) > p.limitCents);
  const dailyBlocked = blocked(daily);
  const monthlyBlocked = blocked(monthly);
  if (!dailyBlocked && !monthlyBlocked) return null;
  const { spentCents: dailySpentCents, inFlightCents } = daily;
  const monthlySpentCents = monthly.spentCents;
  // When monthly is exceeded, waiting for tomorrow's daily reset will not unblock execution.
  const blockingPeriod: 'daily' | 'monthly' = monthlyBlocked ? 'monthly' : 'daily';
  const dailyCommittedExceeded = dailyBlocked && limits.dailyBudgetCents !== null && dailySpentCents >= limits.dailyBudgetCents;
  const monthlyCommittedExceeded = monthlyBlocked && limits.monthlyBudgetCents !== null && monthlySpentCents >= limits.monthlyBudgetCents;
  const reservedOnly = inFlightCents > 0 && !dailyCommittedExceeded && !monthlyCommittedExceeded;
  const periodLabel = dailyBlocked ? '每日' : '每月';
  const reason = !daily.exceeded && !monthly.exceeded
    ? `计入在途预留后，新回合的预计费用将超过工作区${periodLabel} API 预算上限。请等待进行中的请求结算，或在设置「额度与花费」提高上限后重试。`
    : reservedOnly
    ? `工作区已达到${periodLabel} API 预算上限（含在途预留），请等待进行中请求结算释放，或在设置「额度与花费」提高上限后重试。`
    : `工作区已达到${periodLabel} API 预算上限，请在设置「额度与花费」提高或清除上限，或等待预算重置后重试。`;
  return {
    reason,
    period: blockingPeriod,
    resetAt: nextBudgetResetAt(blockingPeriod, now),
    dailyBudgetCents: limits.dailyBudgetCents,
    monthlyBudgetCents: limits.monthlyBudgetCents,
    dailySpentCents,
    monthlySpentCents,
    inFlightCents,
  };
}

export function reserveWorkspaceBudget(
  db: DatabaseSync,
  settings: Record<string, unknown>,
  opts: WorkspaceBudgetReserveOptions,
): WorkspaceBudgetReserveResult {
  const reservationId = opts.reservationId.trim();
  if (!reservationId) throw new Error('reservationId is required');
  const ownerId = typeof opts.ownerId === 'string' && opts.ownerId.length > 0 ? opts.ownerId : undefined;
  const limits = budgetLimits(settings);
  if (opts.billingMode === 'local_free' || opts.billingMode === 'subscription_estimated' ||
      (!limits.dailyBudgetCents && !limits.monthlyBudgetCents)) {
    return {
      ok: true, reservationId, reservedCents: 0,
      inFlightCents: getWorkspaceBudgetInFlightCents(db, opts.now),
      dailySpentCents: 0, monthlySpentCents: 0,
    };
  }

  // Kernel's write queue already holds BEGIN IMMEDIATE. Standalone writers
  // must take the same lock *before* sampling the clock and both ledgers.
  const ownTx = !db.isTransaction;
  if (ownTx) db.exec('BEGIN IMMEDIATE');
  try {
    const now = opts.now ?? Date.now();
    if (!hasTable(db, 'workspace_budget_reservations')) db.exec(RESERVATIONS_TABLE_DDL);
    db.prepare('DELETE FROM workspace_budget_reservations WHERE expires_at <= ?').run(now);
    // A TTL sweep may have removed the durable row since the last RPC. Do not
    // let its stale owner entry prevent a fresh hand-off with the same id.
    const existing = pruneWorkspaceBudgetReservationOwner(db, reservationId, now);
    const knownOwner = workspaceBudgetReservationOwners.get(db)?.get(reservationId);
    if (existing && existing.lease_epoch === null && knownOwner !== undefined && knownOwner !== ownerId) {
      throw workspaceBudgetReservationOwnerConflict();
    }
    const snapshot = workspaceBudget(db, limits, now, reservationId);
    const { daily, monthly } = snapshot;
    const raw = opts.reserveCents ?? DEFAULT_WORKSPACE_BUDGET_RESERVE_CENTS;
    const requested = Number.isFinite(raw) && raw > 0 ? sumCents(raw, 0) : 0;
    const detail = admissionBlock(limits, snapshot, requested, now);
    if (detail) {
      if (ownTx) db.exec('COMMIT');
      return { ok: false, detail, inFlightCents: detail.inFlightCents };
    }
    const remaining = (p: typeof daily) => p.limitCents === null ? Infinity : sumCents(p.limitCents, -p.effectiveCents);
    const reservedCents = Math.min(requested, remaining(daily), remaining(monthly));
    if (reservedCents > 0) {
      const ttl = opts.ttlMs && Number.isFinite(opts.ttlMs) && opts.ttlMs > 0
        ? Math.max(1, Math.floor(opts.ttlMs)) : DEFAULT_WORKSPACE_BUDGET_RESERVATION_TTL_MS;
      const result = db.prepare(`INSERT INTO workspace_budget_reservations
          (reservation_id, actor_id, lease_epoch, reserved_microcents, created_at, expires_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(reservation_id) DO UPDATE SET
          actor_id = excluded.actor_id, lease_epoch = excluded.lease_epoch,
          reserved_microcents = excluded.reserved_microcents, created_at = excluded.created_at,
          expires_at = excluded.expires_at
        WHERE lease_epoch IS NULL OR lease_epoch = excluded.lease_epoch`)
        .run(reservationId, opts.actorId ?? null, opts.leaseEpoch ?? null, Math.round(reservedCents * 1e6),
          now, opts.leaseEpoch === undefined ? now + ttl : null);
      if (!result.changes) throw new Error('Workspace budget reservation belongs to another turn lease');
      if (opts.leaseEpoch === undefined && ownerId !== undefined) {
        workspaceBudgetReservationOwnerMap(db).set(reservationId, ownerId);
      }
    } else {
      releaseWorkspaceBudgetReservation(db, reservationId, ownerId);
    }
    if (ownTx) db.exec('COMMIT');
    return {
      ok: true, reservationId, reservedCents,
      inFlightCents: sumCents(daily.inFlightCents, reservedCents),
      dailySpentCents: daily.spentCents, monthlySpentCents: monthly.spentCents,
    };
  } catch (error) {
    if (ownTx && db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

/** Dispatch and waiting schedulers must agree on whether the next estimate fits. */
export function workspaceBudgetBlockDetail(
  db: DatabaseSync,
  settings: Record<string, unknown>,
  billingMode?: 'local_free' | 'subscription_estimated' | 'billed',
  now = Date.now(),
  excludeReservationId?: string,
  requestedCents = DEFAULT_WORKSPACE_BUDGET_RESERVE_CENTS,
): WorkspaceBudgetBlockDetail | null {
  if (billingMode === 'local_free' || billingMode === 'subscription_estimated') return null;
  const limits = budgetLimits(settings);
  if (!limits.dailyBudgetCents && !limits.monthlyBudgetCents) return null;
  return admissionBlock(limits, workspaceBudget(db, limits, now, excludeReservationId), requestedCents, now);
}

export function budgetBlock(db: DatabaseSync, settings: Record<string, unknown>,
  billingMode?: 'local_free' | 'subscription_estimated' | 'billed', now = Date.now(), excludeReservationId?: string) {
  // Intake and mid-turn checks only test exhaustion, not admission of another turn.
  return workspaceBudgetBlockDetail(db, settings, billingMode, now, excludeReservationId, 0)?.reason ?? null;
}

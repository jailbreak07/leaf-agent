import { createHash } from 'node:crypto';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { getCachedPreparedStatement, hasTableColumn, readDbVersionSnapshot } from '../db.ts';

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
export const SPEND_REVISIONS_DDL = `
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

import path from 'node:path';
import type { DatabaseSync, StatementSync } from 'node:sqlite';

export const DEFAULT_MAX_CONFIRMED_SEQS = 10_000;
export const DEFAULT_MAX_NOTIFIED_ISSUES = 10_000;
export const PRUNE_INTERVAL_WRITES = 256;
export const DEFAULT_BUSY_TIMEOUT_MS = 5000;
export const DEFAULT_DEDUP_RESERVE_LEASE_MS = 120_000;
export const DEFAULT_IM_STATE_WAL_CHECKPOINT_INTERVAL_MS = 60_000;
export const DEFAULT_IM_STATE_WAL_TRUNCATE_THRESHOLD_BYTES = 4 * 1024 * 1024;
export const SAFE_SQL_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
export const INTERNAL_KV_PLUGIN_ID = '__im_state__';
export const ACTIVE_DB_EPOCH_KV_KEY = 'active_db_epoch';

export interface ImStateStoreOptions {
  /** Periodic `PRAGMA wal_checkpoint(PASSIVE)` interval in ms for file-backed DBs (default 60_000; 0 disables). */
  walCheckpointIntervalMs?: number;
  /** Escalate to non-blocking TRUNCATE when `.db-wal` >= threshold bytes and PASSIVE checkpointed all frames (default 4 MiB; 0 disables). */
  walTruncateThresholdBytes?: number;
  /** Defer opening SQLite and starting the WAL checkpoint timer until first write when no non-empty DB file exists yet. */
  lazy?: boolean;
}

export interface WalCheckpointResult {
  busy: number;
  log: number;
  checkpointed: number;
  truncated: boolean;
}

export type EventDedupState = { status: 'none' | 'in_flight' | 'committed'; inboxSeq?: number; syncSeq?: number };

export interface PluginKvStore {
  get<T = unknown>(key: string, now?: number): T | null;
  set(key: string, value: unknown, ttlMs?: number, now?: number): void;
  delete(key: string): void;
}

export interface PluginDedupStore {
  hasEventDedup(eventKey: string, now?: number): boolean;
  getEventDedupState(eventKeys: readonly string[], now?: number): EventDedupState;
  reserveDedup(eventKeys: readonly string[], now: number, ttlMs: number, maxEntries?: number, reserveLeaseMs?: number): boolean;
  commitDedup(eventKeys: readonly string[], now: number, ttlMs: number, maxEntries?: number, meta?: { inboxSeq?: number; syncSeq?: number }): void;
  releaseDedup(eventKeys: readonly string[]): void;
  migrateLegacyTable(legacyTableName: string, now?: number): number;
}

export interface PluginStoreScope extends PluginKvStore, PluginDedupStore {
  readonly pluginId: string;
  readonly kv: PluginKvStore;
  readonly dedup: PluginDedupStore;
}

export interface ImStateStatements {
  hasConfirmed: StatementSync;
  insertConfirmed: StatementSync;
  pruneConfirmed: StatementSync;
  clearConfirmedOtherEpochs: StatementSync;
  clearConfirmedAll: StatementSync;
  hasConfirmedOtherNonEmptyEpoch: StatementSync;
  getSyncCursor: StatementSync;
  setSyncCursor: StatementSync;
  clearSyncCursorOtherEpochs: StatementSync;
  clearSyncCursorAll: StatementSync;
  hasNotifiedIssue: StatementSync;
  addNotifiedIssue: StatementSync;
  pruneNotifiedIssues: StatementSync;
  deleteNotifiedIssue: StatementSync;
  clearNotifiedOtherEpochs: StatementSync;
  clearNotifiedAll: StatementSync;
  hasDeliveryKey: StatementSync;
  insertDeliveryKey: StatementSync;
  pruneDeliveryKeys: StatementSync;
  clearDeliveryKeysOtherEpochs: StatementSync;
  clearDeliveryKeysAll: StatementSync;
  getMessageIssue: StatementSync;
  upsertMessageIssue: StatementSync;
  pruneMessageIssues: StatementSync;
  clearMessageIssuesOtherEpochs: StatementSync;
  clearMessageIssuesAll: StatementSync;
  getPluginKv: StatementSync;
  setPluginKv: StatementSync;
  deletePluginKv: StatementSync;
  listPluginKvByPrefix: StatementSync;
  countPluginKvByPrefix: StatementSync;
  pruneExpiredPluginKv: StatementSync;
  clearWorkspacePluginKv: StatementSync;
  hasEventDedup: StatementSync;
  getEventDedupState: StatementSync;
  deleteExpiredEventKey: StatementSync;
  insertEventDedupIgnore: StatementSync;
  upsertEventDedup: StatementSync;
  deleteEventDedup: StatementSync;
  pruneExpiredEventDedup: StatementSync;
  pruneOverflowEventDedup: StatementSync;
  hasTable: StatementSync;
  listRevokedTokens: StatementSync;
  listRevocationWatermarks: StatementSync;
  upsertRevokedToken: StatementSync;
  deleteRevokedToken: StatementSync;
  upsertRevocationWatermark: StatementSync;
  pruneExpiredRevokedTokens: StatementSync;
  pruneExpiredWatermarks: StatementSync;
}

export function nextPrefixBound(prefix: string): string {
  const last = prefix.charCodeAt(prefix.length - 1);
  return prefix.slice(0, -1) + String.fromCharCode(last + 1);
}

export function normalizeDbEpoch(dbEpoch?: string | null): string {
  return typeof dbEpoch === 'string' ? dbEpoch.trim() : '';
}

export function resolveImStateDbPath(stateDbPath?: string | null): string {
  const trimmed = stateDbPath?.trim();
  return !trimmed || trimmed === ':memory:' ? ':memory:' : path.join(path.dirname(path.resolve(trimmed)), 'gateway-im-state.db');
}

export function withImmediateTx<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw err;
  }
}

function hasColumn(db: DatabaseSync, tableName: string, colName: string): boolean {
  const cols = db.prepare(`PRAGMA table_info("${tableName}")`).all() as Array<{ name: string }>;
  return cols.some((c) => c.name === colName);
}

function migratePluginKvSchema(db: DatabaseSync): void {
  if (!hasColumn(db, 'plugin_kv', 'expires_at')) {
    db.exec('ALTER TABLE plugin_kv ADD COLUMN expires_at INTEGER');
  }
  // Backfill TTLs written by older versions, which only stored __leafKvExp
  // inside the JSON envelope. Invalid or non-envelope values remain permanent.
  const rows = db.prepare('SELECT rowid, value FROM plugin_kv WHERE expires_at IS NULL').all() as Array<{ rowid: number; value: string }>;
  if (rows.length === 0) return;
  const update = db.prepare('UPDATE plugin_kv SET expires_at = ? WHERE rowid = ?');
  withImmediateTx(db, () => {
    for (const row of rows) {
      try {
        const parsed = JSON.parse(row.value) as { __leafKvExp?: unknown };
        if (typeof parsed?.__leafKvExp === 'number' && Number.isFinite(parsed.__leafKvExp)) {
          update.run(Math.floor(parsed.__leafKvExp), row.rowid);
        }
      } catch {
        // Legacy values can be arbitrary JSON/text and have no TTL to backfill.
      }
    }
  });
}

function migrateWorkspaceScopedSchemas(db: DatabaseSync): void {
  const needsOutbound = !hasColumn(db, 'im_outbound_confirmed', 'db_epoch');
  const needsCursor = !hasColumn(db, 'im_sync_cursor', 'db_epoch');
  const needsNotified = !hasColumn(db, 'im_notified_issues', 'db_epoch');
  const needsDelivery = !hasColumn(db, 'im_delivery_keys', 'db_epoch');
  const needsMsgIssue = !hasColumn(db, 'im_message_issue_map', 'db_epoch');
  if (!needsOutbound && !needsCursor && !needsNotified && !needsDelivery && !needsMsgIssue) return;

  withImmediateTx(db, () => {
    if (needsOutbound) {
      db.exec(`
        DROP TABLE IF EXISTS im_outbound_confirmed_v2;
        CREATE TABLE im_outbound_confirmed_v2 (
          channel TEXT NOT NULL,
          db_epoch TEXT NOT NULL DEFAULT '',
          seq INTEGER NOT NULL,
          confirmed_at INTEGER NOT NULL,
          PRIMARY KEY (channel, db_epoch, seq)
        );
        INSERT OR IGNORE INTO im_outbound_confirmed_v2 (channel, db_epoch, seq, confirmed_at)
        SELECT channel, '', seq, confirmed_at FROM im_outbound_confirmed;
        DROP TABLE im_outbound_confirmed;
        ALTER TABLE im_outbound_confirmed_v2 RENAME TO im_outbound_confirmed;
      `);
    }
    if (needsCursor) {
      db.exec(`
        DROP TABLE IF EXISTS im_sync_cursor_v2;
        CREATE TABLE im_sync_cursor_v2 (
          channel TEXT NOT NULL,
          db_epoch TEXT NOT NULL DEFAULT '',
          seq INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (channel, db_epoch)
        );
        INSERT OR IGNORE INTO im_sync_cursor_v2 (channel, db_epoch, seq, updated_at)
        SELECT channel, '', seq, updated_at FROM im_sync_cursor;
        DROP TABLE im_sync_cursor;
        ALTER TABLE im_sync_cursor_v2 RENAME TO im_sync_cursor;
      `);
    }
    if (needsNotified) {
      db.exec(`
        DROP TABLE IF EXISTS im_notified_issues_v2;
        CREATE TABLE im_notified_issues_v2 (
          channel TEXT NOT NULL,
          db_epoch TEXT NOT NULL DEFAULT '',
          issue_id TEXT NOT NULL,
          notified_at INTEGER NOT NULL,
          PRIMARY KEY (channel, db_epoch, issue_id)
        );
        INSERT OR IGNORE INTO im_notified_issues_v2 (channel, db_epoch, issue_id, notified_at)
        SELECT channel, '', issue_id, notified_at FROM im_notified_issues;
        DROP TABLE im_notified_issues;
        ALTER TABLE im_notified_issues_v2 RENAME TO im_notified_issues;
      `);
    }
    if (needsDelivery) {
      db.exec(`
        DROP TABLE IF EXISTS im_delivery_keys_v2;
        CREATE TABLE im_delivery_keys_v2 (
          channel TEXT NOT NULL,
          db_epoch TEXT NOT NULL DEFAULT '',
          delivery_key TEXT NOT NULL,
          delivered_at INTEGER NOT NULL,
          PRIMARY KEY (channel, db_epoch, delivery_key)
        );
        INSERT OR IGNORE INTO im_delivery_keys_v2 (channel, db_epoch, delivery_key, delivered_at)
        SELECT channel, '', delivery_key, delivered_at FROM im_delivery_keys;
        DROP TABLE im_delivery_keys;
        ALTER TABLE im_delivery_keys_v2 RENAME TO im_delivery_keys;
      `);
    }
    if (needsMsgIssue) {
      db.exec(`
        DROP INDEX IF EXISTS idx_im_message_issue_map_recent;
        DROP TABLE IF EXISTS im_message_issue_map_v2;
        CREATE TABLE im_message_issue_map_v2 (
          channel TEXT NOT NULL,
          db_epoch TEXT NOT NULL DEFAULT '',
          message_id TEXT NOT NULL,
          issue_id TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          PRIMARY KEY (channel, db_epoch, message_id)
        );
        INSERT OR IGNORE INTO im_message_issue_map_v2 (channel, db_epoch, message_id, issue_id, created_at)
        SELECT channel, '', message_id, issue_id, created_at FROM im_message_issue_map;
        DROP TABLE im_message_issue_map;
        ALTER TABLE im_message_issue_map_v2 RENAME TO im_message_issue_map;
      `);
    }
  });
}

export function initImStateSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS im_outbound_confirmed (channel TEXT NOT NULL, db_epoch TEXT NOT NULL DEFAULT '', seq INTEGER NOT NULL, confirmed_at INTEGER NOT NULL, PRIMARY KEY (channel, db_epoch, seq));
    CREATE TABLE IF NOT EXISTS im_sync_cursor (channel TEXT NOT NULL, db_epoch TEXT NOT NULL DEFAULT '', seq INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (channel, db_epoch));
    CREATE TABLE IF NOT EXISTS im_notified_issues (channel TEXT NOT NULL, db_epoch TEXT NOT NULL DEFAULT '', issue_id TEXT NOT NULL, notified_at INTEGER NOT NULL, PRIMARY KEY (channel, db_epoch, issue_id));
    CREATE TABLE IF NOT EXISTS im_delivery_keys (channel TEXT NOT NULL, db_epoch TEXT NOT NULL DEFAULT '', delivery_key TEXT NOT NULL, delivered_at INTEGER NOT NULL, PRIMARY KEY (channel, db_epoch, delivery_key));
    CREATE TABLE IF NOT EXISTS im_message_issue_map (channel TEXT NOT NULL, db_epoch TEXT NOT NULL DEFAULT '', message_id TEXT NOT NULL, issue_id TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (channel, db_epoch, message_id));
    CREATE TABLE IF NOT EXISTS plugin_kv (plugin_id TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, updated_at INTEGER NOT NULL, expires_at INTEGER, PRIMARY KEY (plugin_id, key));
    CREATE TABLE IF NOT EXISTS plugin_event_dedup (plugin_id TEXT NOT NULL, event_key TEXT NOT NULL, expires_at INTEGER NOT NULL, inbox_seq INTEGER, sync_seq INTEGER, committed INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (plugin_id, event_key));
    CREATE TABLE IF NOT EXISTS auth_revoked_tokens (secret_id TEXT NOT NULL, role TEXT NOT NULL, fingerprint TEXT NOT NULL, cap_binding TEXT NOT NULL, issued_at_ms INTEGER NOT NULL, expires_at_ms INTEGER NOT NULL, PRIMARY KEY (secret_id, role, fingerprint));
    CREATE INDEX IF NOT EXISTS idx_auth_revoked_tokens_exp ON auth_revoked_tokens (secret_id, role, expires_at_ms);
    CREATE TABLE IF NOT EXISTS auth_revocation_watermarks (secret_id TEXT NOT NULL, role TEXT NOT NULL, revoked_before_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL, PRIMARY KEY (secret_id, role));
  `);
  migrateWorkspaceScopedSchemas(db);
  migratePluginKvSchema(db);
  db.exec(
    `CREATE INDEX IF NOT EXISTS idx_im_message_issue_map_recent ON im_message_issue_map (channel, db_epoch, created_at DESC);
     CREATE INDEX IF NOT EXISTS idx_im_notified_issues_recent ON im_notified_issues (channel, db_epoch, notified_at DESC, issue_id);
     CREATE INDEX IF NOT EXISTS idx_im_delivery_keys_recent ON im_delivery_keys (channel, db_epoch, delivered_at DESC, delivery_key);
     CREATE INDEX IF NOT EXISTS idx_plugin_event_dedup_expiry ON plugin_event_dedup (plugin_id, expires_at);
     CREATE INDEX IF NOT EXISTS idx_plugin_event_dedup_recent ON plugin_event_dedup (plugin_id, expires_at DESC, event_key);
     CREATE INDEX IF NOT EXISTS idx_plugin_kv_recent ON plugin_kv (plugin_id, updated_at DESC, key ASC);`,
  );
}

export function prepareImStateStatements(db: DatabaseSync): ImStateStatements {
  const p = (sql: string) => db.prepare(sql);
  return {
    hasConfirmed: p('SELECT 1 AS ok FROM im_outbound_confirmed WHERE channel = ? AND db_epoch = ? AND seq = ?'),
    insertConfirmed: p('INSERT INTO im_outbound_confirmed (channel, db_epoch, seq, confirmed_at) VALUES (?, ?, ?, ?) ON CONFLICT(channel, db_epoch, seq) DO UPDATE SET confirmed_at = excluded.confirmed_at'),
    pruneConfirmed: p('DELETE FROM im_outbound_confirmed WHERE channel = ? AND db_epoch = ? AND seq NOT IN (SELECT seq FROM im_outbound_confirmed WHERE channel = ? AND db_epoch = ? ORDER BY seq DESC LIMIT ?)'),
    clearConfirmedOtherEpochs: p('DELETE FROM im_outbound_confirmed WHERE db_epoch != ?'),
    clearConfirmedAll: p('DELETE FROM im_outbound_confirmed'),
    hasConfirmedOtherNonEmptyEpoch: p("SELECT 1 AS ok FROM im_outbound_confirmed WHERE db_epoch != '' AND db_epoch != ? LIMIT 1"),
    getSyncCursor: p('SELECT seq FROM im_sync_cursor WHERE channel = ? AND db_epoch = ?'),
    setSyncCursor: p('INSERT INTO im_sync_cursor (channel, db_epoch, seq, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(channel, db_epoch) DO UPDATE SET seq = excluded.seq, updated_at = excluded.updated_at'),
    clearSyncCursorOtherEpochs: p('DELETE FROM im_sync_cursor WHERE db_epoch != ?'),
    clearSyncCursorAll: p('DELETE FROM im_sync_cursor'),
    hasNotifiedIssue: p('SELECT 1 AS ok FROM im_notified_issues WHERE channel = ? AND db_epoch = ? AND issue_id = ?'),
    addNotifiedIssue: p('INSERT INTO im_notified_issues (channel, db_epoch, issue_id, notified_at) VALUES (?, ?, ?, ?) ON CONFLICT(channel, db_epoch, issue_id) DO UPDATE SET notified_at = excluded.notified_at'),
    pruneNotifiedIssues: p('DELETE FROM im_notified_issues WHERE channel = ? AND db_epoch = ? AND issue_id NOT IN (SELECT issue_id FROM im_notified_issues WHERE channel = ? AND db_epoch = ? ORDER BY notified_at DESC, rowid DESC LIMIT ?)'),
    deleteNotifiedIssue: p('DELETE FROM im_notified_issues WHERE channel = ? AND db_epoch = ? AND issue_id = ?'),
    clearNotifiedOtherEpochs: p('DELETE FROM im_notified_issues WHERE db_epoch != ?'),
    clearNotifiedAll: p('DELETE FROM im_notified_issues'),
    hasDeliveryKey: p('SELECT 1 AS ok FROM im_delivery_keys WHERE channel = ? AND db_epoch = ? AND delivery_key = ?'),
    insertDeliveryKey: p('INSERT INTO im_delivery_keys (channel, db_epoch, delivery_key, delivered_at) VALUES (?, ?, ?, ?) ON CONFLICT(channel, db_epoch, delivery_key) DO UPDATE SET delivered_at = excluded.delivered_at'),
    pruneDeliveryKeys: p('DELETE FROM im_delivery_keys WHERE channel = ? AND db_epoch = ? AND delivery_key NOT IN (SELECT delivery_key FROM im_delivery_keys WHERE channel = ? AND db_epoch = ? ORDER BY delivered_at DESC LIMIT ?)'),
    clearDeliveryKeysOtherEpochs: p('DELETE FROM im_delivery_keys WHERE db_epoch != ?'),
    clearDeliveryKeysAll: p('DELETE FROM im_delivery_keys'),
    getMessageIssue: p('SELECT issue_id FROM im_message_issue_map WHERE channel = ? AND db_epoch = ? AND message_id = ?'),
    upsertMessageIssue: p('INSERT INTO im_message_issue_map (channel, db_epoch, message_id, issue_id, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(channel, db_epoch, message_id) DO UPDATE SET issue_id = excluded.issue_id, created_at = excluded.created_at'),
    pruneMessageIssues: p('DELETE FROM im_message_issue_map WHERE channel = ? AND db_epoch = ? AND message_id NOT IN (SELECT message_id FROM im_message_issue_map WHERE channel = ? AND db_epoch = ? ORDER BY created_at DESC, rowid DESC LIMIT ?)'),
    clearMessageIssuesOtherEpochs: p('DELETE FROM im_message_issue_map WHERE db_epoch != ?'),
    clearMessageIssuesAll: p('DELETE FROM im_message_issue_map'),
    getPluginKv: p('SELECT value, expires_at FROM plugin_kv WHERE plugin_id = ? AND key = ?'),
    setPluginKv: p('INSERT INTO plugin_kv (plugin_id, key, value, updated_at, expires_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(plugin_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, expires_at = excluded.expires_at'),
    deletePluginKv: p('DELETE FROM plugin_kv WHERE plugin_id = ? AND key = ?'),
    listPluginKvByPrefix: p('SELECT key, updated_at FROM plugin_kv WHERE plugin_id = ? AND key >= ? AND key < ? ORDER BY updated_at DESC, key ASC LIMIT ?'),
    countPluginKvByPrefix: p('SELECT COUNT(*) AS cnt FROM plugin_kv WHERE plugin_id = ? AND key >= ? AND key < ?'),
    pruneExpiredPluginKv: p('DELETE FROM plugin_kv WHERE expires_at IS NOT NULL AND expires_at <= ?'),
    clearWorkspacePluginKv: p("DELETE FROM plugin_kv WHERE key LIKE 'ws_fast_ack_stage:%' OR key LIKE 'notified_subkeys:%' OR key LIKE 'inbound_poll:%' OR key LIKE 'inbound_poll_%' OR key LIKE 'quarantine:%'"),
    hasEventDedup: p('SELECT 1 AS ok FROM plugin_event_dedup WHERE plugin_id = ? AND event_key = ? AND expires_at > ?'),
    getEventDedupState: p('SELECT committed, inbox_seq, sync_seq FROM plugin_event_dedup WHERE plugin_id = ? AND event_key = ? AND expires_at > ?'),
    deleteExpiredEventKey: p('DELETE FROM plugin_event_dedup WHERE plugin_id = ? AND event_key = ? AND expires_at <= ?'),
    insertEventDedupIgnore: p('INSERT OR IGNORE INTO plugin_event_dedup (plugin_id, event_key, expires_at, committed) VALUES (?, ?, ?, 0)'),
    upsertEventDedup: p('INSERT INTO plugin_event_dedup (plugin_id, event_key, expires_at, inbox_seq, sync_seq, committed) VALUES (?, ?, ?, ?, ?, 1) ON CONFLICT(plugin_id, event_key) DO UPDATE SET expires_at = excluded.expires_at, committed = 1, inbox_seq = COALESCE(excluded.inbox_seq, plugin_event_dedup.inbox_seq), sync_seq = COALESCE(excluded.sync_seq, plugin_event_dedup.sync_seq)'),
    deleteEventDedup: p('DELETE FROM plugin_event_dedup WHERE plugin_id = ? AND event_key = ? AND committed = 0'),
    pruneExpiredEventDedup: p('DELETE FROM plugin_event_dedup WHERE plugin_id = ? AND expires_at <= ?'),
    pruneOverflowEventDedup: p('DELETE FROM plugin_event_dedup WHERE plugin_id = ? AND event_key NOT IN (SELECT event_key FROM plugin_event_dedup WHERE plugin_id = ? ORDER BY expires_at DESC LIMIT ?)'),
    hasTable: p("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?"),
    listRevokedTokens: p('SELECT role, fingerprint, cap_binding, issued_at_ms, expires_at_ms FROM auth_revoked_tokens WHERE secret_id = ? AND expires_at_ms > ?'),
    listRevocationWatermarks: p('SELECT role, revoked_before_ms FROM auth_revocation_watermarks WHERE secret_id = ?'),
    upsertRevokedToken: p('INSERT INTO auth_revoked_tokens (secret_id, role, fingerprint, cap_binding, issued_at_ms, expires_at_ms) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(secret_id, role, fingerprint) DO UPDATE SET cap_binding = excluded.cap_binding, issued_at_ms = excluded.issued_at_ms, expires_at_ms = excluded.expires_at_ms'),
    deleteRevokedToken: p('DELETE FROM auth_revoked_tokens WHERE secret_id = ? AND role = ? AND fingerprint = ?'),
    upsertRevocationWatermark: p('INSERT INTO auth_revocation_watermarks (secret_id, role, revoked_before_ms, updated_at_ms) VALUES (?, ?, ?, ?) ON CONFLICT(secret_id, role) DO UPDATE SET revoked_before_ms = MAX(auth_revocation_watermarks.revoked_before_ms, excluded.revoked_before_ms), updated_at_ms = excluded.updated_at_ms'),
    pruneExpiredRevokedTokens: p('DELETE FROM auth_revoked_tokens WHERE secret_id = ? AND expires_at_ms <= ?'),
    pruneExpiredWatermarks: p('DELETE FROM auth_revocation_watermarks WHERE secret_id = ? AND revoked_before_ms <= ?'),
  };
}

import fs from 'node:fs';
import { assertRuntimeResource } from '../../../platform/src/index.ts';
import path from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import type {
  PersistedRevocationState,
  PersistedRevokedSessionEntry,
  RevocableSessionRole,
  SessionRevocationStore,
} from '../auth.ts';

const DEFAULT_MAX_CONFIRMED_SEQS = 10_000;
const DEFAULT_MAX_NOTIFIED_ISSUES = 10_000;
const PRUNE_INTERVAL_WRITES = 256;
const DEFAULT_BUSY_TIMEOUT_MS = 5000;
export const DEFAULT_DEDUP_RESERVE_LEASE_MS = 120_000;
export const DEFAULT_IM_STATE_WAL_CHECKPOINT_INTERVAL_MS = 60_000;
export const DEFAULT_IM_STATE_WAL_TRUNCATE_THRESHOLD_BYTES = 4 * 1024 * 1024;
const SAFE_SQL_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

export interface ImStateStoreOptions {
  /** Periodic `PRAGMA wal_checkpoint(PASSIVE)` interval in ms for file-backed DBs (default 60_000; 0 disables). */
  walCheckpointIntervalMs?: number;
  /** Escalate to non-blocking TRUNCATE when `.db-wal` >= threshold bytes and PASSIVE checkpointed all frames (default 4 MiB; 0 disables). */
  walTruncateThresholdBytes?: number;
}

export interface WalCheckpointResult {
  busy: number;
  log: number;
  checkpointed: number;
  truncated: boolean;
}

function nextPrefixBound(prefix: string): string {
  const last = prefix.charCodeAt(prefix.length - 1);
  return prefix.slice(0, -1) + String.fromCharCode(last + 1);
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

export function resolveImStateDbPath(stateDbPath?: string | null): string {
  const trimmed = stateDbPath?.trim();
  return !trimmed || trimmed === ':memory:' ? ':memory:' : path.join(path.dirname(path.resolve(trimmed)), 'gateway-im-state.db');
}

export class ImStateStore implements SessionRevocationStore {
  private static readonly INTERNAL_KV_PLUGIN_ID = '__im_state__';
  private static readonly ACTIVE_DB_EPOCH_KV_KEY = 'active_db_epoch';

  readonly dbPath: string;
  private readonly db: DatabaseSync;
  private closed = false;
  private activeDbEpoch = '';
  private hasPersistedEpoch = false;
  private outboundWriteCount = 0;
  private deliveryKeyWriteCount = 0;
  private notifiedIssueWriteCount = 0;
  private pluginKvWriteCount = 0;
  private readonly messageIssueWriteCounts = new Map<string, number>();
  private eventDedupWriteCount = 0;
  private readonly walTruncateThresholdBytes: number;
  private readonly passiveCheckpointStmt: StatementSync | null;
  private readonly truncateCheckpointStmt: StatementSync | null;
  private walCheckpointTimer: ReturnType<typeof setInterval> | null = null;
  private readonly s: Record<string, StatementSync>;

  constructor(dbPath?: string | null, opts?: ImStateStoreOptions) {
    const trimmed = dbPath?.trim();
    this.dbPath = trimmed && trimmed !== ':memory:' ? path.resolve(trimmed) : ':memory:';
    assertRuntimeResource(this.dbPath, 'db', 'server');
    if (this.dbPath !== ':memory:') fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec(`PRAGMA busy_timeout = ${DEFAULT_BUSY_TIMEOUT_MS};`);
    if (this.dbPath !== ':memory:') this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
    const rawTruncateThreshold = opts?.walTruncateThresholdBytes;
    this.walTruncateThresholdBytes =
      typeof rawTruncateThreshold === 'number' && Number.isFinite(rawTruncateThreshold) && rawTruncateThreshold >= 0
        ? Math.floor(rawTruncateThreshold)
        : DEFAULT_IM_STATE_WAL_TRUNCATE_THRESHOLD_BYTES;
    this.passiveCheckpointStmt = this.dbPath !== ':memory:' ? this.db.prepare('PRAGMA wal_checkpoint(PASSIVE)') : null;
    this.truncateCheckpointStmt = this.dbPath !== ':memory:' ? this.db.prepare('PRAGMA wal_checkpoint(TRUNCATE)') : null;
    this.db.exec(`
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
    this.migrateWorkspaceScopedSchemas();
    this.migratePluginKvSchema();
    this.db.exec(
      `CREATE INDEX IF NOT EXISTS idx_im_message_issue_map_recent ON im_message_issue_map (channel, db_epoch, created_at DESC);
       CREATE INDEX IF NOT EXISTS idx_im_notified_issues_recent ON im_notified_issues (channel, db_epoch, notified_at DESC, issue_id);
       CREATE INDEX IF NOT EXISTS idx_im_delivery_keys_recent ON im_delivery_keys (channel, db_epoch, delivered_at DESC, delivery_key);
       CREATE INDEX IF NOT EXISTS idx_plugin_event_dedup_expiry ON plugin_event_dedup (plugin_id, expires_at);
       CREATE INDEX IF NOT EXISTS idx_plugin_event_dedup_recent ON plugin_event_dedup (plugin_id, expires_at DESC, event_key);
       CREATE INDEX IF NOT EXISTS idx_plugin_kv_recent ON plugin_kv (plugin_id, updated_at DESC, key ASC);`,
    );
    const p = (sql: string) => this.db.prepare(sql);
    this.s = {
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
    // Remove stale TTL rows on open as well as during periodic write-triggered pruning.
    this.s.pruneExpiredPluginKv!.run(Date.now());
    const savedEpoch = this.getPluginKv<unknown>(
      ImStateStore.INTERNAL_KV_PLUGIN_ID,
      ImStateStore.ACTIVE_DB_EPOCH_KV_KEY,
    );
    if (typeof savedEpoch === 'string' && savedEpoch.trim()) {
      this.activeDbEpoch = savedEpoch.trim();
      this.hasPersistedEpoch = true;
    }
    if (this.dbPath !== ':memory:') {
      const rawInterval = opts?.walCheckpointIntervalMs;
      const intervalMs =
        typeof rawInterval === 'number' && Number.isFinite(rawInterval) && rawInterval >= 0
          ? Math.floor(rawInterval)
          : DEFAULT_IM_STATE_WAL_CHECKPOINT_INTERVAL_MS;
      if (intervalMs > 0) {
        this.walCheckpointTimer = setInterval(() => {
          try {
            this.checkpointWal('PASSIVE');
            this.s.pruneExpiredPluginKv!.run(Date.now());
          } catch {
            // Best-effort periodic checkpoint; never crash the gateway on transient busy/IO errors.
          }
        }, intervalMs);
        this.walCheckpointTimer.unref();
      }
    }
  }

  private withImmediateTx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try { const r = fn(); this.db.exec('COMMIT'); return r; }
    catch (err) { try { this.db.exec('ROLLBACK'); } catch { /* ignore */ } throw err; }
  }

  private hasColumn(tableName: string, colName: string): boolean {
    const cols = this.db.prepare(`PRAGMA table_info("${tableName}")`).all() as Array<{ name: string }>;
    return cols.some((c) => c.name === colName);
  }

  private migratePluginKvSchema(): void {
    if (!this.hasColumn('plugin_kv', 'expires_at')) {
      this.db.exec('ALTER TABLE plugin_kv ADD COLUMN expires_at INTEGER');
    }
    // Backfill TTLs written by older versions, which only stored __leafKvExp
    // inside the JSON envelope. Invalid or non-envelope values remain permanent.
    const rows = this.db.prepare('SELECT rowid, value FROM plugin_kv WHERE expires_at IS NULL').all() as Array<{ rowid: number; value: string }>;
    if (rows.length === 0) return;
    const update = this.db.prepare('UPDATE plugin_kv SET expires_at = ? WHERE rowid = ?');
    this.withImmediateTx(() => {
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

  private migrateWorkspaceScopedSchemas(): void {
    const needsOutbound = !this.hasColumn('im_outbound_confirmed', 'db_epoch');
    const needsCursor = !this.hasColumn('im_sync_cursor', 'db_epoch');
    const needsNotified = !this.hasColumn('im_notified_issues', 'db_epoch');
    const needsDelivery = !this.hasColumn('im_delivery_keys', 'db_epoch');
    const needsMsgIssue = !this.hasColumn('im_message_issue_map', 'db_epoch');
    if (!needsOutbound && !needsCursor && !needsNotified && !needsDelivery && !needsMsgIssue) return;

    this.withImmediateTx(() => {
      if (needsOutbound) {
        this.db.exec(`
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
        this.db.exec(`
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
        this.db.exec(`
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
        this.db.exec(`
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
        this.db.exec(`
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

  private normalizeDbEpoch(dbEpoch?: string | null): string {
    return typeof dbEpoch === 'string' ? dbEpoch.trim() : '';
  }

  private resolveWorkspaceEpoch(dbEpoch?: string | null): string {
    return dbEpoch === undefined ? this.activeDbEpoch : this.normalizeDbEpoch(dbEpoch);
  }

  getActiveDbEpoch(): string {
    return this.activeDbEpoch;
  }

  /**
   * Synchronize `ImStateStore`'s active workspace `db_epoch` with `state.db`:
   * - On first upgrade (when no `active_db_epoch` was previously recorded and no conflicting
   *   non-empty epoch exists in `im_outbound_confirmed`), adopts legacy `''` rows into `dbEpoch`
   *   without wiping live cursors/message mappings.
   * - Whenever the workspace `db_epoch` rotates (online reset/import or offline DB swap),
   *   purges stale rows across all workspace-scoped tables (`im_outbound_confirmed`,
   *   `im_sync_cursor`, `im_notified_issues`, `im_delivery_keys`, `im_message_issue_map`)
   *   while preserving channel pairing/conversation metadata (`plugin_kv`, `plugin_event_dedup`).
   */
  syncWorkspaceEpoch(dbEpoch?: string | null): {
    changed: boolean;
    previousEpoch: string;
    activeEpoch: string;
  } {
    const next = this.normalizeDbEpoch(dbEpoch);
    const previousEpoch = this.activeDbEpoch;
    if (this.closed || !next) {
      return { changed: false, previousEpoch, activeEpoch: previousEpoch };
    }
    if (!this.hasPersistedEpoch) {
      const hasConflictingEpoch = this.s.hasConfirmedOtherNonEmptyEpoch!.get(next) !== undefined;
      if (hasConflictingEpoch) {
        this.onWorkspaceEpochChange(next);
        return { changed: true, previousEpoch, activeEpoch: next };
      }
      this.withImmediateTx(() => {
        const adoptStmts = [
          'UPDATE OR IGNORE im_outbound_confirmed SET db_epoch = ? WHERE db_epoch = \'\'',
          'DELETE FROM im_outbound_confirmed WHERE db_epoch = \'\'',
          'UPDATE OR IGNORE im_sync_cursor SET db_epoch = ? WHERE db_epoch = \'\'',
          'DELETE FROM im_sync_cursor WHERE db_epoch = \'\'',
          'UPDATE OR IGNORE im_notified_issues SET db_epoch = ? WHERE db_epoch = \'\'',
          'DELETE FROM im_notified_issues WHERE db_epoch = \'\'',
          'UPDATE OR IGNORE im_delivery_keys SET db_epoch = ? WHERE db_epoch = \'\'',
          'DELETE FROM im_delivery_keys WHERE db_epoch = \'\'',
          'UPDATE OR IGNORE im_message_issue_map SET db_epoch = ? WHERE db_epoch = \'\'',
          'DELETE FROM im_message_issue_map WHERE db_epoch = \'\'',
        ];
        for (const sql of adoptStmts) {
          const stmt = this.db.prepare(sql);
          if (sql.includes('?')) stmt.run(next);
          else stmt.run();
        }
        this.activeDbEpoch = next;
        this.hasPersistedEpoch = true;
        this.setPluginKv(
          ImStateStore.INTERNAL_KV_PLUGIN_ID,
          ImStateStore.ACTIVE_DB_EPOCH_KV_KEY,
          next,
        );
      });
      return { changed: false, previousEpoch, activeEpoch: next };
    }
    if (previousEpoch === next) {
      return { changed: false, previousEpoch, activeEpoch: next };
    }
    this.onWorkspaceEpochChange(next);
    return { changed: true, previousEpoch, activeEpoch: next };
  }

  onWorkspaceEpochChange(activeDbEpoch?: string | null): number {
    if (this.closed) return 0;
    const epoch = this.normalizeDbEpoch(activeDbEpoch);
    return this.withImmediateTx(() => {
      let cleared = 0;
      const runClear = (otherStmt: StatementSync, allStmt: StatementSync): void => {
        const res = epoch ? otherStmt.run(epoch) : allStmt.run();
        cleared += Number(res.changes);
      };
      runClear(this.s.clearConfirmedOtherEpochs!, this.s.clearConfirmedAll!);
      runClear(this.s.clearSyncCursorOtherEpochs!, this.s.clearSyncCursorAll!);
      runClear(this.s.clearNotifiedOtherEpochs!, this.s.clearNotifiedAll!);
      runClear(this.s.clearDeliveryKeysOtherEpochs!, this.s.clearDeliveryKeysAll!);
      runClear(this.s.clearMessageIssuesOtherEpochs!, this.s.clearMessageIssuesAll!);
      this.s.clearWorkspacePluginKv!.run();
      this.activeDbEpoch = epoch;
      this.hasPersistedEpoch = Boolean(epoch);
      this.messageIssueWriteCounts.clear();
      if (epoch) {
        this.setPluginKv(
          ImStateStore.INTERNAL_KV_PLUGIN_ID,
          ImStateStore.ACTIVE_DB_EPOCH_KV_KEY,
          epoch,
        );
      } else {
        this.deletePluginKv(
          ImStateStore.INTERNAL_KV_PLUGIN_ID,
          ImStateStore.ACTIVE_DB_EPOCH_KV_KEY,
        );
      }
      return cleared;
    });
  }

  hasOutboundConfirmed(channel: string, seq: number, dbEpoch?: string | null): boolean {
    return !this.closed && this.s.hasConfirmed!.get(channel, this.normalizeDbEpoch(dbEpoch), seq) !== undefined;
  }
  recordOutboundConfirmed(
    channel: string,
    seq: number,
    confirmedAt = Date.now(),
    maxEntries = DEFAULT_MAX_CONFIRMED_SEQS,
    dbEpoch?: string | null,
  ): void {
    if (this.closed) return;
    const epoch = this.normalizeDbEpoch(dbEpoch);
    this.s.insertConfirmed!.run(channel, epoch, seq, confirmedAt);
    if (maxEntries > 0 && ++this.outboundWriteCount % PRUNE_INTERVAL_WRITES === 0) {
      this.s.pruneConfirmed!.run(channel, epoch, channel, epoch, maxEntries);
    }
  }
  clearStaleOutboundConfirmed(activeDbEpoch?: string | null): number {
    if (this.closed) return 0;
    const epoch = this.normalizeDbEpoch(activeDbEpoch);
    const res = epoch ? this.s.clearConfirmedOtherEpochs!.run(epoch) : this.s.clearConfirmedAll!.run();
    return Number(res.changes);
  }
  getSyncCursor(channel: string, dbEpoch?: string | null): number | null {
    if (this.closed) return null;
    const row = this.s.getSyncCursor!.get(channel, this.resolveWorkspaceEpoch(dbEpoch)) as { seq: number } | undefined;
    return row ? Number(row.seq) : null;
  }
  setSyncCursor(channel: string, seq: number, updatedAt = Date.now(), dbEpoch?: string | null): void {
    if (!this.closed) {
      this.s.setSyncCursor!.run(channel, this.resolveWorkspaceEpoch(dbEpoch), seq, updatedAt);
    }
  }
  hasNotifiedIssue(channel: string, issueId: string, dbEpoch?: string | null): boolean {
    return (
      !this.closed &&
      this.s.hasNotifiedIssue!.get(channel, this.resolveWorkspaceEpoch(dbEpoch), issueId) !== undefined
    );
  }
  addNotifiedIssue(channel: string, issueId: string, notifiedAt = Date.now(), dbEpoch?: string | null): void {
    if (!this.closed) {
      const epoch = this.resolveWorkspaceEpoch(dbEpoch);
      this.s.addNotifiedIssue!.run(channel, epoch, issueId, notifiedAt);
      if (++this.notifiedIssueWriteCount % PRUNE_INTERVAL_WRITES === 0) {
        this.s.pruneNotifiedIssues!.run(
          channel,
          epoch,
          channel,
          epoch,
          DEFAULT_MAX_NOTIFIED_ISSUES,
        );
      }
    }
  }
  deleteNotifiedIssue(channel: string, issueId: string, dbEpoch?: string | null): void {
    if (!this.closed) {
      this.s.deleteNotifiedIssue!.run(channel, this.resolveWorkspaceEpoch(dbEpoch), issueId);
    }
  }
  hasDeliveryKey(channel: string, deliveryKey: string, dbEpoch?: string | null): boolean {
    return (
      !this.closed &&
      Boolean(deliveryKey) &&
      this.s.hasDeliveryKey!.get(channel, this.resolveWorkspaceEpoch(dbEpoch), deliveryKey) !== undefined
    );
  }
  recordDeliveryKey(
    channel: string,
    deliveryKey: string,
    deliveredAt = Date.now(),
    maxEntries = DEFAULT_MAX_CONFIRMED_SEQS,
    dbEpoch?: string | null,
  ): void {
    if (this.closed || !deliveryKey) return;
    const epoch = this.resolveWorkspaceEpoch(dbEpoch);
    this.s.insertDeliveryKey!.run(channel, epoch, deliveryKey, deliveredAt);
    if (maxEntries > 0 && ++this.deliveryKeyWriteCount % PRUNE_INTERVAL_WRITES === 0) {
      this.s.pruneDeliveryKeys!.run(channel, epoch, channel, epoch, maxEntries);
    }
  }
  getMessageIssue(channel: string, messageId: string, dbEpoch?: string | null): string | null {
    const ch = channel.trim();
    const mid = messageId.trim();
    if (this.closed || !ch || !mid) return null;
    const row = this.s.getMessageIssue!.get(ch, this.resolveWorkspaceEpoch(dbEpoch), mid) as
      | { issue_id: string }
      | undefined;
    return row && typeof row.issue_id === 'string' && row.issue_id.trim() ? row.issue_id.trim() : null;
  }
  recordMessageIssue(
    channel: string,
    messageId: string,
    issueId: string,
    createdAt = Date.now(),
    maxEntries = DEFAULT_MAX_CONFIRMED_SEQS,
    dbEpoch?: string | null,
  ): void {
    const ch = channel.trim();
    const mid = messageId.trim();
    const rawIssue = issueId.trim();
    if (this.closed || !ch || !mid || !rawIssue) return;
    const epoch = this.resolveWorkspaceEpoch(dbEpoch);
    const normalizedIssueId = /^i\d+$/i.test(rawIssue) ? rawIssue.toUpperCase() : rawIssue;
    this.s.upsertMessageIssue!.run(ch, epoch, mid, normalizedIssueId, createdAt);
    if (maxEntries > 0) {
      const countKey = `${ch}\0${epoch}`;
      const nextCount = (this.messageIssueWriteCounts.get(countKey) ?? 0) + 1;
      this.messageIssueWriteCounts.set(countKey, nextCount);
      const pruneInterval = Math.min(PRUNE_INTERVAL_WRITES, Math.max(1, Math.floor(maxEntries)));
      if (nextCount === 1 || nextCount % pruneInterval === 0) {
        this.s.pruneMessageIssues!.run(ch, epoch, ch, epoch, Math.floor(maxEntries));
      }
    }
  }

  getPluginKv<T = unknown>(pluginId: string, key: string, now = Date.now()): T | null {
    if (this.closed || !pluginId || !key) return null;
    const row = this.s.getPluginKv!.get(pluginId, key) as { value: string; expires_at?: number | null } | undefined;
    if (!row) return null;
    if (row.expires_at !== null && row.expires_at !== undefined && now >= Number(row.expires_at)) {
      this.deletePluginKv(pluginId, key);
      return null;
    }
    try {
      const parsed = JSON.parse(row.value) as unknown;
      if (parsed && typeof parsed === 'object' && '__leafKvExp' in parsed && 'v' in parsed) {
        const env = parsed as { __leafKvExp: number; v: T };
        if (now >= env.__leafKvExp) { this.deletePluginKv(pluginId, key); return null; }
        return env.v;
      }
      return parsed as T;
    } catch { return row.value as unknown as T; }
  }
  setPluginKv(pluginId: string, key: string, value: unknown, ttlMs?: number, now = Date.now()): void {
    if (this.closed || !pluginId || !key) return;
    const v = value === undefined ? null : value;
    const expiresAt = ttlMs !== undefined ? now + Math.max(1, ttlMs) : null;
    const payload = expiresAt !== null ? JSON.stringify({ __leafKvExp: expiresAt, v }) : JSON.stringify(v);
    if (payload === undefined) { this.deletePluginKv(pluginId, key); return; }
    this.s.setPluginKv!.run(pluginId, key, payload, now, expiresAt);
    if (++this.pluginKvWriteCount % PRUNE_INTERVAL_WRITES === 0) {
      this.s.pruneExpiredPluginKv!.run(now);
    }
  }
  deletePluginKv(pluginId: string, key: string): void { if (!this.closed && pluginId && key) this.s.deletePluginKv!.run(pluginId, key); }
  listPluginKvKeysByPrefix(pluginId: string, keyPrefix: string, limit = 10_000): Array<{ key: string; updatedAt: number }> {
    if (this.closed || !pluginId || !keyPrefix) return [];
    const safeLimit = Math.max(1, Math.min(100_000, Math.floor(limit)));
    const rows = this.s.listPluginKvByPrefix!.all(
      pluginId,
      keyPrefix,
      nextPrefixBound(keyPrefix),
      safeLimit,
    ) as Array<{ key: string; updated_at: number }>;
    return rows.map((r) => ({ key: r.key, updatedAt: Number(r.updated_at ?? 0) }));
  }
  countPluginKvByPrefix(pluginId: string, keyPrefix: string): number {
    if (this.closed || !pluginId || !keyPrefix) return 0;
    const row = this.s.countPluginKvByPrefix!.get(
      pluginId,
      keyPrefix,
      nextPrefixBound(keyPrefix),
    ) as { cnt?: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  hasPluginEventDedup(pluginId: string, eventKey: string, now = Date.now()): boolean {
    return !this.closed && Boolean(pluginId) && Boolean(eventKey) && this.s.hasEventDedup!.get(pluginId, eventKey, now) !== undefined;
  }
  getPluginEventDedupState(pluginId: string, eventKeys: readonly string[], now = Date.now()): EventDedupState {
    if (this.closed || !pluginId) return { status: 'none' };
    let meta: { inboxSeq?: number; syncSeq?: number } | null = null;
    for (const key of eventKeys) {
      if (!key) continue;
      const row = this.s.getEventDedupState!.get(pluginId, key, now) as { committed: number; inbox_seq: number | null; sync_seq: number | null } | undefined;
      if (!row) continue;
      if (Number(row.committed) === 0) return { status: 'in_flight' };
      meta ??= {};
      if (meta.inboxSeq === undefined && row.inbox_seq !== null) meta.inboxSeq = Number(row.inbox_seq);
      if (meta.syncSeq === undefined && row.sync_seq !== null) meta.syncSeq = Number(row.sync_seq);
    }
    return meta ? { status: 'committed', ...meta } : { status: 'none' };
  }
  private maybePruneEventDedup(pluginId: string, now: number, maxEntries: number): void {
    if (++this.eventDedupWriteCount % PRUNE_INTERVAL_WRITES === 0) {
      this.s.pruneExpiredEventDedup!.run(pluginId, now);
      if (maxEntries > 0) this.s.pruneOverflowEventDedup!.run(pluginId, pluginId, maxEntries);
    }
  }
  reservePluginEventDedup(pluginId: string, eventKeys: readonly string[], now: number, ttlMs: number, maxEntries = 4096, reserveLeaseMs = DEFAULT_DEDUP_RESERVE_LEASE_MS): boolean {
    if (this.closed || !pluginId) return true;
    const keys = [...new Set(eventKeys.filter(Boolean))];
    if (keys.length === 0) return true;
    const expiresAt = now + Math.max(1, Math.min(ttlMs, reserveLeaseMs));
    const reserved = this.withImmediateTx(() => {
      for (const key of keys) this.s.deleteExpiredEventKey!.run(pluginId, key, now);
      const inserted: string[] = [];
      for (const key of keys) {
        if (Number(this.s.insertEventDedupIgnore!.run(pluginId, key, expiresAt).changes) === 0) {
          for (const prev of inserted) this.s.deleteEventDedup!.run(pluginId, prev);
          return false;
        }
        inserted.push(key);
      }
      return true;
    });
    if (reserved) this.maybePruneEventDedup(pluginId, now, maxEntries);
    return reserved;
  }
  commitPluginEventDedup(pluginId: string, eventKeys: readonly string[], now: number, ttlMs: number, maxEntries = 4096, meta?: { inboxSeq?: number; syncSeq?: number }): void {
    if (this.closed || !pluginId) return;
    const keys = [...new Set(eventKeys.filter(Boolean))];
    if (keys.length === 0) return;
    const expiresAt = now + Math.max(1, ttlMs);
    const run = (k: string) => this.s.upsertEventDedup!.run(pluginId, k, expiresAt, meta?.inboxSeq ?? null, meta?.syncSeq ?? null);
    if (keys.length === 1) run(keys[0]!);
    else this.withImmediateTx(() => { for (const k of keys) run(k); });
    this.maybePruneEventDedup(pluginId, now, maxEntries);
  }
  releasePluginEventDedup(pluginId: string, eventKeys: readonly string[]): void {
    if (this.closed || !pluginId) return;
    const keys = [...new Set(eventKeys.filter(Boolean))];
    if (keys.length === 0) return;
    if (keys.length === 1) { this.s.deleteEventDedup!.run(pluginId, keys[0]!); return; }
    this.withImmediateTx(() => { for (const k of keys) this.s.deleteEventDedup!.run(pluginId, k); });
  }
  migrateLegacyDedupTable(legacyTableName: string, pluginId: string, now = Date.now()): number {
    if (this.closed || !pluginId) return 0;
    if (!SAFE_SQL_IDENT_RE.test(legacyTableName)) throw new Error(`Invalid legacy dedup table name: ${legacyTableName}`);
    if (!this.s.hasTable!.get(legacyTableName)) return 0;
    const cols = this.db.prepare(`PRAGMA table_info("${legacyTableName}")`).all() as Array<{ name: string }>;
    const committedExpr = cols.some((c) => c.name === 'committed') ? 'COALESCE(committed, 1)' : '1';
    const res = this.db.prepare(
      `INSERT OR IGNORE INTO plugin_event_dedup (plugin_id, event_key, expires_at, inbox_seq, sync_seq, committed) SELECT ?, event_key, expires_at, inbox_seq, sync_seq, ${committedExpr} FROM "${legacyTableName}" WHERE expires_at > ?`,
    ).run(pluginId, now);
    return Number(res.changes);
  }
  createPluginStoreScope(pluginId: string): PluginStoreScope {
    const kv: PluginKvStore = {
      get: <T = unknown>(k: string, now?: number) => this.getPluginKv<T>(pluginId, k, now),
      set: (k: string, v: unknown, ttlMs?: number, now?: number) => this.setPluginKv(pluginId, k, v, ttlMs, now),
      delete: (k: string) => this.deletePluginKv(pluginId, k),
    };
    const dedup: PluginDedupStore = {
      hasEventDedup: (k, now) => this.hasPluginEventDedup(pluginId, k, now),
      getEventDedupState: (ks, now) => this.getPluginEventDedupState(pluginId, ks, now),
      reserveDedup: (ks, now, ttl, max, lease) => this.reservePluginEventDedup(pluginId, ks, now, ttl, max, lease),
      commitDedup: (ks, now, ttl, max, meta) => this.commitPluginEventDedup(pluginId, ks, now, ttl, max, meta),
      releaseDedup: (ks) => this.releasePluginEventDedup(pluginId, ks),
      migrateLegacyTable: (tbl, now) => this.migrateLegacyDedupTable(tbl, pluginId, now),
    };
    return { pluginId, kv, dedup, ...kv, ...dedup };
  }
  loadRevocationState(secretId: string, nowMs = Date.now()): PersistedRevocationState {
    if (this.closed || !secretId) return { entries: [], watermarks: {} };
    this.s.pruneExpiredRevokedTokens!.run(secretId, nowMs);
    const tokenRows = this.s.listRevokedTokens!.all(secretId, nowMs) as Array<{
      role: string;
      fingerprint: string;
      cap_binding: string;
      issued_at_ms: number;
      expires_at_ms: number;
    }>;
    const entries: PersistedRevokedSessionEntry[] = [];
    for (const r of tokenRows) {
      if (r.role !== 'owner' && r.role !== 'editor') continue;
      entries.push({
        role: r.role,
        fingerprint: r.fingerprint,
        capBinding: r.cap_binding,
        issuedAtMs: Number(r.issued_at_ms),
        expiresAtMs: Number(r.expires_at_ms),
      });
    }
    const wmRows = this.s.listRevocationWatermarks!.all(secretId) as Array<{
      role: string;
      revoked_before_ms: number;
    }>;
    const watermarks: Partial<Record<RevocableSessionRole, number>> = {};
    for (const r of wmRows) {
      if (r.role !== 'owner' && r.role !== 'editor') continue;
      const val = Number(r.revoked_before_ms);
      if (Number.isFinite(val) && val > 0) watermarks[r.role] = val;
    }
    return { entries, watermarks };
  }
  upsertRevokedSession(secretId: string, entry: PersistedRevokedSessionEntry): void {
    if (this.closed || !secretId) return;
    this.s.upsertRevokedToken!.run(
      secretId,
      entry.role,
      entry.fingerprint,
      entry.capBinding,
      entry.issuedAtMs,
      entry.expiresAtMs,
    );
  }
  evictRevokedSessions(
    secretId: string,
    role: RevocableSessionRole,
    fingerprints: readonly string[],
    revokedBeforeMs: number,
    nowMs = Date.now(),
  ): void {
    if (this.closed || !secretId) return;
    this.withImmediateTx(() => {
      for (const fp of fingerprints) {
        this.s.deleteRevokedToken!.run(secretId, role, fp);
      }
      if (Number.isFinite(revokedBeforeMs) && revokedBeforeMs > 0) {
        this.s.upsertRevocationWatermark!.run(secretId, role, revokedBeforeMs, nowMs);
      }
    });
  }
  pruneExpiredRevocations(secretId: string, nowMs: number, sessionMaxAgeMs: number): void {
    if (this.closed || !secretId) return;
    this.s.pruneExpiredRevokedTokens!.run(secretId, nowMs);
    this.s.pruneExpiredWatermarks!.run(secretId, nowMs - sessionMaxAgeMs);
  }
  private getWalFileBytes(): number {
    if (this.dbPath === ':memory:') return 0;
    try {
      return fs.statSync(`${this.dbPath}-wal`).size;
    } catch {
      return 0;
    }
  }
  private runWalTruncateNonBlocking(): WalCheckpointResult | null {
    if (!this.truncateCheckpointStmt) return null;
    try {
      this.db.exec('PRAGMA busy_timeout = 0;');
      const row = this.truncateCheckpointStmt.get() as { busy?: number; log?: number; checkpointed?: number } | undefined;
      const busy = Number(row?.busy ?? 0);
      const log = Number(row?.log ?? 0);
      const checkpointed = Number(row?.checkpointed ?? 0);
      return { busy, log, checkpointed, truncated: busy === 0 };
    } catch {
      return null;
    } finally {
      try {
        this.db.exec(`PRAGMA busy_timeout = ${DEFAULT_BUSY_TIMEOUT_MS};`);
      } catch {
        // Ignore errors while restoring busy_timeout on a closing/errored handle.
      }
    }
  }
  private runWalCheckpoint(mode: 'PASSIVE' | 'TRUNCATE', allowTruncateEscalation: boolean): WalCheckpointResult | null {
    if (this.dbPath === ':memory:' || !this.passiveCheckpointStmt || !this.truncateCheckpointStmt) return null;
    if (mode === 'TRUNCATE') return this.runWalTruncateNonBlocking();
    const row = this.passiveCheckpointStmt.get() as { busy?: number; log?: number; checkpointed?: number } | undefined;
    const busy = Number(row?.busy ?? 0);
    const log = Number(row?.log ?? 0);
    const checkpointed = Number(row?.checkpointed ?? 0);
    if (
      allowTruncateEscalation &&
      busy === 0 &&
      log >= 0 &&
      checkpointed === log &&
      this.walTruncateThresholdBytes > 0 &&
      this.getWalFileBytes() >= this.walTruncateThresholdBytes
    ) {
      const trunc = this.runWalTruncateNonBlocking();
      if (trunc && trunc.truncated) {
        return { busy: trunc.busy, log: Math.max(log, trunc.log), checkpointed: Math.max(checkpointed, trunc.checkpointed), truncated: true };
      }
    }
    return { busy, log, checkpointed, truncated: false };
  }
  checkpointWal(mode: 'PASSIVE' | 'TRUNCATE' = 'PASSIVE'): WalCheckpointResult | null {
    if (this.closed) return null;
    return this.runWalCheckpoint(mode, mode === 'PASSIVE');
  }
  isClosed(): boolean { return this.closed; }
  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.walCheckpointTimer) {
      clearInterval(this.walCheckpointTimer);
      this.walCheckpointTimer = null;
    }
    if (this.dbPath !== ':memory:') {
      try {
        const passive = this.runWalCheckpoint('PASSIVE', false);
        if (passive && passive.busy === 0 && passive.log >= 0 && passive.checkpointed === passive.log) {
          this.runWalCheckpoint('TRUNCATE', false);
        }
      } catch {
        // Best-effort checkpoint on shutdown; always close the SQLite handle.
      }
    }
    this.db.close();
  }
}

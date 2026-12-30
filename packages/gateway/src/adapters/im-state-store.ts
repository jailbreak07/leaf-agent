import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { assertRuntimeResource } from '../../../platform/src/index.ts';
import type {
  PersistedRevocationState,
  PersistedRevokedSessionEntry,
  RevocableSessionRole,
  SessionRevocationStore,
} from '../auth.ts';
import { ImStatePluginAndRevocationDelegate } from './im-state-store/plugin-and-revocation.ts';
import {
  ACTIVE_DB_EPOCH_KV_KEY,
  DEFAULT_BUSY_TIMEOUT_MS,
  DEFAULT_DEDUP_RESERVE_LEASE_MS,
  DEFAULT_IM_STATE_WAL_CHECKPOINT_INTERVAL_MS,
  DEFAULT_IM_STATE_WAL_TRUNCATE_THRESHOLD_BYTES,
  DEFAULT_MAX_CONFIRMED_SEQS,
  DEFAULT_MAX_NOTIFIED_ISSUES,
  INTERNAL_KV_PLUGIN_ID,
  PRUNE_INTERVAL_WRITES,
  initImStateSchema,
  normalizeDbEpoch,
  prepareImStateStatements,
  resolveImStateDbPath,
  withImmediateTx,
  type EventDedupState,
  type ImStateStatements,
  type ImStateStoreOptions,
  type PluginDedupStore,
  type PluginKvStore,
  type PluginStoreScope,
  type WalCheckpointResult,
} from './im-state-store/schema.ts';
import { ImStateWalManager } from './im-state-store/wal.ts';

export {
  DEFAULT_DEDUP_RESERVE_LEASE_MS,
  DEFAULT_IM_STATE_WAL_CHECKPOINT_INTERVAL_MS,
  DEFAULT_IM_STATE_WAL_TRUNCATE_THRESHOLD_BYTES,
  resolveImStateDbPath,
  type EventDedupState,
  type ImStateStoreOptions,
  type PluginDedupStore,
  type PluginKvStore,
  type PluginStoreScope,
  type WalCheckpointResult,
};

export class ImStateStore implements SessionRevocationStore {
  readonly dbPath: string;
  private readonly db: DatabaseSync;
  private closed = false;
  private activeDbEpoch = '';
  private hasPersistedEpoch = false;
  private outboundWriteCount = 0;
  private deliveryKeyWriteCount = 0;
  private notifiedIssueWriteCount = 0;
  private readonly messageIssueWriteCounts = new Map<string, number>();
  private readonly s: ImStateStatements;
  private readonly wal: ImStateWalManager;
  private readonly pluginAndRevocation: ImStatePluginAndRevocationDelegate;

  constructor(dbPath?: string | null, opts?: ImStateStoreOptions) {
    const trimmed = dbPath?.trim();
    this.dbPath = trimmed && trimmed !== ':memory:' ? path.resolve(trimmed) : ':memory:';
    assertRuntimeResource(this.dbPath, 'db', 'server');
    if (this.dbPath !== ':memory:') fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec(`PRAGMA busy_timeout = ${DEFAULT_BUSY_TIMEOUT_MS};`);
    if (this.dbPath !== ':memory:') this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
    this.wal = new ImStateWalManager(this.dbPath, this.db, opts);
    initImStateSchema(this.db);
    this.s = prepareImStateStatements(this.db);
    this.pluginAndRevocation = new ImStatePluginAndRevocationDelegate(this.db, this.s, () => this.closed);
    // Remove stale TTL rows on open as well as during periodic write-triggered pruning.
    this.s.pruneExpiredPluginKv.run(Date.now());
    const savedEpoch = this.getPluginKv<unknown>(INTERNAL_KV_PLUGIN_ID, ACTIVE_DB_EPOCH_KV_KEY);
    if (typeof savedEpoch === 'string' && savedEpoch.trim()) {
      this.activeDbEpoch = savedEpoch.trim();
      this.hasPersistedEpoch = true;
    }
    this.wal.startPeriodicCheckpoint(() => {
      this.checkpointWal('PASSIVE');
      this.s.pruneExpiredPluginKv.run(Date.now());
    }, opts);
  }

  private resolveWorkspaceEpoch(dbEpoch?: string | null): string {
    return dbEpoch === undefined ? this.activeDbEpoch : normalizeDbEpoch(dbEpoch);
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
    const next = normalizeDbEpoch(dbEpoch);
    const previousEpoch = this.activeDbEpoch;
    if (this.closed || !next) {
      return { changed: false, previousEpoch, activeEpoch: previousEpoch };
    }
    if (!this.hasPersistedEpoch) {
      const hasConflictingEpoch = this.s.hasConfirmedOtherNonEmptyEpoch.get(next) !== undefined;
      if (hasConflictingEpoch) {
        this.onWorkspaceEpochChange(next);
        return { changed: true, previousEpoch, activeEpoch: next };
      }
      withImmediateTx(this.db, () => {
        const adoptStmts = [
          "UPDATE OR IGNORE im_outbound_confirmed SET db_epoch = ? WHERE db_epoch = ''",
          "DELETE FROM im_outbound_confirmed WHERE db_epoch = ''",
          "UPDATE OR IGNORE im_sync_cursor SET db_epoch = ? WHERE db_epoch = ''",
          "DELETE FROM im_sync_cursor WHERE db_epoch = ''",
          "UPDATE OR IGNORE im_notified_issues SET db_epoch = ? WHERE db_epoch = ''",
          "DELETE FROM im_notified_issues WHERE db_epoch = ''",
          "UPDATE OR IGNORE im_delivery_keys SET db_epoch = ? WHERE db_epoch = ''",
          "DELETE FROM im_delivery_keys WHERE db_epoch = ''",
          "UPDATE OR IGNORE im_message_issue_map SET db_epoch = ? WHERE db_epoch = ''",
          "DELETE FROM im_message_issue_map WHERE db_epoch = ''",
        ];
        for (const sql of adoptStmts) {
          const stmt = this.db.prepare(sql);
          if (sql.includes('?')) stmt.run(next);
          else stmt.run();
        }
        this.activeDbEpoch = next;
        this.hasPersistedEpoch = true;
        this.setPluginKv(INTERNAL_KV_PLUGIN_ID, ACTIVE_DB_EPOCH_KV_KEY, next);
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
    const epoch = normalizeDbEpoch(activeDbEpoch);
    return withImmediateTx(this.db, () => {
      let cleared = 0;
      const runClear = (otherStmt: StatementSync, allStmt: StatementSync): void => {
        const res = epoch ? otherStmt.run(epoch) : allStmt.run();
        cleared += Number(res.changes);
      };
      runClear(this.s.clearConfirmedOtherEpochs, this.s.clearConfirmedAll);
      runClear(this.s.clearSyncCursorOtherEpochs, this.s.clearSyncCursorAll);
      runClear(this.s.clearNotifiedOtherEpochs, this.s.clearNotifiedAll);
      runClear(this.s.clearDeliveryKeysOtherEpochs, this.s.clearDeliveryKeysAll);
      runClear(this.s.clearMessageIssuesOtherEpochs, this.s.clearMessageIssuesAll);
      this.s.clearWorkspacePluginKv.run();
      this.activeDbEpoch = epoch;
      this.hasPersistedEpoch = Boolean(epoch);
      this.messageIssueWriteCounts.clear();
      if (epoch) {
        this.setPluginKv(INTERNAL_KV_PLUGIN_ID, ACTIVE_DB_EPOCH_KV_KEY, epoch);
      } else {
        this.deletePluginKv(INTERNAL_KV_PLUGIN_ID, ACTIVE_DB_EPOCH_KV_KEY);
      }
      return cleared;
    });
  }

  hasOutboundConfirmed(channel: string, seq: number, dbEpoch?: string | null): boolean {
    return !this.closed && this.s.hasConfirmed.get(channel, normalizeDbEpoch(dbEpoch), seq) !== undefined;
  }

  recordOutboundConfirmed(
    channel: string,
    seq: number,
    confirmedAt = Date.now(),
    maxEntries = DEFAULT_MAX_CONFIRMED_SEQS,
    dbEpoch?: string | null,
  ): void {
    if (this.closed) return;
    const epoch = normalizeDbEpoch(dbEpoch);
    this.s.insertConfirmed.run(channel, epoch, seq, confirmedAt);
    if (maxEntries > 0 && ++this.outboundWriteCount % PRUNE_INTERVAL_WRITES === 0) {
      this.s.pruneConfirmed.run(channel, epoch, channel, epoch, maxEntries);
    }
  }

  clearStaleOutboundConfirmed(activeDbEpoch?: string | null): number {
    if (this.closed) return 0;
    const epoch = normalizeDbEpoch(activeDbEpoch);
    const res = epoch ? this.s.clearConfirmedOtherEpochs.run(epoch) : this.s.clearConfirmedAll.run();
    return Number(res.changes);
  }

  getSyncCursor(channel: string, dbEpoch?: string | null): number | null {
    if (this.closed) return null;
    const row = this.s.getSyncCursor.get(channel, this.resolveWorkspaceEpoch(dbEpoch)) as { seq: number } | undefined;
    return row ? Number(row.seq) : null;
  }

  setSyncCursor(channel: string, seq: number, updatedAt = Date.now(), dbEpoch?: string | null): void {
    if (!this.closed) {
      this.s.setSyncCursor.run(channel, this.resolveWorkspaceEpoch(dbEpoch), seq, updatedAt);
    }
  }

  hasNotifiedIssue(channel: string, issueId: string, dbEpoch?: string | null): boolean {
    return (
      !this.closed &&
      this.s.hasNotifiedIssue.get(channel, this.resolveWorkspaceEpoch(dbEpoch), issueId) !== undefined
    );
  }

  addNotifiedIssue(channel: string, issueId: string, notifiedAt = Date.now(), dbEpoch?: string | null): void {
    if (!this.closed) {
      const epoch = this.resolveWorkspaceEpoch(dbEpoch);
      this.s.addNotifiedIssue.run(channel, epoch, issueId, notifiedAt);
      if (++this.notifiedIssueWriteCount % PRUNE_INTERVAL_WRITES === 0) {
        this.s.pruneNotifiedIssues.run(channel, epoch, channel, epoch, DEFAULT_MAX_NOTIFIED_ISSUES);
      }
    }
  }

  deleteNotifiedIssue(channel: string, issueId: string, dbEpoch?: string | null): void {
    if (!this.closed) {
      this.s.deleteNotifiedIssue.run(channel, this.resolveWorkspaceEpoch(dbEpoch), issueId);
    }
  }

  hasDeliveryKey(channel: string, deliveryKey: string, dbEpoch?: string | null): boolean {
    return (
      !this.closed &&
      Boolean(deliveryKey) &&
      this.s.hasDeliveryKey.get(channel, this.resolveWorkspaceEpoch(dbEpoch), deliveryKey) !== undefined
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
    this.s.insertDeliveryKey.run(channel, epoch, deliveryKey, deliveredAt);
    if (maxEntries > 0 && ++this.deliveryKeyWriteCount % PRUNE_INTERVAL_WRITES === 0) {
      this.s.pruneDeliveryKeys.run(channel, epoch, channel, epoch, maxEntries);
    }
  }

  getMessageIssue(channel: string, messageId: string, dbEpoch?: string | null): string | null {
    const ch = channel.trim();
    const mid = messageId.trim();
    if (this.closed || !ch || !mid) return null;
    const row = this.s.getMessageIssue.get(ch, this.resolveWorkspaceEpoch(dbEpoch), mid) as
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
    this.s.upsertMessageIssue.run(ch, epoch, mid, normalizedIssueId, createdAt);
    if (maxEntries > 0) {
      const countKey = `${ch}\0${epoch}`;
      const nextCount = (this.messageIssueWriteCounts.get(countKey) ?? 0) + 1;
      this.messageIssueWriteCounts.set(countKey, nextCount);
      const pruneInterval = Math.min(PRUNE_INTERVAL_WRITES, Math.max(1, Math.floor(maxEntries)));
      if (nextCount === 1 || nextCount % pruneInterval === 0) {
        this.s.pruneMessageIssues.run(ch, epoch, ch, epoch, Math.floor(maxEntries));
      }
    }
  }

  getPluginKv<T = unknown>(pluginId: string, key: string, now?: number): T | null {
    return this.pluginAndRevocation.getPluginKv<T>(pluginId, key, now);
  }
  setPluginKv(pluginId: string, key: string, value: unknown, ttlMs?: number, now?: number): void {
    this.pluginAndRevocation.setPluginKv(pluginId, key, value, ttlMs, now);
  }
  deletePluginKv(pluginId: string, key: string): void {
    this.pluginAndRevocation.deletePluginKv(pluginId, key);
  }
  listPluginKvKeysByPrefix(pluginId: string, keyPrefix: string, limit?: number): Array<{ key: string; updatedAt: number }> {
    return this.pluginAndRevocation.listPluginKvKeysByPrefix(pluginId, keyPrefix, limit);
  }
  countPluginKvByPrefix(pluginId: string, keyPrefix: string): number {
    return this.pluginAndRevocation.countPluginKvByPrefix(pluginId, keyPrefix);
  }
  hasPluginEventDedup(pluginId: string, eventKey: string, now?: number): boolean {
    return this.pluginAndRevocation.hasPluginEventDedup(pluginId, eventKey, now);
  }
  getPluginEventDedupState(pluginId: string, eventKeys: readonly string[], now?: number): EventDedupState {
    return this.pluginAndRevocation.getPluginEventDedupState(pluginId, eventKeys, now);
  }
  reservePluginEventDedup(
    pluginId: string,
    eventKeys: readonly string[],
    now: number,
    ttlMs: number,
    maxEntries?: number,
    reserveLeaseMs?: number,
  ): boolean {
    return this.pluginAndRevocation.reservePluginEventDedup(pluginId, eventKeys, now, ttlMs, maxEntries, reserveLeaseMs);
  }
  commitPluginEventDedup(
    pluginId: string,
    eventKeys: readonly string[],
    now: number,
    ttlMs: number,
    maxEntries?: number,
    meta?: { inboxSeq?: number; syncSeq?: number },
  ): void {
    this.pluginAndRevocation.commitPluginEventDedup(pluginId, eventKeys, now, ttlMs, maxEntries, meta);
  }
  releasePluginEventDedup(pluginId: string, eventKeys: readonly string[]): void {
    this.pluginAndRevocation.releasePluginEventDedup(pluginId, eventKeys);
  }
  migrateLegacyDedupTable(legacyTableName: string, pluginId: string, now?: number): number {
    return this.pluginAndRevocation.migrateLegacyDedupTable(legacyTableName, pluginId, now);
  }
  createPluginStoreScope(pluginId: string): PluginStoreScope {
    return this.pluginAndRevocation.createPluginStoreScope(pluginId);
  }
  loadRevocationState(secretId: string, nowMs?: number): PersistedRevocationState {
    return this.pluginAndRevocation.loadRevocationState(secretId, nowMs);
  }
  upsertRevokedSession(secretId: string, entry: PersistedRevokedSessionEntry): void {
    this.pluginAndRevocation.upsertRevokedSession(secretId, entry);
  }
  evictRevokedSessions(
    secretId: string,
    role: RevocableSessionRole,
    fingerprints: readonly string[],
    revokedBeforeMs: number,
    nowMs?: number,
  ): void {
    this.pluginAndRevocation.evictRevokedSessions(secretId, role, fingerprints, revokedBeforeMs, nowMs);
  }
  pruneExpiredRevocations(secretId: string, nowMs: number, sessionMaxAgeMs: number): void {
    this.pluginAndRevocation.pruneExpiredRevocations(secretId, nowMs, sessionMaxAgeMs);
  }
  checkpointWal(mode: 'PASSIVE' | 'TRUNCATE' = 'PASSIVE'): WalCheckpointResult | null {
    if (this.closed) return null;
    return this.wal.runWalCheckpoint(mode, mode === 'PASSIVE');
  }
  isClosed(): boolean {
    return this.closed;
  }
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.wal.stopAndShutdownCheckpoint();
    this.db.close();
  }
}

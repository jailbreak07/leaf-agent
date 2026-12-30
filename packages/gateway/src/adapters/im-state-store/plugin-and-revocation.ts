import type { DatabaseSync } from 'node:sqlite';
import type {
  PersistedRevocationState,
  PersistedRevokedSessionEntry,
  RevocableSessionRole,
} from '../../auth.ts';
import {
  DEFAULT_DEDUP_RESERVE_LEASE_MS,
  PRUNE_INTERVAL_WRITES,
  SAFE_SQL_IDENT_RE,
  nextPrefixBound,
  withImmediateTx,
  type EventDedupState,
  type ImStateStatements,
  type PluginDedupStore,
  type PluginKvStore,
  type PluginStoreScope,
} from './schema.ts';

export class ImStatePluginAndRevocationDelegate {
  private readonly db: DatabaseSync;
  private readonly s: ImStateStatements;
  private readonly isClosed: () => boolean;
  private pluginKvWriteCount = 0;
  private eventDedupWriteCount = 0;

  constructor(
    db: DatabaseSync,
    s: ImStateStatements,
    isClosed: () => boolean,
  ) {
    this.db = db;
    this.s = s;
    this.isClosed = isClosed;
  }

  getPluginKv<T = unknown>(pluginId: string, key: string, now = Date.now()): T | null {
    if (this.isClosed() || !pluginId || !key) return null;
    const row = this.s.getPluginKv.get(pluginId, key) as { value: string; expires_at?: number | null } | undefined;
    if (!row) return null;
    if (row.expires_at !== null && row.expires_at !== undefined && now >= Number(row.expires_at)) {
      this.deletePluginKv(pluginId, key);
      return null;
    }
    try {
      const parsed = JSON.parse(row.value) as unknown;
      if (parsed && typeof parsed === 'object' && '__leafKvExp' in parsed && 'v' in parsed) {
        const env = parsed as { __leafKvExp: number; v: T };
        if (now >= env.__leafKvExp) {
          this.deletePluginKv(pluginId, key);
          return null;
        }
        return env.v;
      }
      return parsed as T;
    } catch {
      return row.value as unknown as T;
    }
  }

  setPluginKv(pluginId: string, key: string, value: unknown, ttlMs?: number, now = Date.now()): void {
    if (this.isClosed() || !pluginId || !key) return;
    const v = value === undefined ? null : value;
    const expiresAt = ttlMs !== undefined ? now + Math.max(1, ttlMs) : null;
    const payload = expiresAt !== null ? JSON.stringify({ __leafKvExp: expiresAt, v }) : JSON.stringify(v);
    if (payload === undefined) {
      this.deletePluginKv(pluginId, key);
      return;
    }
    this.s.setPluginKv.run(pluginId, key, payload, now, expiresAt);
    if (++this.pluginKvWriteCount % PRUNE_INTERVAL_WRITES === 0) {
      this.s.pruneExpiredPluginKv.run(now);
    }
  }

  deletePluginKv(pluginId: string, key: string): void {
    if (!this.isClosed() && pluginId && key) this.s.deletePluginKv.run(pluginId, key);
  }

  listPluginKvKeysByPrefix(pluginId: string, keyPrefix: string, limit = 10_000): Array<{ key: string; updatedAt: number }> {
    if (this.isClosed() || !pluginId || !keyPrefix) return [];
    const safeLimit = Math.max(1, Math.min(100_000, Math.floor(limit)));
    const rows = this.s.listPluginKvByPrefix.all(
      pluginId,
      keyPrefix,
      nextPrefixBound(keyPrefix),
      safeLimit,
    ) as Array<{ key: string; updated_at: number }>;
    return rows.map((r) => ({ key: r.key, updatedAt: Number(r.updated_at ?? 0) }));
  }

  countPluginKvByPrefix(pluginId: string, keyPrefix: string): number {
    if (this.isClosed() || !pluginId || !keyPrefix) return 0;
    const row = this.s.countPluginKvByPrefix.get(
      pluginId,
      keyPrefix,
      nextPrefixBound(keyPrefix),
    ) as { cnt?: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  hasPluginEventDedup(pluginId: string, eventKey: string, now = Date.now()): boolean {
    return !this.isClosed() && Boolean(pluginId) && Boolean(eventKey) && this.s.hasEventDedup.get(pluginId, eventKey, now) !== undefined;
  }

  getPluginEventDedupState(pluginId: string, eventKeys: readonly string[], now = Date.now()): EventDedupState {
    if (this.isClosed() || !pluginId) return { status: 'none' };
    let meta: { inboxSeq?: number; syncSeq?: number } | null = null;
    for (const key of eventKeys) {
      if (!key) continue;
      const row = this.s.getEventDedupState.get(pluginId, key, now) as
        | { committed: number; inbox_seq: number | null; sync_seq: number | null }
        | undefined;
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
      this.s.pruneExpiredEventDedup.run(pluginId, now);
      if (maxEntries > 0) this.s.pruneOverflowEventDedup.run(pluginId, pluginId, maxEntries);
    }
  }

  reservePluginEventDedup(
    pluginId: string,
    eventKeys: readonly string[],
    now: number,
    ttlMs: number,
    maxEntries = 4096,
    reserveLeaseMs = DEFAULT_DEDUP_RESERVE_LEASE_MS,
  ): boolean {
    if (this.isClosed() || !pluginId) return true;
    const keys = [...new Set(eventKeys.filter(Boolean))];
    if (keys.length === 0) return true;
    const expiresAt = now + Math.max(1, Math.min(ttlMs, reserveLeaseMs));
    const reserved = withImmediateTx(this.db, () => {
      for (const key of keys) this.s.deleteExpiredEventKey.run(pluginId, key, now);
      const inserted: string[] = [];
      for (const key of keys) {
        if (Number(this.s.insertEventDedupIgnore.run(pluginId, key, expiresAt).changes) === 0) {
          for (const prev of inserted) this.s.deleteEventDedup.run(pluginId, prev);
          return false;
        }
        inserted.push(key);
      }
      return true;
    });
    if (reserved) this.maybePruneEventDedup(pluginId, now, maxEntries);
    return reserved;
  }

  commitPluginEventDedup(
    pluginId: string,
    eventKeys: readonly string[],
    now: number,
    ttlMs: number,
    maxEntries = 4096,
    meta?: { inboxSeq?: number; syncSeq?: number },
  ): void {
    if (this.isClosed() || !pluginId) return;
    const keys = [...new Set(eventKeys.filter(Boolean))];
    if (keys.length === 0) return;
    const expiresAt = now + Math.max(1, ttlMs);
    const run = (k: string) => this.s.upsertEventDedup.run(pluginId, k, expiresAt, meta?.inboxSeq ?? null, meta?.syncSeq ?? null);
    if (keys.length === 1) run(keys[0]!);
    else withImmediateTx(this.db, () => { for (const k of keys) run(k); });
    this.maybePruneEventDedup(pluginId, now, maxEntries);
  }

  releasePluginEventDedup(pluginId: string, eventKeys: readonly string[]): void {
    if (this.isClosed() || !pluginId) return;
    const keys = [...new Set(eventKeys.filter(Boolean))];
    if (keys.length === 0) return;
    if (keys.length === 1) {
      this.s.deleteEventDedup.run(pluginId, keys[0]!);
      return;
    }
    withImmediateTx(this.db, () => { for (const k of keys) this.s.deleteEventDedup.run(pluginId, k); });
  }

  migrateLegacyDedupTable(legacyTableName: string, pluginId: string, now = Date.now()): number {
    if (this.isClosed() || !pluginId) return 0;
    if (!SAFE_SQL_IDENT_RE.test(legacyTableName)) throw new Error(`Invalid legacy dedup table name: ${legacyTableName}`);
    if (!this.s.hasTable.get(legacyTableName)) return 0;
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
    if (this.isClosed() || !secretId) return { entries: [], watermarks: {} };
    this.s.pruneExpiredRevokedTokens.run(secretId, nowMs);
    const tokenRows = this.s.listRevokedTokens.all(secretId, nowMs) as Array<{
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
    const wmRows = this.s.listRevocationWatermarks.all(secretId) as Array<{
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
    if (this.isClosed() || !secretId) return;
    this.s.upsertRevokedToken.run(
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
    if (this.isClosed() || !secretId) return;
    withImmediateTx(this.db, () => {
      for (const fp of fingerprints) {
        this.s.deleteRevokedToken.run(secretId, role, fp);
      }
      if (Number.isFinite(revokedBeforeMs) && revokedBeforeMs > 0) {
        this.s.upsertRevocationWatermark.run(secretId, role, revokedBeforeMs, nowMs);
      }
    });
  }

  pruneExpiredRevocations(secretId: string, nowMs: number, sessionMaxAgeMs: number): void {
    if (this.isClosed() || !secretId) return;
    this.s.pruneExpiredRevokedTokens.run(secretId, nowMs);
    this.s.pruneExpiredWatermarks.run(secretId, nowMs - sessionMaxAgeMs);
  }
}

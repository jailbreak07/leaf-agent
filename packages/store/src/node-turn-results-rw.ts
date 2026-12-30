import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { assertRuntimeResource } from '../../platform/src/index.ts';

export const DEFAULT_NODE_TURN_RESULTS_BUSY_TIMEOUT_MS = 5_000;
export const DEFAULT_NODE_TURN_WAL_CHECKPOINT_INTERVAL_MS = 60_000;
export const DEFAULT_NODE_TURN_WAL_TRUNCATE_THRESHOLD_BYTES = 4 * 1024 * 1024;

export type NodeTurnWalCheckpointMode = 'PASSIVE' | 'TRUNCATE';

export interface NodeTurnWalCheckpointResult {
  readonly busy: number;
  readonly log: number;
  readonly checkpointed: number;
  readonly truncated: boolean;
}

export interface NodeTurnKvKeyRow {
  readonly key: string;
  readonly updatedAt: number;
}

export interface NodeTurnResultsRwStoreOptions {
  /** SQLite busy_timeout in milliseconds (default 5_000). */
  readonly busyTimeoutMs?: number;
  /**
   * Escalate to non-blocking TRUNCATE when `.db-wal` >= threshold bytes and
   * PASSIVE checkpointed all frames (default 4 MiB; 0 disables).
   */
  readonly walTruncateThresholdBytes?: number;
}

export interface NodeTurnResultsRwStore {
  readonly dbPath: string;
  isClosed(): boolean;
  getKvRaw(key: string): string | null;
  getKvJson<T = unknown>(key: string): T | null;
  setKvRaw(key: string, value: string, updatedAt: number): void;
  setKvJson(key: string, value: unknown, updatedAt: number): void;
  deleteKv(key: string): void;
  listKeysByPrefix(prefix: string, limit?: number): NodeTurnKvKeyRow[];
  deleteKeysByPrefix(prefix: string): number;
  withImmediateTx<T>(fn: () => T): T;
  checkpointWal(mode?: NodeTurnWalCheckpointMode): NodeTurnWalCheckpointResult | null;
  close(): void;
}

function nextPrefixBound(prefix: string): string {
  const last = prefix.charCodeAt(prefix.length - 1);
  return prefix.slice(0, -1) + String.fromCharCode(last + 1);
}

export function resolveNodeTurnResultsDbPath(stateDbPath?: string | null): string {
  const trimmed = stateDbPath?.trim();
  return !trimmed || trimmed === ':memory:'
    ? ':memory:'
    : path.join(path.dirname(path.resolve(trimmed)), 'node-turn-results.db');
}

class SqliteNodeTurnResultsRwStore implements NodeTurnResultsRwStore {
  readonly dbPath: string;

  private readonly db: DatabaseSync;
  private readonly busyTimeoutMs: number;
  private readonly walTruncateThresholdBytes: number;
  private readonly passiveCheckpointStmt: StatementSync | null;
  private readonly truncateCheckpointStmt: StatementSync | null;
  private readonly s: {
    getKv: StatementSync;
    setKv: StatementSync;
    deleteKv: StatementSync;
    listByPrefix: StatementSync;
    deleteByPrefix: StatementSync;
  };
  private closed = false;

  constructor(dbPath?: string | null, opts: NodeTurnResultsRwStoreOptions = {}) {
    const trimmed = dbPath?.trim();
    this.dbPath = trimmed && trimmed !== ':memory:' ? path.resolve(trimmed) : ':memory:';
    assertRuntimeResource(this.dbPath, 'db', 'server');

    const rawBusyTimeout = opts.busyTimeoutMs;
    this.busyTimeoutMs =
      typeof rawBusyTimeout === 'number' && Number.isFinite(rawBusyTimeout) && rawBusyTimeout >= 0
        ? Math.floor(rawBusyTimeout)
        : DEFAULT_NODE_TURN_RESULTS_BUSY_TIMEOUT_MS;

    const rawTruncateThreshold = opts.walTruncateThresholdBytes;
    this.walTruncateThresholdBytes =
      typeof rawTruncateThreshold === 'number' && Number.isFinite(rawTruncateThreshold) && rawTruncateThreshold >= 0
        ? Math.floor(rawTruncateThreshold)
        : DEFAULT_NODE_TURN_WAL_TRUNCATE_THRESHOLD_BYTES;

    if (this.dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    }

    const db = new DatabaseSync(this.dbPath);
    try {
      db.exec(`PRAGMA busy_timeout = ${this.busyTimeoutMs};`);
      if (this.dbPath !== ':memory:') {
        db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
      }

      db.exec(`
        CREATE TABLE IF NOT EXISTS node_turn_kv (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_node_turn_kv_recent ON node_turn_kv (updated_at DESC, key ASC);
      `);

      this.passiveCheckpointStmt =
        this.dbPath !== ':memory:' ? db.prepare('PRAGMA wal_checkpoint(PASSIVE)') : null;
      this.truncateCheckpointStmt =
        this.dbPath !== ':memory:' ? db.prepare('PRAGMA wal_checkpoint(TRUNCATE)') : null;

      this.s = {
        getKv: db.prepare('SELECT value FROM node_turn_kv WHERE key = ?'),
        setKv: db.prepare(
          'INSERT INTO node_turn_kv (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
        ),
        deleteKv: db.prepare('DELETE FROM node_turn_kv WHERE key = ?'),
        listByPrefix: db.prepare(
          'SELECT key, updated_at FROM node_turn_kv WHERE key >= ? AND key < ? ORDER BY updated_at DESC, key ASC LIMIT ?',
        ),
        deleteByPrefix: db.prepare('DELETE FROM node_turn_kv WHERE key >= ? AND key < ?'),
      };
    } catch (err) {
      try {
        db.close();
      } catch {
        // Best-effort close on failed initialization.
      }
      throw err;
    }
    this.db = db;
  }

  isClosed(): boolean {
    return this.closed;
  }

  getKvRaw(key: string): string | null {
    if (this.closed) return null;
    const row = this.s.getKv.get(key) as { value?: string } | undefined;
    return row && typeof row.value === 'string' ? row.value : null;
  }

  getKvJson<T = unknown>(key: string): T | null {
    const raw = this.getKvRaw(key);
    if (raw === null) return null;
    try {
      return JSON.parse(raw) as T;
    } catch {
      return null;
    }
  }

  setKvRaw(key: string, value: string, updatedAt: number): void {
    if (this.closed) return;
    this.s.setKv.run(key, value, updatedAt);
  }

  setKvJson(key: string, value: unknown, updatedAt: number): void {
    if (this.closed) return;
    this.s.setKv.run(key, JSON.stringify(value), updatedAt);
  }

  deleteKv(key: string): void {
    if (this.closed) return;
    this.s.deleteKv.run(key);
  }

  listKeysByPrefix(prefix: string, limit = 10_000): NodeTurnKvKeyRow[] {
    if (this.closed || !prefix) return [];
    const safeLimit = Math.max(1, Math.min(200_000, Math.floor(limit)));
    const rows = this.s.listByPrefix.all(prefix, nextPrefixBound(prefix), safeLimit) as Array<{
      key: string;
      updated_at: number;
    }>;
    return rows.map((r) => ({ key: String(r.key), updatedAt: Number(r.updated_at ?? 0) }));
  }

  deleteKeysByPrefix(prefix: string): number {
    if (this.closed || !prefix) return 0;
    const info = this.s.deleteByPrefix.run(prefix, nextPrefixBound(prefix));
    return Number(info.changes ?? 0);
  }

  withImmediateTx<T>(fn: () => T): T {
    if (this.closed) {
      throw new Error('node_turn_results_db_closed');
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const res = fn();
      this.db.exec('COMMIT');
      return res;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // Ignore rollback failure.
      }
      throw err;
    }
  }

  private runWalTruncateNonBlocking(): NodeTurnWalCheckpointResult | null {
    if (!this.truncateCheckpointStmt) return null;
    try {
      this.db.exec('PRAGMA busy_timeout = 0;');
      const row = this.truncateCheckpointStmt.get() as
        | { busy?: number; log?: number; checkpointed?: number }
        | undefined;
      const busy = Number(row?.busy ?? 0);
      const log = Number(row?.log ?? 0);
      const checkpointed = Number(row?.checkpointed ?? 0);
      return {
        busy,
        log,
        checkpointed,
        truncated: busy === 0,
      };
    } finally {
      try {
        this.db.exec(`PRAGMA busy_timeout = ${this.busyTimeoutMs};`);
      } catch {
        // Ignore errors while restoring busy_timeout on a closing/errored handle.
      }
    }
  }

  checkpointWal(mode: NodeTurnWalCheckpointMode = 'PASSIVE'): NodeTurnWalCheckpointResult | null {
    if (this.closed || this.dbPath === ':memory:') return null;
    if (mode === 'TRUNCATE') {
      return this.runWalTruncateNonBlocking();
    }
    if (!this.passiveCheckpointStmt) return null;
    const row = this.passiveCheckpointStmt.get() as
      | { busy?: number; log?: number; checkpointed?: number }
      | undefined;
    const result: NodeTurnWalCheckpointResult = {
      busy: Number(row?.busy ?? 0),
      log: Number(row?.log ?? 0),
      checkpointed: Number(row?.checkpointed ?? 0),
      truncated: false,
    };
    if (
      this.walTruncateThresholdBytes > 0 &&
      result.busy === 0 &&
      result.log > 0 &&
      result.checkpointed >= result.log &&
      this.truncateCheckpointStmt
    ) {
      let walSize = 0;
      try {
        walSize = fs.statSync(`${this.dbPath}-wal`).size;
      } catch {
        walSize = 0;
      }
      if (walSize >= this.walTruncateThresholdBytes) {
        const trunc = this.runWalTruncateNonBlocking();
        if (trunc) {
          return trunc;
        }
      }
    }
    return result;
  }

  close(): void {
    if (this.closed) return;
    try {
      this.checkpointWal('PASSIVE');
    } catch {
      // Best-effort checkpoint on shutdown.
    }
    this.closed = true;
    this.db.close();
  }
}

export function openNodeTurnResultsRwStore(
  dbPath?: string | null,
  opts?: NodeTurnResultsRwStoreOptions,
): NodeTurnResultsRwStore {
  return new SqliteNodeTurnResultsRwStore(dbPath, opts);
}

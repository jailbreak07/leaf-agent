import { existsSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { assertRuntimeResource } from '../../platform/src/test-guard.ts';
export { EMPTY_OBJ, parseJsonObject, safeParseJson, SQL_TRIM_CHARS } from './json.ts';

export interface OpenReadOnlyDbOptions {
  busyTimeoutMs?: number;
  cacheSizeKb?: number;
}

/**
 * Opens a strict read-only SQLite handle (`{ readOnly: true }`, `PRAGMA query_only = ON`).
 * Enforces test-mode prod DB protection via `assertRuntimeResource`.
 */
export function openReadOnlyDb(
  dbPath: string,
  opts: OpenReadOnlyDbOptions = {},
): DatabaseSync {
  assertRuntimeResource(dbPath, 'db', 'client');
  const busyTimeoutMs = opts.busyTimeoutMs ?? 5000;
  const cacheSizeKb = opts.cacheSizeKb ?? 8192;
  const db = new DatabaseSync(dbPath, { readOnly: true, timeout: busyTimeoutMs });
  db.exec(`
    PRAGMA query_only = ON;
    PRAGMA busy_timeout = ${busyTimeoutMs};
    PRAGMA temp_store = MEMORY;
    ${cacheSizeKb > 0 ? `PRAGMA cache_size = -${cacheSizeKb};` : ''}
  `);
  return db;
}

/**
 * Opens a read-only SQLite handle, runs `fn`, and always closes the handle.
 */
export function withReadOnlyDb<T>(
  dbPath: string,
  fn: (db: DatabaseSync) => T,
  opts?: OpenReadOnlyDbOptions,
): T {
  const db = openReadOnlyDb(dbPath, opts);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

const SAFE_IDENT_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const MAX_CACHED_SCHEMA_ENTRIES_PER_DB = 256;
const MAX_CACHED_SCOPED_STMTS_PER_DB = 128;

interface DbSchemaCacheEntry {
  schemaVersionStmt: StatementSync | null;
  schemaRefreshStmt: StatementSync | null;
  hasTableStmt: StatementSync | null;
  schemaVersion: number | null;
  pinnedDepth: number;
  pinnedSchemaVersion: number | null;
  readonly stmts: Map<string, StatementSync>;
  readonly tables: Map<string, boolean>;
  readonly columns: Map<string, ReadonlySet<string>>;
  readonly indexes: Map<string, ReadonlySet<string>>;
}

const dbSchemaCache = new WeakMap<DatabaseSync, DbSchemaCacheEntry>();

function getOrCreateSchemaCache(db: DatabaseSync): DbSchemaCacheEntry {
  let entry = dbSchemaCache.get(db);
  if (!entry) {
    entry = {
      schemaVersionStmt: null,
      schemaRefreshStmt: null,
      hasTableStmt: null,
      schemaVersion: null,
      pinnedDepth: 0,
      pinnedSchemaVersion: null,
      stmts: new Map(),
      tables: new Map(),
      columns: new Map(),
      indexes: new Map(),
    };
    dbSchemaCache.set(db, entry);
  }
  return entry;
}

function clearSchemaCache(entry: DbSchemaCacheEntry): void {
  entry.stmts.clear();
  entry.tables.clear();
  entry.columns.clear();
  entry.indexes.clear();
  entry.schemaVersion = null;
}

function setBoundedMapEntry<K, V>(map: Map<K, V>, key: K, value: V, maxSize: number): void {
  if (map.size >= maxSize && !map.has(key)) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

function syncDbSchema(db: DatabaseSync, entry: DbSchemaCacheEntry): number | null {
  if (entry.pinnedDepth > 0 && entry.pinnedSchemaVersion !== null) {
    return entry.pinnedSchemaVersion;
  }

  // Lazily prepare schema probes so transient SQLITE_BUSY locks on first call
  // never permanently disable PRAGMA schema_version invalidation.
  if (!entry.schemaVersionStmt) {
    entry.schemaVersionStmt = tryPrepareStatement(db, `PRAGMA schema_version`);
  }

  let currentSchemaVersion: number | null = null;
  if (entry.schemaVersionStmt) {
    try {
      const row = entry.schemaVersionStmt.get() as { schema_version?: number } | undefined;
      const version = Number(row?.schema_version);
      if (Number.isFinite(version)) currentSchemaVersion = version;
    } catch {
      currentSchemaVersion = null;
    }
  }

  if (currentSchemaVersion === null) {
    // Cannot verify schema state (e.g., transient SQLITE_BUSY or closed handle):
    // evict cached statements and metadata and fall back to an uncached direct prepare.
    clearSchemaCache(entry);
    return null;
  }

  if (entry.schemaVersion !== currentSchemaVersion) {
    clearSchemaCache(entry);
    if (!entry.schemaRefreshStmt) {
      entry.schemaRefreshStmt = tryPrepareStatement(db, `SELECT 1 FROM sqlite_master LIMIT 1`);
    }
    // Sync SQLite's connection-level in-memory schema cache both on initial entry population
    // (`entry.schemaVersion === null`) and on subsequent `PRAGMA schema_version` changes;
    // otherwise a pre-warmed RO handle compiles `sqlite3_prepare_v2` against a stale schema
    // after an external `DROP TABLE`.
    if (entry.schemaRefreshStmt) {
      try {
        entry.schemaRefreshStmt.get();
        const postRow = entry.schemaVersionStmt?.get() as { schema_version?: number } | undefined;
        const postVersion = Number(postRow?.schema_version);
        entry.schemaVersion = Number.isFinite(postVersion) ? postVersion : currentSchemaVersion;
      } catch {
        entry.schemaVersion = null;
        return null;
      }
    } else {
      return null;
    }
  }

  if (entry.pinnedDepth > 0 && entry.schemaVersion !== null) {
    entry.pinnedSchemaVersion = entry.schemaVersion;
  }
  return entry.schemaVersion;
}

/**
 * Returns the connection's validated `PRAGMA schema_version`, reusing the pinned
 * version inside `withPinnedDbSchema` with zero extra SQL queries.
 */
export function getDbSchemaVersion(db: DatabaseSync): number | null {
  return syncDbSchema(db, getOrCreateSchemaCache(db));
}

/**
 * Pins the schema-version check for a single synchronous read operation on `db`.
 * Within `fn`, at most one `PRAGMA schema_version` probe runs lazily on the first
 * schema-dependent lookup (`getCachedPreparedStatement`, `hasTable`, `getTableColumns`,
 * `hasTableColumn`, `getTableIndexes`, `getDbSchemaVersion`); subsequent lookups in the
 * same scope reuse the validated cache with zero `PRAGMA` or `sqlite_master` round-trips.
 */
export function withPinnedDbSchema<T>(db: DatabaseSync, fn: () => T): T {
  const entry = getOrCreateSchemaCache(db);
  entry.pinnedDepth += 1;
  try {
    return fn();
  } finally {
    entry.pinnedDepth -= 1;
    if (entry.pinnedDepth === 0) {
      entry.pinnedSchemaVersion = null;
    }
  }
}

export function hasTable(db: DatabaseSync, tableName: string): boolean {
  const entry = getOrCreateSchemaCache(db);
  const sv = syncDbSchema(db, entry);
  if (sv !== null) {
    const cached = entry.tables.get(tableName);
    if (cached !== undefined) return cached;
    if (!entry.hasTableStmt) {
      entry.hasTableStmt = tryPrepareStatement(
        db,
        `SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1`,
      );
    }
    if (entry.hasTableStmt) {
      const exists = Boolean(entry.hasTableStmt.get(tableName));
      setBoundedMapEntry(entry.tables, tableName, exists, MAX_CACHED_SCHEMA_ENTRIES_PER_DB);
      return exists;
    }
  }
  return Boolean(
    db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1`).get(tableName),
  );
}

function getCachedTableColumns(db: DatabaseSync, tableName: string): ReadonlySet<string> {
  if (!SAFE_IDENT_RE.test(tableName)) {
    throw new Error(`Invalid SQLite table name: ${JSON.stringify(tableName)}`);
  }
  const entry = getOrCreateSchemaCache(db);
  const sv = syncDbSchema(db, entry);
  if (sv !== null) {
    const cached = entry.columns.get(tableName);
    if (cached !== undefined) return cached;
    const rows = db.prepare(`PRAGMA table_info(${tableName})`).all() as Array<{ name: string }>;
    const cols = new Set(rows.map((c) => c.name));
    setBoundedMapEntry(entry.columns, tableName, cols, MAX_CACHED_SCHEMA_ENTRIES_PER_DB);
    return cols;
  }
  const rows = db.prepare(`PRAGMA table_info(${tableName})`).all() as Array<{ name: string }>;
  return new Set(rows.map((c) => c.name));
}

export function getTableColumns(db: DatabaseSync, tableName: string): Set<string> {
  return new Set(getCachedTableColumns(db, tableName));
}

export function hasTableColumn(db: DatabaseSync, tableName: string, colName: string): boolean {
  return getCachedTableColumns(db, tableName).has(colName);
}

export function getTableIndexes(db: DatabaseSync, tableName: string): Set<string> {
  if (!SAFE_IDENT_RE.test(tableName)) {
    throw new Error(`Invalid SQLite table name: ${JSON.stringify(tableName)}`);
  }
  const entry = getOrCreateSchemaCache(db);
  const sv = syncDbSchema(db, entry);
  if (sv !== null) {
    const cached = entry.indexes.get(tableName);
    if (cached !== undefined) return new Set(cached);
    const rows = db.prepare(`PRAGMA index_list(${tableName})`).all() as Array<{ name: string }>;
    const indexes = new Set(rows.map((r) => r.name));
    setBoundedMapEntry(entry.indexes, tableName, indexes, MAX_CACHED_SCHEMA_ENTRIES_PER_DB);
    return new Set(indexes);
  }
  const rows = db.prepare(`PRAGMA index_list(${tableName})`).all() as Array<{ name: string }>;
  return new Set(rows.map((r) => r.name));
}

export function sqlPlaceholders(count: number): string {
  return count <= 0 ? '' : Array<string>(count).fill('?').join(', ');
}

export function forEachChunk<T>(
  items: readonly T[],
  chunkSize: number,
  fn: (chunk: T[]) => void,
): void {
  for (let i = 0; i < items.length; i += chunkSize) {
    fn(items.slice(i, i + chunkSize));
  }
}

// INDEXED BY is mandatory in SQLite. Before kernel migration an older index
// can have the right name but a WHERE clause the current query cannot imply.
// Retry only these static index hints, leaving predicates and bindings intact.
export function prepareInboxQuery(db: DatabaseSync, sql: string): StatementSync {
  try {
    return db.prepare(sql);
  } catch (error) {
    if (
      !(error instanceof Error) ||
      (error.message !== 'no query solution' &&
        !error.message.startsWith('no such index: idx_inbox_') &&
        !error.message.startsWith('no such index: idx_messages_'))
    ) {
      throw error;
    }
    const unhinted = sql.replace(/ INDEXED BY idx_(?:inbox|messages)_\w+/g, '');
    if (unhinted === sql) throw error;
    return db.prepare(unhinted);
  }
}

export function tryPrepareStatement(db: DatabaseSync, sql: string): StatementSync | null {
  try {
    return db.prepare(sql);
  } catch {
    return null;
  }
}

export function getCachedPreparedStatement(db: DatabaseSync, sql: string): StatementSync | null {
  const entry = getOrCreateSchemaCache(db);
  const schemaSynced = syncDbSchema(db, entry) !== null;

  if (schemaSynced) {
    const cached = entry.stmts.get(sql);
    if (cached) {
      return cached;
    }
  }

  const stmt = tryPrepareStatement(db, sql);
  if (!stmt) {
    // Never cache `null` for missing/pre-migration tables so long-lived RO/RW handles
    // seamlessly pick up newly created tables after DDL/migrations without reopen.
    return null;
  }
  if (schemaSynced) {
    setBoundedMapEntry(entry.stmts, sql, stmt, MAX_CACHED_SCOPED_STMTS_PER_DB);
  }
  return stmt;
}

export interface DbVersionSnapshot {
  readonly dataVersion: number;
  readonly schemaVersion: number;
  readonly totalChanges: number;
}

interface DbVersionProbe {
  dv: StatementSync | null;
  sv: StatementSync | null;
  tc: StatementSync | null;
}

const versionProbeByDb = new WeakMap<DatabaseSync, DbVersionProbe>();

export function readDbVersionSnapshot(db: DatabaseSync): DbVersionSnapshot | null {
  let probe = versionProbeByDb.get(db);
  if (!probe) {
    probe = { dv: null, sv: null, tc: null };
    versionProbeByDb.set(db, probe);
  }
  if (!probe.dv) probe.dv = tryPrepareStatement(db, `PRAGMA data_version`);
  if (!probe.sv) probe.sv = tryPrepareStatement(db, `PRAGMA schema_version`);
  if (!probe.tc) probe.tc = tryPrepareStatement(db, `SELECT total_changes() AS tc`);
  if (!probe.dv || !probe.sv || !probe.tc) return null;
  try {
    const dataVersion = Number((probe.dv.get() as { data_version?: number } | undefined)?.data_version);
    const schemaVersion = Number((probe.sv.get() as { schema_version?: number } | undefined)?.schema_version);
    const totalChanges = Number((probe.tc.get() as { tc?: number } | undefined)?.tc);
    if (!Number.isFinite(dataVersion) || !Number.isFinite(schemaVersion) || !Number.isFinite(totalChanges)) {
      return null;
    }
    return { dataVersion, schemaVersion, totalChanges };
  } catch {
    return null;
  }
}

const dbFilePathByDb = new WeakMap<DatabaseSync, string | null>();

/**
 * Resolves the on-disk file path of the `main` SQLite database attached to `db` (cached per handle).
 * Returns `null` for `:memory:` or non-file handles.
 */
export function resolveSqliteDbFilePath(db: DatabaseSync): string | null {
  if (dbFilePathByDb.has(db)) {
    return dbFilePathByDb.get(db) ?? null;
  }
  let resolved: string | null = null;
  try {
    const rows = db.prepare('PRAGMA database_list').all() as Array<{ name?: string; file?: string }>;
    const main = rows.find((r) => r?.name === 'main');
    const rawFile = typeof main?.file === 'string' ? main.file.trim() : '';
    if (rawFile && rawFile !== ':memory:' && !rawFile.startsWith('file::memory:')) {
      if (rawFile.startsWith('file:')) {
        try {
          const parsedUrl = new URL(rawFile.split('?')[0]!);
          if (parsedUrl.pathname) {
            resolved = path.resolve(decodeURIComponent(parsedUrl.pathname));
          }
        } catch {
          resolved = null;
        }
      } else {
        resolved = path.resolve(rawFile);
      }
    }
  } catch {
    resolved = null;
  }
  dbFilePathByDb.set(db, resolved);
  return resolved;
}

/**
 * Probes whether an on-disk SQLite lock file is currently held exclusively (`SQLITE_BUSY` / errcode 5)
 * by another process. Uses a strict read-only probe and always closes the handle.
 */
export function isSqliteExclusivelyLocked(lockPath: string): boolean {
  if (!existsSync(lockPath)) return false;
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(lockPath, { readOnly: true });
    db.exec('PRAGMA user_version');
    return false;
  } catch (err) {
    return (err as { errcode?: number } | null)?.errcode === 5;
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close error on read-only lock probe.
    }
  }
}

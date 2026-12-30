import type { DatabaseSync } from 'node:sqlite';
import { normalizeSearchIndexText, redactSecrets } from '../../platform/src/index.ts';
import { getCachedPreparedStatement, hasTable } from './db.ts';

export type CliHistoryImportSource = 'claude' | 'codex';

export interface CliHistoryImportStatementLike {
  run(...args: unknown[]): {
    lastInsertRowid?: number | bigint;
    changes?: number | bigint;
  };
}

/**
 * Minimal SQLite connection contract accepted by the CLI history import write adapter.
 * Accepts a `DatabaseSync`, a wrapper exposing `{ prepare, raw }`, or a lightweight
 * `{ prepare }` stub used by isolated unit tests.
 */
export interface CliHistoryImportDbLike {
  prepare(sql: string): CliHistoryImportStatementLike;
  /** Optional raw `DatabaseSync` handle for canonical Kernel FTS indexing and schema checks. */
  readonly raw?: DatabaseSync;
}

export interface ImportedCliHistoryMessageInput {
  readonly id: string;
  readonly summary: string;
  readonly createdAt: number;
  readonly meta: string;
}

export interface ImportedCliHistoryFtsFallbackInput {
  readonly rowid: number;
  readonly id: string;
  readonly text: string;
  readonly kind?: string;
  readonly actorId?: string;
}

export interface ImportedCliHistoryIndexPayload {
  readonly rowid: number;
  readonly id: string;
  readonly role: 'system';
  readonly kind: 'cli_history';
  readonly actorId: 'root';
  readonly summary: string;
  readonly meta: string;
  readonly isNew: true;
}

export type ImportedCliHistoryIndexFn = (
  db: DatabaseSync,
  row: ImportedCliHistoryIndexPayload,
) => void;

export interface CliHistoryImportStoreOptions {
  /**
   * Optional canonical indexer (e.g. Kernel's `indexMessageMetaInTx`).
   * Invoked on freshly inserted rows whenever a raw `DatabaseSync` handle is available.
   */
  readonly indexMessageMeta?: ImportedCliHistoryIndexFn;
}

export interface InsertImportedMessageOptions {
  /** Per-call override for the canonical indexer (defaults to the store's `indexMessageMeta`). */
  readonly indexMessageMeta?: ImportedCliHistoryIndexFn;
  /**
   * Unnormalized text (e.g. `${summary}\n${content}`) written through
   * `insertImportedFtsFallback` when the canonical indexer is unavailable or fails
   * due to schema/table differences.
   */
  readonly fallbackText?: string;
}

export interface InsertImportedMessageResult {
  readonly inserted: boolean;
  readonly rowid: number;
  readonly indexedVia: 'none' | 'canonical' | 'fallback' | 'deferred';
}

export interface DeleteImportedMessagesFilter {
  readonly source?: CliHistoryImportSource;
  readonly projectPath?: string;
}

export interface CliHistoryImportStore {
  /** Underlying `DatabaseSync` handle when available (`db.raw` or `db` itself). */
  readonly raw: DatabaseSync | undefined;
  /**
   * Insert a single inert `cli_history` record into `messages_meta` (`ON CONFLICT(id) DO NOTHING`).
   * Runs directly on the caller's connection without altering transaction boundaries.
   */
  insertImportedMessageIfAbsent(
    record: ImportedCliHistoryMessageInput,
    options?: InsertImportedMessageOptions,
  ): InsertImportedMessageResult;
  /**
   * Best-effort compatibility FTS fallback writer for `messages_meta_fts_v2`.
   * Applies secret redaction and canonical lexical normalization, returning `false`
   * when the FTS table is absent or incompatible so startup backfill can repair it.
   */
  insertImportedFtsFallback(entry: ImportedCliHistoryFtsFallbackInput): boolean;
  /**
   * Delete imported `cli_history` rows matching the optional `source` and/or `projectPath`
   * filter. Cleans up `messages_meta_fts_v2` directly when the FTS table exists without
   * its `AFTER DELETE` trigger.
   */
  deleteImportedMessages(filter?: DeleteImportedMessagesFilter): number;
}

const INSERT_IMPORTED_MESSAGE_SQL = `INSERT INTO messages_meta
  (id, actor_id, turn_id, role, kind, summary, created_at, meta)
  VALUES (?, 'root', NULL, 'system', 'cli_history', ?, ?, ?)
  ON CONFLICT(id) DO NOTHING`;

const INSERT_IMPORTED_FTS_FALLBACK_SQL = `INSERT INTO messages_meta_fts_v2
  (rowid, id, kind, actor_id, text)
  VALUES (?, ?, ?, ?, ?)`;

const DELETE_IMPORTED_ALL_SQL = `DELETE FROM messages_meta WHERE kind = 'cli_history'`;
const DELETE_IMPORTED_BY_SOURCE_SQL = `DELETE FROM messages_meta WHERE kind = 'cli_history' AND json_extract(meta, '$.source') = ?`;
const DELETE_IMPORTED_BY_PROJECT_SQL = `DELETE FROM messages_meta WHERE kind = 'cli_history' AND json_extract(meta, '$.projectPath') = ?`;
const DELETE_IMPORTED_BY_SOURCE_AND_PROJECT_SQL = `DELETE FROM messages_meta WHERE kind = 'cli_history' AND json_extract(meta, '$.source') = ? AND json_extract(meta, '$.projectPath') = ?`;

const SELECT_IMPORTED_ROWIDS_ALL_SQL = `SELECT rowid FROM messages_meta WHERE kind = 'cli_history'`;
const SELECT_IMPORTED_ROWIDS_BY_SOURCE_SQL = `SELECT rowid FROM messages_meta WHERE kind = 'cli_history' AND json_extract(meta, '$.source') = ?`;
const SELECT_IMPORTED_ROWIDS_BY_PROJECT_SQL = `SELECT rowid FROM messages_meta WHERE kind = 'cli_history' AND json_extract(meta, '$.projectPath') = ?`;
const SELECT_IMPORTED_ROWIDS_BY_SOURCE_AND_PROJECT_SQL = `SELECT rowid FROM messages_meta WHERE kind = 'cli_history' AND json_extract(meta, '$.source') = ? AND json_extract(meta, '$.projectPath') = ?`;

const DELETE_FTS_ROWID_SQL = `DELETE FROM messages_meta_fts_v2 WHERE rowid = ?`;
const LIST_MESSAGES_META_TRIGGERS_SQL = `SELECT sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'messages_meta'`;

const MESSAGES_META_DELETE_TRIGGER_RE = /\bdelete\s+on\s+["'`\[]?messages_meta["'`\]]?\b/i;
const MESSAGES_META_FTS_DELETE_BODY_RE = /\bdelete\s+from\s+["'`\[]?messages_meta_fts_v2["'`\]]?\b/i;

function resolveRawDatabaseSync(db: CliHistoryImportDbLike): DatabaseSync | undefined {
  if (db.raw && typeof (db.raw as { exec?: unknown }).exec === 'function') {
    return db.raw;
  }
  if (typeof (db as { exec?: unknown }).exec === 'function') {
    return db as unknown as DatabaseSync;
  }
  return undefined;
}

function isDirectDatabaseSync(db: CliHistoryImportDbLike, raw: DatabaseSync | undefined): boolean {
  return raw !== undefined && (db as unknown) === raw;
}

function prepareRequiredStatement(
  db: CliHistoryImportDbLike,
  raw: DatabaseSync | undefined,
  sql: string,
): CliHistoryImportStatementLike {
  if (isDirectDatabaseSync(db, raw)) {
    return getCachedPreparedStatement(raw!, sql) ?? raw!.prepare(sql);
  }
  return db.prepare(sql);
}

function tryPrepareOptionalStatement(
  db: CliHistoryImportDbLike,
  raw: DatabaseSync | undefined,
  sql: string,
): CliHistoryImportStatementLike | null {
  if (isDirectDatabaseSync(db, raw)) {
    return getCachedPreparedStatement(raw!, sql);
  }
  try {
    return db.prepare(sql);
  } catch {
    return null;
  }
}

function hasMessagesMetaFtsDeleteTrigger(raw: DatabaseSync): boolean {
  const stmt = getCachedPreparedStatement(raw, LIST_MESSAGES_META_TRIGGERS_SQL);
  if (!stmt) return false;
  try {
    const rows = stmt.all() as Array<{ sql?: string | null }>;
    for (const row of rows) {
      const sql = typeof row?.sql === 'string' ? row.sql : '';
      if (MESSAGES_META_DELETE_TRIGGER_RE.test(sql) && MESSAGES_META_FTS_DELETE_BODY_RE.test(sql)) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

function resolveDeletePlan(filter: DeleteImportedMessagesFilter = {}): {
  readonly deleteSql: string;
  readonly selectRowidsSql: string;
  readonly args: readonly string[];
} {
  const hasSource = Boolean(filter.source);
  const hasProject = Boolean(filter.projectPath);
  if (hasSource && hasProject) {
    return {
      deleteSql: DELETE_IMPORTED_BY_SOURCE_AND_PROJECT_SQL,
      selectRowidsSql: SELECT_IMPORTED_ROWIDS_BY_SOURCE_AND_PROJECT_SQL,
      args: [filter.source!, filter.projectPath!],
    };
  }
  if (hasSource) {
    return {
      deleteSql: DELETE_IMPORTED_BY_SOURCE_SQL,
      selectRowidsSql: SELECT_IMPORTED_ROWIDS_BY_SOURCE_SQL,
      args: [filter.source!],
    };
  }
  if (hasProject) {
    return {
      deleteSql: DELETE_IMPORTED_BY_PROJECT_SQL,
      selectRowidsSql: SELECT_IMPORTED_ROWIDS_BY_PROJECT_SQL,
      args: [filter.projectPath!],
    };
  }
  return {
    deleteSql: DELETE_IMPORTED_ALL_SQL,
    selectRowidsSql: SELECT_IMPORTED_ROWIDS_ALL_SQL,
    args: [],
  };
}

export function isCliHistoryImportStore(value: unknown): value is CliHistoryImportStore {
  return (
    Boolean(value) &&
    typeof value === 'object' &&
    typeof (value as CliHistoryImportStore).insertImportedMessageIfAbsent === 'function' &&
    typeof (value as CliHistoryImportStore).insertImportedFtsFallback === 'function' &&
    typeof (value as CliHistoryImportStore).deleteImportedMessages === 'function'
  );
}

/**
 * Create a dedicated Store write adapter for CLI history import/deletion over an existing
 * SQLite connection. Never opens a connection or starts/commits transactions on its own.
 */
export function createCliHistoryImportStore(
  db: CliHistoryImportDbLike,
  storeOptions: CliHistoryImportStoreOptions = {},
): CliHistoryImportStore {
  const raw = resolveRawDatabaseSync(db);
  const directRaw = isDirectDatabaseSync(db, raw);
  const defaultIndexMessageMeta = storeOptions.indexMessageMeta;

  // For non-DatabaseSync wrappers/stubs, cache prepared statements across a batch loop
  // while keeping real DatabaseSync handles backed by schema-version-aware caching.
  let cachedWrapperInsertStmt: CliHistoryImportStatementLike | null = null;
  let cachedWrapperFtsStmt: CliHistoryImportStatementLike | null = null;

  const getInsertStmt = (): CliHistoryImportStatementLike => {
    if (directRaw) {
      return prepareRequiredStatement(db, raw, INSERT_IMPORTED_MESSAGE_SQL);
    }
    if (!cachedWrapperInsertStmt) {
      cachedWrapperInsertStmt = db.prepare(INSERT_IMPORTED_MESSAGE_SQL);
    }
    return cachedWrapperInsertStmt;
  };

  const getFtsFallbackStmt = (): CliHistoryImportStatementLike | null => {
    if (directRaw) {
      return tryPrepareOptionalStatement(db, raw, INSERT_IMPORTED_FTS_FALLBACK_SQL);
    }
    if (!cachedWrapperFtsStmt) {
      cachedWrapperFtsStmt = tryPrepareOptionalStatement(db, raw, INSERT_IMPORTED_FTS_FALLBACK_SQL);
    }
    return cachedWrapperFtsStmt;
  };

  const insertImportedFtsFallbackImpl = (entry: ImportedCliHistoryFtsFallbackInput): boolean => {
    const rowid = Number(entry.rowid);
    if (!Number.isSafeInteger(rowid)) return false;
    const stmt = getFtsFallbackStmt();
    if (!stmt) return false;
    const normalizedText = normalizeSearchIndexText(redactSecrets(entry.text));
    try {
      stmt.run(
        rowid,
        entry.id,
        entry.kind ?? 'cli_history',
        entry.actorId ?? 'root',
        normalizedText,
      );
      return true;
    } catch {
      return false;
    }
  };

  const insertImportedMessageIfAbsentImpl = (
    record: ImportedCliHistoryMessageInput,
    options?: InsertImportedMessageOptions,
  ): InsertImportedMessageResult => {
    const result = getInsertStmt().run(
      record.id,
      record.summary,
      record.createdAt,
      record.meta,
    );
    if (!result.changes) {
      return { inserted: false, rowid: 0, indexedVia: 'none' };
    }
    const rowid = Number(result.lastInsertRowid ?? 0);
    const indexFn = options?.indexMessageMeta ?? defaultIndexMessageMeta;
    const fallbackText = options?.fallbackText;

    if (indexFn && raw) {
      try {
        indexFn(raw, {
          rowid,
          id: record.id,
          role: 'system',
          kind: 'cli_history',
          actorId: 'root',
          summary: record.summary,
          meta: record.meta,
          isNew: true,
        });
        return { inserted: true, rowid, indexedVia: 'canonical' };
      } catch {
        if (fallbackText !== undefined) {
          const ok = insertImportedFtsFallbackImpl({
            rowid,
            id: record.id,
            text: fallbackText,
          });
          return { inserted: true, rowid, indexedVia: ok ? 'fallback' : 'deferred' };
        }
        return { inserted: true, rowid, indexedVia: 'deferred' };
      }
    }

    if (fallbackText !== undefined) {
      const ok = insertImportedFtsFallbackImpl({
        rowid,
        id: record.id,
        text: fallbackText,
      });
      return { inserted: true, rowid, indexedVia: ok ? 'fallback' : 'deferred' };
    }

    return { inserted: true, rowid, indexedVia: 'none' };
  };

  const deleteImportedMessagesImpl = (filter: DeleteImportedMessagesFilter = {}): number => {
    const { deleteSql, selectRowidsSql, args } = resolveDeletePlan(filter);
    let manualFtsRowids: number[] | null = null;
    if (raw && hasTable(raw, 'messages_meta_fts_v2') && !hasMessagesMetaFtsDeleteTrigger(raw)) {
      const selectStmt = getCachedPreparedStatement(raw, selectRowidsSql);
      if (selectStmt) {
        try {
          const rows = selectStmt.all(...args) as Array<{ rowid?: number | bigint }>;
          manualFtsRowids = rows
            .map((row) => Number(row.rowid))
            .filter((rowid) => Number.isSafeInteger(rowid));
        } catch {
          manualFtsRowids = null;
        }
      }
    }

    const deleteStmt = prepareRequiredStatement(db, raw, deleteSql);
    const deleted = Number(deleteStmt.run(...args).changes ?? 0);

    if (raw && deleted > 0 && manualFtsRowids && manualFtsRowids.length > 0) {
      const delFtsStmt = getCachedPreparedStatement(raw, DELETE_FTS_ROWID_SQL);
      if (delFtsStmt) {
        for (const rowid of manualFtsRowids) {
          try {
            delFtsStmt.run(rowid);
          } catch {
            // Compatibility: legacy contentless FTS5 tables without contentless_delete=1
            // reject row-level deletes; startup reconciliation handles full rebuild.
          }
        }
      }
    }

    return deleted;
  };

  return {
    raw,
    insertImportedMessageIfAbsent: insertImportedMessageIfAbsentImpl,
    insertImportedFtsFallback: insertImportedFtsFallbackImpl,
    deleteImportedMessages: deleteImportedMessagesImpl,
  };
}

export function insertImportedMessageIfAbsent(
  db: CliHistoryImportDbLike | CliHistoryImportStore,
  record: ImportedCliHistoryMessageInput,
  options?: InsertImportedMessageOptions,
): InsertImportedMessageResult {
  const store = isCliHistoryImportStore(db) ? db : createCliHistoryImportStore(db);
  return store.insertImportedMessageIfAbsent(record, options);
}

export function insertImportedFtsFallback(
  db: CliHistoryImportDbLike | CliHistoryImportStore,
  entry: ImportedCliHistoryFtsFallbackInput,
): boolean {
  const store = isCliHistoryImportStore(db) ? db : createCliHistoryImportStore(db);
  return store.insertImportedFtsFallback(entry);
}

export function deleteImportedMessages(
  db: CliHistoryImportDbLike | CliHistoryImportStore,
  filter: DeleteImportedMessagesFilter = {},
): number {
  const store = isCliHistoryImportStore(db) ? db : createCliHistoryImportStore(db);
  return store.deleteImportedMessages(filter);
}

import type { DatabaseSync } from 'node:sqlite';
import { backfillLongProseFtsIfNeeded } from '../search-index-writer.ts';
import {
  canTakeSchemaFastPath,
  ensureReleaseTurnOutcomesSchemaIfNeeded,
  initializeCanonicalSchemaMetadata,
  LONG_PROSE_FTS_BACKFILL_SENTINEL,
  reconcileCanonicalSchema,
  persistSchemaFingerprint,
  runSteadyStateStartupReconciliations,
} from '../migrations.ts';
import { SCHEMA_DDL, SCHEMA_VERSION } from '../schema.ts';
import { DEFAULT_WAL_JOURNAL_SIZE_LIMIT_BYTES } from '../wal-checkpointer.ts';
import type { DbGeneration } from './commit-generation.ts';

export function initializeSchema(
  raw: DatabaseSync,
  generation: DbGeneration,
  options: {
    fastTestSqlite: boolean;
    busyTimeoutMs: number;
    cacheSizeKb: number;
    walAutoCheckpoint: number;
    env?: NodeJS.ProcessEnv;
  },
): boolean {
  const { fastTestSqlite, busyTimeoutMs, cacheSizeKb, walAutoCheckpoint, env } = options;
  // VACUUM INTO copies kernel_meta but leaves rollback journaling enabled.
  // Commit the new epoch *before* WAL can erase that evidence, including
  // when startup is killed or the next write hits SQLITE_BUSY.
  const wasWal = raw.prepare('PRAGMA journal_mode').get()?.journal_mode === 'wal';
  const hasMeta = raw.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='kernel_meta'").get();
  if (hasMeta) generation.advanceDbMarker(wasWal ? 'wal' : 'rollback');
  // Enable pointer maps before creating tables. Existing NONE databases
  // require a rebuild, which is reserved for idle maintenance.
  if (Number(raw.prepare('PRAGMA page_count').get()?.page_count) <= 1) {
    raw.exec('PRAGMA auto_vacuum = INCREMENTAL;');
  }
  raw.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = ${fastTestSqlite ? 'OFF' : 'NORMAL'};
      PRAGMA busy_timeout = ${busyTimeoutMs};
      PRAGMA foreign_keys = ON;
      PRAGMA recursive_triggers = ON;
      PRAGMA temp_store = MEMORY;
      PRAGMA cache_size = -${cacheSizeKb};
      PRAGMA wal_autocheckpoint = ${walAutoCheckpoint};
      PRAGMA journal_size_limit = ${DEFAULT_WAL_JOURNAL_SIZE_LIMIT_BYTES};
      PRAGMA analysis_limit = 400;
      `);

  if (canTakeSchemaFastPath(raw)) {
    runSteadyStateStartupReconciliations(raw, env);
  } else {
    raw.exec(SCHEMA_DDL);
    // Backfill legacy >8 KiB inbox / >4-8 KiB messages_meta FTS entries while
    // any prior partial tail indexes still match the legacy bounds.
    backfillLongProseFtsIfNeeded(raw, LONG_PROSE_FTS_BACKFILL_SENTINEL);
    reconcileCanonicalSchema(raw, env);
    if (!hasMeta) generation.advanceDbMarker('rollback');
    ensureReleaseTurnOutcomesSchemaIfNeeded(raw);
    initializeCanonicalSchemaMetadata(raw);
    // Existing CLI history rows may have been indexed by an older raw-SQL
    // importer. Repair them before exposing the upgraded database.
    runSteadyStateStartupReconciliations(raw, env, { forceCliHistoryReindex: true });
    const currentVersion = Number(
      (raw.prepare('PRAGMA user_version').get() as { user_version: number }).user_version,
    );
    if (currentVersion < SCHEMA_VERSION) {
      raw.exec(`PRAGMA user_version = ${SCHEMA_VERSION};`);
    }
    persistSchemaFingerprint(raw);
  }
  return !!hasMeta;
}

export function repairFtsShadowTables(repair: DatabaseSync): void {
  try {
    repair.exec(`
      PRAGMA writable_schema = ON;
      DELETE FROM sqlite_master
      WHERE name IN (
        'trg_issues_fts_v2_ad', 'trg_inbox_fts_v2_ad', 'trg_messages_meta_fts_v2_ad', 'trg_deliverables_fts_v3_ad',
        'issues_fts_v2', 'inbox_fts_v2', 'messages_meta_fts_v2', 'deliverables_fts_v3'
      )
         OR name LIKE 'issues_fts_v2_%'
         OR name LIKE 'inbox_fts_v2_%'
         OR name LIKE 'messages_meta_fts_v2_%'
         OR name LIKE 'deliverables_fts_v3_%';
      PRAGMA writable_schema = OFF;
      VACUUM;
    `);
  } finally {
    try {
      repair.close();
    } catch {
      /* ignore */
    }
  }
}

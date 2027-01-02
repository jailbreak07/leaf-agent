// Idempotent startup schema & FTS5 migrations for Kernel state.db (kept separate from db.ts).

import { preserveIdleWorkerArchives } from './idle-worker-archive.ts';
import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { UNREAD_CUTOVER_KEY, ownerInboxSqlPredicate } from '../../../store/src/index.ts';
import {
  ensureIndexes,
  ensureViews,
  SCHEMA_DDL,
  SCHEMA_VERSION,
  upsertKernelMeta,
  RELEASE_TURN_OUTCOMES_DDL,
} from './schema.ts';
import { STATE_MACHINE_HYGIENE_SENTINEL } from './migrations-statemachine.ts';
import { backfillDeliverablesIfNeeded } from './deliverables-backfill.ts';
import {
  canonicalizeDeliverableAttributionPath,
  seedMissingDeliverableVersionHashes,
} from './deliverables-sync.ts';
import { reindexCliHistoryInTx } from './search-index-writer.ts';

export { seedMissingDeliverableVersionHashes };

export const FTS5_LEXICAL_V2_SENTINEL = 'fts5_lexical_v2_ready';
export const INBOX_FTS_V2_DELEGATE_GOAL_BACKFILL_SENTINEL = 'inbox_fts_v2_delegate_goal_backfill_v1';
export const INBOX_FTS_V2_ISSUE_REVISIT_BACKFILL_SENTINEL = 'inbox_fts_v2_issue_revisit_backfill_v1';
export const LONG_PROSE_FTS_BACKFILL_SENTINEL = 'fts5_long_prose_backfill_v1';
export const DELIVERABLES_FTS_V3_CONTENTLESS_SENTINEL = 'deliverables_fts_v3_contentless_dedup_v1';
export const HEX_NOTE_IDS_MIGRATION_SENTINEL = 'migrated_hex_note_ids_v1';
export { STATE_MACHINE_HYGIENE_SENTINEL };

export function ensureReleaseTurnOutcomesSchemaIfNeeded(raw: DatabaseSync): void {
  raw.exec(RELEASE_TURN_OUTCOMES_DDL);
}

const RETIRED_SCHEMA_OBJECTS = [
  'approvals',
  'idx_approvals_status',
  'idx_approvals_issue_status',
  'idx_approvals_actor_status',
  'idx_inbox_console_unseen_live',
  'idx_inbox_user_replies',
  'idx_issues_meta_note',
  'idx_messages_feed_hist',
  'idx_messages_dream_created',
  'idx_issues_has_links',
  'idx_search_temporal_invalid',
  'idx_owner_issue_state_unread',
  'idx_deliverables_source',
  'idx_messages_history_issue',
] as const;

/** Reconciles live canonical columns, indexes, views, and retired-object cleanup. */
export function reconcileCanonicalSchema(
  raw: DatabaseSync,
  env: NodeJS.ProcessEnv = process.env,
): void {
  // Issue-bound persistent sessions are additive so existing queues and their
  // statuses remain untouched during upgrade.
  const issueCols = new Set(
    (raw.prepare('PRAGMA table_info(issues)').all() as Array<{ name: string }>).map((r) => r.name),
  );
  if (issueCols.size > 0 && !issueCols.has('lead_actor_id')) {
    raw.exec('ALTER TABLE issues ADD COLUMN lead_actor_id TEXT;');
  }
  if (issueCols.size > 0 && !issueCols.has('lead_epoch')) {
    raw.exec('ALTER TABLE issues ADD COLUMN lead_epoch INTEGER NOT NULL DEFAULT 0;');
  }
  raw.exec('CREATE INDEX IF NOT EXISTS idx_issues_lead_actor ON issues(lead_actor_id)');
  if (!raw.prepare("SELECT 1 FROM kernel_meta WHERE key='issue_reply_inputs_initialized'").get()) {
    raw.exec(`INSERT OR IGNORE INTO issue_reply_inputs(input_seq,issue_id,delivery_seq)
      SELECT seq,ref_id,seq FROM inbox WHERE ref_id IS NOT NULL AND kind='issue_say'
        AND drained_at IS NULL AND deliver_at<=created_at AND ${ownerInboxSqlPredicate()}
        AND json_valid(payload) AND COALESCE(json_extract(payload,'$.cc'),0)=0
        AND COALESCE(json_extract(payload,'$.cancelled'),0)=0
        AND COALESCE(json_extract(payload,'$.messageType'),'')<>'system_recall_notice'`);
    upsertKernelMeta(raw, 'issue_reply_inputs_initialized', '1', Date.now());
  }
  const delivCols = new Set(
    (raw.prepare('PRAGMA table_info(deliverables)').all() as Array<{ name: string }>).map(
      (r) => r.name,
    ),
  );
  if (delivCols.size > 0 && !delivCols.has('produced_by_actor_id')) {
    raw.exec('ALTER TABLE deliverables ADD COLUMN produced_by_actor_id TEXT');
  }
  // A coordinator may publish an existing draft. Keep the worker that
  // produced the file, including when the coordinator repeats its link.
  // The suffix match covers absolute, relative, and local-host path spellings.
  const draftPathMatchSql = `(
        file_path = NEW.file_path OR
        CASE
          WHEN instr(lower(file_path), '/deliverables/') > 0
            THEN substr(file_path, instr(lower(file_path), '/deliverables/') + 1)
          WHEN instr(lower(file_path), 'deliverables/') = 1
            THEN file_path
          ELSE NULL
        END = CASE
          WHEN instr(lower(NEW.file_path), '/deliverables/') > 0
            THEN substr(NEW.file_path, instr(lower(NEW.file_path), '/deliverables/') + 1)
          WHEN instr(lower(NEW.file_path), 'deliverables/') = 1
            THEN NEW.file_path
          ELSE NULL
        END
      )`;
  raw.exec(`DROP TRIGGER IF EXISTS issue_draft_author;
    DROP TRIGGER IF EXISTS issue_draft_republish;
    CREATE TRIGGER issue_draft_author AFTER INSERT ON deliverables
    WHEN NEW.source_kind = 'issue' BEGIN
      UPDATE deliverables SET produced_by_actor_id = COALESCE(
        (SELECT actor_id FROM actor_issue_sessions WHERE issue_id = NEW.source_id AND actor_id = NEW.from_actor),
        (SELECT actor_id FROM issue_draft_authors WHERE issue_id = NEW.source_id AND ${draftPathMatchSql}
         ORDER BY rowid DESC LIMIT 1),
        (SELECT produced_by_actor_id FROM deliverables WHERE source_kind = 'issue' AND source_id = NEW.source_id
         AND file_path = NEW.file_path AND produced_by_actor_id IS NOT NULL ORDER BY at DESC, rowid DESC LIMIT 1),
        NEW.from_actor) WHERE rowid = NEW.rowid;
    END;
    CREATE TRIGGER IF NOT EXISTS issue_draft_republish AFTER UPDATE OF from_actor ON deliverables
    WHEN NEW.source_kind = 'issue' AND NEW.from_actor IN (SELECT id FROM actors WHERE kind='root') BEGIN
      UPDATE deliverables SET produced_by_actor_id = (SELECT actor_id FROM issue_draft_authors
        WHERE issue_id = NEW.source_id AND ${draftPathMatchSql}
        ORDER BY rowid DESC LIMIT 1)
      WHERE rowid = NEW.rowid AND EXISTS (SELECT 1 FROM issue_draft_authors
        WHERE issue_id = NEW.source_id AND ${draftPathMatchSql});
    END`);
  const draftAuthorTable = raw.prepare(
    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='issue_draft_authors'",
  ).get();
  if (draftAuthorTable) {
    const rows = raw.prepare(`
      SELECT rowid, issue_id, file_path, actor_id
      FROM issue_draft_authors a
      WHERE EXISTS (
        SELECT 1 FROM actor_issue_sessions s
        WHERE s.actor_id = a.actor_id AND s.issue_id = a.issue_id
      )
      ORDER BY rowid`).all() as Array<{
      rowid: number;
      issue_id: string;
      file_path: string;
      actor_id: string;
    }>;
    const normalized = new Map<string, { issue_id: string; file_path: string; actor_id: string }>();
    for (const row of rows) {
      const filePath = canonicalizeDeliverableAttributionPath(row.file_path);
      if (filePath) normalized.set(`${row.issue_id}\u0000${filePath}`, {
        issue_id: row.issue_id,
        file_path: filePath,
        actor_id: row.actor_id,
      });
    }
    raw.prepare('DELETE FROM issue_draft_authors').run();
    const insertAlias = raw.prepare(
      `INSERT INTO issue_draft_authors(issue_id, file_path, actor_id) VALUES (?, ?, ?)
       ON CONFLICT(issue_id, file_path) DO UPDATE SET actor_id = excluded.actor_id`,
    );
    for (const row of normalized.values()) {
      insertAlias.run(row.issue_id, row.file_path, row.actor_id);
    }
  }
  if (delivCols.size > 0 && !delivCols.has('version_hash')) {
    raw.exec('ALTER TABLE deliverables ADD COLUMN version_hash TEXT;');
  }
  const messageCols = new Set(
    (raw.prepare('PRAGMA table_xinfo(messages_meta)').all() as Array<{ name: string }>).map(
      (r) => r.name,
    ),
  );
  if (messageCols.size > 0 && !messageCols.has('history_issue')) {
    raw.exec(`ALTER TABLE messages_meta ADD COLUMN history_issue TEXT GENERATED ALWAYS AS (CASE WHEN json_valid(meta) THEN coalesce(
      meta ->> '$.issue', meta ->> '$.issueId', meta ->> '$.refId', meta ->> '$.about'
    ) END) VIRTUAL;`);
  }
  ensureIndexes(raw, SCHEMA_DDL);
  ensureViews(raw, SCHEMA_DDL);
  preserveIdleWorkerArchives(raw);
  raw.exec(`INSERT INTO message_issue_refs(message_id, issue_id)
    SELECT id, history_issue FROM messages_meta
    WHERE history_issue IS NOT NULL
    ON CONFLICT(message_id) DO UPDATE SET issue_id = excluded.issue_id;`);
  for (const name of RETIRED_SCHEMA_OBJECTS) {
    raw.exec(`DROP INDEX IF EXISTS ${name};`);
  }
  raw.exec('DROP TABLE IF EXISTS approvals;');
  seedMissingDeliverableVersionHashes(raw, env);
}

export const SCHEMA_FINGERPRINT_META_KEY = 'schema_fingerprint';

export const REQUIRED_STEADY_STATE_SENTINELS = [
  UNREAD_CUTOVER_KEY,
  STATE_MACHINE_HYGIENE_SENTINEL,
  FTS5_LEXICAL_V2_SENTINEL,
  INBOX_FTS_V2_DELEGATE_GOAL_BACKFILL_SENTINEL,
  INBOX_FTS_V2_ISSUE_REVISIT_BACKFILL_SENTINEL,
  LONG_PROSE_FTS_BACKFILL_SENTINEL,
  HEX_NOTE_IDS_MIGRATION_SENTINEL,
] as const;

export const KERNEL_SCHEMA_FINGERPRINT: string = (() => {
  const h = createHash('sha256');
  const parts = [
    'leaf-kernel-schema-fp-v1',
    String(SCHEMA_VERSION),
    SCHEMA_DDL,
    'canonical-schema-v4',
    REQUIRED_STEADY_STATE_SENTINELS.join(','),
  ];
  for (const part of parts) {
    h.update(part);
    h.update('\0');
  }
  return h.digest('hex');
})();

const FAST_PATH_META_KEYS = [
  SCHEMA_FINGERPRINT_META_KEY,
  ...REQUIRED_STEADY_STATE_SENTINELS,
] as const;

const FAST_PATH_META_SQL = `SELECT key, val FROM kernel_meta WHERE key IN (${FAST_PATH_META_KEYS.map(() => '?').join(', ')})`;

/**
 * Verifies in O(1) whether an existing `state.db` matches `KERNEL_SCHEMA_FINGERPRINT`,
 * `SCHEMA_VERSION`, all required `kernel_meta` / `deliverables_meta` migration sentinels,
 * AND has zero external DDL drift (`PRAGMA schema_version` + `sqlite_master` catalog count & SQL byte sum).
 *
 * Any mismatch, missing index/table/trigger, sentinel deletion, or legacy version automatically
 * returns `false` so `openKernelDb` falls back to the full migration path.
 */
export function canTakeSchemaFastPath(raw: DatabaseSync): boolean {
  try {
    const uv = Number(
      (raw.prepare('PRAGMA user_version').get() as { user_version: number }).user_version,
    );
    if (uv !== SCHEMA_VERSION) return false;

    const rows = raw.prepare(FAST_PATH_META_SQL).all(...FAST_PATH_META_KEYS) as Array<{
      key: string;
      val: string;
    }>;
    if (rows.length !== FAST_PATH_META_KEYS.length) return false;

    let rawFp = '';
    for (const r of rows) {
      if (r.key === SCHEMA_FINGERPRINT_META_KEY) {
        rawFp = r.val;
        break;
      }
    }
    if (!rawFp) return false;

    const parsed = JSON.parse(rawFp) as {
      fp?: unknown;
      sv?: unknown;
      uv?: unknown;
      mc?: unknown;
      sb?: unknown;
    };
    if (parsed.fp !== KERNEL_SCHEMA_FINGERPRINT || parsed.uv !== SCHEMA_VERSION) {
      return false;
    }

    const sv = Number(
      (raw.prepare('PRAGMA schema_version').get() as { schema_version: number }).schema_version,
    );
    if (parsed.sv !== sv) return false;

    const masterSnap = raw
      .prepare(
        `SELECT COUNT(*) AS mc, COALESCE(SUM(LENGTH(sql)), 0) AS sb,
                SUM(CASE WHEN type = 'table' AND name = 'sqlite_stat1' THEN 1 ELSE 0 END) AS has_stat1
         FROM sqlite_master`,
      )
      .get() as { mc: number; sb: number; has_stat1: number };
    if (
      Number(masterSnap.mc) !== parsed.mc ||
      Number(masterSnap.sb) !== parsed.sb ||
      Number(masterSnap.has_stat1) < 1
    ) {
      return false;
    }

    const hasDelivFtsSentinel = Boolean(
      raw
        .prepare(`SELECT 1 FROM deliverables_meta WHERE key = ? LIMIT 1`)
        .get(FTS5_LEXICAL_V2_SENTINEL),
    );
    return hasDelivFtsSentinel;
  } catch {
    return false;
  }
}

/**
 * Snapshots `KERNEL_SCHEMA_FINGERPRINT` alongside `PRAGMA schema_version` and `sqlite_master`
 * catalog counts after a full schema/migration pass completes.
 * Pre-initializes `sqlite_stat1` via `ANALYZE sqlite_schema` (0 rows on fresh DBs, preserving
 * existing stats on analyzed DBs) BEFORE reading `PRAGMA schema_version`, guaranteeing that
 * subsequent `PRAGMA optimize` / `ANALYZE` runs never increment `PRAGMA schema_version`.
 */
export function persistSchemaFingerprint(raw: DatabaseSync): void {
  raw.exec('ANALYZE sqlite_schema;');
  const sv = Number(
    (raw.prepare('PRAGMA schema_version').get() as { schema_version: number }).schema_version,
  );
  const uv = Number(
    (raw.prepare('PRAGMA user_version').get() as { user_version: number }).user_version,
  );
  const masterSnap = raw
    .prepare(`SELECT COUNT(*) AS mc, COALESCE(SUM(LENGTH(sql)), 0) AS sb FROM sqlite_master`)
    .get() as { mc: number; sb: number };
  const now = Date.now();
  const payload = JSON.stringify({
    fp: KERNEL_SCHEMA_FINGERPRINT,
    sv,
    uv,
    mc: Number(masterSnap.mc),
    sb: Number(masterSnap.sb),
  });
  upsertKernelMeta(raw, SCHEMA_FINGERPRINT_META_KEY, payload, now);
}

/**
 * Latch the current canonical schema on a cold or already-upgraded database.
 * All tables, columns, indexes, triggers, and FTS5 objects are created by
 * SCHEMA_DDL. These metadata rows only record that no historical prototype
 * upgrade pass is required for the canonical v0.1 schema.
 */
export function initializeCanonicalSchemaMetadata(raw: DatabaseSync): void {
  const now = Date.now();
  raw
    .prepare(`INSERT OR IGNORE INTO kernel_meta (key, val, updated_at) VALUES (?, ?, ?)`)
    .run(UNREAD_CUTOVER_KEY, String(now), now);
  const sentinels: readonly string[] = [
    STATE_MACHINE_HYGIENE_SENTINEL,
    FTS5_LEXICAL_V2_SENTINEL,
    INBOX_FTS_V2_DELEGATE_GOAL_BACKFILL_SENTINEL,
    INBOX_FTS_V2_ISSUE_REVISIT_BACKFILL_SENTINEL,
    LONG_PROSE_FTS_BACKFILL_SENTINEL,
    HEX_NOTE_IDS_MIGRATION_SENTINEL,
  ];
  const insertIgnoreMeta = raw.prepare(
    `INSERT OR IGNORE INTO kernel_meta (key, val, updated_at) VALUES (?, ?, ?)`,
  );
  const marker = JSON.stringify({ canonical: true, initializedAt: now });
  for (const key of sentinels) {
    insertIgnoreMeta.run(key, marker, now);
  }
  raw
    .prepare(`INSERT OR IGNORE INTO deliverables_meta (key, val) VALUES (?, ?)`)
    .run(FTS5_LEXICAL_V2_SENTINEL, marker);
}

export interface SteadyStateStartupReconciliationOptions {
  /** Force a full CLI history lexical reindex (used when schema/FTS upgrade fallback runs). */
  forceCliHistoryReindex?: boolean;
}

// Only reconcile state that can change between runs on the current schema.
export function runSteadyStateStartupReconciliations(
  raw: DatabaseSync,
  env: NodeJS.ProcessEnv = process.env,
  opts?: SteadyStateStartupReconciliationOptions,
): void {
  backfillDeliverablesIfNeeded(raw, { v3Verified: true, env });
  reindexCliHistoryInTx(raw, opts?.forceCliHistoryReindex ? { force: true } : undefined);
}

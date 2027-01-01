import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  assertNotProdResourceInTest,
  assertRuntimeResource,
  isBackupReportPath,
  isGitWorkspace,
  ISSUE_DELIVERABLES_ID_RE,
  validateExistingWritableMountDirSync,
} from '../../../../../platform/src/index.ts';
import {
  AUTOPILOT_HISTORY_KEYS,
  DISCOVERY_PROJECTS_KEY,
} from '../../../../../store/src/index.ts';
import { makeInvalidParams } from '../handler-context.ts';
import {
  CONTEXT_EMBEDDINGS_DDL,
  FTS5_LEXICAL_V2_DDL,
  SEARCH_GRAPH_DDL,
  hasTable,
  upsertKernelMeta,
} from '../../../store/schema.ts';
import { resetSearchIndexStmtCache } from '../../../store/search-index-writer.ts';
import type { GroupCommitTx } from '../../../store/group-commit.ts';
import { isSqliteFullError, type KernelDb } from '../../../store/db.ts';
import {
  beginWorkspaceStaging,
  canonicalizeExistingRootPrefix,
} from '../../../store/workspace-staging.ts';
import type { WorkspaceReset } from '../../types.ts';
import {
  isSafeSingleSegment,
  resolveHistoryDirs,
  resolveRealSafeDir,
  sameWorkspace,
} from './staging.ts';

const CAS_SHARD_DIR_RE = /^[0-9a-f]{2}$/;
const MAX_TRACE_SCAN_DEPTH = 4;

const RESET_HISTORY_TABLES = [
  'owner_requests',
  'owner_issue_state',
  'issue_close_events',
  'issue_deps',
  'deliverables',
  'deliverables_meta',
  'actor_issues', 'issue_draft_authors', 'actor_issue_sessions', 'issue_session_events',
  'actor_waits',
  'cancelled_chat_inputs',
  'workspace_budget_reservations',
  'turn_attempt_takes',
  'turn_attempt_inbox',
  'turn_attempts',
  'soon_batches',
  'soon_load',
  'boundary_batches',
  'view_entries',
  'inbox',
  'messages_meta',
  'trace_annotations',
  'trace_context_refs',
  'trace_index',
  'issues',
  'api_spend',
  'provider_spend_accounting',
  'worktree_leases',
  'release_turn_outcomes',
  'sync_actions',
  'search_edges',
  'search_temporal',
  'context_embeddings',
] as const;

const RESET_KERNEL_META_KEYS = [
  'deleted_issue_max',
  'deleted_request_max',
  DISCOVERY_PROJECTS_KEY,
  ...AUTOPILOT_HISTORY_KEYS,
  'discovery_hint_state',
  'discovery_trigger_shadow',
  'next_note_num',
  'dream_git_state',
] as const;

export interface WorkspaceResetOutcome {
  issues: number;
  messages: number;
  purge?: () => void;
}

const RESET_DERIVED_DELETE_TRIGGERS = [
  'trg_issues_fts_v2_ad',
  'trg_inbox_fts_v2_ad',
  'trg_messages_meta_fts_v2_ad',
  'trg_deliverables_fts_v3_ad',
  'trg_issues_search_graph_ad',
  'trg_issue_deps_search_graph_ad',
  'trg_messages_meta_search_graph_ad',
  'trg_deliverables_search_graph_ad',
  'trg_inbox_search_graph_ad',
  'trg_issues_context_embeddings_ad',
  'trg_messages_meta_context_embeddings_ad',
  'trg_inbox_context_embeddings_ad',
  'trg_deliverables_context_embeddings_ad',
] as const;

const RESET_DERIVED_FTS_TABLES = [
  'issues_fts_v2',
  'inbox_fts_v2',
  'messages_meta_fts_v2',
  'deliverables_fts_v3',
] as const;

function applyResetTailMutationsInTx(sql: KernelDb['raw'], now: number): void {
  if (hasTable(sql, 'sqlite_sequence')) {
    sql
      .prepare(
        `DELETE FROM sqlite_sequence
         WHERE name IN ('inbox', 'view_entries', 'sync_actions', 'issue_close_events', 'release_turn_outcomes')`,
      )
      .run();
  }

  sql.prepare("DELETE FROM actors WHERE kind != 'root'").run();
  // Workspace reset starts a new history epoch. The actors delete trigger is
  // intentionally retained for RetentionGc, but its historical spend snapshots
  // belong to the discarded epoch and must not survive the reset.
  if (hasTable(sql, 'actor_spend_tombstones')) {
    sql.prepare('DELETE FROM actor_spend_tombstones').run();
  }
  sql
    .prepare(
      `UPDATE actors
       SET status = 'idle',
           issue_id = NULL,
           status_line = NULL,
           hold_reason = NULL,
           spent_cents = 0,
           context_generation = context_generation + 1,
           updated_at = ?
       WHERE kind = 'root'`,
    )
    .run(now);

  if (hasTable(sql, 'kernel_meta')) {
    const ph = RESET_KERNEL_META_KEYS.map(() => '?').join(',');
    sql.prepare(`DELETE FROM kernel_meta WHERE key IN (${ph})`).run(...RESET_KERNEL_META_KEYS);
    upsertKernelMeta(sql, 'db_epoch', randomUUID(), now);
  }
}

function executeSqliteFullEscapeReset(
  db: KernelDb,
  staging: ReturnType<typeof beginWorkspaceStaging>,
  counts: { issues: number; messages: number },
): WorkspaceResetOutcome {
  const sql = db.raw;
  resetSearchIndexStmtCache(sql);

  try {
    const tr = sql.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() as { busy?: number } | undefined;
    if (Number(tr?.busy ?? 0) !== 0) {
      sql.exec('PRAGMA wal_checkpoint(RESTART)');
    }
  } catch {
    // Best-effort pre-escape WAL space reclamation
  }

  const fkRow = sql.prepare('PRAGMA foreign_keys').get() as { foreign_keys?: number } | undefined;
  const restoreForeignKeys = Number(fkRow?.foreign_keys ?? 1) !== 0;

  const runClearPass = (): (() => void) | undefined => {
    sql.exec('BEGIN IMMEDIATE');
    let committed = false;
    try {
      for (const trg of RESET_DERIVED_DELETE_TRIGGERS) {
        sql.exec(`DROP TRIGGER IF EXISTS ${trg}`);
      }
      for (const fts of RESET_DERIVED_FTS_TABLES) {
        sql.exec(`DROP TABLE IF EXISTS ${fts}`);
      }
      for (const table of RESET_HISTORY_TABLES) {
        if (hasTable(sql, table)) {
          sql.prepare(`DELETE FROM ${table}`).run();
        }
      }
      applyResetTailMutationsInTx(sql, Date.now());
      sql.exec(FTS5_LEXICAL_V2_DDL);
      sql.exec(SEARCH_GRAPH_DDL);
      sql.exec(CONTEXT_EMBEDDINGS_DDL);
      const purge = staging.seal();
      sql.exec('COMMIT');
      committed = true;
      return purge;
    } finally {
      if (!committed && sql.isTransaction) {
        try {
          sql.exec('ROLLBACK');
        } catch {
          /* ignore */
        }
      }
    }
  };

  sql.exec('PRAGMA foreign_keys = OFF');
  let switchedToMemoryJournal = false;
  try {
    let purge: (() => void) | undefined;
    try {
      purge = runClearPass();
    } catch (tier1Err) {
      if (!isSqliteFullError(tier1Err)) throw tier1Err;
      // Tier 2 (0 free disk blocks & ungrowable WAL): overwrite existing DB pages in place
      // using an in-memory rollback journal when no external reader pins `-shm`, then restore WAL.
      const modeRow = sql.prepare('PRAGMA journal_mode = MEMORY').get() as { journal_mode?: string } | undefined;
      if (modeRow?.journal_mode?.toLowerCase() !== 'memory') {
        throw tier1Err;
      }
      switchedToMemoryJournal = true;
      purge = runClearPass();
    }
    resetSearchIndexStmtCache(sql);
    if (switchedToMemoryJournal) {
      return {
        issues: counts.issues,
        messages: counts.messages,
        purge: () => {
          try {
            purge?.();
          } finally {
            try {
              sql.exec('PRAGMA journal_mode = WAL');
            } catch {
              /* restored on next reopen if still low space */
            }
          }
        },
      };
    }
    try {
      sql.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } catch {
      /* best-effort post-escape WAL shrink */
    }
    return { issues: counts.issues, messages: counts.messages, purge };
  } finally {
    resetSearchIndexStmtCache(sql);
    if (restoreForeignKeys) {
      try {
        sql.exec('PRAGMA foreign_keys = ON');
      } catch {
        /* ignore */
      }
    }
  }
}

function makeResetBusyError(message: string): Error & { code: string } {
  const err = new Error(message) as Error & { code: string };
  err.code = 'RESET_BUSY';
  return err;
}

/**
 * Atomically resets all workspace history (issues, inbox, messages,
 * spend/lease records, plaintext `.jsonl` traces, deliverables, uploads, and
 * attachments) while preserving the `root` actor's workspace/model
 * configuration, paired nodes, paired channel credentials (e.g.
 * `<dataDir>/vault/feishu/`), and external user source files. Refuses
 * fail-closed with `RESET_BUSY` if any actor, turn, or active
 * worktree lease is still running.
 */
export function resetWorkspaceHistory(
  db: KernelDb,
  input: WorkspaceReset,
  tx: GroupCommitTx,
  opts: {
    activeTurnCount?: number;
    vaultDir?: string | null;
    tracesDir?: string | null;
  } = {},
): WorkspaceResetOutcome {
  if (
    !input ||
    typeof input !== 'object' ||
    Array.isArray(input) ||
    input.confirm !== true ||
    typeof input.workspace !== 'string' ||
    !input.workspace.trim() ||
    !sameWorkspace(input.workspace, db.dbPath)
  ) {
    throw makeInvalidParams('history.reset requires confirm=true and matching workspace');
  }
  db.ensureSoloBatch?.();
  const sql = db.raw;
  if ((opts.activeTurnCount ?? 0) > 0) {
    throw makeResetBusyError('RESET_BUSY: cannot reset workspace while active turns are running');
  }
  if (sql.prepare("SELECT 1 FROM actors WHERE status = 'running' LIMIT 1").get()) {
    throw makeResetBusyError('RESET_BUSY: cannot reset workspace while actors are running');
  }
  if (
    hasTable(sql, 'turn_attempts') &&
    sql.prepare("SELECT 1 FROM turn_attempts WHERE status = 'running' LIMIT 1").get()
  ) {
    throw makeResetBusyError('RESET_BUSY: cannot reset workspace while turn attempts are running');
  }
  if (
    hasTable(sql, 'worktree_leases') &&
    sql.prepare("SELECT 1 FROM worktree_leases WHERE status IN ('active', 'waiting_node') LIMIT 1").get()
  ) {
    throw makeResetBusyError('RESET_BUSY: cannot reset workspace while worktree leases are active');
  }

  // Validate every file store before staging even the first report.
  const { fileBacked, uploadsDir, attachmentsDir } = resolveHistoryDirs(db.dbPath, input);
  const resolvedTracesDir =
    opts.tracesDir !== undefined
      ? opts.tracesDir
      : typeof input.tracesDir === 'string' && input.tracesDir.trim()
        ? input.tracesDir.trim()
        : fileBacked
          ? path.join(path.dirname(path.resolve(db.dbPath)), 'traces')
          : null;
  if (resolvedTracesDir?.trim()) assertRuntimeResource(resolvedTracesDir.trim(), 'data_dir', 'server');

  const issues = Number((sql.prepare('SELECT count(*) AS n FROM issues').get() as { n?: number } | undefined)?.n ?? 0);
  const inboxCount = Number((sql.prepare('SELECT count(*) AS n FROM inbox').get() as { n?: number } | undefined)?.n ?? 0);
  const metaCount = Number(
    (sql.prepare('SELECT count(*) AS n FROM messages_meta').get() as { n?: number } | undefined)?.n ?? 0,
  );
  const messages = inboxCount + metaCount;

  // Collect deliverables roots before deleting non-root actors.
  const delivRoots = new Set<string>();
  const managed = db.reportWorkspace();
  if (managed) {
    const realManaged = resolveRealSafeDir(path.join(managed, 'deliverables'));
    if (realManaged) delivRoots.add(realManaged);
  }
  const actorDirs = sql
    .prepare(`SELECT DISTINCT work_dir FROM actors WHERE kind = 'root' AND trim(work_dir) <> ''`)
    .all() as Array<{ work_dir: string }>;
  for (const row of actorDirs) {
    if (typeof row.work_dir !== 'string' || !path.isAbsolute(row.work_dir)) continue;
    const realWorkDir = validateExistingWritableMountDirSync(canonicalizeExistingRootPrefix(row.work_dir));
    if (!realWorkDir || isGitWorkspace(realWorkDir)) continue;
    const delivRoot = resolveRealSafeDir(path.join(realWorkDir, 'deliverables'));
    if (delivRoot) delivRoots.add(delivRoot);
  }

  if (!tx.onRollback) throw new Error('Workspace reset requires rollback support');
  const staging = beginWorkspaceStaging(db, 'delete-reset', hook => tx.onRollback!(hook));
  const stageEntry = (target: string) => {
    assertNotProdResourceInTest(target, 'path');
    fs.renameSync(target, staging.stagePath(target));
  };

  // Whole issue folders belong to Leaf. Elsewhere, mirror the exporter's
  // report filter without moving unrelated siblings or following symlinks.
  function stageReports(dir: string, relative = 'deliverables') {
    if (fs.realpathSync(dir) !== dir) throw new Error('Deliverables directory changed during reset');
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue;
      const target = path.join(dir, entry.name);
      const file = relative + '/' + entry.name;
      if (relative === 'deliverables' && ISSUE_DELIVERABLES_ID_RE.test(entry.name)) stageEntry(target);
      else if (entry.isDirectory()) stageReports(target, file);
      else if (entry.isFile() && isBackupReportPath(file)) stageEntry(target);
    }
  }
  for (const root of delivRoots) stageReports(root);

  // Stage plaintext `.jsonl` trace files under tracesDir without following symlinks
  // or descending into CAS hex shard directories / dotfiles (e.g. `.node-uploads.jsonl`).
  if (resolvedTracesDir && resolvedTracesDir.trim()) {
    const realTracesDir = resolveRealSafeDir(resolvedTracesDir.trim());
    if (realTracesDir) {
      const stageTraceJsonl = (dir: string, depth: number) => {
        if (fs.realpathSync(dir) !== dir) throw new Error('Traces directory changed during reset');
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          if (entry.name.startsWith('.') || !isSafeSingleSegment(entry.name)) continue;
          if (entry.isSymbolicLink()) continue;
          const target = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            if (depth >= MAX_TRACE_SCAN_DEPTH) continue;
            if (depth === 0 && CAS_SHARD_DIR_RE.test(entry.name)) continue;
            const realSub = resolveRealSafeDir(target);
            if (realSub && path.dirname(realSub) === dir) {
              stageTraceJsonl(realSub, depth + 1);
            }
          } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.jsonl')) {
            const st = fs.lstatSync(target, { throwIfNoEntry: false });
            if (!st || st.isSymbolicLink() || !st.isFile()) continue;
            stageEntry(target);
          }
        }
      };
      stageTraceJsonl(realTracesDir, 0);
    }
  }

  // Stage chat uploads and legacy attachments so subsequent restore never hits filename conflicts.
  if (uploadsDir) {
    const realUploads = resolveRealSafeDir(canonicalizeExistingRootPrefix(uploadsDir));
    if (realUploads) {
      for (const sub of ['images', 'files'] as const) {
        const subDir = resolveRealSafeDir(path.join(realUploads, sub));
        if (subDir) stageEntry(subDir);
      }
    }
  }
  if (attachmentsDir) {
    const realAttachments = resolveRealSafeDir(canonicalizeExistingRootPrefix(attachmentsDir));
    if (realAttachments) {
      for (const entry of fs.readdirSync(realAttachments, { withFileTypes: true })) {
        if (entry.name.startsWith('.') || !isSafeSingleSegment(entry.name)) continue;
        stageEntry(path.join(realAttachments, entry.name));
      }
    }
  }

  // Register zero-allocation SQLITE_FULL escape hatch once all filesystem targets are safely staged.
  db.registerSqliteFullEscape?.(() =>
    executeSqliteFullEscapeReset(db, staging, { issues, messages }),
  );

  // Wipe workspace history tables atomically inside the single-writer transaction.
  for (const table of RESET_HISTORY_TABLES) {
    if (hasTable(sql, table)) {
      sql.prepare(`DELETE FROM ${table}`).run();
    }
  }
  applyResetTailMutationsInTx(sql, Date.now());

  return { issues, messages, purge: staging.seal() };
}

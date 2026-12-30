import fs from 'node:fs';
import path from 'node:path';
import {
  assertNotProdResourceInTest,
  assertRuntimeResource,
  fsyncDirBestEffort,
  isGitWorkspace,
  ISSUE_DELIVERABLES_ID_RE,
  parseIssueDeliverablesDirPath,
  resolveAttachmentsDir,
  resolveUploadDir,
} from '../../../../../platform/src/index.ts';
import type { GroupCommitTx } from '../../../store/group-commit.ts';
import type { KernelDb } from '../../../store/db.ts';
import {
  canonicalizeExistingRootPrefix,
  reconcileWorkspaceStaging,
} from '../../../store/workspace-staging.ts';
import type { WorkspaceReset } from '../../types.ts';

export function sameWorkspace(a: string, b: string) {
  if (a === ':memory:' || b === ':memory:') return a === b;
  return path.resolve(a) === path.resolve(b);
}

// Match the coordinator used to provision the issue directory. Never take
// deletion paths from issue text, attachment records or the RPC caller.
export function stageDeliverables(db: KernelDb, tx: GroupCommitTx, key: string) {
  const coordinator = db.raw.prepare(`SELECT work_dir FROM actors
    WHERE kind='root' AND trim(work_dir)<>''
    ORDER BY updated_at DESC LIMIT 1`).get();
  const managed = db.reportWorkspace();
  const workDir = coordinator?.work_dir;
  const purgeManaged = managed && stageReportDirectory(managed, tx, key);
  const purgeLocal = typeof workDir === 'string' && path.isAbsolute(workDir) && !isGitWorkspace(workDir)
    && stageReportDirectory(workDir, tx, key);
  if (!purgeManaged && !purgeLocal) return;
  return () => {
    try { if (purgeManaged) purgeManaged(); }
    finally { if (purgeLocal) purgeLocal(); }
  };
}

function stageReportDirectory(workDir: string, tx: GroupCommitTx, key: string) {
  const canonWorkDir = canonicalizeExistingRootPrefix(workDir);
  if (!fs.lstatSync(canonWorkDir, { throwIfNoEntry: false })?.isDirectory()) return;
  const parsed = parseIssueDeliverablesDirPath(path.join(fs.realpathSync(canonWorkDir), 'deliverables', key));
  if (!parsed) return;
  const { deliverablesDir: root, issueDir: target } = parsed;
  if (!fs.lstatSync(root, { throwIfNoEntry: false })?.isDirectory() || fs.realpathSync(root) !== root) return;
  const stat = fs.lstatSync(target, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isSymbolicLink() && fs.realpathSync(target) !== target) return;
  return stageDirectory(tx, target);
}

function stageDirectory(tx: GroupCommitTx, target: string) {
  const root = path.dirname(target);
  // A sibling write can roll the whole batch back. Move the entry itself
  // (including a leaf symlink) and only recurse once SQLite has committed.
  if (!tx.onRollback) throw new Error('Issue deletion requires rollback support');
  const staging = fs.mkdtempSync(path.join(root, '.delete-'));
  const moved = path.join(staging, path.basename(target));
  try {
    fs.renameSync(target, moved);
  } catch (err) {
    fs.rmdirSync(staging);
    throw err;
  }
  function verifyStaging() {
    if (fs.realpathSync(staging) !== staging) throw new Error('Staging directory changed during deletion');
  }
  tx.onRollback(() => {
    verifyStaging();
    if (fs.lstatSync(moved, { throwIfNoEntry: false })) {
      fs.renameSync(moved, target);
    }
    fs.rmdirSync(staging);
  });
  return () => {
    verifyStaging();
    fs.rmSync(staging, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    fsyncDirBestEffort(root);
  };
}

export interface HistoryDeleteReconcileResult {
  restoredDeliverablesDirs: number;
  purgedDeliverablesStagingDirs: number;
  skippedConflicts: number;
  errors: string[];
}

export function isSafeSingleSegment(name: string): boolean {
  return Boolean(name) && name !== '.' && name !== '..' && !name.includes('/') && !name.includes('\\');
}

export function resolveRealSafeDir(dirPath: string): string | null {
  assertNotProdResourceInTest(dirPath, 'data_dir');
  try {
    const st = fs.lstatSync(dirPath, { throwIfNoEntry: false });
    if (!st || st.isSymbolicLink() || !st.isDirectory()) return null;
    return fs.realpathSync(dirPath);
  } catch {
    return null;
  }
}

export function resolveHistoryDirs(dbPath: string, dirs?: Pick<WorkspaceReset, 'uploadsDir' | 'attachmentsDir'>) {
  const fileBacked = Boolean(dbPath && !dbPath.startsWith(':') && !dbPath.startsWith('file:'));
  const uploadsDir = fileBacked || dirs?.uploadsDir
    ? resolveUploadDir({ dbPath, uploadsDir: dirs?.uploadsDir }) : null;
  const attachmentsDir = fileBacked || dirs?.attachmentsDir
    ? resolveAttachmentsDir({ dbPath, attachmentsDir: dirs?.attachmentsDir }) : null;
  // KernelServer can pass inherited defaults as explicit paths. Protect
  // destructive operations even in a child that lost its test markers.
  if (uploadsDir) assertRuntimeResource(uploadsDir, 'data_dir', 'server');
  if (attachmentsDir) assertRuntimeResource(attachmentsDir, 'data_dir', 'server');
  return { fileBacked, uploadsDir, attachmentsDir };
}

/**
 * Startup crash-recovery & sweep for `history.delete` `.delete-*` staging directories:
 * - Pre-commit crash (issue still exists in SQLite): restores staged deliverables
 *   directories back to their canonical path.
 * - Post-commit crash (issue deleted from SQLite): purges orphaned `.delete-*`
 *   directories completely.
 */
export function reconcileHistoryDeleteStaging(
  db: KernelDb,
  opts?: { deliverablesRoots?: readonly string[]; uploadsDir?: string; attachmentsDir?: string },
): HistoryDeleteReconcileResult {
  const { uploadsDir, attachmentsDir } = resolveHistoryDirs(db.dbPath, opts);
  const result: HistoryDeleteReconcileResult = {
    restoredDeliverablesDirs: 0,
    purgedDeliverablesStagingDirs: 0,
    skippedConflicts: 0,
    errors: reconcileWorkspaceStaging(db, 'delete-reset'),
  };

  const sql = db.raw;
  const stmtHasIssue = sql.prepare('SELECT 1 FROM issues WHERE id = ?');

  // Older resets staged uploads without a journal. Only these legacy
  // directories need a history-presence fallback for the commit boundary.
  const hasHistory = ['issues', 'inbox', 'messages_meta', 'deliverables']
    .some(table => sql.prepare('SELECT 1 FROM ' + table + ' LIMIT 1').get());
  const reconcileRoot = (rootPath: string, kind: 'deliverables' | 'uploads' | 'attachments') => {
    const realRoot = resolveRealSafeDir(rootPath);
    if (!realRoot) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(realRoot, { withFileTypes: true });
    } catch (err) {
      result.errors.push(`scan(${realRoot}): ${err instanceof Error ? err.message : String(err)}`);
      return;
    }

    for (const entry of entries) {
      // Journal-owned reset directories must never be interpreted as issue deletions.
      if (!entry.name.startsWith('.delete-') || entry.name.startsWith('.delete-reset-')) continue;
      const stagingPath = path.join(realRoot, entry.name);
      try {
        const st = fs.lstatSync(stagingPath, { throwIfNoEntry: false });
        if (!st || st.isSymbolicLink() || !st.isDirectory()) continue;
        if (fs.realpathSync(stagingPath) !== stagingPath) continue;

        const children = fs.readdirSync(stagingPath);
        if (children.length === 0) {
          fs.rmdirSync(stagingPath);
          if (kind === 'deliverables') result.purgedDeliverablesStagingDirs += 1;
          continue;
        }

        let hasConflict = false;
        for (const childName of children) {
          if (!isSafeSingleSegment(childName) || (kind === 'uploads' && !['files', 'images'].includes(childName))
              || (kind === 'attachments' && childName.startsWith('.'))) {
            hasConflict = true;
            result.skippedConflicts += 1;
            continue;
          }
          const childPath = path.join(stagingPath, childName);
          const survives =
            kind === 'deliverables'
              ? ISSUE_DELIVERABLES_ID_RE.test(childName) && Boolean(stmtHasIssue.get(childName))
              : hasHistory;

          if (survives) {
            const targetPath = path.join(realRoot, childName);
            if (fs.lstatSync(targetPath, { throwIfNoEntry: false })) {
              hasConflict = true;
              result.skippedConflicts += 1;
            } else {
              fs.renameSync(childPath, targetPath);
              if (kind === 'deliverables') result.restoredDeliverablesDirs += 1;
            }
          } else {
            fs.rmSync(childPath, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
          }
        }

        if (!hasConflict) {
          fs.rmSync(stagingPath, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
          if (kind === 'deliverables') result.purgedDeliverablesStagingDirs += 1;
        }
      } catch (err) {
        result.errors.push(`staging(${stagingPath}): ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  };

  if (uploadsDir) reconcileRoot(uploadsDir, 'uploads');
  if (attachmentsDir) reconcileRoot(attachmentsDir, 'attachments');

  const delivRoots = new Set<string>();
  const actorRows = sql
    .prepare(`SELECT DISTINCT work_dir FROM actors WHERE kind = 'root' AND trim(work_dir) <> ''`)
    .all() as Array<{ work_dir: string }>;
  const managed = db.reportWorkspace();
  if (managed) actorRows.push({ work_dir: managed });
  for (const row of actorRows) {
    if (typeof row.work_dir !== 'string' || !path.isAbsolute(row.work_dir)) continue;
    const realWorkDir = resolveRealSafeDir(row.work_dir);
    if (!realWorkDir || isGitWorkspace(realWorkDir)) continue;
    const delivRoot = resolveRealSafeDir(path.join(realWorkDir, 'deliverables'));
    if (delivRoot) delivRoots.add(delivRoot);
  }
  if (opts?.deliverablesRoots) {
    for (const raw of opts.deliverablesRoots) {
      if (typeof raw !== 'string' || !path.isAbsolute(raw)) continue;
      const realRoot = resolveRealSafeDir(raw);
      if (realRoot) delivRoots.add(realRoot);
    }
  }
  for (const root of delivRoots) {
    reconcileRoot(root, 'deliverables');
  }

  return result;
}

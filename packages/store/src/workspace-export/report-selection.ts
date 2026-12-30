import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import {
  isBackupReportPath,
  isRelativeDeliverablePath,
  ISSUE_DELIVERABLES_ID_RE,
  readFileSafelyForUpload,
  UploadSecurityError,
  validateExistingWritableMountDirSync,
} from '../../../platform/src/index.ts';
import type { openReadOnlyDb } from '../db.ts';
import { databaseReportWorkspace } from '../host-deliverables.ts';
import {
  EMBEDDED_DELIVERABLE_RE,
  hasEmbeddedDeliverablePrefix,
  MAX_FILE_BYTES,
  relativeReport,
  resolveRealDirectoryOrNull,
  samePlatformPath,
  type BackupReportScope,
  type ExportOptions,
  type MatchReport,
} from './report-paths.ts';

// Walk only persistent coordinator directories. The index also contains old revisions,
// entity links and unrelated absolute paths. Never use it as a list of files to open.
function* reports(workDir: string, directories: Set<string>, relative = 'deliverables'): Generator<string | null> {
  const dir = path.join(workDir, relative);
  let entries: fs.Dirent[];
  try {
    const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!stat) return;
    if (!stat.isDirectory() || !samePlatformPath(fs.realpathSync(dir), dir)) { yield null; return; }
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch { yield null; return; }
  const issueFolder = ISSUE_DELIVERABLES_ID_RE.test(relative.split('/')[1] ?? '');
  for (const entry of entries) {
    if (entry.name.startsWith('.')) {
      if (issueFolder) yield null;
      continue;
    }
    const file = relative + '/' + entry.name;
    if (entry.isSymbolicLink()) { yield null; continue; }
    if (entry.isDirectory()) {
      // Non-issue directories can survive reset even when they contain no reports.
      directories.add(file);
      yield* reports(workDir, directories, file);
    } else if (issueFolder || isBackupReportPath(file)) yield file;
    else if (/\.(html?|md|markdown)$/i.test(file)) yield null;
  }
}

function registerDeliverableRefIntoScope(
  rawPath: string,
  issueIds: Set<string>,
  nonIssuePaths: Set<string>,
  nonIssueDirs: Set<string>,
  matches: MatchReport,
): void {
  const normalized = relativeReport(rawPath, matches);
  if (!normalized) return;
  const parts = normalized.split('/');
  const firstSeg = parts[1] ?? '';
  if (ISSUE_DELIVERABLES_ID_RE.test(firstSeg)) {
    issueIds.add(firstSeg);
    return;
  }
  nonIssuePaths.add(normalized);
  let cur = 'deliverables';
  for (let i = 1; i < parts.length - 1; i++) {
    cur += '/' + parts[i]!;
    nonIssueDirs.add(cur);
  }
}

function extractEmbeddedRefsIntoScope(
  text: unknown,
  issueIds: Set<string>,
  nonIssuePaths: Set<string>,
  nonIssueDirs: Set<string>,
  matches: MatchReport,
): void {
  if (typeof text !== 'string' || !hasEmbeddedDeliverablePrefix(text)) return;
  for (const match of text.matchAll(EMBEDDED_DELIVERABLE_RE)) {
    registerDeliverableRefIntoScope(match[1]!, issueIds, nonIssuePaths, nonIssueDirs, matches);
  }
}

export function queryBackupReportScope(db: ReturnType<typeof openReadOnlyDb>, matches: MatchReport): BackupReportScope {
  const issueIds = new Set<string>();
  const nonIssuePaths = new Set<string>();
  const nonIssueDirs = new Set<string>();
  for (const row of db.prepare('SELECT id FROM issues').all() as Array<{ id?: unknown }>) {
    if (typeof row.id === 'string' && ISSUE_DELIVERABLES_ID_RE.test(row.id)) {
      issueIds.add(row.id);
    }
  }
  for (const row of db
    .prepare('SELECT DISTINCT issue_id FROM actors WHERE issue_id IS NOT NULL')
    .all() as Array<{ issue_id?: unknown }>) {
    if (typeof row.issue_id === 'string' && ISSUE_DELIVERABLES_ID_RE.test(row.issue_id)) {
      issueIds.add(row.issue_id);
    }
  }
  for (const row of db.prepare('SELECT source_kind, source_id, file_path FROM deliverables').all() as Array<{
    source_kind?: unknown;
    source_id?: unknown;
    file_path?: unknown;
  }>) {
    if (row.source_kind === 'issue' && typeof row.source_id === 'string' && ISSUE_DELIVERABLES_ID_RE.test(row.source_id)) {
      issueIds.add(row.source_id);
    }
    if (typeof row.file_path === 'string') {
      registerDeliverableRefIntoScope(row.file_path, issueIds, nonIssuePaths, nonIssueDirs, matches);
    }
  }
  for (const row of db
    .prepare("SELECT body, meta FROM issues WHERE instr(body, 'deliverables') > 0 OR instr(meta, 'deliverables') > 0")
    .all() as Array<{ body?: unknown; meta?: unknown }>) {
    extractEmbeddedRefsIntoScope(row.body, issueIds, nonIssuePaths, nonIssueDirs, matches);
    extractEmbeddedRefsIntoScope(row.meta, issueIds, nonIssuePaths, nonIssueDirs, matches);
  }
  for (const row of db
    .prepare("SELECT payload FROM inbox WHERE instr(payload, 'deliverables') > 0")
    .all() as Array<{ payload?: unknown }>) {
    extractEmbeddedRefsIntoScope(row.payload, issueIds, nonIssuePaths, nonIssueDirs, matches);
  }
  for (const row of db
    .prepare("SELECT summary, meta FROM messages_meta WHERE instr(summary, 'deliverables') > 0 OR instr(meta, 'deliverables') > 0")
    .all() as Array<{ summary?: unknown; meta?: unknown }>) {
    extractEmbeddedRefsIntoScope(row.summary, issueIds, nonIssuePaths, nonIssueDirs, matches);
    extractEmbeddedRefsIntoScope(row.meta, issueIds, nonIssuePaths, nonIssueDirs, matches);
  }
  const hasCloseEvents = Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='issue_close_events'").get(),
  );
  if (hasCloseEvents) {
    for (const row of db
      .prepare("SELECT summary FROM issue_close_events WHERE instr(summary, 'deliverables') > 0")
      .all() as Array<{ summary?: unknown }>) {
      extractEmbeddedRefsIntoScope(row.summary, issueIds, nonIssuePaths, nonIssueDirs, matches);
    }
  }
  return { issueIds, nonIssuePaths, nonIssueDirs };
}

export function scopeHasNewEntries(prev: BackupReportScope, next: BackupReportScope): boolean {
  for (const id of next.issueIds) if (!prev.issueIds.has(id)) return true;
  for (const file of next.nonIssuePaths) if (!prev.nonIssuePaths.has(file)) return true;
  return false;
}

function* scopedReports(
  workDir: string,
  directories: Set<string>,
  scope: BackupReportScope,
): Generator<string | null> {
  const baseDir = path.join(workDir, 'deliverables');
  try {
    const stat = fs.lstatSync(baseDir, { throwIfNoEntry: false });
    if (!stat) return;
    if (!stat.isDirectory() || !samePlatformPath(fs.realpathSync(baseDir), baseDir)) {
      yield null;
      return;
    }
  } catch {
    yield null;
    return;
  }

  for (const issueId of scope.issueIds) {
    const issueRel = `deliverables/${issueId}`;
    const issueDir = path.join(workDir, issueRel);
    const st = fs.lstatSync(issueDir, { throwIfNoEntry: false });
    if (!st) continue;
    if (st.isSymbolicLink() || !st.isDirectory()) {
      yield null;
      continue;
    }
    directories.add(issueRel);
    yield* reports(workDir, directories, issueRel);
  }

  if (scope.nonIssuePaths.size > 0) {
    const walkNonIssue = function* (relative: string): Generator<string | null> {
      const dir = path.join(workDir, relative);
      let entries: fs.Dirent[];
      try {
        const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
        if (!stat) return;
        if (!stat.isDirectory() || !samePlatformPath(fs.realpathSync(dir), dir)) {
          yield null;
          return;
        }
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        yield null;
        return;
      }
      for (const entry of entries) {
        if (entry.name.startsWith('.')) continue;
        const file = relative + '/' + entry.name;
        if (relative === 'deliverables' && ISSUE_DELIVERABLES_ID_RE.test(entry.name)) continue;
        if (entry.isSymbolicLink()) {
          if (scope.nonIssuePaths.has(file) || scope.nonIssueDirs.has(file)) yield null;
          continue;
        }
        if (entry.isDirectory()) {
          // Record sibling directories for collision-safe renaming without descending into
          // unrelated trees outside this database's deliverable scope.
          directories.add(file);
          if (scope.nonIssueDirs.has(file)) {
            yield* walkNonIssue(file);
          }
        } else if (scope.nonIssuePaths.has(file)) {
          if (isBackupReportPath(file)) yield file;
          else if (/\.(html?|md|markdown)$/i.test(file)) yield null;
        }
      }
    };
    yield* walkNonIssue('deliverables');
  }
}

export async function selectBackupReports(
  db: ReturnType<typeof openReadOnlyDb>,
  dbPath: string,
  options: ExportOptions,
  roots: string[],
  scope: BackupReportScope,
): Promise<{
  selected: Map<string, { root: string; mtime: bigint; sha256: string }>;
  omitted: { path: string; omitted: string }[];
  complete: boolean;
  directories: Set<string>;
}> {
  let complete = true;
  const omitted: { path: string; omitted: string }[] = [];
  // As in preview, use the newest live file for a relative path.
  // A portable restore can install only one version, so flag collisions.
  const candidates = new Map<string, { root: string; mtime: bigint }>();
  const selected = new Map<string, { root: string; mtime: bigint; sha256: string }>();
  const directories = new Set<string>();
  if (!options.includeAttachments) return { selected, omitted, complete, directories };
  const hasDbScope = scope.issueIds.size > 0 || scope.nonIssuePaths.size > 0;
  const managed = databaseReportWorkspace(db, options.env);
  const managedReal = managed ? (resolveRealDirectoryOrNull(managed) ?? managed) : null;
  const dbDirReal = resolveRealDirectoryOrNull(path.dirname(path.resolve(dbPath)));
  let privateDataWorkspace: string | null = null;
  if (dbDirReal) {
    const candidate = path.join(dbDirReal, 'workspace');
    try {
      const st = fs.lstatSync(candidate, { throwIfNoEntry: false });
      if (st?.isDirectory() && !st.isSymbolicLink() && samePlatformPath(fs.realpathSync(candidate), candidate)) {
        privateDataWorkspace = candidate;
      }
    } catch { /* ignore inaccessible workspace */ }
  }
  const workDirs = new Set([
    ...(managed ? [managed] : []),
    ...roots,
    ...(options.historicalWorkFileRoots ?? []),
  ]);
  const isDbPrivateWorkDir = (dir: string): boolean => {
    if (managed && samePlatformPath(dir, managed)) return true;
    const canonicalDir = resolveRealDirectoryOrNull(dir) ?? path.resolve(dir);
    if (managedReal && samePlatformPath(canonicalDir, managedReal)) return true;
    if (privateDataWorkspace && samePlatformPath(canonicalDir, privateDataWorkspace)) return true;
    return false;
  };
  if (!hasDbScope && ![...workDirs].some(isDbPrivateWorkDir)) {
    return { selected, omitted, complete, directories };
  }
  let scanned = 0;
  for (const workDir of workDirs) {
    const dbPrivate = isDbPrivateWorkDir(workDir);
    if (!hasDbScope && !dbPrivate) continue;
    const resolvedWorkDir = resolveRealDirectoryOrNull(workDir) ?? workDir;
    const root = validateExistingWritableMountDirSync(resolvedWorkDir);
    if (!root) { complete = false; continue; }
    const scanPrivate =
      (managedReal !== null && samePlatformPath(root, managedReal)) ||
      (privateDataWorkspace !== null && samePlatformPath(root, privateDataWorkspace));
    const iter = scanPrivate ? reports(root, directories) : scopedReports(root, directories, scope);
    for (const file of iter) {
      if (++scanned % 256 === 0) await setImmediate();
      if (!file || !isBackupReportPath(file)) {
        omitted.push({ path: file && isRelativeDeliverablePath(file) ? file : '', omitted: 'unsupported' });
        continue;
      }
      let stat: fs.BigIntStats;
      try {
        stat = fs.lstatSync(path.join(root, file), { bigint: true });
        if (!stat.isFile() || stat.nlink !== 1n) throw new Error('Invalid report file');
      } catch {
        omitted.push({ path: file, omitted: 'unavailable' });
        continue;
      }
      const prev = candidates.get(file);
      if (prev) {
        complete = false;
        if (prev.mtime > stat.mtimeNs ||
            (prev.mtime === stat.mtimeNs && path.join(prev.root, file) < path.join(root, file))) continue;
      }
      candidates.set(file, { root, mtime: stat.mtimeNs });
    }
  }
  // Snapshot each winning report file's raw SHA-256 before BEGIN so mid-export
  // concurrent overwrites are detected as `omitted: 'changed'` rather than silently torn.
  let hashed = 0;
  for (const [file, info] of candidates) {
    if (++hashed % 32 === 0) await setImmediate();
    try {
      const source = path.join(info.root, file);
      if (!samePlatformPath(fs.realpathSync(source), source)) throw new Error('Report path changed');
      const { buffer } = readFileSafelyForUpload(source, {
        allowRoots: [path.join(info.root, 'deliverables')],
        maxBytes: MAX_FILE_BYTES,
      });
      const sha256 = createHash('sha256').update(buffer).digest('hex');
      selected.set(file, { ...info, sha256 });
    } catch (err) {
      omitted.push({
        path: file,
        omitted: err instanceof UploadSecurityError && err.code === 'FILE_TOO_LARGE' ? 'file_limit' : 'unavailable',
      });
    }
  }
  return { selected, omitted, complete, directories };
}

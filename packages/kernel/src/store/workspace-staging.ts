import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { KernelDb } from './db.ts';
import { reindexRestoredReports } from './search-index-writer.ts';
import { upsertKernelMeta } from './schema.ts';

type Reports = { root: string; paths: string[] };
type Operation = 'delete-reset' | 'restore';
type Directory = { parent: string; created: number };
export interface RestoreSpoolLease {
  readonly dir: string;
  readonly token: string;
}

const journalName = /^\.(delete-reset|restore)-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.journal$/;
const stagingMarkerKeyRe = /^\.(delete-reset|restore)-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const backupName = /^\.restore-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const activeRestoreTokens = new Set<string>();

export const ABANDONED_RESTORE_SPOOL_SENTINEL = '.abandoned';

export function markActiveRestoreToken(token: string): () => void {
  activeRestoreTokens.add(token);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeRestoreTokens.delete(token);
  };
}

export function canonicalizeExistingRootPrefix(targetDir: string): string {
  const resolved = path.resolve(targetDir);
  const suffix: string[] = [];
  let current = resolved;
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) return resolved;
    suffix.push(path.basename(current));
    current = parent;
  }
  try {
    const realBase = (fs.realpathSync.native ?? fs.realpathSync)(current);
    return suffix.length > 0 ? path.join(realBase, ...suffix.reverse()) : realBase;
  } catch {
    return resolved;
  }
}

function verifySamePhysicalDirectory(candidate: string): string | null {
  const lst = fs.lstatSync(candidate, { bigint: true, throwIfNoEntry: false });
  if (!lst || lst.isSymbolicLink() || !lst.isDirectory()) return null;
  let real: string;
  try {
    real = (fs.realpathSync.native ?? fs.realpathSync)(candidate);
  } catch {
    return null;
  }
  if (real === candidate) return real;
  if (real.toLowerCase() !== candidate.toLowerCase()) return null;
  const realSt = fs.lstatSync(real, { bigint: true, throwIfNoEntry: false });
  if (!realSt || realSt.isSymbolicLink() || realSt.dev !== lst.dev || realSt.ino !== lst.ino) return null;
  let cur = candidate;
  for (;;) {
    const curSt = fs.lstatSync(cur, { throwIfNoEntry: false });
    if (!curSt || curSt.isSymbolicLink()) return null;
    const next = path.dirname(cur);
    if (next === cur) break;
    cur = next;
  }
  return real;
}

export function fsyncDirBestEffort(dirPath: string): void {
  if (process.platform === 'win32') return;
  let fd = -1;
  try {
    fd = fs.openSync(dirPath, fs.constants.O_RDONLY);
    fs.fsyncSync(fd);
  } catch {
    // Some filesystems (tmpfs/overlay/FUSE) reject directory fsync with EINVAL/EBADF; ignore.
  } finally {
    if (fd >= 0) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

function unlinkNumberedSpoolPayloads(spoolDir: string): void {
  let entries: string[];
  try {
    entries = fs.readdirSync(spoolDir);
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      fs.unlinkSync(path.join(spoolDir, entry));
    } catch {
      /* ignore already-unlinked entry */
    }
  }
}

function cleanupAbandonedSpoolIfMarked(spool?: RestoreSpoolLease): void {
  if (!spool) return;
  try {
    if (fs.existsSync(path.join(spool.dir, ABANDONED_RESTORE_SPOOL_SENTINEL))) {
      fs.rmSync(spool.dir, { recursive: true, force: true });
    }
  } catch {
    /* best-effort; startup reconcile sweeps remaining inactive spools */
  }
}

function cleanupCreatedRestoreParents(parent: string, created: number): void {
  let cur = parent;
  for (let i = 0; i < created; i++) {
    try {
      fs.rmdirSync(cur);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') break;
    }
    cur = path.dirname(cur);
  }
}

function dbDir(db: KernelDb) {
  if (db.dbPath.startsWith(':') || db.dbPath.startsWith('file:')) return null;
  return canonicalizeExistingRootPrefix(path.dirname(path.resolve(db.dbPath)));
}

// Move one committed restore into view without replacing an editor's file.
// A crash between link and unlink leaves two names for the same inode.
function publish(source: string, target: string) {
  const staged = fs.lstatSync(source, { bigint: true });
  if (!staged.isFile()) throw new Error('Invalid staged workspace file');
  const live = fs.lstatSync(target, { bigint: true, throwIfNoEntry: false });
  if (!live && staged.nlink === 1n) fs.linkSync(source, target);
  else if (!live || live.dev !== staged.dev || live.ino !== staged.ino || staged.nlink !== 2n) {
    throw new Error('Workspace restore destination changed');
  }
  fs.unlinkSync(source);
}

function finishDirectory(name: string, { parent, created }: Directory, committed: boolean) {
  const dir = path.join(parent, name);
  const restore = name.startsWith('.restore-');
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!stat) {
    if (restore && !committed && created > 0) {
      cleanupCreatedRestoreParents(parent, created);
    }
    return;
  }
  if (!verifySamePhysicalDirectory(dir)) throw new Error('Workspace staging directory changed');
  // Discard an uncommitted import or a committed deletion.
  if ((restore && !committed) || (!restore && committed)) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    // Only empty directories created for this restore are eligible. Work
    // backwards so sibling stages have been removed before their ancestors.
    if (restore && created > 0) {
      cleanupCreatedRestoreParents(parent, created);
    }
    return;
  }
  for (const file of fs.readdirSync(dir)) {
    const source = path.join(dir, file);
    const target = path.join(parent, file);
    if (restore) publish(source, target);
    else {
      if (fs.lstatSync(target, { throwIfNoEntry: false })) throw new Error('Workspace reset destination changed');
      fs.renameSync(source, target);
    }
  }
  fs.rmdirSync(dir);
}

// The journal records each same-filesystem staging directory BEFORE its first
// move. Only SQLite knows whether to undo or finish the operation. Neither an
// empty history nor the surviving actor list identifies that boundary (reset
// removes non-root actors, and a portable backup may contain only files).
export function beginWorkspaceStaging(
  db: KernelDb,
  op: Operation,
  onRollback: (hook: () => void) => void,
  spool?: RestoreSpoolLease,
) {
  const name = '.' + op + '-' + randomUUID();
  const root = dbDir(db);
  const journal = root && path.join(root, name + '.journal');
  const directories = new Map<string, Directory>();
  const digest = createHash('sha256');
  let journalCreated = false;
  onRollback(() => {
    try {
      if (directories.size) finish(db, name, journal, [...directories.values()].reverse(), false);
      else if (journalCreated && journal) {
        try {
          const st = fs.lstatSync(journal, { throwIfNoEntry: false });
          if (st?.isFile() && st.nlink === 1) fs.unlinkSync(journal);
        } catch {
          // Best-effort cleanup of half-written initial journal
        }
      }
    } finally {
      cleanupAbandonedSpoolIfMarked(spool);
    }
  });

  function stagePath(file: string) {
    const rawParent = path.dirname(file);
    if (!path.isAbsolute(rawParent)) throw new Error('Invalid workspace directory');
    const missing: string[] = [];
    let existing = rawParent;
    while (op === 'restore' && !fs.lstatSync(existing, { throwIfNoEntry: false })) {
      if (path.dirname(existing) === existing) throw new Error('Missing workspace volume');
      missing.push(path.basename(existing));
      existing = path.dirname(existing);
    }
    const realExisting = verifySamePhysicalDirectory(existing);
    if (!realExisting) {
      throw new Error('Invalid workspace directory');
    }
    const orderedMissing = missing.reverse();
    const parent = orderedMissing.length > 0 ? path.join(realExisting, ...orderedMissing) : realExisting;
    const dir = path.join(parent, name);
    if (!directories.has(parent)) {
      const entry = { parent, created: orderedMissing.length };
      if (journal) {
        const line = (directories.size ? '' : JSON.stringify(path.basename(db.dbPath)) + '\n') + JSON.stringify(entry) + '\n';
        if (!directories.size) {
          try {
            fs.writeFileSync(journal, line, { flag: 'wx', mode: 0o600, flush: true });
            journalCreated = true;
          } catch (err) {
            if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') {
              journalCreated = true;
            }
            throw err;
          }
        } else {
          fs.writeFileSync(journal, line, { flag: 'a', mode: 0o600, flush: true });
        }
        digest.update(line);
      }
      directories.set(parent, entry);
      let cur = realExisting;
      for (const seg of orderedMissing) {
        cur = path.join(cur, seg);
        fs.mkdirSync(cur, { mode: 0o700 });
      }
      if (!verifySamePhysicalDirectory(parent)) throw new Error('Workspace directory changed');
      fs.mkdirSync(dir, { mode: 0o700 });
    }
    if (!verifySamePhysicalDirectory(dir)) throw new Error('Workspace staging directory changed');
    return path.join(dir, path.basename(file));
  }

  let reportsLogged = false;
  function seal(reports?: Reports) {
    // A later confirmed reset supersedes any publication that was blocked
    // by an external edit. Cancellation must commit with the reset itself.
    const cancelled = op === 'delete-reset'
      ? db.raw.prepare("DELETE FROM kernel_meta WHERE key GLOB '.restore-*' RETURNING key").all()
      : [];
    if (!directories.size && !cancelled.length) return;
    if (op === 'restore') {
      for (const parent of directories.keys()) {
        const dir = path.join(parent, name);
        if (!verifySamePhysicalDirectory(dir)) throw new Error('Workspace staging directory changed');
        const files = fs.readdirSync(dir);
        if (!files.length) throw new Error('Missing staged workspace files');
        // A later record may have made a directory at an earlier file's path.
        for (const file of files) {
          if (fs.lstatSync(path.join(parent, file), { throwIfNoEntry: false })) {
            throw new Error('Conflicting workspace backup paths');
          }
        }
        // Refuse unsupported filesystems before committing the database.
        const probe = path.join(dir, '.link-test');
        fs.linkSync(path.join(dir, files[0]!), probe);
        fs.unlinkSync(probe);
      }
    }
    // The input spool is disposable. Keep the exact set of packaged reports
    // in the digest-checked journal even after their staging directories vanish.
    if (journal && reports?.paths.length && !reportsLogged) {
      const line = JSON.stringify({ reports }) + '\n';
      fs.writeFileSync(journal, line, { flag: 'a', mode: 0o600, flush: true });
      digest.update(line);
      reportsLogged = true;
    }
    if (journal && directories.size) {
      upsertKernelMeta(db.raw, name, digest.copy().digest('hex'), Date.now());
    }
    return () => {
      try {
        // A reset may have followed this restore in the very same group commit.
        if (journal && op === 'restore' && !db.raw.prepare('SELECT 1 FROM kernel_meta WHERE key = ?').get(name)) return;
        db.syncWal?.();
        if (op === 'restore' && spool) {
          unlinkNumberedSpoolPayloads(spool.dir);
        }
        if (directories.size) finish(db, name, journal, directories.values(), true, reports);
        for (const { key } of cancelled) {
          if (root && backupName.test(String(key))) replayJournal(db, path.join(root, key + '.journal'));
        }
      } finally {
        cleanupAbandonedSpoolIfMarked(spool);
      }
    };
  }
  return { stagePath, seal };
}

function finish(db: KernelDb, name: string, journal: string | null, directories: Iterable<Directory>, committed: boolean, reports?: Reports) {
  let firstError: unknown;
  const touchedParents = new Set<string>();
  for (const entry of directories) {
    try {
      finishDirectory(name, entry, committed);
      touchedParents.add(entry.parent);
    } catch (err) {
      firstError ??= err;
    }
  }
  // Leave both the marker and journal for a retry if any directory failed.
  if (firstError) throw firstError;
  if (committed) {
    for (const parent of touchedParents) {
      fsyncDirBestEffort(parent);
    }
  }
  if (committed && reports?.paths.length) reindexRestoredReports(db.raw, reports.root, reports.paths);
  if (journal) {
    // Unlink and fsync the journal directory BEFORE removing the kernel_meta commit marker
    // so a crash between the two can never cause replayJournal to treat a committed op as uncommitted.
    try {
      fs.unlinkSync(journal);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
    }
    if (committed) {
      fsyncDirBestEffort(path.dirname(journal));
      db.raw.prepare('DELETE FROM kernel_meta WHERE key = ?').run(name);
    }
  }
}

function replayJournal(db: KernelDb, journal: string) {
  const file = path.basename(journal);
  const stat = fs.lstatSync(journal, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.nlink !== 1) return;
  const name = file.slice(0, -'.journal'.length);
  const marker = db.raw.prepare('SELECT val FROM kernel_meta WHERE key = ?').get(name);
  const data = fs.readFileSync(journal, 'utf8');
  const lines = data.split('\n');
  // An interrupted append precedes mkdir, so a partial last line owns nothing.
  lines.pop();
  if (lines.length && JSON.parse(lines.shift()!) !== path.basename(db.dbPath)) return;
  if (marker && marker.val !== createHash('sha256').update(data).digest('hex')) {
    throw new Error('Workspace staging journal changed');
  }
  let reports: Reports | undefined;
  const entries: Directory[] = [];
  for (const line of lines) {
    const entry = JSON.parse(line);
    if (entry.reports && backupName.test(name)) {
      reports = entry.reports;
      continue;
    }
    if (!path.isAbsolute(entry.parent) || path.resolve(entry.parent) !== entry.parent ||
        !Number.isSafeInteger(entry.created) || entry.created < 0 || entry.created >= entry.parent.split(path.sep).length) {
      throw new Error('Invalid workspace staging path');
    }
    entries.push(entry);
  }
  finish(db, name, journal, marker ? entries : entries.reverse(), !!marker, reports);
}

export function reconcileWorkspaceStaging(db: KernelDb, op: Operation, activeToken?: string): string[] {
  const root = dbDir(db);
  const errors: string[] = [];
  if (!root) return errors;
  const files = fs.readdirSync(root);
  if (op === 'restore') {
    // Pass 1: Remove inactive input spools first so hardlinked staged files drop to nlink === 1
    // before replayJournal publishes them.
    for (const file of files) {
      if (file === path.basename(db.dbPath)) continue;
      if (!backupName.test(file)) continue;
      const token = file.slice('.restore-'.length);
      if (token === activeToken || activeRestoreTokens.has(token)) continue;
      const spoolPath = path.join(root, file);
      try {
        if (!fs.existsSync(spoolPath + '.journal')) {
          fs.rmSync(spoolPath, { recursive: true, force: true });
        }
      } catch (err) {
        errors.push(`${file}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
  // Pass 2: Replay active staging journals.
  for (const file of files) {
    if (file === path.basename(db.dbPath)) continue;
    if (journalName.exec(file)?.[1] !== op) continue;
    const journal = path.join(root, file);
    try {
      replayJournal(db, journal);
    } catch (err) {
      errors.push(`${file}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  // Pass 3: Sweep any kernel_meta commit marker left behind if a process exited right after
  // unlinking its `.journal` and before deleting the `kernel_meta` row.
  try {
    const globPattern = `.${op}-*`;
    const rows = db.raw
      .prepare('SELECT key FROM kernel_meta WHERE key GLOB ?')
      .all(globPattern) as Array<{ key: string }>;
    for (const row of rows) {
      if (
        stagingMarkerKeyRe.test(row.key) &&
        !fs.existsSync(path.join(root, `${row.key}.journal`))
      ) {
        db.raw.prepare('DELETE FROM kernel_meta WHERE key = ?').run(row.key);
      }
    }
  } catch {
    // Best-effort sweep (read-only or uninitialized kernel_meta safe)
  }
  return errors;
}

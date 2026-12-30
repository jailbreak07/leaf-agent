import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  hashFileSafelyAsync,
  hashOpenFileAsync,
  openFileSafelyAsync,
  readFileSafelyAsync,
} from '../../../platform/src/index.ts';
import { computeSha256Async } from '../blob-store.ts';
import {
  execGitAsync,
  GIT_SYNC_MAX_BUNDLE_BYTES,
  isValidGitCommitSha,
  isValidSha256Hex,
  readGitCheckoutEol,
  rollbackGitCheckout,
  writeAllToHandleAsync,
} from '../git-sync.ts';
import { DELIVERABLE_MAX_FILE_BYTES } from '../protocol.ts';
import {
  type DeliverablesBinding,
  entryIdentity,
  type EntryIdentity,
  identityAsync,
  lstatOrNull,
  MAX_OUTPUT,
  resolveDeliverablesDirectory,
  sameEntry,
  sameFileVersion,
  stillPublished,
  type WorkspaceBinding,
  type WorkspaceStore,
} from './package.ts';

export const INLINE_UNDO_FILE_BYTES = 64 * 1024;
export const INLINE_UNDO_BATCH_BYTES = 512 * 1024;
const DELIVERABLE_BACKUP_NAME = /^\.leaf-deliv-backup-[0-9a-f-]{36}$/;
const WORKSPACE_TEMP_NAME = /^\.leaf-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const HOST_UNDO_DIR_NAME = '.leaf-host-undo';
const HOST_UNDO_BLOB_NAME = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.undo$/;
const DEFAULT_HOST_UNDO_ORPHAN_MIN_AGE_MS = 10 * 60 * 1000;
const inFlightUndoBlobs = new Set<string>();

export type RestoreLink = { target: string; temp: string; staged: fs.Stats };

// Only the tail of a publishing journal can be in this state. Until we
// checkpoint an open handle, the exclusive create can only leave an empty
// file or directory at the exact random sibling named here.
export type WorkspaceStage = {
  kind: 'stage';
  target: string;
  temp: string;
  directory: boolean;
  opened?: EntryIdentity & { size: number; sha256: string };
};

type RestoreBackup = {
  kind: 'restore_backup';
  target: string;
  backup: string;
  temp?: string;
  original: fs.Stats;
  baseSha256: string;
  // Deletions park the original without publishing a replacement.
  published?: fs.Stats;
  staged?: boolean;
  sha256?: string;
};

type RestoreBlob = {
  readonly kind: 'restore_blob';
  readonly target: string;
  readonly blobId: string;
  readonly baseSha256: string;
  readonly sizeBytes: number;
  readonly mode: number;
  readonly published?: fs.Stats;
  readonly temp?: string;
  readonly staged?: boolean;
  readonly sha256?: string;
  restoreLink?: RestoreLink;
};

export type FsRollbackOp<Data = Buffer> =
  | WorkspaceStage
  | RestoreBackup
  | RestoreBlob
  | { readonly kind: 'restore_file'; readonly target: string; readonly data: Data; readonly mode: number; readonly published?: fs.Stats; readonly temp?: string; readonly staged?: boolean; readonly sha256?: string; restoreLink?: RestoreLink }
  | { readonly kind: 'remove_file'; readonly target: string; readonly published: fs.Stats; readonly staged?: boolean; readonly sha256?: string; readonly temp?: string }
  | { readonly kind: 'restore_dir'; readonly dir: string }
  | { readonly kind: 'remove_dir'; readonly dir: string; readonly created?: EntryIdentity; readonly temp?: string };

export type HostUndo<Data = Buffer> =
  | { kind: 'git'; commit: string; head: string; branch: string }
  | { kind: 'files'; ops: FsRollbackOp<Data>[] };

export function resolveHostUndoDir(store: WorkspaceStore): string {
  return path.join(path.resolve(store.cas.rootDir), HOST_UNDO_DIR_NAME);
}

export function collectHostUndoBlobIds(undo: HostUndo<unknown> | undefined, out = new Set<string>()): Set<string> {
  if (undo?.kind !== 'files') return out;
  for (const op of undo.ops) {
    if (op.kind === 'restore_blob' && typeof op.blobId === 'string' && HOST_UNDO_BLOB_NAME.test(op.blobId)) {
      out.add(op.blobId);
    }
  }
  return out;
}

async function ensureHostUndoDirAsync(undoDir: string): Promise<string> {
  await fsp.mkdir(undoDir, { recursive: true, mode: 0o700 });
  const st = await fsp.lstat(undoDir);
  if (st.isSymbolicLink() || !st.isDirectory()) throw new Error('remote_cas_unsafe_path');
  const realDir = await fsp.realpath(undoDir);
  const realParent = await fsp.realpath(path.dirname(undoDir));
  if (realDir !== path.join(realParent, path.basename(undoDir))) throw new Error('remote_cas_unsafe_path');
  return realDir;
}

async function resolveExistingUndoDirRealAsync(undoDir: string): Promise<string | null> {
  const dirSt = await lstatOrNull(undoDir);
  if (!dirSt) return null;
  if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) throw new Error('remote_cas_unsafe_path');
  return fsp.realpath(undoDir);
}

async function resolveHostUndoBlobPathAsync(undoDir: string, blobId: string): Promise<string> {
  if (!HOST_UNDO_BLOB_NAME.test(blobId)) throw new Error('remote_cas_unsafe_path');
  const realDir = await resolveExistingUndoDirRealAsync(undoDir);
  if (!realDir) throw new Error('remote_cas_unsafe_path');
  return path.join(realDir, blobId);
}

export async function unlinkHostUndoBlobAsync(undoDir: string, blobId: string): Promise<void> {
  if (!HOST_UNDO_BLOB_NAME.test(blobId)) throw new Error('remote_cas_unsafe_path');
  const realDir = await resolveExistingUndoDirRealAsync(undoDir);
  if (!realDir) return;
  const blobPath = path.join(realDir, blobId);
  const st = await lstatOrNull(blobPath);
  if (!st) return;
  if (st.isSymbolicLink() || !st.isFile()) throw new Error('remote_cas_unsafe_path');
  await fsp.unlink(blobPath).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== 'ENOENT') throw err;
  });
}

async function copyAndHashHandleAsync(
  srcFh: fsp.FileHandle,
  dstFh: fsp.FileHandle,
  expectedSize: number,
  maxBytes: number,
  expectedSha256: string,
  makeConflict: () => Error,
): Promise<void> {
  const hash = createHash('sha256');
  const chunkSize = Math.min(Math.max(expectedSize, 4096), 256 * 1024);
  const buf = Buffer.allocUnsafe(chunkSize);
  let copiedBytes = 0;
  while (true) {
    const toRead = Math.min(chunkSize, maxBytes - copiedBytes + 1);
    const { bytesRead } = await srcFh.read(buf, 0, toRead, null);
    if (bytesRead === 0) break;
    copiedBytes += bytesRead;
    if (copiedBytes > expectedSize || copiedBytes > maxBytes) throw makeConflict();
    const slice = bytesRead === buf.length ? buf : buf.subarray(0, bytesRead);
    hash.update(slice);
    await writeAllToHandleAsync(dstFh, slice);
  }
  if (copiedBytes !== expectedSize || hash.digest('hex') !== expectedSha256) throw makeConflict();
}

export async function spillUndoBlobAsync(
  store: WorkspaceStore,
  root: string,
  target: string,
  expectedStat: fs.Stats,
  expectedSha256: string,
  expectedSize: number,
  maxBytes: number,
): Promise<string> {
  const undoDir = await ensureHostUndoDirAsync(resolveHostUndoDir(store));
  const blobId = `${randomUUID()}.undo`;
  const blobPath = path.join(undoDir, blobId);
  const conflict = () => new Error('remote_cas_workspace_conflict:' + target);
  inFlightUndoBlobs.add(blobPath);
  const openWriteFlags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0);
  try {
    const { fh: srcFh, st } = await openFileSafelyAsync(target, { allowRoots: [root], maxBytes });
    let dstFh: fsp.FileHandle | null = null;
    try {
      if (!sameFileVersion(st, expectedStat) || st.size !== expectedSize) throw conflict();
      dstFh = await fsp.open(blobPath, openWriteFlags, 0o600);
      await copyAndHashHandleAsync(srcFh, dstFh, expectedSize, maxBytes, expectedSha256, conflict);
      if (!await stillPublished(target, expectedStat)) throw conflict();
    } finally {
      await srcFh.close().catch(() => {});
      if (dstFh) await dstFh.close().catch(() => {});
    }
    return blobId;
  } catch (err) {
    await fsp.rm(blobPath, { force: true }).catch(() => {});
    throw err;
  } finally {
    inFlightUndoBlobs.delete(blobPath);
  }
}

async function streamUndoBlobToHandleAsync(
  undoDir: string,
  op: RestoreBlob,
  dstFh: fsp.FileHandle,
  conflict: () => Error,
): Promise<void> {
  if (!isValidSha256Hex(op.baseSha256) || !Number.isSafeInteger(op.sizeBytes) || op.sizeBytes < 0 ||
      op.sizeBytes > GIT_SYNC_MAX_BUNDLE_BYTES) {
    throw conflict();
  }
  let blobPath: string;
  try {
    blobPath = await resolveHostUndoBlobPathAsync(undoDir, op.blobId);
  } catch {
    throw conflict();
  }
  const openReadFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  let srcFh: fsp.FileHandle;
  try {
    srcFh = await fsp.open(blobPath, openReadFlags);
  } catch {
    throw conflict();
  }
  try {
    const st = await srcFh.stat();
    if (!st.isFile() || st.nlink !== 1 || st.size !== op.sizeBytes) throw conflict();
    await copyAndHashHandleAsync(srcFh, dstFh, op.sizeBytes, op.sizeBytes, op.baseSha256, conflict);
  } finally {
    await srcFh.close().catch(() => {});
  }
}

/** Resume the first publication's compensation after an ambiguous delivery.
 * Rebind to the verified receipt. Never trust a journal as a source of roots. */
export async function rollbackHostUndo(
  undo: HostUndo, binding: WorkspaceBinding | DeliverablesBinding, assertOwner: () => void,
  checkpoint?: (intent: RestoreLink) => void,
  store?: WorkspaceStore,
): Promise<void> {
  if (undo.kind === 'git') {
    const { commit, head, branch } = undo;
    if (!('root' in binding) || binding.worktree?.branch !== branch || binding.worktree.head !== head ||
        !isValidGitCommitSha(commit)) throw new Error('remote_cas_workspace_rebound');
    return rollbackWorktree(binding.root, branch, head, commit, assertOwner);
  }
  const root = 'root' in binding ? binding.root : (await resolveDeliverablesDirectory(binding.hostDir)).root;
  if ('root' in binding && await identityAsync(root) !== binding.identity) throw new Error('remote_cas_root_changed');
  for (const op of undo.ops) {
    const file = 'target' in op ? op.target : op.dir;
    if (op.kind === 'remove_dir' && !op.temp && 'hostDir' in binding &&
        (file === root || file === path.dirname(root))) continue;
    if (!path.resolve(file).startsWith(root + path.sep)) throw new Error('remote_cas_unsafe_path');
  }
  await rollbackFsOps(undo.ops, assertOwner, checkpoint, store);
}

// Backups survive a lost commit reply. Only a confirmed boundary may discard them.
export async function cleanupDeliverablesBackups(undo: HostUndo | undefined, binding: DeliverablesBinding): Promise<void> {
  if (undo?.kind !== 'files') return;
  const { root } = await resolveDeliverablesDirectory(binding.hostDir);
  const dirs = new Set<string>();
  for (const op of undo.ops) {
    if (op.kind !== 'restore_backup') continue;
    if (!path.resolve(op.target).startsWith(root + path.sep) ||
        await fsp.realpath(path.dirname(op.target)) !== path.dirname(op.target)) throw new Error('remote_cas_unsafe_path');
    if (await checkedBackup(op)) {
      await fsp.unlink(op.backup);
      if (!op.published) {
        for (let dir = path.dirname(op.target); dir.startsWith(root + path.sep); dir = path.dirname(dir)) {
          dirs.add(dir);
        }
      }
    }
  }
  // Only prune empty ancestors after the rollback window closes.
  for (const dir of [...dirs].sort((a, b) => b.length - a.length)) {
    try {
      if (await fsp.realpath(dir) === dir) await fsp.rmdir(dir);
    } catch (err) {
      if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes((err as NodeJS.ErrnoException).code ?? '')) throw err;
    }
  }
}

// Offloaded workspace preimages survive lost commit replies and failed rollbacks.
// Only confirmed boundaries or completed rollbacks may discard them.
export async function cleanupHostUndoBlobs(undo: HostUndo | undefined, store: WorkspaceStore): Promise<void> {
  if (undo?.kind !== 'files') return;
  const undoDir = resolveHostUndoDir(store);
  for (const op of undo.ops) {
    if (op.kind !== 'restore_blob') continue;
    await unlinkHostUndoBlobAsync(undoDir, op.blobId);
  }
}

export async function sweepOrphanHostUndoBlobs(
  store: WorkspaceStore,
  referencedBlobIds: ReadonlySet<string>,
  opts?: { minAgeMs?: number; nowMs?: number },
): Promise<number> {
  const undoDir = resolveHostUndoDir(store);
  const dirSt = await lstatOrNull(undoDir);
  if (!dirSt || dirSt.isSymbolicLink() || !dirSt.isDirectory()) return 0;
  const realDir = await fsp.realpath(undoDir);
  const minAgeMs = Math.max(0, Math.floor(opts?.minAgeMs ?? DEFAULT_HOST_UNDO_ORPHAN_MIN_AGE_MS));
  const nowMs = opts?.nowMs ?? Date.now();
  let swept = 0;
  const entries = await fsp.readdir(realDir, { withFileTypes: true }).catch(() => [] as fs.Dirent[]);
  for (const entry of entries) {
    if (!HOST_UNDO_BLOB_NAME.test(entry.name) || referencedBlobIds.has(entry.name)) continue;
    const fullPath = path.join(realDir, entry.name);
    if (inFlightUndoBlobs.has(fullPath)) continue;
    const st = await lstatOrNull(fullPath);
    if (!st || st.isSymbolicLink() || !st.isFile()) continue;
    if (nowMs - st.mtimeMs < minAgeMs) continue;
    try {
      await fsp.unlink(fullPath);
      swept += 1;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
    }
  }
  return swept;
}

async function checkedBackup(op: RestoreBackup): Promise<fs.Stats | null> {
  if (path.dirname(op.backup) !== path.dirname(op.target) || op.backup === op.target ||
      !DELIVERABLE_BACKUP_NAME.test(path.basename(op.backup))) throw new Error('remote_cas_unsafe_path');
  const st = await lstatOrNull(op.backup);
  if (st && !sameFileVersion(st, op.original)) throw new Error('remote_cas_rollback_conflict:' + op.backup);
  return st;
}

export async function rollbackWorktree(
  cwd: string, branch: string, head: string, commit: string, assertOwner: () => void,
): Promise<void> {
  assertOwner();
  const current = await cleanWorktreeHead(cwd, branch);
  if (current === head) return; // already compensated or never published
  if (current !== commit) throw new Error('remote_cas_workspace_conflict:HEAD');
  assertOwner();
  await rollbackGitCheckout(cwd, branch, commit, head, assertOwner);
}

// A process may have died in write(), before lstat or publication. Only a
// prefix of the intended CAS blob can be ours, even at the recorded inode.
async function matchesWorkspaceTemp(
  temp: string, st: fs.Stats, opened: WorkspaceStage['opened'], store?: WorkspaceStore,
): Promise<boolean> {
  if (!st.isFile() || st.nlink !== 1) return false;
  if (!opened) return st.size === 0 && (process.platform === 'win32' || !(st.mode & 0o177));
  if (!sameEntry(st, opened) || st.size > opened.size || !isValidSha256Hex(opened.sha256)) return false;
  if (!st.size) return true;
  let expected = opened.sha256;
  if (st.size < opened.size) {
    const blob = await store?.cas.get(opened.sha256);
    if (!blob || blob.data.length !== opened.size) return false;
    expected = await computeSha256Async(blob.data.subarray(0, st.size));
  }
  const fh = await fsp.open(temp, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  try {
    return sameFileVersion(await fh.stat(), st) &&
      (await hashOpenFileAsync(fh, st.size, MAX_OUTPUT, temp)).sha256 === expected;
  } finally { await fh.close(); }
}

// The WAL can contain an intent whose syscall never ran, or a completed
// operation whose acknowledgement was lost. Accept either original state or
// the exact published version. Anything else requires retaining the journal.
export async function rollbackFsOps(
  ops: readonly FsRollbackOp[], assertOwner: () => void, checkpoint?: (intent: RestoreLink) => void,
  store?: WorkspaceStore,
): Promise<void> {
  const undoDir = store ? resolveHostUndoDir(store) : undefined;
  const restoredDirs = new Set(ops.filter(o => o.kind === 'restore_dir').map(o => o.dir));
  const deletedFiles = new Set(ops.flatMap(o =>
    (o.kind === 'restore_file' || o.kind === 'restore_blob') && !o.published ? [o.target] : []));
  for (const op of [...ops].reverse()) {
    const target = 'target' in op ? op.target : op.dir;
    const dir = path.dirname(target);
    const conflict = () => new Error('remote_cas_rollback_conflict:' + target);
    let current: fs.Stats | null;
    try {
      current = await lstatOrNull(target);
    } catch (err) {
      // On a second replay of file -> directory, the original file may
      // already block the children. Its restore op still verifies the bytes.
      if ((err as NodeJS.ErrnoException).code === 'ENOTDIR' &&
          (op.kind === 'stage' || op.kind === 'remove_file' || op.kind === 'remove_dir') &&
          [...deletedFiles].some(file => target.startsWith(file + path.sep))) continue;
      throw err;
    }
    if (op.kind === 'stage' || (op.kind === 'remove_dir' && op.temp)) {
      const temp = op.temp!;
      if (path.dirname(temp) !== dir || temp === target || !WORKSPACE_TEMP_NAME.test(path.basename(temp))) throw conflict();
      const st = await lstatOrNull(temp);
      if (st) {
        if (await fsp.realpath(dir) !== dir) throw conflict();
        if (op.kind === 'remove_dir' || op.directory) {
          if (!st.isDirectory() || (op.kind === 'remove_dir' && (!op.created || !sameEntry(st, op.created))) ||
              (op.kind === 'stage' && process.platform !== 'win32' && (st.mode & 0o077))) throw conflict();
          assertOwner();
          await fsp.rmdir(temp);
        } else {
          if (!await matchesWorkspaceTemp(temp, st, op.opened, store) || !await stillPublished(temp, st)) throw conflict();
          assertOwner();
          await fsp.unlink(temp);
        }
      }
      if (op.kind === 'stage') continue;
    }
    // link(temp, target) and unlink(temp) are separate syscalls. After a
    // crash, only the journaled sibling of the exact staged inode is ours.
    const isRestorePreimage = op.kind === 'restore_file' || op.kind === 'restore_blob';
    const restore = isRestorePreimage && !op.published ? op.restoreLink : undefined;
    const link = 'published' in op && op.published && op.staged && op.temp
      ? { temp: op.temp, staged: op.published } : restore;
    if (link) {
      const name = path.basename(link.temp);
      const valid = restore ? /^\.leaf-rb-[0-9a-f-]{36}$/ : /^\.leaf-(?:deliv-)?[0-9a-f-]{36}$/;
      if (path.dirname(link.temp) !== dir || link.temp === target || !valid.test(name)) throw conflict();
      const temp = await lstatOrNull(link.temp);
      if (temp) {
        // The target may have been independently replaced since link().
        // Prove ownership of the temp separately, even for a singleton.
        const linked = current?.isFile() && current.dev === temp.dev && current.ino === temp.ino;
        if (await fsp.realpath(dir) !== dir || !temp.isFile() ||
            temp.dev !== link.staged.dev || temp.ino !== link.staged.ino ||
            temp.size !== link.staged.size || temp.mtimeMs !== link.staged.mtimeMs ||
            temp.nlink !== (linked ? 2 : 1)) throw conflict();
        if (!restore && !linked && WORKSPACE_TEMP_NAME.test(name)) {
          // Before rename/link this is the only name for the staged data.
          if (!('sha256' in op) || !op.sha256 ||
              !await matchesWorkspaceTemp(link.temp, temp, { ...entryIdentity(link.staged), size: link.staged.size, sha256: op.sha256 }) ||
              !await stillPublished(link.temp, temp)) throw conflict();
        } else if (restore && (op.kind === 'restore_file' || op.kind === 'restore_blob')) {
          const expectedSize = op.kind === 'restore_file' ? op.data.length : op.sizeBytes;
          if (temp.size !== expectedSize || (process.platform !== 'win32' && (temp.mode & 0o777) !== op.mode)) throw conflict();
          const fh = await fsp.open(link.temp, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
          try {
            const st = await fh.stat();
            const contentMatch = op.kind === 'restore_file'
              ? (await fh.readFile()).equals(op.data)
              : (await hashOpenFileAsync(fh, temp.size, op.sizeBytes, link.temp)).sha256 === op.baseSha256;
            if (st.ino !== temp.ino || st.dev !== temp.dev || st.ctimeMs !== temp.ctimeMs || !contentMatch) throw conflict();
          } finally { await fh.close(); }
        }
        assertOwner();
        await fsp.unlink(link.temp);
        if (current) current = await fsp.lstat(target);
      }
    }
    if (!current && (op.kind === 'remove_file' || op.kind === 'remove_dir')) continue;
    if (await fsp.realpath(dir) !== dir) throw conflict();
    assertOwner();
    if (op.kind === 'restore_dir') {
      if (!current) await fsp.mkdir(target, { mode: 0o700 });
      else if (!current.isDirectory()) throw conflict();
      continue;
    }
    if (op.kind === 'remove_dir') {
      if (current?.isFile() && deletedFiles.has(target)) continue;
      if (!current?.isDirectory() || (op.created && !sameEntry(current, op.created))) throw conflict();
      await fsp.rmdir(target);
      continue;
    }
    const matches = async () => {
      if (!op.published) return false;
      // The staging inode's ctime changes on link/rename. Require the
      // original payload as well as identity, then restat after hashing.
      const st = await fsp.lstat(target);
      if (!sameFileVersion(st, op.published) || await fsp.realpath(target) !== target ||
          (!op.staged && st.ctimeMs !== op.published.ctimeMs)) return false;
      if (!op.sha256) return !op.staged; // legacy completed snapshot
      const { sha256 } = await hashFileSafelyAsync(target, { allowRoots: [dir], maxBytes: DELIVERABLE_MAX_FILE_BYTES });
      return sha256 === op.sha256 && await stillPublished(target, st);
    };
    if (op.kind === 'restore_backup') {
      const backup = await checkedBackup(op);
      // The journal precedes both renames. The original may still be at
      // target, parked beside it, or already restored by a previous replay.
      const source = backup ? op.backup : target;
      const original = backup ?? current;
      if (!original || !sameFileVersion(original, op.original)) throw conflict();
      // The private dotfile is intentionally excluded from the upload path.
      const fh = await fsp.open(source, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
      try {
        if (!sameFileVersion(await fh.stat(), original) ||
            (await hashOpenFileAsync(fh, original.size, DELIVERABLE_MAX_FILE_BYTES, source)).sha256 !== op.baseSha256) throw conflict();
      } finally {
        await fh.close();
      }
      if (!await stillPublished(source, original)) throw conflict();
      if (!backup) continue;
      if (current) {
        if (!await matches() || !await stillPublished(op.backup, backup)) throw conflict();
      } else if ((op.published && !op.staged) || await lstatOrNull(target)) throw conflict();
      assertOwner();
      await fsp.rename(op.backup, target);
      continue;
    }
    if (op.kind === 'remove_file') {
      if (current?.isDirectory() && restoredDirs.has(target)) continue;
      if (!await matches()) throw conflict();
      assertOwner();
      await fsp.unlink(target);
      continue;
    }
    if (current && !await matches()) {
      if (op.kind === 'restore_file') {
        if (current.isFile() && current.nlink === 1 && current.size === op.data.length &&
            (process.platform === 'win32' || (current.mode & 0o777) === op.mode) &&
            (await readFileSafelyAsync(target, { allowRoots: [dir], maxBytes: MAX_OUTPUT })).buffer.equals(op.data)) continue;
      } else {
        if (current.isFile() && current.nlink === 1 && current.size === op.sizeBytes &&
            (process.platform === 'win32' || (current.mode & 0o777) === op.mode) &&
            (await hashFileSafelyAsync(target, { allowRoots: [dir], maxBytes: op.sizeBytes })).sha256 === op.baseSha256 &&
            await stillPublished(target, current)) continue;
      }
      throw conflict();
    }
    if (!current && op.published) throw conflict();
    if (op.kind === 'restore_blob' && !undoDir) throw new Error('remote_cas_rollback_store_missing');
    const temp = path.join(dir, '.leaf-rb-' + randomUUID());
    const fh = await fsp.open(temp, 'wx', 0o600);
    try {
      try {
        if (op.kind === 'restore_file') {
          await writeAllToHandleAsync(fh, op.data);
        } else {
          await streamUndoBlobToHandleAsync(undoDir!, op, fh, conflict);
        }
        if (process.platform !== 'win32') await fh.chmod(op.mode);
      } finally {
        await fh.close();
      }
      if (op.published) {
        if (!await matches()) throw conflict();
        assertOwner();
        await fsp.rename(temp, target);
      } else {
        op.restoreLink = { temp, target, staged: await fsp.lstat(temp) };
        checkpoint?.(op.restoreLink);
        assertOwner();
        await fsp.link(temp, target);
      }
    } finally {
      await fsp.rm(temp, { force: true });
    }
  }
}

export async function cleanWorktreeHead(cwd: string, branch: string, signal?: AbortSignal): Promise<string> {
  if (!(await fsp.lstat(path.join(cwd, '.git'))).isFile()) throw new Error('remote_cas_workspace_conflict:worktree');
  const checkoutEol = await readGitCheckoutEol({ cwd, signal });
  const git = (...args: string[]) => execGitAsync(args, { cwd, checkoutEol, signal });
  if ((await git('symbolic-ref', 'HEAD')).trim() !== 'refs/heads/' + branch ||
      (await git('status', '--porcelain', '--untracked-files=all'))) {
    throw new Error('remote_cas_workspace_conflict:worktree');
  }
  const head = (await git('rev-parse', '--verify', 'HEAD')).trim();
  if (!isValidGitCommitSha(head)) throw new Error('remote_cas_workspace_rebound');
  return head;
}

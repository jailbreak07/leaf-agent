import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { isPathWithinOrEqual, isSensitiveFilePath } from '../../../platform/src/index.ts';
import {
  computeSha256,
  computeSha256Async,
  type LocalCasBlobStore,
  sleepWithAbort,
} from '../blob-store.ts';
import { formatRemoteCasUploadError, isRetryableCasPushError } from '../cas-http-client.ts';
import { sanitizeOutboundText } from '../guardrails/index.ts';
import {
  DELIVERABLE_CHUNK_BYTES,
  DELIVERABLE_LEGACY_SINGLE_BLOB_BYTES,
  DELIVERABLE_MAX_CHUNKS,
  DELIVERABLE_MAX_FILE_BYTES,
  DELIVERABLE_MAX_TOTAL_BYTES,
  ignoreWorkspaceEntry,
  type RemoteDeliverableArtifact,
} from '../protocol.ts';
import {
  classifyWorkspaceSymlink,
  extractPermissionDeniedCode,
  type GitWorkspaceFileState,
  isExcludedBuildArtifactPath,
  isExplicitOutputAncestor,
  isExplicitOutputPath,
  isSafeWorkspaceRelPath,
  MAX_ENTRIES,
  MAX_FILES,
  MAX_OUTPUT,
  maybeYieldEventLoop,
  O_NOFOLLOW_SYNC,
  putBlobAsync,
  readVerifiedRegularFileAsync,
  type WorkspaceSymlinkInfo,
} from './package.ts';

const MAX_SNAPSHOT_BYTES = 2 * MAX_OUTPUT;

export type DeliverableBases = ReadonlyMap<string, { sha256: string; sizeBytes: number }>;
export type DeliverableArtifact = RemoteDeliverableArtifact;

export interface CollectDeliverablesOptions {
  readonly singleBlobMaxBytes?: number;
  readonly chunkBytes?: number;
  readonly maxFileBytes?: number;
  readonly maxTotalBytes?: number;
  /**
   * When true, isolate per-file read/safety/upload failures and retry transient CAS PUT errors
   * instead of aborting the turn or dropping sibling valid deliverables.
   */
  readonly resilient?: boolean;
}

const DELIVERABLE_SCRATCH_BASENAMES = new Set(['.ds_store', 'thumbs.db', 'desktop.ini']);
const DELIVERABLE_SCRATCH_EXTENSIONS = new Set([
  '.py', '.pyc', '.pyo', '.pyd',
  '.sh', '.bash', '.zsh', '.fish', '.ps1', '.bat', '.cmd',
  '.rb', '.pl', '.php',
  '.log', '.tmp', '.temp', '.swp', '.swo', '.bak', '.orig',
  '.part', '.partial', '.crdownload', '.pid', '.lck', '.lock',
  '.o', '.obj', '.rlib', '.rmeta', '.class',
]);
const DELIVERABLE_ROTATED_LOG_RE = /\.log\.\d+(?:\.gz)?$/i;

export type SkippedDeliverableReason = 'disallowed_path' | 'scratch_file';

export function classifySkippedDeliverablePath(
  relPath: string,
  targetAbs: string,
  canonicalRoot: string,
  hasBase = false,
): SkippedDeliverableReason | null {
  if (!isSafeWorkspaceRelPath(relPath) || isSensitiveFilePath(targetAbs, { workFileRoots: [canonicalRoot] }).blocked) {
    return 'disallowed_path';
  }
  if (hasBase) return null;
  const baseName = path.posix.basename(relPath);
  const lowerBase = baseName.toLowerCase();
  if (
    DELIVERABLE_SCRATCH_BASENAMES.has(lowerBase) ||
    baseName.startsWith('.#') ||
    (baseName.startsWith('#') && baseName.endsWith('#')) ||
    baseName.endsWith('~') ||
    DELIVERABLE_ROTATED_LOG_RE.test(lowerBase)
  ) {
    return 'scratch_file';
  }
  const ext = path.posix.extname(lowerBase);
  return ext && DELIVERABLE_SCRATCH_EXTENSIONS.has(ext) ? 'scratch_file' : null;
}

export type Snapshot = {
  canonicalRoot: string;
  files: Map<string, GitWorkspaceFileState>;
  skipped: Set<string>;
  symlinks: Map<string, WorkspaceSymlinkInfo>;
};

export interface GitWorkspaceArtifact {
  readonly path: string;
  readonly action: 'added' | 'modified' | 'deleted';
  readonly sha256: string | null;
  readonly sizeBytes: number;
  readonly baseSha256?: string;
  readonly baseExecutable?: boolean;
  readonly executable?: boolean;
}

function describeArtifact(name: string, bytes: number): string {
  return `${JSON.stringify(sanitizeOutboundText(name))} (${bytes} bytes, ${(bytes / 1024 / 1024).toFixed(2)} MiB)`;
}

export class SnapshotTooLargeError extends Error {
  constructor(
    scope: 'file' | 'snapshot' | 'changes' | 'artifacts',
    name: string,
    size: number,
    limit: number,
    used = 0,
    prior: readonly { path: string; sizeBytes: number }[] = [],
  ) {
    let largest: (typeof prior)[number] | undefined;
    for (const entry of prior) {
      if (entry.sizeBytes > (largest?.sizeBytes ?? 0)) largest = entry;
    }
    super(scope === 'artifacts'
      ? `remote_cas_snapshot_too_large: ${scope} ${size} > ${limit} files at ${JSON.stringify(sanitizeOutboundText(name))}`
      : `remote_cas_snapshot_too_large: ${scope} ${used + size} > ${limit} bytes at ${describeArtifact(name, size)}`
      + (largest ? `, largest prior change ${describeArtifact(largest.path, largest.sizeBytes)}` : ''));
  }
}

export interface GitWorkspaceOmittedUntracked {
  readonly path: string;
  readonly sizeBytes: number;
  readonly reason: string;
}

export function formatUntrackedOmissionWarning(
  omitted: readonly GitWorkspaceOmittedUntracked[],
  committedPreserved: boolean,
): string {
  const examples = omitted
    .slice(0, 3)
    .map((entry) => entry.sizeBytes > 0 ? describeArtifact(entry.path, entry.sizeBytes) : `${JSON.stringify(sanitizeOutboundText(entry.path))} (${entry.reason})`);
  const suffix = omitted.length > 3 ? ` (+${omitted.length - 3} more)` : '';
  const tail = committedPreserved ? '; committed Git changes preserved' : '';
  return `remote_cas_untracked_truncated: omitted ${omitted.length} untracked artifact(s): ${examples.join(', ')}${suffix}${tail}`;
}

export interface UploadWorkspaceChangesOptions {
  readonly onSymlink?: (info: WorkspaceSymlinkInfo) => void;
  readonly rejectUnsafeSymlinks?: boolean;
  readonly explicitOutputPaths?: readonly string[];
}

function openVerifiedRegularFileSync(target: string, stat: fs.Stats, label = target): { fd: number; mode: number } {
  const fd = fs.openSync(target, fs.constants.O_RDONLY | O_NOFOLLOW_SYNC | (fs.constants.O_NONBLOCK ?? 0));
  try {
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino || opened.nlink !== 1 || opened.size !== stat.size) {
      const detail = !opened.isFile()
        ? 'not_regular_file'
        : opened.size !== stat.size
          ? `size ${stat.size} -> ${opened.size}`
          : opened.ino !== stat.ino || opened.dev !== stat.dev
            ? 'inode_replaced'
            : `nlink=${opened.nlink}`;
      throw new Error(`remote_cas_artifact_changed:file_changed:${sanitizeOutboundText(label)} (${detail})`);
    }
    return { fd, mode: opened.mode };
  } catch (err) {
    fs.closeSync(fd);
    throw err;
  }
}

function readVerifiedRegularFileSync(target: string, stat: fs.Stats, label = target): { data: Buffer; mode: number } {
  const { fd, mode } = openVerifiedRegularFileSync(target, stat, label);
  try {
    const data = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < data.length) {
      const count = fs.readSync(fd, data, offset, data.length - offset, null);
      if (!count) {
        throw new Error(`remote_cas_artifact_changed:file_changed:${sanitizeOutboundText(label)} (truncated at ${offset}/${data.length} bytes)`);
      }
      offset += count;
    }
    const finalSize = fs.fstatSync(fd).size;
    if (finalSize !== data.length) {
      throw new Error(`remote_cas_artifact_changed:file_changed:${sanitizeOutboundText(label)} (size changed ${data.length} -> ${finalSize})`);
    }
    return { data, mode };
  } finally {
    fs.closeSync(fd);
  }
}

function streamVerifiedRegularFileSync(
  target: string,
  stat: fs.Stats,
  chunkBytes: number,
  label: string,
  onFullChunk?: (chunk: Buffer) => void,
): { sha256: string; sizeBytes: number } {
  const { fd } = openVerifiedRegularFileSync(target, stat, label);
  try {
    const hash = createHash('sha256');
    const buf = Buffer.allocUnsafe(Math.min(Math.max(stat.size, 1), chunkBytes));
    let totalRead = 0;
    while (totalRead < stat.size) {
      const toRead = Math.min(buf.length, stat.size - totalRead);
      let filled = 0;
      while (filled < toRead) {
        const count = fs.readSync(fd, buf, filled, toRead - filled, null);
        if (!count) {
          throw new Error(`remote_cas_artifact_changed:file_changed:${sanitizeOutboundText(label)} (truncated at ${totalRead + filled}/${stat.size} bytes)`);
        }
        filled += count;
        if (!onFullChunk) break;
      }
      const slice = filled === buf.length ? buf : buf.subarray(0, filled);
      hash.update(slice);
      onFullChunk?.(slice);
      totalRead += filled;
    }
    const finalSize = fs.fstatSync(fd).size;
    if (finalSize !== totalRead) {
      throw new Error(`remote_cas_artifact_changed:file_changed:${sanitizeOutboundText(label)} (size changed ${totalRead} -> ${finalSize})`);
    }
    return { sha256: hash.digest('hex'), sizeBytes: totalRead };
  } finally {
    fs.closeSync(fd);
  }
}

function walkWorkspaceFiles(
  root: string,
  canonicalRoot: string,
  visitFile: (name: string, target: string, stat: fs.Stats) => void,
  opts?: {
    readonly rejectUnsafeSymlinks?: boolean;
    readonly explicitOutputPaths?: readonly string[];
    readonly onUnsafeEntry?: (name: string, reason: string) => void;
  },
) {
  const skipped = new Set<string>();
  const symlinks = new Map<string, WorkspaceSymlinkInfo>();
  let entries = MAX_ENTRIES;
  const pending = [''];
  const handleSymlink = (name: string, target: string) => {
    const info = classifyWorkspaceSymlink(target, name, canonicalRoot);
    symlinks.set(name, info);
    if (!info.safe && opts?.rejectUnsafeSymlinks) {
      throw new Error(`remote_cas_unsafe_artifact:${name}:${info.kind} (${info.reason})`);
    }
    skipped.add(name);
  };
  const failOrSkipUnsafe = (name: string, reason: string, errToThrow: unknown): void => {
    if (opts?.onUnsafeEntry) {
      opts.onUnsafeEntry(name, reason);
      skipped.add(name);
      return;
    }
    throw errToThrow;
  };
  while (pending.length) {
    const relative = pending.pop()!;
    const dir = path.join(root, relative);
    const isTopLevel = relative === '';
    let dirStat: fs.Stats;
    let dirReal: string;
    try {
      dirStat = fs.lstatSync(dir);
      dirReal = fs.realpathSync.native(dir);
    } catch (err) {
      const permCode = extractPermissionDeniedCode(err);
      if (!isTopLevel && permCode) {
        opts?.onUnsafeEntry?.(relative, `unreadable_dir:${permCode}`);
        skipped.add(relative);
        continue;
      }
      throw err;
    }
    if (!dirStat.isDirectory() || dirReal !== path.join(canonicalRoot, relative)) {
      throw new Error('remote_cas_unsafe_directory');
    }
    let handle: fs.Dir;
    try {
      handle = fs.opendirSync(dir);
    } catch (err) {
      const permCode = extractPermissionDeniedCode(err);
      if (!isTopLevel && permCode) {
        opts?.onUnsafeEntry?.(relative, `unreadable_dir:${permCode}`);
        skipped.add(relative);
        continue;
      }
      throw err;
    }
    try {
      for (let entry = handle.readSync(); entry; entry = handle.readSync()) {
        if (--entries < 0) throw new Error('remote_cas_snapshot_too_many_entries');
        const name = relative ? `${relative}/${entry.name}` : entry.name;
        const isDir = entry.isDirectory();
        if (ignoreWorkspaceEntry(entry.name, isDir)) {
          const explicitlyAllowed = entry.name.toLowerCase() !== '.git' && (
            isDir
              ? isExplicitOutputAncestor(name, opts?.explicitOutputPaths)
              : isExplicitOutputPath(name, opts?.explicitOutputPaths)
          );
          if (!explicitlyAllowed) {
            skipped.add(name);
            continue;
          }
        }
        if (!isDir && isExcludedBuildArtifactPath(name, opts?.explicitOutputPaths)) {
          skipped.add(name);
          continue;
        }
        const target = path.join(root, name);
        if (entry.isSymbolicLink()) {
          handleSymlink(name, target);
          continue;
        }
        if (name.includes('\\') || name.includes('\uFFFD') || /^[A-Za-z]:/.test(name) || Buffer.byteLength(name) > 1024) {
          failOrSkipUnsafe(name, 'invalid_artifact_path', new Error('remote_cas_invalid_artifact_path'));
          continue;
        }
        let stat: fs.Stats;
        try {
          stat = fs.lstatSync(target);
        } catch (err) {
          const permCode = extractPermissionDeniedCode(err);
          if (permCode) {
            opts?.onUnsafeEntry?.(name, `stat_failed:${permCode}`);
            skipped.add(name);
            continue;
          }
          failOrSkipUnsafe(name, `stat_failed:${(err as NodeJS.ErrnoException).code ?? 'error'}`, err);
          continue;
        }
        if (stat.isSymbolicLink()) {
          handleSymlink(name, target);
          continue;
        }
        if (stat.isDirectory()) {
          pending.push(name);
          continue;
        }
        if (!stat.isFile()) {
          failOrSkipUnsafe(
            name,
            'non_regular_file',
            new Error(`remote_cas_unsafe_artifact:${name}:non_regular_file (special files such as FIFOs or sockets cannot be synced; remove or move outside the workspace)`),
          );
          continue;
        }
        if (stat.nlink !== 1) {
          failOrSkipUnsafe(
            name,
            `hardlink(nlink=${stat.nlink})`,
            new Error(`remote_cas_unsafe_artifact:${name}:hardlink (nlink=${stat.nlink}; replace hardlink with an independent regular file or move to an ignored build directory)`),
          );
          continue;
        }
        let realTarget: string;
        try {
          realTarget = fs.realpathSync.native(target);
        } catch (err) {
          failOrSkipUnsafe(name, `realpath_failed:${(err as NodeJS.ErrnoException).code ?? 'error'}`, err);
          continue;
        }
        if (realTarget !== path.join(canonicalRoot, name)) {
          failOrSkipUnsafe(
            name,
            'realpath_escape',
            new Error(`remote_cas_unsafe_artifact:${name}:realpath_escape (resolved path escapes workspace root)`),
          );
          continue;
        }
        visitFile(name, target, stat);
      }
    } finally {
      handle.closeSync();
    }
  }
  return { skipped, symlinks };
}

export function pruneUnlistedWorkspaceFiles(root: string, targets: ReadonlySet<string>): void {
  const canonicalRoot = fs.realpathSync.native(root);
  walkWorkspaceFiles(root, canonicalRoot, (_name, target) => {
    if (targets.has(target)) return;
    try {
      fs.unlinkSync(target);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (process.platform !== 'win32' && (code === 'EACCES' || code === 'EPERM')) {
        const parent = path.dirname(target);
        if (isPathWithinOrEqual(parent, canonicalRoot)) {
          try {
            const pst = fs.lstatSync(parent);
            if (!pst.isSymbolicLink() && pst.isDirectory() && (pst.mode & 0o700) !== 0o700) {
              fs.chmodSync(parent, (pst.mode & 0o777) | 0o700);
            }
          } catch { /* retry unlink to surface underlying error */ }
        }
        fs.unlinkSync(target);
        return;
      }
      throw err;
    }
  });
}

export function snapshotWorkspace(
  root: string,
  canonicalRoot = fs.realpathSync.native(root),
  visit?: (name: string, state: GitWorkspaceFileState, data: Buffer) => void,
  opts?: { readonly rejectUnsafeSymlinks?: boolean; readonly explicitOutputPaths?: readonly string[] },
): Snapshot {
  const files = new Map<string, GitWorkspaceFileState>();
  let remaining = MAX_SNAPSHOT_BYTES;
  const unreadableSkipped: string[] = [];
  const { skipped, symlinks } = walkWorkspaceFiles(root, canonicalRoot, (name, target, stat) => {
    if (stat.size > MAX_OUTPUT) throw new SnapshotTooLargeError('file', name, stat.size, MAX_OUTPUT);
    if (stat.size > remaining) {
      throw new SnapshotTooLargeError('snapshot', name, stat.size, MAX_SNAPSHOT_BYTES, MAX_SNAPSHOT_BYTES - remaining);
    }
    let data: Buffer;
    let mode: number;
    try {
      ({ data, mode } = readVerifiedRegularFileSync(target, stat, name));
    } catch (err) {
      if (extractPermissionDeniedCode(err)) {
        unreadableSkipped.push(name);
        return;
      }
      throw err;
    }
    remaining -= data.length;
    const state: GitWorkspaceFileState = {
      sha256: computeSha256(data),
      ...(process.platform !== 'win32' ? { executable: (mode & 0o111) !== 0 } : {}),
    };
    files.set(name, state);
    visit?.(name, state, data);
  }, opts);
  for (const name of unreadableSkipped) skipped.add(name);
  return { canonicalRoot, files, skipped, symlinks };
}

export async function syncArtifactBlobsToRemote(
  store: LocalCasBlobStore,
  uploads: ReadonlySet<string>,
  artifacts: readonly { path: string; sha256: string | null }[],
  signal: AbortSignal,
  deferUpload: boolean,
): Promise<void> {
  if (deferUpload || uploads.size === 0) return;
  signal.throwIfAborted();
  try {
    if (!(await store.syncManyToRemote(uploads, { signal }))) throw new Error('remote_sync_unavailable');
  } catch (cause) {
    const failedSha = (cause as { sha256?: string } | null)?.sha256 ?? uploads.values().next().value!;
    const failedPath = artifacts.find((entry) => entry.sha256 === failedSha)?.path;
    throw new Error(formatRemoteCasUploadError('artifact', failedSha, cause, failedPath), { cause });
  }
}

async function walkWorkspaceFilesAsync(
  root: string,
  canonicalRoot: string,
  visitFile: (name: string, target: string, stat: fs.Stats) => Promise<void> | void,
  opts?: {
    readonly rejectUnsafeSymlinks?: boolean;
    readonly explicitOutputPaths?: readonly string[];
    readonly onUnsafeEntry?: (name: string, reason: string) => void;
    readonly signal?: AbortSignal;
  },
): Promise<{ skipped: Set<string>; symlinks: Map<string, WorkspaceSymlinkInfo> }> {
  const skipped = new Set<string>();
  const symlinks = new Map<string, WorkspaceSymlinkInfo>();
  let entries = MAX_ENTRIES;
  let lastYieldMs = performance.now();
  const pending = [''];
  const handleSymlink = (name: string, target: string) => {
    const info = classifyWorkspaceSymlink(target, name, canonicalRoot);
    symlinks.set(name, info);
    if (!info.safe && opts?.rejectUnsafeSymlinks) {
      throw new Error(`remote_cas_unsafe_artifact:${name}:${info.kind} (${info.reason})`);
    }
    skipped.add(name);
  };
  const failOrSkipUnsafe = (name: string, reason: string, errToThrow: unknown): void => {
    if (opts?.onUnsafeEntry) {
      opts.onUnsafeEntry(name, reason);
      skipped.add(name);
      return;
    }
    throw errToThrow;
  };
  while (pending.length) {
    opts?.signal?.throwIfAborted();
    const relative = pending.pop()!;
    const dir = path.join(root, relative);
    const isTopLevel = relative === '';
    let dirStat: fs.Stats;
    let dirReal: string;
    try {
      dirStat = await fsp.lstat(dir);
      dirReal = await fsp.realpath(dir);
    } catch (err) {
      const permCode = extractPermissionDeniedCode(err);
      if (!isTopLevel && permCode) {
        opts?.onUnsafeEntry?.(relative, `unreadable_dir:${permCode}`);
        skipped.add(relative);
        continue;
      }
      throw err;
    }
    if (!dirStat.isDirectory() || dirReal !== path.join(canonicalRoot, relative)) {
      throw new Error('remote_cas_unsafe_directory');
    }
    let handle: fs.Dir;
    try {
      handle = await fsp.opendir(dir);
    } catch (err) {
      const permCode = extractPermissionDeniedCode(err);
      if (!isTopLevel && permCode) {
        opts?.onUnsafeEntry?.(relative, `unreadable_dir:${permCode}`);
        skipped.add(relative);
        continue;
      }
      throw err;
    }
    try {
      for await (const entry of handle) {
        opts?.signal?.throwIfAborted();
        if (--entries < 0) throw new Error('remote_cas_snapshot_too_many_entries');
        lastYieldMs = await maybeYieldEventLoop(lastYieldMs);
        const name = relative ? `${relative}/${entry.name}` : entry.name;
        const isDir = entry.isDirectory();
        if (ignoreWorkspaceEntry(entry.name, isDir)) {
          const explicitlyAllowed = entry.name.toLowerCase() !== '.git' && (
            isDir
              ? isExplicitOutputAncestor(name, opts?.explicitOutputPaths)
              : isExplicitOutputPath(name, opts?.explicitOutputPaths)
          );
          if (!explicitlyAllowed) {
            skipped.add(name);
            continue;
          }
        }
        if (!isDir && isExcludedBuildArtifactPath(name, opts?.explicitOutputPaths)) {
          skipped.add(name);
          continue;
        }
        const target = path.join(root, name);
        if (entry.isSymbolicLink()) {
          handleSymlink(name, target);
          continue;
        }
        if (name.includes('\\') || name.includes('\uFFFD') || /^[A-Za-z]:/.test(name) || Buffer.byteLength(name) > 1024) {
          failOrSkipUnsafe(name, 'invalid_artifact_path', new Error('remote_cas_invalid_artifact_path'));
          continue;
        }
        let stat: fs.Stats;
        try {
          stat = await fsp.lstat(target);
        } catch (err) {
          const permCode = extractPermissionDeniedCode(err);
          if (permCode) {
            opts?.onUnsafeEntry?.(name, `stat_failed:${permCode}`);
            skipped.add(name);
            continue;
          }
          failOrSkipUnsafe(name, `stat_failed:${(err as NodeJS.ErrnoException).code ?? 'error'}`, err);
          continue;
        }
        if (stat.isSymbolicLink()) {
          handleSymlink(name, target);
          continue;
        }
        if (stat.isDirectory()) {
          pending.push(name);
          continue;
        }
        if (!stat.isFile()) {
          failOrSkipUnsafe(
            name,
            'non_regular_file',
            new Error(`remote_cas_unsafe_artifact:${name}:non_regular_file (special files such as FIFOs or sockets cannot be synced; remove or move outside the workspace)`),
          );
          continue;
        }
        if (stat.nlink !== 1) {
          failOrSkipUnsafe(
            name,
            `hardlink(nlink=${stat.nlink})`,
            new Error(`remote_cas_unsafe_artifact:${name}:hardlink (nlink=${stat.nlink}; replace hardlink with an independent regular file or move to an ignored build directory)`),
          );
          continue;
        }
        let realTarget: string;
        try {
          realTarget = await fsp.realpath(target);
        } catch (err) {
          failOrSkipUnsafe(name, `realpath_failed:${(err as NodeJS.ErrnoException).code ?? 'error'}`, err);
          continue;
        }
        if (realTarget !== path.join(canonicalRoot, name)) {
          failOrSkipUnsafe(
            name,
            'realpath_escape',
            new Error(`remote_cas_unsafe_artifact:${name}:realpath_escape (resolved path escapes workspace root)`),
          );
          continue;
        }
        await visitFile(name, target, stat);
        lastYieldMs = await maybeYieldEventLoop(lastYieldMs);
      }
    } finally {
      await handle.close().catch(() => {});
    }
  }
  return { skipped, symlinks };
}

async function snapshotWorkspaceAsync(
  root: string,
  canonicalRoot: string,
  visit?: (name: string, state: GitWorkspaceFileState, data: Buffer) => Promise<void> | void,
  opts?: {
    readonly rejectUnsafeSymlinks?: boolean;
    readonly explicitOutputPaths?: readonly string[];
    readonly signal?: AbortSignal;
  },
): Promise<Snapshot> {
  const files = new Map<string, GitWorkspaceFileState>();
  let remaining = MAX_SNAPSHOT_BYTES;
  const unreadableSkipped: string[] = [];
  const { skipped, symlinks } = await walkWorkspaceFilesAsync(root, canonicalRoot, async (name, target, stat) => {
    if (stat.size > MAX_OUTPUT) throw new SnapshotTooLargeError('file', name, stat.size, MAX_OUTPUT);
    if (stat.size > remaining) {
      throw new SnapshotTooLargeError('snapshot', name, stat.size, MAX_SNAPSHOT_BYTES, MAX_SNAPSHOT_BYTES - remaining);
    }
    let data: Buffer;
    let mode: number;
    try {
      ({ data, mode } = await readVerifiedRegularFileAsync(target, stat, name, opts?.signal));
    } catch (err) {
      if (extractPermissionDeniedCode(err)) {
        unreadableSkipped.push(name);
        return;
      }
      throw err;
    }
    remaining -= data.length;
    const state: GitWorkspaceFileState = {
      sha256: await computeSha256Async(data),
      ...(process.platform !== 'win32' ? { executable: (mode & 0o111) !== 0 } : {}),
    };
    files.set(name, state);
    if (visit) await visit(name, state, data);
  }, opts);
  for (const name of unreadableSkipped) skipped.add(name);
  return { canonicalRoot, files, skipped, symlinks };
}

export async function uploadWorkspaceChanges(
  root: string,
  before: Snapshot,
  store: LocalCasBlobStore,
  signal: AbortSignal,
  deferUpload = false,
  opts?: UploadWorkspaceChangesOptions,
): Promise<GitWorkspaceArtifact[]> {
  const artifacts: GitWorkspaceArtifact[] = [];
  const uploads = new Set<string>();
  let remaining = MAX_OUTPUT;
  const after = await snapshotWorkspaceAsync(root, before.canonicalRoot, async (name, state, data) => {
    signal.throwIfAborted();
    const { sha256 } = state;
    const base = before.files.get(name);
    if (base?.sha256 === sha256 && base.executable === state.executable) return;
    if (data.length > remaining) {
      throw new SnapshotTooLargeError('changes', name, data.length, MAX_OUTPUT, MAX_OUTPUT - remaining, artifacts);
    }
    remaining -= data.length;
    if (!uploads.has(sha256)) {
      await putBlobAsync(store, data);
      uploads.add(sha256);
    }
    artifacts.push({
      path: name, ...state, sizeBytes: data.length,
      ...(base ? { action: 'modified', baseSha256: base.sha256 } : { action: 'added' }),
    });
  }, {
    signal,
    ...(opts?.rejectUnsafeSymlinks ? { rejectUnsafeSymlinks: true } : {}),
    ...(opts?.explicitOutputPaths ? { explicitOutputPaths: opts.explicitOutputPaths } : {}),
  });
  if (opts?.onSymlink) {
    for (const info of after.symlinks.values()) opts.onSymlink(info);
  }
  for (const [name, { sha256: baseSha256 }] of before.files) {
    if (after.files.has(name)) continue;
    let prefix = name;
    while (!after.skipped.has(prefix) && prefix.includes('/')) prefix = path.posix.dirname(prefix);
    if (!after.skipped.has(prefix)) artifacts.push({ path: name, action: 'deleted', baseSha256, sha256: null, sizeBytes: 0 });
  }
  await syncArtifactBlobsToRemote(store, uploads, artifacts, signal, deferUpload);
  signal.throwIfAborted();
  return artifacts.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
}

export function deliverablesUnchanged(dir: string, bases: DeliverableBases): boolean {
  try {
    if (!bases.size) return fs.readdirSync(dir).length === 0;
    let matched = 0;
    const { skipped } = walkWorkspaceFiles(dir, fs.realpathSync.native(dir), (name, target, stat) => {
      const base = bases.get(name);
      if (base && base.sizeBytes === stat.size &&
          streamVerifiedRegularFileSync(target, stat, DELIVERABLE_CHUNK_BYTES, name).sha256 === base.sha256) matched++;
      else throw new Error(`remote_cas_artifact_changed:file_changed:${sanitizeOutboundText(name)}`);
    });
    return !skipped.size && matched === bases.size;
  } catch {
    return false;
  }
}

export interface CollectedDeliverables {
  deliverables: DeliverableArtifact[];
  deletedDeliverables?: { path: string; baseSha256: string }[];
  overflow?: { message: string; omitted: { path: string; sizeBytes: number }[] };
  warning?: string;
}

function missingDeliverable(dir: string, name: string): boolean {
  let target = dir;
  for (const part of name.split('/')) {
    target = path.join(target, part);
    const stat = fs.lstatSync(target, { throwIfNoEntry: false });
    if (!stat) return true;
    if (!stat.isDirectory()) return false;
  }
  return false;
}

export async function collectDeliverables(
  dir: string,
  store: LocalCasBlobStore,
  signal: AbortSignal,
  deferUpload = false,
  bases: DeliverableBases = new Map(),
  opts?: CollectDeliverablesOptions,
): Promise<CollectedDeliverables> {
  const maxFileBytes = Math.max(1, Math.trunc(opts?.maxFileBytes ?? DELIVERABLE_MAX_FILE_BYTES));
  const maxTotalBytes = Math.max(1, Math.trunc(opts?.maxTotalBytes ?? DELIVERABLE_MAX_TOTAL_BYTES));
  const singleBlobMaxBytes = Math.min(
    DELIVERABLE_LEGACY_SINGLE_BLOB_BYTES,
    Math.max(1, Math.trunc(opts?.singleBlobMaxBytes ?? DELIVERABLE_LEGACY_SINGLE_BLOB_BYTES)),
  );
  const chunkBytes = Math.min(
    DELIVERABLE_LEGACY_SINGLE_BLOB_BYTES,
    Math.max(1, Math.trunc(opts?.chunkBytes ?? DELIVERABLE_CHUNK_BYTES)),
  );
  const files: { name: string; target: string; stat: fs.Stats }[] = [];
  const omitted: { path: string; sizeBytes: number }[] = [];
  const skipReasons: string[] = [];
  const missing = new Map(bases);
  const rootExists = !!fs.lstatSync(dir, { throwIfNoEntry: false });
  if (rootExists) {
    const canonicalDir = fs.realpathSync.native(dir);
    walkWorkspaceFiles(
      dir,
      canonicalDir,
      (name, target, stat) => {
        missing.delete(name);
        const skipKind = classifySkippedDeliverablePath(name, target, canonicalDir, bases.has(name));
        if (skipKind) {
          omitted.push({ path: sanitizeOutboundText(name), sizeBytes: stat.size });
          skipReasons.push(`${skipKind}:${sanitizeOutboundText(name, 120)}`);
          return;
        }
        files.push({ name, target, stat });
      },
      opts?.resilient
        ? {
            onUnsafeEntry: (name, reason) => {
              missing.delete(name);
              omitted.push({ path: sanitizeOutboundText(name), sizeBytes: 0 });
              skipReasons.push(`${reason}:${sanitizeOutboundText(name, 120)}`);
            },
          }
        : undefined,
    );
  }
  const deletedDeliverables = Array.from(missing, ([relPath, base]) => ({ path: relPath, baseSha256: base.sha256 }))
    .filter(entry => !rootExists || missingDeliverable(dir, entry.path));
  files.sort((a, b) => a.stat.size - b.stat.size || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  const deliverables: DeliverableArtifact[] = [];
  const uploads = new Set<string>();
  let remaining = maxTotalBytes;
  let total = 0;
  let sizeOrCountOverflow = false;
  for (const { name, target, stat } of files) {
    signal.throwIfAborted();
    const base = bases.get(name);
    const needsChunking = stat.size > singleBlobMaxBytes;
    let data: Buffer | undefined;
    let sha256: string | undefined;
    try {
      if (base && stat.size === base.sizeBytes) {
        if (needsChunking) {
          if (streamVerifiedRegularFileSync(target, stat, chunkBytes, name).sha256 === base.sha256) continue;
        } else {
          data = readVerifiedRegularFileSync(target, stat, name).data;
          sha256 = computeSha256(data);
          if (base.sha256 === sha256) continue;
        }
      }
      total += stat.size;
      const estimatedChunks = needsChunking ? Math.ceil(stat.size / chunkBytes) : 0;
      if (deliverables.length >= MAX_FILES || stat.size > maxFileBytes ||
          stat.size > remaining || (needsChunking && estimatedChunks > DELIVERABLE_MAX_CHUNKS)) {
        sizeOrCountOverflow = true;
        omitted.push({ path: sanitizeOutboundText(name), sizeBytes: stat.size });
        continue;
      }
      if (needsChunking) {
        const chunks: string[] = [];
        const staged = streamVerifiedRegularFileSync(target, stat, chunkBytes, name, (chunk) => {
          const chunkSha = store.putSync(chunk).sha256;
          chunks.push(chunkSha);
          uploads.add(chunkSha);
        });
        remaining -= staged.sizeBytes;
        deliverables.push({
          path: name, sha256: staged.sha256, sizeBytes: staged.sizeBytes, chunks,
          ...(base ? { baseSha256: base.sha256 } : {}),
        });
      } else {
        if (!data || !sha256) {
          data = readVerifiedRegularFileSync(target, stat, name).data;
          sha256 = computeSha256(data);
        }
        remaining -= data.length;
        if (!uploads.has(sha256)) {
          store.putSync(data);
          uploads.add(sha256);
        }
        deliverables.push({ path: name, sha256, sizeBytes: data.length, ...(base ? { baseSha256: base.sha256 } : {}) });
      }
    } catch (readErr) {
      if (!opts?.resilient || signal.aborted) throw readErr;
      omitted.push({ path: sanitizeOutboundText(name), sizeBytes: stat.size });
      skipReasons.push(sanitizeOutboundText(readErr instanceof Error ? readErr.message : String(readErr), 180));
    }
  }
  const uploadWarnings: string[] = [];
  if (!deferUpload && uploads.size > 0) {
    signal.throwIfAborted();
    const uploaded = new Set<string>();
    const uploadOmissions: { path: string; sizeBytes: number }[] = [];
    const omittedRawPaths = new Set<string>();
    const maxAttempts = opts?.resilient ? 3 : 1;
    for (const deliverable of deliverables) {
      const digests = deliverable.chunks?.length ? deliverable.chunks : [deliverable.sha256];
      const pending = digests.filter((sha) => !uploaded.has(sha));
      if (!pending.length) continue;
      let lastErr: unknown;
      let synced = false;
      for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        signal.throwIfAborted();
        try {
          if (!await store.syncManyToRemote(pending, { signal })) throw new Error('remote_sync_unavailable');
          for (const sha of pending) uploaded.add(sha);
          synced = true;
          break;
        } catch (cause) {
          if (signal.aborted) throw cause;
          lastErr = cause;
          if (attempt + 1 < maxAttempts && isRetryableCasPushError(cause, signal)) {
            const retryAfter = (cause as { retryAfterMs?: unknown } | null)?.retryAfterMs;
            const backoffMs = typeof retryAfter === 'number' && Number.isFinite(retryAfter) && retryAfter > 0
              ? Math.min(2_000, Math.trunc(retryAfter))
              : 250 * 2 ** attempt;
            await sleepWithAbort(backoffMs, signal);
            continue;
          }
          break;
        }
      }
      if (!synced) {
        const status = (lastErr as { status?: unknown } | null)?.status;
        const code = (lastErr as { code?: unknown } | null)?.code;
        const failedSha = (lastErr as { sha256?: string } | null)?.sha256 ?? pending[0]!;
        const formattedErr = formatRemoteCasUploadError('deliverable', failedSha, lastErr, deliverable.path);
        const perFileRejection = status === 400 || status === 413 || status === 415 || status === 422 || code === 'ERR_BUFFER_TOO_LARGE';
        if (!opts?.resilient && !perFileRejection) throw new Error(formattedErr, { cause: lastErr });
        uploadOmissions.push({ path: sanitizeOutboundText(deliverable.path), sizeBytes: deliverable.sizeBytes });
        omittedRawPaths.add(deliverable.path);
        uploadWarnings.push(formattedErr);
      }
    }
    if (omittedRawPaths.size > 0) {
      for (let i = deliverables.length - 1; i >= 0; i -= 1) {
        if (omittedRawPaths.has(deliverables[i]!.path)) deliverables.splice(i, 1);
      }
      omitted.push(...uploadOmissions);
    }
  }
  signal.throwIfAborted();
  deliverables.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  const safeDeletedDeliverables = omitted.length ? [] : deletedDeliverables;
  const result: CollectedDeliverables = {
    deliverables,
    ...(safeDeletedDeliverables.length ? { deletedDeliverables: safeDeletedDeliverables } : {}),
  };
  if (!omitted.length) return result;

  const examples = omitted.slice(-3).reverse().map(file => describeArtifact(file.path, file.sizeBytes));
  const detailSuffixParts: string[] = [];
  if (uploadWarnings.length > 0) detailSuffixParts.push(uploadWarnings.slice(0, 2).join('; '));
  if (skipReasons.length > 0) detailSuffixParts.push(`skipped(${skipReasons.slice(0, 3).join(', ')})`);
  const detailSuffix = detailSuffixParts.length > 0 ? `: ${detailSuffixParts.join('; ')}` : '';
  const reason = uploadWarnings.length > 0
    ? 'deliverable upload failed'
    : !sizeOrCountOverflow && skipReasons.length > 0
      ? 'skipped disallowed/scratch deliverables'
      : deliverables.length >= MAX_FILES
        ? `deliverables ${deliverables.length + omitted.length} > ${MAX_FILES} files`
        : total > maxTotalBytes
          ? `deliverables ${total} > ${maxTotalBytes} bytes`
          : `deliverables file exceeds ${maxFileBytes} bytes`;
  return { ...result, overflow: { message: `${reason}, omitted ${omitted.length}: ${examples.join(', ')}${detailSuffix}`, omitted } };
}

export async function fetchMissingCasBlobsAsync(
  shas: Iterable<string>,
  blobBuffers: ReadonlyMap<string, Buffer>,
  blobStore: LocalCasBlobStore,
  signal: AbortSignal,
): Promise<Map<string, { data: Buffer } | null> | undefined> {
  const missing: string[] = [];
  const seen = new Set<string>();
  for (const sha of shas) {
    if (!blobBuffers.has(sha) && !seen.has(sha)) {
      seen.add(sha);
      missing.push(sha);
    }
  }
  return missing.length > 0 && !signal.aborted
    ? await blobStore.getMany(missing, { signal })
    : undefined;
}

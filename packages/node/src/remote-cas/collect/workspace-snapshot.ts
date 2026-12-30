import fs from 'node:fs';
import path from 'node:path';
import { isPathWithinOrEqual } from '../../../../platform/src/index.ts';
import {
  computeSha256,
  computeSha256Async,
  type LocalCasBlobStore,
} from '../../blob-store.ts';
import { formatRemoteCasUploadError } from '../../cas-http-client.ts';
import {
  extractPermissionDeniedCode,
  type GitWorkspaceFileState,
  MAX_OUTPUT,
  putBlobAsync,
  readVerifiedRegularFileAsync,
} from '../package.ts';
import {
  type GitWorkspaceArtifact,
  MAX_SNAPSHOT_BYTES,
  type Snapshot,
  SnapshotTooLargeError,
  type UploadWorkspaceChangesOptions,
} from './contracts.ts';
import {
  readVerifiedRegularFileSync,
  walkWorkspaceFiles,
  walkWorkspaceFilesAsync,
} from './workspace-walk.ts';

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

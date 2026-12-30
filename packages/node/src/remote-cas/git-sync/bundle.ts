import { createHash } from 'node:crypto';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { LocalCasBlobStore } from '../../blob-store.ts';
import {
  createShallowGitBundleAsync,
  execGitAsync,
  GIT_SYNC_MAX_BUNDLE_CHUNKS,
  isValidGitCommitSha,
  writeAllToHandleAsync,
} from '../../git-sync.ts';
import type { GitSyncManifest } from '../../protocol.ts';
import { touchCasBlob } from '../refs.ts';

const MAX_BASE_BUNDLE_CACHE_ENTRIES = 128;
const MAX_GIT_BUNDLE_HEADER_BYTES = 1024 * 1024;

export interface BaseBundleCacheEntry {
  readonly bundleSha256?: string;
  readonly bundleChunks?: readonly string[];
  readonly sizeBytes: number;
}

export type BaseBundleBuildResult =
  | { readonly drifted: true }
  | { readonly drifted: false; readonly entry: BaseBundleCacheEntry };

interface BaseBundleCacheState {
  readonly entries: Map<string, BaseBundleCacheEntry>;
  readonly inFlight: Map<string, Promise<BaseBundleBuildResult>>;
}

const baseBundleCacheByStore = new WeakMap<LocalCasBlobStore, BaseBundleCacheState>();

function getBaseBundleCacheState(cas: LocalCasBlobStore): BaseBundleCacheState {
  let state = baseBundleCacheByStore.get(cas);
  if (!state) {
    state = { entries: new Map(), inFlight: new Map() };
    baseBundleCacheByStore.set(cas, state);
  }
  return state;
}

function setBaseBundleCacheEntry(state: BaseBundleCacheState, key: string, entry: BaseBundleCacheEntry): void {
  state.entries.delete(key);
  state.entries.set(key, entry);
  while (state.entries.size > MAX_BASE_BUNDLE_CACHE_ENTRIES) {
    const oldestKey = state.entries.keys().next().value;
    if (oldestKey === undefined) break;
    state.entries.delete(oldestKey);
  }
}

export function raceWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(new Error('git_sync_aborted'));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error('git_sync_aborted'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (val) => {
        signal.removeEventListener('abort', onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

export async function resolveGitCommonDir(root: string, signal?: AbortSignal): Promise<string> {
  try {
    const raw = (await execGitAsync(['rev-parse', '--git-common-dir'], { cwd: root, signal })).trim();
    if (raw) {
      const abs = path.isAbsolute(raw) ? raw : path.resolve(root, raw);
      return await fsp.realpath(abs);
    }
  } catch {
    // Fall back to canonical worktree root if common-dir lookup fails.
  }
  return root;
}

export function computeGitRepoKey(gitCommonDir: string): string {
  return createHash('sha256').update(gitCommonDir, 'utf8').digest('hex').slice(0, 32);
}

/**
 * Checks whether every boundary commit of `prevCommit..baseCommit` is `prevCommit` itself.
 * When a `--no-ff` merge pulls in a sibling branch forked from an ancestor earlier than
 * `prevCommit`, `git bundle create prevCommit..HEAD` emits that earlier ancestor as an
 * additional prerequisite (`-<ancestor>`), which a depth-1 shallow remote mirror lacks.
 */
export async function hasOnlySingleBoundaryCommit(
  root: string,
  prevCommit: string,
  baseCommit: string,
  signal?: AbortSignal,
): Promise<boolean> {
  const out = await execGitAsync(['rev-list', '--boundary', `${prevCommit}..${baseCommit}`], {
    cwd: root,
    signal,
  });
  for (const line of out.split(/\r?\n/)) {
    if (!line.startsWith('-')) continue;
    const sha = line.slice(1).trim().toLowerCase();
    if (!isValidGitCommitSha(sha) || sha !== prevCommit) {
      return false;
    }
  }
  return true;
}

/**
 * Parses prerequisite commit SHAs (`-<sha>`) from a Git v2/v3 bundle header.
 * Returns `null` if the header cannot be parsed cleanly so callers fail safe to a base bundle.
 */
export async function readGitBundlePrerequisites(bundlePath: string): Promise<string[] | null> {
  const fh = await fsp.open(bundlePath, 'r');
  try {
    const chunks: Buffer[] = [];
    const buf = Buffer.alloc(64 * 1024);
    let totalBytes = 0;
    let combined = Buffer.alloc(0);
    let headerEnd = -1;
    while (totalBytes < MAX_GIT_BUNDLE_HEADER_BYTES) {
      const { bytesRead } = await fh.read(buf, 0, buf.length, totalBytes);
      if (bytesRead === 0) break;
      chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
      totalBytes += bytesRead;
      combined = Buffer.concat(chunks);
      headerEnd = combined.indexOf('\n\n');
      if (headerEnd !== -1) break;
    }
    if (headerEnd === -1) return null;
    const headerText = combined.subarray(0, headerEnd).toString('utf8');
    const prerequisites: string[] = [];
    for (const rawLine of headerText.split('\n')) {
      const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
      if (!line.startsWith('-')) continue;
      const sha = line.slice(1).split(/\s+/)[0]?.toLowerCase() ?? '';
      if (!isValidGitCommitSha(sha)) return null;
      prerequisites.push(sha);
    }
    return prerequisites;
  } finally {
    await fh.close();
  }
}

export interface BundleStorageConfig {
  readonly cas: LocalCasBlobStore;
  readonly maxBundleBytes: number;
  readonly singleBundleMaxBytes: number;
  readonly bundleChunkBytes: number;
  readonly signal?: AbortSignal;
}

export async function storeBundleInCasAsync(
  bundlePath: string,
  config: BundleStorageConfig,
  precheckedSizeBytes?: number,
): Promise<BaseBundleCacheEntry> {
  const { cas, maxBundleBytes, singleBundleMaxBytes, bundleChunkBytes, signal } = config;
  signal?.throwIfAborted();
  const sizeBytes = precheckedSizeBytes ?? (await fsp.stat(bundlePath)).size;
  if (sizeBytes > maxBundleBytes) {
    throw new Error(`remote_cas_git_sync_bundle_too_large:${sizeBytes}`);
  }
  if (sizeBytes <= singleBundleMaxBytes) {
    const bundleBuf = await fsp.readFile(bundlePath);
    if (bundleBuf.byteLength > maxBundleBytes) {
      throw new Error(`remote_cas_git_sync_bundle_too_large:${bundleBuf.byteLength}`);
    }
    if (bundleBuf.byteLength <= singleBundleMaxBytes) {
      const sha256 = (await cas.put(bundleBuf)).sha256;
      return { bundleSha256: sha256, sizeBytes: bundleBuf.byteLength };
    }
  }
  const estimatedChunks = Math.ceil(sizeBytes / bundleChunkBytes);
  if (estimatedChunks > GIT_SYNC_MAX_BUNDLE_CHUNKS) {
    throw new Error(`remote_cas_git_sync_bundle_too_large:${sizeBytes}`);
  }
  const chunks: string[] = [];
  let totalBytes = 0;
  const fh = await fsp.open(bundlePath, 'r');
  try {
    const readBuf = Buffer.allocUnsafe(bundleChunkBytes);
    while (true) {
      signal?.throwIfAborted();
      let filled = 0;
      while (filled < bundleChunkBytes) {
        const { bytesRead } = await fh.read(readBuf, filled, bundleChunkBytes - filled, null);
        if (bytesRead === 0) break;
        filled += bytesRead;
      }
      if (filled === 0) break;
      totalBytes += filled;
      if (totalBytes > maxBundleBytes) {
        throw new Error(`remote_cas_git_sync_bundle_too_large:${totalBytes}`);
      }
      if (chunks.length >= GIT_SYNC_MAX_BUNDLE_CHUNKS) {
        throw new Error(`remote_cas_git_sync_bundle_too_large:${totalBytes}`);
      }
      // Copy slice before passing to async CAS put so next iteration's readBuf reuse cannot mutate it.
      const chunkCopy = Buffer.from(readBuf.subarray(0, filled));
      const sha256 = (await cas.put(chunkCopy)).sha256;
      chunks.push(sha256);
    }
  } finally {
    await fh.close().catch(() => {});
  }
  if (chunks.length === 0) {
    throw new Error('git_sync_cmd_failed: empty git bundle');
  }
  return { bundleChunks: chunks, sizeBytes: totalBytes };
}

export type IncrementalBundleResult =
  | { readonly status: 'drifted' }
  | { readonly status: 'fallback_to_base' }
  | { readonly status: 'packed'; readonly entry: BaseBundleCacheEntry };

export async function packIncrementalBundleAsync(input: {
  readonly root: string;
  readonly baseCommit: string;
  readonly parentCommit: string | undefined;
  readonly bundleRange: string;
  readonly storage: BundleStorageConfig;
  readonly signal?: AbortSignal;
  readonly onBundleCreate?: (mode: 'shallow' | 'full' | 'incremental') => void;
}): Promise<IncrementalBundleResult> {
  const { root, baseCommit, parentCommit, bundleRange, storage, signal, onBundleCreate } = input;
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-git-sync-'));
  try {
    onBundleCreate?.('incremental');
    const bundlePath = path.join(tmpDir, 'sync.bundle');
    await execGitAsync(['bundle', 'create', bundlePath, bundleRange], { cwd: root, signal });
    // Verify bundle HEAD matches pinned baseCommit before trusting/reading bytes.
    const headsOut = (await execGitAsync(['bundle', 'list-heads', bundlePath], { cwd: root, signal })).trim();
    const bundleHead = headsOut.split(/\s+/)[0]?.toLowerCase();
    if (bundleHead !== baseCommit) {
      return { status: 'drifted' };
    }
    // Defense-in-depth: ensure the packed bundle requires no prerequisite other than parentCommit
    // (a depth-1 shallow remote mirror only guarantees parentCommit, not earlier merge ancestors).
    const prerequisites = await readGitBundlePrerequisites(bundlePath);
    if (!prerequisites || !parentCommit || prerequisites.some((sha) => sha !== parentCommit)) {
      return { status: 'fallback_to_base' };
    }
    // Stat/stream before reading into memory to prevent OOM on oversized bundles.
    const entry = await storeBundleInCasAsync(bundlePath, { ...storage, signal });
    return { status: 'packed', entry };
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

export async function resolveOrBuildBaseBundleAsync(input: {
  readonly root: string;
  readonly gitCommonDir: string;
  readonly baseCommit: string;
  readonly isShallowBundle: boolean;
  readonly exclusiveBundleBuild?: boolean;
  readonly storage: BundleStorageConfig;
  readonly signal?: AbortSignal;
  readonly onBundleCreate?: (mode: 'shallow' | 'full' | 'incremental') => void;
}): Promise<BaseBundleBuildResult> {
  const { root, gitCommonDir, baseCommit, isShallowBundle, exclusiveBundleBuild, storage, signal, onBundleCreate } = input;
  const { cas, maxBundleBytes, singleBundleMaxBytes, bundleChunkBytes } = storage;
  const cacheState = getBaseBundleCacheState(cas);

  // Shared per-repo (gitCommonDir) base bundle cache: new workers/worktrees on the same
  // repository & commit reuse the cached CAS bundle without re-running git pack/bundle.
  const cacheKey = `${gitCommonDir}\0${baseCommit}\0${isShallowBundle ? 'shallow' : 'full'}\0${singleBundleMaxBytes}\0${bundleChunkBytes}`;
  const cached = cacheState.entries.get(cacheKey);
  const cachedShas = cached
    ? (cached.bundleSha256 ? [cached.bundleSha256] : [...(cached.bundleChunks ?? [])])
    : [];
  let cachedAllPresent = cached !== undefined && cachedShas.length > 0;
  if (cachedAllPresent) {
    for (const sha of cachedShas) {
      if (!(await cas.stat(sha))) {
        cachedAllPresent = false;
        break;
      }
    }
  }
  if (cached && cachedAllPresent) {
    setBaseBundleCacheEntry(cacheState, cacheKey, cached);
    if (cached.sizeBytes > maxBundleBytes) {
      throw new Error(`remote_cas_git_sync_bundle_too_large:${cached.sizeBytes}`);
    }
    // Refresh mtime on cache hit so Kernel CAS GC cannot unlink a reused bundle
    // that was originally packed near the 30-minute unreferenced grace boundary.
    for (const sha of cachedShas) {
      touchCasBlob(cas, sha);
    }
    return { drifted: false, entry: cached };
  }

  if (cached) cacheState.entries.delete(cacheKey);
  const inFlightKey = `${cacheKey}\0${maxBundleBytes}`;
  let buildPromise = cacheState.inFlight.get(inFlightKey);
  if (!buildPromise) {
    buildPromise = (async (): Promise<BaseBundleBuildResult> => {
      const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-git-sync-'));
      try {
        // A shared build must survive cancellation of one waiter. A worker
        // has no other waiters and drains its temporary files before reuse.
        const buildSignal = exclusiveBundleBuild ? signal : undefined;
        const bundlePath = path.join(tmpDir, 'sync.bundle');
        let precheckedSizeBytes: number | undefined;
        if (isShallowBundle) {
          onBundleCreate?.('shallow');
          precheckedSizeBytes = (await createShallowGitBundleAsync({
            cwd: root,
            baseCommit,
            bundlePath,
            maxBundleBytes,
            signal: buildSignal,
          })).sizeBytes;
        } else {
          onBundleCreate?.('full');
          await execGitAsync(['bundle', 'create', bundlePath, 'HEAD'], { cwd: root, signal: buildSignal });
          const headsOut = (await execGitAsync(['bundle', 'list-heads', bundlePath], { cwd: root, signal: buildSignal })).trim();
          const bundleHead = headsOut.split(/\s+/)[0]?.toLowerCase();
          if (bundleHead !== baseCommit) {
            return { drifted: true };
          }
        }
        const entry = await storeBundleInCasAsync(bundlePath, { ...storage, signal: buildSignal }, precheckedSizeBytes);
        setBaseBundleCacheEntry(cacheState, cacheKey, entry);
        return { drifted: false, entry };
      } finally {
        await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
      }
    })();
    cacheState.inFlight.set(inFlightKey, buildPromise);
    void buildPromise.finally(() => {
      if (cacheState.inFlight.get(inFlightKey) === buildPromise) {
        cacheState.inFlight.delete(inFlightKey);
      }
    }).catch(() => {});
  }
  return exclusiveBundleBuild ? await buildPromise : await raceWithSignal(buildPromise, signal);
}

export async function resolveBlobBufferAsync(
  sha256: string,
  blobBuffers: ReadonlyMap<string, Buffer>,
  blobStore: LocalCasBlobStore,
  signal?: AbortSignal,
): Promise<Buffer> {
  const cached = blobBuffers.get(sha256);
  if (cached) return cached;
  const fetched = blobStore.getSync(sha256) ?? (await blobStore.get(sha256, signal ? { signal } : undefined));
  if (!fetched) throw new Error(`remote_cas_blob_missing:${sha256}`);
  return fetched.data;
}

export interface BundleMaterializer {
  readonly hasBundle: boolean;
  readonly bundlePath: string;
  readonly isMaterialized: () => boolean;
  readonly materializeIfNeeded: () => Promise<void>;
}

export function createBundleMaterializer(input: {
  readonly gitSync: GitSyncManifest;
  readonly bundlePath: string;
  readonly maxBundleBytes: number;
  readonly blobBuffers: ReadonlyMap<string, Buffer>;
  readonly blobStore: LocalCasBlobStore;
  readonly signal: AbortSignal;
}): BundleMaterializer {
  const { gitSync, bundlePath, maxBundleBytes, blobBuffers, blobStore, signal } = input;
  const hasBundle = Boolean(gitSync.bundleSha256 || gitSync.bundleChunks?.length);
  let materialized = false;

  const materializeIfNeeded = async (): Promise<void> => {
    if (!hasBundle || materialized) return;
    if (gitSync.bundleBytes !== undefined && gitSync.bundleBytes > maxBundleBytes) {
      throw new Error(`remote_cas_git_sync_bundle_too_large:${gitSync.bundleBytes}`);
    }
    if (gitSync.bundleSha256) {
      const bundleBuf = await resolveBlobBufferAsync(gitSync.bundleSha256, blobBuffers, blobStore, signal);
      if (bundleBuf.byteLength > maxBundleBytes) {
        throw new Error(`remote_cas_git_sync_bundle_too_large:${bundleBuf.byteLength}`);
      }
      await fsp.writeFile(bundlePath, bundleBuf, { mode: 0o600 });
      materialized = true;
    } else if (gitSync.bundleChunks?.length) {
      if (gitSync.bundleChunks.length > GIT_SYNC_MAX_BUNDLE_CHUNKS) {
        throw new Error(`remote_cas_git_sync_bundle_too_large:${gitSync.bundleBytes ?? gitSync.bundleChunks.length}`);
      }
      const fh = await fsp.open(bundlePath, 'w', 0o600);
      let totalBytes = 0;
      try {
        for (const chunkSha of gitSync.bundleChunks) {
          signal.throwIfAborted();
          const chunkBuf = await resolveBlobBufferAsync(chunkSha, blobBuffers, blobStore, signal);
          totalBytes += chunkBuf.byteLength;
          if (totalBytes > maxBundleBytes) throw new Error(`remote_cas_git_sync_bundle_too_large:${totalBytes}`);
          await writeAllToHandleAsync(fh, chunkBuf, {
            shortWriteError: 'git_sync_cmd_failed: short write while materializing git bundle',
          });
        }
      } finally {
        await fh.close().catch(() => {});
      }
      if (gitSync.bundleBytes !== undefined && totalBytes !== gitSync.bundleBytes) {
        throw new Error(`remote_cas_git_sync_bundle_size_mismatch:${totalBytes}:${gitSync.bundleBytes}`);
      }
      materialized = true;
    }
  };

  return {
    hasBundle,
    bundlePath,
    isMaterialized: () => materialized,
    materializeIfNeeded,
  };
}

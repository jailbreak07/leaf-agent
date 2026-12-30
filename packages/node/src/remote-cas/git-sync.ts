import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { isPathWithinOrEqual, readFileSafelyAsync } from '../../../platform/src/index.ts';
import type { LocalCasBlobStore } from '../blob-store.ts';
import {
  assertNotSymlinkChainSync,
  assertSafeGitPatch,
  assertSafeGitRelPath,
  createShallowGitBundleAsync,
  execGitAsync,
  execGitBufferAsync,
  GIT_SYNC_BUNDLE_CHUNK_BYTES,
  GIT_SYNC_LEGACY_SINGLE_BUNDLE_BYTES,
  GIT_SYNC_MAX_BUNDLE_BYTES,
  GIT_SYNC_MAX_BUNDLE_CHUNKS,
  GIT_SYNC_MAX_PATCH_BYTES,
  GIT_SYNC_MAX_UNTRACKED_BYTES,
  GIT_SYNC_MAX_UNTRACKED_FILES,
  isValidGitCommitSha,
  readGitCheckoutEol,
  writeAllToHandleAsync,
} from '../git-sync.ts';
import { sanitizeOutboundText } from '../guardrails/index.ts';
import type { GitSyncManifest, GitSyncUntrackedFile } from '../protocol.ts';
import { normalizeExtractedTreePermissionsSync } from '../tar-command.ts';
import {
  fetchMissingCasBlobsAsync,
  formatUntrackedOmissionWarning,
  type GitWorkspaceOmittedUntracked,
} from './collect.ts';
import {
  allowed,
  assertSafeRemoteWorkspaceRoot,
  classifyWorkspaceSymlink,
  extractPermissionDeniedCode,
  identityAsync,
  isExcludedBuildArtifactPath,
  type WorkspaceStore,
  type WorkspaceSymlinkInfo,
} from './package.ts';
import { touchCasBlob } from './refs.ts';

export interface PackageGitWorkspaceResult {
  readonly binding: { root: string; identity: string };
  readonly gitCommonDir: string;
  readonly gitSync: GitSyncManifest & { branch?: string; head?: string; repoKey?: string };
  readonly skippedSymlinks?: WorkspaceSymlinkInfo[];
  readonly omittedUntracked?: GitWorkspaceOmittedUntracked[];
  readonly workspaceWarning?: string;
}

export interface PackageGitWorkspaceOptions {
  readonly lastSyncedCommit?: string;
  /**
   * Optional list of recent commits confirmed present in the target node's shared
   * bare-repo pool for this repository (ordered most-recent first). Allows cross-worker
   * incremental bundles even when a new `(actorId, issueId)` workspace starts fresh.
   */
  readonly syncedCommits?: readonly string[];
  readonly signal?: AbortSignal;
  /** A single-job worker owns its entire CAS instance, including the base bundle build. */
  readonly exclusiveBundleBuild?: boolean;
  /**
   * When true (default), non-incremental base bundles pack only the depth-1 snapshot at `HEAD`
   * instead of full Git history, avoiding the 32 MiB cap on large/long-lived repositories.
   * Set to `false` only when full commit history is explicitly required.
   */
  readonly shallow?: boolean;
  readonly maxBundleBytes?: number;
  /** Max size of a single unchunked `bundleSha256` blob before switching to `bundleChunks` (default 32 MiB). */
  readonly singleBundleMaxBytes?: number;
  /** Chunk size when splitting large bundles into `bundleChunks` CAS blobs (default 8 MiB, max 32 MiB). */
  readonly bundleChunkBytes?: number;
  readonly maxUntrackedFiles?: number;
  readonly maxUntrackedBytes?: number;
  /** Explicit relative output paths/prefixes allowed inside heavy build dirs (e.g. `target/release/app`). */
  readonly explicitOutputPaths?: readonly string[];
  /** Test hook invoked after bundle/diff packaging and before final HEAD drift verification. */
  readonly onBeforeHeadVerify?: (attempt: number, baseCommit: string) => Promise<void> | void;
  /** Test/telemetry hook invoked whenever a new git bundle is actually built (not served from cache). */
  readonly onBundleCreate?: (mode: 'shallow' | 'full' | 'incremental') => void;
}

const MAX_GIT_HEAD_DRIFT_RETRIES = 3;
const MAX_BASE_BUNDLE_CACHE_ENTRIES = 128;

interface BaseBundleCacheEntry {
  readonly bundleSha256?: string;
  readonly bundleChunks?: readonly string[];
  readonly sizeBytes: number;
}

type BaseBundleBuildResult =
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

function raceWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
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
async function hasOnlySingleBoundaryCommit(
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

const MAX_GIT_BUNDLE_HEADER_BYTES = 1024 * 1024;

/**
 * Parses prerequisite commit SHAs (`-<sha>`) from a Git v2/v3 bundle header.
 * Returns `null` if the header cannot be parsed cleanly so callers fail safe to a base bundle.
 */
async function readGitBundlePrerequisites(bundlePath: string): Promise<string[] | null> {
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

/**
 * Asynchronously packages a Git repository root using shallow/cached base `git bundle` or
 * incremental `git bundle` + uncommitted binary patch + `.gitignore`-respecting untracked files.
 * Returns `null` when `dir` is not a Git repository root or has no `HEAD` commit so callers
 * can fall back to `packageWorkspaceAsync`.
 */
export async function packageGitWorkspace(
  store: WorkspaceStore,
  dir: string,
  opts?: PackageGitWorkspaceOptions,
): Promise<PackageGitWorkspaceResult | null> {
  assertSafeRemoteWorkspaceRoot(dir);
  if (!path.isAbsolute(dir)) return null;
  let dirStat: fs.Stats;
  try {
    dirStat = await fsp.lstat(dir);
  } catch {
    return null;
  }
  if (!dirStat.isDirectory()) throw new Error('remote_cas_unsafe_root');
  const requestedRoot = await fsp.realpath(dir);

  // Bind Git synchronization to the repository root even when the requested
  // workspace is a monorepo subdirectory. The relative subdirectory is carried
  // separately so the remote driver starts in the same working directory.
  let topLevelRaw: string;
  try {
    topLevelRaw = (await execGitAsync(['rev-parse', '--show-toplevel'], { cwd: requestedRoot, signal: opts?.signal })).trim();
  } catch {
    return null;
  }
  if (!topLevelRaw) return null;
  let topLevelReal: string;
  try {
    topLevelReal = await fsp.realpath(topLevelRaw);
  } catch {
    return null;
  }
  const workspaceSubdir = path.relative(topLevelReal, requestedRoot).replaceAll(path.sep, '/');
  if (workspaceSubdir.split('/').some((part) => part === '..')) return null;
  const root = topLevelReal;
  const rootId = await identityAsync(root);

  const gitCommonDir = await resolveGitCommonDir(root, opts?.signal);
  const repoKey = computeGitRepoKey(gitCommonDir);
  const useShallowBase = opts?.shallow !== false;
  const maxBundleBytes = opts?.maxBundleBytes ?? GIT_SYNC_MAX_BUNDLE_BYTES;
  const singleBundleMaxBytes = Math.min(
    GIT_SYNC_LEGACY_SINGLE_BUNDLE_BYTES,
    Math.max(1, Math.trunc(opts?.singleBundleMaxBytes ?? GIT_SYNC_LEGACY_SINGLE_BUNDLE_BYTES)),
  );
  const bundleChunkBytes = Math.min(
    GIT_SYNC_LEGACY_SINGLE_BUNDLE_BYTES,
    Math.max(1, Math.trunc(opts?.bundleChunkBytes ?? GIT_SYNC_BUNDLE_CHUNK_BYTES)),
  );
  const maxUntrackedFiles = opts?.maxUntrackedFiles ?? GIT_SYNC_MAX_UNTRACKED_FILES;
  const maxUntrackedBytes = opts?.maxUntrackedBytes ?? GIT_SYNC_MAX_UNTRACKED_BYTES;
  const candidatePrevCommits: string[] = [];
  const seenPrevCommits = new Set<string>();
  const addPrevCandidate = (sha: string | undefined): void => {
    if (!isValidGitCommitSha(sha)) return;
    const normalized = sha.toLowerCase();
    if (seenPrevCommits.has(normalized)) return;
    seenPrevCommits.add(normalized);
    candidatePrevCommits.push(normalized);
  };
  addPrevCandidate(opts?.lastSyncedCommit);
  if (opts?.syncedCommits) {
    for (const sha of opts.syncedCommits) {
      addPrevCandidate(sha);
      if (candidatePrevCommits.length >= 16) break;
    }
  }
  const cacheState = getBaseBundleCacheState(store.cas);

  for (let attempt = 1; attempt <= MAX_GIT_HEAD_DRIFT_RETRIES; attempt += 1) {
    let baseCommit: string;
    try {
      baseCommit = (await execGitAsync(['rev-parse', '--verify', 'HEAD'], { cwd: root, signal: opts?.signal })).trim().toLowerCase();
    } catch {
      // Unborn branch (empty repo with no commits yet) -> fall back to file snapshot.
      return null;
    }
    if (!isValidGitCommitSha(baseCommit)) return null;

    let incremental = false;
    let parentCommit: string | undefined;
    let needsBundle = true;
    let bundleRange = 'HEAD';

    if (candidatePrevCommits.length > 0) {
      if (seenPrevCommits.has(baseCommit)) {
        incremental = true;
        parentCommit = baseCommit;
        needsBundle = false;
      } else {
        for (const cand of candidatePrevCommits) {
          try {
            await execGitAsync(['merge-base', '--is-ancestor', cand, baseCommit], { cwd: root, signal: opts?.signal });
            if (await hasOnlySingleBoundaryCommit(root, cand, baseCommit, opts?.signal)) {
              incremental = true;
              parentCommit = cand;
              bundleRange = `${cand}..HEAD`;
              break;
            }
          } catch (err) {
            if (opts?.signal?.aborted) throw err;
            // History diverged or candidate is not an ancestor; try next candidate.
          }
        }
      }
    }

    let isShallowBundle = !incremental && useShallowBase;
    let bundleSha256: string | undefined;
    let bundleChunks: readonly string[] | undefined;
    let bundleSizeBytes: number | undefined;
    let bundleDrifted = false;
    if (needsBundle) {
      const storeBundleInCas = async (bundlePath: string, precheckedSizeBytes?: number): Promise<BaseBundleCacheEntry> => {
        const signal = incremental || opts?.exclusiveBundleBuild ? opts?.signal : undefined;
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
            const sha256 = (await store.cas.put(bundleBuf)).sha256;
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
            const sha256 = (await store.cas.put(chunkCopy)).sha256;
            chunks.push(sha256);
          }
        } finally {
          await fh.close().catch(() => {});
        }
        if (chunks.length === 0) {
          throw new Error('git_sync_cmd_failed: empty git bundle');
        }
        return { bundleChunks: chunks, sizeBytes: totalBytes };
      };

      const assignBundleEntry = (entry: BaseBundleCacheEntry): void => {
        bundleSha256 = entry.bundleSha256;
        bundleChunks = entry.bundleChunks;
        bundleSizeBytes = entry.sizeBytes;
      };

      if (incremental) {
        const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-git-sync-'));
        try {
          opts?.onBundleCreate?.('incremental');
          const bundlePath = path.join(tmpDir, 'sync.bundle');
          await execGitAsync(['bundle', 'create', bundlePath, bundleRange], { cwd: root, signal: opts?.signal });
          // Verify bundle HEAD matches pinned baseCommit before trusting/reading bytes.
          const headsOut = (await execGitAsync(['bundle', 'list-heads', bundlePath], { cwd: root, signal: opts?.signal })).trim();
          const bundleHead = headsOut.split(/\s+/)[0]?.toLowerCase();
          if (bundleHead !== baseCommit) {
            bundleDrifted = true;
          } else {
            // Defense-in-depth: ensure the packed bundle requires no prerequisite other than parentCommit
            // (a depth-1 shallow remote mirror only guarantees parentCommit, not earlier merge ancestors).
            const prerequisites = await readGitBundlePrerequisites(bundlePath);
            if (!prerequisites || !parentCommit || prerequisites.some((sha) => sha !== parentCommit)) {
              incremental = false;
              parentCommit = undefined;
              isShallowBundle = useShallowBase;
            } else {
              // Stat/stream before reading into memory to prevent OOM on oversized bundles.
              assignBundleEntry(await storeBundleInCas(bundlePath));
            }
          }
        } finally {
          await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
        }
      }

      if (!incremental && !bundleDrifted) {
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
            if (!(await store.cas.stat(sha))) {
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
            touchCasBlob(store.cas, sha);
          }
          assignBundleEntry(cached);
        } else {
          if (cached) cacheState.entries.delete(cacheKey);
          const inFlightKey = `${cacheKey}\0${maxBundleBytes}`;
          let buildPromise = cacheState.inFlight.get(inFlightKey);
          if (!buildPromise) {
            buildPromise = (async (): Promise<BaseBundleBuildResult> => {
              const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-git-sync-'));
              try {
                // A shared build must survive cancellation of one waiter. A worker
                // has no other waiters and drains its temporary files before reuse.
                const signal = opts?.exclusiveBundleBuild ? opts.signal : undefined;
                const bundlePath = path.join(tmpDir, 'sync.bundle');
                let precheckedSizeBytes: number | undefined;
                if (isShallowBundle) {
                  opts?.onBundleCreate?.('shallow');
                  precheckedSizeBytes = (await createShallowGitBundleAsync({
                    cwd: root,
                    baseCommit,
                    bundlePath,
                    maxBundleBytes,
                    signal,
                  })).sizeBytes;
                } else {
                  opts?.onBundleCreate?.('full');
                  await execGitAsync(['bundle', 'create', bundlePath, 'HEAD'], { cwd: root, signal });
                  const headsOut = (await execGitAsync(['bundle', 'list-heads', bundlePath], { cwd: root, signal })).trim();
                  const bundleHead = headsOut.split(/\s+/)[0]?.toLowerCase();
                  if (bundleHead !== baseCommit) {
                    return { drifted: true };
                  }
                }
                const entry = await storeBundleInCas(bundlePath, precheckedSizeBytes);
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
          const result = opts?.exclusiveBundleBuild ? await buildPromise : await raceWithSignal(buildPromise, opts?.signal);
          if (result.drifted) {
            bundleDrifted = true;
          } else {
            assignBundleEntry(result.entry);
          }
        }
      }
    }
    if (bundleDrifted) {
      continue;
    }

    // Pin diff strictly to `baseCommit` (never floating `HEAD`).
    let patchSha256: string | undefined;
    const checkoutEol = await readGitCheckoutEol({ cwd: root, signal: opts?.signal });
    const patchBuf = await execGitBufferAsync(['diff', '--no-ext-diff', '--no-textconv', '--binary', baseCommit], {
      cwd: root, signal: opts?.signal, checkoutEol,
    });
    if (patchBuf.byteLength > 0) {
      if (patchBuf.byteLength > GIT_SYNC_MAX_PATCH_BYTES) {
        throw new Error(`remote_cas_git_sync_patch_too_large:${patchBuf.byteLength}`);
      }
      assertSafeGitPatch(patchBuf, root, { allowRelativeSymlinks: true });
      patchSha256 = (await store.cas.put(patchBuf)).sha256;
    }

    const untrackedRaw = await execGitBufferAsync(['ls-files', '--others', '--exclude-standard', '-z'], {
      cwd: root,
      signal: opts?.signal,
    });
    const untrackedFiles: GitSyncUntrackedFile[] = [];
    const omittedUntracked: GitWorkspaceOmittedUntracked[] = [];
    const skippedSymlinks: WorkspaceSymlinkInfo[] = [];
    if (untrackedRaw.byteLength > 0) {
      const relPaths = untrackedRaw.toString('utf8').split('\0').filter(Boolean).sort();
      let untrackedBytes = 0;
      for (const relPath of relPaths) {
        opts?.signal?.throwIfAborted();
        try {
          assertSafeGitRelPath(relPath);
        } catch {
          continue;
        }
        if (!allowed(store, root, relPath, { explicitOutputPaths: opts?.explicitOutputPaths })) continue;
        if (isExcludedBuildArtifactPath(relPath, opts?.explicitOutputPaths)) continue;
        const target = path.join(root, relPath);
        let stat: fs.Stats;
        try {
          stat = await fsp.lstat(target);
        } catch {
          continue;
        }
        if (stat.isSymbolicLink()) {
          const info = classifyWorkspaceSymlink(target, relPath, root);
          skippedSymlinks.push(info);
          continue;
        }
        if (!stat.isFile()) continue;
        if (stat.nlink !== 1) {
          omittedUntracked.push({ path: sanitizeOutboundText(relPath), sizeBytes: stat.size, reason: 'hardlink' });
          continue;
        }
        if (untrackedFiles.length >= maxUntrackedFiles) {
          throw new Error(`remote_cas_git_sync_too_many_untracked_files:${untrackedFiles.length + 1}`);
        }
        if (stat.size > maxUntrackedBytes - untrackedBytes) {
          throw new Error(`remote_cas_git_sync_untracked_too_large:${untrackedBytes + stat.size}`);
        }
        let buffer: Buffer;
        try {
          buffer = (await readFileSafelyAsync(target, {
            allowRoots: [root],
            maxBytes: maxUntrackedBytes - untrackedBytes,
          })).buffer;
        } catch (err) {
          if (extractPermissionDeniedCode(err)) continue;
          throw err;
        }
        untrackedFiles.push({
          path: relPath,
          sha256: (await store.cas.put(buffer)).sha256,
          ...(process.platform !== 'win32' ? { executable: (stat.mode & 0o111) !== 0 } : {}),
        });
        untrackedBytes += buffer.byteLength;
      }
    }

    if (opts?.onBeforeHeadVerify) {
      await opts.onBeforeHeadVerify(attempt, baseCommit);
    }

    // Re-verify HEAD did not drift during packaging; retry if a concurrent commit landed.
    const afterHead = (await execGitAsync(['rev-parse', '--verify', 'HEAD'], { cwd: root, signal: opts?.signal })).trim().toLowerCase();
    if (afterHead !== baseCommit) {
      continue;
    }

    let branch: string | undefined;
    try {
      const symbolic = (await execGitAsync(['symbolic-ref', '--short', 'HEAD'], { cwd: root, signal: opts?.signal })).trim();
      if (symbolic) branch = symbolic;
    } catch {
      // Detached HEAD has no symbolic branch. The commit pin remains authoritative.
    }
    const gitSync: GitSyncManifest & { branch?: string; head?: string; repoKey?: string } = {
      mode: 'bundle',
      baseCommit,
      head: baseCommit,
      repoKey,
      ...(branch ? { branch } : {}),
      ...(checkoutEol ? { checkoutEol } : {}),
      ...(isShallowBundle ? { shallow: true } : {}),
      ...(incremental ? { incremental: true } : {}),
      ...(parentCommit ? { parentCommit } : {}),
      ...(bundleSha256 ? { bundleSha256 } : {}),
      ...(bundleChunks?.length
        ? { bundleChunks: [...bundleChunks], ...(bundleSizeBytes ? { bundleBytes: bundleSizeBytes } : {}) }
        : {}),
      ...(patchSha256 ? { patchSha256 } : {}),
      ...(workspaceSubdir ? { workspaceSubdir } : {}),
      ...(untrackedFiles.length > 0 ? { untrackedFiles } : {}),
    };
    const warning = omittedUntracked.length > 0 || skippedSymlinks.length > 0
      ? formatUntrackedOmissionWarning(omittedUntracked, false) ??
        `remote_cas_workspace_partial: skipped ${skippedSymlinks.length} symbolic link(s)`
      : undefined;
    return {
      binding: { root, identity: rootId },
      gitCommonDir,
      gitSync,
      ...(skippedSymlinks.length > 0 ? { skippedSymlinks } : {}),
      ...(omittedUntracked.length > 0 ? { omittedUntracked } : {}),
      ...(warning ? { workspaceWarning: warning } : {}),
    };
  }

  throw new Error('remote_cas_git_sync_head_drifted');
}

export function assertSafeTargetInsideWorkspace(relPath: string, canonicalRoot: string): string {
  const safeRel = assertSafeGitRelPath(relPath);
  const resolved = path.resolve(canonicalRoot, safeRel);
  if (!isPathWithinOrEqual(resolved, canonicalRoot) || resolved === canonicalRoot) {
    throw new Error(`remote_cas_git_sync_unsafe_path: escapes workspace "${relPath}"`);
  }
  return resolved;
}

function clearNonSymlinkObstaclesSync(targetAbs: string, canonicalRoot: string, removeExistingFile = false): void {
  assertNotSymlinkChainSync(targetAbs, canonicalRoot);
  const parts = path.relative(canonicalRoot, targetAbs).split(path.sep).filter(Boolean);
  let cursor = canonicalRoot;
  for (let i = 0; i < parts.length - 1; i += 1) {
    cursor = path.join(cursor, parts[i]!);
    try {
      if (!fs.lstatSync(cursor).isDirectory()) {
        fs.unlinkSync(cursor);
        return;
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw err;
    }
  }
  try {
    const st = fs.lstatSync(targetAbs);
    if (st.isDirectory()) {
      try {
        fs.rmSync(targetAbs, { recursive: true, force: true });
      } catch (rmErr) {
        const code = (rmErr as NodeJS.ErrnoException).code;
        if (code === 'EACCES' || code === 'EPERM') {
          normalizeExtractedTreePermissionsSync(targetAbs);
          fs.rmSync(targetAbs, { recursive: true, force: true });
        } else {
          throw rmErr;
        }
      }
    } else if (removeExistingFile) fs.unlinkSync(targetAbs);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
}

function parseCachedPatchDiffZ(buf: Buffer): { deletedPaths: string[]; checkoutPaths: string[] } {
  const deletedPaths: string[] = [];
  const checkoutPaths: string[] = [];
  if (!buf.byteLength) return { deletedPaths, checkoutPaths };
  const tokens = buf.toString('utf8').split('\0');
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const status = tokens[i];
    const relPath = tokens[i + 1];
    if (!status || !relPath) continue;
    (status[0] === 'D' ? deletedPaths : checkoutPaths).push(relPath);
  }
  return { deletedPaths, checkoutPaths };
}

export function assertSafeGitDirSync(workspaceDir: string): string {
  const canonicalRoot = fs.realpathSync.native(workspaceDir);
  const rootSt = fs.lstatSync(workspaceDir);
  if (rootSt.isSymbolicLink() || !rootSt.isDirectory()) {
    throw new Error('remote_cas_workdir_error: workspaceDir must be a non-symlink directory');
  }
  try {
    if (fs.lstatSync(path.join(canonicalRoot, '.git')).isSymbolicLink()) {
      throw new Error('remote_cas_symlink_denied: refusing symlink .git');
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  return canonicalRoot;
}

async function resolveBlobBufferAsync(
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

async function hasCommitObject(workspaceDir: string, commitSha: string, signal?: AbortSignal): Promise<boolean> {
  if (!isValidGitCommitSha(commitSha)) return false;
  try {
    await execGitAsync(['cat-file', '-e', `${commitSha}^{commit}`], { cwd: workspaceDir, signal });
    return true;
  } catch {
    return false;
  }
}

async function isGitRepoHealthy(canonicalRoot: string, signal: AbortSignal, checkoutEol: GitSyncManifest['checkoutEol']): Promise<boolean> {
  try {
    if (!(await fsp.lstat(path.join(canonicalRoot, '.git', 'HEAD'))).isFile()) return false;
    if ((await execGitAsync(['rev-parse', '--is-inside-work-tree'], { cwd: canonicalRoot, signal })).trim() !== 'true') return false;
    await execGitBufferAsync(['status', '--porcelain=v1', '-z'], { cwd: canonicalRoot, signal, checkoutEol });
    return true;
  } catch {
    return false;
  }
}

async function resetCorruptGitDirAndInit(canonicalRoot: string, signal?: AbortSignal): Promise<void> {
  await fsp.rm(path.join(canonicalRoot, '.git'), { recursive: true, force: true });
  await execGitAsync(['init'], { cwd: canonicalRoot, signal });
}

const GIT_POOL_REPO_KEY_RE = /^[0-9a-f]{16,64}$/;
const gitPoolLocks = new Map<string, Promise<void>>();

async function withGitPoolLock<T>(
  poolLockKey: string,
  signal: AbortSignal | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  const prev = gitPoolLocks.get(poolLockKey) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = prev.then(() => gate);
  gitPoolLocks.set(poolLockKey, tail);
  try {
    await raceWithSignal(prev, signal);
    signal?.throwIfAborted();
    return await fn();
  } finally {
    release();
    if (gitPoolLocks.get(poolLockKey) === tail) {
      gitPoolLocks.delete(poolLockKey);
    }
  }
}

async function readShallowBoundaryFile(shallowPath: string): Promise<string[]> {
  const commits = new Set<string>();
  try {
    for (const line of (await fsp.readFile(shallowPath, 'utf8')).split(/\r?\n/)) {
      const trimmed = line.trim().toLowerCase();
      if (isValidGitCommitSha(trimmed)) commits.add(trimmed);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  return [...commits].sort();
}

async function mergeShallowBoundaries(shallowPath: string, commits: readonly string[]): Promise<void> {
  if (commits.length === 0) return;
  const existing = new Set<string>(await readShallowBoundaryFile(shallowPath));
  let changed = false;
  for (const commitSha of commits) {
    const normalized = commitSha.trim().toLowerCase();
    if (isValidGitCommitSha(normalized) && !existing.has(normalized)) {
      existing.add(normalized);
      changed = true;
    }
  }
  if (changed) {
    await fsp.writeFile(shallowPath, `${[...existing].sort().join('\n')}\n`, { mode: 0o600 });
  }
}

async function ensureShallowBoundary(canonicalRoot: string, commitSha: string): Promise<void> {
  await mergeShallowBoundaries(path.join(canonicalRoot, '.git', 'shallow'), [commitSha]);
}

async function isBareGitPoolHealthy(poolDir: string, signal?: AbortSignal): Promise<boolean> {
  try {
    if (!(await fsp.lstat(path.join(poolDir, 'HEAD'))).isFile()) return false;
    if (!(await fsp.lstat(path.join(poolDir, 'objects'))).isDirectory()) return false;
    const isBare = (await execGitAsync(['rev-parse', '--is-bare-repository'], { cwd: poolDir, signal })).trim();
    return isBare === 'true';
  } catch {
    return false;
  }
}

async function resetBareGitPoolAndInit(poolDir: string, signal?: AbortSignal): Promise<void> {
  await fsp.rm(poolDir, { recursive: true, force: true });
  await fsp.mkdir(poolDir, { recursive: true, mode: 0o700 });
  await execGitAsync(['init', '--bare'], { cwd: poolDir, signal });
}

async function attachGitAlternates(canonicalRoot: string, poolObjectsDir: string): Promise<void> {
  const infoDir = path.join(canonicalRoot, '.git', 'objects', 'info');
  await fsp.mkdir(infoDir, { recursive: true, mode: 0o700 });
  const alternatesPath = path.join(infoDir, 'alternates');
  const normalizedTarget = process.platform === 'win32'
    ? poolObjectsDir.replaceAll('\\', '/')
    : poolObjectsDir;
  const lines = new Set<string>();
  try {
    for (const rawLine of (await fsp.readFile(alternatesPath, 'utf8')).split(/\r?\n/)) {
      const trimmed = rawLine.trim();
      if (trimmed) lines.add(trimmed);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  if (!lines.has(normalizedTarget)) {
    lines.add(normalizedTarget);
    await fsp.writeFile(alternatesPath, `${[...lines].join('\n')}\n`, { mode: 0o600 });
  }
}

export async function hydrateGitSyncWorkspace(input: {
  readonly workspaceDir: string;
  readonly turnDir: string;
  readonly gitSync: GitSyncManifest;
  readonly blobBuffers: ReadonlyMap<string, Buffer>;
  readonly blobStore: LocalCasBlobStore;
  readonly signal: AbortSignal;
  readonly maxBundleBytes?: number;
  /** Optional node-level directory storing shared bare-repo object pools (`<poolRootDir>/<repoKey>.git`). */
  readonly poolRootDir?: string;
  /** Optional opaque repository key (overrides `gitSync.repoKey`). */
  readonly repoKey?: string;
}): Promise<void> {
  const { workspaceDir, turnDir, gitSync, blobBuffers, blobStore, signal } = input;
  const maxBundleBytes = input.maxBundleBytes ?? GIT_SYNC_MAX_BUNDLE_BYTES;
  const canonicalRoot = assertSafeGitDirSync(workspaceDir);
  const rawRepoKey = (input.repoKey ?? gitSync.repoKey ?? '').trim().toLowerCase();
  const effectiveRepoKey = GIT_POOL_REPO_KEY_RE.test(rawRepoKey) ? rawRepoKey : undefined;
  const rawPoolRootDir = input.poolRootDir?.trim();

  let poolDir: string | undefined;
  if (rawPoolRootDir && effectiveRepoKey) {
    await fsp.mkdir(rawPoolRootDir, { recursive: true, mode: 0o700 });
    const canonicalPoolRoot = await fsp.realpath(rawPoolRootDir);
    const candidatePoolDir = path.join(canonicalPoolRoot, `${effectiveRepoKey}.git`);
    if (!candidatePoolDir.includes('\n') && !candidatePoolDir.includes('\r')) {
      poolDir = candidatePoolDir;
    }
  }

  let hasGitDir = fs.existsSync(path.join(canonicalRoot, '.git'));
  let healthy = hasGitDir ? await isGitRepoHealthy(canonicalRoot, signal, gitSync.checkoutEol) : false;

  const opts = { cwd: canonicalRoot, signal, checkoutEol: gitSync.checkoutEol };
  const hasBundle = Boolean(gitSync.bundleSha256 || gitSync.bundleChunks?.length);
  const bundlePath = path.join(turnDir, 'sync.bundle');
  let bundleMaterialized = false;

  const materializeBundleIfNeeded = async (): Promise<void> => {
    if (!hasBundle || bundleMaterialized) return;
    if (gitSync.bundleBytes !== undefined && gitSync.bundleBytes > maxBundleBytes) {
      throw new Error(`remote_cas_git_sync_bundle_too_large:${gitSync.bundleBytes}`);
    }
    if (gitSync.bundleSha256) {
      const bundleBuf = await resolveBlobBufferAsync(gitSync.bundleSha256, blobBuffers, blobStore, signal);
      if (bundleBuf.byteLength > maxBundleBytes) {
        throw new Error(`remote_cas_git_sync_bundle_too_large:${bundleBuf.byteLength}`);
      }
      await fsp.writeFile(bundlePath, bundleBuf, { mode: 0o600 });
      bundleMaterialized = true;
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
      bundleMaterialized = true;
    }
  };

  try {
    let hydratedViaPool = false;
    if (poolDir) {
      const activePoolDir = poolDir;
      const poolResult = await withGitPoolLock(activePoolDir, signal, async (): Promise<{
        readonly usedPool: boolean;
        readonly poolObjectsDir?: string;
        readonly shallowCommits: readonly string[];
      }> => {
        const requiredBase = gitSync.parentCommit ?? gitSync.baseCommit;
        const poolExists = fs.existsSync(activePoolDir);
        let poolHealthy = poolExists ? await isBareGitPoolHealthy(activePoolDir, signal) : false;

        if (gitSync.incremental) {
          if (!poolHealthy || !(await hasCommitObject(activePoolDir, requiredBase, signal))) {
            return { usedPool: false, shallowCommits: [] };
          }
          if (!(await hasCommitObject(activePoolDir, gitSync.baseCommit, signal))) {
            await materializeBundleIfNeeded();
            if (!bundleMaterialized) {
              throw new Error(`remote_cas_git_sync_base_missing:${gitSync.baseCommit}`);
            }
            try {
              await execGitAsync(
                ['fetch', '--no-tags', bundlePath, `+HEAD:refs/leaf/heads/${gitSync.baseCommit}`],
                { cwd: activePoolDir, signal },
              );
            } catch (err) {
              if (signal.aborted) throw err;
              throw new Error(`remote_cas_git_sync_base_missing:${requiredBase}`);
            }
          }
        } else {
          if (!poolExists || !poolHealthy) {
            await resetBareGitPoolAndInit(activePoolDir, signal);
            poolHealthy = true;
          }
          if (!(await hasCommitObject(activePoolDir, gitSync.baseCommit, signal))) {
            await materializeBundleIfNeeded();
            if (!bundleMaterialized) {
              throw new Error(`remote_cas_git_sync_base_missing:${gitSync.baseCommit}`);
            }
            const fetchIntoPool = async (): Promise<void> => {
              if (gitSync.shallow) {
                await mergeShallowBoundaries(path.join(activePoolDir, 'shallow'), [gitSync.baseCommit]);
              }
              await execGitAsync(
                ['fetch', '--no-tags', bundlePath, `+HEAD:refs/leaf/heads/${gitSync.baseCommit}`],
                { cwd: activePoolDir, signal },
              );
            };
            try {
              await fetchIntoPool();
            } catch (err) {
              if (signal.aborted) throw err;
              await resetBareGitPoolAndInit(activePoolDir, signal);
              await fetchIntoPool();
            }
          }
        }

        if (!(await hasCommitObject(activePoolDir, gitSync.baseCommit, signal))) {
          throw new Error(`remote_cas_git_sync_base_missing:${gitSync.baseCommit}`);
        }
        const canonicalPoolObjectsDir = await fsp.realpath(path.join(activePoolDir, 'objects'));
        const shallowCommits = await readShallowBoundaryFile(path.join(activePoolDir, 'shallow'));
        return { usedPool: true, poolObjectsDir: canonicalPoolObjectsDir, shallowCommits };
      });

      if (poolResult.usedPool && poolResult.poolObjectsDir) {
        const alignFromPool = async (): Promise<void> => {
          if (!hasGitDir) {
            await execGitAsync(['init'], { cwd: canonicalRoot, signal });
            hasGitDir = true;
            healthy = true;
          } else if (!healthy) {
            await resetCorruptGitDirAndInit(canonicalRoot, signal);
            hasGitDir = true;
            healthy = true;
          }
          await attachGitAlternates(canonicalRoot, poolResult.poolObjectsDir!);
          await mergeShallowBoundaries(path.join(canonicalRoot, '.git', 'shallow'), poolResult.shallowCommits);
          if (!(await hasCommitObject(canonicalRoot, gitSync.baseCommit, signal))) {
            throw new Error(`remote_cas_git_sync_base_missing:${gitSync.baseCommit}`);
          }
          await execGitAsync(['checkout', '-f', gitSync.baseCommit], opts);
          await execGitAsync(['reset', '--hard', gitSync.baseCommit], opts);
        };
        try {
          await alignFromPool();
        } catch (err) {
          if (signal.aborted) throw err;
          await resetCorruptGitDirAndInit(canonicalRoot, signal);
          hasGitDir = true;
          healthy = true;
          await alignFromPool();
        }
        hydratedViaPool = true;
      }
    }

    if (!hydratedViaPool) {
      if (gitSync.incremental) {
        const requiredBase = gitSync.parentCommit ?? gitSync.baseCommit;
        if (!healthy || !(await hasCommitObject(canonicalRoot, requiredBase, signal))) {
          throw new Error(`remote_cas_git_sync_base_missing:${requiredBase}`);
        }
      } else if (!hasGitDir) {
        await execGitAsync(['init'], { cwd: canonicalRoot, signal });
      } else if (!healthy) {
        await resetCorruptGitDirAndInit(canonicalRoot, signal);
      }

      await materializeBundleIfNeeded();

      const fetchAndAlign = async (): Promise<void> => {
        if (bundleMaterialized) {
          if (gitSync.shallow && !gitSync.incremental) await ensureShallowBoundary(canonicalRoot, gitSync.baseCommit);
          await execGitAsync(['fetch', '--no-tags', bundlePath, 'HEAD'], { cwd: canonicalRoot, signal });
        }
        if (!(await hasCommitObject(canonicalRoot, gitSync.baseCommit, signal))) {
          throw new Error(`remote_cas_git_sync_base_missing:${gitSync.baseCommit}`);
        }
        await execGitAsync(['checkout', '-f', gitSync.baseCommit], opts);
        await execGitAsync(['reset', '--hard', gitSync.baseCommit], opts);
      };

      try {
        await fetchAndAlign();
      } catch (err) {
        if (signal.aborted) throw err;
        if (gitSync.incremental) {
          throw new Error(`remote_cas_git_sync_base_missing:${gitSync.parentCommit ?? gitSync.baseCommit}`);
        }
        if (!bundleMaterialized) throw err;
        await resetCorruptGitDirAndInit(canonicalRoot, signal);
        await fetchAndAlign();
      }
    }
  } finally {
    if (hasBundle) await fsp.rm(bundlePath, { force: true }).catch(() => {});
  }

  let appliedPatch = false;
  if (gitSync.patchSha256) {
    const patchBuf = await resolveBlobBufferAsync(gitSync.patchSha256, blobBuffers, blobStore, signal);
    if (patchBuf.byteLength > GIT_SYNC_MAX_PATCH_BYTES) {
      throw new Error(`remote_cas_git_sync_patch_too_large:${patchBuf.byteLength}`);
    }
    assertSafeGitPatch(patchBuf, canonicalRoot, { allowRelativeSymlinks: true });
    if (patchBuf.byteLength > 0) {
      const patchPath = path.join(turnDir, 'sync.patch');
      await fsp.writeFile(patchPath, patchBuf, { mode: 0o600 });
      try {
        await execGitAsync(['apply', '--cached', '--binary', '--whitespace=nowarn', patchPath], opts);
        appliedPatch = true;
      } finally {
        await fsp.rm(patchPath, { force: true }).catch(() => {});
      }
      const diffBuf = await execGitBufferAsync(
        ['diff', '--cached', '--no-ext-diff', '--no-renames', '--name-status', '-z', gitSync.baseCommit],
        { cwd: canonicalRoot, signal },
      );
      const { deletedPaths, checkoutPaths } = parseCachedPatchDiffZ(diffBuf);
      for (const relPath of deletedPaths) {
        signal.throwIfAborted();
        const targetAbs = assertSafeTargetInsideWorkspace(relPath, canonicalRoot);
        assertNotSymlinkChainSync(targetAbs, canonicalRoot);
        try {
          if (!fs.lstatSync(targetAbs).isDirectory()) fs.unlinkSync(targetAbs);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
        }
        for (let dir = path.dirname(targetAbs); dir !== canonicalRoot && isPathWithinOrEqual(dir, canonicalRoot); dir = path.dirname(dir)) {
          try { fs.rmdirSync(dir); } catch { break; }
        }
      }
      if (checkoutPaths.length > 0) {
        const gitAttributesPaths: string[] = [];
        const otherCheckoutPaths: string[] = [];
        for (const relPath of checkoutPaths) {
          signal.throwIfAborted();
          clearNonSymlinkObstaclesSync(assertSafeTargetInsideWorkspace(relPath, canonicalRoot), canonicalRoot);
          (relPath === '.gitattributes' || relPath.endsWith('/.gitattributes') ? gitAttributesPaths : otherCheckoutPaths).push(relPath);
        }
        for (const group of [gitAttributesPaths, otherCheckoutPaths]) {
          if (group.length > 0) {
            await execGitAsync(['checkout-index', '-f', '-z', '--stdin'], { ...opts, input: `${group.join('\0')}\0` });
          }
        }
      }
    }
  }

  const resolvedUntracked: Array<{ file: NonNullable<GitSyncManifest['untrackedFiles']>[number]; targetAbs: string; data: Buffer }> = [];
  if (gitSync.untrackedFiles?.length) {
    if (gitSync.untrackedFiles.length > GIT_SYNC_MAX_UNTRACKED_FILES) {
      throw new Error(`remote_cas_too_many_files:${gitSync.untrackedFiles.length}`);
    }
    const validatedUntracked: Array<{ file: NonNullable<GitSyncManifest['untrackedFiles']>[number]; targetAbs: string }> = [];
    for (const file of gitSync.untrackedFiles) {
      signal.throwIfAborted();
      const targetAbs = assertSafeTargetInsideWorkspace(file.path, canonicalRoot);
      assertNotSymlinkChainSync(targetAbs, canonicalRoot);
      validatedUntracked.push({ file, targetAbs });
    }
    const fetchedUntracked = await fetchMissingCasBlobsAsync(
      validatedUntracked.map(({ file }) => file.sha256), blobBuffers, blobStore, signal,
    );
    let totalUntrackedBytes = 0;
    for (const { file, targetAbs } of validatedUntracked) {
      signal.throwIfAborted();
      const data = blobBuffers.get(file.sha256) ?? fetchedUntracked?.get(file.sha256)?.data;
      if (!data) throw new Error(`remote_cas_blob_missing:${file.sha256}`);
      totalUntrackedBytes += data.byteLength;
      if (totalUntrackedBytes > GIT_SYNC_MAX_UNTRACKED_BYTES) {
        throw new Error(`remote_cas_input_too_large:${totalUntrackedBytes}`);
      }
      resolvedUntracked.push({ file, targetAbs, data });
    }
  }

  const writeUntrackedEntry = (entry: { file: NonNullable<GitSyncManifest['untrackedFiles']>[number]; targetAbs: string; data: Buffer }) => {
    clearNonSymlinkObstaclesSync(entry.targetAbs, canonicalRoot, true);
    fs.mkdirSync(path.dirname(entry.targetAbs), { recursive: true, mode: 0o700 });
    assertNotSymlinkChainSync(entry.targetAbs, canonicalRoot);
    fs.writeFileSync(entry.targetAbs, entry.data, { mode: 0o600 });
    if (process.platform !== 'win32' && entry.file.executable !== undefined) {
      fs.chmodSync(entry.targetAbs, entry.file.executable ? 0o755 : 0o600);
    }
  };

  const isGitIgnorePath = (relPath: string): boolean => relPath === '.gitignore' || relPath.endsWith('/.gitignore');
  const untrackedGitIgnorePaths: string[] = [];
  for (const entry of resolvedUntracked) {
    if (isGitIgnorePath(entry.file.path)) {
      writeUntrackedEntry(entry);
      untrackedGitIgnorePaths.push(entry.file.path);
    }
  }

  await execGitAsync(['clean', '-fd', ...untrackedGitIgnorePaths.flatMap((relPath) => ['-e', `/${relPath}`])], { cwd: canonicalRoot, signal });
  if (appliedPatch) await execGitAsync(['reset', '--quiet', gitSync.baseCommit], opts);
  for (const entry of resolvedUntracked) {
    if (!isGitIgnorePath(entry.file.path)) writeUntrackedEntry(entry);
  }
}

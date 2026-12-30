import type fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { readFileSafelyAsync } from '../../../../platform/src/index.ts';
import {
  assertSafeGitPatch,
  assertSafeGitRelPath,
  execGitAsync,
  execGitBufferAsync,
  GIT_SYNC_BUNDLE_CHUNK_BYTES,
  GIT_SYNC_LEGACY_SINGLE_BUNDLE_BYTES,
  GIT_SYNC_MAX_BUNDLE_BYTES,
  GIT_SYNC_MAX_PATCH_BYTES,
  GIT_SYNC_MAX_UNTRACKED_BYTES,
  GIT_SYNC_MAX_UNTRACKED_FILES,
  isValidGitCommitSha,
  readGitCheckoutEol,
} from '../../git-sync.ts';
import { sanitizeOutboundText } from '../../guardrails/index.ts';
import type { GitSyncManifest, GitSyncUntrackedFile } from '../../protocol.ts';
import {
  formatUntrackedOmissionWarning,
  type GitWorkspaceOmittedUntracked,
} from '../collect.ts';
import {
  allowed,
  assertSafeRemoteWorkspaceRoot,
  classifyWorkspaceSymlink,
  extractPermissionDeniedCode,
  identityAsync,
  isExcludedBuildArtifactPath,
  type WorkspaceStore,
  type WorkspaceSymlinkInfo,
} from '../package.ts';
import {
  type BaseBundleCacheEntry,
  type BundleStorageConfig,
  computeGitRepoKey,
  hasOnlySingleBoundaryCommit,
  packIncrementalBundleAsync,
  resolveGitCommonDir,
  resolveOrBuildBaseBundleAsync,
} from './bundle.ts';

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

function collectCandidatePrevCommits(opts?: PackageGitWorkspaceOptions): {
  readonly candidates: string[];
  readonly seen: Set<string>;
} {
  const candidates: string[] = [];
  const seen = new Set<string>();
  const addPrevCandidate = (sha: string | undefined): void => {
    if (!isValidGitCommitSha(sha)) return;
    const normalized = sha.toLowerCase();
    if (seen.has(normalized)) return;
    seen.add(normalized);
    candidates.push(normalized);
  };
  addPrevCandidate(opts?.lastSyncedCommit);
  if (opts?.syncedCommits) {
    for (const sha of opts.syncedCommits) {
      addPrevCandidate(sha);
      if (candidates.length >= 16) break;
    }
  }
  return { candidates, seen };
}

async function resolveIncrementalSyncPlan(
  root: string,
  baseCommit: string,
  candidates: readonly string[],
  seen: ReadonlySet<string>,
  signal?: AbortSignal,
): Promise<{
  incremental: boolean;
  parentCommit: string | undefined;
  needsBundle: boolean;
  bundleRange: string;
}> {
  if (candidates.length === 0) {
    return { incremental: false, parentCommit: undefined, needsBundle: true, bundleRange: 'HEAD' };
  }
  if (seen.has(baseCommit)) {
    return { incremental: true, parentCommit: baseCommit, needsBundle: false, bundleRange: 'HEAD' };
  }
  for (const cand of candidates) {
    try {
      await execGitAsync(['merge-base', '--is-ancestor', cand, baseCommit], { cwd: root, signal });
      if (await hasOnlySingleBoundaryCommit(root, cand, baseCommit, signal)) {
        return { incremental: true, parentCommit: cand, needsBundle: true, bundleRange: `${cand}..HEAD` };
      }
    } catch (err) {
      if (signal?.aborted) throw err;
      // History diverged or candidate is not an ancestor; try next candidate.
    }
  }
  return { incremental: false, parentCommit: undefined, needsBundle: true, bundleRange: 'HEAD' };
}

async function collectUntrackedWorkspaceFilesAsync(input: {
  readonly store: WorkspaceStore;
  readonly root: string;
  readonly maxUntrackedFiles: number;
  readonly maxUntrackedBytes: number;
  readonly explicitOutputPaths?: readonly string[];
  readonly signal?: AbortSignal;
}): Promise<{
  readonly untrackedFiles: GitSyncUntrackedFile[];
  readonly omittedUntracked: GitWorkspaceOmittedUntracked[];
  readonly skippedSymlinks: WorkspaceSymlinkInfo[];
}> {
  const { store, root, maxUntrackedFiles, maxUntrackedBytes, explicitOutputPaths, signal } = input;
  const untrackedRaw = await execGitBufferAsync(['ls-files', '--others', '--exclude-standard', '-z'], {
    cwd: root,
    signal,
  });
  const untrackedFiles: GitSyncUntrackedFile[] = [];
  const omittedUntracked: GitWorkspaceOmittedUntracked[] = [];
  const skippedSymlinks: WorkspaceSymlinkInfo[] = [];
  if (untrackedRaw.byteLength === 0) {
    return { untrackedFiles, omittedUntracked, skippedSymlinks };
  }

  const relPaths = untrackedRaw.toString('utf8').split('\0').filter(Boolean).sort();
  let untrackedBytes = 0;
  for (const relPath of relPaths) {
    signal?.throwIfAborted();
    try {
      assertSafeGitRelPath(relPath);
    } catch {
      continue;
    }
    if (!allowed(store, root, relPath, { explicitOutputPaths })) continue;
    if (isExcludedBuildArtifactPath(relPath, explicitOutputPaths)) continue;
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

  return { untrackedFiles, omittedUntracked, skippedSymlinks };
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
  const storageConfig: BundleStorageConfig = {
    cas: store.cas,
    maxBundleBytes: opts?.maxBundleBytes ?? GIT_SYNC_MAX_BUNDLE_BYTES,
    singleBundleMaxBytes: Math.min(
      GIT_SYNC_LEGACY_SINGLE_BUNDLE_BYTES,
      Math.max(1, Math.trunc(opts?.singleBundleMaxBytes ?? GIT_SYNC_LEGACY_SINGLE_BUNDLE_BYTES)),
    ),
    bundleChunkBytes: Math.min(
      GIT_SYNC_LEGACY_SINGLE_BUNDLE_BYTES,
      Math.max(1, Math.trunc(opts?.bundleChunkBytes ?? GIT_SYNC_BUNDLE_CHUNK_BYTES)),
    ),
  };
  const maxUntrackedFiles = opts?.maxUntrackedFiles ?? GIT_SYNC_MAX_UNTRACKED_FILES;
  const maxUntrackedBytes = opts?.maxUntrackedBytes ?? GIT_SYNC_MAX_UNTRACKED_BYTES;
  const { candidates: candidatePrevCommits, seen: seenPrevCommits } = collectCandidatePrevCommits(opts);

  for (let attempt = 1; attempt <= MAX_GIT_HEAD_DRIFT_RETRIES; attempt += 1) {
    let baseCommit: string;
    try {
      baseCommit = (await execGitAsync(['rev-parse', '--verify', 'HEAD'], { cwd: root, signal: opts?.signal })).trim().toLowerCase();
    } catch {
      // Unborn branch (empty repo with no commits yet) -> fall back to file snapshot.
      return null;
    }
    if (!isValidGitCommitSha(baseCommit)) return null;

    let { incremental, parentCommit, needsBundle, bundleRange } = await resolveIncrementalSyncPlan(
      root,
      baseCommit,
      candidatePrevCommits,
      seenPrevCommits,
      opts?.signal,
    );

    let isShallowBundle = !incremental && useShallowBase;
    let bundleSha256: string | undefined;
    let bundleChunks: readonly string[] | undefined;
    let bundleSizeBytes: number | undefined;
    let bundleDrifted = false;
    const assignBundleEntry = (entry: BaseBundleCacheEntry): void => {
      bundleSha256 = entry.bundleSha256;
      bundleChunks = entry.bundleChunks;
      bundleSizeBytes = entry.sizeBytes;
    };

    if (needsBundle) {
      if (incremental) {
        const incResult = await packIncrementalBundleAsync({
          root,
          baseCommit,
          parentCommit,
          bundleRange,
          storage: storageConfig,
          signal: opts?.signal,
          onBundleCreate: opts?.onBundleCreate,
        });
        if (incResult.status === 'drifted') {
          bundleDrifted = true;
        } else if (incResult.status === 'fallback_to_base') {
          incremental = false;
          parentCommit = undefined;
          isShallowBundle = useShallowBase;
        } else {
          assignBundleEntry(incResult.entry);
        }
      }

      if (!incremental && !bundleDrifted) {
        const baseResult = await resolveOrBuildBaseBundleAsync({
          root,
          gitCommonDir,
          baseCommit,
          isShallowBundle,
          exclusiveBundleBuild: opts?.exclusiveBundleBuild,
          storage: storageConfig,
          signal: opts?.signal,
          onBundleCreate: opts?.onBundleCreate,
        });
        if (baseResult.drifted) {
          bundleDrifted = true;
        } else {
          assignBundleEntry(baseResult.entry);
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
      cwd: root,
      signal: opts?.signal,
      checkoutEol,
    });
    if (patchBuf.byteLength > 0) {
      if (patchBuf.byteLength > GIT_SYNC_MAX_PATCH_BYTES) {
        throw new Error(`remote_cas_git_sync_patch_too_large:${patchBuf.byteLength}`);
      }
      assertSafeGitPatch(patchBuf, root, { allowRelativeSymlinks: true });
      patchSha256 = (await store.cas.put(patchBuf)).sha256;
    }

    const { untrackedFiles, omittedUntracked, skippedSymlinks } = await collectUntrackedWorkspaceFilesAsync({
      store,
      root,
      maxUntrackedFiles,
      maxUntrackedBytes,
      explicitOutputPaths: opts?.explicitOutputPaths,
      signal: opts?.signal,
    });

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

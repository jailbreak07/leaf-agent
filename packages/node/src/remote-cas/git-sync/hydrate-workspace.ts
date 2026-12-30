import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { isPathWithinOrEqual } from '../../../../platform/src/index.ts';
import type { LocalCasBlobStore } from '../../blob-store.ts';
import {
  assertNotSymlinkChainSync,
  assertSafeGitPatch,
  assertSafeGitRelPath,
  execGitAsync,
  execGitBufferAsync,
  GIT_SYNC_MAX_BUNDLE_BYTES,
  GIT_SYNC_MAX_PATCH_BYTES,
  GIT_SYNC_MAX_UNTRACKED_BYTES,
  GIT_SYNC_MAX_UNTRACKED_FILES,
} from '../../git-sync.ts';
import type { GitSyncManifest } from '../../protocol.ts';
import { normalizeExtractedTreePermissionsSync } from '../../tar-command.ts';
import { fetchMissingCasBlobsAsync } from '../collect.ts';
import { createBundleMaterializer, resolveBlobBufferAsync } from './bundle.ts';
import {
  ensureShallowBoundary,
  hasCommitObject,
  isGitRepoHealthy,
  resetCorruptGitDirAndInit,
  resolveGitPoolDir,
  tryHydrateWorkspaceViaPoolAsync,
} from './pool.ts';

export function assertSafeTargetInsideWorkspace(relPath: string, canonicalRoot: string): string {
  const safeRel = assertSafeGitRelPath(relPath);
  const resolved = path.resolve(canonicalRoot, safeRel);
  if (!isPathWithinOrEqual(resolved, canonicalRoot) || resolved === canonicalRoot) {
    throw new Error(`remote_cas_git_sync_unsafe_path: escapes workspace "${relPath}"`);
  }
  return resolved;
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

async function applyCachedGitPatchAsync(input: {
  readonly canonicalRoot: string;
  readonly turnDir: string;
  readonly gitSync: GitSyncManifest;
  readonly blobBuffers: ReadonlyMap<string, Buffer>;
  readonly blobStore: LocalCasBlobStore;
  readonly signal: AbortSignal;
  readonly gitOpts: { cwd: string; signal: AbortSignal; checkoutEol: GitSyncManifest['checkoutEol'] };
}): Promise<boolean> {
  const { canonicalRoot, turnDir, gitSync, blobBuffers, blobStore, signal, gitOpts } = input;
  if (!gitSync.patchSha256) return false;
  const patchBuf = await resolveBlobBufferAsync(gitSync.patchSha256, blobBuffers, blobStore, signal);
  if (patchBuf.byteLength > GIT_SYNC_MAX_PATCH_BYTES) {
    throw new Error(`remote_cas_git_sync_patch_too_large:${patchBuf.byteLength}`);
  }
  assertSafeGitPatch(patchBuf, canonicalRoot, { allowRelativeSymlinks: true });
  if (patchBuf.byteLength === 0) return false;

  const patchPath = path.join(turnDir, 'sync.patch');
  await fsp.writeFile(patchPath, patchBuf, { mode: 0o600 });
  try {
    await execGitAsync(['apply', '--cached', '--binary', '--whitespace=nowarn', patchPath], gitOpts);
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
        await execGitAsync(['checkout-index', '-f', '-z', '--stdin'], { ...gitOpts, input: `${group.join('\0')}\0` });
      }
    }
  }
  return true;
}

async function materializeUntrackedFilesAsync(input: {
  readonly canonicalRoot: string;
  readonly gitSync: GitSyncManifest;
  readonly appliedPatch: boolean;
  readonly blobBuffers: ReadonlyMap<string, Buffer>;
  readonly blobStore: LocalCasBlobStore;
  readonly signal: AbortSignal;
  readonly gitOpts: { cwd: string; signal: AbortSignal; checkoutEol: GitSyncManifest['checkoutEol'] };
}): Promise<void> {
  const { canonicalRoot, gitSync, appliedPatch, blobBuffers, blobStore, signal, gitOpts } = input;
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
  if (appliedPatch) await execGitAsync(['reset', '--quiet', gitSync.baseCommit], gitOpts);
  for (const entry of resolvedUntracked) {
    if (!isGitIgnorePath(entry.file.path)) writeUntrackedEntry(entry);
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
  const poolDir = await resolveGitPoolDir(input.poolRootDir, input.repoKey ?? gitSync.repoKey ?? '');

  const hasGitDir = fs.existsSync(path.join(canonicalRoot, '.git'));
  const healthy = hasGitDir ? await isGitRepoHealthy(canonicalRoot, signal, gitSync.checkoutEol) : false;

  const gitOpts = { cwd: canonicalRoot, signal, checkoutEol: gitSync.checkoutEol };
  const bundle = createBundleMaterializer({
    gitSync,
    bundlePath: path.join(turnDir, 'sync.bundle'),
    maxBundleBytes,
    blobBuffers,
    blobStore,
    signal,
  });

  try {
    const hydratedViaPool = poolDir
      ? await tryHydrateWorkspaceViaPoolAsync({
          poolDir,
          canonicalRoot,
          gitSync,
          bundle,
          signal,
          gitOpts,
          initialHasGitDir: hasGitDir,
          initialHealthy: healthy,
        })
      : false;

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

      await bundle.materializeIfNeeded();

      const fetchAndAlign = async (): Promise<void> => {
        if (bundle.isMaterialized()) {
          if (gitSync.shallow && !gitSync.incremental) await ensureShallowBoundary(canonicalRoot, gitSync.baseCommit);
          await execGitAsync(['fetch', '--no-tags', bundle.bundlePath, 'HEAD'], { cwd: canonicalRoot, signal });
        }
        if (!(await hasCommitObject(canonicalRoot, gitSync.baseCommit, signal))) {
          throw new Error(`remote_cas_git_sync_base_missing:${gitSync.baseCommit}`);
        }
        await execGitAsync(['checkout', '-f', gitSync.baseCommit], gitOpts);
        await execGitAsync(['reset', '--hard', gitSync.baseCommit], gitOpts);
      };

      try {
        await fetchAndAlign();
      } catch (err) {
        if (signal.aborted) throw err;
        if (gitSync.incremental) {
          throw new Error(`remote_cas_git_sync_base_missing:${gitSync.parentCommit ?? gitSync.baseCommit}`);
        }
        if (!bundle.isMaterialized()) throw err;
        await resetCorruptGitDirAndInit(canonicalRoot, signal);
        await fetchAndAlign();
      }
    }
  } finally {
    if (bundle.hasBundle) await fsp.rm(bundle.bundlePath, { force: true }).catch(() => {});
  }

  const appliedPatch = await applyCachedGitPatchAsync({
    canonicalRoot,
    turnDir,
    gitSync,
    blobBuffers,
    blobStore,
    signal,
    gitOpts,
  });

  await materializeUntrackedFilesAsync({
    canonicalRoot,
    gitSync,
    appliedPatch,
    blobBuffers,
    blobStore,
    signal,
    gitOpts,
  });
}

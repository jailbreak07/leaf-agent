import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { execGitAsync, execGitBufferAsync, isValidGitCommitSha } from '../../git-sync.ts';
import type { GitSyncManifest } from '../../protocol.ts';
import { type BundleMaterializer, raceWithSignal } from './bundle.ts';

const GIT_POOL_REPO_KEY_RE = /^[0-9a-f]{16,64}$/;
const gitPoolLocks = new Map<string, Promise<void>>();

export async function withGitPoolLock<T>(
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

export async function hasCommitObject(workspaceDir: string, commitSha: string, signal?: AbortSignal): Promise<boolean> {
  if (!isValidGitCommitSha(commitSha)) return false;
  try {
    await execGitAsync(['cat-file', '-e', `${commitSha}^{commit}`], { cwd: workspaceDir, signal });
    return true;
  } catch {
    return false;
  }
}

export async function isGitRepoHealthy(
  canonicalRoot: string,
  signal: AbortSignal,
  checkoutEol: GitSyncManifest['checkoutEol'],
): Promise<boolean> {
  try {
    if (!(await fsp.lstat(path.join(canonicalRoot, '.git', 'HEAD'))).isFile()) return false;
    if ((await execGitAsync(['rev-parse', '--is-inside-work-tree'], { cwd: canonicalRoot, signal })).trim() !== 'true') return false;
    await execGitBufferAsync(['status', '--porcelain=v1', '-z'], { cwd: canonicalRoot, signal, checkoutEol });
    return true;
  } catch {
    return false;
  }
}

export async function resetCorruptGitDirAndInit(canonicalRoot: string, signal?: AbortSignal): Promise<void> {
  await fsp.rm(path.join(canonicalRoot, '.git'), { recursive: true, force: true });
  await execGitAsync(['init'], { cwd: canonicalRoot, signal });
}

export async function readShallowBoundaryFile(shallowPath: string): Promise<string[]> {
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

export async function mergeShallowBoundaries(shallowPath: string, commits: readonly string[]): Promise<void> {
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

export async function ensureShallowBoundary(canonicalRoot: string, commitSha: string): Promise<void> {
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

export async function resolveGitPoolDir(
  rawPoolRootDir: string | undefined,
  rawRepoKey: string,
): Promise<string | undefined> {
  const trimmedRoot = rawPoolRootDir?.trim();
  const normalizedKey = rawRepoKey.trim().toLowerCase();
  const effectiveRepoKey = GIT_POOL_REPO_KEY_RE.test(normalizedKey) ? normalizedKey : undefined;
  if (!trimmedRoot || !effectiveRepoKey) return undefined;

  await fsp.mkdir(trimmedRoot, { recursive: true, mode: 0o700 });
  const canonicalPoolRoot = await fsp.realpath(trimmedRoot);
  const candidatePoolDir = path.join(canonicalPoolRoot, `${effectiveRepoKey}.git`);
  if (candidatePoolDir.includes('\n') || candidatePoolDir.includes('\r')) {
    return undefined;
  }
  return candidatePoolDir;
}

export async function tryHydrateWorkspaceViaPoolAsync(input: {
  readonly poolDir: string;
  readonly canonicalRoot: string;
  readonly gitSync: GitSyncManifest;
  readonly bundle: BundleMaterializer;
  readonly signal: AbortSignal;
  readonly gitOpts: { cwd: string; signal: AbortSignal; checkoutEol: GitSyncManifest['checkoutEol'] };
  readonly initialHasGitDir: boolean;
  readonly initialHealthy: boolean;
}): Promise<boolean> {
  const { poolDir, canonicalRoot, gitSync, bundle, signal, gitOpts } = input;
  let hasGitDir = input.initialHasGitDir;
  let healthy = input.initialHealthy;

  const poolResult = await withGitPoolLock(poolDir, signal, async (): Promise<{
    readonly usedPool: boolean;
    readonly poolObjectsDir?: string;
    readonly shallowCommits: readonly string[];
  }> => {
    const requiredBase = gitSync.parentCommit ?? gitSync.baseCommit;
    const poolExists = fs.existsSync(poolDir);
    let poolHealthy = poolExists ? await isBareGitPoolHealthy(poolDir, signal) : false;

    if (gitSync.incremental) {
      if (!poolHealthy || !(await hasCommitObject(poolDir, requiredBase, signal))) {
        return { usedPool: false, shallowCommits: [] };
      }
      if (!(await hasCommitObject(poolDir, gitSync.baseCommit, signal))) {
        await bundle.materializeIfNeeded();
        if (!bundle.isMaterialized()) {
          throw new Error(`remote_cas_git_sync_base_missing:${gitSync.baseCommit}`);
        }
        try {
          await execGitAsync(
            ['fetch', '--no-tags', bundle.bundlePath, `+HEAD:refs/leaf/heads/${gitSync.baseCommit}`],
            { cwd: poolDir, signal },
          );
        } catch (err) {
          if (signal.aborted) throw err;
          throw new Error(`remote_cas_git_sync_base_missing:${requiredBase}`);
        }
      }
    } else {
      if (!poolExists || !poolHealthy) {
        await resetBareGitPoolAndInit(poolDir, signal);
        poolHealthy = true;
      }
      if (!(await hasCommitObject(poolDir, gitSync.baseCommit, signal))) {
        await bundle.materializeIfNeeded();
        if (!bundle.isMaterialized()) {
          throw new Error(`remote_cas_git_sync_base_missing:${gitSync.baseCommit}`);
        }
        const fetchIntoPool = async (): Promise<void> => {
          if (gitSync.shallow) {
            await mergeShallowBoundaries(path.join(poolDir, 'shallow'), [gitSync.baseCommit]);
          }
          await execGitAsync(
            ['fetch', '--no-tags', bundle.bundlePath, `+HEAD:refs/leaf/heads/${gitSync.baseCommit}`],
            { cwd: poolDir, signal },
          );
        };
        try {
          await fetchIntoPool();
        } catch (err) {
          if (signal.aborted) throw err;
          await resetBareGitPoolAndInit(poolDir, signal);
          await fetchIntoPool();
        }
      }
    }

    if (!(await hasCommitObject(poolDir, gitSync.baseCommit, signal))) {
      throw new Error(`remote_cas_git_sync_base_missing:${gitSync.baseCommit}`);
    }
    const canonicalPoolObjectsDir = await fsp.realpath(path.join(poolDir, 'objects'));
    const shallowCommits = await readShallowBoundaryFile(path.join(poolDir, 'shallow'));
    return { usedPool: true, poolObjectsDir: canonicalPoolObjectsDir, shallowCommits };
  });

  if (!poolResult.usedPool || !poolResult.poolObjectsDir) {
    return false;
  }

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
    await execGitAsync(['checkout', '-f', gitSync.baseCommit], gitOpts);
    await execGitAsync(['reset', '--hard', gitSync.baseCommit], gitOpts);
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
  return true;
}

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { errorMessage } from '../cli-output.ts';
import { resolveLinkedWorktree, runGit, spawnGit } from '../../../execd/src/index.ts';
import { buildCleanGitEnv, safeRealpathOrResolve, checkCommitMergedIntoRepoTargets, type ManagedBranchInfo, type ArchiveRefInfo, type WorktreeGitRunner, type WorktreeGitStdinRunner } from '../../../platform/src/index.ts';

const GIT_TIMEOUT_MS = 10_000;

export interface WorktreeChangeInspection {
  readonly path: string;
  readonly isGitWorktree: boolean;
  readonly isDangling: boolean;
  readonly isUnsafe: boolean;
  readonly sourceRepo: string | null;
  readonly branch: string | null;
  readonly hasDirtyChanges: boolean;
  readonly hasUnmergedCommits: boolean;
  readonly hasUnmergedChanges: boolean;
  readonly inspectionError?: string;
}

export interface ScannedWorktreeEntry {
  readonly path: string;
  readonly containerDir: string;
  readonly sourceRepo: string | null;
  readonly branch: string | null;
  readonly status: 'active' | 'residual_clean' | 'residual_unmerged' | 'residual_dangling';
  readonly actorId?: string;
  readonly hasDirtyChanges: boolean;
  readonly hasUnmergedCommits: boolean;
  readonly inspectionError?: string;
}

export interface LocalWorktreeLandscape {
  readonly knownRepos: string[];
  readonly containerDirs: string[];
  readonly activeWorktreePaths: string[];
  readonly worktrees: ScannedWorktreeEntry[];
  readonly managedBranches: ManagedBranchInfo[];
  readonly archiveRefs: ArchiveRefInfo[];
  readonly counts: {
    readonly active: number;
    readonly residual: number;
    readonly residualClean: number;
    readonly residualUnmerged: number;
    readonly residualDangling: number;
    readonly managedBranches: number;
    readonly mergedBranches: number;
    readonly unmergedBranches: number;
    readonly archiveRefs: number;
    readonly expiredArchiveRefs: number;
  };
}

export interface DiscoverLocalWorktreeOptions {
  readonly dataDir?: string;
  readonly stateDbPath?: string;
  readonly settingsPath?: string;
  readonly extraRepos?: readonly string[];
  readonly extraBaseDirs?: readonly string[];
  readonly activeWorktrees?: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: number;
  readonly currentUid?: number | null;
}

export interface LocalWorktreePrunerOptions {
  readonly dataDir?: string;
  readonly stateDbPath?: string;
  readonly settingsPath?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly extraRepos?: readonly string[];
  readonly extraBaseDirs?: readonly string[];
  readonly defaultGracePeriodMs?: number;
  readonly now?: () => number;
}

export async function runCleanGit(
  cwd: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  opts: { noOptionalLocks?: boolean; timeoutMs?: number; allowTrustedGitLfs?: boolean } = {},
): Promise<{ stdout: string; stderr: string }> {
  return runGit(cwd, args, {
    safeDirectory: true,
    noOptionalLocks: opts.noOptionalLocks,
    env: buildCleanGitEnv(env, { noOptionalLocks: opts.noOptionalLocks }),
    timeoutMs: opts.timeoutMs ?? GIT_TIMEOUT_MS,
    allowTrustedGitLfs: opts.allowTrustedGitLfs,
  });
}

export async function runCleanGitWithStdin(
  cwd: string,
  args: readonly string[],
  stdin: string | Buffer,
  env: NodeJS.ProcessEnv = process.env,
  opts: { noOptionalLocks?: boolean; timeoutMs?: number } = {},
): Promise<{ stdout: string; stderr: string }> {
  const res = await spawnGit(cwd, args, {
    safeDirectory: true,
    noOptionalLocks: opts.noOptionalLocks,
    env: buildCleanGitEnv(env, { noOptionalLocks: opts.noOptionalLocks }),
    timeoutMs: opts.timeoutMs ?? GIT_TIMEOUT_MS,
    stdin: typeof stdin === 'string' ? Buffer.from(stdin, 'utf8') : stdin,
  });
  return { stdout: res.stdout.toString('utf8'), stderr: res.stderr.toString('utf8') };
}

export async function resolveWorktreeSourceRepo(worktreeDir: string): Promise<{
  sourceRepo: string | null;
  isDangling: boolean;
  dotGitExists: boolean;
  isStandaloneGitDir: boolean;
}> {
  const dotGitPath = path.join(worktreeDir, '.git');
  let st: fs.Stats;
  try {
    st = await fsp.lstat(dotGitPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return {
      sourceRepo: null,
      isDangling: false,
      dotGitExists: code !== 'ENOENT' && code !== 'ENOTDIR',
      isStandaloneGitDir: false,
    };
  }
  if (st.isDirectory()) {
    const entries = await fsp.readdir(dotGitPath).catch(() => null);
    return {
      sourceRepo: null,
      isDangling: false,
      dotGitExists: true,
      isStandaloneGitDir: Boolean(entries && !entries.includes('commondir')),
    };
  }
  const linked = await resolveLinkedWorktree(worktreeDir);
  let isDangling = false;
  if (!linked && st.isFile() && st.size <= 4096) {
    const pointer = await fsp.readFile(dotGitPath, 'utf8').catch(() => '');
    const target = /^gitdir: ([^\r\n]+)\r?\n?$/.exec(pointer)?.[1]?.trim();
    if (target) {
      try {
        const targetStat = await fsp.stat(path.resolve(worktreeDir, target));
        if (!targetStat.isDirectory()) isDangling = true;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        isDangling = code === 'ENOENT' || code === 'ENOTDIR';
      }
    }
  }
  return { sourceRepo: linked?.repoDir ?? null, isDangling, dotGitExists: true, isStandaloneGitDir: false };
}

export async function inspectWorktreeChanges(
  worktreeDir: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<WorktreeChangeInspection> {
  const abs = path.resolve(worktreeDir);
  const makeInspection = (
    targetPath: string,
    overrides: Partial<Omit<WorktreeChangeInspection, 'path'>> = {},
  ): WorktreeChangeInspection => ({
    path: targetPath,
    isGitWorktree: false,
    isDangling: false,
    isUnsafe: false,
    sourceRepo: null,
    branch: null,
    hasDirtyChanges: false,
    hasUnmergedCommits: false,
    hasUnmergedChanges: false,
    ...overrides,
  });

  try {
    const st = await fsp.lstat(abs);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      return makeInspection(abs, { isUnsafe: true, hasUnmergedChanges: true, inspectionError: 'Not a regular directory' });
    }
  } catch (err) {
    return makeInspection(abs, { isUnsafe: true, hasUnmergedChanges: true, inspectionError: errorMessage(err) });
  }

  const realWt = safeRealpathOrResolve(abs);
  const resolved = await resolveWorktreeSourceRepo(realWt);
  if (resolved.dotGitExists && !resolved.isDangling && !resolved.isStandaloneGitDir && !resolved.sourceRepo) {
    return makeInspection(realWt, {
      isGitWorktree: true,
      isUnsafe: true,
      hasUnmergedChanges: true,
      inspectionError: 'Invalid .git worktree pointers',
    });
  }
  if (resolved.isDangling) return makeInspection(realWt, { isGitWorktree: true, isDangling: true });
  if (!resolved.dotGitExists) return makeInspection(realWt);

  const gitNoLocks: WorktreeGitRunner = (cwd, args) => runCleanGit(cwd, args, env, { noOptionalLocks: true });
  const gitStdinNoLocks: WorktreeGitStdinRunner = (cwd, args, stdin) =>
    runCleanGitWithStdin(cwd, args, stdin, env, { noOptionalLocks: true });
  let hasDirtyChanges = false;
  let hasUnmergedCommits = false;
  let branch: string | null = null;

  try {
    const statusRes = await runCleanGit(
      realWt,
      ['status', '--porcelain=v1', '--untracked-files=normal'],
      env,
      { noOptionalLocks: true, allowTrustedGitLfs: true },
    );
    hasDirtyChanges = statusRes.stdout.trim().length > 0;
  } catch (err) {
    return makeInspection(realWt, {
      isGitWorktree: true,
      sourceRepo: resolved.sourceRepo,
      hasDirtyChanges: true,
      hasUnmergedChanges: true,
      inspectionError: `git status failed: ${errorMessage(err)}`,
    });
  }

  try {
    const trimmed = (await gitNoLocks(realWt, ['rev-parse', '--abbrev-ref', 'HEAD'])).stdout.trim();
    if (trimmed && trimmed !== 'HEAD') branch = trimmed;
  } catch {
    branch = null;
  }

  let wtHead: string | null = null;
  try {
    wtHead = (await gitNoLocks(realWt, ['rev-parse', '--verify', 'HEAD'])).stdout.trim() || null;
  } catch {
    wtHead = null;
  }

  if (resolved.sourceRepo && wtHead) {
    const mergeCheck = await checkCommitMergedIntoRepoTargets(resolved.sourceRepo, wtHead, gitNoLocks, {
      excludeRef: branch ? `refs/heads/${branch}` : undefined,
      runGitWithStdin: gitStdinNoLocks,
    });
    if (mergeCheck.status === 'not_merged') {
      hasUnmergedCommits = true;
    } else if (mergeCheck.status === 'error') {
      return makeInspection(realWt, {
        isGitWorktree: true,
        sourceRepo: resolved.sourceRepo,
        branch,
        hasDirtyChanges,
        hasUnmergedCommits: true,
        hasUnmergedChanges: true,
        inspectionError: 'Failed to verify merge status against source repository target branches',
      });
    }
  } else if (resolved.isStandaloneGitDir || resolved.sourceRepo) {
    hasUnmergedCommits = true;
  }

  return makeInspection(realWt, {
    isGitWorktree: true,
    sourceRepo: resolved.sourceRepo,
    branch,
    hasDirtyChanges,
    hasUnmergedCommits,
    hasUnmergedChanges: hasDirtyChanges || hasUnmergedCommits,
  });
}


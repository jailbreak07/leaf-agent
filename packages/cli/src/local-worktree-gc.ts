// Lightweight in-process Worktree GC & cross-repo worktree/ref scanner for local mode (`leaf up` / Desktop).
// Shares container fencing, `HOME/xwt` discovery, and `refs/heads/leaf/` scanning via `@leaf/platform`.

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { errorMessage } from './cli-output.ts';
import {
  buildCleanGitEnv,
  deleteManagedBranchAfterWorktreeRemoval,
  isManagedWorktreeBranch,
  isWorktreeInitializing,
  pruneMissingWorktreeMetadata,
  pruneOrphanWorktrees,
  resolveGitRepoRoot,
  resolveLinkedWorktree,
  resolveNamedHeadRef,
  resolveWorktreeBaseDir,
  runGit,
  spawnGit,
  withGitWorktreeLock,
  withTransientGitLockRetry,
  type ExecdClient,
  type ExecdWorktreeGcParams,
  type OrphanWorktreeGcReport,
} from '../../execd/src/index.ts';
import {
  MANAGED_WORKTREE_BRANCH_PREFIX,
  TERMINAL_WORKTREE_ACTOR_STATUSES,
  WORKTREE_ARCHIVE_REF_PREFIX,
  buildForbiddenWorktreeContainerDirs,
  checkCommitMergedIntoRepoTargets,
  checkCommitMergedIntoTargets,
  discoverHomeXwtWorktreeContainers,
  isDiscoveredWorktreeContainer,
  isManagedWorktreePath,
  isSafeWorktreeContainerDir,
  isTestRuntime,
  listManagedLeafBranchRefs,
  listWorktreeCheckedOutBranches,
  parseActorWorkspaceBindingJson,
  parseWorktreeArchiveRefsOutput,
  resolveDefaultLocalDataDir,
  resolveRepoMergeTargetRefs,
  resolveWorktreeEnvTmpDir,
  safeRealpathOrResolve,
  siblingLeafWorktreesDir,
  tempWorktreeRoots,
  type ArchiveRefInfo,
  type ManagedBranchInfo,
  type WorktreeGitRunner,
  type WorktreeGitStdinRunner,
} from '../../platform/src/index.ts';
import { hasTableColumn, openReadOnlyDb } from '../../store/src/index.ts';

export {
  WORKTREE_ARCHIVE_REF_PREFIX,
  buildForbiddenWorktreeContainerDirs as buildForbiddenContainerDirs,
  isManagedWorktreeBranch,
  safeRealpathOrResolve,
  type ArchiveRefInfo,
  type ManagedBranchInfo,
};

const GIT_TIMEOUT_MS = 10_000;

function isStrictDescendantPath(parentPath: string, childPath: string): boolean {
  const rel = path.relative(path.resolve(parentPath), path.resolve(childPath));
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function hasSymlinkComponentWithin(rawPath: string, boundaryPath: string): boolean {
  const boundary = path.resolve(boundaryPath);
  const abs = path.resolve(rawPath);
  const rel = path.relative(boundary, abs);
  if (rel === '' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return false;
  let current = boundary;
  for (const segment of rel.split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    try {
      if (fs.lstatSync(current).isSymbolicLink()) return true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return false;
      return true;
    }
  }
  return false;
}

function isForeignOwnedDir(dirPath: string, currentUid: number | null): boolean {
  if (currentUid === null) return false;
  try {
    const st = fs.lstatSync(dirPath);
    return st.uid !== currentUid;
  } catch {
    return false;
  }
}

function hasRawSymlink(rawPath: string): boolean {
  try {
    return fs.lstatSync(path.resolve(rawPath)).isSymbolicLink();
  } catch {
    return false;
  }
}

function resolveCanonicalPath(targetPath: string): string {
  const abs = path.resolve(targetPath);
  const missingSegments: string[] = [];
  let current = abs;
  while (true) {
    try {
      const real = fs.realpathSync(current);
      return missingSegments.length === 0 ? real : path.join(real, ...missingSegments.reverse());
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        return abs;
      }
      // Do not climb past a broken symlink; keep the unresolved path so symlink guards catch it.
      try {
        fs.lstatSync(current);
        return abs;
      } catch (lstatErr) {
        const lstatCode = (lstatErr as NodeJS.ErrnoException)?.code;
        if (lstatCode !== 'ENOENT' && lstatCode !== 'ENOTDIR') {
          return abs;
        }
      }
      const parent = path.dirname(current);
      if (parent === current) {
        return abs;
      }
      missingSegments.push(path.basename(current));
      current = parent;
    }
  }
}

function normalizeDataDirForCompare(targetPath: string): string {
  const real = resolveCanonicalPath(targetPath);
  const parsed = path.parse(real);
  const trimmed = real.length > parsed.root.length ? real.replace(/[\\/]+$/, '') : real;
  return process.platform === 'win32' ? trimmed.replaceAll('/', '\\').toLowerCase() : trimmed;
}

function isCustomNonDefaultDataDir(dataDir: string | undefined, env: NodeJS.ProcessEnv): boolean {
  if (!dataDir) return false;
  const defaultDir = resolveDefaultLocalDataDir({ env: { ...env, LEAF_DATA_DIR: undefined } });
  return normalizeDataDirForCompare(dataDir) !== normalizeDataDirForCompare(defaultDir);
}

function isSameOrDescendantPath(parentPath: string, candidatePath: string): boolean {
  const normParent = normalizeDataDirForCompare(parentPath);
  const normCandidate = normalizeDataDirForCompare(candidatePath);
  if (normCandidate === normParent) return true;
  return isStrictDescendantPath(normParent, normCandidate);
}

function isHostWideAmbientContainer(
  dirPath: string,
  env: NodeJS.ProcessEnv,
  dataDir: string | undefined,
): boolean {
  const realDir = safeRealpathOrResolve(dirPath);
  if (dataDir && isSameOrDescendantPath(dataDir, realDir)) return false;
  const homeDir = env.HOME?.trim() || env.USERPROFILE?.trim() || os.homedir();
  if (homeDir && isSameOrDescendantPath(path.join(homeDir, 'xwt'), realDir)) {
    return true;
  }
  const sharedTempRoots = new Set<string>([
    ...tempWorktreeRoots(resolveWorktreeEnvTmpDir(env), true),
    ...tempWorktreeRoots(os.tmpdir(), true),
  ]);
  for (const root of sharedTempRoots) {
    if (isSameOrDescendantPath(root, realDir)) return true;
  }
  return false;
}

function hasExplicitDataDirMarker(dataDir: string | undefined, env: NodeJS.ProcessEnv): boolean {
  const rawDataDir = env.LEAF_DATA_DIR?.trim();
  return Boolean(
    dataDir &&
      rawDataDir &&
      env.LEAF_WORKTREE_BASE_DIR?.trim() &&
      path.resolve(rawDataDir) === path.resolve(dataDir),
  );
}

export { isSafeWorktreeContainerDir };

/**
 * An explicit `--data-dir` stack receives a private worktree base from buildLeafStackEnv. Use
 * that marker to keep fallback discovery from entering the host's HOME/xwt or shared temp roots.
 * The realpath check also rejects a symlink under the data directory that points outside it.
 */
function resolveScopedDataDirWorktreeBase(
  dataDir: string | undefined,
  env: NodeJS.ProcessEnv,
): string | undefined {
  const rawBase = env.LEAF_WORKTREE_BASE_DIR?.trim();
  if (!dataDir || !rawBase) return undefined;
  const lexicalDataDir = path.resolve(dataDir);
  const lexicalBaseDir = path.resolve(rawBase);
  if (!isStrictDescendantPath(lexicalDataDir, lexicalBaseDir)) return undefined;
  // Inspect the raw path before realpath follows a redirect. This rejects both a symlinked
  // `<dataDir>/worktrees` and a symlinked intermediate component below the instance boundary.
  if (hasRawSymlink(lexicalBaseDir) || hasSymlinkComponentWithin(lexicalBaseDir, lexicalDataDir)) {
    return undefined;
  }
  const dataRoot = resolveCanonicalPath(lexicalDataDir);
  const baseRoot = resolveCanonicalPath(lexicalBaseDir);
  return isStrictDescendantPath(dataRoot, baseRoot) ? baseRoot : undefined;
}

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
  opts: { noOptionalLocks?: boolean; timeoutMs?: number } = {},
): Promise<{ stdout: string; stderr: string }> {
  return runGit(cwd, args, {
    safeDirectory: true,
    noOptionalLocks: opts.noOptionalLocks,
    env: buildCleanGitEnv(env, { noOptionalLocks: opts.noOptionalLocks }),
    timeoutMs: opts.timeoutMs ?? GIT_TIMEOUT_MS,
  });
}

async function runCleanGitWithStdin(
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

async function resolveWorktreeSourceRepo(worktreeDir: string): Promise<{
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
    const statusRes = await gitNoLocks(realWt, ['status', '--porcelain=v1', '--untracked-files=normal']);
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

interface DbWorktreeSnapshot {
  readonly activeBranches: Set<string>;
  readonly activePaths: Map<string, string>;
  readonly candidatePaths: string[];
  readonly candidateRepos: string[];
}

function readSettingsWorkspaceDirsReadOnly(settingsPath: string): string[] {
  const dirs: string[] = [];
  try {
    const st = fs.lstatSync(settingsPath);
    if (st.isSymbolicLink() || !st.isFile()) return dirs;
    const raw = JSON.parse(fs.readFileSync(settingsPath, 'utf8').replace(/^\uFEFF/, '')) as Record<string, unknown>;
    for (const key of ['workspaceDir', 'defaultWorkspace']) {
      const val = raw[key];
      if (typeof val === 'string' && val.trim() !== '') dirs.push(path.resolve(val.trim()));
    }
  } catch {
    // Missing or unreadable settings.json.
  }
  return dirs;
}

function readDbWorktreeSnapshot(stateDbPath: string | undefined, liveOnly = false): DbWorktreeSnapshot {
  const activeBranches = new Set<string>();
  const protectActor = (id: string, branch?: string | null) => {
    if (branch) activeBranches.add(branch.replace(/^refs\/heads\//, ''));
    if (id) {
      activeBranches.add(`${MANAGED_WORKTREE_BRANCH_PREFIX}${id}`);
      activeBranches.add(`${MANAGED_WORKTREE_BRANCH_PREFIX}${id}/head`);
    }
  };
  const activePaths = new Map<string, string>();
  const candidatePaths: string[] = [];
  const candidateRepos: string[] = [];

  if (!stateDbPath || (!liveOnly && !fs.existsSync(stateDbPath))) {
    return { activePaths, activeBranches, candidatePaths, candidateRepos };
  }

  let db: ReturnType<typeof openReadOnlyDb> | null = null;
  try {
    db = openReadOnlyDb(stateDbPath);
    db.exec('BEGIN');
    const hasActors = Boolean(
      db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'actors' LIMIT 1`).get(),
    );
    if (liveOnly && !hasActors) throw new Error('Cannot verify active workers');
    if (hasActors) {
      const hasWorkspaceJson = hasTableColumn(db, 'actors', 'workspace_json');
      const sql = hasWorkspaceJson
        ? `SELECT id, status, work_dir, workspace_json FROM actors`
        : `SELECT id, status, work_dir FROM actors`;
      const rows = db.prepare(liveOnly ? `${sql} WHERE status NOT IN ('exited', 'closed', 'killed')` : sql).all() as Array<{
        id?: string;
        status?: string;
        work_dir?: string | null;
        workspace_json?: string | null;
      }>;
      for (const row of rows) {
        const actorId = typeof row.id === 'string' ? row.id : '';
        const isActive = !TERMINAL_WORKTREE_ACTOR_STATUSES.has(typeof row.status === 'string' ? row.status : '');
        if (isActive) protectActor(actorId);
        if (typeof row.work_dir === 'string' && row.work_dir.trim() !== '') {
          const realWorkDir = safeRealpathOrResolve(row.work_dir.trim());
          candidatePaths.push(realWorkDir);
          if (isActive) activePaths.set(realWorkDir, actorId);
        }
        if (typeof row.workspace_json === 'string' && row.workspace_json.trim() !== '') {
          const parsed = parseActorWorkspaceBindingJson(row.workspace_json);
          if (parsed) {
            if ('root' in parsed && parsed.root) {
              const realRoot = safeRealpathOrResolve(parsed.root);
              candidatePaths.push(realRoot);
              if (isActive) activePaths.set(realRoot, actorId);
            }
            if (parsed.kind === 'worktree' && parsed.repo) {
              if (isActive) protectActor(actorId, parsed.branch);
              candidateRepos.push(safeRealpathOrResolve(parsed.repo));
            }
          }
        }
      }
    }

    const hasLeases = Boolean(
      db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'worktree_leases' LIMIT 1`).get(),
    );
    if (liveOnly && !hasLeases) throw new Error('Cannot verify worktree leases');
    if (hasLeases) {
      const leaseRows = db
        .prepare(
          liveOnly
            ? "SELECT actor_id, worktree_path, branch, status FROM worktree_leases WHERE status NOT IN ('released', 'expired', 'revoked')"
            : 'SELECT actor_id, worktree_path, status FROM worktree_leases',
        )
        .all() as Array<{ actor_id?: string; branch?: string; worktree_path?: string | null; status?: string }>;
      for (const row of leaseRows) {
        if (typeof row.worktree_path !== 'string' || row.worktree_path.trim() === '') continue;
        const realPath = safeRealpathOrResolve(row.worktree_path.trim());
        candidatePaths.push(realPath);
        const st = typeof row.status === 'string' ? row.status : '';
        if (st !== 'released' && st !== 'expired' && st !== 'revoked') {
          protectActor(row.actor_id ?? '', row.branch);
          if (!activePaths.has(realPath)) {
            activePaths.set(realPath, typeof row.actor_id === 'string' ? row.actor_id : 'lease');
          }
        }
      }
    }
  } catch (err) {
    if (liveOnly) throw err;
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
  return { activePaths, activeBranches, candidatePaths, candidateRepos };
}

export async function listRepoManagedBranches(
  repoDir: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ManagedBranchInfo[]> {
  const realRepo = safeRealpathOrResolve(repoDir);
  if (!fs.existsSync(realRepo)) return [];
  const gitNoLocks: WorktreeGitRunner = (cwd, args) => runCleanGit(cwd, args, env, { noOptionalLocks: true });
  const gitStdinNoLocks: WorktreeGitStdinRunner = (cwd, args, stdin) =>
    runCleanGitWithStdin(cwd, args, stdin, env, { noOptionalLocks: true });
  const checkedOutBranches = await listWorktreeCheckedOutBranches(realRepo, gitNoLocks).catch(
    () => new Set<string>(),
  );
  const target = await resolveNamedHeadRef(realRepo, env);
  if (target) checkedOutBranches.add(target.slice('refs/heads/'.length));
  const mergeTargets = await resolveRepoMergeTargetRefs(realRepo, gitNoLocks);

  const rawRefs = await listManagedLeafBranchRefs(realRepo, gitNoLocks);
  const branches: ManagedBranchInfo[] = [];
  for (const { ref, branch, sha } of rawRefs) {
    if (!isManagedWorktreeBranch(branch)) continue;
    const candidateTargets = mergeTargets.filter((t) => t.ref !== ref);
    const mergeStatus = await checkCommitMergedIntoTargets(realRepo, sha, candidateTargets, gitNoLocks, {
      runGitWithStdin: gitStdinNoLocks,
    });
    branches.push({
      repo: realRepo,
      branch,
      ref,
      sha,
      checkedOut: checkedOutBranches.has(branch),
      merged: mergeStatus.status === 'merged',
    });
  }
  return branches.sort((a, b) => a.branch.localeCompare(b.branch));
}

export async function listRepoArchiveRefs(
  repoDir: string,
  env: NodeJS.ProcessEnv = process.env,
  now: number = Date.now(),
): Promise<ArchiveRefInfo[]> {
  const realRepo = safeRealpathOrResolve(repoDir);
  if (!fs.existsSync(realRepo)) return [];
  try {
    const res = await runCleanGit(
      realRepo,
      [
        'for-each-ref',
        '--format=%(refname)%01%(objectname)%01%(committerdate:unix)%01%(contents)%00',
        WORKTREE_ARCHIVE_REF_PREFIX,
      ],
      env,
      { noOptionalLocks: true },
    );
    return parseWorktreeArchiveRefsOutput(realRepo, res.stdout, now);
  } catch {
    return [];
  }
}

export async function scanLocalWorktreeLandscape(
  opts: DiscoverLocalWorktreeOptions = {},
): Promise<LocalWorktreeLandscape> {
  const env = opts.env ?? process.env;
  const now = opts.now ?? Date.now();
  const dataDir = opts.dataDir
    ? path.resolve(opts.dataDir)
    : env.LEAF_DATA_DIR?.trim()
      ? path.resolve(env.LEAF_DATA_DIR.trim())
      : undefined;
  const stateDbPath = opts.stateDbPath ?? (dataDir ? path.join(dataDir, 'state.db') : undefined);
  const settingsPath =
    opts.settingsPath ?? env.LEAF_SETTINGS_PATH?.trim() ?? (dataDir ? path.join(dataDir, 'settings.json') : undefined);

  const dbSnap = readDbWorktreeSnapshot(stateDbPath);
  const scopedDataDirWorktreeBase = resolveScopedDataDirWorktreeBase(dataDir, env);
  const settingsWorkspaceDirs = settingsPath ? readSettingsWorkspaceDirsReadOnly(settingsPath) : [];
  const settingsSiblingContainers = new Set<string>();
  for (const workspaceDir of settingsWorkspaceDirs) {
    const sibling = siblingLeafWorktreesDir(workspaceDir);
    if (!sibling || !isSafeWorktreeContainerDir(sibling, env)) continue;
    settingsSiblingContainers.add(safeRealpathOrResolve(sibling));
  }
  // The explicit stack marker is authoritative even when its base is malformed. A failed
  // containment check must disable discovery, never reopen HOME/xwt or shared temp fallbacks.
  const isScopedDataDirScan = hasExplicitDataDirMarker(dataDir, env);
  // A custom non-default `--data-dir` (without an explicit host-level LEAF_WORKTREE_BASE_DIR)
  // must stay scoped to that dataDir and its own recorded metadata instead of scanning host-wide
  // HOME/xwt/* or shared /tmp|/var/tmp worktree roots.
  const isCustomDataDirWithoutHostWorktreeBase =
    isCustomNonDefaultDataDir(dataDir, env) && !env.LEAF_WORKTREE_BASE_DIR?.trim();
  const skipHostWideWorktreeFallback = isScopedDataDirScan || isCustomDataDirWithoutHostWorktreeBase;
  const activeMap = new Map<string, string>(dbSnap.activePaths);
  for (const raw of opts.activeWorktrees ?? []) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const real = safeRealpathOrResolve(trimmed);
    if (!activeMap.has(real)) activeMap.set(real, 'active');
  }

  const repoSet = new Set<string>();
  const containerSet = new Set<string>();
  const registerContainer = (dirPath: string | null | undefined, allowSettingsSibling = false) => {
    if (!dirPath?.trim()) return;
    const rawDir = dirPath.trim();
    // Check the raw path before canonicalization. Passing the realpath here would turn a
    // symlinked container into an apparently regular directory and defeat the platform fence.
    if (!isSafeWorktreeContainerDir(rawDir, env)) return;
    if (skipHostWideWorktreeFallback && dataDir && hasSymlinkComponentWithin(rawDir, dataDir)) return;
    const realDir = safeRealpathOrResolve(rawDir);
    if (
      isScopedDataDirScan &&
      (!scopedDataDirWorktreeBase ||
        (!isStrictDescendantPath(scopedDataDirWorktreeBase, realDir) &&
          realDir !== scopedDataDirWorktreeBase &&
          !(allowSettingsSibling && settingsSiblingContainers.has(realDir))))
    ) {
      return;
    }
    if (isSafeWorktreeContainerDir(realDir, env)) {
      containerSet.add(realDir);
    }
  };
  const registerRepo = async (dirPath: string | null | undefined, allowSettingsSibling = false) => {
    if (!dirPath?.trim()) return;
    const abs = path.resolve(dirPath.trim());
    if (!fs.existsSync(abs)) return;
    const wtSource = await resolveWorktreeSourceRepo(abs);
    if (wtSource.sourceRepo) {
      repoSet.add(wtSource.sourceRepo);
      const parent = path.dirname(safeRealpathOrResolve(abs));
      if (isDiscoveredWorktreeContainer(parent)) registerContainer(parent);
      registerContainer(siblingLeafWorktreesDir(wtSource.sourceRepo), allowSettingsSibling);
      return;
    }
    if (wtSource.dotGitExists && !wtSource.isStandaloneGitDir) return;
    const repoRoot = await resolveGitRepoRoot(abs);
    if (repoRoot) {
      const realRepo = safeRealpathOrResolve(repoRoot);
      repoSet.add(realRepo);
      registerContainer(siblingLeafWorktreesDir(realRepo), allowSettingsSibling);
    }
  };

  for (const wsDir of settingsWorkspaceDirs) {
    await registerRepo(wsDir, true);
  }
  const envRepoAnchors = [env.LEAF_WORKSPACE_DIR, env.LEAF_REPO_DIR].filter(
    (anchor): anchor is string => {
      const trimmed = anchor?.trim();
      if (!trimmed) return false;
      return !isCustomDataDirWithoutHostWorktreeBase || Boolean(dataDir && isSameOrDescendantPath(dataDir, trimmed));
    },
  );
  for (const anchor of [...envRepoAnchors, ...(opts.extraRepos ?? []), ...dbSnap.candidateRepos]) {
    if (anchor) await registerRepo(anchor);
  }
  for (const p of [...dbSnap.candidatePaths, ...activeMap.keys()]) {
    const parent = path.dirname(p);
    if (isDiscoveredWorktreeContainer(parent)) registerContainer(parent);
    await registerRepo(p);
  }

  registerContainer(env.LEAF_WORKTREE_BASE_DIR?.trim());
  if (dataDir) registerContainer(path.join(dataDir, 'worktrees'));
  for (const dir of opts.extraBaseDirs ?? []) registerContainer(dir);
  if (!skipHostWideWorktreeFallback) {
    for (const xwtDir of discoverHomeXwtWorktreeContainers(env, opts.env !== undefined)) registerContainer(xwtDir);
  }

  const currentUid =
    opts.currentUid !== undefined
      ? opts.currentUid
      : typeof process.getuid === 'function'
        ? process.getuid()
        : null;
  const sharedSystemTmpContainers = new Set<string>([
    ...tempWorktreeRoots(os.tmpdir(), true).map((dir) => safeRealpathOrResolve(dir)),
    ...tempWorktreeRoots(resolveWorktreeEnvTmpDir(env), true).map((dir) => safeRealpathOrResolve(dir)),
  ]);

  const isolatedTestEnv =
    (isTestRuntime(process.env) || isTestRuntime(env)) &&
    opts.env !== undefined &&
    !env.LEAF_WORKTREE_BASE_DIR?.trim();
  if (!skipHostWideWorktreeFallback) {
    for (const root of tempWorktreeRoots(resolveWorktreeEnvTmpDir(env), !isolatedTestEnv && process.platform !== 'win32')) {
      if (isForeignOwnedDir(root, currentUid)) continue;
      registerContainer(root);
    }
  }

  for (const repo of [...repoSet]) {
    try {
      const wtList = await runCleanGit(repo, ['worktree', 'list', '--porcelain'], env, { noOptionalLocks: true });
      for (const line of wtList.stdout.split(/\r?\n/)) {
        if (!line.startsWith('worktree ')) continue;
        const wtPath = line.slice('worktree '.length).trim();
        if (!wtPath) continue;
        const realWt = safeRealpathOrResolve(wtPath);
        if (realWt !== repo && isManagedWorktreePath(realWt, env)) {
          const wtParent = path.dirname(realWt);
          if (isCustomDataDirWithoutHostWorktreeBase && isHostWideAmbientContainer(wtParent, env, dataDir)) {
            continue;
          }
          registerContainer(wtParent);
        }
      }
    } catch {
      // ignore unreadable repo
    }
  }

  const worktrees: ScannedWorktreeEntry[] = [];
  const seenWorktrees = new Set<string>();

  for (const containerDir of [...containerSet].sort()) {
    const isSharedSystemContainer = sharedSystemTmpContainers.has(containerDir);
    if (isSharedSystemContainer && isForeignOwnedDir(containerDir, currentUid)) {
      containerSet.delete(containerDir);
      continue;
    }
    let entries: fs.Dirent[];
    try {
      entries = await fsp.readdir(containerDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (ent.name.startsWith('.') || ent.isSymbolicLink()) continue;
      const candidatePath = path.join(containerDir, ent.name);
      let lstat: fs.Stats;
      try {
        lstat = await fsp.lstat(candidatePath);
      } catch {
        continue;
      }
      if (lstat.isSymbolicLink() || !lstat.isDirectory()) continue;
      if (isSharedSystemContainer && currentUid !== null && lstat.uid !== currentUid) continue;
      const realCandidate = safeRealpathOrResolve(candidatePath);
      if (seenWorktrees.has(realCandidate)) continue;
      seenWorktrees.add(realCandidate);

      const inspection = await inspectWorktreeChanges(realCandidate, env);
      if (inspection.isUnsafe) continue;
      if (inspection.sourceRepo) repoSet.add(inspection.sourceRepo);

      const activeActorId = activeMap.get(realCandidate);
      const isInitializing =
        activeActorId === undefined ? await isWorktreeInitializing(realCandidate, now).catch(() => true) : false;
      const status: ScannedWorktreeEntry['status'] =
        activeActorId !== undefined || isInitializing
          ? 'active'
          : inspection.isDangling
            ? 'residual_dangling'
            : inspection.hasUnmergedChanges
              ? 'residual_unmerged'
              : 'residual_clean';

      worktrees.push({
        path: realCandidate,
        containerDir,
        sourceRepo: inspection.sourceRepo,
        branch: inspection.branch,
        status,
        ...(activeActorId !== undefined
          ? { actorId: activeActorId }
          : isInitializing
            ? { actorId: 'initializing' }
            : {}),
        hasDirtyChanges: inspection.hasDirtyChanges,
        hasUnmergedCommits: inspection.hasUnmergedCommits,
        ...(inspection.inspectionError ? { inspectionError: inspection.inspectionError } : {}),
      });
    }
  }

  worktrees.sort((a, b) => a.path.localeCompare(b.path));
  const knownRepos = [...repoSet].sort();
  const containerDirs = [...containerSet].sort();
  const managedBranches: ManagedBranchInfo[] = [];
  const archiveRefs: ArchiveRefInfo[] = [];
  for (const repo of knownRepos) {
    managedBranches.push(...(await listRepoManagedBranches(repo, env)));
    archiveRefs.push(...(await listRepoArchiveRefs(repo, env, now)));
  }

  const active = worktrees.filter((w) => w.status === 'active').length;
  const residualClean = worktrees.filter((w) => w.status === 'residual_clean').length;
  const residualUnmerged = worktrees.filter((w) => w.status === 'residual_unmerged').length;
  const residualDangling = worktrees.filter((w) => w.status === 'residual_dangling').length;

  return {
    knownRepos,
    containerDirs,
    activeWorktreePaths: [...activeMap.keys()].sort(),
    worktrees,
    managedBranches,
    archiveRefs,
    counts: {
      active,
      residual: residualClean + residualUnmerged + residualDangling,
      residualClean,
      residualUnmerged,
      residualDangling,
      managedBranches: managedBranches.length,
      mergedBranches: managedBranches.filter((b) => b.merged).length,
      unmergedBranches: managedBranches.filter((b) => !b.merged).length,
      archiveRefs: archiveRefs.length,
      expiredArchiveRefs: archiveRefs.filter((r) => r.expired).length,
    },
  };
}

function makeSkippedGcReport(baseDir: string, skippedReason = 'unsafe_base_dir'): OrphanWorktreeGcReport {
  return {
    baseDir: path.resolve(baseDir),
    scanned: 0,
    pruned: [],
    archived: [],
    skippedActive: [],
    skippedRecent: [],
    skippedUnsafe: [path.resolve(baseDir)],
    skippedReason,
    errors: [],
  };
}

function resolveSafeContainerInput(
  rawPath: string,
  env: NodeJS.ProcessEnv,
  dataDir: string | undefined,
  scopedBase: string | undefined,
): string | undefined {
  const abs = path.resolve(rawPath);
  let st: fs.Stats;
  try {
    st = fs.lstatSync(abs);
  } catch {
    return undefined;
  }
  if (st.isSymbolicLink() || !st.isDirectory()) return undefined;
  if (dataDir && hasSymlinkComponentWithin(abs, dataDir)) return undefined;
  if (!isSafeWorktreeContainerDir(abs, env)) return undefined;
  const real = safeRealpathOrResolve(abs);
  if (hasExplicitDataDirMarker(dataDir, env)) {
    if (!scopedBase || (real !== scopedBase && !isStrictDescendantPath(scopedBase, real))) return undefined;
  }
  return real;
}

export function createLocalWorktreePruner(
  opts: LocalWorktreePrunerOptions = {},
): Pick<ExecdClient, 'pruneWorktrees'> {
  const env = opts.env ?? process.env;
  const dataDir = opts.dataDir ?? env.LEAF_DATA_DIR?.trim();
  const dbPath = opts.stateDbPath ?? (dataDir ? path.join(dataDir, 'state.db') : undefined);
  const nowFn = opts.now ?? Date.now;

  return {
    async pruneWorktrees(params: ExecdWorktreeGcParams): Promise<OrphanWorktreeGcReport> {
      const now = nowFn();
      const extraBaseDirs = [...(opts.extraBaseDirs ?? []), ...(params.extraBaseDirs ?? [])];
      const dataDirForScope = opts.dataDir ?? dataDir;
      const rawScopedBase = env.LEAF_WORKTREE_BASE_DIR?.trim();
      const scopedBase = resolveScopedDataDirWorktreeBase(dataDirForScope, env);
      const isScopedDataDirScan = hasExplicitDataDirMarker(dataDirForScope, env);
      if (isScopedDataDirScan && (!scopedBase || !rawScopedBase || hasRawSymlink(rawScopedBase))) {
        return makeSkippedGcReport(rawScopedBase || path.join(dataDirForScope!, 'worktrees'));
      }
      const landscape = await scanLocalWorktreeLandscape({
        dataDir: opts.dataDir,
        stateDbPath: opts.stateDbPath,
        settingsPath: opts.settingsPath,
        extraRepos: [...(opts.extraRepos ?? []), ...(params.sourceRepos ?? [])],
        extraBaseDirs: [...extraBaseDirs, ...(params.baseDir ? [params.baseDir] : [])],
        activeWorktrees: params.activeWorktrees,
        env,
        now,
      });

      const prunable = new Map(
        landscape.worktrees
          .filter(
            (wt) =>
              wt.status === 'residual_dangling' ||
              ((wt.status === 'residual_clean' || wt.status === 'residual_unmerged') &&
                wt.sourceRepo !== null &&
                !wt.inspectionError &&
                isManagedWorktreeBranch(wt.branch)),
          )
          .map((wt) => [wt.path, wt]),
      );
      const liveDb = opts.stateDbPath ?? (dbPath && fs.existsSync(dbPath) ? dbPath : undefined);
      const readLive = () => readDbWorktreeSnapshot(liveDb, true);
      const initialLive = readLive();
      const activeBranches = new Set(initialLive.activeBranches);
      const paramActiveBranches = 'activeBranches' in params ? params.activeBranches : undefined;
      for (const b of paramActiveBranches ?? []) {
        const normalized = b.trim().replace(/^refs\/heads\//, '');
        if (normalized) activeBranches.add(normalized);
      }
      const activeActorIds = new Set<string>(
        ('activeActorIds' in params ? params.activeActorIds : undefined) ?? [],
      );
      for (const actorId of initialLive.activePaths.values()) {
        if (actorId) activeActorIds.add(actorId);
      }
      for (const p of landscape.activeWorktreePaths) {
        const base = path.basename(p);
        if (base && base !== '.' && base !== '..') {
          activeActorIds.add(base);
          activeBranches.add(`${MANAGED_WORKTREE_BRANCH_PREFIX}${base}`);
          activeBranches.add(`${MANAGED_WORKTREE_BRANCH_PREFIX}${base}/head`);
        }
      }

      const mergedExtraBaseDirs = Array.from(
        new Set<string>(
          [
            ...extraBaseDirs
              .map((d) => resolveSafeContainerInput(d, env, dataDirForScope, scopedBase))
              .filter((d): d is string => d !== undefined),
            ...landscape.containerDirs,
          ],
        ),
      );
      let envGraceMs: number | undefined;
      if (env.LEAF_WORKTREE_GC_GRACE_MS?.trim()) {
        const parsed = Number.parseInt(env.LEAF_WORKTREE_GC_GRACE_MS.trim(), 10);
        if (Number.isFinite(parsed) && parsed >= 0) envGraceMs = parsed;
      }
      const gracePeriodMs = params.minAgeMs ?? opts.defaultGracePeriodMs ?? envGraceMs;
      const sourceDir = landscape.knownRepos.length === 1 ? landscape.knownRepos[0] : undefined;
      const safeRequestedBase = params.baseDir
        ? resolveSafeContainerInput(params.baseDir, env, dataDirForScope, scopedBase)
        : undefined;
      const preferred = resolveWorktreeBaseDir(env, safeRequestedBase, { sourceDir });
      const resolvedPreferred = resolveCanonicalPath(preferred);
      const siblingPreferred =
        !safeRequestedBase && sourceDir ? siblingLeafWorktreesDir(sourceDir) : undefined;
      const resolvedSiblingPreferred = siblingPreferred
        ? resolveCanonicalPath(siblingPreferred)
        : undefined;
      // An explicit data-dir stack may have no worktrees yet, so its private base can be absent
      // while a settings workspace still has a sibling container to sweep. Leaving `baseDir`
      // unset in that case avoids pruneOrphanWorktrees' early return for a missing explicit base
      // and still keeps the env-pinned private root as the primary candidate.
      const omitMissingScopedBase =
        Boolean(params.baseDir) &&
        Boolean(resolveScopedDataDirWorktreeBase(opts.dataDir ?? dataDir, env)) &&
        !fs.existsSync(preferred);
      const isCustomDataDirWithoutHostWorktreeBase =
        isCustomNonDefaultDataDir(dataDirForScope, env) && !env.LEAF_WORKTREE_BASE_DIR?.trim();
      const baseDir =
        !omitMissingScopedBase &&
        (safeRequestedBase ||
          landscape.containerDirs.includes(preferred) ||
          landscape.containerDirs.includes(resolvedPreferred))
          ? preferred
          : !omitMissingScopedBase &&
              resolvedSiblingPreferred &&
              landscape.containerDirs.includes(resolvedSiblingPreferred)
            ? resolvedSiblingPreferred
            : mergedExtraBaseDirs.length === 1 && !env.LEAF_WORKTREE_BASE_DIR?.trim()
              ? mergedExtraBaseDirs[0]
              : isCustomDataDirWithoutHostWorktreeBase && mergedExtraBaseDirs.length === 0 && dataDirForScope
                ? path.join(path.resolve(dataDirForScope), 'worktrees')
                : undefined;

      const report = await pruneOrphanWorktrees({
        env,
        kernelSockPath: null,
        activeWorktrees: params.activeWorktrees,
        activeBranches: [...activeBranches],
        activeActorIds: [...activeActorIds],
        secondaryActiveWorktrees: landscape.activeWorktreePaths,
        getSecondaryActiveWorktrees: () => [...readLive().activePaths.keys()],
        deferBranchCleanup: true,
        async canPrune(candidate) {
          const wt = prunable.get(candidate);
          if (!wt) return false;
          const live = readLive();
          if (live.activePaths.has(candidate)) return false;
          if (wt.status === 'residual_dangling') {
            const base = path.basename(candidate);
            const branchA = `${MANAGED_WORKTREE_BRANCH_PREFIX}${base}`;
            const branchB = `${MANAGED_WORKTREE_BRANCH_PREFIX}${base}/head`;
            if (
              activeActorIds.has(base) ||
              activeBranches.has(branchA) ||
              activeBranches.has(branchB) ||
              live.activeBranches.has(branchA) ||
              live.activeBranches.has(branchB)
            ) {
              return false;
            }
            const current = await inspectWorktreeChanges(candidate, env);
            return current.isGitWorktree && current.isDangling && !current.isUnsafe && !current.sourceRepo;
          }
          if (!wt.sourceRepo || !wt.branch || activeBranches.has(wt.branch) || live.activeBranches.has(wt.branch)) {
            return false;
          }
          const current = await inspectWorktreeChanges(candidate, env);
          if (
            current.isUnsafe ||
            current.isDangling ||
            current.inspectionError ||
            current.sourceRepo !== wt.sourceRepo ||
            current.branch !== wt.branch ||
            !isManagedWorktreeBranch(current.branch)
          ) {
            return false;
          }
          if (!(await resolveNamedHeadRef(current.sourceRepo, env))) return false;
          return !readLive().activeBranches.has(wt.branch);
        },
        ...(baseDir ? { baseDir } : {}),
        ...(mergedExtraBaseDirs.length > 0 ? { extraBaseDirs: mergedExtraBaseDirs } : {}),
        ...(gracePeriodMs !== undefined ? { gracePeriodMs } : {}),
        ...(params.dryRun !== undefined ? { dryRun: params.dryRun } : {}),
        now,
      });

      if (params.dryRun) return report;

      const prunedSet = new Set(report.pruned);
      const archivedByRepoAndBranch = new Map<string, Map<string, { archiveRef: string; commitSha: string }>>();
      for (const entry of report.archived) {
        if (!prunedSet.has(entry.worktreeDir)) continue;
        const wt = prunable.get(entry.worktreeDir);
        if (!wt?.sourceRepo || !wt.branch || !isManagedWorktreeBranch(wt.branch)) continue;
        let byBranch = archivedByRepoAndBranch.get(wt.sourceRepo);
        if (!byBranch) {
          byBranch = new Map();
          archivedByRepoAndBranch.set(wt.sourceRepo, byBranch);
        }
        byBranch.set(wt.branch, { archiveRef: entry.archiveRef, commitSha: entry.commitSha });
      }

      const prunedBranches = new Set<string>(report.prunedBranches ?? []);
      const expiredArchiveRefs = new Set<string>(report.expiredArchiveRefs ?? []);

      for (const repo of landscape.knownRepos) {
        if (!fs.existsSync(repo)) continue;
        try {
          await withGitWorktreeLock(repo, 'local-gc.sweep', async () => {
            await pruneMissingWorktreeMetadata(repo, env).catch(() => {});
            const archivedBranches = archivedByRepoAndBranch.get(repo);
            for (const b of await listRepoManagedBranches(repo, env)) {
              if (b.checkedOut || activeBranches.has(b.branch)) continue;
              if (readLive().activeBranches.has(b.branch)) continue;
              if (b.merged) {
                if (await deleteManagedBranchAfterWorktreeRemoval(repo, b.branch, { archived: false, env })) {
                  prunedBranches.add(b.branch);
                }
                continue;
              }
              const archived = archivedBranches?.get(b.branch);
              if (
                archived &&
                (await deleteManagedBranchAfterWorktreeRemoval(repo, b.branch, {
                  snapshot: {
                    branch: b.branch,
                    headSha: b.sha,
                    archived: true,
                    archiveRef: archived.archiveRef,
                    commitSha: archived.commitSha,
                  },
                  env,
                }))
              ) {
                prunedBranches.add(b.branch);
              }
            }
            for (const arch of await listRepoArchiveRefs(repo, env, now)) {
              if (!arch.expired) continue;
              try {
                await withTransientGitLockRetry(() =>
                  runCleanGit(repo, ['update-ref', '--no-deref', '-d', '--', arch.ref, arch.sha], env),
                );
                expiredArchiveRefs.add(arch.ref);
              } catch (err) {
                report.errors.push({ path: arch.ref, error: errorMessage(err) });
              }
            }
          });
        } catch (err) {
          report.errors.push({ path: repo, error: errorMessage(err) });
        }
      }

      if (prunedBranches.size > 0) report.prunedBranches = [...prunedBranches].sort();
      if (expiredArchiveRefs.size > 0) report.expiredArchiveRefs = [...expiredArchiveRefs].sort();
      return report;
    },
  };
}

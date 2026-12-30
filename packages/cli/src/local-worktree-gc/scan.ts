import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { isWorktreeInitializing, resolveGitRepoRoot } from '../../../execd/src/index.ts';
import type { ManagedBranchInfo, ArchiveRefInfo } from '../../../platform/src/index.ts';
import { discoverHomeXwtWorktreeContainers, isDiscoveredWorktreeContainer, isManagedWorktreePath, isSafeWorktreeContainerDir, isTestRuntime, resolveWorktreeEnvTmpDir, safeRealpathOrResolve, siblingLeafWorktreesDir, tempWorktreeRoots } from '../../../platform/src/index.ts';
import { runCleanGit, inspectWorktreeChanges, resolveWorktreeSourceRepo } from './inspect.ts';
import { listRepoManagedBranches, listRepoArchiveRefs } from './metadata.ts';
import { resolveScopedDataDirWorktreeBase, hasExplicitDataDirMarker, hasSymlinkComponentWithin, isCustomNonDefaultDataDir, isHostWideAmbientContainer, isSameOrDescendantPath, isStrictDescendantPath, isForeignOwnedDir } from './common.ts';
import { readDbWorktreeSnapshot, readSettingsWorkspaceDirsReadOnly } from './metadata.ts';
import type { DiscoverLocalWorktreeOptions, LocalWorktreeLandscape, ScannedWorktreeEntry } from './inspect.ts';
import { resolveDefaultLocalDataDir } from '../../../platform/src/index.ts';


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


export type { LocalWorktreeLandscape, LocalWorktreePrunerOptions, DiscoverLocalWorktreeOptions, ScannedWorktreeEntry } from './inspect.ts';

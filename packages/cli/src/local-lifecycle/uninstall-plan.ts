// Dry-run discovery and cleanup planning for `leaf uninstall`.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveDefaultLocalDataDir } from '../../../platform/src/index.ts';
import { sharedTempInUse } from '../local-runtime-state.ts';
import {
  isSafeWorktreeContainerDir,
  safeRealpathOrResolve,
  scanLocalWorktreeLandscape,
  type ArchiveRefInfo,
  type LocalWorktreeLandscape,
  type ManagedBranchInfo,
  type ScannedWorktreeEntry,
} from '../local-worktree-gc.ts';
import {
  computeDirBytesBounded,
  isSameOrChildPath,
  normalizeComparePath,
  resolveLifecycleTargets,
  sameDataDirPath,
} from './runtime-probe.ts';
import { inspectLeafStatus, type LeafStatusReport } from './status.ts';
import {
  buildSharedTempWorktreeContainers,
  canArchiveDirtyWorktree,
  discoverLeafTempDirs,
  isSafeUninstallDataDir,
} from './uninstall-guards.ts';

export interface UninstallWorktreeItem {
  readonly path: string;
  readonly containerDir: string;
  readonly sourceRepo: string | null;
  readonly branch: string | null;
  readonly status: ScannedWorktreeEntry['status'];
  readonly archiveEligible?: boolean;
  readonly archiveRef?: string;
  readonly action: 'remove' | 'skip_unmerged' | 'skip_dirty' | 'skip_unverified';
}

export interface UninstallBranchItem {
  readonly repo: string;
  readonly branch: string;
  readonly merged: boolean;
  readonly checkedOut: boolean;
  readonly action: 'delete' | 'skip_unmerged' | 'skip_checked_out';
}

export interface UninstallArchiveItem {
  readonly repo: string;
  readonly ref: string;
  readonly sha: string;
  readonly action: 'delete';
}

export interface LeafUninstallReport {
  readonly ok: boolean;
  readonly dryRun: boolean;
  readonly force: boolean;
  readonly keepData: boolean;
  readonly runningInstance: {
    readonly running: boolean;
    readonly pid: number | null;
    readonly gatewayUrl: string | null;
    readonly stopped: boolean;
  };
  readonly dataDir: {
    readonly path: string;
    readonly exists: boolean;
    readonly bytes: number;
    readonly action: 'remove' | 'keep' | 'missing' | 'refused_unsafe';
    readonly removed: boolean;
  };
  readonly reportWorkspace: {
    readonly path: string;
    readonly action: 'remove' | 'keep';
    readonly removed: boolean;
  } | null;
  readonly knownRepos: string[];
  readonly worktrees: UninstallWorktreeItem[];
  readonly emptyContainers: string[];
  readonly branches: UninstallBranchItem[];
  readonly archiveRefs: UninstallArchiveItem[];
  readonly tempDirs: Array<{ readonly path: string; readonly action: 'remove'; readonly removed: boolean }>;
  readonly removed: {
    readonly worktrees: string[];
    readonly containers: string[];
    readonly branches: string[];
    readonly archiveRefs: string[];
    readonly tempDirs: string[];
    readonly reportWorkspace: boolean;
    readonly dataDir: boolean;
  };
  readonly skipped: Array<{ readonly target: string; readonly reason: string }>;
  readonly errors: Array<{ readonly target: string; readonly error: string }>;
}

export interface LeafUninstallOptions {
  readonly stateDbPath?: string;
  readonly dataDir?: string;
  readonly extraRepos?: readonly string[];
  readonly tmpDirs?: readonly string[];
  readonly dryRun?: boolean;
  readonly force?: boolean;
  readonly keepData?: boolean;
  readonly stopTimeoutMs?: number;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly now?: number;
  readonly inspectCmdline?: (pid: number, platform: NodeJS.Platform) => Promise<string | null>;
}

export interface UninstallPlanResultOpts {
  readonly ok: boolean;
  readonly dryRun: boolean;
  readonly running: boolean;
  readonly stopped: boolean;
  readonly dataDirAction: LeafUninstallReport['dataDir']['action'];
  readonly dataDirRemoved: boolean;
  readonly tempDirsResult?: Array<{ readonly path: string; readonly action: 'remove'; readonly removed: boolean }>;
}

export interface UninstallPlan {
  readonly env: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
  readonly dryRun: boolean;
  readonly force: boolean;
  readonly keepData: boolean;
  readonly dataDir: string;
  readonly isDefault: boolean;
  readonly envTmpRoot: string;
  readonly sharedTempWorktreeContainers: Set<string>;
  readonly status: LeafStatusReport;
  readonly landscape: LocalWorktreeLandscape;
  readonly worktrees: UninstallWorktreeItem[];
  readonly emptyContainers: string[];
  readonly branches: UninstallBranchItem[];
  readonly archiveRefs: UninstallArchiveItem[];
  readonly tempDirs: Array<{ readonly path: string; readonly action: 'remove'; readonly removed: boolean }>;
  readonly dataDirAction: LeafUninstallReport['dataDir']['action'];
  readonly reportWorkspace: string | null;
  readonly resolveReports: () => Promise<string | null>;
  readonly removed: {
    worktrees: string[];
    containers: string[];
    branches: string[];
    archiveRefs: string[];
    tempDirs: string[];
    reportWorkspace: boolean;
    dataDir: boolean;
  };
  readonly skipped: Array<{ readonly target: string; readonly reason: string }>;
  readonly errors: Array<{ readonly target: string; readonly error: string }>;
  readonly snapshots: Map<string, { archiveRef: string; commitSha: string; headSha: string }>;
  readonly buildUninstallResult: (resultOpts: UninstallPlanResultOpts) => LeafUninstallReport;
}

export async function planLeafUninstall(opts: LeafUninstallOptions): Promise<UninstallPlan> {
  const env = opts.env ?? process.env;
  const dryRun = opts.dryRun !== false;
  const force = opts.force === true;
  const keepData = opts.keepData === true;
  const { dataDir, settingsPath } = resolveLifecycleTargets(opts.dataDir, env);
  const dataDirExists = fs.existsSync(dataDir);
  const dataDirBytes = dataDirExists ? computeDirBytesBounded(dataDir) : 0;
  const safeDataDir = dataDirExists ? isSafeUninstallDataDir(dataDir, env, opts.platform) : true;

  const status = await inspectLeafStatus({
    stateDbPath: opts.stateDbPath,
    dataDir: opts.dataDir,
    extraRepos: opts.extraRepos,
    env,
    now: opts.now,
    platform: opts.platform,
    inspectCmdline: opts.inspectCmdline,
  });

  const landscape = await scanLocalWorktreeLandscape({
    dataDir,
    stateDbPath: status.stateDbPath,
    settingsPath,
    extraRepos: opts.extraRepos,
    env,
    now: opts.now,
  });

  const platform = opts.platform ?? process.platform;
  const worktrees: UninstallWorktreeItem[] = landscape.worktrees.map((wt) => {
    const archiveEligible = safeDataDir && canArchiveDirtyWorktree(wt, dataDir, platform);
    let action: UninstallWorktreeItem['action'] = 'remove';
    if (wt.hasDirtyChanges) {
      action = force && archiveEligible ? 'remove' : 'skip_dirty';
    } else if (!wt.sourceRepo) {
      if (!(wt.status === 'residual_dangling' && force)) {
        // Missing Git metadata cannot prove a non-empty directory is safe to discard without --force.
        try {
          if (fs.readdirSync(wt.path).length) action = 'skip_unverified';
        } catch {
          action = 'skip_unverified';
        }
      }
    } else if (wt.hasUnmergedCommits && !force) {
      action = 'skip_unmerged';
    }
    return {
      path: wt.path,
      containerDir: wt.containerDir,
      sourceRepo: wt.sourceRepo,
      branch: wt.branch,
      status: wt.status,
      ...(archiveEligible ? { archiveEligible } : {}),
      action,
    };
  });

  // Predict which container directories will become empty if eligible worktrees are removed.
  const skipped: Array<{ target: string; reason: string }> = [];
  const defaultDir = resolveDefaultLocalDataDir({ env: { ...env, LEAF_DATA_DIR: undefined } });
  const isDefault = sameDataDirPath(dataDir, defaultDir, platform);
  const envTmpRoot = safeRealpathOrResolve(env.TMPDIR?.trim() || env.TEMP?.trim() || env.TMP?.trim() || os.tmpdir());
  const sharedTempWorktreeContainers = new Set(
    [...buildSharedTempWorktreeContainers(env)].map((p) => normalizeComparePath(p, platform)),
  );
  const removedWtSet = new Set(
    worktrees.filter((w) => w.action === 'remove').map((w) => normalizeComparePath(w.path, platform)),
  );
  const emptyContainers: string[] = [];
  for (const containerDir of landscape.containerDirs) {
    if (!isSafeWorktreeContainerDir(containerDir, env)) continue;
    const isSharedContainer = sharedTempWorktreeContainers.has(normalizeComparePath(containerDir, platform));
    if (isSharedContainer) {
      if (!isDefault) {
        skipped.push({ target: containerDir, reason: 'shared_worktree_container_non_default_data_dir' });
        continue;
      }
      if (status.running || sharedTempInUse(path.dirname(containerDir)) || sharedTempInUse(envTmpRoot)) {
        skipped.push({ target: containerDir, reason: 'shared_worktree_container_in_use' });
        continue;
      }
    }
    try {
      const entries = fs.readdirSync(containerDir);
      const remaining = entries.filter((name) => {
        if (!isSharedContainer && (name === '.leaf-port-leases.json' || name === '.leaf-port-leases.lock')) {
          return false;
        }
        const full = normalizeComparePath(path.join(containerDir, name), platform);
        return !removedWtSet.has(full);
      });
      if (remaining.length === 0) {
        emptyContainers.push(containerDir);
      } else if (
        isSharedContainer &&
        remaining.every((name) => name === '.leaf-port-leases.json' || name === '.leaf-port-leases.lock')
      ) {
        skipped.push({ target: containerDir, reason: 'shared_worktree_container_has_leases' });
      }
    } catch {
      // ignore
    }
  }

  // Branches checked out ONLY in worktrees scheduled for removal will become free to delete.
  const freedBranchesByRepo = new Map<string, Set<string>>();
  for (const wt of worktrees) {
    if (wt.action === 'remove' && wt.sourceRepo && wt.branch) {
      const set = freedBranchesByRepo.get(wt.sourceRepo) ?? new Set<string>();
      set.add(wt.branch);
      freedBranchesByRepo.set(wt.sourceRepo, set);
    }
  }

  const branches: UninstallBranchItem[] = landscape.managedBranches.map((b: ManagedBranchInfo) => {
    const freedByWorktreeRemoval = freedBranchesByRepo.get(b.repo)?.has(b.branch) === true;
    const stillCheckedOut = b.checkedOut && !freedByWorktreeRemoval;
    let action: UninstallBranchItem['action'];
    if (stillCheckedOut) {
      action = 'skip_checked_out';
    } else if (!b.merged && !force) {
      action = 'skip_unmerged';
    } else {
      action = 'delete';
    }
    return {
      repo: b.repo,
      branch: b.branch,
      merged: b.merged,
      checkedOut: stillCheckedOut,
      action,
    };
  });

  const archiveRefs: UninstallArchiveItem[] = landscape.archiveRefs.map((a: ArchiveRefInfo) => ({
    repo: a.repo,
    ref: a.ref,
    sha: a.sha,
    action: 'delete',
  }));

  // A recursive temp cleanup must not bypass Git's worktree checks or --keep-data.
  const protectedPaths = [dataDir, ...landscape.knownRepos, ...worktrees.map((w) => w.path)].map((p) =>
    safeRealpathOrResolve(p),
  );
  const tempDirPaths = (await discoverLeafTempDirs(env, opts.tmpDirs)).filter((dir) => {
    if (!isDefault || status.running || sharedTempInUse(path.dirname(dir))) {
      skipped.push({ target: dir, reason: !isDefault ? 'shared_temp_non_default_data_dir' : 'shared_temp_in_use' });
      return false;
    }
    const realDir = safeRealpathOrResolve(dir);
    if (!protectedPaths.some((p) => isSameOrChildPath(p, realDir, platform))) return true;
    skipped.push({ target: dir, reason: 'contains_data_repo_or_worktree' });
    return false;
  });
  const tempDirs = tempDirPaths.map((p) => ({ path: p, action: 'remove' as const, removed: false }));

  // Retain settings.json and state.db so a later --force can rediscover skipped repos.
  const preserveIndex = worktrees.some((w) => w.action !== 'remove') ||
    branches.some((b) => b.action !== 'delete');
  const dataDirAction: LeafUninstallReport['dataDir']['action'] = !dataDirExists
    ? 'missing'
    : keepData || (safeDataDir && preserveIndex)
      ? 'keep'
      : safeDataDir
        ? 'remove'
        : 'refused_unsafe';
  // Never infer ownership from a reusable path. Reopen the selected DB and
  // verify the directory marker again immediately before recursive removal.
  const resolveReports = async () => {
    if (dataDirAction !== 'remove' || !status.stateDbExists) return null;
    const { withReadOnlyDb, databaseReportWorkspace } = await import('../../../store/src/index.ts');
    try {
      return withReadOnlyDb(status.stateDbPath, (db) => databaseReportWorkspace(db, env));
    } catch {
      return null;
    }
  };
  const reportWorkspace = await resolveReports();

  const removed = {
    worktrees: [] as string[],
    containers: [] as string[],
    branches: [] as string[],
    archiveRefs: [] as string[],
    tempDirs: [] as string[],
    reportWorkspace: false,
    dataDir: false,
  };
  const errors: Array<{ target: string; error: string }> = [];
  const snapshots = new Map<string, { archiveRef: string; commitSha: string; headSha: string }>();

  for (const wt of worktrees) {
    if (wt.action === 'skip_dirty') {
      const scanned = landscape.worktrees.find((item) => item.path === wt.path);
      skipped.push({
        target: wt.path,
        reason: scanned?.inspectionError
          ? 'dirty_or_unreadable'
          : wt.archiveEligible
            ? 'dirty_worktree (pass --force to archive and remove)'
            : 'dirty_worktree (uncommitted or untracked changes preserved even with --force)',
      });
    } else if (wt.action === 'skip_unverified') {
      skipped.push({
        target: wt.path,
        reason:
          wt.status === 'residual_dangling'
            ? 'dangling_worktree (pass --force to remove)'
            : 'unverified_worktree',
      });
    } else if (wt.action === 'skip_unmerged') {
      skipped.push({ target: wt.path, reason: 'unmerged_changes (pass --force to remove)' });
    }
  }
  for (const b of branches) {
    if (b.action === 'skip_unmerged') {
      skipped.push({ target: `${b.repo}:${b.branch}`, reason: 'unmerged_branch (pass --force to delete)' });
    } else if (b.action === 'skip_checked_out') {
      skipped.push({ target: `${b.repo}:${b.branch}`, reason: 'checked_out_in_worktree' });
    }
  }
  if (dataDirAction === 'refused_unsafe') {
    skipped.push({ target: dataDir, reason: 'unsafe_data_dir_refused' });
  }

  const buildUninstallResult = (resultOpts: UninstallPlanResultOpts): LeafUninstallReport => ({
    ok: resultOpts.ok,
    dryRun: resultOpts.dryRun,
    force,
    keepData,
    runningInstance: {
      running: resultOpts.running,
      pid: status.pid,
      gatewayUrl: status.gatewayUrl,
      stopped: resultOpts.stopped,
    },
    dataDir: {
      path: dataDir,
      exists: dataDirExists,
      bytes: dataDirBytes,
      action: resultOpts.dataDirAction,
      removed: resultOpts.dataDirRemoved,
    },
    reportWorkspace: reportWorkspace ? {
      path: reportWorkspace,
      action: resultOpts.dataDirAction === 'remove' ? 'remove' : 'keep',
      removed: removed.reportWorkspace,
    } : null,
    knownRepos: landscape.knownRepos,
    worktrees: worktrees.map((wt) => {
      const snapshot = snapshots.get(`${wt.sourceRepo}:${wt.branch}`);
      return snapshot ? { ...wt, archiveRef: snapshot.archiveRef } : wt;
    }),
    emptyContainers,
    branches,
    archiveRefs,
    tempDirs: resultOpts.tempDirsResult ?? tempDirs,
    removed,
    skipped,
    errors,
  });

  return {
    env,
    platform,
    dryRun,
    force,
    keepData,
    dataDir,
    isDefault,
    envTmpRoot,
    sharedTempWorktreeContainers,
    status,
    landscape,
    worktrees,
    emptyContainers,
    branches,
    archiveRefs,
    tempDirs,
    dataDirAction,
    reportWorkspace,
    resolveReports,
    removed,
    skipped,
    errors,
    snapshots,
    buildUninstallResult,
  };
}

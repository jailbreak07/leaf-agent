// Locked local uninstall execution and human-readable uninstall formatting (`leaf uninstall`).

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  isProcessAlive,
  isStaleLauncherControlDir,
  OAR_LAUNCHER_CTRL_DIR_PREFIX,
  rmWithRetry,
  withFileLock,
} from '../../../platform/src/index.ts';
import { errorMessage } from '../cli-output.ts';
import { sharedTempInUse, tempLock } from '../local-runtime-state.ts';
import {
  inspectWorktreeChanges,
  isSafeWorktreeContainerDir,
  listRepoManagedBranches,
  runCleanGit,
  safeRealpathOrResolve,
  WORKTREE_ARCHIVE_REF_PREFIX,
} from '../local-worktree-gc.ts';
import {
  formatBytesHuman,
  normalizeComparePath,
  readDesktopFallbackRuntime,
  resolveLifecycleDataDir,
} from './runtime-probe.ts';
import { stopLeafLocalRuntime } from './stop.ts';
import { pathEntryExists } from './uninstall-guards.ts';
import {
  planLeafUninstall,
  type LeafUninstallOptions,
  type LeafUninstallReport,
} from './uninstall-plan.ts';

export async function runLeafUninstall(opts: LeafUninstallOptions = {}): Promise<LeafUninstallReport> {
  if (opts.dryRun !== false) return performUninstall(opts);
  // Hold the lock across discovery and cleanup, outside the tree being deleted.
  const dataDir = resolveLifecycleDataDir(opts.dataDir, opts.env ?? process.env);
  const key = createHash('sha256').update(safeRealpathOrResolve(dataDir)).digest('hex');
  return withFileLock(
    path.join(os.tmpdir(), `leaf-uninstall-${key}.lock`),
    () => performUninstall(opts),
    { timeoutMs: 60_000, staleMs: 5_000 },
  );
}

async function performUninstall(opts: LeafUninstallOptions): Promise<LeafUninstallReport> {
  const plan = await planLeafUninstall(opts);
  const {
    env,
    platform,
    dryRun,
    force,
    dataDir,
    isDefault,
    envTmpRoot,
    sharedTempWorktreeContainers,
    status,
    landscape,
    worktrees,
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
  } = plan;

  let runtimeStopped = false;
  if (dryRun) {
    return buildUninstallResult({
      ok: true,
      dryRun: true,
      running: status.running,
      stopped: false,
      dataDirAction,
      dataDirRemoved: false,
    });
  }

  // Apply mode: stop running local runtime (and any live supervising Desktop host) first, fail-closed.
  const desktopFallback = readDesktopFallbackRuntime(dataDir, opts.platform ?? process.platform);
  const desktopPidLive =
    desktopFallback.desktopPid !== null &&
    (desktopFallback.desktopPid === process.pid || isProcessAlive(desktopFallback.desktopPid));
  if (status.running || desktopPidLive) {
    const stopRes = await stopLeafLocalRuntime({
      dataDir: opts.dataDir,
      force,
      ...(opts.stopTimeoutMs !== undefined ? { timeoutMs: opts.stopTimeoutMs } : {}),
      env,
      platform: opts.platform,
      inspectCmdline: opts.inspectCmdline,
    });
    if (!stopRes.ok) {
      errors.push({
        target: `runtime:${status.pid ?? stopRes.desktopPid ?? dataDir}`,
        error: stopRes.error ?? 'Failed to stop running Leaf runtime before uninstall',
      });
      return buildUninstallResult({
        ok: false,
        dryRun: false,
        running: true,
        stopped: false,
        dataDirAction,
        dataDirRemoved: false,
      });
    }
    runtimeStopped = stopRes.stopped || stopRes.alreadyStopped;
  }

  // 1. Remove eligible managed worktrees.
  const {
    createWorktreeDriver, deleteManagedBranchAfterWorktreeRemoval,
    pruneMissingWorktreeMetadata, withGitWorktreeLock, withTransientGitLockRetry,
  } = await import('../../../execd/src/index.ts');
  const reposToPrune = new Set<string>(landscape.knownRepos);
  for (const wt of worktrees) {
    if (wt.action !== 'remove') continue;
    try {
      if (wt.sourceRepo) {
        const sourceRepo = wt.sourceRepo;
        if (wt.archiveEligible) {
          const current = await inspectWorktreeChanges(wt.path, env);
          if (current.inspectionError || current.path !== wt.path ||
              current.sourceRepo !== sourceRepo || current.branch !== wt.branch) {
            throw new Error(`Worktree changed before archival: ${wt.path}`);
          }
          // The driver filters sensitive paths before staging, refuses oversize
          // files and verifies the snapshot again before draining the checkout.
          await createWorktreeDriver('git').cleanup(wt.path, {
            skipExecdSessionEvict: true,
            awaitTrashDrain: true,
            now: opts.now,
            onArchive({ archived, archiveRef, commitSha, inspection, repoDir }) {
              if (inspection.skippedOversizeFiles.length) {
                throw new Error(`Archive size limit exceeded. Back up large files before removing ${wt.path}`);
              }
              if (!archived || !archiveRef || !commitSha || !inspection.headSha ||
                  repoDir !== sourceRepo || inspection.branch !== wt.branch) {
                throw new Error(`Cannot verify recovery archive for ${wt.path}`);
              }
              snapshots.set(`${sourceRepo}:${wt.branch}`, { archiveRef, commitSha, headSha: inspection.headSha });
            },
          });
        } else {
          await withGitWorktreeLock(sourceRepo, 'local-uninstall.remove', async () => {
            await withTransientGitLockRetry(() =>
              runCleanGit(sourceRepo, ['worktree', 'unlock', '--', wt.path], env),
            ).catch(() => {});
            // Git rechecks dirtiness after shutdown. Never force-remove a checkout
            // that appeared clean during discovery.
            await withTransientGitLockRetry(() =>
              runCleanGit(sourceRepo, ['worktree', 'remove', '--', wt.path], env),
            );
          });
        }
        reposToPrune.add(sourceRepo);
      } else if (wt.status === 'residual_dangling' && force) {
        const recheck = await inspectWorktreeChanges(wt.path, env);
        if (!recheck.isGitWorktree || !recheck.isDangling || recheck.isUnsafe || recheck.sourceRepo) {
          throw new Error(`Worktree is no longer a verified dangling worktree: ${wt.path}`);
        }
        await rmWithRetry(wt.path, { recursive: true, force: true }, { platform });
      } else {
        await fsp.rmdir(wt.path);
      }
      if (!pathEntryExists(wt.path)) {
        removed.worktrees.push(wt.path);
      } else {
        errors.push({
          target: wt.path,
          error: `Worktree directory still exists after removal attempt: ${wt.path}`,
        });
      }
    } catch (err) {
      errors.push({ target: wt.path, error: errorMessage(err) });
    }
  }

  for (const repo of reposToPrune) {
    if (!fs.existsSync(repo)) continue;
    await withGitWorktreeLock(repo, 'local-uninstall.prune', async () => {
      await pruneMissingWorktreeMetadata(repo, env).catch(() => {});
    }).catch(() => {});
  }

  // 2. Remove now-empty `.leaf-worktrees` / managed container directories.
  for (const containerDir of landscape.containerDirs) {
    if (!isSafeWorktreeContainerDir(containerDir, env)) continue;
    const isSharedContainer = sharedTempWorktreeContainers.has(normalizeComparePath(containerDir, platform));
    if (isSharedContainer) {
      if (!isDefault || sharedTempInUse(path.dirname(containerDir)) || sharedTempInUse(envTmpRoot)) {
        continue;
      }
    }
    try {
      const entries = await fsp.readdir(containerDir);
      if (isSharedContainer) {
        // Shared cross-instance temp worktree containers must only be removed when completely empty.
        if (entries.length === 0) {
          await fsp.rmdir(containerDir);
          removed.containers.push(containerDir);
        }
        continue;
      }
      const onlyLeaseFiles = entries.every(
        (name) => name === '.leaf-port-leases.json' || name === '.leaf-port-leases.lock',
      );
      if (entries.length === 0 || onlyLeaseFiles) {
        for (const name of entries) {
          await rmWithRetry(path.join(containerDir, name), { force: true }, { platform }).catch(() => {});
        }
        await fsp.rmdir(containerDir);
        removed.containers.push(containerDir);
      }
    } catch {
      // Non-empty or already removed.
    }
  }

  // 3. Delete eligible `leaf/*` and legacy branches and `refs/leaf/archive/*` soft-archive refs.
  const plannedDeleteBranches = new Set(
    branches.filter((b) => b.action === 'delete').map((b) => `${b.repo}:${b.branch}`),
  );
  // A failed archive must not fall through to an unconditional branch deletion
  // if the checkout was moved or its registration disappeared in the meantime.
  for (const wt of worktrees) {
    if (wt.archiveEligible && !removed.worktrees.includes(wt.path)) {
      plannedDeleteBranches.delete(`${wt.sourceRepo}:${wt.branch}`);
    }
  }
  let hasRemainingRepoArtifacts = false;
  for (const repo of landscape.knownRepos) {
    const liveBranches = await listRepoManagedBranches(repo, env);
    for (const b of liveBranches) {
      const key = `${repo}:${b.branch}`;
      if (b.checkedOut) {
        hasRemainingRepoArtifacts = true;
        if (plannedDeleteBranches.has(key)) {
          errors.push({
            target: key,
            error: `Managed branch ${b.branch} is still checked out after worktree cleanup`,
          });
        }
        continue;
      }
      if (!plannedDeleteBranches.has(key) || (!b.merged && !force)) {
        hasRemainingRepoArtifacts = true;
        continue;
      }
      try {
        const snapshot = snapshots.get(key);
        if (snapshot) {
          // Atomically verify the archive and original tip before deleting the branch.
          const deleted = await deleteManagedBranchAfterWorktreeRemoval(repo, b.branch, {
            snapshot: { ...snapshot, branch: b.branch, archived: true }, env,
          });
          if (!deleted) throw new Error(`Managed branch or recovery archive changed: ${b.branch}`);
        } else {
          const flag = b.merged ? '-d' : '-D';
          await withTransientGitLockRetry(() =>
            runCleanGit(repo, ['branch', flag, '--', b.branch], env),
          );
        }
        removed.branches.push(key);
      } catch (err) {
        hasRemainingRepoArtifacts = true;
        errors.push({
          target: key,
          error: errorMessage(err),
        });
      }
    }

    // Only delete refs from discovery at their original SHAs. Never delete
    // a recovery snapshot created by this uninstall or a concurrent cleanup.
    for (const arch of archiveRefs) {
      if (arch.repo !== repo || !arch.ref.startsWith(WORKTREE_ARCHIVE_REF_PREFIX)) continue;
      try {
        await withTransientGitLockRetry(() =>
          runCleanGit(repo, ['update-ref', '--no-deref', '-d', '--', arch.ref, arch.sha], env),
        );
        removed.archiveRefs.push(`${repo}:${arch.ref}`);
      } catch (err) {
        hasRemainingRepoArtifacts = true;
        errors.push({
          target: `${repo}:${arch.ref}`,
          error: errorMessage(err),
        });
      }
    }
  }

  // 4. Remove current-user Leaf temp directories.
  const updatedTempDirs: Array<{ readonly path: string; readonly action: 'remove'; readonly removed: boolean }> = [];
  for (const t of tempDirs) {
    try {
      const st = await fsp.lstat(t.path);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        updatedTempDirs.push({ ...t, removed: false });
        continue;
      }
      const root = path.dirname(t.path);
      const cleaned = await withFileLock(tempLock(root), async () => {
        if (sharedTempInUse(root)) return false;
        if (path.basename(t.path).startsWith(OAR_LAUNCHER_CTRL_DIR_PREFIX) &&
            !await isStaleLauncherControlDir(t.path, 60_000)) return false;
        await rmWithRetry(t.path, { recursive: true, force: true }, { platform });
        return true;
      });
      if (!cleaned) {
        skipped.push({ target: t.path, reason: 'shared_temp_in_use' });
        continue;
      }
      removed.tempDirs.push(t.path);
      updatedTempDirs.push({ ...t, removed: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        updatedTempDirs.push({ ...t, removed: false });
      } else {
        errors.push({ target: t.path, error: errorMessage(err) });
        updatedTempDirs.push({ ...t, removed: false });
      }
    }
  }

  // 5. Keep reports with retained data. Remove them first so a failure leaves the DB for a retry.
  let finalDataDirAction = dataDirAction;
  const hasRepoResiduals =
    hasRemainingRepoArtifacts ||
    worktrees.some((wt) => wt.action === 'remove' && pathEntryExists(wt.path));
  if (reportWorkspace && !hasRepoResiduals && errors.length === 0) {
    try {
      // A read-only parent would let recursive removal destroy the marker
      // and contents before failing to remove the bucket itself.
      await fsp.access(path.dirname(reportWorkspace), fs.constants.W_OK);
      if (await resolveReports() !== reportWorkspace) {
        throw new Error('Managed report workspace changed during uninstall');
      }
      await rmWithRetry(reportWorkspace, { recursive: true, force: true }, { platform });
      removed.reportWorkspace = true;
      // Other databases share this parent. Only an empty directory may be removed.
      await fsp.rmdir(path.dirname(reportWorkspace)).catch(() => {});
    } catch (err) {
      errors.push({ target: reportWorkspace, error: errorMessage(err) });
    }
  }
  if (finalDataDirAction === 'remove' && (hasRepoResiduals || errors.length > 0)) {
    finalDataDirAction = 'keep';
    skipped.push({
      target: dataDir,
      reason: 'retained_after_cleanup_error (re-run uninstall after resolving errors)',
    });
  }
  if (finalDataDirAction === 'remove') {
    try {
      await rmWithRetry(dataDir, { recursive: true, force: true }, { platform });
      removed.dataDir = true;
    } catch (err) {
      errors.push({ target: dataDir, error: errorMessage(err) });
    }
  }

  return buildUninstallResult({
    ok: errors.length === 0,
    dryRun: false,
    running: status.running,
    stopped: runtimeStopped,
    dataDirAction: finalDataDirAction,
    dataDirRemoved: removed.dataDir,
    tempDirsResult: updatedTempDirs,
  });
}

export function formatLeafUninstallHuman(report: LeafUninstallReport): string {
  const modeHeader = report.dryRun
    ? 'Leaf Agent Uninstall (dry-run preview — no changes made)'
    : `Leaf Agent Uninstall (${!report.ok ? 'completed with errors' : report.skipped.length ? 'completed with skips' : 'completed'})`;
  const lines = [modeHeader];

  if (report.runningInstance.running) {
    lines.push(
      report.dryRun
        ? `  Runtime:    running (pid ${report.runningInstance.pid ?? 'unknown'}) — will stop before cleanup`
        : `  Runtime:    ${report.runningInstance.stopped ? 'stopped' : 'still running'} (pid ${report.runningInstance.pid ?? 'unknown'})`,
    );
  }

  const dataVerb =
    report.dataDir.action === 'remove'
      ? report.dryRun
        ? 'would remove'
        : report.dataDir.removed
          ? 'removed'
          : 'failed'
      : report.dataDir.action;
  lines.push(
    `  Data dir:   ${report.dataDir.path} (${dataVerb}${report.dataDir.exists ? `, ${formatBytesHuman(report.dataDir.bytes)}` : ''})`,
  );
  if (report.reportWorkspace) {
    const { path: reportPath, action, removed: reportRemoved } = report.reportWorkspace;
    const verb = action === 'keep' ? 'keep' : report.dryRun ? 'would remove' : reportRemoved ? 'removed' : 'failed';
    lines.push(`  Reports:    ${reportPath} (${verb})`);
  }

  const removableWts = report.worktrees.filter((w) => w.action === 'remove');
  const skippedWts = report.worktrees.filter((w) => w.action !== 'remove');
  lines.push(
    `  Worktrees:  ${removableWts.length} ${report.dryRun ? 'to remove' : 'targeted'}` +
      `${!report.dryRun ? ` (${report.removed.worktrees.length} removed)` : ''}` +
      `${skippedWts.length > 0 ? `, ${skippedWts.length} skipped` : ''}`,
  );
  const removedWtSet = new Set(report.removed.worktrees);
  for (const wt of report.worktrees) {
    const tag =
      wt.action === 'remove'
        ? report.dryRun
          ? (wt.archiveEligible ? '[archive then remove]' : '[remove]')
          : removedWtSet.has(wt.path)
            ? '[removed]'
            : '[failed]'
        : wt.action === 'skip_dirty'
          ? '[skip: dirty or unreadable]'
          : wt.action === 'skip_unverified'
            ? '[skip: unverified]'
            : '[skip: unmerged]';
    lines.push(`    ${tag} ${wt.path}${wt.branch ? ` (${wt.branch})` : ''}`);
    if (wt.archiveRef) lines.push(`      Recovery ref: ${wt.archiveRef} (${wt.sourceRepo})`);
  }
  if (report.emptyContainers.length > 0) {
    lines.push(
      `  Containers: ${report.emptyContainers.length} empty worktree dir(s) ${report.dryRun ? 'to remove' : `(${report.removed.containers.length} removed)`}`,
    );
    for (const c of report.emptyContainers) {
      lines.push(`    - ${c}`);
    }
  }

  const deletableBranches = report.branches.filter((b) => b.action === 'delete');
  const skippedBranches = report.branches.filter((b) => b.action !== 'delete');
  lines.push(
    `  Branches:   ${deletableBranches.length} leaf/* ${report.dryRun ? 'to delete' : `(${report.removed.branches.length} deleted)`}` +
      `${skippedBranches.length > 0 ? `, ${skippedBranches.length} skipped` : ''}`,
  );
  for (const b of report.branches) {
    const tag =
      b.action === 'delete'
        ? '[delete]'
        : b.action === 'skip_checked_out'
          ? '[skip: checked-out]'
          : '[skip: unmerged]';
    lines.push(`    ${tag} ${b.branch} (${b.repo})`);
  }

  lines.push(
    `  Archives:   ${report.archiveRefs.length} refs/leaf/archive/* ${report.dryRun ? 'to delete' : `(${report.removed.archiveRefs.length} deleted)`}`,
  );
  for (const a of report.archiveRefs) {
    lines.push(`    - ${a.ref} (${a.repo})`);
  }

  lines.push(
    `  Temp dirs:  ${report.tempDirs.length} ${report.dryRun ? 'to remove' : `(${report.removed.tempDirs.length} removed)`}`,
  );
  for (const t of report.tempDirs) {
    lines.push(`    - ${t.path}`);
  }

  for (const item of report.skipped) {
    if (item.reason === 'contains_data_repo_or_worktree') {
      lines.push(`    [skip: contains data, repository or worktree] ${item.target}`);
    }
  }

  if (report.errors.length > 0) {
    lines.push(`  Errors (${report.errors.length}):`);
    for (const e of report.errors) {
      lines.push(`    ! ${e.target}: ${e.error}`);
    }
  }

  if (report.dataDir.action === 'keep' && !report.keepData) {
    lines.push(
      report.errors.length > 0
        ? 'Data retained so cleanup can be retried after resolving errors.'
        : 'Data retained to rediscover skipped worktrees and branches on retry.',
    );
  }
  if (report.dryRun) {
    lines.push('Re-run with `leaf uninstall --apply` (or `--yes`) to execute cleanup.');
  }
  if (
    skippedWts.some(
      (w) =>
        (w.action === 'skip_dirty' && w.archiveEligible) ||
        w.action === 'skip_unmerged' ||
        (w.action === 'skip_unverified' && w.status === 'residual_dangling'),
    ) ||
    skippedBranches.some((b) => b.action === 'skip_unmerged')
  ) {
    lines.push(
      'Pass `--force` as well to archive and remove eligible dirty managed worktrees, and to discard clean unmerged or dangling managed worktrees/branches.',
    );
  }
  return `${lines.join('\n')}\n`;
}

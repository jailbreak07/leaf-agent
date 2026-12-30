import fs from 'node:fs';
import path from 'node:path';
import {
  createWorktreeDriver,
  isManagedWorktreeBranch,
  runGit,
  spawnGit,
} from '../../../../execd/src/index.ts';
import {
  checkCommitMergedIntoRepoTargets,
  isPathWithinOrEqual,
  type WorktreeGitRunner,
  type WorktreeGitStdinRunner,
} from '../../../../platform/src/index.ts';
import { errorMessage } from '../../cli-output.ts';
import {
  canonicalizePathBestEffort,
  hasTable,
  withReadOnlyDbOrProxy,
  type CtxEnv,
} from '../env.ts';
import {
  MANAGED_BRANCH_PREFIX,
  type ActorWorktreeMeta,
  type WorktreeLeaseRef,
} from './bindings.ts';

export function rollbackWorktreeCleanupOptions(branch: string | null | undefined): {
  deleteBranch: boolean;
  forceDeleteBranch: boolean;
} {
  const deleteBranch = isManagedWorktreeBranch(branch);
  return { deleteBranch, forceDeleteBranch: deleteBranch };
}

/**
 * Checks whether `refs/heads/<branch>` exists in `baseRepo` and whether all of its commits
 * are already landed in a named target branch (current named HEAD or default branch via
 * ancestor, rebase/cherry-pick, or squash equivalence).
 */
export async function checkManagedBranchMergedIntoHead(
  baseRepo: string,
  branch: string,
): Promise<{ exists: boolean; merged: boolean }> {
  if (!branch || !fs.existsSync(baseRepo)) {
    return { exists: false, merged: true };
  }
  let branchSha: string;
  try {
    branchSha = (
      await runGit(baseRepo, ['rev-parse', '--verify', `refs/heads/${branch}^{commit}`], {
        noOptionalLocks: true,
        timeoutMs: 10_000,
      })
    ).stdout.trim();
    if (!branchSha) return { exists: false, merged: true };
  } catch {
    return { exists: false, merged: true };
  }
  const gitRunner: WorktreeGitRunner = (cwd, args) =>
    runGit(cwd, args, { noOptionalLocks: true, timeoutMs: 10_000 });
  const gitStdinRunner: WorktreeGitStdinRunner = async (cwd, args, stdin) => {
    const res = await spawnGit(cwd, args, {
      noOptionalLocks: true,
      timeoutMs: 10_000,
      stdin: typeof stdin === 'string' ? Buffer.from(stdin, 'utf8') : stdin,
    });
    return { stdout: res.stdout.toString('utf8'), stderr: res.stderr.toString('utf8') };
  };
  const mergeStatus = await checkCommitMergedIntoRepoTargets(baseRepo, branchSha, gitRunner, {
    excludeRef: `refs/heads/${branch}`,
    runGitWithStdin: gitStdinRunner,
  });
  if (mergeStatus.status === 'error') {
    throw new Error(`Failed to verify merge status for branch "${branch}" in "${baseRepo}"`);
  }
  return { exists: true, merged: mergeStatus.status === 'merged' };
}

export async function listActorWorktreeLeases(
  actorId: string,
  meta: ActorWorktreeMeta,
  ctxEnv: CtxEnv,
  nowMs: number = Date.now(),
): Promise<WorktreeLeaseRef[]> {
  const targetCanon = canonicalizePathBestEffort(meta.worktreePath);
  const matchesTarget = (worktreePath: string, branch: string | null): boolean => {
    const leaseCanon = canonicalizePathBestEffort(worktreePath);
    return (
      isPathWithinOrEqual(leaseCanon, targetCanon) ||
      isPathWithinOrEqual(targetCanon, leaseCanon) ||
      (Boolean(branch) && branch === meta.branch)
    );
  };
  return withReadOnlyDbOrProxy<WorktreeLeaseRef[]>(
    ctxEnv,
    (db) => {
      if (!hasTable(db, 'worktree_leases')) return [];
      const rows = db
        .prepare(
          `SELECT lease_id, worktree_path, branch, lease_epoch
           FROM worktree_leases
           WHERE actor_id = ? AND status IN ('active', 'waiting_node') AND expires_at > ?`,
        )
        .all(actorId, nowMs) as Array<{
        lease_id: string;
        worktree_path: string;
        branch: string | null;
        lease_epoch: number;
      }>;
      return rows
        .filter((row) => matchesTarget(row.worktree_path, row.branch))
        .map((row) => ({
          leaseId: row.lease_id,
          leaseEpoch: Number(row.lease_epoch),
        }));
    },
    async (client) => {
      try {
        const resp = await client.request<{
          leases?: Array<{
            leaseId: string;
            worktreePath: string;
            branch: string | null;
            leaseEpoch: number;
            expiresAt: number;
            status: string;
          }>;
        }>({
          op: 'worktree_lease.list',
          actorId,
          activeOnly: true,
        });
        return (resp?.leases ?? [])
          .filter(
            (row) =>
              (row.status === 'active' || row.status === 'waiting_node') &&
              Number(row.expiresAt) > nowMs &&
              matchesTarget(row.worktreePath, row.branch),
          )
          .map((row) => ({
            leaseId: row.leaseId,
            leaseEpoch: Number(row.leaseEpoch),
          }));
      } catch (err: unknown) {
        if (/operation "worktree_lease\.list" is (?:forbidden|not permitted)/i.test(errorMessage(err))) {
          return [];
        }
        throw err;
      }
    },
  );
}

export async function releaseWorktreeLeases(
  client: {
    request: <T>(req: {
      op: 'worktree_lease.release';
      leaseId: string;
      leaseEpoch: number;
    }) => Promise<T>;
  },
  leasesToRelease: ReadonlyArray<{ leaseId: string; leaseEpoch: number }>,
  releasedLeaseIds: string[],
): Promise<void> {
  for (const lease of leasesToRelease) {
    const relRes = await client.request<{ ok: boolean; reason?: string; released?: boolean }>({
      op: 'worktree_lease.release',
      leaseId: lease.leaseId,
      leaseEpoch: lease.leaseEpoch,
    });
    if (!relRes || relRes.ok !== true) {
      throw new Error(
        `Failed to release worktree lease "${lease.leaseId}" (reason=${relRes?.reason ?? 'unknown'})`,
      );
    }
    releasedLeaseIds.push(lease.leaseId);
  }
}

export async function cleanupActorWorktree(
  meta: ActorWorktreeMeta,
  options?: { deleteBranch?: boolean; forceDeleteBranch?: boolean },
): Promise<{ worktreeRemoved: boolean; branchDeleted: boolean }> {
  const deleteBranch = options?.deleteBranch ?? false;
  if (deleteBranch && !isManagedWorktreeBranch(meta.branch)) {
    throw new Error(
      `Refusing to delete non-managed or protected branch "${meta.branch}" (must start with "${MANAGED_BRANCH_PREFIX}")`,
    );
  }
  let shouldDeleteBranch = Boolean(deleteBranch && meta.branch);
  if (shouldDeleteBranch && fs.existsSync(meta.baseRepo)) {
    try {
      await runGit(meta.baseRepo, ['rev-parse', '--verify', `refs/heads/${meta.branch}`]);
    } catch {
      // Branch was already deleted in a prior attempt; keep cleanup idempotent on retry.
      shouldDeleteBranch = false;
    }
  }
  const existedBefore = fs.existsSync(meta.worktreePath);
  await createWorktreeDriver('git', path.dirname(meta.worktreePath)).cleanup(
    {
      id: meta.worktreeId ?? meta.actorId,
      driver: 'git',
      sourceDir: meta.baseRepo,
      worktreeDir: meta.worktreePath,
      branch: meta.branch,
      writeScope: meta.writeScope,
      symlinkedDirs: [],
      createdAt: meta.createdAt ?? 0,
    },
    {
      deleteBranch: shouldDeleteBranch,
      forceDeleteBranch: shouldDeleteBranch && Boolean(options?.forceDeleteBranch),
      skipArchive: !existedBefore && shouldDeleteBranch && Boolean(options?.forceDeleteBranch),
    },
  );
  return {
    worktreeRemoved: existedBefore || !fs.existsSync(meta.worktreePath),
    branchDeleted: Boolean(deleteBranch && meta.branch && (shouldDeleteBranch || !existedBefore)),
  };
}

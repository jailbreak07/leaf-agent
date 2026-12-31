import fs from 'node:fs';
import path from 'node:path';
import {
  isPathWithinOrEqual,
  parseActorWorkspaceBindingJson,
  withGitWorktreeLockOnCommonDir,
  type ActorWorkspaceBinding,
  type RetainedBranchRecord,
} from '../../../../platform/src/index.ts';
import { queryActiveWorktreeLeases, queryDiscardWorktreeActorRows, type DiscardWorktreeActorRow } from '../../../../store/src/index.ts';
import {
  areSubmodulesSafeToRemove,
  deleteLandedBranch,
  inspectRemoval,
  removeWorktreeWithLockRetryDetailed,
} from '../issue-diff-cleanup.ts';
import { type RouteContext } from '../context.ts';
import { type StoredReviewSnapshot } from './types.ts';
import { REVIEW_STATUS_ARGS, isDiffPathBytesSensitive, runSafeGit, splitBufferNull, type SquashLanding, type VerifiedWorktreeTarget } from '../issue-diff-git.ts';
const OPAQUE_REVIEW_ID_RE = /^rev_[0-9a-f]{24}$/;
const OPAQUE_FILE_ID_RE = /^file_[0-9a-f]{24}$/;

const TERMINAL_ACTOR_STATUSES = new Set(['closed', 'killed', 'exited']);
const IDLE_OR_TERMINAL_ACTOR_STATUSES = new Set(['idle', 'closed', 'killed', 'exited']);

function canonicalizePathBestEffort(rawPath: string): string {
  const abs = path.resolve(rawPath);
  try {
    return fs.realpathSync(abs);
  } catch {
    return abs;
  }
}

type DiscardActorRow = DiscardWorktreeActorRow;

interface DiscardActorUnbindPlan {
  actorId: string;
  patch: { workDir: string | null; workspace: ActorWorkspaceBinding | null };
  rollbackPatch?: { workDir: string | null; workspace: ActorWorkspaceBinding | null };
}

function actorRowTargetsWorktree(
  row: Pick<DiscardActorRow, 'work_dir' | 'workspace_json'>,
  targetWorktreeCanon: string,
): { targetsWorktree: boolean; wsBinding: ActorWorkspaceBinding | null } {
  const wsBinding = parseActorWorkspaceBindingJson(row.workspace_json);
  const candidates: string[] = [];
  if (typeof row.work_dir === 'string' && row.work_dir.trim()) {
    candidates.push(canonicalizePathBestEffort(row.work_dir.trim()));
  }
  if (wsBinding && (wsBinding.kind === 'worktree' || wsBinding.kind === 'dir')) {
    candidates.push(canonicalizePathBestEffort(wsBinding.root));
  }
  const targetsWorktree = candidates.some((c) => isPathWithinOrEqual(c, targetWorktreeCanon));
  return { targetsWorktree, wsBinding };
}

function inspectDiscardActorsAndLeases(
  ctx: RouteContext,
  snapshot: StoredReviewSnapshot & { worktreeReal: string },
):
  | { ok: false }
  | {
      ok: true;
      leasesToRelease: Array<{ leaseId: string; leaseEpoch: number }>;
      unbindPlans: DiscardActorUnbindPlan[];
    } {
  const db = ctx.store.db;
  const targetCanon = canonicalizePathBestEffort(snapshot.worktreeReal);
  const actorRows = queryDiscardWorktreeActorRows(db, snapshot.actorId);

  const primaryRow = actorRows.find((r) => r.id === snapshot.actorId);
  const primaryStatus = typeof primaryRow?.status === 'string' ? primaryRow.status.trim().toLowerCase() : '';
  if (!primaryRow || primaryRow.kind !== 'worker' || !IDLE_OR_TERMINAL_ACTOR_STATUSES.has(primaryStatus)) {
    return { ok: false };
  }

  const unbindPlans: DiscardActorUnbindPlan[] = [];
  for (const row of actorRows) {
    const status = typeof row.status === 'string' ? row.status.trim().toLowerCase() : '';
    const isTerminal = TERMINAL_ACTOR_STATUSES.has(status);
    const { targetsWorktree, wsBinding } = actorRowTargetsWorktree(row, targetCanon);

    if (row.id === snapshot.actorId) {
      const existingBaseOid = wsBinding?.kind === 'worktree' ? wsBinding.baseOid : undefined;
      const retainedBranch: RetainedBranchRecord = {
        repo: snapshot.repoTopLevel,
        branch: snapshot.branch,
        ...(existingBaseOid ? { baseOid: existingBaseOid } : {}),
        discardedAt: Date.now(),
      };
      const patch = isTerminal
        ? { workDir: null, workspace: { kind: 'none', retainedBranch } as ActorWorkspaceBinding }
        : {
            workDir: snapshot.repoTopLevel,
            workspace: { kind: 'dir', root: snapshot.repoTopLevel, retainedBranch } as ActorWorkspaceBinding,
          };
      unbindPlans.push({
        actorId: row.id,
        patch,
        rollbackPatch: {
          workDir: row.work_dir ?? null,
          workspace: wsBinding,
        },
      });
      continue;
    }

    if (!targetsWorktree) continue;
    if (status === 'running') {
      return { ok: false };
    }
    unbindPlans.push({
      actorId: row.id,
      patch: isTerminal
        ? { workDir: null, workspace: null }
        : { workDir: snapshot.repoTopLevel, workspace: { kind: 'dir', root: snapshot.repoTopLevel } },
      rollbackPatch: {
        workDir: row.work_dir ?? null,
        workspace: wsBinding,
      },
    });
  }

  const leasesToRelease: Array<{ leaseId: string; leaseEpoch: number }> = [];
  const leaseRows = queryActiveWorktreeLeases(db, Date.now());
  for (const lease of leaseRows) {
    const leaseCanon = canonicalizePathBestEffort(lease.worktree_path);
    const matches =
      isPathWithinOrEqual(leaseCanon, targetCanon) ||
      isPathWithinOrEqual(targetCanon, leaseCanon) ||
      (lease.actor_id === snapshot.actorId && Boolean(lease.branch) && lease.branch === snapshot.branch);
    if (!matches) continue;
    const hasActiveTurn = typeof lease.turn_id === 'string' && lease.turn_id.trim().length > 0;
    if (lease.actor_id !== snapshot.actorId || hasActiveTurn) {
      return { ok: false };
    }
    leasesToRelease.push({ leaseId: lease.lease_id, leaseEpoch: Number(lease.lease_epoch) });
  }

  return { ok: true, leasesToRelease, unbindPlans };
}

export async function cleanupLandedBranch(ctx: RouteContext, review: VerifiedWorktreeTarget, squash?: SquashLanding) {
  const { actorId, branch, repoTopLevel } = review;
  if (branch !== `leaf/${actorId}/head` || !ctx.bridge.patchActor) return;
  const rows = queryDiscardWorktreeActorRows(ctx.store.db, actorId);
  const owner = rows.find(row => row.id === actorId);
  const workspace = parseActorWorkspaceBindingJson(owner?.workspace_json);
  if (!owner || !workspace || workspace.kind === 'worktree' ||
      workspace.retainedBranch?.branch !== branch || workspace.retainedBranch.repo !== repoTopLevel) return;
  for (const row of rows) {
    const ws = parseActorWorkspaceBindingJson(row.workspace_json);
    const bindings = ws?.kind === 'worktree' ? [ws] : [row !== owner && ws?.retainedBranch, ws?.pendingCleanup];
    if (bindings.some(binding => binding && binding.branch === branch &&
        canonicalizePathBestEffort(binding.repo) === repoTopLevel)) return;
  }
  if (queryActiveWorktreeLeases(ctx.store.db, Date.now()).some(lease => lease.branch === branch)) return;
  if (!await deleteLandedBranch(review, squash)) return;
  // Do not overwrite a new binding acquired during the Git operation.
  const current = queryDiscardWorktreeActorRows(ctx.store.db, actorId).find(row => row.id === actorId);
  if (current?.workspace_json !== owner.workspace_json || current?.work_dir !== owner.work_dir) return;
  const { retainedBranch: _, ...remaining } = workspace;
  await ctx.bridge.patchActor(actorId, { workDir: owner.work_dir, workspace: remaining });
}

export async function discardWorktree(
  ctx: RouteContext,
  activeSnapshot: StoredReviewSnapshot & { worktreeReal: string },
  squash?: SquashLanding,
): Promise<'busy' | 'removed' | 'failed'> {
  // Align dirty detection with GET /diff (do not treat .gitignore-ignored files such as
  // materialized .env* / node_modules as uncommitted source edits), while still blocking
  // staged, unstaged, untracked source files, and dirty submodules.
  const status = await runSafeGit(activeSnapshot.worktreeReal, REVIEW_STATUS_ARGS, {
    timeoutMs: 10_000,
    allowTrustedGitLfs: true,
    lfsEnv: ctx.env ?? process.env,
  });
  if (!status.ok || hasVisibleWorkspaceChanges(status.stdout) || status.truncatedBytes) {
    return 'busy';
  }
  const removal = await inspectRemoval(activeSnapshot.worktreeReal, activeSnapshot.repoCommonDir);
  if (!removal) return 'failed';
  // Pre-flight submodule safety BEFORE releasing leases or unbinding actors so
  // dirty, unpushed, or unverified submodules never orphan an intact worktree.
  if (!await areSubmodulesSafeToRemove(
    activeSnapshot.repoTopLevel,
    activeSnapshot.worktreeReal,
    removal.gitDir,
    activeSnapshot.repoCommonDir,
  )) {
    return 'failed';
  }
  const guard = inspectDiscardActorsAndLeases(ctx, activeSnapshot);
  if (!guard.ok) {
    return 'busy';
  }
  if (!ctx.bridge.patchActor) {
    return 'failed';
  }
  if (guard.leasesToRelease.length > 0 && !ctx.bridge.releaseWorktreeLease) {
    return 'failed';
  }
  // Release leases and unbind actor work_dir / workspace BEFORE deleting the directory
  // so SQLite never retains a dangling deleted worktree path.
  for (const lease of guard.leasesToRelease) {
    await ctx.bridge.releaseWorktreeLease!(lease);
  }
  const appliedPlans: DiscardActorUnbindPlan[] = [];
  const rollbackUnbinds = async () => {
    for (const plan of appliedPlans) {
      if (plan.rollbackPatch) {
        await ctx.bridge.patchActor!(plan.actorId, plan.rollbackPatch).catch(() => {});
      }
    }
  };
  try {
    for (const plan of guard.unbindPlans) {
      await ctx.bridge.patchActor(plan.actorId, plan.patch);
      appliedPlans.push(plan);
    }
  } catch {
    await rollbackUnbinds();
    return 'failed';
  }

  // Only rebind actors when removal failed with the checkout provably intact;
  // never restore a partially deleted/damaged checkout directory.
  const outcome = await removeWorktreeWithLockRetryDetailed(
    activeSnapshot.repoTopLevel, activeSnapshot.worktreeReal, activeSnapshot.head, removal,
  );
  if (!outcome.ok) {
    if (outcome.intact) {
      await rollbackUnbinds();
    }
    return 'failed';
  }
  await cleanupLandedBranch(ctx, activeSnapshot, squash).catch(() => {});
  return 'removed';
}

function stripTrailingSlashBytes(buf: Buffer): Buffer {
  return buf.length > 1 && buf[buf.length - 1] === 0x2f ? buf.subarray(0, buf.length - 1) : buf;
}

function hasVisibleWorkspaceChanges(status: Buffer): boolean {
  const records = splitBufferNull(status, true);
  for (let i = 0; i < records.length; i += 1) {
    const record = records[i]!;
    if (record.length < 4) continue;
    const xy = String.fromCharCode(record[0] ?? 0, record[1] ?? 0);
    const rawPathBytes = record.subarray(3);
    const pathBytes = xy === '??' ? stripTrailingSlashBytes(rawPathBytes) : rawPathBytes;
    if (!isDiffPathBytesSensitive(pathBytes)) return true;
    if (xy.includes('R') || xy.includes('C')) {
      const original = records[++i];
      if (original && !isDiffPathBytesSensitive(original)) return true;
    }
  }
  return false;
}

import { ctxBodyExample } from '../../../../../platform/src/index.ts';
import { cliErrorWriter, errorMessage, extractIssueBoundWorkDir, parseJsonSafe } from '../../../cli-output.ts';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  resolveWorktreeBaseDir,
} from '../../../../../execd/src/index.ts';
import {
  parseDurationMs,
  parseWaitSpec,
  parseWhenTime,
  parseWhenSchedule,
  type SkippedWorkerIssueBinding,
  type WorkerIssueBindingReceipt,
} from '../../../../../kernel/src/index.ts';
import {
  ALLOWED_POLICY_ROLES,
  PolicyStore,
  clampSandboxModeWithRolePolicy,
  formatUnsafeRemoteWorkspaceRootMessage,
  isPathWithinOrEqual,
  matchUnsafeRemoteWorkspaceRoot,
  normalizePolicyRoleName,
  normalizePolicySandboxMode,
  parseActorWorkspaceBindingJson,
  redactSecrets,
  resolveActorRoleModelPolicy,
  tempWorktreeRoots,
  type LeafRuntimePolicy,
  type PolicyRoleName,
  type PolicySandboxMode,
} from '../../../../../platform/src/index.ts';
import {
  buildActorPath,
  hasTableColumn,
  isClosedIssueStatus,
  normalizeIssueId,
  normalizeIssueStatus,
  type ActorHierarchyNode,
} from '../../../../../store/src/index.ts';
import { resolveTextBodyInput } from '../../body-input.ts';
import {
  canonicalizePathBestEffort,
  assertAllowedFlags,
  canUseLocalStateDb,
  canUseReadProxyFallback,
  formatCliFlag,
  getBoolFlag,
  getIntFlag,
  getStringFlag,
  hasExplicitLocalStateDb,
  hasTable,
  normalizeRelativeTimeArg,
  parseCliArgs,
  requireCsvFlagValues,
  requireOptionalStringFlag,
  resolveExecutionLeaseFields,
  withKernelClient,
  withReadOnlyDb,
  writeOutput,
  type CtxEnv,
  type ParsedCliArgs,
} from '../../env.ts';
import {
  buildActorWorkspaceBinding,
  buildPendingWorktreeCleanupRecord,
  checkManagedBranchMergedIntoHead,
  cleanupActorWorktree,
  isActorNotFoundLookupError,
  isManagedWorktreeBranch,
  listActorWorktreeLeases,
  lookupActorWorktreeMeta,
  lookupPendingWorktreeCleanup,
  MANAGED_BRANCH_PREFIX,
  releaseWorktreeLeases,
  withProvisionedWorktree,
} from '../../worktree-lifecycle.ts';
import { resolveDelegateTarget } from '../delegate-target.ts';
import {
  DELEGATE_HELP_USAGE,
  parseDelegateNodeRoutingFlags,
  readWorktreeScopeMultiFlag,
} from '../work-args.ts';
import {
  cmdHold,
  cmdPs,
  cmdResume,
  cmdWait,
  normalizeWaitSpecArg,
  parseDelegateNativeFlags,
  parseWorktreeCommandArgs,
  resolveDelegateCliAndGoal,
} from '../work-ps.ts';

const KILL_USAGE =
  'Usage: ctx actor kill <actorOrTaskId> [actorOrTaskId...] [--reason TEXT] [--keep-worktree] [--delete-branch] [--force-delete-branch] [--json]';
const KILL_FLAGS = new Set([
  'help', 'json', 'reason', 'keep-worktree', 'delete-branch', 'force-delete-branch',
]);

type SingleKillOutput = {
  actorId: string;
  interrupted: boolean;
  stoppedCommand: boolean;
  seq: number;
  worktree?: NonNullable<Awaited<ReturnType<typeof lookupActorWorktreeMeta>>>;
  worktreeRemoved?: boolean;
  branchDeleted?: boolean;
  branchPreserved?: boolean;
  cleanup?: 'pending';
  cleanupError?: string;
  releasedLeaseIds?: string[];
};

async function killSingleTarget(
  targetId: string,
  opts: { reason: string; keepWorktree: boolean; deleteBranch: boolean; forceDeleteBranch: boolean },
  ctxEnv: CtxEnv,
): Promise<SingleKillOutput> {
  const { reason, keepWorktree, deleteBranch, forceDeleteBranch } = opts;
  let activeWorktreeMeta: Awaited<ReturnType<typeof lookupActorWorktreeMeta>> = null;
  let actorMissingInLookup = false;
  try {
    activeWorktreeMeta = await lookupActorWorktreeMeta(targetId, ctxEnv);
  } catch (err: unknown) {
    if (isActorNotFoundLookupError(err)) {
      actorMissingInLookup = true;
    } else if (!keepWorktree) {
      throw new Error(
        `Cannot verify worktree metadata for "${targetId}" before kill (${errorMessage(err)}). ` +
          `Fix database/proxy read access or pass --keep-worktree to kill without worktree cleanup.`,
        { cause: err },
      );
    }
  }
  let pendingCleanup: Awaited<ReturnType<typeof lookupPendingWorktreeCleanup>> = null;
  if (!activeWorktreeMeta && !actorMissingInLookup) {
    try {
      pendingCleanup = await lookupPendingWorktreeCleanup(targetId, ctxEnv);
    } catch (err: unknown) {
      if (!keepWorktree) {
        throw new Error(
          `Cannot verify pending worktree cleanup for "${targetId}" before kill (${errorMessage(err)}). ` +
            `Fix database/proxy read access or pass --keep-worktree to kill without worktree cleanup.`,
          { cause: err },
        );
      }
    }
  }
  const worktreeMeta = activeWorktreeMeta ?? pendingCleanup?.meta ?? null;
  let effectiveDeleteBranch = false;
  let preserveUnmergedManagedBranch = false;
  if (worktreeMeta && !keepWorktree) {
    const { branch, baseRepo } = worktreeMeta;
    if (!isManagedWorktreeBranch(branch)) {
      if (deleteBranch || forceDeleteBranch) {
        throw new Error(
          `Refusing to delete non-managed or protected branch "${branch}" (must start with "${MANAGED_BRANCH_PREFIX}")`,
        );
      }
    } else if (forceDeleteBranch) {
      effectiveDeleteBranch = true;
    } else {
      // Recheck on every retry. A previous cleanup request is not permission to discard new work.
      const state = await checkManagedBranchMergedIntoHead(baseRepo, branch)
        .catch(() => ({ exists: true, merged: false }));
      preserveUnmergedManagedBranch = state.exists && !state.merged;
      if (deleteBranch && preserveUnmergedManagedBranch) {
        throw new Error(
          `Refusing to delete branch "${branch}": unmerged commit(s) or no verified target branch in "${baseRepo}". Merge it first or pass --force-delete-branch to discard.`,
        );
      }
      effectiveDeleteBranch = state.exists && state.merged;
    }
  }

  const residualLeases =
    worktreeMeta && !keepWorktree
      ? await listActorWorktreeLeases(targetId, worktreeMeta, ctxEnv)
      : [];
  const releasedLeaseIds: string[] = [];
  let leaseReleaseError: string | null = null;

  const res = await withKernelClient(ctxEnv, async (client) => {
    const killRes = await client.request<{ actorId: string; interrupted: boolean; stoppedCommand: boolean; seq: number }>({
      op: 'actor.kill',
      actorId: targetId,
      reason,
    });
    if (residualLeases.length > 0) {
      await releaseWorktreeLeases(client, residualLeases, releasedLeaseIds).catch((err: unknown) => {
        leaseReleaseError = errorMessage(err);
      });
    }
    if (worktreeMeta && !keepWorktree) {
      const pendingRec = buildPendingWorktreeCleanupRecord(
        worktreeMeta,
        effectiveDeleteBranch,
        pendingCleanup?.origin ?? 'kill',
      );
      await client.request({
        op: 'actor.patch',
        actorId: killRes.actorId,
        patch: { workDir: null, workspace: { kind: 'none', pendingCleanup: pendingRec } },
      });
    }
    return killRes;
  });

  if (worktreeMeta && !keepWorktree) {
    let worktreeCleanup: { worktreeRemoved: boolean; branchDeleted: boolean };
    try {
      worktreeCleanup = await cleanupActorWorktree(worktreeMeta, {
        deleteBranch: effectiveDeleteBranch,
        forceDeleteBranch,
      });
    } catch (err) {
      const wtErr = errorMessage(err);
      return {
        ...res,
        worktree: worktreeMeta,
        worktreeRemoved: !fs.existsSync(worktreeMeta.worktreePath),
        branchDeleted: false,
        cleanup: 'pending',
        cleanupError: leaseReleaseError ? `${wtErr}; ${leaseReleaseError}` : wtErr,
        ...(releasedLeaseIds.length > 0 ? { releasedLeaseIds } : {}),
      };
    }

    if (preserveUnmergedManagedBranch) {
      // Keep durable `pendingCleanup` in `actors.workspace_json` so the surviving unmerged
      // managed branch remains discoverable and cleanable via `ctx actor kill <id> --force-delete-branch`.
      return {
        ...res,
        worktree: worktreeMeta,
        worktreeRemoved: worktreeCleanup.worktreeRemoved,
        branchDeleted: false,
        branchPreserved: true,
        ...(leaseReleaseError ? { cleanup: 'pending', cleanupError: leaseReleaseError } : {}),
        ...(releasedLeaseIds.length > 0 ? { releasedLeaseIds } : {}),
      };
    }

    try {
      await withKernelClient(ctxEnv, (client) =>
        client.request({
          op: 'actor.patch',
          actorId: res.actorId,
          patch: { workDir: null, workspace: null },
        }),
      );
    } catch (err) {
      const clearErr = `Worktree cleaned up, but failed to clear pendingCleanup in kernel: ${errorMessage(err)}`;
      return {
        ...res,
        worktree: worktreeMeta,
        worktreeRemoved: worktreeCleanup.worktreeRemoved,
        branchDeleted: worktreeCleanup.branchDeleted,
        cleanup: 'pending',
        cleanupError: leaseReleaseError ? `${clearErr}; ${leaseReleaseError}` : clearErr,
        ...(releasedLeaseIds.length > 0 ? { releasedLeaseIds } : {}),
      };
    }

    return {
      ...res,
      worktree: worktreeMeta,
      worktreeRemoved: worktreeCleanup.worktreeRemoved,
      branchDeleted: worktreeCleanup.branchDeleted,
      ...(leaseReleaseError ? { cleanup: 'pending', cleanupError: leaseReleaseError } : {}),
      ...(releasedLeaseIds.length > 0 ? { releasedLeaseIds } : {}),
    };
  }

  return worktreeMeta
    ? {
        ...res,
        worktree: worktreeMeta,
        worktreeRemoved: false,
        branchDeleted: false,
        ...(releasedLeaseIds.length > 0 ? { releasedLeaseIds } : {}),
      }
    : res;
}

function killSummary(out: SingleKillOutput): string {
  return out.branchPreserved && out.worktree
    ? `killed ${out.actorId} (preserved unmerged branch ${out.worktree.branch} in ${out.worktree.baseRepo})`
    : `killed ${out.actorId}`;
}

export async function cmdKill(argv: string[], ctxEnv: CtxEnv): Promise<number> {
  const parsed = parseCliArgs(argv, {
    booleanFlags: ['keep-worktree', 'delete-branch', 'force-delete-branch'],
  });
  if (getBoolFlag(parsed, 'help')) {
    process.stdout.write(`${KILL_USAGE}\nRemoves the worktree and merged managed branch by default. Unmerged branches are preserved unless --force-delete-branch is set.\n`);
    return 0;
  }
  assertAllowedFlags(parsed, KILL_FLAGS, 'ctx actor kill', KILL_USAGE);
  const asJson = getBoolFlag(parsed, 'json');
  if (parsed.positionals.length === 0) {
    throw new Error(KILL_USAGE);
  }
  const reason = requireOptionalStringFlag(parsed, ['reason'], '--reason') ?? 'killed_by_cli';
  const keepWorktree = getBoolFlag(parsed, 'keep-worktree');
  const deleteBranch = getBoolFlag(parsed, 'delete-branch');
  const forceDeleteBranch = getBoolFlag(parsed, 'force-delete-branch');
  if (keepWorktree && (deleteBranch || forceDeleteBranch)) {
    throw new Error(
      'Cannot combine --keep-worktree with --delete-branch on "ctx actor kill" (--keep-worktree skips worktree and branch cleanup).',
    );
  }

  if (parsed.positionals.length === 1) {
    const out = await killSingleTarget(
      parsed.positionals[0]!,
      { reason, keepWorktree, deleteBranch, forceDeleteBranch },
      ctxEnv,
    );
    if (out.cleanupError) {
      const retryFlag = forceDeleteBranch
        ? ' --force-delete-branch'
        : deleteBranch
          ? ' --delete-branch'
          : '';
      const message =
        `Killed ${out.actorId}, but worktree cleanup is pending (${out.worktree?.worktreePath ?? 'unknown'}): ${out.cleanupError}. ` +
        `Retry "ctx actor kill ${out.actorId}${retryFlag}" once the issue is resolved.`;
      if (asJson) {
        writeOutput({ ok: false, error: redactSecrets(message), ...out }, true);
      }
      cliErrorWriter(asJson ? ['--json'] : [])(`${message}\n`);
      return 1;
    }
    writeOutput(out, asJson, killSummary(out));
    return 0;
  }

  type MultiKillResult =
    | ({ ok: true; targetId: string } & SingleKillOutput)
    | ({ ok: false; targetId: string; error: string; code?: string } & Partial<SingleKillOutput>);

  const results: MultiKillResult[] = [];
  for (const rawTargetId of parsed.positionals) {
    const targetId = rawTargetId.trim();
    if (!targetId) {
      results.push({ ok: false, targetId: rawTargetId, error: 'Empty actor ID' });
      continue;
    }
    try {
      const out = await killSingleTarget(
        targetId,
        { reason, keepWorktree, deleteBranch, forceDeleteBranch },
        ctxEnv,
      );
      if (out.cleanupError) {
        results.push({
          ok: false,
          targetId,
          ...out,
          error: `killed ${out.actorId}, but worktree cleanup is pending: ${out.cleanupError}`,
        });
      } else {
        results.push({ ok: true, targetId, ...out });
      }
    } catch (err) {
      const errCode = (err as Error & { code?: string })?.code;
      results.push({
        ok: false,
        targetId,
        error: errorMessage(err),
        ...(typeof errCode === 'string' && errCode ? { code: errCode } : {}),
      });
    }
  }

  const succeeded = results.filter((r): r is { ok: true; targetId: string } & SingleKillOutput => r.ok);
  const failed = results.filter(
    (r): r is ({ ok: false; targetId: string; error: string; code?: string } & Partial<SingleKillOutput>) => !r.ok,
  );
  const summary = {
    ok: failed.length === 0,
    succeeded: succeeded.map((r) => r.actorId),
    failed: failed.map((r) => r.targetId),
    results,
  };
  const textLines = [
    ...results.map((r) => (r.ok ? killSummary(r) : `failed ${r.targetId}: ${r.error}`)),
    `summary: ${succeeded.length}/${results.length} killed${failed.length > 0 ? `, ${failed.length} failed` : ''}`,
  ];
  writeOutput(summary, asJson, textLines.join('\n'));
  return failed.length > 0 ? 1 : 0;
}

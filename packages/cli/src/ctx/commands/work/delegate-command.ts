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

import {
  DELEGATE_FLAGS, genActorId, loadDelegateRuntimeContext, resolveDelegateIssueBoundWorkDir,
  resolveDelegateReturnRead, resolveRequiredDelegateIssueIds, assertDelegateIssueOpenLocally,
  hasWorktreeProvisionMode, assertValidExplicitNonWorktreeWorkDir,
} from './delegate.ts';
export async function cmdDelegate(argv: string[], ctxEnv: CtxEnv): Promise<number> {
  const parsed = parseWorktreeCommandArgs(argv, {
    booleanFlags: ['isolate', 'subagents', 'lead', 'candidate', 'ephemeral'],
  });
  if (getBoolFlag(parsed, 'help')) {
    process.stdout.write(
      `${DELEGATE_HELP_USAGE}\n  Tip: use ${ctxBodyExample().requiredBody} for a literal goal.\n` +
      '  --lead | --candidate | --ephemeral  keep the issue session, explore a draft, or run a one-shot check\n' +
      '  --return-read now|soon|next suggested return urgency for worker reports (default: soon; worker may escalate via --read)\n' +
      '  --node <nodeId|label> target a paired execution node by nodeId or unique label (maps to preferredNodeId)\n' +
      '  --cap <capability> require node capability tag (repeatable or comma-separated; maps to requiredCapabilities)\n' +
      '  --sandbox-mode read_only|workspace_write|full_access (default: full_access unless set by role policy)\n' +
      '  Read-only scopes and strict isolation still apply.\n',
    );
    return 0;
  }
  for (const key of parsed.flags.keys()) {
    if (!DELEGATE_FLAGS.has(key)) {
      const flag = key.length === 1 ? `-${key}` : `--${key}`;
      const hint =
        key === 'label'
          ? ' (did you mean --name?)'
          : key === 'goals'
            ? ' (use --effort persistent instead)'
            : '';
      throw new Error(`Unknown flag ${flag} for "ctx delegate"${hint}. ${DELEGATE_HELP_USAGE}`);
    }
  }
  const asJson = getBoolFlag(parsed, 'json');
  const sessionRoles = ['lead', 'candidate', 'ephemeral'].filter((role) => getBoolFlag(parsed, role));
  if (sessionRoles.length > 1) {
    throw new Error('Use only one of --lead, --candidate, or --ephemeral on ctx delegate');
  }
  const issueRole = sessionRoles[0] as 'lead' | 'candidate' | 'ephemeral';
  const { cli, goal } = await resolveDelegateCliAndGoal(parsed, ctxEnv.cwd);

  const rawRole = requireOptionalStringFlag(parsed, ['role'], '--role');
  let explicitRole: PolicyRoleName | undefined;
  if (rawRole !== undefined) {
    const norm = normalizePolicyRoleName(rawRole);
    if (!norm) {
      throw new Error(
        `Invalid --role value: ${JSON.stringify(rawRole)} (expected ${[...ALLOWED_POLICY_ROLES].join('|')})`,
      );
    }
    explicitRole = norm;
  }
  const rawSandboxMode = requireOptionalStringFlag(parsed, ['sandbox-mode'], '--sandbox-mode');
  let explicitSandboxMode: PolicySandboxMode | undefined;
  if (rawSandboxMode !== undefined) {
    const norm = normalizePolicySandboxMode(rawSandboxMode);
    if (!norm) {
      throw new Error(
        `Invalid --sandbox-mode value: ${JSON.stringify(rawSandboxMode)} (expected read_only|workspace_write|full_access)`,
      );
    }
    explicitSandboxMode = norm;
  }

  const explicitId = requireOptionalStringFlag(parsed, ['id'], '--id');
  const { runtimePolicy, actorModel: proxyActorModel } = await loadDelegateRuntimeContext(ctxEnv);
  const rolePolicy = resolveActorRoleModelPolicy(
    runtimePolicy,
    { id: explicitId ?? '', kind: 'worker' },
    explicitRole,
  );

  const resolvedTarget = resolveDelegateTarget({
    requestedCli: cli,
    explicitModel: requireOptionalStringFlag(parsed, ['model'], '--model'),
    rolePolicy,
    explicitRole,
    runtimePolicy,
    ctxEnv,
    ...(proxyActorModel !== undefined ? { actorModel: proxyActorModel } : {}),
  });
  const effectiveCli = resolvedTarget.effectiveCli;
  const cliLabel = resolvedTarget.cliLabel;
  const safeCliPrefix = cliLabel.replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'cli';
  const id = explicitId ?? genActorId(`del-${safeCliPrefix}`);
  const name = requireOptionalStringFlag(parsed, ['name'], '--name') ?? `${cliLabel}:${id}`;
  const explicitWorkDir = requireOptionalStringFlag(parsed, ['work-dir', 'cwd'], '--work-dir');
  requireOptionalStringFlag(parsed, ['branch'], '--branch');
  requireOptionalStringFlag(parsed, ['worktree-dir'], '--worktree-dir');
  requireOptionalStringFlag(parsed, ['base-ref'], '--base-ref');
  if (parsed.danglingFlags?.has('budget') || parsed.flags.get('budget') === true) {
    throw new Error('Missing value for --budget');
  }
  const budgetCents = getIntFlag(parsed, 'budget') ?? -1;
  const nativeFlags = parseDelegateNativeFlags(parsed);
  const nodeRoutingFlags = parseDelegateNodeRoutingFlags(parsed);
  const effectiveEffort = nativeFlags.effort ?? rolePolicy?.effort;
  const effectiveSandboxMode = clampSandboxModeWithRolePolicy(
    explicitSandboxMode,
    rolePolicy?.sandboxMode,
  ) ?? 'full_access';
  const effectiveNativeFlags = {
    ...nativeFlags,
    ...(effectiveEffort ? { effort: effectiveEffort } : {}),
  };
  const { primaryIssueId: issueId, issueIds } = resolveRequiredDelegateIssueIds(parsed);
  const returnRead = resolveDelegateReturnRead(parsed);
  if (issueRole && issueIds.length !== 1) throw new Error('Session roles require exactly one --issue');
  for (const boundIssueId of issueIds) {
    assertDelegateIssueOpenLocally(boundIssueId, ctxEnv);
  }
  if (explicitWorkDir !== undefined) {
    const trimmed = explicitWorkDir.trim();
    if (!trimmed) {
      throw new Error('Invalid --work-dir: value must be a non-empty directory path.');
    }
    const unsafeExplicit = matchUnsafeRemoteWorkspaceRoot(trimmed, { cwd: ctxEnv.cwd, env: ctxEnv.rawEnv });
    if (unsafeExplicit) {
      throw new Error(formatUnsafeRemoteWorkspaceRootMessage(trimmed, unsafeExplicit));
    }
  }
  const issueBoundWorkDir =
    explicitWorkDir === undefined
      ? await resolveDelegateIssueBoundWorkDir(issueId, id, ctxEnv, hasWorktreeProvisionMode(parsed))
      : undefined;
  const resolvedExplicitWorkDir =
    explicitWorkDir !== undefined
      ? (() => {
          const trimmed = explicitWorkDir.trim();
          if (!trimmed) {
            throw new Error('Invalid --work-dir: value must be a non-empty directory path.');
          }
          return path.resolve(ctxEnv.cwd, trimmed);
        })()
      : undefined;
  const baseWorkDir =
    explicitWorkDir !== undefined && !hasWorktreeProvisionMode(parsed)
      ? assertValidExplicitNonWorktreeWorkDir({ actorId: id, explicitWorkDir, ctxEnv })
      : (resolvedExplicitWorkDir ?? issueBoundWorkDir ?? ctxEnv.cwd);
  const unsafeBase = matchUnsafeRemoteWorkspaceRoot(baseWorkDir, { cwd: ctxEnv.cwd, env: ctxEnv.rawEnv });
  if (unsafeBase) {
    throw new Error(formatUnsafeRemoteWorkspaceRootMessage(explicitWorkDir ?? baseWorkDir, unsafeBase));
  }

  const result = await withProvisionedWorktree(id, baseWorkDir, parsed, ctxEnv, (workDir, worktree, trackUpsert) =>
    withKernelClient(ctxEnv, async (client) => {
      const workspace = buildActorWorkspaceBinding(workDir, worktree, { actorId: id });
      const posted = await trackUpsert(client.request<{ inboxSeq: number; syncSeq: number }>({
        op: 'actor.upsert',
        actor: {
          id, kind: 'worker', name, parentId: ctxEnv.actorId,
          status: 'idle', model: resolvedTarget.actorModel, workDir, budgetCents,
          workspace,
          issueId,
          issueRole,
          ...(issueIds.length > 1 ? { issueIds } : {}),
          requireOpenIssue: true,
        },
        delegation: {
          targetActorId: id, senderId: ctxEnv.actorId, kind: 'delegate', refId: issueId,
          payload: {
            cli: effectiveCli, goal, workDir,
            issueId,
            ...(issueIds.length > 1 ? { issueIds } : {}),
            returnRead,
            ...(worktree ? { worktree } : {}),
            ...effectiveNativeFlags,
            ...nodeRoutingFlags,
            ...(explicitRole ? { role: explicitRole } : {}),
            issueRole,
            sandboxMode: effectiveSandboxMode,
          },
        },
      }));
      return {
        id, cli: effectiveCli, workDir, inboxSeq: posted.inboxSeq,
        issueId,
        ...(issueIds.length > 1 ? { issueIds } : {}),
        returnRead,
        ...(worktree ? { worktree } : {}),
        ...effectiveNativeFlags,
        ...nodeRoutingFlags,
        ...(explicitRole ? { role: explicitRole } : {}),
        issueRole,
        sandboxMode: effectiveSandboxMode,
      };
    }),
  );

  writeOutput(result, asJson, result.id);
  return 0;
}

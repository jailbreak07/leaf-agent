import { ctxBodyExample } from '../../../../platform/src/index.ts';
import { cliErrorWriter, errorMessage, extractIssueBoundWorkDir, parseJsonSafe } from '../../cli-output.ts';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  resolveWorktreeBaseDir,
} from '../../../../execd/src/index.ts';
import {
  parseDurationMs,
  parseWaitSpec,
  parseWhenTime,
  parseWhenSchedule,
  type SkippedWorkerIssueBinding,
  type WorkerIssueBindingReceipt,
} from '../../../../kernel/src/index.ts';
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
} from '../../../../platform/src/index.ts';
import {
  buildActorPath,
  hasTableColumn,
  isClosedIssueStatus,
  normalizeIssueId,
  normalizeIssueStatus,
  type ActorHierarchyNode,
} from '../../../../store/src/index.ts';
import { resolveTextBodyInput } from '../body-input.ts';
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
} from '../env.ts';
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
} from '../worktree-lifecycle.ts';
import { resolveDelegateTarget } from './delegate-target.ts';
import {
  DELEGATE_HELP_USAGE,
  parseDelegateNodeRoutingFlags,
  readWorktreeScopeMultiFlag,
} from './work-args.ts';
import {
  cmdHold,
  cmdPs,
  cmdResume,
  cmdWait,
  normalizeWaitSpecArg,
  parseDelegateNativeFlags,
  parseWorktreeCommandArgs,
  resolveDelegateCliAndGoal,
} from './work-ps.ts';

function genActorId(prefix: string): string {
  return `${prefix}-${crypto.randomBytes(4).toString('hex')}`;
}

export {
  buildActorPath,
  cmdHold,
  cmdPs,
  cmdResume,
  cmdWait,
  parseWorktreeCommandArgs,
  type ActorHierarchyNode,
};

const DELEGATE_FLAGS = new Set([
  'help', 'json',
  'id', 'name', 'issue', 'budget', 'return-read',
  'work-dir', 'cwd',
  'worktree', 'worktree-glob', 'write-scope', 'isolate', 'branch', 'worktree-dir', 'base-ref',
  'subagents', 'effort', 'timeout', 'role', 'sandbox-mode', 'model',
  'node', 'cap',
  'm', 'body', 'goal', 'file', 'body-file', 'f',
]);

const VALID_DELEGATE_RETURN_READS = new Set(['now', 'soon', 'next']);
type DelegateReturnRead = 'now' | 'soon' | 'next';

function resolveDelegateReturnRead(parsed: ParsedCliArgs): DelegateReturnRead {
  const raw = requireOptionalStringFlag(parsed, ['return-read'], '--return-read');
  if (raw === undefined) return 'soon';
  const norm = raw.trim().toLowerCase();
  if (!VALID_DELEGATE_RETURN_READS.has(norm)) {
    throw new Error(
      `Invalid --return-read value: ${JSON.stringify(raw)} (expected now|soon|next)`,
    );
  }
  return norm as DelegateReturnRead;
}

function resolveRequiredDelegateIssueIds(parsed: ParsedCliArgs): {
  primaryIssueId: string;
  issueIds: string[];
} {
  if (!parsed.flags.has('issue')) {
    throw new Error(
      `Missing required --issue Ixxxx for "ctx delegate". Every delegated worker must bind an existing open issue (todo|doing). ${DELEGATE_HELP_USAGE}`,
    );
  }
  if (parsed.danglingFlags?.has('issue') || parsed.flags.get('issue') === true) {
    throw new Error('Missing value for --issue (expected I<digits>, e.g. --issue I42 or --issue I1,I2)');
  }
  const raw = requireOptionalStringFlag(parsed, ['issue'], '--issue', { allowBlank: true });
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new Error(`Invalid --issue value: ${JSON.stringify(raw)} (expected I<digits>, e.g. --issue I42 or --issue I1,I2)`);
  }
  const issueIds: string[] = [];
  const seen = new Set<string>();
  for (const part of raw.split(',')) {
    const normalized = normalizeIssueId(part);
    if (!normalized) {
      throw new Error(`Invalid --issue value: ${JSON.stringify(part.trim() || raw)} (expected I<digits>, e.g. --issue I42 or --issue I1,I2)`);
    }
    if (!seen.has(normalized)) {
      seen.add(normalized);
      issueIds.push(normalized);
    }
  }
  if (issueIds.length === 0) {
    throw new Error('Missing value for --issue (expected I<digits>, e.g. --issue I42 or --issue I1,I2)');
  }
  return { primaryIssueId: issueIds[0]!, issueIds };
}

function shouldUseLocalDelegateIssuePrecheck(ctxEnv: CtxEnv): boolean {
  const explicitKernelSock = Boolean(ctxEnv.rawEnv.LEAF_KERNEL_SOCK?.trim());
  if (canUseReadProxyFallback(ctxEnv)) return canUseLocalStateDb(ctxEnv);
  if (explicitKernelSock && !hasExplicitLocalStateDb(ctxEnv)) return false;
  return Boolean(ctxEnv.stateDbPath?.trim() && fs.existsSync(ctxEnv.stateDbPath));
}

function hasWorktreeProvisionMode(parsed: ParsedCliArgs): boolean {
  return (
    parsed.flags.get('worktree') !== undefined ||
    readWorktreeScopeMultiFlag(parsed, 'worktree-glob') !== undefined ||
    readWorktreeScopeMultiFlag(parsed, 'write-scope') !== undefined ||
    getBoolFlag(parsed, 'isolate')
  );
}

function assertValidExplicitNonWorktreeWorkDir(opts: {
  actorId: string;
  explicitWorkDir: string;
  ctxEnv: CtxEnv;
}): string {
  const { actorId, explicitWorkDir, ctxEnv } = opts;
  const trimmed = explicitWorkDir.trim();
  if (!trimmed) {
    throw new Error('Invalid --work-dir: value must be a non-empty directory path.');
  }
  const resolvedWorkDir = path.resolve(ctxEnv.cwd, trimmed);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(resolvedWorkDir);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') {
      throw new Error(
        `Invalid --work-dir ${JSON.stringify(explicitWorkDir)}: directory does not exist (resolved: ${resolvedWorkDir}).`,
      );
    }
    throw new Error(
      `Invalid --work-dir ${JSON.stringify(explicitWorkDir)}: cannot access directory (${code ?? errorMessage(err)}).`,
    );
  }
  if (!stat.isDirectory()) {
    throw new Error(
      `Invalid --work-dir ${JSON.stringify(explicitWorkDir)}: path is not a directory (resolved: ${resolvedWorkDir}).`,
    );
  }

  const canonTarget = canonicalizePathBestEffort(resolvedWorkDir);

  if (shouldUseLocalDelegateIssuePrecheck(ctxEnv)) {
    let conflictMsg: string | null = null;
    try {
      conflictMsg = withReadOnlyDb(ctxEnv, (db) => {
        if (hasTableColumn(db, 'actors', 'workspace_json')) {
          const rows = db
            .prepare(`SELECT id, workspace_json FROM actors WHERE id != ? AND workspace_json IS NOT NULL`)
            .all(actorId) as Array<{ id: string; workspace_json: string | null }>;
          for (const row of rows) {
            const binding = parseActorWorkspaceBindingJson(row.workspace_json);
            if (!binding) continue;
            if (binding.kind === 'worktree' && binding.root) {
              const canonOwner = canonicalizePathBestEffort(binding.root);
              if (isPathWithinOrEqual(canonTarget, canonOwner)) {
                return `Refusing to bind --work-dir ${JSON.stringify(explicitWorkDir)} to managed worktree of actor "${row.id}" (${binding.root}). Use --worktree on the base repository (${binding.repo}) instead.`;
              }
            } else if (binding.kind !== 'worktree' && binding.pendingCleanup?.root) {
              const canonPending = canonicalizePathBestEffort(binding.pendingCleanup.root);
              if (isPathWithinOrEqual(canonTarget, canonPending)) {
                return `Refusing to bind --work-dir ${JSON.stringify(explicitWorkDir)} to managed worktree pending cleanup for actor "${row.id}" (${binding.pendingCleanup.root}). Use --worktree on the base repository (${binding.pendingCleanup.repo}) instead.`;
              }
            }
          }
        }
        const hasLeasesTable = hasTable(db, 'worktree_leases');
        if (hasLeasesTable) {
          const leases = db
            .prepare(
              `SELECT actor_id, worktree_path FROM worktree_leases WHERE status IN ('active', 'waiting_node') AND actor_id != ?`,
            )
            .all(actorId) as Array<{ actor_id: string; worktree_path: string }>;
          for (const lease of leases) {
            const canonLease = canonicalizePathBestEffort(lease.worktree_path);
            if (isPathWithinOrEqual(canonTarget, canonLease)) {
              return `Refusing to bind --work-dir ${JSON.stringify(explicitWorkDir)} to managed worktree leased by actor "${lease.actor_id}" (${lease.worktree_path}).`;
            }
          }
        }
        return null;
      });
    } catch {
      // Fall through to filesystem managed-worktree guard if local SQLite is unreadable/busy.
    }
    if (conflictMsg) throw new Error(conflictMsg);
  }

  // Keep guarding older temporary worktrees after switching to sibling placement.
  const preferred = resolveWorktreeBaseDir(ctxEnv.rawEnv, undefined, { sourceDir: ctxEnv.cwd });
  for (const base of [preferred, ...tempWorktreeRoots()]) {
    const managedBaseDir = canonicalizePathBestEffort(base);
    if (canonTarget === managedBaseDir || !isPathWithinOrEqual(canonTarget, managedBaseDir)) continue;
    const rel = path.relative(managedBaseDir, canonTarget);
    const ownerDirName = rel.split(path.sep)[0];
    if (ownerDirName && ownerDirName !== actorId) {
      throw new Error(
        `Refusing to bind --work-dir ${JSON.stringify(explicitWorkDir)} inside managed worktree directory "${path.join(managedBaseDir, ownerDirName)}" (belongs to another actor). Pass the base repository directory or use --worktree.`,
      );
    }
  }
  const pathSegments = canonTarget.split(path.sep);
  const dotLeafWtIdx = pathSegments.lastIndexOf('.leaf-worktrees');
  if (dotLeafWtIdx !== -1 && dotLeafWtIdx + 1 < pathSegments.length) {
    const ownerDirName = pathSegments[dotLeafWtIdx + 1];
    if (ownerDirName && ownerDirName !== actorId) {
      const ownerWtDir = pathSegments.slice(0, dotLeafWtIdx + 2).join(path.sep) || path.sep;
      throw new Error(
        `Refusing to bind --work-dir ${JSON.stringify(explicitWorkDir)} inside managed worktree directory "${ownerWtDir}" (belongs to another actor). Pass the base repository directory or use --worktree.`,
      );
    }
  }

  return resolvedWorkDir;
}

function assertDelegateIssueOpenLocally(issueId: string, ctxEnv: CtxEnv): void {
  if (!shouldUseLocalDelegateIssuePrecheck(ctxEnv)) return;
  let issueRow: { id: string; status: string } | undefined;
  try {
    issueRow = withReadOnlyDb(ctxEnv, (db) =>
      db.prepare('SELECT id, status FROM issues WHERE id = ? LIMIT 1').get(issueId) as
        | { id: string; status: string }
        | undefined,
    );
  } catch {
    // Fall through to the authoritative Kernel gate on unreadable/uninitialized/busy local SQLite.
    return;
  }
  if (!issueRow) {
    throw new Error(
      `Issue ${issueId} not found. "ctx delegate" requires an existing open issue (--issue Ixxxx).`,
    );
  }
  const normStatus = normalizeIssueStatus(issueRow.status);
  if (isClosedIssueStatus(issueRow.status) || !normStatus || isClosedIssueStatus(normStatus)) {
    throw new Error(
      `Issue ${issueId} is closed (status=${issueRow.status}). "ctx delegate" requires an open issue (todo|doing) via --issue Ixxxx.`,
    );
  }
}

async function resolveDelegateIssueBoundWorkDir(
  issueId: string,
  actorId: string,
  ctxEnv: CtxEnv,
  useWorktree: boolean,
): Promise<string | undefined> {
  let rawMeta: unknown = null;
  if (canUseLocalStateDb(ctxEnv)) {
    try {
      const row = withReadOnlyDb(ctxEnv, (db) =>
        db.prepare('SELECT meta FROM issues WHERE id = ? LIMIT 1').get(issueId) as
          | { meta?: string | null }
          | undefined,
      );
      if (row?.meta) rawMeta = parseJsonSafe<Record<string, unknown>>(row.meta) ?? null;
    } catch {
      rawMeta = null;
    }
  } else if (canUseReadProxyFallback(ctxEnv)) {
    try {
      const detail = await withKernelClient(ctxEnv, (client) =>
        client.request<{ meta?: unknown } | null>({ op: 'issue.get', id: issueId }),
      );
      rawMeta = detail?.meta ?? null;
    } catch {
      rawMeta = null;
    }
  }
  const bound = extractIssueBoundWorkDir(rawMeta);
  if (!bound) return undefined;
  const resolved = path.resolve(bound);
  try {
    if (!fs.statSync(resolved).isDirectory()) return undefined;
  } catch {
    return undefined;
  }
  if (!useWorktree) {
    try {
      return assertValidExplicitNonWorktreeWorkDir({ actorId, explicitWorkDir: resolved, ctxEnv });
    } catch {
      return undefined;
    }
  }
  return resolved;
}

async function loadDelegateRuntimeContext(ctxEnv: CtxEnv): Promise<{
  runtimePolicy: LeafRuntimePolicy;
  actorModel?: string | null;
}> {
  const proxyAvailable = canUseReadProxyFallback(ctxEnv);
  const hasExplicitPolicyLocation =
    Boolean(ctxEnv.rawEnv.LEAF_POLICY_FILE?.trim()) || hasExplicitLocalStateDb(ctxEnv);
  let runtimePolicy: LeafRuntimePolicy | null = null;
  if (!proxyAvailable || hasExplicitPolicyLocation) {
    const snap = new PolicyStore({
      ...(ctxEnv.stateDbPath?.trim() ? { dbPath: ctxEnv.stateDbPath } : {}),
      cwd: ctxEnv.cwd,
      env: ctxEnv.rawEnv,
      warnStream: { write: () => {} },
    }).getSnapshot();
    if (!proxyAvailable || !snap.lastError) {
      runtimePolicy = snap.policy;
    }
  }

  const needProxyPolicy = proxyAvailable && runtimePolicy === null;
  const needProxyActorModel = proxyAvailable && !canUseLocalStateDb(ctxEnv);
  let actorModel: string | null | undefined;
  if (needProxyPolicy || needProxyActorModel) {
    try {
      await withKernelClient(ctxEnv, async (client) => {
        if (needProxyPolicy) {
          try {
            const res = await client.request<{ policy?: LeafRuntimePolicy }>({
              op: 'policy.get',
              actorId: ctxEnv.actorId,
              ...(ctxEnv.rawEnv.LEAF_ROOT_TOKEN?.trim()
                ? { rootToken: ctxEnv.rawEnv.LEAF_ROOT_TOKEN.trim() }
                : {}),
            });
            if (res?.policy && typeof res.policy === 'object') {
              runtimePolicy = res.policy;
            }
          } catch {
            // Fall back to empty default policy when caller/proxy cannot serve policy.get;
            // NEVER fall back to an unrelated host ~/.leaf/policy.json.
          }
        }
        if (needProxyActorModel) {
          try {
            const actor = await client.request<{ model?: string | null } | null>({
              op: 'actor.get',
              actorId: ctxEnv.actorId.trim() || 'root',
            });
            actorModel = typeof actor?.model === 'string' && actor.model.trim() ? actor.model.trim() : null;
          } catch {
            actorModel = null;
          }
        }
      });
    } catch {
      if (needProxyActorModel) actorModel = null;
    }
  }

  return {
    runtimePolicy: runtimePolicy ?? { schemaVersion: 1 },
    ...(actorModel !== undefined ? { actorModel } : {}),
  };
}

export async function cmdDelegate(argv: string[], ctxEnv: CtxEnv): Promise<number> {
  const parsed = parseWorktreeCommandArgs(argv, {
    booleanFlags: ['isolate', 'subagents'],
  });
  if (getBoolFlag(parsed, 'help')) {
    process.stdout.write(
      `${DELEGATE_HELP_USAGE}\n  Tip: use ${ctxBodyExample().requiredBody} for a literal goal.\n` +
      '  --return-read now|soon|next suggested return urgency for worker reports (default: soon; worker may escalate via --read)\n' +
      '  --node <nodeId> target a paired execution node (maps to preferredNodeId)\n' +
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
  for (const boundIssueId of issueIds) {
    assertDelegateIssueOpenLocally(boundIssueId, ctxEnv);
  }
  const isRemoteNodeDelegation = Boolean(
    nodeRoutingFlags.preferredNodeId || nodeRoutingFlags.requiredCapabilities?.length,
  );
  if (isRemoteNodeDelegation && explicitWorkDir !== undefined) {
    const trimmed = explicitWorkDir.trim();
    if (!trimmed) {
      throw new Error('Invalid --work-dir: value must be a non-empty directory path.');
    }
    const unsafeExplicit = matchUnsafeRemoteWorkspaceRoot(trimmed, { cwd: ctxEnv.cwd });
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
  if (isRemoteNodeDelegation) {
    const unsafeBase = matchUnsafeRemoteWorkspaceRoot(baseWorkDir, { cwd: ctxEnv.cwd });
    if (unsafeBase) {
      throw new Error(formatUnsafeRemoteWorkspaceRootMessage(explicitWorkDir ?? baseWorkDir, unsafeBase));
    }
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
        sandboxMode: effectiveSandboxMode,
      };
    }),
  );

  writeOutput(result, asJson, result.id);
  return 0;
}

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

const VALID_POST_READ_URGENCIES = new Set(['interrupt', 'now', 'soon', 'next']);
const POST_WHEN_EXAMPLES =
  'Valid --when examples: "+45s", "in 30m", "30m", "09:00", "2026-12-14 09:00", "2026-12-14T09:00:00Z", "every 2h".';
const POST_USAGE =
  'Usage: ctx post --to <a,b> [--body TEXT | --file <path|->] [--reply-to ID] [--read interrupt|now|soon|next] [--end] [--when EXPR] [--key KEY | --idempotency-key KEY] [--waits SPEC] [--next TEXT] [--kind KIND] [--ref ID] [--json]';
const POST_FLAGS = new Set([
  'help', 'json', 'to', 'body', 'm', 'file', 'body-file', 'f',
  'reply-to', 'replyTo', 'read', 'end', 'when', 'key', 'idempotency-key', 'waits', 'next', 'kind', 'ref',
]);
const POST_MESSAGE_ONLY_FLAGS = [
  'when', 'key', 'idempotency-key', 'read', 'reply-to', 'replyTo', 'kind', 'ref', 'end', 'body', 'm', 'file', 'body-file', 'f',
] as const;

export function parsePostWhenTime(expr: string, now?: number): number {
  try {
    return parseWhenTime(normalizeRelativeTimeArg(expr), now);
  } catch (err) {
    const msg = errorMessage(err);
    throw new Error(`${msg}. ${POST_WHEN_EXAMPLES}`);
  }
}

function formatSkippedWorkerIssueBindingWarning(
  targetActorId: string,
  skip: SkippedWorkerIssueBinding,
): string {
  const detail =
    skip.reason === 'needs_decision'
      ? `reason=needs_decision${skip.status ? `, status=${skip.status}` : ''}: pending Owner decision`
      : skip.reason === 'issue_closed'
        ? `reason=issue_closed${skip.status ? `, status=${skip.status}` : ''}`
        : skip.reason === 'worker_not_eligible'
          ? `reason=worker_not_eligible${skip.status ? `, worker status=${skip.status}` : ''}`
          : 'reason=issue_not_found';
  return `--ref ${skip.issueId} was not bound to ${targetActorId} (${detail}); message delivered without binding`;
}

export async function cmdPost(argv: string[], ctxEnv: CtxEnv): Promise<number> {
  const parsed = parseCliArgs(argv, { booleanFlags: ['end'] });
  if (getBoolFlag(parsed, 'help')) {
    process.stdout.write(
      `${POST_USAGE}\n${POST_WHEN_EXAMPLES}\nTip: use ${ctxBodyExample().requiredHelp} (--body-file/-f aliases also supported).\n`,
    );
    return 0;
  }
  if (parsed.flags.has('needs-reply')) {
    throw new Error(
      '--needs-reply is not supported on "ctx post" (main chat is ephemeral; pending requests require an explicit issue message). Use "ctx issue say <id> --to user --needs-reply --file -".',
    );
  }
  assertAllowedFlags(parsed, POST_FLAGS, 'ctx post', POST_USAGE);
  const asJson = getBoolFlag(parsed, 'json');
  const recipients =
    requireCsvFlagValues(parsed, ['to'], '--to', {
      missingMessage: `Missing value for --to.\n${POST_USAGE}`,
      emptyMessage: () => `Missing value for --to.\n${POST_USAGE}`,
    }) ?? [];

  const replyTo = requireOptionalStringFlag(parsed, ['reply-to', 'replyTo'], '--reply-to');
  const readUrgency = requireOptionalStringFlag(parsed, ['read'], '--read');
  if (readUrgency !== undefined && !VALID_POST_READ_URGENCIES.has(readUrgency)) {
    throw new Error(`Invalid --read value: ${JSON.stringify(readUrgency)} (expected interrupt|now|soon|next)`);
  }
  const endTurn = getBoolFlag(parsed, 'end');
  const trimmedWhen = requireOptionalStringFlag(parsed, ['when'], '--when', {
    missingMessage: `Missing or empty --when time expression. ${POST_WHEN_EXAMPLES}`,
  })?.trim();
  const key = requireOptionalStringFlag(parsed, ['key'], '--key');
  const idempotencyKey = requireOptionalStringFlag(parsed, ['idempotency-key'], '--idempotency-key')?.trim();
  if (key !== undefined && idempotencyKey !== undefined) {
    throw new Error(
      'Cannot combine --key and --idempotency-key on "ctx post" (--key supersedes undrained messages; --idempotency-key permanently deduplicates retries).',
    );
  }
  const waitsSpec = requireOptionalStringFlag(parsed, ['waits'], '--waits');
  const normalizedWait = waitsSpec ? normalizeWaitSpecArg(waitsSpec) : undefined;
  const spec = normalizedWait ? parseWaitSpec(normalizedWait) : undefined;
  const nextHintFlag = requireOptionalStringFlag(parsed, ['next'], '--next');
  const nextHint = nextHintFlag ?? '';
  const kind = requireOptionalStringFlag(parsed, ['kind'], '--kind') ?? 'message';
  const refId = requireOptionalStringFlag(parsed, ['ref'], '--ref') ?? null;

  if (recipients.length === 0 && !waitsSpec) throw new Error(POST_USAGE);
  if (nextHintFlag !== undefined && !waitsSpec) {
    throw new Error(
      '--next requires --waits on "ctx post" (omitting --waits would drop --next).',
    );
  }
  if (recipients.length === 0) {
    const msgOnlyProvided = POST_MESSAGE_ONLY_FLAGS.filter((k) =>
      k === 'end' ? endTurn : parsed.flags.has(k),
    );
    if (msgOnlyProvided.length > 0) {
      throw new Error(
        `${msgOnlyProvided.map(formatCliFlag).join('/')} require --to on "ctx post" (omitting --to only registers --waits and would drop message options).`,
      );
    }
    if (parsed.positionals.length > 0) {
      throw new Error(
        `Unexpected message text ${JSON.stringify(parsed.positionals[0])} without --to on "ctx post" (pass --to <actorId> to send a message, or omit text when only registering --waits).`,
      );
    }
  }

  const body =
    recipients.length > 0
      ? (
          await resolveTextBodyInput({
            parsed,
            cwd: ctxEnv.cwd,
            inlineFlags: ['body', 'm'],
            positionalText: parsed.positionals.length ? parsed.positionals.join(' ') : undefined,
            allowPositionalDashStdin: true,
            allowImplicitPipedStdin: true,
            requireNonEmpty: 'always',
            emptyErrorMessage:
              'Cannot post an empty message body. Provide text via --body, --file <path|->, or piped stdin.',
            fieldLabel: 'message body',
          })
        ).text!
      : '';

  const payload: Record<string, unknown> = { body };
  if (replyTo) payload.replyTo = replyTo;
  if (endTurn) payload.end = true;
  const envTurnId = ctxEnv.rawEnv.LEAF_TURN_ID?.trim();
  if (envTurnId) payload.turnId = envTurnId;

  let deliverAt: number | undefined;
  if (trimmedWhen && (/^if\s+/i.test(trimmedWhen) || /(?:^|\s)every\s+/i.test(trimmedWhen))) {
    const schedule = parseWhenSchedule(trimmedWhen, Date.now(), { minPeriodMs: 0 });
    payload.when = trimmedWhen;
    // Pin wall times to the client, leaving relative delays anchored to kernel receipt.
    const start = schedule.kind === 'periodic' ? trimmedWhen.split(/\s+every\s+/i, 2) : [];
    if (start.length === 2 && parseDurationMs(start[0]) === null) {
      deliverAt = schedule.deliverAt;
    }
  } else if (recipients.length) {
    deliverAt = trimmedWhen ? parsePostWhenTime(trimmedWhen) : Date.now();
    // Preserve the expression for replay checks. A relative delay resolves
    // to a different deliverAt on every invocation.
    if (idempotencyKey && trimmedWhen) payload.when = normalizeRelativeTimeArg(trimmedWhen);
  }

  const selfLeaseFields = resolveExecutionLeaseFields(ctxEnv);
  const result = await withKernelClient(ctxEnv, async (client) => {
    const posts: Array<{
      targetActorId: string;
      inboxSeq: number;
      syncSeq: number;
      deduplicated?: boolean;
      issueBinding?: WorkerIssueBindingReceipt;
    }> = [];
    let wait: { id: string; status: string; seq: number } | null = null;
    try {
      for (const [idx, recipient] of recipients.entries()) {
        const siblingTargets =
          idempotencyKey !== undefined
            ? recipients.filter((_, i) => i !== idx)
            : posts.length === 0
              ? recipients.slice(1)
              : [];
        const res = await client.request<{
          inboxSeq: number;
          syncSeq: number;
          targetActorId?: string;
          deduplicated?: boolean;
          issueBinding?: WorkerIssueBindingReceipt;
        }>({
          op: 'inbox.post',
          message: {
            ...(siblingTargets.length > 0 ? { preflightTargetActorIds: siblingTargets } : {}),
            targetActorId: recipient, senderId: ctxEnv.actorId, kind, refId, payload,
            ...(readUrgency !== undefined ? { readUrgency } : {}),
            ...(deliverAt !== undefined ? { deliverAt } : {}),
            ...(idempotencyKey !== undefined ? { clientMutationId: idempotencyKey } : {}),
            ...selfLeaseFields,
            dedupKey: key ?? null,
          },
        });
        posts.push({
          targetActorId: res.targetActorId ?? recipient,
          inboxSeq: res.inboxSeq,
          syncSeq: res.syncSeq,
          ...(res.deduplicated ? { deduplicated: true } : {}),
          ...(res.issueBinding ? { issueBinding: res.issueBinding } : {}),
        });
      }
      if (spec) {
        // A relative untilAt moves on every retry. Use the sender's key
        // and original wait spec, independent of recipient order.
        const waitId = idempotencyKey
          ? 'wait-' + crypto.hash('sha256', JSON.stringify([
              ctxEnv.actorId, idempotencyKey, normalizedWait, nextHint,
            ])).slice(0, 24)
          : undefined;
        const existingWait = async () => {
          if (!waitId) return null;
          const row = await client.request<{ actorId: string; status: string } | null>({ op: 'wait.get', waitId });
          // Reading a prior wait creates no new sync action.
          return row?.actorId === ctxEnv.actorId ? { id: waitId, status: row.status, seq: 0 } : null;
        };
        if (posts.some(p => p.deduplicated)) wait = await existingWait();
        // The first invocation may have stopped between posting and registering.
        if (!wait) {
          try {
            wait = await client.request<{ id: string; status: string; seq: number }>({
              op: 'wait.register',
              wait: { id: waitId, actorId: ctxEnv.actorId, ...spec, nextHint },
            });
          } catch (err) {
            // A concurrent retry can win the insert after our lookup.
            wait = await existingWait();
            if (!wait) throw err;
          }
        }
      }
    } catch (err) {
      if (!posts.length) throw err;
      const done = posts.map(p => `${p.targetActorId}:inboxSeq=${p.inboxSeq}`).join(', ');
      const failed = recipients[posts.length] ?? 'wait.register';
      const rest = recipients.slice(posts.length + 1);
      throw new Error(
        `Already posted: ${done}. Failed: ${failed}. ` +
        (rest.length ? `Not attempted: ${rest.join(', ')}. ` : '') +
        errorMessage(err),
        { cause: err },
      );
    }
    const allDeduplicated = posts.length > 0 && posts.every((p) => p.deduplicated === true);
    const warnings = posts.flatMap((p) =>
      (p.issueBinding?.skipped ?? []).map((skip) =>
        formatSkippedWorkerIssueBindingWarning(p.targetActorId, skip),
      ),
    );
    return {
      posted: posts[0] ?? null,
      posts,
      wait,
      ...(warnings.length > 0 ? { warnings } : {}),
      ...(allDeduplicated ? { deduplicated: true } : {}),
      ...(endTurn ? { end: true } : {}),
    };
  });

  const baseFormatted =
    result.posts.length === 1
      ? `posted inboxSeq=${result.posts[0].inboxSeq}${result.wait ? ` wait=${result.wait.id}` : ''}`
      : result.posts.length > 1
        ? `posted ${result.posts.map((p) => `${p.targetActorId}:inboxSeq=${p.inboxSeq}`).join(', ')}${result.wait ? ` wait=${result.wait.id}` : ''}`
        : `wait=${result.wait?.id}`;
  const formatted =
    result.warnings && result.warnings.length > 0
      ? `${baseFormatted}\n${result.warnings.map((w) => `warning: ${w}`).join('\n')}`
      : baseFormatted;

  writeOutput(result, asJson, formatted);
  return 0;
}

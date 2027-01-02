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

export function genActorId(prefix: string): string {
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

export const DELEGATE_FLAGS = new Set([
  'help', 'json',
  'id', 'name', 'issue', 'budget', 'return-read',
  'work-dir', 'cwd',
  'worktree', 'worktree-glob', 'write-scope', 'isolate', 'branch', 'worktree-dir', 'base-ref',
  'subagents', 'effort', 'timeout', 'role', 'sandbox-mode', 'model',
  'node', 'cap',
  'lead', 'assign', 'candidate', 'ephemeral',
  'm', 'body', 'goal', 'file', 'body-file', 'f',
]);

export const VALID_DELEGATE_RETURN_READS = new Set(['now', 'soon', 'next']);
type DelegateReturnRead = 'now' | 'soon' | 'next';

export function resolveDelegateReturnRead(parsed: ParsedCliArgs): DelegateReturnRead {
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

export function resolveRequiredDelegateIssueIds(parsed: ParsedCliArgs): {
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

export function shouldUseLocalDelegateIssuePrecheck(ctxEnv: CtxEnv): boolean {
  const explicitKernelSock = Boolean(ctxEnv.rawEnv.LEAF_KERNEL_SOCK?.trim());
  if (canUseReadProxyFallback(ctxEnv)) return canUseLocalStateDb(ctxEnv);
  if (explicitKernelSock && !hasExplicitLocalStateDb(ctxEnv)) return false;
  return Boolean(ctxEnv.stateDbPath?.trim() && fs.existsSync(ctxEnv.stateDbPath));
}

export function hasWorktreeProvisionMode(parsed: ParsedCliArgs): boolean {
  return (
    parsed.flags.get('worktree') !== undefined ||
    readWorktreeScopeMultiFlag(parsed, 'worktree-glob') !== undefined ||
    readWorktreeScopeMultiFlag(parsed, 'write-scope') !== undefined ||
    getBoolFlag(parsed, 'isolate')
  );
}

export function assertValidExplicitNonWorktreeWorkDir(opts: {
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

export function assertDelegateIssueOpenLocally(issueId: string, ctxEnv: CtxEnv): void {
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

export async function resolveDelegateIssueBoundWorkDir(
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

export async function loadDelegateRuntimeContext(ctxEnv: CtxEnv): Promise<{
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

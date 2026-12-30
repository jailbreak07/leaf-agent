import fs from 'node:fs';
import path from 'node:path';
import {
  createWorktreeDriver,
  isManagedWorktreeBranch,
  MANAGED_WORKTREE_BRANCH_PREFIX,
  resolveGitRepoRoot,
  resolveNamedHeadRef,
  runGit,
  resolveWorktreeBaseCommitOid,
  resolveWorktreeBaseDir,
  validateCommitOidArg,
  verifyWorktreeHeadOid,
  withGitWorktreeLock,
  type WorktreeHandle,
} from '../../../execd/src/index.ts';
import {
  assertWorkDirWithinWriteScope,
  hasWritableScope,
  isPathWithinOrEqual,
  normalizeSubdirWriteScope,
  parseActorWorkspaceBindingJson,
  WriteScopeViolationError,
  type ActorWorkspaceBinding,
  type PendingWorktreeCleanup,
} from '../../../platform/src/index.ts';
import { hasTableColumn } from '../../../store/src/index.ts';
import type { ActorRecord } from '../../../kernel/src/index.ts';
import { errorMessage } from '../cli-output.ts';
import {
  canonicalizePathBestEffort,
  getBoolFlag,
  getStringFlag,
  hasTable,
  requireOptionalStringFlag,
  withKernelClient,
  withReadOnlyDbOrProxy,
  type CtxEnv,
  type ParsedCliArgs,
} from './env.ts';

const MAX_BRACE_EXPANSIONS = 128;

export { isManagedWorktreeBranch };
export const MANAGED_BRANCH_PREFIX = MANAGED_WORKTREE_BRANCH_PREFIX;

export interface ActorWorktreeMeta {
  actorId: string;
  branch: string;
  worktreePath: string;
  workDir?: string;
  baseRepo: string;
  writeScope: string[];
  baseOid?: string;
  worktreeId?: string;
  createdAt?: number;
  materialization?: WorktreeHandle['materialization'];
  /** Snapshot of local edits omitted when the worktree was created from HEAD. */
  sourceDirty?: Array<{ repo: string; files: string[] }>;
}

export interface ProvisionWorktreeInput {
  actorId: string;
  sourceDir: string;
  rawWorktreeFlag: string | boolean | undefined;
  worktreeGlobFlag?: string | readonly string[];
  writeScopeFlag?: string | readonly string[];
  isolate?: boolean;
  explicitBranch?: string;
  worktreeBaseDir?: string;
  baseRef?: string;
  env: NodeJS.ProcessEnv;
  /** @internal deterministic test hook invoked to verify HEAD after driver.create */
  verifyHeadOid?: typeof verifyWorktreeHeadOid;
}

export interface PendingActorWorktreeCleanup {
  meta: ActorWorktreeMeta;
  origin: 'merge' | 'kill';
}

export interface WorktreeLeaseRef {
  leaseId: string;
  leaseEpoch: number;
}

async function gitCommonDir(repo: string): Promise<string> {
  return fs.realpathSync(
    (await runGit(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).stdout.trim(),
  );
}

// Linked worktrees share refs, but their HEAD and index belong to different actors.
async function mainWorktree(repo: string): Promise<string> {
  const common = await gitCommonDir(repo);
  const gitDir = async (cwd: string) =>
    fs.realpathSync((await runGit(cwd, ['rev-parse', '--absolute-git-dir'])).stdout.trim());
  if ((await gitDir(repo)) === common) return repo;
  const main = path.dirname(common);
  if (path.basename(common) !== '.git' || (await gitDir(main)) !== common) {
    throw new Error(`Cannot verify main worktree for "${repo}"`);
  }
  return main;
}

function hasTraversalSegment(rawPath: string): boolean {
  const trimmed = rawPath.trimStart();
  const body = trimmed.startsWith('!') ? trimmed.slice(1).trimStart() : trimmed;
  return body.split(/[\\/]+/).some((seg) => seg === '..');
}

function validateExpandedScopeEntry(pattern: string, expanded: string): void {
  const trimmed = expanded.trim();
  if (trimmed.startsWith('!')) {
    const inner = trimmed.slice(1).trim();
    if (!inner) {
      throw new Error(`Invalid worktree writeScope "${pattern}": empty negation pattern is forbidden`);
    }
    if (inner.startsWith('!')) {
      throw new Error(`Invalid worktree writeScope "${pattern}": nested negation is forbidden`);
    }
  }
  if (hasTraversalSegment(trimmed)) {
    throw new Error(
      `Invalid worktree writeScope "${pattern}": path traversal segment ".." is forbidden`,
    );
  }
}

/**
 * Expands balanced brace alternation groups (e.g. `packages/{execd,harness}/**` ->
 * `['packages/execd/**', 'packages/harness/**']`) so downstream path/glob evaluators
 * match every branch accurately.
 * Fails closed on empty/whitespace brace alternatives (which would collapse to a parent
 * directory or root) and on `..` path traversal segments.
 */
export function expandBraceGlob(pattern: string, maxExpansions = MAX_BRACE_EXPANSIONS): string[] {
  const results: string[] = [];
  const queue: string[] = [pattern];

  while (queue.length > 0) {
    const current = queue.shift()!;
    let openIdx = -1;
    let closeIdx = -1;
    let hasTopLevelComma = false;

    for (let start = 0; start < current.length; start += 1) {
      if (current[start] !== '{') continue;
      let depth = 0;
      let commaFound = false;
      let matchedClose = -1;
      for (let i = start; i < current.length; i += 1) {
        const ch = current[i]!;
        if (ch === '{') {
          depth += 1;
        } else if (ch === '}') {
          depth -= 1;
          if (depth === 0) {
            matchedClose = i;
            break;
          }
        } else if (ch === ',' && depth === 1) {
          commaFound = true;
        }
      }
      if (matchedClose !== -1 && commaFound) {
        openIdx = start;
        closeIdx = matchedClose;
        hasTopLevelComma = true;
        break;
      }
    }

    if (!hasTopLevelComma || openIdx === -1 || closeIdx === -1) {
      validateExpandedScopeEntry(pattern, current);
      results.push(current);
      continue;
    }

    const prefix = current.slice(0, openIdx);
    const body = current.slice(openIdx + 1, closeIdx);
    const suffix = current.slice(closeIdx + 1);

    const parts: string[] = [];
    let segStart = 0;
    let depth = 0;
    for (let i = 0; i < body.length; i += 1) {
      const ch = body[i]!;
      if (ch === '{') depth += 1;
      else if (ch === '}') depth = Math.max(0, depth - 1);
      else if (ch === ',' && depth === 0) {
        parts.push(body.slice(segStart, i));
        segStart = i + 1;
      }
    }
    parts.push(body.slice(segStart));

    if (results.length + queue.length + parts.length > maxExpansions) {
      throw new Error(
        `Invalid worktree writeScope "${pattern}": brace expansion exceeded maximum (${maxExpansions})`,
      );
    }
    for (const part of parts) {
      const trimmedPart = part.trim();
      if (trimmedPart.length === 0) {
        throw new Error(
          `Invalid worktree writeScope "${pattern}": empty brace alternation is forbidden`,
        );
      }
      if (hasTraversalSegment(trimmedPart)) {
        throw new Error(
          `Invalid worktree writeScope "${pattern}": path traversal segment ".." is forbidden`,
        );
      }
      const candidate = `${prefix}${trimmedPart}${suffix}`;
      if (hasTraversalSegment(candidate)) {
        throw new Error(
          `Invalid worktree writeScope "${pattern}": path traversal segment ".." is forbidden`,
        );
      }
      queue.push(candidate);
    }
  }

  return results;
}

/**
 * Brace-aware CSV splitter for worktree `--worktree` / `--write-scope` globs.
 * Does not split on commas inside `{...}` groups and expands `{a,b}` alternations cleanly.
 */
export function splitBraceAwareCsv(raw: string | undefined): string[] {
  if (!raw) return [];
  const segments: string[] = [];
  let segStart = 0;
  let depth = 0;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (ch === '{') depth += 1;
    else if (ch === '}') depth = Math.max(0, depth - 1);
    else if (ch === ',' && depth === 0) {
      const seg = raw.slice(segStart, i).trim();
      if (seg.length > 0) segments.push(seg);
      segStart = i + 1;
    }
  }
  const tail = raw.slice(segStart).trim();
  if (tail.length > 0) segments.push(tail);

  const out: string[] = [];
  const seen = new Set<string>();
  for (const seg of segments) {
    for (const expanded of expandBraceGlob(seg)) {
      const trimmed = expanded.trim();
      if (trimmed.length > 0 && !seen.has(trimmed)) {
        seen.add(trimmed);
        out.push(trimmed);
      }
    }
  }
  return out;
}

/**
 * Merges and validates one or more `--worktree-glob` / `--write-scope` flag values
 * using brace-aware CSV splitting, rejecting any empty or comma-only occurrence.
 */
export function parseWorktreeScopeValues(
  rawFlag: string | readonly string[],
  flagDisplay: string,
): string[] {
  const rawList = typeof rawFlag === 'string' ? [rawFlag] : rawFlag;
  if (rawList.length === 0) {
    throw new Error(
      `Missing value for ${flagDisplay} <glob>. Example: ${flagDisplay} "packages/cli/**"`,
    );
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of rawList) {
    const parts = splitBraceAwareCsv(item);
    if (parts.length === 0) {
      throw new Error(
        `Invalid ${flagDisplay} value ${JSON.stringify(item)}: expected at least one non-empty path/glob pattern. Example: ${flagDisplay} "packages/cli/**"`,
      );
    }
    for (const part of parts) {
      if (!seen.has(part)) {
        seen.add(part);
        out.push(part);
      }
    }
  }
  if (!hasWritableScope(out)) {
    throw new Error(
      `Invalid ${flagDisplay} value: writeScope must include at least one positive include pattern`,
    );
  }
  return out;
}

export function readWorktreeScopeMultiFlag(
  parsed: ParsedCliArgs,
  scopeFlag: 'worktree-glob' | 'write-scope',
): string[] | undefined {
  if (!parsed.flags.has(scopeFlag)) return undefined;
  const raw = parsed.flags.get(scopeFlag);
  if (parsed.danglingFlags?.has(scopeFlag) || typeof raw !== 'string' || raw.trim() === '') {
    throw new Error(
      `Missing value for --${scopeFlag} <glob>. Example: --${scopeFlag} "packages/cli/**"`,
    );
  }
  const rawList = parsed.multiFlags.get(scopeFlag) ?? [raw];
  parseWorktreeScopeValues(rawList, `--${scopeFlag}`);
  return rawList;
}

function rollbackWorktreeCleanupOptions(branch: string | null | undefined): {
  deleteBranch: boolean;
  forceDeleteBranch: boolean;
} {
  const deleteBranch = isManagedWorktreeBranch(branch);
  return { deleteBranch, forceDeleteBranch: deleteBranch };
}

export async function provisionActorWorktree(
  input: ProvisionWorktreeInput,
): Promise<ActorWorktreeMeta | null> {
  const hasWorktreeMode =
    input.rawWorktreeFlag !== undefined ||
    input.worktreeGlobFlag !== undefined ||
    input.writeScopeFlag !== undefined ||
    input.isolate === true;
  if (!hasWorktreeMode) {
    const wtOnlyProvided: string[] = [];
    if (input.explicitBranch !== undefined) wtOnlyProvided.push('--branch');
    if (input.worktreeBaseDir !== undefined) wtOnlyProvided.push('--worktree-dir');
    if (input.baseRef !== undefined) wtOnlyProvided.push('--base-ref');
    if (wtOnlyProvided.length > 0) {
      throw new Error(
        `${wtOnlyProvided.join('/')} require --worktree (or --worktree-glob/--write-scope/--isolate).`,
      );
    }
    return null;
  }
  if (input.worktreeGlobFlag !== undefined && input.writeScopeFlag !== undefined) {
    throw new Error('Cannot combine --worktree-glob and --write-scope (specify only one).');
  }
  let writeScope: string[];
  let hasExplicitScope = false;
  if (input.worktreeGlobFlag !== undefined) {
    writeScope = parseWorktreeScopeValues(input.worktreeGlobFlag, '--worktree-glob');
    hasExplicitScope = true;
  } else if (input.writeScopeFlag !== undefined) {
    writeScope = parseWorktreeScopeValues(input.writeScopeFlag, '--write-scope');
    hasExplicitScope = true;
  } else if (typeof input.rawWorktreeFlag === 'string' && input.rawWorktreeFlag !== 'true') {
    writeScope = splitBraceAwareCsv(input.rawWorktreeFlag);
    if (writeScope.length === 0) {
      throw new Error(
        `Invalid --worktree scope value ${JSON.stringify(input.rawWorktreeFlag)}: expected at least one non-empty path/glob pattern.`,
      );
    }
    if (!hasWritableScope(writeScope)) {
      throw new Error(
        `Invalid --worktree scope value ${JSON.stringify(input.rawWorktreeFlag)}: writeScope must include at least one positive include pattern.`,
      );
    }
    hasExplicitScope = true;
  } else {
    writeScope = ['.'];
  }
  if (input.baseRef !== undefined) {
    validateCommitOidArg(input.baseRef, '--base-ref');
  }
  const resolvedSourceDir = path.resolve(input.sourceDir);
  const sourceRepo = await resolveGitRepoRoot(resolvedSourceDir);
  if (!sourceRepo) {
    throw new Error(`Cannot create git worktree: "${input.sourceDir}" is not inside a git repository. Pass --work-dir <absolute repository path> with --worktree.`);
  }
  let sourceStat: fs.Stats;
  try {
    sourceStat = fs.statSync(resolvedSourceDir);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    throw new Error(
      `Invalid --work-dir ${JSON.stringify(input.sourceDir)}: cannot access directory (${code ?? errorMessage(err)}).`,
      { cause: err },
    );
  }
  if (!sourceStat.isDirectory()) {
    throw new Error(
      `Invalid --work-dir ${JSON.stringify(input.sourceDir)}: path is not a directory (resolved: ${resolvedSourceDir}).`,
    );
  }
  const realSourceDir = canonicalizePathBestEffort(resolvedSourceDir);
  const realSourceRepo = canonicalizePathBestEffort(sourceRepo);
  const rawRelSubdir = path.relative(realSourceRepo, realSourceDir);
  const relSubdir = rawRelSubdir && rawRelSubdir !== '.' ? rawRelSubdir : '';
  if (relSubdir && (path.isAbsolute(relSubdir) || relSubdir === '..' || relSubdir.startsWith(`..${path.sep}`))) {
    throw new Error(
      `Cannot create git worktree: "${input.sourceDir}" resolves outside repository root "${sourceRepo}".`,
    );
  }
  if (relSubdir && hasExplicitScope) {
    writeScope = normalizeSubdirWriteScope(writeScope, relSubdir, realSourceRepo, realSourceDir);
    if (!hasWritableScope(writeScope)) {
      throw new Error(
        'Invalid worktree writeScope: must include at least one positive include pattern.',
      );
    }
  }
  const baseRepo = await mainWorktree(sourceRepo);
  // A new worktree contains only committed files. Check both the requested
  // checkout and the actual merge target before touching refs or Git config.
  const sourceDirty: Array<{ repo: string; files: string[] }> = [];
  for (const repo of new Set([sourceRepo, baseRepo])) {
    const { stdout } = await runGit(repo, ['status', '--porcelain=v1', '--untracked-files=normal'], {
      noOptionalLocks: true, timeoutMs: 10_000,
    });
    if (!stdout) continue;
    const files = stdout
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => line.slice(3).trim())
      .filter(Boolean)
      .slice(0, 32);
    sourceDirty.push({ repo, files });
    const warning = `"${repo}" has uncommitted or untracked changes. A new checkout will omit them. ` +
      'Work serially in the original directory (--work-dir without --worktree) to preserve local edits. ' +
      'Ask before committing, stashing or discarding them.';
    if (!input.baseRef) {
      try {
        await runGit(repo, ['rev-parse', '--verify', 'HEAD^{commit}'], { noOptionalLocks: true, timeoutMs: 5_000 });
      } catch (err) {
        throw new Error(`Cannot create worktree: ${warning} The repository has no valid HEAD commit.`, { cause: err });
      }
      process.stderr.write(`Warning: creating a clean worktree from HEAD. ${warning}\n`);
      continue;
    }
    // An explicit commit is already a deliberate snapshot, not an implicit HEAD.
    process.stderr.write(`Warning: --base-ref pins the committed snapshot. ${warning}\n`);
  }
  // Prevent `git gc --auto` from packing/pruning loose sibling refs under `refs/heads/leaf/*`.
  // Check read-only first and serialize local config mutation under `withGitWorktreeLock`
  // so concurrent spawns never collide on `.git/config.lock`.
  const currentGcAuto = await runGit(baseRepo, ['config', '--local', '--get', 'gc.auto'], {
    noOptionalLocks: true,
    timeoutMs: 5_000,
  })
    .then((res) => res.stdout.trim())
    .catch(() => '');
  if (currentGcAuto !== '0') {
    await withGitWorktreeLock(baseRepo, 'worktree.config.gc_auto', async () => {
      const rechecked = await runGit(baseRepo, ['config', '--local', '--get', 'gc.auto'], {
        noOptionalLocks: true,
        timeoutMs: 5_000,
      })
        .then((res) => res.stdout.trim())
        .catch(() => '');
      if (rechecked !== '0') {
        await runGit(baseRepo, ['config', '--local', 'gc.auto', '0']);
      }
    }).catch(() => {});
  }
  const explicitBaseOid =
    input.baseRef !== undefined
      ? await resolveWorktreeBaseCommitOid(baseRepo, input.baseRef, {
          requireFullOid: true,
          label: '--base-ref',
        })
      : undefined;
  // Place each worker's default branch inside its own exclusive ref subdirectory (`leaf/<actorId>/head`)
  // so Linux `bwrap` and Codex `writable_roots` never need RW access to the shared `refs/heads/leaf/` dir.
  const branch = input.explicitBranch?.trim() || `${MANAGED_BRANCH_PREFIX}${input.actorId}/head`;
  const baseDir = resolveWorktreeBaseDir(input.env, input.worktreeBaseDir, { sourceDir: baseRepo });
  const driver = createWorktreeDriver('git', baseDir);
  const handle = await driver.create({
    sourceDir: baseRepo,
    id: input.actorId,
    branch,
    baseDir,
    writeScope,
    ...(explicitBaseOid !== undefined ? { ref: explicitBaseOid, requireExactCommitOid: true } : {}),
  });
  try {
    if (!handle.baseOid) {
      throw new Error(`Worktree driver did not return a verified baseOid for "${handle.worktreeDir}"`);
    }
    const baseOid = validateCommitOidArg(handle.baseOid, 'baseOid');
    if (explicitBaseOid !== undefined && baseOid !== explicitBaseOid) {
      throw new Error(
        `Worktree base commit mismatch for "${handle.worktreeDir}": expected ${explicitBaseOid}, got ${baseOid}`,
      );
    }
    const verifyHead = input.verifyHeadOid ?? verifyWorktreeHeadOid;
    await verifyHead(handle.worktreeDir, baseOid);
    let effectiveWorkDir: string | undefined;
    if (relSubdir) {
      const candidateWorkDir = path.join(handle.worktreeDir, relSubdir);
      let subStat: fs.Stats;
      try {
        subStat = fs.statSync(candidateWorkDir);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        throw new Error(
          `Cannot create git worktree for subdirectory "${relSubdir}": ` +
            (code === 'ENOENT'
              ? `directory does not exist in created worktree "${handle.worktreeDir}" (commit "${relSubdir}" or pass a --base-ref containing it).`
              : `cannot access "${candidateWorkDir}" (${code ?? errorMessage(err)}).`),
          { cause: err },
        );
      }
      if (!subStat.isDirectory()) {
        throw new Error(
          `Cannot create git worktree for subdirectory "${relSubdir}": "${candidateWorkDir}" is not a directory in the created worktree.`,
        );
      }
      const realWtRoot = fs.realpathSync(handle.worktreeDir);
      const realCandidate = fs.realpathSync(candidateWorkDir);
      if (!isPathWithinOrEqual(realCandidate, realWtRoot)) {
        throw new Error(
          `Cannot create git worktree for subdirectory "${relSubdir}": resolved path "${realCandidate}" escapes worktree root "${realWtRoot}".`,
        );
      }
      try {
        assertWorkDirWithinWriteScope(handle.worktreeDir, candidateWorkDir, writeScope);
        effectiveWorkDir = candidateWorkDir;
      } catch (err) {
        if (!(err instanceof WriteScopeViolationError)) throw err;
        // Cross-package explicit writeScope (e.g. `packages/shared/**` delegated from `apps/web`)
        // does not intersect the subdirectory itself; anchor effectiveWorkDir at the worktree root
        // after confirming the scope is valid there.
        assertWorkDirWithinWriteScope(handle.worktreeDir, handle.worktreeDir, writeScope);
      }
    }
    return {
      actorId: input.actorId,
      branch,
      worktreePath: handle.worktreeDir,
      ...(effectiveWorkDir !== undefined ? { workDir: effectiveWorkDir } : {}),
      baseRepo,
      writeScope,
      baseOid,
      worktreeId: handle.id,
      createdAt: handle.createdAt,
      materialization: handle.materialization,
      ...(sourceDirty.length > 0 ? { sourceDirty } : {}),
    };
  } catch (err) {
    await driver
      .cleanup(handle, rollbackWorktreeCleanupOptions(handle.branch ?? branch))
      .catch(() => {});
    throw err;
  }
}

async function confirmWorktreeBinding(ctxEnv: CtxEnv, worktree: ActorWorktreeMeta): Promise<boolean> {
  // A failed read (or a read that overtakes a pending write) cannot authorize cleanup.
  const actor = await withKernelClient(ctxEnv, (client) =>
    client.request<ActorRecord | null>({ op: 'actor.get', actorId: worktree.actorId }),
    { at: Date.now() + 2_000, error: new Error('Timed out checking worktree binding') },
  ).catch(() => null);
  const binding = actor?.workspace;
  return actor?.id === worktree.actorId && binding?.kind === 'worktree' &&
    binding.root === worktree.worktreePath && binding.branch === worktree.branch;
}

export async function withProvisionedWorktree<T>(
  actorId: string,
  baseWorkDir: string,
  parsed: ParsedCliArgs,
  ctxEnv: CtxEnv,
  fn: (
    workDir: string,
    worktree: ActorWorktreeMeta | null,
    trackUpsert: <R>(request: Promise<R>) => Promise<R>,
  ) => Promise<T>,
): Promise<T> {
  if ((parsed.multiFlags.get('base-ref')?.length ?? 0) > 1) {
    throw new Error('Duplicate --base-ref flag (specify only one).');
  }
  const worktree = await provisionActorWorktree({
    actorId,
    sourceDir: baseWorkDir,
    rawWorktreeFlag: parsed.flags.get('worktree'),
    worktreeGlobFlag: readWorktreeScopeMultiFlag(parsed, 'worktree-glob'),
    writeScopeFlag: readWorktreeScopeMultiFlag(parsed, 'write-scope'),
    isolate: getBoolFlag(parsed, 'isolate'),
    explicitBranch: getStringFlag(parsed, 'branch'),
    worktreeBaseDir: getStringFlag(parsed, 'worktree-dir'),
    baseRef: requireOptionalStringFlag(parsed, ['base-ref'], '--base-ref'),
    env: ctxEnv.rawEnv,
  });
  let canRollback = true;
  function trackUpsert<R>(request: Promise<R>): Promise<R> {
    // Once dispatched, a lost reply or a later local failure must leave the tree intact.
    canRollback = false;
    return request.catch((err: unknown) => {
      canRollback = err instanceof Error && 'kernelRejected' in err && err.kernelRejected === true;
      throw err;
    });
  }
  try {
    if (!getBoolFlag(parsed, 'json')) {
      for (const entry of worktree?.materialization?.directories ?? []) {
        if (entry.strategy !== 'copy_failed' && !entry.strategy.startsWith('skipped_')) continue;
        if (entry.strategy === 'skipped_missing' && !entry.offlineInstallHint) continue;
        const hint = entry.offlineInstallHint ? ` (try ${entry.offlineInstallHint} in the package directory)` : '';
        process.stderr.write(`note: worktree ${JSON.stringify(entry.path)} ${entry.strategy}${hint}\n`);
      }
    }
    return await fn(worktree ? (worktree.workDir ?? worktree.worktreePath) : baseWorkDir, worktree, trackUpsert);
  } catch (err) {
    if (worktree) {
      if (!canRollback) {
        const confirmed = await confirmWorktreeBinding(ctxEnv, worktree);
        const status = confirmed ? 'worktree binding confirmed' : 'delegation outcome unknown';
        throw new Error(
          `actor.upsert for ${actorId}: ${status}. Preserved worktree "${worktree.worktreePath}" and branch "${worktree.branch}". ` +
          `Check "ctx show ${actorId}" before retrying. ${err instanceof Error ? err.message : String(err)}`,
          { cause: err },
        );
      }
      await cleanupActorWorktree(worktree, rollbackWorktreeCleanupOptions(worktree.branch)).catch(
        () => {},
      );
    }
    throw err;
  }
}

export function buildActorWorkspaceBinding(
  workDir: string,
  worktree: ActorWorktreeMeta | null,
  opts?: { actorId?: string },
): ActorWorkspaceBinding {
  if (worktree) {
    return {
      kind: 'worktree',
      id: worktree.worktreeId ?? opts?.actorId ?? worktree.actorId,
      root: worktree.worktreePath,
      repo: worktree.baseRepo,
      branch: worktree.branch,
      writeScope: [...worktree.writeScope],
      ...(worktree.baseOid !== undefined ? { baseOid: worktree.baseOid } : {}),
      ...(worktree.createdAt !== undefined ? { createdAt: worktree.createdAt } : {}),
    };
  }
  return { kind: 'dir', root: workDir };
}

export function isActorNotFoundLookupError(err: unknown): boolean {
  return (err as { code?: string } | null)?.code === 'ACTOR_NOT_FOUND';
}

function makeActorNotFoundError(actorId: string): Error {
  const err = new Error(`Actor not found: ${actorId}`) as Error & { code?: string };
  err.code = 'ACTOR_NOT_FOUND';
  return err;
}

/**
 * Authoritative worktree metadata lookup:
 * Reads ONLY Kernel's persisted `actors.workspace_json` binding (falling back to `actor.get`
 * over `LEAF_CTX_PROXY_SOCK` when `state.db` is unreadable) — never scrapes inbox history
 * or guesses ownership / `writeScope: ['.']` from directory or branch names on disk.
 */
export async function lookupActorWorktreeMeta(
  actorId: string,
  ctxEnv: CtxEnv,
): Promise<ActorWorktreeMeta | null> {
  const rawWorkspaceJson = await withReadOnlyDbOrProxy<string | null>(
    ctxEnv,
    (db) => {
      const hasWorkspaceCol = hasTableColumn(db, 'actors', 'workspace_json');
      const wsSelect = hasWorkspaceCol ? 'workspace_json' : 'NULL AS workspace_json';
      const actor = db
        .prepare(`SELECT id, work_dir, ${wsSelect} FROM actors WHERE id = ?`)
        .get(actorId) as
        | { id: string; work_dir: string | null; workspace_json: string | null }
        | undefined;
      if (!actor) throw makeActorNotFoundError(actorId);
      return actor.workspace_json;
    },
    async (client) => {
      const actor = await client.request<{ id: string; workspace?: unknown } | null>({
        op: 'actor.get',
        actorId,
      });
      if (!actor) throw makeActorNotFoundError(actorId);
      if (actor.workspace === undefined || actor.workspace === null) return null;
      return typeof actor.workspace === 'string'
        ? actor.workspace
        : JSON.stringify(actor.workspace);
    },
  );
  const binding = parseActorWorkspaceBindingJson(rawWorkspaceJson);
  if (!binding || binding.kind !== 'worktree') return null;
  return {
    actorId,
    branch: binding.branch,
    worktreePath: binding.root,
    baseRepo: binding.repo,
    writeScope: [...binding.writeScope],
    ...(binding.baseOid !== undefined ? { baseOid: binding.baseOid } : {}),
    worktreeId: binding.id,
    ...(binding.createdAt !== undefined ? { createdAt: binding.createdAt } : {}),
  };
}

/**
 * Looks up a durable pending worktree cleanup record persisted on `actors.workspace_json`
 * when an earlier cleanup rebound the actor before `cleanupActorWorktree` failed.
 */
export async function lookupPendingWorktreeCleanup(
  actorId: string,
  ctxEnv: CtxEnv,
): Promise<PendingActorWorktreeCleanup | null> {
  const rawWorkspaceJson = await withReadOnlyDbOrProxy<string | null>(
    ctxEnv,
    (db) => {
      if (!hasTableColumn(db, 'actors', 'workspace_json')) return null;
      const actor = db
        .prepare(`SELECT id, workspace_json FROM actors WHERE id = ?`)
        .get(actorId) as { id: string; workspace_json: string | null } | undefined;
      return actor?.workspace_json ?? null;
    },
    async (client) => {
      const actor = await client.request<{ id: string; workspace?: unknown } | null>({
        op: 'actor.get',
        actorId,
      });
      if (!actor || actor.workspace === undefined || actor.workspace === null) return null;
      return typeof actor.workspace === 'string'
        ? actor.workspace
        : JSON.stringify(actor.workspace);
    },
  );
  const binding = parseActorWorkspaceBindingJson(rawWorkspaceJson);
  if (!binding || binding.kind === 'worktree' || !binding.pendingCleanup) return null;
  const pc = binding.pendingCleanup;
  return {
    meta: {
      actorId,
      branch: pc.branch,
      worktreePath: pc.root,
      baseRepo: pc.repo,
      writeScope: [...pc.writeScope],
      worktreeId: pc.id,
      ...(pc.createdAt !== undefined ? { createdAt: pc.createdAt } : {}),
    },
    origin: pc.origin,
  };
}

export function buildPendingWorktreeCleanupRecord(
  meta: ActorWorktreeMeta,
  deleteBranch: boolean,
  origin: 'merge' | 'kill',
): PendingWorktreeCleanup {
  return {
    id: meta.worktreeId ?? meta.actorId,
    root: meta.worktreePath,
    repo: meta.baseRepo,
    branch: meta.branch,
    writeScope: meta.writeScope.length > 0 ? [...meta.writeScope] : ['.'],
    origin,
    deleteBranch,
    ...(meta.createdAt !== undefined ? { createdAt: meta.createdAt } : {}),
  };
}

/**
 * Checks whether `refs/heads/<branch>` exists in `baseRepo` and whether all of its commits
 * are already reachable from `HEAD` (i.e. merged or zero commits ahead).
 */
export async function checkManagedBranchMergedIntoHead(
  baseRepo: string,
  branch: string,
): Promise<{ exists: boolean; merged: boolean }> {
  if (!branch || !fs.existsSync(baseRepo)) {
    return { exists: false, merged: true };
  }
  try {
    await runGit(baseRepo, ['rev-parse', '--verify', `refs/heads/${branch}`]);
  } catch {
    return { exists: false, merged: true };
  }
  try {
    // A detached HEAD may point at the worker tip without any target branch retaining it.
    const target = await resolveNamedHeadRef(baseRepo);
    if (!target || target === `refs/heads/${branch}`) return { exists: true, merged: false };
    await runGit(baseRepo, ['merge-base', '--is-ancestor', `refs/heads/${branch}`, target]);
    return { exists: true, merged: true };
  } catch (err: unknown) {
    const code = (err as { code?: number | string } | null)?.code;
    if (code === 1) {
      return { exists: true, merged: false };
    }
    throw err;
  }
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

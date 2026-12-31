import fs from 'node:fs';
import path from 'node:path';
import {
  createWorktreeDriver,
  resolveGitRepoRoot,
  resolveWorktreeBaseCommitOid,
  resolveWorktreeBaseDir,
  runGit,
  validateCommitOidArg,
  verifyWorktreeHeadOid,
} from '../../../../execd/src/index.ts';
import type { ActorRecord } from '../../../../kernel/src/index.ts';
import {
  WriteScopeViolationError,
  assertWorkDirWithinWriteScope,
  hasWritableScope,
  isPathWithinOrEqual,
  normalizeSubdirWriteScope,
} from '../../../../platform/src/index.ts';
import { errorMessage } from '../../cli-output.ts';
import {
  canonicalizePathBestEffort,
  getBoolFlag,
  getStringFlag,
  requireOptionalStringFlag,
  withKernelClient,
  type CtxEnv,
  type ParsedCliArgs,
} from '../env.ts';
import { MANAGED_BRANCH_PREFIX, type ActorWorktreeMeta } from './bindings.ts';
import { cleanupActorWorktree, rollbackWorktreeCleanupOptions } from './cleanup.ts';
import { readWorktreeScopeMultiFlag, resolveProvisionWriteScope } from './scope.ts';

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

async function inspectDirtySourceRepos(
  sourceRepo: string,
  baseRepo: string,
  baseRef: string | undefined,
): Promise<Array<{ repo: string; files: string[] }>> {
  // A new worktree contains only committed files. Check both the requested
  // checkout and the actual merge target before touching refs or Git config.
  const sourceDirty: Array<{ repo: string; files: string[] }> = [];
  for (const repo of new Set([sourceRepo, baseRepo])) {
    const { stdout } = await runGit(repo, ['status', '--porcelain=v1', '--untracked-files=normal'], {
      noOptionalLocks: true,
      timeoutMs: 10_000,
      allowTrustedGitLfs: true,
    });
    if (!stdout) continue;
    const files = stdout
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => line.slice(3).trim())
      .filter(Boolean)
      .slice(0, 32);
    sourceDirty.push({ repo, files });
    const warning =
      `"${repo}" has uncommitted or untracked changes. A new checkout will omit them. ` +
      'Work serially in the original directory (--work-dir without --worktree) to preserve local edits. ' +
      'Ask before committing, stashing or discarding them.';
    if (!baseRef) {
      try {
        await runGit(repo, ['rev-parse', '--verify', 'HEAD^{commit}'], {
          noOptionalLocks: true,
          timeoutMs: 5_000,
        });
      } catch (err) {
        throw new Error(`Cannot create worktree: ${warning} The repository has no valid HEAD commit.`, {
          cause: err,
        });
      }
      process.stderr.write(`Warning: creating a clean worktree from HEAD. ${warning}\n`);
      continue;
    }
    // An explicit commit is already a deliberate snapshot, not an implicit HEAD.
    process.stderr.write(`Warning: --base-ref pins the committed snapshot. ${warning}\n`);
  }
  return sourceDirty;
}

function resolveWorktreeSubdirWorkDir(
  worktreeDir: string,
  relSubdir: string,
  writeScope: string[],
): string | undefined {
  const candidateWorkDir = path.join(worktreeDir, relSubdir);
  let subStat: fs.Stats;
  try {
    subStat = fs.statSync(candidateWorkDir);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    throw new Error(
      `Cannot create git worktree for subdirectory "${relSubdir}": ` +
        (code === 'ENOENT'
          ? `directory does not exist in created worktree "${worktreeDir}" (commit "${relSubdir}" or pass a --base-ref containing it).`
          : `cannot access "${candidateWorkDir}" (${code ?? errorMessage(err)}).`),
      { cause: err },
    );
  }
  if (!subStat.isDirectory()) {
    throw new Error(
      `Cannot create git worktree for subdirectory "${relSubdir}": "${candidateWorkDir}" is not a directory in the created worktree.`,
    );
  }
  const realWtRoot = fs.realpathSync(worktreeDir);
  const realCandidate = fs.realpathSync(candidateWorkDir);
  if (!isPathWithinOrEqual(realCandidate, realWtRoot)) {
    throw new Error(
      `Cannot create git worktree for subdirectory "${relSubdir}": resolved path "${realCandidate}" escapes worktree root "${realWtRoot}".`,
    );
  }
  try {
    assertWorkDirWithinWriteScope(worktreeDir, candidateWorkDir, writeScope);
    return candidateWorkDir;
  } catch (err) {
    if (!(err instanceof WriteScopeViolationError)) throw err;
    // Cross-package explicit writeScope (e.g. `packages/shared/**` delegated from `apps/web`)
    // does not intersect the subdirectory itself; anchor effectiveWorkDir at the worktree root
    // after confirming the scope is valid there.
    assertWorkDirWithinWriteScope(worktreeDir, worktreeDir, writeScope);
    return undefined;
  }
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

  let { writeScope, hasExplicitScope } = resolveProvisionWriteScope(input);
  if (input.baseRef !== undefined) {
    validateCommitOidArg(input.baseRef, '--base-ref');
  }
  const resolvedSourceDir = path.resolve(input.sourceDir);
  const sourceRepo = await resolveGitRepoRoot(resolvedSourceDir);
  if (!sourceRepo) {
    throw new Error(
      `Cannot create git worktree: "${input.sourceDir}" is not inside a git repository. Pass --work-dir <absolute repository path> with --worktree.`,
    );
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
  if (
    relSubdir &&
    (path.isAbsolute(relSubdir) || relSubdir === '..' || relSubdir.startsWith(`..${path.sep}`))
  ) {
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
  const sourceDirty = await inspectDirtySourceRepos(sourceRepo, baseRepo, input.baseRef);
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
    const effectiveWorkDir = relSubdir
      ? resolveWorktreeSubdirWorkDir(handle.worktreeDir, relSubdir, writeScope)
      : undefined;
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
  const actor = await withKernelClient(
    ctxEnv,
    (client) => client.request<ActorRecord | null>({ op: 'actor.get', actorId: worktree.actorId }),
    { at: Date.now() + 2_000, error: new Error('Timed out checking worktree binding') },
  ).catch(() => null);
  const binding = actor?.workspace;
  return (
    actor?.id === worktree.actorId &&
    binding?.kind === 'worktree' &&
    binding.root === worktree.worktreePath &&
    binding.branch === worktree.branch
  );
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
        const hint = entry.offlineInstallHint
          ? ` (try ${entry.offlineInstallHint} in the package directory)`
          : '';
        process.stderr.write(`note: worktree ${JSON.stringify(entry.path)} ${entry.strategy}${hint}\n`);
      }
    }
    return await fn(
      worktree ? (worktree.workDir ?? worktree.worktreePath) : baseWorkDir,
      worktree,
      trackUpsert,
    );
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

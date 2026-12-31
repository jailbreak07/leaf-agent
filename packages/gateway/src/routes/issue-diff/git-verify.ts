import fs from 'node:fs';
import path from 'node:path';
import { isForbiddenUploadRootPath, isManagedWorktreePath, isPathWithinOrEqual, isSensitiveFilePath, parseActorWorkspaceBindingJson, stripWindowsLongPathPrefix } from '../../../../platform/src/index.ts';
import { runSafeGit, FULL_GIT_SHA_RE, SAFE_BRANCH_NAME_RE, VERIFY_WORKTREE_CACHE_TTL_MS, MAX_VERIFY_WORKTREE_CACHE_ENTRIES, verifyWorktreeCache, setLruEntry, branchRefFilePath, statFileSignatureSync, readTinyGitRefSync, type CandidateActorWorktreeRow, type VerifiedWorktreeTarget } from './git-core.ts';
import { resolveCheckoutGitDirsSync, resolveEnclosingGitRepoTopLevelSync, collectAuthorizedEnclosingRepoRoots, isControlledGitRepo, safeRealpath } from './git-repo.ts';
import { parseWorktreeListPorcelain, resolveTargetBranch, resolveLatestArchiveRefForActor } from './git-merge.ts';

async function verifyRetainedBranchTarget(
  actorId: string,
  rawRepoInput: string,
  branchInput: string,
  controlledRoots: readonly string[],
  cacheKey: string,
  bypassCache: boolean,
  opts: { worktreeName?: string | null; archiveOnlyWhenBranchMissing?: boolean } = {},
): Promise<VerifiedWorktreeTarget | null> {
  const worktreeName = opts.worktreeName;
  const archiveOnlyWhenBranchMissing = opts.archiveOnlyWhenBranchMissing === true;
  const rawRepo = rawRepoInput.trim();
  const branch = branchInput.trim();
  if (!rawRepo || !branch) return null;
  if (!path.isAbsolute(rawRepo)) return null;
  if (!SAFE_BRANCH_NAME_RE.test(branch)) return null;
  if (isForbiddenUploadRootPath(rawRepo) || isSensitiveFilePath(rawRepo).blocked) return null;

  const enclosingRepoRoots = collectAuthorizedEnclosingRepoRoots(controlledRoots);
  const repoReal = safeRealpath(rawRepo);
  if (!repoReal) return null;
  if (!isControlledGitRepo(repoReal, controlledRoots, enclosingRepoRoots)) return null;

  let repoStat: fs.Stats;
  try {
    repoStat = fs.lstatSync(repoReal);
  } catch {
    return null;
  }

  if (!bypassCache) {
    const cached = verifyWorktreeCache.get(cacheKey);
    if (
      cached &&
      cached.wtGitDir === null &&
      cached.repoDev === repoStat.dev &&
      cached.repoIno === repoStat.ino &&
      cached.repoHeadVal === readTinyGitRefSync(path.join(cached.repoGitDir, 'HEAD')) &&
      cached.branchRefVal === readTinyGitRefSync(branchRefFilePath(cached.result.repoCommonDir, cached.result.branch)) &&
      cached.targetRefVal === readTinyGitRefSync(branchRefFilePath(cached.result.repoCommonDir, cached.result.target)) &&
      cached.refsHeadsSig === statFileSignatureSync(path.join(cached.result.repoCommonDir, 'refs', 'heads')) &&
      cached.packedRefsSig === statFileSignatureSync(path.join(cached.result.repoCommonDir, 'packed-refs')) &&
      cached.repoLogsHeadSig === statFileSignatureSync(path.join(cached.repoGitDir, 'logs', 'HEAD')) &&
      cached.archiveRefVal ===
        (cached.archiveRef
          ? readTinyGitRefSync(path.join(cached.result.repoCommonDir, ...cached.archiveRef.split('/')))
          : '') &&
      cached.archiveDirSig === statFileSignatureSync(path.join(cached.result.repoCommonDir, 'refs', 'leaf', 'archive'))
    ) {
      verifyWorktreeCache.delete(cacheKey);
      verifyWorktreeCache.set(cacheKey, cached);
      return cached.result;
    }
  }

  const repoLocRes = await runSafeGit(repoReal, [
    'rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir',
  ]);
  if (!repoLocRes.ok) return null;
  const [repoTopRaw, repoCommonRaw] = repoLocRes.stdout.toString('utf8').trim().split(/\r?\n/);
  if (!repoTopRaw || !repoCommonRaw) return null;
  const repoTopLevel = safeRealpath(repoTopRaw);
  const repoCommonDir = safeRealpath(repoCommonRaw);
  if (!repoTopLevel || !repoCommonDir) return null;
  if (!isControlledGitRepo(repoTopLevel, controlledRoots, enclosingRepoRoots)) return null;

  const [branchFmtRes, branchShaRes, targetInfo] = await Promise.all([
    runSafeGit(repoTopLevel, ['check-ref-format', '--branch', branch]),
    runSafeGit(repoTopLevel, ['rev-parse', '--verify', '--end-of-options', `refs/heads/${branch}^{commit}`]),
    resolveTargetBranch(repoTopLevel),
  ]);
  if (!branchFmtRes.ok || !targetInfo) return null;
  if (branch === targetInfo.target) return null;

  let head = branchShaRes.ok ? branchShaRes.stdout.toString('utf8').trim() : '';
  let archiveRef: string | null = null;
  if (archiveOnlyWhenBranchMissing) {
    // Only fall back to archive refs once both the worktree directory and
    // refs/heads/<branch> have been cleaned up.
    if (FULL_GIT_SHA_RE.test(head)) return null;
    const archiveMatch = await resolveLatestArchiveRefForActor(repoTopLevel, actorId, worktreeName);
    if (!archiveMatch) return null;
    head = archiveMatch.head;
    archiveRef = archiveMatch.ref;
  } else if (!FULL_GIT_SHA_RE.test(head)) {
    const archiveMatch = await resolveLatestArchiveRefForActor(repoTopLevel, actorId, worktreeName);
    if (!archiveMatch) return null;
    head = archiveMatch.head;
    archiveRef = archiveMatch.ref;
  }

  const mergeBaseRes = await runSafeGit(repoTopLevel, ['merge-base', targetInfo.targetHead, head]);
  if (!mergeBaseRes.ok) return null;
  const base = mergeBaseRes.stdout.toString('utf8').trim();
  if (!FULL_GIT_SHA_RE.test(base)) return null;

  // Hide retained branch once it has no unmerged commits (empty or already merged into target).
  const countRes = await runSafeGit(repoTopLevel, [
    'rev-list', '--count', '--end-of-options', `${base}..${head}`, '--',
  ]);
  const commits = countRes.ok
    ? Math.max(0, Number.parseInt(countRes.stdout.toString('utf8').trim(), 10) || 0)
    : 0;
  if (commits <= 0) return null;

  const verified: VerifiedWorktreeTarget = {
    actorId,
    rawRepo,
    rawWorktree: null,
    repoTopLevel,
    repoCommonDir,
    worktreeReal: null,
    branch,
    target: targetInfo.target,
    targetHead: targetInfo.targetHead,
    targetCheckedOut: targetInfo.targetCheckedOut,
    head,
    base,
    worktreeRemoved: true,
  };
  const repoGitDir = resolveCheckoutGitDirsSync(repoTopLevel)?.gitDir ?? repoCommonDir;
  setLruEntry(
    verifyWorktreeCache,
    cacheKey,
    {
      expiresAt: Date.now() + VERIFY_WORKTREE_CACHE_TTL_MS,
      repoDev: repoStat.dev,
      repoIno: repoStat.ino,
      repoGitDir,
      wtDev: null,
      wtIno: null,
      wtGitDir: null,
      repoHeadVal: readTinyGitRefSync(path.join(repoGitDir, 'HEAD')),
      wtHeadVal: '',
      branchRefVal: readTinyGitRefSync(branchRefFilePath(repoCommonDir, branch)),
      targetRefVal: readTinyGitRefSync(branchRefFilePath(repoCommonDir, targetInfo.target)),
      refsHeadsSig: statFileSignatureSync(path.join(repoCommonDir, 'refs', 'heads')),
      packedRefsSig: statFileSignatureSync(path.join(repoCommonDir, 'packed-refs')),
      wtIndexSig: '',
      archiveRef,
      archiveRefVal: archiveRef
        ? readTinyGitRefSync(path.join(repoCommonDir, ...archiveRef.split('/')))
        : '',
      archiveDirSig: statFileSignatureSync(path.join(repoCommonDir, 'refs', 'leaf', 'archive')),
      repoLogsHeadSig: statFileSignatureSync(path.join(repoGitDir, 'logs', 'HEAD')),
      wtLogsHeadSig: '',
      result: verified,
    },
    MAX_VERIFY_WORKTREE_CACHE_ENTRIES,
  );
  return verified;
}

export async function verifyActorWorktree(
  actor: CandidateActorWorktreeRow,
  controlledRoots: readonly string[],
  env: NodeJS.ProcessEnv,
  opts: { bypassCache?: boolean } = {},
): Promise<VerifiedWorktreeTarget | null> {
  if (controlledRoots.length === 0) return null;
  const binding = parseActorWorkspaceBindingJson(actor.workspace_json);
  if (!binding) return null;
  const bypassCache = opts.bypassCache === true;
  const rootsKey = controlledRoots.join('\0');
  if (binding.kind !== 'worktree') {
    if (!binding.retainedBranch) return null;
    const retainedKey = `ret\0${actor.id}\0${binding.retainedBranch.repo.trim()}\0${binding.retainedBranch.branch.trim()}\0${rootsKey}`;
    return verifyRetainedBranchTarget(
      actor.id,
      binding.retainedBranch.repo,
      binding.retainedBranch.branch,
      controlledRoots,
      retainedKey,
      bypassCache,
    );
  }

  const rawRepo = binding.repo.trim();
  const rawWorktree = binding.root.trim();
  const branch = binding.branch.trim();
  if (!rawRepo || !rawWorktree || !branch) return null;
  if (!path.isAbsolute(rawRepo) || !path.isAbsolute(rawWorktree)) return null;
  if (!SAFE_BRANCH_NAME_RE.test(branch)) return null;
  if (isForbiddenUploadRootPath(rawRepo) || isSensitiveFilePath(rawRepo).blocked) return null;
  if (!isManagedWorktreePath(rawWorktree, env)) return null;

  let wtStat: fs.Stats;
  try {
    wtStat = fs.lstatSync(rawWorktree);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      const archiveKey = `arch\0${actor.id}\0${rawRepo}\0${branch}\0${rootsKey}`;
      return verifyRetainedBranchTarget(
        actor.id,
        rawRepo,
        branch,
        controlledRoots,
        archiveKey,
        bypassCache,
        {
          worktreeName: path.basename(rawWorktree),
          archiveOnlyWhenBranchMissing: true,
        },
      );
    }
    return null;
  }
  if (!wtStat.isDirectory() || wtStat.isSymbolicLink()) return null;

  const enclosingRepoRoots = collectAuthorizedEnclosingRepoRoots(controlledRoots);
  const repoReal = safeRealpath(rawRepo);
  const worktreeReal = safeRealpath(rawWorktree);
  if (!repoReal || !worktreeReal || repoReal === worktreeReal) return null;
  if (!isControlledGitRepo(repoReal, controlledRoots, enclosingRepoRoots)) return null;

  let repoStat: fs.Stats;
  try {
    repoStat = fs.lstatSync(repoReal);
  } catch {
    return null;
  }

  const cacheKey = `wt\0${actor.id}\0${rawWorktree}\0${rawRepo}\0${branch}\0${rootsKey}`;
  if (!bypassCache) {
    const cached = verifyWorktreeCache.get(cacheKey);
    if (
      cached &&
      cached.wtGitDir !== null &&
      cached.repoDev === repoStat.dev &&
      cached.repoIno === repoStat.ino &&
      cached.wtDev === wtStat.dev &&
      cached.wtIno === wtStat.ino &&
      cached.result.worktreeReal === worktreeReal &&
      cached.repoHeadVal === readTinyGitRefSync(path.join(cached.repoGitDir, 'HEAD')) &&
      cached.wtHeadVal === readTinyGitRefSync(path.join(cached.wtGitDir, 'HEAD')) &&
      cached.branchRefVal === readTinyGitRefSync(branchRefFilePath(cached.result.repoCommonDir, cached.result.branch)) &&
      cached.targetRefVal === readTinyGitRefSync(branchRefFilePath(cached.result.repoCommonDir, cached.result.target)) &&
      cached.refsHeadsSig === statFileSignatureSync(path.join(cached.result.repoCommonDir, 'refs', 'heads')) &&
      cached.packedRefsSig === statFileSignatureSync(path.join(cached.result.repoCommonDir, 'packed-refs')) &&
      cached.repoLogsHeadSig === statFileSignatureSync(path.join(cached.repoGitDir, 'logs', 'HEAD')) &&
      cached.wtLogsHeadSig === statFileSignatureSync(path.join(cached.wtGitDir, 'logs', 'HEAD')) &&
      cached.wtIndexSig === statFileSignatureSync(path.join(cached.wtGitDir, 'index'))
    ) {
      verifyWorktreeCache.delete(cacheKey);
      verifyWorktreeCache.set(cacheKey, cached);
      return cached.result;
    }
  }

  const repoLocRes = await runSafeGit(repoReal, [
    'rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir',
  ]);
  if (!repoLocRes.ok) return null;
  const [repoTopRaw, repoCommonRaw] = repoLocRes.stdout.toString('utf8').trim().split(/\r?\n/);
  if (!repoTopRaw || !repoCommonRaw) return null;
  const repoTopLevel = safeRealpath(repoTopRaw);
  const repoCommonDir = safeRealpath(repoCommonRaw);
  if (!repoTopLevel || !repoCommonDir) return null;
  if (worktreeReal === repoTopLevel) return null;
  if (!isControlledGitRepo(repoTopLevel, controlledRoots, enclosingRepoRoots)) return null;

  const [wtLocRes, wtListRes, branchFmtRes] = await Promise.all([
    runSafeGit(worktreeReal, ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir', '--git-dir']),
    runSafeGit(repoTopLevel, ['worktree', 'list', '--porcelain']),
    runSafeGit(repoTopLevel, ['check-ref-format', '--branch', branch]),
  ]);
  if (!wtLocRes.ok || !wtListRes.ok || !branchFmtRes.ok) {
    return null;
  }

  const [wtTopRaw, wtCommonRaw, wtGitDirRaw] = wtLocRes.stdout.toString('utf8').trim().split(/\r?\n/);
  if (!wtTopRaw || !wtCommonRaw || !wtGitDirRaw) return null;
  const wtTopReal = safeRealpath(wtTopRaw);
  const wtCommonReal = safeRealpath(wtCommonRaw);
  const wtGitDirReal = safeRealpath(wtGitDirRaw);
  if (!wtTopReal || !wtCommonReal || !wtGitDirReal) return null;
  if (wtTopReal !== worktreeReal) return null;
  if (wtCommonReal !== repoCommonDir) return null;
  // Linked worktrees always have git-dir distinct from git-common-dir (never the main checkout).
  if (wtGitDirReal === repoCommonDir) return null;

  const registeredWorktrees = parseWorktreeListPorcelain(wtListRes.stdout.toString('utf8'));
  if (registeredWorktrees.indexOf(worktreeReal) <= 0) return null;

  const [branchShaRes, wtSymRes, targetInfo] = await Promise.all([
    runSafeGit(repoTopLevel, ['rev-parse', '--verify', '--end-of-options', `refs/heads/${branch}^{commit}`]),
    runSafeGit(worktreeReal, ['symbolic-ref', '--quiet', 'HEAD']),
    resolveTargetBranch(repoTopLevel),
  ]);
  if (!branchShaRes.ok || !targetInfo) return null;
  const head = branchShaRes.stdout.toString('utf8').trim();
  if (!FULL_GIT_SHA_RE.test(head)) return null;
  if (branch === targetInfo.target) return null;

  if (wtSymRes.ok) {
    if (wtSymRes.stdout.toString('utf8').trim() !== `refs/heads/${branch}`) return null;
  } else {
    const wtHeadRes = await runSafeGit(worktreeReal, [
      'rev-parse', '--verify', '--end-of-options', 'HEAD^{commit}',
    ]);
    if (!wtHeadRes.ok || wtHeadRes.stdout.toString('utf8').trim() !== head) return null;
  }

  const mergeBaseRes = await runSafeGit(repoTopLevel, ['merge-base', targetInfo.targetHead, head]);
  if (!mergeBaseRes.ok) return null;
  const base = mergeBaseRes.stdout.toString('utf8').trim();
  if (!FULL_GIT_SHA_RE.test(base)) return null;

  const verified: VerifiedWorktreeTarget = {
    actorId: actor.id,
    rawRepo,
    rawWorktree,
    repoTopLevel,
    repoCommonDir,
    worktreeReal,
    branch,
    target: targetInfo.target,
    targetHead: targetInfo.targetHead,
    targetCheckedOut: targetInfo.targetCheckedOut,
    head,
    base,
    worktreeRemoved: false,
  };
  const repoGitDir = resolveCheckoutGitDirsSync(repoTopLevel)?.gitDir ?? repoCommonDir;
  setLruEntry(
    verifyWorktreeCache,
    cacheKey,
    {
      expiresAt: Date.now() + VERIFY_WORKTREE_CACHE_TTL_MS,
      repoDev: repoStat.dev,
      repoIno: repoStat.ino,
      repoGitDir,
      wtDev: wtStat.dev,
      wtIno: wtStat.ino,
      wtGitDir: wtGitDirReal,
      repoHeadVal: readTinyGitRefSync(path.join(repoGitDir, 'HEAD')),
      wtHeadVal: readTinyGitRefSync(path.join(wtGitDirReal, 'HEAD')),
      branchRefVal: readTinyGitRefSync(branchRefFilePath(repoCommonDir, branch)),
      targetRefVal: readTinyGitRefSync(branchRefFilePath(repoCommonDir, targetInfo.target)),
      refsHeadsSig: statFileSignatureSync(path.join(repoCommonDir, 'refs', 'heads')),
      packedRefsSig: statFileSignatureSync(path.join(repoCommonDir, 'packed-refs')),
      wtIndexSig: statFileSignatureSync(path.join(wtGitDirReal, 'index')),
      archiveRef: null,
      archiveRefVal: '',
      archiveDirSig: '',
      repoLogsHeadSig: statFileSignatureSync(path.join(repoGitDir, 'logs', 'HEAD')),
      wtLogsHeadSig: statFileSignatureSync(path.join(wtGitDirReal, 'logs', 'HEAD')),
      result: verified,
    },
    MAX_VERIFY_WORKTREE_CACHE_ENTRIES,
  );
  return verified;
}

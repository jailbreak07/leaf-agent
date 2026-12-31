import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isForbiddenUploadRootPath, isManagedWorktreePath, isPathWithinOrEqual, isSensitiveFilePath, parseActorWorkspaceBindingJson, redactSecrets, stripWindowsLongPathPrefix, type SafeGitRunResult } from '../../../../platform/src/index.ts';
import { runHardenedGit } from '../../../../platform/src/index.ts';
import { runSafeGit, FULL_GIT_SHA_RE, MAX_MERGE_CONFLICT_CACHE_ENTRIES, mergeConflictCache, setLruEntry, type SquashLanding, type VerifiedWorktreeTarget } from './git-core.ts';

// A squash has no ancestry edge to the worker tip. Verify the exact one-parent
// commit and its result tree, which can include independent target edits.
export async function matchesSquashCommit(repo: string, landing: SquashLanding): Promise<boolean> {
  const result = await runSafeGit(repo, [
    '--no-replace-objects', 'show', '--no-patch', '--no-notes', '--no-show-signature',
    '--format=%T %P', '--end-of-options', landing.head, '--',
  ]);
  return result.ok && result.stdout.toString().trim() === `${landing.squashTree} ${landing.base}`;
}

// A temporary bare repository exposes the reviewed objects without importing
// checkout-local hooks, remote configuration, or credential/SSH commands.
export async function withReviewObjects<T>(
  repoCommonDir: string, head: string, run: (scratch: string) => Promise<T>,
): Promise<T> {
  if (/[\r\n]/.test(repoCommonDir) || !FULL_GIT_SHA_RE.test(head)) throw new Error('Invalid review repository');
  const scratch = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'leaf-diff-'));
  try {
    const format = head.length === 64 ? 'sha256' : 'sha1';
    const init = await runSafeGit(scratch, [
      'init', '--bare', '--template=', `--object-format=${format}`, '.',
    ], { timeoutMs: 1_000 });
    if (!init.ok) throw new Error('Cannot initialize review repository');
    const objectsDir = path.join(repoCommonDir, 'objects');
    const normalizedObjectsDir =
      process.platform === 'win32'
        ? stripWindowsLongPathPrefix(objectsDir).replace(/\\/g, '/')
        : objectsDir;
    await fs.promises.writeFile(
      path.join(scratch, 'objects', 'info', 'alternates'),
      normalizedObjectsDir + '\n',
      'utf8',
    );
    return await run(scratch);
  } finally {
    await fs.promises.rm(scratch, { recursive: true, force: true }).catch(() => {});
  }
}

async function checkMergeConflictInBareFallback(
  repoCommonDir: string,
  targetHead: string,
  head: string,
): Promise<'clean' | 'conflicted' | 'unknown'> {
  return withReviewObjects<'clean' | 'conflicted' | 'unknown'>(repoCommonDir, head, async scratch => {
    const result = await runSafeGit(scratch, [
      'merge-tree', '--write-tree', '--no-messages', '--name-only', targetHead, head,
    ], { timeoutMs: 2_000 });
    if (result.timedOut || result.truncatedBytes) return 'unknown';
    const tree = result.stdout.toString('utf8').split('\n', 1)[0];
    if (!FULL_GIT_SHA_RE.test(tree)) return 'unknown';
    if (result.exitCode === 0) return 'clean';
    if (result.exitCode === 1) return 'conflicted';
    return 'unknown';
  }).catch(() => 'unknown' as const);
}

// Run `git merge-tree --write-tree` directly in the repository without touching the working tree
// or index (avoiding disposable `/tmp/leaf-diff-*` bare repo churn), relying on hardened-git's
// cached neutralization of `filter.*`, `diff.*`, and `merge.<driver>.driver`, and caching
// immutable `(repoCommonDir, targetHead, head)` verdicts. Falls back to an isolated bare repo
// only when direct execution fails (e.g. read-only ODB or un-neutralizable driver name).
export async function checkMergeConflict(
  { repoTopLevel, repoCommonDir, base, targetHead, head }: VerifiedWorktreeTarget,
): Promise<'clean' | 'conflicted' | 'unknown'> {
  if (!FULL_GIT_SHA_RE.test(targetHead) || !FULL_GIT_SHA_RE.test(head)) return 'unknown';
  if (base && (base === targetHead || base === head)) return 'clean';

  const cacheKey = `${repoCommonDir}\0${targetHead}\0${head}`;
  const cached = mergeConflictCache.get(cacheKey);
  if (cached) {
    mergeConflictCache.delete(cacheKey);
    mergeConflictCache.set(cacheKey, cached);
    return cached;
  }

  let verdict: 'clean' | 'conflicted' | 'unknown' = 'unknown';
  try {
    if (repoTopLevel && !/[\r\n]/.test(repoCommonDir)) {
      const result = await runSafeGit(
        repoTopLevel,
        ['merge-tree', '--write-tree', '--no-messages', '--name-only', targetHead, head],
        { timeoutMs: 2_000, neutralizeDrivers: true },
      );
      if (!result.timedOut && !result.truncatedBytes) {
        const tree = result.stdout.toString('utf8').split('\n', 1)[0];
        if (FULL_GIT_SHA_RE.test(tree)) {
          if (result.exitCode === 0) verdict = 'clean';
          else if (result.exitCode === 1) verdict = 'conflicted';
        }
      }
    }
    if (verdict === 'unknown') {
      verdict = await checkMergeConflictInBareFallback(repoCommonDir, targetHead, head);
    }
  } catch {
    verdict = 'unknown';
  }

  if (verdict === 'clean' || verdict === 'conflicted') {
    setLruEntry(mergeConflictCache, cacheKey, verdict, MAX_MERGE_CONFLICT_CACHE_ENTRIES);
  }
  return verdict;
}

export function safeRealpath(p: string): string | null {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
}

function isMainGitDirSync(dotGitPath: string): boolean {
  try {
    const st = fs.lstatSync(dotGitPath);
    if (!st.isDirectory() || st.isSymbolicLink()) return false;
    if (fs.existsSync(path.join(dotGitPath, 'commondir'))) return false;
    const headStat = fs.lstatSync(path.join(dotGitPath, 'HEAD'));
    if (!headStat.isFile() || headStat.isSymbolicLink()) return false;
    const objectsStat = fs.lstatSync(path.join(dotGitPath, 'objects'));
    return objectsStat.isDirectory() && !objectsStat.isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * Resolves the verified `(gitDir, commonDir)` pair for a Git checkout top-level
 * directory — supporting standard main checkouts (`.git` directory) as well as
 * linked worktrees whose common directory is either a standard `.git` dir or a
 * bare repository (e.g. `bare.git/worktrees/<name>`). Fails closed on symlinks,
 * submodules (`modules/<name>`), missing/mismatched backpointers, or forbidden roots.
 */
export function resolveCheckoutGitDirsSync(
  checkoutDir: string,
): { gitDir: string; commonDir: string } | null {
  if (!checkoutDir || !path.isAbsolute(checkoutDir)) return null;
  const checkoutReal = safeRealpath(checkoutDir);
  if (!checkoutReal) return null;
  if (isForbiddenUploadRootPath(checkoutReal) || isSensitiveFilePath(checkoutReal).blocked) return null;

  const dotGitPath = path.join(checkoutReal, '.git');
  let dotGitStat: fs.Stats;
  try {
    dotGitStat = fs.lstatSync(dotGitPath);
  } catch {
    return null;
  }
  if (dotGitStat.isSymbolicLink()) return null;

  if (dotGitStat.isDirectory()) {
    const dotGitReal = safeRealpath(dotGitPath);
    if (!dotGitReal || !isMainGitDirSync(dotGitReal)) return null;
    return { gitDir: dotGitReal, commonDir: dotGitReal };
  }

  if (!dotGitStat.isFile() || dotGitStat.size > 4096) return null;
  try {
    const raw = fs.readFileSync(dotGitPath, 'utf8').trim();
    if (!raw.startsWith('gitdir:')) return null;
    const gitDirTarget = raw.slice('gitdir:'.length).trim();
    if (!gitDirTarget || /[\x00-\x1f\x7f]/.test(gitDirTarget)) return null;
    const gitDirReal = safeRealpath(path.resolve(checkoutReal, gitDirTarget));
    if (!gitDirReal) return null;
    const worktreesDir = path.dirname(gitDirReal);
    if (path.basename(worktreesDir) !== 'worktrees') return null;

    const commonPointerPath = path.join(gitDirReal, 'commondir');
    const commonPointerStat = fs.lstatSync(commonPointerPath);
    if (!commonPointerStat.isFile() || commonPointerStat.isSymbolicLink() || commonPointerStat.size > 4096) {
      return null;
    }
    const commonPointerRaw = fs.readFileSync(commonPointerPath, 'utf8').trim();
    if (!commonPointerRaw || /[\x00-\x1f\x7f]/.test(commonPointerRaw)) return null;
    const commonDir = safeRealpath(path.resolve(gitDirReal, commonPointerRaw));
    const expectedCommonDir = safeRealpath(path.dirname(worktreesDir));
    if (!commonDir || !expectedCommonDir || commonDir !== expectedCommonDir) return null;
    if (!isMainGitDirSync(commonDir)) return null;
    if (isForbiddenUploadRootPath(commonDir)) return null;
    if (path.basename(commonDir) === '.git') {
      const mainParent = safeRealpath(path.dirname(commonDir));
      if (!mainParent || isForbiddenUploadRootPath(mainParent)) return null;
    }
    if (commonDir === checkoutReal || isPathWithinOrEqual(commonDir, checkoutReal)) return null;

    const backpointerPath = path.join(gitDirReal, 'gitdir');
    const backStat = fs.lstatSync(backpointerPath);
    if (!backStat.isFile() || backStat.isSymbolicLink() || backStat.size > 4096) return null;
    const backRaw = fs.readFileSync(backpointerPath, 'utf8').trim();
    const backReal = safeRealpath(path.resolve(gitDirReal, backRaw));
    const dotGitReal = safeRealpath(dotGitPath);
    if (!backReal || !dotGitReal || backReal !== dotGitReal) return null;

    return { gitDir: gitDirReal, commonDir };
  } catch {
    return null;
  }
}

/**
 * Resolves the immediate enclosing Git checkout top-level for `dirPath` (supporting standard
 * repositories, monorepo subdirectories like `/repo/apps/web` -> `/repo`, linked worktrees,
 * and linked worktrees belonging to bare repositories). Stops fail-closed at forbidden/home/tmp
 * roots, symlinked `.git` entries, and submodule `.git` files so parent or unrelated repositories
 * are never implicitly authorized.
 */
export function resolveEnclosingGitRepoTopLevelSync(dirPath: string): string | null {
  if (!dirPath || !path.isAbsolute(dirPath)) return null;
  const startReal = safeRealpath(dirPath);
  if (!startReal) return null;
  const homeReal = safeRealpath(os.homedir());
  const tmpReal = safeRealpath(os.tmpdir());

  let cur = startReal;
  const seen = new Set<string>();
  while (!seen.has(cur)) {
    seen.add(cur);
    if (cur !== startReal && (cur === homeReal || cur === tmpReal)) return null;
    if (isForbiddenUploadRootPath(cur)) return null;

    const dotGitPath = path.join(cur, '.git');
    let st: fs.Stats | null = null;
    try {
      st = fs.lstatSync(dotGitPath);
    } catch {
      st = null;
    }
    if (st) {
      if (st.isSymbolicLink()) return null;
      return resolveCheckoutGitDirsSync(cur) ? cur : null;
    }

    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

export function collectAuthorizedEnclosingRepoRoots(controlledRoots: readonly string[]): Set<string> {
  const roots = new Set<string>();
  for (const root of controlledRoots) {
    const enclosing = resolveEnclosingGitRepoTopLevelSync(root);
    if (enclosing) roots.add(enclosing);
  }
  return roots;
}

export function isPathWithinAnyRoot(targetReal: string, roots: readonly string[]): boolean {
  for (const root of roots) {
    if (isPathWithinOrEqual(targetReal, root)) return true;
    const rootReal = safeRealpath(root);
    if (rootReal && rootReal !== root && isPathWithinOrEqual(targetReal, rootReal)) return true;
  }
  return false;
}

/**
 * Checks whether a canonicalized Git repository path is authorized by `controlledRoots`:
 * - Standard: `repoPath` is equal to or inside a controlled root.
 * - Monorepo subdir: `repoPath` is the exact immediate enclosing main Git repository root of a
 *   controlled subdirectory root (never widening to parent directories or sibling/nested repos).
 */
export function isControlledGitRepo(
  repoPath: string,
  controlledRoots: readonly string[],
  enclosingRepoRoots?: ReadonlySet<string>,
): boolean {
  const repoReal = safeRealpath(repoPath) ?? repoPath;
  if (isPathWithinAnyRoot(repoReal, controlledRoots)) return true;
  const enclosing = enclosingRepoRoots ?? collectAuthorizedEnclosingRepoRoots(controlledRoots);
  return enclosing.has(repoReal);
}

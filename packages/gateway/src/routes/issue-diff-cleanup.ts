import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  buildSafeGitEnv, HARDENED_GIT_PREFIX_ARGS, isPathWithinOrEqual, removeDirViaAtomicTrash, resolveTrustedGitBinary,
} from '../../../platform/src/index.ts';
import { matchesSquashCommit, resolveCheckoutGitDirsSync, REVIEW_STATUS_ARGS, runSafeGit, safeRealpath, type SquashLanding, type VerifiedWorktreeTarget } from './issue-diff-git.ts';

const REMOVE_TIMEOUT_MS = 60_000;
const SUBMODULE_CHECK_TIMEOUT_MS = 10_000;
const MAX_RETRIES = 4;
const FULL_GIT_OID_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;
const MAX_GIT_POINTER_BYTES = 4096;
const MAX_ALTERNATES_BYTES = 8192;

export type RemoveWorktreeOutcome =
  | { ok: true }
  | { ok: false; intact: boolean };

async function statNoFollow(filePath: string): Promise<fs.Stats | null> {
  try {
    return await fs.promises.lstat(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw err;
  }
}

function isWithinAnyForbiddenRoot(candidate: string, forbiddenRoots: readonly string[]): boolean {
  return forbiddenRoots.some((root) => isPathWithinOrEqual(candidate, root));
}

async function resolveGitFileTarget(dir: string): Promise<string | null> {
  const dotGit = path.join(dir, '.git');
  const st = await statNoFollow(dotGit);
  if (!st || !st.isFile() || st.isSymbolicLink() || st.size > MAX_GIT_POINTER_BYTES) return null;
  const raw = (await fs.promises.readFile(dotGit, 'utf8')).replace(/\r?\n$/, '');
  if (!raw.startsWith('gitdir: ')) return null;
  const target = raw.slice('gitdir: '.length);
  if (!target || target !== target.trim() || /[\x00-\x1f\x7f\uFFFD]/.test(target)) return null;
  return fs.promises.realpath(path.resolve(dir, target)).catch(() => null);
}

async function isValidExternalGitStore(candidate: string, forbiddenRoots: readonly string[]): Promise<string | null> {
  const real = await fs.promises.realpath(candidate).catch(() => null);
  if (!real || isWithinAnyForbiddenRoot(real, forbiddenRoots)) return null;
  const [headSt, objSt, commonSt] = await Promise.all([
    statNoFollow(path.join(real, 'HEAD')),
    statNoFollow(path.join(real, 'objects')),
    statNoFollow(path.join(real, 'commondir')),
  ]);
  if (commonSt || !headSt?.isFile() || headSt.isSymbolicLink() || !objSt?.isDirectory() || objSt.isSymbolicLink()) {
    return null;
  }
  const altFile = path.join(real, 'objects', 'info', 'alternates');
  const altSt = await statNoFollow(altFile);
  if (altSt) {
    if (!altSt.isFile() || altSt.isSymbolicLink() || altSt.size > MAX_ALTERNATES_BYTES) return null;
    const raw = await fs.promises.readFile(altFile, 'utf8');
    const objectsDir = path.join(real, 'objects');
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const resolved = path.resolve(objectsDir, trimmed);
      const altReal = await fs.promises.realpath(resolved).catch(() => resolved);
      if (isWithinAnyForbiddenRoot(altReal, forbiddenRoots)) return null;
    }
  }
  return real;
}

async function assertNoUninspectedModuleStores(dir: string, inspected: ReadonlySet<string>): Promise<boolean> {
  const entries = await fs.promises.readdir(dir, { withFileTypes: true }).catch(() => null);
  if (!entries) return false;
  for (const entry of entries) {
    const child = path.join(dir, entry.name);
    if (entry.isDirectory() && inspected.has(child)) continue;
    if (entry.isDirectory() && [...inspected].some((store) => store !== child && isPathWithinOrEqual(store, child))) {
      if (!await assertNoUninspectedModuleStores(child, inspected)) return false;
      continue;
    }
    return false;
  }
  return true;
}

async function runHardenedGitWithStdin(
  cwd: string,
  args: readonly string[],
  stdin: string,
  timeoutMs = SUBMODULE_CHECK_TIMEOUT_MS,
): Promise<{ ok: boolean; stdout: string }> {
  return new Promise((resolve) => {
    const child = execFile(
      resolveTrustedGitBinary(),
      [...HARDENED_GIT_PREFIX_ARGS, ...args],
      { cwd, env: buildSafeGitEnv(), timeout: timeoutMs, maxBuffer: 1024 * 1024, windowsHide: true },
      (err, stdout) => resolve({ ok: !err, stdout: typeof stdout === 'string' ? stdout : String(stdout ?? '') }),
    );
    child.stdin?.on('error', () => resolve({ ok: false, stdout: '' }));
    child.stdin?.end(stdin, 'utf8');
  });
}

async function collectExternalSubmoduleStores(
  childGit: string,
  modulesRoot: string,
  relPath: string,
  forbiddenRoots: readonly string[],
  parentRepoDir: string | undefined,
  parentModuleRoots: readonly string[],
): Promise<string[]> {
  const stores = new Set<string>();
  const addStore = async (candidate: string | null) => {
    if (!candidate) return;
    const valid = await isValidExternalGitStore(candidate, forbiddenRoots);
    if (valid) stores.add(valid);
  };

  const altFile = path.join(childGit, 'objects', 'info', 'alternates');
  const altSt = await statNoFollow(altFile);
  if (altSt && altSt.isFile() && !altSt.isSymbolicLink() && altSt.size <= MAX_ALTERNATES_BYTES) {
    const raw = await fs.promises.readFile(altFile, 'utf8').catch(() => '');
    const childObjectsDir = path.join(childGit, 'objects');
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const realObjects = await fs.promises.realpath(path.resolve(childObjectsDir, trimmed)).catch(() => null);
      if (realObjects && path.basename(realObjects) === 'objects') {
        await addStore(path.dirname(realObjects));
      }
    }
  }

  if (childGit !== modulesRoot && isPathWithinOrEqual(childGit, modulesRoot)) {
    const relModule = path.relative(modulesRoot, childGit);
    if (relModule && !path.isAbsolute(relModule) && relModule !== '..' && !relModule.startsWith(`..${path.sep}`)) {
      for (const parentModRoot of parentModuleRoots) {
        await addStore(path.join(parentModRoot, relModule));
      }
    }
  }

  if (parentRepoDir) {
    const parentChild = path.resolve(parentRepoDir, relPath);
    if (parentChild !== parentRepoDir && isPathWithinOrEqual(parentChild, parentRepoDir)) {
      const marker = await statNoFollow(path.join(parentChild, '.git'));
      if (marker && !marker.isSymbolicLink()) {
        if (marker.isDirectory()) {
          await addStore(path.join(parentChild, '.git'));
        } else if (marker.isFile()) {
          await addStore(await resolveGitFileTarget(parentChild));
        }
      }
    }
  }

  return [...stores];
}

async function resolvePreservedExternalTips(
  child: string,
  childGit: string,
  externalStores: readonly string[],
  runGit: typeof runSafeGit,
): Promise<string[]> {
  if (externalStores.length === 0) return [];
  const tipsRes = await runGit(
    child,
    ['--git-dir', childGit, '--work-tree', child, 'rev-list', '--no-walk=unsorted', 'HEAD', '--all', '--reflog', '--'],
    { neutralizeDrivers: true, timeoutMs: SUBMODULE_CHECK_TIMEOUT_MS },
  );
  if (!tipsRes.ok || tipsRes.truncatedBytes) return [];
  const tips = [...new Set(
    tipsRes.stdout
      .toString('utf8')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((oid) => FULL_GIT_OID_RE.test(oid)),
  )];
  if (tips.length === 0) return [];

  const preserved = new Set<string>();
  const remaining = new Set<string>(tips);
  for (const store of externalStores) {
    if (remaining.size === 0) break;
    const batchInput = [...remaining];
    const batch = await runHardenedGitWithStdin(
      store,
      ['--git-dir', store, 'cat-file', '--batch-check=%(objecttype)'],
      batchInput.join('\n') + '\n',
    );
    if (!batch.ok) continue;
    const lines = batch.stdout.split(/\r?\n/);
    for (let i = 0; i < batchInput.length; i += 1) {
      if (lines[i]?.trim() === 'commit') {
        const oid = batchInput[i]!;
        preserved.add(oid);
        remaining.delete(oid);
      }
    }
  }
  return [...preserved];
}

async function inspectSubmodulesSafe(
  root: string,
  gitDir: string,
  forbiddenRoots: readonly string[],
  parentRepoDir: string | undefined,
  parentModuleRoots: readonly string[],
  runGit: typeof runSafeGit,
): Promise<boolean> {
  const modules = path.join(gitDir, 'modules');
  const admin = await statNoFollow(modules);
  if (!admin && !await statNoFollow(path.join(root, '.gitmodules'))) return true;
  if (admin && (!admin.isDirectory() || admin.isSymbolicLink())) return false;

  const stageRes = await runGit(
    root,
    ['--git-dir', gitDir, '--work-tree', root, 'ls-files', '--stage', '--full-name', '-z'],
    { neutralizeDrivers: true, timeoutMs: SUBMODULE_CHECK_TIMEOUT_MS },
  );
  if (!stageRes.ok || stageRes.truncatedBytes) return false;

  const inspected = new Set<string>();
  let start = 0;
  const buf = stageRes.stdout;
  while (start < buf.length) {
    let end = buf.indexOf(0, start);
    if (end < 0) end = buf.length;
    const record = buf.subarray(start, end);
    start = end + 1;
    if (record.length === 0 || record.subarray(0, 7).toString('ascii') !== '160000 ') continue;
    const tab = record.indexOf(9);
    if (tab < 0) return false;
    const [, expected, stage] = record.subarray(0, tab).toString('ascii').split(' ');
    const rawRel = record.subarray(tab + 1);
    const rel = rawRel.toString('utf8');
    const child = path.resolve(root, rel);
    if (stage !== '0' || !expected || !FULL_GIT_OID_RE.test(expected) || !Buffer.from(rel).equals(rawRel) ||
        child === root || !isPathWithinOrEqual(child, root)) {
      return false;
    }

    const dir = await statNoFollow(child);
    if (!dir) continue;
    if (!dir.isDirectory() || dir.isSymbolicLink() || await fs.promises.realpath(child).catch(() => '') !== child) {
      return false;
    }

    const dotGit = path.join(child, '.git');
    const marker = await statNoFollow(dotGit);
    if (!marker) {
      const entries = await fs.promises.readdir(child).catch(() => null);
      if (!entries || entries.length > 0) return false;
      continue;
    }
    if (marker.isSymbolicLink()) return false;
    const childGit = marker.isDirectory() ? dotGit : await resolveGitFileTarget(child);
    if (!childGit) return false;
    if (childGit !== dotGit) {
      if (!admin || childGit === modules || !isPathWithinOrEqual(childGit, modules) || inspected.has(childGit)) {
        return false;
      }
      inspected.add(childGit);
    }
    const [commonSt, headSt, objSt] = await Promise.all([
      statNoFollow(path.join(childGit, 'commondir')),
      statNoFollow(path.join(childGit, 'HEAD')),
      statNoFollow(path.join(childGit, 'objects')),
    ]);
    if (commonSt || !headSt?.isFile() || headSt.isSymbolicLink() || !objSt?.isDirectory() || objSt.isSymbolicLink()) {
      return false;
    }

    const headRes = await runGit(
      child,
      ['--git-dir', childGit, '--work-tree', child, 'rev-parse', '--verify', 'HEAD^{commit}'],
      { neutralizeDrivers: true, timeoutMs: SUBMODULE_CHECK_TIMEOUT_MS },
    );
    if (!headRes.ok || headRes.stdout.toString('utf8').trim() !== expected) return false;

    const externalStores = await collectExternalSubmoduleStores(
      childGit, modules, rel, forbiddenRoots, parentRepoDir, parentModuleRoots,
    );
    const nestedParentModRoots: string[] = [];
    for (const store of externalStores) {
      const nestedMod = path.join(store, 'modules');
      const st = await statNoFollow(nestedMod);
      if (st && st.isDirectory() && !st.isSymbolicLink()) {
        const real = await fs.promises.realpath(nestedMod).catch(() => null);
        if (real && !isWithinAnyForbiddenRoot(real, forbiddenRoots)) nestedParentModRoots.push(real);
      }
    }
    const nestedParentRepoDir =
      parentRepoDir && isPathWithinOrEqual(path.resolve(parentRepoDir, rel), parentRepoDir)
        ? path.resolve(parentRepoDir, rel)
        : undefined;
    if (!await inspectSubmodulesSafe(child, childGit, forbiddenRoots, nestedParentRepoDir, nestedParentModRoots, runGit)) {
      return false;
    }

    const childStatus = await runGit(
      child,
      ['--git-dir', childGit, '--work-tree', child, 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=dirty'],
      { neutralizeDrivers: true, timeoutMs: SUBMODULE_CHECK_TIMEOUT_MS },
    );
    if (!childStatus.ok || childStatus.truncatedBytes || childStatus.stdout.length > 0) return false;

    const local = await runGit(
      child,
      ['--git-dir', childGit, '--work-tree', child, 'rev-list', '-1', 'HEAD', '--all', '--reflog', '--not', '--remotes', '--'],
      { neutralizeDrivers: true, timeoutMs: SUBMODULE_CHECK_TIMEOUT_MS },
    );
    if (!local.ok || local.truncatedBytes) return false;
    let unreached = local.stdout.toString('utf8').trim();
    if (unreached && externalStores.length > 0) {
      const preservedTips = await resolvePreservedExternalTips(child, childGit, externalStores, runGit);
      if (preservedTips.length > 0) {
        const recheck = await runHardenedGitWithStdin(
          child,
          ['--git-dir', childGit, '--work-tree', child, 'rev-list', '-1', 'HEAD', '--all', '--reflog', '--not', '--remotes', '--stdin'],
          preservedTips.map((oid) => `^${oid}\n`).join(''),
        );
        if (!recheck.ok) return false;
        unreached = recheck.stdout.trim();
      }
    }
    if (unreached) return false;
  }

  if (admin && !await assertNoUninspectedModuleStores(modules, inspected)) return false;
  return true;
}

/**
 * Verifies every initialized submodule (including nested submodules) inside `worktree`
 * is clean, matches its parent gitlink, has no uninspected module object stores, and
 * has zero unarchived local commits (commits must be reachable from `refs/remotes/*`
 * or already present in a verified external parent submodule object store).
 */
export async function areSubmodulesSafeToRemove(
  repo: string,
  worktree: string,
  worktreeGitDir: string,
  commonDir: string,
  runGit = runSafeGit,
): Promise<boolean> {
  try {
    const realWt = safeRealpath(worktree) ?? path.resolve(worktree);
    const realWtGitDir = safeRealpath(worktreeGitDir) ?? path.resolve(worktreeGitDir);
    const forbiddenRoots = [realWt, realWtGitDir];
    const realRepo = safeRealpath(repo);
    const safeParentRepo = realRepo && !isWithinAnyForbiddenRoot(realRepo, forbiddenRoots) ? realRepo : undefined;
    const parentModuleRoots = new Set<string>();
    const addParentModules = async (dir: string | undefined) => {
      if (!dir) return;
      const mod = path.join(dir, 'modules');
      const st = await statNoFollow(mod);
      if (st && st.isDirectory() && !st.isSymbolicLink()) {
        const real = await fs.promises.realpath(mod).catch(() => null);
        if (real && !isWithinAnyForbiddenRoot(real, forbiddenRoots)) parentModuleRoots.add(real);
      }
    };
    const repoGitDirs = safeParentRepo ? resolveCheckoutGitDirsSync(safeParentRepo) : null;
    await addParentModules(repoGitDirs?.gitDir);
    await addParentModules(repoGitDirs?.commonDir ?? commonDir);
    return await inspectSubmodulesSafe(
      realWt,
      realWtGitDir,
      forbiddenRoots,
      safeParentRepo,
      [...parentModuleRoots],
      runGit,
    );
  } catch {
    return false;
  }
}

export async function inspectRemoval(worktree: string, commonDir: string) {
  const root = await fs.promises.lstat(worktree);
  const dotGit = path.join(worktree, '.git');
  const pointer = await fs.promises.lstat(dotGit);
  if (!root.isDirectory() || !pointer.isFile() || pointer.size > 4096) return null;
  const raw = await fs.promises.readFile(dotGit, 'utf8');
  const link = /^gitdir: (.+)$/.exec(raw.trimEnd());
  if (!link) return null;
  const gitDir = await fs.promises.realpath(path.resolve(worktree, link[1]!));
  if (path.dirname(gitDir) !== path.join(commonDir, 'worktrees')) return null;
  const backlink = path.join(gitDir, 'gitdir');
  const backStat = await fs.promises.lstat(backlink);
  if (!backStat.isFile() || backStat.size > 4096) return null;
  const back = await fs.promises.readFile(backlink, 'utf8');
  const linked = await fs.promises.realpath(path.resolve(gitDir, back.trimEnd()));
  if (linked !== dotGit || fs.existsSync(path.join(gitDir, 'locked'))) return null;
  return { root, dotGit, raw, gitDir };
}

type Removal = NonNullable<Awaited<ReturnType<typeof inspectRemoval>>>;

async function unchangedRoot(worktree: string, previous: Removal) {
  const stat = await fs.promises.lstat(worktree);
  if (!stat.isDirectory() || previous.root.dev !== stat.dev || previous.root.ino !== stat.ino ||
      await fs.promises.realpath(worktree) !== worktree || fs.existsSync(path.join(previous.gitDir, 'locked'))) return false;
  const pointer = fs.lstatSync(previous.dotGit, { throwIfNoEntry: false });
  return !pointer || (pointer.isFile() && pointer.size <= 4096 &&
    await fs.promises.readFile(previous.dotGit, 'utf8') === previous.raw);
}

async function isCheckoutIntact(
  repo: string, worktree: string, head: string, previous: Removal, runGit: typeof runSafeGit,
): Promise<boolean> {
  try {
    const stat = await fs.promises.lstat(worktree);
    if (!stat.isDirectory() || previous.root.dev !== stat.dev || previous.root.ino !== stat.ino ||
        await fs.promises.realpath(worktree) !== worktree) return false;
    const pointer = fs.lstatSync(previous.dotGit, { throwIfNoEntry: false });
    if (!pointer || !pointer.isFile() || pointer.size > 4096 ||
        await fs.promises.readFile(previous.dotGit, 'utf8') !== previous.raw) return false;
    const admin = fs.lstatSync(previous.gitDir, { throwIfNoEntry: false });
    if (!admin || !admin.isDirectory()) return false;
    const headRes = await runGit(repo, ['--git-dir', previous.gitDir, '--work-tree', worktree, 'rev-parse', '--verify', 'HEAD^{commit}']);
    if (!headRes.ok || headRes.stdout.toString('utf8').trim() !== head) return false;
    const status = await runGit(repo, ['--git-dir', previous.gitDir, '--work-tree', worktree, ...REVIEW_STATUS_ARGS], {
      neutralizeDrivers: true, allowTrustedGitLfs: true,
    });
    if (!status.ok || status.truncatedBytes) return false;
    const changes = status.stdout.toString('latin1').split('\0').filter(Boolean);
    return !changes.some((entry) => entry.startsWith(' D ') || entry.startsWith('D '));
  } catch {
    return false;
  }
}

async function worktreeHasSubmodules(
  repo: string, worktree: string, head: string, previous: Removal, runGit: typeof runSafeGit,
): Promise<boolean> {
  if (fs.existsSync(path.join(previous.gitDir, 'modules')) || fs.existsSync(path.join(worktree, '.gitmodules'))) {
    return true;
  }
  const modes = await runGit(repo, ['ls-tree', '-r', '--format=%(objectmode)', head]);
  return modes.ok && !modes.truncatedBytes && modes.stdout.includes('160000');
}

// A failed remove can leave either half of the checkout behind. Inspect through
// the pinned admin directory even if Git already unlinked the .git file.
export async function removeWorktreeWithLockRetryDetailed(
  repo: string, worktree: string, head: string, previous: Removal,
  runGit = runSafeGit,
): Promise<RemoveWorktreeOutcome> {
  const commonDir = path.dirname(path.dirname(previous.gitDir));
  let damaged = false;
  const fail = async (): Promise<RemoveWorktreeOutcome> => ({
    ok: false,
    intact: !damaged && await isCheckoutIntact(repo, worktree, head, previous, runGit),
  });

  for (let attempt = 0; ; attempt++) {
    if (!await unchangedRoot(worktree, previous) || !fs.existsSync(previous.dotGit)) return fail();
    const removed = await runGit(repo, ['worktree', 'remove', '--', worktree], {
      neutralizeDrivers: true, timeoutMs: REMOVE_TIMEOUT_MS,
    });
    if (removed.ok) return { ok: true };
    if (!fs.lstatSync(worktree, { throwIfNoEntry: false })) break;
    if (!await unchangedRoot(worktree, previous)) {
      damaged = true;
      return { ok: false, intact: false };
    }
    let partial = !fs.existsSync(previous.dotGit) || !fs.existsSync(previous.gitDir);
    let cleanTree = false;
    if (fs.existsSync(previous.gitDir)) {
      const status = await runGit(repo, [
        '--git-dir', previous.gitDir, '--work-tree', worktree, ...REVIEW_STATUS_ARGS,
      ], { neutralizeDrivers: true, allowTrustedGitLfs: true });
      if (!status.ok || status.truncatedBytes) return fail();
      const changes = status.stdout.toString('latin1').split('\0').filter(Boolean);
      if (changes.some(entry => !entry.startsWith(' D '))) {
        if (changes.some(entry => entry.startsWith(' D '))) damaged = true;
        return fail();
      }
      cleanTree = changes.length === 0;
      partial ||= changes.length > 0;
    }
    if (partial) damaged = true;

    // Git refuses plain `worktree remove` whenever a worktree contains initialized submodules.
    // Only escalate to `--force` after verifying the parent worktree is clean and every submodule
    // (including nested submodules) is clean and has zero unarchived local commits.
    if (!partial && !removed.timedOut && cleanTree && fs.existsSync(previous.gitDir) &&
        await worktreeHasSubmodules(repo, worktree, head, previous, runGit)) {
      const submodulesSafe = await areSubmodulesSafeToRemove(repo, worktree, previous.gitDir, commonDir, runGit);
      if (!submodulesSafe || !await unchangedRoot(worktree, previous)) {
        return fail();
      }
      const forced = await runGit(repo, ['worktree', 'remove', '--force', '--', worktree], {
        neutralizeDrivers: true, timeoutMs: REMOVE_TIMEOUT_MS,
      });
      if (forced.ok) return { ok: true };
      if (!fs.lstatSync(worktree, { throwIfNoEntry: false })) break;
      if (!await unchangedRoot(worktree, previous)) {
        damaged = true;
        return { ok: false, intact: false };
      }
      let forcePartial = !fs.existsSync(previous.dotGit) || !fs.existsSync(previous.gitDir);
      if (fs.existsSync(previous.gitDir)) {
        const postForceStatus = await runGit(repo, [
          '--git-dir', previous.gitDir, '--work-tree', worktree, ...REVIEW_STATUS_ARGS,
        ], { neutralizeDrivers: true, allowTrustedGitLfs: true });
        if (!postForceStatus.ok || postForceStatus.truncatedBytes) {
          damaged = true;
          return { ok: false, intact: false };
        }
        const postChanges = postForceStatus.stdout.toString('latin1').split('\0').filter(Boolean);
        if (postChanges.some(entry => !entry.startsWith(' D '))) {
          if (postChanges.some(entry => entry.startsWith(' D '))) damaged = true;
          return fail();
        }
        forcePartial ||= postChanges.length > 0;
      }
      if (forcePartial) damaged = true;
      if (forcePartial || forced.timedOut) {
        if (!await unchangedRoot(worktree, previous)) return { ok: false, intact: false };
        try {
          await removeDirViaAtomicTrash(worktree, { trashPrefix: '.leaf-wt-trash-' });
        } catch {
          damaged = true;
          return { ok: false, intact: false };
        }
        break;
      }
    }

    if (partial || removed.timedOut) {
      const modes = await runGit(repo, ['ls-tree', '-r', '--format=%(objectmode)', head]);
      if (!modes.ok || modes.truncatedBytes || !await unchangedRoot(worktree, previous)) return fail();
      if (modes.stdout.includes('160000')) {
        const submodulesSafe = fs.existsSync(previous.gitDir) &&
          await areSubmodulesSafeToRemove(repo, worktree, previous.gitDir, commonDir, runGit);
        if (!submodulesSafe || !await unchangedRoot(worktree, previous)) return fail();
      }
      try {
        await removeDirViaAtomicTrash(worktree, { trashPrefix: '.leaf-wt-trash-' });
      } catch {
        damaged = true;
        return { ok: false, intact: false };
      }
      break;
    }
    if (attempt >= MAX_RETRIES) return fail();
    await new Promise<void>(resolve => setTimeout(resolve, 25 * 2 ** attempt));
  }
  if (fs.existsSync(previous.gitDir)) {
    // Prune applies to the whole repository. If another checkout could be
    // pruned too (e.g. an unmounted volume), remove only our stale registration.
    const list = await runGit(repo, ['worktree', 'list', '--porcelain', '-z']);
    if (!list.ok || list.truncatedBytes) return { ok: false, intact: false };
    const otherPrunable = list.stdout.toString().split('\0\0').some(record =>
      record.includes('\0prunable') && !record.startsWith('worktree ' + worktree + '\0'));
    if (fs.existsSync(worktree)) return { ok: false, intact: false };
    const prune = await runGit(repo, otherPrunable
      ? ['worktree', 'remove', '--', worktree]
      : ['worktree', 'prune', '--expire=now'], { neutralizeDrivers: true, timeoutMs: REMOVE_TIMEOUT_MS });
    if (!prune.ok || fs.existsSync(previous.gitDir)) return { ok: false, intact: false };
  }
  return fs.existsSync(worktree) ? { ok: false, intact: false } : { ok: true };
}

export async function removeWorktreeWithLockRetry(
  repo: string, worktree: string, head: string, previous: Removal,
  runGit = runSafeGit,
): Promise<boolean> {
  return (await removeWorktreeWithLockRetryDetailed(repo, worktree, head, previous, runGit)).ok;
}

// The caller holds the common-dir lock. Verify both tips in one transaction:
// a concurrent target reset or new source commit must preserve the branch.
export async function deleteLandedBranch(
  { repoTopLevel: repo, branch, target, head, actorId }: Pick<VerifiedWorktreeTarget, 'repoTopLevel' | 'branch' | 'target' | 'head' | 'actorId'>,
  squash?: SquashLanding,
): Promise<boolean> {
  if (branch !== `leaf/${actorId}/head` || branch === target || !/^[\w.-]+$/.test(actorId)) return false;
  if (squash && (squash.mergedSourceHead !== head || !await matchesSquashCommit(repo, squash))) return false;
  const ref = 'refs/heads/' + branch;
  const targetRef = 'refs/heads/' + target;
  const row = await runSafeGit(repo, ['for-each-ref', '--format=%(refname)%00%(objectname)%00%(symref)%00%(worktreepath)', ref]);
  if (!row.ok || row.truncatedBytes || row.stdout.toString().trimEnd() !== [ref, head, '', ''].join('\0')) return false;
  const tip = await runSafeGit(repo, ['rev-parse', '--verify', '--end-of-options', targetRef + '^{commit}']);
  const oid = tip.stdout.toString().trim();
  if (!tip.ok || !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(oid) ||
      !(await runSafeGit(repo, ['--no-replace-objects', 'merge-base', '--is-ancestor', squash?.head ?? head, oid])).ok) return false;
  return new Promise(resolve => {
    const child = execFile(resolveTrustedGitBinary(), [
      ...HARDENED_GIT_PREFIX_ARGS, 'update-ref', '--no-deref', '--stdin', '-z',
    ], { cwd: repo, env: buildSafeGitEnv(), timeout: 10_000, windowsHide: true }, err => resolve(!err));
    child.stdin?.on('error', () => resolve(false));
    child.stdin?.end(['verify ' + targetRef, oid, 'delete ' + ref, head, ''].join('\0'));
  });
}

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  buildSafeGitEnv, HARDENED_GIT_PREFIX_ARGS, removeDirViaAtomicTrash, resolveTrustedGitBinary,
} from '../../../platform/src/index.ts';
import { matchesSquashCommit, REVIEW_STATUS_ARGS, runSafeGit, type SquashLanding, type VerifiedWorktreeTarget } from './issue-diff-git.ts';

const REMOVE_TIMEOUT_MS = 60_000;
const MAX_RETRIES = 4;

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

// A failed remove can leave either half of the checkout behind. Inspect through
// the pinned admin directory even if Git already unlinked the .git file.
export async function removeWorktreeWithLockRetry(
  repo: string, worktree: string, head: string, previous: Removal,
  runGit = runSafeGit,
): Promise<boolean> {
  for (let attempt = 0; ; attempt++) {
    if (!await unchangedRoot(worktree, previous) || !fs.existsSync(previous.dotGit)) return false;
    const removed = await runGit(repo, ['worktree', 'remove', '--', worktree], {
      neutralizeDrivers: true, timeoutMs: REMOVE_TIMEOUT_MS,
    });
    if (removed.ok) return true;
    if (!fs.lstatSync(worktree, { throwIfNoEntry: false })) break;
    if (!await unchangedRoot(worktree, previous)) return false;
    let partial = !fs.existsSync(previous.dotGit) || !fs.existsSync(previous.gitDir);
    if (fs.existsSync(previous.gitDir)) {
      const status = await runGit(repo, [
        '--git-dir', previous.gitDir, '--work-tree', worktree, ...REVIEW_STATUS_ARGS,
      ], { neutralizeDrivers: true, allowTrustedGitLfs: true });
      if (!status.ok || status.truncatedBytes) return false;
      const changes = status.stdout.toString('latin1').split('\0').filter(Boolean);
      if (changes.some(entry => !entry.startsWith(' D '))) return false;
      partial ||= changes.length > 0;
    }
    if (partial || removed.timedOut) {
      // Never bypass Git's submodule removal guard, even for a clean gitlink.
      const modes = await runGit(repo, ['ls-tree', '-r', '--format=%(objectmode)', head]);
      if (!modes.ok || modes.truncatedBytes || modes.stdout.includes('160000') ||
          !await unchangedRoot(worktree, previous)) return false;
      await removeDirViaAtomicTrash(worktree, { trashPrefix: '.leaf-wt-trash-' });
      break;
    }
    if (attempt >= MAX_RETRIES) return false;
    await new Promise<void>(resolve => setTimeout(resolve, 25 * 2 ** attempt));
  }
  if (fs.existsSync(previous.gitDir)) {
    // Prune applies to the whole repository. If another checkout could be
    // pruned too (e.g. an unmounted volume), remove only our stale registration.
    const list = await runGit(repo, ['worktree', 'list', '--porcelain', '-z']);
    if (!list.ok || list.truncatedBytes) return false;
    const otherPrunable = list.stdout.toString().split('\0\0').some(record =>
      record.includes('\0prunable') && !record.startsWith('worktree ' + worktree + '\0'));
    if (fs.existsSync(worktree)) return false;
    const prune = await runGit(repo, otherPrunable
      ? ['worktree', 'remove', '--', worktree]
      : ['worktree', 'prune', '--expire=now'], { neutralizeDrivers: true, timeoutMs: REMOVE_TIMEOUT_MS });
    if (!prune.ok || fs.existsSync(previous.gitDir)) return false;
  }
  return !fs.existsSync(worktree);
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

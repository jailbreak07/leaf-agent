import fs from 'node:fs';
import path from 'node:path';
import { assertNotSymlinkChainSync } from '../../../node/src/index.ts';
import {
  isDiffPathBytesSensitive, parseGitDiffRawZ, resolveCheckoutGitDirsSync, runSafeGit, type ParsedRawDiffEntry,
} from './issue-diff-git.ts';

export function isGitlink(entry: ParsedRawDiffEntry) {
  return entry.oldMode === '160000' || entry.newMode === '160000';
}

export function operationInProgress(gitDir: string) {
  return ['MERGE_HEAD', 'REVERT_HEAD', 'CHERRY_PICK_HEAD', 'rebase-apply', 'rebase-merge', 'sequencer', 'BISECT_START']
    .some(name => fs.existsSync(path.join(gitDir, name)));
}

class GitlinkConflict extends Error {}

async function git(dir: string, ...args: string[]) {
  const result = await runSafeGit(dir, ['--no-replace-objects', '--literal-pathspecs', ...args], {
    neutralizeDrivers: true, timeoutMs: 30_000,
  });
  if (!result.ok || result.truncatedBytes) throw new Error('Gitlink operation failed');
  return result.stdout;
}

function stat(file: string) {
  return fs.lstatSync(file, { throwIfNoEntry: false });
}

// Only operate on the actual nested checkout. Git would otherwise discover
// the enclosing repository, or follow a redirected gitfile/core.worktree.
function moduleGitDir(repoGitDir: string, repoCommonDir: string, dir: string) {
  const marker = path.join(dir, '.git');
  const info = stat(marker);
  if (!info) return null;
  let admin = marker;
  if (!info.isDirectory()) {
    if (!info.isFile() || info.size > 4096) throw new Error('Invalid gitfile');
    const pointer = /^gitdir: ([^\r\n]+)\r?\n?$/.exec(fs.readFileSync(marker, 'utf8'));
    if (!pointer) throw new Error('Invalid gitfile');
    admin = path.resolve(dir, pointer[1]!);
    const allowedPrefixes = [
      path.join(repoGitDir, 'modules') + path.sep,
      path.join(repoCommonDir, 'modules') + path.sep,
    ];
    if (!allowedPrefixes.some(prefix => admin.startsWith(prefix)) ||
        fs.realpathSync(admin) !== admin) throw new Error('Redirected module');
  }
  if (stat(path.join(admin, 'commondir')) || !stat(path.join(admin, 'HEAD'))?.isFile() ||
      !stat(path.join(admin, 'objects'))?.isDirectory()) throw new Error('Invalid module metadata');
  // Checkout writes files and index before locking HEAD.
  if (stat(path.join(admin, 'HEAD.lock')) || stat(path.join(admin, 'index.lock'))) throw new GitlinkConflict();
  return admin;
}

async function cleanModule(dir: string, admin: string, oid: string, removing: boolean) {
  const [top, gitDir, head, ref] = (await git(dir, 'rev-parse', '--path-format=absolute',
    '--show-toplevel', '--git-dir', 'HEAD', '--symbolic-full-name', 'HEAD')).toString().trimEnd().split(/\r?\n/);
  if (path.resolve(top) !== dir || path.resolve(gitDir) !== admin || operationInProgress(admin) ||
      head !== oid || !(ref === 'HEAD' || /^refs\/heads\/[^-]/.test(ref ?? ''))) throw new GitlinkConflict();
  // Do not recurse through nested .gitmodules. A removal must never discard
  // an embedded object store, ignored files, or hidden index changes.
  if (removing) {
    if (admin === path.join(dir, '.git')) throw new Error('Embedded module');
    const files = await git(dir, 'ls-files', '--stage', '-v', '-z');
    if (files.toString('latin1').split('\0').some(line => line && !/^H (100644|100755|120000) /.test(line))) {
      throw new GitlinkConflict();
    }
  }
  const dirty = await git(dir, 'status', '--porcelain=v1', '-z', '--ignore-submodules=dirty',
    '--untracked-files=all', ...(removing ? ['--ignored'] : []));
  if (dirty.length) throw new GitlinkConflict();
  return ref;
}

async function checkout(dir: string, oid: string, ref = 'HEAD') {
  await git(dir, 'checkout', '--no-guess', '--no-recurse-submodules', '--no-overwrite-ignore',
    ...(ref === 'HEAD' ? ['--detach', oid] : [ref.slice('refs/heads/'.length)]), '--');
}

type Undo = () => Promise<void>;
type Failure = 'constraint' | 'conflict';

// Change initialized checkouts before advancing the parent ref, under the same
// worktree lock. The final parent operation can then fail without a reset of
// the user's branch, index or unrelated files.
export async function withReviewGitlinks(
  repo: string, targetHead: string, entries: ParsedRawDiffEntry[], local: boolean,
  finish: () => Promise<boolean>,
): Promise<Failure | null> {
  const repoGitDirs = resolveCheckoutGitDirsSync(repo);
  if (!repoGitDirs) return 'constraint';
  const undo: Undo[] = [];
  const staged: ParsedRawDiffEntry[] = [];
  const removed: string[] = [];
  try {
    for (const entry of entries.filter(isGitlink)) {
      const { path: name, oldMode, newMode, oldSha, newSha } = entry;
      if (entry.nonUtf8Path || isDiffPathBytesSensitive(entry.pathBytes) || !entry.pathBytes.equals(Buffer.from(name)) ||
          /[:\x00-\x1f\x7f]/.test(name) || ![oldMode, newMode].every(mode => ['000000', '160000'].includes(mode)) ||
          ![oldSha, newSha].every(oid => /^[a-f0-9]+$/.test(oid) && oid.length === targetHead.length) ||
          entries.some(other => other !== entry && (other.path.startsWith(name + '/') || name.startsWith(other.path + '/')))) {
        throw new Error('Unsafe gitlink');
      }
      const dir = path.join(repo, name);
      assertNotSymlinkChainSync(dir, repo);
      let parent = repo;
      for (const part of name.split('/').slice(0, -1)) {
        parent = path.join(parent, part);
        if (stat(path.join(parent, '.git'))) throw new GitlinkConflict();
      }
      const adding = oldMode === '000000';
      const deleting = newMode === '000000';
      const tree = await git(repo, 'ls-tree', '-z', targetHead, '--', name);
      const index = await git(repo, 'ls-files', '--stage', '-v', '-z', '--', name);
      if (tree.toString() !== (adding ? '' : `160000 commit ${oldSha}\t${name}\0`) ||
          index.toString() !== (adding ? '' : `H 160000 ${oldSha} 0\t${name}\0`)) throw new GitlinkConflict();

      const existing = stat(dir);
      if (adding ? existing : !existing?.isDirectory()) throw new GitlinkConflict();
      const admin = adding ? null : moduleGitDir(repoGitDirs.gitDir, repoGitDirs.commonDir, dir);
      if (!admin && existing && fs.readdirSync(dir).length) throw new GitlinkConflict();
      const ref = admin ? await cleanModule(dir, admin, oldSha, deleting) : 'HEAD';
      if (deleting) {
        const backup = fs.mkdtempSync(path.join(repoGitDirs.gitDir, 'review-'));
        const saved = path.join(backup, 'checkout');
        undo.push(async () => {
          if (stat(saved)) fs.renameSync(saved, dir);
          fs.rmdirSync(backup);
        });
        fs.renameSync(dir, saved);
        removed.push(backup);
      } else if (admin) {
        // Require a local commit. Never initialize, fetch, or invoke a
        // submodule update strategy from repository configuration.
        if ((await git(dir, 'cat-file', '-t', newSha)).toString().trim() !== 'commit') throw new Error('Missing commit');
        const nested = await git(dir, 'diff', '--raw', '--no-renames', '-z', '--ignore-submodules=none', oldSha, newSha, '--');
        if (parseGitDiffRawZ(nested).some(change => isGitlink(change) ||
            (local && [change.oldMode, change.newMode].includes('120000')))) throw new Error('Unsafe nested change');
        await checkout(dir, newSha);
        undo.push(async () => {
          if ((await git(dir, 'rev-parse', 'HEAD')).toString().trim() !== newSha) throw new GitlinkConflict();
          await checkout(dir, oldSha, ref);
        });
        await cleanModule(dir, admin, newSha, false);
      } else if (local) {
        // An empty directory cannot encode an OID. Stage only these pointers,
        // leaving normal file patches and initialized checkout changes unstaged.
        if (adding) {
          const first = fs.mkdirSync(dir, { recursive: true });
          if (!first) throw new GitlinkConflict();
          undo.push(async () => {
            for (let p = dir; ; p = path.dirname(p)) {
              fs.rmdirSync(p);
              if (p === first) break;
            }
          });
        }
        staged.push(entry);
      }
    }
    if (staged.length) {
      await git(repo, 'update-index', '--add', ...staged.flatMap(e => ['--cacheinfo', `160000,${e.newSha},${e.path}`]));
      for (const e of staged) {
        undo.push(async () => {
          const current = await git(repo, 'ls-files', '--stage', '-z', '--', e.path);
          if (current.toString() !== `160000 ${e.newSha} 0\t${e.path}\0`) throw new GitlinkConflict();
          if (e.oldMode === '000000') await git(repo, 'update-index', '--force-remove', '--', e.path);
          else await git(repo, 'update-index', '--cacheinfo', `160000,${e.oldSha},${e.path}`);
        });
      }
    }
    if (!await finish()) throw new Error('Parent update failed');
  } catch (err) {
    let failed = false;
    for (const restore of undo.reverse()) {
      try { await restore(); } catch { failed = true; }
    }
    return !failed && err instanceof GitlinkConflict ? 'conflict' : 'constraint';
  }
  for (const backup of removed) await fs.promises.rm(backup, { recursive: true }).catch(() => {});
  return null;
}

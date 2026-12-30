// Conflict-safe checkout and ref transaction primitives.

import { createInterface } from 'node:readline';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  safeGitConfigArgs, buildSafeGitEnv, execGitAsync, readGitCheckoutEol, isValidGitCommitSha,
  assertSafeGitRelPath,
} from './runtime.ts';

export function assertNotSymlinkChainSync(
  targetAbs: string,
  canonicalRoot: string,
  replacements?: ReadonlySet<string>,
): 'blocked' | undefined {
  const resolvedRoot = path.resolve(canonicalRoot);
  const parts = path.relative(resolvedRoot, targetAbs).split(path.sep).filter(Boolean);
  let cursor = resolvedRoot;
  for (const part of parts) {
    cursor = path.join(cursor, part);
    try {
      const st = fs.lstatSync(cursor);
      // A validated file written earlier in path order replaces this entire subtree.
      if (cursor !== targetAbs && st.isFile() && st.nlink === 1 && replacements?.has(cursor)) return 'blocked';
      if (st.isSymbolicLink()) {
        throw new Error(`remote_cas_symlink_denied: refusing symlink at "${part}"`);
      }
      if (cursor !== targetAbs && !st.isDirectory()) return;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw err;
    }
  }
}

// A clean status omits ignored files. Check the actual paths the inverse
// checkout would recreate. Only tracked entries removed by this same diff
// can give way to a file/directory transition, even inside ignored trees.
async function guardCheckoutAdditions(cwd: string, from: string, to: string) {
  const diff = await execGitAsync(['diff', '--no-renames', '--diff-filter=AD', '--name-status', '-z', from, to, '--'], { cwd });
  const fields = diff.split('\0');
  const additions = new Set<string>();
  const deferred = new Set<string>();
  const removals = new Set<string>();
  const removedParents = new Set<string>();
  for (let i = 0; i < fields.length - 1; i += 2) {
    const file = assertSafeGitRelPath(fields[i + 1]!);
    if (fields[i] === 'A') additions.add(file);
    else {
      removals.add(file);
      for (let parent = path.posix.dirname(file); parent !== '.'; parent = path.posix.dirname(parent)) {
        removedParents.add(parent);
      }
    }
  }
  const conflict = (file: string) => new Error('remote_cas_workspace_conflict:checkout:' + file);
  // On case-insensitive filesystems a case-only rename is reported by Git as
  // an addition and a removal with differently cased spellings.  `lstat` on
  // the addition therefore finds the old removal inode and must not be
  // mistaken for an unrelated untracked collision.  Keep the identity check
  // inode-based so a replacement file at the same folded path still fails
  // closed.
  const removalStats = new Map<string, fs.Stats>();
  for (const removal of removals) {
    const stat = await fsp.lstat(path.join(cwd, removal)).catch(err => {
      if (err.code !== 'ENOENT') throw err;
      return null;
    });
    if (stat) removalStats.set(removal, stat);
  }
  const normalizeCasePathKey = (file: string) => file.normalize('NFC').toLowerCase().toUpperCase().toLowerCase().normalize('NFC');
  const isCaseOnlyRemoval = async (file: string, stat: fs.Stats): Promise<boolean> => {
    for (const [removal, removalStat] of removalStats) {
      if (removal === file || normalizeCasePathKey(removal) !== normalizeCasePathKey(file)) continue;
      if (stat.dev === removalStat.dev && stat.ino === removalStat.ino) return true;
    }
    return false;
  };
  const checkDirectory = async (dir: string): Promise<void> => {
    if (!removedParents.has(dir)) throw conflict(dir);
    for (const entry of await fsp.readdir(path.join(cwd, dir), { withFileTypes: true })) {
      const file = dir + '/' + entry.name;
      if (entry.isDirectory()) await checkDirectory(file);
      else if (!removals.has(file)) throw conflict(file);
    }
  };
  for (const file of additions) {
    let current = '';
    for (const name of file.split('/')) {
      current = current ? current + '/' + name : name;
      const stat = await fsp.lstat(path.join(cwd, current)).catch(err => {
        if (err.code !== 'ENOENT') throw err;
        return null;
      });
      if (!stat) break;
      if (!stat.isDirectory()) {
        if (!removals.has(current) && !(await isCaseOnlyRemoval(current, stat))) throw conflict(current);
        deferred.add(file);
        break;
      }
      if (current === file) {
        await checkDirectory(file);
        deferred.add(file);
      }
    }
  }
  return { additions, deferred };
}

// Never pass an inverse addition to unpack-trees with -u. It may overwrite
// ignored paths appearing after preflight. Stage the original bytes privately,
// publish by exclusive link, and add them to the real index without checkout.
async function checkoutRollback(cwd: string, commit: string, head: string, assertOwner: () => void): Promise<void> {
  const checkoutEol = await readGitCheckoutEol({ cwd });
  const { additions, deferred } = await guardCheckoutAdditions(cwd, commit, head);
  if (!additions.size) {
    assertOwner();
    await execGitAsync(['read-tree', '-m', '-u', commit, head], { cwd, checkoutEol });
    return;
  }
  const scratch = await fsp.mkdtemp(path.join(cwd, '.leaf-rb-git-'));
  try {
    const indexFile = path.join(scratch, 'index');
    const prefix = path.join(scratch, 'files') + path.sep;
    const input = [...additions].join('\0') + '\0';
    await execGitAsync(['read-tree', head], { cwd, indexFile });
    await execGitAsync(['checkout-index', '--prefix=' + prefix, '-z', '--stdin'], { cwd, checkoutEol, indexFile, input });
    await execGitAsync(['update-index', '--force-remove', '-z', '--stdin'], { cwd, indexFile, input });
    const tracked = (await execGitAsync(['write-tree'], { cwd, indexFile })).trim();

    const installed = new Map<string, fs.Stats>();
    const publish = async (file: string) => {
      const target = path.join(cwd, file);
      const staged = path.join(prefix, file);
      const conflict = () => new Error('remote_cas_workspace_conflict:checkout:' + file);
      let parent = cwd;
      for (const part of file.split('/').slice(0, -1)) {
        parent = path.join(parent, part);
        assertOwner();
        await fsp.mkdir(parent).catch(err => {
          if (err.code !== 'EEXIST') throw err;
        });
        if (!(await fsp.lstat(parent)).isDirectory()) throw conflict();
      }
      const before = await fsp.lstat(staged);
      if (!before.isFile() || before.nlink !== 1) throw conflict();
      assertOwner();
      await fsp.link(staged, target).catch(err => {
        if (err.code === 'EEXIST' || err.code === 'EISDIR') throw conflict();
        throw err;
      });
      await fsp.unlink(staged);
      const after = await fsp.lstat(target);
      if (after.dev !== before.dev || after.ino !== before.ino || after.size !== before.size ||
          after.mtimeMs !== before.mtimeMs || after.nlink !== 1) throw conflict();
      installed.set(file, after);
    };
    for (const file of additions) if (!deferred.has(file)) await publish(file);
    assertOwner();
    await execGitAsync(['read-tree', '-m', '-u', commit, tracked], { cwd, checkoutEol });
    // File/directory conversions must wait for the tracked side to disappear.
    for (const file of deferred) await publish(file);
    for (const [file, expected] of installed) {
      const actual = await fsp.lstat(path.join(cwd, file));
      if (actual.dev !== expected.dev || actual.ino !== expected.ino || actual.ctimeMs !== expected.ctimeMs) {
        throw new Error('remote_cas_workspace_conflict:checkout:' + file);
      }
    }
    assertOwner();
    await execGitAsync(['read-tree', '-i', '-m', tracked, head], { cwd });
  } finally {
    await fsp.rm(scratch, { recursive: true, force: true });
  }
}

/** Keep Git's own expected-old-value ref lock through checkout. No index
 * or worktree mutation may run after making the new HEAD visible. */
export async function rollbackGitCheckout(
  cwd: string, branch: string, commit: string, head: string, assertOwner: () => void,
): Promise<void> {
  if (!isValidGitCommitSha(commit) || !isValidGitCommitSha(head) || /[\s\0]/.test(branch)) {
    throw new Error('remote_cas_workspace_conflict:ref');
  }
  const child = spawn('git', [...safeGitConfigArgs(), 'update-ref', '--stdin'], {
    cwd, env: buildSafeGitEnv(), windowsHide: true,
  });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let error = '';
  child.stderr.on('data', data => { error += data; });
  child.stdin.on('error', err => { error ||= err.message; });
  const closed = new Promise<number | null>(resolve => {
    child.on('error', err => { error ||= err.message; });
    child.once('close', resolve);
  });
  const expect = async (action: string) => {
    if ((await lines.next()).value !== action + ': ok') {
      throw new Error('remote_cas_workspace_conflict:ref ' + error.trim());
    }
  };
  try {
    child.stdin.write(`start\nupdate HEAD ${head} ${commit}\nprepare\n`);
    await expect('start');
    await expect('prepare');
    // Dereferencing HEAD locks both HEAD and its target. Verify the branch
    // while prepared, including a switch to a sibling at the same commit.
    if ((await execGitAsync(['symbolic-ref', 'HEAD'], { cwd })).trim() !== 'refs/heads/' + branch) {
      throw new Error('remote_cas_workspace_conflict:branch');
    }
    await checkoutRollback(cwd, commit, head, assertOwner);
    assertOwner();
    child.stdin.end('commit\n');
    await expect('commit');
    if (await closed !== 0) throw new Error('git_sync_cmd_failed: ' + error.trim());
  } finally {
    // EOF aborts a prepared transaction if checkout failed.
    if (!child.stdin.writableEnded) child.stdin.end();
    await closed;
  }
}

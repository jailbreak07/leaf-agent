import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  isWorktreeInitializing, resolveLinkedWorktree, runGit, withGitWorktreeLock, type ExecdClient,
} from '../../execd/src/index.ts';
import { tryLockHostWriteback } from '../../kernel/src/store/db.ts';
import { parseActorWorkspaceBindingJson, type ActorWorkspaceBinding } from '../../platform/src/index.ts';
import type { BoundaryClient } from './boundary-client.ts';
import { isReadOnlyReleasePath } from './host-turn-runtime-env.ts';
import { errorMessage } from './runner-primitives.ts';
import { isActorOwnedManagedWorktree } from './worktree-gc-coordinator.ts';

type Worktree = Extract<ActorWorkspaceBinding, { kind: 'worktree' }>;
type Client = Pick<BoundaryClient, 'request'>;

function bestEffortRealpath(dir: string): string {
  const resolved = path.resolve(dir);
  try {
    return fs.realpathSync(resolved);
  } catch {
    const tail: string[] = [];
    let cur = resolved;
    for (;;) {
      const parent = path.dirname(cur);
      if (parent === cur) return resolved;
      tail.unshift(path.basename(cur));
      cur = parent;
      try {
        return path.join(fs.realpathSync(cur), ...tail);
      } catch {
        // Walk up to the deepest existing ancestor.
      }
    }
  }
}

function directoryInfo(dir: string): { key: string; real: string } {
  const stat = fs.lstatSync(dir, { bigint: true });
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('Expected a canonical directory');
  return { key: `${stat.dev}:${stat.ino}`, real: fs.realpathSync(dir) };
}

function directoryKey(dir: string): string {
  return directoryInfo(dir).key;
}

function managed(actorId: string, ws: Worktree, env: NodeJS.ProcessEnv) {
  return (ws.branch === `leaf/${actorId}` || ws.branch === `leaf/${actorId}/head`) &&
    ws.root !== ws.repo && path.isAbsolute(ws.repo) && path.isAbsolute(ws.root) &&
    !isReadOnlyReleasePath(ws.root, env) && !isReadOnlyReleasePath(ws.repo, env) &&
    isActorOwnedManagedWorktree(actorId, ws.root, { env });
}

async function git(dir: string, ...args: string[]) {
  return (await runGit(dir, args, { timeoutMs: 30_000 })).stdout.trimEnd();
}

async function verifyMerged(ws: Worktree, common: string): Promise<string> {
  const { real: realRepo } = directoryInfo(ws.repo);
  if (common !== path.join(realRepo, '.git')) throw new Error('Repository root changed');
  const head = await git(ws.repo, 'rev-parse', '--verify', `refs/heads/${ws.branch}^{commit}`);
  await git(ws.repo, 'merge-base', '--is-ancestor', head, 'HEAD');
  if (ws.baseOid) await git(ws.repo, 'merge-base', '--is-ancestor', ws.baseOid, head);
  return head;
}

async function verifyTree(ws: Worktree, common: string, head: string) {
  directoryKey(path.dirname(ws.root));
  const key = directoryKey(ws.root);
  const linked = await resolveLinkedWorktree(ws.root);
  if (linked?.commonDir !== common || await isWorktreeInitializing(ws.root) ||
      fs.existsSync(path.join(linked.gitDir, 'locked')) ||
      await git(ws.root, 'symbolic-ref', 'HEAD') !== 'refs/heads/' + ws.branch ||
      await git(ws.root, 'rev-parse', '--verify', 'HEAD') !== head) throw new Error('Worktree identity changed');
  // git worktree remove also deletes ignored files. Preserve local secrets and
  // other unknown artifacts, allowing only a shared dependency symlink.
  const status = await git(ws.root, 'status', '--porcelain=v1', '-z', '--ignored', '--untracked-files=normal');
  if (status && !(status === '!! node_modules\0' &&
      fs.lstatSync(path.join(ws.root, 'node_modules')).isSymbolicLink())) throw new Error('Worktree has local changes');
  return key;
}

// Scan in small rotating batches so early dirty workers cannot starve later
// ones. This path leaves the branch protected in the ordinary orphan GC.
export async function detachFinishedWorktrees(opts: {
  db: DatabaseSync; client: Client; execd: Pick<ExecdClient, 'bgActive'>;
  env: NodeJS.ProcessEnv; roots: string[]; cutoff: number; afterId: string;
  onError: (id: string, reason: string) => void;
}) {
  const { db, client, execd, env } = opts;
  const rows = db.prepare(`SELECT a.id, a.workspace_json, a.updated_at FROM actors a
    JOIN issues i ON i.id = a.issue_id
    WHERE a.id > ? AND a.kind = 'worker' AND a.status = 'idle' AND a.read_only = 0
      AND a.updated_at <= ? AND i.status IN ('done','cancelled') AND i.updated_at <= ?
      AND json_valid(a.workspace_json) AND json_extract(a.workspace_json, '$.kind') = 'worktree'
      AND json_extract(a.workspace_json, '$.detachedHead') IS NULL
    ORDER BY a.id LIMIT 32`).all(opts.afterId, opts.cutoff, opts.cutoff);
  let detached = 0;
  for (const row of rows) {
    const actorId = String(row.id);
    const workspaceJson = String(row.workspace_json);
    const ws = parseActorWorkspaceBindingJson(workspaceJson);
    const realWsRoot = ws?.kind === 'worktree' ? bestEffortRealpath(ws.root) : '';
    if (ws?.kind !== 'worktree' || !managed(actorId, ws, env) ||
        (opts.roots.length && !opts.roots.some(root => {
          const resolvedRoot = path.resolve(root);
          const realRoot = bestEffortRealpath(resolvedRoot);
          return ws.root.startsWith(resolvedRoot + path.sep) || realWsRoot.startsWith(realRoot + path.sep);
        }))) continue;
    const unlock = tryLockHostWriteback(db, actorId, ws.root, null, 'publish');
    if (!unlock) continue;
    try {
      await withGitWorktreeLock(ws.repo, 'worktree.detach', async common => {
        const head = await verifyMerged(ws, common);
        const treeKey = await verifyTree(ws, common, head);
        const repoKey = directoryKey(common);
        const bg = await execd.bgActive({ actorId });
        if (bg?.hasActive !== false || bg.activeCount !== 0) return;
        const result = await client.request<{ updated: boolean }>({
          op: 'actor.worktree', action: 'detach', actorId, workspaceJson,
          updatedAt: Number(row.updated_at), head, treeKey, repoKey,
        });
        if (!result.updated) return;
        // A crash from here on leaves a recoverable anchor. Never force
        // removal, reset a branch, or delete a replacement path recursively.
        if (directoryKey(common) !== repoKey || await verifyTree(ws, common, head) !== treeKey) return;
        await git(ws.repo, 'worktree', 'remove', '--', ws.root);
        detached++;
      });
    } catch (err) {
      opts.onError(actorId, errorMessage(err));
    } finally {
      unlock();
    }
  }
  return { detached, afterId: rows.length < 32 ? '' : String(rows.at(-1)!.id) };
}

// Called only after turn.acquire. Never redirect a failed restore to the
// repository checkout or allow a caller-provided path to replace the binding.
export async function restoreWorkerWorktree(opts: {
  db: DatabaseSync; client: Client; actorId: string; turnId: string; leaseEpoch: number;
  workspaceJson: string; override?: string; env: NodeJS.ProcessEnv;
}): Promise<string | null> {
  const { db, client, actorId, turnId, leaseEpoch, workspaceJson, env } = opts;
  const request = { op: 'actor.worktree' as const, actorId, turnId, leaseEpoch, workspaceJson };
  const ws = parseActorWorkspaceBindingJson(workspaceJson);
  const { detachedHead: head, detachedRepo, detachedTree } = JSON.parse(workspaceJson);
  if (ws?.kind !== 'worktree' || !head) throw new Error('Invalid detached worktree');
  const unlock = tryLockHostWriteback(db, actorId, ws.root, null, 'publish');
  if (!unlock) return 'worktree_recovery_busy';
  try {
    try {
      const overrideMismatch = Boolean(
        opts.override &&
        path.resolve(opts.override) !== ws.root &&
        bestEffortRealpath(opts.override) !== bestEffortRealpath(ws.root),
      );
      if (!managed(actorId, ws, env) || overrideMismatch) {
        throw new Error('Worktree path or write permissions changed');
      }
      directoryKey(path.dirname(ws.root));
      await withGitWorktreeLock(ws.repo, 'worktree.restore', async common => {
        if (directoryKey(common) !== detachedRepo || await verifyMerged(ws, common) !== head) {
          throw new Error('Repository or merged branch changed');
        }
        if (fs.lstatSync(ws.root, { throwIfNoEntry: false })) {
          if (await verifyTree(ws, common, head) !== detachedTree) throw new Error('Worktree directory was replaced');
          return;
        }
        await git(ws.repo, 'worktree', 'add', '--no-checkout', '--', ws.root, ws.branch);
        const linked = await resolveLinkedWorktree(ws.root);
        if (linked?.commonDir !== common || await git(ws.root, 'symbolic-ref', 'HEAD') !== 'refs/heads/' + ws.branch ||
            await git(ws.root, 'rev-parse', 'HEAD') !== head) throw new Error('Unexpected restored worktree');
        fs.writeFileSync(path.join(linked.gitDir, 'leaf-pinned-head'), `refs/heads/${ws.branch}\n`,
          { flag: 'wx', mode: 0o444 });
        await git(ws.root, 'read-tree', '-m', '-u', head);
        await verifyTree(ws, common, head);
      });
    } catch (err) {
      const reason = `Restore repository ${ws.repo} and isolated branch ${ws.branch} at ${head}, then run actor.resume. ${errorMessage(err)}`;
      await client.request({ ...request, action: 'hold', reason });
      return reason;
    }
    const result = await client.request<{ updated: boolean }>({ ...request, action: 'attach' });
    return result.updated ? null : 'worktree_recovery_superseded';
  } finally {
    unlock();
  }
}

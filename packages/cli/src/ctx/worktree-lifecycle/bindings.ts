import {
  isManagedWorktreeBranch,
  MANAGED_WORKTREE_BRANCH_PREFIX,
  type WorktreeHandle,
} from '../../../../execd/src/index.ts';
import {
  parseActorWorkspaceBindingJson,
  type ActorWorkspaceBinding,
  type PendingWorktreeCleanup,
} from '../../../../platform/src/index.ts';
import { hasTableColumn } from '../../../../store/src/index.ts';
import { withReadOnlyDbOrProxy, type CtxEnv } from '../env.ts';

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

export interface PendingActorWorktreeCleanup {
  meta: ActorWorktreeMeta;
  origin: 'merge' | 'kill';
}

export interface WorktreeLeaseRef {
  leaseId: string;
  leaseEpoch: number;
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

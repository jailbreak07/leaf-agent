import type { LocalCasBlobStore } from '../blob-store.ts';
import { packageGitWorkspace, type PackageGitWorkspaceOptions, type PackageGitWorkspaceResult } from './git-sync.ts';
import { packageWorkspaceAsync, type WorkspaceStore } from './package.ts';
import { cleanWorktreeHead } from './undo.ts';

export interface PrepRequest {
  dir?: string;
  kind: 'workspace' | 'deliverables';
  git?: Pick<PackageGitWorkspaceOptions, 'lastSyncedCommit' | 'syncedCommits'>;
  worktree?: { root: string; branch: string };
}

export interface PrepResult {
  worktree?: { head: string; branch: string };
  gitSnapshot?: PackageGitWorkspaceResult;
  snapshot?: Awaited<ReturnType<typeof packageWorkspaceAsync>>;
}

// No actor payload, credentials, mutable runtime state or file bytes cross this boundary.
export type PrepStoreOptions = NonNullable<ReturnType<LocalCasBlobStore['workspaceWorkerOptions']>>;
export type PrepCommand =
  | { id: number; request: PrepRequest; excluded: string[] }
  | { id: number; cancel: true };
export type PrepReply = { id: number; result: PrepResult } | { id: number; error: string };

export async function prepareSnapshot(
  store: WorkspaceStore, request: PrepRequest, signal: AbortSignal, exclusiveBundleBuild = false,
): Promise<PrepResult> {
  signal.throwIfAborted();
  const { dir, git, kind, worktree } = request;
  const result: PrepResult = {};
  if (worktree) {
    const head = await cleanWorktreeHead(worktree.root, worktree.branch, signal);
    result.worktree = { branch: worktree.branch, head };
  }
  if (!dir) return result;
  if (git) {
    const snapshot = await packageGitWorkspace(store, dir, { ...git, signal, exclusiveBundleBuild });
    if (snapshot) {
      result.gitSnapshot = snapshot;
      return result;
    }
  }
  signal.throwIfAborted();
  result.snapshot = await packageWorkspaceAsync(store, dir, undefined, kind, { signal });
  return result;
}

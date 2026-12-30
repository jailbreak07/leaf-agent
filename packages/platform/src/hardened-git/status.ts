import path from 'node:path';
import { withFileLock } from '../file-lock.ts';

export interface GitStatusEntry {
  readonly status: string;
  readonly path: string;
  readonly origPath?: string;
}

/**
 * Parses `git status --porcelain -z` NUL-delimited output (`Buffer` or UTF-8 `string`)
 * into structured status entries, handling rename/copy (`R`/`C`) paired paths.
 */
export function parseGitStatusPorcelainZ(raw: Buffer | string): GitStatusEntry[] {
  const text = typeof raw === 'string' ? raw : raw.byteLength === 0 ? '' : raw.toString('utf8');
  if (!text) return [];
  const rawParts = text.split('\0');
  const entries: GitStatusEntry[] = [];
  for (let i = 0; i < rawParts.length; i += 1) {
    const token = rawParts[i]!;
    if (!token) continue;
    if (token.length < 4 || token[2] !== ' ') continue;
    const status = token.slice(0, 2);
    const filePath = token.slice(3);
    const x = status[0]!;
    const y = status[1]!;
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      const origPath = rawParts[i + 1] ?? '';
      i += 1;
      entries.push({ status, path: filePath, ...(origPath ? { origPath } : {}) });
    } else {
      entries.push({ status, path: filePath });
    }
  }
  return entries;
}

export const GIT_WORKTREE_LOCK_FILENAME = 'leaf-worktree.lock';
export const DEFAULT_GIT_WORKTREE_LOCK_TIMEOUT_MS = 30_000;
export const DEFAULT_GIT_WORKTREE_LOCK_STALE_MS = 60_000;
export const DEFAULT_GIT_WORKTREE_LOCK_HEARTBEAT_MS = 10_000;

export interface GitWorktreeCommonDirLockOptions {
  timeoutMs?: number;
  staleMs?: number;
  heartbeatMs?: number;
  pollMs?: number;
}

/**
 * Acquires the cross-process `<repoCommonDir>/leaf-worktree.lock` file lock around `fn`.
 */
export async function withGitWorktreeLockOnCommonDir<T>(
  repoCommonDir: string,
  op: string,
  fn: () => Promise<T>,
  options: GitWorktreeCommonDirLockOptions = {},
): Promise<T> {
  const lockPath = path.join(repoCommonDir, GIT_WORKTREE_LOCK_FILENAME);
  const timeoutMs =
    typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs)
      ? Math.max(50, options.timeoutMs)
      : DEFAULT_GIT_WORKTREE_LOCK_TIMEOUT_MS;
  const staleMs =
    typeof options.staleMs === 'number' && Number.isFinite(options.staleMs)
      ? Math.max(100, options.staleMs)
      : DEFAULT_GIT_WORKTREE_LOCK_STALE_MS;
  const heartbeatMs =
    typeof options.heartbeatMs === 'number' && Number.isFinite(options.heartbeatMs)
      ? Math.max(25, options.heartbeatMs)
      : Math.max(50, Math.min(Math.floor(staleMs / 3), DEFAULT_GIT_WORKTREE_LOCK_HEARTBEAT_MS));
  return await withFileLock(lockPath, fn, {
    timeoutMs,
    staleMs,
    pollMs: options.pollMs ?? 20,
    mode: 0o660,
    heartbeatMs,
    metadata: { op },
    onTimeout: (resolved, ms) =>
      new Error(`Timed out waiting for git worktree lock "${resolved}" (${op}) after ${ms}ms`),
  });
}

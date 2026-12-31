import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  isForbiddenUploadRootPath,
  isManagedWorktreePath,
  isPathWithinOrEqual,
  isSensitiveFilePath,
  parseActorWorkspaceBindingJson,
  redactSecrets,
  runHardenedGit,
  stripWindowsLongPathPrefix,
  type SafeGitRunResult,
} from '../../../../platform/src/index.ts';
import { maskSecretText } from '../../deliverables/paths.ts';

export const ISSUE_DIFF_GIT_TIMEOUT_MS = 3_000;
export const REVIEW_STATUS_ARGS = [
  'status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=normal', '--ignore-submodules=none',
] as const;
export const ISSUE_DIFF_MAX_FILES = 500;
export const ISSUE_DIFF_MAX_PATCH_BYTES = 256 * 1024;
export const ISSUE_DIFF_MAX_PATCH_LINES = 2_000;

// One --no-renames --raw -z record has two modes, two object names (up
// to 64 hex digits each), status and separators, followed by the path.
export const ISSUE_DIFF_RAW_HEADER_BYTES = 160;

// Bound Git process fan-out on the summary path, including issues with repeated merges.
export const MAX_HISTORY_REPOS = 8;
export const MAX_ISSUE_MERGES = 32;
export const MAX_TITLE_ACTORS = 64;
export const MAX_META_STDOUT_BYTES = 4 * 1024 * 1024;
export const MAX_MERGE_CONFLICT_CACHE_ENTRIES = 256;
export const MAX_VERIFY_WORKTREE_CACHE_ENTRIES = 256;
export const MAX_ISSUE_MERGES_CACHE_ENTRIES = 256;
export const ISSUE_MERGES_REPO_CONCURRENCY = 4;
export const VERIFY_WORKTREE_CACHE_TTL_MS = 2_500;
export const FULL_GIT_SHA_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
export const SAFE_BRANCH_NAME_RE =
  /^(?!-)(?!\/)(?!.*\.\.)(?!.*\/\/)(?!.*@\{)(?!.*\\)[^\x00-\x1f\x7f ~^:?*[\]]+(?<!\/)(?<!\.lock)$/;

export const SAFE_REPO_DOTFILES = new Set([
  '.gitignore',
  '.gitattributes',
  '.gitmodules',
  '.editorconfig',
  '.eslintignore',
  '.prettierignore',
  '.dockerignore',
  '.nvmrc',
  '.node-version',
  '.browserslistrc',
  '.eslintrc',
  '.eslintrc.json',
  '.eslintrc.js',
  '.eslintrc.cjs',
  '.eslintrc.yml',
  '.eslintrc.yaml',
  '.prettierrc',
  '.prettierrc.json',
  '.prettierrc.js',
  '.prettierrc.cjs',
  '.prettierrc.yml',
  '.prettierrc.yaml',
]);

export type IssueDiffFileStatus =
  | 'added'
  | 'modified'
  | 'deleted'
  | 'renamed'
  | 'copied'
  | 'typechange';

export type IssueDiffPatchReason =
  | 'size_limit'
  | 'line_limit'
  | 'binary'
  | 'symlink'
  | 'submodule'
  | 'timeout'
  | 'unsafe'
  | null;

export interface ParsedRawDiffEntry {
  oldMode: string;
  newMode: string;
  oldSha: string;
  newSha: string;
  status: IssueDiffFileStatus;
  oldPath: string | null;
  path: string;
  oldPathBytes: Buffer | null;
  pathBytes: Buffer;
  nonUtf8Path: boolean;
}

export interface ParsedNumstatEntry {
  added: number;
  deleted: number;
  binary: boolean;
}

export interface CandidateActorWorktreeRow {
  id: string;
  project_id: string | null;
  issue_id: string | null;
  workspace_json: string | null;
}

export interface VerifiedWorktreeTarget {
  // Historical diffs use the first parent as base. Count source commits up to
  // the second parent for a merge, or the commit itself for linear history.
  mergedSourceHead?: string;
  mode?: 'merge' | 'squash';
  actorId: string;
  rawRepo: string;
  rawWorktree: string | null;
  repoTopLevel: string;
  repoCommonDir: string;
  worktreeReal: string | null;
  branch: string;
  target: string;
  targetHead: string;
  targetCheckedOut?: boolean;
  head: string;
  base: string;
  worktreeRemoved: boolean;
}

export interface SquashLanding {
  head: string;
  base: string;
  mergedSourceHead: string;
  squashTree: string;
}

export function runSafeGit(
  cwd: string,
  args: readonly string[],
  opts: {
    timeoutMs?: number;
    maxBytes?: number;
    maxLines?: number;
    neutralizeDrivers?: boolean;
    allowTrustedGitLfs?: boolean;
    lfsEnv?: NodeJS.ProcessEnv;
  } = {},
): Promise<SafeGitRunResult> {
  return runHardenedGit(cwd, args, {
    timeoutMs: opts.timeoutMs ?? ISSUE_DIFF_GIT_TIMEOUT_MS,
    maxBytes: opts.maxBytes ?? MAX_META_STDOUT_BYTES,
    maxLines: opts.maxLines,
    neutralizeDrivers: opts.neutralizeDrivers,
    allowTrustedGitLfs: opts.allowTrustedGitLfs,
    lfsEnv: opts.lfsEnv,
  });
}

export function setLruEntry<K, V>(map: Map<K, V>, key: K, val: V, maxSize: number): void {
  if (map.has(key)) map.delete(key);
  map.set(key, val);
  while (map.size > maxSize) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

export const mergeConflictCache = new Map<string, 'clean' | 'conflicted'>();
export const issueMergesCache = new Map<string, { merges: VerifiedWorktreeTarget[]; partial: boolean }>();

export interface VerifiedWorktreeCacheEntry {
  expiresAt: number;
  repoDev: number | bigint;
  repoIno: number | bigint;
  repoGitDir: string;
  wtDev: number | bigint | null;
  wtIno: number | bigint | null;
  wtGitDir: string | null;
  repoHeadVal: string;
  wtHeadVal: string;
  branchRefVal: string;
  targetRefVal: string;
  refsHeadsSig: string;
  packedRefsSig: string;
  wtIndexSig: string;
  archiveRef: string | null;
  archiveRefVal: string;
  archiveDirSig: string;
  repoLogsHeadSig: string;
  wtLogsHeadSig: string;
  result: VerifiedWorktreeTarget;
}
export const verifyWorktreeCache = new Map<string, VerifiedWorktreeCacheEntry>();

export function clearIssueDiffGitCachesForTests(): void {
  mergeConflictCache.clear();
  issueMergesCache.clear();
  verifyWorktreeCache.clear();
}

export function statFileSignatureSync(filePath: string): string {
  try {
    const st = fs.statSync(filePath);
    return `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
  } catch {
    return 'missing';
  }
}

export function readTinyGitRefSync(filePath: string): string {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size > 512) return `stat:${st.ino}:${st.size}:${st.mtimeMs}`;
    return `val:${fs.readFileSync(filePath, 'utf8').trim()}`;
  } catch {
    return 'missing';
  }
}

export function branchRefFilePath(repoCommonDir: string, branch: string): string {
  return path.join(repoCommonDir, 'refs', 'heads', ...branch.split('/'));
}

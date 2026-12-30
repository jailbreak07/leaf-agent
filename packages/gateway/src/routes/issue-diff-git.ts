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
} from '../../../platform/src/index.ts';
import { maskSecretText } from '../deliverables/paths.ts';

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
const MAX_HISTORY_REPOS = 8;
const MAX_ISSUE_MERGES = 32;
const MAX_TITLE_ACTORS = 64;
const MAX_META_STDOUT_BYTES = 4 * 1024 * 1024;
const MAX_MERGE_CONFLICT_CACHE_ENTRIES = 256;
const MAX_VERIFY_WORKTREE_CACHE_ENTRIES = 256;
const MAX_ISSUE_MERGES_CACHE_ENTRIES = 256;
const ISSUE_MERGES_REPO_CONCURRENCY = 4;
export const VERIFY_WORKTREE_CACHE_TTL_MS = 2_500;
const FULL_GIT_SHA_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const SAFE_BRANCH_NAME_RE =
  /^(?!-)(?!\/)(?!.*\.\.)(?!.*\/\/)(?!.*@\{)(?!.*\\)[^\x00-\x1f\x7f ~^:?*[\]]+(?<!\/)(?<!\.lock)$/;

const SAFE_REPO_DOTFILES = new Set([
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

// A squash has no ancestry edge to the worker tip. Verify the exact one-parent
// commit and its result tree, which can include independent target edits.
export async function matchesSquashCommit(repo: string, landing: SquashLanding): Promise<boolean> {
  const result = await runSafeGit(repo, [
    '--no-replace-objects', 'show', '--no-patch', '--no-notes', '--no-show-signature',
    '--format=%T %P', '--end-of-options', landing.head, '--',
  ]);
  return result.ok && result.stdout.toString().trim() === `${landing.squashTree} ${landing.base}`;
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

function setLruEntry<K, V>(map: Map<K, V>, key: K, val: V, maxSize: number): void {
  if (map.has(key)) map.delete(key);
  map.set(key, val);
  while (map.size > maxSize) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

const mergeConflictCache = new Map<string, 'clean' | 'conflicted'>();
const issueMergesCache = new Map<string, { merges: VerifiedWorktreeTarget[]; partial: boolean }>();

interface VerifiedWorktreeCacheEntry {
  expiresAt: number;
  repoDev: number | bigint;
  repoIno: number | bigint;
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
const verifyWorktreeCache = new Map<string, VerifiedWorktreeCacheEntry>();

export function clearIssueDiffGitCachesForTests(): void {
  mergeConflictCache.clear();
  issueMergesCache.clear();
  verifyWorktreeCache.clear();
}

function statFileSignatureSync(filePath: string): string {
  try {
    const st = fs.statSync(filePath);
    return `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
  } catch {
    return 'missing';
  }
}

function readTinyGitRefSync(filePath: string): string {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size > 512) return `stat:${st.ino}:${st.size}:${st.mtimeMs}`;
    return `val:${fs.readFileSync(filePath, 'utf8').trim()}`;
  } catch {
    return 'missing';
  }
}

function branchRefFilePath(repoCommonDir: string, branch: string): string {
  return path.join(repoCommonDir, 'refs', 'heads', ...branch.split('/'));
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

function safeRealpath(p: string): string | null {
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
    return headStat.isFile() && !headStat.isSymbolicLink();
  } catch {
    return false;
  }
}

function resolveMainCheckoutFromWorktreeDotGitSync(
  worktreeReal: string,
  dotGitPath: string,
  dotGitStat: fs.Stats,
): string | null {
  if (!dotGitStat.isFile() || dotGitStat.isSymbolicLink() || dotGitStat.size > 4096) return null;
  try {
    const raw = fs.readFileSync(dotGitPath, 'utf8').trim();
    if (!raw.startsWith('gitdir:')) return null;
    const gitDirTarget = raw.slice('gitdir:'.length).trim();
    if (!gitDirTarget) return null;
    const gitDirReal = safeRealpath(path.resolve(worktreeReal, gitDirTarget));
    if (!gitDirReal) return null;
    const worktreesDir = path.dirname(gitDirReal);
    if (path.basename(worktreesDir) !== 'worktrees') return null;
    const commonDir = path.dirname(worktreesDir);
    if (path.basename(commonDir) !== '.git' || !isMainGitDirSync(commonDir)) return null;
    const backpointerPath = path.join(gitDirReal, 'gitdir');
    const backStat = fs.lstatSync(backpointerPath);
    if (!backStat.isFile() || backStat.isSymbolicLink() || backStat.size > 4096) return null;
    const backRaw = fs.readFileSync(backpointerPath, 'utf8').trim();
    const backReal = safeRealpath(path.resolve(gitDirReal, backRaw));
    const dotGitReal = safeRealpath(dotGitPath);
    if (!backReal || !dotGitReal || backReal !== dotGitReal) return null;
    const mainRepo = safeRealpath(path.dirname(commonDir));
    if (!mainRepo) return null;
    if (isForbiddenUploadRootPath(mainRepo) || isSensitiveFilePath(mainRepo).blocked) return null;
    return mainRepo;
  } catch {
    return null;
  }
}

/**
 * Resolves the immediate enclosing main Git repository top-level for `dirPath` (e.g. a Monorepo
 * subdirectory workspace `/repo/apps/web` -> `/repo`). Stops fail-closed at forbidden/home/tmp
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
      if (st.isDirectory()) {
        if (!isMainGitDirSync(dotGitPath)) return null;
        if (isSensitiveFilePath(cur).blocked) return null;
        return cur;
      }
      if (st.isFile()) {
        return resolveMainCheckoutFromWorktreeDotGitSync(cur, dotGitPath, st);
      }
      return null;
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

function isPathWithinAnyRoot(targetReal: string, roots: readonly string[]): boolean {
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

const STRICT_UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

function decodeStrictUtf8(buf: Buffer): string | null {
  try {
    return STRICT_UTF8_DECODER.decode(buf);
  } catch {
    return null;
  }
}

function validUtf8SequenceLength(buf: Buffer, offset: number): number {
  const b0 = buf[offset]!;
  if (b0 <= 0x7f) return 1;
  if (b0 >= 0xc2 && b0 <= 0xdf) {
    if (offset + 1 < buf.length && (buf[offset + 1]! & 0xc0) === 0x80) return 2;
    return 0;
  }
  if (b0 === 0xe0) {
    if (
      offset + 2 < buf.length &&
      buf[offset + 1]! >= 0xa0 && buf[offset + 1]! <= 0xbf &&
      (buf[offset + 2]! & 0xc0) === 0x80
    ) {
      return 3;
    }
    return 0;
  }
  if ((b0 >= 0xe1 && b0 <= 0xec) || (b0 >= 0xee && b0 <= 0xef)) {
    if (
      offset + 2 < buf.length &&
      (buf[offset + 1]! & 0xc0) === 0x80 &&
      (buf[offset + 2]! & 0xc0) === 0x80
    ) {
      return 3;
    }
    return 0;
  }
  if (b0 === 0xed) {
    if (
      offset + 2 < buf.length &&
      buf[offset + 1]! >= 0x80 && buf[offset + 1]! <= 0x9f &&
      (buf[offset + 2]! & 0xc0) === 0x80
    ) {
      return 3;
    }
    return 0;
  }
  if (b0 === 0xf0) {
    if (
      offset + 3 < buf.length &&
      buf[offset + 1]! >= 0x90 && buf[offset + 1]! <= 0xbf &&
      (buf[offset + 2]! & 0xc0) === 0x80 &&
      (buf[offset + 3]! & 0xc0) === 0x80
    ) {
      return 4;
    }
    return 0;
  }
  if (b0 >= 0xf1 && b0 <= 0xf3) {
    if (
      offset + 3 < buf.length &&
      (buf[offset + 1]! & 0xc0) === 0x80 &&
      (buf[offset + 2]! & 0xc0) === 0x80 &&
      (buf[offset + 3]! & 0xc0) === 0x80
    ) {
      return 4;
    }
    return 0;
  }
  if (b0 === 0xf4) {
    if (
      offset + 3 < buf.length &&
      buf[offset + 1]! >= 0x80 && buf[offset + 1]! <= 0x8f &&
      (buf[offset + 2]! & 0xc0) === 0x80 &&
      (buf[offset + 3]! & 0xc0) === 0x80
    ) {
      return 4;
    }
    return 0;
  }
  return 0;
}

export function decodeGitPathBytes(buf: Buffer): { display: string; nonUtf8: boolean } {
  const strict = decodeStrictUtf8(buf);
  if (strict !== null) return { display: strict, nonUtf8: false };
  let out = '';
  let i = 0;
  while (i < buf.length) {
    const seqLen = validUtf8SequenceLength(buf, i);
    if (seqLen > 0) {
      out += buf.subarray(i, i + seqLen).toString('utf8');
      i += seqLen;
    } else {
      out += `\\x${buf[i]!.toString(16).padStart(2, '0')}`;
      i += 1;
    }
  }
  return { display: out, nonUtf8: true };
}

/**
 * Produces a bijective Map/HMAC key for a Git (oldPath, newPath) raw-byte pair.
 * Valid UTF-8 pairs keep the exact `${old}\0${new}` format (1 NUL); any pair containing
 * non-UTF-8 bytes uses `\0raw:${oldHex}\0${newHex}` (2 NULs), mathematically disjoint
 * from all valid UTF-8 path pairs (since Git paths never contain NUL).
 */
export function gitDiffPathPairKey(oldPathBytes: Buffer | null, newPathBytes: Buffer): string {
  const oldUtf8 = oldPathBytes ? decodeStrictUtf8(oldPathBytes) : '';
  const newUtf8 = decodeStrictUtf8(newPathBytes);
  if (oldUtf8 !== null && newUtf8 !== null) {
    return `${oldUtf8}\0${newUtf8}`;
  }
  return `\0raw:${oldPathBytes ? oldPathBytes.toString('hex') : ''}\0${newPathBytes.toString('hex')}`;
}

/**
 * Copies a Buffer slice into an exact-sized unpooled ArrayBuffer so cached path slices
 * never pin a multi-MiB parent git stdout Buffer (or a shared Buffer slab) in old space.
 */
export function detachBufferSlice(buf: Buffer): Buffer {
  if (buf.byteLength === 0) return Buffer.alloc(0);
  const copy = Buffer.allocUnsafeSlow(buf.byteLength);
  buf.copy(copy);
  return copy;
}

export function splitBufferNull(buf: Buffer, dropTrailingIncomplete = false): Buffer[] {
  if (buf.length === 0) return [];
  const parts: Buffer[] = [];
  let start = 0;
  while (start <= buf.length) {
    const idx = buf.indexOf(0x00, start);
    if (idx === -1) {
      parts.push(detachBufferSlice(buf.subarray(start)));
      break;
    }
    parts.push(detachBufferSlice(buf.subarray(start, idx)));
    start = idx + 1;
  }
  if (dropTrailingIncomplete) {
    parts.pop();
  } else if (parts.length > 0 && parts[parts.length - 1]!.length === 0) {
    parts.pop();
  }
  return parts;
}

function isSafeRepoRelativePath(relPath: string): boolean {
  if (!relPath || relPath.includes('\0') || relPath.startsWith('/') || relPath.includes('\\')) {
    return false;
  }
  const segs = relPath.split('/');
  if (segs.some((s) => s === '' || s === '.' || s === '..')) return false;
  return true;
}

function isSafeRepoRelativePathBytes(buf: Buffer): boolean {
  if (buf.length === 0) return false;
  if (buf.includes(0x00) || buf[0] === 0x2f || buf.includes(0x5c)) return false;
  let start = 0;
  while (start <= buf.length) {
    let end = buf.indexOf(0x2f, start);
    if (end === -1) end = buf.length;
    const len = end - start;
    if (len === 0) return false;
    if (len === 1 && buf[start] === 0x2e) return false;
    if (len === 2 && buf[start] === 0x2e && buf[start + 1] === 0x2e) return false;
    if (end === buf.length) break;
    start = end + 1;
  }
  return true;
}

export function isDiffPathSensitive(relPath: string): boolean {
  if (!isSafeRepoRelativePath(relPath)) return true;
  // The shared guard trims the whole path. Check each component too, and
  // reserve the dotfile exceptions for the actual, unpadded Git names.
  const segs = relPath.split('/');
  if (segs.some(seg => seg !== seg.trim() && seg.trimStart().startsWith('.'))) return true;
  const verdict = isSensitiveFilePath(relPath);
  if (!verdict.blocked) return false;
  if (verdict.reason && verdict.reason.startsWith('hidden dotfile')) {
    for (let i = 0; i < segs.length; i += 1) {
      const seg = segs[i]!;
      if (!seg.startsWith('.')) continue;
      const isLast = i === segs.length - 1;
      if (!isLast && seg.toLowerCase() === '.github') continue;
      if (isLast && SAFE_REPO_DOTFILES.has(seg.toLowerCase())) continue;
      return true;
    }
    return false;
  }
  return true;
}

export function isDiffPathBytesSensitive(rawPath: Buffer): boolean {
  if (!isSafeRepoRelativePathBytes(rawPath)) return true;
  // Invalid bytes >= 0x80 decode to U+FFFD without ever producing ASCII '/', '\\', '.',
  // or control chars, preserving every sensitive directory/filename/extension match.
  return isDiffPathSensitive(rawPath.toString('utf8'));
}

function mapGitStatusCode(raw: string): IssueDiffFileStatus {
  switch (raw[0] ?? 'M') {
    case 'A': return 'added';
    case 'D': return 'deleted';
    case 'R': return 'renamed';
    case 'C': return 'copied';
    case 'T': return 'typechange';
    default: return 'modified';
  }
}

export function parseGitDiffRawZ(buf: Buffer, opts: { dropTrailingIncomplete?: boolean } = {}): ParsedRawDiffEntry[] {
  if (buf.length === 0) return [];
  const tokens = splitBufferNull(buf, opts.dropTrailingIncomplete === true);
  const entries: ParsedRawDiffEntry[] = [];
  let i = 0;
  while (i < tokens.length) {
    const headerBuf = tokens[i++]!;
    if (headerBuf.length === 0 || headerBuf[0] !== 0x3a) continue; // ':'
    const parts = headerBuf.subarray(1).toString('ascii').split(' ');
    if (parts.length < 5) continue;
    const oldMode = parts[0]!;
    const newMode = parts[1]!;
    const oldSha = parts[2]!;
    const newSha = parts[3]!;
    const statusRaw = parts[4]!;
    const code = statusRaw[0] ?? 'M';
    if (code === 'R' || code === 'C') {
      const oldPathBytes = tokens[i++];
      const pathBytes = tokens[i++];
      if (oldPathBytes === undefined || pathBytes === undefined) break;
      const oldDecoded = decodeGitPathBytes(oldPathBytes);
      const newDecoded = decodeGitPathBytes(pathBytes);
      entries.push({
        oldMode,
        newMode,
        oldSha,
        newSha,
        status: mapGitStatusCode(statusRaw),
        oldPath: oldDecoded.display,
        path: newDecoded.display,
        oldPathBytes,
        pathBytes,
        nonUtf8Path: oldDecoded.nonUtf8 || newDecoded.nonUtf8,
      });
    } else {
      const pathBytes = tokens[i++];
      if (pathBytes === undefined) break;
      const decoded = decodeGitPathBytes(pathBytes);
      entries.push({
        oldMode,
        newMode,
        oldSha,
        newSha,
        status: mapGitStatusCode(statusRaw),
        oldPath: null,
        path: decoded.display,
        oldPathBytes: null,
        pathBytes,
        nonUtf8Path: decoded.nonUtf8,
      });
    }
  }
  return entries;
}

/** Drop a byte/line-capped blob's final line when the cap split that line. */
export function dropIncompleteTrailingLine(buf: Buffer, truncated: boolean): Buffer {
  if (!truncated || buf.length === 0) return buf;
  const lastNl = buf.lastIndexOf(0x0a);
  return lastNl < 0 ? Buffer.alloc(0) : buf.subarray(0, lastNl + 1);
}

export function parseGitDiffNumstatZ(
  buf: Buffer,
  opts: { dropTrailingIncomplete?: boolean } = {},
): Map<string, ParsedNumstatEntry> {
  const out = new Map<string, ParsedNumstatEntry>();
  if (buf.length === 0) return out;
  const tokens = splitBufferNull(buf, opts.dropTrailingIncomplete === true);
  let i = 0;
  while (i < tokens.length) {
    const token = tokens[i++]!;
    const tab1 = token.indexOf(0x09);
    if (tab1 === -1) continue;
    const tab2 = token.indexOf(0x09, tab1 + 1);
    if (tab2 === -1) continue;
    const addedStr = token.subarray(0, tab1).toString('ascii');
    const deletedStr = token.subarray(tab1 + 1, tab2).toString('ascii');
    const tail = token.subarray(tab2 + 1);
    const binary = addedStr === '-' && deletedStr === '-';
    const added = binary ? 0 : Math.max(0, Number.parseInt(addedStr, 10) || 0);
    const deleted = binary ? 0 : Math.max(0, Number.parseInt(deletedStr, 10) || 0);
    if (tail.length === 0) {
      const oldPathBytes = tokens[i++];
      const newPathBytes = tokens[i++];
      if (oldPathBytes === undefined || newPathBytes === undefined) break;
      out.set(gitDiffPathPairKey(oldPathBytes, newPathBytes), { added, deleted, binary });
    } else {
      out.set(gitDiffPathPairKey(null, tail), { added, deleted, binary });
    }
  }
  return out;
}

function parseWorktreeListPorcelain(text: string): string[] {
  const paths: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith('worktree ')) continue;
    const wt = line.slice('worktree '.length).trim();
    if (!wt) continue;
    const real = safeRealpath(wt);
    if (real) paths.push(real);
  }
  return paths;
}

async function resolveTargetBranch(
  repoTopLevel: string,
): Promise<{ target: string; targetHead: string; targetCheckedOut: boolean } | null> {
  const symRes = await runSafeGit(repoTopLevel, ['symbolic-ref', '--quiet', 'HEAD']);
  if (symRes.ok) {
    const ref = symRes.stdout.toString('utf8').trim();
    if (ref.startsWith('refs/heads/') && ref !== 'refs/heads/HEAD') {
      const target = ref.slice('refs/heads/'.length);
      const shaRes = await runSafeGit(repoTopLevel, [
        'rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`,
      ]);
      const sha = shaRes.stdout.toString('utf8').trim();
      if (shaRes.ok && FULL_GIT_SHA_RE.test(sha)) {
        return { target, targetHead: sha, targetCheckedOut: true };
      }
    }
  }
  for (const fallback of ['main', 'master']) {
    const shaRes = await runSafeGit(repoTopLevel, [
      'rev-parse', '--verify', '--end-of-options', `refs/heads/${fallback}^{commit}`,
    ]);
    const sha = shaRes.stdout.toString('utf8').trim();
    if (shaRes.ok && FULL_GIT_SHA_RE.test(sha)) {
      return { target: fallback, targetHead: sha, targetCheckedOut: false };
    }
  }
  const headRes = await runSafeGit(repoTopLevel, [
    'rev-parse', '--verify', '--end-of-options', 'HEAD^{commit}',
  ]);
  const headSha = headRes.stdout.toString('utf8').trim();
  if (headRes.ok && FULL_GIT_SHA_RE.test(headSha)) {
    return { target: 'HEAD', targetHead: headSha, targetCheckedOut: false };
  }
  return null;
}

// Actor cleanup removes both the worktree binding and the branch. Only consult
// explicit, authorized main checkouts, never a parent found by walking upwards.
export async function findIssueMerges(
  issueId: string,
  actors: readonly CandidateActorWorktreeRow[],
  controlledRoots: readonly string[],
  repoCandidates: readonly string[],
): Promise<{ merges: VerifiedWorktreeTarget[]; partial: boolean }> {
  const merges: VerifiedWorktreeTarget[] = [];
  if (!/^I\d+$/.test(issueId) || !controlledRoots.length) return { merges, partial: false };
  const enclosingRepoRoots = collectAuthorizedEnclosingRepoRoots(controlledRoots);
  const candidates = new Set<string>();
  const titleActors = new Map<string, { repo?: string; branch?: string }>();
  for (const actor of actors) {
    const ws = parseActorWorkspaceBindingJson(actor.workspace_json);
    const binding = ws?.kind === 'worktree' ? ws : ws?.retainedBranch ?? ws?.pendingCleanup;
    if (binding) candidates.add(binding.repo);
    if (ws?.kind === 'dir') candidates.add(ws.root);
    // Titles don't carry issue numbers. Only match a worker tied to this issue,
    // respecting any remaining repository and branch binding after cleanup.
    if (actor.issue_id?.trim().toUpperCase() === issueId && /^[\w.-]{1,128}$/.test(actor.id)) {
      const repo = binding?.repo ?? (ws?.kind === 'dir' ? ws.root : undefined);
      const resolvedRepo = repo
        ? (resolveEnclosingGitRepoTopLevelSync(repo) ?? safeRealpath(repo) ?? repo)
        : undefined;
      titleActors.set(actor.id, { repo: resolvedRepo, branch: binding?.branch });
    }
  }
  for (const root of repoCandidates) {
    candidates.add(root);
    if (path.isAbsolute(root)) {
      const rootReal = safeRealpath(root);
      if (rootReal && isPathWithinAnyRoot(rootReal, controlledRoots)) {
        const enclosing = resolveEnclosingGitRepoTopLevelSync(rootReal);
        if (enclosing && enclosingRepoRoots.has(enclosing)) {
          candidates.add(enclosing);
        }
      }
    }
  }

  const seen = new Set<string>();
  const validRepos: Array<{ rawRepo: string; repoTopLevel: string; repoCommonDir: string }> = [];
  let partial = false;
  for (const rawRepo of candidates) {
    if (!path.isAbsolute(rawRepo)) continue;
    const repoTopLevel = safeRealpath(rawRepo);
    if (!repoTopLevel || seen.has(repoTopLevel)) continue;
    if (!isControlledGitRepo(repoTopLevel, controlledRoots, enclosingRepoRoots)) continue;
    if (isForbiddenUploadRootPath(repoTopLevel) || isSensitiveFilePath(repoTopLevel).blocked) continue;
    const repoCommonDir = path.join(repoTopLevel, '.git');
    try {
      if (!fs.lstatSync(repoCommonDir).isDirectory()) continue;
    } catch {
      continue; // absent or inaccessible checkout
    }
    if (seen.size >= MAX_HISTORY_REPOS) {
      partial = true;
      break;
    }
    seen.add(repoTopLevel);
    validRepos.push({ rawRepo, repoTopLevel, repoCommonDir });
  }

  const perRepoResults: Array<{ merges: VerifiedWorktreeTarget[]; partial: boolean }> = new Array(validRepos.length);
  let nextRepoIdx = 0;
  const workerCount = Math.min(ISSUE_MERGES_REPO_CONCURRENCY, validRepos.length);
  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (true) {
      const idx = nextRepoIdx++;
      if (idx >= validRepos.length) break;
      const { rawRepo, repoTopLevel, repoCommonDir } = validRepos[idx]!;
      const location = await runSafeGit(repoTopLevel, [
        'rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir', '--verify', 'HEAD^{commit}',
      ]);
      const [top, common, headOid] = location.stdout.toString().trim().split(/\r?\n/);
      if (!location.ok || !top || !common || !headOid || !FULL_GIT_SHA_RE.test(headOid)) {
        perRepoResults[idx] = { merges: [], partial: false };
        continue;
      }
      if (safeRealpath(top) !== repoTopLevel || safeRealpath(common) !== repoCommonDir) {
        perRepoResults[idx] = { merges: [], partial: false };
        continue;
      }

      const actorEntries = [...titleActors]
        .filter(([, a]) => !a.repo || a.repo === repoTopLevel)
        .sort(([a], [b]) => a.localeCompare(b));
      const actorIds = actorEntries.map(([id]) => id);
      let repoPartial = actorIds.length > MAX_TITLE_ACTORS;
      const boundedActorEntries = actorEntries.slice(0, MAX_TITLE_ACTORS);
      const actorSig = boundedActorEntries.map(([id, a]) => `${id}:${a.branch ?? ''}`).join('\x1f');
      const cacheKey = `${repoTopLevel}\0${headOid}\0${issueId}\0${actorSig}`;
      const cached = issueMergesCache.get(cacheKey);
      if (cached) {
        issueMergesCache.delete(cacheKey);
        issueMergesCache.set(cacheKey, cached);
        perRepoResults[idx] = {
          merges: cached.merges.map((m) => ({ ...m, rawRepo })),
          partial: repoPartial || cached.partial,
        };
        continue;
      }

      const names = boundedActorEntries.map(([id]) => id.replaceAll('.', '[.]'));
      const titleGrep = names.length
        ? [`--grep=^Merge branch 'leaf/(${names.join('|')})(/head)?'( into [^[:space:]]+)?$`]
        : [];
      // Filter before limiting. First-parent traversal avoids counting worker
      // commits twice when both the merge and the source carry the trailer.
      const log = await runSafeGit(repoTopLevel, [
        'log', '--first-parent', '--min-parents=1', '--max-parents=2', `--max-count=${MAX_ISSUE_MERGES + 1}`,
        '--no-show-signature', '--no-notes', '--no-decorate', '--no-patch', '-z',
        '--extended-regexp', `--grep=^Issue: ${issueId}$`, ...titleGrep,
        '--format=%H%x00%P%x00%s%x00%(trailers:key=Issue,valueonly,separator=%x0a)%x00%b', headOid, '--',
      ]);
      if (!log.ok || log.truncatedBytes) {
        perRepoResults[idx] = { merges: [], partial: true };
        continue;
      }
      const repoMerges: VerifiedWorktreeTarget[] = [];
      const fields = log.stdout.toString().split('\0');
      for (let i = 0; i + 5 < fields.length; i += 5) {
        if (repoMerges.length >= MAX_ISSUE_MERGES) {
          repoPartial = true;
          break;
        }
        const [head, parents, subject, issues, body] = fields.slice(i, i + 5);
        const [base, source] = parents.split(' ');
        if (![head, base, source ?? head].every(sha => FULL_GIT_SHA_RE.test(sha))) continue;
        const match = source && subject.length <= 1024
          ? /^Merge branch '(leaf\/([\w.-]+)(?:\/head)?)'(?: into (\S+))?$/.exec(subject)
          : null;
        const [, branch = '', actorId = '', target = ''] = match ?? [];
        const named = match && SAFE_BRANCH_NAME_RE.test(branch) && (!target || SAFE_BRANCH_NAME_RE.test(target));
        // Explicit attribution wins. Never reinterpret a conflicting trailer or
        // a misplaced Issue line as a title-only merge.
        if (!issues.split('\n').includes(issueId)) {
          if (!named || issues || /^Issue:/im.test(body) || !actorIds.includes(actorId)) continue;
          const boundBranch = titleActors.get(actorId)?.branch;
          if (boundBranch && branch !== boundBranch) continue;
        }
        repoMerges.push({
          actorId: named ? actorId : '', branch: named ? branch : '', target: named ? target : '',
          head, base, targetHead: base, mergedSourceHead: source ?? head,
          rawRepo, repoTopLevel, repoCommonDir, worktreeReal: null, rawWorktree: null, worktreeRemoved: false,
        });
      }
      setLruEntry(
        issueMergesCache,
        cacheKey,
        { merges: repoMerges, partial: repoPartial },
        MAX_ISSUE_MERGES_CACHE_ENTRIES,
      );
      perRepoResults[idx] = { merges: repoMerges, partial: repoPartial };
    }
  }));

  for (const res of perRepoResults) {
    if (!res) continue;
    if (res.partial) partial = true;
    for (const m of res.merges) {
      if (merges.length >= MAX_ISSUE_MERGES) {
        return { merges, partial: true };
      }
      merges.push(m);
    }
  }
  return { merges, partial };
}

const ARCHIVE_REF_PREFIX = 'refs/leaf/archive/';
const ARCHIVE_TIMESTAMP_SUFFIX_RE = /^\d{8}T\d{9}Z(?:-[0-9a-f]+)?$/;
// Restrict compatibility fallback strictly to timestamp or hex archive suffixes so
// refs belonging to another actor sharing a prefix (e.g. `actor-1-foo-*`) never collide.
const ARCHIVE_COMPAT_SUFFIX_RE = /^(?:\d{8}T\d{6,9}Z(?:-[0-9a-f]{4,40})?|\d{10,17}(?:-[0-9a-f]{4,40})?|[0-9a-f]{7,40})$/i;

function sanitizeArchiveRefComponent(raw: string): string {
  return raw
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/\.{2,}/g, '-')
    .replace(/^[./-]+|[./-]+$/g, '');
}

async function resolveLatestArchiveRefForActor(
  repoTopLevel: string,
  actorId: string,
  worktreeName?: string | null,
): Promise<{ ref: string; head: string } | null> {
  const prefixes = new Set<string>();
  for (const candidate of [actorId, worktreeName ?? '']) {
    const clean = sanitizeArchiveRefComponent(candidate);
    if (clean) prefixes.add(clean);
  }
  if (prefixes.size === 0) return null;

  // In git for-each-ref, the last --sort key is the primary key: newest committerdate first,
  // with lexicographically descending refname as deterministic tiebreaker for sub-second timestamps.
  const listRes = await runSafeGit(repoTopLevel, [
    'for-each-ref',
    '--sort=-refname',
    '--sort=-committerdate',
    '--format=%(refname)%09%(objectname)',
    ARCHIVE_REF_PREFIX,
  ]);
  if (!listRes.ok) return null;

  const lines = listRes.stdout
    .toString('utf8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  let fallbackMatch: { ref: string; head: string } | null = null;
  for (const line of lines) {
    const tabIdx = line.indexOf('\t');
    if (tabIdx <= 0) continue;
    const ref = line.slice(0, tabIdx);
    const sha = line.slice(tabIdx + 1).trim();
    if (!ref.startsWith(ARCHIVE_REF_PREFIX) || !FULL_GIT_SHA_RE.test(sha)) continue;
    const leafName = ref.slice(ARCHIVE_REF_PREFIX.length);
    for (const prefix of prefixes) {
      if (!leafName.startsWith(`${prefix}-`)) continue;
      const suffix = leafName.slice(prefix.length + 1);
      if (ARCHIVE_TIMESTAMP_SUFFIX_RE.test(suffix)) {
        const verifiedSha = await runSafeGit(repoTopLevel, [
          'rev-parse',
          '--verify',
          '--end-of-options',
          `${ref}^{commit}`,
        ]);
        const head = verifiedSha.ok ? verifiedSha.stdout.toString('utf8').trim() : '';
        if (FULL_GIT_SHA_RE.test(head)) return { ref, head };
      } else if (!fallbackMatch && ARCHIVE_COMPAT_SUFFIX_RE.test(suffix)) {
        fallbackMatch = { ref, head: sha };
      }
    }
  }

  if (fallbackMatch) {
    const verifiedSha = await runSafeGit(repoTopLevel, [
      'rev-parse',
      '--verify',
      '--end-of-options',
      `${fallbackMatch.ref}^{commit}`,
    ]);
    const head = verifiedSha.ok ? verifiedSha.stdout.toString('utf8').trim() : '';
    if (FULL_GIT_SHA_RE.test(head)) return { ref: fallbackMatch.ref, head };
  }
  return null;
}

async function verifyRetainedBranchTarget(
  actorId: string,
  rawRepoInput: string,
  branchInput: string,
  controlledRoots: readonly string[],
  cacheKey: string,
  bypassCache: boolean,
  opts: { worktreeName?: string | null; archiveOnlyWhenBranchMissing?: boolean } = {},
): Promise<VerifiedWorktreeTarget | null> {
  const worktreeName = opts.worktreeName;
  const archiveOnlyWhenBranchMissing = opts.archiveOnlyWhenBranchMissing === true;
  const rawRepo = rawRepoInput.trim();
  const branch = branchInput.trim();
  if (!rawRepo || !branch) return null;
  if (!path.isAbsolute(rawRepo)) return null;
  if (!SAFE_BRANCH_NAME_RE.test(branch)) return null;
  if (isForbiddenUploadRootPath(rawRepo) || isSensitiveFilePath(rawRepo).blocked) return null;

  const enclosingRepoRoots = collectAuthorizedEnclosingRepoRoots(controlledRoots);
  const repoReal = safeRealpath(rawRepo);
  if (!repoReal) return null;
  if (!isControlledGitRepo(repoReal, controlledRoots, enclosingRepoRoots)) return null;

  let repoStat: fs.Stats;
  try {
    repoStat = fs.lstatSync(repoReal);
  } catch {
    return null;
  }

  if (!bypassCache) {
    const cached = verifyWorktreeCache.get(cacheKey);
    if (
      cached &&
      cached.wtGitDir === null &&
      cached.repoDev === repoStat.dev &&
      cached.repoIno === repoStat.ino &&
      cached.repoHeadVal === readTinyGitRefSync(path.join(cached.result.repoCommonDir, 'HEAD')) &&
      cached.branchRefVal === readTinyGitRefSync(branchRefFilePath(cached.result.repoCommonDir, cached.result.branch)) &&
      cached.targetRefVal === readTinyGitRefSync(branchRefFilePath(cached.result.repoCommonDir, cached.result.target)) &&
      cached.refsHeadsSig === statFileSignatureSync(path.join(cached.result.repoCommonDir, 'refs', 'heads')) &&
      cached.packedRefsSig === statFileSignatureSync(path.join(cached.result.repoCommonDir, 'packed-refs')) &&
      cached.repoLogsHeadSig === statFileSignatureSync(path.join(cached.result.repoCommonDir, 'logs', 'HEAD')) &&
      cached.archiveRefVal ===
        (cached.archiveRef
          ? readTinyGitRefSync(path.join(cached.result.repoCommonDir, ...cached.archiveRef.split('/')))
          : '') &&
      cached.archiveDirSig === statFileSignatureSync(path.join(cached.result.repoCommonDir, 'refs', 'leaf', 'archive'))
    ) {
      verifyWorktreeCache.delete(cacheKey);
      verifyWorktreeCache.set(cacheKey, cached);
      return cached.result;
    }
  }

  const repoLocRes = await runSafeGit(repoReal, [
    'rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir',
  ]);
  if (!repoLocRes.ok) return null;
  const [repoTopRaw, repoCommonRaw] = repoLocRes.stdout.toString('utf8').trim().split(/\r?\n/);
  if (!repoTopRaw || !repoCommonRaw) return null;
  const repoTopLevel = safeRealpath(repoTopRaw);
  const repoCommonDir = safeRealpath(repoCommonRaw);
  if (!repoTopLevel || !repoCommonDir) return null;
  if (!isControlledGitRepo(repoTopLevel, controlledRoots, enclosingRepoRoots)) return null;

  const [branchFmtRes, branchShaRes, targetInfo] = await Promise.all([
    runSafeGit(repoTopLevel, ['check-ref-format', '--branch', branch]),
    runSafeGit(repoTopLevel, ['rev-parse', '--verify', '--end-of-options', `refs/heads/${branch}^{commit}`]),
    resolveTargetBranch(repoTopLevel),
  ]);
  if (!branchFmtRes.ok || !targetInfo) return null;
  if (branch === targetInfo.target) return null;

  let head = branchShaRes.ok ? branchShaRes.stdout.toString('utf8').trim() : '';
  let archiveRef: string | null = null;
  if (archiveOnlyWhenBranchMissing) {
    // Only fall back to archive refs once both the worktree directory and
    // refs/heads/<branch> have been cleaned up.
    if (FULL_GIT_SHA_RE.test(head)) return null;
    const archiveMatch = await resolveLatestArchiveRefForActor(repoTopLevel, actorId, worktreeName);
    if (!archiveMatch) return null;
    head = archiveMatch.head;
    archiveRef = archiveMatch.ref;
  } else if (!FULL_GIT_SHA_RE.test(head)) {
    const archiveMatch = await resolveLatestArchiveRefForActor(repoTopLevel, actorId, worktreeName);
    if (!archiveMatch) return null;
    head = archiveMatch.head;
    archiveRef = archiveMatch.ref;
  }

  const mergeBaseRes = await runSafeGit(repoTopLevel, ['merge-base', targetInfo.targetHead, head]);
  if (!mergeBaseRes.ok) return null;
  const base = mergeBaseRes.stdout.toString('utf8').trim();
  if (!FULL_GIT_SHA_RE.test(base)) return null;

  // Hide retained branch once it has no unmerged commits (empty or already merged into target).
  const countRes = await runSafeGit(repoTopLevel, [
    'rev-list', '--count', '--end-of-options', `${base}..${head}`, '--',
  ]);
  const commits = countRes.ok
    ? Math.max(0, Number.parseInt(countRes.stdout.toString('utf8').trim(), 10) || 0)
    : 0;
  if (commits <= 0) return null;

  const verified: VerifiedWorktreeTarget = {
    actorId,
    rawRepo,
    rawWorktree: null,
    repoTopLevel,
    repoCommonDir,
    worktreeReal: null,
    branch,
    target: targetInfo.target,
    targetHead: targetInfo.targetHead,
    targetCheckedOut: targetInfo.targetCheckedOut,
    head,
    base,
    worktreeRemoved: true,
  };
  setLruEntry(
    verifyWorktreeCache,
    cacheKey,
    {
      expiresAt: Date.now() + VERIFY_WORKTREE_CACHE_TTL_MS,
      repoDev: repoStat.dev,
      repoIno: repoStat.ino,
      wtDev: null,
      wtIno: null,
      wtGitDir: null,
      repoHeadVal: readTinyGitRefSync(path.join(repoCommonDir, 'HEAD')),
      wtHeadVal: '',
      branchRefVal: readTinyGitRefSync(branchRefFilePath(repoCommonDir, branch)),
      targetRefVal: readTinyGitRefSync(branchRefFilePath(repoCommonDir, targetInfo.target)),
      refsHeadsSig: statFileSignatureSync(path.join(repoCommonDir, 'refs', 'heads')),
      packedRefsSig: statFileSignatureSync(path.join(repoCommonDir, 'packed-refs')),
      wtIndexSig: '',
      archiveRef,
      archiveRefVal: archiveRef
        ? readTinyGitRefSync(path.join(repoCommonDir, ...archiveRef.split('/')))
        : '',
      archiveDirSig: statFileSignatureSync(path.join(repoCommonDir, 'refs', 'leaf', 'archive')),
      repoLogsHeadSig: statFileSignatureSync(path.join(repoCommonDir, 'logs', 'HEAD')),
      wtLogsHeadSig: '',
      result: verified,
    },
    MAX_VERIFY_WORKTREE_CACHE_ENTRIES,
  );
  return verified;
}

export async function verifyActorWorktree(
  actor: CandidateActorWorktreeRow,
  controlledRoots: readonly string[],
  env: NodeJS.ProcessEnv,
  opts: { bypassCache?: boolean } = {},
): Promise<VerifiedWorktreeTarget | null> {
  if (controlledRoots.length === 0) return null;
  const binding = parseActorWorkspaceBindingJson(actor.workspace_json);
  if (!binding) return null;
  const bypassCache = opts.bypassCache === true;
  const rootsKey = controlledRoots.join('\0');
  if (binding.kind !== 'worktree') {
    if (!binding.retainedBranch) return null;
    const retainedKey = `ret\0${actor.id}\0${binding.retainedBranch.repo.trim()}\0${binding.retainedBranch.branch.trim()}\0${rootsKey}`;
    return verifyRetainedBranchTarget(
      actor.id,
      binding.retainedBranch.repo,
      binding.retainedBranch.branch,
      controlledRoots,
      retainedKey,
      bypassCache,
    );
  }

  const rawRepo = binding.repo.trim();
  const rawWorktree = binding.root.trim();
  const branch = binding.branch.trim();
  if (!rawRepo || !rawWorktree || !branch) return null;
  if (!path.isAbsolute(rawRepo) || !path.isAbsolute(rawWorktree)) return null;
  if (!SAFE_BRANCH_NAME_RE.test(branch)) return null;
  if (isForbiddenUploadRootPath(rawRepo) || isSensitiveFilePath(rawRepo).blocked) return null;
  if (!isManagedWorktreePath(rawWorktree, env)) return null;

  let wtStat: fs.Stats;
  try {
    wtStat = fs.lstatSync(rawWorktree);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      const archiveKey = `arch\0${actor.id}\0${rawRepo}\0${branch}\0${rootsKey}`;
      return verifyRetainedBranchTarget(
        actor.id,
        rawRepo,
        branch,
        controlledRoots,
        archiveKey,
        bypassCache,
        {
          worktreeName: path.basename(rawWorktree),
          archiveOnlyWhenBranchMissing: true,
        },
      );
    }
    return null;
  }
  if (!wtStat.isDirectory() || wtStat.isSymbolicLink()) return null;

  const enclosingRepoRoots = collectAuthorizedEnclosingRepoRoots(controlledRoots);
  const repoReal = safeRealpath(rawRepo);
  const worktreeReal = safeRealpath(rawWorktree);
  if (!repoReal || !worktreeReal || repoReal === worktreeReal) return null;
  if (!isControlledGitRepo(repoReal, controlledRoots, enclosingRepoRoots)) return null;

  let repoStat: fs.Stats;
  try {
    repoStat = fs.lstatSync(repoReal);
  } catch {
    return null;
  }

  const cacheKey = `wt\0${actor.id}\0${rawWorktree}\0${rawRepo}\0${branch}\0${rootsKey}`;
  if (!bypassCache) {
    const cached = verifyWorktreeCache.get(cacheKey);
    if (
      cached &&
      cached.wtGitDir !== null &&
      cached.repoDev === repoStat.dev &&
      cached.repoIno === repoStat.ino &&
      cached.wtDev === wtStat.dev &&
      cached.wtIno === wtStat.ino &&
      cached.result.worktreeReal === worktreeReal &&
      cached.repoHeadVal === readTinyGitRefSync(path.join(cached.result.repoCommonDir, 'HEAD')) &&
      cached.wtHeadVal === readTinyGitRefSync(path.join(cached.wtGitDir, 'HEAD')) &&
      cached.branchRefVal === readTinyGitRefSync(branchRefFilePath(cached.result.repoCommonDir, cached.result.branch)) &&
      cached.targetRefVal === readTinyGitRefSync(branchRefFilePath(cached.result.repoCommonDir, cached.result.target)) &&
      cached.refsHeadsSig === statFileSignatureSync(path.join(cached.result.repoCommonDir, 'refs', 'heads')) &&
      cached.packedRefsSig === statFileSignatureSync(path.join(cached.result.repoCommonDir, 'packed-refs')) &&
      cached.repoLogsHeadSig === statFileSignatureSync(path.join(cached.result.repoCommonDir, 'logs', 'HEAD')) &&
      cached.wtLogsHeadSig === statFileSignatureSync(path.join(cached.wtGitDir, 'logs', 'HEAD')) &&
      cached.wtIndexSig === statFileSignatureSync(path.join(cached.wtGitDir, 'index'))
    ) {
      verifyWorktreeCache.delete(cacheKey);
      verifyWorktreeCache.set(cacheKey, cached);
      return cached.result;
    }
  }

  const repoLocRes = await runSafeGit(repoReal, [
    'rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir',
  ]);
  if (!repoLocRes.ok) return null;
  const [repoTopRaw, repoCommonRaw] = repoLocRes.stdout.toString('utf8').trim().split(/\r?\n/);
  if (!repoTopRaw || !repoCommonRaw) return null;
  const repoTopLevel = safeRealpath(repoTopRaw);
  const repoCommonDir = safeRealpath(repoCommonRaw);
  if (!repoTopLevel || !repoCommonDir) return null;
  if (worktreeReal === repoTopLevel) return null;
  if (!isControlledGitRepo(repoTopLevel, controlledRoots, enclosingRepoRoots)) return null;

  const [wtLocRes, wtListRes, branchFmtRes] = await Promise.all([
    runSafeGit(worktreeReal, ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir', '--git-dir']),
    runSafeGit(repoTopLevel, ['worktree', 'list', '--porcelain']),
    runSafeGit(repoTopLevel, ['check-ref-format', '--branch', branch]),
  ]);
  if (!wtLocRes.ok || !wtListRes.ok || !branchFmtRes.ok) {
    return null;
  }

  const [wtTopRaw, wtCommonRaw, wtGitDirRaw] = wtLocRes.stdout.toString('utf8').trim().split(/\r?\n/);
  if (!wtTopRaw || !wtCommonRaw || !wtGitDirRaw) return null;
  const wtTopReal = safeRealpath(wtTopRaw);
  const wtCommonReal = safeRealpath(wtCommonRaw);
  const wtGitDirReal = safeRealpath(wtGitDirRaw);
  if (!wtTopReal || !wtCommonReal || !wtGitDirReal) return null;
  if (wtTopReal !== worktreeReal) return null;
  if (wtCommonReal !== repoCommonDir) return null;
  // Linked worktrees always have git-dir distinct from git-common-dir (never the main checkout).
  if (wtGitDirReal === repoCommonDir) return null;

  const registeredWorktrees = parseWorktreeListPorcelain(wtListRes.stdout.toString('utf8'));
  if (registeredWorktrees.indexOf(worktreeReal) <= 0) return null;

  const [branchShaRes, wtSymRes, targetInfo] = await Promise.all([
    runSafeGit(repoTopLevel, ['rev-parse', '--verify', '--end-of-options', `refs/heads/${branch}^{commit}`]),
    runSafeGit(worktreeReal, ['symbolic-ref', '--quiet', 'HEAD']),
    resolveTargetBranch(repoTopLevel),
  ]);
  if (!branchShaRes.ok || !targetInfo) return null;
  const head = branchShaRes.stdout.toString('utf8').trim();
  if (!FULL_GIT_SHA_RE.test(head)) return null;
  if (branch === targetInfo.target) return null;

  if (wtSymRes.ok) {
    if (wtSymRes.stdout.toString('utf8').trim() !== `refs/heads/${branch}`) return null;
  } else {
    const wtHeadRes = await runSafeGit(worktreeReal, [
      'rev-parse', '--verify', '--end-of-options', 'HEAD^{commit}',
    ]);
    if (!wtHeadRes.ok || wtHeadRes.stdout.toString('utf8').trim() !== head) return null;
  }

  const mergeBaseRes = await runSafeGit(repoTopLevel, ['merge-base', targetInfo.targetHead, head]);
  if (!mergeBaseRes.ok) return null;
  const base = mergeBaseRes.stdout.toString('utf8').trim();
  if (!FULL_GIT_SHA_RE.test(base)) return null;

  const verified: VerifiedWorktreeTarget = {
    actorId: actor.id,
    rawRepo,
    rawWorktree,
    repoTopLevel,
    repoCommonDir,
    worktreeReal,
    branch,
    target: targetInfo.target,
    targetHead: targetInfo.targetHead,
    targetCheckedOut: targetInfo.targetCheckedOut,
    head,
    base,
    worktreeRemoved: false,
  };
  setLruEntry(
    verifyWorktreeCache,
    cacheKey,
    {
      expiresAt: Date.now() + VERIFY_WORKTREE_CACHE_TTL_MS,
      repoDev: repoStat.dev,
      repoIno: repoStat.ino,
      wtDev: wtStat.dev,
      wtIno: wtStat.ino,
      wtGitDir: wtGitDirReal,
      repoHeadVal: readTinyGitRefSync(path.join(repoCommonDir, 'HEAD')),
      wtHeadVal: readTinyGitRefSync(path.join(wtGitDirReal, 'HEAD')),
      branchRefVal: readTinyGitRefSync(branchRefFilePath(repoCommonDir, branch)),
      targetRefVal: readTinyGitRefSync(branchRefFilePath(repoCommonDir, targetInfo.target)),
      refsHeadsSig: statFileSignatureSync(path.join(repoCommonDir, 'refs', 'heads')),
      packedRefsSig: statFileSignatureSync(path.join(repoCommonDir, 'packed-refs')),
      wtIndexSig: statFileSignatureSync(path.join(wtGitDirReal, 'index')),
      archiveRef: null,
      archiveRefVal: '',
      archiveDirSig: '',
      repoLogsHeadSig: statFileSignatureSync(path.join(repoCommonDir, 'logs', 'HEAD')),
      wtLogsHeadSig: statFileSignatureSync(path.join(wtGitDirReal, 'logs', 'HEAD')),
      result: verified,
    },
    MAX_VERIFY_WORKTREE_CACHE_ENTRIES,
  );
  return verified;
}

const POSIX_HOST_ABS_PATH_RE =
  /(?<![A-Za-z0-9+.-]:\/\/)(?<![A-Za-z0-9_./-])\/(?:Users|home|root|srv|opt|var|private|etc|mnt|Volumes|tmp)\/[^\s'"`<>|;,)}\]]+/g;
const WINDOWS_HOST_ABS_PATH_RE =
  /\b[A-Za-z]:\\(?:Users|Windows|Program Files(?: \(x86\))?|ProgramData|Temp|tmp)\\[^\s'"`<>|;,)}\]]+/gi;
const GENERIC_TMP_ROOTS = new Set(['/', '/tmp', '/var/tmp', '/private/tmp', '/private/var/tmp']);

export function redactDiffPatch(rawPatch: string, knownRoots: readonly string[]): string {
  if (!rawPatch) return '';
  // Strip exactly one marker in hunks. A deleted CLI flag can itself look
  // like a file header, and a typechange may start another diff section.
  let inHunk = false;
  const markers: string[] = [];
  let out = rawPatch.split('\n').map((line, i) => {
    if (line.startsWith('diff --git ')) inHunk = false;
    if (line.startsWith('@@ ')) inHunk = true;
    if (!inHunk || !/^[+ -]/.test(line)) return line;
    markers[i] = line[0]!;
    return line.slice(1);
  }).join('\n');

  out = out.replace(POSIX_HOST_ABS_PATH_RE, '[REDACTED_PATH]');
  out = out.replace(WINDOWS_HOST_ABS_PATH_RE, '[REDACTED_PATH]');

  const uniqueRoots = Array.from(
    new Set(
      knownRoots
        .map((r) => r.trim().replace(/[\\/]+$/, ''))
        .filter((r) => r.length >= 2 && !GENERIC_TMP_ROOTS.has(r.toLowerCase())),
    ),
  ).sort((a, b) => b.length - a.length);

  for (const root of uniqueRoots) {
    if (out.includes(root)) out = out.split(root).join('[REDACTED_PATH]');
    const posixVariant = root.replace(/\\/g, '/');
    if (posixVariant !== root && out.includes(posixVariant)) {
      out = out.split(posixVariant).join('[REDACTED_PATH]');
    }
  }

  if (!markers.length) {
    // Untracked previews are intentionally just `+` lines without a unified
    // diff header. Treat that shape as a patch so empty assignments remain
    // line-local during secret redaction.
    const plainLines = out.split('\n');
    if (plainLines.every((line) => line.length === 0 || line.startsWith('+'))) {
      const plainMarkers = plainLines.map((line) => line[0] ?? '');
      const plainText = plainLines.map((line) => line.slice(1)).join('\n');
      const hadCrlf = plainText.split('\n').map((line) => line.endsWith('\r'));
      const redactedLines = redactSecrets(plainText.replace(/\r(?=\n|$)/g, ''), { preserveLines: true }).split('\n');
      return redactedLines
        .map((line, i) => (plainMarkers[i] ?? '') + maskSecretText(line) + (hadCrlf[i] ? '\r' : ''))
        .join('\n');
    }
    return maskSecretText(redactSecrets(out));
  }
  // Secret assignment scanning treats `\r` as whitespace. Remove CRs while
  // redacting each logical line, then put the original CRLF boundaries back.
  const hadCrlf = out.split('\n').map((line) => line.endsWith('\r'));
  const redactedLines = redactSecrets(out.replace(/\r(?=\n|$)/g, ''), { preserveLines: true }).split('\n');
  return redactedLines
    .map((line, i) => (markers[i] ?? '') + maskSecretText(line) + (hadCrlf[i] ? '\r' : ''))
    .join('\n');
}

export function enforcePatchLimits(
  text: string,
  initialTruncated: boolean,
  initialReason: IssueDiffPatchReason,
): { patch: string; truncated: boolean; reason: IssueDiffPatchReason } {
  let patch = text;
  let truncated = initialTruncated;
  let reason = initialReason;

  const lines = patch.split('\n');
  const effectiveLineCount = patch.endsWith('\n') ? lines.length - 1 : lines.length;
  const maxPatchLines = lines[0]?.startsWith('@@ -0,0 +1,') ? ISSUE_DIFF_MAX_PATCH_LINES + 1 : ISSUE_DIFF_MAX_PATCH_LINES;
  if (effectiveLineCount > maxPatchLines) {
    patch = `${lines.slice(0, maxPatchLines).join('\n')}\n`;
    truncated = true;
    reason = 'line_limit';
  }

  if (Buffer.byteLength(patch, 'utf8') > ISSUE_DIFF_MAX_PATCH_BYTES) {
    const buf = Buffer.from(patch, 'utf8').subarray(0, ISSUE_DIFF_MAX_PATCH_BYTES);
    let str = buf.toString('utf8');
    if (str.endsWith('\uFFFD')) str = str.slice(0, -1);
    const lastNl = str.lastIndexOf('\n');
    patch = lastNl > 0 ? str.slice(0, lastNl + 1) : str;
    truncated = true;
    reason = 'size_limit';
  }

  return { patch, truncated, reason };
}

export function isolateTargetFilePatch(
  rawPatch: string,
  target: { oldPath: string | null; path: string },
): string {
  if (!rawPatch.includes('\ndiff --git ')) return rawPatch;
  const sections = rawPatch.split(/(?=^diff --git )/m).filter(Boolean);
  if (sections.length <= 1) return rawPatch;
  const expectedOld = target.oldPath ?? target.path;
  const expectedNew = target.path;
  const matched: string[] = [];
  for (const sec of sections) {
    const nl = sec.indexOf('\n');
    const firstLine = nl === -1 ? sec : sec.slice(0, nl);
    if (
      firstLine === `diff --git a/${expectedOld} b/${expectedNew}` ||
      firstLine === `diff --git "a/${expectedOld}" "b/${expectedNew}"`
    ) {
      matched.push(sec);
    }
  }
  return matched.length > 0 ? matched.join('') : (sections[0] ?? '');
}

export function parseWorkspaceFilePatch(
  stdout: Buffer,
  target: { pathBytes: Buffer; oldPath: string | null; path: string },
): { rawText: string; reason: IssueDiffPatchReason } {
  // A typechange can emit a deletion hunk large enough to truncate the
  // subsequent addition. Read both modes from the same Git invocation,
  // before the double NUL separating --raw -z records from patch text.
  const end = stdout.indexOf('\0\0');
  const entries = end < 0 ? [] : parseGitDiffRawZ(stdout.subarray(0, end));
  const entry = entries.find(e => e.pathBytes.equals(target.pathBytes));
  if (!entry) return { rawText: '', reason: 'unsafe' };
  if (entry.oldMode === '120000' || entry.newMode === '120000') return { rawText: '', reason: 'symlink' };

  const patch = stdout.subarray(end + 2).toString('utf8');
  const rawText = entries.length === 1 ? patch : isolateTargetFilePatch(patch, target);
  if (entry.oldMode === '160000' || entry.newMode === '160000') return { rawText, reason: 'submodule' };
  if (rawText.includes('\nBinary files ')) return { rawText: '', reason: 'binary' };
  return { rawText, reason: null };
}

function isZeroGitSha(sha: string): boolean {
  return /^0+$/.test(sha);
}

function shortGitSha(sha: string): string {
  return sha.slice(0, 7);
}

function sanitizeDiffHeaderPath(relPath: string): string {
  return relPath.replace(/\r/g, '\\r').replace(/\n/g, '\\n');
}

function buildSubmodulePointerPatch(target: {
  oldMode: string;
  newMode: string;
  oldSha: string;
  newSha: string;
  status: IssueDiffFileStatus;
  oldPath: string | null;
  path: string;
}): string {
  const dispOld = sanitizeDiffHeaderPath(target.oldPath ?? target.path);
  const dispNew = sanitizeDiffHeaderPath(target.path);
  const lines: string[] = [`diff --git a/${dispOld} b/${dispNew}`];
  if (target.oldMode === '000000') {
    lines.push(`new file mode ${target.newMode}`);
  } else if (target.newMode === '000000') {
    lines.push(`deleted file mode ${target.oldMode}`);
  }
  if (target.status === 'renamed' && target.oldPath) {
    lines.push(`rename from ${dispOld}`);
    lines.push(`rename to ${dispNew}`);
  } else if (target.status === 'copied' && target.oldPath) {
    lines.push(`copy from ${dispOld}`);
    lines.push(`copy to ${dispNew}`);
  }
  const sameMode =
    target.oldMode !== '000000' && target.newMode !== '000000' && target.oldMode === target.newMode;
  if (target.oldSha !== target.newSha || target.oldMode === '000000' || target.newMode === '000000') {
    lines.push(
      `index ${shortGitSha(target.oldSha)}..${shortGitSha(target.newSha)}${sameMode ? ` ${target.newMode}` : ''}`,
    );
    lines.push(target.oldMode === '000000' ? '--- /dev/null' : `--- a/${dispOld}`);
    lines.push(target.newMode === '000000' ? '+++ /dev/null' : `+++ b/${dispNew}`);
    if (target.oldMode === '000000') {
      lines.push('@@ -0,0 +1 @@');
      lines.push(`+Subproject commit ${target.newSha}`);
    } else if (target.newMode === '000000') {
      lines.push('@@ -1 +0,0 @@');
      lines.push(`-Subproject commit ${target.oldSha}`);
    } else {
      lines.push('@@ -1 +1 @@');
      lines.push(`-Subproject commit ${target.oldSha}`);
      lines.push(`+Subproject commit ${target.newSha}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

function buildSingleSideBlobPatch(
  side: 'added' | 'deleted',
  meta: { oldMode: string; newMode: string; oldSha: string; newSha: string; oldPath: string | null; path: string },
  content: Buffer,
  truncated: boolean,
): { binary: true } | { binary: false; patch: string } {
  if (content.includes(0)) return { binary: true };
  const dispPath = sanitizeDiffHeaderPath(side === 'deleted' ? (meta.oldPath ?? meta.path) : meta.path);
  const lines: string[] = [
    `diff --git a/${dispPath} b/${dispPath}`,
    side === 'added' ? `new file mode ${meta.newMode}` : `deleted file mode ${meta.oldMode}`,
    `index ${shortGitSha(meta.oldSha)}..${shortGitSha(meta.newSha)}`,
  ];
  if (content.length === 0) {
    return { binary: false, patch: `${lines.join('\n')}\n` };
  }
  const text = content.toString('utf8');
  const hasTrailingNewline = text.endsWith('\n');
  const rawLines = hasTrailingNewline ? text.slice(0, -1).split('\n') : text.split('\n');
  const prefix = side === 'added' ? '+' : '-';
  lines.push(side === 'added' ? '--- /dev/null' : `--- a/${dispPath}`);
  lines.push(side === 'added' ? `+++ b/${dispPath}` : '+++ /dev/null');
  lines.push(
    side === 'added'
      ? `@@ -0,0 +1,${rawLines.length} @@`
      : `@@ -1,${rawLines.length} +0,0 @@`,
  );
  for (const line of rawLines) {
    lines.push(`${prefix}${line}`);
  }
  if (!hasTrailingNewline && !truncated) {
    lines.push('\\ No newline at end of file');
  }
  return { binary: false, patch: `${lines.join('\n')}\n` };
}

export interface ObjectBackedPatchTarget {
  oldMode: string;
  newMode: string;
  oldSha: string;
  newSha: string;
  status: IssueDiffFileStatus;
  oldPath: string | null;
  path: string;
}

export interface ObjectBackedPatchResult {
  rawText: string;
  truncatedBytes: boolean;
  truncatedLines: boolean;
  timedOut: boolean;
  reasonOverride: IssueDiffPatchReason;
}

async function readSingleSideBlobPatch(
  repoDir: string,
  side: 'added' | 'deleted',
  target: ObjectBackedPatchTarget,
): Promise<ObjectBackedPatchResult> {
  const sha = side === 'added' ? target.newSha : target.oldSha;
  if (!FULL_GIT_SHA_RE.test(sha) || isZeroGitSha(sha)) {
    return { rawText: '', truncatedBytes: false, truncatedLines: false, timedOut: false, reasonOverride: 'unsafe' };
  }
  const blobRes = await runSafeGit(repoDir, ['cat-file', 'blob', sha], {
    timeoutMs: ISSUE_DIFF_GIT_TIMEOUT_MS,
    maxBytes: ISSUE_DIFF_MAX_PATCH_BYTES + 1,
    maxLines: ISSUE_DIFF_MAX_PATCH_LINES + 1,
  });
  if (blobRes.timedOut) {
    return { rawText: '', truncatedBytes: false, truncatedLines: false, timedOut: true, reasonOverride: 'timeout' };
  }
  if (!blobRes.ok && !blobRes.truncatedBytes && !blobRes.truncatedLines) {
    return { rawText: '', truncatedBytes: false, truncatedLines: false, timedOut: false, reasonOverride: 'unsafe' };
  }
  // Detect binary bytes before dropping a truncated final line. A NUL after
  // the last complete newline must still classify the object as binary.
  const built = buildSingleSideBlobPatch(
    side,
    target,
    blobRes.stdout.includes(0)
      ? blobRes.stdout
      : dropIncompleteTrailingLine(blobRes.stdout, blobRes.truncatedBytes || blobRes.truncatedLines),
    blobRes.truncatedBytes || blobRes.truncatedLines,
  );
  if (built.binary) {
    return { rawText: '', truncatedBytes: false, truncatedLines: false, timedOut: false, reasonOverride: 'binary' };
  }
  return {
    rawText: built.patch,
    truncatedBytes: blobRes.truncatedBytes,
    truncatedLines: blobRes.truncatedLines,
    timedOut: false,
    reasonOverride: null,
  };
}

/**
 * Reads a single-file unified diff directly from Git object SHAs (without passing
 * raw non-UTF-8 path bytes through Node's UTF-8-encoded argv).
 */
export async function readObjectBackedFilePatch(
  repoDir: string,
  target: ObjectBackedPatchTarget,
): Promise<ObjectBackedPatchResult> {
  if (target.oldMode === '120000' || target.newMode === '120000') {
    return { rawText: '', truncatedBytes: false, truncatedLines: false, timedOut: false, reasonOverride: 'symlink' };
  }

  const oldIsSub = target.oldMode === '160000';
  const newIsSub = target.newMode === '160000';
  if (oldIsSub || newIsSub) {
    if ((oldIsSub || target.oldMode === '000000') && (newIsSub || target.newMode === '000000')) {
      return {
        rawText: buildSubmodulePointerPatch(target),
        truncatedBytes: false,
        truncatedLines: false,
        timedOut: false,
        reasonOverride: 'submodule',
      };
    }
    // Typechange between a regular file and a submodule gitlink.
    const zeroSha = '0'.repeat(Math.max(target.oldSha.length, target.newSha.length, 40));
    if (oldIsSub) {
      const subPatch = buildSubmodulePointerPatch({
        ...target,
        newMode: '000000',
        newSha: zeroSha,
        status: 'deleted',
      });
      const blobPart = await readSingleSideBlobPatch(repoDir, 'added', {
        ...target,
        oldMode: '000000',
        oldSha: zeroSha,
        status: 'added',
      });
      if (blobPart.timedOut || blobPart.reasonOverride === 'unsafe') return blobPart;
      const disp = sanitizeDiffHeaderPath(target.path);
      const second = blobPart.reasonOverride === 'binary'
        ? `diff --git a/${disp} b/${disp}\nnew file mode ${target.newMode}\nBinary files /dev/null and b/${disp} differ\n`
        : blobPart.rawText;
      return {
        rawText: `${subPatch}${second}`,
        truncatedBytes: blobPart.truncatedBytes,
        truncatedLines: blobPart.truncatedLines,
        timedOut: false,
        reasonOverride: 'submodule',
      };
    }
    const blobPart = await readSingleSideBlobPatch(repoDir, 'deleted', {
      ...target,
      newMode: '000000',
      newSha: zeroSha,
      status: 'deleted',
    });
    if (blobPart.timedOut || blobPart.reasonOverride === 'unsafe') return blobPart;
    const subPatch = buildSubmodulePointerPatch({
      ...target,
      oldMode: '000000',
      oldSha: zeroSha,
      status: 'added',
    });
    const disp = sanitizeDiffHeaderPath(target.oldPath ?? target.path);
    const first = blobPart.reasonOverride === 'binary'
      ? `diff --git a/${disp} b/${disp}\ndeleted file mode ${target.oldMode}\nBinary files a/${disp} and /dev/null differ\n`
      : blobPart.rawText;
    return {
      rawText: `${first}${subPatch}`,
      truncatedBytes: blobPart.truncatedBytes,
      truncatedLines: blobPart.truncatedLines,
      timedOut: false,
      reasonOverride: 'submodule',
    };
  }

  const oldZero = target.oldMode === '000000' || isZeroGitSha(target.oldSha);
  const newZero = target.newMode === '000000' || isZeroGitSha(target.newSha);
  if (oldZero && !newZero) {
    return readSingleSideBlobPatch(repoDir, 'added', target);
  }
  if (!oldZero && newZero) {
    return readSingleSideBlobPatch(repoDir, 'deleted', target);
  }
  if (!FULL_GIT_SHA_RE.test(target.oldSha) || !FULL_GIT_SHA_RE.test(target.newSha)) {
    return { rawText: '', truncatedBytes: false, truncatedLines: false, timedOut: false, reasonOverride: 'unsafe' };
  }

  const dispOld = sanitizeDiffHeaderPath(target.oldPath ?? target.path);
  const dispNew = sanitizeDiffHeaderPath(target.path);
  const metaLines: string[] = [`diff --git a/${dispOld} b/${dispNew}`];
  if (target.oldMode && target.newMode && target.oldMode !== target.newMode) {
    metaLines.push(`old mode ${target.oldMode}`);
    metaLines.push(`new mode ${target.newMode}`);
  }
  if (target.status === 'renamed' && target.oldPath) {
    metaLines.push(`rename from ${dispOld}`);
    metaLines.push(`rename to ${dispNew}`);
  } else if (target.status === 'copied' && target.oldPath) {
    metaLines.push(`copy from ${dispOld}`);
    metaLines.push(`copy to ${dispNew}`);
  }

  if (target.oldSha === target.newSha) {
    return {
      rawText: `${metaLines.join('\n')}\n`,
      truncatedBytes: false,
      truncatedLines: false,
      timedOut: false,
      reasonOverride: null,
    };
  }

  const diffRes = await runSafeGit(
    repoDir,
    ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--unified=3', target.oldSha, target.newSha],
    {
      timeoutMs: ISSUE_DIFF_GIT_TIMEOUT_MS,
      maxBytes: ISSUE_DIFF_MAX_PATCH_BYTES + 1,
      maxLines: ISSUE_DIFF_MAX_PATCH_LINES + 1,
      neutralizeDrivers: true,
    },
  );
  if (diffRes.timedOut) {
    return { rawText: '', truncatedBytes: false, truncatedLines: false, timedOut: true, reasonOverride: 'timeout' };
  }
  if (!diffRes.ok && !diffRes.truncatedBytes && !diffRes.truncatedLines) {
    return { rawText: '', truncatedBytes: false, truncatedLines: false, timedOut: false, reasonOverride: 'unsafe' };
  }

  const rawDiff = dropIncompleteTrailingLine(
    diffRes.stdout,
    diffRes.truncatedBytes || diffRes.truncatedLines,
  ).toString('utf8');
  const header = rawDiff.split('\n@@', 1)[0] ?? '';
  if (/^Binary files /m.test(header)) {
    return { rawText: '', truncatedBytes: false, truncatedLines: false, timedOut: false, reasonOverride: 'binary' };
  }
  const sameMode = target.oldMode && target.oldMode === target.newMode;
  metaLines.push(
    `index ${shortGitSha(target.oldSha)}..${shortGitSha(target.newSha)}${sameMode ? ` ${target.newMode}` : ''}`,
  );
  metaLines.push(`--- a/${dispOld}`);
  metaLines.push(`+++ b/${dispNew}`);
  const hunkIdx = rawDiff.indexOf('\n@@');
  const rawText = hunkIdx !== -1 ? `${metaLines.join('\n')}${rawDiff.slice(hunkIdx)}` : `${metaLines.join('\n')}\n`;
  return {
    rawText,
    truncatedBytes: diffRes.truncatedBytes,
    truncatedLines: diffRes.truncatedLines,
    timedOut: false,
    reasonOverride: null,
  };
}

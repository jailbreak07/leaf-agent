// Zero-TOCTOU O_NOFOLLOW POSIX.1e ACL mask & shared-group permission normalizer for `deliverables/`.
// Used by @leaf/execd (file-tools + delegate rpc-runner) and @leaf/runner (native executeNativeMode)
// so cross-UID shared-group writes never leave ACL_MASK collapsed to r-x / r--.

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { isPathWithinOrEqual } from './paths.ts';

export const DEFAULT_MAX_DELIVERABLES_ENTRIES = 4096;
export const DEFAULT_MAX_DELIVERABLES_DEPTH = 32;

const READ_ONLY_TOOL_RE =
  /^(?:read|view|get|list|ls|dir|glob|grep|ripgrep|rg|find|search|web_search|fetch|cat|head|tail|stat|status|inspect|diff|log|show|describe|check|query|think|plan)(?:$|[_-])/i;

export interface SharedGroupModeOptions {
  /** Override expected owner UID (defaults to `process.geteuid()` on POSIX). */
  ownerUid?: number;
}

export interface NormalizeDeliverablesPathOptions extends SharedGroupModeOptions {
  /** Optional write-scope predicate; when provided, only paths returning true are mutated. */
  isPathAllowed?: (absPath: string) => boolean;
}

export interface NormalizeDeliverablesTreeOptions extends SharedGroupModeOptions {
  /** Optional allowed ancestor root; when provided, `deliverablesRoot` must resolve inside it. */
  allowedRoot?: string;
  /** Hard bound on visited entries (finite integer >= 1, default: 4096). */
  maxEntries?: number;
  /** Hard bound on recursion depth below `deliverablesRoot` (finite integer >= 0, default: 32). */
  maxDepth?: number;
}

export interface NormalizeDeliverablesResult {
  visited: number;
  normalized: number;
  truncated: boolean;
}

export interface DeliverablesToolStartEvent {
  readonly callId?: string;
  readonly toolName?: string;
  readonly writing?: boolean;
  readonly input?: {
    readonly filePath?: string;
    readonly raw?: unknown;
  };
}

export interface DeliverablesToolUpdateEvent {
  readonly callId?: string;
  readonly input?: {
    readonly filePath?: string;
    readonly raw?: unknown;
  };
}

export interface DeliverablesToolEndEvent {
  readonly callId?: string;
  readonly output?: {
    readonly artifacts?: readonly { readonly path?: string }[];
  };
}

export interface DeliverablesTurnTrackerOptions {
  readonly cwd: string;
  readonly allowedRoot: string;
  /** Optional additional allowed roots outside `allowedRoot` (e.g. issue-scoped `rwBinds` deliverables dir). */
  readonly extraAllowedRoots?: readonly string[];
  readonly writableDeliverablesRoots: readonly string[];
  readonly readOnly?: boolean;
  readonly isPathAllowed?: (absPath: string) => boolean;
  readonly ownerUid?: number;
}

export interface DeliverablesTurnTracker {
  onToolStarted(ev: DeliverablesToolStartEvent): void;
  onToolUpdated(ev: DeliverablesToolUpdateEvent): void;
  onToolEnded(ev: DeliverablesToolEndEvent): void;
  sawAnyTool(): boolean;
  sawWritingTool(): boolean;
  flush(opts?: { forceTreePass?: boolean }): Promise<void>;
}

function getEffectiveUid(): number | undefined {
  return typeof process.geteuid === 'function' ? process.geteuid() : undefined;
}

function getDirOpenFlags(): number {
  return (
    fs.constants.O_RDONLY |
    (fs.constants.O_DIRECTORY ?? 0) |
    (fs.constants.O_NOFOLLOW ?? 0)
  );
}

function getFileOpenFlags(): number {
  return (
    fs.constants.O_RDONLY |
    (fs.constants.O_NOFOLLOW ?? 0) |
    (fs.constants.O_NONBLOCK ?? 0)
  );
}

function readLinuxFdRealPath(fd: number): string | null {
  if (process.platform !== 'linux') return null;
  try {
    const target = fs.readlinkSync(`/proc/self/fd/${fd}`);
    return target || null;
  } catch {
    return null;
  }
}

/**
 * Verifies on Linux that an already-opened fd resolves via `/proc/self/fd/${fh.fd}` to the exact
 * expected canonical path strictly within `canonicalRoot` (and is not unlinked/deleted).
 * Eliminates intermediate-directory symlink-swap TOCTOU that `O_NOFOLLOW` alone cannot prevent.
 */
function verifyOpenedHandlePath(
  fh: fsp.FileHandle,
  expectedCanonicalPath: string,
  canonicalRoot: string,
): boolean {
  if (process.platform !== 'linux') return true;
  const fdReal = readLinuxFdRealPath(fh.fd);
  if (fdReal === null) return true; // /proc unavailable: degrade cleanly on restricted runtimes
  if (fdReal.endsWith(' (deleted)')) return false;
  if (!isPathWithinOrEqual(fdReal, canonicalRoot)) return false;
  return fdReal === expectedCanonicalPath;
}

function resolveCanonicalDirFromHandle(fh: fsp.FileHandle, fallbackPath: string): string | null {
  if (process.platform === 'linux') {
    const fdReal = readLinuxFdRealPath(fh.fd);
    if (fdReal !== null) {
      if (fdReal.endsWith(' (deleted)')) return null;
      return fdReal;
    }
  }
  try {
    return fs.realpathSync(fallbackPath);
  } catch {
    return null;
  }
}

/** Returns true when `absPath` is a file/entry residing strictly under a `deliverables` path segment. */
export function isDeliverablesPath(absPath: string): boolean {
  const resolved = path.resolve(absPath);
  return path.dirname(resolved).split(path.sep).includes('deliverables');
}

/** Returns true when `dirPath` is named `deliverables` or resides under a `deliverables` path segment. */
export function isDeliverablesDirOrDescendant(dirPath: string): boolean {
  return path.resolve(dirPath).split(path.sep).includes('deliverables');
}

/**
 * Returns true when `candidatePath` resides inside `rootPath` AND has a `deliverables` path
 * segment at or below `rootPath` (ignoring any unrelated `deliverables` ancestor above `rootPath`).
 */
export function isDeliverablesWithinRoot(candidatePath: string, rootPath: string): boolean {
  const resolvedRoot = path.resolve(rootPath);
  const resolvedCandidate = path.resolve(candidatePath);
  if (!isPathWithinOrEqual(resolvedCandidate, resolvedRoot)) return false;
  if (path.basename(resolvedRoot) === 'deliverables') return true;
  const rel = path.relative(resolvedRoot, resolvedCandidate);
  if (!rel) return false;
  return rel.split(path.sep).includes('deliverables');
}

function nonEmptyString(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

/** Extracts a file path from normalized or raw (OAR/MCP) tool input payloads. */
export function extractToolEventFilePath(
  input?: { readonly filePath?: string; readonly raw?: unknown },
): string | undefined {
  if (!input) return undefined;
  const direct = nonEmptyString(input.filePath);
  if (direct) return direct;
  let raw = input.raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        raw = JSON.parse(trimmed);
      } catch {
        return undefined;
      }
    }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  return (
    nonEmptyString(rec.file_path) ??
    nonEmptyString(rec.filePath) ??
    nonEmptyString(rec.path) ??
    nonEmptyString(rec.Path) ??
    nonEmptyString(rec.TargetFile) ??
    nonEmptyString(rec.AbsolutePath) ??
    undefined
  );
}

/**
 * Classifies whether a tool event may mutate files on disk.
 * Honors explicit `writing` booleans; when `writing` is `undefined` (e.g. OAR drivers),
 * treats known read-only tool names as non-writing and all other/unrecognized tools as potentially writing.
 */
export function isPotentiallyWritingTool(toolName?: string, writing?: boolean): boolean {
  if (writing === true) return true;
  if (writing === false) return false;
  const trimmed = toolName?.trim() || '';
  if (!trimmed) return true;
  const baseName = trimmed.includes('/') ? trimmed.slice(trimmed.lastIndexOf('/') + 1) : trimmed;
  return !READ_ONLY_TOOL_RE.test(baseName);
}

async function applySharedGroupModeToHandle(
  fh: fsp.FileHandle,
  kind: 'dir' | 'file',
  targetGid?: number,
  opts?: SharedGroupModeOptions,
): Promise<boolean> {
  if (process.platform === 'win32') return false;
  let st: fs.Stats;
  try {
    st = await fh.stat();
  } catch {
    return false;
  }
  if (kind === 'dir' ? !st.isDirectory() : !st.isFile() || st.nlink > 1) return false;
  const ownerUid = opts?.ownerUid !== undefined ? opts.ownerUid : getEffectiveUid();
  if (ownerUid !== undefined && st.uid !== ownerUid) return false;

  let chowned = false;
  if (targetGid !== undefined && st.gid !== targetGid) {
    try {
      await fh.chown(-1, targetGid);
      chowned = true;
    } catch {
      // Best-effort: non-root process may not belong to targetGid.
    }
  }

  const curMode = chowned ? (await fh.stat().catch(() => st)).mode : st.mode;
  const permBits = curMode & 0o7777;
  let chmodded = false;
  if (kind === 'dir') {
    const desiredWithSetgid = permBits | 0o2070;
    if (permBits !== desiredWithSetgid) {
      try {
        await fh.chmod(desiredWithSetgid);
        chmodded = true;
      } catch {
        const fallbackNoSetgid = permBits | 0o0070;
        if (permBits !== fallbackNoSetgid) {
          try {
            await fh.chmod(fallbackNoSetgid);
            chmodded = true;
          } catch {
            // Best-effort
          }
        }
      }
    }
  } else {
    const desired = permBits | 0o0060 | ((permBits & 0o100) !== 0 ? 0o010 : 0);
    if (permBits !== desired) {
      try {
        await fh.chmod(desired);
        chmodded = true;
      } catch {
        // Best-effort
      }
    }
  }
  return chowned || chmodded;
}

/**
 * Enforces setgid + `g+rwx` (`0o2070`, fallback `0o0070`) on an already-open directory handle,
 * preserving `other` bits and updating Linux ext4 `ACL_MASK` without path-based chmod/chown TOCTOU.
 * Skips entries not owned by `ownerUid` or already compliant. Returns true when mutated.
 */
export async function applySharedGroupModeToDirHandle(
  fh: fsp.FileHandle,
  targetGid?: number,
  opts?: SharedGroupModeOptions,
): Promise<boolean> {
  return applySharedGroupModeToHandle(fh, 'dir', targetGid, opts);
}

/**
 * Enforces `g+rw` (plus `g+x` when `u+x` is set) on an already-open regular file handle,
 * preserving `other` bits and updating Linux ext4 `ACL_MASK` without path-based chmod/chown TOCTOU.
 * Skips hardlinked files (`st.nlink > 1`), entries not owned by `ownerUid`, or already compliant files.
 */
export async function applySharedGroupModeToFileHandle(
  fh: fsp.FileHandle,
  targetGid?: number,
  opts?: SharedGroupModeOptions,
): Promise<boolean> {
  return applySharedGroupModeToHandle(fh, 'file', targetGid, opts);
}

async function verifyNonSymlinkDir(dirPath: string, canonicalRoot: string): Promise<boolean> {
  let fh: fsp.FileHandle | null = null;
  try {
    fh = await fsp.open(dirPath, getDirOpenFlags());
    const st = await fh.stat();
    if (!st.isDirectory()) return false;
    return verifyOpenedHandlePath(fh, dirPath, canonicalRoot);
  } catch {
    return false;
  } finally {
    await fh?.close().catch(() => {});
  }
}

/**
 * Walks ancestors from `rootReal` upward to the nearest `deliverables` ancestor (bounded by
 * `canonicalAllowedRoot` when provided), verifying each step with `O_DIRECTORY | O_NOFOLLOW`
 * and `/proc/self/fd` canonical path checks, and returns the `deliverables` directory's `gid`.
 */
async function resolveDeliverablesAncestorGid(
  rootReal: string,
  canonicalAllowedRoot?: string,
): Promise<number | undefined> {
  if (path.basename(rootReal) === 'deliverables') return undefined;
  const ancestorsBottomUp: string[] = [];
  let cur = path.dirname(rootReal);
  while (true) {
    if (canonicalAllowedRoot && !isPathWithinOrEqual(cur, canonicalAllowedRoot)) return undefined;
    ancestorsBottomUp.push(cur);
    if (path.basename(cur) === 'deliverables') break;
    const parent = path.dirname(cur);
    if (parent === cur) return undefined;
    cur = parent;
  }
  const ancestorsTopDown = ancestorsBottomUp.reverse();
  const delivDir = ancestorsTopDown[0];
  if (!delivDir || path.basename(delivDir) !== 'deliverables') return undefined;

  const dirFlags = getDirOpenFlags();
  let sharedGid: number | undefined;
  for (let i = 0; i < ancestorsTopDown.length; i += 1) {
    const dir = ancestorsTopDown[i]!;
    let fh: fsp.FileHandle | null = null;
    try {
      fh = await fsp.open(dir, dirFlags);
      const st = await fh.stat();
      if (!st.isDirectory()) return undefined;
      if (!verifyOpenedHandlePath(fh, dir, delivDir)) return undefined;
      if (i === 0) sharedGid = st.gid;
    } catch {
      return undefined;
    } finally {
      await fh?.close().catch(() => {});
    }
  }
  return sharedGid;
}

/**
 * Narrow, zero-TOCTOU normalizer for a single written `deliverables/` file path.
 * Opens ONLY `targetPath` and its ancestor directories from the `deliverables/` segment down
 * with `O_NOFOLLOW`, verifies every opened fd via `/proc/self/fd` on Linux against `rootReal`,
 * skips hardlinks (`nlink > 1`), symlinks, entries not owned by `ownerUid`, or already compliant entries.
 */
export async function normalizeDeliverablesFilePath(
  targetPath: string,
  allowedRoot: string,
  opts: NormalizeDeliverablesPathOptions = {},
): Promise<boolean> {
  if (process.platform === 'win32') return false;
  if (!targetPath || !allowedRoot || targetPath.includes('\0') || allowedRoot.includes('\0')) {
    return false;
  }

  const rootAbs = path.resolve(allowedRoot);
  const dirFlags = getDirOpenFlags();
  let rootReal: string;
  let rootFh: fsp.FileHandle | null = null;
  try {
    const resolvedRoot = fs.realpathSync(rootAbs);
    rootFh = await fsp.open(resolvedRoot, dirFlags);
    const rootStat = await rootFh.stat();
    if (!rootStat.isDirectory()) return false;
    const canonical = resolveCanonicalDirFromHandle(rootFh, resolvedRoot);
    if (!canonical) return false;
    rootReal = canonical;
  } catch {
    return false;
  } finally {
    await rootFh?.close().catch(() => {});
  }

  const resolvedTarget = path.isAbsolute(targetPath)
    ? path.resolve(targetPath)
    : path.resolve(rootReal, targetPath);

  let anchoredTarget: string;
  if (isPathWithinOrEqual(resolvedTarget, rootReal)) {
    anchoredTarget = resolvedTarget;
  } else if (isPathWithinOrEqual(resolvedTarget, rootAbs)) {
    anchoredTarget = path.join(rootReal, path.relative(rootAbs, resolvedTarget));
  } else {
    return false;
  }
  if (anchoredTarget === rootReal) return false;

  // Walk ancestors from parent(anchoredTarget) up to rootReal (inclusive) and locate the outermost `deliverables` dir.
  const ancestorsBottomUp: string[] = [];
  let cur = path.dirname(anchoredTarget);
  while (true) {
    ancestorsBottomUp.push(cur);
    if (cur === rootReal) break;
    const parent = path.dirname(cur);
    if (parent === cur || !isPathWithinOrEqual(parent, rootReal)) return false;
    cur = parent;
  }
  const ancestorsTopDown = ancestorsBottomUp.reverse();
  const delivIdx = ancestorsTopDown.findIndex((dir) => path.basename(dir) === 'deliverables');
  if (delivIdx === -1) return false;

  // Verify intermediate components between rootReal and delivDir are non-symlink dirs without mutating them.
  for (let i = 1; i < delivIdx; i += 1) {
    if (!(await verifyNonSymlinkDir(ancestorsTopDown[i]!, rootReal))) return false;
  }

  const isPathAllowed = opts.isPathAllowed;
  let targetGid: number | undefined;
  let mutated = false;

  for (let i = delivIdx; i < ancestorsTopDown.length; i += 1) {
    const dir = ancestorsTopDown[i]!;
    let fh: fsp.FileHandle | null = null;
    try {
      fh = await fsp.open(dir, dirFlags);
      const st = await fh.stat();
      if (!st.isDirectory()) return mutated;
      if (!verifyOpenedHandlePath(fh, dir, rootReal)) return mutated;
      if (i === delivIdx) targetGid = st.gid;
      if (!isPathAllowed || isPathAllowed(dir)) {
        if (await applySharedGroupModeToDirHandle(fh, targetGid, opts)) {
          mutated = true;
        }
      }
    } catch {
      return mutated;
    } finally {
      await fh?.close().catch(() => {});
    }
  }

  if (isPathAllowed && !isPathAllowed(anchoredTarget)) return mutated;

  let leafFh: fsp.FileHandle | null = null;
  try {
    leafFh = await fsp.open(anchoredTarget, getFileOpenFlags());
    const st = await leafFh.stat();
    if (!verifyOpenedHandlePath(leafFh, anchoredTarget, rootReal)) return mutated;
    if (st.isFile()) {
      if (await applySharedGroupModeToFileHandle(leafFh, targetGid, opts)) {
        mutated = true;
      }
    } else if (st.isDirectory()) {
      if (await applySharedGroupModeToDirHandle(leafFh, targetGid, opts)) {
        mutated = true;
      }
    }
  } catch {
    return mutated;
  } finally {
    await leafFh?.close().catch(() => {});
  }
  return mutated;
}

/**
 * Bounded, `O_NOFOLLOW` + Linux `/proc/self/fd` verified, owner-only & drift-only pass over `deliverablesRoot`.
 * Safe no-op if `deliverablesRoot` does not exist, is a symlink, or escapes `opts.allowedRoot`.
 * Skips symlinks, hardlinks (`nlink > 1`), non-file/non-dir entries, entries owned by other UIDs
 * (still descends readable subdirs so owned files nested inside another UID's dir are normalized),
 * and entries already satisfying `2770`/`g+rwX`.
 */
export async function normalizeOwnedDeliverablesTree(
  deliverablesRoot: string,
  opts: NormalizeDeliverablesTreeOptions = {},
): Promise<NormalizeDeliverablesResult> {
  const result: NormalizeDeliverablesResult = { visited: 0, normalized: 0, truncated: false };
  if (process.platform === 'win32') return result;
  if (!deliverablesRoot || deliverablesRoot.includes('\0')) return result;

  const maxEntries =
    typeof opts.maxEntries === 'number' && Number.isFinite(opts.maxEntries) && opts.maxEntries >= 1
      ? Math.floor(opts.maxEntries)
      : DEFAULT_MAX_DELIVERABLES_ENTRIES;
  const maxDepth =
    typeof opts.maxDepth === 'number' && Number.isFinite(opts.maxDepth) && opts.maxDepth >= 0
      ? Math.floor(opts.maxDepth)
      : DEFAULT_MAX_DELIVERABLES_DEPTH;

  const rootPath = path.resolve(deliverablesRoot);
  const dirFlags = getDirOpenFlags();
  const fileFlags = getFileOpenFlags();

  let canonicalAllowedRoot: string | undefined;
  if (opts.allowedRoot !== undefined) {
    if (!opts.allowedRoot || opts.allowedRoot.includes('\0')) return result;
    try {
      canonicalAllowedRoot = fs.realpathSync(path.resolve(opts.allowedRoot));
    } catch {
      return result;
    }
  }

  let rootReal: string;
  let targetGid: number | undefined;
  let rootFh: fsp.FileHandle | null = null;
  try {
    rootFh = await fsp.open(rootPath, dirFlags);
    const rootStat = await rootFh.stat();
    if (!rootStat.isDirectory()) return result;
    const canonical = resolveCanonicalDirFromHandle(rootFh, rootPath);
    if (!canonical) return result;
    rootReal = canonical;
    if (canonicalAllowedRoot && !isPathWithinOrEqual(rootReal, canonicalAllowedRoot)) {
      return result;
    }
    const ancestorGid = await resolveDeliverablesAncestorGid(rootReal, canonicalAllowedRoot);
    targetGid = ancestorGid ?? rootStat.gid;
    result.visited += 1;
    if (await applySharedGroupModeToDirHandle(rootFh, targetGid, opts)) {
      result.normalized += 1;
    }
  } catch {
    return result;
  } finally {
    await rootFh?.close().catch(() => {});
  }

  const queue: Array<{ dirPath: string; depth: number }> = [{ dirPath: rootReal, depth: 0 }];
  while (queue.length > 0) {
    const current = queue.shift()!;
    if (current.depth >= maxDepth) continue;
    let dirents: fs.Dirent[];
    try {
      dirents = await fsp.readdir(current.dirPath, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const dirent of dirents) {
      if (result.visited >= maxEntries) {
        result.truncated = true;
        return result;
      }
      if (dirent.isSymbolicLink()) continue;
      const entryPath = path.join(current.dirPath, dirent.name);
      let isDir = dirent.isDirectory();
      let isFile = dirent.isFile();
      if (!isDir && !isFile) {
        try {
          const lst = await fsp.lstat(entryPath);
          if (lst.isSymbolicLink()) continue;
          isDir = lst.isDirectory();
          isFile = lst.isFile();
        } catch {
          continue;
        }
      }

      if (isDir) {
        result.visited += 1;
        let fh: fsp.FileHandle | null = null;
        let validDir = false;
        try {
          fh = await fsp.open(entryPath, dirFlags);
          const st = await fh.stat();
          if (st.isDirectory() && verifyOpenedHandlePath(fh, entryPath, rootReal)) {
            validDir = true;
            if (await applySharedGroupModeToDirHandle(fh, targetGid, opts)) {
              result.normalized += 1;
            }
          }
        } catch {
          // Symlink race (ELOOP), EACCES, or ENOENT: skip.
        } finally {
          await fh?.close().catch(() => {});
        }
        if (validDir && current.depth + 1 < maxDepth) {
          queue.push({ dirPath: entryPath, depth: current.depth + 1 });
        }
      } else if (isFile) {
        result.visited += 1;
        let fh: fsp.FileHandle | null = null;
        try {
          fh = await fsp.open(entryPath, fileFlags);
          const st = await fh.stat();
          if (
            st.isFile() &&
            st.nlink <= 1 &&
            verifyOpenedHandlePath(fh, entryPath, rootReal) &&
            (await applySharedGroupModeToFileHandle(fh, targetGid, opts))
          ) {
            result.normalized += 1;
          }
        } catch {
          // Symlink race (ELOOP), EACCES, or ENOENT: skip.
        } finally {
          await fh?.close().catch(() => {});
        }
      }
    }
  }

  return result;
}

/**
 * Shared turn-level tracker for CLI execution boundaries (`executeNativeMode` & `DelegateAdapter.run`).
 * Handles both explicit `writing + filePath` events (agy/claude/codex) and OAR events where
 * `writing` is `undefined`, input arrives on `tool_updated`, or file paths appear on `tool_ended.output.artifacts`.
 * Coalesces mid-turn tree passes so bursts of tool completions never stack concurrent walks.
 */
export function createDeliverablesTurnTracker(
  opts: DeliverablesTurnTrackerOptions,
): DeliverablesTurnTracker {
  const readOnly = opts.readOnly === true;
  const cwd = path.resolve(opts.cwd);
  const allowedRoot = path.resolve(opts.allowedRoot);
  const extraAllowedRoots = (opts.extraAllowedRoots ?? [])
    .map((r) => path.resolve(r))
    .filter((r) => r !== allowedRoot);
  const allAllowedRoots = [allowedRoot, ...extraAllowedRoots];
  const writableRoots = readOnly ? [] : [...opts.writableDeliverablesRoots];
  const isPathAllowed = opts.isPathAllowed;
  const pathByCallId = new Map<string, string>();
  const treeTriggerCallIds = new Set<string>();
  const pendingWork = new Set<Promise<void>>();
  let anyToolSeen = false;
  let writingToolSeen = false;
  let treePassInFlight = false;
  let treePassQueued = false;

  const track = (work: Promise<unknown>): void => {
    const wrapped = work.then(() => undefined, () => undefined);
    pendingWork.add(wrapped);
    void wrapped.finally(() => {
      pendingWork.delete(wrapped);
    });
  };

  const resolveMatchingAllowedRoot = (resolvedPath: string): string | null => {
    for (const root of allAllowedRoots) {
      if (isPathWithinOrEqual(resolvedPath, root)) {
        if (isDeliverablesWithinRoot(path.dirname(resolvedPath), root)) return root;
        // Also support issue-scoped rwBinds whose root itself is `<base>/deliverables/<Ixxxx>`
        if (root !== allowedRoot && isDeliverablesDirOrDescendant(root)) {
          return path.dirname(root);
        }
      }
    }
    return null;
  };

  const canNormalizeTarget = (resolvedPath: string): boolean => {
    const matchedRoot = resolveMatchingAllowedRoot(resolvedPath);
    if (!matchedRoot) return false;
    return !isPathAllowed || isPathAllowed(resolvedPath);
  };

  const scheduleFileNormalization = (resolvedPath: string): void => {
    if (readOnly) return;
    const matchedRoot = resolveMatchingAllowedRoot(resolvedPath);
    if (!matchedRoot) return;
    if (isPathAllowed && !isPathAllowed(resolvedPath)) return;
    track(
      normalizeDeliverablesFilePath(resolvedPath, matchedRoot, {
        ...(isPathAllowed ? { isPathAllowed } : {}),
        ...(opts.ownerUid !== undefined ? { ownerUid: opts.ownerUid } : {}),
      }),
    );
  };

  const runTreePass = async (): Promise<void> => {
    for (const root of writableRoots) {
      const treeAllowedRoot =
        allAllowedRoots.find((candidate) => isPathWithinOrEqual(root, candidate)) ?? allowedRoot;
      await normalizeOwnedDeliverablesTree(root, {
        allowedRoot: treeAllowedRoot,
        ...(opts.ownerUid !== undefined ? { ownerUid: opts.ownerUid } : {}),
      }).catch(() => {});
    }
  };

  const scheduleCoalescedTreePass = (): void => {
    if (readOnly || writableRoots.length === 0) return;
    if (treePassInFlight) {
      treePassQueued = true;
      return;
    }
    treePassInFlight = true;
    track(
      (async () => {
        try {
          do {
            treePassQueued = false;
            await runTreePass();
          } while (treePassQueued);
        } finally {
          treePassInFlight = false;
        }
      })(),
    );
  };

  return {
    onToolStarted(ev: DeliverablesToolStartEvent): void {
      anyToolSeen = true;
      if (readOnly) return;
      if (!isPotentiallyWritingTool(ev.toolName, ev.writing)) return;
      writingToolSeen = true;
      const callId = ev.callId?.trim();
      const rawFilePath = extractToolEventFilePath(ev.input);
      if (rawFilePath) {
        const resolved = path.resolve(cwd, rawFilePath);
        if (callId && canNormalizeTarget(resolved)) {
          pathByCallId.set(callId, resolved);
        }
      } else if (callId) {
        treeTriggerCallIds.add(callId);
      }
    },

    onToolUpdated(ev: DeliverablesToolUpdateEvent): void {
      if (readOnly) return;
      const callId = ev.callId?.trim();
      if (!callId || !treeTriggerCallIds.has(callId)) return;
      const rawFilePath = extractToolEventFilePath(ev.input);
      if (!rawFilePath) return;
      treeTriggerCallIds.delete(callId);
      const resolved = path.resolve(cwd, rawFilePath);
      if (canNormalizeTarget(resolved)) {
        pathByCallId.set(callId, resolved);
      }
    },

    onToolEnded(ev: DeliverablesToolEndEvent): void {
      if (readOnly) return;
      const callId = ev.callId?.trim();
      let normalizedFromArtifacts = false;
      const artifacts = ev.output?.artifacts;
      if (Array.isArray(artifacts)) {
        for (const art of artifacts) {
          const p = nonEmptyString(art?.path);
          if (!p) continue;
          const resolved = path.resolve(cwd, p);
          if (canNormalizeTarget(resolved)) {
            scheduleFileNormalization(resolved);
            normalizedFromArtifacts = true;
            writingToolSeen = true;
          }
        }
      }
      if (!callId) return;
      const recordedPath = pathByCallId.get(callId);
      if (recordedPath) {
        pathByCallId.delete(callId);
        treeTriggerCallIds.delete(callId);
        scheduleFileNormalization(recordedPath);
      } else if (treeTriggerCallIds.delete(callId) && !normalizedFromArtifacts) {
        scheduleCoalescedTreePass();
      }
    },

    sawAnyTool(): boolean {
      return anyToolSeen;
    },

    sawWritingTool(): boolean {
      return writingToolSeen;
    },

    async flush(flushOpts?: { forceTreePass?: boolean }): Promise<void> {
      if (readOnly) return;
      for (const leftover of pathByCallId.values()) {
        scheduleFileNormalization(leftover);
      }
      pathByCallId.clear();
      treeTriggerCallIds.clear();
      if (pendingWork.size > 0) {
        await Promise.allSettled([...pendingWork]);
      }
      if (writableRoots.length > 0 && (writingToolSeen || flushOpts?.forceTreePass === true)) {
        await runTreePass();
      }
    },
  };
}

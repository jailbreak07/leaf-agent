// Zero-TOCTOU O_NOFOLLOW POSIX.1e ACL mask & shared-group permission normalizer for `deliverables/`.
// Used by @leaf/execd (file-tools + delegate rpc-runner) and @leaf/runner (native executeNativeMode)
// so cross-UID shared-group writes never leave ACL_MASK collapsed to r-x / r--.

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { isPathWithinOrEqual } from '../paths.ts';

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

export function getEffectiveUid(): number | undefined {
  return typeof process.geteuid === 'function' ? process.geteuid() : undefined;
}

export function getDirOpenFlags(): number {
  return (
    fs.constants.O_RDONLY |
    (fs.constants.O_DIRECTORY ?? 0) |
    (fs.constants.O_NOFOLLOW ?? 0)
  );
}

export function getFileOpenFlags(): number {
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
export function verifyOpenedHandlePath(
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

export function resolveCanonicalDirFromHandle(fh: fsp.FileHandle, fallbackPath: string): string | null {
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

export function nonEmptyString(v: unknown): string | undefined {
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

export async function verifyNonSymlinkDir(dirPath: string, canonicalRoot: string): Promise<boolean> {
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
export async function resolveDeliverablesAncestorGid(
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

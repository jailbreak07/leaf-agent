import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { isPathWithinOrEqual } from '../paths.ts';
import {
  DEFAULT_MAX_DELIVERABLES_DEPTH,
  DEFAULT_MAX_DELIVERABLES_ENTRIES,
  getDirOpenFlags,
  getEffectiveUid,
  getFileOpenFlags,
  applySharedGroupModeToDirHandle,
  applySharedGroupModeToFileHandle,
  resolveDeliverablesAncestorGid,
  verifyNonSymlinkDir,
  isDeliverablesWithinRoot,
  resolveCanonicalDirFromHandle,
  verifyOpenedHandlePath,
  type NormalizeDeliverablesPathOptions,
  type NormalizeDeliverablesResult,
  type NormalizeDeliverablesTreeOptions,
} from './core.ts';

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

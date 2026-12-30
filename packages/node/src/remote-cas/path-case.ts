import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

export interface BatchCaseEntry {
  readonly relPath: string;
  readonly action: 'write' | 'delete';
  /** True only when a write creates a new path rather than replacing an existing base. */
  readonly isAddition?: boolean;
}

export interface BatchCaseCollision {
  readonly pathA: string;
  readonly pathB: string;
  readonly reason: string;
}

export interface HostCaseCollision {
  readonly relPath: string;
  readonly existingRelPath: string;
}

export interface ValidateBatchCaseOptions {
  /**
   * When true, exact-case file<->directory replacement (e.g. `delete a` + `write a/b`
   * or `delete a/b` + `write a`) is permitted (workspace semantics).
   * When false, any file-vs-ancestor overlap is rejected (deliverables semantics).
   */
  readonly allowExactFileDirReplacement: boolean;
}

/**
 * Canonical cross-platform path key for case-insensitive / normalization-insensitive
 * filesystems (macOS APFS / HFS+, Windows NTFS).
 *
 * Mirrors the Unicode NFC + round-trip case folding used in `tar-archive-validator.ts`
 * and `git-sync.ts`: lowercasing first ensures multi-character folds like `ẞ` / `ß` / `ss`
 * canonicalize identically, and NFC normalization collapses decomposed/precomposed forms
 * (e.g. `caf\u00e9` vs `cafe\u0301`).
 */
export function normalizeCasePathKey(relPath: string): string {
  return relPath.normalize('NFC').toLowerCase().toUpperCase().toLowerCase().normalize('NFC');
}

function toggleAsciiCase(name: string): string | null {
  for (let i = 0; i < name.length; i += 1) {
    const code = name.charCodeAt(i);
    if (code >= 65 && code <= 90) {
      return name.slice(0, i) + name[i]!.toLowerCase() + name.slice(i + 1);
    }
    if (code >= 97 && code <= 122) {
      return name.slice(0, i) + name[i]!.toUpperCase() + name.slice(i + 1);
    }
  }
  return null;
}

async function probeEntryPairCaseInsensitiveAsync(
  parentDir: string,
  entryName: string,
): Promise<boolean | null> {
  const toggled = toggleAsciiCase(entryName);
  if (!toggled || toggled === entryName) return null;
  const origPath = path.join(parentDir, entryName);
  const altPath = path.join(parentDir, toggled);
  let origStat: fs.BigIntStats;
  try {
    origStat = await fsp.lstat(origPath, { bigint: true });
  } catch {
    return null;
  }
  if (origStat.isSymbolicLink()) return null;
  let altStat: fs.BigIntStats;
  try {
    altStat = await fsp.lstat(altPath, { bigint: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return false;
    return null;
  }
  if (altStat.isSymbolicLink()) return null;
  if (origStat.ino !== 0n && altStat.ino !== 0n) {
    if (origStat.dev !== altStat.dev || origStat.ino !== altStat.ino) return false;
    // Directories cannot be hardlinked, and nlink === 1n rules out regular-file hardlinks.
    if (origStat.isDirectory() || origStat.nlink === 1n) return true;
    return null;
  }
  // Fallback for filesystems where stat.ino is 0 (e.g. some Windows network/virtual drivers).
  try {
    const [origReal, altReal] = await Promise.all([fsp.realpath(origPath), fsp.realpath(altPath)]);
    return origReal === altReal;
  } catch {
    return null;
  }
}

/**
 * Probes whether the filesystem containing `targetDir` is case-insensitive without
 * creating, modifying, or deleting any files on disk.
 */
export async function isFilesystemCaseInsensitiveAsync(targetDir: string): Promise<boolean> {
  const fallback = process.platform === 'darwin' || process.platform === 'win32';
  let current = path.resolve(targetDir);
  while (true) {
    const st = await fsp.lstat(current).catch(() => null);
    if (st?.isDirectory() && !st.isSymbolicLink()) break;
    const parent = path.dirname(current);
    if (parent === current) return fallback;
    current = parent;
  }
  // Probe an existing entry inside `current` first so mount-point boundaries are respected.
  try {
    const dir = await fsp.opendir(current);
    try {
      let checked = 0;
      for await (const entry of dir) {
        if (checked >= 32) break;
        if (!toggleAsciiCase(entry.name)) continue;
        checked += 1;
        const result = await probeEntryPairCaseInsensitiveAsync(current, entry.name);
        if (result !== null) return result;
      }
    } finally {
      await dir.close().catch(() => {});
    }
  } catch {
    // Fall through to probing `current` itself in its parent directory.
  }
  // Empty directory: probe `current` and same-device ancestors without crossing mount points.
  let dirToProbe = current;
  while (true) {
    const parent = path.dirname(dirToProbe);
    if (parent === dirToProbe) break;
    const [dirStat, parentStat] = await Promise.all([
      fsp.lstat(dirToProbe, { bigint: true }).catch(() => null),
      fsp.lstat(parent, { bigint: true }).catch(() => null),
    ]);
    if (!dirStat || !parentStat || dirStat.dev !== parentStat.dev) break;
    const result = await probeEntryPairCaseInsensitiveAsync(parent, path.basename(dirToProbe));
    if (result !== null) return result;
    dirToProbe = parent;
  }
  return fallback;
}

/**
 * Checks a single remote-CAS batch for intra-batch case-folded path collisions:
 * - two writes (or two deletes) folding to the same canonical path (`report.html` + `Report.html`)
 * - conflicting ancestor directory spellings (`Dir/file.ts` + `dir/other.ts`)
 * - folded file-vs-ancestor-directory overlaps (`dir` + `DIR/a.md`)
 * - Unicode NFC/NFD equivalents (`caf\u00e9.md` + `cafe\u0301.md`)
 *
 * A clean same-directory single-file case-only rename (`delete a` + `add A` with exact same
 * parent directory casing) is permitted.
 */
export function findBatchCaseCollision(
  entries: readonly BatchCaseEntry[],
  opts: ValidateBatchCaseOptions,
): BatchCaseCollision | null {
  const foldedWrites = new Map<string, BatchCaseEntry>();
  const foldedDeletes = new Map<string, BatchCaseEntry>();
  const foldedDirs = new Map<string, { exactDir: string; ownerPath: string }>();
  const foldedWriteDirs = new Map<string, { exactDir: string; ownerPath: string }>();
  const foldedDeleteDirs = new Map<string, { exactDir: string; ownerPath: string }>();

  for (const entry of entries) {
    const segments = entry.relPath.split('/');
    let prefix = '';
    for (let i = 0; i < segments.length - 1; i += 1) {
      prefix = i === 0 ? segments[0]! : `${prefix}/${segments[i]!}`;
      const foldedPrefix = normalizeCasePathKey(prefix);
      const existingDir = foldedDirs.get(foldedPrefix);
      if (existingDir && existingDir.exactDir !== prefix) {
        return {
          pathA: existingDir.ownerPath,
          pathB: entry.relPath,
          reason: `directory casing collision (${existingDir.exactDir} vs ${prefix})`,
        };
      }
      if (!existingDir) {
        foldedDirs.set(foldedPrefix, { exactDir: prefix, ownerPath: entry.relPath });
      }
      const typedDirs = entry.action === 'write' ? foldedWriteDirs : foldedDeleteDirs;
      if (!typedDirs.has(foldedPrefix)) {
        typedDirs.set(foldedPrefix, { exactDir: prefix, ownerPath: entry.relPath });
      }
    }

    const folded = normalizeCasePathKey(entry.relPath);
    if (entry.action === 'write') {
      const existing = foldedWrites.get(folded);
      if (existing) {
        return {
          pathA: existing.relPath,
          pathB: entry.relPath,
          reason: 'duplicate case-folded write path',
        };
      }
      foldedWrites.set(folded, entry);
    } else {
      const existing = foldedDeletes.get(folded);
      if (existing) {
        return {
          pathA: existing.relPath,
          pathB: entry.relPath,
          reason: 'duplicate case-folded delete path',
        };
      }
      foldedDeletes.set(folded, entry);
    }
  }

  for (const [folded, writeEntry] of foldedWrites) {
    const delEntry = foldedDeletes.get(folded);
    if (delEntry) {
      const sameParentExact =
        path.posix.dirname(delEntry.relPath) === path.posix.dirname(writeEntry.relPath);
      const cleanCaseOnlyRename =
        delEntry.relPath !== writeEntry.relPath &&
        sameParentExact &&
        writeEntry.isAddition === true;
      if (!cleanCaseOnlyRename) {
        return {
          pathA: delEntry.relPath,
          pathB: writeEntry.relPath,
          reason: 'conflicting delete and write on same case-folded path',
        };
      }
    }

    const writeDirOwner = foldedWriteDirs.get(folded);
    if (writeDirOwner) {
      return {
        pathA: writeEntry.relPath,
        pathB: writeDirOwner.ownerPath,
        reason: 'file path collides with ancestor directory path',
      };
    }

    const deleteDirOwner = foldedDeleteDirs.get(folded);
    if (deleteDirOwner) {
      const exactReplacement =
        opts.allowExactFileDirReplacement && deleteDirOwner.exactDir === writeEntry.relPath;
      if (!exactReplacement) {
        return {
          pathA: writeEntry.relPath,
          pathB: deleteDirOwner.ownerPath,
          reason: 'file path collides with case-folded deleted directory path',
        };
      }
    }
  }

  for (const [folded, delEntry] of foldedDeletes) {
    const deleteDirOwner = foldedDeleteDirs.get(folded);
    if (deleteDirOwner) {
      return {
        pathA: delEntry.relPath,
        pathB: deleteDirOwner.ownerPath,
        reason: 'deleted file path collides with ancestor directory path',
      };
    }

    const writeDirOwner = foldedWriteDirs.get(folded);
    if (writeDirOwner) {
      const exactReplacement =
        opts.allowExactFileDirReplacement && writeDirOwner.exactDir === delEntry.relPath;
      if (!exactReplacement) {
        return {
          pathA: delEntry.relPath,
          pathB: writeDirOwner.ownerPath,
          reason: 'deleted file path collides with case-folded write directory path',
        };
      }
    }
  }

  return null;
}

/**
 * Scans touched directories under `root` (without following symlinks or mutating disk)
 * to detect existing differently-cased host entries that would collide with `entries`
 * on a case-insensitive filesystem.
 */
export async function findHostCaseCollisionAsync(
  root: string,
  entries: readonly BatchCaseEntry[],
): Promise<HostCaseCollision | null> {
  const batchDeletes = new Set<string>();
  const batchAdditions = new Set<string>();
  for (const entry of entries) {
    if (entry.action === 'delete') batchDeletes.add(entry.relPath);
    else if (entry.isAddition === true) batchAdditions.add(entry.relPath);
  }

  const dirCache = new Map<string, Map<string, string[]> | null>();
  const getDirEntries = async (absDir: string): Promise<Map<string, string[]> | null> => {
    if (dirCache.has(absDir)) return dirCache.get(absDir)!;
    const st = await fsp.lstat(absDir).catch(() => null);
    if (!st || st.isSymbolicLink() || !st.isDirectory()) {
      dirCache.set(absDir, null);
      return null;
    }
    let names: string[];
    try {
      names = await fsp.readdir(absDir);
    } catch {
      dirCache.set(absDir, null);
      return null;
    }
    const foldedMap = new Map<string, string[]>();
    for (const name of names) {
      const key = normalizeCasePathKey(name);
      const list = foldedMap.get(key);
      if (list) list.push(name);
      else foldedMap.set(key, [name]);
    }
    dirCache.set(absDir, foldedMap);
    return foldedMap;
  };

  for (const entry of entries) {
    const segments = entry.relPath.split('/');
    let curDir = root;
    for (let i = 0; i < segments.length; i += 1) {
      const seg = segments[i]!;
      const dirMap = await getDirEntries(curDir);
      if (!dirMap) break;
      const matches = dirMap.get(normalizeCasePathKey(seg));
      if (!matches) break;
      const isLast = i === segments.length - 1;
      let hasExact = false;
      for (const existingName of matches) {
        if (existingName === seg) {
          hasExact = true;
          continue;
        }
        const existingRelPath =
          i === 0 ? existingName : `${segments.slice(0, i).join('/')}/${existingName}`;
        const allowedRenamePartner =
          isLast &&
          ((entry.action === 'write' && entry.isAddition === true && batchDeletes.has(existingRelPath)) ||
            (entry.action === 'delete' && batchAdditions.has(existingRelPath)));
        if (!allowedRenamePartner) {
          return { relPath: entry.relPath, existingRelPath };
        }
      }
      if (!hasExact || isLast) break;
      curDir = path.join(curDir, seg);
    }
  }

  return null;
}

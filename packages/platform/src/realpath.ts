// Canonical segment-by-segment realpath resolver supporting missing trailing leaf segments.
// Prevents <symlink>/.. lexical collapse, symlink loop DoS (ELOOP), null-byte injection (EINVAL),
// regular-file-as-directory traversal (ENOTDIR), and Windows `\\?\` junction prefix mismatch.

import fs from 'node:fs';
import path from 'node:path';
import { stripWindowsLongPathPrefix } from './paths.ts';

const MAX_SYMLINK_HOPS = 40;

/** Pin the existing prefix of a resolved host path, retaining any missing tail. */
export function canonicalizeExistingRootPrefix(targetDir: string): string {
  const resolved = path.resolve(targetDir);
  const suffix: string[] = [];
  let current = resolved;
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) return resolved;
    suffix.push(path.basename(current));
    current = parent;
  }
  try {
    const realBase = (fs.realpathSync.native ?? fs.realpathSync)(current);
    return suffix.length > 0 ? path.join(realBase, ...suffix.reverse()) : realBase;
  } catch {
    return resolved;
  }
}

function hasTrailingSep(p: string): boolean {
  if (p.length <= 1) return false;
  if (path.sep === '\\') {
    const root = path.parse(p).root;
    if (p.length <= root.length) return false;
    return p.endsWith('/') || p.endsWith('\\');
  }
  return p.endsWith('/');
}

function pushSegmentsReversed(stack: string[], raw: string, splitSep: RegExp): void {
  const parts = raw.split(splitSep);
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    const part = parts[i]!;
    if (part !== '') stack.push(part);
  }
}

/**
 * Normalizes a symlink/junction target (stripping Windows `\\?\` / `\\?\UNC\` extended prefixes
 * when within MAX_PATH) so junction targets match `fs.realpathSync` prefix conventions.
 */
export function normalizeReadlinkTarget(rawLink: string): string {
  return stripWindowsLongPathPrefix(rawLink);
}

/**
 * Resolves the canonical real path of `targetPath`, even when trailing leaf segments do not exist.
 * Walks segments left-to-right from root via `lstatSync`/`readlinkSync`/`realpathSync` (capped at
 * 40 symlink hops), applying `..` strictly against the already-dereferenced physical prefix,
 * enforcing `ENOTDIR` whenever a non-directory entry is traversed or trailed by a separator,
 * normalizing Windows `\\?\` junction prefixes, and handling `..` inside missing suffixes without
 * pre-collapsing `<symlink>/..`. With stopAt, return the first matching absolute
 * prefix without reading its metadata or continuing to the leaf.
 */
export function resolveRealPathWithMissingLeaf(
  targetPath: string,
  depth = 0,
  stopAt?: (absolutePath: string) => boolean,
): string {
  if (targetPath.includes('\0')) {
    const err = new Error(`Path contains null byte: ${JSON.stringify(targetPath)}`) as NodeJS.ErrnoException;
    err.code = 'EINVAL';
    throw err;
  }
  let hops = depth;
  if (hops > MAX_SYMLINK_HOPS) {
    const err = new Error(`Too many levels of symbolic links while resolving "${targetPath}"`) as NodeJS.ErrnoException;
    err.code = 'ELOOP';
    throw err;
  }

  const normalizedInput = stripWindowsLongPathPrefix(targetPath);
  const splitSep = path.sep === '\\' ? /[\\/]+/ : /\/+/;
  let trailingDir = hasTrailingSep(normalizedInput);
  const stack: string[] = [];
  let current: string;
  if (path.isAbsolute(normalizedInput)) {
    const root = path.parse(normalizedInput).root;
    current = root;
    pushSegmentsReversed(stack, normalizedInput.slice(root.length), splitSep);
  } else {
    const cwd = stripWindowsLongPathPrefix(process.cwd());
    pushSegmentsReversed(stack, normalizedInput, splitSep);
    try {
      current = stripWindowsLongPathPrefix(fs.realpathSync(cwd));
    } catch {
      const cwdRoot = path.parse(cwd).root;
      current = cwdRoot;
      pushSegmentsReversed(stack, cwd.slice(cwdRoot.length), splitSep);
    }
  }

  let missingDepth = 0;
  while (stack.length > 0) {
    const seg = stack.pop()!;
    if (seg === '.') {
      continue;
    }
    if (seg === '..') {
      current = path.dirname(current);
      if (missingDepth > 0) missingDepth -= 1;
      continue;
    }
    const root = path.parse(current).root;
    const next = current === root ? `${current}${seg}` : path.join(current, seg);
    if (missingDepth > 0) {
      current = next;
      missingDepth += 1;
      continue;
    }
    // Callers with protected prefixes must be able to stop a symlink
    // traversal before reading even the target's metadata.
    if (stopAt?.(next)) return next;
    try {
      const lstat = fs.lstatSync(next);
      if (lstat.isSymbolicLink()) {
        hops += 1;
        if (hops > MAX_SYMLINK_HOPS) {
          const err = new Error(`Too many levels of symbolic links while resolving "${targetPath}"`) as NodeJS.ErrnoException;
          err.code = 'ELOOP';
          throw err;
        }
        const rawLink = normalizeReadlinkTarget(fs.readlinkSync(next));
        if (stack.length === 0 && hasTrailingSep(rawLink)) {
          trailingDir = true;
        }
        if (path.isAbsolute(rawLink)) {
          const linkRoot = path.parse(rawLink).root;
          current = linkRoot;
          pushSegmentsReversed(stack, rawLink.slice(linkRoot.length), splitSep);
        } else {
          pushSegmentsReversed(stack, rawLink, splitSep);
        }
        continue;
      }
      if (!lstat.isDirectory() && (stack.length > 0 || trailingDir)) {
        const err = new Error(`ENOTDIR: not a directory, lstat '${next}'`) as NodeJS.ErrnoException;
        err.code = 'ENOTDIR';
        throw err;
      }
      try {
        current = stripWindowsLongPathPrefix(fs.realpathSync(next));
      } catch (rpErr) {
        const rpCode = (rpErr as NodeJS.ErrnoException).code;
        if (rpCode === 'ELOOP' || rpCode === 'ENOTDIR') throw rpErr;
        current = next;
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') throw err;
      current = next;
      missingDepth = 1;
    }
  }

  return stripWindowsLongPathPrefix(current);
}

// Path containment, Darwin alias / symlink canonicalization, and canonical sensitive file-path classifier.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  FORBIDDEN_SYSTEM_FILES,
  OTHER_USER_TILDE_RE,
  SENSITIVE_HOME_CONFIG_DIRS,
  checkLeafStateSensitivity,
  checkSegmentsList,
  findBlockedDotSegment,
  normalizePosixSlashes,
} from './sensitive-path-rules.ts';

export interface SensitivePathOptions {
  homeDir?: string;
  workFileRoots?: readonly string[];
  /**
   * When `false`, skips synchronous `fs.realpathSync` resolution and performs pure lexical
   * checks (including Darwin `/tmp`/`/var` alias normalization) with zero disk I/O.
   * Use strictly for lexical text/graph sanitization and active SQLite write transactions;
   * disk-facing read/upload callers MUST keep the default (`true`).
   */
  resolveSymlinks?: boolean;
  /**
   * Overrides the target OS path semantics (`process.platform` by default) for lexical
   * separator handling and case-insensitive prefix containment (`darwin` / `win32`).
   */
  platform?: NodeJS.Platform;
}

export interface SensitivePathResult {
  blocked: boolean;
  reason?: string;
}

export function expandLeadingTilde(
  rawPath: string,
  homeDir: string,
  pathMod: path.PlatformPath = path,
): string {
  if (rawPath === '~') return homeDir;
  if (rawPath.startsWith('~/') || rawPath.startsWith('~\\')) return pathMod.join(homeDir, rawPath.slice(2));
  return rawPath;
}

export function relativeWithin(
  rootPath: string,
  targetPath: string,
  allowEqual = false,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const isWin = platform === 'win32';
  const isCaseInsensitive = platform === 'darwin' || isWin;
  const pathMod = isWin ? path.win32 : path.posix;
  const normRoot = pathMod.resolve(rootPath);
  const normTarget = pathMod.resolve(targetPath);
  if (isCaseInsensitive) {
    // Only Windows treats `\` as a path separator; on macOS (`darwin`), `\` is a literal
    // POSIX filename character so segments like `..\hidden` must never become `../hidden`.
    const rootComparable = (isWin ? normalizePosixSlashes(normRoot) : normRoot).replace(/\/+$/, '');
    const targetComparable = (isWin ? normalizePosixSlashes(normTarget) : normTarget).replace(/\/+$/, '');
    const rootLower = rootComparable.toLowerCase();
    const targetLower = targetComparable.toLowerCase();
    if (targetLower === rootLower) return allowEqual ? '' : null;
    const prefix = rootLower === '' ? '/' : `${rootLower}/`;
    if (!targetLower.startsWith(prefix)) return null;
    return targetComparable.slice(prefix.length);
  }
  const rel = pathMod.relative(normRoot, normTarget);
  if (rel === '') return allowEqual ? '' : null;
  if (rel === '..' || rel.startsWith(`..${pathMod.sep}`) || pathMod.isAbsolute(rel)) return null;
  return isWin ? normalizePosixSlashes(rel) : rel;
}

export function isPathWithinDirectory(
  targetPath: string,
  rootPath: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return relativeWithin(rootPath, targetPath, false, platform) !== null;
}

export function canonicalizeDarwinSystemAlias(
  absPath: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform !== 'darwin') return absPath;
  if (absPath === '/tmp' || absPath.startsWith('/tmp/')) return `/private${absPath}`;
  if (absPath === '/var' || absPath.startsWith('/var/')) return `/private${absPath}`;
  return absPath;
}

function tryCanonicalizeWithMissingLeaf(absPath: string): string | null {
  try {
    return fs.realpathSync(absPath);
  } catch {
    let cur = absPath;
    const tail: string[] = [];
    for (let depth = 0; depth < 64; depth += 1) {
      const parent = path.dirname(cur);
      if (parent === cur) return null;
      tail.push(path.basename(cur));
      cur = parent;
      try {
        const real = fs.realpathSync(cur);
        return path.join(real, ...tail.reverse());
      } catch {
        // Keep walking up to the nearest existing ancestor
      }
    }
    return null;
  }
}

function findMatchingWorkRoot(
  resolvedTarget: string,
  workFileRoots?: readonly string[],
  resolveSymlinks = true,
  platform: NodeJS.Platform = process.platform,
): { root: string; target: string } | null {
  if (!workFileRoots || workFileRoots.length === 0) return null;
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  let bestRaw: string | null = null;
  const resolvedRoots: string[] = [];
  for (const rawRoot of workFileRoots) {
    if (!rawRoot || !rawRoot.trim()) continue;
    const resolvedRoot = pathMod.resolve(rawRoot);
    resolvedRoots.push(resolvedRoot);
    if (isPathWithinDirectory(resolvedTarget, resolvedRoot, platform) && (!bestRaw || resolvedRoot.length > bestRaw.length)) {
      bestRaw = resolvedRoot;
    }
  }
  if (bestRaw) return { root: bestRaw, target: resolvedTarget };

  // Pure lexical Darwin system-alias normalization (`/tmp` <-> `/private/tmp`, `/var` <-> `/private/var`)
  // avoids filesystem I/O when only the macOS alias spelling differs.
  const darwinTarget = canonicalizeDarwinSystemAlias(resolvedTarget, platform);
  let bestDarwin: string | null = null;
  for (const resolvedRoot of resolvedRoots) {
    const darwinRoot = canonicalizeDarwinSystemAlias(resolvedRoot, platform);
    if (
      isPathWithinDirectory(darwinTarget, darwinRoot, platform) &&
      (!bestDarwin || darwinRoot.length > bestDarwin.length)
    ) {
      bestDarwin = darwinRoot;
    }
  }
  if (bestDarwin) return { root: bestDarwin, target: darwinTarget };

  if (!resolveSymlinks) return null;

  // Re-check in canonical realpath space so symlinked root aliases match consistently
  // when root and target use different spellings.
  const canonicalTarget = tryCanonicalizeWithMissingLeaf(resolvedTarget);
  if (!canonicalTarget) return null;
  let bestCanonical: string | null = null;
  for (const resolvedRoot of resolvedRoots) {
    const canonicalRoot = tryCanonicalizeWithMissingLeaf(resolvedRoot);
    if (
      canonicalRoot &&
      isPathWithinDirectory(canonicalTarget, canonicalRoot, platform) &&
      (!bestCanonical || canonicalRoot.length > bestCanonical.length)
    ) {
      bestCanonical = canonicalRoot;
    }
  }
  return bestCanonical ? { root: bestCanonical, target: canonicalTarget } : null;
}

/**
 * Canonical sensitive file-path classifier.
 * Checks explicit secret dirs/formats, leaf-only secret data files, internal state DBs,
 * virtual/system credential files, and dotfiles/hidden credential dirs under `$HOME` or
 * inside `workFileRoots` without false positives on code, docs, or normal deliverables.
 */
export function isSensitiveFilePath(
  filePath: string,
  opts: SensitivePathOptions = {},
): SensitivePathResult {
  const trimmed = filePath.trim();
  if (!trimmed) return { blocked: false };
  if (OTHER_USER_TILDE_RE.test(trimmed)) return { blocked: true, reason: 'other-user home path' };

  const platform = opts.platform ?? process.platform;
  const isWin = platform === 'win32';
  const pathMod = isWin ? path.win32 : path.posix;
  const homeDir = pathMod.resolve(opts.homeDir ?? os.homedir());
  const expanded = expandLeadingTilde(trimmed, homeDir, pathMod);
  const posixNormalized = normalizePosixSlashes(expanded);
  const isAbs = pathMod.isAbsolute(expanded) || posixNormalized.startsWith('/');
  const resolved = pathMod.resolve(expanded);
  const resolvedPosix = normalizePosixSlashes(resolved);
  const resolvedLower = resolvedPosix.toLowerCase();

  // 1. Virtual filesystems & sensitive OS credential files (case-insensitive)
  if (
    resolvedLower === '/proc' || resolvedLower.startsWith('/proc/') ||
    resolvedLower === '/sys' || resolvedLower.startsWith('/sys/') ||
    FORBIDDEN_SYSTEM_FILES.has(resolvedLower)
  ) {
    return { blocked: true, reason: 'restricted system path' };
  }

  // 2. Segment checks on raw AND normalized paths (catches `server.key/x/..` and `../.ssh/id_rsa`)
  const rawSegments = posixNormalized.split('/').filter((s) => s.length > 0 && s !== '.');
  const rawReason = checkSegmentsList(rawSegments);
  if (rawReason) return { blocked: true, reason: rawReason };

  const collapsedSegments = path.posix.normalize(posixNormalized).split('/').filter((s) => s.length > 0 && s !== '.');
  const collapsedReason = checkSegmentsList(collapsedSegments);
  if (collapsedReason) return { blocked: true, reason: collapsedReason };

  // 3. Relative paths: allow explicit operational dot-dirs (`.worktrees`, `.github`) as intermediate dirs only
  if (!isAbs) {
    if (!isWin && expanded.includes('\\')) {
      const nativeRawDot = findBlockedDotSegment(
        expanded.split('/').filter((s) => s.length > 0 && s !== '.'),
        true,
      );
      if (nativeRawDot) return { blocked: true, reason: `hidden dotfile or directory (${nativeRawDot})` };
      const nativeNormDot = findBlockedDotSegment(
        path.posix.normalize(expanded).split('/').filter((s) => s.length > 0 && s !== '.'),
        true,
      );
      if (nativeNormDot) return { blocked: true, reason: `hidden dotfile or directory (${nativeNormDot})` };
    }
    const rawDot = findBlockedDotSegment(rawSegments, true);
    if (rawDot) return { blocked: true, reason: `hidden dotfile or directory (${rawDot})` };
    const normDot = findBlockedDotSegment(collapsedSegments, true);
    if (normDot) return { blocked: true, reason: `hidden dotfile or directory (${normDot})` };
    return { blocked: false };
  }

  const resolvedCleanLower = resolvedLower.replace(/\/+$/, '') || '/';
  const leafStateReason = checkLeafStateSensitivity(resolvedCleanLower);
  if (leafStateReason) return { blocked: true, reason: leafStateReason };

  const resolvedReason = checkSegmentsList(resolvedPosix.split('/').filter(Boolean));
  if (resolvedReason) return { blocked: true, reason: resolvedReason };

  // 4. Hidden basename is always blocked
  const base = pathMod.basename(resolved);
  if (base.startsWith('.') && base !== '.' && base !== '..') {
    return { blocked: true, reason: `hidden dotfile (${base})` };
  }

  // 5. Work-root relative dotfile/dot-dir checks vs $HOME hidden directory checks
  const resolveSymlinks = opts.resolveSymlinks !== false;
  const matchingWorkRoot = findMatchingWorkRoot(resolved, opts.workFileRoots, resolveSymlinks, platform);
  if (matchingWorkRoot) {
    let rootRelFromHome = relativeWithin(homeDir, matchingWorkRoot.root, true, platform);
    if (rootRelFromHome === null) {
      rootRelFromHome = relativeWithin(
        canonicalizeDarwinSystemAlias(homeDir, platform),
        canonicalizeDarwinSystemAlias(matchingWorkRoot.root, platform),
        true,
        platform,
      );
    }
    if (rootRelFromHome === null && resolveSymlinks) {
      const canonicalHome = tryCanonicalizeWithMissingLeaf(homeDir);
      const canonicalRoot = tryCanonicalizeWithMissingLeaf(matchingWorkRoot.root);
      if (canonicalHome && canonicalRoot) {
        rootRelFromHome = relativeWithin(canonicalHome, canonicalRoot, true, platform);
      }
    }
    if (rootRelFromHome) {
      if (rootRelFromHome.split('/').filter(Boolean).some((s) => SENSITIVE_HOME_CONFIG_DIRS.has(s.toLowerCase()))) {
        return { blocked: true, reason: 'sensitive home configuration directory' };
      }
    }
    const relInsideRoot = relativeWithin(matchingWorkRoot.root, matchingWorkRoot.target, false, platform);
    if (relInsideRoot) {
      const blockedDot = findBlockedDotSegment(relInsideRoot.split('/').filter(Boolean), true);
      if (blockedDot) return { blocked: true, reason: `hidden path inside work root (${blockedDot})` };
    }
    return { blocked: false };
  }

  // 6. Paths under $HOME outside explicit workFileRoots: block top-level hidden dirs & non-operational dot-dirs
  let relFromHome = relativeWithin(homeDir, resolved, false, platform);
  if (relFromHome === null) {
    relFromHome = relativeWithin(
      canonicalizeDarwinSystemAlias(homeDir, platform),
      canonicalizeDarwinSystemAlias(resolved, platform),
      false,
      platform,
    );
  }
  if (relFromHome === null && resolveSymlinks) {
    const canonicalHome = tryCanonicalizeWithMissingLeaf(homeDir);
    const canonicalResolved = tryCanonicalizeWithMissingLeaf(resolved);
    if (canonicalHome && canonicalResolved) {
      relFromHome = relativeWithin(canonicalHome, canonicalResolved, false, platform);
    }
  }
  if (relFromHome !== null) {
    const blockedDot = findBlockedDotSegment(relFromHome.split('/').filter(Boolean), true, 1);
    if (blockedDot) return { blocked: true, reason: `hidden home dotfile or directory (${blockedDot})` };
  }

  return { blocked: false };
}

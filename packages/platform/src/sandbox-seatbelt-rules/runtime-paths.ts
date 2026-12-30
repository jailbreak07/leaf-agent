// Dynamic discovery of strictly read-only macOS Seatbelt subpaths and carveout exemptions
// for bundled Leaf runtimes, user version managers, and symlinked CLI target binaries.

import fs from 'node:fs';
import path from 'node:path';
import {
  MACOS_HOME_RUNTIME_CARVEOUT_ENTRIES,
  MACOS_HOME_RUNTIME_READ_SUBPATHS,
  OAR_LAUNCHER_CTRL_DIR_PREFIX,
  SCHEME_FORBIDDEN_PATH_RE,
  SEATBELT_PROFILE_DIR_PREFIX,
  assertSafeAbsolutePosixPath,
  expandAndValidateSeatbeltPath,
  hasSeatbeltTraversalSegment,
  isSeatbeltPosixSubpath,
  normalizeDarwinAliasPath,
  safeRealpathSync,
} from './primitives.ts';

const SEATBELT_BROAD_PROTECTED_ROOTS = new Set([
  '/',
  '/Applications',
  '/Library',
  '/System',
  '/Users',
  '/Volumes',
  '/dev',
  '/etc',
  '/home',
  '/opt',
  '/private',
  '/private/etc',
  '/private/tmp',
  '/private/var',
  '/private/var/folders',
  '/tmp',
  '/usr',
  '/var',
  '/var/folders',
]);

const LEAF_APP_RESOURCES_RE = /^(\/.+?\/Leaf Agent\.app\/Contents\/Resources)(?:\/|$)/i;
const LEAF_UNPACKED_RUNTIME_RE = /^(\/.+?\/resources\/runtime)(?:\/(?:node\/bin|bin|packages\/cli\/dist)(?:\/|$)|$)/i;
const MACOS_APP_BUNDLE_CONTENTS_RE = /^(\/.+?\.app)\/Contents(?:\/|$)/i;

function isSafeSeatbeltReadSubpathDir(dir: string, homeDir?: string): boolean {
  if (!dir || !dir.startsWith('/') || SCHEME_FORBIDDEN_PATH_RE.test(dir) || hasSeatbeltTraversalSegment(dir)) {
    return false;
  }
  const norm = normalizeDarwinAliasPath(path.posix.normalize(dir).replace(/\/+$/, ''));
  if (!norm || norm === '/' || SEATBELT_BROAD_PROTECTED_ROOTS.has(norm)) {
    return false;
  }
  if (
    norm
      .split('/')
      .some((seg) => seg.startsWith(SEATBELT_PROFILE_DIR_PREFIX) || seg.startsWith(OAR_LAUNCHER_CTRL_DIR_PREFIX))
  ) {
    return false;
  }
  if (homeDir) {
    const normLower = norm.toLowerCase();
    const homeVariants = [homeDir];
    const realHome = safeRealpathSync(homeDir);
    if (realHome && realHome !== homeDir) homeVariants.push(realHome);
    for (const candidateHome of homeVariants) {
      const normHome = normalizeDarwinAliasPath(path.posix.normalize(candidateHome).replace(/\/+$/, '')).toLowerCase();
      // Never promote homeDir itself or any ancestor of homeDir (e.g. /Users) to a read subpath.
      if (normLower === normHome || isSeatbeltPosixSubpath(normLower, normHome)) {
        return false;
      }
    }
  }
  return true;
}

/**
 * Dynamically discovers read-only `Leaf Agent.app/Contents/Resources` (including macOS Gatekeeper
 * AppTranslocation mount paths `/private/var/folders/.../AppTranslocation/.../Leaf Agent.app/...`)
 * and unpacked `resources/runtime` roots from the active process and environment so Seatbelt
 * sandboxes can execute bundled Node 24, `bin/ctx`, and `ctx-bundle` without granting write access.
 */
export function collectLeafAppRuntimeReadSubpaths(
  opts: {
    readonly env?: NodeJS.ProcessEnv;
    readonly hostEnv?: NodeJS.ProcessEnv;
    readonly execPath?: string;
    readonly argv1?: string;
    readonly homeDir?: string;
    readonly isExplicitlyDeniedRead?: (candidate: string) => boolean;
  } = {},
): string[] {
  const candidates: string[] = [];
  const pushCandidate = (raw: string | undefined): void => {
    const trimmed = raw?.trim();
    if (!trimmed || !trimmed.startsWith('/')) return;
    candidates.push(trimmed);
  };

  pushCandidate(opts.env?.LEAF_NODE_BIN);
  pushCandidate(opts.hostEnv?.LEAF_NODE_BIN);
  pushCandidate(opts.execPath ?? process.execPath);
  pushCandidate(opts.argv1 ?? process.argv[1]);
  pushCandidate(opts.env?.LEAF_CONSOLE_DIST_DIR);
  pushCandidate(opts.hostEnv?.LEAF_CONSOLE_DIST_DIR);
  pushCandidate(opts.env?.LEAF_SKILLS_DIR);
  pushCandidate(opts.hostEnv?.LEAF_SKILLS_DIR);
  for (const rawPath of [opts.env?.PATH, opts.hostEnv?.PATH]) {
    if (!rawPath) continue;
    for (const seg of rawPath.split(':')) {
      pushCandidate(seg);
    }
  }

  const out = new Set<string>();
  const tryExtract = (raw: string): void => {
    if (SCHEME_FORBIDDEN_PATH_RE.test(raw) || hasSeatbeltTraversalSegment(raw)) return;
    let norm: string;
    try {
      norm = normalizeDarwinAliasPath(assertSafeAbsolutePosixPath(raw, 'Leaf runtime path'));
    } catch {
      return;
    }
    const appMatch = LEAF_APP_RESOURCES_RE.exec(norm);
    if (appMatch?.[1]) {
      const extracted = appMatch[1];
      if (isSafeSeatbeltReadSubpathDir(extracted, opts.homeDir) && !opts.isExplicitlyDeniedRead?.(extracted)) {
        out.add(extracted);
      }
      return;
    }
    const runtimeMatch = LEAF_UNPACKED_RUNTIME_RE.exec(norm);
    if (runtimeMatch?.[1]) {
      const extracted = runtimeMatch[1];
      if (isSafeSeatbeltReadSubpathDir(extracted, opts.homeDir) && !opts.isExplicitlyDeniedRead?.(extracted)) {
        out.add(extracted);
      }
    }
  };

  for (const cand of candidates) {
    tryExtract(cand);
    const real = safeRealpathSync(cand);
    if (real && real !== cand) {
      tryExtract(real);
    }
  }

  return [...out].sort();
}

/**
 * Expands `MACOS_HOME_RUNTIME_READ_SUBPATHS` against `homeDir`, excluding any path matched by
 * explicit user/policy `denyRead` rules. Strictly read-only (`file-read*` only).
 */
export function collectMacosHomeRuntimeReadSubpaths(
  homeDir: string,
  opts: { readonly isExplicitlyDeniedRead?: (candidate: string) => boolean } = {},
): string[] {
  const out = new Set<string>();
  for (const rel of MACOS_HOME_RUNTIME_READ_SUBPATHS) {
    try {
      const expanded = normalizeDarwinAliasPath(expandAndValidateSeatbeltPath(rel, homeDir, 'macOS runtime path'));
      if (isSafeSeatbeltReadSubpathDir(expanded, homeDir) && !opts.isExplicitlyDeniedRead?.(expanded)) {
        out.add(expanded);
      }
    } catch {
      // Ignore invalid homeDir combinations
    }
  }
  return [...out].sort();
}

/**
 * Builds `subpathExemptions` for `formatDenyFilterLines(readDeny, ...)` so broad parent denies
 * do not shadow narrow read-only CLI runtime subpaths unless explicitly denied by user policy.
 * NEVER pass these exemptions to `writeDeny`.
 */
export function buildMacosReadDenySubpathExemptions(
  homeDir: string,
  opts: { readonly isExplicitlyDeniedRead?: (candidate: string) => boolean } = {},
): Map<string, string[]> {
  const exemptions = new Map<string, string[]>();
  for (const [parentRel, childrenRel] of MACOS_HOME_RUNTIME_CARVEOUT_ENTRIES) {
    try {
      const parent = normalizeDarwinAliasPath(
        expandAndValidateSeatbeltPath(parentRel, homeDir, 'macOS carveout parent'),
      );
      if (opts.isExplicitlyDeniedRead?.(parent)) {
        continue;
      }
      const allowedChildren: string[] = [];
      for (const childRel of childrenRel) {
        const child = normalizeDarwinAliasPath(
          expandAndValidateSeatbeltPath(childRel, homeDir, 'macOS carveout child'),
        );
        if (!opts.isExplicitlyDeniedRead?.(child)) {
          allowedChildren.push(child);
        }
      }
      if (allowedChildren.length > 0) {
        exemptions.set(parent, allowedChildren.sort());
      }
    } catch {
      // Ignore invalid paths
    }
  }
  return exemptions;
}

/**
 * Given a `targetBin` (potentially a symlink such as `~/.nvm/versions/node/v22.x/bin/codex` ->
 * `../lib/node_modules/@openai/codex/bin/codex.js`), collects the strictly read-only directories
 * and literals needed to execute it inside macOS Seatbelt:
 * - symlink parent directory & any resolved sibling `node` interpreter directory;
 * - `realpathSync` target directory and enclosing npm package root / `node_modules` directory;
 * - enclosing `.app` bundle root when `targetBin` resides inside `*.app/Contents/...`.
 * Never promotes `homeDir`, system roots, `/tmp`, `/var`, or explicitly denied paths.
 */
export function collectMacosTargetBinReadOnlyPaths(
  targetBin: string,
  opts: {
    readonly homeDir?: string;
    readonly isExplicitlyDeniedRead?: (candidate: string) => boolean;
  } = {},
): { subpaths: string[]; literals: string[] } {
  const trimmed = typeof targetBin === 'string' ? targetBin.trim() : '';
  if (!trimmed || !trimmed.startsWith('/') || SCHEME_FORBIDDEN_PATH_RE.test(trimmed) || hasSeatbeltTraversalSegment(trimmed)) {
    return { subpaths: [], literals: [] };
  }

  let rawCleaned: string;
  try {
    rawCleaned = assertSafeAbsolutePosixPath(trimmed, 'targetBin');
  } catch {
    return { subpaths: [], literals: [] };
  }
  const cleaned = normalizeDarwinAliasPath(rawCleaned);
  // Resolve the caller's home root before comparing discovered paths. The
  // desktop may pass a symlink spelling such as /tmp/<link>/home while
  // fs.realpath() returns the physical target. Comparing both spellings can
  // accidentally promote the home directory itself as a read subpath.
  const safeHomeDir = opts.homeDir
    ? normalizeDarwinAliasPath(safeRealpathSync(opts.homeDir) ?? opts.homeDir)
    : undefined;

  const subpaths = new Set<string>();
  const literals = new Set<string>();
  const isDenied = (p: string): boolean => Boolean(opts.isExplicitlyDeniedRead?.(p));

  const addSubpathIfSafe = (dir: string): boolean => {
    if (!dir || SCHEME_FORBIDDEN_PATH_RE.test(dir) || hasSeatbeltTraversalSegment(dir)) return false;
    let norm: string;
    try {
      norm = normalizeDarwinAliasPath(assertSafeAbsolutePosixPath(dir, 'targetBin dir'));
    } catch {
      return false;
    }
    if (!isSafeSeatbeltReadSubpathDir(norm, safeHomeDir) || isDenied(norm)) {
      return false;
    }
    subpaths.add(norm);
    return true;
  };

  const addFileOrDir = (filePath: string): void => {
    const dir = path.posix.dirname(filePath);
    if (!addSubpathIfSafe(dir) && !isDenied(filePath)) {
      literals.add(normalizeDarwinAliasPath(filePath));
    }
  };

  const addAppBundleIfMatched = (p: string): void => {
    const appMatch = MACOS_APP_BUNDLE_CONTENTS_RE.exec(p);
    if (appMatch?.[1]) {
      addSubpathIfSafe(appMatch[1]);
    }
  };

  addFileOrDir(cleaned);
  addAppBundleIfMatched(cleaned);

  const rawSymlinkDir = path.posix.dirname(rawCleaned);
  const realSymlinkDir = safeRealpathSync(rawSymlinkDir);
  if (realSymlinkDir) {
    addSubpathIfSafe(realSymlinkDir);
  }

  // If the symlink bin dir contains a sibling `node` (potentially itself a symlink, e.g. Homebrew),
  // include the resolved interpreter's bin directory as read-only too.
  for (const binDir of new Set([rawSymlinkDir, ...(realSymlinkDir ? [realSymlinkDir] : [])])) {
    const siblingNode = path.posix.join(binDir, 'node');
    const realSiblingNode = safeRealpathSync(siblingNode);
    if (realSiblingNode) {
      addSubpathIfSafe(path.posix.dirname(realSiblingNode));
    }
  }

  const realTarget = safeRealpathSync(rawCleaned);
  if (realTarget) {
    let rawReal: string | null = null;
    try {
      rawReal = assertSafeAbsolutePosixPath(realTarget, 'targetBin realpath');
    } catch {
      rawReal = null;
    }
    if (rawReal) {
      const normReal = normalizeDarwinAliasPath(rawReal);
      addFileOrDir(normReal);
      addAppBundleIfMatched(normReal);

      // Walk up from resolved target dir (on host fs) to include enclosing package root (`package.json`) and `node_modules`.
      let curRaw = path.posix.dirname(rawReal);
      for (let depth = 0; depth < 6; depth += 1) {
        const curNorm = normalizeDarwinAliasPath(curRaw);
        if (!isSafeSeatbeltReadSubpathDir(curNorm, safeHomeDir) || isDenied(curNorm)) {
          break;
        }
        const base = path.posix.basename(curRaw);
        if (base === 'node_modules') {
          subpaths.add(curNorm);
          break;
        }
        try {
          if (
            fs.existsSync(path.join(curRaw, 'package.json')) ||
            fs.existsSync(path.join(curRaw, 'node_modules'))
          ) {
            subpaths.add(curNorm);
          }
        } catch {
          // Ignore fs errors during package-root probe
        }
        const parent = path.posix.dirname(curRaw);
        if (parent === curRaw) break;
        curRaw = parent;
      }
    }
  }

  return {
    subpaths: [...subpaths].sort(),
    literals: [...literals].sort(),
  };
}

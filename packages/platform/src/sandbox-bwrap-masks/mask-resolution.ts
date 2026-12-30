// Cached glob pattern compilation, worktree item matching, and ancestor-pruned
// mask target resolution for Linux bubblewrap (`bwrap`) sandboxes.

import path from 'node:path';
import { globPatternToRegex } from '../security-policy/sensitive-path-rules.ts';
import {
  SYSTEM_PROTECTED_ROOTS,
  containsGlobChars,
  expandTildeWithHome,
  isExemptEnvTemplateFileName,
  isPosixSubpath,
  safeRealpathStrict,
  safeStat,
} from './fs-helpers.ts';
import type { WorktreeScanItem } from './worktree-scan.ts';

const MAX_COMPILED_GLOB_CACHE_ENTRIES = 2_048;
const ENV_GLOB_PATTERN_RE = /^(?:\*\*\/)?(?:\*\.env(?:\.\*|\*)|\.env(?:\.\*|\*))$/i;

interface CompiledGlobPattern {
  readonly isAbs: boolean;
  readonly hasSlash: boolean;
  readonly matchBasenameOnly: boolean;
  readonly isEnvGlob: boolean;
  readonly exactLowerBasename?: string;
  readonly lowerSuffix?: string;
  readonly regex: RegExp;
}

const compiledGlobCache = new Map<string, CompiledGlobPattern>();

export function getCompiledGlobCacheSizeForTest(): number {
  return compiledGlobCache.size;
}

function compileGlobPattern(rawPattern: string, homeDir: string): CompiledGlobPattern {
  const expanded = expandTildeWithHome(rawPattern.trim(), homeDir);
  const normalized = expanded.replace(/^\.\//, '').replace(/\\/g, '/');
  const isAbs = path.isAbsolute(expanded);
  const cacheKey = `${isAbs ? '1' : '0'}\0${normalized}`;
  const cached = compiledGlobCache.get(cacheKey);
  if (cached) return cached;

  const hasSlash = normalized.includes('/');
  const isEnvGlob = !isAbs && ENV_GLOB_PATTERN_RE.test(normalized);

  let matchBasenameOnly = !isAbs && !hasSlash;
  let exactLowerBasename: string | undefined;
  let lowerSuffix: string | undefined;
  let regexSource = normalized;

  if (!isAbs && normalized.startsWith('**/')) {
    const tail = normalized.slice(3);
    if (tail && !tail.includes('/')) {
      matchBasenameOnly = true;
      regexSource = tail;
      if (!containsGlobChars(tail)) {
        exactLowerBasename = tail.toLowerCase();
      } else if (tail.startsWith('*.') && !containsGlobChars(tail.slice(1))) {
        lowerSuffix = tail.slice(1).toLowerCase();
      }
    }
  } else if (matchBasenameOnly && normalized.startsWith('*.') && !containsGlobChars(normalized.slice(1))) {
    lowerSuffix = normalized.slice(1).toLowerCase();
  }

  const compiled: CompiledGlobPattern = {
    isAbs,
    hasSlash,
    matchBasenameOnly,
    isEnvGlob,
    ...(exactLowerBasename !== undefined ? { exactLowerBasename } : {}),
    ...(lowerSuffix !== undefined ? { lowerSuffix } : {}),
    regex: globPatternToRegex(regexSource, { caseInsensitive: true }),
  };

  if (compiledGlobCache.size >= MAX_COMPILED_GLOB_CACHE_ENTRIES) {
    const oldestKey = compiledGlobCache.keys().next().value;
    if (oldestKey !== undefined) compiledGlobCache.delete(oldestKey);
  }
  compiledGlobCache.set(cacheKey, compiled);
  return compiled;
}

function matchesCompiledGlob(item: WorktreeScanItem, lowerBase: string, compiled: CompiledGlobPattern): boolean {
  if (compiled.isEnvGlob && !item.isDirectory && !item.isSymbolicLink && isExemptEnvTemplateFileName(item.baseName)) {
    return false;
  }
  if (compiled.exactLowerBasename !== undefined) {
    return lowerBase === compiled.exactLowerBasename;
  }
  if (compiled.lowerSuffix !== undefined) {
    return lowerBase.endsWith(compiled.lowerSuffix);
  }
  if (compiled.isAbs) return compiled.regex.test(item.absPath.replace(/\\/g, '/'));
  if (compiled.matchBasenameOnly) return compiled.regex.test(item.baseName);
  return compiled.regex.test(item.relPosix);
}

export interface MaskTarget {
  readonly realPath: string;
  readonly isDirectory: boolean;
}

export function collectResolvedMasks(
  entries: readonly string[],
  realWorktreeRoot: string,
  hostHomeDir: string,
  worktreeItems: readonly WorktreeScanItem[],
  protectAncestorsOf: readonly string[],
  extraRelativeRoots: readonly string[] = [],
): MaskTarget[] {
  const byPath = new Map<string, boolean>();
  const exactBasenames = new Set<string>();
  const suffixes: string[] = [];
  const remainingGlobs: CompiledGlobPattern[] = [];

  const addTarget = (candidatePath: string): void => {
    const st = safeStat(candidatePath);
    if (!st) return;
    const real = safeRealpathStrict(candidatePath);
    if (!real) return;
    if (SYSTEM_PROTECTED_ROOTS.has(real)) return;
    if (st.isDirectory()) {
      for (const keep of protectAncestorsOf) {
        if (isPosixSubpath(real, keep) && real !== keep) return;
        if (real === realWorktreeRoot) return;
      }
    }
    byPath.set(real, st.isDirectory());
  };

  for (const rawEntry of entries) {
    const trimmed = rawEntry.trim();
    if (!trimmed || trimmed.includes('\0')) continue;
    if (containsGlobChars(trimmed)) {
      const compiled = compileGlobPattern(trimmed, hostHomeDir);
      if (!compiled.isEnvGlob && compiled.exactLowerBasename !== undefined) {
        exactBasenames.add(compiled.exactLowerBasename);
      } else if (!compiled.isEnvGlob && compiled.lowerSuffix !== undefined) {
        if (!suffixes.includes(compiled.lowerSuffix)) suffixes.push(compiled.lowerSuffix);
      } else {
        remainingGlobs.push(compiled);
      }
      continue;
    }
    const expanded = expandTildeWithHome(trimmed, hostHomeDir);
    if (path.isAbsolute(expanded)) {
      addTarget(path.resolve(expanded));
    } else {
      addTarget(path.resolve(realWorktreeRoot, expanded));
      for (const extraRoot of extraRelativeRoots) {
        addTarget(path.resolve(extraRoot, expanded));
      }
    }
  }

  if (exactBasenames.size > 0 || suffixes.length > 0 || remainingGlobs.length > 0) {
    for (const item of worktreeItems) {
      const lowerBase = item.baseName.toLowerCase();
      let matched = exactBasenames.has(lowerBase);
      if (!matched && suffixes.length > 0) {
        for (let i = 0; i < suffixes.length; i += 1) {
          if (lowerBase.endsWith(suffixes[i]!)) {
            matched = true;
            break;
          }
        }
      }
      if (!matched && remainingGlobs.length > 0) {
        for (let i = 0; i < remainingGlobs.length; i += 1) {
          if (matchesCompiledGlob(item, lowerBase, remainingGlobs[i]!)) {
            matched = true;
            break;
          }
        }
      }
      if (matched) {
        addTarget(item.absPath);
      }
    }
  }

  const sorted = [...byPath.entries()]
    .map(([realPath, isDirectory]) => ({ realPath, isDirectory }))
    .sort((a, b) => a.realPath.length - b.realPath.length || a.realPath.localeCompare(b.realPath));

  const maskedDirSet = new Set<string>();
  const pruned: MaskTarget[] = [];
  for (const target of sorted) {
    let covered = false;
    let cur = path.dirname(target.realPath);
    while (cur !== target.realPath) {
      if (maskedDirSet.has(cur)) {
        covered = true;
        break;
      }
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
    if (covered) continue;
    if (target.isDirectory) maskedDirSet.add(target.realPath);
    pruned.push(target);
  }
  return pruned;
}

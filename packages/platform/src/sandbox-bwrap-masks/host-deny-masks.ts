// Host-level explicit deny-read matcher and runtime secret/DB/traces/sibling-home mask collection
// shared across Linux `bwrap` (`@leaf/execd` & standalone OAR) and macOS Seatbelt.

import fs from 'node:fs';
import path from 'node:path';
import { globPatternToRegex } from '../security-policy/sensitive-path-rules.ts';
import {
  SYSTEM_PROTECTED_ROOTS,
  containsGlobChars,
  expandTildeWithHome,
  isNormalizedPosixSubpath,
  isPosixSubpath,
  isUnderDevShm,
  safeRealpathStrict,
  safeStat,
} from './fs-helpers.ts';

export const HOST_HOME_CLI_CREDENTIAL_PATHS: readonly string[] = Object.freeze([
  '~/.gemini',
  '~/.codex',
  '~/.claude',
  '~/.claude.json',
  '~/.pi',
  '~/.local',
  '~/.gitconfig',
]);

export const HOST_DEFAULT_STATE_DB_PATHS: readonly string[] = Object.freeze([
  '/var/lib/leaf/state.db',
  '/var/lib/leaf/v4/state.db',
  '/var/lib/leaf/cutover/current/state.db',
  '/var/lib/leaf-dev/state.db',
  '/var/lib/leaf-dev/v4/state.db',
]);

export const HOST_DEFAULT_IM_STATE_DB_PATHS: readonly string[] = Object.freeze([
  '/var/lib/leaf/im-state.db',
  '/var/lib/leaf/v4/im-state.db',
  '/var/lib/leaf/cutover/current/im-state.db',
  '/var/lib/leaf-dev/im-state.db',
  '/var/lib/leaf-dev/v4/im-state.db',
]);

export const HOST_DEFAULT_TRACES_DIR_PATHS: readonly string[] = Object.freeze([
  '/var/lib/leaf/traces',
  '/var/lib/leaf/v4/traces',
  '/var/lib/leaf/cutover/current/traces',
  '/var/lib/leaf-dev/traces',
  '/var/lib/leaf-dev/v4/traces',
]);

export interface ExplicitDenyReadMatcher {
  readonly explicitDenyReadSet: ReadonlySet<string>;
  readonly explicitDenyReadGlobs: readonly RegExp[];
  isExplicitlyDeniedRead(rawPath: string): boolean;
}

/** Compiles explicit `denyRead` literal paths and globs into a reusable matcher. */
export function createExplicitDenyReadMatcher(
  entries: readonly string[],
  realWorktreeRoot: string,
  hostHomeDir: string,
): ExplicitDenyReadMatcher {
  const explicitDenyReadSet = new Set<string>();
  const explicitDenyReadGlobs: RegExp[] = [];
  const compiledGlobs: Array<{ readonly regex: RegExp; readonly hasSlash: boolean; readonly isAbs: boolean }> = [];
  const normWorktreeRoot = path.resolve(realWorktreeRoot).replace(/\\/g, '/');
  for (const raw of entries) {
    const exp = expandTildeWithHome(raw.trim(), hostHomeDir);
    if (!exp || exp.includes('\0')) continue;
    if (!containsGlobChars(exp)) {
      const abs = path.isAbsolute(exp) ? path.resolve(exp) : path.resolve(realWorktreeRoot, exp);
      explicitDenyReadSet.add(abs);
      const real = safeRealpathStrict(abs);
      if (real) explicitDenyReadSet.add(real);
    } else {
      const normalized = exp.replace(/\\/g, '/').replace(/^\.\//, '');
      const regex = globPatternToRegex(normalized, { caseInsensitive: true });
      explicitDenyReadGlobs.push(regex);
      compiledGlobs.push({
        regex,
        hasSlash: normalized.includes('/'),
        isAbs: path.isAbsolute(exp) || normalized.startsWith('/'),
      });
    }
  }
  const matchesCompiledGlobs = (normPath: string): boolean => {
    let cur = normPath.replace(/\/+$/, '') || '/';
    while (cur && cur !== '/') {
      const base = path.posix.basename(cur);
      const rel = isNormalizedPosixSubpath(normWorktreeRoot, cur) && cur !== normWorktreeRoot
        ? cur.slice(normWorktreeRoot === '/' ? 1 : normWorktreeRoot.length + 1)
        : null;
      for (const glob of compiledGlobs) {
        if (glob.regex.test(cur)) return true;
        if (!glob.hasSlash && base && glob.regex.test(base)) return true;
        if (rel !== null && !glob.isAbs && glob.regex.test(rel)) return true;
      }
      const parent = path.posix.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
    return false;
  };
  const isExplicitlyDeniedRead = (rawPath: string): boolean => {
    const exp = expandTildeWithHome(rawPath.trim(), hostHomeDir);
    if (!exp || exp.includes('\0')) return false;
    const abs = path.isAbsolute(exp) ? path.resolve(exp) : path.resolve(realWorktreeRoot, exp);
    if (explicitDenyReadSet.has(abs)) return true;
    const real = safeRealpathStrict(abs);
    if (real && explicitDenyReadSet.has(real)) return true;
    for (const denied of explicitDenyReadSet) {
      if (isPosixSubpath(denied, abs) || (real && isPosixSubpath(denied, real))) return true;
    }
    if (compiledGlobs.length > 0) {
      const normAbs = abs.replace(/\\/g, '/');
      if (matchesCompiledGlobs(normAbs)) return true;
      if (real) {
        const normReal = real.replace(/\\/g, '/');
        if (normReal !== normAbs && matchesCompiledGlobs(normReal)) return true;
      }
    }
    return false;
  };
  return { explicitDenyReadSet, explicitDenyReadGlobs, isExplicitlyDeniedRead };
}

export interface CollectHostRuntimeDenyReadOptions {
  readonly hostEnv: NodeJS.ProcessEnv;
  readonly childEnv: NodeJS.ProcessEnv;
  readonly hostHomeDir: string;
  readonly realWorktreeRoot: string;
  readonly protectAncestorsOf?: readonly string[];
  readonly grantedStateDbReal?: string | null;
  readonly grantedTracesDirReal?: string | null;
  /** When `true` (default for Linux bwrap with `--dev /dev`), skips `/dev/shm` home-dir enumeration. */
  readonly skipDevShmHomes?: boolean;
}

/**
 * Collects host runtime secret/DB/traces/sibling-home denyRead mask paths shared across
 * Linux `bwrap` (`@leaf/execd` & standalone OAR) and macOS Seatbelt.
 */
export function collectHostRuntimeDenyReadMasks(opts: CollectHostRuntimeDenyReadOptions): string[] {
  const {
    hostEnv,
    childEnv,
    hostHomeDir,
    realWorktreeRoot,
    protectAncestorsOf = [],
    grantedStateDbReal = null,
    grantedTracesDirReal = null,
    skipDevShmHomes = true,
  } = opts;
  const masks: string[] = [];

  const pushIfUngrantedDb = (candidate: string | undefined): void => {
    const trimmed = candidate?.trim();
    if (!trimmed) return;
    const abs = path.resolve(trimmed);
    const real = safeRealpathStrict(abs) ?? abs;
    if (grantedStateDbReal && real === grantedStateDbReal) return;
    masks.push(abs, `${abs}-wal`, `${abs}-shm`);
  };
  const pushIfUngrantedTraces = (candidate: string | undefined): void => {
    const trimmed = candidate?.trim();
    if (!trimmed) return;
    const abs = path.resolve(trimmed);
    const real = safeRealpathStrict(abs) ?? abs;
    if (grantedTracesDirReal && real === grantedTracesDirReal) return;
    masks.push(abs);
  };

  const hostEnvFile = hostEnv.LEAF_ENV_FILE?.trim();
  if (hostEnvFile) {
    const absEnvFile = path.resolve(hostEnvFile);
    masks.push(absEnvFile);
    const parentDir = path.dirname(absEnvFile);
    const realParent = safeRealpathStrict(parentDir) ?? parentDir;
    const protectsAncestor =
      realParent === realWorktreeRoot ||
      protectAncestorsOf.some((keep) => isPosixSubpath(realParent, keep));
    if (parentDir && !SYSTEM_PROTECTED_ROOTS.has(parentDir) && !SYSTEM_PROTECTED_ROOTS.has(realParent) && !protectsAncestor) {
      masks.push(parentDir);
    }
  }
  for (const secretPathKey of ['LEAF_CONFIG_DIR', 'LEAF_PROVIDER_KEYS_FILE'] as const) {
    const val = hostEnv[secretPathKey]?.trim();
    if (val) masks.push(path.resolve(val));
  }
  pushIfUngrantedDb(hostEnv.LEAF_STATE_DB);
  const hostDataDir = hostEnv.LEAF_DATA_DIR?.trim();
  if (hostDataDir) {
    pushIfUngrantedDb(path.join(hostDataDir, 'state.db'));
    const hostImDb = path.join(hostDataDir, 'im-state.db');
    masks.push(hostImDb, `${hostImDb}-wal`, `${hostImDb}-shm`);
    pushIfUngrantedTraces(path.join(hostDataDir, 'traces'));
  }
  pushIfUngrantedTraces(hostEnv.LEAF_TRACES_DIR);
  for (const p of HOST_DEFAULT_STATE_DB_PATHS) pushIfUngrantedDb(p);
  for (const p of HOST_DEFAULT_IM_STATE_DB_PATHS) masks.push(p, `${p}-wal`, `${p}-shm`);
  for (const p of HOST_DEFAULT_TRACES_DIR_PATHS) pushIfUngrantedTraces(p);

  const maskDirOrSiblingsAroundProtected = (candidateDir: string): void => {
    const realDir = safeRealpathStrict(candidateDir);
    if (!realDir || SYSTEM_PROTECTED_ROOTS.has(realDir)) return;
    if (skipDevShmHomes && isUnderDevShm(realDir)) return;
    const st = safeStat(realDir);
    if (!st) return;
    if (!st.isDirectory()) {
      masks.push(realDir);
      return;
    }
    const protectedChildren = protectAncestorsOf.filter(
      (keep) => isPosixSubpath(realDir, keep) && keep !== realDir,
    );
    if (protectedChildren.length === 0) {
      if (realDir !== realWorktreeRoot) masks.push(realDir);
      return;
    }
    const visited = new Set<string>();
    const queue: string[] = [realDir];
    while (queue.length > 0) {
      const dir = queue.shift()!;
      if (visited.has(dir)) continue;
      visited.add(dir);
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const ent of entries) {
        const childAbs = path.join(dir, ent.name);
        const childReal = safeRealpathStrict(childAbs) ?? childAbs;
        if (protectedChildren.some((keep) => keep === childReal)) {
          continue;
        }
        if (protectedChildren.some((keep) => isPosixSubpath(childReal, keep))) {
          queue.push(childReal);
        } else {
          masks.push(childReal);
        }
      }
    }
  };

  for (const envObj of hostEnv === childEnv ? [hostEnv] : [hostEnv, childEnv]) {
    for (const [key, rawVal] of Object.entries(envObj)) {
      const val = rawVal?.trim();
      if (!val || val.includes('\0')) continue;
      const upper = key.toUpperCase();
      if (
        upper === 'LEAF_DELEGATE_HOMES_DIR' ||
        upper === 'LEAF_EPHEMERAL_HOME_ROOT' ||
        upper === 'LEAF_AGY_HOMES_DIR' ||
        upper.endsWith('_SEED_HOME')
      ) {
        const expanded = expandTildeWithHome(val, hostHomeDir);
        const abs = path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(realWorktreeRoot, expanded);
        if (!skipDevShmHomes || !isUnderDevShm(abs)) {
          maskDirOrSiblingsAroundProtected(abs);
        }
      } else if (upper === 'GIT_ASKPASS') {
        const expanded = expandTildeWithHome(val, hostHomeDir);
        const abs = path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(realWorktreeRoot, expanded);
        masks.push(abs);
      }
    }
  }
  for (const candidateDataDir of [hostDataDir, childEnv.LEAF_DATA_DIR?.trim()]) {
    if (!candidateDataDir || candidateDataDir.includes('\0')) continue;
    const expanded = expandTildeWithHome(candidateDataDir, hostHomeDir);
    const absDataDir = path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(realWorktreeRoot, expanded);
    for (const homeSubdir of ['ephemeral-homes', 'delegate-homes', 'harness-homes', 'agy-homes'] as const) {
      const homeRoot = path.join(absDataDir, homeSubdir);
      if (!skipDevShmHomes || !isUnderDevShm(homeRoot)) {
        maskDirOrSiblingsAroundProtected(homeRoot);
      }
    }
  }

  return masks;
}

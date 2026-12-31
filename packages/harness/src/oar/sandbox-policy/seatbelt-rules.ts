// macOS Seatbelt static policy tables and read-only runtime / local CLI auth allowance collectors.
// Zero process lifecycle state; zero top-level await.

import path from 'node:path';
import {
  MACOS_CLI_APP_READ_SUBPATHS,
  OAR_LAUNCHER_CTRL_DIR_PREFIX,
  SCHEME_FORBIDDEN_PATH_RE,
  SEATBELT_PROFILE_DIR_PREFIX,
  SYSTEM_PROTECTED_ROOTS,
  assertSafeAbsolutePosixPath,
  buildMacosReadDenySubpathExemptions,
  collectLeafAppRuntimeReadSubpaths,
  collectMacosHomeRuntimeReadSubpaths,
  collectMacosTargetBinReadOnlyPaths,
  expandAndValidateSeatbeltPath,
  hasSeatbeltTraversalSegment,
  isSeatbeltPosixSubpath,
  normalizeDarwinAliasPath,
} from '../../../../platform/src/index.ts';
import { safeRealpath, type StandaloneReadOnlySeatbeltOptions } from './probes.ts';

export const SEATBELT_NETWORK_MACH_SERVICES: readonly string[] = Object.freeze([
  'com.apple.dnssd.service',
  'com.apple.SystemConfiguration.configd',
  'com.apple.trustd.agent',
]);

export const SEATBELT_KEYCHAIN_MACH_SERVICES: readonly string[] = Object.freeze([
  'com.apple.SecurityServer',
  'com.apple.securityd',
]);

const MACOS_EXTRA_SYSTEM_READ_SUBPATHS: readonly string[] = Object.freeze([
  '/Applications/ChatGPT.app',
  '/opt/local',
  '/nix',
]);

const MACOS_EXTRA_HOME_RUNTIME_READ_SUBPATHS: readonly string[] = Object.freeze([
  '~/.local/share/fnm',
  '~/.local/share/pnpm',
  '~/Library/Application Support/fnm',
  '~/Library/pnpm',
  '~/Library/Application Support/Claude/claude-code',
  '~/.claude/local',
  '~/.asdf',
  '~/.bun',
  '~/.npm-global',
  '~/.antigravity',
  '~/.opencode',
  '~/.config/yarn',
  '~/.config/nvm',
]);

const MACOS_EXTRA_HOME_RUNTIME_CARVEOUT_ENTRIES: ReadonlyArray<readonly [string, readonly string[]]> = Object.freeze([
  ['~/.local', Object.freeze(['~/.local/share/fnm', '~/.local/share/pnpm'])],
  ['~/.claude', Object.freeze(['~/.claude/local'])],
  ['~/.config', Object.freeze(['~/.config/yarn', '~/.config/nvm'])],
]);

interface LocalCliAuthSpec {
  readonly keychains?: boolean;
  readonly subpaths?: readonly string[];
  readonly literals?: readonly string[];
  readonly envVars?: readonly string[];
  /** Scoped subdirectory names joined under `$XDG_DATA_HOME` (never grants the full XDG data root). */
  readonly xdgDataSubdirs?: readonly string[];
  /** Scoped subdirectory names joined under `$XDG_CONFIG_HOME` (never grants the full XDG config root). */
  readonly xdgConfigSubdirs?: readonly string[];
  /**
   * Minimal non-code, non-credential runtime state subpaths that require `file-write*`
   * in local desktop `read_only` mode (e.g. OpenCode log dir, Pi lockfile directories).
   * NEVER includes code workspaces, settings files, or auth files.
   */
  readonly runtimeWriteSubpaths?: readonly string[];
  /** Scoped subdirectories under `$XDG_DATA_HOME` requiring `file-write*` (e.g. `opencode/log`). */
  readonly xdgDataWriteSubdirs?: readonly string[];
  /** Relative lockfile/state subpaths under custom `envVars` directories requiring `file-write*`. */
  readonly envVarWriteSubpaths?: readonly string[];
}

const LOCAL_CLI_RUNTIME_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  agy: 'antigravity',
  'kimi-code': 'kimi',
});

const LOCAL_CLI_AUTH_SPECS: Readonly<Record<string, LocalCliAuthSpec>> = Object.freeze({
  claude: {
    keychains: true,
    subpaths: ['~/.claude'],
    literals: ['~/.claude.json'],
    envVars: ['CLAUDE_CONFIG_DIR'],
  },
  codex: {
    keychains: true,
    subpaths: ['~/.codex'],
    envVars: ['CODEX_HOME'],
  },
  antigravity: {
    keychains: true,
    subpaths: ['~/.gemini', '~/.antigravity'],
    envVars: ['AGY_HOME', 'GEMINI_HOME'],
  },
  opencode: {
    subpaths: ['~/.config/opencode', '~/.local/share/opencode'],
    envVars: ['OPENCODE_CONFIG_DIR'],
    xdgConfigSubdirs: ['opencode'],
    xdgDataSubdirs: ['opencode'],
    runtimeWriteSubpaths: ['~/.local/share/opencode/log'],
    xdgDataWriteSubdirs: ['opencode/log'],
  },
  devin: {
    keychains: true,
    subpaths: [
      '~/.local/share/devin',
      '~/.config/devin',
      '~/.devin',
      '~/Library/Application Support/devin',
    ],
    xdgDataSubdirs: ['devin'],
    xdgConfigSubdirs: ['devin'],
  },
  kimi: {
    subpaths: ['~/.kimi-code', '~/.kimi'],
    envVars: ['KIMI_CODE_HOME'],
  },
  pi: {
    subpaths: ['~/.pi'],
    envVars: ['PI_CODING_AGENT_DIR', 'OAR_PI_AGENT_DIR'],
    runtimeWriteSubpaths: ['~/.pi/agent/settings.json.lock', '~/.pi/agent/auth.json.lock'],
    envVarWriteSubpaths: ['settings.json.lock', 'auth.json.lock'],
  },
});

export function addDarwinPathVariants(targetSet: Set<string>, rawPath: string): void {
  const norm = normalizeDarwinAliasPath(assertSafeAbsolutePosixPath(rawPath, 'seatbelt path'));
  targetSet.add(norm);
  if (rawPath !== norm && !SCHEME_FORBIDDEN_PATH_RE.test(rawPath)) {
    const cleanRaw = path.posix.normalize(rawPath).replace(/\/+$/, '');
    if (cleanRaw && cleanRaw !== '/') targetSet.add(cleanRaw);
  }
  if (norm.startsWith('/private/')) {
    const alias = norm.slice('/private'.length);
    if (alias && alias !== '/') targetSet.add(alias);
  }
}

export function collectSeatbeltMacosRuntimeAllowances(params: {
  readonly homeDir: string;
  readonly childEnv: NodeJS.ProcessEnv;
  readonly hostEnv: NodeJS.ProcessEnv;
  readonly options: StandaloneReadOnlySeatbeltOptions;
  readonly isExplicitlyDeniedRead: (targetPath: string) => boolean;
  readonly readSubpaths: Set<string>;
  readonly readLiterals: Set<string>;
}): Map<string, readonly string[]> {
  const { homeDir, childEnv, hostEnv, options, isExplicitlyDeniedRead, readSubpaths, readLiterals } = params;

  for (const appSubpath of [...MACOS_CLI_APP_READ_SUBPATHS, ...MACOS_EXTRA_SYSTEM_READ_SUBPATHS]) {
    if (!isExplicitlyDeniedRead(appSubpath)) {
      readSubpaths.add(appSubpath);
    }
  }
  for (const homeRuntimeSubpath of collectMacosHomeRuntimeReadSubpaths(homeDir, { isExplicitlyDeniedRead })) {
    readSubpaths.add(homeRuntimeSubpath);
  }
  for (const extraHomeRel of MACOS_EXTRA_HOME_RUNTIME_READ_SUBPATHS) {
    try {
      const expanded = normalizeDarwinAliasPath(
        expandAndValidateSeatbeltPath(extraHomeRel, homeDir, 'macOS extra runtime path'),
      );
      if (expanded.toLowerCase() !== homeDir.toLowerCase() && !isExplicitlyDeniedRead(expanded)) {
        readSubpaths.add(expanded);
      }
    } catch {
      // Ignore invalid homeDir combinations
    }
  }
  for (const leafRuntimeSubpath of collectLeafAppRuntimeReadSubpaths({
    env: childEnv,
    hostEnv,
    execPath: options.processExecPath,
    argv1: options.processArgv1,
    homeDir,
    isExplicitlyDeniedRead,
  })) {
    addDarwinPathVariants(readSubpaths, leafRuntimeSubpath);
  }
  if (options.targetBin) {
    const targetBinRo = collectMacosTargetBinReadOnlyPaths(options.targetBin, {
      homeDir,
      isExplicitlyDeniedRead,
    });
    for (const sub of targetBinRo.subpaths) {
      addDarwinPathVariants(readSubpaths, sub);
    }
    for (const lit of targetBinRo.literals) {
      readLiterals.add(lit);
    }
  }

  const readDenySubpathExemptions = buildMacosReadDenySubpathExemptions(homeDir, { isExplicitlyDeniedRead });
  for (const [parentRel, childrenRel] of MACOS_EXTRA_HOME_RUNTIME_CARVEOUT_ENTRIES) {
    try {
      const parent = normalizeDarwinAliasPath(
        expandAndValidateSeatbeltPath(parentRel, homeDir, 'macOS extra carveout parent'),
      );
      if (isExplicitlyDeniedRead(parent)) continue;
      const merged = new Set<string>(readDenySubpathExemptions.get(parent) ?? []);
      for (const childRel of childrenRel) {
        const child = normalizeDarwinAliasPath(
          expandAndValidateSeatbeltPath(childRel, homeDir, 'macOS extra carveout child'),
        );
        if (!isExplicitlyDeniedRead(child)) {
          merged.add(child);
        }
      }
      if (merged.size > 0) {
        readDenySubpathExemptions.set(parent, [...merged].sort());
      }
    } catch {
      // Ignore invalid paths
    }
  }

  return readDenySubpathExemptions;
}

function resolveRealWithMissingTailSingle(absPath: string): string | null {
  const direct = safeRealpath(absPath);
  if (direct) return direct;
  let cur = absPath;
  const tail: string[] = [];
  for (let depth = 0; depth < 32; depth += 1) {
    const parent = path.posix.dirname(cur);
    if (parent === cur) return null;
    tail.push(path.posix.basename(cur));
    cur = parent;
    const realParent = safeRealpath(cur);
    if (realParent) {
      return path.posix.join(realParent, ...tail.reverse());
    }
  }
  return null;
}

function resolveRealWithMissingTail(absPath: string): string | null {
  const direct = safeRealpath(absPath);
  if (direct) return direct;
  if (absPath.startsWith('/private/tmp/') || absPath.startsWith('/private/var/')) {
    const unaliased = absPath.slice('/private'.length);
    const unaliasedDirect = safeRealpath(unaliased);
    if (unaliasedDirect) return unaliasedDirect;
    const unaliasedResolved = resolveRealWithMissingTailSingle(unaliased);
    if (unaliasedResolved) return unaliasedResolved;
  }
  return resolveRealWithMissingTailSingle(absPath);
}

export function collectSeatbeltLocalCliAuthAllowances(params: {
  readonly homeDir: string;
  readonly childEnv: NodeJS.ProcessEnv;
  readonly options: StandaloneReadOnlySeatbeltOptions;
  readonly isExplicitlyDeniedRead: (targetPath: string) => boolean;
  readonly readSubpaths: Set<string>;
  readonly readLiterals: Set<string>;
  readonly readOnlyProtectedPaths?: readonly string[];
}): {
  readonly allowKeychainMach: boolean;
  readonly localCliAuthReadSubpaths: ReadonlySet<string>;
  readonly localCliAuthReadLiterals: ReadonlySet<string>;
  readonly localCliRuntimeWriteSubpaths: ReadonlySet<string>;
} {
  const {
    homeDir,
    childEnv,
    options,
    isExplicitlyDeniedRead,
    readSubpaths,
    readLiterals,
    readOnlyProtectedPaths = [],
  } = params;
  let allowKeychainMach = false;
  const localCliAuthReadSubpaths = new Set<string>();
  const localCliAuthReadLiterals = new Set<string>();
  const localCliRuntimeWriteSubpaths = new Set<string>();

  if (options.allowLocalCliAuth !== true) {
    return { allowKeychainMach, localCliAuthReadSubpaths, localCliAuthReadLiterals, localCliRuntimeWriteSubpaths };
  }

  const rawRuntimeKey = options.localCliRuntimeId?.trim().toLowerCase();
  const runtimeKey = rawRuntimeKey ? (LOCAL_CLI_RUNTIME_ALIASES[rawRuntimeKey] ?? rawRuntimeKey) : undefined;
  const authSpec: LocalCliAuthSpec | undefined = runtimeKey ? LOCAL_CLI_AUTH_SPECS[runtimeKey] : { keychains: true };

  const homeLower = homeDir.toLowerCase();
  const protectedRoLower = readOnlyProtectedPaths.map((p) => normalizeDarwinAliasPath(p).toLowerCase());
  const overlapsReadOnlyProtected = (candidateNorm: string): boolean => {
    const lower = candidateNorm.toLowerCase();
    return protectedRoLower.some((ro) => isSeatbeltPosixSubpath(ro, lower) || isSeatbeltPosixSubpath(lower, ro));
  };
  const hasInternalPrefix = (candidateNorm: string): boolean =>
    candidateNorm
      .split('/')
      .some((seg) => seg.startsWith(SEATBELT_PROFILE_DIR_PREFIX) || seg.startsWith(OAR_LAUNCHER_CTRL_DIR_PREFIX));

  const addSafeAuthReadDir = (rawDir: string, label: string): string | null => {
    if (!rawDir || !path.isAbsolute(rawDir) || SCHEME_FORBIDDEN_PATH_RE.test(rawDir) || hasSeatbeltTraversalSegment(rawDir)) {
      return null;
    }
    const real = resolveRealWithMissingTail(rawDir) ?? path.resolve(rawDir);
    if (SYSTEM_PROTECTED_ROOTS.has(real) || SCHEME_FORBIDDEN_PATH_RE.test(real)) return null;
    try {
      const norm = normalizeDarwinAliasPath(assertSafeAbsolutePosixPath(real, label));
      if (norm.toLowerCase() === homeLower || hasInternalPrefix(norm)) return null;
      if (isExplicitlyDeniedRead(rawDir) || isExplicitlyDeniedRead(norm)) return null;
      addDarwinPathVariants(localCliAuthReadSubpaths, norm);
      addDarwinPathVariants(readSubpaths, norm);
      return norm;
    } catch {
      return null;
    }
  };

  const addSafeRuntimeWriteSubpath = (rawCandidate: string, label: string): void => {
    if (!rawCandidate || !path.isAbsolute(rawCandidate) || SCHEME_FORBIDDEN_PATH_RE.test(rawCandidate)) return;
    try {
      const normLex = normalizeDarwinAliasPath(assertSafeAbsolutePosixPath(rawCandidate, label));
      if (
        SYSTEM_PROTECTED_ROOTS.has(normLex) ||
        normLex.toLowerCase() === homeLower ||
        hasInternalPrefix(normLex) ||
        overlapsReadOnlyProtected(normLex) ||
        isExplicitlyDeniedRead(rawCandidate) ||
        isExplicitlyDeniedRead(normLex)
      ) {
        return;
      }
      const realCandidate = resolveRealWithMissingTail(rawCandidate);
      if (realCandidate) {
        if (SYSTEM_PROTECTED_ROOTS.has(realCandidate) || SCHEME_FORBIDDEN_PATH_RE.test(realCandidate)) return;
        const normReal = normalizeDarwinAliasPath(assertSafeAbsolutePosixPath(realCandidate, `${label} realpath`));
        if (
          SYSTEM_PROTECTED_ROOTS.has(normReal) ||
          normReal.toLowerCase() === homeLower ||
          hasInternalPrefix(normReal) ||
          overlapsReadOnlyProtected(normReal) ||
          isExplicitlyDeniedRead(realCandidate) ||
          isExplicitlyDeniedRead(normReal)
        ) {
          return;
        }
        addDarwinPathVariants(localCliRuntimeWriteSubpaths, normReal);
      }
      addDarwinPathVariants(localCliRuntimeWriteSubpaths, normLex);
    } catch {
      // Ignore unsafe runtime write subpath
    }
  };

  if (authSpec?.keychains) {
    try {
      const keychainsPath = normalizeDarwinAliasPath(
        expandAndValidateSeatbeltPath('~/Library/Keychains', homeDir, 'macOS local CLI Keychains'),
      );
      if (!isExplicitlyDeniedRead(keychainsPath)) {
        allowKeychainMach = true;
        localCliAuthReadSubpaths.add(keychainsPath);
        readSubpaths.add(keychainsPath);
      }
    } catch {
      // Ignore invalid Keychains path
    }
  }
  for (const relSub of authSpec?.subpaths ?? []) {
    try {
      const expanded = normalizeDarwinAliasPath(
        expandAndValidateSeatbeltPath(relSub, homeDir, 'macOS local CLI auth subpath'),
      );
      if (expanded.toLowerCase() !== homeLower && !isExplicitlyDeniedRead(expanded)) {
        localCliAuthReadSubpaths.add(expanded);
        readSubpaths.add(expanded);
      }
    } catch {
      // Ignore invalid subpath
    }
  }
  for (const relLit of authSpec?.literals ?? []) {
    try {
      const expanded = normalizeDarwinAliasPath(
        expandAndValidateSeatbeltPath(relLit, homeDir, 'macOS local CLI auth literal'),
      );
      if (!isExplicitlyDeniedRead(expanded)) {
        localCliAuthReadLiterals.add(expanded);
        readLiterals.add(expanded);
      }
    } catch {
      // Ignore invalid literal
    }
  }
  for (const envKey of authSpec?.envVars ?? []) {
    const rawDir = childEnv[envKey]?.trim();
    if (!rawDir) continue;
    const added = addSafeAuthReadDir(rawDir, `local CLI ${envKey}`);
    if (added && authSpec?.envVarWriteSubpaths) {
      for (const relWrite of authSpec.envVarWriteSubpaths) {
        addSafeRuntimeWriteSubpath(path.posix.join(added, relWrite), `local CLI ${envKey} ${relWrite}`);
      }
    }
  }

  const rawXdgData = childEnv.XDG_DATA_HOME?.trim();
  if (
    rawXdgData &&
    path.isAbsolute(rawXdgData) &&
    !SCHEME_FORBIDDEN_PATH_RE.test(rawXdgData) &&
    !hasSeatbeltTraversalSegment(rawXdgData)
  ) {
    for (const sub of authSpec?.xdgDataSubdirs ?? []) {
      addSafeAuthReadDir(path.posix.join(rawXdgData, sub), `local CLI XDG_DATA_HOME/${sub}`);
    }
    for (const sub of authSpec?.xdgDataWriteSubdirs ?? []) {
      addSafeRuntimeWriteSubpath(path.posix.join(rawXdgData, sub), `local CLI XDG_DATA_HOME/${sub}`);
    }
  }
  const rawXdgConfig = childEnv.XDG_CONFIG_HOME?.trim();
  if (
    rawXdgConfig &&
    path.isAbsolute(rawXdgConfig) &&
    !SCHEME_FORBIDDEN_PATH_RE.test(rawXdgConfig) &&
    !hasSeatbeltTraversalSegment(rawXdgConfig)
  ) {
    for (const sub of authSpec?.xdgConfigSubdirs ?? []) {
      addSafeAuthReadDir(path.posix.join(rawXdgConfig, sub), `local CLI XDG_CONFIG_HOME/${sub}`);
    }
  }

  for (const relWrite of authSpec?.runtimeWriteSubpaths ?? []) {
    try {
      const expanded = normalizeDarwinAliasPath(
        expandAndValidateSeatbeltPath(relWrite, homeDir, 'macOS local CLI runtime write subpath'),
      );
      addSafeRuntimeWriteSubpath(expanded, 'macOS local CLI runtime write subpath');
    } catch {
      // Ignore invalid runtime write subpath
    }
  }

  return { allowKeychainMach, localCliAuthReadSubpaths, localCliAuthReadLiterals, localCliRuntimeWriteSubpaths };
}

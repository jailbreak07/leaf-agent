// macOS Seatbelt static policy tables and read-only runtime / local CLI auth allowance collectors.
// Zero process lifecycle state; zero top-level await.

import path from 'node:path';
import {
  MACOS_CLI_APP_READ_SUBPATHS,
  SCHEME_FORBIDDEN_PATH_RE,
  SYSTEM_PROTECTED_ROOTS,
  assertSafeAbsolutePosixPath,
  buildMacosReadDenySubpathExemptions,
  collectLeafAppRuntimeReadSubpaths,
  collectMacosHomeRuntimeReadSubpaths,
  collectMacosTargetBinReadOnlyPaths,
  expandAndValidateSeatbeltPath,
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

const LOCAL_CLI_AUTH_SPECS: Readonly<Record<string, {
  readonly keychains?: boolean;
  readonly subpaths?: readonly string[];
  readonly literals?: readonly string[];
  readonly envVars?: readonly string[];
}>> = Object.freeze({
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
  },
  kimi: {
    subpaths: ['~/.kimi-code', '~/.kimi'],
    envVars: ['KIMI_CODE_HOME'],
  },
  pi: {
    subpaths: ['~/.pi'],
    envVars: ['PI_CODING_AGENT_DIR', 'OAR_PI_AGENT_DIR'],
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

export function collectSeatbeltLocalCliAuthAllowances(params: {
  readonly homeDir: string;
  readonly childEnv: NodeJS.ProcessEnv;
  readonly options: StandaloneReadOnlySeatbeltOptions;
  readonly isExplicitlyDeniedRead: (targetPath: string) => boolean;
  readonly readSubpaths: Set<string>;
  readonly readLiterals: Set<string>;
}): {
  readonly allowKeychainMach: boolean;
  readonly localCliAuthReadSubpaths: ReadonlySet<string>;
  readonly localCliAuthReadLiterals: ReadonlySet<string>;
} {
  const { homeDir, childEnv, options, isExplicitlyDeniedRead, readSubpaths, readLiterals } = params;
  let allowKeychainMach = false;
  const localCliAuthReadSubpaths = new Set<string>();
  const localCliAuthReadLiterals = new Set<string>();

  if (options.allowLocalCliAuth !== true) {
    return { allowKeychainMach, localCliAuthReadSubpaths, localCliAuthReadLiterals };
  }

  const runtimeKey = options.localCliRuntimeId?.trim().toLowerCase();
  const authSpec = runtimeKey ? LOCAL_CLI_AUTH_SPECS[runtimeKey] : { keychains: true };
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
      if (expanded.toLowerCase() !== homeDir.toLowerCase() && !isExplicitlyDeniedRead(expanded)) {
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
    if (!rawDir || !path.isAbsolute(rawDir) || SCHEME_FORBIDDEN_PATH_RE.test(rawDir)) continue;
    const real = safeRealpath(rawDir) ?? path.resolve(rawDir);
    if (SYSTEM_PROTECTED_ROOTS.has(real) || SCHEME_FORBIDDEN_PATH_RE.test(real)) continue;
    try {
      const norm = normalizeDarwinAliasPath(assertSafeAbsolutePosixPath(real, `local CLI ${envKey}`));
      if (norm.toLowerCase() === homeDir.toLowerCase()) continue;
      if (isExplicitlyDeniedRead(rawDir) || isExplicitlyDeniedRead(norm)) continue;
      addDarwinPathVariants(localCliAuthReadSubpaths, norm);
      addDarwinPathVariants(readSubpaths, norm);
    } catch {
      // Ignore unsafe custom config dir
    }
  }

  return { allowKeychainMach, localCliAuthReadSubpaths, localCliAuthReadLiterals };
}

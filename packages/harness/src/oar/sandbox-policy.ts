// Pure OS read-only sandbox command builders (Linux bwrap / macOS Seatbelt),
// OAR-managed temp path extractor, bwrap denyRead-safe bind injector,
// ACP NDJSON stdio filter, and UTF-8 safe line splitter.
// Zero process lifecycle state; zero top-level await.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_MAC_DENY_READ_PATHS,
  DEFAULT_SENSITIVE_READ_PATTERNS,
  DEFAULT_SENSITIVE_WRITE_PATTERNS,
  HOST_HOME_CLI_CREDENTIAL_PATHS,
  MACOS_CLI_APP_READ_SUBPATHS,
  MACOS_PROTECTED_USER_PATHS,
  SCHEME_FORBIDDEN_PATH_RE,
  SEATBELT_ALLOWED_MACH_SERVICES,
  SEATBELT_INTERNAL_PROFILE_DENY_PATTERNS,
  SYSTEM_PROTECTED_ROOTS,
  SYSTEM_READ_LITERALS,
  SYSTEM_READ_SUBPATHS,
  assertSafeAbsolutePosixPath,
  buildMacosReadDenySubpathExemptions,
  collapseTruncatedDirs,
  collectDenyEntryFilters,
  collectHostRuntimeDenyReadMasks,
  collectLeafAppRuntimeReadSubpaths,
  collectMacosHomeRuntimeReadSubpaths,
  collectMacosTargetBinReadOnlyPaths,
  collectResolvedMasks,
  createExplicitDenyReadMatcher,
  createUtf8LineDecoder,
  type Utf8LineDecoderOptions,
  escapeSeatbeltString,
  expandAndValidateSeatbeltPath,
  extractOarTempFilePaths,
  extractOarRpcDirectoryPaths,
  formatDenyFilterLines,
  getEmptyReadOnlyMaskFile,
  isPosixSubpath,
  normalizeDarwinAliasPath,
  parseSandboxDenyReadEnv,
  resolveSeatbeltOutboundTcpTargets,
  safeRealpathStrict,
  scanWorktreeEntries,
} from '../../../platform/src/index.ts';

export interface BwrapReadOnlySpec {
  readonly bwrapBin: string;
  readonly cwd: string;
  readonly writablePaths: readonly string[];
  readonly readOnlyPaths: readonly string[];
  /** Additional explicit denyRead paths/globs (e.g. from host LEAF_SANDBOX_DENY_READ). */
  readonly denyReadPaths?: readonly string[];
  /** Precomputed host runtime secret/DB/homes mask paths captured before child env stripping. */
  readonly hostDenyReadMasks?: readonly string[];
  /** Optional host homeDir override (defaults to `os.homedir()`). */
  readonly hostHomeDir?: string;
  /** Optional worktree scan entry cap (defaults to 25,000; fail-closed on root truncation). */
  readonly maxScanEntries?: number;
  /** Optional worktree scan depth cap (defaults to 16; fail-closed on root truncation). */
  readonly maxScanDepth?: number;
}

export interface StandaloneReadOnlySeatbeltOptions {
  readonly cwd?: string;
  readonly readOnlyPaths?: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
  readonly hostEnv?: NodeJS.ProcessEnv;
  readonly homeDir?: string;
  readonly denyReadPaths?: readonly string[];
  readonly hostDenyReadMasks?: readonly string[];
  readonly controlDir?: string;
  /** Fail-closed default: `false` (denies all outbound network unless explicitly allowed / loopback proxy). */
  readonly allowNetwork?: boolean;
  readonly allowedHosts?: readonly string[];
  readonly egressProxyPort?: number;
  /**
   * Single-user local desktop mode ONLY: allows strictly read-only access to the active CLI's
   * host auth store (and macOS Keychain for Keychain-backed CLIs) when inheriting host `$HOME`.
   * Never grants `file-write*`, never overrides explicit `denyReadPaths`, and defaults to `false`.
   */
  readonly allowLocalCliAuth?: boolean;
  /** Active OAR runtime ID (e.g. `'claude'`, `'codex'`, `'antigravity'`) used to scope `allowLocalCliAuth`. */
  readonly localCliRuntimeId?: string;
  /** Optional target binary (may be a symlink) whose bin dir, resolved package root, and interpreter dir are allowed strictly read-only. */
  readonly targetBin?: string;
  /** Optional `process.execPath` override for deterministic testing of `Leaf Agent.app` / AppTranslocation discovery. */
  readonly processExecPath?: string;
  /** Optional `process.argv[1]` override for deterministic testing of `Leaf Agent.app` / AppTranslocation discovery. */
  readonly processArgv1?: string;
}

export interface SeatbeltReadOnlySpec {
  readonly sandboxExecBin: string;
  readonly profilePath: string;
  readonly writablePaths?: readonly string[];
  readonly options?: StandaloneReadOnlySeatbeltOptions;
}

export interface AcpSandboxFilterSpec {
  readonly disableHostTerminal: boolean;
  readonly cancelPermissions: boolean;
  readonly stripAgyPermissionBypass?: boolean;
}

export interface EnvelopeLaunchSpec {
  readonly targetBin: string;
  readonly prefixArgs: readonly string[];
  readonly cwd?: string;
  readonly metaPath?: string;
  readonly hostTmpDir?: string;
  readonly graceMs?: number;
  readonly bwrapReadOnly?: BwrapReadOnlySpec;
  readonly seatbeltReadOnly?: SeatbeltReadOnlySpec;
  readonly acpFilter?: AcpSandboxFilterSpec;
}

const DEFAULT_BWRAP_CANDIDATES = ['/usr/bin/bwrap', '/bin/bwrap'] as const;
const SEATBELT_SANDBOX_EXEC_BIN = '/usr/bin/sandbox-exec';
const bwrapProbeCache = new Map<string, { ok: boolean; error?: string }>();

const SEATBELT_NETWORK_MACH_SERVICES: readonly string[] = Object.freeze([
  'com.apple.dnssd.service',
  'com.apple.SystemConfiguration.configd',
  'com.apple.trustd.agent',
]);

const SEATBELT_KEYCHAIN_MACH_SERVICES: readonly string[] = Object.freeze([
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

const BWRAP_TWO_ARG_FLAGS = new Set([
  '--bind',
  '--bind-try',
  '--dev-bind',
  '--dev-bind-try',
  '--ro-bind',
  '--ro-bind-try',
  '--symlink',
  '--file',
  '--bind-data',
  '--ro-bind-data',
  '--setenv',
  '--chmod',
]);

const BWRAP_ONE_ARG_FLAGS = new Set([
  '--remount-ro',
  '--tmpfs',
  '--proc',
  '--dev',
  '--mqueue',
  '--dir',
  '--perms',
  '--size',
  '--chdir',
  '--unsetenv',
  '--uid',
  '--gid',
  '--hostname',
  '--seccomp',
  '--add-seccomp-fd',
  '--info-fd',
  '--json-status-fd',
  '--block-fd',
  '--userns-block-fd',
  '--sync-fd',
  '--lock-file',
  '--cap-add',
  '--cap-drop',
  '--exec-label',
  '--file-label',
]);

function isExecutableFile(filePath: string): boolean {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) return false;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function findBwrapBin(env: NodeJS.ProcessEnv = process.env): string | null {
  const explicit = env.LEAF_BWRAP_BIN?.trim();
  if (explicit && path.isAbsolute(explicit)) {
    return isExecutableFile(explicit) ? explicit : null;
  }
  for (const candidate of DEFAULT_BWRAP_CANDIDATES) {
    if (isExecutableFile(candidate)) return candidate;
  }
  const rawPath = env.PATH ?? '';
  for (const dir of rawPath.split(path.delimiter)) {
    const trimmed = dir.trim();
    if (!trimmed) continue;
    const candidate = path.join(trimmed, 'bwrap');
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

export function safeRealpath(target: string): string | null {
  try {
    return fs.realpathSync(target);
  } catch {
    try {
      fs.lstatSync(target);
      return path.resolve(target);
    } catch {
      return null;
    }
  }
}

/** Probes Linux bwrap availability once per `(bin, ino, mtimeMs, size)`. */
export function probeStandaloneBwrap(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): { readonly available: true; readonly bwrapBin: string } | { readonly available: false; readonly reason: string } {
  if (platform !== 'linux') {
    return { available: false, reason: `bwrap requires Linux (current platform: ${platform})` };
  }
  const bwrapBin = findBwrapBin(env);
  if (!bwrapBin) {
    return { available: false, reason: 'bubblewrap (bwrap) binary not found on PATH or /usr/bin/bwrap' };
  }
  let cacheKey = bwrapBin;
  try {
    const st = fs.statSync(bwrapBin);
    cacheKey = `${bwrapBin}:${st.ino}:${st.mtimeMs}:${st.size}`;
  } catch (err) {
    return { available: false, reason: `Cannot stat bwrap binary "${bwrapBin}": ${err instanceof Error ? err.message : String(err)}` };
  }
  const cached = bwrapProbeCache.get(cacheKey);
  if (cached) {
    return cached.ok
      ? { available: true, bwrapBin }
      : { available: false, reason: cached.error ?? 'bwrap probe failed' };
  }
  try {
    execFileSync(
      bwrapBin,
      ['--unshare-pid', '--unshare-ipc', '--unshare-uts', '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp', '--die-with-parent', '--', '/bin/true'],
      { stdio: 'ignore', timeout: 3_000 },
    );
    bwrapProbeCache.set(cacheKey, { ok: true });
    return { available: true, bwrapBin };
  } catch (err) {
    const reason = `bwrap namespace probe failed (${bwrapBin}): ${err instanceof Error ? err.message : String(err)}`;
    bwrapProbeCache.set(cacheKey, { ok: false, error: reason });
    return { available: false, reason };
  }
}

/** Probes macOS `/usr/bin/sandbox-exec` availability for standalone read-only Seatbelt containment. */
export function probeStandaloneSeatbelt(
  platform: NodeJS.Platform = process.platform,
): { readonly available: true; readonly sandboxExecBin: string } | { readonly available: false; readonly reason: string } {
  if (platform !== 'darwin') {
    return { available: false, reason: `Seatbelt requires macOS (current platform: ${platform})` };
  }
  if (!isExecutableFile(SEATBELT_SANDBOX_EXEC_BIN)) {
    return { available: false, reason: `macOS Seatbelt binary not executable: ${SEATBELT_SANDBOX_EXEC_BIN}` };
  }
  return { available: true, sandboxExecBin: SEATBELT_SANDBOX_EXEC_BIN };
}

export function createSandboxUnavailableError(message: string): Error {
  return Object.assign(new Error(message), { name: 'SandboxUnavailableError', code: 'SANDBOX_UNAVAILABLE' });
}

function addDarwinPathVariants(targetSet: Set<string>, rawPath: string): void {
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

/**
 * Builds a hardened default-deny SBPL `(version 1)` read-only profile for macOS Seatbelt:
 * - `(deny default)` with minimal explicit `SEATBELT_ALLOWED_MACH_SERVICES` (no Keychain/LaunchServices/pasteboard)
 * - Least-privilege `file-read*` (system roots, `cwd`, validated `readOnlyPaths`, validated isolated `writablePaths`; NEVER host `$HOME`)
 * - Strict `file-write*` denying `/` and allowing ONLY `/dev/null`, validated isolated `writablePaths`, and allowed proxy sockets
 * - Fail-closed `(deny network*)` + `(deny network-outbound)` (optional loopback-only proxy target when configured)
 * - Last-match-wins `(deny file-read* ...)` and `(deny file-write* ...)` covering all canonical sensitive paths,
 *   macOS protected user stores, host CLI credentials, host runtime secrets/DBs/traces, `LEAF_SANDBOX_DENY_READ`,
 *   and Seatbelt/OAR control directories.
 */
export function buildStandaloneReadOnlySeatbeltProfile(
  writablePaths: readonly string[],
  options: StandaloneReadOnlySeatbeltOptions = {},
): string {
  const rawHomeDir = options.homeDir ?? os.homedir();
  const resolvedHome = safeRealpathStrict(path.resolve(rawHomeDir)) ?? path.resolve(rawHomeDir);
  const homeDir = normalizeDarwinAliasPath(assertSafeAbsolutePosixPath(resolvedHome, 'homeDir'));

  const childEnv = options.env ?? {};
  const hostEnv = options.hostEnv ?? childEnv;
  const envDenyRead = parseSandboxDenyReadEnv(hostEnv);
  const rawCwd = options.cwd?.trim();
  const realCwd = rawCwd ? safeRealpath(rawCwd) : null;
  const normCwd =
    realCwd && !SYSTEM_PROTECTED_ROOTS.has(realCwd) && !SCHEME_FORBIDDEN_PATH_RE.test(realCwd)
      ? normalizeDarwinAliasPath(assertSafeAbsolutePosixPath(realCwd, 'cwd'))
      : null;
  if (normCwd && normCwd.toLowerCase() === homeDir.toLowerCase()) {
    throw createSandboxUnavailableError(`Standalone Seatbelt refuses host homeDir as cwd: ${realCwd}`);
  }

  const effectiveWorktreeRoot = realCwd ?? resolvedHome;
  const { isExplicitlyDeniedRead } = createExplicitDenyReadMatcher(
    [...envDenyRead, ...(options.denyReadPaths ?? [])],
    effectiveWorktreeRoot,
    resolvedHome,
  );

  const readSubpaths = new Set<string>(SYSTEM_READ_SUBPATHS);
  const readLiterals = new Set<string>(SYSTEM_READ_LITERALS);
  const writeSubpaths = new Set<string>();
  const writeLiterals = new Set<string>(['/dev/null']);
  const readOnlyProtectedPaths: string[] = [];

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

  if (realCwd && normCwd && !isExplicitlyDeniedRead(realCwd)) {
    addDarwinPathVariants(readSubpaths, realCwd);
    readOnlyProtectedPaths.push(normCwd);
  }

  const resolvedWritableRealPaths: string[] = [];
  for (const raw of writablePaths) {
    const trimmed = raw?.trim();
    if (!trimmed || SCHEME_FORBIDDEN_PATH_RE.test(trimmed)) continue;
    const real = safeRealpath(trimmed);
    if (!real || SYSTEM_PROTECTED_ROOTS.has(real) || SCHEME_FORBIDDEN_PATH_RE.test(real)) continue;
    const norm = normalizeDarwinAliasPath(assertSafeAbsolutePosixPath(real, 'writablePaths entry'));
    if (norm === '/private/tmp' || norm === '/private/var' || norm.toLowerCase() === homeDir.toLowerCase()) continue;
    if (normCwd && norm === normCwd) continue;
    if (isExplicitlyDeniedRead(trimmed) || isExplicitlyDeniedRead(real)) continue;
    resolvedWritableRealPaths.push(real);
    addDarwinPathVariants(writeSubpaths, real);
    addDarwinPathVariants(readSubpaths, real);
  }

  const addReadablePath = (raw: string | undefined, allowSocketWrite = false, allowNonExistentDir = false): void => {
    const trimmed = raw?.trim();
    if (!trimmed || SCHEME_FORBIDDEN_PATH_RE.test(trimmed)) return;
    const real = safeRealpath(trimmed);
    if (!real) {
      if (!allowNonExistentDir || !path.isAbsolute(trimmed)) return;
      let norm: string;
      try {
        norm = normalizeDarwinAliasPath(assertSafeAbsolutePosixPath(trimmed, 'readOnlyPaths entry'));
      } catch {
        return;
      }
      if (SYSTEM_PROTECTED_ROOTS.has(norm) || norm.toLowerCase() === homeDir.toLowerCase()) return;
      if (isExplicitlyDeniedRead(trimmed) || isExplicitlyDeniedRead(norm)) return;
      addDarwinPathVariants(readSubpaths, norm);
      readOnlyProtectedPaths.push(norm);
      return;
    }
    if (SYSTEM_PROTECTED_ROOTS.has(real) || SCHEME_FORBIDDEN_PATH_RE.test(real)) return;
    const norm = normalizeDarwinAliasPath(assertSafeAbsolutePosixPath(real, 'readOnlyPaths entry'));
    if (norm.toLowerCase() === homeDir.toLowerCase()) return;
    if (isExplicitlyDeniedRead(trimmed) || isExplicitlyDeniedRead(real)) return;
    let st: fs.Stats | null = null;
    try {
      st = fs.statSync(real);
    } catch {
      st = null;
    }
    if (allowSocketWrite && st?.isSocket()) {
      readLiterals.add(norm);
      writeLiterals.add(norm);
      if (real !== norm) {
        readLiterals.add(real);
        writeLiterals.add(real);
      }
      return;
    }
    if (st?.isDirectory()) {
      addDarwinPathVariants(readSubpaths, real);
    } else {
      readLiterals.add(norm);
      if (real !== norm) readLiterals.add(real);
    }
    readOnlyProtectedPaths.push(norm);
  };

  for (const rawRo of options.readOnlyPaths ?? []) {
    addReadablePath(rawRo, false, true);
  }

  const actorKindEnv = childEnv.LEAF_ACTOR_KIND?.trim().toLowerCase();
  const actorIdEnv = childEnv.LEAF_ACTOR_ID?.trim().toLowerCase();
  const allowDirectTracesDirMount = actorKindEnv
    ? actorKindEnv === 'root'
    : Boolean(childEnv.LEAF_ROOT_TOKEN?.trim()) ||
      (actorIdEnv === 'root' && !childEnv.LEAF_CTX_PROXY_SOCK?.trim());

  const stateDbEnv = childEnv.LEAF_STATE_DB?.trim();
  const stateDbDenied = Boolean(stateDbEnv && isExplicitlyDeniedRead(stateDbEnv));
  const tracesDirEnv = childEnv.LEAF_TRACES_DIR?.trim();
  const tracesDirDenied = Boolean(tracesDirEnv && (!allowDirectTracesDirMount || isExplicitlyDeniedRead(tracesDirEnv)));
  const grantedStateDbReal =
    stateDbEnv && !stateDbDenied ? (safeRealpathStrict(path.resolve(stateDbEnv)) ?? path.resolve(stateDbEnv)) : null;
  const grantedTracesDirReal =
    tracesDirEnv && !tracesDirDenied ? (safeRealpathStrict(path.resolve(tracesDirEnv)) ?? path.resolve(tracesDirEnv)) : null;

  if (stateDbEnv && !stateDbDenied) {
    addReadablePath(stateDbEnv);
    addReadablePath(`${stateDbEnv}-wal`);
    addReadablePath(`${stateDbEnv}-shm`);
  }
  if (tracesDirEnv && !tracesDirDenied) {
    addReadablePath(tracesDirEnv);
  }
  addReadablePath(childEnv.LEAF_CTX_PROXY_SOCK, true);
  addReadablePath(childEnv.LEAF_BG_PROXY_SOCK, true);

  const protectAncestorsOf = [
    ...(realCwd ? [realCwd] : []),
    ...resolvedWritableRealPaths,
  ];
  const runtimeDenyMasks = collectHostRuntimeDenyReadMasks({
    hostEnv,
    childEnv,
    hostHomeDir: resolvedHome,
    realWorktreeRoot: effectiveWorktreeRoot,
    protectAncestorsOf,
    grantedStateDbReal,
    grantedTracesDirReal,
    skipDevShmHomes: false,
  });

  const controlDirReal = options.controlDir?.trim()
    ? (safeRealpath(options.controlDir.trim()) ?? path.resolve(options.controlDir.trim()))
    : null;

  const filterSafeAutoEntries = (entries: readonly string[]): string[] =>
    entries.filter((e) => typeof e === 'string' && e.trim().length > 0 && !SCHEME_FORBIDDEN_PATH_RE.test(e));

  const readDenyEntries = [
    ...DEFAULT_MAC_DENY_READ_PATHS,
    ...MACOS_PROTECTED_USER_PATHS,
    ...HOST_HOME_CLI_CREDENTIAL_PATHS,
    ...SEATBELT_INTERNAL_PROFILE_DENY_PATTERNS,
    ...filterSafeAutoEntries([
      ...runtimeDenyMasks,
      ...(options.hostDenyReadMasks ?? []),
      ...(stateDbEnv && stateDbDenied ? [stateDbEnv, `${stateDbEnv}-wal`, `${stateDbEnv}-shm`] : []),
      ...(tracesDirEnv && tracesDirDenied ? [tracesDirEnv] : []),
      ...(controlDirReal ? [controlDirReal] : []),
    ]),
    // Explicit user/policy deny entries MUST fail closed on Scheme injection (never silently dropped).
    ...envDenyRead,
    ...(options.denyReadPaths ?? []),
  ];

  const writeDenyEntries = [
    ...readDenyEntries,
    ...DEFAULT_SENSITIVE_WRITE_PATTERNS,
    '~/.leaf',
    ...readOnlyProtectedPaths,
  ];

  const readDeny = collectDenyEntryFilters(homeDir, readDenyEntries);
  const writeDeny = collectDenyEntryFilters(homeDir, writeDenyEntries);

  let networkOutboundAllowed = false;
  let networkOutboundTargets: string[] | null = null;
  if (options.allowNetwork === true) {
    const hasHostList = Boolean(options.allowedHosts && options.allowedHosts.length > 0);
    if (!hasHostList && options.egressProxyPort === undefined) {
      networkOutboundAllowed = true;
      networkOutboundTargets = null;
    } else {
      const outbound = resolveSeatbeltOutboundTcpTargets(options.allowedHosts ?? [], options.egressProxyPort);
      if (outbound.allowed) {
        networkOutboundAllowed = true;
        networkOutboundTargets = outbound.targets;
      }
    }
  }

  let allowKeychainMach = false;
  const localCliAuthReadSubpaths = new Set<string>();
  const localCliAuthReadLiterals = new Set<string>();
  if (options.allowLocalCliAuth === true) {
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
  }

  const machServices = [
    ...SEATBELT_ALLOWED_MACH_SERVICES,
    ...(networkOutboundAllowed ? SEATBELT_NETWORK_MACH_SERVICES : []),
    ...(allowKeychainMach ? SEATBELT_KEYCHAIN_MACH_SERVICES : []),
  ];

  const lines: string[] = [
    '(version 1)',
    '(deny default)',
    ';; Hardened default-deny macOS Seatbelt standalone read_only profile (@leaf/harness)',
    '',
    ';; Process and runtime metadata baseline',
    '(allow process-exec)',
    '(allow process-fork)',
    '(allow signal (target self))',
    '(allow sysctl-read)',
    '(allow mach-lookup',
    ...machServices.map((svc) => `  (global-name "${escapeSeatbeltString(svc)}")`),
    ')',
    '(allow file-read-metadata)',
    '',
    ';; Least-privilege file-read* allowances (system roots, cwd, readOnlyPaths, isolated writablePaths)',
    '(allow file-read*',
    ...[...readSubpaths].sort().map((p) => `  (subpath "${escapeSeatbeltString(p)}")`),
    ...[...readLiterals].sort().map((p) => `  (literal "${escapeSeatbeltString(p)}")`),
    ')',
    '',
    ';; Strict read-only file-write* confinement (isolated writablePaths + /dev/null only)',
    '(deny file-write*)',
    '(allow file-write* (literal "/dev/null"))',
  ];

  for (const wSub of [...writeSubpaths].sort()) {
    lines.push(`(allow file-write* (subpath "${escapeSeatbeltString(wSub)}"))`);
  }
  for (const wLit of [...writeLiterals].sort()) {
    if (wLit === '/dev/null') continue;
    lines.push(`(allow file-write* (literal "${escapeSeatbeltString(wLit)}"))`);
  }

  lines.push(
    '',
    ';; Network egress policy (fail-closed by default)',
    '(deny network*)',
    '(deny network-outbound)',
  );

  if (options.allowNetwork === true) {
    if (networkOutboundAllowed && networkOutboundTargets === null) {
      lines.push('(allow network-outbound)');
    } else if (networkOutboundAllowed && networkOutboundTargets !== null) {
      lines.push('(allow network-outbound');
      for (const target of networkOutboundTargets) {
        lines.push(`  (remote tcp "${escapeSeatbeltString(target)}")`);
      }
      lines.push('  (remote unix-socket (path-literal "/private/var/run/mDNSResponder"))');
      lines.push(')');
    } else {
      lines.push(';; Outbound network denied (fail-closed): non-loopback allowedHosts require egressProxyPort');
    }
  }

  lines.push(
    '',
    ';; Hard-deny protected macOS user data, host credentials, Leaf runtime secrets, and profile dirs (last-match-wins)',
    '(deny file-read*',
    ...formatDenyFilterLines(readDeny, { subpathExemptions: readDenySubpathExemptions }),
    ')',
  );

  if (localCliAuthReadSubpaths.size > 0 || localCliAuthReadLiterals.size > 0) {
    lines.push(
      ';; Local desktop single-user CLI auth read-only allowlist (never grants file-write*)',
      '(allow file-read*',
      ...[...localCliAuthReadSubpaths].sort().map((p) => `  (subpath "${escapeSeatbeltString(p)}")`),
      ...[...localCliAuthReadLiterals].sort().map((p) => `  (literal "${escapeSeatbeltString(p)}")`),
      ')',
    );
  }

  lines.push(
    '(deny file-write*',
    ...formatDenyFilterLines(writeDeny),
    ')',
    '',
  );

  return lines.join('\n');
}

export { extractOarTempFilePaths };
export { extractOarRpcDirectoryPaths };

/**
 * Inserts `--ro-bind` mounts for OAR-managed temp files into an existing `bwrap` command
 * strictly BEFORE any `denyRead` masks (`--ro-bind /dev/null ...` or `--perms 0000 --tmpfs ...`)
 * and NEVER binds a path that collides with or falls under any `denyRead` target.
 */
export function injectRoBindsIntoExistingBwrap(
  bin: string,
  args: readonly string[],
  extraRoFiles: readonly string[],
): readonly string[] {
  if (extraRoFiles.length === 0 || !/(?:^|[\/\\])bwrap(?:\.exe)?$/i.test(bin)) return args;
  const sepIdx = args.indexOf('--');
  if (sepIdx === -1) return args;

  let insertIdx = sepIdx;
  const denyFileTargets = new Set<string>();
  const denyDirTargets: string[] = [];

  for (let i = 0; i < sepIdx; ) {
    const tok = args[i]!;
    if (tok === '--ro-bind' && i + 2 < sepIdx && args[i + 1] === '/dev/null') {
      insertIdx = Math.min(insertIdx, i);
      const dest = args[i + 2]!;
      denyFileTargets.add(path.resolve(dest));
      const realDest = safeRealpath(dest);
      if (realDest) denyFileTargets.add(realDest);
      i += 3;
      continue;
    }
    if (tok === '--perms' && i + 3 < sepIdx && args[i + 1] === '0000' && args[i + 2] === '--tmpfs') {
      insertIdx = Math.min(insertIdx, i);
      const dest = args[i + 3]!;
      const resolvedDest = path.resolve(dest);
      denyDirTargets.push(resolvedDest);
      const realDest = safeRealpath(dest);
      if (realDest && realDest !== resolvedDest) denyDirTargets.push(realDest);
      i += 4;
      continue;
    }
    if (BWRAP_TWO_ARG_FLAGS.has(tok) && i + 2 < sepIdx) {
      i += 3;
      continue;
    }
    if (BWRAP_ONE_ARG_FLAGS.has(tok) && i + 1 < sepIdx) {
      if (tok === '--chdir' || tok === '--remount-ro') insertIdx = Math.min(insertIdx, i);
      i += 2;
      continue;
    }
    i += 1;
  }

  const inserted: string[] = [];
  const seen = new Set<string>();
  for (const raw of extraRoFiles) {
    const real = safeRealpath(raw);
    if (!real || real === '/' || seen.has(real)) continue;
    if (denyFileTargets.has(real) || denyFileTargets.has(path.resolve(raw))) continue;
    if (denyDirTargets.some((dir) => isPosixSubpath(dir, real))) continue;
    seen.add(real);
    inserted.push('--ro-bind', real, real);
  }
  if (inserted.length === 0) return args;

  return [...args.slice(0, insertIdx), ...inserted, ...args.slice(insertIdx)];
}

/** Inserts scoped read-write mounts for validated Pi RPC directories before deny masks. */
export function injectRwBindsIntoExistingBwrap(
  bin: string,
  args: readonly string[],
  rpcDirectories: readonly string[],
): readonly string[] {
  if (rpcDirectories.length === 0 || !/(?:^|[\\/])bwrap(?:\.exe)?$/i.test(bin)) return args;
  const sepIdx = args.indexOf('--');
  if (sepIdx === -1) return args;
  let insertIdx = sepIdx;
  for (let i = 0; i < sepIdx; ) {
    const tok = args[i]!;
    if (tok === '--ro-bind' && i + 2 < sepIdx && args[i + 1] === '/dev/null') insertIdx = Math.min(insertIdx, i);
    else if (tok === '--perms' && i + 3 < sepIdx && args[i + 1] === '0000' && args[i + 2] === '--tmpfs') insertIdx = Math.min(insertIdx, i);
    if (BWRAP_TWO_ARG_FLAGS.has(tok)) i += 3;
    else if (BWRAP_ONE_ARG_FLAGS.has(tok)) i += 2;
    else i += 1;
  }
  const inserted: string[] = [];
  const seen = new Set<string>();
  for (const raw of rpcDirectories) {
    const real = safeRealpath(raw);
    if (!real || real === '/' || seen.has(real)) continue;
    seen.add(real);
    inserted.push('--bind', real, real);
  }
  return inserted.length === 0 ? args : [...args.slice(0, insertIdx), ...inserted, ...args.slice(insertIdx)];
}

/**
 * Builds standalone Linux `bwrap` read-only argv with `--chdir`, dual lexical/realpath binds,
 * Leaf runtime paths, and full converged `denyRead` masking (host credentials, Leaf state DBs /
 * secrets / sibling homes, `LEAF_SANDBOX_DENY_READ`, and fail-closed worktree glob scanning).
 */
export function buildStandaloneBwrapCommand(
  spec: EnvelopeLaunchSpec,
  forwardedArgs: readonly string[],
  extraOarRoFiles: readonly string[],
  childEnv: NodeJS.ProcessEnv = process.env,
  extraOarRpcDirectories: readonly string[] = [],
): { readonly bin: string; readonly args: readonly string[] } {
  const bw = spec.bwrapReadOnly!;
  const realCwd = safeRealpath(bw.cwd) ?? path.resolve(bw.cwd);
  if (SYSTEM_PROTECTED_ROOTS.has(realCwd)) {
    throw createSandboxUnavailableError(`Standalone bwrap refuses system root as cwd: ${realCwd}`);
  }
  const hostHomeDir =
    safeRealpathStrict(path.resolve(bw.hostHomeDir ?? os.homedir())) ??
    path.resolve(bw.hostHomeDir ?? os.homedir());

  const envDenyReadEntries = parseSandboxDenyReadEnv(childEnv);
  const { isExplicitlyDeniedRead } = createExplicitDenyReadMatcher(
    [...envDenyReadEntries, ...(bw.denyReadPaths ?? [])],
    realCwd,
    hostHomeDir,
  );

  const args: string[] = [
    '--unshare-pid',
    '--unshare-ipc',
    '--unshare-uts',
    '--die-with-parent',
    '--ro-bind', '/', '/',
    '--dev', '/dev',
    '--proc', '/proc',
    '--tmpfs', '/tmp',
  ];

  const writableSet = new Set<string>();
  const writableList: string[] = [];
  for (const raw of bw.writablePaths) {
    const real = safeRealpath(raw);
    if (
      !real ||
      SYSTEM_PROTECTED_ROOTS.has(real) ||
      real === realCwd ||
      real === hostHomeDir ||
      writableSet.has(real) ||
      isExplicitlyDeniedRead(raw) ||
      isExplicitlyDeniedRead(real)
    ) {
      continue;
    }
    writableSet.add(real);
    writableList.push(real);
  }

  const boundProxySocks = new Set<string>();
  for (const sockKey of ['LEAF_CTX_PROXY_SOCK', 'LEAF_BG_PROXY_SOCK'] as const) {
    const rawSock = childEnv[sockKey]?.trim();
    if (!rawSock) continue;
    const realSock = safeRealpath(rawSock);
    if (!realSock || isExplicitlyDeniedRead(rawSock) || isExplicitlyDeniedRead(realSock)) continue;
    try {
      if (fs.statSync(realSock).isSocket()) {
        boundProxySocks.add(realSock);
        if (!writableSet.has(realSock)) {
          writableSet.add(realSock);
          writableList.push(realSock);
        }
      }
    } catch {
      // Ignore nonexistent socket
    }
  }

  // Mount writable paths (e.g. TMPDIR, isolated HOME, proxy sockets) BEFORE read-only mounts so
  // last-mount-wins guarantees `bw.cwd` and `readOnlyPaths` remain kernel-enforced EROFS even when
  // an ancestor directory (such as a custom TMPDIR) is in `writablePaths`.
  for (const w of writableList) {
    args.push('--bind', w, w);
  }
  for (const raw of extraOarRpcDirectories) {
    const real = safeRealpath(raw);
    if (real && real !== '/' && !writableSet.has(real)) args.push('--bind', real, real);
  }

  const roDestSet = new Set<string>();
  const addRoBind = (raw: string, forceReadOnly = false): void => {
    const resolved = path.resolve(raw);
    const real = safeRealpath(raw);
    if (!real || SYSTEM_PROTECTED_ROOTS.has(real) || (!forceReadOnly && writableSet.has(real))) return;
    if (!forceReadOnly && (isExplicitlyDeniedRead(raw) || isExplicitlyDeniedRead(real))) return;
    if (!roDestSet.has(real)) {
      roDestSet.add(real);
      args.push('--ro-bind', real, real);
    }
    if (
      resolved !== real &&
      resolved.startsWith('/tmp/') &&
      (forceReadOnly || !writableSet.has(resolved)) &&
      !roDestSet.has(resolved)
    ) {
      roDestSet.add(resolved);
      args.push('--ro-bind', real, resolved);
    }
  };

  addRoBind(bw.cwd, true);
  addRoBind(spec.targetBin);
  for (const p of bw.readOnlyPaths) addRoBind(p);
  for (const p of extraOarRoFiles) addRoBind(p);

  const extraDenyReadMasks: string[] = [...(bw.hostDenyReadMasks ?? [])];
  const stateDb = childEnv.LEAF_STATE_DB?.trim();
  const stateDbDenied = Boolean(stateDb && isExplicitlyDeniedRead(stateDb));
  const grantedStateDbReal =
    stateDb && !stateDbDenied ? (safeRealpathStrict(path.resolve(stateDb)) ?? path.resolve(stateDb)) : null;
  if (stateDb && !stateDbDenied) {
    addRoBind(stateDb);
    for (const suffix of ['-wal', '-shm'] as const) {
      const sidecar = `${stateDb}${suffix}`;
      if (!isExplicitlyDeniedRead(sidecar)) {
        addRoBind(sidecar);
      } else {
        extraDenyReadMasks.push(sidecar);
      }
    }
  } else if (stateDb && stateDbDenied) {
    extraDenyReadMasks.push(stateDb, `${stateDb}-wal`, `${stateDb}-shm`);
  }

  const bwrapActorKind = childEnv.LEAF_ACTOR_KIND?.trim().toLowerCase();
  const bwrapActorId = childEnv.LEAF_ACTOR_ID?.trim().toLowerCase();
  const allowBwrapTracesDirMount = bwrapActorKind
    ? bwrapActorKind === 'root'
    : Boolean(childEnv.LEAF_ROOT_TOKEN?.trim()) ||
      (bwrapActorId === 'root' && !childEnv.LEAF_CTX_PROXY_SOCK?.trim());

  const tracesDir = childEnv.LEAF_TRACES_DIR?.trim();
  const tracesDirDenied = Boolean(tracesDir && (!allowBwrapTracesDirMount || isExplicitlyDeniedRead(tracesDir)));
  const grantedTracesDirReal =
    tracesDir && !tracesDirDenied ? (safeRealpathStrict(path.resolve(tracesDir)) ?? path.resolve(tracesDir)) : null;
  if (tracesDir && !tracesDirDenied) {
    addRoBind(tracesDir);
  } else if (tracesDir && tracesDirDenied) {
    extraDenyReadMasks.push(tracesDir);
  }

  const protectAncestorsOf = [realCwd, ...writableList];
  extraDenyReadMasks.push(
    ...collectHostRuntimeDenyReadMasks({
      hostEnv: childEnv,
      childEnv,
      hostHomeDir,
      realWorktreeRoot: realCwd,
      protectAncestorsOf,
      grantedStateDbReal,
      grantedTracesDirReal,
    }),
  );

  // Scan `realCwd` for glob-based `DEFAULT_SENSITIVE_READ_PATTERNS` / `denyReadPaths` (`.env`, `*.key`, etc.),
  // enforcing fail-closed truncation handling identical to `@leaf/execd`'s strict bwrap backend.
  const scanOptions = {
    ...(bw.maxScanEntries !== undefined ? { maxEntries: bw.maxScanEntries } : {}),
    ...(bw.maxScanDepth !== undefined ? { maxDepth: bw.maxScanDepth } : {}),
  };
  const scanResult = scanWorktreeEntries(realCwd, scanOptions);
  if (scanResult.truncated) {
    if (scanResult.truncatedRoot) {
      throw createSandboxUnavailableError(
        `Standalone bwrap fail-closed: scan exceeded limit (${scanResult.totalEntries} entries) at cwd ${realCwd}`,
      );
    }
    const truncRealDirs: string[] = [];
    for (const truncDir of scanResult.truncatedDirs) {
      const realTrunc = safeRealpathStrict(truncDir) ?? path.resolve(truncDir);
      if (protectAncestorsOf.some((keep) => isPosixSubpath(realTrunc, keep))) {
        throw createSandboxUnavailableError(
          `Standalone bwrap fail-closed: scan truncated on required directory ${realTrunc}`,
        );
      }
      truncRealDirs.push(realTrunc);
    }
    const collapsed = collapseTruncatedDirs(truncRealDirs, realCwd, protectAncestorsOf);
    extraDenyReadMasks.push(...collapsed);
  }

  // Apply denyRead masks LAST (last-mount-wins guarantees unreadable & unwritable).
  const hostGitconfigAbs = path.join(hostHomeDir, '.gitconfig');
  const hostGitconfigReal = safeRealpathStrict(hostGitconfigAbs);
  const denyReadEntries: string[] = [
    ...DEFAULT_SENSITIVE_READ_PATTERNS,
    ...HOST_HOME_CLI_CREDENTIAL_PATHS,
    ...extraDenyReadMasks,
    ...envDenyReadEntries,
    ...(bw.denyReadPaths ?? []),
  ];
  const denyReadTargets = collectResolvedMasks(
    denyReadEntries,
    realCwd,
    hostHomeDir,
    scanResult.items,
    protectAncestorsOf,
  );
  for (const target of denyReadTargets) {
    if (boundProxySocks.has(target.realPath)) continue;
    if (target.isDirectory) {
      args.push('--perms', '0000', '--tmpfs', target.realPath);
    } else if (hostGitconfigReal && target.realPath === hostGitconfigReal && !isExplicitlyDeniedRead(hostGitconfigAbs)) {
      args.push('--ro-bind', getEmptyReadOnlyMaskFile(), target.realPath);
    } else {
      args.push('--ro-bind', '/dev/null', target.realPath);
    }
  }

  args.push('--chdir', realCwd, '--', spec.targetBin, ...spec.prefixArgs, ...forwardedArgs);
  return { bin: bw.bwrapBin, args };
}

/** Filters an outbound JSON-RPC line from OAR -> ACP agent. */
export function filterAcpOutboundLine(line: string, filter: AcpSandboxFilterSpec): string {
  // JSON can spell any method character with a Unicode escape.
  if (!filter.disableHostTerminal || (!line.includes('"initialize"') && !line.includes('\\u'))) return line;
  try {
    const parsed = JSON.parse(line) as Record<string, unknown>;
    if (
      parsed &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      parsed.method === 'initialize' &&
      parsed.params &&
      typeof parsed.params === 'object' &&
      !Array.isArray(parsed.params)
    ) {
      const params = { ...(parsed.params as Record<string, unknown>) };
      const existingCaps =
        params.clientCapabilities &&
        typeof params.clientCapabilities === 'object' &&
        !Array.isArray(params.clientCapabilities)
          ? { ...(params.clientCapabilities as Record<string, unknown>) }
          : {};
      existingCaps.terminal = false;
      params.clientCapabilities = existingCaps;
      return JSON.stringify({ ...parsed, params });
    }
  } catch {
    // Non-JSON or malformed line — forward verbatim
  }
  return line;
}

/**
 * Inspects an inbound JSON-RPC line from ACP agent -> OAR.
 * Returns `{ interceptedReply }` when blocked by sandbox policy, or `{ forwardLine }` to pass to OAR.
 */
export function filterAcpInboundLine(
  line: string,
  filter: AcpSandboxFilterSpec,
): { readonly interceptedReply: string } | { readonly forwardLine: string } {
  // Keep escaped slashes and Unicode escapes on the full JSON policy path.
  const mayCreateTerminal = filter.disableHostTerminal &&
    (line.includes('"terminal/create"') || line.includes('"terminal\\/create"'));
  const mayRequestPermission = filter.cancelPermissions &&
    (line.includes('"session/request_permission"') || line.includes('"session\\/request_permission"'));
  if (!mayCreateTerminal && !mayRequestPermission && !line.includes('\\u')) return { forwardLine: line };
  try {
    const parsed = JSON.parse(line) as Record<string, unknown>;
    if (
      parsed &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      parsed.id !== undefined &&
      typeof parsed.method === 'string'
    ) {
      if (filter.disableHostTerminal && parsed.method === 'terminal/create') {
        return {
          interceptedReply: JSON.stringify({
            jsonrpc: '2.0',
            id: parsed.id,
            error: { code: -32601, message: 'Host terminal disabled by sandbox policy' },
          }),
        };
      }
      if (filter.cancelPermissions && parsed.method === 'session/request_permission') {
        return {
          interceptedReply: JSON.stringify({
            jsonrpc: '2.0',
            id: parsed.id,
            result: { outcome: { outcome: 'cancelled' } },
          }),
        };
      }
    }
  } catch {
    // Non-JSON line — forward verbatim
  }
  return { forwardLine: line };
}

/**
 * Match the standalone ESM launcher. Drop the entire oversized frame through
 * LF (or EOF), so no partial request can reach either ACP peer.
 */
export function wireLineSplitter(
  stream: NodeJS.ReadableStream,
  onLine: (line: string) => void,
  onEnd: () => void,
  options: Utf8LineDecoderOptions = {},
): void {
  const decoder = createUtf8LineDecoder(onLine, options);
  let ended = false;
  const finish = (): void => {
    if (ended) return;
    ended = true;
    decoder.flush();
    onEnd();
  };
  stream.on('data', (chunk: Buffer | string) => {
    if (!ended) decoder.push(chunk);
  });
  stream.on('end', finish);
  stream.on('close', finish);
  stream.on('error', finish);
}

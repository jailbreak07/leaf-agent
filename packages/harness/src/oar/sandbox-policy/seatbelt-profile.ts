// Pure macOS Seatbelt default-deny SBPL `(version 1)` read-only profile builder.
// Zero process lifecycle state; zero top-level await.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_MAC_DENY_READ_PATHS,
  DEFAULT_SENSITIVE_WRITE_PATTERNS,
  HOST_HOME_CLI_CREDENTIAL_PATHS,
  MACOS_PROTECTED_USER_PATHS,
  SCHEME_FORBIDDEN_PATH_RE,
  SEATBELT_ALLOWED_MACH_SERVICES,
  SEATBELT_INTERNAL_PROFILE_DENY_PATTERNS,
  SYSTEM_PROTECTED_ROOTS,
  SYSTEM_READ_LITERALS,
  SYSTEM_READ_SUBPATHS,
  assertSafeAbsolutePosixPath,
  collectDenyEntryFilters,
  collectHostRuntimeDenyReadMasks,
  createExplicitDenyReadMatcher,
  escapeSeatbeltString,
  formatDenyFilterLines,
  normalizeDarwinAliasPath,
  parseSandboxDenyReadEnv,
  resolveSeatbeltOutboundTcpTargets,
  safeRealpathStrict,
} from '../../../../platform/src/index.ts';
import {
  createSandboxUnavailableError,
  safeRealpath,
  type StandaloneReadOnlySeatbeltOptions,
} from './probes.ts';
import {
  SEATBELT_KEYCHAIN_MACH_SERVICES,
  SEATBELT_NETWORK_MACH_SERVICES,
  addDarwinPathVariants,
  collectSeatbeltLocalCliAuthAllowances,
  collectSeatbeltMacosRuntimeAllowances,
} from './seatbelt-rules.ts';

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

  const readDenySubpathExemptions = collectSeatbeltMacosRuntimeAllowances({
    homeDir,
    childEnv,
    hostEnv,
    options,
    isExplicitlyDeniedRead,
    readSubpaths,
    readLiterals,
  });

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

  const { allowKeychainMach, localCliAuthReadSubpaths, localCliAuthReadLiterals, localCliRuntimeWriteSubpaths } =
    collectSeatbeltLocalCliAuthAllowances({
      homeDir,
      childEnv,
      options,
      isExplicitlyDeniedRead,
      readSubpaths,
      readLiterals,
      readOnlyProtectedPaths,
    });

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
  );

  if (localCliRuntimeWriteSubpaths.size > 0) {
    lines.push(
      ';; Local desktop CLI minimal runtime state write/lock allowlist (never grants workspace/auth/settings writes)',
      '(allow file-write*',
      ...[...localCliRuntimeWriteSubpaths].sort().map((p) => `  (subpath "${escapeSeatbeltString(p)}")`),
      ')',
    );
  }

  lines.push('');

  return lines.join('\n');
}

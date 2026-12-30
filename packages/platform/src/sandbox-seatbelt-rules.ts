// Shared pure path validation, glob-to-POSIX-ERE compilation, outbound TCP target resolution,
// and Scheme escaping helpers for macOS Seatbelt (.sb / SBPL version 1) profiles.
// Single source of truth consumed by both @leaf/execd and @leaf/harness (OAR standalone Seatbelt).

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PrivateFileError, readRegularFileStrictSync, writeAtomicPrivateFileSync } from './fs-atomic-private.ts';
import { DEFAULT_SENSITIVE_READ_PATTERNS } from './security-policy.ts';

/**
 * Only Pi RPC requests OAR's extra pipe. fd 3 otherwise often belongs to
 * libuv. On Darwin, Node's duplex stdio pipe is a socket pair, while
 * libuv can allocate a wakeup FIFO on the unused fd 3.
 */
export function hasOarRpcPipe(env: NodeJS.ProcessEnv): boolean {
  if (!env.OAR_PI_RPC_DIRECTORY) return false;
  try {
    const fd = fs.fstatSync(3);
    return fd.isSocket() || (process.platform !== 'darwin' && fd.isFIFO());
  } catch {
    return false;
  }
}

/** Prefix for private 0700 host-owned Seatbelt profile directories (outside worker TMPDIR). */
export const SEATBELT_PROFILE_DIR_PREFIX = 'leaf-sb-profile-';

/** Prefix for private 0700 host-owned OAR envelope launcher control directories. */
export const OAR_LAUNCHER_CTRL_DIR_PREFIX = 'leaf-oar-ctrl-';

/** Hard-denied Seatbelt profile & OAR launcher control directory patterns (prevents worker TOCTOU tampering). */
export const SEATBELT_INTERNAL_PROFILE_DENY_PATTERNS: readonly string[] = Object.freeze([
  `/private/tmp/${SEATBELT_PROFILE_DIR_PREFIX}*`,
  `/private/tmp/${SEATBELT_PROFILE_DIR_PREFIX}*/**`,
  `/private/var/folders/**/${SEATBELT_PROFILE_DIR_PREFIX}*`,
  `/private/var/folders/**/${SEATBELT_PROFILE_DIR_PREFIX}*/**`,
  `/private/tmp/${OAR_LAUNCHER_CTRL_DIR_PREFIX}*`,
  `/private/tmp/${OAR_LAUNCHER_CTRL_DIR_PREFIX}*/**`,
  `/private/var/folders/**/${OAR_LAUNCHER_CTRL_DIR_PREFIX}*`,
  `/private/var/folders/**/${OAR_LAUNCHER_CTRL_DIR_PREFIX}*/**`,
]);

/** macOS-specific user privacy & credential directories always hard-denied for reads/writes. */
export const MACOS_PROTECTED_USER_PATHS: readonly string[] = Object.freeze([
  '~/Library/Keychains',
  '~/Library/Application Support/Google/Chrome',
  '~/Library/Safari',
  '~/Library/Messages',
  '~/.ssh',
  '~/.aws',
  '~/.gnupg',
]);

/** Canonical mac-policy read-deny list converged with `@leaf/platform` `DEFAULT_SENSITIVE_READ_PATTERNS`. */
export const DEFAULT_MAC_DENY_READ_PATHS: readonly string[] = Object.freeze([
  ...new Set([...DEFAULT_SENSITIVE_READ_PATTERNS, ...MACOS_PROTECTED_USER_PATHS]),
]);

/**
 * Minimal explicit Mach service allowlist for macOS Seatbelt profiles.
 * Excludes Keychain (`com.apple.SecurityServer`/`com.apple.securityd`),
 * LaunchServices (`com.apple.coreservices.launchservicesd`), and clipboard (`com.apple.pasteboard.1`).
 */
export const SEATBELT_ALLOWED_MACH_SERVICES: readonly string[] = Object.freeze([
  'com.apple.FSEvents',
  'com.apple.bsd.dirhelper',
  'com.apple.system.logger',
  'com.apple.system.notification_center',
]);

export const SYSTEM_READ_SUBPATHS: readonly string[] = Object.freeze([
  '/System/Library',
  '/Library/Developer',
  '/Library/Frameworks',
  '/bin',
  '/opt/homebrew',
  '/private/etc/ssl',
  '/private/var/db/timezone',
  '/sbin',
  '/usr/bin',
  '/usr/lib',
  '/usr/local',
  '/usr/sbin',
  '/usr/share',
]);

/** Common macOS `/Applications` CLI app bundles allowed strictly read-only (`file-read*` + `process-exec`). */
export const MACOS_CLI_APP_READ_SUBPATHS: readonly string[] = Object.freeze([
  '/Applications/Antigravity.app',
  '/Applications/Claude.app',
  '/Applications/Codex.app',
]);

// Exceptions to the broad host credential read denies. Devin stores credentials.toml
// next to cli/, and Antigravity stores login files and conversations next to bin/.
// Keep both denials intact for writes and for explicit user policy.
export const MACOS_HOME_RUNTIME_CARVEOUT_ENTRIES: ReadonlyArray<readonly [string, readonly string[]]> = Object.freeze([
  ['~/.local', Object.freeze(['~/.local/bin', '~/.local/share/devin/cli', '~/.local/share/mise'])],
  ['~/.gemini', Object.freeze(['~/.gemini/bin', '~/.gemini/antigravity-cli/bin'])],
  ['~/.pi', Object.freeze(['~/.pi/agent/install'])],
]);

/** Common macOS version manager and CLI runtime directories allowed strictly read-only. */
export const MACOS_HOME_RUNTIME_READ_SUBPATHS: readonly string[] = Object.freeze([
  '~/.nvm',
  '~/.fnm',
  '~/.volta',
  ...MACOS_HOME_RUNTIME_CARVEOUT_ENTRIES.flatMap(([, children]) => children),
  '~/.kimi-code',
  '~/Applications/Antigravity.app',
  '~/Applications/Claude.app',
  '~/Applications/Codex.app',
]);

export const SYSTEM_READ_LITERALS: readonly string[] = Object.freeze([
  '/', // macOS 26 dyld reads the root directory at startup. Never grant it as a subpath.
  '/dev/null',
  '/dev/random',
  '/dev/urandom',
  '/dev/zero',
  '/private/etc/hosts',
  '/private/etc/resolv.conf',
]);

export const ALLOWED_SEATBELT_TEMP_PREFIXES: readonly string[] = Object.freeze([
  '/private/tmp/',
  '/private/var/folders/',
]);

export type SeatbeltProfileErrorCode =
  | 'INVALID_PATH'
  | 'SCHEME_INJECTION'
  | 'INVALID_POLICY'
  | 'INVALID_COMMAND'
  | 'UNSUPPORTED_PLATFORM'
  | 'IO_ERROR';

export class SeatbeltProfileError extends Error {
  readonly code: SeatbeltProfileErrorCode;

  constructor(code: SeatbeltProfileErrorCode, message: string) {
    super(message);
    this.name = 'SeatbeltProfileError';
    this.code = code;
  }
}

export const SEATBELT_ASCII_CONTROL_RE = /[\x00-\x1f\x7f]/;
export const SCHEME_FORBIDDEN_PATH_RE = /[\x00-\x1f\x7f"\\;()]/;
const OTHER_USER_TILDE_RE = /^~[^/\\]+(?:[/\\]|$)/;
const POSIX_ERE_SPECIAL_RE = /[.+^${}()|\\[\]]/;
const POSIX_ERE_LITERAL_SPECIAL_RE = /[.+*?^${}()|\\[\]]/;
const ASCII_LETTER_RE = /^[A-Za-z]$/;

export function normalizeDarwinAliasPath(posixPath: string): string {
  if (posixPath === '/tmp' || posixPath.startsWith('/tmp/')) {
    return `/private${posixPath}`;
  }
  if (posixPath === '/var' || posixPath.startsWith('/var/')) {
    return `/private${posixPath}`;
  }
  return posixPath;
}

export function isSeatbeltPosixSubpath(parentDir: string, targetPath: string): boolean {
  return targetPath === parentDir || targetPath.startsWith(`${parentDir}/`);
}

export function formatSeatbeltRegexLiteral(regex: string): string {
  if (typeof regex !== 'string' || regex.length === 0 || SEATBELT_ASCII_CONTROL_RE.test(regex) || regex.includes('"')) {
    throw new SeatbeltProfileError(
      'SCHEME_INJECTION',
      `Seatbelt regex literal contains forbidden characters: ${JSON.stringify(regex)}`,
    );
  }
  return `#"${regex}"`;
}

export function hasSeatbeltTraversalSegment(rawPath: string): boolean {
  return rawPath.replace(/\\/g, '/').split('/').some((seg) => seg === '..');
}

/**
 * Escapes a string for safe embedding inside a Seatbelt Scheme double-quoted literal.
 * Rejects NUL bytes and ASCII control characters (fail-closed against Scheme injection).
 */
export function escapeSeatbeltString(value: string): string {
  if (typeof value !== 'string' || SEATBELT_ASCII_CONTROL_RE.test(value)) {
    throw new SeatbeltProfileError(
      'SCHEME_INJECTION',
      `Seatbelt string contains forbidden control or NUL characters: ${JSON.stringify(value)}`,
    );
  }
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

export function assertSafeAbsolutePosixPath(rawPath: string, label: string): string {
  if (typeof rawPath !== 'string' || rawPath.length === 0) {
    throw new SeatbeltProfileError('INVALID_PATH', `${label} must be a non-empty absolute POSIX path`);
  }
  if (SCHEME_FORBIDDEN_PATH_RE.test(rawPath)) {
    throw new SeatbeltProfileError(
      'SCHEME_INJECTION',
      `${label} contains forbidden control or Scheme injection characters: ${JSON.stringify(rawPath)}`,
    );
  }
  if (!rawPath.startsWith('/')) {
    throw new SeatbeltProfileError('INVALID_PATH', `${label} must be an absolute POSIX path: ${JSON.stringify(rawPath)}`);
  }
  if (hasSeatbeltTraversalSegment(rawPath)) {
    throw new SeatbeltProfileError('INVALID_PATH', `${label} must not contain '..' traversal: ${JSON.stringify(rawPath)}`);
  }
  const normalized = path.posix.normalize(rawPath).replace(/\/+$/, '');
  if (!normalized || normalized === '/') {
    throw new SeatbeltProfileError('INVALID_PATH', `${label} must not be root '/': ${JSON.stringify(rawPath)}`);
  }
  return normalized;
}

export function expandAndValidateSeatbeltPath(rawPath: string, homeDir: string, label: string): string {
  if (typeof rawPath !== 'string' || rawPath.trim().length === 0) {
    throw new SeatbeltProfileError('INVALID_PATH', `${label} must be a non-empty path`);
  }
  if (SCHEME_FORBIDDEN_PATH_RE.test(rawPath)) {
    throw new SeatbeltProfileError(
      'SCHEME_INJECTION',
      `${label} contains forbidden control or Scheme injection characters: ${JSON.stringify(rawPath)}`,
    );
  }
  if (OTHER_USER_TILDE_RE.test(rawPath)) {
    throw new SeatbeltProfileError('INVALID_PATH', `${label} must not reference other-user tilde path: ${JSON.stringify(rawPath)}`);
  }
  if (hasSeatbeltTraversalSegment(rawPath)) {
    throw new SeatbeltProfileError('INVALID_PATH', `${label} must not contain '..' traversal: ${JSON.stringify(rawPath)}`);
  }
  if (rawPath === '~') {
    return homeDir;
  }
  const expanded = rawPath.startsWith('~/') ? path.posix.join(homeDir, rawPath.slice(2)) : rawPath;
  return assertSafeAbsolutePosixPath(expanded, label);
}

function charToCaseInsensitivePosixEre(ch: string, escapeWildcards: boolean): string {
  if (ASCII_LETTER_RE.test(ch)) {
    return `[${ch.toLowerCase()}${ch.toUpperCase()}]`;
  }
  const specialRe = escapeWildcards ? POSIX_ERE_LITERAL_SPECIAL_RE : POSIX_ERE_SPECIAL_RE;
  return specialRe.test(ch) ? `\\${ch}` : ch;
}

function literalToSeatbeltPosixEre(literal: string): string {
  let out = '';
  for (let i = 0; i < literal.length; i += 1) {
    out += charToCaseInsensitivePosixEre(literal[i]!, true);
  }
  return out;
}

function globBodyToSeatbeltPosixEre(pattern: string, startIndex = 0): string {
  let i = startIndex;
  const n = pattern.length;
  let out = '';
  while (i < n) {
    const ch = pattern[i]!;
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        while (i < n && pattern[i] === '*') i += 1;
        if (pattern[i] === '/') {
          out += '(.*/)?';
          i += 1;
        } else {
          out += '.*';
        }
      } else {
        out += '[^/]*';
        i += 1;
      }
      continue;
    }
    if (ch === '?') {
      out += '[^/]';
      i += 1;
      continue;
    }
    out += charToCaseInsensitivePosixEre(ch, false);
    i += 1;
  }
  return out;
}

function globToSeatbeltPosixEre(pattern: string): string {
  if (SCHEME_FORBIDDEN_PATH_RE.test(pattern)) {
    throw new SeatbeltProfileError(
      'SCHEME_INJECTION',
      `Seatbelt deny pattern contains forbidden characters: ${JSON.stringify(pattern)}`,
    );
  }
  if (hasSeatbeltTraversalSegment(pattern)) {
    throw new SeatbeltProfileError(
      'INVALID_PATH',
      `Seatbelt deny pattern must not contain '..' traversal: ${JSON.stringify(pattern)}`,
    );
  }

  const normalizedPattern = pattern.startsWith('/') ? normalizeDarwinAliasPath(pattern) : pattern;
  let startIndex = 0;
  let prefix = '(^|/)';
  if (normalizedPattern.startsWith('/')) {
    prefix = '^';
  } else if (normalizedPattern.startsWith('**/')) {
    startIndex = 3;
  }

  return `${prefix}${globBodyToSeatbeltPosixEre(normalizedPattern, startIndex)}$`;
}

const SEATBELT_TCP_PORT_RE = /^[1-9][0-9]{0,4}$/;

function parseLoopbackSeatbeltTarget(hostEntry: string): string | null {
  if (typeof hostEntry !== 'string' || SEATBELT_ASCII_CONTROL_RE.test(hostEntry)) {
    return null;
  }
  const trimmed = hostEntry.trim().toLowerCase();
  if (!trimmed) return null;
  let host = trimmed;
  let port: string | null = null;
  if (trimmed.startsWith('[')) {
    const closeIdx = trimmed.indexOf(']');
    if (closeIdx === -1) return null;
    host = trimmed.slice(0, closeIdx + 1);
    const rest = trimmed.slice(closeIdx + 1);
    if (rest.length > 0) {
      if (!rest.startsWith(':')) return null;
      port = rest.slice(1);
    }
  } else {
    const colonIdx = trimmed.lastIndexOf(':');
    if (colonIdx !== -1) {
      host = trimmed.slice(0, colonIdx);
      port = trimmed.slice(colonIdx + 1);
    }
  }
  if (host !== 'localhost' && host !== '127.0.0.1' && host !== '[::1]') {
    return null;
  }
  if (port !== null) {
    if (!SEATBELT_TCP_PORT_RE.test(port)) return null;
    const portNum = Number(port);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return null;
    return `localhost:${portNum}`;
  }
  return 'localhost:*';
}

export function resolveSeatbeltOutboundTcpTargets(
  allowedHosts: readonly string[],
  egressProxyPort?: number,
): { allowed: boolean; targets: string[] } {
  if (egressProxyPort !== undefined) {
    if (!Number.isInteger(egressProxyPort) || egressProxyPort < 1 || egressProxyPort > 65535) {
      throw new SeatbeltProfileError(
        'INVALID_POLICY',
        `egressProxyPort must be an integer between 1 and 65535 (got ${String(egressProxyPort)})`,
      );
    }
  }

  const loopbackTargets = new Set<string>();
  let hasNonLoopbackHosts = false;
  for (const host of allowedHosts) {
    const loopback = parseLoopbackSeatbeltTarget(host);
    if (loopback !== null) {
      loopbackTargets.add(loopback);
    } else {
      hasNonLoopbackHosts = true;
    }
  }

  if (hasNonLoopbackHosts) {
    if (egressProxyPort === undefined) {
      return { allowed: false, targets: [] };
    }
    loopbackTargets.add(`localhost:${egressProxyPort}`);
  } else if (egressProxyPort !== undefined) {
    loopbackTargets.add(`localhost:${egressProxyPort}`);
  }

  const targets = [...loopbackTargets].sort();
  return { allowed: targets.length > 0, targets };
}

export function compileSeatbeltDenyEntry(
  homeDir: string,
  rawEntry: string,
): { subpath?: string; regex?: string } {
  const entry = rawEntry.trim();
  if (!entry) return {};
  if (SCHEME_FORBIDDEN_PATH_RE.test(entry)) {
    throw new SeatbeltProfileError(
      'SCHEME_INJECTION',
      `Seatbelt deny pattern contains forbidden characters: ${JSON.stringify(entry)}`,
    );
  }
  if (OTHER_USER_TILDE_RE.test(entry)) {
    throw new SeatbeltProfileError(
      'INVALID_PATH',
      `Seatbelt deny pattern must not reference other-user tilde path: ${JSON.stringify(entry)}`,
    );
  }
  if (hasSeatbeltTraversalSegment(entry)) {
    throw new SeatbeltProfileError(
      'INVALID_PATH',
      `Seatbelt deny pattern must not contain '..' traversal: ${JSON.stringify(entry)}`,
    );
  }

  if (entry === '~') {
    return { subpath: homeDir };
  }
  if (entry.startsWith('~/')) {
    const suffix = entry.slice(2).replace(/\/+$/, '');
    if (!suffix) {
      return { subpath: homeDir };
    }
    if (/[*?]/.test(suffix)) {
      return { regex: `^${literalToSeatbeltPosixEre(homeDir)}/${globBodyToSeatbeltPosixEre(suffix)}$` };
    }
    return { subpath: normalizeDarwinAliasPath(expandAndValidateSeatbeltPath(entry, homeDir, 'denyReadPaths entry')) };
  }
  if (entry.startsWith('/')) {
    if (/[*?]/.test(entry)) {
      return { regex: globToSeatbeltPosixEre(entry) };
    }
    return { subpath: normalizeDarwinAliasPath(assertSafeAbsolutePosixPath(entry, 'denyReadPaths entry')) };
  }

  const normalizedRel = path.posix.normalize(entry).replace(/\/+$/, '');
  if (!normalizedRel || normalizedRel === '.') {
    throw new SeatbeltProfileError(
      'INVALID_PATH',
      `Seatbelt relative deny pattern must not resolve to '.': ${JSON.stringify(entry)}`,
    );
  }
  if (/[*?]/.test(normalizedRel)) {
    return { regex: globToSeatbeltPosixEre(normalizedRel) };
  }
  return { regex: `(^|/)${literalToSeatbeltPosixEre(normalizedRel)}(/.*)?$` };
}

export function collectDenyEntryFilters(
  homeDir: string,
  entries: readonly string[],
): { subpaths: string[]; regexes: string[] } {
  const subpathSet = new Set<string>();
  const regexSet = new Set<string>();

  for (const rawEntry of entries) {
    const compiled = compileSeatbeltDenyEntry(homeDir, rawEntry);
    if (compiled.subpath !== undefined) {
      subpathSet.add(compiled.subpath);
    }
    if (compiled.regex !== undefined) {
      regexSet.add(compiled.regex);
    }
  }

  return {
    subpaths: [...subpathSet].sort(),
    regexes: [...regexSet].sort(),
  };
}

export function formatDenyFilterLines(
  rules: { subpaths: readonly string[]; regexes: readonly string[] },
  opts?: { readonly subpathExemptions?: ReadonlyMap<string, readonly string[]> },
): string[] {
  const exemptions = opts?.subpathExemptions;
  return [
    ...rules.subpaths.map((p) => {
      const exempt = exemptions?.get(p);
      if (exempt && exempt.length > 0) {
        const notClauses = exempt
          .map((ex) => `(require-not (subpath "${escapeSeatbeltString(ex)}"))`)
          .join(' ');
        return `  (require-all (subpath "${escapeSeatbeltString(p)}") ${notClauses})`;
      }
      return `  (subpath "${escapeSeatbeltString(p)}")`;
    }),
    ...rules.regexes.map((r) => `  (regex ${formatSeatbeltRegexLiteral(r)})`),
  ];
}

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

const OAR_TEMP_FILE_CLI_FLAGS = new Set([
  '--mcp-config',
  '--system-prompt-file',
  '--append-system-prompt-file',
]);

const SEATBELT_BIN_RE = /(?:^|[\/\\])sandbox-exec$/i;
const MAX_SEATBELT_PROFILE_BYTES = 512 * 1024;

function safeRealpathSync(target: string): string | null {
  try {
    return fs.realpathSync(target);
  } catch {
    return null;
  }
}

function resolveOarManagedTempFilePath(raw: string | undefined, realTmpRoot: string): string | null {
  if (!raw || !path.isAbsolute(raw) || raw.includes('\0')) return null;
  const real = safeRealpathSync(raw);
  if (!real) return null;
  try {
    if (!fs.statSync(real).isFile()) return null;
  } catch {
    return null;
  }
  const rel = path.relative(realTmpRoot, real);
  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return null;
  const topSeg = rel.split(path.sep)[0];
  if (!topSeg || !topSeg.startsWith('oar-')) return null;
  return real;
}

/**
 * Extracts existing OAR-managed regular temp files strictly inside `<tmpRoot>/oar-*`
 * (plus POSIX `/tmp/oar-*` fallback when `allowPosixTmpFallback` is true) from CLI flags
 * (`--mcp-config`, `--system-prompt-file`, `--append-system-prompt-file`) and
 * `OPENCODE_CONFIG_CONTENT` JSON `instructions` entries.
 */
export function extractOarTempFilePaths(
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  tmpRootOverride?: string,
  allowPosixTmpFallback = false,
): string[] {
  const roots: string[] = [];
  const primary = safeRealpathSync(tmpRootOverride ?? os.tmpdir()) ?? path.resolve(tmpRootOverride ?? os.tmpdir());
  roots.push(primary);
  if (allowPosixTmpFallback && process.platform !== 'win32') {
    const posixTmp = safeRealpathSync('/tmp') ?? '/tmp';
    if (!roots.includes(posixTmp)) roots.push(posixTmp);
  }
  const out: string[] = [];
  const seen = new Set<string>();
  const addIfOarTemp = (raw: string | undefined): void => {
    for (const root of roots) {
      const resolved = resolveOarManagedTempFilePath(raw, root);
      if (resolved) {
        if (!seen.has(resolved)) {
          seen.add(resolved);
          out.push(resolved);
        }
        return;
      }
    }
  };

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    const eq = arg.indexOf('=');
    if (eq > 0) {
      const flag = arg.slice(0, eq);
      if (OAR_TEMP_FILE_CLI_FLAGS.has(flag)) addIfOarTemp(arg.slice(eq + 1));
    } else if (OAR_TEMP_FILE_CLI_FLAGS.has(arg)) {
      addIfOarTemp(args[i + 1]);
      i += 1;
    }
  }

  const rawOpencodeCfg = env.OPENCODE_CONFIG_CONTENT?.trim();
  if (rawOpencodeCfg) {
    try {
      const parsed = JSON.parse(rawOpencodeCfg) as Record<string, unknown>;
      if (parsed && typeof parsed === 'object' && Array.isArray(parsed.instructions)) {
        for (const item of parsed.instructions) {
          if (typeof item === 'string') addIfOarTemp(item);
        }
      }
    } catch {
      // Ignore malformed JSON
    }
  }

  return out;
}

/**
 * Extracts the live Pi RPC directory created after a launch wrapper is built.
 * The directory must be a direct `oar-pi-rpc-*` child of the host temp root,
 * owned by this uid, and a real directory. This intentionally grants one
 * session directory instead of the shared temp root.
 */
export function extractOarRpcDirectoryPaths(
  env: NodeJS.ProcessEnv = process.env,
  tmpRootOverride?: string,
  allowPosixTmpFallback = false,
): string[] {
  const raw = env.OAR_PI_RPC_DIRECTORY?.trim();
  if (!raw || !path.isAbsolute(raw) || raw.includes('\0')) return [];
  const roots: string[] = [];
  const primary = safeRealpathSync(tmpRootOverride ?? os.tmpdir()) ?? path.resolve(tmpRootOverride ?? os.tmpdir());
  roots.push(primary);
  if (allowPosixTmpFallback && process.platform !== 'win32') {
    const posixTmp = safeRealpathSync('/tmp') ?? '/tmp';
    if (!roots.includes(posixTmp)) roots.push(posixTmp);
  }
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(raw);
  } catch {
    return [];
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) return [];
  if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) return [];
  const real = safeRealpathSync(raw);
  if (!real) return [];
  for (const root of roots) {
    const rel = path.relative(root, real);
    if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) continue;
    const parts = rel.split(path.sep);
    if (parts.length === 1 && parts[0]?.startsWith('oar-pi-rpc-')) return [real];
  }
  return [];
}

/**
 * Injects read-only `(literal "...")` rules for extra files (such as runtime-generated OAR
 * temp config/prompt files) into an existing SBPL profile string:
 * - Inserts `(allow file-read* ...)` strictly BEFORE the final hard `(deny file-read* ...)` block
 *   so last-match-wins sensitive-path denies can never be weakened.
 * - Appends `(deny file-write* ...)` at the end so injected files remain strictly read-only.
 * - Rejects Scheme injection, traversal, internal profile/control dirs, and protected user paths.
 */
export function injectReadOnlyPathsIntoSeatbeltProfile(
  profileContent: string,
  extraReadPaths: readonly string[],
  options: { readonly homeDir?: string } = {},
): string {
  if (extraReadPaths.length === 0) return profileContent;
  if (typeof profileContent !== 'string' || !profileContent.includes('(version 1)')) {
    throw new SeatbeltProfileError('INVALID_POLICY', 'Seatbelt profile content must include (version 1)');
  }
  const hardDenyReadAnchor = profileContent.lastIndexOf('\n(deny file-read*');
  if (hardDenyReadAnchor === -1) {
    throw new SeatbeltProfileError(
      'INVALID_POLICY',
      'Seatbelt profile content is missing final (deny file-read* ...) block',
    );
  }

  const resolvedHome = normalizeDarwinAliasPath(
    assertSafeAbsolutePosixPath(
      options.homeDir?.trim() || safeRealpathSync(os.homedir()) || path.resolve(os.homedir()),
      'homeDir',
    ),
  );
  const protectedDeny = collectDenyEntryFilters(resolvedHome, [
    ...MACOS_PROTECTED_USER_PATHS,
    ...DEFAULT_MAC_DENY_READ_PATHS,
    ...SEATBELT_INTERNAL_PROFILE_DENY_PATTERNS,
  ]);
  const deniedSubpathsLower = protectedDeny.subpaths.map((p) => p.toLowerCase());
  const deniedRegexes = protectedDeny.regexes.map((pattern) => new RegExp(pattern));

  const literalSet = new Set<string>();
  for (const raw of extraReadPaths) {
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    if (!trimmed) continue;
    const safeRaw = assertSafeAbsolutePosixPath(trimmed, 'extraReadPaths entry');
    const norm = normalizeDarwinAliasPath(safeRaw);
    const normLower = norm.toLowerCase();
    if (
      normLower === resolvedHome.toLowerCase() ||
      norm.split('/').some((seg) => seg.startsWith(SEATBELT_PROFILE_DIR_PREFIX) || seg.startsWith(OAR_LAUNCHER_CTRL_DIR_PREFIX)) ||
      deniedSubpathsLower.some((denied) => isSeatbeltPosixSubpath(denied, normLower)) ||
      deniedRegexes.some((re) => re.test(norm) || re.test(safeRaw))
    ) {
      continue;
    }
    literalSet.add(norm);
    if (safeRaw !== norm) literalSet.add(safeRaw);
  }

  const literals = [...literalSet].sort();
  if (literals.length === 0) return profileContent;

  const allowBlock = [
    '',
    ';; Runtime-injected read-only literals (e.g. OAR temp configs; strictly before final hard denies)',
    '(allow file-read*',
    ...literals.map((p) => `  (literal "${escapeSeatbeltString(p)}")`),
    ')',
  ].join('\n');

  const denyWriteBlock = [
    '',
    ';; Keep runtime-injected read-only literals non-writable',
    '(deny file-write*',
    ...literals.map((p) => `  (literal "${escapeSeatbeltString(p)}")`),
    ')',
    '',
  ].join('\n');

  const beforeHardDeny = profileContent.slice(0, hardDenyReadAnchor);
  const fromHardDeny = profileContent.slice(hardDenyReadAnchor);
  return `${beforeHardDeny}${allowBlock}${fromHardDeny.endsWith('\n') ? fromHardDeny : `${fromHardDeny}\n`}${denyWriteBlock}`;
}

/** Injects validated Pi RPC directories as readable and writable Seatbelt subpaths. */
export function injectWritablePathsIntoSeatbeltProfile(
  profileContent: string,
  writablePaths: readonly string[],
): string {
  if (writablePaths.length === 0) return profileContent;
  const paths = writablePaths.map((p) => escapeSeatbeltString(normalizeDarwinAliasPath(assertSafeAbsolutePosixPath(p, 'writablePaths entry'))));
  const readAnchor = profileContent.lastIndexOf('\n(deny file-read*');
  const readBlock = `\n;; Runtime-injected Pi RPC directory read access\n(allow file-read*\n${paths.map((p) => `  (subpath "${p}")`).join('\n')}\n)`;
  const withRead = readAnchor >= 0
    ? `${profileContent.slice(0, readAnchor)}${readBlock}${profileContent.slice(readAnchor)}`
    : `${profileContent}${readBlock}\n`;
  const writeBlock = `\n;; Runtime-injected Pi RPC directory write access\n(allow file-write*\n${paths.map((p) => `  (subpath "${p}")`).join('\n')}\n)\n`;
  return `${withRead}${writeBlock}`;
}

/**
 * Injects read-only paths into an existing `/usr/bin/sandbox-exec -f <profilePath> -- ...`
 * invocation by atomically writing a private `0600` sibling `.sb` profile in the same profile
 * directory (refusing symlinks) and returning updated argv referencing the new profile.
 */
export function injectRoPathsIntoExistingSeatbelt(
  bin: string,
  args: readonly string[],
  extraRoFiles: readonly string[],
  options: { readonly homeDir?: string; readonly allowCustomSeatbeltBin?: boolean } = {},
): readonly string[] {
  if (extraRoFiles.length === 0) return args;
  if (!options.allowCustomSeatbeltBin && !SEATBELT_BIN_RE.test(bin)) return args;

  const sepIdx = args.indexOf('--');
  const limit = sepIdx === -1 ? args.length : sepIdx;
  let profileFlagIdx = -1;
  for (let i = 0; i + 1 < limit; i += 1) {
    if (args[i] === '-f') {
      profileFlagIdx = i;
      break;
    }
  }
  if (profileFlagIdx === -1) return args;

  const baseProfilePath = args[profileFlagIdx + 1];
  if (!baseProfilePath || !path.isAbsolute(baseProfilePath)) return args;

  let baseContent: string;
  try {
    baseContent = readRegularFileStrictSync(baseProfilePath, {
      maxBytes: MAX_SEATBELT_PROFILE_BYTES,
      forbidHardlinks: false,
    });
  } catch (err: unknown) {
    if (err instanceof PrivateFileError && (err.code === 'SYMLINK' || err.code === 'NON_REGULAR')) {
      throw new SeatbeltProfileError('INVALID_PATH', `Refusing symlinked or non-regular Seatbelt profile: ${baseProfilePath}`);
    }
    throw new SeatbeltProfileError(
      'IO_ERROR',
      `Failed to read Seatbelt profile for injection: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const updatedContent = injectReadOnlyPathsIntoSeatbeltProfile(baseContent, extraRoFiles, {
    homeDir: options.homeDir,
  });
  if (updatedContent === baseContent) return args;

  const profileDir = path.dirname(baseProfilePath);
  const injectedProfilePath = path.join(
    profileDir,
    `profile-oar-${process.pid}-${crypto.randomBytes(4).toString('hex')}.sb`,
  );
  try {
    writeAtomicPrivateFileSync(injectedProfilePath, updatedContent, {
      mode: 0o600,
      dirMode: 0o700,
      ensureDir: false,
      fsyncParentDir: true,
    });
  } catch (err: unknown) {
    throw new SeatbeltProfileError(
      'IO_ERROR',
      `Failed to write injected Seatbelt profile atomically: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const nextArgs = [...args];
  nextArgs[profileFlagIdx + 1] = injectedProfilePath;
  return nextArgs;
}

/** Injects scoped writable paths into an existing sandbox-exec profile. */
export function injectRwPathsIntoExistingSeatbelt(
  bin: string,
  args: readonly string[],
  writablePaths: readonly string[],
  options: { readonly allowCustomSeatbeltBin?: boolean } = {},
): readonly string[] {
  if (writablePaths.length === 0) return args;
  if (!options.allowCustomSeatbeltBin && !SEATBELT_BIN_RE.test(bin)) return args;
  const sepIdx = args.indexOf('--');
  const limit = sepIdx === -1 ? args.length : sepIdx;
  let profileFlagIdx = -1;
  for (let i = 0; i + 1 < limit; i += 1) if (args[i] === '-f') { profileFlagIdx = i; break; }
  if (profileFlagIdx === -1) return args;
  const baseProfilePath = args[profileFlagIdx + 1];
  if (!baseProfilePath || !path.isAbsolute(baseProfilePath)) return args;
  let baseContent: string;
  try {
    baseContent = readRegularFileStrictSync(baseProfilePath, { maxBytes: MAX_SEATBELT_PROFILE_BYTES, forbidHardlinks: false });
  } catch (err) {
    throw new SeatbeltProfileError('IO_ERROR', `Failed to read Seatbelt profile for writable injection: ${err instanceof Error ? err.message : String(err)}`);
  }
  const updatedContent = injectWritablePathsIntoSeatbeltProfile(baseContent, writablePaths);
  const profileDir = path.dirname(baseProfilePath);
  const injectedProfilePath = path.join(profileDir, `profile-oar-rw-${process.pid}-${crypto.randomBytes(4).toString('hex')}.sb`);
  try {
    writeAtomicPrivateFileSync(injectedProfilePath, updatedContent, { mode: 0o600, dirMode: 0o700, ensureDir: false, fsyncParentDir: true });
  } catch (err) {
    throw new SeatbeltProfileError('IO_ERROR', `Failed to write writable Seatbelt profile atomically: ${err instanceof Error ? err.message : String(err)}`);
  }
  const nextArgs = [...args];
  nextArgs[profileFlagIdx + 1] = injectedProfilePath;
  return nextArgs;
}

// Shared path constants, error types, POSIX path validation, and Scheme escaping primitives
// for macOS Seatbelt (.sb / SBPL version 1) profiles.

import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_SENSITIVE_READ_PATTERNS } from '../security-policy/sensitive-path-rules.ts';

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
  ...new Set([...DEFAULT_SENSITIVE_READ_PATTERNS, ...MACOS_PROTECTED_USER_PATHS, '~/.kimi-code', '~/.kimi']),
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
// next to cli/, Antigravity stores login files and conversations next to bin/,
// and Kimi Code stores config.toml, oauth/, and sessions/ next to bin/.
// Keep all denials intact for writes and for explicit user policy.
export const MACOS_HOME_RUNTIME_CARVEOUT_ENTRIES: ReadonlyArray<readonly [string, readonly string[]]> = Object.freeze([
  ['~/.local', Object.freeze(['~/.local/bin', '~/.local/share/devin/cli', '~/.local/share/mise'])],
  ['~/.gemini', Object.freeze(['~/.gemini/bin', '~/.gemini/antigravity-cli/bin'])],
  ['~/.pi', Object.freeze(['~/.pi/agent/install'])],
  ['~/.kimi-code', Object.freeze(['~/.kimi-code/bin'])],
]);

/** Common macOS version manager and CLI runtime directories allowed strictly read-only. */
export const MACOS_HOME_RUNTIME_READ_SUBPATHS: readonly string[] = Object.freeze([
  '~/.nvm',
  '~/.fnm',
  '~/.volta',
  ...MACOS_HOME_RUNTIME_CARVEOUT_ENTRIES.flatMap(([, children]) => children),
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
export const OTHER_USER_TILDE_RE = /^~[^/\\]+(?:[/\\]|$)/;

export function safeRealpathSync(target: string): string | null {
  try {
    return fs.realpathSync(target);
  } catch {
    return null;
  }
}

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

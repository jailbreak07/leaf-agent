// Canonical sensitive-path security policy and TOCTOU/hardlink-safe upload reader.
// Single source of truth shared across @leaf/adapter-feishu, @leaf/gateway, @leaf/execd, and @leaf/kernel.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const SECRET_DATA_EXT_GLOBS = [
  'json', 'yaml', 'yml', 'toml', 'ini', 'conf', 'cfg', 'txt',
  'xml', 'plist', 'properties', 'dat', 'bin', 'db', 'sqlite',
] as const;

const SECRET_DATA_EXTENSIONS = new Set<string>([
  ...SECRET_DATA_EXT_GLOBS.map((ext) => `.${ext}`),
  '.token',
]);

/**
 * Canonical sensitive read-deny patterns (home credential paths + worktree-relative & deep globs).
 * Consumed by @leaf/execd (`DEFAULT_DENY_READ`) and aligned with `isSensitiveFilePath`.
 */
export const DEFAULT_SENSITIVE_READ_PATTERNS: readonly string[] = [
  // Home-directory credential & key stores
  '~/.ssh', '~/.aws', '~/.gnupg', '~/.kube', '~/.docker', '~/.config',
  '~/.netrc', '~/.npmrc', '~/.pypirc', '~/.git-credentials',
  '~/Library/Keychains', '~/Library/Cookies',
  // Environment secret files (bare `.env` kept for compatibility; `**/` covers root & nested)
  '.env', '**/.env', '**/.env.*', '**/*.env', '**/*.env.*',
  // Private keys, certificates, SSH keys, and password databases (bare `*.key` kept for compatibility)
  '**/*.pem', '*.key', '**/*.key', '**/*.p12', '**/*.pfx', '**/*.kdbx',
  '**/id_rsa', '**/id_ed25519', '**/id_ecdsa', '**/id_dsa',
  // Explicit sensitive credential directories
  '**/.ssh/**', '**/.gnupg/**', '**/.aws/**', '**/.kube/**', '**/.docker/**',
  '**/secrets/**', '**/secret/**', '**/vault/**', '**/browser-runs/**',
  '**/Library/Keychains/**', '**/Library/Cookies/**',
  // Explicit credential, handover, keychain, cookie, state DB, and dotfile configs
  '**/*.token', '**/handover-*.json', '**/login.keychain-db', '**/*.keychain*',
  '**/auth.json', '**/provider-keys.json', '**/cookies.sqlite', '**/cookies.json',
  '**/.netrc', '**/.npmrc', '**/.pypirc', '**/.git-credentials',
  '**/.pgpass', '**/.my.cnf', '**/.htpasswd',
  '**/im-state.db*', '**/leaf.db*',
  // Fuzzy leaf-only secret/credential/token files scoped strictly to secret-bearing data extensions or exact extensionless names
  '**/credentials', '**/credential', '**/secret', '**/secrets', '**/token', '**/tokens',
  ...SECRET_DATA_EXT_GLOBS.flatMap((ext) => [
    `**/*credential*.${ext}`,
    `**/*secret*.${ext}`,
    `**/*token*.${ext}`,
  ]),
];

/** Canonical sensitive write-deny patterns for file-editing tools. */
export const DEFAULT_SENSITIVE_WRITE_PATTERNS: readonly string[] = [
  '.env', '**/.env', '**/.env.*', '**/*.env', '**/*.env.*',
  '**/*.pem', '*.key', '**/*.key', '**/*.p12', '**/*.pfx', '**/*.kdbx',
  '**/vault/**', '**/state.db*', '**/im-state.db*', '**/leaf.db*', '**/policy.json', '**/provider-keys.json',
];

const ALWAYS_SENSITIVE_DIR_SEGMENTS = new Set([
  '.git', '.ssh', '.gnupg', '.aws', '.kube', '.docker', '.config',
  'secrets', 'secret', 'vault', 'browser-runs', 'keychain', 'keychains',
]);

const SENSITIVE_HOME_CONFIG_DIRS = new Set([
  '.git', '.ssh', '.gnupg', '.aws', '.kube', '.docker', '.config',
]);

const ALLOWED_OPERATIONAL_DOT_DIRS = new Set(['.worktrees', '.github']);

const ALWAYS_SENSITIVE_BASENAMES = new Set([
  '.netrc', '.npmrc', '.pypirc', '.git-credentials', '.pgpass', '.my.cnf', '.htpasswd',
  'auth.json', 'provider-keys.json', 'login.keychain-db', 'cookies.sqlite', 'cookies.json',
  'id_rsa', 'id_ed25519', 'id_ecdsa', 'id_dsa',
]);

const SENSITIVE_KEY_EXTENSIONS = ['.pem', '.key', '.p12', '.pfx', '.kdbx'] as const;
const OTHER_USER_TILDE_RE = /^~[^/\\]+(?:[/\\]|$)/;
const KEYCHAIN_DIR_RE = /(?:^|[-_.])keychains?(?:[-_.]|$)/;

const FORBIDDEN_UPLOAD_ROOT_PREFIXES = [
  '/etc', '/private/etc',
  '/proc', '/sys', '/dev', '/root', '/run', '/var/run',
] as const;
const LEAF_STATE_ROOT_PREFIXES = [
  '/var/lib/leaf', '/private/var/lib/leaf',
  '/var/lib/leaf-dev', '/private/var/lib/leaf-dev',
] as const;
/** Dedicated non-sensitive user/workspace/upload subtrees allowed under `/var/lib/leaf*` (and `v4` / `cutover/current`). */
const ALLOWED_LEAF_UPLOAD_SUBDIRS = new Set([
  'uploads', 'attachments', 'workspaces', 'workspace',
  'work', 'deliver', 'deliverables', 'worktrees',
]);
const LEAF_STATE_INTERNAL_DIRS = new Set([
  'db', 'auth', 'traces', 'backups', 'host-backups', 'deploy', 'state', 'data', 'cutover',
]);
const LEAF_STATE_INTERNAL_FILES = new Set([
  'settings.json', 'policy.json', 'node-identity.json', 'node-capabilities.json', 'leaf-execd-cgroups.json',
]);
const LEAF_STATE_DB_OR_SOCK_RE = /\.(?:db|db-wal|db-shm|db-journal|sqlite|sqlite3|sqlite-wal|sqlite-shm|sock)$/;
const FORBIDDEN_SYSTEM_FILES = new Set([
  '/etc/shadow', '/etc/gshadow', '/etc/sudoers', '/etc/master.passwd',
  '/private/etc/shadow', '/private/etc/gshadow', '/private/etc/sudoers', '/private/etc/master.passwd',
]);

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

export type UploadSecurityErrorCode =
  | 'PATH_DENIED'
  | 'SYMLINK_BLOCKED'
  | 'HARDLINK_BLOCKED'
  | 'NOT_FOUND'
  | 'NOT_REGULAR_FILE'
  | 'FILE_TOO_LARGE';

export class UploadSecurityError extends Error {
  readonly code: UploadSecurityErrorCode;
  readonly sizeBytes?: number;
  readonly maxBytes?: number;

  constructor(
    code: UploadSecurityErrorCode,
    message: string,
    extra?: { sizeBytes?: number; maxBytes?: number; cause?: unknown },
  ) {
    super(message, extra?.cause !== undefined ? { cause: extra.cause } : undefined);
    this.name = 'UploadSecurityError';
    this.code = code;
    this.sizeBytes = extra?.sizeBytes;
    this.maxBytes = extra?.maxBytes;
  }
}

export interface ReadFileSafelyForUploadOptions {
  maxBytes: number;
  allowRoots?: readonly string[];
  workFileRoots?: readonly string[];
  homeDir?: string;
}

export interface SafeUploadFileResult {
  buffer: Buffer;
  realPath: string;
  sizeBytes: number;
}

function classifyLeafStateSubpath(cleanLower: string): {
  relSegments: string[];
  inAllowedSubdir: boolean;
  tailSegments: string[];
} | null {
  for (const root of LEAF_STATE_ROOT_PREFIXES) {
    if (cleanLower === root) {
      return { relSegments: [], inAllowedSubdir: false, tailSegments: [] };
    }
    if (!cleanLower.startsWith(`${root}/`)) continue;
    const rawRel = cleanLower.slice(root.length + 1).split('/').filter(Boolean);
    let rel = rawRel;
    if (rawRel[0] === 'v4') {
      rel = rawRel.slice(1);
    } else if (rawRel[0] === 'cutover' && rawRel[1] === 'current') {
      rel = rawRel.slice(2);
    }
    const inAllowedSubdir = Boolean(rel[0] && ALLOWED_LEAF_UPLOAD_SUBDIRS.has(rel[0]));
    return {
      relSegments: rel,
      inAllowedSubdir,
      tailSegments: inAllowedSubdir ? rel.slice(1) : rel,
    };
  }
  return null;
}

function checkLeafStateSensitivity(cleanLower: string): string | null {
  const leafState = classifyLeafStateSubpath(cleanLower);
  if (!leafState || leafState.inAllowedSubdir) return null;
  if (leafState.relSegments.length === 0) return 'Leaf internal state root';
  const first = leafState.relSegments[0]!;
  const last = leafState.relSegments[leafState.relSegments.length - 1]!;
  if (first.startsWith('.')) return `hidden Leaf state path (${first})`;
  if (LEAF_STATE_INTERNAL_DIRS.has(first)) return `Leaf internal state directory (${first})`;
  if (LEAF_STATE_INTERNAL_FILES.has(last)) return `Leaf internal state file (${last})`;
  if (LEAF_STATE_DB_OR_SOCK_RE.test(last)) return `Leaf internal database or socket (${last})`;
  return null;
}

function isForbiddenNormalizedUploadRoot(rawPath: string): boolean {
  const clean = (path.posix.normalize(rawPath).replace(/\/+$/, '') || '/').toLowerCase();
  if (clean === '/') return true;
  if (FORBIDDEN_UPLOAD_ROOT_PREFIXES.some((prefix) => clean === prefix || clean.startsWith(`${prefix}/`))) {
    return true;
  }
  const leafState = classifyLeafStateSubpath(clean);
  if (leafState) {
    if (!leafState.inAllowedSubdir) return true;
    if (leafState.tailSegments.length > 0) {
      if (checkSegmentsList(leafState.tailSegments) !== null) return true;
      if (findBlockedDotSegment(leafState.tailSegments, true) !== null) return true;
    }
  }
  return false;
}

/** Returns true if a resolved root directory is a forbidden system/state root for outbound uploads. */
export function isForbiddenUploadRootPath(
  resolvedPath: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const trimmed = resolvedPath.trim();
  if (!trimmed) return true;
  if (platform !== 'win32' && trimmed.includes('\\') && isForbiddenNormalizedUploadRoot(trimmed)) {
    return true;
  }
  return isForbiddenNormalizedUploadRoot(normalizePosixSlashes(trimmed));
}

function expandLeadingTilde(
  rawPath: string,
  homeDir: string,
  pathMod: path.PlatformPath = path,
): string {
  if (rawPath === '~') return homeDir;
  if (rawPath.startsWith('~/') || rawPath.startsWith('~\\')) return pathMod.join(homeDir, rawPath.slice(2));
  return rawPath;
}

function normalizePosixSlashes(p: string): string {
  return p.replace(/\\/g, '/');
}

function relativeWithin(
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

function isPathWithinDirectory(
  targetPath: string,
  rootPath: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return relativeWithin(rootPath, targetPath, false, platform) !== null;
}

function hasSecretDataExtensionOrNone(lowerLeaf: string): boolean {
  const dotIdx = lowerLeaf.lastIndexOf('.');
  return dotIdx <= 0 || SECRET_DATA_EXTENSIONS.has(lowerLeaf.slice(dotIdx));
}

function hasLibraryCredentialPath(segs: readonly string[]): boolean {
  for (let i = 0; i < segs.length - 1; i += 1) {
    if (segs[i]!.toLowerCase() === 'library') {
      const next = segs[i + 1]!.toLowerCase();
      if (next === 'cookies' || next === 'keychains') return true;
    }
  }
  return false;
}

function checkSegmentSensitivity(segment: string, isLast: boolean): string | null {
  if (!segment || segment === '.' || segment === '..') return null;
  const lower = segment.toLowerCase();

  if (ALWAYS_SENSITIVE_DIR_SEGMENTS.has(lower)) return `sensitive directory (${lower})`;
  if (!isLast) {
    if (lower === '.env' || lower.startsWith('.env.')) return 'environment secret file';
    if (KEYCHAIN_DIR_RE.test(lower)) return 'keychain directory';
    return null;
  }

  if (lower === '.env' || lower.startsWith('.env.') || lower.endsWith('.env') || lower.includes('.env.')) {
    return 'environment secret file';
  }
  if (ALWAYS_SENSITIVE_BASENAMES.has(lower)) return `sensitive credential file (${lower})`;
  if (
    lower === 'state.db' || lower.startsWith('state.db-') ||
    lower === 'im-state.db' || lower.startsWith('im-state.db-') ||
    lower === 'leaf.db' || lower.startsWith('leaf.db-')
  ) {
    return `internal state database (${lower})`;
  }
  for (const ext of SENSITIVE_KEY_EXTENSIONS) {
    if (lower.endsWith(ext)) return `private key or certificate (${ext})`;
  }
  if (lower.endsWith('.token')) return 'credential token file';
  if (lower.includes('.keychain')) return 'keychain file';
  if (lower.startsWith('handover-') && lower.endsWith('.json')) return 'handover credential file';
  if (hasSecretDataExtensionOrNone(lower)) {
    if (lower.includes('keychain')) return 'keychain data file';
    if (lower.includes('credential')) return 'credential data file';
    if (lower.includes('secret')) return 'secret data file';
    if (lower.includes('token')) return 'credential token file';
  }
  return null;
}

function checkSegmentsList(segs: readonly string[]): string | null {
  if (hasLibraryCredentialPath(segs)) return 'library credential store';
  for (let i = 0; i < segs.length; i += 1) {
    const reason = checkSegmentSensitivity(segs[i]!, i === segs.length - 1);
    if (reason) return reason;
  }
  return null;
}

function findBlockedDotSegment(
  segs: readonly string[],
  allowOperationalIntermediate: boolean,
  minOperationalIndex = 0,
): string | null {
  for (let i = 0; i < segs.length; i += 1) {
    const seg = segs[i]!;
    if (seg === '.' || seg === '..' || !seg.startsWith('.')) continue;
    if (
      i < segs.length - 1 &&
      allowOperationalIntermediate &&
      i >= minOperationalIndex &&
      ALLOWED_OPERATIONAL_DOT_DIRS.has(seg.toLowerCase())
    ) {
      continue;
    }
    return seg;
  }
  return null;
}

function canonicalizeDarwinSystemAlias(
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

function resolveRealAllowedRoots(allowRoots: readonly string[]): Array<{ raws: string[]; real: string }> {
  const out: Array<{ raws: string[]; real: string }> = [];
  const byReal = new Map<string, { raws: string[]; real: string }>();
  for (const root of allowRoots) {
    if (!root || !root.trim()) continue;
    const resolved = path.resolve(root);
    if (isForbiddenUploadRootPath(resolved)) continue;
    try {
      const real = fs.realpathSync(resolved);
      if (isForbiddenUploadRootPath(real)) continue;
      const existing = byReal.get(real);
      if (existing) {
        if (!existing.raws.includes(resolved)) existing.raws.push(resolved);
        continue;
      }
      const entry = { raws: [resolved], real };
      byReal.set(real, entry);
      out.push(entry);
    } catch { /* Non-existent root cannot contain any real file on disk */ }
  }
  return out;
}

interface CheckedUploadTarget {
  homeDir: string;
  resolvedRaw: string;
  realPath: string;
  realRoots: string[] | undefined;
  lstat: fs.Stats;
}

function canonicalizeAmbientAncestorAlias(
  targetPath: string,
  homeDir: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const darwinCanon = canonicalizeDarwinSystemAlias(targetPath, platform);
  if (darwinCanon !== targetPath) return darwinCanon;
  for (const base of [homeDir, os.tmpdir()]) {
    if (!base) continue;
    const absBase = path.resolve(base);
    let realBase: string;
    try {
      realBase = fs.realpathSync(absBase);
    } catch {
      continue;
    }
    if (realBase === absBase) continue;
    const rel = relativeWithin(absBase, targetPath, true, platform);
    if (rel !== null) {
      return rel ? path.join(realBase, ...rel.split('/')) : realBase;
    }
  }
  return targetPath;
}

function resolveAndCheckUploadTarget(
  filePath: string,
  opts: { allowRoots?: readonly string[]; workFileRoots?: readonly string[]; homeDir?: string },
): CheckedUploadTarget {
  const trimmed = filePath.trim();
  if (!trimmed) throw new UploadSecurityError('PATH_DENIED', 'Upload file path is empty');

  const homeDir = path.resolve(opts.homeDir ?? os.homedir());
  const effectiveWorkRoots = opts.allowRoots ?? opts.workFileRoots;

  if (trimmed.startsWith('~')) {
    const tildeCheck = isSensitiveFilePath(trimmed, { homeDir, workFileRoots: effectiveWorkRoots });
    if (tildeCheck.blocked) {
      throw new UploadSecurityError('PATH_DENIED', `Sensitive file upload blocked (${tildeCheck.reason ?? 'policy'}): ${filePath}`);
    }
  }

  const resolvedRaw = path.resolve(expandLeadingTilde(trimmed, homeDir));
  const rawCheck = isSensitiveFilePath(resolvedRaw, { homeDir, workFileRoots: effectiveWorkRoots });
  if (rawCheck.blocked) {
    throw new UploadSecurityError('PATH_DENIED', `Sensitive file upload blocked (${rawCheck.reason ?? 'policy'}): ${filePath}`);
  }

  let rootEntries: Array<{ raws: string[]; real: string }> | undefined;
  let realRoots: string[] | undefined;
  if (opts.allowRoots !== undefined) {
    rootEntries = resolveRealAllowedRoots(opts.allowRoots);
    realRoots = rootEntries.map((r) => r.real);
    if (realRoots.length === 0) {
      throw new UploadSecurityError('PATH_DENIED', `Upload rejected (no allowed upload roots configured): ${filePath}`);
    }
  }

  let lstat: fs.Stats;
  try {
    lstat = fs.lstatSync(resolvedRaw);
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (realRoots) {
      const rawRoots = opts.allowRoots!
        .filter((r) => Boolean(r && r.trim()))
        .map((r) => path.resolve(r))
        .filter((r) => !isForbiddenUploadRootPath(r));
      const resolvedRawCanonicalAlias = canonicalizeAmbientAncestorAlias(resolvedRaw, homeDir);
      if (
        !realRoots.some((r) => isPathWithinDirectory(resolvedRaw, r)) &&
        !realRoots.some((r) => isPathWithinDirectory(resolvedRawCanonicalAlias, r)) &&
        !rawRoots.some((r) => isPathWithinDirectory(resolvedRaw, r))
      ) {
        throw new UploadSecurityError('PATH_DENIED', `Upload path is outside allowed roots: ${filePath}`);
      }
    }
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw new UploadSecurityError('NOT_FOUND', `Upload file not found: ${filePath}`);
    }
    throw new UploadSecurityError('PATH_DENIED', `Unable to inspect upload path: ${filePath}`);
  }

  if (lstat.isSymbolicLink()) {
    throw new UploadSecurityError('SYMLINK_BLOCKED', `SYMLINK_BLOCKED: Refusing to upload symbolic link: ${filePath}`);
  }

  let realPath: string;
  try {
    realPath = fs.realpathSync(resolvedRaw);
  } catch {
    throw new UploadSecurityError('NOT_FOUND', `Upload file not found: ${filePath}`);
  }

  const realCheck = isSensitiveFilePath(realPath, { homeDir, workFileRoots: realRoots ?? opts.workFileRoots });
  if (realCheck.blocked) {
    throw new UploadSecurityError('PATH_DENIED', `Sensitive resolved file upload blocked (${realCheck.reason ?? 'policy'}): ${filePath}`);
  }

  if (rootEntries && realRoots) {
    const matchedEntry = rootEntries.find((entry) => isPathWithinDirectory(realPath, entry.real));
    if (!matchedEntry) {
      throw new UploadSecurityError('PATH_DENIED', `Upload path is outside allowed roots: ${filePath}`);
    }
    // Walk every intermediate path component from the matched allowed root down to the target.
    // Match against `matchedEntry.real`, any explicit raw alias in `matchedEntry.raws`, or a
    // symlinked ambient ancestor (`HOME` / `os.tmpdir()` / macOS `/tmp`,`/var` -> `/private/*`)
    // while still blocking symlinks inside the root.
    let walkBase: string | null = null;
    let walkTarget = resolvedRaw;
    if (isPathWithinDirectory(resolvedRaw, matchedEntry.real)) {
      walkBase = matchedEntry.real;
    } else {
      const matchedRaw = matchedEntry.raws.find((raw) => isPathWithinDirectory(resolvedRaw, raw));
      if (matchedRaw) {
        walkBase = matchedRaw;
      } else {
        const resolvedRawCanonicalAlias = canonicalizeAmbientAncestorAlias(resolvedRaw, homeDir);
        if (
          resolvedRawCanonicalAlias !== resolvedRaw &&
          isPathWithinDirectory(resolvedRawCanonicalAlias, matchedEntry.real)
        ) {
          walkBase = matchedEntry.real;
          walkTarget = resolvedRawCanonicalAlias;
        }
      }
    }
    const relWalk = walkBase ? relativeWithin(walkBase, walkTarget, false) : null;
    if (!walkBase || relWalk === null) {
      throw new UploadSecurityError('SYMLINK_BLOCKED', `SYMLINK_BLOCKED: Upload path traversed outside allowed root via symbolic link: ${filePath}`);
    }
    let cursor = walkBase;
    for (const seg of relWalk.split('/').filter(Boolean)) {
      cursor = path.join(cursor, seg);
      let segStat: fs.Stats;
      try { segStat = fs.lstatSync(cursor); } catch {
        throw new UploadSecurityError('NOT_FOUND', `Upload file not found: ${filePath}`);
      }
      if (segStat.isSymbolicLink()) {
        throw new UploadSecurityError('SYMLINK_BLOCKED', `SYMLINK_BLOCKED: Refusing intermediate symbolic link in upload path: ${filePath}`);
      }
    }
  }

  return { homeDir, resolvedRaw, realPath, realRoots, lstat };
}

/** Validates that a candidate upload path is non-sensitive, within `allowRoots`, not a symlink, regular, and not a hardlink. */
export function validateSafeUploadPath(
  filePath: string,
  opts: { allowRoots?: readonly string[]; workFileRoots?: readonly string[]; homeDir?: string } = {},
): string {
  const { realPath, lstat } = resolveAndCheckUploadTarget(filePath, opts);
  if (!lstat.isFile()) throw new UploadSecurityError('NOT_REGULAR_FILE', `Upload path is not a regular file: ${filePath}`);
  if (lstat.nlink > 1) {
    throw new UploadSecurityError('HARDLINK_BLOCKED', `HARDLINK_BLOCKED: Refusing to upload hardlinked file (nlink=${lstat.nlink}): ${filePath}`);
  }
  return realPath;
}

/**
 * Opens a file for outbound upload/serving. The caller owns the fd on success.
 * Retains TOCTOU, FIFO (`O_NONBLOCK`),
 * symlink (`O_NOFOLLOW` + intermediate component walk), and hardlink (`fstat` + post-`lstat` dev/ino/nlink) hardening.
 */
export function openVerifiedRegularFile(
  filePath: string,
  opts: ReadFileSafelyForUploadOptions,
): { fd: number; realPath: string; stat: fs.Stats } {
  if (!Number.isFinite(opts.maxBytes) || opts.maxBytes < 0) {
    throw new UploadSecurityError('PATH_DENIED', `Invalid maxBytes option: ${String(opts.maxBytes)}`);
  }

  const { homeDir, resolvedRaw, realPath, realRoots } = resolveAndCheckUploadTarget(filePath, opts);
  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);

  let fd: number;
  try {
    fd = fs.openSync(resolvedRaw, openFlags);
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ELOOP' || code === 'EMLINK') {
      throw new UploadSecurityError('SYMLINK_BLOCKED', `SYMLINK_BLOCKED: Refusing to open symbolic link for upload: ${filePath}`);
    }
    if (code === 'ENXIO' || code === 'EISDIR') {
      throw new UploadSecurityError('NOT_REGULAR_FILE', `Upload path is not a regular file: ${filePath}`);
    }
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw new UploadSecurityError('NOT_FOUND', `Upload file not found: ${filePath}`);
    }
    throw new UploadSecurityError('PATH_DENIED', `Failed to open upload file safely (${code ?? 'EIO'}): ${filePath}`, { cause: err });
  }

  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw new UploadSecurityError('NOT_REGULAR_FILE', `Upload path is not a regular file: ${filePath}`);
    if (st.nlink > 1) {
      throw new UploadSecurityError('HARDLINK_BLOCKED', `HARDLINK_BLOCKED: Refusing to upload hardlinked file (nlink=${st.nlink}): ${filePath}`);
    }

    // Post-fstat lstat re-verification closes the hardlink-unlink nlink drop race on Linux & macOS
    let postLstat: fs.Stats;
    try { postLstat = fs.lstatSync(resolvedRaw); } catch {
      throw new UploadSecurityError('PATH_DENIED', `Upload target disappeared while opening: ${filePath}`);
    }
    if (postLstat.isSymbolicLink()) {
      throw new UploadSecurityError('SYMLINK_BLOCKED', `SYMLINK_BLOCKED: Upload target swapped to symbolic link: ${filePath}`);
    }
    if (postLstat.nlink > 1 || st.nlink > 1) {
      throw new UploadSecurityError('HARDLINK_BLOCKED', `HARDLINK_BLOCKED: Refusing to upload hardlinked file (nlink=${Math.max(postLstat.nlink, st.nlink)}): ${filePath}`);
    }
    if (!postLstat.isFile() || postLstat.dev !== st.dev || postLstat.ino !== st.ino || postLstat.nlink !== 1 || st.nlink !== 1) {
      throw new UploadSecurityError('PATH_DENIED', `Upload target inode changed while opening: ${filePath}`);
    }
    if (st.size > opts.maxBytes) {
      throw new UploadSecurityError('FILE_TOO_LARGE', `Upload file exceeds maxBytes (${st.size}B > ${opts.maxBytes}B): ${filePath}`, { sizeBytes: st.size, maxBytes: opts.maxBytes });
    }

    // Kernel fd-path re-verification on Linux (fail-closed on deleted/replaced or diverged target)
    let verifiedRealPath = realPath;
    if (process.platform === 'linux') {
      let fdReal: string | null = null;
      try { fdReal = fs.readlinkSync(`/proc/self/fd/${fd}`); } catch { /* /proc unavailable */ }
      if (fdReal !== null) {
        if (!fdReal || fdReal.endsWith(' (deleted)')) {
          throw new UploadSecurityError('PATH_DENIED', `Upload file was unlinked or replaced while opening: ${filePath}`);
        }
        const fdCheck = isSensitiveFilePath(fdReal, { homeDir, workFileRoots: realRoots ?? opts.workFileRoots });
        if (fdCheck.blocked) {
          throw new UploadSecurityError('PATH_DENIED', `Sensitive file descriptor target blocked (${fdCheck.reason ?? 'policy'}): ${filePath}`);
        }
        if (realRoots && !realRoots.some((root) => isPathWithinDirectory(fdReal, root))) {
          throw new UploadSecurityError('PATH_DENIED', `Opened file descriptor escaped allowed upload roots: ${filePath}`);
        }
        if (fdReal !== realPath) {
          throw new UploadSecurityError('PATH_DENIED', `Opened file descriptor path diverged from resolved target: ${filePath}`);
        }
        verifiedRealPath = fdReal;
      }
    }

    return { fd, realPath: verifiedRealPath, stat: st };
  } catch (err) {
    try { fs.closeSync(fd); } catch { /* Preserve the verification error. */ }
    throw err;
  }
}

export function readFileSafelyForUpload(
  filePath: string,
  opts: ReadFileSafelyForUploadOptions,
): SafeUploadFileResult {
  const { fd, realPath: verifiedRealPath, stat: st } = openVerifiedRegularFile(filePath, opts);
  try {
    // Read directly from the already-opened fd in bounded chunks (protects against post-fstat growth)
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    const chunkSize = Math.min(Math.max(st.size, 4096), 65_536);
    while (true) {
      const toRead = Math.min(chunkSize, opts.maxBytes - totalBytes + 1);
      const buf = Buffer.allocUnsafe(toRead);
      const bytesRead = fs.readSync(fd, buf, 0, toRead, null);
      if (bytesRead === 0) break;
      totalBytes += bytesRead;
      if (totalBytes > opts.maxBytes) {
        throw new UploadSecurityError('FILE_TOO_LARGE', `Upload file grew beyond maxBytes (${totalBytes}B > ${opts.maxBytes}B): ${filePath}`, { sizeBytes: totalBytes, maxBytes: opts.maxBytes });
      }
      chunks.push(bytesRead === toRead ? buf : buf.subarray(0, bytesRead));
    }

    const buffer = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, totalBytes);
    return { buffer, realPath: verifiedRealPath, sizeBytes: totalBytes };
  } finally {
    try { fs.closeSync(fd); } catch { /* Best-effort close */ }
  }
}

/**
 * Async counterpart to `readFileSafelyForUpload` that returns an open verified `FileHandle`
 * with `O_NOFOLLOW`, `O_NONBLOCK`, hardlink/inode TOCTOU checks, and Linux `/proc/self/fd` re-verification.
 */
export async function openFileSafelyAsync(
  filePath: string,
  opts: { allowRoots: readonly string[]; maxBytes: number },
): Promise<{ fh: fsp.FileHandle; st: fs.Stats; realPath: string }> {
  if (!Number.isFinite(opts.maxBytes) || opts.maxBytes < 0) {
    throw new UploadSecurityError('PATH_DENIED', `Invalid maxBytes option: ${String(opts.maxBytes)}`);
  }
  const resolvedRaw = path.resolve(filePath);
  const homeDir = os.homedir();
  const realRoots: string[] = [];
  for (const r of opts.allowRoots) {
    try {
      const rr = await fsp.realpath(path.resolve(r));
      if (!isForbiddenUploadRootPath(rr)) realRoots.push(rr);
    } catch { /* ignore nonexistent root */ }
  }
  if (realRoots.length === 0) {
    throw new UploadSecurityError('PATH_DENIED', `No valid allowRoots for upload: ${filePath}`);
  }
  let realPath: string;
  try {
    realPath = await fsp.realpath(resolvedRaw);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw new UploadSecurityError('NOT_FOUND', `Upload file not found: ${filePath}`);
    }
    throw new UploadSecurityError('PATH_DENIED', `Failed to resolve upload path (${code ?? 'EIO'}): ${filePath}`, { cause: err });
  }
  if (!realRoots.some((root) => relativeWithin(root, realPath, true) !== null)) {
    throw new UploadSecurityError('PATH_DENIED', `Upload target escaped allowed roots: ${filePath}`);
  }
  const policyCheck = isSensitiveFilePath(realPath, { homeDir, workFileRoots: realRoots });
  if (policyCheck.blocked) {
    throw new UploadSecurityError('PATH_DENIED', `Sensitive file blocked (${policyCheck.reason ?? 'policy'}): ${filePath}`);
  }

  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  let fh: fsp.FileHandle;
  try {
    fh = await fsp.open(resolvedRaw, openFlags);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ELOOP' || code === 'EMLINK') {
      throw new UploadSecurityError('SYMLINK_BLOCKED', `SYMLINK_BLOCKED: Refusing to open symbolic link for upload: ${filePath}`);
    }
    if (code === 'ENXIO' || code === 'EISDIR') {
      throw new UploadSecurityError('NOT_REGULAR_FILE', `Upload path is not a regular file: ${filePath}`);
    }
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw new UploadSecurityError('NOT_FOUND', `Upload file not found: ${filePath}`);
    }
    throw new UploadSecurityError('PATH_DENIED', `Failed to open upload file safely (${code ?? 'EIO'}): ${filePath}`, { cause: err });
  }

  try {
    const st = await fh.stat();
    if (!st.isFile()) {
      throw new UploadSecurityError('NOT_REGULAR_FILE', `Upload path is not a regular file: ${filePath}`);
    }
    if (st.nlink > 1) {
      throw new UploadSecurityError('HARDLINK_BLOCKED', `HARDLINK_BLOCKED: Refusing to upload hardlinked file (nlink=${st.nlink}): ${filePath}`);
    }
    let postLstat: fs.Stats;
    try {
      postLstat = await fsp.lstat(resolvedRaw);
    } catch {
      throw new UploadSecurityError('PATH_DENIED', `Upload target disappeared while opening: ${filePath}`);
    }
    if (postLstat.isSymbolicLink()) {
      throw new UploadSecurityError('SYMLINK_BLOCKED', `SYMLINK_BLOCKED: Upload target swapped to symbolic link: ${filePath}`);
    }
    if (postLstat.nlink > 1 || st.nlink > 1) {
      throw new UploadSecurityError('HARDLINK_BLOCKED', `HARDLINK_BLOCKED: Refusing to upload hardlinked file (nlink=${Math.max(postLstat.nlink, st.nlink)}): ${filePath}`);
    }
    if (!postLstat.isFile() || postLstat.dev !== st.dev || postLstat.ino !== st.ino || postLstat.nlink !== 1 || st.nlink !== 1) {
      throw new UploadSecurityError('PATH_DENIED', `Upload target inode changed while opening: ${filePath}`);
    }
    if (st.size > opts.maxBytes) {
      throw new UploadSecurityError('FILE_TOO_LARGE', `Upload file exceeds maxBytes (${st.size}B > ${opts.maxBytes}B): ${filePath}`, { sizeBytes: st.size, maxBytes: opts.maxBytes });
    }

    let verifiedRealPath = realPath;
    if (process.platform === 'linux') {
      let fdReal: string | null = null;
      try { fdReal = await fsp.readlink(`/proc/self/fd/${fh.fd}`); } catch { /* /proc unavailable */ }
      if (fdReal !== null) {
        if (!fdReal || fdReal.endsWith(' (deleted)')) {
          throw new UploadSecurityError('PATH_DENIED', `Upload file was unlinked or replaced while opening: ${filePath}`);
        }
        const fdCheck = isSensitiveFilePath(fdReal, { homeDir, workFileRoots: realRoots });
        if (fdCheck.blocked) {
          throw new UploadSecurityError('PATH_DENIED', `Sensitive file descriptor target blocked (${fdCheck.reason ?? 'policy'}): ${filePath}`);
        }
        if (!realRoots.some((root) => relativeWithin(root, fdReal, true) !== null)) {
          throw new UploadSecurityError('PATH_DENIED', `Opened file descriptor escaped allowed upload roots: ${filePath}`);
        }
        if (fdReal !== realPath) {
          throw new UploadSecurityError('PATH_DENIED', `Opened file descriptor path diverged from resolved target: ${filePath}`);
        }
        verifiedRealPath = fdReal;
      }
    }
    return { fh, st, realPath: verifiedRealPath };
  } catch (err) {
    await fh.close().catch(() => {});
    throw err;
  }
}

export async function readFileSafelyAsync(
  filePath: string,
  opts: { allowRoots: readonly string[]; maxBytes: number },
): Promise<SafeUploadFileResult> {
  const { fh, st, realPath } = await openFileSafelyAsync(filePath, opts);
  try {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    const chunkSize = Math.min(Math.max(st.size, 4096), 256 * 1024);
    while (true) {
      const toRead = Math.min(chunkSize, opts.maxBytes - totalBytes + 1);
      const buf = Buffer.allocUnsafe(toRead);
      const { bytesRead } = await fh.read(buf, 0, toRead, null);
      if (bytesRead === 0) break;
      totalBytes += bytesRead;
      if (totalBytes > opts.maxBytes) {
        throw new UploadSecurityError('FILE_TOO_LARGE', `Upload file grew beyond maxBytes (${totalBytes}B > ${opts.maxBytes}B): ${filePath}`, { sizeBytes: totalBytes, maxBytes: opts.maxBytes });
      }
      chunks.push(bytesRead === toRead ? buf : buf.subarray(0, bytesRead));
    }

    const buffer = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, totalBytes);
    return { buffer, realPath, sizeBytes: totalBytes };
  } finally {
    await fh.close().catch(() => {});
  }
}

export async function hashOpenFileAsync(
  fh: fsp.FileHandle,
  size: number,
  maxBytes: number,
  filePath: string,
): Promise<{ sha256: string; sizeBytes: number }> {
  const hash = createHash('sha256');
  let totalBytes = 0;
  const chunkSize = Math.min(Math.max(size, 4096), 256 * 1024);
  const buf = Buffer.allocUnsafe(chunkSize);
  while (true) {
    const toRead = Math.min(chunkSize, maxBytes - totalBytes + 1);
    const { bytesRead } = await fh.read(buf, 0, toRead, null);
    if (bytesRead === 0) break;
    totalBytes += bytesRead;
    if (totalBytes > maxBytes) {
      throw new UploadSecurityError('FILE_TOO_LARGE', `Upload file grew beyond maxBytes (${totalBytes}B > ${maxBytes}B): ${filePath}`, { sizeBytes: totalBytes, maxBytes });
    }
    hash.update(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead));
  }
  return { sha256: hash.digest('hex'), sizeBytes: totalBytes };
}

export async function hashFileSafelyAsync(
  filePath: string,
  opts: { allowRoots: readonly string[]; maxBytes: number },
): Promise<{ sha256: string; realPath: string; sizeBytes: number }> {
  const { fh, st, realPath } = await openFileSafelyAsync(filePath, opts);
  try {
    const { sha256, sizeBytes } = await hashOpenFileAsync(fh, st.size, opts.maxBytes, filePath);
    return { sha256, realPath, sizeBytes };
  } finally {
    await fh.close().catch(() => {});
  }
}

/** Converts a glob pattern (supporting `**` globstar, `*`, and `?`) into a RegExp. */
export function globPatternToRegex(pattern: string, opts?: { caseInsensitive?: boolean }): RegExp {
  let out = '^';
  let i = 0;
  const n = pattern.length;
  while (i < n) {
    const ch = pattern[i]!;
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        while (i < n && pattern[i] === '*') i += 1;
        if (pattern[i] === '/') { out += '(?:.*/)?'; i += 1; } else { out += '.*'; }
      } else {
        out += '[^/]*';
        i += 1;
      }
      continue;
    }
    if (ch === '?') { out += '[^/]'; i += 1; continue; }
    out += /[.+^${}()|\\[\]]/.test(ch) ? `\\${ch}` : ch;
    i += 1;
  }
  return new RegExp(`${out}$`, opts?.caseInsensitive ? 'i' : '');
}

function isTruthyBoundaryFlag(raw: string | undefined): boolean {
  const norm = raw?.trim().toLowerCase();
  return norm === '1' || norm === 'true';
}

/**
 * Returns `true` ONLY when an outer hardened container boundary (e.g. Route C rootless
 * Docker/Podman with non-root UID, `read_only: true`, `cap_drop: [ALL]`, `no-new-privileges`)
 * is explicitly declared via `LEAF_CONTAINER_ISOLATED=1|true`.
 *
 * Bare-host deployments leave this unset/false and MUST remain fail-closed when `LEAF_EXECD_SOCK`
 * is missing.
 */
export function isContainerIsolatedBoundary(env: NodeJS.ProcessEnv = process.env): boolean {
  return isTruthyBoundaryFlag(env.LEAF_CONTAINER_ISOLATED);
}

/**
 * Returns `true` when the environment explicitly requests strict OS-level sandboxing
 * (`LEAF_SANDBOX_MODE=strict`, `LEAF_STRICT_SANDBOX=1|true`, or `LEAF_SERVER_STRICT_ISOLATION=1|true`),
 * which MUST fail closed without `LEAF_EXECD_SOCK` even inside a container boundary.
 */
export function isExplicitStrictSandboxRequested(env: NodeJS.ProcessEnv = process.env): boolean {
  return (
    env.LEAF_SANDBOX_MODE?.trim().toLowerCase() === 'strict' ||
    isTruthyBoundaryFlag(env.LEAF_STRICT_SANDBOX) ||
    isTruthyBoundaryFlag(env.LEAF_SERVER_STRICT_ISOLATION)
  );
}

/**
 * Single authoritative decision for whether `delegate:*` turns (and kernel `CommandRunner`)
 * MUST fail closed when no `ExecdClient` / `LEAF_EXECD_SOCK` is configured.
 *
 * Security invariants:
 * - Explicit `strict` mode or `LEAF_STRICT_SANDBOX` / `LEAF_SERVER_STRICT_ISOLATION`:
 *   ALWAYS fail closed (`true`), even inside a container or when `sandboxMode` is `'local'`.
 * - `local` mode (without explicit strict flags): direct local execution allowed (`false`).
 * - `lightweight` mode inside an explicit hardened container boundary (`LEAF_CONTAINER_ISOLATED=1|true`):
 *   outer container boundary replaces nested `bwrap`/`leaf-execd` (`false`), while direct delegate
 *   turns still enforce `RunnerCtxProxy` scoped kernel access, secret-stripped env hygiene, and
 *   isolated worker homes/TMPDIR.
 * - Bare-host `lightweight` (or unknown) mode without `LEAF_EXECD_SOCK`: ALWAYS fail closed (`true`).
 */
export function shouldRequireSandboxedDelegate(opts: {
  sandboxMode: string;
  env?: NodeJS.ProcessEnv;
}): boolean {
  const env = opts.env ?? process.env;
  const mode = opts.sandboxMode.trim().toLowerCase();
  if (mode === 'strict' || isExplicitStrictSandboxRequested(env)) return true;
  if (mode === 'local') return false;
  if (mode === 'lightweight' && isContainerIsolatedBoundary(env)) return false;
  return true;
}

// Host variables are diagnostic hints only. CLI children may use local sessions
// or explicit per-runtime grants, never credentials inherited from the daemon
// in server, managed, strict-sandbox, or seeded-pool modes.
export const CLAUDE_PARENT_SESSION_MARKER_KEYS: ReadonlySet<string> = new Set([
  'CLAUDECODE',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_PARENT_SESSION_ID',
  'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_SESSION_ATTENDED',
  'CLAUDE_CODE_CHROME_MCP_ORG_DENIED',
  'CLAUDE_CODE_EVAL_INTERVIEW_SESSION',
  'CLAUDE_CODE_BRIDGE_SESSION_ID',
  'CLAUDE_CODE_HOST_WORKTREE',
  'CLAUDE_CODE_HOST_WORKTREE_FENCE',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_SSE_PORT',
  'CLAUDE_CODE_MESSAGING_SOCKET',
  'CLAUDE_CODE_MESSAGING_TOKEN',
]);

// Provider endpoint, model-mapping, Windows Git Bash, and cloud-IAM settings
// explicitly permitted when a local/desktop user runs a host CLI directly.
// Never includes Leaf control-plane tokens, VCS tokens (GITHUB_TOKEN/GH_TOKEN),
// or arbitrary host secrets.
export const LOCAL_CLI_PROVIDER_CONFIG_ENV_KEYS: ReadonlySet<string> = new Set([
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_API_URL',
  'ANTHROPIC_MODEL',
  'ANTHROPIC_SMALL_FAST_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  'ANTHROPIC_BEDROCK_BASE_URL',
  'ANTHROPIC_VERTEX_BASE_URL',
  'ANTHROPIC_VERTEX_PROJECT_ID',
  'ANTHROPIC_VERTEX_REGION',
  'ANTHROPIC_VERTEX_LOCATION',
  'ANTHROPIC_FOUNDRY_RESOURCE',
  'ANTHROPIC_FOUNDRY_BASE_URL',
  'ANTHROPIC_FOUNDRY_API_KEY',
  'OPENAI_BASE_URL',
  'OPENAI_API_BASE',
  'OPENAI_ORG_ID',
  'GEMINI_BASE_URL',
  'KIMI_CODE_BASE_URL',
  'KIMI_CODE_OAUTH_HOST',
  'KIMI_OAUTH_HOST',
  'OPENCODE_BASE_URL',
  'OPENROUTER_BASE_URL',
  'AZURE_OPENAI_ENDPOINT',
  'AZURE_OPENAI_API_KEY',
  'AZURE_FOUNDRY_RESOURCE',
  'AZURE_CLIENT_ID',
  'AZURE_CLIENT_SECRET',
  'AZURE_TENANT_ID',
  'AZURE_SUBSCRIPTION_ID',
  'AZURE_RESOURCE_GROUP',
  'AWS_REGION',
  'AWS_DEFAULT_REGION',
  'AWS_PROFILE',
  'AWS_CONFIG_FILE',
  'AWS_SHARED_CREDENTIALS_FILE',
  'AWS_SDK_LOAD_CONFIG',
  'AWS_ROLE_ARN',
  'AWS_ROLE_SESSION_NAME',
  'AWS_WEB_IDENTITY_TOKEN_FILE',
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'AWS_BEARER_TOKEN_BEDROCK',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'GOOGLE_CLOUD_PROJECT',
  'GOOGLE_CLOUD_REGION',
  'GOOGLE_CLOUD_LOCATION',
  'GOOGLE_CLOUD_QUOTA_PROJECT',
  'CLOUD_ML_REGION',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
  'CLAUDE_CODE_SUBAGENT_MODEL',
  'CLAUDE_CODE_GIT_BASH_PATH',
  'CLAUDE_CODE_MAX_OUTPUT_TOKENS',
  'CLAUDE_CODE_MAX_THINKING_TOKENS',
  'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC',
  'CLAUDE_CODE_DISABLE_TELEMETRY',
]);

export const CLOUD_HOST_CREDENTIAL_ENV_KEYS: ReadonlySet<string> = new Set([
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'AWS_BEARER_TOKEN_BEDROCK',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'AZURE_CLIENT_SECRET',
  'AZURE_OPENAI_API_KEY',
  'ANTHROPIC_FOUNDRY_API_KEY',
]);

export const CLI_AUTH_ENV_VARS = {
  claude: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN'],
  codex: ['CODEX_API_KEY', 'OPENAI_API_KEY'],
  agy: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
  opencode: ['OPENCODE_API_KEY', 'OPENROUTER_API_KEY', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY'],
  devin: ['WINDSURF_API_KEY', 'DEVIN_API_KEY'],
  kimi: ['KIMI_MODEL_API_KEY', 'KIMI_API_KEY'],
  pi: [
    'ANTHROPIC_API_KEY',
    'ANTHROPIC_AUTH_TOKEN',
    'ANTHROPIC_OAUTH_TOKEN',
    'OPENAI_API_KEY',
    'GEMINI_API_KEY',
    'OPENROUTER_API_KEY',
    'DEEPSEEK_API_KEY',
    'KIMI_API_KEY',
    'COPILOT_GITHUB_TOKEN',
  ],
} as const;

const EXTRA_AMBIENT_PROVIDER_API_KEYS: readonly string[] = [
  'GOOGLE_GENERATIVE_AI_API_KEY',
  'MOONSHOT_API_KEY',
  'ZHIPU_API_KEY',
  'ZHIPUAI_API_KEY',
  'DASHSCOPE_API_KEY',
  'MINIMAX_API_KEY',
  'XAI_API_KEY',
  'MISTRAL_API_KEY',
  'GROQ_API_KEY',
  'TOGETHER_API_KEY',
  'FIREWORKS_API_KEY',
  'COHERE_API_KEY',
  'PERPLEXITY_API_KEY',
  'SILICONFLOW_API_KEY',
  'VOLCENGINE_API_KEY',
  'ARK_API_KEY',
  'BAIDU_API_KEY',
  'QIANFAN_API_KEY',
  'HUNYUAN_API_KEY',
  'CEREBRAS_API_KEY',
  'SAMBANOVA_API_KEY',
  'NOVITA_API_KEY',
  'HUGGINGFACE_API_KEY',
  'HF_TOKEN',
  'HF_INFERENCE_API_KEY',
  'OLLAMA_API_KEY',
  'LMSTUDIO_API_KEY',
  'VLLM_API_KEY',
  'CUSTOM_LLM_API_KEY',
  'CUSTOM_PROVIDER_API_KEY',
  'LLM_API_KEY',
  'PROVIDER_API_KEY',
];

export const AMBIENT_PROVIDER_API_KEYS: ReadonlySet<string> = new Set([
  ...Object.values(CLI_AUTH_ENV_VARS).flat(),
  ...EXTRA_AMBIENT_PROVIDER_API_KEYS,
]);

export function isLocalCliProviderEnvKey(key: string): boolean {
  const upper = key.trim().toUpperCase();
  if (!upper) return false;
  return AMBIENT_PROVIDER_API_KEYS.has(upper) || LOCAL_CLI_PROVIDER_CONFIG_ENV_KEYS.has(upper);
}

function readCaseInsensitiveEnv(env: NodeJS.ProcessEnv, targetUpper: string): string | undefined {
  if (typeof env[targetUpper] === 'string') return env[targetUpper];
  for (const [k, v] of Object.entries(env)) {
    if (typeof v === 'string' && k.toUpperCase() === targetUpper) return v;
  }
  return undefined;
}

/**
 * Returns `true` only when the current process runs in an unsandboxed,
 * non-managed, non-isolated local/desktop mode where third-party CLIs may
 * inherit the user's own shell provider API keys and cloud routing variables.
 */
export function allowsLocalAmbientCliEnv(
  env: NodeJS.ProcessEnv = process.env,
  opts: {
    readonly sandboxed?: boolean;
    readonly isolated?: boolean;
  } = {},
): boolean {
  if (opts.sandboxed === true || opts.isolated === true) return false;
  const managedRaw = readCaseInsensitiveEnv(env, 'LEAF_MANAGED_RUNTIME')?.trim().toLowerCase();
  if (managedRaw === '1' || managedRaw === 'true') return false;
  if (isExplicitStrictSandboxRequested(env)) return false;
  const mode = readCaseInsensitiveEnv(env, 'LEAF_MODE')?.trim().toLowerCase() || 'local';
  return mode === 'local' || mode === 'desktop';
}

const CLI_POOL_ENV_PREFIXES: Readonly<Record<string, readonly string[]>> = {
  agy: ['AGY', 'ANTIGRAVITY'],
  antigravity: ['AGY', 'ANTIGRAVITY'],
  claude: ['CLAUDE', 'CLAUDE_CODE'],
  'claude-code': ['CLAUDE', 'CLAUDE_CODE'],
  codex: ['CODEX'],
  devin: ['DEVIN'],
  opencode: ['OPENCODE'],
  kimi: ['KIMI'],
  pi: ['PI'],
};

/**
 * Best-effort check for whether a CLI family is configured with isolated
 * pool/seed home env vars (which must never inherit host ambient API keys).
 */
export function hasConfiguredCliPoolEnv(
  cli: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (readCaseInsensitiveEnv(env, 'LEAF_SLOT_POOLS_FILE')?.trim()) return true;
  const raw = typeof cli === 'string' ? cli.trim().toLowerCase() : '';
  if (!raw) return false;
  const base = raw
    .replace(/^(?:delegate:|pool:|oar-|cli-)/, '')
    .split('/')[0]
    ?.replace(/-(?:cli|exec|exec-oneshot|stream-json|acp|oar|rpc|app-server|persistent)$/, '') ?? '';
  if (base === 'devin' && readCaseInsensitiveEnv(env, 'LEAF_DEVIN_HOME')?.trim()) return true;
  const prefixes = CLI_POOL_ENV_PREFIXES[base];
  if (!prefixes) return false;
  for (const prefix of prefixes) {
    if (
      readCaseInsensitiveEnv(env, `LEAF_DELEGATE_${prefix}_ACCOUNTS_JSON`)?.trim() ||
      readCaseInsensitiveEnv(env, `LEAF_DELEGATE_${prefix}_SEED_HOME`)?.trim()
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Resolves the effective environment for classifying a CLI turn's billing mode:
 * preserves host ambient provider API keys only when the turn runs in local/desktop
 * mode without managed runtime, strict sandbox, or isolated/pooled credentials.
 */
export function resolveCliBillingEnv(
  env: NodeJS.ProcessEnv,
  opts: {
    readonly cli?: string | null;
    readonly preserveAmbientProviderKeys?: boolean;
    readonly sandboxed?: boolean;
    readonly isolated?: boolean;
  } = {},
): NodeJS.ProcessEnv {
  const isolated = opts.isolated === true || Boolean(opts.cli && hasConfiguredCliPoolEnv(opts.cli, env));
  const preserve =
    opts.preserveAmbientProviderKeys !== undefined
      ? opts.preserveAmbientProviderKeys && allowsLocalAmbientCliEnv(env, { sandboxed: opts.sandboxed, isolated })
      : allowsLocalAmbientCliEnv(env, { sandboxed: opts.sandboxed, isolated });
  return preserve ? env : stripAmbientProviderApiKeys(env);
}

const AMBIENT_CUSTOM_PROVIDER_API_KEY_RE = /^[A-Z][A-Z0-9_]*_(?:LLM|PROVIDER)_API_KEY$/i;

// Mirror CLI child credential inheritance when classifying a turn before launch
// and when accounting for it afterwards. Keep the host environment intact for HTTP APIs.
export function stripAmbientProviderApiKeys(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const stripped: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) {
    const upper = k.toUpperCase();
    if (v !== undefined && !AMBIENT_PROVIDER_API_KEYS.has(upper) && !AMBIENT_CUSTOM_PROVIDER_API_KEY_RE.test(upper)) {
      stripped[k] = v;
    }
  }
  return stripped;
}

const LOCAL_COMMAND_SENSITIVE_ENV_EXACT: ReadonlySet<string> = new Set([
  'LEAF_KERNEL_SOCK',
  'LEAF_KERNEL_AUTH_TOKEN',
  'LEAF_CTX_KERNEL_SOCK',
  'LEAF_CONTAINER_ISOLATED',
  'LEAF_ADMIN_TOKEN',
  'LEAF_GATEWAY_TOKEN',
  'LEAF_EXECD_AUTH_TOKEN',
  'LEAF_EXECD_AUTH_TOKEN_FILE',
  'LEAF_AUTH_PASSPHRASE',
  'LEAF_AUTH_TOKEN',
  'LEAF_EDITOR_TOKEN',
  'LEAF_SESSION_SECRET',
  'LEAF_ROOT_TOKEN',
  'LEAF_ROOT_TOKEN_SECRET',
  'LEAF_ROOT_ALLOWED_ACTORS',
  'LEAF_VAULT_HMAC_SECRET',
  'LEAF_VAULT_HMAC_SECRET_FILE',
  'LEAF_FEISHU_APP_SECRET',
  'LEAF_FEISHU_APP_ID',
  'LEAF_FEISHU_ENCRYPT_KEY',
  'LEAF_FEISHU_VERIFICATION_TOKEN',
  'LEAF_FEISHU_ALERT_WEBHOOK_URL',
  'FEISHU_APP_SECRET',
  'LARKSUITE_CLI_APP_SECRET',
  'LARKSUITE_CLI_APP_ID',
  'LEAF_OPENAI_KEYS',
  'LEAF_ANTHROPIC_KEYS',
  'LEAF_GEMINI_KEYS',
  'LEAF_CUSTOM_KEYS',
  'LEAF_PROVIDER_KEYS_FILE',
  'LEAF_SLOT_POOLS_FILE',
  'LEAF_RUNTIME_SHIFT_SCHEDULE_FILE',
  'LEAF_RUNTIME_SHIFT_SCHEDULE_JSON',
  'LEAF_RUNTIME_POLICY_MODULE',
  'LEAF_CUSTOM_GATEWAY_API_KEY',
  'LEAF_DAEMON_TOKEN',
  'LEAF_INTERNAL_TOKEN',
  ...AMBIENT_PROVIDER_API_KEYS,
  'DEEPSEEK_API_KEY',
  'KIMI_API_KEY',
  'MOONSHOT_API_KEY',
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'AZURE_CLIENT_SECRET',
  'CLOUDFLARE_API_TOKEN',
  'GITHUB_TOKEN',
  'GH_TOKEN',
  'GITLAB_TOKEN',
  'FORGEJO_TOKEN',
  'NPM_TOKEN',
  'DATABASE_URL',
  'REDIS_URL',
  'POSTGRES_URL',
  'POSTGRESQL_URL',
  'MYSQL_URL',
  'MONGODB_URI',
  'MONGODB_URL',
  ...CLAUDE_PARENT_SESSION_MARKER_KEYS,
]);

const LOCAL_COMMAND_SENSITIVE_ENV_PREFIXES: readonly string[] = [
  'LEAF_FEISHU_',
  'LARKSUITE_',
  'LEAF_AUTH_',
  'LEAF_EDITOR_',
  'LEAF_EXECD_AUTH_',
  'LEAF_DAEMON_',
  'LEAF_INTERNAL_',
];

const LOCAL_COMMAND_SENSITIVE_ENV_RE =
  /(?:^|_)(?:API_KEY|KEYS?|SECRETS?|TOKENS?|PASSWORDS?|PASSPHRASES?|CREDENTIALS?|PRIVATE_KEY|WEBHOOK_URL)(?:_|$)/i;
const LOCAL_COMMAND_DELEGATE_SENSITIVE_ENV_RE =
  /^LEAF_DELEGATE_[A-Z0-9_]+_(?:ACCOUNTS_JSON|UPSTREAM_PROXY_URL|SEED_HOME)$/i;

/**
 * Returns `true` when an environment variable carries control-plane credentials,
 * provider API keys, direct kernel socket access, trust-boundary flags, or nested
 * agent markers that MUST NEVER leak into local command subprocesses (`ctx spawn --cmd`).
 */
export function isSensitiveLocalCommandEnvKey(key: string): boolean {
  const upper = key.trim().toUpperCase();
  if (!upper) return false;
  if (LOCAL_COMMAND_SENSITIVE_ENV_EXACT.has(upper)) return true;
  if (LOCAL_COMMAND_SENSITIVE_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix))) return true;
  if (LOCAL_COMMAND_SENSITIVE_ENV_RE.test(upper)) return true;
  if (LOCAL_COMMAND_DELEGATE_SENSITIVE_ENV_RE.test(upper)) return true;
  return false;
}

/**
 * Scrubs control-plane secrets, ambient provider API keys, raw `LEAF_KERNEL_SOCK`,
 * `LEAF_CONTAINER_ISOLATED`, and nested agent markers before spawning a local
 * command subprocess from `CommandRunner` (`createLocalCommandExecutor`).
 */
export function sanitizeLocalCommandEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) continue;
    if (isSensitiveLocalCommandEnvKey(k)) continue;
    out[k] = v;
  }
  return out;
}

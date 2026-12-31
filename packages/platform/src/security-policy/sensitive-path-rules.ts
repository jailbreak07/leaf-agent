// Canonical sensitive read/write deny patterns, segment classification rules,
// Leaf internal state-root checks, and glob-to-regex compilation.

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
  '~/.kimi-code/config.toml', '~/.kimi-code/config.toml*', '~/.kimi-code/oauth', '~/.kimi-code/sessions',
  '~/.kimi/config.toml', '~/.kimi/config.toml*', '~/.kimi/oauth', '~/.kimi/sessions',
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

export const SENSITIVE_HOME_CONFIG_DIRS = new Set([
  '.git', '.ssh', '.gnupg', '.aws', '.kube', '.docker', '.config',
]);

const ALLOWED_OPERATIONAL_DOT_DIRS = new Set(['.worktrees', '.github']);

const ALWAYS_SENSITIVE_BASENAMES = new Set([
  '.netrc', '.npmrc', '.pypirc', '.git-credentials', '.pgpass', '.my.cnf', '.htpasswd',
  'auth.json', 'provider-keys.json', 'login.keychain-db', 'cookies.sqlite', 'cookies.json',
  'id_rsa', 'id_ed25519', 'id_ecdsa', 'id_dsa',
]);

const SENSITIVE_KEY_EXTENSIONS = ['.pem', '.key', '.p12', '.pfx', '.kdbx'] as const;
export const OTHER_USER_TILDE_RE = /^~[^/\\]+(?:[/\\]|$)/;
const KEYCHAIN_DIR_RE = /(?:^|[-_.])keychains?(?:[-_.]|$)/;
const DOT_ENV_PREFIX_RE = /^\.env(?:\.|$)/;
const DOT_ENV_LEAF_RE = /\.env(?:\.|$)/;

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

export const FORBIDDEN_SYSTEM_FILES = new Set([
  '/etc/shadow', '/etc/gshadow', '/etc/sudoers', '/etc/master.passwd',
  '/private/etc/shadow', '/private/etc/gshadow', '/private/etc/sudoers', '/private/etc/master.passwd',
]);

export function normalizePosixSlashes(p: string): string {
  return p.replace(/\\/g, '/');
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

export function checkLeafStateSensitivity(cleanLower: string): string | null {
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
    if (DOT_ENV_PREFIX_RE.test(lower)) return 'environment secret file';
    if (KEYCHAIN_DIR_RE.test(lower)) return 'keychain directory';
    return null;
  }

  if (DOT_ENV_LEAF_RE.test(lower)) {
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

export function checkSegmentsList(segs: readonly string[]): string | null {
  if (hasLibraryCredentialPath(segs)) return 'library credential store';
  for (let i = 0; i < segs.length; i += 1) {
    const reason = checkSegmentSensitivity(segs[i]!, i === segs.length - 1);
    if (reason) return reason;
  }
  return null;
}

export function findBlockedDotSegment(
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

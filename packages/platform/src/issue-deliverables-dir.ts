// Strict validation & zero-TOCTOU shared-group provisioning for issue-scoped persistent
// deliverables directories (`<persistentWorkDir>/deliverables/<Ixxxx>`) and writable mount paths (`rwBinds`).
// Single source of truth shared across @leaf/platform, @leaf/execd (bwrap, Seatbelt, file-tools), and @leaf/runner.
// Guarantees:
// - Strictly separates exact-only forbidden roots (`/`, `/tmp`, `/var`, `/home`, `/Users`, `/srv`, host `$HOME`)
//   from prefix-forbidden system & Leaf internal state trees (`/etc/...`, `/usr/...`, `/var/lib/leaf/...`, etc.).
// - Rejects `..` traversal segments, NUL bytes, sensitive paths, and symlinks on EVERY path component
//   (not just the leaf), closing intermediate symlink escapes across `bwrap`, Seatbelt, and `file-tools`.
// - Applies setgid + `g+rwx` (`0o2070`, fallback `0o0070`) and inherits parent gid via `O_NOFOLLOW` fd
//   with Linux `/proc/self/fd` canonical-path verification so dual-user deployments never suffer TOCTOU or EACCES.

import { createHash, randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fsyncDirBestEffort, readRegularFileStrictSync, writeAtomicPrivateFileSync } from './fs-atomic-private.ts';
import { isWindowsPathLike, stripWindowsLongPathPrefix } from './paths.ts';
import { isSensitiveFilePath } from './security-policy.ts';

export const ISSUE_DELIVERABLES_ID_RE = /^I\d+$/;

/**
 * Exact-only forbidden root directories: cannot be mounted RW or used directly as a
 * deliverables baseDir, while legitimate workspaces/temp dirs underneath them
 * (e.g. `/tmp/example-workspace/...`, `/home/alice/...`, `/Users/alice/...`, `/tmp/...`, `/var/folders/...`) ARE permitted.
 */
const EXACT_FORBIDDEN_WRITABLE_ROOTS_LOWER = new Set<string>([
  '/',
  '/tmp',
  '/private',
  '/private/tmp',
  '/var',
  '/private/var',
  '/var/folders',
  '/private/var/folders',
  '/home',
  '/users',
  '/srv',
  '/opt',
]);

/**
 * Prefix-forbidden system and Leaf internal state trees: neither the directory itself NOR
 * any descendant may be mounted RW via `rwBinds` or used as a deliverables baseDir.
 */
const PREFIX_FORBIDDEN_WRITABLE_ROOTS_LOWER: readonly string[] = [
  '/bin',
  '/sbin',
  '/usr',
  '/lib',
  '/lib64',
  '/boot',
  '/etc',
  '/private/etc',
  '/dev',
  '/proc',
  '/sys',
  '/root',
  '/run',
  '/var/run',
  '/private/var/run',
  '/var/lib/leaf',
  '/var/lib/leaf-dev',
  '/system',
  '/library',
];

export interface ParsedIssueDeliverablesDir {
  readonly baseDir: string;
  readonly deliverablesDir: string;
  readonly issueDir: string;
  readonly issueId: string;
}

/** Returns true if `rawPath` contains any `..` traversal path segment. */
export function hasPathTraversalSegment(rawPath: string): boolean {
  return rawPath.split(/[\\/]/).some((seg) => seg === '..');
}

function sameCanonicalPlatformPath(a: string, b: string, platform: NodeJS.Platform = process.platform): boolean {
  const cleanA = stripWindowsLongPathPrefix(a);
  const cleanB = stripWindowsLongPathPrefix(b);
  if (platform === 'win32') {
    return cleanA.replace(/\\/g, '/').toLowerCase() === cleanB.replace(/\\/g, '/').toLowerCase();
  }
  if (platform === 'darwin') {
    return cleanA.toLowerCase() === cleanB.toLowerCase();
  }
  return cleanA === cleanB;
}

function readHomeFromEnv(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): string {
  const readKey = (key: string): string | undefined => {
    if (Object.hasOwn(env, key) && typeof env[key] === 'string' && env[key]!.trim()) return env[key]!.trim();
    if (platform !== 'win32') return undefined;
    const lower = key.toLowerCase();
    for (const k of Object.keys(env)) {
      if (k.toLowerCase() === lower && typeof env[k] === 'string' && env[k]!.trim()) return env[k]!.trim();
    }
    return undefined;
  };
  if (platform === 'win32') {
    return readKey('USERPROFILE') || readKey('HOME') || os.homedir();
  }
  return readKey('HOME') || readKey('USERPROFILE') || os.homedir();
}

const WINDOWS_FORBIDDEN_EXACT_DIRS = new Set(['users']);
const WINDOWS_FORBIDDEN_PREFIX_DIRS = new Set(['windows', 'program files', 'program files (x86)', 'programdata']);

function isWindowsSystemMountPath(normalized: string): boolean {
  const stripped = stripWindowsLongPathPrefix(normalized).replace(/\\/g, '/').replace(/\/+$/, '');
  const driveMatch = /^[a-z]:\/(.+)$/i.exec(stripped);
  if (!driveMatch) return false;
  const rel = driveMatch[1]!.toLowerCase();
  if (WINDOWS_FORBIDDEN_EXACT_DIRS.has(rel)) return true;
  const firstSeg = rel.split('/', 1)[0] ?? '';
  return WINDOWS_FORBIDDEN_PREFIX_DIRS.has(firstSeg);
}

function toLowerPosixClean(p: string): string {
  return (stripWindowsLongPathPrefix(p).replace(/\\/g, '/').replace(/\/+$/, '') || '/').toLowerCase();
}

function normalizeHostDarwinAlias(absPath: string): string {
  if (process.platform !== 'darwin') return absPath;
  if (absPath === '/tmp' || absPath.startsWith('/tmp/')) return `/private${absPath}`;
  if (absPath === '/var' || absPath.startsWith('/var/')) return `/private${absPath}`;
  return absPath;
}

function resolveDefaultHostHome(override?: string): string | undefined {
  if (override !== undefined) return override;
  try {
    return os.homedir();
  } catch {
    return undefined;
  }
}

/**
 * Single source of truth for forbidden writable mount targets (`rwBinds`) and deliverables base dirs.
 * Rejects exact protected roots (`/`, `/tmp`, `/var`, `/home`, `/Users`, `/srv`, host `$HOME`),
 * prefix-contained system/Leaf-state trees (`/etc/...`, `/usr/...`, `/var/lib/leaf/...`, `/System/...`, etc.),
 * traversal segments, NUL bytes, and sensitive paths (`isSensitiveFilePath`).
 */
export function isForbiddenWritableMountPath(
  candidatePath: string,
  opts?: { hostHomeDir?: string },
): boolean {
  if (typeof candidatePath !== 'string') return true;
  const trimmed = candidatePath.trim();
  if (!trimmed || trimmed.includes('\0') || hasPathTraversalSegment(trimmed)) return true;

  const normalized = path.resolve(trimmed);
  const parsed = path.parse(normalized);
  if (normalized === parsed.root) return true;

  const cleanLower = toLowerPosixClean(normalized);
  if (EXACT_FORBIDDEN_WRITABLE_ROOTS_LOWER.has(cleanLower)) return true;
  if (
    PREFIX_FORBIDDEN_WRITABLE_ROOTS_LOWER.some(
      (prefix) => cleanLower === prefix || cleanLower.startsWith(`${prefix}/`),
    )
  ) {
    return true;
  }
  if ((process.platform === 'win32' || isWindowsPathLike(trimmed)) && isWindowsSystemMountPath(trimmed)) {
    return true;
  }

  const rawHostHome = resolveDefaultHostHome(opts?.hostHomeDir);
  if (rawHostHome) {
    const normHome = path.resolve(rawHostHome);
    if (toLowerPosixClean(normHome) === cleanLower) return true;
    try {
      const realHome = fs.realpathSync(normHome);
      if (toLowerPosixClean(realHome) === cleanLower) return true;
    } catch {
      // Ignore nonexistent custom hostHomeDir
    }
  }

  return isSensitiveFilePath(normalized, rawHostHome ? { homeDir: rawHostHome } : undefined).blocked;
}

function verifyNoSymlinkComponentsSync(absDir: string): string | null {
  const normalized = normalizeHostDarwinAlias(path.resolve(absDir));
  const parsed = path.parse(normalized);
  const root = parsed.root;
  const rel = normalized.slice(root.length);
  const segments = rel.split(/[\\/]/).filter(Boolean);
  if (segments.length === 0) return null;

  let cursor = root;
  for (const seg of segments) {
    cursor = path.join(cursor, seg);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(cursor);
    } catch {
      return null;
    }
    if (st.isSymbolicLink() || !st.isDirectory()) return null;
  }

  let real: string;
  try {
    real = stripWindowsLongPathPrefix(fs.realpathSync(normalized));
  } catch {
    return null;
  }
  if (!sameCanonicalPlatformPath(real, normalized)) return null;
  return real;
}

/**
 * Strictly validates an existing directory intended for writable mounting (`rwBinds`) or
 * use as an existing workspace base directory:
 * - Rejects NUL bytes, relative paths, and any `..` traversal segment.
 * - Rejects forbidden exact roots, prefix-forbidden system/Leaf-state trees, host `$HOME`, and sensitive paths.
 * - Walks EVERY path component from root to leaf (normalizing host Darwin `/tmp`/`/var` -> `/private/*`)
 *   and refuses if ANY component is a symlink or non-directory, or if `realpathSync` diverges.
 * Returns the canonical `realpath` on success, or `null` if rejected.
 */
export function validateExistingWritableMountDirSync(
  rawDir: string | null | undefined,
  opts?: { hostHomeDir?: string },
): string | null {
  if (typeof rawDir !== 'string') return null;
  const trimmed = rawDir.trim();
  if (!trimmed || trimmed.includes('\0') || hasPathTraversalSegment(trimmed)) return null;
  if (!path.isAbsolute(trimmed)) return null;

  const abs = normalizeHostDarwinAlias(path.resolve(trimmed));
  if (isForbiddenWritableMountPath(abs, opts)) return null;

  const real = verifyNoSymlinkComponentsSync(abs);
  if (!real) return null;
  if (isForbiddenWritableMountPath(real, opts)) return null;
  return real;
}

/**
 * Parses and statically validates an issue-scoped deliverables directory path
 * (`<baseDir>/deliverables/<Ixxxx>`). Returns `null` for any path that does not strictly
 * match the per-issue deliverables contract.
 */
export function parseIssueDeliverablesDirPath(
  rawDir: string | null | undefined,
  opts?: { hostHomeDir?: string },
): ParsedIssueDeliverablesDir | null {
  if (typeof rawDir !== 'string') return null;
  const trimmed = rawDir.trim();
  if (!trimmed || trimmed.includes('\0') || hasPathTraversalSegment(trimmed)) return null;
  if (!path.isAbsolute(trimmed)) return null;

  const issueDir = path.resolve(trimmed);
  const issueId = path.basename(issueDir);
  if (!ISSUE_DELIVERABLES_ID_RE.test(issueId)) return null;

  const deliverablesDir = path.dirname(issueDir);
  if (path.basename(deliverablesDir) !== 'deliverables') return null;

  const baseDir = path.dirname(deliverablesDir);
  if (isForbiddenWritableMountPath(baseDir, opts)) return null;
  if (isForbiddenWritableMountPath(issueDir, opts)) return null;

  return { baseDir, deliverablesDir, issueDir, issueId };
}

/** Shared CLI workspace grants. Only an issue-specific path may come from the child environment. */
export function resolveAdditionalWritableDirs(opts: {
  readonly additionalWritableDirs?: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
  readonly hostHomeDir?: string;
}): string[] {
  const candidates = [...(opts.additionalWritableDirs ?? [])];
  const output = opts.env?.LEAF_DELIVERABLES_DIR?.trim();
  if (output && parseIssueDeliverablesDirPath(output, opts)) candidates.push(output);
  const roots = new Set<string>();
  for (const dir of candidates) {
    const real = validateExistingWritableMountDirSync(dir, opts);
    if (real) roots.add(real);
  }
  return [...roots];
}

function verifyLinuxFdCanonicalPath(fd: number, expectedCanonicalPath: string): boolean {
  if (process.platform !== 'linux') return true;
  let fdReal: string | null = null;
  try {
    fdReal = fs.readlinkSync(`/proc/self/fd/${fd}`);
  } catch {
    // /proc unavailable: degrade cleanly on restricted runtimes
    return true;
  }
  if (!fdReal || fdReal.endsWith(' (deleted)')) return false;
  return fdReal === expectedCanonicalPath;
}

function applySharedGroupModeSync(
  dirPath: string,
  expectedCanonicalPath: string,
  targetGid?: number,
): boolean {
  if (process.platform === 'win32') {
    try {
      const st = fs.lstatSync(dirPath);
      return !st.isSymbolicLink() && st.isDirectory();
    } catch {
      return false;
    }
  }
  const flags =
    fs.constants.O_RDONLY |
    (fs.constants.O_DIRECTORY ?? 0) |
    (fs.constants.O_NOFOLLOW ?? 0);
  let fd: number | null = null;
  try {
    fd = fs.openSync(dirPath, flags);
    const st = fs.fstatSync(fd);
    if (!st.isDirectory()) return false;
    // Close intermediate-symlink TOCTOU window before fchown/fchmod
    if (!verifyLinuxFdCanonicalPath(fd, expectedCanonicalPath)) return false;

    const myUid = typeof process.geteuid === 'function' ? process.geteuid() : undefined;
    if (myUid !== undefined && st.uid !== myUid) return true;

    let chowned = false;
    if (targetGid !== undefined && st.gid !== targetGid) {
      try {
        fs.fchownSync(fd, -1, targetGid);
        chowned = true;
      } catch {
        // Best-effort: process may not belong to targetGid.
      }
    }
    const curMode = (chowned ? fs.fstatSync(fd).mode : st.mode) & 0o7777;
    const desiredWithSetgid = curMode | 0o2070;
    if (curMode !== desiredWithSetgid) {
      try {
        fs.fchmodSync(fd, desiredWithSetgid);
      } catch {
        const fallback = curMode | 0o0070;
        if (curMode !== fallback) {
          try { fs.fchmodSync(fd, fallback); } catch { /* Best-effort */ }
        }
      }
    }
    return true;
  } catch {
    return false;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function ensureNonSymlinkSubdirSync(dirPath: string, inheritGid?: number): { ok: boolean; gid?: number } {
  let existing: fs.Stats | null = null;
  try {
    existing = fs.lstatSync(dirPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') return { ok: false };
  }

  if (existing) {
    if (existing.isSymbolicLink() || !existing.isDirectory()) return { ok: false };
    if (!applySharedGroupModeSync(dirPath, dirPath, inheritGid)) return { ok: false };
    return { ok: true, gid: existing.gid };
  }

  try {
    fs.mkdirSync(dirPath, { mode: 0o2775 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') return { ok: false };
  }

  try {
    const post = fs.lstatSync(dirPath);
    if (post.isSymbolicLink() || !post.isDirectory()) return { ok: false };
    if (!applySharedGroupModeSync(dirPath, dirPath, inheritGid)) return { ok: false };
    return { ok: true, gid: inheritGid ?? post.gid };
  } catch {
    return { ok: false };
  }
}

// Check ancestors as well as the selected folder. A linked checkout or
// submodule uses a .git file instead of a directory. Never run Git on a turn.
export function isGitWorkspace(dir: string): boolean {
  if (!path.isAbsolute(dir)) return false;
  let cursor = path.resolve(dir);
  try { cursor = fs.realpathSync(cursor); } catch { /* may not exist yet */ }
  for (;;) {
    const marker = path.join(cursor, '.git');
    // Empty .git mount points can also be sandbox masks.
    try {
      const st = fs.lstatSync(marker, { throwIfNoEntry: false });
      if (st && (!st.isDirectory() || fs.existsSync(path.join(marker, 'HEAD')))) return true;
    } catch { /* inaccessible ancestor */ }
    const parent = path.dirname(cursor);
    if (parent === cursor) return false;
    cursor = parent;
  }
}

// A path hash is only a migration hint. The bucket and its independent owner
// token live in kernel_meta. Path-only callers (including remote grants) read
// a projection bound to the current DB file, refreshed by the kernel on open.
const REPORT_ID = /^([a-f0-9]{16}):([a-f0-9]{32})$/;
const OWNER_PREFIX = '.leaf-owner-';
type ReportMode = 'resolve' | 'existing' | 'ensure';

function reportDirectory(bucket: string, env: NodeJS.ProcessEnv, mode: ReportMode): string | null {
  const rawHome = readHomeFromEnv(env);
  if (!path.isAbsolute(rawHome)) return null;
  if (mode === 'existing' && !fs.existsSync(path.join(rawHome, 'LeafAgent-Reports', bucket))) return null;
  const home = stripWindowsLongPathPrefix(fs.realpathSync(rawHome));
  const container = path.join(home, 'LeafAgent-Reports');
  const base = path.join(container, bucket);
  if (isForbiddenWritableMountPath(base, { hostHomeDir: home }) || isGitWorkspace(base)) return null;
  for (const dir of [container, base]) {
    if (!fs.lstatSync(dir, { throwIfNoEntry: false })) {
      if (mode === 'resolve') continue;
      if (mode === 'existing') return null;
      try {
        fs.mkdirSync(dir, { mode: 0o700 });
        fsyncDirBestEffort(path.dirname(dir));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return null;
      }
    }
    if (!validateExistingWritableMountDirSync(dir, { hostHomeDir: home })) return null;
  }
  const reports = fs.lstatSync(path.join(base, 'deliverables'), { throwIfNoEntry: false });
  return reports && !reports.isDirectory() ? null : base;
}

// The token is in the name so an exclusive create publishes the entire
// marker at once, even if the process dies immediately afterwards.
function verifyOwner(base: string, owner: string, claim: 'empty' | 'legacy' | null): boolean {
  const marker = path.join(base, OWNER_PREFIX + owner);
  if (claim && !fs.lstatSync(marker, { throwIfNoEntry: false })) {
    const entries = fs.readdirSync(base);
    if (entries.length === 0 || (claim === 'legacy' && !entries.some(name => name.startsWith(OWNER_PREFIX)))) {
      try {
        fs.writeFileSync(marker, '', { mode: 0o600, flag: 'wx', flush: true });
        fsyncDirBestEffort(base);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      }
    }
  }
  const stat = fs.lstatSync(marker, { throwIfNoEntry: false });
  return !!stat?.isFile() && stat.nlink === 1 && stat.size === 0;
}

export function newReportWorkspaceId(legacyDb: string | null, env = process.env): string {
  const owner = randomBytes(16).toString('hex');
  if (legacyDb) {
    const bucket = createHash('sha256').update(legacyDb).digest('hex').slice(0, 16);
    const base = reportDirectory(bucket, env, 'existing');
    if (base && fs.existsSync(path.join(base, 'deliverables')) &&
        !fs.readdirSync(base).some(name => name.startsWith(OWNER_PREFIX))) {
      return `pending:${bucket}:${owner}`;
    }
  }
  return `${randomBytes(8).toString('hex')}:${owner}`;
}

export function claimLegacyReportWorkspace(id: string, env = process.env): boolean {
  const match = REPORT_ID.exec(id);
  const base = match && reportDirectory(match[1]!, env, 'existing');
  return !!base && verifyOwner(base, match[2]!, 'legacy');
}

export function ownedReportWorkspace(id: unknown, env = process.env, mode: ReportMode = 'existing'): string | null {
  const match = typeof id === 'string' && REPORT_ID.exec(id);
  if (!match) return null;
  try {
    const base = reportDirectory(match[1]!, env, mode);
    if (!base || (mode === 'resolve' && !fs.existsSync(base))) return base;
    return verifyOwner(base, match[2]!, mode === 'ensure' ? 'empty' : null) ? base : null;
  } catch {
    return null;
  }
}

function reportFileId(db: string): string {
  const st = fs.statSync(db, { bigint: true });
  return `${st.dev}:${st.ino}:${st.birthtimeNs}`;
}

export function publishReportWorkspaceId(db: string, id: string): void {
  const file = db + '-reports';
  const value = reportFileId(db) + '\n' + id;
  if (fs.lstatSync(file, { throwIfNoEntry: false }) && readRegularFileStrictSync(file, { maxBytes: 256 }) === value) return;
  writeAtomicPrivateFileSync(file, value, { ensureDir: false });
}

export function managedReportWorkspace(
  dbPath: string | null | undefined, env = process.env, mode: ReportMode = 'resolve',
): string | null {
  if (!dbPath || dbPath === ':memory:') return null;
  try {
    if (mode === 'existing' && !fs.existsSync(path.join(readHomeFromEnv(env), 'LeafAgent-Reports'))) return null;
    const db = stripWindowsLongPathPrefix(fs.realpathSync(dbPath.startsWith('file:') ? fileURLToPath(dbPath) : dbPath));
    const [fileId, id] = readRegularFileStrictSync(db + '-reports', { maxBytes: 256 }).split(/\r?\n/);
    return fileId === reportFileId(db) ? ownedReportWorkspace(id, env, mode) : null;
  } catch {
    return null;
  }
}

// Both local grants and remote publication must agree on the same issue
// directory. Keep prompt and grant resolution free of filesystem mutations.
export function coordinatorIssueDirectory(
  owner: string, issueId: string, dbPath: string | null | undefined, env: NodeJS.ProcessEnv, provision = false,
): string | null {
  if (!ISSUE_DELIVERABLES_ID_RE.test(issueId)) return null;
  const base = isGitWorkspace(owner)
    ? managedReportWorkspace(dbPath, env, provision ? 'ensure' : 'resolve') : owner;
  if (!base) return null;
  const reports = path.basename(base) === 'deliverables' ? base : path.join(base, 'deliverables');
  const parsed = parseIssueDeliverablesDirPath(path.join(reports, issueId));
  if (!parsed) return null;
  try {
    for (const dir of [parsed.deliverablesDir, parsed.issueDir]) {
      const st = fs.lstatSync(dir, { throwIfNoEntry: false });
      if (st && !st.isDirectory()) return null;
    }
    return parsed.issueDir;
  } catch {
    return null;
  }
}

export function ensureRootDeliverablesDirSync(workspace: string, opts?: { hostHomeDir?: string }) {
  const base = validateExistingWritableMountDirSync(workspace, opts);
  if (!base) return null;
  const dir = path.join(base, 'deliverables');
  try {
    if (!ensureNonSymlinkSubdirSync(dir, fs.statSync(base).gid).ok) return null;
    return validateExistingWritableMountDirSync(dir, opts);
  } catch {
    return null;
  }
}

/**
 * Ensures an issue-scoped persistent deliverables directory (`<existingBaseDir>/deliverables/<Ixxxx>`)
 * exists on disk as a real non-symlink directory with shared-group (`277x`) permissions.
 *
 * Never creates `<baseDir>` itself — `<baseDir>` MUST already exist as a real non-symlink directory.
 * Returns the canonical `realpath` of `<issueDir>`, or `null` if validation/creation fails.
 */
export function ensureIssueDeliverablesDirSync(
  rawDir: string | null | undefined,
  opts?: { hostHomeDir?: string },
): string | null {
  const parsed = parseIssueDeliverablesDirPath(rawDir, opts);
  if (!parsed) return null;

  const realBase = validateExistingWritableMountDirSync(parsed.baseDir, opts);
  if (!realBase) return null;

  let baseStat: fs.Stats;
  try {
    baseStat = fs.statSync(realBase);
  } catch {
    return null;
  }
  if (!baseStat.isDirectory()) return null;

  const realDeliverables = path.join(realBase, 'deliverables');
  const delivRes = ensureNonSymlinkSubdirSync(realDeliverables, baseStat.gid);
  if (!delivRes.ok) return null;

  const realIssueDir = path.join(realDeliverables, parsed.issueId);
  const issueRes = ensureNonSymlinkSubdirSync(realIssueDir, delivRes.gid ?? baseStat.gid);
  if (!issueRes.ok) return null;

  const verified = validateExistingWritableMountDirSync(realIssueDir, opts);
  if (!verified || !sameCanonicalPlatformPath(verified, realIssueDir)) return null;
  return verified;
}

// Shared POSIX path/subpath predicates, safe filesystem helpers, git ref ownership validation,
// and cached 0o444 empty read-only mask file lifecycle for bubblewrap (`bwrap`) sandboxes.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ENV_TEMPLATE_SUFFIX_RE = /\.(?:example|sample|template)$/i;

export const SYSTEM_PROTECTED_ROOTS: ReadonlySet<string> = new Set([
  '/',
  '/bin',
  '/sbin',
  '/usr',
  '/lib',
  '/lib64',
  '/etc',
  // macOS exposes these protected roots through `/private/*` symlink targets.
  // Keep both spellings blocked so realpath() canonicalization cannot turn a
  // protected path into an allow-listed Seatbelt subpath.
  '/private',
  '/private/etc',
  '/private/tmp',
  '/private/var',
  '/dev',
  '/proc',
  '/sys',
  '/tmp',
]);

export const LEAF_MOUNT_PIN_DIRNAME = '_leaf-mount-pin';
const CODEX_MOUNTPOINTS = new Set(['.git', '.agents', '.codex', '.aws']);

const emptyRoMaskDirs = new Set<string>();
let cachedEmptyRoMaskFile: string | null = null;
let emptyRoMaskCleanupRegistered = false;

export const containsGlobChars = (pattern: string): boolean => /[*?]/.test(pattern);

export function isExemptEnvTemplateFileName(baseName: string): boolean {
  return ENV_TEMPLATE_SUFFIX_RE.test(baseName);
}

export function parseSandboxDenyReadEnv(env: NodeJS.ProcessEnv = process.env): string[] {
  const raw = env.LEAF_SANDBOX_DENY_READ?.trim();
  return raw ? [...new Set(raw.split(',').map((s) => s.trim()).filter(Boolean))] : [];
}

function isFastCanonicalPosixPath(p: string): boolean {
  if (path.sep !== '/' || p.length === 0 || p.charCodeAt(0) !== 47) return false;
  if (p.length === 1) return true;
  if (p.charCodeAt(p.length - 1) === 47) return false;
  if (p.includes('//') || p.includes('\\')) return false;
  if (p.includes('/./') || p.includes('/../') || p.endsWith('/.') || p.endsWith('/..')) {
    return false;
  }
  return true;
}

export function normalizeAbsPosix(rawPath: string): string {
  return isFastCanonicalPosixPath(rawPath) ? rawPath : path.resolve(rawPath);
}

export function isNormalizedPosixSubpath(normParent: string, normChild: string): boolean {
  if (normParent === normChild) return true;
  if (normParent === '/') return normChild.startsWith('/');
  return (
    normChild.length > normParent.length &&
    normChild.charCodeAt(normParent.length) === 47 &&
    normChild.startsWith(normParent)
  );
}

export function isPosixSubpath(parentDir: string, childPath: string): boolean {
  if (path.sep === '/') {
    return isNormalizedPosixSubpath(normalizeAbsPosix(parentDir), normalizeAbsPosix(childPath));
  }
  const normParent = path.resolve(parentDir);
  const normChild = path.resolve(childPath);
  const rel = path.relative(normParent, normChild);
  return (
    rel === '' ||
    (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !rel.startsWith('../') && !path.isAbsolute(rel))
  );
}

export function expandTildeWithHome(rawPath: string, homeDir: string): string {
  if (rawPath === '~') return homeDir;
  if (rawPath.startsWith('~/') || rawPath.startsWith(`~${path.sep}`)) {
    return path.join(homeDir, rawPath.slice(2));
  }
  return rawPath;
}

export function safeStat(target: string): fs.Stats | null {
  try {
    return fs.statSync(target);
  } catch {
    return null;
  }
}

export function safeLstat(target: string): fs.Stats | null {
  try {
    return fs.lstatSync(target);
  } catch {
    return null;
  }
}

/** Both bwrap and Codex check the loose ref and reflog directories after verifying branch ownership. */
export function hasOnlyOwnGitRefEntries(dir: string, ownBranchBase: string, parentSegments: readonly string[]): boolean {
  const managed = parentSegments.length === 2 && parentSegments[0] === 'leaf' && ownBranchBase === 'head';
  try {
    for (const entry of fs.readdirSync(dir)) {
      const target = path.join(dir, entry);
      const st = fs.lstatSync(target, { throwIfNoEntry: false });
      if (entry === LEAF_MOUNT_PIN_DIRNAME) {
        if (!st?.isDirectory()) return false;
      } else if (entry === ownBranchBase || entry === `${ownBranchBase}.lock`) {
        if (st && !st.isFile()) return false;
      } else if (managed && CODEX_MOUNTPOINTS.has(entry)) {
        // Codex creates these empty mountpoints under each writable root. A new turn
        // can start while the previous sandbox is still running or cleaning them up.
        if (!st) continue;
        if (!st.isDirectory()) return false;
        try {
          if (fs.readdirSync(target).length !== 0) return false;
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return false;
        }
      } else {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

export function safeRealpathStrict(target: string): string | null {
  try {
    return fs.realpathSync(target);
  } catch {
    return null;
  }
}

export function isUnderDevShm(targetPath: string): boolean {
  const abs = path.resolve(targetPath);
  if (isPosixSubpath('/dev/shm', abs)) return true;
  const real = safeRealpathStrict(abs);
  return Boolean(real && isPosixSubpath('/dev/shm', real));
}

/**
 * Returns a cached `0o444` 0-byte regular file owned by the current UID for read-only
 * git config/worktree masking inside unprivileged userns (unlike `/dev/null`, a regular
 * `0o444` file allows `git` `O_RDONLY` EOF reads without `EACCES` on unmapped char devices).
 */
export function getEmptyReadOnlyMaskFile(): string {
  const expectedUid = typeof process.getuid === 'function' ? process.getuid() : null;
  if (cachedEmptyRoMaskFile) {
    const st = safeLstat(cachedEmptyRoMaskFile);
    if (
      st &&
      st.isFile() &&
      !st.isSymbolicLink() &&
      st.size === 0 &&
      (st.mode & 0o777) === 0o444 &&
      (expectedUid === null || st.uid === expectedUid)
    ) {
      return cachedEmptyRoMaskFile;
    }
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-bwrap-ro-'));
  const filePath = path.join(dir, 'empty');
  const fd = fs.openSync(
    filePath,
    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL,
    0o444,
  );
  fs.closeSync(fd);
  fs.chmodSync(filePath, 0o444);
  emptyRoMaskDirs.add(dir);
  cachedEmptyRoMaskFile = filePath;
  if (!emptyRoMaskCleanupRegistered) {
    emptyRoMaskCleanupRegistered = true;
    process.once('exit', () => {
      for (const maskDir of emptyRoMaskDirs) {
        try { fs.rmSync(maskDir, { recursive: true, force: true }); } catch { /* ignore */ }
      }
      emptyRoMaskDirs.clear();
    });
  }
  return filePath;
}

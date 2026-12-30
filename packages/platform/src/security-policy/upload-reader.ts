// TOCTOU/symlink/hardlink-safe synchronous upload target verification, fd open, and bounded read.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isForbiddenUploadRootPath } from './sensitive-path-rules.ts';
import {
  canonicalizeDarwinSystemAlias,
  expandLeadingTilde,
  isPathWithinDirectory,
  isSensitiveFilePath,
  relativeWithin,
} from './sensitive-paths.ts';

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

interface CheckedUploadTarget {
  homeDir: string;
  resolvedRaw: string;
  realPath: string;
  realRoots: string[] | undefined;
  lstat: fs.Stats;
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

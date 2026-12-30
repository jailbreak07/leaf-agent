// Async TOCTOU/symlink/hardlink-safe file open, bounded read, and streaming SHA-256 hashing.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { isForbiddenUploadRootPath } from './sensitive-path-rules.ts';
import { isSensitiveFilePath, relativeWithin } from './sensitive-paths.ts';
import { UploadSecurityError, type SafeUploadFileResult } from './upload-reader.ts';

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

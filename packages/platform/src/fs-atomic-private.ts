// Unified anti-TOCTOU private file reader and atomic 0600 writer for @leaf/platform.
// Enforces pre-lstat -> O_NOFOLLOW|O_NONBLOCK open -> fstat -> post-lstat (dev, ino) verification,
// bounded maxBytes+1 probe reads, POSIX mode/hardlink checks with Windows compatibility, and
// atomic wx temp-file + fchmod + fsync + renameWithRetrySync + parent dir fsync + cleanup.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getErrnoCode, renameWithRetrySync } from './fs-retry.ts';

export const DEFAULT_MAX_PRIVATE_FILE_BYTES = 1_048_576;
const DEFAULT_PRIVATE_FILE_MODE = 0o600;
const DEFAULT_PRIVATE_DIR_MODE = 0o700;

export function fsyncDirBestEffort(dirPath: string): void {
  if (process.platform === 'win32') return;
  let fd = -1;
  try {
    fd = fs.openSync(dirPath, fs.constants.O_RDONLY);
    fs.fsyncSync(fd);
  } catch {
    // Some filesystems (tmpfs/overlay/FUSE) reject directory fsync with EINVAL/EBADF; ignore.
  } finally {
    if (fd >= 0) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

export type PrivateFileErrorCode =
  | 'ENOENT'
  | 'SYMLINK'
  | 'NON_REGULAR'
  | 'HARDLINK'
  | 'INSECURE_MODE'
  | 'TOO_LARGE'
  | 'EMPTY'
  | 'CONCURRENT_SWAP'
  | 'PARENT_INVALID'
  | 'IO_ERROR';

export interface PrivateFileErrorMeta {
  errnoCode?: string;
  mode?: number;
  nlink?: number;
  size?: number;
  cause?: unknown;
}

export class PrivateFileError extends Error {
  readonly code: PrivateFileErrorCode;
  readonly filePath: string;
  readonly errnoCode?: string;
  readonly mode?: number;
  readonly nlink?: number;
  readonly size?: number;

  constructor(code: PrivateFileErrorCode, filePath: string, message: string, meta?: PrivateFileErrorMeta) {
    super(message, meta?.cause !== undefined ? { cause: meta.cause } : undefined);
    this.name = 'PrivateFileError';
    this.code = code;
    this.filePath = filePath;
    if (meta?.errnoCode !== undefined) this.errnoCode = meta.errnoCode;
    if (meta?.mode !== undefined) this.mode = meta.mode;
    if (meta?.nlink !== undefined) this.nlink = meta.nlink;
    if (meta?.size !== undefined) this.size = meta.size;
  }
}

export interface ReadRegularFileStrictOptions {
  /** Maximum allowed byte length (default: 1_048_576 = 1 MiB). */
  maxBytes?: number;
  /** Minimum allowed byte length (default: 0). Set to `1` to reject empty files. */
  minBytes?: number;
  /** Bitmask of forbidden POSIX permission bits (e.g. `0o077` for `0600`). Ignored on `win32`. */
  forbiddenModeMask?: number;
  /** When `true` (default), rejects hardlinked files (`nlink !== 1`) on non-win32 platforms. */
  forbidHardlinks?: boolean;
  /** Optional platform override (defaults to `process.platform`). */
  platform?: NodeJS.Platform;
  /** Optional pre-observed `{ dev, ino }` stat to cross-check against `fstatSync`. */
  expectedStat?: { readonly dev: number; readonly ino: number };
  /** Text encoding for returned string (defaults to `'utf8'`). */
  encoding?: BufferEncoding;
}

export interface WriteAtomicPrivateFileOptions {
  /** POSIX file mode (default: `0o600`). Ignored on `win32`. */
  mode?: number;
  /** POSIX directory mode used when `ensureDir` creates parent dirs (default: `0o700`). Ignored on `win32`. */
  dirMode?: number;
  /** When `true` (default), creates missing parent directories via `mkdirSync({ recursive: true })`. */
  ensureDir?: boolean;
  /** When `true`, rejects a parent directory that is a symlink or non-directory (`lstatSync`). */
  verifyParentStrict?: boolean;
  /** When `true` (default), performs best-effort `fsyncSync` on the parent directory on non-win32 platforms. */
  fsyncParentDir?: boolean;
  /** Optional platform override (defaults to `process.platform`). */
  platform?: NodeJS.Platform;
  /** Text encoding when `data` is a string (defaults to `'utf8'`). */
  encoding?: BufferEncoding;
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function validateFileStat(
  filePath: string,
  st: fs.Stats,
  opts: { isWin: boolean; forbidHardlinks: boolean; forbiddenModeMask: number; maxBytes: number; minBytes?: number },
): void {
  if (st.isSymbolicLink()) {
    throw new PrivateFileError('SYMLINK', filePath, `Symlinks are forbidden: ${filePath}`);
  }
  if (!st.isFile()) {
    throw new PrivateFileError('NON_REGULAR', filePath, `Target must be a regular file: ${filePath}`);
  }
  if (!opts.isWin && opts.forbidHardlinks && st.nlink !== 1) {
    throw new PrivateFileError('HARDLINK', filePath, `Hardlinks are forbidden (nlink=${st.nlink}): ${filePath}`, { nlink: st.nlink });
  }
  if (!opts.isWin && opts.forbiddenModeMask !== 0 && (st.mode & opts.forbiddenModeMask) !== 0) {
    const mode = st.mode & 0o777;
    throw new PrivateFileError('INSECURE_MODE', filePath, `Insecure file permissions (mode 0${mode.toString(8)}): ${filePath}`, { mode });
  }
  if (st.size > opts.maxBytes) {
    throw new PrivateFileError('TOO_LARGE', filePath, `File exceeds maximum size of ${opts.maxBytes} bytes (${st.size}B): ${filePath}`, { size: st.size });
  }
  if (opts.minBytes !== undefined && st.size < opts.minBytes) {
    throw new PrivateFileError('EMPTY', filePath, `File size (${st.size}B) is below minimum (${opts.minBytes}B): ${filePath}`, { size: st.size });
  }
}

function assertTargetRegularOrMissingSync(filePath: string): void {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(filePath);
  } catch (err: unknown) {
    const errnoCode = getErrnoCode(err);
    if (errnoCode === 'ENOENT') return;
    throw new PrivateFileError('IO_ERROR', filePath, `Failed to inspect target file "${filePath}": ${errMsg(err)}`, { errnoCode, cause: err });
  }
  if (st.isSymbolicLink()) {
    throw new PrivateFileError('SYMLINK', filePath, `Refusing to overwrite symlink "${filePath}"`);
  }
  if (!st.isFile()) {
    throw new PrivateFileError('NON_REGULAR', filePath, `Refusing to overwrite non-regular file "${filePath}"`);
  }
}

function verifyParentDirSync(dir: string, allowMissing: boolean): void {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(dir);
  } catch (err: unknown) {
    const errnoCode = getErrnoCode(err);
    if (allowMissing && errnoCode === 'ENOENT') return;
    throw new PrivateFileError('PARENT_INVALID', dir, `Parent directory unavailable "${dir}": ${errMsg(err)}`, { errnoCode, cause: err });
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new PrivateFileError('PARENT_INVALID', dir, `Parent directory must be a non-symlink directory: ${dir}`);
  }
}

/**
 * Strictly reads a regular file with full anti-TOCTOU verification:
 * `preStat = lstatSync` -> `openSync(O_RDONLY | O_NOFOLLOW | O_NONBLOCK)` -> `fstatSync` ->
 * `postStat = lstatSync` verifying `(dev, ino)` equality across all three, POSIX hardlink &
 * permission mask enforcement (skipped on `win32`), and bounded `maxBytes + 1` probe read.
 */
export function readRegularFileStrictSync(
  filePath: string,
  opts: ReadRegularFileStrictOptions = {},
): string {
  const isWin = (opts.platform ?? process.platform) === 'win32';
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_PRIVATE_FILE_BYTES;
  const minBytes = opts.minBytes ?? 0;
  const forbidHardlinks = opts.forbidHardlinks !== false;
  const forbiddenModeMask = opts.forbiddenModeMask ?? 0;
  const encoding = opts.encoding ?? 'utf8';

  let preStat: fs.Stats;
  try {
    preStat = fs.lstatSync(filePath);
  } catch (err: unknown) {
    const errnoCode = getErrnoCode(err);
    if (errnoCode === 'ENOENT') {
      throw new PrivateFileError('ENOENT', filePath, `File not found: ${filePath}`, { errnoCode, cause: err });
    }
    throw new PrivateFileError('IO_ERROR', filePath, `Failed to stat "${filePath}": ${errMsg(err)}`, { errnoCode, cause: err });
  }

  validateFileStat(filePath, preStat, { isWin, forbidHardlinks, forbiddenModeMask, maxBytes });
  if (opts.expectedStat && (preStat.dev !== opts.expectedStat.dev || preStat.ino !== opts.expectedStat.ino)) {
    throw new PrivateFileError('CONCURRENT_SWAP', filePath, `File changed before open: ${filePath}`);
  }

  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  let fd: number;
  try {
    fd = fs.openSync(filePath, openFlags);
  } catch (err: unknown) {
    const errnoCode = getErrnoCode(err);
    if (errnoCode === 'ENOENT') {
      throw new PrivateFileError('ENOENT', filePath, `File not found: ${filePath}`, { errnoCode, cause: err });
    }
    if (errnoCode === 'ELOOP' || errnoCode === 'EMLINK') {
      throw new PrivateFileError('SYMLINK', filePath, `Symlinks are forbidden: ${filePath}`, { errnoCode, cause: err });
    }
    throw new PrivateFileError('IO_ERROR', filePath, `Failed to open "${filePath}": ${errMsg(err)}`, { errnoCode, cause: err });
  }

  try {
    const fdStat = fs.fstatSync(fd);
    validateFileStat(filePath, fdStat, { isWin, forbidHardlinks, forbiddenModeMask, maxBytes, minBytes });
    if (
      fdStat.dev !== preStat.dev ||
      fdStat.ino !== preStat.ino ||
      (opts.expectedStat && (fdStat.dev !== opts.expectedStat.dev || fdStat.ino !== opts.expectedStat.ino))
    ) {
      throw new PrivateFileError('CONCURRENT_SWAP', filePath, `Symlink or concurrent replacement detected: ${filePath}`);
    }

    let postStat: fs.Stats;
    try {
      postStat = fs.lstatSync(filePath);
    } catch (err: unknown) {
      const errnoCode = getErrnoCode(err);
      if (errnoCode === 'ENOENT') {
        throw new PrivateFileError('CONCURRENT_SWAP', filePath, `Symlink or concurrent replacement detected: ${filePath}`, { errnoCode, cause: err });
      }
      throw new PrivateFileError('IO_ERROR', filePath, `Failed to verify "${filePath}": ${errMsg(err)}`, { errnoCode, cause: err });
    }
    if (
      postStat.isSymbolicLink() ||
      !postStat.isFile() ||
      (!isWin && forbidHardlinks && postStat.nlink !== 1) ||
      postStat.dev !== fdStat.dev ||
      postStat.ino !== fdStat.ino
    ) {
      throw new PrivateFileError('CONCURRENT_SWAP', filePath, `Symlink or concurrent replacement detected: ${filePath}`);
    }

    const chunks: Buffer[] = [];
    let total = 0;
    const chunkSize = Math.min(Math.max(fdStat.size || 4096, 4096), 65_536);
    while (true) {
      // Probe 1 byte past maxBytes to detect concurrent file growth mid-read.
      const toRead = Math.min(chunkSize, maxBytes - total + 1);
      const buf = Buffer.allocUnsafe(toRead);
      const bytesRead = fs.readSync(fd, buf, 0, toRead, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxBytes) {
        throw new PrivateFileError('TOO_LARGE', filePath, `File grew beyond maximum size of ${maxBytes} bytes: ${filePath}`, { size: total });
      }
      chunks.push(bytesRead === toRead ? buf : buf.subarray(0, bytesRead));
    }
    if (total < minBytes) {
      throw new PrivateFileError('EMPTY', filePath, `File size (${total}B) is below minimum (${minBytes}B): ${filePath}`, { size: total });
    }
    const combined = chunks.length === 0 ? Buffer.alloc(0) : chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total);
    return combined.toString(encoding);
  } finally {
    try { fs.closeSync(fd); } catch { /* ignore */ }
  }
}

/**
 * Atomically writes a private file via exclusive sibling temp file (`O_CREAT | O_EXCL | O_WRONLY | O_NOFOLLOW`),
 * POSIX `fchmodSync` (`0o600` default), `fsyncSync` (with `win32` tolerance), `renameWithRetrySync`,
 * best-effort parent directory `fsync`, and guaranteed temp-file cleanup on any error.
 */
export function writeAtomicPrivateFileSync(
  filePath: string,
  data: string | Uint8Array,
  opts: WriteAtomicPrivateFileOptions = {},
): void {
  const platform = opts.platform ?? process.platform;
  const isWin = platform === 'win32' || process.platform === 'win32';
  const mode = (opts.mode ?? DEFAULT_PRIVATE_FILE_MODE) & 0o777;
  const dirMode = (opts.dirMode ?? DEFAULT_PRIVATE_DIR_MODE) & 0o777;
  const ensureDir = opts.ensureDir !== false;
  const verifyParentStrict = opts.verifyParentStrict === true;
  const dir = path.dirname(filePath);

  if (verifyParentStrict) verifyParentDirSync(dir, ensureDir);
  if (ensureDir) {
    try {
      fs.mkdirSync(dir, isWin ? { recursive: true } : { recursive: true, mode: dirMode });
    } catch (err: unknown) {
      throw new PrivateFileError('IO_ERROR', dir, `Failed to create parent directory "${dir}": ${errMsg(err)}`, { errnoCode: getErrnoCode(err) || undefined, cause: err });
    }
    if (verifyParentStrict) verifyParentDirSync(dir, false);
  }

  assertTargetRegularOrMissingSync(filePath);

  const payload =
    typeof data === 'string'
      ? Buffer.from(data, opts.encoding ?? 'utf8')
      : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`);
  const createFlags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0);

  let fd: number | null = null;
  let tmpCreated = false;
  try {
    fd = isWin ? fs.openSync(tmpPath, createFlags) : fs.openSync(tmpPath, createFlags, mode);
    tmpCreated = true;
    let written = 0;
    while (written < payload.length) {
      written += fs.writeSync(fd, payload, written, payload.length - written);
    }
    if (!isWin) fs.fchmodSync(fd, mode);
    try {
      fs.fsyncSync(fd);
    } catch (syncErr: unknown) {
      const code = getErrnoCode(syncErr);
      if (!(isWin && (code === 'EINVAL' || code === 'EPERM' || code === 'ENOTSUP'))) throw syncErr;
    }
    fs.closeSync(fd);
    fd = null;

    assertTargetRegularOrMissingSync(filePath);
    renameWithRetrySync(tmpPath, filePath, { platform });
    tmpCreated = false;

    if (!isWin && opts.fsyncParentDir !== false) fsyncDirBestEffort(dir);
  } catch (err: unknown) {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } }
    if (tmpCreated) { try { fs.unlinkSync(tmpPath); } catch { /* ignore */ } }
    if (err instanceof PrivateFileError) throw err;
    throw new PrivateFileError('IO_ERROR', filePath, `Failed to write "${filePath}" atomically: ${errMsg(err)}`, { errnoCode: getErrnoCode(err) || undefined, cause: err });
  }
}

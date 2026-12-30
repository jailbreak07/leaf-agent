import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { zstdDecompress, zstdDecompressSync } from 'node:zlib';

const zstdDecompressAsync = promisify(zstdDecompress);

/**
 * Compression choice:
 * Uses Node v24 native `node:zlib` (`zstdCompressSync` / `zstdDecompressSync`)
 * with codec `'zstd'` — zero external dependencies, zero subprocess overhead.
 */
export const CAS_CODEC = 'zstd' as const;
export const ALLOWED_TRACE_CODECS = ['raw', 'zstd'] as const;
export type TraceCodec = (typeof ALLOWED_TRACE_CODECS)[number];
export const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

export const MAX_TRACE_BLOB_DISK_BYTES = 32 * 1024 * 1024;
export const MAX_STEPS_DECOMPRESS_BYTES = 32 * 1024 * 1024;

const OPEN_TRACE_READ_FLAGS =
  fs.constants.O_RDONLY |
  (typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0) |
  (typeof fs.constants.O_NONBLOCK === 'number' ? fs.constants.O_NONBLOCK : 0);

export function isValidTraceSha256(sha256: unknown): sha256 is string {
  return typeof sha256 === 'string' && SHA256_HEX_RE.test(sha256);
}

export function isValidTraceCodec(codec: unknown): codec is TraceCodec {
  return codec === 'raw' || codec === 'zstd';
}

function makeTraceError(code: string, message: string): NodeJS.ErrnoException {
  const err = new Error(message) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

function assertValidTracesDir(tracesDir: string): string {
  if (typeof tracesDir !== 'string' || tracesDir.trim().length === 0 || tracesDir.includes('\0')) {
    throw makeTraceError('ERR_INVALID_TRACES_DIR', 'Invalid tracesDir: expected non-empty path');
  }
  return path.resolve(tracesDir);
}

function assertValidTraceSha256(sha256: string): string {
  if (!isValidTraceSha256(sha256)) {
    throw makeTraceError(
      'ERR_INVALID_TRACE_SHA256',
      'Invalid trace sha256: expected 64 lowercase hexadecimal characters',
    );
  }
  return sha256;
}

function assertValidTraceCodec(codec: string): TraceCodec {
  if (!isValidTraceCodec(codec)) {
    throw makeTraceError('ERR_INVALID_TRACE_CODEC', `Unsupported trace codec: ${String(codec)}`);
  }
  return codec;
}

function isWithinRoot(targetPath: string, rootPath: string): boolean {
  if (!targetPath || !rootPath || targetPath.includes('\0') || rootPath.includes('\0')) {
    return false;
  }
  const resolvedRoot = path.resolve(rootPath);
  const resolvedTarget = path.resolve(targetPath);
  const rel = path.relative(resolvedRoot, resolvedTarget);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function readLinuxFdRealPath(fd: number): string | null {
  if (process.platform !== 'linux') return null;
  try {
    const target = fs.readlinkSync(`/proc/self/fd/${fd}`);
    return target || null;
  } catch {
    return null;
  }
}

async function readLinuxFdRealPathAsync(fd: number): Promise<string | null> {
  if (process.platform !== 'linux') return null;
  try {
    const target = await fs.promises.readlink(`/proc/self/fd/${fd}`);
    return target || null;
  } catch {
    return null;
  }
}

export interface ReadTraceBlobOptions {
  maxDiskBytes?: number;
  maxDecompressedBytes?: number;
}

/**
 * Fixed silent placeholder returned when a toolN/trace cold blob is expired or purged.
 * Never throws, never logs warnings, and requires no prompt rules.
 */
export const EXPIRED_TOOL_PLACEHOLDER = '[output expired]';

export interface TraceIndexRow {
  id: string;
  sha256: string;
  bytes: number;
  compressed_bytes: number;
  codec: string;
  created_at: number;
  expires_at: number | null;
  pinned: number;
}

export type ReadTraceResult =
  | {
      hit: true;
      id: string;
      content: string;
      sha256: string;
      bytes: number;
    }
  | {
      hit: false;
      id: string;
      content: typeof EXPIRED_TOOL_PLACEHOLDER;
      reason: 'missing_index' | 'expired' | 'missing_blob';
    };

export interface ReadBodyResult {
  text: string;
  corrupt: boolean;
  expired: boolean;
  fromCache: boolean;
  bytes: number;
}

export type DbHandleLike = DatabaseSync | { readonly raw: DatabaseSync };

export function traceFilePath(tracesDir: string, sha256: string, codec = 'zstd'): string {
  const resolvedRoot = assertValidTracesDir(tracesDir);
  const validSha = assertValidTraceSha256(sha256);
  const validCodec = assertValidTraceCodec(codec);
  const prefix = validSha.slice(0, 2);
  const ext = validCodec === 'raw' ? 'raw' : 'zst';
  const prefixDir = path.resolve(resolvedRoot, prefix);
  const filePath = path.resolve(prefixDir, `${validSha}.${ext}`);
  if (
    !isWithinRoot(prefixDir, resolvedRoot) ||
    !isWithinRoot(filePath, prefixDir) ||
    !isWithinRoot(filePath, resolvedRoot)
  ) {
    throw makeTraceError(
      'ERR_TRACE_PATH_ESCAPE',
      `Trace path escapes tracesDir boundary: ${validSha}`,
    );
  }
  return filePath;
}

export function getTraceBlobPath(tracesDir: string, sha256: string): string {
  return traceFilePath(tracesDir, sha256, CAS_CODEC);
}

function readRegularTraceFileStrict(
  resolvedRoot: string,
  validSha: string,
  validCodec: TraceCodec,
  maxDiskBytes: number,
): Buffer | undefined {
  let realTracesDir: string;
  try {
    realTracesDir = fs.realpathSync(resolvedRoot);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
  const rootStat = fs.statSync(realTracesDir);
  if (!rootStat.isDirectory()) {
    throw makeTraceError('ERR_INVALID_TRACES_DIR', 'tracesDir is not a directory');
  }

  const prefix = validSha.slice(0, 2);
  const ext = validCodec === 'raw' ? 'raw' : 'zst';
  const prefixDir = path.resolve(realTracesDir, prefix);
  if (!isWithinRoot(prefixDir, realTracesDir)) {
    throw makeTraceError(
      'ERR_TRACE_PATH_ESCAPE',
      `Trace shard directory escapes tracesDir boundary: ${validSha}`,
    );
  }

  let prefixPreStat: fs.Stats;
  try {
    prefixPreStat = fs.lstatSync(prefixDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
  if (prefixPreStat.isSymbolicLink()) {
    throw makeTraceError(
      'ERR_TRACE_SYMLINK',
      `Refusing to follow symlink trace shard directory: ${prefix}`,
    );
  }
  if (!prefixPreStat.isDirectory()) {
    throw makeTraceError(
      'ERR_TRACE_NOT_REGULAR_FILE',
      `Trace shard path is not a directory: ${prefix}`,
    );
  }

  let realPrefixDir: string;
  try {
    realPrefixDir = fs.realpathSync(prefixDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
  if (!isWithinRoot(realPrefixDir, realTracesDir)) {
    throw makeTraceError(
      'ERR_TRACE_PATH_ESCAPE',
      `Resolved trace shard directory escapes tracesDir boundary: ${validSha}`,
    );
  }

  const targetFilePath = path.resolve(realPrefixDir, `${validSha}.${ext}`);
  if (!isWithinRoot(targetFilePath, realPrefixDir) || !isWithinRoot(targetFilePath, realTracesDir)) {
    throw makeTraceError(
      'ERR_TRACE_PATH_ESCAPE',
      `Trace blob path escapes tracesDir boundary: ${validSha}`,
    );
  }

  let preStat: fs.Stats;
  try {
    preStat = fs.lstatSync(targetFilePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
  if (preStat.isSymbolicLink()) {
    throw makeTraceError(
      'ERR_TRACE_SYMLINK',
      `Refusing to follow symlink trace blob: ${validSha}`,
    );
  }
  if (!preStat.isFile()) {
    throw makeTraceError(
      'ERR_TRACE_NOT_REGULAR_FILE',
      `Trace blob path is not a regular file: ${validSha}`,
    );
  }
  if (preStat.size > maxDiskBytes) {
    throw makeTraceError(
      'ERR_TRACE_BLOB_TOO_LARGE',
      `Trace blob exceeds max disk size (${preStat.size} > ${maxDiskBytes} bytes): ${validSha}`,
    );
  }

  let realFilePath: string;
  try {
    realFilePath = fs.realpathSync(targetFilePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
  if (!isWithinRoot(realFilePath, realPrefixDir) || !isWithinRoot(realFilePath, realTracesDir)) {
    throw makeTraceError(
      'ERR_TRACE_PATH_ESCAPE',
      `Resolved trace blob path escapes tracesDir boundary: ${validSha}`,
    );
  }

  let fd: number;
  try {
    fd = fs.openSync(targetFilePath, OPEN_TRACE_READ_FLAGS);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return undefined;
    if (code === 'ELOOP' || code === 'EMLINK') {
      throw makeTraceError(
        'ERR_TRACE_SYMLINK',
        `Refusing to follow symlink trace blob: ${validSha}`,
      );
    }
    throw err;
  }

  try {
    const fdStat = fs.fstatSync(fd);
    if (!fdStat.isFile()) {
      throw makeTraceError(
        'ERR_TRACE_NOT_REGULAR_FILE',
        `Trace blob descriptor is not a regular file: ${validSha}`,
      );
    }
    if (fdStat.dev !== preStat.dev || fdStat.ino !== preStat.ino) {
      throw makeTraceError(
        'ERR_TRACE_CONCURRENT_SWAP',
        `Concurrent trace blob swap detected before open: ${validSha}`,
      );
    }
    if (fdStat.size > maxDiskBytes) {
      throw makeTraceError(
        'ERR_TRACE_BLOB_TOO_LARGE',
        `Trace blob exceeds max disk size (${fdStat.size} > ${maxDiskBytes} bytes): ${validSha}`,
      );
    }

    let prefixPostStat: fs.Stats;
    let filePostStat: fs.Stats;
    try {
      prefixPostStat = fs.lstatSync(prefixDir);
      filePostStat = fs.lstatSync(targetFilePath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        throw makeTraceError(
          'ERR_TRACE_CONCURRENT_SWAP',
          `Trace blob disappeared during open verification: ${validSha}`,
        );
      }
      throw err;
    }
    if (
      prefixPostStat.isSymbolicLink() ||
      !prefixPostStat.isDirectory() ||
      prefixPostStat.dev !== prefixPreStat.dev ||
      prefixPostStat.ino !== prefixPreStat.ino ||
      filePostStat.isSymbolicLink() ||
      !filePostStat.isFile() ||
      filePostStat.dev !== fdStat.dev ||
      filePostStat.ino !== fdStat.ino
    ) {
      throw makeTraceError(
        'ERR_TRACE_CONCURRENT_SWAP',
        `Symlink or concurrent replacement detected for trace blob: ${validSha}`,
      );
    }

    const fdReal = readLinuxFdRealPath(fd);
    if (fdReal !== null) {
      if (
        fdReal.endsWith(' (deleted)') ||
        fdReal !== realFilePath ||
        !isWithinRoot(fdReal, realPrefixDir) ||
        !isWithinRoot(fdReal, realTracesDir)
      ) {
        throw makeTraceError(
          'ERR_TRACE_PATH_ESCAPE',
          `Opened trace blob descriptor escaped tracesDir boundary: ${validSha}`,
        );
      }
    }

    const chunks: Buffer[] = [];
    let total = 0;
    const chunkSize = Math.min(Math.max(fdStat.size || 4096, 4096), 65_536);
    while (true) {
      const toRead = Math.min(chunkSize, maxDiskBytes - total + 1);
      const chunk = Buffer.allocUnsafe(toRead);
      const bytesRead = fs.readSync(fd, chunk, 0, toRead, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxDiskBytes) {
        throw makeTraceError(
          'ERR_TRACE_BLOB_TOO_LARGE',
          `Trace blob exceeds max disk size (${total} > ${maxDiskBytes} bytes): ${validSha}`,
        );
      }
      chunks.push(bytesRead === toRead ? chunk : chunk.subarray(0, bytesRead));
    }
    return chunks.length === 0
      ? Buffer.alloc(0)
      : chunks.length === 1
        ? chunks[0]!
        : Buffer.concat(chunks, total);
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // ignore close error
    }
  }
}

/**
 * Reads and decompresses a CAS blob from disk with strict sha256/codec validation,
 * `tracesDir` boundary & `O_NOFOLLOW` symlink checks, and on-disk / zstd output caps.
 * Returns `undefined` if the file does not exist (`ENOENT`).
 * Throws on invalid sha256/codec, path escape/symlink violations, oversized blobs, or unexpected I/O / decompression errors.
 */
export function readTraceBlob(
  tracesDir: string,
  sha256: string,
  codec = 'zstd',
  opts?: ReadTraceBlobOptions,
): Buffer | undefined {
  const maxDiskBytes =
    opts?.maxDiskBytes !== undefined && Number.isFinite(opts.maxDiskBytes) && opts.maxDiskBytes > 0
      ? Math.floor(opts.maxDiskBytes)
      : MAX_TRACE_BLOB_DISK_BYTES;
  const maxDecompressedBytes =
    opts?.maxDecompressedBytes !== undefined &&
    Number.isFinite(opts.maxDecompressedBytes) &&
    opts.maxDecompressedBytes > 0
      ? Math.floor(opts.maxDecompressedBytes)
      : MAX_STEPS_DECOMPRESS_BYTES;

  // Enforce sha256 regex, codec allowlist, and normalized root containment before touching disk.
  const resolvedRoot = assertValidTracesDir(tracesDir);
  const validSha = assertValidTraceSha256(sha256);
  const validCodec = assertValidTraceCodec(codec);
  traceFilePath(resolvedRoot, validSha, validCodec);

  const compressed = readRegularTraceFileStrict(resolvedRoot, validSha, validCodec, maxDiskBytes);
  if (compressed === undefined) return undefined;

  if (validCodec === 'raw') {
    if (compressed.byteLength > maxDecompressedBytes) {
      throw makeTraceError(
        'ERR_TRACE_BLOB_TOO_LARGE',
        `Trace blob exceeds max output size (${compressed.byteLength} > ${maxDecompressedBytes} bytes): ${validSha}`,
      );
    }
    return compressed;
  }
  return zstdDecompressSync(compressed, { maxOutputLength: maxDecompressedBytes });
}

async function readRegularTraceFileStrictAsync(
  resolvedRoot: string,
  validSha: string,
  validCodec: TraceCodec,
  maxDiskBytes: number,
): Promise<Buffer | undefined> {
  let realTracesDir: string;
  try {
    realTracesDir = await fs.promises.realpath(resolvedRoot);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
  const rootStat = await fs.promises.stat(realTracesDir);
  if (!rootStat.isDirectory()) {
    throw makeTraceError('ERR_INVALID_TRACES_DIR', 'tracesDir is not a directory');
  }

  const prefix = validSha.slice(0, 2);
  const ext = validCodec === 'raw' ? 'raw' : 'zst';
  const prefixDir = path.resolve(realTracesDir, prefix);
  if (!isWithinRoot(prefixDir, realTracesDir)) {
    throw makeTraceError(
      'ERR_TRACE_PATH_ESCAPE',
      `Trace shard directory escapes tracesDir boundary: ${validSha}`,
    );
  }

  let prefixPreStat: fs.Stats;
  try {
    prefixPreStat = await fs.promises.lstat(prefixDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
  if (prefixPreStat.isSymbolicLink()) {
    throw makeTraceError(
      'ERR_TRACE_SYMLINK',
      `Refusing to follow symlink trace shard directory: ${prefix}`,
    );
  }
  if (!prefixPreStat.isDirectory()) {
    throw makeTraceError(
      'ERR_TRACE_NOT_REGULAR_FILE',
      `Trace shard path is not a directory: ${prefix}`,
    );
  }

  let realPrefixDir: string;
  try {
    realPrefixDir = await fs.promises.realpath(prefixDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
  if (!isWithinRoot(realPrefixDir, realTracesDir)) {
    throw makeTraceError(
      'ERR_TRACE_PATH_ESCAPE',
      `Resolved trace shard directory escapes tracesDir boundary: ${validSha}`,
    );
  }

  const targetFilePath = path.resolve(realPrefixDir, `${validSha}.${ext}`);
  if (!isWithinRoot(targetFilePath, realPrefixDir) || !isWithinRoot(targetFilePath, realTracesDir)) {
    throw makeTraceError(
      'ERR_TRACE_PATH_ESCAPE',
      `Trace blob path escapes tracesDir boundary: ${validSha}`,
    );
  }

  let preStat: fs.Stats;
  try {
    preStat = await fs.promises.lstat(targetFilePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
  if (preStat.isSymbolicLink()) {
    throw makeTraceError(
      'ERR_TRACE_SYMLINK',
      `Refusing to follow symlink trace blob: ${validSha}`,
    );
  }
  if (!preStat.isFile()) {
    throw makeTraceError(
      'ERR_TRACE_NOT_REGULAR_FILE',
      `Trace blob path is not a regular file: ${validSha}`,
    );
  }
  if (preStat.size > maxDiskBytes) {
    throw makeTraceError(
      'ERR_TRACE_BLOB_TOO_LARGE',
      `Trace blob exceeds max disk size (${preStat.size} > ${maxDiskBytes} bytes): ${validSha}`,
    );
  }

  let realFilePath: string;
  try {
    realFilePath = await fs.promises.realpath(targetFilePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
  if (!isWithinRoot(realFilePath, realPrefixDir) || !isWithinRoot(realFilePath, realTracesDir)) {
    throw makeTraceError(
      'ERR_TRACE_PATH_ESCAPE',
      `Resolved trace blob path escapes tracesDir boundary: ${validSha}`,
    );
  }

  let fh: fs.promises.FileHandle;
  try {
    fh = await fs.promises.open(targetFilePath, OPEN_TRACE_READ_FLAGS);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return undefined;
    if (code === 'ELOOP' || code === 'EMLINK') {
      throw makeTraceError(
        'ERR_TRACE_SYMLINK',
        `Refusing to follow symlink trace blob: ${validSha}`,
      );
    }
    throw err;
  }

  try {
    const fdStat = await fh.stat();
    if (!fdStat.isFile()) {
      throw makeTraceError(
        'ERR_TRACE_NOT_REGULAR_FILE',
        `Trace blob descriptor is not a regular file: ${validSha}`,
      );
    }
    if (fdStat.dev !== preStat.dev || fdStat.ino !== preStat.ino) {
      throw makeTraceError(
        'ERR_TRACE_CONCURRENT_SWAP',
        `Concurrent trace blob swap detected before open: ${validSha}`,
      );
    }
    if (fdStat.size > maxDiskBytes) {
      throw makeTraceError(
        'ERR_TRACE_BLOB_TOO_LARGE',
        `Trace blob exceeds max disk size (${fdStat.size} > ${maxDiskBytes} bytes): ${validSha}`,
      );
    }

    let prefixPostStat: fs.Stats;
    let filePostStat: fs.Stats;
    try {
      [prefixPostStat, filePostStat] = await Promise.all([
        fs.promises.lstat(prefixDir),
        fs.promises.lstat(targetFilePath),
      ]);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        throw makeTraceError(
          'ERR_TRACE_CONCURRENT_SWAP',
          `Trace blob disappeared during open verification: ${validSha}`,
        );
      }
      throw err;
    }
    if (
      prefixPostStat.isSymbolicLink() ||
      !prefixPostStat.isDirectory() ||
      prefixPostStat.dev !== prefixPreStat.dev ||
      prefixPostStat.ino !== prefixPreStat.ino ||
      filePostStat.isSymbolicLink() ||
      !filePostStat.isFile() ||
      filePostStat.dev !== fdStat.dev ||
      filePostStat.ino !== fdStat.ino
    ) {
      throw makeTraceError(
        'ERR_TRACE_CONCURRENT_SWAP',
        `Symlink or concurrent replacement detected for trace blob: ${validSha}`,
      );
    }

    const fdReal = await readLinuxFdRealPathAsync(fh.fd);
    if (fdReal !== null) {
      if (
        fdReal.endsWith(' (deleted)') ||
        fdReal !== realFilePath ||
        !isWithinRoot(fdReal, realPrefixDir) ||
        !isWithinRoot(fdReal, realTracesDir)
      ) {
        throw makeTraceError(
          'ERR_TRACE_PATH_ESCAPE',
          `Opened trace blob descriptor escaped tracesDir boundary: ${validSha}`,
        );
      }
    }

    const chunks: Buffer[] = [];
    let total = 0;
    const chunkSize = Math.min(Math.max(fdStat.size || 4096, 4096), 65_536);
    while (true) {
      const toRead = Math.min(chunkSize, maxDiskBytes - total + 1);
      const chunk = Buffer.allocUnsafe(toRead);
      const { bytesRead } = await fh.read(chunk, 0, toRead, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxDiskBytes) {
        throw makeTraceError(
          'ERR_TRACE_BLOB_TOO_LARGE',
          `Trace blob exceeds max disk size (${total} > ${maxDiskBytes} bytes): ${validSha}`,
        );
      }
      chunks.push(bytesRead === toRead ? chunk : chunk.subarray(0, bytesRead));
    }
    return chunks.length === 0
      ? Buffer.alloc(0)
      : chunks.length === 1
        ? chunks[0]!
        : Buffer.concat(chunks, total);
  } finally {
    try {
      await fh.close();
    } catch {
      // ignore close error
    }
  }
}

/**
 * Non-blocking async mirror of `readTraceBlob` that runs filesystem reads and
 * zstd decompression off the main event loop via `fs.promises` and `node:zlib`.
 */
export async function readTraceBlobAsync(
  tracesDir: string,
  sha256: string,
  codec = 'zstd',
  opts?: ReadTraceBlobOptions,
): Promise<Buffer | undefined> {
  const maxDiskBytes =
    opts?.maxDiskBytes !== undefined && Number.isFinite(opts.maxDiskBytes) && opts.maxDiskBytes > 0
      ? Math.floor(opts.maxDiskBytes)
      : MAX_TRACE_BLOB_DISK_BYTES;
  const maxDecompressedBytes =
    opts?.maxDecompressedBytes !== undefined &&
    Number.isFinite(opts.maxDecompressedBytes) &&
    opts.maxDecompressedBytes > 0
      ? Math.floor(opts.maxDecompressedBytes)
      : MAX_STEPS_DECOMPRESS_BYTES;

  const resolvedRoot = assertValidTracesDir(tracesDir);
  const validSha = assertValidTraceSha256(sha256);
  const validCodec = assertValidTraceCodec(codec);
  traceFilePath(resolvedRoot, validSha, validCodec);

  const compressed = await readRegularTraceFileStrictAsync(resolvedRoot, validSha, validCodec, maxDiskBytes);
  if (compressed === undefined) return undefined;

  if (validCodec === 'raw') {
    if (compressed.byteLength > maxDecompressedBytes) {
      throw makeTraceError(
        'ERR_TRACE_BLOB_TOO_LARGE',
        `Trace blob exceeds max output size (${compressed.byteLength} > ${maxDecompressedBytes} bytes): ${validSha}`,
      );
    }
    return compressed;
  }
  return await zstdDecompressAsync(compressed, { maxOutputLength: maxDecompressedBytes });
}

/**
 * On-demand cold read for `toolN` / `msgN` traces.
 * Accepts either a wrapper with `.raw` (e.g. KernelDb) or a read-only DatabaseSync handle.
 *
 * Minimalist rule:
 * - Within retention (or pinned) and blob exists -> returns original UTF-8 text.
 * - Expired, missing index, invalid sha256/codec, symlink/boundary violation, or blob purged ->
 *   silently returns EXPIRED_TOOL_PLACEHOLDER (no throw, no console.warn).
 */
export function readTraceFromIndexRow(
  row: TraceIndexRow | undefined,
  tracesDir: string,
  id: string,
  now: number = Date.now(),
): ReadTraceResult {
  if (!row) {
    return { hit: false, id, content: EXPIRED_TOOL_PLACEHOLDER, reason: 'missing_index' };
  }

  if (row.pinned === 0 && row.expires_at !== null && row.expires_at <= now) {
    return { hit: false, id, content: EXPIRED_TOOL_PLACEHOLDER, reason: 'expired' };
  }

  const codec = row.codec || CAS_CODEC;
  if (!isValidTraceSha256(row.sha256) || !isValidTraceCodec(codec)) {
    return { hit: false, id, content: EXPIRED_TOOL_PLACEHOLDER, reason: 'missing_blob' };
  }

  try {
    const buf = readTraceBlob(tracesDir, row.sha256, codec);
    if (buf === undefined) {
      return { hit: false, id, content: EXPIRED_TOOL_PLACEHOLDER, reason: 'missing_blob' };
    }
    return {
      hit: true,
      id,
      content: buf.toString('utf8'),
      sha256: row.sha256,
      bytes: row.bytes,
    };
  } catch {
    return { hit: false, id, content: EXPIRED_TOOL_PLACEHOLDER, reason: 'missing_blob' };
  }
}

export function readTrace(
  db: DbHandleLike,
  tracesDir: string,
  id: string,
  now: number = Date.now(),
): ReadTraceResult {
  const rawDb = 'raw' in db ? db.raw : db;
  const row = rawDb
    .prepare(
      `SELECT id, sha256, bytes, compressed_bytes, codec, created_at, expires_at, pinned
       FROM trace_index
       WHERE id = ?`,
    )
    .get(id) as TraceIndexRow | undefined;

  return readTraceFromIndexRow(row, tracesDir, id, now);
}

/**
 * Resolve persisted turn steps from message metadata:
 * - Preserves legacy inline `meta.steps` arrays (100% backward compatible).
 * - Transparently hydrates externalized `meta.stepsCasSha256` JSON arrays from CAS.
 * Returns `undefined` when absent, unreadable, oversized, expired/missing from CAS, or invalid JSON.
 */
export function resolveMetaSteps(
  meta: Record<string, unknown> | null | undefined,
  tracesDir: string | null | undefined,
  opts?: ReadTraceBlobOptions,
): unknown[] | undefined {
  if (!meta) return undefined;
  if (Array.isArray(meta.steps) && meta.steps.length > 0) {
    return meta.steps;
  }
  const sha256 = typeof meta.stepsCasSha256 === 'string' ? meta.stepsCasSha256.trim() : '';
  if (!sha256 || !tracesDir || !isValidTraceSha256(sha256)) return undefined;
  try {
    const buf = readTraceBlob(tracesDir, sha256, CAS_CODEC, {
      maxDiskBytes: opts?.maxDiskBytes ?? MAX_TRACE_BLOB_DISK_BYTES,
      maxDecompressedBytes: opts?.maxDecompressedBytes ?? MAX_STEPS_DECOMPRESS_BYTES,
    });
    if (!buf) return undefined;
    const parsed = JSON.parse(buf.toString('utf8')) as unknown;
    return Array.isArray(parsed) && parsed.length > 0 ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Non-blocking async mirror of `resolveMetaSteps` that hydrates `meta.stepsCasSha256`
 * off the main event loop via `readTraceBlobAsync`.
 */
export async function resolveMetaStepsAsync(
  meta: Record<string, unknown> | null | undefined,
  tracesDir: string | null | undefined,
  opts?: ReadTraceBlobOptions,
): Promise<unknown[] | undefined> {
  if (!meta) return undefined;
  if (Array.isArray(meta.steps) && meta.steps.length > 0) {
    return meta.steps;
  }
  const sha256 = typeof meta.stepsCasSha256 === 'string' ? meta.stepsCasSha256.trim() : '';
  if (!sha256 || !tracesDir || !isValidTraceSha256(sha256)) return undefined;
  try {
    const buf = await readTraceBlobAsync(tracesDir, sha256, CAS_CODEC, {
      maxDiskBytes: opts?.maxDiskBytes ?? MAX_TRACE_BLOB_DISK_BYTES,
      maxDecompressedBytes: opts?.maxDecompressedBytes ?? MAX_STEPS_DECOMPRESS_BYTES,
    });
    if (!buf) return undefined;
    const parsed = JSON.parse(buf.toString('utf8')) as unknown;
    return Array.isArray(parsed) && parsed.length > 0 ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export function readTraceText(
  db: DbHandleLike,
  tracesDir: string,
  id: string,
  now: number = Date.now(),
): string {
  return readTrace(db, tracesDir, id, now).content;
}

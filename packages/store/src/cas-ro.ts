import fs from 'node:fs';
import path from 'node:path';
import { zstdDecompressSync } from 'node:zlib';
import type {
  DbHandleLike, NormalizedReadBlobLimits, OversizedTraceBlobInfo, ReadBodyResult, ReadTraceBlobOptions,
  ReadTraceResult, StrictTraceReaderDeps, TraceCodec, TraceIndexRow,
} from './cas-ro/types.ts';

export type {
  DbHandleLike, OversizedTraceBlobInfo, ReadBodyResult, ReadTraceBlobOptions, ReadTraceResult, TraceCodec, TraceIndexRow,
} from './cas-ro/types.ts';

/** Uses Node v24 native `node:zlib` zstd with zero external dependencies or subprocess overhead. */
export const CAS_CODEC = 'zstd' as const;
export const ALLOWED_TRACE_CODECS = ['raw', 'zstd'] as const;
export const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
export const MAX_TRACE_BLOB_DISK_BYTES = 32 * 1024 * 1024;
export const MAX_STEPS_DECOMPRESS_BYTES = 32 * 1024 * 1024;

/** Fixed silent placeholder returned when a toolN/trace cold blob is expired or purged. */
export const EXPIRED_TOOL_PLACEHOLDER = '[output expired]';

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
    throw makeTraceError('ERR_INVALID_TRACE_SHA256', 'Invalid trace sha256: expected 64 lowercase hexadecimal characters');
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
  if (!targetPath || !rootPath || targetPath.includes('\0') || rootPath.includes('\0')) return false;
  const rel = path.relative(path.resolve(rootPath), path.resolve(targetPath));
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function assertWithinRoots(targetPath: string, roots: readonly string[], message: string): void {
  for (const root of roots) {
    if (!isWithinRoot(targetPath, root)) throw makeTraceError('ERR_TRACE_PATH_ESCAPE', message);
  }
}

function tryEnoent<T>(fn: () => T): T | undefined {
  try {
    return fn();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
}

function readLinuxFdRealPath(fd: number): string | null {
  if (process.platform !== 'linux') return null;
  try {
    return fs.readlinkSync(`/proc/self/fd/${fd}`) || null;
  } catch {
    return null;
  }
}

function normalizeReadBlobLimits(opts?: ReadTraceBlobOptions): NormalizedReadBlobLimits {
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
  return { maxDiskBytes, maxDecompressedBytes };
}

function validatePrefixDirStat(prefixPreStat: fs.Stats, prefix: string): void {
  if (prefixPreStat.isSymbolicLink()) {
    throw makeTraceError('ERR_TRACE_SYMLINK', `Refusing to follow symlink trace shard directory: ${prefix}`);
  }
  if (!prefixPreStat.isDirectory()) {
    throw makeTraceError('ERR_TRACE_NOT_REGULAR_FILE', `Trace shard path is not a directory: ${prefix}`);
  }
}

function validateBlobPreStat(preStat: fs.Stats, validSha: string, maxDiskBytes: number): void {
  if (preStat.isSymbolicLink()) {
    throw makeTraceError('ERR_TRACE_SYMLINK', `Refusing to follow symlink trace blob: ${validSha}`);
  }
  if (!preStat.isFile()) {
    throw makeTraceError('ERR_TRACE_NOT_REGULAR_FILE', `Trace blob path is not a regular file: ${validSha}`);
  }
  if (preStat.size > maxDiskBytes) {
    throw makeTraceError(
      'ERR_TRACE_BLOB_TOO_LARGE',
      `Trace blob exceeds max disk size (${preStat.size} > ${maxDiskBytes} bytes): ${validSha}`,
    );
  }
}

function validateOpenedFdStat(fdStat: fs.Stats, preStat: fs.Stats, validSha: string, maxDiskBytes: number): void {
  if (!fdStat.isFile()) {
    throw makeTraceError('ERR_TRACE_NOT_REGULAR_FILE', `Trace blob descriptor is not a regular file: ${validSha}`);
  }
  if (fdStat.dev !== preStat.dev || fdStat.ino !== preStat.ino) {
    throw makeTraceError('ERR_TRACE_CONCURRENT_SWAP', `Concurrent trace blob swap detected before open: ${validSha}`);
  }
  if (fdStat.size > maxDiskBytes) {
    throw makeTraceError(
      'ERR_TRACE_BLOB_TOO_LARGE',
      `Trace blob exceeds max disk size (${fdStat.size} > ${maxDiskBytes} bytes): ${validSha}`,
    );
  }
}

function validatePostOpenInodes(
  prefixPre: fs.Stats, prefixPost: fs.Stats, fdStat: fs.Stats, filePost: fs.Stats, validSha: string,
): void {
  const unchanged =
    !prefixPost.isSymbolicLink() && prefixPost.isDirectory() &&
    prefixPost.dev === prefixPre.dev && prefixPost.ino === prefixPre.ino &&
    !filePost.isSymbolicLink() && filePost.isFile() &&
    filePost.dev === fdStat.dev && filePost.ino === fdStat.ino;
  if (!unchanged) {
    throw makeTraceError('ERR_TRACE_CONCURRENT_SWAP', `Symlink or concurrent replacement detected for trace blob: ${validSha}`);
  }
}

function validateFdRealPath(
  fdReal: string | null, realFilePath: string, realPrefixDir: string, realTracesDir: string, validSha: string,
): void {
  if (
    fdReal !== null &&
    (fdReal.endsWith(' (deleted)') || fdReal !== realFilePath ||
      !isWithinRoot(fdReal, realPrefixDir) || !isWithinRoot(fdReal, realTracesDir))
  ) {
    throw makeTraceError('ERR_TRACE_PATH_ESCAPE', `Opened trace blob descriptor escaped tracesDir boundary: ${validSha}`);
  }
}

function concatReadChunks(chunks: Buffer[], total: number): Buffer {
  if (chunks.length === 0) return Buffer.alloc(0);
  return chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total);
}

function assertRawOutputSize(buf: Buffer, maxDecompressedBytes: number, validSha: string): void {
  if (buf.byteLength > maxDecompressedBytes) {
    throw makeTraceError(
      'ERR_TRACE_BLOB_TOO_LARGE',
      `Trace blob exceeds max output size (${buf.byteLength} > ${maxDecompressedBytes} bytes): ${validSha}`,
    );
  }
}

function parseResolvedMetaSteps(buf: Buffer): unknown[] | undefined {
  const parsed = JSON.parse(buf.toString('utf8')) as unknown;
  return Array.isArray(parsed) && parsed.length > 0 ? parsed : undefined;
}

export function traceFilePath(tracesDir: string, sha256: string, codec = 'zstd'): string {
  const resolvedRoot = assertValidTracesDir(tracesDir);
  const validSha = assertValidTraceSha256(sha256);
  const validCodec = assertValidTraceCodec(codec);
  const prefixDir = path.resolve(resolvedRoot, validSha.slice(0, 2));
  const filePath = path.resolve(prefixDir, `${validSha}.${validCodec === 'raw' ? 'raw' : 'zst'}`);
  assertWithinRoots(prefixDir, [resolvedRoot], `Trace path escapes tracesDir boundary: ${validSha}`);
  assertWithinRoots(filePath, [prefixDir, resolvedRoot], `Trace path escapes tracesDir boundary: ${validSha}`);
  return filePath;
}

export function getTraceBlobPath(tracesDir: string, sha256: string): string {
  return traceFilePath(tracesDir, sha256, CAS_CODEC);
}

function readRegularTraceFileStrict(
  resolvedRoot: string, validSha: string, validCodec: TraceCodec, maxDiskBytes: number,
): Buffer | undefined {
  const realTracesDir = tryEnoent(() => fs.realpathSync(resolvedRoot));
  if (realTracesDir === undefined) return undefined;
  if (!fs.statSync(realTracesDir).isDirectory()) {
    throw makeTraceError('ERR_INVALID_TRACES_DIR', 'tracesDir is not a directory');
  }

  const prefix = validSha.slice(0, 2);
  const prefixDir = path.resolve(realTracesDir, prefix);
  assertWithinRoots(prefixDir, [realTracesDir], `Trace shard directory escapes tracesDir boundary: ${validSha}`);

  const prefixPreStat = tryEnoent(() => fs.lstatSync(prefixDir));
  if (prefixPreStat === undefined) return undefined;
  validatePrefixDirStat(prefixPreStat, prefix);

  const realPrefixDir = tryEnoent(() => fs.realpathSync(prefixDir));
  if (realPrefixDir === undefined) return undefined;
  assertWithinRoots(realPrefixDir, [realTracesDir], `Resolved trace shard directory escapes tracesDir boundary: ${validSha}`);

  const targetFilePath = path.resolve(realPrefixDir, `${validSha}.${validCodec === 'raw' ? 'raw' : 'zst'}`);
  assertWithinRoots(targetFilePath, [realPrefixDir, realTracesDir], `Trace blob path escapes tracesDir boundary: ${validSha}`);

  const preStat = tryEnoent(() => fs.lstatSync(targetFilePath));
  if (preStat === undefined) return undefined;
  validateBlobPreStat(preStat, validSha, maxDiskBytes);

  const realFilePath = tryEnoent(() => fs.realpathSync(targetFilePath));
  if (realFilePath === undefined) return undefined;
  assertWithinRoots(realFilePath, [realPrefixDir, realTracesDir], `Resolved trace blob path escapes tracesDir boundary: ${validSha}`);

  let fd: number;
  try {
    fd = fs.openSync(targetFilePath, OPEN_TRACE_READ_FLAGS);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return undefined;
    if (code === 'ELOOP' || code === 'EMLINK') {
      throw makeTraceError('ERR_TRACE_SYMLINK', `Refusing to follow symlink trace blob: ${validSha}`);
    }
    throw err;
  }

  try {
    const fdStat = fs.fstatSync(fd);
    validateOpenedFdStat(fdStat, preStat, validSha, maxDiskBytes);

    let prefixPostStat: fs.Stats;
    let filePostStat: fs.Stats;
    try {
      prefixPostStat = fs.lstatSync(prefixDir);
      filePostStat = fs.lstatSync(targetFilePath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        throw makeTraceError('ERR_TRACE_CONCURRENT_SWAP', `Trace blob disappeared during open verification: ${validSha}`);
      }
      throw err;
    }
    validatePostOpenInodes(prefixPreStat, prefixPostStat, fdStat, filePostStat, validSha);
    validateFdRealPath(readLinuxFdRealPath(fd), realFilePath, realPrefixDir, realTracesDir, validSha);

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
        throw makeTraceError('ERR_TRACE_BLOB_TOO_LARGE', `Trace blob exceeds max disk size (${total} > ${maxDiskBytes} bytes): ${validSha}`);
      }
      chunks.push(bytesRead === toRead ? chunk : chunk.subarray(0, bytesRead));
    }
    return concatReadChunks(chunks, total);
  } finally {
    try { fs.closeSync(fd); } catch { /* ignore close error */ }
  }
}

const STRICT_TRACE_READER_DEPS: StrictTraceReaderDeps = {
  openTraceReadFlags: OPEN_TRACE_READ_FLAGS,
  casCodec: CAS_CODEC,
  maxDiskBytesDefault: MAX_TRACE_BLOB_DISK_BYTES,
  maxDecompressedBytesDefault: MAX_STEPS_DECOMPRESS_BYTES,
  makeTraceError, assertValidTracesDir, assertValidTraceSha256, assertValidTraceCodec,
  traceFilePath, assertWithinRoots, normalizeReadBlobLimits, validatePrefixDirStat,
  validateBlobPreStat, validateOpenedFdStat, validatePostOpenInodes, validateFdRealPath,
  concatReadChunks, assertRawOutputSize, parseResolvedMetaSteps,
};

type AsyncReaderModule = typeof import('./cas-ro/async-reader.ts');
let cachedAsyncReader: AsyncReaderModule | null = null;
let pendingAsyncReader: Promise<AsyncReaderModule> | null = null;

async function loadAsyncReader(): Promise<AsyncReaderModule> {
  if (cachedAsyncReader) return cachedAsyncReader;
  if (!pendingAsyncReader) {
    pendingAsyncReader = import('./cas-ro/async-reader.ts')
      .then((mod) => { cachedAsyncReader = mod; return mod; })
      .catch((err) => { pendingAsyncReader = null; throw err; });
  }
  return await pendingAsyncReader;
}

/**
 * Reads and decompresses a CAS blob from disk with strict sha256/codec validation,
 * `tracesDir` boundary & `O_NOFOLLOW` symlink checks, and on-disk / zstd output caps.
 */
export function readTraceBlob(
  tracesDir: string, sha256: string, codec = 'zstd', opts?: ReadTraceBlobOptions,
): Buffer | undefined {
  const { maxDiskBytes, maxDecompressedBytes } = normalizeReadBlobLimits(opts);
  const resolvedRoot = assertValidTracesDir(tracesDir);
  const validSha = assertValidTraceSha256(sha256);
  const validCodec = assertValidTraceCodec(codec);
  traceFilePath(resolvedRoot, validSha, validCodec);

  const compressed = readRegularTraceFileStrict(resolvedRoot, validSha, validCodec, maxDiskBytes);
  if (compressed === undefined) return undefined;

  if (validCodec === 'raw') {
    assertRawOutputSize(compressed, maxDecompressedBytes, validSha);
    return compressed;
  }
  return zstdDecompressSync(compressed, { maxOutputLength: maxDecompressedBytes });
}

/** Returns true when a CAS read failed solely because the blob exceeded the read size cap. */
export function isTraceBlobTooLargeError(err: unknown): boolean {
  const code = err && typeof err === 'object' ? (err as { code?: unknown }).code : undefined;
  return code === 'ERR_TRACE_BLOB_TOO_LARGE' || code === 'ERR_BUFFER_TOO_LARGE';
}

/** Formats a clear bounded placeholder for a single trace blob exceeding the CAS read cap. */
export function formatOversizedTraceBlobPlaceholder(opts: {
  sha256: string;
  bytes?: number;
  diskBytes?: number;
  maxBytes?: number;
}): string {
  const cap =
    typeof opts.maxBytes === 'number' && Number.isFinite(opts.maxBytes) && opts.maxBytes > 0
      ? Math.floor(opts.maxBytes)
      : MAX_STEPS_DECOMPRESS_BYTES;
  const capMiB = Math.round((cap / (1024 * 1024)) * 10) / 10;
  const hasUncompressed = typeof opts.bytes === 'number' && Number.isFinite(opts.bytes) && opts.bytes > 0;
  const hasDisk = typeof opts.diskBytes === 'number' && Number.isFinite(opts.diskBytes) && opts.diskBytes > 0;
  if (hasUncompressed) {
    const exactBytes = Math.floor(opts.bytes!);
    const sizeMiB = (exactBytes / (1024 * 1024)).toFixed(1);
    return `[Trace blob omitted: ${exactBytes} bytes (${sizeMiB} MiB) exceeds ${cap} byte (${capMiB} MiB) read cap; sha256=${opts.sha256}]`;
  }
  if (hasDisk) {
    const exactDisk = Math.floor(opts.diskBytes!);
    return `[Trace blob omitted: exceeds ${cap} byte (${capMiB} MiB) read cap (${exactDisk} bytes on disk); sha256=${opts.sha256}]`;
  }
  return `[Trace blob omitted: exceeds ${cap} byte (${capMiB} MiB) read cap; sha256=${opts.sha256}]`;
}

/** Non-blocking async mirror of `readTraceBlob` using `fs.promises` and async `zstdDecompress`. */
export async function readTraceBlobAsync(
  tracesDir: string, sha256: string, codec = 'zstd', opts?: ReadTraceBlobOptions,
): Promise<Buffer | undefined> {
  const reader = cachedAsyncReader ?? (await loadAsyncReader());
  return await reader.readTraceBlobAsyncWithDeps(tracesDir, sha256, codec, opts, STRICT_TRACE_READER_DEPS);
}

/**
 * Inspects an oversized CAS blob's size metadata (on-disk bytes and zstd Frame_Content_Size
 * when present) using the same strict `tracesDir` boundary and `O_NOFOLLOW` verification,
 * reading at most 18 header bytes without decompressing the payload.
 */
export async function inspectOversizedTraceBlobAsync(
  tracesDir: string, sha256: string, codec = 'zstd',
): Promise<OversizedTraceBlobInfo | undefined> {
  const reader = cachedAsyncReader ?? (await loadAsyncReader());
  return await reader.inspectOversizedTraceBlobAsyncWithDeps(tracesDir, sha256, codec, STRICT_TRACE_READER_DEPS);
}

/** On-demand cold read for `toolN` / `msgN` traces; silently returns EXPIRED_TOOL_PLACEHOLDER on expiry/miss. */
export function readTraceFromIndexRow(
  row: TraceIndexRow | undefined, tracesDir: string, id: string, now: number = Date.now(),
): ReadTraceResult {
  if (!row) return { hit: false, id, content: EXPIRED_TOOL_PLACEHOLDER, reason: 'missing_index' };
  if (row.pinned === 0 && row.expires_at !== null && row.expires_at <= now) {
    return { hit: false, id, content: EXPIRED_TOOL_PLACEHOLDER, reason: 'expired' };
  }
  const codec = row.codec || CAS_CODEC;
  if (!isValidTraceSha256(row.sha256) || !isValidTraceCodec(codec)) {
    return { hit: false, id, content: EXPIRED_TOOL_PLACEHOLDER, reason: 'missing_blob' };
  }
  try {
    const buf = readTraceBlob(tracesDir, row.sha256, codec);
    if (buf === undefined) return { hit: false, id, content: EXPIRED_TOOL_PLACEHOLDER, reason: 'missing_blob' };
    return { hit: true, id, content: buf.toString('utf8'), sha256: row.sha256, bytes: row.bytes };
  } catch {
    return { hit: false, id, content: EXPIRED_TOOL_PLACEHOLDER, reason: 'missing_blob' };
  }
}

export function readTrace(db: DbHandleLike, tracesDir: string, id: string, now: number = Date.now()): ReadTraceResult {
  const rawDb = 'raw' in db ? db.raw : db;
  const row = rawDb
    .prepare(
      `SELECT id, sha256, bytes, compressed_bytes, codec, created_at, expires_at, pinned
       FROM trace_index WHERE id = ?`,
    )
    .get(id) as TraceIndexRow | undefined;
  return readTraceFromIndexRow(row, tracesDir, id, now);
}

function classifyMetaSteps(
  meta: Record<string, unknown> | null | undefined,
  tracesDir: string | null | undefined,
): { kind: 'inline'; steps: unknown[] } | { kind: 'cas'; sha256: string; tracesDir: string } | { kind: 'none' } {
  if (!meta) return { kind: 'none' };
  if (Array.isArray(meta.steps) && meta.steps.length > 0) return { kind: 'inline', steps: meta.steps };
  const sha256 = typeof meta.stepsCasSha256 === 'string' ? meta.stepsCasSha256.trim() : '';
  if (!sha256 || !tracesDir || !isValidTraceSha256(sha256)) return { kind: 'none' };
  return { kind: 'cas', sha256, tracesDir };
}

/** Resolve persisted turn steps from inline `meta.steps` or externalized `meta.stepsCasSha256`. */
export function resolveMetaSteps(
  meta: Record<string, unknown> | null | undefined, tracesDir: string | null | undefined, opts?: ReadTraceBlobOptions,
): unknown[] | undefined {
  const target = classifyMetaSteps(meta, tracesDir);
  if (target.kind === 'none') return undefined;
  if (target.kind === 'inline') return target.steps;
  try {
    const buf = readTraceBlob(target.tracesDir, target.sha256, CAS_CODEC, {
      maxDiskBytes: opts?.maxDiskBytes ?? MAX_TRACE_BLOB_DISK_BYTES,
      maxDecompressedBytes: opts?.maxDecompressedBytes ?? MAX_STEPS_DECOMPRESS_BYTES,
    });
    return buf ? parseResolvedMetaSteps(buf) : undefined;
  } catch {
    return undefined;
  }
}

/** Non-blocking async mirror of `resolveMetaSteps` via `readTraceBlobAsync`. */
export async function resolveMetaStepsAsync(
  meta: Record<string, unknown> | null | undefined, tracesDir: string | null | undefined, opts?: ReadTraceBlobOptions,
): Promise<unknown[] | undefined> {
  const target = classifyMetaSteps(meta, tracesDir);
  if (target.kind === 'none') return undefined;
  if (target.kind === 'inline') return target.steps;
  const reader = cachedAsyncReader ?? (await loadAsyncReader());
  return await reader.resolveMetaStepsAsyncWithDeps(target.sha256, target.tracesDir, opts, STRICT_TRACE_READER_DEPS);
}

export function readTraceText(db: DbHandleLike, tracesDir: string, id: string, now: number = Date.now()): string {
  return readTrace(db, tracesDir, id, now).content;
}

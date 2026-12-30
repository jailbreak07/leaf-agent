// Content hashing, zstd/raw codec verification, and symlink-hardened atomic filesystem I/O for CAS blobs.

import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { zstdCompress, zstdCompressSync, zstdDecompress, zstdDecompressSync } from 'node:zlib';
import { BlobIntegrityError, type BlobCodec } from './contract.ts';

const zstdCompressAsync = promisify(zstdCompress);
const zstdDecompressAsync = promisify(zstdDecompress);

const ASYNC_IO_CHUNK_BYTES = 256 * 1024;
const ASYNC_HASH_YIELD_THRESHOLD_BYTES = 256 * 1024;
const ASYNC_HASH_CHUNK_BYTES = 1024 * 1024;

const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
export const OPEN_WRITE_FLAGS = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW;
export const OPEN_READ_FLAGS = fs.constants.O_RDONLY | O_NOFOLLOW;
export const MAX_TRACE_REF_BYTES = 1024;
export const WIN_RESERVED_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

export const computeSha256 = (content: string | Buffer): string =>
  crypto.createHash('sha256').update(typeof content === 'string' ? Buffer.from(content, 'utf8') : content).digest('hex');

export async function computeSha256Async(content: string | Buffer): Promise<string> {
  const buf = typeof content === 'string' ? Buffer.from(content, 'utf8') : content;
  if (buf.byteLength <= ASYNC_HASH_YIELD_THRESHOLD_BYTES) {
    return crypto.createHash('sha256').update(buf).digest('hex');
  }
  const hasher = crypto.createHash('sha256');
  for (let offset = 0; offset < buf.byteLength; offset += ASYNC_HASH_CHUNK_BYTES) {
    hasher.update(buf.subarray(offset, Math.min(buf.byteLength, offset + ASYNC_HASH_CHUNK_BYTES)));
    if (offset + ASYNC_HASH_CHUNK_BYTES < buf.byteLength) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }
  return hasher.digest('hex');
}

export function checkSize(size: number, limit: number): void {
  if (size > limit) {
    throw Object.assign(new Error(`CAS blob size ${size} exceeds maxDecompressBytes (${limit})`), {
      code: 'ERR_BUFFER_TOO_LARGE',
    });
  }
}

// Allow zstd framing and incompressible input overhead, including tiny payloads.
export function storedLimit(codec: BlobCodec, limit: number): number {
  return codec === 'raw' ? limit : limit + Math.ceil(limit / 256) + 64;
}

export function encodeBlobSync(rawBuf: Buffer, codec: BlobCodec): Buffer {
  return codec === 'zstd' ? zstdCompressSync(rawBuf) : rawBuf;
}

export async function encodeBlobAsync(rawBuf: Buffer, codec: BlobCodec): Promise<Buffer> {
  return codec === 'zstd' ? await zstdCompressAsync(rawBuf) : rawBuf;
}

export function decodeBlobSync(storedBuf: Buffer, codec: BlobCodec, expectedSha256: string, maxDecompressBytes: number): Buffer {
  if (codec === 'raw') checkSize(storedBuf.byteLength, maxDecompressBytes);
  const raw = codec === 'zstd' ? zstdDecompressSync(storedBuf, { maxOutputLength: maxDecompressBytes }) : storedBuf;
  const actual = computeSha256(raw);
  if (actual !== expectedSha256) throw new BlobIntegrityError(expectedSha256, actual);
  return raw;
}

export async function decodeBlobAsync(
  storedBuf: Buffer,
  codec: BlobCodec,
  expectedSha256: string,
  maxDecompressBytes: number,
): Promise<Buffer> {
  if (codec === 'raw') checkSize(storedBuf.byteLength, maxDecompressBytes);
  const raw = codec === 'zstd'
    ? await zstdDecompressAsync(storedBuf, { maxOutputLength: maxDecompressBytes })
    : storedBuf;
  const actual = await computeSha256Async(raw);
  if (actual !== expectedSha256) throw new BlobIntegrityError(expectedSha256, actual);
  return raw;
}

export function assertNotSymlinkIfExists(p: string): void {
  try {
    const st = fs.lstatSync(p);
    if (st.isSymbolicLink()) throw new Error(`Refusing symlink in CAS path: ${path.basename(p)}`);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw err;
  }
}

export async function assertNotSymlinkIfExistsAsync(p: string): Promise<void> {
  try {
    const st = await fsp.lstat(p);
    if (st.isSymbolicLink()) throw new Error(`Refusing symlink in CAS path: ${path.basename(p)}`);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw err;
  }
}

function writeAllSync(fd: number, buf: Buffer): void {
  let offset = 0;
  while (offset < buf.byteLength) {
    const written = fs.writeSync(fd, buf, offset, buf.byteLength - offset);
    if (written <= 0) throw new Error('Short write to CAS temporary file');
    offset += written;
  }
}

export async function writeAllToHandleAsync(
  fh: fsp.FileHandle,
  data: Buffer,
  opts?: { chunkBytes?: number; shortWriteError?: string },
): Promise<void> {
  const chunkBytes = opts?.chunkBytes ?? ASYNC_IO_CHUNK_BYTES;
  let offset = 0;
  while (offset < data.byteLength) {
    const chunkLen = Math.min(chunkBytes, data.byteLength - offset);
    const { bytesWritten } = await fh.write(data, offset, chunkLen);
    if (bytesWritten <= 0) {
      throw new Error(opts?.shortWriteError ?? 'Short write to temporary file');
    }
    offset += bytesWritten;
  }
}

export function readBounded(fd: number, size: number, limit: number): Buffer {
  checkSize(size, limit);
  // Restrict the actual reads even if the file grows after fstat.
  const buf = Buffer.allocUnsafe(size);
  let offset = 0;
  while (offset < size) {
    const n = fs.readSync(fd, buf, offset, size - offset, null);
    if (!n) break;
    offset += n;
  }
  return buf.subarray(0, offset);
}

export async function readBoundedAsync(fh: fsp.FileHandle, size: number, limit: number): Promise<Buffer> {
  checkSize(size, limit);
  const buf = Buffer.allocUnsafe(size);
  let offset = 0;
  while (offset < size) {
    const chunkLen = Math.min(ASYNC_IO_CHUNK_BYTES, size - offset);
    const { bytesRead } = await fh.read(buf, offset, chunkLen, null);
    if (!bytesRead) break;
    offset += bytesRead;
  }
  return buf.subarray(0, offset);
}

export function readFileNoFollowSync(filePath: string, maxBytes: number): Buffer {
  let fd: number | null = null;
  try {
    try {
      fd = fs.openSync(filePath, OPEN_READ_FLAGS);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ELOOP') {
        const symErr = new Error(`Refusing symlink in CAS path: ${path.basename(filePath)}`) as NodeJS.ErrnoException;
        symErr.code = 'ELOOP';
        throw symErr;
      }
      throw err;
    }
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      const err = new Error(`Refusing non-regular file in CAS path: ${path.basename(filePath)}`) as NodeJS.ErrnoException;
      err.code = 'ENOTREG';
      throw err;
    }
    return readBounded(fd, st.size, maxBytes);
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

export async function readFileNoFollowAsync(filePath: string, maxBytes: number): Promise<Buffer> {
  let fh: fsp.FileHandle | null = null;
  try {
    try {
      fh = await fsp.open(filePath, OPEN_READ_FLAGS);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ELOOP') {
        const symErr = new Error(`Refusing symlink in CAS path: ${path.basename(filePath)}`) as NodeJS.ErrnoException;
        symErr.code = 'ELOOP';
        throw symErr;
      }
      throw err;
    }
    const st = await fh.stat();
    if (!st.isFile()) {
      const err = new Error(`Refusing non-regular file in CAS path: ${path.basename(filePath)}`) as NodeJS.ErrnoException;
      err.code = 'ENOTREG';
      throw err;
    }
    return await readBoundedAsync(fh, st.size, maxBytes);
  } finally {
    if (fh !== null) {
      await fh.close().catch(() => {});
    }
  }
}

export function writeAtomicSync(targetPath: string, data: Buffer | string, allowExisting = false): fs.BigIntStats | false {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  assertNotSymlinkIfExists(dir);
  assertNotSymlinkIfExists(targetPath);
  const tmpPath = `${targetPath}.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
  const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
  let fd: number | null = null;
  try {
    fd = fs.openSync(tmpPath, OPEN_WRITE_FLAGS, 0o600);
    writeAllSync(fd, buf);
    if (allowExisting) {
      // Like dedup hits, distinguish this write from a same-tick overwrite
      // (which would otherwise have identical kernel mtime and ctime).
      const now = new Date();
      try { fs.futimesSync(fd, now, now); } catch { /* coarse timestamps bypass caching */ }
    }
    if (process.platform !== 'win32') {
      fs.fchmodSync(fd, 0o600);
    }
  } catch (err) {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
    try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
    throw err;
  }
  try {
    assertNotSymlinkIfExists(dir);
    assertNotSymlinkIfExists(targetPath);
    fs.renameSync(tmpPath, targetPath);
    // Record the published inode from our descriptor, never a replacement at the same path.
    return fs.fstatSync(fd, { bigint: true });
  } catch (err) {
    try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
    const code = (err as NodeJS.ErrnoException).code;
    if (allowExisting && (code === 'EEXIST' || code === 'EPERM')) return false;
    throw err;
  } finally {
    fs.closeSync(fd);
  }
}

export async function writeAtomicAsync(targetPath: string, data: Buffer | string, allowExisting = false): Promise<fs.BigIntStats | false> {
  const dir = path.dirname(targetPath);
  await fsp.mkdir(dir, { recursive: true });
  await assertNotSymlinkIfExistsAsync(dir);
  await assertNotSymlinkIfExistsAsync(targetPath);
  const tmpPath = `${targetPath}.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
  const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
  let fh: fsp.FileHandle | null = null;
  try {
    fh = await fsp.open(tmpPath, OPEN_WRITE_FLAGS, 0o600);
    await writeAllToHandleAsync(fh, buf, { shortWriteError: 'Short write to CAS temporary file' });
    if (allowExisting) {
      const now = new Date();
      await fh.utimes(now, now).catch(() => {});
    }
    if (process.platform !== 'win32') {
      await fh.chmod(0o600);
    }
  } catch (err) {
    if (fh !== null) {
      await fh.close().catch(() => {});
    }
    await fsp.unlink(tmpPath).catch(() => {});
    throw err;
  }
  try {
    await assertNotSymlinkIfExistsAsync(dir);
    await assertNotSymlinkIfExistsAsync(targetPath);
    await fsp.rename(tmpPath, targetPath);
    return await fh.stat({ bigint: true });
  } catch (err) {
    await fsp.unlink(tmpPath).catch(() => {});
    const code = (err as NodeJS.ErrnoException).code;
    if (allowExisting && (code === 'EEXIST' || code === 'EPERM')) return false;
    throw err;
  } finally {
    await fh.close().catch(() => {});
  }
}

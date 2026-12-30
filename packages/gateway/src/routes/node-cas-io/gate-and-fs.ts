import fs from 'node:fs';
import fsp from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import path from 'node:path';

export type CasBlobCodec = 'raw' | 'zstd';

const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
export const OPEN_READ_FLAGS = fs.constants.O_RDONLY | O_NOFOLLOW;
export const OPEN_STAT_FLAGS = OPEN_READ_FLAGS | (fs.constants.O_NONBLOCK ?? 0);
export const OPEN_WRITE_FLAGS = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW;
export const CHUNK_BYTES = 64 * 1024;
export const SMALL_BLOB_BUFFER_THRESHOLD_BYTES = 256 * 1024;

export const DEFAULT_NODE_CAS_MAX_CONCURRENCY = 8;
export const DEFAULT_NODE_CAS_BODY_IDLE_TIMEOUT_MS = 30_000;

export interface AsyncCasStatResult {
  sha256: string;
  localPath: string;
  codec: CasBlobCodec;
  storedBytes: number;
  rawBytes: number | null;
}

export interface StreamPutPrepared {
  tmpPath: string;
  targetPath: string;
  sha256: string;
  bytes: number;
  cleanup: () => Promise<void>;
  commit: (now?: number) => Promise<{ deduplicated: boolean }>;
}

export class CasPayloadTooLargeError extends Error {
  readonly status = 413;
  readonly code = 'PAYLOAD_TOO_LARGE';
  constructor(message = 'Request body too large') {
    super(message);
    this.name = 'CasPayloadTooLargeError';
  }
}

export class CasRequestTimeoutError extends Error {
  readonly status = 408;
  readonly code = 'REQUEST_TIMEOUT';
  constructor(message = 'CAS request body stream timed out') {
    super(message);
    this.name = 'CasRequestTimeoutError';
  }
}

export class CasConcurrencyGate {
  private active = 0;
  private readonly waiters: Array<{
    resolve: (release: () => void) => void;
    reject: (err: Error) => void;
    cleanupAbort?: () => void;
  }> = [];
  readonly maxConcurrency: number;
  readonly maxQueue: number;

  constructor(maxConcurrency: number, maxQueue: number) {
    this.maxConcurrency = Math.max(1, Math.trunc(maxConcurrency));
    this.maxQueue = Math.max(0, Math.trunc(maxQueue));
  }

  getActiveCount(): number {
    return this.active;
  }

  getQueuedCount(): number {
    return this.waiters.length;
  }

  acquire(req?: IncomingMessage): Promise<(() => void) | null> {
    if (req && (req.destroyed || req.aborted || req.readableAborted)) {
      return Promise.resolve(null);
    }
    if (this.active < this.maxConcurrency) {
      this.active += 1;
      return Promise.resolve(this.makeReleaser());
    }
    if (this.waiters.length >= this.maxQueue) {
      return Promise.resolve(null);
    }
    return new Promise<(() => void) | null>((resolve, reject) => {
      const entry: {
        resolve: (release: () => void) => void;
        reject: (err: Error) => void;
        cleanupAbort?: () => void;
      } = {
        resolve: (release) => {
          entry.cleanupAbort?.();
          resolve(release);
        },
        reject: (err) => {
          entry.cleanupAbort?.();
          reject(err);
        },
      };
      if (req) {
        const onClose = () => {
          const idx = this.waiters.indexOf(entry);
          if (idx >= 0) {
            this.waiters.splice(idx, 1);
            entry.cleanupAbort?.();
            resolve(null);
          }
        };
        req.once('close', onClose);
        entry.cleanupAbort = () => req.removeListener('close', onClose);
      }
      this.waiters.push(entry);
    });
  }

  private makeReleaser(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.waiters.shift();
      if (next) {
        next.resolve(this.makeReleaser());
        return;
      }
      this.active = Math.max(0, this.active - 1);
    };
  }
}

export function makeDecompressLimitError(size: number, maxBytes: number): NodeJS.ErrnoException {
  const err = new Error(`CAS blob size ${size} exceeds maxDecompressBytes (${maxBytes})`) as NodeJS.ErrnoException;
  err.code = 'ERR_BUFFER_TOO_LARGE';
  return err;
}

export async function assertNotSymlinkIfExistsAsync(p: string): Promise<void> {
  try {
    const st = await fsp.lstat(p);
    if (st.isSymbolicLink()) {
      const err = new Error(`Refusing symlink in CAS path: ${path.basename(p)}`) as NodeJS.ErrnoException;
      err.code = 'ELOOP';
      throw err;
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw err;
  }
}

export async function writeAllAsync(fh: fsp.FileHandle, buf: Buffer): Promise<void> {
  let offset = 0;
  while (offset < buf.byteLength) {
    const { bytesWritten } = await fh.write(buf, offset, buf.byteLength - offset);
    if (bytesWritten <= 0) throw new Error('Short write to CAS temporary file');
    offset += bytesWritten;
  }
}

export function resolveCasBlobPath(rootDir: string, sha256: string, codec: CasBlobCodec): string {
  const resolvedRoot = path.resolve(rootDir);
  return path.join(resolvedRoot, sha256.slice(0, 2), codec === 'zstd' ? `${sha256}.zst` : sha256);
}

async function openExistingCasBlob(
  rootDir: string,
  sha256: string,
  openFlags: number,
): Promise<{ fh: fsp.FileHandle; codec: CasBlobCodec; storedBytes: number; localPath: string } | null> {
  const shardDir = path.join(path.resolve(rootDir), sha256.slice(0, 2));
  try {
    const dst = await fsp.lstat(shardDir);
    if (dst.isSymbolicLink() || !dst.isDirectory()) return null;
  } catch {
    return null;
  }
  const codecs: readonly CasBlobCodec[] = ['raw', 'zstd'];
  for (const codec of codecs) {
    const p = resolveCasBlobPath(rootDir, sha256, codec);
    let fh: fsp.FileHandle | null = null;
    try {
      fh = await fsp.open(p, openFlags);
      const st = await fh.stat();
      if (!st.isFile()) {
        await fh.close().catch(() => {});
        fh = null;
        continue;
      }
      return { fh, codec, storedBytes: st.size, localPath: p };
    } catch (err) {
      if (fh) await fh.close().catch(() => {});
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ELOOP' || code === 'ENOTDIR') continue;
      throw err;
    }
  }
  return null;
}

export async function statCasBlobAsync(rootDir: string, sha256: string): Promise<AsyncCasStatResult | null> {
  const opened = await openExistingCasBlob(rootDir, sha256, OPEN_STAT_FLAGS);
  if (!opened) return null;
  try {
    return {
      sha256,
      localPath: opened.localPath,
      codec: opened.codec,
      storedBytes: opened.storedBytes,
      rawBytes: opened.codec === 'raw' ? opened.storedBytes : null,
    };
  } finally {
    await opened.fh.close().catch(() => {});
  }
}

export async function openExistingBlobForReadAsync(
  rootDir: string,
  sha256: string,
): Promise<{ fh: fsp.FileHandle; codec: CasBlobCodec; storedBytes: number; localPath: string } | null> {
  return openExistingCasBlob(rootDir, sha256, OPEN_READ_FLAGS);
}

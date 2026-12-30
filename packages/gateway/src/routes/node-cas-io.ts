// Async/streaming CAS I/O and bounded concurrency gate for Gateway `/api/node/cas/:sha256`.
// Eliminates synchronous 32 MiB disk/zstd/sha256 stalls on the Gateway event loop while preserving
// O_NOFOLLOW symlink defense, atomic 0600 temp-file writes, early 413 rejection, zstd bomb 413,
// and SHA-256 integrity verification before writing HTTP 200 headers.

import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { Transform, type Readable } from 'node:stream';
import zlib from 'node:zlib';
import { BlobIntegrityError } from '../../../node/src/index.ts';

export type CasBlobCodec = 'raw' | 'zstd';

const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const OPEN_READ_FLAGS = fs.constants.O_RDONLY | O_NOFOLLOW;
const OPEN_STAT_FLAGS = OPEN_READ_FLAGS | (fs.constants.O_NONBLOCK ?? 0);
const OPEN_WRITE_FLAGS = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW;
const CHUNK_BYTES = 64 * 1024;
const SMALL_BLOB_BUFFER_THRESHOLD_BYTES = 256 * 1024;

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

function makeDecompressLimitError(size: number, maxBytes: number): NodeJS.ErrnoException {
  const err = new Error(`CAS blob size ${size} exceeds maxDecompressBytes (${maxBytes})`) as NodeJS.ErrnoException;
  err.code = 'ERR_BUFFER_TOO_LARGE';
  return err;
}

async function assertNotSymlinkIfExistsAsync(p: string): Promise<void> {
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

async function writeAllAsync(fh: fsp.FileHandle, buf: Buffer): Promise<void> {
  let offset = 0;
  while (offset < buf.byteLength) {
    const { bytesWritten } = await fh.write(buf, offset, buf.byteLength - offset);
    if (bytesWritten <= 0) throw new Error('Short write to CAS temporary file');
    offset += bytesWritten;
  }
}

function resolveCasBlobPath(rootDir: string, sha256: string, codec: CasBlobCodec): string {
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

async function openExistingBlobForReadAsync(
  rootDir: string,
  sha256: string,
): Promise<{ fh: fsp.FileHandle; codec: CasBlobCodec; storedBytes: number; localPath: string } | null> {
  return openExistingCasBlob(rootDir, sha256, OPEN_READ_FLAGS);
}

function buildCasGetHeaders(sha256: string, contentLength: number | null): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/octet-stream',
    ETag: `"${sha256}"`,
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'private, no-store',
  };
  if (contentLength !== null) {
    headers['Content-Length'] = String(contentLength);
  }
  return headers;
}

// Parse standard zstd Frame_Content_Size (RFC 8878 §3.1.1) from the leading frame header bytes.
// Returns null if magic does not match, header is incomplete, or Frame_Content_Size is omitted.
function parseZstdFrameContentSize(header: Buffer): number | null {
  if (header.byteLength < 5) return null;
  if (header[0] !== 0x28 || header[1] !== 0xb5 || header[2] !== 0x2f || header[3] !== 0xfd) {
    return null;
  }
  const fhd = header[4]!;
  const fcsFlag = (fhd >> 6) & 3;
  const singleSeg = (fhd >> 5) & 1;
  const didFlag = fhd & 3;
  const didSize = didFlag === 0 ? 0 : 1 << (didFlag - 1);
  const winSize = singleSeg ? 0 : 1;
  const off = 5 + winSize + didSize;
  if (fcsFlag === 0) {
    if (!singleSeg) return null;
    return header.byteLength >= off + 1 ? header[off]! : null;
  }
  if (fcsFlag === 1) {
    return header.byteLength >= off + 2 ? header.readUInt16LE(off) + 256 : null;
  }
  if (fcsFlag === 2) {
    return header.byteLength >= off + 4 ? header.readUInt32LE(off) : null;
  }
  if (header.byteLength < off + 8) return null;
  const big = header.readBigUInt64LE(off);
  return big <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(big) : Number.MAX_SAFE_INTEGER;
}

function writeResChunk(res: ServerResponse, chunk: Buffer): Promise<void> {
  if (chunk.byteLength === 0) return Promise.resolve();
  if (res.destroyed || res.writableEnded) {
    return Promise.reject(new Error('Response closed during CAS stream'));
  }
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    let syncCallbackRan = false;
    let syncCallbackErr: Error | null = null;
    let inWriteCall = true;
    const cleanup = () => {
      res.off('drain', onDrain);
      res.off('error', onError);
      res.off('close', onClose);
    };
    const finishOk = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };
    const fail = (err: Error, fromErrorEvent = false) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (!fromErrorEvent) {
        // Node Writable emits 'error' on nextTick after invoking write(cb) with err.
        res.once('error', () => {});
      }
      reject(err);
    };
    const onError = (err: Error) => fail(err, true);
    const onClose = () => fail(new Error('Response closed during CAS stream'));
    const onDrain = () => finishOk();
    res.once('error', onError);
    res.once('close', onClose);
    const writeOk = res.write(chunk, (err) => {
      if (inWriteCall) {
        syncCallbackRan = true;
        syncCallbackErr = err ?? null;
        return;
      }
      if (err) fail(err);
      else if (writeOk) finishOk();
    });
    inWriteCall = false;
    if (settled) return;
    if (syncCallbackRan) {
      if (syncCallbackErr) fail(syncCallbackErr);
      else if (writeOk) finishOk();
      else res.once('drain', onDrain);
      return;
    }
    if (!writeOk) {
      res.once('drain', onDrain);
    }
  });
}

function endRes(res: ServerResponse, finalChunk?: Buffer): Promise<void> {
  if (res.destroyed || res.writableEnded) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      res.off('finish', onFinish);
      res.off('error', onError);
      res.off('close', onClose);
    };
    const finishOk = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const onFinish = () => finishOk();
    const onError = (err: Error) => fail(err);
    const onClose = () => {
      if (res.writableFinished) finishOk();
      else fail(new Error('Response closed before CAS stream finished'));
    };
    res.once('finish', onFinish);
    res.once('error', onError);
    res.once('close', onClose);
    if (finalChunk && finalChunk.byteLength > 0) {
      res.end(finalChunk);
    } else {
      res.end();
    }
  });
}

export async function streamCasBlobGetAsync(
  rootDir: string,
  sha256: string,
  maxBytes: number,
  res: ServerResponse,
): Promise<'sent' | 'not_found'> {
  const opened = await openExistingBlobForReadAsync(rootDir, sha256);
  if (!opened) return 'not_found';
  const fh = opened.fh;
  let fileStream: fs.ReadStream | null = null;
  let headerInspector: Transform | null = null;
  let decomp: ReturnType<typeof zlib.createZstdDecompress> | null = null;
  let headersWritten = false;
  try {
    if (res.destroyed || res.writableEnded) {
      return 'sent';
    }
    if (opened.codec === 'raw' && opened.storedBytes > maxBytes) {
      throw makeDecompressLimitError(opened.storedBytes, maxBytes);
    }

    let declaredLength: number | null = opened.codec === 'raw' ? opened.storedBytes : null;
    fileStream = fh.createReadStream({ start: 0, autoClose: false, highWaterMark: CHUNK_BYTES });

    let sourceStream: Readable;
    if (opened.codec === 'zstd') {
      decomp = zlib.createZstdDecompress({ maxOutputLength: maxBytes });
      const headerChunks: Buffer[] = [];
      let headerBytes = 0;
      let headerParsed = false;
      headerInspector = new Transform({
        transform(rawChunk, _enc, cb) {
          const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk as Uint8Array);
          if (!headerParsed) {
            if (headerBytes < 18) {
              const need = Math.min(chunk.byteLength, 18 - headerBytes);
              headerChunks.push(chunk.subarray(0, need));
              headerBytes += need;
            }
            const headerBuf = headerChunks.length === 1 ? headerChunks[0]! : Buffer.concat(headerChunks, headerBytes);
            const fcs = parseZstdFrameContentSize(headerBuf);
            if (fcs !== null) {
              declaredLength = fcs;
              headerParsed = true;
              if (fcs > maxBytes) {
                cb(makeDecompressLimitError(fcs, maxBytes));
                return;
              }
            } else if (headerBytes >= 18) {
              headerParsed = true;
            }
          }
          cb(null, chunk);
        },
      });
      const currentFileStream = fileStream;
      const currentInspector = headerInspector;
      const currentDecomp = decomp;
      currentFileStream.on('error', (err) => {
        currentInspector.destroy(err);
        currentDecomp.destroy(err);
      });
      currentInspector.on('error', (err) => {
        currentFileStream.destroy();
        currentDecomp.destroy(err);
      });
      currentFileStream.pipe(currentInspector).pipe(currentDecomp);
      sourceStream = currentDecomp;
    } else {
      sourceStream = fileStream;
    }

    const hasher = crypto.createHash('sha256');
    let totalBytes = 0;
    let bufferedChunks: Buffer[] = [];
    let bufferedBytes = 0;
    // Hold back the most recent full chunk (instead of splitting 1 trailing byte per 64 KiB
    // chunk) so SHA-256 verification still completes before the final bytes hit the wire while
    // eliminating the 1-byte writeResChunk storm and halving per-chunk write calls.
    let pendingChunk: Buffer | null = null;

    for await (const rawChunk of sourceStream) {
      const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk as Uint8Array);
      if (chunk.byteLength === 0) continue;
      totalBytes += chunk.byteLength;
      if (totalBytes > maxBytes) {
        throw makeDecompressLimitError(totalBytes, maxBytes);
      }
      hasher.update(chunk);

      if (!headersWritten) {
        if (bufferedBytes + chunk.byteLength <= SMALL_BLOB_BUFFER_THRESHOLD_BYTES) {
          bufferedChunks.push(chunk);
          bufferedBytes += chunk.byteLength;
          continue;
        }
        if (res.destroyed || res.writableEnded) {
          return 'sent';
        }
        const safeContentLength =
          declaredLength !== null && declaredLength >= totalBytes ? declaredLength : null;
        res.writeHead(200, buildCasGetHeaders(sha256, safeContentLength));
        headersWritten = true;
        if (bufferedChunks.length > 0) {
          const initialPayload =
            bufferedChunks.length === 1
              ? bufferedChunks[0]!
              : Buffer.concat(bufferedChunks, bufferedBytes);
          bufferedChunks = [];
          bufferedBytes = 0;
          await writeResChunk(res, initialPayload);
        }
        pendingChunk = chunk;
        continue;
      }

      if (pendingChunk !== null) {
        const toFlush = pendingChunk;
        pendingChunk = chunk;
        await writeResChunk(res, toFlush);
      } else {
        pendingChunk = chunk;
      }
    }

    const actual = hasher.digest('hex');
    if (actual !== sha256) {
      throw new BlobIntegrityError(sha256, actual);
    }

    if (!headersWritten) {
      if (res.destroyed || res.writableEnded) {
        return 'sent';
      }
      res.writeHead(200, buildCasGetHeaders(sha256, totalBytes));
      headersWritten = true;
      const body =
        bufferedChunks.length === 0
          ? undefined
          : bufferedChunks.length === 1
            ? bufferedChunks[0]!
            : Buffer.concat(bufferedChunks, totalBytes);
      bufferedChunks = [];
      await endRes(res, body);
      return 'sent';
    }

    const finalChunk = pendingChunk;
    pendingChunk = null;
    await endRes(res, finalChunk ?? undefined);
    return 'sent';
  } catch (err) {
    fileStream?.destroy();
    headerInspector?.destroy();
    decomp?.destroy();
    if (headersWritten && !res.destroyed) {
      res.destroy();
    }
    throw err;
  } finally {
    fileStream?.destroy();
    headerInspector?.destroy();
    decomp?.destroy();
    await fh.close().catch(() => {});
  }
}

function streamReqToHandleAsync(
  req: IncomingMessage,
  fh: fsp.FileHandle,
  maxBytes: number,
  idleTimeoutMs = DEFAULT_NODE_CAS_BODY_IDLE_TIMEOUT_MS,
): Promise<{ bytes: number; sha256: string }> {
  return new Promise((resolve, reject) => {
    if (
      req.destroyed ||
      req.aborted ||
      req.readableAborted ||
      req.errored ||
      (req.closed && !req.complete && !req.readableEnded)
    ) {
      reject(req.errored ?? new Error('Request aborted before CAS upload started'));
      return;
    }
    const hasher = crypto.createHash('sha256');
    if (req.readableEnded) {
      resolve({ bytes: 0, sha256: hasher.digest('hex') });
      return;
    }
    const effectiveIdleTimeoutMs =
      Number.isFinite(idleTimeoutMs) && idleTimeoutMs > 0
        ? Math.floor(idleTimeoutMs)
        : DEFAULT_NODE_CAS_BODY_IDLE_TIMEOUT_MS;
    let totalBytes = 0;
    let settled = false;
    let ended = false;
    let writing = false;
    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    const queue: Buffer[] = [];

    const clearIdleTimer = () => {
      if (idleTimer !== null) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
    };

    const cleanupListeners = () => {
      clearIdleTimer();
      req.removeListener('data', onData);
      req.removeListener('end', onEnd);
      req.removeListener('error', onError);
      req.removeListener('aborted', onAborted);
      req.removeListener('close', onClose);
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      queue.length = 0;
      cleanupListeners();
      req.pause();
      reject(err);
    };

    const armIdleTimer = () => {
      if (settled || ended) return;
      clearIdleTimer();
      idleTimer = setTimeout(() => {
        fail(new CasRequestTimeoutError(`CAS upload body stream idle after ${effectiveIdleTimeoutMs}ms`));
      }, effectiveIdleTimeoutMs);
      idleTimer.unref?.();
    };

    const finishIfDone = () => {
      if (!settled && ended && !writing && queue.length === 0) {
        settled = true;
        cleanupListeners();
        resolve({ bytes: totalBytes, sha256: hasher.digest('hex') });
      }
    };

    const pump = () => {
      if (settled || writing) return;
      const next = queue.shift();
      if (!next) {
        finishIfDone();
        return;
      }
      writing = true;
      writeAllAsync(fh, next)
        .then(() => {
          writing = false;
          if (settled) return;
          if (queue.length === 0 && !ended) {
            req.resume();
            armIdleTimer();
          }
          pump();
        })
        .catch((err) => {
          writing = false;
          fail(err instanceof Error ? err : new Error(String(err)));
        });
    };

    const onData = (rawChunk: Buffer | string) => {
      if (settled) return;
      const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
      totalBytes += chunk.byteLength;
      if (totalBytes > maxBytes) {
        fail(new CasPayloadTooLargeError(`Request body too large (exceeds ${maxBytes} bytes)`));
        return;
      }
      hasher.update(chunk);
      queue.push(chunk);
      if (writing || queue.length >= 2) {
        clearIdleTimer();
        req.pause();
      } else {
        armIdleTimer();
      }
      pump();
    };

    const onEnd = () => {
      ended = true;
      clearIdleTimer();
      finishIfDone();
    };

    const onError = (err: Error) => fail(err);
    const onAborted = () => fail(new Error('Request aborted during CAS upload'));
    const onClose = () => {
      if (!ended && !req.complete) {
        fail(new Error('Request closed during CAS upload'));
      }
    };

    armIdleTimer();
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('aborted', onAborted);
    req.on('close', onClose);
  });
}

async function verifyExistingRegularBlobAsync(
  targetPath: string,
  expectedBytes: number,
  now: number,
): Promise<boolean> {
  let existingFh: fsp.FileHandle | null = null;
  try {
    existingFh = await fsp.open(targetPath, OPEN_READ_FLAGS);
    const st = await existingFh.stat();
    if (!st.isFile()) {
      throw new Error(`Refusing non-regular file in CAS path: ${path.basename(targetPath)}`);
    }
    if (st.size !== expectedBytes) {
      throw new Error(
        `Existing CAS blob size mismatch (${st.size} != ${expectedBytes}) at ${path.basename(targetPath)}`,
      );
    }
    await existingFh.utimes(new Date(now), new Date(now)).catch(() => {});
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return false;
    if (code === 'ELOOP') {
      throw new Error(`Refusing symlink in CAS path: ${path.basename(targetPath)}`);
    }
    throw err;
  } finally {
    if (existingFh) await existingFh.close().catch(() => {});
  }
}

export async function streamCasBlobPutPrepareAsync(
  rootDir: string,
  expectedSha256: string,
  req: IncomingMessage,
  maxBytes: number,
  idleTimeoutMs = DEFAULT_NODE_CAS_BODY_IDLE_TIMEOUT_MS,
): Promise<StreamPutPrepared> {
  const contentLength = Number.parseInt(String(req.headers['content-length'] ?? ''), 10);
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    req.pause();
    throw new CasPayloadTooLargeError(`Request body too large (${contentLength} > ${maxBytes} bytes)`);
  }

  if (
    req.destroyed ||
    req.aborted ||
    req.readableAborted ||
    req.errored ||
    (req.closed && !req.complete && !req.readableEnded)
  ) {
    throw req.errored ?? new Error('Request aborted before CAS upload started');
  }

  // Capture close/abort/error events synchronously across async filesystem prep
  // (`mkdir` / `lstat` / `open`) so a mid-prep client disconnect can never be missed
  // before `streamReqToHandleAsync` attaches its listeners.
  let earlyCloseError: Error | null = null;
  let earlyListenersAttached = false;
  const onEarlyError = (err: Error) => {
    if (!earlyCloseError) earlyCloseError = err;
  };
  const onEarlyAborted = () => {
    if (!earlyCloseError) earlyCloseError = new Error('Request aborted before CAS upload started');
  };
  const onEarlyClose = () => {
    if (!earlyCloseError && !req.complete && !req.readableEnded) {
      earlyCloseError = new Error('Request closed before CAS upload started');
    }
  };
  const detachEarlyListeners = () => {
    if (!earlyListenersAttached) return;
    earlyListenersAttached = false;
    req.removeListener('error', onEarlyError);
    req.removeListener('aborted', onEarlyAborted);
    req.removeListener('close', onEarlyClose);
  };
  req.on('error', onEarlyError);
  req.on('aborted', onEarlyAborted);
  req.on('close', onEarlyClose);
  earlyListenersAttached = true;

  const targetPath = resolveCasBlobPath(rootDir, expectedSha256, 'raw');
  const shardDir = path.dirname(targetPath);
  try {
    await fsp.mkdir(shardDir, { recursive: true });
    await assertNotSymlinkIfExistsAsync(shardDir);
    await assertNotSymlinkIfExistsAsync(targetPath);

    if (
      earlyCloseError ||
      req.destroyed ||
      req.aborted ||
      req.readableAborted ||
      req.errored ||
      (req.closed && !req.complete && !req.readableEnded)
    ) {
      throw earlyCloseError ?? req.errored ?? new Error('Request aborted before CAS upload started');
    }
  } catch (err) {
    detachEarlyListeners();
    throw err;
  }

  const tmpPath = `${targetPath}.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
  let fh: fsp.FileHandle | null = null;
  let cleaned = false;

  const cleanup = async (): Promise<void> => {
    if (cleaned) return;
    cleaned = true;
    if (fh) {
      const h = fh;
      fh = null;
      await h.close().catch(() => {});
    }
    await fsp.unlink(tmpPath).catch(() => {});
  };

  try {
    fh = await fsp.open(tmpPath, OPEN_WRITE_FLAGS, 0o600);
    detachEarlyListeners();
    if (earlyCloseError) {
      throw earlyCloseError;
    }
    const { bytes, sha256 } = await streamReqToHandleAsync(req, fh, maxBytes, idleTimeoutMs);
    if (process.platform !== 'win32') {
      await fh.chmod(0o600);
    }
    await fh.close();
    fh = null;

    const commit = async (now = Date.now()): Promise<{ deduplicated: boolean }> => {
      if (await verifyExistingRegularBlobAsync(targetPath, bytes, now)) {
        await cleanup();
        return { deduplicated: true };
      }

      try {
        await assertNotSymlinkIfExistsAsync(shardDir);
        await assertNotSymlinkIfExistsAsync(targetPath);
        await fsp.rename(tmpPath, targetPath);
        cleaned = true;
        return { deduplicated: false };
      } catch (err) {
        await cleanup();
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'EEXIST' || code === 'EPERM' || code === 'EACCES') {
          // Only treat rename EEXIST/EPERM/EACCES as deduplicated if targetPath is verified
          // via O_RDONLY|O_NOFOLLOW + fstat to exist as a regular file of the expected size.
          // Real permission/ACL/immutable errors when targetPath is absent or invalid MUST fail.
          try {
            if (await verifyExistingRegularBlobAsync(targetPath, bytes, now)) {
              return { deduplicated: true };
            }
          } catch {
            // Verification failed (e.g. ELOOP, non-regular file, size mismatch, EACCES) -> rethrow original err.
          }
        }
        throw err;
      }
    };

    return { tmpPath, targetPath, sha256, bytes, cleanup, commit };
  } catch (err) {
    detachEarlyListeners();
    await cleanup();
    throw err;
  }
}

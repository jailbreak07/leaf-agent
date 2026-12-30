// Streaming HTTP GET blob downloads, retry/backoff loops, optional zstd disk streaming, and batch pulls.

import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import zlib from 'node:zlib';
import {
  BlobIntegrityError,
  computeSha256,
  type RemotePullManyOptions,
  type RemotePullOptions,
  type RemotePullResult,
  type RemotePullToFileOptions,
  type RemotePullToFileResult,
} from '../blob-store.ts';
import { EMPTY_BODY_SHA256_HEX } from '../leaf-sig.ts';
import {
  CasHttpError,
  CasTransportReconnectError,
  isRetryableCasHttpPullError,
  readErrorDetail,
} from './errors.ts';
import {
  MAX_TRANSPORT_RECONNECT_RETRIES,
  OPEN_WRITE_FLAGS,
  assertCasSha256,
  dedupeCasSha256s,
  normalizeNonNegativeInt,
  normalizePositiveInt,
  resolveTimeoutMs,
  throwIfAborted,
  type CasHttpTransport,
} from './transport.ts';

async function writeAllFileHandleAsync(fh: fsp.FileHandle, buf: Uint8Array): Promise<void> {
  let offset = 0;
  while (offset < buf.byteLength) {
    const { bytesWritten } = await fh.write(buf, offset, buf.byteLength - offset);
    if (bytesWritten <= 0) throw new Error('Short write to CAS temporary file');
    offset += bytesWritten;
  }
}

async function pullOnce(
  transport: CasHttpTransport,
  valid: string,
  timeoutMs: number,
  callerSignal?: AbortSignal,
): Promise<RemotePullResult | null> {
  const reqPath = `/api/node/cas/${valid}`;
  const headers = transport.buildHeaders('GET', reqPath, EMPTY_BODY_SHA256_HEX);
  const { signal, cleanup } = transport.createTimeoutSignal(timeoutMs, callerSignal);
  try {
    const res = await transport.fetchImpl(`${transport.baseUrl}${reqPath}`, {
      method: 'GET',
      headers,
      signal,
      redirect: 'manual',
    });
    if (res.status === 404) {
      await res.body?.cancel().catch(() => {});
      return null;
    }
    if (!res.ok) {
      throw new CasHttpError('GET', valid, res.status, await readErrorDetail(res));
    }
    const lenHeader = Number.parseInt(res.headers.get('content-length') ?? '', 10);
    if (Number.isFinite(lenHeader) && lenHeader > transport.maxBlobBytes) {
      await res.body?.cancel().catch(() => {});
      throw Object.assign(
        new Error(`Remote blob size ${lenHeader} exceeds maxBlobBytes (${transport.maxBlobBytes})`),
        { code: 'ERR_BUFFER_TOO_LARGE' },
      );
    }
    let buf: Buffer;
    if (res.body && typeof res.body.getReader === 'function') {
      const reader = res.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          total += value.byteLength;
          if (total > transport.maxBlobBytes) {
            await reader.cancel().catch(() => {});
            throw Object.assign(
              new Error(`Remote blob size ${total} exceeds maxBlobBytes (${transport.maxBlobBytes})`),
              { code: 'ERR_BUFFER_TOO_LARGE' },
            );
          }
          chunks.push(value);
        }
      } finally {
        reader.releaseLock();
      }
      buf = chunks.length === 0 ? Buffer.alloc(0) : Buffer.concat(chunks, total);
    } else {
      buf = Buffer.from(await res.arrayBuffer());
      if (buf.byteLength > transport.maxBlobBytes) {
        throw Object.assign(
          new Error(`Remote blob size ${buf.byteLength} exceeds maxBlobBytes (${transport.maxBlobBytes})`),
          { code: 'ERR_BUFFER_TOO_LARGE' },
        );
      }
    }
    const actual = computeSha256(buf);
    if (actual !== valid) {
      throw new BlobIntegrityError(valid, actual);
    }
    return {
      data: buf,
      codec: 'raw',
      contentType: res.headers.get('content-type') ?? 'application/octet-stream',
    };
  } finally {
    cleanup();
  }
}

export async function pullBlobWithRetry(
  transport: CasHttpTransport,
  sha256: string,
  opts?: RemotePullOptions,
): Promise<RemotePullResult | null> {
  const valid = assertCasSha256(sha256);
  const timeoutMs = resolveTimeoutMs(opts?.timeoutMs, transport.timeoutMs);
  const maxRetries = normalizeNonNegativeInt(opts?.maxRetries, transport.maxRetries);
  const callerSignal = opts?.signal;

  let reconnectRetries = 0;
  for (let attempt = 0; ; ) {
    throwIfAborted(callerSignal);
    const startGen = transport.getTransportGeneration();
    try {
      return await pullOnce(transport, valid, timeoutMs, callerSignal);
    } catch (err) {
      const transportReset =
        !callerSignal?.aborted &&
        (err instanceof CasTransportReconnectError || transport.getTransportGeneration() !== startGen);
      if (transportReset && reconnectRetries < MAX_TRANSPORT_RECONNECT_RETRIES) {
        reconnectRetries += 1;
        continue;
      }
      if (attempt >= maxRetries || !isRetryableCasHttpPullError(err, callerSignal)) {
        throw err;
      }
      const delayMs = Math.min(transport.retryMaxDelayMs, transport.retryBaseDelayMs * 2 ** attempt);
      attempt += 1;
      await transport.sleepUntilRetryOrReconnect(delayMs, callerSignal);
    }
  }
}

async function writeResponseStreamToDisk(
  res: Response,
  fh: fsp.FileHandle,
  hasher: crypto.Hash,
  maxBytes: number,
  compress: boolean,
): Promise<number> {
  let total = 0;
  const consumeBody = async (onChunk: (chunk: Uint8Array) => Promise<void>): Promise<void> => {
    if (res.body && typeof res.body.getReader === 'function') {
      const reader = res.body.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          total += value.byteLength;
          if (total > maxBytes) {
            await reader.cancel().catch(() => {});
            throw Object.assign(
              new Error(`Remote blob size ${total} exceeds maxBlobBytes (${maxBytes})`),
              { code: 'ERR_BUFFER_TOO_LARGE' },
            );
          }
          hasher.update(value);
          await onChunk(value);
        }
      } finally {
        reader.releaseLock();
      }
    } else {
      const buf = Buffer.from(await res.arrayBuffer());
      total = buf.byteLength;
      if (total > maxBytes) {
        throw Object.assign(
          new Error(`Remote blob size ${total} exceeds maxBlobBytes (${maxBytes})`),
          { code: 'ERR_BUFFER_TOO_LARGE' },
        );
      }
      hasher.update(buf);
      if (buf.byteLength > 0) await onChunk(buf);
    }
  };

  if (!compress) {
    await consumeBody((chunk) => writeAllFileHandleAsync(fh, chunk));
    return total;
  }

  const compressor = zlib.createZstdCompress();
  const drainCompressed = (async () => {
    for await (const rawOut of compressor) {
      const outChunk = Buffer.isBuffer(rawOut) ? rawOut : Buffer.from(rawOut as Uint8Array);
      if (outChunk.byteLength > 0) {
        await writeAllFileHandleAsync(fh, outChunk);
      }
    }
  })();
  // Prevent unhandled rejection if input loop fails before awaiting drainCompressed.
  drainCompressed.catch(() => {});

  const writeToCompressor = async (chunk: Uint8Array): Promise<void> => {
    if (!compressor.write(chunk)) {
      await new Promise<void>((resolve, reject) => {
        const onDrain = () => {
          compressor.off('error', onErr);
          compressor.off('close', onClose);
          resolve();
        };
        const onErr = (err: Error) => {
          compressor.off('drain', onDrain);
          compressor.off('close', onClose);
          reject(err);
        };
        const onClose = () => {
          compressor.off('drain', onDrain);
          compressor.off('error', onErr);
          resolve();
        };
        compressor.once('drain', onDrain);
        compressor.once('error', onErr);
        compressor.once('close', onClose);
      });
    }
  };

  try {
    await consumeBody(writeToCompressor);
    compressor.end();
    await drainCompressed;
    return total;
  } catch (err) {
    compressor.destroy();
    await drainCompressed.catch(() => {});
    throw err;
  }
}

async function pullToFileOnce(
  transport: CasHttpTransport,
  valid: string,
  destPath: string,
  timeoutMs: number,
  maxBytes: number,
  compress: boolean,
  callerSignal?: AbortSignal,
): Promise<RemotePullToFileResult | null> {
  const reqPath = `/api/node/cas/${valid}`;
  const headers = transport.buildHeaders('GET', reqPath, EMPTY_BODY_SHA256_HEX);
  const { signal, cleanup } = transport.createTimeoutSignal(timeoutMs, callerSignal);
  let fh: fsp.FileHandle | null = null;
  let fileCreated = false;
  try {
    const res = await transport.fetchImpl(`${transport.baseUrl}${reqPath}`, {
      method: 'GET',
      headers,
      signal,
      redirect: 'manual',
    });
    if (res.status === 404) {
      await res.body?.cancel().catch(() => {});
      return null;
    }
    if (!res.ok) {
      throw new CasHttpError('GET', valid, res.status, await readErrorDetail(res));
    }
    const lenHeader = Number.parseInt(res.headers.get('content-length') ?? '', 10);
    if (Number.isFinite(lenHeader) && lenHeader > maxBytes) {
      await res.body?.cancel().catch(() => {});
      throw Object.assign(
        new Error(`Remote blob size ${lenHeader} exceeds maxBlobBytes (${maxBytes})`),
        { code: 'ERR_BUFFER_TOO_LARGE' },
      );
    }

    fh = await fsp.open(destPath, OPEN_WRITE_FLAGS, 0o600);
    fileCreated = true;

    const hasher = crypto.createHash('sha256');
    const total = await writeResponseStreamToDisk(res, fh, hasher, maxBytes, compress);

    if (process.platform !== 'win32') {
      await fh.chmod(0o600);
    }
    await fh.close();
    fh = null;

    const actual = hasher.digest('hex');
    if (actual !== valid) {
      await fsp.unlink(destPath).catch(() => {});
      fileCreated = false;
      throw new BlobIntegrityError(valid, actual);
    }
    fileCreated = false;
    return {
      bytes: total,
      codec: compress ? 'zstd' : 'raw',
      contentType: res.headers.get('content-type') ?? 'application/octet-stream',
    };
  } catch (err) {
    if (fh !== null) {
      const h = fh;
      fh = null;
      await h.close().catch(() => {});
    }
    if (fileCreated) {
      await fsp.unlink(destPath).catch(() => {});
    }
    throw err;
  } finally {
    if (fh !== null) {
      await fh.close().catch(() => {});
    }
    cleanup();
  }
}

/**
 * Stream a remote CAS blob directly to `destPath` while verifying SHA-256 and size bounds,
 * avoiding full-payload Buffer allocation in the V8 heap.
 */
export async function pullBlobToFileWithRetry(
  transport: CasHttpTransport,
  sha256: string,
  destPath: string,
  opts?: RemotePullToFileOptions,
): Promise<RemotePullToFileResult | null> {
  const valid = assertCasSha256(sha256);
  const timeoutMs = resolveTimeoutMs(opts?.timeoutMs, transport.timeoutMs);
  const maxRetries = normalizeNonNegativeInt(opts?.maxRetries, transport.maxRetries);
  const maxBytes = opts?.maxBytes !== undefined && Number.isFinite(opts.maxBytes) && opts.maxBytes > 0
    ? Math.min(transport.maxBlobBytes, Math.trunc(opts.maxBytes))
    : transport.maxBlobBytes;
  const compress = Boolean(opts?.compress);
  const callerSignal = opts?.signal;

  let reconnectRetries = 0;
  for (let attempt = 0; ; ) {
    throwIfAborted(callerSignal);
    const startGen = transport.getTransportGeneration();
    try {
      return await pullToFileOnce(transport, valid, destPath, timeoutMs, maxBytes, compress, callerSignal);
    } catch (err) {
      await fsp.unlink(destPath).catch(() => {});
      const transportReset =
        !callerSignal?.aborted &&
        (err instanceof CasTransportReconnectError || transport.getTransportGeneration() !== startGen);
      if (transportReset && reconnectRetries < MAX_TRANSPORT_RECONNECT_RETRIES) {
        reconnectRetries += 1;
        continue;
      }
      if (attempt >= maxRetries || !isRetryableCasHttpPullError(err, callerSignal)) {
        throw err;
      }
      const delayMs = Math.min(transport.retryMaxDelayMs, transport.retryBaseDelayMs * 2 ** attempt);
      attempt += 1;
      await transport.sleepUntilRetryOrReconnect(delayMs, callerSignal);
    }
  }
}

export async function pullManyBlobs(
  transport: CasHttpTransport,
  pullFn: (sha256: string, opts?: RemotePullOptions) => Promise<RemotePullResult | null>,
  sha256s: Iterable<string>,
  opts?: RemotePullManyOptions,
): Promise<Map<string, RemotePullResult | null>> {
  const unique = dedupeCasSha256s(sha256s);
  const results = new Map<string, RemotePullResult | null>();
  if (unique.length === 0) return results;
  throwIfAborted(opts?.signal);

  const concurrency = Math.min(unique.length, normalizePositiveInt(opts?.concurrency, transport.pullConcurrency));
  const batchController = new AbortController();
  const callerSignal = opts?.signal;
  const onCallerAbort = () => {
    batchController.abort(callerSignal?.reason ?? new DOMException('The operation was aborted.', 'AbortError'));
  };
  callerSignal?.addEventListener('abort', onCallerAbort, { once: true });
  const itemOpts: RemotePullOptions = { ...opts, signal: batchController.signal };

  let cursor = 0;
  let firstError: unknown;
  let hasError = false;
  const worker = async (): Promise<void> => {
    while (!hasError && !batchController.signal.aborted) {
      const idx = cursor++;
      if (idx >= unique.length) return;
      const sha = unique[idx]!;
      try {
        results.set(sha, await pullFn(sha, itemOpts));
      } catch (err) {
        if (!hasError) {
          hasError = true;
          firstError = err;
          batchController.abort(err);
        }
        return;
      }
    }
  };

  try {
    await Promise.all(Array.from({ length: concurrency }, () => worker()));
    if (hasError) throw firstError;
    throwIfAborted(callerSignal);
    return results;
  } finally {
    callerSignal?.removeEventListener('abort', onCallerAbort);
  }
}

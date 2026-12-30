// Remote CAS existence probing (`HEAD` & batch `POST /api/node/cas/missing`) and uploads (`PUT` buffer/file).

import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import zlib from 'node:zlib';
import {
  BlobIntegrityError,
  computeSha256,
  type BlobMetadata,
  type RemotePullManyOptions,
  type RemotePullOptions,
  type RemotePushOptions,
} from '../blob-store.ts';
import { EMPTY_BODY_SHA256_HEX } from '../leaf-sig.ts';
import { CasHttpError, readErrorDetail, retryAfterMs } from './errors.ts';
import {
  MAX_BATCH_PROBE_CHUNK,
  O_NOFOLLOW,
  assertCasSha256,
  dedupeCasSha256s,
  normalizePositiveInt,
  resolveTimeoutMs,
  throwIfAborted,
  type CasHttpTransport,
} from './transport.ts';

export interface ProbeState {
  batchProbeUnsupported: boolean;
}

export async function headRemoteBlob(
  transport: CasHttpTransport,
  sha256: string,
  opts?: RemotePullOptions,
): Promise<boolean> {
  const valid = assertCasSha256(sha256);
  throwIfAborted(opts?.signal);
  const reqPath = `/api/node/cas/${valid}`;
  const timeoutMs = resolveTimeoutMs(opts?.timeoutMs, transport.timeoutMs);
  return transport.runWithReconnectRetry(timeoutMs, opts?.signal, async (signal) => {
    const headers = transport.buildHeaders('HEAD', reqPath, EMPTY_BODY_SHA256_HEX);
    const res = await transport.fetchImpl(`${transport.baseUrl}${reqPath}`, {
      method: 'HEAD',
      headers,
      signal,
      redirect: 'manual',
    });
    await res.body?.cancel().catch(() => {});
    if (res.status === 200) return true;
    if (res.status === 404) return false;
    throw new CasHttpError(
      'HEAD',
      valid,
      res.status,
      res.statusText?.trim() || undefined,
      retryAfterMs(res.headers.get('retry-after'), transport.now()),
    );
  });
}

async function probeMissingViaHead(
  transport: CasHttpTransport,
  headFn: (sha256: string, opts?: RemotePullOptions) => Promise<boolean>,
  unique: readonly string[],
  opts?: RemotePullManyOptions,
): Promise<string[]> {
  const concurrency = Math.min(unique.length, normalizePositiveInt(opts?.concurrency, transport.pushConcurrency));
  const batchController = new AbortController();
  const callerSignal = opts?.signal;
  const onCallerAbort = () => {
    batchController.abort(callerSignal?.reason ?? new DOMException('The operation was aborted.', 'AbortError'));
  };
  callerSignal?.addEventListener('abort', onCallerAbort, { once: true });
  const itemOpts: RemotePullOptions = {
    ...(opts?.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
    signal: batchController.signal,
  };
  const missingSet = new Set<string>();
  let cursor = 0;
  let firstError: unknown;
  let hasError = false;
  const worker = async (): Promise<void> => {
    while (!hasError && !batchController.signal.aborted) {
      const idx = cursor++;
      if (idx >= unique.length) return;
      const sha = unique[idx]!;
      try {
        const exists = await headFn(sha, itemOpts);
        if (!exists) missingSet.add(sha);
      } catch (err) {
        const status = (err as { status?: number } | null)?.status;
        if (status === 405 || status === 501 || (typeof status === 'number' && status >= 300 && status < 400)) {
          missingSet.add(sha);
          continue;
        }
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
    return unique.filter((sha) => missingSet.has(sha));
  } finally {
    callerSignal?.removeEventListener('abort', onCallerAbort);
  }
}

/**
 * Probe which digests are missing on the Gateway so uploads skip already-present blobs.
 * Uses batch `POST /api/node/cas/missing` (1 RTT, 1 LeafSig nonce per 1,024 digests) when supported,
 * automatically falling back to bounded concurrent `HEAD /api/node/cas/:sha256` on older Gateways.
 */
export async function probeMissingBlobs(
  transport: CasHttpTransport,
  state: ProbeState,
  headFn: (sha256: string, opts?: RemotePullOptions) => Promise<boolean>,
  sha256s: readonly string[],
  opts?: RemotePullManyOptions,
): Promise<string[]> {
  const unique = dedupeCasSha256s(sha256s);
  if (unique.length === 0) return [];
  throwIfAborted(opts?.signal);
  if (unique.length === 1 || state.batchProbeUnsupported) {
    return await probeMissingViaHead(transport, headFn, unique, opts);
  }

  const timeoutMs = resolveTimeoutMs(opts?.timeoutMs, transport.timeoutMs);
  const reqPath = '/api/node/cas/missing';
  const missing: string[] = [];
  for (let offset = 0; offset < unique.length; offset += MAX_BATCH_PROBE_CHUNK) {
    throwIfAborted(opts?.signal);
    const slice = unique.slice(offset, offset + MAX_BATCH_PROBE_CHUNK);
    const bodyBuf = Buffer.from(JSON.stringify({ digests: slice }), 'utf8');
    const bodySha = computeSha256(bodyBuf);

    const chunkOutcome = await transport.runWithReconnectRetry(timeoutMs, opts?.signal, async (signal) => {
      const headers = transport.buildHeaders('POST', reqPath, bodySha);
      const res = await transport.fetchImpl(`${transport.baseUrl}${reqPath}`, {
        method: 'POST',
        headers,
        body: bodyBuf,
        signal,
        redirect: 'manual',
      });
      if (
        res.status === 404 ||
        res.status === 405 ||
        res.status === 501 ||
        (res.status >= 300 && res.status < 400) ||
        res.type === 'opaqueredirect'
      ) {
        await res.body?.cancel().catch(() => {});
        state.batchProbeUnsupported = true;
        return { kind: 'fallback_head' as const, cacheAfterSuccess: false };
      }
      if (res.status === 401 || res.status === 403) {
        // Reverse proxies (e.g. Caddy + Authelia forward_auth) may exempt only
        // `HEAD|GET|PUT /api/node/cas/<64hex>` and reject `POST /api/node/cas/missing` with 401/403.
        // Fall back to per-digest `HEAD /api/node/cas/:sha256`; only cache `batchProbeUnsupported`
        // after `HEAD` succeeds so genuinely invalid/revoked credentials still fail fast on `HEAD`.
        await res.body?.cancel().catch(() => {});
        return { kind: 'fallback_head' as const, cacheAfterSuccess: true };
      }
      if (!res.ok) {
        throw new CasHttpError(
          'POST',
          slice[0]!,
          res.status,
          await readErrorDetail(res),
          retryAfterMs(res.headers.get('retry-after'), transport.now()),
        );
      }
      let json: { missing?: unknown } | null = null;
      try {
        json = (await res.json()) as { missing?: unknown };
      } catch {
        json = null;
      }
      if (!Array.isArray(json?.missing)) {
        state.batchProbeUnsupported = true;
        return { kind: 'fallback_head' as const, cacheAfterSuccess: false };
      }
      const allowed = new Set(slice);
      const chunkMissing: string[] = [];
      for (const item of json.missing) {
        if (typeof item === 'string' && allowed.has(item)) {
          chunkMissing.push(item);
        }
      }
      return { kind: 'ok' as const, chunkMissing };
    });

    if (chunkOutcome.kind === 'fallback_head') {
      const rest = await probeMissingViaHead(transport, headFn, unique.slice(offset), opts);
      if (chunkOutcome.cacheAfterSuccess) {
        state.batchProbeUnsupported = true;
      }
      missing.push(...rest);
      return missing;
    }
    missing.push(...chunkOutcome.chunkMissing);
  }
  return missing;
}

async function putVerifiedPayload(
  transport: CasHttpTransport,
  valid: string,
  body: Uint8Array<ArrayBuffer>,
  opts?: RemotePushOptions,
): Promise<void> {
  const reqPath = `/api/node/cas/${valid}`;
  const timeoutMs = resolveTimeoutMs(opts?.timeoutMs, transport.timeoutMs);
  await transport.runWithReconnectRetry(timeoutMs, opts?.signal, async (signal) => {
    const headers = transport.buildHeaders('PUT', reqPath, valid);
    const res = await transport.fetchImpl(`${transport.baseUrl}${reqPath}`, {
      method: 'PUT',
      headers,
      body,
      signal,
      redirect: 'manual',
    });
    if (!res.ok) {
      throw new CasHttpError(
        'PUT',
        valid,
        res.status,
        await readErrorDetail(res),
        retryAfterMs(res.headers.get('retry-after'), transport.now()),
      );
    }
    await res.body?.cancel().catch(() => {});
  });
}

export async function pushBlobBuffer(
  transport: CasHttpTransport,
  sha256: string,
  data: Buffer,
  _meta?: BlobMetadata,
  opts?: RemotePushOptions,
): Promise<void> {
  const valid = assertCasSha256(sha256);
  if (data.byteLength > transport.maxBlobBytes) {
    throw Object.assign(
      new Error(`Blob size ${data.byteLength} exceeds maxBlobBytes (${transport.maxBlobBytes})`),
      { code: 'ERR_BUFFER_TOO_LARGE' },
    );
  }
  throwIfAborted(opts?.signal);
  const releaseBudget = await transport.acquirePushBudget(data.byteLength, opts?.signal);
  try {
    // Snapshot shared memory before hashing so the PUT sends the verified bytes.
    const body = data.buffer instanceof ArrayBuffer
      ? Buffer.from(data.buffer, data.byteOffset, data.byteLength)
      : Buffer.from(data);
    const actual = computeSha256(body);
    if (actual !== valid) {
      throw new BlobIntegrityError(valid, actual);
    }
    const payload = new Uint8Array(body.buffer as ArrayBuffer, body.byteOffset, body.byteLength);
    await putVerifiedPayload(transport, valid, payload, opts);
  } finally {
    releaseBudget();
  }
}

/**
 * Reads a local raw or `.zst` CAS file under the adapter's bounded in-flight upload memory
 * budget (`maxPushInflightBytes`), verifies its SHA-256 and `maxBlobBytes` cap, and uploads it.
 */
export async function pushBlobFromFile(
  transport: CasHttpTransport,
  sha256: string,
  filePath: string,
  opts?: RemotePushOptions & { codec?: 'raw' | 'zstd' },
): Promise<void> {
  const valid = assertCasSha256(sha256);
  throwIfAborted(opts?.signal);
  const codec = opts?.codec ?? (filePath.endsWith('.zst') ? 'zstd' : 'raw');
  const st = await fsp.lstat(filePath);
  if (!st.isFile() || st.isSymbolicLink()) {
    throw new Error(`Refusing non-regular CAS upload source: ${filePath}`);
  }
  if (codec === 'raw' && st.size > transport.maxBlobBytes) {
    throw Object.assign(
      new Error(`Blob size ${st.size} exceeds maxBlobBytes (${transport.maxBlobBytes})`),
      { code: 'ERR_BUFFER_TOO_LARGE' },
    );
  }
  const estimatedBytes = codec === 'raw'
    ? Math.max(1, st.size)
    : Math.min(transport.maxBlobBytes, Math.max(st.size * 4, 256 * 1024));
  const releaseBudget = await transport.acquirePushBudget(estimatedBytes, opts?.signal);
  let fh: fsp.FileHandle | null = null;
  try {
    fh = await fsp.open(filePath, fs.constants.O_RDONLY | O_NOFOLLOW);
    const chunks: Buffer[] = [];
    let total = 0;
    const hasher = crypto.createHash('sha256');
    const fileStream = fh.createReadStream({ start: 0, autoClose: false, highWaterMark: 64 * 1024 });
    const decomp = codec === 'zstd' ? zlib.createZstdDecompress({ maxOutputLength: transport.maxBlobBytes }) : null;
    const source = decomp ? fileStream.pipe(decomp) : fileStream;
    if (decomp) {
      fileStream.on('error', (err) => decomp.destroy(err));
    }
    try {
      for await (const rawChunk of source) {
        throwIfAborted(opts?.signal);
        const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk as Uint8Array);
        if (chunk.byteLength === 0) continue;
        total += chunk.byteLength;
        if (total > transport.maxBlobBytes) {
          throw Object.assign(
            new Error(`Blob size ${total} exceeds maxBlobBytes (${transport.maxBlobBytes})`),
            { code: 'ERR_BUFFER_TOO_LARGE' },
          );
        }
        hasher.update(chunk);
        chunks.push(chunk);
      }
    } finally {
      fileStream.destroy();
      decomp?.destroy();
    }
    await fh.close();
    fh = null;

    const actual = hasher.digest('hex');
    if (actual !== valid) {
      throw new BlobIntegrityError(valid, actual);
    }
    const rawBody = chunks.length === 0 ? Buffer.alloc(0) : chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total);
    const payload = rawBody.buffer instanceof ArrayBuffer
      ? new Uint8Array(rawBody.buffer, rawBody.byteOffset, rawBody.byteLength)
      : new Uint8Array(rawBody);
    await putVerifiedPayload(transport, valid, payload, opts);
  } finally {
    if (fh) await fh.close().catch(() => {});
    releaseBudget();
  }
}

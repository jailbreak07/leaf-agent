// CAS blob object HTTP endpoints (HEAD|GET|PUT /api/node/cas/:sha256) and shared CAS gate helpers.

import {
  BlobIntegrityError,
  EMPTY_BODY_SHA256_HEX,
  isLeafSigAuthorizationHeader,
} from '../../../../node/src/index.ts';
import { parseNonNegativeIntEnv, parsePositiveIntEnv, resolveClientIp, sendError, sendJson } from '../../auth.ts';
import type { RouteContext, RouteRequest } from '../context.ts';
import {
  CasConcurrencyGate,
  CasPayloadTooLargeError,
  CasRequestTimeoutError,
  DEFAULT_NODE_CAS_BODY_IDLE_TIMEOUT_MS,
  DEFAULT_NODE_CAS_MAX_CONCURRENCY,
  statCasBlobAsync,
  streamCasBlobGetAsync,
  streamCasBlobPutPrepareAsync,
} from '../node-cas-io.ts';

export const SHA256_LOWER_HEX_RE = /^[0-9a-f]{64}$/;
const DEFAULT_MAX_CAS_BLOB_BYTES = 32 * 1024 * 1024;
const DEFAULT_CAS_AUTH_FAIL_RATE_MAX = 20;
const DEFAULT_CAS_AUTH_FAIL_RATE_WINDOW_MS = 60_000;
const MAX_CAS_AUTH_FAIL_BUCKETS = 4096;

interface CasAuthFailBucket {
  count: number;
  resetAt: number;
}

const casGateByStore = new WeakMap<object, CasConcurrencyGate>();
const casAuthFailByStore = new WeakMap<object, Map<string, CasAuthFailBucket>>();

function getCasAuthFailBuckets(store: object): Map<string, CasAuthFailBucket> {
  let buckets = casAuthFailByStore.get(store);
  if (!buckets) {
    buckets = new Map<string, CasAuthFailBucket>();
    casAuthFailByStore.set(store, buckets);
  }
  return buckets;
}

export function checkCasAuthFailRateLimit(
  ctx: Pick<RouteContext, 'store' | 'config' | 'env' | 'now'>,
  req: RouteRequest['req'],
): { blocked: false } | { blocked: true; retryAfterSec: number } {
  const max = parsePositiveIntEnv(ctx.env, 'LEAF_NODE_CAS_AUTH_FAIL_RATE_MAX', DEFAULT_CAS_AUTH_FAIL_RATE_MAX);
  const nowMs = ctx.now ? ctx.now() : Date.now();
  const clientIp = resolveClientIp(req, ctx.config.trustProxy);
  const buckets = getCasAuthFailBuckets(ctx.store);
  const bucket = buckets.get(clientIp);
  if (!bucket) return { blocked: false };
  if (nowMs >= bucket.resetAt) {
    buckets.delete(clientIp);
    return { blocked: false };
  }
  if (bucket.count >= max) {
    return { blocked: true, retryAfterSec: Math.max(1, Math.ceil((bucket.resetAt - nowMs) / 1000)) };
  }
  return { blocked: false };
}

export function recordCasAuthFailure(
  ctx: Pick<RouteContext, 'store' | 'config' | 'env' | 'now'>,
  req: RouteRequest['req'],
): void {
  const windowMs = parsePositiveIntEnv(
    ctx.env,
    'LEAF_NODE_CAS_AUTH_FAIL_RATE_WINDOW_MS',
    DEFAULT_CAS_AUTH_FAIL_RATE_WINDOW_MS,
  );
  const nowMs = ctx.now ? ctx.now() : Date.now();
  const clientIp = resolveClientIp(req, ctx.config.trustProxy);
  const buckets = getCasAuthFailBuckets(ctx.store);
  const existing = buckets.get(clientIp);
  if (existing && nowMs < existing.resetAt) {
    existing.count += 1;
    buckets.delete(clientIp);
    buckets.set(clientIp, existing);
    return;
  }
  if (existing) buckets.delete(clientIp);
  if (buckets.size >= MAX_CAS_AUTH_FAIL_BUCKETS) {
    for (const [k, b] of buckets) {
      if (nowMs >= b.resetAt) buckets.delete(k);
      if (buckets.size < MAX_CAS_AUTH_FAIL_BUCKETS) break;
    }
    while (buckets.size >= MAX_CAS_AUTH_FAIL_BUCKETS) {
      const oldest = buckets.keys().next().value;
      if (oldest === undefined) break;
      buckets.delete(oldest);
    }
  }
  buckets.set(clientIp, { count: 1, resetAt: nowMs + windowMs });
}

export function getCasConcurrencyGate(ctx: RouteContext): CasConcurrencyGate {
  let gate = casGateByStore.get(ctx.store);
  if (!gate) {
    const maxConcurrency = parsePositiveIntEnv(ctx.env, 'LEAF_NODE_CAS_MAX_CONCURRENCY', DEFAULT_NODE_CAS_MAX_CONCURRENCY);
    const maxQueue = parseNonNegativeIntEnv(ctx.env, 'LEAF_NODE_CAS_MAX_QUEUE', Math.max(16, maxConcurrency * 4));
    gate = new CasConcurrencyGate(maxConcurrency, maxQueue);
    casGateByStore.set(ctx.store, gate);
  }
  return gate;
}

export function isBearerAuthorizationHeader(header: string | undefined): boolean {
  return typeof header === 'string' && /^bearer\s+\S+/i.test(header.trim());
}

export function resolveMaxCasBytes(ctx: RouteContext): number {
  if (ctx.nodeCasMaxBytes !== undefined && Number.isFinite(ctx.nodeCasMaxBytes) && ctx.nodeCasMaxBytes > 0) {
    return Math.trunc(ctx.nodeCasMaxBytes);
  }
  return parsePositiveIntEnv(ctx.env, 'LEAF_NODE_CAS_MAX_BYTES', DEFAULT_MAX_CAS_BLOB_BYTES);
}

function isDecompressionLimitError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const code = (err as NodeJS.ErrnoException).code ?? '';
  const msg = err.message.toLowerCase();
  return (
    code === 'ERR_BUFFER_TOO_LARGE' ||
    code === 'ERR_ZLIB_BINDING_CLOSED' ||
    msg.includes('maxoutputlength') ||
    msg.includes('output length') ||
    msg.includes('cannot create a buffer larger')
  );
}

export function resolveCasBodyIdleTimeoutMs(env: NodeJS.ProcessEnv | undefined, defaultMs: number): number {
  return parsePositiveIntEnv(env, 'LEAF_NODE_CAS_BODY_IDLE_TIMEOUT_MS', defaultMs);
}

export async function handleNodeCasRoute(r: RouteRequest, rawUrlPath: string): Promise<boolean> {
  const { ctx, req, res, method } = r;
  if (method !== 'HEAD' && method !== 'GET' && method !== 'PUT') {
    res.setHeader('Allow', 'HEAD, GET, PUT');
    sendError(res, 405, 'METHOD_NOT_ALLOWED', `Method ${method} not allowed on /api/node/cas/:sha256`);
    return true;
  }

  // Rate-limit repeated authentication failures per client IP (parity with /ws/node).
  const authRateLimit = checkCasAuthFailRateLimit(ctx, req);
  if (authRateLimit.blocked) {
    if (method === 'PUT') {
      req.pause();
      res.setHeader('Connection', 'close');
    }
    res.setHeader('Retry-After', String(authRateLimit.retryAfterSec));
    sendError(res, 429, 'RATE_LIMITED', 'Too many failed node CAS authentication attempts', {
      retryAfterSec: authRateLimit.retryAfterSec,
    });
    return true;
  }

  // Fail closed before reading request body if Authorization header is missing or unknown scheme.
  const authHeader = req.headers.authorization;
  if (!isLeafSigAuthorizationHeader(authHeader) && !isBearerAuthorizationHeader(authHeader)) {
    recordCasAuthFailure(ctx, req);
    if (method === 'PUT') {
      req.pause();
      res.setHeader('Connection', 'close');
    }
    sendError(res, 401, 'UNAUTHORIZED', 'Valid LeafSig or node Bearer authentication required');
    return true;
  }
  if (!ctx.nodeBridge) {
    if (method === 'PUT') {
      req.pause();
      res.setHeader('Connection', 'close');
    }
    sendError(res, 401, 'UNAUTHORIZED', 'Node authentication bridge is unavailable');
    return true;
  }

  const rawSha = rawUrlPath.slice('/api/node/cas/'.length);

  // Complete full authentication (Bearer token or LeafSig Ed25519 signature verification + nonce
  // replay recording against :sha256 for PUT) BEFORE validating :sha256, acquiring a global CAS
  // concurrency slot, or streaming any request body bytes to disk.
  const expectedBodySha = method === 'PUT' ? rawSha : EMPTY_BODY_SHA256_HEX;
  const authRes = await ctx.nodeBridge.authenticateHttpRequest(req, expectedBodySha);
  const node = typeof authRes === 'object' && authRes.ok ? authRes.allowedNodeId : undefined;
  if (!node?.trim() || !ctx.nodeCas) {
    if (method === 'PUT') {
      req.pause();
      res.setHeader('Connection', 'close');
    }
    const authReason = typeof authRes === 'object' && authRes !== null ? authRes.reason : undefined;
    if (authReason === 'lookup_error' || authReason === 'nonce_cache_full') {
      // A burst of signed CAS transfers can fill the nonce window before
      // the PUT limiter. Keep rejecting until space frees up, as for WSS.
      if (authReason === 'nonce_cache_full') res.setHeader('Retry-After', '1');
      sendError(res, 503, 'SERVICE_UNAVAILABLE', 'Node authentication backend temporarily unavailable');
      return true;
    }
    recordCasAuthFailure(ctx, req);
    sendError(res, 401, 'UNAUTHORIZED', 'Invalid or revoked node credentials');
    return true;
  }

  if (!SHA256_LOWER_HEX_RE.test(rawSha)) {
    if (method === 'PUT') {
      req.pause();
      res.setHeader('Connection', 'close');
    }
    sendError(res, 400, 'INVALID_SHA256', 'CAS key must be a 64-character lowercase hexadecimal sha256 digest');
    return true;
  }

  const maxCasBytes = resolveMaxCasBytes(ctx);

  // Early Content-Length check BEFORE acquiring a concurrency slot or opening a temp file.
  if (method === 'PUT') {
    const contentLength = Number.parseInt(String(req.headers['content-length'] ?? ''), 10);
    if (Number.isFinite(contentLength) && contentLength > maxCasBytes) {
      req.pause();
      res.setHeader('Connection', 'close');
      sendError(res, 413, 'PAYLOAD_TOO_LARGE', `Request body too large (${contentLength} > ${maxCasBytes} bytes)`);
      return true;
    }
  }

  const policy = ctx.nodeCas;
  if (method === 'PUT') {
    const retry = policy.retryAfter(node);
    if (retry) {
      req.pause();
      res.setHeader('Connection', 'close');
      res.setHeader('Retry-After', String(retry));
      sendError(res, 429, 'RATE_LIMITED', 'Node CAS upload rate exceeded');
      return true;
    }
  }

  const gate = getCasConcurrencyGate(ctx);
  const releaseSlot = await gate.acquire(req);
  if (!releaseSlot) {
    if (!res.writableEnded && !res.destroyed && !req.destroyed && !req.aborted && !req.readableAborted) {
      res.setHeader('Retry-After', '1');
      if (method === 'PUT') res.setHeader('Connection', 'close');
      sendError(res, 503, 'CAS_OVERLOADED', 'CAS transfer concurrency limit exceeded; retry shortly');
    }
    return true;
  }

  let releaseSpace: (() => void) | undefined;
  try {
    if (method !== 'PUT' && !await policy.canRead(ctx.nodeBridge, node, rawSha)) {
      res.writeHead(404, { 'Cache-Control': 'no-store' });
      res.end();
      return true;
    }
    if (method === 'HEAD') {
      const meta = await statCasBlobAsync(ctx.config.tracesDir, rawSha);
      if (!meta) {
        res.writeHead(404, { 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' });
        res.end();
        return true;
      }
      if (meta.rawBytes !== null && meta.rawBytes > maxCasBytes) {
        res.writeHead(413, { 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' });
        res.end();
        return true;
      }
      const headers: Record<string, string> = {
        'Content-Type': 'application/octet-stream',
        ETag: `"${rawSha}"`,
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'private, no-store',
      };
      if (meta.rawBytes !== null) headers['Content-Length'] = String(meta.rawBytes);
      res.writeHead(200, headers);
      res.end();
      return true;
    }

    if (method === 'GET') {
      let status: 'sent' | 'not_found';
      try {
        status = await streamCasBlobGetAsync(ctx.config.tracesDir, rawSha, maxCasBytes, res);
      } catch (err) {
        if (res.headersSent) {
          if (!res.destroyed) res.destroy();
          if (err instanceof BlobIntegrityError || isDecompressionLimitError(err)) {
            return true;
          }
          throw err;
        }
        if (isDecompressionLimitError(err)) {
          sendError(res, 413, 'DECOMPRESS_LIMIT_EXCEEDED', 'Stored CAS blob exceeds maximum decompressed size');
          return true;
        }
        if (err instanceof BlobIntegrityError) {
          sendError(res, 500, 'BLOB_INTEGRITY_ERROR', 'Stored CAS blob failed integrity verification');
          return true;
        }
        throw err;
      }
      if (status === 'not_found') {
        sendError(res, 404, 'NOT_FOUND', `CAS blob ${rawSha} not found`);
        return true;
      }
      return true;
    }

    // PUT /api/node/cas/:sha256 — stream directly to O_NOFOLLOW 0600 tmpfile while computing SHA-256.
    const rejectQuota = (reason?: string) => {
      req.pause();
      res.setHeader('Connection', 'close');
      sendError(
        res,
        507,
        'CAS_QUOTA_EXCEEDED',
        reason ? `Node CAS upload quota exceeded (${reason})` : 'Node CAS upload quota exceeded',
      );
      return true;
    };
    let uploadLimit = maxCasBytes;
    let prepared: Awaited<ReturnType<typeof streamCasBlobPutPrepareAsync>>;
    try {
      const space = await policy.reserveDetailed(node, rawSha, maxCasBytes, Number(req.headers['content-length']));
      if (!space.ok) return rejectQuota(space.reason);
      releaseSpace = space.release;
      uploadLimit = space.limit;
      const idleTimeoutMs = resolveCasBodyIdleTimeoutMs(ctx.env, DEFAULT_NODE_CAS_BODY_IDLE_TIMEOUT_MS);
      prepared = await streamCasBlobPutPrepareAsync(ctx.config.tracesDir, rawSha, req, uploadLimit, idleTimeoutMs);
    } catch (err) {
      if (err instanceof CasPayloadTooLargeError) {
        if (uploadLimit < maxCasBytes) return rejectQuota(`chunked_quota_limit: limit=${uploadLimit}`);
        res.setHeader('Connection', 'close');
        sendError(res, 413, 'PAYLOAD_TOO_LARGE', err.message);
        return true;
      }
      if (err instanceof CasRequestTimeoutError) {
        if (!res.writableEnded && !res.destroyed && !res.headersSent) {
          res.setHeader('Connection', 'close');
          sendError(res, 408, 'REQUEST_TIMEOUT', err.message);
        } else if (!res.destroyed) {
          res.destroy();
        }
        return true;
      }
      if (!res.writableEnded && !res.destroyed && !res.headersSent && !req.aborted && !req.readableAborted) {
        sendError(res, 500, 'CAS_STORAGE_ERROR', 'Failed to stage CAS blob');
        return true;
      }
      throw err;
    }

    let pendingCommitMarked = false;
    try {
      if (prepared.sha256 !== rawSha) {
        await prepared.cleanup();
        sendError(res, 422, 'DIGEST_MISMATCH', 'Uploaded body SHA-256 digest does not match path :sha256');
        return true;
      }

      const charged = policy.chargeDetailed(node, rawSha, prepared.bytes);
      if (!charged.ok) {
        await prepared.cleanup();
        return rejectQuota(charged.reason);
      }
      pendingCommitMarked = true;
      await policy.flushWrites();
      const written = await prepared.commit();
      res.setHeader('ETag', `"${rawSha}"`);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      sendJson(res, 200, {
        ok: true,
        sha256: rawSha,
        bytes: prepared.bytes,
        deduplicated: written.deduplicated,
      });
      return true;
    } catch (err) {
      await prepared.cleanup();
      if (!res.writableEnded && !res.destroyed && !res.headersSent) {
        sendError(res, 500, 'CAS_STORAGE_ERROR', 'Failed to persist CAS blob');
        return true;
      }
      throw err;
    } finally {
      if (pendingCommitMarked) policy.finishCommit(rawSha);
    }
  } finally {
    releaseSpace?.();
    releaseSlot();
  }
}

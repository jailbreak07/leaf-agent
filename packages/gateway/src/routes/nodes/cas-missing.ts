// CAS blob missing-digest probe endpoint (POST /api/node/cas/missing) and bounded JSON body reader.

import { createHash } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { isLeafSigAuthorizationHeader, parseLeafSigHeader } from '../../../../node/src/index.ts';
import { sendError, sendJson } from '../../auth.ts';
import type { RouteRequest } from '../context.ts';
import { CasPayloadTooLargeError, CasRequestTimeoutError, statCasBlobAsync } from '../node-cas-io.ts';
import {
  SHA256_LOWER_HEX_RE,
  checkCasAuthFailRateLimit,
  getCasConcurrencyGate,
  isBearerAuthorizationHeader,
  recordCasAuthFailure,
  resolveCasBodyIdleTimeoutMs,
  resolveMaxCasBytes,
} from './cas.ts';

const DEFAULT_NODE_CAS_MISSING_BODY_IDLE_TIMEOUT_MS = 15_000;
const MAX_CAS_MISSING_BODY_BYTES = 256 * 1024;
const MAX_CAS_MISSING_DIGESTS = 2048;
const CAS_MISSING_STAT_CONCURRENCY = 16;

async function readBoundedRawBody(
  req: IncomingMessage,
  maxBytes: number,
  idleTimeoutMs = DEFAULT_NODE_CAS_MISSING_BODY_IDLE_TIMEOUT_MS,
): Promise<Buffer> {
  const contentLength = Number.parseInt(String(req.headers['content-length'] ?? ''), 10);
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    req.pause();
    throw new CasPayloadTooLargeError('Request body too large');
  }
  if (req.destroyed || req.aborted || req.readableAborted || req.errored) {
    throw req.errored ?? new Error('Request aborted');
  }
  if (req.readableEnded) {
    return Buffer.alloc(0);
  }
  const effectiveIdleTimeoutMs =
    Number.isFinite(idleTimeoutMs) && idleTimeoutMs > 0
      ? Math.floor(idleTimeoutMs)
      : DEFAULT_NODE_CAS_MISSING_BODY_IDLE_TIMEOUT_MS;
  return await new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    const clearIdleTimer = () => {
      if (idleTimer !== null) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
    };
    const cleanup = () => {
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
      chunks.length = 0;
      cleanup();
      req.pause();
      reject(err);
    };
    const armIdleTimer = () => {
      if (settled) return;
      clearIdleTimer();
      idleTimer = setTimeout(() => {
        fail(new CasRequestTimeoutError(`CAS request body stream idle after ${effectiveIdleTimeoutMs}ms`));
      }, effectiveIdleTimeoutMs);
      idleTimer.unref?.();
    };
    const onData = (chunk: Buffer | string) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.byteLength;
      if (total > maxBytes) {
        fail(new CasPayloadTooLargeError('Request body too large'));
        return;
      }
      chunks.push(buf);
      armIdleTimer();
    };
    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(chunks.length === 0 ? Buffer.alloc(0) : Buffer.concat(chunks, total));
    };
    const onError = (err: Error) => fail(err);
    const onAborted = () => fail(new Error('Request aborted'));
    const onClose = () => {
      if (!settled && !req.complete) {
        fail(new Error('Request closed'));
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

export async function handleNodeCasMissingRoute(r: RouteRequest): Promise<boolean> {
  const { ctx, req, res, method } = r;
  if (method !== 'POST') {
    res.setHeader('Allow', 'POST');
    sendError(res, 405, 'METHOD_NOT_ALLOWED', `Method ${method} not allowed on /api/node/cas/missing`);
    return true;
  }

  const authRateLimit = checkCasAuthFailRateLimit(ctx, req);
  if (authRateLimit.blocked) {
    req.pause();
    res.setHeader('Connection', 'close');
    res.setHeader('Retry-After', String(authRateLimit.retryAfterSec));
    sendError(res, 429, 'RATE_LIMITED', 'Too many failed node CAS authentication attempts', {
      retryAfterSec: authRateLimit.retryAfterSec,
    });
    return true;
  }

  const authHeader = req.headers.authorization;
  const isLeafSig = isLeafSigAuthorizationHeader(authHeader);
  const isBearer = !isLeafSig && isBearerAuthorizationHeader(authHeader);
  if (!isLeafSig && !isBearer) {
    recordCasAuthFailure(ctx, req);
    req.pause();
    res.setHeader('Connection', 'close');
    sendError(res, 401, 'UNAUTHORIZED', 'Valid LeafSig or node Bearer authentication required');
    return true;
  }
  if (!ctx.nodeBridge || !ctx.nodeCas) {
    req.pause();
    res.setHeader('Connection', 'close');
    sendError(res, 401, 'UNAUTHORIZED', 'Node authentication bridge is unavailable');
    return true;
  }

  // Eliminate active-nodeId pre-auth oracles (401 vs 413/408):
  // - Bearer tokens are body-independent, so verify fully before reading the body.
  // - LeafSig signatures cover SHA-256(body), so perform only stateless header syntax
  //   validation before reading the bounded body, then verify credentials + Ed25519
  //   signature atomically via authenticateHttpRequest(req, bodySha).
  let authenticatedBearerNode: string | undefined;
  if (isBearer) {
    const bearerRes = await ctx.nodeBridge.authenticateHttpRequest(req);
    const bearerNode = typeof bearerRes === 'object' && bearerRes.ok ? bearerRes.allowedNodeId : undefined;
    if (!bearerNode?.trim()) {
      req.pause();
      res.setHeader('Connection', 'close');
      const reason = typeof bearerRes === 'object' && bearerRes !== null ? bearerRes.reason : undefined;
      if (reason === 'lookup_error' || reason === 'nonce_cache_full') {
        if (reason === 'nonce_cache_full') res.setHeader('Retry-After', '1');
        sendError(res, 503, 'SERVICE_UNAVAILABLE', 'Node authentication backend temporarily unavailable');
        return true;
      }
      recordCasAuthFailure(ctx, req);
      sendError(res, 401, 'UNAUTHORIZED', 'Invalid or revoked node credentials');
      return true;
    }
    authenticatedBearerNode = bearerNode;
  } else {
    const parsedHeader = parseLeafSigHeader(authHeader);
    if (!parsedHeader.ok) {
      recordCasAuthFailure(ctx, req);
      req.pause();
      res.setHeader('Connection', 'close');
      sendError(res, 401, 'UNAUTHORIZED', 'Invalid or revoked node credentials');
      return true;
    }
  }

  let rawBody: Buffer;
  try {
    const idleTimeoutMs = resolveCasBodyIdleTimeoutMs(ctx.env, DEFAULT_NODE_CAS_MISSING_BODY_IDLE_TIMEOUT_MS);
    rawBody = await readBoundedRawBody(req, MAX_CAS_MISSING_BODY_BYTES, idleTimeoutMs);
  } catch (err) {
    if (isLeafSig) {
      // Charge unauthenticated oversize/stalled/broken bodies to the IP auth-failure limiter
      // so attackers cannot hold sockets or spam 413/408 indefinitely without tripping 429.
      recordCasAuthFailure(ctx, req);
    }
    if (err instanceof CasPayloadTooLargeError) {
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
    if (!res.writableEnded && !res.destroyed && !res.headersSent) {
      sendError(res, 400, 'BAD_REQUEST', 'Failed to read CAS probe request body');
    }
    return true;
  }

  let node: string | undefined = authenticatedBearerNode;
  if (isLeafSig) {
    const bodySha = createHash('sha256').update(rawBody).digest('hex');
    const authRes = await ctx.nodeBridge.authenticateHttpRequest(req, bodySha);
    node = typeof authRes === 'object' && authRes.ok ? authRes.allowedNodeId : undefined;
    if (!node?.trim()) {
      res.setHeader('Connection', 'close');
      const reason = typeof authRes === 'object' && authRes !== null ? authRes.reason : undefined;
      if (reason === 'lookup_error' || reason === 'nonce_cache_full') {
        if (reason === 'nonce_cache_full') res.setHeader('Retry-After', '1');
        sendError(res, 503, 'SERVICE_UNAVAILABLE', 'Node authentication backend temporarily unavailable');
        return true;
      }
      recordCasAuthFailure(ctx, req);
      sendError(res, 401, 'UNAUTHORIZED', 'Invalid or revoked node credentials');
      return true;
    }
  }
  if (!node?.trim()) {
    recordCasAuthFailure(ctx, req);
    sendError(res, 401, 'UNAUTHORIZED', 'Invalid or revoked node credentials');
    return true;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody.toString('utf8'));
  } catch {
    sendError(res, 400, 'INVALID_JSON', 'Request body must be valid JSON');
    return true;
  }
  const digests = (parsed as { digests?: unknown } | null)?.digests;
  if (!Array.isArray(digests) || digests.length > MAX_CAS_MISSING_DIGESTS) {
    sendError(res, 400, 'INVALID_REQUEST', `digests must be an array of at most ${MAX_CAS_MISSING_DIGESTS} sha256 strings`);
    return true;
  }
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const item of digests) {
    if (typeof item !== 'string' || !SHA256_LOWER_HEX_RE.test(item)) {
      sendError(res, 400, 'INVALID_SHA256', 'Every digest must be a 64-character lowercase hexadecimal sha256 digest');
      return true;
    }
    if (!seen.has(item)) {
      seen.add(item);
      unique.push(item);
    }
  }

  const gate = getCasConcurrencyGate(ctx);
  if (res.destroyed || res.writableEnded) return true;
  const releaseSlot = await gate.acquire();
  if (!releaseSlot) {
    if (!res.writableEnded && !res.destroyed) {
      res.setHeader('Retry-After', '1');
      sendError(res, 503, 'CAS_OVERLOADED', 'CAS transfer concurrency limit exceeded; retry shortly');
    }
    return true;
  }

  try {
    const policy = ctx.nodeCas;
    const maxCasBytes = resolveMaxCasBytes(ctx);
    const present = new Set<string>();
    let cursor = 0;
    const workerCount = Math.min(unique.length, CAS_MISSING_STAT_CONCURRENCY);
    const worker = async () => {
      while (true) {
        const idx = cursor++;
        if (idx >= unique.length) return;
        const sha = unique[idx]!;
        if (!await policy.canRead(ctx.nodeBridge!, node!, sha)) continue;
        const meta = await statCasBlobAsync(ctx.config.tracesDir, sha);
        if (!meta) continue;
        if (meta.rawBytes !== null && meta.rawBytes > maxCasBytes) continue;
        present.add(sha);
      }
    };
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
    const missing = unique.filter((sha) => !present.has(sha));
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, no-store');
    sendJson(res, 200, { ok: true, missing });
    return true;
  } finally {
    releaseSlot();
  }
}

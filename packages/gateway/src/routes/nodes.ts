// Gateway routes for Execution Node pairing, credential management, and CAS blob sync.
// Zero SQLite writes in Gateway: all credential/pairing persistence traverses Kernel UDS RPC.

import { createHash } from 'node:crypto';
import { existsSync, unlinkSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_NODE_STALE_MS, type NodeCredentialRecord, type NodeRecord } from '../../../kernel/src/index.ts';
import {
  BlobIntegrityError,
  EMPTY_BODY_SHA256_HEX,
  isLeafSigAuthorizationHeader,
  loadRemoteNodeIdentity,
  normalizeControlPlaneEndpoints,
  pairRemoteNode,
  resolveRemoteNodeIdentityPath,
} from '../../../node/src/index.ts';
import {
  PolicyStore,
  PrivateFileError,
  DESKTOP_LAN_BIND_FILENAME,
  DESKTOP_LAN_PASSPHRASE_FILENAME,
  MIN_LAN_PASSPHRASE_LENGTH,
  readDesktopLanPassphrase,
  readRegularFileStrictSync,
  resolveDataDirFromSqliteDb,
  writeAtomicPrivateFileSync,
} from '../../../platform/src/index.ts';
import { isSqliteExclusivelyLocked } from '../../../store/src/index.ts';
import { isSecureRequest, parseNonNegativeIntEnv, parsePositiveIntEnv, resolveClientIp, sendError, sendJson, type SessionState } from '../auth.ts';
import { isLoopbackAddress } from '../config.ts';
import {
  admitAuth,
  assertOriginCsrfHeaders,
  readJsonBody,
  safeDecodeURIComponent,
  getTurnControl,
  type RouteContext,
  type RouteRequest,
} from './context.ts';
import {
  CasConcurrencyGate,
  CasPayloadTooLargeError,
  CasRequestTimeoutError,
  DEFAULT_NODE_CAS_BODY_IDLE_TIMEOUT_MS,
  DEFAULT_NODE_CAS_MAX_CONCURRENCY,
  statCasBlobAsync,
  streamCasBlobGetAsync,
  streamCasBlobPutPrepareAsync,
} from './node-cas-io.ts';
import { resolveAppVersionAndCommit } from './onboarding.ts';
import { publishSettingsUpdated } from './sync-and-sse.ts';
import { isManagedRuntimeMode } from '../managed-runtime.ts';

const SHA256_LOWER_HEX_RE = /^[0-9a-f]{64}$/;
const DEFAULT_MAX_CAS_BLOB_BYTES = 32 * 1024 * 1024;
const DEFAULT_NODE_CAS_MISSING_BODY_IDLE_TIMEOUT_MS = 15_000;
const MAX_CAS_MISSING_BODY_BYTES = 256 * 1024;
const MAX_CAS_MISSING_DIGESTS = 2048;
const CAS_MISSING_STAT_CONCURRENCY = 16;
const MAX_PAIR_START_BODY_BYTES = 8 * 1024;
const MAX_PAIR_EXCHANGE_BODY_BYTES = 16 * 1024;
const MAX_PAIR_JOIN_BODY_BYTES = 8 * 1024;
const MAX_LAN_CONFIG_BODY_BYTES = 8 * 1024;
const MAX_REVOKE_BODY_BYTES = 8 * 1024;
const MAX_LAN_PASSPHRASE_LENGTH = 512;
const PASSPHRASE_FORBIDDEN_CHAR_RE = /[\r\n\0]/;
const PAIR_CODE_FORBIDDEN_CHAR_RE = /\s|[\x00-\x1f\x7f]/;
const DEFAULT_EXCHANGE_RATE_WINDOW_MS = 60_000;
const DEFAULT_EXCHANGE_RATE_MAX = 20;
const MAX_RATE_BUCKETS = 4096;

interface RateBucket { count: number; resetAt: number; }
interface PairingReceiptRecord {
  pairId: string;
  codeHash: string | null;
  deviceLabel: string | null;
  createdAt: number;
  expiresAt: number;
  consumedAt: number | null;
  redeemedNodeId: string | null;
}

const MAX_PAIRING_RECEIPTS = 64;
const PAIRING_RECEIPT_RETENTION_MS = 24 * 60 * 60 * 1000;

const exchangeRateByStore = new WeakMap<object, Map<string, RateBucket>>();
const casGateByStore = new WeakMap<object, CasConcurrencyGate>();
const pairingReceiptsByStore = new WeakMap<object, Map<string, PairingReceiptRecord>>();

function hashPairingCode(code: string): string {
  return createHash('sha256').update(code).digest('hex');
}

function getPairingReceipts(store: object): Map<string, PairingReceiptRecord> {
  let map = pairingReceiptsByStore.get(store);
  if (!map) {
    map = new Map();
    pairingReceiptsByStore.set(store, map);
  }
  return map;
}

function insertPairingReceipt(
  receipts: Map<string, PairingReceiptRecord>,
  id: string,
  entry: PairingReceiptRecord,
  now: number = Date.now(),
): void {
  const cutoff = now - PAIRING_RECEIPT_RETENTION_MS;
  for (const [existingId, r] of receipts) {
    if (Math.max(r.expiresAt, r.consumedAt ?? 0) < cutoff) receipts.delete(existingId);
  }
  receipts.delete(id);
  while (receipts.size >= MAX_PAIRING_RECEIPTS) {
    const oldest = receipts.keys().next().value;
    if (oldest === undefined) break;
    receipts.delete(oldest);
  }
  receipts.set(id, entry);
}

function recordPairingStarted(
  store: object,
  created: { pairId: string; code: string; deviceLabel?: string | null; createdAt: number; expiresAt: number },
  now: number = Date.now(),
): void {
  const receipts = getPairingReceipts(store);
  insertPairingReceipt(
    receipts,
    created.pairId,
    {
      pairId: created.pairId,
      codeHash: hashPairingCode(created.code),
      deviceLabel: created.deviceLabel ?? null,
      createdAt: created.createdAt,
      expiresAt: created.expiresAt,
      consumedAt: null,
      redeemedNodeId: null,
    },
    now,
  );
}

function recordPairingRedeemed(
  store: object,
  code: string,
  nodeId: string,
  consumedAt: number,
  deviceLabel?: string | null,
  now: number = Date.now(),
): PairingReceiptRecord | null {
  const receipts = getPairingReceipts(store);
  const targetHash = hashPairingCode(code);
  for (const receipt of receipts.values()) {
    if (receipt.codeHash === targetHash && receipt.consumedAt === null) {
      receipt.consumedAt = consumedAt;
      receipt.redeemedNodeId = nodeId;
      receipt.codeHash = null;
      return receipt;
    }
  }
  const fallbackId = `redeemed_${nodeId}_${consumedAt}`;
  const entry: PairingReceiptRecord = {
    pairId: fallbackId,
    codeHash: null,
    deviceLabel: deviceLabel ?? null,
    createdAt: consumedAt,
    expiresAt: consumedAt,
    consumedAt,
    redeemedNodeId: nodeId,
  };
  insertPairingReceipt(receipts, fallbackId, entry, now);
  return entry;
}

function listRecentPairingReceipts(store: object, now: number) {
  const receipts = getPairingReceipts(store);
  const cutoff = now - PAIRING_RECEIPT_RETENTION_MS;
  const out: Array<{
    pairId: string;
    deviceLabel: string | null;
    createdAt: number;
    expiresAt: number;
    status: 'pending' | 'redeemed' | 'expired';
    consumedAt: number | null;
    redeemedNodeId: string | null;
  }> = [];
  for (const [id, r] of receipts) {
    if (Math.max(r.expiresAt, r.consumedAt ?? 0) < cutoff) {
      receipts.delete(id);
      continue;
    }
    out.push({
      pairId: r.pairId,
      deviceLabel: r.deviceLabel,
      createdAt: r.createdAt,
      expiresAt: r.expiresAt,
      status: r.consumedAt !== null ? 'redeemed' : r.expiresAt <= now ? 'expired' : 'pending',
      consumedAt: r.consumedAt,
      redeemedNodeId: r.redeemedNodeId,
    });
  }
  return out;
}

function requireMethod(res: ServerResponse, method: string, expected: 'GET' | 'POST' | 'DELETE'): boolean {
  if (method === expected) return true;
  res.setHeader('Allow', expected);
  sendError(res, 405, 'METHOD_NOT_ALLOWED', `Expected ${expected}`);
  return false;
}

function getCasConcurrencyGate(ctx: RouteContext): CasConcurrencyGate {
  let gate = casGateByStore.get(ctx.store);
  if (!gate) {
    const maxConcurrency = parsePositiveIntEnv(ctx.env, 'LEAF_NODE_CAS_MAX_CONCURRENCY', DEFAULT_NODE_CAS_MAX_CONCURRENCY);
    const maxQueue = parseNonNegativeIntEnv(ctx.env, 'LEAF_NODE_CAS_MAX_QUEUE', Math.max(16, maxConcurrency * 4));
    gate = new CasConcurrencyGate(maxConcurrency, maxQueue);
    casGateByStore.set(ctx.store, gate);
  }
  return gate;
}

function getRateBuckets(map: WeakMap<object, Map<string, RateBucket>>, store: object): Map<string, RateBucket> {
  let buckets = map.get(store);
  if (!buckets) { buckets = new Map<string, RateBucket>(); map.set(store, buckets); }
  return buckets;
}

function checkRateLimit(
  buckets: Map<string, RateBucket>,
  ip: string,
  maxReqs: number,
  windowMs: number,
  increment: boolean,
  nowMs = Date.now(),
): { ok: true } | { ok: false; retryAfterSec: number } {
  const existing = buckets.get(ip);
  if (existing && existing.resetAt > nowMs) {
    if (existing.count >= maxReqs) return { ok: false, retryAfterSec: Math.max(1, Math.ceil((existing.resetAt - nowMs) / 1000)) };
    if (increment) existing.count += 1;
    return { ok: true };
  }
  if (existing) buckets.delete(ip);
  if (!increment) return { ok: true };
  if (buckets.size >= MAX_RATE_BUCKETS) {
    for (const [k, v] of buckets) if (v.resetAt <= nowMs) buckets.delete(k);
    while (buckets.size >= MAX_RATE_BUCKETS) {
      const oldest = buckets.keys().next().value;
      if (oldest === undefined) break;
      buckets.delete(oldest);
    }
  }
  buckets.set(ip, { count: 1, resetAt: nowMs + windowMs });
  return { ok: true };
}

function checkPairExchangeRateLimit(ctx: RouteContext, req: IncomingMessage, nowMs = Date.now()): { ok: true } | { ok: false; retryAfterSec: number } {
  const maxReqs = parsePositiveIntEnv(ctx.env, 'LEAF_PAIR_EXCHANGE_RATE_MAX', DEFAULT_EXCHANGE_RATE_MAX);
  const windowMs = parsePositiveIntEnv(ctx.env, 'LEAF_PAIR_EXCHANGE_RATE_WINDOW_MS', DEFAULT_EXCHANGE_RATE_WINDOW_MS);
  const clientIp = resolveClientIp(req, ctx.config.trustProxy);
  return checkRateLimit(getRateBuckets(exchangeRateByStore, ctx.store), clientIp, maxReqs, windowMs, true, nowMs);
}

function sanitizeCredential(c: NodeCredentialRecord): Record<string, unknown> {
  return {
    nodeId: c.nodeId,
    credentialId: c.credentialId,
    keyAlg: c.keyAlg,
    status: c.status,
    deviceLabel: c.deviceLabel,
    os: c.os,
    arch: c.arch,
    createdAt: c.createdAt,
    lastUsedAt: c.lastUsedAt,
    revokedAt: c.revokedAt,
    revokeReason: c.revokeReason,
  };
}

function isBearerAuthorizationHeader(header: string | undefined): boolean {
  return typeof header === 'string' && /^bearer\s+\S+/i.test(header.trim());
}

function resolveMaxCasBytes(ctx: RouteContext): number {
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

function resolveCasBodyIdleTimeoutMs(env: NodeJS.ProcessEnv | undefined, defaultMs: number): number {
  return parsePositiveIntEnv(env, 'LEAF_NODE_CAS_BODY_IDLE_TIMEOUT_MS', defaultMs);
}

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

async function handleNodeCasMissingRoute(r: RouteRequest): Promise<boolean> {
  const { ctx, req, res, method } = r;
  if (method !== 'POST') {
    res.setHeader('Allow', 'POST');
    sendError(res, 405, 'METHOD_NOT_ALLOWED', `Method ${method} not allowed on /api/node/cas/missing`);
    return true;
  }

  const authHeader = req.headers.authorization;
  if (!isLeafSigAuthorizationHeader(authHeader) && !isBearerAuthorizationHeader(authHeader)) {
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

  const pre = await ctx.nodeBridge.preAuthenticateHttpRequest(req);
  if (!pre.ok) {
    req.pause();
    res.setHeader('Connection', 'close');
    if (pre.reason === 'lookup_error' || pre.reason === 'nonce_cache_full') {
      if (pre.reason === 'nonce_cache_full') res.setHeader('Retry-After', '1');
      sendError(res, 503, 'SERVICE_UNAVAILABLE', 'Node authentication backend temporarily unavailable');
      return true;
    }
    sendError(res, 401, 'UNAUTHORIZED', 'Invalid or revoked node credentials');
    return true;
  }

  let rawBody: Buffer;
  try {
    const idleTimeoutMs = resolveCasBodyIdleTimeoutMs(ctx.env, DEFAULT_NODE_CAS_MISSING_BODY_IDLE_TIMEOUT_MS);
    rawBody = await readBoundedRawBody(req, MAX_CAS_MISSING_BODY_BYTES, idleTimeoutMs);
  } catch (err) {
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

  let node: string | undefined;
  if (pre.kind === 'leafsig') {
    const bodySha = createHash('sha256').update(rawBody).digest('hex');
    const authRes = pre.finalize(bodySha);
    node = typeof authRes === 'object' && authRes.ok ? authRes.allowedNodeId : undefined;
    if (!node?.trim()) {
      res.setHeader('Connection', 'close');
      const reason = typeof authRes === 'object' ? authRes.reason : undefined;
      if (reason === 'lookup_error' || reason === 'nonce_cache_full') {
        if (reason === 'nonce_cache_full') res.setHeader('Retry-After', '1');
        sendError(res, 503, 'SERVICE_UNAVAILABLE', 'Node authentication backend temporarily unavailable');
        return true;
      }
      sendError(res, 401, 'UNAUTHORIZED', 'Invalid or revoked node credentials');
      return true;
    }
  } else {
    node = typeof pre.auth === 'object' && pre.auth !== null ? pre.auth.allowedNodeId : undefined;
  }
  if (!node?.trim()) {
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

async function handleNodeCasRoute(r: RouteRequest, rawUrlPath: string): Promise<boolean> {
  if (rawUrlPath === '/api/node/cas/missing') {
    return handleNodeCasMissingRoute(r);
  }
  const { ctx, req, res, method } = r;
  if (method !== 'HEAD' && method !== 'GET' && method !== 'PUT') {
    res.setHeader('Allow', 'HEAD, GET, PUT');
    sendError(res, 405, 'METHOD_NOT_ALLOWED', `Method ${method} not allowed on /api/node/cas/:sha256`);
    return true;
  }

  // Fail closed before reading request body if Authorization header is missing or unknown scheme.
  const authHeader = req.headers.authorization;
  if (!isLeafSigAuthorizationHeader(authHeader) && !isBearerAuthorizationHeader(authHeader)) {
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

function classifyPrivateLanIpv4(address: string): 'rfc1918' | 'cgnat' | null {
  const parts = address.split('.');
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return null;
    const n = Number(part);
    if (n > 255) return null;
    octets.push(n);
  }
  const [a, b] = octets as [number, number, number, number];
  if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) {
    return 'rfc1918';
  }
  // RFC6598 CGNAT / Tailscale 100.64.0.0/10
  if (a === 100 && b >= 64 && b <= 127) {
    return 'cgnat';
  }
  return null;
}

// Rank physical private LAN first, then other private interfaces, then encrypted mesh/VPN tunnels,
// then local container/VM bridges. Public routable IPv4s are excluded before ranking.
function pairingAddressRank(name: string, kind: 'rfc1918' | 'cgnat'): number {
  if (/^(docker|br-|br\d|bridge|veth(?!ernet)|virbr|vboxnet|vmnet|vmware|podman|cni)/i.test(name)) return 3;
  if (/^(tailscale|wg|wireguard|utun|tun|tap|zt|zerotier|vpn|ppp)/i.test(name) || kind === 'cgnat') return 2;
  const physical = /^(en|eth|wl|wi-?fi|以太网|无线局域网)/i.test(name);
  return physical ? 0 : 1;
}

function listPrivateLanIpv4Addresses(): string[] {
  const ranks = new Map<string, number>();
  try {
    const ifaces = os.networkInterfaces();
    for (const [name, entries] of Object.entries(ifaces)) {
      if (!entries) continue;
      for (const entry of entries) {
        if (!entry || entry.internal) continue;
        const family = String(entry.family);
        if (family !== 'IPv4' && family !== '4') continue;
        const addr = entry.address?.trim();
        if (!addr) continue;
        const kind = classifyPrivateLanIpv4(addr);
        if (!kind) continue;
        ranks.set(addr, Math.min(ranks.get(addr) ?? Infinity, pairingAddressRank(name, kind)));
      }
    }
  } catch {
    // Non-fatal in restricted sandbox environments.
  }
  return [...ranks]
    .sort(([a, rankA], [b, rankB]) => rankA - rankB || a.localeCompare(b))
    .map(([address]) => address);
}

// The listener may be local even when the Console has a routable HTTPS origin.
// Only advertise an authority safe to include in the copied CLI command.
function resolvePairingOrigin(req: IncomingMessage, ctx: RouteContext): string | undefined {
  const host = req.headers.host;
  if (!host || !isSecureRequest(req, ctx.config.trustProxy)) return;
  if (!/^(?:[a-z0-9.-]+|\[[a-f0-9:]+\])(?::\d+)?$/i.test(host)) return;
  const url = URL.parse(`https://${host}`);
  if (!url) return;
  const name = url.hostname.replace(/\.$/, '');
  if (isLoopbackAddress(name) || name.endsWith('.localhost') || name === '0.0.0.0' || name === '[::]') return;
  return url.origin;
}

function resolveEffectivePort(req: IncomingMessage, configPort: number): number | null {
  const sockPort = (req.socket as { localPort?: number } | undefined)?.localPort;
  if (typeof sockPort === 'number' && Number.isFinite(sockPort) && sockPort > 0) {
    return sockPort;
  }
  const rawHost = typeof req.headers.host === 'string' ? req.headers.host.trim() : '';
  const portMatch = rawHost.match(/:(\d+)$/);
  if (portMatch) {
    const parsed = Number.parseInt(portMatch[1]!, 10);
    if (Number.isFinite(parsed) && parsed > 0 && parsed <= 65535) return parsed;
  }
  return Number.isFinite(configPort) && configPort > 0 ? configPort : null;
}

function resolveGatewayDataDir(ctx: RouteContext): string {
  const envDir = ctx.env?.LEAF_DATA_DIR?.trim();
  if (envDir) return path.resolve(envDir);
  const dbDir = resolveDataDirFromSqliteDb(ctx.store.db);
  if (dbDir) return dbDir;
  if (ctx.config.settingsPath) return path.dirname(path.resolve(ctx.config.settingsPath));
  return path.dirname(path.resolve(ctx.config.stateDbPath));
}

function assertOwnerOrLoopbackLocal(
  ctx: RouteContext,
  req: IncomingMessage,
  res: ServerResponse,
  session: SessionState,
): boolean {
  if (session.role === 'owner') return true;
  if (session.role === 'local') {
    const remoteAddr = (req.socket as { remoteAddress?: string } | undefined)?.remoteAddress;
    if (!remoteAddr) return true;
    const clientIp = resolveClientIp(req, ctx.config.trustProxy);
    if (isLoopbackAddress(clientIp)) return true;
  }
  sendError(res, 403, 'FORBIDDEN', '需要管理员登录会话或本机回环访问权限');
  return false;
}

function readPersistedLanBindOverride(dataDir: string): boolean | null {
  try {
    const raw = readRegularFileStrictSync(path.join(dataDir, DESKTOP_LAN_BIND_FILENAME), {
      maxBytes: 8192,
      forbiddenModeMask: 0o077,
    });
    const parsed = JSON.parse(raw.trim()) as { enabled?: unknown } | null;
    return typeof parsed?.enabled === 'boolean' ? parsed.enabled : null;
  } catch {
    return null;
  }
}

function readPersistedLanConfigState(
  dataDir: string,
  env?: NodeJS.ProcessEnv,
): { enabled: boolean; override: boolean | null; hasPassphrase: boolean } {
  const override = readPersistedLanBindOverride(dataDir);
  const enabled = override === true;
  const hasPassphrase = (env?.LEAF_AUTH_PASSPHRASE?.trim().length ?? 0) >= MIN_LAN_PASSPHRASE_LENGTH ||
    Boolean(readDesktopLanPassphrase(dataDir));
  return { enabled, override, hasPassphrase };
}

const AUTO_ENABLED_NODE_DISPATCH_MODE = 'canary' as const;
const AUTO_NODE_DISPATCH_LAN_ACTOR = 'nodes.lan-config';
const AUTO_NODE_DISPATCH_PAIR_ACTOR = 'nodes.pair-exchange';

function resolveGatewayPolicyStore(ctx: RouteContext, dataDir: string): PolicyStore {
  return (
    ctx.config.policyStore ??
    new PolicyStore({
      policyFilePath: ctx.config.policyFilePath,
      dataDir,
      env: ctx.env ?? process.env,
      warnStream: { write: () => true },
    })
  );
}

/**
 * Auto-enables `runtimePolicy.nodeDispatch.mode = "canary"` when LAN pairing is enabled or a
 * remote node completes pairing on a fresh install where `nodeDispatch.mode` was never explicitly
 * configured. Preserves any explicit operator setting (including explicit `"off"`). Single-machine
 * installs without pairing stay at default `"off"` for zero local Runner fallback overhead.
 */
function ensureNodeDispatchEnabledForPairing(ctx: RouteContext, actorId: string): void {
  const dataDir = resolveGatewayDataDir(ctx);
  const policyStore = resolveGatewayPolicyStore(ctx, dataDir);
  try {
    const snap = policyStore.getSnapshot({ force: true });
    if (snap.stale) return;
    if (snap.policy.runtimePolicy?.nodeDispatch?.mode !== undefined) return;
    policyStore.update(
      { runtimePolicy: { nodeDispatch: { mode: AUTO_ENABLED_NODE_DISPATCH_MODE } } },
      { actorId, expectedRevision: snap.revision },
    );
  } catch {
    // Best-effort: never fail LAN pairing or credential exchange if policy.json is read-only.
  }
}

async function maybeDisableAutoNodeDispatchForLanOff(ctx: RouteContext): Promise<void> {
  const dataDir = resolveGatewayDataDir(ctx);
  const policyStore = resolveGatewayPolicyStore(ctx, dataDir);
  try {
    const snap = policyStore.getSnapshot({ force: true });
    if (snap.stale) return;
    if (snap.policy.runtimePolicy?.nodeDispatch?.mode !== AUTO_ENABLED_NODE_DISPATCH_MODE) return;
    if (snap.updatedBy !== AUTO_NODE_DISPATCH_LAN_ACTOR) return;
    if (ctx.bridge.listNodeCredentials) {
      const credRes = await ctx.bridge.listNodeCredentials();
      if (credRes.credentials.some((c) => c.status === 'active')) return;
    }
    policyStore.update(
      {},
      {
        actorId: AUTO_NODE_DISPATCH_LAN_ACTOR,
        expectedRevision: snap.revision,
        unsetPaths: ['runtimePolicy.nodeDispatch.mode'],
      },
    );
  } catch {
    // Best-effort: never fail LAN disable if policy.json is read-only.
  }
}

function probeCliRemoteNodeConnection(
  identityPath: string,
  wsUrl: string,
  nodeId: string,
): { state: 'connected' | 'connecting'; owner: 'cli' } | undefined {
  const key = createHash('sha256').update(JSON.stringify([wsUrl, nodeId])).digest('hex');
  const prefix = path.join(path.dirname(identityPath), 'node-' + key);
  if (!isSqliteExclusivelyLocked(prefix + '.cli.lock')) return undefined;
  return {
    state: isSqliteExclusivelyLocked(prefix + '.wss.lock') ? 'connected' : 'connecting',
    owner: 'cli',
  };
}

function readRemoteNodeIdentitySummary(
  dataDir: string,
  env?: NodeJS.ProcessEnv,
): {
  nodeId: string;
  baseUrl: string;
  wsUrl: string;
  deviceLabel: string | null;
  pairedAt: number;
  connection?: {
    state: 'connected' | 'connecting';
    owner: 'cli';
  };
} | null {
  try {
    const identity = loadRemoteNodeIdentity({ dataDir, env });
    if (!identity) return null;
    const identityPath = resolveRemoteNodeIdentityPath({ dataDir, env });
    const connection = probeCliRemoteNodeConnection(identityPath, identity.wsUrl, identity.nodeId);
    return {
      nodeId: identity.nodeId,
      baseUrl: identity.baseUrl,
      wsUrl: identity.wsUrl,
      deviceLabel: identity.deviceLabel ?? null,
      pairedAt: identity.pairedAt,
      ...(connection ? { connection } : {}),
    };
  } catch {
    return null;
  }
}

export async function handleNodeRoutes(r: RouteRequest): Promise<boolean> {
  const { ctx, req, res, method, pathname } = r;
  if (isManagedRuntimeMode(ctx.env ?? process.env) && pathname.startsWith('/api/nodes/') && method !== 'GET') {
    sendError(res, 403, 'FORBIDDEN', '托管在线工作台不支持修改主机节点配置');
    return true;
  }

  // Check raw URL path first so literal traversal (`/api/node/cas/../../etc/passwd`) hits CAS route & gets 401/400.
  const rawUrlPath = (req.url ?? '/').split('?')[0] ?? '/';
  if (rawUrlPath.startsWith('/api/node/cas/') || pathname.startsWith('/api/node/cas/')) {
    return handleNodeCasRoute(r, rawUrlPath.startsWith('/api/node/cas/') ? rawUrlPath : pathname);
  }

  // POST /api/nodes/pair/start (authenticated Console/Admin session)
  if (pathname === '/api/nodes/pair/start') {
    if (!requireMethod(res, method, 'POST')) return true;
    const session = admitAuth(ctx, req, res, 'owner');
    if (!session) return true;
    if (!ctx.bridge.createNodePairing) {
      sendError(res, 501, 'NOT_IMPLEMENTED', '当前网关未启用节点配对功能');
      return true;
    }
    const body = await readJsonBody(req, MAX_PAIR_START_BODY_BYTES);
    const deviceLabel = typeof body.deviceLabel === 'string' ? body.deviceLabel : undefined;
    const ttlMs = typeof body.ttlMs === 'number' ? body.ttlMs : undefined;
    const created = await ctx.bridge.createNodePairing({
      ...(deviceLabel !== undefined ? { deviceLabel } : {}),
      ...(ttlMs !== undefined ? { ttlMs } : {}),
      createdBy: session.role,
    });
    recordPairingStarted(ctx.store, created);
    sendJson(res, 200, {
      ok: true,
      pairId: created.pairId,
      code: created.code,
      expiresAt: created.expiresAt,
      createdAt: created.createdAt,
      deviceLabel: created.deviceLabel,
    });
    return true;
  }

  // POST /api/nodes/lan-config (authenticated Owner or loopback local Owner: toggle desktop LAN pairing + 0600 passphrase)
  if (pathname === '/api/nodes/lan-config') {
    if (!requireMethod(res, method, 'POST')) return true;
    const session = admitAuth(ctx, req, res, 'owner');
    if (!session) return true;
    if (!assertOwnerOrLoopbackLocal(ctx, req, res, session)) return true;
    const callerInspected = ctx.auth.inspectDetailed(req, ctx.env);
    const callerHadOwnerSession =
      callerInspected.session.signedIn &&
      callerInspected.session.role === 'owner' &&
      Boolean(callerInspected.sessionTokenId);

    const body = await readJsonBody(req, MAX_LAN_CONFIG_BODY_BYTES);
    if (typeof body.enabled !== 'boolean') {
      sendError(res, 400, 'BAD_REQUEST', '参数 enabled 必须为布尔值');
      return true;
    }
    if (req.headers['x-leaf-root-token'] !== undefined && (body.enabled || body.passphrase !== undefined)) {
      sendError(res, 403, 'FORBIDDEN', 'Enable LAN and manage credentials in the desktop app');
      return true;
    }
    const enabled = body.enabled;
    if (body.passphrase !== undefined && typeof body.passphrase !== 'string') {
      sendError(res, 400, 'INVALID_PASSPHRASE', '访问口令格式无效');
      return true;
    }

    let nextPassphrase: string | null = null;
    if (typeof body.passphrase === 'string') {
      if (PASSPHRASE_FORBIDDEN_CHAR_RE.test(body.passphrase)) {
        sendError(res, 400, 'INVALID_PASSPHRASE', '局域网访问口令不能包含换行符或空字符');
        return true;
      }
      const trimmed = body.passphrase.trim();
      if (trimmed.length > 0) {
        if (trimmed.length < MIN_LAN_PASSPHRASE_LENGTH) {
          sendError(res, 400, 'INVALID_PASSPHRASE', `局域网访问口令至少需要 ${MIN_LAN_PASSPHRASE_LENGTH} 位字符`);
          return true;
        }
        if (trimmed.length > MAX_LAN_PASSPHRASE_LENGTH) {
          sendError(res, 400, 'INVALID_PASSPHRASE', `局域网访问口令最多支持 ${MAX_LAN_PASSPHRASE_LENGTH} 位字符`);
          return true;
        }
        nextPassphrase = trimmed;
      }
    }

    const dataDir = resolveGatewayDataDir(ctx);
    const prevDiskPassphrase = readDesktopLanPassphrase(dataDir) ?? null;
    const prevState = readPersistedLanConfigState(dataDir, ctx.env);
    if (enabled && !nextPassphrase && !prevState.hasPassphrase) {
      sendError(
        res,
        400,
        'PASSPHRASE_REQUIRED',
        `开启局域网配对前，请先设置至少 ${MIN_LAN_PASSPHRASE_LENGTH} 位的访问口令`,
      );
      return true;
    }

    const bindPath = path.join(dataDir, DESKTOP_LAN_BIND_FILENAME);
    const passphrasePath = path.join(dataDir, DESKTOP_LAN_PASSPHRASE_FILENAME);
    const updatedAt = new Date(ctx.now ? ctx.now() : Date.now()).toISOString();

    try {
      if (nextPassphrase !== null) {
        writeAtomicPrivateFileSync(passphrasePath, `${nextPassphrase}\n`, {
          mode: 0o600,
          dirMode: 0o700,
          ensureDir: true,
        });
      }
      writeAtomicPrivateFileSync(
        bindPath,
        `${JSON.stringify({ enabled, updatedAt }, null, 2)}\n`,
        {
          mode: 0o600,
          dirMode: 0o700,
          ensureDir: true,
        },
      );
    } catch (err: unknown) {
      if (err instanceof PrivateFileError && (err.code === 'SYMLINK' || err.code === 'NON_REGULAR')) {
        sendError(res, 400, 'INVALID_CONFIG_FILE', '检测到异常配置文件（符号链接或非普通文件），已拒绝写入局域网配置');
        return true;
      }
      sendError(res, 500, 'LAN_CONFIG_WRITE_FAILED', '保存局域网配对配置失败，请检查数据目录写入权限');
      return true;
    }

    let sessionsRevoked = false;
    if (enabled) {
      const hotPassphrase =
        nextPassphrase ?? (!ctx.config.authPassphrase ? readDesktopLanPassphrase(dataDir) ?? null : null);
      if (hotPassphrase) {
        sessionsRevoked = ctx.auth.setAuthPassphrase(hotPassphrase);
        ctx.config.authPassphrase = hotPassphrase;
      }
      ensureNodeDispatchEnabledForPairing(ctx, AUTO_NODE_DISPATCH_LAN_ACTOR);
    } else {
      if (nextPassphrase !== null) {
        if (ctx.config.authPassphrase) {
          sessionsRevoked = ctx.auth.setAuthPassphrase(nextPassphrase);
          ctx.config.authPassphrase = nextPassphrase;
        } else if (prevDiskPassphrase !== nextPassphrase) {
          ctx.auth.revokeRoleSessions('owner');
          sessionsRevoked = true;
        }
      }
      await maybeDisableAutoNodeDispatchForLanOff(ctx);
    }

    if (sessionsRevoked && callerHadOwnerSession) {
      ctx.auth.reissueSessionCookie('owner', res, req);
    }

    const effectiveIsLoopback = isLoopbackAddress(ctx.config.host);
    const persistedAfter = readPersistedLanConfigState(dataDir, ctx.env);
    const hasPassphrase = persistedAfter.hasPassphrase;
    const restartRequired = enabled === effectiveIsLoopback;
    publishSettingsUpdated(ctx, ['nodes.lanConfig']);
    sendJson(res, 200, {
      ok: true,
      enabled,
      hasPassphrase,
      restartRequired,
      effectiveIsLoopback,
      port: resolveEffectivePort(req, ctx.config.port),
      lanAddresses: listPrivateLanIpv4Addresses(),
    });
    return true;
  }

  // Both operations modify this desktop's saved child identity.
  const leaving = pathname === '/api/nodes/pair/leave';
  if (leaving || pathname === '/api/nodes/pair/join') {
    if (!requireMethod(res, method, 'POST')) return true;
    const session = admitAuth(ctx, req, res, 'owner');
    if (!session) return true;
    if (!assertOwnerOrLoopbackLocal(ctx, req, res, session)) return true;

    const body = await readJsonBody(req, MAX_PAIR_JOIN_BODY_BYTES);
    if (leaving) {
      const opts = { dataDir: resolveGatewayDataDir(ctx), env: ctx.env };
      try {
        const identity = loadRemoteNodeIdentity(opts);
        if (identity) {
          if (identity.nodeId !== body.nodeId || identity.pairedAt !== body.pairedAt) {
            sendError(res, 409, 'PAIRING_CHANGED', '主机配置已变更，请刷新后重试');
            return true;
          }
          // DesktopNodeWssSupervisor watches this file and disconnects on deletion.
          unlinkSync(resolveRemoteNodeIdentityPath(opts));
        }
      } catch {
        sendError(res, 500, 'LEAVE_FAILED', '无法移除本机的主机配置');
        return true;
      }
      publishSettingsUpdated(ctx, ['nodes.remoteNode']);
      sendJson(res, 200, { ok: true });
      return true;
    }

    const rawUrl = typeof body.url === 'string' ? body.url.trim() : '';
    const rawCode = typeof body.code === 'string' ? body.code.trim() : '';
    const deviceLabel = typeof body.deviceLabel === 'string' ? body.deviceLabel.trim() : undefined;
    if (body.nodeId !== undefined && typeof body.nodeId !== 'string') {
      sendError(res, 400, 'INVALID_NODE_ID', '节点 ID 格式无效');
      return true;
    }
    const rawNodeId = typeof body.nodeId === 'string' ? body.nodeId.trim() : '';

    if (!rawUrl) {
      sendError(res, 400, 'INVALID_URL', '请输入主机地址');
      return true;
    }
    try {
      normalizeControlPlaneEndpoints(rawUrl);
    } catch (err: unknown) {
      sendError(res, 400, 'INVALID_URL', '主机地址格式无效，请检查后重试');
      return true;
    }
    if (!rawCode || PAIR_CODE_FORBIDDEN_CHAR_RE.test(rawCode)) {
      sendError(res, 400, 'INVALID_PAIRING_CODE', '请输入有效的一次性配对码（不能包含空白字符）');
      return true;
    }

    const dataDir = resolveGatewayDataDir(ctx);
    try {
      const paired = await pairRemoteNode({
        url: rawUrl,
        code: rawCode,
        ...(deviceLabel ? { deviceLabel } : {}),
        ...(rawNodeId ? { nodeId: rawNodeId, explicitNodeId: true } : {}),
        dataDir,
        env: ctx.env,
        fetchImpl: ctx.fetchImpl,
        now: ctx.now,
      });
      publishSettingsUpdated(ctx, ['nodes.remoteNode']);
      sendJson(res, 200, {
        ok: true,
        nodeId: paired.identity.nodeId,
        credentialId: paired.identity.credentialId,
        baseUrl: paired.identity.baseUrl,
        wsUrl: paired.identity.wsUrl,
        deviceLabel: paired.identity.deviceLabel ?? null,
        pairedAt: paired.identity.pairedAt,
        identitySaved: true,
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      const errCode = (err as NodeJS.ErrnoException | null)?.code
        ?? ((err as { cause?: NodeJS.ErrnoException } | null)?.cause?.code);
      const isLocalPersistError =
        msg.includes('Refusing to access remote node identity') ||
        msg.includes('Remote node identity directory') ||
        (!msg.startsWith('Remote node pairing ') &&
          typeof errCode === 'string' &&
          ['EACCES', 'EPERM', 'ENOSPC', 'EROFS', 'ENOTDIR', 'EISDIR', 'ELOOP'].includes(errCode));
      if (msg.includes('(401 ')) {
        sendError(res, 401, 'INVALID_PAIRING_CODE', '配对码无效或已过期，请在主机重新生成后再试');
      } else if (msg.includes('(429)')) {
        sendError(res, 429, 'RATE_LIMITED', '配对尝试次数过多，请稍后再试');
      } else if (msg.includes('(409 ') || msg.includes('NODE_ID_CONFLICT')) {
        sendError(res, 409, 'NODE_ID_CONFLICT', '该节点 ID 已被注册，请更换名称或先在主机移除旧节点');
      } else if (msg.includes('through an HTTP(S) proxy')) {
        sendError(
          res,
          400,
          'PROXY_BYPASS_REQUIRED',
          '检测到系统 HTTP(S) 代理拦截了明文或局域网配对地址，请改用 https:// 或将该主机加入 NO_PROXY 后重试',
        );
      } else if (msg.includes('SSRF protection')) {
        sendError(res, 400, 'BLOCKED_PAIRING_HOST', '该主机地址属于受保护元数据或非法网段，已拒绝配对连接');
      } else if (isLocalPersistError) {
        sendError(
          res,
          500,
          'IDENTITY_PERSIST_FAILED',
          '保存本机节点凭据失败，请检查数据目录读写权限与磁盘空间（若配对码已失效，请在主机重新生成）',
        );
      } else if (
        msg.startsWith('Invalid nodeId') ||
        msg.startsWith('Invalid pairing code') ||
        msg.startsWith('Invalid control plane URL')
      ) {
        sendError(res, 400, 'BAD_REQUEST', '配对参数无效，请检查主机地址与配对码');
      } else {
        sendError(res, 502, 'PAIRING_FAILED', '连接主机配对失败，请确认主机地址可达且已开启局域网接入');
      }
    }
    return true;
  }

  // POST /api/nodes/pair/exchange (node-called, rate-limited per IP, strict body cap)
  if (pathname === '/api/nodes/pair/exchange') {
    if (!requireMethod(res, method, 'POST')) return true;
    const rl = checkPairExchangeRateLimit(ctx, req);
    if (!rl.ok) {
      res.setHeader('Retry-After', String(rl.retryAfterSec));
      sendError(res, 429, 'RATE_LIMITED', `配对请求过于频繁，请 ${rl.retryAfterSec} 秒后再试`);
      return true;
    }
    if (!ctx.bridge.exchangeNodePairing) {
      sendError(res, 501, 'NOT_IMPLEMENTED', '当前网关未启用节点配对功能');
      return true;
    }
    const body = await readJsonBody(req, MAX_PAIR_EXCHANGE_BODY_BYTES);
    const code = typeof body.code === 'string' ? body.code.trim() : '';
    const publicKeyPem = typeof body.publicKeyPem === 'string' ? body.publicKeyPem : '';
    const os = typeof body.os === 'string' ? body.os.trim() : '';
    const arch = typeof body.arch === 'string' ? body.arch.trim() : '';
    const deviceLabel = typeof body.deviceLabel === 'string' ? body.deviceLabel : undefined;
    if (body.nodeId !== undefined && typeof body.nodeId !== 'string') {
      sendError(res, 400, 'INVALID_NODE_ID', 'nodeId must be a string');
      return true;
    }
    const nodeId = body.nodeId;

    if (!publicKeyPem.trim()) {
      sendError(res, 400, 'INVALID_PUBLIC_KEY', 'publicKeyPem is required');
      return true;
    }
    if (!os || !arch) {
      sendError(res, 400, 'BAD_REQUEST', 'os and arch are required non-empty strings');
      return true;
    }
    if (!code) {
      sendError(res, 401, 'INVALID_PAIRING_CODE', '配对码无效或已过期');
      return true;
    }

    const exchanged = await ctx.bridge.exchangeNodePairing({
      code,
      publicKeyPem,
      os,
      arch,
      ...(deviceLabel !== undefined ? { deviceLabel } : {}),
      ...(nodeId !== undefined ? { nodeId } : {}),
    });

    if (!exchanged.ok) {
      if (exchanged.reason === 'invalid_public_key') {
        sendError(res, 400, 'INVALID_PUBLIC_KEY', 'Invalid Ed25519 SPKI publicKeyPem');
        return true;
      }
      if (exchanged.reason === 'invalid_node_id') {
        sendError(res, 400, 'INVALID_NODE_ID', 'Invalid nodeId syntax');
        return true;
      }
      if (exchanged.reason === 'node_id_conflict') {
        sendError(res, 409, 'NODE_ID_CONFLICT', '该节点 ID 已被注册');
        return true;
      }
      // Uniform 401 for bad / used / expired / revoked pairing codes (no oracle).
      sendError(res, 401, 'INVALID_PAIRING_CODE', '配对码无效或已过期');
      return true;
    }

    ensureNodeDispatchEnabledForPairing(ctx, AUTO_NODE_DISPATCH_PAIR_ACTOR);
    const receipt = recordPairingRedeemed(
      ctx.store,
      code,
      exchanged.credential.nodeId,
      exchanged.credential.createdAt,
      exchanged.credential.deviceLabel,
    );

    publishSettingsUpdated(ctx, ['nodes']);
    sendJson(res, 200, {
      ok: true,
      nodeId: exchanged.credential.nodeId,
      credentialId: exchanged.credential.credentialId,
      keyAlg: 'ed25519',
      createdAt: exchanged.credential.createdAt,
      ...(receipt ? { pairId: receipt.pairId, consumedAt: receipt.consumedAt, redeemedNodeId: receipt.redeemedNodeId } : {}),
    });
    return true;
  }

  // GET /api/nodes (authenticated Console/Admin session)
  if (pathname === '/api/nodes') {
    if (!requireMethod(res, method, 'GET')) return true;
    if (!admitAuth(ctx, req, res, 'read')) return true;
    if (isManagedRuntimeMode(ctx.env ?? process.env)) {
      sendError(res, 403, 'MANAGED_RUNTIME_FORBIDDEN', 'Host nodes are unavailable in managed mode');
      return true;
    }

    const [credRes, regRes] = await Promise.all([
      ctx.bridge.listNodeCredentials ? ctx.bridge.listNodeCredentials() : Promise.resolve({ ok: true as const, credentials: [] as NodeCredentialRecord[] }),
      ctx.bridge.listNodes ? ctx.bridge.listNodes() : Promise.resolve({ nodes: [] as NodeRecord[], summary: null }),
    ]);

    const regById = new Map<string, NodeRecord>();
    for (const n of regRes.nodes) regById.set(n.nodeId, n);
    const credById = new Map<string, NodeCredentialRecord>();
    for (const c of credRes.credentials) credById.set(c.nodeId, c);

    const allIds = new Set<string>([...credById.keys(), ...regById.keys()]);
    const staleCutoff = Date.now() - DEFAULT_NODE_STALE_MS;
    const activeTurnByTurnId = new Map<string, { actorId: string; issueId: string | null; startedAt?: number }>();
    const turnControl = getTurnControl(ctx);
    if (turnControl) {
      const listed = ctx.store.listAgents();
      const agents = Array.isArray(listed) ? listed : listed.agents;
      for (const agent of agents) {
        const active = turnControl.getActiveActorTurn(agent.id);
        if (active?.turnId) {
          const agentIssueId =
            (agent as { issueId?: string | null; issue_id?: string | null }).issueId ??
            (agent as { issue_id?: string | null }).issue_id ??
            null;
          activeTurnByTurnId.set(active.turnId, {
            actorId: agent.id,
            issueId: active.issueId ?? agentIssueId,
            ...(typeof active.startedAt === 'number' && Number.isFinite(active.startedAt)
              ? { startedAt: active.startedAt }
              : {}),
          });
        }
      }
    }
    const nodes = [...allIds].map((id) => {
      const cred = credById.get(id) ?? null;
      const reg = regById.get(id) ?? null;
      const liveWss = ctx.nodeBridge?.getNode(id) ?? null;
      // Socket presence and scheduler readiness are separate. Never wait for
      // the periodic registry sweep to reflect disconnects or stale heartbeats.
      const connected = Boolean(liveWss?.connected);
      const regLastHeartbeatAt =
        typeof reg?.lastHeartbeatAt === 'number' && Number.isFinite(reg.lastHeartbeatAt) ? reg.lastHeartbeatAt : null;
      const liveLastSeenAt =
        typeof liveWss?.lastSeenAt === 'number' && Number.isFinite(liveWss.lastSeenAt) ? liveWss.lastSeenAt : null;
      const lastHeartbeatAt =
        regLastHeartbeatAt !== null && liveLastSeenAt !== null
          ? Math.max(regLastHeartbeatAt, liveLastSeenAt)
          : regLastHeartbeatAt ?? liveLastSeenAt;
      const liveWssFresher =
        liveLastSeenAt !== null && (regLastHeartbeatAt === null || liveLastSeenAt > regLastHeartbeatAt);
      const livePreferredStatus = liveWssFresher
        ? (liveWss?.status === 'draining' || liveWss?.status === 'online' ? liveWss.status : reg?.status)
        : (reg?.status === 'draining' || reg?.status === 'online' ? reg.status : liveWss?.status);
      const status = connected && cred?.status !== 'revoked' && lastHeartbeatAt !== null && lastHeartbeatAt > staleCutoff
        ? (livePreferredStatus === 'draining' ? 'draining' : 'online')
        : 'offline';
      const rawActiveLeases =
        typeof ctx.nodeBridge?.listActiveTurnLeases === 'function'
          ? ctx.nodeBridge.listActiveTurnLeases(id)
          : [];
      const activeLeases = rawActiveLeases.map((lease) => {
        const fromSummary = turnControl?.getDispatchedTurnSummary?.(lease.turnId) ?? null;
        const fromAgent = activeTurnByTurnId.get(lease.turnId) ?? null;
        const leaseExtra = lease as unknown as { actorId?: unknown; issueId?: unknown };
        const actorId =
          fromSummary?.actorId ??
          fromAgent?.actorId ??
          (typeof leaseExtra.actorId === 'string' && leaseExtra.actorId.trim() ? leaseExtra.actorId.trim() : null);
        const issueId =
          fromSummary?.issueId ??
          fromAgent?.issueId ??
          (typeof leaseExtra.issueId === 'string' && leaseExtra.issueId.trim() ? leaseExtra.issueId.trim() : null);
        const startedAt =
          typeof lease.createdAt === 'number' && Number.isFinite(lease.createdAt)
            ? lease.createdAt
            : (fromSummary?.startedAt ?? fromAgent?.startedAt ?? Date.now());
        return { actorId, issueId, startedAt };
      });
      return {
        nodeId: id,
        credentialId: cred?.credentialId ?? null,
        keyAlg: cred?.keyAlg ?? null,
        credentialStatus: cred?.status ?? null,
        deviceLabel: cred?.deviceLabel ?? null,
        os: reg?.os ?? cred?.os ?? null,
        arch: reg?.arch ?? cred?.arch ?? null,
        appVersion: reg?.appVersion ?? liveWss?.appVersion ?? null,
        nodeSha: reg?.nodeSha ?? liveWss?.nodeSha ?? null,
        status,
        drainReason: reg?.drainReason ?? null,
        connected,
        placement: reg?.placement ?? liveWss?.placement ?? null,
        capabilities: reg?.capabilities ?? liveWss?.capabilities ?? [],
        runtimes: reg?.runtimes ?? liveWss?.runtimes ?? [],
        activeTurnCount: activeLeases.length,
        activeLeases,
        createdAt: cred?.createdAt ?? null,
        lastUsedAt: cred?.lastUsedAt ?? null,
        revokedAt: cred?.revokedAt ?? null,
        revokeReason: cred?.revokeReason ?? null,
        connectedAt: reg?.connectedAt ?? liveWss?.connectedAt ?? null,
        lastHeartbeatAt,
      };
    });

    const dataDir = resolveGatewayDataDir(ctx);
    const persistedLan = readPersistedLanConfigState(dataDir, ctx.env);
    const isLoopback = isLoopbackAddress(ctx.config.host);
    const remoteNode = readRemoteNodeIdentitySummary(dataDir, ctx.env);
    const { appVersion, buildCommit: rawBuildCommit } = await resolveAppVersionAndCommit(ctx);
    const buildCommit =
      rawBuildCommit !== 'dev' && rawBuildCommit !== 'leaf-agent'
        ? rawBuildCommit
        : ctx.env?.LEAF_NODE_SHA?.trim() || ctx.env?.LEAF_RELEASE_SHA?.trim() || rawBuildCommit;

    sendJson(res, 200, {
      ok: true,
      appVersion,
      buildCommit,
      nodes,
      credentials: credRes.credentials.map(sanitizeCredential),
      summary: regRes.summary && {
        ...regRes.summary,
        onlineNodes: nodes.filter(n => n.status === 'online').length,
        drainingNodes: nodes.filter(n => n.status === 'draining').length,
      },
      network: {
        bindHost: ctx.config.host,
        publicOrigin: resolvePairingOrigin(req, ctx),
        port: resolveEffectivePort(req, ctx.config.port),
        isLoopback,
        requireAuth: ctx.config.requireAuth,
        lanAddresses: listPrivateLanIpv4Addresses(),
        persistedLanEnabled: persistedLan.enabled,
        hasPersistedPassphrase: persistedLan.hasPassphrase,
        restartRequired: isLoopback ? persistedLan.override === true : persistedLan.override === false,
      },
      ...(remoteNode ? { remoteNode } : {}),
      pairings: listRecentPairingReceipts(ctx.store, ctx.now ? ctx.now() : Date.now()),
    });
    return true;
  }

  // POST /api/nodes/:nodeId/revoke (authenticated Console/Admin session)
  const revokeMatch = pathname.match(/^\/api\/nodes\/([^/]+)\/revoke$/);
  if (revokeMatch) {
    if (!requireMethod(res, method, 'POST')) return true;
    if (!admitAuth(ctx, req, res, 'owner')) return true;
    if (!ctx.bridge.revokeNodeCredential) {
      sendError(res, 501, 'NOT_IMPLEMENTED', '当前网关未启用节点凭证吊销功能');
      return true;
    }
    const nodeId = safeDecodeURIComponent(revokeMatch[1]!).trim();
    if (!nodeId) {
      sendError(res, 400, 'BAD_REQUEST', '节点 ID 不能为空');
      return true;
    }
    const body = await readJsonBody(req, MAX_REVOKE_BODY_BYTES);
    const reason = typeof body.reason === 'string' ? body.reason : undefined;
    // The credential transaction also releases worktrees. Sync polling, a
    // guard check or a heartbeat can observe that release before the RPC
    // returns. Remember the active epochs, never historical cancellations.
    const connectedBefore = ctx.nodeBridge?.connectedNodeIds().includes(nodeId) === true;
    const activeBefore = ctx.nodeBridge?.listActiveTurnLeases(nodeId) ?? [];
    const result = await ctx.bridge.revokeNodeCredential(nodeId, reason);
    if (!result.ok) {
      sendError(res, 404, 'NOT_FOUND', `未找到节点「${nodeId}」的凭证`);
      return true;
    }
    const cancelled = new Set<string>();
    if (result.revoked && ctx.nodeBridge) {
      for (const { turnId, leaseEpoch } of activeBefore) {
        const lease = ctx.nodeBridge.getTurnLease(turnId);
        if (lease?.nodeId !== nodeId || lease.leaseEpoch !== leaseEpoch || lease.state !== 'cancelled') continue;
        if (lease.cancelReason === 'worktree_lease_fast_release' ||
            lease.cancelReason === 'worktree_lease_released' ||
            lease.cancelReason === 'worktree_lease_lease_not_active') {
          cancelled.add(turnId);
        }
      }
    }
    const turnControl = getTurnControl(ctx);
    if (turnControl) {
      for (const turn of turnControl.cancelNodeTurns(nodeId, 'credential_revoked')) {
        if (turn.cancelled) cancelled.add(turn.turnId);
      }
    } else if (ctx.nodeBridge) {
      for (const lease of ctx.nodeBridge.listActiveTurnLeases(nodeId)) {
        const turn = ctx.nodeBridge.cancelTurn(nodeId, lease.turnId, 'credential_revoked');
        if (turn.cancelled) cancelled.add(lease.turnId);
      }
    }
    // The revoke RPC may synchronously close the connection before this final
    // call. Preserve the operation result from the pre-revoke snapshot in that
    // race, while keeping false for nodes that were already offline.
    const disconnected = ctx.nodeBridge
      ? ctx.nodeBridge.disconnectNode(nodeId, 'credential_revoked') || connectedBefore
      : false;
    publishSettingsUpdated(ctx, ['nodes']);
    sendJson(res, 200, {
      ok: true,
      nodeId,
      revoked: result.revoked,
      alreadyRevoked: result.alreadyRevoked,
      cancelledTurns: cancelled.size,
      disconnected,
      credential: sanitizeCredential(result.credential),
    });
    return true;
  }

  // DELETE /api/nodes/:nodeId (authenticated Owner session; safely removes offline/revoked nodes)
  const deleteMatch = pathname.match(/^\/api\/nodes\/([^/]+)$/);
  if (deleteMatch) {
    if (!requireMethod(res, method, 'DELETE')) return true;
    if (!admitAuth(ctx, req, res, 'owner')) return true;
    assertOriginCsrfHeaders(req);
    if (!ctx.bridge.deleteNode) {
      sendError(res, 501, 'NOT_IMPLEMENTED', '当前网关未启用节点删除功能');
      return true;
    }
    const nodeId = safeDecodeURIComponent(deleteMatch[1]!).trim();
    if (!nodeId) {
      sendError(res, 400, 'BAD_REQUEST', '节点 ID 不能为空');
      return true;
    }
    if (ctx.nodeBridge?.getNode(nodeId)?.connected) {
      sendError(res, 409, 'NODE_ACTIVE', '节点当前仍在线，请先断开或吊销凭证后再移除');
      return true;
    }
    const result = await ctx.bridge.deleteNode(nodeId);
    if (!result.ok) {
      if (result.reason === 'not_found') {
        sendError(res, 404, 'NOT_FOUND', `未找到节点「${nodeId}」`);
        return true;
      }
      if (result.reason === 'credential_active') {
        sendError(res, 409, 'CREDENTIAL_ACTIVE', '请先吊销该节点的有效凭证，再执行移除操作');
        return true;
      }
      if (result.reason === 'active_leases') {
        sendError(res, 409, 'ACTIVE_LEASES', '该节点仍有正在执行的工作区任务，无法立即移除');
        return true;
      }
      sendError(res, 409, 'NODE_ACTIVE', '节点当前仍在线，请先断开或吊销凭证后再移除');
      return true;
    }
    publishSettingsUpdated(ctx, ['nodes']);
    sendJson(res, 200, {
      ok: true,
      nodeId: result.nodeId,
      deletedNode: result.deletedNode,
      deletedCredential: result.deletedCredential,
    });
    return true;
  }

  return false;
}

// Upload rate limiting, global concurrency/in-flight byte leases, and bounded stream ingestion.

import crypto from 'node:crypto';
import type http from 'node:http';
import { parsePositiveIntEnv, resolveClientIp, sendError } from '../../auth.ts';
import type { GatewayRoStore } from '../../ro-store.ts';
import { assertOriginCsrfHeaders, checkAuth, type RouteRequest } from '../context.ts';

export const DEFAULT_UPLOAD_RATE_LIMIT_MAX = 60;
export const DEFAULT_UPLOAD_RATE_LIMIT_WINDOW_MS = 60_000;
export const DEFAULT_UPLOAD_QUOTA_BYTES = 1024 * 1024 * 1024; // 1 GiB
export const DEFAULT_UPLOAD_MAX_CONCURRENCY = 8;
export const DEFAULT_UPLOAD_MAX_INFLIGHT_BYTES = 128 * 1024 * 1024; // 128 MiB global in-flight heap budget
export const DEFAULT_UPLOAD_STREAM_IDLE_TIMEOUT_MS = 20_000;
const MAX_UPLOAD_RATE_LIMIT_KEYS = 4096;
const uploadHitsByStore = new WeakMap<GatewayRoStore, Map<string, number[]>>();

let activeUploadCount = 0;
let activeUploadInflightBytes = 0;

export interface UploadConcurrencyLease {
  tryReserveBytes(deltaBytes: number): boolean;
  release(): void;
}

function tryAcquireUploadLease(
  maxConcurrency: number,
  maxInflightBytes: number,
  initialDeclaredBytes = 0,
): UploadConcurrencyLease | null {
  if (activeUploadCount >= maxConcurrency) return null;
  if (
    initialDeclaredBytes > 0 &&
    activeUploadCount > 0 &&
    activeUploadInflightBytes + initialDeclaredBytes > maxInflightBytes
  ) {
    return null;
  }
  activeUploadCount += 1;
  let reservedBytes = 0;
  let released = false;
  return {
    tryReserveBytes(deltaBytes: number): boolean {
      if (released || deltaBytes <= 0) return !released;
      if (activeUploadCount > 1 && activeUploadInflightBytes + deltaBytes > maxInflightBytes) {
        return false;
      }
      reservedBytes += deltaBytes;
      activeUploadInflightBytes += deltaBytes;
      return true;
    },
    release(): void {
      if (released) return;
      released = true;
      activeUploadCount = Math.max(0, activeUploadCount - 1);
      activeUploadInflightBytes = Math.max(0, activeUploadInflightBytes - reservedBytes);
      reservedBytes = 0;
    },
  };
}

function checkAndRecordUploadRateLimit(
  store: GatewayRoStore,
  clientIp: string,
  env: NodeJS.ProcessEnv | undefined,
  nowMs = Date.now(),
): { allowed: true } | { allowed: false; retryAfterSec: number } {
  const maxUploads = parsePositiveIntEnv(env, 'LEAF_UPLOAD_RATE_LIMIT_MAX', DEFAULT_UPLOAD_RATE_LIMIT_MAX);
  const windowMs = parsePositiveIntEnv(env, 'LEAF_UPLOAD_RATE_LIMIT_WINDOW_MS', DEFAULT_UPLOAD_RATE_LIMIT_WINDOW_MS);
  let map = uploadHitsByStore.get(store);
  if (!map) {
    map = new Map();
    uploadHitsByStore.set(store, map);
  }
  const cutoff = nowMs - windowMs;
  const active = (map.get(clientIp) ?? []).filter((ts) => ts > cutoff);
  if (active.length >= maxUploads) {
    map.set(clientIp, active);
    const oldest = active[0]!;
    return { allowed: false, retryAfterSec: Math.max(1, Math.ceil((oldest + windowMs - nowMs) / 1000)) };
  }
  active.push(nowMs);
  map.delete(clientIp);
  if (map.size >= MAX_UPLOAD_RATE_LIMIT_KEYS) {
    const oldestKey = map.keys().next().value;
    if (oldestKey !== undefined) map.delete(oldestKey);
  }
  map.set(clientIp, active);
  return { allowed: true };
}

function formatUploadLimit(maxBytes: number): string {
  if (maxBytes >= 1024 * 1024) {
    const mb = maxBytes / (1024 * 1024);
    return `${Number.isInteger(mb) ? mb : mb.toFixed(1)} MB`;
  }
  return `${Math.max(1, Math.round(maxBytes / 1024))} KB`;
}

// Retain bounded chunks under global concurrency + byte gates and per-stream idle timeout
// until quota admission. Slow senders never hold the root lock or exhaust V8 heap memory.
export async function readUpload(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  maxBytes: number,
  image: boolean,
  idleTimeoutMs: number,
  lease: UploadConcurrencyLease,
): Promise<{ chunks: Buffer[]; size: number; header: Buffer; blob: string | undefined } | null> {
  const failWithError = (
    status: number,
    code: string,
    message: string,
    extra?: Record<string, unknown>,
    retryAfter?: string,
  ) => {
    req.pause();
    if (!res.headersSent && !res.writableEnded && !res.destroyed) {
      if (retryAfter) res.setHeader('Retry-After', retryAfter);
      res.setHeader('Connection', 'close');
      sendError(res, status, code, message, extra);
    }
    return null;
  };
  const tooLarge = () =>
    failWithError(
      413,
      'PAYLOAD_TOO_LARGE',
      `上传文件过大，单个附件最大支持 ${formatUploadLimit(maxBytes)}`,
      { maxBytes },
    );

  if (Number(req.headers['content-length']) > maxBytes) return tooLarge();
  if (req.destroyed || req.aborted) return null;

  return new Promise((resolve, reject) => {
    const hash = image ? crypto.createHash('sha256') : null;
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    let idleTimer: ReturnType<typeof setTimeout> | undefined;

    const clearIdle = () => {
      if (idleTimer !== undefined) {
        clearTimeout(idleTimer);
        idleTimer = undefined;
      }
    };

    const cleanup = () => {
      clearIdle();
      req.removeListener('data', onData);
      req.removeListener('end', onEnd);
      req.removeListener('error', onError);
      req.removeListener('aborted', onAbort);
      req.removeListener('close', onClose);
    };

    const armIdle = () => {
      clearIdle();
      idleTimer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        chunks.length = 0;
        failWithError(408, 'UPLOAD_TIMEOUT', '上传流读取超时，请检查网络连接后重试', { idleTimeoutMs });
        resolve(null);
      }, idleTimeoutMs);
      idleTimer.unref?.();
    };

    const onData = (chunk: Buffer) => {
      if (settled) return;
      if (chunk.byteLength > 0) armIdle();
      size += chunk.length;
      if (size > maxBytes) {
        settled = true;
        cleanup();
        chunks.length = 0;
        tooLarge();
        resolve(null);
        return;
      }
      if (!lease.tryReserveBytes(chunk.length)) {
        settled = true;
        cleanup();
        chunks.length = 0;
        failWithError(429, 'UPLOAD_CONCURRENCY_LIMIT', '并发上传请求过多，请稍后重试', undefined, '1');
        resolve(null);
        return;
      }
      hash?.update(chunk);
      chunks.push(chunk);
    };

    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        chunks,
        size,
        header: Buffer.concat(chunks, Math.min(64, size)),
        blob: hash?.digest('hex'),
      });
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      chunks.length = 0;
      resolve(null);
    };

    const onClose = () => {
      if (settled || req.complete) return;
      settled = true;
      cleanup();
      chunks.length = 0;
      resolve(null);
    };

    const onError = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      chunks.length = 0;
      reject(err);
    };

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('aborted', onAbort);
    req.on('close', onClose);
    armIdle();
  });
}

export function acquireUploadAdmission(r: RouteRequest, maxBytes: number): UploadConcurrencyLease | null {
  const { ctx, req, res } = r;
  const contentLength = Number(req.headers['content-length']);
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    req.pause();
    res.setHeader('Connection', 'close');
    sendError(
      res,
      413,
      'PAYLOAD_TOO_LARGE',
      `上传文件过大，单个附件最大支持 ${formatUploadLimit(maxBytes)}`,
      { maxBytes },
    );
    return null;
  }
  const maxConcurrency = parsePositiveIntEnv(
    ctx.env,
    'LEAF_UPLOAD_MAX_CONCURRENCY',
    DEFAULT_UPLOAD_MAX_CONCURRENCY,
  );
  const maxInflightBytes = parsePositiveIntEnv(
    ctx.env,
    'LEAF_UPLOAD_MAX_INFLIGHT_BYTES',
    DEFAULT_UPLOAD_MAX_INFLIGHT_BYTES,
  );
  const declaredBytes = Number.isFinite(contentLength) && contentLength > 0 ? contentLength : 0;
  const lease = tryAcquireUploadLease(maxConcurrency, maxInflightBytes, declaredBytes);
  if (!lease) {
    req.pause();
    res.setHeader('Retry-After', '1');
    res.setHeader('Connection', 'close');
    sendError(res, 429, 'UPLOAD_CONCURRENCY_LIMIT', '并发上传请求过多，请稍后重试', {
      maxConcurrency,
    });
    return null;
  }
  return lease;
}

export function admitUploadCreate(r: RouteRequest): boolean {
  const { ctx, req, res } = r;
  if (!checkAuth(ctx, req, res, 'user')) return false;
  assertOriginCsrfHeaders(req);
  const clientIp = resolveClientIp(req, ctx.config.trustProxy);
  const rateCheck = checkAndRecordUploadRateLimit(ctx.store, clientIp, ctx.env);
  if (!rateCheck.allowed) {
    res.setHeader('Retry-After', String(rateCheck.retryAfterSec));
    sendError(res, 429, 'RATE_LIMITED', 'Upload rate limit exceeded; please try again later', {
      retryAfterSec: rateCheck.retryAfterSec,
    });
    return false;
  }
  return true;
}

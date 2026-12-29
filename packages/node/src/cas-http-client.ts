// HTTP RemoteBlobSyncAdapter for Gateway `/api/node/cas/:sha256` authenticated via LeafSig (or Bearer token).

import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import zlib from 'node:zlib';
import { findSecretViolation } from '../../platform/src/index.ts';
import {
  BlobIntegrityError,
  DEFAULT_CAS_PULL_CONCURRENCY,
  DEFAULT_CAS_PULL_MAX_RETRIES,
  DEFAULT_CAS_PULL_RETRY_BASE_DELAY_MS,
  DEFAULT_CAS_PULL_RETRY_MAX_DELAY_MS,
  DEFAULT_CAS_PUSH_CONCURRENCY,
  computeSha256,
  isRetryableCasPullError,
  sleepWithAbort,
  type BlobMetadata,
  type RemoteBlobSyncAdapter,
  type RemotePullManyOptions,
  type RemotePullOptions,
  type RemotePullResult,
  type RemotePullToFileOptions,
  type RemotePullToFileResult,
  type RemotePushOptions,
} from './blob-store.ts';
import { sanitizeOutboundText } from './guardrails/outbound-redaction-guard.ts';
import { EMPTY_BODY_SHA256_HEX, signLeafSigRequest } from './leaf-sig.ts';

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const OPEN_WRITE_FLAGS = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW;
const MAX_BATCH_PROBE_CHUNK = 1024;
export const DEFAULT_CAS_HTTP_MAX_BLOB_BYTES = 32 * 1024 * 1024;
export const DEFAULT_CAS_HTTP_TIMEOUT_MS = 120_000;
export const DEFAULT_CAS_HTTP_MAX_RETRIES = DEFAULT_CAS_PULL_MAX_RETRIES;
export const DEFAULT_CAS_HTTP_RETRY_BASE_DELAY_MS = DEFAULT_CAS_PULL_RETRY_BASE_DELAY_MS;
export const DEFAULT_CAS_HTTP_RETRY_MAX_DELAY_MS = DEFAULT_CAS_PULL_RETRY_MAX_DELAY_MS;
export const DEFAULT_CAS_HTTP_PULL_CONCURRENCY = DEFAULT_CAS_PULL_CONCURRENCY;
export const DEFAULT_CAS_HTTP_PUSH_CONCURRENCY = DEFAULT_CAS_PUSH_CONCURRENCY;
export const DEFAULT_CAS_HTTP_MAX_PUSH_INFLIGHT_BYTES = 64 * 1024 * 1024;
const MAX_TRANSPORT_RECONNECT_RETRIES = 3;

export class CasTransportReconnectError extends Error {
  readonly code = 'CAS_TRANSPORT_RECONNECTED';
  readonly generation: number;
  readonly reason: string;

  constructor(reason: string, generation: number) {
    super(`CAS HTTP request aborted due to transport reconnect (${reason}, gen=${generation})`);
    this.name = 'CasTransportReconnectError';
    this.reason = reason;
    this.generation = generation;
  }
}

export function deriveCasBaseUrlFromWsUrl(wsUrl: string): string | null {
  try {
    const u = new URL(wsUrl.trim());
    const proto =
      u.protocol === 'wss:' || u.protocol === 'https:'
        ? 'https:'
        : u.protocol === 'ws:' || u.protocol === 'http:'
          ? 'http:'
          : '';
    if (!proto) return null;
    const basePath = u.pathname.replace(/\/+$/, '').replace(/\/ws\/node$/, '');
    return `${proto}//${u.host}${basePath}`;
  } catch {
    return null;
  }
}

function makeCasTransportRegistryKey(baseUrl: string, nodeId?: string): string {
  const cleanBase = baseUrl.trim().replace(/\/+$/, '');
  const cleanNode = nodeId?.trim() ?? '';
  return `${cleanBase}\0${cleanNode}`;
}

const casAdaptersByTransportKey = new Map<string, Set<WeakRef<CasHttpBlobSyncAdapter>>>();

function registerCasAdapterForTransport(adapter: CasHttpBlobSyncAdapter, baseUrl: string, nodeId?: string): void {
  const key = makeCasTransportRegistryKey(baseUrl, nodeId);
  let bucket = casAdaptersByTransportKey.get(key);
  if (!bucket) {
    bucket = new Set();
    casAdaptersByTransportKey.set(key, bucket);
  }
  for (const ref of bucket) {
    if (!ref.deref()) bucket.delete(ref);
  }
  bucket.add(new WeakRef(adapter));
}

/**
 * Signals all live `CasHttpBlobSyncAdapter` instances bound to `(baseUrl, nodeId)` that the
 * control-plane WSS transport reconnected, aborting any pre-reconnect in-flight HTTP requests
 * stalled on dead sockets so they retry immediately on a fresh connection.
 */
export function notifyCasHttpTransportReconnected(
  baseUrl: string,
  nodeId?: string,
  reason = 'ws_transport_reconnected',
): number {
  const key = makeCasTransportRegistryKey(baseUrl, nodeId);
  const bucket = casAdaptersByTransportKey.get(key);
  if (!bucket || bucket.size === 0) return 0;
  let notified = 0;
  for (const ref of [...bucket]) {
    const adapter = ref.deref();
    if (!adapter) {
      bucket.delete(ref);
      continue;
    }
    adapter.notifyTransportReconnected(reason);
    notified += 1;
  }
  if (bucket.size === 0) {
    casAdaptersByTransportKey.delete(key);
  }
  return notified;
}

export interface CasHttpClientOptions {
  baseUrl: string;
  nodeId?: string;
  privateKeyPem?: string;
  authToken?: string;
  timeoutMs?: number;
  maxBlobBytes?: number;
  /** Maximum total uncompressed bytes concurrently held in flight across `push` / `pushFromFile` (default 64 MiB). */
  maxPushInflightBytes?: number;
  /** Maximum retry attempts for transient `pull` failures (default 5; 0 disables retries). */
  maxRetries?: number;
  /** Initial exponential backoff delay in ms for `pull` retries (default 500). */
  retryBaseDelayMs?: number;
  /** Upper bound for exponential backoff delay in ms (default 16_000). */
  retryMaxDelayMs?: number;
  /** Default bounded concurrency for `pullMany` (default 6). */
  pullConcurrency?: number;
  /** Default bounded concurrency for `probeMissing` HEAD fallback and batch uploads (default 6). */
  pushConcurrency?: number;
  now?: () => number;
  fetchImpl?: typeof fetch;
}

export class CasHttpError extends Error {
  readonly status: number;
  readonly method: string;
  readonly sha256: string;
  readonly detail?: string;
  readonly retryAfterMs?: number;

  constructor(method: string, sha256: string, status: number, detail?: string, retryAfterMs?: number) {
    super(`CAS HTTP ${method} ${sha256} failed with status ${status}${detail ? `: ${detail}` : ''}`);
    this.name = 'CasHttpError';
    this.status = status;
    this.method = method;
    this.sha256 = sha256;
    this.detail = detail;
    this.retryAfterMs = retryAfterMs;
  }
}

function sanitizeInlineUrls(text: string): string {
  return text.replace(/\bhttps?:\/\/[^\s"'<>)\]]+/gi, (rawUrl) => {
    try {
      const parsed = new URL(rawUrl);
      parsed.username = '';
      parsed.password = '';
      parsed.search = '';
      parsed.hash = '';
      return parsed.toString();
    } catch {
      return rawUrl.replace(/[?#].*$/, '');
    }
  });
}

function normalizeSingleLineDiagnostic(text: string, maxLen = 160): string {
  const cleaned = sanitizeInlineUrls(text)
    .replace(/<[^>]{1,128}>/g, ' ')
    .replace(/[\x00-\x1f\x7f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen)}...` : cleaned;
}

function extractStructuredHttpErrorDetail(rawDetail: string | undefined): string {
  if (typeof rawDetail !== 'string' || !rawDetail.trim()) return '';
  const trimmed = rawDetail.trim();
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as {
        code?: unknown;
        message?: unknown;
        error?: { code?: unknown; message?: unknown } | string;
      };
      const nested = parsed && typeof parsed.error === 'object' && parsed.error !== null ? parsed.error : undefined;
      const code = typeof nested?.code === 'string'
        ? nested.code.trim()
        : typeof parsed?.code === 'string'
          ? parsed.code.trim()
          : '';
      const msg = typeof nested?.message === 'string'
        ? nested.message.trim()
        : typeof parsed?.message === 'string'
          ? parsed.message.trim()
          : typeof parsed?.error === 'string'
            ? parsed.error.trim()
            : '';
      if (code && msg) return normalizeSingleLineDiagnostic(`${code}: ${msg}`);
      if (code) return normalizeSingleLineDiagnostic(code);
      if (msg) return normalizeSingleLineDiagnostic(msg);
    } catch {
      // Fall back to sanitized plain-text snippet when JSON is truncated or invalid.
    }
  }
  const titleMatch = /<title[^>]*>([^<]{1,160})<\/title>/i.exec(trimmed);
  if (titleMatch?.[1]) {
    const title = normalizeSingleLineDiagnostic(titleMatch[1]);
    if (title) return title;
  }
  return normalizeSingleLineDiagnostic(trimmed);
}

/**
 * Extracts a concise, single-line, secret-redacted underlying failure reason from a CAS upload error
 * (preserving HTTP method/status, structured Gateway error codes, or nested `fetch` errno/timeout causes).
 */
export function formatCasUploadFailureReason(cause: unknown, maxLength = 240): string {
  if (cause === undefined || cause === null) return '';
  if (typeof cause === 'string') {
    const clean = normalizeSingleLineDiagnostic(cause, maxLength);
    return clean ? sanitizeOutboundText(clean, maxLength) : '';
  }

  const codes: string[] = [];
  const messages: string[] = [];
  const names: string[] = [];
  const seen = new Set<unknown>();
  let cur: unknown = cause;
  for (let depth = 0; depth < 6 && cur !== undefined && cur !== null && !seen.has(cur); depth += 1) {
    seen.add(cur);
    if (typeof cur === 'string') {
      const clean = normalizeSingleLineDiagnostic(cur, maxLength);
      if (clean && !messages.includes(clean)) messages.push(clean);
      break;
    }
    if (typeof cur !== 'object') break;

    const status = (cur as { status?: unknown }).status;
    if (typeof status === 'number' && Number.isFinite(status)) {
      const rawMethod = (cur as { method?: unknown }).method;
      const method = typeof rawMethod === 'string' && rawMethod.trim() ? `${rawMethod.trim().toUpperCase()} ` : '';
      const statusPart = `HTTP ${method}${Math.trunc(status)}`;
      const rawDetail = typeof (cur as { detail?: unknown }).detail === 'string'
        ? (cur as { detail: string }).detail
        : undefined;
      let extra = extractStructuredHttpErrorDetail(rawDetail);
      if (!extra && typeof (cur as { message?: unknown }).message === 'string') {
        const msg = (cur as { message: string }).message.trim();
        const casPrefixMatch = /^CAS HTTP [A-Z]+ [0-9a-f]{64} failed with status \d+(?::\s*(.*))?$/s.exec(msg);
        if (casPrefixMatch) {
          extra = extractStructuredHttpErrorDetail(casPrefixMatch[1]);
        } else if (msg) {
          extra = normalizeSingleLineDiagnostic(msg);
        }
      }
      const formatted = extra ? `${statusPart} (${extra})` : statusPart;
      return sanitizeOutboundText(formatted, maxLength);
    }

    const rawCode = (cur as { code?: unknown; errnoCode?: unknown }).code ?? (cur as { errnoCode?: unknown }).errnoCode;
    const isDomException = typeof DOMException !== 'undefined' && cur instanceof DOMException;
    if (
      (typeof rawCode === 'string' || (typeof rawCode === 'number' && !isDomException)) &&
      String(rawCode).trim()
    ) {
      const codeStr = normalizeSingleLineDiagnostic(String(rawCode), 64);
      if (codeStr && !codes.includes(codeStr)) codes.push(codeStr);
    }
    const rawMsg = (cur as { message?: unknown }).message;
    if (typeof rawMsg === 'string' && rawMsg.trim()) {
      const msgStr = normalizeSingleLineDiagnostic(rawMsg, maxLength);
      if (msgStr && !messages.includes(msgStr)) messages.push(msgStr);
    }
    const rawName = (cur as { name?: unknown }).name;
    if (typeof rawName === 'string' && rawName.trim() && rawName.trim() !== 'Error') {
      const nameStr = normalizeSingleLineDiagnostic(rawName, 64);
      if (nameStr && !names.includes(nameStr)) names.push(nameStr);
    }
    cur = (cur as { cause?: unknown }).cause;
  }

  const nonGenericMessages = messages.length > 1 || codes.length > 0
    ? messages.filter((m) => m.toLowerCase() !== 'fetch failed')
    : messages;
  const joinedMessages = (nonGenericMessages.length > 0 ? nonGenericMessages : messages).join(': ');
  const primaryCode = codes[0];
  let combined = joinedMessages;
  if (primaryCode) {
    if (!combined) {
      combined = primaryCode;
    } else if (!combined.includes(primaryCode)) {
      combined = `${primaryCode}: ${combined}`;
    }
  }
  if (!combined && names.length > 0) {
    combined = names[0]!;
  }
  if (!combined) return '';
  return sanitizeOutboundText(combined, maxLength);
}

export function formatRemoteCasUploadError(
  kind: 'artifact' | 'output' | 'deliverable',
  sha256: string,
  cause?: unknown,
  artifactPath?: string,
): string {
  const prefix = `remote_cas_${kind}_upload_failed:${sha256}`;
  const reason = formatCasUploadFailureReason(cause) || 'unknown_upload_error';
  const cleanPath = typeof artifactPath === 'string' && artifactPath.trim()
    ? sanitizeOutboundText(normalizeSingleLineDiagnostic(artifactPath, 160), 160)
    : '';
  const pathSuffix = cleanPath ? ` [path=${cleanPath}]` : '';
  const combined = `${prefix}: ${reason}${pathSuffix}`;
  if (findSecretViolation({ error: combined }, 'frame')) {
    return `${prefix}: [REDACTED_SECRET_CONTENT]`;
  }
  return combined;
}

function retryAfterMs(value: string | null, now: number): number | undefined {
  if (!value) return undefined;
  const ms = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - now;
  return Number.isSafeInteger(ms) && ms >= 0 && ms <= 2_147_483_647 ? ms : undefined;
}

async function readErrorDetail(res: Response): Promise<string> {
  if (!res.body || res.body.locked) return res.statusText?.trim() ?? '';
  const reader = res.body.getReader();
  const prefix = new Uint8Array(256);
  let used = 0;
  try {
    while (used < prefix.length) {
      const { done, value } = await reader.read();
      if (done || !value.byteLength) break;
      const part = value.subarray(0, prefix.length - used);
      prefix.set(part, used);
      used += part.length;
    }
    // Omit an incomplete UTF-8 sequence at the byte limit.
    const decoded = new TextDecoder().decode(prefix.subarray(0, used), { stream: used === prefix.length });
    return decoded.trim() ? decoded : (res.statusText?.trim() ?? '');
  } catch {
    // A broken error body must not obscure the HTTP status.
    return res.statusText?.trim() ?? '';
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function assertSha256(sha256: string): string {
  if (typeof sha256 !== 'string' || !SHA256_HEX_RE.test(sha256)) {
    throw new Error(`Invalid sha256 digest: ${String(sha256)}`);
  }
  return sha256;
}

function normalizeNonNegativeInt(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.trunc(value));
}

function normalizePositiveInt(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(1, Math.trunc(value));
}

const DISK_FULL_ERRNO_CODES = new Set(['ENOSPC', 'EDQUOT']);

export function isLocalDiskFullError(err: unknown): boolean {
  let cur: unknown = err;
  for (let depth = 0; depth < 5 && cur && typeof cur === 'object'; depth += 1) {
    const code = (cur as { code?: unknown; errnoCode?: unknown }).code ?? (cur as { errnoCode?: unknown }).errnoCode;
    if (typeof code === 'string' && DISK_FULL_ERRNO_CODES.has(code)) {
      return true;
    }
    cur = (cur as { cause?: unknown }).cause;
  }
  return false;
}

export function isRetryableCasHttpPullError(err: unknown, callerSignal?: AbortSignal): boolean {
  if (isLocalDiskFullError(err)) return false;
  return isRetryableCasPullError(err, callerSignal);
}

export function isRetryableCasPushError(err: unknown, callerSignal?: AbortSignal): boolean {
  if (callerSignal?.aborted) return false;
  if (err instanceof BlobIntegrityError || isLocalDiskFullError(err)) return false;
  if (err && typeof err === 'object') {
    const code = (err as { code?: unknown }).code;
    if (code === 'ERR_BUFFER_TOO_LARGE') return false;
    const message = (err as { message?: unknown }).message;
    if (message === 'remote_sync_unavailable') return false;
    const status = (err as { status?: unknown }).status;
    if (typeof status === 'number') {
      return status === 408 || status === 429 || (status >= 500 && status !== 501 && status !== 507);
    }
  }
  return true;
}

async function writeAllFileHandleAsync(fh: fsp.FileHandle, buf: Uint8Array): Promise<void> {
  let offset = 0;
  while (offset < buf.byteLength) {
    const { bytesWritten } = await fh.write(buf, offset, buf.byteLength - offset);
    if (bytesWritten <= 0) throw new Error('Short write to CAS temporary file');
    offset += bytesWritten;
  }
}

export class CasHttpBlobSyncAdapter implements RemoteBlobSyncAdapter {
  readonly handlesPullRetry = true;
  private readonly baseUrl: string;
  private readonly nodeId?: string;
  private readonly privateKeyPem?: string;
  private readonly authToken?: string;
  private readonly timeoutMs: number;
  private readonly maxBlobBytes: number;
  private readonly maxRetries: number;
  private readonly retryBaseDelayMs: number;
  private readonly retryMaxDelayMs: number;
  private readonly pullConcurrency: number;
  private readonly pushConcurrency: number;
  private readonly maxPushInflightBytes: number;
  private readonly now: () => number;
  private readonly fetchImpl: typeof fetch;
  private batchProbeUnsupported = false;
  private inFlightPushBytes = 0;
  private transportGeneration = 0;
  private transportAbortController = new AbortController();
  private readonly pushBudgetWaiters: Array<{
    bytes: number;
    grant: () => void;
    abort: (reason: unknown) => void;
  }> = [];

  constructor(opts: CasHttpClientOptions) {
    if (typeof opts.baseUrl !== 'string' || !opts.baseUrl.trim()) {
      throw new Error('CasHttpBlobSyncAdapter requires non-empty baseUrl');
    }
    const parsed = new URL(opts.baseUrl.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error(`Unsupported CAS baseUrl protocol: ${parsed.protocol}`);
    }
    this.baseUrl = opts.baseUrl.trim().replace(/\/+$/, '');
    this.nodeId = opts.nodeId?.trim() || undefined;
    this.privateKeyPem = opts.privateKeyPem?.trim() ? opts.privateKeyPem : undefined;
    this.authToken = opts.authToken?.trim() || undefined;
    if (this.privateKeyPem && !this.nodeId) {
      throw new Error('CasHttpBlobSyncAdapter requires nodeId when privateKeyPem is set');
    }
    this.timeoutMs = Math.max(10, Math.trunc(opts.timeoutMs ?? DEFAULT_CAS_HTTP_TIMEOUT_MS));
    this.maxBlobBytes = Math.max(1, opts.maxBlobBytes ?? DEFAULT_CAS_HTTP_MAX_BLOB_BYTES);
    this.maxPushInflightBytes = normalizePositiveInt(
      opts.maxPushInflightBytes,
      Math.max(this.maxBlobBytes, DEFAULT_CAS_HTTP_MAX_PUSH_INFLIGHT_BYTES),
    );
    this.maxRetries = normalizeNonNegativeInt(opts.maxRetries, DEFAULT_CAS_HTTP_MAX_RETRIES);
    this.retryBaseDelayMs = normalizeNonNegativeInt(opts.retryBaseDelayMs, DEFAULT_CAS_HTTP_RETRY_BASE_DELAY_MS);
    this.retryMaxDelayMs = normalizeNonNegativeInt(opts.retryMaxDelayMs, DEFAULT_CAS_HTTP_RETRY_MAX_DELAY_MS);
    this.pullConcurrency = normalizePositiveInt(opts.pullConcurrency, DEFAULT_CAS_HTTP_PULL_CONCURRENCY);
    this.pushConcurrency = normalizePositiveInt(opts.pushConcurrency, DEFAULT_CAS_HTTP_PUSH_CONCURRENCY);
    this.now = opts.now ?? (() => Date.now());
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch;
    registerCasAdapterForTransport(this, this.baseUrl, this.nodeId);
  }

  /** Monotonic generation incremented each time the control-plane transport reconnects. */
  getTransportGeneration(): number {
    return this.transportGeneration;
  }

  /**
   * Aborts all pre-reconnect in-flight CAS HTTP requests (and wakes backed-off pull retries)
   * so stalled sockets fail fast and retry immediately on a fresh TCP connection.
   */
  notifyTransportReconnected(reason = 'ws_transport_reconnected'): number {
    this.transportGeneration += 1;
    const prev = this.transportAbortController;
    this.transportAbortController = new AbortController();
    if (!prev.signal.aborted) {
      prev.abort(new CasTransportReconnectError(reason, this.transportGeneration));
    }
    return this.transportGeneration;
  }

  private async sleepUntilRetryOrReconnect(delayMs: number, callerSignal?: AbortSignal): Promise<boolean> {
    if (delayMs <= 0) return false;
    if (callerSignal?.aborted) {
      throw callerSignal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
    }
    const startGen = this.transportGeneration;
    const transportSignal = this.transportAbortController.signal;
    const sleepController = new AbortController();
    let wokeByReconnect = false;
    const onCallerAbort = () => {
      sleepController.abort(callerSignal?.reason ?? new DOMException('The operation was aborted.', 'AbortError'));
    };
    const onTransportAbort = () => {
      wokeByReconnect = true;
      sleepController.abort(transportSignal.reason ?? new CasTransportReconnectError('ws_transport_reconnected', this.transportGeneration));
    };
    callerSignal?.addEventListener('abort', onCallerAbort, { once: true });
    if (transportSignal.aborted) {
      callerSignal?.removeEventListener('abort', onCallerAbort);
      return true;
    }
    transportSignal.addEventListener('abort', onTransportAbort, { once: true });
    try {
      await sleepWithAbort(delayMs, sleepController.signal);
      return this.transportGeneration !== startGen;
    } catch (err) {
      if (wokeByReconnect && !callerSignal?.aborted) return true;
      throw err;
    } finally {
      callerSignal?.removeEventListener('abort', onCallerAbort);
      transportSignal.removeEventListener('abort', onTransportAbort);
    }
  }

  private acquirePushBudget(requestedBytes: number, signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) {
      return Promise.reject(signal.reason ?? new DOMException('The operation was aborted.', 'AbortError'));
    }
    const reserveBytes = Math.max(1, Math.min(Math.trunc(requestedBytes) || 1, this.maxPushInflightBytes));
    const canGrantNow = () =>
      this.inFlightPushBytes === 0 || this.inFlightPushBytes + reserveBytes <= this.maxPushInflightBytes;

    const makeReleaser = () => {
      let released = false;
      return () => {
        if (released) return;
        released = true;
        this.inFlightPushBytes = Math.max(0, this.inFlightPushBytes - reserveBytes);
        while (this.pushBudgetWaiters.length > 0) {
          const head = this.pushBudgetWaiters[0]!;
          if (this.inFlightPushBytes === 0 || this.inFlightPushBytes + head.bytes <= this.maxPushInflightBytes) {
            this.pushBudgetWaiters.shift();
            this.inFlightPushBytes += head.bytes;
            head.grant();
          } else {
            break;
          }
        }
      };
    };

    if (this.pushBudgetWaiters.length === 0 && canGrantNow()) {
      this.inFlightPushBytes += reserveBytes;
      return Promise.resolve(makeReleaser());
    }

    return new Promise<() => void>((resolve, reject) => {
      let settled = false;
      const cleanupAbort = () => {
        signal?.removeEventListener('abort', onAbort);
      };
      const entry = {
        bytes: reserveBytes,
        grant: () => {
          if (settled) return;
          settled = true;
          cleanupAbort();
          resolve(makeReleaser());
        },
        abort: (reason: unknown) => {
          if (settled) return;
          settled = true;
          cleanupAbort();
          reject(reason);
        },
      };
      const onAbort = () => {
        const idx = this.pushBudgetWaiters.indexOf(entry);
        if (idx >= 0) this.pushBudgetWaiters.splice(idx, 1);
        entry.abort(signal?.reason ?? new DOMException('The operation was aborted.', 'AbortError'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.pushBudgetWaiters.push(entry);
    });
  }

  private buildHeaders(method: 'HEAD' | 'GET' | 'PUT' | 'POST', reqPath: string, bodySha256Hex: string): Record<string, string> {
    const headers: Record<string, string> = {};
    if (this.privateKeyPem && this.nodeId) {
      // Sign the canonical protocol route (`/api/node/cas/<sha>`) rather than the
      // reverse-proxy-prefixed URL pathname so proxies stripping subpaths verify cleanly.
      headers.Authorization = signLeafSigRequest({
        method,
        path: reqPath,
        nodeId: this.nodeId,
        privateKeyPem: this.privateKeyPem,
        bodySha256Hex,
        ts: this.now(),
      }).authorization;
    } else if (this.authToken) {
      headers.Authorization = `Bearer ${this.authToken}`;
    }
    if (method === 'PUT') {
      headers['Content-Type'] = 'application/octet-stream';
    } else if (method === 'POST') {
      headers['Content-Type'] = 'application/json';
    }
    return headers;
  }

  private createTimeoutSignal(
    timeoutMs: number = this.timeoutMs,
    callerSignal?: AbortSignal,
  ): { signal: AbortSignal; didTimeout: () => boolean; didTransportReset: () => boolean; cleanup: () => void } {
    const controller = new AbortController();
    let timedOut = false;
    let transportReset = false;
    const transportSignal = this.transportAbortController.signal;
    const onCallerAbort = () => {
      controller.abort(callerSignal?.reason ?? new DOMException('The operation was aborted.', 'AbortError'));
    };
    const onTransportAbort = () => {
      if (callerSignal?.aborted) return;
      transportReset = true;
      controller.abort(
        transportSignal.reason ?? new CasTransportReconnectError('ws_transport_reconnected', this.transportGeneration),
      );
    };
    if (callerSignal) {
      if (callerSignal.aborted) {
        onCallerAbort();
        return { signal: controller.signal, didTimeout: () => false, didTransportReset: () => false, cleanup: () => {} };
      }
      callerSignal.addEventListener('abort', onCallerAbort, { once: true });
    }
    if (transportSignal.aborted) {
      onTransportAbort();
      return {
        signal: controller.signal,
        didTimeout: () => false,
        didTransportReset: () => true,
        cleanup: () => {
          callerSignal?.removeEventListener('abort', onCallerAbort);
        },
      };
    }
    transportSignal.addEventListener('abort', onTransportAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error(`CAS HTTP request timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();
    return {
      signal: controller.signal,
      didTimeout: () => timedOut,
      didTransportReset: () => transportReset,
      cleanup: () => {
        clearTimeout(timer);
        callerSignal?.removeEventListener('abort', onCallerAbort);
        transportSignal.removeEventListener('abort', onTransportAbort);
      },
    };
  }

  async head(sha256: string, opts?: RemotePullOptions): Promise<boolean> {
    const valid = assertSha256(sha256);
    if (opts?.signal?.aborted) {
      throw opts.signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
    }
    const reqPath = `/api/node/cas/${valid}`;
    const timeoutMs = opts?.timeoutMs !== undefined && Number.isFinite(opts.timeoutMs)
      ? Math.max(10, Math.trunc(opts.timeoutMs))
      : this.timeoutMs;
    for (let reconnectRetry = 0; ; ) {
      const startGen = this.transportGeneration;
      const headers = this.buildHeaders('HEAD', reqPath, EMPTY_BODY_SHA256_HEX);
      const { signal, didTransportReset, cleanup } = this.createTimeoutSignal(timeoutMs, opts?.signal);
      try {
        const res = await this.fetchImpl(`${this.baseUrl}${reqPath}`, {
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
          retryAfterMs(res.headers.get('retry-after'), this.now()),
        );
      } catch (err) {
        if (
          !opts?.signal?.aborted &&
          reconnectRetry < MAX_TRANSPORT_RECONNECT_RETRIES &&
          (didTransportReset() || err instanceof CasTransportReconnectError || this.transportGeneration !== startGen)
        ) {
          reconnectRetry += 1;
          continue;
        }
        throw err;
      } finally {
        cleanup();
      }
    }
  }

  private async probeMissingViaHead(
    unique: readonly string[],
    opts?: RemotePullManyOptions,
  ): Promise<string[]> {
    const concurrency = Math.min(unique.length, normalizePositiveInt(opts?.concurrency, this.pushConcurrency));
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
          const exists = await this.head(sha, itemOpts);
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
      if (callerSignal?.aborted) {
        throw callerSignal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
      }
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
  async probeMissing(sha256s: readonly string[], opts?: RemotePullManyOptions): Promise<string[]> {
    const unique: string[] = [];
    const seen = new Set<string>();
    for (const raw of sha256s) {
      const valid = assertSha256(raw);
      if (!seen.has(valid)) {
        seen.add(valid);
        unique.push(valid);
      }
    }
    if (unique.length === 0) return [];
    if (opts?.signal?.aborted) {
      throw opts.signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
    }
    if (unique.length === 1 || this.batchProbeUnsupported) {
      return await this.probeMissingViaHead(unique, opts);
    }

    const timeoutMs = opts?.timeoutMs !== undefined && Number.isFinite(opts.timeoutMs)
      ? Math.max(10, Math.trunc(opts.timeoutMs))
      : this.timeoutMs;
    const reqPath = '/api/node/cas/missing';
    const missing: string[] = [];
    for (let offset = 0; offset < unique.length; offset += MAX_BATCH_PROBE_CHUNK) {
      if (opts?.signal?.aborted) {
        throw opts.signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
      }
      const slice = unique.slice(offset, offset + MAX_BATCH_PROBE_CHUNK);
      const bodyBuf = Buffer.from(JSON.stringify({ digests: slice }), 'utf8');
      const bodySha = computeSha256(bodyBuf);
      for (let reconnectRetry = 0; ; ) {
        const startGen = this.transportGeneration;
        const headers = this.buildHeaders('POST', reqPath, bodySha);
        const { signal, didTransportReset, cleanup } = this.createTimeoutSignal(timeoutMs, opts?.signal);
        try {
          const res = await this.fetchImpl(`${this.baseUrl}${reqPath}`, {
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
            this.batchProbeUnsupported = true;
            const rest = await this.probeMissingViaHead(unique.slice(offset), opts);
            missing.push(...rest);
            return missing;
          }
          if (res.status === 401 || res.status === 403) {
            // Reverse proxies (e.g. Caddy + Authelia forward_auth) may exempt only
            // `HEAD|GET|PUT /api/node/cas/<64hex>` and reject `POST /api/node/cas/missing` with 401/403.
            // Fall back to per-digest `HEAD /api/node/cas/:sha256`; only cache `batchProbeUnsupported`
            // after `HEAD` succeeds so genuinely invalid/revoked credentials still fail fast on `HEAD`.
            await res.body?.cancel().catch(() => {});
            const rest = await this.probeMissingViaHead(unique.slice(offset), opts);
            this.batchProbeUnsupported = true;
            missing.push(...rest);
            return missing;
          }
          if (!res.ok) {
            throw new CasHttpError(
              'POST',
              slice[0]!,
              res.status,
              await readErrorDetail(res),
              retryAfterMs(res.headers.get('retry-after'), this.now()),
            );
          }
          let json: { missing?: unknown } | null = null;
          try {
            json = (await res.json()) as { missing?: unknown };
          } catch {
            json = null;
          }
          if (!Array.isArray(json?.missing)) {
            this.batchProbeUnsupported = true;
            const rest = await this.probeMissingViaHead(unique.slice(offset), opts);
            missing.push(...rest);
            return missing;
          }
          const allowed = new Set(slice);
          for (const item of json.missing) {
            if (typeof item === 'string' && allowed.has(item)) {
              missing.push(item);
            }
          }
          break;
        } catch (err) {
          if (
            !opts?.signal?.aborted &&
            reconnectRetry < MAX_TRANSPORT_RECONNECT_RETRIES &&
            (didTransportReset() || err instanceof CasTransportReconnectError || this.transportGeneration !== startGen)
          ) {
            reconnectRetry += 1;
            continue;
          }
          throw err;
        } finally {
          cleanup();
        }
      }
    }
    return missing;
  }

  async push(sha256: string, data: Buffer, _meta?: BlobMetadata, opts?: RemotePushOptions): Promise<void> {
    const valid = assertSha256(sha256);
    if (data.byteLength > this.maxBlobBytes) {
      throw Object.assign(
        new Error(`Blob size ${data.byteLength} exceeds maxBlobBytes (${this.maxBlobBytes})`),
        { code: 'ERR_BUFFER_TOO_LARGE' },
      );
    }
    if (opts?.signal?.aborted) {
      throw opts.signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
    }
    const releaseBudget = await this.acquirePushBudget(data.byteLength, opts?.signal);
    try {
      // Snapshot shared memory before hashing so the PUT sends the verified bytes.
      const body = data.buffer instanceof ArrayBuffer
        ? Buffer.from(data.buffer, data.byteOffset, data.byteLength)
        : Buffer.from(data);
      const actual = computeSha256(body);
      if (actual !== valid) {
        throw new BlobIntegrityError(valid, actual);
      }
      const reqPath = `/api/node/cas/${valid}`;
      const timeoutMs = opts?.timeoutMs !== undefined && Number.isFinite(opts.timeoutMs)
        ? Math.max(10, Math.trunc(opts.timeoutMs))
        : this.timeoutMs;
      for (let reconnectRetry = 0; ; ) {
        const startGen = this.transportGeneration;
        const headers = this.buildHeaders('PUT', reqPath, valid);
        const { signal, didTransportReset, cleanup } = this.createTimeoutSignal(timeoutMs, opts?.signal);
        try {
          const res = await this.fetchImpl(`${this.baseUrl}${reqPath}`, {
            method: 'PUT',
            headers,
            body: new Uint8Array(body.buffer, body.byteOffset, body.byteLength),
            signal,
            redirect: 'manual',
          });
          if (!res.ok) {
            throw new CasHttpError('PUT', valid, res.status, await readErrorDetail(res),
              retryAfterMs(res.headers.get('retry-after'), this.now()));
          }
          await res.body?.cancel().catch(() => {});
          return;
        } catch (err) {
          if (
            !opts?.signal?.aborted &&
            reconnectRetry < MAX_TRANSPORT_RECONNECT_RETRIES &&
            (didTransportReset() || err instanceof CasTransportReconnectError || this.transportGeneration !== startGen)
          ) {
            reconnectRetry += 1;
            continue;
          }
          throw err;
        } finally {
          cleanup();
        }
      }
    } finally {
      releaseBudget();
    }
  }

  /**
   * Reads a local raw or `.zst` CAS file under the adapter's bounded in-flight upload memory
   * budget (`maxPushInflightBytes`), verifies its SHA-256 and `maxBlobBytes` cap, and uploads it.
   */
  async pushFromFile(
    sha256: string,
    filePath: string,
    opts?: RemotePushOptions & { codec?: 'raw' | 'zstd' },
  ): Promise<void> {
    const valid = assertSha256(sha256);
    if (opts?.signal?.aborted) {
      throw opts.signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
    }
    const codec = opts?.codec ?? (filePath.endsWith('.zst') ? 'zstd' : 'raw');
    const st = await fsp.lstat(filePath);
    if (!st.isFile() || st.isSymbolicLink()) {
      throw new Error(`Refusing non-regular CAS upload source: ${filePath}`);
    }
    if (codec === 'raw' && st.size > this.maxBlobBytes) {
      throw Object.assign(
        new Error(`Blob size ${st.size} exceeds maxBlobBytes (${this.maxBlobBytes})`),
        { code: 'ERR_BUFFER_TOO_LARGE' },
      );
    }
    const estimatedBytes = codec === 'raw'
      ? Math.max(1, st.size)
      : Math.min(this.maxBlobBytes, Math.max(st.size * 4, 256 * 1024));
    const releaseBudget = await this.acquirePushBudget(estimatedBytes, opts?.signal);
    let fh: fsp.FileHandle | null = null;
    try {
      fh = await fsp.open(filePath, fs.constants.O_RDONLY | O_NOFOLLOW);
      const chunks: Buffer[] = [];
      let total = 0;
      const hasher = crypto.createHash('sha256');
      const fileStream = fh.createReadStream({ start: 0, autoClose: false, highWaterMark: 64 * 1024 });
      const decomp = codec === 'zstd' ? zlib.createZstdDecompress({ maxOutputLength: this.maxBlobBytes }) : null;
      const source = decomp ? fileStream.pipe(decomp) : fileStream;
      if (decomp) {
        fileStream.on('error', (err) => decomp.destroy(err));
      }
      try {
        for await (const rawChunk of source) {
          if (opts?.signal?.aborted) {
            throw opts.signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
          }
          const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk as Uint8Array);
          if (chunk.byteLength === 0) continue;
          total += chunk.byteLength;
          if (total > this.maxBlobBytes) {
            throw Object.assign(
              new Error(`Blob size ${total} exceeds maxBlobBytes (${this.maxBlobBytes})`),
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
      const body = rawBody.buffer instanceof ArrayBuffer
        ? new Uint8Array(rawBody.buffer, rawBody.byteOffset, rawBody.byteLength)
        : new Uint8Array(rawBody);
      const reqPath = `/api/node/cas/${valid}`;
      const timeoutMs = opts?.timeoutMs !== undefined && Number.isFinite(opts.timeoutMs)
        ? Math.max(10, Math.trunc(opts.timeoutMs))
        : this.timeoutMs;
      for (let reconnectRetry = 0; ; ) {
        const startGen = this.transportGeneration;
        const headers = this.buildHeaders('PUT', reqPath, valid);
        const { signal, didTransportReset, cleanup } = this.createTimeoutSignal(timeoutMs, opts?.signal);
        try {
          const res = await this.fetchImpl(`${this.baseUrl}${reqPath}`, {
            method: 'PUT',
            headers,
            body,
            signal,
            redirect: 'manual',
          });
          if (!res.ok) {
            throw new CasHttpError('PUT', valid, res.status, await readErrorDetail(res),
              retryAfterMs(res.headers.get('retry-after'), this.now()));
          }
          await res.body?.cancel().catch(() => {});
          return;
        } catch (err) {
          if (
            !opts?.signal?.aborted &&
            reconnectRetry < MAX_TRANSPORT_RECONNECT_RETRIES &&
            (didTransportReset() || err instanceof CasTransportReconnectError || this.transportGeneration !== startGen)
          ) {
            reconnectRetry += 1;
            continue;
          }
          throw err;
        } finally {
          cleanup();
        }
      }
    } finally {
      if (fh) await fh.close().catch(() => {});
      releaseBudget();
    }
  }

  private async pullOnce(
    valid: string,
    timeoutMs: number,
    callerSignal?: AbortSignal,
  ): Promise<RemotePullResult | null> {
    const reqPath = `/api/node/cas/${valid}`;
    const headers = this.buildHeaders('GET', reqPath, EMPTY_BODY_SHA256_HEX);
    const { signal, cleanup } = this.createTimeoutSignal(timeoutMs, callerSignal);
    try {
      const res = await this.fetchImpl(`${this.baseUrl}${reqPath}`, {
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
      if (Number.isFinite(lenHeader) && lenHeader > this.maxBlobBytes) {
        await res.body?.cancel().catch(() => {});
        throw Object.assign(
          new Error(`Remote blob size ${lenHeader} exceeds maxBlobBytes (${this.maxBlobBytes})`),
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
            if (total > this.maxBlobBytes) {
              await reader.cancel().catch(() => {});
              throw Object.assign(
                new Error(`Remote blob size ${total} exceeds maxBlobBytes (${this.maxBlobBytes})`),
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
        if (buf.byteLength > this.maxBlobBytes) {
          throw Object.assign(
            new Error(`Remote blob size ${buf.byteLength} exceeds maxBlobBytes (${this.maxBlobBytes})`),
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

  async pull(sha256: string, opts?: RemotePullOptions): Promise<RemotePullResult | null> {
    const valid = assertSha256(sha256);
    const timeoutMs = opts?.timeoutMs !== undefined && Number.isFinite(opts.timeoutMs)
      ? Math.max(10, Math.trunc(opts.timeoutMs))
      : this.timeoutMs;
    const maxRetries = normalizeNonNegativeInt(opts?.maxRetries, this.maxRetries);
    const callerSignal = opts?.signal;

    let reconnectRetries = 0;
    for (let attempt = 0; ; ) {
      if (callerSignal?.aborted) {
        throw callerSignal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
      }
      const startGen = this.transportGeneration;
      try {
        return await this.pullOnce(valid, timeoutMs, callerSignal);
      } catch (err) {
        const transportReset =
          !callerSignal?.aborted &&
          (err instanceof CasTransportReconnectError || this.transportGeneration !== startGen);
        if (transportReset && reconnectRetries < MAX_TRANSPORT_RECONNECT_RETRIES) {
          reconnectRetries += 1;
          continue;
        }
        if (attempt >= maxRetries || !isRetryableCasHttpPullError(err, callerSignal)) {
          throw err;
        }
        const delayMs = Math.min(this.retryMaxDelayMs, this.retryBaseDelayMs * 2 ** attempt);
        attempt += 1;
        await this.sleepUntilRetryOrReconnect(delayMs, callerSignal);
      }
    }
  }

  private async pullToFileOnce(
    valid: string,
    destPath: string,
    timeoutMs: number,
    maxBytes: number,
    compress: boolean,
    callerSignal?: AbortSignal,
  ): Promise<RemotePullToFileResult | null> {
    const reqPath = `/api/node/cas/${valid}`;
    const headers = this.buildHeaders('GET', reqPath, EMPTY_BODY_SHA256_HEX);
    const { signal, cleanup } = this.createTimeoutSignal(timeoutMs, callerSignal);
    let fh: fsp.FileHandle | null = null;
    let fileCreated = false;
    try {
      const res = await this.fetchImpl(`${this.baseUrl}${reqPath}`, {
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
      let total = 0;

      if (compress) {
        const compressor = zlib.createZstdCompress();
        const drainCompressed = (async () => {
          for await (const rawOut of compressor) {
            const outChunk = Buffer.isBuffer(rawOut) ? rawOut : Buffer.from(rawOut as Uint8Array);
            if (outChunk.byteLength > 0) {
              await writeAllFileHandleAsync(fh!, outChunk);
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
                await writeToCompressor(value);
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
            if (buf.byteLength > 0) await writeToCompressor(buf);
          }
          compressor.end();
          await drainCompressed;
        } catch (err) {
          compressor.destroy();
          await drainCompressed.catch(() => {});
          throw err;
        }
      } else if (res.body && typeof res.body.getReader === 'function') {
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
            await writeAllFileHandleAsync(fh, value);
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
        if (buf.byteLength > 0) await writeAllFileHandleAsync(fh, buf);
      }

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
  async pullToFile(
    sha256: string,
    destPath: string,
    opts?: RemotePullToFileOptions,
  ): Promise<RemotePullToFileResult | null> {
    const valid = assertSha256(sha256);
    const timeoutMs = opts?.timeoutMs !== undefined && Number.isFinite(opts.timeoutMs)
      ? Math.max(10, Math.trunc(opts.timeoutMs))
      : this.timeoutMs;
    const maxRetries = normalizeNonNegativeInt(opts?.maxRetries, this.maxRetries);
    const maxBytes = opts?.maxBytes !== undefined && Number.isFinite(opts.maxBytes) && opts.maxBytes > 0
      ? Math.min(this.maxBlobBytes, Math.trunc(opts.maxBytes))
      : this.maxBlobBytes;
    const compress = Boolean(opts?.compress);
    const callerSignal = opts?.signal;

    let reconnectRetries = 0;
    for (let attempt = 0; ; ) {
      if (callerSignal?.aborted) {
        throw callerSignal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
      }
      const startGen = this.transportGeneration;
      try {
        return await this.pullToFileOnce(valid, destPath, timeoutMs, maxBytes, compress, callerSignal);
      } catch (err) {
        await fsp.unlink(destPath).catch(() => {});
        const transportReset =
          !callerSignal?.aborted &&
          (err instanceof CasTransportReconnectError || this.transportGeneration !== startGen);
        if (transportReset && reconnectRetries < MAX_TRANSPORT_RECONNECT_RETRIES) {
          reconnectRetries += 1;
          continue;
        }
        if (attempt >= maxRetries || !isRetryableCasHttpPullError(err, callerSignal)) {
          throw err;
        }
        const delayMs = Math.min(this.retryMaxDelayMs, this.retryBaseDelayMs * 2 ** attempt);
        attempt += 1;
        await this.sleepUntilRetryOrReconnect(delayMs, callerSignal);
      }
    }
  }

  async pullMany(
    sha256s: Iterable<string>,
    opts?: RemotePullManyOptions,
  ): Promise<Map<string, RemotePullResult | null>> {
    const unique: string[] = [];
    const seen = new Set<string>();
    for (const raw of sha256s) {
      const valid = assertSha256(raw);
      if (!seen.has(valid)) {
        seen.add(valid);
        unique.push(valid);
      }
    }
    const results = new Map<string, RemotePullResult | null>();
    if (unique.length === 0) return results;
    if (opts?.signal?.aborted) {
      throw opts.signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
    }

    const concurrency = Math.min(unique.length, normalizePositiveInt(opts?.concurrency, this.pullConcurrency));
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
          results.set(sha, await this.pull(sha, itemOpts));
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
      if (callerSignal?.aborted) {
        throw callerSignal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
      }
      return results;
    } finally {
      callerSignal?.removeEventListener('abort', onCallerAbort);
    }
  }
}

// CAS HTTP transport state: LeafSig/Bearer request signing, timeout/reconnect abort coordination,
// bounded in-flight push memory budget, and WeakRef transport reconnect registry.

import fs from 'node:fs';
import {
  DEFAULT_CAS_PULL_CONCURRENCY,
  DEFAULT_CAS_PULL_MAX_RETRIES,
  DEFAULT_CAS_PULL_RETRY_BASE_DELAY_MS,
  DEFAULT_CAS_PULL_RETRY_MAX_DELAY_MS,
  DEFAULT_CAS_PUSH_CONCURRENCY,
  sleepWithAbort,
} from '../blob-store.ts';
import { signLeafSigRequest } from '../leaf-sig.ts';
import { CasTransportReconnectError } from './errors.ts';

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
export const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
export const OPEN_WRITE_FLAGS = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW;
export const MAX_BATCH_PROBE_CHUNK = 1024;
export const MAX_TRANSPORT_RECONNECT_RETRIES = 3;

export const DEFAULT_CAS_HTTP_MAX_BLOB_BYTES = 32 * 1024 * 1024;
export const DEFAULT_CAS_HTTP_TIMEOUT_MS = 120_000;
export const DEFAULT_CAS_HTTP_MAX_RETRIES = DEFAULT_CAS_PULL_MAX_RETRIES;
export const DEFAULT_CAS_HTTP_RETRY_BASE_DELAY_MS = DEFAULT_CAS_PULL_RETRY_BASE_DELAY_MS;
export const DEFAULT_CAS_HTTP_RETRY_MAX_DELAY_MS = DEFAULT_CAS_PULL_RETRY_MAX_DELAY_MS;
export const DEFAULT_CAS_HTTP_PULL_CONCURRENCY = DEFAULT_CAS_PULL_CONCURRENCY;
export const DEFAULT_CAS_HTTP_PUSH_CONCURRENCY = DEFAULT_CAS_PUSH_CONCURRENCY;
export const DEFAULT_CAS_HTTP_MAX_PUSH_INFLIGHT_BYTES = 64 * 1024 * 1024;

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

export interface TransportReconnectable {
  notifyTransportReconnected(reason?: string): number;
}

export interface TimeoutSignalHandle {
  signal: AbortSignal;
  didTimeout: () => boolean;
  didTransportReset: () => boolean;
  cleanup: () => void;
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

const casAdaptersByTransportKey = new Map<string, Set<WeakRef<TransportReconnectable>>>();

export function registerCasAdapterForTransport(
  adapter: TransportReconnectable,
  baseUrl: string,
  nodeId?: string,
): void {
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

export function assertCasSha256(sha256: string): string {
  if (typeof sha256 !== 'string' || !SHA256_HEX_RE.test(sha256)) {
    throw new Error(`Invalid sha256 digest: ${String(sha256)}`);
  }
  return sha256;
}

export function dedupeCasSha256s(sha256s: Iterable<string>): string[] {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const raw of sha256s) {
    const valid = assertCasSha256(raw);
    if (!seen.has(valid)) {
      seen.add(valid);
      unique.push(valid);
    }
  }
  return unique;
}

export function normalizeNonNegativeInt(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.trunc(value));
}

export function normalizePositiveInt(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(1, Math.trunc(value));
}

export function resolveTimeoutMs(overrideMs: number | undefined, fallbackMs: number): number {
  return overrideMs !== undefined && Number.isFinite(overrideMs)
    ? Math.max(10, Math.trunc(overrideMs))
    : fallbackMs;
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
  }
}

export class CasHttpTransport {
  readonly baseUrl: string;
  readonly nodeId?: string;
  private readonly privateKeyPem?: string;
  private readonly authToken?: string;
  readonly timeoutMs: number;
  readonly maxBlobBytes: number;
  readonly maxRetries: number;
  readonly retryBaseDelayMs: number;
  readonly retryMaxDelayMs: number;
  readonly pullConcurrency: number;
  readonly pushConcurrency: number;
  private readonly maxPushInflightBytes: number;
  readonly now: () => number;
  readonly fetchImpl: typeof fetch;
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
  }

  getTransportGeneration(): number {
    return this.transportGeneration;
  }

  notifyTransportReconnected(reason = 'ws_transport_reconnected'): number {
    this.transportGeneration += 1;
    const prev = this.transportAbortController;
    this.transportAbortController = new AbortController();
    if (!prev.signal.aborted) {
      prev.abort(new CasTransportReconnectError(reason, this.transportGeneration));
    }
    return this.transportGeneration;
  }

  async sleepUntilRetryOrReconnect(delayMs: number, callerSignal?: AbortSignal): Promise<boolean> {
    if (delayMs <= 0) return false;
    throwIfAborted(callerSignal);
    const startGen = this.transportGeneration;
    const transportSignal = this.transportAbortController.signal;
    const sleepController = new AbortController();
    let wokeByReconnect = false;
    const onCallerAbort = () => {
      sleepController.abort(callerSignal?.reason ?? new DOMException('The operation was aborted.', 'AbortError'));
    };
    const onTransportAbort = () => {
      wokeByReconnect = true;
      sleepController.abort(
        transportSignal.reason ?? new CasTransportReconnectError('ws_transport_reconnected', this.transportGeneration),
      );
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

  acquirePushBudget(requestedBytes: number, signal?: AbortSignal): Promise<() => void> {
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

  buildHeaders(method: 'HEAD' | 'GET' | 'PUT' | 'POST', reqPath: string, bodySha256Hex: string): Record<string, string> {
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

  createTimeoutSignal(timeoutMs: number = this.timeoutMs, callerSignal?: AbortSignal): TimeoutSignalHandle {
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

  async runWithReconnectRetry<T>(
    timeoutMs: number,
    callerSignal: AbortSignal | undefined,
    attempt: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    for (let reconnectRetry = 0; ; ) {
      const startGen = this.transportGeneration;
      const { signal, didTransportReset, cleanup } = this.createTimeoutSignal(timeoutMs, callerSignal);
      try {
        return await attempt(signal);
      } catch (err) {
        if (
          !callerSignal?.aborted &&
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
}

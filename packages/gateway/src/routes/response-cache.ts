import type { IncomingMessage, ServerResponse } from 'node:http';
import { performance } from 'node:perf_hooks';
import {
  DEFAULT_COMPRESS_MIN_BYTES,
  compressBufferAsync,
  createCompressedPayload,
  negotiateEncoding,
  recordResponseStage,
  sendCompressedPayloadAsync,
  varyByEncoding,
  type CompressedPayload,
} from '../../../platform/src/index.ts';
import type { GatewayRoStore } from '../ro-store.ts';

const MAX_RESPONSE_CACHE_ENTRIES = 64;
const MAX_CACHED_RESPONSE_BYTES = 512 * 1024;
const MAX_OVERRIDE_CACHED_RESPONSE_BYTES = 8 * 1024 * 1024;
const MAX_TOTAL_CACHED_BYTES = 16 * 1024 * 1024;
const DEFAULT_COALESCE_MS = 250;
const CHURN_WINDOW_MS = 500;
const CHURN_DV_THRESHOLD = 5;
const CHURN_DV_POLL_INTERVAL_MS = 25;
const MAX_DV_TIMESTAMPS = 64;

export interface CachedJsonOptions {
  /** Incoming request (enables If-None-Match 304 and Accept-Encoding: br/gzip). */
  req?: IncomingMessage;
  /** Logical domain for local HTTP write invalidation (e.g. 'issues', 'memory', 'overview', 'timers', 'agents'). */
  domain?: string;
  /** Coalesce window in ms under high write churn (default 250). Set 0 to disable. */
  coalesceMs?: number;
  /** Optional max age in ms even when data_version is unchanged (e.g. for time-sensitive routes). */
  maxAgeMs?: number;
  /** Optional wall-clock timestamp (ms) provider computed on cache miss to expire the cached entry at a scheduled time (e.g. next due inbox delivery, F02). */
  getExpiresAt?: () => number | null | undefined;
  /** Minimum uncompressed payload size to compress with br/gzip (default 1024 bytes). */
  gzipThresholdBytes?: number;
  /** Optional per-route uncompressed cache size cap in bytes (default 512 KiB, hard-capped at 8 MiB). */
  maxBytes?: number;
  /**
   * Optional out-of-band freshness token (e.g. `runtime-state.json` file signature or spend watermark)
   * compared in-place against the cached entry for the SAME `cacheKey`, invalidating & overwriting
   * in-place without creating zombie cache keys.
   */
  freshnessToken?: string;
  /**
   * When true alongside `freshnessToken`, cache hits validate `freshnessToken` + `maxAgeMs` +
   * `expiresAt` without invalidating on unrelated global SQLite `PRAGMA data_version` bumps.
   */
  ignoreDataVersion?: boolean;
  /**
   * Optional freshness token computed immediately after `compute()` finishes on a cache miss,
   * stored on the resulting cache entry instead of the pre-compute `freshnessToken`.
   */
  getPostComputeFreshnessToken?: () => string | undefined;
  /** Optional clock provider (defaults to `Date.now`). */
  now?: () => number;
}

interface ResponseCacheEntry {
  dv: number;
  freshnessToken?: string;
  builtAt: number;
  expiresAt?: number;
  bytes: number;
  payload: CompressedPayload;
  domain?: string;
}

interface InFlightCacheEntry {
  domain?: string;
  generation: number;
  promise: Promise<ResponseCacheEntry>;
}

interface StoreResponseCacheState {
  entries: Map<string, ResponseCacheEntry>;
  inFlight: Map<string, InFlightCacheEntry>;
  domainGenerations: Map<string, number>;
  totalBytes: number;
  lastObservedDv: number;
  lastDvPollAt: number;
  dvChangeTimestamps: number[];
}

const cacheByStore = new WeakMap<GatewayRoStore, StoreResponseCacheState>();

function getCacheState(store: GatewayRoStore): StoreResponseCacheState {
  let state = cacheByStore.get(store);
  if (!state) {
    state = {
      entries: new Map(),
      inFlight: new Map(),
      domainGenerations: new Map(),
      totalBytes: 0,
      lastObservedDv: -1,
      lastDvPollAt: 0,
      dvChangeTimestamps: [],
    };
    cacheByStore.set(store, state);
  }
  return state;
}

function getDomainGeneration(state: StoreResponseCacheState, domain: string | undefined): number {
  return domain !== undefined ? (state.domainGenerations.get(domain) ?? 0) : 0;
}

function bumpDomainGeneration(state: StoreResponseCacheState, domain: string): void {
  state.domainGenerations.set(domain, (state.domainGenerations.get(domain) ?? 0) + 1);
}

function touchCacheEntry(
  state: StoreResponseCacheState,
  cacheKey: string,
  entry: ResponseCacheEntry,
): void {
  state.entries.delete(cacheKey);
  state.entries.set(cacheKey, entry);
}

function deleteCacheEntry(state: StoreResponseCacheState, cacheKey: string): void {
  const existing = state.entries.get(cacheKey);
  if (existing) {
    state.entries.delete(cacheKey);
    state.totalBytes = Math.max(0, state.totalBytes - existing.bytes);
  }
}

function pruneTimestamps(ts: number[], nowMs: number): void {
  const cutoff = nowMs - CHURN_WINDOW_MS;
  let firstValid = 0;
  while (firstValid < ts.length && ts[firstValid]! < cutoff) {
    firstValid += 1;
  }
  if (firstValid > 0) {
    ts.splice(0, firstValid);
  }
}

function recordObservedDv(state: StoreResponseCacheState, dv: number, nowMs: number): void {
  if (state.lastObservedDv === -1) {
    state.lastObservedDv = dv;
    return;
  }
  if (dv !== state.lastObservedDv) {
    state.lastObservedDv = dv;
    pruneTimestamps(state.dvChangeTimestamps, nowMs);
    state.dvChangeTimestamps.push(nowMs);
    if (state.dvChangeTimestamps.length > MAX_DV_TIMESTAMPS) {
      state.dvChangeTimestamps.splice(0, state.dvChangeTimestamps.length - MAX_DV_TIMESTAMPS);
    }
  }
}

function isHighWriteChurn(state: StoreResponseCacheState, nowMs: number): boolean {
  pruneTimestamps(state.dvChangeTimestamps, nowMs);
  return state.dvChangeTimestamps.length >= CHURN_DV_THRESHOLD;
}

/**
 * Feeds externally observed SQLite `PRAGMA data_version` transitions (e.g. from the SSE sync hub)
 * into the write-churn detector so 1–2 browser tabs benefit from `coalesceMs` during multi-worker
 * write bursts without requiring high HTTP read volume.
 */
export function observeResponseCacheDataVersion(
  store: GatewayRoStore,
  dv: number,
  nowMs = Date.now(),
): void {
  const state = getCacheState(store);
  state.lastDvPollAt = nowMs;
  recordObservedDv(state, dv, nowMs);
}

function sendNegotiatedPayload(
  req: IncomingMessage | undefined,
  res: ServerResponse,
  payload: CompressedPayload,
  minBytes: number,
): Promise<void> {
  return sendCompressedPayloadAsync(req, res, payload, {
    contentType: 'application/json; charset=utf-8',
    cacheControl: 'no-cache',
    method: req?.method?.toUpperCase(),
    minBytes,
    onCompressed: (ms) => recordResponseStage(res, 'compressMs', ms),
  });
}

export function getResponseCacheEntryCount(store: GatewayRoStore): number {
  return cacheByStore.get(store)?.entries.size ?? 0;
}

export function getResponseCacheTotalBytes(store: GatewayRoStore): number {
  return cacheByStore.get(store)?.totalBytes ?? 0;
}

// Detach in-flight reads too, so a pre-deletion read cannot repopulate this cache.
export function clearResponseCache(store: GatewayRoStore): void {
  cacheByStore.delete(store);
}

export function invalidateResponseCacheDomain(
  store: GatewayRoStore,
  domain: string,
  opts?: boolean | { preserveArtifacts?: boolean },
): void {
  const preserveArtifacts = typeof opts === 'object' && opts !== null && opts.preserveArtifacts === true;
  const state = cacheByStore.get(store);
  if (!state) return;
  const matchesDomain = (entryDomain: string | undefined): boolean =>
    entryDomain === domain || (domain === 'issues' && !preserveArtifacts && entryDomain === 'artifacts');
  bumpDomainGeneration(state, domain);
  if (domain === 'issues' && !preserveArtifacts) {
    bumpDomainGeneration(state, 'artifacts');
  }
  if (state.entries.size > 0) {
    for (const [key, entry] of state.entries) {
      if (matchesDomain(entry.domain)) {
        deleteCacheEntry(state, key);
      }
    }
  }
  if (state.inFlight.size > 0) {
    for (const [key, pending] of state.inFlight) {
      if (matchesDomain(pending.domain)) {
        state.inFlight.delete(key);
      }
    }
  }
}

export function advanceResponseCacheDomainDataVersion(
  store: GatewayRoStore,
  domain: string,
  prevDv: number,
  nextDv: number,
): void {
  if (prevDv === nextDv) return;
  const state = cacheByStore.get(store);
  if (!state) return;
  if (state.entries.size > 0) {
    for (const entry of state.entries.values()) {
      if (entry.domain === domain && entry.dv === prevDv) {
        entry.dv = nextDv;
      }
    }
  }
  if (state.lastObservedDv === prevDv) {
    state.lastObservedDv = nextDv;
  }
}

export async function sendCachedJson(
  store: GatewayRoStore,
  res: ServerResponse,
  cacheKey: string,
  compute: () => unknown | Promise<unknown>,
  opts?: CachedJsonOptions,
): Promise<void> {
  const state = getCacheState(store);
  const clock = opts?.now ?? Date.now;
  const nowMs = clock();
  const coalesceMs = opts?.coalesceMs ?? DEFAULT_COALESCE_MS;
  const maxAgeMs = opts?.maxAgeMs;
  const gzipThresholdBytes = opts?.gzipThresholdBytes ?? DEFAULT_COMPRESS_MIN_BYTES;

  const hit = state.entries.get(cacheKey);
  const freshnessToken = opts?.freshnessToken;
  const ignoreDataVersion = Boolean(opts?.ignoreDataVersion && freshnessToken !== undefined);
  const freshnessMatches = hit ? hit.freshnessToken === freshnessToken : false;

  if (ignoreDataVersion && hit && freshnessMatches) {
    const ageMs = nowMs - hit.builtAt;
    const withinMaxAge = maxAgeMs === undefined || ageMs < maxAgeMs;
    const beforeExpiresAt = hit.expiresAt === undefined || nowMs < hit.expiresAt;
    if (withinMaxAge && beforeExpiresAt) {
      touchCacheEntry(state, cacheKey, hit);
      return sendNegotiatedPayload(opts?.req, res, hit.payload, gzipThresholdBytes);
    }
  }

  // Under active write churn, serve warm entry within coalesce window without polling PRAGMA data_version per request
  if (
    !ignoreDataVersion &&
    hit &&
    freshnessMatches &&
    coalesceMs > 0 &&
    nowMs - hit.builtAt < coalesceMs &&
    (hit.expiresAt === undefined || nowMs < hit.expiresAt) &&
    isHighWriteChurn(state, nowMs)
  ) {
    touchCacheEntry(state, cacheKey, hit);
    if (nowMs - state.lastDvPollAt >= CHURN_DV_POLL_INTERVAL_MS) {
      state.lastDvPollAt = nowMs;
      recordObservedDv(state, store.getDataVersion(), nowMs);
    }
    return sendNegotiatedPayload(opts?.req, res, hit.payload, gzipThresholdBytes);
  }

  const dv = ignoreDataVersion ? state.lastObservedDv : store.getDataVersion();
  if (!ignoreDataVersion) {
    state.lastDvPollAt = nowMs;
    recordObservedDv(state, dv, nowMs);
  }

  // This poll may itself have crossed the churn threshold. Apply the same
  // version policy to completed responses and concurrent computations.
  const coalescing = coalesceMs > 0 && isHighWriteChurn(state, nowMs);
  if (!ignoreDataVersion && hit && freshnessMatches) {
    const ageMs = nowMs - hit.builtAt;
    const withinMaxAge = maxAgeMs === undefined || ageMs < maxAgeMs;
    const beforeExpiresAt = hit.expiresAt === undefined || nowMs < hit.expiresAt;
    if (hit.dv === dv && withinMaxAge && beforeExpiresAt) {
      touchCacheEntry(state, cacheKey, hit);
      return sendNegotiatedPayload(opts?.req, res, hit.payload, gzipThresholdBytes);
    }
    if (coalescing && ageMs < coalesceMs && beforeExpiresAt) {
      touchCacheEntry(state, cacheKey, hit);
      return sendNegotiatedPayload(opts?.req, res, hit.payload, gzipThresholdBytes);
    }
  }

  const inFlightKey = `${cacheKey}\0${ignoreDataVersion || coalescing ? '' : String(dv)}\0${freshnessToken ?? ''}`;
  const startDomainGen = getDomainGeneration(state, opts?.domain);
  const finishEntry = (value: unknown): ResponseCacheEntry => {
    const buf = Buffer.from(JSON.stringify(value), 'utf8');
    const rawExpiresAt = opts?.getExpiresAt?.();
    const expiresAt =
      typeof rawExpiresAt === 'number' && Number.isFinite(rawExpiresAt) && rawExpiresAt > 0
        ? Math.trunc(rawExpiresAt)
        : undefined;
    const entryBytes = buf.byteLength;
    const effectiveMaxBytes =
      typeof opts?.maxBytes === 'number' && Number.isFinite(opts.maxBytes) && opts.maxBytes > 0
        ? Math.min(Math.floor(opts.maxBytes), MAX_OVERRIDE_CACHED_RESPONSE_BYTES)
        : MAX_CACHED_RESPONSE_BYTES;
    const storedFreshnessToken =
      opts?.getPostComputeFreshnessToken ? opts.getPostComputeFreshnessToken() : freshnessToken;
    const built: ResponseCacheEntry = {
      dv,
      ...(storedFreshnessToken !== undefined ? { freshnessToken: storedFreshnessToken } : {}),
      builtAt: clock(),
      ...(expiresAt !== undefined ? { expiresAt } : {}),
      bytes: entryBytes,
      payload: createCompressedPayload(buf, { weak: true, prefix: 'r' }),
      domain: opts?.domain,
    };

    // Fence in-flight async computations across domain invalidation or full cache reset so a
    // pre-invalidation snapshot can never write back into `state.entries` over newer mutations.
    const cacheDetached = cacheByStore.get(store) !== state;
    const domainInvalidated =
      opts?.domain !== undefined && getDomainGeneration(state, opts.domain) !== startDomainGen;
    if (cacheDetached || domainInvalidated) {
      return built;
    }

    if (entryBytes <= effectiveMaxBytes) {
      deleteCacheEntry(state, cacheKey);
      while (
        state.entries.size > 0 &&
        (state.entries.size >= MAX_RESPONSE_CACHE_ENTRIES ||
          state.totalBytes + entryBytes > MAX_TOTAL_CACHED_BYTES)
      ) {
        const oldest = state.entries.keys().next().value;
        if (oldest === undefined) break;
        deleteCacheEntry(state, oldest);
      }
      state.entries.set(cacheKey, built);
      state.totalBytes += entryBytes;
    } else {
      deleteCacheEntry(state, cacheKey);
    }
    return built;
  };

  let entry: ResponseCacheEntry;
  const existingPending = state.inFlight.get(inFlightKey);
  if (existingPending && existingPending.generation === startDomainGen) {
    entry = await existingPending.promise;
  } else {
    const computed = compute();
    if (computed !== null && (typeof computed === 'object' || typeof computed === 'function') && typeof (computed as PromiseLike<unknown>).then === 'function') {
      const pending = Promise.resolve(computed).then(finishEntry);
      const inFlightEntry: InFlightCacheEntry = {
        domain: opts?.domain,
        generation: startDomainGen,
        promise: pending,
      };
      state.inFlight.set(inFlightKey, inFlightEntry);
      pending.finally(() => {
        if (state.inFlight.get(inFlightKey) === inFlightEntry) {
          state.inFlight.delete(inFlightKey);
        }
      }).catch(() => {});
      entry = await pending;
    } else {
      entry = finishEntry(computed);
    }
  }
  return sendNegotiatedPayload(opts?.req, res, entry.payload, gzipThresholdBytes);
}

const COMPRESSIBLE_MIME_PREFIXES = ['text/'];
const COMPRESSIBLE_MIME_EXACT = new Set([
  'application/json',
  'application/javascript',
  'application/x-javascript',
  'application/xml',
  'application/xhtml+xml',
  'image/svg+xml',
]);

export function isCompressibleMime(mime: string): boolean {
  const base = mime.split(';')[0]?.trim().toLowerCase() ?? '';
  if (!base) return false;
  if (COMPRESSIBLE_MIME_EXACT.has(base)) return true;
  if (COMPRESSIBLE_MIME_PREFIXES.some((p) => base.startsWith(p))) return true;
  return base.endsWith('+json') || base.endsWith('+xml');
}

export interface NegotiatedBufferOptions {
  status?: number;
  headers: Record<string, string | number>;
  method?: string;
  compressible?: boolean;
  minBytes?: number;
}

/**
 * Writes an HTTP response buffer with async `br`/`gzip` negotiation while preserving caller-provided
 * security headers (e.g. sandbox CSP, Content-Disposition, X-Content-Type-Options, Cache-Control).
 */
export async function sendNegotiatedBuffer(
  req: IncomingMessage | undefined,
  res: ServerResponse,
  buf: Buffer,
  opts: NegotiatedBufferOptions,
): Promise<void> {
  if (res.writableEnded || res.destroyed || res.headersSent) return;
  const status = opts.status ?? 200;
  const method = (opts.method ?? req?.method ?? 'GET').toUpperCase();
  const compressible = opts.compressible !== false;
  const minBytes = opts.minBytes ?? DEFAULT_COMPRESS_MIN_BYTES;

  let body = buf;
  let encoding: 'br' | 'gzip' | 'identity' = 'identity';

  if (compressible && buf.byteLength >= minBytes) {
    const negotiated = negotiateEncoding(req?.headers['accept-encoding']);
    if (negotiated === 'br' || negotiated === 'gzip') {
      const t0 = performance.now();
      const compressed = await compressBufferAsync(buf, negotiated);
      recordResponseStage(res, 'compressMs', performance.now() - t0);
      if (compressed !== null) {
        body = compressed;
        encoding = negotiated;
      }
    } else {
      recordResponseStage(res, 'compressMs', 0);
    }
  } else {
    recordResponseStage(res, 'compressMs', 0);
  }

  if (res.writableEnded || res.destroyed || res.headersSent) return;
  const outHeaders: Record<string, string | number> = {
    ...opts.headers,
    'Content-Length': body.byteLength,
    ...(compressible ? { Vary: varyByEncoding(res) } : {}),
    ...(encoding !== 'identity' ? { 'Content-Encoding': encoding } : {}),
  };
  res.writeHead(status, outHeaders);
  res.end(method === 'HEAD' ? undefined : body);
}

export async function sendNegotiatedJson(
  req: IncomingMessage | undefined,
  res: ServerResponse,
  status: number,
  body: unknown,
  opts?: { cacheControl?: string; minBytes?: number },
): Promise<void> {
  const buf = Buffer.from(JSON.stringify(body), 'utf8');
  await sendNegotiatedBuffer(req, res, buf, {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': opts?.cacheControl ?? 'no-store',
    },
    compressible: true,
    minBytes: opts?.minBytes,
  });
}

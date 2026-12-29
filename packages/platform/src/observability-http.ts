import type { ServerResponse } from 'node:http';
import { performance } from 'node:perf_hooks';
import type { KeyedLatencyTracker } from './latency-metrics.ts';

export type ResponseCompression = 'br' | 'gzip' | 'none';
export interface ClassifiedRoute { route: string; issueId?: string; skipSlowLog?: boolean; isApi: boolean }

export interface SlowRequestEntry {
  event: 'gateway.slow_request';
  route: string; path: string; method: string; status: number;
  totalMs: number; bytes: number; compressed: ResponseCompression;
  issueId?: string; stages?: Record<string, number>; phases?: Record<string, number>; ts: number;
}

export const DEFAULT_SLOW_REQUEST_MS = 200;
export const DEFAULT_SLOW_RING_CAPACITY = 64;

export function roundDurationMs(ms: number): number {
  return !Number.isFinite(ms) || ms <= 0 ? 0 : Math.round(ms * 100) / 100;
}

export function sanitizeServerTimingToken(name: string): string {
  const trimmed = name.trim();
  const base = trimmed.length > 2 && trimmed.endsWith('Ms') ? trimmed.slice(0, -2) : trimmed;
  return base.replace(/[^A-Za-z0-9!#$%&'*+\-.^_`|~]/g, '_') || 'stage';
}

export function formatServerTiming(
  totalMs: number,
  spans?: Readonly<Record<string, number>>,
): string {
  const parts: string[] = [];
  let hasTotal = false;
  if (spans && typeof spans === 'object') {
    for (const [key, value] of Object.entries(spans)) {
      if (typeof value !== 'number' || !Number.isFinite(value)) continue;
      const token = sanitizeServerTimingToken(key);
      if (token === 'total') hasTotal = true;
      parts.push(`${token};dur=${roundDurationMs(value).toFixed(2)}`);
    }
  }
  if (!hasTotal) parts.push(`total;dur=${roundDurationMs(totalMs).toFixed(2)}`);
  return parts.join(', ');
}

export class RequestTimingCollector {
  readonly startedAtMs: number;
  private readonly backing: Record<string, number>;

  constructor(backing?: Record<string, number>, nowMs: number = performance.now()) {
    this.startedAtMs = nowMs;
    this.backing = backing ?? {};
  }

  record(stage: string, durMs: number): number {
    const rounded = roundDurationMs(durMs);
    this.backing[stage] = rounded;
    return rounded;
  }

  rawElapsedMs(): number { return Math.max(0, performance.now() - this.startedAtMs); }
  elapsedMs(): number { return roundDurationMs(this.rawElapsedMs()); }

  snapshot(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(this.backing)) {
      if (typeof v === 'number' && Number.isFinite(v)) out[k] = roundDurationMs(v);
    }
    return out;
  }

  formatHeader(totalMs?: number): string {
    return formatServerTiming(totalMs ?? this.elapsedMs(), this.snapshot());
  }
}

export class SlowRequestRingBuffer {
  readonly capacity: number;
  private readonly items: SlowRequestEntry[] = [];

  constructor(capacity: number = DEFAULT_SLOW_RING_CAPACITY) {
    this.capacity = Math.max(1, Math.floor(capacity));
  }

  push(entry: SlowRequestEntry): void {
    this.items.push(entry);
    if (this.items.length > this.capacity) this.items.shift();
  }

  list(): SlowRequestEntry[] { return [...this.items].reverse(); }
}

const slowBuffersByStore = new WeakMap<object, SlowRequestRingBuffer>();

export function getSlowRequestBuffer(storeKey: object): SlowRequestRingBuffer {
  let buf = slowBuffersByStore.get(storeKey);
  if (!buf) {
    buf = new SlowRequestRingBuffer(DEFAULT_SLOW_RING_CAPACITY);
    slowBuffersByStore.set(storeKey, buf);
  }
  return buf;
}

export function getRecentSlowRequests(storeKey: object): SlowRequestEntry[] {
  return slowBuffersByStore.get(storeKey)?.list() ?? [];
}

export interface RecentGatewayErrorEntry {
  readonly ts: number;
  readonly event: string;
  readonly error: string;
}

const DEFAULT_RECENT_ERROR_CAPACITY = 16;
const recentErrorBuffersByStore = new WeakMap<object, RecentGatewayErrorEntry[]>();

export function recordRecentGatewayError(
  storeKey: object,
  entry: { ts?: number; event: string; error: string },
): void {
  let buf = recentErrorBuffersByStore.get(storeKey);
  if (!buf) {
    buf = [];
    recentErrorBuffersByStore.set(storeKey, buf);
  }
  buf.push({
    ts: typeof entry.ts === 'number' && Number.isFinite(entry.ts) ? entry.ts : Date.now(),
    event: entry.event,
    error: entry.error.slice(0, 240),
  });
  if (buf.length > DEFAULT_RECENT_ERROR_CAPACITY) buf.shift();
}

export function getRecentGatewayErrors(storeKey: object): RecentGatewayErrorEntry[] {
  const buf = recentErrorBuffersByStore.get(storeKey);
  return buf ? [...buf].reverse() : [];
}

export function resolveSlowThresholdMs(overrideMs?: number, env: NodeJS.ProcessEnv = process.env): number {
  if (typeof overrideMs === 'number' && Number.isFinite(overrideMs)) return overrideMs;
  const raw = env.LEAF_GATEWAY_SLOW_REQ_MS?.trim();
  if (raw) {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  return DEFAULT_SLOW_REQUEST_MS;
}

export function classifyGatewayRoute(pathname: string): ClassifiedRoute {
  const isApi = pathname.startsWith('/api/') || pathname === '/healthz';
  if (pathname === '/api/events' || pathname === '/api/sync/stream' || pathname === '/api/stream') {
    return { route: pathname, skipSlowLog: true, isApi };
  }
  // Static routes that would otherwise collide with `:id` patterns below
  if (pathname === '/api/issues/owner-rail') return { route: '/api/issues/owner-rail', isApi };
  if (pathname === '/api/nodes/pair/start') return { route: '/api/nodes/pair/start', isApi };
  if (pathname === '/api/nodes/pair/exchange') return { route: '/api/nodes/pair/exchange', isApi };
  if (pathname === '/api/traces/overview') return { route: pathname, isApi };
  if (pathname === '/api/traces/annotations') return { route: pathname, isApi };
  if (pathname === '/api/traces/export') return { route: pathname, isApi };
  if (/^\/api\/traces\/(actors|turns|annotations)\/[^/]+$/.test(pathname)) {
    return { route: pathname.replace(/^\/api\/traces\/(actors|turns|annotations)\/[^/]+$/, '/api/traces/$1/:id'), isApi };
  }

  // Issues & sub-resources
  const issueMatch = /^\/api\/issues\/([^/]+)(?:\/(say|close|reopen|read|unread|diff))?$/.exec(pathname);
  if (issueMatch) {
    let issueId = issueMatch[1]!;
    try { issueId = decodeURIComponent(issueId); } catch { /* keep raw */ }
    return { route: issueMatch[2] ? `/api/issues/:id/${issueMatch[2]}` : '/api/issues/:id', issueId, isApi };
  }

  // Agents & actors (anchored to keep sub-actions distinct from `:id`)
  const agentSubMatch = /^\/api\/agents\/[^/]+\/(interrupt|stop|rounds)$/.exec(pathname);
  if (agentSubMatch) return { route: `/api/agents/:id/${agentSubMatch[1]!}`, isApi };
  if (/^\/api\/agents\/[^/]+$/.test(pathname)) return { route: '/api/agents/:id', isApi };
  if (/^\/api\/actors\/[^/]+\/([a-z-]+)$/.test(pathname)) {
    return { route: pathname.replace(/^\/api\/actors\/[^/]+\//, '/api/actors/:id/'), isApi };
  }
  if (/^\/api\/actors\/.+/.test(pathname)) return { route: '/api/actors/:id', isApi };

  // Execution nodes & CAS blobs
  if (pathname.startsWith('/api/node/cas/')) return { route: '/api/node/cas/:sha256', isApi };
  if (/^\/api\/nodes\/[^/]+\/revoke$/.test(pathname)) return { route: '/api/nodes/:id/revoke', isApi };

  // Runtime pools & reauth jobs
  const reauthSubMatch = /^\/api\/runtime-pools\/reauth\/[^/]+\/(cancel|input)$/.exec(pathname);
  if (reauthSubMatch) return { route: `/api/runtime-pools/reauth/:jobId/${reauthSubMatch[1]!}`, isApi };
  if (/^\/api\/runtime-pools\/reauth\/[^/]+$/.test(pathname)) return { route: '/api/runtime-pools/reauth/:jobId', isApi };
  const poolActionMatch = /^\/api\/runtime-pools\/[^/]+\/[^/]+\/(clear-auth|reauth)$/.exec(pathname);
  if (poolActionMatch) return { route: `/api/runtime-pools/:nodeId/:slotId/${poolActionMatch[1]!}`, isApi };
  if (pathname.startsWith('/api/runtime-pools/')) return { route: '/api/runtime-pools/_invalid', isApi };

  // Onboarding CLI actions & provider keys
  const cliActionSubMatch = /^\/api\/onboarding\/cli-action\/[^/]+\/(cancel|input)$/.exec(pathname);
  if (cliActionSubMatch) return { route: `/api/onboarding/cli-action/:jobId/${cliActionSubMatch[1]!}`, isApi };
  if (/^\/api\/onboarding\/cli-action\/[^/]+$/.test(pathname)) return { route: '/api/onboarding/cli-action/:jobId', isApi };
  if (/^\/api\/settings\/provider-keys\/[^/]+$/.test(pathname)) return { route: '/api/settings/provider-keys/:provider', isApi };
  if (/^\/api\/settings\/channels\/[^/]+$/.test(pathname)) return { route: '/api/settings/channels/:channel', isApi };

  // Deliverables (anchored so page/raw/state/reply sub-routes never collapse into `:actor/:id`)
  const delivPageSubMatch = /^\/api\/deliverables\/[^/]+\/[^/]+\/page\/(reply|state)$/.exec(pathname);
  if (delivPageSubMatch) return { route: `/api/deliverables/:actor/:id/page/${delivPageSubMatch[1]!}`, isApi };
  if (/^\/api\/deliverables\/[^/]+\/[^/]+\/page\/.+/.test(pathname)) {
    return { route: '/api/deliverables/:actor/:id/page/:asset', isApi };
  }
  const delivSubMatch = /^\/api\/deliverables\/[^/]+\/[^/]+\/(page|raw)$/.exec(pathname);
  if (delivSubMatch) return { route: `/api/deliverables/:actor/:id/${delivSubMatch[1]!}`, isApi };
  if (/^\/api\/deliverables\/[^/]+\/[^/]+$/.test(pathname)) return { route: '/api/deliverables/:actor/:id', isApi };
  if (/^\/api\/deliverables\/[^/]+$/.test(pathname)) return { route: '/api/deliverables/:id', isApi };

  // Records, notes, timers, uploads, attachments & webhooks
  if (/^\/api\/record\/[^/]+$/.test(pathname)) return { route: '/api/record/:name', isApi };
  if (/^\/api\/notes\/.+/.test(pathname)) return { route: '/api/notes/:id', isApi };
  if (/^\/api\/timers\/[^/]+\/cancel$/.test(pathname)) return { route: '/api/timers/:id/cancel', isApi };
  if (/^\/api\/attachments\/[^/]+$/.test(pathname)) return { route: '/api/attachments/:id', isApi };
  if (/^\/api\/files\/[^/]+$/.test(pathname)) return { route: '/api/files/:id', isApi };
  if (/^\/api\/images\/[^/]+$/.test(pathname)) return { route: '/api/images/:blob', isApi };
  if (/^\/api\/webhooks\/[^/]+$/.test(pathname)) return { route: '/api/webhooks/:channel', isApi };
  return { route: pathname, isApi };
}

export function sanitizeSlowRequestPath(
  pathname: string,
  routeInfo: ClassifiedRoute,
  routeOverride?: string,
): string {
  if (routeOverride === '_unknown') return '_unknown';
  const stripped = pathname.split(/[?#]/, 1)[0]?.replace(/[\r\n\t\0-\x1f]/g, '') ?? '';
  if (routeInfo.route !== stripped) return routeInfo.route;
  if (!stripped) return routeOverride ?? '/';
  return stripped
    .split('/')
    .map((seg, idx) => {
      if (idx < 2 || !seg) return seg;
      if (/%2f|%5c/i.test(seg)) return ':path';
      if (/^(?:sk|rk|tok|ghp|xox[baprs]|eyJ)[A-Za-z0-9_.-]{6,}$/i.test(seg)) return ':redacted';
      if (seg.length >= 24 && /[0-9]/.test(seg)) return ':id';
      return seg;
    })
    .join('/')
    .slice(0, 120);
}

function lookupHeader(headersArg: unknown, targetLower: string): string | number | readonly string[] | undefined {
  if (!headersArg) return undefined;
  if (Array.isArray(headersArg)) {
    for (let i = 0; i + 1 < headersArg.length; i += 2) {
      if (String(headersArg[i]).toLowerCase() === targetLower) return String(headersArg[i + 1]);
    }
    return undefined;
  }
  if (typeof headersArg === 'object') {
    for (const [k, v] of Object.entries(headersArg as Record<string, unknown>)) {
      if (k.toLowerCase() === targetLower && v !== undefined) return v as string | number | readonly string[];
    }
  }
  return undefined;
}

export function resolveResponseCompression(contentEncoding: string | number | readonly string[] | undefined): ResponseCompression {
  if (contentEncoding === undefined) return 'none';
  const lower = (Array.isArray(contentEncoding) ? contentEncoding.join(',') : String(contentEncoding)).toLowerCase();
  if (/\bbr\b/.test(lower)) return 'br';
  if (/\bgzip\b/.test(lower)) return 'gzip';
  return 'none';
}

function measureChunkBytes(chunk: unknown, encoding?: unknown): number {
  if (chunk === null || chunk === undefined) return 0;
  if (Buffer.isBuffer(chunk) || chunk instanceof Uint8Array) return chunk.byteLength;
  if (typeof chunk === 'string') return Buffer.byteLength(chunk, typeof encoding === 'string' ? (encoding as BufferEncoding) : 'utf8');
  return 0;
}

interface ResponseObsState {
  collector: RequestTimingCollector;
  bytesWritten: number;
  headerContentLength: number;
  compressed: ResponseCompression;
  headersPrepared: boolean;
  rawCompressMs: number;
  hasCompressStage: boolean;
  onBeforeWriteHead?: () => void;
}

const obsStateByRes = new WeakMap<ServerResponse, ResponseObsState>();

export function recordResponseStage(res: ServerResponse, stage: string, durMs: number): void {
  const state = obsStateByRes.get(res);
  if (!state) return;
  if (stage === 'compress' || stage === 'compressMs') {
    state.rawCompressMs = Number.isFinite(durMs) && durMs > 0 ? durMs : 0;
    state.hasCompressStage = true;
    state.collector.record('compressMs', state.rawCompressMs);
    return;
  }
  state.collector.record(stage, durMs);
}

export interface GatewayRequestObserver {
  readonly collector: RequestTimingCollector;
  readonly routeInfo: ClassifiedRoute;
  finalize(opts: {
    storeKey: object;
    thresholdMs?: number;
    slowLog?: (entry: Record<string, unknown>) => void;
    latencyTracker?: KeyedLatencyTracker;
    routeOverride?: string;
  }): SlowRequestEntry | null;
}

export function beginGatewayRequestObservability(
  res: ServerResponse,
  pathname: string,
  method: string,
  timings: Record<string, number>,
): GatewayRequestObserver {
  const routeInfo = classifyGatewayRoute(pathname);
  const collector = new RequestTimingCollector(timings);
  const state: ResponseObsState = {
    collector,
    bytesWritten: 0,
    headerContentLength: 0,
    compressed: 'none',
    headersPrepared: false,
    rawCompressMs: 0,
    hasCompressStage: false,
  };
  obsStateByRes.set(res, state);

  const prepareHeaders = (headersArg?: unknown) => {
    if (state.headersPrepared) return;
    state.headersPrepared = true;
    try { state.onBeforeWriteHead?.(); } catch { /* ignore */ }
    state.compressed = resolveResponseCompression(lookupHeader(headersArg, 'content-encoding') ?? res.getHeader('content-encoding'));
    const lenVal = lookupHeader(headersArg, 'content-length') ?? res.getHeader('content-length');
    const parsedLen = lenVal !== undefined ? Number(lenVal) : Number.NaN;
    if (Number.isFinite(parsedLen) && parsedLen >= 0) state.headerContentLength = Math.floor(parsedLen);
    if (
      routeInfo.isApi &&
      !routeInfo.skipSlowLog &&
      !res.headersSent &&
      lookupHeader(headersArg, 'server-timing') === undefined &&
      res.getHeader('server-timing') === undefined
    ) {
      res.setHeader('Server-Timing', collector.formatHeader());
    }
  };

  const origWriteHead = res.writeHead.bind(res);
  res.writeHead = ((statusCode: number, arg2?: unknown, arg3?: unknown) => {
    prepareHeaders(typeof arg2 === 'string' ? arg3 : arg2);
    return origWriteHead(statusCode, arg2 as never, arg3 as never);
  }) as ServerResponse['writeHead'];

  const origWrite = res.write.bind(res);
  res.write = ((chunk: unknown, arg2?: unknown, arg3?: unknown) => {
    if (!state.headersPrepared) prepareHeaders(undefined);
    state.bytesWritten += measureChunkBytes(chunk, arg2);
    return origWrite(chunk as never, arg2 as never, arg3 as never);
  }) as ServerResponse['write'];

  const origEnd = res.end.bind(res);
  res.end = ((chunk?: unknown, arg2?: unknown, arg3?: unknown) => {
    if (!state.headersPrepared) prepareHeaders(undefined);
    if (typeof chunk !== 'function') state.bytesWritten += measureChunkBytes(chunk, arg2);
    return origEnd(chunk as never, arg2 as never, arg3 as never);
  }) as ServerResponse['end'];

  return {
    collector,
    routeInfo,
    finalize(opts) {
      if (routeInfo.skipSlowLog) return null;
      const rawElapsed = collector.rawElapsedMs();
      const effectiveRoute = opts.routeOverride ?? routeInfo.route;
      if (opts.latencyTracker && pathname.startsWith('/api/')) {
        opts.latencyTracker.record(effectiveRoute, rawElapsed);
      }
      if (rawElapsed < resolveSlowThresholdMs(opts.thresholdMs)) return null;
      const status = res.statusCode || 200;
      const bytes =
        method === 'HEAD'
          ? 0
          : state.bytesWritten > 0
            ? state.bytesWritten
            : status !== 304 && status !== 204 && state.headerContentLength > 0
              ? state.headerContentLength
              : 0;
      const stages = collector.snapshot();
      const entry: SlowRequestEntry = {
        event: 'gateway.slow_request',
        route: effectiveRoute,
        path: sanitizeSlowRequestPath(pathname, routeInfo, opts.routeOverride),
        method,
        status,
        totalMs: roundDurationMs(rawElapsed),
        bytes,
        compressed: state.compressed,
        ...(routeInfo.issueId ? { issueId: routeInfo.issueId } : {}),
        ...(Object.keys(stages).length > 0 ? { stages, phases: { ...stages } } : {}),
        ts: Date.now(),
      };
      getSlowRequestBuffer(opts.storeKey).push(entry);
      if (opts.slowLog) opts.slowLog(entry as unknown as Record<string, unknown>);
      else process.stderr.write(`${JSON.stringify(entry)}\n`);
      return entry;
    },
  };
}

export function runTimedCachedSend<T>(
  timings: Record<string, number> | undefined,
  res: ServerResponse,
  compute: () => T,
  invokeSend: (wrappedCompute: () => T) => void,
): void;
export function runTimedCachedSend<T>(
  timings: Record<string, number> | undefined,
  res: ServerResponse,
  compute: () => T,
  invokeSend: (wrappedCompute: () => T) => Promise<void>,
): Promise<void>;
export function runTimedCachedSend<T>(
  timings: Record<string, number> | undefined,
  res: ServerResponse,
  compute: () => T,
  invokeSend: (wrappedCompute: () => T) => void | Promise<void>,
): void | Promise<void> {
  const tStart = performance.now();
  let computeStart = -1;
  let computeEnd = -1;
  let finalized = false;
  const obsState = obsStateByRes.get(res);
  if (obsState) {
    obsState.rawCompressMs = 0;
    obsState.hasCompressStage = false;
  }

  const record = (key: string, durMs: number) => {
    const rounded = roundDurationMs(durMs);
    if (timings) timings[key] = rounded;
    if (obsState) obsState.collector.record(key, rounded);
  };

  const finalizePreHeaders = () => {
    if (finalized) return;
    finalized = true;
    const now = performance.now();
    const compressRawMs = obsState?.hasCompressStage ? obsState.rawCompressMs : 0;
    if (timings) delete timings.compressMs;
    if (computeStart >= 0 && computeEnd >= 0) {
      record('cacheMs', computeStart - tStart);
      record('queryMs', computeEnd - computeStart);
      record('serializeMs', Math.max(0, now - computeEnd - compressRawMs));
    } else {
      record('cacheMs', Math.max(0, now - tStart - compressRawMs));
      record('queryMs', 0);
      record('serializeMs', 0);
    }
    record('compressMs', compressRawMs);
  };

  const cleanup = () => {
    if (obsState && obsState.onBeforeWriteHead === finalizePreHeaders) obsState.onBeforeWriteHead = undefined;
    if (!finalized) finalizePreHeaders();
  };

  if (obsState) obsState.onBeforeWriteHead = finalizePreHeaders;
  let result: void | Promise<void>;
  try {
    result = invokeSend(() => {
      computeStart = performance.now();
      try { return compute(); } finally { computeEnd = performance.now(); }
    });
  } catch (err) {
    cleanup();
    throw err;
  }
  if (result && typeof (result as Promise<void>).then === 'function') {
    return (result as Promise<void>).finally(cleanup);
  }
  cleanup();
}

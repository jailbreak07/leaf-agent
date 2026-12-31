import fs from 'node:fs';
import path from 'node:path';
import { ConnectionMetrics, classifyGatewayRoute, KeyedLatencyTracker, LatencyHistogram, type KeyedLatencyEntry, type LatencyHistogramSnapshot } from '../../../platform/src/index.ts';
import { resolveClientIp, sendError } from '../auth.ts';
import { resolveDbDir } from '../config.ts';
import { admitAuth, assertOriginCsrfHeaders, readRawBody, type RouteRequest } from './context.ts';

export const MAX_RUM_PAYLOAD_BYTES = 4096, MAX_RUM_ROUTE_KEYS = 32, MAX_RUM_ERROR_KEYS = 32, RUM_RATE_WINDOW_MS = 60_000, RUM_RATE_LIMIT_MAX = 60;
export const SLOW_UX_THRESHOLD_MS = 300, MAX_SLOW_UX_ENTRIES = 64;
const MAX_BATCH = 64, MAX_RATE_KEYS = 256, MAX_DUR = 600_000, MAX_CNT = 10_000;
const UX_OPS = new Set(['artifact.open', 'issue.switch', 'bootstrap']);
const UX_KINDS = new Set(['html', 'md', 'txt', 'csv', 'code', 'diff', 'image', 'video', 'pdf', 'record', 'binary', 'directory', 'cold', 'resync', 'other']);
const UX_SIZE_TIERS = new Set(['xs', 's', 'm', 'l', 'xl']);
export interface RumSlowUxEntry {
  op: 'artifact.open' | 'issue.switch' | 'bootstrap';
  ms: number;
  kind?: string;
  size?: string;
  ts: number;
}
export interface ConsoleRumUxSnapshot {
  slowThresholdMs: number;
  artifactOpenMs: LatencyHistogramSnapshot;
  issueSwitchMs: LatencyHistogramSnapshot;
  bootstrapMs: LatencyHistogramSnapshot;
  artifactByKind: KeyedLatencyEntry[];
  artifactBySize: KeyedLatencyEntry[];
  recentSlow: RumSlowUxEntry[];
}
export interface ConsoleRumRouteStats {
  route: string; count: number; clientP50Ms: number; clientP95Ms: number; clientMaxMs: number;
  serverTotalP50Ms: number; serverTotalP95Ms: number; networkOverheadP50Ms: number; networkOverheadP95Ms: number;
}
export interface ConsoleRumSnapshot {
  batchesReceived: number; lastReceivedAt: number | null;
  coldBoot: { ttfbMs: LatencyHistogramSnapshot; domInteractiveMs: LatencyHistogramSnapshot; loadMs: LatencyHistogramSnapshot };
  lcpMs: LatencyHistogramSnapshot; inpMs: LatencyHistogramSnapshot;
  longTasks: { count: number; maxDurationMs: number; totalDurationMs: number };
  apiByRoute: { totalRoutes: number; overflowCount: number; routes: ConsoleRumRouteStats[] };
  ux: ConsoleRumUxSnapshot;
  sseDisconnects: { count: number; reconnectMs: LatencyHistogramSnapshot };
  clientErrors: { total: number; uniqueFingerprints: number; overflowCount: number; top: Array<{ fingerprint: string; count: number }> };
}
type ClientIncident = { at: number; cause: string; server: ReturnType<ConnectionMetrics['correlate']> };
interface ClientExperience {
  visibleBanners: number; uiErrors: number; slowBootstrap: number; slowSync: number;
  lastErrorAt: number | null;
  lastSlow: { at: number; route: string; clientMs: number; serverMs: number | null } | null;
  lastDisconnect: ClientIncident | null;
  lastBanner: ClientIncident | null;
  lastBannerAt: number | null;
}
interface RumState {
  connections: ConnectionMetrics;
  experience: ClientExperience;
  batches: number; lastAt: number | null; ttfb: LatencyHistogram; domInteractive: LatencyHistogram; load: LatencyHistogram; lcp: LatencyHistogram; inp: LatencyHistogram;
  ltCount: number; ltMaxMs: number; ltTotalMs: number; apiKeys: Set<string>; apiClient: KeyedLatencyTracker; apiServer: KeyedLatencyTracker; apiOverhead: KeyedLatencyTracker;
  uxArtifactOpen: LatencyHistogram; uxIssueSwitch: LatencyHistogram; uxBootstrap: LatencyHistogram;
  uxArtifactByKind: KeyedLatencyTracker; uxArtifactBySize: KeyedLatencyTracker; uxSlow: RumSlowUxEntry[];
  sseDisc: number; sseReconn: LatencyHistogram; errTotal: number; errOverflow: number; errMap: Map<string, number>; rates: Map<string, { count: number; resetAt: number }>;
  dataDir?: string; hydrated: boolean; persistTimer?: ReturnType<typeof setTimeout>;
}
const stateByStore = new WeakMap<object, RumState>();
const RUM_RING_FILE = 'rum-ring.json';
const MAX_RING_BYTES = 1024 * 1024;

function serializeRumRing(s: RumState, includeSamples: boolean): string {
  const dumpHist = (h: LatencyHistogram) => (includeSamples ? h.exportState() : h.snapshot());
  const dumpKeyed = (k: KeyedLatencyTracker, topN: number) => (includeSamples ? k.exportState(topN) : k.snapshot(topN));
  return JSON.stringify({
    version: includeSamples ? 2 : 1,
    batches: s.batches,
    lastAt: s.lastAt,
    ttfb: dumpHist(s.ttfb),
    domInteractive: dumpHist(s.domInteractive),
    load: dumpHist(s.load),
    lcp: dumpHist(s.lcp),
    inp: dumpHist(s.inp),
    longTasks: { count: s.ltCount, maxMs: s.ltMaxMs, totalMs: s.ltTotalMs },
    sseDisc: s.sseDisc,
    sseReconn: dumpHist(s.sseReconn),
    errTotal: s.errTotal,
    errOverflow: s.errOverflow,
    errors: [...s.errMap.entries()].slice(0, MAX_RUM_ERROR_KEYS),
    api: {
      client: dumpKeyed(s.apiClient, MAX_RUM_ROUTE_KEYS + 1),
      server: dumpKeyed(s.apiServer, MAX_RUM_ROUTE_KEYS + 1),
      overhead: dumpKeyed(s.apiOverhead, MAX_RUM_ROUTE_KEYS + 1),
    },
    ux: {
      artifactOpenMs: dumpHist(s.uxArtifactOpen),
      issueSwitchMs: dumpHist(s.uxIssueSwitch),
      bootstrapMs: dumpHist(s.uxBootstrap),
      artifactByKind: dumpKeyed(s.uxArtifactByKind, 16),
      artifactBySize: dumpKeyed(s.uxArtifactBySize, 8),
    },
  });
}

function restoreHistogram(target: LatencyHistogram, raw: unknown): void {
  if (raw && typeof raw === 'object') {
    try { target.restore(raw as LatencyHistogramSnapshot); } catch { /* ignore corrupt ring */ }
  }
}

function hydrateRumState(s: RumState): void {
  if (s.hydrated || !s.dataDir) return;
  s.hydrated = true;
  try {
    const file = path.join(s.dataDir, 'logs', RUM_RING_FILE);
    const raw = fs.readFileSync(file, 'utf8');
    if (Buffer.byteLength(raw, 'utf8') > MAX_RING_BYTES) return;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    s.batches = typeof parsed.batches === 'number' ? Math.max(0, Math.floor(parsed.batches)) : 0;
    s.lastAt = typeof parsed.lastAt === 'number' ? parsed.lastAt : null;
    restoreHistogram(s.ttfb, parsed.ttfb); restoreHistogram(s.domInteractive, parsed.domInteractive); restoreHistogram(s.load, parsed.load);
    restoreHistogram(s.lcp, parsed.lcp); restoreHistogram(s.inp, parsed.inp); restoreHistogram(s.sseReconn, parsed.sseReconn);
    const lt = parsed.longTasks as Record<string, unknown> | undefined;
    if (lt) { s.ltCount = cCnt(Number(lt.count)); s.ltMaxMs = cDur(Number(lt.maxMs)); s.ltTotalMs = cDur(Number(lt.totalMs)); }
    s.sseDisc = cCnt(Number(parsed.sseDisc)); s.errTotal = cCnt(Number(parsed.errTotal)); s.errOverflow = cCnt(Number(parsed.errOverflow));
    const errors = Array.isArray(parsed.errors) ? parsed.errors : [];
    for (const item of errors) if (Array.isArray(item) && typeof item[0] === 'string' && isNum(item[1])) s.errMap.set(item[0], cCnt(item[1]));
    const api = parsed.api as Record<string, unknown> | undefined;
    if (api) {
      if (api.client) s.apiClient.restore(api.client as never);
      if (api.server) s.apiServer.restore(api.server as never);
      if (api.overhead) s.apiOverhead.restore(api.overhead as never);
    }
    const ux = parsed.ux as Record<string, unknown> | undefined;
    if (ux) {
      restoreHistogram(s.uxArtifactOpen, ux.artifactOpenMs);
      restoreHistogram(s.uxIssueSwitch, ux.issueSwitchMs);
      restoreHistogram(s.uxBootstrap, ux.bootstrapMs);
      if (ux.artifactByKind) s.uxArtifactByKind.restore(ux.artifactByKind as never);
      if (ux.artifactBySize) s.uxArtifactBySize.restore(ux.artifactBySize as never);
    }
  } catch { /* missing or corrupt ring is equivalent to an empty one */ }
}

function persistRumState(s: RumState): void {
  if (!s.dataDir) return;
  if (s.persistTimer) clearTimeout(s.persistTimer);
  s.persistTimer = setTimeout(() => {
    s.persistTimer = undefined;
    try {
      const logs = path.join(s.dataDir!, 'logs');
      fs.mkdirSync(logs, { recursive: true, mode: 0o700 });
      let payload = serializeRumRing(s, true);
      if (Buffer.byteLength(payload, 'utf8') > MAX_RING_BYTES) {
        payload = serializeRumRing(s, false);
        if (Buffer.byteLength(payload, 'utf8') > MAX_RING_BYTES) return;
      }
      const tmp = `${path.join(logs, RUM_RING_FILE)}.tmp-${process.pid}`;
      fs.writeFileSync(tmp, payload, { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, path.join(logs, RUM_RING_FILE));
    } catch { /* diagnostics persistence is best effort */ }
  }, 100);
  s.persistTimer.unref?.();
}

function getState(storeKey: object): RumState {
  let s = stateByStore.get(storeKey);
  if (!s) {
    s = {
      connections: new ConnectionMetrics(),
      experience: {
        visibleBanners: 0, uiErrors: 0, slowBootstrap: 0, slowSync: 0,
        lastErrorAt: null, lastSlow: null, lastDisconnect: null, lastBanner: null, lastBannerAt: null,
      },
      batches: 0, lastAt: null, ttfb: new LatencyHistogram(), domInteractive: new LatencyHistogram(), load: new LatencyHistogram(), lcp: new LatencyHistogram(), inp: new LatencyHistogram(), ltCount: 0, ltMaxMs: 0, ltTotalMs: 0, apiKeys: new Set(), apiClient: new KeyedLatencyTracker({ maxKeys: MAX_RUM_ROUTE_KEYS }), apiServer: new KeyedLatencyTracker({ maxKeys: MAX_RUM_ROUTE_KEYS }), apiOverhead: new KeyedLatencyTracker({ maxKeys: MAX_RUM_ROUTE_KEYS }), uxArtifactOpen: new LatencyHistogram(), uxIssueSwitch: new LatencyHistogram(), uxBootstrap: new LatencyHistogram(), uxArtifactByKind: new KeyedLatencyTracker({ maxKeys: 16 }), uxArtifactBySize: new KeyedLatencyTracker({ maxKeys: 8 }), uxSlow: [], sseDisc: 0, sseReconn: new LatencyHistogram(), errTotal: 0, errOverflow: 0, errMap: new Map(), rates: new Map(), hydrated: false };
    stateByStore.set(storeKey, s);
  }
  return s;
}

export function sseMetrics(store: object): ConnectionMetrics { return getState(store).connections; }

export function clientExperience(store: object, gatewayBootAt: number) {
  const { experience } = getState(store);
  return { gatewayBootAt, uptimeMs: Math.max(0, Date.now() - gatewayBootAt), ...experience };
}

export function normalizeRumRoute(raw: string): string {
  let p = raw.trim().replace(/[\r\n\t\0-\x1f]/g, '');
  if (/^https?:\/\//i.test(p)) { try { p = new URL(p).pathname; } catch { return '_other'; } }
  const qIdx = p.search(/[?#]/);
  if (qIdx >= 0) p = p.slice(0, qIdx);
  p = p.replace(/\/{2,}/g, '/').replace(/\/+$/, '') || '/';
  if (!p.startsWith('/api/')) return '_other';
  const out = classifyGatewayRoute(p).route.split('/').map((seg, idx) =>
    idx < 2 || !seg || seg.startsWith(':') ? seg : (/^(?:I\d+|del-[^/]+|\d+|[0-9a-f]{8}-[0-9a-f-]{27}|(?:sk|tok|ghp|eyJ)[A-Za-z0-9_.-]+)$/i.test(seg) || (seg.length >= 16 && /[0-9]/.test(seg))) ? ':id' : seg,
  ).join('/');
  return (out || '_other').slice(0, 80);
}

export function sanitizeRumFingerprint(raw: string): string {
  return raw.replace(/[\r\n\t\0-\x1f]+/g, ' ').replace(/Bearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/\b(token|key|secret|passphrase|password|cookie|session|auth)[=:]\s*\S+/gi, '$1=[redacted]')
    .replace(/\b(?:sk-[A-Za-z0-9_-]{8,}|eyJ[A-Za-z0-9_.-]{10,})\b/g, '[redacted]')
    .replace(/\?[^\s)]+/g, '')
    .replace(/@(?:I\d+|del-[A-Za-z0-9-]+-[0-9a-f]+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?![A-Za-z0-9_-])/gi, '@:id')
    .replace(/\s+/g, ' ').trim().slice(0, 80) || 'unknown_error';
}

const isObj = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const cDur = (v: number): number => Math.min(MAX_DUR, Math.max(0, v));
const cCnt = (v: number): number => Math.min(MAX_CNT, Math.max(0, Math.floor(v)));

function validateAndApply(s: RumState, b: Record<string, unknown>): string | null {
  const ops: Array<() => void> = [];
  const exp = s.experience;
  const now = Date.now();
  if (b.coldBoot !== undefined) {
    if (!isObj(b.coldBoot)) return 'invalid coldBoot';
    for (const [k, h] of [['ttfbMs', s.ttfb], ['domInteractiveMs', s.domInteractive], ['loadMs', s.load]] as const) {
      if (b.coldBoot[k] === undefined) continue;
      if (!isNum(b.coldBoot[k])) return `invalid coldBoot.${k}`;
      const v = cDur(b.coldBoot[k]); ops.push(() => h.record(v));
    }
  }
  for (const [k, h] of [['lcpMs', s.lcp], ['inpMs', s.inp]] as const) {
    if (b[k] === undefined) continue;
    if (!isNum(b[k])) return `invalid ${k}`;
    const v = cDur(b[k]); ops.push(() => h.record(v));
  }
  if (b.longTasks !== undefined) {
    if (!isObj(b.longTasks) || !isNum(b.longTasks.count) || !isNum(b.longTasks.maxDurationMs) || (b.longTasks.totalDurationMs !== undefined && !isNum(b.longTasks.totalDurationMs))) return 'invalid longTasks';
    const c = cCnt(b.longTasks.count), m = cDur(b.longTasks.maxDurationMs), t = isNum(b.longTasks.totalDurationMs) ? cDur(b.longTasks.totalDurationMs) : 0;
    if (c > 0) ops.push(() => { s.ltCount += c; if (m > s.ltMaxMs) s.ltMaxMs = m; s.ltTotalMs = Math.round((s.ltTotalMs + t) * 100) / 100; });
  }
  if (b.api !== undefined) {
    if (!Array.isArray(b.api)) return 'invalid api';
    for (const it of b.api.slice(0, MAX_BATCH)) {
      if (!isObj(it) || typeof it.route !== 'string' || !isNum(it.clientMs) || (it.serverTotalMs !== undefined && !isNum(it.serverTotalMs))) return 'invalid api entry';
      const rt = normalizeRumRoute(it.route), cm = cDur(it.clientMs), sm = it.serverTotalMs !== undefined ? cDur(it.serverTotalMs) : undefined;
      ops.push(() => {
        if (cm > 2000 && (rt === '/api/bootstrap' || rt === '/api/sync')) {
          if (rt === '/api/bootstrap') exp.slowBootstrap++; else exp.slowSync++;
          exp.lastSlow = { at: now, route: rt, clientMs: cm, serverMs: sm ?? null };
        }
        let k = rt;
        if (k !== '_other' && !s.apiKeys.has(k)) { if (s.apiKeys.size < MAX_RUM_ROUTE_KEYS) s.apiKeys.add(k); else k = '_other'; }
        s.apiClient.record(k, cm); if (sm !== undefined) { s.apiServer.record(k, sm); s.apiOverhead.record(k, Math.max(0, cm - sm)); }
      });
    }
  }
  if (b.ux !== undefined) {
    if (!Array.isArray(b.ux)) return 'invalid ux';
    for (const item of b.ux.slice(0, MAX_BATCH)) {
      if (!isObj(item) || typeof item.op !== 'string' || !UX_OPS.has(item.op) || !isNum(item.ms)) return 'invalid ux entry';
      if (item.kind !== undefined && typeof item.kind !== 'string') return 'invalid ux.kind';
      if (item.size !== undefined && (typeof item.size !== 'string' || !UX_SIZE_TIERS.has(item.size))) return 'invalid ux.size';
      const op = item.op as RumSlowUxEntry['op'];
      const ms = Math.round(cDur(item.ms) * 100) / 100;
      const rawKind = typeof item.kind === 'string' ? item.kind.trim().toLowerCase() : undefined;
      const normKind = rawKind ? (rawKind === 'img' ? 'image' : UX_KINDS.has(rawKind) ? rawKind : 'other') : undefined;
      const size = typeof item.size === 'string' ? item.size : undefined;
      ops.push(() => {
        if (op === 'artifact.open') {
          s.uxArtifactOpen.record(ms);
          if (normKind) s.uxArtifactByKind.record(normKind, ms);
          if (size) s.uxArtifactBySize.record(size, ms);
        } else if (op === 'issue.switch') {
          s.uxIssueSwitch.record(ms);
        } else {
          s.uxBootstrap.record(ms);
        }
        if (ms >= SLOW_UX_THRESHOLD_MS) {
          s.uxSlow.push({ op, ms, ...(normKind ? { kind: normKind } : {}), ...(size ? { size } : {}), ts: now });
          if (s.uxSlow.length > MAX_SLOW_UX_ENTRIES) s.uxSlow.shift();
        }
      });
    }
  }
  if (b.sse !== undefined) {
    if (!isObj(b.sse)) return 'invalid sse';
    if (b.sse.visibleBanners !== undefined) {
      if (!isNum(b.sse.visibleBanners)) return 'invalid sse.visibleBanners';
      const n = cCnt(b.sse.visibleBanners);
      if (n) ops.push(() => { exp.visibleBanners += n; exp.lastBannerAt = now; exp.lastBanner = null; });
    }
    for (const field of ['last', 'lastBanner'] as const) {
      const incident = b.sse[field];
      if (incident === undefined) continue;
      if (!isObj(incident)) return `invalid sse.${field}`;
      const { stream, cause, at } = incident;
      if (typeof stream !== 'string' || !/^[a-z0-9]{6,12}$/.test(stream) || !isNum(at) ||
          typeof cause !== 'string' || !['transport', 'offline', 'heartbeat_timeout', 'server_drain', 'wake'].includes(cause)) return `invalid sse.${field}`;
      ops.push(() => {
        const sample = { at, cause, server: s.connections.correlate(stream, cause === 'heartbeat_timeout') };
        if (field === 'last') exp.lastDisconnect = sample;
        else { exp.lastBanner = sample; exp.lastBannerAt = at; }
      });
    }
    if (b.sse.disconnects !== undefined) { if (!isNum(b.sse.disconnects)) return 'invalid sse.disconnects'; const d = cCnt(b.sse.disconnects); if (d > 0) ops.push(() => { s.sseDisc += d; }); }
    if (b.sse.reconnectLatenciesMs !== undefined) {
      if (!Array.isArray(b.sse.reconnectLatenciesMs)) return 'invalid sse.reconnectLatenciesMs';
      for (const lat of b.sse.reconnectLatenciesMs.slice(0, MAX_BATCH)) { if (!isNum(lat)) return 'invalid reconnect latency'; const v = cDur(lat); ops.push(() => { s.sseReconn.record(v); s.connections.recordGap(v); }); }
    }
  }
  if (b.errors !== undefined) {
    if (!Array.isArray(b.errors)) return 'invalid errors';
    for (const err of b.errors.slice(0, MAX_BATCH)) {
      if (!isObj(err) || typeof err.fingerprint !== 'string' || !isNum(err.count)) return 'invalid errors entry';
      const fp = sanitizeRumFingerprint(err.fingerprint), c = cCnt(err.count);
      if (c > 0) ops.push(() => { exp.uiErrors += c; exp.lastErrorAt = now; s.errTotal += c; const p = s.errMap.get(fp); if (p !== undefined) s.errMap.set(fp, p + c); else if (s.errMap.size < MAX_RUM_ERROR_KEYS) s.errMap.set(fp, c); else s.errOverflow += c; });
    }
  }
  if (ops.length === 0) return 'RUM payload must include at least one metric sample';
  for (const fn of ops) fn();
  s.batches += 1; s.lastAt = Date.now();
  return null;
}

function resolveRumDataDir(stateDbPath: unknown, env?: NodeJS.ProcessEnv): string | undefined {
  const rawDb = typeof stateDbPath === 'string' ? stateDbPath.trim() : '';
  const envDataDir = env?.LEAF_DATA_DIR?.trim() ? path.resolve(env.LEAF_DATA_DIR.trim()) : undefined;
  if (rawDb) {
    const dbDir = resolveDbDir(rawDb, '');
    if (dbDir) {
      const resolvedDbDir = path.resolve(dbDir);
      if (envDataDir && resolvedDbDir === envDataDir) return envDataDir;
      return resolvedDbDir;
    }
  }
  return envDataDir;
}

export function getConsoleRumSnapshot(storeKey: object): ConsoleRumSnapshot {
  const s = getState(storeKey);
  if (!s.dataDir) {
    s.dataDir = resolveRumDataDir((storeKey as { dbPath?: unknown }).dbPath);
  }
  hydrateRumState(s);
  const cSnap = s.apiClient.snapshot(MAX_RUM_ROUTE_KEYS + 1);
  const sMap = new Map(s.apiServer.snapshot(MAX_RUM_ROUTE_KEYS + 1).top.map((e) => [e.key, e]));
  const oMap = new Map(s.apiOverhead.snapshot(MAX_RUM_ROUTE_KEYS + 1).top.map((e) => [e.key, e]));
  return {
    batchesReceived: s.batches, lastReceivedAt: s.lastAt,
    coldBoot: { ttfbMs: s.ttfb.snapshot(), domInteractiveMs: s.domInteractive.snapshot(), loadMs: s.load.snapshot() },
    lcpMs: s.lcp.snapshot(), inpMs: s.inp.snapshot(),
    longTasks: { count: s.ltCount, maxDurationMs: s.ltMaxMs, totalDurationMs: s.ltTotalMs },
    apiByRoute: { totalRoutes: cSnap.totalKeys, overflowCount: cSnap.overflowCount, routes: cSnap.top.map((c) => ({ route: c.key, count: c.count, clientP50Ms: c.p50, clientP95Ms: c.p95, clientMaxMs: c.maxMs, serverTotalP50Ms: sMap.get(c.key)?.p50 ?? 0, serverTotalP95Ms: sMap.get(c.key)?.p95 ?? 0, networkOverheadP50Ms: oMap.get(c.key)?.p50 ?? 0, networkOverheadP95Ms: oMap.get(c.key)?.p95 ?? 0 })) },
    ux: {
      slowThresholdMs: SLOW_UX_THRESHOLD_MS,
      artifactOpenMs: s.uxArtifactOpen.snapshot(),
      issueSwitchMs: s.uxIssueSwitch.snapshot(),
      bootstrapMs: s.uxBootstrap.snapshot(),
      artifactByKind: s.uxArtifactByKind.snapshot(16).top,
      artifactBySize: s.uxArtifactBySize.snapshot(8).top,
      recentSlow: [...s.uxSlow].reverse(),
    },
    sseDisconnects: { count: s.sseDisc, reconnectMs: s.sseReconn.snapshot() },
    clientErrors: { total: s.errTotal, uniqueFingerprints: s.errMap.size, overflowCount: s.errOverflow, top: [...s.errMap.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 16).map(([fingerprint, count]) => ({ fingerprint, count })) },
  };
}

export async function handleTelemetryRum(r: RouteRequest): Promise<boolean> {
  if (r.method !== 'POST' || r.pathname !== '/api/telemetry/client') return false;
  const session = admitAuth(r.ctx, r.req, r.res, 'user');
  if (!session) return true;
  assertOriginCsrfHeaders(r.req);
  const dataDir = resolveRumDataDir(r.ctx.config.stateDbPath, r.ctx.env);
  const s = getState(r.ctx.store);
  if (!s.dataDir && dataDir) s.dataDir = dataDir;
  hydrateRumState(s);
  const now = Date.now(), key = `${resolveClientIp(r.req, r.ctx.config.trustProxy)}|${session.role}`, cur = s.rates.get(key);
  if (cur && now < cur.resetAt) {
    if (cur.count >= RUM_RATE_LIMIT_MAX) { r.res.setHeader('Retry-After', String(Math.max(1, Math.ceil((cur.resetAt - now) / 1000)))); sendError(r.res, 429, 'RATE_LIMITED', 'Client telemetry rate limit exceeded'); return true; }
    cur.count += 1;
  } else {
    if (!cur && s.rates.size >= MAX_RATE_KEYS) { for (const [k, v] of s.rates) if (now >= v.resetAt) s.rates.delete(k); if (s.rates.size >= MAX_RATE_KEYS) { const f = s.rates.keys().next().value; if (f) s.rates.delete(f); } }
    s.rates.set(key, { count: 1, resetAt: now + RUM_RATE_WINDOW_MS });
  }
  const raw = await readRawBody(r.req, MAX_RUM_PAYLOAD_BYTES);
  let parsed: unknown;
  try { parsed = raw.trim() ? JSON.parse(raw) : null; } catch { sendError(r.res, 400, 'INVALID_RUM_PAYLOAD', 'Invalid JSON body'); return true; }
  const err = isObj(parsed) ? validateAndApply(s, parsed) : 'RUM payload must be a JSON object';
  if (err) { sendError(r.res, 400, 'INVALID_RUM_PAYLOAD', err); return true; }
  persistRumState(s);
  r.res.writeHead(204, { 'Cache-Control': 'no-store' }); r.res.end(); return true;
}

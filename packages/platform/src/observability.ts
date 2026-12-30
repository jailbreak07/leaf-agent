import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { isProcessAlive } from './file-lock.ts';
import { readProcessIdentity } from './process-table-probe.ts';
import { resolveIpcClientAddress } from './ipc-bind.ts';
import { performance } from 'node:perf_hooks';
import { StringDecoder } from 'node:string_decoder';
import { isWindowsNamedPipe } from './ipc-endpoint.ts';
import {
  buildObservabilityPullSummary,
  type EventLoopDelaySnapshot,
  type EventLoopDelayTracker,
  type KeyedLatencySnapshot,
  type KeyedLatencyTracker,
} from './latency-metrics.ts';
import {
  getRecentSlowRequests,
  resolveSlowThresholdMs,
  roundDurationMs,
  type SlowRequestEntry,
} from './observability-http.ts';
import { redactSecrets } from './secret-guard.ts';
import { formatSystemdDriftLines, type SystemdDriftReport } from './systemd-drift.ts';

export { buildObservabilityPullSummary };
export {
  DEFAULT_SLOW_REQUEST_MS,
  DEFAULT_SLOW_RING_CAPACITY,
  RequestTimingCollector,
  SlowRequestRingBuffer,
  beginGatewayRequestObservability,
  classifyGatewayRoute,
  formatServerTiming,
  getRecentGatewayErrors,
  getRecentSlowRequests,
  getSlowRequestBuffer,
  recordRecentGatewayError,
  recordResponseStage,
  resolveResponseCompression,
  resolveSlowThresholdMs,
  roundDurationMs,
  runTimedCachedSend,
  sanitizeServerTimingToken,
  sanitizeSlowRequestPath,
  type ClassifiedRoute,
  type GatewayRequestObserver,
  type RecentGatewayErrorEntry,
  type ResponseCompression,
  type SlowRequestEntry,
} from './observability-http.ts';

export interface ActorModelAggregateRow {
  model: string;
  provider: string;
  actors: number;
  spentCents: number;
}

export interface ActorAggregateSummary {
  total: number;
  running: number;
  idle: number;
  exited: number;
  byStatus: Record<string, number>;
  byRole: Record<string, number>;
  byEngine: Record<string, number>;
  models: ActorModelAggregateRow[];
}

export interface PaginatedActorItem {
  id: string;
  kind: string;
  name: string;
  parent_id: string | null;
  project_id: string | null;
  status: string;
  model: string | null;
  work_dir: string | null;
  budget_cents: number;
  spent_cents: number;
  updated_at: number;
}

export interface CursorActorPage {
  items: PaginatedActorItem[];
  total: number;
  limit: number;
  more: boolean;
  nextCursor: string | null;
}

export interface SyncResponseCacheStats { entries: number; syncFrameEntries: number; syncSubscribers: number; feedSubscribers: number }
export interface DaemonMemorySnapshot {
  rssBytes: number;
  heapUsedBytes: number;
  heapTotalBytes?: number;
}
export interface ExecdActiveBackgroundTasksSnapshot {
  active: number;
  max: number;
}
export interface ExecdPingSnapshot {
  ok: boolean; pid?: number; uid?: number; gid?: number; uptimeMs?: number;
  admissionErrorTotal?: number; admissionErrorCounts?: Record<string, number>;
  memory?: DaemonMemorySnapshot;
  eventLoopDelay?: EventLoopDelaySnapshot;
  activeBackgroundTasks?: ExecdActiveBackgroundTasksSnapshot;
  activeSandboxCount?: number;
}
export interface RunnerProcessDiagnosticsSnapshot {
  runnerId: string;
  pid: number;
  ownerStartTime?: string;
  updatedAt: number;
  memory: DaemonMemorySnapshot;
  eventLoopDelay: EventLoopDelaySnapshot;
  activeWarmSessions: number;
  inFlightCount?: number;
  maxConcurrency?: number;
  state?: string;
}

export interface ExecdDiagnosticsSnapshot {
  configured: boolean; available: boolean; socketPath: string | null;
  latencyMs?: number; ping?: ExecdPingSnapshot; error?: string;
}

export interface KernelNodesSummary {
  totalNodes: number;
  onlineNodes: number;
  drainingNodes: number;
  activeWorktreeLeases: number;
  waitingNodeLeases: number;
}

export interface KernelDiagnosticsSnapshot {
  available: boolean; socketPath: string; latencyMs: number;
  metrics: Record<string, unknown> | null;
  nodes: Array<Record<string, unknown>>;
  nodesSummary?: KernelNodesSummary | null;
  error?: string;
}

export interface GatewayNodeDispatchSnapshot {
  mode: string;
  running: boolean;
  dispatchedCount: number;
  skippedCount: number;
  failedDispatchCount: number;
  inFlightCount: number;
  stickyBindings: number;
  backedOffActors: number;
  nackCooldownNodes: number;
  lastDispatchedAt: number | null;
  lastError: string | null;
}

export interface GatewayDiagnosticsSnapshot {
  ok: true; ts: number;
  gateway: {
    pid: number; uptimeSec: number; startedAt: number;
    memory: { rssBytes: number; heapUsedBytes: number; heapTotalBytes: number };
    cache: SyncResponseCacheStats; slowRequestThresholdMs: number; recentSlowRequests: SlowRequestEntry[];
    latency?: KeyedLatencySnapshot;
    eventLoopDelay?: EventLoopDelaySnapshot;
  };
  kernel: { available: boolean; latencyMs: number; metrics: Record<string, unknown> | null; error?: string };
  execd: ExecdDiagnosticsSnapshot;
  runner: {
    pid?: number | null;
    memory?: DaemonMemorySnapshot | null;
    eventLoopDelay?: EventLoopDelaySnapshot | null;
    activeWarmSessions?: number | null;
    processes?: RunnerProcessDiagnosticsSnapshot[];
    activeTurns: number | null; activeTurnActors: string[]; draining: boolean | null;
    quarantinedActors: number | null; providerCircuitOpen: boolean | null;
    providerFailuresInWindow: number | null; haltedEngines: string[];
    nodes: Array<Record<string, unknown>>;
    nodesSummary: KernelNodesSummary | null;
    actors: {
      total: number;
      running: number;
      idle: number;
      exited: number;
      byStatus?: Record<string, number>;
      byRole?: Record<string, number>;
      byEngine?: Record<string, number>;
    };
  };
  actors?: CursorActorPage;
  nodeDispatch?: GatewayNodeDispatchSnapshot;
}

export const DEFAULT_LOCAL_GATEWAY_PORT = 3140;
export const DEFAULT_LOCAL_GATEWAY_URL = `http://127.0.0.1:${DEFAULT_LOCAL_GATEWAY_PORT}`;

const MAX_LOCAL_RUNTIME_STATE_BYTES = 64 * 1024;
const LOCAL_RUNTIME_LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

// URL canonicalizes all IPv6 unspecified addresses (including [::0]) to [::].
// Only rewrite connection targets. Bind hosts still control auth and LAN discovery.
function useGatewayLoopback(parsed: URL): boolean {
  if (parsed.hostname === '0.0.0.0') parsed.hostname = '127.0.0.1';
  else if (parsed.hostname === '[::]') parsed.hostname = '[::1]';
  else return false;
  return true;
}

export function normalizeGatewayConnectUrl(raw: string): string {
  // Older clients interpolated a bare :: host as http://:::port.
  const parsed = URL.parse(raw.replace(/^(https?:\/\/):::(\d+)(?=\/|$)/i, '$1[::]:$2'));
  if (!parsed || !useGatewayLoopback(parsed)) return raw;
  return parsed.href === parsed.origin + '/' ? parsed.origin : parsed.href;
}

export function formatGatewayConnectUrl(host: string, port: number | string): string {
  const urlHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  return normalizeGatewayConnectUrl(`http://${urlHost}:${port}`);
}

function normalizeLoopbackRuntimeGatewayUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed || /[\s\\\0]/.test(trimmed)) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.username !== '' || parsed.password !== '') {
    return null;
  }
  if (parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '') {
    return null;
  }
  if (parsed.port) {
    const port = Number.parseInt(parsed.port, 10);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  }
  useGatewayLoopback(parsed);
  if (!LOCAL_RUNTIME_LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    return null;
  }
  return parsed.origin;
}

function isRuntimeOwnerAlive(pid: number, ownerStartTime?: string): boolean {
  if (!Number.isInteger(pid) || pid <= 1 || pid > 0x7fffffff) return false;
  if (!isProcessAlive(pid)) return false;
  if (ownerStartTime) {
    const identity = readProcessIdentity(pid);
    if (identity && identity.startTime !== ownerStartTime) return false;
  }
  return true;
}

export interface LocalRuntimeRunnersState {
  readonly configured: number;
  readonly active: number;
  readonly degraded: boolean;
  readonly circuitOpen: boolean;
  readonly circuitOpenRunners: readonly string[];
  readonly recovering: boolean;
  readonly nextRecoveryAt: number | null;
}

export function parseLocalRuntimeRunnersState(raw: unknown): LocalRuntimeRunnersState | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  if (
    typeof obj.configured !== 'number' ||
    !Number.isInteger(obj.configured) ||
    obj.configured < 0 ||
    typeof obj.active !== 'number' ||
    !Number.isInteger(obj.active) ||
    obj.active < 0
  ) {
    return undefined;
  }
  const circuitOpenRunners = Array.isArray(obj.circuitOpenRunners)
    ? obj.circuitOpenRunners
        .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
        .slice(0, 64)
    : [];
  const circuitOpen = obj.circuitOpen === true || circuitOpenRunners.length > 0;
  const degraded = obj.degraded === true || (obj.configured > 0 && (obj.active === 0 || circuitOpen));
  const recovering = obj.recovering === true;
  const nextRecoveryAt =
    typeof obj.nextRecoveryAt === 'number' && Number.isFinite(obj.nextRecoveryAt) && obj.nextRecoveryAt > 0
      ? Math.trunc(obj.nextRecoveryAt)
      : null;
  return {
    configured: obj.configured,
    active: obj.active,
    degraded,
    circuitOpen,
    circuitOpenRunners,
    recovering,
    nextRecoveryAt,
  };
}

/**
 * Passive, read-only lookup of live multi-process runner supervisor health from
 * `<dataDir>/run/local-inline.json`. Fail-closed on symlinks, stale dead owners,
 * or mismatched `--leaf-instance` UUIDs.
 */
export function readLocalRuntimeRunnersHealth(
  dataDir: string,
  opts: { instance?: string } = {},
): LocalRuntimeRunnersState | null {
  const statePath = path.join(path.resolve(dataDir), 'run', 'local-inline.json');
  try {
    const st = fs.lstatSync(statePath);
    if (st.isSymbolicLink() || !st.isFile() || st.size <= 0 || st.size > MAX_LOCAL_RUNTIME_STATE_BYTES) {
      return null;
    }
    const raw = JSON.parse(fs.readFileSync(statePath, 'utf8')) as Record<string, unknown>;
    const pid = typeof raw.pid === 'number' ? raw.pid : NaN;
    const ownerStartTime = typeof raw.ownerStartTime === 'string' && raw.ownerStartTime ? raw.ownerStartTime : undefined;
    if (!isRuntimeOwnerAlive(pid, ownerStartTime)) return null;
    if (opts.instance && typeof raw.instance === 'string' && raw.instance !== opts.instance) {
      return null;
    }
    return parseLocalRuntimeRunnersState(raw.runners) ?? null;
  } catch {
    return null;
  }
}

/**
 * Reads the live loopback Gateway origin for a specific Leaf instance from `<dataDir>/run/local-inline.json`
 * (with `<dataDir>/run/desktop-local-runtime.pid` + `<dataDir>/desktop-port` fallback), matching `leaf status`
 * and `leaf doctor`. Fail-closed on symlinks, stale dead PIDs, port `0`, or non-loopback SSRF targets.
 */
export function readLocalRuntimeGatewayUrl(dataDir: string): string | null {
  const resolvedDir = path.resolve(dataDir);
  const statePath = path.join(resolvedDir, 'run', 'local-inline.json');
  try {
    const st = fs.lstatSync(statePath);
    if (!st.isSymbolicLink() && st.isFile() && st.size > 0 && st.size <= MAX_LOCAL_RUNTIME_STATE_BYTES) {
      const raw = JSON.parse(fs.readFileSync(statePath, 'utf8')) as Record<string, unknown>;
      const pid = typeof raw.pid === 'number' ? raw.pid : NaN;
      const ownerStartTime = typeof raw.ownerStartTime === 'string' && raw.ownerStartTime ? raw.ownerStartTime : undefined;
      if (isRuntimeOwnerAlive(pid, ownerStartTime)) {
        const rawPort = typeof raw.port === 'number' && Number.isInteger(raw.port) ? raw.port : null;
        if (rawPort !== null && (rawPort < 1 || rawPort > 65535)) {
          // Startup placeholder (e.g. port 0 before Gateway binds) is not connectable yet.
          return null;
        }
        if (typeof raw.gatewayUrl === 'string' && raw.gatewayUrl.trim()) {
          const normalized = normalizeLoopbackRuntimeGatewayUrl(raw.gatewayUrl);
          if (normalized) return normalized;
        }
        if (rawPort !== null) {
          const rawHost = typeof raw.host === 'string' && raw.host.trim() ? raw.host.trim() : '127.0.0.1';
          const normalized = normalizeLoopbackRuntimeGatewayUrl(formatGatewayConnectUrl(rawHost, rawPort));
          if (normalized) return normalized;
        }
      }
    }
  } catch {
    // Missing or unreadable runtime state; fall through to desktop fallback / default
  }

  // Desktop fallback: `<dataDir>/run/desktop-local-runtime.pid` + `<dataDir>/desktop-port`
  try {
    const pidPath = path.join(resolvedDir, 'run', 'desktop-local-runtime.pid');
    const pidStat = fs.lstatSync(pidPath);
    if (!pidStat.isSymbolicLink() && pidStat.isFile() && pidStat.size > 0 && pidStat.size <= MAX_LOCAL_RUNTIME_STATE_BYTES) {
      const parsedPid = JSON.parse(fs.readFileSync(pidPath, 'utf8')) as { runtimePid?: unknown };
      if (typeof parsedPid.runtimePid === 'number' && isRuntimeOwnerAlive(parsedPid.runtimePid)) {
        const portPath = path.join(resolvedDir, 'desktop-port');
        const portStat = fs.lstatSync(portPath);
        if (!portStat.isSymbolicLink() && portStat.isFile() && portStat.size > 0 && portStat.size <= 64) {
          const port = Number.parseInt(fs.readFileSync(portPath, 'utf8').trim(), 10);
          if (Number.isInteger(port) && port >= 1024 && port <= 65535) {
            return `http://127.0.0.1:${port}`;
          }
        }
      }
    }
  } catch {
    // Ignore missing desktop fallback
  }

  return null;
}

export interface ResolveDiagGatewayUrlOptions {
  readonly explicitGatewayUrl?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly dataDir?: string | null;
  readonly defaultUrl?: string;
}

/**
 * Shared diagnostics Gateway URL resolver for both `ctx status --diag` and Kernel `system.diagnostics`:
 * 1. Explicit `--gateway` flag
 * 2. `LEAF_GATEWAY_BASE_URL` / `LEAF_GATEWAY_URL`
 * 3. `LEAF_GATEWAY_PORT` (1..65535; skips `0`) + `LEAF_GATEWAY_HOST`
 * 4. Live `<dataDir>/run/local-inline.json` (or desktop port fallback)
 * 5. Canonical default `http://127.0.0.1:3140`
 */
export function resolveDiagGatewayUrl(opts: ResolveDiagGatewayUrlOptions = {}): string {
  const env = opts.env ?? {};
  const explicit =
    opts.explicitGatewayUrl?.trim() ||
    env.LEAF_GATEWAY_BASE_URL?.trim() ||
    env.LEAF_GATEWAY_URL?.trim();
  if (explicit) return normalizeGatewayConnectUrl(explicit);

  const rawPort = env.LEAF_GATEWAY_PORT?.trim();
  if (rawPort && /^\d+$/.test(rawPort)) {
    const port = Number.parseInt(rawPort, 10);
    if (Number.isInteger(port) && port >= 1 && port <= 65535) {
      const rawHost = env.LEAF_GATEWAY_HOST?.trim() || '127.0.0.1';
      return formatGatewayConnectUrl(rawHost, port);
    }
  }

  const candidateDataDir =
    opts.dataDir?.trim() ||
    env.LEAF_DATA_DIR?.trim() ||
    (env.LEAF_STATE_DB?.trim() ? path.dirname(path.resolve(env.LEAF_STATE_DB.trim())) : '');
  if (candidateDataDir) {
    const runtimeUrl = readLocalRuntimeGatewayUrl(candidateDataDir);
    if (runtimeUrl) return runtimeUrl;
  }

  return opts.defaultUrl ?? DEFAULT_LOCAL_GATEWAY_URL;
}

function sendNdjsonIpcRequest(
  socketPath: string,
  role: 'kernel' | 'execd',
  tmpDir: string | undefined,
  payload: Record<string, unknown>,
  timeoutMs = 1500,
): Promise<{ ok: true; response: Record<string, unknown>; latencyMs: number } | { ok: false; error: string; latencyMs: number }> {
  const t0 = performance.now();
  return new Promise((resolve) => {
    if (!socketPath) return resolve({ ok: false, error: 'socket_path_unset', latencyMs: 0 });
    const connectPath = resolveIpcClientAddress(socketPath, role, { tmpDir });
    if (!isWindowsNamedPipe(connectPath) && !fs.existsSync(connectPath)) {
      return resolve({ ok: false, error: 'socket_not_found', latencyMs: roundDurationMs(performance.now() - t0) });
    }
    let settled = false;
    let buf = '';
    const decoder = new StringDecoder('utf8');
    const sock = net.createConnection({ path: connectPath });
    const done = (r: { ok: true; response: Record<string, unknown>; latencyMs: number } | { ok: false; error: string; latencyMs: number }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { sock.destroy(); } catch { /* ignore */ }
      resolve(r);
    };
    const parseResponseLine = (rawLine: string) => {
      const trimmed = rawLine.trim();
      if (!trimmed) {
        done({ ok: false, error: 'ipc_eof_before_response', latencyMs: roundDurationMs(performance.now() - t0) });
        return;
      }
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          done({ ok: false, error: 'invalid_json_object', latencyMs: roundDurationMs(performance.now() - t0) });
          return;
        }
        done({ ok: true, response: parsed as Record<string, unknown>, latencyMs: roundDurationMs(performance.now() - t0) });
      } catch (err) {
        done({ ok: false, error: err instanceof Error ? err.message : 'invalid_json', latencyMs: roundDurationMs(performance.now() - t0) });
      }
    };
    const handleEof = () => {
      if (settled) return;
      buf += decoder.end();
      const nl = buf.indexOf('\n');
      parseResponseLine(nl === -1 ? buf : buf.slice(0, nl));
    };
    const timer = setTimeout(() => done({ ok: false, error: `timeout_after_${timeoutMs}ms`, latencyMs: roundDurationMs(performance.now() - t0) }), timeoutMs);
    timer.unref?.();
    sock.on('connect', () => sock.write(`${JSON.stringify(payload)}\n`));
    sock.on('data', (chunk) => {
      buf += typeof chunk === 'string' ? chunk : decoder.write(chunk);
      const nl = buf.indexOf('\n');
      if (nl === -1) return;
      parseResponseLine(buf.slice(0, nl));
    });
    sock.on('end', handleEof);
    sock.on('close', handleEof);
    sock.on('error', (err) => done({ ok: false, error: err.message || 'ipc_error', latencyMs: roundDurationMs(performance.now() - t0) }));
  });
}

export interface QueryKernelDiagnosticsOptions {
  authToken?: string | null;
  env?: NodeJS.ProcessEnv;
}

export async function queryKernelDiagnostics(
  socketPath: string,
  timeoutMs = 1500,
  opts: QueryKernelDiagnosticsOptions = {},
): Promise<KernelDiagnosticsSnapshot> {
  const rawToken =
    opts.authToken !== undefined ? opts.authToken : opts.env?.LEAF_KERNEL_AUTH_TOKEN;
  const authToken = typeof rawToken === 'string' && rawToken.trim().length > 0 ? rawToken.trim() : null;
  const authField = authToken ? { authToken } : {};
  const res = await sendNdjsonIpcRequest(socketPath, 'kernel', opts.env?.TMPDIR, { id: 'diag-metrics', op: 'metrics', ...authField }, timeoutMs);
  if (!res.ok) return { available: false, socketPath, latencyMs: res.latencyMs, metrics: null, nodes: [], nodesSummary: null, error: res.error };
  if (res.response.ok !== true || !res.response.data || typeof res.response.data !== 'object') {
    const errObj = res.response.error as { message?: string; code?: string } | undefined;
    return { available: false, socketPath, latencyMs: res.latencyMs, metrics: null, nodes: [], nodesSummary: null, error: errObj?.message ?? errObj?.code ?? 'kernel_metrics_failed' };
  }
  const metrics = res.response.data as Record<string, unknown>;
  let nodes: Array<Record<string, unknown>> = [];
  let nodesSummary: KernelNodesSummary | null =
    metrics.nodes && typeof metrics.nodes === 'object' && !Array.isArray(metrics.nodes)
      ? (metrics.nodes as KernelNodesSummary)
      : null;
  const nodeRes = await sendNdjsonIpcRequest(socketPath, 'kernel', opts.env?.TMPDIR, { id: 'diag-nodes', op: 'node.list', ...authField }, Math.min(timeoutMs, 800));
  if (nodeRes.ok && nodeRes.response.ok === true) {
    const data = nodeRes.response.data as { nodes?: Array<Record<string, unknown>>; summary?: KernelNodesSummary } | undefined;
    if (Array.isArray(data?.nodes)) nodes = data.nodes;
    if (data?.summary && typeof data.summary === 'object' && !Array.isArray(data.summary)) {
      nodesSummary = data.summary;
    }
  }
  return { available: true, socketPath, latencyMs: res.latencyMs, metrics, nodes, nodesSummary };
}

function parseDaemonMemorySnapshot(raw: unknown): DaemonMemorySnapshot | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  if (
    typeof rec.rssBytes !== 'number' ||
    !Number.isFinite(rec.rssBytes) ||
    rec.rssBytes < 0 ||
    typeof rec.heapUsedBytes !== 'number' ||
    !Number.isFinite(rec.heapUsedBytes) ||
    rec.heapUsedBytes < 0
  ) {
    return undefined;
  }
  const heapTotalBytes =
    typeof rec.heapTotalBytes === 'number' && Number.isFinite(rec.heapTotalBytes) && rec.heapTotalBytes >= 0
      ? Math.trunc(rec.heapTotalBytes)
      : undefined;
  return {
    rssBytes: Math.trunc(rec.rssBytes),
    heapUsedBytes: Math.trunc(rec.heapUsedBytes),
    ...(heapTotalBytes !== undefined ? { heapTotalBytes } : {}),
  };
}

function parseEventLoopDelaySnapshot(raw: unknown): EventLoopDelaySnapshot | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  if (
    typeof rec.p95Ms !== 'number' ||
    !Number.isFinite(rec.p95Ms) ||
    typeof rec.p99Ms !== 'number' ||
    !Number.isFinite(rec.p99Ms) ||
    typeof rec.maxMs !== 'number' ||
    !Number.isFinite(rec.maxMs) ||
    typeof rec.exceeds !== 'number' ||
    !Number.isFinite(rec.exceeds)
  ) {
    return undefined;
  }
  const recentRaw = rec.recent && typeof rec.recent === 'object' && !Array.isArray(rec.recent)
    ? (rec.recent as Record<string, unknown>)
    : null;
  const recent =
    recentRaw &&
    typeof recentRaw.p95Ms === 'number' &&
    Number.isFinite(recentRaw.p95Ms) &&
    typeof recentRaw.maxMs === 'number' &&
    Number.isFinite(recentRaw.maxMs)
      ? { p95Ms: recentRaw.p95Ms, maxMs: recentRaw.maxMs }
      : null;
  return {
    enabled: rec.enabled === true,
    resolutionMs:
      typeof rec.resolutionMs === 'number' && Number.isFinite(rec.resolutionMs) && rec.resolutionMs > 0
        ? Math.trunc(rec.resolutionMs)
        : 20,
    p50Ms: typeof rec.p50Ms === 'number' && Number.isFinite(rec.p50Ms) ? rec.p50Ms : 0,
    p95Ms: rec.p95Ms,
    p99Ms: rec.p99Ms,
    maxMs: rec.maxMs,
    meanMs: typeof rec.meanMs === 'number' && Number.isFinite(rec.meanMs) ? rec.meanMs : 0,
    exceeds: Math.max(0, Math.trunc(rec.exceeds)),
    recent,
  };
}

function parseActiveBackgroundTasksSnapshot(raw: unknown): ExecdActiveBackgroundTasksSnapshot | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  if (
    typeof rec.active !== 'number' ||
    !Number.isFinite(rec.active) ||
    rec.active < 0 ||
    typeof rec.max !== 'number' ||
    !Number.isFinite(rec.max) ||
    rec.max < 0
  ) {
    return undefined;
  }
  return {
    active: Math.trunc(rec.active),
    max: Math.trunc(rec.max),
  };
}

function parseRunnerProcessDiagnosticsSnapshot(raw: unknown): RunnerProcessDiagnosticsSnapshot | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const pid = typeof rec.pid === 'number' && Number.isInteger(rec.pid) && rec.pid > 0 ? rec.pid : null;
  const memory = parseDaemonMemorySnapshot(rec.memory);
  const eventLoopDelay = parseEventLoopDelaySnapshot(rec.eventLoopDelay);
  const activeWarmSessions =
    typeof rec.activeWarmSessions === 'number' && Number.isFinite(rec.activeWarmSessions) && rec.activeWarmSessions >= 0
      ? Math.trunc(rec.activeWarmSessions)
      : null;
  if (pid === null || !memory || !eventLoopDelay || activeWarmSessions === null) return undefined;
  const runnerId =
    typeof rec.runnerId === 'string' && rec.runnerId.trim().length > 0
      ? rec.runnerId.trim().slice(0, 128)
      : `runner-${pid}`;
  const updatedAt =
    typeof rec.updatedAt === 'number' && Number.isFinite(rec.updatedAt) && rec.updatedAt > 0
      ? Math.trunc(rec.updatedAt)
      : 0;
  const ownerStartTime =
    typeof rec.ownerStartTime === 'string' && rec.ownerStartTime.trim().length > 0
      ? rec.ownerStartTime.trim()
      : undefined;
  return {
    runnerId,
    pid,
    ...(ownerStartTime ? { ownerStartTime } : {}),
    updatedAt,
    memory,
    eventLoopDelay,
    activeWarmSessions,
    ...(typeof rec.inFlightCount === 'number' && Number.isFinite(rec.inFlightCount) && rec.inFlightCount >= 0
      ? { inFlightCount: Math.trunc(rec.inFlightCount) }
      : {}),
    ...(typeof rec.maxConcurrency === 'number' && Number.isFinite(rec.maxConcurrency) && rec.maxConcurrency > 0
      ? { maxConcurrency: Math.trunc(rec.maxConcurrency) }
      : {}),
    ...(typeof rec.state === 'string' && rec.state.trim().length > 0 ? { state: rec.state.trim() } : {}),
  };
}

/**
 * Passive, read-only lookup of live runner process diagnostics snapshots from
 * `<dataDir>/run/runner-diag-*.json`. Fail-closed on symlinks, oversized files,
 * and dead or recycled PIDs.
 */
export function readLocalRunnerDiagnostics(dataDir: string): RunnerProcessDiagnosticsSnapshot[] {
  const runDir = path.join(path.resolve(dataDir), 'run');
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(runDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const results: RunnerProcessDiagnosticsSnapshot[] = [];
  for (const entry of entries) {
    if (!entry.name.startsWith('runner-diag-') || !entry.name.endsWith('.json')) continue;
    const filePath = path.join(runDir, entry.name);
    try {
      const st = fs.lstatSync(filePath);
      if (st.isSymbolicLink() || !st.isFile() || st.size <= 0 || st.size > MAX_LOCAL_RUNTIME_STATE_BYTES) {
        continue;
      }
      const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as unknown;
      const parsed = parseRunnerProcessDiagnosticsSnapshot(raw);
      if (!parsed) continue;
      if (!isRuntimeOwnerAlive(parsed.pid, parsed.ownerStartTime)) continue;
      results.push(parsed);
    } catch {
      // Ignore unreadable or concurrently removed runner diagnostics sidecars.
    }
  }
  results.sort((a, b) => a.runnerId.localeCompare(b.runnerId) || a.pid - b.pid);
  return results;
}

function inferDataDirFromSocketPath(socketPath: string | undefined): string {
  if (!socketPath || isWindowsNamedPipe(socketPath)) return '';
  const resolved = path.resolve(socketPath);
  const parent = path.dirname(resolved);
  if (path.basename(parent) === 'run') {
    return path.dirname(parent);
  }
  return parent;
}

function aggregateRunnerProcessDiagnostics(processes: readonly RunnerProcessDiagnosticsSnapshot[]): {
  pid: number;
  memory: DaemonMemorySnapshot;
  eventLoopDelay: EventLoopDelaySnapshot;
  activeWarmSessions: number;
  processes: RunnerProcessDiagnosticsSnapshot[];
} | null {
  if (processes.length === 0) return null;
  if (processes.length === 1) {
    const only = processes[0]!;
    return {
      pid: only.pid,
      memory: only.memory,
      eventLoopDelay: only.eventLoopDelay,
      activeWarmSessions: only.activeWarmSessions,
      processes: [only],
    };
  }
  let rssBytes = 0;
  let heapUsedBytes = 0;
  let heapTotalBytes = 0;
  let hasHeapTotal = false;
  let activeWarmSessions = 0;
  let worstEl = processes[0]!.eventLoopDelay;
  for (const proc of processes) {
    rssBytes += proc.memory.rssBytes;
    heapUsedBytes += proc.memory.heapUsedBytes;
    if (typeof proc.memory.heapTotalBytes === 'number') {
      heapTotalBytes += proc.memory.heapTotalBytes;
      hasHeapTotal = true;
    }
    activeWarmSessions += proc.activeWarmSessions;
    if (
      proc.eventLoopDelay.p95Ms > worstEl.p95Ms ||
      (proc.eventLoopDelay.p95Ms === worstEl.p95Ms && proc.eventLoopDelay.maxMs > worstEl.maxMs)
    ) {
      worstEl = proc.eventLoopDelay;
    }
  }
  return {
    pid: processes[0]!.pid,
    memory: {
      rssBytes,
      heapUsedBytes,
      ...(hasHeapTotal ? { heapTotalBytes } : {}),
    },
    eventLoopDelay: worstEl,
    activeWarmSessions,
    processes: [...processes],
  };
}

export async function probeExecdDiagnostics(opts: {
  socketPath?: string | null; authToken?: string; timeoutMs?: number; env?: NodeJS.ProcessEnv;
} = {}): Promise<ExecdDiagnosticsSnapshot> {
  const env = opts.env ?? process.env;
  const socketPath = opts.socketPath !== undefined ? (opts.socketPath?.trim() || null) : (env.LEAF_EXECD_SOCK?.trim() || null);
  const authToken = opts.authToken ?? (env.LEAF_EXECD_AUTH_TOKEN?.trim() || undefined);
  if (!socketPath) return { configured: false, available: false, socketPath: null, error: 'execd_socket_not_configured' };

  const pingRes = await sendNdjsonIpcRequest(socketPath, 'execd', env.TMPDIR, { id: 'diag-ping', method: 'ping', ...(authToken ? { token: authToken } : {}) }, opts.timeoutMs ?? 1000);
  if (!pingRes.ok) return { configured: true, available: false, socketPath, latencyMs: pingRes.latencyMs, error: pingRes.error };
  if (pingRes.response.ok !== true) {
    const errObj = pingRes.response.error as { message?: string; code?: string } | undefined;
    return { configured: true, available: false, socketPath, latencyMs: pingRes.latencyMs, error: errObj?.message ?? errObj?.code ?? 'execd_ping_failed' };
  }
  const p = (pingRes.response.result ?? pingRes.response.data ?? {}) as ExecdPingSnapshot;
  const memory = parseDaemonMemorySnapshot(p.memory);
  const eventLoopDelay = parseEventLoopDelaySnapshot(p.eventLoopDelay);
  const activeBackgroundTasks = parseActiveBackgroundTasksSnapshot(p.activeBackgroundTasks);
  const activeSandboxCount =
    typeof p.activeSandboxCount === 'number' && Number.isFinite(p.activeSandboxCount) && p.activeSandboxCount >= 0
      ? Math.trunc(p.activeSandboxCount)
      : undefined;
  return {
    configured: true,
    available: true,
    socketPath,
    latencyMs: pingRes.latencyMs,
    ping: {
      ok: Boolean(p.ok ?? true),
      ...(typeof p.pid === 'number' ? { pid: p.pid } : {}),
      ...(typeof p.uid === 'number' ? { uid: p.uid } : {}),
      ...(typeof p.gid === 'number' ? { gid: p.gid } : {}),
      ...(typeof p.uptimeMs === 'number' ? { uptimeMs: p.uptimeMs } : {}),
      ...(typeof p.admissionErrorTotal === 'number' ? { admissionErrorTotal: p.admissionErrorTotal } : {}),
      ...(p.admissionErrorCounts && typeof p.admissionErrorCounts === 'object' ? { admissionErrorCounts: p.admissionErrorCounts } : {}),
      ...(memory ? { memory } : {}),
      ...(eventLoopDelay ? { eventLoopDelay } : {}),
      ...(activeBackgroundTasks ? { activeBackgroundTasks } : {}),
      ...(activeSandboxCount !== undefined ? { activeSandboxCount } : {}),
    },
  };
}

export async function collectGatewayDiagnostics(opts: {
  storeKey: object; startedAt: number; socketPath: string; cacheStats: SyncResponseCacheStats;
  actors?: ReadonlyArray<{ status?: string }>;
  actorSummary?: ActorAggregateSummary;
  actorPage?: CursorActorPage;
  slowRequestThresholdMs?: number; env?: NodeJS.ProcessEnv;
  latencyTracker?: KeyedLatencyTracker; eventLoopDelay?: EventLoopDelayTracker;
  nodeDispatch?: GatewayNodeDispatchSnapshot;
  runnerDiagnostics?: RunnerProcessDiagnosticsSnapshot | readonly RunnerProcessDiagnosticsSnapshot[];
}): Promise<GatewayDiagnosticsSnapshot> {
  const [kernelDiag, execdDiag] = await Promise.all([
    queryKernelDiagnostics(opts.socketPath, 1500, { env: opts.env }),
    probeExecdDiagnostics({ env: opts.env }),
  ]);
  const explicitRunnerProcs = opts.runnerDiagnostics
    ? (Array.isArray(opts.runnerDiagnostics) ? opts.runnerDiagnostics : [opts.runnerDiagnostics])
        .map((item) => parseRunnerProcessDiagnosticsSnapshot(item))
        .filter((item): item is RunnerProcessDiagnosticsSnapshot => Boolean(item))
    : null;
  const candidateDataDir =
    opts.env?.LEAF_DATA_DIR?.trim() ||
    (opts.env?.LEAF_STATE_DB?.trim() ? path.dirname(path.resolve(opts.env.LEAF_STATE_DB.trim())) : '') ||
    inferDataDirFromSocketPath(opts.socketPath);
  const discoveredRunnerProcs =
    explicitRunnerProcs ?? (candidateDataDir ? readLocalRunnerDiagnostics(candidateDataDir) : []);
  const runnerProcessAgg = aggregateRunnerProcessDiagnostics(discoveredRunnerProcs);
  let actorCounts: GatewayDiagnosticsSnapshot['runner']['actors'];
  if (opts.actorSummary) {
    actorCounts = {
      total: opts.actorSummary.total,
      running: opts.actorSummary.running,
      idle: opts.actorSummary.idle,
      exited: opts.actorSummary.exited,
      byStatus: opts.actorSummary.byStatus,
      byRole: opts.actorSummary.byRole,
      byEngine: opts.actorSummary.byEngine,
    };
  } else {
    let running = 0; let idle = 0; let exited = 0;
    const list = opts.actors ?? [];
    for (const a of list) {
      if (a.status === 'running') running += 1;
      else if (a.status === 'exited' || a.status === 'closed' || a.status === 'killed') exited += 1;
      else idle += 1;
    }
    actorCounts = { total: list.length, running, idle, exited };
  }
  const sched = (kernelDiag.metrics?.scheduler ?? null) as Record<string, unknown> | null;
  const mem = process.memoryUsage();
  return {
    ok: true,
    ts: Date.now(),
    gateway: {
      pid: process.pid,
      uptimeSec: Math.floor(process.uptime()),
      startedAt: opts.startedAt,
      memory: { rssBytes: mem.rss, heapUsedBytes: mem.heapUsed, heapTotalBytes: mem.heapTotal },
      cache: opts.cacheStats,
      slowRequestThresholdMs: resolveSlowThresholdMs(opts.slowRequestThresholdMs, opts.env),
      recentSlowRequests: getRecentSlowRequests(opts.storeKey),
      ...(opts.latencyTracker ? { latency: opts.latencyTracker.snapshot(32) } : {}),
      ...(opts.eventLoopDelay ? { eventLoopDelay: opts.eventLoopDelay.snapshot() } : {}),
    },
    kernel: { available: kernelDiag.available, latencyMs: kernelDiag.latencyMs, metrics: kernelDiag.metrics, ...(kernelDiag.error ? { error: kernelDiag.error } : {}) },
    execd: execdDiag,
    runner: {
      ...(runnerProcessAgg
        ? {
            pid: runnerProcessAgg.pid,
            memory: runnerProcessAgg.memory,
            eventLoopDelay: runnerProcessAgg.eventLoopDelay,
            activeWarmSessions: runnerProcessAgg.activeWarmSessions,
            processes: runnerProcessAgg.processes,
          }
        : {}),
      activeTurns: typeof sched?.activeTurns === 'number' ? sched.activeTurns : null,
      activeTurnActors: Array.isArray(sched?.activeTurnActors) ? (sched.activeTurnActors as string[]) : [],
      draining: typeof sched?.draining === 'boolean' ? sched.draining : null,
      quarantinedActors: typeof sched?.quarantinedActors === 'number' ? sched.quarantinedActors : null,
      providerCircuitOpen: typeof sched?.providerCircuitOpen === 'boolean' ? sched.providerCircuitOpen : null,
      providerFailuresInWindow: typeof sched?.providerFailuresInWindow === 'number' ? sched.providerFailuresInWindow : null,
      haltedEngines: Array.isArray(sched?.haltedEngines) ? (sched.haltedEngines as string[]) : [],
      nodes: kernelDiag.nodes,
      nodesSummary: kernelDiag.nodesSummary ?? null,
      actors: actorCounts,
    },
    ...(opts.actorPage ? { actors: opts.actorPage } : {}),
    ...(opts.nodeDispatch
      ? {
          nodeDispatch: {
            ...opts.nodeDispatch,
            lastError: opts.nodeDispatch.lastError ? redactSecrets(opts.nodeDispatch.lastError) : null,
          },
        }
      : {}),
  };
}

export async function queryGatewayDiagnosticsHttp(
  baseUrl: string,
  opts: { token?: string; timeoutMs?: number } = {},
): Promise<{ available: boolean; url: string; status?: number; latencyMs: number; data?: GatewayDiagnosticsSnapshot; error?: string }> {
  const url = `${baseUrl.replace(/\/+$/, '')}/api/diagnostics`;
  const t0 = performance.now();
  try {
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
    const res = await fetch(url, { method: 'GET', headers, signal: AbortSignal.timeout(opts.timeoutMs ?? 2000) });
    const latencyMs = roundDurationMs(performance.now() - t0);
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return { available: false, url, status: res.status, latencyMs, error: `HTTP ${res.status}` };
    }
    return { available: true, url, status: res.status, latencyMs, data: (await res.json()) as GatewayDiagnosticsSnapshot };
  } catch (err) {
    return { available: false, url, latencyMs: roundDurationMs(performance.now() - t0), error: err instanceof Error ? err.message : String(err) };
  }
}

export type GatewayHealthzState = 'ok' | 'degraded' | 'unknown';

export function classifyGatewayHealthz(health: Record<string, unknown> | undefined | null): {
  state: GatewayHealthzState;
  statusLabel: string;
} {
  if (!health || typeof health !== 'object' || Array.isArray(health)) {
    return { state: 'unknown', statusLabel: 'unknown' };
  }
  const hasOkBool = typeof health.ok === 'boolean';
  const rawStatus =
    typeof health.status === 'string'
      ? health.status.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 64)
      : '';
  if (!hasOkBool && !rawStatus) {
    return { state: 'unknown', statusLabel: 'unknown' };
  }
  if (health.ok === false || (rawStatus !== '' && rawStatus.toLowerCase() !== 'ok')) {
    return { state: 'degraded', statusLabel: rawStatus || 'degraded' };
  }
  return { state: 'ok', statusLabel: rawStatus || 'ok' };
}

export function formatDiagnosticsSummary(report: {
  ts: number;
  kernel: KernelDiagnosticsSnapshot;
  gateway?: {
    available: boolean;
    ok?: boolean;
    degraded?: boolean;
    healthState?: GatewayHealthzState;
    url: string;
    status?: number;
    latencyMs: number;
    data?: GatewayDiagnosticsSnapshot;
    fallback?: 'healthz';
    health?: Record<string, unknown>;
    diagnosticsAuthRequired?: boolean;
    error?: string;
  } | null;
  execd: ExecdDiagnosticsSnapshot;
  systemdDrift?: SystemdDriftReport | null;
}): string {
  const fmtMb = (b: number) => `${(b / (1024 * 1024)).toFixed(1)}MiB`;
  const lines: string[] = [`Leaf Diagnostics (${new Date(report.ts).toISOString()})`];
  if (report.kernel.available && report.kernel.metrics) {
    const m = report.kernel.metrics as Record<string, any>;
    const sched = m.scheduler ?? {};
    const gc = m.groupCommit ?? {};
    const wal = m.walCheckpoint ?? {};
    lines.push(`kernel: OK (${report.kernel.latencyMs}ms) req=${m.requestsHandled ?? 0} conns=${m.activeConnections ?? 0} seq=${m.latestSyncSeq ?? 0}`);
    lines.push(`  scheduler: activeTurns=${sched.activeTurns ?? 0} draining=${Boolean(sched.draining)} quarantined=${sched.quarantinedActors ?? 0} circuitOpen=${Boolean(sched.providerCircuitOpen)} halted=[${(sched.haltedEngines ?? []).join(',')}]`);
    lines.push(`  sqlite-write: batches=${gc.totalBatches ?? 0} ops=${gc.totalOps ?? 0} avgBatch=${Number(gc.avgBatchSize ?? 0).toFixed(1)} walRuns=${wal.runs ?? 0}/${wal.truncateRuns ?? 0}`);
    const metricNodes =
      m.nodes && typeof m.nodes === 'object' && !Array.isArray(m.nodes)
        ? (m.nodes as KernelNodesSummary)
        : null;
    const nodesSummary = report.kernel.nodesSummary ?? metricNodes;
    if (nodesSummary) {
      lines.push(`  nodes: total=${nodesSummary.totalNodes ?? 0} online=${nodesSummary.onlineNodes ?? 0} draining=${nodesSummary.drainingNodes ?? 0} leases(active=${nodesSummary.activeWorktreeLeases ?? 0}, waiting=${nodesSummary.waitingNodeLeases ?? 0})`);
    } else if (report.kernel.nodes.length > 0) {
      lines.push(`  nodes: ${report.kernel.nodes.length} node(s) registered`);
    }
  } else {
    lines.push(`kernel: UNAVAILABLE (${report.kernel.error ?? 'unreachable'}) [${report.kernel.socketPath}]`);
  }
  if (report.gateway) {
    if (report.gateway.available && report.gateway.data) {
      const gw = report.gateway.data.gateway;
      lines.push(`gateway: OK (${report.gateway.latencyMs}ms) pid=${gw.pid} up=${gw.uptimeSec}s rss=${fmtMb(gw.memory.rssBytes)} heap=${fmtMb(gw.memory.heapUsedBytes)}`);
      lines.push(`  cache: entries=${gw.cache.entries} syncFrames=${gw.cache.syncFrameEntries} sse(sync=${gw.cache.syncSubscribers}, feed=${gw.cache.feedSubscribers}) slowRecent=${gw.recentSlowRequests.length}`);
      const gwRunner = report.gateway.data.runner;
      if (
        gwRunner &&
        (typeof gwRunner.pid === 'number' ||
          gwRunner.memory ||
          gwRunner.eventLoopDelay ||
          typeof gwRunner.activeWarmSessions === 'number')
      ) {
        const parts: string[] = [];
        if (typeof gwRunner.pid === 'number') parts.push(`pid=${gwRunner.pid}`);
        if (gwRunner.memory) {
          parts.push(`rss=${fmtMb(gwRunner.memory.rssBytes)} heap=${fmtMb(gwRunner.memory.heapUsedBytes)}`);
        }
        if (typeof gwRunner.activeWarmSessions === 'number') {
          parts.push(`warmSessions=${gwRunner.activeWarmSessions}`);
        }
        if (gwRunner.eventLoopDelay) {
          parts.push(`el(p95=${gwRunner.eventLoopDelay.p95Ms}ms, max=${gwRunner.eventLoopDelay.maxMs}ms)`);
        }
        if (Array.isArray(gwRunner.processes) && gwRunner.processes.length > 1) {
          parts.push(`procs=${gwRunner.processes.length}`);
        }
        lines.push(`  runner: ${parts.join(' ')}`);
      }
      if (!report.kernel.available) {
        const remoteSummary =
          gwRunner?.nodesSummary && typeof gwRunner.nodesSummary === 'object' && !Array.isArray(gwRunner.nodesSummary)
            ? gwRunner.nodesSummary
            : null;
        if (remoteSummary) {
          lines.push(`  nodes: total=${remoteSummary.totalNodes ?? 0} online=${remoteSummary.onlineNodes ?? 0} draining=${remoteSummary.drainingNodes ?? 0} leases(active=${remoteSummary.activeWorktreeLeases ?? 0}, waiting=${remoteSummary.waitingNodeLeases ?? 0})`);
        } else if (Array.isArray(gwRunner?.nodes) && gwRunner.nodes.length > 0) {
          lines.push(`  nodes: ${gwRunner.nodes.length} node(s) registered`);
        }
      }
    } else if (report.gateway.available) {
      const h = report.gateway.health;
      const { state: healthState, statusLabel } = classifyGatewayHealthz(h);
      const pidPart = typeof h?.pid === 'number' && Number.isFinite(h.pid) ? ` pid=${h.pid}` : '';
      const upPart =
        typeof h?.uptimeMs === 'number' && Number.isFinite(h.uptimeMs)
          ? ` up=${Math.floor(h.uptimeMs / 1000)}s`
          : typeof h?.uptimeSec === 'number' && Number.isFinite(h.uptimeSec)
            ? ` up=${Math.floor(h.uptimeSec)}s`
            : '';
      const fallbackName = report.gateway.fallback ?? 'healthz';
      if (report.gateway.diagnosticsAuthRequired) {
        const httpStatus = report.gateway.status ?? 200;
        if (healthState === 'degraded') {
          lines.push(
            `gateway: DEGRADED (healthz ${httpStatus} status=${statusLabel}; detailed diagnostics require coordinator auth) (${report.gateway.latencyMs}ms)${pidPart}${upPart} [${report.gateway.url}]`,
          );
        } else if (healthState === 'unknown') {
          const detail = h ? `unrecognized /healthz ${httpStatus}` : `non-JSON /healthz ${httpStatus}`;
          lines.push(
            `gateway: UNKNOWN (${detail}; detailed diagnostics require coordinator auth) (${report.gateway.latencyMs}ms)${pidPart}${upPart} health=unknown [${report.gateway.url}]`,
          );
        } else {
          lines.push(
            `gateway: OK (healthz ${httpStatus}; detailed diagnostics require coordinator auth) (${report.gateway.latencyMs}ms)${pidPart}${upPart} [${report.gateway.url}]`,
          );
        }
      } else if (healthState === 'degraded') {
        lines.push(
          `gateway: DEGRADED (${report.gateway.latencyMs}ms) via ${fallbackName} status=${statusLabel}${pidPart}${upPart} [${report.gateway.url}]`,
        );
      } else if (healthState === 'unknown') {
        lines.push(
          `gateway: UNKNOWN (${report.gateway.latencyMs}ms) via ${fallbackName}${pidPart}${upPart} health=unknown [${report.gateway.url}]`,
        );
      } else {
        lines.push(
          `gateway: OK (${report.gateway.latencyMs}ms) via ${fallbackName}${pidPart}${upPart} [${report.gateway.url}]`,
        );
      }
    } else {
      lines.push(`gateway: UNAVAILABLE (${report.gateway.error ?? 'unreachable'}) [${report.gateway.url}]`);
    }
  }
  if (report.execd.available && report.execd.ping) {
    const ping = report.execd.ping;
    const extras: string[] = [];
    if (ping.memory) {
      extras.push(`rss=${fmtMb(ping.memory.rssBytes)} heap=${fmtMb(ping.memory.heapUsedBytes)}`);
    }
    if (ping.activeBackgroundTasks) {
      extras.push(`bg=${ping.activeBackgroundTasks.active}/${ping.activeBackgroundTasks.max}`);
    }
    if (typeof ping.activeSandboxCount === 'number') {
      extras.push(`sandboxes=${ping.activeSandboxCount}`);
    }
    if (ping.eventLoopDelay) {
      extras.push(`el(p95=${ping.eventLoopDelay.p95Ms}ms, max=${ping.eventLoopDelay.maxMs}ms)`);
    }
    const extraSuffix = extras.length > 0 ? ` ${extras.join(' ')}` : '';
    lines.push(`execd: OK (${report.execd.latencyMs ?? 0}ms) pid=${ping.pid ?? '-'} uptimeMs=${ping.uptimeMs ?? '-'}${extraSuffix}`);
  } else {
    lines.push(`execd: ${report.execd.configured ? 'UNAVAILABLE' : 'NOT_CONFIGURED'} (${report.execd.error ?? 'unavailable'})`);
  }
  if (report.systemdDrift) {
    lines.push(...formatSystemdDriftLines(report.systemdDrift));
  }
  return lines.join('\n');
}

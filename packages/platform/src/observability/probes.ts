// NDJSON IPC probes for Kernel and Execd diagnostics, live Runner diagnostics sidecar
// readers, and Gateway HTTP `/api/diagnostics` client query.

import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { StringDecoder } from 'node:string_decoder';
import { resolveIpcClientAddress } from '../ipc-bind.ts';
import { isWindowsNamedPipe } from '../ipc-endpoint.ts';
import type { EventLoopDelaySnapshot } from '../latency-metrics.ts';
import { roundDurationMs } from '../observability-http.ts';
import { MAX_LOCAL_RUNTIME_STATE_BYTES, isRuntimeOwnerAlive } from './local-runtime.ts';
import type {
  DaemonMemorySnapshot,
  ExecdActiveBackgroundTasksSnapshot,
  ExecdDiagnosticsSnapshot,
  ExecdPingSnapshot,
  GatewayDiagnosticsSnapshot,
  KernelDiagnosticsSnapshot,
  KernelNodesSummary,
  QueryKernelDiagnosticsOptions,
  RunnerProcessDiagnosticsSnapshot,
} from './types.ts';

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

export function parseRunnerProcessDiagnosticsSnapshot(raw: unknown): RunnerProcessDiagnosticsSnapshot | undefined {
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

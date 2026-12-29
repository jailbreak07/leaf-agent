import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { errorMessage, stripUtf8Bom } from '../../cli-output.ts';
import { KernelClient } from '../kernel-client.ts';
import {
  buildObservabilityPullSummary,
  checkSystemdUnitDrift,
  redactSecrets,
  roundDurationMs,
  writeAtomicPrivateFileSync,
  type SystemdDriftReport,
} from '../../../../platform/src/index.ts';
import {
  DEFAULT_LOCAL_GATEWAY_URL,
  classifyGatewayHealthz,
  formatDiagnosticsSummary,
  probeExecdDiagnostics,
  queryGatewayDiagnosticsHttp,
  queryKernelDiagnostics,
  resolveDiagGatewayUrl,
  type ExecdDiagnosticsSnapshot,
  type GatewayDiagnosticsSnapshot,
  type GatewayHealthzState,
} from '../../../../platform/src/observability.ts';
import {
  assertAllowedFlags,
  getBoolFlag,
  getIntFlag,
  getStringFlag,
  parseCliArgs,
  requireOptionalStringFlag,
  writeOutput,
  type CtxEnv,
} from '../env.ts';
import { HOST_OPS_HELP_HINT } from '../oss-boundary.ts';

const DIAG_HELP = `Usage: ctx status --diag [options] [--summary] [--json]
  Read-only runtime diagnostics across leaf-kernel, gateway, and execd.
  ${HOST_OPS_HELP_HINT}

Options:
  --gateway URL           Optional Gateway base URL to query /api/diagnostics
  --token TOKEN           Optional Bearer token for authenticated Gateway /api/diagnostics
  --execd SOCK            Optional execd Unix socket path (defaults to LEAF_EXECD_SOCK)
  --timeout MS            Per-probe timeout in milliseconds (default: 2000)
  --summary               Emit deterministic <=30-line zero-token Pull summary
  --baseline PATH         Optional prior diagnostics JSON snapshot for regression deltas
  --save-snapshot PATH    Write current diagnostics JSON atomically for future comparison
  --refresh               Bypass Kernel 15s selfAudit cache and recompute fresh
  --json                  Emit structured JSON output
`;

export { DEFAULT_LOCAL_GATEWAY_URL };

function resolveDiagDataDir(ctxEnv: CtxEnv): string | undefined {
  const env = ctxEnv.rawEnv;
  if (env.LEAF_DATA_DIR?.trim()) return path.resolve(ctxEnv.cwd, env.LEAF_DATA_DIR.trim());
  if (env.LEAF_STATE_DB?.trim()) return path.dirname(path.resolve(ctxEnv.cwd, env.LEAF_STATE_DB.trim()));
  if (ctxEnv.hasCtxProxy) return undefined;
  return ctxEnv.dataDir ?? (ctxEnv.stateDbPath ? path.dirname(ctxEnv.stateDbPath) : undefined);
}

export function resolveGatewayUrl(
  parsedGateway: string | undefined,
  env: NodeJS.ProcessEnv,
  opts: { dataDir?: string | null } = {},
): string {
  return resolveDiagGatewayUrl({
    explicitGatewayUrl: parsedGateway,
    env,
    dataDir: opts.dataDir,
    defaultUrl: DEFAULT_LOCAL_GATEWAY_URL,
  });
}

type DiagGatewaySnapshot = {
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
  diagnosticsStatus?: number;
  error?: string;
};

const MAX_HEALTHZ_RESPONSE_BYTES = 256 * 1024;

async function readBoundedHealthzJson(res: Response, maxBytes: number): Promise<unknown> {
  const cl = Number(res.headers.get('content-length'));
  if (res.headers.get('content-length') !== null && Number.isFinite(cl) && cl > maxBytes) {
    await res.body?.cancel().catch(() => {});
    throw new Error('healthz_response_too_large');
  }
  if (!res.body) return JSON.parse(await res.text());
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error('healthz_response_too_large');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const text = Buffer.concat(chunks, totalBytes).toString('utf8').trim();
  return text ? JSON.parse(text) : undefined;
}

function extractSafeHealthzFields(raw: unknown): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const safe: Record<string, unknown> = {};
  if (typeof obj.ok === 'boolean') safe.ok = obj.ok;
  if (typeof obj.status === 'string') {
    const cleaned = obj.status.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 64);
    if (cleaned) safe.status = cleaned;
  }
  if (typeof obj.pid === 'number' && Number.isFinite(obj.pid)) safe.pid = obj.pid;
  if (typeof obj.uptimeMs === 'number' && Number.isFinite(obj.uptimeMs)) safe.uptimeMs = obj.uptimeMs;
  if (typeof obj.uptimeSec === 'number' && Number.isFinite(obj.uptimeSec)) safe.uptimeSec = obj.uptimeSec;
  if (typeof obj.build === 'string') {
    const cleaned = obj.build.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 64);
    if (cleaned) safe.build = cleaned;
  }
  return Object.keys(safe).length > 0 ? safe : undefined;
}

async function probeGatewayHealthzFallback(
  baseUrl: string,
  prior: DiagGatewaySnapshot,
  timeoutMs: number,
): Promise<DiagGatewaySnapshot> {
  const healthUrl = `${baseUrl.replace(/\/+$/, '')}/healthz`;
  const priorStatus = prior.status ?? 401;
  const t0 = performance.now();
  try {
    const healthRes = await fetch(healthUrl, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    const latencyMs = roundDurationMs(performance.now() - t0);
    if (healthRes.ok) {
      let health: Record<string, unknown> | undefined;
      try {
        const raw = await readBoundedHealthzJson(healthRes, MAX_HEALTHZ_RESPONSE_BYTES);
        health = extractSafeHealthzFields(raw);
      } catch (bodyErr) {
        if (bodyErr instanceof Error && bodyErr.message === 'healthz_response_too_large') {
          return {
            ...prior,
            available: false,
            error: `HTTP ${priorStatus} (healthz fallback failed: response_too_large)`,
          };
        }
      }
      return {
        available: true,
        url: healthUrl,
        status: healthRes.status,
        latencyMs,
        fallback: 'healthz',
        diagnosticsAuthRequired: true,
        diagnosticsStatus: priorStatus,
        ...(health ? { health } : {}),
      };
    }
    await healthRes.body?.cancel().catch(() => {});
    return {
      ...prior,
      available: false,
      error: `HTTP ${priorStatus} (healthz fallback: HTTP ${healthRes.status})`,
    };
  } catch (err) {
    return {
      ...prior,
      available: false,
      error: redactSecrets(
        `HTTP ${priorStatus} (healthz fallback failed: ${errorMessage(err)})`,
      ),
    };
  }
}

interface KernelSystemDiagnosticsResponse {
  gateway?: DiagGatewaySnapshot & { skipped?: boolean };
  execd?: ExecdDiagnosticsSnapshot & { skipped?: boolean };
  selfAudit?: Record<string, unknown>;
  systemdDrift?: SystemdDriftReport;
}

async function querySystemDiagnosticsViaKernel(
  socketPath: string,
  actorId: string,
  gatewayUrl: string | undefined,
  timeoutMs: number,
  opts: { probeGateway?: boolean; probeExecd?: boolean; probeSystemd?: boolean; refresh?: boolean; authToken?: string | null } = {},
): Promise<KernelSystemDiagnosticsResponse | null> {
  const client = new KernelClient(socketPath, { authToken: opts.authToken ?? null });
  let timer: NodeJS.Timeout | undefined;
  try {
    const rpcPromise = (async () => {
      await client.connect();
      return await client.request<KernelSystemDiagnosticsResponse>({
        op: 'system.diagnostics',
        actorId,
        ...(gatewayUrl ? { gatewayUrl } : {}),
        timeoutMs,
        ...(opts.probeGateway !== undefined ? { probeGateway: opts.probeGateway } : {}),
        ...(opts.probeExecd !== undefined ? { probeExecd: opts.probeExecd } : {}),
        ...(opts.probeSystemd !== undefined ? { probeSystemd: opts.probeSystemd } : {}),
        ...(opts.refresh ? { refresh: true } : {}),
      });
    })().catch(() => null);
    const timeoutPromise = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), Math.max(1500, timeoutMs * 2 + 500));
      timer.unref?.();
    });
    return await Promise.race([rpcPromise, timeoutPromise]);
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
    await client.close().catch(() => {});
  }
}

export function formatConsoleRumLines(raw: unknown): string[] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [];
  const rum = raw as Record<string, any>;
  const batches = typeof rum.batchesReceived === 'number' && Number.isFinite(rum.batchesReceived) ? rum.batchesReceived : 0;
  if (batches <= 0) return [];
  const ttfb = rum.coldBoot?.ttfbMs ?? {};
  const load = rum.coldBoot?.loadMs ?? {};
  const lcp = rum.lcpMs ?? {};
  const inp = rum.inpMs ?? {};
  const lt = rum.longTasks ?? {};
  const sse = rum.sseDisconnects ?? {};
  const errs = rum.clientErrors ?? {};
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  const isObj = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
  const cleanStr = (v: unknown, fallback: string) => String(v ?? fallback).replace(/[\r\n]+/g, ' ').trim() || fallback;
  const lines: string[] = [
    `console_rum: batches=${batches} boot(ttfb=${n(ttfb.p50)}/${n(ttfb.p95)}ms load=${n(load.p50)}/${n(load.p95)}ms) lcp(p95=${n(lcp.p95)}ms) inp(p95=${n(inp.p95)}ms) longTasks=${n(lt.count)}(max=${n(lt.maxDurationMs)}ms) sseDisc=${n(sse.count)}(reconnP95=${n(sse.reconnectMs?.p95)}ms) errors=${n(errs.total)}`,
  ];
  const routes = Array.isArray(rum.apiByRoute?.routes) ? (rum.apiByRoute.routes as unknown[]).filter(isObj).slice(0, 3) : [];
  if (routes.length > 0) {
    const items = routes.map(
      (r) => `${cleanStr(r.route, '_other')}(n=${n(r.count)} cli=${n(r.clientP50Ms)}/${n(r.clientP95Ms)}ms srv=${n(r.serverTotalP50Ms)}/${n(r.serverTotalP95Ms)}ms net=${n(r.networkOverheadP50Ms)}/${n(r.networkOverheadP95Ms)}ms)`,
    );
    lines.push(`  api_top: ${items.join(', ')}`);
  }
  const ux = isObj(rum.ux) ? (rum.ux as Record<string, any>) : null;
  if (ux) {
    const uxParts: string[] = [];
    for (const [label, hist] of [
      ['artifact.open', ux.artifactOpenMs],
      ['issue.switch', ux.issueSwitchMs],
      ['bootstrap', ux.bootstrapMs],
    ] as const) {
      if (isObj(hist) && n(hist.count) > 0) {
        uxParts.push(`${label}(n=${n(hist.count)} p50=${n(hist.p50)}/p95=${n(hist.p95)}ms max=${n(hist.maxMs)}ms)`);
      }
    }
    if (uxParts.length > 0) {
      const slowCount = Array.isArray(ux.recentSlow) ? ux.recentSlow.length : 0;
      lines.push(`  ux: ${uxParts.join(', ')}${slowCount > 0 ? ` slow=${slowCount}` : ''}`);
    }
  }
  const topErrs = Array.isArray(errs.top) ? (errs.top as unknown[]).filter(isObj).slice(0, 2) : [];
  if (topErrs.length > 0) {
    lines.push(`  err_top: ${topErrs.map((e) => `${cleanStr(e.fingerprint, 'unknown')}(${n(e.count)})`).join(', ')}`);
  }
  return lines.map((line) => line.replace(/[\r\n]+/g, ' '));
}

export function formatTurnTelemetryLines(raw: unknown): string[] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [];
  const tel = raw as Record<string, any>;
  const w1 = tel.window1h && typeof tel.window1h === 'object' ? tel.window1h : null;
  const w24 = tel.window24h && typeof tel.window24h === 'object' ? tel.window24h : null;
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  const fmtMs = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? `${Math.round(v)}` : '-');
  const fmtPct = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? `${Math.round(v * 1000) / 10}%` : '0%');
  const cleanStr = (v: unknown, fallback: string) => String(v ?? fallback).replace(/[\r\n]+/g, ' ').trim() || fallback;
  const count24 = n(w24?.turnCount);
  const count1 = n(w1?.turnCount);
  if (count24 <= 0 && count1 <= 0) return [];

  const primary = count24 > 0 ? w24 : w1;
  const winLabel = count24 > 0 ? '24h' : '1h';
  const lat = primary?.latencyMs ?? {};
  const tok = primary?.tokens ?? {};
  const roles = tok.byRole ?? {};
  const f1 = w1?.faults ?? {};
  const f24 = w24?.faults ?? {};

  const lines: string[] = [
    `turn_telemetry(${winLabel}): turns=${n(primary?.turnCount)} wall=${fmtMs(lat.turnWallMs?.p50)}/${fmtMs(lat.turnWallMs?.p95)}ms ttft=${fmtMs(lat.llmTtftMs?.p50)}/${fmtMs(lat.llmTtftMs?.p95)}ms spawn(p95)=${fmtMs(lat.harnessSpawnMs?.p95)}ms tool(p95)=${fmtMs(lat.toolExecMs?.p95)}ms wait(p95)=${fmtMs(lat.inboxQueueWaitMs?.p95)}ms`,
    `  tokens(${winLabel}): in=${n(tok.input)} cacheRead=${n(tok.cacheRead)}(hit=${fmtPct(tok.weightedCacheHitRate)}) out=${n(tok.output)} roles(root=${n(roles.root?.turnCount)} proj=${n(roles.project?.turnCount)} del=${n(roles.delegate?.turnCount)})`,
  ];

  const primaryFaults = primary?.faults ?? f24;
  const errEntries =
    primaryFaults.byErrorCode && typeof primaryFaults.byErrorCode === 'object' && !Array.isArray(primaryFaults.byErrorCode)
      ? Object.entries(primaryFaults.byErrorCode as Record<string, unknown>)
          .filter(([, c]) => typeof c === 'number' && Number.isFinite(c) && c > 0)
          .slice(0, 3)
          .map(([k, c]) => `${cleanStr(k, 'unknown')}(${n(c)})`)
      : [];
  const hasFaultsOrTrunc =
    n(f1.nonZeroExitCount) > 0 ||
    n(f24.nonZeroExitCount) > 0 ||
    n(f1.alreadyActiveCount) > 0 ||
    n(f24.alreadyActiveCount) > 0 ||
    n(f1.timeoutCount) > 0 ||
    n(f24.timeoutCount) > 0 ||
    n(w1?.promptTruncationCount) > 0 ||
    n(w24?.promptTruncationCount) > 0 ||
    errEntries.length > 0;
  if (hasFaultsOrTrunc) {
    lines.push(
      `  faults(1h/24h): nonZero=${n(f1.nonZeroExitCount)}/${n(f24.nonZeroExitCount)}(${fmtPct(f1.nonZeroExitRate)}/${fmtPct(f24.nonZeroExitRate)}) alreadyActive=${n(f1.alreadyActiveCount)}/${n(f24.alreadyActiveCount)} timeout=${n(f1.timeoutCount)}/${n(f24.timeoutCount)} trunc=${n(w1?.promptTruncationCount)}/${n(w24?.promptTruncationCount)}${errEntries.length > 0 ? ` top=${errEntries.join(',')}` : ''}`,
    );
  }
  return lines.map((line) => line.replace(/[\r\n]+/g, ' '));
}

function metricObject(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
}

function metricNumber(raw: unknown): number {
  return typeof raw === 'number' && Number.isFinite(raw) ? Math.max(0, Math.round(raw)) : 0;
}

function metricReason(raw: unknown): string {
  return typeof raw === 'string' && /^[a-z_]{1,32}$/.test(raw) ? raw : 'unknown';
}

export function formatConnectionExperienceLines(connectionsRaw: unknown, experienceRaw: unknown): string[] {
  const connections = metricObject(connectionsRaw);
  const experience = metricObject(experienceRaw);
  const lines: string[] = [];
  const n = metricNumber;
  const transport = (label: string, raw: unknown) => {
    if (!raw) return `${label}(unavailable)`;
    const stats = metricObject(raw);
    const gaps = metricObject(stats.reconnectGaps);
    const last = metricObject(stats.lastDisconnect);
    const counts = metricObject(stats.reasons);
    const reasons = Object.keys(counts).filter(key => n(counts[key])).map(key => `${metricReason(key)}=${n(counts[key])}`);
    return `${label}(active=${n(stats.active)} disconnects=${n(stats.totalDisconnects)} rejected=${n(stats.rejected)}` +
      ` gap<5s=${n(gaps.silent_under_5s)} gap>=5s=${n(gaps.visible_over_5s)}` +
      (reasons.length ? ` reasons(${reasons.join(',')})` : '') +
      (last.at ? ` last=${metricReason(last.reason)}@${n(last.at)}` : '') + ')';
  };
  if (connections.sse || connections.nodeWs) {
    lines.push(`connections: ${transport('sse', connections.sse)} ${transport('nodeWs', connections.nodeWs)}`);
  }
  const incident = (key: string) => {
    const data = metricObject(experience[key]);
    return data.cause ? ` ${key}=${metricReason(data.cause)} server=${metricReason(metricObject(data.server).reason)}` : '';
  };
  if (experience.visibleBanners !== undefined) {
    lines.push(`client_experience: banners=${n(experience.visibleBanners)} uiErrors=${n(experience.uiErrors)}` +
      ` slowBootstrap=${n(experience.slowBootstrap)} slowSync=${n(experience.slowSync)}` +
      incident('lastBanner') + incident('lastDisconnect'));
  }
  return lines;
}

export function formatTurnPhaseLines(raw: unknown): string[] {
  const value = metricObject(raw);
  const lines: string[] = [];
  const n = metricNumber;
  for (const [label, source] of [['1h', value.window1h], ['lifetime', value.lifetime]] as const) {
    const group = metricObject(source);
    const count = n(metricObject(group.totalMs).count);
    if (!count) continue;
    const phases = ['queueWait', 'harnessSpawn', 'llmTtft', 'toolExec', 'total'].map(name => {
      const phase = metricObject(group[name + 'Ms']);
      return name + '=' + (n(phase.count) ? `${n(phase.p50)}/${n(phase.p95)}/${n(phase.max)}ms` : 'n/a');
    });
    lines.push(`turn_phases(${label}): n=${count} p50/p95/max ${phases.join(' ')}`);
  }
  if (lines.length && Array.isArray(value.recent)) {
    const latest = metricObject(value.recent[0]);
    lines[0] += ` slowOrRetry=${value.recent.length}` +
      (latest.outcome ? ` last=${metricReason(latest.outcome)}` : '') +
      (latest.retryReason ? ` reason=${metricReason(latest.retryReason)}` : '');
  }
  return lines;
}

function formatCompactBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)}KB`;
  return `${bytes}B`;
}

export function formatSelfAuditLines(raw: unknown): string[] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [];
  const audit = raw as Record<string, any>;
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  const isObj = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
  const clean = (v: unknown, fallback = ''): string =>
    String(v ?? fallback).replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim() || fallback;
  const lines: string[] = [];

  const checks = Array.isArray(audit.invariants?.checks)
    ? (audit.invariants.checks as unknown[]).filter(isObj)
    : [];
  if (checks.length > 0) {
    const violated = checks.filter((c) => c.status === 'violation');
    const okCount = checks.filter((c) => c.status === 'ok').length;
    const skippedCount = checks.filter((c) => c.status === 'skipped').length;
    if (violated.length === 0) {
      const skipSuffix = skippedCount > 0 ? `, skipped=${skippedCount}` : '';
      lines.push(`invariants: OK (${okCount}/${checks.length}${skipSuffix})`);
    } else {
      const details = violated.map((c) => {
        const law = clean(c.law, 'unknown');
        const summary = clean(c.summary);
        const brief = summary.length > 80 ? `${summary.slice(0, 77)}...` : summary;
        return brief ? `${law}(${brief})` : `${law}(${n(c.count)})`;
      });
      lines.push(`invariants: VIOLATION (${details.join('; ')})`);
    }
  }

  const friction = isObj(audit.frictionDigest) ? (audit.frictionDigest as Record<string, any>) : null;
  if (friction) {
    const ctxClusters = Array.isArray(friction.ctxErrorClusters)
      ? (friction.ctxErrorClusters as unknown[]).filter(isObj)
      : [];
    const toolClusters = Array.isArray(friction.toolErrorClusters)
      ? (friction.toolErrorClusters as unknown[]).filter(isObj)
      : [];
    const ctxErrCount = ctxClusters.reduce((acc, c) => acc + n(c.count), 0);
    const toolErrCount = toolClusters.reduce((acc, c) => acc + n(c.count), 0);
    const sqlTotal = n(friction.ctxSql?.totalCalls);
    const sqlErr = n(friction.ctxSql?.errorCalls);
    const bloat = isObj(friction.contextBloat) ? (friction.contextBloat as Record<string, any>) : {};
    const dbHealth = isObj(audit.dbHealth) ? (audit.dbHealth as Record<string, unknown>) : null;

    const bloatParts: string[] = [];
    const highCompacts = Array.isArray(bloat.highCompacts) ? bloat.highCompacts.length : 0;
    const largeViews = Array.isArray(bloat.largeActiveViews) ? bloat.largeActiveViews.length : 0;
    const oversizedMeta = Array.isArray(bloat.oversizedMeta) ? bloat.oversizedMeta.length : 0;
    const metaGt32k = dbHealth ? n(dbHealth.oversizedMetaRowsGt32k) : 0;
    const activeViewsGt100k = dbHealth ? n(dbHealth.activeViewsGt100k) : 0;
    if (highCompacts > 0) bloatParts.push(`compacts=${highCompacts}`);
    if (largeViews > 0) bloatParts.push(`views>100k=${largeViews}`);
    else if (activeViewsGt100k > 0) bloatParts.push(`views>100k=${activeViewsGt100k}`);
    if (oversizedMeta > 0) bloatParts.push(`meta>100KB=${oversizedMeta}`);
    else if (metaGt32k > 0) bloatParts.push(`meta>32KB=${metaGt32k}`);
    const bloatSummary = bloatParts.length > 0 ? bloatParts.join(',') : 'none';
    const walPart =
      dbHealth && typeof dbHealth.walBytes === 'number' && Number.isFinite(dbHealth.walBytes)
        ? ` wal=${formatCompactBytes(dbHealth.walBytes)}`
        : '';
    lines.push(
      `friction(7d): ctx_errors=${ctxErrCount} sql_workarounds=${sqlTotal}(err=${sqlErr}) tool_failures=${toolErrCount} bloat=${bloatSummary}${walPart}`,
    );
  }

  return lines.map((line) => line.replace(/[\r\n]+/g, ' '));
}

export function formatNodeDispatchLine(raw: unknown): string | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const nd = raw as Record<string, unknown>;
  if (typeof nd.mode !== 'string') return null;
  const mode = nd.mode.replace(/[\r\n\t]+/g, ' ').trim();
  if (!mode) return null;
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  return `  node_dispatch: mode=${mode} running=${Boolean(nd.running)} dispatched=${n(nd.dispatchedCount)} inFlight=${n(nd.inFlightCount)} failed=${n(nd.failedDispatchCount)} backoff=${n(nd.backedOffActors)}`;
}

const DIAG_FLAGS = new Set([
  'help', 'json', 'summary', 'refresh', 'gateway', 'token', 'execd', 'timeout', 'baseline', 'save-snapshot',
]);

export async function cmdDiag(argv: string[], ctxEnv: CtxEnv): Promise<number> {
  const parsed = parseCliArgs(argv, { booleanFlags: ['summary', 'refresh'] });
  if (getBoolFlag(parsed, 'help')) {
    process.stdout.write(DIAG_HELP);
    return 0;
  }
  assertAllowedFlags(parsed, DIAG_FLAGS, 'ctx status --diag', DIAG_HELP.trim());
  if (parsed.positionals.length > 0) {
    throw new Error(`Unexpected argument ${JSON.stringify(parsed.positionals[0])} for "ctx status --diag".`);
  }

  const asJson = getBoolFlag(parsed, 'json');
  const asSummary = getBoolFlag(parsed, 'summary');
  const refresh = getBoolFlag(parsed, 'refresh');
  const rawBaseline = getStringFlag(parsed, 'baseline')?.trim();
  if (parsed.flags.has('baseline') && !rawBaseline) {
    process.stderr.write('ctx status --diag: --baseline requires a non-empty path value\n');
    return 1;
  }
  if (rawBaseline && !asSummary) {
    throw new Error(
      '--baseline requires --summary on "ctx status --diag" (regression deltas are only computed in --summary output).',
    );
  }
  const rawSaveSnapshot = getStringFlag(parsed, 'save-snapshot')?.trim();
  if (parsed.flags.has('save-snapshot') && !rawSaveSnapshot) {
    process.stderr.write('ctx status --diag: --save-snapshot requires a non-empty path value\n');
    return 1;
  }
  if (parsed.danglingFlags?.has('timeout') || parsed.flags.get('timeout') === true) {
    throw new Error('Missing value for --timeout on "ctx status --diag". Expected positive integer milliseconds.');
  }
  const rawTimeoutMs = getIntFlag(parsed, 'timeout');
  if (rawTimeoutMs !== undefined && rawTimeoutMs <= 0) {
    throw new Error(`Invalid --timeout value (${rawTimeoutMs}) on "ctx status --diag". Expected positive integer > 0.`);
  }
  const timeoutMs = rawTimeoutMs !== undefined ? Math.max(100, rawTimeoutMs) : 2000;
  const explicitGatewayFlag = requireOptionalStringFlag(parsed, ['gateway'], '--gateway')?.trim();
  const gatewayUrl = resolveGatewayUrl(explicitGatewayFlag, ctxEnv.rawEnv, {
    dataDir: resolveDiagDataDir(ctxEnv),
  });
  const token =
    requireOptionalStringFlag(parsed, ['token'], '--token') ??
    ctxEnv.rawEnv.LEAF_GATEWAY_TOKEN?.trim() ??
    ctxEnv.rawEnv.LEAF_CONSOLE_TOKEN?.trim() ??
    ctxEnv.rawEnv.LEAF_AUTH_TOKEN?.trim() ??
    ctxEnv.rawEnv.LEAF_AUTH_PASSPHRASE?.trim() ??
    ctxEnv.rawEnv.LEAF_EDITOR_TOKEN?.trim() ??
    undefined;
  const execdSock = requireOptionalStringFlag(parsed, ['execd'], '--execd');

  let baselineDiag: unknown;
  if (rawBaseline) {
    const baselinePath = path.resolve(ctxEnv.cwd, rawBaseline);
    try {
      baselineDiag = JSON.parse(stripUtf8Bom(fs.readFileSync(baselinePath, 'utf8')));
    } catch (err) {
      process.stderr.write(`ctx status --diag: failed to read --baseline ${baselinePath}: ${errorMessage(err)}\n`);
      return 1;
    }
  }

  const [kernel, initialGateway, initialExecd] = await Promise.all([
    queryKernelDiagnostics(ctxEnv.socketPath, timeoutMs, {
      authToken: ctxEnv.hasCtxProxy ? null : (ctxEnv.rawEnv.LEAF_KERNEL_AUTH_TOKEN?.trim() || null),
    }),
    gatewayUrl
      ? queryGatewayDiagnosticsHttp(gatewayUrl, { token, timeoutMs })
      : Promise.resolve(null),
    probeExecdDiagnostics({
      ...(execdSock !== undefined ? { socketPath: execdSock } : {}),
      timeoutMs,
      env: ctxEnv.rawEnv,
    }),
  ]);

  let gateway: DiagGatewaySnapshot | null = initialGateway;
  let execd: ExecdDiagnosticsSnapshot = initialExecd;

  const needsGatewayFallback =
    gateway !== null &&
    !gateway.available &&
    (gateway.status === 401 || gateway.status === 403 || !token);
  const execdErr = execd.error ?? '';
  const isExecdAuthFailure = /auth|unauth|token/i.test(execdErr);
  const needsExecdFallback =
    !execd.available &&
    (isExecdAuthFailure ||
      (execd.configured && !ctxEnv.rawEnv.LEAF_EXECD_AUTH_TOKEN?.trim()) ||
      (!execd.configured && execdSock === undefined));

  let explicitGatewayOrigin: string | null = null;
  if (explicitGatewayFlag) {
    try {
      explicitGatewayOrigin = new URL(gatewayUrl).origin;
    } catch {
      explicitGatewayOrigin = null;
    }
  }

  const hasExplicitSystemdDirOverride = Boolean(
    ctxEnv.rawEnv.LEAF_SYSTEMD_RELEASE_DIR?.trim() || ctxEnv.rawEnv.LEAF_SYSTEMD_INSTALLED_DIR?.trim(),
  );

  let selfAudit: Record<string, unknown> | undefined;
  let hydratedSystemdDrift: SystemdDriftReport | undefined;
  if (kernel.available && ctxEnv.actorId) {
    // Never forward a caller-overridden --gateway origin to Kernel's privileged credential probe;
    // Kernel probes strictly its own canonical loopback gateway origin.
    const hydrated = await querySystemDiagnosticsViaKernel(
      ctxEnv.socketPath,
      ctxEnv.actorId,
      undefined,
      timeoutMs,
      {
        probeGateway: needsGatewayFallback,
        probeExecd: needsExecdFallback,
        probeSystemd: !hasExplicitSystemdDirOverride,
        ...(refresh ? { refresh: true } : {}),
        authToken: ctxEnv.hasCtxProxy ? null : (ctxEnv.rawEnv.LEAF_KERNEL_AUTH_TOKEN?.trim() || null),
      },
    );
    if (hydrated) {
      let hydratedGatewayMatchesExplicit = !explicitGatewayFlag;
      if (explicitGatewayFlag && explicitGatewayOrigin && hydrated.gateway?.url) {
        try {
          hydratedGatewayMatchesExplicit = new URL(hydrated.gateway.url).origin === explicitGatewayOrigin;
        } catch {
          hydratedGatewayMatchesExplicit = false;
        }
      }
      if (
        needsGatewayFallback &&
        hydratedGatewayMatchesExplicit &&
        hydrated.gateway &&
        !hydrated.gateway.skipped &&
        (hydrated.gateway.available || gateway?.status === 401 || gateway?.status === 403)
      ) {
        const priorAuthStatus =
          gateway?.status === 401 || gateway?.status === 403 ? gateway.status : undefined;
        const inferredAuthRequired = Boolean(
          hydrated.gateway.diagnosticsAuthRequired ||
            (hydrated.gateway.available &&
              !hydrated.gateway.data &&
              hydrated.gateway.fallback === 'healthz' &&
              priorAuthStatus !== undefined),
        );
        gateway = inferredAuthRequired
          ? {
              ...hydrated.gateway,
              diagnosticsAuthRequired: true,
              ...(hydrated.gateway.diagnosticsStatus !== undefined
                ? {}
                : priorAuthStatus !== undefined
                  ? { diagnosticsStatus: priorAuthStatus }
                  : {}),
            }
          : hydrated.gateway;
      }
      if (
        needsExecdFallback &&
        hydrated.execd &&
        !hydrated.execd.skipped &&
        (hydrated.execd.available || isExecdAuthFailure)
      ) {
        execd = hydrated.execd;
      }
      if (hydrated.selfAudit && typeof hydrated.selfAudit === 'object' && !Array.isArray(hydrated.selfAudit)) {
        selfAudit = hydrated.selfAudit;
      }
      if (
        !hasExplicitSystemdDirOverride &&
        hydrated.systemdDrift &&
        typeof hydrated.systemdDrift === 'object' &&
        !Array.isArray(hydrated.systemdDrift) &&
        typeof hydrated.systemdDrift.status === 'string'
      ) {
        hydratedSystemdDrift = hydrated.systemdDrift;
      }
    }
  }

  if (
    gateway &&
    !gateway.available &&
    (gateway.status === 401 || gateway.status === 403) &&
    gatewayUrl
  ) {
    gateway = await probeGatewayHealthzFallback(gatewayUrl, gateway, timeoutMs);
  }

  const gatewayHealth =
    gateway?.available && !gateway.data ? classifyGatewayHealthz(gateway.health) : null;
  if (gateway && gatewayHealth) {
    if (gatewayHealth.state === 'degraded') {
      gateway = { ...gateway, ok: false, degraded: true };
    } else if (gatewayHealth.state === 'unknown') {
      gateway = { ...gateway, ok: false, healthState: 'unknown' };
    } else {
      gateway = { ...gateway, ok: true };
    }
  }

  const systemdDrift = hydratedSystemdDrift ?? checkSystemdUnitDrift({ env: ctxEnv.rawEnv });

  const gatewayHealthy = Boolean(
    gateway?.available && (gateway.data || gatewayHealth?.state === 'ok'),
  );
  const report = {
    ok: Boolean((kernel.available || gatewayHealthy) && gatewayHealth?.state !== 'degraded'),
    ...(gatewayHealth?.state === 'degraded' ? { degraded: true } : {}),
    ts: Date.now(),
    kernel,
    gateway,
    execd,
    systemdDrift,
    ...(selfAudit ? { selfAudit } : {}),
  };

  if (rawSaveSnapshot) {
    const snapshotPath = path.resolve(ctxEnv.cwd, rawSaveSnapshot);
    try {
      writeAtomicPrivateFileSync(snapshotPath, `${JSON.stringify(report, null, 2)}\n`, {
        mode: 0o600,
        ensureDir: true,
      });
    } catch (err) {
      process.stderr.write(`ctx status --diag: failed to write --save-snapshot ${snapshotPath}: ${errorMessage(err)}\n`);
      return 1;
    }
  }

  let baseHumanText = asSummary
    ? buildObservabilityPullSummary(report, baselineDiag)
    : formatDiagnosticsSummary(report);
  if (asSummary && gateway?.available && !gateway.data && gatewayHealth) {
    const httpStatus = gateway.status ?? 200;
    let summaryLine: string | null = null;
    if (gateway.diagnosticsAuthRequired) {
      if (gatewayHealth.state === 'degraded') {
        summaryLine = `gateway /api/*: DEGRADED (healthz ${httpStatus} status=${gatewayHealth.statusLabel}; detailed diagnostics require coordinator auth)`;
      } else if (gatewayHealth.state === 'unknown') {
        const detail = gateway.health ? `unrecognized /healthz ${httpStatus}` : `non-JSON /healthz ${httpStatus}`;
        summaryLine = `gateway /api/*: UNKNOWN (${detail}; health=unknown; detailed diagnostics require coordinator auth)`;
      } else {
        summaryLine = `gateway /api/*: auth required (healthz ${httpStatus}; detailed diagnostics require coordinator auth)`;
      }
    } else if (gatewayHealth.state === 'degraded') {
      summaryLine = `gateway /api/*: DEGRADED (via ${gateway.fallback ?? 'healthz'} status=${gatewayHealth.statusLabel})`;
    } else if (gatewayHealth.state === 'unknown') {
      summaryLine = `gateway /api/*: UNKNOWN (via ${gateway.fallback ?? 'healthz'} health=unknown)`;
    } else {
      summaryLine = `gateway /api/*: ok (via ${gateway.fallback ?? 'healthz'} ${httpStatus}; detailed diagnostics unavailable)`;
    }
    if (summaryLine) {
      baseHumanText = baseHumanText.replace(/^gateway \/api\/\*: unavailable$/m, summaryLine);
    }
  }
  const gwData = gateway?.data as Record<string, unknown> | undefined;
  const nodeDispatchLine = formatNodeDispatchLine(gwData?.nodeDispatch);
  if (!asSummary && nodeDispatchLine) {
    const lines = baseHumanText.split('\n');
    const gwIdx = lines.findIndex((line) => line.startsWith('gateway: '));
    if (gwIdx !== -1) {
      let insertAt = gwIdx + 1;
      while (insertAt < lines.length && lines[insertAt]!.startsWith('  ')) insertAt += 1;
      lines.splice(insertAt, 0, nodeDispatchLine);
      baseHumanText = lines.join('\n');
    } else {
      baseHumanText = `${baseHumanText}\n${nodeDispatchLine}`;
    }
  }
  const rumLines = formatConsoleRumLines(gwData?.consoleRum)
    .map((line) => line.replace(/[\r\n]+/g, ' '));
  const turnTelemetryLines = formatTurnTelemetryLines(gwData?.turn_telemetry)
    .map((line) => line.replace(/[\r\n]+/g, ' '));
  const connectionLines = formatConnectionExperienceLines(gwData?.connections, gwData?.clientExperience);
  const kernelMetrics = kernel.metrics ?? metricObject(metricObject(gwData?.kernel).metrics);
  const turnPhaseLines = formatTurnPhaseLines(kernelMetrics.turnPhases);
  const lock = metricObject(kernelMetrics.writeLock);
  if (lock.count) {
    turnPhaseLines.push(`sqlite_begin: n=${metricNumber(lock.count)} p95=${metricNumber(lock.p95)}ms` +
      ` max=${metricNumber(lock.maxMs)}ms busy=${metricNumber(lock.busyErrors)}`);
  }
  const selfAuditLines = formatSelfAuditLines(selfAudit)
    .map((line) => line.replace(/[\r\n]+/g, ' '));
  const extraLines = [...connectionLines, ...turnPhaseLines, ...rumLines, ...turnTelemetryLines, ...selfAuditLines];
  const humanText = extraLines.length > 0
    ? (asSummary
        ? [...baseHumanText.split('\n'), ...extraLines].slice(0, 30).join('\n')
        : `${baseHumanText}\n${extraLines.join('\n')}`)
    : baseHumanText;
  writeOutput(report, asJson, humanText);
  return report.ok ? 0 : 1;
}

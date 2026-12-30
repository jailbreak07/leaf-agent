import {
  collectGatewayDiagnostics,
  getRecentSlowRequests,
  resolveSlowThresholdMs,
  type GatewayNodeDispatchSnapshot,
} from '../../../../platform/src/index.ts';
import {
  budgetDay,
  getWorkspaceBudgetInFlightCents,
  queryActorAggregateSummary,
  queryActorPage,
  queryTurnTelemetryDiagnostics,
  workspaceBudget,
} from '../../../../store/src/index.ts';
import { sendError, sendJson } from '../../auth.ts';
import {
  admitAuth,
  checkAuth,
  parseOptionalInt,
  type RouteRequest,
} from '../context.ts';
import { buildDiagnosticsExport } from '../diagnostics-export.ts';
import {
  buildMonitorSpendAsync,
  DEFAULT_SPEND_WINDOW,
  getMonitorSpendFreshnessToken,
  SPEND_WINDOWS,
} from '../monitor-spend.ts';
import { sendCachedJson } from '../response-cache.ts';
import { getSyncResponseCacheStats } from '../sync-and-sse.ts';
import { clientExperience, getConsoleRumSnapshot, sseMetrics } from '../telemetry-rum.ts';
import { readBudgetLimits } from '../workspace-budget.ts';
import { isOwnerSession } from './actor-lookup.ts';

const nodeDispatchProviderByStore = new WeakMap<object, () => GatewayNodeDispatchSnapshot | undefined>();
export function registerNodeDispatchMetricsProvider(store: object, fn: (() => GatewayNodeDispatchSnapshot | undefined) | null): void {
  if (fn) nodeDispatchProviderByStore.set(store, fn); else nodeDispatchProviderByStore.delete(store);
}

export async function handleMonitorAndDiagnosticsRoutes(r: RouteRequest, managedRuntime: boolean): Promise<boolean> {
  const { ctx, req, res, method, url, pathname } = r;

  if (method === 'GET' && pathname === '/api/monitor/spend') {
    if (!checkAuth(ctx, req, res, 'read')) return true;
    const rawWin = (url.searchParams.get('window') ?? '').trim().toLowerCase();
    const limits = readBudgetLimits(ctx);
    const winSpec = SPEND_WINDOWS.get(rawWin) ?? DEFAULT_SPEND_WINDOW;
    const now = Date.now();
    await sendCachedJson(
      ctx.store,
      res,
      `monitor:spend|${winSpec.id}`,
      async () => {
        const { subscriptionToday, ...spend } = await buildMonitorSpendAsync(ctx.store, winSpec, now);
        return { ...spend, budget: { ...workspaceBudget(ctx.store.db, limits, now), subscriptionToday } };
      },
      {
        req,
        domain: 'monitor',
        maxAgeMs: 5000,
        freshnessToken: JSON.stringify([
          getMonitorSpendFreshnessToken(ctx.store),
          limits,
          budgetDay(now),
          getWorkspaceBudgetInFlightCents(ctx.store.db, now),
        ]),
        ignoreDataVersion: true,
      },
    );
    return true;
  }

  if (method === 'GET' && pathname === '/api/diagnostics/perf') {
    const session = admitAuth(ctx, req, res, 'owner');
    if (!session) return true;
    const latSnap = ctx.latencyTracker?.snapshot(32) ?? {
      global: {
        count: 0, sumMs: 0, meanMs: 0, maxMs: 0, p50: 0, p95: 0, p99: 0,
        buckets: { '<=10ms': 0, '<=50ms': 0, '<=100ms': 0, '<=300ms': 0, '<=1s': 0, '<=5s': 0, '>5s': 0 },
      },
      totalKeys: 0,
      overflowCount: 0,
      top: [],
    };
    const slowRequests = getRecentSlowRequests(ctx.store).map((entry) => ({
      route: entry.route,
      method: entry.method,
      status: entry.status,
      totalMs: entry.totalMs,
      bytes: entry.bytes,
      compressed: entry.compressed,
      ...(entry.stages && Object.keys(entry.stages).length > 0 ? { stages: entry.stages } : {}),
      ts: entry.ts,
    }));
    const rum = getConsoleRumSnapshot(ctx.store);
    sendJson(res, 200, {
      ok: true,
      ts: Date.now(),
      scope: managedRuntime ? 'managed' : 'local',
      uptimeSec: Math.max(0, Math.floor((Date.now() - ctx.startedAt) / 1000)),
      slowThresholdMs: resolveSlowThresholdMs(ctx.slowRequestThresholdMs, ctx.env),
      gateway: {
        global: latSnap.global,
        totalRoutes: latSnap.totalKeys,
        overflowCount: latSnap.overflowCount,
        routes: latSnap.top.map(({ key, ...stats }) => ({ route: key, ...stats })),
        slowRequests,
      },
      frontend: {
        batchesReceived: rum.batchesReceived,
        lastReceivedAt: rum.lastReceivedAt,
        ux: rum.ux,
        coldBoot: rum.coldBoot,
        lcpMs: rum.lcpMs,
        inpMs: rum.inpMs,
        longTasks: rum.longTasks,
        apiByRoute: rum.apiByRoute,
      },
    });
    return true;
  }

  if (method === 'GET' && pathname === '/api/diagnostics/export') {
    if (!checkAuth(ctx, req, res, 'owner')) return true;
    if (managedRuntime) {
      sendError(res, 403, 'MANAGED_RUNTIME_FORBIDDEN', 'Host diagnostics are unavailable in managed mode');
      return true;
    }
    try {
      sendJson(res, 200, { text: await buildDiagnosticsExport(ctx) });
    } catch {
      sendError(res, 500, 'DIAGNOSTICS_FAILED', '诊断日志生成失败');
    }
    return true;
  }

  if (method === 'GET' && pathname === '/api/diagnostics') {
    const session = admitAuth(ctx, req, res, 'read');
    if (!session) return true;
    const actorSummary = queryActorAggregateSummary(ctx.store.db);
    const rawActorPage = queryActorPage(ctx.store.db, {
      cursor: url.searchParams.get('cursor'),
      limit: parseOptionalInt(url.searchParams.get('limit')),
    });
    const exposeHost = isOwnerSession(session) && !managedRuntime;
    const actorPage = exposeHost
      ? rawActorPage
      : {
          ...rawActorPage,
          items: rawActorPage.items.map((item) => ({ ...item, work_dir: null })),
        };
    const diag = await collectGatewayDiagnostics({
      storeKey: ctx.store, startedAt: ctx.startedAt, socketPath: ctx.config.socketPath,
      cacheStats: getSyncResponseCacheStats(ctx.store), actorSummary, actorPage,
      slowRequestThresholdMs: ctx.slowRequestThresholdMs, env: ctx.env, latencyTracker: ctx.latencyTracker,
      eventLoopDelay: ctx.eventLoopDelay, nodeDispatch: nodeDispatchProviderByStore.get(ctx.store)?.(),
    });
    const safeDiag = exposeHost ? diag : {
      ...diag,
      gateway: { ...diag.gateway, pid: undefined },
      execd: {
        ...diag.execd,
        socketPath: null,
        // Connection errors can also contain the socket path.
        error: diag.execd.socketPath ? diag.execd.error?.replaceAll(diag.execd.socketPath, '[path]') : diag.execd.error,
        ping: diag.execd.ping && { ...diag.execd.ping, pid: undefined, uid: undefined, gid: undefined },
      },
      runner: { ...diag.runner, pid: undefined, processes: undefined },
    };
    sendJson(res, 200, {
      ...safeDiag,
      connections: { sse: sseMetrics(ctx.store).snapshot(), nodeWs: ctx.nodeBridge?.wssServer?.connections?.snapshot() ?? null },
      clientExperience: clientExperience(ctx.store, ctx.startedAt),
      consoleRum: getConsoleRumSnapshot(ctx.store),
      turn_telemetry: queryTurnTelemetryDiagnostics(ctx.store.db),
    });
    return true;
  }

  return false;
}

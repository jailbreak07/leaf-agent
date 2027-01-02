import type { IncomingMessage, ServerResponse } from 'node:http';
import { beginGatewayRequestObservability, resolveSlowThresholdMs } from '../../platform/src/index.ts';
import { sendError, setRequestTrustProxy } from './auth.ts';
import { normalizeGatewayLatencyRoute } from './route-observability.ts';
import { handleAgentsAndOps } from './routes/agents-and-ops.ts';
import { handleAuthAndWebhooks } from './routes/auth-and-session.ts';
import {
  checkLocalNoAuthReadIsolation,
  checkLoopbackHostInLocalNoAuthMode,
  handleWebhookError,
  handleKernelError,
  isDevCorsRequest,
  logGatewayAuthRejection,
  parseGatewayRequestUrl,
  type RouteContext,
  type RouteRequest,
} from './routes/context.ts';
import { handleDeliverables } from './routes/deliverables.ts';
import { handleFeedAndOverview } from './routes/feed-and-overview.ts';
import { handleIssues } from './routes/issues.ts';
import { handleWorkspaceHistory } from './routes/workspace-history.ts';
import { handleNodeRoutes } from './routes/nodes.ts';
import { handleResources } from './routes/resources.ts';
import { handleRuntimePoolRoutes } from './routes/runtime-pools.ts';
import { handleStaticAndFallback } from './routes/static-console.ts';
import { handleSyncAndSse } from './routes/sync-and-sse.ts';
import { handleTelemetryRum } from './routes/telemetry-rum.ts';
import { handleUploads } from './routes/uploads.ts';
import { handleTraces } from './routes/traces.ts';

export type { RouteContext } from './routes/context.ts';

export async function handleGatewayRequest(
  ctx: RouteContext,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  setRequestTrustProxy(req, ctx.config);
  const method = (req.method ?? 'GET').toUpperCase();
  const parsedUrl = parseGatewayRequestUrl(req);
  if (!parsedUrl.ok) {
    sendError(res, parsedUrl.status, parsedUrl.code, parsedUrl.error);
    return;
  }
  const { url, pathname } = parsedUrl;
  const timings: Record<string, number> = {};
  const observer = beginGatewayRequestObservability(res, pathname, method, timings);

  const routeReq: RouteRequest = { ctx, req, res, method, url, pathname, timings };
  let unmatchedRoute = false;

  try {
    const hostVerdict = checkLoopbackHostInLocalNoAuthMode(ctx, req);
    if (!hostVerdict.ok) {
      sendError(res, hostVerdict.status, hostVerdict.code, hostVerdict.error);
      return;
    }
    if (pathname === '/api' || pathname.startsWith('/api/')) {
      res.setHeader(
        'Cross-Origin-Resource-Policy',
        isDevCorsRequest(req) ? 'cross-origin' : 'same-origin',
      );
    }
    const readIsolationVerdict = checkLocalNoAuthReadIsolation(ctx, req, method, pathname, url);
    if (!readIsolationVerdict.ok) {
      sendError(res, readIsolationVerdict.status, readIsolationVerdict.code, readIsolationVerdict.error);
      return;
    }
    const rawUrlPath = (req.url ?? '/').split('?')[0] ?? '/';
    const isApiOrControlPath =
      pathname === '/api' ||
      pathname.startsWith('/api/') ||
      pathname === '/healthz' ||
      pathname.startsWith('/v1/') ||
      pathname.startsWith('/ws/') ||
      rawUrlPath === '/api' ||
      rawUrlPath.startsWith('/api/') ||
      rawUrlPath === '/healthz' ||
      rawUrlPath.startsWith('/v1/') ||
      rawUrlPath.startsWith('/ws/');
    if (!isApiOrControlPath && (method === 'GET' || method === 'HEAD')) {
      if (pathname === '/traces' && await handleTraces(routeReq)) return;
      if (await handleStaticAndFallback(routeReq)) return;
      unmatchedRoute = true;
      sendError(res, 404, 'NOT_FOUND', `No route for ${method} ${pathname}`);
      return;
    }
    if (await handleAuthAndWebhooks(routeReq)) return;
    if (await handleSyncAndSse(routeReq)) return;
    if (await handleWorkspaceHistory(routeReq)) return;
    if (await handleIssues(routeReq)) return;
    if (await handleFeedAndOverview(routeReq)) return;
    if (await handleResources(routeReq)) return;
    if (await handleAgentsAndOps(routeReq)) return;
    if (await handleTelemetryRum(routeReq)) return;
    if (await handleNodeRoutes(routeReq)) return;
    if (await handleRuntimePoolRoutes(routeReq)) return;
    if (await handleDeliverables(routeReq)) return;
    if (await handleUploads(routeReq)) return;
    if (await handleTraces(routeReq)) return;
    if (await handleStaticAndFallback(routeReq)) return;

    // Fallback 404
    unmatchedRoute = true;
    sendError(res, 404, 'NOT_FOUND', `No route for ${method} ${pathname}`);
  } catch (err) {
    if (!res.writableEnded && !res.destroyed && !res.headersSent) {
      if (method === 'POST' && /^\/api\/webhooks\/[a-z0-9_-]+$/i.test(pathname)) {
        handleWebhookError(res, err);
      } else {
        handleKernelError(res, err);
      }
    }
  } finally {
    const normalizedRoute = unmatchedRoute ? '_unknown' : normalizeGatewayLatencyRoute(pathname);
    if (res.statusCode === 401 || res.statusCode === 403) {
      logGatewayAuthRejection(ctx, req, res, method, normalizedRoute);
    }
    observer.finalize({
      storeKey: ctx.store,
      thresholdMs: resolveSlowThresholdMs(ctx.slowRequestThresholdMs, ctx.env),
      slowLog: ctx.slowLog,
      latencyTracker: ctx.latencyTracker,
      routeOverride: normalizedRoute,
    });
  }
}

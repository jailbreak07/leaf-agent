import path from 'node:path';
import {
  probeKernelSocketCached,
  readLocalRuntimeRunnersHealth,
  resolveDataDirFromSqliteDb,
} from '../../../platform/src/index.ts';
import {
  queryHealthzNodeStatuses,
  queryHealthzStalledTurnsCount,
} from '../../../store/src/index.ts';
import {
  DEFAULT_LOGIN_MAX_FAILURES,
  DEFAULT_LOGIN_RATE_LIMIT_WINDOW_MS,
  sendError,
  sendJson,
} from '../auth.ts';
import { assertOriginCsrfHeaders, getEphemeralUiState, handleWebhookError, readJsonBody, readRawBody, type RouteContext, type RouteRequest } from './context.ts';
import { sendCachedJson } from './response-cache.ts';

export { DEFAULT_LOGIN_MAX_FAILURES, DEFAULT_LOGIN_RATE_LIMIT_WINDOW_MS };

function extractLeafInstanceArg(argv: readonly string[] = process.argv): string | undefined {
  for (const arg of argv) {
    if (arg.startsWith('--leaf-instance=')) {
      const value = arg.slice('--leaf-instance='.length).trim();
      if (/^[a-f0-9-]{36}$/.test(value)) return value;
    }
  }
  return undefined;
}

const GATEWAY_LEAF_INSTANCE = extractLeafInstanceArg();
const DEFAULT_HEALTHZ_STALLED_TURN_MS = 10 * 60_000;

function resolveHealthzStalledTurnMs(env?: NodeJS.ProcessEnv): number {
  const raw = env?.LEAF_HEALTHZ_STALLED_TURN_MS?.trim();
  if (raw) {
    const n = Number.parseInt(raw, 10);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return DEFAULT_HEALTHZ_STALLED_TURN_MS;
}

function queryHealthzRuntimeSignals(ctx: RouteContext, nowMs: number): { stalledTurns: number; offlineNodes: number } {
  const db = ctx.store.db;
  const thresholdMs = resolveHealthzStalledTurnMs(ctx.env);
  const stalledTurns = queryHealthzStalledTurnsCount(db, nowMs, thresholdMs);
  let offlineNodes = 0;
  const connectedIds =
    typeof ctx.nodeBridge?.listNodes === 'function'
      ? new Set(ctx.nodeBridge.listNodes().map((n) => n.nodeId))
      : null;
  for (const r of queryHealthzNodeStatuses(db)) {
    if (r.status === 'offline' || (connectedIds !== null && !connectedIds.has(r.node_id))) {
      offlineNodes += 1;
    }
  }
  return { stalledTurns, offlineNodes };
}

async function readExecutionGateBounded(
  ctx: RouteContext,
  kernelHealthy: boolean,
): Promise<{ updateDraining?: boolean; panicEngaged?: boolean } | null> {
  if (!kernelHealthy || typeof ctx.bridge?.getExecutionGate !== 'function') return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      ctx.bridge.getExecutionGate().catch(() => null),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), 150);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function resolveHealthzDataDir(ctx: RouteContext): string | null {
  const envDir = ctx.env?.LEAF_DATA_DIR?.trim();
  if (envDir) return path.resolve(envDir);
  const dbDir = resolveDataDirFromSqliteDb(ctx.store.db);
  if (dbDir) return dbDir;
  if (ctx.config.settingsPath) return path.dirname(path.resolve(ctx.config.settingsPath));
  if (ctx.config.stateDbPath && ctx.config.stateDbPath !== ':memory:') {
    return path.dirname(path.resolve(ctx.config.stateDbPath));
  }
  return null;
}

function sendRateLimitedError(res: RouteRequest['res'], retryAfterSec: number, message: string): true {
  res.setHeader('Retry-After', String(retryAfterSec));
  sendError(res, 429, 'RATE_LIMITED', message, { retryAfterSec });
  return true;
}

export async function handleAuthAndWebhooks(r: RouteRequest): Promise<boolean> {
  const { ctx, req, res, method, pathname } = r;

  // 1. Health check (always public for probes; brief adaptive cache avoids per-request SQLite scans)
  // Unauthenticated callers receive only minimal `{ ok, status }` (plus `degraded: true` when runners are degraded,
  // with zero pid/build/plugin error leaks). Control-plane liveness keeps HTTP 200 + `ok: true` when DB & kernel
  // are healthy while exposing honest runner degradation fields.
  if (method === 'GET' && pathname === '/healthz') {
    const inspected = ctx.auth.inspectDetailed(req, ctx.env);
    if (inspected.rateLimited) {
      const retryAfterSec = inspected.retryAfterSec ?? 1;
      return sendRateLimitedError(res, retryAfterSec, `验证失败次数过多，请 ${retryAfterSec} 秒后再试`);
    }
    const detailed = inspected.session.signedIn;
    // Allow for startup work on the shared inline event loop while keeping
    // multi-process and steady-state Kernel RPC ping probes bounded at 300ms.
    const timeoutMs =
      GATEWAY_LEAF_INSTANCE === undefined && Date.now() - ctx.startedAt < 30_000 ? 750 : 300;
    const ks = await probeKernelSocketCached(ctx.config.socketPath, { timeoutMs, ttlMs: 500, env: ctx.env });
    const dataDir = resolveHealthzDataDir(ctx);
    const runnerHealth = dataDir
      ? readLocalRuntimeRunnersHealth(dataDir, { instance: GATEWAY_LEAF_INSTANCE })
      : null;
    const nowMs = ctx.now?.() ?? Date.now();
    const uiState = getEphemeralUiState(ctx.store);
    const gate = await readExecutionGateBounded(ctx, ks.healthy);
    const draining = Boolean(uiState.updateDraining || gate?.updateDraining);
    const overlayPanic = ctx.settingsOverlay.get('desktop.panicEngaged');
    const persistedPanic =
      overlayPanic !== undefined ? overlayPanic : ctx.store.getSettings()?.['desktop.panicEngaged'];
    const panicEngaged = Boolean(gate?.panicEngaged ?? persistedPanic === true);
    const { stalledTurns, offlineNodes } = queryHealthzRuntimeSignals(ctx, nowMs);
    const runnerFreshness = runnerHealth
      ? `${runnerHealth.configured}:${runnerHealth.active}:${runnerHealth.degraded ? 1 : 0}:${runnerHealth.circuitOpen ? 1 : 0}:${runnerHealth.recovering ? 1 : 0}:${runnerHealth.nextRecoveryAt ?? ''}:${runnerHealth.circuitOpenRunners.join(',')}`
      : 'none';
    const healthFreshness = `${ks.outcome}:${ks.healthy ? 1 : 0}:${runnerFreshness}:${draining ? 1 : 0}:${panicEngaged ? 1 : 0}:${stalledTurns}:${offlineNodes}`;
    await sendCachedJson(
      ctx.store,
      res,
      `healthz:${detailed ? 'auth' : 'pub'}`,
      () => {
        const health = ctx.store.getHealth();
        const ok = health.ok && ks.healthy;
        const runnersDegraded = runnerHealth !== null && runnerHealth.degraded;
        const runtimeDegraded = runnersDegraded || draining || panicEngaged || stalledTurns > 0;
        const degraded = !ok || runtimeDegraded;
        if (!detailed) {
          return {
            ok,
            status: degraded ? 'degraded' : 'ok',
            ...(runtimeDegraded ? { degraded: true } : {}),
          };
        }
        const outbound = ctx.outbound?.getHealth();
        return {
          ...health,
          ok,
          status: degraded ? 'degraded' : 'ok',
          degraded,
          draining,
          panicEngaged,
          stalledTurns,
          offlineNodes,
          kernelSocket: { ok: ks.ok, outcome: ks.outcome },
          ...(runnerHealth
            ? {
                activeRunners: runnerHealth.active,
                configuredRunners: runnerHealth.configured,
                runnerCircuitOpen: runnerHealth.circuitOpen,
                runners: runnerHealth,
              }
            : {}),
          ...(outbound
            ? {
                pendingUserInboxCount: outbound.pendingUserInboxCount,
                oldestPendingUserMsgAgeMs: outbound.oldestPendingUserMsgAgeMs,
                outbound,
              }
            : {}),
          pid: process.pid,
          uptimeMs: Date.now() - ctx.startedAt,
          build: ctx.config.buildId,
          adapters: ctx.adapters.healthAll(),
          channels: Object.fromEntries(ctx.adapters.list().map((a) => [a.channel, a.health()])),
        };
      },
      { req, domain: 'healthz', coalesceMs: 300, maxAgeMs: 500, freshnessToken: healthFreshness },
    );
    return true;
  }

  // 1b. Channel-agnostic Event Subscription Webhooks: POST /api/webhooks/:channel
  const webhookMatch = method === 'POST' ? pathname.match(/^\/api\/webhooks\/([a-z0-9_-]+)$/i) : null;
  if (webhookMatch) {
    const channel = webhookMatch[1]!.toLowerCase();
    const adapter = ctx.adapters.get(channel);
    if (!adapter) {
      sendError(res, 503, 'ADAPTER_NOT_CONFIGURED', `Channel adapter "${channel}" is not configured`);
      return true;
    }
    const rawBody = await readRawBody(req, ctx.config.maxBodyBytes);
    if (adapter.handleWebhook) {
      try {
        const result = await adapter.handleWebhook(req.headers, rawBody, { dispatch: true });
        sendJson(res, result.status, result.body);
      } catch (err) {
        handleWebhookError(res, err);
      }
      return true;
    }
    if (adapter.normalizeWebhook) {
      try {
        const inbound = await adapter.normalizeWebhook(req.headers, rawBody);
        if (inbound) {
          const delivered = await ctx.adapters.dispatchInbound(inbound);
          sendJson(res, 200, { ok: true, ...delivered });
          return true;
        }
        sendJson(res, 200, { ok: true, ignored: true });
      } catch (err) {
        handleWebhookError(res, err);
      }
      return true;
    }
    sendError(res, 501, 'WEBHOOK_UNSUPPORTED', `Channel adapter "${channel}" does not support webhooks`);
    return true;
  }

  // 2. Session endpoints
  if (pathname === '/api/session') {
    if (method === 'GET') {
      const inspected = ctx.auth.inspectDetailed(req, ctx.env);
      if (inspected.rateLimited) {
        return sendRateLimitedError(res, inspected.retryAfterSec ?? 1, 'Too many failed authentication attempts; please try again later');
      }
      sendJson(res, 200, inspected.session);
      return true;
    }
    if (method === 'POST') {
      const rateCheck = ctx.auth.checkLoginRateLimit(req, ctx.env);
      if (!rateCheck.allowed) {
        return sendRateLimitedError(res, rateCheck.retryAfterSec, `登录尝试次数过多，请 ${rateCheck.retryAfterSec} 秒后再试`);
      }
      const body = await readJsonBody(req, ctx.config.maxBodyBytes);
      const result = ctx.auth.login(
        {
          passphrase: typeof body.passphrase === 'string' ? body.passphrase : undefined,
          token: typeof body.token === 'string' ? body.token : undefined,
        },
        res,
        req,
      );
      if (!result.ok) {
        if (result.status === 401) {
          ctx.auth.recordLoginFailure(req, ctx.env);
        }
        sendError(
          res,
          result.status,
          result.code,
          result.error,
          result.kind ? { kind: result.kind } : undefined,
        );
        return true;
      }
      ctx.auth.clearLoginFailures(req);
      sendJson(res, 200, {
        ok: true,
        session: result.session,
        token: result.token,
        key: result.token,
      });
      return true;
    }
    if (method === 'DELETE') {
      assertOriginCsrfHeaders(req, { trustProxy: ctx.config.trustProxy });
      // Sandboxed images can be cached under a session capability without
      // cookies. Discard those responses on logout, leaving site storage alone.
      if (ctx.auth.logout(res, req).length) res.setHeader('Clear-Site-Data', '"cache"');
      sendJson(res, 200, { ok: true });
      return true;
    }
  }

  return false;
}

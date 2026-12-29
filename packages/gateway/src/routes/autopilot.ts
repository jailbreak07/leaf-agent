import { activeAutopilotRound, AUTOPILOT_CONTINUOUS, hasReadyTodo, readAutopilotDiscovery, readAutopilotUntil } from '../../../store/src/index.ts';
import { sendError, sendJson } from '../auth.ts';
import { admitAuth, readJsonBody, type RouteRequest } from './context.ts';
import { invalidateSyncReadDomains, publishAutopilotUpdated } from './sync-and-sse.ts';
import { isOnboardingCompletedForContext } from './onboarding.ts';
import { rejectOverBudget } from './workspace-budget.ts';

const hours = new Map([['2h', 2], ['8h', 8], ['24h', 24]]);

export async function handleAutopilot(r: RouteRequest): Promise<boolean> {
  const { ctx, req, res, method } = r;
  if (!admitAuth(ctx, req, res, method === 'GET' ? 'read' : 'owner')) return true;
  let inboxSeq: number | undefined;
  if (method === 'POST') {
    const { action, clientMutationId, allowDiscovery, autopilotUntil: expectedUntil } = await readJsonBody(req, ctx.config.maxBodyBytes);
    const duration = typeof action === 'string' ? hours.get(action) : undefined;
    const discoveryOnly = action === 'discovery';
    if ((!duration && action !== 'continuous' && action !== 'stop' && action !== 'once' && !discoveryOnly) ||
        ((discoveryOnly || allowDiscovery !== undefined) && typeof allowDiscovery !== 'boolean')) {
      sendError(res, 400, 'BAD_REQUEST', '不支持的主动推进操作类型');
      return true;
    }
    const starting = action !== 'stop' && (!discoveryOnly || allowDiscovery);
    if (starting && rejectOverBudget(r, 'root')) return true;
    if (starting && !isOnboardingCompletedForContext(ctx)) {
      sendError(res, 409, 'MODEL_NOT_CONFIGURED', '请先配置可用模型，再开启主动推进');
      return true;
    }
    if (!ctx.bridge.setAutopilot) {
      sendError(res, 501, 'NOT_IMPLEMENTED', 'Kernel does not support autopilot');
      return true;
    }
    const once = action === 'once' ? { clientMutationId: typeof clientMutationId === 'string' ? clientMutationId : undefined } : undefined;
    const until = discoveryOnly ? readAutopilotUntil(ctx.store.db) : duration ? Date.now() + duration * 3_600_000
      : action === 'continuous' ? AUTOPILOT_CONTINUOUS : null;
    if (discoveryOnly && (!until || (expectedUntil !== undefined && expectedUntil !== until))) {
      sendError(res, 409, 'CONFLICT', 'Autopilot lease changed');
      return true;
    }
    const result = await ctx.bridge.setAutopilot(until, once,
      until !== null && typeof allowDiscovery === 'boolean' ? { allowDiscovery, discoveryOnly } : undefined);
    inboxSeq = result.inboxSeq;
    invalidateSyncReadDomains(ctx.store);
  } else if (method !== 'GET') {
    sendError(res, 405, 'METHOD_NOT_ALLOWED', '不支持的请求方式');
    return true;
  }

  const now = Date.now();
  const autopilotUntil = readAutopilotUntil(ctx.store.db, now);
  const round = autopilotUntil === null ? activeAutopilotRound(ctx.store.db) : null;
  inboxSeq ??= round ?? undefined;
  const mode = round ? 'once' : autopilotUntil === null ? 'daily' : autopilotUntil === AUTOPILOT_CONTINUOUS ? 'continuous' : 'timed';
  const allowDiscovery = readAutopilotDiscovery(ctx.store.db, autopilotUntil);
  const payload = {
    ok: true as const, mode, autopilotUntil, allowDiscovery,
    hasReadyTodo: autopilotUntil !== null && !allowDiscovery ? hasReadyTodo(ctx.store.db, now) : undefined,
    remainingMs: mode === 'timed' ? autopilotUntil! - now : null, inboxSeq,
  };
  if (method === 'POST') publishAutopilotUpdated(ctx, payload);
  sendJson(res, 200, payload);
  return true;
}

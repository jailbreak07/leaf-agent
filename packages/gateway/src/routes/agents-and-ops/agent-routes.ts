import { getLiveActorContextTelemetryFreshnessToken } from '../../../../store/src/index.ts';
import { sendError, sendJson } from '../../auth.ts';
import { redactManagedActorRecord } from '../../managed-runtime.ts';
import {
  admitAuth,
  admitRoute,
  checkAuth,
  parseOptionalInt,
  readJsonBody,
  safeDecodeURIComponent,
  type RouteRequest,
} from '../context.ts';
import { checkIssueDbEpoch } from '../issues-verbs.ts';
import { sendCachedJson } from '../response-cache.ts';
import { handleAgentControlRoutes } from './actor-control.ts';
import {
  CONTROL_CHAR_RE,
  filterCanaryAgentsPage,
  hasActiveActorNameCollision,
  invalidateAgentMutationCaches,
  isTerminalActorStatus,
  resolveTargetActor,
} from './actor-lookup.ts';

export async function handleAgentRoutes(r: RouteRequest, managedRuntime: boolean): Promise<boolean> {
  const { ctx, req, res, method, url, pathname } = r;

  // Agents collection
  if (method === 'GET' && pathname === '/api/agents') {
    if (!checkAuth(ctx, req, res, 'read')) return true;
    const liveTelemetryFreshness = getLiveActorContextTelemetryFreshnessToken(ctx.store.dbPath);
    if (!url.search) {
      await sendCachedJson(ctx.store, res, 'agents|default', () => {
        const page = filterCanaryAgentsPage(ctx.store.listAgents({}));
        if (managedRuntime) page.agents = page.agents.map((agent) => redactManagedActorRecord(agent));
        return page;
      }, {
        req,
        domain: 'agents',
        freshnessToken: liveTelemetryFreshness,
      });
      return true;
    }
    const namesParam = url.searchParams.get('names');
    const names = namesParam ? namesParam.split(',').map((s) => s.trim()).filter(Boolean) : undefined;
    const filter = {
      names, q: url.searchParams.get('q') ?? undefined, status: url.searchParams.get('status') ?? undefined,
      kind: url.searchParams.get('kind') ?? undefined, project: url.searchParams.get('project') ?? undefined,
      issueId: url.searchParams.get('issueId') ?? undefined,
      after: parseOptionalInt(url.searchParams.get('after')), cursor: url.searchParams.get('cursor') ?? undefined,
      limit: parseOptionalInt(url.searchParams.get('limit')),
    };
    // Exit and emergency stop require a live view, including on subsequent pages.
    if (url.searchParams.get('activeOnly') === '1') {
      // Opt in to the desktop projection. Existing activeOnly clients still get full statistics.
      const page = url.searchParams.get('view') === 'activity'
        ? ctx.store.listActiveActors(filter)
        : ctx.store.listAgents({ ...filter, activeOnly: true });
      const filteredPage = filterCanaryAgentsPage(page);
      if (managedRuntime) filteredPage.agents = filteredPage.agents.map((agent) => redactManagedActorRecord(agent)) as typeof filteredPage.agents;
      sendJson(res, 200, filteredPage);
      return true;
    }
    const cacheKey = `agents|${JSON.stringify([filter.names ?? null, filter.q ?? null, filter.status ?? null, filter.kind ?? null, filter.project ?? null, filter.issueId ?? null, filter.after ?? null, filter.cursor ?? null, filter.limit ?? null])}`;
    const terminalStatusOnly = typeof filter.status === 'string' && isTerminalActorStatus(filter.status);
    await sendCachedJson(ctx.store, res, cacheKey, () => {
      const page = filterCanaryAgentsPage(ctx.store.listAgents(filter));
      if (managedRuntime) page.agents = page.agents.map((agent) => redactManagedActorRecord(agent)) as typeof page.agents;
      return page;
    }, {
      req,
      domain: 'agents',
      freshnessToken: terminalStatusOnly ? undefined : liveTelemetryFreshness,
    });
    return true;
  }

  const actorResumeMatch = /^\/api\/actors\/([^/]+)\/resume$/.exec(pathname);
  if (actorResumeMatch) {
    const session = admitRoute(r, ['POST'], 'owner', { sendAllow: true });
    if (!session) return true;
    const body = await readJsonBody(req, ctx.config.maxBodyBytes);
    if (!checkIssueDbEpoch(r, body)) return true;
    const target = resolveTargetActor(ctx, safeDecodeURIComponent(actorResumeMatch[1]!));
    if (!target.trimmedActorId) {
      sendError(res, 400, 'BAD_REQUEST', 'actor id is required');
      return true;
    }
    if (body.resetCircuit !== undefined && typeof body.resetCircuit !== 'boolean') {
      sendError(res, 400, 'BAD_REQUEST', 'resetCircuit must be a boolean');
      return true;
    }
    const resetCircuit = typeof body.resetCircuit === 'boolean' ? body.resetCircuit : undefined;
    const existing =
      target.actor ?? (target.canonicalActorId ? ctx.store.getAgent?.(target.canonicalActorId) ?? null : null);
    if (!existing) {
      sendError(res, 404, 'NOT_FOUND', `Actor not found: ${target.trimmedActorId}`);
      return true;
    }
    if (isTerminalActorStatus(existing.status)) {
      sendError(res, 409, 'CONFLICT', '该后台任务已结束，无法继续恢复');
      return true;
    }
    const currentStatus = typeof existing.status === 'string' ? existing.status.trim().toLowerCase() : '';
    const effectiveResetCircuit =
      resetCircuit ?? (currentStatus === 'idle' || currentStatus === 'running' ? true : undefined);
    if ((currentStatus === 'idle' || currentStatus === 'running') && effectiveResetCircuit !== true) {
      sendJson(res, 200, {
        ok: true,
        resumed: false,
        actorId: existing.id,
        agent: existing.id,
        status: currentStatus,
        previousStatus: currentStatus,
        actor: existing,
      });
      return true;
    }
    if (!ctx.bridge.resumeActor) {
      sendError(res, 501, 'NOT_IMPLEMENTED', 'Kernel bridge does not support actor.resume');
      return true;
    }
    try {
      const resumed = await ctx.bridge.resumeActor(
        existing.id,
        effectiveResetCircuit !== undefined ? { resetCircuit: effectiveResetCircuit } : undefined,
      );
      invalidateAgentMutationCaches(ctx.store);
      const latestActor = ctx.store.getAgent?.(resumed.actorId) ?? {
        ...existing,
        status: resumed.status,
        hold_reason: null,
      };
      const prevStatus = typeof resumed.previousStatus === 'string' ? resumed.previousStatus.trim().toLowerCase() : '';
      const wasResumed = prevStatus !== 'idle' && prevStatus !== 'running';
      sendJson(res, 200, {
        ok: true,
        resumed: wasResumed,
        actorId: resumed.actorId,
        agent: resumed.actorId,
        status: resumed.status,
        previousStatus: resumed.previousStatus,
        previousHoldReason: resumed.previousHoldReason,
        circuitReset: resumed.circuitReset,
        seq: resumed.seq,
        actor: latestActor,
      });
      return true;
    } catch (err) {
      const code = (err as { code?: unknown } | null)?.code;
      const message = err instanceof Error ? err.message : String(err);
      if (code === 'ACTOR_NOT_FOUND') { sendError(res, 404, 'NOT_FOUND', message); return true; }
      if (code === 'INVALID_ARGUMENT') { sendError(res, 400, 'BAD_REQUEST', message); return true; }
      if (code === 'INVALID_STATE' || code === 'FAILED_PRECONDITION') { sendError(res, 409, 'CONFLICT', message); return true; }
      if (code === 'WORK_DIR_MISSING') { sendError(res, 409, 'WORK_DIR_MISSING', message); return true; }
      if (code === 'WORK_DIR_UNACCESSIBLE') { sendError(res, 503, 'WORK_DIR_UNACCESSIBLE', message); return true; }
      throw err;
    }
  }

  if (await handleAgentControlRoutes(r)) return true;

  const agentPatchMatch = /^\/api\/agents\/([^/]+)$/.exec(pathname);
  if (agentPatchMatch && method === 'PATCH') {
    const session = admitAuth(ctx, req, res, 'owner');
    if (!session) return true;
    const target = resolveTargetActor(ctx, safeDecodeURIComponent(agentPatchMatch[1]));
    if (!target.trimmedActorId) {
      sendError(res, 400, 'BAD_REQUEST', 'actor id is required');
      return true;
    }
    const body = await readJsonBody(req, ctx.config.maxBodyBytes);
    const existing = ctx.store.getAgent(target.trimmedActorId) ?? target.actor;
    const rawName = typeof body.name === 'string' ? body.name : '';
    const name = rawName.trim();
    if (!name || name.length > 120 || CONTROL_CHAR_RE.test(rawName)) {
      sendError(res, 400, 'BAD_REQUEST', 'name must be a non-empty string (<= 120 chars, no control characters)');
      return true;
    }
    if (!existing) { sendError(res, 404, 'NOT_FOUND', `Agent not found: ${target.trimmedActorId}`); return true; }
    if (name.toLowerCase() === 'root') {
      sendError(res, 400, 'BAD_REQUEST', 'Actor name "root" is reserved');
      return true;
    }
    if (hasActiveActorNameCollision(ctx, existing.id, name)) {
      sendError(res, 409, 'CONFLICT', `Actor name "${name}" collides with an active actor ID or root actor`);
      return true;
    }
    if (!ctx.bridge.patchActor) { sendError(res, 501, 'NOT_IMPLEMENTED', 'Kernel bridge does not support actor.patch'); return true; }
    try {
      const patched = await ctx.bridge.patchActor(existing.id, { name });
      invalidateAgentMutationCaches(ctx.store);
      sendJson(res, 200, { ok: true, actor: { id: existing.id, name }, seq: patched.seq });
    } catch (err) {
      if ((err as { code?: unknown } | null)?.code === 'ACTOR_NOT_FOUND') { sendError(res, 404, 'NOT_FOUND', err instanceof Error ? err.message : String(err)); return true; }
      throw err;
    }
    return true;
  }

  const agentRoundsMatch = /^\/api\/agents\/([^/]+)\/rounds$/.exec(pathname);
  if (agentRoundsMatch && method === 'GET') {
    if (!checkAuth(ctx, req, res, 'read')) return true;
    const actorId = safeDecodeURIComponent(agentRoundsMatch[1]);
    const agent = ctx.store.getAgent(actorId);
    const limit = parseOptionalInt(url.searchParams.get('limit')) ?? 50;
    const resRounds = ctx.store.listAgentRounds(actorId, limit);
    const seq = ctx.store.getLatestSyncSeq();
    sendJson(res, 200, {
      agent: actorId,
      seq,
      rev: String(seq),
      status: agent?.status ?? 'idle',
      ...resRounds,
    });
    return true;
  }

  const agentMatch = /^\/api\/agents\/([^/]+)$/.exec(pathname);
  if (agentMatch && method === 'GET') {
    if (!checkAuth(ctx, req, res, 'read')) return true;
    const actorId = safeDecodeURIComponent(agentMatch[1]);
    const agent =
      typeof ctx.store.getAgentDetail === 'function'
        ? ctx.store.getAgentDetail(actorId)
        : ctx.store.getAgent(actorId);
    if (!agent) {
      sendError(res, 404, 'NOT_FOUND', `Agent not found: ${actorId}`);
      return true;
    }
    sendJson(res, 200, { agent: managedRuntime ? redactManagedActorRecord(agent) : agent });
    return true;
  }

  return false;
}

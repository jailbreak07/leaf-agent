import { readBudgetLimits } from './workspace-budget.ts';
import {
  chatStopScope,
  collectGatewayDiagnostics,
  getRecentSlowRequests,
  resolveSlowThresholdMs,
  type GatewayNodeDispatchSnapshot,
} from '../../../platform/src/index.ts';
import {
  budgetDay,
  getLiveActorContextTelemetryFreshnessToken,
  getWorkspaceBudgetInFlightCents,
  hasActiveActorNameCollisionInDb,
  hasReroutedIssueSayInflight,
  queryActiveActorHierarchyRows,
  queryActiveIssueWorkerRows,
  queryActorAggregateSummary,
  queryActorByNamePriority,
  queryActorPage,
  queryReroutedIssueSayTargetActorIds,
  queryTurnTelemetryDiagnostics,
  workspaceBudget,
} from '../../../store/src/index.ts';
import { sendError, sendJson } from '../auth.ts';
import {
  admitAuth,
  admitRoute,
  checkAuth,
  parseOptionalInt,
  readJsonBody,
  safeDecodeURIComponent,
  type RouteRequest,
} from './context.ts';
import {
  buildMonitorSpendAsync,
  DEFAULT_SPEND_WINDOW,
  getMonitorSpendFreshnessToken,
  SPEND_WINDOWS,
} from './monitor-spend.ts';
import { buildDiagnosticsExport } from './diagnostics-export.ts';
import { handleOpsCatalog } from './ops-catalog.ts';
import { invalidateResourcesSnapshotCache } from './resources.ts';
import { invalidateResponseCacheDomain, sendCachedJson } from './response-cache.ts';
import { autoResumeHeldActorsBestEffort } from './settings.ts';
import { checkIssueDbEpoch } from './issues-verbs.ts';
import { getSyncResponseCacheStats, invalidateSyncReadDomains } from './sync-and-sse.ts';
import { isReleaseCanaryActorId } from './sync-vnext-mappers.ts';
import { clientExperience, getConsoleRumSnapshot, sseMetrics } from './telemetry-rum.ts';
import { isManagedRuntimeMode, redactManagedActorRecord } from '../managed-runtime.ts';

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const TERMINAL_ACTOR_STATUSES = new Set(['closed', 'killed', 'exited']);

function isTerminalActorStatus(status: string | null | undefined): boolean {
  return typeof status === 'string' && TERMINAL_ACTOR_STATUSES.has(status.trim().toLowerCase());
}

function isOwnerSession(session: { role: string }): boolean {
  return session.role === 'owner' || session.role === 'local';
}

function extractInterruptReason(body: Record<string, unknown>): string | undefined {
  if (typeof body.input === 'string' && body.input.trim()) return body.input.trim();
  if (typeof body.text === 'string' && body.text.trim()) return body.text.trim();
  if (typeof body.reason === 'string' && body.reason.trim()) return body.reason.trim();
  return undefined;
}

type InterruptCancelPending = NonNullable<Parameters<RouteRequest['ctx']['bridge']['interruptActor']>[2]>;

function parseCancelPendingScope(
  body: Record<string, unknown>,
  reason: string | undefined,
  isOwner: boolean,
  target: ResolvedActorTarget,
  subtree: boolean,
): { ok: true; cancelPending: InterruptCancelPending } | { ok: false; message: string } {
  // A free-form reason is descriptive. Only an Owner can cancel queued
  // chat inputs or request panic scope. Workers may hold non-chat claims.
  const requested = chatStopScope(reason);
  const actorOnly = (target.actor?.kind === 'worker' || (subtree && !requested)) &&
    body.issueId === undefined && body.clientMutationIds === undefined;
  const scope = !isOwner ? 'active' : requested === 'all' ? 'all' : actorOnly ? 'active' : 'conversation';
  if (scope === 'conversation' && body.issueId != null && (typeof body.issueId !== 'string' || !body.issueId.trim())) {
    return { ok: false, message: 'issueId must be a non-empty string' };
  }
  const ids = body.clientMutationIds;
  if (
    ids !== undefined &&
    (!Array.isArray(ids) || !ids.length || ids.length > 256 || ids.some((id) => typeof id !== 'string' || !id.trim() || id.length > 512))
  ) {
    return { ok: false, message: 'invalid clientMutationIds' };
  }
  if (body.onlyInflight === true && (!ids || scope !== 'conversation')) {
    return { ok: false, message: 'in-flight cancellation requires an owner and message IDs' };
  }
  const through = body.requestedAt;
  if (through !== undefined && (typeof through !== 'number' || !Number.isSafeInteger(through) || through <= 0)) {
    return { ok: false, message: 'invalid stop timestamp' };
  }
  const { throughInboxSeq, observedTurnId } = body;
  if (throughInboxSeq !== undefined && (typeof throughInboxSeq !== 'number' || !Number.isSafeInteger(throughInboxSeq) || throughInboxSeq < 0)) {
    return { ok: false, message: 'invalid throughInboxSeq' };
  }
  if (observedTurnId !== undefined && (typeof observedTurnId !== 'string' || !observedTurnId.trim() || observedTurnId.length > 512)) {
    return { ok: false, message: 'invalid observedTurnId' };
  }
  const boundary = {
    ...(typeof throughInboxSeq === 'number' ? { throughInboxSeq } : {}),
    ...(typeof observedTurnId === 'string' ? { observedTurnId: observedTurnId.trim() } : {}),
  };
  const cancelPending: InterruptCancelPending =
    scope === 'all'
      ? typeof through === 'number'
        ? { through }
        : 'all'
      : scope === 'conversation'
        ? {
            ...boundary,
            issueId: typeof body.issueId === 'string' ? body.issueId.trim() : null,
            ...(Array.isArray(ids)
              ? { clientMutationIds: ids.map((id) => id.trim()), onlyInflight: body.onlyInflight === true }
              : {}),
          }
        : { activeOnly: true, ...boundary };
  return { ok: true, cancelPending };
}

interface SingleActorInterruptOutcome {
  actorId: string;
  data: unknown;
  interrupted: boolean;
  cancelledViaBridge: boolean;
  cancelledTurnId?: string;
  cancelledNodeId?: string;
}

async function interruptSingleActor(
  ctx: RouteRequest['ctx'],
  actorId: string,
  reason: string | undefined,
  cancelPending: InterruptCancelPending,
): Promise<SingleActorInterruptOutcome> {
  const activeBefore = ctx.nodeTurnDispatcher?.getActiveActorTurn?.(actorId, true) ?? null;
  const selection =
    activeBefore?.inboxSeqs?.length
      ? {
          ...(cancelPending === 'all' ? { through: Date.now() } : cancelPending),
          remoteTurn: { turnId: activeBefore.turnId, inboxSeqs: activeBefore.inboxSeqs },
        }
      : cancelPending;
  const data = await ctx.bridge.interruptActor(actorId, reason, selection);
  const matched = data && typeof data === 'object' && 'turnId' in data && data.turnId === activeBefore?.turnId;
  const nodeCancel =
    activeBefore && matched
      ? ctx.nodeTurnDispatcher?.cancelActorTurn(actorId, chatStopScope(reason) ? reason : 'owner_stop',
          { expectedTurnId: activeBefore.turnId, skipBackoff: true })
      : undefined;
  const cancelledViaBridge = Boolean(
    nodeCancel?.cancelled || (activeBefore && ctx.nodeBridge?.getTurnLease(activeBefore.turnId)?.state === 'cancelled'),
  );
  const cancelledTurnId = nodeCancel?.cancelled ? nodeCancel.turnId : activeBefore?.turnId;
  const cancelledNodeId = nodeCancel?.cancelled ? nodeCancel.nodeId : activeBefore?.nodeId;
  const localInterrupted = Boolean(
    data && typeof data === 'object' && (data as { interrupted?: unknown }).interrupted === true,
  );
  return {
    actorId,
    data,
    interrupted: localInterrupted || cancelledViaBridge,
    cancelledViaBridge,
    cancelledTurnId,
    cancelledNodeId,
  };
}

function listRunningDescendantActorIds(ctx: RouteRequest['ctx'], target: ResolvedActorTarget): string[] {
  let rows: Array<{ id: string; parent_id?: string | null; status?: string | null }> = [];
  try {
    const dbRows = queryActiveActorHierarchyRows(ctx.store.db);
    if (dbRows !== null) {
      rows = dbRows;
    } else if (typeof ctx.store.listAgents === 'function') {
      const page = ctx.store.listAgents({ excludeStatuses: ['closed', 'killed', 'exited'], limit: 1000 });
      rows = page.agents.map((a) => ({ id: a.id, parent_id: a.parent_id, status: a.status }));
    }
  } catch {
    rows = [];
  }

  const childrenByParent = new Map<string, Array<{ id: string; status: string }>>();
  for (const row of rows) {
    const id = typeof row.id === 'string' ? row.id.trim() : '';
    const parentId = typeof row.parent_id === 'string' ? row.parent_id.trim() : '';
    if (!id || !parentId || isReleaseCanaryActorId(id)) continue;
    let bucket = childrenByParent.get(parentId);
    if (!bucket) {
      bucket = [];
      childrenByParent.set(parentId, bucket);
    }
    bucket.push({ id, status: typeof row.status === 'string' ? row.status.trim().toLowerCase() : '' });
  }

  const seeds = [target.canonicalActorId];
  if (target.isRoot && target.canonicalActorId !== 'root') seeds.push('root');
  const visited = new Set<string>(seeds);
  const queue = [...seeds];
  const runningDescendants: string[] = [];

  while (queue.length > 0) {
    const parentId = queue.shift()!;
    const children = childrenByParent.get(parentId);
    if (!children) continue;
    for (const child of children) {
      if (visited.has(child.id)) continue;
      visited.add(child.id);
      queue.push(child.id);
      const hasRemoteTurn = Boolean(ctx.nodeTurnDispatcher?.getActiveActorTurn?.(child.id, true));
      if (child.status === 'running' || hasRemoteTurn) {
        runningDescendants.push(child.id);
      }
    }
  }

  return runningDescendants;
}

// Issue conversations can have several delegates under different coordinators.
// Match the binding, never the whole tree of a shared root or project.
function listRunningIssueWorkers(ctx: RouteRequest['ctx'], targetId: string, issueId: string): string[] {
  const rows = queryActiveIssueWorkerRows(ctx.store.db, issueId, targetId);
  return rows.filter(row => !isReleaseCanaryActorId(row.id) &&
    (row.status === 'running' || ctx.nodeTurnDispatcher?.getActiveActorTurn?.(row.id))).map(row => row.id);
}

interface SingleActorStopOutcome {
  agent: string;
  stopped: boolean;
  nodeCancelled?: boolean;
  nodeTurnId?: string;
  nodeId?: string;
  error?: string;
}

async function stopSingleActor(
  ctx: RouteRequest['ctx'],
  actorId: string,
  reason: string,
): Promise<SingleActorStopOutcome> {
  const activeBefore = ctx.nodeTurnDispatcher?.getActiveActorTurn?.(actorId) ?? null;
  if (ctx.bridge.killActor) {
    await ctx.bridge.killActor(actorId, reason);
  } else {
    await ctx.bridge.interruptActor(actorId, reason);
  }
  const nodeCancel = activeBefore
    ? ctx.nodeTurnDispatcher?.cancelActorTurn(actorId, reason, { expectedTurnId: activeBefore.turnId })
    : undefined;
  const cancelledViaBridge = Boolean(
    nodeCancel?.cancelled ||
    (activeBefore && ctx.nodeBridge?.getTurnLease(activeBefore.turnId)?.state === 'cancelled'),
  );
  const cancelledTurnId = nodeCancel?.cancelled ? nodeCancel.turnId : activeBefore?.turnId;
  const cancelledNodeId = nodeCancel?.cancelled ? nodeCancel.nodeId : activeBefore?.nodeId;
  return {
    agent: actorId,
    stopped: true,
    ...(cancelledViaBridge
      ? { nodeCancelled: true, nodeTurnId: cancelledTurnId, nodeId: cancelledNodeId }
      : {}),
  };
}

interface SubtreeDescendantInterruptEntry {
  agent: string;
  interrupted: boolean;
  data?: unknown;
  nodeCancelled?: boolean;
  nodeTurnId?: string;
  nodeId?: string;
  error?: string;
}

function invalidateAgentMutationCaches(store: RouteRequest['ctx']['store']): void {
  invalidateResponseCacheDomain(store, 'agents');
  invalidateResponseCacheDomain(store, 'monitor');
  invalidateResourcesSnapshotCache(store);
  invalidateSyncReadDomains(store);
}

function buildSubtreeInterruptResponse(
  subtree: Awaited<ReturnType<typeof interruptActorSubtree>>,
  extra: Record<string, unknown>,
): Record<string, unknown> {
  return {
    ok: true,
    ...extra,
    data: subtree.rootResult.data,
    interruptedCount: subtree.interruptedCount,
    interruptedActors: subtree.interruptedActors,
    descendantCount: subtree.descendantCount,
    descendants: subtree.descendants,
    ...(subtree.rootResult.cancelledViaBridge
      ? {
          nodeCancelled: true,
          nodeTurnId: subtree.rootResult.cancelledTurnId,
          nodeId: subtree.rootResult.cancelledNodeId,
        }
      : {}),
  };
}

async function interruptActorSubtree(
  ctx: RouteRequest['ctx'],
  target: ResolvedActorTarget,
  reason: string | undefined,
  cancelPending: InterruptCancelPending,
): Promise<{
  rootResult: SingleActorInterruptOutcome;
  interruptedCount: number;
  interruptedActors: string[];
  descendantCount: number;
  descendants: SubtreeDescendantInterruptEntry[];
}> {
  const conversation = cancelPending !== 'all' && 'issueId' in cancelPending ? cancelPending : null;
  const issueId = conversation?.issueId;
  const descendantIds = conversation?.onlyInflight
    ? (issueId && conversation.clientMutationIds?.length
        ? queryReroutedIssueSayTargetActorIds(
            ctx.store.db,
            issueId,
            target.canonicalActorId,
            conversation.clientMutationIds,
          )
        : [])
    : issueId
      ? listRunningIssueWorkers(ctx, target.canonicalActorId, issueId)
      : listRunningDescendantActorIds(ctx, target);
  // Keep the same claim filter on delegates. A mixed claim must release the
  // other inputs for replay, and only the recipient needs the send fences.
  const [rootResult, settled] = await Promise.all([
    interruptSingleActor(ctx, target.canonicalActorId, reason, cancelPending),
    Promise.allSettled(descendantIds.map(childId =>
      interruptSingleActor(ctx, childId, reason, conversation?.onlyInflight ? cancelPending : {
        ...(issueId ? { issueId } : { activeOnly: true as const }),
        ...(conversation?.throughInboxSeq !== undefined ? { throughInboxSeq: conversation.throughInboxSeq } : {}),
      }))),
  ]);
  const interruptedActors: string[] = rootResult.interrupted ? [target.canonicalActorId] : [];
  const descendants: SubtreeDescendantInterruptEntry[] = settled.map((item, idx) => {
    const childId = descendantIds[idx]!;
    if (item.status === 'fulfilled') {
      const r = item.value;
      if (r.interrupted) interruptedActors.push(childId);
      return {
        agent: childId,
        interrupted: r.interrupted,
        data: r.data,
        ...(r.cancelledViaBridge
          ? { nodeCancelled: true, nodeTurnId: r.cancelledTurnId, nodeId: r.cancelledNodeId }
          : {}),
      };
    }
    return {
      agent: childId,
      interrupted: false,
      error: item.reason instanceof Error ? item.reason.message : String(item.reason),
    };
  });
  return {
    rootResult,
    interruptedCount: interruptedActors.length,
    interruptedActors,
    descendantCount: descendantIds.length,
    descendants,
  };
}

interface ResolvedActorTarget {
  trimmedActorId: string;
  canonicalActorId: string;
  actor: { id: string; kind?: string; name?: string; status?: string } | null;
  isRoot: boolean;
}

function resolveTargetActor(ctx: RouteRequest['ctx'], rawActorId: string): ResolvedActorTarget {
  const trimmedActorId = rawActorId.trim();
  if (!trimmedActorId) {
    return { trimmedActorId: '', canonicalActorId: '', actor: null, isRoot: false };
  }

  let rootId: string | null = null;
  try {
    if (typeof ctx.store.getRootActorId === 'function') {
      const rid = ctx.store.getRootActorId();
      if (typeof rid === 'string' && rid.trim()) rootId = rid.trim();
    }
  } catch {
    rootId = null;
  }

  let actor: { id: string; kind?: string; name?: string; status?: string } | null = null;
  try {
    actor = ctx.store.getAgent?.(trimmedActorId) ?? null;
  } catch {
    actor = null;
  }

  // Mirror Kernel execActorKill fallback (trim + actors.name priority lookup) so Gateway
  // authorization and downstream actor resolution can never diverge on aliases.
  if (!actor) {
    const byName = queryActorByNamePriority(ctx.store.db, trimmedActorId);
    if (byName?.id) {
      try {
        actor = ctx.store.getAgent?.(byName.id) ?? {
          id: byName.id,
          kind: byName.kind,
          name: byName.name,
          status: byName.status,
        };
      } catch {
        // Ignore lookup errors in minimal mock stores
      }
    }
  }

  if (!actor && rootId) {
    try {
      const rootAgent = ctx.store.getAgent?.(rootId) ?? null;
      if (rootAgent?.name && rootAgent.name.trim() === trimmedActorId) {
        actor = rootAgent;
      }
    } catch {
      // Ignore lookup errors in minimal mock stores
    }
  }

  const canonicalActorId = actor?.id?.trim() || (trimmedActorId === 'root' && rootId ? rootId : trimmedActorId);
  const isRoot =
    trimmedActorId === 'root' ||
    canonicalActorId === 'root' ||
    (rootId !== null && (trimmedActorId === rootId || canonicalActorId === rootId)) ||
    actor?.kind === 'root';

  return { trimmedActorId, canonicalActorId, actor, isRoot };
}

function hasActiveActorNameCollision(
  ctx: RouteRequest['ctx'],
  selfActorId: string,
  candidateName: string,
): boolean {
  const lower = candidateName.trim().toLowerCase();
  if (!lower) return false;

  try {
    const rootId = typeof ctx.store.getRootActorId === 'function' ? ctx.store.getRootActorId()?.trim() : null;
    if (rootId && rootId !== selfActorId) {
      if (rootId.toLowerCase() === lower) return true;
      const rootActor = ctx.store.getAgent?.(rootId) ?? null;
      if (
        rootActor &&
        !isTerminalActorStatus(rootActor.status) &&
        typeof rootActor.name === 'string' &&
        rootActor.name.trim().toLowerCase() === lower
      ) {
        return true;
      }
    }
  } catch {
    // Ignore mock store lookup errors
  }

  const dbCollision = hasActiveActorNameCollisionInDb(ctx.store.db, selfActorId, lower);
  if (dbCollision !== null) return dbCollision;

  try {
    const direct = ctx.store.getAgent?.(candidateName) ?? null;
    if (direct && direct.id !== selfActorId && !isTerminalActorStatus(direct.status)) {
      return true;
    }
    if (typeof ctx.store.listAgents === 'function') {
      const page = ctx.store.listAgents({ excludeStatuses: ['closed', 'killed', 'exited'], limit: 1000 });
      return page.agents.some(
        (a) =>
          a.id !== selfActorId &&
          !isTerminalActorStatus(a.status) &&
          (a.id.trim().toLowerCase() === lower ||
            (a.kind === 'root' && typeof a.name === 'string' && a.name.trim().toLowerCase() === lower)),
      );
    }
  } catch {
    // Ignore mock store lookup errors
  }

  return false;
}

function filterCanaryAgentsPage<T extends { agents: ReadonlyArray<{ id: string }>; total?: number }>(page: T): T {
  const filtered = page.agents.filter((a) => !isReleaseCanaryActorId(a.id));
  if (filtered.length === page.agents.length) return page;
  const removed = page.agents.length - filtered.length;
  return {
    ...page,
    agents: filtered,
    ...(typeof page.total === 'number' ? { total: Math.max(0, page.total - removed) } : {}),
  };
}

const nodeDispatchProviderByStore = new WeakMap<object, () => GatewayNodeDispatchSnapshot | undefined>();
export function registerNodeDispatchMetricsProvider(store: object, fn: (() => GatewayNodeDispatchSnapshot | undefined) | null): void {
  if (fn) nodeDispatchProviderByStore.set(store, fn); else nodeDispatchProviderByStore.delete(store);
}

export { buildMonitorSpendAsync, DEFAULT_SPEND_WINDOW, SPEND_WINDOWS } from './monitor-spend.ts';
export type { SpendWindowSpec } from './monitor-spend.ts';
export { handleOpsCatalog } from './ops-catalog.ts';

export async function handleAgentsAndOps(r: RouteRequest): Promise<boolean> {
  const { ctx, req, res, method, url, pathname } = r;
  const managedRuntime = isManagedRuntimeMode(ctx.env ?? process.env);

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
    const cacheKey = `agents|${JSON.stringify([filter.names ?? null, filter.q ?? null, filter.status ?? null, filter.kind ?? null, filter.project ?? null, filter.after ?? null, filter.cursor ?? null, filter.limit ?? null])}`;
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

  const agentInterruptMatch = /^\/api\/agents\/([^/]+)\/interrupt$/.exec(pathname);
  if (agentInterruptMatch && method === 'POST') {
    const session = admitAuth(ctx, req, res, 'owner');
    if (!session) return true;
    const body = await readJsonBody(req, ctx.config.maxBodyBytes);
    if (!checkIssueDbEpoch(r, body)) return true;
    const target = resolveTargetActor(ctx, safeDecodeURIComponent(agentInterruptMatch[1]));
    if (!target.trimmedActorId) {
      sendError(res, 400, 'BAD_REQUEST', 'actor id is required');
      return true;
    }
    if (body.includeChildren !== undefined && typeof body.includeChildren !== 'boolean') {
      sendError(res, 400, 'BAD_REQUEST', 'includeChildren must be a boolean');
      return true;
    }
    const includeChildren = body.includeChildren === true;
    const reason = extractInterruptReason(body);
    const parsedPending = parseCancelPendingScope(body, reason, isOwnerSession(session), target, includeChildren);
    if (!parsedPending.ok) {
      sendError(res, 400, 'BAD_REQUEST', parsedPending.message);
      return true;
    }
    const scope = parsedPending.cancelPending;
    // Owner Stop already carries the issue ID. Resolve workers here, including
    // handoffs that have not reached the Console's actor snapshot yet.
    const hasReroutedInflight = Boolean(
      scope !== 'all' &&
      'issueId' in scope &&
      scope.issueId &&
      scope.onlyInflight &&
      scope.clientMutationIds?.length &&
      hasReroutedIssueSayInflight(
        ctx.store.db,
        scope.issueId,
        target.canonicalActorId,
        scope.clientMutationIds,
      ),
    );
    if (includeChildren || hasReroutedInflight || (scope !== 'all' && 'issueId' in scope && scope.issueId && !scope.onlyInflight)) {
      const subtree = await interruptActorSubtree(ctx, target, reason, scope);
      invalidateAgentMutationCaches(ctx.store);
      sendJson(res, 200, buildSubtreeInterruptResponse(subtree, { includeChildren }));
      return true;
    }
    const single = await interruptSingleActor(ctx, target.canonicalActorId, reason, parsedPending.cancelPending);
    invalidateAgentMutationCaches(ctx.store);
    sendJson(res, 200, {
      ok: true,
      data: single.data,
      ...(single.cancelledViaBridge
        ? { nodeCancelled: true, nodeTurnId: single.cancelledTurnId, nodeId: single.cancelledNodeId }
        : {}),
    });
    return true;
  }

  const agentStopMatch = /^\/api\/agents\/([^/]+)\/stop$/.exec(pathname);
  if (agentStopMatch && method === 'POST') {
    const session = admitAuth(ctx, req, res, 'owner');
    if (!session) return true;
    const body = await readJsonBody(req, ctx.config.maxBodyBytes);
    if (!checkIssueDbEpoch(r, body)) return true;
    const target = resolveTargetActor(ctx, safeDecodeURIComponent(agentStopMatch[1]));
    if (!target.trimmedActorId) {
      sendError(res, 400, 'BAD_REQUEST', 'actor id is required');
      return true;
    }
    const reason = typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim() : 'stopped';
    if (body.workersOnly !== undefined && typeof body.workersOnly !== 'boolean') {
      sendError(res, 400, 'BAD_REQUEST', 'workersOnly must be a boolean');
      return true;
    }
    const { canonicalActorId } = target;
    if (body.workersOnly === true) {
      const rawIssueId = typeof body.issueId === 'string' ? body.issueId.trim() : '';
      if (!rawIssueId) {
        sendError(res, 400, 'BAD_REQUEST', 'issueId must be a non-empty string');
        return true;
      }
      const issueId = /^i\d+$/i.test(rawIssueId) ? rawIssueId.toUpperCase() : rawIssueId;
      const workerIds = listRunningIssueWorkers(ctx, canonicalActorId, issueId);
      const settled = await Promise.allSettled(workerIds.map(id => stopSingleActor(ctx, id, reason)));
      const stoppedActors: string[] = [];
      const workers: SingleActorStopOutcome[] = settled.map((item, idx) => {
        const agent = workerIds[idx]!;
        if (item.status === 'fulfilled') {
          if (item.value.stopped) stoppedActors.push(agent);
          return item.value;
        }
        return {
          agent,
          stopped: false,
          error: item.reason instanceof Error ? item.reason.message : String(item.reason),
        };
      });
      invalidateAgentMutationCaches(ctx.store);
      sendJson(res, 200, {
        ok: true,
        agent: canonicalActorId,
        issueId,
        workersOnly: true,
        stoppedCount: stoppedActors.length,
        stoppedActors,
        workers,
      });
      return true;
    }
    if (target.isRoot) {
      sendError(res, 409, 'CONFLICT', '主对话不能直接停用，如需打断当前回复请点击停止生成');
      return true;
    }
    const stopped = await stopSingleActor(ctx, canonicalActorId, reason);
    invalidateAgentMutationCaches(ctx.store);
    sendJson(res, 200, {
      ok: true,
      agent: stopped.agent,
      ...(stopped.nodeCancelled
        ? { nodeCancelled: true, nodeTurnId: stopped.nodeTurnId, nodeId: stopped.nodeId }
        : {}),
    });
    return true;
  }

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

  if (await handleOpsCatalog(r)) return true;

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

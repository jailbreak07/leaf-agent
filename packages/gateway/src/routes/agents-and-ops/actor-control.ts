import { chatStopScope } from '../../../../platform/src/index.ts';
import {
  hasReroutedIssueSayInflight,
  queryReroutedIssueSayTargetActorIds,
} from '../../../../store/src/index.ts';
import { sendError, sendJson } from '../../auth.ts';
import {
  admitAuth,
  getTurnControl,
  readJsonBody,
  safeDecodeURIComponent,
  type RouteRequest,
} from '../context.ts';
import { checkIssueDbEpoch } from '../issues-verbs.ts';
import {
  invalidateAgentMutationCaches,
  isOwnerSession,
  listRunningDescendantActorIds,
  runningIssueWorkers,
  resolveTargetActor,
  type ResolvedActorTarget,
} from './actor-lookup.ts';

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
  const activeBefore = getTurnControl(ctx)?.getActiveActorTurn(actorId, true) ?? null;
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
      ? getTurnControl(ctx)?.cancelActorTurn(actorId, chatStopScope(reason) ? reason : 'owner_stop',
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
  const activeBefore = getTurnControl(ctx)?.getActiveActorTurn(actorId) ?? null;
  if (ctx.bridge.killActor) {
    await ctx.bridge.killActor(actorId, reason);
  } else {
    await ctx.bridge.interruptActor(actorId, reason);
  }
  const nodeCancel = activeBefore
    ? getTurnControl(ctx)?.cancelActorTurn(actorId, reason, { expectedTurnId: activeBefore.turnId })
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
      ? runningIssueWorkers(ctx, target.canonicalActorId, issueId).map(row => row.id)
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

export async function handleAgentControlRoutes(r: RouteRequest): Promise<boolean> {
  const { ctx, req, res, method, pathname } = r;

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
      const selected = runningIssueWorkers(ctx, canonicalActorId, issueId);
      const settled = await Promise.allSettled(selected.map(async ({ id, shared }): Promise<SingleActorStopOutcome> => {
        if (!shared) return stopSingleActor(ctx, id, reason);
        // Revalidate against the live claim under the kernel write lock. A
        // mixed turn releases its remaining inputs instead of killing the actor.
        const result = await interruptSingleActor(ctx, id, reason, { issueId });
        return { agent: id, stopped: result.interrupted, ...(result.cancelledViaBridge ? {
          nodeCancelled: true, nodeTurnId: result.cancelledTurnId, nodeId: result.cancelledNodeId,
        } : {}) };
      }));
      const stoppedActors: string[] = [];
      const workers: SingleActorStopOutcome[] = settled.map((item, idx) => {
        const agent = selected[idx]!.id;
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

  return false;
}

import { isClosedIssueStatus, normalizeInboxSeq } from '../../../../store/src/index.ts';
import { sendError, sendJson, type SessionState } from '../../auth.ts';
import type { WireIssue } from '../../ro-store.ts';
import { admitAuth, readJsonBody, type RouteRequest } from '../context.ts';
import { invalidateResponseCacheDomain } from '../response-cache.ts';
import { invalidateSyncReadDomains } from '../sync-and-sse.ts';
import { rejectOverBudget } from '../workspace-budget.ts';
import {
  isNonUserActor,
  isOwnerProtectedIssue,
  isSchedulableActorStatus,
  isUserOrOwnerAssignee,
  resolveReturnTarget,
} from './routing.ts';
import {
  admitTaskCwd,
  checkIssueDbEpoch,
  isOwnerRole,
  issueIdempotencyKey,
  issueMetaPatch,
  parseInlineResolveRequestsBody,
  resolveHttpCloseActor,
  sendKernelErrorIfBadRequest,
} from './validation.ts';

export type IssueVerb = 'say' | 'close' | 'reopen';

async function handleIssueSay(
  r: RouteRequest,
  session: SessionState,
  existing: WireIssue,
  body: Record<string, unknown>,
  rootId: string,
): Promise<boolean> {
  const { ctx, res } = r;
  const text = typeof body.text === 'string' ? body.text : '';
  if (!text.trim()) {
    sendError(res, 400, 'BAD_REQUEST', 'text is required');
    return true;
  }
  if (!admitTaskCwd(r, session, body.taskCwd)) return true;
  const hasSaySignal = body.ownerSignal !== undefined || body.owner_signal !== undefined;
  if (!isOwnerRole(session) && hasSaySignal && existing.owner_exposed_at != null) {
    sendError(res, 403, 'FORBIDDEN', 'Owner session required for protected issue reply fields');
    return true;
  }
  if (hasSaySignal) {
    sendError(res, 400, 'BAD_REQUEST', 'ownerSignal is not allowed on user-originated issue replies');
    return true;
  }
  const explicitTo = isNonUserActor(body.to) ? body.to.trim() : null;
  let primaryTarget = explicitTo ?? resolveReturnTarget(ctx.store, existing, rootId, 'reply');
  if (body.taskCwd !== undefined && (!rootId || primaryTarget !== rootId)) {
    sendError(res, 400, 'BAD_REQUEST', 'A task directory can only be assigned to the root actor');
    return true;
  }
  if (rejectOverBudget(r, primaryTarget)) return true;
  const clientMutationId = issueIdempotencyKey(body);
  const replyTo = typeof body.replyTo === 'string' && body.replyTo.trim() ? body.replyTo.trim() : null;
  const rawSeenSeq = body.seenSeq !== undefined ? body.seenSeq : body.lastReadSeq;
  let seenSeq: number | undefined;
  if (rawSeenSeq !== undefined) {
    if (typeof rawSeenSeq !== 'number' || !Number.isSafeInteger(rawSeenSeq) || rawSeenSeq < 0) {
      sendError(res, 400, 'INVALID_PARAMS', 'seenSeq must be a non-negative safe integer');
      return true;
    }
    seenSeq = normalizeInboxSeq(rawSeenSeq);
  }
  const seenRequestSeqs = body.seenRequestSeqs;
  if (
    seenRequestSeqs !== undefined &&
    (!Array.isArray(seenRequestSeqs) || !seenRequestSeqs.every((seq) => Number.isSafeInteger(seq) && seq > 0))
  ) {
    sendError(res, 400, 'INVALID_PARAMS', 'seenRequestSeqs must be an array of positive safe integers');
    return true;
  }
  const parsedResolves = parseInlineResolveRequestsBody(body, existing.id);
  if (parsedResolves.error) {
    sendError(res, 400, 'BAD_REQUEST', parsedResolves.error);
    return true;
  }
  const resolveRequests = parsedResolves.bindings;
  const payload = {
    issueId: existing.id,
    text,
    ...(body.source === 'cli' ? { source: 'cli' as const } : {}),
    ...(body.noInterrupt === true ? { noInterrupt: true } : {}),
    images: Array.isArray(body.images) ? body.images : [],
    files: Array.isArray(body.files) ? body.files : [],
    replyTo,
    ...(clientMutationId ? { clientMutationId } : {}),
  };
  const trimmedRootId = isNonUserActor(rootId) ? rootId.trim() : null;
  const primaryAgent = ctx.store.getAgent(primaryTarget);
  const canPipelineSilentCc = Boolean(
    trimmedRootId &&
      trimmedRootId !== primaryTarget &&
      !clientMutationId &&
      resolveRequests.length === 0 &&
      seenSeq === undefined &&
      seenRequestSeqs === undefined &&
      (existing.status === 'doing' || existing.status === 'todo') &&
      primaryAgent &&
      isSchedulableActorStatus(primaryAgent.status),
  );
  const primaryReq = {
    targetActorId: primaryTarget,
    senderId: 'user',
    kind: 'issue_say' as const,
    refId: existing.id,
    readUrgency: 'now' as const,
    ...(replyTo ? { replyTo } : {}),
    ...(resolveRequests.length > 0 ? { resolveRequests } : {}),
    ...(seenSeq !== undefined ? { seenSeq } : {}),
    ...(seenRequestSeqs !== undefined ? { seenRequestSeqs } : {}),
    ...(clientMutationId ? { dedupKey: `cmid:${clientMutationId}` } : {}),
    payload: {
      ...payload,
      ...(body.taskCwd !== undefined ? { taskCwd: body.taskCwd } : {}),
      issueReplyRoute: explicitTo || body.taskCwd !== undefined ? 'explicit' : 'assignee',
    },
  };
  const buildCcReq = (target: string) => ({
    targetActorId: trimmedRootId!,
    senderId: 'user',
    kind: 'issue_say' as const,
    refId: existing.id,
    readUrgency: 'next' as const,
    ...(clientMutationId ? { dedupKey: `cmid:${clientMutationId}:cc` } : {}),
    payload: { ...payload, cc: true, routedTo: target },
  });
  const primaryPromise = ctx.bridge.postInbox(primaryReq);
  // Pipeline independent silent coordinator CC on the same FIFO IPC stream when primary
  // routing cannot change or fail validation, avoiding an extra serial round-trip stall.
  const pipelinedCcPromise = canPipelineSilentCc
    ? ctx.bridge.postInbox(buildCcReq(primaryTarget)).catch(() => null)
    : null;
  let primaryPosted: { inboxSeq: number; syncSeq: number; targetActorId?: string };
  try {
    primaryPosted = await primaryPromise;
  } catch (err) {
    if (sendKernelErrorIfBadRequest(res, err)) return true;
    throw err;
  }
  // A retry must keep the original route, including the decision to CC the coordinator.
  primaryTarget = primaryPosted.targetActorId ?? primaryTarget;
  let lastSyncSeq = primaryPosted.syncSeq;
  const deliveredTargets: string[] = [primaryTarget];
  const ccActorIds: string[] = [];
  if (pipelinedCcPromise) {
    const ccPosted = await pipelinedCcPromise;
    if (ccPosted) {
      if (ccPosted.syncSeq > lastSyncSeq) lastSyncSeq = ccPosted.syncSeq;
      ccActorIds.push(trimmedRootId!);
    }
  } else if (trimmedRootId && trimmedRootId !== primaryTarget) {
    try {
      const ccPosted = await ctx.bridge.postInbox(buildCcReq(primaryTarget));
      if (ccPosted.syncSeq > lastSyncSeq) lastSyncSeq = ccPosted.syncSeq;
      ccActorIds.push(trimmedRootId);
    } catch {
      /* Best-effort silent CC to Master */
    }
  }
  invalidateResponseCacheDomain(ctx.store, 'issues');
  invalidateSyncReadDomains(ctx.store);
  sendJson(res, 200, {
    ok: true,
    seq: lastSyncSeq,
    ...(clientMutationId ? { clientMutationId } : {}),
    input: {
      seq: primaryPosted.inboxSeq,
      issueId: existing.id,
      targetActorId: primaryTarget,
      targetActorIds: deliveredTargets,
      ...(ccActorIds.length > 0 ? { ccActorIds } : {}),
      text,
    },
  });
  return true;
}

async function handleIssueCloseOrReopen(
  r: RouteRequest,
  session: SessionState,
  existing: WireIssue,
  body: Record<string, unknown>,
  rootId: string,
  verb: 'close' | 'reopen',
): Promise<boolean> {
  const { ctx, res } = r;
  if (!isOwnerRole(session) && isOwnerProtectedIssue(ctx.store, existing)) {
    sendError(
      res,
      403,
      'FORBIDDEN',
      `Owner session required to ${verb} an owner-assigned or pending-request issue`,
    );
    return true;
  }

  if (
    body.status !== undefined &&
    !(verb === 'close' ? ['done', 'cancelled'] : ['todo', 'doing']).includes(String(body.status))
  ) {
    sendError(res, 400, 'BAD_REQUEST', 'Invalid target issue status');
    return true;
  }
  const rawAssignee =
    verb === 'reopen'
      ? body.assignee_id !== undefined
        ? body.assignee_id
        : body.assignee !== undefined
          ? body.assignee
          : undefined
      : undefined;
  if (rawAssignee !== undefined && rawAssignee !== null && typeof rawAssignee !== 'string') {
    sendError(res, 400, 'BAD_REQUEST', 'assignee_id must be a string or null');
    return true;
  }
  const nextAssignee = rawAssignee as string | null | undefined;
  if (verb === 'reopen' && !isOwnerRole(session) && isUserOrOwnerAssignee(nextAssignee)) {
    sendError(res, 403, 'FORBIDDEN', 'Owner session required to assign owner-level issues');
    return true;
  }
  const isCancel =
    body.cancel === true || body.status === 'cancelled' || body.reason === 'not_planned' || body.reason === 'cancelled';
  const nextStatus = verb === 'close' ? (isCancel ? 'cancelled' : 'done') : body.status === 'doing' ? 'doing' : 'todo';
  const nextMeta: Record<string, unknown> = {};
  const unset: string[] = [];
  const closeSummary =
    verb === 'close'
      ? typeof body.summary === 'string'
        ? body.summary
        : typeof body.result === 'string'
          ? body.result
          : ''
      : undefined;
  const idempotencyKey = issueIdempotencyKey(body);
  if (verb === 'close') {
    if (typeof body.reason === 'string') nextMeta.closeReason = body.reason;
    // F16: Never resurrect stale `meta.result` on a new close; keep legacy body.result only if explicitly passed without summary.
    if (typeof body.summary !== 'string' && typeof body.result === 'string') {
      nextMeta.result = body.result;
    } else {
      unset.push('result');
    }
  } else {
    unset.push('closeReason', 'stage', 'revisitAt');
  }
  const mutationActor = resolveHttpCloseActor(session);
  let updated: { id: string; seq: number };
  try {
    updated = await ctx.bridge.updateIssue({
      id: existing.id,
      status: nextStatus,
      deferUntil: null,
      updatedBy: mutationActor,
      ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
      ...(verb === 'reopen' && nextAssignee !== undefined ? { assigneeId: nextAssignee } : {}),
      ...(verb === 'close'
        ? {
            ownerSignal: 'quiet' as const,
            closeSummary: closeSummary ?? '',
            closedBy: mutationActor,
          }
        : {}),
      ...issueMetaPatch(nextMeta, unset),
    });
  } catch (err) {
    if (sendKernelErrorIfBadRequest(res, err)) return true;
    throw err;
  }
  let lastSeq = updated.seq;
  let readAckTarget: string | null = null;
  const hasReplyText = typeof body.text === 'string' && body.text.trim().length > 0;
  if (
    verb === 'close' &&
    !isClosedIssueStatus(existing.status) &&
    !isCancel &&
    !hasReplyText &&
    existing.owner_exposed_at != null &&
    isOwnerRole(session)
  ) {
    const returnTarget = resolveReturnTarget(ctx.store, existing, rootId, 'ack');
    if (isNonUserActor(returnTarget)) {
      try {
        const ack = await ctx.bridge.postInbox({
          targetActorId: returnTarget,
          senderId: 'user',
          kind: 'issue.read',
          refId: existing.id,
          readUrgency: 'next',
          payload: { issueId: existing.id, title: existing.title, status: nextStatus, ack: 'read', closedAt: Date.now() },
        });
        lastSeq = ack.syncSeq;
        readAckTarget = returnTarget;
      } catch {
        /* Best-effort quiet ack if historical creator/owner no longer exists */
      }
    }
  }
  invalidateResponseCacheDomain(ctx.store, 'issues');
  invalidateSyncReadDomains(ctx.store);
  sendJson(res, 200, {
    ok: true,
    seq: lastSeq,
    issue: ctx.store.getIssueById(existing.id),
    ...(readAckTarget ? { readAckTarget } : {}),
  });
  return true;
}

export async function handleIssueVerb(
  r: RouteRequest,
  issueIdParam: string,
  verb: IssueVerb,
): Promise<boolean> {
  const { ctx, req, res } = r;
  const session = admitAuth(ctx, req, res, verb === 'say' ? 'owner' : 'user');
  if (!session) return true;
  const body = await readJsonBody(req, ctx.config.maxBodyBytes);
  if (!checkIssueDbEpoch(r, body)) return true;
  const existing = ctx.store.getIssueById(issueIdParam);
  if (!existing) {
    sendError(res, 404, 'NOT_FOUND', `Issue not found: ${issueIdParam}`);
    return true;
  }
  const rootId = ctx.store.getRootActorId();

  if (verb === 'say') {
    return handleIssueSay(r, session, existing, body, rootId);
  }
  return handleIssueCloseOrReopen(r, session, existing, body, rootId, verb);
}

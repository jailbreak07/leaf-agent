import { changeIssueLead, recoverIssueLead } from '../issue-sessions.ts';
import {
  deliveredInboxSqlPredicate,
  isClosedIssueStatus,
  isTrustedOwnerSenderId,
  normalizeInboxSeq,
  parseParticipants,
  type OwnerSignal,
} from '../../../../../store/src/index.ts';
import type { GroupCommitTx } from '../../../store/group-commit.ts';
import { extractInboxPayloadText, isTerminalActorStatus } from '../../../store/schema.ts';
import type { PreExtractedDeliverableBody } from '../../../store/search-index-writer.ts';
import type { InboxPostInput } from '../../types.ts';
import {
  makeBadRequest,
  makeFailedPrecondition,
  safeParseMeta,
  type KernelHandlerContext,
} from '../handler-context.ts';
import { execIssueUpdate } from '../issues.ts';
import { parseOwnerSignalInput } from '../issue-owner-state.ts';
import {
  allocateNextOwnerRequestNumInTx,
  autoResolveOpenOwnerRequestsInTx,
  createOwnerRequestInTx,
  normalizeInlineResolveBindings,
  parseQuotedOwnerRequestSeqs,
  resolveOwnerRequestsInTx,
  validateNeedsReplyTargetInTx,
} from '../issue-requests.ts';
import { makePermissionDeniedError } from '../subtree-authz.ts';

type InlineResolveBindings = ReturnType<typeof normalizeInlineResolveBindings>;

function issueReplyActor(ctx: KernelHandlerContext, rawId: unknown) {
  const id = typeof rawId === 'string' ? rawId.trim() : '';
  if (!id || isTrustedOwnerSenderId(id)) return null;
  const actor = ctx.stmts.stmtSelectActorStatus.get(id) as { status: string; kind: string } | undefined;
  const status = actor?.status.trim().toLowerCase();
  if (!actor || !status || isTerminalActorStatus(status) || status === 'done' || status === 'stopped') return null;
  return { id, kind: actor.kind, paused: status === 'held' };
}

export interface ResolvedIssueReply {
  id: string;
  targetActorId: string;
  toLead: boolean;
  reassignTo?: string;
  resume: boolean;
}

// The gateway's snapshot can predate a close, handoff or worker exit. Resolve
// ownership and delivery together, only for a fresh primary Owner reply.
export function resolveIssueReplyInTx(
  ctx: KernelHandlerContext,
  id: string,
  requestedId: string,
  route: 'assignee' | 'explicit' | undefined,
  now: number,
  tx?: GroupCommitTx,
): ResolvedIssueReply {
  const issue = ctx.stmts.stmtSelectIssue.get(id) as {
    status: string;
    assignee_id: string | null;
    lead_actor_id: string | null;
    defer_until: number | null;
    created_by: string;
    participants: string;
    meta: string;
  };
  const meta = safeParseMeta(issue.meta);
  const assignee = issueReplyActor(ctx, issue.assignee_id);
  const useLead = route !== 'explicit' && !!issue.lead_actor_id;
  const stale = useLead && issue.lead_actor_id &&
    !recoverIssueLead(ctx, id, issue.lead_actor_id, now);
  if (stale) changeIssueLead(ctx, id, null, now, 'fallback', tx);
  const lead = issueReplyActor(ctx, issue.lead_actor_id);
  let target = route === 'assignee' || useLead ? (stale ? null : lead ?? assignee) : issueReplyActor(ctx, requestedId);
  if (route !== 'assignee' && !useLead && !target) {
    throw makeFailedPrecondition(`Cannot post inbox message to terminal actor ${requestedId}`);
  }
  if (route === 'assignee' && !lead && !stale && assignee?.paused) {
    // A temporary pause retains ownership. Recheck the same coordinators as
    // resolveReturnTarget against the current issue, even if the old project is still live.
    target = null;
    const filer = [meta.created_by, meta.createdBy, meta.filer, meta.filedBy, meta.filed_by].find(
      (v) => typeof v === 'string' && v.trim() && !isTrustedOwnerSenderId(v),
    );
    for (const candidate of [issue.created_by, filer, ...parseParticipants(issue.participants)]) {
      const actor = issueReplyActor(ctx, candidate);
      if (actor && !actor.paused && actor.kind === 'root') {
        target = actor;
        break;
      }
    }
  }
  let reassignTo: string | undefined;
  if (!target || !assignee) {
    const rootRow = ctx.stmts.stmtSelectRootActor.get() as { id: string } | undefined;
    const root = issueReplyActor(ctx, rootRow?.id ?? null);
    if (!root || root.paused) throw makeFailedPrecondition('No active root for issue reply');
    target ??= root;
    if (!assignee) reassignTo = root.id;
  }
  return {
    id,
    targetActorId: target.id,
    toLead: target.id === issue.lead_actor_id && !stale,
    reassignTo,
    // A gateway follow-up starts an assigned todo. An ordinary inbox comment
    // on a runnable todo only touches it.
    resume:
      !assignee ||
      isClosedIssueStatus(issue.status) ||
      issue.defer_until !== null ||
      (route !== undefined && issue.status === 'todo') ||
      meta.stage === 'parked',
  };
}

export function validateAndPrepareOwnerSignalAndNeedsReply(
  ctx: KernelHandlerContext,
  params: {
    msg: InboxPostInput;
    payloadObj: Record<string, unknown> | null;
    resolvedCaller: { callerActorId: string; isRoot: boolean } | null;
    isIssueSay: boolean;
    isFromOwner: boolean;
    targetActorId: string;
    normalizedRefId: string | null;
    rawResolveRequests: InboxPostInput['resolveRequests'];
  },
): {
  payloadObj: Record<string, unknown> | null;
  needsReply: boolean;
  pendingRequestIssueId: string | null;
  pendingRequestNum: number | null;
  resolvedSignal: OwnerSignal | undefined;
} {
  const {
    msg,
    resolvedCaller,
    isIssueSay,
    isFromOwner,
    targetActorId,
    normalizedRefId,
    rawResolveRequests,
  } = params;
  let { payloadObj } = params;

  const topExplicitSignal = parseOwnerSignalInput(msg.ownerSignal, 'inbox.post');
  const payloadExplicitSignal =
    isIssueSay && payloadObj && payloadObj.signal !== undefined && payloadObj.signal !== null
      ? parseOwnerSignalInput(payloadObj.signal, 'inbox.post')
      : undefined;
  if (
    topExplicitSignal !== undefined &&
    payloadExplicitSignal !== undefined &&
    topExplicitSignal !== payloadExplicitSignal
  ) {
    const err = new Error(
      `Conflicting ownerSignal "${topExplicitSignal}" vs payload.signal "${payloadExplicitSignal}" in inbox.post`,
    ) as Error & { code?: string };
    err.code = 'INVALID_ARGUMENT';
    throw err;
  }
  const explicitSignal = topExplicitSignal ?? payloadExplicitSignal;
  if (resolvedCaller && !resolvedCaller.isRoot && explicitSignal !== undefined) {
    throw makePermissionDeniedError(
      `PERMISSION_DENIED: non-root actor "${resolvedCaller.callerActorId}" cannot set ownerSignal "${explicitSignal}" in inbox.post`,
    );
  }
  const needsReply =
    (isIssueSay && targetActorId === 'user' && explicitSignal === 'needs_decision' && !payloadObj?.cc) ||
    msg.needsReply === true ||
    payloadObj?.needsReply === true ||
    payloadObj?.needs_reply === true;

  if (msg.seenRequestSeqs !== undefined) {
    if (
      !Array.isArray(msg.seenRequestSeqs) ||
      !msg.seenRequestSeqs.every((seq) => Number.isSafeInteger(seq) && seq > 0)
    ) {
      throw makeBadRequest('seenRequestSeqs must be an array of positive safe integers');
    }
    if (rawResolveRequests?.length) throw makeBadRequest('Cannot combine seenRequestSeqs with resolveRequests');
  }

  let pendingRequestIssueId: string | null = null;
  let pendingRequestNum: number | null = null;
  if (needsReply) {
    const validated = validateNeedsReplyTargetInTx(ctx.db.raw, {
      issueId: normalizedRefId,
      targetActorId,
      isFromOwner,
    });
    pendingRequestIssueId = validated.issueId;
    pendingRequestNum = allocateNextOwnerRequestNumInTx(ctx.db.raw, validated.issueId);
  }

  const resolvedSignal: OwnerSignal | undefined =
    explicitSignal !== undefined
      ? explicitSignal
      : needsReply
        ? 'needs_decision'
        : isIssueSay && !isFromOwner
          ? targetActorId === 'user'
            ? 'notify'
            : 'quiet'
          : undefined;

  if (resolvedSignal !== undefined || needsReply) {
    payloadObj =
      payloadObj !== null
        ? { ...payloadObj }
        : { text: typeof msg.payload === 'string' ? msg.payload : '' };
    if (resolvedSignal !== undefined) {
      payloadObj.signal = resolvedSignal;
    }
    if (needsReply && pendingRequestNum !== null) {
      payloadObj.needsReply = true;
      payloadObj.requestRef = `Q${pendingRequestNum}`;
    }
  }

  return { payloadObj, needsReply, pendingRequestIssueId, pendingRequestNum, resolvedSignal };
}

export function resolveOwnerRequestsOnInboxPostInTx(
  ctx: KernelHandlerContext,
  params: {
    msg: InboxPostInput;
    payloadObj: Record<string, unknown> | null;
    inspectedPayloadObj: Record<string, unknown> | null;
    inboxSeq: number;
    now: number;
    deliverAt: number;
    isFutureScheduled: boolean;
    isFromOwner: boolean;
    isSystemRecallNotice: boolean;
    primaryReply: boolean;
    isInlineActorCaller: boolean;
    callerId: string;
    existingRefIssue: { id: string } | undefined;
    normalizedRefId: string | null;
    needsReply: boolean;
    pendingRequestIssueId: string | null;
    pendingRequestNum: number | null;
    bindings: InlineResolveBindings;
    issueReply: ResolvedIssueReply | null;
    tx?: GroupCommitTx;
    preExtractedBodies?: ReadonlyMap<string, PreExtractedDeliverableBody | null>;
  },
): {
  explicitSeenSeq: number | null;
  isImOwnerReply: boolean;
  imDeliveredCeilingSeq: number | null;
  resolvedOwnerRequestMaxSeq: number | null;
} {
  const {
    msg,
    payloadObj,
    inspectedPayloadObj,
    inboxSeq,
    now,
    deliverAt,
    isFutureScheduled,
    isFromOwner,
    isSystemRecallNotice,
    primaryReply,
    isInlineActorCaller,
    callerId,
    existingRefIssue,
    normalizedRefId,
    needsReply,
    pendingRequestIssueId,
    pendingRequestNum,
    bindings,
    issueReply,
    tx,
    preExtractedBodies,
  } = params;

  const inboxTextForReq = extractInboxPayloadText(payloadObj ?? msg.payload);
  if (needsReply && pendingRequestIssueId && pendingRequestNum !== null) {
    createOwnerRequestInTx(ctx.db.raw, {
      inboxSeq,
      issueId: pendingRequestIssueId,
      requestNum: pendingRequestNum,
      senderId: msg.senderId,
      text: inboxTextForReq,
      createdAt: isFutureScheduled ? deliverAt : now,
    });
    // P3-4: Future-scheduled needsReply messages must NOT latch owner_exposed_at before deliverAt <= now.
    if (!isFutureScheduled) {
      ctx.stmts.stmtLatchIssueOwnerExposed.run(now, pendingRequestIssueId);
    }
  }
  const rawSourceCreatedAt =
    msg.sourceCreatedAt !== undefined && msg.sourceCreatedAt !== null
      ? msg.sourceCreatedAt
      : (payloadObj?.sourceCreatedAt ?? inspectedPayloadObj?.sourceCreatedAt);
  const ownerReplyMaxCreatedAt =
    typeof rawSourceCreatedAt === 'number' && Number.isFinite(rawSourceCreatedAt) && rawSourceCreatedAt > 0
      ? Math.min(Math.floor(rawSourceCreatedAt), now)
      : null;
  const rawSeenSeq =
    msg.seenSeq !== undefined ? msg.seenSeq : (payloadObj?.seenSeq ?? inspectedPayloadObj?.seenSeq);
  const explicitSeenSeq =
    typeof rawSeenSeq === 'number' && Number.isSafeInteger(rawSeenSeq) && rawSeenSeq >= 0
      ? normalizeInboxSeq(rawSeenSeq)
      : null;
  const isImOwnerReply = isFromOwner && msg.senderId.startsWith('im:') && !isSystemRecallNotice;
  let imDeliveredCeilingSeq: number | null = null;
  if (isFromOwner && existingRefIssue && normalizedRefId && explicitSeenSeq === null) {
    const imDeliveredSql = `
      SELECT MAX(seq) AS max_seq
      FROM inbox
      WHERE target_actor_id = 'user'
        AND ref_id = ?
        AND seq < ?
        AND drained_at IS NOT NULL
        AND ${deliveredInboxSqlPredicate('inbox')}
        ${ownerReplyMaxCreatedAt !== null ? 'AND created_at <= ?' : ''}
    `;
    const imDeliveredParams: Array<string | number> = [normalizedRefId, inboxSeq, now];
    if (ownerReplyMaxCreatedAt !== null) imDeliveredParams.push(ownerReplyMaxCreatedAt);
    const row = ctx.db.raw.prepare(imDeliveredSql).get(...imDeliveredParams) as
      | { max_seq: number | null }
      | undefined;
    const rawMax = row?.max_seq;
    if (typeof rawMax === 'number' && Number.isSafeInteger(rawMax) && rawMax > 0) {
      imDeliveredCeilingSeq = normalizeInboxSeq(rawMax);
    }
  }
  let resolvedOwnerRequestMaxSeq: number | null = null;
  const quotedOwnerRequestSeqs = parseQuotedOwnerRequestSeqs(inboxTextForReq);
  const quotedSeenRequestSeqs =
    msg.seenRequestSeqs !== undefined && quotedOwnerRequestSeqs.length > 0
      ? quotedOwnerRequestSeqs.filter((seq) => msg.seenRequestSeqs!.includes(seq))
      : undefined;
  const seenRequestSeqs =
    msg.seenRequestSeqs !== undefined
      ? quotedSeenRequestSeqs && quotedSeenRequestSeqs.length > 0
        ? quotedSeenRequestSeqs
        : msg.seenRequestSeqs
      : quotedOwnerRequestSeqs.length > 0
        ? quotedOwnerRequestSeqs
        : undefined;
  if (bindings.length > 0) {
    const effectiveResolver = callerId || (isFromOwner ? 'user' : msg.senderId);
    const resolveRes = resolveOwnerRequestsInTx(ctx, {
      bindings: [...bindings],
      isActorCaller: isInlineActorCaller,
      callerActorId: isInlineActorCaller ? effectiveResolver : null,
      resolvedBy: effectiveResolver,
      sourceSeq: inboxSeq,
      now,
    });
    if (isFromOwner && normalizedRefId) {
      for (const { request: r } of resolveRes.resolved) {
        if (
          r.issueId === normalizedRefId &&
          r.resolvedReason === 'answered' &&
          Number.isSafeInteger(r.inboxSeq) &&
          r.inboxSeq > 0
        ) {
          resolvedOwnerRequestMaxSeq = Math.max(resolvedOwnerRequestMaxSeq ?? 0, r.inboxSeq);
        }
      }
    }
  } else if (primaryReply) {
    // An ordinary Owner reply on an issue deterministically resolves
    // earlier delivered open `owner_requests` on that issue without mutating `approvals`.
    // R72 #3: When a reliable external IM source timestamp is present, only resolve requests
    // that already existed at or before the reply was authored so delayed webhooks never
    // swallow newer questions created during network/delivery lag.
    // Also constrain auto-resolution to explicit `seenSeq` (e.g. Feishu quote-reply to Q1
    // while Q2 is unsent/newer) and, for unquoted IM replies once prior outbound rows were
    // delivered, to the already-delivered (`drained_at IS NOT NULL`) ceiling so unsent asks stay open.
    const rawQuoteOnlyReply =
      msg.seenRequestSeqs === undefined && quotedOwnerRequestSeqs.length > 0 && explicitSeenSeq === null;
    const autoResolveCeilingSeq =
      msg.seenRequestSeqs !== undefined
        ? null
        : explicitSeenSeq !== null
          ? explicitSeenSeq
          : rawQuoteOnlyReply
            ? (imDeliveredCeilingSeq ?? 0)
            : isImOwnerReply
              ? imDeliveredCeilingSeq
              : null;
    if (autoResolveCeilingSeq !== 0) {
      const autoResolveMaxInboxSeq =
        autoResolveCeilingSeq !== null ? Math.min(inboxSeq, autoResolveCeilingSeq + 1) : inboxSeq;
      const autoRes = autoResolveOpenOwnerRequestsInTx(ctx, {
        issueId: normalizedRefId!,
        reason: 'answered',
        resolvedBy: callerId || msg.senderId || 'user',
        sourceSeq: inboxSeq,
        maxInboxSeq: autoResolveMaxInboxSeq,
        seenRequestSeqs,
        ...(ownerReplyMaxCreatedAt !== null ? { maxCreatedAt: ownerReplyMaxCreatedAt } : {}),
        now,
      });
      for (const r of autoRes.resolved) {
        if (r.issueId === normalizedRefId && Number.isSafeInteger(r.inboxSeq) && r.inboxSeq > 0) {
          resolvedOwnerRequestMaxSeq = Math.max(resolvedOwnerRequestMaxSeq ?? 0, r.inboxSeq);
        }
      }
    }
  }
  if (issueReply?.resume) {
    // Repair a lost executor without treating it as an intentional handoff,
    // which would obsolete requests outside the Owner's seenRequestSeqs.
    if (issueReply.reassignTo) {
      ctx.db.raw.prepare('UPDATE issues SET assignee_id = ? WHERE id = ?').run(issueReply.reassignTo, issueReply.id);
    }
    execIssueUpdate(
      ctx,
      {
        id: issueReply.id,
        status: 'doing',
        deferUntil: null,
        updatedBy: 'user',
        metaPatch: {},
        unsetMeta: ['closeReason', 'stage', 'snooze', 'revisitAt'],
      },
      now,
      tx,
      preExtractedBodies,
    );
  }
  return { explicitSeenSeq, isImOwnerReply, imDeliveredCeilingSeq, resolvedOwnerRequestMaxSeq };
}

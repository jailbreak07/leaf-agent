import {
  deliveredInboxSqlPredicate,
  isClosedIssueStatus,
  isOwnerInboxMessage,
  normalizeInboxSeq,
  normalizeOwnerSignal,
  parseTabSeenJson,
  resolveEffectiveOwnerSignal,
  shouldExposeIssueForInboxMessage,
  type OwnerSignal,
} from '../../../../../store/src/index.ts';
import { syncInboxDeliverablesInTx } from '../../../store/deliverables-backfill.ts';
import { extractInboxPayloadText } from '../../../store/schema.ts';
import {
  enqueueExistingDeliverablesRefreshInTx,
  type PreExtractedDeliverableBody,
} from '../../../store/search-index-writer.ts';
import type { InboxPostInput } from '../../types.ts';
import { safeParseMeta, type KernelHandlerContext } from '../handler-context.ts';

export function syncIssueExposureAndOwnerStateInTx(
  ctx: KernelHandlerContext,
  params: {
    msg: InboxPostInput;
    payloadObj: Record<string, unknown> | null;
    resolvedCaller: { callerActorId: string; isRoot: boolean } | null;
    targetActorId: string;
    resolvedIssueRefId: string | null;
    normalizedRefId: string | null;
    resolvedSignal: OwnerSignal | undefined;
    isFutureScheduled: boolean;
    isFromOwner: boolean;
    isCcMessage: boolean;
    isIssueSay: boolean;
    primaryReply: boolean;
    leadOutput: boolean;
    isSystemRecallNotice: boolean;
    explicitSeenSeq: number | null;
    isImOwnerReply: boolean;
    imDeliveredCeilingSeq: number | null;
    resolvedOwnerRequestMaxSeq: number | null;
    now: number;
  },
): void {
  const {
    msg,
    payloadObj,
    resolvedCaller,
    targetActorId,
    resolvedIssueRefId,
    normalizedRefId,
    resolvedSignal,
    isFutureScheduled,
    isFromOwner,
    isCcMessage,
    isIssueSay,
    primaryReply,
    isSystemRecallNotice,
    explicitSeenSeq,
    isImOwnerReply,
    imDeliveredCeilingSeq,
    resolvedOwnerRequestMaxSeq,
    now,
  } = params;

  // F07: Unified first-exposure latch shared with timers & startup reconciliation.
  // Latches any non-future, non-quiet Owner-facing issue-linked message (including `kind: 'message'`).
  const isOwnerExposedMessage =
    !isFutureScheduled &&
    Boolean(resolvedIssueRefId) &&
    shouldExposeIssueForInboxMessage({
      refId: resolvedIssueRefId,
      kind: msg.kind,
      targetActorId,
      senderId: msg.senderId,
      signal: resolvedSignal ?? (typeof payloadObj?.signal === 'string' ? payloadObj.signal : null),
      cc: payloadObj?.cc,
    });
  if (isOwnerExposedMessage && resolvedIssueRefId) {
    ctx.stmts.stmtLatchIssueOwnerExposed.run(now, resolvedIssueRefId);
    // When a brand-new user-facing AI reply arrives on an already-closed issue (excluding
    // synthetic `issue.closed` records), latch `meta.closedUnread = true` so the issue re-enters
    // Owner's unread queue until read again.
    if (
      !isFromOwner &&
      targetActorId === 'user' &&
      !isCcMessage &&
      resolvedSignal !== 'quiet' &&
      msg.kind.trim().toLowerCase() !== 'issue.closed'
    ) {
      const closedIssueRow = ctx.db.raw
        .prepare(`SELECT status, meta FROM issues WHERE id = ? LIMIT 1`)
        .get(resolvedIssueRefId) as { status: string; meta: string } | undefined;
      if (closedIssueRow && isClosedIssueStatus(closedIssueRow.status)) {
        const closedMeta = safeParseMeta(closedIssueRow.meta);
        if (closedMeta.closedUnread !== true) {
          closedMeta.closedUnread = true;
          ctx.db.raw
            .prepare(`UPDATE issues SET meta = ?, updated_at = ? WHERE id = ?`)
            .run(JSON.stringify(closedMeta), now, resolvedIssueRefId);
          if (!(isIssueSay || primaryReply)) {
            ctx.db.appendSyncAction(
              'issue',
              resolvedIssueRefId,
              'event',
              { id: resolvedIssueRefId, updatedAt: now, touchOnly: true },
              now,
            );
          }
        }
      }
    }
  }

  // Keep issues.updated_at, owner_signal, notify_at, and owner reply clear in sync on primary `issue_say`.
  if ((isIssueSay || primaryReply) && !isCcMessage) {
    const issueId = normalizedRefId!;
    const issueRow = ctx.stmts.stmtSelectIssue.get(issueId) as
      | {
          id: string;
          status: string;
          owner_exposed_at: number | null;
          meta: string;
          owner_signal: string | null;
          notify_at: number;
        }
      | undefined;
    if (issueRow) {
      const isNonRootCaller = Boolean(resolvedCaller && !resolvedCaller.isRoot);
      const skipIssueTouch = isNonRootCaller && issueRow.owner_exposed_at != null && !params.leadOutput;
      if (!skipIssueTouch) {
        let nextOwnerSignal = normalizeOwnerSignal(issueRow.owner_signal);
        let nextNotifyAt = Number(issueRow.notify_at ?? 0);
        let ownerReplyCleared = false;

        if (isFromOwner) {
          if (!isSystemRecallNotice) {
            // Advance last_read_seq monotonically ONLY up to explicit `seenSeq` (highest
            // visible seq Owner actually saw). NEVER jump last_read_seq to ownerReplySeq (`inboxSeq`),
            // so concurrent unseen AI messages arriving while Owner types remain unread.
            const prevOwnerState = ctx.stmts.stmtSelectOwnerIssueState.get(issueId) as
              | {
                  last_read_seq: number;
                  last_read_at: number;
                  tab_seen_json: string;
                  starred?: number;
                }
              | undefined;
            const prevLastReadSeq = normalizeInboxSeq(Number(prevOwnerState?.last_read_seq ?? 0));
            // External IM replies (e.g. Feishu) that answer open owner_requests or reply to
            // already-IM-delivered updates carry real read evidence even without Console UI `seenSeq`,
            // while capping at explicit `seenSeq` / resolved request seq / pre-reply IM-delivered seq so
            // concurrent or unsent newer AI messages remain unread.
            const imDeliveredSeenSeq =
              explicitSeenSeq === null && resolvedOwnerRequestMaxSeq === null && isImOwnerReply
                ? imDeliveredCeilingSeq
                : null;
            const candidateSeenSeqs = [explicitSeenSeq, resolvedOwnerRequestMaxSeq, imDeliveredSeenSeq].filter(
              (v): v is number => v !== null,
            );
            const effectiveSeenSeq = candidateSeenSeqs.length > 0 ? Math.max(...candidateSeenSeqs) : null;
            const nextLastReadSeq =
              effectiveSeenSeq !== null ? Math.max(prevLastReadSeq, effectiveSeenSeq) : prevLastReadSeq;
            // F04: Reply time is NOT read evidence — advance `last_read_at` ONLY when read evidence (`effectiveSeenSeq`) is present.
            const prevLastReadAt = Number(prevOwnerState?.last_read_at ?? 0);
            const nextLastReadAt =
              effectiveSeenSeq !== null ? Math.max(prevLastReadAt, now) : prevLastReadAt;
            const prevTabSeenJson = JSON.stringify(parseTabSeenJson(prevOwnerState?.tab_seen_json));
            const prevStarredInt = Number(prevOwnerState?.starred ?? 0) === 1 ? 1 : 0;
            ctx.stmts.stmtUpsertOwnerIssueState.run(
              issueId,
              nextLastReadSeq,
              nextLastReadAt,
              0,
              prevTabSeenJson,
              now,
              prevStarredInt,
            );
            if (effectiveSeenSeq !== null && effectiveSeenSeq > 0) {
              ctx.stmts.stmtMarkIssueUserInboxSeenUpTo.run(
                now,
                issueId,
                effectiveSeenSeq,
                now,
                effectiveSeenSeq,
                effectiveSeenSeq,
              );
            }
            ctx.stmts.stmtLatchIssueOwnerExposed.run(now, issueId);
            // Keep legacy `owner_signal` consistent with remaining delivered open `owner_requests`
            // (e.g., when explicit `resolveRequests` resolved Q2 while Q3 stays open, keep `needs_decision`;
            // never let future-scheduled/cancelled requests leak `needs_decision` prematurely).
            const hasRemainingOpenReq = Boolean(
              ctx.db.raw
                .prepare(
                  `SELECT 1
                   FROM owner_requests r
                   LEFT JOIN inbox ib ON ib.seq = r.inbox_seq
                   WHERE r.issue_id = ?
                     AND r.resolved_at IS NULL
                     AND (ib.seq IS NULL OR ${deliveredInboxSqlPredicate('ib')})
                   LIMIT 1`,
                )
                .get(issueId, now),
            );
            if (hasRemainingOpenReq) {
              nextOwnerSignal = 'needs_decision';
            } else if (primaryReply) {
              nextOwnerSignal = 'quiet';
              ownerReplyCleared = true;
            }
          }
        } else if (!isClosedIssueStatus(issueRow.status) && !isFutureScheduled && targetActorId === 'user') {
          if (resolvedSignal !== 'quiet') {
            ctx.stmts.stmtLatchIssueOwnerExposed.run(now, issueId);
          }
          if (resolvedSignal === 'needs_decision') {
            nextOwnerSignal = 'needs_decision';
            nextNotifyAt = now;
          } else if (resolvedSignal === 'notify') {
            const existingEffective = resolveEffectiveOwnerSignal(issueRow);
            nextOwnerSignal =
              nextOwnerSignal === 'needs_decision' || existingEffective === 'needs_decision'
                ? 'needs_decision'
                : 'notify';
            nextNotifyAt = now;
          }
        }

        const upd = ctx.stmts.stmtTouchIssueSignal.run(now, nextOwnerSignal, nextNotifyAt, issueId);
        if (Number(upd.changes) > 0) {
          ctx.db.appendSyncAction(
            'issue',
            issueId,
            'event',
            {
              id: issueId,
              updatedAt: now,
              touchOnly: true,
              ...(nextOwnerSignal ? { ownerSignal: nextOwnerSignal } : {}),
              ...(nextNotifyAt > 0 ? { notifyAt: nextNotifyAt } : {}),
              ...(ownerReplyCleared ? { ownerReplyCleared: true } : {}),
            },
            now,
          );
        }
      }
    }
  }
}

export function syncInboxPostDeliverablesInTx(
  ctx: KernelHandlerContext,
  params: {
    msg: InboxPostInput;
    payloadObj: Record<string, unknown> | null;
    inboxSeq: number;
    targetActorId: string;
    normalizedRefId: string | null;
    isCcMessage: boolean;
    now: number;
    preExtractedBodies?: ReadonlyMap<string, PreExtractedDeliverableBody | null>;
    preHashedFiles?: ReadonlyMap<string, string | null>;
    preCheckedLocalPaths?: ReadonlyMap<string, boolean>;
  },
): void {
  const {
    msg,
    payloadObj,
    inboxSeq,
    targetActorId,
    normalizedRefId,
    isCcMessage,
    now,
    preExtractedBodies,
    preHashedFiles,
    preCheckedLocalPaths,
  } = params;
  // Keep deliverables table continuously indexed for user reports and issue comments,
  // and retroactively latch human_exposed_at when Owner speaks on an issue or an outbound
  // user message embeds `![[Ixxxx]]`.
  const inboxText = extractInboxPayloadText(payloadObj ?? msg.payload);
  const isOwnerOrUserIssueSay =
    msg.kind === 'issue_say' &&
    Boolean(msg.refId && /^I\d+$/i.test(msg.refId)) &&
    (targetActorId === 'user' || isOwnerInboxMessage({ senderId: msg.senderId, kind: msg.kind }));
  if (!isCcMessage && ((inboxText && inboxText.includes('[[')) || isOwnerOrUserIssueSay)) {
    const rootRow = ctx.stmts.stmtSelectRootActor.get() as { id: string } | undefined;
    syncInboxDeliverablesInTx(
      ctx.db.raw,
      {
        seq: inboxSeq,
        senderId: msg.senderId,
        targetActorId,
        kind: msg.kind,
        refId: normalizedRefId,
        text: inboxText,
        createdAt: now,
        rootId: rootRow?.id ?? 'root',
      },
      preExtractedBodies,
      preCheckedLocalPaths ? { preCheckedLocalPaths } : undefined,
      preHashedFiles,
    );
  }
  if (!isCcMessage) {
    enqueueExistingDeliverablesRefreshInTx(ctx.db.raw, {
      issueId: normalizedRefId,
      text: inboxText,
    });
  }
}

import {
  AUTOPILOT_ROUND_KEY,
  isOwnerInboxMessage,
  pendingInboxSql,
  readAutopilotRound,
} from '../../../../../store/src/index.ts';
import type { GroupCommitTx } from '../../../store/group-commit.ts';
import { extractInboxPayloadText, normalizeReadUrgency, upsertKernelMeta } from '../../../store/schema.ts';
import {
  MAX_CONDITION_TIMEOUT_MS,
  parseWhenSchedule,
  validateInboxSchedule,
  type ParsedConditionSchedule,
  type ValidatedInboxSchedule,
} from '../../../scheduler/time-parser.ts';
import type { ClaimedInputRoute } from '../../../scheduler/turn-attempts.ts';
import type { WakeupReason } from '../../../scheduler/turn-scheduler.ts';
import { isCompletionInboxPayload, unreadInboxRefs } from '../../../scheduler/wait-tracker.ts';
import type { InboxPostInput } from '../../types.ts';
import type { KernelHandlerContext } from '../handler-context.ts';
import { makePermissionDeniedError, selectActorHierarchyRow } from '../subtree-authz.ts';
import { isPeriodicWhenExpression } from './inbox-authz-and-lease.ts';

/**
 * Owner chat input may interrupt an active turn only when it belongs to one of
 * that turn's claimed conversations. A claimed main-chat input is represented
 * by a null ref_id and main_chat=1. Issue replies stay scoped to their issue.
 */
export function ownerInputMatchesClaimedRoute(
  active: { claimedRoutes?: readonly ClaimedInputRoute[] },
  refId: string | null,
): boolean {
  const routes = active.claimedRoutes;
  if (!routes?.length) return false;
  return routes.some((route) =>
    refId
      ? route.ref_id?.trim().toUpperCase() === refId.trim().toUpperCase()
      : route.ref_id === null && Boolean(route.main_chat),
  );
}

export function resolveInboxSchedule(
  ctx: KernelHandlerContext,
  params: {
    msg: InboxPostInput;
    payloadObj: Record<string, unknown> | null;
    inspectedPayloadObj: Record<string, unknown> | null;
    hasCallerSuppliedSchedule: boolean;
    resolvedCaller: { callerActorId: string; isRoot: boolean } | null;
    targetActorId: string;
    preflight: readonly string[];
    now: number;
    tx?: GroupCommitTx;
  },
): {
  payloadObj: Record<string, unknown> | null;
  deliverAt: number;
  conditionalSchedule: ParsedConditionSchedule | null;
  immediatePeriodic: Record<string, unknown> | null;
} {
  const {
    msg,
    inspectedPayloadObj,
    hasCallerSuppliedSchedule,
    resolvedCaller,
    targetActorId,
    preflight,
    now,
    tx,
  } = params;
  let { payloadObj } = params;

  let deliverAt = msg.deliverAt ?? now;
  let conditionalSchedule: ParsedConditionSchedule | null = null;

  if (payloadObj && typeof payloadObj.when === 'string' && payloadObj.when.trim() && !hasCallerSuppliedSchedule) {
    const targetsNonSelf =
      resolvedCaller !== null &&
      !resolvedCaller.isRoot &&
      (targetActorId !== resolvedCaller.callerActorId ||
        preflight.some((id) => id !== resolvedCaller.callerActorId));
    if (targetsNonSelf && isPeriodicWhenExpression(payloadObj.when, now)) {
      throw makePermissionDeniedError(
        `PERMISSION_DENIED: non-root actor "${resolvedCaller!.callerActorId}" cannot schedule periodic inbox timer for another actor "${targetActorId}"`,
      );
    }
    const parsed = parseWhenSchedule(payloadObj.when, now, {
      minPeriodMs: ctx.timers.getMinPeriodMs(),
    });
    if (parsed.kind === 'periodic') {
      if (targetsNonSelf) {
        throw makePermissionDeniedError(
          `PERMISSION_DENIED: non-root actor "${resolvedCaller!.callerActorId}" cannot schedule periodic inbox timer for another actor "${targetActorId}"`,
        );
      }
      deliverAt = msg.deliverAt ?? parsed.deliverAt;
      payloadObj._schedule = { kind: 'periodic', everyMs: parsed.everyMs, raw: parsed.raw };
    } else if (parsed.kind === 'conditional' && parsed.condition) {
      deliverAt = parsed.deliverAt;
      conditionalSchedule = parsed.condition;
      payloadObj._schedule = {
        kind: 'conditional',
        condition: parsed.condition,
        raw: parsed.raw,
      };
    } else if (msg.deliverAt === undefined) {
      deliverAt = parsed.deliverAt;
    }
  } else if (hasCallerSuppliedSchedule && inspectedPayloadObj) {
    const validatedSched = validateInboxSchedule(inspectedPayloadObj._schedule, now, {
      minPeriodMs: ctx.timers.getMinPeriodMs(),
    });
    payloadObj = payloadObj
      ? { ...payloadObj, _schedule: validatedSched }
      : { ...inspectedPayloadObj, _schedule: validatedSched };
    if (validatedSched.kind === 'conditional') {
      conditionalSchedule = validatedSched.condition;
      const maxCondDeliverAt = validatedSched.condition.timeoutAt ?? now + MAX_CONDITION_TIMEOUT_MS;
      deliverAt =
        msg.deliverAt !== undefined ? Math.min(Math.floor(msg.deliverAt), maxCondDeliverAt) : maxCondDeliverAt;
    }
  }

  if (conditionalSchedule && payloadObj) {
    // Only the timer transaction can supply the outcome of this reservation.
    delete payloadObj.timedOut;
    delete payloadObj.conditionSatisfiedAt;
    delete payloadObj.terminatedReason;
    delete payloadObj.terminatedActorId;
  }
  const schedule = payloadObj?._schedule as ValidatedInboxSchedule | undefined;
  const immediatePeriodic = deliverAt <= now && schedule?.kind === 'periodic' ? payloadObj : null;
  if (immediatePeriodic && !tx) throw new Error('Periodic inbox delivery requires a write transaction');

  return { payloadObj, deliverAt, conditionalSchedule, immediatePeriodic };
}

export function resolveWorkerReturnReadUrgencyInTx(
  ctx: KernelHandlerContext,
  params: {
    msg: InboxPostInput;
    payloadObj: Record<string, unknown> | null;
    canonicalSenderId: string;
    targetActorId: string;
    normalizedRefId: string | null;
    isSelfEchoIssueSay: boolean;
    isFromOwner: boolean;
    isFutureScheduled: boolean;
    conditionalSchedule: ParsedConditionSchedule | null;
    isCcMessage: boolean;
    readUrgency: ReturnType<typeof normalizeReadUrgency>;
    now: number;
  },
): ReturnType<typeof normalizeReadUrgency> {
  const {
    msg,
    payloadObj,
    canonicalSenderId,
    targetActorId,
    normalizedRefId,
    isSelfEchoIssueSay,
    isFromOwner,
    isFutureScheduled,
    conditionalSchedule,
    isCcMessage,
    now,
  } = params;
  let { readUrgency } = params;

  if (
    !isSelfEchoIssueSay &&
    !isFromOwner &&
    !isFutureScheduled &&
    !conditionalSchedule &&
    !isCcMessage &&
    (msg.kind === 'message' || msg.kind === 'issue_say') &&
    canonicalSenderId !== '' &&
    canonicalSenderId !== targetActorId
  ) {
    const senderHierarchy = selectActorHierarchyRow(ctx.db.raw, canonicalSenderId);
    if (senderHierarchy?.kind?.trim().toLowerCase() === 'worker') {
      const rootRow = ctx.stmts.stmtSelectRootActor.get() as { id: string } | undefined;
      const parentId = senderHierarchy.parent_id?.trim() || null;
      const isToParent =
        (parentId !== null && (targetActorId === parentId || (parentId === 'root' && rootRow?.id === targetActorId))) ||
        (parentId === null && (targetActorId === 'root' || rootRow?.id === targetActorId));
      if (isToParent) {
        // --end can reach the parent before the worker releases its turn.
        // Flag unclaimed corrections on the report itself, even in a soon batch.
        if (msg.kind === 'message' && payloadObj && isCompletionInboxPayload(payloadObj)) {
          const pending = ctx.db.raw
            .prepare(
              `SELECT seq FROM inbox WHERE target_actor_id = ? AND sender_id IN (?, ?)
                AND kind IN ('message', 'issue_say', 'goal') AND ${pendingInboxSql()}
              ORDER BY seq DESC`,
            )
            .all(
              canonicalSenderId,
              targetActorId,
              rootRow?.id === targetActorId ? 'root' : targetActorId,
              now,
            ) as { seq: number }[];
          if (pending.length) {
            const refs = unreadInboxRefs(pending);
            const key = typeof payloadObj.body === 'string' ? 'body' : 'text';
            payloadObj[key] = `[系统提示] 结报时仍有未领取的消息（${refs}），以下结论可能未包含这些要求。\n${extractInboxPayloadText(payloadObj)}`;
          }
        }

        const refIssueMatch =
          typeof normalizedRefId === 'string' && /^I\d+$/i.test(normalizedRefId)
            ? normalizedRefId.toUpperCase()
            : null;
        let delegateRow: { return_read?: unknown } | undefined;
        // 1. Prefer a drained (in-flight / active) delegate matching the explicit issue ref, if any.
        if (refIssueMatch) {
          delegateRow = ctx.db.raw
            .prepare(
              `SELECT json_extract(payload, '$.returnRead') AS return_read
               FROM inbox
               WHERE target_actor_id = ? AND kind = 'delegate' AND drained_at IS NOT NULL AND json_valid(payload)
                 AND (
                   UPPER(COALESCE(ref_id, '')) = ?
                   OR EXISTS (
                     SELECT 1 FROM json_each(payload, '$.issueIds') j
                     WHERE UPPER(CAST(j.value AS TEXT)) = ?
                   )
                 )
               ORDER BY drained_at DESC, seq DESC
               LIMIT 1`,
            )
            .get(canonicalSenderId, refIssueMatch, refIssueMatch) as { return_read?: unknown } | undefined;
        }
        // 2. Otherwise use the most recently drained (currently executing) delegate — never let
        //    a queued undrained follow-up delegate downgrade an in-flight task's returnRead.
        if (!delegateRow) {
          delegateRow = ctx.db.raw
            .prepare(
              `SELECT json_extract(payload, '$.returnRead') AS return_read
               FROM inbox
               WHERE target_actor_id = ? AND kind = 'delegate' AND drained_at IS NOT NULL AND json_valid(payload)
               ORDER BY drained_at DESC, seq DESC
               LIMIT 1`,
            )
            .get(canonicalSenderId) as { return_read?: unknown } | undefined;
        }
        // 3. Fallback only when no delegate has been drained yet (e.g. direct RPC/pre-drain post).
        if (!delegateRow) {
          delegateRow = ctx.db.raw
            .prepare(
              `SELECT json_extract(payload, '$.returnRead') AS return_read
               FROM inbox
               WHERE target_actor_id = ? AND kind = 'delegate' AND json_valid(payload)
               ORDER BY seq DESC
               LIMIT 1`,
            )
            .get(canonicalSenderId) as { return_read?: unknown } | undefined;
        }
        const suggestedReturnRead =
          typeof delegateRow?.return_read === 'string'
            ? delegateRow.return_read.trim().toLowerCase()
            : '';
        if (
          suggestedReturnRead === 'now' ||
          suggestedReturnRead === 'soon' ||
          suggestedReturnRead === 'next'
        ) {
          const urgencyRank: Record<string, number> = {
            next: 0,
            soon: 1,
            normal: 2,
            now: 2,
            interrupt: 3,
          };
          if (msg.readUrgency === undefined) {
            readUrgency = suggestedReturnRead;
          } else if ((urgencyRank[suggestedReturnRead] ?? 0) > (urgencyRank[readUrgency] ?? 0)) {
            readUrgency = suggestedReturnRead;
          }
        }
      }
    }
  }
  return readUrgency;
}

export function propagateAutopilotRoundInTx(
  ctx: KernelHandlerContext,
  params: {
    inboxSeq: number;
    kind: string;
    targetActorId: string;
    canonicalSenderId: string;
    effectiveReadUrgency: string;
    isFutureScheduled: boolean;
    conditionalSchedule: ParsedConditionSchedule | null;
    isCcMessage: boolean;
    now: number;
  },
): void {
  const {
    inboxSeq,
    kind,
    targetActorId,
    canonicalSenderId,
    effectiveReadUrgency,
    isFutureScheduled,
    conditionalSchedule,
    isCcMessage,
    now,
  } = params;
  // Only the kickoff can dispatch for a one-shot round. A worker's report
  // belongs to it, but a root collecting that report cannot extend it.
  if (
    !isFutureScheduled &&
    !conditionalSchedule &&
    !isCcMessage &&
    effectiveReadUrgency !== 'next' &&
    targetActorId !== 'user' &&
    targetActorId !== canonicalSenderId &&
    (kind === 'delegate' || kind === 'message' || kind === 'issue_say')
  ) {
    const routes = ctx.scheduler.getActiveTurn(canonicalSenderId)?.claimedRoutes;
    if (routes?.length) {
      const round = readAutopilotRound(ctx.db.raw);
      const fromRoot = round.length > 0 && selectActorHierarchyRow(ctx.db.raw, canonicalSenderId)?.kind === 'root';
      if (routes.some((route) => (fromRoot ? route.seq === round[0] : round.includes(route.seq)))) {
        upsertKernelMeta(ctx.db.raw, AUTOPILOT_ROUND_KEY, JSON.stringify([...round, inboxSeq]), now);
      }
    }
  }
}

export function buildFireInboxWakeupCallback(
  ctx: KernelHandlerContext,
  params: {
    msg: InboxPostInput;
    payloadObj: Record<string, unknown> | null;
    inboxSeq: number;
    targetActorId: string;
    normalizedRefId: string | null;
    effectiveDedupKey: string | undefined;
    isIdempotentDedup: boolean;
    supersededDedupSeqs: readonly number[];
    isSelfEchoIssueSay: boolean;
    conditionalSchedule: ParsedConditionSchedule | null;
    deliverAt: number;
    now: number;
    readUrgency: string;
    wakeupReason: WakeupReason;
  },
): () => void {
  const {
    msg,
    payloadObj,
    inboxSeq,
    targetActorId,
    normalizedRefId,
    effectiveDedupKey,
    isIdempotentDedup,
    supersededDedupSeqs,
    isSelfEchoIssueSay,
    conditionalSchedule,
    deliverAt,
    now,
    readUrgency,
    wakeupReason,
  } = params;

  return () => {
    // A stop later in the same group commit can retire an unclaimed nudge.
    if (
      (msg.kind === 'autopilot_once' || msg.kind === 'idle_sweep' || msg.kind === 'discovery_hint') &&
      !ctx.stmts.stmtSelectUndrainedInboxBySeq.get(targetActorId, inboxSeq)
    ) {
      return;
    }
    if (effectiveDedupKey && !isIdempotentDedup) {
      // F01: Cancel timers ONLY for actually superseded seqs — never cancel a surviving timer
      // belonging to another sender whose open `owner_requests` row was protected by SQL dedup.
      ctx.timers.cancelInboxDedup(targetActorId, effectiveDedupKey, [...supersededDedupSeqs]);
    }
    if (isSelfEchoIssueSay) {
      // Self-addressed immediate issue_say is persisted already drained; never wake sender.
      return;
    }
    if (conditionalSchedule) {
      ctx.timers.armConditionalInboxTimer(
        inboxSeq,
        targetActorId,
        conditionalSchedule,
        msg.refId ?? null,
        effectiveDedupKey ?? null,
      );
      return;
    }
    if (deliverAt > now) {
      ctx.timers.armInboxTimer(
        inboxSeq,
        targetActorId,
        deliverAt,
        msg.refId ?? null,
        effectiveDedupKey ?? null,
        wakeupReason === 'inbox' ? 'timer' : wakeupReason,
      );
      return;
    }
    if (readUrgency === 'next') {
      // Never wake an idle actor for read: 'next'; delivered when actor runs anyway.
      return;
    }
    if (readUrgency === 'soon') return;
    // A wakeup does not imply a complete take. Keep the batch clock until
    // the committed drain tells us which rows are still waiting.
    const active = ctx.scheduler.getActiveTurn(targetActorId);
    if (readUrgency === 'interrupt') {
      const explicitReason =
        msg.payload &&
        typeof msg.payload === 'object' &&
        'reason' in msg.payload &&
        typeof (msg.payload as { reason?: unknown }).reason === 'string'
          ? (msg.payload as { reason: string }).reason
          : 'inbox_interrupt';
      ctx.broadcastLive?.({
        actorId: targetActorId,
        ...(active ? { turnId: active.turnId } : {}),
        kind: 'status',
        ts: now,
        text: 'interrupted',
        meta: {
          interrupt: true,
          controlOp: 'inbox.interrupt',
          reason: explicitReason,
          inboxSeq,
        },
      });
    }
    if (active) {
      const isUserInput =
        isOwnerInboxMessage({ senderId: msg.senderId, kind: msg.kind }) &&
        targetActorId !== 'user' &&
        payloadObj?.noInterrupt !== true &&
        ownerInputMatchesClaimedRoute(active, normalizedRefId);
      if (readUrgency === 'interrupt' || isUserInput) {
        const isExplicitInterrupt = readUrgency === 'interrupt';
        const reason = isExplicitInterrupt
          ? msg.payload &&
            typeof msg.payload === 'object' &&
            'reason' in msg.payload &&
            typeof (msg.payload as { reason?: unknown }).reason === 'string'
            ? (msg.payload as { reason: string }).reason
            : 'inbox_interrupt'
          : 'user_input_interrupt';
        const mode: 'immediate' | 'step_boundary' = isExplicitInterrupt ? 'immediate' : 'step_boundary';
        ctx.sendNotifyToConn(active.ownerConnId, {
          type: 'notify',
          event: 'interrupt',
          actorId: targetActorId,
          turnId: active.turnId,
          leaseEpoch: active.leaseEpoch,
          reason,
          mode,
          inboxSeq,
          payload: {
            actorId: targetActorId,
            turnId: active.turnId,
            leaseEpoch: active.leaseEpoch,
            reason,
            mode,
            inboxSeq,
          },
        });
      }
    }
    ctx.scheduler.notifyInboxEnqueued(targetActorId, {
      reason: wakeupReason,
      refId: msg.refId ?? null,
      inboxSeq,
      deliverAt,
      now,
    });
  };
}

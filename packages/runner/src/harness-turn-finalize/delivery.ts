import { isOwnerInboxMessage } from '../../../platform/src/index.ts';
import { activeLeadIssues } from '../../../store/src/index.ts';
import { turnIssueIds } from '../boundary-client.ts';
import { ownerReplyThread } from '../turn-retry-policy/turn-outcome.ts';
import type { InboxPostInput } from '../../../kernel/src/index.ts';
import type { PersistedTurnStep } from '../harness-turn-helpers.ts';
import { ownerReplyProgress } from '../owner-reply-progress.ts';
import type { InboxRecord } from '../store-ro.ts';
import { evaluateApiRootPlainTextFallback, evaluateZeroDeliveryGuard, isPassiveCcInboxMessage } from '../turn-retry-policy.ts';
import type { FinalizeHarnessTurnInput, TurnClassification } from './classification.ts';
import type { RetryDecision } from './disposition.ts';
import { planReadReply } from './read-reply.ts';

export const WORKER_COMPACT_AUTO_CONTINUE_KIND = 'compact_continue';
export const DEFAULT_WORKER_COMPACT_AUTO_CONTINUE_MAX = 3;
export const DEFAULT_WORKER_COMPACT_ZERO_PROGRESS_MAX = 2;

function resolveNonNegativeIntEnv(raw: string | undefined, fallback: number): number {
  if (!raw || !raw.trim()) return fallback;
  const n = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function resolvePositiveIntEnv(raw: string | undefined, fallback: number): number {
  if (!raw || !raw.trim()) return fallback;
  const n = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function isCompactToolStep(step: PersistedTurnStep): boolean {
  if (step.kind !== 'tool') return false;
  const hay = `${step.toolName ?? ''}\n${step.summary ?? ''}\n${step.detail ?? ''}`;
  return /\bctx\s+compact\b/i.test(hay);
}

export interface WorkerCompactHandoffEvaluation {
  outbound: InboxPostInput | null;
  autoContinueCount?: number;
  blocked: boolean;
  blockReason?: 'max_auto_continue_limit' | 'zero_progress_limit';
}

export type TurnDelivery = ReturnType<typeof planDelivery>;

export function planDelivery(
  input: FinalizeHarnessTurnInput,
  outcome: TurnClassification,
  decision: RetryDecision,
) {
  const {
    params, isDelegate, isHandshake, env, rawCli, turnIssueId, pendingDrainSeqs, priorRetry,
    turnStartedAt, stepCollector,
  } = input;
  const { actor, peekedInbox, store, turnId } = params;
  const {
    execOutcome, toolCallDuringHandshake, effectiveToolCallsCount, accountFatal, sentSinceTurnStart,
    endedByCtxPost, effectiveTimedOut, effectiveInterrupted, label, replyText, isFailoverAtCapacity,
    isQuotaOrRateLimit, isOutputTruncated, isSlotAuthExpired, postTurnCompactId, observedCompactChanged,
    selfCompactedInTurn, compactedInTurn,
  } = outcome;
  const { outboundInbox, turnSucceeded, isInboxInterruptPreempt, disposition } = decision;
  const { isLiveHeld, isLiveTerminal, retryableFailure, willRetry } = disposition;

  const harnessSteps = stepCollector.getSteps();
  const harnessToolErrorCount = harnessSteps.filter((s) => s.kind === 'tool' && s.status === 'error').length;
  const isWorkerCompactRotation =
    actor.kind === 'worker' && (compactedInTurn || observedCompactChanged) && !endedByCtxPost;
  // The preempted rows are already drained. Recover their original threads only for
  // reply accounting, never for re-injection or another drain.
  const priorPreemptedSeqs = input.priorPreemptedUnaddressedSeqs ?? [];
  const priorOwnerInputs = !compactedInTurn && !observedCompactChanged && input.priorPreemptedHasOwnerInput
    ? store.inbox.getBySeqs(actor.id, priorPreemptedSeqs, { includeDrained: true })
        .filter(m => !isPassiveCcInboxMessage(m) && isOwnerInboxMessage(m))
    : [];
  const leadIssues = actor.kind === 'worker' ? activeLeadIssues(store.db, actor.id) : undefined;
  const ownerProgress = ownerReplyProgress({
    leadIssues,
    store, actor, turnId, leaseEpoch: params.leaseEpoch, startedAt: turnStartedAt,
    inputs: [...priorOwnerInputs, ...peekedInbox], retrySeqs: priorRetry?.inboxSeqs,
    sent: sentSinceTurnStart,
  });
  const canRecoverDelivery =
    !isWorkerCompactRotation &&
    !accountFatal && !isQuotaOrRateLimit && !isSlotAuthExpired && !isFailoverAtCapacity &&
    !effectiveInterrupted && !effectiveTimedOut && !isOutputTruncated && !retryableFailure &&
    !toolCallDuringHandshake && execOutcome.exitCode === 0;
  const pi = params.controlledPi;
  const readReply = canRecoverDelivery ? planReadReply(input, outcome, decision, leadIssues) : undefined;
  // Only the upstream reply is eligible. Harness diagnostics, traces of
  // earlier attempts and the synthetic completion label are never answers.
  const plainTextReply = canRecoverDelivery && pi?.result
    ? evaluateApiRootPlainTextFallback({
        actor, turnId, leadIssues, peekedInbox: readReply?.original ?? peekedInbox,
        ownerProgress: readReply?.original ? undefined : ownerProgress, isHandshake,
        providerKind: pi.providerKind, controlledResponse: true,
        stopReason: pi.result.stopReason, replyText: pi.result.text,
        sentDuringTurn: ownerProgress?.sent ?? sentSinceTurnStart, pendingOutboundInbox: outboundInbox,
        totalToolCallsCount: Math.max(effectiveToolCallsCount, pi.toolCalls.length), toolErrorCount: harnessToolErrorCount,
        toolSteps: harnessSteps.filter(step => step.kind === 'tool'),
        compactedByTool: compactedInTurn || observedCompactChanged, endedByPost: endedByCtxPost,
      })
    : null;
  if (plainTextReply && readReply?.original) {
    plainTextReply.dedupKey = `cmid:read-reply:${actor.id}:${readReply.inboxSeqs.join(',')}`;
  }
  if (plainTextReply) outboundInbox.push(plainTextReply);
  const zeroDeliveryDecision = canRecoverDelivery && !plainTextReply
      ? evaluateZeroDeliveryGuard({
          actor, turnId, peekedInbox, ownerProgress, pendingDrainSeqs,
          sentDuringTurn: ownerProgress?.sent ?? sentSinceTurnStart,
          pendingOutboundInbox: outboundInbox, replyText, syntheticFallbackText: `${label} completed`,
          toolErrorCount: harnessToolErrorCount, toolSteps: harnessSteps, isDelegate,
          isHandshake, endedByPost: endedByCtxPost, issueId: turnIssueId,
        })
      : { triggered: false as const };
  const zeroDeliveryOutbounds: InboxPostInput[] = [];
  const hint = zeroDeliveryDecision.triggered && zeroDeliveryDecision.deliveryHint;
  const pendingReadReply = hint && hint.readUrgency === 'now' ? readReply?.pending : undefined;
  const readReplyTo = plainTextReply && readReply?.original
    ? { hintSeq: readReply.hintSeq, inboxSeqs: readReply.inboxSeqs } : undefined;
  const readReplyGuard = pendingReadReply && readReply?.text
    ? { inboxSeqs: pendingReadReply.inboxSeqs, hintText: readReply.text } : readReplyTo;
  if (zeroDeliveryDecision.triggered) {
    if (zeroDeliveryDecision.alerts?.length) {
      zeroDeliveryOutbounds.push(...zeroDeliveryDecision.alerts);
      outboundInbox.push(...zeroDeliveryDecision.alerts);
    }
    if (zeroDeliveryDecision.deliveryHint) {
      zeroDeliveryOutbounds.push(zeroDeliveryDecision.deliveryHint);
      outboundInbox.push(zeroDeliveryDecision.deliveryHint);
    }
  }
  const sentToParent = Boolean(
    actor.parentId &&
      sentSinceTurnStart.some(
        (m) =>
          m.targetActorId === actor.parentId &&
          m.kind !== 'alarm' && m.kind !== 'idle_sweep' && m.kind !== 'wait.satisfied' && m.kind !== 'issue.read',
      ),
  );
  const deliveredToOwner = leadIssues?.size && [...sentSinceTurnStart, ...outboundInbox].some(row => {
    const issue = ownerReplyThread(row);
    return row.senderId === actor.id && row.kind === 'issue_say' && !!issue && leadIssues.has(issue);
  });
  let delegateParentFallbackOutbound: InboxPostInput | null = null;
  if (
    isDelegate &&
    !isWorkerCompactRotation &&
    !accountFatal &&
    !isQuotaOrRateLimit &&
    !isSlotAuthExpired &&
    !isFailoverAtCapacity &&
    !effectiveInterrupted &&
    !effectiveTimedOut &&
    !isOutputTruncated &&
    !retryableFailure &&
    actor.parentId &&
    !endedByCtxPost
  ) {
    if (!sentToParent && !deliveredToOwner && !zeroDeliveryDecision.triggered) {
      delegateParentFallbackOutbound = {
        targetActorId: actor.parentId, senderId: actor.id, kind: 'message', readUrgency: 'now',
        payload: { text: replyText, delegate: rawCli, exitCode: execOutcome.exitCode },
      };
      outboundInbox.push(delegateParentFallbackOutbound);
    }
  }

  const evaluateWorkerCompactHandoff = (
    targetCompactId: string,
    sentInTurn: readonly InboxRecord[],
    endedByPostNow: boolean,
    sentToParentNow: boolean,
    liveBlockedNow: boolean,
  ): WorkerCompactHandoffEvaluation => {
    const eligible = Boolean(
      actor.kind === 'worker' &&
        !endedByPostNow &&
        turnSucceeded &&
        !isHandshake &&
        !willRetry &&
        !isInboxInterruptPreempt &&
        !liveBlockedNow &&
        targetCompactId !== 'genesis',
    );
    if (!eligible) return { outbound: null, blocked: false };
    const nowMs = Date.now();
    const alreadySelfWoke = sentInTurn.some(
      (m) =>
        m.targetActorId === actor.id &&
        m.kind !== 'alarm' &&
        m.kind !== 'idle_sweep' &&
        m.kind !== 'wait.satisfied' &&
        m.kind !== 'issue.read' &&
        !(typeof m.deliverAt === 'number' && m.deliverAt > nowMs),
    );
    if (alreadySelfWoke) return { outbound: null, blocked: false };

    const maxAutoContinue = resolveNonNegativeIntEnv(
      env.LEAF_WORKER_COMPACT_AUTO_CONTINUE_MAX,
      DEFAULT_WORKER_COMPACT_AUTO_CONTINUE_MAX,
    );
    const zeroProgressMax = resolvePositiveIntEnv(
      env.LEAF_WORKER_COMPACT_ZERO_PROGRESS_MAX,
      DEFAULT_WORKER_COMPACT_ZERO_PROGRESS_MAX,
    );
    const hasNonAutoContinueInbox = peekedInbox.some((m) => m.kind !== WORKER_COMPACT_AUTO_CONTINUE_KIND);
    let priorAutoContinueCount = 0;
    let priorZeroProgressCount = 0;
    if (!hasNonAutoContinueInbox) {
      for (const m of peekedInbox) {
        if (m.kind !== WORKER_COMPACT_AUTO_CONTINUE_KIND) continue;
        const rawCount = m.payload.consecutiveAutoContinueCount;
        if (typeof rawCount === 'number' && Number.isFinite(rawCount) && rawCount > priorAutoContinueCount) {
          priorAutoContinueCount = Math.floor(rawCount);
        }
        const rawZero = m.payload.consecutiveZeroProgressCount;
        if (typeof rawZero === 'number' && Number.isFinite(rawZero) && rawZero > priorZeroProgressCount) {
          priorZeroProgressCount = Math.floor(rawZero);
        }
      }
    }
    const toolSteps = harnessSteps.filter((s) => s.kind === 'tool');
    const nonCompactToolSteps = toolSteps.filter((s) => !isCompactToolStep(s));
    const hadNonCompactProgress =
      nonCompactToolSteps.length > 0 || (toolSteps.length === 0 && effectiveToolCallsCount > 1);
    const nextZeroProgressCount =
      priorAutoContinueCount > 0 ? (hadNonCompactProgress ? 0 : priorZeroProgressCount + 1) : 0;
    const hitMaxAutoContinue = maxAutoContinue <= 0 || priorAutoContinueCount >= maxAutoContinue;
    const hitZeroProgressLimit = nextZeroProgressCount >= zeroProgressMax;

    if (hitMaxAutoContinue || hitZeroProgressLimit) {
      const blockReason: 'max_auto_continue_limit' | 'zero_progress_limit' = hitZeroProgressLimit
        ? 'zero_progress_limit'
        : 'max_auto_continue_limit';
      const limitAlert: InboxPostInput | null =
        actor.parentId && !sentToParentNow
          ? {
              targetActorId: actor.parentId,
              senderId: actor.id,
              kind: 'message',
              readUrgency: 'now',
              ...(turnIssueId ? { refId: turnIssueId } : {}),
              dedupKey: `compact_continue_limit:${actor.id}:${targetCompactId}`,
              payload: {
                event: 'worker.compact_auto_continue_limit',
                reason: 'worker_compact_auto_continue_limit',
                blockReason,
                compactBoundaryId: targetCompactId,
                consecutiveAutoContinueCount: priorAutoContinueCount,
                maxConsecutiveAutoContinue: maxAutoContinue,
                consecutiveZeroProgressCount: nextZeroProgressCount,
                maxConsecutiveZeroProgress: zeroProgressMax,
                ...(isDelegate ? { delegate: rawCli } : {}),
                ...(turnIssueId ? { issueId: turnIssueId } : {}),
                text: `Worker ${actor.id} compacted (${targetCompactId}) and hit the bounded ` +
                  'auto-continue circuit breaker (' +
                  (hitZeroProgressLimit
                    ? `zero_progress=${nextZeroProgressCount}/${zeroProgressMax}`
                    : `auto_continue=${priorAutoContinueCount}/${maxAutoContinue}`) +
                  '); paused for coordinator review.',
              },
            }
          : null;
      return { outbound: limitAlert, blocked: true, blockReason };
    }

    const nextAutoContinueCount = priorAutoContinueCount + 1;
    const issues = turnIssueIds(peekedInbox);
    if (!issues.size && turnIssueId) issues.add(turnIssueId);
    if (!issues.size && leadIssues?.size === 1) issues.add([...leadIssues.keys()][0]!);
    const assigned = [...issues].filter(id => leadIssues?.has(id));
    const finish = assigned.length
      ? `Reply on each pending issue via ${assigned.map(id => `\`ctx issue say ${id} --to user\``).join(', ')}. Keep this session available for follow-ups.`
      : 'Report to parent via `ctx post --to parent --end` once finished.';
    return {
      autoContinueCount: nextAutoContinueCount,
      blocked: false,
      outbound: {
        targetActorId: actor.id,
        senderId: 'system',
        kind: WORKER_COMPACT_AUTO_CONTINUE_KIND,
        readUrgency: 'now',
        ...(turnIssueId ? { refId: turnIssueId } : {}),
        dedupKey: `compact_continue:${actor.id}:${targetCompactId}`,
        payload: {
          event: 'worker.compact_continue',
          ...(issues.size > 1 ? { issueIds: [...issues] } : {}),
          compactBoundaryId: targetCompactId,
          consecutiveAutoContinueCount: nextAutoContinueCount,
          maxConsecutiveAutoContinue: maxAutoContinue,
          consecutiveZeroProgressCount: nextZeroProgressCount,
          maxConsecutiveZeroProgress: zeroProgressMax,
          ...(turnIssueId ? { issueId: turnIssueId } : {}),
          text: `Session rotated cleanly after ctx compact (${targetCompactId}; ` +
            `auto-continue ${nextAutoContinueCount}/${maxAutoContinue}). ` +
            'Continue the unfinished task from <compact-handoff> without repeating completed ' +
            'side effects. ' + finish,
        },
      },
    };
  };

  let workerCompactAutoContinueOutbound: InboxPostInput | null = null;
  let workerCompactAutoContinueCount: number | undefined;
  let workerCompactAutoContinueBlocked = false;
  let workerCompactAutoContinueBlockReason: 'max_auto_continue_limit' | 'zero_progress_limit' | undefined;
  if (selfCompactedInTurn) {
    const handoff = evaluateWorkerCompactHandoff(
      postTurnCompactId,
      sentSinceTurnStart,
      endedByCtxPost,
      sentToParent,
      isLiveTerminal || isLiveHeld,
    );
    workerCompactAutoContinueCount = handoff.autoContinueCount;
    workerCompactAutoContinueBlocked = handoff.blocked;
    workerCompactAutoContinueBlockReason = handoff.blockReason;
    if (handoff.outbound) {
      workerCompactAutoContinueOutbound = handoff.outbound;
      outboundInbox.push(handoff.outbound);
    }
  }

  return {
    harnessToolErrorCount, priorPreemptedSeqs, priorOwnerInputs, ownerProgress, plainTextReply, zeroDeliveryDecision,
    pendingReadReply, readReplyTo, readReplyGuard,
    zeroDeliveryOutbounds, sentToParent, delegateParentFallbackOutbound, evaluateWorkerCompactHandoff,
    workerCompactAutoContinueOutbound, workerCompactAutoContinueCount,
    workerCompactAutoContinueBlocked, workerCompactAutoContinueBlockReason,
  };
}

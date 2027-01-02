// Recovery banners, escalation alerts and fallback replies for undelivered turns.
import { redactSecrets } from '../../../harness/src/contracts/failure.ts';
import type { InboxPostInput } from '../../../kernel/src/index.ts';
import type { KernelSeqPriorRetry } from '../../../kernel/src/scheduler/turn-attempts/types.ts';
import { isSyntheticInboxKind } from '../../../platform/src/owner-inbox.ts';
import { RELEASE_CANARY_ACTOR_ID } from '../../../platform/src/turn-target/model-specs.ts';
import { groupOwnerThreads } from '../boundary-client.ts';
import type { ActorRecord, InboxRecord } from '../store-ro.ts';
import {
  DELIVERY_HINT_INBOX_KIND, buildInboxPreview, inspectCompletedIssueMutationSteps,
  inspectZeroDeliveryToolErrors, isMeaningfulInboxDeliveryKind, isPassiveCcInboxMessage,
  isScheduledOrDelayedInboxRecord, normalizeIssueRefId, ownerReplyThread,
  sanitizeApiPlainTextReply, unansweredOwnerThreads,
  type FailedIssueSayTarget, type FailedWritebackSummary, type TurnDelivery, type ZeroDeliveryToolStep,
} from './turn-outcome.ts';

export function buildInterruptedTurnRecoveryBanner(params: {
  attempt: number;
  maxAttempts: number;
  priorReason: string;
  inboxSeqs: readonly number[];
  interrupted?: boolean;
  perSeqPrior?: Record<string, KernelSeqPriorRetry>;
}): string {
  const seqLabel = params.inboxSeqs.join(', ');
  const sanitizeReason = (r: string) => r.replace(/\s+/g, ' ').trim().slice(0, 240);

  // Group affected seqs by their individual prior history so heterogeneous failures
  // (e.g., seq A failed with X, seq B interrupted with Y) are never misattributed to one shared reason.
  type BannerGroup = {
    seqs: number[];
    attempt: number;
    interrupted: boolean;
    reason: string;
  };
  const groups: BannerGroup[] = [];
  if (params.perSeqPrior && params.inboxSeqs.length > 0) {
    const groupMap = new Map<string, BannerGroup>();
    for (const seq of params.inboxSeqs) {
      const sp = params.perSeqPrior[String(seq)];
      if (!sp) continue;
      const seqAttempt = Math.max(1, sp.attempt + 1);
      const seqInterrupted = Boolean(sp.interrupted);
      const seqReason = sanitizeReason(sp.reason || params.priorReason);
      const key = `${seqAttempt}|${seqInterrupted ? '1' : '0'}|${seqReason}`;
      const existing = groupMap.get(key);
      if (existing) {
        existing.seqs.push(seq);
      } else {
        const next: BannerGroup = {
          seqs: [seq],
          attempt: seqAttempt,
          interrupted: seqInterrupted,
          reason: seqReason,
        };
        groupMap.set(key, next);
        groups.push(next);
      }
    }
  }

  if (groups.length > 1) {
    const breakdown = groups.map((g) => {
      const gKind = g.interrupted ? 'was interrupted' : 'failed';
      return `- seq [${g.seqs.join(', ')}]: ${gKind} (attempt ${g.attempt}/${params.maxAttempts}; prior failure: ${g.reason})`;
    });
    return [
      '<interrupted-turn-recovery>',
      `WARNING: Previous turn attempts did not complete (max attempt ${params.attempt}/${params.maxAttempts}).`,
      `Affected inbox seq(s): [${seqLabel}].`,
      ...breakdown,
      'Partial side effects from the prior attempt (such as git commits, file edits, sent messages, or issue updates) MAY ALREADY HAVE TAKEN EFFECT.',
      'Before re-running any action, you MUST inspect current live state (e.g. git status/log, modified files, recent messages, and issue status) and avoid duplicating already-completed work.',
      '</interrupted-turn-recovery>',
    ].join('\n');
  }

  const single = groups.length === 1 ? groups[0]! : null;
  const effectiveInterrupted = single ? single.interrupted : Boolean(params.interrupted);
  const effectiveAttempt = single ? single.attempt : params.attempt;
  const cleanReason = single ? single.reason : sanitizeReason(params.priorReason);
  const kind = effectiveInterrupted ? 'was interrupted' : 'failed';
  return [
    '<interrupted-turn-recovery>',
    `WARNING: The previous turn attempt ${kind} (attempt ${effectiveAttempt}/${params.maxAttempts}; prior failure: ${cleanReason}).`,
    `Affected inbox seq(s): [${seqLabel}].`,
    'Partial side effects from the prior attempt (such as git commits, file edits, sent messages, or issue updates) MAY ALREADY HAVE TAKEN EFFECT.',
    'Before re-running any action, you MUST inspect current live state (e.g. git status/log, modified files, recent messages, and issue status) and avoid duplicating already-completed work.',
    '</interrupted-turn-recovery>',
  ].join('\n');
}

export const DEFAULT_RETRY_ALERT_DETAIL_MAX_CHARS = 280;

const ANSI_ESCAPE_RE =
  // eslint-disable-next-line no-control-regex
  /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;
const NON_WHITESPACE_CTRL_RE =
  // eslint-disable-next-line no-control-regex
  /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;
const RETRY_ALERT_EXTRA_REDACT_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/\b((?:set-)?cookie)\s*:\s*[^\r\n]+/gi, '$1: [REDACTED]'],
  [/\b(cookie)\s*=\s*[^\s;,]+/gi, '$1=[REDACTED]'],
  [/\b(Bearer)\s+(?!\[REDACTED\])[A-Za-z0-9._~+/=-]{6,}/gi, '$1 [REDACTED]'],
  [/(?<![A-Za-z0-9_-])sk-[A-Za-z0-9_-]{10,}(?![A-Za-z0-9_-])/g, '[REDACTED]'],
  [/(?<![A-Za-z0-9_-])AIza[0-9A-Za-z_-]{10,}(?![0-9A-Za-z_-])/g, '[REDACTED]'],
];

/**
 * Extracts a concise, single-paragraph, ANSI-stripped, secret-redacted diagnostic excerpt
 * from CLI/provider stderr or diagText for retry-exhausted alert cards.
 */
export function formatRetryAlertDetail(
  rawDetail: string | null | undefined,
  reason?: string | null,
  maxChars = DEFAULT_RETRY_ALERT_DETAIL_MAX_CHARS,
): string | undefined {
  if (typeof rawDetail !== 'string' || rawDetail.trim().length === 0) return undefined;
  const stripped = rawDetail.replace(ANSI_ESCAPE_RE, '').replace(NON_WHITESPACE_CTRL_RE, '');
  let redacted = redactSecrets(stripped);
  for (const [pattern, replacement] of RETRY_ALERT_EXTRA_REDACT_RULES) {
    redacted = redacted.replace(pattern, replacement);
  }
  const collapsed = redacted.replace(/\s+/g, ' ').trim();
  if (!collapsed) return undefined;
  const normalizedReason = typeof reason === 'string' ? reason.replace(/\s+/g, ' ').trim() : '';
  if (normalizedReason && collapsed.toLowerCase() === normalizedReason.toLowerCase()) {
    return undefined;
  }
  const limit = Math.max(16, Math.floor(maxChars));
  if (collapsed.length <= limit) return collapsed;
  return `${collapsed.slice(0, Math.max(1, limit - 3)).trimEnd()}...`;
}

export function buildRetryExhaustedAlert(params: {
  issueId?: string | null;
  actor: Pick<ActorRecord, 'id' | 'name' | 'kind' | 'parentId'>;
  targetActorId: string;
  reason: string;
  detail?: string | null;
  attempts: number;
  maxAttempts: number;
  peekedInbox: readonly InboxRecord[];
  circuitBreakerTripped?: boolean;
  consecutiveSameErrorCount?: number;
  errorSignature?: string;
  ts?: number;
}): InboxPostInput {
  const inboxSeqs = params.peekedInbox.map((i) => i.seq);
  const inboxPreview = buildInboxPreview(params.peekedInbox);
  const cleanReason = params.reason.replace(/\s+/g, ' ').trim().slice(0, 400);
  const cleanDetail = formatRetryAlertDetail(params.detail, cleanReason);
  const previewText = inboxPreview
    .map((p) => `#${p.seq} (${p.senderId}/${p.kind}): ${p.preview || '(empty)'}`)
    .join('; ');
  const actorLabel =
    params.actor.name && params.actor.name !== params.actor.id
      ? `${params.actor.name} (${params.actor.id})`
      : params.actor.id;
  const breakerSuffix = params.circuitBreakerTripped
    ? ` [same-error no-progress circuit breaker tripped after ${params.consecutiveSameErrorCount ?? params.attempts} consecutive identical failures]`
    : '';
  const detailSegment = cleanDetail
    ? ` Details: ${cleanDetail}${cleanDetail.endsWith('.') ? '' : '.'}`
    : '';
  const isUserTarget = params.targetActorId === 'user' || params.targetActorId === 'owner';
  const firstPreview = inboxPreview
    .map((p) => p.preview.trim())
    .find((p) => p.length > 0 && !p.startsWith('{') && !p.startsWith('['));
  const userPreviewSuffix = firstPreview
    ? `\n\n未完成的消息：${firstPreview.length > 120 ? `${firstPreview.slice(0, 117).trimEnd()}...` : firstPreview}`
    : '';
  const isOutputTruncated = cleanReason === 'output_truncated';
  const missing = /^cli_not_found(?::([a-z0-9_-]+))?$/i.exec(cleanReason);
  const auth = /^(?:([a-z0-9_-]+)_cli_auth_required|delegate_auth_required:([a-z0-9_-]+)|cli_auth_required(?::([a-z0-9_-]+))?)$/i.exec(cleanReason);
  const cli = missing?.[1] || auth?.[1] || auth?.[2] || auth?.[3] || '当前引擎';
  const userText = missing
    ? `找不到 ${cli} 命令。请在运行 Leaf 的电脑上安装该 CLI 并检查 PATH，或在设置中切换到已就绪的引擎，然后重新发送消息。${userPreviewSuffix}`
    : auth
    ? `${cli} 未登录或登录已失效。请重新登录，或在设置中切换到已就绪的引擎，然后重新发送消息。${userPreviewSuffix}`
    : isOutputTruncated
    ? `模型输出达到长度上限被截断（stopReason=length），为避免返回残缺内容，系统已停止本轮重试。建议将请求拆分或要求精简输出后重试。${userPreviewSuffix}`
    : params.circuitBreakerTripped
      ? `刚才的消息连续多次遇到相同故障，系统已自动停止重试，避免持续空转。请检查引擎安装和登录状态，或在设置中切换引擎后重发。${userPreviewSuffix}`
      : `刚才的消息在自动重试 ${params.attempts} 次后仍未能成功处理，系统已停止本轮重试。建议稍后重新发送一次请求；如果持续出现，再检查运行环境或账号状态。${userPreviewSuffix}`;
  const internalText = `ALERT: Turn retry exhausted for ${actorLabel} after ${params.attempts}/${params.maxAttempts} attempts${breakerSuffix} (reason: ${cleanReason}).${detailSegment} Affected inbox seq(s): [${inboxSeqs.join(', ')}]. Preview: ${previewText}`;
  return {
    targetActorId: params.targetActorId,
    senderId: params.actor.id,
    kind: 'alert',
    readUrgency: 'now',
    ...(params.issueId ? { refId: params.issueId } : {}),
    dedupKey: `turn_retry_exhausted:${params.actor.id}:${inboxSeqs.slice(0, 32).join(',')}`,
    payload: {
      event: 'turn.retry_exhausted',
      ...(params.issueId ? { issueId: params.issueId } : {}),
      priority: 'high',
      actorId: params.actor.id,
      actorName: params.actor.name,
      parentId: params.actor.parentId,
      reason: cleanReason,
      ...(cleanDetail ? { detail: cleanDetail } : {}),
      attempts: params.attempts,
      maxAttempts: params.maxAttempts,
      ...(params.circuitBreakerTripped
        ? {
            circuitBreakerTripped: true,
            consecutiveSameErrorCount: params.consecutiveSameErrorCount ?? params.attempts,
            ...(params.errorSignature ? { errorSignature: params.errorSignature } : {}),
          }
        : {}),
      inboxSeqs,
      inboxPreview,
      ts: params.ts ?? Date.now(),
      text: isUserTarget ? userText : internalText,
    },
  };
}

export const DEFAULT_DELIVERY_HINT_TEXT =
  'Previous turn ended without calling `ctx post --to user` or `ctx issue say <Ixxxx> --to user`, so nothing was delivered to the Owner. Send your reply explicitly via `ctx post --to user` (for main chat) or `ctx issue say <Ixxxx> --to user` (for issue threads) instead of bare text output.';

export interface ZeroDeliveryGuardDecision {
  readonly triggered: boolean;
  readonly reason?:
    | 'zero_delivery_after_tool_error'
    | 'zero_delivery_clean_exit'
    | 'writeback_delivery_failed';
  readonly alerts?: InboxPostInput[];
  /** Corrective hint injected into the actor's own inbox on `zero_delivery_clean_exit` (1-shot waking `now` on first miss, `next` if already hinted). */
  readonly deliveryHint?: InboxPostInput;
  readonly failedWriteback?: FailedWritebackSummary;
}

function buildDeliveryHintText(targets: ReadonlyArray<{ issueId: string | null | undefined; seqs: readonly number[] }>): string {
  const describe = (t: { issueId: string | null | undefined; seqs: readonly number[] }) => {
    const seqSuffix = t.seqs.length > 0 ? ` (inbox seq ${t.seqs.join(', ')})` : '';
    return t.issueId ? `${t.issueId}${seqSuffix}` : `main chat${seqSuffix}`;
  };
  if (targets.length === 1) {
    const only = targets[0]!;
    if (only.issueId) {
      return `Previous turn ended without sending an explicit reply to the Owner on ${describe(only)}. Nothing was shown to the Owner. Reply now via \`ctx issue say ${only.issueId} --to user\` (or if you delegated work, send a brief progress note or register \`ctx wait\`).`;
    }
    return `Previous turn ended without sending an explicit reply to the Owner in ${describe(only)}. Nothing was shown to the Owner. Reply now via \`ctx post --to user\` (or if you delegated work, send a brief progress note or register \`ctx wait\`).`;
  }
  if (targets.length > 1) {
    const list = targets.map(describe).join('; ');
    return `Previous turn ended without sending explicit replies to the Owner for: ${list}. Nothing was shown to the Owner. Send each missing reply via \`ctx post --to user\` (for main chat) or \`ctx issue say <Ixxxx> --to user\` (for issue threads).`;
  }
  return DEFAULT_DELIVERY_HINT_TEXT;
}

/**
 * Shared observability guardrail for turns (Harness, Delegate, & API) that finish cleanly
 * (exitCode=0 / final step) with missing or failed outbound writeback:
 * - For `root`, check direct Owner inputs separately for main chat and each issue. Internal
 *   activity, issue mutations and ending the turn do not acknowledge another conversation.
 * - For `root` triggered by a non-Owner message (worker report, timer/alarm, child `issue_say`),
 *   fires when a writeback tool error caused zero outbound delivery (never on clean empty returns
 *   or unrelated non-writeback tool errors).
 * - For `delegate:*` workers with a `parentId`, fires when `ctx issue say` failed with zero
 *   `issue_say` delivery (even if `ctx post --to parent` ran) or `ctx post` failed with zero delivery
 *   to parent/issue (never on normal clean delegate exits without writeback failures).
 * - For other non-root actors with a `parentId`, fires when tool error(s) occurred with zero
 *   meaningful outbound deliveries, or when `ctx issue say` failed without `issue_say` delivery.
 */
export function evaluateZeroDeliveryGuard(params: {
  actor: Pick<ActorRecord, 'id' | 'name' | 'kind' | 'parentId'>;
  turnId: string;
  peekedInbox: readonly InboxRecord[];
  pendingDrainSeqs: readonly number[];
  ownerProgress?: {
    hasOwnerInput: boolean;
    missing: Map<string | null, InboxRecord[]>;
    deferredThreads?: () => Set<string | null>;
  };
  sentDuringTurn: readonly TurnDelivery[];
  pendingOutboundInbox: readonly TurnDelivery[];
  replyText?: string | null;
  syntheticFallbackText?: string | null;
  toolErrorCount: number;
  toolSteps?: readonly ZeroDeliveryToolStep[];
  isDelegate?: boolean;
  isHandshake?: boolean;
  endedByPost?: boolean;
  issueId?: string | null;
}): ZeroDeliveryGuardDecision {
  if (params.isHandshake || params.actor.id === RELEASE_CANARY_ACTOR_ID) {
    return { triggered: false };
  }

  const isMeaningfulDelivery = isMeaningfulInboxDeliveryKind;
  const allDeliveries = [...params.sentDuringTurn, ...params.pendingOutboundInbox];
  const hasAnySentDelivery = allDeliveries.some((m) => isMeaningfulDelivery(m.kind));
  const ownerReplies = new Set(allDeliveries.map(ownerReplyThread));
  ownerReplies.delete(undefined);
  const hasUserChatDelivery = ownerReplies.has(null);
  const hasOwnerFacingDelivery = ownerReplies.size > 0;
  const deliveredIssueSayIds = new Set<string>();
  const deliveredUserIssueSayIds = new Set<string>();
  let hasAnyIssueSayDelivery = false;
  let hasAnyUserIssueSayDelivery = false;
  for (const m of allDeliveries) {
    if ((m.kind ?? '').trim().toLowerCase() !== 'issue_say') continue;
    hasAnyIssueSayDelivery = true;
    const isUserTarget = ownerReplyThread(m) !== undefined;
    if (isUserTarget) hasAnyUserIssueSayDelivery = true;
    const normRef = normalizeIssueRefId(m.refId);
    if (normRef) {
      deliveredIssueSayIds.add(normRef);
      if (isUserTarget) deliveredUserIssueSayIds.add(normRef);
    }
  }
  const hasParentDelivery = Boolean(
    params.actor.parentId &&
      allDeliveries.some(
        (m) => isMeaningfulDelivery(m.kind) && m.targetActorId === params.actor.parentId,
      ),
  );

  const hasToolSteps = params.toolSteps !== undefined;
  const failedWriteback = inspectZeroDeliveryToolErrors(params.toolSteps ?? []);
  const hasCompletedIssueMutation = inspectCompletedIssueMutationSteps(params.toolSteps ?? []);
  const hasEffectiveTurnDelivery = hasAnySentDelivery || hasCompletedIssueMutation;
  const hasWritebackToolError = failedWriteback.totalWritebackErrors > 0;
  const isFailedIssueSayRecovered = (target: FailedIssueSayTarget): boolean => {
    if (target.issueId) {
      return target.toScope === 'user'
        ? deliveredUserIssueSayIds.has(target.issueId)
        : deliveredIssueSayIds.has(target.issueId);
    }
    return target.toScope === 'user' ? hasAnyUserIssueSayDelivery : hasAnyIssueSayDelivery;
  };
  const hasUnrecoveredIssueSayFailure =
    failedWriteback.failedIssueSayTargets.length > 0
      ? failedWriteback.failedIssueSayTargets.some((t) => !isFailedIssueSayRecovered(t))
      : failedWriteback.failedIssueSayCount > 0 && !hasAnyIssueSayDelivery;
  const hasUnrecoveredOwnerFacingIssueSayFailure =
    failedWriteback.failedIssueSayTargets.some(
      (t) => t.toScope !== 'non_user' && !isFailedIssueSayRecovered(t),
    );
  const hasUnrecoveredUserPostFailure =
    failedWriteback.failedPostToUserCount > 0 && !hasUserChatDelivery;

  let missing = params.ownerProgress?.missing ?? unansweredOwnerThreads(
    params.actor.kind === 'root' ? params.peekedInbox : [], allDeliveries,
  );
  const hasOwnerInput = params.ownerProgress?.hasOwnerInput ?? (groupOwnerThreads(params.peekedInbox).size > 0);
  const hasNonSyntheticInput = params.peekedInbox.some(
    (m) => !isPassiveCcInboxMessage(m) && !isSyntheticInboxKind(m.kind),
  );

  let triggered = false;
  let reason: ZeroDeliveryGuardDecision['reason'];
  let targetActorId: string | null = null;
  let failureScope: 'root_zero' | 'root_owner_masked' | 'delegate_writeback' | 'child_zero' = 'root_zero';

  // Worker progress is populated only for direct Owner questions on
  // issues this worker can still speak for. Other work reports to parent.
  const leadReply = params.actor.kind === 'worker' && params.ownerProgress?.hasOwnerInput === true;
  if (params.isDelegate && !leadReply && !(params.actor.kind === 'root' && !params.actor.parentId)) {
    if (params.actor.parentId) {
      if (hasUnrecoveredIssueSayFailure) {
        triggered = true;
        reason = 'writeback_delivery_failed';
        targetActorId = params.actor.parentId;
        failureScope = 'delegate_writeback';
      } else if (
        failedWriteback.failedPostCount > 0 &&
        !hasParentDelivery &&
        !hasAnyIssueSayDelivery &&
        !params.endedByPost
      ) {
        triggered = true;
        reason = 'writeback_delivery_failed';
        targetActorId = params.actor.parentId;
        failureScope = 'delegate_writeback';
      }
    }
  } else if (params.actor.kind === 'root' || leadReply) {
    // Once every direct question is covered, unrelated or recovered tool errors
    // cannot manufacture an alert on another conversation.
    if (hasOwnerInput && !missing.size) return { triggered: false };
    if (
      hasEffectiveTurnDelivery &&
      (hasUnrecoveredUserPostFailure ||
        hasUnrecoveredOwnerFacingIssueSayFailure ||
        (!hasOwnerFacingDelivery &&
          (hasUnrecoveredIssueSayFailure ||
            (missing.size > 0 && params.toolErrorCount > 0 && (!hasToolSteps || hasWritebackToolError)))))
    ) {
      triggered = true;
      reason = 'writeback_delivery_failed';
      targetActorId = 'user';
      failureScope = 'root_owner_masked';
    } else if (missing.size > 0) {
      const hasRelevantToolError = hasWritebackToolError || (!hasToolSteps && params.toolErrorCount > 0);
      if (!hasRelevantToolError && params.ownerProgress?.deferredThreads) {
        missing = new Map(missing);
        for (const thread of params.ownerProgress.deferredThreads()) missing.delete(thread);
        if (!missing.size) return { triggered: false };
      }
      triggered = true;
      reason = hasRelevantToolError ? 'zero_delivery_after_tool_error' : 'zero_delivery_clean_exit';
      targetActorId = 'user';
    } else if (
      !params.endedByPost &&
      !hasEffectiveTurnDelivery &&
      (hasWritebackToolError || (!hasToolSteps && params.toolErrorCount > 0 && hasNonSyntheticInput))
    ) {
      triggered = true;
      reason = 'zero_delivery_after_tool_error';
      targetActorId = 'user';
      failureScope = 'root_zero';
    }
  } else if (params.actor.parentId) {
    if (hasUnrecoveredIssueSayFailure) {
      triggered = true;
      reason = 'writeback_delivery_failed';
      targetActorId = params.actor.parentId;
      failureScope = 'delegate_writeback';
    } else if (
      failedWriteback.failedPostCount > 0 &&
      !hasParentDelivery &&
      !hasAnyIssueSayDelivery &&
      !params.endedByPost
    ) {
      triggered = true;
      reason = 'writeback_delivery_failed';
      targetActorId = params.actor.parentId;
      failureScope = 'delegate_writeback';
    } else if (!params.endedByPost && params.toolErrorCount > 0 && hasNonSyntheticInput && !hasEffectiveTurnDelivery) {
      triggered = true;
      reason = 'zero_delivery_after_tool_error';
      targetActorId = params.actor.parentId;
      failureScope = 'child_zero';
    }
  }

  if (!triggered || !reason || !targetActorId) {
    return { triggered: false };
  }

  const isUserTarget = targetActorId === 'user' || targetActorId === 'owner';

  // Keep receipt attribution local to each missing conversation. Never redirect main chat
  // via a worker binding, telemetry, or a passive reminder about an earlier issue.
  const targets = isUserTarget && missing.size
    ? Array.from(missing, ([issueId, rows]) => ({ issueId, seqs: rows.map(row => row.seq) }))
    : [{ issueId: params.issueId, seqs: params.pendingDrainSeqs }];
  const issueId = targets.length === 1 ? targets[0]!.issueId : null;
  if (reason === 'zero_delivery_clean_exit') {
    // Clean-exit missing replies are an internal model delivery miss, never a user-facing
    // system alert. Hint the model itself (1-shot waking `now` on first miss; downgrade to `next`
    // if this turn already received a `delivery_hint` so repeated misses can never self-wake loop).
    const hadPriorDeliveryHint = params.peekedInbox.some(
      (m) => (m.kind ?? '').trim().toLowerCase() === DELIVERY_HINT_INBOX_KIND,
    );
    // A corrective reply is a continuation of the original CLI task. Carry
    // only a reference so a hint can never supply its own filesystem path.
    const task = params.peekedInbox.find(m => m.senderId === 'user' && m.kind === 'issue_say' &&
      m.payload.taskCwd !== undefined && m.refId === issueId);
    const deliveryHint: InboxPostInput = {
      targetActorId: params.actor.id,
      senderId: 'system',
      kind: DELIVERY_HINT_INBOX_KIND,
      readUrgency: hadPriorDeliveryHint ? 'next' : 'now',
      ...(issueId ? { refId: issueId } : {}),
      dedupKey: `${DELIVERY_HINT_INBOX_KIND}:${params.actor.id}`,
      payload: {
        event: 'turn.delivery_hint',
        ...(task ? { taskInputSeq: task.seq } : {}),
        reason,
        actorId: params.actor.id,
        turnId: params.turnId,
        ...(issueId ? { issueId } : {}),
        inboxSeqs: targets.flatMap((t) => t.seqs),
        unansweredThreads: targets.map(({ issueId: tid, seqs }) => ({
          issueId: tid ?? null,
          inboxSeqs: [...seqs],
        })),
        text: buildDeliveryHintText(targets),
      },
    };
    return {
      triggered: true,
      reason,
      deliveryHint,
    };
  }

  const rawReply = (params.replyText ?? '').trim();
  const isSynthetic =
    rawReply.length === 0 ||
    (params.syntheticFallbackText ? rawReply === params.syntheticFallbackText.trim() : false);
  const replyExcerpt = isSynthetic ? '' : rawReply.slice(0, 1500);

  let text: string;
  if (isUserTarget) {
    // Owner-facing messages require explicit delivery; never forward unposted internal drafts to user.
    text =
      failureScope === 'root_owner_masked'
        ? '后台处理已推进，但给你的回复未能正常发出。系统已自动收尾，你可以稍后重发一次，或直接问我当前进展。'
        : '本轮处理过程中出现异常，未能正常发出回复。系统已自动结束本轮以避免卡住，无需额外操作；如需继续，请再发一次消息。';
  } else {
    const actorLabel =
      params.actor.name && params.actor.name !== params.actor.id
        ? `${params.actor.name} (${params.actor.id})`
        : params.actor.id;
    const failedOps: string[] = [];
    if (failedWriteback.failedIssueSayCount > 0) failedOps.push('ctx issue say');
    if (failedWriteback.failedPostCount > 0) failedOps.push('ctx post');
    const failedOpsLabel = failedOps.length > 0 ? failedOps.join(' / ') : 'outbound writeback';

    const header =
      failureScope === 'delegate_writeback'
        ? `ALERT: ${actorLabel} exited cleanly (exitCode=0), but ${failedOpsLabel} failed without delivering the expected writeback.`
        : `ALERT: ${actorLabel} exited cleanly (exitCode=0) after ${params.toolErrorCount} tool error(s) without delivering an outbound reply.`;

    const sections: string[] = [header];
    if (failedWriteback.sampleError) {
      sections.push(`Writeback error detail:\n${failedWriteback.sampleError}`);
    }
    if (replyExcerpt) {
      sections.push(`Unposted turn output:\n${replyExcerpt}`);
    }
    text = sections.join('\n\n');
  }

  return {
    triggered: true,
    reason,
    ...(hasWritebackToolError ? { failedWriteback } : {}),
    alerts: targets.map(({ issueId, seqs }) => ({
      targetActorId,
      senderId: params.actor.id,
      kind: leadReply ? 'issue_say' : 'alert',
      readUrgency: 'now',
      ...(issueId ? { refId: issueId } : {}),
      dedupKey: `zero_delivery_guard:${params.actor.id}:${params.turnId}:${issueId ?? 'main'}`,
      payload: {
        event: 'turn.zero_delivery_guard',
        priority: 'high',
        zeroDeliveryGuard: true,
        reason,
        errorCode: reason,
        actorId: params.actor.id,
        actorName: params.actor.name,
        toolErrorCount: params.toolErrorCount,
        ...(!isUserTarget && hasWritebackToolError ? { failedWriteback } : {}),
        inboxSeqs: [...seqs],
        ...(issueId ? { issueId } : {}),
        text,
      },
    })),
  };
}

/**
 * Mirrors native CLI delegate fallback (`harness-turn-finalize.ts:631-651`) for API-mode workers:
 * when a worker finishes a turn cleanly without calling `post(to=parent)` / `ctx post --to parent`
 * / `ctx issue say --to parent` (and `evaluateZeroDeliveryGuard` did not already emit an alert),
 * auto-relay its unposted reply (or explicit empty-reply notice on non-synthetic input) to `parentId`
 * so the parent never silently loses a worker's report.
 */
export function evaluateApiWorkerParentFallback(params: {
  actor: Pick<ActorRecord, 'id' | 'name' | 'kind' | 'parentId'>;
  turnId: string;
  peekedInbox: readonly InboxRecord[];
  sentDuringTurn: readonly (Pick<InboxRecord, 'targetActorId' | 'kind' | 'payload'> &
    Partial<Pick<InboxRecord, 'deliverAt' | 'createdAt'>>)[];
  pendingOutboundInbox: readonly Pick<InboxPostInput, 'targetActorId' | 'kind'>[];
  replyText?: string | null;
  isHandshake?: boolean;
  compactedByTool?: boolean;
  endedByPost?: boolean;
  zeroDeliveryTriggered?: boolean;
  issueId?: string | null;
  resolvedParentIds?: readonly string[];
}): InboxPostInput | null {
  if (
    params.actor.kind !== 'worker' ||
    !params.actor.parentId ||
    params.isHandshake ||
    params.actor.id === RELEASE_CANARY_ACTOR_ID ||
    params.compactedByTool ||
    params.endedByPost ||
    params.zeroDeliveryTriggered
  ) {
    return null;
  }

  const endedByCtxPost = params.sentDuringTurn.some(
    (m) =>
      (m.payload?.end === true || m.payload?.endTurn === true || m.payload?.ctxPostEnd === true) &&
      !isScheduledOrDelayedInboxRecord(m),
  );
  if (endedByCtxPost) return null;

  const parentTargets = new Set<string>([params.actor.parentId, ...(params.resolvedParentIds ?? [])]);
  const sentToParent = [...params.sentDuringTurn, ...params.pendingOutboundInbox].some(
    (m) => parentTargets.has(m.targetActorId) && isMeaningfulInboxDeliveryKind(m.kind),
  );
  if (sentToParent) return null;

  const trimmedReply = (params.replyText ?? '').trim();
  const hasNonSyntheticInput = params.peekedInbox.some(
    (m) => !isPassiveCcInboxMessage(m) && !isSyntheticInboxKind(m.kind),
  );
  if (trimmedReply.length === 0 && !hasNonSyntheticInput) {
    return null;
  }

  const actorLabel =
    params.actor.name && params.actor.name !== params.actor.id
      ? `${params.actor.name} (${params.actor.id})`
      : params.actor.id;
  const fallbackText =
    trimmedReply.length > 0
      ? trimmedReply
      : `Worker ${actorLabel} completed turn without calling post(to=parent) and produced no reply text.`;

  return {
    targetActorId: params.actor.parentId,
    senderId: params.actor.id,
    kind: 'message',
    ...(params.issueId ? { refId: params.issueId } : {}),
    dedupKey: `api_worker_parent_fallback:${params.actor.id}:${params.turnId}`,
    payload: {
      text: fallbackText,
      fallback: 'api_worker_unposted_reply',
      turnId: params.turnId,
      ...(params.issueId ? { issueId: params.issueId } : {}),
    },
  };
}

/**
 * Safe plain-text delivery fallback for API root and current issue lead turns. For hosted models
 * only accept the response observed on the controlled upstream connection.
 * When a model replies directly to a single unambiguous Owner thread with
 * `stopReason === 'stop'`, zero tool calls/errors, zero prior deliveries, and substantive non-thought
 * plain text, deliver that cleaned reply to `user` instead of trapping the user in a repeating
 * `turn.zero_delivery_guard` loop.
 *
 * Strictly never fires for:
 * - ordinary workers, handshakes, canary, or unverified hosted replies;
 * - turns with any tool call, tool error, `endedByPost`, `compactedByTool`, or prior meaningful delivery;
 * - multi-thread batches or batches containing non-Owner active inputs;
 * - empty, whitespace-only, thinking-only, or raw tool-call/protocol markup text.
 */
export function evaluateApiRootPlainTextFallback(params: {
  actor: Pick<ActorRecord, 'id' | 'name' | 'kind' | 'parentId'>;
  turnId: string;
  providerKind: string;
  providerLocalFree?: boolean;
  leadIssues?: ReadonlyMap<string, number>;
  controlledResponse?: boolean;
  stopReason: 'stop' | 'tool_calls' | 'length' | 'aborted';
  peekedInbox: readonly InboxRecord[];
  ownerProgress?: {
    hasOwnerInput: boolean;
    missing: Map<string | null, InboxRecord[]>;
    deferredThreads?: () => Set<string | null>;
  };
  sentDuringTurn: readonly TurnDelivery[];
  pendingOutboundInbox: readonly TurnDelivery[];
  replyText?: string | null;
  totalToolCallsCount: number;
  toolErrorCount: number;
  toolSteps?: readonly ZeroDeliveryToolStep[];
  isHandshake?: boolean;
  compactedByTool?: boolean;
  endedByPost?: boolean;
}): InboxPostInput | null {
  if (
    (params.actor.kind === 'worker'
      ? !params.leadIssues?.size || !params.controlledResponse
      : params.actor.kind !== 'root' || params.actor.parentId) ||
    params.isHandshake ||
    params.actor.id === RELEASE_CANARY_ACTOR_ID ||
    params.stopReason !== 'stop' ||
    // A hint is not a passive input here. Its answer may belong to a
    // different question, even when the new question is on the same thread.
    params.peekedInbox.some(m => m.kind.trim().toLowerCase() === DELIVERY_HINT_INBOX_KIND) ||
    params.endedByPost ||
    params.compactedByTool ||
    params.totalToolCallsCount > 0 ||
    params.toolErrorCount > 0 ||
    (params.toolSteps !== undefined && params.toolSteps.length > 0)
  ) {
    return null;
  }

  const normalizedKind = params.providerKind.trim().toLowerCase();
  const isCompatOrLocal =
    normalizedKind === 'custom' ||
    normalizedKind === 'openai-compatible' ||
    params.providerLocalFree === true;
  if (!isCompatOrLocal && !params.controlledResponse) return null;

  const allDeliveries = [...params.sentDuringTurn, ...params.pendingOutboundInbox];
  if (allDeliveries.some((m) => isMeaningfulInboxDeliveryKind(m.kind))) {
    return null;
  }

  const missing = new Map(
    params.ownerProgress?.missing ?? unansweredOwnerThreads(params.peekedInbox, allDeliveries),
  );
  if (params.ownerProgress?.deferredThreads) {
    for (const thread of params.ownerProgress.deferredThreads()) missing.delete(thread);
  }
  if (missing.size !== 1) return null;
  const [targetThread] = missing.keys();
  if (targetThread === undefined) return null;

  const activeInputs = params.peekedInbox.filter(
    (m) => !isPassiveCcInboxMessage(m) && !isSyntheticInboxKind(m.kind),
  );
  if (activeInputs.length === 0) return null;
  if (params.actor.kind === 'worker' && (!targetThread || !params.leadIssues?.has(targetThread) ||
      activeInputs.some(row => row.kind !== 'issue_say' || row.refId !== targetThread ||
        row.targetActorId !== params.actor.id || row.payload.cancelled || row.payload.messageType === 'system_recall_notice'))) return null;
  const ownerThreads = groupOwnerThreads(activeInputs);
  let ownerInputCount = 0;
  for (const rows of ownerThreads.values()) ownerInputCount += rows.length;
  if (ownerInputCount !== activeInputs.length || ownerThreads.size !== 1 || !ownerThreads.has(targetThread)) {
    return null;
  }

  const fallbackText = sanitizeApiPlainTextReply(params.replyText);
  if (!fallbackText) return null;

  return {
    targetActorId: 'user',
    senderId: params.actor.id,
    kind: targetThread ? 'issue_say' : 'message',
    readUrgency: 'now',
    ...(targetThread ? { refId: targetThread } : {}),
    dedupKey: `api_root_plaintext_fallback:${params.actor.id}:${params.turnId}:${targetThread ?? 'main'}`,
    payload: {
      text: fallbackText,
      fallback: 'api_root_plaintext_reply',
      turnId: params.turnId,
      ...(targetThread ? { issueId: targetThread } : {}),
    },
  };
}

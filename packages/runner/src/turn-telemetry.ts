// Cohesive turn telemetry helpers for @leaf/runner:
// - 5-stage turn latency decomposition with interval-union tool timing (never double-counting parallel tools)
// - Issue attribution inheritance (`actor.issueId` + drained inbox fallback)
// - Deterministic structured `meta.errorCode` classification
// - Structured `meta.promptTruncation` aggregation
// - Persisted harness assistant `meta` payload assembly (keeps harness-turn-runner.ts < 765 LOC)

import { estimateTokens } from '../../platform/src/token-estimate.ts';
import { groupOwnerThreads, resolveTurnIssueId } from './boundary-client.ts';
import { isTurnAlreadyActiveFailure } from './harness-child-env.ts';
import type {
  ActorRuntimeMode,
  DelegateAccountFatalInfo,
  DelegateUsage,
  PersistedTurnStep,
  UsageBillingMode,
} from './harness-turn-helpers.ts';
import {
  computeHarnessTurnContextTokens,
  type PersistedWorldSnapshotMeta,
} from './harness-turn-settlement.ts';
import type { ActorRecord, InboxRecord } from './store-ro.ts';
import {
  DELIVERY_HINT_INBOX_KIND,
  isIntentionalPreemptionInterruptReason,
  isUserStopInterruptReason,
  type TurnRetryRecord,
} from './turn-retry-policy.ts';
import {
  computeCacheHitRate,
  normalizeCliForAccounting,
  resolveInputTokensIncludesCache,
  type SessionCumulativeUsage,
} from './usage-accounting.ts';

export interface TurnTimingBreakdown {
  readonly inboxQueueWaitMs: number;
  readonly harnessSpawnMs: number;
  readonly llmTtftMs: number | null;
  readonly toolExecMs: number;
  readonly thinkingMs: number;
  readonly turnWallMs: number;
  readonly toolCallCount: number;
  /**
   * False when a lazy per-turn stdio CLI emitted no init/readiness event before model output or
   * exit, so `harnessSpawnMs` reflects only process spawn/setup and `llmTtftMs` may include
   * unmeasured CLI boot/buffering time. Omitted when measured normally.
   */
  readonly spawnReadyMeasured?: boolean;
  readonly attemptCount?: number;
  readonly priorAttemptsWallMs?: number;
}

export interface PromptTruncationInfo {
  readonly truncated: true;
  readonly rawBytes: number;
  readonly keptBytes: number;
  readonly droppedEntries: number;
  readonly sources?: readonly string[];
}

export type TurnErrorCode =
  | 'turn_already_active'
  | 'tool_call_during_handshake'
  | 'account_fatal'
  | 'rate_limited'
  | 'user_abort'
  | 'max_steps_reached'
  | 'output_truncated'
  | 'ttft_timeout'
  | 'admission_queue_timeout'
  | 'timeout'
  | 'model_404'
  | 'model_access_denied'
  | 'auth_error'
  | 'client_400'
  | 'provider_5xx'
  | 'provider_error'
  | 'agy_cli_exit_1'
  | 'harness_nonzero_exit'
  | 'turn_failed';

export interface TurnTimingTracker {
  markSpawnReady(ts?: number, opts?: { readonly measured?: boolean }): void;
  markPromptDispatched(ts?: number, opts?: { readonly force?: boolean }): void;
  markFirstStreamEvent(ts?: number): void;
  markAdmissionQueued(waitedMs?: number, ts?: number): void;
  markAdmissionAcquired(waitedMs?: number, ts?: number): void;
  onToolStart(callIdOrKey?: string, ts?: number): void;
  onToolEnd(callIdOrKey?: string, ts?: number): void;
  resetAttempt(attemptStartedAtMs?: number): void;
  finalize(opts?: { turnEndedAtMs?: number; durationMs?: number; toolCallCountFloor?: number }): TurnTimingBreakdown;
}

const ISSUE_ID_RE = /^I\d+$/i;

function normalizeIssueId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return ISSUE_ID_RE.test(trimmed) ? trimmed.toUpperCase() : null;
}

/**
 * Computes the union duration (in non-negative integer ms) across possibly overlapping
 * `[startMs, endMs]` intervals so parallel tool calls are never double-counted.
 */
export function mergeIntervalsMs(intervals: ReadonlyArray<readonly [number, number]>): number {
  const clean: Array<[number, number]> = [];
  for (const [rawStart, rawEnd] of intervals) {
    if (!Number.isFinite(rawStart) || !Number.isFinite(rawEnd)) continue;
    const s = rawStart;
    const e = Math.max(s, rawEnd);
    if (e > s) clean.push([s, e]);
  }
  if (clean.length === 0) return 0;
  clean.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let total = 0;
  let curStart = clean[0]![0];
  let curEnd = clean[0]![1];
  for (let i = 1; i < clean.length; i += 1) {
    const [s, e] = clean[i]!;
    if (s <= curEnd) {
      if (e > curEnd) curEnd = e;
    } else {
      total += curEnd - curStart;
      curStart = s;
      curEnd = e;
    }
  }
  total += curEnd - curStart;
  return Math.max(0, Math.round(total));
}

export function computeEarliestInboxCreatedAtMs(
  peekedInbox: readonly Pick<InboxRecord, 'createdAt' | 'deliverAt'>[],
): number | null {
  let earliest = Number.POSITIVE_INFINITY;
  for (const item of peekedInbox) {
    const createdAt =
      typeof item.createdAt === 'number' && Number.isFinite(item.createdAt) && item.createdAt > 0
        ? item.createdAt
        : null;
    if (createdAt === null) continue;
    const deliverAt =
      typeof item.deliverAt === 'number' && Number.isFinite(item.deliverAt) && item.deliverAt > 0
        ? item.deliverAt
        : createdAt;
    const eligibleAt = Math.max(createdAt, deliverAt);
    if (eligibleAt < earliest) earliest = eligibleAt;
  }
  return Number.isFinite(earliest) ? earliest : null;
}

export function createTurnTimingTracker(opts: {
  turnStartedAtMs: number;
  earliestInboxCreatedAtMs?: number | null;
}): TurnTimingTracker {
  const turnStartedAtMs = opts.turnStartedAtMs;
  let attemptStartedAtMs = turnStartedAtMs;
  let attemptCount = 1;
  let priorAttemptsWallMs = 0;
  const earliestInboxCreatedAtMs =
    typeof opts.earliestInboxCreatedAtMs === 'number' &&
    Number.isFinite(opts.earliestInboxCreatedAtMs) &&
    opts.earliestInboxCreatedAtMs > 0
      ? opts.earliestInboxCreatedAtMs
      : null;

  let spawnReadyAtMs: number | null = null;
  let spawnReadyMeasured: boolean | null = null;
  let promptDispatchedAtMs: number | null = null;
  let firstStreamEventAtMs: number | null = null;
  const openToolsByKey = new Map<string, number[]>();
  const anonOpenTools: number[] = [];
  const completedIntervals: Array<[number, number]> = [];
  let toolCallCount = 0;
  let admissionQueueStartedAtMs: number | null = null;
  let admissionQueueWaitMs = 0;

  return {
    markSpawnReady(ts = Date.now(), markOpts?: { readonly measured?: boolean }) {
      if (!Number.isFinite(ts)) return;
      const clamped = Math.max(attemptStartedAtMs, ts);
      if (spawnReadyAtMs === null) {
        spawnReadyAtMs = clamped;
        spawnReadyMeasured = markOpts?.measured ?? true;
      } else if (markOpts?.measured === true && spawnReadyMeasured === false && firstStreamEventAtMs === null) {
        spawnReadyAtMs = clamped;
        spawnReadyMeasured = true;
      }
    },
    markPromptDispatched(ts = Date.now(), markOpts?: { readonly force?: boolean }) {
      if (!Number.isFinite(ts)) return;
      const clamped = Math.max(attemptStartedAtMs, ts);
      if (spawnReadyAtMs === null) {
        spawnReadyAtMs = clamped;
        if (spawnReadyMeasured === null) spawnReadyMeasured = true;
      }
      if (promptDispatchedAtMs === null || (markOpts?.force === true && firstStreamEventAtMs === null)) {
        promptDispatchedAtMs = Math.max(spawnReadyAtMs, clamped);
      }
    },
    markFirstStreamEvent(ts = Date.now()) {
      if (firstStreamEventAtMs !== null || !Number.isFinite(ts)) return;
      const base = promptDispatchedAtMs ?? spawnReadyAtMs ?? attemptStartedAtMs;
      firstStreamEventAtMs = Math.max(base, ts);
    },
    markAdmissionQueued(waitedMs = 0, ts = Date.now()) {
      if (!Number.isFinite(ts)) return;
      const waited = Number.isFinite(waitedMs) ? Math.max(0, waitedMs) : 0;
      const inferredStart = ts - waited;
      if (admissionQueueStartedAtMs === null || inferredStart < admissionQueueStartedAtMs) {
        admissionQueueStartedAtMs = Math.max(attemptStartedAtMs, inferredStart);
      }
      admissionQueueWaitMs = Math.max(admissionQueueWaitMs, Math.max(0, ts - admissionQueueStartedAtMs));
    },
    markAdmissionAcquired(waitedMs = 0, ts = Date.now()) {
      if (!Number.isFinite(ts)) return;
      const waited = Number.isFinite(waitedMs) ? Math.max(0, waitedMs) : 0;
      const inferredStart = ts - waited;
      if (admissionQueueStartedAtMs !== null) {
        admissionQueueWaitMs = Math.max(admissionQueueWaitMs, Math.max(0, ts - admissionQueueStartedAtMs));
      } else {
        admissionQueueWaitMs = Math.max(admissionQueueWaitMs, waited);
      }
      admissionQueueStartedAtMs = null;
    },
    onToolStart(callIdOrKey, ts = Date.now()) {
      if (!Number.isFinite(ts)) return;
      const clamped = Math.max(attemptStartedAtMs, ts);
      this.markFirstStreamEvent(clamped);
      toolCallCount += 1;
      const key = callIdOrKey?.trim();
      if (key) {
        const stack = openToolsByKey.get(key) ?? [];
        stack.push(clamped);
        openToolsByKey.set(key, stack);
      } else {
        anonOpenTools.push(clamped);
      }
    },
    onToolEnd(callIdOrKey, ts = Date.now()) {
      if (!Number.isFinite(ts)) return;
      const endTs = Math.max(attemptStartedAtMs, ts);
      const key = callIdOrKey?.trim();
      let startTs: number | undefined;
      if (key) {
        const stack = openToolsByKey.get(key);
        if (stack && stack.length > 0) {
          startTs = stack.pop();
          if (stack.length === 0) openToolsByKey.delete(key);
        }
      }
      if (startTs === undefined && anonOpenTools.length > 0) {
        startTs = anonOpenTools.pop();
      }
      if (startTs !== undefined) {
        completedIntervals.push([startTs, Math.max(startTs, endTs)]);
      } else {
        toolCallCount += 1;
      }
    },
    resetAttempt(nextAttemptStartedAtMs = Date.now()) {
      // Keep original turnStartedAtMs for inboxQueueWaitMs; accumulate elapsed wall time
      // of the discarded attempt into priorAttemptsWallMs before advancing the attempt anchor.
      const nextAnchor = Number.isFinite(nextAttemptStartedAtMs)
        ? Math.max(attemptStartedAtMs, nextAttemptStartedAtMs)
        : Math.max(attemptStartedAtMs, Date.now());
      priorAttemptsWallMs += Math.max(0, Math.round(nextAnchor - attemptStartedAtMs));
      attemptCount += 1;
      attemptStartedAtMs = nextAnchor;
      spawnReadyAtMs = null;
      spawnReadyMeasured = null;
      promptDispatchedAtMs = null;
      firstStreamEventAtMs = null;
      openToolsByKey.clear();
      anonOpenTools.length = 0;
      completedIntervals.length = 0;
      toolCallCount = 0;
      admissionQueueStartedAtMs = null;
      admissionQueueWaitMs = 0;
    },
    finalize(finalOpts = {}): TurnTimingBreakdown {
      const turnEndedAtMs =
        typeof finalOpts.turnEndedAtMs === 'number' && Number.isFinite(finalOpts.turnEndedAtMs)
          ? Math.max(attemptStartedAtMs, finalOpts.turnEndedAtMs)
          : Math.max(attemptStartedAtMs, Date.now());
      const wallFromClock = Math.max(0, Math.round(turnEndedAtMs - attemptStartedAtMs));
      const turnWallMs =
        typeof finalOpts.durationMs === 'number' && Number.isFinite(finalOpts.durationMs) && finalOpts.durationMs >= 0
          ? Math.max(0, Math.round(finalOpts.durationMs))
          : wallFromClock;

      const allIntervals: Array<[number, number]> = [...completedIntervals];
      for (const stack of openToolsByKey.values()) {
        for (const startTs of stack) allIntervals.push([startTs, Math.max(startTs, turnEndedAtMs)]);
      }
      for (const startTs of anonOpenTools) {
        allIntervals.push([startTs, Math.max(startTs, turnEndedAtMs)]);
      }

      const inboxQueueWaitMs =
        earliestInboxCreatedAtMs !== null
          ? Math.max(0, Math.round(turnStartedAtMs - earliestInboxCreatedAtMs))
          : 0;
      const rawSpawnMs =
        spawnReadyAtMs !== null ? Math.max(0, Math.round(spawnReadyAtMs - attemptStartedAtMs)) : 0;
      // Admission queueing is local setup time, never model thinking. If no
      // spawn-ready marker exists (for example an admission timeout), account
      // for the observed queue in setup so the timing components still sum to
      // the turn wall time.
      const harnessSpawnMs = Math.min(turnWallMs, Math.max(rawSpawnMs, admissionQueueWaitMs));

      const dispatchAt = promptDispatchedAtMs ?? spawnReadyAtMs ?? attemptStartedAtMs;
      const llmTtftMs =
        firstStreamEventAtMs !== null
          ? Math.min(turnWallMs, Math.max(0, Math.round(firstStreamEventAtMs - dispatchAt)))
          : null;

      const rawToolExecMs = mergeIntervalsMs(allIntervals);
      const toolExecMs = Math.min(Math.max(0, turnWallMs - harnessSpawnMs), rawToolExecMs);
      const thinkingMs = Math.max(0, turnWallMs - harnessSpawnMs - toolExecMs);
      const effectiveToolCallCount = Math.max(
        toolCallCount,
        typeof finalOpts.toolCallCountFloor === 'number' && Number.isFinite(finalOpts.toolCallCountFloor)
          ? Math.max(0, Math.floor(finalOpts.toolCallCountFloor))
          : 0,
      );

      return {
        inboxQueueWaitMs,
        harnessSpawnMs,
        llmTtftMs,
        toolExecMs,
        thinkingMs,
        turnWallMs,
        toolCallCount: effectiveToolCallCount,
        ...(spawnReadyMeasured === false ? { spawnReadyMeasured: false } : {}),
        ...(attemptCount > 1 ? { attemptCount, priorAttemptsWallMs } : {}),
      };
    },
  };
}

/**
 * Resolves the attributed issueId for a turn, inheriting `actor.issueId` (e.g. issue-bound
 * `del-*` delegate workers) and falling back to drained `delegate`/`goal`/`issue_say` inbox rows.
 */
export function resolveEffectiveTurnIssueId(opts: {
  liveIssueId?: string | null;
  actor?: Pick<ActorRecord, 'issueId'> | null;
  peekedInbox: readonly InboxRecord[];
}): string | null {
  const fromLive = normalizeIssueId(opts.liveIssueId);
  if (fromLive) return fromLive;

  // A correction describes the previous reply, never the scope of this turn.
  const inputs = opts.peekedInbox.filter(item => item.kind !== DELIVERY_HINT_INBOX_KIND);
  const fromStrictInbox = resolveTurnIssueId(inputs);
  if (fromStrictInbox) return fromStrictInbox;

  const fromActor = normalizeIssueId(opts.actor?.issueId);
  if (fromActor) return fromActor;

  // A main-chat input or mixed Owner threads cannot inherit a worker report's issue.
  const threads = groupOwnerThreads(inputs);
  if (threads.size) return threads.size === 1 ? [...threads.keys()][0]! : null;

  const issueCandidates = new Set<string>();
  for (const item of inputs) {
    if (item.payload?.cc === true) continue;
    const direct =
      normalizeIssueId(item.payload?.issueId) ??
      normalizeIssueId(item.payload?.issue) ??
      normalizeIssueId(item.refId);
    if (direct) issueCandidates.add(direct);
  }
  return issueCandidates.size === 1 ? [...issueCandidates][0]! : null;
}

const HTTP_5XX_RE =
  /\b(?:http\s*5\d\d|status(?:\s+code)?\s*[:=]?\s*5\d\d|500|502|503|504|529|bad\s+gateway|gateway\s+timeout|service\s+unavailable|internal\s+server\s+error|upstream\s+(?:overloaded|error))\b/i;
const MODEL_404_RE = /\b(?:model_404|model_not_found|model_unavailable|http\s*404|status(?:\s+code)?\s*[:=]?\s*404)\b/i;
const MODEL_ACCESS_DENIED_RE =
  /\b(?:model_access_denied|permission_error|permission_denied|http\s*403|status(?:\s+code)?\s*[:=]?\s*403)\b/i;
const AUTH_ERROR_RE =
  /\b(?:auth_error|auth_required|auth_expired|unauthorized|unauthenticated|authentication\s+(?:required|failed)|not\s+(?:logged|signed)\s+in|invalid\s+api\s+key|http\s*401|status(?:\s+code)?\s*[:=]?\s*401)\b|run\s+(?:[`'"]?agy[`'"]?\s+to\s+log\s+in|[`'"]?codex\s+login[`'"]?)|\bset\s+codex_api_key\b/i;
const CLIENT_400_RE = /\b(?:client_400|invalid_request_error|http\s*400|status(?:\s+code)?\s*[:=]?\s*400)\b/i;

export function classifyTurnErrorCode(opts: {
  mode: 'harness' | 'api';
  rawCli?: string;
  exitCode?: number | null;
  timedOut?: boolean;
  aborted?: boolean;
  failed?: boolean;
  accountFatal?: DelegateAccountFatalInfo | boolean | null;
  isQuotaOrRateLimit?: boolean;
  isSlotAuthExpired?: boolean;
  toolCallDuringHandshake?: boolean;
  promptRejectCode?: string | null;
  interruptReason?: string | null;
  watchdogReason?: string | null;
  reason?: string | null;
  text?: string | null;
  stderr?: string | null;
  httpStatus?: number | null;
  streamEventsCount?: number;
}): TurnErrorCode | undefined {
  if (opts.toolCallDuringHandshake) return 'tool_call_during_handshake';

  const trimmedInterruptReason = opts.interruptReason?.trim();
  if (
    opts.aborted &&
    !opts.timedOut &&
    (isIntentionalPreemptionInterruptReason(trimmedInterruptReason) ||
      isUserStopInterruptReason(trimmedInterruptReason))
  ) {
    return 'user_abort';
  }

  // Real prompt rejection code (e.g., 'busy') is always a turn_already_active failure.
  if (isTurnAlreadyActiveFailure({ code: opts.promptRejectCode ?? undefined })) {
    return 'turn_already_active';
  }

  if (opts.accountFatal) return 'account_fatal';
  if (opts.isQuotaOrRateLimit) return 'rate_limited';
  if (opts.isSlotAuthExpired) return 'auth_error';

  if (opts.aborted && !opts.timedOut) {
    if (trimmedInterruptReason === 'max_steps_reached') return 'max_steps_reached';
    return 'user_abort';
  }

  const diagText = [opts.reason, opts.stderr].filter(Boolean).join('\n');
  if (opts.timedOut) {
    const w = `${opts.watchdogReason ?? ''} ${diagText} ${opts.text ?? ''}`.toLowerCase();
    if (w.includes('admission_queue_timeout')) return 'admission_queue_timeout';
    if (w.includes('ttft') || w.includes('setup_no_output') || opts.streamEventsCount === 0) return 'ttft_timeout';
    return 'timeout';
  }

  const isFailed =
    opts.failed === true ||
    (typeof opts.exitCode === 'number' && opts.exitCode !== 0);
  const hasPromptRejectCode = Boolean(opts.promptRejectCode?.trim());
  if (!isFailed && !hasPromptRejectCode) return undefined;
  if (isFailed && opts.reason?.trim() === 'output_truncated') {
    return 'output_truncated';
  }

  const status = typeof opts.httpStatus === 'number' && Number.isInteger(opts.httpStatus) ? opts.httpStatus : undefined;
  if (status === 404 || MODEL_404_RE.test(diagText)) return 'model_404';
  if (status === 403 || MODEL_ACCESS_DENIED_RE.test(diagText)) return 'model_access_denied';
  if (status === 401 || AUTH_ERROR_RE.test(diagText)) return 'auth_error';
  if (status === 400 || CLIENT_400_RE.test(diagText)) return 'client_400';
  if ((status !== undefined && status >= 500) || HTTP_5XX_RE.test(diagText)) return 'provider_5xx';
  if (isTurnAlreadyActiveFailure({ text: diagText })) {
    return 'turn_already_active';
  }
  if (!isFailed) return undefined;

  if (isFailed && (opts.reason?.trim() === 'output_truncated' || /\boutput_truncated\b/i.test(diagText))) {
    return 'output_truncated';
  }
  if (opts.mode === 'api' && /^provider_error:/i.test(opts.reason ?? '')) return 'provider_error';

  const replyText = opts.text ?? '';
  if (MODEL_404_RE.test(replyText)) return 'model_404';
  if (MODEL_ACCESS_DENIED_RE.test(replyText)) return 'model_access_denied';
  if (AUTH_ERROR_RE.test(replyText)) return 'auth_error';
  if (CLIENT_400_RE.test(replyText)) return 'client_400';
  if (HTTP_5XX_RE.test(replyText)) return 'provider_5xx';
  if (isTurnAlreadyActiveFailure({ text: replyText })) return 'turn_already_active';

  if (opts.mode === 'harness') {
    const cli = normalizeCliForAccounting(opts.rawCli);
    if (cli === 'agy' && opts.exitCode === 1) return 'agy_cli_exit_1';
    return 'harness_nonzero_exit';
  }
  return 'turn_failed';
}

export function mergePromptTruncations(
  entries: readonly PromptTruncationInfo[],
): PromptTruncationInfo | undefined {
  if (entries.length === 0) return undefined;
  let anyTruncated = false;
  let rawBytes = 0;
  let keptBytes = 0;
  let droppedEntries = 0;
  const sources = new Set<string>();
  for (const e of entries) {
    if (!e || !e.truncated) continue;
    anyTruncated = true;
    rawBytes += Math.max(0, Math.round(e.rawBytes));
    keptBytes += Math.max(0, Math.round(e.keptBytes));
    droppedEntries += Math.max(0, Math.round(e.droppedEntries));
    for (const s of e.sources ?? []) {
      if (s && s.trim()) sources.add(s.trim());
    }
  }
  if (!anyTruncated) return undefined;
  return {
    truncated: true,
    rawBytes,
    keptBytes,
    droppedEntries,
    ...(sources.size > 0 ? { sources: [...sources] } : {}),
  };
}

export function buildHarnessAssistantMeta(opts: {
  isDelegate: boolean; rawCli: string; engine: string; effectiveNativeRuntimeMode: ActorRuntimeMode;
  driverId?: string; targetContinuationKey: string; turnId: string; exitCode: number | null;
  effectiveDurationMs: number; turnIssueId: string | null; effectiveTimedOut: boolean; effectiveInterrupted: boolean;
  persistedSteps: readonly PersistedTurnStep[]; compactedInTurn: boolean; postTurnCompactId: string;
  compactBoundary?: string; compactSeq?: number;
  persistedSessionId: string | null; sessionCumulativeUsage?: SessionCumulativeUsage; runtimeId?: string;
  isFailedExit: boolean; accountFatal: (DelegateAccountFatalInfo & { reason: string }) | null;
  turnRetryMeta?: TurnRetryRecord; endedByCtxPost: boolean; contextTokens: number; contextWindowTokens?: number;
  usageTelemetry?: {
    inputTokens: number; outputTokens: number; thinkingTokens?: number; cacheReadTokens: number;
    cacheWriteTokens: number; totalTokens: number; contextTokens?: number; costCents?: number;
    inputTokensIncludesCache?: boolean; cacheHitRate: number;
  };
  timing: TurnTimingBreakdown; errorCode?: TurnErrorCode; promptTruncation?: PromptTruncationInfo;
  worldSnapshot?: PersistedWorldSnapshotMeta;
  billingMode?: UsageBillingMode;
  subscriptionEstimatedCents?: number;
}): Record<string, unknown> {
  const { usageTelemetry } = opts;
  const toNonNegSafeInt = (v: unknown): number =>
    typeof v === 'number' && Number.isFinite(v) && v > 0
      ? Math.min(Number.MAX_SAFE_INTEGER, Math.floor(v))
      : 0;
  const posOptCtx = toNonNegSafeInt(opts.contextTokens);
  const posUsageCtx = toNonNegSafeInt(usageTelemetry?.contextTokens);
  const effectiveContextWindowTokens = toNonNegSafeInt(opts.contextWindowTokens);
  const effectiveContextTokens =
    posOptCtx > 0
      ? posOptCtx
      : posUsageCtx > 0
        ? posUsageCtx
        : 0;
  const normalizedUsageTelemetry = usageTelemetry
    ? (() => {
        const { contextTokens: _prevCtx, ...rest } = usageTelemetry;
        return effectiveContextTokens > 0 ? { ...rest, contextTokens: effectiveContextTokens } : rest;
      })()
    : undefined;
  return {
    ...(opts.isDelegate
      ? { delegateProvider: opts.rawCli, engine: opts.engine }
      : { runtimeMode: opts.effectiveNativeRuntimeMode, engine: opts.engine }),
    ...(opts.driverId ? { driverId: opts.driverId } : {}),
    continuationKey: opts.targetContinuationKey,
    turnId: opts.turnId,
    exitCode: opts.exitCode,
    durationMs: opts.effectiveDurationMs,
    timing: opts.timing,
    ...(opts.turnIssueId ? { issueId: opts.turnIssueId } : {}),
    timedOut: opts.effectiveTimedOut,
    aborted: opts.effectiveInterrupted,
    ...(opts.errorCode ? { errorCode: opts.errorCode } : {}),
    ...(opts.promptTruncation ? { promptTruncation: opts.promptTruncation } : {}),
    ...(opts.persistedSteps.length > 0 ? { steps: opts.persistedSteps } : {}),
    ...(opts.compactedInTurn ? { compactedInTurn: true, compactBoundaryId: opts.postTurnCompactId } : {}),
    ...(opts.persistedSessionId
      ? {
          ...(!opts.isDelegate && opts.targetContinuationKey === 'agy'
            ? { agySessionId: opts.persistedSessionId }
            : {}),
          externalSessionId: opts.persistedSessionId,
          conversationId: opts.persistedSessionId,
          ...(!opts.compactedInTurn && opts.compactBoundary
            ? { sessionCompactBoundary: opts.compactBoundary }
            : {}),
          ...(!opts.compactedInTurn && typeof opts.compactSeq === 'number' && Number.isFinite(opts.compactSeq)
            ? { sessionCompactSeq: Math.max(0, Math.floor(opts.compactSeq)) }
            : {}),
          ...(!opts.compactedInTurn && opts.worldSnapshot
            ? { worldSnapshot: opts.worldSnapshot }
            : {}),
        }
      : {}),
    ...(opts.sessionCumulativeUsage ? { sessionCumulativeUsage: opts.sessionCumulativeUsage } : {}),
    ...(opts.runtimeId ? { runtimeId: opts.runtimeId } : {}),
    ...(opts.isFailedExit || opts.accountFatal ? { failed: true } : {}),
    ...(opts.turnRetryMeta ? { turnRetry: opts.turnRetryMeta } : {}),
    ...(opts.endedByCtxPost ? { endedByCtxPost: true } : {}),
    ...(opts.accountFatal ? { accountFatal: opts.accountFatal } : {}),
    ...(opts.billingMode ? { billingMode: opts.billingMode } : {}),
    ...(opts.billingMode === 'local_free' ? { localFree: true } : {}),
    ...(opts.subscriptionEstimatedCents !== undefined ? { subscriptionEstimatedCents: opts.subscriptionEstimatedCents } : {}),
    ...(effectiveContextTokens > 0 ? { contextTokens: effectiveContextTokens } : {}),
    ...(effectiveContextWindowTokens > 0 ? { contextWindowTokens: effectiveContextWindowTokens } : {}),
    ...(normalizedUsageTelemetry
      ? {
          usage: normalizedUsageTelemetry,
          inputTokens: normalizedUsageTelemetry.inputTokens,
          outputTokens: normalizedUsageTelemetry.outputTokens,
          ...(normalizedUsageTelemetry.thinkingTokens !== undefined
            ? { thinkingTokens: normalizedUsageTelemetry.thinkingTokens }
            : {}),
          cacheReadTokens: normalizedUsageTelemetry.cacheReadTokens,
          cacheWriteTokens: normalizedUsageTelemetry.cacheWriteTokens,
          cacheHitRate: normalizedUsageTelemetry.cacheHitRate,
        }
      : {}),
  };
}

export function buildHarnessTurnAssistantPayload(opts: {
  isDelegate: boolean; rawCli: string; engine: string; effectiveNativeRuntimeMode: ActorRuntimeMode;
  driverId?: string; targetContinuationKey: string; turnId: string; exitCode: number | null;
  effectiveDurationMs: number; turnIssueId: string | null; effectiveTimedOut: boolean; effectiveInterrupted: boolean;
  interruptReason?: string | null; watchdogTimedOutReason?: string | null; reason?: string;
  replyText: string; stderr: string; streamEventsCount: number; toolCallDuringHandshake: boolean;
  isQuotaOrRateLimit: boolean; isSlotAuthExpired?: boolean; promptRejectCode?: string; persistedSteps: readonly PersistedTurnStep[];
  toolCallsCount?: number; compactedInTurn: boolean; postTurnCompactId: string;
  compactBoundary?: string; compactSeq?: number;
  persistedSessionId: string | null; sessionCumulativeUsage?: SessionCumulativeUsage; runtimeId?: string;
  isFailedExit: boolean; accountFatal: (DelegateAccountFatalInfo & { reason: string }) | null;
  turnRetryMeta?: TurnRetryRecord; endedByCtxPost: boolean; usage?: DelegateUsage; rawUsage?: DelegateUsage;
  sawStepUsage: boolean; lastStepContextTokens: number; contextWindowTokens?: number; resumeSessionId: string | null;
  billingMode?: UsageBillingMode; subscriptionEstimatedCents?: number;
  priorCumulativeInputTokens?: number; deltaAlreadyApplied: boolean; timingTracker: TurnTimingTracker;
  promptTruncations: readonly PromptTruncationInfo[];
  worldSnapshot?: PersistedWorldSnapshotMeta;
}): { tokenCount: number; meta: Record<string, unknown> } {
  const { isDelegate, rawCli, usage, replyText } = opts;
  const toNonNegSafeInt = (v: unknown): number =>
    typeof v === 'number' && Number.isFinite(v) && v > 0
      ? Math.min(Number.MAX_SAFE_INTEGER, Math.floor(v))
      : 0;
  const safeInputTokens = toNonNegSafeInt(usage?.inputTokens);
  const safeOutputTokens = toNonNegSafeInt(usage?.outputTokens);
  const safeThinkingTokens =
    usage?.thinkingTokens !== undefined && typeof usage.thinkingTokens === 'number' && Number.isFinite(usage.thinkingTokens) && usage.thinkingTokens >= 0
      ? Math.min(Number.MAX_SAFE_INTEGER, Math.floor(usage.thinkingTokens))
      : undefined;
  const safeCacheReadTokens = toNonNegSafeInt(usage?.cacheReadTokens);
  const safeCacheWriteTokens = toNonNegSafeInt(usage?.cacheWriteTokens);
  const inputTokensIncludesCache = resolveInputTokensIncludesCache({
    usage,
    rawCli,
    driverId: opts.driverId,
  });
  const safeTotalTokens =
    usage?.totalTokens !== undefined && typeof usage.totalTokens === 'number' && Number.isFinite(usage.totalTokens) && usage.totalTokens >= 0
      ? Math.min(Number.MAX_SAFE_INTEGER, Math.floor(usage.totalTokens))
      : inputTokensIncludesCache === false
        ? safeInputTokens + safeCacheReadTokens + safeCacheWriteTokens + safeOutputTokens
        : safeInputTokens + safeOutputTokens;
  const safeCostCents =
    usage?.costCents !== undefined && typeof usage.costCents === 'number' && Number.isFinite(usage.costCents) && usage.costCents >= 0
      ? Math.min(Number.MAX_SAFE_INTEGER, Math.round(usage.costCents))
      : undefined;
  const tokenCount = isDelegate
    ? (usage
        ? (safeOutputTokens > 0 ? safeOutputTokens : safeInputTokens)
        : estimateTokens(replyText))
    : Math.max(1, estimateTokens(replyText));
  const usageTelemetryBase = usage
    ? {
        inputTokens: safeInputTokens,
        outputTokens: safeOutputTokens,
        ...(safeThinkingTokens !== undefined ? { thinkingTokens: safeThinkingTokens } : {}),
        cacheReadTokens: safeCacheReadTokens,
        cacheWriteTokens: safeCacheWriteTokens,
        totalTokens: safeTotalTokens,
        ...(safeCostCents !== undefined ? { costCents: safeCostCents } : {}),
        ...(inputTokensIncludesCache !== undefined ? { inputTokensIncludesCache } : {}),
      }
    : undefined;
  const explicitRawCtx =
    typeof opts.rawUsage?.contextTokens === 'number' &&
    Number.isFinite(opts.rawUsage.contextTokens) &&
    opts.rawUsage.contextTokens > 0
      ? Math.min(Number.MAX_SAFE_INTEGER, Math.floor(opts.rawUsage.contextTokens))
      : undefined;
  const allowRawCtxFallback =
    opts.sawStepUsage ||
    (!opts.deltaAlreadyApplied &&
      usage !== undefined &&
      (safeInputTokens > 0 || safeCacheReadTokens > 0 || safeCacheWriteTokens > 0));
  const sanitizedUsageCtx = toNonNegSafeInt(usage?.contextTokens);
  const effectiveUsageForCtx: DelegateUsage | undefined = usage
    ? sanitizedUsageCtx > 0
      ? { ...usage, inputTokens: safeInputTokens, outputTokens: safeOutputTokens, cacheReadTokens: safeCacheReadTokens, cacheWriteTokens: safeCacheWriteTokens, contextTokens: sanitizedUsageCtx }
      : allowRawCtxFallback && explicitRawCtx !== undefined
        ? { ...usage, inputTokens: safeInputTokens, outputTokens: safeOutputTokens, cacheReadTokens: safeCacheReadTokens, cacheWriteTokens: safeCacheWriteTokens, contextTokens: explicitRawCtx }
        : { ...usage, inputTokens: safeInputTokens, outputTokens: safeOutputTokens, cacheReadTokens: safeCacheReadTokens, cacheWriteTokens: safeCacheWriteTokens, contextTokens: undefined }
    : opts.rawUsage;
  const contextTokens = computeHarnessTurnContextTokens({
    sawStepUsage: opts.sawStepUsage,
    lastStepContextTokens: opts.lastStepContextTokens,
    usage: effectiveUsageForCtx,
    usageTelemetry: usageTelemetryBase,
    isDelegate,
    resumeSessionId: opts.resumeSessionId,
    priorCumulativeInputTokens: opts.priorCumulativeInputTokens,
    deltaAlreadyApplied: opts.deltaAlreadyApplied,
  });
  const usageTelemetry = usageTelemetryBase
    ? {
        ...usageTelemetryBase,
        ...(contextTokens > 0 ? { contextTokens } : {}),
        cacheHitRate: computeCacheHitRate({
          ...usageTelemetryBase,
          ...(contextTokens > 0 ? { contextTokens } : {}),
        }),
      }
    : undefined;
  const toolCallsTotal = opts.toolCallsCount ?? opts.persistedSteps.filter((s) => s.kind === 'tool').length;
  const timing = opts.timingTracker.finalize({
    durationMs: opts.effectiveDurationMs,
    toolCallCountFloor: toolCallsTotal,
  });
  const errorCode = classifyTurnErrorCode({
    mode: 'harness',
    rawCli,
    exitCode: opts.exitCode,
    timedOut: opts.effectiveTimedOut,
    aborted: opts.effectiveInterrupted,
    failed: opts.isFailedExit || Boolean(opts.accountFatal),
    accountFatal: opts.accountFatal,
    isQuotaOrRateLimit: opts.isQuotaOrRateLimit,
    isSlotAuthExpired: opts.isSlotAuthExpired,
    toolCallDuringHandshake: opts.toolCallDuringHandshake,
    promptRejectCode: opts.promptRejectCode,
    interruptReason: opts.interruptReason,
    watchdogReason: opts.watchdogTimedOutReason,
    reason: opts.reason,
    text: replyText,
    stderr: opts.stderr,
    httpStatus: opts.accountFatal?.httpStatus,
    streamEventsCount: opts.streamEventsCount,
  });
  const promptTruncation = mergePromptTruncations(opts.promptTruncations);
  const meta = buildHarnessAssistantMeta({
    isDelegate,
    rawCli,
    engine: opts.engine,
    effectiveNativeRuntimeMode: opts.effectiveNativeRuntimeMode,
    driverId: opts.driverId,
    targetContinuationKey: opts.targetContinuationKey,
    turnId: opts.turnId,
    exitCode: opts.exitCode,
    effectiveDurationMs: opts.effectiveDurationMs,
    turnIssueId: opts.turnIssueId,
    effectiveTimedOut: opts.effectiveTimedOut,
    effectiveInterrupted: opts.effectiveInterrupted,
    persistedSteps: opts.persistedSteps,
    compactedInTurn: opts.compactedInTurn,
    postTurnCompactId: opts.postTurnCompactId,
    compactBoundary: opts.compactBoundary,
    compactSeq: opts.compactSeq,
    persistedSessionId: opts.persistedSessionId,
    sessionCumulativeUsage: opts.sessionCumulativeUsage,
    runtimeId: opts.runtimeId,
    isFailedExit: opts.isFailedExit,
    accountFatal: opts.accountFatal,
    turnRetryMeta: opts.turnRetryMeta,
    endedByCtxPost: opts.endedByCtxPost,
    contextTokens,
    contextWindowTokens: opts.contextWindowTokens,
    usageTelemetry,
    timing,
    errorCode,
    promptTruncation,
    worldSnapshot: opts.worldSnapshot,
    billingMode: opts.billingMode ?? usage?.billingMode,
    subscriptionEstimatedCents: opts.subscriptionEstimatedCents ?? usage?.subscriptionEstimatedCents,
  });
  return { tokenCount, meta };
}

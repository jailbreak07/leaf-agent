import { estimateTokens, isOwnerInboxMessage } from '../../../platform/src/index.ts';
import type {
  BoundaryMessageInput,
  BoundarySpendAccountingItem,
  BoundaryTraceInput,
  BoundaryViewEntryInput,
} from '../../../kernel/src/index.ts';
import {
  composeAssistantOutboundSummary,
  MAX_PERSISTED_ASSISTANT_SUMMARY_BYTES,
  sanitizePersistedAssistantSummary,
} from '../harness-session-continuity.ts';
import { extractInboxPayloadText } from '../harness-turn-goal.ts';
import type { PersistedWorldSnapshotMeta } from '../harness-turn-settlement.ts';
import { compactHintMetadata, pendingCompactHintSteer } from '../pi-core/compact.ts';
import { writeTraceBlobAtomic } from '../tools/executor-bridge.ts';
import { isPassiveCcInboxMessage, unansweredOwnerThreads } from '../turn-retry-policy.ts';
import { buildUsageWatermarkMessages } from '../turn-settlement-core.ts';
import { buildHarnessTurnAssistantPayload } from '../turn-telemetry.ts';
import {
  findPriorSessionCumulativeUsage,
  reconcileUsageAndCost,
  resolveAccountingTarget,
  type SessionCumulativeUsage,
} from '../usage-accounting.ts';
import type { UnconfirmedSpendSessionWatermark } from '../unconfirmed-spend-ledger.ts';
import type { FinalizeHarnessTurnInput, TurnClassification } from './classification.ts';
import type { RetryDecision } from './disposition.ts';
import type { TurnDelivery } from './delivery.ts';

export type TurnRecords = ReturnType<typeof prepareTurnRecords>;

export function prepareTurnRecords(
  input: FinalizeHarnessTurnInput,
  outcome: TurnClassification,
  decision: RetryDecision,
  delivery: TurnDelivery,
) {
  const {
    params, isDelegate, isHandshake, env, rawCli, engine, effectiveNativeRuntimeMode, resolvedModel,
    targetContinuationKey, turnIssueId, compactBoundary, compactSeq, priorNative, pendingInboxPersist,
    pendingDrainSeqs, localRuntime, resumeSessionId, turnStartedAt, timingTracker, stepCollector,
    watchdogTimedOutReason, promptTruncations, spilledTraceIds,
  } = input;
  const { actor, peekedInbox, store, tracesDir, sessionId, turnId } = params;
  const {
    execOutcome, toolCallDuringHandshake, accountFatal, sentSinceTurnStart, endedByCtxPost,
    effectiveTimedOut, effectiveInterrupted, interruptReason, label, effectiveDurationMs, replyText,
    isFailoverAtCapacity, isQuotaOrRateLimit, apiRejection, controlledStopReason, isOutputTruncated,
    isSlotAuthExpired, postTurnCompactId, observedCompactChanged, selfCompactedInTurn, compactedInTurn,
  } = outcome;
  const {
    outboundInbox, isSlotAuthFailover, deterministicConfigRejection, reason, isFailedExit,
    turnSucceeded, isInboxInterruptPreempt, hadTurnProgress, confirmedIngested, disposition,
    drainedConfirmedIngestedPreempt, persistedSessionId,
  } = decision;
  const { loginHold, isLiveTerminal, willRetry, turnRetryMeta, billingHold } = disposition;
  const {
    harnessToolErrorCount, priorPreemptedSeqs, priorOwnerInputs, ownerProgress, zeroDeliveryDecision,
    workerCompactAutoContinueCount, workerCompactAutoContinueBlocked,
    workerCompactAutoContinueBlockReason,
  } = delivery;
  let nextViewPos = input.nextViewPos;
  let actorSyncSeq = input.actorSyncSeq;

  const runningWatermarks = new Map<string, SessionCumulativeUsage>();
  const lookupPriorWatermark = (sid: string | null | undefined): SessionCumulativeUsage | null => {
    if (!sid) return null;
    const inTurn = runningWatermarks.get(sid);
    if (inTurn) return inTurn;
    if (input.preTurnSessionCumulative && input.preTurnResumeSessionId && sid === input.preTurnResumeSessionId) {
      return input.preTurnSessionCumulative;
    }
    return findPriorSessionCumulativeUsage(store, actor.id, sid, {
      scanAcrossInTurnCompacts: observedCompactChanged,
      stopAtCompactId: compactBoundary,
    });
  };
  const billingCli = execOutcome.driverId === 'mock' ? 'mock' : rawCli;
  const { model: billingModel } = resolveAccountingTarget(billingCli, resolvedModel ?? actor.model ?? rawCli);
  const baseAccountingId =
    `acct:${sessionId}:${turnId}:e${params.leaseEpoch ?? 0}:${isDelegate ? 'delegate' : 'harness'}`;
  const discardedSpendItems: BoundarySpendAccountingItem[] = [];
  for (const da of execOutcome.discardedAttemptUsages ?? []) {
    const rec = reconcileUsageAndCost({
      rawUsage: da.usage,
      ownerSessionId: da.usageOwnerSessionId ?? null,
      rawCli: billingCli, model: billingModel, targetContinuationKey, env,
      turnSucceeded: true, sawStepUsage: false, lookupPriorWatermark, runningWatermarks,
    });
    if (rec.costCents > 0) {
      discardedSpendItems.push({
        accountingId: `${baseAccountingId}:a${da.attemptIndex}`,
        kind: 'discarded_stale',
        costCents: rec.costCents,
        inputTokens: rec.usage.inputTokens ?? 0,
        outputTokens: rec.usage.outputTokens ?? 0,
      });
    }
  }
  const rawUsage = execOutcome.usage;
  // Strictly separate usage-owning session identity from future-resume eligibility.
  const usageOwnerSessionId =
    execOutcome.usageOwnerSessionId !== undefined && execOutcome.usageOwnerSessionId !== null
      ? execOutcome.usageOwnerSessionId
      : execOutcome.resumeSessionMismatched
        ? null
        : (execOutcome.capturedSessionId ?? resumeSessionId);
  const watermarkSessionId = usageOwnerSessionId;
  const mainRec = rawUsage
    ? reconcileUsageAndCost({
        rawUsage, ownerSessionId: watermarkSessionId, rawCli: billingCli, driverId: execOutcome.driverId,
        model: billingModel, targetContinuationKey, env,
        turnSucceeded, sawStepUsage: execOutcome.sawStepUsage, lookupPriorWatermark, runningWatermarks,
      })
    : null;
  const usage = params.controlledPi && mainRec && execOutcome.sawStepUsage
    ? { ...mainRec.usage, contextTokens: execOutcome.lastStepContextTokens }
    : mainRec?.usage;
  const computedWatermark = mainRec?.computedWatermark;
  const costCents =
    params.controlledPi?.items.reduce((sum, item) => sum + item.costCents, 0) ?? mainRec?.costCents ?? 0;
  const sessionCumulativeUsage = watermarkSessionId && computedWatermark ? computedWatermark : undefined;
  // Reuse the upstream checkpoints verbatim so CLI estimates cannot bill them twice.
  const allSpendItems: BoundarySpendAccountingItem[] = params.controlledPi?.items ?? [
    ...discardedSpendItems,
    ...(costCents > 0
      ? [{
          accountingId: baseAccountingId,
          kind: 'main' as const,
          costCents,
          inputTokens: usage?.inputTokens ?? 0,
          outputTokens: usage?.outputTokens ?? 0,
        }]
      : []),
  ];
  const totalTurnCostCents = allSpendItems.reduce((sum, item) => sum + item.costCents, 0);

  const primaryWatermark: UnconfirmedSpendSessionWatermark | null =
    watermarkSessionId && computedWatermark ? { sessionId: watermarkSessionId, usage: computedWatermark } : null;
  const extraWatermarks: UnconfirmedSpendSessionWatermark[] = [];
  for (const [sid, wm] of runningWatermarks.entries()) {
    if (primaryWatermark && sid === primaryWatermark.sessionId) continue;
    extraWatermarks.push({ sessionId: sid, usage: wm });
  }
  const orderedWatermarks: UnconfirmedSpendSessionWatermark[] = [
    ...(primaryWatermark ? [primaryWatermark] : []),
    ...extraWatermarks,
  ];
  const allWatermarkMessages = buildUsageWatermarkMessages({
    sessionId,
    turnId,
    leaseEpoch: params.leaseEpoch,
    watermarks: orderedWatermarks,
  });

  const stepMessages: BoundaryMessageInput[] = [];
  let pendingSteer: { messageId: string; inputId: string; accepted: Promise<boolean> } | undefined;
  const stepViewEntries: BoundaryViewEntryInput[] = [];
  const traces: BoundaryTraceInput[] = [];

  const terminalWorkerLog =
    actor.kind === 'worker' && isLiveTerminal && (usage !== undefined || endedByCtxPost || hadTurnProgress);
  // CLI retries and cooling pools without a request stay quiet. Keep the raw
  // upstream attempts when the controlled Pi proxy exhausts its slots.
  const retainAttempt = !isQuotaOrRateLimit || Boolean(params.controlledPi && params.trace?.requests.length);
  if (
    terminalWorkerLog ||
    (!loginHold && !billingHold && retainAttempt && !isSlotAuthFailover && !isFailoverAtCapacity)
  ) {
    if (compactedInTurn) actorSyncSeq = store.actorLatestSyncSeq(actor.id);
    if (!willRetry && (!isInboxInterruptPreempt || drainedConfirmedIngestedPreempt)) {
      for (const u of pendingInboxPersist) {
        stepMessages.push({
          id: u.id, role: 'user', kind: 'user', summary: u.text, tokenCount: u.tokenCount,
          meta: {
            ...(u.discovery ? { discovery: u.discovery } : {}),
            ...(u.stopDiscoveryId ? { stopDiscoveryId: u.stopDiscoveryId } : {}),
            inboxSeq: u.seq, senderId: u.senderId, inboxKind: u.inboxKind,
            ...(u.refId ? { refId: u.refId } : {}),
            ...(u.originalText !== undefined && u.originalText !== u.text
              ? { inboxOriginalText: u.originalText }
              : {}),
            ...u.payloadMeta,
            inboxCreatedAt: u.createdAt, inboxDeliverAt: u.deliverAt,
            ...(drainedConfirmedIngestedPreempt ? { preemptedBeforeReply: true } : {}),
            ...(selfCompactedInTurn ? { compactedInTurn: true, compactBoundaryId: postTurnCompactId } : {}),
          },
        });
        if (!compactedInTurn) {
          stepViewEntries.push({
            entryId: u.id, entryKind: 'user', position: nextViewPos++, active: true, tokenCount: u.tokenCount,
          });
        }
      }
      // ctx inbox --take already drained these inputs into the CLI tool result.
      // Link them to the answer without injecting them into the next view again.
      if (actor.kind === 'worker' && params.leaseEpoch !== undefined) {
        const taken = store.inbox.takenDuringTurn(actor.id, turnId, params.leaseEpoch, turnStartedAt);
        for (const item of peekedInbox) taken.delete(item.seq);
        for (const item of store.inbox.getBySeqs(actor.id, [...taken.keys()], { includeDrained: true })) {
          if (!isOwnerInboxMessage(item) || isPassiveCcInboxMessage(item) || item.refId ||
              item.payload.issueId || item.payload.about) continue;
          const summary = extractInboxPayloadText(item.payload);
          stepMessages.push({
            id: `inbox:${actor.id}:${item.seq}`, role: 'user', kind: 'user', summary,
            tokenCount: estimateTokens(summary),
            meta: { inboxSeq: item.seq, senderId: item.senderId, inboxKind: item.kind, midTurnInjected: true },
          });
        }
      }
    }
    const baseAssistantId = `msg:${sessionId}:${isDelegate ? 'delegate1' : 'a1'}`;
    const existingAssistant = store.messages.get(baseAssistantId);
    const harnessScopeSuffix =
      existingAssistant && existingAssistant.turnId !== turnId ? `t${turnId}:e${params.leaseEpoch ?? 0}` : '';
    const outboundSummary = !isHandshake
      ? composeAssistantOutboundSummary({
          actorId: actor.id,
          primaryText: execOutcome.primaryText || (turnSucceeded ? '' : replyText),
          fallbackReplyText: replyText,
          syntheticFallbackText: `${label} completed`,
          outboundDeliveries: sentSinceTurnStart,
          maxBytes: MAX_PERSISTED_ASSISTANT_SUMMARY_BYTES,
        })
      : {
          summary: sanitizePersistedAssistantSummary(replyText, MAX_PERSISTED_ASSISTANT_SUMMARY_BYTES),
          includedOutbound: false,
          includedCount: 0,
          omittedCount: 0,
        };
    const traceSourceText =
      outboundSummary.includedOutbound &&
      Buffer.byteLength(replyText, 'utf8') <= MAX_PERSISTED_ASSISTANT_SUMMARY_BYTES
        ? outboundSummary.summary
        : replyText;
    let traceId: string | null = null;
    if (isDelegate ? traceSourceText.length > 0 : traceSourceText.length > 4096) {
      const blob = writeTraceBlobAtomic(tracesDir, traceSourceText);
      traceId = harnessScopeSuffix
        ? `${isDelegate ? 'delegate' : 'agycli'}-${sessionId}-${harnessScopeSuffix}-1`
        : `${isDelegate ? 'delegate' : 'agycli'}-${sessionId}-1`;
      traces.push({
        id: traceId, sha256: blob.sha256, bytes: blob.bytes, compressedBytes: blob.compressedBytes,
        codec: blob.codec, expiresAt: null, pinned: false,
      });
      spilledTraceIds.push(traceId);
    }
    const assistantId = harnessScopeSuffix
      ? `msg:${sessionId}:${harnessScopeSuffix}:${isDelegate ? 'delegate1' : 'a1'}`
      : baseAssistantId;
    const world = input.injectedWorldState;
    let worldSnapshotMeta: PersistedWorldSnapshotMeta | undefined;
    if (!isHandshake && !compactedInTurn && !observedCompactChanged && persistedSessionId && world) {
      const missingBaselineForSession = (!world.injected || (world.frame?.age ?? 0) > 0) &&
        world.expectedSessionId !== null && persistedSessionId !== world.expectedSessionId;
      // The pre-compaction digest is unusable. Keep the refresh pending until accepted.
      const uncertain = missingBaselineForSession || world.nativeCompaction?.pending ||
        (!turnSucceeded && world.injected &&
          (isInboxInterruptPreempt ? !confirmedIngested : execOutcome.streamEventsCount === 0));
      worldSnapshotMeta = {
        boundary: world.boundary, sessionId: persistedSessionId,
        ...(world.nativeCompaction ? { nativeCompaction: world.nativeCompaction } : {}),
        ...(uncertain
          ? {
              digest: null, uncertain: true,
              ...(!missingBaselineForSession && world.hadNonEmpty ? { hadNonEmpty: true } : {}),
            }
          : { digest: world.digest, frame: world.frame, ...(world.pins ? { pins: world.pins } : {}) }),
      };
    }
    const { tokenCount, meta: assistantMeta } = buildHarnessTurnAssistantPayload({
      isDelegate, rawCli, engine, effectiveNativeRuntimeMode, driverId: execOutcome.driverId,
      targetContinuationKey, turnId, exitCode: execOutcome.exitCode, effectiveDurationMs, turnIssueId,
      effectiveTimedOut, effectiveInterrupted, interruptReason, watchdogTimedOutReason, reason,
      replyText, stderr: execOutcome.stderr, streamEventsCount: execOutcome.streamEventsCount,
      toolCallDuringHandshake, isQuotaOrRateLimit, isSlotAuthExpired,
      promptRejectCode: execOutcome.promptRejectCode,
      persistedSteps: stepCollector.getSteps(), toolCallsCount: execOutcome.toolCallsCount,
      compactedInTurn, postTurnCompactId, compactBoundary, compactSeq, persistedSessionId, sessionCumulativeUsage,
      runtimeId: localRuntime?.id, isFailedExit, accountFatal,
      turnRetryMeta: apiRejection ? undefined : turnRetryMeta, endedByCtxPost,
      usage, rawUsage, sawStepUsage: execOutcome.sawStepUsage,
      lastStepContextTokens: execOutcome.lastStepContextTokens,
      ...(execOutcome.contextWindowTokens !== undefined
        ? { contextWindowTokens: execOutcome.contextWindowTokens }
        : {}),
      billingMode: mainRec?.billingMode, subscriptionEstimatedCents: mainRec?.subscriptionEstimatedCents,
      resumeSessionId, priorCumulativeInputTokens: priorNative?.lastCumulativeInputTokens,
      deltaAlreadyApplied: mainRec?.deltaApplied ?? false, timingTracker, promptTruncations,
      worldSnapshot: worldSnapshotMeta,
    });
    assistantMeta.workDir = actor.workDir || null;
    if (controlledStopReason) assistantMeta.stopReason = controlledStopReason;
    if (isOutputTruncated) assistantMeta.outputTruncated = true;
    if (input.timeoutSnapshot) assistantMeta.timeoutSnapshot = input.timeoutSnapshot;
    if (deterministicConfigRejection) {
      assistantMeta.nonRetryable = true;
      assistantMeta.configRejectionCode = deterministicConfigRejection.code;
    }
    if ((execOutcome.resumeSessionMismatched || isOutputTruncated) && !persistedSessionId) {
      assistantMeta.sessionInvalidated = true;
    }
    if (usageOwnerSessionId) {
      assistantMeta.usageOwnerSessionId = usageOwnerSessionId;
      if (!assistantMeta.sessionCumulativeUsage && computedWatermark) {
        assistantMeta.sessionCumulativeUsage = computedWatermark;
      }
    }
    if (willRetry && ownerProgress?.hasOwnerInput) assistantMeta.ownerReplyState = ownerProgress.state;
    if (delivery.plainTextReply) assistantMeta.rootPlainTextFallback = true;
    if (delivery.pendingReadReply) assistantMeta.pendingReadReply = delivery.pendingReadReply;
    if (delivery.readReplyTo) assistantMeta.readReplyTo = delivery.readReplyTo;
    if (zeroDeliveryDecision.triggered) {
      assistantMeta.zeroDeliveryGuard = true;
      if (zeroDeliveryDecision.reason) assistantMeta.zeroDeliveryReason = zeroDeliveryDecision.reason;
      if (harnessToolErrorCount > 0) assistantMeta.toolErrorCount = harnessToolErrorCount;
      if (zeroDeliveryDecision.failedWriteback) {
        assistantMeta.failedWriteback = zeroDeliveryDecision.failedWriteback;
      }
    }
    if (workerCompactAutoContinueCount !== undefined) {
      assistantMeta.workerCompactAutoContinue = true;
      assistantMeta.workerCompactAutoContinueCount = workerCompactAutoContinueCount;
    }
    if (workerCompactAutoContinueBlocked) {
      assistantMeta.workerCompactAutoContinueBlocked = true;
      if (workerCompactAutoContinueBlockReason) {
        assistantMeta.workerCompactAutoContinueBlockReason = workerCompactAutoContinueBlockReason;
      }
    }
    if (!compactedInTurn && !observedCompactChanged && (drainedConfirmedIngestedPreempt || !turnSucceeded)) {
      const drained = new Set(drainedConfirmedIngestedPreempt ? disposition.effectiveDrainInboxSeqs : []);
      // A manual take drains independently of the original claim.
      for (const seq of ownerProgress?.state.pending ?? []) {
        if (!pendingDrainSeqs.includes(seq)) drained.add(seq);
      }
      const inputs = [...priorOwnerInputs, ...peekedInbox.filter(m =>
        drained.has(m.seq) && !isPassiveCcInboxMessage(m) && isOwnerInboxMessage(m))];
      const missing = ownerProgress?.missing ?? unansweredOwnerThreads(inputs, sentSinceTurnStart);
      const ownerSeqs = new Set(inputs.map(m => m.seq));
      const pending = new Set([...missing.values()].flat().map(m => m.seq));
      const merged = [...new Set([...priorPreemptedSeqs, ...drained])].filter(
        seq => !ownerSeqs.has(seq) || pending.has(seq),
      );
      if (merged.length) {
        // Keep the bounded resume notice, retaining at least one seq per unanswered
        // conversation even if a burst of background messages would evict it.
        const keep = new Set(merged.slice(-32));
        for (const rows of missing.values()) {
          const last = rows.findLast(row => drained.has(row.seq) || priorPreemptedSeqs.includes(row.seq));
          if (last) keep.add(last.seq);
        }
        assistantMeta.preemptedUnaddressedSeqs = merged.filter(seq => keep.has(seq));
        if (merged.some(seq => pending.has(seq))) assistantMeta.preemptedHasOwnerInput = true;
      } else if (priorPreemptedSeqs.length) {
        // An interrupted retry can deliver the last reply without saving a session id.
        // Explicitly clear the carry-over so scanning older sessions cannot revive it.
        assistantMeta.preemptedUnaddressedSeqs = [];
      }
    }
    if (outboundSummary.includedOutbound) {
      assistantMeta.outboundSummaryIncluded = true;
    }
    const scopeKey = `${params.dbPath ?? store.dbPath ?? ''}::${actor.id}`;
    const steer = pendingCompactHintSteer(scopeKey, compactBoundary);
    if (steer) pendingSteer = { messageId: assistantId, ...steer };
    stepMessages.push({
      id: assistantId, role: 'assistant', kind: isDelegate ? 'delegate' : 'assistant',
      summary: outboundSummary.summary, traceId, tokenCount, costCents,
      meta: {
        ...assistantMeta, model: billingModel,
        ...compactHintMetadata(scopeKey, compactBoundary),
      },
    });
    if (!compactedInTurn && !willRetry && !isInboxInterruptPreempt && !isOutputTruncated) {
      stepViewEntries.push({
        entryId: assistantId, entryKind: 'assistant', position: nextViewPos++, active: true, tokenCount, traceId,
      });
    }
    // Persist extra running watermarks (primary watermark already lives on assistantMeta).
    stepMessages.push(...(primaryWatermark ? allWatermarkMessages.slice(1) : allWatermarkMessages));
  } else if (totalTurnCostCents > 0) {
    // Preserve cumulative billing watermarks on 429 / slot-auth whenever billable spend is recorded.
    stepMessages.push(...allWatermarkMessages);
  }

  let traceAttachment: Promise<void> | undefined;
  if (params.trace?.requests.length && retainAttempt) {
    for (const outbound of outboundInbox) params.trace.observeOutbound(outbound);
    // `ctx issue say` and related CLI commands persist directly through the
    // kernel inbox RPC. Those rows do not pass through `outboundInbox`, so
    // observe them before packing the manifest as well. This keeps issue
    // bindings complete for deep links to a worker's report.
    try {
      const rows = store.db.prepare(`SELECT ref_id, payload FROM inbox
        WHERE sender_id = ? AND json_valid(payload)
          AND COALESCE(json_extract(payload,'$.turnId'),json_extract(payload,'$.turn_id')) = ?`).all(
        actor.id, turnId,
      ) as Array<{ ref_id?: unknown; payload?: unknown }>;
      for (const row of rows) {
        if (typeof row.payload !== 'string') continue;
        try {
          const payload = JSON.parse(row.payload) as Record<string, unknown>;
          params.trace.observeOutbound({
            ...(typeof row.ref_id === 'string' ? { refId: row.ref_id } : {}),
            payload,
          });
        } catch {
          // A malformed inbox payload is ignored here and remains visible to
          // the normal inbox diagnostics.
        }
      }
    } catch {
      // Older schemas may lack the JSON helpers. The regular outbound list is
      // still attached in that case.
    }
    let assistant = stepMessages.find(m => m.role === 'assistant' && m.kind !== 'usage_watermark');
    if (!assistant) {
      assistant = { id: `msg:${params.turnId}:trace`, role: 'assistant', kind: 'error', meta: { failed: true } };
      stepMessages.push(assistant);
    }
    traceAttachment = params.trace.attach(assistant);
  }

  return {
    baseAccountingId, usage, allSpendItems, totalTurnCostCents, primaryWatermark, orderedWatermarks,
    allWatermarkMessages, stepMessages, pendingSteer, stepViewEntries, traces, traceAttachment, actorSyncSeq,
  };
}

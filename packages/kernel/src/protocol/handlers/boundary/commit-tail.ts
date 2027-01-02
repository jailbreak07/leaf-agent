import crypto from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { chatStopScope, redactSecrets, redactSecretValue } from '../../../../../platform/src/index.ts';
import type { ActiveTurn } from '../../../scheduler/turn-scheduler.ts';
import { writeTraceBlobAtomic, type WrittenTraceBlob } from '../../../store/cas.ts';
import type { GroupCommitTx } from '../../../store/group-commit.ts';
import {
  extractInboxPayloadText,
  isCanonicalActorStatus,
  isTerminalActorStatus,
  normalizeReadUrgency,
  RUNNER_FAILURE_STATUS_LINE_RE,
  DEFAULT_UNREFERENCED_TRACE_INDEX_RETENTION_MS,
} from '../../../store/schema.ts';
import { indexMessageMetaInTx, type PreExtractedDeliverableBody } from '../../../store/search-index-writer.ts';
import {
  apiSpendIdentity,
  batchLoadSyncOwnerReportSeqsByTurnIds,
  type ContextBlob,
  isOwnerInboxMessage,
  ownerInboxSqlPredicate,
  isReservedOwnerInboxKind,
  isTrustedOwnerSenderId,
} from '../../../../../store/src/index.ts';
import type { BoundaryMessageInput, BoundaryQuarantineInput, BoundaryRequest } from '../../types.ts';
import { FAULT_DOMAINS, type FaultDomain } from '../../../scheduler/engine-health.ts';
import { execActorQuarantine } from '../actors-state.ts';
import {
  assertMessageOwnership,
  assertTraceOwnership,
  deactivateActorViewEntriesAndUnpin,
  makeCodedError,
  makeInvalidParams,
  sanitizePersistedAttachments,
  unpinTraceIfUnreferenced,
  type KernelHandlerContext,
} from '../handler-context.ts';
import { recordApiSpend } from '../api-spend.ts';
import { execInboxPost } from '../context.ts';
import { extractStepFrictionRecord } from '../step-friction.ts';
import { execIssueMutation } from '../issues.ts';
import {
  makePermissionDeniedError,
  requirePlatformCaller,
  type KernelCallerIdentity,
} from '../subtree-authz.ts';
import {
  assertRunningTurnAttemptInTx,
  isValidExecutionIdentity,
  recordTurnAttemptBoundaryProgressInTx,
} from '../../../scheduler/turn-attempts.ts';

import {
  assertSpendReconciliationEpoch, computeCanonicalSpendPayloadHash, getBoundaryCaller,
  indexContextBlobs, validateBoundaryQuarantine, validateBoundaryTrace, isPlainBoundaryObj,
  toStrictNonNegInt, toOptionalStrictNonNegInt, toPositiveSafeInt, hasReservedBgTaskKind,
  assertBoundaryCommitAuthorized,
} from './shared.ts';
import { externalizeMessageSteps, normalizeMessageMeta, extractMessageInboxSeq, isFailureBoundaryMessage, isPureUsageWatermarkMessage, shouldClearRunnerFailureStatusLine, type PreExternalizedMessageSteps } from './telemetry.ts';
import { filterDeletedInboxBoundaryEntries } from './inbox-filter.ts';
import { prepareBoundaryCommit, type BoundaryCommitResult } from './commit-prelude.ts';

export interface BoundaryCommitTailInput {
  ctx: KernelHandlerContext; boundary: BoundaryRequest; tx: GroupCommitTx;
  effectiveCaller?: KernelCallerIdentity;
  preExtractedDeliverables?: ReadonlyMap<string, PreExtractedDeliverableBody | null>;
  preCheckedLocalPaths?: ReadonlyMap<string, boolean>;
  now: number; lastSeq: number; costCents: number;
  isSpendReconciliationOnly: boolean; effectiveActorStatus?: string;
  activeTurn?: ActiveTurn; verifiedTurnId?: string; verifiedLeaseEpoch?: number;
  validatedQuarantine?: ReturnType<typeof validateBoundaryQuarantine>;
  effectiveMessages: BoundaryMessageInput[];
  effectiveViewEntries: NonNullable<BoundaryRequest['viewEntries']>; drained: number;
  drainedSeqs: number[];
}
export function finishBoundaryCommit(input: BoundaryCommitTailInput): BoundaryCommitResult {
  const { ctx, boundary, tx, effectiveCaller, preExtractedDeliverables, preCheckedLocalPaths, now,
    costCents, isSpendReconciliationOnly, effectiveActorStatus, activeTurn, verifiedTurnId, verifiedLeaseEpoch,
    validatedQuarantine, effectiveMessages, effectiveViewEntries, drained, drainedSeqs } = input;
  let { lastSeq } = input;
  // 6. Post outbound inbox messages (guard terminal target & malformed urgency so turn settlement never rolls back)
  if (boundary.outboundInbox && boundary.outboundInbox.length > 0) {
    for (const msg of boundary.outboundInbox) {
      let safeUrgency = msg.readUrgency;
      if (safeUrgency !== undefined) {
        try {
          safeUrgency = normalizeReadUrgency(safeUrgency);
        } catch {
          ctx.logStream.write(
            `${JSON.stringify({
              event: 'kernel.boundary.outbound_urgency_coerced',
              ts: now,
              actorId: boundary.actorId,
              targetActorId: msg.targetActorId,
              rawReadUrgency: msg.readUrgency,
              coercedReadUrgency: 'normal',
            })}\n`,
          );
          safeUrgency = 'normal';
        }
      }
      const sanitizedMsg = safeUrgency !== msg.readUrgency ? { ...msg, readUrgency: safeUrgency } : msg;
      const outboundActorLabel = effectiveCaller?.actorId?.trim() || boundary.actorId.trim() || 'boundary';
      try {
        const senderId = typeof sanitizedMsg.senderId === 'string' ? sanitizedMsg.senderId.trim() : '';
        if (isReservedOwnerInboxKind(sanitizedMsg.kind) || isTrustedOwnerSenderId(senderId)) {
          throw makePermissionDeniedError(
            `PERMISSION_DENIED: actor "${outboundActorLabel}" cannot post owner inbox message (sender="${senderId}", kind="${String(sanitizedMsg.kind ?? '')}") via boundary.commit`,
          );
        }
        if (hasReservedBgTaskKind(sanitizedMsg)) {
          throw makePermissionDeniedError(
            `PERMISSION_DENIED: actor "${outboundActorLabel}" cannot post reserved bg_task.* outboundInbox via boundary.commit`,
          );
        }
        // API post is committed with the tool result. Keep explicit lease fields
        // intact so the inbox guard still rejects partial or mismatched identities.
        const outbound = verifiedTurnId && senderId === boundary.actorId && msg.targetActorId !== senderId
          && (msg.kind === 'message' || msg.kind === 'issue_say' || msg.kind === 'report')
          && msg.turnId === undefined && msg.leaseEpoch === undefined
          ? { ...sanitizedMsg, turnId: verifiedTurnId, leaseEpoch: verifiedLeaseEpoch }
          : sanitizedMsg;
        const res = execInboxPost(
          ctx,
          outbound,
          now,
          tx,
          'inbox',
          effectiveCaller,
          preExtractedDeliverables,
          undefined,
          preCheckedLocalPaths,
        );
        lastSeq = res.syncSeq;
      } catch (err) {
        const code = (err as Error & { code?: string })?.code;
        if (code === 'FAILED_PRECONDITION') {
          ctx.logStream.write(
            `${JSON.stringify({
              event: 'kernel.boundary.outbound_skipped_terminal',
              ts: now,
              actorId: boundary.actorId,
              targetActorId: msg.targetActorId,
              kind: msg.kind,
              message: err instanceof Error ? err.message : String(err),
            })}\n`,
          );
          continue;
        }
        if (code === 'PERMISSION_DENIED' && !effectiveCaller) {
          ctx.logStream.write(
            `${JSON.stringify({
              event: 'kernel.boundary.outbound_skipped_unauthorized',
              ts: now,
              actorId: boundary.actorId,
              targetActorId: msg.targetActorId,
              senderId: msg.senderId,
              kind: msg.kind,
              message: err instanceof Error ? err.message : String(err),
            })}\n`,
          );
          continue;
        }
        throw err;
      }
    }
  }

  // 7. Apply issue mutations
  if (boundary.issueMutations && boundary.issueMutations.length > 0) {
    for (const mut of boundary.issueMutations) {
      const effectiveMut =
        mut.action === 'create' && mut.createdBy === undefined
          ? { ...mut, createdBy: boundary.actorId }
          : mut;
      lastSeq = execIssueMutation(
        ctx,
        effectiveMut,
        now,
        tx,
        preExtractedDeliverables,
        effectiveCaller,
        preCheckedLocalPaths,
      );
    }
  }

  // 7b. Register persistent waits atomically in the same SQLite transaction
  if (boundary.waits && boundary.waits.length > 0) {
    for (const wait of boundary.waits) {
      const res = ctx.timers.execRegisterWait(wait, now, tx, effectiveCaller);
      lastSeq = res.seq;
    }
  }

  // 7c. Atomically advance/settle durable TurnAttempt ledger inside the same SQLite transaction.
  // Settlement is strictly driven by explicit `boundary.turnAttemptSettlement` and structured outcome flags
  // (NEVER inferred from write-only audit `meta.turnRetry`).
  if (verifiedTurnId !== undefined && verifiedLeaseEpoch !== undefined) {
    const settlementStatus = boundary.turnAttemptSettlement?.status;
    const hasFailureOutcome =
      settlementStatus === 'failed' ||
      settlementStatus === 'interrupted' ||
      settlementStatus === 'exhausted' ||
      Boolean(boundary.messages?.some(isFailureBoundaryMessage));
    const assistantStepMsgs =
      boundary.messages?.filter((m) => m.role === 'assistant' && !isFailureBoundaryMessage(m)).length ?? 0;
    const toolStepMsgs =
      boundary.messages?.filter((m) => m.role === 'tool' || m.kind === 'tool').length ?? 0;
    recordTurnAttemptBoundaryProgressInTx(ctx.db.raw, {
      actorId: boundary.actorId,
      turnId: verifiedTurnId,
      leaseEpoch: verifiedLeaseEpoch,
      now,
      settlement: boundary.turnAttemptSettlement,
      drainedSeqs,
      stepsIncrement: assistantStepMsgs,
      hadProgress: assistantStepMsgs > 0 || toolStepMsgs > 0,
      finalActorStatus: effectiveActorStatus,
      hasFailureOutcome,
    });
    if (settlementStatus) {
      tx.onCommit(() => ctx.timers.recheckAfterRelease(boundary.actorId));
    }
    // Refresh already-delivered owner messages in live clients after a terminal failure.
    if (drainedSeqs.length && (settlementStatus === 'failed' || settlementStatus === 'exhausted')) {
      const failed = ctx.db.raw.prepare(
        `SELECT seq FROM inbox WHERE seq IN (SELECT value FROM json_each(?)) AND ${ownerInboxSqlPredicate()}`,
      ).all(JSON.stringify(drainedSeqs));
      for (const { seq } of failed) {
        ctx.db.appendSyncAction('inbox', String(seq), 'upsert', { seq, receiptOnly: true }, now);
      }
    }
    const cbOutcome: 'completed' | 'interrupted' | 'failed' | null =
      settlementStatus === 'completed'
        ? 'completed'
        : settlementStatus === 'interrupted'
          ? 'interrupted'
          : settlementStatus === 'failed' || settlementStatus === 'exhausted'
            ? 'failed'
            : !hasFailureOutcome && assistantStepMsgs > 0 && effectiveActorStatus === 'idle'
              ? 'completed'
              : null;
    const outcome = settlementStatus ?? cbOutcome;
    if (activeTurn && outcome) {
      tx.onCommit(() => ctx.turnPhases?.finish(activeTurn, now, outcome, boundary.turnAttemptSettlement?.failureReason, boundary));
    }
    if (cbOutcome && !validatedQuarantine?.countTowardsGlobalCb) {
      const settlementReason = boundary.turnAttemptSettlement?.failureReason;
      const settledTurnId = verifiedTurnId;
      const settledLeaseEpoch = verifiedLeaseEpoch;
      const settledProvider = activeTurn?.providerKey;
      tx.onCommit(() => {
        ctx.scheduler.recordProviderTurnOutcome(boundary.actorId, cbOutcome, now, {
          turnId: settledTurnId,
          leaseEpoch: settledLeaseEpoch,
          ...(settlementReason ? { reason: settlementReason } : {}),
          ...(settledProvider ? { provider: settledProvider } : {}),
        });
      });
    }
  }

  // 7d. Atomically register retry quarantine / cooldown inside the same boundary.commit transaction
  // so no other runner can observe `idle` + released lease before quarantine takes effect (R61-1 TOCTOU).
  let quarantineRes: ReturnType<typeof execActorQuarantine> | undefined;
  if (
    validatedQuarantine &&
    (validatedQuarantine.fatal ||
      validatedQuarantine.effectiveBackoffMs === undefined ||
      validatedQuarantine.effectiveBackoffMs > 0)
  ) {
    quarantineRes = execActorQuarantine(
      ctx,
      boundary.actorId,
      validatedQuarantine.reason,
      validatedQuarantine.fatal,
      validatedQuarantine.effectiveBackoffMs,
      now,
      validatedQuarantine.countTowardsGlobalCb,
      validatedQuarantine.faultDomain,
      effectiveCaller,
      tx,
      validatedQuarantine.provider,
    );
    if (quarantineRes.seq > 0) lastSeq = quarantineRes.seq;
  }

  // 8. Append boundary turn sync_action and return authoritative post-commit active watermark
  const spentRow = ctx.stmts.stmtSelectActorSpent.get(boundary.actorId) as
    | { spent_cents: number }
    | undefined;
  const spentCents = spentRow ? Number(spentRow.spent_cents) : 0;
  const wmRow = ctx.stmts.stmtMaxActiveViewPosition.get(boundary.actorId) as { max_pos: number };
  const activeWatermarkPos = Number(wmRow?.max_pos ?? 0);

  lastSeq = ctx.db.appendSyncAction(
    'actor',
    boundary.actorId,
    'event',
    {
      turnId: boundary.turnId ?? null,
      status: boundary.actorStatus ?? null,
      costCents,
      spentCents,
      messages: effectiveMessages.length,
      viewEntries: effectiveViewEntries.length,
      drained,
    },
    now,
  );

  const result = {
    seq: lastSeq,
    committedAt: now,
    spentCents,
    drained,
    activeWatermarkPos,
    ...(quarantineRes
      ? {
          quarantinedUntil: quarantineRes.quarantinedUntil,
          providerCircuitOpen: quarantineRes.providerCircuitOpen,
        }
      : {}),
  };

  if (boundary.idempotencyKey) {
    const spendPayloadHash = computeCanonicalSpendPayloadHash(boundary);
    ctx.stmts.stmtInsertBatchIdem.run(
      boundary.idempotencyKey,
      boundary.actorId,
      JSON.stringify({
        ...result,
        _idemMeta: {
          op: 'boundary.commit',
          turnId: verifiedTurnId ?? boundary.turnId ?? null,
          leaseEpoch: verifiedLeaseEpoch ?? boundary.leaseEpoch ?? null,
          ...(isSpendReconciliationOnly ? { spendReconciliationOnly: true } : {}),
          ...(spendPayloadHash ? { spendPayloadHash } : {}),
        },
      }),
      now,
    );
  }

  return result;
}

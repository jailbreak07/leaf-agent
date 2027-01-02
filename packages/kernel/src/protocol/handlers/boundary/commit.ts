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
import { filterDeletedInboxBoundaryEntries, guardReadReplyInTx } from './inbox-filter.ts';
import { prepareBoundaryCommit, type BoundaryCommitResult } from './commit-prelude.ts';
import { finishBoundaryCommit } from './commit-tail.ts';
export function execBoundaryCommit(
  ctx: KernelHandlerContext,
  boundaryInput: BoundaryRequest,
  tx: GroupCommitTx,
  caller?: KernelCallerIdentity,
  preExternalizedSteps?: ReadonlyMap<string, PreExternalizedMessageSteps>,
  preExtractedDeliverables?: ReadonlyMap<string, PreExtractedDeliverableBody | null>,
  preCheckedLocalPaths?: ReadonlyMap<string, boolean>,
): {
  seq: number;
  committedAt: number;
  spentCents: number;
  drained: number;
  activeWatermarkPos?: number;
  quarantinedUntil?: number | null;
  providerCircuitOpen?: boolean;
  idempotent?: boolean;
} {
  const prepared = prepareBoundaryCommit(ctx, boundaryInput, tx, caller);
  if (!('boundary' in prepared)) return prepared;
  const { boundary, effectiveCaller, targetActorRow, effectiveActorStatus, isSpendReconciliationOnly,
    spendReconciliationTombstone, activeTurn, verifiedTurnId, verifiedLeaseEpoch, now,
    validatedQuarantine, validatedTraces, costCents, apiMessageCost } = prepared;
  let lastSeq = 0;
  guardReadReplyInTx(ctx.db.raw, boundary, now, targetActorRow?.kind === 'worker');

  // 1. Atomic spend debit + optional actor status update + post-commit reservation release
  if (spendReconciliationTombstone && costCents > 0) {
    // Normal worker teardown deletes the actor after the trigger snapshots its
    // spend in actor_spend_tombstones.  Reconciliation is still authoritative
    // for the provider charge, so settle the same cents into that tombstone
    // instead of quarantining an otherwise valid late ledger record.
    ctx.db.raw
      .prepare(
        `UPDATE actor_spend_tombstones
         SET spent_cents = spent_cents + ?
         WHERE actor_id = ?`,
      )
      .run(costCents, boundary.actorId);
  } else if (costCents > 0 && effectiveActorStatus !== undefined) {
    ctx.stmts.stmtUpdateActorSpendAndStatus.run(
      costCents,
      effectiveActorStatus,
      now,
      boundary.actorId,
    );
  } else if (costCents > 0) {
    ctx.stmts.stmtUpdateActorSpend.run(costCents, now, boundary.actorId);
  } else if (effectiveActorStatus !== undefined) {
    ctx.stmts.stmtUpdateActorStatus.run(effectiveActorStatus, now, boundary.actorId);
  }

  if (costCents > 0 || boundary.reservationId) {
    tx.onCommit(() => {
      ctx.ledger.applyCommittedSpend(boundary.actorId, costCents, boundary.reservationId);
    });
  }
  if (effectiveActorStatus !== undefined && isTerminalActorStatus(effectiveActorStatus)) {
    ctx.db.raw
      .prepare(`UPDATE actors SET hold_reason = NULL WHERE id = ? AND hold_reason IS NOT NULL`)
      .run(boundary.actorId);
  }

  // 1b. Clear stale runner failure tag from actors.status_line on normal turn completion,
  // strictly preserving any user/coordinator custom status_line text.
  if (shouldClearRunnerFailureStatusLine(boundary, effectiveActorStatus)) {
    const statusLineRow = ctx.stmts.stmtSelectActorStatusLine.get(boundary.actorId) as
      | { status_line: string | null }
      | undefined;
    if (statusLineRow?.status_line && RUNNER_FAILURE_STATUS_LINE_RE.test(statusLineRow.status_line)) {
      ctx.stmts.stmtClearActorStatusLine.run(now, boundary.actorId);
    }
  }

  // Filter out inbox mirrors / mid-turn injected snippets whose inbox row was deleted mid-turn (R71 #1)
  const {
    messages: effectiveMessages,
    viewEntries: effectiveViewEntries,
    suppressedTraceIds,
  } = filterDeletedInboxBoundaryEntries(ctx.db.raw, boundary);

  // 2. Register trace metadata
  if (validatedTraces && validatedTraces.length > 0) {
    for (const tr of validatedTraces) {
      if (suppressedTraceIds.has(tr.id)) continue;
      ctx.stmts.stmtUpsertTrace.run(
        tr.id,
        tr.sha256,
        toStrictNonNegInt(tr.bytes),
        toStrictNonNegInt(tr.compressedBytes),
        tr.codec,
        now,
        toOptionalStrictNonNegInt(tr.expiresAt),
        tr.pinned ? 1 : 0,
      );
    }
  }

  // 3. Insert messages metadata
  const insertedUserMsgIdsBySeq = new Map<number, string[]>();
  if (effectiveMessages.length > 0) {
    for (const msg of effectiveMessages) {
      // The reply mirrors the whole step for transcript readers. Spend reports
      // count the individual calls instead, including any earlier checkpoints.
      const replyCost = msg.kind === 'assistant' ? apiMessageCost : undefined;
      let meta = msg.meta;
      if (replyCost !== undefined || meta?.apiSpend !== undefined) {
        meta = { ...meta, apiSpend: replyCost !== undefined || undefined };
      }
      const userInboxSeq = extractMessageInboxSeq(boundary.actorId, msg);
      if (userInboxSeq !== null) {
        const list = insertedUserMsgIdsBySeq.get(userInboxSeq);
        if (list) list.push(msg.id);
        else insertedUserMsgIdsBySeq.set(userInboxSeq, [msg.id]);
        const inboxRow = ctx.stmts.stmtSelectInboxTimestampsForTarget.get(userInboxSeq, boundary.actorId) as
          | { created_at: number; drained_at: number | null }
          | undefined;
        if (inboxRow) {
          const inboxCreatedAt = toPositiveSafeInt(Number(inboxRow.created_at));
          const inboxDrainedAt = inboxRow.drained_at != null ? toPositiveSafeInt(Number(inboxRow.drained_at)) : undefined;
          const needInboxCreatedAt =
            inboxCreatedAt !== undefined && toPositiveSafeInt(meta?.inboxCreatedAt) === undefined;
          const needConsumedAt =
            inboxDrainedAt !== undefined && toPositiveSafeInt(meta?.consumedAt) === undefined;
          if (needInboxCreatedAt || needConsumedAt) {
            meta = {
              ...(meta ?? {}),
              ...(needInboxCreatedAt ? { inboxCreatedAt } : {}),
              ...(needConsumedAt ? { consumedAt: inboxDrainedAt } : {}),
            };
          }
        }
      }
      const normalized = normalizeMessageMeta(msg.role, meta);
      const externalizedMeta = normalized
        ? externalizeMessageSteps(ctx, msg.id, normalized, now, preExternalizedSteps)
        : undefined;
      const persistedMeta = externalizedMeta ? redactSecretValue(externalizedMeta) : undefined;
      const persistedMetaStr = persistedMeta ? JSON.stringify(persistedMeta) : '{}';
      // Externalized turn steps already have a durable trace_index row under
      // this message's stable steps key. Link the assistant metadata row to it
      // even when the runner did not spill the textual response itself, so
      // every finalized traced assistant turn can be correlated by SQL.
      const effectiveTraceId = msg.traceId ?? (
        msg.role === 'assistant' && externalizedMeta && typeof externalizedMeta.stepsCasSha256 === 'string'
          ? `steps:${msg.id}`
          : null
      );
      const redactedSummary = redactSecrets(msg.summary ?? '');
      const existed = Boolean(ctx.stmts.stmtSelectMessageOwner.get(msg.id));
      ctx.stmts.stmtInsertMessage.run(
        msg.id,
        boundary.actorId,
        boundary.turnId ?? null,
        msg.role,
        msg.kind,
        redactedSummary,
        effectiveTraceId,
        toStrictNonNegInt(msg.tokenCount),
        replyCost ?? toStrictNonNegInt(msg.costCents),
        now,
        persistedMetaStr,
      );
      indexContextBlobs(ctx, msg, now);
      indexMessageMetaInTx(ctx.db.raw, {
        id: msg.id,
        role: msg.role,
        kind: msg.kind,
        actorId: boundary.actorId,
        summary: redactedSummary,
        meta: persistedMetaStr,
        isNew: !existed,
      });
    }
  }

  // A native CLI can post an Owner report before this boundary commits its
  // `messages_meta` rows. Re-emit the report's inbox entity now that the turn
  // trace is durable so already-open sync/SSE clients hydrate `meta.steps`.
  if (verifiedTurnId && targetActorRow?.kind?.trim().toLowerCase() === 'root' && effectiveMessages.some((msg) =>
    msg.role === 'assistant' && (msg.kind === 'assistant' || msg.kind === 'delegate'),
  )) {
    const sinceCreatedAt = Math.max(0, Math.min(activeTurn?.startedAt ?? now, now) - 6 * 3_600_000);
    for (const seq of batchLoadSyncOwnerReportSeqsByTurnIds(ctx.db.raw, [verifiedTurnId], {
      senderId: boundary.actorId,
      sinceCreatedAt,
    })) {
      ctx.db.appendSyncAction('inbox', String(seq), 'upsert', { seq, turnId: verifiedTurnId }, now);
    }
  }

  // 4a. Deactivate superseded view entries (e.g. compaction)
  const deactivatedTraceIds = new Set<string>();
  if (boundary.deactivateViewEntryIds && boundary.deactivateViewEntryIds.length > 0) {
    for (const entryId of boundary.deactivateViewEntryIds) {
      const traceRows = ctx.stmts.stmtSelectActiveTraceIdByEntry.all(
        boundary.actorId,
        entryId,
      ) as Array<{ trace_id: string }>;
      for (const row of traceRows) {
        deactivatedTraceIds.add(row.trace_id);
      }
      ctx.stmts.stmtDeactivateViewEntry.run(now, boundary.actorId, entryId);
    }
  }

  // 4b. Insert view entries with server-authoritative monotonic positions and pin active traces
  if (effectiveViewEntries.length > 0) {
    const maxRow = ctx.stmts.stmtMaxViewPositionNullable.get(boundary.actorId) as {
      max_pos: number | null;
    };
    let lastPos: number | null = maxRow.max_pos !== null ? Number(maxRow.max_pos) : null;
    for (const ve of effectiveViewEntries) {
      const isActive = ve.active === false ? 0 : 1;
      const clientPosValid =
        typeof ve.position === 'number' &&
        Number.isInteger(ve.position) &&
        (lastPos === null ? ve.position >= 0 : ve.position > lastPos);
      const assignedPos = clientPosValid ? ve.position! : (lastPos ?? 0) + 1;
      lastPos = assignedPos;
      ctx.stmts.stmtInsertViewEntry.run(
        boundary.actorId,
        ve.entryId,
        ve.entryKind,
        assignedPos,
        isActive,
        toStrictNonNegInt(ve.tokenCount),
        ve.traceId ?? null,
        now,
        now,
      );
      if (isActive === 1 && ve.traceId) {
        ctx.stmts.stmtPinTrace.run(ve.traceId);
      }
    }
  }

  // 4c. Unpin any traces deactivated in 4a that are no longer referenced by any active view_entry
  for (const traceId of deactivatedTraceIds) {
    unpinTraceIfUnreferenced(ctx.stmts, traceId, ctx.traceRetentionMs);
  }

  // 4d. Terminal actor cleanup: deactivate active view_entries and unpin unreferenced traces
  if (isTerminalActorStatus(effectiveActorStatus)) {
    deactivateActorViewEntriesAndUnpin(ctx, boundary.actorId, now);
  }

  // 5. Drain consumed inbox items (strictly scoped to boundary.actorId, at-most-once via drained_at IS NULL)
  let drained = 0;
  const drainedSeqs: number[] = [];
  if (boundary.drainInboxSeqs && boundary.drainInboxSeqs.length > 0) {
    // Only the immutable acquire batch was read at turn start. Late arrivals
    // and non-chat deliveries keep their drain time (including mid-turn takes).
    const claimedChat = new Map<number, number>();
    if (verifiedTurnId && activeTurn) {
      for (const route of activeTurn.claimedRoutes ?? []) {
        if (route.main_chat) claimedChat.set(route.seq, Math.max(route.created_at, activeTurn.startedAt));
      }
    }
    for (const seq of boundary.drainInboxSeqs) {
      if (typeof seq !== 'number' || !Number.isSafeInteger(seq)) continue;
      const res = ctx.stmts.stmtDrainInboxForTarget.run(claimedChat.get(seq) ?? now, seq, boundary.actorId, now);
      const changes = Number(res.changes);
      drained += changes;
      if (changes > 0) drainedSeqs.push(seq);
    }
  }
  if (drainedSeqs.length > 0) {
    for (const seq of drainedSeqs) {
      const inboxRow = ctx.stmts.stmtSelectInboxTimestampsForTarget.get(seq, boundary.actorId) as
        | {
            sender_id: string;
            kind: string;
            ref_id: string | null;
            created_at: number;
            deliver_at: number | null;
            drained_at: number | null;
          }
        | undefined;
      const inboxCreatedAt = inboxRow ? (toPositiveSafeInt(Number(inboxRow.created_at)) ?? null) : null;
      const targetMsgIds = new Set<string>([
        `inbox:${boundary.actorId}:${seq}`,
        ...(insertedUserMsgIdsBySeq.get(seq) ?? []),
      ]);
      for (const msgId of targetMsgIds) {
        ctx.stmts.stmtStampUserMessageConsumedAt.run(inboxRow?.drained_at ?? now, inboxCreatedAt, msgId, boundary.actorId);
      }
      if (inboxRow && isOwnerInboxMessage({ senderId: inboxRow.sender_id, kind: inboxRow.kind })) {
        lastSeq = ctx.db.appendSyncAction(
          'inbox',
          String(seq),
          'upsert',
          {
            receiptOnly: true,
            senderId: inboxRow.sender_id,
            kind: inboxRow.kind,
            targetActorId: boundary.actorId,
            ...(inboxRow.ref_id ? { refId: inboxRow.ref_id } : {}),
          },
          now,
        );
      }
    }
  }
  if (drainedSeqs.length && ctx.db.raw.prepare(`SELECT 1 FROM inbox WHERE read_urgency = 'soon'
    AND seq IN (SELECT value FROM json_each(?)) LIMIT 1`).get(JSON.stringify(drainedSeqs))) {
    ctx.timers.reconcileSoonInTx(boundary.actorId, now, tx);
  }
  // 5b. Run actor exit/hold/idle wait transitions AFTER explicit drainInboxSeqs
  // so terminal actors closing with consumed inbox seqs still record drainedSeqs accurately, while any
  // remaining undrained inbox items are swept by onActorExited before outboundInbox.
  if (effectiveActorStatus !== undefined) {
    const hitMaxStepsHold =
      effectiveActorStatus === 'held' &&
      (boundary.turnAttemptSettlement?.failureReason === 'max_steps_reached' ||
        (Array.isArray(boundary.messages) &&
          boundary.messages.some(
            (m) =>
              Boolean(
                m.meta &&
                  typeof m.meta === 'object' &&
                  (m.meta as Record<string, unknown>).maxStepsReached === true,
              ),
          )));
    ctx.timers.onActorExited(
      boundary.actorId,
      effectiveActorStatus,
      now,
      tx,
      hitMaxStepsHold ? { reason: 'max_steps_reached' } : undefined,
    );
  }

  return finishBoundaryCommit({ ctx, boundary, tx, effectiveCaller, preExtractedDeliverables, preCheckedLocalPaths,
    now, lastSeq, costCents, isSpendReconciliationOnly, effectiveActorStatus, activeTurn, verifiedTurnId,
    verifiedLeaseEpoch, validatedQuarantine, effectiveMessages, effectiveViewEntries, drained, drainedSeqs });
}

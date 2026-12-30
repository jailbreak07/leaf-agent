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

import { indexContextBlobs, toPositiveSafeInt, toStrictNonNegInt } from './shared.ts';
import { normalizeMessageMeta } from './telemetry.ts';
export function appendStoppedApiHistoryInTx(
  ctx: KernelHandlerContext, turn: ActiveTurn,
  history: Required<Pick<BoundaryRequest, 'expectedContextGeneration' | 'messages'>>, now: number,
) {
  const { actorId, turnId, attemptId } = turn;
  if (!Array.isArray(history.messages) || !history.messages.length) return;
  const db = ctx.db.raw;
  const selected = db.prepare(`
    SELECT t.inbox_seq, t.failure_reason, a.status, i.created_at AS inbox_created_at, i.drained_at AS inbox_drained_at FROM turn_attempt_inbox t
    JOIN actors a ON a.id = t.actor_id
    JOIN inbox i ON i.seq = t.inbox_seq AND i.target_actor_id = t.actor_id
    WHERE t.actor_id = ? AND t.attempt_id = ? AND t.status = 'released'
      AND i.drained_at IS NOT NULL AND a.context_generation = ?
  `).all(actorId, attemptId, history.expectedContextGeneration);
  const inboxTimestampsById = new Map<string, { createdAt?: number; drainedAt?: number }>();
  for (const row of selected) {
    if (chatStopScope(String(row.failure_reason)) === 'conversation' && !isTerminalActorStatus(String(row.status))) {
      inboxTimestampsById.set(`inbox:${actorId}:${row.inbox_seq}`, {
        createdAt: toPositiveSafeInt(Number(row.inbox_created_at)),
        drainedAt: toPositiveSafeInt(Number(row.inbox_drained_at)),
      });
    }
  }
  if (!inboxTimestampsById.size) return;
  let pos = Number(ctx.stmts.stmtMaxViewPosition.get(actorId)?.max_pos ?? 0);
  let count = 0;
  for (const msg of history.messages) {
    const inboxTs = msg.role === 'user' && msg.kind === 'user' ? inboxTimestampsById.get(msg.id) : undefined;
    const user = inboxTs !== undefined;
    const partial = msg.role === 'assistant' && msg.kind === 'assistant' && msg.meta?.aborted === true
      && msg.id === `msg:${turnId}:partial`;
    if ((!user && !partial) || ctx.stmts.stmtSelectMessageOwner.get(msg.id)
        || ctx.stmts.stmtSelectViewEntryExists.get(actorId, msg.id)) continue;
    let rawMeta = msg.meta;
    if (inboxTs) {
      const nextMeta: Record<string, unknown> = { ...(rawMeta ?? {}) };
      if (inboxTs.createdAt !== undefined && toPositiveSafeInt(nextMeta.inboxCreatedAt) === undefined) {
        nextMeta.inboxCreatedAt = inboxTs.createdAt;
      }
      if (inboxTs.drainedAt !== undefined && toPositiveSafeInt(nextMeta.consumedAt) === undefined) {
        nextMeta.consumedAt = inboxTs.drainedAt;
      }
      rawMeta = nextMeta;
    }
    const normalizedMeta = normalizeMessageMeta(msg.role, rawMeta);
    const redactedSummary = redactSecrets(msg.summary ?? '');
    const meta = JSON.stringify(normalizedMeta ? redactSecretValue(normalizedMeta) : {});
    const tokens = toStrictNonNegInt(msg.tokenCount);
    ctx.stmts.stmtInsertMessage.run(msg.id, actorId, turnId, msg.role, msg.kind, redactedSummary, null, tokens, 0, now, meta);
    indexContextBlobs(ctx, msg, now);
    indexMessageMetaInTx(db, { id: msg.id, actorId, role: msg.role, kind: msg.kind, summary: redactedSummary, meta, isNew: true });
    ctx.stmts.stmtInsertViewEntry.run(actorId, msg.id, msg.role, ++pos, 1, tokens, null, now, now);
    count++;
  }
  if (count) ctx.db.appendSyncAction('actor', actorId, 'event', { turnId, messages: count, viewEntries: count }, now);
}

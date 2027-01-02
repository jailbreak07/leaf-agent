import crypto from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { RELEASE_CANARY_ACTOR_ID, chatStopScope, redactSecrets, redactSecretValue } from '../../../../../platform/src/index.ts';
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
  activeLeadIssues,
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

import { isPlainBoundaryObj } from './shared.ts';
import { extractInboxMirrorSeqForActor } from './telemetry.ts';
import { extractMessageInboxSeq, extractMidTurnUpdateInboxSeq } from './telemetry.ts';
export function filterDeletedInboxBoundaryEntries(
  db: DatabaseSync,
  boundary: BoundaryRequest,
): {
  messages: BoundaryMessageInput[];
  viewEntries: NonNullable<BoundaryRequest['viewEntries']>;
  suppressedTraceIds: Set<string>;
} {
  const rawMessages = boundary.messages ?? [];
  const rawViewEntries = boundary.viewEntries ?? [];
  if (rawMessages.length === 0 && rawViewEntries.length === 0) {
    return { messages: rawMessages, viewEntries: rawViewEntries, suppressedTraceIds: new Set() };
  }

  const candidateSeqs = new Set<number>();
  for (const msg of rawMessages) {
    const seq = extractMessageInboxSeq(boundary.actorId, msg);
    if (seq !== null) candidateSeqs.add(seq);
    if (Array.isArray(msg.meta?.midTurnUserUpdates)) {
      for (const update of msg.meta.midTurnUserUpdates) {
        const uSeq = extractMidTurnUpdateInboxSeq(boundary.actorId, update);
        if (uSeq !== null) candidateSeqs.add(uSeq);
      }
    }
  }
  for (const ve of rawViewEntries) {
    if (ve.entryKind === 'user') {
      const seq = extractInboxMirrorSeqForActor(boundary.actorId, ve.entryId);
      if (seq !== null) candidateSeqs.add(seq);
    }
  }

  if (candidateSeqs.size === 0) {
    return { messages: rawMessages, viewEntries: rawViewEntries, suppressedTraceIds: new Set() };
  }

  const drainSeqSet = new Set<number>(
    (boundary.drainInboxSeqs ?? []).filter(
      (s): s is number => typeof s === 'number' && Number.isSafeInteger(s) && s > 0,
    ),
  );
  const stmtHasInboxRow = db.prepare(
    `SELECT 1 AS found FROM inbox WHERE seq = ? AND target_actor_id = ? LIMIT 1`,
  );
  const stmtHasInboxDeleteTombstone = db.prepare(
    `SELECT 1 AS found FROM sync_actions WHERE entity_type = 'inbox' AND entity_id = ? AND op = 'delete' LIMIT 1`,
  );

  const deletedInboxSeqs = new Set<number>();
  for (const seq of candidateSeqs) {
    if (stmtHasInboxRow.get(seq, boundary.actorId)) continue;
    if (stmtHasInboxDeleteTombstone.get(String(seq)) || drainSeqSet.has(seq)) {
      deletedInboxSeqs.add(seq);
    }
  }

  if (deletedInboxSeqs.size === 0) {
    return { messages: rawMessages, viewEntries: rawViewEntries, suppressedTraceIds: new Set() };
  }

  const suppressedMessageIds = new Set<string>();
  const suppressedTraceCandidates = new Set<string>();
  const keptTraceIds = new Set<string>();
  const messages: BoundaryMessageInput[] = [];

  for (const msg of rawMessages) {
    const seq = extractMessageInboxSeq(boundary.actorId, msg);
    if (seq !== null && deletedInboxSeqs.has(seq)) {
      suppressedMessageIds.add(msg.id);
      if (msg.traceId) suppressedTraceCandidates.add(msg.traceId);
      continue;
    }

    let effectiveMsg = msg;
    if (Array.isArray(msg.meta?.midTurnUserUpdates) && msg.meta.midTurnUserUpdates.length > 0) {
      let summary = msg.summary ?? '';
      let redacted = false;
      const keptUpdates: unknown[] = [];
      for (const update of msg.meta.midTurnUserUpdates) {
        const uSeq = extractMidTurnUpdateInboxSeq(boundary.actorId, update);
        if (uSeq !== null && deletedInboxSeqs.has(uSeq)) {
          redacted = true;
          if (isPlainBoundaryObj(update) && typeof update.text === 'string' && update.text.length > 0) {
            const at = summary.lastIndexOf(update.text);
            if (at >= 0) {
              summary = summary.slice(0, at) + '[deleted]' + summary.slice(at + update.text.length);
            }
          }
          continue;
        }
        keptUpdates.push(update);
      }
      if (redacted) {
        effectiveMsg = {
          ...msg,
          summary,
          meta: {
            ...msg.meta,
            midTurnUserUpdates: keptUpdates,
          },
        };
      }
    }

    messages.push(effectiveMsg);
    if (effectiveMsg.traceId) keptTraceIds.add(effectiveMsg.traceId);
  }

  const viewEntries: NonNullable<BoundaryRequest['viewEntries']> = [];
  for (const ve of rawViewEntries) {
    if (suppressedMessageIds.has(ve.entryId)) {
      if (ve.traceId) suppressedTraceCandidates.add(ve.traceId);
      continue;
    }
    if (ve.entryKind === 'user') {
      const seq = extractInboxMirrorSeqForActor(boundary.actorId, ve.entryId);
      if (seq !== null && deletedInboxSeqs.has(seq)) {
        if (ve.traceId) suppressedTraceCandidates.add(ve.traceId);
        continue;
      }
    }
    viewEntries.push(ve);
    if (ve.traceId) keptTraceIds.add(ve.traceId);
  }

  const suppressedTraceIds = new Set<string>();
  for (const tid of suppressedTraceCandidates) {
    if (!keptTraceIds.has(tid)) suppressedTraceIds.add(tid);
  }

  return { messages, viewEntries, suppressedTraceIds };
}

/** A scoped stop is already terminal. Append only its own history on lease release,
 * without accepting a late execution boundary or replaying a compacted/deleted input. */

/**
 * A reply can race another input, explicit reply, or handoff while the
 * runner is writing traces. Check inside the transaction, before draining
 * the claim. A lost race keeps the ordinary explicit-send hint on the first
 * turn and consumes the hint without an automatic post on the second.
 */
export function guardReadReplyInTx(db: DatabaseSync, boundary: BoundaryRequest, now: number, worker: boolean): void {
  const { actorId, readReplyGuard: guard } = boundary;
  // Automatic replies are platform boundary posts, so they don't pass
  // through the worker CLI's authorization. Recheck before draining.
  if (worker && boundary.outboundInbox?.length) {
    const leads = activeLeadIssues(db, actorId);
    boundary.outboundInbox = boundary.outboundInbox.filter(post => {
      const reply = post.senderId === actorId && post.kind === 'issue_say' && post.targetActorId === 'user';
      const hint = post.senderId === 'system' && post.kind === 'delivery_hint' && post.targetActorId === actorId;
      if ((!reply && !hint) || (post.refId && leads.has(post.refId))) return true;
      if (reply) {
        for (const { meta } of boundary.messages ?? []) if (meta) delete meta.rootPlainTextFallback;
      }
      return false;
    });
  }
  if (!guard) return;
  const redeem = 'hintSeq' in guard;
  const seqs = guard.inboxSeqs;
  const expected = redeem ? [...seqs, guard.hintSeq] : seqs;
  const drain = boundary.drainInboxSeqs ?? [];
  const outbound = boundary.outboundInbox?.[0];
  const validClaim = expected.length && expected.every(Number.isSafeInteger) &&
    drain.length === (redeem ? 1 : seqs.length) && drain.every(seq => redeem ? seq === guard.hintSeq : seqs.includes(seq));
  const unchanged = validClaim && db.prepare(`
    SELECT seq, drained_at FROM inbox
    WHERE seq >= ? AND (target_actor_id = ? OR sender_id = ?)
    ORDER BY seq LIMIT ?
  `).all(seqs[0]!, actorId, actorId, expected.length + 1);
  const current = unchanged && unchanged.length === expected.length &&
    unchanged.every((row, i) => row.seq === expected[i] && (row.drained_at === null) === drain.includes(expected[i]!));
  const quiet = current && !db.prepare(`
    SELECT 1 FROM actor_waits WHERE actor_id = ? AND status = 'waiting'
      AND (until_at IS NULL OR until_at > ?)
    UNION ALL
    SELECT 1 FROM actors a WHERE a.parent_id IN (?, ?) AND a.kind = 'worker'
      AND a.id != ? AND (a.status IN ('running', 'waiting') OR (a.status = 'idle' AND EXISTS (
        SELECT 1 FROM inbox i WHERE i.target_actor_id = a.id AND i.drained_at IS NULL
          AND i.read_urgency != 'next' AND i.deliver_at <= ?
      )))
    LIMIT 1
  `).get(actorId, now, actorId, worker ? actorId : 'root', RELEASE_CANARY_ACTOR_ID, now);
  if (quiet && boundary.outboundInbox?.length === 1 && outbound && !boundary.waits?.length && !boundary.issueMutations?.length) {
    if (redeem) return;
    if (outbound.kind === 'delivery_hint' && outbound.targetActorId === actorId && outbound.senderId === 'system' &&
        outbound.readUrgency === 'now' && isPlainBoundaryObj(outbound.payload)) {
      outbound.payload = { ...outbound.payload, plainTextReply: true, text: guard.hintText };
      return;
    }
  }
  if (redeem) {
    boundary.outboundInbox = boundary.outboundInbox?.filter(m =>
      !(m.targetActorId === 'user' && isPlainBoundaryObj(m.payload) && m.payload.fallback === 'api_root_plaintext_reply'));
  }
  for (const { meta } of boundary.messages ?? []) {
    if (!meta) continue;
    delete meta.pendingReadReply;
    if (meta.readReplyTo) delete meta.rootPlainTextFallback;
    delete meta.readReplyTo;
  }
}

import { findSupersededInboxSeqs } from '../../../../../store/src/index.ts';
import { extractInboxPayloadText } from '../../../store/schema.ts';
import type { InboxPostInput } from '../../types.ts';
import type { KernelHandlerContext } from '../handler-context.ts';
import { parseInboxPayloadObject } from '../delegate-issue-gate.ts';
import { parseOwnerSignalInput } from '../issue-owner-state.ts';

const COMPLETION_UNREAD_PREFIX_RE =
  /^\[系统提示\] 结报时仍有未领取的消息（[^）]*），以下结论可能未包含这些要求。\n/;

export function trimStr(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

function stripCompletionUnreadPrefix(storedText: string, incomingText: string): string {
  if (!incomingText.startsWith('[系统提示] 结报时仍有未领取的消息（')) {
    return storedText.replace(COMPLETION_UNREAD_PREFIX_RE, '');
  }
  return storedText;
}

function makeInboxConflict(detail: string): Error & { code: string } {
  const msg = detail.startsWith('CONFLICT:') ? detail : `CONFLICT: ${detail}`;
  return Object.assign(new Error(msg), { code: 'CONFLICT' });
}

// A page can outlive its issue assignment or even its original file reference.
// Check the owner's key across recipients and issues inside the inbox write transaction.
function findPageReply(
  ctx: KernelHandlerContext,
  key: string,
  kind: string,
  refId: string | null,
  payload: Record<string, unknown>,
) {
  const row = ctx.stmts.stmtSelectUserMutation.get(key) as
    | { seq: number; target_actor_id: string; kind: string; ref_id: string | null; payload: string }
    | undefined;
  if (!row) return;
  const prior = parseInboxPayloadObject(row.payload);
  if (
    !prior ||
    row.kind !== kind ||
    (kind === 'issue_say' && row.ref_id !== refId) ||
    prior.source !== payload.source ||
    prior.deliverablePath !== payload.deliverablePath ||
    prior.version !== payload.version ||
    prior.text !== payload.text ||
    prior.cut !== payload.cut
  ) {
    throw Object.assign(new Error('clientMutationId already used for another reply'), { code: 'CONFLICT' });
  }
  return row;
}

export interface IdempotentInboxDedupHit {
  inboxSeq: number;
  syncSeq: number;
  targetActorId: string;
  /** Canonical issue after a source issue was merged while a retry was in flight. */
  issueId?: string | null;
  deduplicated: true;
}

export function checkIdempotentInboxDedupInTx(
  ctx: KernelHandlerContext,
  params: {
    msg: InboxPostInput;
    payloadObj: Record<string, unknown> | null;
    isFromOwner: boolean;
    isIssueSay: boolean;
    isCcMessage: boolean;
    targetActorId: string;
    preflight: readonly string[];
    effectiveDedupKey: string;
    effectiveDedupSender: string;
    resolvedClientMutationId: string | null;
    normalizedRefId: string | null;
    resolvedReplyTo: string | null;
    requestedReadUrgency: string;
    bindings: readonly unknown[];
    /** Original issue reference used for lookup when the caller retries an old merged address. */
    dedupRefId?: string | null;
    redirectedIssueRef?: boolean;
  },
): IdempotentInboxDedupHit | null {
  const {
    msg,
    payloadObj,
    isFromOwner,
    isIssueSay,
    isCcMessage,
    targetActorId,
    preflight,
    effectiveDedupKey,
    effectiveDedupSender,
    resolvedClientMutationId,
    normalizedRefId,
    resolvedReplyTo,
    requestedReadUrgency,
    bindings,
    dedupRefId,
    redirectedIssueRef = false,
  } = params;

  // Owner reply identity follows the issue, never its current executor. A silent
  // copy and its primary are separate operations even when their recipients swap.
  const rootId = !isFromOwner
    ? (ctx.stmts.stmtSelectRootActor.get() as { id: string } | undefined)?.id
    : undefined;
  const altDedupSender =
    rootId && rootId !== 'root'
      ? effectiveDedupSender === 'root'
        ? rootId
        : effectiveDedupSender === rootId
          ? 'root'
          : null
      : null;
  const lookupDedup = (sender: string) => {
    if (isIssueSay && isFromOwner && effectiveDedupKey.startsWith('im:')) {
      // A redelivered IM may arrive after a handoff. Match the original
      // primary (or receipt) before testing the new recipient's liveness.
      return ctx.db.raw.prepare(`SELECT seq, target_actor_id FROM inbox
        WHERE ref_id=? AND sender_id=? AND kind='issue_say' AND dedup_key=?
          AND (COALESCE(json_extract(payload, '$.cc'), 0) IN (1,'1'))=?
        ORDER BY seq LIMIT 1`).get(dedupRefId ?? normalizedRefId, sender, effectiveDedupKey, Number(isCcMessage)) as
        { seq: number; target_actor_id: string } | undefined;
    }
    return (isIssueSay && isFromOwner && resolvedClientMutationId
      ? ctx.stmts.stmtSelectIssueReplyByMutation.get(
          dedupRefId ?? normalizedRefId,
          sender,
          resolvedClientMutationId,
          Number(isCcMessage),
        )
      : ctx.stmts.stmtSelectInboxByDedupKey.get(targetActorId, effectiveDedupKey, sender)
    ) as { seq: number; target_actor_id: string } | undefined;
  };
  const pageReply =
    msg.senderId === 'user' &&
    (isIssueSay || msg.kind === 'deliverable_reply') &&
    resolvedClientMutationId &&
    payloadObj?.source === 'deliverable_page_reply'
      ? payloadObj
      : null;
  const existing = pageReply
    ? findPageReply(ctx, effectiveDedupKey, msg.kind, normalizedRefId, pageReply)
    : lookupDedup(effectiveDedupSender) ?? (altDedupSender ? lookupDedup(altDedupSender) : undefined);
  const readHandoff = (obj: Record<string, unknown> | null | undefined) =>
    obj && Object.prototype.hasOwnProperty.call(obj, 'handoffTo') && obj.handoffTo !== undefined
      ? { has: true, to: typeof obj.handoffTo === 'string' ? obj.handoffTo.trim() || null : null }
      : { has: false, to: null };

  if (!pageReply && resolvedClientMutationId !== null) {
    type PriorInboxRow = {
      seq: number;
      target_actor_id: string;
      kind: string;
      ref_id: string | null;
      payload: string;
      read_urgency: string;
    };
    const priorRows: PriorInboxRow[] =
      isIssueSay && isFromOwner
        ? existing
          ? (ctx.db.raw
              .prepare(`SELECT seq, target_actor_id, kind, ref_id, payload, read_urgency FROM inbox WHERE seq = ?`)
              .all(existing.seq) as PriorInboxRow[])
          : []
        : (ctx.db.raw
            .prepare(
              `SELECT seq, target_actor_id, kind, ref_id, payload, read_urgency
               FROM inbox
               WHERE dedup_key = ?
                 AND (sender_id = ? OR (? IS NOT NULL AND sender_id = ?))
               ORDER BY seq ASC`,
            )
            .all(
              effectiveDedupKey,
              effectiveDedupSender,
              altDedupSender,
              altDedupSender,
            ) as PriorInboxRow[]);
    if (priorRows.length > 0) {
      const firstPrior = priorRows[0]!;
      if (firstPrior.kind !== msg.kind) {
        throw makeInboxConflict(
          `Idempotency key "${resolvedClientMutationId}" already used for inbox kind "${firstPrior.kind}", cannot reuse for "${msg.kind}"`,
        );
      }
      const sameRedirectedIssue = redirectedIssueRef && dedupRefId !== null &&
        (firstPrior.ref_id ?? null) === (dedupRefId ?? null);
      if (!sameRedirectedIssue && (firstPrior.ref_id ?? null) !== (normalizedRefId ?? null)) {
        throw makeInboxConflict(
          `Idempotency key "${resolvedClientMutationId}" already used on ref "${firstPrior.ref_id ?? 'none'}", cannot reuse on "${normalizedRefId ?? 'none'}"`,
        );
      }
      if (!isFromOwner) {
        const incomingBatchTargets = [...new Set([targetActorId, ...preflight])].sort();
        const firstSyncRow = ctx.db.raw
          .prepare(
            `SELECT payload FROM sync_actions WHERE entity_type = 'inbox' AND entity_id = ? AND op = 'upsert' ORDER BY seq DESC LIMIT 1`,
          )
          .get(String(firstPrior.seq)) as { payload: string } | undefined;
        const firstSyncObj = firstSyncRow ? parseInboxPayloadObject(firstSyncRow.payload) : null;
        const recordedBatchTargets = Array.isArray(firstSyncObj?.batchTargets)
          ? (firstSyncObj!.batchTargets as unknown[])
              .filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
          : null;
        const priorBatchTargets =
          recordedBatchTargets && recordedBatchTargets.length > 0
            ? [...new Set(recordedBatchTargets)].sort()
            : [...new Set(priorRows.map((r) => r.target_actor_id))].sort();
        const isLegacyRoutedIssueSayCc =
          isIssueSay &&
          isCcMessage &&
          priorBatchTargets.length === 1 &&
          incomingBatchTargets.length === 1 &&
          trimStr(payloadObj?.routedTo) === priorBatchTargets[0];
        const sameTargets =
          incomingBatchTargets.length === priorBatchTargets.length &&
          incomingBatchTargets.every((t, idx) => t === priorBatchTargets[idx]);
        if (!sameTargets && !isLegacyRoutedIssueSayCc) {
          throw makeInboxConflict(
            `Idempotency key "${resolvedClientMutationId}" already used with different target(s) (${priorBatchTargets.join(', ')})`,
          );
        }
      }
      const matchedPrior = priorRows.find((r) => r.target_actor_id === targetActorId) ?? firstPrior;
      const matchedPriorObj = parseInboxPayloadObject(matchedPrior.payload);
      const nextText = extractInboxPayloadText(payloadObj ?? msg.payload);
      const priorText = stripCompletionUnreadPrefix(
        extractInboxPayloadText(matchedPriorObj ?? matchedPrior.payload),
        nextText,
      );
      if (priorText !== nextText) {
        throw makeInboxConflict(
          `Idempotency key "${resolvedClientMutationId}" already used with different message body`,
        );
      }
      if (isIssueSay) {
        if (
          !isFromOwner &&
          JSON.stringify(matchedPriorObj?.explicitCc ?? []) !== JSON.stringify(payloadObj?.explicitCc ?? [])
        ) {
          throw makeInboxConflict(`Idempotency key "${resolvedClientMutationId}" already used with different --cc`);
        }
        if (
          !isFromOwner &&
          matchedPrior.target_actor_id === targetActorId &&
          JSON.stringify(matchedPriorObj?.resolveRequests ?? []) !== JSON.stringify(bindings)
        ) {
          throw makeInboxConflict(`Idempotency key "${resolvedClientMutationId}" already used with different --resolve`);
        }
        const prevHandoff = readHandoff(matchedPriorObj);
        const nextHandoff = readHandoff(payloadObj);
        if (prevHandoff.has !== nextHandoff.has || (nextHandoff.has && prevHandoff.to !== nextHandoff.to)) {
          throw makeInboxConflict(
            `Idempotency key "${resolvedClientMutationId}" already used on ${normalizedRefId} with ${prevHandoff.has ? `handoff=${prevHandoff.to ?? 'none'}` : 'no handoff'}`,
          );
        }
      }
      const priorReplyTo = trimStr(matchedPriorObj?.replyTo) ?? null;
      if (priorReplyTo !== resolvedReplyTo) {
        throw makeInboxConflict(
          `Idempotency key "${resolvedClientMutationId}" already used with different replyTo`,
        );
      }
      if (Boolean(matchedPriorObj?.end) !== Boolean(payloadObj?.end)) {
        throw makeInboxConflict(
          `Idempotency key "${resolvedClientMutationId}" already used with different --end flag`,
        );
      }
      if ((trimStr(matchedPriorObj?.when) ?? null) !== (trimStr(payloadObj?.when) ?? null)) {
        throw makeInboxConflict(
          `Idempotency key "${resolvedClientMutationId}" already used with different --when schedule`,
        );
      }
      // ctx post uses body even with --kind issue_say. ctx issue say uses
      // text and has no --read option (older handoffs defaulted to normal).
      const compareRead = !isFromOwner && (!isIssueSay || typeof payloadObj?.body === 'string');
      if (compareRead && (matchedPriorObj?._requestedRead ?? matchedPrior.read_urgency) !== requestedReadUrgency) {
        throw makeInboxConflict(`Idempotency key "${resolvedClientMutationId}" already used with different --read urgency`);
      }
      if (matchedPrior.target_actor_id === targetActorId) {
        const topSig = parseOwnerSignalInput(msg.ownerSignal, 'inbox.post');
        const paySig =
          isIssueSay && payloadObj && payloadObj.signal !== undefined && payloadObj.signal !== null
            ? parseOwnerSignalInput(payloadObj.signal, 'inbox.post')
            : undefined;
        const effSig = topSig ?? paySig;
        const incomingNeedsReply =
          (isIssueSay && targetActorId === 'user' && effSig === 'needs_decision' && !isCcMessage) ||
          msg.needsReply === true ||
          payloadObj?.needsReply === true ||
          payloadObj?.needs_reply === true;
        const priorNeedsReply =
          matchedPriorObj?.needsReply === true || matchedPriorObj?.needs_reply === true;
        if (priorNeedsReply !== incomingNeedsReply) {
          throw makeInboxConflict(
            `Idempotency key "${resolvedClientMutationId}" already used with ${priorNeedsReply ? 'needsReply=true' : 'needsReply=false'}`,
          );
        }
      }
    }
  } else if (isIssueSay && !pageReply) {
    const priorRow = existing
      ? (ctx.db.raw.prepare(`SELECT ref_id, payload FROM inbox WHERE seq = ?`).get(existing.seq) as
          | { ref_id: string | null; payload: string }
          | undefined)
      : (ctx.db.raw
          .prepare(
            `SELECT ref_id, payload FROM inbox
             WHERE ref_id = ? AND kind = 'issue_say' AND dedup_key = ?
               AND (sender_id = ? OR (? IS NOT NULL AND sender_id = ?))
             ORDER BY seq ASC LIMIT 1`,
          )
          .get(normalizedRefId, effectiveDedupKey, effectiveDedupSender, altDedupSender, altDedupSender) as
          | { ref_id: string | null; payload: string }
          | undefined);
    if (priorRow) {
      if (priorRow.ref_id && normalizedRefId && priorRow.ref_id !== normalizedRefId) {
        throw makeInboxConflict(
          `Idempotency key "${effectiveDedupKey}" already used on issue ${priorRow.ref_id}, cannot reuse on ${normalizedRefId}`,
        );
      }
      const prevHandoff = readHandoff(parseInboxPayloadObject(priorRow.payload));
      const nextHandoff = readHandoff(payloadObj);
      if (prevHandoff.has !== nextHandoff.has || (nextHandoff.has && prevHandoff.to !== nextHandoff.to)) {
        throw makeInboxConflict(
          `Idempotency key "${effectiveDedupKey}" already used on ${normalizedRefId} with ${prevHandoff.has ? `handoff=${prevHandoff.to ?? 'none'}` : 'no handoff'}`,
        );
      }
    }
  }

  // Issue replies are idempotent across assignee changes, main chat is actor-scoped.
  if (
    resolvedClientMutationId &&
    msg.senderId === 'user' &&
    !isCcMessage &&
    (msg.kind === 'user_message' || isIssueSay) &&
    ctx.db.raw
      .prepare(
        `SELECT 1 FROM cancelled_chat_inputs
         WHERE actor_id = ? AND issue_id = ? AND mutation_id = ?`,
      )
      .get(normalizedRefId ? '' : targetActorId, normalizedRefId ?? '', resolvedClientMutationId)
  ) {
    throw Object.assign(new Error('Chat input was cancelled before delivery'), { code: 'CONFLICT' });
  }
  if (existing) {
    const syncRow = ctx.stmts.stmtSelectInboxSyncSeq.get(String(existing.seq)) as
      | { seq: number }
      | undefined;
    return {
      inboxSeq: existing.seq,
      syncSeq: syncRow?.seq ?? 0,
      targetActorId: existing.target_actor_id,
      ...(normalizedRefId ? { issueId: normalizedRefId } : {}),
      deduplicated: true,
    };
  }
  return null;
}

export function deleteSupersededDedupInboxInTx(
  ctx: KernelHandlerContext,
  targetActorId: string,
  effectiveDedupKey: string,
  effectiveDedupSender: string,
  normalizedRefId: string | null,
): number[] {
  const supersededDedupSeqs = findSupersededInboxSeqs(
    ctx.db.raw,
    targetActorId,
    effectiveDedupKey,
    effectiveDedupSender,
    normalizedRefId,
  );
  if (supersededDedupSeqs.length > 0) {
    const delPh = supersededDedupSeqs.map(() => '?').join(', ');
    ctx.db.raw.prepare(`DELETE FROM inbox WHERE seq IN (${delPh})`).run(...supersededDedupSeqs);
  }
  return supersededDedupSeqs;
}

export function obsoleteSupersededOwnerRequestsInTx(
  ctx: KernelHandlerContext,
  supersededDedupSeqs: readonly number[],
  resolvedBy: string,
  inboxSeq: number,
  needsReply: boolean,
  now: number,
): void {
  if (supersededDedupSeqs.length === 0) return;
  // P2-4 + F08: Atomically supersede any open owner_requests pointing at dedupKey-deleted inbox rows
  // and clear legacy `issues.owner_signal = 'needs_decision'` when the last open request is obsoleted
  // by an ordinary non-needsReply replacement.
  const ph = supersededDedupSeqs.map(() => '?').join(', ');
  const obsoletedIssues = ctx.db.raw
    .prepare(
      `SELECT DISTINCT issue_id
       FROM owner_requests
       WHERE inbox_seq IN (${ph})
         AND resolved_at IS NULL`,
    )
    .all(...supersededDedupSeqs) as Array<{ issue_id: string }>;
  ctx.db.raw
    .prepare(
      `UPDATE owner_requests
       SET resolved_at = ?,
           resolved_reason = 'obsolete',
           resolved_by = ?,
           resolved_source_seq = ?
       WHERE inbox_seq IN (${ph})
         AND resolved_at IS NULL`,
    )
    .run(now, resolvedBy, inboxSeq, ...supersededDedupSeqs);
  if (obsoletedIssues.length > 0 && !needsReply) {
    const stmtHasOpenReq = ctx.db.raw.prepare(
      `SELECT 1 FROM owner_requests WHERE issue_id = ? AND resolved_at IS NULL LIMIT 1`,
    );
    const stmtClearLegacyNeedsDecision = ctx.db.raw.prepare(
      `UPDATE issues
       SET owner_signal = 'quiet', updated_at = MAX(updated_at, ?)
       WHERE id = ?
         AND owner_signal = 'needs_decision'
         AND status NOT IN ('done', 'cancelled')`,
    );
    for (const row of obsoletedIssues) {
      if (!stmtHasOpenReq.get(row.issue_id)) {
        stmtClearLegacyNeedsDecision.run(now, row.issue_id);
      }
    }
  }
}

// Orthogonal Owner request lifecycle (`owner_requests`) and request resolution handlers.
// Rules enforced:
// - Explicit `issue.request.resolve`, explicit `resolveRequests` on `inbox.post`, or atomic `IssueClosed` resolves requests.
// - Control-plane auto-resolution:
//   (A) Owner ordinary `issue_say` reply (without explicit `resolveRequests`) answers earlier delivered open requests, limited to `seenRequestSeqs` when supplied.
//   (B) Coordinator reassign/handoff to a non-user assignee (without new `needs_decision`/`needs_reply`) atomically resolves delivered open requests (`reason = 'obsolete'`).
// - Authority: AI actors may ONLY resolve with `reason = 'obsolete'`; Owner may resolve with `'answered'` or `'obsolete'`.
// - Idempotent: resolving an already-resolved request returns it without overwriting history.

import type { DatabaseSync } from 'node:sqlite';
import { deliveredInboxSqlPredicate, isClosedIssueStatus, isTrustedOwnerSenderId } from '../../../../../store/src/index.ts';
import { readDeletedRequestMaxForIssue } from '../../../store/schema.ts';
import { indexInboxInTx } from '../../../store/search-index-writer.ts';
import type {
  IssueRequestResolveInput,
  OwnerRequestRecord,
  OwnerRequestResolveBinding,
  OwnerRequestResolveReason,
} from '../../types.ts';
import { makeBadRequest, makeFailedPrecondition, type KernelHandlerContext } from '../handler-context.ts';
import {
  makePermissionDeniedError,
  resolveCallerIdentity,
  type KernelCallerIdentity,
} from '../subtree-authz.ts';

import { rowToOwnerRequest, normalizeIssueIdOpt, type OwnerRequestRow } from './shared.ts';
import { resolveOwnerRequestsInTx } from './resolve.ts';
export function parseQuotedOwnerRequestSeqs(text: string): number[] {
	const seqs: number[] = [];
	// Console quote replies put the source link in a single-level Markdown
	// blockquote header. Only consume those headers. Scanning arbitrary prose
	// or nested quoted content lets an excerpt smuggle another request into the
	// acknowledgement set.
	for (const match of text.matchAll(/^>(?!\s*>)[ \t]*\[[^\]]*\]\([^\s)]*#message-(?:inbox:)?([1-9]\d*)\)/gm)) {
		const seq = Number(match[1]);
		if (Number.isSafeInteger(seq) && seq > 0 && !seqs.includes(seq)) seqs.push(seq);
	}
	return seqs;
}

/** Re-open decisions that were acknowledged by a queued Owner reply withdrawn before delivery. */
export function restoreAnsweredOwnerRequestsForCancelledInboxInTx(
	ctx: KernelHandlerContext,
	seqs: readonly number[],
	now: number,
): OwnerRequestRecord[] {
	const ids = [...new Set(seqs.filter(seq => Number.isSafeInteger(seq) && seq > 0))];
	if (ids.length === 0) return [];
	const ph = ids.map(() => '?').join(', ');
	const rows = ctx.db.raw.prepare(
		`SELECT r.inbox_seq, r.issue_id, r.request_num, r.sender_id, r.summary, r.created_at,
		        r.resolved_at, r.resolved_reason, r.resolved_by, r.resolved_source_seq
		 FROM owner_requests r
		 WHERE r.resolved_source_seq IN (${ph}) AND r.resolved_reason = 'answered' AND r.resolved_at IS NOT NULL`,
	).all(...ids) as unknown as OwnerRequestRow[];
	if (rows.length === 0) return [];
	const requests = rows.map(rowToOwnerRequest);
	ctx.db.raw.prepare(
		`UPDATE owner_requests
		 SET resolved_at = NULL, resolved_reason = NULL, resolved_by = NULL, resolved_source_seq = NULL
		 WHERE resolved_source_seq IN (${ph}) AND resolved_reason = 'answered' AND resolved_at IS NOT NULL`,
	).run(...ids);
	ctx.db.raw.prepare(`UPDATE inbox SET console_seen_at = NULL WHERE seq IN (${rows.map(() => '?').join(', ')})`).run(...rows.map(row => row.inbox_seq));
	const byIssue = new Map<string, number>();
	for (const row of rows) byIssue.set(row.issue_id, Math.min(byIssue.get(row.issue_id) ?? Number.MAX_SAFE_INTEGER, Number(row.inbox_seq)));
	const state = ctx.db.raw.prepare(`UPDATE owner_issue_state SET last_read_seq = MIN(last_read_seq, ?), updated_at = ? WHERE issue_id = ?`);
	const issue = ctx.db.raw.prepare(
		`UPDATE issues SET owner_signal = 'needs_decision', notify_at = ?, updated_at = MAX(updated_at, ?)
		 WHERE id = ? AND status NOT IN ('done', 'cancelled')`,
	);
	for (const [issueId, minSeq] of byIssue) {
		state.run(Math.max(0, minSeq - 1), now, issueId);
		issue.run(now, now, issueId);
		ctx.db.appendSyncAction('issue', issueId, 'event', {
			op: 'owner_requests_reopened', issueId, sourceSeqs: ids,
			requests: rows.filter(row => row.issue_id === issueId).map(row => ({ inboxSeq: row.inbox_seq, requestRef: `Q${row.request_num}` })),
		}, now);
	}
	return requests;
}

export function execIssueRequestResolve(
  ctx: KernelHandlerContext,
  input: IssueRequestResolveInput,
  now: number,
  caller?: KernelCallerIdentity,
): {
  resolved: OwnerRequestRecord[];
  alreadyResolvedSeqs: number[];
  changedIssueIds: string[];
  syncSeq: number;
} {
  const resolvedCaller = resolveCallerIdentity(ctx.db.raw, caller);
  const isActorCaller = Boolean(resolvedCaller) || input.callerRole === 'actor';
  const reason = input.reason;
  if (reason !== 'answered' && reason !== 'obsolete') {
    throw makeBadRequest(`issue.request.resolve requires reason "answered" or "obsolete"`);
  }

  const issueId = normalizeIssueIdOpt(input.issueId);
  const bindings: Array<{
    requestSeq?: number;
    issueId?: string | null;
    requestRef?: string;
    reason: 'answered' | 'obsolete';
  }> = [];

  if (input.requestSeq !== undefined) {
    bindings.push({ requestSeq: input.requestSeq, issueId, reason });
  }
  if (Array.isArray(input.requestSeqs)) {
    for (const seq of input.requestSeqs) {
      bindings.push({ requestSeq: seq, issueId, reason });
    }
  }
  if (input.requestRef !== undefined) {
    bindings.push({ issueId, requestRef: input.requestRef, reason });
  }
  if (Array.isArray(input.requestRefs)) {
    for (const ref of input.requestRefs) {
      bindings.push({ issueId, requestRef: ref, reason });
    }
  }

  const inputResolvedBy =
    typeof input.resolvedBy === 'string' && input.resolvedBy.trim() ? input.resolvedBy.trim() : null;
  // P1-3: Authenticated actor callers ALWAYS attribute resolvedBy to callerActorId (never trust input.resolvedBy).
  const resolvedBy = resolvedCaller
    ? resolvedCaller.callerActorId
    : isActorCaller
      ? inputResolvedBy && !isTrustedOwnerSenderId(inputResolvedBy)
        ? inputResolvedBy
        : 'actor'
      : inputResolvedBy ?? 'user';
  const sourceSeq =
    typeof input.sourceSeq === 'number' && Number.isSafeInteger(input.sourceSeq) && input.sourceSeq > 0
      ? input.sourceSeq
      : null;

  const res = resolveOwnerRequestsInTx(ctx, {
    bindings,
    isActorCaller,
    callerActorId: resolvedCaller?.callerActorId ?? (isActorCaller ? resolvedBy : null),
    resolvedBy,
    sourceSeq,
    now,
  });

  return {
    resolved: res.resolved.map((e) => e.request),
    alreadyResolvedSeqs: res.resolved.filter((e) => e.alreadyResolved).map((e) => e.request.inboxSeq),
    changedIssueIds: res.changedIssueIds,
    syncSeq: res.syncSeq,
  };
}

export function normalizeInlineResolveBindings(
  rawBindings: OwnerRequestResolveBinding[] | undefined,
  defaultIssueId: string | null,
  defaultReason: 'answered' | 'obsolete',
): Array<{
  requestSeq?: number;
  issueId?: string | null;
  requestRef?: string;
  reason: 'answered' | 'obsolete';
}> {
  if (!Array.isArray(rawBindings) || rawBindings.length === 0) return [];
  return rawBindings.map((b) => ({
    ...(b.requestSeq !== undefined ? { requestSeq: b.requestSeq } : {}),
    issueId: normalizeIssueIdOpt(b.issueId) ?? defaultIssueId,
    ...(b.requestRef !== undefined ? { requestRef: b.requestRef } : {}),
    reason: b.reason ?? defaultReason,
  }));
}

export function execIssueRequestList(
  ctx: KernelHandlerContext,
  opts: { issueId?: string; openOnly?: boolean } = {},
  now: number = Date.now(),
): OwnerRequestRecord[] {
  const issueId = normalizeIssueIdOpt(opts.issueId);
  const openOnly = opts.openOnly === true;
  // F03: Gate RPC list with the exact same delivered & non-cancelled rule as HTTP/detail/rail/world.
  const where: string[] = [`(ib.seq IS NULL OR ${deliveredInboxSqlPredicate('ib')})`];
  const params: unknown[] = [now];
  if (issueId) {
    where.push('r.issue_id = ?');
    params.push(issueId);
  }
  if (openOnly) {
    where.push('r.resolved_at IS NULL');
  }
  const whereSql = `WHERE ${where.join(' AND ')}`;
  const rows = ctx.db.raw
    .prepare(
      `SELECT r.inbox_seq, r.issue_id, r.request_num, r.sender_id, r.summary, r.created_at, r.resolved_at, r.resolved_reason, r.resolved_by, r.resolved_source_seq
       FROM owner_requests r
       LEFT JOIN inbox ib ON ib.seq = r.inbox_seq
       ${whereSql}
       ORDER BY r.created_at ASC, r.inbox_seq ASC`,
    )
    .all(...(params as [])) as unknown as OwnerRequestRow[];
  return rows.map(rowToOwnerRequest);
}

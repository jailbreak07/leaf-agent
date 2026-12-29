// Orthogonal Owner request lifecycle (`owner_requests`) and request resolution handlers.
// Rules enforced:
// - Explicit `issue.request.resolve`, explicit `resolveRequests` on `inbox.post`, or atomic `IssueClosed` resolves requests.
// - Control-plane auto-resolution:
//   (A) Owner ordinary `issue_say` reply (without explicit `resolveRequests`) answers earlier delivered open requests, limited to `seenRequestSeqs` when supplied.
//   (B) Coordinator reassign/handoff to a non-user assignee (without new `needs_decision`/`needs_reply`) atomically resolves delivered open requests (`reason = 'obsolete'`).
// - Authority: AI actors may ONLY resolve with `reason = 'obsolete'`; Owner may resolve with `'answered'` or `'obsolete'`.
// - Idempotent: resolving an already-resolved request returns it without overwriting history.

import type { DatabaseSync } from 'node:sqlite';
import { deliveredInboxSqlPredicate, isClosedIssueStatus, isTrustedOwnerSenderId } from '../../../../store/src/index.ts';
import { readDeletedRequestMaxForIssue } from '../../store/schema.ts';
import { indexInboxInTx } from '../../store/search-index-writer.ts';
import type {
  IssueRequestResolveInput,
  OwnerRequestRecord,
  OwnerRequestResolveBinding,
  OwnerRequestResolveReason,
} from '../types.ts';
import { makeBadRequest, makeFailedPrecondition, type KernelHandlerContext } from './handler-context.ts';
import {
  makePermissionDeniedError,
  resolveCallerIdentity,
  type KernelCallerIdentity,
} from './subtree-authz.ts';

interface OwnerRequestRow {
  inbox_seq: number;
  issue_id: string;
  request_num: number;
  sender_id: string;
  summary: string;
  created_at: number;
  resolved_at: number | null;
  resolved_reason: string | null;
  resolved_by: string | null;
  resolved_source_seq: number | null;
}

function makeNotFound(message: string): Error & { code: string } {
  const err = new Error(message) as Error & { code: string };
  err.code = 'NOT_FOUND';
  return err;
}

function rowToOwnerRequest(row: OwnerRequestRow): OwnerRequestRecord {
  return {
    inboxSeq: Number(row.inbox_seq),
    issueId: row.issue_id,
    requestNum: Number(row.request_num),
    requestRef: `Q${Number(row.request_num)}`,
    senderId: row.sender_id,
    summary: row.summary ?? '',
    createdAt: Number(row.created_at),
    resolvedAt: row.resolved_at !== null && row.resolved_at !== undefined ? Number(row.resolved_at) : null,
    resolvedReason: (row.resolved_reason as OwnerRequestResolveReason | null) ?? null,
    resolvedBy: row.resolved_by ?? null,
    resolvedSourceSeq:
      row.resolved_source_seq !== null && row.resolved_source_seq !== undefined
        ? Number(row.resolved_source_seq)
        : null,
  };
}

/**
 * Parses a request reference (`Q1`, `q2`, or numeric `1`) into a positive integer `request_num`.
 */
export function parseRequestRefNum(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 1) {
    return raw;
  }
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  const m = /^q?([1-9]\d*)$/i.exec(trimmed);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isSafeInteger(n) && n >= 1 ? n : null;
}

export function allocateNextOwnerRequestNumInTx(db: DatabaseSync, issueId: string): number {
  const row = db
    .prepare(`SELECT COALESCE(MAX(request_num), 0) AS max_num FROM owner_requests WHERE issue_id = ?`)
    .get(issueId) as { max_num: number } | undefined;
  return Math.max(Number(row?.max_num ?? 0), readDeletedRequestMaxForIssue(db, issueId)) + 1;
}

export function validateNeedsReplyTargetInTx(
  db: DatabaseSync,
  params: {
    issueId: string | null;
    targetActorId: string;
    isFromOwner: boolean;
  },
): { issueId: string } {
  if (params.isFromOwner) {
    throw makeBadRequest('needsReply cannot be set on Owner-originated messages');
  }
  if (params.targetActorId !== 'user') {
    throw makeBadRequest('needsReply is only valid on messages addressed to targetActorId="user"');
  }
  const rawId = typeof params.issueId === 'string' ? params.issueId.trim() : '';
  if (!rawId) {
    throw makeBadRequest('needsReply requires a valid issue refId (e.g. I123)');
  }
  const normalizedCandidate = /^i\d+$/i.test(rawId) ? rawId.toUpperCase() : rawId;
  let issueRow = db
    .prepare(`SELECT id, status FROM issues WHERE id = ? LIMIT 1`)
    .get(normalizedCandidate) as { id: string; status: string } | undefined;
  if (!issueRow && normalizedCandidate !== rawId) {
    issueRow = db
      .prepare(`SELECT id, status FROM issues WHERE id = ? LIMIT 1`)
      .get(rawId) as { id: string; status: string } | undefined;
  }
  if (!issueRow) {
    throw makeNotFound(`Issue not found: ${normalizedCandidate}`);
  }
  const issueId = issueRow.id;
  if (isClosedIssueStatus(issueRow.status)) {
    throw makeFailedPrecondition(
      `Cannot open needsReply request on closed issue ${issueId} (status=${issueRow.status})`,
    );
  }
  return { issueId };
}

export function createOwnerRequestInTx(
  db: DatabaseSync,
  params: {
    inboxSeq: number;
    issueId: string;
    requestNum: number;
    senderId: string;
    text: string;
    createdAt: number;
  },
): OwnerRequestRecord {
  const summary = params.text.replace(/\s+/g, ' ').trim().slice(0, 240);
  db.prepare(
    `INSERT INTO owner_requests
       (inbox_seq, issue_id, request_num, sender_id, summary, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(
    params.inboxSeq,
    params.issueId,
    params.requestNum,
    params.senderId,
    summary,
    params.createdAt,
  );
  return {
    inboxSeq: params.inboxSeq,
    issueId: params.issueId,
    requestNum: params.requestNum,
    requestRef: `Q${params.requestNum}`,
    senderId: params.senderId,
    summary,
    createdAt: params.createdAt,
    resolvedAt: null,
    resolvedReason: null,
    resolvedBy: null,
    resolvedSourceSeq: null,
  };
}

export function findLatestOpenDeliveredOwnerRequestInTx(
  db: DatabaseSync,
  issueId: string,
  now: number,
): OwnerRequestRecord | null {
  const deliveredPredicate = `(ib.seq IS NULL OR ${deliveredInboxSqlPredicate('ib')})`;
  const row = db
    .prepare(
      `SELECT r.inbox_seq, r.issue_id, r.request_num, r.sender_id, r.summary, r.created_at,
              r.resolved_at, r.resolved_reason, r.resolved_by, r.resolved_source_seq
       FROM owner_requests r
       LEFT JOIN inbox ib ON ib.seq = r.inbox_seq
       WHERE r.issue_id = ?
         AND r.resolved_at IS NULL
         AND ${deliveredPredicate}
       ORDER BY r.request_num DESC, r.inbox_seq DESC
       LIMIT 1`,
    )
    .get(issueId, now) as OwnerRequestRow | undefined;
  return row ? rowToOwnerRequest(row) : null;
}

/**
 * Atomically registers an Owner `needs_reply` request (`owner_requests` + backing
 * inbox row + FTS index + `sync_actions`) inside an active `issue.create` / `issue.update` transaction.
 * If the issue already has a delivered open `owner_requests` row, returns it with `created: false`
 * so repeated `issue.update(..., needsReply: true)` calls never duplicate open requests.
 */
export function registerIssueNeedsReplyInTx(
  ctx: KernelHandlerContext,
  params: {
    issueId: string;
    senderId: string;
    text: string;
    kind: 'issue.request' | 'issue_say';
    now: number;
  },
): { request: OwnerRequestRecord; created: boolean } {
  const existingOpen = findLatestOpenDeliveredOwnerRequestInTx(ctx.db.raw, params.issueId, params.now);
  if (existingOpen) {
    return { request: existingOpen, created: false };
  }

  const requestNum = allocateNextOwnerRequestNumInTx(ctx.db.raw, params.issueId);
  const requestRef = `Q${requestNum}`;
  const trimmedText = params.text.trim();
  const payloadObj = {
    issueId: params.issueId,
    text: trimmedText,
    from: params.senderId,
    signal: 'needs_decision',
    needsReply: true,
    requestRef,
  };
  const payloadStr = JSON.stringify(payloadObj);

  const inboxRes = ctx.stmts.stmtInsertInbox.run(
    'user',
    params.senderId,
    params.kind,
    params.issueId,
    payloadStr,
    'now',
    params.now,
    null,
    null,
    null,
    params.now,
    params.now,
  );
  const inboxSeq = Number(inboxRes.lastInsertRowid);

  const request = createOwnerRequestInTx(ctx.db.raw, {
    inboxSeq,
    issueId: params.issueId,
    requestNum,
    senderId: params.senderId,
    text: trimmedText,
    createdAt: params.now,
  });

  indexInboxInTx(ctx.db.raw, {
    seq: inboxSeq,
    senderId: params.senderId,
    targetActorId: 'user',
    refId: params.issueId,
    kind: params.kind,
    payload: payloadStr,
    isNew: true,
  });

  ctx.db.appendSyncAction(
    'inbox',
    String(inboxSeq),
    'upsert',
    {
      seq: inboxSeq,
      targetActorId: 'user',
      senderId: params.senderId,
      kind: params.kind,
      refId: params.issueId,
      signal: 'needs_decision',
      needsReply: true,
      requestRef,
    },
    params.now,
  );

  return { request, created: true };
}

export interface ResolvedRequestEntry {
  request: OwnerRequestRecord;
  alreadyResolved: boolean;
}

function normalizeIssueIdOpt(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return /^I\d+$/i.test(trimmed) ? trimmed.toUpperCase() : trimmed || null;
}

function lookupOwnerRequestRow(
  db: DatabaseSync,
  binding: { requestSeq?: number; issueId?: string | null; requestRef?: string },
  now: number,
): OwnerRequestRow | undefined {
  // F03: Apply the same delivered & non-cancelled eligibility rule to resolution as to readers,
  // so future-scheduled (`deliver_at > now`) or pre-due-cancelled requests cannot be prematurely resolved.
  const deliveredPredicate = `(ib.seq IS NULL OR ${deliveredInboxSqlPredicate('ib')})`;
  if (
    binding.requestSeq !== undefined &&
    typeof binding.requestSeq === 'number' &&
    Number.isSafeInteger(binding.requestSeq) &&
    binding.requestSeq > 0
  ) {
    const row = db
      .prepare(
        `SELECT r.inbox_seq, r.issue_id, r.request_num, r.sender_id, r.summary, r.created_at, r.resolved_at, r.resolved_reason, r.resolved_by, r.resolved_source_seq
         FROM owner_requests r
         LEFT JOIN inbox ib ON ib.seq = r.inbox_seq
         WHERE r.inbox_seq = ?
           AND ${deliveredPredicate}
         LIMIT 1`,
      )
      .get(binding.requestSeq, now) as OwnerRequestRow | undefined;
    if (row && binding.issueId && row.issue_id !== binding.issueId) {
      throw makeBadRequest(
        `Owner request seq ${binding.requestSeq} belongs to ${row.issue_id}, not ${binding.issueId}`,
      );
    }
    return row;
  }

  const issueId = normalizeIssueIdOpt(binding.issueId);
  const reqNum = parseRequestRefNum(binding.requestRef);
  if (issueId && reqNum !== null) {
    return db
      .prepare(
        `SELECT r.inbox_seq, r.issue_id, r.request_num, r.sender_id, r.summary, r.created_at, r.resolved_at, r.resolved_reason, r.resolved_by, r.resolved_source_seq
         FROM owner_requests r
         LEFT JOIN inbox ib ON ib.seq = r.inbox_seq
         WHERE r.issue_id = ? AND r.request_num = ?
           AND ${deliveredPredicate}
         LIMIT 1`,
      )
      .get(issueId, reqNum, now) as OwnerRequestRow | undefined;
  }

  throw makeBadRequest(
    'Each request resolution target must specify either requestSeq or (issueId + requestRef like "Q1")',
  );
}

const RESOLVE_OWNER_REQUEST_SQL = `UPDATE owner_requests
     SET resolved_at = ?,
         resolved_reason = ?,
         resolved_by = ?,
         resolved_source_seq = ?
     WHERE inbox_seq = ?
       AND resolved_at IS NULL`;

function finalizeResolvedOwnerRequestsForIssueInTx(
  ctx: KernelHandlerContext,
  params: {
    issueId: string;
    items: readonly OwnerRequestRecord[];
    resolvedBy: string;
    sourceSeq: number | null;
    now: number;
    auto?: boolean;
  },
): number {
  const raw = ctx.db.raw;
  const deliveredPredicate = `(ib.seq IS NULL OR ${deliveredInboxSqlPredicate('ib')})`;
  // F08: Keep legacy `issues.owner_signal` consistent with authoritative delivered `owner_requests`
  const hasOpenReq = raw
    .prepare(
      `SELECT 1
       FROM owner_requests r
       LEFT JOIN inbox ib ON ib.seq = r.inbox_seq
       WHERE r.issue_id = ?
         AND r.resolved_at IS NULL
         AND ${deliveredPredicate}
       LIMIT 1`,
    )
    .get(params.issueId, params.now);
  if (!hasOpenReq) {
    raw
      .prepare(
        `UPDATE issues
         SET owner_signal = 'quiet', updated_at = MAX(updated_at, ?)
         WHERE id = ?
           AND owner_signal = 'needs_decision'
           AND status NOT IN ('done', 'cancelled')`,
      )
      .run(params.now, params.issueId);
  }
  return ctx.db.appendSyncAction(
    'issue',
    params.issueId,
    'event',
    {
      op: 'owner_requests_resolved',
      issueId: params.issueId,
      resolvedBy: params.resolvedBy,
      sourceSeq: params.sourceSeq,
      ...(params.auto ? { auto: true } : {}),
      requests: params.items.map((r) => ({
        inboxSeq: r.inboxSeq,
        requestRef: r.requestRef,
        reason: r.resolvedReason,
      })),
    },
    params.now,
  );
}

/**
 * Resolves one or more explicit `owner_requests` bindings inside an active SQLite transaction.
 * Enforces strict authority:
 * - AI actors may ONLY use `reason = 'obsolete'` and ONLY on their own requests (`row.sender_id === callerActorId`).
 * - Trusted Owner callers may resolve any request with `'answered'` or `'obsolete'`.
 */
export function resolveOwnerRequestsInTx(
  ctx: KernelHandlerContext,
  params: {
    bindings: Array<{
      requestSeq?: number;
      issueId?: string | null;
      requestRef?: string;
      reason: 'answered' | 'obsolete';
    }>;
    isActorCaller: boolean;
    callerActorId?: string | null;
    resolvedBy: string;
    sourceSeq: number | null;
    now: number;
  },
): { resolved: ResolvedRequestEntry[]; changedIssueIds: string[]; syncSeq: number } {
  const raw = ctx.db.raw;
  if (params.bindings.length === 0) {
    throw makeBadRequest('At least one request target is required to resolve owner requests');
  }

  const effectiveActorId =
    typeof params.callerActorId === 'string' && params.callerActorId.trim()
      ? params.callerActorId.trim()
      : params.resolvedBy;
  const effectiveResolvedBy = params.isActorCaller ? effectiveActorId : params.resolvedBy;

  for (const b of params.bindings) {
    if (b.reason !== 'answered' && b.reason !== 'obsolete') {
      throw makeBadRequest(`Invalid resolve reason "${String(b.reason)}": expected "answered" or "obsolete"`);
    }
    if (params.isActorCaller && b.reason !== 'obsolete') {
      throw makePermissionDeniedError(
        `PERMISSION_DENIED: AI actor "${effectiveResolvedBy}" can only resolve owner requests with reason="obsolete" (got "${b.reason}")`,
      );
    }
  }

  const stmtResolve = raw.prepare(RESOLVE_OWNER_REQUEST_SQL);

  const resolved: ResolvedRequestEntry[] = [];
  const changedByIssue = new Map<string, OwnerRequestRecord[]>();
  const seenSeqs = new Set<number>();

  for (const b of params.bindings) {
    const row = lookupOwnerRequestRow(raw, b, params.now);
    if (!row) {
      const desc =
        b.requestSeq !== undefined
          ? `seq=${b.requestSeq}`
          : `${b.issueId ?? '?'}:${b.requestRef ?? '?'}`;
      throw makeNotFound(`Owner request not found: ${desc}`);
    }
    if (params.isActorCaller && row.sender_id !== effectiveActorId) {
      throw makePermissionDeniedError(
        `PERMISSION_DENIED: AI actor "${effectiveActorId}" cannot mark owner request ${row.issue_id}:Q${row.request_num} (sent by "${row.sender_id}") as obsolete; actors may only obsolete their own requests`,
      );
    }
    const seq = Number(row.inbox_seq);
    if (seenSeqs.has(seq)) continue;
    seenSeqs.add(seq);

    if (row.resolved_at !== null && row.resolved_at !== undefined) {
      resolved.push({ request: rowToOwnerRequest(row), alreadyResolved: true });
      continue;
    }

    if (b.reason === 'answered' && params.sourceSeq !== null && seq >= params.sourceSeq) {
      throw makeBadRequest('Owner reply must follow its request');
    }
    stmtResolve.run(params.now, b.reason, effectiveResolvedBy, params.sourceSeq, seq);
    const updated: OwnerRequestRecord = {
      ...rowToOwnerRequest(row),
      resolvedAt: params.now,
      resolvedReason: b.reason,
      resolvedBy: effectiveResolvedBy,
      resolvedSourceSeq: params.sourceSeq,
    };
    resolved.push({ request: updated, alreadyResolved: false });
    const list = changedByIssue.get(updated.issueId) ?? [];
    list.push(updated);
    changedByIssue.set(updated.issueId, list);
  }

  let lastSyncSeq = 0;
  const changedIssueIds: string[] = [];
  for (const [issueId, items] of changedByIssue.entries()) {
    changedIssueIds.push(issueId);
    lastSyncSeq = finalizeResolvedOwnerRequestsForIssueInTx(ctx, {
      issueId,
      items,
      resolvedBy: effectiveResolvedBy,
      sourceSeq: params.sourceSeq,
      now: params.now,
    });
  }

  return { resolved, changedIssueIds, syncSeq: lastSyncSeq };
}

/**
 * Deterministically resolves delivered open `owner_requests` on `issueId` inside an active
 * SQLite transaction without mutating future-scheduled/cancelled requests.
 */
export function autoResolveOpenOwnerRequestsInTx(
  ctx: KernelHandlerContext,
  params: {
    issueId: string;
    reason: 'answered' | 'obsolete';
    resolvedBy: string;
    sourceSeq: number | null;
    maxInboxSeq?: number | null;
    seenRequestSeqs?: readonly number[];
    maxCreatedAt?: number | null;
    now: number;
  },
): { resolved: OwnerRequestRecord[]; syncSeq: number } {
  const raw = ctx.db.raw;
  const deliveredPredicate = `(ib.seq IS NULL OR ${deliveredInboxSqlPredicate('ib')})`;
  const hasMaxSeq =
    typeof params.maxInboxSeq === 'number' &&
    Number.isSafeInteger(params.maxInboxSeq) &&
    params.maxInboxSeq > 0;
  const hasMaxCreatedAt =
    typeof params.maxCreatedAt === 'number' &&
    Number.isFinite(params.maxCreatedAt) &&
    params.maxCreatedAt > 0;
  const sql = `SELECT r.inbox_seq, r.issue_id, r.request_num, r.sender_id, r.summary, r.created_at,
                      r.resolved_at, r.resolved_reason, r.resolved_by, r.resolved_source_seq
               FROM owner_requests r
               LEFT JOIN inbox ib ON ib.seq = r.inbox_seq
               WHERE r.issue_id = ?
                 AND r.resolved_at IS NULL
                 AND ${deliveredPredicate}
                 ${hasMaxSeq ? 'AND r.inbox_seq < ?' : ''}
                 ${hasMaxCreatedAt ? 'AND r.created_at <= ?' : ''}
               ORDER BY r.request_num ASC, r.inbox_seq ASC`;
  const queryParams: Array<string | number> = [params.issueId, params.now];
  if (hasMaxSeq) queryParams.push(params.maxInboxSeq!);
  if (hasMaxCreatedAt) queryParams.push(Math.floor(params.maxCreatedAt!));
  const openRows = raw.prepare(sql).all(...queryParams) as unknown as OwnerRequestRow[];
  if (openRows.length === 0) {
    return { resolved: [], syncSeq: 0 };
  }

  const stmtResolve = raw.prepare(RESOLVE_OWNER_REQUEST_SQL);
  // A scheduled request can become visible in flight with a lower seq than an already seen one.
  const seen = params.seenRequestSeqs === undefined ? null : new Set(params.seenRequestSeqs);
  const resolved: OwnerRequestRecord[] = [];
  for (const row of openRows) {
    const seq = Number(row.inbox_seq);
    if (seen && !seen.has(seq)) continue;
    const upd = stmtResolve.run(params.now, params.reason, params.resolvedBy, params.sourceSeq, seq);
    if (Number(upd.changes ?? 0) > 0) {
      resolved.push({
        ...rowToOwnerRequest(row),
        resolvedAt: params.now,
        resolvedReason: params.reason,
        resolvedBy: params.resolvedBy,
        resolvedSourceSeq: params.sourceSeq,
      });
    }
  }
  if (resolved.length === 0) {
    return { resolved: [], syncSeq: 0 };
  }

  const syncSeq = finalizeResolvedOwnerRequestsForIssueInTx(ctx, {
    issueId: params.issueId,
    items: resolved,
    resolvedBy: params.resolvedBy,
    sourceSeq: params.sourceSeq,
    now: params.now,
    auto: true,
  });
  return { resolved, syncSeq };
}

/** Extract explicit Owner quote links so a multi-question reply only acknowledges those requests. */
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

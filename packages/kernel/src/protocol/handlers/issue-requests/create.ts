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

import { makeNotFound, rowToOwnerRequest, type OwnerRequestRow } from './shared.ts';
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
    throw makeBadRequest('needsReply requires a valid issue refId (for example, an issue reference)');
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


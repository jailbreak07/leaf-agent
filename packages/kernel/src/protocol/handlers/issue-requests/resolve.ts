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

import { makeNotFound, normalizeIssueIdOpt, rowToOwnerRequest, RESOLVE_OWNER_REQUEST_SQL, type OwnerRequestRow } from './shared.ts';
import { parseRequestRefNum } from './create.ts';
export interface ResolvedRequestEntry {
  request: OwnerRequestRecord;
  alreadyResolved: boolean;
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

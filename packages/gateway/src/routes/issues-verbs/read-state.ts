import {
  batchLoadOpenOwnerRequests,
  buildOwnerIssueStateProjection,
  normalizeInboxSeq,
} from '../../../../store/src/index.ts';
import { sendError, sendJson } from '../../auth.ts';
import { admitAuth, readJsonBody, type RouteRequest } from '../context.ts';
import { invalidateResponseCacheDomain } from '../response-cache.ts';
import { invalidateSyncReadDomains } from '../sync-and-sse.ts';
import { checkIssueDbEpoch, sendKernelErrorIfBadRequest } from './validation.ts';

const FORBIDDEN_TAB_SEEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_TAB_SEEN_KEY_LEN = 512;
const MAX_TAB_SEEN_ENTRIES = 64;
const TAB_SEEN_CONTROL_CHAR_RE = /[\0-\x1f\x7f]/;

export async function handleIssueReadState(
  r: RouteRequest,
  issueIdParam: string,
  mode: 'read' | 'unread',
): Promise<boolean> {
  const { ctx, req, res } = r;
  const session = admitAuth(ctx, req, res, 'owner');
  if (!session) return true;
  const body = await readJsonBody(req, ctx.config.maxBodyBytes);
  if (!checkIssueDbEpoch(r, body)) return true;
  const existing = ctx.store.getIssueById(issueIdParam);
  if (!existing) {
    sendError(res, 404, 'NOT_FOUND', `Issue not found: ${issueIdParam}`);
    return true;
  }
  if (!ctx.bridge.updateIssueOwnerState) {
    sendError(res, 501, 'NOT_IMPLEMENTED', 'issue.owner_state is not supported by kernel bridge');
    return true;
  }

  let input: {
    issueId: string;
    lastReadSeq?: number;
    lastReadAt?: number;
    manualUnread?: boolean;
    fullDismiss?: boolean;
    starred?: boolean;
    tabSeen?: Record<string, number>;
  };

  if (mode === 'unread') {
    input = { issueId: existing.id, manualUnread: true };
  } else {
    let lastReadSeq: number | undefined;
    const rawReadSeq = body.seenSeq !== undefined ? body.seenSeq : body.lastReadSeq;
    if (rawReadSeq !== undefined) {
      if (typeof rawReadSeq !== 'number' || !Number.isSafeInteger(rawReadSeq) || rawReadSeq < 0) {
        sendError(res, 400, 'INVALID_PARAMS', 'lastReadSeq/seenSeq must be a non-negative safe integer');
        return true;
      }
      lastReadSeq = normalizeInboxSeq(rawReadSeq);
    }
    let starred: boolean | undefined;
    if (body.starred !== undefined) {
      if (typeof body.starred !== 'boolean') {
        sendError(res, 400, 'INVALID_PARAMS', 'starred must be a boolean');
        return true;
      }
      starred = body.starred;
    }
    let lastReadAt: number | undefined;
    if (body.lastReadAt !== undefined) {
      if (
        typeof body.lastReadAt !== 'number' ||
        !Number.isFinite(body.lastReadAt) ||
        body.lastReadAt < 0 ||
        !Number.isSafeInteger(Math.trunc(body.lastReadAt))
      ) {
        sendError(res, 400, 'INVALID_PARAMS', 'lastReadAt must be a non-negative safe integer timestamp');
        return true;
      }
      lastReadAt = Math.trunc(body.lastReadAt);
    }
    let clearManualUnread: boolean | undefined;
    if (body.clearManualUnread !== undefined) {
      if (typeof body.clearManualUnread !== 'boolean') {
        sendError(res, 400, 'INVALID_PARAMS', 'clearManualUnread must be a boolean');
        return true;
      }
      clearManualUnread = body.clearManualUnread;
    }
    let tabSeen: Record<string, number> | undefined;
    const rawTabSeen = body.tabSeen !== undefined ? body.tabSeen : body.tabSeenAt;
    if (rawTabSeen !== undefined) {
      if (!rawTabSeen || typeof rawTabSeen !== 'object' || Array.isArray(rawTabSeen)) {
        sendError(res, 400, 'INVALID_PARAMS', 'tabSeen must be a plain JSON object');
        return true;
      }
      const entries = Object.entries(rawTabSeen as Record<string, unknown>);
      if (entries.length > MAX_TAB_SEEN_ENTRIES) {
        sendError(res, 400, 'INVALID_PARAMS', `tabSeen cannot exceed ${MAX_TAB_SEEN_ENTRIES} entries`);
        return true;
      }
      tabSeen = {};
      for (const [rawKey, v] of entries) {
        if (TAB_SEEN_CONTROL_CHAR_RE.test(rawKey)) {
          sendError(res, 400, 'INVALID_PARAMS', 'tabSeen key contains forbidden control characters');
          return true;
        }
        const k = rawKey.trim();
        if (!k || k.length > MAX_TAB_SEEN_KEY_LEN || FORBIDDEN_TAB_SEEN_KEYS.has(k)) {
          sendError(res, 400, 'INVALID_PARAMS', `tabSeen key "${rawKey.slice(0, 64)}" is invalid or forbidden`);
          return true;
        }
        if (
          typeof v !== 'number' ||
          !Number.isFinite(v) ||
          v < 0 ||
          !Number.isSafeInteger(Math.trunc(v))
        ) {
          sendError(res, 400, 'INVALID_PARAMS', `tabSeen["${k}"] must be a non-negative safe integer timestamp`);
          return true;
        }
        const ts = Math.trunc(v);
        const prev = Object.hasOwn(tabSeen, k) ? tabSeen[k]! : 0;
        tabSeen[k] = Math.max(prev, ts);
      }
    }

    const hasExplicitCursor =
      lastReadSeq !== undefined || lastReadAt !== undefined || tabSeen !== undefined || starred !== undefined;
    const shouldClearManualUnread =
      clearManualUnread === true ||
      (clearManualUnread !== false && (lastReadSeq !== undefined || lastReadAt !== undefined || !hasExplicitCursor));
    const isExplicitFullDismiss =
      shouldClearManualUnread && lastReadSeq === undefined && lastReadAt === undefined;
    let effectiveLastReadSeq = lastReadSeq;
    if (effectiveLastReadSeq === undefined && shouldClearManualUnread && !hasExplicitCursor) {
      const unreadInfo = ctx.store.queryUnreadInfoByIssue([existing.id]);
      const latestUnreadSeq = unreadInfo.latestUnreadSeqs.get(existing.id);
      if (typeof latestUnreadSeq === 'number' && latestUnreadSeq > 0) {
        effectiveLastReadSeq = latestUnreadSeq;
      }
    }
    const effectiveLastReadAt =
      lastReadAt !== undefined
        ? lastReadAt
        : effectiveLastReadSeq !== undefined || shouldClearManualUnread
          ? Date.now()
          : undefined;

    input = {
      issueId: existing.id,
      ...(effectiveLastReadSeq !== undefined ? { lastReadSeq: effectiveLastReadSeq } : {}),
      ...(effectiveLastReadAt !== undefined ? { lastReadAt: effectiveLastReadAt } : {}),
      ...(shouldClearManualUnread ? { manualUnread: false } : {}),
      ...(isExplicitFullDismiss ? { fullDismiss: true } : {}),
      ...(starred !== undefined ? { starred } : {}),
      ...(tabSeen !== undefined ? { tabSeen } : {}),
    };
  }

  let updated;
  try {
    updated = await ctx.bridge.updateIssueOwnerState(input);
  } catch (err) {
    if (sendKernelErrorIfBadRequest(res, err)) return true;
    throw err;
  }

  invalidateResponseCacheDomain(ctx.store, 'issues');
  invalidateSyncReadDomains(ctx.store);
  const openReqCount = batchLoadOpenOwnerRequests(ctx.store.db, [existing.id]).get(existing.id)?.length ?? 0;
  const unreadAfter = ctx.store.queryUnreadInfoByIssue([existing.id]);
  const ownerProj = buildOwnerIssueStateProjection(
    ctx.store.getIssueById(existing.id) ?? existing,
    {
      issueId: updated.issueId,
      lastReadSeq: updated.lastReadSeq,
      lastReadAt: updated.lastReadAt,
      manualUnread: updated.manualUnread,
      starred: updated.starred,
      tabSeen: updated.tabSeen,
      updatedAt: updated.updatedAt,
    },
    unreadAfter.latestUnreadSeqs.get(existing.id),
    openReqCount,
    unreadAfter.unseenDelayedIssues.has(existing.id),
  );
  sendJson(res, 200, {
    ok: true,
    seq: updated.syncSeq,
    issueId: updated.issueId,
    lastReadSeq: updated.lastReadSeq,
    lastReadAt: updated.lastReadAt,
    manualUnread: updated.manualUnread,
    starred: updated.starred,
    tabSeenAt: updated.tabSeen,
    tabSeen: updated.tabSeen,
    ownerSignal: ownerProj.ownerSignal,
    latestUnreadSeq: ownerProj.latestUnreadSeq,
    hasUnseenDelayed: ownerProj.hasUnseenDelayed === true,
    updatedAt: updated.updatedAt,
    inboxSeenCount: updated.inboxSeenCount,
  });
  return true;
}

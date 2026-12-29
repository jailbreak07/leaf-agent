// Owner attention signal parsing and atomic `issue.owner_state` read-state RPC handler.

import type { DatabaseSync } from 'node:sqlite';
import {
  UNREAD_CUTOVER_KEY,
  INBOX_SEQ_MAX_VALID,
  deliveredInboxSqlPredicate,
  isClosedIssueStatus,
  normalizeInboxSeq,
  ownerPendingEligibleAiInboxSqlPredicate,
  parseTabSeenJson,
} from '../../../../store/src/index.ts';
import {
  canonicalizeDeliverableLinkKey,
  stripHostPrefix,
} from '../../store/deliverables-sync.ts';
import {
  OWNER_SIGNALS,
  normalizeOwnerSignal,
  type OwnerSignal,
} from '../../../../store/src/index.ts';
import { syncIssueGraphAndTemporalByIdInTx } from '../../store/search-index-writer.ts';
import type { IssueOwnerStateInput, IssueOwnerStateResult } from '../types.ts';
import {
  isPlainObject,
  makeBadRequest,
  makeInvalidArgument,
  makeInvalidParams,
  safeParseMeta,
  type KernelHandlerContext,
} from './handler-context.ts';
import { requirePlatformCaller, type KernelCallerIdentity } from './subtree-authz.ts';

export function recordOwnerExactReadCheckpointInTx(..._args: unknown[]): void {}

const FORBIDDEN_TAB_SEEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_TAB_SEEN_KEY_LEN = 512;
const MAX_TAB_SEEN_ENTRIES = 64;
const TAB_SEEN_CONTROL_CHAR_RE = /[\0-\x1f\x7f]/;
const DELIVERABLE_HOST_PREFIX_RE = /^([A-Za-z0-9._-]{2,}):(?=~[\\/]|\/)/;
const WINDOWS_DRIVE_PATH_RE = /^[A-Za-z]:[\\/]/;
const URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;

function extractDeliverableShortTarget(canonical: string): {
  shortPath: string | null;
  host: string | undefined;
} {
  if (!canonical || URL_SCHEME_RE.test(canonical)) {
    return { shortPath: null, host: undefined };
  }
  const host = !WINDOWS_DRIVE_PATH_RE.test(canonical)
    ? DELIVERABLE_HOST_PREFIX_RE.exec(canonical)?.[1]
    : undefined;
  const clean = stripHostPrefix(canonical)
    .replaceAll('\\', '/')
    .replace(/^(?:\.\/)+/, '');
  const delivIdx = clean.search(/(?:^|\/)(?:deliverables|deliver)\//i);
  if (delivIdx < 0) return { shortPath: null, host };
  const shortPath = clean.slice(delivIdx).replace(/^\/+/, '');
  return {
    shortPath: /^(?:deliverables|deliver)\//i.test(shortPath) ? shortPath : null,
    host,
  };
}

function isSameDeliverableSeenKey(aRaw: string, bRaw: string): boolean {
  if (!aRaw || !bRaw) return false;
  if (aRaw === bRaw) return true;
  const ca = canonicalizeDeliverableLinkKey(aRaw);
  const cb = canonicalizeDeliverableLinkKey(bRaw);
  if (!ca || !cb) return false;
  if (ca === cb) return true;
  if (URL_SCHEME_RE.test(ca) || URL_SCHEME_RE.test(cb)) return false;
  const ta = extractDeliverableShortTarget(ca);
  const tb = extractDeliverableShortTarget(cb);
  if (!ta.shortPath || ta.shortPath !== tb.shortPath) return false;
  return (
    ca === ta.shortPath ||
    cb === tb.shortPath ||
    (ta.host ?? 'local') === (tb.host ?? 'local')
  );
}

function maxSeenTsForDeliverable(
  tabSeen: Readonly<Record<string, number>>,
  targetPath: string,
): number {
  let maxTs = 0;
  for (const [seenKey, ts] of Object.entries(tabSeen)) {
    if (ts > maxTs && isSameDeliverableSeenKey(seenKey, targetPath)) {
      maxTs = ts;
    }
  }
  return maxTs;
}

function queryUnreadCutoverAt(db: DatabaseSync): number {
  const cutoverRow = db
    .prepare(`SELECT val FROM kernel_meta WHERE key = ? LIMIT 1`)
    .get(UNREAD_CUTOVER_KEY) as { val?: string } | undefined;
  const parsedCutover = Number(cutoverRow?.val ?? 0);
  return Number.isFinite(parsedCutover) && parsedCutover > 0 ? Math.trunc(parsedCutover) : 0;
}

function queryMaxActiveIssueDeliverableAt(db: DatabaseSync, issueId: string): number {
  const row = db
    .prepare(
      `SELECT COALESCE(MAX(at), 0) AS max_at
       FROM deliverables
       WHERE source_kind = 'issue'
         AND source_id = ?
         AND removed_from_source = 0
         AND (human_exposed_at IS NOT NULL OR message_id NOT LIKE 'inbox:%')`,
    )
    .get(issueId) as { max_at?: number } | undefined;
  const raw = Number(row?.max_at ?? 0);
  return Number.isFinite(raw) && raw > 0 ? Math.trunc(raw) : 0;
}

function resolveLatestClosedIssueDeliverables(
  db: DatabaseSync,
  issueId: string,
): Array<{ path: string; maxAt: number }> {
  const cutoverRow = db
    .prepare(`SELECT val FROM kernel_meta WHERE key = ? LIMIT 1`)
    .get(UNREAD_CUTOVER_KEY) as { val?: string } | undefined;
  const parsedCutover = Number(cutoverRow?.val ?? 0);
  const unreadCutoverAt =
    Number.isFinite(parsedCutover) && parsedCutover > 0 ? Math.trunc(parsedCutover) : 0;

  let rawRows = db
    .prepare(
      `SELECT file_path, file_role, MAX(at) AS max_at
       FROM deliverables
       WHERE source_kind = 'issue'
         AND source_id = ?
         AND removed_from_source = 0
         AND (human_exposed_at IS NOT NULL OR message_id NOT LIKE 'inbox:%')
       GROUP BY file_path, file_role`,
    )
    .all(issueId) as Array<{ file_path: string; file_role: string; max_at: number }>;

  if (rawRows.length === 0) {
    const lowerNeedle = `deliverables/${issueId.toLowerCase()}/`;
    const issuePathRe = new RegExp(`(?:^|[\\\\/])deliverables[\\\\/]${issueId}(?:[\\\\/]|$)`, 'i');
    const inboxRows = db
      .prepare(
        `SELECT file_path, file_role, MAX(at) AS max_at
         FROM deliverables
         WHERE source_kind = 'inbox'
           AND removed_from_source = 0
           AND human_exposed_at IS NOT NULL
           AND instr(LOWER(REPLACE(file_path, '\\', '/')), ?) > 0
         GROUP BY file_path, file_role`,
      )
      .all(lowerNeedle) as Array<{ file_path: string; file_role: string; max_at: number }>;
    rawRows = inboxRows.filter((r) => issuePathRe.test(r.file_path));
  }

  const byCanonical = new Map<string, { path: string; maxAt: number; hasEmbed: boolean }>();
  for (const r of rawRows) {
    const maxAt = Math.trunc(Number(r.max_at ?? 0));
    if (!Number.isFinite(maxAt) || maxAt <= 0) continue;
    if (unreadCutoverAt > 0 && maxAt < unreadCutoverAt) continue;
    const canonical = canonicalizeDeliverableLinkKey(r.file_path) || r.file_path.trim();
    if (!canonical) continue;
    const isEmbed = r.file_role === 'embed';
    let hit = byCanonical.get(canonical);
    if (!hit) {
      for (const entry of byCanonical.values()) {
        if (isSameDeliverableSeenKey(entry.path, canonical)) {
          hit = entry;
          break;
        }
      }
    }
    if (hit) {
      if (maxAt > hit.maxAt) hit.maxAt = maxAt;
      if (isEmbed) hit.hasEmbed = true;
    } else {
      byCanonical.set(canonical, { path: canonical, maxAt, hasEmbed: isEmbed });
    }
  }

  const allActive = Array.from(byCanonical.values());
  if (allActive.length === 0) return [];
  const embedActive = allActive.filter((e) => e.hasEmbed);
  const candidates = embedActive.length > 0 ? embedActive : allActive;
  let latestAt = 0;
  for (const c of candidates) {
    if (c.maxAt > latestAt) latestAt = c.maxAt;
  }
  return latestAt > 0 ? candidates.filter((c) => c.maxAt === latestAt) : [];
}

export function parseOwnerSignalInput(raw: unknown, context: string): OwnerSignal | undefined {
  if (raw === undefined) return undefined;
  const parsed = normalizeOwnerSignal(raw);
  if (!parsed) {
    throw makeInvalidArgument(
      `Invalid ownerSignal ${JSON.stringify(raw)} in ${context}: expected one of ${OWNER_SIGNALS.join(', ')}`,
      { ownerSignal: raw, allowed: [...OWNER_SIGNALS] },
    );
  }
  return parsed;
}

export function execIssueOwnerState(
  ctx: KernelHandlerContext,
  input: IssueOwnerStateInput,
  now: number,
  caller?: KernelCallerIdentity,
): IssueOwnerStateResult {
  requirePlatformCaller(ctx.db.raw, caller, 'issue.owner_state');
  const rawId = typeof input?.issueId === 'string' ? input.issueId.trim() : '';
  if (!rawId) {
    throw makeBadRequest('issue.owner_state requires non-empty issueId');
  }

  let issueId = rawId;
  let exists = ctx.stmts.stmtSelectIssueIdExists.get(issueId) as { id: string } | undefined;
  if (!exists && /^i\d+$/i.test(rawId)) {
    const upper = rawId.toUpperCase();
    exists = ctx.stmts.stmtSelectIssueIdExists.get(upper) as { id: string } | undefined;
    if (exists) issueId = exists.id;
  }
  if (!exists) {
    const err = new Error(`Issue not found: ${rawId}`) as Error & { code?: string };
    err.code = 'NOT_FOUND';
    throw err;
  }

  if (
    input.lastReadSeq !== undefined &&
    (typeof input.lastReadSeq !== 'number' || !Number.isSafeInteger(input.lastReadSeq) || input.lastReadSeq < 0)
  ) {
    throw makeInvalidParams('issue.owner_state requires "lastReadSeq" to be a non-negative safe integer');
  }
  if (input.lastReadSeq !== undefined && input.lastReadSeq >= INBOX_SEQ_MAX_VALID) {
    throw makeInvalidParams(
      `issue.owner_state "lastReadSeq" (${input.lastReadSeq}) exceeds valid inbox seq range (must not be a timestamp)`,
    );
  }
  if (
    input.lastReadAt !== undefined &&
    (typeof input.lastReadAt !== 'number' ||
      !Number.isFinite(input.lastReadAt) ||
      input.lastReadAt < 0 ||
      !Number.isSafeInteger(Math.trunc(input.lastReadAt)))
  ) {
    throw makeInvalidParams('issue.owner_state requires "lastReadAt" to be a non-negative safe integer timestamp');
  }
  if (input.manualUnread !== undefined && typeof input.manualUnread !== 'boolean') {
    throw makeInvalidParams('issue.owner_state requires "manualUnread" to be a boolean');
  }
  if (input.fullDismiss !== undefined && typeof input.fullDismiss !== 'boolean') {
    throw makeInvalidParams('issue.owner_state requires "fullDismiss" to be a boolean');
  }
  if (input.starred !== undefined && typeof input.starred !== 'boolean') {
    throw makeInvalidParams('issue.owner_state requires "starred" to be a boolean');
  }
  let sanitizedTabSeen: Record<string, number> | undefined;
  if (input.tabSeen !== undefined) {
    if (!isPlainObject(input.tabSeen)) {
      throw makeInvalidParams('issue.owner_state requires "tabSeen" to be a plain JSON object');
    }
    const entries = Object.entries(input.tabSeen);
    if (entries.length > MAX_TAB_SEEN_ENTRIES) {
      throw makeInvalidParams(`issue.owner_state tabSeen cannot exceed ${MAX_TAB_SEEN_ENTRIES} entries`);
    }
    sanitizedTabSeen = {};
    for (const [rawKey, v] of entries) {
      if (TAB_SEEN_CONTROL_CHAR_RE.test(rawKey)) {
        throw makeInvalidParams('issue.owner_state tabSeen key contains forbidden control characters');
      }
      const k = rawKey.trim();
      if (!k || k.length > MAX_TAB_SEEN_KEY_LEN || FORBIDDEN_TAB_SEEN_KEYS.has(k)) {
        throw makeInvalidParams(`issue.owner_state tabSeen key "${rawKey.slice(0, 64)}" is invalid or forbidden`);
      }
      if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || !Number.isSafeInteger(Math.trunc(v))) {
        throw makeInvalidParams(`issue.owner_state tabSeen["${k}"] must be a non-negative safe integer timestamp`);
      }
      const ts = Math.trunc(v);
      const prev = Object.hasOwn(sanitizedTabSeen, k) ? sanitizedTabSeen[k]! : 0;
      sanitizedTabSeen[k] = Math.max(prev, ts);
    }
  }

  const existing = ctx.stmts.stmtSelectOwnerIssueState.get(issueId) as
    | {
        issue_id: string;
        last_read_seq: number;
        last_read_at: number;
        manual_unread: number;
        tab_seen_json: string;
        updated_at: number;
        starred?: number;
      }
    | undefined;

  const prevLastReadSeq = normalizeInboxSeq(Number(existing?.last_read_seq ?? 0));
  const prevLastReadAt = Number(existing?.last_read_at ?? 0);
  const prevManualUnread = Number(existing?.manual_unread ?? 0) === 1;
  const prevStarred = Number(existing?.starred ?? 0) === 1;
  const prevTabSeen: Record<string, number> = parseTabSeenJson(existing?.tab_seen_json);
  let nextTabSeen: Record<string, number> = { ...prevTabSeen };
  if (sanitizedTabSeen) {
    for (const [k, v] of Object.entries(sanitizedTabSeen)) {
      const prevVal = Object.hasOwn(nextTabSeen, k) ? nextTabSeen[k]! : 0;
      nextTabSeen[k] = Math.max(prevVal, v);
    }
    if (Object.keys(nextTabSeen).length > MAX_TAB_SEEN_ENTRIES) {
      const kept = Object.entries(nextTabSeen)
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .slice(0, MAX_TAB_SEEN_ENTRIES);
      const bounded: Record<string, number> = {};
      for (const [k, ts] of kept) bounded[k] = ts;
      nextTabSeen = bounded;
    }
  }

  const normalizedInputLastReadSeq =
    input.lastReadSeq !== undefined ? normalizeInboxSeq(input.lastReadSeq) : undefined;
  const hasTabSeenInput = Boolean(sanitizedTabSeen && Object.keys(sanitizedTabSeen).length > 0);
  const issueRowForClosedUnread =
    input.manualUnread !== undefined ||
    normalizedInputLastReadSeq !== undefined ||
    input.lastReadAt !== undefined ||
    hasTabSeenInput
      ? (ctx.db.raw
          .prepare(`SELECT status, title, body, meta FROM issues WHERE id = ? LIMIT 1`)
          .get(issueId) as { status: string; title: string; body: string; meta: string } | undefined)
      : undefined;
  const isClosedTarget = Boolean(issueRowForClosedUnread && isClosedIssueStatus(issueRowForClosedUnread.status));
  const closedMeta = isClosedTarget ? safeParseMeta(issueRowForClosedUnread!.meta) : null;

  let closedDeliverableReadSatisfied = false;
  if (
    isClosedTarget &&
    hasTabSeenInput &&
    input.manualUnread !== true &&
    (closedMeta?.closedUnread === true ||
      (closedMeta?.closedManualUnread === true && prevManualUnread))
  ) {
    const hasOpenOwnerRequest = Boolean(
      ctx.db.raw
        .prepare(`SELECT 1 AS hit FROM owner_requests WHERE issue_id = ? AND resolved_at IS NULL LIMIT 1`)
        .get(issueId),
    );
    if (!hasOpenOwnerRequest) {
      const latestDeliverables = resolveLatestClosedIssueDeliverables(ctx.db.raw, issueId);
      if (latestDeliverables.length > 0) {
        const coveredNow = latestDeliverables.every(
          (d) => maxSeenTsForDeliverable(nextTabSeen, d.path) >= d.maxAt,
        );
        if (coveredNow) {
          if (prevManualUnread && input.manualUnread === undefined) {
            const coveredBefore = latestDeliverables.every(
              (d) => maxSeenTsForDeliverable(prevTabSeen, d.path) >= d.maxAt,
            );
            const prevUpdatedAt = Number(existing?.updated_at ?? 0);
            let maxMatchedIncomingTs = 0;
            for (const d of latestDeliverables) {
              const ts = maxSeenTsForDeliverable(sanitizedTabSeen!, d.path);
              if (ts > maxMatchedIncomingTs) maxMatchedIncomingTs = ts;
            }
            closedDeliverableReadSatisfied =
              !coveredBefore || maxMatchedIncomingTs > prevUpdatedAt;
          } else {
            closedDeliverableReadSatisfied = true;
          }
        }
      }
    }
  }

  // Explicit full-issue dismissal (`POST /read {}` or `{ clearManualUnread: true }` without
  // bounded scroll/timestamp cursors) may advance past current server `MAX(seq)` and
  // `MAX(deliverables.at)`. Bounded auto-reads (`clearManualUnread: false` or explicit
  // `lastReadSeq`/`lastReadAt` bounds without `fullDismiss: true`) NEVER promote beyond their
  // caller-supplied cursors and NEVER clear `closedManualUnread`.
  const isExplicitFullDismiss =
    input.fullDismiss === true ||
    (input.manualUnread === false &&
      normalizedInputLastReadSeq === undefined &&
      input.lastReadAt === undefined);

  let effectiveReadCursorSeq = normalizedInputLastReadSeq;
  if (
    isClosedTarget &&
    ((isExplicitFullDismiss && closedMeta?.closedUnread === true) ||
      closedDeliverableReadSatisfied)
  ) {
    const pendingSeqRow = ctx.db.raw
      .prepare(
        `SELECT COALESCE(MAX(seq), 0) AS max_seq
         FROM inbox
         WHERE ref_id = ?
           AND ${deliveredInboxSqlPredicate('')}
           AND ${ownerPendingEligibleAiInboxSqlPredicate('')}`,
      )
      .get(issueId, now) as { max_seq?: number } | undefined;
    const maxPendingSeq = normalizeInboxSeq(Number(pendingSeqRow?.max_seq ?? 0));
    if (maxPendingSeq > 0) {
      effectiveReadCursorSeq =
        effectiveReadCursorSeq !== undefined
          ? Math.max(effectiveReadCursorSeq, maxPendingSeq)
          : maxPendingSeq;
    }
  }

  const nextLastReadSeq =
    effectiveReadCursorSeq !== undefined
      ? Math.max(prevLastReadSeq, effectiveReadCursorSeq)
      : prevLastReadSeq;
  const isClosedIssueRead =
    isClosedTarget &&
    (effectiveReadCursorSeq !== undefined ||
      input.manualUnread === false ||
      input.lastReadAt !== undefined ||
      closedDeliverableReadSatisfied);
  const maxIssueDeliverableAt = isClosedIssueRead
    ? queryMaxActiveIssueDeliverableAt(ctx.db.raw, issueId)
    : 0;
  const clampDeliverableAt =
    isClosedIssueRead && (isExplicitFullDismiss || closedDeliverableReadSatisfied)
      ? maxIssueDeliverableAt
      : 0;
  const nextLastReadAt =
    input.lastReadAt !== undefined
      ? Math.max(prevLastReadAt, Math.trunc(input.lastReadAt), clampDeliverableAt)
      : isClosedIssueRead
        ? Math.max(prevLastReadAt, now, clampDeliverableAt)
        : prevLastReadAt;
  const nextManualUnread =
    input.manualUnread !== undefined
      ? input.manualUnread
      : closedDeliverableReadSatisfied
        ? false
        : prevManualUnread;
  const nextStarred = input.starred !== undefined ? input.starred : prevStarred;

  ctx.stmts.stmtUpsertOwnerIssueState.run(
    issueId,
    nextLastReadSeq,
    nextLastReadAt,
    nextManualUnread ? 1 : 0,
    JSON.stringify(nextTabSeen),
    now,
    nextStarred ? 1 : 0,
  );

  let inboxSeenCount = 0;
  const seenDeliverCutoff =
    input.lastReadAt !== undefined && Math.trunc(input.lastReadAt) > 0
      ? Math.min(now, Math.trunc(input.lastReadAt))
      : now;
  if (effectiveReadCursorSeq !== undefined && effectiveReadCursorSeq > 0) {
    const seenRes = ctx.stmts.stmtMarkIssueUserInboxSeenUpTo.run(
      now,
      issueId,
      effectiveReadCursorSeq,
      seenDeliverCutoff,
      effectiveReadCursorSeq,
      effectiveReadCursorSeq,
    );
    inboxSeenCount = Number(seenRes.changes ?? 0);
  }
  if (closedDeliverableReadSatisfied || (isClosedTarget && isExplicitFullDismiss)) {
    const delayedRes = ctx.db.raw
      .prepare(
        `UPDATE inbox
         SET console_seen_at = ?
         WHERE target_actor_id = 'user'
           AND ref_id = ?
           AND deliver_at > created_at
           AND deliver_at <= ?
           AND (console_seen_at IS NULL OR console_seen_at < deliver_at)`,
      )
      .run(now, issueId, seenDeliverCutoff);
    inboxSeenCount += Number(delayedRes.changes ?? 0);
  }

  if (isClosedTarget && closedMeta) {
    let metaChanged = false;
    if (input.manualUnread === true) {
      if (closedMeta.closedManualUnread !== true) {
        closedMeta.closedManualUnread = true;
        metaChanged = true;
      }
    } else {
      if (
        (input.manualUnread === false || closedDeliverableReadSatisfied) &&
        Object.prototype.hasOwnProperty.call(closedMeta, 'closedManualUnread')
      ) {
        delete closedMeta.closedManualUnread;
        metaChanged = true;
      }
      if (
        closedMeta.closedUnread === true &&
        (input.manualUnread === false ||
          normalizedInputLastReadSeq !== undefined ||
          input.lastReadAt !== undefined ||
          closedDeliverableReadSatisfied)
      ) {
        if (isExplicitFullDismiss || closedDeliverableReadSatisfied) {
          delete closedMeta.closedUnread;
          metaChanged = true;
        } else {
          const remainingRow = ctx.db.raw
            .prepare(
              `SELECT
                 COALESCE(MAX(seq), 0) AS max_seq,
                 COALESCE(MAX(CASE
                   WHEN deliver_at > created_at
                     AND (console_seen_at IS NULL OR console_seen_at < deliver_at)
                   THEN 1 ELSE 0
                 END), 0) AS has_unseen_delayed
               FROM inbox
               WHERE ref_id = ?
                 AND ${deliveredInboxSqlPredicate('')}
                 AND ${ownerPendingEligibleAiInboxSqlPredicate('')}`,
            )
            .get(issueId, now) as { max_seq?: number; has_unseen_delayed?: number } | undefined;
          const maxPendingSeq = normalizeInboxSeq(Number(remainingRow?.max_seq ?? 0));
          const hasUnseenDelayed = Number(remainingRow?.has_unseen_delayed ?? 0) === 1;
          const unreadCutoverAt = maxIssueDeliverableAt > 0 ? queryUnreadCutoverAt(ctx.db.raw) : 0;
          const deliverableCovered =
            maxIssueDeliverableAt === 0 ||
            (unreadCutoverAt > 0 && maxIssueDeliverableAt < unreadCutoverAt) ||
            maxIssueDeliverableAt <= nextLastReadAt;
          if (maxPendingSeq <= nextLastReadSeq && !hasUnseenDelayed && deliverableCovered) {
            delete closedMeta.closedUnread;
            metaChanged = true;
          }
        }
      }
    }
    if (metaChanged) {
      ctx.db.raw
        .prepare(`UPDATE issues SET meta = ? WHERE id = ?`)
        .run(JSON.stringify(closedMeta), issueId);
      syncIssueGraphAndTemporalByIdInTx(ctx.db.raw, {
        id: issueId,
        title: issueRowForClosedUnread!.title,
        body: issueRowForClosedUnread!.body,
      });
    }
  }

  const syncSeq = ctx.db.appendSyncAction(
    'issue',
    issueId,
    'event',
    {
      op: 'issue_owner_state',
      issueId,
      lastReadSeq: nextLastReadSeq,
      lastReadAt: nextLastReadAt,
      manualUnread: nextManualUnread,
      starred: nextStarred,
      tabSeen: nextTabSeen,
      ...(input.lastReadSeq !== undefined ? { explicitRead: true } : {}),
      updatedAt: now,
    },
    now,
  );

  return {
    issueId,
    lastReadSeq: nextLastReadSeq,
    lastReadAt: nextLastReadAt,
    manualUnread: nextManualUnread,
    starred: nextStarred,
    tabSeen: nextTabSeen,
    updatedAt: now,
    inboxSeenCount,
    syncSeq,
  };
}

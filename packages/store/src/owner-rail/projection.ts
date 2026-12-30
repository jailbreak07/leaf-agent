import type { DatabaseSync } from 'node:sqlite';
import { parseJsonObject, readDbVersionSnapshot, withPinnedDbSchema } from '../db.ts';
import { isClosedIssueStatus } from '../issue-status.ts';
import { isTrustedOwnerSenderId } from '../owner-inbox.ts';
import { UNREAD_CUTOVER_KEY, normalizeInboxSeq } from '../watermarks.ts';
import { readOwnerRailFreshnessToken } from './freshness.ts';
import { pruneSettledDelayedEntries } from './inbox-index.ts';
import { resolveCanonicalIssueResult } from './predicates.ts';
import { batchLoadIssueDeliverableUpdatedAt, batchLoadLatestCloseEvents } from './requests-and-closures.ts';
import {
  cloneOwnerRailProjection,
  computeOwnerRailTransitionBounds,
  createOwnerRailQueryCache,
  loadOwnerRailBaseSnapshot,
  ownerRailQueryCacheByDb,
} from './snapshot.ts';
import {
  DEFAULT_OWNER_RAIL_CLOSED_RECENT_LIMIT,
  NO_CLOSED_UNREAD_FLAGS,
  parseClosedUnreadFlags,
  type CachedExposedIssueRow,
  type OwnerRailCloseSummary,
  type OwnerRailItem,
  type OwnerRailProjection,
  type OwnerRailQueryOptions,
  type OwnerRailRequestSummary,
} from './types.ts';

/**
 * Projects the canonical 2-section Owner Left-Rail (`pending` + `recent`, per Owner spec):
 * - Visibility gate: ONLY `owner_exposed_at IS NOT NULL` issues enter the rail.
 * - Upper section `pending` (Needs Attention) contains TWO tiers:
 *   1. `attentionKind: 'needs_reply'`: active issues (`status NOT IN ('done','cancelled')`) with
 *      `openRequestCount > 0` (even when `defer_until` is set). Reading clears `isUnread` only
 *      and NEVER removes from `pending` until all open requests resolve or the issue closes.
 *   2. `attentionKind: 'unread'`: active exposed issues without open `needs_reply` that still have
 *      unread pending-eligible AI activity (new non-`issue.closed` messages, newly exposed AI issue,
 *      or `manualUnread = true`), PLUS closed exposed issues explicitly marked with
 *      `meta.closedUnread` (unread AI delivery preserved across AI close) or
 *      `meta.closedManualUnread` (Owner explicitly marked a closed issue unread, or preserved
 *      manual unread across AI close). Reading (`seenSeq` / `lastReadAt`) immediately sinks to `recent`.
 *   Closed issues (`done` / `cancelled`) NEVER carry open `needs_reply` requests, NEVER trigger
 *   `hasUnseenAiExposure` (0-message issues), and `issue.closed` notifications alone NEVER float
 *   closed or historical pre-upgrade issues into `pending`; they only affect ordering for eligible issues.
 *   Sorted by: `priority ASC`, `attentionKind` (`needs_reply` strictly before `unread`),
 *   `lastActivityAt DESC`, `num DESC`.
 * - Lower section `recent` (Recent):
 *   Read issues with Owner participation, a non-quiet AI message posted to Owner,
 *   a request history, or a visible deliverable.
 *   Purely sorted by: `lastActivityAt DESC`, `num DESC`.
 *   Active issues re-float immediately to `pending` on any new pending-eligible AI message,
 *   `needs_reply`, or `manualUnread = true`; closed issues re-float when Owner explicitly marks
 *   them unread (`manualUnread = true`).
 */
export function queryOwnerLeftRail(
  db: DatabaseSync,
  opts: OwnerRailQueryOptions = {},
): OwnerRailProjection {
  return withPinnedDbSchema(db, () => queryOwnerLeftRailPinned(db, opts));
}

function queryOwnerLeftRailPinned(
  db: DatabaseSync,
  opts: OwnerRailQueryOptions = {},
): OwnerRailProjection {
  const ver = readDbVersionSnapshot(db) ?? { dataVersion: 0, schemaVersion: 0, totalChanges: 0 };
  let cache = ownerRailQueryCacheByDb.get(db);
  if (!cache || cache.sv !== ver.schemaVersion) {
    cache = createOwnerRailQueryCache(db, ver.schemaVersion);
    ownerRailQueryCacheByDb.set(db, cache);
  }
  if (!cache.hasExposedCol) {
    return {
      pending: [],
      recent: [],
      counts: { pending: 0, pendingNeedsReply: 0, pendingUnread: 0, recent: 0, unread: 0, totalExposed: 0 },
    };
  }

  const nowMs =
    typeof opts.nowMs === 'number' && Number.isFinite(opts.nowMs) ? Math.trunc(opts.nowMs) : Date.now();
  const inTx = Boolean(db.isTransaction);
  // The query cache must follow the same Owner-visible mutation oracle as the
  // public freshness token. Global inbox and sync watermarks include internal
  // Worker traffic, so they cannot be used as a cache key by themselves.
  const railFreshnessToken = inTx ? '' : readOwnerRailFreshnessToken(db, ver);
  let snap = inTx ? null : cache.snapshot;
  if (!snap || snap.railFreshnessToken !== railFreshnessToken) {
    snap = loadOwnerRailBaseSnapshot(db, cache, nowMs, railFreshnessToken);
    if (!inTx) cache.snapshot = snap;
  } else if (snap.inboxIdx && snap.inboxIdx.delayedBySeq.size > 0) {
    const beforeSize = snap.inboxIdx.delayedBySeq.size;
    pruneSettledDelayedEntries(snap.inboxIdx, nowMs);
    if (snap.inboxIdx.delayedBySeq.size !== beforeSize) snap.projectedByOpts.clear();
  }

  const optsKey = `${opts.limitPending ?? ''}|${opts.limitRecent ?? ''}|${opts.limitClosedRecent ?? ''}|${opts.offsetRecent ?? ''}|${opts.includeAllClosed === true ? '1' : '0'}`;
  if (!inTx) {
    const cachedProj = snap.projectedByOpts.get(optsKey);
    if (cachedProj && nowMs >= cachedProj.prevTransitionAt && nowMs < cachedProj.nextTransitionAt) {
      return cloneOwnerRailProjection(cachedProj.projection);
    }
  }
  const exposedRows = snap.allExposedRows;

  if (exposedRows.length === 0) {
    return {
      pending: [],
      recent: [],
      counts: { pending: 0, pendingNeedsReply: 0, pendingUnread: 0, recent: 0, unread: 0, totalExposed: 0 },
    };
  }

  const openRequestsByIssue = new Map<string, OwnerRailRequestSummary[]>();
  for (const entry of snap.openRequestsRaw) {
    if (entry.ibSeq !== null && entry.ibDeliverAt > entry.ibCreatedAt && entry.ibDeliverAt > nowMs) {
      continue;
    }
    const list = openRequestsByIssue.get(entry.summary.issueId);
    if (list) list.push(entry.summary);
    else openRequestsByIssue.set(entry.summary.issueId, [entry.summary]);
  }

  const { latestCloseAtByIssue, latestDeliverableAtByClosedUnreadIssue, deliverableAtByClosedUnreadIssue, ownerStateByIssue, inboxIdx } = snap;

  // Incremental indexed projection of Owner-visible inbox activity:
  // 1. Pending-eligible AI inbox seq (`max_seq`) & unseen delayed delivery timestamp (F04):
  //    strictly excludes `issue.closed`, Owner-authored, cc, quiet, and excluded synthetic kinds.
  // 2. Timeline-visible activity timestamp (`max_created_at`): preserves `issue.closed` and Owner
  //    `issue_say` / `issue.closed` so `recent` ordering reflects real timeline activity.
  const latestVisibleByIssue = new Map<
    string,
    { seq: number; createdAt: number; unseenDelayedDeliverAt: number; hasOwnerActivity: boolean }
  >();
  if (inboxIdx) {
    for (const r of exposedRows) {
      const issueId = r.id;
      const imm = inboxIdx.immediateByIssue.get(issueId);
      let hasOwnerActivity = imm?.hasOwnerActivity ?? false;
      let maxSeq = imm?.seq ?? 0;
      let maxCreatedAt = imm?.createdAt ?? 0;
      let maxUnseenDelayedDeliverAt = 0;
      const delayedSeqs = inboxIdx.delayedSeqsByIssue.get(issueId);
      if (delayedSeqs) {
        for (const dseq of delayedSeqs) {
          const d = inboxIdx.delayedBySeq.get(dseq);
          if (!d || d.deliverAt > nowMs) continue;
          hasOwnerActivity ||= d.hasOwnerActivity;
          if (d.isPendingEligibleAi) {
            if (d.seq > maxSeq) maxSeq = d.seq;
            if (
              inboxIdx.hasConsoleSeenCol &&
              (d.consoleSeenAt === null || d.consoleSeenAt < d.deliverAt) &&
              d.deliverAt > maxUnseenDelayedDeliverAt
            ) {
              maxUnseenDelayedDeliverAt = d.deliverAt;
            }
          }
          if (d.isTimelineVisible) {
            const ts = Math.max(d.createdAt, d.deliverAt);
            if (ts > maxCreatedAt) maxCreatedAt = ts;
          }
        }
      }
      if (maxSeq > 0 || maxCreatedAt > 0 || maxUnseenDelayedDeliverAt > 0 || hasOwnerActivity) {
        latestVisibleByIssue.set(issueId, {
          seq: normalizeInboxSeq(maxSeq),
          createdAt: maxCreatedAt,
          unseenDelayedDeliverAt: maxUnseenDelayedDeliverAt,
          hasOwnerActivity,
        });
      }
    }
  }

  interface DraftRailItem {
    row: CachedExposedIssueRow;
    isClosed: boolean;
    ownerExposedAt: number;
    section: 'pending' | 'recent';
    attentionKind: 'needs_reply' | 'unread' | null;
    effectiveOpenReqs: OwnerRailRequestSummary[];
    latestOpenRequestAt: number;
    latestVisibleSeq: number;
    lastReadSeq: number;
    lastReadAt: number;
    effectiveManualUnread: boolean;
    starred: boolean;
    isUnread: boolean;
    hasUnreadDeliverable: boolean;
    lastActivityAt: number;
  }

  const pendingDrafts: DraftRailItem[] = [];
  const recentDrafts: DraftRailItem[] = [];
  let pendingNeedsReply = 0;
  let pendingUnread = 0;
  let unreadCount = 0;
  let directlyExposedCount = 0;
  let directlyExposedRecentCount = 0;

  for (const row of exposedRows) {
    const isDirectlyExposed = row.owner_exposed_at !== null && row.owner_exposed_at !== undefined;
    const ownerState = ownerStateByIssue.get(row.id);
    const starred = ownerState?.starred ?? false;
    if (!isDirectlyExposed && !starred) continue;
    if (isDirectlyExposed) directlyExposedCount += 1;

    const openReqs = isDirectlyExposed ? (openRequestsByIssue.get(row.id) ?? []) : [];
    const latestCloseAt = latestCloseAtByIssue.get(row.id) ?? 0;
    const visible = latestVisibleByIssue.get(row.id);

    const lastReadSeq = ownerState?.lastReadSeq ?? 0;
    const lastReadAt = ownerState?.lastReadAt ?? 0;
    const manualUnread = isDirectlyExposed ? (ownerState?.manualUnread ?? false) : false;
    const latestVisibleSeq = visible?.seq ?? 0;
    const unseenDelayedDeliverAt = visible?.unseenDelayedDeliverAt ?? 0;
    // F04: When `console_seen_at` exists, `unseenDelayedDeliverAt > 0` already guarantees
    // `console_seen_at IS NULL OR console_seen_at < deliver_at` on a delivered delayed row.
    // When `console_seen_at` is absent on pre-migration DBs, SQL emits `0`, so `> 0` is cleanly `false`.
    const hasUnseenDelayedDelivery = isDirectlyExposed && unseenDelayedDeliverAt > 0;
    const ownerCreated = isTrustedOwnerSenderId(row.created_by);
    const isClosed = isClosedIssueStatus(row.status);
    const closedFlags = isDirectlyExposed && isClosed ? parseClosedUnreadFlags(row) : NO_CLOSED_UNREAD_FLAGS;
    // Pending eligibility: closed issues (`done`/`cancelled`) NEVER carry open
    // `needs_reply` requests, NEVER trigger `hasUnseenAiExposure` (0-message issues), and NEVER
    // resurrect pre-upgrade historical closed rows into `pending`. Only closed issues explicitly
    // marked with `meta.closedUnread` (unread AI delivery preserved across AI close) or
    // `meta.closedManualUnread` (Owner explicitly clicked "Mark Unread" on a closed issue, or
    // preserved manual unread across AI close) surface in `pending` (`attentionKind: 'unread'`)
    // until Owner reads them.
    const effectiveOpenReqs = !isDirectlyExposed || isClosed ? [] : openReqs;
    const effectiveManualUnread = isDirectlyExposed && (!isClosed || closedFlags.closedManualUnread) && manualUnread;
    const hasUnseenAiExposure =
      isDirectlyExposed && !isClosed && !ownerCreated && latestVisibleSeq === 0 && lastReadSeq === 0 && lastReadAt === 0;
    const latestDeliverableAt =
      isDirectlyExposed && isClosed && closedFlags.closedUnread
        ? (latestDeliverableAtByClosedUnreadIssue.get(row.id) ?? 0)
        : 0;
    const hasUnreadDeliverableUpdate =
      isDirectlyExposed &&
      isClosed &&
      closedFlags.closedUnread &&
      latestDeliverableAt > 0 &&
      latestDeliverableAt > lastReadAt;
    const isUnread =
      isDirectlyExposed &&
      (effectiveManualUnread ||
        ((!isClosed || closedFlags.closedUnread) &&
          (latestVisibleSeq > lastReadSeq || hasUnseenDelayedDelivery)) ||
        hasUnreadDeliverableUpdate ||
        hasUnseenAiExposure);
    if (isUnread) unreadCount += 1;

    const isNeedsReply = isDirectlyExposed && !isClosed && effectiveOpenReqs.length > 0;
    const attentionKind: 'needs_reply' | 'unread' | null = isNeedsReply
      ? 'needs_reply'
      : isUnread
        ? 'unread'
        : null;
    const isPending = attentionKind !== null;

    const latestOpenRequestAt = effectiveOpenReqs.length > 0 ? effectiveOpenReqs[0]!.createdAt : 0;
    const ownerExposedAt = isDirectlyExposed ? Number(row.owner_exposed_at) : 0;
    // P2-2: Strictly Owner-visible activity ONLY for directly-exposed issues — NEVER raw issues.updated_at
    // (perturbed by internal AI chatter). Unexposed internal starred rows fall back to updated_at.
    const lastActivityAt = Math.max(
      latestOpenRequestAt,
      visible?.createdAt ?? 0,
      latestCloseAt,
      latestDeliverableAt,
      ownerExposedAt,
      isDirectlyExposed ? 0 : Number(row.updated_at ?? 0),
      Number(row.created_at ?? 0),
    );

    const draft: DraftRailItem = {
      row,
      isClosed,
      ownerExposedAt,
      section: isPending ? 'pending' : 'recent',
      attentionKind,
      effectiveOpenReqs,
      latestOpenRequestAt,
      latestVisibleSeq,
      lastReadSeq,
      lastReadAt,
      effectiveManualUnread,
      starred,
      isUnread,
      hasUnreadDeliverable: false,
      lastActivityAt,
    };

    if (isPending) {
      pendingDrafts.push(draft);
      if (attentionKind === 'needs_reply') pendingNeedsReply += 1;
      else pendingUnread += 1;
    } else if (
      ownerCreated ||
      row.had_request ||
      (isDirectlyExposed && row.has_deliverable) ||
      visible?.hasOwnerActivity
    ) {
      recentDrafts.push(draft);
      if (isDirectlyExposed) directlyExposedRecentCount += 1;
    } else if (starred) {
      // The flag tab also reads this projection. Use its existing flag-only sentinel.
      recentDrafts.push({ ...draft, ownerExposedAt: 0 });
    }
  }

  pendingDrafts.sort(
    (a, b) =>
      Number(a.row.priority) - Number(b.row.priority) ||
      (a.attentionKind === 'needs_reply' ? 0 : 1) - (b.attentionKind === 'needs_reply' ? 0 : 1) ||
      b.lastActivityAt - a.lastActivityAt ||
      Number(b.row.num) - Number(a.row.num),
  );

  recentDrafts.sort(
    (a, b) =>
      b.lastActivityAt - a.lastActivityAt ||
      Number(b.row.num) - Number(a.row.num),
  );

  const keptPendingDrafts =
    typeof opts.limitPending === 'number' && opts.limitPending >= 0
      ? pendingDrafts.slice(0, Math.trunc(opts.limitPending))
      : pendingDrafts;

  const effectiveOffsetRecent =
    typeof opts.offsetRecent === 'number' && Number.isFinite(opts.offsetRecent) && opts.offsetRecent > 0
      ? Math.trunc(opts.offsetRecent)
      : 0;
  let keptRecentDrafts: DraftRailItem[];
  let hasMoreRecent = false;
  if (typeof opts.limitRecent === 'number' && opts.limitRecent >= 0) {
    const cap = Math.trunc(opts.limitRecent);
    keptRecentDrafts = recentDrafts.slice(effectiveOffsetRecent, effectiveOffsetRecent + cap);
    hasMoreRecent = effectiveOffsetRecent + keptRecentDrafts.length < recentDrafts.length;
  } else if (opts.includeAllClosed === true) {
    keptRecentDrafts = effectiveOffsetRecent > 0 ? recentDrafts.slice(effectiveOffsetRecent) : recentDrafts;
  } else {
    const closedCap =
      typeof opts.limitClosedRecent === 'number' && Number.isFinite(opts.limitClosedRecent) && opts.limitClosedRecent >= 0
        ? Math.trunc(opts.limitClosedRecent)
        : DEFAULT_OWNER_RAIL_CLOSED_RECENT_LIMIT;
    if (effectiveOffsetRecent > 0) {
      keptRecentDrafts = recentDrafts.slice(effectiveOffsetRecent, effectiveOffsetRecent + closedCap);
      hasMoreRecent = effectiveOffsetRecent + keptRecentDrafts.length < recentDrafts.length;
    } else {
      keptRecentDrafts = [];
      let closedKept = 0;
      for (const d of recentDrafts) {
        if (!d.isClosed || d.starred) {
          keptRecentDrafts.push(d);
        } else if (closedKept < closedCap) {
          keptRecentDrafts.push(d);
          closedKept += 1;
        } else {
          hasMoreRecent = true;
        }
      }
    }
  }

  // Resolve artifact freshness only for unread rail rows that actually have
  // deliverables. This keeps the common text-reply path indexed and avoids
  // one query per issue while matching the per-path tab read watermark.
  for (const draft of keptPendingDrafts) {
    if (!draft.isUnread || !draft.isClosed || !draft.row.has_deliverable) continue;
    const latestAt = latestDeliverableAtByClosedUnreadIssue.get(draft.row.id) ?? 0;
    const tabSeen = ownerStateByIssue.get(draft.row.id)?.tabSeen ?? {};
    const paths = deliverableAtByClosedUnreadIssue.get(draft.row.id);
    if (paths) for (const [path, at] of paths) {
      if (at > Math.max(draft.lastReadAt, tabSeen[path] ?? 0, tabSeen[path.replaceAll('\\', '/')] ?? 0)) { draft.hasUnreadDeliverable = true; break; }
    }
    if (!draft.hasUnreadDeliverable && !paths && latestAt > draft.lastReadAt) draft.hasUnreadDeliverable = true;
  }
  const unreadDeliverableIds = keptPendingDrafts
    .filter((d) => d.isUnread && !d.isClosed && d.row.has_deliverable)
    .map((d) => d.row.id);
  if (cache.hasDeliverables && unreadDeliverableIds.length > 0) {
    let unreadCutoverAt = 0;
    if (cache.stmtUnreadCutoverAt) {
      const cutRow = cache.stmtUnreadCutoverAt.get(UNREAD_CUTOVER_KEY) as { val?: string } | undefined;
      const parsedCut = Number(cutRow?.val ?? 0);
      if (Number.isFinite(parsedCut) && parsedCut > 0) unreadCutoverAt = Math.trunc(parsedCut);
    }
    const byIssue = batchLoadIssueDeliverableUpdatedAt(db, unreadDeliverableIds);
    for (const draft of keptPendingDrafts) {
      if (!draft.isUnread || !draft.row.has_deliverable) continue;
      const paths = byIssue.get(draft.row.id);
      if (!paths) continue;
      const seen = ownerStateByIssue.get(draft.row.id)?.tabSeen ?? {};
      for (const [path, at] of paths) {
        if (unreadCutoverAt > 0 && at < unreadCutoverAt) continue;
        if (at > Math.max(seen[path] ?? 0, seen[path.replaceAll('\\', '/')] ?? 0)) {
          draft.hasUnreadDeliverable = true;
          break;
        }
      }
    }
  }

  // Batch-preload full close-event summaries ONLY for kept items not yet cached on the snapshot.
  if (cache.stmtLatestCloseForIssue && latestCloseAtByIssue.size > 0) {
    const missingCloseIds: string[] = [];
    const seenMissingCloseIds = new Set<string>();
    const collectMissing = (drafts: readonly DraftRailItem[]) => {
      for (const d of drafts) {
        const id = d.row.id;
        if (
          latestCloseAtByIssue.has(id) &&
          !snap.latestCloseEventByIssue.has(id) &&
          !seenMissingCloseIds.has(id)
        ) {
          seenMissingCloseIds.add(id);
          missingCloseIds.push(id);
        }
      }
    };
    collectMissing(keptPendingDrafts);
    collectMissing(keptRecentDrafts);
    if (missingCloseIds.length > 0) {
      const batchLoaded = batchLoadLatestCloseEvents(db, missingCloseIds);
      for (const id of missingCloseIds) {
        snap.latestCloseEventByIssue.set(id, batchLoaded.get(id) ?? null);
      }
    }
  }

  // Hydrate full close-event summaries and parsed meta JSON lazily ONLY for kept items.
  const getLatestClose = (issueId: string): OwnerRailCloseSummary | null => {
    if (!latestCloseAtByIssue.has(issueId) || !cache.stmtLatestCloseForIssue) return null;
    if (snap.latestCloseEventByIssue.has(issueId)) {
      return snap.latestCloseEventByIssue.get(issueId) ?? null;
    }
    const r = cache.stmtLatestCloseForIssue.get(issueId) as
      | {
          id: number;
          issue_id: string;
          status: string;
          summary: string;
          closed_by: string;
          inbox_seq: number | null;
          created_at: number;
        }
      | undefined;
    const summary: OwnerRailCloseSummary | null = r
      ? {
          id: Number(r.id),
          issueId: r.issue_id,
          status: r.status === 'cancelled' ? 'cancelled' : 'done',
          summary: r.summary ?? '',
          closedBy: r.closed_by,
          inboxSeq: r.inbox_seq !== null && r.inbox_seq !== undefined ? Number(r.inbox_seq) : null,
          createdAt: Number(r.created_at),
        }
      : null;
    snap.latestCloseEventByIssue.set(issueId, summary);
    return summary;
  };

  const materialize = (d: DraftRailItem): OwnerRailItem => {
    const { row } = d;
    const latestClose = getLatestClose(row.id);
    const meta =
      row.parsedMeta !== undefined
        ? row.parsedMeta
        : (row.parsedMeta = parseJsonObject(row.meta ?? undefined));
    const result = resolveCanonicalIssueResult(latestClose, meta);
    return {
      id: row.id,
      num: Number(row.num),
      title: row.title,
      status: row.status,
      priority: Number(row.priority),
      assigneeId: row.assignee_id,
      deferUntil:
        row.defer_until !== null && row.defer_until !== undefined ? Number(row.defer_until) : null,
      createdBy: row.created_by,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
      ownerExposedAt: d.ownerExposedAt,
      section: d.section,
      attentionKind: d.attentionKind,
      openRequestCount: d.effectiveOpenReqs.length,
      openRequests: d.effectiveOpenReqs.length > 0 ? d.effectiveOpenReqs.map((r) => ({ ...r })) : [],
      latestOpenRequestAt: d.latestOpenRequestAt,
      latestVisibleSeq: d.latestVisibleSeq,
      lastReadSeq: d.lastReadSeq,
      lastReadAt: d.lastReadAt,
      manualUnread: d.effectiveManualUnread,
      starred: d.starred,
      isUnread: d.isUnread,
      ...(d.hasUnreadDeliverable ? { hasUnreadDeliverable: true } : {}),
      lastActivityAt: d.lastActivityAt,
      // The rail only needs the close timestamp for unread/reply reconciliation.
      // Keep the canonical result above, while avoiding a second copy of a
      // potentially multi-KB close summary and its internal actor metadata.
      latestClose: latestClose
        ? {
            id: latestClose.id,
            issueId: latestClose.issueId,
            status: latestClose.status,
            createdAt: latestClose.createdAt,
          } as OwnerRailCloseSummary
        : null,
      result,
    };
  };

  const projection: OwnerRailProjection = {
    pending: keptPendingDrafts.map(materialize),
    recent: keptRecentDrafts.map(materialize),
    counts: {
      pending: pendingDrafts.length,
      pendingNeedsReply,
      pendingUnread,
      recent: directlyExposedRecentCount,
      unread: unreadCount,
      totalExposed: directlyExposedCount,
    },
    ...(hasMoreRecent ? { hasMoreRecent: true } : {}),
  };
  if (!inTx) {
    if (snap.projectedByOpts.size >= 16) snap.projectedByOpts.clear();
    const bounds = computeOwnerRailTransitionBounds(snap, nowMs);
    snap.projectedByOpts.set(optsKey, {
      prevTransitionAt: bounds.prevTransitionAt,
      nextTransitionAt: bounds.nextTransitionAt,
      projection: cloneOwnerRailProjection(projection),
    });
  }
  return projection;
}

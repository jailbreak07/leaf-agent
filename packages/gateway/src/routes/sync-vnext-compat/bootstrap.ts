import { parseCliDispatchBlockCode } from '../../../../node/src/index.ts';
import {
  batchLoadIssueDeliverableUpdatedAt,
  batchLoadIssueDeps,
  batchLoadLatestCloseEvents,
  batchLoadOpenOwnerRequests,
  batchLoadSyncInboxFeedExtras,
  batchLoadSyncMessageMetaByIds,
  batchProjectActorRuntimeStates,
  normalizeOwnerSignal,
  parseJsonObject,
  queryAllSyncIssueDeps,
  queryBootstrapRawSnapshot,
  queryLatestIssueReceipts,
  resolveIssueCreatedBy,
  runtimeAlertDetail,
  withPinnedDbSchema,
  type WireActor,
  type WireIssue,
} from '../../../../store/src/index.ts';
import { canonicalizeDeliverablePath, type DeliverablePathNormOptions } from '../../deliverables.ts';
import type { GatewayRoStore } from '../../ro-store.ts';
import {
  EXITED_ACTOR_STATUSES,
  extractIssueArtifactTabs,
  isReleaseCanaryActorId,
  isReleaseCanaryFeedItem,
  safeParseObj,
  toCompatActor,
  toCompatIssueSummary,
  toCompatMessageFromFeed,
  type CompatFeedMessageExtras,
  type MessageMetaRow,
} from '../sync-vnext-mappers.ts';
import {
  clearSyncProjectionCache,
  getSyncMinSeq,
  sameSyncEpoch,
  snapshotSyncEpoch,
  SyncEpochChangedError,
} from './epoch-cache.ts';
import { loadActiveTurnStartedAtByActor } from './prefetch.ts';
import type { CompatOptions } from './types.ts';

export function buildCompatBootstrap(
  store: GatewayRoStore,
  opts: CompatOptions & { includeClosed?: boolean; limit?: number } = {},
): Record<string, unknown> {
  return withPinnedDbSchema(store.db, () => buildCompatBootstrapInner(store, opts));
}

function buildCompatBootstrapInner(
  store: GatewayRoStore,
  opts: CompatOptions & { includeClosed?: boolean; limit?: number } = {},
): Record<string, unknown> {
  const startEpoch = snapshotSyncEpoch(store);
  if (opts.expectedDbEpoch && startEpoch.dbEpoch !== opts.expectedDbEpoch) {
    throw new SyncEpochChangedError(startEpoch);
  }
  const baseSeq = store.getLatestSyncSeq();
  const rawSnapshot = queryBootstrapRawSnapshot(store.db, {
    includeClosed: opts.includeClosed,
    limit: opts.limit,
    actorSelectCols: store.resolveActorSelectCols(),
  });

  const actorNames = new Map<string, string>();
  for (const a of rawSnapshot.recentExitedActorNames) {
    if (isReleaseCanaryActorId(a.id)) continue;
    actorNames.set(a.id, a.name);
  }
  const visibleActors: WireActor[] = [];
  for (const a of rawSnapshot.activeActors) {
    if (isReleaseCanaryActorId(a.id)) continue;
    actorNames.set(a.id, a.name);
    if (a.kind === 'root' || !EXITED_ACTOR_STATUSES.has(a.status)) visibleActors.push(a);
  }
  const actorRuntimeStates = batchProjectActorRuntimeStates(store.db, visibleActors, undefined, {
    parseDispatchBlockCode: parseCliDispatchBlockCode,
  });
  const activeTurnStartedAtByActor = loadActiveTurnStartedAtByActor(store.db, visibleActors);
  const actors = visibleActors.map((a) =>
    toCompatActor(a, actorRuntimeStates.get(a.id) ?? null, opts.workBasis, undefined, activeTurnStartedAtByActor.get(a.id) ?? null),
  );

  const issueIdList = rawSnapshot.issueRows.map((i) => i.id);
  let blockedByByIssue: Map<string, string[]>;
  const issueDeps: Array<Record<string, unknown>> = [];
  if (!opts.includeClosed) {
    const batchedDeps = batchLoadIssueDeps(store.db, issueIdList);
    blockedByByIssue = batchedDeps.blockedByMap;
    for (const d of batchedDeps.edges) {
      issueDeps.push({
        id: `${d.blocked_by_id}->${d.issue_id}`,
        blockerId: d.blocked_by_id,
        blockedId: d.issue_id,
        kind: 'blocks' as const,
        createdAt: Number(d.created_at ?? 0),
      });
    }
  } else {
    blockedByByIssue = new Map<string, string[]>();
    for (const d of queryAllSyncIssueDeps(store.db)) {
      let list = blockedByByIssue.get(d.issue_id);
      if (!list) blockedByByIssue.set(d.issue_id, (list = []));
      if (!list.includes(d.blocked_by_id)) list.push(d.blocked_by_id);
      issueDeps.push({
        id: `${d.blocked_by_id}->${d.issue_id}`,
        blockerId: d.blocked_by_id,
        blockedId: d.issue_id,
        kind: 'blocks' as const,
        createdAt: Number(d.created_at ?? 0),
      });
    }
  }
  const rootId = rawSnapshot.activeActors.find((a) => a.kind === 'root')?.id ?? 'root';
  const { receipts: latestReceipts, hasLiveInbox } = queryLatestIssueReceipts(store.db, issueIdList, rootId);
  const ownerStates = store.batchLoadOwnerIssueState(issueIdList);
  const { latestUnreadSeqs, unseenDelayedIssues } = store.queryUnreadInfoByIssue(issueIdList);
  const openReqsByIssue = batchLoadOpenOwnerRequests(store.db, issueIdList);
  // Close summaries are only needed for closed issues, issues with legacy
  // meta.result that a canonical close event may supersede, or bodies that
  // already reference embeds. Skip the query for ordinary open issues.
  const closeCandidateIds = rawSnapshot.issueRows
    .filter(
      (row) =>
        row.status === 'done' ||
        row.status === 'cancelled' ||
        (typeof row.body === 'string' && row.body.includes('![[')) ||
        (typeof row.meta === 'string' && row.meta.includes('"result"')),
    )
    .map((row) => row.id);
  const latestCloseByIssue = closeCandidateIds.length > 0
    ? batchLoadLatestCloseEvents(store.db, closeCandidateIds)
    : new Map<string, { summary: string }>();
  const unreadCutoverAt = store.getUnreadCutoverAt();
  const normOpts: DeliverablePathNormOptions | undefined = opts.workPathAliases
    ? { aliases: opts.workPathAliases }
    : undefined;
  const deliverableAtByIssue = batchLoadIssueDeliverableUpdatedAt(store.db, issueIdList, (rawPath) =>
    canonicalizeDeliverablePath(rawPath, normOpts),
  );
  const openIssues = rawSnapshot.issueRows.map((row) => {
    const meta = row.meta && row.meta !== '{}' ? parseJsonObject(row.meta) : {};
    const issue = {
      ...row,
      num: Number(row.num),
      priority: Number(row.priority),
      created_at: Number(row.created_at),
      updated_at: Number(row.updated_at),
      owner_exposed_at: row.owner_exposed_at ?? null,
      created_by: resolveIssueCreatedBy(row.created_by, meta),
      meta,
    } as unknown as WireIssue;
    return toCompatIssueSummary(
      issue,
      extractIssueArtifactTabs(issue, deliverableAtByIssue.get(row.id), unreadCutoverAt, normOpts, latestCloseByIssue.get(row.id)),
      blockedByByIssue.get(row.id),
      latestReceipts.get(row.id),
      hasLiveInbox.has(row.id),
      ownerStates.get(row.id),
      latestUnreadSeqs.get(row.id),
      openReqsByIssue.get(row.id)?.length ?? 0,
      unseenDelayedIssues.has(row.id),
    );
  });

  let hasOlderMessages = false;
  let recentMessages: Array<Record<string, unknown>> = [];
  try {
    const recent = store.getFeed({ limit: 51, includeIssues: false, includeSteps: 'summary' }).feed.filter((item) => !isReleaseCanaryFeedItem(item));
    hasOlderMessages = recent.length > 50;
    const feedItems = recent.slice(-50);
    const inboxSeqs = feedItems
      .flatMap((it) => (it.ref?.startsWith('inbox:') ? [Number.parseInt(it.ref.slice(6), 10)] : []))
      .filter((n) => Number.isFinite(n) && n > 0);
    const histIds = feedItems
      .filter((it) => it.ref && !it.ref.startsWith('inbox:'))
      .map((it) => it.ref);
    const seenCol = store.resolveConsoleSeenCol();
    const cmids = new Map<number, string>();
    const inboxExtrasBySeq = new Map<number, CompatFeedMessageExtras>();
    const histExtrasById = new Map<string, CompatFeedMessageExtras>();
    const readTrimmed = (v: unknown): string | undefined =>
      typeof v === 'string' && v.trim() ? v.trim() : undefined;
    const extractPayloadExtras = (parsed: Record<string, unknown>): CompatFeedMessageExtras => {
      const event = readTrimmed(parsed.event);
      const severity = readTrimmed(parsed.severity);
      const payloadKind = readTrimmed(parsed.kind);
      const alert = parsed.alert === true ? true : undefined;
      const detail = runtimeAlertDetail(event, parsed.detail, parsed.reason).detail;
      const replyTo = readTrimmed(parsed.replyTo) ?? readTrimmed(parsed.reply_to);
      const turnId = readTrimmed(parsed.turnId);
      const durationMs =
        typeof parsed.durationMs === 'number' && Number.isFinite(parsed.durationMs) && parsed.durationMs >= 0
          ? parsed.durationMs
          : undefined;
      const steps = Array.isArray(parsed.steps) && parsed.steps.length > 0 ? parsed.steps : undefined;
      const status = readTrimmed(parsed.status);
      return {
        ...(event ? { event } : {}),
        ...(severity ? { severity } : {}),
        ...(detail ? { detail } : {}),
        ...(alert ? { alert } : {}),
        ...(payloadKind ? { payloadKind } : {}),
        ...(replyTo ? { replyTo } : {}),
        ...(turnId ? { turnId } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(steps ? { steps } : {}),
        ...(status ? { status } : {}),
      };
    };
    for (const r of batchLoadSyncInboxFeedExtras(store.db, inboxSeqs, seenCol)) {
      const seqNum = Number(r.seq);
      const parsed = safeParseObj(r.payload);
      const c = readTrimmed(parsed.clientMutationId);
      if (c) cmids.set(seqNum, c);
      const sig = normalizeOwnerSignal(parsed.signal);
      inboxExtrasBySeq.set(seqNum, {
        ...extractPayloadExtras(parsed),
        seenAt: r.console_seen_at !== null && r.console_seen_at !== undefined ? Number(r.console_seen_at) : null,
        ...(sig ? { signal: sig } : {}),
      });
    }
    if (histIds.length > 0) {
      for (const m of batchLoadSyncMessageMetaByIds<MessageMetaRow>(store.db, histIds)) {
        const parsed = safeParseObj(m.meta);
        const extras = extractPayloadExtras(parsed);
        if (Object.keys(extras).length > 0) histExtrasById.set(m.id, extras);
      }
    }
    recentMessages = feedItems.map((it) => {
      const inboxSeq = it.ref?.startsWith('inbox:') ? Number.parseInt(it.ref.slice(6), 10) : NaN;
      const hasInbox = Number.isFinite(inboxSeq) && inboxSeq > 0;
      const extra = hasInbox ? inboxExtrasBySeq.get(inboxSeq) : it.ref ? histExtrasById.get(it.ref) : undefined;
      return toCompatMessageFromFeed(
        it,
        actorNames,
        it.clientMutationId ?? (hasInbox ? cmids.get(inboxSeq) : undefined),
        extra,
        rootId,
      );
    });
  } catch { /* optional */ }

  const minSeq = getSyncMinSeq(store);
  const seq = Math.max(baseSeq, minSeq > 0 ? minSeq - 1 : 0);
  const endEpoch = snapshotSyncEpoch(store);
  if (!sameSyncEpoch(startEpoch, endEpoch) || (opts.expectedDbEpoch && endEpoch.dbEpoch !== opts.expectedDbEpoch)) {
    clearSyncProjectionCache(store);
    throw new SyncEpochChangedError(endEpoch);
  }
  return {
    ...endEpoch,
    minSeq,
    seq,
    serverTime: Date.now(),
    build: store.buildId || 'leaf-agent',
    actors,
    openIssues,
    hasOlderIssues: rawSnapshot.hasOlderIssues,
    issueDeps,
    recentMessages,
    hasOlderMessages,
    unreadRepliesCount: 0,
    unreadCutoverAt,
  };
}

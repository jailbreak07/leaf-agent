import { parseCliDispatchBlockCode } from '../../../../node/src/index.ts';
import {
  batchLoadIssueDeliverableUpdatedAt,
  batchLoadLatestCloseEvents,
  batchLoadOpenOwnerRequests,
  batchLoadSyncActorsByIds,
  batchLoadSyncInboxRowsBySeqs,
  batchLoadSyncIssueDepsByIds,
  batchLoadSyncIssuesByIds,
  batchLoadSyncMessageMetaByIds,
  batchProjectActorRuntimeStates,
  parseParticipants,
  queryLatestIssueReceipts,
  queryRunningTurnStartedAtByActor,
  resolveIssueCreatedBy,
  type OwnerIssueStateRecord,
  type WireActor,
  type WireActorRuntimeState,
  type WireIssue,
  type WireSyncAction,
} from '../../../../store/src/index.ts';
import { canonicalizeDeliverablePath, type DeliverablePathNormOptions } from '../../deliverables.ts';
import type { GatewayRoStore } from '../../ro-store.ts';
import {
  asObj,
  EXITED_ACTOR_STATUSES,
  INTERNAL_INBOX_KINDS,
  isReleaseCanaryActorId,
  safeParseObj,
  type InboxRow,
  type MessageMetaRow,
  type RawIssueRow,
} from '../sync-vnext-mappers.ts';
import type { SharedSyncProjectionCache, SyncEntityType, SyncHydrationCache } from './types.ts';

export function loadActiveTurnStartedAtByActor(
  db: GatewayRoStore['db'],
  actors: readonly Pick<WireActor, 'id' | 'status'>[],
): Map<string, number> {
  const candidates = actors.filter((a) => a.status === 'running' || a.status === 'idle');
  return queryRunningTurnStartedAtByActor(db, candidates.map((a) => a.id));
}

export function classifySyncEntityType(raw: WireSyncAction, origPayload: Record<string, unknown>): SyncEntityType | null {
  if (raw.entity_type === 'issue') return 'issue';
  if (raw.entity_type === 'issue_dep') return 'issueDep';
  if (raw.entity_type === 'actor') return 'actor';
  if (raw.entity_type === 'message') return 'message';
  if (raw.entity_type === 'inbox') {
    if (raw.op === 'event') return null;
    const senderId = typeof origPayload.senderId === 'string' ? origPayload.senderId : '';
    const kind = typeof origPayload.kind === 'string' ? origPayload.kind : '';
    return senderId === 'harness' || INTERNAL_INBOX_KINDS.has(kind) ? null : 'message';
  }
  return null;
}

export function makeInternalNoopAction(raw: WireSyncAction, clientMutationId?: string): Record<string, unknown> {
  return {
    seq: raw.seq,
    ts: raw.ts,
    entityType: 'message' as SyncEntityType,
    entityId: `internal:${raw.entity_type}:${raw.entity_id}`,
    op: 'delete' as const,
    // Suppressed internal sync actions advance the cursor without disclosing original payloads.
    payload: null,
    ...(clientMutationId ? { clientMutationId } : {}),
  };
}

export function isReleaseCanarySyncAction(raw: WireSyncAction, cache: SyncHydrationCache): boolean {
  if (isReleaseCanaryActorId(raw.entity_id)) return true;
  const origPayload = asObj(raw.payload);
  if (
    isReleaseCanaryActorId(origPayload.actorId) ||
    isReleaseCanaryActorId(origPayload.actor_id) ||
    isReleaseCanaryActorId(origPayload.targetActorId) ||
    isReleaseCanaryActorId(origPayload.target_actor_id) ||
    isReleaseCanaryActorId(origPayload.senderId) ||
    isReleaseCanaryActorId(origPayload.sender_id) ||
    isReleaseCanaryActorId(origPayload.to) ||
    (raw.entity_type === 'actor' && isReleaseCanaryActorId(origPayload.id))
  ) {
    return true;
  }
  if (raw.entity_type === 'inbox') {
    const seqNum = Number.parseInt(raw.entity_id.replace(/^inbox:/, ''), 10);
    const inboxRow = Number.isFinite(seqNum) ? cache.inboxRows.get(seqNum) : undefined;
    if (inboxRow && (isReleaseCanaryActorId(inboxRow.sender_id) || isReleaseCanaryActorId(inboxRow.target_actor_id))) {
      return true;
    }
  } else if (raw.entity_type === 'message') {
    const msgRow = cache.messageRows.get(raw.entity_id);
    if (msgRow && isReleaseCanaryActorId(msgRow.actor_id)) return true;
  }
  return false;
}

export function prefetchSyncBatch(
  store: GatewayRoStore,
  actions: readonly WireSyncAction[],
  normOpts?: DeliverablePathNormOptions,
  seeds?: Pick<SharedSyncProjectionCache, 'actors' | 'actorRuntimeStates'>,
): SyncHydrationCache {
  const issueIds = new Set<string>();
  const actorIds = new Set<string>();
  const inboxSeqs = new Set<number>();
  const messageIds = new Set<string>();
  const nowMs = Date.now();
  let expiresAt = Infinity;

  for (const raw of actions) {
    if (raw.entity_type === 'inbox') {
      const seqNum = Number.parseInt(raw.entity_id.replace(/^inbox:/, ''), 10);
      if (Number.isFinite(seqNum) && seqNum > 0) inboxSeqs.add(seqNum);
    } else if (raw.entity_type === 'message') {
      messageIds.add(raw.entity_id);
    }
    if (raw.op === 'delete') continue;
    const origPayload = asObj(raw.payload);
    const entityType = classifySyncEntityType(raw, origPayload);
    if (!entityType) continue;
    if (entityType === 'issue') issueIds.add(raw.entity_id);
    else if (entityType === 'actor') actorIds.add(raw.entity_id);
    else if (entityType === 'message') {
      const sId =
        (typeof origPayload.senderId === 'string' && origPayload.senderId) ||
        (typeof origPayload.actorId === 'string' && origPayload.actorId) ||
        '';
      if (sId && sId !== 'user' && sId !== 'system' && sId !== 'harness') actorIds.add(sId);
    }
  }

  const issues = new Map<string, WireIssue>();
  const blockedByByIssue = new Map<string, string[]>();
  if (issueIds.size > 0) {
    const issueIdList = Array.from(issueIds);
    const rows = batchLoadSyncIssuesByIds<RawIssueRow>(store.db, issueIdList);
    for (const r of rows) {
      const meta = safeParseObj(r.meta);
      issues.set(r.id, {
        ...r,
        num: Number(r.num),
        priority: Number(r.priority),
        created_at: Number(r.created_at),
        updated_at: Number(r.updated_at),
        owner_exposed_at: r.owner_exposed_at ?? null,
        created_by: resolveIssueCreatedBy(r.created_by, meta),
        participants: parseParticipants(r.participants),
        defer_until: r.defer_until ?? null,
        meta,
      } as unknown as WireIssue);
    }
    const depRows = batchLoadSyncIssueDepsByIds(store.db, issueIdList);
    for (const d of depRows) {
      let list = blockedByByIssue.get(d.issue_id);
      if (!list) blockedByByIssue.set(d.issue_id, (list = []));
      if (!list.includes(d.blocked_by_id)) list.push(d.blocked_by_id);
    }
  }

  const rootId = store.getRootActorId();
  const seenCol = store.resolveConsoleSeenCol();
  const inboxRows = new Map<number, InboxRow>();
  if (inboxSeqs.size > 0) {
    const rows = batchLoadSyncInboxRowsBySeqs<InboxRow>(store.db, Array.from(inboxSeqs), seenCol);
    for (const r of rows) {
      inboxRows.set(Number(r.seq), r);
      const deliverAt = Number(r.deliver_at ?? 0);
      if (Number.isFinite(deliverAt) && deliverAt > nowMs) expiresAt = Math.min(expiresAt, deliverAt);
      if (r.sender_id && r.sender_id !== 'user' && r.sender_id !== 'harness') actorIds.add(r.sender_id);
      if (r.target_actor_id && r.target_actor_id !== 'user') actorIds.add(r.target_actor_id === 'root' ? rootId : r.target_actor_id);
    }
  }

  const messageRows = new Map<string, MessageMetaRow>();
  if (messageIds.size > 0) {
    const rows = batchLoadSyncMessageMetaByIds<MessageMetaRow>(store.db, Array.from(messageIds));
    for (const r of rows) {
      messageRows.set(r.id, r);
      if (r.actor_id && r.actor_id !== 'user' && r.actor_id !== 'harness') actorIds.add(r.actor_id);
    }
  }

  const turnTraces = new Map<string, Record<string, unknown> & { steps?: unknown[]; durationMs?: number }>();
  for (const raw of actions) {
    if (raw.op === 'delete' || (raw.entity_type !== 'inbox' && raw.entity_type !== 'message')) continue;
    const seq = Number.parseInt(raw.entity_id.replace(/^inbox:/, ''), 10);
    const inbox = raw.entity_type === 'inbox' ? inboxRows.get(seq) : undefined;
    const message = raw.entity_type === 'message' ? messageRows.get(raw.entity_id) : undefined;
    if (inbox && inbox.target_actor_id !== 'user') continue;
    if (message && message.kind !== 'message') continue;
    const orig = asObj(raw.payload);
    const payload = safeParseObj(inbox?.payload ?? message?.meta ?? '');
    const turnId = payload.turnId ?? orig.turnId;
    const actor = inbox?.sender_id ?? message?.actor_id ?? orig.senderId ?? orig.actorId;
    if (typeof turnId !== 'string' || !turnId.trim() || typeof actor !== 'string') continue;
    const ref = raw.entity_type === 'inbox' && Number.isFinite(seq) ? `inbox:${seq}` : raw.entity_id;
    const about =
      (typeof inbox?.ref_id === 'string' && inbox.ref_id.trim()) ||
      (typeof payload.about === 'string' && payload.about.trim()) ||
      (typeof orig.about === 'string' && orig.about.trim()) ||
      (typeof orig.refId === 'string' && orig.refId.trim()) ||
      undefined;
    turnTraces.set(ref, {
      ref,
      seq,
      kind: 'report',
      turnId: turnId.trim(),
      from: actor === 'root' ? rootId : actor,
      at: inbox?.created_at ?? message?.created_at ?? raw.ts,
      ...(about ? { about } : {}),
    });
  }
  if (turnTraces.size) store.attachTurnSteps([...turnTraces.values()]);

  // A lone root alias must resolve even when no other action mentions the canonical ID.
  if (actorIds.has('root')) actorIds.add(rootId);
  const actors = new Map<string, WireActor>(seeds?.actors);
  const missingActorIds = Array.from(actorIds).filter((id) => !actors.has(id));
  if (missingActorIds.length > 0) {
    for (const r of batchLoadSyncActorsByIds<WireActor>(store.db, missingActorIds, store.resolveActorSelectCols())) {
      actors.set(r.id, r);
    }
  }
  const visibleActorsForRuntime = Array.from(actors.values()).filter(
    (a) => a.kind === 'root' || !EXITED_ACTOR_STATUSES.has(a.status),
  );
  const actorRuntimeStates = new Map<string, WireActorRuntimeState>(seeds?.actorRuntimeStates);
  const missingRuntimeActors = visibleActorsForRuntime.filter((a) => !actorRuntimeStates.has(a.id));
  if (missingRuntimeActors.length > 0) {
    for (const [id, state] of batchProjectActorRuntimeStates(store.db, missingRuntimeActors, undefined, {
      parseDispatchBlockCode: parseCliDispatchBlockCode,
    })) {
      actorRuntimeStates.set(id, state);
      const retryAt = Number((state as { retryAt?: unknown }).retryAt ?? 0);
      if (Number.isFinite(retryAt) && retryAt > nowMs) expiresAt = Math.min(expiresAt, retryAt);
    }
  }
  // Seeded runtime states can still carry a deadline from a prior overlapping
  // window. Include them in the same fence when no fresh actor query was needed.
  for (const state of actorRuntimeStates.values()) {
    const retryAt = Number((state as { retryAt?: unknown }).retryAt ?? 0);
    if (Number.isFinite(retryAt) && retryAt > nowMs) expiresAt = Math.min(expiresAt, retryAt);
  }

  const issueIdArr = Array.from(issueIds);
  const { receipts: latestReceipts, hasLiveInbox } = queryLatestIssueReceipts(store.db, issueIdArr, rootId);
  const ownerStates = issueIdArr.length > 0 ? store.batchLoadOwnerIssueState(issueIdArr) : new Map<string, OwnerIssueStateRecord>();
  const unreadInfo =
    issueIdArr.length > 0
      ? store.queryUnreadInfoByIssue(issueIdArr)
      : { latestUnreadSeqs: new Map<string, number>(), unseenDelayedIssues: new Set<string>() };
  const latestUnreadSeqs = unreadInfo.latestUnreadSeqs;
  const unseenDelayedIssues = unreadInfo.unseenDelayedIssues;
  const openReqsByIssue = issueIdArr.length > 0 ? batchLoadOpenOwnerRequests(store.db, issueIdArr) : new Map();
  const latestCloseByIssue = issueIdArr.length > 0 ? batchLoadLatestCloseEvents(store.db, issueIdArr) : new Map();
  const unreadCutoverAt = store.getUnreadCutoverAt();
  const deliverableAtByIssue =
    issueIdArr.length > 0
      ? batchLoadIssueDeliverableUpdatedAt(store.db, issueIdArr, (rawPath) =>
          canonicalizeDeliverablePath(rawPath, normOpts),
        )
      : new Map<string, Map<string, number>>();
  const activeTurnStartedAtByActor = loadActiveTurnStartedAtByActor(store.db, visibleActorsForRuntime);
  return {
    issues,
    actors,
    issueSummaryById: new Map(),
    actorRuntimeStates,
    activeTurnStartedAtByActor,
    blockedByByIssue,
    inboxRows,
    messageRows,
    turnTraces,
    latestReceipts,
    hasLiveInbox,
    rootId,
    ownerStates,
    latestUnreadSeqs,
    unseenDelayedIssues,
    openReqsByIssue,
    latestCloseByIssue,
    deliverableAtByIssue,
    unreadCutoverAt,
    normOpts,
    expiresAt,
  };
}

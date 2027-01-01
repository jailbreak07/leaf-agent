import { isOwnerInboxMessage } from '../../../../platform/src/index.ts';
import {
  buildInboxReceipt,
  classifySystemFeedItem,
  compactReportSteps,
  extractFeedText,
  INBOX_SEQ_BASE,
  isSystemAlertEvent,
  isSystemAlertKind,
  normalizeInboxSeq,
  normalizeOwnerSignal,
  parseTabSeenJson,
  runtimeAlertDetail,
  type WireReceipt,
  type WireSyncAction,
} from '../../../../store/src/index.ts';
import {
  asObj,
  EXITED_ACTOR_STATUSES,
  extractIssueArtifactTabs,
  INTERNAL_INBOX_KINDS,
  messageThreadId,
  resolveCompatMessageSenderAndRole,
  resolveIssueClosedCompatSender,
  safeParseObj,
  toCompatActor,
  toCompatIssueSummary,
  type InboxRow,
} from '../sync-vnext-mappers.ts';
import { classifySyncEntityType, makeInternalNoopAction } from './prefetch.ts';
import type { SyncEntityType, SyncHydrationCache } from './types.ts';

function hydrateSyncPayload(
  cache: SyncHydrationCache,
  entityType: SyncEntityType,
  raw: WireSyncAction,
  origPayload: Record<string, unknown>,
): { entityId: string; op: 'upsert' | 'delete'; payload: unknown; clientMutationId?: string; internalNoop?: boolean } {
  // Adds and removals must use the same edge ID as bootstrap, including history tombstones.
  if (entityType === 'issueDep') {
    const blockedId = typeof origPayload.issueId === 'string' ? origPayload.issueId : raw.entity_id.split(':')[0] ?? raw.entity_id;
    const blockerId = typeof origPayload.blockedById === 'string' ? origPayload.blockedById : raw.entity_id.split(':')[1] ?? '';
    const depId = blockerId ? `${blockerId}->${blockedId}` : raw.entity_id;
    if (raw.op === 'delete') return { entityId: depId, op: 'delete', payload: null };
    return { entityId: depId, op: 'upsert', payload: { id: depId, blockerId, blockedId, kind: 'blocks', createdAt: raw.ts } };
  }
  if (raw.op === 'delete') {
    const entityId = raw.entity_type === 'inbox' && /^\d+$/.test(raw.entity_id)
      ? `inbox:${raw.entity_id}` : raw.entity_id;
    return { entityId, op: 'delete', payload: typeof origPayload.reason === 'string' ? { reason: origPayload.reason } : null };
  }
  if (entityType === 'issue') {
    const isOwnerStateEvent = raw.op === 'event' && origPayload.op === 'issue_owner_state';
    const issue = cache.issues.get(raw.entity_id);
    if (issue) {
      let ownerState = cache.ownerStates.get(issue.id);
      const canCacheSummary = Boolean(ownerState) || !isOwnerStateEvent;
      if (canCacheSummary) {
        let cachedSummary = cache.issueSummaryById.get(issue.id);
        if (!cachedSummary) {
          cachedSummary = toCompatIssueSummary(
            issue,
            extractIssueArtifactTabs(issue, cache.deliverableAtByIssue.get(issue.id), cache.unreadCutoverAt, cache.normOpts, cache.latestCloseByIssue.get(issue.id)),
            cache.blockedByByIssue.get(issue.id),
            cache.latestReceipts.get(issue.id),
            cache.hasLiveInbox.has(issue.id),
            ownerState,
            cache.latestUnreadSeqs.get(issue.id),
            cache.openReqsByIssue.get(issue.id)?.length ?? 0,
            cache.unseenDelayedIssues.has(issue.id),
          );
          cache.issueSummaryById.set(issue.id, cachedSummary);
        }
        return { entityId: issue.id, op: 'upsert', payload: cachedSummary };
      }
      if (!ownerState && isOwnerStateEvent) {
        ownerState = {
          issueId: issue.id,
          lastReadSeq: typeof origPayload.lastReadSeq === 'number' ? normalizeInboxSeq(origPayload.lastReadSeq) : 0,
          lastReadAt: typeof origPayload.lastReadAt === 'number' ? Math.trunc(origPayload.lastReadAt) : 0,
          manualUnread: origPayload.manualUnread === true,
          starred: origPayload.starred === true,
          tabSeen: parseTabSeenJson(
            origPayload.tabSeen && typeof origPayload.tabSeen === 'object'
              ? JSON.stringify(origPayload.tabSeen)
              : null,
          ),
          updatedAt: typeof origPayload.updatedAt === 'number' ? Math.trunc(origPayload.updatedAt) : raw.ts,
        };
      }
      return {
        entityId: issue.id,
        op: 'upsert',
        payload: toCompatIssueSummary(
          issue,
          extractIssueArtifactTabs(issue, cache.deliverableAtByIssue.get(issue.id), cache.unreadCutoverAt, cache.normOpts, cache.latestCloseByIssue.get(issue.id)),
          cache.blockedByByIssue.get(issue.id),
          cache.latestReceipts.get(issue.id),
          cache.hasLiveInbox.has(issue.id),
          ownerState,
          cache.latestUnreadSeqs.get(issue.id),
          cache.openReqsByIssue.get(issue.id)?.length ?? 0,
          cache.unseenDelayedIssues.has(issue.id),
        ),
      };
    }
    if (isOwnerStateEvent) {
      return { entityId: raw.entity_id, op: 'delete', payload: null, internalNoop: true };
    }
    return {
      entityId: raw.entity_id,
      op: 'upsert',
      payload: {
        id: raw.entity_id,
        title: typeof origPayload.title === 'string' ? origPayload.title : raw.entity_id,
        status: typeof origPayload.status === 'string' ? origPayload.status : 'todo',
        state: typeof origPayload.status === 'string' ? origPayload.status : 'todo',
        priority: typeof origPayload.priority === 'number' ? origPayload.priority : 2,
        projectId: typeof origPayload.projectId === 'string' ? origPayload.projectId : null,
        assigneeId: typeof origPayload.assigneeId === 'string' ? origPayload.assigneeId : null,
        parentId: typeof origPayload.parentId === 'string' ? origPayload.parentId : null,
        updatedAt: raw.ts,
        bodyPreview: '',
        hasArtifacts: false,
        artifactCount: 0,
        artifactTabs: [],
        meta: {},
        latestReceipt: null,
        ...origPayload,
      },
    };
  }
  if (entityType === 'actor') {
    const actor = cache.actors.get(raw.entity_id);
    if (actor) {
      if (actor.kind !== 'root' && EXITED_ACTOR_STATUSES.has(actor.status)) {
        return { entityId: actor.id, op: 'delete', payload: null };
      }
      const projectedState = cache.actorRuntimeStates.get(actor.id) ?? null;
      return {
        entityId: actor.id,
        op: 'upsert',
        payload: toCompatActor(actor, projectedState, cache.workBasis, origPayload, cache.activeTurnStartedAtByActor.get(actor.id) ?? null),
      };
    }
    const fallbackKind = typeof origPayload.kind === 'string' ? origPayload.kind : 'worker';
    const fallbackStatus = typeof origPayload.status === 'string' ? origPayload.status : 'idle';
    if (fallbackKind !== 'root' && EXITED_ACTOR_STATUSES.has(fallbackStatus)) {
      return { entityId: raw.entity_id, op: 'delete', payload: null };
    }
    return {
      entityId: raw.entity_id,
      op: 'upsert',
      payload: {
        id: raw.entity_id,
        name: typeof origPayload.name === 'string' ? origPayload.name : raw.entity_id,
        kind: fallbackKind,
        status: fallbackStatus,
        parentId: null,
        projectId: null,
        issueId: null,
        model: null,
        workDir: null,
        budgetCents: null,
        spentCents: 0,
        updatedAt: raw.ts,
        ...origPayload,
      },
    };
  }

  let rowPayload: Record<string, unknown> = {};
  let senderId = (typeof origPayload.senderId === 'string' && origPayload.senderId) || (typeof origPayload.actorId === 'string' && origPayload.actorId) || 'system';
  let kind = typeof origPayload.kind === 'string' ? origPayload.kind : '';
  let refId: string | null = typeof origPayload.refId === 'string' ? origPayload.refId : null;
  let createdAt = raw.ts;
  let entityId = raw.entity_id;

  let inboxRowForReceipt: InboxRow | undefined;
  let targetActorId: string | undefined;
  let feedSeq: number | undefined;
  if (raw.entity_type === 'inbox') {
    const seqNum = Number.parseInt(raw.entity_id.replace(/^inbox:/, ''), 10);
    entityId = Number.isFinite(seqNum) ? `inbox:${seqNum}` : raw.entity_id;
    if (Number.isFinite(seqNum) && seqNum > 0) feedSeq = INBOX_SEQ_BASE + seqNum;
    const inboxRow = Number.isFinite(seqNum) ? cache.inboxRows.get(seqNum) : undefined;
    inboxRowForReceipt = inboxRow;
    if (inboxRow) {
      senderId = inboxRow.sender_id || senderId;
      kind = inboxRow.kind || kind;
      refId = inboxRow.ref_id ?? refId;
      createdAt = Number(inboxRow.created_at ?? raw.ts);
      rowPayload = safeParseObj(inboxRow.payload);
      // F03: Suppress future-scheduled (`deliver_at > now`) and pre-due-cancelled inbox rows from `/api/sync`.
      const nowMs = Date.now();
      const deliverAt = Number(inboxRow.deliver_at ?? inboxRow.created_at ?? 0);
      const drainedAt = inboxRow.drained_at !== null && inboxRow.drained_at !== undefined ? Number(inboxRow.drained_at) : null;
      const schedObj = asObj(rowPayload._schedule);
      const isUndeliveredOrCancelled =
        (deliverAt > createdAt && deliverAt > nowMs) ||
        (drainedAt !== null && drainedAt < deliverAt) ||
        rowPayload.cancelled === true || rowPayload.cancelled === 1 ||
        schedObj.cancelled === true || schedObj.cancelled === 1;
      if (isUndeliveredOrCancelled) {
        return { entityId, op: 'delete', payload: null, internalNoop: true };
      }
    } else if (Number.isFinite(seqNum) && seqNum > 0) {
      // Deleted inbox row (e.g. dedup-superseded before delivery): never emit stale upsert body.
      return { entityId, op: 'delete', payload: null, internalNoop: true };
    }
    targetActorId = inboxRow?.target_actor_id ?? (typeof origPayload.targetActorId === 'string' ? origPayload.targetActorId : '');
    const isFeedInbox =
      rowPayload.cc !== true && rowPayload.cc !== 1 &&
      origPayload.cc !== true && origPayload.cc !== 1 &&
      (isOwnerInboxMessage({ senderId, kind }) ||
        (targetActorId === 'user' && !INTERNAL_INBOX_KINDS.has(kind)));
    if (!isFeedInbox) return { entityId, op: 'delete', payload: null, internalNoop: true };
  } else {
    if (Number.isFinite(raw.seq) && raw.seq > 0) feedSeq = raw.seq;
    const msgRow = cache.messageRows.get(raw.entity_id);
    if (msgRow) {
      senderId = msgRow.actor_id || senderId;
      kind = msgRow.kind || kind;
      createdAt = Number(msgRow.created_at ?? raw.ts);
      rowPayload = { ...safeParseObj(msgRow.meta), summary: msgRow.summary };
    }
    const actorKind = cache.actors.get(senderId)?.kind;
    const isUserMsg = kind === 'say'
      || (kind === 'input' && (actorKind === 'root' || senderId === 'root' || senderId === cache.rootId))
      || (kind === 'message' && ((rowPayload.to ?? origPayload.to) === 'user' || (rowPayload.kind ?? origPayload.kind) === 'report'));
    if (!isUserMsg) return { entityId, op: 'delete', payload: null, internalNoop: true };
  }

  if (senderId === 'harness' || INTERNAL_INBOX_KINDS.has(kind)) {
    return { entityId, op: 'delete', payload: null, internalNoop: true };
  }
  const rowText = extractFeedText(rowPayload);
  const origText = extractFeedText(origPayload);
  const text = rowText.trim() ? rowText : origText.trim() ? origText : rowText || origText;
  const isIssueClosedEvent = kind === 'issue.closed';
  if (!text.trim() && !isIssueClosedEvent) return { entityId, op: 'delete', payload: null, internalNoop: true };

  const readTrimmedStr = (v: unknown): string | undefined =>
    typeof v === 'string' && v.trim() ? v.trim() : undefined;
  const clientMutationId =
    readTrimmedStr(rowPayload.clientMutationId) ??
    readTrimmedStr(origPayload.clientMutationId);
  const aboutIssueId =
    readTrimmedStr(rowPayload.about) ??
    readTrimmedStr(origPayload.about);
  const normalizeIssueRef = (v: string | undefined): string | null =>
    v ? (/^I\d+$/i.test(v) ? v.toUpperCase() : v) : null;
  const issueId =
    normalizeIssueRef(readTrimmedStr(rowPayload.issueId)) ??
    normalizeIssueRef(readTrimmedStr(origPayload.issueId)) ??
    (refId && /^I\d+$/i.test(refId) ? refId.toUpperCase() : null) ??
    (aboutIssueId && /^I\d+$/i.test(aboutIssueId) ? aboutIssueId.toUpperCase() : null);
  const rowEvent =
    readTrimmedStr(rowPayload.event) ??
    readTrimmedStr(origPayload.event);
  const isAlertKind =
    !isIssueClosedEvent &&
    (isSystemAlertKind(kind) ||
      isSystemAlertKind(rowPayload.kind) ||
      rowPayload.alert === true ||
      isSystemAlertEvent(rowEvent));
  const baseSysKind = isIssueClosedEvent
    ? null
    : classifySystemFeedItem(
        text,
        rowEvent && !rowPayload.event ? { ...rowPayload, event: rowEvent } : rowPayload,
        senderId,
        kind,
      );
  const sysKind = isIssueClosedEvent ? null : isAlertKind ? 'alert' : baseSysKind;
  const isOwnerMsg = !sysKind && !isIssueClosedEvent && isOwnerInboxMessage({ senderId, kind });
  const canonicalSenderId = senderId === 'root' && cache.rootId ? cache.rootId : senderId;
  const resolvedSender = isIssueClosedEvent
    ? resolveIssueClosedCompatSender(senderId, (id) => cache.actors.get(id)?.name, cache.rootId)
    : {
        senderId: sysKind ?? (isOwnerMsg ? 'user' : canonicalSenderId),
        ...resolveCompatMessageSenderAndRole(
          sysKind,
          isOwnerMsg,
          sysKind ?? (isOwnerMsg ? 'user' : canonicalSenderId),
          (id) => cache.actors.get(id)?.name,
        ),
      };
  const { senderId: effSenderId, senderName, role } = resolvedSender;

  const replyTo =
    readTrimmedStr(rowPayload.replyTo) ??
    readTrimmedStr(rowPayload.reply_to) ??
    readTrimmedStr(origPayload.replyTo) ??
    readTrimmedStr(origPayload.reply_to);
  const turnId = readTrimmedStr(rowPayload.turnId) ?? readTrimmedStr(origPayload.turnId);
  const rawDurationMs = rowPayload.durationMs ?? origPayload.durationMs;
  const durationMs =
    typeof rawDurationMs === 'number' && Number.isFinite(rawDurationMs) && rawDurationMs >= 0
      ? rawDurationMs
      : undefined;
  const joinedTurn = (!isOwnerMsg && !sysKind && !isIssueClosedEvent && turnId)
    ? cache.turnTraces.get(entityId)
    : undefined;
  const steps = Array.isArray(rowPayload.steps)
    ? rowPayload.steps
    : joinedTurn?.steps;
  const severity =
    readTrimmedStr(rowPayload.severity) ??
    readTrimmedStr(origPayload.severity);
  const closeStatus =
    isIssueClosedEvent
      ? (readTrimmedStr(rowPayload.status) ?? readTrimmedStr(origPayload.status))
      : undefined;
  const msgMetaObj: Record<string, unknown> = {
    ...(isAlertKind ? { kind: 'alert', ...runtimeAlertDetail(rowEvent, rowPayload.detail, rowPayload.reason) } : {}),
    ...(closeStatus ? { status: closeStatus } : {}),
    ...(rowEvent ? { event: rowEvent } : {}),
    ...(replyTo ? { replyTo } : {}),
    ...(severity ? { severity } : {}),
    ...(turnId ? { turnId } : {}),
    ...(durationMs !== undefined ? { durationMs } : joinedTurn?.durationMs !== undefined ? { durationMs: joinedTurn.durationMs } : {}),
    ...(steps ? { steps } : joinedTurn?.stepSummary ? { stepSummary: joinedTurn.stepSummary } : {}),
  };
  if (!isOwnerMsg && !sysKind && !isIssueClosedEvent) compactReportSteps(msgMetaObj, entityId);
  const msgMeta = Object.keys(msgMetaObj).length > 0 ? msgMetaObj : undefined;
  let receipt: WireReceipt | undefined;
  if (isOwnerMsg && raw.entity_type === 'inbox' && inboxRowForReceipt) {
    const tid = inboxRowForReceipt.target_actor_id === 'root' ? cache.rootId : inboxRowForReceipt.target_actor_id;
    receipt = buildInboxReceipt(inboxRowForReceipt, cache.actors.get(tid), cache.rootId);
  }
  const seenAt =
    raw.entity_type === 'inbox' && inboxRowForReceipt
      ? inboxRowForReceipt.console_seen_at !== null && inboxRowForReceipt.console_seen_at !== undefined
        ? Number(inboxRowForReceipt.console_seen_at)
        : null
      : undefined;
  const signal =
    normalizeOwnerSignal(rowPayload.signal) ??
    normalizeOwnerSignal(origPayload.signal) ??
    undefined;
  return {
    entityId,
    op: 'upsert',
    clientMutationId,
    payload: {
      id: entityId,
      ...(feedSeq !== undefined ? { seq: feedSeq } : {}),
      threadId: messageThreadId(issueId, targetActorId, cache.rootId),
      issueId,
      senderId: effSenderId,
      senderName,
      role,
      ...(sysKind ? { kind: sysKind } : isIssueClosedEvent ? { kind: 'issue.closed' } : {}),
      text,
      createdAt,
      ...(seenAt !== undefined ? { seenAt } : {}),
      ...(signal ? { signal } : {}),
      ...(receipt ? { receipt } : {}),
      ...(clientMutationId ? { clientMutationId } : {}),
      ...(msgMeta ? { meta: msgMeta } : {}),
    },
  };
}

export function toCompatSyncActionWithCache(cache: SyncHydrationCache, raw: WireSyncAction): Record<string, unknown> {
  const origPayload = asObj(raw.payload);
  let clientMutationId =
    typeof origPayload.clientMutationId === 'string' && origPayload.clientMutationId
      ? origPayload.clientMutationId
      : undefined;
  const entityType = classifySyncEntityType(raw, origPayload);
  if (!entityType) return makeInternalNoopAction(raw, clientMutationId);

  const hydrated = hydrateSyncPayload(cache, entityType, raw, origPayload);
  if (hydrated.internalNoop) return makeInternalNoopAction(raw, hydrated.clientMutationId ?? clientMutationId);
  clientMutationId = hydrated.clientMutationId ?? clientMutationId;
  return {
    seq: raw.seq,
    ts: raw.ts,
    entityType,
    entityId: hydrated.entityId,
    op: hydrated.op,
    payload: hydrated.payload,
    ...(clientMutationId ? { clientMutationId } : {}),
  };
}

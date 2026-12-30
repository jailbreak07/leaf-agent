import { isClosedIssueStatus } from '../issue-status.ts';
import type { DecodedIssueRecord, DecodedSyncAction } from '../record-helpers.ts';

const MEANINGFUL_ISSUE_SYNC_KEYS = new Set([
  'status', 'stage', 'assignee', 'assignee_id', 'assigneeId', 'title', 'priority',
  'need', 'minutes', 'due', 'parent', 'parent_id', 'parentId', 'blockedBy', 'why', 'reason',
  'startsApprovalRound', 'decision', 'action', 'approved', 'rejected', 'approval',
  'deferUntil', 'defer_until', 'workerId', 'workerName',
  'result',
  'body', 'note', 'closeReason', 'participants', 'snooze', 'rating',
]);
const EXPLICIT_HISTORY_KEYS = [
  'why', 'reason', 'decision', 'action', 'approved', 'rejected', 'workerId', 'workerName', 'result',
] as const;
const DIFF_HISTORY_KEYS = [
  'status', 'stage', 'assignee', 'title', 'priority', 'need', 'minutes', 'due', 'parent',
  'body', 'note', 'deferUntil', 'defer_until',
  'closeReason', 'participants', 'snooze', 'rating', 'blockedBy',
] as const;

export interface RoIssueEvent {
  type: string;
  at: number;
  by: string;
  assignee?: string;
  stage?: string;
  title?: string;
  no?: number;
  note?: string;
  need?: string;
  minutes?: number;
  priorityFloor?: unknown;
  sources: string[];
  [key: string]: unknown;
}

export interface IssueHistoryCloseEvent {
  id?: number;
  status?: string;
  closedBy?: string;
  inboxSeq?: number | null;
  createdAt?: number;
}

function histValEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a && b && typeof a === 'object' && typeof b === 'object') return JSON.stringify(a) === JSON.stringify(b);
  return false;
}

function shouldKeepIssueSyncAction(action: DecodedSyncAction): boolean {
  const p = action.payload && typeof action.payload === 'object' && !Array.isArray(action.payload)
    ? (action.payload as Record<string, unknown>) : {};
  if (action.op === 'touch' || action.op === 'event' || p.touchOnly === true) return false;
  if (
    action.op === 'create' || action.op === 'close' || action.op === 'reopen' ||
    isClosedIssueStatus(typeof p.status === 'string' ? p.status : '') ||
    (action.op !== 'upsert' && action.op !== 'update')
  ) return true;
  return Object.keys(p).some((k) => MEANINGFUL_ISSUE_SYNC_KEYS.has(k) && p[k] !== undefined);
}

function isRedundantUpdatedHistoryEvent(ev: RoIssueEvent, prev: RoIssueEvent): boolean {
  if (ev.touchOnly === true) return true;
  if (ev.type !== 'updated') return false;
  if (ev.startsApprovalRound === true) return false;
  if (EXPLICIT_HISTORY_KEYS.some((k) => ev[k] !== undefined && ev[k] !== null && ev[k] !== '')) return false;
  if (DIFF_HISTORY_KEYS.some((k) => ev[k] !== undefined && !histValEqual(ev[k], prev[k]))) return false;
  return true;
}

function pickStr(...vals: unknown[]): string | undefined {
  for (const v of vals) if (typeof v === 'string' && v.trim()) return v.trim();
  return undefined;
}

export function buildIssueHistory(
  issue: Pick<DecodedIssueRecord, 'id' | 'num' | 'title' | 'priority' | 'assignee_id' | 'parent_id' | 'created_at'>,
  meta: Record<string, unknown>,
  rawSyncHistory: readonly DecodedSyncAction[],
  opts: {
    rootId: string;
    metaNote: string;
    createdBy: string;
    updatedBy: string;
    defaultStage: string;
    blockedBy: readonly string[];
    closeEvents?: readonly IssueHistoryCloseEvent[];
  },
): RoIssueEvent[] {
  const { rootId, metaNote, createdBy, updatedBy, defaultStage, blockedBy, closeEvents } = opts;

  const closeById = new Map<number, string>();
  const closeByInboxSeq = new Map<number, string>();
  const closeEventsList = closeEvents ? [...closeEvents] : [];
  for (const ce of closeEventsList) {
    const actor = pickStr(ce.closedBy);
    if (!actor) continue;
    if (typeof ce.id === 'number' && Number.isFinite(ce.id)) closeById.set(ce.id, actor);
    if (typeof ce.inboxSeq === 'number' && Number.isFinite(ce.inboxSeq)) closeByInboxSeq.set(ce.inboxSeq, actor);
  }

  const resolveCloseEventActor = (
    p: Record<string, unknown>,
    ts: number,
    payloadStatus: string,
  ): string | undefined => {
    const closeId = typeof p.closeEventId === 'number' && Number.isFinite(p.closeEventId)
      ? p.closeEventId
      : typeof p.close_event_id === 'number' && Number.isFinite(p.close_event_id)
        ? p.close_event_id
        : undefined;
    if (closeId !== undefined && closeById.has(closeId)) return closeById.get(closeId);
    const closeInboxSeq = typeof p.closeInboxSeq === 'number' && Number.isFinite(p.closeInboxSeq)
      ? p.closeInboxSeq
      : typeof p.close_inbox_seq === 'number' && Number.isFinite(p.close_inbox_seq)
        ? p.close_inbox_seq
        : undefined;
    if (closeInboxSeq !== undefined && closeByInboxSeq.has(closeInboxSeq)) return closeByInboxSeq.get(closeInboxSeq);
    if (closeEventsList.length === 0) return undefined;
    const byTsAndStatus = closeEventsList.find(
      (ce) => ce.createdAt === ts && (!payloadStatus || ce.status === payloadStatus) && pickStr(ce.closedBy),
    );
    if (byTsAndStatus) return pickStr(byTsAndStatus.closedBy);
    const byTs = closeEventsList.find((ce) => ce.createdAt === ts && pickStr(ce.closedBy));
    return byTs ? pickStr(byTs.closedBy) : undefined;
  };

  const mapSyncActionToEvent = (
    action: DecodedSyncAction,
    isFirst: boolean,
    prevClosed: boolean,
  ): { event: RoIssueEvent; nextClosed: boolean } => {
    const p = action.payload && typeof action.payload === 'object' && !Array.isArray(action.payload)
      ? (action.payload as Record<string, unknown>) : {};
    const payloadStatus = typeof p.status === 'string' ? p.status.trim() : '';
    const payloadAction = typeof p.action === 'string' ? p.action.trim().toLowerCase() : '';
    const isClosedPayload = isClosedIssueStatus(payloadStatus);
    const explicitType =
      action.op === 'create' || payloadAction === 'create' ? 'created'
        : action.op === 'close' || payloadAction === 'close' ? 'closed'
          : action.op === 'reopen' || payloadAction === 'reopen' ? 'reopened'
            : payloadAction === 'update' ? 'updated'
              : null;
    const eventType =
      explicitType
      ?? (isFirst ? 'created'
        : isClosedPayload ? 'closed'
          : prevClosed && payloadStatus.length > 0 && !isClosedPayload && (action.op === 'upsert' || action.op === 'update')
            ? 'reopened'
            : action.op === 'update' || action.op === 'upsert' ? 'updated'
              : action.op || 'updated');
    const explicitBy = pickStr(p.by, p.actor_id);
    const eventBy =
      explicitBy
      ?? (eventType === 'created'
        ? pickStr(p.createdBy, p.created_by) ?? createdBy
        : eventType === 'closed'
          ? pickStr(p.closedBy, p.closed_by) ?? resolveCloseEventActor(p, action.ts, payloadStatus) ?? updatedBy
          : updatedBy);
    const evNeed = typeof p.need === 'string' ? p.need : isFirst && typeof meta.need === 'string' ? meta.need : undefined;
    const evMinutes = typeof p.minutes === 'number' ? p.minutes : isFirst && typeof meta.minutes === 'number' ? meta.minutes : undefined;
    const evPriorityFloor = p.priorityFloor !== undefined ? p.priorityFloor : isFirst ? meta.priorityFloor : undefined;
    const evBlockedBy = Array.isArray(p.blockedBy) ? p.blockedBy : isFirst && blockedBy.length > 0 ? blockedBy : undefined;
    const evDue = p.due ?? (isFirst ? meta.due : undefined);
    const evParent = pickStr(p.parent_id, p.parent, isFirst ? issue.parent_id : undefined);
    const evPriority = p.priority ?? (isFirst ? issue.priority : undefined);
    const evWhy = pickStr(p.why, p.reason);
    const nextClosed =
      eventType === 'closed' ? true
        : eventType === 'reopened' ? false
          : payloadStatus ? isClosedPayload
            : prevClosed;
    return {
      nextClosed,
      event: {
        type: eventType,
        at: action.ts,
        by: eventBy,
        assignee: pickStr(p.assignee_id, p.assigneeId, p.assignee) ?? issue.assignee_id ?? rootId,
        stage: pickStr(p.stage, p.status) ?? defaultStage,
        title: pickStr(p.title) ?? issue.title,
        no: issue.num,
        note: metaNote,
        ...(evNeed !== undefined ? { need: evNeed } : {}),
        ...(evMinutes !== undefined ? { minutes: evMinutes } : {}),
        ...(evPriorityFloor !== undefined ? { priorityFloor: evPriorityFloor } : {}),
        ...(evBlockedBy !== undefined ? { blockedBy: evBlockedBy } : {}),
        ...(evDue !== undefined && evDue !== null ? { due: evDue } : {}),
        ...(evParent !== undefined ? { parent: evParent } : {}),
        ...(evPriority !== undefined && evPriority !== null ? { priority: evPriority } : {}),
        ...(typeof p.startsApprovalRound === 'boolean' ? { startsApprovalRound: p.startsApprovalRound } : {}),
        ...(p.decision !== undefined ? { decision: p.decision } : {}),
        ...(p.approved !== undefined ? { approved: p.approved } : {}),
        ...(p.rejected !== undefined ? { rejected: p.rejected } : {}),
        ...(p.approval !== undefined ? { approval: p.approval } : {}),
        ...(p.result !== undefined ? { result: p.result } : {}),
        ...(typeof p.reason === 'string' && p.reason.trim() ? { reason: p.reason.trim() } : {}),
        ...(evWhy !== undefined ? { why: evWhy } : {}),
        sources: [],
      },
    };
  };

  if (Array.isArray(meta.history) && meta.history.length > 0) {
    const history: RoIssueEvent[] = [];
    let lastMigratedAt = 0;
    for (const rawEv of meta.history) {
      if (!rawEv || typeof rawEv !== 'object' || Array.isArray(rawEv)) continue;
      const ev = rawEv as Record<string, unknown>;
      const at = typeof ev.at === 'number' && Number.isFinite(ev.at) ? ev.at : issue.created_at;
      if (at > lastMigratedAt) lastMigratedAt = at;
      if (ev.touchOnly === true) continue;
      const item: RoIssueEvent = {
        ...ev,
        type: typeof ev.type === 'string' && ev.type ? ev.type : 'updated',
        at,
        by: typeof ev.by === 'string' && ev.by ? ev.by : createdBy,
        sources: [],
      };
      if (history.length > 0 && isRedundantUpdatedHistoryEvent(item, history[history.length - 1]!)) continue;
      history.push(item);
    }
    const lastMigrated = history[history.length - 1];
    let prevClosed = Boolean(
      lastMigrated && (
        lastMigrated.type === 'closed' ||
        isClosedIssueStatus(typeof lastMigrated.stage === 'string' ? lastMigrated.stage : '')
      ),
    );
    for (const action of rawSyncHistory) {
      if (action.ts > lastMigratedAt && shouldKeepIssueSyncAction(action)) {
        const mapped = mapSyncActionToEvent(action, false, prevClosed);
        prevClosed = mapped.nextClosed;
        history.push(mapped.event);
      }
    }
    return history;
  }

  const keptSync = rawSyncHistory.filter((action) => shouldKeepIssueSyncAction(action));
  if (keptSync.length > 0) {
    const history: RoIssueEvent[] = [];
    let prevClosed = false;
    for (let idx = 0; idx < keptSync.length; idx += 1) {
      const mapped = mapSyncActionToEvent(keptSync[idx]!, idx === 0, prevClosed);
      prevClosed = mapped.nextClosed;
      history.push(mapped.event);
    }
    return history;
  }

  return [
    {
      type: 'created',
      at: issue.created_at,
      by: createdBy,
      assignee: issue.assignee_id ?? rootId,
      stage: defaultStage,
      title: issue.title,
      no: issue.num,
      note: metaNote,
      ...(typeof meta.need === 'string' ? { need: meta.need } : {}),
      ...(typeof meta.minutes === 'number' ? { minutes: meta.minutes } : {}),
      ...(meta.priorityFloor !== undefined ? { priorityFloor: meta.priorityFloor } : {}),
      ...(blockedBy.length > 0 ? { blockedBy: [...blockedBy] } : {}),
      ...(meta.due !== undefined && meta.due !== null ? { due: meta.due } : {}),
      ...(issue.parent_id ? { parent: issue.parent_id } : {}),
      priority: issue.priority,
      ...(typeof meta.startsApprovalRound === 'boolean' ? { startsApprovalRound: meta.startsApprovalRound } : {}),
      ...(typeof meta.why === 'string' && meta.why.trim() ? { why: meta.why.trim() } : {}),
      sources: [],
    },
  ];
}

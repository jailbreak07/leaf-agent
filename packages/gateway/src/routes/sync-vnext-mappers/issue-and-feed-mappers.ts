import {
  buildOwnerIssueStateProjection,
  classifySystemFeedItem,
  compactReportSteps,
  extractIssueStage,
  isClosedIssueStatus,
  isSystemAlertEvent,
  isSystemAlertKind,
  issueArtifactFileHints,
  mapFormatToArtifactKind,
  mergeBlockedBy,
  normalizeIssueStatus,
  parseParticipants,
  resolveCanonicalIssueResult,
  resolveDeliverableTabUpdatedAt,
  stripCodeFromMarkdown,
  type OwnerIssueStateRecord,
  type OwnerSignal,
  type WireFeedItem,
  type WireIssue,
  type WireReceipt,
} from '../../../../store/src/index.ts';
import {
  isOwnerInboxMessage,
  isTrustedOwnerSenderId,
} from '../../../../platform/src/index.ts';
import {
  canonicalizeDeliverablePath,
  extractFileLinksFromText,
  type DeliverablePathNormOptions,
} from '../../deliverables.ts';
import { asObj } from './actor-mapper.ts';

export interface InboxRow {
  seq: number; target_actor_id: string; sender_id: string; kind: string;
  ref_id: string | null; payload: string; created_at: number; deliver_at?: number | null;
  drained_at?: number | null;
  console_seen_at?: number | null;
}

export interface MessageMetaRow {
  id: string; actor_id: string; role: string; kind: string;
  summary: string; trace_id: string | null; created_at: number; meta: string;
}

export interface RawIssueRow {
  id: string; num: number; title: string; body: string; status: string; priority: number;
  lead_actor_id?: string | null; lead_epoch?: number;
  assignee_id: string | null; parent_id: string | null;
  created_by?: string; participants?: string; defer_until?: number | null;
  created_at: number; updated_at: number; meta: string;
  owner_signal?: string | null; notify_at?: number | null; owner_exposed_at?: number | null;
}

const VALID_ISSUE_STATES = new Set([
  'todo', 'doing', 'done', 'cancelled',
  'open', 'in_progress', 'blocked', 'closed', 'not_planned',
]);

export const INTERNAL_INBOX_KINDS = new Set([
  'wait.satisfied', 'idle_sweep', 'memory.changed', 'drain', 'seen', 'settings.update', 'alarm', 'issue.read', 'issue.request',
]);

const UI_ISSUE_META_KEYS = new Set([
  'stage', 'approvalVersion', 'spendAmount',
  'due', 'latestReceipt', 'closeReason', 'files', 'decidedBy', 'filer',
  'bodyUpdatedAt', 'specState',
]);

export function extractIssueArtifactTabs(
  issue: WireIssue,
  deliverableAtByPath?: ReadonlyMap<string, number>,
  unreadCutoverAt = 0,
  normOpts?: DeliverablePathNormOptions,
  latestCloseEvent?: { summary: string } | null,
): Array<Record<string, unknown>> {
  const tabs: Array<Record<string, unknown>> = [];
  const seenPaths = new Set<string>();
  const addTab = (rawPath: string, label: string, fmt: string) => {
    const p = canonicalizeDeliverablePath(rawPath, normOpts);
    if (!p || seenPaths.has(p)) return;
    seenPaths.add(p);
    const updatedAt = resolveDeliverableTabUpdatedAt(deliverableAtByPath, p, unreadCutoverAt);
    tabs.push({
      id: `path:${p}`,
      label: label || p.split('/').pop() || p,
      kind: mapFormatToArtifactKind(fmt, rawPath),
      path: p,
      ...(updatedAt !== undefined ? { updatedAt } : {}),
    });
  };
  const meta = asObj(issue.meta);
  if (Array.isArray(meta.files)) {
    for (const [p, { label, format }] of issueArtifactFileHints(meta.files)) addTab(p, label, format);
  }
  const resultText = resolveCanonicalIssueResult(latestCloseEvent ?? null, meta) ?? '';
  const combined = resultText ? `${issue.body ?? ''}\n${resultText}` : (issue.body ?? '');
  if (combined.includes('![[')) {
    const stripped = stripCodeFromMarkdown(combined);
    for (const f of extractFileLinksFromText(stripped, normOpts ?? {})) {
      if (f.kind !== 'embed') continue;
      addTab(f.path, f.name, f.format);
    }
  }
  return tabs;
}

function slimIssueMeta(meta: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(meta)) if (UI_ISSUE_META_KEYS.has(k)) out[k] = v;
  return out;
}

export function toCompatIssueSummary(
  issue: WireIssue,
  artifactTabs: Array<Record<string, unknown>> = [],
  depBlockedBy?: readonly string[],
  derivedReceipt?: WireReceipt | null,
  hasLiveInbox?: boolean,
  ownerState?: OwnerIssueStateRecord | null,
  latestUnreadSeq?: number,
  openRequestCount?: number,
  hasUnseenDelayed?: boolean,
): Record<string, unknown> {
  const rawBody = typeof issue.body === 'string' ? issue.body.trim() : '';
  const bodyPreview = rawBody.length <= 80 ? rawBody : rawBody.slice(0, 80);
  const fullMeta = asObj(issue.meta);
  const statusStr = typeof issue.status === 'string' ? issue.status : 'todo';
  const canonical = normalizeIssueStatus(statusStr, fullMeta) ?? 'todo';
  const state = VALID_ISSUE_STATES.has(statusStr) ? statusStr : canonical;
  const closed = isClosedIssueStatus(state);
  const rawReceipt = fullMeta.latestReceipt;
  const metaReceipt = rawReceipt && typeof rawReceipt === 'object' && !Array.isArray(rawReceipt) ? rawReceipt : null;
  const latestReceipt = closed ? null : hasLiveInbox ? (derivedReceipt ?? null) : (derivedReceipt ?? metaReceipt);
  const stage = extractIssueStage(fullMeta) ?? issue.stage ?? null;
  const blockedBy = mergeBlockedBy(depBlockedBy, issue.blockedBy, Array.isArray(fullMeta.blockedBy) ? fullMeta.blockedBy : undefined);
  const deferUntil = typeof issue.defer_until === 'number' ? issue.defer_until : (typeof issue.deferUntil === 'number' ? issue.deferUntil : null);
  const participants = parseParticipants(issue.participants ?? fullMeta.participants);
  const createdBy = issue.created_by ?? issue.createdBy ?? (typeof fullMeta.created_by === 'string' ? fullMeta.created_by : null);
  const hasOwnerExposedField = 'owner_exposed_at' in issue || 'ownerExposedAt' in issue;
  const rawOwnerExposed = issue.owner_exposed_at ?? issue.ownerExposedAt;
  const ownerExposedAt = typeof rawOwnerExposed === 'number' && Number.isFinite(rawOwnerExposed) ? rawOwnerExposed : null;
  const column = issue.column ?? (closed ? 'done' : canonical === 'doing' || stage === 'doing' ? 'doing' : 'queued');
  const { owner_signal: _signal, notify_at: _notify, ...ownerProj } = buildOwnerIssueStateProjection(
    {
      status: canonical,
      state: closed ? 'closed' : 'open',
      owner_signal: issue.owner_signal ?? issue.ownerSignal ?? null,
      assignee_id: issue.assignee_id ?? null,
      notify_at: issue.notify_at ?? issue.notifyAt ?? 0,
      meta: fullMeta,
    },
    ownerState,
    latestUnreadSeq,
    openRequestCount,
    hasUnseenDelayed,
  );
  return {
    id: issue.id, num: issue.num, title: issue.title, status: canonical, state, stage, column,
    priority: Number(issue.priority ?? 2),
    assigneeId: issue.assignee_id ?? null, parentId: issue.parent_id ?? null,
    leadActorId: issue.lead_actor_id ?? null, leadEpoch: Number(issue.lead_epoch ?? 0),
    ...(createdBy ? { createdBy } : {}),
    ...(hasOwnerExposedField ? { ownerExposedAt } : {}),
    participants, deferUntil, blockedBy,
    ...ownerProj,
    createdAt: Number(issue.created_at ?? issue.createdAt ?? 0),
    updatedAt: Number(issue.updated_at ?? issue.updatedAt ?? 0),
    bodyPreview, hasArtifacts: artifactTabs.length > 0, artifactCount: artifactTabs.length, artifactTabs,
    meta: slimIssueMeta(fullMeta), latestReceipt,
  };
}

export function resolveCompatMessageSenderAndRole(
  sysKind: string | null,
  isOwnerMsg: boolean,
  senderId: string,
  lookupActorName: (id: string) => string | undefined,
): { senderName: string; role: 'system' | 'user' | 'assistant' | 'agent' } {
  const senderName =
    sysKind === 'hook'
      ? 'Hook'
      : sysKind === 'external'
        ? 'External'
        : sysKind === 'alert' || sysKind === 'system'
          ? 'System'
          : isOwnerMsg
            ? 'Owner'
            : (lookupActorName(senderId) ?? senderId);
  const role = sysKind ? 'system' : isOwnerMsg ? 'user' : senderId === 'root' ? 'assistant' : 'agent';
  return { senderName, role };
}

export function resolveIssueClosedCompatSender(
  rawSenderId: string,
  lookupActorName: (id: string) => string | undefined,
  rootActorId?: string,
): { senderId: string; senderName: string; role: 'system' } {
  const senderId = rawSenderId === 'root' && rootActorId ? rootActorId : rawSenderId;
  const senderName = isTrustedOwnerSenderId(senderId)
    ? 'Owner'
    : (lookupActorName(senderId) ?? senderId);
  return { senderId, senderName, role: 'system' };
}

export function messageThreadId(issueId: string | null | undefined, inboxTarget: string | undefined, rootId: string): string {
  if (issueId) return issueId;
  return inboxTarget && inboxTarget !== 'root' && inboxTarget !== rootId && inboxTarget !== 'user'
    ? `actor:${inboxTarget}` : 'main';
}

export interface CompatFeedMessageExtras {
  seenAt?: number | null;
  signal?: OwnerSignal;
  event?: string;
  severity?: string;
  detail?: string;
  alert?: boolean;
  payloadKind?: string;
  replyTo?: string;
  turnId?: string;
  durationMs?: number;
  steps?: unknown[];
  status?: string;
}

export function toCompatMessageFromFeed(
  item: WireFeedItem,
  actorNames: ReadonlyMap<string, string>,
  clientMutationIdOverride?: string,
  extra?: CompatFeedMessageExtras,
  rootId = 'root',
): Record<string, unknown> {
  const rawText = item.text ?? '';
  const isIssueClosedEvent =
    item.inboxKind === 'issue.closed' || (item.kind as string) === 'issue.closed';
  const event =
    (typeof item.event === 'string' && item.event.trim() ? item.event.trim() : undefined) ??
    (typeof extra?.event === 'string' && extra.event.trim() ? extra.event.trim() : undefined);
  const severity =
    typeof extra?.severity === 'string' && extra.severity.trim() ? extra.severity.trim() : undefined;
  const isAlert =
    !isIssueClosedEvent &&
    (item.author?.kind === 'alert' ||
      isSystemAlertKind(item.alertKind) ||
      isSystemAlertKind(extra?.payloadKind) ||
      extra?.alert === true ||
      isSystemAlertEvent(event));
  const sysKind = isIssueClosedEvent
    ? null
    : item.kind === 'event'
      ? (item.author?.kind === 'hook' || item.author?.kind === 'external' || item.author?.kind === 'alert'
          ? item.author.kind
          : isAlert
            ? 'alert'
            : 'system')
      : isAlert
        ? 'alert'
        : classifySystemFeedItem(
            rawText,
            {
              ...(event ? { event } : {}),
              ...(extra?.payloadKind ? { kind: extra.payloadKind } : {}),
              ...(extra?.alert === true ? { alert: true } : {}),
            },
            item.from,
            item.alertKind,
          );
  const rawSenderId = item.from || (item.kind === 'user' ? 'user' : 'root');
  const isOwnerMsg =
    !sysKind && !isIssueClosedEvent && isOwnerInboxMessage({ senderId: rawSenderId, kind: item.kind });
  const resolved = isIssueClosedEvent
    ? resolveIssueClosedCompatSender(rawSenderId, (id) => actorNames.get(id), rootId)
    : {
        senderId: sysKind ?? (isOwnerMsg ? 'user' : rawSenderId),
        ...resolveCompatMessageSenderAndRole(
          sysKind,
          isOwnerMsg,
          sysKind ?? (isOwnerMsg ? 'user' : rawSenderId),
          (id) => actorNames.get(id),
        ),
      };
  const { senderId, senderName, role } = resolved;
  const rawCmid = clientMutationIdOverride ?? item.clientMutationId;
  const cmid = typeof rawCmid === 'string' && rawCmid.trim() ? rawCmid.trim() : undefined;
  const seenAt = extra && 'seenAt' in extra ? extra.seenAt : item.seenAt;
  const signal = extra?.signal ?? item.signal;
  const closeStatus =
    isIssueClosedEvent
      ? ((typeof item.status === 'string' && item.status.trim() ? item.status.trim() : undefined) ??
          (typeof extra?.status === 'string' && extra.status.trim() ? extra.status.trim() : undefined))
      : undefined;
  const detail = item.detail ?? extra?.detail;
  const replyTo = item.replyTo ?? extra?.replyTo;
  const turnId = item.turnId ?? extra?.turnId;
  const durationMs = item.durationMs ?? extra?.durationMs;
  const steps =
    Array.isArray(item.steps) && item.steps.length > 0
      ? item.steps
      : Array.isArray(extra?.steps) && extra.steps.length > 0
        ? extra.steps
        : undefined;
  const metaObj: Record<string, unknown> = {
    ...(sysKind === 'alert' || isAlert ? { kind: 'alert' } : {}),
    ...(closeStatus ? { status: closeStatus } : {}),
    ...(detail ? { detail } : {}),
    ...(event ? { event } : {}),
    ...(replyTo ? { replyTo } : {}),
    ...(severity ? { severity } : {}),
    ...(turnId ? { turnId } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(item.stepSummary ? { stepSummary: item.stepSummary } : steps ? { steps } : {}),
  };
  if (item.kind === 'report') compactReportSteps(metaObj, item.ref);
  return {
    id: item.ref || `feed-${item.seq}`, seq: item.seq, threadId: messageThreadId(item.about, item.ref?.startsWith('inbox:') ? item.to : undefined, rootId),
    issueId: item.about ?? null, senderId, senderName,
    role,
    ...(sysKind ? { kind: sysKind } : isIssueClosedEvent ? { kind: 'issue.closed' } : {}), text: rawText, createdAt: Number(item.at ?? 0),
    ...(seenAt !== undefined ? { seenAt } : {}),
    ...(signal ? { signal } : {}),
    ...(item.receipt ? { receipt: item.receipt } : {}), ...(cmid ? { clientMutationId: cmid } : {}),
    ...(Object.keys(metaObj).length > 0 ? { meta: metaObj } : {}),
  };
}

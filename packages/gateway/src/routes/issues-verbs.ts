import { rejectOverBudget } from './workspace-budget.ts';
import {
  batchLoadOpenOwnerRequests,
  buildOwnerIssueStateProjection,
  hasUnresolvedPendingOwnerRequest,
  isClosedIssueStatus,
  normalizeInboxSeq,
  isCanonicalIssueStatus,
  normalizeOwnerSignal,
  OWNER_SIGNALS,
} from '../../../store/src/index.ts';
import { sendError, sendJson, type SessionState } from '../auth.ts';
import type { WireIssue } from '../ro-store.ts';
import { validateTaskCwd } from '../../../platform/src/index.ts';
import { isLoopbackAddress } from '../loopback.ts';
import { admitAuth, isAllowedLoopbackHostHeader, readJsonBody, type RouteContext, type RouteRequest } from './context.ts';
import { invalidateResponseCacheDomain } from './response-cache.ts';
import { invalidateSyncReadDomains } from './sync-and-sse.ts';
import { getSyncEpoch } from './sync-vnext-compat.ts';

const ISSUE_DB_EPOCH_HEADER = 'x-leaf-db-epoch';
const ISSUE_DB_EPOCH_KEYS = ['dbEpoch', 'db_epoch'] as const;

// Only direct, local Owner requests can bind an execution directory. Never
// promote editable issue metadata or a workspace prefix from message text.
export function admitTaskCwd(r: RouteRequest, session: SessionState, raw: unknown): boolean {
  if (raw === undefined) return true;
  const { ctx, req, res } = r;
  if (!isOwnerRole(session) || !isLoopbackAddress(req.socket?.remoteAddress) ||
      !isAllowedLoopbackHostHeader(req.headers.host) || browserIssueMutation(req) ||
      Object.keys(req.headers).some(key => key === 'forwarded' || key.startsWith('x-forwarded-') || key === 'x-real-ip')) {
    sendError(res, 403, 'FORBIDDEN', 'Task directory requires a local Owner CLI connection');
    return false;
  }
  const checked = validateTaskCwd(raw, ctx.env ?? process.env, ctx.config.workFileRoots);
  if (!checked.ok) {
    sendError(res, 400, 'BAD_REQUEST', checked.reason);
    return false;
  }
  return true;
}

function browserIssueMutation(req: RouteRequest['req']): boolean {
  const origin = req.headers.origin;
  const fetchSite = req.headers['sec-fetch-site'];
  const cookie = req.headers.cookie;
  return Boolean(
    (typeof origin === 'string' && origin.trim()) ||
      (Array.isArray(origin) && origin.some((value) => value.trim())) ||
      (typeof fetchSite === 'string' && fetchSite.trim()) ||
      (Array.isArray(fetchSite) && fetchSite.some((value) => value.trim())) ||
      (typeof cookie === 'string' && cookie.trim()) ||
      (Array.isArray(cookie) && cookie.some((value) => value.trim())),
  );
}

function normalizeIssueEpoch(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !value.trim() || value.includes(',')) return null;
  return value.trim();
}

/**
 * Fences issue mutations at the HTTP boundary. Browser requests must identify
 * the workspace they were loaded from. Headless callers may omit the value.
 * A supplied stale epoch always fails before reading the issue row.
 */
export function checkIssueDbEpoch(r: RouteRequest, body?: Record<string, unknown>): boolean {
  const { ctx, req, res } = r;
  const current = getSyncEpoch(ctx.store).dbEpoch;
  const rawHeader = req.headers[ISSUE_DB_EPOCH_HEADER];
  const headerValues = Array.isArray(rawHeader) ? rawHeader : rawHeader === undefined ? [] : [rawHeader];
  if (headerValues.length > 1) {
    sendError(res, 400, 'INVALID_ARGUMENT', 'Expected a single non-empty dbEpoch');
    return false;
  }
  const headerEpoch = normalizeIssueEpoch(headerValues[0]);
  if (headerEpoch === null) {
    sendError(res, 400, 'INVALID_ARGUMENT', 'Expected a single non-empty dbEpoch');
    return false;
  }

  const bodyEpochs = ISSUE_DB_EPOCH_KEYS
    .filter((key) => body !== undefined && Object.hasOwn(body, key))
    .map((key) => normalizeIssueEpoch(body![key]));
  if (bodyEpochs.some((epoch) => epoch === null) || bodyEpochs.length > 1) {
    sendError(res, 400, 'INVALID_ARGUMENT', 'Expected a single non-empty dbEpoch');
    return false;
  }
  const bodyEpoch = bodyEpochs[0];
  if (headerEpoch !== undefined && bodyEpoch !== undefined && headerEpoch !== bodyEpoch) {
    sendError(res, 409, 'DB_EPOCH_MISMATCH', 'Workspace changed. Reload before mutating issues.');
    return false;
  }
  const requested = headerEpoch ?? bodyEpoch;
  if (requested !== undefined && requested !== current) {
    sendError(res, 409, 'DB_EPOCH_MISMATCH', 'Workspace changed. Reload before mutating issues.');
    return false;
  }
  if (requested === undefined && browserIssueMutation(req)) {
    sendError(res, 409, 'DB_EPOCH_MISMATCH', 'Workspace epoch is required. Reload before mutating issues.');
    return false;
  }
  return true;
}

function stripLegacySourcesValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => stripLegacySourcesValue(item));
  if (value && typeof value === 'object') {
    const clean: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (k === 'sources') continue;
      clean[k] = stripLegacySourcesValue(v);
    }
    return clean;
  }
  return value;
}

export function stripLegacySources(meta: Record<string, unknown> | undefined): Record<string, unknown> {
  return meta ? (stripLegacySourcesValue(meta) as Record<string, unknown>) : {};
}

// A missing key is untouched. An explicit null remains a JSON null unless unset.
export function issueMetaPatch(set: Record<string, unknown>, unset: string[] = []) {
  return { metaPatch: stripLegacySources(set), unsetMeta: unset };
}

const PRIORITY_NAME_TO_LEVEL: Readonly<Record<string, number>> = {
  urgent: 0, p0: 0, high: 1, p1: 1, normal: 2, medium: 2, p2: 2, low: 3, p3: 3,
};

export function parsePriority(value: unknown): number | null {
  if (typeof value === 'number') return Number.isInteger(value) && value >= 0 && value <= 4 ? value : null;
  if (typeof value === 'string') {
    const word = value.trim().toLowerCase();
    if (Object.hasOwn(PRIORITY_NAME_TO_LEVEL, word)) return PRIORITY_NAME_TO_LEVEL[word]!;
    if (/^\d$/.test(word)) {
      const parsed = Number(word);
      return parsed <= 4 ? parsed : null;
    }
  }
  return null;
}

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((d) => typeof d === 'string');
}

export function validateIssuePayload(body: Record<string, unknown>, mode: 'create' | 'update'): string | null {
  const stage = (body.meta as Record<string, unknown> | undefined)?.stage;
  if ([stage, body.stage].some(value => String(value).trim().toLowerCase() === 'review')) return 'Retired issue stage';
  if (body.state !== undefined && (typeof body.state !== 'string' || !isCanonicalIssueStatus(body.state))) return 'Invalid issue state';
  if (mode === 'create') {
    if (typeof body.title !== 'string' || !body.title.trim()) return 'title is required';
    if (body.id !== undefined && body.id !== null && typeof body.id !== 'string') return 'id must be a string';
    if (body.num !== undefined && body.num !== null && (typeof body.num !== 'number' || !Number.isInteger(body.num) || body.num <= 0)) {
      return 'num must be a positive integer';
    }
    if (
      body.priority !== undefined &&
      (typeof body.priority !== 'number' || !Number.isInteger(body.priority) || body.priority < 0 || body.priority > 4)
    ) {
      return 'priority must be an integer from 0 to 4';
    }
  } else {
    if (body.title !== undefined && (typeof body.title !== 'string' || !body.title.trim())) {
      return 'title must be a non-empty string';
    }
    if (body.priority !== undefined && parsePriority(body.priority) === null) {
      return 'priority must be an integer from 0 to 4 or a valid priority name';
    }
    if (body.addBlockedBy !== undefined && !isStringArray(body.addBlockedBy)) return 'addBlockedBy must be an array of strings';
    if (body.removeBlockedBy !== undefined && !isStringArray(body.removeBlockedBy)) return 'removeBlockedBy must be an array of strings';
    if (body.due !== undefined && body.due !== null && typeof body.due !== 'string' && (typeof body.due !== 'number' || !Number.isFinite(body.due))) {
      return 'due must be a string, finite number, or null';
    }
    if (body.why !== undefined && body.why !== null && typeof body.why !== 'string') return 'why must be a string or null';
    if (body.result !== undefined && body.result !== null && typeof body.result !== 'string') return 'result must be a string or null';
  }
  if (body.blockedBy !== undefined && !isStringArray(body.blockedBy)) return 'blockedBy must be an array of strings';
  if (body.participants !== undefined && !isStringArray(body.participants)) return 'participants must be an array of strings';
  if (body.body !== undefined && typeof body.body !== 'string') return 'body must be a string';
  if (body.status !== undefined && (typeof body.status !== 'string' || !isCanonicalIssueStatus(body.status))) {
    return 'status must be one of todo, doing, done, cancelled';
  }
  if (body.stage !== undefined && body.stage !== null && typeof body.stage !== 'string') return 'stage must be a string';
  for (const key of ['assignee_id', 'assignee', 'parent_id', 'parent', 'created_by', 'createdBy'] as const) {
    const val = body[key];
    if (val !== undefined && val !== null && typeof val !== 'string') return `${key} must be a string or null`;
  }
  for (const key of ['defer_until', 'deferUntil'] as const) {
    const val = body[key];
    if (val !== undefined && val !== null && typeof val !== 'number' && typeof val !== 'string') {
      return `${key} must be a timestamp, ISO string, or null`;
    }
  }
  if (body.meta !== undefined && body.meta !== null && (typeof body.meta !== 'object' || Array.isArray(body.meta))) {
    return 'meta must be a JSON object';
  }
  for (const key of ['ownerSignal', 'owner_signal'] as const) {
    if (body[key] !== undefined && normalizeOwnerSignal(body[key]) === null) {
      return `${key} must be one of ${OWNER_SIGNALS.join(', ')}`;
    }
  }
  return null;
}

const TERMINAL_ACTOR_STATUSES = new Set(['exited', 'killed', 'closed', 'stopped', 'done']);
const PAUSED_ACTOR_STATUSES = new Set(['held']);
const UNSCHEDULABLE_ACTOR_STATUSES = new Set([...TERMINAL_ACTOR_STATUSES, ...PAUSED_ACTOR_STATUSES]);

export function isOwnerRole(session: SessionState): boolean {
  return session.role === 'owner' || session.role === 'local';
}

/**
 * Normalizes HTTP mutation actor attribution from the authenticated session role (F15):
 * - Owner/local session -> `'user'`
 * - Editor/other non-owner session -> `'editor'` (or session role, never `'user'`/`'owner'`).
 */
export function resolveHttpCloseActor(session: SessionState): string {
  if (isOwnerRole(session)) return 'user';
  const role = typeof session.role === 'string' && session.role.trim() ? session.role.trim().toLowerCase() : 'editor';
  return role === 'user' || role === 'owner' ? 'editor' : role;
}

export interface InlineResolveRequestBinding {
  requestSeq?: number;
  issueId?: string;
  requestRef?: string;
  reason: 'answered' | 'obsolete';
}

/**
 * Strictly validates `resolveRequests` / `resolveRequestSeqs` / `resolveRequestRefs` on HTTP
 * `/say` endpoints BEFORE posting (F19). Rejects unknown reasons with 400 instead of coercing to `'answered'`.
 */
export function parseInlineResolveRequestsBody(
  body: Record<string, unknown>,
  defaultIssueId?: string,
): { bindings: InlineResolveRequestBinding[]; error?: string } {
  const bindings: InlineResolveRequestBinding[] = [];
  if (body.resolveRequests !== undefined) {
    if (!Array.isArray(body.resolveRequests)) {
      return { bindings: [], error: 'resolveRequests must be an array' };
    }
    for (const item of body.resolveRequests) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        return { bindings: [], error: 'Each resolveRequests entry must be an object' };
      }
      const obj = item as Record<string, unknown>;
      let reason: 'answered' | 'obsolete' = 'answered';
      if (obj.reason !== undefined) {
        const normReason = typeof obj.reason === 'string' ? obj.reason.trim().toLowerCase() : '';
        if (normReason !== 'answered' && normReason !== 'obsolete') {
          return {
            bindings: [],
            error: `Invalid resolveRequests reason "${String(obj.reason)}": expected "answered" or "obsolete"`,
          };
        }
        reason = normReason;
      }
      const issueId =
        typeof obj.issueId === 'string' && obj.issueId.trim()
          ? obj.issueId.trim()
          : defaultIssueId;
      bindings.push({
        ...(typeof obj.requestSeq === 'number' ? { requestSeq: obj.requestSeq } : {}),
        ...(issueId !== undefined ? { issueId } : {}),
        ...(typeof obj.requestRef === 'string' && obj.requestRef.trim() ? { requestRef: obj.requestRef.trim() } : {}),
        reason,
      });
    }
  }
  if (Array.isArray(body.resolveRequestSeqs)) {
    for (const seq of body.resolveRequestSeqs) {
      if (typeof seq === 'number' && Number.isSafeInteger(seq) && seq > 0) {
        bindings.push({
          requestSeq: seq,
          ...(defaultIssueId !== undefined ? { issueId: defaultIssueId } : {}),
          reason: 'answered',
        });
      }
    }
  }
  if (Array.isArray(body.resolveRequestRefs)) {
    for (const ref of body.resolveRequestRefs) {
      if (typeof ref === 'string' && ref.trim()) {
        bindings.push({
          ...(defaultIssueId !== undefined ? { issueId: defaultIssueId } : {}),
          requestRef: ref.trim(),
          reason: 'answered',
        });
      }
    }
  }
  return { bindings };
}

export function isUserOrOwnerAssignee(val: unknown): boolean {
  if (typeof val !== 'string') return false;
  const t = val.trim().toLowerCase();
  return t === 'user' || t === 'owner';
}

export function hasOpenOwnerRequests(store: RouteContext['store'], issueId: string): boolean {
  const nowMs = Date.now();
  if (store.db) {
    try {
      const openDelivered = batchLoadOpenOwnerRequests(store.db, [issueId], nowMs).get(issueId)?.length ?? 0;
      if (openDelivered > 0) return true;
      // Also guard unresolved, undrained scheduled/conditional owner requests so an editor cannot
      // close or reassign an issue to silently obsolete pending asks before deliver_at fires.
      if (hasUnresolvedPendingOwnerRequest(store.db, issueId, nowMs)) return true;
    } catch {
      // Fallback for lightweight mock stores or legacy DBs without owner_requests/inbox tables
    }
  }
  if (typeof store.listIssueOwnerRequests === 'function') {
    try {
      return store.listIssueOwnerRequests(issueId, { openOnly: true, nowMs }).length > 0;
    } catch {
      return false;
    }
  }
  return false;
}

export function isOwnerProtectedIssue(store: RouteContext['store'], issue: WireIssue): boolean {
  if (issue.owner_exposed_at != null) return true;
  if (normalizeOwnerSignal(issue.owner_signal) === 'needs_decision') return true;
  if (hasOpenOwnerRequests(store, issue.id)) return true;
  return false;
}

export function isNonUserActor(val: unknown): val is string {
  if (typeof val !== 'string') return false;
  const t = val.trim();
  return Boolean(t && !isUserOrOwnerAssignee(t));
}

export function extractIssueFiler(meta: Record<string, unknown> | undefined): string | null {
  if (!meta) return null;
  for (const key of ['created_by', 'createdBy', 'filer', 'filedBy', 'filed_by'] as const) {
    if (isNonUserActor(meta[key])) return (meta[key] as string).trim();
  }
  return null;
}

export function isSchedulableActorStatus(status: unknown): boolean {
  if (typeof status !== 'string') return false;
  const normalized = status.trim().toLowerCase();
  return normalized.length > 0 && !UNSCHEDULABLE_ACTOR_STATUSES.has(normalized);
}

function isSchedulableActor(store: RouteContext['store'], actorId: string | null | undefined): boolean {
  if (!actorId) return false;
  const actor = store.getAgent(actorId);
  return Boolean(actor && isSchedulableActorStatus(actor.status));
}

function isSchedulableCoordinator(store: RouteContext['store'], actorId: string, rootId: string): boolean {
  const actor = store.getAgent(actorId);
  if (!actor || !isSchedulableActorStatus(actor.status)) return false;
  return actor.kind === 'root' || actor.id === rootId;
}

export function resolveReturnTarget(
  store: RouteContext['store'], issue: WireIssue, rootId: string, purpose: 'reply' | 'ack',
): string {
  const normalizedRootId = isNonUserActor(rootId) ? rootId.trim() : 'root';
  const activeAssignee = isNonUserActor(issue.assignee_id) ? issue.assignee_id.trim() : null;
  const direct = activeAssignee ? store.getAgent(activeAssignee) : null;
  if (activeAssignee && direct && isSchedulableActorStatus(direct.status)) return activeAssignee;
  // Budget checks and pending-mutation tracking need an initial target. The
  // Kernel rechecks the assignment when committing a fresh reply.
  if (purpose === 'reply' && !PAUSED_ACTOR_STATUSES.has(direct?.status?.trim().toLowerCase() ?? '')) {
    return normalizedRootId;
  }
  const requireCoordinatorFallback = !!direct;

  const tryList = (candidates: unknown[], requireCoordinator: boolean, seen: Set<string>): string | null => {
    for (const c of candidates) {
      if (!isNonUserActor(c)) continue;
      const id = c.trim();
      if (seen.has(id)) continue;
      seen.add(id);
      if (requireCoordinator ? isSchedulableCoordinator(store, id, normalizedRootId) : isSchedulableActor(store, id)) {
        return id;
      }
    }
    return null;
  };

  const directSeen = new Set<string>(activeAssignee ? [activeAssignee] : []);
  // 2. For fallback from a paused/terminal direct target, never wake
  //    ephemeral non-root workers (e.g. finished/read-only Discovery Workers) solely from
  //    `created_by`, `filer` or `participants`. Prefer a schedulable root.
  const filerHit = tryList(
    [issue.created_by, extractIssueFiler(issue.meta)],
    requireCoordinatorFallback,
    new Set(directSeen),
  );
  if (filerHit) return filerHit;

  // 3. Participants (coordinators only when falling back from paused/terminal target).
  const participantHit = tryList(
    Array.isArray(issue.participants) ? issue.participants : [],
    requireCoordinatorFallback,
    new Set(directSeen),
  );
  if (participantHit) return participantHit;

  // 4. Schedulable root fallback (or normalizedRootId as ultimate fallback).
  const rootHit = tryList([normalizedRootId], false, new Set(directSeen));
  if (rootHit) return rootHit;
  return normalizedRootId;
}

export function sendKernelErrorIfBadRequest(res: RouteRequest['res'], err: unknown): boolean {
  const code = (err as { code?: string } | null)?.code;
  if (code === 'BAD_REQUEST' || code === 'INVALID_ARGUMENT' || code === 'INVALID_PARAMS') {
    sendError(res, 400, code, err instanceof Error ? err.message : 'Invalid request');
    return true;
  }
  if (code === 'FORBIDDEN' || code === 'PERMISSION_DENIED') {
    sendError(res, 403, code, err instanceof Error ? err.message : 'Forbidden');
    return true;
  }
  if (code === 'NOT_FOUND' || code === 'ACTOR_NOT_FOUND') {
    sendError(res, 404, 'NOT_FOUND', err instanceof Error ? err.message : 'Not found');
    return true;
  }
  if (code === 'CONFLICT' || code === 'FAILED_PRECONDITION') {
    sendError(res, 409, code, err instanceof Error ? err.message : 'Conflict');
    return true;
  }
  return false;
}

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

export function issueIdempotencyKey(body: Record<string, unknown>): string | undefined {
  for (const key of [body.idempotencyKey, body.clientMutationId]) {
    if (typeof key === 'string' && key.trim()) return key.trim();
  }
  return undefined;
}

export type IssueVerb = 'say' | 'close' | 'reopen';

export async function handleIssueVerb(
  r: RouteRequest,
  issueIdParam: string,
  verb: IssueVerb,
): Promise<boolean> {
  const { ctx, req, res } = r;
  const session = admitAuth(ctx, req, res, verb === 'say' ? 'owner' : 'user');
  if (!session) return true;
  const body = await readJsonBody(req, ctx.config.maxBodyBytes);
  if (!checkIssueDbEpoch(r, body)) return true;
  const existing = ctx.store.getIssueById(issueIdParam);
  if (!existing) { sendError(res, 404, 'NOT_FOUND', `Issue not found: ${issueIdParam}`); return true; }
  const rootId = ctx.store.getRootActorId();

  if (verb === 'say') {
    const text = typeof body.text === 'string' ? body.text : '';
    if (!text.trim()) { sendError(res, 400, 'BAD_REQUEST', 'text is required'); return true; }
    if (!admitTaskCwd(r, session, body.taskCwd)) return true;
    const hasSaySignal = body.ownerSignal !== undefined || body.owner_signal !== undefined;
    if (!isOwnerRole(session) && hasSaySignal && existing.owner_exposed_at != null) {
      sendError(res, 403, 'FORBIDDEN', 'Owner session required for protected issue reply fields');
      return true;
    }
    if (hasSaySignal) {
      sendError(res, 400, 'BAD_REQUEST', 'ownerSignal is not allowed on user-originated issue replies');
      return true;
    }
    const explicitTo = isNonUserActor(body.to) ? body.to.trim() : null;
    let primaryTarget = explicitTo ?? resolveReturnTarget(ctx.store, existing, rootId, 'reply');
    if (body.taskCwd !== undefined && (!rootId || primaryTarget !== rootId)) {
      sendError(res, 400, 'BAD_REQUEST', 'A task directory can only be assigned to the root actor');
      return true;
    }
    if (rejectOverBudget(r, primaryTarget)) return true;
    const clientMutationId = issueIdempotencyKey(body);
    const replyTo = typeof body.replyTo === 'string' && body.replyTo.trim() ? body.replyTo.trim() : null;
    const rawSeenSeq = body.seenSeq !== undefined ? body.seenSeq : body.lastReadSeq;
    let seenSeq: number | undefined;
    if (rawSeenSeq !== undefined) {
      if (typeof rawSeenSeq !== 'number' || !Number.isSafeInteger(rawSeenSeq) || rawSeenSeq < 0) {
        sendError(res, 400, 'INVALID_PARAMS', 'seenSeq must be a non-negative safe integer');
        return true;
      }
      seenSeq = normalizeInboxSeq(rawSeenSeq);
    }
    const seenRequestSeqs = body.seenRequestSeqs;
    if (seenRequestSeqs !== undefined && (!Array.isArray(seenRequestSeqs) || !seenRequestSeqs.every(seq => Number.isSafeInteger(seq) && seq > 0))) {
      sendError(res, 400, 'INVALID_PARAMS', 'seenRequestSeqs must be an array of positive safe integers');
      return true;
    }
    const parsedResolves = parseInlineResolveRequestsBody(body, existing.id);
    if (parsedResolves.error) {
      sendError(res, 400, 'BAD_REQUEST', parsedResolves.error);
      return true;
    }
    const resolveRequests = parsedResolves.bindings;
    const payload = {
      issueId: existing.id, text,
      ...(body.source === 'cli' ? { source: 'cli' as const } : {}),
      ...(body.noInterrupt === true ? { noInterrupt: true } : {}),
      images: Array.isArray(body.images) ? body.images : [],
      files: Array.isArray(body.files) ? body.files : [],
      replyTo,
      ...(clientMutationId ? { clientMutationId } : {}),
    };
    const trimmedRootId = isNonUserActor(rootId) ? rootId.trim() : null;
    const primaryAgent = ctx.store.getAgent(primaryTarget);
    const canPipelineSilentCc = Boolean(
      trimmedRootId &&
      trimmedRootId !== primaryTarget &&
      !clientMutationId &&
      resolveRequests.length === 0 &&
      seenSeq === undefined &&
      seenRequestSeqs === undefined &&
      (existing.status === 'doing' || existing.status === 'todo') &&
      primaryAgent &&
      isSchedulableActorStatus(primaryAgent.status),
    );
    const primaryReq = {
      targetActorId: primaryTarget, senderId: 'user', kind: 'issue_say' as const, refId: existing.id, readUrgency: 'now' as const,
      ...(replyTo ? { replyTo } : {}),
      ...(resolveRequests.length > 0 ? { resolveRequests } : {}),
      ...(seenSeq !== undefined ? { seenSeq } : {}),
      ...(seenRequestSeqs !== undefined ? { seenRequestSeqs } : {}),
      ...(clientMutationId ? { dedupKey: `cmid:${clientMutationId}` } : {}),
      payload: {
        ...payload,
        ...(body.taskCwd !== undefined ? { taskCwd: body.taskCwd } : {}),
        issueReplyRoute: explicitTo || body.taskCwd !== undefined ? 'explicit' : 'assignee',
      },
    };
    const buildCcReq = (target: string) => ({
      targetActorId: trimmedRootId!, senderId: 'user', kind: 'issue_say' as const, refId: existing.id, readUrgency: 'next' as const,
      ...(clientMutationId ? { dedupKey: `cmid:${clientMutationId}:cc` } : {}),
      payload: { ...payload, cc: true, routedTo: target },
    });
    const primaryPromise = ctx.bridge.postInbox(primaryReq);
    // Pipeline independent silent coordinator CC on the same FIFO IPC stream when primary
    // routing cannot change or fail validation, avoiding an extra serial round-trip stall.
    const pipelinedCcPromise = canPipelineSilentCc
      ? ctx.bridge.postInbox(buildCcReq(primaryTarget)).catch(() => null)
      : null;
    let primaryPosted: { inboxSeq: number; syncSeq: number; targetActorId?: string };
    try {
      primaryPosted = await primaryPromise;
    } catch (err) {
      if (sendKernelErrorIfBadRequest(res, err)) return true;
      throw err;
    }
    // A retry must keep the original route, including the decision to CC the coordinator.
    primaryTarget = primaryPosted.targetActorId ?? primaryTarget;
    let lastSyncSeq = primaryPosted.syncSeq;
    const deliveredTargets: string[] = [primaryTarget];
    const ccActorIds: string[] = [];
    if (pipelinedCcPromise) {
      const ccPosted = await pipelinedCcPromise;
      if (ccPosted) {
        if (ccPosted.syncSeq > lastSyncSeq) lastSyncSeq = ccPosted.syncSeq;
        ccActorIds.push(trimmedRootId!);
      }
    } else if (trimmedRootId && trimmedRootId !== primaryTarget) {
      try {
        const ccPosted = await ctx.bridge.postInbox(buildCcReq(primaryTarget));
        if (ccPosted.syncSeq > lastSyncSeq) lastSyncSeq = ccPosted.syncSeq;
        ccActorIds.push(trimmedRootId);
      } catch { /* Best-effort silent CC to Master */ }
    }
    invalidateResponseCacheDomain(ctx.store, 'issues');
    invalidateSyncReadDomains(ctx.store);
    sendJson(res, 200, {
      ok: true, seq: lastSyncSeq, ...(clientMutationId ? { clientMutationId } : {}),
      input: {
        seq: primaryPosted.inboxSeq, issueId: existing.id, targetActorId: primaryTarget,
        targetActorIds: deliveredTargets, ...(ccActorIds.length > 0 ? { ccActorIds } : {}), text,
      },
    });
    return true;
  }

  if (!isOwnerRole(session) && isOwnerProtectedIssue(ctx.store, existing)) {
    sendError(
      res,
      403,
      'FORBIDDEN',
      `Owner session required to ${verb} an owner-assigned or pending-request issue`,
    );
    return true;
  }

  if (body.status !== undefined && !(verb === 'close' ? ['done','cancelled'] : ['todo','doing']).includes(String(body.status))) {
    sendError(res, 400, 'BAD_REQUEST', 'Invalid target issue status');
    return true;
  }
  const rawAssignee = verb === 'reopen'
    ? (body.assignee_id !== undefined ? body.assignee_id : body.assignee !== undefined ? body.assignee : undefined)
    : undefined;
  if (rawAssignee !== undefined && rawAssignee !== null && typeof rawAssignee !== 'string') {
    sendError(res, 400, 'BAD_REQUEST', 'assignee_id must be a string or null');
    return true;
  }
  const nextAssignee = rawAssignee as string | null | undefined;
  if (verb === 'reopen' && !isOwnerRole(session) && isUserOrOwnerAssignee(nextAssignee)) {
    sendError(res, 403, 'FORBIDDEN', 'Owner session required to assign owner-level issues');
    return true;
  }
  const isCancel = body.cancel === true || body.status === 'cancelled' || body.reason === 'not_planned' || body.reason === 'cancelled';
  const nextStatus = verb === 'close' ? (isCancel ? 'cancelled' : 'done') : (body.status === 'doing' ? 'doing' : 'todo');
  const nextMeta: Record<string, unknown> = {};
  const unset: string[] = [];
  const closeSummary =
    verb === 'close'
      ? typeof body.summary === 'string'
        ? body.summary
        : typeof body.result === 'string'
          ? body.result
          : ''
      : undefined;
  const idempotencyKey = issueIdempotencyKey(body);
  if (verb === 'close') {
    if (typeof body.reason === 'string') nextMeta.closeReason = body.reason;
    // F16: Never resurrect stale `meta.result` on a new close; keep legacy body.result only if explicitly passed without summary.
    if (typeof body.summary !== 'string' && typeof body.result === 'string') {
      nextMeta.result = body.result;
    } else {
      unset.push('result');
    }
  } else {
    unset.push('closeReason', 'stage', 'revisitAt');
  }
  const mutationActor = resolveHttpCloseActor(session);
  let updated: { id: string; seq: number };
  try {
    updated = await ctx.bridge.updateIssue({
      id: existing.id, status: nextStatus, deferUntil: null,
      updatedBy: mutationActor,
      ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
      ...(verb === 'reopen' && nextAssignee !== undefined ? { assigneeId: nextAssignee } : {}),
      ...(verb === 'close'
        ? {
            ownerSignal: 'quiet' as const,
            closeSummary: closeSummary ?? '',
            closedBy: mutationActor,
          }
        : {}),
      ...issueMetaPatch(nextMeta, unset),
    });
  } catch (err) {
    if (sendKernelErrorIfBadRequest(res, err)) return true;
    throw err;
  }
  let lastSeq = updated.seq;
  let readAckTarget: string | null = null;
  const hasReplyText = typeof body.text === 'string' && body.text.trim().length > 0;
  if (
    verb === 'close' && !isClosedIssueStatus(existing.status) && !isCancel &&
    !hasReplyText && existing.owner_exposed_at != null && isOwnerRole(session)
  ) {
    const returnTarget = resolveReturnTarget(ctx.store, existing, rootId, 'ack');
    if (isNonUserActor(returnTarget)) {
      try {
        const ack = await ctx.bridge.postInbox({
          targetActorId: returnTarget, senderId: 'user', kind: 'issue.read', refId: existing.id, readUrgency: 'next',
          payload: { issueId: existing.id, title: existing.title, status: nextStatus, ack: 'read', closedAt: Date.now() },
        });
        lastSeq = ack.syncSeq;
        readAckTarget = returnTarget;
      } catch { /* Best-effort quiet ack if historical creator/owner no longer exists */ }
    }
  }
  invalidateResponseCacheDomain(ctx.store, 'issues');
  invalidateSyncReadDomains(ctx.store);
  sendJson(res, 200, {
    ok: true, seq: lastSeq, issue: ctx.store.getIssueById(existing.id),
    ...(readAckTarget ? { readAckTarget } : {}),
  });
  return true;
}

import { validateTaskCwd } from '../../../../platform/src/index.ts';
import {
  OWNER_SIGNALS,
  isCanonicalIssueStatus,
  normalizeOwnerSignal,
} from '../../../../store/src/index.ts';
import { sendError, type SessionState } from '../../auth.ts';
import { isLoopbackAddress } from '../../loopback.ts';
import { isAllowedLoopbackHostHeader, type RouteRequest } from '../context.ts';
import { getSyncEpoch } from '../sync-vnext-compat.ts';

const ISSUE_DB_EPOCH_HEADER = 'x-leaf-db-epoch';
const ISSUE_DB_EPOCH_KEYS = ['dbEpoch', 'db_epoch'] as const;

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

// Only direct, local Owner requests can bind an execution directory. Never
// promote editable issue metadata or a workspace prefix from message text.
export function admitTaskCwd(r: RouteRequest, session: SessionState, raw: unknown): boolean {
  if (raw === undefined) return true;
  const { ctx, req, res } = r;
  if (
    !isOwnerRole(session) ||
    !isLoopbackAddress(req.socket?.remoteAddress) ||
    !isAllowedLoopbackHostHeader(req.headers.host) ||
    browserIssueMutation(req) ||
    Object.keys(req.headers).some(
      (key) => key === 'forwarded' || key.startsWith('x-forwarded-') || key === 'x-real-ip',
    )
  ) {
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
  if ([stage, body.stage].some((value) => String(value).trim().toLowerCase() === 'review')) return 'Retired issue stage';
  if (body.state !== undefined && (typeof body.state !== 'string' || !isCanonicalIssueStatus(body.state))) {
    return 'Invalid issue state';
  }
  if (mode === 'create') {
    if (typeof body.title !== 'string' || !body.title.trim()) return 'title is required';
    if (body.id !== undefined && body.id !== null && typeof body.id !== 'string') return 'id must be a string';
    if (
      body.num !== undefined &&
      body.num !== null &&
      (typeof body.num !== 'number' || !Number.isInteger(body.num) || body.num <= 0)
    ) {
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
    if (body.addBlockedBy !== undefined && !isStringArray(body.addBlockedBy)) {
      return 'addBlockedBy must be an array of strings';
    }
    if (body.removeBlockedBy !== undefined && !isStringArray(body.removeBlockedBy)) {
      return 'removeBlockedBy must be an array of strings';
    }
    if (
      body.due !== undefined &&
      body.due !== null &&
      typeof body.due !== 'string' &&
      (typeof body.due !== 'number' || !Number.isFinite(body.due))
    ) {
      return 'due must be a string, finite number, or null';
    }
    if (body.why !== undefined && body.why !== null && typeof body.why !== 'string') return 'why must be a string or null';
    if (body.result !== undefined && body.result !== null && typeof body.result !== 'string') {
      return 'result must be a string or null';
    }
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
        typeof obj.issueId === 'string' && obj.issueId.trim() ? obj.issueId.trim() : defaultIssueId;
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

export function issueIdempotencyKey(body: Record<string, unknown>): string | undefined {
  for (const key of [body.idempotencyKey, body.clientMutationId]) {
    if (typeof key === 'string' && key.trim()) return key.trim();
  }
  return undefined;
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

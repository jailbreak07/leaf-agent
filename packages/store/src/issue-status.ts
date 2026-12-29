import { safeParseJson } from './json.ts';

export const CANONICAL_ISSUE_STATUSES = [
  'todo',
  'doing',
  'done',
  'cancelled',
] as const;

export type CanonicalIssueStatus = (typeof CANONICAL_ISSUE_STATUSES)[number];

export const CLOSED_ISSUE_STATUSES = ['done', 'cancelled'] as const;
export const CLOSED_ISSUE_SQL = "('done', 'cancelled')";

export const OWNER_SIGNALS = ['quiet', 'notify', 'needs_decision'] as const;
export type OwnerSignal = (typeof OWNER_SIGNALS)[number];
export const OWNER_SIGNAL_SET: ReadonlySet<string> = new Set(OWNER_SIGNALS);

export function normalizeOwnerSignal(raw: unknown): OwnerSignal | null {
  if (typeof raw !== 'string') return null;
  const s = raw.trim().toLowerCase();
  return OWNER_SIGNAL_SET.has(s) ? (s as OwnerSignal) : null;
}

export interface OwnerSignalIssueInput {
  status?: string | null;
  state?: string | null;
  owner_signal?: string | null;
  ownerSignal?: string | null;
  assignee_id?: string | null;
  assigneeId?: string | null;
  assignee?: string | null;
  meta?: Record<string, unknown> | string | null;
}

/**
 * Canonical Owner-facing attention signal resolver:
 *  - Closed (`done` / `cancelled`) -> `'quiet'`
 *  - Open + explicit `owner_signal` in `'quiet' | 'notify' | 'needs_decision'` -> `owner_signal`
 *  - Open + no signal -> quiet
 */
export function resolveEffectiveOwnerSignal(issue: OwnerSignalIssueInput): OwnerSignal {
  if (isClosedIssueStatus(issue.status) || issue.state === 'closed') {
    return 'quiet';
  }
  const explicit = normalizeOwnerSignal(issue.owner_signal ?? issue.ownerSignal);
  if (explicit) {
    return explicit;
  }

  return 'quiet';
}

export const CANONICAL_ISSUE_STATUS_SET: ReadonlySet<string> = new Set(CANONICAL_ISSUE_STATUSES);
export const CLOSED_ISSUE_STATUS_SET: ReadonlySet<string> = new Set([
  'done',
  'cancelled',
  'closed',
  'not_planned',
]);

export function isCanonicalIssueStatus(value: string): value is CanonicalIssueStatus {
  return CANONICAL_ISSUE_STATUS_SET.has(value);
}

export function isClosedIssueStatus(value: string | null | undefined): boolean {
  return typeof value === 'string' && CLOSED_ISSUE_STATUS_SET.has(value);
}

/**
 * Normalizes canonical and legacy issue status strings into the 4 canonical states:
 * `todo | doing | done | cancelled`.
 * Returns `null` if the value is not a recognized status.
 */
export function normalizeIssueStatus(
  raw: string | null | undefined,
  meta?: Record<string, unknown> | null,
): CanonicalIssueStatus | null {
  if (typeof raw !== 'string') return null;
  const s = raw.trim().toLowerCase();
  if (!s) return null;
  if (s === 'todo' || s === 'doing' || s === 'done' || s === 'cancelled') {
    return s;
  }
  if (s === 'canceled' || s === 'not_planned') return 'cancelled';
  if (s === 'completed') return 'done';
  if (s === 'in_progress') return 'doing';
  if (s === 'blocked') return 'todo';
  if (s === 'open') {
    const stage = typeof meta?.stage === 'string' ? meta.stage.trim().toLowerCase() : '';
    if (stage === 'doing' || stage === 'in_progress') return 'doing';
    return 'todo';
  }
  if (s === 'closed') {
    const reason = String(meta?.closeReason ?? meta?.reason ?? '').trim().toLowerCase();
    if (reason === 'not_planned' || reason === 'cancelled' || reason === 'canceled') {
      return 'cancelled';
    }
    return 'done';
  }
  return null;
}

export function parseParticipants(raw: unknown): string[] {
  let list: unknown[] = [];
  if (Array.isArray(raw)) {
    list = raw;
  } else if (typeof raw === 'string' && raw.trim()) {
    const parsed = safeParseJson(raw);
    if (Array.isArray(parsed)) list = parsed;
    else if (parsed === undefined) list = raw.split(',');
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export function normalizeDeferUntil(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return null;
    const n = Math.trunc(raw);
    return n === -1 || n > 0 ? n : null;
  }
  if (typeof raw === 'string') {
    const t = raw.trim().toLowerCase();
    if (!t || t === 'none' || t === 'null' || t === 'clear') return null;
    if (t === 'forever' || t === '-1') return -1;
    if (/^\d+$/.test(t)) {
      const n = Number(t);
      return Number.isFinite(n) && n > 0 ? Math.trunc(n) : null;
    }
    const parsed = Date.parse(t);
    return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : null;
  }
  return null;
}

export function isIssueDeferred(
  deferUntil: number | null | undefined,
  now: number = Date.now(),
): boolean {
  if (deferUntil === null || deferUntil === undefined) return false;
  return deferUntil === -1 || (Number.isFinite(deferUntil) && deferUntil > now);
}

const STRICT_ISSUE_ID_RE = /^I[1-9]\d{0,6}$/i;

/**
 * Validates and normalizes an explicit issue ID (`/^I[1-9]\d{0,6}$/i` -> uppercase `I[1-9]\d*`).
 * Returns `null` when explicitly cleared (`null` or empty string), or `undefined` when invalid.
 */
export function normalizeIssueId(raw: unknown): string | null | undefined {
  if (raw === null) return null;
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return STRICT_ISSUE_ID_RE.test(trimmed) ? trimmed.toUpperCase() : undefined;
}

export function requireValidIssueId(raw: unknown): string | null {
  const normalized = normalizeIssueId(raw);
  if (normalized === undefined) {
    const err = new Error(`Invalid issueId: ${JSON.stringify(raw)} (expected I<positive-int> or null)`) as Error & { code?: string };
    err.code = 'INVALID_ARGUMENT';
    throw err;
  }
  return normalized;
}

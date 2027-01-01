import { EMPTY_OBJ, parseJsonObject, safeParseJson as baseSafeParseJson } from './db.ts';
import {
  isClosedIssueStatus,
  normalizeIssueStatus,
  parseParticipants,
  resolveEffectiveOwnerSignal,
  type OwnerSignal,
} from './issue-status.ts';

export const TERMINAL_ACTOR_STATUSES = new Set([
  'exited',
  'killed',
  'stopped',
  'failed',
  'closed',
]);

export interface RawIssueProjectionRow {
  id: string;
  num: number;
  title: string;
  body: string;
  status: string;
  priority: number;
  assignee_id: string | null;
  lead_actor_id?: string | null;
  lead_epoch?: number | null;
  parent_id: string | null;
  created_by?: string;
  participants?: string;
  defer_until?: number | null;
  created_at: number;
  updated_at: number;
  meta: string;
  owner_exposed_at?: number | null;
  owner_signal?: string | null;
  notify_at?: number | null;
  /** Optional bounded body preview projected by slim SQL list queries (max 300 chars). */
  body_preview?: string | null;
}

export interface RawSyncActionRow {
  seq: number;
  ts: number;
  entity_type: string;
  entity_id: string;
  op: string;
  payload: string;
}

export interface DecodedSyncAction {
  seq: number;
  ts: number;
  entity_type: string;
  entity_id: string;
  op: string;
  payload: unknown;
}

export interface DecodedIssueRecord {
  id: string;
  num: number;
  handle: string;
  no: number;
  title: string;
  body: string;
  status: string;
  state: 'open' | 'closed';
  stage: string | null;
  open: boolean;
  column: 'doing' | 'queued' | 'done';
  priority: number;
  assignee_id: string | null;
  lead_actor_id?: string | null;
  lead_epoch?: number | null;
  parent_id: string | null;
  assignee: string | null;
  parent: string | null;
  created_by?: string;
  createdBy?: string;
  participants: string[];
  defer_until: number | null;
  deferUntil: number | null;
  owner_exposed_at?: number | null;
  owner_signal: OwnerSignal;
  ownerSignal: OwnerSignal;
  notify_at: number;
  notifyAt: number;
  created_at: number;
  updated_at: number;
  createdAt: number;
  updatedAt: number;
  stateAt: number;
  meta: Record<string, unknown>;
  sources: string[];
  blockedBy: string[];
  dependsOn: string[];
  blocks: string[];
}

export interface ReportCostBreakdown {
  total: number;
  own: number;
  ownUnknown: number;
  workers: Array<{ name: string; spent: number; why: string; unknown: number }>;
  since: number;
}

/**
 * Fast-path JSON parser returning `EMPTY_OBJ` for empty/`'{}'`, `[]` for `'[]'`,
 * and `{}` on invalid JSON or JSON `null` (never throws, never returns `null` or `undefined`).
 */
export function safeParseJsonOrEmpty(raw: string | null | undefined): unknown {
  if (!raw || raw === '{}') return EMPTY_OBJ;
  if (raw === '[]') return [];
  const parsed = baseSafeParseJson(raw);
  return parsed === undefined || parsed === null ? {} : parsed;
}

export function extractIssueStage(meta: Record<string, unknown> | undefined): string | null {
  return typeof meta?.stage === 'string' && meta.stage.trim() ? meta.stage.trim() : null;
}

export function mergeBlockedBy(
  ...sources: Array<readonly unknown[] | undefined>
): string[] {
  const out: string[] = [];
  for (const list of sources) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (typeof item === 'string') {
        const t = item.trim();
        if (t && !out.includes(t)) out.push(t);
      }
    }
  }
  return out;
}

export function resolveIssueCreatedBy(
  rawCreatedByInput: string | null | undefined,
  meta: Record<string, unknown>,
): string | undefined {
  const rawCreatedBy = typeof rawCreatedByInput === 'string' ? rawCreatedByInput.trim() : '';
  const metaCreatedBy =
    (typeof meta.created_by === 'string' && meta.created_by.trim()) ||
    (typeof meta.createdBy === 'string' && meta.createdBy.trim()) ||
    '';
  return (rawCreatedBy && rawCreatedBy !== 'root' ? rawCreatedBy : metaCreatedBy || rawCreatedBy) || undefined;
}

export function mapRawIssueRow(row: RawIssueProjectionRow): DecodedIssueRecord {
  const meta = row.meta && row.meta !== '{}' ? parseJsonObject(row.meta) : {};
  const closed = isClosedIssueStatus(row.status);
  const canonical = normalizeIssueStatus(row.status, meta) ?? (closed ? 'done' : 'todo');
  const state: 'open' | 'closed' = closed ? 'closed' : 'open';
  const stage = extractIssueStage(meta);
  const participants = parseParticipants(row.participants ?? meta.participants);
  const deferUntil =
    typeof row.defer_until === 'number' && Number.isFinite(row.defer_until)
      ? row.defer_until
      : null;
  const createdBy = resolveIssueCreatedBy(row.created_by, meta);
  const column: 'doing' | 'queued' | 'done' =
    closed
      ? 'done'
      : canonical === 'doing' || stage === 'doing'
          ? 'doing'
          : 'queued';
  const ownerSignal = resolveEffectiveOwnerSignal({
    status: row.status,
    owner_signal: row.owner_signal ?? null,
    assignee_id: row.assignee_id,
    meta,
  });
  const notifyAt =
    typeof row.notify_at === 'number' && Number.isFinite(row.notify_at) && row.notify_at > 0
      ? Number(row.notify_at)
      : 0;
  return {
    id: row.id,
    num: Number(row.num),
    handle: row.id,
    no: Number(row.num),
    title: row.title,
    body: row.body,
    status: row.status,
    state,
    stage,
    open: !closed,
    column,
    priority: Number(row.priority),
    assignee_id: row.assignee_id,
    lead_actor_id: row.lead_actor_id ?? null,
    lead_epoch: Number(row.lead_epoch ?? 0),
    parent_id: row.parent_id,
    assignee: row.assignee_id,
    parent: row.parent_id,
    ...(createdBy ? { created_by: createdBy, createdBy } : {}),
    participants,
    defer_until: deferUntil,
    deferUntil,
    owner_exposed_at: row.owner_exposed_at ?? null,
    owner_signal: ownerSignal,
    ownerSignal,
    notify_at: notifyAt,
    notifyAt,
    created_at: Number(row.created_at),
    updated_at: Number(row.updated_at),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    stateAt: Number(row.updated_at),
    meta,
    sources: [],
    blockedBy: [],
    dependsOn: [],
    blocks: [],
  };
}

export function mapRawSyncAction(row: RawSyncActionRow): DecodedSyncAction {
  return {
    seq: Number(row.seq),
    ts: Number(row.ts),
    entity_type: row.entity_type,
    entity_id: row.entity_id,
    op: row.op,
    payload: safeParseJsonOrEmpty(row.payload),
  };
}

const FEED_TEXT_FIELDS = ['text', 'body', 'goal', 'message', 'summary'] as const;

export function extractFeedText(payload: unknown): string {
  if (typeof payload === 'string') return payload;
  if (payload && typeof payload === 'object') {
    const obj = payload as Record<string, unknown>;
    let fallback: string | null = null;
    for (const key of FEED_TEXT_FIELDS) {
      const val = obj[key];
      if (typeof val === 'string') {
        if (val.trim()) return val;
        if (fallback === null) fallback = val;
      }
    }
    if (fallback !== null) return fallback;
  }
  return '';
}

export function makeIssuePreview(body: string, maxLen = 300): string {
  const trimmed = body.trim();
  if (!trimmed) return '';
  return trimmed.length <= maxLen ? trimmed : trimmed.slice(0, maxLen);
}

export function firstLineTitle(text: string, maxLen = 80): string {
  const trimmed = text.trim();
  if (!trimmed) return '';
  const firstLine = trimmed.split(/\r?\n/)[0]?.trim() ?? '';
  if (firstLine.length <= maxLen) return firstLine;
  return `${firstLine.slice(0, maxLen)}…`;
}

export function isHarnessNoiseInput(text: string): boolean {
  const t = text.trim();
  if (!t) return true;
  if (t.startsWith('stale:')) return true;
  if (t.startsWith('context:')) return true;
  if (/^agent\d+\s+(?:exited|compacted|filed|closed|updated)\b/.test(t)) return true;
  if (t.startsWith('Master 从记忆里')) return true;
  if (t.startsWith('[harness')) return true;
  if (t.startsWith('<harness-')) return true;
  return false;
}

const SYSTEM_ALERT_KINDS = new Set(['alert', 'engine_halt_alert', 'system_alert']);
const SYSTEM_ALERT_EVENT_RE = /^(?:runner\.|turn\.retry_exhausted|engine\.|system\.)/i;
const RUNTIME_ALERT_TEXT_RE = /^(?:WARN|CRITICAL):\s*Runtime\b/i;

export function isSystemAlertKind(kind: unknown): boolean {
  return typeof kind === 'string' && SYSTEM_ALERT_KINDS.has(kind.trim().toLowerCase());
}

export function isSystemAlertEvent(event: unknown): boolean {
  return typeof event === 'string' && SYSTEM_ALERT_EVENT_RE.test(event.trim());
}

export function classifySystemFeedItem(
  text: string,
  meta: Record<string, unknown> = EMPTY_OBJ as Record<string, unknown>,
  senderId?: string,
  inboxKind?: string,
): 'hook' | 'external' | 'system' | null {
  const t = text.trim();
  const isHookText = /^Hook\s+[a-z0-9._-]+\s*\(/i.test(t);
  const block = typeof meta.block === 'string' ? meta.block : '';
  if (block.startsWith('external-')) return isHookText ? 'hook' : 'external';
  if (block.startsWith('harness-')) return isHookText ? 'hook' : 'system';
  if (
    isSystemAlertKind(inboxKind) ||
    isSystemAlertKind(meta.kind) ||
    meta.alert === true ||
    isSystemAlertEvent(meta.event)
  ) {
    return 'system';
  }
  if (
    senderId === 'harness' ||
    senderId === 'system' ||
    senderId === 'alert' ||
    senderId === 'hook' ||
    senderId?.startsWith('hook:')
  ) {
    return isHookText || senderId === 'hook' || senderId?.startsWith('hook:') ? 'hook' : 'system';
  }
  if (senderId === 'external') return isHookText ? 'hook' : 'external';
  const metaKind = typeof meta.kind === 'string' ? meta.kind.toLowerCase() : '';
  if (metaKind === 'hook') return 'hook';
  if (metaKind === 'external') return 'external';
  if (metaKind === 'system' || metaKind === 'event') return isHookText ? 'hook' : 'system';
  if (isHookText) return 'hook';
  if (/^\[Pi Plus\]/i.test(t)) return 'system';
  if (/^(?:window|compact|since you started):/i.test(t)) return 'system';
  if (RUNTIME_ALERT_TEXT_RE.test(t)) return 'system';
  if (/^<external-/i.test(t)) return 'external';
  return null;
}

export function inferAuthorFromMeta(
  meta: Record<string, unknown>,
  fallbackKind = 'web',
  fallbackHuman = true,
): { kind: string; human: boolean } {
  if (meta.author && typeof meta.author === 'object' && !Array.isArray(meta.author)) {
    const a = meta.author as Record<string, unknown>;
    return {
      kind: typeof a.kind === 'string' && a.kind.trim() ? a.kind.trim() : fallbackKind,
      human: typeof a.human === 'boolean' ? a.human : fallbackHuman,
    };
  }
  const channel =
    typeof meta.channel === 'string' && meta.channel.trim()
      ? meta.channel.trim()
      : typeof meta.source === 'string' && meta.source.trim()
        ? meta.source.trim()
        : fallbackKind;
  return { kind: channel, human: fallbackHuman };
}

export function extractReportCost(
  meta: Record<string, unknown>,
  costCents: number | undefined,
  at: number,
): ReportCostBreakdown {
  if (meta.cost && typeof meta.cost === 'object' && !Array.isArray(meta.cost)) {
    const c = meta.cost as Record<string, unknown>;
    return {
      total: typeof c.total === 'number' ? c.total : 0,
      own: typeof c.own === 'number' ? c.own : 0,
      ownUnknown: typeof c.ownUnknown === 'number' ? c.ownUnknown : 0,
      workers: Array.isArray(c.workers)
        ? (c.workers as Array<{ name: string; spent: number; why: string; unknown: number }>)
        : [],
      since: typeof c.since === 'number' ? c.since : at,
    };
  }
  const dollars = Number.isFinite(Number(costCents)) ? Number(costCents) / 100 : 0;
  return {
    total: dollars,
    own: dollars,
    ownUnknown: 0,
    workers: [],
    since: at,
  };
}

export function inferRecordKind(name: string): string {
  if (name.startsWith('tool')) return 'tool';
  if (name.startsWith('note')) return 'note';
  if (name.startsWith('input')) return 'input';
  if (name.startsWith('message')) return 'message';
  return 'trace';
}

export function sliceRecordText(
  fullText: string,
  opts: { from?: number; lines?: string },
): { text: string; from: number; next: number | null; total: number } {
  const total = fullText.length;

  if (opts.lines) {
    const m = /^(\d+)(?:-(\d+))?$/.exec(opts.lines.trim());
    if (m) {
      const startLine = Math.max(1, Number.parseInt(m[1]!, 10));
      const endLine = m[2] ? Math.max(startLine, Number.parseInt(m[2], 10)) : startLine;
      const allLines = fullText.split('\n');
      const sliced = allLines.slice(startLine - 1, endLine).join('\n');
      return {
        text: sliced,
        from: startLine,
        next: endLine < allLines.length ? endLine + 1 : null,
        total: allLines.length,
      };
    }
  }

  const from = Math.max(0, Math.min(total, opts.from ?? 0));
  const text = from > 0 ? fullText.slice(from) : fullText;
  return {
    text,
    from,
    next: null,
    total,
  };
}

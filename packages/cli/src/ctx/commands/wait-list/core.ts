import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { BackgroundTaskSnapshot } from '../../../../../execd/src/index.ts';
import { KernelClient } from '../../kernel-client.ts';
import type { KernelRequest } from '../../kernel-client.ts';
import {
  assertRuntimeResource,
  isWindowsNamedPipe,
  normalizeWindowsNamedPipe,
  probeUnixSocket,
  resolveIpcEndpoint,
  parseWhenTime,
} from '../../../../../platform/src/index.ts';
import {
  canActorReadInboxActors,
  collectVisibleInboxActorIds,
  isClosedIssueStatus,
  isOwnerInboxMessage,
  queryWaitTargetState,
  type WaitTargetState,
} from '../../../../../store/src/index.ts';
import {
  assertAllowedFlags,
  getBoolFlag,
  getIntFlag,
  getStringFlag,
  hasTable,
  parseCliArgs,
  parsePositiveLimitFlag,
  requireCsvFlagValues,
  requireOptionalStringFlag,
  stripLongFlags,
  withKernelClient,
  withReadOnlyDb,
  withReadOnlyDbOrProxy,
  writeOutput,
  type CtxEnv,
  type ParsedCliArgs,
} from '../../env.ts';
import { formatCompactTimestamp } from '../context-log.ts';

export interface WaitListItem {
  id: string;
  actor_id: string;
  wait_kind: string;
  target_id: string | null;
  until_at: number | null;
  next_hint: string;
  status: string;
  created_at: number;
  fired_at: number | null;
}

export interface QueryActorWaitsOptions {
  all?: boolean;
  actor?: string;
  statuses?: readonly string[];
  limit?: number;
}

const VALID_WAIT_STATUSES = ['waiting', 'fired', 'cancelled'] as const;
export const VALID_WAIT_STATUS_SET = new Set<string>(VALID_WAIT_STATUSES);
export const WAIT_LIST_FLAGS = new Set(['help', 'json', 'all', 'actor', 'status', 'limit', 'l', 'list']);
export const WAIT_FLAGS = new Set(['help', 'json', 'next', 'register-only', 'async', 'timeout', 'poll-ms', 'list', 'all']);
export const DEFAULT_WAIT_LIST_LIMIT = 50;
export const MAX_WAIT_LIST_LIMIT = 500;
export const WAIT_POLL_BACKOFF_MS = [25, 50, 100, 250] as const;

export function computeWaitPollDelayMs(
  attempt: number,
  remainingMs: number,
  basePollMs?: number,
): number {
  const clampedRemaining = Math.max(1, remainingMs);
  let rawDelay: number;
  if (basePollMs === undefined || basePollMs === WAIT_POLL_BACKOFF_MS[0]) {
    const idx = Math.min(Math.max(0, Math.floor(attempt)), WAIT_POLL_BACKOFF_MS.length - 1);
    rawDelay = WAIT_POLL_BACKOFF_MS[idx]!;
  } else {
    const initial = Math.max(1, Math.floor(basePollMs));
    const cap = Math.max(WAIT_POLL_BACKOFF_MS[WAIT_POLL_BACKOFF_MS.length - 1]!, initial);
    const scaled = initial * 2 ** Math.min(Math.max(0, Math.floor(attempt)), 10);
    rawDelay = Math.min(cap, scaled);
  }
  return Math.min(rawDelay, clampedRemaining);
}
const WAIT_LIST_ARGS =
  'ctx wait list [--all] [--actor ID] [--status waiting|fired|cancelled|all] [--limit N] [--json]';
export const WAIT_LIST_USAGE = `Usage: ${WAIT_LIST_ARGS}`;
export const WAIT_USAGE =
  'Usage:\n  ctx wait <actorId|issue:I1|agent:a1|until:5s|owner> [--next TEXT] [--register-only] [--timeout MS] [--json]\n  ctx wait --all [--next TEXT] [--register-only] [--json]\n  ctx wait extend <bgId> [--by 15m] [--json]\n  ' + WAIT_LIST_ARGS;

const INVALID_WAIT_TARGET_SENTINELS = new Set(['undefined', 'null', 'nan']);

function makeInvalidWaitArgumentError(message: string): Error & { code: string } {
  const err = new Error(message) as Error & { code: string };
  err.code = 'INVALID_ARGUMENT';
  return err;
}

function validateWaitTargetId(kind: 'agent' | 'issue', rawTargetId: unknown): string {
  if (typeof rawTargetId !== 'string') throw makeInvalidWaitArgumentError(`Missing ${kind} id in wait spec`);
  const trimmed = rawTargetId.trim();
  if (!trimmed) throw makeInvalidWaitArgumentError(`Missing ${kind} id in wait spec`);
  if (/[\r\n]/.test(trimmed)) throw makeInvalidWaitArgumentError(`Invalid ${kind} wait target ${JSON.stringify(trimmed)}: contains newline (expected a single-line ${kind} ID).`);
  if (/[\x00-\x1f\x7f]/.test(trimmed)) throw makeInvalidWaitArgumentError(`Invalid ${kind} wait target ${JSON.stringify(trimmed)}: contains control characters.`);
  if (/\s/.test(trimmed)) throw makeInvalidWaitArgumentError(`Invalid ${kind} wait target ${JSON.stringify(trimmed)}: contains whitespace (expected a single ${kind} ID).`);
  if (trimmed.includes(',')) throw makeInvalidWaitArgumentError(`Invalid ${kind} wait target ${JSON.stringify(trimmed)}: contains comma (pass one target ID per wait, not a comma-separated list).`);
  if (INVALID_WAIT_TARGET_SENTINELS.has(trimmed.toLowerCase())) throw makeInvalidWaitArgumentError(`Invalid ${kind} wait target ${JSON.stringify(trimmed)}: placeholder value is not a valid ${kind} ID.`);
  return trimmed;
}

type ParsedWaitSpec = { waitKind: 'agent' | 'issue' | 'until' | 'owner'; targetId: string | null; untilAt: number | null };

export function parseWaitSpec(spec: string, now: number = Date.now()): ParsedWaitSpec {
  if (typeof spec !== 'string') throw makeInvalidWaitArgumentError(`Unsupported wait spec: ${JSON.stringify(spec)}`);
  const trimmed = spec.trim();
  if (!trimmed) throw makeInvalidWaitArgumentError('Wait spec cannot be empty');
  if (/[\r\n]/.test(trimmed)) throw makeInvalidWaitArgumentError(`Invalid wait spec ${JSON.stringify(trimmed)}: contains newline (expected a single-line wait spec).`);
  if (trimmed === 'owner') return { waitKind: 'owner', targetId: 'user', untilAt: null };
  if (trimmed.startsWith('issue:')) return { waitKind: 'issue', targetId: validateWaitTargetId('issue', trimmed.slice('issue:'.length)), untilAt: null };
  if (trimmed.startsWith('agent:')) return { waitKind: 'agent', targetId: validateWaitTargetId('agent', trimmed.slice('agent:'.length)), untilAt: null };
  if (trimmed.startsWith('until:')) return { waitKind: 'until', targetId: null, untilAt: parseWhenTime(trimmed.slice('until:'.length).trim(), now) };
  throw makeInvalidWaitArgumentError(`Unsupported wait spec: ${JSON.stringify(spec)}`);
}

export interface RawActorWaitRow {
  id: string;
  actor_id: string;
  wait_kind: string;
  target_id: string | null;
  until_at: number | bigint | null;
  next_hint: string | null;
  status: string;
  created_at: number | bigint;
  fired_at: number | bigint | null;
}

export function normalizeWaitSpecArg(rawSpec: string): string {
  const trimmed = rawSpec.trim();
  if (!trimmed) {
    throw new Error('Invalid wait target: target cannot be empty.');
  }
  if (/[\r\n]/.test(trimmed)) {
    throw new Error(
      `Invalid wait target ${JSON.stringify(trimmed)}: contains newline (expected a single-line wait target).`,
    );
  }
  if (trimmed.startsWith('until:')) {
    const rawTime = trimmed.slice('until:'.length).trim();
    const cleaned = rawTime.replace(/^(?:in\s+|\+\s*)/i, '').replace(/^\+\s*/, '').trim();
    return `until:${cleaned || rawTime}`;
  }
  if (trimmed === 'owner') {
    return 'owner';
  }
  if (trimmed.startsWith('issue:')) {
    return `issue:${validateWaitTargetId('issue', trimmed.slice('issue:'.length))}`;
  }
  if (trimmed.startsWith('agent:')) {
    return `agent:${validateWaitTargetId('agent', trimmed.slice('agent:'.length))}`;
  }
  if (/^I\d+$/.test(trimmed)) {
    return `issue:${trimmed}`;
  }
  return `agent:${validateWaitTargetId('agent', trimmed)}`;
}

/**
 * Queries `actor_waits` with RBAC scoping mirroring `inbox.ts` (`collectVisibleInboxActorIds`).
 * Returns `[]` gracefully when `actor_waits` does not exist on minimal test DBs, while still
 * enforcing RBAC on explicit `--actor` requests.
 */
export function queryActorWaits(
  db: DatabaseSync,
  viewerActorId: string,
  opts: QueryActorWaitsOptions = {},
): WaitListItem[] {
  const clauses: string[] = [];
  const params: Array<string | number> = [];

  if (opts.actor) {
    if (!canActorReadInboxActors(db, viewerActorId, [opts.actor])) {
      throw new Error(
        `Permission denied: actor "${viewerActorId}" cannot view waits for "${opts.actor}".`,
      );
    }
    clauses.push('actor_id = ?');
    params.push(opts.actor);
  } else if (opts.all) {
    const visible = collectVisibleInboxActorIds(db, viewerActorId);
    if (visible !== null) {
      const ids = [...visible];
      if (ids.length === 0) return [];
      clauses.push(`actor_id IN (${ids.map(() => '?').join(', ')})`);
      params.push(...ids);
    }
  } else {
    clauses.push('actor_id = ?');
    params.push(viewerActorId);
  }

  if (!hasTable(db, 'actor_waits')) return [];

  const statuses = opts.statuses?.filter(Boolean) ?? [];
  if (statuses.length > 0) {
    clauses.push(`status IN (${statuses.map(() => '?').join(', ')})`);
    params.push(...statuses);
  }

  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const limitSql =
    typeof opts.limit === 'number' && Number.isInteger(opts.limit) && opts.limit > 0
      ? ' LIMIT ?'
      : '';
  if (limitSql) params.push(opts.limit!);

  const rows = db
    .prepare(
      `SELECT id, actor_id, wait_kind, target_id, until_at, next_hint, status, created_at, fired_at
       FROM actor_waits ${where}
       ORDER BY created_at DESC, id ASC${limitSql}`,
    )
    .all(...params) as unknown as RawActorWaitRow[];

  return rows.map(mapRawActorWaitRow);
}

export function mapRawActorWaitRow(r: RawActorWaitRow): WaitListItem {
  return {
    id: String(r.id),
    actor_id: String(r.actor_id),
    wait_kind: String(r.wait_kind),
    target_id: r.target_id !== null && r.target_id !== undefined ? String(r.target_id) : null,
    until_at: r.until_at !== null && r.until_at !== undefined ? Number(r.until_at) : null,
    next_hint: typeof r.next_hint === 'string' ? r.next_hint : '',
    status: String(r.status),
    created_at: Number(r.created_at),
    fired_at: r.fired_at !== null && r.fired_at !== undefined ? Number(r.fired_at) : null,
  };
}

/**
 * Looks up a single `actor_waits` row by ID with subtree RBAC matching `queryActorWaits`.
 * Returns `null` when not found (or table absent); throws on permission denial.
 */
export function queryActorWaitById(
  db: DatabaseSync,
  viewerActorId: string,
  waitId: string,
): WaitListItem | null {
  if (!hasTable(db, 'actor_waits')) return null;
  const row = db
    .prepare(
      `SELECT id, actor_id, wait_kind, target_id, until_at, next_hint, status, created_at, fired_at
       FROM actor_waits WHERE id = ? LIMIT 1`,
    )
    .get(waitId) as RawActorWaitRow | undefined;
  if (!row) return null;
  const item = mapRawActorWaitRow(row);
  if (!canActorReadInboxActors(db, viewerActorId, [item.actor_id])) {
    throw new Error(
      `Permission denied: actor "${viewerActorId}" cannot view wait "${item.id}".`,
    );
  }
  return item;
}

function formatWaitTarget(w: WaitListItem): string {
  return w.wait_kind === 'until'
    ? `until:${w.until_at !== null ? formatCompactTimestamp(w.until_at) : (w.target_id ?? '-')}`
    : w.target_id
      ? `${w.wait_kind}:${w.target_id}`
      : w.wait_kind;
}

export function formatWaitLine(w: WaitListItem): string {
  const targetPart = formatWaitTarget(w);
  const nextPart = w.next_hint.trim() ? ` · next=${w.next_hint.trim()}` : '';
  return `${w.id} · [${w.status}] · ${w.actor_id} waiting on ${targetPart} · since ${formatCompactTimestamp(w.created_at)}${nextPart}`;
}

export function formatWaitDetail(w: WaitListItem): string {
  const lines = [
    `${w.id} [${w.status}] actor=${w.actor_id} target=${formatWaitTarget(w)}`,
    [
      `created=${formatCompactTimestamp(w.created_at)}`,
      ...(w.until_at !== null ? [`until=${formatCompactTimestamp(w.until_at)}`] : []),
      ...(w.fired_at !== null ? [`fired=${formatCompactTimestamp(w.fired_at)}`] : []),
    ].join(' '),
  ];
  if (w.next_hint.trim()) lines.push(`next: ${w.next_hint.trim()}`);
  return lines.join('\n');
}

export function parseWaitStatusFilter(
  parsed: ParsedCliArgs,
): { statuses: string[]; label: string | string[]; isAll: boolean } {
  const parts = requireCsvFlagValues(parsed, ['status'], '--status', {
    missingMessage: `Invalid --status value: expected waiting|fired|cancelled|all. ${WAIT_LIST_USAGE}`,
    emptyMessage: (raw) =>
      `Invalid --status value ${JSON.stringify(raw)}: expected waiting|fired|cancelled|all. ${WAIT_LIST_USAGE}`,
  });
  if (!parts) {
    return { statuses: ['waiting'], label: 'waiting', isAll: false };
  }
  const out: string[] = [];
  let sawAll = false;
  for (const part of parts) {
    const norm = part.toLowerCase();
    if (norm === 'all') {
      sawAll = true;
    } else if (VALID_WAIT_STATUS_SET.has(norm)) {
      if (!out.includes(norm)) out.push(norm);
    } else {
      throw new Error(
        `Invalid --status value ${JSON.stringify(part)}: expected waiting|fired|cancelled|all. ${WAIT_LIST_USAGE}`,
      );
    }
  }
  if (sawAll) return { statuses: [], label: 'all', isAll: true };
  return { statuses: out, label: out.length === 1 ? out[0] : out, isAll: false };
}

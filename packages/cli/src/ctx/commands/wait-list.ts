import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { BackgroundTaskSnapshot } from '../../../../execd/src/index.ts';
import { KernelClient } from '../kernel-client.ts';
import type { KernelRequest } from '../kernel-client.ts';
import {
  assertRuntimeResource,
  isWindowsNamedPipe,
  normalizeWindowsNamedPipe,
  probeUnixSocket,
  resolveIpcEndpoint,
  parseWhenTime,
} from '../../../../platform/src/index.ts';
import {
  canActorReadInboxActors,
  collectVisibleInboxActorIds,
  isClosedIssueStatus,
  isOwnerInboxMessage,
  queryWaitTargetState,
  type WaitTargetState,
} from '../../../../store/src/index.ts';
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
} from '../env.ts';
import { formatCompactTimestamp } from './context-log.ts';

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
const VALID_WAIT_STATUS_SET = new Set<string>(VALID_WAIT_STATUSES);
const WAIT_LIST_FLAGS = new Set(['help', 'json', 'all', 'actor', 'status', 'limit', 'l', 'list']);
const WAIT_FLAGS = new Set(['help', 'json', 'next', 'register-only', 'async', 'timeout', 'poll-ms', 'list', 'all']);
const DEFAULT_WAIT_LIST_LIMIT = 50;
const MAX_WAIT_LIST_LIMIT = 500;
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
const WAIT_LIST_USAGE = `Usage: ${WAIT_LIST_ARGS}`;
const WAIT_USAGE =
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

function parseWaitSpec(spec: string, now: number = Date.now()): ParsedWaitSpec {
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

function parseWaitStatusFilter(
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

export async function cmdWaitList(argv: string[], ctxEnv: CtxEnv): Promise<number> {
  const parsed = parseCliArgs(argv, { booleanFlags: ['all', 'list'] });
  if (getBoolFlag(parsed, 'help')) {
    process.stdout.write(`${WAIT_LIST_USAGE}\n`);
    return 0;
  }
  assertAllowedFlags(parsed, WAIT_LIST_FLAGS, 'ctx wait list', WAIT_LIST_USAGE, { inline: true });
  if (parsed.positionals.length > 0) {
    throw new Error(
      `Unexpected argument ${JSON.stringify(parsed.positionals[0])} for "ctx wait list". ${WAIT_LIST_USAGE}`,
    );
  }

  const asJson = getBoolFlag(parsed, 'json');
  const showAll = getBoolFlag(parsed, 'all');
  getBoolFlag(parsed, 'list');

  if (parsed.danglingFlags?.has('actor') || parsed.flags.get('actor') === true) {
    throw new Error(`Missing value for --actor. ${WAIT_LIST_USAGE}`);
  }
  const explicitActor = getStringFlag(parsed, 'actor')?.trim() || undefined;
  if (parsed.flags.has('actor') && !explicitActor) {
    throw new Error(`Missing value for --actor. ${WAIT_LIST_USAGE}`);
  }
  if (showAll && explicitActor) {
    throw new Error(`Cannot combine --all with --actor on "ctx wait list". ${WAIT_LIST_USAGE}`);
  }

  const limit = parsePositiveLimitFlag(parsed, 'limit', {
    aliases: ['l'],
    defaultValue: DEFAULT_WAIT_LIST_LIMIT,
    max: MAX_WAIT_LIST_LIMIT,
  });

  const { statuses, label: statusLabel, isAll: isAllStatus } = parseWaitStatusFilter(parsed);

  const waits = await withReadOnlyDbOrProxy(
    ctxEnv,
    (db) =>
      queryActorWaits(db, ctxEnv.actorId, {
        all: showAll,
        actor: explicitActor,
        statuses: isAllStatus ? undefined : statuses,
        limit,
      }),
    async (client) => {
      const rows = await client.request<RawActorWaitRow[]>({
        op: 'wait.list',
        ...(showAll ? { showAll: true } : {}),
        ...(explicitActor ? { targetActorId: explicitActor } : {}),
        ...(!isAllStatus && statuses.length > 0 ? { statuses } : {}),
        limit,
      });
      return rows.map(mapRawActorWaitRow);
    },
  );

  const actorField = showAll && !explicitActor ? null : (explicitActor ?? ctxEnv.actorId);
  const payload = { actor: actorField, status: statusLabel, limit, waits };
  const isDefaultWaiting = !isAllStatus && statuses.length === 1 && statuses[0] === 'waiting';
  const formatted =
    waits.length === 0
      ? isDefaultWaiting
        ? 'no active waits'
        : '(no matching waits)'
      : waits.map(formatWaitLine).join('\n');

  writeOutput(payload, asJson, formatted);
  return 0;
}

const WAIT_PRE_PARSE_BOOL_FLAGS = new Set([
  'all', 'list', 'register-only', 'async',
]);
const WAIT_LIST_SUBCOMMANDS = new Set(['list', 'ls', 'ps']);

function extractListSubcommandArgs(argv: string[]): string[] | null {
  const ddIdx = argv.indexOf('--');
  const head = ddIdx === -1 ? argv : argv.slice(0, ddIdx);
  const pre = parseCliArgs(head, { booleanFlags: WAIT_PRE_PARSE_BOOL_FLAGS });
  if (getBoolFlag(pre, 'list')) {
    return stripLongFlags(argv, ['list']);
  }
  const firstPos = pre.positionals[0];
  if (firstPos && WAIT_LIST_SUBCOMMANDS.has(firstPos)) {
    const posIdx = pre.positionalIndices[0];
    if (posIdx !== undefined) {
      return [...argv.slice(0, posIdx), ...argv.slice(posIdx + 1)];
    }
  }
  return null;
}

const WAIT_EXTEND_SUBCOMMANDS = new Set(['extend', 'renew']);

function extractExtendSubcommandArgs(argv: string[]): string[] | null {
  const ddIdx = argv.indexOf('--');
  const head = ddIdx === -1 ? argv : argv.slice(0, ddIdx);
  const pre = parseCliArgs(head, { booleanFlags: WAIT_PRE_PARSE_BOOL_FLAGS });
  const firstPos = pre.positionals[0];
  if (firstPos && WAIT_EXTEND_SUBCOMMANDS.has(firstPos)) {
    const posIdx = pre.positionalIndices[0];
    if (posIdx !== undefined) {
      return [...argv.slice(0, posIdx), ...argv.slice(posIdx + 1)];
    }
  }
  return null;
}

export async function cmdWait(argv: string[], ctxEnv: CtxEnv): Promise<number> {
  const extendArgs = extractExtendSubcommandArgs(argv);
  if (extendArgs !== null) {
    return cmdBgExtend(extendArgs, ctxEnv);
  }
  const listArgs = extractListSubcommandArgs(argv);
  if (listArgs !== null) {
    return cmdWaitList(listArgs, ctxEnv);
  }

  const parsed = parseCliArgs(argv, { booleanFlags: ['register-only', 'async', 'list', 'all'] });
  if (getBoolFlag(parsed, 'help')) {
    process.stdout.write(`${WAIT_USAGE}\n`);
    return 0;
  }
  assertAllowedFlags(parsed, WAIT_FLAGS, 'ctx wait', WAIT_USAGE);
  const asJson = getBoolFlag(parsed, 'json');
  const waitAll = getBoolFlag(parsed, 'all');
  const nextHintFlag = requireOptionalStringFlag(parsed, ['next'], '--next');
  const nextHint = nextHintFlag ?? '';
  const registerOnly = getBoolFlag(parsed, 'register-only', 'async');

  if (waitAll) {
    if (parsed.positionals.length > 0) {
      throw new Error(
        `Cannot combine --all with positional wait target ${JSON.stringify(parsed.positionals[0])} on "ctx wait".\n${WAIT_USAGE}`,
      );
    }
    const pollingOnlyProvided: string[] = [];
    if (parsed.flags.has('timeout')) pollingOnlyProvided.push('--timeout');
    if (parsed.flags.has('poll-ms')) pollingOnlyProvided.push('--poll-ms');
    if (pollingOnlyProvided.length > 0) {
      throw new Error(
        `Cannot combine --all with ${pollingOnlyProvided.join('/')} on "ctx wait" (--all batch-registers non-blocking waits).`,
      );
    }

    const batchRes = await withKernelClient(ctxEnv, async (client) => {
      const [listedActors, existingWaits, pendingInbox] = await Promise.all([
        client.request<{
          actors: Array<{ id: string; kind: string; status: string; parentId?: string | null }>;
        }>({ op: 'actor.list' }),
        client.request<RawActorWaitRow[]>({
          op: 'wait.list',
          statuses: ['waiting'],
          limit: MAX_WAIT_LIST_LIMIT,
        }),
        client
          .request<Array<{ target_actor_id: string; read_urgency?: string | null }>>({
            op: 'inbox.list',
            mode: 'pending',
            showAll: true,
            limit: 1000,
          })
          .catch(() => [] as Array<{ target_actor_id: string; read_urgency?: string | null }>),
      ]);
      const queuedWorkerIds = new Set(
        pendingInbox
          .filter((row) => (row.read_urgency ?? 'normal') !== 'next')
          .map((row) => String(row.target_actor_id)),
      );
      const selfActor = listedActors.actors.find((a) => a.id === ctxEnv.actorId);
      const isCallerRoot = selfActor?.kind === 'root' || ctxEnv.actorId === 'root';
      const activeChildWorkers = listedActors.actors.filter((a) => {
        if (a.kind !== 'worker') return false;
        const isDirectChild = a.parentId === ctxEnv.actorId || (isCallerRoot && a.parentId === 'root');
        if (!isDirectChild) return false;
        if (a.status === 'running' || a.status === 'waiting') return true;
        // Include freshly delegated workers queued to run (status=idle with undrained wakeable inbox),
        // while excluding completed idle workers as well as held/terminal workers.
        return a.status === 'idle' && queuedWorkerIds.has(a.id);
      });
      const alreadyWaitedTargets = new Set(
        existingWaits
          .filter((w) => w.actor_id === ctxEnv.actorId && w.wait_kind === 'agent' && w.status === 'waiting' && w.target_id)
          .map((w) => String(w.target_id)),
      );
      const registered: Array<{ id: string; targetId: string; status: string; seq: number }> = [];
      const skipped: string[] = [];
      for (const worker of activeChildWorkers) {
        if (alreadyWaitedTargets.has(worker.id)) {
          skipped.push(worker.id);
          continue;
        }
        const reg = await client.request<{ id: string; status: string; seq: number }>({
          op: 'wait.register',
          wait: {
            actorId: ctxEnv.actorId,
            waitKind: 'agent',
            targetId: worker.id,
            untilAt: null,
            nextHint,
          },
        });
        registered.push({ id: reg.id, targetId: worker.id, status: reg.status, seq: reg.seq });
      }
      return {
        registered,
        skipped,
        totalActiveWorkers: activeChildWorkers.length,
      };
    });

    const formatted =
      batchRes.registered.length === 0
        ? batchRes.skipped.length > 0
          ? `no new waits registered (${batchRes.skipped.length} active worker(s) already waited)`
          : 'no active child workers to wait for'
        : `registered ${batchRes.registered.length} wait(s): ${batchRes.registered.map((w) => `${w.targetId} (${w.id})`).join(', ')}${batchRes.skipped.length > 0 ? ` (${batchRes.skipped.length} already waited)` : ''}`;
    writeOutput(batchRes, asJson, formatted);
    return 0;
  }

  const rawSpec = parsed.positionals[0];
  if (!rawSpec) {
    throw new Error(WAIT_USAGE);
  }
  if (parsed.positionals.length > 1) {
    throw new Error(`Unexpected extra argument ${JSON.stringify(parsed.positionals[1])} for "ctx wait".\n${WAIT_USAGE}`);
  }

  const specStr = normalizeWaitSpecArg(rawSpec);
  const spec = parseWaitSpec(specStr);

  if (registerOnly) {
    const pollingOnlyProvided: string[] = [];
    if (parsed.flags.has('timeout')) pollingOnlyProvided.push('--timeout');
    if (parsed.flags.has('poll-ms')) pollingOnlyProvided.push('--poll-ms');
    if (pollingOnlyProvided.length > 0) {
      throw new Error(
        `Cannot combine --register-only/--async with ${pollingOnlyProvided.join('/')} on "ctx wait" (--register-only does not poll).`,
      );
    }
    if (spec.waitKind === 'agent' && spec.targetId) {
      const targetId = spec.targetId;
      const targetActor = await withReadOnlyDbOrProxy(
        ctxEnv,
        (db) => {
          const row = db
            .prepare('SELECT id, status FROM actors WHERE id = ? LIMIT 1')
            .get(targetId) as { id: string; status: string } | undefined;
          return row ?? null;
        },
        async (client) => {
          const listed = await client.request<{ actors: Array<{ id: string; status: string }> }>({
            op: 'actor.list',
          });
          const row = listed.actors.find((a) => a.id === targetId);
          return row ? { id: row.id, status: row.status } : null;
        },
      );
      if (!targetActor) {
        const bgHint =
          targetId.startsWith('bg-') || targetId.startsWith('bg_')
            ? ` (background tasks auto-wake without ctx wait; use "ctx wait extend ${targetId}" to extend its deadline)`
            : '';
        const err = new Error(
          `Cannot register agent wait: target actor "${targetId}" does not exist${bgHint}.`,
        ) as Error & { code?: string };
        err.code = 'NOT_FOUND';
        throw err;
      }
      const targetStatus = typeof targetActor.status === 'string' ? targetActor.status.trim().toLowerCase() : '';
      if (targetStatus === 'killed' || targetStatus === 'closed') {
        const err = new Error(
          `Cannot register wait for terminal actor "${targetId}" (status=${targetStatus}).`,
        ) as Error & { code?: string };
        err.code = 'INVALID_STATE';
        throw err;
      }
    }
    const res = await withKernelClient(ctxEnv, (client) =>
      client.request<{ id: string; status: string; seq: number }>({
        op: 'wait.register',
        wait: {
          actorId: ctxEnv.actorId,
          waitKind: spec.waitKind,
          targetId: spec.targetId,
          untilAt: spec.untilAt,
          nextHint,
        },
      }),
    );
    writeOutput(res, asJson, `${res.id} (${res.status})`);
    return 0;
  }

  if (nextHintFlag !== undefined) {
    throw new Error(
      '--next requires --register-only (or --async) on "ctx wait" (blocking wait does not persist a next hint).',
    );
  }

  // Blocking wait mode: poll read-only DB with bounded backoff until satisfied or timeout
  if (parsed.danglingFlags?.has('timeout') || parsed.flags.get('timeout') === true) {
    throw new Error('Missing value for --timeout. Expected positive integer milliseconds.');
  }
  if (parsed.danglingFlags?.has('poll-ms') || parsed.flags.get('poll-ms') === true) {
    throw new Error('Missing value for --poll-ms. Expected positive integer milliseconds.');
  }
  const timeoutMs = getIntFlag(parsed, 'timeout') ?? 30_000;
  if (timeoutMs <= 0) {
    throw new Error(`Invalid --timeout value (${timeoutMs}). Expected positive integer > 0.`);
  }
  const pollMs = getIntFlag(parsed, 'poll-ms');
  if (pollMs !== undefined && pollMs <= 0) {
    throw new Error(`Invalid --poll-ms value (${pollMs}). Expected positive integer > 0.`);
  }
  const deadline = Date.now() + timeoutMs;
  const timeoutError = new Error(`Timed out waiting for ${specStr} after ${timeoutMs}ms`);
  let pollAttempt = 0;

  while (true) {
    const now = Date.now();
    if (now >= deadline) throw timeoutError;
    if (spec.waitKind === 'until' && spec.untilAt !== null) {
      if (now >= spec.untilAt) {
        const out = { satisfied: true, waitKind: 'until', untilAt: spec.untilAt, next: nextHint };
        writeOutput(out, asJson, `wait satisfied: until:${spec.untilAt}`);
        return 0;
      }
    } else if (spec.waitKind === 'owner' || spec.targetId) {
      const targetId = spec.waitKind === 'owner' ? ctxEnv.actorId : spec.targetId!;
      const state: WaitTargetState = await withReadOnlyDbOrProxy(
        ctxEnv,
        (db) => queryWaitTargetState(db, spec.waitKind as 'issue' | 'agent' | 'owner', targetId),
        async (client) => {
          if (spec.waitKind === 'issue') {
            const issue = await client.request<{ id: string; status: string } | null>({
              op: 'issue.get',
              issueId: targetId,
            });
            return {
              satisfied: Boolean(issue && isClosedIssueStatus(issue.status)),
              kind: 'issue' as const,
              targetId: issue?.id ?? targetId,
              status: issue?.status ?? null,
            };
          }
          if (spec.waitKind === 'agent') {
            const listed = await client.request<{ actors: Array<{ id: string; status: string }> }>({
              op: 'actor.list',
            });
            const row = listed.actors.find((a) => a.id === targetId);
            return {
              satisfied: Boolean(
                row && (row.status === 'exited' || row.status === 'closed' || row.status === 'killed'),
              ),
              kind: 'agent' as const,
              targetId: row?.id ?? targetId,
              status: row?.status ?? null,
            };
          }
          const pending = await client.request<
            Array<{ seq: number; sender_id: string; kind: string }>
          >({
            op: 'inbox.list',
            mode: 'pending',
            targetActorId: targetId,
            limit: 100,
          });
          const match = [...pending]
            .reverse()
            .find((r) => isOwnerInboxMessage({ senderId: r.sender_id, kind: r.kind }));
          return {
            satisfied: Boolean(match),
            kind: 'owner' as const,
            targetId,
            inboxSeq: match ? Number(match.seq) : null,
          };
        },
        { at: deadline, error: timeoutError },
      );
      if (Date.now() >= deadline) throw timeoutError;
      if (spec.waitKind === 'agent' && state.status === null) {
        const bgHint =
          targetId.startsWith('bg-') || targetId.startsWith('bg_')
            ? ` (background tasks auto-wake without ctx wait; use "ctx wait extend ${targetId}" to extend its deadline)`
            : '';
        throw new Error(`Cannot wait for agent "${targetId}": actor does not exist${bgHint}.`);
      }
      if (state.satisfied) {
        const out =
          state.kind === 'owner'
            ? { satisfied: true, waitKind: 'owner', inboxSeq: state.inboxSeq }
            : { satisfied: true, waitKind: state.kind, targetId: state.targetId, status: state.status };
        const msg =
          state.kind === 'issue'
            ? `wait satisfied: issue ${state.targetId} closed`
            : state.kind === 'agent'
              ? `wait satisfied: ${state.targetId} ${state.status}`
              : `wait satisfied: owner inbox seq ${state.inboxSeq}`;
        writeOutput(out, asJson, msg);
        return 0;
      }
    }

    const wakeCapAt =
      spec.waitKind === 'until' && spec.untilAt !== null
        ? Math.min(deadline, spec.untilAt)
        : deadline;
    const sleepMs = computeWaitPollDelayMs(pollAttempt, wakeCapAt - Date.now(), pollMs);
    pollAttempt += 1;
    await new Promise((r) => setTimeout(r, sleepMs));
  }
}

const BG_LIST_FLAGS = new Set(['help', 'json', 'actor', 'all']);
const BG_STATUS_FLAGS = new Set(['help', 'json']);
const BG_EXTEND_FLAGS = new Set(['help', 'json', 'by']);

async function isLiveIpcEndpoint(candidatePath: string): Promise<boolean> {
  if (isWindowsNamedPipe(candidatePath)) {
    const pipeAddr = normalizeWindowsNamedPipe(candidatePath);
    return (await probeUnixSocket(pipeAddr, 500)) === 'connected';
  }
  try {
    assertRuntimeResource(candidatePath, 'socket', 'client');
    return fs.statSync(candidatePath).isSocket();
  } catch {
    return false;
  }
}

async function resolveActiveProxySocket(ctxEnv: CtxEnv): Promise<string | null> {
  const rawProxySock =
    ctxEnv.rawEnv.LEAF_CTX_PROXY_SOCK?.trim() || ctxEnv.rawEnv.LEAF_BG_PROXY_SOCK?.trim();
  if (!rawProxySock) return null;

  const resolved = resolveIpcEndpoint({
    explicit: rawProxySock,
    dataDir: path.dirname(ctxEnv.stateDbPath),
    role: 'ctx-proxy',
    cwd: ctxEnv.cwd,
  }).address;
  return (await isLiveIpcEndpoint(resolved)) ? resolved : null;
}

async function resolveHostExecdSocket(ctxEnv: CtxEnv): Promise<string> {
  const hadExplicitProxy = Boolean(
    ctxEnv.rawEnv.LEAF_CTX_PROXY_SOCK?.trim() || ctxEnv.rawEnv.LEAF_BG_PROXY_SOCK?.trim(),
  );
  const dataDir = path.dirname(ctxEnv.stateDbPath);
  const explicit = ctxEnv.rawEnv.LEAF_EXECD_SOCK?.trim();
  if (explicit) {
    const resolvedExplicit = isWindowsNamedPipe(explicit)
      ? normalizeWindowsNamedPipe(explicit)
      : path.resolve(ctxEnv.cwd, explicit);
    if (!hadExplicitProxy || (await isLiveIpcEndpoint(resolvedExplicit))) {
      return resolvedExplicit;
    }
  }
  const defaultResolved = resolveIpcEndpoint({
    dataDir,
    role: 'execd',
    cwd: ctxEnv.cwd,
  }).address;
  if (await isLiveIpcEndpoint(defaultResolved)) return defaultResolved;
  const siblingSock = path.join(dataDir, 'execd.sock');
  if (siblingSock !== defaultResolved && (await isLiveIpcEndpoint(siblingSock))) return siblingSock;
  const { DEFAULT_EXECD_SOCKET_PATH } = await import('./wait-list-execd.ts');
  if (await isLiveIpcEndpoint(DEFAULT_EXECD_SOCKET_PATH)) return DEFAULT_EXECD_SOCKET_PATH;
  throw new Error(
    'Background task commands require LEAF_CTX_PROXY_SOCK or LEAF_EXECD_SOCK (leaf-execd socket is not configured)',
  );
}

/**
 * Authoritative host caller role lookup (`B2.3`):
 * Queries `state.db` FIRST whenever `state.db` exists on disk, ignoring any spoofed
 * `LEAF_ACTOR_KIND` env var. Falls back to `LEAF_ACTOR_KIND` ONLY when `state.db` does not exist.
 */
function resolveHostCallerActorKind(ctxEnv: CtxEnv): string {
  assertRuntimeResource(ctxEnv.stateDbPath, 'db', 'client');
  if (fs.existsSync(ctxEnv.stateDbPath)) {
    try {
      const row = withReadOnlyDb(ctxEnv, (db) =>
        db
          .prepare('SELECT kind, project_id, parent_id FROM actors WHERE id = ?')
          .get(ctxEnv.actorId) as
          | { kind?: string | null; project_id?: string | null; parent_id?: string | null }
          | undefined,
      );
      if (row) {
        const dbKind = typeof row.kind === 'string' ? row.kind.trim().toLowerCase() : '';
        return dbKind || 'worker';
      }
      return ctxEnv.actorId === 'root' ? 'root' : 'worker';
    } catch {
      return ctxEnv.actorId === 'root' ? 'root' : 'worker';
    }
  }
  const envKind = ctxEnv.rawEnv.LEAF_ACTOR_KIND?.trim().toLowerCase();
  if (envKind) return envKind;
  return ctxEnv.actorId === 'root' ? 'root' : 'worker';
}

async function withProxyRpc<T>(
  proxySocketPath: string,
  payload: Record<string, unknown> & { op: string },
): Promise<T> {
  const client = new KernelClient(proxySocketPath, { authToken: null });
  await client.connect();
  try {
    return await client.request<T>(payload as Record<string, unknown> & { op: KernelRequest['op'] });
  } finally {
    await client.close();
  }
}

async function callBgBackend<T>(
  ctxEnv: CtxEnv,
  proxyPayload: Record<string, unknown> & { op: 'bg.list' | 'bg.status' | 'bg.extend' | 'bg.kill' },
  execdFn: (
    client: ReturnType<(typeof import('./wait-list-execd.ts'))['createExecdClient']>,
    callerActorId: string,
    callerActorKind: string,
    rootToken: string | undefined,
  ) => Promise<T>,
): Promise<T> {
  const proxySock = await resolveActiveProxySocket(ctxEnv);
  if (proxySock) {
    return withProxyRpc<T>(proxySock, proxyPayload);
  }
  const execdSock = await resolveHostExecdSocket(ctxEnv);
  const callerActorId = ctxEnv.actorId;
  const callerActorKind = resolveHostCallerActorKind(ctxEnv);
  const rootToken = ctxEnv.rawEnv.LEAF_ROOT_TOKEN?.trim() || undefined;
  const { createExecdClient } = await import('./wait-list-execd.ts');
  const client = createExecdClient({ socketPath: execdSock, env: ctxEnv.rawEnv });
  try {
    return await execdFn(client, callerActorId, callerActorKind, rootToken);
  } finally {
    await client.close();
  }
}

async function formatBgStatusReport(s: BackgroundTaskSnapshot): Promise<string> {
  const { formatDurationHuman } = await import('./wait-list-execd.ts');
  const lines = [
    `${s.taskId} [${s.status}] actor=${s.actorId} pid=${s.pid ?? '-'}`,
    `command: ${s.command}`,
    `cwd: ${s.cwd}`,
    `elapsed: ${formatDurationHuman(s.elapsedMs)} (startedAt=${s.startedAt}${s.finishedAt !== null ? `, finishedAt=${s.finishedAt}` : ''})`,
    `deadline: notifyAt=${s.notifyAt} (notifyAfter=${formatDurationHuman(s.notifyAfterMs)}, renewals=${s.renewalCount})`,
  ];
  if (s.finishedAt !== null || s.exitCode !== null || s.signal !== null) {
    lines.push(`exit: exitCode=${s.exitCode ?? 'null'} signal=${s.signal ?? 'null'}`);
  }
  if (s.stdoutTail.length > 0) {
    lines.push(
      `stdout tail (${s.stdoutBytes}B${s.outputTruncated ? ', truncated' : ''}):\n${s.stdoutTail.replace(/\n$/, '')}`,
    );
  }
  if (s.stderrTail.length > 0) {
    lines.push(
      `stderr tail (${s.stderrBytes}B${s.outputTruncated ? ', truncated' : ''}):\n${s.stderrTail.replace(/\n$/, '')}`,
    );
  }
  return lines.join('\n');
}

export async function killBgTask(
  taskId: string,
  reason: string | undefined,
  ctxEnv: CtxEnv,
): Promise<BackgroundTaskSnapshot> {
  return callBgBackend(
    ctxEnv,
    { op: 'bg.kill', taskId, ...(reason ? { reason } : {}) },
    (client, callerActorId, callerActorKind, rootToken) =>
      client.bgKill({
        taskId,
        ...(reason ? { reason } : {}),
        callerActorId,
        callerActorKind,
        ...(rootToken ? { rootToken } : {}),
      }),
  );
}

export async function cmdBgList(argv: string[], ctxEnv: CtxEnv): Promise<number> {
  const parsed = parseCliArgs(argv, { booleanFlags: ['all'] });
  if (getBoolFlag(parsed, 'help')) {
    process.stdout.write('Usage: ctx ps --bg [--actor ID] [--all] [--json]\n');
    return 0;
  }
  assertAllowedFlags(parsed, BG_LIST_FLAGS, 'ctx ps --bg', 'Usage: ctx ps --bg [--actor ID] [--all] [--json]');
  if (parsed.positionals.length > 0) {
    throw new Error(`Unexpected argument ${JSON.stringify(parsed.positionals[0])} for "ctx ps --bg".`);
  }
  const asJson = getBoolFlag(parsed, 'json');
  const actorFilter = requireOptionalStringFlag(parsed, ['actor'], '--actor');
  const showAll = getBoolFlag(parsed, 'all');

  const data = await callBgBackend(
    ctxEnv,
    {
      op: 'bg.list',
      ...(actorFilter ? { actorId: actorFilter } : {}),
      ...(showAll ? { all: true } : {}),
    },
    (client, callerActorId, callerActorKind, rootToken) =>
      client.bgList({
        callerActorId,
        callerActorKind,
        ...(rootToken ? { rootToken } : {}),
        ...(actorFilter ? { actorId: actorFilter } : {}),
        all: showAll,
      }),
  );

  if (asJson) {
    writeOutput(data, true);
    return 0;
  }
  if (data.tasks.length === 0) {
    writeOutput(data, false, '(no background tasks)');
    return 0;
  }
  const { formatDurationHuman, summarizeCommand } = await import('./wait-list-execd.ts');
  const lines = data.tasks.map(
    (t) =>
      `${t.taskId}\t${t.status}\tactor=${t.actorId}\tpid=${t.pid ?? '-'}\telapsed=${formatDurationHuman(t.elapsedMs)}\trenewals=${t.renewalCount}\tcmd=${summarizeCommand(t.command, 80)}`,
  );
  writeOutput(data, false, lines.join('\n'));
  return 0;
}

export async function cmdBgStatus(argv: string[], ctxEnv: CtxEnv): Promise<number> {
  const parsed = parseCliArgs(argv);
  if (getBoolFlag(parsed, 'help')) {
    process.stdout.write('Usage: ctx show <bgTaskId> [--json]\n');
    return 0;
  }
  assertAllowedFlags(parsed, BG_STATUS_FLAGS, 'ctx show', 'Usage: ctx show <bgTaskId> [--json]');
  const asJson = getBoolFlag(parsed, 'json');
  const taskId = parsed.positionals[0]?.trim();
  if (!taskId) {
    throw new Error('Usage: ctx show <bgTaskId> [--json]');
  }
  if (parsed.positionals.length > 1) {
    throw new Error(`Unexpected extra argument ${JSON.stringify(parsed.positionals[1])} for "ctx show".`);
  }
  const snapshot = await callBgBackend(
    ctxEnv,
    { op: 'bg.status', taskId },
    (client, callerActorId, callerActorKind, rootToken) =>
      client.bgStatus({ taskId, callerActorId, callerActorKind, ...(rootToken ? { rootToken } : {}) }),
  );
  writeOutput(snapshot, asJson, await formatBgStatusReport(snapshot));
  return 0;
}

export async function cmdBgExtend(argv: string[], ctxEnv: CtxEnv): Promise<number> {
  const parsed = parseCliArgs(argv);
  if (getBoolFlag(parsed, 'help')) {
    process.stdout.write('Usage: ctx wait extend <taskId> [--by 15m] [--json]\n');
    return 0;
  }
  assertAllowedFlags(parsed, BG_EXTEND_FLAGS, 'ctx wait extend', 'Usage: ctx wait extend <taskId> [--by 15m] [--json]');
  const asJson = getBoolFlag(parsed, 'json');
  const taskId = parsed.positionals[0]?.trim();
  if (!taskId) {
    throw new Error('Usage: ctx wait extend <taskId> [--by 15m] [--json]');
  }
  const byFlag = requireOptionalStringFlag(parsed, ['by'], '--by');
  if (byFlag !== undefined && parsed.positionals.length > 1) {
    throw new Error(
      `Cannot combine --by with positional duration ${JSON.stringify(parsed.positionals[1])} on "ctx wait extend".`,
    );
  }
  if (parsed.positionals.length > 2) {
    throw new Error(`Unexpected extra argument ${JSON.stringify(parsed.positionals[2])} for "ctx wait extend".`);
  }
  const by = byFlag ?? parsed.positionals[1]?.trim() ?? '15m';
  const snapshot = await callBgBackend(
    ctxEnv,
    { op: 'bg.extend', taskId, by },
    (client, callerActorId, callerActorKind, rootToken) =>
      client.bgExtend({ taskId, by, callerActorId, callerActorKind, ...(rootToken ? { rootToken } : {}) }),
  );
  writeOutput(
    snapshot,
    asJson,
    `${snapshot.taskId} status=${snapshot.status} notifyAt=${snapshot.notifyAt} (renewals=${snapshot.renewalCount})`,
  );
  return 0;
}

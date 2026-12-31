import type { DatabaseSync } from 'node:sqlite';
import { inboxConditionWarning, type InboxCondition } from '../../../../platform/src/index.ts';
import type { KernelClient } from '../kernel-client.ts';
import {
  canActorReadInboxActors,
  canActorReadInboxRow,
  collectVisibleInboxActorIds,
  findMaterializedInboxMessageRow,
  queryPendingInboxRows,
  queryPendingTimedInboxRows,
  resolveCatEntry,
  type CatEntryResult,
  type PendingInboxRow,
} from '../../../../store/src/index.ts';
import {
  assertAllowedFlags,
  getBoolFlag,
  getStringFlag,
  parseCliArgs,
  parsePositiveLimitFlag,
  requireCsvFlagValues,
  resolveExecutionLeaseFields,
  splitCsv,
  withKernelClient,
  withReadOnlyDbOrProxy,
  writeOutput,
  type CtxEnv,
  type ParsedCliArgs,
} from '../env.ts';
import { formatCompactTimestamp, parseSinceCutoffMs } from './context-log.ts';
import {
  estimateTokens,
  firstLine,
  formatTimedLine,
  mapFullInboxItem,
  mapPrunedInboxItem,
  parseInboxPayload,
  parseInboxRefToken,
  toTimedEntry,
  type InboxFullRow,
} from './inbox-format.ts';
import {
  formatWaitLine,
  mapRawActorWaitRow,
  queryActorWaits,
  type RawActorWaitRow,
} from './wait-list.ts';

const TAKE_TOKENS = 64_000;
const DEFAULT_HISTORY_LIMIT = 20;
const MAX_HISTORY_LIMIT = 500;
const INBOX_FLAGS = new Set([
  'help', 'json', 'take', 'all', 'history', 'actor', 'from', 'kind', 'since', 'limit', 'l',
]);
const INBOX_SHOW_FLAGS = new Set(['help', 'json']);
const TIMERS_FLAGS = new Set(['help', 'json', 'all']);
const INBOX_USAGE =
  'Usage: ctx inbox [--take] [--all] [--history] [--actor ID] [--from ID] [--kind K1,K2] [--since DUR|ISO] [--limit N] [--json]';
const INBOX_SHOW_USAGE = 'Usage: ctx show inbox:<seq[,seq2...]> [--json]';
const TIMERS_USAGE =
  'Usage: ctx ps --timers [--all] [--json]  (lists pending timed inbox entries and active waits)';
const INBOX_FULL_COLS =
  'seq, target_actor_id, sender_id, kind, ref_id, payload, deliver_at, dedup_key, drained_at, created_at';

function queryVisiblePendingTimedInboxRows(
  db: DatabaseSync,
  viewerActorId: string,
  nowMs: number,
  all: boolean,
): PendingInboxRow[] {
  const rows = queryPendingTimedInboxRows(db, viewerActorId, nowMs, all);
  if (!all) return rows;
  const visible = collectVisibleInboxActorIds(db, viewerActorId);
  if (visible === null) return rows;
  return rows.filter((r) => visible.has(r.target_actor_id) || visible.has(r.sender_id));
}

function assertFlagsAndNoPositionals(parsed: ParsedCliArgs, allowed: ReadonlySet<string>, cmdName: string, usage: string): void {
  assertAllowedFlags(parsed, allowed, `ctx ${cmdName}`, usage, { inline: true });
  if (parsed.positionals.length > 0) {
    throw new Error(`Unexpected argument ${JSON.stringify(parsed.positionals[0])} for "ctx ${cmdName}". ${usage}`);
  }
}

async function queryProxyTimedInboxRows(
  client: KernelClient,
  ctxEnv: CtxEnv,
  all: boolean,
  limit = 1000,
): Promise<PendingInboxRow[]> {
  if (all) {
    return client.request<PendingInboxRow[]>({
      op: 'inbox.list',
      mode: 'timed',
      showAll: true,
      limit,
    });
  }
  const [received, sent] = await Promise.all([
    client.request<PendingInboxRow[]>({ op: 'inbox.list', mode: 'timed', limit }),
    client.request<PendingInboxRow[]>({
      op: 'inbox.list',
      mode: 'timed',
      fromActor: ctxEnv.actorId,
      limit,
    }),
  ]);
  const bySeq = new Map<number, PendingInboxRow>();
  for (const r of [...received, ...sent]) bySeq.set(Number(r.seq), r);
  return [...bySeq.values()]
    .sort((a, b) => Number(a.deliver_at) - Number(b.deliver_at) || Number(a.seq) - Number(b.seq))
    .slice(0, limit);
}

async function handleInboxTake(ctxEnv: CtxEnv, asJson: boolean): Promise<number> {
  const now = Date.now();
  const pending = await withReadOnlyDbOrProxy(
    ctxEnv,
    (db) => queryPendingInboxRows(db, ctxEnv.actorId, now),
    (client) => client.request<PendingInboxRow[]>({ op: 'inbox.list', mode: 'pending', limit: 1000 }),
  );

  const selected: Array<InboxCondition & { seq: number; from: string; to: string; kind: string; refId?: string; at: string; body: string; attachmentLines?: string[] }> = [];
  let tokenBudget = 0;
  for (const row of pending) {
    const { body, attachmentLines, condition } = parseInboxPayload(row.payload, ctxEnv);
    const warning = inboxConditionWarning(condition);
    const tokens = estimateTokens([warning, body, ...attachmentLines].filter(Boolean).join('\n'));
    if (selected.length > 0 && tokenBudget + tokens > TAKE_TOKENS) break;
    tokenBudget += tokens;
    selected.push({
      seq: Number(row.seq),
      from: row.sender_id,
      to: row.target_actor_id,
      kind: row.kind,
      ...(row.ref_id ? { refId: row.ref_id } : {}),
      at: formatCompactTimestamp(Number(row.created_at)),
      ...condition,
      body,
      ...(attachmentLines.length ? { attachmentLines } : {}),
    });
  }

  const left = pending.length - selected.length;
  let drained = 0;
  let syncSeq: number | undefined;
  let claimed = selected;
  if (selected.length > 0) {
    const res = await withKernelClient(ctxEnv, (client) =>
      client.request<{ drained: number; syncSeq: number; drainedSeqs?: number[] }>({
        op: 'inbox.drain',
        ...resolveExecutionLeaseFields(ctxEnv),
        seqs: selected.map((item) => item.seq),
      }),
    );
    drained = res.drained;
    syncSeq = res.syncSeq;
    if (Array.isArray(res.drainedSeqs)) {
      const drainedSet = new Set(res.drainedSeqs.map(Number));
      claimed = selected.filter((item) => drainedSet.has(item.seq));
    } else if (drained === 0) {
      claimed = [];
    } else if (drained < selected.length) {
      // Defensive fallback for older kernels that omit `drainedSeqs`: never emit
      // unverified duplicate items when a concurrent caller claimed part of the batch.
      claimed = [];
    }
  }

  const remaining = claimed.length > 0 ? left : 0;
  const taken = claimed
    .map((item) => {
      const header = [
        `-- inbox:${item.seq}`,
        `${item.from} -> ${item.to}`,
        `kind=${item.kind}`,
        ...(item.refId ? [`ref=${item.refId}`] : []),
        item.at,
      ].join(' · ');
      return [header, inboxConditionWarning(item), item.body, ...(item.attachmentLines ?? [])].filter(Boolean).join('\n');
    })
    .join('\n\n');

  const out = { taken, items: claimed, drained, ...(remaining > 0 ? { left: remaining } : {}), ...(syncSeq !== undefined ? { syncSeq } : {}) };
  const more = remaining > 0 ? `\n\n(${remaining} more waiting: ctx inbox --take)` : '';
  writeOutput(out, asJson, `${taken || 'nothing waits for you'}${more}`);
  return 0;
}

export async function cancelInboxTimers(
  targets: readonly string[],
  ctxEnv: CtxEnv,
): Promise<{ cancelled: string[]; seqs: number[]; drained: number; syncSeq: number }> {
  const now = Date.now();
  const { isRoot, pendingTimers } = await withReadOnlyDbOrProxy(
    ctxEnv,
    (db) => {
      const caller = db.prepare('SELECT kind FROM actors WHERE id = ? LIMIT 1').get(ctxEnv.actorId) as { kind: string } | undefined;
      const rows = queryVisiblePendingTimedInboxRows(db, ctxEnv.actorId, now, true);
      return { isRoot: ctxEnv.actorId === 'root' || caller?.kind === 'root', pendingTimers: rows };
    },
    async (client) => {
      const [rows, caller] = await Promise.all([
        client.request<PendingInboxRow[]>({ op: 'inbox.list', mode: 'timed', showAll: true, limit: 1000 }),
        client
          .request<{ kind?: string } | null>({ op: 'actor.get', actorId: ctxEnv.actorId })
          .catch(() => null),
      ]);
      return { isRoot: ctxEnv.actorId === 'root' || caller?.kind === 'root', pendingTimers: rows };
    },
  );

  const seqsToCancel: number[] = [];
  const seenSeqs = new Set<number>();
  for (const target of targets) {
    const ref = parseInboxRefToken(target);
    const matched =
      ref !== null
        ? pendingTimers.filter(
            (r) => Number(r.seq) === ref.seq && (ref.actor === null || r.target_actor_id === ref.actor),
          )
        : pendingTimers.filter((r) => r.dedup_key === target || r.ref_id === target);

    if (matched.length === 0) {
      throw new Error(`Timer not found: ${JSON.stringify(target)}. Run \`ctx inbox\` or \`ctx ps --timers\` to list pending timers.`);
    }
    const allowed = isRoot ? matched : matched.filter((r) => r.sender_id === ctxEnv.actorId);
    if (allowed.length === 0) {
      throw new Error(`Cannot cancel timer ${JSON.stringify(target)}: only the sender (${matched[0].sender_id}) or root can cancel it.`);
    }
    for (const row of allowed) {
      const s = Number(row.seq);
      if (!seenSeqs.has(s)) {
        seenSeqs.add(s);
        seqsToCancel.push(s);
      }
    }
  }

  const res = await withKernelClient(ctxEnv, (client) =>
    client.request<{ drained: number; syncSeq: number; cancelled?: boolean }>({
      op: 'inbox.drain',
      cancelTimers: true,
      seqs: seqsToCancel,
      ...resolveExecutionLeaseFields(ctxEnv),
    }),
  );
  if (!res.cancelled) throw new Error('Kernel did not confirm timer cancellation. Check ctx ps --timers.');
  return { cancelled: seqsToCancel.map(String), seqs: seqsToCancel, drained: res.drained, syncSeq: res.syncSeq };
}

export async function handleInboxShow(argv: string[], ctxEnv: CtxEnv): Promise<number> {
  const parsed = parseCliArgs(argv);
  if (getBoolFlag(parsed, 'help')) { process.stdout.write(`${INBOX_SHOW_USAGE}\n`); return 0; }
  assertAllowedFlags(parsed, INBOX_SHOW_FLAGS, 'ctx inbox show', INBOX_SHOW_USAGE, { inline: true });
  const asJson = getBoolFlag(parsed, 'json');
  const rawTokens = [...new Set(parsed.positionals.flatMap(splitCsv))];
  if (rawTokens.length === 0) throw new Error(`Missing inbox sequence ID for "ctx inbox show". ${INBOX_SHOW_USAGE}`);
  const refs = rawTokens.map((raw) => {
    const ref = parseInboxRefToken(raw);
    if (!ref) throw new Error(`Invalid inbox sequence ${JSON.stringify(raw)} for "ctx inbox show". Expected e.g. 82428, inbox:82428, or inbox:<actor>:82428.`);
    return { raw, ...ref };
  });

  const now = Date.now();
  const items = await withReadOnlyDbOrProxy(
    ctxEnv,
    (db) => {
      const visible = collectVisibleInboxActorIds(db, ctxEnv.actorId);
      const stmt = db.prepare(`SELECT ${INBOX_FULL_COLS} FROM inbox WHERE seq = ? LIMIT 1`);
      return refs.map((ref) => {
        if (visible !== null && visible.size === 0) {
          throw new Error(
            `Permission denied: actor "${ctxEnv.actorId}" cannot view ${ref.actor !== null ? ref.raw : `inbox:${ref.seq}`}.`,
          );
        }
        const row = stmt.get(ref.seq) as InboxFullRow | undefined;
        if (ref.actor !== null) {
          const canViewTarget = canActorReadInboxActors(db, ctxEnv.actorId, [ref.actor]);
          if (!canViewTarget) {
            if (!row || row.target_actor_id !== ref.actor || !canActorReadInboxRow(db, ctxEnv.actorId, row)) {
              throw new Error(`Permission denied: actor "${ctxEnv.actorId}" cannot view ${ref.raw}.`);
            }
          }
        }
        if (!row) {
          const prunedMsg = findMaterializedInboxMessageRow(db, ref.seq, ref.actor);
          if (!prunedMsg) throw new Error(`Inbox entry not found: ${ref.raw}`);
          if (!canActorReadInboxActors(db, ctxEnv.actorId, [prunedMsg.actor_id])) {
            throw new Error(`Permission denied: actor "${ctxEnv.actorId}" cannot view ${ref.actor !== null ? ref.raw : `inbox:${ref.seq}`}.`);
          }
          const resolved = resolveCatEntry(db, ctxEnv.tracesDir, prunedMsg.id, now, { viewerActorId: ctxEnv.actorId });
          if (!resolved || !resolved.found) throw new Error(`Inbox entry not found: ${ref.raw}`);
          return mapPrunedInboxItem(ref.seq, resolved.content, ctxEnv, prunedMsg);
        }
        if (ref.actor !== null && row.target_actor_id !== ref.actor) throw new Error(`Inbox entry not found: ${ref.raw}`);
        if (!canActorReadInboxRow(db, ctxEnv.actorId, row)) {
          throw new Error(`Permission denied: actor "${ctxEnv.actorId}" cannot view inbox:${ref.seq}.`);
        }
        return mapFullInboxItem(row, now, ctxEnv);
      });
    },
    async (client) => {
      const out: ReturnType<typeof mapFullInboxItem>[] = [];
      for (const ref of refs) {
        const rows = await client.request<InboxFullRow[]>({
          op: 'inbox.list',
          seq: ref.seq,
          limit: 1,
        });
        const row = rows[0];
        if (!row) {
          const resolved = await client.request<CatEntryResult | null>({
            op: 'entry.show',
            entryId: ref.actor !== null ? `inbox:${ref.actor}:${ref.seq}` : `inbox:${ref.seq}`,
          });
          if (!resolved || !resolved.found) {
            throw new Error(`Inbox entry not found: ${ref.raw}`);
          }
          const inferredActor = /^inbox:(.+):\d+$/i.exec(resolved.id)?.[1] ?? ref.actor;
          out.push(mapPrunedInboxItem(ref.seq, resolved.content, ctxEnv, null, inferredActor));
          continue;
        }
        if (ref.actor !== null && row.target_actor_id !== ref.actor) {
          throw new Error(`Inbox entry not found: ${ref.raw}`);
        }
        out.push(mapFullInboxItem(row, now, ctxEnv));
      }
      return out;
    },
  );

  const formatted = items
    .map((item) => {
      const header = [
        `-- ${item.id}`, `${item.from} -> ${item.to}`, `kind=${item.kind}`, `status=${item.status}`,
        ...(item.refId ? [`ref=${item.refId}`] : []), ...(item.key ? [`key=${item.key}`] : []),
        ...(item.at ? [`created=${item.at}`] : []),
        ...(item.status === 'scheduled' || item.deliverAt !== item.createdAt
          ? [`deliver=${formatCompactTimestamp(item.deliverAt)}`]
          : []),
        ...(item.drainedAt !== null
          ? [`${item.status === 'unread' || item.status === 'cancelled' ? 'cancelled' : 'drained'}=${formatCompactTimestamp(item.drainedAt)}`]
          : []),
      ].join(' · ');
      return [header, inboxConditionWarning(item), item.body, ...(item.attachmentLines ?? [])].filter(Boolean).join('\n');
    })
    .join('\n\n');

  writeOutput(items.length === 1 ? { ...items[0], items } : { items }, asJson, formatted);
  return 0;
}

function pushInboxTargetHistoryClause(
  clauses: string[],
  params: Array<string | number>,
  targetActorId: string,
): void {
  if (targetActorId === 'user') {
    clauses.push("target_actor_id = 'user'");
  } else {
    clauses.push("target_actor_id = ? AND target_actor_id != 'user'");
    params.push(targetActorId);
  }
}

async function handleInboxHistory(parsed: ParsedCliArgs, ctxEnv: CtxEnv, asJson: boolean): Promise<number> {
  const limit = parsePositiveLimitFlag(parsed, 'limit', {
    aliases: ['l'],
    defaultValue: DEFAULT_HISTORY_LIMIT,
    max: MAX_HISTORY_LIMIT,
  });
  if (parsed.danglingFlags?.has('actor') || parsed.flags.get('actor') === true) throw new Error(`Missing value for --actor. ${INBOX_USAGE}`);
  if (parsed.danglingFlags?.has('from') || parsed.flags.get('from') === true) throw new Error(`Missing value for --from. ${INBOX_USAGE}`);
  if (parsed.danglingFlags?.has('since') || parsed.flags.get('since') === true) throw new Error(`Missing value for --since. ${INBOX_USAGE}`);
  const explicitActor = getStringFlag(parsed, 'actor')?.trim() || undefined;
  if (parsed.flags.has('actor') && !explicitActor) throw new Error(`Missing value for --actor. ${INBOX_USAGE}`);
  const fromActor = getStringFlag(parsed, 'from')?.trim() || undefined;
  if (parsed.flags.has('from') && !fromActor) throw new Error(`Missing value for --from. ${INBOX_USAGE}`);
  const kinds =
    requireCsvFlagValues(parsed, ['kind'], '--kind', {
      missingMessage: `Missing value for --kind. ${INBOX_USAGE}`,
      emptyMessage: () => `Missing value for --kind. ${INBOX_USAGE}`,
    }) ?? [];
  const showAll = getBoolFlag(parsed, 'all');
  if (showAll && explicitActor) {
    throw new Error(`Cannot combine --all with --actor on "ctx inbox". ${INBOX_USAGE}`);
  }

  const now = Date.now();
  const rawSince = getStringFlag(parsed, 'since');
  const sinceCutoffMs = rawSince !== undefined ? parseSinceCutoffMs(rawSince, now) : undefined;
  const rows = await withReadOnlyDbOrProxy(
    ctxEnv,
    (db) => {
      const visible = collectVisibleInboxActorIds(db, ctxEnv.actorId);
      const clauses: string[] = [];
      const params: Array<string | number> = [];
      if (explicitActor) {
        if (!canActorReadInboxActors(db, ctxEnv.actorId, [explicitActor])) {
          throw new Error(`Permission denied: actor "${ctxEnv.actorId}" cannot view inbox history for "${explicitActor}".`);
        }
        pushInboxTargetHistoryClause(clauses, params, explicitActor);
      } else if (showAll || fromActor) {
        if (visible !== null) {
          const ids = [...visible];
          if (ids.length === 0) return [];
          const placeholders = ids.map(() => '?').join(', ');
          clauses.push(`(target_actor_id IN (${placeholders}) OR sender_id IN (${placeholders}))`);
          params.push(...ids, ...ids);
        }
      } else {
        if (visible !== null && !visible.has(ctxEnv.actorId)) {
          return [];
        }
        pushInboxTargetHistoryClause(clauses, params, ctxEnv.actorId);
      }
      if (fromActor) {
        clauses.push('sender_id = ?');
        params.push(fromActor);
      }
      if (kinds.length > 0) {
        clauses.push(`kind IN (${kinds.map(() => '?').join(', ')})`);
        params.push(...kinds);
      }
      if (sinceCutoffMs !== undefined) {
        clauses.push('created_at >= ?');
        params.push(sinceCutoffMs);
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
      return db.prepare(`SELECT ${INBOX_FULL_COLS} FROM inbox ${where} ORDER BY seq DESC LIMIT ?`).all(...params, limit) as unknown as InboxFullRow[];
    },
    (client) =>
      client.request<InboxFullRow[]>({
        op: 'inbox.list',
        mode: 'history',
        ...(explicitActor ? { targetActorId: explicitActor } : {}),
        ...(showAll ? { showAll: true } : {}),
        ...(fromActor ? { fromActor } : {}),
        ...(kinds.length > 0 ? { kinds } : {}),
        ...(sinceCutoffMs !== undefined ? { sinceMs: sinceCutoffMs } : {}),
        limit,
      }),
  );

  const items = rows.map((row) => mapFullInboxItem(row, now, ctxEnv));
  const formatted =
    items.length === 0
      ? '(no inbox history)'
      : items
          .map((item) =>
            [item.id, `[${item.status}]`, `${item.from} -> ${item.to}`, item.refId ? `${item.kind}(${item.refId})` : item.kind, item.at, ...(item.preview ? [item.preview] : []), ...(item.attachmentLines ?? [])].join(' · '),
          )
          .join('\n');

  writeOutput(
    {
      actor: (showAll || Boolean(fromActor)) && !explicitActor ? null : (explicitActor ?? ctxEnv.actorId),
      ...(fromActor ? { from: fromActor } : {}),
      ...(kinds.length > 0 ? { kind: kinds.length === 1 ? kinds[0] : kinds } : {}),
      ...(sinceCutoffMs !== undefined ? { since: sinceCutoffMs } : {}),
      limit,
      items,
    },
    asJson,
    formatted,
  );
  return 0;
}

export async function cmdInbox(argv: string[], ctxEnv: CtxEnv): Promise<number> {
  const isHistorySubcmd = argv[0] === 'history';
  const parsed = parseCliArgs(isHistorySubcmd ? argv.slice(1) : argv, { booleanFlags: ['take', 'all', 'history'] });
  if (getBoolFlag(parsed, 'help')) { process.stdout.write(`${INBOX_USAGE}\n`); return 0; }
  assertFlagsAndNoPositionals(parsed, INBOX_FLAGS, 'inbox', INBOX_USAGE);

  const asJson = getBoolFlag(parsed, 'json');
  const take = getBoolFlag(parsed, 'take');
  const all = getBoolFlag(parsed, 'all');
  const history = isHistorySubcmd || getBoolFlag(parsed, 'history');
  const hasFilterFlags =
    parsed.flags.has('actor') ||
    parsed.flags.has('from') ||
    parsed.flags.has('kind') ||
    parsed.flags.has('since');
  const hasLimitFlag = parsed.flags.has('limit') || parsed.flags.has('l');

  if ((history || hasFilterFlags || hasLimitFlag) && take) {
    throw new Error(`Cannot combine --history/--actor/--from/--kind/--since/--limit with --take. ${INBOX_USAGE}`);
  }
  if (all && !history && !hasFilterFlags && take) {
    throw new Error(`Cannot combine --all with --take. ${INBOX_USAGE}`);
  }
  if (history || hasFilterFlags) return handleInboxHistory(parsed, ctxEnv, asJson);
  if (take) return handleInboxTake(ctxEnv, asJson);

  const listLimit = parsePositiveLimitFlag(parsed, 'limit', {
    aliases: ['l'],
    max: MAX_HISTORY_LIMIT,
  });
  const now = Date.now();
  const { queuedRows, timedRows } = await withReadOnlyDbOrProxy(
    ctxEnv,
    (db) => {
      const q = queryPendingInboxRows(db, ctxEnv.actorId, now);
      const t = queryVisiblePendingTimedInboxRows(db, ctxEnv.actorId, now, all);
      return {
        queuedRows: listLimit !== undefined ? q.slice(0, listLimit) : q,
        timedRows: listLimit !== undefined ? t.slice(0, listLimit) : t,
      };
    },
    async (client) => {
      const effectiveLimit = listLimit ?? 1000;
      const [q, t] = await Promise.all([
        client.request<PendingInboxRow[]>({ op: 'inbox.list', mode: 'pending', limit: effectiveLimit }),
        queryProxyTimedInboxRows(client, ctxEnv, all, effectiveLimit),
      ]);
      return { queuedRows: q, timedRows: t };
    },
  );

  const queued = queuedRows.map((row) => {
    const seq = Number(row.seq);
    const { body, attachmentLines, condition } = parseInboxPayload(row.payload, ctxEnv);
    const warning = inboxConditionWarning(condition);
    return {
      ...condition,
      id: String(seq),
      seq,
      from: row.sender_id,
      kind: row.kind,
      at: formatCompactTimestamp(Number(row.created_at)),
      createdAt: Number(row.created_at),
      tokens: estimateTokens([warning, body, ...attachmentLines].filter(Boolean).join('\n')),
      ...(row.ref_id ? { refId: row.ref_id } : {}),
      first: firstLine(body, warning),
      ...(attachmentLines.length ? { attachmentLines } : {}),
    };
  });
  const timed = timedRows.map(row => toTimedEntry(row, ctxEnv));

  const lines = [
    ...(queued.length > 0
      ? ['queued:', ...queued.map((i) => [
          i.id,
          i.from,
          `kind=${i.kind}`,
          ...(i.refId ? [`ref=${i.refId}`] : []),
          i.at,
          `${i.tokens} tokens`,
          ...(i.first ? [i.first] : []),
          ...(i.attachmentLines ?? []),
        ].join(' · '))]
      : ['queued: none']),
    ...(timed.length > 0 ? ['timed:', ...timed.map(formatTimedLine)] : ['timed: none']),
  ];
  writeOutput({ queued, timed }, asJson, lines.join('\n'));
  return 0;
}

export async function cmdTimers(argv: string[], ctxEnv: CtxEnv): Promise<number> {
  const parsed = parseCliArgs(argv, { booleanFlags: ['all'] });
  if (getBoolFlag(parsed, 'help')) {
    process.stdout.write(`${TIMERS_USAGE}\n`);
    return 0;
  }
  assertFlagsAndNoPositionals(parsed, TIMERS_FLAGS, 'timers', TIMERS_USAGE);

  const asJson = getBoolFlag(parsed, 'json');
  const all = getBoolFlag(parsed, 'all');
  const now = Date.now();
  const { rows, waits } = await withReadOnlyDbOrProxy(
    ctxEnv,
    (db) => ({
      rows: queryVisiblePendingTimedInboxRows(db, ctxEnv.actorId, now, all),
      waits: queryActorWaits(db, ctxEnv.actorId, { all, statuses: ['waiting'] }),
    }),
    async (client) => {
      const [timedRows, waitRows] = await Promise.all([
        queryProxyTimedInboxRows(client, ctxEnv, all, 1000),
        client.request<RawActorWaitRow[]>({
          op: 'wait.list',
          ...(all ? { showAll: true } : {}),
          statuses: ['waiting'],
          limit: 500,
        }),
      ]);
      return {
        rows: timedRows,
        waits: waitRows.map(mapRawActorWaitRow),
      };
    },
  );

  const timers = rows.map((row) => {
    const e = toTimedEntry(row);
    return {
      id: e.id, seq: e.seq, owner: e.from, state: 'pending' as const, since: e.deliverAt, waitingOn: '', links: e.to, when: e.when,
      ...(e.every !== undefined ? { every: e.every } : {}),
      ...(e.key !== undefined ? { key: e.key } : {}),
      ...(e.refId !== undefined ? { refId: e.refId } : {}),
      first: e.first,
    };
  });

  const timerLines = timers.map((t) =>
    formatTimedLine({ id: t.id, from: t.owner, to: t.links, when: t.when, key: t.key, first: t.first }),
  );
  let formatted: string;
  if (timers.length === 0 && waits.length === 0) {
    formatted = 'no pending timers';
  } else if (waits.length === 0) {
    formatted = timerLines.join('\n');
  } else {
    formatted = [
      ...(timerLines.length > 0 ? timerLines : ['timers: none']),
      ...(waits.length > 0 ? ['waits:', ...waits.map(formatWaitLine)] : []),
    ].join('\n');
  }
  writeOutput({ timers, waits }, asJson, formatted);
  return 0;
}

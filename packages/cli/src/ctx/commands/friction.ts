import { parseJsonSafe } from '../../cli-output.ts';
import {
  assertAllowedFlags,
  getBoolFlag,
  parseCliArgs,
  parsePositiveLimitFlag,
  requireOptionalStringFlag,
  withKernelClient,
  withReadOnlyDbOrProxy,
  writeOutput,
  type CtxEnv,
} from '../env.ts';

const FRICTION_KINDS = [
  'missing_file',
  'bad_cred',
  'silent_fail',
  'cli_wall',
  'sandbox',
  'other',
] as const;

export type FrictionKind = (typeof FRICTION_KINDS)[number];

const VALID_KINDS = new Set<string>(FRICTION_KINDS);
const FRICTION_HEADER_RE = /^\[harness-friction:([a-z_]+)\]\s*(.+)$/;

export interface FrictionEntry {
  id: string;
  actorId: string;
  kind: FrictionKind;
  summary: string;
  cmd?: string;
  detail?: string;
  createdAt: number;
}

const flattenSingleLine = (v: string): string => v.replace(/\r?\n+/g, ' ').trim();

function formatFrictionNote(input: {
  kind: FrictionKind;
  summary: string;
  cmd?: string;
  detail?: string;
}): string {
  const lines = [`[harness-friction:${input.kind}] ${flattenSingleLine(input.summary)}`];
  if (input.cmd?.trim()) lines.push(`cmd: ${flattenSingleLine(input.cmd)}`);
  if (input.detail?.trim()) lines.push(`detail: ${input.detail.trim()}`);
  return lines.join('\n');
}

function parseFrictionNote(raw: {
  id: string;
  actor_id: string;
  summary: string;
  meta?: string | null;
  created_at: number;
}): FrictionEntry | null {
  let fullText = raw.summary ?? '';
  const parsedMeta = parseJsonSafe<{ content?: unknown }>(raw.meta);
  if (typeof parsedMeta?.content === 'string' && parsedMeta.content.trim()) {
    fullText = parsedMeta.content;
  }
  const lines = fullText.replace(/^\uFEFF/, '').split(/\r?\n/);
  const first = lines[0]?.trim() ?? '';
  const m = FRICTION_HEADER_RE.exec(first);
  if (!m) return null;
  const kindRaw = m[1]!;
  const kind: FrictionKind = VALID_KINDS.has(kindRaw) ? (kindRaw as FrictionKind) : 'other';
  const summary = m[2]!.trim();
  let cmd: string | undefined;
  const detailLines: string[] = [];
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (cmd === undefined && line.startsWith('cmd:')) {
      cmd = line.slice(4).trim() || undefined;
    } else if (line.startsWith('detail:')) {
      const rest = line.slice(7).trim();
      if (rest) detailLines.push(rest);
    } else if (line.trim()) {
      detailLines.push(line);
    }
  }
  const detail = detailLines.length > 0 ? detailLines.join('\n') : undefined;
  return {
    id: raw.id,
    actorId: raw.actor_id,
    kind,
    summary,
    ...(cmd ? { cmd } : {}),
    ...(detail ? { detail } : {}),
    createdAt: Number(raw.created_at ?? 0),
  };
}

function parseSinceMs(raw: string | undefined, now: number): number | null {
  if (raw === undefined) return null;
  const trimmed = raw.trim();
  const v = trimmed.toLowerCase();
  const dur = /^(\d+(?:\.\d+)?)(m|h|d|w)$/.exec(v);
  if (dur) {
    const n = Number(dur[1]);
    const unit = dur[2];
    const mult = unit === 'm' ? 60_000 : unit === 'h' ? 3_600_000 : unit === 'd' ? 86_400_000 : 7 * 86_400_000;
    return Math.floor(now - n * mult);
  }
  const parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed)) {
    throw new Error(`Invalid --since value ${JSON.stringify(raw)} (expected e.g. 30m, 24h, 7d, 2w, or ISO timestamp)`);
  }
  return parsed;
}

function escapeSqlLike(value: string): string {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

const USAGE = `Usage:
  ctx note friction add --kind <missing_file|bad_cred|silent_fail|cli_wall|sandbox|other> --summary TEXT [--cmd CMD] [--detail TEXT] [--actor ID] [--json]
  ctx note friction list [--kind KIND] [--since 24h|7d|ISO] [--actor ID | --subtree ID] [--limit N] [--json]
`;
const FRICTION_ADD_FLAGS = new Set(['help', 'json', 'kind', 'summary', 'm', 'message', 'cmd', 'detail', 'actor']);
const FRICTION_LIST_FLAGS = new Set(['help', 'json', 'kind', 'since', 'actor', 'subtree', 'limit', 'l']);

export async function cmdFriction(argv: string[], ctxEnv: CtxEnv): Promise<number> {
  let sub = argv[0];
  let rest = argv.slice(1);
  if (sub && sub !== '--' && sub !== '-h' && sub !== '--help' && sub !== 'help' && sub !== 'add' && sub !== 'list' && sub !== 'ls' && sub.startsWith('-')) {
    const ddIdx = argv.indexOf('--');
    const head = ddIdx === -1 ? argv : argv.slice(0, ddIdx);
    const pre = parseCliArgs(head);
    const firstPos = pre.positionals[0];
    const posIdx = pre.positionalIndices[0];
    if (firstPos && posIdx !== undefined && (firstPos === 'add' || firstPos === 'list' || firstPos === 'ls' || firstPos === 'help')) {
      sub = firstPos;
      rest = [...argv.slice(0, posIdx), ...argv.slice(posIdx + 1)];
    } else if (getBoolFlag(pre, 'help')) {
      process.stdout.write(USAGE);
      return 0;
    }
  }
  if (!sub || sub === '-h' || sub === '--help' || sub === 'help') {
    process.stdout.write(USAGE);
    return 0;
  }

  if (sub === 'add') {
    const parsed = parseCliArgs(rest);
    if (getBoolFlag(parsed, 'help')) {
      process.stdout.write(USAGE);
      return 0;
    }
    assertAllowedFlags(parsed, FRICTION_ADD_FLAGS, 'ctx note friction add', USAGE.trim());
    const asJson = getBoolFlag(parsed, 'json');
    const kindRaw = (requireOptionalStringFlag(parsed, ['kind'], '--kind') ?? 'other').trim().toLowerCase();
    if (!VALID_KINDS.has(kindRaw)) {
      throw new Error(
        `Invalid --kind ${JSON.stringify(kindRaw)} (expected ${FRICTION_KINDS.join('|')})`,
      );
    }
    const kind = kindRaw as FrictionKind;
    const summaryFlag = requireOptionalStringFlag(parsed, ['summary', 'm', 'message'], '--summary');
    const positionalSummary = parsed.positionals.join(' ').trim();
    if (summaryFlag !== undefined && positionalSummary.length > 0) {
      throw new Error(
        `Cannot combine --summary/-m/--message with positional text ${JSON.stringify(parsed.positionals[0])} on "ctx note friction add".`,
      );
    }
    const summary = (summaryFlag ?? positionalSummary).trim();
    if (!summary) {
      throw new Error('ctx note friction add requires --summary TEXT');
    }
    const cmd = requireOptionalStringFlag(parsed, ['cmd'], '--cmd');
    const detail = requireOptionalStringFlag(parsed, ['detail'], '--detail');
    const actorId = requireOptionalStringFlag(parsed, ['actor'], '--actor') ?? ctxEnv.actorId;
    const content = formatFrictionNote({ kind, summary, cmd, detail });

    const res = await withKernelClient(ctxEnv, (client) =>
      client.request<{ id: string; traceId: string | null; position: number; seq: number }>({
        op: 'note.create',
        note: {
          actorId,
          content,
          attachToView: false,
        },
      }),
    );

    if (asJson) {
      writeOutput({ ...res, actorId, kind, summary, ...(cmd ? { cmd } : {}), ...(detail ? { detail } : {}) }, true);
    } else {
      process.stdout.write(`recorded friction ${res.id} [${kind}] ${summary}\n`);
    }
    return 0;
  }

  if (sub === 'list') {
    const parsed = parseCliArgs(rest);
    if (getBoolFlag(parsed, 'help')) {
      process.stdout.write(USAGE);
      return 0;
    }
    assertAllowedFlags(parsed, FRICTION_LIST_FLAGS, 'ctx note friction list', USAGE.trim());
    if (parsed.positionals.length > 0) {
      throw new Error(`Unexpected argument ${JSON.stringify(parsed.positionals[0])} for "ctx note friction list".`);
    }
    const asJson = getBoolFlag(parsed, 'json');
    const kindFilter = requireOptionalStringFlag(parsed, ['kind'], '--kind')?.trim().toLowerCase();
    if (kindFilter && !VALID_KINDS.has(kindFilter)) {
      throw new Error(
        `Invalid --kind ${JSON.stringify(kindFilter)} (expected ${FRICTION_KINDS.join('|')})`,
      );
    }
    const actorFilter = requireOptionalStringFlag(parsed, ['actor'], '--actor')?.trim();
    const rawSubtreeFlag = parsed.flags.get('subtree');
    if (
      parsed.danglingFlags?.has('subtree') ||
      (rawSubtreeFlag !== undefined && (typeof rawSubtreeFlag !== 'string' || !rawSubtreeFlag.trim()))
    ) {
      throw new Error('Invalid --subtree value: expected a non-empty actor ID (usage: ctx note friction list --subtree ID)');
    }
    const subtreeFilter = typeof rawSubtreeFlag === 'string' ? rawSubtreeFlag.trim() : undefined;
    if (actorFilter && subtreeFilter) {
      throw new Error('Cannot combine --actor and --subtree');
    }
    const limit = parsePositiveLimitFlag(parsed, 'limit', {
      aliases: ['l'],
      defaultValue: 50,
      max: 500,
    });
    const sinceMs = parseSinceMs(requireOptionalStringFlag(parsed, ['since'], '--since'), Date.now());

    const rows = await withReadOnlyDbOrProxy(
      ctxEnv,
      (db) => {
        const clauses = [`kind = 'note'`, `summary LIKE ? ESCAPE '\\'`];
        const params: Array<string | number> = [];
        let ctePrefix = '';
        if (subtreeFilter) {
          ctePrefix = `WITH RECURSIVE subtree(id) AS (
               SELECT ? AS id
               UNION
               SELECT a.id
               FROM actors a
               JOIN subtree s ON a.parent_id = s.id
             )\n`;
          params.push(subtreeFilter);
        }
        params.push(
          kindFilter
            ? `${escapeSqlLike(`[harness-friction:${kindFilter}]`)}%`
            : `${escapeSqlLike('[harness-friction:')}%`,
        );
        if (subtreeFilter) {
          clauses.push(`actor_id IN (SELECT id FROM subtree)`);
        } else if (actorFilter) {
          clauses.push(`actor_id = ?`);
          params.push(actorFilter);
        }
        if (sinceMs !== null) {
          clauses.push(`created_at >= ?`);
          params.push(sinceMs);
        }
        return db
          .prepare(
            `${ctePrefix}SELECT id, actor_id, summary, meta, created_at
             FROM messages_meta
             WHERE ${clauses.join(' AND ')}
             ORDER BY created_at DESC, rowid DESC
             LIMIT ?`,
          )
          .all(...params, limit) as Array<{
          id: string;
          actor_id: string;
          summary: string;
          meta: string | null;
          created_at: number;
        }>;
      },
      (client) =>
        client.request<
          Array<{
            id: string;
            actor_id: string;
            summary: string;
            meta: string | null;
            created_at: number;
          }>
        >({
          op: 'note.friction.list',
          ...(kindFilter ? { kind: kindFilter } : {}),
          ...(subtreeFilter ? { subtree: subtreeFilter } : {}),
          ...(actorFilter ? { targetActorId: actorFilter } : {}),
          ...(sinceMs !== null ? { sinceMs } : {}),
          limit,
        }),
    );
    const entries: FrictionEntry[] = [];
    for (const r of rows) {
      const entry = parseFrictionNote(r);
      if (entry) entries.push(entry);
    }

    if (asJson) {
      writeOutput({ count: entries.length, entries }, true);
    } else if (entries.length === 0) {
      process.stdout.write('(no friction entries)\n');
    } else {
      for (const e of entries) {
        const ts = new Date(e.createdAt).toISOString().slice(0, 16).replace('T', ' ');
        const cmdPart = e.cmd ? ` | cmd=${e.cmd}` : '';
        process.stdout.write(`${e.id}\t${ts}\t${e.actorId}\t[${e.kind}]\t${e.summary}${cmdPart}\n`);
      }
    }
    return 0;
  }

  throw new Error(`Unknown friction subcommand: ${sub}. Expected add|list.`);
}

import { ctxBodyExample, findFencedCodeLines } from '../../../../platform/src/index.ts';
import { parseJsonSafe } from '../../cli-output.ts';
import {
  evaluatePinnedMemoryBudget,
  formatActorContextSummary,
  isActorAuthorizedForAllPinnedAudit,
  listAllPinnedNotes,
  queryActorStatusSnapshot,
  type ActorStatusSnapshot,
  type AllPinnedNoteRecord,
} from '../../../../store/src/index.ts';
import { resolveTextBodyInput } from '../body-input.ts';
import {
  assertAllowedFlags,
  getBoolFlag,
  parseCliArgs,
  parsePositiveLimitFlag,
  requireCsvFlagValues,
  requireOptionalStringFlag,
  resolveExecutionLeaseFields,
  stripLongFlags,
  withKernelClient,
  withReadOnlyDb,
  withReadOnlyDbOrProxy,
  writeOutput,
  type CtxEnv,
} from '../env.ts';
import { HOST_OPS_DOCS_PATH } from '../oss-boundary.ts';
import { assertRegisteredCallerActor } from './issue-mutations.ts';
import {
  annotatePinnedNotesWithBudget,
  evaluateProxiedAllPinnedBudget,
  fetchProxiedPinnedNotes,
  formatPinWriteBudgetWarning,
  formatPinnedMemoryBudgetSummarySuffix,
  formatPinnedNoteOmittedTag,
  inspectPinWriteBudgetWarning,
  loadActorPinnedNotesAndBudgetFromDb,
  resolveAllPinnedBudgetViewFromDb,
} from './pinned-memory-budget.ts';
import {
  aggregatePoolCapacity,
  formatPoolCapacityLine,
  queryPoolCapacitySnapshot,
  type PoolCapacityEntry,
  type RawHeldWorkerInput,
  type RawPoolNodeInput,
} from './pool-capacity.ts';

export {
  DEFAULT_CAT_MAX_LINES,
  cmdCat,
  cmdLog,
  parseCatTarget,
  type LogRowStats,
  type ParsedCatTarget,
} from './context-log.ts';

const NOTE_USAGE = [
  'Usage:',
  '  ctx note [-m TEXT | --file <path|->] [--sources a,b] [--actor ID] [--pin [--scope SCOPE] [--topic TOPIC]] [--json]',
  `    (use ${ctxBodyExample().requiredHelp}; --pin adds to <memory>; --body-file/-f aliases supported)`,
  '  ctx note pin <noteId> [--scope SCOPE] [--topic TOPIC] [--actor ID] [--json]',
  '  ctx note unpin <noteId> [--actor ID] [--reason TEXT] [--superseded-by ID] [--invalid-at MS] [--json]',
  '  ctx note list [--pinned [--all]] [--actor ID] [--limit N] [--json]',
  '  ctx note friction add --kind K --summary TEXT [--cmd CMD] [--detail TEXT] [--json]',
  '  ctx note friction list [--kind K] [--since 24h|7d] [--actor ID | --subtree ID] [--limit N] [--json]',
].join('\n');

const NOTE_MISTYPED_READ_SUBCOMMANDS = new Set(['show', 'get', 'view', 'cat', 'read', 'inspect']);
const NOTE_MISTYPED_CRUD_SUBCOMMANDS = new Set(['create', 'add', 'delete', 'drop', 'rm', 'remove']);
const NOTE_SUBVERBS = new Set(['pin', 'unpin', 'list', 'ls', 'friction']);
const NOTE_PRE_PARSE_BOOL_FLAGS = new Set(['pin', 'system-pin', 'pinned', 'all']);
const NOTE_CREATE_BODY_FLAGS = ['m', 'message', 'body', 'f', 'file', 'body-file'] as const;

const NOTE_CREATE_FLAGS = new Set([
  'help', 'json', 'f', 'file', 'body-file', 'm', 'message', 'body', 'actor', 'id', 'sources', 'pin',
  'system-pin', 'scope', 'topic', 't',
]);
const NOTE_PIN_USAGE = 'Usage: ctx note pin <noteId> [--scope SCOPE] [--topic TOPIC] [--actor ID] [--json]';
const NOTE_UNPIN_USAGE = 'Usage: ctx note unpin <noteId> [--actor ID] [--reason TEXT] [--superseded-by ID] [--invalid-at MS] [--json]';
const NOTE_LIST_USAGE = 'Usage: ctx note list [--pinned [--all]] [--actor ID] [--limit N] [--json]';

const NOTE_PIN_FLAGS = new Set(['help', 'json', 'id', 'actor', 'scope', 'topic', 't']);
const NOTE_UNPIN_FLAGS = new Set(['help', 'json', 'id', 'actor', 'reason', 'superseded-by', 'invalid-at']);
const NOTE_LIST_FLAGS = new Set(['help', 'json', 'pinned', 'pin', 'all', 'actor', 'limit', 'l']);
const COMPACT_USAGE =
  `Usage: ctx compact [--file <path|-> | -m TEXT] [--actor ID] [--sources a,b] [--keep id1,id2] [--json]\n  (use ${ctxBodyExample().requiredHelp}; --body-file/-f aliases supported)`;
const COMPACT_FLAGS = new Set([
  'help', 'json', 'f', 'file', 'body-file', 'm', 'message', 'body', 'actor', 'sources', 'keep', 'keep-ids',
]);
const STATUS_USAGE =
  `Usage:\n  ctx status [--actor ID] [--json]\n  ctx status --diag [--summary] [--refresh] [--gateway URL] [--timeout MS] [--json]  (host-ops; see ${HOST_OPS_DOCS_PATH})`;
const STATUS_FLAGS = new Set(['help', 'json', 'actor', 'diag', 'summary', 'refresh']);
const STATUS_DIAG_ONLY_FLAGS = [
  'summary', 'refresh', 'gateway', 'token', 'execd', 'timeout', 'baseline', 'save-snapshot',
] as const;
const STATUS_DIAG_ONLY_BOOL_FLAGS = new Set(['summary', 'refresh']);

async function notePin(argv: string[], ctxEnv: CtxEnv): Promise<number> {
  const parsed = parseCliArgs(argv);
  if (getBoolFlag(parsed, 'help')) {
    process.stdout.write(`${NOTE_PIN_USAGE}\n`);
    return 0;
  }
  assertAllowedFlags(parsed, NOTE_PIN_FLAGS, 'ctx note pin', NOTE_PIN_USAGE);
  const asJson = getBoolFlag(parsed, 'json');
  const idFlag = requireOptionalStringFlag(parsed, ['id'], '--id');
  if (idFlag !== undefined && parsed.positionals.length > 0) {
    throw new Error(`Cannot combine --id with positional noteId ${JSON.stringify(parsed.positionals[0])} on "ctx note pin".\n${NOTE_PIN_USAGE}`);
  }
  if (parsed.positionals.length > 1) {
    throw new Error(`Unexpected extra argument ${JSON.stringify(parsed.positionals[1])} for "ctx note pin".\n${NOTE_PIN_USAGE}`);
  }
  const noteId = (idFlag ?? parsed.positionals[0] ?? '').trim();
  if (!noteId) {
    throw new Error(NOTE_PIN_USAGE);
  }
  const actorId = requireOptionalStringFlag(parsed, ['actor'], '--actor') ?? ctxEnv.actorId;
  const scope = requireOptionalStringFlag(parsed, ['scope'], '--scope');
  const topic = requireOptionalStringFlag(parsed, ['topic', 't'], '--topic');
  await assertRegisteredCallerActor(ctxEnv);
  if (actorId.trim() !== ctxEnv.actorId.trim()) {
    await assertRegisteredCallerActor(ctxEnv, actorId, 'target actor');
  }
  const res = await withKernelClient(ctxEnv, (client) =>
    client.request<{ id: string; scope: string; topic: string; pinnedBy: string; pinnedAt: number; seq: number }>({
      op: 'note.pin',
      noteId,
      actorId,
      ...(scope !== undefined ? { scope } : {}),
      ...(topic !== undefined ? { topic } : {}),
    }),
  );
  const budgetWarning = await inspectPinWriteBudgetWarning(ctxEnv, {
    noteId: res.id,
    actorId,
    scope: res.scope,
    topic: res.topic,
  });
  if (budgetWarning) {
    process.stderr.write(`${formatPinWriteBudgetWarning(budgetWarning)}\n`);
  }
  const out = budgetWarning ? { ...res, budgetWarning } : res;
  writeOutput(out, asJson, `pinned ${res.id} [${res.scope}] (${res.topic}) by ${res.pinnedBy}`);
  return 0;
}

async function noteUnpin(argv: string[], ctxEnv: CtxEnv): Promise<number> {
  const parsed = parseCliArgs(argv);
  if (getBoolFlag(parsed, 'help')) {
    process.stdout.write(`${NOTE_UNPIN_USAGE}\n`);
    return 0;
  }
  assertAllowedFlags(parsed, NOTE_UNPIN_FLAGS, 'ctx note unpin', NOTE_UNPIN_USAGE);
  const asJson = getBoolFlag(parsed, 'json');
  const idFlag = requireOptionalStringFlag(parsed, ['id'], '--id');
  if (idFlag !== undefined && parsed.positionals.length > 0) {
    throw new Error(`Cannot combine --id with positional noteId ${JSON.stringify(parsed.positionals[0])} on "ctx note unpin".\n${NOTE_UNPIN_USAGE}`);
  }
  if (parsed.positionals.length > 1) {
    throw new Error(`Unexpected extra argument ${JSON.stringify(parsed.positionals[1])} for "ctx note unpin".\n${NOTE_UNPIN_USAGE}`);
  }
  const noteId = (idFlag ?? parsed.positionals[0] ?? '').trim();
  if (!noteId) {
    throw new Error(NOTE_UNPIN_USAGE);
  }
  const actorId = requireOptionalStringFlag(parsed, ['actor'], '--actor') ?? ctxEnv.actorId;
  const reason = requireOptionalStringFlag(parsed, ['reason'], '--reason');
  const supersededBy = requireOptionalStringFlag(parsed, ['superseded-by'], '--superseded-by');
  const invalidAtRaw = requireOptionalStringFlag(parsed, ['invalid-at'], '--invalid-at');
  let invalidAt: number | undefined;
  if (invalidAtRaw !== undefined) {
    if (!/^\d+$/.test(invalidAtRaw)) {
      throw new Error(`Invalid --invalid-at value (${invalidAtRaw}). Expected positive integer epoch ms timestamp.`);
    }
    invalidAt = Number.parseInt(invalidAtRaw, 10);
    if (!Number.isSafeInteger(invalidAt) || invalidAt <= 0) {
      throw new Error(`Invalid --invalid-at value (${invalidAtRaw}). Expected positive integer epoch ms timestamp.`);
    }
  }
  const res = await withKernelClient(ctxEnv, (client) =>
    client.request<{
      unpinned: boolean;
      id: string;
      source: string;
      seq: number;
      invalidAt?: number;
      supersededBy?: string;
    }>({
      op: 'note.unpin',
      noteId,
      actorId,
      ...(reason !== undefined ? { reason } : {}),
      ...(supersededBy !== undefined ? { supersededBy } : {}),
      ...(invalidAt !== undefined ? { invalidAt } : {}),
    }),
  );
  const supersededSuffix = res.supersededBy ? ` (superseded by ${res.supersededBy})` : '';
  writeOutput(res, asJson, res.unpinned ? `unpinned ${res.id}${supersededSuffix}` : `not pinned: ${res.id}`);
  return 0;
}

async function noteList(argv: string[], ctxEnv: CtxEnv): Promise<number> {
  const parsed = parseCliArgs(argv, { booleanFlags: ['pinned', 'pin', 'all'] });
  if (getBoolFlag(parsed, 'help')) {
    process.stdout.write(`${NOTE_LIST_USAGE}\n`);
    return 0;
  }
  assertAllowedFlags(parsed, NOTE_LIST_FLAGS, 'ctx note list', NOTE_LIST_USAGE);
  if (parsed.positionals.length > 0) {
    throw new Error(`Unexpected argument ${JSON.stringify(parsed.positionals[0])} for "ctx note list".\n${NOTE_LIST_USAGE}`);
  }
  const asJson = getBoolFlag(parsed, 'json');
  const pinnedOnly = getBoolFlag(parsed, 'pinned', 'pin');
  const listAll = getBoolFlag(parsed, 'all');
  const explicitActor = requireOptionalStringFlag(parsed, ['actor'], '--actor');
  if (listAll && !pinnedOnly) {
    throw new Error(`--all requires --pinned on "ctx note list".\n${NOTE_LIST_USAGE}`);
  }
  if (listAll && explicitActor !== undefined) {
    throw new Error(`Cannot combine --all with --actor on "ctx note list".\n${NOTE_LIST_USAGE}`);
  }
  const actorId = explicitActor ?? ctxEnv.actorId;
  const limit = parsePositiveLimitFlag(parsed, 'limit', {
    aliases: ['l'],
    defaultValue: 50,
    max: 500,
  });

  const writePinnedNotesOutput = <T extends { tokens: number }>(
    items: T[],
    formatLine: (item: T) => string,
    formatSummary: (totalTokens: number) => string,
  ): number => {
    if (asJson) {
      writeOutput(items, true);
      return 0;
    }
    if (items.length === 0) {
      writeOutput(items, false, '(no pinned notes)');
      return 0;
    }
    const totalTokens = items.reduce((acc, n) => acc + n.tokens, 0);
    const lines = items.map(formatLine);
    lines.push(formatSummary(totalTokens));
    writeOutput(items, false, lines.join('\n'));
    return 0;
  };

  if (pinnedOnly && listAll) {
    const { items: rawItems, budget, viewActorId } = await withReadOnlyDbOrProxy(
      ctxEnv,
      (db) => {
        if (!isActorAuthorizedForAllPinnedAudit(db, ctxEnv.actorId)) {
          throw new Error(
            'Forbidden: "ctx note list --pinned --all" is restricted to root actors.',
          );
        }
        const items = listAllPinnedNotes(db, limit);
        const { viewActorId: resolvedViewActorId, budget: resolvedBudget } =
          resolveAllPinnedBudgetViewFromDb(db, ctxEnv.actorId);
        return { items, budget: resolvedBudget, viewActorId: resolvedViewActorId };
      },
      async (client) => {
        const items = await client.request<AllPinnedNoteRecord[]>({
          op: 'note.list_pinned_all',
          limit,
          callerActorId: ctxEnv.actorId,
        });
        const { viewActorId: resolvedViewActorId, budget: resolvedBudget } =
          evaluateProxiedAllPinnedBudget(items, ctxEnv.actorId);
        return { items, budget: resolvedBudget, viewActorId: resolvedViewActorId };
      },
    );
    const items = annotatePinnedNotesWithBudget(rawItems, budget, { allowOutOfScope: true });
    const workerVisibleCount = items.filter((n) => n.workerVisible).length;
    const orphanCount = items.filter((n) => n.orphanedTarget).length;
    return writePinnedNotesOutput(
      items,
      (n) => {
        const visTag = `[${n.visibility ?? (n.workerVisible ? 'worker-visible' : 'scoped')}]`;
        const orphanTag = n.orphanedTarget ? ' [orphan]' : '';
        const omittedTag = formatPinnedNoteOmittedTag(n.promptStatus, budget.maxNotes);
        return `${n.id}\t${visTag}${orphanTag}\t[${n.scope}]${omittedTag}\t~${n.tokens}tok\tby:${n.pinnedBy ?? n.source}\t${n.topic}: ${n.content.replace(/[\r\n]+/g, ' ').slice(0, 100)}`;
      },
      (totalTokens) =>
        `total: ${items.length} pinned note(s) (${workerVisibleCount} worker-visible, ${orphanCount} orphaned), ~${totalTokens} tokens${formatPinnedMemoryBudgetSummarySuffix(budget, viewActorId)}`,
    );
  }

  if (pinnedOnly) {
    const { items: rawItems, budget } = await withReadOnlyDbOrProxy(
      ctxEnv,
      (db) => loadActorPinnedNotesAndBudgetFromDb(db, actorId, limit),
      async (client) => {
        const allItems = await fetchProxiedPinnedNotes(client, explicitActor, Infinity);
        return {
          items: allItems.slice(0, limit),
          budget: evaluatePinnedMemoryBudget(allItems),
        };
      },
    );
    const items = annotatePinnedNotesWithBudget(rawItems, budget);
    return writePinnedNotesOutput(
      items,
      (n) => {
        const omittedTag = formatPinnedNoteOmittedTag(n.promptStatus, budget.maxNotes);
        return `${n.id}\t[${n.scope}]${omittedTag}\t~${n.tokens}tok\tby:${n.pinnedBy ?? n.source}\t${n.topic}: ${n.content.replace(/[\r\n]+/g, ' ').slice(0, 100)}`;
      },
      (totalTokens) =>
        `total: ${items.length} pinned note(s), ~${totalTokens} tokens${formatPinnedMemoryBudgetSummarySuffix(budget)}`,
    );
  }

  const rows = await withReadOnlyDbOrProxy(
    ctxEnv,
    (db) =>
      db
        .prepare(
          `SELECT id, actor_id, summary, token_count, created_at, meta
           FROM messages_meta
           WHERE kind = 'note' AND actor_id = ?
           ORDER BY created_at DESC LIMIT ?`,
        )
        .all(actorId, limit) as Array<{
        id: string;
        actor_id: string;
        summary: string;
        token_count: number;
        created_at: number;
        meta: string;
      }>,
    async (client) => {
      const [logRows, snap] = await Promise.all([
        client.request<Array<Record<string, unknown>>>({
          op: 'log.list',
          ...(explicitActor ? { targetActorId: explicitActor } : {}),
          kinds: ['note'],
          limit,
        }),
        client
          .request<ActorStatusSnapshot>({
            op: 'actor.status',
            ...(explicitActor ? { targetActorId: explicitActor } : {}),
          })
          .catch(() => null),
      ]);
      const pinnedIds = new Set((snap?.pinnedNotes?.items ?? []).map((n) => n.id));
      return logRows.map((r) => ({
        id: String(r.id),
        actor_id: String(r.actor_id),
        summary: String(r.summary ?? ''),
        token_count: Number(r.token_count ?? 0),
        created_at: Number(r.created_at ?? 0),
        meta: pinnedIds.has(String(r.id)) ? JSON.stringify({ systemPin: true }) : '{}',
      }));
    },
  );
  if (asJson) {
    writeOutput(rows, true);
    return 0;
  }
  if (rows.length === 0) {
    writeOutput(rows, false, '(no notes)');
    return 0;
  }
  const lines = rows.map((r) => {
    const sysPin = parseJsonSafe<{ systemPin?: unknown }>(r.meta)?.systemPin === true;
    return `${r.id}\t${sysPin ? '[pinned]' : '[note]'}\t${r.summary.replace(/[\r\n]+/g, ' ').slice(0, 120)}`;
  });
  writeOutput(rows, false, lines.join('\n'));
  return 0;
}

export async function cmdNote(argv: string[], ctxEnv: CtxEnv): Promise<number> {
  const first = argv[0];
  if (first === 'pin') return notePin(argv.slice(1), ctxEnv);
  if (first === 'unpin') return noteUnpin(argv.slice(1), ctxEnv);
  if (first === 'list' || first === 'ls') return noteList(argv.slice(1), ctxEnv);
  if (first === 'friction') {
    const { cmdFriction } = await import('./friction.ts');
    return cmdFriction(argv.slice(1), ctxEnv);
  }

  if (argv.length > 0 && first !== '--') {
    const ddIdx = argv.indexOf('--');
    const head = ddIdx === -1 ? argv : argv.slice(0, ddIdx);
    const pre = parseCliArgs(head, { booleanFlags: NOTE_PRE_PARSE_BOOL_FLAGS });
    const firstPos = pre.positionals[0];
    const hasCreateBodyFlag = NOTE_CREATE_BODY_FLAGS.some((k) => pre.flags.has(k));
    if (firstPos && NOTE_SUBVERBS.has(firstPos) && !hasCreateBodyFlag) {
      const posIdx = pre.positionalIndices[0];
      if (posIdx !== undefined) {
        const subArgs = [...argv.slice(0, posIdx), ...argv.slice(posIdx + 1)];
        if (firstPos === 'pin') return notePin(subArgs, ctxEnv);
        if (firstPos === 'unpin') return noteUnpin(subArgs, ctxEnv);
        if (firstPos === 'list' || firstPos === 'ls') return noteList(subArgs, ctxEnv);
        if (firstPos === 'friction') {
          const { cmdFriction } = await import('./friction.ts');
          return cmdFriction(subArgs, ctxEnv);
        }
      }
    }
  }

  const parsed = parseCliArgs(argv, { booleanFlags: ['pin', 'system-pin'] });
  if (getBoolFlag(parsed, 'help')) {
    process.stdout.write(`${NOTE_USAGE}\n`);
    return 0;
  }
  const asJson = getBoolFlag(parsed, 'json');
  const hasInlineNoteInput =
    parsed.flags.has('m') ||
    parsed.flags.has('message') ||
    parsed.flags.has('body');
  const hasFileNoteInput =
    parsed.flags.has('f') ||
    parsed.flags.has('file') ||
    parsed.flags.has('body-file');

  // Always validate unknown flags and guard mistyped read/CRUD subcommands or stray positionals
  // unconditionally (even when -m/--file is present, e.g. `ctx note create -m "text"` or `ctx note --bogus -m "text"`).
  assertAllowedFlags(parsed, NOTE_CREATE_FLAGS, 'ctx note', NOTE_USAGE);
  if (parsed.positionals.length >= 1) {
    const firstPos = parsed.positionals[0]!;
    const lower = firstPos.toLowerCase();
    if (NOTE_MISTYPED_READ_SUBCOMMANDS.has(lower)) {
      const targetHint = parsed.positionals[1] ?? '<noteId>';
      throw new Error(
        `Unknown note subcommand "${firstPos}". Use "ctx show ${targetHint}" to read a note (or "ctx note list" to list notes; pass -m TEXT or --file - if writing a note starting with "${firstPos}").`,
      );
    }
    if (NOTE_MISTYPED_CRUD_SUBCOMMANDS.has(lower)) {
      throw new Error(
        `Unknown note subcommand "${firstPos}". Use -m TEXT or --file <path|-> to create a note, or pin|unpin|list|friction.\n${NOTE_USAGE}`,
      );
    }
    // Note: `--file`/`-f` + positional text is rejected with `Cannot combine <flag> with positional text` by resolveTextBodyInput.
    if (hasInlineNoteInput && !hasFileNoteInput) {
      throw new Error(
        `Unexpected positional argument ${JSON.stringify(firstPos)} when using -m/--message/--body on "ctx note".\n${NOTE_USAGE}`,
      );
    }
  }

  const systemPin = getBoolFlag(parsed, 'pin', 'system-pin');
  const pinOnlyFlagsProvided: string[] = [];
  if (parsed.flags.has('scope')) pinOnlyFlagsProvided.push('--scope');
  if (parsed.flags.has('topic')) pinOnlyFlagsProvided.push('--topic');
  else if (parsed.flags.has('t')) pinOnlyFlagsProvided.push('-t');
  if (pinOnlyFlagsProvided.length > 0 && !systemPin) {
    const flagList = pinOnlyFlagsProvided.join('/');
    throw new Error(`${flagList} require --pin on "ctx note" to pin in <memory>.`);
  }

  const actorId = requireOptionalStringFlag(parsed, ['actor'], '--actor') ?? ctxEnv.actorId;
  const id = requireOptionalStringFlag(parsed, ['id'], '--id');
  const sources = requireCsvFlagValues(parsed, ['sources'], '--sources') ?? [];
  const scope = requireOptionalStringFlag(parsed, ['scope'], '--scope');
  const topic = requireOptionalStringFlag(parsed, ['topic', 't'], '--topic');

  const content = (
    await resolveTextBodyInput({
      parsed,
      cwd: ctxEnv.cwd,
      inlineFlags: ['m', 'message', 'body'],
      positionalText: parsed.positionals.length ? parsed.positionals.join(' ') : undefined,
      allowImplicitPipedStdin: true,
      requireNonEmpty: 'always',
      emptyErrorMessage: NOTE_USAGE,
      fieldLabel: 'note content',
    })
  ).text!;

  if (systemPin) {
    await assertRegisteredCallerActor(ctxEnv);
    if (actorId.trim() !== ctxEnv.actorId.trim()) {
      await assertRegisteredCallerActor(ctxEnv, actorId, 'target actor');
    }
  }

  const res = await withKernelClient(ctxEnv, (client) =>
    client.request<{ id: string; traceId: string | null; position: number; seq: number; systemPin?: boolean; scope?: string; topic?: string }>({
      op: 'note.create',
      note: {
        id,
        actorId,
        content,
        sources,
        ...(systemPin ? { systemPin: true, scope, topic } : {}),
      },
    }),
  );

  const budgetWarning = systemPin
    ? await inspectPinWriteBudgetWarning(ctxEnv, {
        noteId: res.id,
        actorId,
        scope: res.scope ?? scope,
        topic: res.topic ?? topic,
      })
    : null;
  if (budgetWarning) {
    process.stderr.write(`${formatPinWriteBudgetWarning(budgetWarning)}\n`);
  }
  const out = budgetWarning ? { ...res, budgetWarning } : res;
  writeOutput(out, asJson, systemPin ? `${res.id} (pinned in <memory>: ${res.scope ?? ''})` : res.id);
  return 0;
}

export async function cmdCompact(argv: string[], ctxEnv: CtxEnv): Promise<number> {
  const parsed = parseCliArgs(argv);
  if (getBoolFlag(parsed, 'help')) {
    process.stdout.write(`${COMPACT_USAGE}\n`);
    return 0;
  }
  assertAllowedFlags(parsed, COMPACT_FLAGS, 'ctx compact', COMPACT_USAGE);
  const asJson = getBoolFlag(parsed, 'json');
  const actorId = requireOptionalStringFlag(parsed, ['actor'], '--actor') ?? ctxEnv.actorId;
  const sources = requireCsvFlagValues(parsed, ['sources'], '--sources');
  const keepIds =
    requireCsvFlagValues(parsed, ['keep', 'keep-ids'], '--keep', {
      conflictAliases: false,
      missingMessage: 'Missing value for --keep (expected comma-separated entry IDs)',
      emptyMessage: () => 'Missing value for --keep (expected comma-separated entry IDs)',
    }) ?? [];

  const rawDoc = (
    await resolveTextBodyInput({
      parsed,
      cwd: ctxEnv.cwd,
      inlineFlags: ['m', 'message', 'body'],
      positionalText: parsed.positionals.length ? parsed.positionals.join(' ') : undefined,
      allowImplicitPipedStdin: true,
      requireNonEmpty: 'always',
      emptyErrorMessage:
        'Usage: ctx compact [--file <path|-> | -m TEXT] [--actor ID] [--sources a,b] [--keep id1,id2]',
      fieldLabel: 'compact document',
    })
  ).text!;

  // Split multi-note compact document separated by standalone horizontal rule `---`
  const lines = rawDoc.replace(/\r\n/g, '\n').split('\n');
  const fenced = findFencedCodeLines(lines);
  const parts: string[] = [];
  let start = 0;
  for (let i = 0; i <= lines.length; i++) {
    if (i < lines.length && (fenced[i] || !/^---[ \t]*$/.test(lines[i]!))) continue;
    const part = lines.slice(start, i).join('\n').trim();
    if (part) parts.push(part);
    start = i + 1;
  }
  if (parts.length === 0) {
    throw new Error(
      'Cannot compact an empty document. Provide text via --file <path|-> or -m TEXT.',
    );
  }
  const notes = parts.map((content) => (sources !== undefined ? { content, sources } : { content }));

  // Resolve active execution lease identity for self-compact fencing from per-turn env vars.
  // When running through `runner-ctx-proxy` (`WorkerCapabilityProxy`), the proxy authoritatively
  // stamps the live `(turnId, leaseEpoch)` regardless of static process env.
  const selfLeaseFields = actorId === ctxEnv.actorId ? resolveExecutionLeaseFields(ctxEnv) : {};

  const res = await withKernelClient(ctxEnv, (client) =>
    client.request<{
      keptIds?: string[];
      keptCount?: number;
      missingKeepIds?: string[];
      filteredKeepIds?: string[];
      filteredKeepCount?: number;
      filteredKeepReasons?: Record<string, 'compact' | 'system_pin'>;
      deactivated: number;
      noteIds: string[];
      compactNoteId: string;
      compactCount?: number;
      seq: number;
    }>({
      op: 'compact.commit',
      compact: {
        actorId,
        notes,
        ...(keepIds.length > 0 ? { keepIds } : {}),
        ...selfLeaseFields,
      },
    }),
  );

  if (res.filteredKeepIds && res.filteredKeepIds.length > 0) {
    const described = res.filteredKeepIds.map((id) => {
      const reason = res.filteredKeepReasons?.[id];
      if (reason === 'compact') return `${id} (compact handoff)`;
      if (reason === 'system_pin') return `${id} (system-pinned in <memory>)`;
      return id;
    });
    process.stderr.write(
      `warning: --keep filtered ${res.filteredKeepIds.length} ineligible ID(s) (skipped): ${described.join(', ')}\n`,
    );
  }
  if (res.missingKeepIds && res.missingKeepIds.length > 0) {
    process.stderr.write(
      `warning: --keep ID(s) not found in active view (skipped): ${res.missingKeepIds.join(', ')}\n`,
    );
  }
  const keptSuffix = res.keptCount && res.keptCount > 0 ? ` (kept ${res.keptCount})` : '';
  writeOutput(
    res,
    asJson,
    `compacted ${res.deactivated} entries${keptSuffix} -> ${res.compactNoteId}`,
  );
  return 0;
}

export async function cmdStatus(argv: string[], ctxEnv: CtxEnv): Promise<number> {
  const parsed = parseCliArgs(argv, { booleanFlags: ['diag', 'summary', 'refresh'] });
  const wantHelp = getBoolFlag(parsed, 'help');
  if (getBoolFlag(parsed, 'diag')) {
    if (!wantHelp && parsed.flags.has('actor')) {
      throw new Error(
        '--actor is not supported with --diag on "ctx status" (diagnostics are system-wide).',
      );
    }
    const rest = stripLongFlags(argv, ['diag']);
    const { cmdDiag } = await import('./diag.ts');
    return cmdDiag(rest, ctxEnv);
  }
  if (wantHelp) {
    process.stdout.write(`${STATUS_USAGE}\n`);
    return 0;
  }
  const diagOnlyProvided = STATUS_DIAG_ONLY_FLAGS.filter((k) =>
    STATUS_DIAG_ONLY_BOOL_FLAGS.has(k) ? getBoolFlag(parsed, k) : parsed.flags.has(k),
  );
  if (diagOnlyProvided.length > 0) {
    const flagList = diagOnlyProvided.map((k) => `--${k}`).join('/');
    throw new Error(
      `${flagList} require --diag on "ctx status" (use "ctx status --diag ..." for runtime diagnostics).\n${STATUS_USAGE}`,
    );
  }
  assertAllowedFlags(parsed, STATUS_FLAGS, 'ctx status', STATUS_USAGE);
  if (parsed.positionals.length > 0) {
    throw new Error(`Unexpected argument ${JSON.stringify(parsed.positionals[0])} for "ctx status".\n${STATUS_USAGE}`);
  }
  const asJson = getBoolFlag(parsed, 'json');
  const explicitActor = requireOptionalStringFlag(parsed, ['actor'], '--actor');
  const actorId = explicitActor ?? ctxEnv.actorId;
  const now = Date.now();

  const status = await withReadOnlyDbOrProxy<ActorStatusSnapshot & { poolCapacity?: PoolCapacityEntry[] }>(
    ctxEnv,
    (db) => {
      const snap = queryActorStatusSnapshot(db, actorId, now, {
        dbPath: ctxEnv.stateDbPath,
        cwd: ctxEnv.cwd,
        env: ctxEnv.rawEnv,
      });
      // Unregistered actors have no assembled system prompt; never report fallback project-role pinned notes as injected.
      if (!snap.actor) {
        return {
          ...snap,
          pinnedNotes: { count: 0, tokens: 0, items: [] },
        };
      }
      if (String(snap.actor.kind ?? '') === 'root') {
        return {
          ...snap,
          poolCapacity: queryPoolCapacitySnapshot(db),
        };
      }
      return snap;
    },
    async (client) => {
      const snap = await client.request<ActorStatusSnapshot>({
        op: 'actor.status',
        ...(explicitActor ? { targetActorId: explicitActor } : {}),
      });
      if (!snap.actor) {
        return {
          ...snap,
          pinnedNotes: { count: 0, tokens: 0, items: [] },
        };
      }
      if (String(snap.actor.kind ?? '') === 'root') {
        const [nodeRes, heldRes] = await Promise.all([
          client
            .request<{ nodes?: RawPoolNodeInput[] }>({ op: 'node.list', status: 'online' })
            .catch(() => null),
          client
            .request<{ actors?: Array<{ id: string; kind?: string; model?: string | null; holdReason?: string | null; statusLine?: string | null }> }>({
              op: 'actor.list',
              filter: { status: 'held' },
            })
            .catch(() => null),
        ]);
        const heldWorkers: RawHeldWorkerInput[] = (heldRes?.actors ?? [])
          .filter((a) => !a.kind || a.kind === 'worker')
          .map((a) => ({
            id: a.id,
            model: a.model ?? null,
            holdReason: a.holdReason ?? null,
            statusLine: a.statusLine ?? null,
          }));
        return {
          ...snap,
          poolCapacity: aggregatePoolCapacity(nodeRes?.nodes ?? [], heldWorkers),
        };
      }
      return snap;
    },
  );

  if (asJson) {
    writeOutput(status, true);
    return 0;
  }

  const pinnedNotesStatusSuffix =
    status.pinnedNotes.count > 0 ? '(in system prompt)' : '(none in system prompt)';
  const poolLine = status.poolCapacity ? formatPoolCapacityLine(status.poolCapacity) : null;
  const lines = [
    `actor: ${status.actorId} (${status.actor ? String(status.actor.status) : 'unregistered'})`,
    `context: ${formatActorContextSummary(status)}`,
    `pinned_notes: ${status.pinnedNotes.count} notes, ~${status.pinnedNotes.tokens} tokens ${pinnedNotesStatusSuffix}`,
    `inbox: ${status.inboxReady} ready, ${status.inboxScheduled} scheduled`,
    `issues: ${status.openIssues} open`,
    `waits: ${status.waitingCount} waiting`,
    ...(poolLine ? [poolLine] : []),
  ];
  writeOutput(status, false, lines.join('\n'));
  return 0;
}

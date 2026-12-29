import { ctxBodyExample } from '../../../../platform/src/index.ts';
import { parseDurationMs } from '../../../../platform/src/time-parser.ts';
import type { KernelClient } from '../kernel-client.ts';
import {
  normalizeDeferUntil,
  isCanonicalIssueStatus,
  normalizeOwnerSignal,
  parseParticipants,
  type CanonicalIssueStatus,
  type OwnerSignal,
} from '../../../../store/src/index.ts';
import { resolveTextBodyInput } from '../body-input.ts';
import {
  assertAllowedFlags,
  getBoolFlag,
  getStringFlag,
  normalizeRelativeTimeArg,
  parseCliArgs,
  requireCsvFlagValues,
  requireOptionalStringFlag,
  resolveExecutionLeaseFields,
  splitCsv,
  withKernelClient,
  withReadOnlyDb,
  withReadOnlyDbOrProxy,
  writeOutput,
  type CtxEnv,
  type ParsedCliArgs,
} from '../env.ts';

const PRIORITY_NAMES: Readonly<Record<string, number>> = {
  urgent: 0, p0: 0, high: 1, p1: 1, normal: 2, medium: 2, p2: 2, low: 3, p3: 3,
};

const SET_FLAGS = new Set([
  'help', 'json', 'title', 't', 'body', 'body-file', 'file', 'f', 'description', 'd', 'replace-body',
  'status', 'state', 's', 'priority', 'p', 'assignee', 'owner',
  'parent', 'meta', 'add-blocker', 'blocked-by', 'remove-blocker',
  'participants', 'add-participant', 'remove-participant',
  'defer-until', 'defer', 'signal', 'quiet', 'notify', 'needs-decision', 'needs-reply',
]);
const SAY_FLAGS = new Set([
  'help', 'json', 'body', 'body-file', 'file', 'f', 'text', 'm', 'message', 'to', 'cc', 'handoff',
  'needs-reply', 'reply-to', 'resolve', 'idempotency-key',
]);
const CLOSE_FLAGS = new Set([
  'help', 'json', 'reason', 'cancel', 'result', 'summary', 'idempotency-key',
  'body-file', 'file', 'f', 'm', 'note', 'comment',
]);
const RESOLVE_FLAGS = new Set(['help', 'json', 'reason', 'source']);
const REOPEN_FLAGS = new Set(['help', 'json', 'to', 'status', 'assignee', 'reason']);

// Older kernels silently ignore unknown request fields, which would drop blockers.
export async function requireAtomicIssueDeps(client: KernelClient): Promise<void> {
  const pong = await client.request<{ atomicIssueDeps?: boolean }>({ op: 'ping' });
  if (!pong.atomicIssueDeps) {
    throw new Error('Update the kernel before editing issue dependencies. No changes were made.');
  }
}

async function requireAtomicIssueMutations(client: KernelClient): Promise<void> {
  const pong = await client.request<{ atomicIssueMutations?: boolean }>({ op: 'ping' });
  if (!pong.atomicIssueMutations) {
    throw new Error('Update the kernel before editing issue participants, handing off or closing an issue. No changes were made.');
  }
}

export function normalizeIssueId(raw: string): string {
  const trimmed = raw.trim();
  const m = trimmed.match(/^#?[iI](\d+)$/) ?? trimmed.match(/^#(\d+)$/);
  return m ? `I${m[1]}` : trimmed;
}

const BUILTIN_CALLER_PRINCIPALS = new Set(['root', 'user', 'owner', 'system', 'harness']);

export async function assertRegisteredCallerActor(
  ctxEnv: CtxEnv,
  actorIdToCheck: string = ctxEnv.actorId,
  label = 'caller actor',
): Promise<void> {
  const trimmed = actorIdToCheck.trim();
  if (!trimmed || BUILTIN_CALLER_PRINCIPALS.has(trimmed.toLowerCase())) return;
  const found = await withReadOnlyDbOrProxy(
    ctxEnv,
    (db) => {
      // Allow pre-bootstrap / blank-DB synthetic fixtures where no actors exist yet.
      const hasAnyActor = Boolean(db.prepare('SELECT 1 FROM actors LIMIT 1').get());
      if (!hasAnyActor) return true;
      return Boolean(db.prepare('SELECT 1 FROM actors WHERE id = ? LIMIT 1').get(trimmed));
    },
    async (client) => {
      const row = await client.request<{ id?: string } | null>({
        op: 'actor.get',
        actorId: trimmed,
      });
      return Boolean(row?.id);
    },
  );
  if (!found) {
    const err = new Error(
      `ACTOR_NOT_FOUND: ${label} "${trimmed}" does not exist in actors. Check LEAF_ACTOR_ID.`,
    ) as Error & { code?: string };
    err.code = 'ACTOR_NOT_FOUND';
    throw err;
  }
}

export function isUserActorRef(val: unknown): boolean {
  if (typeof val !== 'string') return false;
  const norm = val.trim().toLowerCase();
  return norm === 'user' || norm === 'owner';
}

export function rejectRetiredApprovalFlags(parsed: ParsedCliArgs, subcmd: string): void {
  if (parsed.flags.has('need-approval') || parsed.flags.has('gate')) {
    throw new Error(
      `--need-approval / --gate flags in "ctx issue ${subcmd}" have been retired. Use "ctx issue say <id> --to user --needs-reply --file -" to ask Owner to decide or reply.`,
    );
  }
}

export function rejectNonSayOwnerSignalFlags(
  parsed: ParsedCliArgs,
  subcmd: 'create' | 'set',
  issueIdHint = '<id>',
): void {
  const used: string[] = [];
  for (const name of ['needs-reply', 'notify', 'quiet', 'needs-decision'] as const) {
    getBoolFlag(parsed, name);
    if (parsed.flags.has(name)) used.push(`--${name}`);
  }
  if (parsed.flags.has('signal') || parsed.danglingFlags?.has('signal')) {
    const rawSig = getStringFlag(parsed, 'signal');
    used.push(rawSig && rawSig.trim() ? `--signal ${rawSig.trim()}` : '--signal');
  }
  if (used.length === 0) return;

  const wantsReply =
    getBoolFlag(parsed, 'needs-reply') ||
    getBoolFlag(parsed, 'needs-decision') ||
    normalizeOwnerSignal(getStringFlag(parsed, 'signal')) === 'needs_decision';
  const sayCmd = wantsReply
    ? `ctx issue say ${issueIdHint} --to user --needs-reply --file -`
    : `ctx issue say ${issueIdHint} --to user [--needs-reply] --file -`;
  const actionHint =
    subcmd === 'create'
      ? `Create the issue first, then notify or ask Owner via "${sayCmd}".`
      : `Notify or ask Owner via "${sayCmd}".`;
  throw new Error(
    `${used.join(' / ')} is not supported on "ctx issue ${subcmd}" (creating or updating an issue never messages Owner directly). ${actionHint}`,
  );
}

export function assertAllowedIssueFlags(
  parsed: ParsedCliArgs,
  allowed: ReadonlySet<string>,
  subcmd: string,
  example: string,
): void {
  assertAllowedFlags(parsed, allowed, `ctx issue ${subcmd}`, `Example: ${example}`, { inline: true });
}

export function parsePriorityFlag(parsed: ParsedCliArgs): number | undefined {
  const raw = requireOptionalStringFlag(parsed, ['priority', 'p'], '--priority');
  if (raw === undefined) return undefined;
  const word = raw.trim().toLowerCase();
  if (Object.hasOwn(PRIORITY_NAMES, word)) return PRIORITY_NAMES[word]!;
  if (/^[0-3]$/.test(word)) return Number(word);
  throw new Error(`Invalid --priority "${raw}". Valid: 0-3, p0-p3, or urgent|high|normal|low.`);
}

export function parseDeferUntilFlag(parsed: ParsedCliArgs): number | null | undefined {
  const raw = requireOptionalStringFlag(parsed, ['defer-until', 'defer'], '--defer-until');
  if (raw === undefined) return undefined;
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === 'none' || trimmed === 'clear' || trimmed === 'null') return null;
  if (trimmed === 'forever' || trimmed === '-1') return -1;
  const dur = parseDurationMs(normalizeRelativeTimeArg(trimmed));
  if (dur !== null && Number.isFinite(dur) && dur > 0) return Date.now() + dur;
  const parsedTs = normalizeDeferUntil(raw);
  if (parsedTs !== null) return parsedTs;
  throw new Error(
    `Invalid --defer-until "${raw}". Use duration (e.g. 2d, +4h, "in 5h"), ISO date/time, epoch ms, "forever", or "none".`,
  );
}

export function parseStatusForWrite(raw: string): CanonicalIssueStatus {
  const lower = raw.trim().toLowerCase();
  if (lower === 'blocked') {
    throw new Error(
      `"blocked" is derived automatically from dependencies. Use "--add-blocker Ixx" instead of setting status to blocked.`,
    );
  }
  const normalized = isCanonicalIssueStatus(lower) ? lower : null;
  if (!normalized) {
    throw new Error(
      `Unknown status "${raw}". Valid: todo | doing | done | cancelled.`,
    );
  }
  return normalized;
}

export async function readIssueText(
  parsed: ParsedCliArgs,
  cwd: string,
  inlineFlags: readonly string[],
  fieldLabel: string,
  opts?: {
    positionalText?: string;
    allowImplicitPipedStdin?: boolean;
    requireNonEmpty?: 'always' | 'when-provided';
    emptyErrorMessage?: string;
  },
): Promise<string | undefined> {
  return (await resolveTextBodyInput({
    parsed, cwd, inlineFlags, fieldLabel,
    positionalText: opts?.positionalText,
    allowImplicitPipedStdin: opts?.allowImplicitPipedStdin,
    requireNonEmpty: opts?.requireNonEmpty ?? 'when-file',
    emptyErrorMessage: opts?.emptyErrorMessage,
  })).text;
}

export async function issueSet(argv: string[], ctxEnv: CtxEnv): Promise<number> {
  const parsed = parseCliArgs(argv, {
    booleanFlags: ['quiet', 'notify', 'needs-decision', 'needs-reply', 'replace-body'],
    shortValueFlags: ['f', 't', 'p', 'd', 's'],
  });
  if (getBoolFlag(parsed, 'help')) {
    process.stdout.write(
      `Usage: ctx issue set <id> [--title TEXT] [--body TEXT | --file <path|->] [--replace-body] [--status todo|doing|done|cancelled] [--priority 0-3|p0-p3] [--assignee ID|none] [--participants ID1,ID2] [--defer-until DUR|DATE|forever|none] [--add-blocker ID] [--remove-blocker ID] [--json]\n  (internal metadata/overview mutation; ask Owner via \`ctx issue say <id> --to user --needs-reply --file -\`)\n  (use ${ctxBodyExample().help}; --body-file/-f aliases supported; --replace-body required to overwrite a non-empty body; use \`ctx issue say\` for comments/notes)\n`,
    );
    return 0;
  }
  const example = 'ctx issue set I1 --status doing [--assignee ID] [--priority 1]';
  rejectRetiredApprovalFlags(parsed, 'set');
  if (parsed.flags.has('m') || parsed.flags.has('message')) {
    const flag = parsed.flags.has('m') ? '-m' : '--message';
    throw new Error(
      `Flag ${flag} is not supported on "ctx issue set" (it does not add a comment and will not overwrite the issue body). Use "ctx issue say <id> -m ..." to post a comment/note, or "ctx issue set <id> --body ...|--file <path|-> --replace-body" to intentionally overwrite an existing body.`,
    );
  }
  assertAllowedIssueFlags(parsed, SET_FLAGS, 'set', example);
  rejectNonSayOwnerSignalFlags(
    parsed,
    'set',
    parsed.positionals[0] ? normalizeIssueId(parsed.positionals[0]) : '<id>',
  );
  const asJson = getBoolFlag(parsed, 'json');
  const rawId = parsed.positionals[0];
  if (!rawId) throw new Error(`Missing issue id for "ctx issue set". Example: ${example}`);
  if (parsed.positionals.length > 1) {
    const extras = parsed.positionals.slice(1);
    const hasBoolStray = extras.some((tok) => {
      const lower = tok.trim().toLowerCase();
      return lower === 'true' || lower === 'false' || lower === '1' || lower === '0';
    });
    const boolFlagPresent =
      parsed.flags.has('replace-body');
    const boolHint =
      hasBoolStray && boolFlagPresent
        ? ' Boolean flags require "=" syntax (e.g. --replace-body=false).'
        : '';
    throw new Error(
      `Unexpected extra positional argument(s) for "ctx issue set": ${extras.map((e) => JSON.stringify(e)).join(', ')}.${boolHint} Example: ${example}`,
    );
  }
  const id = normalizeIssueId(rawId);

  const update: Record<string, unknown> = { id };
  const title = requireOptionalStringFlag(parsed, ['title', 't'], '--title');
  const replaceBody = getBoolFlag(parsed, 'replace-body');
  const body = await readIssueText(parsed, ctxEnv.cwd, ['body', 'description', 'd'], 'issue body');
  if (replaceBody && body === undefined) {
    throw new Error(
      'Flag --replace-body in "ctx issue set" requires body input (--body, --description/-d, or --file/--body-file/-f).',
    );
  }
  const statusRaw = requireOptionalStringFlag(parsed, ['status', 'state', 's'], '--status');
  const priority = parsePriorityFlag(parsed);
  const assigneeId = requireOptionalStringFlag(parsed, ['assignee', 'owner'], '--assignee');
  const parentId = requireOptionalStringFlag(parsed, ['parent'], '--parent');
  const metaRaw = requireOptionalStringFlag(parsed, ['meta'], '--meta');
  const deferUntil = parseDeferUntilFlag(parsed);
  const parsedStatus = statusRaw !== undefined ? parseStatusForWrite(statusRaw) : undefined;
  const normalizedAssigneeId = assigneeId !== undefined ? (assigneeId === 'none' ? null : assigneeId) : undefined;
  if (isUserActorRef(normalizedAssigneeId)) {
    throw new Error(`Owner cannot be assigned issues. Use "ctx issue say ${id} --to user --needs-reply --file -".`);
  }

  if (title !== undefined) update.title = title;
  if (body !== undefined) update.body = body;
  if (parsedStatus !== undefined) update.status = parsedStatus;
  if (priority !== undefined) update.priority = priority;
  if (normalizedAssigneeId !== undefined) update.assigneeId = normalizedAssigneeId;
  if (parentId !== undefined) update.parentId = parentId === 'none' ? null : parentId;
  if (deferUntil !== undefined) update.deferUntil = deferUntil;
  if (metaRaw !== undefined) update.meta = JSON.parse(metaRaw.replace(/^\uFEFF/, ''));

  const participantsRaw = requireOptionalStringFlag(parsed, ['participants'], '--participants');
  const addParticipants = requireCsvFlagValues(parsed, ['add-participant'], '--add-participant') ?? [];
  const removeParticipants = requireCsvFlagValues(parsed, ['remove-participant'], '--remove-participant') ?? [];
  if (participantsRaw !== undefined && (addParticipants.length > 0 || removeParticipants.length > 0)) {
    throw new Error(
      'Cannot combine --participants with --add-participant or --remove-participant in "ctx issue set".',
    );
  }
  if (participantsRaw !== undefined) {
    if (participantsRaw.trim().toLowerCase() === 'none') {
      update.participants = [];
    } else {
      const parsedParticipants = splitCsv(participantsRaw);
      if (parsedParticipants.length === 0) {
        throw new Error(
          `Missing value for --participants (${JSON.stringify(participantsRaw)} contains no non-empty items).`,
        );
      }
      update.participants = parsedParticipants;
    }
  } else if (addParticipants.length > 0 || removeParticipants.length > 0) {
    if (addParticipants.length) update.addParticipants = addParticipants;
    if (removeParticipants.length) update.removeParticipants = removeParticipants;
  }

  const addBlockers = [
    ...new Set((requireCsvFlagValues(parsed, ['add-blocker', 'blocked-by'], '--add-blocker') ?? []).map(normalizeIssueId)),
  ];
  const removeBlockers = [
    ...new Set((requireCsvFlagValues(parsed, ['remove-blocker'], '--remove-blocker') ?? []).map(normalizeIssueId)),
  ];

  if (Object.keys(update).length === 1 && addBlockers.length === 0 && removeBlockers.length === 0) {
    throw new Error(
      `No update fields specified for "ctx issue set". Example: ctx issue set ${id} --status doing [--assignee ID] [--priority 1]`,
    );
  }

  await assertRegisteredCallerActor(ctxEnv);

  if (body !== undefined && !replaceBody) {
    const existingBody = await withReadOnlyDbOrProxy(
      ctxEnv,
      (db) => {
        const row = db.prepare(`SELECT body FROM issues WHERE id = ?`).get(id) as
          | { body: string | null }
          | undefined;
        return row ? (row.body ?? '') : null;
      },
      async (client) => {
        const detail = await client.request<{ body?: string | null } | null>({
          op: 'issue.show',
          issueId: id,
          commentsLimit: 1,
        });
        return detail ? (detail.body ?? '') : null;
      },
    );
    if (existingBody !== null && existingBody.trim().length > 0 && existingBody !== body) {
      throw new Error(
        `Refusing to overwrite existing issue body on ${id} (${existingBody.length} chars -> ${body.length} chars) without --replace-body. Use "ctx issue say ${id} ..." to post a comment/note, or pass --replace-body to intentionally replace the body.`,
      );
    }
  }

  const res = await withKernelClient(ctxEnv, async (client) => {
    if (addBlockers.length || removeBlockers.length) await requireAtomicIssueDeps(client);
    if (addParticipants.length || removeParticipants.length) await requireAtomicIssueMutations(client);
    const updated = Object.keys(update).length > 1;
    const result = await client.request<{
      seq: number | null;
    }>({
      op: 'issue.update',
      issue: update,
      ...(addBlockers.length ? { addBlockers } : {}),
      ...(removeBlockers.length ? { removeBlockers } : {}),
    });
    return {
      id,
      updated,
      addBlockers,
      removeBlockers,
      seq: result.seq,
    };
  });

  writeOutput(res, asJson, `updated ${id}`);
  return 0;
}

export async function issueSay(argv: string[], ctxEnv: CtxEnv): Promise<number> {
  const parsed = parseCliArgs(argv, {
    booleanFlags: ['needs-reply'],
  });
  if (getBoolFlag(parsed, 'help')) {
    process.stdout.write(
      `Usage: ctx issue say <id> [<text> | --file <path|->] [--to ID|user] [--cc ID1,ID2] [--handoff ID|none] [--reply-to REF] [--resolve Q1|seq,...] [--needs-reply] [--idempotency-key KEY] [--json]\n  (default: internal; --to user = FYI without reply; --needs-reply = ask Owner, routes to user + opens Pending request Qn)\n  (use ${ctxBodyExample().requiredHelp}; --body-file/-f aliases supported)\n`,
    );
    return 0;
  }
  const example = 'ctx issue say I1 "Progress update..." [--file <path|->] [--cc worker-2] [--needs-reply] [--reply-to inbox:12] [--resolve Q1]';
  assertAllowedIssueFlags(parsed, SAY_FLAGS, 'say', example);
  const asJson = getBoolFlag(parsed, 'json');
  const rawId = parsed.positionals[0];
  if (!rawId) throw new Error(`Missing issue id for "ctx issue say". Example: ${example}`);
  const id = normalizeIssueId(rawId);

  const explicitNeedsReply = getBoolFlag(parsed, 'needs-reply');
  const replyTo = requireOptionalStringFlag(parsed, ['reply-to'], '--reply-to');
  const resolveTokens = requireCsvFlagValues(parsed, ['resolve'], '--resolve') ?? [];
  const idempotencyKey = requireOptionalStringFlag(parsed, ['idempotency-key'], '--idempotency-key')?.trim();

  const text = (await readIssueText(parsed, ctxEnv.cwd, ['text', 'body', 'message', 'm'], 'comment text', {
    positionalText: parsed.positionals.length > 1 ? parsed.positionals.slice(1).join(' ') : undefined,
    allowImplicitPipedStdin: true,
    requireNonEmpty: 'always',
    emptyErrorMessage: `Missing message text for "ctx issue say". Example: ${example}`,
  }))!;

  const explicitTo = requireOptionalStringFlag(parsed, ['to'], '--to');
  const ccList = requireCsvFlagValues(parsed, ['cc'], '--cc') ?? [];
  // Explicit copies are independent of both implicit routing and whether
  // these participants still need adding to the issue.
  const explicitCc = idempotencyKey && ccList.length ? [...ccList].sort() : undefined;
  const rawHandoffTo = requireOptionalStringFlag(parsed, ['handoff'], '--handoff')?.trim();

  const terminalActorStatuses = new Set(['exited', 'closed', 'killed']);
  type ResolvedTarget = { canonicalId: string; status: string | null; found: boolean };
  const resolveTargetInDb = (db: Parameters<Parameters<typeof withReadOnlyDb>[1]>[0], raw: string, depth = 0): ResolvedTarget => {
    const t = raw.trim();
    if (!t) return { canonicalId: '', status: null, found: false };
    if (t === 'user') return { canonicalId: 'user', status: 'idle', found: true };
    if (t.toLowerCase() === 'parent' && depth < 4) {
      let caller = db.prepare(`SELECT kind, parent_id FROM actors WHERE id = ? LIMIT 1`).get(ctxEnv.actorId) as { kind: string; parent_id: string | null } | undefined;
      if (!caller && ctxEnv.actorId === 'root') {
        caller = db.prepare(`SELECT kind, parent_id FROM actors WHERE kind = 'root' ORDER BY updated_at DESC LIMIT 1`).get() as { kind: string; parent_id: string | null } | undefined;
      }
      if (caller?.kind === 'root' && !caller.parent_id) throw new Error(`Cannot resolve parent: actor "${ctxEnv.actorId}" has no parent`);
      return resolveTargetInDb(db, caller?.parent_id?.trim() || 'root', depth + 1);
    }
    const byId = db.prepare(`SELECT id, status FROM actors WHERE id = ? LIMIT 1`).get(t) as { id: string; status: string } | undefined;
    if (byId) return { canonicalId: byId.id, status: byId.status, found: true };
    if (t === 'root') {
      const rootRow = db.prepare(`SELECT id, status FROM actors WHERE kind = 'root' ORDER BY updated_at DESC, rowid DESC LIMIT 1`).get() as { id: string; status: string } | undefined;
      return rootRow ? { canonicalId: rootRow.id, status: rootRow.status, found: true } : { canonicalId: 'root', status: null, found: false };
    }
    return { canonicalId: t, status: null, found: false };
  };

  const trimmedTo = explicitTo?.trim() || undefined;
  if (isUserActorRef(rawHandoffTo)) throw new Error('Owner cannot be assigned issues. Use --needs-reply.');
  const handoffClear = rawHandoffTo === 'none';
  const rawHandoff = rawHandoffTo && !handoffClear ? rawHandoffTo : undefined;
  const throwCode = (code: string, msg: string): never => {
    const err = new Error(msg) as Error & { code?: string };
    err.code = code;
    throw err;
  };

  type SayIssueRow = {
    owner_exposed_at: number | null;
    assignee_id: string | null;
    created_by: string | null;
    participants: string;
  };
  type ExistingSayDelivery = {
    seq: number;
    targetActorId: string;
    text: string | undefined;
    hasHandoff: boolean;
    handoffTo: string | null;
    addedParticipants: boolean;
    needsReply: boolean;
  };
  const parseExistingSayDelivery = (r: { seq: number; target_actor_id: string; payload: string }): ExistingSayDelivery => {
    let p: Record<string, unknown> = {};
    try {
      const parsedPayload = JSON.parse(r.payload) as unknown;
      if (parsedPayload && typeof parsedPayload === 'object' && !Array.isArray(parsedPayload)) {
        p = parsedPayload as Record<string, unknown>;
      }
    } catch {
      // fallback to empty object
    }
    const storedText =
      typeof p.text === 'string'
        ? p.text
        : typeof p.body === 'string'
          ? p.body
          : undefined;
    const hasHandoff = Object.prototype.hasOwnProperty.call(p, 'handoffTo') && p.handoffTo !== undefined;
    const handoffTo = hasHandoff
      ? typeof p.handoffTo === 'string'
        ? p.handoffTo.trim() || null
        : null
      : null;
    return {
      seq: Number(r.seq),
      targetActorId: r.target_actor_id,
      text: storedText,
      hasHandoff,
      handoffTo,
      addedParticipants: p.addedParticipants === true,
      needsReply: p.needsReply === true || p.needs_reply === true,
    };
  };
  const resolveRecipients = (
    row: SayIssueRow,
    resolve: (raw: string) => ResolvedTarget,
    existingDeliveries: ExistingSayDelivery[],
  ) => {
    const callerId = resolve(ctxEnv.actorId).canonicalId || ctxEnv.actorId;
    const rootId = resolve('root').canonicalId || 'root';
    const rTo = trimmedTo ? resolve(trimmedTo) : undefined;
    const rHandoff = rawHandoff ? resolve(rawHandoff) : undefined;
    if (rHandoff && !rHandoff.found && rHandoff.canonicalId !== 'root') {
      throwCode('ACTOR_NOT_FOUND', `ACTOR_NOT_FOUND: Handoff target actor not found: ${rawHandoff}`);
    }
    const desiredHasHandoff = rawHandoffTo !== undefined;
    const desiredHandoffTo: string | null = handoffClear ? null : (rHandoff?.canonicalId ?? null);
    const desiredNeedsReply = explicitNeedsReply;
    const existingTargetSet = new Set(existingDeliveries.map((d) => d.targetActorId));
    if (existingDeliveries.length > 0) {
      const first = existingDeliveries[0]!;
      if (first.hasHandoff !== desiredHasHandoff || (desiredHasHandoff && first.handoffTo !== desiredHandoffTo)) {
        throwCode(
          'CONFLICT',
          `CONFLICT: Idempotency key "${idempotencyKey}" already used on ${id} with ${first.hasHandoff ? `--handoff ${first.handoffTo ?? 'none'}` : 'no --handoff'}`,
        );
      }
      if (rTo && !existingTargetSet.has(rTo.canonicalId)) {
        throwCode(
          'CONFLICT',
          `CONFLICT: Idempotency key "${idempotencyKey}" already used on ${id} with different --to target`,
        );
      }
      if (first.text !== undefined && first.text !== text) {
        throwCode(
          'CONFLICT',
          `CONFLICT: Idempotency key "${idempotencyKey}" already used on ${id} with different message text`,
        );
      }
      const existingHadNeedsReply = existingDeliveries.some((d) => d.needsReply);
      if (existingHadNeedsReply !== desiredNeedsReply) {
        throwCode(
          'CONFLICT',
          `CONFLICT: Idempotency key "${idempotencyKey}" already used on ${id} with ${existingHadNeedsReply ? '--needs-reply' : 'no --needs-reply'}`,
        );
      }
    }
    if (rTo?.status && terminalActorStatuses.has(rTo.status) && !existingTargetSet.has(rTo.canonicalId)) {
      throwCode('FAILED_PRECONDITION', `FAILED_PRECONDITION: Cannot target terminal actor ${trimmedTo} (id=${rTo.canonicalId}, status=${rTo.status})`);
    }
    if (rHandoff?.status && terminalActorStatuses.has(rHandoff.status) && existingDeliveries.length === 0) {
      throwCode('FAILED_PRECONDITION', `FAILED_PRECONDITION: Cannot target terminal actor ${rawHandoff} (id=${rHandoff.canonicalId}, status=${rHandoff.status})`);
    }
    const exp = new Set<string>();
    const imp = new Set<string>();
    const existingParticipants = parseParticipants(row.participants);
    const mergedParticipants = Array.from(new Set([...existingParticipants, ...ccList]));
    if (rTo) {
      exp.add(rTo.canonicalId);
    } else {
      if (rHandoff && rHandoff.canonicalId !== callerId) exp.add(rHandoff.canonicalId);
      if (existingDeliveries.length > 0) {
        for (const d of existingDeliveries) {
          if (!exp.has(d.targetActorId)) imp.add(d.targetActorId);
        }
      } else {
        const implicitCandidates = [
          row.assignee_id,
          row.created_by,
          ...mergedParticipants,
        ];
        for (const c of implicitCandidates) {
          if (typeof c !== 'string' || !c.trim()) continue;
          const resolved = resolve(c);
          if (resolved.canonicalId && resolved.canonicalId !== callerId && !exp.has(resolved.canonicalId) && !(resolved.status && terminalActorStatuses.has(resolved.status))) {
            imp.add(resolved.canonicalId);
          }
        }
      }
    }
    if (explicitNeedsReply && callerId !== 'user') {
      imp.delete('user');
      exp.add('user');
    }
    if (!rTo && exp.size === 0 && imp.size === 0) {
      const assigneeRes = row.assignee_id?.trim()
        ? resolve(row.assignee_id)
        : undefined;
      imp.add(assigneeRes?.canonicalId && !(assigneeRes.status && terminalActorStatuses.has(assigneeRes.status)) ? assigneeRes.canonicalId : rootId);
    }
    if (existingDeliveries.length > 0 && rTo) {
      for (const priorTarget of existingTargetSet) {
        if (!exp.has(priorTarget) && !imp.has(priorTarget)) {
          throwCode(
            'CONFLICT',
            `CONFLICT: Idempotency key "${idempotencyKey}" already used on ${id} with different target set`,
          );
        }
      }
    }
    if (rTo?.canonicalId === 'user' && row.owner_exposed_at == null && row.created_by !== 'user' &&
        !desiredNeedsReply && !text.includes('deliverables/')) {
      process.stderr.write('提示：该工单此前未对用户公开；纯内部结单请直接用 ctx issue close，无需发 --to user。\n');
    }
    const rawParticipantsChanged = mergedParticipants.length !== existingParticipants.length;
    return {
      participantsChanged:
        existingDeliveries.length > 0
          ? existingDeliveries[0]!.addedParticipants && rawParticipantsChanged
          : rawParticipantsChanged,
      callerCanonicalId: callerId,
      rootCanonicalId: rootId,
      resolvedTo: rTo,
      resolvedHandoff: rHandoff,
      explicitTargets: exp,
      implicitTargets: imp,
      storedText: existingDeliveries[0]?.text,
    };
  };

  const {
    participantsChanged, callerCanonicalId, rootCanonicalId,
    resolvedTo, resolvedHandoff, explicitTargets, implicitTargets, storedText,
  } = await withReadOnlyDbOrProxy(
    ctxEnv,
    (db) => {
      const row = db.prepare(`SELECT id, assignee_id, created_by, participants, owner_exposed_at FROM issues WHERE id = ?`).get(id) as SayIssueRow | undefined;
      if (!row) throw new Error(`Issue not found: ${id}`);
      const resolve = (raw: string) => resolveTargetInDb(db, raw);
      const callerId = resolve(ctxEnv.actorId).canonicalId || ctxEnv.actorId;
      const rootId = resolve('root').canonicalId || 'root';
      let existingDeliveries: ExistingSayDelivery[] = [];
      if (idempotencyKey) {
        const allKeyRows = db
          .prepare(
            `SELECT seq, target_actor_id, kind, ref_id, payload
             FROM inbox
             WHERE dedup_key = ?
               AND (sender_id = ? OR (? = 1 AND sender_id = 'root'))
             ORDER BY seq ASC`,
          )
          .all(`cmid:${idempotencyKey}`, callerId, callerId === rootId ? 1 : 0) as Array<{
          seq: number;
          target_actor_id: string;
          kind: string;
          ref_id: string | null;
          payload: string;
        }>;
        for (const r of allKeyRows) {
          if (r.kind !== 'issue_say') {
            throwCode(
              'CONFLICT',
              `CONFLICT: Idempotency key "${idempotencyKey}" already used for inbox kind "${r.kind}", cannot reuse on "ctx issue say"`,
            );
          }
          if (r.ref_id !== id) {
            throwCode(
              'CONFLICT',
              `CONFLICT: Idempotency key "${idempotencyKey}" already used on issue ${r.ref_id ?? 'none'}, cannot reuse on ${id}`,
            );
          }
        }
        existingDeliveries = allKeyRows.map(parseExistingSayDelivery);
      }

      return resolveRecipients(row, resolve, existingDeliveries);
    },
    async (client) => {
      const [detail, listed] = await Promise.all([
        client.request<Omit<SayIssueRow, 'participants'> & { participants: string[] } | null>({
          op: 'issue.show', issueId: id, commentsLimit: 1,
        }),
        client.request<{
          actors: Array<{ id: string; kind: string; name: string; parentId: string | null; status: string }>;
        }>({ op: 'actor.list' }),
      ]);
      if (!detail) throw new Error(`Issue not found: ${id}`);
      const actors = listed.actors ?? [];
      const resolveInActors = (raw: string, depth = 0): ResolvedTarget => {
        const t = raw.trim();
        if (!t) return { canonicalId: '', status: null, found: false };
        if (t === 'user') return { canonicalId: 'user', status: 'idle', found: true };
        if (t.toLowerCase() === 'parent' && depth < 4) {
          let caller = actors.find((a) => a.id === ctxEnv.actorId);
          if (!caller && ctxEnv.actorId === 'root') caller = actors.find((a) => a.kind === 'root');
          if (caller?.kind === 'root' && !caller.parentId) {
            throw new Error(`Cannot resolve parent: actor "${ctxEnv.actorId}" has no parent`);
          }
          return resolveInActors(caller?.parentId?.trim() || 'root', depth + 1);
        }
        const byId = actors.find((a) => a.id === t);
        if (byId) return { canonicalId: byId.id, status: byId.status, found: true };
        if (t === 'root') {
          const rootRow = actors.find((a) => a.kind === 'root');
          return rootRow ? { canonicalId: rootRow.id, status: rootRow.status, found: true } : { canonicalId: 'root', status: null, found: false };
        }
        return { canonicalId: t, status: null, found: false };
      };
      const callerId = resolveInActors(ctxEnv.actorId).canonicalId || ctxEnv.actorId;
      let existingDeliveries: ExistingSayDelivery[] = [];
      if (idempotencyKey) {
        const listedInbox = await client.request<
          Array<{
            seq: number;
            target_actor_id: string;
            kind: string;
            ref_id: string | null;
            payload: string;
            dedup_key: string | null;
          }>
        >({
          op: 'inbox.list',
          mode: 'history',
          fromActor: callerId,
          showAll: true,
          limit: 2000,
        });
        const matchingKeyRows = (listedInbox ?? [])
          .filter((r) => r.dedup_key === `cmid:${idempotencyKey}`)
          .sort((a, b) => Number(a.seq) - Number(b.seq));
        for (const r of matchingKeyRows) {
          if (r.kind !== 'issue_say') {
            throwCode(
              'CONFLICT',
              `CONFLICT: Idempotency key "${idempotencyKey}" already used for inbox kind "${r.kind}", cannot reuse on "ctx issue say"`,
            );
          }
          if (r.ref_id !== id) {
            throwCode(
              'CONFLICT',
              `CONFLICT: Idempotency key "${idempotencyKey}" already used on issue ${r.ref_id ?? 'none'}, cannot reuse on ${id}`,
            );
          }
        }
        existingDeliveries = matchingKeyRows.map(parseExistingSayDelivery);
      }
      const row = {
        assignee_id: detail.assignee_id,
        created_by: detail.created_by,
        owner_exposed_at: detail.owner_exposed_at,
        participants: JSON.stringify(Array.isArray(detail.participants) ? detail.participants : []),
      };
      return resolveRecipients(row, resolveInActors, existingDeliveries);
    },
  );

  const targetsUser =
    resolvedTo?.canonicalId === 'user' ||
    explicitTargets.has('user') ||
    implicitTargets.has('user');
  const resolvedSignal: OwnerSignal = explicitNeedsReply
    ? 'needs_decision'
    : targetsUser
      ? 'notify'
      : 'quiet';
  const effectiveNeedsReply = explicitNeedsReply;

  const inlineResolveReason: 'answered' | 'obsolete' =
    callerCanonicalId === 'user' ? 'answered' : 'obsolete';
  const inlineResolveRequests = resolveTokens.map((tok) => {
    const trimmed = tok.trim();
    if (/^[1-9]\d*$/.test(trimmed)) {
      return { requestSeq: Number(trimmed), issueId: id, reason: inlineResolveReason };
    }
    return { issueId: id, requestRef: trimmed, reason: inlineResolveReason };
  });

  const primaryUserTarget =
    callerCanonicalId !== 'user' && (explicitTargets.has('user') || implicitTargets.has('user'));
  const selfLeaseFields = callerCanonicalId === ctxEnv.actorId ? resolveExecutionLeaseFields(ctxEnv) : {};
  const res = await withKernelClient(ctxEnv, async (client) => {
    type Delivery = { targetActorId: string; inboxSeq: number; syncSeq: number; deduplicated?: boolean };
    const delivered: Delivery[] = [];
    const atomic = rawHandoffTo !== undefined || participantsChanged;
    const recipients = new Set([...explicitTargets, ...implicitTargets]);
    const effectiveRecipients = recipients.size > 0 ? [...recipients] : [rootCanonicalId];
    if (atomic) await requireAtomicIssueMutations(client);
    const postSay = async (targetActorId: string) => {
      const primary = primaryUserTarget ? 'user' : delivered[0]?.targetActorId;
      const isCc = primary !== undefined && targetActorId !== primary;
      const attachResolve = inlineResolveRequests.length > 0 && !isCc;
      const siblingTargets = effectiveRecipients.filter((t) => t !== targetActorId);
      const posted = await client.request<Delivery & { delivered?: Delivery[] }>({
        op: 'inbox.post',
        message: {
          targetActorId,
          senderId: callerCanonicalId,
          kind: 'issue_say',
          refId: id,
          readUrgency: 'now',
          ...(atomic ? {
            preflightTargetActorIds: siblingTargets,
            issueMutation: {
              ...(participantsChanged ? { addParticipants: ccList } : {}),
              ...(rawHandoffTo !== undefined &&
                (effectiveNeedsReply || (targetsUser && callerCanonicalId === rootCanonicalId))
                ? { ownerSignal: resolvedSignal }
                : {}),
            },
          } : idempotencyKey !== undefined && siblingTargets.length > 0 ? {
            preflightTargetActorIds: siblingTargets,
          } : {}),
          ...(idempotencyKey !== undefined ? { clientMutationId: idempotencyKey } : {}),
          ...selfLeaseFields,
          ...(isCc || (!explicitNeedsReply && callerCanonicalId !== rootCanonicalId)
            ? {}
            : { ownerSignal: resolvedSignal }),
          ...(replyTo !== undefined ? { replyTo } : {}),
          ...(effectiveNeedsReply && targetActorId === 'user' ? { needsReply: true } : {}),
          ...(attachResolve ? { resolveRequests: inlineResolveRequests } : {}),
          payload: {
            issueId: id,
            text,
            from: callerCanonicalId,
            ...(replyTo !== undefined ? { replyTo } : {}),
            ...(rawHandoffTo !== undefined ? { handoffTo: handoffClear ? null : resolvedHandoff!.canonicalId } : {}),
            ...(explicitCc ? { explicitCc } : {}),
            ...(participantsChanged ? { addedParticipants: true } : {}),
            ...(isCc ? { cc: true, routedTo: primary } : {}),
          },
        },
      });
      delivered.push(...(posted.delivered ?? [posted]));
    };
    if (atomic) {
      await postSay(primaryUserTarget ? 'user' : recipients.values().next().value ?? rootCanonicalId);
    } else {
      for (const target of explicitTargets) await postSay(target);
      for (const target of implicitTargets) {
        try {
          await postSay(target);
        } catch (err) {
          if ((err as Error & { code?: string })?.code !== 'FAILED_PRECONDITION') throw err;
        }
      }
      if (!delivered.length) await postSay(rootCanonicalId);
    }
    const deliveredNeedsReply = effectiveNeedsReply && delivered.some((d) => d.targetActorId === 'user');
    const allDeduplicated = delivered.length > 0 && delivered.every((d) => d.deduplicated === true);
    return {
      id,
      text: allDeduplicated && storedText !== undefined ? storedText : text,
      targets: delivered.map((d) => d.targetActorId),
      delivered,
      ownerSignal: resolvedSignal,
      ...(allDeduplicated ? { deduplicated: true } : {}),
      ...(deliveredNeedsReply ? { needsReply: true } : {}),
    };
  });

  writeOutput(res, asJson, `said on ${id} -> ${res.targets.join(', ')}`);
  return 0;
}

export async function issueResolve(argv: string[], ctxEnv: CtxEnv): Promise<number> {
  const parsed = parseCliArgs(argv);
  if (getBoolFlag(parsed, 'help')) {
    process.stdout.write(
      'Usage: ctx issue resolve <id> <Q1|seq,...> [--reason obsolete|answered] [--source SEQ] [--json]\n',
    );
    return 0;
  }
  const example = 'ctx issue resolve I1 Q1 [--reason obsolete] [--json]';
  assertAllowedIssueFlags(parsed, RESOLVE_FLAGS, 'resolve', example);
  const asJson = getBoolFlag(parsed, 'json');
  const rawId = parsed.positionals[0];
  if (!rawId) throw new Error(`Missing issue id for "ctx issue resolve". Example: ${example}`);
  const id = normalizeIssueId(rawId);
  const targetTokens = parsed.positionals.slice(1).flatMap((p) => splitCsv(p));
  if (targetTokens.length === 0) {
    throw new Error(`Missing request target(s) (e.g. Q1 or inbox seq) for "ctx issue resolve". Example: ${example}`);
  }
  const callerNorm = ctxEnv.actorId.trim().toLowerCase();
  if (callerNorm === 'user' || callerNorm === 'owner') {
    const err = new Error(
      'PERMISSION_DENIED: "ctx issue resolve" does not support actor "user"/"owner" (an environment label cannot confer Owner authority). Resolve Owner requests via the trusted Owner channel (Console or Gateway HTTP POST /api/issues/:id/say), or run as an AI actor with --reason obsolete to obsolete your own request.',
    ) as Error & { code?: string };
    err.code = 'PERMISSION_DENIED';
    throw err;
  }
  const reasonRaw = (requireOptionalStringFlag(parsed, ['reason'], '--reason') ?? 'obsolete')
    .trim()
    .toLowerCase();
  if (reasonRaw !== 'obsolete' && reasonRaw !== 'answered') {
    throw new Error(`Invalid --reason "${reasonRaw}" for "ctx issue resolve". Expected obsolete or answered.`);
  }
  if (reasonRaw === 'answered') {
    const err = new Error(
      'PERMISSION_DENIED: AI actors can only resolve their own owner requests via CLI with --reason obsolete. Owner answers must go through the trusted Owner channel (Console or Gateway HTTP).',
    ) as Error & { code?: string };
    err.code = 'PERMISSION_DENIED';
    throw err;
  }
  const sourceRaw = requireOptionalStringFlag(parsed, ['source'], '--source');
  let sourceSeq: number | undefined;
  if (sourceRaw !== undefined) {
    const n = Number(sourceRaw.trim());
    if (!Number.isSafeInteger(n) || n <= 0) {
      throw new Error(`Invalid --source "${sourceRaw}": expected positive integer inbox seq.`);
    }
    sourceSeq = n;
  }
  const requestSeqs: number[] = [];
  const requestRefs: string[] = [];
  for (const tok of targetTokens) {
    if (/^[1-9]\d*$/.test(tok)) {
      requestSeqs.push(Number(tok));
    } else {
      requestRefs.push(tok);
    }
  }
  const res = await withKernelClient(ctxEnv, (client) =>
    client.request<{
      resolved: Array<{ inboxSeq: number; requestRef: string; resolvedReason: string }>;
      alreadyResolvedSeqs: number[];
      syncSeq: number;
    }>({
      op: 'issue.request.resolve',
      resolve: {
        issueId: id,
        ...(requestSeqs.length > 0 ? { requestSeqs } : {}),
        ...(requestRefs.length > 0 ? { requestRefs } : {}),
        reason: reasonRaw,
        resolvedBy: ctxEnv.actorId,
        ...(sourceSeq !== undefined ? { sourceSeq } : {}),
      },
    }),
  );
  writeOutput(
    res,
    asJson,
    `resolved ${res.resolved.map((r) => r.requestRef).join(', ')} on ${id} (${reasonRaw})`,
  );
  return 0;
}

type SingleIssueCloseOutput = {
  id: string;
  seq: number;
  closeEventId?: number;
  closeInboxSeq?: number | null;
  deduplicated?: boolean;
  status: CanonicalIssueStatus;
  closeReason: string;
};

async function closeSingleIssue(
  id: string,
  opts: {
    targetStatus: CanonicalIssueStatus;
    reason: string;
    resultText?: string;
    idempotencyKey?: string;
  },
  ctxEnv: CtxEnv,
): Promise<SingleIssueCloseOutput> {
  const { targetStatus, reason, resultText, idempotencyKey } = opts;
  const res = await withKernelClient(ctxEnv, async (client) => {
    await requireAtomicIssueMutations(client);
    return client.request<{
      id: string;
      seq: number;
      closeEventId?: number;
      closeInboxSeq?: number | null;
      deduplicated?: boolean;
    }>({
      op: 'issue.update',
      issue: {
        id,
        status: targetStatus,
        deferUntil: null,
        metaPatch: { closeReason: reason },
        ...(resultText !== undefined ? { closeSummary: resultText } : {}),
        ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
        closedBy: ctxEnv.actorId,
      },
    });
  });

  return { ...res, status: targetStatus, closeReason: reason };
}

export async function issueClose(argv: string[], ctxEnv: CtxEnv): Promise<number> {
  const parsed = parseCliArgs(argv, { booleanFlags: ['cancel'] });
  if (getBoolFlag(parsed, 'help')) {
    process.stdout.write(
      `Usage: ctx issue close <id> [id...] [--summary TEXT | --result TEXT | --file <path|->] [--cancel | --reason completed|not_planned] [--idempotency-key KEY] [--json]\n  (use ${ctxBodyExample().help}; --body-file/-f aliases supported)\n`,
    );
    return 0;
  }
  const example = 'ctx issue close I1 [I2 ...] [--summary TEXT | --result TEXT | --file <path|->] [--cancel | --reason completed|not_planned]';
  assertAllowedIssueFlags(parsed, CLOSE_FLAGS, 'close', example);
  const asJson = getBoolFlag(parsed, 'json');
  if (parsed.positionals.length === 0) {
    throw new Error(`Missing issue id for "ctx issue close". Example: ${example}`);
  }

  const isCancelFlag = getBoolFlag(parsed, 'cancel');
  const explicitReason = requireOptionalStringFlag(parsed, ['reason'], '--reason');
  const idempotencyKey = requireOptionalStringFlag(parsed, ['idempotency-key'], '--idempotency-key')?.trim();
  if (parsed.positionals.length > 1 && idempotencyKey !== undefined) {
    throw new Error(
      'Cannot use --idempotency-key when closing multiple issues in "ctx issue close" (each issue requires a distinct idempotency key).',
    );
  }
  const doneReasons = new Set(['completed', 'done']);
  const cancelReasons = new Set(['not_planned', 'not-planned', 'cancelled', 'canceled']);
  const canonicalizeCancelReason = (norm: string): string =>
    norm === 'not-planned' ? 'not_planned' : norm === 'canceled' ? 'cancelled' : norm;
  let reason: string;
  let targetStatus: CanonicalIssueStatus;
  if (explicitReason !== undefined) {
    const trimmedReason = explicitReason.trim();
    const normReason = trimmedReason.toLowerCase();
    if (isCancelFlag) {
      if (doneReasons.has(normReason)) {
        throw new Error(
          `Cannot combine --cancel with --reason ${JSON.stringify(explicitReason)} in "ctx issue close" (use --reason not_planned or omit --cancel).`,
        );
      }
      reason = cancelReasons.has(normReason) ? canonicalizeCancelReason(normReason) : trimmedReason;
      targetStatus = 'cancelled';
    } else if (cancelReasons.has(normReason)) {
      reason = canonicalizeCancelReason(normReason);
      targetStatus = 'cancelled';
    } else if (doneReasons.has(normReason)) {
      reason = normReason;
      targetStatus = 'done';
    } else {
      throw new Error(
        `Invalid --reason ${JSON.stringify(explicitReason)} for "ctx issue close" (expected completed|done|not_planned|cancelled, or pass --cancel for a custom cancellation reason).`,
      );
    }
  } else {
    reason = isCancelFlag ? 'not_planned' : 'completed';
    targetStatus = isCancelFlag ? 'cancelled' : 'done';
  }
  const resultText = await readIssueText(
    parsed,
    ctxEnv.cwd,
    ['summary', 'result', 'm', 'note', 'comment'],
    'close result',
    { requireNonEmpty: 'when-provided' },
  );

  await assertRegisteredCallerActor(ctxEnv);

  if (parsed.positionals.length === 1) {
    const id = normalizeIssueId(parsed.positionals[0]!);
    const out = await closeSingleIssue(id, { targetStatus, reason, resultText, idempotencyKey }, ctxEnv);
    writeOutput(out, asJson, `closed ${id} (${targetStatus})`);
    return 0;
  }

  type MultiCloseResult =
    | ({ ok: true } & SingleIssueCloseOutput)
    | { ok: false; id: string; error: string; code?: string };

  const results: MultiCloseResult[] = [];
  for (const rawId of parsed.positionals) {
    try {
      const id = normalizeIssueId(rawId);
      const out = await closeSingleIssue(id, { targetStatus, reason, resultText }, ctxEnv);
      results.push({ ok: true, ...out });
    } catch (err) {
      const errCode = (err as Error & { code?: string })?.code;
      results.push({
        ok: false,
        id: rawId,
        error: err instanceof Error ? err.message : String(err),
        ...(typeof errCode === 'string' && errCode ? { code: errCode } : {}),
      });
    }
  }

  const succeeded = results.filter((r): r is { ok: true } & SingleIssueCloseOutput => r.ok);
  const failed = results.filter((r): r is { ok: false; id: string; error: string; code?: string } => !r.ok);
  const summary = {
    ok: failed.length === 0,
    succeeded: succeeded.map((r) => r.id),
    failed: failed.map((r) => r.id),
    results,
  };
  const textLines = [
    ...results.map((r) => (r.ok ? `closed ${r.id} (${r.status})` : `failed ${r.id}: ${r.error}`)),
    `summary: ${succeeded.length}/${results.length} closed${failed.length > 0 ? `, ${failed.length} failed` : ''}`,
  ];
  writeOutput(summary, asJson, textLines.join('\n'));
  return failed.length > 0 ? 1 : 0;
}

export async function issueReopen(argv: string[], ctxEnv: CtxEnv): Promise<number> {
  const parsed = parseCliArgs(argv);
  if (getBoolFlag(parsed, 'help')) {
    process.stdout.write('Usage: ctx issue reopen <id> [--to todo|doing] [--assignee ID] [--reason TEXT] [--json]\n');
    return 0;
  }
  assertAllowedIssueFlags(parsed, REOPEN_FLAGS, 'reopen', 'ctx issue reopen I1 [--to todo|doing] [--json]');
  const asJson = getBoolFlag(parsed, 'json');
  const rawId = parsed.positionals[0];
  if (!rawId) {
    throw new Error('Missing issue id for "ctx issue reopen". Example: ctx issue reopen I1 [--json]');
  }
  if (parsed.positionals.length > 1) {
    throw new Error(
      `Unexpected extra argument ${JSON.stringify(parsed.positionals[1])} for "ctx issue reopen". Example: ctx issue reopen I1 [--json]`,
    );
  }
  const id = normalizeIssueId(rawId);
  const toRaw = requireOptionalStringFlag(parsed, ['to', 'status'], '--to') ?? 'todo';
  const nextStatus = parseStatusForWrite(toRaw);
  if (nextStatus === 'done' || nextStatus === 'cancelled') {
    throw new Error(`Invalid reopen target "${toRaw}". Use todo or doing.`);
  }
  const rawAssigneeId = requireOptionalStringFlag(parsed, ['assignee'], '--assignee');
  const normalizedAssigneeId =
    rawAssigneeId === undefined
      ? undefined
      : rawAssigneeId.trim().toLowerCase() === 'none'
        ? null
        : rawAssigneeId.trim();
  const reason = requireOptionalStringFlag(parsed, ['reason'], '--reason');

  await assertRegisteredCallerActor(ctxEnv);

  const res = await withKernelClient(ctxEnv, async (client) => {
    const updated = await client.request<{ id: string; seq: number }>({
      op: 'issue.update',
      issue: {
        id,
        status: nextStatus,
        ...(normalizedAssigneeId !== undefined ? { assigneeId: normalizedAssigneeId } : {}),
      },
    });
    if (reason && reason.trim()) {
      await client.request({
        op: 'inbox.post',
        message: {
          targetActorId: normalizedAssigneeId ?? 'root',
          senderId: ctxEnv.actorId,
          kind: 'issue_say',
          refId: id,
          readUrgency: 'now',
          payload: { issueId: id, text: `Reopened: ${reason.trim()}`, from: ctxEnv.actorId },
        },
      });
    }
    return updated;
  });

  writeOutput({ ...res, status: nextStatus }, asJson, `reopened ${id} (${nextStatus})`);
  return 0;
}

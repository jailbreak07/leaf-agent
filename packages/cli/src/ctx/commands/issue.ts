import path from 'node:path';
import { extractIssueBoundWorkDir } from '../../cli-output.ts';
import { localAttachmentLines } from './inbox-format.ts';
import { ctxBodyExample } from '../../../../platform/src/index.ts';
import {
  queryIssueDetail,
  queryIssueList,
  type IssueListRow,
} from '../../../../store/src/index.ts';
import {
  extractGlobalCtxFlags,
  getBoolFlag,
  getIntFlag,
  hasBoundLeafActorSession,
  parseCliArgs,
  parsePositiveLimitFlag,
  requireCsvFlagValues,
  requireOptionalStringFlag,
  withKernelClient,
  withReadOnlyDbOrProxy,
  writeOutput,
  type CtxEnv,
} from '../env.ts';
import {
  assertAllowedIssueFlags,
  assertRegisteredCallerActor,
  isUserActorRef,
  issueClose,
  issueReopen,
  issueResolve,
  issueSay,
  issueSet,
  normalizeIssueId,
  parseDeferUntilFlag,
  parsePriorityFlag,
  parseStatusForWrite,
  readIssueText,
  rejectNonSayOwnerSignalFlags,
  rejectRetiredApprovalFlags,
  requireAtomicIssueDeps,
} from './issue-mutations.ts';

const CREATE_FLAGS = new Set([
  'help', 'json', 'title', 't', 'body', 'body-file', 'file', 'f', 'm', 'description', 'd',
  'status', 'state', 's', 'priority', 'p', 'assignee', 'owner', 'lead', 'assign', 'parent',
  'blocked-by', 'participants', 'cc', 'defer-until', 'defer', 'id', 'num',
  'work-dir', 'cwd',
  'signal', 'quiet', 'notify', 'needs-decision', 'needs-reply',
]);
const LIST_FLAGS = new Set([
  'backlog', 'page',
  'help', 'json', 'status', 'state', 's', 'all', 'full', 'parked', 'deferred',
  'assignee', 'owner', 'participant', 'member', 'parent', 'grep', 'query', 'q', 'limit', 'l',
]);
const SHOW_FLAGS = new Set(['help', 'json', 'full', 'comments', 'all-children']);
const CLOSED_ISSUE_STATUSES = new Set(['done', 'cancelled']);
const DEFAULT_ISSUE_CLOSED_RELATION_LIMIT = 10;

function formatIssueRelationLine(
  label: string,
  items: ReadonlyArray<Record<string, unknown>>,
  opts: { showAll: boolean; expandFlagHint: string },
): string {
  const active: Array<Record<string, unknown>> = [];
  const closed: Array<Record<string, unknown>> = [];
  for (const item of items) {
    if (CLOSED_ISSUE_STATUSES.has(String(item.status ?? '').trim().toLowerCase())) {
      closed.push(item);
    } else {
      active.push(item);
    }
  }
  if (opts.showAll || closed.length <= DEFAULT_ISSUE_CLOSED_RELATION_LIMIT) {
    return `${label}: ${items.map((x) => `${x.id}(${x.status})`).join(', ')}`;
  }
  // queryIssueDetail returns children ordered by num ASC, so the tail holds the most recent closed issues.
  const recentClosed = closed.slice(-DEFAULT_ISSUE_CLOSED_RELATION_LIMIT);
  const omitted = closed.length - recentClosed.length;
  const shown = [...active, ...recentClosed];
  return `${label}: ${shown.map((x) => `${x.id}(${x.status})`).join(', ')} (+${omitted.toLocaleString('en-US')} done/cancelled, use ${opts.expandFlagHint} to expand)`;
}

const ISSUE_HELP = `Usage: ctx issue <subcommand> [options]  (run \`ctx issue <subcommand> --help\` for full flags)
  create  --title TEXT [--body TEXT | --file <path|->] [--status S] [--assignee ID] [--priority 0-3]
  list    [--status active|closed|all|todo|doing|done|cancelled] [--assignee ID] [--grep Q]
  show    <id> [--comments N] [--full]           (aliases: get, ctx issue I12)
  set     <id> [--title TEXT] [--body TEXT | --file <path|->] [--replace-body] [--status S] [--assignee ID] [--priority 0-3] [--add-blocker ID] [--remove-blocker ID]
  merge   <src...> --into <dst> [--json]
  say     <id> [<text> | --file <path|->] [--to ID|user] [--cc ID1,ID2] [--handoff ID|none] [--reply-to REF] [--resolve Q1|seq,...] [--needs-reply] [--idempotency-key KEY]
  resolve <id> <Q1|seq,...> [--reason obsolete|answered] [--source SEQ]
  close   <id> [id...] [--summary TEXT | --result TEXT | --file <path|->] [--cancel | --reason completed|not_planned] [--idempotency-key KEY]
  reopen  <id> [--to todo|doing] [--assignee ID] [--reason TEXT]
States: todo -> doing -> done | cancelled
Owner attention: omitted = internal; --to user (on say) = FYI without waiting for a reply; --needs-reply (on say --to user) = ask Owner to decide/reply (opens a pending request without reassignment).
Tip: use ${ctxBodyExample().help} (--body-file/-f aliases also supported).
`;

export async function cmdIssue(argv: string[], ctxEnv: CtxEnv): Promise<number> {
  const leading = extractGlobalCtxFlags(argv);
  const leadingFlags = argv.slice(0, argv.length - leading.argv.length);
  const sub = leading.argv[0];
  const rest = leadingFlags.length > 0 ? [...leadingFlags, ...leading.argv.slice(1)] : leading.argv.slice(1);

  if (!sub || sub === '-h' || sub === '--help' || sub === 'help') {
    process.stdout.write(ISSUE_HELP);
    return 0;
  }

  if (/^#?[iI]\d+$/.test(sub)) {
    return issueShow([sub, ...rest], ctxEnv);
  }

  switch (sub) {
    case 'create':
    case 'new':
    case 'add':
      return issueCreate(rest, ctxEnv);
    case 'list':
    case 'ls':
      return issueList(rest, ctxEnv);
    case 'show':
    case 'get':
    case 'view':
      return issueShow(rest, ctxEnv);
    case 'set':
    case 'update':
    case 'edit':
      return issueSet(rest, ctxEnv);
    case 'merge':
      return issueMerge(rest, ctxEnv);
    case 'say':
    case 'comment':
    case 'reply':
      return issueSay(rest, ctxEnv);
    case 'resolve':
      return issueResolve(rest, ctxEnv);
    case 'close':
      return issueClose(rest, ctxEnv);
    case 'reopen':
      return issueReopen(rest, ctxEnv);
    default:
      throw new Error(
        `Unknown issue subcommand "${sub}". Valid: create|list|show|set|merge|say|resolve|close|reopen. Example: ctx issue list --status active`,
      );
  }
}

async function issueMerge(argv: string[], ctxEnv: CtxEnv): Promise<number> {
  const parsed = parseCliArgs(argv, { booleanFlags: ['json'] });
  if (getBoolFlag(parsed, 'help')) {
    process.stdout.write('Usage: ctx issue merge <src...> --into <dst> [--json]\n');
    return 0;
  }
  assertAllowedIssueFlags(parsed, new Set(['into', 'json', 'help']), 'merge', 'ctx issue merge I1 --into I2');
  const into = requireOptionalStringFlag(parsed, ['into'], '--into');
  if (!into) throw new Error('Missing --into target for "ctx issue merge". Usage: ctx issue merge I1 I2 --into I3');
  const sourceIds = parsed.positionals.map(normalizeIssueId);
  if (sourceIds.length === 0) throw new Error('Provide at least one source issue. Usage: ctx issue merge I1 --into I2');
  await assertRegisteredCallerActor(ctxEnv);
  const result = await withKernelClient(ctxEnv, client => client.request<{
    targetId: string; mergedIds: string[]; seq: number | null;
  }>({
    op: 'issue.merge',
    merge: { sourceIds, targetId: normalizeIssueId(into) },
  }));
  writeOutput(result, getBoolFlag(parsed, 'json'), `${result.mergedIds.join(',')} -> ${result.targetId}`);
  return 0;
}

async function issueCreate(argv: string[], ctxEnv: CtxEnv): Promise<number> {
  const parsed = parseCliArgs(argv, {
    booleanFlags: ['quiet', 'notify', 'needs-decision', 'needs-reply'],
    shortValueFlags: ['m', 'f', 't', 'p', 'd', 's'],
  });
  if (getBoolFlag(parsed, 'help')) {
    process.stdout.write(
      `Usage: ctx issue create --title TEXT [--body TEXT | --file <path|->] [--status todo|doing|done|cancelled] [--priority 0-3|p0-p3] [--assignee ID|none] [--assign ACTOR|root|none] [--participants ID1,ID2] [--defer-until DUR|DATE|forever] [--parent ID] [--blocked-by ID1,ID2] [--json]\n  (internal in agent turns, Owner-visible from unbound host CLI; to ask Owner, create first then run \`ctx issue say <id> --to user --needs-reply --file -\`)\n  (use ${ctxBodyExample().help}; --body-file/-f aliases supported)\n`,
    );
    return 0;
  }
  const example = 'ctx issue create --title "Fix bug" [--body TEXT | --file <path|->] [--priority 1] [--assignee ID]';
  rejectRetiredApprovalFlags(parsed, 'create');
  assertAllowedIssueFlags(parsed, CREATE_FLAGS, 'create', example);
  rejectNonSayOwnerSignalFlags(parsed, 'create');
  const asJson = getBoolFlag(parsed, 'json');
  const titleFlag = requireOptionalStringFlag(parsed, ['title', 't'], '--title');
  const positionalTitle = parsed.positionals.join(' ').trim();
  if (titleFlag !== undefined && positionalTitle.length > 0) {
    throw new Error(
      `Cannot combine --title/-t with positional title text ${JSON.stringify(parsed.positionals[0])} in "ctx issue create".`,
    );
  }
  const title = (titleFlag ?? positionalTitle).trim();
  if (!title) {
    throw new Error(`Missing title for "ctx issue create". Example: ${example}`);
  }

  const id = requireOptionalStringFlag(parsed, ['id'], '--id');
  if (parsed.flags.get('num') === true) {
    throw new Error('Missing value for --num in "ctx issue create".');
  }
  const num = getIntFlag(parsed, 'num');
  const body = (await readIssueText(parsed, ctxEnv.cwd, ['body', 'm', 'description', 'd'], 'issue body')) ?? '';
  const statusRaw = requireOptionalStringFlag(parsed, ['status', 'state', 's'], '--status');
  const status = statusRaw !== undefined ? parseStatusForWrite(statusRaw) : undefined;
  const priority = parsePriorityFlag(parsed) ?? 2;
  const lead = requireOptionalStringFlag(parsed, ['assign', 'lead'], '--assign');
  const assigneeFlag = requireOptionalStringFlag(parsed, ['assignee', 'owner'], '--assignee');
  const assigneeId = assigneeFlag !== undefined ? (assigneeFlag === 'none' ? null : assigneeFlag) : undefined;
  const parentId = requireOptionalStringFlag(parsed, ['parent'], '--parent') ?? null;
  const blockedBy = (requireCsvFlagValues(parsed, ['blocked-by'], '--blocked-by') ?? []).map(normalizeIssueId);
  const participants = requireCsvFlagValues(parsed, ['participants', 'cc'], '--participants') ?? [];
  const deferUntil = parseDeferUntilFlag(parsed);
  if (isUserActorRef(assigneeId)) {
    throw new Error('Owner cannot be assigned issues. Create the issue first, then use "ctx issue say <id> --to user --needs-reply --file -".');
  }
  const exposeToOwner = !hasBoundLeafActorSession(ctxEnv);
  const explicitWorkDir = requireOptionalStringFlag(parsed, ['work-dir', 'cwd'], '--work-dir');
  const resolvedWorkDir = explicitWorkDir ? path.resolve(ctxEnv.cwd, explicitWorkDir) : undefined;

  await assertRegisteredCallerActor(ctxEnv);

  const result = await withKernelClient(ctxEnv, async (client) => {
    if (blockedBy.length) await requireAtomicIssueDeps(client);
    const created = await client.request<{
      id: string;
      num: number;
      seq: number;
    }>({
      op: 'issue.create',
      ...(blockedBy.length ? { addBlockers: blockedBy } : {}),
      issue: {
        id,
        num,
        title,
        body,
        ...(status !== undefined ? { status } : {}),
        priority,
        ...(lead !== undefined ? { leadActorId: lead === 'none' || lead === 'root' ? null : lead } : {}),
        ...(assigneeId !== undefined ? { assigneeId } : {}),
        parentId,
        createdBy: ctxEnv.actorId,
        ...(participants.length > 0 ? { participants } : {}),
        ...(deferUntil !== undefined ? { deferUntil } : {}),
        ...(resolvedWorkDir
          ? {
              meta: {
                workDir: resolvedWorkDir,
                workspaceDir: resolvedWorkDir,
                workspace: { kind: 'dir', root: resolvedWorkDir },
              },
            }
          : {}),
        ownerSignal: 'quiet',
        ...(exposeToOwner ? { exposeToOwner: true } : {}),
      },
    });
    return {
      ...created,
      title,
      blockedBy,
      ownerSignal: 'quiet' as const,
    };
  });

  writeOutput(result, asJson, `${result.id} ${result.title}`);
  return 0;
}

async function issueList(argv: string[], ctxEnv: CtxEnv): Promise<number> {
  const parsed = parseCliArgs(argv, {
    booleanFlags: ['all', 'full', 'parked', 'deferred', 'backlog'],
    shortValueFlags: ['l', 's', 'q'],
  });
  if (getBoolFlag(parsed, 'help')) {
    process.stdout.write(
      'Usage: ctx issue list [--backlog --page N] [--status active|closed|all|todo|doing|done|cancelled] [--all] [--full] [--parked] [--assignee ID|none] [--participant ID] [--parent ID] [--grep Q] [--limit N] [--json]\n',
    );
    return 0;
  }
  assertAllowedIssueFlags(
    parsed,
    LIST_FLAGS,
    'list',
    'ctx issue list --status active [--assignee ID] [--grep Q] [--limit N] [--json]',
  );
  if (parsed.positionals.length > 0) {
    throw new Error(
      `Unexpected argument ${JSON.stringify(parsed.positionals[0])} for "ctx issue list". Example: ctx issue list --status active [--grep Q]`,
    );
  }
  const asJson = getBoolFlag(parsed, 'json');
  const showFull = getBoolFlag(parsed, 'full');
  const showAll = getBoolFlag(parsed, 'all');
  const onlyParked = getBoolFlag(parsed, 'parked', 'deferred');
  const explicitStatus = requireOptionalStringFlag(parsed, ['status', 'state', 's'], '--status');
  if (showAll && explicitStatus !== undefined) {
    throw new Error('Cannot combine --all with --status/--state/-s in "ctx issue list".');
  }
  const statusRaw = (explicitStatus ?? (showAll ? 'all' : 'active'))
    .trim()
    .toLowerCase();
  const assigneeId = requireOptionalStringFlag(parsed, ['assignee', 'owner'], '--assignee');
  const participantId = requireOptionalStringFlag(parsed, ['participant', 'member'], '--participant');
  const parentId = requireOptionalStringFlag(parsed, ['parent'], '--parent');
  const grep = requireOptionalStringFlag(parsed, ['grep', 'query', 'q'], '--grep');
  const limit = parsePositiveLimitFlag(parsed, 'limit', {
    aliases: ['l'],
    defaultValue: 50,
    max: 500,
  });
  const now = Date.now();

  const filter = {
    status: statusRaw,
    backlog: getBoolFlag(parsed, 'backlog'),
    page: parsePositiveLimitFlag(parsed, 'page', { defaultValue: 1, max: 10000000 }),
    ...(assigneeId !== undefined ? { assigneeId } : {}),
    ...(participantId !== undefined ? { participantId } : {}),
    ...(parentId !== undefined ? { parentId } : {}),
    ...(grep !== undefined ? { grep } : {}),
    ...(onlyParked ? { onlyParked } : {}),
    limit,
    nowMs: now,
  };
  const normalizedRows = await withReadOnlyDbOrProxy(
    ctxEnv,
    (db) => queryIssueList(db, filter),
    (client) => client.request<IssueListRow[]>({ op: 'issue.list', filter }),
  );

  if (asJson) {
    writeOutput(normalizedRows, true);
    return 0;
  }
  if (normalizedRows.length === 0) {
    writeOutput(normalizedRows, false, '(no issues)');
    return 0;
  }
  const lines = normalizedRows.map((r) => {
    const rec = r as Record<string, unknown>;
    if (showFull) {
      return `${rec.id}\t[P${rec.priority}]\t${rec.status}\t${rec.title}\tassignee=${rec.assignee_id ?? '-'}`;
    }
    const tags: string[] = [];
    if (rec.assignee_id) tags.push(`@${rec.assignee_id}`);
    if (rec.defer_until !== null && rec.defer_until !== undefined) {
      const d = Number(rec.defer_until);
      if (d === -1 || d > now) tags.push('[deferred]');
    }
    return `${rec.id}\t[P${rec.priority}]\t${rec.status}\t${rec.title}${tags.length > 0 ? `\t${tags.join(' ')}` : ''}`;
  });
  writeOutput(normalizedRows, false, lines.join('\n'));
  return 0;
}

export async function issueShow(argv: string[], ctxEnv: CtxEnv): Promise<number> {
  const parsed = parseCliArgs(argv, { booleanFlags: ['full', 'all-children'] });
  if (getBoolFlag(parsed, 'help')) {
    process.stdout.write('Usage: ctx issue show <id> [--comments N] [--full] [--all-children] [--json]\n');
    return 0;
  }
  assertAllowedIssueFlags(parsed, SHOW_FLAGS, 'show', 'ctx issue show I1 [--json]');
  const asJson = getBoolFlag(parsed, 'json');
  const showFull = getBoolFlag(parsed, 'full');
  const showAllChildren = getBoolFlag(parsed, 'all-children');
  const commentsLimit = parsePositiveLimitFlag(parsed, 'comments', {
    defaultValue: showFull ? 500 : 10,
    min: 0,
    max: 500,
  });
  const rawId = parsed.positionals[0];
  if (!rawId) {
    throw new Error('Missing issue id for "ctx issue show". Example: ctx issue show I1 [--json]');
  }
  if (parsed.positionals.length > 1) {
    throw new Error(
      `Unexpected extra argument ${JSON.stringify(parsed.positionals[1])} for "ctx issue show". Example: ctx issue show I1 [--json]`,
    );
  }
  const id = normalizeIssueId(rawId);

  const detail = await withReadOnlyDbOrProxy(
    ctxEnv,
    (db) => queryIssueDetail(db, id, commentsLimit),
    async (client) => {
      const rpcDetail = await client.request<ReturnType<typeof queryIssueDetail>>({
        op: 'issue.show',
        issueId: id,
        commentsLimit: commentsLimit === 0 ? 1 : commentsLimit,
      });
      return rpcDetail && commentsLimit === 0 ? { ...rpcDetail, replies: [] } : rpcDetail;
    },
  );

  if (!detail) throw new Error(`Issue not found: ${id}`);
  // Keep verbatim body/text for JSON consumers and resolve only visible replies,
  // on the CLI host, after either the DB or the capability proxy has authorized them.
  const attachmentLines = localAttachmentLines(ctxEnv, String(detail.body ?? ''));
  const replies = detail.replies.map(({ uploadRefs, ...reply }) => {
    const lines = localAttachmentLines(ctxEnv, reply.text, uploadRefs);
    return { ...reply, ...(lines.length ? { attachmentLines: lines } : {}) };
  });
  if (asJson) {
    writeOutput({ ...detail, replies, ...(attachmentLines.length ? { attachmentLines } : {}) }, true);
    return 0;
  }

  const lines = [`${detail.id} [${detail.status}] P${detail.priority}: ${detail.title}`];
  const boundWorkDir = extractIssueBoundWorkDir(detail.meta);
  const participants = detail.participants as string[];
  if (showFull) {
    lines.push(
      `assignee=${detail.assignee_id ?? '-'} created_by=${detail.created_by ?? '-'} parent=${detail.parent_id ?? '-'}${boundWorkDir ? ` workspace=${boundWorkDir}` : ''}`,
    );
  } else {
    const metaFields = [
      detail.assignee_id ? `assignee=${detail.assignee_id}` : null,
      detail.created_by ? `created_by=${detail.created_by}` : null,
      detail.parent_id ? `parent=${detail.parent_id}` : null,
      boundWorkDir ? `workspace=${boundWorkDir}` : null,
      participants.length > 0 ? `participants=${participants.join(',')}` : null,
      detail.defer_until !== null && detail.defer_until !== undefined
        ? `defer_until=${detail.defer_until === -1 ? 'forever' : new Date(Number(detail.defer_until)).toISOString()}`
        : null,
    ].filter(Boolean);
    if (metaFields.length > 0) lines.push(metaFields.join(' '));
  }
  if (detail.body) lines.push('', String(detail.body), ...attachmentLines);
  const resultVal =
    typeof detail.result === 'string'
      ? detail.result
      : (detail.meta as Record<string, unknown>).result;
  if (typeof resultVal === 'string' && resultVal.trim()) lines.push('', `result: ${resultVal.trim()}`);
  if (detail.blockers.length > 0) {
    lines.push(
      formatIssueRelationLine('blockers', detail.blockers, {
        showAll: showFull,
        expandFlagHint: '--full',
      }),
    );
  }
  if (detail.dependents.length > 0) {
    lines.push(
      formatIssueRelationLine('dependents', detail.dependents, {
        showAll: showFull,
        expandFlagHint: '--full',
      }),
    );
  }
  if (detail.children.length > 0) {
    lines.push(
      formatIssueRelationLine('children', detail.children, {
        showAll: showFull || showAllChildren,
        expandFlagHint: '--all-children',
      }),
    );
  }
  const openRequests = Array.isArray(detail.open_requests)
    ? (detail.open_requests as Array<{
        requestRef?: string;
        requestNum?: number;
        inboxSeq?: number;
        senderId?: string;
        summary?: string;
      }>)
    : [];
  const visibleReplySeqs = new Set(replies.map((r) => r.seq));
  if (openRequests.length > 0) {
    lines.push('', 'open_requests:');
    for (const req of openRequests) {
      const ref = req.requestRef || (typeof req.requestNum === 'number' ? `Q${req.requestNum}` : 'Q?');
      const sender = req.senderId ? ` [${req.senderId}]` : '';
      const seqTag = typeof req.inboxSeq === 'number' ? ` (inbox:${req.inboxSeq})` : '';
      if (typeof req.inboxSeq === 'number' && visibleReplySeqs.has(req.inboxSeq)) {
        lines.push(`  ${ref}${sender}${seqTag} (in comments below)`);
      } else {
        const summary = (req.summary ?? '').replace(/\s+/g, ' ').trim() || '(empty)';
        lines.push(`  ${ref}${sender}${seqTag}: ${summary}`);
      }
    }
  }
  const repliesTotal =
    typeof detail.replies_total === 'number' && Number.isFinite(detail.replies_total)
      ? Math.max(detail.replies_total, detail.replies.length)
      : detail.replies.length;
  if (detail.replies.length > 0) {
    lines.push('', 'comments:');
    if (repliesTotal > detail.replies.length) {
      const hint =
        repliesTotal <= 500
          ? `pass --comments ${repliesTotal} or --full`
          : showFull
            ? 'capped at max 500'
            : 'pass --comments 500 or --full';
      lines.push(`  … showing latest ${detail.replies.length} of ${repliesTotal} comments; ${hint}`);
    }
    for (const rep of replies) {
      lines.push(`  [${rep.from}] (${rep.kind}): ${rep.text || '(empty)'}`, ...(rep.attachmentLines ?? []));
    }
  }
  writeOutput(detail, false, lines.join('\n'));
  return 0;
}

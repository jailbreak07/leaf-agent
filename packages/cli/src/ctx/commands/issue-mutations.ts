import { ctxBodyExample } from '../../../../platform/src/index.ts';
import {
  getBoolFlag,
  parseCliArgs,
  requireCsvFlagValues,
  requireOptionalStringFlag,
  splitCsv,
  withKernelClient,
  withReadOnlyDbOrProxy,
  writeOutput,
  type CtxEnv,
} from '../env.ts';
import { issueClose, issueReopen, issueResolve } from './issue-mutations/lifecycle.ts';
import { issueSay } from './issue-mutations/say.ts';
import {
  assertAllowedIssueFlags,
  assertRegisteredCallerActor,
  isUserActorRef,
  normalizeIssueId,
  parseDeferUntilFlag,
  parsePriorityFlag,
  parseStatusForWrite,
  readIssueText,
  rejectNonSayOwnerSignalFlags,
  rejectRetiredApprovalFlags,
  requireAtomicIssueDeps,
  requireAtomicIssueMutations,
} from './issue-mutations/shared.ts';

export {
  assertAllowedIssueFlags,
  assertRegisteredCallerActor,
  isUserActorRef,
  issueClose,
  issueReopen,
  issueResolve,
  issueSay,
  normalizeIssueId,
  parseDeferUntilFlag,
  parsePriorityFlag,
  parseStatusForWrite,
  readIssueText,
  rejectNonSayOwnerSignalFlags,
  rejectRetiredApprovalFlags,
  requireAtomicIssueDeps,
};

const SET_FLAGS = new Set([
  'help', 'json', 'title', 't', 'body', 'body-file', 'file', 'f', 'description', 'd', 'replace-body',
  'status', 'state', 's', 'priority', 'p', 'assignee', 'owner',
  'parent', 'meta', 'add-blocker', 'blocked-by', 'remove-blocker',
  'participants', 'add-participant', 'remove-participant',
  'lead', 'assign',
  'defer-until', 'defer', 'signal', 'quiet', 'notify', 'needs-decision', 'needs-reply',
]);

export async function issueSet(argv: string[], ctxEnv: CtxEnv): Promise<number> {
  const parsed = parseCliArgs(argv, {
    booleanFlags: ['quiet', 'notify', 'needs-decision', 'needs-reply', 'replace-body'],
    shortValueFlags: ['f', 't', 'p', 'd', 's'],
  });
  if (getBoolFlag(parsed, 'help')) {
    process.stdout.write(
      `Usage: ctx issue set <id> [--title TEXT] [--body TEXT | --file <path|->] [--replace-body] [--status todo|doing|done|cancelled] [--priority 0-3|p0-p3] [--assignee ID|none] [--assign ACTOR|root|none] [--participants ID1,ID2] [--defer-until DUR|DATE|forever|none] [--add-blocker ID] [--remove-blocker ID] [--json]\n  (internal metadata/overview mutation; ask Owner via \`ctx issue say <id> --to user --needs-reply --file -\`)\n  (use ${ctxBodyExample().help}; --body-file/-f aliases supported; --replace-body required to overwrite a non-empty body; use \`ctx issue say\` for comments/notes)\n`,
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
  const leadActorId = requireOptionalStringFlag(parsed, ['lead', 'assign'], '--assign');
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
  if (leadActorId !== undefined) {
    const normalizedLead = leadActorId.trim();
    update.leadActorId = normalizedLead === 'none' || normalizedLead === 'root' ? null : normalizedLead;
  }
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

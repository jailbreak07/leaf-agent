import { ctxBodyExample } from '../../../../../platform/src/index.ts';
import type { CanonicalIssueStatus } from '../../../../../store/src/index.ts';
import {
  getBoolFlag,
  parseCliArgs,
  requireOptionalStringFlag,
  splitCsv,
  withKernelClient,
  writeOutput,
  type CtxEnv,
} from '../../env.ts';
import {
  assertAllowedIssueFlags,
  assertRegisteredCallerActor,
  normalizeIssueId,
  parseStatusForWrite,
  readIssueText,
  requireAtomicIssueMutations,
} from './shared.ts';

const CLOSE_FLAGS = new Set([
  'help', 'json', 'reason', 'cancel', 'result', 'summary', 'idempotency-key',
  'body-file', 'file', 'f', 'm', 'note', 'comment',
]);
const RESOLVE_FLAGS = new Set(['help', 'json', 'reason', 'source']);
const REOPEN_FLAGS = new Set(['help', 'json', 'to', 'status', 'assignee', 'reason']);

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

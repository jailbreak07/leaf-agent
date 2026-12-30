import { ctxBodyExample } from '../../../../../platform/src/index.ts';
import type { OwnerSignal } from '../../../../../store/src/index.ts';
import {
  getBoolFlag,
  parseCliArgs,
  requireCsvFlagValues,
  requireOptionalStringFlag,
  resolveExecutionLeaseFields,
  withKernelClient,
  writeOutput,
  type CtxEnv,
} from '../../env.ts';
import { loadSayRoutingPlan } from './say-routing.ts';
import {
  assertAllowedIssueFlags,
  isUserActorRef,
  normalizeIssueId,
  readIssueText,
  requireAtomicIssueMutations,
} from './shared.ts';

const SAY_FLAGS = new Set([
  'help', 'json', 'body', 'body-file', 'file', 'f', 'text', 'm', 'message', 'to', 'cc', 'handoff',
  'needs-reply', 'reply-to', 'resolve', 'idempotency-key',
]);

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

  const trimmedTo = explicitTo?.trim() || undefined;
  if (isUserActorRef(rawHandoffTo)) throw new Error('Owner cannot be assigned issues. Use --needs-reply.');
  const handoffClear = rawHandoffTo === 'none';
  const rawHandoff = rawHandoffTo && !handoffClear ? rawHandoffTo : undefined;

  const {
    participantsChanged, callerCanonicalId, rootCanonicalId,
    resolvedTo, resolvedHandoff, explicitTargets, implicitTargets, storedText,
  } = await loadSayRoutingPlan({
    ctxEnv,
    id,
    text,
    trimmedTo,
    rawHandoffTo,
    handoffClear,
    rawHandoff,
    ccList,
    explicitNeedsReply,
    idempotencyKey,
  });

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

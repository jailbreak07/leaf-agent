import { ctxBodyExample } from '../../../../../platform/src/index.ts';
import { cliErrorWriter, errorMessage, extractIssueBoundWorkDir, parseJsonSafe } from '../../../cli-output.ts';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  resolveWorktreeBaseDir,
} from '../../../../../execd/src/index.ts';
import {
  parseDurationMs,
  parseWaitSpec,
  parseWhenTime,
  parseWhenSchedule,
  type SkippedWorkerIssueBinding,
  type WorkerIssueBindingReceipt,
} from '../../../../../kernel/src/index.ts';
import {
  ALLOWED_POLICY_ROLES,
  PolicyStore,
  clampSandboxModeWithRolePolicy,
  formatUnsafeRemoteWorkspaceRootMessage,
  isPathWithinOrEqual,
  matchUnsafeRemoteWorkspaceRoot,
  normalizePolicyRoleName,
  normalizePolicySandboxMode,
  parseActorWorkspaceBindingJson,
  redactSecrets,
  resolveActorRoleModelPolicy,
  tempWorktreeRoots,
  type LeafRuntimePolicy,
  type PolicyRoleName,
  type PolicySandboxMode,
} from '../../../../../platform/src/index.ts';
import {
  buildActorPath,
  hasTableColumn,
  isClosedIssueStatus,
  normalizeIssueId,
  normalizeIssueStatus,
  type ActorHierarchyNode,
} from '../../../../../store/src/index.ts';
import { resolveTextBodyInput } from '../../body-input.ts';
import {
  canonicalizePathBestEffort,
  assertAllowedFlags,
  canUseLocalStateDb,
  canUseReadProxyFallback,
  formatCliFlag,
  getBoolFlag,
  getIntFlag,
  getStringFlag,
  hasExplicitLocalStateDb,
  hasTable,
  normalizeRelativeTimeArg,
  parseCliArgs,
  requireCsvFlagValues,
  requireOptionalStringFlag,
  resolveExecutionLeaseFields,
  withKernelClient,
  withReadOnlyDb,
  writeOutput,
  type CtxEnv,
  type ParsedCliArgs,
} from '../../env.ts';
import {
  buildActorWorkspaceBinding,
  buildPendingWorktreeCleanupRecord,
  checkManagedBranchMergedIntoHead,
  cleanupActorWorktree,
  isActorNotFoundLookupError,
  isManagedWorktreeBranch,
  listActorWorktreeLeases,
  lookupActorWorktreeMeta,
  lookupPendingWorktreeCleanup,
  MANAGED_BRANCH_PREFIX,
  releaseWorktreeLeases,
  withProvisionedWorktree,
} from '../../worktree-lifecycle.ts';
import { resolveDelegateTarget } from '../delegate-target.ts';
import {
  DELEGATE_HELP_USAGE,
  parseDelegateNodeRoutingFlags,
  readWorktreeScopeMultiFlag,
} from '../work-args.ts';
import {
  cmdHold,
  cmdPs,
  cmdResume,
  cmdWait,
  normalizeWaitSpecArg,
  parseDelegateNativeFlags,
  parseWorktreeCommandArgs,
  resolveDelegateCliAndGoal,
} from '../work-ps.ts';

const VALID_POST_READ_URGENCIES = new Set(['interrupt', 'now', 'soon', 'next']);
const POST_WHEN_EXAMPLES =
  'Valid --when examples: "+45s", "in 30m", "30m", "09:00", "2026-12-14 09:00", "2026-12-14T09:00:00Z", "every 2h".';
const POST_USAGE =
  'Usage: ctx post --to <a,b> [--body TEXT | --file <path|->] [--reply-to ID] [--read interrupt|now|soon|next] [--assign] [--end] [--when EXPR] [--key KEY | --idempotency-key KEY] [--waits SPEC] [--next TEXT] [--kind KIND] [--ref ID] [--json]';
const POST_FLAGS = new Set([
  'help', 'json', 'to', 'body', 'm', 'file', 'body-file', 'f',
  'reply-to', 'replyTo', 'read', 'assign', 'end', 'when', 'key', 'idempotency-key', 'waits', 'next', 'kind', 'ref',
]);
const POST_MESSAGE_ONLY_FLAGS = [
  'when', 'key', 'idempotency-key', 'read', 'reply-to', 'replyTo', 'kind', 'ref', 'assign', 'end', 'body', 'm', 'file', 'body-file', 'f',
] as const;

export function parsePostWhenTime(expr: string, now?: number): number {
  try {
    return parseWhenTime(normalizeRelativeTimeArg(expr), now);
  } catch (err) {
    const msg = errorMessage(err);
    throw new Error(`${msg}. ${POST_WHEN_EXAMPLES}`);
  }
}

function formatSkippedWorkerIssueBindingWarning(
  targetActorId: string,
  skip: SkippedWorkerIssueBinding,
): string {
  const detail =
    skip.reason === 'needs_decision'
      ? `reason=needs_decision${skip.status ? `, status=${skip.status}` : ''}: pending Owner decision`
      : skip.reason === 'issue_closed'
        ? `reason=issue_closed${skip.status ? `, status=${skip.status}` : ''}`
        : skip.reason === 'worker_not_eligible'
          ? `reason=worker_not_eligible${skip.status ? `, worker status=${skip.status}` : ''}`
          : 'reason=issue_not_found';
  return `--ref ${skip.issueId} was not bound to ${targetActorId} (${detail}); message delivered without binding`;
}

export async function cmdPost(argv: string[], ctxEnv: CtxEnv): Promise<number> {
  const parsed = parseCliArgs(argv, { booleanFlags: ['assign', 'end'] });
  if (getBoolFlag(parsed, 'help')) {
    process.stdout.write(
      `${POST_USAGE}\n${POST_WHEN_EXAMPLES}\nTip: use ${ctxBodyExample().requiredHelp} (--body-file/-f aliases also supported).\n`,
    );
    return 0;
  }
  if (parsed.flags.has('needs-reply')) {
    throw new Error(
      '--needs-reply is not supported on "ctx post" (main chat is ephemeral; pending requests require an explicit issue message). Use "ctx issue say <id> --to user --needs-reply --file -".',
    );
  }
  assertAllowedFlags(parsed, POST_FLAGS, 'ctx post', POST_USAGE);
  const asJson = getBoolFlag(parsed, 'json');
  const recipients =
    requireCsvFlagValues(parsed, ['to'], '--to', {
      missingMessage: `Missing value for --to.\n${POST_USAGE}`,
      emptyMessage: () => `Missing value for --to.\n${POST_USAGE}`,
    }) ?? [];

  const replyTo = requireOptionalStringFlag(parsed, ['reply-to', 'replyTo'], '--reply-to');
  const readUrgency = requireOptionalStringFlag(parsed, ['read'], '--read');
  if (readUrgency !== undefined && !VALID_POST_READ_URGENCIES.has(readUrgency)) {
    throw new Error(`Invalid --read value: ${JSON.stringify(readUrgency)} (expected interrupt|now|soon|next)`);
  }
  const endTurn = getBoolFlag(parsed, 'end');
  const assign = getBoolFlag(parsed, 'assign');
  const trimmedWhen = requireOptionalStringFlag(parsed, ['when'], '--when', {
    missingMessage: `Missing or empty --when time expression. ${POST_WHEN_EXAMPLES}`,
  })?.trim();
  const key = requireOptionalStringFlag(parsed, ['key'], '--key');
  const idempotencyKey = requireOptionalStringFlag(parsed, ['idempotency-key'], '--idempotency-key')?.trim();
  if (key !== undefined && idempotencyKey !== undefined) {
    throw new Error(
      'Cannot combine --key and --idempotency-key on "ctx post" (--key supersedes undrained messages; --idempotency-key permanently deduplicates retries).',
    );
  }
  const waitsSpec = requireOptionalStringFlag(parsed, ['waits'], '--waits');
  const normalizedWait = waitsSpec ? normalizeWaitSpecArg(waitsSpec) : undefined;
  const spec = normalizedWait ? parseWaitSpec(normalizedWait) : undefined;
  const nextHintFlag = requireOptionalStringFlag(parsed, ['next'], '--next');
  const nextHint = nextHintFlag ?? '';
  const kind = requireOptionalStringFlag(parsed, ['kind'], '--kind') ?? 'message';
  const refId = requireOptionalStringFlag(parsed, ['ref'], '--ref') ?? null;

  if (assign && (recipients.length !== 1 || !refId || !/^i\d+$/i.test(refId) ||
      trimmedWhen || kind !== 'message' || readUrgency === 'next')) {
    throw new Error('--assign requires an immediate message to one worker with --ref ISSUE');
  }
  if (recipients.length === 0 && !waitsSpec) throw new Error(POST_USAGE);
  if (nextHintFlag !== undefined && !waitsSpec) {
    throw new Error(
      '--next requires --waits on "ctx post" (omitting --waits would drop --next).',
    );
  }
  if (recipients.length === 0) {
    const msgOnlyProvided = POST_MESSAGE_ONLY_FLAGS.filter((k) =>
      k === 'end' ? endTurn : parsed.flags.has(k),
    );
    if (msgOnlyProvided.length > 0) {
      throw new Error(
        `${msgOnlyProvided.map(formatCliFlag).join('/')} require --to on "ctx post" (omitting --to only registers --waits and would drop message options).`,
      );
    }
    if (parsed.positionals.length > 0) {
      throw new Error(
        `Unexpected message text ${JSON.stringify(parsed.positionals[0])} without --to on "ctx post" (pass --to <actorId> to send a message, or omit text when only registering --waits).`,
      );
    }
  }

  const body =
    recipients.length > 0
      ? (
          await resolveTextBodyInput({
            parsed,
            cwd: ctxEnv.cwd,
            inlineFlags: ['body', 'm'],
            positionalText: parsed.positionals.length ? parsed.positionals.join(' ') : undefined,
            allowPositionalDashStdin: true,
            allowImplicitPipedStdin: true,
            requireNonEmpty: 'always',
            emptyErrorMessage:
              'Cannot post an empty message body. Provide text via --body, --file <path|->, or piped stdin.',
            fieldLabel: 'message body',
          })
        ).text!
      : '';

  const payload: Record<string, unknown> = { body };
  if (assign) payload.assign = true;
  if (replyTo) payload.replyTo = replyTo;
  if (endTurn) payload.end = true;
  const envTurnId = ctxEnv.rawEnv.LEAF_TURN_ID?.trim();
  if (envTurnId) payload.turnId = envTurnId;

  let deliverAt: number | undefined;
  if (trimmedWhen && (/^if\s+/i.test(trimmedWhen) || /(?:^|\s)every\s+/i.test(trimmedWhen))) {
    const schedule = parseWhenSchedule(trimmedWhen, Date.now(), { minPeriodMs: 0 });
    payload.when = trimmedWhen;
    // Pin wall times to the client, leaving relative delays anchored to kernel receipt.
    const start = schedule.kind === 'periodic' ? trimmedWhen.split(/\s+every\s+/i, 2) : [];
    if (start.length === 2 && parseDurationMs(start[0]) === null) {
      deliverAt = schedule.deliverAt;
    }
  } else if (recipients.length) {
    deliverAt = trimmedWhen ? parsePostWhenTime(trimmedWhen) : Date.now();
    // Preserve the expression for replay checks. A relative delay resolves
    // to a different deliverAt on every invocation.
    if (idempotencyKey && trimmedWhen) payload.when = normalizeRelativeTimeArg(trimmedWhen);
  }

  const selfLeaseFields = resolveExecutionLeaseFields(ctxEnv);
  const result = await withKernelClient(ctxEnv, async (client) => {
    const posts: Array<{
      targetActorId: string;
      inboxSeq: number;
      syncSeq: number;
      deduplicated?: boolean;
      issueBinding?: WorkerIssueBindingReceipt;
    }> = [];
    let wait: { id: string; status: string; seq: number } | null = null;
    try {
      for (const [idx, recipient] of recipients.entries()) {
        const siblingTargets =
          idempotencyKey !== undefined
            ? recipients.filter((_, i) => i !== idx)
            : posts.length === 0
              ? recipients.slice(1)
              : [];
        const res = await client.request<{
          inboxSeq: number;
          syncSeq: number;
          targetActorId?: string;
          deduplicated?: boolean;
          issueBinding?: WorkerIssueBindingReceipt;
        }>({
          op: 'inbox.post',
          message: {
            ...(siblingTargets.length > 0 ? { preflightTargetActorIds: siblingTargets } : {}),
            targetActorId: recipient, senderId: ctxEnv.actorId, kind, refId, payload,
            ...(readUrgency !== undefined ? { readUrgency } : {}),
            ...(deliverAt !== undefined ? { deliverAt } : {}),
            ...(idempotencyKey !== undefined ? { clientMutationId: idempotencyKey } : {}),
            ...selfLeaseFields,
            dedupKey: key ?? null,
          },
        });
        posts.push({
          targetActorId: res.targetActorId ?? recipient,
          inboxSeq: res.inboxSeq,
          syncSeq: res.syncSeq,
          ...(res.deduplicated ? { deduplicated: true } : {}),
          ...(res.issueBinding ? { issueBinding: res.issueBinding } : {}),
        });
      }
      if (spec) {
        // A relative untilAt moves on every retry. Use the sender's key
        // and original wait spec, independent of recipient order.
        const waitId = idempotencyKey
          ? 'wait-' + crypto.hash('sha256', JSON.stringify([
              ctxEnv.actorId, idempotencyKey, normalizedWait, nextHint,
            ])).slice(0, 24)
          : undefined;
        const existingWait = async () => {
          if (!waitId) return null;
          const row = await client.request<{ actorId: string; status: string } | null>({ op: 'wait.get', waitId });
          // Reading a prior wait creates no new sync action.
          return row?.actorId === ctxEnv.actorId ? { id: waitId, status: row.status, seq: 0 } : null;
        };
        if (posts.some(p => p.deduplicated)) wait = await existingWait();
        // The first invocation may have stopped between posting and registering.
        if (!wait) {
          try {
            wait = await client.request<{ id: string; status: string; seq: number }>({
              op: 'wait.register',
              wait: { id: waitId, actorId: ctxEnv.actorId, ...spec, nextHint },
            });
          } catch (err) {
            // A concurrent retry can win the insert after our lookup.
            wait = await existingWait();
            if (!wait) throw err;
          }
        }
      }
    } catch (err) {
      if (!posts.length) throw err;
      const done = posts.map(p => `${p.targetActorId}:inboxSeq=${p.inboxSeq}`).join(', ');
      const failed = recipients[posts.length] ?? 'wait.register';
      const rest = recipients.slice(posts.length + 1);
      throw new Error(
        `Already posted: ${done}. Failed: ${failed}. ` +
        (rest.length ? `Not attempted: ${rest.join(', ')}. ` : '') +
        errorMessage(err),
        { cause: err },
      );
    }
    const allDeduplicated = posts.length > 0 && posts.every((p) => p.deduplicated === true);
    const warnings = posts.flatMap((p) =>
      (p.issueBinding?.skipped ?? []).map((skip) =>
        formatSkippedWorkerIssueBindingWarning(p.targetActorId, skip),
      ),
    );
    return {
      posted: posts[0] ?? null,
      posts,
      wait,
      ...(warnings.length > 0 ? { warnings } : {}),
      ...(allDeduplicated ? { deduplicated: true } : {}),
      ...(endTurn ? { end: true } : {}),
    };
  });

  const baseFormatted =
    result.posts.length === 1
      ? `posted inboxSeq=${result.posts[0].inboxSeq}${result.wait ? ` wait=${result.wait.id}` : ''}`
      : result.posts.length > 1
        ? `posted ${result.posts.map((p) => `${p.targetActorId}:inboxSeq=${p.inboxSeq}`).join(', ')}${result.wait ? ` wait=${result.wait.id}` : ''}`
        : `wait=${result.wait?.id}`;
  const formatted =
    result.warnings && result.warnings.length > 0
      ? `${baseFormatted}\n${result.warnings.map((w) => `warning: ${w}`).join('\n')}`
      : baseFormatted;

  writeOutput(result, asJson, formatted);
  return 0;
}

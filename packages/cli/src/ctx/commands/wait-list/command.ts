import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { BackgroundTaskSnapshot } from '../../../../../execd/src/index.ts';
import { KernelClient } from '../../kernel-client.ts';
import type { KernelRequest } from '../../kernel-client.ts';
import {
  assertRuntimeResource,
  isWindowsNamedPipe,
  normalizeWindowsNamedPipe,
  probeUnixSocket,
  resolveIpcEndpoint,
  parseWhenTime,
} from '../../../../../platform/src/index.ts';
import {
  canActorReadInboxActors,
  collectVisibleInboxActorIds,
  isClosedIssueStatus,
  isOwnerInboxMessage,
  queryWaitTargetState,
  type WaitTargetState,
} from '../../../../../store/src/index.ts';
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
} from '../../env.ts';
import { formatCompactTimestamp } from '../context-log.ts';

import {
  WAIT_FLAGS, WAIT_USAGE, WAIT_LIST_USAGE, WAIT_LIST_FLAGS, DEFAULT_WAIT_LIST_LIMIT, MAX_WAIT_LIST_LIMIT,
  computeWaitPollDelayMs, normalizeWaitSpecArg, parseWaitSpec,
  queryActorWaits, mapRawActorWaitRow, formatWaitLine, parseWaitStatusFilter,
  type RawActorWaitRow,
} from './core.ts';
import { cmdBgExtend } from './background.ts';
import { cmdWaitList } from './list.ts';
import { extractExtendSubcommandArgs, extractListSubcommandArgs } from './list.ts';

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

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
export async function cmdWaitList(argv: string[], ctxEnv: CtxEnv): Promise<number> {
  const parsed = parseCliArgs(argv, { booleanFlags: ['all', 'list'] });
  if (getBoolFlag(parsed, 'help')) {
    process.stdout.write(`${WAIT_LIST_USAGE}\n`);
    return 0;
  }
  assertAllowedFlags(parsed, WAIT_LIST_FLAGS, 'ctx wait list', WAIT_LIST_USAGE, { inline: true });
  if (parsed.positionals.length > 0) {
    throw new Error(
      `Unexpected argument ${JSON.stringify(parsed.positionals[0])} for "ctx wait list". ${WAIT_LIST_USAGE}`,
    );
  }

  const asJson = getBoolFlag(parsed, 'json');
  const showAll = getBoolFlag(parsed, 'all');
  getBoolFlag(parsed, 'list');

  if (parsed.danglingFlags?.has('actor') || parsed.flags.get('actor') === true) {
    throw new Error(`Missing value for --actor. ${WAIT_LIST_USAGE}`);
  }
  const explicitActor = getStringFlag(parsed, 'actor')?.trim() || undefined;
  if (parsed.flags.has('actor') && !explicitActor) {
    throw new Error(`Missing value for --actor. ${WAIT_LIST_USAGE}`);
  }
  if (showAll && explicitActor) {
    throw new Error(`Cannot combine --all with --actor on "ctx wait list". ${WAIT_LIST_USAGE}`);
  }

  const limit = parsePositiveLimitFlag(parsed, 'limit', {
    aliases: ['l'],
    defaultValue: DEFAULT_WAIT_LIST_LIMIT,
    max: MAX_WAIT_LIST_LIMIT,
  });

  const { statuses, label: statusLabel, isAll: isAllStatus } = parseWaitStatusFilter(parsed);

  const waits = await withReadOnlyDbOrProxy(
    ctxEnv,
    (db) =>
      queryActorWaits(db, ctxEnv.actorId, {
        all: showAll,
        actor: explicitActor,
        statuses: isAllStatus ? undefined : statuses,
        limit,
      }),
    async (client) => {
      const rows = await client.request<RawActorWaitRow[]>({
        op: 'wait.list',
        ...(showAll ? { showAll: true } : {}),
        ...(explicitActor ? { targetActorId: explicitActor } : {}),
        ...(!isAllStatus && statuses.length > 0 ? { statuses } : {}),
        limit,
      });
      return rows.map(mapRawActorWaitRow);
    },
  );

  const actorField = showAll && !explicitActor ? null : (explicitActor ?? ctxEnv.actorId);
  const payload = { actor: actorField, status: statusLabel, limit, waits };
  const isDefaultWaiting = !isAllStatus && statuses.length === 1 && statuses[0] === 'waiting';
  const formatted =
    waits.length === 0
      ? isDefaultWaiting
        ? 'no active waits'
        : '(no matching waits)'
      : waits.map(formatWaitLine).join('\n');

  writeOutput(payload, asJson, formatted);
  return 0;
}


const WAIT_PRE_PARSE_BOOL_FLAGS = new Set([
  'all', 'list', 'register-only', 'async',
]);
const WAIT_LIST_SUBCOMMANDS = new Set(['list', 'ls', 'ps']);

export function extractListSubcommandArgs(argv: string[]): string[] | null {
  const ddIdx = argv.indexOf('--');
  const head = ddIdx === -1 ? argv : argv.slice(0, ddIdx);
  const pre = parseCliArgs(head, { booleanFlags: WAIT_PRE_PARSE_BOOL_FLAGS });
  if (getBoolFlag(pre, 'list')) {
    return stripLongFlags(argv, ['list']);
  }
  const firstPos = pre.positionals[0];
  if (firstPos && WAIT_LIST_SUBCOMMANDS.has(firstPos)) {
    const posIdx = pre.positionalIndices[0];
    if (posIdx !== undefined) {
      return [...argv.slice(0, posIdx), ...argv.slice(posIdx + 1)];
    }
  }
  return null;
}

const WAIT_EXTEND_SUBCOMMANDS = new Set(['extend', 'renew']);

export function extractExtendSubcommandArgs(argv: string[]): string[] | null {
  const ddIdx = argv.indexOf('--');
  const head = ddIdx === -1 ? argv : argv.slice(0, ddIdx);
  const pre = parseCliArgs(head, { booleanFlags: WAIT_PRE_PARSE_BOOL_FLAGS });
  const firstPos = pre.positionals[0];
  if (firstPos && WAIT_EXTEND_SUBCOMMANDS.has(firstPos)) {
    const posIdx = pre.positionalIndices[0];
    if (posIdx !== undefined) {
      return [...argv.slice(0, posIdx), ...argv.slice(posIdx + 1)];
    }
  }
  return null;
}

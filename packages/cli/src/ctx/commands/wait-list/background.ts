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

const BG_LIST_FLAGS = new Set(['help', 'json', 'actor', 'all']);
const BG_STATUS_FLAGS = new Set(['help', 'json']);
const BG_EXTEND_FLAGS = new Set(['help', 'json', 'by']);

async function isLiveIpcEndpoint(candidatePath: string): Promise<boolean> {
  if (isWindowsNamedPipe(candidatePath)) {
    const pipeAddr = normalizeWindowsNamedPipe(candidatePath);
    return (await probeUnixSocket(pipeAddr, 500)) === 'connected';
  }
  try {
    assertRuntimeResource(candidatePath, 'socket', 'client');
    return fs.statSync(candidatePath).isSocket();
  } catch {
    return false;
  }
}

async function resolveActiveProxySocket(ctxEnv: CtxEnv): Promise<string | null> {
  const rawProxySock =
    ctxEnv.rawEnv.LEAF_CTX_PROXY_SOCK?.trim() || ctxEnv.rawEnv.LEAF_BG_PROXY_SOCK?.trim();
  if (!rawProxySock) return null;

  const resolved = resolveIpcEndpoint({
    explicit: rawProxySock,
    dataDir: path.dirname(ctxEnv.stateDbPath),
    role: 'ctx-proxy',
    cwd: ctxEnv.cwd,
  }).address;
  return (await isLiveIpcEndpoint(resolved)) ? resolved : null;
}

async function resolveHostExecdSocket(ctxEnv: CtxEnv): Promise<string> {
  const hadExplicitProxy = Boolean(
    ctxEnv.rawEnv.LEAF_CTX_PROXY_SOCK?.trim() || ctxEnv.rawEnv.LEAF_BG_PROXY_SOCK?.trim(),
  );
  const dataDir = path.dirname(ctxEnv.stateDbPath);
  const explicit = ctxEnv.rawEnv.LEAF_EXECD_SOCK?.trim();
  if (explicit) {
    const resolvedExplicit = isWindowsNamedPipe(explicit)
      ? normalizeWindowsNamedPipe(explicit)
      : path.resolve(ctxEnv.cwd, explicit);
    if (!hadExplicitProxy || (await isLiveIpcEndpoint(resolvedExplicit))) {
      return resolvedExplicit;
    }
  }
  const defaultResolved = resolveIpcEndpoint({
    dataDir,
    role: 'execd',
    cwd: ctxEnv.cwd,
  }).address;
  if (await isLiveIpcEndpoint(defaultResolved)) return defaultResolved;
  const siblingSock = path.join(dataDir, 'execd.sock');
  if (siblingSock !== defaultResolved && (await isLiveIpcEndpoint(siblingSock))) return siblingSock;
  const { DEFAULT_EXECD_SOCKET_PATH } = await import('../wait-list-execd.ts');
  if (await isLiveIpcEndpoint(DEFAULT_EXECD_SOCKET_PATH)) return DEFAULT_EXECD_SOCKET_PATH;
  throw new Error(
    'Background task commands require LEAF_CTX_PROXY_SOCK or LEAF_EXECD_SOCK (leaf-execd socket is not configured)',
  );
}

/**
 * Authoritative host caller role lookup (`B2.3`):
 * Queries `state.db` FIRST whenever `state.db` exists on disk, ignoring any spoofed
 * `LEAF_ACTOR_KIND` env var. Falls back to `LEAF_ACTOR_KIND` ONLY when `state.db` does not exist.
 */
function resolveHostCallerActorKind(ctxEnv: CtxEnv): string {
  assertRuntimeResource(ctxEnv.stateDbPath, 'db', 'client');
  if (fs.existsSync(ctxEnv.stateDbPath)) {
    try {
      const row = withReadOnlyDb(ctxEnv, (db) =>
        db
          .prepare('SELECT kind, project_id, parent_id FROM actors WHERE id = ?')
          .get(ctxEnv.actorId) as
          | { kind?: string | null; project_id?: string | null; parent_id?: string | null }
          | undefined,
      );
      if (row) {
        const dbKind = typeof row.kind === 'string' ? row.kind.trim().toLowerCase() : '';
        return dbKind || 'worker';
      }
      return ctxEnv.actorId === 'root' ? 'root' : 'worker';
    } catch {
      return ctxEnv.actorId === 'root' ? 'root' : 'worker';
    }
  }
  const envKind = ctxEnv.rawEnv.LEAF_ACTOR_KIND?.trim().toLowerCase();
  if (envKind) return envKind;
  return ctxEnv.actorId === 'root' ? 'root' : 'worker';
}

async function withProxyRpc<T>(
  proxySocketPath: string,
  payload: Record<string, unknown> & { op: string },
): Promise<T> {
  const client = new KernelClient(proxySocketPath, { authToken: null });
  await client.connect();
  try {
    return await client.request<T>(payload as Record<string, unknown> & { op: KernelRequest['op'] });
  } finally {
    await client.close();
  }
}

async function callBgBackend<T>(
  ctxEnv: CtxEnv,
  proxyPayload: Record<string, unknown> & { op: 'bg.list' | 'bg.status' | 'bg.extend' | 'bg.kill' },
  execdFn: (
    client: ReturnType<(typeof import('../wait-list-execd.ts'))['createExecdClient']>,
    callerActorId: string,
    callerActorKind: string,
    rootToken: string | undefined,
  ) => Promise<T>,
): Promise<T> {
  const proxySock = await resolveActiveProxySocket(ctxEnv);
  if (proxySock) {
    return withProxyRpc<T>(proxySock, proxyPayload);
  }
  const execdSock = await resolveHostExecdSocket(ctxEnv);
  const callerActorId = ctxEnv.actorId;
  const callerActorKind = resolveHostCallerActorKind(ctxEnv);
  const rootToken = ctxEnv.rawEnv.LEAF_ROOT_TOKEN?.trim() || undefined;
  const { createExecdClient } = await import('../wait-list-execd.ts');
  const client = createExecdClient({ socketPath: execdSock, env: ctxEnv.rawEnv });
  try {
    return await execdFn(client, callerActorId, callerActorKind, rootToken);
  } finally {
    await client.close();
  }
}

async function formatBgStatusReport(s: BackgroundTaskSnapshot): Promise<string> {
  const { formatDurationHuman } = await import('../wait-list-execd.ts');
  const lines = [
    `${s.taskId} [${s.status}] actor=${s.actorId} pid=${s.pid ?? '-'}`,
    `command: ${s.command}`,
    `cwd: ${s.cwd}`,
    `elapsed: ${formatDurationHuman(s.elapsedMs)} (startedAt=${s.startedAt}${s.finishedAt !== null ? `, finishedAt=${s.finishedAt}` : ''})`,
    `deadline: notifyAt=${s.notifyAt} (notifyAfter=${formatDurationHuman(s.notifyAfterMs)}, renewals=${s.renewalCount})`,
  ];
  if (s.finishedAt !== null || s.exitCode !== null || s.signal !== null) {
    lines.push(`exit: exitCode=${s.exitCode ?? 'null'} signal=${s.signal ?? 'null'}`);
  }
  if (s.stdoutTail.length > 0) {
    lines.push(
      `stdout tail (${s.stdoutBytes}B${s.outputTruncated ? ', truncated' : ''}):\n${s.stdoutTail.replace(/\n$/, '')}`,
    );
  }
  if (s.stderrTail.length > 0) {
    lines.push(
      `stderr tail (${s.stderrBytes}B${s.outputTruncated ? ', truncated' : ''}):\n${s.stderrTail.replace(/\n$/, '')}`,
    );
  }
  return lines.join('\n');
}

export async function killBgTask(
  taskId: string,
  reason: string | undefined,
  ctxEnv: CtxEnv,
): Promise<BackgroundTaskSnapshot> {
  return callBgBackend(
    ctxEnv,
    { op: 'bg.kill', taskId, ...(reason ? { reason } : {}) },
    (client, callerActorId, callerActorKind, rootToken) =>
      client.bgKill({
        taskId,
        ...(reason ? { reason } : {}),
        callerActorId,
        callerActorKind,
        ...(rootToken ? { rootToken } : {}),
      }),
  );
}

export async function cmdBgList(argv: string[], ctxEnv: CtxEnv): Promise<number> {
  const parsed = parseCliArgs(argv, { booleanFlags: ['all'] });
  if (getBoolFlag(parsed, 'help')) {
    process.stdout.write('Usage: ctx ps --bg [--actor ID] [--all] [--json]\n');
    return 0;
  }
  assertAllowedFlags(parsed, BG_LIST_FLAGS, 'ctx ps --bg', 'Usage: ctx ps --bg [--actor ID] [--all] [--json]');
  if (parsed.positionals.length > 0) {
    throw new Error(`Unexpected argument ${JSON.stringify(parsed.positionals[0])} for "ctx ps --bg".`);
  }
  const asJson = getBoolFlag(parsed, 'json');
  const actorFilter = requireOptionalStringFlag(parsed, ['actor'], '--actor');
  const showAll = getBoolFlag(parsed, 'all');

  const data = await callBgBackend(
    ctxEnv,
    {
      op: 'bg.list',
      ...(actorFilter ? { actorId: actorFilter } : {}),
      ...(showAll ? { all: true } : {}),
    },
    (client, callerActorId, callerActorKind, rootToken) =>
      client.bgList({
        callerActorId,
        callerActorKind,
        ...(rootToken ? { rootToken } : {}),
        ...(actorFilter ? { actorId: actorFilter } : {}),
        all: showAll,
      }),
  );

  if (asJson) {
    writeOutput(data, true);
    return 0;
  }
  if (data.tasks.length === 0) {
    writeOutput(data, false, '(no background tasks)');
    return 0;
  }
  const { formatDurationHuman, summarizeCommand } = await import('../wait-list-execd.ts');
  const lines = data.tasks.map(
    (t) =>
      `${t.taskId}\t${t.status}\tactor=${t.actorId}\tpid=${t.pid ?? '-'}\telapsed=${formatDurationHuman(t.elapsedMs)}\trenewals=${t.renewalCount}\tcmd=${summarizeCommand(t.command, 80)}`,
  );
  writeOutput(data, false, lines.join('\n'));
  return 0;
}

export async function cmdBgStatus(argv: string[], ctxEnv: CtxEnv): Promise<number> {
  const parsed = parseCliArgs(argv);
  if (getBoolFlag(parsed, 'help')) {
    process.stdout.write('Usage: ctx show <bgTaskId> [--json]\n');
    return 0;
  }
  assertAllowedFlags(parsed, BG_STATUS_FLAGS, 'ctx show', 'Usage: ctx show <bgTaskId> [--json]');
  const asJson = getBoolFlag(parsed, 'json');
  const taskId = parsed.positionals[0]?.trim();
  if (!taskId) {
    throw new Error('Usage: ctx show <bgTaskId> [--json]');
  }
  if (parsed.positionals.length > 1) {
    throw new Error(`Unexpected extra argument ${JSON.stringify(parsed.positionals[1])} for "ctx show".`);
  }
  const snapshot = await callBgBackend(
    ctxEnv,
    { op: 'bg.status', taskId },
    (client, callerActorId, callerActorKind, rootToken) =>
      client.bgStatus({ taskId, callerActorId, callerActorKind, ...(rootToken ? { rootToken } : {}) }),
  );
  writeOutput(snapshot, asJson, await formatBgStatusReport(snapshot));
  return 0;
}

export async function cmdBgExtend(argv: string[], ctxEnv: CtxEnv): Promise<number> {
  const parsed = parseCliArgs(argv);
  if (getBoolFlag(parsed, 'help')) {
    process.stdout.write('Usage: ctx wait extend <taskId> [--by 15m] [--json]\n');
    return 0;
  }
  assertAllowedFlags(parsed, BG_EXTEND_FLAGS, 'ctx wait extend', 'Usage: ctx wait extend <taskId> [--by 15m] [--json]');
  const asJson = getBoolFlag(parsed, 'json');
  const taskId = parsed.positionals[0]?.trim();
  if (!taskId) {
    throw new Error('Usage: ctx wait extend <taskId> [--by 15m] [--json]');
  }
  const byFlag = requireOptionalStringFlag(parsed, ['by'], '--by');
  if (byFlag !== undefined && parsed.positionals.length > 1) {
    throw new Error(
      `Cannot combine --by with positional duration ${JSON.stringify(parsed.positionals[1])} on "ctx wait extend".`,
    );
  }
  if (parsed.positionals.length > 2) {
    throw new Error(`Unexpected extra argument ${JSON.stringify(parsed.positionals[2])} for "ctx wait extend".`);
  }
  const by = byFlag ?? parsed.positionals[1]?.trim() ?? '15m';
  const snapshot = await callBgBackend(
    ctxEnv,
    { op: 'bg.extend', taskId, by },
    (client, callerActorId, callerActorKind, rootToken) =>
      client.bgExtend({ taskId, by, callerActorId, callerActorKind, ...(rootToken ? { rootToken } : {}) }),
  );
  writeOutput(
    snapshot,
    asJson,
    `${snapshot.taskId} status=${snapshot.status} notifyAt=${snapshot.notifyAt} (renewals=${snapshot.renewalCount})`,
  );
  return 0;
}

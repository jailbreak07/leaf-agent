// Bounded, fail-explicit query for live `execd` background commands owned by an actor.
// Kept outside `world-snapshot.ts` so `<world>` formatting stays pure synchronous & zero-wall-clock.

import { createExecdClient, type ExecdClient } from '../../execd/src/index.ts';
import { mintRootToken } from '../../kernel/src/protocol/root-policy.ts';
import { isAuthorizedForRootToken } from './harness-child-env.ts';
import type { ActorRecord } from './store-ro.ts';
import type { WorldBackgroundCommandItem, WorldBackgroundCommandsState } from './world-snapshot.ts';

export type ExecdBgListClient = Pick<ExecdClient, 'bgList'>;

export interface QueryActorBackgroundCommandsOptions {
  actor: Pick<ActorRecord, 'id' | 'kind'>;
  execdClient?: ExecdBgListClient | null;
  delegateExecutor?: unknown;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

const DEFAULT_BG_QUERY_TIMEOUT_MS = 1_500;

function hasBgListMethod(candidate: unknown): candidate is ExecdBgListClient {
  return Boolean(
    candidate &&
      typeof candidate === 'object' &&
      typeof (candidate as Partial<ExecdClient>).bgList === 'function',
  );
}

export function resolveExecdBgListClient(opts: {
  execdClient?: ExecdBgListClient | null;
  delegateExecutor?: unknown;
}): ExecdBgListClient | null {
  if (hasBgListMethod(opts.execdClient)) return opts.execdClient;
  if (hasBgListMethod(opts.delegateExecutor)) return opts.delegateExecutor;
  return null;
}

/**
 * Queries live `execd` background commands for `actor.id`.
 * - Returns `undefined` when execd is not configured (neither client nor `LEAF_EXECD_SOCK`).
 * - Returns `{ status: 'ok', tasks }` when query succeeds.
 * - Returns `{ status: 'unavailable', reason }` on any transport/auth/timeout error (never silently swallowed).
 */
export async function queryActorLiveBackgroundCommands(
  opts: QueryActorBackgroundCommandsOptions,
): Promise<WorldBackgroundCommandsState | undefined> {
  const env = opts.env ?? {};
  const borrowedClient = resolveExecdBgListClient(opts);
  const execdSock = env.LEAF_EXECD_SOCK?.trim() || '';
  if (!borrowedClient && !execdSock) {
    return undefined;
  }

  const timeoutMs = Math.max(100, Math.min(10_000, opts.timeoutMs ?? DEFAULT_BG_QUERY_TIMEOUT_MS));
  const rootSecret = env.LEAF_ROOT_TOKEN_SECRET?.trim() || '';
  const kindNorm = typeof opts.actor.kind === 'string' ? opts.actor.kind.trim().toLowerCase() : '';
  const canMintRootToken =
    Boolean(rootSecret) &&
    (kindNorm === 'root') &&
    isAuthorizedForRootToken(opts.actor.id, opts.actor.kind, env);
  const rootToken = canMintRootToken ? mintRootToken(opts.actor.id, rootSecret) : undefined;

  let tempClient: ExecdClient | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const client =
      borrowedClient ??
      (tempClient = createExecdClient({
        socketPath: execdSock,
        authToken: env.LEAF_EXECD_AUTH_TOKEN,
        defaultTimeoutMs: timeoutMs,
        env,
      }));

    const queryPromise = client.bgList({
      callerActorId: opts.actor.id,
      callerActorKind: opts.actor.kind,
      ...(rootToken ? { rootToken } : {}),
      actorId: opts.actor.id,
      all: false,
    });
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`bg.list timed out after ${timeoutMs}ms`)), timeoutMs);
      timer.unref?.();
    });
    const result = await Promise.race([queryPromise, timeoutPromise]);
    if (!result || !Array.isArray(result.tasks)) {
      return { status: 'unavailable', reason: 'invalid_bg_list_response' };
    }
    const tasks: WorldBackgroundCommandItem[] = result.tasks.map((t) => ({
      taskId: t.taskId,
      status: t.status,
      command: t.command,
      startedAt: t.startedAt,
      finishedAt: t.finishedAt,
      actorId: t.actorId,
    }));
    return { status: 'ok', tasks };
  } catch (err) {
    return {
      status: 'unavailable',
      reason: err instanceof Error ? err.message : String(err),
    };
  } finally {
    if (timer) clearTimeout(timer);
    if (tempClient) {
      await tempClient.close().catch(() => {});
    }
  }
}

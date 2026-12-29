#!/usr/bin/env node
// Leaf Agent Release Handshake Gate:
// Dispatches 1 real zero-tool live conversation turn via `__leaf_release_canary__` using the
// production root coordinator's Pro model, expecting `"嗨呀"` within 60 seconds, completely
// invisible to user chat.
//
// Exit codes:
//   0 - verified (outcome_class='ok', tool_calls_count=0, reply matches, SHA matches)
//   2 - local_fault (local error, tool call attempted, non-matching reply, or runner failed to claim)
//   3 - inconclusive_upstream (upstream_fault like 429/503, or 60s timeout while actively waiting on upstream)

import fs from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import type {
  ActorRecord,
  ReleaseTurnOutcomeQueryResult,
  ReleaseTurnOutcomeRecord,
} from '../packages/kernel/src/protocol/types.ts';
import {
  RELEASE_CANARY_ACTOR_ID,
  resolveCurrentReleaseSha,
} from '../packages/platform/src/index.ts';
import { BoundaryClient } from '../packages/runner/src/boundary-client.ts';

export const DEFAULT_HANDSHAKE_TIMEOUT_MS = 60_000;
export const DEFAULT_HANDSHAKE_RPC_TIMEOUT_MS = 10_000;
export const DEFAULT_HANDSHAKE_CLEANUP_TIMEOUT_MS = 2_500;
export const DEFAULT_HANDSHAKE_MATCH = '嗨呀';
export const HANDSHAKE_PROMPT = '系统上线验活：严禁调用任何工具，请直接只回复“嗨呀”两个字。';
export const DEFAULT_KERNEL_SOCK = '/run/leaf/kernel.sock';

export interface ReleaseHandshakeOptions {
  readonly kernelSock: string;
  readonly expectSha: string;
  readonly timeoutMs: number;
  readonly match: string;
  readonly json: boolean;
  readonly pollIntervalMs?: number;
  readonly rpcTimeoutMs?: number;
}

export type ReleaseHandshakeVerdict = 'verified' | 'local_fault' | 'inconclusive_upstream';

export interface ReleaseHandshakeReceipt {
  readonly ok: boolean;
  readonly verdict: ReleaseHandshakeVerdict;
  readonly exitCode: 0 | 2 | 3;
  readonly releaseSha: string;
  readonly expectSha: string;
  readonly model: string | null;
  readonly durationMs: number;
  readonly replyExcerpt: string | null;
  readonly toolCallsCount: number;
  readonly outcomeClass: string | null;
  readonly failureKind: string | null;
  readonly reason?: string;
}

export function parseHandshakeArgs(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): ReleaseHandshakeOptions {
  let kernelSock = env.LEAF_KERNEL_SOCK?.trim() || DEFAULT_KERNEL_SOCK;
  let expectSha = resolveCurrentReleaseSha(env);
  let timeoutMs = DEFAULT_HANDSHAKE_TIMEOUT_MS;
  let match = DEFAULT_HANDSHAKE_MATCH;
  let json = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    const next = (): string => {
      i += 1;
      if (i >= argv.length) throw new Error(`Missing value for ${arg}`);
      return argv[i]!;
    };
    switch (arg) {
      case '--kernel-sock':
        kernelSock = next();
        break;
      case '--expect-sha':
        expectSha = next().trim();
        break;
      case '--timeout-ms': {
        const parsed = Number(next());
        if (!Number.isFinite(parsed) || parsed <= 0) {
          throw new Error(`Invalid --timeout-ms value: expected positive number`);
        }
        timeoutMs = Math.floor(parsed);
        break;
      }
      case '--match':
        match = next();
        break;
      case '--json':
        json = true;
        break;
      case '-h':
      case '--help':
        process.stdout.write(
          'Usage: release-handshake.ts [--kernel-sock PATH] [--expect-sha SHA] [--timeout-ms MS] [--match SUBSTR] [--json]\n',
        );
        process.exit(0);
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return { kernelSock, expectSha, timeoutMs, match, json };
}

function selectRootModel(actors: readonly ActorRecord[]): string | null {
  const nonClosedRoots = actors.filter(
    (a) => a.kind === 'root' && a.status !== 'closed' && a.status !== 'killed' && a.status !== 'exited',
  );
  const agent1 = nonClosedRoots.find((a) => a.id === 'agent1') ?? actors.find((a) => a.id === 'agent1');
  const chosen = agent1 ?? nonClosedRoots[0] ?? actors.find((a) => a.kind === 'root');
  return chosen?.model?.trim() || null;
}

export function evaluateHandshakeOutcome(
  outcome: ReleaseTurnOutcomeRecord,
  opts: { expectSha: string; match: string; model: string | null; durationMs: number },
): ReleaseHandshakeReceipt {
  const base = {
    releaseSha: outcome.releaseSha,
    expectSha: opts.expectSha,
    model: opts.model,
    durationMs: opts.durationMs,
    replyExcerpt: outcome.replyExcerpt,
    toolCallsCount: outcome.toolCallsCount,
    outcomeClass: outcome.outcomeClass,
    failureKind: outcome.failureKind,
  };

  if (outcome.outcomeClass === 'upstream_fault') {
    return {
      ...base,
      ok: false,
      verdict: 'inconclusive_upstream',
      exitCode: 3,
      reason: outcome.failureKind ?? 'upstream_fault',
    };
  }

  if (outcome.outcomeClass !== 'ok') {
    return {
      ...base,
      ok: false,
      verdict: 'local_fault',
      exitCode: 2,
      reason: outcome.failureKind ?? outcome.outcomeClass,
    };
  }

  if (outcome.toolCallsCount > 0) {
    return {
      ...base,
      ok: false,
      verdict: 'local_fault',
      exitCode: 2,
      reason: `tool_calls_count=${outcome.toolCallsCount} (expected 0)`,
    };
  }

  if (opts.expectSha && opts.expectSha !== 'dev' && outcome.releaseSha !== opts.expectSha) {
    return {
      ...base,
      ok: false,
      verdict: 'local_fault',
      exitCode: 2,
      reason: `release_sha mismatch: expected "${opts.expectSha}", got "${outcome.releaseSha}"`,
    };
  }

  const reply = outcome.replyExcerpt ?? '';
  if (opts.match && !reply.includes(opts.match)) {
    return {
      ...base,
      ok: false,
      verdict: 'local_fault',
      exitCode: 2,
      reason: `reply_excerpt did not include "${opts.match}" (got: ${JSON.stringify(reply.slice(0, 120))})`,
    };
  }

  return {
    ...base,
    ok: true,
    verdict: 'verified',
    exitCode: 0,
  };
}

function withHardTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  const ms = Math.max(1, Math.floor(timeoutMs));
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${ms}ms`));
    }, ms);
    timer.unref?.();
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

export async function runReleaseHandshake(
  opts: ReleaseHandshakeOptions,
): Promise<ReleaseHandshakeReceipt> {
  const startMs = Date.now();
  const deadline = startMs + opts.timeoutMs;
  const pollMs = Math.max(25, opts.pollIntervalMs ?? 200);
  const maxRpcMs = Math.max(250, opts.rpcTimeoutMs ?? Math.min(DEFAULT_HANDSHAKE_RPC_TIMEOUT_MS, opts.timeoutMs));
  const rpcBudgetMs = () => Math.max(200, Math.min(maxRpcMs, deadline - Date.now()));
  const client = new BoundaryClient(opts.kernelSock);
  let postedInboxSeq: number | null = null;
  let rootModel: string | null = null;
  let canaryUpsertAttempted = false;
  let inboxPostAttempted = false;

  try {
    await withHardTimeout(client.connect(), rpcBudgetMs(), 'kernel.connect');

    // 1. Resolve production Pro model from root coordinator actor (agent1 or kind='root')
    const listed = await withHardTimeout(
      client.request<{ actors: ActorRecord[] }>(
        {
          op: 'actor.list',
          filter: { kind: 'root' },
        },
        { timeoutMs: rpcBudgetMs() },
      ),
      rpcBudgetMs(),
      'actor.list',
    );
    rootModel = selectRootModel(listed?.actors ?? []);

    // 2. Upsert isolated invisible canary worker with the exact root Pro model
    canaryUpsertAttempted = true;
    await withHardTimeout(
      client.upsertActor({
        id: RELEASE_CANARY_ACTOR_ID,
        kind: 'worker',
        name: 'Release Handshake Canary',
        model: rootModel,
        workDir: '/tmp',
        status: 'idle',
      }),
      rpcBudgetMs(),
      'actor.upsert',
    );

    // 3. Post zero-tool handshake prompt
    inboxPostAttempted = true;
    const postInboxPromise = client.postInbox({
      targetActorId: RELEASE_CANARY_ACTOR_ID,
      senderId: 'system',
      kind: 'message',
      readUrgency: 'now',
      payload: {
        text: HANDSHAKE_PROMPT,
        isReleaseHandshake: true,
      },
    });
    postInboxPromise
      .then((res) => {
        postedInboxSeq = res.inboxSeq;
      })
      .catch(() => {});
    const postRes = await withHardTimeout(
      postInboxPromise,
      rpcBudgetMs(),
      'inbox.post',
    );
    postedInboxSeq = postRes.inboxSeq;

    // 4. Wait for settled handshake outcome via kernel.sock
    let sawRunningOrActive = false;

    while (Date.now() < deadline) {
      let queried: ReleaseTurnOutcomeQueryResult;
      try {
        queried = await withHardTimeout(
          client.queryReleaseTurnOutcomes({
            actorId: RELEASE_CANARY_ACTOR_ID,
            isHandshake: true,
            sinceMs: startMs,
            limit: 10,
          }),
          rpcBudgetMs(),
          'release.query_turn_outcomes',
        );
      } catch (pollErr) {
        const msg = pollErr instanceof Error ? pollErr.message : String(pollErr);
        const isTimeout = /timed out|timeout/i.test(msg);
        if (isTimeout || Date.now() >= deadline) {
          const remainingAfterErr = deadline - Date.now();
          if (remainingAfterErr <= 0) break;
          await delay(Math.min(pollMs, remainingAfterErr));
          continue;
        }
        throw pollErr;
      }
      const matched = queried.rows.find((row) => row.settledAt >= startMs);
      if (matched) {
        return evaluateHandshakeOutcome(matched, {
          expectSha: opts.expectSha,
          match: opts.match,
          model: rootModel,
          durationMs: Date.now() - startMs,
        });
      }

      if (!sawRunningOrActive) {
        try {
          const canaryActor = await withHardTimeout(
            client.request<ActorRecord | null>({
              op: 'actor.get',
              actorId: RELEASE_CANARY_ACTOR_ID,
            }),
            rpcBudgetMs(),
            'actor.get',
          );
          if (canaryActor?.status === 'running') {
            sawRunningOrActive = true;
          }
        } catch {
          // Best-effort liveness observation
        }
      }

      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await delay(Math.min(pollMs, remaining));
    }

    // Final check right at deadline before declaring timeout
    const finalQuery = await withHardTimeout(
      client.queryReleaseTurnOutcomes({
        actorId: RELEASE_CANARY_ACTOR_ID,
        isHandshake: true,
        sinceMs: startMs,
        limit: 10,
      }),
      Math.min(2_000, maxRpcMs),
      'release.query_turn_outcomes(final)',
    ).catch(() => null);
    const finalMatch = finalQuery?.rows.find((row) => row.settledAt >= startMs);
    if (finalMatch) {
      return evaluateHandshakeOutcome(finalMatch, {
        expectSha: opts.expectSha,
        match: opts.match,
        model: rootModel,
        durationMs: Date.now() - startMs,
      });
    }

    // Check whether runner is currently executing the turn (active on upstream) vs failed to claim
    let currentlyActive = sawRunningOrActive;
    try {
      const canaryActor = await withHardTimeout(
        client.request<ActorRecord | null>({
          op: 'actor.get',
          actorId: RELEASE_CANARY_ACTOR_ID,
        }),
        Math.min(2_000, maxRpcMs),
        'actor.get(final)',
      );
      if (canaryActor?.status === 'running') currentlyActive = true;
    } catch {
      // ignore
    }

    const durationMs = Date.now() - startMs;
    if (currentlyActive) {
      return {
        ok: false,
        verdict: 'inconclusive_upstream',
        exitCode: 3,
        releaseSha: opts.expectSha,
        expectSha: opts.expectSha,
        model: rootModel,
        durationMs,
        replyExcerpt: null,
        toolCallsCount: 0,
        outcomeClass: null,
        failureKind: 'timeout_upstream_waiting',
        reason: `handshake timed out after ${opts.timeoutMs}ms while turn was actively waiting on upstream`,
      };
    }

    return {
      ok: false,
      verdict: 'local_fault',
      exitCode: 2,
      releaseSha: opts.expectSha,
      expectSha: opts.expectSha,
      model: rootModel,
      durationMs,
      replyExcerpt: null,
      toolCallsCount: 0,
      outcomeClass: null,
      failureKind: 'timeout_not_claimed',
      reason: `handshake timed out after ${opts.timeoutMs}ms without runner claiming or settling the turn`,
    };
  } catch (err) {
    return {
      ok: false,
      verdict: 'local_fault',
      exitCode: 2,
      releaseSha: opts.expectSha,
      expectSha: opts.expectSha,
      model: rootModel,
      durationMs: Date.now() - startMs,
      replyExcerpt: null,
      toolCallsCount: 0,
      outcomeClass: null,
      failureKind: 'handshake_rpc_error',
      reason: err instanceof Error ? err.message : String(err),
    };
  } finally {
    const cleanupMs = Math.min(DEFAULT_HANDSHAKE_CLEANUP_TIMEOUT_MS, maxRpcMs);
    if (canaryUpsertAttempted) {
      await withHardTimeout(
        client.interruptActor(RELEASE_CANARY_ACTOR_ID, 'handshake_cleanup'),
        cleanupMs,
        'actor.interrupt(cleanup)',
      ).catch(() => {});
    }
    if (inboxPostAttempted) {
      if (postedInboxSeq !== null) {
        await withHardTimeout(
          client.request({
            op: 'inbox.drain',
            seqs: [postedInboxSeq],
            ownerActorId: RELEASE_CANARY_ACTOR_ID,
          }),
          cleanupMs,
          'inbox.drain(cleanup)',
        ).catch(() => {});
      } else {
        // Best-effort drain when `inbox.post` timed out before returning `inboxSeq`
        // (kernel may still have committed the row).
        const cleanupTurnId = `handshake-cleanup-${Date.now()}`;
        const acq = await withHardTimeout(
          client.request<{ ok?: boolean; leaseEpoch?: number; claimedInboxSeqs?: number[] }>({
            op: 'turn.acquire',
            actorId: RELEASE_CANARY_ACTOR_ID,
            turnId: cleanupTurnId,
          }),
          cleanupMs,
          'turn.acquire(cleanup)',
        ).catch(() => null);
        if (acq?.ok) {
          try {
            const seqs = Array.isArray(acq.claimedInboxSeqs) ? acq.claimedInboxSeqs : [];
            if (seqs.length > 0) {
              await withHardTimeout(
                client.request({
                  op: 'inbox.drain',
                  seqs,
                  ownerActorId: RELEASE_CANARY_ACTOR_ID,
                }),
                cleanupMs,
                'inbox.drain(cleanup)',
              ).catch(() => {});
            }
          } finally {
            await withHardTimeout(
              client.request({
                op: 'turn.release',
                actorId: RELEASE_CANARY_ACTOR_ID,
                turnId: cleanupTurnId,
                leaseEpoch: acq.leaseEpoch,
                outcome: 'interrupted',
                failureReason: 'handshake_cleanup',
              }),
              cleanupMs,
              'turn.release(cleanup)',
            ).catch(() => {});
          }
        }
      }
    }
    if (canaryUpsertAttempted) {
      await withHardTimeout(
        client.request({
          op: 'actor.patch',
          actorId: RELEASE_CANARY_ACTOR_ID,
          patch: { status: 'closed' },
        }),
        cleanupMs,
        'actor.patch(cleanup)',
      ).catch(() => {});
    }
    await withHardTimeout(client.close(), cleanupMs, 'kernel.close(cleanup)').catch(() => {});
  }
}

function isDirectEntry(): boolean {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectEntry()) {
  (async () => {
    const opts = parseHandshakeArgs(process.argv.slice(2));
    const hardLimitMs = opts.timeoutMs + 15_000;
    const hardTimer = setTimeout(() => {
      const receipt: ReleaseHandshakeReceipt = {
        ok: false,
        verdict: 'local_fault',
        exitCode: 2,
        releaseSha: opts.expectSha,
        expectSha: opts.expectSha,
        model: null,
        durationMs: hardLimitMs,
        replyExcerpt: null,
        toolCallsCount: 0,
        outcomeClass: null,
        failureKind: 'hard_process_timeout',
        reason: `release-handshake process exceeded hard timeout (${hardLimitMs}ms)`,
      };
      if (opts.json) {
        process.stdout.write(`${JSON.stringify(receipt)}\n`);
      } else {
        process.stderr.write(`[release-handshake] FAIL verdict=local_fault reason=${receipt.reason}\n`);
      }
      process.exit(2);
    }, hardLimitMs);
    hardTimer.unref?.();
    try {
      const receipt = await runReleaseHandshake(opts);
      clearTimeout(hardTimer);
      if (opts.json) {
        process.stdout.write(`${JSON.stringify(receipt)}\n`);
      } else {
        const statusTag = receipt.ok ? 'PASS' : 'FAIL';
        process.stdout.write(
          `[release-handshake] ${statusTag} verdict=${receipt.verdict} sha=${receipt.releaseSha} duration=${receipt.durationMs}ms` +
            `${receipt.replyExcerpt ? ` reply=${JSON.stringify(receipt.replyExcerpt.slice(0, 80))}` : ''}` +
            `${receipt.reason ? ` reason=${receipt.reason}` : ''}\n`,
        );
      }
      process.exit(receipt.exitCode);
    } finally {
      clearTimeout(hardTimer);
    }
  })().catch((err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`release-handshake error: ${msg}\n`);
    process.exit(2);
  });
}

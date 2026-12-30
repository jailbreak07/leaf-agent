import type { RunnerToolExecutor } from '../src/runner-loop.ts';
// Execution lease fencing & MVCC compact snapshot adversarial tests (Runner):
// 1. Late interrupt carrying stale (turnId, oldEpoch) or old turnId is ignored by active turn; matching (turnId, activeEpoch) interrupts cleanly
// 2. RuntimeRegistry atomic lease.settle(outcome) + monotonic healthGeneration prevents same-ms stale-clear and release-before-quarantine races
// 3. Mid-turn compact concurrent with model call: stale generation detected against pre-request snapshot -> NOT blindly appended into new compact generation; context + FrozenHead rehydrated & model re-invoked on new generation (and double-compact isolates cleanly)

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { runnerChildEnv } from './runner-child-env.ts';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { Worker } from 'node:worker_threads';
import { createExecdClient } from '../../execd/src/index.ts';
import { PersistentCtxProxyForwarder } from '../../execd/src/delegate/ctx-proxy-forwarder.ts';
import { createHarnessSession, HarnessDriverRegistry, type HarnessCapabilities, type HarnessDriver, type HarnessSessionSpi, type RawRecord } from '../../harness/src/index.ts';
import { KernelClient, KernelServer, openKernelDb, type AcquireTurnResult } from '../../kernel/src/index.ts';
import { RELEASE_CANARY_ACTOR_ID } from '../../platform/src/index.ts';
import {
  BoundaryClient,
  BoundaryStale,
  createActorToolExecutor,
  createHostTurnExecutor,
  PersistentWorkerLifecycleManager,
  ProtocolError,
  ReadOnlyLocalStore,
  RuntimeRegistry,
  StickyWeightedRendezvousPolicy,
  runTurnLoop,
  type AgyCliProcessExecutor,
  type ModelMessage,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type RuntimeProfile,
} from '../src/index.ts';
import { finishToolCall, startToolCall } from '../src/pi-core/calls.ts';
import { executeAutoCompact } from '../src/pi-core/compact.ts';
import { startRunnerCtxProxy } from '../src/runner-ctx-proxy.ts';
import {
  buildInterruptedTurnRecoveryBanner,
  partitionSeqsByRetryDecision,
  priorRetryFromKernelAcquire,
  resolveTurnRetryPolicy,
} from '../src/turn-retry-policy.ts';
import {
  hasPendingUnconfirmedSpendLedger,
  inspectUnconfirmedSpendLedger,
  readUnconfirmedSpendLedger,
  recordUnconfirmedSpendLedger,
  replayUnconfirmedSpendLedger,
  resolveUnconfirmedSpendLedgerPath,
  setUnconfirmedSpendLedgerFsHooksForTest,
} from '../src/unconfirmed-spend-ledger.ts';
import {
  getSharedClientPendingReleaseCount,
  scheduleSharedClientTurnReleaseRetry,
} from '../src/runner-loop.ts';
import { runDirectHarnessDelegateAttempt } from '../src/harness-turn-executors.ts';
import { DEFAULT_RELEASE_TURN_RPC_TIMEOUT_MS } from '../src/boundary-client.ts';
import { TurnReleaseReconciler } from '../src/turn-release-reconciler.ts';
import { createTurnWatchdog, DEFAULT_TURN_TIMEOUT_POLICY } from '../src/turn-watchdog.ts';
import { createTestExecdDaemon } from './helpers/execd.ts';
import { makeTmpDir as createTmpDir } from './helpers/tmp.ts';

describe('Execution lease epoch interrupts, atomic RuntimeRegistry lease.settle, and mid-turn compact snapshot consistency', () => {
  const dirs: string[] = [];

  function makeTmpDir(prefix: string): string {
    const dir = createTmpDir(prefix);
    dirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const d of dirs.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it('1. Late interrupt for stale leaseEpoch is ignored by new epoch of the same turnId while matching leaseEpoch interrupts', async () => {
    const tmp = makeTmpDir('leaf-i3710-epoch-int-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sockPath = path.join(tmp, 'kernel.sock');
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, {
      socketPath: sockPath,
      tracesDir,
      groupCommitMs: 2,
      idleSweepIntervalMs: 0,
      walCheckpointIntervalMs: 0,
      casGcIntervalMs: 0,
    });
    await server.start();

    const admin = new KernelClient(sockPath);
    const runnerClient = new BoundaryClient(sockPath);
    await admin.connect();
    await runnerClient.connect();

    try {
      await admin.request({
        op: 'actor.upsert',
        actor: { id: 'w-int-epoch', kind: 'worker', name: 'IntEpoch', status: 'idle', model: 'mock/v1' },
      });
      await admin.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'w-int-epoch',
          senderId: 'user',
          kind: 'message',
          payload: { text: 'process carefully' },
        },
      });

      // Pre-acquire turn-reconn on admin conn -> gets epoch 1; then runTurnLoop re-acquires same turnId -> epoch 2!
      const preAcq = await admin.request<Extract<AcquireTurnResult, { ok: true }>>({
        op: 'turn.acquire',
        actorId: 'w-int-epoch',
        turnId: 'turn-reconn',
      });
      assert.equal(preAcq.ok, true);
      const oldEpoch = preAcq.leaseEpoch;

      let abortedDuringGenerate = false;
      const provider: ModelProvider = {
        kind: 'mock',
        async generate(_req: ModelRequest, signal?: AbortSignal): Promise<ModelResponse> {
          const active = server.scheduler.getActiveTurn('w-int-epoch');
          assert.ok(active, 'turn must be active');
          assert.ok(active!.leaseEpoch > oldEpoch, 'runner must hold a strictly higher leaseEpoch');

          // Inject a stale late interrupt carrying the OLD leaseEpoch on runner's live connection!
          const transport = (server as unknown as {
            transport: { sendNotifyToConn: (connId: string, notify: Record<string, unknown>) => boolean };
          }).transport;
          transport.sendNotifyToConn(active!.ownerConnId, {
            type: 'notify',
            event: 'interrupt',
            actorId: 'w-int-epoch',
            turnId: 'turn-reconn',
            leaseEpoch: oldEpoch,
            reason: 'stale_old_epoch_interrupt',
            payload: {
              actorId: 'w-int-epoch',
              turnId: 'turn-reconn',
              leaseEpoch: oldEpoch,
              reason: 'stale_old_epoch_interrupt',
            },
          });
          // Also inject a stale interrupt for a completely old turnId
          transport.sendNotifyToConn(active!.ownerConnId, {
            type: 'notify',
            event: 'interrupt',
            actorId: 'w-int-epoch',
            turnId: 'turn-ancient',
            leaseEpoch: oldEpoch,
            reason: 'stale_old_turn_interrupt',
            payload: {
              actorId: 'w-int-epoch',
              turnId: 'turn-ancient',
              leaseEpoch: oldEpoch,
              reason: 'stale_old_turn_interrupt',
            },
          });

          await new Promise((r) => setTimeout(r, 40));
          abortedDuringGenerate = Boolean(signal?.aborted);
          return {
            text: 'completed without stale abort',
            toolCalls: [],
            usage: { inputTokens: 12, outputTokens: 8, costCents: 1 },
            stopReason: 'stop',
          };
        },
      };

      const summary = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'w-int-epoch',
        sessionId: 'sess-int-epoch',
        turnId: 'turn-reconn',
        runtimeMode: 'api',
        provider,
        existingClient: runnerClient,
      });

      assert.equal(abortedDuringGenerate, false, 'stale-epoch interrupt MUST NOT abort active turn');
      assert.equal(summary.status, 'completed');
      assert.equal(summary.finalReplyText, 'completed without stale abort');

      // Now verify a matching-epoch interrupt DOES abort cleanly
      await admin.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'w-int-epoch',
          senderId: 'user',
          kind: 'message',
          payload: { text: 'second turn to interrupt' },
        },
      });
      const provider2: ModelProvider = {
        kind: 'mock',
        async generate(_req: ModelRequest, signal?: AbortSignal): Promise<ModelResponse> {
          await admin.request({
            op: 'actor.interrupt',
            actorId: 'w-int-epoch',
            reason: 'user_cancelled_current_epoch',
          });
          await new Promise((r) => setTimeout(r, 40));
          assert.equal(signal?.aborted, true, 'matching-epoch interrupt MUST abort current turn');
          throw new Error('aborted by matching epoch');
        },
      };
      const summary2 = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'w-int-epoch',
        sessionId: 'sess-int-epoch-2',
        turnId: 'turn-current-2',
        runtimeMode: 'api',
        provider: provider2,
        existingClient: runnerClient,
      });
      assert.equal(summary2.status, 'interrupted');
      assert.equal(summary2.reason, 'user_cancelled_current_epoch');
    } finally {
      await runnerClient.close();
      await admin.close();
      await server.close();
      db.close();
    }
  });

  it('2. RuntimeRegistry atomic lease.settle() with monotonic healthGeneration prevents release-before-quarantine and same-ms stale-clear races', () => {
    const tmp = makeTmpDir('leaf-i3710-reg-settle-');
    const seedA = path.join(tmp, 'seed-a');
    const seedB = path.join(tmp, 'seed-b');
    fs.mkdirSync(seedA, { recursive: true });
    fs.mkdirSync(seedB, { recursive: true });

    let fixedClockMs = 1_760_000_500_000;
    const profiles: RuntimeProfile[] = [
      { id: 'agy-1', agentType: 'agy', enabled: true, seedHomeDir: seedA, maxConcurrency: 4, weight: 1 },
      { id: 'agy-2', agentType: 'agy', enabled: true, seedHomeDir: seedB, maxConcurrency: 4, weight: 1 },
    ];
    const registry = new RuntimeRegistry({
      profiles,
      policy: new StickyWeightedRendezvousPolicy(),
      validateIsolation: false,
      now: () => fixedClockMs,
    });

    // Two concurrent turns acquire the SAME slot 'agy-1' via resumable session affinity at the exact same millisecond & healthGeneration=0
    const acqA = registry.acquire({
      agentType: 'agy',
      actorId: 'actor-a',
      priorRuntimeId: 'agy-1',
      priorSessionId: 'sess-a',
      priorLastTurnAtMs: fixedClockMs,
      priorCompacted: false,
      nowMs: fixedClockMs,
    });
    const acqB = registry.acquire({
      agentType: 'agy',
      actorId: 'actor-b',
      priorRuntimeId: 'agy-1',
      priorSessionId: 'sess-b',
      priorLastTurnAtMs: fixedClockMs,
      priorCompacted: false,
      nowMs: fixedClockMs,
    });
    assert.equal(acqA.ok, true);
    assert.equal(acqB.ok, true);
    if (!acqA.ok || !acqB.ok) throw new Error('expected both leases');
    assert.equal(acqA.lease.runtime.id, 'agy-1');
    assert.equal(acqB.lease.runtime.id, 'agy-1');
    assert.equal(acqA.lease.healthGeneration, 0);
    assert.equal(acqB.lease.healthGeneration, 0);

    // Register synchronous onStateChange observer: if 'released' fired BEFORE quarantine took effect,
    // a concurrent acquire inside the listener would grab the dead 'agy-1' slot!
    const acquiredOnRelease: string[] = [];
    const unsubscribe = registry.onStateChange((ev) => {
      if (ev.kind === 'released' && ev.runtimeId === 'agy-1') {
        const probe = registry.acquire({
          agentType: 'agy',
          actorId: 'actor-racer',
          priorRuntimeId: 'agy-1',
          priorSessionId: 'sess-racer',
          priorLastTurnAtMs: fixedClockMs,
          priorCompacted: false,
          nowMs: fixedClockMs,
        });
        if (probe.ok) {
          acquiredOnRelease.push(probe.lease.runtime.id);
          probe.lease.release();
        }
      }
    });

    // Lease B fails auth at the EXACT SAME millisecond (fixedClockMs) -> atomic settle quarantines BEFORE releasing!
    const authRes = acqB.lease.settle({
      kind: 'auth_required',
      reason: 'oauth token expired',
      errorCode: 'AUTH_REQUIRED',
      nowMs: fixedClockMs,
    });
    unsubscribe();

    assert.equal(authRes.kind, 'auth_required');
    assert.equal(authRes.alreadySettled, false);
    assert.equal(acqB.lease.settled, true);
    assert.ok(authRes.healthGeneration >= 1);
    assert.deepEqual(
      acquiredOnRelease,
      ['agy-2'],
      'concurrent acquire inside released listener MUST NOT get dead agy-1 (must failover to agy-2)',
    );

    // Repeat settle() and release() on lease B must be strict no-ops (no double-decrement of inFlight)
    const repeatRes = acqB.lease.settle({ kind: 'success', nowMs: fixedClockMs });
    assert.equal(repeatRes.alreadySettled, true);
    assert.equal(repeatRes.kind, 'auth_required');
    acqB.lease.release();

    // Now Lease A (acquired BEFORE quarantine at the exact same millisecond!) finishes with 'success'.
    // Because leaseA.healthGeneration (0) < authQuarantineGen (1), it MUST NOT clear the auth quarantine!
    const staleSuccess = acqA.lease.settle({ kind: 'success', nowMs: fixedClockMs });
    assert.equal(staleSuccess.kind, 'success');
    assert.equal(staleSuccess.alreadySettled, false);
    if (staleSuccess.kind === 'success') {
      assert.equal(staleSuccess.clearedAuthQuarantine, false, 'stale same-ms success MUST NOT clear newer auth quarantine');
    }

    const snapAfter = registry.getSnapshots('agy', fixedClockMs).find((s) => s.profile.id === 'agy-1')!;
    assert.equal(snapAfter.state, 'auth_required', 'agy-1 must remain quarantined');
    assert.equal(snapAfter.inFlight, 0, 'inFlight must be cleanly 0 with no underflow/leak');

    // Same-millisecond 429 cooldown + stale success check on agy-2
    const acqC = registry.acquire({
      agentType: 'agy',
      actorId: 'actor-c',
      priorRuntimeId: 'agy-2',
      priorSessionId: null,
      priorLastTurnAtMs: null,
      priorCompacted: false,
      nowMs: fixedClockMs,
    });
    const acqD = registry.acquire({
      agentType: 'agy',
      actorId: 'actor-d',
      priorRuntimeId: 'agy-2',
      priorSessionId: null,
      priorLastTurnAtMs: null,
      priorCompacted: false,
      nowMs: fixedClockMs,
    });
    assert.equal(acqC.ok && acqD.ok, true);
    if (!acqC.ok || !acqD.ok) throw new Error('expected agy-2 leases');
    const rl = acqD.lease.settle({ kind: 'rate_limit_429', reason: '429', nowMs: fixedClockMs });
    assert.equal(rl.kind, 'rate_limit_429');
    const staleSuccess429 = acqC.lease.settle({ kind: 'success', nowMs: fixedClockMs });
    assert.equal(staleSuccess429.kind, 'success');
    if (staleSuccess429.kind === 'success') {
      assert.equal(staleSuccess429.clearedCooldown, false, 'stale same-ms success MUST NOT clear newer 429 cooldown');
    }
    const snap2After = registry.getSnapshots('agy', fixedClockMs).find((s) => s.profile.id === 'agy-2')!;
    assert.equal(snap2After.state, 'cooldown');
    assert.equal(snap2After.inFlight, 0);
  });

  it('3. Mid-turn compact concurrent with model call: detects stale generation against pre-request snapshot, rehydrates & re-invokes on new generation without appending old-gen payload', async () => {
    const tmp = makeTmpDir('leaf-i3710-midcall-cmp-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sockPath = path.join(tmp, 'kernel.sock');
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, {
      socketPath: sockPath,
      tracesDir,
      groupCommitMs: 2,
      idleSweepIntervalMs: 0,
      walCheckpointIntervalMs: 0,
      casGcIntervalMs: 0,
    });
    await server.start();

    const kc = new KernelClient(sockPath);
    await kc.connect();

    try {
      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'w-cmp-race', kind: 'root', name: 'CmpRace', status: 'idle', model: 'mock/v1' },
      });
      await kc.request({
        op: 'note.create',
        note: { actorId: 'w-cmp-race', id: 'old-note-1', content: 'OLD_GEN_0_CONTEXT_SENTINEL' },
      });
      await kc.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'w-cmp-race',
          senderId: 'user',
          kind: 'input',
          payload: { text: 'Answer based on current generation' },
        },
      });

      const observedRequests: ModelRequest[] = [];
      let callNum = 0;
      const provider: ModelProvider = {
        kind: 'mock',
        async generate(req: ModelRequest): Promise<ModelResponse> {
          callNum += 1;
          observedRequests.push(req);
          if (callNum === 1) {
            // Concurrent external compact.commit lands while model call #1 (gen 0) is in flight!
            await kc.request({
              op: 'compact.commit',
              compact: {
                actorId: 'w-cmp-race',
                notes: [
                  {
                    id: 'cmp-gen-1',
                    content: 'NEW_GEN_1_HANDOFF_SENTINEL',
                    sources: ['old-note-1'],
                  },
                ],
              },
            });
            return {
              text: 'STALE_GEN_0_REPLY_MUST_NOT_LEAK',
              toolCalls: [],
              usage: { inputTokens: 100, outputTokens: 20, costCents: 3 },
              stopReason: 'stop',
            };
          }
          return {
            text: 'FRESH_GEN_1_REPLY',
            toolCalls: [],
            usage: { inputTokens: 60, outputTokens: 15, costCents: 2 },
            stopReason: 'stop',
          };
        },
      };

      const summary = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'w-cmp-race',
        sessionId: 'sess-cmp-race',
        runtimeMode: 'api',
        provider,
      });

      assert.equal(summary.status, 'completed');
      assert.equal(callNum, 2, 'Runner MUST discard stale gen-0 response and re-invoke model on fresh gen-1');
      assert.equal(summary.finalReplyText, 'FRESH_GEN_1_REPLY');

      // Call 1 saw OLD_GEN_0_CONTEXT_SENTINEL; Call 2 MUST see NEW_GEN_1_HANDOFF_SENTINEL (not old-note-1)!
      const call1Joined = observedRequests[0]!.messages.map((m) => m.content).join('\n');
      const call2Joined = observedRequests[1]!.messages.map((m) => m.content).join('\n');
      assert.ok(call1Joined.includes('OLD_GEN_0_CONTEXT_SENTINEL'));
      assert.ok(call2Joined.includes('NEW_GEN_1_HANDOFF_SENTINEL'), 're-run call 2 must be hydrated from gen 1');
      assert.ok(!call2Joined.includes('OLD_GEN_0_CONTEXT_SENTINEL'), 're-run call 2 must not contain compacted gen-0 note');

      // Verify SQLite has ZERO trace of STALE_GEN_0_REPLY_MUST_NOT_LEAK in active view_entries or messages_meta
      const staleRows = db.raw
        .prepare(`SELECT id FROM messages_meta WHERE actor_id = 'w-cmp-race' AND summary LIKE '%STALE_GEN_0_REPLY%'`)
        .all();
      assert.equal(staleRows.length, 0, 'stale gen-0 reply must NOT be persisted into gen-1');

      // Verify BOTH calls' cost (3c + 2c = 5c) was conserved and billed!
      const actorSpend = db.raw
        .prepare(`SELECT spent_cents, context_generation FROM actors WHERE id = 'w-cmp-race'`)
        .get() as { spent_cents: number; context_generation: number };
      assert.equal(actorSpend.spent_cents, 5, 'cost from discarded gen-0 call + fresh gen-1 call must both be billed');
      assert.equal(actorSpend.context_generation, 1);

      // Verify persisted FrozenHead is anchored to the new compact generation 'cmp-gen-1'
      // AND discarded stale call cost is recorded under discardedStaleCallUsage (NOT mislabeled as autoCompactUsage!)
      const asstRow = db.raw
        .prepare(`SELECT meta FROM messages_meta WHERE id = 'msg:sess-cmp-race:a1'`)
        .get() as { meta: string };
      const asstMeta = JSON.parse(asstRow.meta) as {
        frozenHead?: { compactAnchorId?: string };
        discardedStaleCallUsage?: { calls?: number; costCents?: number };
        autoCompactUsage?: unknown;
      };
      assert.equal(asstMeta.frozenHead?.compactAnchorId, 'cmp-gen-1');
      assert.equal(asstMeta.discardedStaleCallUsage?.calls, 1);
      assert.equal(asstMeta.discardedStaleCallUsage?.costCents, 3);
      assert.equal(asstMeta.autoCompactUsage, undefined, 'discarded stale model call must NOT be mislabeled as autoCompactUsage');

      // Now test double concurrent compact (even retry sees another compact) ->
      // NEVER appends stale view_entries into gen 3, NEVER drains inbox, NEVER marks completed, and conserves exact spend!
      const dblInboxRes = await kc.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'w-cmp-race',
          senderId: 'user',
          kind: 'input',
          payload: { text: 'Second turn with double concurrent compact' },
        },
      });
      let dblCall = 0;
      const doubleCompactProvider: ModelProvider = {
        kind: 'mock',
        async generate(): Promise<ModelResponse> {
          dblCall += 1;
          await kc.request({
            op: 'compact.commit',
            compact: {
              actorId: 'w-cmp-race',
              notes: [
                {
                  id: `cmp-dbl-${dblCall}`,
                  content: `DOUBLE_COMPACT_HANDOFF_${dblCall}`,
                  sources: ['cmp-gen-1'],
                },
              ],
            },
          });
          return {
            text: `STALE_DBL_${dblCall}`,
            toolCalls: [],
            usage: { inputTokens: 30, outputTokens: 10, costCents: 1 },
            stopReason: 'stop',
          };
        },
      };
      const dblSummary = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'w-cmp-race',
        sessionId: 'sess-cmp-dbl',
        turnId: 'turn-cmp-dbl',
        runtimeMode: 'api',
        provider: doubleCompactProvider,
      });
      assert.equal(dblSummary.status, 'interrupted');
      assert.equal(dblSummary.reason, 'context_compacted_conflict');
      assert.equal(dblCall, 2, 'bounded to 1 re-run on concurrent compact');
      assert.deepEqual(dblSummary.drainedInboxSeqs, [], 'double-compact conflict MUST NOT drain unrepresented inbox seqs');

      // Inbox message MUST still be undrained in SQLite!
      const remainingInbox = db.raw
        .prepare(`SELECT seq FROM inbox WHERE target_actor_id = 'w-cmp-race' AND seq = ? AND drained_at IS NULL`)
        .all(dblInboxRes.inboxSeq);
      assert.equal(remainingInbox.length, 1, 'inbox message must remain pending after double-compact conflict');

      // Active view_entries MUST contain ONLY the latest compact note 'cmp-dbl-2' (zero stale entries appended!)
      const activeAfterDbl = (
        db.raw
          .prepare(`SELECT entry_id, entry_kind FROM view_entries WHERE actor_id = 'w-cmp-race' AND active = 1 ORDER BY position ASC`)
          .all() as Array<{ entry_id: string; entry_kind: string }>
      ).map((r) => ({ entry_id: r.entry_id, entry_kind: r.entry_kind }));
      assert.deepEqual(activeAfterDbl, [{ entry_id: 'cmp-dbl-2', entry_kind: 'compact' }]);

      // Exact spend conserved: 5c (turn 1) + 1c (dbl call 1) + 1c (dbl call 2) = 7c!
      const spendAfterDbl = db.raw
        .prepare(`SELECT spent_cents, context_generation FROM actors WHERE id = 'w-cmp-race'`)
        .get() as { spent_cents: number; context_generation: number };
      assert.equal(spendAfterDbl.spent_cents, 7);
      assert.equal(spendAfterDbl.context_generation, 3);

      // Durable turn_attempt for double-compact MUST NOT be marked 'completed'
      const dblAttempt = db.raw
        .prepare(`SELECT status FROM turn_attempts WHERE actor_id = 'w-cmp-race' AND turn_id = 'turn-cmp-dbl'`)
        .get() as { status: string };
      assert.equal(dblAttempt.status, 'released', 'stale double-compact turn must NOT settle as completed');
    } finally {
      await kc.close();
      await server.close();
      db.close();
    }
  });

  it('4. ReadOnlyLocalStore.withReadSnapshot captures view_entries and context_generation in ONE atomic MVCC snapshot', async () => {
    const tmp = makeTmpDir('leaf-i3710-p05-mvcc-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sockPath = path.join(tmp, 'kernel.sock');
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, {
      socketPath: sockPath,
      tracesDir,
      groupCommitMs: 2,
      idleSweepIntervalMs: 0,
      walCheckpointIntervalMs: 0,
      casGcIntervalMs: 0,
    });
    await server.start();
    const kc = new KernelClient(sockPath);
    await kc.connect();
    const ro = new ReadOnlyLocalStore({ dbPath, tracesDir });

    try {
      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'w-mvcc', kind: 'worker', name: 'Mvcc', status: 'idle', model: 'mock/v1' },
      });
      await kc.request({
        op: 'note.create',
        note: { actorId: 'w-mvcc', id: 'mvcc-note-0', content: 'GEN_0_NOTE' },
      });

      // Open a read snapshot transaction on ro; while inside the snapshot, commit a compact directly on writer db!
      let viewInside: string[] = [];
      let genInside = -1;
      let boundaryInside = '';
      ro.withReadSnapshot(() => {
        // First read locks in the WAL MVCC read mark at gen 0
        viewInside = ro.view.entries('w-mvcc', true).map((e) => e.entryId);

        // Writer commits compact.commit directly on the primary connection (advancing to gen 1 in WAL)
        db.raw.exec('BEGIN IMMEDIATE');
        try {
          db.raw.prepare(`UPDATE view_entries SET active = 0 WHERE actor_id = 'w-mvcc' AND active = 1`).run();
          db.raw.prepare(
            `INSERT INTO messages_meta (id, actor_id, role, kind, summary, meta, created_at) VALUES (?, ?, 'system', 'compact', 'gen1', '{}', ?)`,
          ).run('cmp-mvcc-1', 'w-mvcc', Date.now());
          const nowTs = Date.now();
          db.raw.prepare(
            `INSERT INTO view_entries (actor_id, entry_id, entry_kind, position, active, created_at, updated_at) VALUES ('w-mvcc', 'cmp-mvcc-1', 'compact', 2, 1, ?, ?)`,
          ).run(nowTs, nowTs);
          db.raw.prepare(`UPDATE actors SET context_generation = context_generation + 1 WHERE id = 'w-mvcc'`).run();
          db.raw.exec('COMMIT');
        } catch (err) {
          db.raw.exec('ROLLBACK');
          throw err;
        }

        // Second read inside the SAME withReadSnapshot MUST still observe gen 0 (never gen-0 view paired with gen-1 generation!)
        const snap = ro.readActorContextSnapshot('w-mvcc');
        genInside = snap.contextGeneration;
        boundaryInside = snap.compactBoundaryId;
      });

      assert.deepEqual(viewInside, ['mvcc-note-0']);
      assert.equal(genInside, 0, 'contextGeneration inside atomic read snapshot must match the view read (gen 0, not gen 1)');
      assert.equal(boundaryInside, 'genesis');

      // Fresh read outside snapshot now sees gen 1 cleanly
      const snapAfter = ro.readActorContextSnapshot('w-mvcc');
      assert.equal(snapAfter.contextGeneration, 1);
      assert.equal(snapAfter.compactBoundaryId, 'cmp-mvcc-1');
    } finally {
      ro.close();
      await kc.close();
      await server.close();
      db.close();
    }
  });

  it('5. compact landing right before final boundary.commit NEVER drains unrepresented inbox or marks completed, and preserves pendingInboxPersist on Step-2 rerun', async () => {
    const tmp = makeTmpDir('leaf-i3710-p06-precommit-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sockPath = path.join(tmp, 'kernel.sock');
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, {
      socketPath: sockPath,
      tracesDir,
      groupCommitMs: 2,
      idleSweepIntervalMs: 0,
      walCheckpointIntervalMs: 0,
      casGcIntervalMs: 0,
    });
    await server.start();
    const kc = new KernelClient(sockPath);
    const runnerClient = new BoundaryClient(sockPath);
    await kc.connect();
    await runnerClient.connect();

    try {
      // Case A: maxSteps = 1 -> compact hits right before Step 1 boundary.commit -> must interrupt without draining inbox!
      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'w-p06-a', kind: 'worker', name: 'P06A', status: 'idle', model: 'mock/v1' },
      });
      await kc.request({
        op: 'note.create',
        note: { actorId: 'w-p06-a', id: 'p06-a-note-0', content: 'P06A_OLD_GEN0' },
      });
      const inA = await kc.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: { targetActorId: 'w-p06-a', senderId: 'user', kind: 'input', payload: { text: 'CRITICAL_INBOX_A' } },
      });

      const origCommit = runnerClient.commitBoundary.bind(runnerClient);
      let injectedA = false;
      runnerClient.commitBoundary = (async (boundary: Parameters<BoundaryClient['commitBoundary']>[0]) => {
        if (!injectedA && boundary.actorId === 'w-p06-a' && boundary.expectedContextGeneration === 0) {
          injectedA = true;
          await kc.request({
            op: 'compact.commit',
            compact: {
              actorId: 'w-p06-a',
              notes: [{ id: 'cmp-p06-a-1', content: 'P06A_GEN1_COMPACT', sources: ['p06-a-note-0'] }],
            },
          });
        }
        return origCommit(boundary);
      }) as typeof runnerClient.commitBoundary;

      const sumA = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'w-p06-a',
        sessionId: 'sess-p06-a',
        turnId: 'turn-p06-a',
        maxSteps: 1,
        runtimeMode: 'api',
        existingClient: runnerClient,
        provider: {
          kind: 'mock',
          async generate(): Promise<ModelResponse> {
            return {
              text: 'STALE_P06A_REPLY',
              toolCalls: [],
              usage: { inputTokens: 40, outputTokens: 10, costCents: 4 },
              stopReason: 'stop',
            };
          },
        },
      });

      assert.equal(sumA.status, 'interrupted');
      assert.equal(sumA.reason, 'context_compacted_conflict');
      assert.deepEqual(sumA.drainedInboxSeqs, []);
      assert.equal(
        (db.raw.prepare(`SELECT COUNT(*) AS n FROM inbox WHERE target_actor_id = 'w-p06-a' AND seq = ? AND drained_at IS NULL`).get(inA.inboxSeq) as { n: number }).n,
        1,
        'inbox message A must remain undrained after pre-commit compact conflict',
      );
      const actA = db.raw.prepare(`SELECT spent_cents FROM actors WHERE id = 'w-p06-a'`).get() as { spent_cents: number };
      assert.equal(actA.spent_cents, 4, 'accounting-only commit must bill exact 4c for discarded gen-0 call');
      const attA = db.raw.prepare(`SELECT status FROM turn_attempts WHERE actor_id = 'w-p06-a' AND turn_id = 'turn-p06-a'`).get() as { status: string };
      assert.equal(attA.status, 'released', 'stale attempt must NOT be marked completed');

      // Case B: maxSteps = 4 -> compact hits right before Step 1 commit -> Step 2 rehydrates gen-1, PRESERVES inbox message, and completes cleanly!
      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'w-p06-b', kind: 'worker', name: 'P06B', status: 'idle', model: 'mock/v1' },
      });
      await kc.request({
        op: 'note.create',
        note: { actorId: 'w-p06-b', id: 'p06-b-note-0', content: 'P06B_OLD_GEN0' },
      });
      const inB = await kc.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: { targetActorId: 'w-p06-b', senderId: 'user', kind: 'input', payload: { text: 'CRITICAL_INBOX_B_PAYLOAD' } },
      });

      let injectedB = false;
      runnerClient.commitBoundary = (async (boundary: Parameters<BoundaryClient['commitBoundary']>[0]) => {
        if (!injectedB && boundary.actorId === 'w-p06-b' && boundary.expectedContextGeneration === 0) {
          injectedB = true;
          await kc.request({
            op: 'compact.commit',
            compact: {
              actorId: 'w-p06-b',
              notes: [{ id: 'cmp-p06-b-1', content: 'P06B_GEN1_COMPACT', sources: ['p06-b-note-0'] }],
            },
          });
        }
        return origCommit(boundary);
      }) as typeof runnerClient.commitBoundary;

      const reqsB: ModelRequest[] = [];
      const sumB = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'w-p06-b',
        sessionId: 'sess-p06-b',
        turnId: 'turn-p06-b',
        maxSteps: 4,
        runtimeMode: 'api',
        existingClient: runnerClient,
        provider: {
          kind: 'mock',
          async generate(req: ModelRequest): Promise<ModelResponse> {
            reqsB.push(req);
            if (reqsB.length === 1) {
              return {
                text: 'STALE_P06B_GEN0',
                toolCalls: [],
                usage: { inputTokens: 50, outputTokens: 10, costCents: 3 },
                stopReason: 'stop',
              };
            }
            return {
              text: 'FRESH_P06B_GEN1',
              toolCalls: [],
              usage: { inputTokens: 30, outputTokens: 10, costCents: 2 },
              stopReason: 'stop',
            };
          },
        },
      });
      runnerClient.commitBoundary = origCommit;

      assert.equal(sumB.status, 'completed');
      assert.equal(reqsB.length, 2);
      assert.equal(sumB.finalReplyText, 'FRESH_P06B_GEN1');
      assert.deepEqual(sumB.drainedInboxSeqs, [inB.inboxSeq]);
      // Step 2 MUST have preserved pendingInboxPersist (CRITICAL_INBOX_B_PAYLOAD) AND hydrated P06B_GEN1_COMPACT!
      const step2Joined = reqsB[1]!.messages.map((m) => m.content).join('\n');
      assert.ok(step2Joined.includes('P06B_GEN1_COMPACT'), 'Step 2 must see gen-1 compact handoff');
      assert.ok(step2Joined.includes('CRITICAL_INBOX_B_PAYLOAD'), 'Step 2 MUST preserve pendingInboxPersist instead of passing empty inbox');
      assert.ok(!step2Joined.includes('P06B_OLD_GEN0'));
      // Exact total spend: 3c + 2c = 5c (no duplicate billing!)
      const actB = db.raw.prepare(`SELECT spent_cents FROM actors WHERE id = 'w-p06-b'`).get() as { spent_cents: number };
      assert.equal(actB.spent_cents, 5);
      // Zero trace of stale reply in gen-1 view
      const staleViewB = db.raw
        .prepare(`SELECT id FROM messages_meta WHERE actor_id = 'w-p06-b' AND summary LIKE '%STALE_P06B_GEN0%'`)
        .all();
      assert.equal(staleViewB.length, 0);
    } finally {
      await runnerClient.close();
      await kc.close();
      await server.close();
      db.close();
    }
  });

  it('6. mixed-batch retry [A=2, B=0] in runTurnLoop exhausts/drains ONLY A while B keeps its full remaining retry budget', async () => {
    const tmp = makeTmpDir('leaf-i3710-p11-mixed-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sockPath = path.join(tmp, 'kernel.sock');
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, {
      socketPath: sockPath,
      tracesDir,
      groupCommitMs: 2,
      idleSweepIntervalMs: 0,
      walCheckpointIntervalMs: 0,
      casGcIntervalMs: 0,
    });
    await server.start();
    const kc = new KernelClient(sockPath);
    await kc.connect();

    const prevMaxRetries = process.env.LEAF_TURN_MAX_RETRIES;
    process.env.LEAF_TURN_MAX_RETRIES = '3';
    try {
      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'p-mixed', kind: 'root', name: 'PMixed', status: 'idle', model: 'mock/v1' },
      });
      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'w-mixed', kind: 'worker', name: 'WMixed', parentId: 'p-mixed', status: 'idle', model: 'mock/v1' },
      });

      const msgA = await kc.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: { targetActorId: 'w-mixed', senderId: 'p-mixed', kind: 'message', payload: { text: 'poison-msg-A' } },
      });

      const failingProvider: ModelProvider = {
        kind: 'mock',
        async generate(): Promise<ModelResponse> {
          throw new Error('upstream transient 503');
        },
      };

      // Fail twice on A alone (attempts 1/3 and 2/3)
      for (let i = 1; i <= 2; i += 1) {
        const res = await runTurnLoop({
          dbPath,
          tracesDir,
          socketPath: sockPath,
          actorId: 'w-mixed',
          sessionId: `sess-mix-${i}`,
          turnId: `turn-mix-${i}`,
          runtimeMode: 'api',
          provider: failingProvider,
        });
        assert.equal(res.status, 'failed');
        assert.deepEqual(res.drainedInboxSeqs, []);
        // Clear atomic retry quarantine so the next simulated attempt can run immediately.
        await kc.request({ op: 'actor.resume', actorId: 'w-mixed' });
      }

      // Now fresh message B arrives (0 prior failures)
      const msgB = await kc.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: { targetActorId: 'w-mixed', senderId: 'p-mixed', kind: 'message', payload: { text: 'fresh-msg-B' } },
      });

      // Turn 3 claims [A, B] together and fails -> A hits 3/3 (exhausted & drained!), B hits 1/3 (PRESERVED in inbox!)
      const res3 = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'w-mixed',
        sessionId: 'sess-mix-3',
        turnId: 'turn-mix-3',
        runtimeMode: 'api',
        provider: failingProvider,
      });
      assert.equal(res3.status, 'failed');
      assert.deepEqual(res3.drainedInboxSeqs, [msgA.inboxSeq], 'ONLY exhausted seq A may be drained');

      const remainingSeqs = (
        db.raw.prepare(`SELECT seq FROM inbox WHERE target_actor_id = 'w-mixed' AND drained_at IS NULL ORDER BY seq ASC`).all() as Array<{ seq: number }>
      ).map((r) => r.seq);
      assert.deepEqual(remainingSeqs, [msgB.inboxSeq], 'fresh seq B MUST remain undrained in inbox');

      const attempt3Rows = (
        db.raw
          .prepare(
            `SELECT tai.inbox_seq, tai.status
           FROM turn_attempt_inbox tai
           JOIN turn_attempts ta ON ta.actor_id = tai.actor_id AND ta.attempt_id = tai.attempt_id
           WHERE ta.actor_id = 'w-mixed' AND ta.turn_id = 'turn-mix-3'
           ORDER BY tai.inbox_seq ASC`,
          )
          .all() as Array<{ inbox_seq: number; status: string }>
      ).map((r) => ({ inbox_seq: r.inbox_seq, status: r.status }));
      assert.deepEqual(attempt3Rows, [
        { inbox_seq: msgA.inboxSeq, status: 'exhausted' },
        { inbox_seq: msgB.inboxSeq, status: 'failed' },
      ]);

      // Clear atomic retry quarantine so Turn 4 can run immediately.
      await kc.request({ op: 'actor.resume', actorId: 'w-mixed' });

      // Turn 4 succeeds on B alone (proving B kept its budget and completes cleanly!)
      const res4 = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'w-mixed',
        sessionId: 'sess-mix-4',
        turnId: 'turn-mix-4',
        runtimeMode: 'api',
        provider: {
          kind: 'mock',
          async generate(): Promise<ModelResponse> {
            return { text: 'handled fresh B', toolCalls: [], usage: { inputTokens: 10, outputTokens: 5, costCents: 1 }, stopReason: 'stop' };
          },
        },
      });
      assert.equal(res4.status, 'completed');
      assert.deepEqual(res4.drainedInboxSeqs, [msgB.inboxSeq]);
    } finally {
      if (prevMaxRetries === undefined) delete process.env.LEAF_TURN_MAX_RETRIES;
      else process.env.LEAF_TURN_MAX_RETRIES = prevMaxRetries;
      await kc.close();
      await server.close();
      db.close();
    }
  });

  it('7. RuntimeLease.settle() reentrancy guard, legacy same-ms recordSuccess, and cooldown Math.max monotonicity', () => {
    const tmp = makeTmpDir('leaf-i3710-p16-reent-');
    const seedA = path.join(tmp, 'seed-a');
    fs.mkdirSync(seedA, { recursive: true });
    let clockMs = 1_760_000_900_000;
    const registry = new RuntimeRegistry({
      profiles: [{ id: 'agy-1', agentType: 'agy', enabled: true, seedHomeDir: seedA, maxConcurrency: 4, weight: 1 }],
      policy: new StickyWeightedRendezvousPolicy(),
      validateIsolation: false,
      now: () => clockMs,
    });

    const a1 = registry.acquire({
      agentType: 'agy', actorId: 'a1', priorRuntimeId: null, priorSessionId: null, priorLastTurnAtMs: null, priorCompacted: false, nowMs: clockMs,
    });
    const a2 = registry.acquire({
      agentType: 'agy', actorId: 'a2', priorRuntimeId: null, priorSessionId: null, priorLastTurnAtMs: null, priorCompacted: false, nowMs: clockMs,
    });
    assert.equal(a1.ok && a2.ok, true);
    if (!a1.ok || !a2.ok) throw new Error('expected 2 leases');
    assert.equal(registry.getSnapshots('agy', clockMs)[0]!.inFlight, 2);

    // Synchronous listener reentrantly calls lease.release() AND lease.settle() during settle()!
    let listenerInvocations = 0;
    const unsub = registry.onStateChange(() => {
      listenerInvocations += 1;
      a1.lease.release();
      const reentrant = a1.lease.settle({ kind: 'success', nowMs: clockMs + 5 });
      assert.equal(reentrant.alreadySettled, true);
    });

    const settled = a1.lease.settle({ kind: 'rate_limit_429', retryAfterMs: 120_000, nowMs: clockMs });
    unsub();
    assert.equal(settled.kind, 'rate_limit_429');
    assert.equal(settled.alreadySettled, false);
    assert.ok(listenerInvocations >= 1);
    assert.equal(
      registry.getSnapshots('agy', clockMs)[0]!.inFlight,
      1,
      'reentrant release()/settle() inside synchronous listener MUST NOT double-decrement inFlight (must stay 1)',
    );

    // Legacy generation-less recordSuccess at exact same ms MUST NOT clear the 429 cooldown
    registry.recordSuccess('agy-1', clockMs, clockMs);
    assert.equal(registry.getSnapshots('agy', clockMs)[0]!.state, 'cooldown');

    // Shorter late 429 (30s) MUST NOT shorten existing longer 120s cooldown
    const initialCooldownUntil = registry.getSnapshots('agy', clockMs)[0]!.cooldownUntil!;
    assert.equal(initialCooldownUntil, clockMs + 120_000);
    registry.recordRateLimit429('agy-1', { retryAfterMs: 30_000, nowMs: clockMs + 1_000 });
    assert.equal(
      registry.getSnapshots('agy', clockMs + 1_000)[0]!.cooldownUntil,
      initialCooldownUntil,
      'shorter late 429 must never shorten an active longer cooldown',
    );

    a2.lease.release();
    assert.equal(registry.getSnapshots('agy', clockMs + 1_000)[0]!.inFlight, 0);
  });

  it('8. concurrent compact during repairOpenBatchIfNeeded discards stale gen-0 seal and leaks ZERO gen-0 entries into gen-1', async () => {
    const tmp = makeTmpDir('leaf-i3710-p18-repair-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sockPath = path.join(tmp, 'kernel.sock');
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, {
      socketPath: sockPath,
      tracesDir,
      groupCommitMs: 2,
      idleSweepIntervalMs: 0,
      walCheckpointIntervalMs: 0,
      casGcIntervalMs: 0,
    });
    await server.start();
    const kc = new KernelClient(sockPath);
    const runnerClient = new BoundaryClient(sockPath);
    await kc.connect();
    await runnerClient.connect();

    try {
      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'w-repair-cmp', kind: 'worker', name: 'RepairCmp', status: 'idle', model: 'mock/v1' },
      });

      // Seed an unsealed/open tool batch in gen 0 (assistant message with toolCalls, no tool_result!)
      const seedAcq = await runnerClient.acquireTurn('w-repair-cmp', 't-seed-open');
      assert.equal(seedAcq.ok, true);
      if (!seedAcq.ok) throw new Error('seed acquire failed');
      await runnerClient.commitBoundary({
        actorId: 'w-repair-cmp',
        turnId: 't-seed-open',
        leaseEpoch: seedAcq.leaseEpoch,
        idempotencyKey: 'seed-open-batch',
        actorStatus: 'idle',
        messages: [
          {
            id: 'msg:old:a1',
            role: 'assistant',
            kind: 'assistant',
            summary: 'calling tool before crash',
            meta: {
              content: 'calling tool',
              toolCalls: [{ callId: 'tc-open-1', name: 'read', args: { path: 'a.txt' } }],
            },
          },
        ],
        viewEntries: [{ entryId: 'msg:old:a1', entryKind: 'assistant', position: 1, active: true }],
      });
      await runnerClient.releaseTurn('w-repair-cmp', 't-seed-open', seedAcq.leaseEpoch);

      await kc.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-repair-cmp', senderId: 'user', kind: 'input', payload: { text: 'continue after crash' } },
      });

      // Intercept repair's seal:* commitBoundary and fire compact.commit to gen-1 BEFORE forwarding!
      const origCommit = runnerClient.commitBoundary.bind(runnerClient);
      let interceptedSeal = false;
      runnerClient.commitBoundary = (async (boundary: Parameters<BoundaryClient['commitBoundary']>[0]) => {
        if (!interceptedSeal && boundary.idempotencyKey?.startsWith('seal:')) {
          interceptedSeal = true;
          await kc.request({
            op: 'compact.commit',
            compact: {
              actorId: 'w-repair-cmp',
              notes: [{ id: 'cmp-repair-gen1', content: 'CLEAN_GEN1_AFTER_REPAIR_RACE', sources: ['msg:old:a1'] }],
            },
          });
        }
        return origCommit(boundary);
      }) as typeof runnerClient.commitBoundary;

      const observedReqs: ModelRequest[] = [];
      const summary = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'w-repair-cmp',
        sessionId: 'sess-repair-cmp',
        runtimeMode: 'api',
        existingClient: runnerClient,
        provider: {
          kind: 'mock',
          async generate(req: ModelRequest): Promise<ModelResponse> {
            observedReqs.push(req);
            return { text: 'repaired cleanly in gen 1', toolCalls: [], usage: { inputTokens: 20, outputTokens: 10, costCents: 1 }, stopReason: 'stop' };
          },
        },
      });
      runnerClient.commitBoundary = origCommit;

      assert.equal(interceptedSeal, true, 'repairOpenBatchIfNeeded must have attempted seal:* commit');
      assert.equal(summary.status, 'completed');
      assert.equal(summary.sealedCalls, 0, 'stale gen-0 seal MUST be discarded after compact to gen-1');
      assert.ok(observedReqs[0]!.messages.map((m) => m.content).join('\n').includes('CLEAN_GEN1_AFTER_REPAIR_RACE'));

      // Active view in gen 1 MUST contain ZERO synthetic tool entries ('tool' OR 'tool_result') from gen-0 tc-open-1!
      const activeKinds = db.raw
        .prepare(`SELECT entry_id, entry_kind FROM view_entries WHERE actor_id = 'w-repair-cmp' AND active = 1 ORDER BY position ASC`)
        .all() as Array<{ entry_id: string; entry_kind: string }>;
      assert.equal(
        activeKinds.some((e) => e.entry_kind === 'tool' || e.entry_kind === 'tool_result'),
        false,
        `zero gen-0 synthetic tool entries may leak into gen-1: ${JSON.stringify(activeKinds)}`,
      );
      assert.equal(activeKinds[0]?.entry_id, 'cmp-repair-gen1');
    } finally {
      await runnerClient.close();
      await kc.close();
      await server.close();
      db.close();
    }
  });

  it('9. view_watermark_changed rebasing updates nextViewPos so subsequent tool step commits unique strictly increasing positions', async () => {
    const tmp = makeTmpDir('leaf-i3710-p19-rebase-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sockPath = path.join(tmp, 'kernel.sock');
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, {
      socketPath: sockPath,
      tracesDir,
      groupCommitMs: 2,
      idleSweepIntervalMs: 0,
      walCheckpointIntervalMs: 0,
      casGcIntervalMs: 0,
    });
    await server.start();
    const kc = new KernelClient(sockPath);
    const runnerClient = new BoundaryClient(sockPath);
    await kc.connect();
    await runnerClient.connect();

    try {
      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'w-rebase', kind: 'worker', name: 'Rebase', status: 'idle', model: 'mock/v1' },
      });
      await kc.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-rebase', senderId: 'user', kind: 'input', payload: { text: 'run two steps' } },
      });

      // Intercept Step 1 boundary.commit to insert an external note first -> triggers view_watermark_changed rebase!
      const origCommit = runnerClient.commitBoundary.bind(runnerClient);
      let injectedNote = false;
      runnerClient.commitBoundary = (async (boundary: Parameters<BoundaryClient['commitBoundary']>[0]) => {
        if (!injectedNote && boundary.actorId === 'w-rebase' && boundary.viewEntries && boundary.viewEntries.length > 0) {
          injectedNote = true;
          await kc.request({
            op: 'note.create',
            note: { actorId: 'w-rebase', id: 'ext-note-midstep', content: 'EXTERNAL_NOTE_ADVANCING_WATERMARK' },
          });
        }
        return origCommit(boundary);
      }) as typeof runnerClient.commitBoundary;

      let stepCalls = 0;
      const observedStepReqs: ModelRequest[] = [];
      const summary = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'w-rebase',
        sessionId: 'sess-rebase',
        maxSteps: 4,
        runtimeMode: 'api',
        existingClient: runnerClient,
        provider: {
          kind: 'mock',
          async generate(req: ModelRequest): Promise<ModelResponse> {
            stepCalls += 1;
            observedStepReqs.push(req);
            if (stepCalls === 1) {
              return {
                text: 'step 1 tool call',
                toolCalls: [{ callId: 'tc-reb-1', tool: 'noop_tool', args: {} }],
                usage: { inputTokens: 10, outputTokens: 5, costCents: 1 },
                stopReason: 'tool_calls',
              };
            }
            return {
              text: 'step 2 final reply after rebase',
              toolCalls: [],
              usage: { inputTokens: 12, outputTokens: 8, costCents: 1 },
              stopReason: 'stop',
            };
          },
        },
      });
      runnerClient.commitBoundary = origCommit;

      assert.equal(injectedNote, true);
      assert.equal(summary.status, 'completed');
      assert.equal(stepCalls, 2);
      assert.equal(summary.finalReplyText, 'step 2 final reply after rebase');

      // Step 2 model request MUST include the concurrent external note after watermark rebase!
      const step2Content = observedStepReqs[1]!.messages.map((m) => m.content).join('\n');
      assert.ok(
        step2Content.includes('EXTERNAL_NOTE_ADVANCING_WATERMARK'),
        `Step 2 request MUST include concurrent external note after rebase, got:\n${step2Content}`,
      );

      const positions = (
        db.raw.prepare(`SELECT position FROM view_entries WHERE actor_id = 'w-rebase' AND active = 1 ORDER BY position ASC`).all() as Array<{ position: number }>
      ).map((r) => r.position);
      assert.ok(positions.length >= 4, `expected external note + rebased step 1 + step 2 entries, got ${positions.length}`);
      for (let i = 1; i < positions.length; i += 1) {
        assert.ok(positions[i]! > positions[i - 1]!, `view positions must be strictly increasing without collision: ${JSON.stringify(positions)}`);
      }
    } finally {
      await runnerClient.close();
      await kc.close();
      await server.close();
      db.close();
    }
  });

  it('10. out-of-order pre-acquisition epoch interrupts are buffered per-epoch with immediate dominating step_boundary', async () => {
    const tmp = makeTmpDir('leaf-i3710-p111-preacq-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sockPath = path.join(tmp, 'kernel.sock');
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, {
      socketPath: sockPath,
      tracesDir,
      groupCommitMs: 2,
      idleSweepIntervalMs: 0,
      walCheckpointIntervalMs: 0,
      casGcIntervalMs: 0,
    });
    await server.start();
    const kc = new KernelClient(sockPath);
    const runnerClient = new BoundaryClient(sockPath);
    await kc.connect();
    await runnerClient.connect();

    try {
      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'w-preacq', kind: 'worker', name: 'PreAcq', status: 'idle', model: 'mock/v1' },
      });
      await kc.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-preacq', senderId: 'user', kind: 'input', payload: { text: 'should abort immediately' } },
      });

      // Intercept acquireTurn to deliver out-of-order notifications BEFORE acquireTurn returns to runTurnLoop!
      const origAcquire = runnerClient.acquireTurn.bind(runnerClient);
      runnerClient.acquireTurn = (async (...args: Parameters<BoundaryClient['acquireTurn']>) => {
        const res = await origAcquire(...args);
        if (res.ok) {
          const active = server.scheduler.getActiveTurn('w-preacq')!;
          const transport = (server as unknown as {
            transport: { sendNotifyToConn: (connId: string, notify: Record<string, unknown>) => boolean };
          }).transport;
          // 1) Matching epoch immediate interrupt arrives FIRST
          transport.sendNotifyToConn(active.ownerConnId, {
            type: 'notify',
            event: 'interrupt',
            actorId: 'w-preacq',
            turnId: active.turnId,
            leaseEpoch: res.leaseEpoch,
            mode: 'immediate',
            reason: 'real_immediate_abort',
            payload: { actorId: 'w-preacq', turnId: active.turnId, leaseEpoch: res.leaseEpoch, mode: 'immediate', reason: 'real_immediate_abort' },
          });
          // 2) Stale lower-epoch interrupt arrives AFTER (must NOT overwrite matching epoch in single-slot!)
          transport.sendNotifyToConn(active.ownerConnId, {
            type: 'notify',
            event: 'interrupt',
            actorId: 'w-preacq',
            turnId: active.turnId,
            leaseEpoch: res.leaseEpoch - 1,
            mode: 'immediate',
            reason: 'stale_lower_epoch',
            payload: { actorId: 'w-preacq', turnId: active.turnId, leaseEpoch: res.leaseEpoch - 1, mode: 'immediate', reason: 'stale_lower_epoch' },
          });
          // 3) Matching epoch weaker step_boundary interrupt arrives AFTER (must NOT downgrade immediate!)
          transport.sendNotifyToConn(active.ownerConnId, {
            type: 'notify',
            event: 'interrupt',
            actorId: 'w-preacq',
            turnId: active.turnId,
            leaseEpoch: res.leaseEpoch,
            mode: 'step_boundary',
            reason: 'weaker_step_boundary',
            payload: { actorId: 'w-preacq', turnId: active.turnId, leaseEpoch: res.leaseEpoch, mode: 'step_boundary', reason: 'weaker_step_boundary' },
          });
          await new Promise((r) => setTimeout(r, 30));
        }
        return res;
      }) as typeof runnerClient.acquireTurn;

      let modelCalled = false;
      const summary = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'w-preacq',
        sessionId: 'sess-preacq',
        turnId: 'turn-preacq',
        runtimeMode: 'api',
        existingClient: runnerClient,
        provider: {
          kind: 'mock',
          async generate(): Promise<ModelResponse> {
            modelCalled = true;
            return { text: 'should never run', toolCalls: [], usage: { inputTokens: 1, outputTokens: 1, costCents: 0 }, stopReason: 'stop' };
          },
        },
      });
      runnerClient.acquireTurn = origAcquire;

      assert.equal(modelCalled, false, 'immediate pre-acquisition interrupt must abort before model call');
      assert.equal(summary.status, 'interrupted');
      assert.equal(summary.reason, 'real_immediate_abort');
    } finally {
      await runnerClient.close();
      await kc.close();
      await server.close();
      db.close();
    }
  });

  it('11. mid-turn held actor still commits completed reply, spend, and inbox drain while preserving actors.status = held', async () => {
    const tmp = makeTmpDir('leaf-i3710-p110-held-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sockPath = path.join(tmp, 'kernel.sock');
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, {
      socketPath: sockPath,
      tracesDir,
      groupCommitMs: 2,
      idleSweepIntervalMs: 0,
      walCheckpointIntervalMs: 0,
      casGcIntervalMs: 0,
    });
    await server.start();
    const kc = new KernelClient(sockPath);
    await kc.connect();

    try {
      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'w-held-mid', kind: 'worker', name: 'HeldMid', status: 'idle', model: 'mock/v1' },
      });
      const inHeld = await kc.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: { targetActorId: 'w-held-mid', senderId: 'user', kind: 'input', payload: { text: 'finish before hold' } },
      });

      const summary = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'w-held-mid',
        sessionId: 'sess-held-mid',
        turnId: 'turn-held-mid',
        runtimeMode: 'api',
        provider: {
          kind: 'mock',
          async generate(): Promise<ModelResponse> {
            // Operator holds the actor while model generation is in flight!
            await kc.request({
              op: 'actor.hold',
              actorId: 'w-held-mid',
              reason: 'operator_hold_mid_turn',
              holdReason: 'operator_hold_mid_turn',
            });
            return {
              text: 'COMPLETED_REPLY_DESPITE_MID_TURN_HOLD',
              toolCalls: [],
              usage: { inputTokens: 25, outputTokens: 15, costCents: 4 },
              stopReason: 'stop',
            };
          },
        },
      });

      assert.equal(summary.status, 'completed', 'mid-turn hold MUST NOT discard completed turn output');
      assert.equal(summary.finalReplyText, 'COMPLETED_REPLY_DESPITE_MID_TURN_HOLD');
      assert.deepEqual(summary.drainedInboxSeqs, [inHeld.inboxSeq]);

      const actorRow = db.raw
        .prepare(`SELECT status, spent_cents FROM actors WHERE id = 'w-held-mid'`)
        .get() as { status: string; spent_cents: number };
      assert.equal(actorRow.status, 'held', 'actors.status MUST remain held after final boundary commit');
      assert.equal(actorRow.spent_cents, 4, 'actualCostCents MUST be persisted when actor is held mid-turn');

      const attRow = db.raw
        .prepare(`SELECT status FROM turn_attempts WHERE actor_id = 'w-held-mid' AND turn_id = 'turn-held-mid'`)
        .get() as { status: string };
      assert.equal(attRow.status, 'completed');
    } finally {
      await kc.close();
      await server.close();
      db.close();
    }
  });

  it('12. external compact between post-model and post-tool sampling is NEVER misclassified as self-compact (API + Harness)', async () => {
    const tmp = makeTmpDir('leaf-i3710-r2-p05-extcmp-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sockPath = path.join(tmp, 'kernel.sock');
    const settingsPath = path.join(tmp, 'settings.json');
    fs.writeFileSync(settingsPath, JSON.stringify({ runtimeMode: 'agy-cli' }), 'utf8');
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, tracesDir, groupCommitMs: 2 });
    const kc = new KernelClient(sockPath);

    try {
      await server.start();
      await kc.connect();

      // (a) API Runner: external compact fires DURING tool execution (between postModelSnapshot and postToolCompact),
      // WITHOUT current lease receipt -> MUST NOT be treated as compactedByTool and MUST NOT complete/drain!
      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'w-ext-tool', kind: 'worker', name: 'ExtTool', status: 'idle', model: 'mock/v1' },
      });
      await kc.request({ op: 'note.create', note: { actorId: 'w-ext-tool', id: 'n-ext-0', content: 'GEN0' } });
      const inApi = await kc.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: { targetActorId: 'w-ext-tool', senderId: 'user', kind: 'input', payload: { text: 'process A' } },
      });

      const extToolExec = {
        executeCall: async (batch, tc) => {
          startToolCall(batch, tc, `tool:ext:${tc.callId}`);
          // External compact (no turnId / leaseEpoch!) lands between post-model and post-tool sampling
          await kc.request({
            op: 'compact.commit',
            compact: {
              actorId: 'w-ext-tool',
              notes: [{ id: 'cmp-ext-unowned', content: 'EXTERNAL_GEN1_HANDOFF', sources: ['n-ext-0'] }],
            },
          });
          const record = finishToolCall(batch, tc.callId, { text: 'tool done', isError: false, exitCode: 0 });
          return { record, outboundInbox: [], endTurn: true };
        },
      } satisfies RunnerToolExecutor;

      const apiRes = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'w-ext-tool',
        sessionId: 'sess-ext-tool',
        runtimeMode: 'api',
        toolExecutor: extToolExec,
        provider: {
          kind: 'mock',
          async generate(): Promise<ModelResponse> {
            return {
              text: 'calling ending tool',
              toolCalls: [{ callId: 'tc-ext-1', tool: 'post', args: { text: 'bye', end: true } }],
              usage: { inputTokens: 20, outputTokens: 10, costCents: 3 },
              stopReason: 'tool_calls',
            };
          },
        },
      });
      assert.equal(apiRes.status, 'interrupted', 'external compact after post-model must abort instead of completing');
      assert.equal(apiRes.reason, 'context_compacted_conflict');
      assert.deepEqual(apiRes.drainedInboxSeqs, [], 'external compact MUST NOT drain inbox A');
      assert.equal(
        (db.raw.prepare(`SELECT drained_at FROM inbox WHERE seq = ?`).get(inApi.inboxSeq) as { drained_at: number | null }).drained_at,
        null,
      );

      // (b) Harness: external compact during Harness turn -> MUST NOT complete, MUST NOT drain, MUST NOT close Worker!
      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'worker-ext-cmp', kind: 'worker', name: 'WorkerExt', status: 'idle', model: 'agy-cli/gemini-4-neon', workDir: tmp },
      });
      await kc.request({ op: 'note.create', note: { actorId: 'worker-ext-cmp', id: 'dn-0', content: 'WORKER_GEN0' } });
      const inWorker = await kc.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: { targetActorId: 'worker-ext-cmp', senderId: 'root', kind: 'message', payload: { text: 'worker audit' } },
      });

      const fakeAgyExt: AgyCliProcessExecutor = async (req) => {
        // External compact (no lease receipt!) lands mid-turn
        await kc.request({
          op: 'compact.commit',
          compact: {
            actorId: 'worker-ext-cmp',
            notes: [{ id: 'cmp-worker-ext', content: 'EXT_COMPACT_DURING_HARNESS', sources: ['dn-0'] }],

          },
        });
        req.onEvent({ type: 'session', sessionId: 'sess-worker-ext' });
        req.onEvent({ type: 'result', sessionId: 'sess-worker-ext', text: 'stale worker reply' });
        return { exitCode: 0, stderr: '', durationMs: 5 };
      };

      const workerRes = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'worker-ext-cmp',
        sessionId: 'sess-worker-ext',
        settingsPath,
        agyCliExecutor: fakeAgyExt,
      });
      assert.equal(workerRes.status, 'interrupted');
      assert.equal(workerRes.reason, 'context_compacted_conflict');
      assert.deepEqual(workerRes.drainedInboxSeqs, []);
      assert.equal(
        (db.raw.prepare(`SELECT drained_at FROM inbox WHERE seq = ?`).get(inWorker.inboxSeq) as { drained_at: number | null }).drained_at,
        null,
        'Harness external compact MUST NOT drain inbox',
      );
      assert.equal(
        (db.raw.prepare(`SELECT status FROM actors WHERE id = 'worker-ext-cmp'`).get() as { status: string }).status,
        'idle',
        'Worker compact conflict abort MUST NOT close actor with pending inbox',
      );
    } finally {
      await kc.close();
      await server.close();
      db.close();
    }
  });

  it('13. mid-turn injected message B is NOT drained when compact conflict discards its tool view entries', async () => {
    const tmp = makeTmpDir('leaf-i3710-r2-p06-midturn-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sockPath = path.join(tmp, 'kernel.sock');
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, tracesDir, groupCommitMs: 2 });
    const kc = new KernelClient(sockPath);
    const runnerClient = new BoundaryClient(sockPath);

    try {
      await server.start();
      await Promise.all([kc.connect(), runnerClient.connect()]);
      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'w-midturn', kind: 'worker', name: 'MidTurn', status: 'idle', model: 'mock/v1' },
      });
      await kc.request({ op: 'note.create', note: { actorId: 'w-midturn', id: 'mt-n0', content: 'MT_GEN0' } });
      const inA = await kc.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: { targetActorId: 'w-midturn', senderId: 'user', kind: 'input', payload: { text: 'TASK_A' } },
      });
      let seqB = 0;

      // Intercept Step 1 boundary.commit to fire an external compact right before Step 1 commits!
      const origCommit = runnerClient.commitBoundary.bind(runnerClient);
      let firedCompact = false;
      runnerClient.commitBoundary = (async (boundary: Parameters<BoundaryClient['commitBoundary']>[0]) => {
        if (!firedCompact && boundary.actorId === 'w-midturn' && boundary.expectedContextGeneration === 0) {
          firedCompact = true;
          await kc.request({
            op: 'compact.commit',
            compact: {
              actorId: 'w-midturn',
              notes: [{ id: 'cmp-mt-1', content: 'MT_GEN1_COMPACT', sources: ['mt-n0'] }],
            },
          });
        }
        return origCommit(boundary);
      }) as typeof runnerClient.commitBoundary;

      const toolExec = {
        executeCall: async (batch, tc) => {
          startToolCall(batch, tc, `tool:mt:${tc.callId}`);
          // User sends message B while Step 1 tool is executing -> gets picked up by tool_result_note mid-turn drain!
          const inB = await kc.request<{ inboxSeq: number }>({
            op: 'inbox.post',
            message: { targetActorId: 'w-midturn', senderId: 'user', kind: 'input', payload: { text: 'URGENT_MIDTURN_B' } },
          });
          seqB = inB.inboxSeq;
          const record = finishToolCall(batch, tc.callId, { text: 'step1 tool output', isError: false, exitCode: 0 });
          return { record, outboundInbox: [], endTurn: false };
        },
      } satisfies RunnerToolExecutor;

      let calls = 0;
      const summary = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'w-midturn',
        sessionId: 'sess-mt',
        runtimeMode: 'api',
        midTurnInjectMode: 'tool_result_note',
        maxSteps: 4,
        existingClient: runnerClient,
        toolExecutor: toolExec,
        provider: {
          kind: 'mock',
          async generate(): Promise<ModelResponse> {
            calls += 1;
            if (calls === 1) {
              return {
                text: 'step 1',
                toolCalls: [{ callId: 'tc-mt-1', tool: 'bash', args: { command: 'echo ok' } }],
                usage: { inputTokens: 15, outputTokens: 8, costCents: 2 },
                stopReason: 'tool_calls',
              };
            }
            return {
              text: 'step 2 finished A',
              toolCalls: [],
              usage: { inputTokens: 18, outputTokens: 10, costCents: 2 },
              stopReason: 'stop',
            };
          },
        },
      });
      runnerClient.commitBoundary = origCommit;

      assert.equal(firedCompact, true);
      assert.ok(seqB > 0);
      assert.equal(summary.status, 'completed');
      // A was drained on Step 2; B MUST NOT have been drained on Step 1's compact-conflict commit!
      assert.equal(
        (db.raw.prepare(`SELECT drained_at FROM inbox WHERE seq = ?`).get(inA.inboxSeq) as { drained_at: number | null }).drained_at !== null,
        true,
      );
      assert.equal(
        (db.raw.prepare(`SELECT drained_at FROM inbox WHERE seq = ?`).get(seqB) as { drained_at: number | null }).drained_at,
        null,
        'mid-turn injected message B MUST remain pending (undrained) when Step 1 view entries were discarded on compact conflict',
      );
    } finally {
      await runnerClient.close();
      await kc.close();
      await server.close();
      db.close();
    }
  });

  it('14. independent per-seq circuit breaker (A=X->X trips, B=Y->X retries) and precise recovery banner excluding fresh seq C', async () => {
    const tmp = makeTmpDir('leaf-i3710-r2-p13-cb-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sockPath = path.join(tmp, 'kernel.sock');
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, tracesDir, groupCommitMs: 2 });
    const kc = new KernelClient(sockPath);

    try {
      await server.start();
      await kc.connect();
      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'w-perseq', kind: 'worker', name: 'PerSeq', status: 'idle', model: 'mock/v1' },
      });
      const inA = await kc.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: { targetActorId: 'w-perseq', senderId: 'user', kind: 'input', payload: { text: 'MSG_A' } },
      });
      const inB = await kc.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: { targetActorId: 'w-perseq', senderId: 'user', kind: 'input', payload: { text: 'MSG_B' } },
      });
      const inC = await kc.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: { targetActorId: 'w-perseq', senderId: 'user', kind: 'input', payload: { text: 'MSG_C_FRESH' } },
      });

      // Seed independent prior failure histories:
      // - seq A failed once with error X ("provider_error: schema_x_boom")
      // - seq B failed once with error Y ("provider_error: different_y_boom")
      // - seq C is brand new (0 prior failures)
      const now = Date.now();
      const { normalizeTurnErrorSignature } = await import('../src/index.ts');
      const sigX = normalizeTurnErrorSignature({
        reason: 'provider_error: schema_x_boom',
        detail: 'provider_error: schema_x_boom',
        errorCode: 'provider_error',
      });
      const sigY = normalizeTurnErrorSignature({
        reason: 'provider_error: different_y_boom',
        detail: 'provider_error: different_y_boom',
        errorCode: 'provider_error',
      });
      db.inTransaction(() => {
        db.raw
          .prepare(
            `INSERT INTO turn_attempts (attempt_id, actor_id, turn_id, lease_epoch, attempt_num, max_attempts, status, failure_reason, error_signature, consecutive_same_error, started_at, settled_at, updated_at)
             VALUES ('att-a-1', 'w-perseq', 't-a1', 10, 1, 5, 'failed', 'provider_error: schema_x_boom', ?, 1, ?, ?, ?),
                    ('att-b-1', 'w-perseq', 't-b1', 9, 1, 5, 'failed', 'provider_error: different_y_boom', ?, 1, ?, ?, ?)`,
          )
          .run(sigX, now - 2000, now - 1500, now - 1500, sigY, now - 3000, now - 2500, now - 2500);
        db.raw
          .prepare(
            `INSERT INTO turn_attempt_inbox (attempt_id, actor_id, inbox_seq, attempt_num, status, error_signature, consecutive_same_error, had_progress, failure_reason, updated_at)
             VALUES ('att-a-1', 'w-perseq', ?, 1, 'failed', ?, 1, 0, 'provider_error: schema_x_boom', ?),
                    ('att-b-1', 'w-perseq', ?, 1, 'failed', ?, 1, 0, 'provider_error: different_y_boom', ?)`,
          )
          .run(inA.inboxSeq, sigX, now - 1500, inB.inboxSeq, sigY, now - 2500);
      });

      const observedReqs: ModelRequest[] = [];
      const res = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'w-perseq',
        sessionId: 'sess-perseq',
        runtimeMode: 'api',
        retryMaxAttempts: 5,
        retryMaxSameErrorAttempts: 2,
        retryBackoffMs: [10, 20, 30],
        provider: {
          kind: 'mock',
          async generate(req: ModelRequest): Promise<ModelResponse> {
            observedReqs.push(req);
            throw new Error('schema_x_boom');
          },
        },
      });
      assert.equal(res.status, 'failed');

      // §8.2: Recovery banner MUST list ONLY failed seqs [A, B], NOT fresh seq C!
      const promptText = observedReqs[0]!.messages.map((m) => m.content).join('\n');
      assert.ok(promptText.includes(`Affected inbox seq(s): [${inA.inboxSeq}, ${inB.inboxSeq}].`), `Recovery banner must exclude fresh seq C, got:\n${promptText}`);

      // ONLY seq A (X -> X, consecutive=2) is exhausted & drained;
      // seq B (Y -> X, consecutive=1) and seq C (fresh -> X, consecutive=1) MUST remain undrained!
      assert.deepEqual(res.drainedInboxSeqs, [inA.inboxSeq], 'ONLY seq A should trip same-error circuit breaker');
      assert.equal(
        (db.raw.prepare(`SELECT drained_at FROM inbox WHERE seq = ?`).get(inB.inboxSeq) as { drained_at: number | null }).drained_at,
        null,
        'seq B (prior error Y != X) MUST NOT be circuit-broken by seq A',
      );
      assert.equal(
        (db.raw.prepare(`SELECT drained_at FROM inbox WHERE seq = ?`).get(inC.inboxSeq) as { drained_at: number | null }).drained_at,
        null,
        'fresh seq C MUST remain pending',
      );
    } finally {
      await kc.close();
      await server.close();
      db.close();
    }
  });

  it('15. consecutive 2x repair STALE aborts turn explicitly and NEVER invokes model with un-repaired open tool batch', async () => {
    const tmp = makeTmpDir('leaf-i3710-r2-p17-repair2x-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sockPath = path.join(tmp, 'kernel.sock');
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, tracesDir, groupCommitMs: 2 });
    const kc = new KernelClient(sockPath);
    const runnerClient = new BoundaryClient(sockPath);

    try {
      await server.start();
      await Promise.all([kc.connect(), runnerClient.connect()]);
      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'w-rep2x', kind: 'worker', name: 'Rep2x', status: 'idle', model: 'mock/v1' },
      });

      // Seed an incomplete open tool batch in gen 0
      const seedAcq = await runnerClient.acquireTurn('w-rep2x', 't-seed-rep2x');
      assert.equal(seedAcq.ok, true);
      if (!seedAcq.ok) throw new Error('expected seed acq');
      await runnerClient.commitBoundary({
        actorId: 'w-rep2x',
        turnId: 't-seed-rep2x',
        leaseEpoch: seedAcq.leaseEpoch,
        messages: [
          {
            id: 'msg:old2x:a1',
            role: 'assistant',
            kind: 'assistant',
            summary: 'calling tool',
            meta: { toolCalls: [{ callId: 'tc-rep2x-1', tool: 'bash', args: { command: 'ls' } }] },
          },
        ],
        viewEntries: [{ entryId: 'msg:old2x:a1', entryKind: 'assistant', position: 1, active: true }],
      });
      await runnerClient.releaseTurn('w-rep2x', 't-seed-rep2x', seedAcq.leaseEpoch);

      await kc.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-rep2x', senderId: 'user', kind: 'input', payload: { text: 'go' } },
      });

      // Intercept BOTH repair seal:* attempts and advance view watermark concurrently so BOTH fail STALE!
      const origCommit = runnerClient.commitBoundary.bind(runnerClient);
      let sealIntercepts = 0;
      runnerClient.commitBoundary = (async (boundary: Parameters<BoundaryClient['commitBoundary']>[0]) => {
        if (boundary.idempotencyKey?.startsWith('seal:')) {
          sealIntercepts += 1;
          await kc.request({
            op: 'note.create',
            note: { actorId: 'w-rep2x', id: `wm-race-${sealIntercepts}`, content: `wm race ${sealIntercepts}` },
          });
        }
        return origCommit(boundary);
      }) as typeof runnerClient.commitBoundary;

      let providerCalls = 0;
      const summary = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'w-rep2x',
        sessionId: 'sess-rep2x',
        runtimeMode: 'api',
        existingClient: runnerClient,
        provider: {
          kind: 'mock',
          async generate(): Promise<ModelResponse> {
            providerCalls += 1;
            return { text: 'should never run', toolCalls: [], usage: { inputTokens: 10, outputTokens: 5, costCents: 1 }, stopReason: 'stop' };
          },
        },
      });
      runnerClient.commitBoundary = origCommit;

      assert.equal(sealIntercepts, 2, 'repair must attempt twice before aborting');
      assert.equal(providerCalls, 0, 'MUST NOT invoke model after 2x repair STALE');
      assert.equal(summary.status, 'interrupted');
      assert.match(summary.reason ?? '', /repair_stale_/);
    } finally {
      await runnerClient.close();
      await kc.close();
      await server.close();
      db.close();
    }
  });

  it('16. Harness mid-turn held success matches API (output preserved, spend charged, inbox drained, attempt completed, actor stays held)', async () => {
    const tmp = makeTmpDir('leaf-i3710-r2-p16-hheld-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sockPath = path.join(tmp, 'kernel.sock');
    const settingsPath = path.join(tmp, 'settings.json');
    fs.writeFileSync(settingsPath, JSON.stringify({ runtimeMode: 'agy-cli' }), 'utf8');
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, tracesDir, groupCommitMs: 2 });
    const kc = new KernelClient(sockPath);

    try {
      await server.start();
      await kc.connect();
      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'w-hheld', kind: 'worker', name: 'HarnessHeld', status: 'idle', model: 'agy-cli/gemini-4-neon', workDir: tmp },
      });
      const inH = await kc.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: { targetActorId: 'w-hheld', senderId: 'user', kind: 'input', payload: { text: 'finish work' } },
      });

      const fakeAgyHeld: AgyCliProcessExecutor = async (req) => {
        // Operator holds actor mid-turn while Harness is running
        await kc.request({ op: 'actor.hold', actorId: 'w-hheld', reason: 'operator_hold' });
        req.onEvent({ type: 'session', sessionId: 'sess-hheld-1' });
        req.onEvent({ type: 'usage', scope: 'result', usage: { inputTokens: 100, outputTokens: 40, costCents: 6 } });
        req.onEvent({ type: 'result', sessionId: 'sess-hheld-1', text: 'HARNESS_DONE_DESPITE_HOLD' });
        return { exitCode: 0, stderr: '', durationMs: 5 };
      };

      const summary = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'w-hheld',
        sessionId: 'sess-hheld',
        turnId: 'turn-hheld-1',
        settingsPath,
        agyCliExecutor: fakeAgyHeld,
      });

      assert.equal(summary.status, 'completed');
      assert.equal(summary.finalReplyText, 'HARNESS_DONE_DESPITE_HOLD');
      assert.deepEqual(summary.drainedInboxSeqs, [inH.inboxSeq], 'Harness mid-turn held success MUST drain original inbox');

      const actorRow = db.raw
        .prepare(`SELECT status, spent_cents FROM actors WHERE id = 'w-hheld'`)
        .get() as { status: string; spent_cents: number };
      assert.equal(actorRow.status, 'held', 'actor MUST remain held');
      assert.equal(actorRow.spent_cents, 6, 'spend MUST be persisted');

      const attRow = db.raw
        .prepare(`SELECT status FROM turn_attempts WHERE actor_id = 'w-hheld' AND turn_id = 'turn-hheld-1'`)
        .get() as { status: string };
      assert.equal(attRow.status, 'completed', 'attempt MUST settle as completed');
    } finally {
      await kc.close();
      await server.close();
      db.close();
    }
  });

  it('17. stable accountingId guarantees zero leak on 2x boundary STALE and durable exactly-once accounting across crash after discarded stale call', async () => {
    const tmp = makeTmpDir('leaf-i3710-r2-p15-acct-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sockPath = path.join(tmp, 'kernel.sock');
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, tracesDir, groupCommitMs: 2 });
    const kc = new KernelClient(sockPath);
    const runnerClient = new BoundaryClient(sockPath);

    try {
      await server.start();
      await Promise.all([kc.connect(), runnerClient.connect()]);

      // (a) Call #1 (20c) discarded by mid-call compact -> checkpointed immediately;
      //     Call #2 (25c) hits 2x consecutive BoundaryStale -> finally fallback settles exact remaining 25c (total 45c, NEVER leaked, NEVER double-charged!)
      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'w-acct-2x', kind: 'worker', name: 'Acct2x', status: 'idle', model: 'mock/v1' },
      });
      await kc.request({ op: 'note.create', note: { actorId: 'w-acct-2x', id: 'a2x-n0', content: 'A2X_GEN0' } });
      await kc.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-acct-2x', senderId: 'user', kind: 'input', payload: { text: 'bill exact' } },
      });

      const origCommit = runnerClient.commitBoundary.bind(runnerClient);
      let batchStalesInjected = 0;
      runnerClient.commitBoundary = (async (boundary: Parameters<BoundaryClient['commitBoundary']>[0]) => {
        if (boundary.actorId === 'w-acct-2x' && boundary.idempotencyKey?.startsWith('batch:') && batchStalesInjected < 2) {
          batchStalesInjected += 1;
          await kc.request({
            op: 'compact.commit',
            compact: {
              actorId: 'w-acct-2x',
              notes: [{ id: `cmp-a2x-b${batchStalesInjected}`, content: `CMP_B_${batchStalesInjected}`, sources: ['a2x-n0'] }],
            },
          });
        }
        return origCommit(boundary);
      }) as typeof runnerClient.commitBoundary;

      let callIdx = 0;
      const resA = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'w-acct-2x',
        sessionId: 'sess-acct-2x',
        runtimeMode: 'api',
        existingClient: runnerClient,
        provider: {
          kind: 'mock',
          async generate(): Promise<ModelResponse> {
            callIdx += 1;
            if (callIdx === 1) {
              await kc.request({
                op: 'compact.commit',
                compact: {
                  actorId: 'w-acct-2x',
                  notes: [{ id: 'cmp-a2x-call1', content: 'CMP_CALL1', sources: ['a2x-n0'] }],
                },
              });
              return { text: 'stale 20c', toolCalls: [], usage: { inputTokens: 200, outputTokens: 50, costCents: 20 }, stopReason: 'stop' };
            }
            return { text: 'regen 25c', toolCalls: [], usage: { inputTokens: 250, outputTokens: 60, costCents: 25 }, stopReason: 'stop' };
          },
        },
      });
      runnerClient.commitBoundary = origCommit;

      assert.equal(batchStalesInjected, 2);
      assert.equal(resA.status, 'interrupted', '2x context_generation_changed MUST abort cleanly as non-consuming compact conflict (R5-P1-N1)');
      assert.equal(resA.reason, 'context_compacted_conflict');
      const spentA = (db.raw.prepare(`SELECT spent_cents FROM actors WHERE id = 'w-acct-2x'`).get() as { spent_cents: number }).spent_cents;
      assert.equal(spentA, 45, 'both discarded stale (20c) and 2x-STALE main call (25c) MUST be billed exactly once (45c total)');

      // (b) Crash after discarded stale call (20c), BEFORE regeneration returns:
      //     Discarded call is ALREADY durably committed in provider_spend_accounting, and replaying the same accountingId bills 0 extra!
      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'w-acct-crash', kind: 'worker', name: 'AcctCrash', status: 'idle', model: 'mock/v1' },
      });
      await kc.request({ op: 'note.create', note: { actorId: 'w-acct-crash', id: 'ac-n0', content: 'AC_GEN0' } });
      await kc.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-acct-crash', senderId: 'user', kind: 'input', payload: { text: 'crash mid regen' } },
      });

      let crashCall = 0;
      const resCrash = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'w-acct-crash',
        sessionId: 'sess-acct-crash',
        runtimeMode: 'api',
        provider: {
          kind: 'mock',
          async generate(): Promise<ModelResponse> {
            crashCall += 1;
            if (crashCall === 1) {
              await kc.request({
                op: 'compact.commit',
                compact: {
                  actorId: 'w-acct-crash',
                  notes: [{ id: 'cmp-ac-1', content: 'CMP_AC_1', sources: ['ac-n0'] }],
                },
              });
              return { text: 'discarded before crash', toolCalls: [], usage: { inputTokens: 100, outputTokens: 30, costCents: 20 }, stopReason: 'stop' };
            }
            throw new Error('simulated_crash_during_regeneration');
          },
        },
      });
      assert.equal(resCrash.status, 'failed');
      const spentCrash = (db.raw.prepare(`SELECT spent_cents FROM actors WHERE id = 'w-acct-crash'`).get() as { spent_cents: number }).spent_cents;
      assert.equal(spentCrash, 20, 'discarded 20c call MUST survive crash during regeneration');

      // Replaying same persisted accountingId on a fresh lease charges 0 extra cents (exactly-once!)
      const persistedAcctRow = db.raw
        .prepare(`SELECT accounting_id FROM provider_spend_accounting WHERE actor_id = 'w-acct-crash' LIMIT 1`)
        .get() as { accounting_id: string } | undefined;
      assert.ok(persistedAcctRow?.accounting_id, 'discarded call must be durably recorded in provider_spend_accounting');
      // Clear atomic retry quarantine so replay lease can acquire immediately.
      await kc.request({ op: 'actor.resume', actorId: 'w-acct-crash' });
      const replayAcq = await runnerClient.acquireTurn('w-acct-crash', 't-replay-dedup');
      assert.equal(replayAcq.ok, true);
      if (replayAcq.ok) {
        await runnerClient.commitBoundary({
          actorId: 'w-acct-crash',
          turnId: 't-replay-dedup',
          leaseEpoch: replayAcq.leaseEpoch,
          idempotencyKey: 'brand-new-idem-key-same-acct-id',
          spendItems: [{ accountingId: persistedAcctRow.accounting_id, kind: 'discarded_stale', costCents: 20 }],
        });
        await runnerClient.releaseTurn('w-acct-crash', 't-replay-dedup', replayAcq.leaseEpoch);
      }
      const spentAfterReplay = (db.raw.prepare(`SELECT spent_cents FROM actors WHERE id = 'w-acct-crash'`).get() as { spent_cents: number }).spent_cents;
      assert.equal(spentAfterReplay, 20, 'same accountingId across different idempotencyKey MUST NOT double-charge');
    } finally {
      await runnerClient.close();
      await kc.close();
      await server.close();
      db.close();
    }
  });

  it('18. Kernel maxAttempts authority, unconfirmed failure settlement preserves failed status, and auto-compact generation CAS retries cleanly', async () => {
    const tmp = makeTmpDir('leaf-i3710-r2-p1-policy-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sockPath = path.join(tmp, 'kernel.sock');
    const db = openKernelDb(dbPath);
    // Kernel env sets maxAttempts=2, while Runner env will claim maxAttempts=5!
    const server = new KernelServer(db, {
      socketPath: sockPath,
      tracesDir,
      groupCommitMs: 2,
      env: { ...process.env, LEAF_TURN_RETRY_MAX_ATTEMPTS: '2' },
    });
    const kc = new KernelClient(sockPath);
    const runnerClient = new BoundaryClient(sockPath);

    try {
      await server.start();
      await Promise.all([kc.connect(), runnerClient.connect()]);

      // (a) Runner env=5 vs Kernel env=2 -> Runner MUST adopt Kernel's frozen lock.maxAttempts=2!
      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'w-maxatt', kind: 'worker', name: 'MaxAtt', status: 'idle', model: 'mock/v1' },
      });
      await kc.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-maxatt', senderId: 'user', kind: 'input', payload: { text: 'fail twice' } },
      });
      const r1 = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'w-maxatt',
        sessionId: 'sess-ma-1',
        runtimeMode: 'api',
        env: { ...process.env, LEAF_TURN_RETRY_MAX_ATTEMPTS: '5' },
        retryBackoffMs: [5, 10],
        provider: { kind: 'mock', async generate() { throw new Error('ECONNRESET transient 1'); } },
      });
      assert.equal(r1.retryMaxAttempts, 2, 'Runner MUST use Kernel frozen lock.maxAttempts=2, NOT Runner env=5');
      assert.equal(r1.retryExhausted, false);

      const r2 = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'w-maxatt',
        sessionId: 'sess-ma-2',
        runtimeMode: 'api',
        env: { ...process.env, LEAF_TURN_RETRY_MAX_ATTEMPTS: '5' },
        retryBackoffMs: [5, 10],
        provider: { kind: 'mock', async generate() { throw new Error('ECONNRESET transient 2'); } },
      });
      assert.equal(r2.retryMaxAttempts, 2);
      assert.equal(r2.retryExhausted, true, '2nd attempt must exhaust under Kernel frozen maxAttempts=2');

      // (b) When failure settlement boundary fails, finally MUST release with outcome='failed' (NEVER 'released')!
      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'w-noswallow', kind: 'worker', name: 'NoSwallow', status: 'idle', model: 'mock/v1' },
      });
      await kc.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-noswallow', senderId: 'user', kind: 'input', payload: { text: 'fail settlement' } },
      });
      const origCommit = runnerClient.commitBoundary.bind(runnerClient);
      runnerClient.commitBoundary = (async () => {
        throw new Error('simulated_transient_commit_failure');
      }) as typeof runnerClient.commitBoundary;
      await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'w-noswallow',
        sessionId: 'sess-noswallow',
        turnId: 'turn-noswallow-1',
        runtimeMode: 'api',
        existingClient: runnerClient,
        provider: { kind: 'mock', async generate() { throw new Error('upstream_boom'); } },
      });
      runnerClient.commitBoundary = origCommit;

      const attNoSwallow = db.raw
        .prepare(`SELECT status FROM turn_attempts WHERE actor_id = 'w-noswallow' AND turn_id = 'turn-noswallow-1'`)
        .get() as { status: string };
      assert.equal(attNoSwallow.status, 'failed', 'unconfirmed failure settlement MUST NOT be downgraded to released');

      // (c) Auto-compact with MVCC snapshot + generation CAS + lease fencing retries cleanly after external compact
      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'w-autocmp', kind: 'worker', name: 'AutoCmp', status: 'idle', model: 'mock/v1' },
      });
      await kc.request({ op: 'note.create', note: { actorId: 'w-autocmp', id: 'ac-base-1', content: 'OLD_GEN0_ENTRY' } });
      const acqAuto = await runnerClient.acquireTurn('w-autocmp', 't-autocmp-1');
      assert.equal(acqAuto.ok, true);
      if (!acqAuto.ok) throw new Error('expected acqAuto');
      const ro = new ReadOnlyLocalStore({ dbPath, tracesDir });
      try {
        let llmCalls = 0;
        const autoRes = await executeAutoCompact({
          actorId: 'w-autocmp',
          sessionId: 'sess-ac',
          step: 1,
          attempt: 1,
          contextWindowTokens: 4096,
          turnId: 't-autocmp-1',
          leaseEpoch: acqAuto.leaseEpoch,
          store: {
            getActiveViewEntries: (id) => ro.view.entries(id, true),
            getMessage: (id) => ro.messages.get(id),
            withReadSnapshot: (fn) => ro.withReadSnapshot(fn),
            readActorContextSnapshot: (id) => ro.readActorContextSnapshot(id),
          },
          pendingInbox: [],
          modelMessages: [{ role: 'user', content: 'work' }],
          fallbackNextViewPos: 1,
          commitCompact: (compact) => runnerClient.commitCompact(compact),
          summarizeWithLlm: async () => {
            llmCalls += 1;
            if (llmCalls === 1) {
              // Concurrent external compact advances gen 0 -> gen 1 while summarizer is running!
              await kc.request({
                op: 'compact.commit',
                compact: {
                  actorId: 'w-autocmp',
                  notes: [{ id: 'cmp-ext-auto', content: 'EXT_GEN1_DURING_SUMMARIZER', sources: ['ac-base-1'] }],
                },
              });
            }
            return `Auto-compact summary attempt #${llmCalls} preserving all facts and decisions cleanly.`;
          },
        });
        assert.equal(llmCalls, 2, 'auto-compact MUST hit generation CAS STALE and retry once from fresh MVCC snapshot');
        assert.equal(autoRes.contextGeneration, 2, 'retried auto-compact MUST advance to generation 2');
        assert.ok(typeof autoRes.activeWatermarkPos === 'number' && autoRes.activeWatermarkPos >= 1);
      } finally {
        ro.close();
        await runnerClient.releaseTurn('w-autocmp', 't-autocmp-1', acqAuto.leaseEpoch);
      }
    } finally {
      await runnerClient.close();
      await kc.close();
      await server.close();
      db.close();
    }
  });

  it('19. Harness self-compact G1 -> external compact G2 MUST NOT drain, complete, emit outbound, or close Worker', async () => {
    const tmp = makeTmpDir('leaf-i3710-r3-p01-sticky-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sockPath = path.join(tmp, 'kernel.sock');
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, tracesDir, groupCommitMs: 1 });
    await server.start();
    const kc = new KernelClient(sockPath);
    const runnerClient = new BoundaryClient(sockPath);
    await kc.connect();
    await runnerClient.connect();

    try {
      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'worker-r3-sticky', kind: 'worker', name: 'WorkerSticky', status: 'idle', model: 'agy/mock', workDir: tmp },
      });
      await kc.request({ op: 'note.create', note: { actorId: 'worker-r3-sticky', id: 'ds-n0', content: 'GEN0_NOTE' } });
      await kc.request({
        op: 'inbox.post',
        message: { targetActorId: 'worker-r3-sticky', senderId: 'user', kind: 'input', payload: { text: 'worker sticky test' } },
      });

      // Intercept first boundary.commit after self-compact G1 to inject an EXTERNAL compact G2 right before commit!
      let injectedExtG2 = false;
      const origCommit = runnerClient.commitBoundary.bind(runnerClient);
      runnerClient.commitBoundary = (async (boundary) => {
        if (!injectedExtG2 && boundary.actorId === 'worker-r3-sticky') {
          injectedExtG2 = true;
          await kc.request({
            op: 'compact.commit',
            compact: {
              actorId: 'worker-r3-sticky',
              notes: [{ id: 'cmp-ext-g2', content: 'EXTERNAL_G2_NO_RECEIPT', sources: ['ds-n0'] }],
            },
          });
        }
        return await origCommit(boundary);
      }) as typeof runnerClient.commitBoundary;

      const agyExec: AgyCliProcessExecutor = async ({ env }) => {
        // Perform a legitimate SELF compact G1 carrying exact (LEAF_TURN_ID, LEAF_LEASE_EPOCH)
        await kc.request({
          op: 'compact.commit',
          compact: {
            actorId: 'worker-r3-sticky',
            turnId: env.LEAF_TURN_ID,
            leaseEpoch: Number(env.LEAF_LEASE_EPOCH),
            notes: [{ id: 'cmp-self-g1', content: 'SELF_G1_VALID_RECEIPT', sources: ['ds-n0'] }],
          },
        });
        return { exitCode: 0, output: 'done after self compact', stderr: '', durationMs: 10, aborted: false, timedOut: false };
      };

      const res = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'worker-r3-sticky',
        sessionId: 'sess-r3-sticky',
        runtimeMode: 'agy-cli',
        existingClient: runnerClient,
        agyCliExecutor: agyExec,
      });

      assert.equal(injectedExtG2, true, 'external compact G2 must have raced before first boundary.commit');
      assert.equal(res.status, 'interrupted');
      assert.equal(res.reason, 'context_compacted_conflict');
      assert.deepEqual(res.drainedInboxSeqs, [], 'external G2 after self G1 MUST NOT drain inbox');

      const pending = db.raw
        .prepare(`SELECT COUNT(*) AS c FROM inbox WHERE target_actor_id = 'worker-r3-sticky' AND drained_at IS NULL`)
        .get() as { c: number };
      assert.equal(pending.c, 1, 'inbox message MUST remain pending');

      const actorRow = db.raw
        .prepare(`SELECT status FROM actors WHERE id = 'worker-r3-sticky'`)
        .get() as { status: string };
      assert.notEqual(actorRow.status, 'closed', 'Worker MUST NOT be closed when external G2 invalidated self G1');

      const attRow = db.raw
        .prepare(`SELECT status FROM turn_attempts WHERE actor_id = 'worker-r3-sticky' ORDER BY lease_epoch DESC LIMIT 1`)
        .get() as { status: string };
      assert.notEqual(attRow.status, 'completed', 'attempt MUST NOT be marked completed on external G2');
    } finally {
      await runnerClient.close();
      await kc.close();
      await server.close();
      db.close();
    }
  });

  it('20. auto-compact CAS retry sends fresh MVCC external handoff H11 to summarizer AND preserves post-watermark concurrent note', async () => {
    const tmp = makeTmpDir('leaf-i3710-r3-p03-autocmp-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sockPath = path.join(tmp, 'kernel.sock');
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, tracesDir, groupCommitMs: 1 });
    await server.start();
    const kc = new KernelClient(sockPath);
    const runnerClient = new BoundaryClient(sockPath);
    await kc.connect();
    await runnerClient.connect();

    try {
      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'w-r3-ac', kind: 'worker', name: 'AutoCmpR3', status: 'idle', model: 'mock/v1' },
      });
      await kc.request({ op: 'note.create', note: { actorId: 'w-r3-ac', id: 'ac-old', content: 'OLD_GEN0_BODY '.repeat(1500) } });
      await kc.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-r3-ac', senderId: 'user', kind: 'input', payload: { text: 'trigger auto compact' } },
      });

      const summarizerRequests: ModelRequest[] = [];
      const mainRequests: ModelRequest[] = [];
      let sumCalls = 0;

      // Wrap commitCompact to inject a post-watermark concurrent note right after auto-compact commits
      const origCommitCompact = runnerClient.commitCompact.bind(runnerClient);
      runnerClient.commitCompact = (async (compact) => {
        const reply = await origCommitCompact(compact);
        // Immediately create a concurrent note in the new generation so post-auto-compact rehydration must see it!
        await kc.request({
          op: 'note.create',
          note: { actorId: 'w-r3-ac', id: 'post-wm-concurrent-note', content: 'CONCURRENT_NOTE_AFTER_AUTOCOMPACT' },
        });
        return reply;
      }) as typeof runnerClient.commitCompact;

      const provider: ModelProvider = {
        kind: 'mock',
        async generate(req: ModelRequest): Promise<ModelResponse> {
          if (req.toolChoice === 'none') {
            sumCalls += 1;
            summarizerRequests.push(req);
            if (sumCalls === 1) {
              // Concurrent external compact commits H11 with unique text while attempt 1 summarizer runs!
              await kc.request({
                op: 'compact.commit',
                compact: {
                  actorId: 'w-r3-ac',
                  notes: [
                    {
                      id: 'cmp-ext-h11',
                      content: 'UNIQUE_EXT_HANDOFF_H11_TOKEN_DECISION_KEEP_ME',
                      sources: ['ac-old'],
                    },
                  ],
                },
              });
            }
            return {
              text: `Summarizer output #${sumCalls} preserving UNIQUE_EXT_HANDOFF_H11_TOKEN_DECISION_KEEP_ME and active context.`,
              toolCalls: [],
              usage: { inputTokens: 80, outputTokens: 25, costCents: 0 },
              stopReason: 'stop',
            };
          }
          mainRequests.push(req);
          return {
            text: 'final reply after auto-compact',
            toolCalls: [],
            usage: { inputTokens: 90, outputTokens: 20, costCents: 1 },
            stopReason: 'stop',
          };
        },
      };

      const res = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'w-r3-ac',
        sessionId: 'sess-r3-ac',
        runtimeMode: 'api',
        existingClient: runnerClient,
        contextWindowTokens: 20000,
        compactAtTokens: 4000, // exceeds auto100 threshold while staying within contextWindowTokens so LLM summarizer runs
        provider,
      });

      assert.equal(res.status, 'completed');
      assert.equal(summarizerRequests.length, 2, 'summarizer MUST run twice due to external compact CAS retry');
      const secondReqJoined = summarizerRequests[1]!.messages.map((m) => m.content).join('\n');
      assert.ok(
        secondReqJoined.includes('UNIQUE_EXT_HANDOFF_H11_TOKEN_DECISION_KEEP_ME'),
        `2nd summarizer request MUST include external handoff H11 text, got:\n${secondReqJoined}`,
      );
      assert.ok(mainRequests.length >= 1, 'main model request must run after auto-compact');
      const mainReqJoined = mainRequests[0]!.messages.map((m) => m.content).join('\n');
      assert.ok(
        mainReqJoined.includes('CONCURRENT_NOTE_AFTER_AUTOCOMPACT'),
        `post-auto-compact modelMessages MUST preserve concurrent note, got:\n${mainReqJoined}`,
      );
    } finally {
      await runnerClient.close();
      await kc.close();
      await server.close();
      db.close();
    }
  });

  it('21. real createActorToolExecutor + real ExecdDaemon bash + real ctx compact propagates (turnId, leaseEpoch) AND warm session without setTurnEnv is recycled', async () => {
    const tmp = makeTmpDir('leaf-i3710-r3-p04-execd-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sockPath = path.join(tmp, 'kernel.sock');
    const execdSock = path.join(tmp, 'execd.sock');
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, tracesDir, groupCommitMs: 1 });
    await server.start();
    const execdDaemon = createTestExecdDaemon({
      socketPath: execdSock,
      sandboxMode: 'local',
      env: { ...process.env, LEAF_SANDBOX_MODE: 'local' },
      log: () => {},
    });
    await execdDaemon.start();
    const execdClient = createExecdClient({ socketPath: execdSock });
    const kc = new KernelClient(sockPath);
    await kc.connect();

    const ctxCliEntry = path.resolve(process.cwd(), 'packages/cli/bin/ctx.mjs');
    const toolExecutor = createActorToolExecutor({
      dbPath,
      tracesDir,
      socketPath: sockPath,
      actorId: 'w-execd-lease',
      actorKind: 'worker',
      actorWorkDir: tmp,
      execdClient,
      mode: 'local',
      env: { ...process.env, LEAF_EXECD_SOCK: execdSock, LEAF_SANDBOX_MODE: 'local' },
    });

    try {
      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'w-execd-lease', kind: 'worker', name: 'ExecdLease', status: 'idle', model: 'mock/v1', workDir: tmp },
      });
      await kc.request({ op: 'note.create', note: { actorId: 'w-execd-lease', id: 'ex-n0', content: 'EXECD_BASE_NOTE' } });
      await kc.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-execd-lease', senderId: 'user', kind: 'input', payload: { text: 'run ctx compact via execd' } },
      });

      let stepCalls = 0;
      const res = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'w-execd-lease',
        sessionId: 'sess-execd-lease',
        turnId: 'turn-execd-real-42',
        runtimeMode: 'api',
        toolExecutor,
        env: { ...process.env, LEAF_EXECD_SOCK: execdSock, LEAF_SANDBOX_MODE: 'local' },
        provider: {
          kind: 'mock',
          async generate(): Promise<ModelResponse> {
            stepCalls += 1;
            if (stepCalls === 1) {
              return {
                text: 'Running real ctx compact via execd bash',
                toolCalls: [
                  {
                    callId: 'tc-execd-cmp',
                    tool: 'bash',
                    args: {
                      command: `node ${JSON.stringify(ctxCliEntry)} compact -m "Real execd compact handoff" && echo "SOCK=$LEAF_KERNEL_SOCK TURN=$LEAF_TURN_ID EPOCH=$LEAF_LEASE_EPOCH"`,
                    },
                  },
                ],
                usage: { inputTokens: 60, outputTokens: 20, costCents: 1 },
                stopReason: 'tool_calls',
              };
            }
            return {
              text: 'completed after real execd self-compact',
              toolCalls: [],
              usage: { inputTokens: 40, outputTokens: 15, costCents: 1 },
              stopReason: 'stop',
            };
          },
        },
      });

      assert.equal(res.status, 'completed', `turn must complete cleanly after real execd self-compact, got reason=${res.reason}`);
      const compactRow = db.raw
        .prepare(`SELECT turn_id, meta FROM messages_meta WHERE actor_id = 'w-execd-lease' AND kind = 'compact' ORDER BY created_at DESC LIMIT 1`)
        .get() as { turn_id: string | null; meta: string | null } | undefined;
      assert.ok(compactRow, 'ctx compact via real execd bash MUST commit a compact row');
      const compactMeta = compactRow.meta ? (JSON.parse(compactRow.meta) as Record<string, unknown>) : {};
      assert.equal(compactRow.turn_id, 'turn-execd-real-42', 'compact row MUST carry exact active turnId');
      assert.equal(compactMeta.compactTurnId, 'turn-execd-real-42', 'compact receipt MUST carry exact active compactTurnId');
      assert.ok(
        typeof compactMeta.compactLeaseEpoch === 'number' && compactMeta.compactLeaseEpoch > 0,
        `compact receipt MUST carry positive active compactLeaseEpoch, got ${String(compactMeta.compactLeaseEpoch)}`,
      );
      // Verify LEAF_KERNEL_SOCK was stripped while LEAF_TURN_ID/LEAF_LEASE_EPOCH were propagated
      const toolRow = db.raw
        .prepare(`SELECT summary FROM messages_meta WHERE actor_id = 'w-execd-lease' AND role = 'tool' LIMIT 1`)
        .get() as { summary: string } | undefined;
      assert.ok(toolRow?.summary.includes('SOCK= TURN=turn-execd-real-42 EPOCH='), `execd bash must strip LEAF_KERNEL_SOCK and inject lease env, got: ${toolRow?.summary}`);

      // (b) Warm session without `setTurnEnv` (`supportsPerTurnEnv: false`) MUST recycle on new leaseEpoch
      const lifecycle = new PersistentWorkerLifecycleManager({ idleHibernationMs: 60_000 });
      let closedWarm = false;
      lifecycle.beginTurn('w-warm-noenv', {
        turnId: 't-warm-1',
        leaseEpoch: 1,
        requiresPerTurnLeaseEnv: true,
        driverId: 'mock',
        continuationKey: 'mock',
        worktreeRoot: tmp,
      });
      await lifecycle.onTurnEnd('w-warm-noenv', {
        turnId: 't-warm-1',
        sessionId: 'ext-sid-warm-1',
        sessionHandle: { runtimeId: null, abortTurn: async () => {},
          driverId: 'mock',
          continuationKey: 'mock',
          worktreeRoot: tmp,
          externalSessionId: 'ext-sid-warm-1',
          supportsPerTurnEnv: false,
          isExited: () => closedWarm,
          closeProcess: async () => { closedWarm = true; },
        },
      });
      const b2 = lifecycle.beginTurn('w-warm-noenv', {
        turnId: 't-warm-2',
        leaseEpoch: 2,
        requiresPerTurnLeaseEnv: true,
        driverId: 'mock',
        continuationKey: 'mock',
        worktreeRoot: tmp,
        resumeSessionId: 'ext-sid-warm-1',
      });
      assert.equal(b2.reusedWarmSession, false, 'warm session lacking setTurnEnv MUST NOT be reused across turns with new leaseEpoch');
      assert.equal(b2.recycledReason, 'rescope_preserve_session');
      assert.equal(b2.resumeSessionId, 'ext-sid-warm-1', 'recycling preserves external sessionId for --resume');
      if (b2.detachedClosePromise) await b2.detachedClosePromise;
      assert.equal(closedWarm, true);

      // (c) Persistent execd delegate across T1/E1 and T2/E2 via PersistentCtxProxyForwarder + RunnerCtxProxy!
      // Retained child retains Turn 1's static LEAF_TURN_ID / LEAF_LEASE_EPOCH env; proxy authoritatively stamps live lease!
      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'w-proxy-persist', kind: 'worker', name: 'ProxyPersist', status: 'idle', model: 'mock/v1', workDir: tmp },
      });
      await kc.request({ op: 'note.create', note: { actorId: 'w-proxy-persist', id: 'pp-n0', content: 'PP_BASE' } });

      const runCtxCompactOverSock = (proxySock: string, staticEnv: Record<string, string>, msg: string) =>
        new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
          const childEnv: NodeJS.ProcessEnv = {
            ...process.env,
            LEAF_CTX_PROXY_SOCK: proxySock,
            LEAF_STATE_DB: dbPath,
            LEAF_TRACES_DIR: tracesDir,
            LEAF_ACTOR_ID: 'w-proxy-persist',
            ...staticEnv,
          };
          delete childEnv.LEAF_KERNEL_SOCK;
          delete childEnv.LEAF_KERNEL_SOCKET;
          const proc = spawn(process.execPath, [ctxCliEntry, 'compact', '-m', msg], {
            env: childEnv,
            stdio: ['ignore', 'pipe', 'pipe'],
          });
          let stdout = '';
          let stderr = '';
          proc.stdout.on('data', (c) => { stdout += String(c); });
          proc.stderr.on('data', (c) => { stderr += String(c); });
          proc.on('error', reject);
          proc.on('exit', (code) => resolve({ code, stdout, stderr }));
        });

      const acqT1 = await kc.request<AcquireTurnResult>({
        op: 'turn.acquire',
        actorId: 'w-proxy-persist',
        turnId: 'turn-persist-1',
      });
      assert.equal(acqT1.ok, true);
      if (!acqT1.ok) throw new Error('expected acqT1');

      const proxyT1 = await startRunnerCtxProxy({
        kernelSockPath: sockPath,
        actorId: 'w-proxy-persist',
        actorKind: 'worker',
        executionLease: { turnId: 'turn-persist-1', leaseEpoch: acqT1.leaseEpoch },
      });
      const forwarder = new PersistentCtxProxyForwarder(proxyT1.proxySocketPath!);
      await forwarder.start();
      const childStaticEnv = {
        LEAF_TURN_ID: 'turn-persist-1',
        LEAF_LEASE_EPOCH: String(acqT1.leaseEpoch),
      };
      try {
        // Turn 1 compact -> authoritative (turn-persist-1, E1)
        const c1 = await runCtxCompactOverSock(forwarder.socketPath, childStaticEnv, 'Persistent T1 handoff');
        assert.equal(c1.code, 0, `Turn 1 proxy compact must succeed, stderr=${c1.stderr}`);
        const rowT1 = db.raw
          .prepare(`SELECT turn_id, meta FROM messages_meta WHERE actor_id = 'w-proxy-persist' AND kind = 'compact' ORDER BY created_at DESC LIMIT 1`)
          .get() as { turn_id: string | null; meta: string | null } | undefined;
        const metaT1 = rowT1?.meta ? (JSON.parse(rowT1.meta) as Record<string, unknown>) : {};
        assert.equal(rowT1?.turn_id, 'turn-persist-1');
        assert.equal(Number(metaT1.compactLeaseEpoch), acqT1.leaseEpoch);

        // Idle between turns: clear proxy executionLease -> self-compact MUST be rejected (TURN_NOT_OWNED)!
        proxyT1.proxy!.setExecutionLease(null);
        const cIdle = await runCtxCompactOverSock(forwarder.socketPath, childStaticEnv, 'Illegal idle compact');
        assert.notEqual(cIdle.code, 0, 'idle retained proxy with cleared executionLease MUST reject self-compact');
        assert.match(cIdle.stderr, /no active execution lease|TURN_NOT_OWNED/i);

        await kc.request({ op: 'turn.release', actorId: 'w-proxy-persist', turnId: 'turn-persist-1', leaseEpoch: acqT1.leaseEpoch });
        await proxyT1.close();

        // Turn 2: retarget forwarder to Turn 2's RunnerCtxProxy (T2, E2) while child STILL carries Turn 1's static env!
        const acqT2 = await kc.request<AcquireTurnResult>({
          op: 'turn.acquire',
          actorId: 'w-proxy-persist',
          turnId: 'turn-persist-2',
        });
        assert.equal(acqT2.ok, true);
        if (!acqT2.ok) throw new Error('expected acqT2');
        assert.ok(acqT2.leaseEpoch > acqT1.leaseEpoch);

        const proxyT2 = await startRunnerCtxProxy({
          kernelSockPath: sockPath,
          actorId: 'w-proxy-persist',
          actorKind: 'worker',
          executionLease: { turnId: 'turn-persist-2', leaseEpoch: acqT2.leaseEpoch },
        });
        try {
          forwarder.setTarget(proxyT2.proxySocketPath!);
          const c2 = await runCtxCompactOverSock(forwarder.socketPath, childStaticEnv, 'Persistent T2 handoff');
          assert.equal(c2.code, 0, `Turn 2 proxy compact must succeed with stale child env, stderr=${c2.stderr}`);
          const rowT2 = db.raw
            .prepare(`SELECT turn_id, meta FROM messages_meta WHERE actor_id = 'w-proxy-persist' AND kind = 'compact' ORDER BY created_at DESC LIMIT 1`)
            .get() as { turn_id: string | null; meta: string | null } | undefined;
          const metaT2 = rowT2?.meta ? (JSON.parse(rowT2.meta) as Record<string, unknown>) : {};
          assert.equal(rowT2?.turn_id, 'turn-persist-2', 'Turn 2 compact MUST carry T2 authoritative receipt');
          assert.equal(Number(metaT2.compactLeaseEpoch), acqT2.leaseEpoch, 'Turn 2 compact MUST carry E2 authoritative receipt');
        } finally {
          await proxyT2.close();
          await kc.request({ op: 'turn.release', actorId: 'w-proxy-persist', turnId: 'turn-persist-2', leaseEpoch: acqT2.leaseEpoch });
        }
      } finally {
        await forwarder.close();
        await proxyT1.close();
      }
    } finally {
      await toolExecutor.forceClose?.().catch(() => {});
      await execdClient.close().catch(() => {});
      await execdDaemon.close().catch(() => {});
      await kc.close();
      await server.close();
      db.close();
    }
  });

  it('22. Worker hitMaxSteps + external compact MUST NOT close Worker with pending inbox, AND non-final tool + external compact drops outboundInbox/waits', async () => {
    const tmp = makeTmpDir('leaf-worker-compact-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sockPath = path.join(tmp, 'kernel.sock');
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, tracesDir, groupCommitMs: 1 });
    await server.start();
    const kc = new KernelClient(sockPath);
    await kc.connect();

    try {
      // (a) worker hits maxSteps on Step 1 tool call while external compact lands
      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'worker-r3-max', kind: 'worker', name: 'WorkerMax', status: 'idle', model: 'mock/v1' },
      });
      await kc.request({ op: 'note.create', note: { actorId: 'worker-r3-max', id: 'dm-n0', content: 'WORKER_GEN0' } });
      await kc.request({
        op: 'inbox.post',
        message: { targetActorId: 'worker-r3-max', senderId: 'user', kind: 'input', payload: { text: 'worker work' } },
      });

      const workerExec = {
        executeCall: async (batch, spec) => {
          startToolCall(batch, spec, `tool:${spec.callId}`);
          // External compact (no lease receipt!) lands during the tool execution on maxSteps!
          await kc.request({
            op: 'compact.commit',
            compact: {
              actorId: 'worker-r3-max',
              notes: [{ id: 'cmp-worker-max', content: 'EXT_COMPACT_DURING_WORKER_MAXSTEPS', sources: ['dm-n0'] }],
            },
          });
          const record = finishToolCall(batch, spec.callId, { text: 'tool ran', isError: false });
          return { record, outboundInbox: [], endTurn: false };
        },
      } satisfies RunnerToolExecutor;

      const workerRes = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'worker-r3-max',
        sessionId: 'sess-worker-max',
        runtimeMode: 'api',
        maxSteps: 1,
        toolExecutor: workerExec,
        provider: {
          kind: 'mock',
          async generate(): Promise<ModelResponse> {
            return {
              text: 'running tool on max step',
              toolCalls: [{ callId: 'tc-dm-1', tool: 'read', args: { path: 'a.txt' } }],
              usage: { inputTokens: 30, outputTokens: 10, costCents: 1 },
              stopReason: 'tool_calls',
            };
          },
        },
      });
      assert.equal(workerRes.status, 'interrupted');
      assert.equal(workerRes.reason, 'context_compacted_conflict');
      const workerActor = db.raw.prepare(`SELECT status FROM actors WHERE id = 'worker-r3-max'`).get() as { status: string };
      assert.notEqual(workerActor.status, 'closed', 'Worker MUST NOT be closed when hitMaxSteps hits external compact conflict');
      const workerPending = db.raw
        .prepare(`SELECT COUNT(*) AS c FROM inbox WHERE target_actor_id = 'worker-r3-max' AND drained_at IS NULL`)
        .get() as { c: number };
      assert.equal(workerPending.c, 1, 'Worker inbox MUST remain pending');

      // (b) Canonical timer wait + outboundInbox with POSITIVE control AND external-compact conflict!
      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'w-nonfinal-ok', kind: 'worker', name: 'NonFinalOk', status: 'idle', model: 'mock/v1' },
      });
      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'w-nonfinal-drop', kind: 'worker', name: 'NonFinalDrop', status: 'idle', model: 'mock/v1' },
      });
      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'target-peer-ok', kind: 'worker', name: 'PeerOk', status: 'idle', model: 'mock/v1' },
      });
      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'target-peer', kind: 'worker', name: 'Peer', status: 'idle', model: 'mock/v1' },
      });
      // Positive control (no external compact): canonical timer wait + outboundInbox BOTH persist!
      await kc.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-nonfinal-ok', senderId: 'user', kind: 'input', payload: { text: 'positive control' } },
      });
      let okCalls = 0;
      const okExec: RunnerToolExecutor = {
        executeCall: async (batch, spec) => {
          startToolCall(batch, spec, `tool:${spec.callId}`);
          const record = finishToolCall(batch, spec.callId, { text: 'ok side effects', isError: false });
          return {
            record,
            outboundInbox: [
              { targetActorId: 'target-peer-ok', senderId: 'w-nonfinal-ok', kind: 'message', payload: { text: 'VALID_OUTBOUND_PERSISTS' } },
            ],
            waits: [{ id: 'wait-canonical-ok', actorId: 'w-nonfinal-ok', waitKind: 'until', untilAt: Date.now() + 60_000 }],
            endTurn: false,
          };
        },
      };
      const okRes = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'w-nonfinal-ok',
        sessionId: 'sess-nf-ok',
        runtimeMode: 'api',
        maxSteps: 3,
        toolExecutor: okExec,
        provider: {
          kind: 'mock',
          async generate(): Promise<ModelResponse> {
            okCalls += 1;
            if (okCalls === 1) {
              return {
                text: 'step 1 ok',
                toolCalls: [{ callId: 'tc-ok-1', tool: 'read', args: { path: 'x.txt' } }],
                usage: { inputTokens: 30, outputTokens: 10, costCents: 1 },
                stopReason: 'tool_calls',
              };
            }
            return { text: 'done ok', toolCalls: [], usage: { inputTokens: 20, outputTokens: 5, costCents: 1 }, stopReason: 'stop' };
          },
        },
      });
      assert.equal(okRes.status, 'completed');
      assert.equal(
        (db.raw.prepare(`SELECT COUNT(*) AS c FROM inbox WHERE target_actor_id = 'target-peer-ok'`).get() as { c: number }).c,
        1,
        'positive control: valid outboundInbox MUST persist without conflict',
      );
      assert.equal(
        (db.raw.prepare(`SELECT COUNT(*) AS c FROM actor_waits WHERE actor_id = 'w-nonfinal-ok' AND id = 'wait-canonical-ok'`).get() as { c: number }).c,
        1,
        'positive control: canonical timer wait MUST persist without conflict',
      );

      // Conflict case: identical canonical timer wait + outboundInbox under external compact -> NEITHER persists!
      await kc.request({ op: 'note.create', note: { actorId: 'w-nonfinal-drop', id: 'nf-n0', content: 'NF_GEN0' } });
      await kc.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-nonfinal-drop', senderId: 'user', kind: 'input', payload: { text: 'non-final tool' } },
      });

      let nfCalls = 0;
      const nonFinalExec: RunnerToolExecutor = {
        executeCall: async (batch, spec) => {
          startToolCall(batch, spec, `tool:${spec.callId}`);
          await kc.request({
            op: 'compact.commit',
            compact: {
              actorId: 'w-nonfinal-drop',
              notes: [{ id: 'cmp-nf-ext', content: 'EXT_COMPACT_NONFINAL', sources: ['nf-n0'] }],
            },
          });
          const record = finishToolCall(batch, spec.callId, { text: 'deferred side effects', isError: false });
          return {
            record,
            outboundInbox: [
              { targetActorId: 'target-peer', senderId: 'w-nonfinal-drop', kind: 'message', payload: { text: 'STALE_OUTBOUND_MUST_DROP' } },
            ],
            waits: [{ id: 'wait-stale-drop', actorId: 'w-nonfinal-drop', waitKind: 'until', untilAt: Date.now() + 60_000 }],
            endTurn: false,
          };
        },
      };

      const nfRes = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'w-nonfinal-drop',
        sessionId: 'sess-nf-drop',
        runtimeMode: 'api',
        maxSteps: 3,
        toolExecutor: nonFinalExec,
        provider: {
          kind: 'mock',
          async generate(): Promise<ModelResponse> {
            nfCalls += 1;
            if (nfCalls === 1) {
              return {
                text: 'non-final step 1',
                toolCalls: [{ callId: 'tc-nf-1', tool: 'read', args: { path: 'x.txt' } }],
                usage: { inputTokens: 30, outputTokens: 10, costCents: 1 },
                stopReason: 'tool_calls',
              };
            }
            return {
              text: 'clean step 2 after rehydration',
              toolCalls: [],
              usage: { inputTokens: 30, outputTokens: 10, costCents: 1 },
              stopReason: 'stop',
            };
          },
        },
      });
      assert.equal(nfRes.status, 'completed');
      const peerInbox = db.raw
        .prepare(`SELECT COUNT(*) AS c FROM inbox WHERE target_actor_id = 'target-peer'`)
        .get() as { c: number };
      assert.equal(peerInbox.c, 0, 'stale outboundInbox from non-final tool under external compact MUST be dropped');
      const waitsCnt = db.raw
        .prepare(`SELECT COUNT(*) AS c FROM actor_waits WHERE actor_id = 'w-nonfinal-drop'`)
        .get() as { c: number };
      assert.equal(waitsCnt.c, 0, 'stale waits from non-final tool under external compact MUST be dropped');
    } finally {
      await kc.close();
      await server.close();
      db.close();
    }
  });

  it('23. same-session different executions bill independently, checkpoint SQL error stops further provider calls, and SIGKILL abrupt abort preserves checkpointed spend', async () => {
    const tmp = makeTmpDir('leaf-i3710-r3-p1-acct-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sockPath = path.join(tmp, 'kernel.sock');
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, tracesDir, groupCommitMs: 1 });
    await server.start();
    const kc = new KernelClient(sockPath);
    await kc.connect();

    try {
      // (a) Two distinct executions sharing exact same sessionId (`sess-shared`) MUST BOTH be billed (20 + 35 = 55c)
      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'w-shared-sess', kind: 'worker', name: 'SharedSess', status: 'idle', model: 'mock/v1', budgetCents: 500 },
      });
      await kc.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-shared-sess', senderId: 'user', kind: 'input', payload: { text: 'exec 1' } },
      });
      const r1 = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'w-shared-sess',
        sessionId: 'sess-shared-id',
        turnId: 't-shared-1',
        initialBatchSeq: 0,
        runtimeMode: 'api',
        provider: {
          kind: 'mock',
          async generate(): Promise<ModelResponse> {
            return { text: 'r1', toolCalls: [], usage: { inputTokens: 50, outputTokens: 10, costCents: 20 }, stopReason: 'stop' };
          },
        },
      });
      assert.equal(r1.status, 'completed');

      await kc.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-shared-sess', senderId: 'user', kind: 'input', payload: { text: 'exec 2' } },
      });
      const r2 = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'w-shared-sess',
        sessionId: 'sess-shared-id',
        turnId: 't-shared-2',
        initialBatchSeq: 10,
        runtimeMode: 'api',
        provider: {
          kind: 'mock',
          async generate(): Promise<ModelResponse> {
            return { text: 'r2', toolCalls: [], usage: { inputTokens: 60, outputTokens: 15, costCents: 35 }, stopReason: 'stop' };
          },
        },
      });
      assert.equal(r2.status, 'completed');
      const sharedSpent = (db.raw.prepare(`SELECT spent_cents FROM actors WHERE id = 'w-shared-sess'`).get() as { spent_cents: number }).spent_cents;
      assert.equal(sharedSpent, 55, 'two distinct executions sharing sessionId MUST bill independently (20 + 35 = 55c)');

      // (b) Checkpoint SQL error MUST abort turn and NEVER invoke provider a 2nd time!
      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'w-chk-err', kind: 'worker', name: 'ChkErr', status: 'idle', model: 'mock/v1', budgetCents: 500 },
      });
      await kc.request({ op: 'note.create', note: { actorId: 'w-chk-err', id: 'ce-n0', content: 'CE_GEN0' } });
      await kc.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-chk-err', senderId: 'user', kind: 'input', payload: { text: 'checkpoint err test' } },
      });
      db.raw.exec(`
        CREATE TRIGGER trg_fail_spend_checkpoint
        BEFORE INSERT ON provider_spend_accounting
        WHEN NEW.actor_id = 'w-chk-err'
        BEGIN
          SELECT RAISE(ABORT, 'simulated_checkpoint_sql_error');
        END;
      `);
      let chkErrProviderCalls = 0;
      try {
        const resChkErr = await runTurnLoop({
          dbPath,
          tracesDir,
          socketPath: sockPath,
          actorId: 'w-chk-err',
          sessionId: 'sess-chk-err',
          runtimeMode: 'api',
          provider: {
            kind: 'mock',
            async generate(): Promise<ModelResponse> {
              chkErrProviderCalls += 1;
              if (chkErrProviderCalls === 1) {
                await kc.request({
                  op: 'compact.commit',
                  compact: {
                    actorId: 'w-chk-err',
                    notes: [{ id: 'cmp-ce-1', content: 'EXT_COMPACT_CHK_ERR', sources: ['ce-n0'] }],
                  },
                });
                return { text: 'stale call 1', toolCalls: [], usage: { inputTokens: 80, outputTokens: 20, costCents: 18 }, stopReason: 'stop' };
              }
              return { text: 'MUST_NOT_BE_CALLED', toolCalls: [], usage: { inputTokens: 80, outputTokens: 20, costCents: 18 }, stopReason: 'stop' };
            },
          },
        });
        assert.equal(resChkErr.status, 'failed');
        assert.equal(chkErrProviderCalls, 1, 'checkpoint SQL error MUST stop turn immediately and NEVER call provider a 2nd time');
      } finally {
        db.raw.exec(`DROP TRIGGER IF EXISTS trg_fail_spend_checkpoint;`);
      }

      // (c) Real abrupt child-process SIGKILL (NO JS finally!) right after discarded checkpoint commits
      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'w-sigkill-chk', kind: 'worker', name: 'SigkillChk', status: 'idle', model: 'mock/v1', budgetCents: 500 },
      });
      await kc.request({ op: 'note.create', note: { actorId: 'w-sigkill-chk', id: 'sk-n0', content: 'SK_GEN0' } });
      await kc.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-sigkill-chk', senderId: 'user', kind: 'input', payload: { text: 'real sigkill after checkpoint' } },
      });

      const childScript = path.join(tmp, 'sigkill-after-checkpoint.mts');
      const runnerIndexUrl = path.resolve(process.cwd(), 'packages/runner/src/index.ts');
      const kernelIndexUrl = path.resolve(process.cwd(), 'packages/kernel/src/index.ts');
      fs.writeFileSync(
        childScript,
        `
        import { KernelClient } from ${JSON.stringify(kernelIndexUrl)};
        import { runTurnLoop } from ${JSON.stringify(runnerIndexUrl)};
        const kc = new KernelClient(${JSON.stringify(sockPath)});
        await kc.connect();
        let calls = 0;
        await runTurnLoop({
          dbPath: ${JSON.stringify(dbPath)},
          tracesDir: ${JSON.stringify(tracesDir)},
          socketPath: ${JSON.stringify(sockPath)},
          actorId: 'w-sigkill-chk',
          sessionId: 'sess-sigkill-chk',
          runtimeMode: 'api',
          provider: {
            kind: 'mock',
            async generate() {
              calls += 1;
              if (calls === 1) {
                await kc.request({
                  op: 'compact.commit',
                  compact: {
                    actorId: 'w-sigkill-chk',
                    notes: [{ id: 'cmp-sk-1', content: 'EXT_BEFORE_SIGKILL', sources: ['sk-n0'] }],
                  },
                });
                return { text: 'discarded call 1', toolCalls: [], usage: { inputTokens: 100, outputTokens: 20, costCents: 24 }, stopReason: 'stop' };
              }
              // Abrupt OS SIGKILL on 2nd call — NO JavaScript finally runs!
              process.kill(process.pid, 'SIGKILL');
              return { text: 'unreachable', toolCalls: [], usage: { inputTokens: 1, outputTokens: 1, costCents: 1 }, stopReason: 'stop' };
            },
          },
        });
        `,
        'utf8',
      );
      const childExit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
        const child = spawn(process.execPath, ['--conditions=@leaf/source', childScript], { env: runnerChildEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
        child.on('error', reject);
        child.on('exit', (code, signal) => resolve({ code, signal }));
      });
      assert.equal(childExit.signal, 'SIGKILL', 'child process MUST terminate abruptly via SIGKILL (no JS finally)');
      await new Promise((r) => setTimeout(r, 40));

      const skSpent = (db.raw.prepare(`SELECT spent_cents FROM actors WHERE id = 'w-sigkill-chk'`).get() as { spent_cents: number }).spent_cents;
      assert.equal(skSpent, 24, 'already-checkpointed 24c spend MUST survive real abrupt SIGKILL with no JS finally');
      const skAcctCount = (
        db.raw.prepare(`SELECT COUNT(*) AS c FROM provider_spend_accounting WHERE actor_id = 'w-sigkill-chk' AND cost_cents = 24`).get() as { c: number }
      ).c;
      assert.equal(skAcctCount, 1);
    } finally {
      await kc.close();
      await server.close();
      db.close();
    }
  });

  it('24. Harness failure boundary failing 2x MUST NOT degrade to released, AND exhausted releaseTurn on reused existingClient leaves NO leaked active lease', async () => {
    const tmp = makeTmpDir('leaf-i3710-r3-p14-settle-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sockPath = path.join(tmp, 'kernel.sock');
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, tracesDir, groupCommitMs: 1 });
    await server.start();
    const kc = new KernelClient(sockPath);
    const reusedClient = new BoundaryClient(sockPath);
    await kc.connect();
    await reusedClient.connect();

    try {
      // (a) Harness 1st boundary STALE + 2nd boundary SQL failure -> EXACTLY 2 commit attempts observed & durable status='failed'!
      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'w-harn-fail2x', kind: 'worker', name: 'HarnFail2x', status: 'idle', model: 'agy/mock', workDir: tmp },
      });
      await kc.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-harn-fail2x', senderId: 'user', kind: 'input', payload: { text: 'harness fail 2x' } },
      });

      const harnClient = new BoundaryClient(sockPath);
      await harnClient.connect();
      const origHarnCommit = harnClient.commitBoundary.bind(harnClient);
      let failBoundaryCount = 0;
      harnClient.commitBoundary = (async (boundary) => {
        if (boundary.actorId === 'w-harn-fail2x') {
          failBoundaryCount += 1;
          if (failBoundaryCount === 1) {
            throw new BoundaryStale(
              'w-harn-fail2x',
              boundary.expectedSyncSeq ?? 0,
              (boundary.expectedSyncSeq ?? 0) + 1,
              'simulated_first_boundary_stale',
              { conflictClass: 'view_watermark_changed', latestViewWatermark: 1 },
            );
          }
          throw new Error(`simulated_second_boundary_sql_failure_${failBoundaryCount}`);
        }
        return await origHarnCommit(boundary);
      }) as typeof harnClient.commitBoundary;

      try {
        const resHarn = await runTurnLoop({
          dbPath,
          tracesDir,
          socketPath: sockPath,
          actorId: 'w-harn-fail2x',
          sessionId: 'sess-harn-fail2x',
          runtimeMode: 'agy-cli',
          existingClient: harnClient,
          agyCliExecutor: async () => ({
            exitCode: 1,
            output: '',
            stderr: 'transient cli crash',
            durationMs: 10,
            aborted: false,
            timedOut: false,
          }),
        });
        assert.equal(resHarn.status, 'failed');
        assert.equal(failBoundaryCount, 2, 'EXACTLY 2 commit attempts (1st STALE + 2nd SQL error) MUST be observed');
        const attRow = db.raw
          .prepare(`SELECT status FROM turn_attempts WHERE actor_id = 'w-harn-fail2x' ORDER BY lease_epoch DESC LIMIT 1`)
          .get() as { status: string } | undefined;
        assert.equal(attRow?.status, 'failed', 'Harness failure boundary failure MUST settle attempt as failed, NOT released');
      } finally {
        await harnClient.close();
      }

      // (b) Two simultaneous HostTurnExecutor actors sharing ONE client;
      // Actor A exhausts releaseTurn (3x) -> shared client MUST NOT close, Actor B stays healthy & completes,
      // A's lease is reclaimed via HostTurnExecutor's retry queue, AND Actor C dispatches afterward without restart!
      await kc.request({ op: 'actor.upsert', actor: { id: 'w-host-a', kind: 'worker', name: 'HostA', status: 'idle', model: 'mock/v1' } });
      await kc.request({ op: 'actor.upsert', actor: { id: 'w-host-b', kind: 'worker', name: 'HostB', status: 'idle', model: 'mock/v1' } });
      await kc.request({ op: 'actor.upsert', actor: { id: 'w-host-c', kind: 'worker', name: 'HostC', status: 'idle', model: 'mock/v1' } });
      await kc.request({ op: 'inbox.post', message: { targetActorId: 'w-host-a', senderId: 'user', kind: 'input', payload: { text: 'actor A' } } });
      await kc.request({ op: 'inbox.post', message: { targetActorId: 'w-host-b', senderId: 'user', kind: 'input', payload: { text: 'actor B' } } });
      await kc.request({ op: 'inbox.post', message: { targetActorId: 'w-host-c', senderId: 'user', kind: 'input', payload: { text: 'actor C' } } });

      let releaseBFn!: () => void;
      const bStarted = new Promise<void>((r) => { releaseBFn = r; });
      let unblockBFn!: () => void;
      const waitUnblockB = new Promise<void>((r) => { unblockBFn = r; });

      const host = await createHostTurnExecutor({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        workerId: 'test-host-shared',
        idleSweepIntervalMs: 0,
        provider: {
          kind: 'mock',
          async generate(req: ModelRequest): Promise<ModelResponse> {
            if (req.sessionId?.includes('host-b')) {
              releaseBFn();
              await waitUnblockB;
              return { text: 'B completed safely', toolCalls: [], usage: { inputTokens: 10, outputTokens: 5, costCents: 1 }, stopReason: 'stop' };
            }
            return { text: `ok ${req.sessionId}`, toolCalls: [], usage: { inputTokens: 10, outputTokens: 5, costCents: 1 }, stopReason: 'stop' };
          },
        },
      });
      await host.connect();
      try {
        const origHostRelease = host.client.releaseTurn.bind(host.client);
        let aReleaseFails = 0;
        let aReleaseTotal = 0;
        host.client.releaseTurn = (async (actorId, turnIdArg, leaseEpochArg, optsArg) => {
          if (actorId === 'w-host-a') {
            aReleaseTotal += 1;
            if (aReleaseFails < 3) {
              aReleaseFails += 1;
              throw new Error(`simulated_host_a_release_err_${aReleaseFails}`);
            }
          }
          return await origHostRelease(actorId, turnIdArg, leaseEpochArg, optsArg);
        }) as typeof host.client.releaseTurn;

        // Start Actor B first and wait until B is mid-turn on the shared HostTurnExecutor.client
        const turnBPromise = host.executeTurn({ actorId: 'w-host-b', sessionId: 'sess-host-b' });
        await bStarted;

        // Now run Actor A concurrently on the SAME shared client; A's 3 inline releaseTurn attempts all fail!
        const resA = await host.executeTurn({ actorId: 'w-host-a', sessionId: 'sess-host-a' });
        assert.equal(resA.summary.status, 'completed');
        assert.equal(aReleaseFails, 3, 'Actor A must have exhausted all 3 inline releaseTurn retries');
        assert.equal(
          host.client.isConnected(),
          true,
          'R5-P0-N1: exhausted releaseTurn for Actor A MUST NOT close shared HostTurnExecutor.client!',
        );

        // Unblock Actor B -> B MUST complete cleanly on the same healthy shared client!
        unblockBFn();
        const resB = await turnBPromise;
        assert.equal(resB.summary.status, 'completed', 'Concurrent Actor B MUST remain healthy and complete');

        // Wait for HostTurnExecutor's background release retry queue to reclaim Actor A's lease
        const deadline = Date.now() + 2500;
        while (server.scheduler.getActiveTurn('w-host-a') !== undefined && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 20));
        }
        assert.equal(
          server.scheduler.getActiveTurn('w-host-a'),
          undefined,
          'Actor A lease MUST be cleanly reclaimed via HostTurnExecutor background retry queue',
        );
        assert.ok(aReleaseTotal >= 4, 'background retry queue must have retried and succeeded on attempt >= 4');

        // Verify host.ensureConnected() works and Actor C dispatches cleanly WITHOUT restarting the host!
        await host.ensureConnected();
        const resC = await host.executeTurn({ actorId: 'w-host-c', sessionId: 'sess-host-c' });
        assert.equal(resC.summary.status, 'completed', 'Actor C MUST dispatch and complete on the same host without restart');
      } finally {
        await host.close();
      }
    } finally {
      await reusedClient.close();
      await kc.close();
      await server.close();
      db.close();
    }
  });

  it('25. post-rebase intermediate compact preserves pending A, API & Harness handshake tool calls share identical non-retryable failed disposition, and heterogeneous recovery banner attributes distinct reasons', async () => {
    const tmp = makeTmpDir('leaf-i3710-r3-p1-misc-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sockPath = path.join(tmp, 'kernel.sock');
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, tracesDir, groupCommitMs: 1 });
    await server.start();
    const kc = new KernelClient(sockPath);
    const rebaseClient = new BoundaryClient(sockPath);
    await kc.connect();
    await rebaseClient.connect();

    try {
      // (a) Rebase commit succeeds -> intermediate external compact lands BEFORE rehydration!
      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'w-rebase-cmp', kind: 'worker', name: 'RebaseCmp', status: 'idle', model: 'mock/v1' },
      });
      await kc.request({ op: 'note.create', note: { actorId: 'w-rebase-cmp', id: 'rb-n0', content: 'RB_GEN0' } });
      await kc.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-rebase-cmp', senderId: 'user', kind: 'input', payload: { text: 'INBOX_A_MUST_SURVIVE_INTERMEDIATE_COMPACT' } },
      });

      let rebaseCommits = 0;
      const origRebaseCommit = rebaseClient.commitBoundary.bind(rebaseClient);
      rebaseClient.commitBoundary = (async (boundary) => {
        const reply = await origRebaseCommit(boundary);
        rebaseCommits += 1;
        // Right after Step 1's rebased commit succeeds (and BEFORE runner re-hydrates!), inject external compact G1!
        if (boundary.actorId === 'w-rebase-cmp' && rebaseCommits === 1) {
          await kc.request({
            op: 'compact.commit',
            compact: {
              actorId: 'w-rebase-cmp',
              notes: [{ id: 'cmp-inter-rb', content: 'INTERMEDIATE_COMPACT_AFTER_REBASE', sources: ['rb-n0'] }],
            },
          });
        }
        return reply;
      }) as typeof rebaseClient.commitBoundary;

      const rbReqs: ModelRequest[] = [];
      let rbStep = 0;
      const rbToolExec = {
        executeCall: async (batch, spec) => {
          startToolCall(batch, spec, `tool:${spec.callId}`);
          // Advance view watermark (without compacting) so Step 1 triggers view_watermark_changed rebase!
          await kc.request({ op: 'note.create', note: { actorId: 'w-rebase-cmp', id: 'rb-wm-note', content: 'CONCURRENT_NOTE_REBASE' } });
          const record = finishToolCall(batch, spec.callId, { text: 'step1 tool ok', isError: false });
          return { record, outboundInbox: [], endTurn: false };
        },
      } satisfies RunnerToolExecutor;

      const rbRes = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'w-rebase-cmp',
        sessionId: 'sess-rebase-cmp',
        runtimeMode: 'api',
        existingClient: rebaseClient,
        toolExecutor: rbToolExec,
        provider: {
          kind: 'mock',
          async generate(req: ModelRequest): Promise<ModelResponse> {
            rbStep += 1;
            rbReqs.push(req);
            if (rbStep === 1) {
              return {
                text: 'step 1 tool',
                toolCalls: [{ callId: 'tc-rb-1', tool: 'read', args: { path: 'f.txt' } }],
                usage: { inputTokens: 30, outputTokens: 10, costCents: 1 },
                stopReason: 'tool_calls',
              };
            }
            return {
              text: 'step 2 saw A and intermediate compact',
              toolCalls: [],
              usage: { inputTokens: 30, outputTokens: 10, costCents: 1 },
              stopReason: 'stop',
            };
          },
        },
      });
      assert.equal(rbRes.status, 'completed');
      assert.equal(rbReqs.length, 2);
      const step2Content = rbReqs[1]!.messages.map((m) => m.content).join('\n');
      assert.ok(
        step2Content.includes('INTERMEDIATE_COMPACT_AFTER_REBASE'),
        'Step 2 MUST see the intermediate compact handoff',
      );
      assert.ok(
        step2Content.includes('INBOX_A_MUST_SURVIVE_INTERMEDIATE_COMPACT'),
        `Step 2 MUST preserve unconsumed pending inbox A after post-rebase intermediate compact, got:\n${step2Content}`,
      );

      // (b) Handshake tool call on API AND Harness produce identical non-retryable failed disposition!
      await kc.request({
        op: 'actor.upsert',
        actor: { id: RELEASE_CANARY_ACTOR_ID, kind: 'worker', name: 'Canary', status: 'idle', model: 'mock/v1', workDir: tmp },
      });
      // API handshake tool violation
      await kc.request({
        op: 'inbox.post',
        message: { targetActorId: RELEASE_CANARY_ACTOR_ID, senderId: 'user', kind: 'input', payload: { text: 'handshake api' } },
      });
      const apiHs = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: RELEASE_CANARY_ACTOR_ID,
        sessionId: 'sess-hs-api',
        runtimeMode: 'api',
        provider: {
          kind: 'mock',
          async generate(): Promise<ModelResponse> {
            return {
              text: 'trying tool in handshake',
              toolCalls: [{ callId: 'tc-hs-1', tool: 'read', args: { path: 'x' } }],
              usage: { inputTokens: 20, outputTokens: 10, costCents: 1 },
              stopReason: 'tool_calls',
            };
          },
        },
      });
      const apiHsAtt = db.raw
        .prepare(`SELECT status, failure_reason FROM turn_attempts WHERE actor_id = ? ORDER BY lease_epoch DESC LIMIT 1`)
        .get(RELEASE_CANARY_ACTOR_ID) as { status: string; failure_reason: string | null };

      // Harness handshake tool violation
      await kc.request({
        op: 'inbox.post',
        message: { targetActorId: RELEASE_CANARY_ACTOR_ID, senderId: 'user', kind: 'input', payload: { text: 'handshake harness' } },
      });
      const harnHs = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: RELEASE_CANARY_ACTOR_ID,
        sessionId: 'sess-hs-harn',
        runtimeMode: 'agy-cli',
        agyCliExecutor: async (req) => {
          req.onEvent({ type: 'tool_start', toolName: 'bash', callId: 'tc-h-hs', ts: Date.now() });
          return { exitCode: 1, signal: null, stderr: '', durationMs: 5, aborted: true, timedOut: false };
        },
      });
      const harnHsAtt = db.raw
        .prepare(`SELECT status, failure_reason FROM turn_attempts WHERE actor_id = ? ORDER BY lease_epoch DESC LIMIT 1`)
        .get(RELEASE_CANARY_ACTOR_ID) as { status: string; failure_reason: string | null };

      assert.equal(apiHs.status, 'failed');
      assert.equal(harnHs.status, 'failed');
      assert.equal(apiHs.reason, 'tool_call_during_handshake');
      assert.equal(harnHs.reason, 'tool_call_during_handshake');
      assert.equal(apiHs.retryAfterMs, undefined, 'API handshake tool violation must be non-retryable');
      assert.equal(harnHs.retryAfterMs, undefined, 'Harness handshake tool violation must be non-retryable (not enter retryPartition)');
      assert.equal(apiHs.drainedInboxSeqs.length, 1);
      assert.equal(harnHs.drainedInboxSeqs.length, 1);
      assert.deepEqual(harnHsAtt, apiHsAtt, 'API and Harness handshake tool violations MUST produce identical turn_attempts settlement');
      assert.equal(harnHsAtt.status, 'failed');
      assert.equal(harnHsAtt.failure_reason, 'tool_call_during_handshake');

      // (c) Heterogeneous recovery banner attributes distinct per-seq reasons & attempts accurately
      const banner = buildInterruptedTurnRecoveryBanner({
        attempt: 3,
        maxAttempts: 4,
        priorReason: 'shared_fallback',
        inboxSeqs: [10, 11],
        interrupted: false,
        perSeqPrior: {
          '10': { attempt: 1, reason: 'reason_X_timeout', interrupted: false, exhausted: false, ts: 100 },
          '11': { attempt: 2, reason: 'reason_Y_disconnect', interrupted: true, exhausted: false, ts: 200 },
        },
      });
      assert.ok(banner.includes('Affected inbox seq(s): [10, 11].'));
      assert.ok(banner.includes('seq [10]: failed (attempt 2/4; prior failure: reason_X_timeout)'));
      assert.ok(banner.includes('seq [11]: was interrupted (attempt 3/4; prior failure: reason_Y_disconnect)'));
    } finally {
      await rebaseClient.close();
      await kc.close();
      await server.close();
      db.close();
    }
  });

  it('26. G10->self G11->external G12 excludes conflicted Harness response from next turn continuity AND G10->external G11->self G12 suppresses stale completion/Worker close', async () => {
    const tmp = makeTmpDir('leaf-r5-p0-n4-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sockPath = path.join(tmp, 'kernel.sock');
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, tracesDir, groupCommitMs: 2 });
    const kc = new KernelClient(sockPath);
    const harnClient = new BoundaryClient(sockPath);

    try {
      await server.start();
      await kc.connect();
      await harnClient.connect();

      // (a) §6 #4: G10 -> self G11 -> external G12 -> next Harness turn MUST NOT see invalidated assistant response!
      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'w-cont-iso', kind: 'worker', name: 'ContIso', status: 'idle', model: 'agy/mock', workDir: tmp },
      });
      await kc.request({ op: 'note.create', note: { actorId: 'w-cont-iso', id: 'ci-n0', content: 'CI_G10_BASE' } });
      await kc.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-cont-iso', senderId: 'user', kind: 'input', payload: { text: 'original task' } },
      });

      const origCommit = harnClient.commitBoundary.bind(harnClient);
      let injectedExtG12 = false;
      harnClient.commitBoundary = (async (boundary) => {
        if (boundary.actorId === 'w-cont-iso' && !injectedExtG12) {
          injectedExtG12 = true;
          await kc.request({
            op: 'compact.commit',
            compact: {
              actorId: 'w-cont-iso',
              notes: [{ id: 'cmp-ci-ext-g12', content: 'EXT_G12_AUTHORITATIVE_HANDOFF', sources: ['cmp-ci-self-g11'] }],
            },
          });
        }
        return await origCommit(boundary);
      }) as typeof harnClient.commitBoundary;

      const execTurn1: AgyCliProcessExecutor = async (req) => {
        await kc.request({
          op: 'compact.commit',
          compact: {
            actorId: 'w-cont-iso',
            turnId: req.env.LEAF_TURN_ID,
            leaseEpoch: Number(req.env.LEAF_LEASE_EPOCH),
            notes: [{ id: 'cmp-ci-self-g11', content: 'SELF_G11_HANDOFF', sources: ['ci-n0'] }],
          },
        });
        req.onEvent({
          type: 'result',
          text: 'INVALIDATED_STALE_CONCLUSION_MUST_NEVER_LEAK_TO_NEXT_TURN',
          ts: Date.now(),
        });
        return {
          exitCode: 0,
          stderr: '',
          durationMs: 10,
          aborted: false,
          timedOut: false,
        };
      };

      const r1 = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'w-cont-iso',
        sessionId: 'sess-ci-1',
        runtimeMode: 'agy-cli',
        existingClient: harnClient,
        agyCliExecutor: execTurn1,
      });
      assert.equal(r1.status, 'interrupted');
      assert.equal(r1.reason, 'context_compacted_conflict');

      const conflictedMsg = db.raw
        .prepare(`SELECT meta FROM messages_meta WHERE actor_id = 'w-cont-iso' AND role = 'assistant' ORDER BY created_at DESC LIMIT 1`)
        .get() as { meta: string | null } | undefined;
      const cMeta = conflictedMsg?.meta ? (JSON.parse(conflictedMsg.meta) as Record<string, unknown>) : {};
      assert.equal(cMeta.compactConflict, true, 'conflicted assistant row must be tagged compactConflict=true');
      assert.equal(cMeta.compactedInTurn, undefined, 'conflicted assistant row must NOT carry compactedInTurn=true');

      // Turn 2: fresh Harness turn building continuity history MUST NOT contain the invalidated response!
      harnClient.commitBoundary = origCommit;
      let turn2Prompt = '';
      const r2 = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'w-cont-iso',
        sessionId: 'sess-ci-2',
        runtimeMode: 'agy-cli',
        existingClient: harnClient,
        agyCliExecutor: async (req) => {
          turn2Prompt = req.stdin ?? '';
          req.onEvent({ type: 'result', text: 'clean turn 2 reply', ts: Date.now() });
          return { exitCode: 0, stderr: '', durationMs: 10, aborted: false, timedOut: false };
        },
      });
      assert.equal(r2.status, 'completed');
      assert.ok(turn2Prompt.includes('EXT_G12_AUTHORITATIVE_HANDOFF'), 'Turn 2 must see G12 handoff');
      assert.equal(
        turn2Prompt.includes('INVALIDATED_STALE_CONCLUSION_MUST_NEVER_LEAK_TO_NEXT_TURN'),
        false,
        'R5-P0-N4: invalidated compact-conflicted assistant response MUST NEVER enter next turn continuity prompt!',
      );

      // (b) §6 #5: G10 -> external G11 -> self G12 (mixed compacts) on worker MUST NOT complete, drain, emit outbound, close Worker, or set compactedInTurn!
      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'worker-mixed-cmp', kind: 'worker', name: 'WorkerMixed', status: 'idle', parentId: 'root', model: 'agy/mock', workDir: tmp },
      });
      await kc.request({ op: 'note.create', note: { actorId: 'worker-mixed-cmp', id: 'dm-n0', content: 'DM_G10' } });
      await kc.request({
        op: 'inbox.post',
        message: { targetActorId: 'worker-mixed-cmp', senderId: 'root', kind: 'message', payload: { text: 'worker mixed' } },
      });

      const rMixed = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'worker-mixed-cmp',
        sessionId: 'sess-dm-mixed',
        runtimeMode: 'agy-cli',
        agyCliExecutor: async (req) => {
          // External G11 lands FIRST
          await kc.request({
            op: 'compact.commit',
            compact: {
              actorId: 'worker-mixed-cmp',
              notes: [{ id: 'cmp-dm-ext-g11', content: 'EXT_G11', sources: ['dm-n0'] }],
            },
          });
          // Then self G12 runs afterward!
          await kc.request({
            op: 'compact.commit',
            compact: {
              actorId: 'worker-mixed-cmp',
              turnId: req.env.LEAF_TURN_ID,
              leaseEpoch: Number(req.env.LEAF_LEASE_EPOCH),
              notes: [{ id: 'cmp-dm-self-g12', content: 'SELF_G12', sources: ['cmp-dm-ext-g11'] }],
            },
          });
          return { exitCode: 0, output: 'stale mixed reply', stderr: '', durationMs: 10, aborted: false, timedOut: false };
        },
      });
      assert.equal(rMixed.status, 'interrupted');
      assert.equal(rMixed.reason, 'context_compacted_conflict');
      const dmActor = db.raw.prepare(`SELECT status FROM actors WHERE id = 'worker-mixed-cmp'`).get() as { status: string };
      assert.notEqual(dmActor.status, 'closed', 'mixed external->self compacts MUST NOT close worker');
      const dmPending = db.raw.prepare(`SELECT COUNT(*) AS c FROM inbox WHERE target_actor_id = 'worker-mixed-cmp' AND drained_at IS NULL`).get() as { c: number };
      assert.equal(dmPending.c, 1, 'mixed external->self compacts MUST preserve pending inbox');
      const dmMsg = db.raw
        .prepare(`SELECT meta FROM messages_meta WHERE actor_id = 'worker-mixed-cmp' AND role = 'assistant' ORDER BY created_at DESC LIMIT 1`)
        .get() as { meta: string | null } | undefined;
      const dmMeta = dmMsg?.meta ? (JSON.parse(dmMsg.meta) as Record<string, unknown>) : {};
      assert.equal(dmMeta.compactedInTurn, undefined, 'mixed external->self compacts MUST NOT stamp compactedInTurn=true');
      assert.equal(dmMeta.compactConflict, true);
    } finally {
      await harnClient.close();
      await kc.close();
      await server.close();
      db.close();
    }
  });

  it('27. auto-compact sees same-gen W101 note on attempt 0, preserves post-snapshot note exactly once, and cleanly adopts intervening external G12', async () => {
    const tmp = makeTmpDir('leaf-r5-p0-n3-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sockPath = path.join(tmp, 'kernel.sock');
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, tracesDir, groupCommitMs: 2 });
    const kc = new KernelClient(sockPath);

    try {
      await server.start();
      await kc.connect();

      // (a) §6 #6: Same-generation note N arrives at W101 under G10 BEFORE auto-compact captures snapshot -> summarizer attempt 0 MUST receive N!
      await kc.request({ op: 'actor.upsert', actor: { id: 'w-ac-samegen', kind: 'worker', name: 'ACSameGen', status: 'idle', model: 'mock/v1' } });
      await kc.request({ op: 'note.create', note: { actorId: 'w-ac-samegen', id: 'sg-n0', content: 'BASE_NOTE_W1' } });
      await kc.request({ op: 'inbox.post', message: { targetActorId: 'w-ac-samegen', senderId: 'user', kind: 'input', payload: { text: 'trigger compact' } } });

      let sgCalls = 0;
      let summarizerSawSameGenNote = false;
      const sgRes = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'w-ac-samegen',
        sessionId: 'sess-ac-sg',
        runtimeMode: 'api',
        provider: {
          kind: 'mock',
          async generate(req: ModelRequest): Promise<ModelResponse> {
            sgCalls += 1;
            if (sgCalls === 1) {
              // Same-generation note N arrives at W2 (G0 unchanged!) BEFORE auto-compact captures its snapshot!
              await kc.request({ op: 'note.create', note: { actorId: 'w-ac-samegen', id: 'sg-n1', content: 'SAME_GEN_CONCURRENT_NOTE_N_W101' } });
              throw new Error('context_length_exceeded: maximum context length exceeded');
            }
            if (req.toolChoice === 'none') {
              // Auto-compact summarizer call (CAS attempt 0, same generation G0!)
              summarizerSawSameGenNote = req.messages.some((m) => m.content.includes('SAME_GEN_CONCURRENT_NOTE_N_W101'));
              return {
                text: 'Summary including SAME_GEN_CONCURRENT_NOTE_N_W101 and all active context cleanly.',
                toolCalls: [],
                usage: { inputTokens: 80, outputTokens: 30, costCents: 2 },
                stopReason: 'stop',
              };
            }
            return { text: 'final after same-gen compact', toolCalls: [], usage: { inputTokens: 40, outputTokens: 10, costCents: 1 }, stopReason: 'stop' };
          },
        },
      });
      assert.equal(sgRes.status, 'completed');
      assert.equal(summarizerSawSameGenNote, true, 'R5-P0-N3 (#6): CAS attempt 0 summarizer MUST see same-gen note N covered by committed watermark');

      // (b) §6 #7: Concurrent note M arrives AFTER snapshot capture (during summarizer LLM call) BEFORE compact commit -> M stays active & appears EXACTLY ONCE in next provider request!
      await kc.request({ op: 'actor.upsert', actor: { id: 'w-ac-postsnap', kind: 'worker', name: 'ACPostSnap', status: 'idle', model: 'mock/v1' } });
      await kc.request({ op: 'note.create', note: { actorId: 'w-ac-postsnap', id: 'ps-n0', content: 'PS_BASE' } });
      await kc.request({ op: 'inbox.post', message: { targetActorId: 'w-ac-postsnap', senderId: 'user', kind: 'input', payload: { text: 'post snap compact' } } });

      let psCalls = 0;
      let postCompactReqMsgs: ModelMessage[] = [];
      const psRes = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'w-ac-postsnap',
        sessionId: 'sess-ac-ps',
        runtimeMode: 'api',
        provider: {
          kind: 'mock',
          async generate(req: ModelRequest): Promise<ModelResponse> {
            psCalls += 1;
            if (psCalls === 1) {
              throw new Error('context_length_exceeded: maximum context length exceeded');
            }
            if (req.toolChoice === 'none') {
              // Insert concurrent note M AFTER executeAutoCompact already captured its MVCC snapshot, BEFORE compact.commit!
              await kc.request({ op: 'note.create', note: { actorId: 'w-ac-postsnap', id: 'ps-n-post', content: 'POST_SNAPSHOT_NOTE_M_UNIQUE' } });
              return {
                text: 'Handoff summary of PS_BASE covering pre-snapshot state cleanly for continuation.',
                toolCalls: [],
                usage: { inputTokens: 60, outputTokens: 20, costCents: 1 },
                stopReason: 'stop',
              };
            }
            postCompactReqMsgs = [...req.messages];
            return { text: 'done post-snap', toolCalls: [], usage: { inputTokens: 40, outputTokens: 10, costCents: 1 }, stopReason: 'stop' };
          },
        },
      });
      assert.equal(psRes.status, 'completed');
      const mOccurrences = postCompactReqMsgs.filter((m) => m.content.includes('POST_SNAPSHOT_NOTE_M_UNIQUE')).length;
      assert.equal(mOccurrences, 1, 'R5-P0-N3 (#7): post-snapshot concurrent note M MUST remain active and appear EXACTLY ONCE in next provider request');

      // (c) §6 #8: External G12 lands BETWEEN internal G11 auto-compact reply and post-compact rehydration ->
      // frozen anchor, generation, active messages (NO pre-G11 tool tail!), and pending claims MUST agree on G12!
      await kc.request({ op: 'actor.upsert', actor: { id: 'w-ac-g12', kind: 'worker', name: 'ACG12', status: 'idle', model: 'mock/v1' } });
      await kc.request({ op: 'note.create', note: { actorId: 'w-ac-g12', id: 'g12-n0', content: 'G10_BASE' } });
      await kc.request({ op: 'inbox.post', message: { targetActorId: 'w-ac-g12', senderId: 'user', kind: 'input', payload: { text: 'OUTSTANDING_CLAIM_A_G12' } } });

      const g12Client = new BoundaryClient(sockPath);
      await g12Client.connect();
      const origCommitCompact = g12Client.commitCompact.bind(g12Client);
      let injectedG12 = false;
      g12Client.commitCompact = (async (compact) => {
        const reply = await origCommitCompact(compact);
        if (compact.actorId === 'w-ac-g12' && !injectedG12) {
          injectedG12 = true;
          // External G12 commits right after internal G11 reply returns, BEFORE runner-loop rehydrates!
          await kc.request({
            op: 'compact.commit',
            compact: {
              actorId: 'w-ac-g12',
              notes: [{ id: 'cmp-ext-g12-authoritative', content: 'EXTERNAL_G12_CLEAN_HANDOFF', sources: [reply.compactNoteId] }],
            },
          });
        }
        return reply;
      }) as typeof g12Client.commitCompact;

      let g12Calls = 0;
      let reqAfterG12: ModelMessage[] = [];
      try {
        const g12Res = await runTurnLoop({
          dbPath,
          tracesDir,
          socketPath: sockPath,
          actorId: 'w-ac-g12',
          sessionId: 'sess-ac-g12',
          runtimeMode: 'api',
          existingClient: g12Client,
          toolExecutor: {
            executeCall: async (batch, spec) => {
              startToolCall(batch, spec, `tool:${spec.callId}`);
              const record = finishToolCall(batch, spec.callId, { text: 'PRE_G11_TOOL_TAIL_SECRET', isError: false });
              return { record, outboundInbox: [], endTurn: false };
            },
          },
          provider: {
            kind: 'mock',
            async generate(req: ModelRequest): Promise<ModelResponse> {
              g12Calls += 1;
              if (g12Calls === 1) {
                return {
                  text: 'step 1 pre-G11 tool',
                  toolCalls: [{ callId: 'tc-pre-g11', tool: 'read', args: { path: 'a.txt' } }],
                  usage: { inputTokens: 30, outputTokens: 10, costCents: 1 },
                  stopReason: 'tool_calls',
                };
              }
              if (g12Calls === 2) {
                throw new Error('context_length_exceeded: maximum context length exceeded');
              }
              if (req.toolChoice === 'none') {
                return {
                  text: 'Internal G11 summary that will immediately be superseded by external G12.',
                  toolCalls: [],
                  usage: { inputTokens: 40, outputTokens: 20, costCents: 1 },
                  stopReason: 'stop',
                };
              }
              reqAfterG12 = [...req.messages];
              return { text: 'completed cleanly on G12', toolCalls: [], usage: { inputTokens: 40, outputTokens: 10, costCents: 1 }, stopReason: 'stop' };
            },
          },
        });
        assert.equal(g12Res.status, 'completed', 'turn adopting intervening G12 must complete without generation mismatch');
        assert.equal(g12Res.compactNoteId, 'cmp-ext-g12-authoritative', 'compactNoteId MUST adopt G12 anchor, NOT stale G11');
        assert.ok(
          reqAfterG12.some((m) => m.content.includes('EXTERNAL_G12_CLEAN_HANDOFF')),
          'post-rehydration provider request MUST contain G12 handoff',
        );
        assert.ok(
          reqAfterG12.some((m) => m.content.includes('OUTSTANDING_CLAIM_A_G12')),
          'post-rehydration provider request MUST preserve still-undrained claim A',
        );
        assert.equal(
          reqAfterG12.some((m) => m.content.includes('PRE_G11_TOOL_TAIL_SECRET')),
          false,
          'R5-P0-N3 (#8): intervening external G12 MUST NOT mix pre-G11 tool tail into G12!',
        );
      } finally {
        await g12Client.close();
      }
    } finally {
      await kc.close();
      await server.close();
      db.close();
    }
  });

  it('28. Step 2+ rebase+intermediate compact preserves undrained A, AND 2x context_generation_changed near retry exhaustion does NOT exhaust/drain pending claim', async () => {
    const tmp = makeTmpDir('leaf-r5-p1-n1-n2-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sockPath = path.join(tmp, 'kernel.sock');
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, tracesDir, groupCommitMs: 2 });
    const kc = new KernelClient(sockPath);

    try {
      await server.start();
      await kc.connect();

      // (a) Step 1 clears pendingInboxPersist (materializing A into view);
      // Step 2 hits view_watermark_changed rebase + intermediate external compact wiping A -> Step 3 STILL sees A!
      await kc.request({ op: 'actor.upsert', actor: { id: 'w-step2-rebase', kind: 'worker', name: 'Step2Rebase', status: 'idle', model: 'mock/v1' } });
      await kc.request({ op: 'note.create', note: { actorId: 'w-step2-rebase', id: 's2r-n0', content: 'S2R_BASE' } });
      await kc.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-step2-rebase', senderId: 'user', kind: 'input', payload: { text: 'UNDRAINED_STEP2_CLAIM_A' } },
      });

      const s2Client = new BoundaryClient(sockPath);
      await s2Client.connect();
      const origS2Commit = s2Client.commitBoundary.bind(s2Client);
      let s2CommitCount = 0;
      let step2RebaseTriggered = false;
      s2Client.commitBoundary = (async (boundary) => {
        if (boundary.actorId === 'w-step2-rebase' && !boundary.idempotencyKey?.startsWith('acct-checkpoint:')) {
          s2CommitCount += 1;
          // Step 1 commits normally (s2CommitCount === 1), which clears `pendingInboxPersist`!
          if (s2CommitCount === 2 && !step2RebaseTriggered) {
            step2RebaseTriggered = true;
            // On Step 2's first commit attempt, inject a same-gen concurrent note -> triggers view_watermark_changed rebase!
            await kc.request({ op: 'note.create', note: { actorId: 'w-step2-rebase', id: 's2r-wm-bump', content: 'WM_BUMP_STEP2' } });
            return await origS2Commit(boundary);
          }
          if (s2CommitCount === 3) {
            // Step 2's rebased retry commits, and IMMEDIATELY after commit an external compact lands wiping Step 1's view entry for A!
            const reply = await origS2Commit(boundary);
            await kc.request({
              op: 'compact.commit',
              compact: {
                actorId: 'w-step2-rebase',
                notes: [{ id: 'cmp-s2r-inter', content: 'INTERMEDIATE_COMPACT_OMITTING_A', sources: ['s2r-n0'] }],
              },
            });
            return reply;
          }
        }
        return await origS2Commit(boundary);
      }) as typeof s2Client.commitBoundary;

      let s2ProviderCalls = 0;
      let step3Messages: ModelMessage[] = [];
      try {
        const s2Res = await runTurnLoop({
          dbPath,
          tracesDir,
          socketPath: sockPath,
          actorId: 'w-step2-rebase',
          sessionId: 'sess-s2-rebase',
          runtimeMode: 'api',
          maxSteps: 4,
          existingClient: s2Client,
          toolExecutor: {
            executeCall: async (batch, spec) => {
              startToolCall(batch, spec, `tool:${spec.callId}`);
              const record = finishToolCall(batch, spec.callId, { text: `ok-${spec.callId}`, isError: false });
              return { record, outboundInbox: [], endTurn: false };
            },
          },
          provider: {
            kind: 'mock',
            async generate(req: ModelRequest): Promise<ModelResponse> {
              s2ProviderCalls += 1;
              if (s2ProviderCalls === 1) {
                return {
                  text: 'step 1 tool',
                  toolCalls: [{ callId: 'tc-s1', tool: 'read', args: { path: 'a.txt' } }],
                  usage: { inputTokens: 30, outputTokens: 10, costCents: 0 },
                  stopReason: 'tool_calls',
                };
              }
              if (s2ProviderCalls === 2) {
                return {
                  text: 'step 2 tool',
                  toolCalls: [{ callId: 'tc-s2', tool: 'read', args: { path: 'b.txt' } }],
                  usage: { inputTokens: 30, outputTokens: 10, costCents: 0 },
                  stopReason: 'tool_calls',
                };
              }
              step3Messages = [...req.messages];
              return {
                text: 'step 3 final with A',
                toolCalls: [],
                usage: { inputTokens: 30, outputTokens: 10, costCents: 0 },
                stopReason: 'stop',
              };
            },
          },
        });
        assert.equal(s2Res.status, 'completed');
        assert.equal(step2RebaseTriggered, true);
        assert.ok(
          step3Messages.some((m) => m.content.includes('UNDRAINED_STEP2_CLAIM_A')),
          'R5-P1-N2 (#10): Step 3 after Step 2 rebase + intermediate external compact MUST still include undrained inbox A!',
        );
      } finally {
        await s2Client.close();
      }

      // (b) Two consecutive context_generation_changed conflicts near retry exhaustion (attempt 2/2)
      // MUST abort cleanly as non-consuming compact conflict, NEVER exhausting/draining pending inbox!
      await kc.request({ op: 'actor.upsert', actor: { id: 'w-dbl-stale', kind: 'worker', name: 'DblStale', status: 'idle', model: 'mock/v1' } });
      await kc.request({ op: 'note.create', note: { actorId: 'w-dbl-stale', id: 'ds-n0', content: 'DS_BASE' } });
      const dsInbox = await kc.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: { targetActorId: 'w-dbl-stale', senderId: 'user', kind: 'input', payload: { text: 'precious claim near maxAttempts' } },
      });
      // Seed 1 prior failed attempt so current attempt is 2/2 (right at retry exhaustion threshold!)
      const seedAcq = await kc.request<AcquireTurnResult>({ op: 'turn.acquire', actorId: 'w-dbl-stale', turnId: 't-ds-prior-fail' });
      assert.equal(seedAcq.ok, true);
      if (!seedAcq.ok) throw new Error('seedAcq failed');
      await kc.request({
        op: 'boundary.commit',
        boundary: {
          actorId: 'w-dbl-stale',
          turnId: 't-ds-prior-fail',
          leaseEpoch: seedAcq.leaseEpoch,
          idempotencyKey: 'ds-prior-fail-1',
          actorStatus: 'idle',
          turnAttemptSettlement: {
            status: 'failed',
            hadProgress: false,
            errorSignature: 'prior_err',
            consecutiveSameErrorCount: 1,
            failureReason: 'prior_failure',
          },
        },
      });
      await kc.request({ op: 'turn.release', actorId: 'w-dbl-stale', turnId: 't-ds-prior-fail', leaseEpoch: seedAcq.leaseEpoch });

      const dsClient = new BoundaryClient(sockPath);
      await dsClient.connect();
      const origDsCommit = dsClient.commitBoundary.bind(dsClient);
      let dsStales = 0;
      dsClient.commitBoundary = (async (boundary) => {
        if (boundary.actorId === 'w-dbl-stale' && !boundary.idempotencyKey?.startsWith('acct-')) {
          dsStales += 1;
          await kc.request({
            op: 'compact.commit',
            compact: {
              actorId: 'w-dbl-stale',
              notes: [{ id: `cmp-ds-ext-${dsStales}`, content: `EXT_DS_${dsStales}`, sources: ['ds-n0'] }],
            },
          });
        }
        return await origDsCommit(boundary);
      }) as typeof dsClient.commitBoundary;

      try {
        const dsRes = await runTurnLoop({
          dbPath,
          tracesDir,
          socketPath: sockPath,
          actorId: 'w-dbl-stale',
          sessionId: 'sess-ds-2x',
          runtimeMode: 'api',
          retryMaxAttempts: 2,
          existingClient: dsClient,
          provider: {
            kind: 'mock',
            async generate(): Promise<ModelResponse> {
              return { text: 'final reply hitting 2x ext compact', toolCalls: [], usage: { inputTokens: 20, outputTokens: 10, costCents: 3 }, stopReason: 'stop' };
            },
          },
        });
        assert.equal(dsStales, 2, 'must have experienced 2 consecutive context_generation_changed conflicts');
        assert.equal(dsRes.status, 'interrupted');
        assert.equal(dsRes.reason, 'context_compacted_conflict');
        assert.equal(dsRes.retryExhausted, undefined, '2x compact conflict MUST NOT trigger retry exhaustion');
        assert.deepEqual(dsRes.drainedInboxSeqs, [], 'pending claim MUST NOT be drained on 2x compact conflict');
        const stillPending = db.raw
          .prepare(`SELECT COUNT(*) AS c FROM inbox WHERE target_actor_id = 'w-dbl-stale' AND seq = ? AND drained_at IS NULL`)
          .get(dsInbox.inboxSeq) as { c: number };
        assert.equal(stillPending.c, 1, 'R5-P1-N1 (#11): pending claim MUST remain undrained after 2x compact conflict near retry exhaustion');
        const dsAttempt = db.raw
          .prepare(`SELECT status FROM turn_attempts WHERE actor_id = 'w-dbl-stale' ORDER BY lease_epoch DESC LIMIT 1`)
          .get() as { status: string };
        assert.equal(dsAttempt.status, 'released', '2x compact conflict attempt must settle as released (not failed/exhausted)');
      } finally {
        await dsClient.close();
      }
    } finally {
      await kc.close();
      await server.close();
      db.close();
    }
  });

  it('29. durable unconfirmed-spend ledger + replay recovery (API & Harness), main-step pre-tool spend checkpoint, and zero message-ID collision across shared sessionId', async () => {
    const tmp = makeTmpDir('leaf-r5-p1-n4-n5-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sockPath = path.join(tmp, 'kernel.sock');
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, tracesDir, groupCommitMs: 2 });
    const kc = new KernelClient(sockPath);

    try {
      await server.start();
      await kc.connect();

      // (a) §6 #12a (API): Trigger rejects ALL provider_spend_accounting inserts -> checkpoint + fallback both fail ->
      // durable unconfirmed-spend.ndjson records exact 18c spendItem, turn_attempts logs unconfirmed spend, AND replaying recovers exact 18c!
      await kc.request({ op: 'actor.upsert', actor: { id: 'w-unconf-api', kind: 'worker', name: 'UnconfApi', status: 'idle', model: 'mock/v1', budgetCents: 500 } });
      await kc.request({ op: 'note.create', note: { actorId: 'w-unconf-api', id: 'ua-n0', content: 'UA_BASE' } });
      await kc.request({ op: 'inbox.post', message: { targetActorId: 'w-unconf-api', senderId: 'user', kind: 'input', payload: { text: 'unconf api' } } });
      db.raw.exec(`
        CREATE TRIGGER trg_block_unconf_api
        BEFORE INSERT ON provider_spend_accounting
        WHEN NEW.actor_id = 'w-unconf-api'
        BEGIN
          SELECT RAISE(ABORT, 'simulated_accounting_table_locked');
        END;
      `);
      try {
        const resUa = await runTurnLoop({
          dbPath,
          tracesDir,
          socketPath: sockPath,
          actorId: 'w-unconf-api',
          sessionId: 'sess-unconf-api',
          runtimeMode: 'api',
          provider: {
            kind: 'mock',
            async generate(): Promise<ModelResponse> {
              await kc.request({ op: 'compact.commit', compact: { actorId: 'w-unconf-api', notes: [{ id: 'cmp-ua-1', content: 'UA_CMP', sources: ['ua-n0'] }] } });
              return { text: 'stale 18c', toolCalls: [], usage: { inputTokens: 80, outputTokens: 20, costCents: 18 }, stopReason: 'stop' };
            },
          },
        });
        assert.equal(resUa.status, 'failed');
        const attUa = db.raw
          .prepare(`SELECT status, failure_reason FROM turn_attempts WHERE actor_id = 'w-unconf-api' ORDER BY lease_epoch DESC LIMIT 1`)
          .get() as { status: string; failure_reason: string | null };
        assert.equal(attUa.status, 'failed');
        assert.match(attUa.failure_reason ?? '', /Durable spend checkpoint failed|spend_accounting_unconfirmed:18c:/);
        const ledgerEntries = readUnconfirmedSpendLedger(dbPath).filter((e) => e.actorId === 'w-unconf-api');
        assert.equal(ledgerEntries.length, 1, 'durable unconfirmed-spend.ndjson MUST record rejected API spend');
        assert.equal(ledgerEntries[0]!.totalCostCents, 18);
        assert.equal(ledgerEntries[0]!.spendItems[0]!.costCents, 18);
      } finally {
        db.raw.exec(`DROP TRIGGER IF EXISTS trg_block_unconf_api;`);
      }

      // Replay the durable unconfirmed-spend ledger record against Kernel -> exact 18c recovered!
      const apiLedgerEntry = readUnconfirmedSpendLedger(dbPath).find((e) => e.actorId === 'w-unconf-api')!;
      // Clear atomic retry quarantine so reconciliation lease can acquire immediately.
      await kc.request({ op: 'actor.resume', actorId: 'w-unconf-api' });
      const acqReplay = await kc.request<AcquireTurnResult>({ op: 'turn.acquire', actorId: 'w-unconf-api', turnId: 't-reconcile-api' });
      assert.equal(acqReplay.ok, true);
      if (!acqReplay.ok) throw new Error('acqReplay failed');
      await kc.request({
        op: 'boundary.commit',
        boundary: {
          actorId: 'w-unconf-api',
          turnId: 't-reconcile-api',
          leaseEpoch: acqReplay.leaseEpoch,
          idempotencyKey: `reconcile:${apiLedgerEntry.spendItems[0]!.accountingId}`,
          actualCostCents: apiLedgerEntry.totalCostCents,
          spendItems: [...apiLedgerEntry.spendItems],
        },
      });
      await kc.request({ op: 'turn.release', actorId: 'w-unconf-api', turnId: 't-reconcile-api', leaseEpoch: acqReplay.leaseEpoch });
      assert.equal(
        (db.raw.prepare(`SELECT spent_cents FROM actors WHERE id = 'w-unconf-api'`).get() as { spent_cents: number }).spent_cents,
        18,
        'replaying durable unconfirmed-spend ledger entry MUST recover exact 18c in Kernel!',
      );

      // (b) §6 #12b (Harness): Billable Harness turn whose primary + fallback commits are BOTH rejected -> durable unconfirmed-spend ledger records exact 21c!
      await kc.request({ op: 'actor.upsert', actor: { id: 'w-unconf-harn', kind: 'worker', name: 'UnconfHarn', status: 'idle', model: 'agy/mock', budgetCents: 500, workDir: tmp } });
      await kc.request({ op: 'inbox.post', message: { targetActorId: 'w-unconf-harn', senderId: 'user', kind: 'input', payload: { text: 'unconf harness' } } });
      db.raw.exec(`
        CREATE TRIGGER trg_block_unconf_harn
        BEFORE INSERT ON provider_spend_accounting
        WHEN NEW.actor_id = 'w-unconf-harn'
        BEGIN
          SELECT RAISE(ABORT, 'simulated_harness_accounting_rejected');
        END;
      `);
      try {
        const resUh = await runTurnLoop({
          dbPath,
          tracesDir,
          socketPath: sockPath,
          actorId: 'w-unconf-harn',
          sessionId: 'sess-unconf-harn',
          runtimeMode: 'agy-cli',
          agyCliExecutor: async (req) => {
            req.onEvent({
              type: 'result',
              text: 'billable harness work',
              usage: { inputTokens: 100, outputTokens: 50, costCents: 21 },
              ts: Date.now(),
            });
            return {
              exitCode: 0,
              stderr: '',
              durationMs: 10,
              aborted: false,
              timedOut: false,
            };
          },
        });
        assert.equal(resUh.status, 'failed');
        const harnLedger = readUnconfirmedSpendLedger(dbPath).filter((e) => e.actorId === 'w-unconf-harn' && e.source === 'harness');
        assert.equal(harnLedger.length, 1, 'durable unconfirmed-spend.ndjson MUST record rejected Harness spend');
        assert.equal(harnLedger[0]!.totalCostCents, 21);
      } finally {
        db.raw.exec(`DROP TRIGGER IF EXISTS trg_block_unconf_harn;`);
      }

      // (c) Main-step billable spend (15c) is durably checkpointed BEFORE tool execution starts!
      await kc.request({ op: 'actor.upsert', actor: { id: 'w-pretool-chk', kind: 'worker', name: 'PreToolChk', status: 'idle', model: 'mock/v1', budgetCents: 500 } });
      await kc.request({ op: 'inbox.post', message: { targetActorId: 'w-pretool-chk', senderId: 'user', kind: 'input', payload: { text: 'pre-tool checkpoint' } } });
      let spentObservedInsideTool = -1;
      let ptCalls = 0;
      const ptRes = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'w-pretool-chk',
        sessionId: 'sess-pt-chk',
        runtimeMode: 'api',
        toolExecutor: {
          executeCall: async (batch, spec) => {
            startToolCall(batch, spec, `tool:${spec.callId}`);
            spentObservedInsideTool = (
              db.raw.prepare(`SELECT spent_cents FROM actors WHERE id = 'w-pretool-chk'`).get() as { spent_cents: number }
            ).spent_cents;
            const record = finishToolCall(batch, spec.callId, { text: 'tool ran', isError: false });
            return { record, outboundInbox: [], endTurn: false };
          },
        },
        provider: {
          kind: 'mock',
          async generate(): Promise<ModelResponse> {
            ptCalls += 1;
            if (ptCalls === 1) {
              return {
                text: 'step 1 with tool',
                toolCalls: [{ callId: 'tc-pt-1', tool: 'read', args: { path: 'a.txt' } }],
                usage: { inputTokens: 100, outputTokens: 25, costCents: 15 },
                stopReason: 'tool_calls',
              };
            }
            return { text: 'step 2 done', toolCalls: [], usage: { inputTokens: 50, outputTokens: 10, costCents: 5 }, stopReason: 'stop' };
          },
        },
      });
      assert.equal(ptRes.status, 'completed');
      assert.equal(spentObservedInsideTool, 15, 'R4-P2-2: main-step 15c spend MUST be durably checkpointed BEFORE tool execution');
      assert.equal(
        (db.raw.prepare(`SELECT spent_cents FROM actors WHERE id = 'w-pretool-chk'`).get() as { spent_cents: number }).spent_cents,
        20,
        'checkpointed 15c + step 2 5c MUST equal 20c (zero double charge)',
      );

      // (d) Same sessionId, two independent executions with different batch offsets & tool calls ->
      // BOTH assistant & tool messages AND accounting records remain independently intact (ZERO overwrite)!
      await kc.request({ op: 'actor.upsert', actor: { id: 'w-shared-msg', kind: 'worker', name: 'SharedMsg', status: 'idle', model: 'mock/v1', budgetCents: 500 } });
      for (const [idx, offset, cost, label] of [
        [1, 0, 20, 'EXEC_ONE'],
        [2, 10, 35, 'EXEC_TWO'],
      ] as const) {
        await kc.request({
          op: 'inbox.post',
          message: { targetActorId: 'w-shared-msg', senderId: 'user', kind: 'input', payload: { text: `msg-${label}` } },
        });
        let callN = 0;
        const r = await runTurnLoop({
          dbPath,
          tracesDir,
          socketPath: sockPath,
          actorId: 'w-shared-msg',
          sessionId: 'sess-shared-msg-id',
          initialBatchSeq: offset,
          runtimeMode: 'api',
          toolExecutor: {
            executeCall: async (batch, spec) => {
              startToolCall(batch, spec, `tool:${spec.callId}`);
              const record = finishToolCall(batch, spec.callId, { text: `TOOL_OUT_${label}`, isError: false });
              return { record, outboundInbox: [], endTurn: false };
            },
          },
          provider: {
            kind: 'mock',
            async generate(): Promise<ModelResponse> {
              callN += 1;
              if (callN === 1) {
                return {
                  text: `ASST_STEP1_${label}`,
                  toolCalls: [{ callId: `tc-${idx}-1`, tool: 'read', args: { path: `${label}.txt` } }],
                  usage: { inputTokens: 50, outputTokens: 20, costCents: cost },
                  stopReason: 'tool_calls',
                };
              }
              return { text: `ASST_FINAL_${label}`, toolCalls: [], usage: { inputTokens: 20, outputTokens: 10, costCents: 0 }, stopReason: 'stop' };
            },
          },
        });
        assert.equal(r.status, 'completed');
      }
      const sharedMsgRows = db.raw
        .prepare(`SELECT id, role, summary FROM messages_meta WHERE actor_id = 'w-shared-msg' AND role IN ('assistant', 'tool') ORDER BY created_at ASC`)
        .all() as Array<{ id: string; role: string; summary: string }>;
      assert.ok(sharedMsgRows.some((m) => m.role === 'assistant' && m.summary.includes('ASST_STEP1_EXEC_ONE')), 'Execution 1 assistant row MUST remain intact');
      assert.ok(sharedMsgRows.some((m) => m.role === 'assistant' && m.summary.includes('ASST_STEP1_EXEC_TWO')), 'Execution 2 assistant row MUST remain intact');
      assert.ok(sharedMsgRows.some((m) => m.role === 'tool' && m.summary.includes('TOOL_OUT_EXEC_ONE')), 'Execution 1 tool row MUST remain intact');
      assert.ok(sharedMsgRows.some((m) => m.role === 'tool' && m.summary.includes('TOOL_OUT_EXEC_TWO')), 'Execution 2 tool row MUST remain intact');
      assert.equal(
        (db.raw.prepare(`SELECT spent_cents FROM actors WHERE id = 'w-shared-msg'`).get() as { spent_cents: number }).spent_cents,
        55,
      );
    } finally {
      await kc.close();
      await server.close();
      db.close();
    }
  });

  it('30. explicit child consecutiveSameErrorCount=0 survives through real breaker (evaluates 0->1, not 2), AND non-throwing early Harness setup failure settles failed (not released)', async () => {
    const tmp = makeTmpDir('leaf-r5-p1-n3-n7-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sockPath = path.join(tmp, 'kernel.sock');
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, tracesDir, groupCommitMs: 2 });
    const kc = new KernelClient(sockPath);

    try {
      await server.start();
      await kc.connect();

      // (a) Child row has explicit (sig=X, consecutive_same_error=0, had_progress=0) ->
      // real turn.acquire -> priorRetryFromKernelAcquire -> partitionSeqsByRetryDecision on next identical sig=X
      // with maxConsecutiveSameErrorAttempts=2 MUST evaluate consecutiveSameErrorCount=1 (NO early exhaustion)!
      await kc.request({ op: 'actor.upsert', actor: { id: 'w-zero-brk', kind: 'worker', name: 'ZeroBrk', status: 'idle', model: 'mock/v1' } });
      const zMsg = await kc.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: { targetActorId: 'w-zero-brk', senderId: 'user', kind: 'input', payload: { text: 'zero breaker msg' } },
      });
      const acqZ1 = await kc.request<AcquireTurnResult>({ op: 'turn.acquire', actorId: 'w-zero-brk', turnId: 't-zb-1' });
      assert.equal(acqZ1.ok, true);
      if (!acqZ1.ok) throw new Error('acqZ1 failed');
      await kc.request({
        op: 'boundary.commit',
        boundary: {
          actorId: 'w-zero-brk',
          turnId: 't-zb-1',
          leaseEpoch: acqZ1.leaseEpoch,
          idempotencyKey: 'zb-settle-1',
          actorStatus: 'idle',
          turnAttemptSettlement: {
            status: 'failed',
            hadProgress: true,
            errorSignature: 'sig_parent_other',
            consecutiveSameErrorCount: 5,
            failureReason: 'parent_reason',
            perSeqStatus: { [String(zMsg.inboxSeq)]: 'failed' },
            perSeqErrorMeta: {
              [String(zMsg.inboxSeq)]: {
                errorSignature: 'sig_zero_test',
                consecutiveSameErrorCount: 0,
                hadProgress: false,
                failureReason: 'sig_zero_test',
              },
            },
          },
        },
      });
      await kc.request({ op: 'turn.release', actorId: 'w-zero-brk', turnId: 't-zb-1', leaseEpoch: acqZ1.leaseEpoch });

      const acqZ2 = await kc.request<AcquireTurnResult>({ op: 'turn.acquire', actorId: 'w-zero-brk', turnId: 't-zb-2' });
      assert.equal(acqZ2.ok, true);
      if (!acqZ2.ok) throw new Error('acqZ2 failed');
      try {
        assert.equal(acqZ2.priorRetry?.perSeqPrior?.[String(zMsg.inboxSeq)]?.consecutiveSameErrorCount, 0);
        const mappedPrior = priorRetryFromKernelAcquire(acqZ2.priorRetry);
        const policy = resolveTurnRetryPolicy({ maxAttempts: 4, maxConsecutiveSameErrorAttempts: 2 });
        const decision = partitionSeqsByRetryDecision({
          pendingSeqs: [zMsg.inboxSeq],
          seqPriorAttempts: acqZ2.seqPriorAttempts,
          fallbackCurrentAttempt: 2,
          retryPolicy: policy,
          priorRetry: mappedPrior,
          reason: 'sig_zero_test',
          detail: 'sig_zero_test',
          interrupted: false,
          timedOut: false,
          hadProgress: false,
        });
        assert.equal(
          decision.perSeqErrorMeta[String(zMsg.inboxSeq)]?.consecutiveSameErrorCount,
          1,
          'R5-P1-N3 (#14): explicit prior consecutiveSameErrorCount=0 + identical sig MUST advance to 1, NOT 2',
        );
        assert.equal(decision.circuitBreakerTripped, false, 'MUST NOT trip threshold-2 circuit breaker prematurely');
        assert.equal(decision.allExhausted, false);
        assert.equal(decision.willRetryAny, true);
      } finally {
        await kc.request({ op: 'turn.release', actorId: 'w-zero-brk', turnId: 't-zb-2', leaseEpoch: acqZ2.leaseEpoch });
      }

      // (b) Non-throwing early Harness setup failure (missing delegate worktree returning makeResult('failed'))
      // MUST mark failureSettlement so durable turn_attempts settles as 'failed', NOT 'released'!
      const missingDir = path.join(tmp, 'nonexistent-delegate-worktree-dir');
      await kc.request({
        op: 'actor.upsert',
        actor: {
          id: 'w-early-setup-fail',
          kind: 'worker',
          name: 'EarlySetupFail',
          status: 'idle',
          model: 'delegate:codex',
          workDir: missingDir,
        },
      });
      await kc.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-early-setup-fail', senderId: 'user', kind: 'input', payload: { text: 'run in missing worktree' } },
      });
      const resEarly = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'w-early-setup-fail',
        sessionId: 'sess-early-fail',
      });
      assert.equal(resEarly.status, 'failed');
      assert.match(resEarly.reason ?? '', /worktree_missing/);
      const earlyAtt = db.raw
        .prepare(`SELECT status, failure_reason FROM turn_attempts WHERE actor_id = 'w-early-setup-fail' ORDER BY lease_epoch DESC LIMIT 1`)
        .get() as { status: string; failure_reason: string | null } | undefined;
      assert.equal(earlyAtt?.status, 'failed', 'R5-P1-N7: non-throwing early Harness setup failure MUST settle attempt as failed, NOT released');
      assert.match(earlyAtt?.failure_reason ?? '', /worktree_missing/);
    } finally {
      await kc.close();
      await server.close();
      db.close();
    }
  });

  it('dual-capability warm handle (setTurnEnv + warmLeaseProxy) renews proxy on Turn 2, rejects idle, evicts failed refresh, and clears lease even if unsub throws', async () => {
    const tmp = makeTmpDir('leaf-r6-dual-warm-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sockPath = path.join(tmp, 'kernel.sock');
    const workDir = path.join(tmp, 'wt');
    fs.mkdirSync(workDir, { recursive: true });
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, {
      socketPath: sockPath,
      tracesDir,
      groupCommitMs: 2,
      idleSweepIntervalMs: 0,
      walCheckpointIntervalMs: 0,
      casGcIntervalMs: 0,
    });
    await server.start();
    const kc = new KernelClient(sockPath);
    await kc.connect();

    const sendCompactOverProxy = (proxySock: string, actorId: string, label: string): Promise<{ ok: boolean; error?: { code?: string }; result?: { compactNoteId?: string } }> =>
      new Promise((resolve, reject) => {
        const c = net.createConnection(proxySock);
        let buf = '';
        const timer = setTimeout(() => { c.destroy(); reject(new Error('proxy compact timeout')); }, 3000);
        c.once('connect', () => {
          c.write(
            `${JSON.stringify({
              id: `cmp-${label}`,
              op: 'compact.commit',
              compact: {
                actorId,
                notes: [{ id: `note-dual-${label}`, content: `dual-warm ${label}`, sources: ['dual-n0'] }],
                turnId: 'forged',
                leaseEpoch: 999,
              },
            })}\n`,
          );
        });
        c.on('data', (chunk) => {
          buf += chunk.toString('utf8');
          const nl = buf.indexOf('\n');
          if (nl !== -1) {
            clearTimeout(timer);
            c.destroy();
            resolve(JSON.parse(buf.slice(0, nl).trim()) as { ok: boolean; error?: { code?: string }; result?: { compactNoteId?: string } });
          }
        });
        c.once('error', (err) => { clearTimeout(timer); reject(err); });
      });

    const lifecycle = new PersistentWorkerLifecycleManager({ idleHibernationMs: 60_000 });
    let capturedProxySock = '';
    let openCount = 0;
    const setTurnEnvCalls: NodeJS.ProcessEnv[] = [];
    const compactReplies: Array<{ ok: boolean; code?: string }> = [];

    const dualCaps = {
      transport: 'stdio',
      supportsPersistentSession: true,
      supportsStreaming: true,
      supportsResume: true,
      supportsEffort: false,
      supportsPermissionMode: false,
      supportsSteer: 'none', supportsFork: false,
      supportsInteractiveApprovals: false, supportsUserQuestions: false, supportsArtifacts: false,
      attribution: 'none', queue: { durable: false }, refusedOptions: {},
      supportsQueue: false,
      supportsBackgroundTasks: false,
    } as const;
    const dualDriver: HarnessDriver = {
      async probe() { return { available: true, transport: this.transport, driverId: this.id }; },
      id: 'agy-stream-json',
      continuationKey: 'agy',
      transport: 'stdio',
      capabilities: () => dualCaps,
      async open(openOpts) {
        openCount += 1;
        capturedProxySock = openOpts.env?.LEAF_CTX_PROXY_SOCK ?? '';
        const observers = new Set<(rec: RawRecord) => void>();
        let seq = 0;
        let disposed = false;
        const emit = (rec: Omit<Extract<RawRecord, { kind: 'frame' }>, 'seq' | 'receivedAt'>) => {
          const full = { ...rec, seq: ++seq, receivedAt: Date.now() } as RawRecord;
          for (const ob of [...observers]) ob(full);
        };
        const spi: HarnessSessionSpi & { setTurnEnv: (env: NodeJS.ProcessEnv) => void } = {
          driverId: 'agy-stream-json',
          externalSessionId: 'dual-ext-sess-1',
          capabilities: dualCaps,
          pid: 424242,
          setTurnEnv(nextEnv: NodeJS.ProcessEnv) {
            setTurnEnvCalls.push({ ...nextEnv });
          },
          async prompt(input) {
            emit({
              kind: 'frame',
              sessionId: 'dual-ext-sess-1',
              agentPath: [],
              frameType: 'stream-json/turn_started',
              events: [{ type: 'turn_started', inputId: input.inputId }],
              native: {},
            });
            let replyText = 'ok:no-compact';
            if (input.text.includes('DO_COMPACT')) {
              const rep = await sendCompactOverProxy(capturedProxySock, 'w-dual-warm', input.inputId);
              compactReplies.push({ ok: rep.ok, code: rep.error?.code });
              replyText = `ok:${rep.ok}`;
            }
            emit({
              kind: 'frame',
              sessionId: 'dual-ext-sess-1',
              agentPath: [],
              frameType: 'stream-json/result',
              events: [
                { type: 'text_delta', text: replyText },
                { type: 'turn_ended', outcome: 'completed', finalText: replyText },
              ],
              native: {},
            });
            return { ok: true, requestId: input.inputId };
          },
          async queue(input) { return { ok: true, requestId: input.inputId }; },
          async abort() { return { ok: true, requestId: 'abort' }; },
          setInteractionHandler() {},
          subscribeRaw(observer) {
            observers.add(observer);
            return () => { observers.delete(observer); };
          },
          records() { return []; },
          async dispose() { disposed = true; void disposed; },
        };
        return spi;
      },
    };
    const registry = new HarnessDriverRegistry();
    registry.register(dualDriver);

    try {
      const settingsPath = path.join(tmp, 'settings.json');
      fs.writeFileSync(settingsPath, JSON.stringify({ runtimeMode: 'agy-cli' }), 'utf8');
      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'w-dual-warm', kind: 'worker', name: 'DualWarm', status: 'idle', model: 'agy/pro', workDir },
      });
      await kc.request({ op: 'note.create', note: { actorId: 'w-dual-warm', id: 'dual-n0', content: 'DUAL_BASE' } });
      await kc.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-dual-warm', senderId: 'user', kind: 'input', payload: { text: 'turn 1 warm setup' } },
      });
      const t1 = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        settingsPath,
        actorId: 'w-dual-warm',
        sessionId: 'sess-dual-1',
        turnId: 'turn-dual-1',
        runtimeMode: 'agy-cli',
        harnessRegistry: registry,
        harnessDriverId: 'agy-stream-json',
        workerLifecycle: lifecycle,
      });
      assert.equal(t1.status, 'completed', `Turn 1 failed: ${t1.reason} reply=${t1.finalReplyText} openCount=${openCount} proxySock=${capturedProxySock}`);
      assert.equal(openCount, 1);
      assert.ok(capturedProxySock, 'Turn 1 must start runner ctx proxy for warm handle');

      // Idle between Turn 1 and Turn 2: proxy MUST reject self-compact with TURN_NOT_OWNED!
      const idleBetween = await sendCompactOverProxy(capturedProxySock, 'w-dual-warm', 'idle-1');
      assert.equal(idleBetween.ok, false, 'idle self-compact between Turn 1 and Turn 2 MUST be rejected');
      assert.equal(idleBetween.error?.code, 'TURN_NOT_OWNED');

      // Turn 2 reusing the EXACT SAME dual-capability warm handle (both setTurnEnv AND warmLeaseProxy!)
      // Without Fix #1, `||` short-circuits on `typeof updateTurnEnvFn === 'function'`, leaving
      // warmLeaseProxy.executionLease === null and deterministically failing Turn 2 self-compact!
      await kc.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-dual-warm', senderId: 'user', kind: 'input', payload: { text: 'turn 2 DO_COMPACT' } },
      });
      const t2 = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        settingsPath,
        actorId: 'w-dual-warm',
        sessionId: 'sess-dual-2',
        turnId: 'turn-dual-2',
        runtimeMode: 'agy-cli',
        harnessRegistry: registry,
        harnessDriverId: 'agy-stream-json',
        workerLifecycle: lifecycle,
      });
      assert.equal(t2.status, 'completed', `Turn 2 failed: ${t2.reason}`);
      assert.equal(openCount, 1, 'Turn 2 MUST reuse the warm dual-capability handle (no respawn)');
      assert.equal(compactReplies.length, 1);
      assert.equal(compactReplies[0]?.ok, true, `Turn 2 self-compact MUST succeed (proxy refresh NOT short-circuited by setTurnEnv!): ${JSON.stringify(compactReplies[0])}`);

      // Verify Kernel recorded authoritative compact receipt on the compact note for Turn 2 (turn-dual-2, E2)!
      const compactNoteRow = db.raw
        .prepare(`SELECT id, turn_id, meta FROM messages_meta WHERE actor_id = 'w-dual-warm' AND id = 'note-dual-turn-dual-2'`)
        .get() as { id: string; turn_id: string | null; meta: string } | undefined;
      assert.ok(compactNoteRow, 'Kernel must persist compact note for Turn 2');
      const compactMeta = JSON.parse(compactNoteRow.meta) as { compactTurnId?: string; compactLeaseEpoch?: number };
      assert.equal(compactMeta.compactTurnId, 'turn-dual-2', 'compact note must record Turn 2 compactTurnId');
      assert.ok(typeof compactMeta.compactLeaseEpoch === 'number' && compactMeta.compactLeaseEpoch >= 2, `compact note must record Turn 2 compactLeaseEpoch >= 2, got ${compactNoteRow.meta}`);
      assert.ok(setTurnEnvCalls.length >= 2, 'setTurnEnv must also have been updated on Turn 2 and cleared in finally');

      // Now test runDirectHarnessDelegateAttempt:
      // (a) when updateTurnLeaseProxy returns false, abandoned warm handle is closed & replaced cleanly
      // (b) when unsub() throws in finally, updateTurnLeaseProxy(null) STILL clears the lease!
      let abandonedClosed = false;
      const leaseHistory: Array<{ turnId: string; leaseEpoch?: number } | null> = [];
      let freshOpened = 0;
      const directDriver: HarnessDriver = {
        async probe() { return { available: true, transport: this.transport, driverId: this.id }; },
        id: 'oar-codex',
        continuationKey: 'codex',
        transport: 'stdio',
        capabilities: () => dualCaps,
        async open() {
          freshOpened += 1;
          const obs = new Set<(rec: RawRecord) => void>();
          let seq = 0;
          return {
            driverId: 'oar-codex',
            externalSessionId: 'fresh-direct-1',
            capabilities: dualCaps,
            async prompt(input) {
              const full = {
                kind: 'frame',
                seq: ++seq,
                receivedAt: Date.now(),
                sessionId: 'fresh-direct-1',
                agentPath: [],
                frameType: 'result',
                events: [{ type: 'turn_ended', outcome: 'completed', finalText: 'fresh-ok' }],
                native: {},
              } as RawRecord;
              for (const o of [...obs]) o(full);
              return { ok: true, requestId: input.inputId };
            },
            async queue(input) { return { ok: true, requestId: input.inputId }; },
            async abort() { return { ok: true, requestId: 'abort' }; },
            setInteractionHandler() {},
            subscribeRaw(o) {
              obs.add(o);
              return () => {
                obs.delete(o);
                throw new Error('simulated_unsub_throw');
              };
            },
            records() { return []; },
            async dispose() {},
          };
        },
      };
      const storeRo = new ReadOnlyLocalStore({ dbPath, tracesDir });
      const bClient = new BoundaryClient(sockPath);
      await bClient.connect();
      const wd = createTurnWatchdog(DEFAULT_TURN_TIMEOUT_POLICY, () => {});
      try {
        const actorRec = storeRo.actors.get('w-dual-warm')!;
        const abandonedHandle = {
          driverId: 'oar-codex',
          continuationKey: 'codex',
          runtimeId: null,
          worktreeRoot: workDir,
          model: 'codex/gpt-5',
          effort: null,
          sandboxMode: 'workspace_write' as const,
          permissionMode: 'auto' as const,
          readOnly: false,
          compactBoundary: null,
          compactSeq: null,
          hasRootToken: false,
          rootTokenExpiresAtMs: null,
          supportsPerTurnEnv: true,
          supportsPerTurnLeaseProxy: true,
          emitsTurnStarted: true,
          updateTurnEnv: () => {},
          updateTurnLeaseProxy: (lease: { turnId: string; leaseEpoch?: number } | null) => {
            leaseHistory.push(lease);
            return false; // Simulate failed proxy refresh even though updateTurnEnv exists!
          },
          pid: 999999,
          externalSessionId: 'stale-direct-0',
          session: { usage: () => ({ value: { root: { inputTokens: 99, outputTokens: 99 } }, seq: 1 }) },
          isExited: () => abandonedClosed,
          getActiveBackgroundTasks: () => 0,
          subscribeRaw: () => () => {},
          abortTurn: async () => {},
          stopTask: async () => false,
          closeProcess: async () => { abandonedClosed = true; },
        };
        const directRes = await runDirectHarnessDelegateAttempt({
          params: {
            actor: actorRec,
            peekedInbox: [],
            store: storeRo,
            client: bClient,
            tracesDir,
            sessionId: 'sess-direct-r6',
            turnId: 'turn-direct-r6',
            leaseEpoch: 55,
            reserveCents: 0,
            committedSeq: 0,
            sealedCalls: 0,
            readTraceBodies: {},
            turnAbort: new AbortController(),
            getInterrupted: () => ({ interrupted: false }),
          },
          rawCli: 'codex',
          delegateModel: 'gpt-5',
          effectiveSandboxMode: 'workspace_write',
          hasRootToken: false,
          rootTokenExpiresAtMs: null,
          registry: { resolve: () => directDriver },
          resolveSecurity: () => ({ sandboxMode: 'workspace_write', permissionMode: 'auto' }),
          workerLifecycle: undefined,
          reusableWarmHandle: abandonedHandle,
          wtInfo: { worktreeRoot: workDir, delegateCwd: workDir },
          env: { LEAF_KERNEL_SOCK: sockPath },
          runtimeEnv: {},
          localRuntime: null,
          attemptPrompt: 'hi',
          attemptStartedAt: Date.now(),
          resumeSid: null,
          watchdog: wd,
          watchdogTimedOutReason: () => null,
          onDelegateEvent: () => {},
        });
        assert.equal(abandonedClosed, true, 'abandoned warm handle MUST be closed when updateTurnLeaseProxy fails');
        assert.equal(freshOpened, 1, 'must fall back to opening a fresh session when proxy refresh fails');
        assert.equal(directRes.result.exitCode, 0);
        assert.equal(leaseHistory[0]?.turnId, 'turn-direct-r6');
        assert.equal(leaseHistory.at(-1), null, 'abandoned handle proxy lease MUST be cleared to null');
      } finally {
        wd.dispose();
        await bClient.close();
        storeRo.close();
      }
    } finally {
      await lifecycle.shutdown();
      await kc.close();
      await server.close();
      db.close();
    }
  });

  it('shared HostTurnExecutor slow-reconciles Actor A lease past >5 release failures while Actor B runs concurrently', async () => {
    const tmp = makeTmpDir('leaf-r6-shared-rel-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sockPath = path.join(tmp, 'kernel.sock');
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, {
      socketPath: sockPath,
      tracesDir,
      groupCommitMs: 2,
      idleSweepIntervalMs: 0,
      walCheckpointIntervalMs: 0,
      casGcIntervalMs: 0,
    });
    await server.start();
    const kc = new KernelClient(sockPath);
    await kc.connect();

    const events: Array<Record<string, unknown>> = [];
    const provider: ModelProvider = {
      kind: 'mock',
      async generate(req: ModelRequest): Promise<ModelResponse> {
        return {
          text: `done:${req.messages.length}`,
          toolCalls: [],
          usage: { inputTokens: 10, outputTokens: 5, costCents: 0 },
          stopReason: 'stop',
        };
      },
    };
    const host = await createHostTurnExecutor({
      dbPath,
      tracesDir,
      socketPath: sockPath,
      workerId: 'host-r6-rel',
      provider,
      idleSweepIntervalMs: 0,
      releaseRetryBackoffMs: [10, 10, 10, 10, 10],
      releaseReconcileIntervalMs: 20,
      emit: (ev) => events.push(ev),
    });
    await host.connect();

    try {
      await kc.request({ op: 'actor.upsert', actor: { id: 'actor-a', kind: 'worker', name: 'A', status: 'idle', model: 'mock/v1' } });
      await kc.request({ op: 'actor.upsert', actor: { id: 'actor-b', kind: 'worker', name: 'B', status: 'idle', model: 'mock/v1' } });
      await kc.request({ op: 'inbox.post', message: { targetActorId: 'actor-a', senderId: 'user', kind: 'input', payload: { text: 'job a' } } });
      await kc.request({ op: 'inbox.post', message: { targetActorId: 'actor-b', senderId: 'user', kind: 'input', payload: { text: 'job b' } } });

      // Inject 10 consecutive releaseTurn failures ONLY for actor-a (3 foreground + 5 fast + 2 slow reconcile!)
      let actorAReleaseFailuresRemaining = 10;
      let actorAReleaseCalls = 0;
      const origReleaseTurn = host.client.releaseTurn.bind(host.client);
      host.client.releaseTurn = (async (actorId, turnId, leaseEpoch, opts) => {
        if (actorId === 'actor-a') {
          actorAReleaseCalls += 1;
          if (actorAReleaseFailuresRemaining > 0) {
            actorAReleaseFailuresRemaining -= 1;
            throw new Error(`transient_release_failure_${actorAReleaseCalls}`);
          }
        }
        return origReleaseTurn(actorId, turnId, leaseEpoch, opts);
      }) as typeof host.client.releaseTurn;

      // Run Actor A (whose foreground release fails and enters background queue) and Actor B concurrently!
      const [resA, resB] = await Promise.all([
        host.executeTurn({ actorId: 'actor-a', sessionId: 'sess-a-1', turnId: 'turn-a-1' }),
        host.executeTurn({ actorId: 'actor-b', sessionId: 'sess-b-1', turnId: 'turn-b-1' }),
      ]);
      assert.equal(resA.summary.status, 'completed');
      assert.equal(resB.summary.status, 'completed');
      assert.equal(host.client.isConnected(), true, 'shared client MUST stay connected while Actor A retries release');

      // Wait until Actor A's slow reconciliation succeeds after >5 background failures!
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline && (host.pendingReleaseRetryCount > 0 || server.scheduler.getActiveTurn('actor-a') !== undefined)) {
        await new Promise((r) => setTimeout(r, 15));
      }

      assert.equal(host.pendingReleaseRetryCount, 0, 'pending release retry queue must drain once Kernel confirms release');
      assert.equal(server.scheduler.getActiveTurn('actor-a'), undefined, 'Kernel MUST actually release Actor A lease after slow reconciliation');
      assert.ok(actorAReleaseCalls >= 11, `expected >10 total release attempts across fast + slow reconcile, got ${actorAReleaseCalls}`);
      assert.ok(
        events.some((e) => e.event === 'runner.turn_release_slow_reconcile' && e.actorId === 'actor-a'),
        'must transition cleanly into slow reconciliation mode after fast backoff',
      );
      assert.ok(
        events.some((e) => e.event === 'runner.turn_release_recovered' && e.actorId === 'actor-a' && e.released === true),
        'must confirm actual release recovery',
      );

      // Verify Actor A can now immediately acquire & complete a fresh turn without restart!
      await kc.request({ op: 'inbox.post', message: { targetActorId: 'actor-a', senderId: 'user', kind: 'input', payload: { text: 'job a2' } } });
      const resA2 = await host.executeTurn({ actorId: 'actor-a', sessionId: 'sess-a-2', turnId: 'turn-a-2' });
      assert.equal(resA2.summary.status, 'completed');
    } finally {
      await host.close();
      await kc.close();
      await server.close();
      db.close();
    }
  });

  it('pre-tool checkpoint lease safety, Harness retry fallback + 2x compact parity, ledger replay + write-fail surfacing, and 3x same-session unique message IDs', async () => {
    const tmp = makeTmpDir('leaf-r6-p1-matrix-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sockPath = path.join(tmp, 'kernel.sock');
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, {
      socketPath: sockPath,
      tracesDir,
      groupCommitMs: 2,
      idleSweepIntervalMs: 0,
      walCheckpointIntervalMs: 0,
      casGcIntervalMs: 0,
    });
    await server.start();
    const kc = new KernelClient(sockPath);
    await kc.connect();

    try {
      // --- (A) Pre-tool checkpoint failure MUST NOT leak execution lease on leaseAwareExecutor ---
      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'w-pretool-lease', kind: 'worker', name: 'PretoolLease', status: 'idle', model: 'mock/v1', budgetCents: 100 },
      });
      await kc.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-pretool-lease', senderId: 'user', kind: 'input', payload: { text: 'run tool' } },
      });
      let currentExecutorLease: { turnId: string; leaseEpoch?: number } | null = null;
      const leaseCalls: Array<{ turnId: string; leaseEpoch?: number } | null> = [];
      const mockToolExec = {
        setExecutionLease(lease: { turnId: string; leaseEpoch?: number } | null) {
          currentExecutorLease = lease;
          leaseCalls.push(lease);
        },
        async executeCall(batch, tc) {
          startToolCall(batch, tc, tc.callId);
          const record = finishToolCall(batch, tc.callId, { text: 'ok', isError: false });
          return { record, outboundInbox: [], endTurn: false };
        },
      } satisfies RunnerToolExecutor;
      const pretoolProvider: ModelProvider = {
        kind: 'mock',
        async generate(): Promise<ModelResponse> {
          return {
            text: 'calling tool',
            toolCalls: [{ callId: 'tc-1', tool: 'bash', args: { command: 'echo hi' } }],
            usage: { inputTokens: 20, outputTokens: 10, costCents: 12 },
            stopReason: 'tool_calls',
          };
        },
      };
      // Trigger failure on provider_spend_accounting INSERT so pre-tool checkpoint throws SPEND_CHECKPOINT_FAILED!
      db.raw.exec(`
        CREATE TRIGGER trg_fail_spend_chk BEFORE INSERT ON provider_spend_accounting
        WHEN NEW.actor_id = 'w-pretool-lease'
        BEGIN SELECT RAISE(ABORT, 'injected_pretool_checkpoint_fail'); END;
      `);
      const pretoolRes = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'w-pretool-lease',
        sessionId: 'sess-pretool',
        turnId: 'turn-pretool-1',
        provider: pretoolProvider,
        toolExecutor: mockToolExec,
      });
      db.raw.exec(`DROP TRIGGER IF EXISTS trg_fail_spend_chk;`);
      assert.equal(pretoolRes.status, 'failed');
      assert.equal(currentExecutorLease, null, 'R6-P1-4: leaseAwareExecutor MUST NOT hold a leaked lease when pre-tool checkpoint fails');
      assert.equal(leaseCalls.length, 0, 'leaseAwareExecutor MUST NOT even be armed before pre-tool checkpoint succeeds');

      // --- (B) Durable ledger replay via HostTurnExecutor settles spend once-only & frees reservation ---
      // The pretool failure above persisted an atomic unconfirmed spend record file AND retained the reservation!
      const ledgerDir = resolveUnconfirmedSpendLedgerPath(dbPath);
      const recordFiles = fs
        .readdirSync(ledgerDir)
        .filter((f) => f.endsWith('.json') && !f.startsWith('.tmp.'));
      assert.equal(recordFiles.length, 1, 'atomic ledger dir must contain exactly 1 pending spend record file');
      const ledgerFileMode = fs.statSync(path.join(ledgerDir, recordFiles[0]!)).mode & 0o777;
      assert.equal(ledgerFileMode, 0o600, 'unconfirmed-spend record file MUST enforce 0o600 permissions');
      const pendingBefore = readUnconfirmedSpendLedger(dbPath);
      assert.ok(pendingBefore.some((e) => e.actorId === 'w-pretool-lease' && e.totalCostCents === 12));

      // Inject a corrupt record file to verify inspectUnconfirmedSpendLedger detects & preserves it across replay!
      const corruptFilePath = path.join(ledgerDir, 'corrupt-record.json');
      fs.writeFileSync(corruptFilePath, '{"corrupt_record_file":true}\n', { mode: 0o600 });
      const inspectedBefore = inspectUnconfirmedSpendLedger(dbPath);
      assert.equal(inspectedBefore.corruptFiles.length, 1, 'corrupt record file MUST be reported, not silently dropped');

      // Also reserve an explicit budget hold for w-pretool-lease matching the ledger entry's reservationId to prove reservation settlement!
      const pretoolEntry = pendingBefore.find((e) => e.actorId === 'w-pretool-lease')!;
      if (pretoolEntry.reservationId && server.ledger.getActor('w-pretool-lease')?.reservedCents === 0) {
        server.ledger.reserve('w-pretool-lease', pretoolEntry.reservationId, 25);
      }
      assert.ok((server.ledger.getActor('w-pretool-lease')?.reservedCents ?? 0) > 0, 'reservation must be held prior to replay');

      const replayHost = await createHostTurnExecutor({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        workerId: 'host-r6-replay',
        idleSweepIntervalMs: 0,
        spendReplayIntervalMs: 50,
      });
      await replayHost.connect(); // connect() automatically triggers replayPendingUnconfirmedSpend()!
      try {
        assert.equal(server.ledger.getActor('w-pretool-lease')?.spentCents, 12, 'replayed spend MUST be billed exactly once');
        assert.equal(server.ledger.getActor('w-pretool-lease')?.reservedCents, 0, 'retained reservation MUST be freed (no budget starvation!)');
        const inspectedAfter = inspectUnconfirmedSpendLedger(dbPath);
        assert.equal(inspectedAfter.entries.length, 0, 'settled record file MUST be unlinked from ledger dir');
        assert.equal(inspectedAfter.corruptFiles.length, 1, 'corrupt record file MUST be preserved cleanly during replay');
      } finally {
        await replayHost.close();
      }
      fs.rmSync(ledgerDir, { recursive: true, force: true });

      // --- (C) Ledger write failure MUST be surfaced explicitly (never treated as persisted!) ---
      const blockedStateDir = path.join(tmp, 'blocked-ledger-file');
      fs.writeFileSync(blockedStateDir, 'not-a-directory', 'utf8');
      const failWriteRes = recordUnconfirmedSpendLedger(
        { env: { LEAF_STATE_DIR: blockedStateDir } },
        {
          source: 'harness',
          actorId: 'w-ledger-fail',
          sessionId: 's-lf',
          turnId: 't-lf',
          totalCostCents: 7,
          spendItems: [{ accountingId: 'acct-lf-1', kind: 'main', costCents: 7 }],
          error: 'sqlite_io',
        },
      );
      assert.equal(failWriteRes.persisted, false);
      assert.ok(failWriteRes.error, 'ledger write failure must return error details');
      // End-to-end check inside runTurnLoop: place a regular file at ledgerDir so mkdirSync fails with EEXIST -> failure_reason MUST surface spend_accounting_ledger_write_failed!
      fs.writeFileSync(ledgerDir, 'blocking-regular-file', 'utf8');
      try {
        await kc.request({
          op: 'actor.upsert',
          actor: { id: 'w-ledger-e2e-fail', kind: 'worker', name: 'LedgerE2EFail', status: 'idle', model: 'mock/v1', budgetCents: 100 },
        });
        await kc.request({
          op: 'inbox.post',
          message: { targetActorId: 'w-ledger-e2e-fail', senderId: 'user', kind: 'input', payload: { text: 'fail ledger write' } },
        });
        db.raw.exec(`
          CREATE TRIGGER trg_fail_ledger_e2e BEFORE INSERT ON provider_spend_accounting
          WHEN NEW.actor_id = 'w-ledger-e2e-fail'
          BEGIN SELECT RAISE(ABORT, 'injected_e2e_spend_fail'); END;
        `);
        const e2eFailRes = await runTurnLoop({
          dbPath,
          tracesDir,
          socketPath: sockPath,
          actorId: 'w-ledger-e2e-fail',
          sessionId: 'sess-ledger-e2e',
          turnId: 'turn-ledger-e2e',
          provider: {
            kind: 'mock',
            async generate(): Promise<ModelResponse> {
              return {
                text: 'billable',
                toolCalls: [],
                usage: { inputTokens: 10, outputTokens: 5, costCents: 9 },
                stopReason: 'stop',
              };
            },
          },
        });
        db.raw.exec(`DROP TRIGGER IF EXISTS trg_fail_ledger_e2e;`);
        assert.equal(e2eFailRes.status, 'failed');
        const attLedgerFail = db.raw
          .prepare(`SELECT status, failure_reason FROM turn_attempts WHERE actor_id = 'w-ledger-e2e-fail' AND turn_id = 'turn-ledger-e2e'`)
          .get() as { status: string; failure_reason: string | null } | undefined;
        assert.equal(attLedgerFail?.status, 'failed');
        assert.match(
          attLedgerFail?.failure_reason ?? '',
          /spend_accounting_ledger_write_failed/,
          'runTurnLoop MUST explicitly surface spend_accounting_ledger_write_failed when ledger write fails',
        );
      } finally {
        fs.rmSync(ledgerDir, { recursive: true, force: true });
      }

      // --- (D) Harness retry retryIntReason flushes spend fallback; 2x context_generation_changed settles as non-consuming released ---
      const workDirH = path.join(tmp, 'wt-h');
      fs.mkdirSync(workDirH, { recursive: true });
      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'w-h-retry', kind: 'worker', name: 'HRetry', status: 'idle', model: 'agy/pro', workDir: workDirH, budgetCents: 100 },
      });
      const hMsg1 = await kc.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: { targetActorId: 'w-h-retry', senderId: 'user', kind: 'input', payload: { text: 'harness double compact' } },
      });

      let billableCall = 0;
      const billableAgyExec: AgyCliProcessExecutor = async (req) => {
        billableCall += 1;
        const sid = `sess-h-retry-ext-${billableCall}`;
        req.onEvent({ type: 'session', sessionId: sid });
        req.onEvent({ type: 'usage', scope: 'result', usage: { inputTokens: 100, outputTokens: 20, costCents: 14 } });
        req.onEvent({ type: 'result', sessionId: sid, text: 'done' });
        return {
          exitCode: 0,
          stderr: '',
          durationMs: 5,
        };
      };
      const settingsPathH = path.join(tmp, 'settings-h.json');
      fs.writeFileSync(settingsPathH, JSON.stringify({ runtimeMode: 'agy-cli' }), 'utf8');

      // (D1) 2x consecutive BoundaryStale('context_generation_changed') -> spend fallback commits 14c, settles as non-consuming 'released'!
      const clientH1 = new BoundaryClient(sockPath);
      await clientH1.connect();
      let commitCalls1 = 0;
      const origCommit1 = clientH1.commitBoundary.bind(clientH1);
      clientH1.commitBoundary = (async (boundary) => {
        commitCalls1 += 1;
        if (commitCalls1 <= 2) {
          throw new BoundaryStale(boundary.actorId, 1, 2 + commitCalls1, 'external compact race', {
            conflictClass: 'context_generation_changed',
            expectedContextGeneration: 0,
            latestContextGeneration: commitCalls1,
            latestCompactId: `note-ext-${commitCalls1}`,
          });
        }
        return origCommit1(boundary);
      }) as typeof clientH1.commitBoundary;
      try {
        const resDoubleGen = await runTurnLoop({
          dbPath,
          tracesDir,
          socketPath: sockPath,
          settingsPath: settingsPathH,
          existingClient: clientH1,
          actorId: 'w-h-retry',
          sessionId: 'sess-h-2xgen',
          turnId: 'turn-h-2xgen',
          runtimeMode: 'agy-cli',
          agyCliExecutor: billableAgyExec,
        });
        assert.equal(resDoubleGen.status, 'interrupted');
        assert.equal(resDoubleGen.reason, 'context_compacted_conflict');
        const att2x = db.raw
          .prepare(`SELECT status FROM turn_attempts WHERE actor_id = 'w-h-retry' AND turn_id = 'turn-h-2xgen'`)
          .get() as { status: string } | undefined;
        assert.equal(att2x?.status, 'released', 'R6-P1-5: 2x context_generation_changed MUST settle as non-consuming released (no retry burn!)');
        assert.equal(server.ledger.getActor('w-h-retry')?.spentCents, 14, 'billable spend MUST be accounted via fallback');
        const stillPending = db.raw
          .prepare(`SELECT drained_at FROM inbox WHERE seq = ?`)
          .get(hMsg1.inboxSeq) as { drained_at: number | null } | undefined;
        assert.equal(stillPending?.drained_at, null, 'inbox MUST NOT be drained on 2x context_generation_changed');
      } finally {
        await clientH1.close();
      }

      // (D2) Harness boundary retry hitting retryIntReason (TURN_NOT_OWNED) with positive spend -> persists to unconfirmed spend ledger!
      const clientH2 = new BoundaryClient(sockPath);
      await clientH2.connect();
      let commitCalls2 = 0;
      const origCommit2 = clientH2.commitBoundary.bind(clientH2);
      clientH2.commitBoundary = (async (boundary) => {
        commitCalls2 += 1;
        if (commitCalls2 === 1) {
          throw new BoundaryStale(boundary.actorId, 1, 2, 'actor version changed', {
            conflictClass: 'actor_version_changed',
          });
        }
        if (commitCalls2 === 2 || commitCalls2 === 3) {
          const { ProtocolError } = await import('../src/boundary-client.ts');
          throw new ProtocolError('TURN_NOT_OWNED', 'superseded before retry commit');
        }
        return origCommit2(boundary);
      }) as typeof clientH2.commitBoundary;
      try {
        const resRetryInt = await runTurnLoop({
          dbPath,
          tracesDir,
          socketPath: sockPath,
          settingsPath: settingsPathH,
          existingClient: clientH2,
          actorId: 'w-h-retry',
          sessionId: 'sess-h-retryint',
          turnId: 'turn-h-retryint',
          runtimeMode: 'agy-cli',
          agyCliExecutor: billableAgyExec,
        });
        assert.equal(resRetryInt.status, 'interrupted');
        assert.equal(resRetryInt.reason, 'turn_not_owned');
        const ledgerEntries = readUnconfirmedSpendLedger(dbPath);
        assert.ok(
          ledgerEntries.some((e) => e.actorId === 'w-h-retry' && e.turnId === 'turn-h-retryint' && e.totalCostCents === 14),
          'R6-P1-5: interrupted Harness boundary retry with positive spend MUST flush spend fallback / persist ledger',
        );
      } finally {
        await clientH2.close();
      }

      // --- (E) 3 independent same-session executions (T1, T2, T3) produce 3 distinct assistant & tool rows ---
      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'w-3x-sess', kind: 'worker', name: 'ThreeExec', status: 'idle', model: 'mock/v1' },
      });
      let execIdx = 0;
      const toolAndReplyProvider: ModelProvider = {
        kind: 'mock',
        async generate(req: ModelRequest): Promise<ModelResponse> {
          const hasToolRes = req.messages.at(-1)?.role === 'tool';
          if (!hasToolRes) {
            execIdx += 1;
            return {
              text: `plan-${execIdx}`,
              toolCalls: [{ callId: `call-${execIdx}`, tool: 'read', args: { path: 'a.txt' } }],
              usage: { inputTokens: 10, outputTokens: 5, costCents: 0 },
              stopReason: 'tool_calls',
            };
          }
          return {
            text: `final-${execIdx}`,
            toolCalls: [],
            usage: { inputTokens: 10, outputTokens: 5, costCents: 0 },
            stopReason: 'stop',
          };
        },
      };
      for (const tid of ['turn-same-1', 'turn-same-2', 'turn-same-3']) {
        // Simulate batch_idempotency retention cleanup while messages_meta retains earlier turns
        // sharing the exact same sessionId & initialBatchSeq=0 (forces collision if turnId is omitted!).
        db.raw.exec(`DELETE FROM boundary_batches WHERE actor_id = 'w-3x-sess';`);
        await kc.request({
          op: 'inbox.post',
          message: { targetActorId: 'w-3x-sess', senderId: 'user', kind: 'input', payload: { text: `msg ${tid}` } },
        });
        const r = await runTurnLoop({
          dbPath,
          tracesDir,
          socketPath: sockPath,
          actorId: 'w-3x-sess',
          sessionId: 'shared-session-id',
          turnId: tid,
          initialBatchSeq: 0,
          provider: toolAndReplyProvider,
        });
        assert.equal(r.status, 'completed', `same-session turn ${tid} failed: ${r.reason}`);
      }
      const asstRows = db.raw
        .prepare(`SELECT id, turn_id FROM messages_meta WHERE actor_id = 'w-3x-sess' AND role = 'assistant' ORDER BY created_at ASC`)
        .all() as Array<{ id: string; turn_id: string }>;
      const toolRows = db.raw
        .prepare(`SELECT id, turn_id FROM messages_meta WHERE actor_id = 'w-3x-sess' AND role = 'tool' ORDER BY created_at ASC`)
        .all() as Array<{ id: string; turn_id: string }>;
      assert.equal(new Set(asstRows.map((r) => r.turn_id)).size, 3, 'all 3 independent same-session turns must preserve distinct assistant rows');
      assert.equal(asstRows.length, 6, '3 turns x 2 steps = 6 distinct assistant rows (zero overwrites)');
      assert.equal(toolRows.length, 3, '3 turns x 1 tool = 3 distinct tool rows (zero overwrites)');
      assert.equal(new Set(toolRows.map((r) => r.turn_id)).size, 3);
    } finally {
      await kc.close();
      await server.close();
      db.close();
    }
  });

  it('>1,000 (1,005) pending release obligations NEVER evict entry #1 and reconcile all with bounded concurrency on both HostTurnExecutor and shared runner-loop queue', async () => {
    const tmp = makeTmpDir('leaf-r7-p0-release-cap-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sockPath = path.join(tmp, 'kernel.sock');
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, {
      socketPath: sockPath,
      tracesDir,
      groupCommitMs: 2,
      idleSweepIntervalMs: 0,
      walCheckpointIntervalMs: 0,
      casGcIntervalMs: 0,
    });
    await server.start();
    const kc = new KernelClient(sockPath);
    await kc.connect();

    const hostEvents: Array<Record<string, unknown>> = [];
    const host = await createHostTurnExecutor({
      dbPath,
      tracesDir,
      socketPath: sockPath,
      workerId: 'host-r7-cap',
      idleSweepIntervalMs: 0,
      releaseRetryBackoffMs: [5, 10],
      releaseReconcileIntervalMs: 15,
      maxReleaseConcurrency: 16,
      emit: (ev) => hostEvents.push(ev),
    });
    await host.connect();
    const sharedClient = new BoundaryClient(sockPath);
    await sharedClient.connect();

    try {
      const TOTAL = 1_005;

      // Part 1: HostTurnExecutor with real Kernel turn for entry #1 + 1,004 additional pending obligations
      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'actor-cap-0', kind: 'worker', name: 'CapZero', status: 'idle', model: 'mock/v1' },
      });
      const realAcq = await host.client.acquireTurn('actor-cap-0', 'turn-cap-0');
      assert.equal(realAcq.ok, true);
      if (!realAcq.ok) throw new Error('realAcq failed');

      let hostTransientFail = true;
      let hostInFlight = 0;
      let hostMaxInFlight = 0;
      const hostReleasedKeys = new Set<string>();
      const origHostRelease = host.client.releaseTurn.bind(host.client);
      host.client.releaseTurn = (async (actorId, turnId, leaseEpoch, opts) => {
        hostInFlight += 1;
        if (hostInFlight > hostMaxInFlight) hostMaxInFlight = hostInFlight;
        try {
          await new Promise((r) => setTimeout(r, 1));
          if (hostTransientFail) {
            throw new Error('simulated_kernel_release_outage');
          }
          if (actorId === 'actor-cap-0') {
            const realRes = await origHostRelease(actorId, turnId, leaseEpoch, opts);
            hostReleasedKeys.add(`${actorId}:${turnId}:${leaseEpoch}`);
            return realRes;
          }
          hostReleasedKeys.add(`${actorId}:${turnId}:${leaseEpoch}`);
          return { released: true };
        } finally {
          hostInFlight -= 1;
        }
      }) as typeof host.client.releaseTurn;

      const enqueueHost = (
        host as unknown as {
          enqueueUnconfirmedTurnRelease: (info: { actorId: string; turnId: string; leaseEpoch?: number }) => void;
        }
      ).enqueueUnconfirmedTurnRelease.bind(host);

      // Enqueue entry #1 (earliest, real owned Kernel lease) followed by 1,004 more distinct obligations!
      enqueueHost({ actorId: 'actor-cap-0', turnId: 'turn-cap-0', leaseEpoch: realAcq.leaseEpoch });
      for (let i = 1; i < TOTAL; i += 1) {
        enqueueHost({ actorId: `actor-cap-${i}`, turnId: `turn-cap-${i}`, leaseEpoch: 1 });
      }
      assert.equal(host.pendingReleaseRetryCount, TOTAL, 'HostTurnExecutor MUST retain ALL 1,005 obligations without evicting at 1,000');
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(host.pendingReleaseRetryCount, TOTAL, 'All 1,005 obligations MUST stay retained while Kernel release transiently fails');
      assert.ok(hostMaxInFlight <= 16, `HostTurnExecutor concurrent release RPCs must be bounded <= 16 (got ${hostMaxInFlight})`);
      assert.equal(
        hostEvents.some((e) => String(e.event ?? '').includes('evicted')),
        false,
        'ZERO queue capacity eviction events may occur',
      );

      // Clear transient failure -> ALL 1,005 including entry #1 (earliest!) MUST reconcile & release!
      hostTransientFail = false;
      const hostDeadline = Date.now() + 8_000;
      while (Date.now() < hostDeadline && host.pendingReleaseRetryCount > 0) {
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.equal(host.pendingReleaseRetryCount, 0, 'All 1,005 HostTurnExecutor obligations must drain completely after recovery');
      assert.equal(hostReleasedKeys.size, TOTAL, 'Every single one of all 1,005 obligations must be released');
      assert.ok(
        hostReleasedKeys.has(`actor-cap-0:turn-cap-0:${realAcq.leaseEpoch}`),
        'Entry #1 (the earliest obligation!) MUST be released and NEVER evicted',
      );
      assert.ok(hostReleasedKeys.has(`actor-cap-${TOTAL - 1}:turn-cap-${TOTAL - 1}:1`), 'Entry #1,005 must also be released');
      assert.equal(
        server.scheduler.getActiveTurn('actor-cap-0'),
        undefined,
        'Real Kernel active turn for entry #1 MUST be released after recovery',
      );
      assert.ok(hostMaxInFlight <= 16, `HostTurnExecutor max concurrency must stay <= 16 during drain (got ${hostMaxInFlight})`);

      // Part 2: runner-loop.ts shared-client release queue (scheduleSharedClientTurnReleaseRetry) with 1,005 obligations
      let sharedTransientFail = true;
      let sharedInFlight = 0;
      let sharedMaxInFlight = 0;
      const sharedReleasedKeys = new Set<string>();
      sharedClient.releaseTurn = (async (actorId, turnId, leaseEpoch) => {
        sharedInFlight += 1;
        if (sharedInFlight > sharedMaxInFlight) sharedMaxInFlight = sharedInFlight;
        try {
          await new Promise((r) => setTimeout(r, 1));
          if (sharedTransientFail) throw new Error('simulated_shared_outage');
          sharedReleasedKeys.add(`${actorId}:${turnId}:${leaseEpoch}`);
          return { released: true };
        } finally {
          sharedInFlight -= 1;
        }
      }) as typeof sharedClient.releaseTurn;

      for (let i = 0; i < TOTAL; i += 1) {
        scheduleSharedClientTurnReleaseRetry({
          client: sharedClient,
          actorId: `shared-cap-${i}`,
          turnId: `sturn-${i}`,
          leaseEpoch: i + 1,
          releaseOpts: undefined,
          backoffMs: [5, 10],
          reconcileIntervalMs: 15,
          maxConcurrency: 16,
        });
      }
      assert.equal(
        getSharedClientPendingReleaseCount(sharedClient),
        TOTAL,
        'runner-loop shared-client queue MUST retain ALL 1,005 obligations without eviction',
      );
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(getSharedClientPendingReleaseCount(sharedClient), TOTAL);
      sharedTransientFail = false;
      const sharedDeadline = Date.now() + 8_000;
      while (Date.now() < sharedDeadline && getSharedClientPendingReleaseCount(sharedClient) > 0) {
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.equal(getSharedClientPendingReleaseCount(sharedClient), 0, 'All 1,005 shared-client obligations must drain cleanly');
      assert.equal(sharedReleasedKeys.size, TOTAL);
      assert.ok(sharedReleasedKeys.has('shared-cap-0:sturn-0:1'), 'Entry #1 on runner-loop shared queue MUST NOT be evicted');
      assert.ok(sharedMaxInFlight <= 16, `runner-loop shared queue concurrency must stay <= 16 (got ${sharedMaxInFlight})`);
    } finally {
      await sharedClient.close();
      await host.close();
      await kc.close();
      await server.close();
      db.close();
    }
  });

  it('atomic per-record spend ledger survives cross-process concurrent write during replay, torn .tmp files, ACTOR_NOT_FOUND quarantine, strict dir-fsync EIO failure, and long accountingId keys', async () => {
    const tmp = makeTmpDir('leaf-r7-p1-ledger-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sockPath = path.join(tmp, 'kernel.sock');
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, {
      socketPath: sockPath,
      tracesDir,
      groupCommitMs: 2,
      idleSweepIntervalMs: 0,
      walCheckpointIntervalMs: 0,
      casGcIntervalMs: 0,
    });
    await server.start();
    const kc = new KernelClient(sockPath);
    await kc.connect();
    const bClient = new BoundaryClient(sockPath);
    await bClient.connect();

    try {
      const ledgerDir = resolveUnconfirmedSpendLedgerPath(dbPath);

      // (1) Independent-process concurrent write of record Y while replayer settles record X ->
      // record Y survives 100% intact and is replayed on next pass!
      await kc.request({ op: 'actor.upsert', actor: { id: 'w-conc-x', kind: 'worker', name: 'ConcX', status: 'idle', budgetCents: 500 } });
      await kc.request({ op: 'actor.upsert', actor: { id: 'w-conc-y', kind: 'worker', name: 'ConcY', status: 'idle', budgetCents: 500 } });
      const recX = recordUnconfirmedSpendLedger(dbPath, {
        source: 'api',
        actorId: 'w-conc-x',
        sessionId: 'sess-x',
        turnId: 'turn-x',
        totalCostCents: 17,
        spendItems: [{ accountingId: 'acct-conc-x', kind: 'main', costCents: 17 }],
        error: 'sqlite_busy',
      });
      assert.equal(recX.persisted, true);

      let spawnedConcurrentWriter = false;
      const ledgerModulePath = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../src/unconfirmed-spend-ledger.ts');
      const wrappedClient: Pick<BoundaryClient, 'commitBoundary' | 'isConnected'> = {
        isConnected: () => bClient.isConnected(),
        async commitBoundary(boundary) {
          const reply = await bClient.commitBoundary(boundary);
          // Right after X commits in Kernel and BEFORE replayer unlinks X's file, spawn an independent OS child process
          // to write record Y into the exact same ledger directory!
          if (!spawnedConcurrentWriter && boundary.actorId === 'w-conc-x') {
            spawnedConcurrentWriter = true;
            const childScript = `
              import { recordUnconfirmedSpendLedger } from ${JSON.stringify(ledgerModulePath)};
              const r = recordUnconfirmedSpendLedger(${JSON.stringify(dbPath)}, {
                source: 'api',
                actorId: 'w-conc-y',
                sessionId: 'sess-y',
                turnId: 'turn-y',
                totalCostCents: 29,
                spendItems: [{ accountingId: 'acct-conc-y', kind: 'main', costCents: 29 }],
                error: 'cross_process_concurrent_write',
              });
              if (!r.persisted) throw new Error('child write failed: ' + r.error);
            `;
            execFileSync(process.execPath, ['--conditions=@leaf/source', '--input-type=module', '-e', childScript], { stdio: 'pipe' });
          }
          return reply;
        },
      };

      const pass1 = await replayUnconfirmedSpendLedger(wrappedClient, dbPath);
      assert.equal(spawnedConcurrentWriter, true);
      assert.equal(pass1.settled, 1, 'Pass 1 must settle record X');
      assert.equal(pass1.remaining, 1, 'Cross-process concurrent record Y MUST survive 100% intact after X is unlinked');
      assert.equal(server.ledger.getActor('w-conc-x')?.spentCents, 17);
      assert.equal(server.ledger.getActor('w-conc-y')?.spentCents, 0);

      const pass2 = await replayUnconfirmedSpendLedger(bClient, dbPath);
      assert.equal(pass2.settled, 1, 'Pass 2 must replay surviving concurrent record Y');
      assert.equal(pass2.remaining, 0);
      assert.equal(server.ledger.getActor('w-conc-y')?.spentCents, 29, 'Concurrent record Y MUST be billed exact 29c');

      // (2) Simulated torn `.tmp.*` file left in ledgerDir -> next valid spend record persists & replays cleanly!
      await kc.request({ op: 'actor.upsert', actor: { id: 'w-torn-ok', kind: 'worker', name: 'TornOk', status: 'idle', budgetCents: 500 } });
      fs.mkdirSync(ledgerDir, { recursive: true, mode: 0o700 });
      const tornTmpPath = path.join(ledgerDir, '.tmp.99999.123456.deadbeef.json');
      fs.writeFileSync(tornTmpPath, '{"version":1,"actorId":"w-crashed-mid-write","spendItems":[', { mode: 0o600 });

      const recZ = recordUnconfirmedSpendLedger(dbPath, {
        source: 'harness',
        actorId: 'w-torn-ok',
        sessionId: 'sess-z',
        turnId: 'turn-z',
        totalCostCents: 13,
        spendItems: [{ accountingId: 'acct-torn-z', kind: 'main', costCents: 13 }],
        error: 'transient_io',
      });
      assert.equal(recZ.persisted, true);
      const inspectedTorn = inspectUnconfirmedSpendLedger(dbPath);
      assert.equal(inspectedTorn.orphanedTempFiles.length, 1, 'orphaned .tmp.* file must be reported separately');
      assert.equal(inspectedTorn.entries.length, 1, 'valid spend record Z must be independently readable despite torn .tmp.* file');
      const replayZ = await replayUnconfirmedSpendLedger(bClient, dbPath);
      assert.equal(replayZ.settled, 1);
      assert.equal(replayZ.remaining, 0);
      assert.equal(server.ledger.getActor('w-torn-ok')?.spentCents, 13, 'record Z must replay cleanly despite torn .tmp.* file');
      fs.unlinkSync(tornTmpPath);

      // (3) Replay receiving ACTOR_NOT_FOUND -> atomically quarantined (NEVER deleted!) with full financial payload intact
      const quarantineEvents: Array<Record<string, unknown>> = [];
      const recMissing = recordUnconfirmedSpendLedger(dbPath, {
        source: 'api',
        actorId: 'w-deleted-missing-actor',
        sessionId: 'sess-missing',
        turnId: 'turn-missing-1',
        leaseEpoch: 4,
        reservationId: 'res-missing-1',
        totalCostCents: 33,
        spendItems: [{ accountingId: 'acct-missing-33c', kind: 'main', costCents: 33 }],
        error: 'commit_failed_before_delete',
      });
      assert.equal(recMissing.persisted, true);

      const replayMissing = await replayUnconfirmedSpendLedger(bClient, dbPath, {
        emit: (ev) => quarantineEvents.push(ev),
      });
      assert.equal(replayMissing.settled, 0, 'ACTOR_NOT_FOUND MUST NOT be counted as settled');
      assert.equal(replayMissing.quarantined, 1, 'ACTOR_NOT_FOUND MUST quarantine the financial record');
      assert.equal(replayMissing.remaining, 0, 'quarantined record leaves active ledger dir so retry spam stops');
      assert.equal(hasPendingUnconfirmedSpendLedger(dbPath), false, 'quarantined records must not re-trigger replay spam');
      const inspectedQ = inspectUnconfirmedSpendLedger(dbPath);
      assert.equal(inspectedQ.entries.length, 0);
      assert.equal(inspectedQ.quarantinedEntries.length, 1, 'quarantined record MUST be durably preserved under quarantine/');
      const qRec = inspectedQ.quarantinedEntries[0]!;
      assert.equal(qRec.quarantineReason, 'ACTOR_NOT_FOUND');
      assert.equal(qRec.entry.actorId, 'w-deleted-missing-actor');
      assert.equal(qRec.entry.totalCostCents, 33);
      assert.equal(qRec.entry.reservationId, 'res-missing-1');
      assert.equal(qRec.entry.spendItems[0]?.accountingId, 'acct-missing-33c');
      assert.equal(fs.statSync(qRec.filePath).mode & 0o777, 0o600, 'quarantined file must enforce 0o600 permissions');
      assert.ok(quarantineEvents.some((e) => e.event === 'runner.unconfirmed_spend_quarantined' && e.actorId === 'w-deleted-missing-actor'));

      // (4) Genuine fsyncDirStrict (EIO) & fchmodSync (EACCES) errors fail closed (`persisted: false`),
      // unsupported platform errno (EINVAL) succeeds, AND E2E runTurnLoop surfaces `spend_accounting_ledger_write_failed`!
      const eioDirFsyncHooks = {
        fsyncSync: (fd: number) => {
          const st = fs.fstatSync(fd);
          if (st.isDirectory()) {
            const err = Object.assign(new Error('EIO: injected directory fsync I/O error'), { code: 'EIO' });
            throw err;
          }
          return fs.fsyncSync(fd);
        },
      };
      const eioRes = recordUnconfirmedSpendLedger(
        dbPath,
        {
          source: 'api',
          actorId: 'w-eio-dir',
          sessionId: 'sess-eio',
          turnId: 'turn-eio',
          totalCostCents: 11,
          spendItems: [{ accountingId: 'acct-eio-1', kind: 'main', costCents: 11 }],
          error: 'sqlite_err',
        },
        { fsHooks: eioDirFsyncHooks },
      );
      assert.equal(eioRes.persisted, false, 'genuine directory fsync EIO MUST fail closed (persisted: false)');
      assert.match(eioRes.error ?? '', /EIO/);
      fs.rmSync(eioRes.filePath, { force: true });

      const eaccesFchmodRes = recordUnconfirmedSpendLedger(
        dbPath,
        {
          source: 'api',
          actorId: 'w-eacces-chmod',
          sessionId: 'sess-ec',
          turnId: 'turn-ec',
          totalCostCents: 5,
          spendItems: [{ accountingId: 'acct-ec-1', kind: 'main', costCents: 5 }],
          error: 'sqlite_err',
        },
        {
          fsHooks: {
            fchmodSync: () => {
              throw Object.assign(new Error('EACCES: injected fchmod permission denied'), { code: 'EACCES' });
            },
          },
        },
      );
      assert.equal(eaccesFchmodRes.persisted, false, 'genuine fchmod EACCES MUST fail closed (persisted: false)');
      assert.match(eaccesFchmodRes.error ?? '', /EACCES/);

      // Unsupported platform errno (EINVAL) on dir fsync is tolerated
      const einvalRes = recordUnconfirmedSpendLedger(
        dbPath,
        {
          source: 'api',
          actorId: 'w-einval-ok',
          sessionId: 'sess-einval',
          turnId: 'turn-einval',
          totalCostCents: 4,
          spendItems: [{ accountingId: 'acct-einval-1', kind: 'main', costCents: 4 }],
          error: 'sqlite_err',
        },
        {
          fsHooks: {
            fsyncSync: (fd: number) => {
              if (fs.fstatSync(fd).isDirectory()) {
                throw Object.assign(new Error('EINVAL: dir fsync unsupported'), { code: 'EINVAL' });
              }
              return fs.fsyncSync(fd);
            },
          },
        },
      );
      assert.equal(einvalRes.persisted, true, 'genuinely unsupported EINVAL on dir fsync should be tolerated');
      fs.rmSync(einvalRes.filePath, { force: true });

      // E2E runTurnLoop with injected dir-fsync EIO -> MUST surface spend_accounting_ledger_write_failed!
      await kc.request({ op: 'actor.upsert', actor: { id: 'w-eio-e2e', kind: 'worker', name: 'EioE2E', status: 'idle', model: 'mock/v1', budgetCents: 100 } });
      await kc.request({ op: 'inbox.post', message: { targetActorId: 'w-eio-e2e', senderId: 'user', kind: 'input', payload: { text: 'dir fsync fail e2e' } } });
      db.raw.exec(`
        CREATE TRIGGER trg_fail_eio_e2e BEFORE INSERT ON provider_spend_accounting
        WHEN NEW.actor_id = 'w-eio-e2e'
        BEGIN SELECT RAISE(ABORT, 'injected_eio_e2e_spend_fail'); END;
      `);
      setUnconfirmedSpendLedgerFsHooksForTest(eioDirFsyncHooks);
      try {
        const resEioE2e = await runTurnLoop({
          dbPath,
          tracesDir,
          socketPath: sockPath,
          actorId: 'w-eio-e2e',
          sessionId: 'sess-eio-e2e',
          turnId: 'turn-eio-e2e',
          provider: {
            kind: 'mock',
            async generate(): Promise<ModelResponse> {
              return {
                text: 'billable eio',
                toolCalls: [],
                usage: { inputTokens: 10, outputTokens: 5, costCents: 8 },
                stopReason: 'stop',
              };
            },
          },
        });
        assert.equal(resEioE2e.status, 'failed');
        const attEio = db.raw
          .prepare(`SELECT status, failure_reason FROM turn_attempts WHERE actor_id = 'w-eio-e2e' AND turn_id = 'turn-eio-e2e'`)
          .get() as { status: string; failure_reason: string | null } | undefined;
        assert.equal(attEio?.status, 'failed');
        assert.match(
          attEio?.failure_reason ?? '',
          /spend_accounting_ledger_write_failed/,
          'runTurnLoop MUST surface spend_accounting_ledger_write_failed when fsyncDirStrict fails with EIO',
        );
      } finally {
        setUnconfirmedSpendLedgerFsHooksForTest(null);
        db.raw.exec(`DROP TRIGGER IF EXISTS trg_fail_eio_e2e;`);
      }

      // (5) Isolated temporary ledger directory for long (>240 char) accountingId collision freedom
      // so fsync-failure E2E leftovers can NEVER contaminate exact replay count assertions!
      const longTmp = makeTmpDir('leaf-r8-long-keys-');
      const longDbPath = path.join(longTmp, 'state.db');
      await kc.request({ op: 'actor.upsert', actor: { id: 'w-long-key', kind: 'worker', name: 'LongKey', status: 'idle', budgetCents: 500 } });
      const longPrefix = 'acct-' + 'x'.repeat(250);
      const rLong1 = recordUnconfirmedSpendLedger(longDbPath, {
        source: 'api',
        actorId: 'w-long-key',
        sessionId: 'sess-lk',
        turnId: 'turn-lk',
        totalCostCents: 11,
        spendItems: [{ accountingId: `${longPrefix}-A`, kind: 'main', costCents: 11 }],
        error: 'err1',
      });
      const rLong2 = recordUnconfirmedSpendLedger(longDbPath, {
        source: 'api',
        actorId: 'w-long-key',
        sessionId: 'sess-lk',
        turnId: 'turn-lk',
        totalCostCents: 19,
        spendItems: [{ accountingId: `${longPrefix}-B`, kind: 'main', costCents: 19 }],
        error: 'err2',
      });
      assert.equal(rLong1.persisted, true);
      assert.equal(rLong2.persisted, true);
      assert.notEqual(rLong1.filePath, rLong2.filePath, 'long accountingIds sharing >240-char prefix must hash to distinct files');
      const replayLong = await replayUnconfirmedSpendLedger(bClient, longDbPath);
      assert.equal(replayLong.settled, 2, 'isolated long-key ledger MUST settle exact count === 2');
      assert.equal(replayLong.remaining, 0);
      assert.equal(server.ledger.getActor('w-long-key')?.spentCents, 30, 'both long-key spend records (11c + 19c) must bill independently');
    } finally {
      setUnconfirmedSpendLedgerFsHooksForTest(null);
      await bClient.close();
      await kc.close();
      await server.close();
      db.close();
    }
  });

  it('reused warm handle not retained on error/fatal closes ownedLeaseProxy cleanly via closeProcess()', async () => {
    const tmp = makeTmpDir('leaf-r7-p2-warm-close-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sockPath = path.join(tmp, 'kernel.sock');
    const workDir = path.join(tmp, 'wt');
    fs.mkdirSync(workDir, { recursive: true });
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, {
      socketPath: sockPath,
      tracesDir,
      groupCommitMs: 2,
      idleSweepIntervalMs: 0,
      walCheckpointIntervalMs: 0,
      casGcIntervalMs: 0,
    });
    await server.start();
    const kc = new KernelClient(sockPath);
    await kc.connect();
    const storeRo = new ReadOnlyLocalStore({ dbPath, tracesDir });
    const bClient = new BoundaryClient(sockPath);
    await bClient.connect();
    const wd = createTurnWatchdog(DEFAULT_TURN_TIMEOUT_POLICY, () => {});

    try {
      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'w-warm-fatal', kind: 'worker', name: 'WarmFatal', status: 'idle', model: 'codex/gpt-5', workDir },
      });
      const actorRec = storeRo.actors.get('w-warm-fatal')!;
      let closeProcessCalled = 0;
      let disposeCalled = 0;
      const obs = new Set<(rec: RawRecord) => void>();
      let seq = 0;
      const dualCaps: HarnessCapabilities = {
        transport: 'stdio',
        supportsPersistentSession: true,
        supportsResume: true,
        supportsFork: false,
        supportsSteer: 'none',
        supportsInteractiveApprovals: false,
        supportsUserQuestions: false,
        supportsArtifacts: false,
        attribution: 'attributed',
        queue: { durable: false },
        refusedOptions: {},
      };
      const spi: HarnessSessionSpi = {
        driverId: 'oar-codex',
        externalSessionId: 'warm-fatal-ext',
        capabilities: dualCaps,
        pid: 77777,
        async prompt(input) {
          const rec = {
            kind: 'frame',
            seq: ++seq,
            receivedAt: Date.now(),
            sessionId: 'warm-fatal-ext',
            agentPath: [],
            frameType: 'result',
            events: [
              {
                type: 'turn_ended',
                outcome: 'failed',
                failure: {
                  kind: 'account_fatal',
                  code: 'turn_failed',
                  message: 'account suspended',
                  retryable: false,
                },
              },
            ],
            native: {},
          } as unknown as RawRecord;
          for (const o of [...obs]) o(rec);
          return { ok: true, requestId: input.inputId };
        },
        async queue(input) { return { ok: true, requestId: input.inputId }; },
        async abort() { return { ok: true, requestId: 'abort' }; },
        setInteractionHandler() {},
        subscribeRaw(o) {
          obs.add(o);
          return () => { obs.delete(o); };
        },
        records() { return []; },
        async dispose() { disposeCalled += 1; },
      };
      const fakeSession = createHarnessSession(spi, { cwd: workDir });
      const warmHandle = {
        driverId: 'oar-codex',
        continuationKey: 'codex',
        runtimeId: null,
        worktreeRoot: workDir,
        model: 'codex/gpt-5',
        effort: null,
        sandboxMode: 'workspace_write' as const,
        permissionMode: 'auto' as const,
        readOnly: false,
        compactBoundary: null,
        compactSeq: null,
        hasRootToken: false,
        rootTokenExpiresAtMs: null,
        supportsPerTurnEnv: true,
        supportsPerTurnLeaseProxy: true,
        emitsTurnStarted: false,
        updateTurnEnv: () => {},
        updateTurnLeaseProxy: () => true,
        pid: 77777,
        externalSessionId: 'warm-fatal-ext',
        session: fakeSession,
        isExited: () => fakeSession.status().value.state === 'exited',
        getActiveBackgroundTasks: () => fakeSession.status().value.activeBackgroundTasks,
        subscribeRaw: (o: (rec: RawRecord) => void) => fakeSession.subscribeRaw(o),
        abortTurn: async () => { await fakeSession.abort('stop'); },
        stopTask: async () => false,
        closeProcess: async () => {
          closeProcessCalled += 1;
          await fakeSession.dispose();
        },
      };
      const res = await runDirectHarnessDelegateAttempt({
        params: {
          actor: actorRec,
          peekedInbox: [],
          store: storeRo,
          client: bClient,
          tracesDir,
          sessionId: 'sess-wf',
          turnId: 'turn-wf',
          leaseEpoch: 2,
          reserveCents: 0,
          committedSeq: 0,
          sealedCalls: 0,
          readTraceBodies: {},
          turnAbort: new AbortController(),
          getInterrupted: () => ({ interrupted: false }),
        },
        rawCli: 'codex',
        delegateModel: 'gpt-5',
        effectiveSandboxMode: 'workspace_write',
        hasRootToken: false,
        rootTokenExpiresAtMs: null,
        registry: {
          resolve: () =>
            ({
              id: 'oar-codex',
              continuationKey: 'codex',
              transport: 'stdio',
              capabilities: () => dualCaps,
              probe: async () => ({ available: true, driverId: 'oar-codex' }),
              open: async () => {
                throw new Error('must not open fresh driver');
              },
            }) as unknown as HarnessDriver,
        },
        resolveSecurity: () => ({ sandboxMode: 'workspace_write', permissionMode: 'auto' }),
        workerLifecycle: undefined,
        reusableWarmHandle: warmHandle,
        wtInfo: { worktreeRoot: workDir, delegateCwd: workDir },
        env: { LEAF_KERNEL_SOCK: sockPath },
        runtimeEnv: {},
        localRuntime: null,
        attemptPrompt: 'hi',
        attemptStartedAt: Date.now(),
        resumeSid: null,
        watchdog: wd,
        watchdogTimedOutReason: () => null,
        onDelegateEvent: () => {},
      });
      assert.equal(res.retainedSessionHandle, null, 'exited/failed warm handle must not be retained');
      assert.equal(closeProcessCalled, 1, 'R7-P2: reused warm handle not retained MUST invoke closeProcess() to release ownedLeaseProxy immediately');
      assert.equal(disposeCalled, 1);
    } finally {
      wd.dispose();
      await bClient.close();
      storeRo.close();
      await kc.close();
      await server.close();
      db.close();
    }
  });

  it('durable parent-directory ancestry fsync for brand-new ledgerDir & quarantineDir + readdirSync error surfacing', async () => {
    const tmp = makeTmpDir('leaf-r8-dir-durability-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sockPath = path.join(tmp, 'kernel.sock');
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, {
      socketPath: sockPath,
      tracesDir,
      groupCommitMs: 2,
      idleSweepIntervalMs: 0,
      walCheckpointIntervalMs: 0,
      casGcIntervalMs: 0,
    });
    await server.start();
    const bClient = new BoundaryClient(sockPath);
    await bClient.connect();

    try {
      // (a) Brand-new ledgerDir: inject EIO specifically on fsyncSync of path.dirname(ledgerDir)
      const freshStateDir = path.join(tmp, 'fresh-state');
      fs.mkdirSync(freshStateDir, { recursive: true });
      const freshDbPath = path.join(freshStateDir, 'state.db');
      const freshLedgerDir = resolveUnconfirmedSpendLedgerPath(freshDbPath);
      const freshLedgerParent = path.dirname(freshLedgerDir);
      assert.equal(fs.existsSync(freshLedgerDir), false, 'precondition: ledgerDir must not exist yet');

      const fdToPathA = new Map<number, string>();
      const syncedDirsA: string[] = [];
      const failLedgerParentHooks = {
        openSync: ((p: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => {
          const fd = fs.openSync(p, flags, mode);
          fdToPathA.set(fd, path.resolve(String(p)));
          return fd;
        }) as typeof fs.openSync,
        fsyncSync: (fd: number) => {
          const p = fdToPathA.get(fd);
          if (p) syncedDirsA.push(p);
          if (p === path.resolve(freshLedgerParent)) {
            throw Object.assign(new Error('EIO: injected ledger parent dir fsync failure'), { code: 'EIO' });
          }
          return fs.fsyncSync(fd);
        },
        closeSync: (fd: number) => {
          fdToPathA.delete(fd);
          return fs.closeSync(fd);
        },
      };

      const failRes = recordUnconfirmedSpendLedger(
        freshDbPath,
        {
          source: 'api',
          actorId: 'w-dir-ancestry',
          sessionId: 'sess-anc-1',
          turnId: 'turn-anc-1',
          totalCostCents: 15,
          spendItems: [{ accountingId: 'acct-anc-1', kind: 'main', costCents: 15 }],
          error: 'sqlite_busy',
        },
        { fsHooks: failLedgerParentHooks },
      );
      assert.equal(failRes.persisted, false, 'P1-R7-3: EIO on path.dirname(ledgerDir) fsync MUST return persisted: false');
      assert.match(failRes.error ?? '', /EIO/);
      assert.ok(syncedDirsA.includes(path.resolve(freshLedgerParent)), 'must attempt fsync on path.dirname(ledgerDir)');
      assert.equal(fs.existsSync(failRes.filePath), false, 'failed parent dir sync must not leave active record behind');
      assert.equal(
        fs.existsSync(freshLedgerDir),
        true,
        'P1-R9-1: empty ledgerDir MUST NOT be removed/replaced via rmdirSync rollback on parent fsync failure',
      );
      const freshLedgerInoAfterFail = fs.statSync(freshLedgerDir).ino;

      // Subsequent clean write MUST preserve the same ledgerDir incarnation and unconditionally fsync BOTH parent and ledgerDir!
      const syncedDirsClean: string[] = [];
      const fdToPathClean = new Map<number, string>();
      const okRes = recordUnconfirmedSpendLedger(
        freshDbPath,
        {
          source: 'api',
          actorId: 'w-missing-for-quarantine',
          sessionId: 'sess-q-1',
          turnId: 'turn-q-1',
          totalCostCents: 21,
          spendItems: [{ accountingId: 'acct-q-1', kind: 'main', costCents: 21 }],
          error: 'sqlite_busy',
        },
        {
          fsHooks: {
            openSync: ((p: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => {
              const fd = fs.openSync(p, flags, mode);
              fdToPathClean.set(fd, path.resolve(String(p)));
              return fd;
            }) as typeof fs.openSync,
            fsyncSync: (fd: number) => {
              const p = fdToPathClean.get(fd);
              if (p) syncedDirsClean.push(p);
              return fs.fsyncSync(fd);
            },
            closeSync: (fd: number) => {
              fdToPathClean.delete(fd);
              return fs.closeSync(fd);
            },
          },
        },
      );
      assert.equal(okRes.persisted, true);
      assert.equal(
        fs.statSync(freshLedgerDir).ino,
        freshLedgerInoAfterFail,
        'P1-R9-1: subsequent clean write must preserve the exact ledgerDir incarnation',
      );
      assert.ok(syncedDirsClean.includes(path.resolve(freshLedgerParent)), 'must durably sync path.dirname(ledgerDir)');
      assert.ok(syncedDirsClean.includes(path.resolve(freshLedgerDir)), 'must durably sync ledgerDir');

      // (b) Brand-new quarantine/: inject EIO specifically on fsyncSync of path.dirname(quarantineDir) === freshLedgerDir!
      const quarantineDir = path.join(freshLedgerDir, 'quarantine');
      assert.equal(fs.existsSync(quarantineDir), false, 'precondition: quarantineDir must not exist yet');

      const fdToPathQ = new Map<number, string>();
      const syncedDirsQ: string[] = [];
      const failQuarantineParentHooks = {
        openSync: ((p: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => {
          const fd = fs.openSync(p, flags, mode);
          fdToPathQ.set(fd, path.resolve(String(p)));
          return fd;
        }) as typeof fs.openSync,
        fsyncSync: (fd: number) => {
          const p = fdToPathQ.get(fd);
          if (p) syncedDirsQ.push(p);
          if (p === path.resolve(freshLedgerDir)) {
            throw Object.assign(new Error('EIO: injected quarantine parent (ledgerDir) fsync failure'), { code: 'EIO' });
          }
          return fs.fsyncSync(fd);
        },
        closeSync: (fd: number) => {
          fdToPathQ.delete(fd);
          return fs.closeSync(fd);
        },
      };

      const failQReplay = await replayUnconfirmedSpendLedger(bClient, freshDbPath, {
        fsHooks: failQuarantineParentHooks,
      });
      assert.equal(failQReplay.settled, 0);
      assert.equal(failQReplay.quarantined, 0);
      assert.equal(failQReplay.remaining, 1, 'active record MUST NOT be unlinked when quarantine parent dir fsync fails');
      assert.equal(fs.existsSync(okRes.filePath), true, 'P1-R7-3: active record file MUST survive intact on quarantine parent EIO');
      assert.ok(syncedDirsQ.includes(path.resolve(freshLedgerDir)), 'must attempt fsync on path.dirname(quarantineDir)');
      assert.ok(failQReplay.errors.some((e) => e.includes('EIO')));

      // After EIO clears, replay MUST quarantine cleanly and unlink active file!
      const okQReplay = await replayUnconfirmedSpendLedger(bClient, freshDbPath);
      assert.equal(okQReplay.quarantined, 1);
      assert.equal(okQReplay.remaining, 0);
      assert.equal(fs.existsSync(okRes.filePath), false);
      const inspectedAfterQ = inspectUnconfirmedSpendLedger(freshDbPath);
      assert.equal(inspectedAfterQ.quarantinedEntries.length, 1);
      assert.equal(inspectedAfterQ.quarantinedEntries[0]?.quarantineReason, 'ACTOR_NOT_FOUND');

      // (c) Distinguish ENOENT (empty) from genuine readdirSync EACCES/EIO errors
      const missingDirDb = path.join(tmp, 'does-not-exist', 'state.db');
      assert.equal(hasPendingUnconfirmedSpendLedger(missingDirDb), false);
      const missingInspected = inspectUnconfirmedSpendLedger(missingDirDb);
      assert.equal(missingInspected.entries.length, 0);
      assert.equal(missingInspected.readErrors, undefined);

      const eaccesReaddirHooks = {
        readdirSync: (() => {
          throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
        }) as unknown as typeof fs.readdirSync,
      };
      const eaccesInspected = inspectUnconfirmedSpendLedger(freshDbPath, { fsHooks: eaccesReaddirHooks });
      assert.ok((eaccesInspected.readErrors?.length ?? 0) >= 1, 'genuine readdirSync EACCES must be surfaced in inspect');
      assert.match(eaccesInspected.readErrors?.[0] ?? '', /EACCES/);
      assert.equal(
        hasPendingUnconfirmedSpendLedger(freshDbPath, { fsHooks: eaccesReaddirHooks }),
        true,
        'genuine readdirSync EACCES must NOT silently report empty',
      );
      const readErrEvents: Array<Record<string, unknown>> = [];
      const eaccesReplay = await replayUnconfirmedSpendLedger(bClient, freshDbPath, {
        fsHooks: eaccesReaddirHooks,
        emit: (ev) => readErrEvents.push(ev),
      });
      assert.ok(eaccesReplay.errors.some((e) => e.includes('EACCES')), 'replay must surface readdirSync EACCES');
      assert.ok(readErrEvents.some((e) => e.event === 'runner.unconfirmed_spend_ledger_read_error'));
    } finally {
      await bClient.close();
      await server.close();
      db.close();
    }
  });

  it('content-addressed spend ledger filenames preserve conflicting same-accountingId records across concurrent replay and quarantine ACCOUNTING_ID_CONFLICT', async () => {
    const tmp = makeTmpDir('leaf-r8-content-addressed-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sockPath = path.join(tmp, 'kernel.sock');
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, {
      socketPath: sockPath,
      tracesDir,
      groupCommitMs: 2,
      idleSweepIntervalMs: 0,
      walCheckpointIntervalMs: 0,
      casGcIntervalMs: 0,
    });
    await server.start();
    const kc = new KernelClient(sockPath);
    await kc.connect();
    const bClient = new BoundaryClient(sockPath);
    await bClient.connect();

    try {
      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'w-dup', kind: 'worker', name: 'Dup', status: 'idle', budgetCents: 500 },
      });
      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'w-conflict', kind: 'worker', name: 'Conflict', status: 'idle', budgetCents: 500 },
      });

      // (1) Identical duplicate record -> single immutable filename, clean idempotent replay
      const dupLedgerDb = path.join(makeTmpDir('leaf-r8-dup-'), 'state.db');
      const dup1 = recordUnconfirmedSpendLedger(dupLedgerDb, {
        source: 'api',
        actorId: 'w-dup',
        sessionId: 'sess-dup',
        turnId: 'turn-dup',
        leaseEpoch: 3,
        reservationId: 'res-dup',
        totalCostCents: 17,
        spendItems: [{ accountingId: 'acct-dup-1', kind: 'main', costCents: 17, inputTokens: 100, outputTokens: 20 }],
        error: 'transient_1',
      });
      const dup2 = recordUnconfirmedSpendLedger(dupLedgerDb, {
        source: 'api',
        actorId: 'w-dup',
        sessionId: 'sess-dup',
        turnId: 'turn-dup',
        leaseEpoch: 3,
        reservationId: 'res-dup',
        totalCostCents: 17,
        spendItems: [{ accountingId: 'acct-dup-1', kind: 'main', costCents: 17, inputTokens: 100, outputTokens: 20 }],
        error: 'transient_2',
      });
      assert.equal(dup1.persisted, true);
      assert.equal(dup2.persisted, true);
      assert.equal(dup1.filePath, dup2.filePath, 'identical duplicate financial payloads must map to the exact same immutable file');
      assert.equal(inspectUnconfirmedSpendLedger(dupLedgerDb).entries.length, 1);
      const dupReplay = await replayUnconfirmedSpendLedger(bClient, dupLedgerDb);
      assert.equal(dupReplay.settled, 1);
      assert.equal(dupReplay.remaining, 0);
      assert.equal(server.ledger.getActor('w-dup')?.spentCents, 17);

      // (2) Conflicting same-accountingId records (17c then concurrent 29c during outstanding replay of 17c)
      const rec17 = recordUnconfirmedSpendLedger(dbPath, {
        source: 'api',
        actorId: 'w-conflict',
        sessionId: 'sess-c1',
        turnId: 'turn-c1',
        leaseEpoch: 5,
        totalCostCents: 17,
        spendItems: [{ accountingId: 'acct-shared-id', kind: 'main', costCents: 17, inputTokens: 100, outputTokens: 20 }],
        error: 'transient_17',
      });
      assert.equal(rec17.persisted, true);

      let rec29Path = '';
      let injectedConflict = false;
      const wrappedClient: Pick<BoundaryClient, 'commitBoundary' | 'isConnected'> = {
        isConnected: () => bClient.isConnected(),
        commitBoundary: async (payload) => {
          const out = await bClient.commitBoundary(payload);
          if (!injectedConflict) {
            injectedConflict = true;
            // Concurrent conflicting 29c write for the EXACT same accountingId BEFORE 17c is unlinked!
            const rec29 = recordUnconfirmedSpendLedger(dbPath, {
              source: 'api',
              actorId: 'w-conflict',
              sessionId: 'sess-c1',
              turnId: 'turn-c1',
              leaseEpoch: 5,
              totalCostCents: 29,
              spendItems: [{ accountingId: 'acct-shared-id', kind: 'main', costCents: 29, inputTokens: 100, outputTokens: 20 }],
              error: 'conflicting_29',
            });
            assert.equal(rec29.persisted, true);
            rec29Path = rec29.filePath;
            assert.notEqual(rec29Path, rec17.filePath, 'P1-R7-4: conflicting financial values MUST map to distinct immutable filenames');
          }
          return out;
        },
      };

      const pass1 = await replayUnconfirmedSpendLedger(wrappedClient, dbPath);
      assert.equal(injectedConflict, true);
      assert.equal(pass1.settled, 1, '17c record must settle cleanly');
      assert.equal(pass1.remaining, 1, 'conflicting 29c record MUST survive intact after 17c unlinks its own file');
      assert.equal(fs.existsSync(rec17.filePath), false, '17c file must be unlinked');
      assert.equal(fs.existsSync(rec29Path), true, '29c file MUST survive untouched');
      assert.equal(server.ledger.getActor('w-conflict')?.spentCents, 17);

      // Pass 2: replaying 29c hits Kernel ACCOUNTING_ID_CONFLICT -> quarantined (NOT silently deleted!)
      const conflictEvents: Array<Record<string, unknown>> = [];
      const pass2 = await replayUnconfirmedSpendLedger(bClient, dbPath, {
        emit: (ev) => conflictEvents.push(ev),
      });
      assert.equal(pass2.settled, 0, 'conflicting 29c record MUST NOT be counted as settled');
      assert.equal(pass2.quarantined, 1, 'conflicting 29c record MUST be quarantined');
      assert.equal(pass2.remaining, 0);
      assert.equal(server.ledger.getActor('w-conflict')?.spentCents, 17, 'actor balance must stay exact 17c');

      const inspected = inspectUnconfirmedSpendLedger(dbPath);
      assert.equal(inspected.entries.length, 0);
      assert.equal(inspected.quarantinedEntries.length, 1);
      assert.equal(inspected.quarantinedEntries[0]?.quarantineReason, 'ACCOUNTING_ID_CONFLICT');
      assert.equal(inspected.quarantinedEntries[0]?.entry.totalCostCents, 29);
      assert.equal(inspected.quarantinedEntries[0]?.entry.spendItems[0]?.accountingId, 'acct-shared-id');
      assert.ok(
        conflictEvents.some(
          (e) => e.event === 'runner.unconfirmed_spend_quarantined' && e.reason === 'ACCOUNTING_ID_CONFLICT',
        ),
      );
    } finally {
      await bClient.close();
      await kc.close();
      await server.close();
      db.close();
    }
  });

  it('throwing/rejecting onUnconfirmedTurnRelease falls back to shared reconciler (preserving failure settlement & releasing real Kernel lease) + unambiguous reconciler tuple keys', async () => {
    const tmp = makeTmpDir('leaf-r8-release-handoff-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sockPath = path.join(tmp, 'kernel.sock');
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, {
      socketPath: sockPath,
      tracesDir,
      groupCommitMs: 2,
      idleSweepIntervalMs: 0,
      walCheckpointIntervalMs: 0,
      casGcIntervalMs: 0,
    });
    await server.start();
    const kc = new KernelClient(sockPath);
    await kc.connect();
    const sharedClient = new BoundaryClient(sockPath);
    await sharedClient.connect();

    try {
      // Unambiguous JSON tuple key in TurnReleaseReconciler (delimiter-collision freedom)
      const fakeReconcilerClient = {
        isConnected: () => true,
        releaseTurn: async (actorId: string) => ({ actorId, hasPendingInbox: false, released: false }),
      };
      const tupleReconciler = new TurnReleaseReconciler({
        client: fakeReconcilerClient,
        backoffMs: [60_000],
        reconcileIntervalMs: 60_000,
      });
      tupleReconciler.enqueue({ actorId: 'a:b', turnId: 'c', leaseEpoch: 1 });
      tupleReconciler.enqueue({ actorId: 'a', turnId: 'b:c', leaseEpoch: 1 });
      assert.equal(tupleReconciler.size, 2, 'P2-1: (a:b, c, 1) and (a, b:c, 1) MUST NOT collide');
      tupleReconciler.clear();

      // Exercise BOTH synchronously throwing AND asynchronously rejecting onUnconfirmedTurnRelease
      // with a REAL active Kernel lease on a shared BoundaryClient!
      for (const mode of ['sync_throw', 'async_reject'] as const) {
        const actorId = `w-handoff-${mode}`;
        const turnId = `turn-handoff-${mode}`;
        await kc.request({
          op: 'actor.upsert',
          actor: { id: actorId, kind: 'worker', name: actorId, status: 'idle', model: 'mock/v1', budgetCents: 100 },
        });
        await kc.request({
          op: 'inbox.post',
          message: { targetActorId: actorId, senderId: 'user', kind: 'input', payload: { text: `test ${mode}` } },
        });

        let releaseCalls = 0;
        let handoffCalls = 0;
        const origReleaseTurn = sharedClient.releaseTurn.bind(sharedClient);
        sharedClient.releaseTurn = async (aId, tId, epoch, opts) => {
          if (aId === actorId) {
            releaseCalls += 1;
            // Fail all 3 foreground attempts so onUnconfirmedTurnRelease is invoked;
            // succeed on attempt 4+ when the fallback shared-client TurnReleaseReconciler retries!
            if (releaseCalls <= 3) {
              throw new Error(`injected_transient_release_fail_${releaseCalls}`);
            }
          }
          return origReleaseTurn(aId, tId, epoch, opts);
        };

        try {
          const summary = await runTurnLoop({
            dbPath,
            tracesDir,
            socketPath: sockPath,
            existingClient: sharedClient,
            actorId,
            sessionId: `sess-${mode}`,
            turnId,
            provider: {
              kind: 'mock',
              async generate(): Promise<ModelResponse> {
                throw new Error(`provider_boom_${mode}`);
              },
            },
            onUnconfirmedTurnRelease:
              mode === 'sync_throw'
                ? () => {
                    handoffCalls += 1;
                    throw new Error('sync_handoff_callback_failed');
                  }
                : async () => {
                    handoffCalls += 1;
                    throw new Error('async_handoff_callback_failed');
                  },
          });

          assert.equal(summary.status, 'failed');
          assert.equal(handoffCalls, 1, `${mode}: onUnconfirmedTurnRelease must have been called once`);
          assert.equal(sharedClient.isConnected(), true, `${mode}: shared client MUST stay connected`);

          // Wait for fallback shared-client TurnReleaseReconciler to release the REAL Kernel lease!
          const deadline = Date.now() + 5_000;
          while (Date.now() < deadline && server.scheduler.getActiveTurn(actorId) !== undefined) {
            await new Promise((r) => setTimeout(r, 25));
          }
          assert.equal(
            server.scheduler.getActiveTurn(actorId),
            undefined,
            `P1-R7-6 (${mode}): fallback shared reconciler MUST release the real Kernel lease after callback failure`,
          );
          assert.ok(releaseCalls >= 4, `${mode}: background fallback retry must have run after 3 foreground failures`);

          const attemptRow = db.raw
            .prepare(`SELECT status, failure_reason FROM turn_attempts WHERE actor_id = ? AND turn_id = ?`)
            .get(actorId, turnId) as { status: string; failure_reason: string | null } | undefined;
          assert.equal(attemptRow?.status, 'failed', `P1-R7-6 (${mode}): failure settlement status must be preserved`);
          assert.match(attemptRow?.failure_reason ?? '', new RegExp(`provider_boom_${mode}`));
        } finally {
          sharedClient.releaseTurn = origReleaseTurn;
        }
      }
    } finally {
      await sharedClient.close();
      await kc.close();
      await server.close();
      db.close();
    }
  });

  it('native-mode warm handle closes real owned WorkerCapabilityProxy via closeProcess() on non-retained account_fatal exit', async () => {
    const tmp = makeTmpDir('leaf-r8-p2-native-warm-proxy-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sockPath = path.join(tmp, 'kernel.sock');
    const workDir = path.join(tmp, 'wt');
    fs.mkdirSync(workDir, { recursive: true });
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, {
      socketPath: sockPath,
      tracesDir,
      groupCommitMs: 2,
      idleSweepIntervalMs: 0,
      walCheckpointIntervalMs: 0,
      casGcIntervalMs: 0,
    });
    await server.start();
    const kc = new KernelClient(sockPath);
    await kc.connect();
    const sharedClient = new BoundaryClient(sockPath);
    await sharedClient.connect();
    const lifecycle = new PersistentWorkerLifecycleManager();

    try {
      const actorId = 'w-native-warm-proxy';
      await kc.request({
        op: 'actor.upsert',
        actor: { id: actorId, kind: 'worker', name: 'NativeWarmProxy', status: 'idle', model: 'codex/gpt-5', workDir },
      });

      let openCount = 0;
      let promptCount = 0;
      let disposeCount = 0;
      let capturedProxySock = '';
      const obs = new Set<(rec: RawRecord) => void>();
      let seq = 0;

      const dualCaps: HarnessCapabilities = {
        transport: 'stdio',
        supportsPersistentSession: true,
        supportsResume: true,
        supportsFork: false,
        supportsSteer: 'none',
        supportsInteractiveApprovals: false,
        supportsUserQuestions: false,
        supportsArtifacts: false,
        attribution: 'attributed',
        queue: { durable: false },
        refusedOptions: {},
      };

      const fakeDriver = {
        id: 'oar-codex',
        continuationKey: 'codex',
        transport: 'stdio',
        capabilities: () => dualCaps,
        probe: async () => ({ available: true, driverId: 'oar-codex' }),
        open: async (opts: { env?: NodeJS.ProcessEnv }) => {
          openCount += 1;
          capturedProxySock = opts.env?.LEAF_CTX_PROXY_SOCK ?? '';
          const spi: HarnessSessionSpi = {
            driverId: 'oar-codex',
            externalSessionId: 'native-warm-ext-1',
            capabilities: dualCaps,
            pid: 88888,
            async prompt(input) {
              promptCount += 1;
              const emit = (rec: RawRecord) => { for (const o of [...obs]) o(rec); };
              if (promptCount === 1) {
                emit({
                  kind: 'frame',
                  seq: ++seq,
                  receivedAt: Date.now(),
                  sessionId: 'native-warm-ext-1',
                  agentPath: [],
                  frameType: 'result',
                  events: [{ type: 'turn_ended', outcome: 'completed', finalText: 'warm turn 1 ok' }],
                  native: {},
                } as unknown as RawRecord);
              } else {
                emit({
                  kind: 'frame',
                  seq: ++seq,
                  receivedAt: Date.now(),
                  sessionId: 'native-warm-ext-1',
                  agentPath: [],
                  frameType: 'result',
                  events: [
                    {
                      type: 'turn_ended',
                      outcome: 'failed',
                      failure: {
                        kind: 'account_fatal',
                        code: 'turn_failed',
                        message: 'account suspended native warm',
                        retryable: false,
                      },
                    },
                  ],
                  native: {},
                } as unknown as RawRecord);
              }
              return { ok: true, requestId: input.inputId };
            },
            async queue(input) { return { ok: true, requestId: input.inputId }; },
            async abort() { return { ok: true, requestId: 'abort' }; },
            setInteractionHandler() {},
            subscribeRaw(o) {
              obs.add(o);
              return () => { obs.delete(o); };
            },
            records() { return []; },
            async dispose() { disposeCount += 1; },
          };
          return spi;
        },
      } as unknown as HarnessDriver;

      const customRegistry = new HarnessDriverRegistry();
      customRegistry.register(fakeDriver);

      // Turn 1: starts REAL WorkerCapabilityProxy via startRunnerCtxProxy and retains warm handle
      await kc.request({
        op: 'inbox.post',
        message: { targetActorId: actorId, senderId: 'user', kind: 'input', payload: { text: 'native warm 1' } },
      });
      const r1 = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        existingClient: sharedClient,
        actorId,
        sessionId: 'sess-nw-1',
        turnId: 'turn-nw-1',
        workerLifecycle: lifecycle,
        harnessRegistry: customRegistry,
        harnessDriverId: 'oar-codex',
        env: { ...process.env, LEAF_KERNEL_SOCK: sockPath },
      });
      assert.equal(r1.status, 'completed');
      assert.equal(openCount, 1);
      assert.ok(capturedProxySock, 'Turn 1 must start a real WorkerCapabilityProxy socket in native mode');
      assert.equal(fs.existsSync(capturedProxySock), true, 'owned WorkerCapabilityProxy socket must be live after Turn 1');

      // Turn 2: reuses exact warm handle and exits with account_fatal -> MUST close real WorkerCapabilityProxy!
      await kc.request({
        op: 'inbox.post',
        message: { targetActorId: actorId, senderId: 'user', kind: 'input', payload: { text: 'native warm 2 fatal' } },
      });
      const r2 = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        existingClient: sharedClient,
        actorId,
        sessionId: 'sess-nw-1',
        turnId: 'turn-nw-2',
        workerLifecycle: lifecycle,
        harnessRegistry: customRegistry,
        harnessDriverId: 'oar-codex',
        env: { ...process.env, LEAF_KERNEL_SOCK: sockPath },
      });
      assert.equal(r2.status, 'failed');
      assert.equal(openCount, 1, 'Turn 2 MUST reuse the exact Turn 1 warm handle');
      assert.equal(promptCount, 2);
      assert.equal(disposeCount, 1, 'non-retained warm handle must dispose underlying session');
      assert.equal(
        fs.existsSync(capturedProxySock),
        false,
        'R8-P2-3: non-retained warm handle in native mode MUST close its real owned WorkerCapabilityProxy socket via closeProcess()',
      );
      await assert.rejects(
        () =>
          new Promise<void>((resolve, reject) => {
            const c = net.createConnection(capturedProxySock);
            c.once('connect', () => { c.destroy(); resolve(); });
            c.once('error', reject);
          }),
        /ENOENT|ECONNREFUSED/,
        'closed owned WorkerCapabilityProxy socket must reject new connections',
      );
    } finally {
      await lifecycle.shutdown().catch(() => {});
      await sharedClient.close();
      await kc.close();
      await server.close();
      db.close();
    }
  });

  it('concurrent ledger & quarantine dir creation unconditionally fsyncs parent dirs and fails closed on parent EIO', async () => {
    const tmp = makeTmpDir('leaf-r9-p1-concurrent-dir-fsync-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sockPath = path.join(tmp, 'kernel.sock');
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, {
      socketPath: sockPath,
      tracesDir,
      groupCommitMs: 2,
      idleSweepIntervalMs: 0,
      walCheckpointIntervalMs: 0,
      casGcIntervalMs: 0,
    });
    await server.start();
    const kc = new KernelClient(sockPath);
    await kc.connect();
    const bClient = new BoundaryClient(sockPath);
    await bClient.connect();

    try {
      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'w-r9-concurrent', kind: 'worker', name: 'ConcurrentFsync', status: 'idle', budgetCents: 200 },
      });

      // (a) Active ledgerDir concurrent creation: Writer B runs right after Writer A's real mkdirSync(ledgerDir)
      //     and BEFORE Writer A's parent fsync, with EIO injected on path.dirname(ledgerDir) fsync.
      const stateDirA = path.join(tmp, 'concurrent-state');
      fs.mkdirSync(stateDirA, { recursive: true });
      const targetDbA = path.join(stateDirA, 'state.db');
      const ledgerDirA = resolveUnconfirmedSpendLedgerPath(targetDbA);
      const ledgerParentA = path.resolve(path.dirname(ledgerDirA));
      assert.equal(fs.existsSync(ledgerDirA), false);

      const writerBResults: Array<ReturnType<typeof recordUnconfirmedSpendLedger>> = [];
      let writerBSawExistingDir = false;
      const writerBSyncedDirs: string[] = [];

      const makeParentEioHooks = (opts: {
        onAfterMkdir?: (dir: string) => void;
        syncedLog: string[];
        failDir: string;
      }) => {
        const fdToPath = new Map<number, string>();
        return {
          mkdirSync: ((p: fs.PathLike, options?: fs.MakeDirectoryOptions) => {
            const res = fs.mkdirSync(p, options);
            opts.onAfterMkdir?.(path.resolve(String(p)));
            return res;
          }) as typeof fs.mkdirSync,
          openSync: ((p: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => {
            const fd = fs.openSync(p, flags, mode);
            fdToPath.set(fd, path.resolve(String(p)));
            return fd;
          }) as typeof fs.openSync,
          fsyncSync: (fd: number) => {
            const p = fdToPath.get(fd);
            if (p) opts.syncedLog.push(p);
            if (p === path.resolve(opts.failDir)) {
              throw Object.assign(new Error(`EIO: injected parent fsync failure on ${p}`), { code: 'EIO' });
            }
            return fs.fsyncSync(fd);
          },
          closeSync: (fd: number) => {
            fdToPath.delete(fd);
            return fs.closeSync(fd);
          },
        };
      };

      const writerASyncedDirs: string[] = [];
      let writerBTriggered = false;
      const writerAResult = recordUnconfirmedSpendLedger(
        targetDbA,
        {
          source: 'api',
          actorId: 'w-r9-concurrent',
          sessionId: 'sess-r9-a',
          turnId: 'turn-r9-a',
          totalCostCents: 12,
          spendItems: [{ accountingId: 'acct-r9-a', kind: 'main', costCents: 12 }],
          error: 'sqlite_busy',
        },
        {
          fsHooks: makeParentEioHooks({
            syncedLog: writerASyncedDirs,
            failDir: ledgerParentA,
            onAfterMkdir: (dir) => {
              if (dir === path.resolve(ledgerDirA) && !writerBTriggered) {
                writerBTriggered = true;
                writerBSawExistingDir = fs.existsSync(ledgerDirA);
                writerBResults.push(
                  recordUnconfirmedSpendLedger(
                    targetDbA,
                    {
                      source: 'api',
                      actorId: 'w-r9-concurrent',
                      sessionId: 'sess-r9-b',
                      turnId: 'turn-r9-b',
                      totalCostCents: 19,
                      spendItems: [{ accountingId: 'acct-r9-b', kind: 'main', costCents: 19 }],
                      error: 'sqlite_busy',
                    },
                    {
                      fsHooks: makeParentEioHooks({
                        syncedLog: writerBSyncedDirs,
                        failDir: ledgerParentA,
                      }),
                    },
                  ),
                );
              }
            },
          }),
        },
      );

      assert.equal(writerBSawExistingDir, true, 'precondition: Writer B must observe ledgerDir already created by Writer A');
      assert.equal(writerBResults.length, 1, 'Writer B must have executed during Writer A pre-fsync window');
      const writerBResult = writerBResults[0]!;
      assert.equal(writerAResult.persisted, false, 'P1-R8-1: Writer A MUST fail closed on parent EIO');
      assert.equal(writerBResult.persisted, false, 'P1-R8-1: concurrent Writer B MUST ALSO fail closed even though ledgerDir already existed');
      assert.match(writerAResult.error ?? '', /EIO/);
      assert.match(writerBResult.error ?? '', /EIO/);
      assert.ok(writerBSyncedDirs.includes(ledgerParentA), 'Writer B MUST unconditionally attempt fsync on path.dirname(ledgerDir)');
      assert.equal(fs.existsSync(ledgerDirA), true, 'empty ledgerDir must remain intact without rollback');
      assert.equal(fs.existsSync(writerAResult.filePath), false, 'Writer A must not leave a record file');
      assert.equal(fs.existsSync(writerBResult.filePath), false, 'Writer B must not leave a record file');

      // Once EIO clears, subsequent writes succeed cleanly and replay exact spend to Kernel!
      const cleanWrite1 = recordUnconfirmedSpendLedger(targetDbA, {
        source: 'api',
        actorId: 'w-r9-concurrent',
        sessionId: 'sess-r9-a',
        turnId: 'turn-r9-a',
        totalCostCents: 12,
        spendItems: [{ accountingId: 'acct-r9-a', kind: 'main', costCents: 12 }],
        error: 'sqlite_busy',
      });
      const cleanWrite2 = recordUnconfirmedSpendLedger(targetDbA, {
        source: 'api',
        actorId: 'w-r9-concurrent',
        sessionId: 'sess-r9-b',
        turnId: 'turn-r9-b',
        totalCostCents: 19,
        spendItems: [{ accountingId: 'acct-r9-b', kind: 'main', costCents: 19 }],
        error: 'sqlite_busy',
      });
      assert.equal(cleanWrite1.persisted, true);
      assert.equal(cleanWrite2.persisted, true);

      const replayClean = await replayUnconfirmedSpendLedger(bClient, targetDbA);
      assert.equal(replayClean.settled, 2);
      assert.equal(replayClean.remaining, 0);
      assert.equal(server.ledger.getActor('w-r9-concurrent')?.spentCents, 31);

      // (b) Quarantine concurrent creation + parent EIO:
      //     Record an unreconcilable entry (ACTOR_NOT_FOUND), pre-create quarantine/ concurrently
      //     BEFORE quarantine parent fsync, and verify BOTH ledgerDir EIO AND path.dirname(ledgerDir) EIO
      //     fail closed without unlinking the active record!
      const qRec = recordUnconfirmedSpendLedger(targetDbA, {
        source: 'api',
        actorId: 'w-r9-missing-actor',
        sessionId: 'sess-r9-q',
        turnId: 'turn-r9-q',
        totalCostCents: 27,
        spendItems: [{ accountingId: 'acct-r9-q', kind: 'main', costCents: 27 }],
        error: 'sqlite_busy',
      });
      assert.equal(qRec.persisted, true);
      const quarantineDirA = path.join(ledgerDirA, 'quarantine');
      // Simulate concurrent process creating quarantine/ right before our quarantine call
      fs.mkdirSync(quarantineDirA, { recursive: true, mode: 0o700 });

      // Case b1: EIO on ledgerDir (parent of quarantine/) even though quarantine/ already exists!
      const qSynced1: string[] = [];
      const qFailLedgerDir = await replayUnconfirmedSpendLedger(bClient, targetDbA, {
        fsHooks: makeParentEioHooks({ syncedLog: qSynced1, failDir: path.resolve(ledgerDirA) }),
      });
      assert.equal(qFailLedgerDir.quarantined, 0);
      assert.equal(qFailLedgerDir.remaining, 1);
      assert.equal(fs.existsSync(qRec.filePath), true, 'P1-R8-1: active record MUST NOT be unlinked when ledgerDir fsync fails for existing quarantine/');
      assert.ok(qSynced1.includes(ledgerParentA), 'quarantine MUST unconditionally fsync path.dirname(ledgerDir) first');
      assert.ok(qSynced1.includes(path.resolve(ledgerDirA)), 'quarantine MUST unconditionally fsync ledgerDir even when quarantine/ already exists');

      // Case b2: EIO on path.dirname(ledgerDir) even though BOTH ledgerDir and quarantine/ already exist!
      const qSynced2: string[] = [];
      const qFailGrandparent = await replayUnconfirmedSpendLedger(bClient, targetDbA, {
        fsHooks: makeParentEioHooks({ syncedLog: qSynced2, failDir: ledgerParentA }),
      });
      assert.equal(qFailGrandparent.quarantined, 0);
      assert.equal(qFailGrandparent.remaining, 1);
      assert.equal(fs.existsSync(qRec.filePath), true, 'P1-R8-1: active record MUST NOT be unlinked when path.dirname(ledgerDir) fsync fails');
      assert.ok(qSynced2.includes(ledgerParentA));

      // Clear EIO -> quarantine succeeds cleanly and unlinks active record!
      const qOk = await replayUnconfirmedSpendLedger(bClient, targetDbA);
      assert.equal(qOk.quarantined, 1);
      assert.equal(qOk.remaining, 0);
      assert.equal(fs.existsSync(qRec.filePath), false);
      const inspectedQ = inspectUnconfirmedSpendLedger(targetDbA);
      assert.equal(inspectedQ.quarantinedEntries.length, 1);
      assert.equal(inspectedQ.quarantinedEntries[0]?.entry.actorId, 'w-r9-missing-actor');
      assert.equal(inspectedQ.quarantinedEntries[0]?.quarantineReason, 'ACTOR_NOT_FOUND');
    } finally {
      await bClient.close();
      await kc.close();
      await server.close();
      db.close();
    }
  });

  it('BoundaryClient & TurnReleaseReconciler enforce bounded releaseTurn() RPC timeout without leaking pending entries or wedging slots', async () => {
    const tmp = makeTmpDir('leaf-r9-rpc-timeout-');
    const mockSock = path.join(tmp, 'mock-hang.sock');

    // Part 1: Real UDS server accepting turn.release frames on an open socket without replying
    // for the first wave, then replying normally once unblocked.
    let mode: 'silent' | 'busy' | 'ready' = 'silent';
    const observedReleases: Array<{ id: string; actorId: string; turnId: string; leaseEpoch?: number }> = [];
    const mockServer = net.createServer((sock) => {
      let buf = '';
      sock.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        let nl = buf.indexOf('\n');
        while (nl !== -1) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (line) {
            const req = JSON.parse(line) as {
              id: string;
              op: string;
              actorId?: string;
              turnId?: string;
              leaseEpoch?: number;
            };
            if (req.op === 'turn.release') {
              observedReleases.push({
                id: req.id,
                actorId: req.actorId ?? '',
                turnId: req.turnId ?? '',
                leaseEpoch: req.leaseEpoch,
              });
              if (mode === 'busy') {
                sock.write(JSON.stringify({ id: req.id, ok: false, error: { code: 'DB_BUSY', message: 'retry' } }) + '\n');
              } else if (mode === 'ready') {
                sock.write(
                  `${JSON.stringify({
                    id: req.id,
                    ok: true,
                    data: { released: true, actorId: req.actorId, hasPendingInbox: false },
                  })}\n`,
                );
              }
            }
          }
          nl = buf.indexOf('\n');
        }
      });
    });
    await new Promise<void>((resolve, reject) => {
      mockServer.once('error', reject);
      mockServer.listen(mockSock, () => resolve());
    });

    const client = new BoundaryClient(mockSock);
    await client.connect();
    try {
      // Verify finite default releaseTurn RPC timeout (15_000ms) is exported and armed even when
      // callers omit `opts.timeoutMs` (e.g. direct `BoundaryClient.releaseTurn()` calls).
      assert.equal(Number.isFinite(DEFAULT_RELEASE_TURN_RPC_TIMEOUT_MS), true);
      assert.equal(DEFAULT_RELEASE_TURN_RPC_TIMEOUT_MS, 15_000);
      const defaultTimeoutClient = new BoundaryClient(mockSock);
      await defaultTimeoutClient.connect();
      try {
        const defaultReleasePromise = defaultTimeoutClient.releaseTurn(
          'w-direct-default-timeout',
          't-default-1',
          1,
        );
        // Let the request frame flush into `pending`
        assert.equal(defaultTimeoutClient.pendingCount, 1);
        const pendingMap = (
          defaultTimeoutClient as unknown as {
            pending: Map<string, { timer?: ReturnType<typeof setTimeout> }>;
          }
        ).pending;
        const armedEntry = [...pendingMap.values()][0];
        assert.ok(
          armedEntry?.timer !== undefined,
          'R10: direct BoundaryClient.releaseTurn() MUST arm a finite default timeout timer when timeoutMs is omitted',
        );
        const closeDefaultClient = defaultTimeoutClient.close();
        await Promise.all([
          assert.rejects(
            () => defaultReleasePromise,
            (err: unknown) => err instanceof ProtocolError && err.code === 'CLOSED',
          ),
          closeDefaultClient,
        ]);
        assert.equal(defaultTimeoutClient.pendingCount, 0);
      } finally {
        await defaultTimeoutClient.close();
      }
      observedReleases.length = 0;

      // Direct BoundaryClient.releaseTurn(..., { timeoutMs }) rejects with ProtocolError('RPC_TIMEOUT')
      // and leaves zero leaked entries in BoundaryClient.pending!
      await assert.rejects(
        () => client.releaseTurn('w-direct-timeout', 't-direct-1', 1, { timeoutMs: 50 }),
        (err: unknown) => err instanceof ProtocolError && err.code === 'RPC_TIMEOUT',
        '§3.1: BoundaryClient.releaseTurn must reject with RPC_TIMEOUT when server hangs',
      );
      assert.equal(client.pendingCount, 0, '§3.1: timed-out request MUST be deleted from BoundaryClient.pending');
      assert.equal(client.isConnected(), false, 'a silent release must retire its socket');
      observedReleases.length = 0;

      // A reset retires all leases on its socket. Test queue rotation for
      // retryable server errors while the new connection remains live.
      await client.connect();
      mode = 'busy';
      const recoveredActors: string[] = [];
      let drainedCount = 0;
      const reconciler = new TurnReleaseReconciler({
        client,
        maxConcurrency: 2,
        attemptTimeoutMs: 80,
        backoffMs: [15, 25],
        reconcileIntervalMs: 40,
        onRecovered: (info) => recoveredActors.push(info.actorId),
        onDrained: () => {
          drainedCount += 1;
        },
      });

      reconciler.enqueue({ actorId: 'w-hang-1', turnId: 't-1', leaseEpoch: 1 });
      reconciler.enqueue({ actorId: 'w-hang-2', turnId: 't-2', leaseEpoch: 2 });
      reconciler.enqueue({ actorId: 'w-hang-3', turnId: 't-3', leaseEpoch: 3 });

      // Wait until the first wave fails and obligation #3 is rotated in & dispatched!
      const waveDeadline = Date.now() + 3_000;
      while (
        Date.now() < waveDeadline &&
        !observedReleases.some((r) => r.actorId === 'w-hang-3')
      ) {
        assert.ok(reconciler.inFlight <= 2, 'maxConcurrency must never be exceeded');
        assert.ok(client.pendingCount <= 2, 'BoundaryClient.pending must remain bounded by maxConcurrency');
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.ok(
        observedReleases.some((r) => r.actorId === 'w-hang-1') &&
          observedReleases.some((r) => r.actorId === 'w-hang-2') &&
          observedReleases.some((r) => r.actorId === 'w-hang-3'),
        '§3.1: after a retryable error, concurrency slots MUST be freed and rotated to dispatch w-hang-3',
      );
      assert.equal(reconciler.size, 3, 'a retryable error must not drop pending release obligations');

      // Resume server replies -> all 3 obligations must settle cleanly with zero pending leaks!
      mode = 'ready';
      const settleDeadline = Date.now() + 3_000;
      while (Date.now() < settleDeadline && reconciler.size > 0) {
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.equal(reconciler.size, 0, 'all 3 obligations must settle once server replies resume');
      assert.equal(reconciler.inFlight, 0);
      assert.equal(client.pendingCount, 0, '§3.1: zero leaked BoundaryClient.pending entries after drain');
      assert.equal(drainedCount, 1);
      assert.deepEqual(recoveredActors.sort(), ['w-hang-1', 'w-hang-2', 'w-hang-3']);
      reconciler.clear();
    } finally {
      await client.close();
      await new Promise<void>((resolve) => mockServer.close(() => resolve()));
    }

    // Part 2: Verify against a REAL KernelServer lease through a transparent UDS proxy that drops
    // the first `turn.release` frame. The Kernel reclaims the lease on disconnect.
    const dbPath = path.join(tmp, 'real-kernel.db');
    const tracesDir = path.join(tmp, 'traces');
    const kernelSock = path.join(tmp, 'real-kernel.sock');
    const proxySock = path.join(tmp, 'proxy-kernel.sock');
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, {
      socketPath: kernelSock,
      tracesDir,
      groupCommitMs: 2,
      idleSweepIntervalMs: 0,
      walCheckpointIntervalMs: 0,
      casGcIntervalMs: 0,
    });
    await server.start();

    let droppedFirstRealRelease = false;
    let forwardedRealReleases = 0;
    const proxySockets = new Set<net.Socket>();
    const proxyServer = net.createServer((clientSock) => {
      const upstream = net.createConnection(kernelSock);
      proxySockets.add(clientSock);
      proxySockets.add(upstream);
      let buf = '';
      clientSock.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        let nl = buf.indexOf('\n');
        while (nl !== -1) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          if (line.trim()) {
            const parsed = JSON.parse(line) as { op?: string };
            if (parsed.op === 'turn.release' && !droppedFirstRealRelease) {
              droppedFirstRealRelease = true;
              // Silently swallow the first turn.release without closing the socket!
            } else {
              if (parsed.op === 'turn.release') forwardedRealReleases += 1;
              upstream.write(`${line}\n`);
            }
          }
          nl = buf.indexOf('\n');
        }
      });
      upstream.pipe(clientSock);
      clientSock.once('close', () => {
        proxySockets.delete(clientSock);
        upstream.destroy();
      });
      upstream.once('close', () => {
        proxySockets.delete(upstream);
        clientSock.destroy();
      });
    });
    await new Promise<void>((resolve, reject) => {
      proxyServer.once('error', reject);
      proxyServer.listen(proxySock, () => resolve());
    });

    const realClient = new BoundaryClient(proxySock);
    await realClient.connect();
    try {
      await realClient.upsertActor({
        id: 'w-real-timeout-lease',
        kind: 'worker',
        name: 'RealTimeoutLease',
        status: 'idle',
        budgetCents: 100,
      });
      const acq = await realClient.acquireTurn('w-real-timeout-lease', 'turn-real-to-1');
      assert.equal(acq.ok, true);
      if (!acq.ok) throw new Error('acquire failed');
      assert.ok(server.scheduler.getActiveTurn('w-real-timeout-lease'), 'lease must be active in real Kernel');

      const realReconciler = new TurnReleaseReconciler({
        client: realClient,
        maxConcurrency: 2,
        attemptTimeoutMs: 80,
        backoffMs: [15, 25],
        reconcileIntervalMs: 40,
      });
      realReconciler.enqueue({
        actorId: 'w-real-timeout-lease',
        turnId: 'turn-real-to-1',
        leaseEpoch: acq.leaseEpoch,
        outcome: 'failed',
        failureReason: 'timeout_reconcile_test',
      });

      const realDeadline = Date.now() + 3_000;
      while (Date.now() < realDeadline && (realReconciler.size > 0 || server.scheduler.getActiveTurn('w-real-timeout-lease'))) {
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.equal(droppedFirstRealRelease, true, 'first turn.release must have been dropped on open socket');
      assert.equal(forwardedRealReleases, 0, 'must not replay an old lease on another connection');
      assert.equal(realClient.isConnected(), false);
      assert.equal(realReconciler.size, 0);
      assert.equal(realClient.pendingCount, 0);
      assert.equal(
        server.scheduler.getActiveTurn('w-real-timeout-lease'),
        undefined,
        '§3.1: real Kernel lease MUST be released after RPC_TIMEOUT reset',
      );
      const attemptRow = db.raw
        .prepare(`SELECT status, failure_reason FROM turn_attempts WHERE actor_id = ? AND turn_id = ?`)
        .get('w-real-timeout-lease', 'turn-real-to-1') as { status: string; failure_reason: string | null } | undefined;
      assert.notEqual(attemptRow?.status, 'running');
      assert.equal(attemptRow?.failure_reason, 'runner_disconnected_mid_turn');
      realReconciler.clear();
    } finally {
      await realClient.close();
      for (const s of proxySockets) s.destroy();
      await new Promise<void>((resolve) => proxyServer.close(() => resolve()));
      await server.close();
      db.close();
    }
  });

  it('HostTurnExecutor reschedules unconfirmed-spend replay on transient readdirSync error and settles once error clears', async () => {
    const tmp = makeTmpDir('leaf-r9-p2-readdir-retry-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sockPath = path.join(tmp, 'kernel.sock');
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, {
      socketPath: sockPath,
      tracesDir,
      groupCommitMs: 2,
      idleSweepIntervalMs: 0,
      walCheckpointIntervalMs: 0,
      casGcIntervalMs: 0,
    });
    await server.start();
    const kc = new KernelClient(sockPath);
    await kc.connect();

    const host = await createHostTurnExecutor({
      dbPath,
      tracesDir,
      socketPath: sockPath,
      workerId: 'host-r9-readdir',
      spendReplayIntervalMs: 40,
      env: { ...process.env, LEAF_STATE_DIR: tmp },
    });

    try {
      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'w-r9-readdir', kind: 'worker', name: 'ReaddirRetry', status: 'idle', budgetCents: 100 },
      });
      const rec = recordUnconfirmedSpendLedger(dbPath, {
        source: 'api',
        actorId: 'w-r9-readdir',
        sessionId: 'sess-r9-rd',
        turnId: 'turn-r9-rd',
        totalCostCents: 17,
        spendItems: [{ accountingId: 'acct-r9-rd-1', kind: 'main', costCents: 17 }],
        error: 'sqlite_busy',
      });
      assert.equal(rec.persisted, true);

      // Inject a transient readdirSync EACCES during connect()'s initial replay;
      // HostTurnExecutor MUST schedule a retry timer because res.errors.length > 0!
      let failReaddir = true;
      let readdirErrors = 0;
      setUnconfirmedSpendLedgerFsHooksForTest({
        readdirSync: ((p: fs.PathLike, opts?: unknown) => {
          if (failReaddir) {
            readdirErrors += 1;
            throw Object.assign(new Error('EACCES: transient readdir failure'), { code: 'EACCES' });
          }
          return fs.readdirSync(p, opts as Parameters<typeof fs.readdirSync>[1]);
        }) as unknown as typeof fs.readdirSync,
      });

      await host.connect();
      assert.ok(readdirErrors >= 1, 'initial replay must have encountered transient readdirSync error');
      assert.equal(server.ledger.getActor('w-r9-readdir')?.spentCents, 0, 'spend not yet settled while readdir fails');

      // The kernel can show the debit before the retry receives the RPC reply and removes the file.
      failReaddir = false;
      const deadline = Date.now() + 3_000;
      while (Date.now() < deadline) {
        if (server.ledger.getActor('w-r9-readdir')?.spentCents === 17 && !hasPendingUnconfirmedSpendLedger(dbPath)) break;
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.equal(
        server.ledger.getActor('w-r9-readdir')?.spentCents,
        17,
        'R9-P2-2: scheduled retry after transient readdirSync error MUST automatically replay and settle spend',
      );
      assert.equal(hasPendingUnconfirmedSpendLedger(dbPath), false);
    } finally {
      setUnconfirmedSpendLedgerFsHooksForTest(null);
      await host.close();
      await kc.close();
      await server.close();
      db.close();
    }
  });

  it('zero rmdirSync directory replacement across concurrent writers + strict durable-root precondition + os.tmpdir() fallback', async () => {
    const tmp = makeTmpDir('leaf-r10-non-replace-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sockPath = path.join(tmp, 'kernel.sock');
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, {
      socketPath: sockPath,
      tracesDir,
      groupCommitMs: 2,
      idleSweepIntervalMs: 0,
      walCheckpointIntervalMs: 0,
      casGcIntervalMs: 0,
    });
    await server.start();
    const kc = new KernelClient(sockPath);
    await kc.connect();
    const bClient = new BoundaryClient(sockPath);
    await bClient.connect();

    let fallbackFilePath: string | null = null;
    let worker: Worker | null = null;
    try {
      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'w-r10-non-replace', kind: 'worker', name: 'NonReplace', status: 'idle', budgetCents: 200 },
      });

      // (1) True overlapping cross-writer interleaving WITHOUT any sentinel file:
      //     - Writer A (worker thread) creates empty L₁ via real mkdirSync, pauses on fsyncSync(P) before EIO.
      //     - Writer B (main thread) observes empty L₁ (records inoBefore), succeeds on fsyncSync(P),
      //       pauses right before openSync(tmp), and unblocks Writer A.
      //     - Writer A throws EIO on fsyncSync(P), finishes error handling, returns persisted: false
      //       WITHOUT removing or replacing empty L₁ (ino unchanged!).
      //     - Writer B resumes openSync(tmp) -> fsync -> rename -> fsync(L₁), returns persisted: true
      //       into the exact synced L₁ incarnation, and real Kernel replay bills exact cost!
      const stateDir = path.join(tmp, 'state-dir');
      fs.mkdirSync(stateDir, { recursive: true });
      const targetDb = path.join(stateDir, 'state.db');
      const ledgerDir = resolveUnconfirmedSpendLedgerPath(targetDb);
      const ledgerParent = path.resolve(path.dirname(ledgerDir));
      assert.equal(fs.existsSync(ledgerDir), false, 'precondition: L₁ must not exist yet');

      // SharedArrayBuffer state machine:
      //   0 = initial
      //   1 = Writer A created empty L₁ and paused at fsyncSync(P)
      //   2 = Writer B observed L₁, fsynced P, paused right before openSync(tmp) -> unblock Writer A
      //   3 = Writer A completed EIO error handling -> unblock Writer B
      const syncBuf = new SharedArrayBuffer(16);
      const syncArr = new Int32Array(syncBuf);
      const ledgerModuleHref = new URL('../src/unconfirmed-spend-ledger.ts', import.meta.url).href;

      const workerScript = `
        import fs from 'node:fs';
        import path from 'node:path';
        import { parentPort, workerData } from 'node:worker_threads';
        const { recordUnconfirmedSpendLedger } = await import(workerData.ledgerModuleHref);
        const syncArr = new Int32Array(workerData.syncBuf);
        const fdToPath = new Map();
        const writerAResult = recordUnconfirmedSpendLedger(
          workerData.targetDb,
          {
            source: 'api',
            actorId: 'w-r10-non-replace',
            sessionId: 'sess-r10-a',
            turnId: 'turn-r10-a',
            totalCostCents: 13,
            spendItems: [{ accountingId: 'acct-r10-a', kind: 'main', costCents: 13 }],
            error: 'sqlite_busy',
          },
          {
            fsHooks: {
              openSync: (p, flags, mode) => {
                const fd = fs.openSync(p, flags, mode);
                fdToPath.set(fd, path.resolve(String(p)));
                return fd;
              },
              fsyncSync: (fd) => {
                const p = fdToPath.get(fd);
                if (p === workerData.ledgerParent) {
                  Atomics.store(syncArr, 0, 1);
                  Atomics.notify(syncArr, 0, 1);
                  const waitRes = Atomics.wait(syncArr, 0, 1, 5000);
                  if (waitRes === 'timed-out') {
                    throw new Error('Writer A timed out waiting for Writer B');
                  }
                  throw Object.assign(new Error('EIO: injected Writer A parent fsync failure'), { code: 'EIO' });
                }
                return fs.fsyncSync(fd);
              },
              closeSync: (fd) => {
                fdToPath.delete(fd);
                return fs.closeSync(fd);
              },
            },
          },
        );
        const existsAfterA = fs.existsSync(workerData.ledgerDir);
        const inoAfterA = existsAfterA ? fs.statSync(workerData.ledgerDir).ino : -1;
        Atomics.store(syncArr, 0, 3);
        Atomics.notify(syncArr, 0, 1);
        parentPort.postMessage({ writerAResult, existsAfterA, inoAfterA });
      `;

      worker = new Worker(workerScript, {
        eval: true,
        workerData: {
          ledgerModuleHref,
          targetDb,
          ledgerDir: path.resolve(ledgerDir),
          ledgerParent,
          syncBuf,
        },
      });
      const activeWorker = worker;
      const workerDone = new Promise<{
        writerAResult: ReturnType<typeof recordUnconfirmedSpendLedger>;
        existsAfterA: boolean;
        inoAfterA: number;
      }>((resolve, reject) => {
        activeWorker.once('message', (msg) => resolve(msg));
        activeWorker.once('error', reject);
        activeWorker.once('exit', (code) => {
          if (code !== 0) reject(new Error(`Writer A worker exited with code ${code}`));
        });
      });

      // Wait for Writer A to create empty L₁ and pause on fsyncSync(P)
      if (Atomics.load(syncArr, 0) === 0) {
        const w = Atomics.wait(syncArr, 0, 0, 5000);
        assert.notEqual(w, 'timed-out', 'main thread timed out waiting for Writer A to create L₁');
      }
      assert.equal(fs.existsSync(ledgerDir), true, 'Writer A must have created L₁');
      assert.deepEqual(fs.readdirSync(ledgerDir), [], 'precondition: L₁ MUST be empty (zero sentinel files)');
      const inoBefore = fs.statSync(ledgerDir).ino;

      // Run Writer B on main thread: observes empty L₁, fsyncs P, pauses before openSync(tmp) to let Writer A finish!
      const writerBSyncedDirs: string[] = [];
      const writerBFdToPath = new Map<number, string>();
      let writerBInoAfterAFailed = -1;
      const writerBResult = recordUnconfirmedSpendLedger(
        targetDb,
        {
          source: 'api',
          actorId: 'w-r10-non-replace',
          sessionId: 'sess-r10-b',
          turnId: 'turn-r10-b',
          totalCostCents: 24,
          spendItems: [{ accountingId: 'acct-r10-b', kind: 'main', costCents: 24 }],
          error: 'sqlite_busy',
        },
        {
          fsHooks: {
            openSync: ((p: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => {
              const resolvedP = path.resolve(String(p));
              if (path.basename(resolvedP).startsWith('.tmp.')) {
                // Unblock Writer A right before Writer B opens its temp file, and wait until Writer A exits!
                Atomics.store(syncArr, 0, 2);
                Atomics.notify(syncArr, 0, 1);
                const waitA = Atomics.wait(syncArr, 0, 2, 5000);
                assert.notEqual(waitA, 'timed-out', 'Writer B timed out waiting for Writer A error handling');
                assert.equal(
                  fs.existsSync(ledgerDir),
                  true,
                  'P1-R9-1: Writer A error handling MUST NOT rmdirSync empty L₁ while Writer B is about to write',
                );
                writerBInoAfterAFailed = fs.statSync(ledgerDir).ino;
              }
              const fd = fs.openSync(p, flags, mode);
              writerBFdToPath.set(fd, resolvedP);
              return fd;
            }) as typeof fs.openSync,
            fsyncSync: (fd: number) => {
              const p = writerBFdToPath.get(fd);
              if (p) writerBSyncedDirs.push(p);
              return fs.fsyncSync(fd);
            },
            closeSync: (fd: number) => {
              writerBFdToPath.delete(fd);
              return fs.closeSync(fd);
            },
          },
        },
      );

      const { writerAResult, existsAfterA, inoAfterA } = await workerDone;
      await worker.terminate();

      assert.equal(writerAResult.persisted, false, 'Writer A MUST return persisted: false on parent EIO');
      assert.match(writerAResult.error ?? '', /EIO/);
      assert.equal(existsAfterA, true, 'P1-R9-1: empty L₁ MUST NOT be removed on Writer A parent EIO');
      assert.equal(inoAfterA, inoBefore, 'P1-R9-1: Writer A MUST NOT replace L₁');
      assert.equal(writerBInoAfterAFailed, inoBefore, 'P1-R9-1: Writer B must see identical L₁ inode before openSync(tmp)');
      assert.equal(writerBResult.persisted, true, 'Writer B MUST succeed cleanly into synced L₁');
      assert.equal(fs.statSync(ledgerDir).ino, inoBefore, 'P1-R9-1: L₁ inode must remain identical after Writer B commits');
      assert.ok(writerBSyncedDirs.includes(ledgerParent), 'Writer B must unconditionally fsync parent P');
      assert.ok(writerBSyncedDirs.includes(path.resolve(ledgerDir)), 'Writer B must fsync L₁ after rename');

      const replayRes = await replayUnconfirmedSpendLedger(bClient, targetDb);
      assert.equal(replayRes.settled, 1);
      assert.equal(replayRes.remaining, 0);
      assert.equal(
        server.ledger.getActor('w-r10-non-replace')?.spentCents,
        24,
        'real Kernel replay must bill exact Writer B cost from synced L₁',
      );

      // (2) Durable-root precondition: missing parent ancestry MUST fail closed (ENOENT)
      //     WITHOUT creating missing ancestor directories!
      const missingRoot = path.join(tmp, 'missing-parent');
      const missingTargetDb = path.join(missingRoot, 'nested', 'state.db');
      const missingRes = recordUnconfirmedSpendLedger(missingTargetDb, {
        source: 'api',
        actorId: 'w-r10-non-replace',
        sessionId: 'sess-missing',
        turnId: 'turn-missing',
        totalCostCents: 9,
        spendItems: [{ accountingId: 'acct-r10-missing', kind: 'main', costCents: 9 }],
        error: 'sqlite_busy',
      });
      assert.equal(missingRes.persisted, false, 'P1-R9-1: missing durableRoot MUST fail closed');
      assert.match(missingRes.error ?? '', /ENOENT/);
      assert.equal(
        fs.existsSync(missingRoot),
        false,
        'P1-R9-1: missing durableRoot MUST NOT create missing-parent/ via recursive mkdir',
      );

      // (3) os.tmpdir() fallback: creates & fsyncs os.tmpdir() -> leaf-unconfirmed-spend -> unconfirmed-spend-ledger
      //     step-by-step with recursive: false and zero skipped parent fsyncs!
      const fallbackMkdirCalls: Array<{ dir: string; recursive: boolean | undefined }> = [];
      const fallbackSyncedDirs: string[] = [];
      const fallbackFdToPath = new Map<number, string>();
      const fallbackRes = recordUnconfirmedSpendLedger(
        {},
        {
          source: 'api',
          actorId: 'w-r10-fallback',
          sessionId: 'sess-r10-fb',
          turnId: `turn-r10-fb-${process.pid}-${Date.now()}`,
          totalCostCents: 5,
          spendItems: [{ accountingId: `acct-r10-fb-${process.pid}-${Date.now()}`, kind: 'main', costCents: 5 }],
          error: 'fallback_test',
        },
        {
          fsHooks: {
            mkdirSync: ((p: fs.PathLike, options?: fs.MakeDirectoryOptions) => {
              fallbackMkdirCalls.push({
                dir: path.resolve(String(p)),
                recursive: typeof options === 'object' && options !== null ? options.recursive : undefined,
              });
              return fs.mkdirSync(p, options);
            }) as typeof fs.mkdirSync,
            openSync: ((p: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => {
              const fd = fs.openSync(p, flags, mode);
              fallbackFdToPath.set(fd, path.resolve(String(p)));
              return fd;
            }) as typeof fs.openSync,
            fsyncSync: (fd: number) => {
              const p = fallbackFdToPath.get(fd);
              if (p) fallbackSyncedDirs.push(p);
              return fs.fsyncSync(fd);
            },
            closeSync: (fd: number) => {
              fallbackFdToPath.delete(fd);
              return fs.closeSync(fd);
            },
          },
        },
      );
      fallbackFilePath = fallbackRes.filePath;
      assert.equal(fallbackRes.persisted, true, `os.tmpdir() fallback write must succeed: ${fallbackRes.error ?? ''}`);
      assert.equal(fs.existsSync(fallbackRes.filePath), true);
      const expectedTmpRoot = path.resolve(os.tmpdir());
      const expectedFallbackDirname =
        typeof process.getuid === 'function' ? `leaf-unconfirmed-spend-${process.getuid()}` : 'leaf-unconfirmed-spend';
      const expectedFallbackParent = path.join(expectedTmpRoot, expectedFallbackDirname);
      const expectedFallbackLedgerDir = path.join(expectedFallbackParent, 'unconfirmed-spend-ledger');
      assert.deepEqual(
        fallbackMkdirCalls,
        [
          { dir: expectedFallbackParent, recursive: false },
          { dir: expectedFallbackLedgerDir, recursive: false },
        ],
        'os.tmpdir() fallback MUST create each segment non-recursively',
      );
      const idxTmpRoot = fallbackSyncedDirs.indexOf(expectedTmpRoot);
      const idxFbParent = fallbackSyncedDirs.indexOf(expectedFallbackParent);
      const idxFbLedger = fallbackSyncedDirs.indexOf(expectedFallbackLedgerDir);
      assert.ok(idxTmpRoot !== -1, 'fallback must unconditionally fsync os.tmpdir()');
      assert.ok(idxFbParent !== -1 && idxFbParent > idxTmpRoot, 'fallback must fsync UID-scoped fallback dir after os.tmpdir()');
      assert.ok(idxFbLedger !== -1 && idxFbLedger > idxFbParent, 'fallback must fsync unconfirmed-spend-ledger after rename');
    } finally {
      if (worker) await worker.terminate().catch(() => {});
      if (fallbackFilePath) {
        fs.rmSync(fallbackFilePath, { force: true });
      }
      await bClient.close();
      await kc.close();
      await server.close();
      db.close();
    }
  });
});

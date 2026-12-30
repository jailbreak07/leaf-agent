import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  KernelClient,
  KernelServer,
  openKernelDb,
  recoverInterruptedActorsInTx,
  type BoundaryRequest,
  type BoundaryViewEntryInput,
} from '../../kernel/src/index.ts';
import { BoundaryClient, ProtocolError } from '../src/boundary-client.ts';
import { buildAgyContinuityHistory } from '../src/harness-turn-env.ts';
import * as hostTurnEnvMod from '../src/host-turn-env.ts';
import { runFixtureTurn } from './helpers/mock-turn.ts';
import { runTurnLoop } from '../src/runner-loop.ts';
import {
  ProviderHttpError,
  ReadOnlyLocalStore,
  classifyReleaseTurnOutcome,
  classifyTurnErrorCode,
  findPriorDelegateSession,
  isIntentionalPreemptionInterruptReason,
  isNonRetryableInterruptReason,
  isRetryableNon429Failure,
  type AgyCliProcessExecutor,
  type DelegateExecutor,
  type ModelProvider,
} from '../src/index.ts';
import * as shiftRotationMod from '../src/shift-rotation-policy.ts';
import { buildInterruptedTurnRecoveryBanner, priorRetryFromKernelAcquire, resolveTurnRetryPolicy } from '../src/turn-retry-policy.ts';
import {
  buildUsageWatermarkMessages,
  commitBoundaryWithConflictRecovery,
  computeTurnRetryAndDrainDisposition,
  flushSpendReconciliationFallback,
  settleApiTurnRetryFailure,
  verifyAllCompactsSincePreBoundaryAreSelf,
} from '../src/turn-settlement-core.ts';
import {
  readUnconfirmedSpendLedger,
  replayUnconfirmedSpendLedger,
  setUnconfirmedSpendLedgerFsHooksForTest,
} from '../src/unconfirmed-spend-ledger.ts';
import { waitFor } from './helpers/async.ts';
import { createTestStore } from './helpers/kernel.ts';
import { assertRecord } from './helpers/records.ts';
import { makeIsolatedEnv, makeTmpDir } from './helpers/tmp.ts';

describe('Turn retry & disconnect recovery regression tests', () => {
  it('exhausted actor with deleted or held parentId does not crash kernel.start(), abort disconnect recovery, or loop forever; falls back to active root / user', async () => {
    const dir = makeTmpDir('leaf-i3521-p0-1-');
    const dbPath = path.join(dir, 'state.db');
    const sockPath = path.join(dir, 'kernel.sock');
    const tracesDir = path.join(dir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });

    // Seed DB with:
    //  - active root
    //  - orphan-del: parent_id = 'deleted-parent' (does not exist in actors), already at attempt 2, status='running'
    //  - orphan-held: parent_id = 'held-parent' (status='held'), already at attempt 2, status='running'
    const db1 = openKernelDb(dbPath);
    const now = Date.now();
    db1.inTransaction(() => {
      const insActor = db1.raw.prepare(
        `INSERT INTO actors (id, kind, name, parent_id, project_id, status, budget_cents, spent_cents, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 10000, 0, ?)`,
      );
      insActor.run('root', 'root', 'Master', null, null, 'idle', now);
      insActor.run('held-parent', 'worker', 'HeldParent', 'root', 'root', 'held', now);
      insActor.run('orphan-del', 'worker', 'OrphanDel', 'deleted-parent', null, 'running', now);
      insActor.run('orphan-held', 'worker', 'OrphanHeld', 'held-parent', null, 'running', now);

      const insInbox = db1.raw.prepare(
        `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, created_at)
         VALUES (?, 'user', 'user', ?, 'now', ?, ?)`,
      );
      const seqDel = Number(insInbox.run('orphan-del', JSON.stringify({ text: 'poison del' }), now - 10, now - 10).lastInsertRowid);
      const seqHeld = Number(insInbox.run('orphan-held', JSON.stringify({ text: 'poison held' }), now - 10, now - 10).lastInsertRowid);

      const insTa = db1.raw.prepare(
        `INSERT INTO turn_attempts (attempt_id, actor_id, turn_id, lease_epoch, attempt_num, max_attempts, status, started_at, settled_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 3, ?, ?, ?, ?)`,
      );
      const insTai = db1.raw.prepare(
        `INSERT INTO turn_attempt_inbox (attempt_id, actor_id, inbox_seq, attempt_num, status, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      );
      insTa.run('att-del-1', 'orphan-del', 't-del-1', 1, 1, 'interrupted', now - 300, now - 250, now - 250);
      insTai.run('att-del-1', 'orphan-del', seqDel, 1, 'interrupted', now - 250);
      insTa.run('att-del-2', 'orphan-del', 't-del-2', 2, 2, 'interrupted', now - 200, now - 150, now - 150);
      insTai.run('att-del-2', 'orphan-del', seqDel, 2, 'interrupted', now - 150);
      insTa.run('att-del-3', 'orphan-del', 't-del-3', 3, 3, 'running', now - 10, null, now - 10);
      insTai.run('att-del-3', 'orphan-del', seqDel, 3, 'running', now - 10);

      insTa.run('att-held-1', 'orphan-held', 't-held-1', 4, 1, 'interrupted', now - 300, now - 250, now - 250);
      insTai.run('att-held-1', 'orphan-held', seqHeld, 1, 'interrupted', now - 250);
      insTa.run('att-held-2', 'orphan-held', 't-held-2', 5, 2, 'interrupted', now - 200, now - 150, now - 150);
      insTai.run('att-held-2', 'orphan-held', seqHeld, 2, 'interrupted', now - 150);
      insTa.run('att-held-3', 'orphan-held', 't-held-3', 6, 3, 'running', now - 5, null, now - 5);
      insTai.run('att-held-3', 'orphan-held', seqHeld, 3, 'running', now - 5);

      const insMsg = db1.raw.prepare(
        `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, trace_id, token_count, cost_cents, created_at, meta)
         VALUES (?, ?, NULL, 'system', 'turn_interrupted', 'prev', NULL, 0, 0, ?, ?)`,
      );
      insMsg.run('m-del-2', 'orphan-del', now - 200, JSON.stringify({
        failed: true,
        turnRetry: { attempt: 2, maxAttempts: 3, inboxSeqs: [seqDel], reason: 'prev', interrupted: true, exhausted: false, ts: now - 200 },
      }));
      // Also add 40 tool messages AFTER the turnRetry row to ensure durable ledger finds it cleanly
      for (let i = 0; i < 40; i += 1) {
        insMsg.run(`m-del-noise-${i}`, 'orphan-del', now - 100 + i, JSON.stringify({ tool: 'bash' }));
      }
      insMsg.run('m-held-2', 'orphan-held', now - 5, JSON.stringify({
        failed: true,
        turnRetry: { attempt: 2, maxAttempts: 3, inboxSeqs: [seqHeld], reason: 'prev', interrupted: true, exhausted: false, ts: now - 5 },
      }));
    });
    db1.close();

    // Startup preserves the last attempt. A subsequent crash must escalate both to the active root.
    const db2 = openKernelDb(dbPath);
    const server = new KernelServer(db2, { socketPath: sockPath, tracesDir, groupCommitMs: 2 });
    await server.start();
    const admin = new BoundaryClient(sockPath);
    await admin.connect();

    try {
      const doomedOrphans = new BoundaryClient(sockPath);
      await doomedOrphans.connect();
      try {
        for (const actorId of ['orphan-del', 'orphan-held']) {
          const claim = await doomedOrphans.acquireTurn(actorId, `crash-${actorId}`);
          assert.equal(claim.ok, true);
          assert.equal(claim.attemptNum, 3);
          assert.equal(claim.claimedInboxSeqs?.length, 1);
        }
      } finally {
        await doomedOrphans.close();
      }
      await waitFor(() => db2.raw.prepare("SELECT COUNT(*) AS n FROM inbox WHERE kind = 'alert'").get()?.n === 2);
      const pendingDel = db2.raw
        .prepare(`SELECT COUNT(*) AS cnt FROM inbox WHERE target_actor_id = 'orphan-del' AND drained_at IS NULL`)
        .get() as { cnt: number };
      const pendingHeld = db2.raw
        .prepare(`SELECT COUNT(*) AS cnt FROM inbox WHERE target_actor_id = 'orphan-held' AND drained_at IS NULL`)
        .get() as { cnt: number };
      assert.equal(pendingDel.cnt, 0, 'orphan-del inbox must be drained on attempt 3 (including past 40 non-retry msgs)');
      assert.equal(pendingHeld.cnt, 0, 'orphan-held inbox must be drained on attempt 3');

      const rootAlerts = db2.raw
        .prepare(`SELECT sender_id, dedup_key, payload FROM inbox WHERE target_actor_id = 'root' AND drained_at IS NULL ORDER BY seq ASC`)
        .all() as Array<{ sender_id: string; dedup_key: string | null; payload: string }>;
      assert.equal(rootAlerts.length, 2, 'both orphans must escalate to active root');
      assert.deepEqual(rootAlerts.map((a) => a.sender_id).sort(), ['orphan-del', 'orphan-held']);
      assert.ok(rootAlerts.every((a) => typeof a.dedup_key === 'string' && a.dedup_key.startsWith('turn_retry_exhausted:')));

      // Now hold 'root' as well -> disconnect recovery exhaustion must fall back cleanly to 'user' without aborting!
      await admin.request({ op: 'actor.hold', actorId: 'root', reason: 'maintenance' });
      await admin.upsertActor({
        id: 'orphan-user-fb',
        kind: 'worker',
        name: 'OrphanUserFb',
        parentId: 'deleted-parent',
        status: 'idle',
        budgetCents: 10_000,
      });
      await admin.postInbox({
        targetActorId: 'orphan-user-fb',
        senderId: 'user',
        kind: 'user',
        payload: { text: 'causes disconnect' },
      });

      for (let i = 1; i <= 3; i += 1) {
        const doomed = new BoundaryClient(sockPath);
        await doomed.connect();
        const acq = await doomed.acquireTurn('orphan-user-fb', `disc-u-${i}`);
        assert.equal(acq.ok, true);
        await doomed.close();
        await new Promise((r) => setTimeout(r, 40));
      }

      assert.equal(server.getMetrics().backgroundErrorCounts.sync_actor_status_disconnect ?? 0, 0);
      const userAlerts = db2.raw
        .prepare(`SELECT sender_id, payload FROM inbox WHERE target_actor_id = 'user' AND drained_at IS NULL`)
        .all() as Array<{ sender_id: string; payload: string }>;
      assert.equal(userAlerts.length, 1, 'must fall back to user when parent is deleted and root is held');
      assert.equal(userAlerts[0]!.sender_id, 'orphan-user-fb');

      // Escalation-of-escalation suppression when failed inbox consists solely of turn.retry_exhausted alerts
      await admin.upsertActor({
        id: 'alert-consumer',
        kind: 'worker',
        name: 'AlertConsumer',
        parentId: 'held-parent',
        status: 'idle',
        budgetCents: 10_000,
      });
      await admin.postInbox({
        targetActorId: 'alert-consumer',
        senderId: 'orphan-del',
        kind: 'alert',
        payload: { event: 'turn.retry_exhausted', text: 'already an escalation alert' },
      });
      const userCountBefore = (
        db2.raw.prepare(`SELECT COUNT(*) AS cnt FROM inbox WHERE target_actor_id = 'user'`).get() as { cnt: number }
      ).cnt;
      for (let i = 1; i <= 3; i += 1) {
        const doomed = new BoundaryClient(sockPath);
        await doomed.connect();
        await doomed.acquireTurn('alert-consumer', `alert-loop-${i}`);
        await doomed.close();
        await new Promise((r) => setTimeout(r, 40));
      }
      const pendingAlertConsumer = (
        db2.raw.prepare(`SELECT COUNT(*) AS cnt FROM inbox WHERE target_actor_id = 'alert-consumer' AND drained_at IS NULL`).get() as { cnt: number }
      ).cnt;
      const userCountAfter = (
        db2.raw.prepare(`SELECT COUNT(*) AS cnt FROM inbox WHERE target_actor_id = 'user'`).get() as { cnt: number }
      ).cnt;
      assert.equal(pendingAlertConsumer, 0, 'exhausted alert-only batch must still be drained');
      assert.equal(userCountAfter, userCountBefore, 'must suppress escalation-of-escalation for turn.retry_exhausted alert batches');
    } finally {
      await admin.close().catch(() => {});
      await server.close();
      db2.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('API-mode non-429 failure and thrown delegate RPC error both obey max-3 bounded retry, drain on attempt 3, and escalate cleanly (preserving 429)', async () => {
    const dir = makeTmpDir('leaf-i3521-p0-2-');
    const dbPath = path.join(dir, 'state.db');
    const sockPath = path.join(dir, 'kernel.sock');
    const tracesDir = path.join(dir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });

    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, tracesDir, groupCommitMs: 2 });
    await server.start();
    const admin = new BoundaryClient(sockPath);
    await admin.connect();

    try {
      await admin.upsertActor({ id: 'root', kind: 'root', name: 'Master', status: 'idle', budgetCents: 10_000 });
      await admin.upsertActor({
        id: 'api-worker',
        kind: 'worker',
        name: 'ApiWorker',
        parentId: 'root',
        status: 'idle',
        model: 'openai/gpt-5',
        workDir: dir,
        budgetCents: 10_000,
      });
      await admin.upsertActor({
        id: 'del-worker',
        kind: 'worker',
        name: 'DelWorker',
        parentId: 'root',
        status: 'idle',
        model: 'delegate:agy/gemini-2.5-pro',
        workDir: dir,
        budgetCents: 10_000,
      });

      // Part A: API-mode 429 rate-limit must NOT consume retry attempts or drain inbox
      const rateLimitMsg = await admin.postInbox({
        targetActorId: 'api-worker',
        senderId: 'root',
        kind: 'message',
        payload: { text: 'test 429 vs 500' },
      });
      const rateLimitProvider: ModelProvider = {
        kind: 'openai',
        generate: async () => {
          throw new ProviderHttpError({ provider: 'openai', status: 429, body: 'rate_limit_exceeded', retryAfterMs: 1234 });
        },
      };
      const isolatedEnv = makeIsolatedEnv(dir);
      const rlRes = await runFixtureTurn({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'api-worker',
        sessionId: 'api-rl-1',
        runtimeMode: 'api',
        provider: rateLimitProvider,
        retryBackoffMs: [10, 20, 40],
        env: isolatedEnv,
      });
      assert.equal(rlRes.status, 'failed');
      assert.equal(rlRes.retryAttempt, undefined, '429 rate limit must NOT record non-429 retry attempt');
      assert.equal(rlRes.retryAfterMs, 1234, '429 retryAfterMs must be preserved');
      assert.deepEqual(rlRes.drainedInboxSeqs, []);

      // Part B: API-mode non-429 failure -> bounded 3 attempts, banner on 2 & 3 (trailing transient user msg, frozen system immutable), drain + escalate on 3
      const seenApiReqs: Array<{ system: string; messages: Array<{ role: string; content: string }> }> = [];
      const failingApiProvider: ModelProvider = {
        kind: 'openai',
        generate: async (req) => {
          seenApiReqs.push({
            system: req.system ?? '',
            messages: req.messages.map((m) => ({ role: m.role, content: m.content })),
          });
          throw new ProviderHttpError({ provider: 'openai', status: 500, body: 'internal server error' });
        },
      };

      const a1 = await runFixtureTurn({
        dbPath, tracesDir, socketPath: sockPath, actorId: 'api-worker', sessionId: 'api-f1',
        runtimeMode: 'api', provider: failingApiProvider, retryBackoffMs: [15, 30, 60], env: isolatedEnv,
      });
      assert.equal(a1.status, 'failed');
      assert.equal(a1.retryAttempt, 1);
      assert.equal(a1.retryExhausted, false);
      assert.equal(a1.retryAfterMs, 15);
      assert.deepEqual(a1.drainedInboxSeqs, []);
      assert.ok(!seenApiReqs[0]!.system.includes('<interrupted-turn-recovery>'));
      assert.ok(!seenApiReqs[0]!.messages.some((m) => m.content.includes('<interrupted-turn-recovery>')));

      // Clear atomic retry quarantine so immediate retry attempt 2 can acquire without sleeping
      await admin.request({ op: 'actor.resume', actorId: 'api-worker' });
      const a2 = await runFixtureTurn({
        dbPath, tracesDir, socketPath: sockPath, actorId: 'api-worker', sessionId: 'api-f2',
        runtimeMode: 'api', provider: failingApiProvider, retryBackoffMs: [15, 30, 60], env: isolatedEnv,
      });
      assert.equal(a2.status, 'failed');
      assert.equal(a2.retryAttempt, 2);
      assert.equal(a2.retryExhausted, false);
      assert.equal(a2.retryAfterMs, 30);
      assert.deepEqual(a2.drainedInboxSeqs, []);
      assert.equal(seenApiReqs[1]!.system, seenApiReqs[0]!.system, 'frozen system prompt must stay byte-identical on retry');
      assert.ok(!seenApiReqs[1]!.system.includes('<interrupted-turn-recovery>'));
      assert.equal(seenApiReqs[1]!.messages.at(-1)?.role, 'user');
      assert.match(seenApiReqs[1]!.messages.at(-1)!.content, /<interrupted-turn-recovery>/);
      assert.match(seenApiReqs[1]!.messages.at(-1)!.content, /attempt 2\/3/);

      await admin.request({ op: 'actor.resume', actorId: 'api-worker' });
      const a3 = await runFixtureTurn({
        dbPath, tracesDir, socketPath: sockPath, actorId: 'api-worker', sessionId: 'api-f3',
        runtimeMode: 'api', provider: failingApiProvider, retryBackoffMs: [15, 30, 60], env: isolatedEnv,
      });
      assert.equal(a3.status, 'failed');
      assert.equal(a3.retryAttempt, 3);
      assert.equal(a3.retryExhausted, true);
      assert.deepEqual(a3.drainedInboxSeqs, [rateLimitMsg.inboxSeq]);
      assert.equal(seenApiReqs[2]!.system, seenApiReqs[0]!.system, 'frozen system prompt must stay byte-identical on attempt 3');
      assert.ok(!seenApiReqs[2]!.system.includes('<interrupted-turn-recovery>'));
      assert.equal(seenApiReqs[2]!.messages.at(-1)?.role, 'user');
      assert.match(seenApiReqs[2]!.messages.at(-1)!.content, /attempt 3\/3/);

      // Part C: Thrown delegate executor RPC/transport error -> bounded 3 attempts, drain + escalate on 3
      const delMsg = await admin.postInbox({
        targetActorId: 'del-worker',
        senderId: 'root',
        kind: 'message',
        payload: { text: 'run sandboxed delegate task' },
      });
      const throwingDelegateExec: DelegateExecutor = {
        runDelegate: async () => {
          throw new Error('execd RPC ECONNRESET: socket hang up');
        },
      };

      const d1 = await runTurnLoop({
        dbPath, tracesDir, socketPath: sockPath, actorId: 'del-worker', sessionId: 'del-f1',
        delegateExecutor: throwingDelegateExec, retryBackoffMs: [10, 20, 40], env: isolatedEnv,
      });
      assert.equal(d1.status, 'failed');
      assert.equal(d1.retryAttempt, 1);
      assert.equal(d1.retryExhausted, false);
      assert.equal(d1.retryAfterMs, 10);
      assert.deepEqual(d1.drainedInboxSeqs, []);

      await admin.request({ op: 'actor.resume', actorId: 'del-worker' });
      const d2 = await runTurnLoop({
        dbPath, tracesDir, socketPath: sockPath, actorId: 'del-worker', sessionId: 'del-f2',
        delegateExecutor: throwingDelegateExec, retryBackoffMs: [10, 20, 40], env: isolatedEnv,
      });
      assert.equal(d2.status, 'failed');
      assert.equal(d2.retryAttempt, 2);
      assert.equal(d2.retryExhausted, false);
      assert.equal(d2.retryAfterMs, 20);
      assert.deepEqual(d2.drainedInboxSeqs, []);

      await admin.request({ op: 'actor.resume', actorId: 'del-worker' });
      const d3 = await runTurnLoop({
        dbPath, tracesDir, socketPath: sockPath, actorId: 'del-worker', sessionId: 'del-f3',
        delegateExecutor: throwingDelegateExec, retryBackoffMs: [10, 20, 40], env: isolatedEnv,
      });
      assert.equal(d3.status, 'failed');
      assert.equal(d3.retryAttempt, 3);
      assert.equal(d3.retryExhausted, true);
      assert.deepEqual(d3.drainedInboxSeqs, [delMsg.inboxSeq]);

      const rootAlerts = db.raw
        .prepare(`SELECT sender_id, payload FROM inbox WHERE target_actor_id = 'root' AND drained_at IS NULL ORDER BY seq ASC`)
        .all() as Array<{ sender_id: string; payload: string }>;
      assert.equal(rootAlerts.length, 2, 'both api-worker and del-worker must escalate to root');
      assert.deepEqual(rootAlerts.map((r) => r.sender_id), ['api-worker', 'del-worker']);
    } finally {
      await admin.close().catch(() => {});
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('disconnect recovery skips live active turns, wakes resumed actors post-commit without waking exhausted actors, and covers deferred disconnect path', async () => {
    const dir = makeTmpDir('leaf-i3521-p1-1-');
    const dbPath = path.join(dir, 'state.db');
    const sockPath = path.join(dir, 'kernel.sock');
    const tracesDir = path.join(dir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });

    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, tracesDir, groupCommitMs: 5 });
    await server.start();
    const admin = new BoundaryClient(sockPath);
    await admin.connect();

    try {
      await admin.upsertActor({ id: 'root', kind: 'root', name: 'Master', status: 'idle', budgetCents: 10_000 });
      await admin.upsertActor({ id: 'race-actor', kind: 'worker', name: 'Race', parentId: 'root', status: 'idle', budgetCents: 10_000 });
      await admin.upsertActor({ id: 'defer-actor', kind: 'worker', name: 'Defer', parentId: 'root', status: 'idle', budgetCents: 10_000 });

      await admin.postInbox({ targetActorId: 'race-actor', senderId: 'root', kind: 'message', payload: { text: 'race task' } });

      // 1. Live active turn protection: recoverInterruptedActorsInTx must skip actor holding an active turn
      const liveClient = new BoundaryClient(sockPath);
      await liveClient.connect();
      const liveAcq = await liveClient.acquireTurn('race-actor', 'live-turn-1');
      assert.equal(liveAcq.ok, true);
      const internalCtx = (server as unknown as { ctx: Parameters<typeof recoverInterruptedActorsInTx>[0] }).ctx;
      db.inTransaction(() => {
        const res = recoverInterruptedActorsInTx(internalCtx, [{ id: 'race-actor' }], 'runner_disconnect', Date.now());
        assert.deepEqual(res.resumedActorIds, []);
        assert.deepEqual(res.exhaustedActorIds, []);
      });
      const statusStillRunning = (db.raw.prepare(`SELECT status FROM actors WHERE id = 'race-actor'`).get() as { status: string }).status;
      assert.equal(statusStillRunning, 'running', 'recovery must NOT clobber actor holding an active turn');
      const retryRowsWhileActive = (db.raw.prepare(`SELECT COUNT(*) AS cnt FROM messages_meta WHERE actor_id = 'race-actor'`).get() as { cnt: number }).cnt;
      assert.equal(retryRowsWhileActive, 0, 'recovery must NOT write turn_interrupted for active turn');
      await liveClient.releaseTurn('race-actor', 'live-turn-1', liveAcq.ok ? liveAcq.leaseEpoch : undefined);
      await liveClient.close();

      // 2. Wakeup ordering: resumed actors wake ONLY post-commit; exhausted actors get NO spurious wakeup
      const wakeups: Array<{ actorId: string; reason: string; interruptedCountAtWakeup: number }> = [];
      const unsubWake = server.scheduler.onWakeup((ev) => {
        if (ev.actorId === 'race-actor' && ev.reason === 'disconnect_recovery') {
          const cnt = (
            db.raw.prepare(`SELECT COUNT(*) AS cnt FROM messages_meta WHERE actor_id = 'race-actor' AND kind = 'turn_interrupted'`).get() as { cnt: number }
          ).cnt;
          wakeups.push({ actorId: ev.actorId, reason: ev.reason, interruptedCountAtWakeup: cnt });
        }
      });

      for (let i = 1; i <= 3; i += 1) {
        const doomed = new BoundaryClient(sockPath);
        await doomed.connect();
        assert.equal((await doomed.acquireTurn('race-actor', `disc-w-${i}`)).ok, true);
        await doomed.close();
        await new Promise((r) => setTimeout(r, 50));
      }
      unsubWake();

      assert.equal(wakeups.length, 2, 'only attempts 1 and 2 should wake race-actor; exhausted attempt 3 must NOT emit a spurious wakeup');
      assert.equal(wakeups[0]!.interruptedCountAtWakeup, 1, 'wakeup 1 must fire AFTER turn_interrupted row 1 commits');
      assert.equal(wakeups[1]!.interruptedCountAtWakeup, 2, 'wakeup 2 must fire AFTER turn_interrupted row 2 commits');

      // 3. Deferred disconnect path: in-flight boundary.commit leaves status='running' while connection closes -> must record turnRetry
      await admin.postInbox({ targetActorId: 'defer-actor', senderId: 'root', kind: 'message', payload: { text: 'deferred disconnect task' } });
      const deferClient = new BoundaryClient(sockPath);
      await deferClient.connect();
      const deferAcq = await deferClient.acquireTurn('defer-actor', 'defer-turn-1');
      assert.equal(deferAcq.ok, true);

      // Fire a mid-turn boundary.commit (actorStatus: 'running', inbox undrained) and immediately close socket so commit is in-flight
      const commitPromise = deferClient.commitBoundary({
        actorId: 'defer-actor',
        turnId: 'defer-turn-1',
        leaseEpoch: deferAcq.ok ? deferAcq.leaseEpoch : undefined,
        idempotencyKey: 'defer-batch-1',
        actorStatus: 'running',
        messages: [{ id: 'msg:defer:1', role: 'assistant', kind: 'assistant', summary: 'step 1', tokenCount: 1, costCents: 0 }],
      }).catch(() => null);
      await deferClient.close();
      await commitPromise;
      await new Promise((r) => setTimeout(r, 60));

      const deferActorStatus = (db.raw.prepare(`SELECT status FROM actors WHERE id = 'defer-actor'`).get() as { status: string }).status;
      assert.equal(deferActorStatus, 'idle', 'deferred disconnect must reset actor to idle');
      const deferInterrupted = db.raw
        .prepare(`SELECT kind, meta FROM messages_meta WHERE actor_id = 'defer-actor' AND kind = 'turn_interrupted'`)
        .all() as Array<{ kind: string; meta: string }>;
      assert.equal(deferInterrupted.length, 1, 'deferred disconnect path must record durable turn_interrupted/turnRetry row');
      const parsedMeta = JSON.parse(deferInterrupted[0]!.meta) as { turnRetry?: { attempt?: number } };
      assert.equal(parsedMeta.turnRetry?.attempt, 1);
    } finally {
      await admin.close().catch(() => {});
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('preserves prior delegate externalSessionId across failed retries, excludes failed/interrupted text from continuity, and skips retry/drain/escalation for mid-turn held actor and killed/stopped interrupts', async () => {
    const dir = makeTmpDir('leaf-i3521-p1-2-3-');
    const dbPath = path.join(dir, 'state.db');
    const sockPath = path.join(dir, 'kernel.sock');
    const tracesDir = path.join(dir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });

    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, tracesDir, groupCommitMs: 2 });
    await server.start();
    const admin = new BoundaryClient(sockPath);
    await admin.connect();

    try {
      await admin.upsertActor({ id: 'root', kind: 'root', name: 'Master', status: 'idle', budgetCents: 10_000 });
      await admin.upsertActor({
        id: 'del-sess',
        kind: 'worker',
        name: 'DelSess',
        parentId: 'root',
        status: 'idle',
        model: 'delegate:agy/gemini-2.5-pro',
        workDir: dir,
        budgetCents: 10_000,
      });

      // Turn 1 succeeds and establishes externalSessionId = 'ext-sess-999'
      await admin.postInbox({ targetActorId: 'del-sess', senderId: 'root', kind: 'message', payload: { text: 'step 1' } });
      const seenResumeIds: Array<string | null | undefined> = [];
      let delCall = 0;
      const delegateExec: DelegateExecutor = {
        runDelegate: async (req) => {
          delCall += 1;
          seenResumeIds.push(req.externalSessionId);
          if (delCall === 1) {
            return { exitCode: 0, text: 'Established session cleanly', stderr: '', externalSessionId: 'ext-sess-999', durationMs: 10 };
          }
          if (delCall === 2) {
            // Fails WITHOUT returning externalSessionId!
            return { exitCode: 1, text: 'POISON_FAILED_RETRY_TEXT', stderr: 'transient crash', durationMs: 10 };
          }
          return { exitCode: 0, text: 'Recovered with session intact', stderr: '', externalSessionId: 'ext-sess-999', durationMs: 10 };
        },
      };

      const t1 = await runTurnLoop({ dbPath, tracesDir, socketPath: sockPath, actorId: 'del-sess', sessionId: 'ds-1', delegateExecutor: delegateExec });
      assert.equal(t1.status, 'completed');
      assert.equal(t1.externalSessionId, 'ext-sess-999');

      // Turn 2 fails transiently -> must NOT clobber ext-sess-999!
      await admin.postInbox({ targetActorId: 'del-sess', senderId: 'root', kind: 'message', payload: { text: 'step 2' } });
      const t2 = await runTurnLoop({ dbPath, tracesDir, socketPath: sockPath, actorId: 'del-sess', sessionId: 'ds-2', delegateExecutor: delegateExec, retryBackoffMs: [5, 10, 20] });
      assert.equal(t2.status, 'failed');
      assert.equal(t2.retryAttempt, 1);

      // Verify findPriorDelegateSession still returns 'ext-sess-999' and continuity excludes POISON_FAILED_RETRY_TEXT
      const ro = new ReadOnlyLocalStore({ dbPath, tracesDir });
      try {
        assert.equal(findPriorDelegateSession(ro, 'del-sess')?.sessionId, 'ext-sess-999');
        const history = buildAgyContinuityHistory(ro, 'del-sess') ?? '';
        assert.match(history, /Established session cleanly/);
        assert.ok(!history.includes('POISON_FAILED_RETRY_TEXT'), 'failed retry text must NOT pollute continuity history');
      } finally {
        ro.close();
      }

      // Turn 3 retries -> MUST still pass externalSessionId: 'ext-sess-999'!
      const isolatedEnv = makeIsolatedEnv(dir);
      await admin.request({ op: 'actor.resume', actorId: 'del-sess' });
      const t3 = await runTurnLoop({ dbPath, tracesDir, socketPath: sockPath, actorId: 'del-sess', sessionId: 'ds-3', delegateExecutor: delegateExec, env: isolatedEnv });
      assert.equal(t3.status, 'completed');
      assert.equal(seenResumeIds[2], 'ext-sess-999', 'turn 3 after failed retry must still resume prior externalSessionId');

      // Mid-turn held actor must NOT retry, drain, or escalate
      await admin.upsertActor({
        id: 'held-mid',
        kind: 'worker',
        name: 'HeldMid',
        parentId: 'root',
        status: 'idle',
        workDir: dir,
        budgetCents: 10_000,
      });
      const heldMsg = await admin.postInbox({ targetActorId: 'held-mid', senderId: 'root', kind: 'message', payload: { text: 'hold me mid-turn' } });
      const holdMidExec: AgyCliProcessExecutor = async () => {
        await admin.request({ op: 'actor.hold', actorId: 'held-mid', reason: 'operator_hold' });
        return { exitCode: 1, signal: null, timedOut: false, aborted: false, stderr: 'failed after hold', durationMs: 5 };
      };
      const hRes = await runTurnLoop({
        dbPath, tracesDir, socketPath: sockPath, actorId: 'held-mid', sessionId: 'hm-1',
        runtimeMode: 'agy-cli', agyCliExecutor: holdMidExec, retryMaxAttempts: 1, env: isolatedEnv,
      });
      assert.equal(hRes.retryAttempt, undefined, 'held actor must NOT enter retry policy');
      assert.equal(hRes.retryExhausted, undefined, 'held actor must NOT exhaust/escalate');
      assert.deepEqual(hRes.drainedInboxSeqs, [], 'held actor must NOT drain inbox');
      const heldActorAfter = (db.raw.prepare(`SELECT status FROM actors WHERE id = 'held-mid'`).get() as { status: string }).status;
      assert.equal(heldActorAfter, 'held', 'actor must remain held');
      const heldInboxAfter = db.raw.prepare(`SELECT seq FROM inbox WHERE target_actor_id = 'held-mid' AND drained_at IS NULL`).all() as Array<{ seq: number }>;
      assert.deepEqual(heldInboxAfter.map((r) => Number(r.seq)), [heldMsg.inboxSeq]);

      // 'killed' must NOT retry, drain, or escalate; 'stopped' is an explicit
      // user/Owner stop reason that must NOT retry or escalate AND must drain the claimed trigger message.
      for (const stopReason of ['killed', 'stopped'] as const) {
        const actorId = `stop-${stopReason}`;
        await admin.upsertActor({ id: actorId, kind: 'worker', name: actorId, parentId: 'root', status: 'idle', workDir: dir, budgetCents: 10_000 });
        const msg = await admin.postInbox({ targetActorId: actorId, senderId: 'root', kind: 'message', payload: { text: `stop via ${stopReason}` } });
        const extAbort = new AbortController();
        const stopExec: AgyCliProcessExecutor = async () => {
          extAbort.abort(stopReason);
          return { exitCode: null, signal: 'SIGTERM', timedOut: false, aborted: true, stderr: '', durationMs: 5 };
        };
        const sRes = await runTurnLoop({
          dbPath, tracesDir, socketPath: sockPath, actorId, sessionId: `s-${stopReason}`,
          runtimeMode: 'agy-cli', agyCliExecutor: stopExec, externalSignal: extAbort.signal, retryMaxAttempts: 1, env: isolatedEnv,
        });
        assert.equal(sRes.status, 'interrupted');
        assert.equal(sRes.retryAttempt, undefined, `${stopReason} interrupt must NOT retry`);
        assert.equal(sRes.retryAfterMs, undefined, `${stopReason} interrupt must NOT schedule backoff retry`);
        assert.equal(sRes.retryExhausted, undefined, `${stopReason} interrupt must NOT escalate`);
        const pending = db.raw.prepare(`SELECT seq FROM inbox WHERE target_actor_id = ? AND drained_at IS NULL`).all(actorId) as Array<{ seq: number }>;
        if (stopReason === 'killed') {
          assert.deepEqual(sRes.drainedInboxSeqs, [], `${stopReason} interrupt must NOT drain inbox`);
          assert.deepEqual(pending.map((r) => Number(r.seq)), [msg.inboxSeq]);
        } else {
          assert.deepEqual(sRes.drainedInboxSeqs, [msg.inboxSeq], `${stopReason} user stop must drain claimed inbox`);
          assert.deepEqual(pending.map((r) => Number(r.seq)), []);
        }
      }

      const rootAlertsAfter = db.raw
        .prepare(`SELECT COUNT(*) AS cnt FROM inbox WHERE target_actor_id = 'root' AND kind = 'alert' AND drained_at IS NULL`)
        .get() as { cnt: number };
      assert.equal(rootAlertsAfter.cnt, 0, 'neither held actor nor killed/stopped interrupts may escalate to root');
    } finally {
      await admin.close().catch(() => {});
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('API non-transient 404/auth/400 skip retry, API recovery banner preserves prefix byte-identity, and BoundaryStale respects held actors', async () => {
    const dir = makeTmpDir('leaf-i3521-r2-');
    const dbPath = path.join(dir, 'state.db');
    const sockPath = path.join(dir, 'kernel.sock');
    const tracesDir = path.join(dir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });

    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, tracesDir, groupCommitMs: 2 });
    await server.start();
    const admin = new BoundaryClient(sockPath);
    await admin.connect();

    try {
      await admin.upsertActor({ id: 'root', kind: 'root', name: 'Master', status: 'idle', budgetCents: 10_000 });
      await admin.upsertActor({
        id: 'api-config-err',
        kind: 'worker',
        name: 'ApiConfigErr',
        parentId: 'root',
        status: 'idle',
        model: 'openai/nonexistent-model',
        workDir: dir,
        budgetCents: 10_000,
      });
      const cfgMsg = await admin.postInbox({
        targetActorId: 'api-config-err',
        senderId: 'root',
        kind: 'message',
        payload: { text: 'must stay queued on 404/auth/400' },
      });

      // 404, 401 auth, and 400 malformed request must NEVER enter bounded retry or drain inbox
      const nonTransientErrors = [
        new ProviderHttpError({ provider: 'openai', status: 404, body: 'model_not_found' }),
        new ProviderHttpError({ provider: 'openai', status: 401, body: 'invalid_api_key' }),
        new ProviderHttpError({ provider: 'openai', status: 400, body: 'invalid_request_error: bad schema' }),
        new ProviderHttpError({ provider: 'openai', status: 404, body: 'model_not_found' }),
      ];
      for (let i = 0; i < nonTransientErrors.length; i += 1) {
        const err = nonTransientErrors[i]!;
        const provider: ModelProvider = {
          kind: 'openai',
          generate: async () => {
            throw err;
          },
        };
        const res = await runFixtureTurn({
          dbPath,
          tracesDir,
          socketPath: sockPath,
          actorId: 'api-config-err',
          sessionId: `cfg-${i + 1}`,
          runtimeMode: 'api',
          provider,
          retryMaxAttempts: 2,
          retryBackoffMs: [5000, 15000],
        });
        assert.equal(res.status, 'failed');
        assert.equal(res.retryAttempt, undefined, `non-transient error #${i + 1} must NOT set retryAttempt`);
        assert.equal(res.retryAfterMs, undefined, `non-transient error #${i + 1} must NOT override backoff with retryAfterMs`);
        assert.equal(res.retryExhausted, undefined, `non-transient error #${i + 1} must NOT exhaust retries`);
        assert.deepEqual(res.drainedInboxSeqs, [], `non-transient error #${i + 1} must preserve inbox`);
        if (err.status === 404 || err.status === 401) {
          assert.equal(res.apiConfigHeld, true);
          const blocked = await runFixtureTurn({
            dbPath, tracesDir, socketPath: sockPath, actorId: 'api-config-err',
            sessionId: `blocked-${i}`, runtimeMode: 'api', provider,
          });
          assert.equal(blocked.reason, 'actor_held');
          await admin.request({ op: 'actor.resume', actorId: 'api-config-err' });
        }
      }
      const cfgPending = db.raw
        .prepare(`SELECT seq FROM inbox WHERE target_actor_id = 'api-config-err' AND drained_at IS NULL`)
        .all() as Array<{ seq: number }>;
      assert.deepEqual(cfgPending.map((r) => Number(r.seq)), [cfgMsg.inboxSeq]);

      // Transient API retry injects recovery banner as trailing step-1 message without mutating messages[0]
      await admin.upsertActor({
        id: 'api-prefix',
        kind: 'worker',
        name: 'ApiPrefix',
        parentId: 'root',
        status: 'idle',
        model: 'openai/gpt-5',
        workDir: dir,
        budgetCents: 10_000,
      });
      await admin.postInbox({
        targetActorId: 'api-prefix',
        senderId: 'user',
        kind: 'user_message',
        payload: { text: 'Turn 1 prompt' },
      });
      const failOnce: ModelProvider = {
        kind: 'openai',
        generate: async () => {
          throw new ProviderHttpError({ provider: 'openai', status: 503, body: 'service unavailable' });
        },
      };
      const isolatedEnv = makeIsolatedEnv(dir);
      const t1Fail = await runFixtureTurn({
        dbPath, tracesDir, socketPath: sockPath, actorId: 'api-prefix', sessionId: 'pfx-1a',
        runtimeMode: 'api', provider: failOnce, retryBackoffMs: [10, 20, 40], env: isolatedEnv,
      });
      assert.equal(t1Fail.retryAttempt, 1);

      const t1Reqs: Array<{ system: string; messages: Array<{ role: string; content: string }> }> = [];
      let t1Step = 0;
      const t1RecoverProvider: ModelProvider = {
        kind: 'openai',
        generate: async (req) => {
          t1Reqs.push({ system: req.system, messages: req.messages.map((m) => ({ role: m.role, content: m.content })) });
          t1Step += 1;
          if (t1Step === 1) {
            return {
              text: 'Running tool',
              toolCalls: [{ callId: 'c1', tool: 'bash', args: { command: 'echo ok' } }],
              usage: { inputTokens: 10, outputTokens: 5, costCents: 1 },
              stopReason: 'tool_calls',
            };
          }
          return { text: 'All done', toolCalls: [], usage: { inputTokens: 20, outputTokens: 5, costCents: 1 }, stopReason: 'stop' };
        },
      };
      // Clear atomic retry quarantine so immediate recovery turn can acquire without sleeping
      await admin.request({ op: 'actor.resume', actorId: 'api-prefix' });
      const t1Ok = await runFixtureTurn({
        dbPath, tracesDir, socketPath: sockPath, actorId: 'api-prefix', sessionId: 'pfx-1b',
        runtimeMode: 'api', provider: t1RecoverProvider, env: isolatedEnv,
      });
      assert.equal(t1Ok.status, 'completed');
      assert.equal(t1Reqs.length, 2);
      assert.equal(t1Reqs[0]!.system, t1Reqs[1]!.system, 'frozen system prompt must stay 100% byte-immutable across recovery steps');
      assert.ok(!t1Reqs[0]!.system.includes('<interrupted-turn-recovery>'), 'step 1 must NEVER mutate frozen.system with recovery banner');
      assert.ok(!t1Reqs[1]!.system.includes('<interrupted-turn-recovery>'), 'step 2 must keep clean frozen system prompt');
      assert.equal(t1Reqs[0]!.messages.length, 2, 'step 1 appends recovery banner as a trailing user message');
      assert.ok(!t1Reqs[0]!.messages[0]!.content.includes('<interrupted-turn-recovery>'), 'messages[0] must remain clean for prefix cache');
      assert.equal(t1Reqs[0]!.messages[1]!.role, 'user');
      assert.match(t1Reqs[0]!.messages[1]!.content, /<interrupted-turn-recovery>/, 'step 1 trailing user message must carry recovery banner');
      assert.deepEqual(t1Reqs[1]!.messages.slice(0, 2), t1Reqs[0]!.messages);
      assert.equal(t1Reqs[1]!.messages.filter(m => m.content.includes('<interrupted-turn-recovery>')).length, 1);

      // BoundaryStale retry branch must abort without draining/escalating if actor became held right before commit
      await admin.upsertActor({
        id: 'stale-held',
        kind: 'worker',
        name: 'StaleHeld',
        parentId: 'root',
        status: 'idle',
        workDir: dir,
        budgetCents: 10_000,
      });
      const staleMsg = await admin.postInbox({
        targetActorId: 'stale-held',
        senderId: 'root',
        kind: 'message',
        payload: { text: 'held right before exhausted commit' },
      });
      const runnerClient = new BoundaryClient(sockPath);
      await runnerClient.connect();
      let heldBeforeCommit = false;
      const origCommit = runnerClient.commitBoundary.bind(runnerClient);
      runnerClient.commitBoundary = (async (payload) => {
        if (!heldBeforeCommit && payload.actorId === 'stale-held') {
          heldBeforeCommit = true;
          await admin.request({ op: 'actor.hold', actorId: 'stale-held', reason: 'race_hold' });
        }
        return origCommit(payload);
      }) as typeof runnerClient.commitBoundary;
      try {
        const failExec: AgyCliProcessExecutor = async () => ({
          exitCode: 1, signal: null, timedOut: false, aborted: false, stderr: 'boom', durationMs: 5,
        });
        const staleRes = await runTurnLoop({
          dbPath, tracesDir, socketPath: sockPath, actorId: 'stale-held', sessionId: 'sh-1',
          runtimeMode: 'agy-cli', agyCliExecutor: failExec, retryMaxAttempts: 1, existingClient: runnerClient, env: isolatedEnv,
        });
        assert.equal(staleRes.status, 'interrupted');
        assert.equal(staleRes.reason, 'actor_held');
        assert.deepEqual(staleRes.drainedInboxSeqs, [], 'held actor on BoundaryStale must NOT drain inbox');
        const pendingStale = db.raw
          .prepare(`SELECT seq FROM inbox WHERE target_actor_id = 'stale-held' AND drained_at IS NULL`)
          .all() as Array<{ seq: number }>;
        assert.deepEqual(pendingStale.map((r) => Number(r.seq)), [staleMsg.inboxSeq]);
        const rootAlertsStale = db.raw
          .prepare(`SELECT COUNT(*) AS cnt FROM inbox WHERE target_actor_id = 'root' AND sender_id = 'stale-held' AND kind = 'alert'`)
          .get() as { cnt: number };
        assert.equal(rootAlertsStale.cnt, 0, 'held actor on BoundaryStale must NOT escalate to parent');
      } finally {
        await runnerClient.close().catch(() => {});
      }
    } finally {
      await admin.close().catch(() => {});
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Non-429 bounded retry, interrupted-turn banner, escalation & post-restart recovery', () => {
  it('retries non-429 failures up to 3 attempts with exponential backoff, injects interrupted-turn banner, and escalates to parent on exhaustion', async () => {
    const dir = makeTmpDir('leaf-i3521-retry-');
    const dbPath = path.join(dir, 'state.db');
    const sockPath = path.join(dir, 'kernel.sock');
    const tracesDir = path.join(dir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });

    fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ actorRuntimes: { 'proj-alpha': 'agy-cli' } }));
    const env: NodeJS.ProcessEnv = {
      LEAF_MODE: 'server',
    };
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, tracesDir, groupCommitMs: 2, env });
    await server.start();
    const admin = new BoundaryClient(sockPath);
    await admin.connect();

    try {
      await admin.upsertActor({
        id: 'root',
        kind: 'root',
        name: 'Master',
        status: 'idle',
        budgetCents: 10_000,
      });
      await admin.upsertActor({
        id: 'proj-alpha',
        kind: 'worker',
        name: 'Alpha',
        parentId: 'root',
        status: 'idle',
        workDir: dir,
        budgetCents: 10_000,
      });
      const posted = await admin.postInbox({
        targetActorId: 'proj-alpha',
        senderId: 'worker-1',
        kind: 'message',
        readUrgency: 'now',
        payload: { text: 'I3518 completion receipt: please verify and merge' },
      });

      const prompts: string[] = [];
      const failingExecutor: AgyCliProcessExecutor = async (req) => {
        prompts.push(req.stdin ?? '');
        return {
          exitCode: 1,
          signal: null,
          timedOut: false,
          aborted: false,
          stderr: 'stream input cancelled: context canceled',
          durationMs: 12,
        };
      };

      const isolatedEnv = makeIsolatedEnv(dir, { LEAF_MODE: 'server' });
      // Attempt 1: fails -> inbox MUST remain undrained, backoff = 5000ms, no recovery banner yet
      const r1 = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'proj-alpha',
        sessionId: 's-try-1',
        runtimeMode: 'agy-cli',
        agyCliExecutor: failingExecutor,
        env: isolatedEnv,
      });
      assert.equal(r1.status, 'failed');
      assert.equal(r1.retryAttempt, 1);
      assert.equal(r1.retryMaxAttempts, 3);
      assert.equal(r1.retryExhausted, false);
      assert.equal(r1.retryAfterMs, 5_000);
      assert.deepEqual(r1.drainedInboxSeqs, [], 'attempt 1 must NOT silently drain inbox');
      assert.ok(!prompts[0]!.includes('<interrupted-turn-recovery>'), 'attempt 1 should not inject recovery banner');

      const ro = new ReadOnlyLocalStore({ dbPath, tracesDir });
      try {
        assert.deepEqual(ro.inbox.peek('proj-alpha').map((i) => i.seq), [posted.inboxSeq]);
        assert.equal(ro.inbox.peek('root').length, 0, 'must not escalate before exhaustion');
      } finally {
        ro.close();
      }

      // Attempt 2: fails -> prompt MUST contain interrupted-turn banner (attempt 2/3), backoff = 15000ms, inbox still preserved
      // Clear atomic retry quarantine so immediate retry attempt 2 can acquire without sleeping 5000ms
      await admin.request({ op: 'actor.resume', actorId: 'proj-alpha' });
      const r2 = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'proj-alpha',
        sessionId: 's-try-2',
        runtimeMode: 'agy-cli',
        agyCliExecutor: failingExecutor,
        env: isolatedEnv,
      });
      assert.equal(r2.status, 'failed');
      assert.equal(r2.retryAttempt, 2);
      assert.equal(r2.retryMaxAttempts, 3);
      assert.equal(r2.retryExhausted, false);
      assert.equal(r2.retryAfterMs, 15_000);
      assert.deepEqual(r2.drainedInboxSeqs, [], 'attempt 2 must NOT silently drain inbox');
      assert.match(prompts[1]!, /<interrupted-turn-recovery>/);
      assert.match(prompts[1]!, /attempt 2\/3/);
      assert.match(prompts[1]!, /inspect current live state/i);
      assert.match(prompts[1]!, /git commits/i);

      // Attempt 3: fails -> exhausted! Inbox drained cleanly AND parent 'root' alerted via inbox.post
      await admin.request({ op: 'actor.resume', actorId: 'proj-alpha' });
      const r3 = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'proj-alpha',
        sessionId: 's-try-3',
        runtimeMode: 'agy-cli',
        agyCliExecutor: failingExecutor,
        env: isolatedEnv,
      });
      assert.equal(r3.status, 'failed');
      assert.equal(r3.retryAttempt, 3);
      assert.equal(r3.retryMaxAttempts, 3);
      assert.equal(r3.retryExhausted, true);
      assert.deepEqual(r3.drainedInboxSeqs, [posted.inboxSeq], 'exhausted attempt 3 must drain poison pill');
      assert.match(prompts[2]!, /<interrupted-turn-recovery>/);
      assert.match(prompts[2]!, /attempt 3\/3/);

      const roAfter = new ReadOnlyLocalStore({ dbPath, tracesDir });
      try {
        assert.equal(roAfter.inbox.peek('proj-alpha').length, 0, 'inbox must be drained after exhaustion');
        const parentInbox = roAfter.inbox.peek('root');
        assert.equal(parentInbox.length, 1, 'parent must receive retry exhaustion escalation alert');
        const alert = parentInbox[0]!;
        assert.equal(alert.kind, 'alert');
        assert.equal(alert.senderId, 'proj-alpha');
        assert.equal(alert.payload.event, 'turn.retry_exhausted');
        assert.equal(alert.payload.actorId, 'proj-alpha');
        assert.equal(alert.payload.attempts, 3);
        assert.equal(alert.payload.maxAttempts, 3);
        assert.deepEqual(alert.payload.inboxSeqs, [posted.inboxSeq]);
        assert.match(String(alert.payload.text), /proj-alpha/);
        assert.match(String(alert.payload.text), /3\/3/);
        assert.match(String(alert.payload.text), /I3518 completion receipt/);
      } finally {
        roAfter.close();
      }
    } finally {
      await admin.close().catch(() => {});
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('recovers cleanly on retry attempt 2 and falls back to user alert when root actor exhausts retries', async () => {
    const dir = makeTmpDir('leaf-i3521-recover-');
    const dbPath = path.join(dir, 'state.db');
    const sockPath = path.join(dir, 'kernel.sock');
    const tracesDir = path.join(dir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });

    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, tracesDir, groupCommitMs: 2 });
    await server.start();
    const admin = new BoundaryClient(sockPath);
    await admin.connect();

    try {
      await admin.upsertActor({
        id: 'root',
        kind: 'root',
        name: 'Master',
        status: 'idle',
        workDir: dir,
        budgetCents: 10_000,
      });
      await admin.upsertActor({
        id: 'proj-heal',
        kind: 'worker',
        name: 'Heal',
        parentId: 'root',
        status: 'idle',
        workDir: dir,
        budgetCents: 10_000,
      });

      const msg = await admin.postInbox({
        targetActorId: 'proj-heal',
        senderId: 'user',
        kind: 'user',
        payload: { text: 'ship fix' },
      });

      let calls = 0;
      const flakyExec: AgyCliProcessExecutor = async (req) => {
        calls += 1;
        if (calls === 1) {
          return { exitCode: null, signal: 'SIGTERM', timedOut: false, aborted: true, stderr: 'aborted', durationMs: 5 };
        }
        assert.match(req.stdin ?? '', /<interrupted-turn-recovery>/);
        assert.match(req.stdin ?? '', /attempt 2\/3/);
        req.onEvent({ type: 'result', text: 'inspected state and completed safely', ts: Date.now() });
        return { exitCode: 0, signal: null, timedOut: false, aborted: false, stderr: '', durationMs: 10 };
      };

      const isolatedEnv = makeIsolatedEnv(dir);
      const a1 = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'proj-heal',
        sessionId: 'heal-1',
        runtimeMode: 'agy-cli',
        agyCliExecutor: flakyExec,
        retryBackoffMs: [10, 20, 40],
        env: isolatedEnv,
      });
      assert.equal(a1.status, 'interrupted');
      assert.equal(a1.retryAfterMs, 10);
      assert.deepEqual(a1.drainedInboxSeqs, []);

      // Clear atomic retry quarantine so immediate retry attempt 2 can acquire without sleeping
      await admin.request({ op: 'actor.resume', actorId: 'proj-heal' });
      const a2 = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'proj-heal',
        sessionId: 'heal-2',
        runtimeMode: 'agy-cli',
        agyCliExecutor: flakyExec,
        retryBackoffMs: [10, 20, 40],
        env: isolatedEnv,
      });
      assert.equal(a2.status, 'completed');
      assert.deepEqual(a2.drainedInboxSeqs, [msg.inboxSeq]);

      // Root actor with no parent exhausts 2 attempts -> escalates to 'user'
      const rootMsg = await admin.postInbox({
        targetActorId: 'root',
        senderId: 'user',
        kind: 'user',
        payload: { text: 'root poison task' },
      });
      const alwaysFail: AgyCliProcessExecutor = async () => ({
        exitCode: 2,
        signal: null,
        timedOut: false,
        aborted: false,
        stderr: 'boom',
        durationMs: 5,
      });
      const rt1 = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'root',
        sessionId: 'root-fail-1',
        runtimeMode: 'agy-cli',
        agyCliExecutor: alwaysFail,
        retryMaxAttempts: 2,
        retryBackoffMs: [5, 10],
        env: isolatedEnv,
      });
      assert.equal(rt1.retryExhausted, false);
      await admin.request({ op: 'actor.resume', actorId: 'root' });
      const rt2 = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'root',
        sessionId: 'root-fail-2',
        runtimeMode: 'agy-cli',
        agyCliExecutor: alwaysFail,
        retryMaxAttempts: 2,
        retryBackoffMs: [5, 10],
        env: isolatedEnv,
      });
      assert.equal(rt2.retryExhausted, true);
      assert.deepEqual(rt2.drainedInboxSeqs, [rootMsg.inboxSeq]);

      const userInbox = db.raw
        .prepare(`SELECT kind, sender_id, payload FROM inbox WHERE target_actor_id = 'user' AND drained_at IS NULL`)
        .all() as Array<{ kind: string; sender_id: string; payload: string }>;
      assert.equal(userInbox.length, 1);
      assert.equal(userInbox[0]!.kind, 'alert');
      const payload = JSON.parse(userInbox[0]!.payload) as Record<string, unknown>;
      assert.equal(payload.event, 'turn.retry_exhausted');
      assert.equal(payload.actorId, 'root');
    } finally {
      await admin.close().catch(() => {});
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a legacy Runner sees the recovery banner after a committed step and restart with zero failures', async t => {
    const { dir, db, tracesDir, cleanup } = createTestStore('leaf-i4797-mixed-');
    t.after(cleanup);
    const socketPath = path.join(dir, 'kernel.sock');
    const options = { socketPath, tracesDir, groupCommitMs: 2 };
    const server = new KernelServer(db, options);
    const client = new BoundaryClient(socketPath);
    let seq: number;
    try {
      await server.start();
      await client.connect();
      await client.upsertActor({ id: 'root', kind: 'root', name: 'Root', status: 'idle' });
      seq = (await client.postInbox({
        targetActorId: 'root', senderId: 'user', kind: 'user', payload: { text: 'finish work' },
      })).inboxSeq;
      const first = await client.acquireTurn('root', 'before');
      assert.equal(first.ok, true);
      assert.equal(first.priorRetry, null);
      await client.commitBoundary({
        actorId: 'root', turnId: 'before', leaseEpoch: first.leaseEpoch,
        idempotencyKey: 'first-step', actorStatus: 'running',
        messages: [{ id: 'step-1', role: 'assistant', kind: 'assistant', summary: 'partial progress' }],
      });
    } finally {
      await server.close();
      await client.close();
    }

    const restarted = new KernelServer(db, options);
    const legacy = new BoundaryClient(socketPath);
    try {
      await restarted.start();
      await legacy.connect();
      assert.ok(db.raw.prepare("SELECT 1 FROM messages_meta WHERE id = 'step-1'").get());
      const lock = await legacy.acquireTurn('root', 'resume');
      assert.equal(lock.ok, true);
      assert.deepEqual(lock.claimedInboxSeqs, [seq]);
      assert.equal(lock.attemptNum, 1);
      assert.equal(lock.seqPriorAttempts?.[seq], 0);
      assert.equal(lock.priorRetry?.seqAttempts[seq], 0);
      assert.equal(lock.priorRetry?.perSeqPrior?.[seq]?.attempt, 0);

      // priorRetryFromKernelAcquire rejects non-positive attempts without a store fallback.
      const raw = lock.priorRetry;
      const prior = !raw || !Number.isFinite(raw.attempt) || raw.attempt <= 0 ? null : priorRetryFromKernelAcquire(raw);
      assert.ok(prior, 'legacy Runner discarded the recovery notice');
      const banner = buildInterruptedTurnRecoveryBanner({
        attempt: lock.attemptNum, maxAttempts: prior.maxAttempts, priorReason: prior.reason,
        inboxSeqs: prior.inboxSeqs, interrupted: prior.interrupted, perSeqPrior: prior.perSeqPrior,
      });
      assert.match(banner, /<interrupted-turn-recovery>/);
      assert.match(banner, /was interrupted .*attempt 1\/3.*kernel_restart_mid_turn/);
      await legacy.releaseTurn('root', 'resume', lock.leaseEpoch);
    } finally {
      await legacy.close();
      await restarted.close();
    }
  });

  it('recovers unfinished mid-turn inbox messages after three kernel restarts with an inspection banner', async () => {
    const dir = makeTmpDir('leaf-i3521-restart-');
    const dbPath = path.join(dir, 'state.db');
    const sockPath = path.join(dir, 'kernel.sock');
    const tracesDir = path.join(dir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });

    // Close the kernel with the lease still held, then reopen the same DB.
    let msgSeq = 0;
    for (let round = 1; round <= 3; round++) {
      const db = openKernelDb(dbPath);
      const server = new KernelServer(db, { socketPath: sockPath, tracesDir, groupCommitMs: 2 });
      await server.start();
      const client = new BoundaryClient(sockPath);
      await client.connect();
      try {
        if (round === 1) {
          await client.upsertActor({ id: 'root', kind: 'root', name: 'Master', status: 'idle', budgetCents: 10_000 });
          await client.upsertActor({
            id: 'proj-restart', kind: 'worker', name: 'RestartProj', parentId: 'root',
            status: 'idle', workDir: dir, budgetCents: 10_000,
          });
          msgSeq = (await client.postInbox({
            targetActorId: 'proj-restart', senderId: 'user', kind: 'user',
            payload: { text: 'Finish deploy verification' },
          })).inboxSeq;
        }
        const acq = await client.acquireTurn('proj-restart', `before-restart-${round}`);
        assert.equal(acq.ok, true);
        assert.deepEqual(acq.claimedInboxSeqs, [msgSeq]);
        assert.equal(acq.attemptNum, 1);
        assert.equal(acq.seqPriorAttempts?.[msgSeq], 0);
      } finally {
        await server.close();
        await client.close();
        db.close();
      }
    }

    const db2 = openKernelDb(dbPath);
    const server2 = new KernelServer(db2, { socketPath: sockPath, tracesDir, groupCommitMs: 2 });
    await server2.start();
    try {
      assert.deepEqual(db2.raw.prepare('SELECT status FROM turn_attempts').all().map(r => r.status),
        ['interrupted', 'interrupted', 'interrupted']);
      assert.deepEqual(db2.raw.prepare('SELECT outcome_class FROM release_turn_outcomes').all().map(r => r.outcome_class),
        ['user_abort', 'user_abort', 'user_abort']);
      assert.equal(db2.raw.prepare("SELECT seq FROM inbox WHERE kind = 'alert'").get(), undefined);
      const actorRow = db2.raw
        .prepare(`SELECT status FROM actors WHERE id = 'proj-restart'`)
        .get() as { status: string };
      assert.equal(actorRow.status, 'idle', 'startup recovery must reset stale running actor to idle');

      const pendingRow = db2.raw
        .prepare(`SELECT seq FROM inbox WHERE target_actor_id = 'proj-restart' AND drained_at IS NULL`)
        .all() as Array<{ seq: number }>;
      assert.deepEqual(pendingRow.map((r) => Number(r.seq)), [msgSeq], 'unfinished inbox message must not be lost');

      let resumedPrompt = '';
      const resumeExec: AgyCliProcessExecutor = async (req) => {
        resumedPrompt = req.stdin ?? '';
        req.onEvent({ type: 'result', text: 'Verified live state and finished', ts: Date.now() });
        return { exitCode: 0, signal: null, timedOut: false, aborted: false, stderr: '', durationMs: 10 };
      };

      const resumed = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'proj-restart',
        sessionId: 'post-restart-1',
        runtimeMode: 'agy-cli',
        agyCliExecutor: resumeExec,
        env: makeIsolatedEnv(dir),
      });
      assert.equal(resumed.status, 'completed');
      assert.deepEqual(resumed.drainedInboxSeqs, [msgSeq]);
      assert.match(resumedPrompt, /<interrupted-turn-recovery>/);
      assert.match(resumedPrompt, /attempt 1\/3/);
      assert.match(resumedPrompt, /kernel_restart_mid_turn/);
      assert.match(resumedPrompt, /Finish deploy verification/);
    } finally {
      await server2.close();
      db2.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('runner shutdown at the retry limit keeps the root request and its recovery notice', async () => {
    const dir = makeTmpDir('leaf-i4797-');
    const dbPath = path.join(dir, 'state.db');
    const socketPath = path.join(dir, 'kernel.sock');
    const tracesDir = path.join(dir, 'traces');
    fs.mkdirSync(tracesDir);
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath, tracesDir, groupCommitMs: 2 });
    await server.start();
    const admin = new BoundaryClient(socketPath);
    await admin.connect();
    try {
      await admin.upsertActor({ id: 'root', kind: 'root', name: 'Root', status: 'idle', workDir: dir, budgetCents: 10_000 });
      const { inboxSeq } = await admin.postInbox({
        targetActorId: 'root', senderId: 'user', kind: 'user', payload: { text: 'continue' },
      });
      for (const reason of ['runner_sigterm', 'node_sigterm', 'drain_timeout', 'node_sigint', 'runner_sigint']) {
        const controller = new AbortController();
        const summary = await runTurnLoop({
          dbPath, socketPath, tracesDir, actorId: 'root', sessionId: `shutdown-${reason}`,
          runtimeMode: 'agy-cli', externalSignal: controller.signal, retryMaxAttempts: 1,
          env: makeIsolatedEnv(dir),
          agyCliExecutor: async () => {
            controller.abort(reason);
            return { exitCode: null, signal: 'SIGTERM', timedOut: false, aborted: true, stderr: '', durationMs: 5 };
          },
        });
        assert.equal(summary.reason, reason);
        assert.equal(summary.retryExhausted, false);
        assert.equal(summary.retryAfterMs, undefined);
        assert.equal(summary.quarantinedBackoffMs, undefined);
        assert.deepEqual(summary.drainedInboxSeqs, []);
        assert.equal(db.raw.prepare("SELECT seq FROM inbox WHERE kind = 'alert'").get(), undefined);
      }
      const retry = await admin.acquireTurn('root', 'resume');
      assert.equal(retry.ok, true);
      assert.deepEqual(retry.claimedInboxSeqs, [inboxSeq]);
      assert.equal(retry.attemptNum, 1);
      assert.equal(retry.priorRetry?.reason, 'runner_sigint');
      assert.equal(retry.seqPriorAttempts?.[inboxSeq], 0);
      await admin.releaseTurn('root', 'resume', retry.leaseEpoch);
    } finally {
      await admin.close();
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('bounds repeated mid-turn runner disconnects at max 3 attempts and escalates to parent on exhaustion', async () => {
    const dir = makeTmpDir('leaf-i3521-disc-');
    const dbPath = path.join(dir, 'state.db');
    const sockPath = path.join(dir, 'kernel.sock');
    const tracesDir = path.join(dir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });

    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, tracesDir, groupCommitMs: 2 });
    await server.start();
    const admin = new BoundaryClient(sockPath);
    await admin.connect();

    try {
      await admin.upsertActor({ id: 'root', kind: 'root', name: 'Master', status: 'idle', budgetCents: 10_000 });
      await admin.upsertActor({
        id: 'proj-crash',
        kind: 'worker',
        name: 'CrashLoop',
        parentId: 'root',
        status: 'idle',
        budgetCents: 10_000,
      });
      const { inboxSeq } = await admin.postInbox({
        targetActorId: 'proj-crash',
        senderId: 'user',
        kind: 'user',
        payload: { text: 'causes OOM crash' },
      });

      // Simulate 3 consecutive mid-turn runner disconnects without commit
      for (let i = 1; i <= 3; i += 1) {
        const doomed = new BoundaryClient(sockPath);
        await doomed.connect();
        const acq = await doomed.acquireTurn('proj-crash', `crash-turn-${i}`);
        assert.equal(acq.ok, true);
        await doomed.close();
        // Wait briefly for GroupCommitQueue (2ms window) to flush disconnect recovery
        await new Promise((r) => setTimeout(r, 40));

        const pendingCount = (
          db.raw
            .prepare(`SELECT COUNT(*) AS cnt FROM inbox WHERE target_actor_id = 'proj-crash' AND drained_at IS NULL`)
            .get() as { cnt: number }
        ).cnt;
        if (i < 3) {
          assert.equal(pendingCount, 1, `disconnect ${i}/3 must preserve inbox for retry`);
        } else {
          assert.equal(pendingCount, 0, 'disconnect 3/3 must drain exhausted poison pill');
        }
      }

      const alerts = db.raw
        .prepare(`SELECT kind, payload FROM inbox WHERE target_actor_id = 'root' AND drained_at IS NULL`)
        .all() as Array<{ kind: string; payload: string }>;
      assert.equal(alerts.length, 1);
      assert.equal(alerts[0]!.kind, 'alert');
      const payload = JSON.parse(alerts[0]!.payload) as Record<string, unknown>;
      assert.equal(payload.event, 'turn.retry_exhausted');
      assert.equal(payload.actorId, 'proj-crash');
      assert.equal(payload.attempts, 3);
      assert.deepEqual(payload.inboxSeqs, [inboxSeq]);
    } finally {
      await admin.close().catch(() => {});
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('inbox_interrupt zero-backoff preemption parity & runner module export parity', () => {
  it('classifies inbox_interrupt identically to user_input_interrupt across retry policy, release outcome, and turn telemetry', () => {
    assert.equal(isIntentionalPreemptionInterruptReason('inbox_interrupt'), true);
    assert.equal(isIntentionalPreemptionInterruptReason('user_input_interrupt'), true);
    assert.equal(isIntentionalPreemptionInterruptReason(' inbox_interrupt '), true);
    assert.equal(isIntentionalPreemptionInterruptReason('actor_killed'), false);
    assert.equal(isNonRetryableInterruptReason('inbox_interrupt'), true);
    assert.equal(isNonRetryableInterruptReason('user_input_interrupt'), true);
    assert.equal(isNonRetryableInterruptReason(' inbox_interrupt '), true);

    assert.equal(
      isRetryableNon429Failure({
        accountFatal: null,
        isQuotaOrRateLimit: false,
        effectiveInterrupted: true,
        interruptReason: 'inbox_interrupt',
        effectiveTimedOut: false,
        exitCode: null,
        actorStatus: 'running',
      }),
      false,
    );

    assert.deepEqual(
      classifyReleaseTurnOutcome({ status: 'interrupted', aborted: true, reason: 'inbox_interrupt' }),
      { outcomeClass: 'user_abort', failureKind: 'cancelled' },
    );
    assert.deepEqual(
      classifyReleaseTurnOutcome({ status: 'failed', exitCode: 1, reason: 'inbox_interrupt' }),
      { outcomeClass: 'user_abort', failureKind: 'cancelled' },
    );

    assert.equal(
      classifyTurnErrorCode({
        mode: 'harness',
        rawCli: 'agy',
        aborted: true,
        timedOut: false,
        interruptReason: 'inbox_interrupt',
      }),
      'user_abort',
    );
    assert.equal(
      classifyTurnErrorCode({
        mode: 'harness',
        rawCli: 'agy',
        aborted: true,
        timedOut: false,
        interruptReason: 'inbox_interrupt',
        text: 'A turn is already active',
      }),
      'user_abort',
    );
  });

  it('reclaims an interrupted Feishu image together with the next owner text before draining either', async () => {
    const dir = makeTmpDir('leaf-feishu-');
    const dbPath = path.join(dir, 'state.db');
    const socketPath = path.join(dir, 'kernel.sock');
    const tracesDir = path.join(dir, 'traces');
    const localPath = path.join(dir, 'attachments', 'shot.webp');
    fs.mkdirSync(path.dirname(localPath));
    fs.mkdirSync(tracesDir);
    fs.writeFileSync(localPath, 'image');
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath, tracesDir });
    await server.start();
    const admin = new BoundaryClient(socketPath);
    await admin.connect();
    try {
      await admin.upsertActor({ id: 'root', kind: 'root', name: 'Master', status: 'idle', workDir: dir, budgetCents: 10000 });
      const input = { targetActorId: 'root', senderId: 'im:feishu:ou_1', kind: 'user_message' };
      const image = await admin.postInbox({ ...input, payload: {
        text: '![shot.webp](/api/attachments/shot.webp)', attachments: [{ kind: 'image', mimeType: 'image/webp', localPath }],
      } });
      const config = { dbPath, socketPath, tracesDir, actorId: 'root', runtimeMode: 'agy-cli' as const };
      let nextSeq = 0;
      let firstPrompt = '';
      const first = await runTurnLoop({ ...config, sessionId: 'image', agyCliExecutor: async (req) => {
        firstPrompt = req.stdin ?? '';
        const interrupted = new Promise<void>((resolve) => req.signal!.addEventListener('abort', () => resolve(), { once: true }));
        nextSeq = (await admin.postInbox({ ...input, payload: { text: 'inspect this screenshot' } })).inboxSeq;
        await interrupted;
        return { exitCode: null, signal: 'SIGTERM', timedOut: false, aborted: true, stderr: 'context canceled', durationMs: 1 };
      } });
      const realLocalPath = fs.realpathSync(localPath);
      assert.equal(first.reason, 'user_input_interrupt');
      assert.deepEqual(first.drainedInboxSeqs, []);
      assert.ok(firstPrompt.includes(realLocalPath));
      let prompt = '';
      const second = await runTurnLoop({ ...config, sessionId: 'both', agyCliExecutor: async (req) => {
        prompt = req.stdin ?? '';
        req.onEvent({ type: 'result', text: 'done', ts: Date.now() });
        return { exitCode: 0, signal: null, timedOut: false, aborted: false, stderr: '', durationMs: 1 };
      } });
      assert.deepEqual(second.drainedInboxSeqs, [image.inboxSeq, nextSeq]);
      assert.deepEqual(prompt.match(/inbox:root:\d+/g), ['inbox:root:' + image.inboxSeq, 'inbox:root:' + nextSeq]);
      assert.equal(prompt.split(realLocalPath).length, 2);
      assert.ok(prompt.indexOf(realLocalPath) < prompt.indexOf('inspect this screenshot'));
    } finally {
      await admin.close();
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('preempts an in-flight turn via inbox_interrupt with failed!==true, no turnRetry, 0ms backoff, benign outcome, and immediate preempting turn without recovery banner', async () => {
    const dir = makeTmpDir('leaf-i3608-inbox-int-');
    const dbPath = path.join(dir, 'state.db');
    const sockPath = path.join(dir, 'kernel.sock');
    const tracesDir = path.join(dir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ actorRuntimes: { 'proj-preempt': 'agy-cli' } }));

    const env: NodeJS.ProcessEnv = { LEAF_MODE: 'server' };
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, tracesDir, groupCommitMs: 2, env });
    await server.start();
    const admin = new BoundaryClient(sockPath);
    await admin.connect();

    try {
      await admin.upsertActor({
        id: 'root',
        kind: 'root',
        name: 'Master',
        status: 'idle',
        workDir: dir,
        budgetCents: 10_000,
      });
      await admin.upsertActor({
        id: 'proj-preempt',
        kind: 'worker',
        name: 'Preempt',
        parentId: 'root',
        status: 'idle',
        workDir: dir,
        budgetCents: 10_000,
      });

      const firstMsg = await admin.postInbox({
        targetActorId: 'proj-preempt',
        senderId: 'root',
        kind: 'message',
        readUrgency: 'now',
        payload: { text: 'Initial long-running work item' },
      });

      let turn1StartedResolve!: () => void;
      const turn1Started = new Promise<void>((r) => {
        turn1StartedResolve = r;
      });
      let sawAbort = false;

      const executorTurn1: AgyCliProcessExecutor = async (req) => {
        req.onEvent({ type: 'session', sessionId: 'agy-sess-preempt-1', ts: Date.now() });
        req.onEvent({ type: 'text_delta', text: 'Working on initial task...', ts: Date.now() });
        turn1StartedResolve();
        await new Promise<void>((resolve) => {
          if (req.signal?.aborted) {
            sawAbort = true;
            resolve();
            return;
          }
          req.signal?.addEventListener(
            'abort',
            () => {
              sawAbort = true;
              resolve();
            },
            { once: true },
          );
        });
        return {
          exitCode: null,
          signal: 'SIGTERM',
          timedOut: false,
          aborted: true,
          stderr: '',
          durationMs: 25,
        };
      };

      const turn1Promise = runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'proj-preempt',
        sessionId: 's-preempt-1',
        runtimeMode: 'agy-cli',
          env: makeIsolatedEnv(dir),
        agyCliExecutor: executorTurn1,
      });

      await turn1Started;

      // Peer/root posts with readUrgency='interrupt' -> Kernel emits { event: 'interrupt', reason: 'inbox_interrupt', mode: 'immediate' }
      const preemptMsg = await admin.postInbox({
        targetActorId: 'proj-preempt',
        senderId: 'root',
        kind: 'message',
        readUrgency: 'interrupt',
        payload: { text: 'URGENT: switch to hotfix immediately' },
      });

      const summary1 = await turn1Promise;
      assert.equal(sawAbort, true, 'in-flight harness process must be aborted immediately on inbox_interrupt');
      assert.equal(summary1.status, 'interrupted');
      assert.equal(summary1.reason, 'inbox_interrupt');
      assert.equal(summary1.retryAfterMs, undefined, 'inbox_interrupt must have 0 retry backoff');
      assert.equal(summary1.retryAttempt, undefined, 'inbox_interrupt must not burn retry attempts');
      assert.equal(summary1.retryMaxAttempts, undefined);
      assert.equal(summary1.retryExhausted, undefined);
      assert.deepEqual(
        summary1.drainedInboxSeqs,
        [firstMsg.inboxSeq],
        'I4326 State A: post-ingest inbox_interrupt (persistedSessionId + substantive text_delta) must drain firstMsg to prevent O(N^2) re-injection',
      );
      assert.equal(summary1.externalSessionId, 'agy-sess-preempt-1');

      // Inspect persisted assistant message metadata: no failed=true, no turnRetry, errorCode='user_abort',
      // preemptedUnaddressedSeqs recorded, and user row + view_entry persisted atomically for cold-rebuild safety.
      const msgRow = db.raw
        .prepare(
          `SELECT meta FROM messages_meta
           WHERE actor_id = 'proj-preempt' AND role = 'assistant'
           ORDER BY created_at DESC, rowid DESC LIMIT 1`,
        )
        .get() as { meta: string } | undefined;
      assert.ok(msgRow, 'interrupted assistant message must be persisted');
      const meta = JSON.parse(msgRow.meta) as Record<string, unknown>;
      assert.notEqual(meta.failed, true, 'inbox_interrupt must never mark assistant meta.failed=true');
      assert.equal(meta.aborted, true);
      assert.equal(meta.turnRetry, undefined, 'inbox_interrupt must never persist meta.turnRetry');
      assert.equal(meta.errorCode, 'user_abort');
      assert.deepEqual(meta.preemptedUnaddressedSeqs, [firstMsg.inboxSeq]);

      const persistedUserRow = db.raw
        .prepare(`SELECT id, meta FROM messages_meta WHERE id = ?`)
        .get(`inbox:proj-preempt:${firstMsg.inboxSeq}`) as { id: string; meta: string } | undefined;
      assert.ok(
        persistedUserRow,
        'I4326 C5: confirmed-ingested inbox_interrupt must persist inbox user row into messages_meta',
      );
      assert.equal((JSON.parse(persistedUserRow.meta) as Record<string, unknown>).preemptedBeforeReply, true);
      const persistedViewEntries = db.raw
        .prepare(`SELECT entry_id FROM view_entries WHERE actor_id = 'proj-preempt' AND active = 1`)
        .all() as Array<{ entry_id: string }>;
      assert.deepEqual(
        persistedViewEntries.map((r) => r.entry_id),
        [`inbox:proj-preempt:${firstMsg.inboxSeq}`],
        'I4326 C5: confirmed-ingested inbox_interrupt must persist user view_entry (without aborted assistant row)',
      );

      // Inspect release_turn_outcomes: classified as benign user_abort (never local_fault)
      const outcomeRow = db.raw
        .prepare(
          `SELECT outcome_class, failure_kind FROM release_turn_outcomes
           WHERE actor_id = 'proj-preempt' ORDER BY settled_at DESC LIMIT 1`,
        )
        .get() as { outcome_class: string; failure_kind: string | null } | undefined;
      assert.ok(outcomeRow, 'release_turn_outcomes row must be recorded');
      assert.equal(outcomeRow.outcome_class, 'user_abort');
      assert.equal(outcomeRow.failure_kind, 'cancelled');

      // Only the new preemptMsg remains queued; firstMsg was already ingested by agy-sess-preempt-1 and drained
      const ro = new ReadOnlyLocalStore({ dbPath, tracesDir });
      try {
        assert.deepEqual(
          ro.inbox.peek('proj-preempt').map((i) => i.seq),
          [preemptMsg.inboxSeq],
          'I4326 State A: only the new preempting message remains queued for Turn 2',
        );
      } finally {
        ro.close();
      }

      // Next turn runs immediately, receives 1-line <sys kind="preempt_resume" ... /> + preemptMsg (NO re-injection of firstMsg),
      // has ZERO <interrupted-turn-recovery> banner, and preserves --resume session
      let turn2Stdin = '';
      let turn2Args: readonly string[] = [];
      const executorTurn2: AgyCliProcessExecutor = async (req) => {
        turn2Stdin = req.stdin ?? '';
        turn2Args = req.args;
        req.onEvent({
          type: 'result',
          sessionId: 'agy-sess-preempt-1',
          text: 'Hotfix applied cleanly.',
          ts: Date.now(),
        });
        return { exitCode: 0, signal: null, timedOut: false, aborted: false, stderr: '', durationMs: 15 };
      };

      const summary2 = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'proj-preempt',
        sessionId: 's-preempt-2',
        runtimeMode: 'agy-cli',
          env: makeIsolatedEnv(dir),
        agyCliExecutor: executorTurn2,
      });
      assert.equal(summary2.status, 'completed');
      assert.deepEqual(summary2.drainedInboxSeqs, [preemptMsg.inboxSeq]);
      const turn2Prompt = (() => {
        try {
          const parsed = JSON.parse(turn2Stdin.trim()) as { message?: { content?: string } };
          return typeof parsed?.message?.content === 'string' ? parsed.message.content : turn2Stdin;
        } catch {
          return turn2Stdin;
        }
      })();
      assert.equal(
        turn2Prompt.includes('Initial long-running work item'),
        false,
        'I4326: already-ingested firstMsg must NOT be re-injected on --resume Turn 2',
      );
      assert.ok(
        turn2Prompt.includes(`<sys kind="preempt_resume" prev_seqs="${firstMsg.inboxSeq}"`),
        'I4326 C4: Turn 2 --resume must carry 1-line <sys kind="preempt_resume" ... /> marker',
      );
      assert.match(turn2Prompt, /URGENT: switch to hotfix immediately/);
      assert.ok(
        !turn2Stdin.includes('<interrupted-turn-recovery>'),
        'preempted inbox_interrupt must NOT inject bogus <interrupted-turn-recovery> banner',
      );
      const resumeIdx = turn2Args.indexOf('--resume');
      assert.notEqual(resumeIdx, -1, 'turn 2 should preserve --resume session');
      assert.equal(turn2Args[resumeIdx + 1], 'agy-sess-preempt-1');

      // Stress check: 4 consecutive inbox_interrupt preemptions (> default maxAttempts=3) NEVER exhaust,
      // NEVER alert parent, and preserve all 5 accumulated messages for the final uninterrupted turn.
      const burstSeqs: number[] = [];
      const burst0 = await admin.postInbox({
        targetActorId: 'proj-preempt',
        senderId: 'root',
        kind: 'message',
        readUrgency: 'now',
        payload: { text: 'Loop item 0' },
      });
      burstSeqs.push(burst0.inboxSeq);
      for (let i = 1; i <= 4; i += 1) {
        let startedRes!: () => void;
        const started = new Promise<void>((r) => {
          startedRes = r;
        });
        const p = runTurnLoop({
          dbPath,
          tracesDir,
          socketPath: sockPath,
          actorId: 'proj-preempt',
          sessionId: `s-burst-${i}`,
          runtimeMode: 'agy-cli',
          env: makeIsolatedEnv(dir),
          agyCliExecutor: async (req) => {
            startedRes();
            await new Promise<void>((resolve) => {
              if (req.signal?.aborted) resolve();
              else req.signal?.addEventListener('abort', () => resolve(), { once: true });
            });
            return { exitCode: null, signal: 'SIGTERM', timedOut: false, aborted: true, stderr: '', durationMs: 10 };
          },
        });
        await started;
        const burstN = await admin.postInbox({
          targetActorId: 'proj-preempt',
          senderId: 'root',
          kind: 'message',
          readUrgency: 'interrupt',
          payload: { text: `Burst interrupt ${i}` },
        });
        burstSeqs.push(burstN.inboxSeq);
        const res = await p;
        assert.equal(res.status, 'interrupted');
        assert.equal(res.reason, 'inbox_interrupt');
        assert.deepEqual(res.drainedInboxSeqs, [], `burst ${i} must preserve all undrained messages`);
        assert.equal(res.retryAttempt, undefined);
        assert.equal(res.retryExhausted, undefined);
        assert.equal(res.retryAfterMs, undefined);
      }

      // Final uninterrupted turn receives and drains all 5 accumulated messages with zero loss & zero recovery banner
      let finalBurstStdin = '';
      const finalBurstSummary = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'proj-preempt',
        sessionId: 's-burst-final',
        runtimeMode: 'agy-cli',
          env: makeIsolatedEnv(dir),
        agyCliExecutor: async (req) => {
          finalBurstStdin = req.stdin ?? '';
          req.onEvent({ type: 'result', sessionId: 'agy-sess-preempt-1', text: 'Handled all 5 items.', ts: Date.now() });
          return { exitCode: 0, signal: null, timedOut: false, aborted: false, stderr: '', durationMs: 12 };
        },
      });
      assert.equal(finalBurstSummary.status, 'completed');
      assert.deepEqual(finalBurstSummary.drainedInboxSeqs, burstSeqs);
      assert.match(finalBurstStdin, /Loop item 0/);
      for (let i = 1; i <= 4; i += 1) {
        assert.match(finalBurstStdin, new RegExp(`Burst interrupt ${i}`));
      }
      assert.ok(
        !finalBurstStdin.includes('<interrupted-turn-recovery>'),
        'final turn after 4 inbox_interrupt preemptions must have zero recovery banner',
      );

      const roAfter = new ReadOnlyLocalStore({ dbPath, tracesDir });
      try {
        assert.equal(roAfter.inbox.peek('proj-preempt').length, 0, 'all 5 burst messages must be drained cleanly');
        assert.equal(roAfter.inbox.peek('root').length, 0, 'parent must NOT receive retry exhaustion alerts from inbox_interrupt');
      } finally {
        roAfter.close();
      }
    } finally {
      await admin.close().catch(() => {});
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('preserves 100% export parity for decompressed host-turn-env and shift-rotation-policy modules', () => {
    assert.equal(typeof hostTurnEnvMod.resolveLocalExecutionSandboxPolicy, 'function');
    assert.equal(typeof hostTurnEnvMod.isLeafInternalManagementEnvKey, 'function');
    assert.equal(typeof hostTurnEnvMod.resolveWorkerTmpDir, 'function');
    assert.equal(typeof hostTurnEnvMod.applyWorkerEnvHygiene, 'function');
    assert.equal(typeof hostTurnEnvMod.emitJsonLine, 'function');
    assert.equal(typeof hostTurnEnvMod.buildRuntimePolicyEnvOverlay, 'function');
    assert.equal(typeof hostTurnEnvMod.runtimeSelectorPolicyKey, 'function');
    assert.equal(typeof hostTurnEnvMod.resolveReadOnlyReleasePaths, 'function');
    assert.equal(typeof hostTurnEnvMod.isReadOnlyReleasePath, 'function');
    assert.equal(typeof hostTurnEnvMod.resolveActorWorktreeRoot, 'function');
    assert.equal(typeof hostTurnEnvMod.buildToolRuntimeEnv, 'function');
    assert.equal(typeof hostTurnEnvMod.createActorToolExecutor, 'function');
    assert.equal(typeof hostTurnEnvMod.createEngineHaltAlertHandler, 'function');
    assert.equal(typeof hostTurnEnvMod.resolveModelProviderFromEnv, 'function');
    assert.equal(typeof hostTurnEnvMod.resolveProviderForActorModel, 'function');
    assert.equal(typeof hostTurnEnvMod.discoverConfiguredRuntimeAgentTypes, 'function');
    assert.equal(typeof hostTurnEnvMod.loadConfiguredLocalRuntimes, 'function');

    assert.equal(typeof shiftRotationMod.DEFAULT_SHIFT_DEFAULTS, 'object');
    assert.equal(typeof shiftRotationMod.parseShiftTimeMinutes, 'function');
    assert.equal(typeof shiftRotationMod.computeDailyTriangularJitterMinutes, 'function');
    assert.equal(typeof shiftRotationMod.inferActorRoleClass, 'function');
    assert.equal(typeof shiftRotationMod.parseShiftScheduleConfig, 'function');
    assert.equal(typeof shiftRotationMod.loadShiftScheduleConfig, 'function');
    assert.equal(typeof shiftRotationMod.ScheduleWindowRotationPolicy, 'function');
  });
});

async function startRealKernel(prefix: string) {
  const tmp = makeTmpDir(prefix);
  const dbPath = path.join(tmp, 'state.db');
  const tracesDir = path.join(tmp, 'traces');
  const sockPath = path.join(tmp, 'kernel.sock');
  fs.mkdirSync(tracesDir, { recursive: true });
  const db = openKernelDb(dbPath);
  const server = new KernelServer(db, { socketPath: sockPath, tracesDir, groupCommitMs: 2 });
  await server.start();
  const kc = new KernelClient(sockPath);
  await kc.connect();
  const bc = new BoundaryClient(sockPath);
  await bc.connect();
  const store = new ReadOnlyLocalStore({ dbPath, tracesDir });

  const cleanup = async () => {
    store.close();
    await bc.close().catch(() => {});
    await kc.close().catch(() => {});
    await server.close().catch(() => {});
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  };

  return { tmp, dbPath, tracesDir, sockPath, db, server, kc, bc, store, cleanup };
}

describe('turn-settlement-core.ts adversarial real KernelServer + SQLite tests', () => {
  it('1. context_generation_changed: external compact enforces zero drain/outbound/waits/closure & released settlement while verified self-compact succeeds and self->external fails closed', async () => {
    const env = await startRealKernel('leaf-s6-ctxgen-');
    try {
      const workerId = 'worker-s6-ext';
      await env.kc.request({
        op: 'actor.upsert',
        actor: { id: 'root-s6', kind: 'root', name: 'Root', status: 'idle', model: 'mock/v1', budgetCents: 1000 },
      });
      await env.kc.request({
        op: 'actor.upsert',
        actor: { id: workerId, kind: 'worker', name: 'Worker', parentId: 'root-s6', status: 'idle', model: 'mock/v1', budgetCents: 1000 },
      });
      await env.kc.request({ op: 'note.create', note: { actorId: workerId, id: 'n-base', content: 'BASE' } });
      await env.kc.request({
        op: 'inbox.post',
        message: { targetActorId: workerId, senderId: 'root-s6', kind: 'input', payload: { text: 'do not swallow me' } },
      });

      const acq = await env.bc.acquireTurn(workerId, 'turn-ext-1');
      assert.equal(acq.ok, true);
      if (!acq.ok) throw new Error('acquire failed');
      const resv = await env.bc.reserveBudget(workerId, 'resv-ext-1', 50);
      assert.equal(resv.ok, true);
      const snap0 = env.store.readActorContextSnapshot(workerId);
      const pendingInbox = env.store.inbox.peek(workerId, 10);
      assert.equal(pendingInbox.length, 1);

      // External compaction WITHOUT this lease's (turnId, leaseEpoch) receipt!
      await env.kc.request({
        op: 'compact.commit',
        compact: { actorId: workerId, notes: [{ id: 'cmp-ext-1', content: 'EXTERNAL_COMPACT', sources: ['n-base'] }] },
      });

      const viewEntries: BoundaryViewEntryInput[] = [
        { entryId: 'msg:ext-1:a1', entryKind: 'assistant', position: snap0.viewWatermarkPos + 1, active: true, tokenCount: 10 },
      ];
      const payload: BoundaryRequest = {
        actorId: workerId,
        turnId: 'turn-ext-1',
        leaseEpoch: acq.leaseEpoch,
        idempotencyKey: 'batch:s6-ext:1',
        expectedSyncSeq: snap0.actorVersion,
        expectedContextGeneration: snap0.contextGeneration,
        expectedViewWatermark: snap0.viewWatermarkPos,
        reservationId: resv.reservationId,
        actualCostCents: 12,
        spendItems: [{ accountingId: 'acct:s6-ext:1', kind: 'main', costCents: 12, inputTokens: 100, outputTokens: 20 }],
        actorStatus: 'closed', // External compact MUST override to 'idle'!
        turnAttemptSettlement: { status: 'completed', hadProgress: true, stepsCompleted: 1 },
        messages: [{ id: 'msg:ext-1:a1', role: 'assistant', kind: 'assistant', summary: 'stale reply', tokenCount: 10, costCents: 12, meta: {} }],
        viewEntries,
        drainInboxSeqs: [pendingInbox[0]!.seq],
        outboundInbox: [{ targetActorId: 'root-s6', senderId: workerId, kind: 'message', readUrgency: 'now', payload: { text: 'stale outbound' } }],
        waits: [{ actorId: workerId, waitKind: 'until', untilAt: Date.now() + 60_000, nextHint: 'stale wait' }],
      };

      const res = await commitBoundaryWithConflictRecovery({
        client: env.bc,
        store: env.store,
        actorId: workerId,
        payload,
        compactContext: {
          preBoundaryCompactId: snap0.compactBoundaryId,
          observedCompactId: snap0.compactBoundaryId,
          preContextGeneration: snap0.contextGeneration,
          alreadySelfCompacted: false,
          turnId: 'turn-ext-1',
          leaseEpoch: acq.leaseEpoch,
          detectBoundaryDrift: true,
          allowSelfCompactReverify: true,
        },
        onContextGenerationConflict: ({ selfCompacted }) => {
          assert.equal(selfCompacted, false, 'external compact must NOT pass self-compact verification');
          return { mode: 'preserve_messages', continueInLoop: false, hadProgress: false, stepsCompleted: 0 };
        },
      });

      assert.equal(res.outcome, 'committed');
      if (res.outcome !== 'committed') throw new Error('expected committed');
      assert.equal(res.retried, true);
      assert.equal(res.compactConflictAborted, true);
      assert.equal(res.selfCompactedOnRetry, false);
      assert.equal(viewEntries.length, 0, 'old-gen viewEntries must be cleared');

      // Verify ALL external-compact redlines in real SQLite:
      assert.equal(env.store.inbox.peek(workerId, 10).length, 1, 'pending inbox MUST NOT be drained on external compact');
      assert.equal(env.store.inbox.peek('root-s6', 10).length, 0, 'stale outboundInbox MUST NOT be posted on external compact');
      const actorRow = env.db.raw.prepare(`SELECT status, spent_cents FROM actors WHERE id = ?`).get(workerId) as { status: string; spent_cents: number };
      assert.equal(actorRow.status, 'idle', 'Worker MUST NOT be closed on external compact');
      assert.equal(actorRow.spent_cents, 12, 'billed spend MUST be preserved in real SQLite');
      const attemptRow = env.db.raw
        .prepare(`SELECT status, failure_reason FROM turn_attempts WHERE actor_id = ? AND turn_id = ?`)
        .get(workerId, 'turn-ext-1') as { status: string; failure_reason: string | null };
      assert.equal(attemptRow.status, 'released', 'external compact conflict MUST settle as released');
      assert.equal(attemptRow.failure_reason, 'context_generation_changed');
      const waitsCount = (env.db.raw.prepare(`SELECT COUNT(*) AS c FROM actor_waits WHERE actor_id = ?`).get(workerId) as { c: number }).c;
      assert.equal(waitsCount, 0, 'stale waits MUST NOT be registered on external compact');
      const staleView = env.db.raw
        .prepare(`SELECT COUNT(*) AS c FROM view_entries WHERE actor_id = ? AND entry_id = 'msg:ext-1:a1'`)
        .get(workerId) as { c: number };
      assert.equal(staleView.c, 0, 'stale old-gen view_entry MUST NOT be inserted');
      await env.bc.releaseTurn(workerId, 'turn-ext-1', acq.leaseEpoch);

      // Part (b): Self-compact G1 -> External compact G2 MUST fail closed!
      const acq2 = await env.bc.acquireTurn(workerId, 'turn-self-then-ext');
      assert.equal(acq2.ok, true);
      if (!acq2.ok) throw new Error('acquire 2 failed');
      const snapPre2 = env.store.readActorContextSnapshot(workerId);
      await env.kc.request({
        op: 'compact.commit',
        compact: {
          actorId: workerId,
          turnId: 'turn-self-then-ext',
          leaseEpoch: acq2.leaseEpoch,
          notes: [{ id: 'cmp-self-g1', content: 'SELF_G1', sources: ['cmp-ext-1'] }],
        },
      });
      const snapAfterSelf = env.store.readActorContextSnapshot(workerId);
      assert.equal(
        verifyAllCompactsSincePreBoundaryAreSelf({
          store: env.store,
          actorId: workerId,
          preBoundaryCompactId: snapPre2.compactBoundaryId,
          preContextGeneration: snapPre2.contextGeneration,
          targetCompactId: snapAfterSelf.compactBoundaryId,
          observedGeneration: snapAfterSelf.contextGeneration,
          turnId: 'turn-self-then-ext',
          leaseEpoch: acq2.leaseEpoch,
        }),
        true,
        'verified self-compact G1 must pass lease receipt verification',
      );
      // Now external compact G2 lands on top of self-compact G1!
      await env.kc.request({
        op: 'compact.commit',
        compact: { actorId: workerId, notes: [{ id: 'cmp-ext-g2', content: 'EXT_G2', sources: ['cmp-self-g1'] }] },
      });
      const snapAfterExt2 = env.store.readActorContextSnapshot(workerId);
      assert.equal(
        verifyAllCompactsSincePreBoundaryAreSelf({
          store: env.store,
          actorId: workerId,
          preBoundaryCompactId: snapPre2.compactBoundaryId,
          preContextGeneration: snapPre2.contextGeneration,
          targetCompactId: snapAfterExt2.compactBoundaryId,
          observedGeneration: snapAfterExt2.contextGeneration,
          turnId: 'turn-self-then-ext',
          leaseEpoch: acq2.leaseEpoch,
        }),
        false,
        'self G1 -> external G2 MUST fail closed',
      );
      await env.bc.releaseTurn(workerId, 'turn-self-then-ext', acq2.leaseEpoch);
    } finally {
      await env.cleanup();
    }
  });

  it('2. repeated BoundaryStale(context_generation_changed) (2x STALE) confirms spend via spendReconciliationOnly and returns non-consuming repeated_context_conflict', async () => {
    const env = await startRealKernel('leaf-s6-2xstale-');
    try {
      const actorId = 'w-s6-2xstale';
      await env.kc.request({
        op: 'actor.upsert',
        actor: { id: actorId, kind: 'worker', name: 'TwoStale', status: 'idle', model: 'mock/v1', budgetCents: 1000 },
      });
      await env.kc.request({ op: 'note.create', note: { actorId, id: 'n0', content: 'N0' } });
      await env.kc.request({
        op: 'inbox.post',
        message: { targetActorId: actorId, senderId: 'user', kind: 'input', payload: { text: 'keep me on 2x stale' } },
      });

      const acq = await env.bc.acquireTurn(actorId, 'turn-2x-1');
      assert.equal(acq.ok, true);
      if (!acq.ok) throw new Error('acquire failed');
      const resv = await env.bc.reserveBudget(actorId, 'resv-2x-1', 50);
      assert.equal(resv.ok, true);
      const snap0 = env.store.readActorContextSnapshot(actorId);
      const pending = env.store.inbox.peek(actorId, 10);

      // First external compact -> causes STALE #1
      await env.kc.request({
        op: 'compact.commit',
        compact: { actorId, notes: [{ id: 'cmp-2x-1', content: 'CMP1', sources: ['n0'] }] },
      });

      let fallbackCommittedSeq = 0;
      const res = await commitBoundaryWithConflictRecovery({
        client: env.bc,
        store: env.store,
        actorId,
        payload: {
          actorId,
          turnId: 'turn-2x-1',
          leaseEpoch: acq.leaseEpoch,
          idempotencyKey: 'batch:s6-2x:1',
          expectedSyncSeq: snap0.actorVersion,
          expectedContextGeneration: snap0.contextGeneration,
          reservationId: resv.reservationId,
          actualCostCents: 17,
          spendItems: [{ accountingId: 'acct:s6-2x:1', kind: 'main', costCents: 17, inputTokens: 90, outputTokens: 15 }],
          actorStatus: 'idle',
          turnAttemptSettlement: { status: 'completed', hadProgress: true, stepsCompleted: 1 },
          drainInboxSeqs: [pending[0]!.seq],
        },
        compactContext: {
          preBoundaryCompactId: snap0.compactBoundaryId,
          observedCompactId: snap0.compactBoundaryId,
          preContextGeneration: snap0.contextGeneration,
          alreadySelfCompacted: false,
          turnId: 'turn-2x-1',
          leaseEpoch: acq.leaseEpoch,
          allowSelfCompactReverify: true,
        },
        onContextGenerationConflict: async () => {
          // Second external compact right before retry -> causes STALE #2!
          await env.kc.request({
            op: 'compact.commit',
            compact: { actorId, notes: [{ id: 'cmp-2x-2', content: 'CMP2', sources: ['cmp-2x-1'] }] },
          });
          return { mode: 'preserve_messages', continueInLoop: false, hadProgress: false, stepsCompleted: 0 };
        },
        spendFallback: {
          source: 'harness',
          actorId,
          sessionId: 'sess-2x',
          turnId: 'turn-2x-1',
          leaseEpoch: acq.leaseEpoch,
          reservationId: resv.reservationId,
          idempotencyKey: 'acct-fallback:acct:s6-2x:1',
          totalCostCents: 17,
          spendItems: [{ accountingId: 'acct:s6-2x:1', kind: 'main', costCents: 17, inputTokens: 90, outputTokens: 15 }],
          ledgerTarget: { dbPath: env.dbPath, socketPath: env.sockPath },
          onCommitted: (reply) => { fallbackCommittedSeq = reply.seq; },
        },
      });

      assert.equal(res.outcome, 'repeated_context_conflict');
      assert.equal(res.reason, 'context_compacted_conflict');
      assert.equal(res.spendFallback?.confirmed, true, 'spend fallback MUST confirm exact 17c on 2x STALE');
      assert.ok(fallbackCommittedSeq > 0);
      assert.equal(env.store.inbox.peek(actorId, 10).length, 1, 'inbox MUST stay pending after 2x STALE');

      const actorRow = env.db.raw.prepare(`SELECT spent_cents FROM actors WHERE id = ?`).get(actorId) as { spent_cents: number };
      assert.equal(actorRow.spent_cents, 17, 'real SQLite actors.spent_cents MUST record exact 17c');
      const acctRow = env.db.raw
        .prepare(`SELECT cost_cents FROM provider_spend_accounting WHERE accounting_id = 'acct:s6-2x:1'`)
        .get() as { cost_cents: number } | undefined;
      assert.equal(acctRow?.cost_cents, 17);
      // Verify budget reservation was released/settled (can reserve full remaining 1000 - 17 = 983c!)
      const checkResv = await env.bc.reserveBudget(actorId, 'resv-2x-check', 983);
      assert.equal(checkResv.ok, true, 'settled reservation MUST NOT leak held budget');
      await env.bc.releaseBudget('resv-2x-check');

      await env.bc.releaseTurn(actorId, 'turn-2x-1', acq.leaseEpoch);
    } finally {
      await env.cleanup();
    }
  });

  it('3. view_watermark_changed: rebases viewEntries.position monotonically from latestViewWatermark + 1 and commits cleanly into real SQLite', async () => {
    const env = await startRealKernel('leaf-s6-wm-');
    try {
      const actorId = 'w-s6-wm';
      await env.kc.request({
        op: 'actor.upsert',
        actor: { id: actorId, kind: 'worker', name: 'WatermarkRebase', status: 'idle', model: 'mock/v1', budgetCents: 1000 },
      });
      await env.kc.request({ op: 'note.create', note: { actorId, id: 'wm-n0', content: 'BASE' } });

      const acq = await env.bc.acquireTurn(actorId, 'turn-wm-1');
      assert.equal(acq.ok, true);
      if (!acq.ok) throw new Error('acquire failed');
      const snap0 = env.store.readActorContextSnapshot(actorId);

      // Two concurrent notes advance the active view watermark by +2!
      await env.kc.request({ op: 'note.create', note: { actorId, id: 'wm-n1', content: 'CONCURRENT_1' } });
      await env.kc.request({ op: 'note.create', note: { actorId, id: 'wm-n2', content: 'CONCURRENT_2' } });
      const snapAfterNotes = env.store.readActorContextSnapshot(actorId);
      assert.equal(snapAfterNotes.viewWatermarkPos, snap0.viewWatermarkPos + 2);

      const viewEntries: BoundaryViewEntryInput[] = [
        { entryId: 'msg:wm:u1', entryKind: 'user', position: snap0.viewWatermarkPos + 1, active: true, tokenCount: 5 },
        { entryId: 'msg:wm:a1', entryKind: 'assistant', position: snap0.viewWatermarkPos + 2, active: true, tokenCount: 8 },
      ];
      const res = await commitBoundaryWithConflictRecovery({
        client: env.bc,
        store: env.store,
        actorId,
        payload: {
          actorId,
          turnId: 'turn-wm-1',
          leaseEpoch: acq.leaseEpoch,
          idempotencyKey: 'batch:s6-wm:1',
          expectedSyncSeq: snap0.actorVersion,
          expectedContextGeneration: snap0.contextGeneration,
          expectedViewWatermark: snap0.viewWatermarkPos,
          actorStatus: 'idle',
          turnAttemptSettlement: { status: 'completed', hadProgress: true, stepsCompleted: 1 },
          messages: [
            { id: 'msg:wm:u1', role: 'user', kind: 'user', summary: 'hi', tokenCount: 5, meta: {} },
            { id: 'msg:wm:a1', role: 'assistant', kind: 'assistant', summary: 'hello', tokenCount: 8, meta: {} },
          ],
          viewEntries,
        },
      });

      assert.equal(res.outcome, 'committed');
      if (res.outcome !== 'committed') throw new Error('expected committed');
      assert.equal(res.retried, true);
      assert.equal(res.viewWatermarkRebased, true);
      assert.equal(res.rebasedNextViewPos, snapAfterNotes.viewWatermarkPos + 3);
      assert.deepEqual(
        viewEntries.map((v) => v.position),
        [snapAfterNotes.viewWatermarkPos + 1, snapAfterNotes.viewWatermarkPos + 2],
      );

      const activeEntries = env.store.view.entries(actorId, true);
      const u1 = activeEntries.find((e) => e.entryId === 'msg:wm:u1');
      const a1 = activeEntries.find((e) => e.entryId === 'msg:wm:a1');
      assert.equal(u1?.position, snapAfterNotes.viewWatermarkPos + 1);
      assert.equal(a1?.position, snapAfterNotes.viewWatermarkPos + 2);

      await env.bc.releaseTurn(actorId, 'turn-wm-1', acq.leaseEpoch);
    } finally {
      await env.cleanup();
    }
  });

  it('4. spendReconciliationOnly fallback: disconnect/SQL failure persists durable ledger & replays against real KernelServer; ledger EIO retains reservation even on ACTOR_TERMINATED; LKG watermark fallback settles real spend', async () => {
    const env = await startRealKernel('leaf-s6-spend-');
    try {
      const actorId = 'w-s6-spend';
      await env.kc.request({
        op: 'actor.upsert',
        actor: { id: actorId, kind: 'worker', name: 'SpendTest', status: 'idle', model: 'mock/v1', budgetCents: 1000 },
      });

      // (4a) Disconnect/SQL trigger blocks spend fallback -> durable ledger persisted with multi-session watermarks & reservation retained -> drop trigger & replay recovers exact 23c!
      const acq1 = await env.bc.acquireTurn(actorId, 'turn-sp-1');
      assert.equal(acq1.ok, true);
      if (!acq1.ok) throw new Error('acquire 1 failed');
      const resv1 = await env.bc.reserveBudget(actorId, 'resv-sp-1', 50);
      assert.equal(resv1.ok, true);

      env.db.raw.exec(`
        CREATE TRIGGER trg_s6_block_spend
        BEFORE INSERT ON provider_spend_accounting
        WHEN NEW.actor_id = '${actorId}'
        BEGIN
          SELECT RAISE(ABORT, 'simulated_s6_spend_blocked');
        END;
      `);
      let retainedCount = 0;
      const watermarks = [
        { sessionId: 'cli-sess-a', usage: { cacheReadTokens: 0, cacheWriteTokens: 0, inputTokens: 400, outputTokens: 80, totalTokens: 480, costCents: 15 } },
        { sessionId: 'cli-sess-b', usage: { cacheReadTokens: 0, cacheWriteTokens: 0, inputTokens: 200, outputTokens: 40, totalTokens: 240, costCents: 8 } },
      ];
      const wmMessages = buildUsageWatermarkMessages({
        sessionId: 'sess-sp-1',
        turnId: 'turn-sp-1',
        leaseEpoch: acq1.leaseEpoch,
        watermarks,
      });
      const fbFail = await flushSpendReconciliationFallback({
        client: env.bc,
        source: 'harness',
        actorId,
        sessionId: 'sess-sp-1',
        turnId: 'turn-sp-1',
        leaseEpoch: acq1.leaseEpoch,
        reservationId: resv1.reservationId,
        idempotencyKey: 'acct-fallback:s6-sp-1',
        totalCostCents: 23,
        spendItems: [
          { accountingId: 'acct:s6-sp:a1', kind: 'discarded_stale', costCents: 15, inputTokens: 400, outputTokens: 80 },
          { accountingId: 'acct:s6-sp:main', kind: 'main', costCents: 8, inputTokens: 200, outputTokens: 40 },
        ],
        watermarkMessages: wmMessages,
        sessionWatermarks: watermarks,
        primaryWatermark: watermarks[0],
        ledgerTarget: { dbPath: env.dbPath, socketPath: env.sockPath },
        retryDelayMs: 5,
        onRetainReservation: () => { retainedCount += 1; },
      });
      assert.equal(fbFail.confirmed, false);
      assert.equal(fbFail.ledgerPersisted, true);
      assert.equal(fbFail.retainReservation, true);
      assert.equal(retainedCount, 1);
      assert.match(fbFail.failureReasonTag ?? '', /^spend_accounting_unconfirmed:23c:acct:s6-sp:a1,acct:s6-sp:main$/);
      assert.equal(readUnconfirmedSpendLedger(env.dbPath).length, 1);

      // Remove trigger and replay against real KernelServer!
      env.db.raw.exec(`DROP TRIGGER IF EXISTS trg_s6_block_spend;`);
      await env.bc.releaseTurn(actorId, 'turn-sp-1', acq1.leaseEpoch, { outcome: 'failed', failureReason: fbFail.failureReasonTag ?? 'unconfirmed' });

      const replayRes = await replayUnconfirmedSpendLedger(env.bc, { dbPath: env.dbPath, socketPath: env.sockPath });
      assert.equal(replayRes.settled, 1);
      assert.equal(replayRes.remaining, 0);
      assert.equal(replayRes.errors.length, 0);
      assert.equal(readUnconfirmedSpendLedger(env.dbPath).length, 0);

      const spentAfterReplay = (env.db.raw.prepare(`SELECT spent_cents FROM actors WHERE id = ?`).get(actorId) as { spent_cents: number }).spent_cents;
      assert.equal(spentAfterReplay, 23, 'replayed spend MUST reconcile exact 23c into real SQLite');
      const wmMsgs = env.store.messages.listByActor(actorId).filter((m) => m.kind === 'usage_watermark');
      assert.equal(wmMsgs.length, 2, 'both session watermarks MUST persist in real SQLite on replay');
      const checkResv1 = await env.bc.reserveBudget(actorId, 'resv-sp-check1', 1000 - 23);
      assert.equal(checkResv1.ok, true, 'replayed spend MUST settle original reservation without leaking budget');
      await env.bc.releaseBudget('resv-sp-check1');

      // (4b) LKG rollback compatibility: thin wrapper rejects watermark messages once, then forwards `messages: []` to REAL KernelServer!
      const acq2 = await env.bc.acquireTurn(actorId, 'turn-sp-lkg');
      assert.equal(acq2.ok, true);
      if (!acq2.ok) throw new Error('acquire 2 failed');
      const resv2 = await env.bc.reserveBudget(actorId, 'resv-sp-lkg', 30);
      assert.equal(resv2.ok, true);
      let lkgRejections = 0;
      const lkgClient = {
        socketPath: env.sockPath,
        isConnected: () => env.bc.isConnected(),
        commitBoundary: async (boundary: BoundaryRequest) => {
          if (boundary.spendReconciliationOnly === true && Array.isArray(boundary.messages) && boundary.messages.length > 0) {
            lkgRejections += 1;
            throw new ProtocolError('INVALID_PARAMS', 'Invalid spendReconciliationOnly boundary.commit: cannot carry messages');
          }
          return await env.bc.commitBoundary(boundary);
        },
      };
      const fbLkg = await flushSpendReconciliationFallback({
        client: lkgClient,
        source: 'harness',
        actorId,
        sessionId: 'sess-sp-lkg',
        turnId: 'turn-sp-lkg',
        leaseEpoch: acq2.leaseEpoch,
        reservationId: resv2.reservationId,
        idempotencyKey: 'acct-fallback:s6-sp-lkg',
        totalCostCents: 11,
        spendItems: [{ accountingId: 'acct:s6-sp:lkg', kind: 'main', costCents: 11, inputTokens: 100, outputTokens: 20 }],
        watermarkMessages: buildUsageWatermarkMessages({
          sessionId: 'sess-sp-lkg',
          turnId: 'turn-sp-lkg',
          leaseEpoch: acq2.leaseEpoch,
          watermarks: [{ sessionId: 'cli-lkg', usage: { cacheReadTokens: 0, cacheWriteTokens: 0, inputTokens: 100, outputTokens: 20, totalTokens: 120, costCents: 11 } }],
        }),
        ledgerTarget: { dbPath: env.dbPath, socketPath: env.sockPath },
        retryDelayMs: 5,
      });
      assert.equal(lkgRejections, 1);
      assert.equal(fbLkg.confirmed, true);
      const spentAfterLkg = (env.db.raw.prepare(`SELECT spent_cents FROM actors WHERE id = ?`).get(actorId) as { spent_cents: number }).spent_cents;
      assert.equal(spentAfterLkg, 34, 'LKG fallback MUST settle +11c (total 34c) in real SQLite');
      await env.bc.releaseTurn(actorId, 'turn-sp-lkg', acq2.leaseEpoch);

      // (4c) Ledger write failure (injected EIO) retains reservation EVEN when commit failed with ACTOR_TERMINATED!
      await env.bc.postInbox({
        targetActorId: actorId,
        senderId: 'user',
        kind: 'user',
        payload: { text: 'turn-3' },
      });
      const acq3 = await env.bc.acquireTurn(actorId, 'turn-sp-eio');
      assert.equal(acq3.ok, true);
      if (!acq3.ok) throw new Error('acquire 3 failed');
      const resv3 = await env.bc.reserveBudget(actorId, 'resv-sp-eio', 20);
      assert.equal(resv3.ok, true);
      let eioRetained = false;
      setUnconfirmedSpendLedgerFsHooksForTest({
        fsyncSync: () => {
          const e = new Error('EIO: simulated ledger disk failure') as NodeJS.ErrnoException;
          e.code = 'EIO';
          throw e;
        },
      });
      try {
        const fbEio = await flushSpendReconciliationFallback({
          client: {
            socketPath: env.sockPath,
            isConnected: () => true,
            commitBoundary: async () => {
              throw new ProtocolError('ACTOR_TERMINATED', 'actor killed', { currentStatus: 'killed' });
            },
          },
          source: 'api',
          actorId,
          sessionId: 'sess-sp-eio',
          turnId: 'turn-sp-eio',
          leaseEpoch: acq3.leaseEpoch,
          reservationId: resv3.reservationId,
          idempotencyKey: 'acct-fallback:s6-sp-eio',
          totalCostCents: 9,
          spendItems: [{ accountingId: 'acct:s6-sp:eio', kind: 'main', costCents: 9, inputTokens: 50, outputTokens: 10 }],
          ledgerTarget: { dbPath: env.dbPath, socketPath: env.sockPath },
          retryDelayMs: 5,
          onRetainReservation: () => { eioRetained = true; },
        });
        assert.equal(fbEio.confirmed, false);
        assert.equal(fbEio.ledgerPersisted, false);
        assert.equal(fbEio.retainReservation, true, 'ledger write failure MUST retain reservationId even on ACTOR_TERMINATED');
        assert.equal(eioRetained, true);
        assert.equal(fbEio.failureReasonTag, 'spend_accounting_ledger_write_failed:9c:acct:s6-sp:eio');
      } finally {
        setUnconfirmedSpendLedgerFsHooksForTest(null);
      }
      await env.bc.releaseTurn(actorId, 'turn-sp-eio', acq3.leaseEpoch);
    } finally {
      await env.cleanup();
    }
  });

  it('5. mixed-batch partial drain & actor_state_changed: drains ONLY exhausted seq A while preserving fresh seq B in real SQLite, and flushes spend on mid-turn actor kill', async () => {
    const env = await startRealKernel('leaf-s6-mixed-');
    try {
      await env.kc.request({
        op: 'actor.upsert',
        actor: { id: 'root-mix', kind: 'root', name: 'RootMix', status: 'idle', model: 'mock/v1', budgetCents: 1000 },
      });
      const workerId = 'w-s6-mix';
      await env.kc.request({
        op: 'actor.upsert',
        actor: { id: workerId, kind: 'worker', name: 'MixWorker', parentId: 'root-mix', status: 'idle', model: 'mock/v1', budgetCents: 1000 },
      });
      await env.kc.request({
        op: 'inbox.post',
        message: { targetActorId: workerId, senderId: 'root-mix', kind: 'input', payload: { text: 'msg A exhausted' } },
      });
      await env.kc.request({
        op: 'inbox.post',
        message: { targetActorId: workerId, senderId: 'root-mix', kind: 'input', payload: { text: 'msg B fresh' } },
      });

      const peeked = env.store.inbox.peek(workerId, 10);
      assert.equal(peeked.length, 2);
      const seqA = peeked[0]!.seq;
      const seqB = peeked[1]!.seq;

      const retryPolicy = resolveTurnRetryPolicy({ maxAttempts: 3, backoffMs: [500, 1500, 4500] });
      const actor = env.store.actors.get(workerId)!;

      // Verify disposition directly first: seqA has 2 prior attempts -> attempt 3/3 (exhausted), seqB has 0 -> attempt 1/3 (retrying)
      const disp = computeTurnRetryAndDrainDisposition({
        store: env.store,
        actor,
        peekedInbox: peeked,
        pendingDrainSeqs: [seqA, seqB],
        retryPolicy,
        currentAttempt: 3,
        seqPriorAttempts: { [String(seqA)]: 2, [String(seqB)]: 0 },
        recoverySource: 'runner_loop',
        isQuotaOrRateLimit: false,
        effectiveInterrupted: false,
        effectiveTimedOut: false,
        exitCode: 1,
        turnSucceeded: false,
        reason: 'upstream_timeout',
        hadProgress: false,
      });
      assert.deepEqual(disp.exhaustedSeqs, [seqA]);
      assert.equal(disp.willRetry, true);
      assert.equal(disp.retryExhausted, false);
      assert.deepEqual(disp.effectiveDrainInboxSeqs, [seqA], 'mixed batch MUST drain ONLY exhausted seqA');
      assert.ok(disp.retryExhaustedAlert, 'exhausted seqA MUST produce escalation alert');
      assert.equal(disp.retryExhaustedAlert?.targetActorId, 'root-mix');
      assert.deepEqual(assertRecord(disp.retryExhaustedAlert?.payload).inboxSeqs, [seqA]);

      // Commit via settleApiTurnRetryFailure against real KernelServer + SQLite!
      const acq = await env.bc.acquireTurn(workerId, 'turn-mix-1');
      assert.equal(acq.ok, true);
      if (!acq.ok) throw new Error('acquire failed');
      const snap = env.store.readActorContextSnapshot(workerId);

      const settled = await settleApiTurnRetryFailure({
        actor: env.store.actors.get(workerId)!,
        peekedInbox: peeked,
        pendingDrainSeqs: [seqA, seqB],
        store: env.store,
        client: env.bc,
        sessionId: 'sess-mix',
        turnId: 'turn-mix-1',
        leaseEpoch: acq.leaseEpoch,
        committedSeq: 0,
        actorSyncSeq: snap.actorVersion,
        currentAttempt: 3,
        seqPriorAttempts: { [String(seqA)]: 2, [String(seqB)]: 0 },
        retryPolicy,
        hadProgress: false,
        isAbort: false,
        reason: 'upstream_timeout',
        isQuotaOrRateLimit: false,
      });
      assert.equal(settled.committed, true);
      assert.deepEqual(settled.drainedSeqs, [seqA]);
      assert.equal(settled.retryExhausted, false);

      // Real SQLite inbox MUST retain seqB and have drained seqA!
      const remaining = env.store.inbox.peek(workerId, 10);
      assert.deepEqual(remaining.map((m) => m.seq), [seqB], 'fresh seqB MUST stay pending in real SQLite');
      const rootAlerts = env.store.inbox.peek('root-mix', 10);
      assert.equal(rootAlerts.length, 1);
      assert.equal(rootAlerts[0]!.payload.event, 'turn.retry_exhausted');
      assert.deepEqual(rootAlerts[0]!.payload.inboxSeqs, [seqA]);

      const attemptSeqRows = env.db.raw
        .prepare(
          `SELECT tai.inbox_seq, tai.status
           FROM turn_attempt_inbox tai
           JOIN turn_attempts ta ON ta.attempt_id = tai.attempt_id
           WHERE tai.actor_id = ? AND ta.turn_id = ?
           ORDER BY tai.inbox_seq ASC`,
        )
        .all(workerId, 'turn-mix-1') as Array<{ inbox_seq: number; status: string }>;
      assert.deepEqual(
        attemptSeqRows.map((r) => ({ inbox_seq: r.inbox_seq, status: r.status })),
        [
          { inbox_seq: seqA, status: 'exhausted' },
          { inbox_seq: seqB, status: 'failed' },
        ],
      );
      await env.bc.releaseTurn(workerId, 'turn-mix-1', acq.leaseEpoch);

      // Part (b): actor_state_changed (actor killed mid-turn) -> interrupted + spend reconciled into real SQLite!
      // Clear atomic retry quarantine applied by settleApiTurnRetryFailure before acquiring turn-kill-1
      await env.kc.request({ op: 'actor.resume', actorId: workerId });
      const acqKill = await env.bc.acquireTurn(workerId, 'turn-kill-1');
      assert.equal(acqKill.ok, true);
      if (!acqKill.ok) throw new Error('acquire kill failed');
      const resvKill = await env.bc.reserveBudget(workerId, 'resv-kill-1', 40);
      assert.equal(resvKill.ok, true);
      const snapKill = env.store.readActorContextSnapshot(workerId);

      // Kill the actor externally while the turn is running!
      await env.kc.request({ op: 'actor.kill', actorId: workerId, reason: 'operator_cancel' });

      const killRes = await commitBoundaryWithConflictRecovery({
        client: env.bc,
        store: env.store,
        actorId: workerId,
        payload: {
          actorId: workerId,
          turnId: 'turn-kill-1',
          leaseEpoch: acqKill.leaseEpoch,
          idempotencyKey: 'batch:s6-kill:1',
          expectedSyncSeq: snapKill.actorVersion,
          reservationId: resvKill.reservationId,
          actualCostCents: 14,
          spendItems: [{ accountingId: 'acct:s6-kill:1', kind: 'main', costCents: 14, inputTokens: 70, outputTokens: 10 }],
          actorStatus: 'idle',
          drainInboxSeqs: [seqB],
        },
        spendFallback: {
          source: 'harness',
          actorId: workerId,
          sessionId: 'sess-kill',
          turnId: 'turn-kill-1',
          leaseEpoch: acqKill.leaseEpoch,
          reservationId: resvKill.reservationId,
          idempotencyKey: 'acct-fallback:acct:s6-kill:1',
          totalCostCents: 14,
          spendItems: [{ accountingId: 'acct:s6-kill:1', kind: 'main', costCents: 14, inputTokens: 70, outputTokens: 10 }],
          ledgerTarget: { dbPath: env.dbPath, socketPath: env.sockPath },
        },
      });
      assert.equal(killRes.outcome, 'interrupted');
      assert.match(killRes.reason, /actor_killed/);
      assert.equal(killRes.spendFallback?.confirmed, true, 'spendReconciliationOnly MUST still record 14c after actor_killed');
      const killedActor = env.db.raw.prepare(`SELECT status, spent_cents FROM actors WHERE id = ?`).get(workerId) as { status: string; spent_cents: number };
      assert.equal(killedActor.status, 'killed');
      assert.equal(killedActor.spent_cents, 14);
    } finally {
      await env.cleanup();
    }
  });

  it('6. staleCompactRehydrateContinue requires mode=accounting_only, and unconfirmed spend fallback always retains reservation', async () => {
    const env = await startRealKernel('leaf-s6-p2-');
    try {
      const actorId = 'w-s6-p2';
      await env.kc.request({
        op: 'actor.upsert',
        actor: { id: actorId, kind: 'worker', name: 'P2Check', status: 'idle', model: 'mock/v1', budgetCents: 1000 },
      });
      await env.kc.request({ op: 'note.create', note: { actorId, id: 'p2-n0', content: 'BASE' } });

      // (6a) continueInLoop=true + mode='preserve_messages' -> staleCompactRehydrateContinue MUST be false
      const acq1 = await env.bc.acquireTurn(actorId, 'turn-p2-1');
      assert.equal(acq1.ok, true);
      if (!acq1.ok) throw new Error('acquire 1 failed');
      const snap1 = env.store.readActorContextSnapshot(actorId);
      await env.kc.request({
        op: 'compact.commit',
        compact: { actorId, notes: [{ id: 'p2-cmp-1', content: 'EXT_1', sources: ['p2-n0'] }] },
      });
      const resPreserve = await commitBoundaryWithConflictRecovery({
        client: env.bc,
        store: env.store,
        actorId,
        payload: {
          actorId,
          turnId: 'turn-p2-1',
          leaseEpoch: acq1.leaseEpoch,
          idempotencyKey: 'batch:p2:1',
          expectedSyncSeq: snap1.actorVersion,
          expectedContextGeneration: snap1.contextGeneration,
          actorStatus: 'running',
          messages: [{ id: 'msg:p2:1', role: 'assistant', kind: 'assistant', summary: 'kept', tokenCount: 5, meta: {} }],
        },
        compactContext: {
          preBoundaryCompactId: snap1.compactBoundaryId,
          observedCompactId: snap1.compactBoundaryId,
          preContextGeneration: snap1.contextGeneration,
          alreadySelfCompacted: false,
          turnId: 'turn-p2-1',
          leaseEpoch: acq1.leaseEpoch,
          allowSelfCompactReverify: true,
        },
        onContextGenerationConflict: () => ({ mode: 'preserve_messages', continueInLoop: true }),
      });
      assert.equal(resPreserve.outcome, 'committed');
      if (resPreserve.outcome !== 'committed') throw new Error('expected committed');
      assert.equal(resPreserve.compactConflictAborted, false);
      assert.equal(resPreserve.staleCompactRehydrateContinue, false);
      await env.bc.releaseTurn(actorId, 'turn-p2-1', acq1.leaseEpoch);

      // (6b) continueInLoop=true + mode='accounting_only' -> staleCompactRehydrateContinue MUST be true
      const acq2 = await env.bc.acquireTurn(actorId, 'turn-p2-2');
      assert.equal(acq2.ok, true);
      if (!acq2.ok) throw new Error('acquire 2 failed');
      const snap2 = env.store.readActorContextSnapshot(actorId);
      await env.kc.request({
        op: 'compact.commit',
        compact: { actorId, notes: [{ id: 'p2-cmp-2', content: 'EXT_2', sources: ['p2-cmp-1'] }] },
      });
      const resAccounting = await commitBoundaryWithConflictRecovery({
        client: env.bc,
        store: env.store,
        actorId,
        payload: {
          actorId,
          turnId: 'turn-p2-2',
          leaseEpoch: acq2.leaseEpoch,
          idempotencyKey: 'batch:p2:2',
          expectedSyncSeq: snap2.actorVersion,
          expectedContextGeneration: snap2.contextGeneration,
          actorStatus: 'running',
        },
        compactContext: {
          preBoundaryCompactId: snap2.compactBoundaryId,
          observedCompactId: snap2.compactBoundaryId,
          preContextGeneration: snap2.contextGeneration,
          alreadySelfCompacted: false,
          turnId: 'turn-p2-2',
          leaseEpoch: acq2.leaseEpoch,
          allowSelfCompactReverify: true,
        },
        onContextGenerationConflict: () => ({ mode: 'accounting_only', continueInLoop: true }),
      });
      assert.equal(resAccounting.outcome, 'committed');
      if (resAccounting.outcome !== 'committed') throw new Error('expected committed');
      assert.equal(resAccounting.compactConflictAborted, false);
      assert.equal(resAccounting.staleCompactRehydrateContinue, true);
      await env.bc.releaseTurn(actorId, 'turn-p2-2', acq2.leaseEpoch);

      // (6c) flushSpendReconciliationFallback retains reservation unconditionally on unconfirmed spend even when ledger persisted & ACTOR_TERMINATED
      let retained = false;
      const fbTerm = await flushSpendReconciliationFallback({
        client: {
          socketPath: env.sockPath,
          isConnected: () => true,
          commitBoundary: async () => {
            throw new ProtocolError('ACTOR_TERMINATED', 'actor killed', { currentStatus: 'killed' });
          },
        },
        source: 'api',
        actorId,
        sessionId: 'sess-p2-term',
        turnId: 'turn-p2-term',
        reservationId: 'resv-p2-term',
        idempotencyKey: 'acct-fallback:p2-term',
        totalCostCents: 7,
        spendItems: [{ accountingId: 'acct:p2:term', kind: 'main', costCents: 7, inputTokens: 30, outputTokens: 10 }],
        ledgerTarget: { dbPath: env.dbPath, socketPath: env.sockPath },
        retryDelayMs: 5,
        onRetainReservation: () => { retained = true; },
      });
      assert.equal(fbTerm.confirmed, false);
      assert.equal(fbTerm.ledgerPersisted, true);
      assert.equal(fbTerm.retainReservation, true);
      assert.equal(retained, true);
    } finally {
      await env.cleanup();
    }
  });
});

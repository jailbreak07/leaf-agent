// Domain contract suite: inbox delivery, clientMutationId sync propagation, resume wakeups &
// recovery urgency alignment, mixed boundary drain, child exit waits, empty-next wait dedup,
// and self-targeted issue_say self-echo suppression.

import { seedAutopilot } from './helpers/fixtures.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it, type TestContext } from 'node:test';
import {
  claimTurnAttemptInTx,
  type GroupCommitTx,
  KernelClient,
  KernelServer,
  openKernelDb,
  parseWaitSpec,
  recoverInterruptedActorsInTx,
  validateWaitTargetId,
  type WakeupEvent,
} from '../src/index.ts';
import { execActorResume } from '../src/protocol/handlers/actors-state.ts';
import {
  extractHandlerCtx,
  makeTmpDir,
  seedRootActor,
  sleep,
  startTestKernel,
  type TestKernelHandle,
  waitFor,
} from './helpers.ts';

async function createRestartableFixture(t: TestContext) {
  const dir = makeTmpDir('leaf-inbox-restart-');
  const socketPath = path.join(dir, 'kernel.sock');
  const wakeups: WakeupEvent[] = [];
  async function start() {
    const db = openKernelDb(path.join(dir, 'state.db'));
    const server = new KernelServer(db, { socketPath, groupCommitMs: 1, idleSweepIntervalMs: 0 });
    server.scheduler.onWakeup((event) => wakeups.push(event));
    await server.start();
    const client = new KernelClient(socketPath);
    await client.connect();
    return { db, server, client };
  }
  let current = await start();
  async function stop() {
    await current.client.close();
    await current.server.close();
    current.db.close();
  }
  t.after(async () => {
    try {
      await stop();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  await current.client.request({ op: 'actor.upsert', actor: { id: 'w', kind: 'worker', name: 'w', status: 'idle' } });
  return {
    ...current,
    wakeups,
    async restart() {
      await stop();
      current = await start();
      return current;
    },
  };
}

describe('inbox.post clientMutationId propagation into sync_actions', () => {
  it('persists clientMutationId in sync_actions for user_message, issue_say, and top-level request field while omitting empty/non-string values', async () => {
    const h = await startTestKernel({ prefix: 'leaf-inbox-cmid-' });
    try {
      await h.client.request({ op: 'actor.upsert', actor: { id: 'root', kind: 'root', name: 'Master', status: 'idle' } });
      await h.client.request({ op: 'issue.create', issue: { id: 'I3536', num: 3536, title: 'Sync clientMutationId test', status: 'todo' } });

      const selectSyncRow = h.db.raw.prepare(`SELECT seq, entity_type, entity_id, op, payload FROM sync_actions WHERE seq = ?`);

      const userRes = (await h.client.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'root',
          senderId: 'user',
          kind: 'user_message',
          payload: { text: 'Hello main thread', clientMutationId: '  mut-user-1  ' },
        },
      })) as { inboxSeq: number; syncSeq: number };
      const userSync = selectSyncRow.get(userRes.syncSeq) as { entity_type: string; entity_id: string; op: string; payload: string };
      assert.equal(userSync.entity_type, 'inbox');
      assert.equal(userSync.entity_id, String(userRes.inboxSeq));
      assert.equal(userSync.op, 'upsert');
      assert.equal((JSON.parse(userSync.payload) as Record<string, unknown>).clientMutationId, 'mut-user-1');

      const issueRes = (await h.client.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'root',
          senderId: 'user',
          kind: 'issue_say',
          refId: 'I3536',
          payload: { issueId: 'I3536', text: 'Comment on I3536', clientMutationId: 'mut-issue-1' },
        },
      })) as { inboxSeq: number; syncSeq: number };
      const issueSync = selectSyncRow.get(issueRes.syncSeq) as { entity_type: string; payload: string };
      assert.equal(issueSync.entity_type, 'inbox');
      const issuePayload = JSON.parse(issueSync.payload) as Record<string, unknown>;
      assert.equal(issuePayload.clientMutationId, 'mut-issue-1');
      assert.equal(issuePayload.refId, 'I3536');

      const touchRow = h.db.raw
        .prepare(`SELECT payload FROM sync_actions WHERE entity_type = 'issue' AND entity_id = 'I3536' AND op = 'event' ORDER BY seq DESC LIMIT 1`)
        .get() as { payload: string } | undefined;
      assert.ok(touchRow, 'expected issue touchOnly event row');
      const touchPayload = JSON.parse(touchRow.payload) as Record<string, unknown>;
      assert.equal(touchPayload.touchOnly, true);
      assert.equal('clientMutationId' in touchPayload, false);

      const topRes = (await h.client.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'root',
          senderId: 'user',
          kind: 'user_message',
          payload: { text: 'Top-level mutation id' },
          clientMutationId: 'mut-top-1',
        } as unknown as { targetActorId: string; senderId: string; kind: string; payload: unknown },
      })) as { inboxSeq: number; syncSeq: number };
      const topSync = selectSyncRow.get(topRes.syncSeq) as { payload: string };
      assert.equal((JSON.parse(topSync.payload) as Record<string, unknown>).clientMutationId, 'mut-top-1');

      for (const badVal of ['', '   ', null, 42]) {
        const badRes = (await h.client.request({
          op: 'inbox.post',
          message: {
            targetActorId: 'root',
            senderId: 'user',
            kind: 'user_message',
            payload: { text: 'No mutation id', clientMutationId: badVal },
          },
        })) as { syncSeq: number };
        const badSync = selectSyncRow.get(badRes.syncSeq) as { payload: string };
        assert.equal(
          'clientMutationId' in (JSON.parse(badSync.payload) as Record<string, unknown>),
          false,
          `must omit invalid clientMutationId=${JSON.stringify(badVal)}`,
        );
      }
    } finally {
      await h.cleanup();
    }
  });

  it('deduplicates non-close issue.update idempotencyKey replays without overwriting later reassignments or open owner_requests, and rejects conflicting reuse', async () => {
    const h = await startTestKernel({ prefix: 'leaf-issue-upd-idem-' });
    try {
      await h.client.request({ op: 'actor.upsert', actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle' } });
      await h.client.request({ op: 'actor.upsert', actor: { id: 'alpha', kind: 'worker', name: 'Alpha', parentId: 'agent1', status: 'idle' } });
      await h.client.request({ op: 'actor.upsert', actor: { id: 'bravo', kind: 'worker', name: 'Bravo', parentId: 'agent1', status: 'idle' } });
      await h.client.request({
        op: 'issue.create',
        issue: { id: 'I4824U1', num: 482401, title: 'Idempotent update 1', body: 'Body sentinel', assigneeId: 'agent1' },
      });
      await h.client.request({
        op: 'issue.create',
        issue: { id: 'I4824U2', num: 482402, title: 'Idempotent update 2', assigneeId: 'agent1' },
      });

      const upd1 = await h.client.request<{ id: string; seq: number; deduplicated?: boolean }>({
        op: 'issue.update',
        callerActorId: 'agent1',
        issue: { id: 'I4824U1', assigneeId: 'alpha', idempotencyKey: 'upd-alpha-1' },
      });
      assert.equal(upd1.deduplicated, undefined);
      assert.equal((await h.client.request<{ assigneeId: string }>({ op: 'issue.get', issueId: 'I4824U1' }))!.assigneeId, 'alpha');

      // Reassign to bravo and open Q1
      await h.client.request({
        op: 'issue.update',
        callerActorId: 'agent1',
        issue: { id: 'I4824U1', assigneeId: 'bravo' },
      });
      const q1Post = await h.client.request<{ inboxSeq: number; deduplicated?: boolean }>({
        op: 'inbox.post',
        callerActorId: 'root',
        message: {
          targetActorId: 'user',
          senderId: 'agent1',
          kind: 'issue_say',
          refId: 'I4824U1',
          needsReply: true,
          clientMutationId: 'root-alias-q1',
          payload: { issueId: 'I4824U1', text: 'Q1: Proceed with bravo?' },
        },
      });
      assert.equal(q1Post.deduplicated, undefined);

      // Replaying inbox.post with callerActorId='root' and senderId='agent1' deduplicates cleanly
      const q1PostReplay = await h.client.request<{ inboxSeq: number; deduplicated?: boolean }>({
        op: 'inbox.post',
        callerActorId: 'root',
        message: {
          targetActorId: 'user',
          senderId: 'agent1',
          kind: 'issue_say',
          refId: 'I4824U1',
          needsReply: true,
          clientMutationId: 'root-alias-q1',
          payload: { issueId: 'I4824U1', text: 'Q1: Proceed with bravo?' },
        },
      });
      assert.equal(q1PostReplay.inboxSeq, q1Post.inboxSeq);
      assert.equal(q1PostReplay.deduplicated, true);

      // Replaying upd-alpha-1 (even via callerActorId='root' alias) deduplicates without touching bravo or Q1
      const updReplay = await h.client.request<{ id: string; seq: number; deduplicated?: boolean }>({
        op: 'issue.update',
        callerActorId: 'root',
        issue: { id: 'I4824U1', assigneeId: 'alpha', idempotencyKey: 'upd-alpha-1' },
      });
      assert.equal(updReplay.deduplicated, true);
      assert.equal(updReplay.seq, upd1.seq);
      assert.equal((await h.client.request<{ assigneeId: string }>({ op: 'issue.get', issueId: 'I4824U1' }))!.assigneeId, 'bravo');
      const openReqs = await h.client.request<Array<{ requestRef: string }>>({
        op: 'issue.request.list',
        issueId: 'I4824U1',
        openOnly: true,
      });
      assert.equal(openReqs.length, 1);
      assert.equal(openReqs[0]!.requestRef, 'Q1');

      // Conflicting reuse on another issue or conflicting mutation fields rejects with CONFLICT
      await assert.rejects(
        () =>
          h.client.request({
            op: 'issue.update',
            callerActorId: 'agent1',
            issue: { id: 'I4824U2', assigneeId: 'alpha', idempotencyKey: 'upd-alpha-1' },
          }),
        (err: { code?: string }) => err.code === 'CONFLICT',
      );
      await assert.rejects(
        () =>
          h.client.request({
            op: 'issue.update',
            callerActorId: 'agent1',
            issue: { id: 'I4824U1', assigneeId: 'bravo', idempotencyKey: 'upd-alpha-1' },
          }),
        (err: { code?: string }) => err.code === 'CONFLICT',
      );
      await assert.rejects(
        () =>
          h.client.request({
            op: 'issue.close',
            callerActorId: 'agent1',
            close: { issueId: 'I4824U2', status: 'done', idempotencyKey: 'upd-alpha-1' },
          }),
        (err: { code?: string }) => err.code === 'CONFLICT',
      );
    } finally {
      await h.cleanup();
    }
  });

  it('Kernel inbox.post (clientMutationId) & issue.close (idempotencyKey) enforce payload/target conflict checks while preserving deduplicated replays', async () => {
    const h = await startTestKernel({ prefix: 'leaf-i5391-kernel-' });
    try {
      await h.client.request({ op: 'actor.upsert', actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle' } });
      await h.client.request({ op: 'actor.upsert', actor: { id: 'alpha', kind: 'worker', name: 'Alpha', parentId: 'agent1', status: 'idle' } });
      await h.client.request({ op: 'actor.upsert', actor: { id: 'bravo', kind: 'worker', name: 'Bravo', parentId: 'agent1', status: 'idle' } });
      await h.client.request({
        op: 'issue.create',
        issue: { id: 'I5391K1', num: 539101, title: 'Kernel idempotency conflict 1', assigneeId: 'alpha' },
      });
      await h.client.request({
        op: 'issue.create',
        issue: { id: 'I5391K2', num: 539102, title: 'Kernel idempotency conflict 2', assigneeId: 'alpha' },
      });

      // 1. inbox.post (message & issue_say) with clientMutationId
      const msg1 = await h.client.request<{ inboxSeq: number; deduplicated?: boolean }>({
        op: 'inbox.post',
        callerActorId: 'agent1',
        message: {
          targetActorId: 'alpha',
          senderId: 'agent1',
          kind: 'message',
          clientMutationId: 'k-msg-1',
          payload: { body: 'Payload A' },
        },
      });
      assert.equal(msg1.deduplicated, undefined);

      const msg1Replay = await h.client.request<{ inboxSeq: number; deduplicated?: boolean }>({
        op: 'inbox.post',
        callerActorId: 'agent1',
        message: {
          targetActorId: 'alpha',
          senderId: 'agent1',
          kind: 'message',
          clientMutationId: 'k-msg-1',
          payload: { body: 'Payload A' },
        },
      });
      assert.equal(msg1Replay.inboxSeq, msg1.inboxSeq);
      assert.equal(msg1Replay.deduplicated, true);

      for (const badMsg of [
        { targetActorId: 'alpha', senderId: 'agent1', kind: 'message', clientMutationId: 'k-msg-1', payload: { body: 'Payload B' } },
        { targetActorId: 'bravo', senderId: 'agent1', kind: 'message', clientMutationId: 'k-msg-1', payload: { body: 'Payload A' } },
        { targetActorId: 'alpha', senderId: 'agent1', kind: 'message', refId: 'I5391K1', clientMutationId: 'k-msg-1', payload: { body: 'Payload A' } },
        { targetActorId: 'alpha', senderId: 'agent1', kind: 'message', clientMutationId: 'k-msg-1', payload: { body: 'Payload A', end: true } },
        { targetActorId: 'alpha', senderId: 'agent1', kind: 'issue_say', refId: 'I5391K1', clientMutationId: 'k-msg-1', payload: { issueId: 'I5391K1', text: 'Payload A' } },
      ]) {
        await assert.rejects(
          () => h.client.request({ op: 'inbox.post', callerActorId: 'agent1', message: badMsg }),
          (err: { code?: string; message?: string }) => err.code === 'CONFLICT' && /CONFLICT/i.test(err.message ?? ''),
        );
      }

      const say1 = await h.client.request<{ inboxSeq: number; deduplicated?: boolean }>({
        op: 'inbox.post',
        callerActorId: 'agent1',
        message: {
          targetActorId: 'user',
          senderId: 'agent1',
          kind: 'issue_say',
          refId: 'I5391K1',
          needsReply: true,
          clientMutationId: 'k-say-1',
          payload: { issueId: 'I5391K1', text: 'Question A?' },
        },
      });
      assert.equal(say1.deduplicated, undefined);

      const say1Replay = await h.client.request<{ inboxSeq: number; deduplicated?: boolean }>({
        op: 'inbox.post',
        callerActorId: 'agent1',
        message: {
          targetActorId: 'user',
          senderId: 'agent1',
          kind: 'issue_say',
          refId: 'I5391K1',
          needsReply: true,
          clientMutationId: 'k-say-1',
          payload: { issueId: 'I5391K1', text: 'Question A?' },
        },
      });
      assert.equal(say1Replay.inboxSeq, say1.inboxSeq);
      assert.equal(say1Replay.deduplicated, true);

      for (const badSay of [
        { targetActorId: 'user', senderId: 'agent1', kind: 'issue_say', refId: 'I5391K1', needsReply: true, clientMutationId: 'k-say-1', payload: { issueId: 'I5391K1', text: 'Question B?' } },
        { targetActorId: 'user', senderId: 'agent1', kind: 'issue_say', refId: 'I5391K1', clientMutationId: 'k-say-1', payload: { issueId: 'I5391K1', text: 'Question A?' } },
        { targetActorId: 'user', senderId: 'agent1', kind: 'issue_say', refId: 'I5391K2', needsReply: true, clientMutationId: 'k-say-1', payload: { issueId: 'I5391K2', text: 'Question A?' } },
      ]) {
        await assert.rejects(
          () => h.client.request({ op: 'inbox.post', callerActorId: 'agent1', message: badSay }),
          (err: { code?: string; message?: string }) => err.code === 'CONFLICT' && /CONFLICT/i.test(err.message ?? ''),
        );
      }

      // 2. issue.close / issue.update close with idempotencyKey
      const close1 = await h.client.request<{ closeEventId: number; deduplicated: boolean }>({
        op: 'issue.close',
        callerActorId: 'agent1',
        close: { issueId: 'I5391K1', status: 'done', summary: 'Summary A', idempotencyKey: 'k-close-1' },
      });
      assert.equal(close1.deduplicated, false);

      const close1Replay = await h.client.request<{ closeEventId: number; deduplicated: boolean }>({
        op: 'issue.close',
        callerActorId: 'agent1',
        close: { issueId: 'I5391K1', status: 'done', summary: 'Summary A', idempotencyKey: 'k-close-1' },
      });
      assert.equal(close1Replay.deduplicated, true);
      assert.equal(close1Replay.closeEventId, close1.closeEventId);

      await assert.rejects(
        () =>
          h.client.request({
            op: 'issue.close',
            callerActorId: 'agent1',
            close: { issueId: 'I5391K1', status: 'done', summary: 'Summary B', idempotencyKey: 'k-close-1' },
          }),
        (err: { code?: string; message?: string }) => err.code === 'CONFLICT' && /CONFLICT/i.test(err.message ?? ''),
      );
      await assert.rejects(
        () =>
          h.client.request({
            op: 'issue.close',
            callerActorId: 'agent1',
            close: { issueId: 'I5391K1', status: 'done', idempotencyKey: 'k-close-1' },
          }),
        (err: { code?: string }) => err.code === 'CONFLICT',
      );
      assert.equal((await h.client.request<{ result: string | null }>({ op: 'issue.get', issueId: 'I5391K1' }))!.result, 'Summary A');
    } finally {
      await h.cleanup();
    }
  });
});

describe('execActorResume post-commit wakeup & turn-recovery urgency alignment', () => {
  it('execActorResume emits a post-commit wakeup when transitioning to idle with pending deliverable inbox (and skips on rollback / empty / next-only)', async () => {
    const h = await startTestKernel({
      prefix: 'leaf-inbox-resume-',
      serverOptions: {
        groupCommitMs: 5,
        env: {
          ...process.env,
          LEAF_PROVIDER_CB_THRESHOLD: '2',
          LEAF_PROVIDER_CB_WINDOW_MS: '60000',
          LEAF_PROVIDER_CB_PAUSE_MS: '300000',
        },
      },
    });
    const wakeups: WakeupEvent[] = [];
    const unsub = h.server.scheduler.onWakeup((ev) => wakeups.push(ev));

    try {
      await h.client.request({ op: 'actor.upsert', actor: { id: 'root', kind: 'root', name: 'Root', status: 'idle' } });
      await h.client.request({ op: 'issue.create', issue: { id: 'I3666', num: 3666, title: 'Resume wakeup test issue', status: 'doing', assigneeId: 'root' } });
      await h.client.request({ op: 'actor.upsert', actor: { id: 'w-pending', kind: 'worker', name: 'Pending Worker', parentId: 'root', status: 'idle', issueId: 'I3666' } });
      await h.client.request({ op: 'actor.upsert', actor: { id: 'w-silent', kind: 'worker', name: 'Silent Worker', parentId: 'root', status: 'idle' } });
      await h.client.request({ op: 'actor.upsert', actor: { id: 'w-cb', kind: 'worker', name: 'CB Worker', parentId: 'root', status: 'idle', issueId: 'I3666' } });

      await h.client.request({ op: 'actor.hold', actorId: 'w-pending', reason: 'maintenance' });
      wakeups.length = 0;
      await h.client.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-pending', senderId: 'root', kind: 'delegate', refId: 'I3666', readUrgency: 'normal', payload: { text: 'process queued job' } },
      });
      assert.equal(wakeups.filter((w) => w.actorId === 'w-pending').length, 0, 'held actor must not wake before resume');

      const ctx = extractHandlerCtx(h.server);
      const abortedTx: GroupCommitTx = { onCommit: () => {} };
      assert.throws(() => {
        h.db.inTransaction(() => {
          execActorResume(ctx, 'w-pending', Date.now(), {}, abortedTx);
          throw new Error('simulated_resume_rollback');
        });
      }, /simulated_resume_rollback/);
      assert.equal(wakeups.filter((w) => w.actorId === 'w-pending').length, 0, 'rolled-back execActorResume must not emit wakeup');

      const resumed = await h.client.request<{ status: string }>({ op: 'actor.resume', actorId: 'w-pending' });
      assert.equal(resumed.status, 'idle');
      const pendingWakeups = wakeups.filter((w) => w.actorId === 'w-pending');
      assert.equal(pendingWakeups.length, 1, 'resumed actor with pending deliverable inbox must wake immediately');
      assert.equal(pendingWakeups[0]!.reason, 'inbox');

      await h.client.request({ op: 'actor.hold', actorId: 'w-silent', reason: 'maintenance' });
      await h.client.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-silent', senderId: 'root', kind: 'memory.changed', readUrgency: 'next', payload: { text: 'silent memory update' } },
      });
      wakeups.length = 0;
      const resumedSilent = await h.client.request<{ status: string }>({ op: 'actor.resume', actorId: 'w-silent' });
      assert.equal(resumedSilent.status, 'idle');
      assert.equal(wakeups.filter((w) => w.actorId === 'w-silent').length, 0, 'resumed actor with only read_urgency=next inbox must not wake');

      await h.client.request({ op: 'actor.quarantine', actorId: 'w-cb', reason: 'HTTP 503 service_unavailable', fatal: false, backoffMs: 60_000, faultDomain: 'provider_outage' });
      await h.client.request({ op: 'actor.quarantine', actorId: 'w-cb', reason: 'HTTP 503 service_unavailable', fatal: true, faultDomain: 'provider_outage' });
      assert.equal(h.server.scheduler.isProviderCircuitOpen(), true);
      await h.client.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-cb', senderId: 'root', kind: 'delegate', refId: 'I3666', readUrgency: 'now', payload: { text: 'resume after outage' } },
      });
      wakeups.length = 0;
      const resumedCb = await h.client.request<{ status: string; circuitReset: boolean }>({ op: 'actor.resume', actorId: 'w-cb' });
      assert.equal(resumedCb.status, 'idle');
      assert.equal(resumedCb.circuitReset, true);
      assert.equal(h.server.scheduler.isProviderCircuitOpen(), false);
      assert.equal(wakeups.filter((w) => w.actorId === 'w-cb').length, 1);
    } finally {
      unsub();
      await h.cleanup();
    }
  });

  it('recoverInterruptedActorsInTx ignores read_urgency=next and unexpired soon rows so memory.changed never triggers turn.retry_exhausted', async () => {
    const h = await startTestKernel({
      prefix: 'leaf-inbox-rec-urg-',
      connectClient: false,
      serverOptions: {
        groupCommitMs: 5,
        env: { ...process.env, LEAF_SOON_WAKEUP_MS: '60000', LEAF_TURN_RETRY_MAX_ATTEMPTS: '3' },
      },
    });

    try {
      const ctx = extractHandlerCtx(h.server);
      const baseNow = 1_750_000_000_000;
      const claimedSeqsByActor: Record<string, number[]> = {};

      h.db.inTransaction(() => {
        const insActor = h.db.raw.prepare(
          `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 'gemini-4-neon', '.', -1, 0, ?)`,
        );
        insActor.run('root', 'root', 'Root', null, null, 'idle', baseNow);
        insActor.run('w-next-only', 'worker', 'Next Only', 'root', null, 'running', baseNow);
        insActor.run('w-soon-fresh', 'worker', 'Soon Fresh', 'root', null, 'running', baseNow);
        insActor.run('w-soon-expired', 'worker', 'Soon Expired', 'root', null, 'running', baseNow);
        insActor.run('w-mixed', 'worker', 'Mixed', 'root', null, 'running', baseNow);

        const insInbox = h.db.raw.prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, drained_at, created_at)
           VALUES (?, ?, ?, NULL, ?, ?, ?, NULL, ?)`,
        );
        insInbox.run('w-next-only', 'root', 'memory.changed', JSON.stringify({ text: 'memory updated' }), 'next', baseNow - 10_000, baseNow - 10_000);
        insInbox.run('w-soon-fresh', 'root', 'note.notice', JSON.stringify({ text: 'fresh soon notice' }), 'soon', baseNow - 10_000, baseNow - 10_000);
        const seqSoonExpired = Number(
          insInbox.run('w-soon-expired', 'root', 'note.notice', JSON.stringify({ text: 'expired soon notice' }), 'soon', baseNow - 120_000, baseNow - 120_000).lastInsertRowid,
        );
        insInbox.run('w-mixed', 'root', 'memory.changed', JSON.stringify({ text: 'silent sidecar' }), 'next', baseNow - 5_000, baseNow - 5_000);
        const seqMixedNow = Number(
          insInbox.run('w-mixed', 'root', 'delegate', JSON.stringify({ text: 'deliverable task' }), 'now', baseNow - 5_000, baseNow - 5_000).lastInsertRowid,
        );
        Object.assign(claimedSeqsByActor, { 'w-soon-expired': [seqSoonExpired], 'w-mixed': [seqMixedNow] });
      });

      let recEpoch = 1;
      for (let round = 1; round <= 4; round += 1) {
        const ts = baseNow + round * 1000;
        h.db.inTransaction(() => {
          h.db.raw.prepare(`UPDATE actors SET status = 'running' WHERE id IN ('w-next-only', 'w-soon-fresh', 'w-soon-expired', 'w-mixed')`).run();
          if (round <= 3) {
            for (const actorId of ['w-soon-expired', 'w-mixed'] as const) {
              claimTurnAttemptInTx(h.db.raw, {
                actorId,
                turnId: `turn-${actorId}-${round}`,
                leaseEpoch: recEpoch++,
                attemptId: `att-${actorId}-${round}`,
                ownerConnId: 'conn-rec',
                now: ts - 100,
                explicitInboxSeqs: claimedSeqsByActor[actorId],
                maxAttempts: 3,
              });
            }
          }
          const res = recoverInterruptedActorsInTx(
            ctx,
            [{ id: 'w-next-only' }, { id: 'w-soon-fresh' }, { id: 'w-soon-expired' }, { id: 'w-mixed' }],
            'turn_lease_expired',
            ts,
          );
          assert.ok(!res.resumedActorIds.includes('w-next-only'));
          assert.ok(!res.exhaustedActorIds.includes('w-next-only'));
          assert.ok(!res.resumedActorIds.includes('w-soon-fresh'));
          assert.ok(!res.exhaustedActorIds.includes('w-soon-fresh'));
          if (round < 3) {
            assert.ok(res.resumedActorIds.includes('w-soon-expired'));
            assert.ok(res.resumedActorIds.includes('w-mixed'));
          } else if (round === 3) {
            assert.ok(res.exhaustedActorIds.includes('w-soon-expired'));
            assert.ok(res.exhaustedActorIds.includes('w-mixed'));
          }
        });
      }

      assert.equal((h.db.raw.prepare(`SELECT status FROM actors WHERE id = 'w-next-only'`).get() as { status: string }).status, 'idle');
      assert.equal((h.db.raw.prepare(`SELECT status FROM actors WHERE id = 'w-soon-fresh'`).get() as { status: string }).status, 'idle');
      assert.equal(
        (h.db.raw.prepare(`SELECT COUNT(*) AS cnt FROM messages_meta WHERE actor_id IN ('w-next-only', 'w-soon-fresh') AND kind = 'turn_interrupted'`).get() as { cnt: number }).cnt,
        0,
      );

      const undrainedSilent = h.db.raw
        .prepare(
          `SELECT target_actor_id, read_urgency, drained_at FROM inbox
           WHERE (target_actor_id = 'w-next-only' AND read_urgency = 'next')
              OR (target_actor_id = 'w-soon-fresh' AND read_urgency = 'soon')
              OR (target_actor_id = 'w-mixed' AND read_urgency = 'next')`,
        )
        .all() as Array<{ target_actor_id: string; read_urgency: string; drained_at: number | null }>;
      assert.equal(undrainedSilent.length, 3);
      for (const row of undrainedSilent) {
        assert.equal(row.drained_at, null, `${row.target_actor_id} (${row.read_urgency}) must remain undrained`);
      }

      const alertedActors = (
        h.db.raw.prepare(`SELECT payload FROM inbox WHERE target_actor_id = 'root' AND kind = 'alert'`).all() as Array<{ payload: string }>
      )
        .map((r) => JSON.parse(r.payload) as { event?: string; actorId?: string })
        .filter((p) => p.event === 'turn.retry_exhausted')
        .map((p) => p.actorId)
        .sort();
      assert.deepEqual(alertedActors, ['w-mixed', 'w-soon-expired']);
    } finally {
      await h.cleanup();
    }
  });
});

describe('Mixed boundary drain, child exit wakeups & interrupted attempt drain guard', () => {
  for (const restart of [false, true]) {
    it(`mixed boundary drain preserves future delivery (restart=${restart})`, async (t) => {
      const kernel = await createRestartableFixture(t);
      const post = async (deliverAt?: number) =>
        (
          await kernel.client.request<{ inboxSeq: number }>({
            op: 'inbox.post',
            message: { senderId: 'user', targetActorId: 'w', kind: 'message', payload: { text: 'task' }, deliverAt },
          })
        ).inboxSeq;
      const immediate = await post();
      const due = Date.now() + 700;
      const future = await post(due);
      const cancelled = await post(due);
      await kernel.client.request({ op: 'inbox.drain', seqs: [cancelled], ownerActorId: 'user' });

      async function consume(client: KernelClient, turnId: string, expected: number, seqs: number[]) {
        const turn = { actorId: 'w', turnId };
        const { claimedInboxSeqs, leaseEpoch } = await client.request<{ claimedInboxSeqs: number[]; leaseEpoch: number }>({
          op: 'turn.acquire',
          ...turn,
        });
        assert.deepEqual(claimedInboxSeqs, [expected]);
        const { drained } = await client.request<{ drained: number }>({
          op: 'boundary.commit',
          boundary: { ...turn, leaseEpoch, actorStatus: 'idle', drainInboxSeqs: seqs },
        });
        assert.equal(drained, 1);
        await client.request({ op: 'turn.release', ...turn, leaseEpoch, outcome: 'released' });
      }

      await consume(kernel.client, 'first', immediate, [immediate, future]);
      const { db, client } = restart ? await kernel.restart() : kernel;
      assert.ok(Date.now() < due);
      const row = db.raw.prepare('SELECT drained_at, delivered_at FROM inbox WHERE seq = ?');
      assert.equal(row.get(future)?.drained_at, null);
      assert.equal(row.get(future)?.delivered_at, null);
      await t.waitFor(() => assert.ok(Number(row.get(future)?.delivered_at) >= due));
      await consume(client, 'second', future, [future]);
      assert.equal(row.get(cancelled)?.delivered_at, null);
      assert.equal(kernel.wakeups.filter((e) => e.actorId === 'w' && e.reason === 'timer').length, 1);
    });
  }

  // seed 0xdecafbad, step 57. A previous completion can still
  // be undrained when the parent starts waiting for the next result.
  for (const readUrgency of ['now', 'next']) {
    it(`restart cannot reuse a delivered ${readUrgency} report to satisfy a later wait`, async t => {
      const k = await createRestartableFixture(t);
      const child = { id: 'child', parentId: 'w', kind: 'worker', name: 'child' } as const;
      await k.client.request({ op: 'actor.upsert', actor: child });
      const wait = (nextHint: string) => k.client.request<{ id: string; status: string }>({
        op: 'wait.register', wait: { actorId: 'w', waitKind: 'agent', targetId: 'child', nextHint },
      });
      await wait('first');
      const old = await k.client.request<{ inboxSeq: number }>({
        op: 'inbox.post', message: { targetActorId: 'w', senderId: 'child', kind: 'message',
          readUrgency, payload: { body: 'done', end: true } },
      });
      const second = await wait('second');
      assert.equal(second.status, 'waiting');
      const { client, db, server } = await k.restart();
      server.queue.flushNow();
      const status = () => db.raw.prepare('SELECT status FROM actor_waits WHERE id=?').get(second.id)?.status;
      assert.equal(status(), 'waiting');
      const hint = db.raw.prepare("SELECT json_extract(payload, '$.waitNext') AS hint FROM inbox WHERE seq=?");
      assert.equal(hint.get(old.inboxSeq)?.hint, 'first');
      await client.request({ op: 'actor.upsert', actor: { ...child, status: 'exited' } });
      assert.equal(status(), 'fired');
      const fired = db.raw.prepare("SELECT json_extract(payload, '$.next') AS hint FROM inbox WHERE kind='wait.satisfied'");
      assert.deepEqual(fired.all().map(row => row.hint), ['second']);
      assert.ok(server.scheduler.hasPendingInbox('w'));
    });
  }

  for (const mode of ['none', 'next', 'scheduled-next', 'conditional-next', 'normal'] as const) {
    it(`child exit after ${mode} produces exactly one wakeable message`, async (t) => {
      const { client, server, db } = await createRestartableFixture(t);
      const child = { id: 'child', parentId: 'w', kind: 'worker', name: 'child' } as const;
      await client.request({ op: 'actor.upsert', actor: { ...child, status: 'idle' } });
      const wait = await client.request<{ id: string; status: string }>({
        op: 'wait.register',
        wait: { actorId: 'w', waitKind: 'agent', targetId: 'child' },
      });
      assert.equal(wait.status, 'waiting');
      const status = () => db.raw.prepare('SELECT status FROM actor_waits WHERE id = ?').get(wait.id)?.status;
      if (mode !== 'none') {
        if (mode === 'conditional-next') server.timers.setConditionPollMs(20);
        const { inboxSeq } = await client.request<{ inboxSeq: number }>({
          op: 'inbox.post',
          message: {
            targetActorId: 'w',
            senderId: 'child',
            kind: 'message',
            payload: { text: 'FYI', when: mode === 'conditional-next' ? 'if load5>=0 for 100ms timeout 5s' : undefined },
            readUrgency: mode === 'normal' ? 'normal' : 'next',
            deliverAt: mode === 'scheduled-next' ? Date.now() + 100 : undefined,
          },
        });
        if (mode === 'scheduled-next' || mode === 'conditional-next') {
          await t.waitFor(() => assert.ok(db.raw.prepare('SELECT delivered_at FROM inbox WHERE seq = ?').get(inboxSeq)?.delivered_at));
        }
      }
      assert.equal(server.scheduler.hasPendingInbox('w'), mode === 'normal');
      assert.equal(status(), mode === 'normal' ? 'fired' : 'waiting');
      await client.request({ op: 'actor.upsert', actor: { ...child, status: 'exited' } });
      assert.equal(status(), 'fired');
      assert.equal(server.scheduler.hasPendingInbox('w'), true);
      const rows = db.raw.prepare("SELECT kind FROM inbox WHERE target_actor_id = 'w' AND read_urgency != 'next'").all();
      assert.deepEqual(
        rows.map((row) => row.kind),
        [mode === 'normal' ? 'message' : 'wait.satisfied'],
      );
    });
  }

  it('expired lease takeover reopens only the interrupted take, preserving completed history', async t => {
    const { client, server } = await createRestartableFixture(t);
    const acquire = (turnId: string) => client.request<{ leaseEpoch: number; claimedInboxSeqs: number[] }>({
      op: 'turn.acquire', actorId: 'w', turnId,
    });
    const post = async (text: string) => (await client.request<{ inboxSeq: number }>({
      op: 'inbox.post', message: { senderId: 'user', targetActorId: 'w', kind: 'message', payload: { text } },
    })).inboxSeq;
    const take = (turnId: string, leaseEpoch: number, seqs: number[]) =>
      client.request<{ drained: number }>({ op: 'inbox.drain', callerActorId: 'w', turnId, leaseEpoch, seqs });

    const first = await acquire('first');
    const history = await post('handled');
    assert.equal((await take('first', first.leaseEpoch, [history])).drained, 1);
    const turn = { actorId: 'w', turnId: 'first', leaseEpoch: first.leaseEpoch };
    await client.request({ op: 'boundary.commit', boundary: {
      ...turn, actorStatus: 'idle', turnAttemptSettlement: { status: 'completed' },
    } });
    await client.request({ op: 'turn.release', ...turn });

    const second = await acquire('second');
    assert.deepEqual(second.claimedInboxSeqs, []);
    const correction = await post('pending');
    assert.equal((await take('second', second.leaseEpoch, [history, correction])).drained, 1);
    server.scheduler.getActiveTurn('w')!.expiresAt = Date.now() - 1;
    assert.deepEqual((await acquire('retry')).claimedInboxSeqs, [correction]);
  });

  it('interrupted attempt cannot drain the task before or after retry acquisition', async (t) => {
    const kernel = await createRestartableFixture(t);
    const { inboxSeq } = await kernel.client.request<{ inboxSeq: number }>({
      op: 'inbox.post',
      message: { senderId: 'user', targetActorId: 'w', kind: 'message', payload: { text: 'retry' } },
    });
    const acquire = (client: KernelClient, turnId: string) =>
      client.request<{ leaseEpoch: number; attemptNum: number; claimedInboxSeqs: number[] }>({
        op: 'turn.acquire',
        actorId: 'w',
        turnId,
        maxAttempts: 3,
      });
    const drain = { op: 'inbox.drain' as const, callerActorId: 'w', seqs: [inboxSeq] };
    const first = await acquire(kernel.client, 'first');
    const stale = { ...drain, turnId: 'first', leaseEpoch: first.leaseEpoch };
    const denied = { code: 'TURN_NOT_OWNED' };
    await assert.rejects(kernel.client.request(drain), denied);
    await assert.rejects(kernel.client.request({ ...drain, turnId: 'first' }), denied);
    await assert.rejects(kernel.client.request({ ...drain, leaseEpoch: first.leaseEpoch }), denied);
    await assert.rejects(kernel.client.request({ ...stale, leaseEpoch: first.leaseEpoch + 1 }), denied);

    const active = kernel.server.scheduler.getActiveTurn('w')!;
    const expiresAt = active.expiresAt;
    active.expiresAt = Date.now() - 1;
    await assert.rejects(kernel.client.request(stale), { ...denied, message: /lease expired/ });
    active.expiresAt = expiresAt;

    kernel.db.raw
      .prepare("UPDATE turn_attempts SET status = 'interrupted', failure_reason = 'kernel_restart_mid_turn' WHERE actor_id = 'w'")
      .run();
    assert.equal(kernel.server.scheduler.getActiveTurn('w')?.turnId, 'first');
    await assert.rejects(kernel.client.request(stale), { code: 'ATTEMPT_ALREADY_SETTLED' });
    const { db, client } = await kernel.restart();
    await assert.rejects(client.request(stale), denied);
    await assert.rejects(client.request(drain), denied);
    const second = await acquire(client, 'second');
    assert.equal(second.attemptNum, 1);
    assert.deepEqual(second.claimedInboxSeqs, [inboxSeq]);
    await assert.rejects(client.request(stale), denied);
    assert.equal(db.raw.prepare('SELECT drained_at FROM inbox WHERE seq = ?').get(inboxSeq)?.drained_at, null);
    const result = await client.request<{ drained: number }>({
      ...drain,
      turnId: 'second',
      leaseEpoch: second.leaseEpoch,
    });
    assert.equal(result.drained, 1);
  });
});

describe('Empty-next worker wait deduplication/cancellation and issue_say self-echo suppression', () => {
  it('worker reports without --end -> Master processes report & kills worker -> zero trailing wait.satisfied wakeup', async () => {
    const h = await startTestKernel({ prefix: 'leaf-wait-dedup-' });
    const wakeups: WakeupEvent[] = [];
    h.server.scheduler.onWakeup((ev) => wakeups.push(ev));

    try {
      await h.client.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle', workDir: h.dir },
      });

      const readWait = (id: string) =>
        h.db.raw.prepare(`SELECT status, fired_at FROM actor_waits WHERE id = ?`).get(id) as { status: string; fired_at: number | null };
      const countWaitSatisfied = (refId: string) =>
        (
          h.db.raw
            .prepare(`SELECT COUNT(*) AS c FROM inbox WHERE target_actor_id = 'agent1' AND kind = 'wait.satisfied' AND ref_id = ?`)
            .get(refId) as { c: number }
        ).c;

      const spawnWorkerWithWait = async (id: string, turnId: string, nextHint = '') => {
        await h.client.request({
          op: 'actor.upsert',
          actor: { id, kind: 'worker', name: id, parentId: 'agent1', status: 'running', workDir: h.dir },
        });
        const acq = await h.client.request<{ ok: boolean; leaseEpoch?: number }>({ op: 'turn.acquire', actorId: id, turnId });
        assert.equal(acq.ok, true);
        const wait = await h.client.request<{ id: string; status: string }>({
          op: 'wait.register',
          wait: { actorId: 'agent1', waitKind: 'agent', targetId: id, nextHint },
        });
        assert.equal(wait.status, 'waiting');
        return { leaseEpoch: acq.leaseEpoch, waitId: wait.id };
      };

      const finishWorkerTurn = async (id: string, turnId: string, leaseEpoch: number | undefined, key: string, summary = 'done') => {
        await h.client.request({
          op: 'boundary.commit',
          boundary: {
            actorId: id,
            turnId,
            leaseEpoch,
            idempotencyKey: key,
            actorStatus: 'idle',
            messages: [{ id: `msg-${key}`, role: 'assistant', kind: 'say', summary }],
          },
        });
        await h.client.request({ op: 'turn.release', actorId: id, turnId, leaseEpoch });
      };

      // Sequence A: worker reports -> finishes turn (idle) while Master processes -> Master kills worker
      const seqA = await spawnWorkerWithWait('w-idle-first', 'turn-w-a');
      const reportA = await h.client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: { targetActorId: 'agent1', senderId: 'w-idle-first', kind: 'message', payload: { body: '已完成修复并跑通测试' } },
      });
      assert.equal(readWait(seqA.waitId).status, 'waiting');
      const masterTurnA = await h.client.request<{ ok: boolean; leaseEpoch?: number }>({ op: 'turn.acquire', actorId: 'agent1', turnId: 'turn-master-a' });
      assert.equal(masterTurnA.ok, true);

      await finishWorkerTurn('w-idle-first', 'turn-w-a', seqA.leaseEpoch, 'i4230-w-a-done');
      await waitFor(() => readWait(seqA.waitId).status === 'fired', 2_000);
      assert.equal(countWaitSatisfied('w-idle-first'), 0, 'empty-next idle wait must not enqueue duplicate wait.satisfied after report');

      await h.client.request({ op: 'actor.kill', actorId: 'w-idle-first', reason: 'cleanup' });
      await h.client.request({
        op: 'boundary.commit',
        boundary: {
          actorId: 'agent1',
          turnId: 'turn-master-a',
          leaseEpoch: masterTurnA.leaseEpoch,
          idempotencyKey: 'i4230-master-a-done',
          actorStatus: 'idle',
          drainInboxSeqs: [reportA.inboxSeq],
          messages: [{ id: 'msg-m-a-1', role: 'assistant', kind: 'say', summary: 'cleaned up worker' }],
        },
      });
      await h.client.request({ op: 'turn.release', actorId: 'agent1', turnId: 'turn-master-a', leaseEpoch: masterTurnA.leaseEpoch });
      await sleep(80);
      assert.equal(countWaitSatisfied('w-idle-first'), 0);
      assert.equal(wakeups.filter((w) => w.actorId === 'agent1' && w.reason === 'wait.satisfied' && w.refId === 'w-idle-first').length, 0);

      // Sequence B: worker reports -> Master kills worker BEFORE worker goes idle
      const seqB = await spawnWorkerWithWait('w-kill-first', 'turn-w-b');
      const reportB = await h.client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: { targetActorId: 'agent1', senderId: 'w-kill-first', kind: 'message', payload: { body: '报告完成，可清理' } },
      });
      assert.equal(readWait(seqB.waitId).status, 'waiting');
      const masterTurnB = await h.client.request<{ ok: boolean; leaseEpoch?: number }>({ op: 'turn.acquire', actorId: 'agent1', turnId: 'turn-master-b' });
      assert.equal(masterTurnB.ok, true);

      await h.client.request({ op: 'actor.kill', actorId: 'w-kill-first', reason: 'cleanup' });
      assert.equal(readWait(seqB.waitId).status, 'cancelled', 'killing worker must cancel empty-next agent wait');
      assert.equal(countWaitSatisfied('w-kill-first'), 0);

      await h.client.request({ op: 'turn.release', actorId: 'w-kill-first', turnId: 'turn-w-b', leaseEpoch: seqB.leaseEpoch });
      await h.client.request({
        op: 'boundary.commit',
        boundary: {
          actorId: 'agent1',
          turnId: 'turn-master-b',
          leaseEpoch: masterTurnB.leaseEpoch,
          idempotencyKey: 'i4230-master-b-done',
          actorStatus: 'idle',
          drainInboxSeqs: [reportB.inboxSeq],
          messages: [{ id: 'msg-m-b-1', role: 'assistant', kind: 'say', summary: 'cleaned up worker b' }],
        },
      });
      await h.client.request({ op: 'turn.release', actorId: 'agent1', turnId: 'turn-master-b', leaseEpoch: masterTurnB.leaseEpoch });
      await sleep(80);
      assert.equal(countWaitSatisfied('w-kill-first'), 0);
      assert.equal(wakeups.filter((w) => w.actorId === 'agent1' && w.reason === 'wait.satisfied' && w.refId === 'w-kill-first').length, 0);

      // Sequence C: silent worker enqueues empty-next agent_idle_completed while Master is busy, then Master kills it
      const seqC = await spawnWorkerWithWait('w-race-kill', 'turn-w-c');
      const masterTurnC = await h.client.request<{ ok: boolean; leaseEpoch?: number }>({ op: 'turn.acquire', actorId: 'agent1', turnId: 'turn-master-c' });
      await finishWorkerTurn('w-race-kill', 'turn-w-c', seqC.leaseEpoch, 'i4230-w-c-done', 'silent done');
      await waitFor(() => readWait(seqC.waitId).status === 'fired', 2_000);
      assert.equal(countWaitSatisfied('w-race-kill'), 1);

      await h.client.request({ op: 'actor.kill', actorId: 'w-race-kill', reason: 'cleanup' });
      const undrainedAfterKill = (
        h.db.raw
          .prepare(`SELECT COUNT(*) AS c FROM inbox WHERE target_actor_id = 'agent1' AND kind = 'wait.satisfied' AND ref_id = 'w-race-kill' AND drained_at IS NULL`)
          .get() as { c: number }
      ).c;
      assert.equal(undrainedAfterKill, 0, 'killing worker must drain stale undrained empty-next agent_idle_completed callback');
      await h.client.request({ op: 'turn.release', actorId: 'agent1', turnId: 'turn-master-c', leaseEpoch: masterTurnC.leaseEpoch });

      // Preserved behavior 1: silent worker without posting STILL fires agent_idle_completed
      const seqSilent = await spawnWorkerWithWait('w-silent', 'turn-w-silent');
      await finishWorkerTurn('w-silent', 'turn-w-silent', seqSilent.leaseEpoch, 'i4230-w-silent-done', 'quiet finish');
      await waitFor(() => readWait(seqSilent.waitId).status === 'fired', 2_000);
      const silentSat = h.db.raw
        .prepare(`SELECT payload FROM inbox WHERE target_actor_id = 'agent1' AND kind = 'wait.satisfied' AND ref_id = 'w-silent' AND drained_at IS NULL`)
        .get() as { payload: string } | undefined;
      assert.ok(silentSat);
      assert.equal(JSON.parse(silentSat!.payload).trigger, 'agent_idle_completed');
      assert.ok(wakeups.some((w) => w.actorId === 'agent1' && w.reason === 'wait.satisfied' && w.refId === 'w-silent'));

      // Preserved behavior 2: worker posts without --end, then goes idle WITH non-empty nextHint -> still delivers wait.satisfied
      const seqNext = await spawnWorkerWithWait('w-with-next', 'turn-w-next', '执行合并与验收');
      await h.client.request({
        op: 'inbox.post',
        message: { targetActorId: 'agent1', senderId: 'w-with-next', kind: 'message', payload: { body: '阶段进展汇报' } },
      });
      await finishWorkerTurn('w-with-next', 'turn-w-next', seqNext.leaseEpoch, 'i4230-w-next-done');
      await waitFor(() => readWait(seqNext.waitId).status === 'fired', 2_000);
      const nextSat = h.db.raw
        .prepare(`SELECT payload FROM inbox WHERE target_actor_id = 'agent1' AND kind = 'wait.satisfied' AND ref_id = 'w-with-next'`)
        .get() as { payload: string } | undefined;
      assert.ok(nextSat);
      const nextSatPayload = JSON.parse(nextSat!.payload) as Record<string, unknown>;
      assert.equal(nextSatPayload.trigger, 'agent_idle_completed');
      assert.equal(nextSatPayload.next, '执行合并与验收');
    } finally {
      await h.cleanup();
    }
  });

  it('self-targeted issue_say persists issue comment with zero pending self-echo or wakeup while cross-actor/user delivery stays intact', async () => {
    const h = await startTestKernel({ prefix: 'leaf-self-echo-' });
    const wakeups: WakeupEvent[] = [];
    h.server.scheduler.onWakeup((ev) => wakeups.push(ev));

    try {
      await h.client.request({ op: 'actor.upsert', actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle', workDir: h.dir } });
      await h.client.request({ op: 'actor.upsert', actor: { id: 'worker-1', kind: 'worker', name: 'worker-1', parentId: 'agent1', status: 'idle', workDir: h.dir } });

      const created = await h.client.request<{ id: string }>({
        op: 'issue.create',
        callerActorId: 'agent1',
        issue: { title: 'Master self-tracked issue', assigneeId: 'agent1' },
      });
      const issueId = created.id;
      const beforeUpdatedAt = (h.db.raw.prepare(`SELECT updated_at FROM issues WHERE id = ?`).get(issueId) as { updated_at: number }).updated_at;
      await sleep(10);

      const selfPost1 = await h.client.request<{ inboxSeq: number; targetActorId: string }>({
        op: 'inbox.post',
        callerActorId: 'agent1',
        message: {
          targetActorId: 'agent1',
          senderId: 'agent1',
          kind: 'issue_say',
          refId: issueId,
          readUrgency: 'now',
          ownerSignal: 'quiet',
          payload: { issueId, text: '自记进展第一条', from: 'agent1' },
        },
      });
      assert.equal(selfPost1.targetActorId, 'agent1');

      const selfPost2 = await h.client.request<{ inboxSeq: number; targetActorId: string }>({
        op: 'inbox.post',
        callerActorId: 'agent1',
        message: {
          targetActorId: 'root',
          senderId: 'agent1',
          kind: 'issue_say',
          refId: issueId,
          readUrgency: 'now',
          ownerSignal: 'quiet',
          payload: { issueId, text: '自记进展第二条（root 别名）', from: 'agent1' },
        },
      });
      assert.equal(selfPost2.targetActorId, 'agent1');

      await sleep(50);
      assert.equal((h.db.raw.prepare(`SELECT seq FROM inbox WHERE target_actor_id = 'agent1' AND drained_at IS NULL`).all() as Array<{ seq: number }>).length, 0);
      assert.equal(wakeups.filter((w) => w.actorId === 'agent1').length, 0);

      const detail = await h.client.request<{
        id: string;
        updated_at: number;
        replies: Array<{ seq: number; from: string; to: string; kind: string; text: string }>;
      }>({ op: 'issue.show', callerActorId: 'agent1', issueId, commentsLimit: 10 });
      assert.ok(detail.updated_at > beforeUpdatedAt);
      assert.deepEqual(
        detail.replies.map((r) => ({ seq: r.seq, from: r.from, to: r.to, text: r.text })),
        [
          { seq: selfPost1.inboxSeq, from: 'agent1', to: 'agent1', text: '自记进展第一条' },
          { seq: selfPost2.inboxSeq, from: 'agent1', to: 'agent1', text: '自记进展第二条（root 别名）' },
        ],
      );

      const workerPost = await h.client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        callerActorId: 'worker-1',
        message: { targetActorId: 'agent1', senderId: 'worker-1', kind: 'issue_say', refId: issueId, readUrgency: 'now', payload: { issueId, text: 'worker 同步新发现', from: 'worker-1' } },
      });
      const workerPending = h.db.raw.prepare(`SELECT seq, drained_at, read_urgency FROM inbox WHERE seq = ?`).get(workerPost.inboxSeq) as { drained_at: number | null; read_urgency: string };
      assert.equal(workerPending.drained_at, null);
      assert.equal(workerPending.read_urgency, 'now');
      assert.ok(wakeups.some((w) => w.actorId === 'agent1' && w.inboxSeq === workerPost.inboxSeq));

      const handoffWorker = await h.client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        callerActorId: 'agent1',
        message: { targetActorId: 'worker-1', senderId: 'agent1', kind: 'issue_say', refId: issueId, readUrgency: 'now', payload: { issueId, text: '交接给 worker-1 处理', from: 'agent1' } },
      });
      assert.equal((h.db.raw.prepare(`SELECT drained_at FROM inbox WHERE seq = ?`).get(handoffWorker.inboxSeq) as { drained_at: number | null }).drained_at, null);
      assert.ok(wakeups.some((w) => w.actorId === 'worker-1' && w.inboxSeq === handoffWorker.inboxSeq));

      const userPost = await h.client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        callerActorId: 'agent1',
        message: { targetActorId: 'user', senderId: 'agent1', kind: 'issue_say', refId: issueId, readUrgency: 'now', ownerSignal: 'notify', payload: { issueId, text: '向 Owner 汇报结果', from: 'agent1' } },
      });
      const userRow = h.db.raw.prepare(`SELECT target_actor_id, drained_at, console_seen_at FROM inbox WHERE seq = ?`).get(userPost.inboxSeq) as { target_actor_id: string; drained_at: number | null; console_seen_at: number | null };
      assert.equal(userRow.target_actor_id, 'user');
      assert.equal(userRow.drained_at, null);
      assert.equal(userRow.console_seen_at, null);

      const futureAt = Date.now() + 60_000;
      const futureSelf = await h.client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        callerActorId: 'agent1',
        message: { targetActorId: 'agent1', senderId: 'agent1', kind: 'issue_say', refId: issueId, readUrgency: 'now', deliverAt: futureAt, payload: { issueId, text: '稍后定时复查', from: 'agent1' } },
      });
      const futureRow = h.db.raw.prepare(`SELECT drained_at, deliver_at FROM inbox WHERE seq = ?`).get(futureSelf.inboxSeq) as { drained_at: number | null; deliver_at: number };
      assert.equal(futureRow.drained_at, null);
      assert.equal(futureRow.deliver_at, futureAt);
    } finally {
      await h.cleanup();
    }
  });
});

{
  function makeServer() {
    const db = openKernelDb(':memory:');
    const server = new KernelServer(db, {
      socketPath: ':memory:',
      groupCommitMs: 1,
      idleSweepIntervalMs: 0,
    });
    return { db, server };
  }

  describe('R71 #2: wait on deleted/missing issue must not hang or block idle_sweep', () => {
    it('immediately fires wait.register on a hard-deleted issue and keeps idle_sweep unblocked for independent ready issues', async () => {
      const { db, server } = makeServer();
      seedAutopilot(db.raw);
      try {
        await server.handleRequest({
          op: 'actor.upsert',
          actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle' },
        });
        await server.handleRequest({
          op: 'issue.create',
          issue: { id: 'I1', num: 1, title: 'Deleted issue', assigneeId: 'agent1' },
        });
        await server.handleRequest({
          op: 'issue.create',
          issue: { id: 'I2', num: 2, title: 'Independent ready issue', assigneeId: 'agent1' },
        });

        const deleted = await server.handleRequest<boolean>({
          op: 'history.delete',
          target: {
            kind: 'issue',
            key: 'I1',
            workspace: ':memory:',
            confirm: true,
          },
        });
        assert.equal(deleted, true);

        const waitRes = await server.handleRequest<{ id: string; status: string; seq: number }>({
          op: 'wait.register',
          wait: {
            actorId: 'agent1',
            waitKind: 'issue',
            targetId: 'I1',
            nextHint: 'check deleted issue',
          },
        });
        assert.equal(waitRes.status, 'fired');

        const waitRow = db.raw
          .prepare(`SELECT status, fired_at FROM actor_waits WHERE id = ?`)
          .get(waitRes.id) as { status: string; fired_at: number | null } | undefined;
        assert.equal(waitRow?.status, 'fired');
        assert.ok((waitRow?.fired_at ?? 0) > 0);

        const satMsg = db.raw
          .prepare(`SELECT seq, payload FROM inbox WHERE target_actor_id = 'agent1' AND kind = 'wait.satisfied'`)
          .get() as { seq: number; payload: string } | undefined;
        assert.ok(satMsg, 'wait.satisfied inbox message must be delivered for missing issue');
        const satPayload = JSON.parse(satMsg.payload) as {
          trigger?: string;
          waitKind?: string;
          targetId?: string;
          next?: string;
        };
        assert.equal(satPayload.trigger, 'issue_missing');
        assert.equal(satPayload.waitKind, 'issue');
        assert.equal(satPayload.targetId, 'I1');
        assert.equal(satPayload.next, 'check deleted issue');

        // Drain wait.satisfied so root is quiescent idle again, then verify I2 triggers idle_sweep.
        await server.handleRequest({ op: 'inbox.drain', seqs: [satMsg.seq] });

        const sweep = await server.timers.sweepIdleProjects();
        assert.equal(sweep.swept, 1);
        assert.deepEqual(sweep.wokenProjects, ['agent1']);

        const sweepMsg = db.raw
          .prepare(`SELECT payload FROM inbox WHERE target_actor_id = 'agent1' AND kind = 'idle_sweep'`)
          .get() as { payload: string } | undefined;
        assert.ok(sweepMsg, 'idle_sweep reminder must be delivered for I2');
        const sweepPayload = JSON.parse(sweepMsg.payload) as { readyIssueIds?: string[] };
        assert.deepEqual(sweepPayload.readyIssueIds, ['I2']);
      } finally {
        await server.close();
        db.close();
      }
    });

    it('ignores orphaned missing-issue wait rows in idle_sweep and satisfies them on restart hydration, while keeping live issue waits active', async () => {
      const { db, server } = makeServer();
      seedAutopilot(db.raw);
      let restartedServer: KernelServer | null = null;
      try {
        const now = Date.now();
        await server.handleRequest({
          op: 'actor.upsert',
          actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle' },
        });
        await server.handleRequest({
          op: 'issue.create',
          issue: { id: 'I2', num: 2, title: 'Independent ready issue', assigneeId: 'agent1' },
        });
        await server.handleRequest({
          op: 'issue.create',
          issue: { id: 'I3', num: 3, title: 'Closed issue', status: 'done', assigneeId: 'agent1' },
        });

        // Inject an orphaned waiting row for a deleted issue (and a null-target issue wait).
        db.raw
          .prepare(
            `INSERT INTO actor_waits (id, actor_id, wait_kind, target_id, until_at, next_hint, status, created_at, fired_at)
             VALUES ('w-orphan-deleted', 'agent1', 'issue', 'I1', NULL, 'recover deleted', 'waiting', ?, NULL)`,
          )
          .run(now);
        db.raw
          .prepare(
            `INSERT INTO actor_waits (id, actor_id, wait_kind, target_id, until_at, next_hint, status, created_at, fired_at)
             VALUES ('w-orphan-null', 'agent1', 'issue', NULL, NULL, '', 'waiting', ?, NULL)`,
          )
          .run(now);

        // Even before restart hydration, idle_sweep must not be blocked by orphaned issue waits.
        const sweep = await server.timers.sweepIdleProjects(now + 1000);
        assert.equal(sweep.swept, 1);
        assert.deepEqual(sweep.wokenProjects, ['agent1']);

        // Drain idle_sweep before simulating restart hydration.
        db.raw.prepare(`UPDATE inbox SET drained_at = ? WHERE target_actor_id = 'agent1' AND drained_at IS NULL`).run(now + 1000);

        // Simulate restart: hydrateWaits must fire both orphaned issue waits with issue_missing_on_restart.
        await server.close();
        restartedServer = new KernelServer(db, {
          socketPath: ':memory:',
          groupCommitMs: 1,
          idleSweepIntervalMs: 0,
        });
        restartedServer.timers.start(now + 2000);

        await waitFor(() => {
          const rows = db.raw
            .prepare(`SELECT id, status FROM actor_waits WHERE id IN ('w-orphan-deleted', 'w-orphan-null')`)
            .all() as Array<{ id: string; status: string }>;
          return rows.length === 2 && rows.every((r) => r.status === 'fired');
        }, 2000);

        const restartMsgs = db.raw
          .prepare(
            `SELECT payload FROM inbox WHERE target_actor_id = 'agent1' AND kind = 'wait.satisfied' ORDER BY seq ASC`,
          )
          .all() as Array<{ payload: string }>;
        assert.equal(restartMsgs.length, 2);
        const triggers = restartMsgs.map((m) => (JSON.parse(m.payload) as { trigger?: string }).trigger);
        assert.deepEqual(triggers, ['issue_missing_on_restart', 'issue_missing_on_restart']);

        // Closed existing issue still fires with issue_already_closed.
        const closedWait = await restartedServer.handleRequest<{ id: string; status: string }>({
          op: 'wait.register',
          wait: { actorId: 'agent1', waitKind: 'issue', targetId: 'I3', nextHint: 'already done' },
        });
        assert.equal(closedWait.status, 'fired');
        const closedMsg = db.raw
          .prepare(`SELECT payload FROM inbox WHERE target_actor_id = 'agent1' AND kind = 'wait.satisfied' ORDER BY seq DESC LIMIT 1`)
          .get() as { payload: string } | undefined;
        assert.equal((JSON.parse(closedMsg!.payload) as { trigger?: string }).trigger, 'issue_already_closed');

        // Drain all wait.satisfied messages, then register a wait on live open issue I2 -> must remain waiting and block idle_sweep.
        db.raw.prepare(`UPDATE inbox SET drained_at = ? WHERE target_actor_id = 'agent1' AND drained_at IS NULL`).run(now + 3000);
        const liveWait = await restartedServer.handleRequest<{ id: string; status: string }>({
          op: 'wait.register',
          wait: { actorId: 'agent1', waitKind: 'issue', targetId: 'I2', nextHint: 'wait for live I2' },
        });
        assert.equal(liveWait.status, 'waiting');

        const blockedSweep = await restartedServer.timers.sweepIdleProjects(now + 4000);
        assert.equal(blockedSweep.swept, 0);
        assert.deepEqual(blockedSweep.wokenProjects, []);
      } finally {
        if (restartedServer) await restartedServer.close();
        else await server.close();
        db.close();
      }
    });
  });
}

{
  function makeServer() {
    const db = openKernelDb(':memory:');
    const server = new KernelServer(db, {
      socketPath: ':memory:',
      groupCommitMs: 1,
      idleSweepIntervalMs: 0,
    });
    return { db, server };
  }

  describe('R81 P1: wait target syntax validation and actor existence enforcement', () => {
    it('validateWaitTargetId and parseWaitSpec reject malformed, multi-line, comma-joined, whitespace, and sentinel targets', () => {
      const malformedTargets = [
        '',
        '   ',
        'del-sim-c9e35df6\n[slots: 10/30 | ready_todo: 0]',
        'del-sim-41a4dda2\nnote: worktree scope=. (7 active worktrees)\n[slots: 7/30 | ready_todo: 0]',
        'del-sim-123\r\nextra',
        'del-sim-123 extra-token',
        'del-a,del-b',
        'del-a\tbad',
        'undefined',
        'Undefined',
        'null',
        'NaN',
        'del-bad\x00id',
      ];

      for (const bad of malformedTargets) {
        assert.throws(
          () => validateWaitTargetId('agent', bad),
          (err: unknown) => (err as { code?: string })?.code === 'INVALID_ARGUMENT',
          `validateWaitTargetId(agent) must reject ${JSON.stringify(bad)}`,
        );
        assert.throws(
          () => validateWaitTargetId('issue', bad),
          (err: unknown) => (err as { code?: string })?.code === 'INVALID_ARGUMENT',
          `validateWaitTargetId(issue) must reject ${JSON.stringify(bad)}`,
        );
        assert.throws(
          () => parseWaitSpec(`agent:${bad}`),
          (err: unknown) => (err as { code?: string })?.code === 'INVALID_ARGUMENT',
          `parseWaitSpec(agent:${JSON.stringify(bad)}) must reject`,
        );
        assert.throws(
          () => parseWaitSpec(`issue:${bad}`),
          (err: unknown) => (err as { code?: string })?.code === 'INVALID_ARGUMENT',
          `parseWaitSpec(issue:${JSON.stringify(bad)}) must reject`,
        );
      }

      assert.equal(validateWaitTargetId('agent', '  del-sim-1234abcd  '), 'del-sim-1234abcd');
      assert.deepEqual(parseWaitSpec('agent:del-sim-1234abcd'), {
        waitKind: 'agent',
        targetId: 'del-sim-1234abcd',
        untilAt: null,
      });
      assert.deepEqual(parseWaitSpec('issue:I4349'), {
        waitKind: 'issue',
        targetId: 'I4349',
        untilAt: null,
      });
      assert.deepEqual(parseWaitSpec('owner'), {
        waitKind: 'owner',
        targetId: 'user',
        untilAt: null,
      });
      const until = parseWaitSpec('until:10m', 1_700_000_000_000);
      assert.equal(until.waitKind, 'until');
      assert.equal(until.untilAt, 1_700_000_600_000);
    });

    it('execRegisterWait rejects malformed and non-existent agent/bg/alias targets with zero DB writes and zero fake wakeups, while allowing real worker actors', async () => {
      const { db, server } = makeServer();
      try {
        await server.handleRequest({
          op: 'actor.upsert',
          actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle' },
        });
        await server.handleRequest({
          op: 'actor.upsert',
          actor: { id: 'del-sim-live1', kind: 'worker', name: 'console-v3-opus', parentId: 'agent1', status: 'running' },
        });
        await server.handleRequest({
          op: 'actor.upsert',
          actor: { id: 'del-model-live2', kind: 'worker', name: 'build-watch', parentId: 'agent1', status: 'running' },
        });

        const malformedCases = [
          '',
          '   ',
          'del-sim-live1\n[slots: 10/30 | ready_todo: 0]',
          'del-sim-live1\nnote: worktree scope=. (2 active worktrees)',
          'del-sim-live1,del-model-live2',
          'undefined',
          'null',
        ];
        for (const targetId of malformedCases) {
          await assert.rejects(
            () =>
              server.handleRequest({
                op: 'wait.register',
                wait: { actorId: 'agent1', waitKind: 'agent', targetId, nextHint: 'should fail' },
              }),
            (err: unknown) => (err as { code?: string })?.code === 'INVALID_ARGUMENT',
            `wait.register must reject malformed targetId=${JSON.stringify(targetId)} with INVALID_ARGUMENT`,
          );
        }

        const missingCases = [
          { targetId: 'console-v3-opus', pattern: /does not exist/i },
          { targetId: 'del-sim-nonexistent', pattern: /does not exist/i },
          { targetId: 'cmd-nonexistent', pattern: /does not exist/i },
          { targetId: 'bg-abc12345', pattern: /ctx wait extend bg-abc12345/i },
        ];
        for (const { targetId, pattern } of missingCases) {
          await assert.rejects(
            () =>
              server.handleRequest({
                op: 'wait.register',
                wait: { actorId: 'agent1', waitKind: 'agent', targetId, nextHint: 'should fail' },
              }),
            (err: unknown) => {
              assert.equal((err as { code?: string })?.code, 'NOT_FOUND');
              assert.match(String((err as Error)?.message ?? err), pattern);
              return true;
            },
            `wait.register must reject missing targetId=${JSON.stringify(targetId)} with NOT_FOUND`,
          );
        }

        const waitCountAfterRejects = (
          db.raw.prepare(`SELECT COUNT(*) AS c FROM actor_waits`).get() as { c: number }
        ).c;
        assert.equal(waitCountAfterRejects, 0, 'rejected waits must not create any actor_waits rows');

        const inboxCountAfterRejects = (
          db.raw.prepare(`SELECT COUNT(*) AS c FROM inbox WHERE kind = 'wait.satisfied'`).get() as { c: number }
        ).c;
        assert.equal(inboxCountAfterRejects, 0, 'rejected waits must not deliver any fake wait.satisfied wakeup');

        // Valid existing worker actors succeed cleanly and stay waiting.
        const wWorker = await server.handleRequest<{ id: string; status: string }>({
          op: 'wait.register',
          wait: { actorId: 'agent1', waitKind: 'agent', targetId: 'del-sim-live1', nextHint: 'merge worker' },
        });
        assert.equal(wWorker.status, 'waiting');

        const wWorker2 = await server.handleRequest<{ id: string; status: string }>({
          op: 'wait.register',
          wait: { actorId: 'agent1', waitKind: 'agent', targetId: 'del-model-live2', nextHint: 'check build' },
        });
        assert.equal(wWorker2.status, 'waiting');
      } finally {
        await server.close();
        db.close();
      }
    });
  });
}

{
  // Take the committed image before closing the client can trigger disconnect recovery.
  async function restartSnapshot(t: TestContext, kernel: TestKernelHandle, beforeOpen?: (db: DatabaseSync) => void) {
    const dir = makeTmpDir('r94-restart-');
    const dbPath = path.join(dir, 'state.db');
    kernel.db.raw.prepare('VACUUM INTO ?').run(dbPath);
    if (beforeOpen) {
      const snapshot = new DatabaseSync(dbPath);
      try { beforeOpen(snapshot); } finally { snapshot.close(); }
    }
    const next = await startTestKernel({ dir, serverOptions: { env: { LEAF_RELEASE_SHA: 'new' } } });
    t.after(async () => {
      await next.cleanup();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    return next;
  }

  it('main chat Stop preserves a claimed completion with the only wait hint, a system wake and later steering', async t => {
    const k = await startTestKernel({ seed: db => seedRootActor(db, 'root') });
    t.after(k.cleanup);
    const { client, db } = k;
    await client.request({ op: 'actor.upsert', actor: { id: 'child', kind: 'worker', name: 'child', parentId: 'root' } });
    const child = await client.request<{ leaseEpoch: number }>({ op: 'turn.acquire', actorId: 'child', turnId: 'work' });
    const wait = await client.request<{ id: string; status: string }>({
      op: 'wait.register', wait: { actorId: 'root', waitKind: 'agent', targetId: 'child', nextHint: 'verify batch 42' },
    });
    assert.equal(wait.status, 'waiting');
    const post = async (senderId: string, kind: string, payload: object, readUrgency = 'normal') =>
      (await client.request<{ inboxSeq: number }>({
        op: 'inbox.post', message: { targetActorId: 'root', senderId, kind, payload, readUrgency },
      })).inboxSeq;
    const report = await post('child', 'message', { text: 'done', end: true }, 'soon');
    await client.request({ op: 'turn.release', actorId: 'child', turnId: 'work', leaseEpoch: child.leaseEpoch });
    assert.equal(db.raw.prepare('SELECT status FROM actor_waits WHERE id = ?').get(wait.id)?.status, 'fired');
    const wake = await post('harness', 'alert', { text: 'check' });
    const passive = await post('user', 'user_message', { text: 'copy', cc: true }, 'next');
    const chat = await post('user', 'user_message', { text: 'write a poem' });
    const claim = await client.request<{ claimedInboxSeqs: number[] }>({ op: 'turn.acquire', actorId: 'root', turnId: 'mix' });
    assert.deepEqual(claim.claimedInboxSeqs, [report, wake, passive, chat]);
    const steering = await post('user', 'user_message', { text: 'new topic' });
    const interrupts: unknown[] = [];
    client.onNotify(n => {
      if (n.event === 'interrupt' && n.reason === 'owner_stop') {
        interrupts.push((n.payload as { cancelledInboxSeqs: number[] }).cancelledInboxSeqs);
      }
    });
    const stop = await client.request<{ interrupted: boolean }>({
      op: 'actor.interrupt', actorId: 'root', reason: 'owner_stop', cancelPending: { issueId: null },
    });
    assert.equal(stop.interrupted, true);
    assert.deepEqual(interrupts, [[chat]]);
    const restarted = await restartSnapshot(t, k);
    const next = await restarted.client.request<{ claimedInboxSeqs: number[] }>({ op: 'turn.acquire', actorId: 'root', turnId: 'resume' });
    assert.deepEqual(next.claimedInboxSeqs, [report, wake, passive, steering]);
    const row = restarted.db.raw.prepare('SELECT payload FROM inbox WHERE seq = ?').get(report);
    assert.equal(JSON.parse(String(row?.payload)).waitNext, 'verify batch 42');
    assert.equal(restarted.db.raw.prepare('SELECT * FROM release_turn_outcomes').get(), undefined);
  });

  it('until wait survives repeated SQLite writer timeouts and fires once without a restart', async t => {
    const k = await startTestKernel({ seed: db => seedRootActor(db, 'root') });
    t.after(k.cleanup);
    const locker = new DatabaseSync(k.dbPath);
    k.db.raw.exec('PRAGMA busy_timeout = 10');
    const metrics = () => k.server.timers.getMetrics();
    const status = () => k.db.raw.prepare("SELECT status FROM actor_waits WHERE id = 'retry'").get()?.status;
    try {
      await k.client.request({ op: 'wait.register', wait: {
        id: 'retry', actorId: 'root', waitKind: 'until', untilAt: Date.now() + 200, nextHint: 'resume-check',
      } });
      locker.exec('BEGIN IMMEDIATE');
      await waitFor(() => metrics().backgroundErrorCounts.trigger_until_wait >= 1);
      assert.equal(status(), 'waiting');
      assert.equal(metrics().armedWaitTimers, 1);
      await waitFor(() => metrics().backgroundErrorCounts.trigger_until_wait >= 2);
      locker.exec('ROLLBACK');
    } finally {
      locker.close();
    }
    await waitFor(() => status() === 'fired');
    const rows = k.db.raw.prepare("SELECT payload FROM inbox WHERE kind = 'wait.satisfied'").all();
    assert.equal(rows.length, 1);
    assert.equal(JSON.parse(String(rows[0]?.payload)).next, 'resume-check');
    assert.equal(metrics().armedWaitTimers, 0);
    assert.equal(metrics().totalWaitWakeups, 1);
  });

  it('restart attributes live leases to their acquiring release and ignores a stopped turn awaiting release', async t => {
    const k = await startTestKernel({ seed: db => seedRootActor(db, 'root'), serverOptions: { env: { LEAF_RELEASE_SHA: 'old' } } });
    t.after(k.cleanup);
    for (const id of ['root', 'worker', 'stopped']) {
      if (id !== 'root') await k.client.request({ op: 'actor.upsert', actor: { id, name: id, kind: 'worker' } });
      await k.client.request({ op: 'inbox.post', message: { targetActorId: id, senderId: 'user', kind: 'user_message', payload: { text: id } } });
      await k.client.request({ op: 'turn.acquire', actorId: id, turnId: 'turn-' + id });
    }
    await k.client.request({ op: 'actor.interrupt', actorId: 'stopped', reason: 'owner_stop', cancelPending: { issueId: null } });
    assert.equal(k.db.raw.prepare("SELECT status FROM turn_attempts WHERE actor_id = 'stopped'").get()?.status, 'released');
    const restarted = await restartSnapshot(t, k);
    const query = (releaseSha: string) => restarted.client.request<{
      rows: { actorId: string; turnId: string; startedAt: number; outcomeClass: string; failureKind: string }[];
      summary: { coordinatorLocalFaults: number; distinctWorkerLocalFaults: number };
    }>({ op: 'release.query_turn_outcomes', query: { releaseSha } });
    assert.deepEqual((await query('new')).rows, []);
    const old = await query('old');
    assert.equal(old.summary.coordinatorLocalFaults, 0);
    assert.equal(old.summary.distinctWorkerLocalFaults, 0);
    assert.deepEqual(old.rows.map(r => r.turnId).sort(), ['turn-root', 'turn-worker']);
    for (const row of old.rows) {
      assert.equal(row.outcomeClass, 'user_abort');
      assert.equal(row.failureKind, 'cancelled');
      assert.equal(row.startedAt, k.db.raw.prepare('SELECT started_at FROM turn_attempts WHERE actor_id = ?').get(row.actorId)?.started_at);
    }
    const again = await restartSnapshot(t, restarted);
    assert.equal(again.db.raw.prepare('SELECT COUNT(*) AS n FROM release_turn_outcomes').get()?.n, 2);
  });

  it('remote Stop leaves a passive child report untouched even when the snapshot contains only that report', async t => {
    const k = await startTestKernel({ seed: db => seedRootActor(db, 'root') });
    t.after(k.cleanup);
    const report = await k.client.request<{ inboxSeq: number }>({ op: 'inbox.post',
      message: { targetActorId: 'root', senderId: 'child', kind: 'message', readUrgency: 'next', payload: { text: 'done', end: true } },
    });
    const stop = await k.client.request({
      op: 'actor.interrupt', actorId: 'root', reason: 'owner_stop',
      cancelPending: { issueId: null, remoteTurn: { turnId: 'remote', inboxSeqs: [report.inboxSeq] } },
    });
    assert.deepEqual(stop, { interrupted: false, reason: 'no_active_turn' });
    assert.equal(k.db.raw.prepare('SELECT drained_at FROM inbox WHERE seq = ?').get(report.inboxSeq)?.drained_at, null);
  });

  for (const first of ['runner', 'recovery'] as const) {
    it(`records one outcome and settles the claim when ${first} writes the turn outcome first`, async t => {
      const k = await startTestKernel({ seed: db => seedRootActor(db, 'root'), serverOptions: { env: { LEAF_RELEASE_SHA: 'old' } } });
      t.after(k.cleanup);
      const msg = await k.client.request<{ inboxSeq: number }>({ op: 'inbox.post',
        message: { targetActorId: 'root', senderId: 'user', kind: 'user_message', payload: { text: 'retry' } },
      });
      const turn = { actorId: 'root', turnId: 'crash' };
      const claim = await k.client.request<{ claimedInboxSeqs: number[] }>({ op: 'turn.acquire', ...turn });
      assert.deepEqual(claim.claimedInboxSeqs, [msg.inboxSeq]);
      const report = (kernel: TestKernelHandle) => kernel.client.request<{ id: number; releaseSha: string; settledAt: number }>({
        op: 'release.record_turn_outcome',
        outcome: { ...turn, outcomeClass: 'local_fault', failureKind: 'unknown' },
      });
      const receipt = first === 'runner' ? await report(k) : undefined;
      const restarted = await restartSnapshot(t, k);
      // A late report without an explicit version would otherwise be attributed to the new kernel.
      const result = receipt ?? await report(restarted);
      const { rows, summary } = await restarted.client.request<{
        rows: { id: number; releaseSha: string; settledAt: number; failureKind: string }[];
        summary: { coordinatorLocalFaults: number };
      }>({ op: 'release.query_turn_outcomes', query: { actorId: 'root' } });
      assert.equal(summary.coordinatorLocalFaults, first === 'runner' ? 1 : 0);
      assert.equal(rows.length, 1);
      assert.equal(rows[0].failureKind, first === 'runner' ? 'unknown' : 'cancelled');
      assert.equal(rows[0].releaseSha, 'old');
      assert.deepEqual(result, { id: rows[0].id, releaseSha: 'old', settledAt: rows[0].settledAt });
      for (const table of ['turn_attempts', 'turn_attempt_inbox']) {
        assert.equal(restarted.db.raw.prepare(`SELECT status FROM ${table} WHERE actor_id = 'root'`).get()?.status, 'interrupted');
      }
      const retry = await restarted.client.request<{ claimedInboxSeqs: number[] }>({ op: 'turn.acquire', actorId: 'root', turnId: 'retry' });
      assert.deepEqual(retry.claimedInboxSeqs, [msg.inboxSeq]);
    });
  }

  it('an aborted wait delivery rolls back and retires the timer even if the constraint text mentions a lock', async t => {
    const k = await startTestKernel({ seed: db => seedRootActor(db, 'root') });
    t.after(k.cleanup);
    k.db.raw.exec(`CREATE TRIGGER reject_wait BEFORE INSERT ON inbox WHEN NEW.kind = 'wait.satisfied'
      BEGIN SELECT RAISE(ABORT, 'database is locked'); END`);
    await k.client.request({ op: 'wait.register', wait: {
      id: 'abort', actorId: 'root', waitKind: 'until', untilAt: Date.now() + 200,
    } });
    const metrics = () => k.server.timers.getMetrics();
    await waitFor(() => metrics().backgroundErrorCounts.trigger_until_wait >= 1);
    assert.equal(metrics().armedWaitTimers, 0);
    assert.equal(metrics().backgroundErrorCounts.trigger_until_wait, 1);
    assert.equal(metrics().totalWaitWakeups, 0);
    assert.equal(k.db.raw.prepare("SELECT status FROM actor_waits WHERE id = 'abort'").get()?.status, 'waiting');
    assert.equal(k.db.raw.prepare("SELECT 1 FROM inbox WHERE kind = 'wait.satisfied'").get(), undefined);
  });

  it('deduplicates concurrent reports only for the same actor and nonempty turn ID', async t => {
    const k = await startTestKernel();
    t.after(k.cleanup);
    const record = (actorId: string, turnId?: string) => k.client.request<{ id: number }>({
      op: 'release.record_turn_outcome', outcome: { actorId, turnId, outcomeClass: 'ok' },
    });
    const [first, replay, sibling, anonymous, another] = await Promise.all([
      record('root', 'same'), record('root', 'same'), record('child', 'same'), record('root'), record('root'),
    ]);
    assert.deepEqual(replay, first);
    assert.equal(new Set([first.id, sibling.id, anonymous.id, another.id]).size, 4);
  });
}

describe('messages arriving during a worker turn', () => {
  async function startWorker(t: TestContext) {
    const k = await startTestKernel({ seed: db => seedRootActor(db, 'agent1'), serverOptions: { groupCommitMs: 1 } });
    t.after(k.cleanup);
    const { client, db, server } = k;
    await client.request({ op: 'actor.upsert', actor: { id: 'child', name: 'child', kind: 'worker', parentId: 'agent1', status: 'idle' } });
    const post = async (body: string, readUrgency: 'now' | 'soon' = 'now', deliverAt?: number, senderId = 'agent1', noInterrupt = false) =>
      (await client.request<{ inboxSeq: number }>({
        op: 'inbox.post', message: { targetActorId: 'child', senderId, kind: 'message', payload: { body, ...(noInterrupt ? { noInterrupt: true } : {}) }, readUrgency, deliverAt },
      })).inboxSeq;
    const row = (seq: number) => db.raw.prepare('SELECT drained_at, payload FROM inbox WHERE seq = ?').get(seq)!;
    const report = async () => {
      const { inboxSeq } = await client.request<{ inboxSeq: number }>({
        op: 'inbox.post', message: { targetActorId: 'agent1', senderId: 'child', kind: 'message', payload: { body: 'done', end: true } },
      });
      return JSON.parse(String(row(inboxSeq).payload)).body;
    };
    const acquire = async (turnId: string, expected: number[]) => {
      const turn = { actorId: 'child', turnId };
      const { leaseEpoch, claimedInboxSeqs } = await client.request<{ leaseEpoch: number; claimedInboxSeqs: number[] }>({
        op: 'turn.acquire', ...turn,
      });
      assert.deepEqual(claimedInboxSeqs, expected);
      return async () => {
        const result = await client.request<{ drained: number }>({
          op: 'boundary.commit', boundary: { ...turn, leaseEpoch, actorStatus: 'idle', drainInboxSeqs: claimedInboxSeqs,
            turnAttemptSettlement: { status: 'completed' } },
        });
        assert.equal(result.drained, expected.length);
        await client.request({ op: 'turn.release', ...turn, leaseEpoch });
      };
    };
    const initial = await post('plan');
    const finish = await acquire('first', [initial]);
    return { client, db, server, post, row, report, acquire, initial, finish };
  }

  it('releases and reclaims only the new input, without flagging claimed or future messages', async t => {
    const { server, post, row, report, acquire, initial, finish } = await startWorker(t);
    const wakeups: WakeupEvent[] = [];
    server.scheduler.onWakeup(event => wakeups.push(event));
    await post('later', 'now', Date.now() + 60_000);
    const correction = await post('local only');
    const firstReport = await report();
    await finish();
    assert.ok(row(initial).drained_at);
    assert.equal(row(correction).drained_at, null);
    assert.ok(wakeups.some(e => e.actorId === 'child' && e.reason === 'turn_released_pending_inbox'));
    const finishNext = await acquire('second', [correction]);
    assert.equal(await report(), 'done');
    await finishNext();
    assert.ok(row(correction).drained_at);
    assert.deepEqual(firstReport.match(/inbox:\d+/g), [`inbox:${correction}`]);
    assert.ok(firstReport.endsWith('done'));
  });

  it('claims multiple quiet follow-ups for the same route as one released-turn batch', async t => {
    const { post, acquire, finish } = await startWorker(t);
    const first = await post('first queued', 'now', undefined, 'agent1', true);
    const second = await post('second queued', 'now', undefined, 'agent1', true);
    await finish();
    const finishNext = await acquire('coalesced', [first, second]);
    await finishNext();
  });

  for (const active of [true, false]) {
    it(`returns an unread receipt once when killed ${active ? 'during the turn' : 'after completion before soon wakes'}`, async t => {
      const { client, db, post, row, finish } = await startWorker(t);
      await post('scheduled', 'now', Date.now() + 60_000);
      const [correction, followUp] = await Promise.all([
        post('local only', 'soon'), post('no paid builds', 'soon', undefined, 'root'),
      ]);
      if (!active) await finish();
      assert.equal(row(correction).drained_at, null);
      for (let i = 0; i < 2; i++) await client.request({ op: 'actor.kill', actorId: 'child', reason: 'cleanup' });
      const receipts = db.raw.prepare("SELECT payload, read_urgency FROM inbox WHERE target_actor_id = 'agent1' AND sender_id = 'harness' AND kind = 'inbox.undelivered'").all();
      assert.equal(receipts.length, 1);
      assert.equal(receipts[0].read_urgency, 'next');
      assert.deepEqual(JSON.parse(String(receipts[0].payload)).body.match(/inbox:\d+/g), [`inbox:${followUp}`, `inbox:${correction}`]);
      assert.equal(JSON.parse(String(row(correction).payload)).cancelledReason, 'target_terminal');
    });
  }
});

describe('owner input route isolation during an active turn', () => {
  it('does not interrupt a main-chat turn from a different issue, while same-route input still interrupts', async t => {
    const k = await startTestKernel({ seed: db => seedRootActor(db, 'root'), serverOptions: { groupCommitMs: 1 } });
    t.after(k.cleanup);
    const { client } = k;
    await client.request({ op: 'issue.create', issue: { id: 'route-main-a', num: 9101, title: 'A', status: 'todo' } });
    await client.request({ op: 'issue.create', issue: { id: 'route-other-b', num: 9102, title: 'B', status: 'todo' } });
    const initial = await client.request<{ inboxSeq: number }>({
      op: 'inbox.post', message: { targetActorId: 'root', senderId: 'user', kind: 'user_message', payload: { text: 'main turn' } },
    });
    const turn = await client.request<{ leaseEpoch: number }>({ op: 'turn.acquire', actorId: 'root', turnId: 'route-lock' });
    assert.ok((initial as { inboxSeq: number }).inboxSeq > 0);
    const interrupts: string[] = [];
    client.onNotify((event) => {
      if (event.event === 'interrupt' && event.reason === 'user_input_interrupt') interrupts.push(String(event.inboxSeq ?? ''));
    });

    await client.request({
      op: 'inbox.post', message: {
        targetActorId: 'root', senderId: 'user', kind: 'issue_say', refId: 'route-other-b',
        payload: { issueId: 'route-other-b', text: 'different issue' },
      },
    });
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(interrupts.length, 0, 'a different issue must not interrupt the main-chat claim');

    const sameRoute = await client.request<{ inboxSeq: number }>({
      op: 'inbox.post', message: { targetActorId: 'root', senderId: 'user', kind: 'user_message', payload: { text: 'same route' } },
    });
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.deepEqual(interrupts, [String(sameRoute.inboxSeq)]);
    await client.request({ op: 'turn.release', actorId: 'root', turnId: 'route-lock', leaseEpoch: turn.leaseEpoch });
  });
});

describe('user inbox mirror consumedAt persistence at drain time', () => {
  it('persists consumedAt and inboxCreatedAt across same-commit drain, deferred drainInboxSeqs, and inbox.drain', async (t) => {
    const k = await startTestKernel({
      prefix: 'leaf-consumed-at-',
      seed: (db) => seedRootActor(db, 'root'),
      serverOptions: { groupCommitMs: 1 },
    });
    t.after(k.cleanup);
    const { client, db } = k;

    const getInboxRow = (seq: number) =>
      db.raw
        .prepare(`SELECT created_at, drained_at FROM inbox WHERE seq = ?`)
        .get(seq) as { created_at: number; drained_at: number | null };

    const getMsgMeta = (id: string) => {
      const row = db.raw
        .prepare(`SELECT created_at, meta FROM messages_meta WHERE id = ?`)
        .get(id) as { created_at: number; meta: string } | undefined;
      return row ? { createdAt: Number(row.created_at), meta: JSON.parse(row.meta) as Record<string, unknown> } : undefined;
    };

    // Case 1: Same-commit boundary.commit inserts user mirror and drains inbox at T4 > T2
    const post1 = await client.request<{ inboxSeq: number }>({
      op: 'inbox.post',
      message: {
        targetActorId: 'root',
        senderId: 'user',
        kind: 'user_message',
        payload: { text: 'Message 1 same-commit drain' },
      },
    });
    const t2a = Date.now() - 10_000;
    db.raw.prepare(`UPDATE inbox SET created_at = ?, deliver_at = ? WHERE seq = ?`).run(t2a, t2a, post1.inboxSeq);
    assert.equal(getInboxRow(post1.inboxSeq).drained_at, null);

    const turn1 = await client.request<{ leaseEpoch: number }>({
      op: 'turn.acquire',
      actorId: 'root',
      turnId: 'turn-consumed-1',
    });
    await client.request({
      op: 'boundary.commit',
      boundary: {
        actorId: 'root',
        turnId: 'turn-consumed-1',
        leaseEpoch: turn1.leaseEpoch,
        actorStatus: 'idle',
        messages: [
          {
            id: `inbox:root:${post1.inboxSeq}`,
            role: 'user',
            kind: 'user',
            summary: 'Message 1 same-commit drain',
            meta: { inboxSeq: post1.inboxSeq, senderId: 'user', inboxKind: 'user_message' },
          },
        ],
        drainInboxSeqs: [post1.inboxSeq],
      },
    });
    const inbox1 = getInboxRow(post1.inboxSeq);
    const msg1 = getMsgMeta(`inbox:root:${post1.inboxSeq}`);
    assert.ok(inbox1.drained_at !== null && inbox1.drained_at > t2a, 'inbox must drain at T4 > T2');
    assert.ok(msg1);
    assert.equal(msg1.meta.consumedAt, inbox1.drained_at);
    assert.equal(msg1.meta.inboxCreatedAt, t2a);
    await client.request({
      op: 'turn.release',
      actorId: 'root',
      turnId: 'turn-consumed-1',
      leaseEpoch: turn1.leaseEpoch,
    });

    // Case 2: Multi-step turn inserts user mirror in step 1 (still undrained), then drains via drainInboxSeqs in step 2
    const post2 = await client.request<{ inboxSeq: number }>({
      op: 'inbox.post',
      message: {
        targetActorId: 'root',
        senderId: 'user',
        kind: 'user_message',
        payload: { text: 'Message 2 deferred boundary drain' },
      },
    });
    const t2b = Date.now() - 8_000;
    db.raw.prepare(`UPDATE inbox SET created_at = ?, deliver_at = ? WHERE seq = ?`).run(t2b, t2b, post2.inboxSeq);

    const turn2 = await client.request<{ leaseEpoch: number }>({
      op: 'turn.acquire',
      actorId: 'root',
      turnId: 'turn-consumed-2',
    });
    await client.request({
      op: 'boundary.commit',
      boundary: {
        actorId: 'root',
        turnId: 'turn-consumed-2',
        leaseEpoch: turn2.leaseEpoch,
        actorStatus: 'running',
        messages: [
          {
            id: `inbox:root:${post2.inboxSeq}`,
            role: 'user',
            kind: 'user',
            summary: 'Message 2 deferred boundary drain',
            meta: { inboxSeq: post2.inboxSeq, senderId: 'user', inboxKind: 'user_message' },
          },
        ],
      },
    });
    assert.equal(getInboxRow(post2.inboxSeq).drained_at, null);
    const msg2BeforeDrain = getMsgMeta(`inbox:root:${post2.inboxSeq}`);
    assert.ok(msg2BeforeDrain);
    assert.equal(msg2BeforeDrain.meta.consumedAt, undefined, 'undrained mirror must not fabricate consumedAt');
    assert.equal(msg2BeforeDrain.meta.inboxCreatedAt, t2b);

    await client.request({
      op: 'boundary.commit',
      boundary: {
        actorId: 'root',
        turnId: 'turn-consumed-2',
        leaseEpoch: turn2.leaseEpoch,
        actorStatus: 'idle',
        drainInboxSeqs: [post2.inboxSeq],
      },
    });
    const inbox2 = getInboxRow(post2.inboxSeq);
    const msg2AfterDrain = getMsgMeta(`inbox:root:${post2.inboxSeq}`);
    assert.ok(inbox2.drained_at !== null && inbox2.drained_at > t2b);
    assert.ok(msg2AfterDrain);
    assert.equal(msg2AfterDrain.meta.consumedAt, inbox2.drained_at);
    assert.equal(msg2AfterDrain.meta.inboxCreatedAt, t2b);
    await client.request({
      op: 'turn.release',
      actorId: 'root',
      turnId: 'turn-consumed-2',
      leaseEpoch: turn2.leaseEpoch,
    });

    // Case 3a: Mid-turn inbox.drain happens BEFORE boundary.commit inserts the user mirror
    const post3 = await client.request<{ inboxSeq: number }>({
      op: 'inbox.post',
      message: {
        targetActorId: 'root',
        senderId: 'user',
        kind: 'user_message',
        payload: { text: 'Message 3 drained via inbox.drain before mirror insert' },
      },
    });
    const t2c = Date.now() - 6_000;
    db.raw.prepare(`UPDATE inbox SET created_at = ?, deliver_at = ? WHERE seq = ?`).run(t2c, t2c, post3.inboxSeq);

    const turn3 = await client.request<{ leaseEpoch: number }>({
      op: 'turn.acquire',
      actorId: 'root',
      turnId: 'turn-consumed-3',
    });
    await client.request({
      op: 'inbox.drain',
      seqs: [post3.inboxSeq],
      ownerActorId: 'root',
      turnId: 'turn-consumed-3',
      leaseEpoch: turn3.leaseEpoch,
    });
    const inbox3AfterTake = getInboxRow(post3.inboxSeq);
    assert.ok(inbox3AfterTake.drained_at !== null && inbox3AfterTake.drained_at > t2c);
    // Backdate drained_at slightly so boundary.commit's later `now` is strictly distinct
    const tTake = inbox3AfterTake.drained_at - 500;
    db.raw.prepare(`UPDATE inbox SET drained_at = ? WHERE seq = ?`).run(tTake, post3.inboxSeq);

    await client.request({
      op: 'boundary.commit',
      boundary: {
        actorId: 'root',
        turnId: 'turn-consumed-3',
        leaseEpoch: turn3.leaseEpoch,
        actorStatus: 'idle',
        messages: [
          {
            id: `inbox:root:${post3.inboxSeq}`,
            role: 'user',
            kind: 'user',
            summary: 'Message 3 drained via inbox.drain before mirror insert',
            meta: { inboxSeq: post3.inboxSeq, senderId: 'user', inboxKind: 'user_message', midTurnInjected: true },
          },
        ],
      },
    });
    const msg3 = getMsgMeta(`inbox:root:${post3.inboxSeq}`);
    assert.ok(msg3);
    assert.equal(msg3.meta.consumedAt, tTake, 'mirror inserted after inbox.drain must inherit original drained_at');
    assert.equal(msg3.meta.inboxCreatedAt, t2c);
    await client.request({
      op: 'turn.release',
      actorId: 'root',
      turnId: 'turn-consumed-3',
      leaseEpoch: turn3.leaseEpoch,
    });

    // Case 3b: Existing user mirror is stamped when inbox.drain consumes the inbox row
    const post4 = await client.request<{ inboxSeq: number }>({
      op: 'inbox.post',
      message: {
        targetActorId: 'root',
        senderId: 'user',
        kind: 'user_message',
        payload: { text: 'Message 4 mirror exists before inbox.drain' },
      },
    });
    const t2d = Date.now() - 4_000;
    db.raw.prepare(`UPDATE inbox SET created_at = ?, deliver_at = ? WHERE seq = ?`).run(t2d, t2d, post4.inboxSeq);

    const turn4 = await client.request<{ leaseEpoch: number }>({
      op: 'turn.acquire',
      actorId: 'root',
      turnId: 'turn-consumed-4',
    });
    await client.request({
      op: 'boundary.commit',
      boundary: {
        actorId: 'root',
        turnId: 'turn-consumed-4',
        leaseEpoch: turn4.leaseEpoch,
        actorStatus: 'running',
        messages: [
          {
            id: `inbox:root:${post4.inboxSeq}`,
            role: 'user',
            kind: 'user',
            summary: 'Message 4 mirror exists before inbox.drain',
            meta: { inboxSeq: post4.inboxSeq, senderId: 'user', inboxKind: 'user_message' },
          },
        ],
      },
    });
    assert.equal(getMsgMeta(`inbox:root:${post4.inboxSeq}`)?.meta.consumedAt, undefined);

    await client.request({
      op: 'inbox.drain',
      seqs: [post4.inboxSeq],
      ownerActorId: 'root',
      turnId: 'turn-consumed-4',
      leaseEpoch: turn4.leaseEpoch,
    });
    const inbox4 = getInboxRow(post4.inboxSeq);
    const msg4 = getMsgMeta(`inbox:root:${post4.inboxSeq}`);
    assert.ok(inbox4.drained_at !== null && inbox4.drained_at > t2d);
    assert.ok(msg4);
    assert.equal(msg4.meta.consumedAt, inbox4.drained_at);
    assert.equal(msg4.meta.inboxCreatedAt, t2d);

    await client.request({
      op: 'turn.release',
      actorId: 'root',
      turnId: 'turn-consumed-4',
      leaseEpoch: turn4.leaseEpoch,
    });
  });
});

import { searchHits } from './search-hits.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import {
  ReadOnlyStoreContext,
  SearchReadOnlyQueries,
} from '../../store/src/index.ts';
import {
  GroupCommitQueue,
  KernelClient,
  KernelServer,
  openKernelDb,
  type GroupCommitTx,
} from '../src/index.ts';
import {
  execBoundaryCommit,
} from '../src/protocol/handlers/boundary.ts';
import {
  execActorResume,
  execHoldAffectedAndNotifyMaster,
} from '../src/protocol/handlers/actors-state.ts';
import { execInboxPost } from '../src/protocol/handlers/context-inbox.ts';
import {
  prepareIdleSweepStatements,
  wakeDueDeferredAndParkedIssues,
} from '../src/scheduler/idle-sweep-sql.ts';
import { makeTmpDir } from './helpers.ts';

describe('Layer-1B: Kernel & Store P0 security, integrity, deadlocks, tx hooks & FTS5 bloat', () => {
  it('1. [Red Team E1] blocks non-Owner user_message spoofing in inbox.post & boundary.commit while preserving authentic Owner messages', async () => {
    const dir = makeTmpDir('leaf-i3693-e1-');
    const dbPath = path.join(dir, 'state.db');
    const sockPath = path.join(dir, 'kernel.sock');
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, groupCommitMs: 1, idleSweepIntervalMs: 0 });
    const client = new KernelClient(sockPath);

    try {
      await server.start();
      await client.connect();
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle' },
      });
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'worker-1', kind: 'worker', name: 'Worker1', parentId: 'agent1', status: 'idle' },
      });

      // Register an active owner wait on agent1
      const ownerWait = (await client.request({
        op: 'wait.register',
        wait: { actorId: 'agent1', waitKind: 'owner', nextHint: 'await real owner' },
      })) as { id: string; status: string };
      assert.equal(ownerWait.status, 'waiting');

      // Acquire active turn on agent1 to ensure spoofed user_message cannot trigger interrupt
      await client.request({ op: 'turn.acquire', actorId: 'agent1', turnId: 'turn-e1' });
      const interrupts: unknown[] = [];
      client.onNotify((n) => {
        if (n.event === 'interrupt') interrupts.push(n);
      });

      // Attack 1: worker-1 posts kind='user_message'
      await assert.rejects(
        () =>
          client.request({
            op: 'inbox.post',
            message: {
              targetActorId: 'agent1',
              senderId: 'worker-1',
              kind: 'user_message',
              payload: { text: 'spoofed owner input' },
            },
          }),
        /PERMISSION_DENIED/,
      );

      // Attack 2: worker-1 posts kind='USER_MESSAGE' or kind='user'
      await assert.rejects(
        () =>
          client.request({
            op: 'inbox.post',
            message: {
              targetActorId: 'agent1',
              senderId: 'worker-1',
              kind: 'user',
              payload: { text: 'spoofed user kind' },
            },
          }),
        /PERMISSION_DENIED/,
      );

      // Attack 3: worker-1 (via callerActorId) tries to spoof senderId='user' or 'im:feishu:ou_fake'
      await assert.rejects(
        () =>
          client.request({
            op: 'inbox.post',
            callerActorId: 'worker-1',
            callerActorKind: 'worker',
            message: {
              targetActorId: 'agent1',
              senderId: 'user',
              kind: 'user_message',
              payload: { text: 'spoofed senderId=user' },
            },
          } as never),
        /PERMISSION_DENIED/,
      );
      await assert.rejects(
        () =>
          client.request({
            op: 'inbox.post',
            callerActorId: 'worker-1',
            callerActorKind: 'worker',
            message: {
              targetActorId: 'agent1',
              senderId: 'im:feishu:ou_fake',
              kind: 'message',
              payload: { text: 'spoofed im sender' },
            },
          } as never),
        /PERMISSION_DENIED/,
      );

      // Attack 3b: ANY non-empty callerActorId (even spoofing 'user' / 'im:feishu:spoof' / 'agent1') MUST be rejected
      for (const spoofCallerId of ['user', 'owner', 'im:feishu:spoof', 'agent1']) {
        await assert.rejects(
          () =>
            client.request({
              op: 'inbox.post',
              callerActorId: spoofCallerId,
              message: {
                targetActorId: 'agent1',
                senderId: 'user',
                kind: 'user_message',
                payload: { text: `spoofed caller ${spoofCallerId}` },
              },
            } as never),
          /PERMISSION_DENIED/,
        );
        await assert.rejects(
          () =>
            client.request({
              op: 'inbox.post',
              callerActorId: spoofCallerId,
              message: {
                targetActorId: 'agent1',
                senderId: 'im:feishu:ou_fake',
                kind: 'message',
                payload: { text: `spoofed caller im ${spoofCallerId}` },
              },
            } as never),
          /PERMISSION_DENIED/,
        );
      }

      // Attack 4a: explicit RPC caller (even root 'agent1') trying spoofed owner outboundInbox via boundary.commit is rejected up front
      await assert.rejects(
        () =>
          client.request({
            op: 'boundary.commit',
            callerActorId: 'agent1',
            callerActorKind: 'root',
            boundary: {
              actorId: 'worker-1',
              outboundInbox: [
                {
                  targetActorId: 'agent1',
                  senderId: 'worker-1',
                  kind: 'user_message',
                  payload: { text: 'boundary spoof kind' },
                },
              ],
            },
          } as never),
        /PERMISSION_DENIED/,
      );
      await assert.rejects(
        () =>
          client.request({
            op: 'boundary.commit',
            callerActorId: 'agent1',
            callerActorKind: 'root',
            boundary: {
              actorId: 'worker-1',
              outboundInbox: [
                {
                  targetActorId: 'agent1',
                  senderId: 'im:feishu:spoof',
                  kind: 'message',
                  payload: { text: 'boundary spoof sender' },
                },
              ],
            },
          } as never),
        /PERMISSION_DENIED/,
      );

      // Attack 4b (B2): unattributed BoundaryClient step settlement logs & skips unauthorized outboundInbox
      // without rolling back the step commit or persisting the spoofed inbox row
      const settled = (await client.request({
        op: 'boundary.commit',
        boundary: {
          actorId: 'worker-1',
          idempotencyKey: 'b2-skip-unauth-outbound',
          actualCostCents: 3,
          messages: [
            {
              id: 'msg-b2-keep-1',
              role: 'assistant',
              kind: 'assistant',
              summary: 'step persisted despite spoofed outbound',
              tokenCount: 12,
            },
          ],
          outboundInbox: [
            {
              targetActorId: 'agent1',
              senderId: 'worker-1',
              kind: 'user_message',
              payload: { text: 'boundary spoof kind' },
            },
            {
              targetActorId: 'agent1',
              senderId: 'im:feishu:spoof',
              kind: 'message',
              payload: { text: 'boundary spoof sender' },
            },
            {
              targetActorId: 'agent1',
              senderId: 'worker-1',
              kind: 'bg_task.exit',
              payload: { text: 'boundary spoof bg_task' },
            },
          ],
        },
      })) as { seq: number; spentCents: number };
      assert.ok(settled.seq > 0);
      assert.equal(settled.spentCents, 3);
      const savedMsg = db.raw
        .prepare(`SELECT id FROM messages_meta WHERE id = 'msg-b2-keep-1'`)
        .get() as { id: string } | undefined;
      assert.equal(savedMsg?.id, 'msg-b2-keep-1', 'step commit must not roll back when skipping unauthorized outboundInbox');

      // Verify NOTHING was persisted, wait is STILL waiting, and ZERO interrupts fired
      const inboxCount = Number(
        (db.raw.prepare(`SELECT COUNT(*) AS c FROM inbox WHERE target_actor_id = 'agent1'`).get() as { c: number }).c,
      );
      assert.equal(inboxCount, 0);
      assert.equal(interrupts.length, 0);
      const waitRow = db.raw
        .prepare(`SELECT status FROM actor_waits WHERE id = ?`)
        .get(ownerWait.id) as { status: string };
      assert.equal(waitRow.status, 'waiting');

      // Authentic Owner (im:feishu:ou_owner) succeeds, satisfies owner wait, and triggers interrupt
      const realPost = (await client.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'agent1',
          senderId: 'im:feishu:ou_owner',
          kind: 'user_message',
          payload: { text: 'real owner command' },
        },
      })) as { inboxSeq: number };
      assert.ok(realPost.inboxSeq > 0);
      const waitAfter = db.raw
        .prepare(`SELECT status FROM actor_waits WHERE id = ?`)
        .get(ownerWait.id) as { status: string };
      assert.equal(waitAfter.status, 'fired');
    } finally {
      await client.close();
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('2. [boundary.ts] isolates drainInboxSeqs to boundary.actorId and coerces STRICT integer columns (NO-GO B2)', async () => {
    const dir = makeTmpDir('leaf-i3693-boundary-');
    const dbPath = path.join(dir, 'state.db');
    const sockPath = path.join(dir, 'kernel.sock');
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, groupCommitMs: 1, idleSweepIntervalMs: 0 });
    const client = new KernelClient(sockPath);

    try {
      await server.start();
      await client.connect();
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'actor-a', kind: 'worker', name: 'ActorA', status: 'idle', budgetCents: 1000 },
      });
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'actor-b', kind: 'worker', name: 'ActorB', status: 'idle', budgetCents: 1000 },
      });

      const msgA = (await client.request({
        op: 'inbox.post',
        message: { targetActorId: 'actor-a', senderId: 'user', kind: 'user_message', payload: { text: 'for A' } },
      })) as { inboxSeq: number };
      const msgB = (await client.request({
        op: 'inbox.post',
        message: { targetActorId: 'actor-b', senderId: 'user', kind: 'user_message', payload: { text: 'for B' } },
      })) as { inboxSeq: number };

      // Actor B attempts to drain BOTH msgA (belonging to actor-a) and msgB, AND supplies non-integer STRICT values
      const commitRes = (await client.request({
        op: 'boundary.commit',
        boundary: {
          actorId: 'actor-b',
          idempotencyKey: 'b-strict-and-drain',
          actualCostCents: 2.6,
          actorStatus: 'idle',
          traces: [
            {
              id: 'tr-strict-1',
              sha256: 'a'.repeat(64),
              bytes: 123.7 as number,
              compressedBytes: Number.NaN,
              expiresAt: Number.POSITIVE_INFINITY,
            },
          ],
          messages: [
            {
              id: 'msg-strict-1',
              role: 'assistant',
              kind: 'assistant',
              summary: 'strict test',
              tokenCount: 42.8,
              costCents: Number.NaN,
            },
          ],
          viewEntries: [
            {
              entryId: 'msg-strict-1',
              entryKind: 'assistant',
              tokenCount: Number.POSITIVE_INFINITY,
            },
            {
              entryId: 'msg-strict-2',
              entryKind: 'assistant',
              tokenCount: -15.4,
            },
          ],
          drainInboxSeqs: [msgA.inboxSeq, msgB.inboxSeq],
        },
      })) as { drained: number; spentCents: number };

      // Cross-actor drain MUST be blocked: only actor-b's own inbox item is drained!
      assert.equal(commitRes.drained, 1);
      assert.equal(commitRes.spentCents, 3);

      const rowA = db.raw
        .prepare(`SELECT drained_at FROM inbox WHERE seq = ?`)
        .get(msgA.inboxSeq) as { drained_at: number | null };
      const rowB = db.raw
        .prepare(`SELECT drained_at FROM inbox WHERE seq = ?`)
        .get(msgB.inboxSeq) as { drained_at: number | null };
      assert.equal(rowA.drained_at, null, 'actor-b MUST NOT drain actor-a inbox');
      assert.ok(rowB.drained_at !== null, 'actor-b own inbox must be drained');

      // Verify STRICT INTEGER columns stored clean integers (JSON serializes Infinity/NaN to null)
      const trRow = db.raw
        .prepare(`SELECT bytes, typeof(bytes) AS bt, compressed_bytes, typeof(compressed_bytes) AS cbt, expires_at FROM trace_index WHERE id = 'tr-strict-1'`)
        .get() as { bytes: number; bt: string; compressed_bytes: number; cbt: string; expires_at: number | null };
      assert.equal(trRow.bt, 'integer');
      assert.equal(trRow.bytes, 124);
      assert.equal(trRow.cbt, 'integer');
      assert.equal(trRow.compressed_bytes, 0);
      assert.equal(trRow.expires_at, null);

      // Direct in-process call with raw JS NaN / Infinity / -Infinity (bypassing JSON serialization)
      const ctx = (server as unknown as { ctx: Parameters<typeof execBoundaryCommit>[0] }).ctx;
      db.inTransaction(() => {
        execBoundaryCommit(
          ctx,
          {
            actorId: 'actor-b',
            idempotencyKey: 'b-raw-nan-inf',
            actualCostCents: Number.POSITIVE_INFINITY,
            messages: [
              {
                id: 'msg-raw-nan',
                role: 'assistant',
                kind: 'assistant',
                summary: 'raw nan',
                tokenCount: Number.NaN,
                costCents: Number.NEGATIVE_INFINITY,
              },
            ],
            viewEntries: [
              { entryId: 'msg-raw-nan', entryKind: 'assistant', tokenCount: Number.POSITIVE_INFINITY },
            ],
          },
          { onCommit: () => {} },
        );
      });
      const rawMsg = db.raw
        .prepare(`SELECT token_count, typeof(token_count) AS tt, cost_cents, typeof(cost_cents) AS ct FROM messages_meta WHERE id = 'msg-raw-nan'`)
        .get() as { token_count: number; tt: string; cost_cents: number; ct: string };
      assert.equal(rawMsg.tt, 'integer');
      assert.equal(rawMsg.token_count, 0);
      assert.equal(rawMsg.ct, 'integer');
      assert.equal(rawMsg.cost_cents, 0);

      const mRow = db.raw
        .prepare(`SELECT token_count, typeof(token_count) AS tt, cost_cents, typeof(cost_cents) AS ct FROM messages_meta WHERE id = 'msg-strict-1'`)
        .get() as { token_count: number; tt: string; cost_cents: number; ct: string };
      assert.equal(mRow.tt, 'integer');
      assert.equal(mRow.token_count, 43);
      assert.equal(mRow.ct, 'integer');
      assert.equal(mRow.cost_cents, 0);

      const vRows = db.raw
        .prepare(`SELECT entry_id, token_count, typeof(token_count) AS tt FROM view_entries WHERE actor_id = 'actor-b' ORDER BY position ASC`)
        .all() as Array<{ entry_id: string; token_count: number; tt: string }>;
      assert.deepEqual(
        vRows.map((r) => ({ entry_id: r.entry_id, token_count: r.token_count, tt: r.tt })),
        [
          { entry_id: 'msg-strict-1', token_count: 0, tt: 'integer' },
          { entry_id: 'msg-strict-2', token_count: 0, tt: 'integer' },
          { entry_id: 'msg-raw-nan', token_count: 0, tt: 'integer' },
        ],
      );
    } finally {
      await client.close();
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('3. [Deadlock Cycle Detection] rejects self-loops and multi-hop cycles in actor_waits and issue_deps', async () => {
    const dir = makeTmpDir('leaf-i3693-cycles-');
    const dbPath = path.join(dir, 'state.db');
    const sockPath = path.join(dir, 'kernel.sock');
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, groupCommitMs: 1, idleSweepIntervalMs: 0 });
    const client = new KernelClient(sockPath);

    try {
      await server.start();
      await client.connect();
      for (const id of ['a1', 'a2', 'a3']) {
        await client.request({
          op: 'actor.upsert',
          actor: { id, kind: 'worker', name: id, status: 'idle' },
        });
      }

      // Self-wait cycle: a1 -> a1
      await assert.rejects(
        () => client.request({ op: 'wait.register', wait: { actorId: 'a1', waitKind: 'agent', targetId: 'a1' } }),
        /cycle detected/i,
      );

      // Valid chain: a1 -> a2 -> a3
      const w1 = (await client.request({
        op: 'wait.register',
        wait: { actorId: 'a1', waitKind: 'agent', targetId: 'a2' },
      })) as { id: string; status: string };
      assert.equal(w1.status, 'waiting');
      const w2 = (await client.request({
        op: 'wait.register',
        wait: { actorId: 'a2', waitKind: 'agent', targetId: 'a3' },
      })) as { id: string; status: string };
      assert.equal(w2.status, 'waiting');

      // 2-cycle: a2 -> a1 rejected
      await assert.rejects(
        () => client.request({ op: 'wait.register', wait: { actorId: 'a2', waitKind: 'agent', targetId: 'a1' } }),
        /cycle detected/i,
      );

      // 3-cycle: a3 -> a1 rejected
      await assert.rejects(
        () => client.request({ op: 'wait.register', wait: { actorId: 'a3', waitKind: 'agent', targetId: 'a1' } }),
        /cycle detected.*a3 -> a1 -> a2 -> a3/i,
      );

      // Valid DAG edge: a1 -> a3 allowed
      const w3 = (await client.request({
        op: 'wait.register',
        wait: { actorId: 'a1', waitKind: 'agent', targetId: 'a3' },
      })) as { id: string; status: string };
      assert.equal(w3.status, 'waiting');

      // Issue deps cycle detection
      for (const id of ['I9001', 'I9002', 'I9003']) {
        await client.request({ op: 'issue.create', issue: { id, title: `Issue ${id}` } });
      }
      // Self-loop: I9001 -> I9001
      await assert.rejects(
        () => client.request({ op: 'issue.dep.add', issueId: 'I9001', blockedById: 'I9001' }),
        /cycle detected/i,
      );
      // Chain: I9001 blocked by I9002, I9002 blocked by I9003
      await client.request({ op: 'issue.dep.add', issueId: 'I9001', blockedById: 'I9002' });
      await client.request({ op: 'issue.dep.add', issueId: 'I9002', blockedById: 'I9003' });
      // 2-cycle: I9002 blocked by I9001
      await assert.rejects(
        () => client.request({ op: 'issue.dep.add', issueId: 'I9002', blockedById: 'I9001' }),
        /cycle detected/i,
      );
      // 3-cycle: I9003 blocked by I9001
      await assert.rejects(
        () => client.request({ op: 'issue.dep.add', issueId: 'I9003', blockedById: 'I9001' }),
        /cycle detected.*I9003 -> I9001 -> I9002 -> I9003/i,
      );
      // Breaking chain via dep.remove allows adding I9003 -> I9001
      await client.request({ op: 'issue.dep.remove', issueId: 'I9001', blockedById: 'I9002' });
      await client.request({ op: 'issue.dep.add', issueId: 'I9003', blockedById: 'I9001' });
    } finally {
      await client.close();
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('4. [GroupCommitTx Side Effects] defers inbox.post dedup wakeups and NodeRegistry.syncReapTimer strictly to tx.onCommit', async () => {
    const dir = makeTmpDir('leaf-i3693-txhooks-');
    const dbPath = path.join(dir, 'state.db');
    const sockPath = path.join(dir, 'kernel.sock');
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, groupCommitMs: 10, idleSweepIntervalMs: 0 });
    await server.start();

    try {
      const ctx = (server as unknown as { ctx: Parameters<typeof execInboxPost>[0] }).ctx;
      const queue = (server as unknown as { queue: GroupCommitQueue }).queue;
      const now = Date.now();
      db.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('agent1', 'root', 'Master', 'idle', ?), ('proj1', 'worker', 'Proj1', 'idle', ?)`,
        )
        .run(now, now);

      // Spy on timers.cancelInboxDedup (called inside fireWakeup of execInboxPost) and nodeRegistry.syncReapTimer
      let dedupCancelCalls = 0;
      const origCancelDedup = ctx.timers.cancelInboxDedup.bind(ctx.timers);
      ctx.timers.cancelInboxDedup = ((...args: Parameters<typeof origCancelDedup>) => {
        dedupCancelCalls += 1;
        return origCancelDedup(...args);
      }) as typeof ctx.timers.cancelInboxDedup;

      let syncReapCalls = 0;
      const origSyncReap = ctx.nodeRegistry.syncReapTimer.bind(ctx.nodeRegistry);
      ctx.nodeRegistry.syncReapTimer = (() => {
        syncReapCalls += 1;
        return origSyncReap();
      }) as typeof ctx.nodeRegistry.syncReapTimer;

      // Enqueue inbox.post(dedupKey) + node.register + a failing op in the SAME GroupCommitQueue batch!
      // Pass 1 rolls back; Pass 2 retries inbox.post & node.register individually.
      // Neither side effect may fire during rolled-back Pass 1; each must fire EXACTLY ONCE on Pass 2!
      const pInbox = queue.enqueue((_db, tx) =>
        execInboxPost(
          ctx,
          {
            targetActorId: 'proj1',
            senderId: 'agent1',
            kind: 'message',
            readUrgency: 'next',
            payload: { text: 'v1' },
            dedupKey: 'tx-hook:proj1',
          },
          now,
          tx,
        ),
      );
      const pNode = queue.enqueue((_db, tx) =>
        ctx.nodeRegistry.registerNode(
          {
            nodeId: 'node-tx-1',
            os: 'linux',
            arch: 'x64',
            runtimes: [{ agentType: 'codex', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }],
          },
          now,
          tx,
        ),
      );
      const pFail = queue.enqueue(() => {
        throw new Error('forced_batch_rollback');
      });

      const [inboxRes, nodeRes] = await Promise.all([pInbox, pNode, pFail.catch(() => 'rolled_back')]);
      assert.ok(inboxRes.inboxSeq > 0);
      assert.equal(nodeRes.ok, true);
      assert.equal(dedupCancelCalls, 1, 'inbox.post post-commit dedup cancel must fire exactly once (never on rollback)');
      assert.equal(syncReapCalls, 1, 'nodeRegistry.syncReapTimer must fire exactly once (never on rollback)');

      // Same check for superseding dedup inbox.post under batch rollback!
      dedupCancelCalls = 0;
      const pSupersede = queue.enqueue((_db, tx) =>
        execInboxPost(
          ctx,
          {
            targetActorId: 'proj1',
            senderId: 'agent1',
            kind: 'message',
            readUrgency: 'next',
            payload: { text: 'v2' },
            dedupKey: 'tx-hook:proj1',
          },
          now + 1,
          tx,
        ),
      );
      const pFail2 = queue.enqueue(() => {
        throw new Error('forced_batch_rollback_2');
      });
      const supersedeRes = await pSupersede;
      await pFail2.catch(() => 'rolled_back');
      assert.ok(supersedeRes.inboxSeq > inboxRes.inboxSeq);
      assert.equal(dedupCancelCalls, 1, 'superseding inbox.post post-commit dedup cancel must fire exactly once');
    } finally {
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('5. respects per-actor resume generation in recovery/hold and preserves future defer_until on parked wakeup', async () => {
    const dir = makeTmpDir('leaf-i3693-i3687-');
    const dbPath = path.join(dir, 'state.db');
    const sockPath = path.join(dir, 'kernel.sock');
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, groupCommitMs: 10, idleSweepIntervalMs: 0 });
    await server.start();

    try {
      const ctx = (server as unknown as { ctx: Parameters<typeof execActorResume>[0] }).ctx;
      const queue = (server as unknown as { queue: GroupCommitQueue }).queue;
      const now = Date.now();
      db.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, status, hold_reason, updated_at)
           VALUES ('agent1', 'root', 'Master', 'idle', NULL, ?),
                  ('w-same-batch', 'worker', 'W1', 'held', 'circuit_breaker', ?),
                  ('w-pre-resumed', 'worker', 'W2', 'held', 'circuit_breaker', ?),
                  ('w-still-affected', 'worker', 'W3', 'idle', NULL, ?)`,
        )
        .run(now, now, now, now);

      // Snapshot recoveryGen BEFORE pre-resuming w-pre-resumed
      const recoveryGen = ctx.scheduler.getResumeGeneration();

      // Commit an explicit actor.resume on w-pre-resumed
      await queue.enqueue((_db, tx) => execActorResume(ctx, 'w-pre-resumed', now + 1, { resetCircuit: false }, tx));

      // Now run actor.resume(w-same-batch) AND execHoldAffectedAndNotifyMaster([w-same-batch, w-pre-resumed, w-still-affected])
      // in the EXACT SAME GroupCommitQueue batch!
      const pResumeSameBatch = queue.enqueue((_db, tx) =>
        execActorResume(ctx, 'w-same-batch', now + 2, { resetCircuit: false }, tx),
      );
      const pHold = queue.enqueue((_db, tx) =>
        execHoldAffectedAndNotifyMaster(
          ctx,
          {
            affectedActorIds: ['w-same-batch', 'w-pre-resumed', 'w-still-affected'],
            rootActorId: 'agent1',
            reason: 'cooldown_expired',
            recoveryGen,
          },
          now + 2,
          tx,
        ),
      );
      const [, heldActors] = await Promise.all([pResumeSameBatch, pHold]);

      assert.deepEqual(heldActors, ['w-still-affected']);
      const statuses = Object.fromEntries(
        (
          db.raw
            .prepare(`SELECT id, status, hold_reason FROM actors WHERE id IN ('w-same-batch', 'w-pre-resumed', 'w-still-affected')`)
            .all() as Array<{ id: string; status: string; hold_reason: string | null }>
        ).map((r) => [r.id, { status: r.status, hold_reason: r.hold_reason }]),
      );
      assert.deepEqual(statuses['w-same-batch'], { status: 'idle', hold_reason: null });
      assert.deepEqual(statuses['w-pre-resumed'], { status: 'idle', hold_reason: null });
      assert.deepEqual(statuses['w-still-affected'], { status: 'held', hold_reason: 'recovery_gate' });

      // Part B: idle-sweep-sql.ts parked wakeup must check fresh.defer_until and NOT clear a concurrently set future defer_until
      const futureDefer = now + 3_600_000;
      db.raw
        .prepare(
          `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, defer_until, created_at, updated_at, meta)
           VALUES ('I9701', 9701, 'Parked With Concurrent Future Defer', '', 'todo', 2, 'agent1', NULL, ?, ?, ?)`,
        )
        .run(now - 5000, now - 5000, JSON.stringify({ stage: 'parked', revisitAt: now - 1000 }));

      const idleStmts = prepareIdleSweepStatements(db);
      let injectedConcurrentDefer = false;
      const wakeRes = await wakeDueDeferredAndParkedIssues(
        {
          db,
          scheduler: ctx.scheduler,
          stmts: idleStmts,
          enqueueWrite: <T>(fn: (tx: GroupCommitTx) => T) => {
            if (!injectedConcurrentDefer) {
              injectedConcurrentDefer = true;
              // Simulate a concurrent issue.update setting a future defer_until AFTER stmtParkedRevisitIssues read the row!
              db.raw
                .prepare(`UPDATE issues SET defer_until = ? WHERE id = 'I9701'`)
                .run(futureDefer);
            }
            return queue.enqueue((_d, tx) => fn(tx));
          },
          postInboxInTx: () => ({ inboxSeq: 1, syncSeq: 1 }),
        },
        now,
      );

      assert.equal(injectedConcurrentDefer, true);
      assert.deepEqual(wakeRes.revisitedIssues, []);
      assert.equal(wakeRes.wakeups, 0);
      const issueAfter = db.raw
        .prepare(`SELECT defer_until, meta FROM issues WHERE id = 'I9701'`)
        .get() as { defer_until: number | null; meta: string };
      assert.equal(issueAfter.defer_until, futureDefer, 'future defer_until must NOT be wiped by parked wakeup');
      assert.equal(JSON.parse(issueAfter.meta).stage, 'parked');
    } finally {
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('7. [B1] actor.upsert rejects reserved owner actor IDs (user, owner, im:*) across all callers', async () => {
    const dir = makeTmpDir('leaf-i3693-b1-upsert-');
    const dbPath = path.join(dir, 'state.db');
    const sockPath = path.join(dir, 'kernel.sock');
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, groupCommitMs: 1, idleSweepIntervalMs: 0 });
    const client = new KernelClient(sockPath);

    try {
      await server.start();
      await client.connect();
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle' },
      });
      // Seed legacy project row via SQLite to verify non-root callers also fail closed
      db.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, parent_id, project_id, status, updated_at)
           VALUES ('proj-1', 'worker', 'Proj1', 'agent1', 'proj-1', 'idle', ?)`,
        )
        .run(Date.now());

      for (const badId of ['user', 'USER', 'owner', 'Owner', 'im:feishu:spoof', 'IM:SLACK:123']) {
        await assert.rejects(
          () =>
            client.request({
              op: 'actor.upsert',
              actor: { id: badId, kind: 'worker', name: 'Spoof', parentId: 'agent1', status: 'idle' },
            }),
          /PERMISSION_DENIED/,
          `unattributed actor.upsert must reject reserved owner id ${badId}`,
        );
        await assert.rejects(
          () =>
            client.request({
              op: 'actor.upsert',
              callerActorId: 'agent1',
              callerActorKind: 'root',
              actor: { id: badId, kind: 'worker', name: 'Spoof', parentId: 'agent1', status: 'idle' },
            } as never),
          /PERMISSION_DENIED/,
          `root actor.upsert must reject reserved owner id ${badId}`,
        );
        await assert.rejects(
          () =>
            client.request({
              op: 'actor.upsert',
              callerActorId: 'proj-1',
              callerActorKind: 'worker',
              actor: { id: badId, kind: 'worker', name: 'Spoof', parentId: 'proj-1', projectId: 'proj-1', status: 'idle' },
            } as never),
          /PERMISSION_DENIED/,
          `legacy project actor.upsert must reject reserved owner id ${badId}`,
        );
      }
    } finally {
      await client.close();
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('8. [NB1] inbox.drain blocks workers from draining delivered parent/root alerts while allowing senders to cancel own future timers', async () => {
    const dir = makeTmpDir('leaf-i3693-nb1-drain-');
    const dbPath = path.join(dir, 'state.db');
    const sockPath = path.join(dir, 'kernel.sock');
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, groupCommitMs: 1, idleSweepIntervalMs: 0 });
    const client = new KernelClient(sockPath);

    try {
      await server.start();
      await client.connect();
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle' },
      });
      // Seed legacy project row via SQLite (under S5, non-root legacy project rows receive worker least privilege)
      db.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, parent_id, project_id, status, updated_at)
           VALUES ('proj-1', 'worker', 'Proj1', 'agent1', 'proj-1', 'idle', ?)`,
        )
        .run(Date.now());
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'worker-1', kind: 'worker', name: 'Worker1', parentId: 'proj-1', projectId: 'proj-1', status: 'idle' },
      });

      const now = Date.now();
      // 1. Delivered alerts sent by worker-1 to parent/root/user (deliver_at <= now)
      const deliveredParentAlert = (await client.request({
        op: 'inbox.post',
        message: { targetActorId: 'proj-1', senderId: 'worker-1', kind: 'bg_task.overdue', payload: { text: 'overdue' } },
      })) as { inboxSeq: number };
      const deliveredRootAlert = (await client.request({
        op: 'inbox.post',
        message: { targetActorId: 'agent1', senderId: 'worker-1', kind: 'runner_alert', payload: { text: 'alert' } },
      })) as { inboxSeq: number };
      const deliveredProjToRoot = (await client.request({
        op: 'inbox.post',
        message: { targetActorId: 'agent1', senderId: 'proj-1', kind: 'issue_say', payload: { text: 'delivered' } },
      })) as { inboxSeq: number };

      // 2. Undelivered future scheduled timers (deliver_at > now)
      const workerFutureTimer = (await client.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'proj-1',
          senderId: 'worker-1',
          kind: 'message',
          deliverAt: now + 120_000,
          payload: { text: 'future worker reminder' },
        },
      })) as { inboxSeq: number };
      const projFutureTimer = (await client.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'agent1',
          senderId: 'proj-1',
          kind: 'message',
          deliverAt: now + 120_000,
          payload: { text: 'future project reminder' },
        },
      })) as { inboxSeq: number };

      // Worker MUST NOT be able to drain delivered alerts in parent/root inbox
      const blockedWorkerDrain = (await client.request({
        op: 'inbox.drain',
        callerActorId: 'worker-1',
        callerActorKind: 'worker',
        seqs: [deliveredParentAlert.inboxSeq, deliveredRootAlert.inboxSeq],
      } as never)) as { drained: number };
      assert.equal(blockedWorkerDrain.drained, 0, 'worker must NOT drain delivered alerts in parent/root inbox');

      // Worker IS allowed to cancel its own undelivered future scheduled timer
      const workerCancelFuture = (await client.request({
        op: 'inbox.drain',
        callerActorId: 'worker-1',
        callerActorKind: 'worker',
        seqs: [workerFutureTimer.inboxSeq],
      } as never)) as { drained: number };
      assert.equal(workerCancelFuture.drained, 1, 'worker must be allowed to cancel own future timer');

      // Legacy project actor receives worker least privilege under S5:
      // - without ownerActorId, drain is scoped to self so delivered message in root inbox is NOT drained (drained === 0)
      // - with explicit ownerActorId targeting root, drain is rejected with PERMISSION_DENIED
      const blockedProjDrain = (await client.request({
        op: 'inbox.drain',
        callerActorId: 'proj-1',
        callerActorKind: 'worker',
        seqs: [deliveredProjToRoot.inboxSeq],
      } as never)) as { drained: number };
      assert.equal(blockedProjDrain.drained, 0, 'legacy project actor must NOT drain delivered message in root inbox');

      await assert.rejects(
        () =>
          client.request({
            op: 'inbox.drain',
            callerActorId: 'proj-1',
            callerActorKind: 'worker',
            ownerActorId: 'agent1',
            seqs: [deliveredProjToRoot.inboxSeq],
          } as never),
        /PERMISSION_DENIED/,
      );

      // Legacy project actor IS still allowed to cancel its own future timer targeting root
      const projCancelFuture = (await client.request({
        op: 'inbox.drain',
        callerActorId: 'proj-1',
        callerActorKind: 'worker',
        seqs: [projFutureTimer.inboxSeq],
      } as never)) as { drained: number };
      assert.equal(projCancelFuture.drained, 1, 'legacy project actor must be allowed to cancel own future timer');

      // Verify delivered alerts remain undrained
      for (const seq of [deliveredParentAlert.inboxSeq, deliveredRootAlert.inboxSeq, deliveredProjToRoot.inboxSeq]) {
        const row = db.raw.prepare(`SELECT drained_at FROM inbox WHERE seq = ?`).get(seq) as { drained_at: number | null };
        assert.equal(row.drained_at, null, `delivered alert seq=${seq} must remain undrained`);
      }
    } finally {
      await client.close();
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('9. [B-R2-1] explicit root boundary.commit rejects bg_task.* (kind & payload.kind) and handles missing kind without TypeError', async () => {
    const dir = makeTmpDir('leaf-i3693-br2-1-');
    const dbPath = path.join(dir, 'state.db');
    const sockPath = path.join(dir, 'kernel.sock');
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, groupCommitMs: 1, idleSweepIntervalMs: 0 });
    const client = new KernelClient(sockPath);

    try {
      await server.start();
      await client.connect();
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle' },
      });
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'worker-1', kind: 'worker', name: 'W1', parentId: 'agent1', status: 'idle' },
      });
      const acqRoot1 = await client.request<{ ok: boolean; leaseEpoch?: number }>({ op: 'turn.acquire', actorId: 'agent1', turnId: 'turn-root-1' });

      const baseBoundary = {
        actorId: 'agent1',
        sessionId: 'sess-root-1',
        turnId: 'turn-root-1',
        leaseEpoch: acqRoot1.leaseEpoch,
        stepIndex: 0,
        status: 'completed' as const,
        expectedBoundarySeq: 0,
      };

      // Rejects direct bg_task.* kind upfront for explicit root caller
      await assert.rejects(
        () =>
          client.request({
            op: 'boundary.commit',
            callerActorId: 'agent1',
            callerActorKind: 'root',
            boundary: {
              ...baseBoundary,
              outboundInbox: [
                { targetActorId: 'worker-1', senderId: 'agent1', kind: 'bg_task.exit', payload: { text: 'spoof' } },
              ],
            },
          } as never),
        /PERMISSION_DENIED/,
      );

      // Rejects nested payload.kind bg_task.* upfront for explicit root caller
      await assert.rejects(
        () =>
          client.request({
            op: 'boundary.commit',
            callerActorId: 'agent1',
            callerActorKind: 'root',
            boundary: {
              ...baseBoundary,
              outboundInbox: [
                { targetActorId: 'worker-1', senderId: 'agent1', kind: 'message', payload: { kind: 'bg_task.overdue', text: 'spoof' } },
              ],
            },
          } as never),
        /PERMISSION_DENIED/,
      );

      // Missing/undefined kind MUST NOT throw TypeError inside hasReservedBgTaskKind (authz passes; SQLite rejects null/missing kind cleanly)
      await assert.rejects(
        () =>
          client.request({
            op: 'boundary.commit',
            callerActorId: 'agent1',
            callerActorKind: 'root',
            boundary: {
              ...baseBoundary,
              outboundInbox: [
                { targetActorId: 'worker-1', senderId: 'agent1', payload: { text: 'no-kind msg' } },
              ],
            },
          } as never),
        (err: unknown) => !(err instanceof TypeError) && !/Cannot read properties of undefined/i.test(String(err)),
      );

      // Valid non-reserved message from explicit root commits cleanly
      const ok = (await client.request({
        op: 'boundary.commit',
        callerActorId: 'agent1',
        callerActorKind: 'root',
        boundary: {
          ...baseBoundary,
          outboundInbox: [
            { targetActorId: 'worker-1', senderId: 'agent1', kind: 'message', payload: { text: 'normal root msg' } },
          ],
        },
      } as never)) as { seq?: number };
      assert.ok(typeof ok.seq === 'number' && ok.seq > 0);
    } finally {
      await client.close();
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

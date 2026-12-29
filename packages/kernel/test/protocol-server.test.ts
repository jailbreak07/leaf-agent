import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  KernelClient,
  KernelServer,
  loadKernelConfig,
  openKernelDb,
  openReadOnlyDb,
  parseKernelSocketMode,
} from '../src/index.ts';
import { makeTmpDir, startTestKernel } from './helpers.ts';

describe('Unix Socket NDJSON KernelServer & KernelClient', () => {
  it('finishes disconnect cleanup before close returns with a turn in flight', async (t) => {
    const k = await startTestKernel();
    t.after(k.cleanup);
    await k.client.request({ op: 'actor.upsert', actor: { id: 'root', kind: 'root', name: 'Master' } });
    const lock = await k.client.request<{ ok: boolean }>({ op: 'turn.acquire', actorId: 'root', turnId: 't1' });
    assert.ok(lock.ok);
    await k.server.close();
    // The caller can close SQLite immediately. No late socket callback may
    // still own a lease and query pending inbox on the finalized connection.
    assert.equal(k.server.getMetrics().activeConnections, 0);
    assert.equal(k.server.scheduler.getActiveTurn('root'), undefined);
    assert.equal(k.db.raw.prepare('SELECT status FROM turn_attempts WHERE turn_id = ?').get('t1')?.status, 'running');
  });

  it('handles actor.upsert, budget.reserve/release, boundary.commit, issue/inbox mutations and sync_actions', async () => {
    const dir = makeTmpDir();
    const dbPath = path.join(dir, 'state.db');
    const sockPath = path.join(dir, 'kernel.sock');
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, groupCommitMs: 2 });
    const client = new KernelClient(sockPath);

    await server.start();
    await client.connect();
    const ro = openReadOnlyDb(dbPath);

    try {
      const pong = await client.request<{ ts: number; seq: number }>({ op: 'ping' });
      assert.equal(pong.seq, 0);

      // 1. Upsert actor with 200 cents budget
      await client.request({
        op: 'actor.upsert',
        actor: {
          id: 'agent1',
          kind: 'worker',
          name: 'worker-alpha',
          projectId: 'proj1',
          status: 'running',
          budgetCents: 200,
        },
      });

      // 2. Synchronous budget reserve (prevents double-spend)
      const res1 = await client.request<{ ok: boolean; remainingCents: number }>({
        op: 'budget.reserve',
        actorId: 'agent1',
        reservationId: 'turn-1',
        amountCents: 120,
      });
      assert.equal(res1.ok, true);
      assert.equal(res1.remainingCents, 80);

      const resDenied = await client.request<{ ok: boolean; reason: string }>({
        op: 'budget.reserve',
        actorId: 'agent1',
        reservationId: 'turn-2',
        amountCents: 100,
      });
      assert.equal(resDenied.ok, false);
      assert.equal(resDenied.reason, 'budget_exceeded');

      // 3. Issue create & dep add
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'proj1', kind: 'root', name: 'proj1', status: 'idle' },
      });
      await client.request({
        op: 'issue.create',
        issue: {
          id: 'I1',
          num: 1,
          title: 'Kernel Phase 0',
          body: 'Build state.db and group commit',
          projectId: 'proj1',
          assigneeId: 'agent1',
        },
      });
      await client.request({
        op: 'issue.create',
        issue: {
          id: 'I2',
          num: 2,
          title: 'Runner Integration',
          projectId: 'proj1',
        },
      });
      await client.request({
        op: 'issue.dep.add',
        issueId: 'I2',
        blockedById: 'I1',
      });

      await assert.rejects(
        client.request({ op: 'issue.dep.add', issueId: 'I2', blockedById: 'I999' }),
        /Issue not found: I999/,
      );

      // 4. Inbox post with dedupKey replacement
      const p1 = await client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'agent1',
          senderId: 'proj1',
          kind: 'alarm',
          payload: { v: 1 },
          dedupKey: 'heartbeat',
        },
      });
      const p2 = await client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'agent1',
          senderId: 'proj1',
          kind: 'alarm',
          payload: { v: 2 },
          dedupKey: 'heartbeat',
        },
      });
      assert.ok(p2.inboxSeq > p1.inboxSeq);
      const pendingInbox = ro
        .prepare(`SELECT seq, payload FROM inbox WHERE target_actor_id = 'agent1' AND drained_at IS NULL`)
        .all() as Array<{ seq: number; payload: string }>;
      assert.equal(pendingInbox.length, 1, 'dedupKey should replace previous undelivered inbox item');
      assert.equal(JSON.parse(pendingInbox[0].payload).v, 2);

      // 5. Boundary commit: atomically debits 75 cents, releases turn-1 reservation, drains inbox, writes msg+view, updates issue
      const acqTurn = await client.request<{ ok: boolean; leaseEpoch?: number }>({
        op: 'turn.acquire',
        actorId: 'agent1',
        turnId: 'turn-1',
      });
      assert.equal(acqTurn.ok, true);
      const commitRes = await client.request<{ seq: number; spentCents: number }>({
        op: 'boundary.commit',
        boundary: {
          actorId: 'agent1',
          turnId: 'turn-1',
          leaseEpoch: acqTurn.leaseEpoch,
          reservationId: 'turn-1',
          actualCostCents: 75,
          actorStatus: 'idle',
          messages: [
            {
              id: 'msg1',
              role: 'assistant',
              kind: 'reply',
              summary: 'Done',
              tokenCount: 120,
              costCents: 75,
            },
          ],
          viewEntries: [
            {
              entryId: 'msg1',
              entryKind: 'message',
              position: 1,
              tokenCount: 120,
            },
          ],
          drainInboxSeqs: [p2.inboxSeq],
          issueMutations: [{ action: 'update', id: 'I1', status: 'done' }],
        },
      });
      assert.equal(commitRes.spentCents, 75);
      assert.ok(commitRes.seq > 0);

      // Verify state via read-only connection
      const actorRow = ro
        .prepare(`SELECT status, spent_cents FROM actors WHERE id = 'agent1'`)
        .get() as { status: string; spent_cents: number };
      assert.equal(actorRow.status, 'idle');
      assert.equal(actorRow.spent_cents, 75);

      const issueRow = ro.prepare(`SELECT status FROM issues WHERE id = 'I1'`).get() as {
        status: string;
      };
      assert.equal(issueRow.status, 'done');

      const remainingInbox = ro
        .prepare(`SELECT COUNT(*) AS c FROM inbox WHERE target_actor_id = 'agent1' AND drained_at IS NULL`)
        .get() as { c: number };
      assert.equal(remainingInbox.c, 0);

      // Reservation turn-1 was released -> 125 cents now available
      const resAfter = await client.request<{ ok: boolean; remainingCents: number }>({
        op: 'budget.reserve',
        actorId: 'agent1',
        reservationId: 'turn-3',
        amountCents: 125,
      });
      assert.equal(resAfter.ok, true);
      assert.equal(resAfter.remainingCents, 0);

      // Release turn-3
      const rel = await client.request<{ ok: boolean; releasedCents: number }>({
        op: 'budget.release',
        reservationId: 'turn-3',
      });
      assert.equal(rel.ok, true);
      assert.equal(rel.releasedCents, 125);

      // Verify sync_actions recorded every mutation monotonically
      const syncRows = ro
        .prepare(`SELECT seq, entity_type, op FROM sync_actions ORDER BY seq ASC`)
        .all() as Array<{ seq: number; entity_type: string; op: string }>;
      assert.ok(syncRows.length >= 7);
      for (let i = 1; i < syncRows.length; i += 1) {
        assert.ok(syncRows[i].seq > syncRows[i - 1].seq);
      }
    } finally {
      ro.close();
      await client.close();
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('applies socketMode chmod on kernel.sock (default 0660 non-world-writable, configurable via LEAF_KERNEL_SOCK_MODE / LEAF_KERNEL_SOCKET_MODE)', async () => {
    assert.equal(parseKernelSocketMode(undefined), 0o660);
    assert.equal(parseKernelSocketMode('0660'), 0o660);
    assert.equal(parseKernelSocketMode('0770'), 0o770);
    assert.equal(parseKernelSocketMode('660'), 0o660);
    assert.throws(() => parseKernelSocketMode('invalid'), /Invalid LEAF_KERNEL_SOCK_MODE/);
    assert.throws(() => parseKernelSocketMode(0o1000), /Invalid LEAF_KERNEL_SOCK_MODE/);

    const cfgDefault = loadKernelConfig({}, {});
    assert.equal(cfgDefault.socketMode, 0o660);
    const cfgCustom = loadKernelConfig({}, { LEAF_KERNEL_SOCK_MODE: '0770' });
    assert.equal(cfgCustom.socketMode, 0o770);
    const cfgAlias = loadKernelConfig({}, { LEAF_KERNEL_SOCKET_MODE: '0770' });
    assert.equal(cfgAlias.socketMode, 0o770);
    const cfgPrecedence = loadKernelConfig(
      {},
      { LEAF_KERNEL_SOCK_MODE: '0660', LEAF_KERNEL_SOCKET_MODE: '0770' },
    );
    assert.equal(cfgPrecedence.socketMode, 0o660);

    const dir = makeTmpDir();
    const dbPath = path.join(dir, 'state.db');
    const sockDefault = path.join(dir, 'kernel-default.sock');
    const sockCustom = path.join(dir, 'kernel-custom.sock');
    const nonSocketPath = path.join(dir, 'not-a-socket.txt');
    fs.writeFileSync(nonSocketPath, 'keep-me');

    const db = openKernelDb(dbPath);
    const serverDefault = new KernelServer(db, { socketPath: sockDefault });
    const serverCustom = new KernelServer(db, { socketPath: sockCustom, socketMode: 0o770 });
    const serverNonSocket = new KernelServer(db, { socketPath: nonSocketPath });
    try {
      await serverDefault.start();
      const defaultMode = fs.statSync(sockDefault).mode & 0o777;
      assert.equal(defaultMode, 0o660);
      assert.equal(defaultMode & 0o060, 0o060, 'socket must be group-readable and group-writable');
      assert.equal(defaultMode & 0o007, 0, 'socket must not be world-accessible');

      await serverCustom.start();
      const customMode = fs.statSync(sockCustom).mode & 0o777;
      assert.equal(customMode, 0o770);
      assert.equal(customMode & 0o007, 0, 'custom socket must not be world-accessible');

      // Non-socket file at socketPath must NOT be unlinked
      await assert.rejects(() => serverNonSocket.start(), /Refusing to unlink non-socket path/);
      assert.equal(fs.readFileSync(nonSocketPath, 'utf8'), 'keep-me');
    } finally {
      await serverDefault.close();
      await serverCustom.close();
      await serverNonSocket.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

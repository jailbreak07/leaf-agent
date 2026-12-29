import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { startTestKernel, waitFor } from './helpers.ts';

describe('Kernel issue parent cycle checks, priority bounds, and periodic timer survival', () => {
  it('enforces priority 0..4 integer bounds and rejects missing, self, and multi-hop parent_id cycles', async () => {
    const k = await startTestKernel();
    try {
      const { client } = k;
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'root', kind: 'root', name: 'Master', status: 'idle' },
      });

      // Priority validation on issue.create
      for (const badPriority of [-1, 5, 1.5, 'high' as unknown as number]) {
        await assert.rejects(
          () =>
            client.request({
              op: 'issue.create',
              issue: { title: 'Bad priority', assigneeId: 'root', priority: badPriority },
            }),
          /priority must be an integer from 0 to 4/,
        );
      }

      // Missing parent_id on issue.create
      await assert.rejects(
        () =>
          client.request({
            op: 'issue.create',
            issue: { title: 'Orphan child', assigneeId: 'root', parentId: 'I999999' },
          }),
        /parent_id issue not found/,
      );

      const a = await client.request<{ id: string }>({
        op: 'issue.create',
        issue: { title: 'Root issue A', assigneeId: 'root', priority: 0 },
      });
      const b = await client.request<{ id: string }>({
        op: 'issue.create',
        issue: { title: 'Child issue B', assigneeId: 'root', parentId: a.id, priority: 4 },
      });
      const c = await client.request<{ id: string }>({
        op: 'issue.create',
        issue: { title: 'Grandchild issue C', assigneeId: 'root', parentId: b.id, priority: 2 },
      });

      // Priority validation on issue.update
      for (const badPriority of [-1, 5, 2.2]) {
        await assert.rejects(
          () =>
            client.request({
              op: 'issue.update',
              issue: { id: a.id, priority: badPriority },
            }),
          /priority must be an integer from 0 to 4/,
        );
      }

      // Missing parent_id on issue.update
      await assert.rejects(
        () =>
          client.request({
            op: 'issue.update',
            issue: { id: a.id, parentId: 'I888888' },
          }),
        /parent_id issue not found/,
      );

      // Self-parent cycle: A -> A
      await assert.rejects(
        () =>
          client.request({
            op: 'issue.update',
            issue: { id: a.id, parentId: a.id },
          }),
        /parent_id would create an ancestor cycle/,
      );

      // 2-hop cycle: A -> B -> A
      await assert.rejects(
        () =>
          client.request({
            op: 'issue.update',
            issue: { id: a.id, parentId: b.id },
          }),
        /parent_id would create an ancestor cycle/,
      );

      // 3-hop cycle: A -> C -> B -> A
      await assert.rejects(
        () =>
          client.request({
            op: 'issue.update',
            issue: { id: a.id, parentId: c.id },
          }),
        /parent_id would create an ancestor cycle/,
      );

      // Valid reparenting (C directly under A, then detaching C to null) succeeds
      await client.request({
        op: 'issue.update',
        issue: { id: c.id, parentId: a.id },
      });
      const cRow = k.db.raw.prepare('SELECT parent_id FROM issues WHERE id = ?').get(c.id) as {
        parent_id: string | null;
      };
      assert.equal(cRow.parent_id, a.id);

      await client.request({
        op: 'issue.update',
        issue: { id: c.id, parentId: null },
      });
      const cDetached = k.db.raw.prepare('SELECT parent_id FROM issues WHERE id = ?').get(c.id) as {
        parent_id: string | null;
      };
      assert.equal(cDetached.parent_id, null);
    } finally {
      await k.cleanup();
    }
  });

  it('preserves root periodic timers on done close, cancels them on cancelled close, and still cancels non-periodic/worker timers', async () => {
    const k = await startTestKernel({ serverOptions: { disableTimers: true } });
    try {
      const { client, db } = k;
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'root', kind: 'root', name: 'Master', status: 'idle' },
      });
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Primary', status: 'idle' },
      });
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'worker-1', kind: 'worker', name: 'Worker 1', parentId: 'root', status: 'idle' },
      });

      const doneIssue = await client.request<{ id: string }>({
        op: 'issue.create',
        issue: { title: 'Recurring health check', assigneeId: 'root' },
      });
      const cancelledIssue = await client.request<{ id: string }>({
        op: 'issue.create',
        issue: { title: 'Cancelled recurring check', assigneeId: 'root' },
      });

      const futureAt = Date.now() + 300_000;
      const periodicSchedule = { kind: 'periodic', everyMs: 600_000, label: 'every 10m' };

      const rootPeriodicDone = await client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          senderId: 'worker-1',
          targetActorId: 'root',
          kind: 'post',
          refId: doneIssue.id,
          deliverAt: futureAt,
          payload: { text: 'root periodic ping', _schedule: periodicSchedule },
        },
      });
      const namedRootPeriodicDone = await client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          senderId: 'worker-1',
          targetActorId: 'agent1',
          kind: 'post',
          refId: doneIssue.id,
          deliverAt: futureAt,
          payload: { text: 'named root periodic ping', _schedule: periodicSchedule },
        },
      });
      const workerPeriodicDone = await client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          senderId: 'root',
          targetActorId: 'worker-1',
          kind: 'post',
          refId: doneIssue.id,
          deliverAt: futureAt,
          payload: { text: 'worker periodic ping', _schedule: periodicSchedule },
        },
      });
      const rootOneShotDone = await client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          senderId: 'root',
          targetActorId: 'root',
          kind: 'post',
          refId: doneIssue.id,
          deliverAt: futureAt,
          payload: { text: 'root one-shot delayed reminder' },
        },
      });
      const rootPeriodicCancelled = await client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          senderId: 'worker-1',
          targetActorId: 'root',
          kind: 'post',
          refId: cancelledIssue.id,
          deliverAt: futureAt,
          payload: { text: 'periodic on cancelled issue', _schedule: periodicSchedule },
        },
      });

      // Close first issue as done -> root periodic timers survive; worker periodic & one-shot cancel
      await client.request({
        op: 'issue.update',
        issue: { id: doneIssue.id, status: 'done' },
      });
      // Close second issue as cancelled -> even root periodic timer is cancelled
      await client.request({
        op: 'issue.update',
        issue: { id: cancelledIssue.id, status: 'cancelled' },
      });

      const readRow = (seq: number) =>
        db.raw.prepare('SELECT drained_at, payload FROM inbox WHERE seq = ?').get(seq) as {
          drained_at: number | null;
          payload: string;
        };

      assert.equal(readRow(rootPeriodicDone.inboxSeq).drained_at, null, 'root periodic timer must survive done close');
      assert.equal(
        readRow(namedRootPeriodicDone.inboxSeq).drained_at,
        null,
        'named root-kind periodic timer must survive done close',
      );
      assert.notEqual(
        readRow(workerPeriodicDone.inboxSeq).drained_at,
        null,
        'worker-targeted periodic timer must be cancelled on done close',
      );
      assert.notEqual(
        readRow(rootOneShotDone.inboxSeq).drained_at,
        null,
        'one-shot delayed timer must be cancelled on done close',
      );
      assert.notEqual(
        readRow(rootPeriodicCancelled.inboxSeq).drained_at,
        null,
        'root periodic timer must be cancelled on cancelled close',
      );
    } finally {
      await k.cleanup();
    }
  });

  it('keeps root periodic timers firing after sender worker exits while still cancelling worker-targeted periodic timers', async () => {
    const k = await startTestKernel();
    try {
      const { client, db } = k;
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'root', kind: 'root', name: 'Master', status: 'idle' },
      });
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'worker-sender', kind: 'worker', name: 'Sender', parentId: 'root', status: 'idle' },
      });
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'worker-target', kind: 'worker', name: 'Target', parentId: 'root', status: 'idle' },
      });

      const doneIssue = await client.request<{ id: string }>({
        op: 'issue.create',
        issue: { title: 'Done recurring issue', assigneeId: 'root' },
      });

      const dueAt = Date.now() + 180;
      const rootTimer = await client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          senderId: 'worker-sender',
          targetActorId: 'root',
          kind: 'post',
          refId: doneIssue.id,
          deliverAt: dueAt,
          payload: {
            text: 'periodic heartbeat for root',
            _schedule: { kind: 'periodic', everyMs: 600_000, label: 'every 10m' },
          },
        },
      });
      const workerTimer = await client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          senderId: 'worker-sender',
          targetActorId: 'worker-target',
          kind: 'post',
          deliverAt: dueAt,
          payload: {
            text: 'periodic heartbeat for worker',
            _schedule: { kind: 'periodic', everyMs: 600_000, label: 'every 10m' },
          },
        },
      });

      // Close issue as done AND mark sender worker as exited cleanly BEFORE the periodic timer fires
      await client.request({
        op: 'issue.update',
        issue: { id: doneIssue.id, status: 'done' },
      });
      await client.request({
        op: 'actor.patch',
        actorId: 'worker-sender',
        patch: { status: 'exited' },
      });

      // Wait for scheduler to process both due periodic rows:
      // - root timer must fire & schedule its next periodic recurrence (not cancelled)
      // - worker-target timer must be auto-cancelled because its sender is terminal
      await waitFor(() => {
        const rootNext = db.raw
          .prepare(
            `SELECT COUNT(*) AS cnt FROM inbox
             WHERE target_actor_id = 'root' AND seq > ? AND drained_at IS NULL`,
          )
          .get(rootTimer.inboxSeq) as { cnt: number };
        const workerRow = db.raw
          .prepare('SELECT drained_at, payload FROM inbox WHERE seq = ?')
          .get(workerTimer.inboxSeq) as { drained_at: number | null; payload: string };
        return rootNext.cnt >= 1 && workerRow.drained_at !== null;
      }, 4_000);

      const rootRow = db.raw
        .prepare('SELECT drained_at, payload FROM inbox WHERE seq = ?')
        .get(rootTimer.inboxSeq) as { drained_at: number | null; payload: string };
      assert.equal(rootRow.drained_at, null, 'root periodic timer must remain deliverable (not auto-cancelled)');
      assert.notEqual(JSON.parse(rootRow.payload).cancelled, true);

      const workerRow = db.raw
        .prepare('SELECT drained_at, payload FROM inbox WHERE seq = ?')
        .get(workerTimer.inboxSeq) as { drained_at: number | null; payload: string };
      assert.notEqual(workerRow.drained_at, null, 'worker-targeted periodic timer must cancel when sender exits');
      assert.equal(JSON.parse(workerRow.payload).cancelled, true);
    } finally {
      await k.cleanup();
    }
  });
});

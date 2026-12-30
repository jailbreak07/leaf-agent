import { seedAutopilot } from './helpers/fixtures.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  KernelClient,
  KernelServer,
  openKernelDb,
  openReadOnlyDb,
  parseDurationMs,
  parseWaitSpec,
  parseWhenTime,
  type WakeupEvent,
} from '../src/index.ts';
import { nextPeriodicTime } from '../src/scheduler/time-parser.ts';
import { makeTmpDir, startTestKernel, waitFor } from './helpers.ts';

describe('TimerScheduler: persistent when, waits, idle-sweep, and --cmd --every', () => {
  it('parses duration, when timestamps, and wait specs', () => {
    const now = 1_700_000_000_000;
    assert.equal(parseDurationMs('500ms'), 500);
    assert.equal(parseDurationMs('10s'), 10_000);
    assert.equal(parseDurationMs('30m'), 1_800_000);
    assert.equal(parseDurationMs('2h'), 7_200_000);
    assert.equal(parseDurationMs('1d'), 86_400_000);

    assert.equal(parseWhenTime('250ms', now), now + 250);
    assert.equal(parseWhenTime(now + 1000, now), now + 1000);
    assert.equal(parseWhenTime(String(now + 5000), now), now + 5000);

    const wIssue = parseWaitSpec('issue:I42', now);
    assert.deepEqual(wIssue, { waitKind: 'issue', targetId: 'I42', untilAt: null });

    const wAgent = parseWaitSpec('agent:a9', now);
    assert.deepEqual(wAgent, { waitKind: 'agent', targetId: 'a9', untilAt: null });

    const wUntil = parseWaitSpec('until:200ms', now);
    assert.deepEqual(wUntil, { waitKind: 'until', targetId: null, untilAt: now + 200 });

    const wOwner = parseWaitSpec('owner', now);
    assert.deepEqual(wOwner, { waitKind: 'owner', targetId: 'user', untilAt: null });
  });

  it('wakes deferred and parked issues on time with idle sweep off, using fresh bounded context', async () => {
    const k = await startTestKernel();
    try {
      const { db, client, server } = k;
      await client.request({ op: 'actor.upsert', actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle' } });
      const create = (title: string, deferUntil: number | null, meta = {}) => client.request<{ id: string }>({
        op: 'issue.create', issue: { title, assigneeId: 'agent1', deferUntil, meta },
      });
      const later = Date.now() + 60_000;
      const first = await create('Check build', later);
      const due = Date.now() + 350;
      const second = await create('Check logs', due + 150);
      const cancelled = await create('Cancelled', due + 50);
      await client.request({ op: 'issue.update', issue: { id: cancelled.id, deferUntil: -1 } });
      await client.request({ op: 'issue.update', issue: {
        id: first.id, deferUntil: due, meta: { stage: 'parked', revisitAt: due },
      } });
      await client.request({ op: 'issue.update', issue: { id: first.id, body: 'Review output.\n' + '🕓'.repeat(400) } });
      for (const [text, delay] of [['Initial note', 0], ['Wait for CI then report', 0], ['Future note', 60_000]] as const) {
        await client.request({ op: 'inbox.post', message: {
          senderId: 'agent1', targetActorId: 'agent1', kind: 'issue_say', refId: first.id,
          readUrgency: 'next', payload: { text }, deliverAt: Date.now() + delay,
        } });
      }
      const parkedAt = due + 250;
      const parked = await create('Parked', null, { stage: 'parked', revisitAt: { at: new Date(parkedAt).toISOString() } });
      const wakeups: WakeupEvent[] = [];
      server.scheduler.onWakeup(ev => wakeups.push(ev));
      const read = () => db.raw.prepare("SELECT ref_id, created_at, payload FROM inbox WHERE kind='issue.revisit' ORDER BY seq").all();
      await waitFor(() => read().length >= 3, 3_000);
      assert.equal(server.timers.getMetrics().totalIdleSweeps, 0);
      assert.ok(wakeups.some(ev => ev.actorId === 'agent1'));
      const rows = read();
      assert.deepEqual(rows.map(r => r.ref_id), [first.id, second.id, parked.id]);
      for (const [i, deadline] of [due, due + 150, parkedAt].entries()) {
        assert.ok(Number(rows[i]!.created_at) >= deadline);
      }
      const payload = JSON.parse(String(rows[0]!.payload));
      assert.equal(payload.deferUntil, due);
      assert.equal(payload.latestComment, 'Wait for CI then report');
      assert.equal(payload.overview, 'Review output. ' + '🕓'.repeat(305) + '…');
      assert.deepEqual((await server.timers.sweepIdleProjects()).revisitedIssues, []);
      assert.equal(read().length, 3);
      assert.equal(db.raw.prepare('SELECT defer_until FROM issues WHERE id=?').get(cancelled.id)?.defer_until, -1);
    } finally {
      await k.cleanup();
    }
  });

  it('rehydrates overdue issues on restart and skips blocked deadlines without starving later work', async () => {
    const dir = makeTmpDir();
    try {
      const k = await startTestKernel({ dir, serverOptions: { disableTimers: true } });
      try {
        await k.client.request({ op: 'actor.upsert', actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle' } });
        for (let n = 1; n <= 3; n++) {
          await k.client.request({ op: 'issue.create', issue: {
            title: 'Revisit ' + n, assigneeId: 'agent1', deferUntil: Date.now() + (n === 3 ? 400 : -500),
          }, addBlockers: n === 2 ? ['I1'] : [] });
        }
        assert.equal(k.db.raw.prepare("SELECT 1 FROM inbox WHERE kind='issue.revisit'").get(), undefined);
      } finally {
        await k.cleanup();
      }
      const restarted = await startTestKernel({ dir });
      try {
        const read = () => restarted.db.raw.prepare("SELECT ref_id FROM inbox WHERE kind='issue.revisit' ORDER BY seq").all();
        await waitFor(() => read().length >= 2, 3_000);
        assert.deepEqual(read().map(row => row.ref_id), ['I1', 'I3']);
        assert.equal(restarted.server.timers.getMetrics().totalIdleSweeps, 0);
      } finally {
        await restarted.cleanup();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('drains more than one batch of overdue issues without manual sweeps', async () => {
    const k = await startTestKernel({
      seed(db) {
        const now = Date.now();
        db.raw.prepare("INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('agent1', 'root', 'Master', 'idle', ?)").run(now);
        const insert = db.raw.prepare(`INSERT INTO issues
          (id, num, title, status, assignee_id, defer_until, created_at, updated_at)
          VALUES (?, ?, 'Check progress', 'doing', 'agent1', ?, ?, ?)`);
        for (let n = 1; n <= 51; n++) insert.run('I' + n, n, now - 100, now, now);
      },
    });
    try {
      const pending = k.db.raw.prepare('SELECT 1 FROM issues WHERE defer_until IS NOT NULL LIMIT 1');
      await waitFor(() => !pending.get());
      const row = k.db.raw.prepare("SELECT count(*) AS total, count(DISTINCT ref_id) AS ids FROM inbox WHERE kind='issue.revisit'").get();
      assert.equal(row?.total, 51);
      assert.equal(row?.ids, 51);
      assert.equal(k.server.timers.getMetrics().totalIdleSweeps, 0);
    } finally {
      await k.cleanup();
    }
  });

  it('rehydrates persistent when/deliver_at timers across kernel restart and supports dedupKey override', async () => {
    const dir = makeTmpDir();
    const dbPath = path.join(dir, 'state.db');
    const sockPath = path.join(dir, 'kernel.sock');

    // Kernel instance #1: schedule alarm + override same key
    const db1 = openKernelDb(dbPath);
    const server1 = new KernelServer(db1, {
      socketPath: sockPath,
      groupCommitMs: 1,
      idleSweepIntervalMs: 0,
    });
    const client1 = new KernelClient(sockPath);

    await server1.start();
    await client1.connect();

    const baseNow = Date.now();
    try {
      await client1.request({
        op: 'actor.upsert',
        actor: { id: 'a-timer', kind: 'worker', name: 'timer-worker' },
      });

      // Alarm 1 at +400ms with key 'alarm-k1'
      await client1.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'a-timer',
          senderId: 'a-timer',
          kind: 'alarm',
          payload: { version: 1 },
          deliverAt: baseNow + 400,
          dedupKey: 'alarm-k1',
        },
      });

      // Override same key 'alarm-k1' with later deliverAt (+1400ms) so kernel restart stays well ahead of fire time under load
      await client1.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'a-timer',
          senderId: 'a-timer',
          kind: 'alarm',
          payload: { version: 2 },
          deliverAt: baseNow + 1400,
          dedupKey: 'alarm-k1',
        },
      });
    } finally {
      await client1.close();
      await server1.close();
      db1.close();
    }

    // Kernel instance #2 restarts on the same state.db
    const db2 = openKernelDb(dbPath);
    const server2 = new KernelServer(db2, {
      socketPath: sockPath,
      groupCommitMs: 1,
      idleSweepIntervalMs: 0,
    });
    const wakeups: WakeupEvent[] = [];
    server2.scheduler.onWakeup((ev) => wakeups.push(ev));

    await server2.start();
    try {
      // Should have 1 armed inbox timer rehydrated from state.db (old dedup row was deleted)
      assert.equal(server2.timers.getMetrics().armedInboxTimers, 1);
      assert.equal(wakeups.length, 0);

      await waitFor(() => wakeups.some((w) => w.actorId === 'a-timer' && w.reason === 'timer'), 5000);

      const firedAt = Date.now();
      assert.ok(firedAt >= baseNow + 1350, `Expected alarm v2 to fire >= +1350ms, got +${firedAt - baseNow}ms`);

      const ro = openReadOnlyDb(dbPath);
      try {
        const rows = ro
          .prepare(`SELECT payload FROM inbox WHERE target_actor_id = 'a-timer' AND drained_at IS NULL`)
          .all() as Array<{ payload: string }>;
        assert.equal(rows.length, 1);
        assert.equal(JSON.parse(rows[0].payload).version, 2);
      } finally {
        ro.close();
      }
    } finally {
      await server2.close();
      db2.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('wakes actors when waits (issue, agent, until) are satisfied and carries next hint', async () => {
    const dir = makeTmpDir();
    const dbPath = path.join(dir, 'state.db');
    const sockPath = path.join(dir, 'kernel.sock');
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, {
      socketPath: sockPath,
      groupCommitMs: 1,
      idleSweepIntervalMs: 0,
    });
    const client = new KernelClient(sockPath);

    const wakeups: WakeupEvent[] = [];
    server.scheduler.onWakeup((ev) => wakeups.push(ev));

    await server.start();
    await client.connect();

    try {
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'waiter', kind: 'worker', name: 'waiter' },
      });
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'child1', kind: 'worker', name: 'child1', status: 'running' },
      });
      await client.request({
        op: 'issue.create',
        issue: { id: 'I10', num: 10, title: 'Tracked issue' },
      });

      // 1. Register wait on issue:I10
      const w1 = await client.request<{ id: string; status: string }>({
        op: 'wait.register',
        wait: {
          actorId: 'waiter',
          waitKind: 'issue',
          targetId: 'I10',
          nextHint: 'proceed after I10 closes',
        },
      });
      assert.equal(w1.status, 'waiting');

      // 2. Register wait on agent:child1
      const w2 = await client.request<{ id: string; status: string }>({
        op: 'wait.register',
        wait: {
          actorId: 'waiter',
          waitKind: 'agent',
          targetId: 'child1',
          nextHint: 'merge child1 result',
        },
      });
      assert.equal(w2.status, 'waiting');

      // 3. Register wait on until:+100ms
      const w3 = await client.request<{ id: string; status: string }>({
        op: 'wait.register',
        wait: {
          actorId: 'waiter',
          waitKind: 'until',
          untilAt: Date.now() + 100,
          nextHint: 'check deployment health',
        },
      });
      assert.equal(w3.status, 'waiting');

      // Trigger issue close
      await client.request({
        op: 'issue.update',
        issue: { id: 'I10', status: 'done' },
      });

      // Trigger agent exit
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'child1', kind: 'worker', name: 'child1', status: 'exited' },
      });

      // Wait for all 3 wait.satisfied wakeups
      await waitFor(
        () => wakeups.filter((w) => w.actorId === 'waiter' && w.reason === 'wait.satisfied').length >= 3,
        2000,
      );

      const ro = openReadOnlyDb(dbPath);
      try {
        const msgs = ro
          .prepare(`SELECT kind, payload FROM inbox WHERE target_actor_id = 'waiter' AND kind = 'wait.satisfied' ORDER BY seq ASC`)
          .all() as Array<{ kind: string; payload: string }>;
        assert.equal(msgs.length, 3);
        const nextHints = msgs.map((m) => JSON.parse(m.payload).next).sort();
        assert.deepEqual(nextHints, [
          'check deployment health',
          'merge child1 result',
          'proceed after I10 closes',
        ]);
      } finally {
        ro.close();
      }
    } finally {
      await client.close();
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('sweeps idle roots with ready issues and skips blocked, legacy project, or already-notified actors', async () => {
    const dir = makeTmpDir();
    const dbPath = path.join(dir, 'state.db');
    const sockPath = path.join(dir, 'kernel.sock');
    const db = openKernelDb(dbPath);
    seedAutopilot(db.raw);
    const server = new KernelServer(db, {
      socketPath: sockPath,
      groupCommitMs: 1,
      idleSweepIntervalMs: 0,
    });
    const client = new KernelClient(sockPath);

    const wakeups: WakeupEvent[] = [];
    server.scheduler.onWakeup((ev) => wakeups.push(ev));

    await server.start();
    await client.connect();

    try {
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'root-ready', kind: 'root', name: 'ready', status: 'idle' },
      });
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'root-blocked', kind: 'root', name: 'blocked', status: 'idle' },
      });
      // Legacy project row seeded via SQLite must be ignored by S5 root-only idle_sweep
      db.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, status, updated_at)
           VALUES ('proj-legacy', 'worker', 'legacy', 'idle', ?)`,
        )
        .run(Date.now());
      await client.request({
        op: 'issue.create',
        issue: { id: 'I1', num: 1, title: 'Ready work', assigneeId: 'root-ready' },
      });
      await client.request({
        op: 'issue.create',
        issue: { id: 'I2', num: 2, title: 'Blocker', ownerSignal: 'needs_decision' },
      });
      await client.request({
        op: 'issue.create',
        issue: { id: 'I3', num: 3, title: 'Blocked work', assigneeId: 'root-blocked' },
      });
      await client.request({
        op: 'issue.create',
        issue: { id: 'I4', num: 4, title: 'Legacy project ready work', projectId: 'proj-legacy', assigneeId: 'proj-legacy' },
      });
      await client.request({
        op: 'issue.dep.add',
        issueId: 'I3',
        blockedById: 'I2',
      });

      const sweep1 = await server.timers.sweepIdleProjects();
      assert.deepEqual(sweep1.wokenProjects, ['root-ready']);
      assert.ok(wakeups.some((w) => w.actorId === 'root-ready' && w.reason === 'idle_sweep'));
      assert.ok(!wakeups.some((w) => w.actorId === 'root-blocked'));
      assert.ok(!wakeups.some((w) => w.actorId === 'proj-legacy'));

      // Second sweep without draining should NOT re-wake root-ready
      const sweep2 = await server.timers.sweepIdleProjects();
      assert.deepEqual(sweep2.wokenProjects, []);
    } finally {
      await client.close();
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('idle_sweep skips parked issues, user-assigned issues, future wakeAt/revisitAt issues, held roots, and roots with active waits', async () => {
    const dir = makeTmpDir();
    const dbPath = path.join(dir, 'state.db');
    const sockPath = path.join(dir, 'kernel.sock');
    const db = openKernelDb(dbPath);
    seedAutopilot(db.raw);
    const server = new KernelServer(db, {
      socketPath: sockPath,
      groupCommitMs: 1,
      idleSweepIntervalMs: 0,
    });
    const client = new KernelClient(sockPath);

    await server.start();
    await client.connect();

    try {
      const now = Date.now();
      const futureAt = now + 3_600_000;

      // 1. Root with only parked issues -> MUST NOT wake
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'root-parked', kind: 'root', name: 'agent-content', status: 'idle' },
      });
      await client.request({
        op: 'issue.create',
        issue: {
          id: 'I1914',
          num: 1914,
          title: 'Parked learning pack',
          assigneeId: 'root-parked',
          meta: { stage: 'parked', revisitAt: { at: futureAt } },
        },
      });

      // 2. Root with only user-assigned issue -> MUST NOT wake
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'root-user-owned', kind: 'root', name: 'owner-wait', status: 'idle' },
      });
      await client.request({
        op: 'issue.create',
        issue: {
          id: 'I3471',
          num: 3471,
          title: 'Needs Owner check',
          ownerSignal: 'needs_decision',
          meta: { stage: 'todo', need: 'do' },
        },
      });

      // 3. Root with only sleeping wakeAt issue -> MUST NOT wake until wakeAt <= now
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'root-sleeping', kind: 'root', name: 'sleeping-issue', status: 'idle' },
      });
      await client.request({
        op: 'issue.create',
        issue: {
          id: 'I2650',
          num: 2650,
          title: 'Sleeping until stop-loss date',
          assigneeId: 'root-sleeping',
          meta: { stage: 'doing', wakeAt: { at: futureAt } },
        },
      });

      // 4. Held root with a ready todo issue -> MUST NOT wake
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'root-held', kind: 'root', name: 'compliance', status: 'held' },
      });
      await client.request({
        op: 'issue.create',
        issue: {
          id: 'I441',
          num: 441,
          title: 'Held root issue',
          assigneeId: 'root-held',
          meta: { stage: 'todo' },
        },
      });

      // 5. Idle root with active actor_waits row -> MUST NOT wake
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'root-waiting', kind: 'root', name: 'waiting-root', status: 'idle' },
      });
      await client.request({
        op: 'issue.create',
        issue: {
          id: 'I500',
          num: 500,
          title: 'Issue on waiting root',
          assigneeId: 'root-waiting',
          meta: { stage: 'doing' },
        },
      });
      await client.request({
        op: 'wait.register',
        wait: {
          actorId: 'root-waiting',
          waitKind: 'until',
          untilAt: futureAt,
          nextHint: 'wait until scheduled check',
        },
      });

      // 6. Truly ready active root -> MUST wake
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'root-active', kind: 'root', name: 'active-root', status: 'idle' },
      });
      await client.request({
        op: 'issue.create',
        issue: {
          id: 'I600',
          num: 600,
          title: 'Actually ready task',
          assigneeId: 'root-active',
          meta: { stage: 'todo' },
        },
      });

      const sweepNow = await server.timers.sweepIdleProjects(now);
      assert.deepEqual(sweepNow.wokenProjects, ['root-active']);

      // Drain root-active's idle_sweep reminder and complete I600 so root-active is idle again
      // (remember S5 defers root idle_sweep while any root has an undrained immediate inbox item)
      db.raw
        .prepare(`UPDATE inbox SET drained_at = ? WHERE target_actor_id = 'root-active' AND drained_at IS NULL`)
        .run(now + 10);
      await client.request({
        op: 'issue.update',
        issue: { id: 'I600', status: 'done' },
      });

      // Once clock advances past wakeAt, root-sleeping becomes ready, while root-parked/root-user-owned/root-held/root-waiting still do NOT wake
      const sweepFuture = await server.timers.sweepIdleProjects(futureAt + 1000);
      assert.deepEqual(sweepFuture.wokenProjects, ['root-sleeping']);
    } finally {
      await client.close();
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('idle_sweep wakes root only (ignoring legacy project rows) for self, unassigned, or exited own-worker issues, and skips user/owner/foreign issues', async () => {
    const dir = makeTmpDir();
    const dbPath = path.join(dir, 'state.db');
    const sockPath = path.join(dir, 'kernel.sock');
    const db = openKernelDb(dbPath);
    seedAutopilot(db.raw);
    const server = new KernelServer(db, {
      socketPath: sockPath,
      groupCommitMs: 1,
      idleSweepIntervalMs: 0,
    });
    const client = new KernelClient(sockPath);

    await server.start();
    await client.connect();

    try {
      await client.request({ op: 'actor.upsert', actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle' } });
      await client.request({ op: 'actor.upsert', actor: { id: 'root-other', kind: 'root', name: 'OtherRoot', status: 'held' } });
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'worker-other', kind: 'worker', name: 'WOther', parentId: 'root-other', status: 'exited' },
      });
      // Legacy project row seeded via SQLite must NOT be woken by S5 root-only idle_sweep
      db.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, status, updated_at)
           VALUES ('proj-legacy', 'worker', 'LegacyProj', 'idle', ?)`,
        )
        .run(Date.now());

      // Issues with non-actionable assignees for agent1 (user, owner, another root, another root's exited worker, unknown, legacy project)
      const foreignAssignees = ['root-other', 'worker-other', 'unknown-actor'];
      for (let idx = 0; idx < foreignAssignees.length; idx += 1) {
        await client.request({
          op: 'issue.create',
          issue: {
            id: `IF${idx + 1}`,
            num: 700 + idx,
            title: `Foreign assignee ${foreignAssignees[idx]}`,
            assigneeId: foreignAssignees[idx]!,
          },
        });
      }
      await client.request({
        op: 'issue.create',
        issue: {
          id: 'IL1',
          num: 749,
          title: 'Legacy project issue',
          projectId: 'proj-legacy',
          assigneeId: 'proj-legacy',
        },
      });

      // Phase 1: ONLY foreign / legacy-project issues exist -> neither agent1 nor proj-legacy wakes
      const sweepForeignOnly = await server.timers.sweepIdleProjects();
      assert.deepEqual(sweepForeignOnly.wokenProjects, []);

      // Phase 2: Add self-assigned, unassigned, and exited own-worker issues -> agent1 wakes strictly for those 3
      await client.request({
        op: 'issue.create',
        issue: { id: 'IS1', num: 750, title: 'Self assigned', assigneeId: 'agent1' },
      });
      await client.request({
        op: 'issue.create',
        issue: { id: 'IU1', num: 751, title: 'Shared pool todo', assigneeId: null },
      });
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'worker-own-dead', kind: 'worker', name: 'WOwn', parentId: 'agent1', status: 'exited' },
      });
      await client.request({
        op: 'issue.create',
        issue: { id: 'IO1', num: 752, title: 'Orphaned todo issue', status: 'todo', assigneeId: 'worker-own-dead' },
      });

      const sweep = await server.timers.sweepIdleProjects();
      assert.deepEqual(sweep.wokenProjects, ['agent1']);

      const rootSweepRow = db.raw
        .prepare(`SELECT payload FROM inbox WHERE target_actor_id = 'agent1' AND kind = 'idle_sweep' ORDER BY seq DESC LIMIT 1`)
        .get() as { payload: string } | undefined;
      assert.ok(rootSweepRow, 'expected idle_sweep reminder on root actor agent1');
      assert.deepEqual(
        [...(JSON.parse(rootSweepRow.payload) as { readyIssueIds: string[] }).readyIssueIds].sort(),
        ['IO1', 'IS1', 'IU1'],
      );
    } finally {
      await client.close();
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fires owner waits on user/im:* inbox replies and agent waits on target agent inbox replies', async () => {
    const dir = makeTmpDir();
    const dbPath = path.join(dir, 'state.db');
    const sockPath = path.join(dir, 'kernel.sock');

    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, {
      socketPath: sockPath,
      groupCommitMs: 1,
      idleSweepIntervalMs: 0,
    });
    const client = new KernelClient(sockPath);

    await server.start();
    await client.connect();

    try {
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'projA', kind: 'root', name: 'projA', status: 'idle' },
      });
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'projB', kind: 'root', name: 'projB', status: 'idle' },
      });
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'workerB', kind: 'worker', name: 'workerB', status: 'idle' },
      });
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'workerC', kind: 'worker', name: 'workerC', status: 'running' },
      });

      const wOwnerA = await client.request<{ id: number }>({
        op: 'wait.register',
        wait: { actorId: 'projA', waitKind: 'owner', targetId: 'user', nextHint: 'wait owner' },
      });
      const wOwnerB = await client.request<{ id: number }>({
        op: 'wait.register',
        wait: { actorId: 'projB', waitKind: 'owner', targetId: 'user', nextHint: 'wait owner B' },
      });
      const wAgentA = await client.request<{ id: number }>({
        op: 'wait.register',
        wait: { actorId: 'projA', waitKind: 'agent', targetId: 'workerB', nextHint: 'wait workerB' },
      });
      const wAgentOther = await client.request<{ id: number }>({
        op: 'wait.register',
        wait: { actorId: 'projA', waitKind: 'agent', targetId: 'workerC', nextHint: 'wait workerC' },
      });

      // 1. Feishu owner reply to projA fires projA's owner wait ONLY
      await client.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'projA',
          senderId: 'im:feishu:ou_owner_123',
          kind: 'message',
          payload: { text: 'go ahead' },
        },
      });

      // 2. workerB reply to projA fires projA's agent:workerB wait ONLY
      await client.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'projA',
          senderId: 'workerB',
          kind: 'message',
          payload: { text: 'done' },
        },
      });

      const ro = openReadOnlyDb(dbPath);
      try {
        const rows = ro
          .prepare('SELECT id, status, fired_at FROM actor_waits ORDER BY id ASC')
          .all() as Array<{ id: number; status: string; fired_at: number | null }>;
        const byId = new Map(rows.map((r) => [r.id, r]));

        assert.equal(byId.get(wOwnerA.id)?.status, 'fired');
        assert.ok((byId.get(wOwnerA.id)?.fired_at ?? 0) > 0);
        assert.equal(byId.get(wOwnerB.id)?.status, 'waiting');
        assert.equal(byId.get(wAgentA.id)?.status, 'fired');
        assert.ok((byId.get(wAgentA.id)?.fired_at ?? 0) > 0);
        assert.equal(byId.get(wAgentOther.id)?.status, 'waiting');
      } finally {
        ro.close();
      }
    } finally {
      await client.close();
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

{
  const local = (day: number, hour = 9, minute = 0) => new Date(2026, 11, day, hour, minute).getTime();

  it('rolls back the first delivery if the successor cannot be written', async (t) => {
    const k = await startTestKernel();
    t.after(k.cleanup);
    k.db.raw.exec(`
      CREATE TEMP TRIGGER reject_successor BEFORE INSERT ON inbox WHEN NEW.deliver_at > NEW.created_at
      BEGIN SELECT RAISE(ABORT, 'successor rejected'); END;
    `);
    await assert.rejects(k.client.request({
      op: 'inbox.post',
      message: { targetActorId: 'user', senderId: 'agent1', kind: 'message', payload: { when: '0s every 1h' } },
    }), /successor rejected/);
    assert.equal(k.db.raw.prepare("SELECT count(*) AS n FROM inbox WHERE target_actor_id = 'user'").get()?.n, 0);
    assert.equal(k.server.timers.getMetrics().armedInboxTimers, 0);
  });

  it('commits immediate periodic successors before consumption and restores each exactly once', async (t) => {
    const dir = makeTmpDir();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const start = local(20) + 60;
    let now = start;
    t.mock.method(Date, 'now', () => now);
    const hour = 3_600_000;
    const past = start - 2 * 24 * hour - 60_000;
    const cases = [
      { target: 'daily', when: '0s every 1h', next: start + hour },
      { target: 'user', when: `${new Date(past).toISOString()} every 1d`, next: past + 3 * 24 * hour },
      { target: 'user', when: '09:00 every 1d', deliverAt: local(20), next: local(21) },
    ];
    let k = await startTestKernel({ dir });
    const rows = () => k.db.raw.prepare(`
      SELECT seq, delivered_at, deliver_at, drained_at, dedup_key, json_extract(payload, '$._schedule.rearmed') AS rearmed
      FROM inbox WHERE json_extract(payload, '$.when') = ? ORDER BY seq
    `);
    try {
      await k.client.request({ op: 'actor.upsert', actor: { id: 'daily', kind: 'root', name: 'daily' } });
      const turnId = 'creating-turn';
      const { leaseEpoch } = await k.client.request<{ leaseEpoch: number }>({ op: 'turn.acquire', actorId: 'daily', turnId });
      for (const { target, when, deliverAt, next } of cases) {
        const { inboxSeq } = await k.client.request<{ inboxSeq: number }>({
          op: 'inbox.post',
          message: { targetActorId: target, senderId: 'daily', kind: 'message', deliverAt, dedupKey: when, turnId, leaseEpoch, payload: { when, turnId } },
        });
        const pair = rows().all(when);
        assert.equal(pair.length, 2);
        assert.partialDeepStrictEqual(pair[0], { seq: inboxSeq, delivered_at: start, dedup_key: null, rearmed: 1 });
        assert.partialDeepStrictEqual(pair[1], { deliver_at: next, delivered_at: null, dedup_key: when, rearmed: null });
        // Leave the clock reminder seen but undrained, like Console without an IM receipt.
        if (target === 'user') await k.client.request({ op: 'inbox.seen', seqs: [inboxSeq] });
        if (!deliverAt) await k.client.request({ op: 'inbox.drain', seqs: [inboxSeq], ownerActorId: target });
      }
      assert.equal(k.server.timers.getMetrics().armedInboxTimers, 3);
      await k.client.request({ op: 'turn.release', actorId: 'daily', turnId, leaseEpoch });
      await k.cleanup();
      now += hour;
      k = await startTestKernel({ dir });
      await k.client.request({ op: 'inbox.drain', seqs: [] }); // flush hydration writes
      assert.deepEqual(rows().all(cases[0].when).map(r => [r.deliver_at, r.delivered_at, r.drained_at]), [
        [start, start, start], [now, now, null], [now + hour, null, null],
      ]);
      for (const { when, next } of cases.slice(1)) {
        const pair = rows().all(when);
        assert.equal(pair.length, 2);
        assert.equal(pair[1].deliver_at, next);
      }
      assert.equal(k.server.timers.getMetrics().armedInboxTimers, 3);
    } finally {
      await k.cleanup();
    }
  });

  it('keeps the daily clock through late restarts, on-time delivery and missed days', async (t) => {
    const dir = makeTmpDir();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const socketPath = path.join(dir, 'kernel.sock');
    let now = local(20, 8, 50);
    t.mock.method(Date, 'now', () => now);
    async function boot(at: number, expected: number[]) {
      now = at;
      const db = openKernelDb(path.join(dir, 'state.db'));
      const server = new KernelServer(db, { socketPath, groupCommitMs: 1, idleSweepIntervalMs: 0 });
      const client = new KernelClient(socketPath);
      try {
        await server.start();
        await client.connect();
        if (expected.length === 1) {
          await client.request({ op: 'actor.upsert', actor: { id: 'daily', kind: 'worker', name: 'daily' } });
          await client.request({
            op: 'inbox.post',
            message: {
              targetActorId: 'daily', senderId: 'daily', kind: 'message',
              payload: { body: 'test', when: '09:00 every 1d' },
            },
          });
        }
        const query = db.raw.prepare("SELECT deliver_at FROM inbox WHERE target_actor_id = 'daily' ORDER BY seq");
        // Date.now is frozen, so bound the wait by attempts.
        for (let i = 0; i < 200 && query.all().length < expected.length; i++) await sleep(10);
        assert.deepEqual(query.all().map(row => row.deliver_at), expected);
      } finally {
        await client.close();
        await server.close();
        db.close();
      }
    }
    await boot(now, [local(20)]);
    await boot(local(20, 14, 30), [local(20), local(21)]);
    await boot(local(20, 15), [local(20), local(21)]);
    await boot(local(21, 14, 31), [local(20), local(21), local(22)]);
    await boot(local(22), [local(20), local(21), local(22), local(23)]);
    await boot(local(26, 8), [local(20), local(21), local(22), local(23), local(26)]);
  });

  it('skips whole periods for anchored starts and preserves relative intervals', () => {
    const day = 86_400_000;
    assert.equal(nextPeriodicTime(local(20), local(23, 15), 2 * day, '09:00 every 2d'), local(24));
    assert.equal(nextPeriodicTime(local(20), local(24), 2 * day, '09:00 every 2d'), local(26));
    assert.equal(nextPeriodicTime(local(20), local(20, 14, 31), 7_200_000, '09:00 every 2h'), local(20, 15));
    for (const raw of ['every 10m', '10m every 10m', '+10m every 10m']) {
      assert.equal(nextPeriodicTime(local(20), local(20, 14, 31), 600_000, raw), local(20, 14, 41));
    }
  });

  it('keeps local clock times across both DST transitions and restores a skipped clock hour', (t) => {
    const previous = process.env.TZ;
    t.after(() => {
      if (previous === undefined) delete process.env.TZ;
      else process.env.TZ = previous;
    });
    process.env.TZ = 'America/New_York';
    for (const [from, to, raw] of [
      ['2026-03-07T09:00-05:00', '2026-03-08T09:00-04:00', '09:00 every 1d'],
      ['2026-10-31T09:00-04:00', '2026-11-01T09:00-05:00', '09:00 every 1d'],
      ['2026-03-08T03:30-04:00', '2026-03-09T02:30-04:00', '02:30 every 1d'],
    ]) {
      const due = Date.parse(from);
      assert.equal(nextPeriodicTime(due, due, 86_400_000, raw), Date.parse(to));
    }
  });
}

import { seedAutopilot } from './helpers/fixtures.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  openKernelDb,
} from '../src/index.ts';
import {
  DEFAULT_DISCOVERY_PEAK_WINDOW_MS,
  DEFAULT_DISCOVERY_SHADOW_EVAL_THROTTLE_MS,
  DISCOVERY_TRIGGER_SHADOW_META_KEY,
  IdleProjectSweeper,
  type DiscoveryShadowEvent,
  type IdleSweepOptions,
} from '../src/scheduler/idle-sweep.ts';
import { TurnScheduler } from '../src/scheduler/turn-scheduler.ts';
import { GroupCommitQueue, SpendLedgerMap } from '../src/store/group-commit.ts';
import { makeTmpDir, startTestKernel } from './helpers.ts';

function extractShadowLogs(chunks: string[]): Array<Record<string, unknown>> {
  return chunks
    .flatMap((c) => c.split('\n'))
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      try {
        return JSON.parse(l) as Record<string, unknown>;
      } catch {
        return null;
      }
    })
    .filter((ev): ev is Record<string, unknown> => Boolean(ev && ev.event === 'discovery_trigger_shadow'));
}

function createShadowTestHarness(dir: string, opts: IdleSweepOptions = {}) {
  const db = openKernelDb(path.join(dir, 'state.db'));
  seedAutopilot(db.raw, true);
  const gq = new GroupCommitQueue(db, { windowMs: 1, maxBatchSize: 64 });
  const scheduler = new TurnScheduler(db, new SpendLedgerMap());
  const posted: Array<{ targetActorId: string; kind: string; payload: Record<string, unknown>; now: number }> = [];
  const logLines: string[] = [];
  let nextSeq = 1;
  let rejectPost = false;

  const sweeper = new IdleProjectSweeper(
    db,
    scheduler,
    {
      enqueueWrite: (fn) => gq.enqueue((_db, tx) => fn(tx)),
      postInboxInTx: (msg, now) => {
        if (rejectPost) throw Object.assign(new Error('root unavailable'), { code: 'FAILED_PRECONDITION' });
        const payloadObj = (msg.payload ?? {}) as Record<string, unknown>;
        const res = db.raw
          .prepare(
            `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, dedup_key, drained_at, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
          )
          .run(
            msg.targetActorId, msg.senderId, msg.kind, msg.refId ?? null,
            JSON.stringify(payloadObj), msg.readUrgency ?? 'normal', msg.deliverAt ?? now, msg.dedupKey ?? null, now,
          );
        posted.push({ targetActorId: msg.targetActorId, kind: msg.kind, payload: payloadObj, now });
        return { inboxSeq: Number(res.lastInsertRowid), syncSeq: nextSeq++ };
      },
    },
    0,
    { intervalMs: 0 },
    { logStream: { write: (chunk: string) => { logLines.push(chunk); return true; } }, ...opts },
  );

  const upsertActor = (
    id: string, kind: 'root' | 'worker', status: string, at: number,
    parentId: string | null = kind === 'worker' ? 'agent1' : null, issueId: string | null = null,
  ) => {
    db.raw
      .prepare(
        `INSERT INTO actors (id, kind, name, parent_id, status, issue_id, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET status = excluded.status, parent_id = excluded.parent_id, issue_id = excluded.issue_id, updated_at = excluded.updated_at`,
      )
      .run(id, kind, id, parentId, status, issueId, at);
  };

  return {
    db, gq, scheduler, sweeper, posted,
    setRejectPost(value: boolean) { rejectPost = value; },
    upsertActor,
    parseLoggedShadowEvents: () => extractShadowLogs(logLines) as unknown as DiscoveryShadowEvent[],
    readPersistedShadowEvents: (): DiscoveryShadowEvent[] => {
      const row = db.raw.prepare(`SELECT val FROM kernel_meta WHERE key = ? LIMIT 1`).get(DISCOVERY_TRIGGER_SHADOW_META_KEY) as { val: string } | undefined;
      return row?.val ? (JSON.parse(row.val) as DiscoveryShadowEvent[]) : [];
    },
    async close() {
      sweeper.close();
      await gq.close();
      db.close();
    },
  };
}

async function openWaveServer(dir: string, groupCommitMs = 2) {
  const h = await startTestKernel({
    dir,
    serverOptions: { groupCommitMs, idleSweepIntervalMs: 0, logStream: { write: () => true } },
  });
  seedAutopilot(h.db.raw, true);
  await h.client.request({ op: 'actor.upsert', actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle' } });

  const start = async (actorId: string) => {
    await h.client.request({ op: 'actor.upsert', actor: { id: actorId, kind: 'worker', name: actorId, parentId: 'agent1', status: 'idle' } });
    const turnId = 'turn-' + actorId;
    const lease = await h.client.request<{ ok: boolean; leaseEpoch: number }>({ op: 'turn.acquire', actorId, turnId });
    assert.equal(lease.ok, true);
    const identity = { actorId, turnId, leaseEpoch: lease.leaseEpoch };
    return {
      exit: () => h.client.request({ op: 'boundary.commit', boundary: { ...identity, actorStatus: 'exited', messages: [] } }),
      release: async () => {
        const result = await h.client.request<{ released: boolean }>({ op: 'turn.release', ...identity });
        assert.equal(result.released, true);
      },
    };
  };
  const hints = () => h.db.raw.prepare("SELECT seq FROM inbox WHERE target_actor_id = 'agent1' AND kind = 'discovery_hint' AND drained_at IS NULL").all();
  return {
    start, hints,
    flush: () => h.server.timers.flushDiscoveryShadowPersist(),
    state() {
      const row = h.db.raw.prepare("SELECT val FROM kernel_meta WHERE key = 'discovery_hint_state'").get();
      const { phase, peak } = JSON.parse(String(row?.val)).roots.agent1;
      return { phase, peak };
    },
    async drain() {
      const rows = hints();
      assert.equal(rows.length, 1);
      await h.client.request({ op: 'inbox.drain', seqs: [Number(rows[0]!.seq)] });
    },
    close: () => h.cleanup(),
  };
}

describe('discovery_trigger_shadow observation & live discovery_hint wave latching', () => {
  it('isolates roots, retries failed delivery and rolls back the inbox with the latch', async () => {
    const dir = makeTmpDir('leaf-discovery-retry-');
    const h = createShadowTestHarness(dir);
    const t = 3_000_000_000_000;
    try {
      for (const id of ['agent1', 'agent2']) {
        h.upsertActor(id, 'root', 'running', t);
        for (let i = 0; i < 4; i++) h.upsertActor(id + i, 'worker', 'running', t, id);
      }
      h.db.raw.exec(`
        INSERT INTO issues(id, num, title, status, assignee_id, created_at, updated_at) VALUES
        ('I1', 1, 'a', 'todo', 'agent2', 1, 1), ('I2', 2, 'b', 'todo', 'agent2', 1, 1),
        ('I3', 3, 'c', 'todo', 'agent2', 1, 1), ('I4', 4, 'd', 'todo', 'agent2', 1, 1);
      `);
      await h.sweeper.sweepIdleProjects(t);
      for (const id of ['agent1', 'agent2']) {
        for (let i = 0; i < 4; i++) h.upsertActor(id + i, 'worker', 'exited', t + 1, id);
      }
      h.upsertActor('agent1', 'root', 'held', t + 1);
      await h.sweeper.sweepIdleProjects(t + 1);
      assert.equal(h.posted.length, 0);

      h.upsertActor('agent1', 'root', 'running', t + 2);
      h.db.raw.exec(`CREATE TRIGGER fail_state BEFORE UPDATE ON kernel_meta WHEN NEW.key = 'discovery_hint_state' BEGIN SELECT RAISE(ABORT, 'rollback'); END;`);
      await h.sweeper.sweepIdleProjects(t + 2);
      const inbox = () => h.db.raw.prepare("SELECT target_actor_id FROM inbox WHERE kind='discovery_hint'").all().map((r) => r.target_actor_id);
      assert.deepEqual(inbox(), []);
      h.db.raw.exec('DROP TRIGGER fail_state');
      h.setRejectPost(true);
      await h.sweeper.sweepIdleProjects(t + 3);
      assert.deepEqual(inbox(), []);
      h.setRejectPost(false);
      await h.sweeper.sweepIdleProjects(t + 3);
      assert.deepEqual(inbox(), ['agent1']);
      h.db.raw.exec("DELETE FROM issues WHERE assignee_id='agent2'");
      await h.sweeper.sweepIdleProjects(t + 4);
      assert.deepEqual(inbox(), ['agent1', 'agent2']);
    } finally {
      await h.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('lets a committed ordinary release reminder cover the low even across a racing sweep', async () => {
    const dir = makeTmpDir('leaf-discovery-covered-');
    const h = createShadowTestHarness(dir);
    try {
      h.upsertActor('agent1', 'root', 'idle', 1);
      for (const id of ['a', 'b', 'c']) h.upsertActor(id, 'worker', 'running', 1);
      h.db.raw.exec("INSERT INTO issues(id,num,title,status,assignee_id,created_at,updated_at) VALUES ('I1',1,'a','todo','agent1',1,1)");
      h.sweeper.observeActiveWorkers(1);
      h.upsertActor('a', 'worker', 'exited', 2);
      h.upsertActor('b', 'worker', 'exited', 2);
      h.sweeper.onWorkerTurnReleased('b', 2);
      await h.sweeper.sweepIdleProjects(3);
      h.db.raw.exec('UPDATE inbox SET drained_at=4');
      await h.sweeper.sweepIdleProjects(5);
      assert.deepEqual(h.posted.map((m) => m.kind), ['idle_sweep']);
    } finally {
      await h.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('Rule A: fires on active <= floor(peakActive30m / 2) even while root is busy and 0 ready issues, emits one live discovery_hint, excludes nested sub-workers, and expires 30m peak', async () => {
    const dir = makeTmpDir('leaf-discovery-rule-a-');
    const h = createShadowTestHarness(dir);
    assert.equal(DEFAULT_DISCOVERY_PEAK_WINDOW_MS, 30 * 60_000);
    const t0 = 2_500_000_000_000;
    try {
      h.upsertActor('agent1', 'root', 'running', t0, null);
      for (const id of ['w1', 'w2', 'w3', 'w4']) h.upsertActor(id, 'worker', 'running', t0, 'agent1');
      h.upsertActor('sub-1', 'worker', 'running', t0, 'w1');
      h.upsertActor('sub-2', 'worker', 'running', t0, 'w2');
      assert.deepEqual((await h.sweeper.sweepIdleProjects(t0)).wokenProjects, []);
      assert.equal(h.parseLoggedShadowEvents().length, 0);

      h.upsertActor('w1', 'worker', 'exited', t0 + 2 * 60_000, 'agent1');
      h.upsertActor('w2', 'worker', 'exited', t0 + 2 * 60_000, 'agent1');
      h.upsertActor('sub-1', 'worker', 'exited', t0 + 2 * 60_000, 'w1');
      h.upsertActor('sub-2', 'worker', 'exited', t0 + 2 * 60_000, 'w2');
      assert.deepEqual((await h.sweeper.sweepIdleProjects(t0 + 2 * 60_000)).wokenProjects, []);
      assert.equal(h.posted.length, 0, 'mid-wave drop must not emit live discovery_hint');

      const logged = h.parseLoggedShadowEvents();
      assert.equal(logged.length, 1);
      assert.deepEqual(logged[0], {
        rootId: 'agent1', event: 'discovery_trigger_shadow', ts: t0 + 2 * 60_000, rule: 'A',
        active: 2, peakActive30m: 4, readyTodoCount: 0, recentDispatch10m: 0, running5mCount: 0,
        halfRunning5m: false, reviewActiveCount: 0, halfReviewOrRework: false,
      });
      assert.deepEqual(h.readPersistedShadowEvents(), logged);
      const sqlRows = h.db.raw
        .prepare(`SELECT json_extract(e.value, '$.rule') AS rule, json_extract(e.value, '$.active') AS active, json_extract(e.value, '$.peakActive30m') AS peak FROM kernel_meta m, json_each(m.val) e WHERE m.key = ?`)
        .all(DISCOVERY_TRIGGER_SHADOW_META_KEY) as Array<{ rule: string; active: number; peak: number }>;
      assert.deepEqual(sqlRows.map((r) => ({ rule: r.rule, active: r.active, peak: r.peak })), [{ rule: 'A', active: 2, peak: 4 }]);

      h.upsertActor('w3', 'worker', 'exited', t0 + 3 * 60_000, 'agent1');
      h.upsertActor('w4', 'worker', 'exited', t0 + 3 * 60_000, 'agent1');
      assert.deepEqual((await h.sweeper.sweepIdleProjects(t0 + 3 * 60_000)).wokenProjects, []);
      assert.equal(h.posted.length, 1);
      assert.equal(h.posted[0]!.kind, 'discovery_hint');
      assert.equal(h.posted[0]!.targetActorId, 'agent1');
      assert.deepEqual(h.posted[0]!.payload.rules, ['A']);
      assert.equal(h.posted[0]!.payload.triggerReason, 'drained_to_zero');
      assert.equal(h.posted[0]!.payload.activeWorkers, 0);
      assert.equal(h.posted[0]!.payload.peakWorkers30m, 4);
      assert.equal(h.posted[0]!.payload.readyTodoCount, 0);

      const expiryDir = makeTmpDir('leaf-discovery-peak-expiry-');
      const hExpiry = createShadowTestHarness(expiryDir);
      try {
        hExpiry.upsertActor('agent1', 'root', 'running', t0, null);
        for (const id of ['w1', 'w2', 'w3', 'w4']) hExpiry.upsertActor(id, 'worker', 'running', t0, 'agent1');
        await hExpiry.sweeper.sweepIdleProjects(t0);
        hExpiry.upsertActor('w1', 'worker', 'exited', t0 + 31 * 60_000, 'agent1');
        hExpiry.upsertActor('w2', 'worker', 'exited', t0 + 31 * 60_000, 'agent1');
        hExpiry.upsertActor('w3', 'worker', 'exited', t0 + 30 * 60_000, 'agent1');
        hExpiry.upsertActor('w4', 'worker', 'exited', t0 + 30 * 60_000, 'agent1');
        await hExpiry.sweeper.sweepIdleProjects(t0 + 30 * 60_000 + 1_000);
        hExpiry.upsertActor('w3', 'worker', 'running', t0 + 31 * 60_000, 'agent1');
        hExpiry.upsertActor('w4', 'worker', 'running', t0 + 31 * 60_000, 'agent1');
        await hExpiry.sweeper.sweepIdleProjects(t0 + 31 * 60_000);
        assert.equal(hExpiry.parseLoggedShadowEvents().filter((e) => e.rule === 'A').length, 0);
      } finally {
        await hExpiry.close();
        fs.rmSync(expiryDir, { recursive: true, force: true });
      }
    } finally {
      await h.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('Rule B: accurately filters candidate todos, counts recentDispatch10m (excluding review briefs), and fires on halfRunning5m', async () => {
    const dir = makeTmpDir('leaf-discovery-rule-b-');
    const h = createShadowTestHarness(dir);
    const t0 = 2_600_000_000_000;
    try {
      h.upsertActor('agent1', 'root', 'running', t0, null);
      h.upsertActor('w1', 'worker', 'running', t0, 'agent1', 'I100');
      h.upsertActor('w2', 'worker', 'running', t0, 'agent1', null);
      h.upsertActor('w3', 'worker', 'running', t0, 'agent1', null);

      const insertIssue = (id: string, num: number, status: string, assigneeId: string | null, deferUntil: number | null = null, ownerSignal: string | null = 'quiet') => {
        h.db.raw.prepare(`INSERT INTO issues (id, num, title, status, priority, assignee_id, defer_until, owner_signal, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?)`)
          .run(id, num, `Issue ${id}`, status, assigneeId, deferUntil, ownerSignal, t0, t0);
      };
      insertIssue('I101', 101, 'todo', 'agent1');
      insertIssue('I100', 100, 'todo', 'agent1');
      insertIssue('I102', 102, 'doing', 'agent1');
      insertIssue('I103', 103, 'todo', 'agent1', null, 'needs_decision');
      insertIssue('I104', 104, 'todo', 'w2');
      insertIssue('I106', 106, 'todo', null, t0 + 60 * 60_000);
      insertIssue('I107', 107, 'todo', null);
      h.db.raw.prepare(`INSERT INTO issue_deps (issue_id, blocked_by_id, created_at) VALUES ('I107', 'I102', ?)`).run(t0);
      insertIssue('I109', 109, 'todo', 'agent1', null, 'needs_decision');
      insertIssue('I110', 110, 'todo', 'agent1', null, 'notify');
      const reqInboxSeq = Number(h.db.raw.prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, drained_at, created_at) VALUES ('user', 'agent1', 'issue_say', 'I110', '{"text":"Please decide"}', 'now', ?, NULL, ?)`).run(t0, t0).lastInsertRowid);
      h.db.raw.prepare(`INSERT INTO owner_requests (inbox_seq, issue_id, request_num, sender_id, summary, created_at, resolved_at) VALUES (?, 'I110', 1, 'agent1', 'Please decide', ?, NULL)`).run(reqInboxSeq, t0);

      const postInbox = (target: string, kind: string, payload: Record<string, unknown>, createdAt: number) => {
        h.db.raw.prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, drained_at, created_at) VALUES (?, 'agent1', ?, ?, 'normal', ?, NULL, ?)`).run(target, kind, JSON.stringify(payload), createdAt, createdAt);
      };
      postInbox('w1', 'delegate', { goal: 'Implement feature worker1' }, t0 + 60_000);
      postInbox('w2', 'delegate', { goal: 'Build parser module' }, t0 + 60_000);
      postInbox('w3', 'delegate', { goal: '冷审 I102 代码改动' }, t0 + 60_000);

      await h.sweeper.sweepIdleProjects(t0 + 6 * 60_000);
      assert.equal(h.parseLoggedShadowEvents().length, 0);

      await h.sweeper.sweepIdleProjects(t0 + 12 * 60_000);
      const events = h.parseLoggedShadowEvents();
      assert.equal(events.length, 1);
      assert.deepEqual(events[0], {
        rootId: 'agent1', event: 'discovery_trigger_shadow', ts: t0 + 12 * 60_000, rule: 'B',
        active: 3, peakActive30m: 3, readyTodoCount: 1, recentDispatch10m: 0, running5mCount: 3,
        halfRunning5m: true, reviewActiveCount: 1, halfReviewOrRework: false,
      });
      assert.equal(h.posted.length, 0);
    } finally {
      await h.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('Rule B: fires on halfReviewOrRework even when all active workers have been running < 5 minutes', async () => {
    const dir = makeTmpDir('leaf-discovery-rule-b-rev-');
    const h = createShadowTestHarness(dir);
    const t0 = 2_650_000_000_000;
    try {
      h.upsertActor('agent1', 'root', 'running', t0, null);
      for (const id of ['w1', 'w2', 'w3', 'w4']) h.upsertActor(id, 'worker', 'running', t0, 'agent1');
      const postBrief = (target: string, kind: string, goal: string) => {
        h.db.raw.prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, drained_at, created_at) VALUES (?, 'agent1', ?, ?, 'normal', ?, NULL, ?)`).run(target, kind, JSON.stringify({ goal }), t0, t0);
      };
      postBrief('w1', 'delegate', '盲审 R2 安全边界');
      postBrief('w2', 'message', '打回修净：补齐边界单测');
      postBrief('w3', 'delegate', 'Implement scheduler telemetry');
      postBrief('w4', 'message', 'Continue step 2');

      await h.sweeper.sweepIdleProjects(t0 + 60_000);
      const events = h.parseLoggedShadowEvents();
      assert.equal(events.length, 1);
      assert.equal(events[0]!.rule, 'B');
      assert.equal(events[0]!.active, 4);
      assert.equal(events[0]!.peakActive30m, 4);
      assert.equal(events[0]!.readyTodoCount, 0);
      assert.equal(events[0]!.recentDispatch10m, 1);
      assert.equal(events[0]!.halfRunning5m, false);
      assert.equal(events[0]!.reviewActiveCount, 2);
      assert.equal(events[0]!.halfReviewOrRework, true);
      assert.equal(h.posted.length, 0);
    } finally {
      await h.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps Rule B diagnostic, latches across time and restart, and rearms only on a real refill', async () => {
    const dir = makeTmpDir('leaf-discovery-wave-');
    const h = createShadowTestHarness(dir);
    let now = 3_000_000_000_000;
    const load = (count: number) => {
      for (let i = 0; i < 10; i++) h.upsertActor('w' + i, 'worker', i < count ? 'running' : 'exited', now);
    };
    try {
      h.upsertActor('agent1', 'root', 'running', now);
      load(10);
      await h.sweeper.sweepIdleProjects(now);
      now += 360_000;
      await h.sweeper.sweepIdleProjects(now);
      assert.deepEqual(h.parseLoggedShadowEvents().map((e) => e.rule), ['B']);
      assert.equal(h.posted.length, 0);
      await h.sweeper.sweepIdleProjects(++now);
      assert.deepEqual(h.parseLoggedShadowEvents().map((e) => e.rule), ['B']);

      load(2);
      h.sweeper.onWorkerTurnReleased('w2', ++now);
      await h.sweeper.flushDiscoveryShadowPersist();
      assert.equal(h.posted.length, 0);
      load(0);
      h.sweeper.onWorkerTurnReleased('w0', ++now);
      await h.sweeper.flushDiscoveryShadowPersist();
      assert.equal(h.posted.length, 1);
      assert.equal(h.posted[0]?.payload.activeWorkers, 0);
      assert.equal(h.posted[0]?.payload.peakWorkers30m, 10);
      h.db.raw.prepare('UPDATE inbox SET drained_at = ?').run(now);
      now += 120 * 60_000;
      await h.sweeper.sweepIdleProjects(now);
      assert.equal(h.posted.length, 1);
      h.sweeper.close();

      const restarted = createShadowTestHarness(dir);
      try {
        await restarted.sweeper.sweepIdleProjects(++now);
        assert.equal(restarted.posted.length, 0);
        load(8);
        restarted.sweeper.observeActiveWorkers(++now);
        load(4);
        restarted.sweeper.onWorkerTurnReleased('w4', ++now);
        await restarted.sweeper.sweepIdleProjects(++now);
        assert.equal(restarted.posted.length, 0);
        assert.deepEqual(restarted.parseLoggedShadowEvents().filter((e) => e.rule === 'A').map((e) => e.active), [4]);
        load(0);
        await restarted.sweeper.sweepIdleProjects(++now);
        assert.deepEqual(restarted.posted.map((m) => m.payload.peakWorkers30m), [8]);
        restarted.db.raw.prepare('UPDATE inbox SET drained_at = ?').run(now);
        await restarted.sweeper.sweepIdleProjects(++now);
        assert.equal(restarted.posted.length, 1);
        load(1);
        restarted.sweeper.observeActiveWorkers(++now);
        // An issue found and resolved within the round resets the empty-round counter.
        restarted.db.raw.exec("INSERT INTO issues(id,num,title,status,created_at,updated_at) VALUES ('I1',1,'found','done',1,1)");
        load(0);
        await restarted.sweeper.sweepIdleProjects(++now);
        assert.equal(restarted.posted.length, 2);
        assert.equal(restarted.posted[1]?.payload.peakWorkers30m, 1);
      } finally {
        await restarted.close();
      }
    } finally {
      await h.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('never fires when peakActive30m < 2, and records drained-to-zero waves (active === 0) when peakActive30m >= 2', async () => {
    const dir = makeTmpDir('leaf-discovery-guards-');
    const h = createShadowTestHarness(dir);
    const t0 = 2_800_000_000_000;
    try {
      h.upsertActor('agent1', 'root', 'idle', t0, null);
      h.upsertActor('w1', 'worker', 'running', t0, 'agent1');
      await h.sweeper.sweepIdleProjects(t0);
      await h.sweeper.sweepIdleProjects(t0 + 10 * 60_000);
      h.upsertActor('w1', 'worker', 'exited', t0 + 10 * 60_000 + 5_000, 'agent1');
      await h.sweeper.sweepIdleProjects(t0 + 10 * 60_000 + 5_000);
      assert.equal(h.parseLoggedShadowEvents().length, 0);

      for (const id of ['w1', 'w2', 'w3']) h.upsertActor(id, 'worker', 'running', t0 + 11 * 60_000, 'agent1');
      await h.sweeper.sweepIdleProjects(t0 + 11 * 60_000);
      for (const id of ['w1', 'w2', 'w3']) h.upsertActor(id, 'worker', 'exited', t0 + 17 * 60_000, 'agent1');
      await h.sweeper.sweepIdleProjects(t0 + 17 * 60_000);

      const events = h.parseLoggedShadowEvents();
      assert.deepEqual(
        events.map((e) => ({ rule: e.rule, active: e.active, peakActive30m: e.peakActive30m, halfRunning5m: e.halfRunning5m, halfReviewOrRework: e.halfReviewOrRework })),
        [
          { rule: 'A', active: 0, peakActive30m: 3, halfRunning5m: false, halfReviewOrRework: false },
          { rule: 'B', active: 0, peakActive30m: 3, halfRunning5m: false, halfReviewOrRework: false },
        ],
      );
      assert.deepEqual(h.readPersistedShadowEvents(), events);
    } finally {
      await h.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('records wave draining to zero inside 60s throttle window, respects readyTodoCount for Rule B at active === 0, and counts resolved/future owner_requests accurately', async () => {
    const dir = makeTmpDir('leaf-discovery-drain-zero-');
    const h = createShadowTestHarness(dir, { discoveryShadowEvalThrottleMs: 60_000 });
    const t0 = 2_850_000_000_000;
    try {
      h.upsertActor('agent1', 'root', 'running', t0, null);
      for (const id of ['w1', 'w2', 'w3', 'w4']) h.upsertActor(id, 'worker', 'running', t0, 'agent1');
      h.sweeper.observeActiveWorkers(t0);

      const insertTodo = (id: string, num: number, ownerSignal: string) => {
        h.db.raw.prepare(`INSERT INTO issues (id, num, title, status, priority, assignee_id, owner_signal, created_at, updated_at) VALUES (?, ?, ?, 'todo', 1, 'agent1', ?, ?, ?)`).run(id, num, `Todo ${id}`, ownerSignal, t0, t0);
      };
      insertTodo('I201', 201, 'notify');
      insertTodo('I202', 202, 'quiet');
      insertTodo('I203', 203, 'quiet');
      insertTodo('I204', 204, 'needs_decision');

      const insertReq = (issueId: string, deliverAt: number, resolvedAt: number | null) => {
        const seq = Number(h.db.raw.prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, drained_at, created_at) VALUES ('user', 'agent1', 'issue_say', ?, '{"text":"Q"}', 'now', ?, NULL, ?)`).run(issueId, deliverAt, t0).lastInsertRowid);
        h.db.raw.prepare(`INSERT INTO owner_requests (inbox_seq, issue_id, request_num, sender_id, summary, created_at, resolved_at, resolved_reason) VALUES (?, ?, 1, 'agent1', 'Q', ?, ?, ?)`).run(seq, issueId, t0, resolvedAt, resolvedAt ? 'answered' : null);
      };
      insertReq('I201', t0, t0 + 1_000);
      insertReq('I202', t0 + 30 * 60_000, null);
      insertReq('I203', t0, null);

      for (const [id, offset] of [['w1', 10_000], ['w2', 25_000], ['w3', 40_000], ['w4', 55_000]] as const) {
        h.upsertActor(id, 'worker', 'exited', t0 + offset, 'agent1');
        h.sweeper.onWorkerTurnReleased(id, t0 + offset);
      }
      await h.sweeper.flushDiscoveryShadowPersist();
      assert.equal(h.parseLoggedShadowEvents().length, 0);

      await h.sweeper.sweepIdleProjects(t0 + 70_000);
      assert.deepEqual(
        h.parseLoggedShadowEvents().map((e) => ({ rule: e.rule, active: e.active, peakActive30m: e.peakActive30m, readyTodoCount: e.readyTodoCount, halfRunning5m: e.halfRunning5m, halfReviewOrRework: e.halfReviewOrRework })),
        [
          { rule: 'A', active: 0, peakActive30m: 4, readyTodoCount: 2, halfRunning5m: false, halfReviewOrRework: false },
          { rule: 'B', active: 0, peakActive30m: 4, readyTodoCount: 2, halfRunning5m: false, halfReviewOrRework: false },
        ],
      );

      const dir2 = makeTmpDir('leaf-discovery-drain-release-');
      const h2 = createShadowTestHarness(dir2, { discoveryShadowEvalThrottleMs: 60_000 });
      try {
        h2.upsertActor('agent1', 'root', 'running', t0, null);
        h2.upsertActor('w1', 'worker', 'running', t0, 'agent1');
        h2.upsertActor('w2', 'worker', 'running', t0, 'agent1');
        h2.sweeper.observeActiveWorkers(t0);
        for (const [id, num] of [['I301', 301], ['I302', 302]] as const) {
          h2.db.raw.prepare(`INSERT INTO issues (id, num, title, status, priority, assignee_id, owner_signal, created_at, updated_at) VALUES (?, ?, ?, 'todo', 1, 'agent1', 'quiet', ?, ?)`).run(id, num, `Ready ${id}`, t0, t0);
        }
        h2.upsertActor('w1', 'worker', 'exited', t0 + 10_000, 'agent1');
        h2.upsertActor('w2', 'worker', 'exited', t0 + 10_000, 'agent1');
        h2.sweeper.onWorkerTurnReleased('w2', t0 + 10_000);
        await h2.sweeper.flushDiscoveryShadowPersist();

        const ev2 = h2.parseLoggedShadowEvents();
        assert.equal(ev2.length, 1);
        assert.equal(ev2[0]!.rule, 'A');
        assert.equal(ev2[0]!.active, 0);
        assert.equal(ev2[0]!.peakActive30m, 2);
        assert.equal(ev2[0]!.readyTodoCount, 2);
      } finally {
        await h2.close();
        fs.rmSync(dir2, { recursive: true, force: true });
      }
    } finally {
      await h.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('KernelServer integration: routes discovery_trigger_shadow to server logStream and kernel_meta with zero extra reminders', async () => {
    const serverLogs: string[] = [];
    const h = await startTestKernel({
      prefix: 'leaf-discovery-srv-',
      serverOptions: { groupCommitMs: 1, logStream: { write: (c: string) => { serverLogs.push(c); return true; } } },
    });
    seedAutopilot(h.db.raw, true);
    try {
      await h.client.request({ op: 'actor.upsert', actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'running' } });
      const leases = new Map<string, { turnId: string; leaseEpoch: number }>();
      for (const id of ['w-1', 'w-2']) {
        await h.client.request({ op: 'actor.upsert', actor: { id, kind: 'worker', name: id, parentId: 'agent1', status: 'idle' } });
        const acq = await h.client.request<{ ok: boolean; leaseEpoch?: number }>({ op: 'turn.acquire', actorId: id, turnId: `turn-${id}` });
        assert.equal(acq.ok, true);
        leases.set(id, { turnId: `turn-${id}`, leaseEpoch: acq.leaseEpoch! });
      }
      const lease1 = leases.get('w-1')!;
      await h.client.request({ op: 'boundary.commit', boundary: { actorId: 'w-1', turnId: lease1.turnId, leaseEpoch: lease1.leaseEpoch, actorStatus: 'exited', messages: [] } });
      assert.deepEqual((await h.server.timers.sweepIdleProjects()).wokenProjects, []);

      assert.equal(
        h.db.raw.prepare(`SELECT COUNT(*) AS c FROM inbox WHERE target_actor_id = 'agent1'`).get()?.c,
        0,
      );

      const shadowLogs = extractShadowLogs(serverLogs);
      assert.equal(shadowLogs.length, 1);
      assert.equal(shadowLogs[0]!.rule, 'A');
      assert.equal(shadowLogs[0]!.active, 1);
      assert.equal(shadowLogs[0]!.peakActive30m, 2);

      const metaRow = h.db.raw.prepare(`SELECT val FROM kernel_meta WHERE key = ? LIMIT 1`).get(DISCOVERY_TRIGGER_SHADOW_META_KEY) as { val: string } | undefined;
      assert.ok(metaRow?.val);
      assert.equal((JSON.parse(metaRow.val) as DiscoveryShadowEvent[])[0]!.rule, 'A');

      const lease2 = leases.get('w-2')!;
      await h.client.request({ op: 'boundary.commit', boundary: { actorId: 'w-2', turnId: lease2.turnId, leaseEpoch: lease2.leaseEpoch, actorStatus: 'exited', messages: [] } });
      assert.deepEqual((await h.server.timers.sweepIdleProjects()).wokenProjects, []);

      const rootInboxRows = h.db.raw.prepare(`SELECT sender_id, kind FROM inbox WHERE target_actor_id = 'agent1'`).all() as Array<{ sender_id: string; kind: string }>;
      assert.equal(rootInboxRows.length, 1);
      assert.equal(rootInboxRows[0]!.sender_id, 'harness');
      assert.equal(rootInboxRows[0]!.kind, 'discovery_hint');
    } finally {
      await h.cleanup();
    }
  });

  it('delivers on release before throttled shadow evaluation, without repeating at lower levels', async () => {
    const dir = makeTmpDir('leaf-discovery-release-');
    const h = createShadowTestHarness(dir, { discoveryShadowEvalThrottleMs: 60_000 });
    assert.equal(DEFAULT_DISCOVERY_SHADOW_EVAL_THROTTLE_MS, 60_000);
    const t0 = 2_900_000_000_000;
    try {
      h.upsertActor('agent1', 'root', 'idle', t0, null);
      for (const id of ['w1', 'w2', 'w3', 'w4']) h.upsertActor(id, 'worker', 'running', t0, 'agent1');
      h.sweeper.observeActiveWorkers(t0);

      h.upsertActor('w1', 'worker', 'exited', t0 + 10_000, 'agent1');
      h.sweeper.onWorkerTurnReleased('w1', t0 + 10_000);
      await h.sweeper.flushDiscoveryShadowPersist();
      assert.equal(h.parseLoggedShadowEvents().length, 0);

      h.upsertActor('w2', 'worker', 'exited', t0 + 25_000, 'agent1');
      h.sweeper.onWorkerTurnReleased('w2', t0 + 25_000);
      await h.sweeper.flushDiscoveryShadowPersist();
      assert.equal(h.parseLoggedShadowEvents().length, 0);
      assert.equal(h.posted.length, 0);

      h.upsertActor('w3', 'worker', 'exited', t0 + 75_000, 'agent1');
      h.sweeper.onWorkerTurnReleased('w3', t0 + 75_000);
      await h.sweeper.flushDiscoveryShadowPersist();
      const logged = h.parseLoggedShadowEvents();
      assert.equal(logged.length, 1);
      assert.equal(logged[0]!.rule, 'A');
      assert.equal(logged[0]!.active, 1);
      assert.equal(logged[0]!.peakActive30m, 4);
      assert.deepEqual(h.readPersistedShadowEvents(), logged);
      assert.equal(h.posted.length, 0);

      h.upsertActor('w4', 'worker', 'exited', t0 + 85_000, 'agent1');
      h.sweeper.onWorkerTurnReleased('w4', t0 + 85_000);
      await h.sweeper.flushDiscoveryShadowPersist();
      assert.equal(h.posted.length, 1);
      assert.equal(h.posted[0]?.payload.activeWorkers, 0);
      assert.equal(h.posted[0]?.payload.triggerReason, 'drained_to_zero');

      h.db.raw.prepare('UPDATE inbox SET drained_at = ?').run(t0 + 90_000);
      h.upsertActor('w5', 'worker', 'running', t0 + 5 * 60_000, 'agent1');
      h.sweeper.observeActiveWorkers(t0 + 5 * 60_000);
      h.upsertActor('w5', 'worker', 'exited', t0 + 6 * 60_000, 'agent1');
      h.sweeper.onWorkerTurnReleased('w5', t0 + 6 * 60_000);
      await h.sweeper.flushDiscoveryShadowPersist();
      const loggedAfterB = h.parseLoggedShadowEvents();
      assert.deepEqual(loggedAfterB.map((e) => e.rule), ['A', 'B']);
      assert.deepEqual(h.readPersistedShadowEvents(), loggedAfterB);
      assert.equal(h.posted.length, 2);
    } finally {
      await h.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('KernelServer onTurnReleased integration fires and persists discovery_trigger_shadow WITHOUT calling sweepIdleProjects', async () => {
    const serverLogs: string[] = [];
    const h = await startTestKernel({
      prefix: 'leaf-discovery-rel-srv-',
      serverOptions: { groupCommitMs: 1, logStream: { write: (c: string) => { serverLogs.push(c); return true; } } },
    });
    seedAutopilot(h.db.raw, true);
    try {
      await h.client.request({ op: 'actor.upsert', actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle' } });
      const leases = new Map<string, { turnId: string; leaseEpoch: number }>();
      for (const id of ['w-1', 'w-2']) {
        await h.client.request({ op: 'actor.upsert', actor: { id, kind: 'worker', name: id, parentId: 'agent1', status: 'idle' } });
        const acq = await h.client.request<{ ok: boolean; leaseEpoch?: number }>({ op: 'turn.acquire', actorId: id, turnId: `turn-${id}` });
        assert.equal(acq.ok, true);
        leases.set(id, { turnId: `turn-${id}`, leaseEpoch: acq.leaseEpoch! });
      }
      const lease1 = leases.get('w-1')!;
      await h.client.request({ op: 'boundary.commit', boundary: { actorId: 'w-1', turnId: lease1.turnId, leaseEpoch: lease1.leaseEpoch, actorStatus: 'exited', messages: [] } });
      await h.client.request({ op: 'turn.release', actorId: 'w-1', turnId: lease1.turnId, leaseEpoch: lease1.leaseEpoch });
      await h.server.timers.flushDiscoveryShadowPersist();

      assert.equal(
        h.db.raw.prepare(`SELECT COUNT(*) AS c FROM inbox WHERE target_actor_id = 'agent1'`).get()?.c,
        0,
      );

      const shadowLogs = extractShadowLogs(serverLogs);
      assert.equal(shadowLogs.length, 1);
      assert.equal(shadowLogs[0]!.rule, 'A');
      assert.equal(shadowLogs[0]!.active, 1);
      assert.equal(shadowLogs[0]!.peakActive30m, 2);

      const metaRow = h.db.raw.prepare(`SELECT val FROM kernel_meta WHERE key = ? LIMIT 1`).get(DISCOVERY_TRIGGER_SHADOW_META_KEY) as { val: string } | undefined;
      assert.ok(metaRow?.val);
      assert.equal((JSON.parse(metaRow.val) as DiscoveryShadowEvent[])[0]!.rule, 'A');

      const lease2 = leases.get('w-2')!;
      await h.client.request({ op: 'boundary.commit', boundary: { actorId: 'w-2', turnId: lease2.turnId, leaseEpoch: lease2.leaseEpoch, actorStatus: 'exited', messages: [] } });
      await h.client.request({ op: 'turn.release', actorId: 'w-2', turnId: lease2.turnId, leaseEpoch: lease2.leaseEpoch });
      await h.server.timers.flushDiscoveryShadowPersist();

      const rootInboxRows = h.db.raw.prepare(`SELECT sender_id, kind FROM inbox WHERE target_actor_id = 'agent1'`).all() as Array<{ sender_id: string; kind: string }>;
      assert.equal(rootInboxRows.length, 1);
      assert.equal(rootInboxRows[0]!.sender_id, 'harness');
      assert.equal(rootInboxRows[0]!.kind, 'discovery_hint');
    } finally {
      await h.cleanup();
    }
  });

  it('KernelServer closes with the last release queued and rearms a smaller wave after restart', async () => {
    const dir = makeTmpDir('leaf-discovery-close-');
    try {
      const first = await openWaveServer(dir, 30);
      try {
        const workers = [];
        for (const id of ['a', 'b', 'c', 'd']) workers.push(await first.start(id));
        for (const [i, worker] of workers.entries()) {
          await worker.exit();
          await worker.release();
          if (i === 1) {
            await first.flush();
            assert.equal(first.hints().length, 0);
          }
        }
      } finally {
        await first.close();
      }
      const second = await openWaveServer(dir);
      try {
        assert.deepEqual(second.state(), { phase: 'drained', peak: 0 });
        await second.drain();
        const e = await second.start('e');
        const f = await second.start('f');
        await e.exit();
        await e.release();
        await second.flush();
        assert.deepEqual(second.state(), { phase: 'armed', peak: 2 });
        assert.equal(second.hints().length, 0);
        await f.exit();
        await f.release();
        await second.flush();
        assert.deepEqual(second.state(), { phase: 'drained', peak: 0 });
        assert.equal(second.hints().length, 1);
      } finally {
        await second.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('KernelServer ignores a late release from the drained wave while a single new worker runs', async () => {
    const dir = makeTmpDir('leaf-discovery-late-');
    const kernel = await openWaveServer(dir);
    try {
      const a = await kernel.start('a');
      const b = await kernel.start('b');
      await a.exit();
      await b.exit();
      await a.release();
      await kernel.flush();
      assert.deepEqual(kernel.state(), { phase: 'drained', peak: 0 });
      await kernel.drain();
      await kernel.start('c');
      await kernel.flush();
      assert.deepEqual(kernel.state(), { phase: 'armed', peak: 1 });
      await b.release();
      await kernel.flush();
      assert.deepEqual(kernel.state(), { phase: 'armed', peak: 1 });
      assert.equal(kernel.hints().length, 0);
    } finally {
      await kernel.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

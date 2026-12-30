import { seedAutopilot } from './helpers/fixtures.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import {
  type ActorRecord,
  createLocalCommandExecutor,
  DEFAULT_DRAINING_TTL_MS,
  isValidConditionSchedule,
  KernelClient,
  type KernelNotify,
  KernelServer,
  MAX_CONDITION_CLAUSES,
  MAX_DRAINING_TTL_MS,
  openKernelDb,
  parseWhenSchedule,
  RetentionGc,
  SCHEMA_VERSION,
  SpendLedgerMap,
  stepConditionCheck,
  TurnScheduler,
  type WakeupEvent,
} from '../src/index.ts';
import { DEFAULT_RE_REMIND_COOLDOWN_MS, IdleProjectSweeper, type IdleSweepOptions } from '../src/scheduler/idle-sweep.ts';
import { DEFAULT_CONDITION_TIMEOUT_MS, MAX_CONDITION_TIMEOUT_MS } from '../src/scheduler/time-parser.ts';
import { GroupCommitQueue } from '../src/store/group-commit.ts';
import { makeTmpDir, openTempKernelDb, sleep, startTestKernel, waitFor } from './helpers.ts';

function buildIdleConditionExpr(count: number, suffix = 'timeout 2h'): string {
  return `if ${Array.from({ length: count }, (_, i) => `agent${i}:idle`).join(' and ')} ${suffix}`;
}

async function upsertActor(
  client: KernelClient,
  actor: Record<string, unknown>,
): Promise<unknown> {
  return client.request({ op: 'actor.upsert', actor });
}

describe('Idle sweep policy, root coverage, cooldown & Master-only capacity recovery', () => {
  it('idle_sweep skips projects with active workers, and reminds only once for unchanged 0-worker ready state', async () => {
    const k = await startTestKernel({ prefix: 'leaf-sched-sweep-' });
    seedAutopilot(k.db.raw);
    try {
      await upsertActor(k.client, { id: 'proj-a', kind: 'root', name: 'RootA', status: 'idle', budgetCents: 1000 });
      await upsertActor(k.client, { id: 'worker-1', kind: 'worker', name: 'W1', parentId: 'proj-a', projectId: 'proj-a', status: 'running', budgetCents: 500 });
      await k.client.request({
        op: 'issue.create',
        issue: { id: 'I9001', num: 9001, title: 'Unblocked work', status: 'todo', priority: 1, projectId: 'proj-a', assigneeId: 'proj-a' },
      });

      assert.deepEqual((await k.server.timers.sweepIdleProjects()).wokenProjects, []);

      await upsertActor(k.client, { id: 'worker-1', kind: 'worker', name: 'W1', parentId: 'proj-a', projectId: 'proj-a', status: 'exited', budgetCents: 500 });
      assert.deepEqual((await k.server.timers.sweepIdleProjects()).wokenProjects, ['proj-a']);

      const inboxRows = k.db.raw
        .prepare(`SELECT seq, payload FROM inbox WHERE target_actor_id = 'proj-a' AND kind = 'idle_sweep'`)
        .all() as Array<{ seq: number; payload: string }>;
      assert.equal(inboxRows.length, 1);
      const parsed = JSON.parse(inboxRows[0]!.payload) as { activeWorkers?: number; text?: string };
      assert.equal(parsed.activeWorkers, 0);
      assert.match(parsed.text ?? '', /0 active workers/);

      // Drain + bump updated_at while staying idle must NOT trigger nag loop
      await k.client.request({ op: 'inbox.drain', seqs: [inboxRows[0]!.seq] });
      k.db.raw.prepare(`UPDATE actors SET updated_at = updated_at + 5000 WHERE id = 'proj-a'`).run();
      assert.deepEqual((await k.server.timers.sweepIdleProjects()).wokenProjects, [], 'updated_at bump from stay-idle turn must NOT trigger nag loop');

      // Freshly spawned idle worker with undrained normal inbox counts as active
      await upsertActor(k.client, { id: 'worker-queued', kind: 'worker', name: 'WQ', parentId: 'proj-a', projectId: 'proj-a', status: 'idle', budgetCents: 500 });
      await k.client.request({ op: 'inbox.post', message: { targetActorId: 'worker-queued', senderId: 'proj-a', kind: 'task', payload: { text: 'run' } } });
      await k.client.request({ op: 'inbox.post', message: { targetActorId: 'proj-a', senderId: 'user', kind: 'user', payload: { text: 'ping' } } });
      assert.deepEqual((await k.server.timers.sweepIdleProjects()).wokenProjects, [], 'queued idle worker counts as active');
    } finally {
      await k.cleanup();
    }
  });

  it('429/provider circuit recovery and engine.reset revive ONLY Master (root), never auto-waking old workers', async () => {
    const prevEnv = {
      threshold: process.env.LEAF_PROVIDER_CB_THRESHOLD,
      window: process.env.LEAF_PROVIDER_CB_WINDOW_MS,
      pause: process.env.LEAF_PROVIDER_CB_PAUSE_MS,
    };
    process.env.LEAF_PROVIDER_CB_THRESHOLD = '2';
    process.env.LEAF_PROVIDER_CB_WINDOW_MS = '60000';
    process.env.LEAF_PROVIDER_CB_PAUSE_MS = '80';

    const k = await startTestKernel({ prefix: 'leaf-sched-recovery-' });
    const wakeups: WakeupEvent[] = [];
    k.server.scheduler.onWakeup((ev) => wakeups.push(ev));

    try {
      await upsertActor(k.client, { id: 'agent1', kind: 'root', name: 'Master', status: 'idle', budgetCents: 1000 });
      await upsertActor(k.client, { id: 'worker-old-1', kind: 'worker', name: 'OldW1', parentId: 'agent1', status: 'idle', budgetCents: 500 });
      await upsertActor(k.client, { id: 'worker-old-2', kind: 'worker', name: 'OldW2', parentId: 'agent1', status: 'idle', budgetCents: 500 });

      await k.client.request({ op: 'actor.quarantine', actorId: 'worker-old-1', reason: 'HTTP 503 service_unavailable', fatal: false, backoffMs: 60_000, faultDomain: 'provider_outage' });
      const res2 = await k.client.request<{ providerCircuitOpen: boolean }>({
        op: 'actor.quarantine', actorId: 'worker-old-2', reason: 'HTTP 503 service_unavailable', fatal: false, backoffMs: 60_000, faultDomain: 'provider_outage',
      });
      assert.equal(res2.providerCircuitOpen, true);

      await sleep(150);

      const recoveryRows = k.db.raw
        .prepare(`SELECT target_actor_id, payload FROM inbox WHERE kind = 'capacity_recovered'`)
        .all() as Array<{ target_actor_id: string; payload: string }>;
      assert.equal(recoveryRows.length, 1);
      assert.equal(recoveryRows[0]!.target_actor_id, 'agent1');
      const payload = JSON.parse(recoveryRows[0]!.payload) as { affectedActors?: string[]; heldActors?: string[]; text?: string };
      assert.ok(payload.affectedActors?.includes('worker-old-1'), 'first threshold-1 actor must be recorded');
      assert.ok(payload.affectedActors?.includes('worker-old-2'), 'triggering actor must be recorded');
      assert.ok(payload.heldActors?.includes('worker-old-1'));
      assert.ok(payload.heldActors?.includes('worker-old-2'));
      assert.match(payload.text ?? '', /Only Master was revived/);
      assert.ok(wakeups.some((w) => w.actorId === 'agent1' && w.reason === 'capacity_recovered'));
      assert.ok(!wakeups.some((w) => w.actorId === 'worker-old-1' || w.actorId === 'worker-old-2'));

      for (const id of ['worker-old-1', 'worker-old-2']) {
        assert.equal((k.db.raw.prepare(`SELECT status FROM actors WHERE id = ?`).get(id) as { status: string }).status, 'held');
      }

      // TurnScheduler.hasPendingInbox mirrors read_urgency filtering ('next' ignored, 'soon' deferred)
      await upsertActor(k.client, { id: 'worker-urgency', kind: 'worker', name: 'WU', parentId: 'agent1', status: 'idle', budgetCents: 500 });
      await k.client.request({ op: 'inbox.post', message: { targetActorId: 'worker-urgency', senderId: 'agent1', kind: 'note', readUrgency: 'next', payload: { text: 'silent' } } });
      assert.equal(k.server.scheduler.hasPendingInbox('worker-urgency'), false);
      await k.client.request({ op: 'inbox.post', message: { targetActorId: 'worker-urgency', senderId: 'agent1', kind: 'note', readUrgency: 'soon', payload: { text: 'soon' } } });
      assert.equal(k.server.scheduler.hasPendingInbox('worker-urgency'), false);

      // Engine halt -> engine.reset holds pending non-root actors on that engine and notifies ONLY Master
      await upsertActor(k.client, { id: 'worker-agy-pending', kind: 'worker', name: 'WAgy', parentId: 'agent1', status: 'idle', model: 'delegate:agy/gemini-4-neon', budgetCents: 500 });
      await k.client.request({ op: 'inbox.post', message: { targetActorId: 'worker-agy-pending', senderId: 'agent1', kind: 'task', payload: { text: 'work' } } });
      await k.client.request({ op: 'engine.halt', engine: 'delegate:agy', reason: 'account_fatal_403', errorCode: 'HTTP_403', trippedByActor: 'worker-agy-pending' });
      await k.client.request({ op: 'engine.reset', engine: 'delegate:agy', reason: 'quota_refilled' });

      const engineRecoveryRows = k.db.raw
        .prepare(`SELECT target_actor_id, payload FROM inbox WHERE dedup_key = 'capacity_recovered:agent1:delegate:agy'`)
        .all() as Array<{ target_actor_id: string; payload: string }>;
      assert.equal(engineRecoveryRows.length, 1);
      assert.equal(engineRecoveryRows[0]!.target_actor_id, 'agent1');
      assert.equal((k.db.raw.prepare(`SELECT status FROM actors WHERE id = 'worker-agy-pending'`).get() as { status: string }).status, 'held');
    } finally {
      if (prevEnv.threshold === undefined) delete process.env.LEAF_PROVIDER_CB_THRESHOLD;
      else process.env.LEAF_PROVIDER_CB_THRESHOLD = prevEnv.threshold;
      if (prevEnv.window === undefined) delete process.env.LEAF_PROVIDER_CB_WINDOW_MS;
      else process.env.LEAF_PROVIDER_CB_WINDOW_MS = prevEnv.window;
      if (prevEnv.pause === undefined) delete process.env.LEAF_PROVIDER_CB_PAUSE_MS;
      else process.env.LEAF_PROVIDER_CB_PAUSE_MS = prevEnv.pause;
      await k.cleanup();
    }
  });

  it('defers root idle_sweep reminders while root is running, holds an active turn, or has immediate non-next inbox, and resumes once idle', async () => {
    const k = await startTestKernel({ prefix: 'leaf-sched-defer-', serverOptions: { groupCommitMs: 1 } });
    seedAutopilot(k.db.raw);
    try {
      await upsertActor(k.client, { id: 'agent1', kind: 'root', name: 'Master', status: 'running' });
      await k.client.request({ op: 'issue.create', issue: { id: 'I1001', num: 1001, title: 'Root ready work', status: 'todo', projectId: null, assigneeId: 'agent1' } });

      assert.deepEqual((await k.server.timers.sweepIdleProjects()).wokenProjects, [], 'must defer idle_sweep while root status is running');

      await upsertActor(k.client, { id: 'agent1', kind: 'root', name: 'Master', status: 'idle' });
      const acq = k.server.scheduler.tryAcquireTurn('agent1', 'turn-root-1', 'conn-root', Date.now());
      assert.equal(acq.ok, true);
      assert.deepEqual((await k.server.timers.sweepIdleProjects()).wokenProjects, [], 'must defer idle_sweep while root holds an active turn');
      k.server.scheduler.releaseTurn('agent1', 'turn-root-1', Date.now(), acq.ok ? acq.leaseEpoch : undefined);

      await k.client.request({ op: 'inbox.post', message: { targetActorId: 'agent1', senderId: 'user', kind: 'user', payload: { text: 'hello' } } });
      const rootInbox = k.db.raw.prepare(`SELECT seq FROM inbox WHERE target_actor_id = 'agent1' AND drained_at IS NULL`).all() as Array<{ seq: number }>;
      assert.equal(rootInbox.length, 1);
      assert.deepEqual((await k.server.timers.sweepIdleProjects()).wokenProjects, [], 'must defer idle_sweep while root has undrained non-next inbox');

      await k.client.request({ op: 'inbox.drain', seqs: [rootInbox[0]!.seq] });
      await k.client.request({ op: 'inbox.post', message: { targetActorId: 'agent1', senderId: 'harness', kind: 'note', readUrgency: 'next', payload: { text: 'passive' } } });
      assert.deepEqual((await k.server.timers.sweepIdleProjects()).wokenProjects, ['agent1'], 'root must wake once idle with no immediate non-next inbox');
    } finally {
      await k.cleanup();
    }
  });

  it('sweeps idle root coordinator on global 0-active-worker ready issues, skips owner-assigned and active-worker states, and never wakes legacy project rows', async () => {
    const k = await startTestKernel({ prefix: 'leaf-sched-root-', serverOptions: { groupCommitMs: 1 } });
    seedAutopilot(k.db.raw);
    try {
      await upsertActor(k.client, { id: 'agent1', kind: 'root', name: 'Master', status: 'idle' });
      k.db.raw
        .prepare(`INSERT INTO actors (id, kind, name, parent_id, project_id, status, updated_at) VALUES ('proj-legacy', 'worker', 'LegacyProj', 'agent1', 'proj-legacy', 'closed', ?)`)
        .run(Date.now());
      await upsertActor(k.client, { id: 'w-active', kind: 'worker', name: 'WActive', parentId: 'agent1', status: 'running' });

      await k.client.request({ op: 'issue.create', issue: { id: 'I2000', num: 2000, title: 'Owner decision', status: 'todo', projectId: null, ownerSignal: 'needs_decision' } });
      await k.client.request({ op: 'issue.create', issue: { id: 'I2001', num: 2001, title: 'Legacy project backlog', status: 'todo', projectId: 'proj-legacy', assigneeId: null } });
      await k.client.request({ op: 'issue.create', issue: { id: 'I2002', num: 2002, title: 'Root flat-tree work', status: 'todo', projectId: null, assigneeId: null } });

      assert.deepEqual((await k.server.timers.sweepIdleProjects()).wokenProjects, []);

      await upsertActor(k.client, { id: 'w-active', kind: 'worker', name: 'WActive', parentId: 'agent1', status: 'exited' });
      assert.deepEqual((await k.server.timers.sweepIdleProjects()).wokenProjects, ['agent1']);

      const legacyProjMsgs = k.db.raw.prepare(`SELECT COUNT(*) AS c FROM inbox WHERE target_actor_id = 'proj-legacy'`).get() as { c: number };
      assert.equal(Number(legacyProjMsgs.c), 0, 'legacy project actors must never receive idle_sweep reminders');

      const rootMsgs = k.db.raw.prepare(`SELECT payload FROM inbox WHERE target_actor_id = 'agent1' AND kind = 'idle_sweep'`).all() as Array<{ payload: string }>;
      assert.equal(rootMsgs.length, 1);
      const parsed = JSON.parse(rootMsgs[0]!.payload) as { readyIssueIds: string[]; text: string; activeWorkers: number; actorKind: string };
      assert.equal(parsed.actorKind, 'root');
      assert.equal(parsed.activeWorkers, 0);
      assert.deepEqual(parsed.readyIssueIds, ['I2001', 'I2002']);
      assert.equal(parsed.text.includes('or stay idle'), false, 'reminder text must remove lazy "or stay idle" free pass');
      assert.ok(parsed.text.includes('and no active wait or wakeup timer.'));
      assert.ok(parsed.text.includes('Dispatch non-conflicting ready work in isolated worktrees now'));
      assert.ok(parsed.text.includes('--blocked-by or --defer-until'));
      assert.ok(parsed.text.includes('ctx post --to agent1 --when 10m --body revisit'));
    } finally {
      await k.cleanup();
    }
  });

  it('re-reminds after a custom 30m cooldown when drained with no wait/timer, and skips while a scheduled --when timer is pending', async () => {
    const h = openTempKernelDb('leaf-sched-cooldown-');
    seedAutopilot(h.db.raw);
    const gq = new GroupCommitQueue(h.db, { windowMs: 1, maxBatchSize: 64 });
    const scheduler = new TurnScheduler(h.db, new SpendLedgerMap());
    let nextSeq = 1;
    const posted: Array<{ targetActorId: string; text: string; now: number }> = [];
    const opts: IdleSweepOptions = { reRemindCooldownMs: 30 * 60_000 };
    assert.equal(DEFAULT_RE_REMIND_COOLDOWN_MS, 15 * 60_000);

    const sweeper = new IdleProjectSweeper(
      h.db,
      scheduler,
      {
        enqueueWrite: (fn) => gq.enqueue((_db, tx) => fn(tx)),
        postInboxInTx: (msg, now) => {
          const res = h.db.raw
            .prepare(
              `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, dedup_key, drained_at, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
            )
            .run(msg.targetActorId, msg.senderId, msg.kind, msg.refId ?? null, JSON.stringify(msg.payload ?? {}), msg.readUrgency ?? 'normal', msg.deliverAt ?? now, msg.dedupKey ?? null, now);
          posted.push({ targetActorId: msg.targetActorId, text: ((msg.payload ?? {}) as { text?: string }).text ?? '', now });
          return { inboxSeq: Number(res.lastInsertRowid), syncSeq: nextSeq++ };
        },
      },
      0,
      { intervalMs: 0 },
      opts,
    );

    const t0 = 2_000_000_000_000;
    try {
      h.db.raw.prepare(`INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('agent1', 'root', 'Master', 'idle', ?)`).run(t0);
      h.db.raw
        .prepare(`INSERT INTO issues (id, num, title, status, priority, assignee_id, created_at, updated_at) VALUES ('I601', 601, 'Backlog item', 'todo', 1, NULL, ?, ?)`)
        .run(t0, t0);

      assert.deepEqual((await sweeper.sweepIdleProjects(t0)).wokenProjects, ['agent1']);
      assert.equal(posted.length, 1);

      h.db.raw.prepare(`UPDATE inbox SET drained_at = ? WHERE target_actor_id = 'agent1' AND drained_at IS NULL`).run(t0 + 1_000);
      assert.deepEqual((await sweeper.sweepIdleProjects(t0 + 29 * 60_000 + 59_000)).wokenProjects, [], 'must stay silent before 30m cooldown elapses');

      const t30 = t0 + 30 * 60_000;
      assert.deepEqual((await sweeper.sweepIdleProjects(t30)).wokenProjects, ['agent1'], 'must re-remind once 30m cooldown elapses');
      assert.equal(posted.length, 2);

      h.db.raw.prepare(`UPDATE inbox SET drained_at = ? WHERE target_actor_id = 'agent1' AND drained_at IS NULL`).run(t30 + 1_000);
      const timerDueAt = t30 + 46 * 60_000;
      h.db.raw
        .prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, drained_at, created_at) VALUES ('agent1', 'agent1', 'message', '{"text":"revisit shortly"}', 'normal', ?, NULL, ?)`)
        .run(timerDueAt, t30 + 2_000);

      assert.deepEqual((await sweeper.sweepIdleProjects(t30 + 45 * 60_000)).wokenProjects, [], 'pending short-term scheduled --when timer must suppress idle_sweep');

      h.db.raw.prepare(`UPDATE inbox SET drained_at = ? WHERE target_actor_id = 'agent1' AND drained_at IS NULL`).run(timerDueAt + 1_000);
      assert.deepEqual((await sweeper.sweepIdleProjects(timerDueAt + 60_000)).wokenProjects, ['agent1'], 'once scheduled timer drains with ready work still idle, sweep reminds again');
      assert.equal(posted.length, 3);
    } finally {
      sweeper.close();
      await gq.close();
      h.cleanup();
    }
  });
});

describe('Wait deduplication, GC deadlock breaking & zombie notification hygiene', () => {
  it('rejects wait.register targeting missing actors with NOT_FOUND (zero fake wait.satisfied wakeups) while keeping idle_sweep unblocked by orphaned rows', async () => {
    const k = await startTestKernel({ prefix: 'leaf-sched-missing-wait-', serverOptions: { groupCommitMs: 1 } });
    seedAutopilot(k.db.raw);
    const wakeups: WakeupEvent[] = [];
    k.server.scheduler.onWakeup((ev) => wakeups.push(ev));

    try {
      await upsertActor(k.client, { id: 'proj-a', kind: 'root', name: 'proj-a', status: 'idle' });
      await k.client.request({ op: 'issue.create', issue: { id: 'I100', num: 100, title: 'Ready task', projectId: 'proj-a', assigneeId: 'proj-a' } });

      await assert.rejects(
        () =>
          k.client.request<{ id: string; status: string }>({
            op: 'wait.register',
            wait: { actorId: 'proj-a', waitKind: 'agent', targetId: 'does-not-exist', nextHint: 'recover' },
          }),
        (err: unknown) => {
          assert.match(String((err as Error)?.message ?? err), /does not exist/i);
          assert.equal((err as { code?: string })?.code, 'NOT_FOUND');
          return true;
        },
      );

      const waitCount = (k.db.raw.prepare(`SELECT COUNT(*) AS c FROM actor_waits`).get() as { c: number }).c;
      assert.equal(waitCount, 0, 'rejected missing-actor wait must not insert any row into actor_waits');

      const inboxMsg = k.db.raw.prepare(`SELECT seq, kind, payload FROM inbox WHERE target_actor_id = 'proj-a' AND kind = 'wait.satisfied'`).get() as { seq: number; kind: string; payload: string } | undefined;
      assert.equal(inboxMsg, undefined, 'rejected missing-actor wait must not deliver fake wait.satisfied wakeup');
      assert.equal(wakeups.some((w) => w.actorId === 'proj-a' && w.reason === 'wait.satisfied'), false);

      k.db.raw
        .prepare(`INSERT INTO actor_waits (id, actor_id, wait_kind, target_id, until_at, next_hint, status, created_at, fired_at) VALUES ('w-injected-zombie', 'proj-a', 'agent', 'vanished-worker', NULL, '', 'waiting', ?, NULL)`)
        .run(Date.now());
      assert.deepEqual((await k.server.timers.sweepIdleProjects()).wokenProjects, ['proj-a']);
    } finally {
      await k.cleanup();
    }
  });

  it('breaks RetentionGc <-> actor_waits deadlock for completed idle workers while protecting active/self-waiting workers', async () => {
    const h = openTempKernelDb('leaf-sched-gc-wait-');
    const sockPath = path.join(h.dir, 'kernel.sock');

    try {
      const now = 2_000_000_000_000;
      const hourMs = 3_600_000;
      const insActor = h.db.raw.prepare(`INSERT INTO actors (id, kind, name, parent_id, project_id, status, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`);
      const insMsg = h.db.raw.prepare(`INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, created_at) VALUES (?, ?, ?, 'assistant', 'say', 'done', ?)`);
      const insWait = h.db.raw.prepare(`INSERT INTO actor_waits (id, actor_id, wait_kind, target_id, until_at, next_hint, status, created_at, fired_at) VALUES (?, ?, ?, ?, ?, ?, 'waiting', ?, NULL)`);

      // 1. Standalone RetentionGc test
      insActor.run('proj-gc', 'worker', 'proj-gc', null, 'proj-gc', 'idle', now - 48 * hourMs);
      insActor.run('w-deadlocked', 'worker', 'w-deadlocked', 'proj-gc', 'proj-gc', 'idle', now - 48 * hourMs);
      insMsg.run('m-dead-1', 'w-deadlocked', 't-dead-1', now - 48 * hourMs);
      insWait.run('wait-on-deadlocked', 'proj-gc', 'agent', 'w-deadlocked', null, 'resume proj-gc', now - 48 * hourMs);

      insActor.run('w-self-wait', 'worker', 'w-self-wait', 'proj-gc', 'proj-gc', 'idle', now - 48 * hourMs);
      insMsg.run('m-self-1', 'w-self-wait', 't-self-1', now - 48 * hourMs);
      insWait.run('wait-own', 'w-self-wait', 'until', null, now + hourMs, 'self timer', now - 48 * hourMs);

      const gc = new RetentionGc(h.db, { idleWorkerTtlMs: 24 * hourMs });
      assert.deepEqual(gc.reapIdleWorkersInTx(now).closedWorkerIds, ['w-deadlocked']);
      assert.equal((h.db.raw.prepare(`SELECT status FROM actors WHERE id = 'w-deadlocked'`).get() as { status: string }).status, 'closed');
      assert.equal((h.db.raw.prepare(`SELECT status FROM actors WHERE id = 'w-self-wait'`).get() as { status: string }).status, 'idle');
      const waitAfterGc = h.db.raw.prepare(`SELECT status, fired_at FROM actor_waits WHERE id = 'wait-on-deadlocked'`).get() as { status: string; fired_at: number | null };
      assert.equal(waitAfterGc.status, 'fired');
      assert.equal(waitAfterGc.fired_at, now);

      // 2. Live KernelServer flow: delegated worker finishes turn and returns to idle -> auto-fires parent wait
      const server = new KernelServer(h.db, { socketPath: sockPath, groupCommitMs: 1, idleSweepIntervalMs: 0 });
      const client = new KernelClient(sockPath);
      const wakeups: WakeupEvent[] = [];
      server.scheduler.onWakeup((ev) => wakeups.push(ev));
      await server.start();
      await client.connect();
      try {
        await upsertActor(client, { id: 'proj-live', kind: 'root', name: 'proj-live', status: 'idle' });
        await upsertActor(client, { id: 'w-live-del', kind: 'worker', name: 'w-live-del', parentId: 'proj-live', projectId: 'proj-live', status: 'running' });
        const acqDel = await client.request<{ ok: boolean; leaseEpoch?: number }>({ op: 'turn.acquire', actorId: 'w-live-del', turnId: 'turn-del-1' });

        const wLive = await client.request<{ id: string; status: string }>({
          op: 'wait.register',
          wait: { actorId: 'proj-live', waitKind: 'agent', targetId: 'w-live-del', nextHint: 'review worker output' },
        });
        assert.equal(wLive.status, 'waiting');

        await client.request({
          op: 'boundary.commit',
          boundary: {
            actorId: 'w-live-del', turnId: 'turn-del-1', leaseEpoch: acqDel.leaseEpoch,
            idempotencyKey: 'i3537-w2-a6-del-1', actorStatus: 'idle',
            messages: [{ id: 'msg-del-done', role: 'assistant', kind: 'say', summary: 'completed task' }],
          },
        });
        await client.request({ op: 'turn.release', actorId: 'w-live-del', turnId: 'turn-del-1', leaseEpoch: acqDel.leaseEpoch });

        await waitFor(() => wakeups.some((w) => w.actorId === 'proj-live' && w.reason === 'wait.satisfied'), 2000);
        const firedLive = h.db.raw.prepare(`SELECT status, fired_at FROM actor_waits WHERE id = ?`).get(wLive.id) as { status: string; fired_at: number | null };
        assert.equal(firedLive.status, 'fired');
        assert.ok((firedLive.fired_at ?? 0) > 0);
        const satMsg = h.db.raw.prepare(`SELECT payload FROM inbox WHERE target_actor_id = 'proj-live' AND kind = 'wait.satisfied'`).get() as { payload: string } | undefined;
        assert.ok(satMsg);
        assert.equal(JSON.parse(satMsg!.payload).trigger, 'agent_idle_completed');

        const lateWait = await client.request<{ id: string; status: string }>({
          op: 'wait.register',
          wait: { actorId: 'proj-live', waitKind: 'agent', targetId: 'w-live-del', nextHint: 'late wait' },
        });
        assert.equal(lateWait.status, 'fired');

        await upsertActor(client, { id: 'w-queued', kind: 'worker', name: 'w-queued', parentId: 'proj-live', projectId: 'proj-live', status: 'idle' });
        await client.request({ op: 'inbox.post', message: { targetActorId: 'w-queued', senderId: 'proj-live', kind: 'task', payload: { text: 'do work' } } });
        const queuedWait = await client.request<{ id: string; status: string }>({
          op: 'wait.register',
          wait: { actorId: 'proj-live', waitKind: 'agent', targetId: 'w-queued', nextHint: 'wait queued' },
        });
        assert.equal(queuedWait.status, 'waiting', 'queued worker with pending inbox must remain waiting');

        // 3. Integrated IdleProjectSweeper -> RetentionGc -> onActorClosed -> wait.satisfied
        const staleAt = Date.now() - 48 * hourMs;
        insActor.run('proj-gc-int', 'worker', 'proj-gc-int', null, 'proj-gc-int', 'idle', staleAt);
        insActor.run('w-gc-0turn', 'worker', 'w-gc-0turn', 'proj-gc-int', 'proj-gc-int', 'idle', staleAt);
        insWait.run('wait-gc-int', 'proj-gc-int', 'agent', 'w-gc-0turn', null, 'gc closed worker', staleAt);

        await server.timers.sweepIdleProjects(Date.now());
        assert.equal((h.db.raw.prepare(`SELECT status FROM actors WHERE id = 'w-gc-0turn'`).get() as { status: string }).status, 'closed');
        assert.equal((h.db.raw.prepare(`SELECT status FROM actor_waits WHERE id = 'wait-gc-int'`).get() as { status: string }).status, 'fired');
        const gcSatInbox = h.db.raw.prepare(`SELECT kind, payload FROM inbox WHERE target_actor_id = 'proj-gc-int' AND kind = 'wait.satisfied'`).get() as { kind: string; payload: string } | undefined;
        assert.ok(gcSatInbox);
        assert.equal(JSON.parse(gcSatInbox!.payload).trigger, 'agent_exited');
        assert.equal(JSON.parse(gcSatInbox!.payload).exitStatus, 'closed');
      } finally {
        await client.close();
        await server.close();
      }
    } finally {
      h.cleanup();
    }
  });

  it('resolveIssueNotificationTarget skips held/terminal/unregistered actors and never rolls back issue.update', async () => {
    const k = await startTestKernel({ prefix: 'leaf-sched-notif-target-', serverOptions: { groupCommitMs: 1 } });
    try {
      for (const a of [
        { id: 'agent1', kind: 'root', name: 'Master', status: 'held' },
        { id: 'proj-held', kind: 'worker', name: 'HeldProj', status: 'held' },
        { id: 'w-held', kind: 'worker', name: 'Held', status: 'held' },
        { id: 'w-exited', kind: 'worker', name: 'Exited', status: 'exited' },
        { id: 'w-closed', kind: 'worker', name: 'Closed', status: 'closed' },
        { id: 'w-killed', kind: 'worker', name: 'Killed', status: 'killed' },
      ]) {
        await upsertActor(k.client, a);
      }

      assert.equal(k.server.scheduler.resolveIssueNotificationTarget('w-held', 'w-exited', ['w-closed', 'w-killed', 'ghost-unregistered-actor']), null);
      assert.equal(k.server.scheduler.resolveIssueNotificationTarget('ghost-only', 'root', []), null);

      await k.client.request({ op: 'issue.create', issue: { id: 'P10', num: 10, title: 'Parent with ghost & held targets', projectId: 'proj-held', assigneeId: 'ghost-assignee-missing', createdBy: 'w-held', participants: ['w-exited', 'ghost-participant'] } });
      await k.client.request({ op: 'issue.create', issue: { id: 'C10', num: 11, title: 'Only child', projectId: 'proj-held', parentId: 'P10', assigneeId: 'w-held', createdBy: 'w-held' } });
      await k.client.request({ op: 'issue.create', issue: { id: 'D10', num: 12, title: 'Downstream with ghost assignee', projectId: 'ghost-project', assigneeId: 'ghost-downstream', createdBy: 'w-killed' } });
      await k.client.request({ op: 'issue.dep.add', issueId: 'D10', blockedById: 'C10' });

      await k.client.request({ op: 'issue.update', issue: { id: 'C10', status: 'done' } });
      assert.equal((k.db.raw.prepare(`SELECT status FROM issues WHERE id = 'C10'`).get() as { status: string }).status, 'done');
      assert.equal((k.db.raw.prepare(`SELECT COUNT(*) AS c FROM inbox`).get() as { c: number }).c, 0);

      await upsertActor(k.client, { id: 'w-live', kind: 'worker', name: 'Live', status: 'idle' });
      assert.equal(k.server.scheduler.resolveIssueNotificationTarget('w-held', 'ghost-creator', ['w-exited', 'w-live']), 'w-live');
    } finally {
      await k.cleanup();
    }
  });

  it('fires parent agent wait when turn.release or disconnect recovery resets running worker to idle', async () => {
    const k = await startTestKernel({ prefix: 'leaf-sched-release-wait-', serverOptions: { groupCommitMs: 1 } });
    const wakeups: WakeupEvent[] = [];
    k.server.scheduler.onWakeup((ev) => wakeups.push(ev));

    try {
      await upsertActor(k.client, { id: 'proj-race', kind: 'root', name: 'proj-race', status: 'idle' });

      // Case 1: step 1 commits actorStatus='running', then turn.release flips to 'idle'
      await upsertActor(k.client, { id: 'w-step-abort', kind: 'worker', name: 'w-step-abort', parentId: 'proj-race', projectId: 'proj-race', status: 'idle' });
      const acqAbort = await k.client.request<{ ok: boolean; leaseEpoch?: number }>({ op: 'turn.acquire', actorId: 'w-step-abort', turnId: 'turn-abort-1' });
      const waitAbort = await k.client.request<{ id: string; status: string }>({ op: 'wait.register', wait: { actorId: 'proj-race', waitKind: 'agent', targetId: 'w-step-abort', nextHint: 'resume after abort release' } });
      assert.equal(waitAbort.status, 'waiting');

      await k.client.request({
        op: 'boundary.commit',
        boundary: { actorId: 'w-step-abort', turnId: 'turn-abort-1', leaseEpoch: acqAbort.leaseEpoch, idempotencyKey: 'i3537-w2-a6-step-abort-1', actorStatus: 'running', messages: [{ id: 'msg-abort-step1', role: 'assistant', kind: 'say', summary: 'step 1 done' }] },
      });
      await k.client.request({ op: 'turn.release', actorId: 'w-step-abort', turnId: 'turn-abort-1', leaseEpoch: acqAbort.leaseEpoch });

      await waitFor(() => (k.db.raw.prepare(`SELECT status FROM actor_waits WHERE id = ?`).get(waitAbort.id) as { status: string } | undefined)?.status === 'fired', 2000);
      assert.equal((k.db.raw.prepare(`SELECT status FROM actors WHERE id = 'w-step-abort'`).get() as { status: string }).status, 'idle');
      const abortInbox = k.db.raw.prepare(`SELECT payload FROM inbox WHERE target_actor_id = 'proj-race' AND kind = 'wait.satisfied' AND ref_id = 'w-step-abort'`).get() as { payload: string } | undefined;
      assert.ok(abortInbox);
      assert.equal(JSON.parse(abortInbox!.payload).trigger, 'agent_idle_completed');
      assert.equal(JSON.parse(abortInbox!.payload).next, 'resume after abort release');
      assert.ok(wakeups.some((w) => w.actorId === 'proj-race' && w.reason === 'wait.satisfied'));

      // Case 2: runner disconnects mid-turn after step 1 boundary.commit
      await upsertActor(k.client, { id: 'w-disconnect', kind: 'worker', name: 'w-disconnect', parentId: 'proj-race', projectId: 'proj-race', status: 'idle' });
      const runnerClient = await k.connectClient();
      const acqDisc = await runnerClient.request<{ ok: boolean; leaseEpoch?: number }>({ op: 'turn.acquire', actorId: 'w-disconnect', turnId: 'turn-disc-1' });
      const waitDisc = await k.client.request<{ id: string; status: string }>({ op: 'wait.register', wait: { actorId: 'proj-race', waitKind: 'agent', targetId: 'w-disconnect', nextHint: 'resume after disconnect' } });
      assert.equal(waitDisc.status, 'waiting');
      await runnerClient.request({
        op: 'boundary.commit',
        boundary: { actorId: 'w-disconnect', turnId: 'turn-disc-1', leaseEpoch: acqDisc.leaseEpoch, idempotencyKey: 'i3537-w2-a6-disc-1', actorStatus: 'running', messages: [{ id: 'msg-disc-step1', role: 'assistant', kind: 'say', summary: 'partial before crash' }] },
      });
      await runnerClient.close();

      await waitFor(() => (k.db.raw.prepare(`SELECT status FROM actor_waits WHERE id = ?`).get(waitDisc.id) as { status: string } | undefined)?.status === 'fired', 2000);
      assert.equal((k.db.raw.prepare(`SELECT status FROM actors WHERE id = 'w-disconnect'`).get() as { status: string }).status, 'idle');
      const discInbox = k.db.raw.prepare(`SELECT payload FROM inbox WHERE target_actor_id = 'proj-race' AND kind = 'wait.satisfied' AND ref_id = 'w-disconnect'`).get() as { payload: string } | undefined;
      assert.ok(discInbox);
      assert.equal(JSON.parse(discInbox!.payload).trigger, 'agent_idle_completed');
      assert.equal(JSON.parse(discInbox!.payload).next, 'resume after disconnect');

      // Case 3: disconnected worker with undrained retry inbox must NOT prematurely fire parent wait
      await upsertActor(k.client, { id: 'w-disc-retry', kind: 'worker', name: 'w-disc-retry', parentId: 'proj-race', projectId: 'proj-race', status: 'idle' });
      const retryRunner = await k.connectClient();
      const acqRetry = await retryRunner.request<{ ok: boolean; leaseEpoch?: number }>({ op: 'turn.acquire', actorId: 'w-disc-retry', turnId: 'turn-retry-1' });
      await retryRunner.request({
        op: 'boundary.commit',
        boundary: { actorId: 'w-disc-retry', turnId: 'turn-retry-1', leaseEpoch: acqRetry.leaseEpoch, idempotencyKey: 'i3537-w2-a6-retry-1', actorStatus: 'running', messages: [{ id: 'msg-retry-step1', role: 'assistant', kind: 'say', summary: 'step 1' }] },
      });
      await k.client.request({ op: 'inbox.post', message: { targetActorId: 'w-disc-retry', senderId: 'proj-race', kind: 'task', payload: { text: 'pending retry work' } } });
      const waitRetry = await k.client.request<{ id: string; status: string }>({ op: 'wait.register', wait: { actorId: 'proj-race', waitKind: 'agent', targetId: 'w-disc-retry', nextHint: 'should wait for retry' } });
      assert.equal(waitRetry.status, 'waiting');

      await retryRunner.close();
      await waitFor(() => (k.db.raw.prepare(`SELECT status FROM actors WHERE id = 'w-disc-retry'`).get() as { status: string }).status === 'idle', 2000);
      await sleep(80);
      assert.equal((k.db.raw.prepare(`SELECT status FROM actor_waits WHERE id = ?`).get(waitRetry.id) as { status: string }).status, 'waiting');
    } finally {
      await k.cleanup();
    }
  });
});

describe('Bounded TurnScheduler draining lease', () => {
  it('isolates the root lease from worker capacity without bypassing serialization or drain', () => {
    const h = openTempKernelDb('leaf-sched-root-slot-');
    const scheduler = new TurnScheduler(h.db, new SpendLedgerMap(), {
      getSettings: () => ({ maxConcurrent: 1 }),
    });
    const events: WakeupEvent[] = [];
    scheduler.onWakeup((event) => events.push(event));
    try {
      const now = Date.now();
      h.db.raw.exec(`
        INSERT INTO actors (id, kind, name, status, updated_at)
          VALUES ('coordinator', 'root', 'Chat', 'idle', 1),
                 ('root', 'worker', 'Worker', 'idle', 1),
                 ('queued', 'worker', 'Queued', 'idle', 1);
        INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, created_at)
          VALUES ('queued', 'coordinator', 'task', '{}', 'now', 1, 1);
      `);
      const chat = scheduler.tryAcquireTurn('coordinator', 'chat', 'conn:1', now);
      assert.ok(chat.ok);
      scheduler.markTurnRecoveringIfOwned('coordinator', 'conn:1');
      const worker = scheduler.tryAcquireTurn('root', 'work', 'conn:2', now);
      assert.ok(worker.ok, 'a recovering root must leave the single worker slot free');
      scheduler.finishDisconnectRecovery('coordinator', chat.leaseEpoch);
      assert.deepEqual(scheduler.tryAcquireTurn('coordinator', 'second', 'conn:3', now),
        { ok: false, reason: 'actor_busy', actorId: 'coordinator', activeTurnId: 'chat' });
      assert.deepEqual(scheduler.tryAcquireTurn('queued', 'extra', 'conn:3', now),
        { ok: false, reason: 'scheduler_draining', actorId: 'queued' });
      assert.ok(scheduler.releaseTurn('coordinator', 'chat', now, chat.leaseEpoch, true).released);
      scheduler.emitPostReleaseNotifications('coordinator', now);
      assert.equal(events.length, 0, 'root release cannot free worker capacity');
      scheduler.setDraining(true, { now });
      assert.deepEqual(scheduler.tryAcquireTurn('coordinator', 'second', 'conn:3', now),
        { ok: false, reason: 'scheduler_draining', actorId: 'coordinator' });
      scheduler.setDraining(false, { now });
      events.length = 0;
      assert.ok(scheduler.tryAcquireTurn('coordinator', 'second', 'conn:3', now).ok);
      assert.ok(scheduler.releaseTurn('root', 'work', now, worker.leaseEpoch, true).released);
      assert.equal(events.length, 0);
      scheduler.emitPostReleaseNotifications('root', now);
      assert.deepEqual(events.map(e => [e.actorId, e.reason]), [['queued', 'capacity_recovered']]);
      assert.ok(scheduler.tryAcquireTurn('queued', 'extra', 'conn:2', now).ok);
    } finally {
      scheduler.close();
      h.cleanup();
    }
  });

  it('wakes a sibling that lost workspace capacity while another turn was active', () => {
    const h = openTempKernelDb('leaf-sched-capacity-release-');
    const scheduler = new TurnScheduler(h.db, new SpendLedgerMap(), {
      getSettings: () => ({ maxConcurrent: 1 }),
    });
    const wakeups: WakeupEvent[] = [];
    scheduler.onWakeup((event) => wakeups.push(event));
    try {
      const now = Date.now();
      h.db.raw.exec(`
        INSERT INTO actors (id, kind, name, status, updated_at)
          VALUES ('actor-a', 'worker', 'Actor A', 'idle', ${now}),
                 ('actor-b', 'worker', 'Actor B', 'idle', ${now});
        INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, created_at)
          VALUES ('actor-b', 'actor-a', 'task', '{"text":"queued"}', 'now', ${now}, ${now});
      `);
      const acquired = scheduler.tryAcquireTurn('actor-a', 'turn-a', 'conn:a', now);
      assert.equal(acquired.ok, true);

      scheduler.notifyInboxEnqueued('actor-b', { now, reason: 'inbox' });
      assert.deepEqual(
        scheduler.tryAcquireTurn('actor-b', 'turn-b', 'conn:b', now),
        { ok: false, reason: 'scheduler_draining', actorId: 'actor-b' },
      );

      assert.equal(
        scheduler.releaseTurn('actor-a', 'turn-a', now + 1, acquired.ok ? acquired.leaseEpoch : undefined).released,
        true,
      );
      assert.ok(
        wakeups.some((event) => event.actorId === 'actor-b' && event.reason === 'capacity_recovered'),
        'releaseTurn must retry a runnable sibling after freeing the workspace slot',
      );
    } finally {
      scheduler.close();
      h.cleanup();
    }
  });

  it('coalesces deferred post-commit capacity probes across one release wave', async () => {
    const h = openTempKernelDb('leaf-sched-capacity-coalesce-');
    const scheduler = new TurnScheduler(h.db, new SpendLedgerMap(), {
      getSettings: () => ({ maxConcurrent: 2 }),
    });
    const wakeups: WakeupEvent[] = [];
    scheduler.onWakeup((event) => wakeups.push(event));
    try {
      const now = Date.now();
      h.db.raw.exec(`
        INSERT INTO actors (id, kind, name, status, updated_at)
          VALUES ('release-a', 'worker', 'Release A', 'idle', ${now}),
                 ('release-b', 'worker', 'Release B', 'idle', ${now}),
                 ('queued-capacity', 'worker', 'Queued', 'idle', ${now});
        INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, created_at)
          VALUES ('queued-capacity', 'release-a', 'task', '{"text":"queued"}', 'now', ${now}, ${now});
      `);
      const a = scheduler.tryAcquireTurn('release-a', 'turn-a', 'conn:a', now);
      const b = scheduler.tryAcquireTurn('release-b', 'turn-b', 'conn:b', now);
      assert.equal(a.ok, true);
      assert.equal(b.ok, true);
      assert.equal(scheduler.releaseTurn('release-a', 'turn-a', now + 1, a.ok ? a.leaseEpoch : undefined, true).released, true);
      assert.equal(scheduler.releaseTurn('release-b', 'turn-b', now + 1, b.ok ? b.leaseEpoch : undefined, true).released, true);

      scheduler.emitPostReleaseNotifications('release-a', now + 1, true);
      scheduler.emitPostReleaseNotifications('release-b', now + 1, true);
      await sleep(0);

      assert.deepEqual(
        wakeups.map((event) => [event.actorId, event.reason]),
        [['queued-capacity', 'capacity_recovered']],
      );
    } finally {
      scheduler.close();
      h.cleanup();
    }
  });

  it('auto-expires draining after bounded TTL, supports renewal, clamps excessive TTL, and allows explicit undrain', () => {
    const h = openTempKernelDb('leaf-sched-drain-unit-');
    const scheduler = new TurnScheduler(h.db, new SpendLedgerMap());
    try {
      h.db.raw.prepare(`INSERT INTO actors (id, kind, name, status, updated_at) VALUES (?, 'worker', ?, 'idle', 1)`).run('a1', 'worker-1');

      const t0 = 1_700_000_000_000;
      const on = scheduler.setDraining(true, { now: t0 });
      assert.equal(on.draining, true);
      assert.equal(on.drainingUntil, t0 + DEFAULT_DRAINING_TTL_MS);

      const blockedStart = scheduler.tryAcquireTurn('a1', 't-blocked-1', 'conn:1', t0 + 1_000);
      assert.equal(blockedStart.ok, false);
      if (!blockedStart.ok) assert.equal(blockedStart.reason, 'scheduler_draining');

      const blockedEdge = scheduler.tryAcquireTurn('a1', 't-blocked-2', 'conn:1', t0 + DEFAULT_DRAINING_TTL_MS - 1);
      assert.equal(blockedEdge.ok, false);
      if (!blockedEdge.ok) assert.equal(blockedEdge.reason, 'scheduler_draining');
      assert.equal(scheduler.getMetrics(t0 + DEFAULT_DRAINING_TTL_MS - 1).draining, true);

      const renewedAt = t0 + DEFAULT_DRAINING_TTL_MS - 10_000;
      const renewed = scheduler.setDraining(true, { now: renewedAt, ttlMs: 120_000 });
      assert.equal(renewed.draining, true);
      assert.equal(renewed.drainingUntil, renewedAt + 120_000);

      const stillBlocked = scheduler.tryAcquireTurn('a1', 't-blocked-3', 'conn:1', t0 + DEFAULT_DRAINING_TTL_MS + 10_000);
      assert.equal(stillBlocked.ok, false);
      if (!stillBlocked.ok) assert.equal(stillBlocked.reason, 'scheduler_draining');

      const afterExpiry = renewedAt + 120_000;
      const mExpired = scheduler.getMetrics(afterExpiry);
      assert.equal(mExpired.draining, false);
      assert.equal(mExpired.drainingUntil, null);

      const acquired = scheduler.tryAcquireTurn('a1', 't-recovered', 'conn:1', afterExpiry + 24 * 3_600_000);
      assert.equal(acquired.ok, true);
      if (acquired.ok) assert.equal(scheduler.releaseTurn('a1', 't-recovered', afterExpiry + 24 * 3_600_000, acquired.leaseEpoch).released, true);

      assert.equal(scheduler.setDraining(true, { now: t0, ttlMs: 24 * 3_600_000 }).drainingUntil, t0 + MAX_DRAINING_TTL_MS);

      const off = scheduler.setDraining(false, { now: t0 + 1_000 });
      assert.equal(off.draining, false);
      assert.equal(off.drainingUntil, null);
      assert.equal(scheduler.tryAcquireTurn('a1', 't-undrained', 'conn:1', t0 + 1_000).ok, true);
    } finally {
      scheduler.close();
      h.cleanup();
    }
  });

  it('auto-expires draining over RPC after ttlMs, wakes pending actors, and rejects invalid ttlMs', async () => {
    const k = await startTestKernel({ prefix: 'leaf-sched-drain-rpc-', serverOptions: { groupCommitMs: 1 } });
    const wakeups: WakeupEvent[] = [];
    k.server.scheduler.onWakeup((ev) => wakeups.push(ev));

    try {
      await upsertActor(k.client, { id: 'master', kind: 'root', name: 'Master', status: 'idle' });
      await assert.rejects(() => k.client.request({ op: 'scheduler.setDraining', draining: true, ttlMs: 0 }), /Invalid draining ttlMs/i);
      await assert.rejects(() => k.client.request({ op: 'scheduler.setDraining', draining: true, ttlMs: -50 }), /Invalid draining ttlMs/i);

      const d1 = await k.client.request<{ draining: boolean; drainingUntil: number | null }>({ op: 'scheduler.setDraining', draining: true, ttlMs: 120 });
      assert.equal(d1.draining, true);
      assert.equal(typeof d1.drainingUntil, 'number');

      const d2 = await k.client.request<{ draining: boolean; drainingUntil: number | null }>({ op: 'scheduler.setDraining', draining: true, ttlMs: 160 });
      assert.equal(d2.draining, true);
      assert.ok((d2.drainingUntil ?? 0) >= (d1.drainingUntil ?? 0));

      await k.client.request({ op: 'inbox.post', message: { targetActorId: 'master', senderId: 'user', kind: 'message', payload: { text: 'wake after drain lease expires' } } });
      const blocked = await k.client.request<{ ok: boolean; reason?: string }>({ op: 'turn.acquire', actorId: 'master', turnId: 'turn-blocked' });
      assert.equal(blocked.ok, false);
      assert.equal(blocked.reason, 'scheduler_draining');

      await waitFor(() => wakeups.some((w) => w.actorId === 'master' && w.reason === 'capacity_recovered'), 2000);
      const metricsAfter = await k.client.request<{ draining: boolean; drainingUntil: number | null }>({ op: 'scheduler.metrics' });
      assert.equal(metricsAfter.draining, false);
      assert.equal(metricsAfter.drainingUntil, null);
      assert.equal((await k.client.request<{ ok: boolean }>({ op: 'turn.acquire', actorId: 'master', turnId: 'turn-after-expiry' })).ok, true);
    } finally {
      await k.cleanup();
    }
  });

  it('metrics reaching the deadline before the timer wakes pending actors exactly once', () => {
    const h = openTempKernelDb('leaf-sched-drain-edge-');
    const scheduler = new TurnScheduler(h.db, new SpendLedgerMap());
    try {
      h.db.raw.exec(`
        INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('a', 'root', 'A', 'idle', 1);
        INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, created_at)
          VALUES ('a', 'user', 'user_message', '{}', 'now', 1, 1);
      `);
      const events: WakeupEvent[] = [];
      scheduler.onWakeup((ev) => events.push(ev));
      const deadline = scheduler.setDraining(true, { ttlMs: 1000 }).drainingUntil!;
      assert.equal(scheduler.getMetrics(deadline - 1).draining, true);
      assert.equal(events.length, 0);
      assert.equal(scheduler.getMetrics(deadline).draining, false);
      assert.equal(scheduler.getMetrics(deadline + 1).drainingUntil, null);
      assert.deepEqual(events.map((e) => [e.actorId, e.reason]), [['a', 'capacity_recovered']]);
    } finally {
      scheduler.close();
      h.cleanup();
    }
  });
});

describe('Conditional schedules: hold timeout & clause limit parity', () => {
  it('times out at deadline when hold duration was not completed before timeoutAt, and succeeds when satisfied before deadline', () => {
    const t0 = 1_700_000_000_000;
    const min = 60_000;
    const parsed = parseWhenSchedule('if agent5:idle for 5m timeout 10m', t0);
    assert.equal(parsed.kind, 'conditional');
    const cond = parsed.condition!;
    assert.equal(cond.holdMs, 5 * min);
    assert.equal(cond.timeoutAt, t0 + 10 * min);

    const idleEnv = { load1: 0.1, load5: 0.1, isActorIdle: (id: string) => id === 'agent5' };
    const busyEnv = { load1: 0.1, load5: 0.1, isActorIdle: () => false };

    const at8m = stepConditionCheck(cond, busyEnv, null, t0 + 8 * min);
    assert.deepEqual(at8m, { satisfiedSince: null, shouldFire: false, timedOut: false });
    const at9m = stepConditionCheck(cond, idleEnv, at8m.satisfiedSince, t0 + 9 * min);
    assert.deepEqual(at9m, { satisfiedSince: t0 + 9 * min, shouldFire: false, timedOut: false });
    const at9m59s = stepConditionCheck(cond, idleEnv, at9m.satisfiedSince, t0 + 10 * min - 1_000);
    assert.deepEqual(at9m59s, { satisfiedSince: t0 + 9 * min, shouldFire: false, timedOut: false });
    assert.deepEqual(stepConditionCheck(cond, idleEnv, at9m59s.satisfiedSince, t0 + 10 * min), { satisfiedSince: null, shouldFire: true, timedOut: true });
    assert.deepEqual(stepConditionCheck(cond, idleEnv, at9m.satisfiedSince, t0 + 14 * min), { satisfiedSince: null, shouldFire: true, timedOut: true });

    const start4m = stepConditionCheck(cond, idleEnv, null, t0 + 4 * min);
    assert.deepEqual(start4m, { satisfiedSince: t0 + 4 * min, shouldFire: false, timedOut: false });
    assert.deepEqual(stepConditionCheck(cond, idleEnv, start4m.satisfiedSince, t0 + 9 * min), { satisfiedSince: t0 + 4 * min, shouldFire: true, timedOut: false });
    assert.deepEqual(stepConditionCheck(cond, idleEnv, t0 + 4 * min + 58_000, t0 + 10 * min + 500), { satisfiedSince: t0 + 4 * min + 58_000, shouldFire: true, timedOut: false });

    const zeroHold = parseWhenSchedule('if agent5:idle timeout 10m', t0).condition!;
    assert.deepEqual(stepConditionCheck(zeroHold, idleEnv, null, t0 + 10 * min), { satisfiedSince: null, shouldFire: true, timedOut: true });
  });

  it('persists timedOut=true on continuous TimerScheduler run when hold crosses timeoutAt (parity with overdue restart)', async () => {
    const k = await startTestKernel({ prefix: 'leaf-sched-cond-live-', serverOptions: { groupCommitMs: 1 } });
    k.server.timers.setConditionPollMs(20);
    const wakeups: WakeupEvent[] = [];
    k.server.scheduler.onWakeup((ev) => wakeups.push(ev));

    try {
      await upsertActor(k.client, { id: 'watcher', kind: 'worker', name: 'watcher', status: 'idle' });
      await upsertActor(k.client, { id: 'agent5', kind: 'worker', name: 'agent5', status: 'running' });

      await k.client.request({ op: 'inbox.post', message: { targetActorId: 'watcher', senderId: 'watcher', kind: 'alarm', payload: { text: 'late-hold-timeout', when: 'if agent5:idle for 200ms timeout 220ms' } } });
      await sleep(120);
      await upsertActor(k.client, { id: 'agent5', kind: 'worker', name: 'agent5', status: 'idle' });

      await waitFor(() => wakeups.some((w) => w.actorId === 'watcher'), 2000);
      const row = k.db.raw.prepare(`SELECT payload FROM inbox WHERE target_actor_id = 'watcher' ORDER BY seq DESC LIMIT 1`).get() as { payload: string };
      const payload = JSON.parse(row.payload) as { timedOut?: boolean; conditionSatisfiedAt?: number };
      assert.equal(payload.timedOut, true);
      assert.equal(payload.conditionSatisfiedAt, undefined);

      await upsertActor(k.client, { id: 'watcher-ok', kind: 'worker', name: 'watcher-ok', status: 'idle' });
      await k.client.request({ op: 'inbox.post', message: { targetActorId: 'watcher-ok', senderId: 'watcher-ok', kind: 'alarm', payload: { text: 'timely-hold-ok', when: 'if agent5:idle for 60ms timeout 1s' } } });
      await waitFor(() => wakeups.some((w) => w.actorId === 'watcher-ok'), 2000);
      const okRow = k.db.raw.prepare(`SELECT payload FROM inbox WHERE target_actor_id = 'watcher-ok' ORDER BY seq DESC LIMIT 1`).get() as { payload: string };
      const okPayload = JSON.parse(okRow.payload) as { timedOut?: boolean; conditionSatisfiedAt?: number };
      assert.equal(okPayload.timedOut, undefined);
      assert.equal(typeof okPayload.conditionSatisfiedAt, 'number');
    } finally {
      await k.cleanup();
    }
  });

  it('accepts 32 clauses consistently across parse and validation, and rejects 33 clauses at parse time', () => {
    const t0 = 1_700_000_000_000;
    assert.equal(MAX_CONDITION_CLAUSES, 32);

    const parsed32 = parseWhenSchedule(buildIdleConditionExpr(32), t0);
    assert.equal(parsed32.kind, 'conditional');
    assert.equal(parsed32.condition?.clauses.length, 32);
    assert.equal(isValidConditionSchedule(parsed32.condition, t0 + 10_000), true);

    assert.throws(() => parseWhenSchedule(buildIdleConditionExpr(33), t0), (err: unknown) => {
      const e = err as Error & { code?: string };
      assert.equal(e.code, 'INVALID_ARGUMENT');
      assert.match(e.message, /1\.\.32/);
      assert.match(e.message, /33/);
      return true;
    });

    assert.throws(() => parseWhenSchedule('if agent0:idle for 48h timeout 2h', t0), (err: unknown) => {
      const e = err as Error & { code?: string };
      assert.equal(e.code, 'INVALID_ARGUMENT');
      assert.match(e.message, /holdMs/i);
      return true;
    });
  });

  it('rejects 33-clause inbox.post via RPC and rehydrates + fires 32-clause conditional timer across kernel restart', async () => {
    const dir = makeTmpDir('leaf-sched-cond32-');
    const expr32WithLoad = `if load5<1 and ${Array.from({ length: 31 }, (_, i) => `agent${i}:idle`).join(' and ')} timeout 2h`;

    try {
      const k1 = await startTestKernel({ dir, serverOptions: { groupCommitMs: 1 } });
      k1.server.timers.setConditionPollMs(20);
      k1.server.timers.setLoadAvgProvider(() => [5.0, 5.0, 5.0]);
      try {
        await upsertActor(k1.client, { id: 'watcher', kind: 'worker', name: 'watcher', status: 'idle' });
        await upsertActor(k1.client, { id: 'watcher-idle32', kind: 'worker', name: 'watcher-idle32', status: 'idle' });
        for (let i = 0; i < 33; i += 1) {
          await upsertActor(k1.client, { id: `agent${i}`, kind: 'worker', name: `agent${i}`, status: i === 31 ? 'running' : 'idle' });
        }

        await assert.rejects(
          () => k1.client.request({ op: 'inbox.post', message: { targetActorId: 'watcher', senderId: 'watcher', kind: 'alarm', payload: { text: 'too-many-clauses', when: buildIdleConditionExpr(33) } } }),
          /1\.\.32/,
        );
        assert.equal((k1.db.raw.prepare(`SELECT COUNT(*) AS n FROM inbox WHERE target_actor_id = 'watcher'`).get() as { n: number }).n, 0);

        await k1.client.request({ op: 'inbox.post', message: { targetActorId: 'watcher', senderId: 'watcher', kind: 'alarm', payload: { text: 'max-32-clauses-load', when: expr32WithLoad } } });
        await k1.client.request({ op: 'inbox.post', message: { targetActorId: 'watcher-idle32', senderId: 'watcher-idle32', kind: 'alarm', payload: { text: 'max-32-clauses-idle', when: buildIdleConditionExpr(32) } } });
        assert.equal(
          (k1.db.raw.prepare(`SELECT COUNT(*) AS n FROM inbox WHERE target_actor_id IN ('watcher', 'watcher-idle32') AND drained_at IS NULL`).get() as { n: number }).n,
          2,
        );
      } finally {
        await k1.cleanup();
      }

      let simLoad: [number, number, number] = [5.0, 5.0, 5.0];
      const db2 = openKernelDb(path.join(dir, 'state.db'));
      const sock2 = path.join(dir, 'kernel.sock');
      const server2 = new KernelServer(db2, { socketPath: sock2, groupCommitMs: 1, idleSweepIntervalMs: 0 });
      server2.timers.setConditionPollMs(20);
      server2.timers.setLoadAvgProvider(() => simLoad);
      const client2 = new KernelClient(sock2);
      const wakeups: WakeupEvent[] = [];
      server2.scheduler.onWakeup((ev) => wakeups.push(ev));
      try {
        await server2.start();
        await client2.connect();
        await waitFor(() => wakeups.some((w) => w.actorId === 'watcher-idle32' && w.reason === 'timer'), 2000);
        await sleep(80);
        assert.equal(wakeups.filter((w) => w.actorId === 'watcher').length, 0);

        simLoad = [0.2, 0.2, 0.2];
        await waitFor(() => wakeups.some((w) => w.actorId === 'watcher' && w.reason === 'timer'), 2000);

        for (const actorId of ['watcher', 'watcher-idle32']) {
          const row = db2.raw.prepare(`SELECT payload FROM inbox WHERE target_actor_id = ? LIMIT 1`).get(actorId) as { payload: string };
          const parsed = JSON.parse(row.payload) as { conditionSatisfiedAt?: number; timedOut?: boolean };
          assert.equal(typeof parsed.conditionSatisfiedAt, 'number');
          assert.equal(parsed.timedOut, undefined);
        }
        assert.equal(wakeups.filter((w) => w.actorId === 'watcher').length, 1);
      } finally {
        await client2.close();
        await server2.close();
        db2.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Periodic delay-first persistence, multi-issue ready-queue & progress-report waits', () => {
  it('secondary issues handed to the same worker (via follow-up post, or issueIds) are promoted and excluded from ready queues', async () => {
    const k = await startTestKernel({ prefix: 'leaf-sched-multi-issue-' });
    seedAutopilot(k.db.raw);
    try {
      await upsertActor(k.client, { id: 'agent1', kind: 'root', name: 'Master', status: 'idle', workDir: k.dir });
      for (const [id, num, title] of [
        ['I4102', 4102, 'Primary issue'],
        ['I4095', 4095, 'Second issue in same delegate brief'],
        ['I4110', 4110, 'Third issue via follow-up message'],
        ['I4111', 4111, 'Fourth issue via explicit issueIds'],
        ['I4133', 4133, 'Unrelated issue mentioned negatively'],
        ['I4199', 4199, 'Genuinely ready unassigned issue'],
      ] as const) {
        await k.client.request({ op: 'issue.create', issue: { id, num, title, status: 'todo' } });
      }

      k.db.raw.prepare("UPDATE issues SET defer_until=-1 WHERE id='I4095'").run();
      await upsertActor(k.client, { id: 'w1', kind: 'worker', name: 'w1', parentId: 'agent1', status: 'running', issueId: 'I4102', requireOpenIssue: true });
      await k.client.request({ op: 'inbox.post', message: { targetActorId: 'w1', senderId: 'agent1', kind: 'delegate', refId: 'I4102', payload: { cli: 'agy', goal: '避重 [[I4102]]、[[I4095]]、[[I4133]]' } } });

      assert.equal((k.db.raw.prepare("SELECT status FROM issues WHERE id='I4095'").get() as { status: string } | undefined)?.status, 'todo');
      assert.equal((k.db.raw.prepare("SELECT defer_until FROM issues WHERE id='I4095'").get() as { defer_until: number } | undefined)?.defer_until, -1);
      assert.equal(k.db.raw.prepare("SELECT 1 FROM actor_issues WHERE issue_id='I4095'").get(), undefined);

      await k.client.request({ op: 'inbox.post', message: { targetActorId: 'w1', senderId: 'agent1', kind: 'delegate', refId: 'I4102', payload: { issueIds: ['I4102', 'I4095'] } } });
      await k.client.request({ op: 'inbox.post', message: { targetActorId: 'w1', senderId: 'agent1', kind: 'message', refId: 'I4110', payload: { body: '顺手把 I4110 一并修了' } } });
      await k.client.request({ op: 'inbox.post', message: { targetActorId: 'w1', senderId: 'agent1', kind: 'delegate', refId: 'I4102', payload: { goal: 'batch update', issueIds: ['I4102', 'I4111'] } } });

      const statusOf = (id: string) => (k.db.raw.prepare(`SELECT status FROM issues WHERE id = ?`).get(id) as { status: string }).status;
      for (const id of ['I4102', 'I4095', 'I4110', 'I4111']) assert.equal(statusOf(id), 'doing');
      assert.equal(statusOf('I4133'), 'todo');
      assert.equal(statusOf('I4199'), 'todo');

      const w1Rec = await k.client.request<ActorRecord>({ op: 'actor.get', actorId: 'w1' });
      assert.equal(w1Rec.issueId, 'I4102');
      assert.deepEqual(w1Rec.issueIds, ['I4102', 'I4095', 'I4110', 'I4111']);
      const bySecondary = await k.client.request<{ actors: ActorRecord[] }>({ op: 'actor.list', filter: { issueId: 'I4095' } });
      assert.deepEqual(bySecondary.actors.map((a) => a.id), ['w1']);

      // Wave-drop idle_sweep must exclude all 4 issues bound to w1 even if reset to todo
      k.db.raw.prepare(`UPDATE issues SET status = 'todo' WHERE id = 'I4095'`).run();
      for (const tempId of ['w-temp-1', 'w-temp-2']) {
        await upsertActor(k.client, { id: tempId, kind: 'worker', name: tempId, parentId: 'agent1', status: 'running', issueId: 'I4102' });
      }
      k.server.timers.onWorkerActivated(Date.now());
      for (const tempId of ['w-temp-1', 'w-temp-2']) {
        await upsertActor(k.client, { id: tempId, kind: 'worker', name: tempId, parentId: 'agent1', status: 'exited', issueId: 'I4102' });
      }

      assert.deepEqual((await k.server.timers.sweepIdleProjects(Date.now())).wokenProjects, ['agent1']);
      const sweepRow = k.db.raw.prepare(`SELECT payload FROM inbox WHERE target_actor_id = 'agent1' AND kind = 'idle_sweep' ORDER BY seq DESC LIMIT 1`).get() as { payload: string } | undefined;
      assert.ok(sweepRow);
      const readyIds = (JSON.parse(sweepRow!.payload) as { readyIssueIds: string[] }).readyIssueIds;
      for (const bound of ['I4102', 'I4095', 'I4110', 'I4111']) assert.equal(readyIds.includes(bound), false);
      assert.equal(readyIds.includes('I4133'), true);
      assert.equal(readyIds.includes('I4199'), true);

      const patched = await k.client.request<{ actor: ActorRecord }>({ op: 'actor.patch', actorId: 'w1', patch: { issueIds: ['I4102', 'I4095'] } });
      assert.deepEqual(patched.actor.issueIds, ['I4102', 'I4095']);
      assert.equal(statusOf('I4095'), 'todo');
      const cleared = await k.client.request<{ actor: ActorRecord }>({ op: 'actor.patch', actorId: 'w1', patch: { issueId: null } });
      assert.equal(cleared.actor.issueId, null);
      assert.equal(cleared.actor.issueIds, undefined);
    } finally {
      await k.cleanup();
    }
  });

  it('progress report from running worker keeps wait waiting and preserves next_hint until real completion', async () => {
    const k = await startTestKernel({ prefix: 'leaf-sched-progress-wait-' });
    try {
      await upsertActor(k.client, { id: 'agent1', kind: 'root', name: 'Master', status: 'idle', workDir: k.dir });
      await upsertActor(k.client, { id: 'w-progress', kind: 'worker', name: 'w-progress', parentId: 'agent1', status: 'running', workDir: k.dir });
      await upsertActor(k.client, { id: 'w-end', kind: 'worker', name: 'w-end', parentId: 'agent1', status: 'running', workDir: k.dir });

      const acqProg = await k.client.request<{ ok: boolean; leaseEpoch?: number }>({ op: 'turn.acquire', actorId: 'w-progress', turnId: 'turn-prog-1' });
      const acqEnd = await k.client.request<{ ok: boolean; leaseEpoch?: number }>({ op: 'turn.acquire', actorId: 'w-end', turnId: 'turn-end-1' });
      assert.equal(acqProg.ok, true);
      assert.equal(acqEnd.ok, true);

      const waitProg = await k.client.request<{ id: string; status: string }>({ op: 'wait.register', wait: { actorId: 'agent1', waitKind: 'agent', targetId: 'w-progress', nextHint: '做第三轮双重核验' } });
      const waitEnd = await k.client.request<{ id: string; status: string }>({ op: 'wait.register', wait: { actorId: 'agent1', waitKind: 'agent', targetId: 'w-end', nextHint: '合并分支并回归验证' } });
      assert.equal(waitProg.status, 'waiting');
      assert.equal(waitEnd.status, 'waiting');

      const readWait = (id: string) =>
        k.db.raw.prepare(`SELECT status, fired_at, next_hint FROM actor_waits WHERE id = ?`).get(id) as { status: string; fired_at: number | null; next_hint: string };

      // 1. Mid-turn progress report keeps wait waiting
      const progPost = await k.client.request<{ inboxSeq: number }>({ op: 'inbox.post', message: { targetActorId: 'agent1', senderId: 'w-progress', kind: 'message', payload: { body: '交付目录不可写、还在处理' } } });
      assert.equal(readWait(waitProg.id).status, 'waiting');
      assert.equal(readWait(waitProg.id).fired_at, null);
      assert.equal(readWait(waitProg.id).next_hint, '做第三轮双重核验');
      assert.deepEqual(JSON.parse((k.db.raw.prepare(`SELECT payload FROM inbox WHERE seq = ?`).get(progPost.inboxSeq) as { payload: string }).payload), { body: '交付目录不可写、还在处理' });

      // 2. Quiescent idle completion fires wait with next_hint
      await k.client.request({
        op: 'boundary.commit',
        boundary: { actorId: 'w-progress', turnId: 'turn-prog-1', leaseEpoch: acqProg.leaseEpoch, idempotencyKey: 'i4170-prog-done', actorStatus: 'idle', messages: [{ id: 'msg-prog-1', role: 'assistant', kind: 'say', summary: 'finished work' }] },
      });
      await k.client.request({ op: 'turn.release', actorId: 'w-progress', turnId: 'turn-prog-1', leaseEpoch: acqProg.leaseEpoch });
      await waitFor(() => readWait(waitProg.id).status === 'fired', 3000);
      const satMsg = k.db.raw.prepare(`SELECT payload FROM inbox WHERE target_actor_id = 'agent1' AND kind = 'wait.satisfied' AND ref_id = 'w-progress'`).get() as { payload: string } | undefined;
      assert.ok(satMsg);
      const satPayload = JSON.parse(satMsg!.payload) as Record<string, unknown>;
      assert.equal(satPayload.trigger, 'agent_idle_completed');
      assert.equal(satPayload.next, '做第三轮双重核验');

      // 3. Progress report then --end final reply satisfies wait without duplicate wait.satisfied
      await k.client.request({ op: 'inbox.post', message: { targetActorId: 'agent1', senderId: 'w-end', kind: 'message', payload: { body: '第一阶段已通过，继续跑全量测试' } } });
      assert.equal(readWait(waitEnd.id).status, 'waiting');
      const endPost = await k.client.request<{ inboxSeq: number }>({ op: 'inbox.post', message: { targetActorId: 'agent1', senderId: 'w-end', kind: 'message', payload: { body: '全部单测已通过', end: true } } });
      assert.equal(readWait(waitEnd.id).status, 'fired');
      assert.ok((readWait(waitEnd.id).fired_at ?? 0) > 0);
      assert.equal((k.db.raw.prepare(`SELECT COUNT(*) AS c FROM inbox WHERE target_actor_id = 'agent1' AND kind = 'wait.satisfied' AND ref_id = 'w-end'`).get() as { c: number }).c, 0);

      const endPayload = JSON.parse((k.db.raw.prepare(`SELECT payload FROM inbox WHERE seq = ?`).get(endPost.inboxSeq) as { payload: string }).payload) as Record<string, unknown>;
      assert.equal(endPayload.waitNext, '合并分支并回归验证');
      assert.ok(typeof endPayload.body === 'string' && endPayload.body.includes('全部单测已通过') && endPayload.body.includes('[wait next: 合并分支并回归验证]'));

      // A silent completion before release settles the wait without scheduling a second wake.
      const silent = await k.client.request<{ id: string }>({
        op: 'wait.register', wait: { actorId: 'agent1', waitKind: 'agent', targetId: 'w-end', nextHint: 'review' },
      });
      for (const end of [false, true]) {
        const { inboxSeq } = await k.client.request<{ inboxSeq: number }>({
          op: 'inbox.post', message: { targetActorId: 'agent1', senderId: 'w-end', kind: 'message',
            readUrgency: 'next', payload: { body: 'silent', end } },
        });
        assert.equal(readWait(silent.id).status, end ? 'fired' : 'waiting');
        const row = k.db.raw.prepare('SELECT read_urgency, payload FROM inbox WHERE seq=?').get(inboxSeq)!;
        assert.equal(row.read_urgency, 'next');
        if (end) assert.equal(JSON.parse(String(row.payload)).waitNext, 'review');
      }

      // 4. Delayed progress report from running worker stays waiting until kill/exit
      await upsertActor(k.client, { id: 'w-running-only', kind: 'worker', name: 'w-running-only', parentId: 'agent1', status: 'running', workDir: k.dir });
      const waitRunOnly = await k.client.request<{ id: string; status: string }>({ op: 'wait.register', wait: { actorId: 'agent1', waitKind: 'agent', targetId: 'w-running-only', nextHint: '检查终态交付' } });
      const schedProg = await k.client.request<{ inboxSeq: number }>({ op: 'inbox.post', message: { targetActorId: 'agent1', senderId: 'w-running-only', kind: 'message', deliverAt: Date.now() + 80, payload: { body: '定时进度汇报' } } });
      await waitFor(() => {
        const row = k.db.raw.prepare(`SELECT delivered_at FROM inbox WHERE seq = ?`).get(schedProg.inboxSeq) as { delivered_at: number | null } | undefined;
        return row?.delivered_at !== null && row?.delivered_at !== undefined;
      }, 2000);
      assert.equal(readWait(waitRunOnly.id).status, 'waiting');

      await k.client.request({ op: 'actor.kill', actorId: 'w-running-only', reason: 'done' });
      assert.equal(readWait(waitRunOnly.id).status, 'fired');
      const exitSat = k.db.raw.prepare(`SELECT payload FROM inbox WHERE target_actor_id = 'agent1' AND kind = 'wait.satisfied' AND ref_id = 'w-running-only'`).get() as { payload: string } | undefined;
      assert.ok(exitSat);
      assert.equal(JSON.parse(exitSat!.payload).next, '检查终态交付');
    } finally {
      await k.cleanup();
    }
  });
});

describe('Wave 8 A3: Parked revisitAt wakeup, post scheduling, replyTo, compact sources & memory broadcast', () => {
  it('wakes parked issues when revisitAt expires, transitions stage to todo, and does not re-fire', async () => {
    const dir = makeTmpDir();
    const db = openKernelDb(path.join(dir, 'state.db'));
    const sock = path.join(dir, 'kernel.sock');
    const server = new KernelServer(db, {
      socketPath: sock,
      groupCommitMs: 1,
      idleSweepIntervalMs: 0,
    });
    const client = new KernelClient(sock);
    const wakeups: WakeupEvent[] = [];
    server.scheduler.onWakeup((ev) => wakeups.push(ev));

    await server.start();
    await client.connect();
    try {
      const now = Date.now();
      const revisitAt = now + 10_000;

      await client.request({
        op: 'actor.upsert',
        actor: { id: 'proj-p', kind: 'root', name: 'p', status: 'idle' },
      });
      await client.request({
        op: 'issue.create',
        issue: {
          id: 'I-parked-1',
          num: 1,
          title: 'Revisit vendor contract',
          projectId: 'proj-p',
          assigneeId: 'proj-p',
          meta: { stage: 'parked', revisitAt },
        },
      });

      // Before revisitAt: must NOT wake
      const s1 = await server.timers.sweepIdleProjects(now);
      assert.deepEqual(s1.revisitedIssues, []);
      assert.equal(wakeups.length, 0);

      // a stored permanent defer takes precedence over an expired legacy revisit.
      db.raw.exec("UPDATE issues SET defer_until = -1 WHERE id = 'I-parked-1'");
      const deferred = await server.timers.sweepIdleProjects(revisitAt + 100);
      assert.deepEqual(deferred.revisitedIssues, []);
      assert.deepEqual(deferred.wokenProjects, []);
      assert.equal(wakeups.length, 0);
      assert.equal(db.raw.prepare("SELECT 1 FROM inbox WHERE target_actor_id = 'proj-p'").get(), undefined);
      const parked = db.raw.prepare("SELECT defer_until, meta FROM issues WHERE id = 'I-parked-1'").get()!;
      assert.equal(parked.defer_until, -1);
      assert.equal(JSON.parse(String(parked.meta)).stage, 'parked');
      assert.equal(JSON.parse(String(parked.meta)).revisitAt, revisitAt);

      // Explicitly clearing the defer restores the expired revisit.
      db.raw.exec("UPDATE issues SET defer_until = NULL WHERE id = 'I-parked-1'");
      // After revisitAt: MUST unpark to todo, post issue.revisit, and wake proj-p
      const s2 = await server.timers.sweepIdleProjects(revisitAt + 500);
      assert.deepEqual(s2.revisitedIssues, ['I-parked-1']);
      assert.ok(wakeups.some((w) => w.actorId === 'proj-p' && w.reason === 'idle_sweep'));

      const issueRow = db.raw
        .prepare(`SELECT meta FROM issues WHERE id = 'I-parked-1'`)
        .get() as { meta: string };
      const parsedMeta = JSON.parse(issueRow.meta) as { stage: string; revisitedAt?: number };
      assert.equal(parsedMeta.stage, 'todo');
      assert.ok(typeof parsedMeta.revisitedAt === 'number');

      const inboxRows = db.raw
        .prepare(`SELECT kind, read_urgency, ref_id FROM inbox WHERE target_actor_id = 'proj-p'`)
        .all() as Array<{ kind: string; read_urgency: string; ref_id: string }>;
      assert.equal(inboxRows.length, 1);
      assert.equal(inboxRows[0].kind, 'issue.revisit');
      assert.equal(inboxRows[0].read_urgency, 'now');
      assert.equal(inboxRows[0].ref_id, 'I-parked-1');

      // Third sweep does NOT re-emit issue.revisit
      const s3 = await server.timers.sweepIdleProjects(revisitAt + 2000);
      assert.deepEqual(s3.revisitedIssues, []);
    } finally {
      await client.close();
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('enforces read:next (no wakeup), read:soon (deferred wakeup), and read:now/interrupt (immediate + interrupt notify)', async () => {
    const dir = makeTmpDir();
    const db = openKernelDb(path.join(dir, 'state.db'));
    const sock = path.join(dir, 'kernel.sock');
    const server = new KernelServer(db, {
      socketPath: sock,
      groupCommitMs: 1,
      idleSweepIntervalMs: 0,
    });
    server.timers.setSoonWakeupDelayMs(130);

    const client = new KernelClient(sock);
    const wakeups: WakeupEvent[] = [];
    const notifies: KernelNotify[] = [];
    server.scheduler.onWakeup((ev) => wakeups.push(ev));
    client.onNotify((n) => notifies.push(n));

    await server.start();
    await client.connect();
    try {
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'a-next', kind: 'worker', name: 'next-w', status: 'idle' },
      });
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'a-soon', kind: 'worker', name: 'soon-w', status: 'idle' },
      });
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'a-int', kind: 'worker', name: 'int-w', status: 'idle' },
      });

      // 1. read: 'next' -> inserted into inbox, NEVER wakes idle actor
      await client.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'a-next',
          senderId: 'root',
          kind: 'message',
          readUrgency: 'next',
          payload: { text: 'FYI for next turn' },
        },
      });
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(wakeups.filter((w) => w.actorId === 'a-next').length, 0);
      const nextCount = db.raw
        .prepare(`SELECT COUNT(*) AS c FROM inbox WHERE target_actor_id = 'a-next' AND drained_at IS NULL`)
        .get() as { c: number };
      assert.equal(nextCount.c, 1);

      // 2. read: 'soon' -> NOT woken immediately, wakes after deferred delay
      const tSoon = Date.now();
      await client.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'a-soon',
          senderId: 'root',
          kind: 'message',
          readUrgency: 'soon',
          payload: { text: 'Handle soon #1' },
        },
      });
      assert.equal(wakeups.filter((w) => w.actorId === 'a-soon').length, 0);

      // Second read: 'soon' keeps the earlier timer rather than pushing it out
      await new Promise((r) => setTimeout(r, 40));
      await client.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'a-soon',
          senderId: 'root',
          kind: 'message',
          readUrgency: 'soon',
          payload: { text: 'Handle soon #2' },
        },
      });
      await waitFor(() => wakeups.some((w) => w.actorId === 'a-soon'), 2000);
      const elapsedSoon = Date.now() - tSoon;
      assert.ok(elapsedSoon >= 100, `Expected soon wakeup >= 100ms, got ${elapsedSoon}ms`);

      // 3. read: 'interrupt' -> interrupts active turn immediately
      await client.request({ op: 'turn.acquire', actorId: 'a-int', turnId: 'turn-1' });
      await client.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'a-int',
          senderId: 'user',
          kind: 'message',
          readUrgency: 'interrupt',
          payload: { text: 'STOP now', reason: 'owner_stop' },
        },
      });
      await waitFor(() => notifies.some((n) => n.event === 'interrupt' && n.actorId === 'a-int'), 1000);
    } finally {
      await client.close();
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('parses & executes periodic (every) and conditional (if load/idle with for/timeout) schedules', async () => {
    const now = 1_700_000_000_000;

    // Default minimum period 10m enforced
    assert.throws(() => parseWhenSchedule('every 5m', now), /at least 10m/);
    const p2h = parseWhenSchedule('every 2h', now);
    assert.equal(p2h.kind, 'periodic');
    assert.equal(p2h.everyMs, 7_200_000);
    assert.equal(p2h.deliverAt, now + 7_200_000);

    const pDaily = parseWhenSchedule('09:00 every 1d', now);
    assert.equal(pDaily.kind, 'periodic');
    assert.equal(pDaily.everyMs, 86_400_000);
    assert.ok(pDaily.deliverAt > now);

    const cond = parseWhenSchedule('if load5<2 and agent5:idle for 5m timeout 2h', now);
    assert.equal(cond.kind, 'conditional');
    assert.equal(cond.condition?.holdMs, 300_000);
    assert.equal(cond.condition?.timeoutMs, 7_200_000);
    assert.deepEqual(cond.condition?.clauses, [
      { kind: 'load5', op: '<', threshold: 2 },
      { kind: 'agent_idle', actorId: 'agent5' },
    ]);

    // Real TimerEngine execution of periodic + conditional schedules
    const dir = makeTmpDir();
    const db = openKernelDb(path.join(dir, 'state.db'));
    const sock = path.join(dir, 'kernel.sock');
    const server = new KernelServer(db, {
      socketPath: sock,
      groupCommitMs: 1,
      idleSweepIntervalMs: 0,
    });
    server.timers.setMinPeriodMs(60);
    server.timers.setConditionPollMs(20);
    let simLoad: [number, number, number] = [3.5, 3.2, 2.0];
    server.timers.setLoadAvgProvider(() => simLoad);

    const client = new KernelClient(sock);
    const wakeups: WakeupEvent[] = [];
    server.scheduler.onWakeup((ev) => wakeups.push(ev));

    await server.start();
    await client.connect();
    try {
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'a-per', kind: 'worker', name: 'per', status: 'idle' },
      });
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'a-cond', kind: 'worker', name: 'cond', status: 'idle' },
      });
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'agent5', kind: 'worker', name: 'agent5', status: 'running' },
      });

      // 1. Periodic every 70ms -> fires at least twice and re-arms
      await client.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'a-per',
          senderId: 'a-per',
          kind: 'alarm',
          payload: { text: 'periodic check', when: 'every 70ms' },
          dedupKey: 'per-k1',
        },
      });
      await waitFor(() => wakeups.filter((w) => w.actorId === 'a-per').length >= 2, 2000);

      // 2. Conditional: if load5<2 and agent5:idle for 60ms timeout 2s
      await client.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'a-cond',
          senderId: 'a-cond',
          kind: 'alarm',
          payload: { text: 'run heavy job', when: 'if load5<2 and agent5:idle for 60ms timeout 2s' },
        },
      });
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(wakeups.filter((w) => w.actorId === 'a-cond').length, 0);

      // Drop load below 2, but agent5 is still running -> still must NOT fire
      simLoad = [0.5, 0.8, 0.9];
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(wakeups.filter((w) => w.actorId === 'a-cond').length, 0);

      // Now agent5 becomes idle -> holds for 60ms -> fires!
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'agent5', kind: 'worker', name: 'agent5', status: 'idle' },
      });
      await waitFor(() => wakeups.some((w) => w.actorId === 'a-cond'), 2000);

      // 3. Conditional timeout firing
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'a-timeout', kind: 'worker', name: 'to', status: 'idle' },
      });
      simLoad = [5.0, 5.0, 5.0];
      await client.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'a-timeout',
          senderId: 'a-timeout',
          kind: 'alarm',
          payload: { text: 'timeout check', when: 'if load1<0.5 timeout 80ms' },
        },
      });
      await waitFor(() => wakeups.some((w) => w.actorId === 'a-timeout'), 2000);
      const toRow = db.raw
        .prepare(`SELECT payload FROM inbox WHERE target_actor_id = 'a-timeout' LIMIT 1`)
        .get() as { payload: string };
      assert.equal(JSON.parse(toRow.payload).timedOut, true);
    } finally {
      await client.close();
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('persists inbox.post replyTo (top-level & payload) and rejects compact empty sources', async () => {
    const dir = makeTmpDir();
    const db = openKernelDb(path.join(dir, 'state.db'));
    const sock = path.join(dir, 'kernel.sock');
    const server = new KernelServer(db, {
      socketPath: sock,
      groupCommitMs: 1,
      idleSweepIntervalMs: 0,
    });
    const client = new KernelClient(sock);
    const wakeups: WakeupEvent[] = [];
    server.scheduler.onWakeup((ev) => wakeups.push(ev));

    await server.start();
    await client.connect();
    try {
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'root', kind: 'root', name: 'root', status: 'idle' },
      });
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'proj-1', kind: 'worker', name: 'p1', parentId: 'root', projectId: 'proj-1', status: 'idle' },
      });
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'w-1', kind: 'worker', name: 'w1', parentId: 'proj-1', projectId: 'proj-1', status: 'idle' },
      });
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'w-dead', kind: 'worker', name: 'dead', parentId: 'proj-1', projectId: 'proj-1', status: 'exited' },
      });
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'proj-2', kind: 'worker', name: 'p2', parentId: 'root', projectId: 'proj-2', status: 'idle' },
      });

      // 1. inbox.post with replyTo (both payload.replyTo and top-level replyTo) -> persisted in inbox & sync_actions
      await client.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'proj-1',
          senderId: 'w-1',
          kind: 'message',
          readUrgency: 'now',
          payload: { text: 'Done with A3', replyTo: 'message42' },
        },
      });
      await client.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'proj-1',
          senderId: 'w-1',
          kind: 'message',
          readUrgency: 'now',
          replyTo: 'message99',
          payload: { text: 'Top-level replyTo' },
        } as never,
      });
      const persisted = db.raw
        .prepare(`SELECT payload FROM inbox WHERE target_actor_id = 'proj-1' AND sender_id = 'w-1' ORDER BY seq ASC`)
        .all() as Array<{ payload: string }>;
      assert.equal(persisted.length, 2);
      assert.equal(JSON.parse(persisted[0].payload).replyTo, 'message42');
      assert.equal(JSON.parse(persisted[1].payload).replyTo, 'message99');

      // 2. Compact sources validation: reject empty/blank sources when compacting active entries
      await client.request({
        op: 'note.create',
        note: { actorId: 'w-1', id: 'src-entry-1', content: 'original turn data' },
      });

      await assert.rejects(
        () =>
          client.request({
            op: 'compact.commit',
            compact: {
              actorId: 'w-1',
              notes: [{ id: 'bad-cmp-1', content: 'summary without sources', sources: [] }],
            },
          }),
        /requires non-empty sources/,
      );

      await assert.rejects(
        () =>
          client.request({
            op: 'compact.commit',
            compact: {
              actorId: 'w-1',
              notes: [{ id: 'bad-cmp-2', content: 'summary blank source', sources: ['   '] }],
            },
          }),
        /requires non-empty sources/,
      );

      // Valid non-empty sources succeeds
      const okCmp = await client.request<{ compactNoteId: string; deactivatedCount: number }>({
        op: 'compact.commit',
        compact: {
          actorId: 'w-1',
          notes: [{ id: 'good-cmp-1', content: 'valid summary', sources: ['src-entry-1'] }],
        },
      });
      assert.equal(okCmp.compactNoteId, 'good-cmp-1');
      assert.equal(okCmp.deactivatedCount, 1);
    } finally {
      await client.close();
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('re-arms periodic every after Kernel restart when due during downtime, stops for dead actors, and respects read_urgency', async () => {
    const dir = makeTmpDir();
    const dbPath = path.join(dir, 'state.db');
    const sock = path.join(dir, 'kernel.sock');
    let db = openKernelDb(dbPath);
    let server = new KernelServer(db, {
      socketPath: sock,
      groupCommitMs: 1,
      idleSweepIntervalMs: 0,
    });
    server.timers.setMinPeriodMs(50);
    let client = new KernelClient(sock);

    await server.start();
    await client.connect();
    try {
      for (const id of ['a-restart', 'a-dead', 'a-next-per']) {
        await client.request({
          op: 'actor.upsert',
          actor: { id, kind: 'worker', name: id, status: 'idle' },
        });
      }

      // Schedule periodic every 70ms for all three actors
      await client.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'a-restart',
          senderId: 'a-restart',
          kind: 'alarm',
          readUrgency: 'now',
          payload: { text: 'survive restart', when: 'every 70ms' },
          dedupKey: 'restart-per',
        },
      });
      await client.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'a-dead',
          senderId: 'a-dead',
          kind: 'alarm',
          readUrgency: 'now',
          payload: { text: 'should stop on dead actor', when: 'every 70ms' },
          dedupKey: 'dead-per',
        },
      });
      await client.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'a-next-per',
          senderId: 'a-next-per',
          kind: 'alarm',
          readUrgency: 'next',
          payload: { text: 'silent next periodic', when: 'every 70ms' },
          dedupKey: 'next-per',
        },
      });

      // Mark a-dead as killed before shutdown
      await client.request({ op: 'actor.kill', actorId: 'a-dead', reason: 'test_kill' });

      // Shut down Kernel BEFORE timers fire, then wait so deliver_at <= now during downtime
      await client.close();
      await server.close();
      db.close();

      await new Promise((r) => setTimeout(r, 110));

      // Restart Kernel on same state.db
      db = openKernelDb(dbPath);
      server = new KernelServer(db, {
        socketPath: sock,
        groupCommitMs: 1,
        idleSweepIntervalMs: 0,
      });
      server.timers.setMinPeriodMs(50);
      const wakeups: WakeupEvent[] = [];
      server.scheduler.onWakeup((ev) => wakeups.push(ev));
      client = new KernelClient(sock);

      await server.start();
      await client.connect();

      // 1. a-restart must wake on rehydration AND re-arm subsequent cycles
      await waitFor(() => wakeups.filter((w) => w.actorId === 'a-restart').length >= 2, 2000);
      const restartRows = db.raw
        .prepare(`SELECT COUNT(*) AS c FROM inbox WHERE target_actor_id = 'a-restart'`)
        .get() as { c: number };
      assert.ok(restartRows.c >= 2, `Expected >=2 periodic inbox rows after restart, got ${restartRows.c}`);

      // 2. a-dead must NOT wake and must NOT receive any re-armed periodic rows
      assert.equal(wakeups.filter((w) => w.actorId === 'a-dead').length, 0);
      const deadRows = db.raw
        .prepare(`SELECT COUNT(*) AS c FROM inbox WHERE target_actor_id = 'a-dead'`)
        .get() as { c: number };
      assert.equal(deadRows.c, 1, 'Dead actor must never receive re-armed periodic inbox rows');

      // 3. a-next-per must NOT wake (respects read_urgency: 'next')
      assert.equal(wakeups.filter((w) => w.actorId === 'a-next-per').length, 0);

      // 4. Killing a-restart live stops further periodic re-arms
      await client.request({ op: 'actor.kill', actorId: 'a-restart', reason: 'stop_periodic' });
      await new Promise((r) => setTimeout(r, 120));
      const countAfterKill = (
        db.raw.prepare(`SELECT COUNT(*) AS c FROM inbox WHERE target_actor_id = 'a-restart'`).get() as { c: number }
      ).c;
      await new Promise((r) => setTimeout(r, 180));
      const countLater = (
        db.raw.prepare(`SELECT COUNT(*) AS c FROM inbox WHERE target_actor_id = 'a-restart'`).get() as { c: number }
      ).c;
      assert.equal(countLater, countAfterKill, 'Periodic re-arm must stop once target actor is killed');
    } finally {
      await client.close().catch(() => {});
      await server.close().catch(() => {});
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('caps conditional timer timeout (6h default / 24h max) and terminates <actor>:idle watcher when watched actor dies', async () => {
    const now = 1_700_000_000_000;

    // Default 6h cap when no explicit timeout is given (no 365-day fallback)
    const noTimeout = parseWhenSchedule('if load5<2 and w1:idle', now);
    assert.equal(noTimeout.kind, 'conditional');
    assert.equal(noTimeout.condition?.timeoutMs, DEFAULT_CONDITION_TIMEOUT_MS);
    assert.equal(noTimeout.condition?.timeoutMs, 6 * 3_600_000);
    assert.equal(noTimeout.deliverAt, now + 6 * 3_600_000);

    // Explicit timeout > 24h is capped at 24h
    const overMax = parseWhenSchedule('if load5<2 timeout 72h', now);
    assert.equal(overMax.condition?.timeoutMs, MAX_CONDITION_TIMEOUT_MS);
    assert.equal(overMax.condition?.timeoutMs, 24 * 3_600_000);
    assert.equal(overMax.deliverAt, now + 24 * 3_600_000);

    // Live watcher termination when watched actor reaches terminal state
    const dir = makeTmpDir();
    const db = openKernelDb(path.join(dir, 'state.db'));
    const sock = path.join(dir, 'kernel.sock');
    const server = new KernelServer(db, {
      socketPath: sock,
      groupCommitMs: 1,
      idleSweepIntervalMs: 0,
    });
    server.timers.setConditionPollMs(20);
    const client = new KernelClient(sock);
    const wakeups: WakeupEvent[] = [];
    server.scheduler.onWakeup((ev) => wakeups.push(ev));

    await server.start();
    await client.connect();
    try {
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'watcher', kind: 'worker', name: 'watcher', status: 'idle' },
      });
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'watched-worker', kind: 'worker', name: 'watched', status: 'running' },
      });

      await client.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'watcher',
          senderId: 'watcher',
          kind: 'alarm',
          payload: { text: 'wait for watched-worker', when: 'if watched-worker:idle' },
        },
      });
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(wakeups.filter((w) => w.actorId === 'watcher').length, 0);

      // Kill watched actor -> watcher must terminate immediately with timedOut + terminatedReason
      await client.request({ op: 'actor.kill', actorId: 'watched-worker', reason: 'crashed' });
      await waitFor(() => wakeups.some((w) => w.actorId === 'watcher'), 1500);

      const row = db.raw
        .prepare(`SELECT payload FROM inbox WHERE target_actor_id = 'watcher' LIMIT 1`)
        .get() as { payload: string };
      const parsed = JSON.parse(row.payload) as Record<string, unknown>;
      assert.equal(parsed.timedOut, true);
      assert.equal(parsed.terminatedReason, 'watched_actor_terminal');
      assert.equal(parsed.terminatedActorId, 'watched-worker');
    } finally {
      await client.close();
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('soon dead-sleep fix, 0-worker early soon flush & delegate returnRead precedence', () => {
  async function soonQueue() {
    const k = await startTestKernel({ serverOptions: { groupCommitMs: 1, idleSweepIntervalMs: 0 } });
    const actorId = 'agent1';
    await upsertActor(k.client, { id: actorId, kind: 'root', name: 'Master', status: 'idle' });
    const wakeups: WakeupEvent[] = [];
    k.server.scheduler.onWakeup(event => { if (event.actorId === actorId) wakeups.push(event); });
    const post = async (deliverAt?: number, text = 'update') => (await k.client.request<{ inboxSeq: number }>({
      op: 'inbox.post', message: {
        targetActorId: actorId, senderId: 'harness', kind: 'message', readUrgency: 'soon',
        payload: { text }, deliverAt,
      },
    })).inboxSeq;
    const flushed = () => k.db.raw.prepare(`SELECT seq FROM inbox WHERE target_actor_id=?
      AND drained_at IS NULL AND read_urgency='soon' AND json_extract(payload, '$._soonFlushedAt') IS NOT NULL
      ORDER BY seq`).all(actorId).map(row => row.seq);
    return { ...k, actorId, post, wakeups, flushed, timer: () => k.server.timers['soonTimers'].get(actorId) };
  }

  for (const running of [false, true]) {
    it(`flushes eight soon items for an ${running ? 'active' : 'idle'} root without interrupting a turn`, async t => {
      const { client, server, actorId, wakeups, timer, flushed, post, cleanup } = await soonQueue();
      t.after(cleanup);
      const turnId = 'busy';
      const turn = running ? await client.request<{ leaseEpoch: number }>({ op: 'turn.acquire', actorId, turnId }) : null;
      const seqs = await Promise.all(Array.from({ length: 7 }, () => post()));
      assert.ok(timer());
      assert.deepEqual(wakeups, []);
      assert.equal(server.scheduler.hasPendingInbox(actorId), false);
      seqs.push(await post());
      assert.deepEqual(flushed(), seqs);
      assert.equal(timer(), undefined);
      assert.equal(server.scheduler.hasPendingInbox(actorId), true);
      if (turn) {
        assert.deepEqual(wakeups, []);
        assert.equal(server.scheduler.getActiveTurn(actorId)?.turnId, turnId);
        const released = await client.request<{ hasPendingInbox: boolean }>({
          op: 'turn.release', actorId, turnId, leaseEpoch: turn.leaseEpoch,
        });
        assert.equal(released.hasPendingInbox, true);
      }
      assert.deepEqual(wakeups.map(event => event.reason), [running ? 'turn_released_pending_inbox' : 'inbox']);
      const ninth = await post();
      assert.equal(timer()?.inboxSeq, ninth, 'the delivered batch must not count towards the next eight');
      assert.deepEqual(flushed(), seqs);
      assert.equal(wakeups.length, 1);
    });
  }

  it('moves the 30m deadline to the oldest remaining soon item after a mid-turn take', async t => {
    const { db, client, actorId, wakeups, timer, flushed, post, cleanup, dir, dbPath, tracesDir, sockPath } = await soonQueue();
    t.after(cleanup);
    const { runCtxMain } = await import('../../cli/src/ctx/index.ts');
    const turnId = 'partial';
    const { leaseEpoch } = await client.request<{ leaseEpoch: number }>({ op: 'turn.acquire', actorId, turnId });
    // Fill the CLI's token budget with the first row, leaving the other six queued.
    const first = await post(undefined, 'a'.repeat(256_000));
    const remaining = await Promise.all(Array.from({ length: 6 }, () => post()));
    const take = async () => {
      const result = await runCtxMain(['inbox', '--take', '--json'], { cwd: dir, env: {
        LEAF_STATE_DB: dbPath, LEAF_TRACES_DIR: tracesDir, LEAF_KERNEL_SOCK: sockPath,
        LEAF_ACTOR_ID: actorId, LEAF_TURN_ID: turnId, LEAF_LEASE_EPOCH: String(leaseEpoch),
      } });
      assert.equal(result.exitCode, 0, result.stderr);
      return JSON.parse(result.stdout).drained;
    };
    assert.equal(timer()?.inboxSeq, first);
    assert.equal(await take(), 1);
    remaining.push(await post());
    const oldest = db.raw.prepare('SELECT created_at FROM inbox WHERE seq=?').get(remaining[0]!);
    assert.equal(timer()?.inboxSeq, remaining[0]);
    assert.equal(timer()?.fireAt, Number(oldest?.created_at) + 30 * 60_000);
    assert.deepEqual(flushed(), []);
    assert.equal(await take(), 7);
    assert.equal(timer(), undefined);
    await client.request({ op: 'turn.release', actorId, turnId, leaseEpoch });
    assert.deepEqual(wakeups, []);
  });

  it('counts a scheduled eighth soon item only when its delivery commits', async t => {
    const { post, wakeups, flushed, timer, cleanup } = await soonQueue();
    t.after(cleanup);
    const seqs = await Promise.all(Array.from({ length: 7 }, () => post()));
    const deadline = Date.now() + 200;
    seqs.push(await post(deadline));
    assert.deepEqual(flushed(), []);
    assert.deepEqual(wakeups, []);
    await waitFor(() => wakeups.length > 0);
    assert.ok(wakeups[0]!.ts >= deadline);
    assert.deepEqual(flushed(), seqs);
    assert.equal(timer(), undefined);
  });

  it('includes a conditional soon item only after the condition is satisfied', async t => {
    const { server, client, actorId, post, wakeups, flushed, timer, cleanup } = await soonQueue();
    t.after(cleanup);
    const worker = { id: 'helper', kind: 'worker' as const, name: 'Helper', parentId: actorId };
    await upsertActor(client, { ...worker, status: 'running' });
    server.timers.setConditionPollMs(25);
    const seqs = await Promise.all(Array.from({ length: 7 }, () => post()));
    const { inboxSeq } = await client.request<{ inboxSeq: number }>({
      op: 'inbox.post', message: {
        senderId: actorId, targetActorId: actorId, kind: 'alarm', readUrgency: 'soon',
        payload: { text: 'completed', when: 'if helper:idle timeout 10s' },
      },
    });
    assert.deepEqual(flushed(), []);
    assert.deepEqual(wakeups, []);
    await upsertActor(client, { ...worker, status: 'idle' });
    await waitFor(() => wakeups.length > 0);
    assert.deepEqual(flushed(), [...seqs, inboxSeq]);
    assert.equal(timer(), undefined);
  });

  it('unexpired system soon inbox does not mark root busy in idle_sweep and is not prematurely flushed at 0 workers', async () => {
    const k = await startTestKernel({
      prefix: 'leaf-i4609-soon-idle-sweep-',
      serverOptions: { groupCommitMs: 1, idleSweepIntervalMs: 0 },
    });
    seedAutopilot(k.db.raw);
    try {
      await upsertActor(k.client, { id: 'agent1', kind: 'root', name: 'Master', status: 'idle', workDir: k.dir });
      await k.client.request({ op: 'issue.create', issue: { id: 'I100', num: 100, title: 'Ready task', status: 'todo' } });

      // Post an unexpired non-worker system alert with readUrgency='soon' (30m throttle)
      await k.client.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'agent1',
          senderId: 'harness',
          kind: 'alert',
          readUrgency: 'soon',
          payload: { text: 'non-fatal warning' },
        },
      });

      const res = await k.server.timers.sweepIdleProjects(Date.now());
      assert.deepEqual(res.wokenProjects, ['agent1'], 'unexpired soon alert must NOT suppress idle_sweep wakeup for ready_todo');

      // System alert row stays read_urgency='soon' (not prematurely flushed), while idle_sweep reminder was enqueued
      const alertRow = k.db.raw
        .prepare(`SELECT read_urgency FROM inbox WHERE target_actor_id = 'agent1' AND kind = 'alert' LIMIT 1`)
        .get() as { read_urgency: string };
      assert.equal(alertRow.read_urgency, 'soon');
      const sweepRow = k.db.raw
        .prepare(`SELECT kind FROM inbox WHERE target_actor_id = 'agent1' AND kind = 'idle_sweep' LIMIT 1`)
        .get() as { kind: string } | undefined;
      assert.equal(sweepRow?.kind, 'idle_sweep');
    } finally {
      await k.cleanup();
    }
  });

  it('flushes undelivered worker soon report immediately when last active worker finishes (0 active workers)', async () => {
    const k = await startTestKernel({
      prefix: 'leaf-i4609-zero-worker-flush-',
      serverOptions: { groupCommitMs: 1, idleSweepIntervalMs: 0 },
    });
    const wakeups: WakeupEvent[] = [];
    k.server.scheduler.onWakeup((ev) => wakeups.push(ev));
    try {
      seedAutopilot(k.db.raw, true);
      await upsertActor(k.client, { id: 'agent1', kind: 'root', name: 'Master', status: 'idle', workDir: k.dir });
      await k.client.request({ op: 'issue.create', issue: { id: 'I200', num: 200, title: 'Worker task', status: 'doing' } });
      await upsertActor(k.client, {
        id: 'w1',
        kind: 'worker',
        name: 'w1',
        parentId: 'agent1',
        status: 'idle',
        issueId: 'I200',
        workDir: k.dir,
      });

      // Worker acquires turn, posts a `--read soon` report to parent, then releases turn (active workers: 1 -> 0)
      const acq = await k.client.request<{ ok: boolean; leaseEpoch: number }>({
        op: 'turn.acquire',
        actorId: 'w1',
        turnId: 'turn-w1-1',
      });
      assert.equal(acq.ok, true);

      await k.client.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'agent1',
          senderId: 'w1',
          kind: 'message',
          readUrgency: 'soon',
          payload: { body: 'finished cleanly', end: true },
        },
      });

      // While worker is still running, the report stays 'soon' and does not wake idle root immediately
      assert.equal(wakeups.filter((w) => w.actorId === 'agent1').length, 0);
      const beforeRow = k.db.raw
        .prepare(`SELECT read_urgency FROM inbox WHERE target_actor_id = 'agent1' AND sender_id = 'w1' LIMIT 1`)
        .get() as { read_urgency: string };
      assert.equal(beforeRow.read_urgency, 'soon');

      // Release last worker turn -> active workers drop to 0 -> worker soon report must be flushed early (preserving read_urgency='soon') & wake root
      await k.client.request({
        op: 'turn.release',
        actorId: 'w1',
        turnId: 'turn-w1-1',
        leaseEpoch: acq.leaseEpoch,
      });

      await waitFor(() => wakeups.some((w) => w.actorId === 'agent1' && w.reason === 'inbox'), 2000);
      const afterRow = k.db.raw
        .prepare(`SELECT read_urgency, payload FROM inbox WHERE target_actor_id = 'agent1' AND sender_id = 'w1' LIMIT 1`)
        .get() as { read_urgency: string; payload: string };
      assert.equal(afterRow.read_urgency, 'soon', '0-worker early flush must preserve read_urgency=soon so 24k batch budget stays enforced');
      const flushedPayload = JSON.parse(afterRow.payload) as { _soonFlushedAt?: number };
      assert.equal(typeof flushedPayload._soonFlushedAt, 'number', 'flushed soon row must record _soonFlushedAt');
      assert.equal(k.server.scheduler.hasPendingInbox('agent1', Date.now()), true, 'scheduler must immediately treat early-flushed soon row as ready');
      const hint = k.db.raw.prepare("SELECT read_urgency FROM inbox WHERE kind='discovery_hint' AND drained_at IS NULL").get();
      assert.equal(hint?.read_urgency, 'next', 'the hint must piggyback on the worker report');
      assert.equal(wakeups.filter(w => w.actorId === 'agent1').length, 1);
    } finally {
      await k.cleanup();
    }
  });

  it('enforces delegate returnRead default and conflict-takes-more-urgent precedence on worker->parent posts', async () => {
    const k = await startTestKernel({
      prefix: 'leaf-i4609-return-read-',
      serverOptions: { groupCommitMs: 1, idleSweepIntervalMs: 0 },
    });
    try {
      await upsertActor(k.client, { id: 'agent1', kind: 'root', name: 'Master', status: 'idle', workDir: k.dir });
      await k.client.request({ op: 'issue.create', issue: { id: 'I300', num: 300, title: 'Return read test', status: 'todo' } });

      const setupWorker = async (workerId: string, returnRead: 'now' | 'soon' | 'next') => {
        await k.client.request({
          op: 'actor.upsert',
          actor: {
            id: workerId,
            kind: 'worker',
            name: workerId,
            parentId: 'agent1',
            status: 'idle',
            issueId: 'I300',
            workDir: k.dir,
            requireOpenIssue: true,
          },
          delegation: {
            targetActorId: workerId,
            senderId: 'agent1',
            kind: 'delegate',
            refId: 'I300',
            payload: { cli: 'agy', goal: 'test', workDir: k.dir, returnRead },
          },
        });
      };

      const postAndReadUrgency = async (workerId: string, readUrgency?: 'now' | 'soon' | 'next') => {
        const posted = await k.client.request<{ inboxSeq: number }>({
          op: 'inbox.post',
          message: {
            targetActorId: 'agent1',
            senderId: workerId,
            kind: 'message',
            ...(readUrgency !== undefined ? { readUrgency } : {}),
            payload: { body: `report from ${workerId}` },
          },
        });
        const row = k.db.raw
          .prepare(`SELECT read_urgency FROM inbox WHERE seq = ?`)
          .get(posted.inboxSeq) as { read_urgency: string };
        return row.read_urgency;
      };

      await setupWorker('w-soon', 'soon');
      assert.equal(await postAndReadUrgency('w-soon'), 'soon', 'omitted --read inherits delegate returnRead=soon');
      assert.equal(await postAndReadUrgency('w-soon', 'now'), 'now', 'explicit --read now escalates over returnRead=soon');
      assert.equal(await postAndReadUrgency('w-soon', 'next'), 'soon', 'conflict takes more urgent: returnRead=soon beats --read next');

      await setupWorker('w-now', 'now');
      assert.equal(await postAndReadUrgency('w-now'), 'now', 'omitted --read inherits delegate returnRead=now');
      assert.equal(await postAndReadUrgency('w-now', 'soon'), 'now', 'conflict takes more urgent: returnRead=now beats --read soon');

      await setupWorker('w-next', 'next');
      assert.equal(await postAndReadUrgency('w-next'), 'next', 'omitted --read inherits delegate returnRead=next');
      assert.equal(await postAndReadUrgency('w-next', 'soon'), 'soon', 'explicit --read soon escalates over returnRead=next');

      // Queued undrained low-urgency follow-up delegate MUST NOT downgrade an in-flight drained high-urgency delegate
      await k.client.request({ op: 'issue.create', issue: { id: 'I301', num: 301, title: 'Follow-up low-urgency task', status: 'todo' } });
      await setupWorker('w-inflight', 'now');
      // Simulate w-inflight starting its turn and draining the first delegate (I300, returnRead='now')
      k.db.raw.prepare(`UPDATE inbox SET drained_at = ? WHERE target_actor_id = 'w-inflight' AND kind = 'delegate'`).run(Date.now());
      // Queue a second delegate (I301, returnRead='next') that has NOT been drained yet
      await k.client.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'w-inflight',
          senderId: 'agent1',
          kind: 'delegate',
          refId: 'I301',
          payload: { cli: 'agy', goal: 'queued next task', workDir: k.dir, returnRead: 'next' },
        },
      });
      assert.equal(
        await postAndReadUrgency('w-inflight'),
        'now',
        'queued undrained returnRead=next delegate must NOT downgrade in-flight drained returnRead=now task report',
      );
    } finally {
      await k.cleanup();
    }
  });
});

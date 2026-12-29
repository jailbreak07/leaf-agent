import { seedAutopilot } from './helpers/fixtures.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  DISCOVERY_HINT_INBOX_KIND,
  DISCOVERY_HINT_STATE_META_KEY,
  type DiscoveryHintPayload,
  KernelClient,
  KernelServer,
  openKernelDb,
  readEffectiveCapacityFromDb,
  RUNNER_CAPACITY_META_KEY,
} from '../src/index.ts';
import {
  DEFAULT_SHORT_TIMER_WINDOW_MS,
  DEFAULT_WAVE_HIGH_WATERMARK,
  DEFAULT_WAVE_LOW_THRESHOLD,
  IdleProjectSweeper,
  type IdleSweepOptions,
} from '../src/scheduler/idle-sweep.ts';
import { TurnScheduler } from '../src/scheduler/turn-scheduler.ts';
import { GroupCommitQueue, SpendLedgerMap } from '../src/store/group-commit.ts';
import { makeTmpDir } from './helpers.ts';

describe('TurnScheduler soft-drain (scheduler.setDraining)', () => {
  it('blocks new turn.acquire while allowing in-flight turns to complete and resumes cleanly on draining=false', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-drain-rpc-'));
    const dbPath = path.join(tmpDir, 'state.db');
    const sockPath = path.join(tmpDir, 'kernel.sock');
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath });
    const client = new KernelClient(sockPath);

    try {
      await server.start();
      await client.connect();

      await client.request({
        op: 'actor.upsert',
        actor: { id: 'a-active', kind: 'worker', name: 'ActiveWorker', status: 'idle' },
      });
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'a-new', kind: 'worker', name: 'NewWorker', status: 'idle' },
      });

      // Acquire a turn on a-active BEFORE draining
      const acq1 = (await client.request({
        op: 'turn.acquire',
        actorId: 'a-active',
        turnId: 'turn-1',
      })) as { ok: boolean };
      assert.equal(acq1.ok, true);

      // Enable soft-drain
      const drainOn = (await client.request({
        op: 'scheduler.setDraining',
        draining: true,
      })) as { draining: boolean; activeTurns: number; activeTurnActors: string[] };
      assert.equal(drainOn.draining, true);
      assert.equal(drainOn.activeTurns, 1);
      assert.deepEqual(drainOn.activeTurnActors, ['a-active']);

      const m1 = (await client.request({ op: 'scheduler.metrics' })) as { draining: boolean; activeTurns: number; totalContended: number };
      assert.equal(m1.draining, true);
      assert.equal(m1.activeTurns, 1);

      // New actor cannot acquire while draining (and does not inflate totalContended)
      const acqBlocked = (await client.request({
        op: 'turn.acquire',
        actorId: 'a-new',
        turnId: 'turn-2',
      })) as { ok: boolean; reason?: string };
      assert.equal(acqBlocked.ok, false);
      assert.equal(acqBlocked.reason, 'scheduler_draining');

      const m2 = (await client.request({ op: 'scheduler.metrics' })) as { totalContended: number };
      assert.equal(m2.totalContended, m1.totalContended);

      // Re-entrant acquire of the already-active turnId still succeeds
      const reAcq = (await client.request({
        op: 'turn.acquire',
        actorId: 'a-active',
        turnId: 'turn-1',
      })) as { ok: boolean; leaseEpoch?: number };
      assert.equal(reAcq.ok, true);

      // Active turn finishes and releases cleanly
      const rel = (await client.request({
        op: 'turn.release',
        actorId: 'a-active',
        turnId: 'turn-1',
        leaseEpoch: reAcq.leaseEpoch,
      })) as { released: boolean };
      assert.equal(rel.released, true);

      const m3 = (await client.request({ op: 'scheduler.metrics' })) as { draining: boolean; activeTurns: number };
      assert.equal(m3.draining, true);
      assert.equal(m3.activeTurns, 0);

      // Disabling soft-drain immediately unblocks new turn acquisition
      const drainOff = (await client.request({
        op: 'scheduler.setDraining',
        draining: false,
      })) as { draining: boolean; activeTurns: number };
      assert.equal(drainOff.draining, false);
      assert.equal(drainOff.activeTurns, 0);

      const acqAfter = (await client.request({
        op: 'turn.acquire',
        actorId: 'a-new',
        turnId: 'turn-3',
      })) as { ok: boolean };
      assert.equal(acqAfter.ok, true);
    } finally {
      await client.close();
      await server.close();
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

{
  function createDirectSweeper(
    dir: string,
    opts: IdleSweepOptions = {},
    hooks?: { onBeforePostInbox?: () => void },
  ): {
    db: ReturnType<typeof openKernelDb>;
    gq: GroupCommitQueue;
    scheduler: TurnScheduler;
    sweeper: IdleProjectSweeper;
    posted: Array<{ targetActorId: string; payload: Record<string, unknown>; now: number }>;
    drainActorInbox: (actorId: string, at: number) => void;
  } {
    const db = openKernelDb(path.join(dir, 'state.db'));
    seedAutopilot(db.raw);
    const gq = new GroupCommitQueue(db, { windowMs: 1, maxBatchSize: 64 });
    const scheduler = new TurnScheduler(db, new SpendLedgerMap());
    const posted: Array<{ targetActorId: string; payload: Record<string, unknown>; now: number }> = [];
    let nextSeq = 1;

    const sweeper = new IdleProjectSweeper(
      db,
      scheduler,
      {
        enqueueWrite: async (fn) => {
          hooks?.onBeforePostInbox?.();
          return gq.enqueue((_db, tx) => fn(tx));
        },
        postInboxInTx: (msg, now) => {
          const payloadObj = (msg.payload ?? {}) as Record<string, unknown>;
          const res = db.raw
            .prepare(
              `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, dedup_key, drained_at, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
            )
            .run(
              msg.targetActorId,
              msg.senderId,
              msg.kind,
              msg.refId ?? null,
              JSON.stringify(payloadObj),
              msg.readUrgency ?? 'normal',
              msg.deliverAt ?? now,
              msg.dedupKey ?? null,
              now,
            );
          if (msg.kind === 'idle_sweep') {
            posted.push({ targetActorId: msg.targetActorId, payload: payloadObj, now });
          }
          return { inboxSeq: Number(res.lastInsertRowid), syncSeq: nextSeq++ };
        },
      },
      0,
      { intervalMs: 0 },
      opts,
    );

    const drainActorInbox = (actorId: string, at: number) => {
      db.raw
        .prepare(`UPDATE inbox SET drained_at = ? WHERE target_actor_id = ? AND drained_at IS NULL AND kind = 'idle_sweep'`)
        .run(at, actorId);
    };

    return { db, gq, scheduler, sweeper, posted, drainActorInbox };
  }

  describe('idle_sweep short-timer window (structural) and one-shot wave-drain notice', () => {
    it('never blocks idle_sweep for long-horizon briefs (any key), kind=alarm, periodic>2m, or malformed periodic everyMs, while skipping for <=2m task timers', async () => {
      const dir = makeTmpDir('leaf-i3717-timer-window-');
      const { db, gq, sweeper, posted, drainActorInbox } = createDirectSweeper(dir, {
        reRemindCooldownMs: 30 * 60_000,
      });
      assert.equal(DEFAULT_SHORT_TIMER_WINDOW_MS, 2 * 60_000);

      const t0 = 2_100_000_000_000;
      try {
        db.raw
          .prepare(`INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('agent1', 'root', 'Master', 'idle', ?)`)
          .run(t0);
        db.raw
          .prepare(
            `INSERT INTO issues (id, num, title, status, priority, assignee_id, created_at, updated_at)
             VALUES ('I601', 601, 'Ready root task', 'todo', 1, 'agent1', ?, ?)`,
          )
          .run(t0, t0);

        // Seed production-realistic non-blocking scheduled reminders (no hardcoded dedup_key reliance):
        // (a) Daily evening brief (+9h)
        db.raw
          .prepare(
            `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, dedup_key, drained_at, created_at)
             VALUES ('agent1', 'agent1', 'message', '{"body":"21:00 晚间简报"}', 'normal', ?, 'brief-evening-2026-12-18', NULL, ?)`,
          )
          .run(t0 + 9 * 60 * 60_000, t0);
        // (b) Non-English key daily brief entering its final 15 minutes (created 12h ago -> span > 6h)
        db.raw
          .prepare(
            `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, dedup_key, drained_at, created_at)
             VALUES ('agent1', 'agent1', 'message', '{"body":"12:00 午间简报"}', 'normal', ?, '午间简报-2026-12-18', NULL, ?)`,
          )
          .run(t0 + 15 * 60_000, t0 - 12 * 60 * 60_000);
        // (c) Monthly review alarm (kind='alarm') both far-future (+30d) and imminent (+10m)
        db.raw
          .prepare(
            `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, dedup_key, drained_at, created_at)
             VALUES ('agent1', 'agent1', 'alarm', '{"body":"月底复盘"}', 'now', ?, 'monthly-revenue-review', NULL, ?)`,
          )
          .run(t0 + 30 * 24 * 60 * 60_000, t0);
        db.raw
          .prepare(
            `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, dedup_key, drained_at, created_at)
             VALUES ('agent1', 'agent1', 'alarm', '{"body":"临近闹钟"}', 'now', ?, 'alarm-soon', NULL, ?)`,
          )
          .run(t0 + 10 * 60_000, t0);
        // (d) Far-future token-expiry check (created 18d ago, entering final 15m -> span > 6h)
        db.raw
          .prepare(
            `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, dedup_key, drained_at, created_at)
             VALUES ('agent1', 'agent1', 'message', '{"body":"token expiry"}', 'normal', ?, 'nsc-token-expiry-check-root', NULL, ?)`,
          )
          .run(t0 + 15 * 60_000, t0 - 18 * 24 * 60 * 60_000);
        // (e) Long-cycle periodic reminder (every 24h, even 10m away from next tick)
        db.raw
          .prepare(
            `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, dedup_key, drained_at, created_at)
             VALUES ('agent1', 'agent1', 'message', ?, 'normal', ?, 'daily-digest', NULL, ?)`,
          )
          .run(JSON.stringify({ body: 'daily', _schedule: { kind: 'periodic', everyMs: 24 * 60 * 60_000 } }), t0 + 10 * 60_000, t0);
        // (f) Malformed periodic schedules (missing / zero / string everyMs) must fail-closed and NEVER lock idle_sweep
        db.raw
          .prepare(
            `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, dedup_key, drained_at, created_at)
             VALUES ('agent1', 'agent1', 'message', ?, 'normal', ?, 'malformed-periodic-missing', NULL, ?),
                    ('agent1', 'agent1', 'message', ?, 'normal', ?, 'malformed-periodic-zero', NULL, ?),
                    ('agent1', 'agent1', 'message', ?, 'normal', ?, 'malformed-periodic-text', NULL, ?)`,
          )
          .run(
            JSON.stringify({ body: 'bad1', _schedule: { kind: 'periodic' } }),
            t0 + 10 * 60_000,
            t0,
            JSON.stringify({ body: 'bad2', _schedule: { kind: 'periodic', everyMs: 0 } }),
            t0 + 10 * 60_000,
            t0,
            JSON.stringify({ body: 'bad3', _schedule: { kind: 'periodic', everyMs: '10m' } }),
            t0 + 10 * 60_000,
            t0,
          );
        // (g) Ordinary non-brief message scheduled beyond the 30-min window (+45m)
        db.raw
          .prepare(
            `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, dedup_key, drained_at, created_at)
             VALUES ('agent1', 'agent1', 'message', '{"body":"check in 45m"}', 'normal', ?, 'later-check-45m', NULL, ?)`,
          )
          .run(t0 + 45 * 60_000, t0);

        // 1. None of (a)-(g) may block idle_sweep at t0!
        const r1 = await sweeper.sweepIdleProjects(t0);
        assert.deepEqual(
          r1.wokenProjects,
          ['agent1'],
          'long-horizon briefs, alarms, periodic>30m, malformed periodic, and >30m timers must NOT block idle_sweep',
        );
        assert.equal(posted.length, 1);
        drainActorInbox('agent1', t0 + 1_000);

        // 2. A +15m CI/revisit timer (>2m short-timer window) MUST NOT mute idle_sweep!
        const t35 = t0 + 35 * 60_000;
        db.raw
          .prepare(`UPDATE inbox SET drained_at = ? WHERE target_actor_id = 'agent1' AND drained_at IS NULL AND deliver_at <= ?`)
          .run(t35, t35);
        db.raw
          .prepare(
            `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, dedup_key, drained_at, created_at)
             VALUES ('agent1', 'agent1', 'message', '{"body":"[CI] check gh run"}', 'normal', ?, 'gh-ci-check-15m', NULL, ?)`,
          )
          .run(t35 + 15 * 60_000, t35);

        const r15m = await sweeper.sweepIdleProjects(t35);
        assert.deepEqual(r15m.wokenProjects, ['agent1'], '+15m timer (>2m window) must NOT mute idle_sweep');
        assert.equal(posted.length, 2);
        drainActorInbox('agent1', t35 + 1_000);

        // 2b. Add a genuine short-term self-relay timer (+90s <= 2m) after cooldown -> MUST skip idle_sweep!
        const t70 = t35 + 35 * 60_000;
        db.raw
          .prepare(`UPDATE inbox SET drained_at = ? WHERE target_actor_id = 'agent1' AND drained_at IS NULL AND deliver_at <= ?`)
          .run(t70, t70);
        db.raw
          .prepare(
            `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, dedup_key, drained_at, created_at)
             VALUES ('agent1', 'agent1', 'message', '{"body":"[Watchdog] short relay"}', 'normal', ?, 'short-relay-90s', NULL, ?)`,
          )
          .run(t70 + 90_000, t70);

        const r2 = await sweeper.sweepIdleProjects(t70);
        assert.deepEqual(r2.wokenProjects, [], 'short-term <=2m task revisit timer must suppress idle_sweep');

        // 3. Once the short-term timer fires & drains, idle_sweep resumes (even while far-future brief/alarm remain)!
        const t73 = t70 + 3 * 60_000;
        db.raw
          .prepare(`UPDATE inbox SET drained_at = ? WHERE target_actor_id = 'agent1' AND drained_at IS NULL AND deliver_at <= ?`)
          .run(t73, t73);

        const r3 = await sweeper.sweepIdleProjects(t73);
        assert.deepEqual(
          r3.wokenProjects,
          ['agent1'],
          'idle_sweep must resume once short-term timer drains while far-future briefs/alarms remain',
        );
        assert.equal(posted.length, 3);
        drainActorInbox('agent1', t73 + 1_000);

        // 4. Valid short-term periodic watchdog (0 < everyMs <= 2m, due in 60s) suppresses idle_sweep
        const t110 = t73 + 40 * 60_000;
        db.raw
          .prepare(
            `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, dedup_key, drained_at, created_at)
             VALUES ('agent1', 'agent1', 'message', ?, 'normal', ?, 'short-watchdog-1m', NULL, ?)`,
          )
          .run(JSON.stringify({ body: 'poll', _schedule: { kind: 'periodic', everyMs: 60_000 } }), t110 + 60_000, t110);

        const r4 = await sweeper.sweepIdleProjects(t110);
        assert.deepEqual(r4.wokenProjects, [], 'valid short-term <=2m periodic watchdog must suppress idle_sweep');
      } finally {
        sweeper.close();
        await gq.close();
        db.close();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it('triggers one-shot wave-drain reminder on >=3 -> <=1 drop without repeat spam, re-arms on recovery to >=3, and triggers immediately on >=1 -> 0', async () => {
      const dir = makeTmpDir('leaf-i3717-wave-drain-');
      const { db, gq, sweeper, posted, drainActorInbox } = createDirectSweeper(dir, {
        reRemindCooldownMs: 30 * 60_000,
      });
      assert.equal(DEFAULT_WAVE_HIGH_WATERMARK, 3);
      assert.equal(DEFAULT_WAVE_LOW_THRESHOLD, 1);

      const t0 = 2_200_000_000_000;
      const upsertWorker = (id: string, status: string, at: number) => {
        db.raw
          .prepare(
            `INSERT INTO actors (id, kind, name, parent_id, status, updated_at)
             VALUES (?, 'worker', ?, 'agent1', ?, ?)
             ON CONFLICT(id) DO UPDATE SET status = excluded.status, updated_at = excluded.updated_at`,
          )
          .run(id, id, status, at);
      };

      try {
        db.raw
          .prepare(`INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('agent1', 'root', 'Master', 'idle', ?)`)
          .run(t0);
        db.raw
          .prepare(
            `INSERT INTO issues (id, num, title, status, priority, assignee_id, created_at, updated_at)
             VALUES ('I602', 602, 'Wave backlog 1', 'todo', 1, 'agent1', ?, ?),
                    ('I603', 603, 'Wave backlog 2', 'doing', 2, NULL, ?, ?)`,
          )
          .run(t0, t0, t0, t0);
        // Pending daily brief must NOT block wave-drain either
        db.raw
          .prepare(
            `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, dedup_key, drained_at, created_at)
             VALUES ('agent1', 'agent1', 'message', '{"body":"daily brief"}', 'normal', ?, 'brief-evening-2026-12-18', NULL, ?)`,
          )
          .run(t0 + 8 * 60 * 60_000, t0);

        // 1. 3 active workers -> healthy wave, no reminder
        upsertWorker('w1', 'running', t0);
        upsertWorker('w2', 'running', t0);
        upsertWorker('w3', 'running', t0);
        assert.deepEqual((await sweeper.sweepIdleProjects(t0)).wokenProjects, []);

        // 2. Drops to 2 active workers -> still above low threshold, no reminder
        upsertWorker('w1', 'exited', t0 + 60_000);
        assert.deepEqual((await sweeper.sweepIdleProjects(t0 + 60_000)).wokenProjects, []);

        // 3. Drops to 1 active worker (3 -> 1) -> fires ONE-SHOT lightweight wave-drain reminder!
        upsertWorker('w2', 'exited', t0 + 2 * 60_000);
        const rWave1 = await sweeper.sweepIdleProjects(t0 + 2 * 60_000);
        assert.deepEqual(rWave1.wokenProjects, ['agent1']);
        assert.equal(posted.length, 1);
        assert.equal(posted[0]!.payload.activeWorkers, 1);
        assert.equal(posted[0]!.payload.previousPeakWorkers, 3);
        assert.equal(posted[0]!.payload.waveTransition, 'concurrency_drop');
        assert.equal(posted[0]!.payload.count, 1);
        assert.deepEqual(posted[0]!.payload.readyIssueIds, ['I602']);
        assert.match(String(posted[0]!.payload.text), /3 -> 1/);

        // 4. Drain reminder; staying at 1 active worker (even +60m later!) MUST NOT repeat-spam!
        drainActorInbox('agent1', t0 + 3 * 60_000);
        assert.deepEqual((await sweeper.sweepIdleProjects(t0 + 10 * 60_000)).wokenProjects, []);
        assert.deepEqual((await sweeper.sweepIdleProjects(t0 + 70 * 60_000)).wokenProjects, []);

        // 5. Oscillating 1 -> 2 -> 1 (never recovering to >= 3) MUST NOT re-trigger low tier!
        upsertWorker('w4', 'running', t0 + 75 * 60_000);
        assert.deepEqual((await sweeper.sweepIdleProjects(t0 + 75 * 60_000)).wokenProjects, []);
        upsertWorker('w4', 'exited', t0 + 80 * 60_000);
        assert.deepEqual((await sweeper.sweepIdleProjects(t0 + 80 * 60_000)).wokenProjects, []);

        // 6. Last worker finishes (1 -> 0) -> fires drained_to_zero immediately!
        upsertWorker('w3', 'exited', t0 + 85 * 60_000);
        const rZero = await sweeper.sweepIdleProjects(t0 + 85 * 60_000);
        assert.deepEqual(rZero.wokenProjects, ['agent1']);
        assert.equal(posted.length, 2);
        assert.equal(posted[1]!.payload.activeWorkers, 0);
        assert.equal(posted[1]!.payload.previousPeakWorkers, 1);
        assert.equal(posted[1]!.payload.waveTransition, 'drained_to_zero');
        drainActorInbox('agent1', t0 + 86 * 60_000);

        // 7. Staying at 0 within 30m cooldown -> silent
        assert.deepEqual((await sweeper.sweepIdleProjects(t0 + 95 * 60_000)).wokenProjects, []);

        // 8. New wave recovers to >= 3 active workers (0 -> 3) and drops to 1 -> re-armed, fires ONE new notice!
        upsertWorker('w5', 'running', t0 + 100 * 60_000);
        upsertWorker('w6', 'running', t0 + 100 * 60_000);
        upsertWorker('w7', 'running', t0 + 100 * 60_000);
        assert.deepEqual((await sweeper.sweepIdleProjects(t0 + 100 * 60_000)).wokenProjects, []);

        upsertWorker('w5', 'exited', t0 + 105 * 60_000);
        upsertWorker('w6', 'exited', t0 + 105 * 60_000);
        const rNewWave1 = await sweeper.sweepIdleProjects(t0 + 105 * 60_000);
        assert.deepEqual(rNewWave1.wokenProjects, ['agent1']);
        assert.equal(posted.length, 3);
        assert.equal(posted[2]!.payload.activeWorkers, 1);
        assert.equal(posted[2]!.payload.previousPeakWorkers, 3);
        assert.equal(posted[2]!.payload.waveTransition, 'concurrency_drop');
      } finally {
        sweeper.close();
        await gq.close();
        db.close();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it('P0: excludes issues bound via actors.issue_id (even with assignee_id=root) and pushes exclusion into SQL before LIMIT 20', async () => {
      const dir = makeTmpDir('leaf-i3717-p0-issue-binding-');
      const db = openKernelDb(path.join(dir, 'state.db'));
      seedAutopilot(db.raw);
      const sockPath = path.join(dir, 'kernel.sock');
      const server = new KernelServer(db, { socketPath: sockPath, groupCommitMs: 1, idleSweepIntervalMs: 0 });
      const client = new KernelClient(sockPath);

      await server.start();
      await client.connect();

      try {
        await client.request({ op: 'actor.upsert', actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle' } });
        // Issue is owned by root (assigneeId = 'agent1'), while w3 is actively bound via actors.issue_id = 'I7001'
        await client.request({
          op: 'issue.create',
          issue: { id: 'I7001', num: 7001, title: 'Active worker issue owned by root', status: 'doing', projectId: null, assigneeId: 'agent1' },
        });

        await client.request({ op: 'actor.upsert', actor: { id: 'w1', kind: 'worker', name: 'w1', parentId: 'agent1', status: 'running' } });
        await client.request({ op: 'actor.upsert', actor: { id: 'w2', kind: 'worker', name: 'w2', parentId: 'agent1', status: 'running' } });
        await client.request({
          op: 'actor.upsert',
          actor: { id: 'w3', kind: 'worker', name: 'w3', parentId: 'agent1', status: 'running', issueId: 'I7001' },
        });

        // Drop 3 -> 1 leaving only w3 actively executing I7001 -> MUST NOT fire false-positive wave-drain!
        await client.request({ op: 'actor.upsert', actor: { id: 'w1', kind: 'worker', name: 'w1', parentId: 'agent1', status: 'exited' } });
        await client.request({ op: 'actor.upsert', actor: { id: 'w2', kind: 'worker', name: 'w2', parentId: 'agent1', status: 'exited' } });
        const sOnlyBound = await server.timers.sweepIdleProjects();
        assert.deepEqual(
          sOnlyBound.wokenProjects,
          [],
          'must exclude active worker issue_id even when issues.assignee_id is root',
        );

        // Now create 22 high-priority (P0) issues assigned directly to running w3 + 1 lower-priority (P3) unassigned ready issue I7099.
        // SQL pushdown must filter out w3's 22 issues + I7001 BEFORE LIMIT 20 and still surface I7099!
        for (let i = 1; i <= 22; i += 1) {
          await client.request({
            op: 'issue.create',
            issue: {
              id: `I71${String(i).padStart(2, '0')}`,
              num: 7100 + i,
              title: `Busy worker sub-issue ${i}`,
              status: 'doing',
              priority: 0,
              projectId: null,
              assigneeId: 'w3',
            },
          });
        }
        await client.request({
          op: 'issue.create',
          issue: { id: 'I7099', num: 7099, title: 'Unclaimed P3 backlog', status: 'todo', priority: 3, projectId: null, assigneeId: 'agent1' },
        });

        // Start new wave >= 3 and drop to 1 (w3)
        await client.request({ op: 'actor.upsert', actor: { id: 'w4', kind: 'worker', name: 'w4', parentId: 'agent1', status: 'running' } });
        await client.request({ op: 'actor.upsert', actor: { id: 'w5', kind: 'worker', name: 'w5', parentId: 'agent1', status: 'running' } });
        await client.request({ op: 'actor.upsert', actor: { id: 'w4', kind: 'worker', name: 'w4', parentId: 'agent1', status: 'exited' } });
        await client.request({ op: 'actor.upsert', actor: { id: 'w5', kind: 'worker', name: 'w5', parentId: 'agent1', status: 'exited' } });

        const sUnclaimed = await server.timers.sweepIdleProjects();
        assert.deepEqual(sUnclaimed.wokenProjects, ['agent1']);

        const row = db.raw
          .prepare(`SELECT payload FROM inbox WHERE target_actor_id = 'agent1' AND kind = 'idle_sweep' ORDER BY seq DESC LIMIT 1`)
          .get() as { payload: string };
        const parsed = JSON.parse(row.payload) as { readyIssueIds: string[]; activeWorkers: number; previousPeakWorkers: number };
        assert.equal(parsed.activeWorkers, 1);
        assert.equal(parsed.previousPeakWorkers, 3);
        assert.deepEqual(parsed.readyIssueIds, ['I7099'], 'SQL pushdown must surface I7099 past 22 busy-worker issues without LIMIT 20 truncation');
      } finally {
        await client.close();
        await server.close();
        db.close();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it('turn.release wakes a root waiting on the tail worker once per peak without polling', async () => {
      const dir = makeTmpDir('leaf-wave-release-');
      const db = openKernelDb(path.join(dir, 'state.db'));
      seedAutopilot(db.raw);
      const socketPath = path.join(dir, 'kernel.sock');
      const server = new KernelServer(db, { socketPath, groupCommitMs: 1, idleSweepIntervalMs: 0 });
      const client = new KernelClient(socketPath);
      await server.start();
      await client.connect();
      try {
        await client.request({ op: 'actor.upsert', actor: { id: 'root', kind: 'root', name: 'Master', status: 'idle' } });
        await client.request({
          op: 'issue.create',
          issue: { id: 'I8002', num: 8002, title: 'Ready', status: 'todo', projectId: null, assigneeId: 'root' },
        });
        const start = async (actorId: string) => {
          await client.request({
            op: 'actor.upsert', actor: { id: actorId, kind: 'worker', name: actorId, parentId: 'root', status: 'idle' },
          });
          const turnId = 'turn-' + actorId;
          const { ok, leaseEpoch } = await client.request<{ ok: boolean; leaseEpoch: number }>({
            op: 'turn.acquire', actorId, turnId,
          });
          assert.ok(ok);
          return async () => {
            await client.request({ op: 'turn.release', actorId, turnId, leaseEpoch });
            server.queue.flushNow();
          };
        };
        const notices = () => db.raw.prepare(
          "SELECT seq, payload FROM inbox WHERE kind = 'idle_sweep' AND target_actor_id = 'root' ORDER BY seq",
        ).all() as Array<{ seq: number; payload: string }>;
        await start('tail');
        db.raw.exec(`INSERT INTO actor_waits (id, actor_id, wait_kind, target_id, status, created_at)
                     VALUES ('tail-wait', 'root', 'agent', 'tail', 'waiting', 1)`);
        for (const wave of [1, 2]) {
          const releaseA = await start('a' + wave);
          const releaseB = await start('b' + wave);
          await releaseA();
          assert.equal(notices().length, wave - 1);
          await releaseB();
          assert.equal(notices().length, wave);
          const { seq, payload } = notices()[wave - 1]!;
          assert.equal(JSON.parse(payload).activeWorkers, 1);
          assert.equal(JSON.parse(payload).previousPeakWorkers, 3);
          assert.deepEqual(JSON.parse(payload).readyIssueIds, ['I8002']);
          await client.request({ op: 'inbox.drain', seqs: [seq] });
          const releaseSmall = await start('small' + wave);
          await releaseSmall();
          assert.equal(notices().length, wave);
          assert.deepEqual((await server.timers.sweepIdleProjects()).wokenProjects, []);
        }
      } finally {
        await client.close();
        await server.close();
        db.close();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    for (const mode of ['wave_drop', 'zero_workers']) {
      for (const scenario of ['mixed', 'blocked', 'approved']) {
        it(`${mode} only reports dispatchable issues (${scenario})`, async () => {
          const dir = makeTmpDir('leaf-wave-approval-');
          const { db, sweeper, gq, posted } = createDirectSweeper(dir);
          try {
            db.raw.exec(`
              INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('r', 'root', 'r', 'idle', 1);
              INSERT INTO issues (id, num, title, status, assignee_id, created_at, updated_at) VALUES
                ('I1', 1, 'Approval', 'todo', 'r', 1, 1),
                ('I2', 2, 'Ready', 'todo', 'r', 2, 2),
                ('I3', 3, 'Dependent', 'todo', 'r', 3, 3),
                ('I5', 5, 'Decision only', 'todo', 'r', 5, 5);
              UPDATE issues SET owner_signal = 'needs_decision' WHERE id IN ('I1', 'I5');
              INSERT INTO issue_deps (issue_id, blocked_by_id, created_at) VALUES ('I3', 'I2', 1);
            `);
            if (scenario === 'blocked') db.raw.exec("UPDATE issues SET owner_signal = 'needs_decision' WHERE id = 'I2'");
            if (scenario === 'approved') {
              db.raw.exec(`
                UPDATE issues SET owner_signal = NULL WHERE id = 'I1';
                UPDATE issues SET status = 'done' WHERE id = 'I2';
              `);
            }

            if (mode === 'wave_drop') {
              db.raw.exec(`
                INSERT INTO actors (id, kind, name, status, updated_at) VALUES
                  ('a', 'worker', 'a', 'running', 1), ('b', 'worker', 'b', 'running', 1),
                  ('c', 'worker', 'c', 'running', 1);
              `);
              sweeper.observeActiveWorkers(8);
              for (const id of ['a', 'b']) {
                db.raw.prepare("UPDATE actors SET status = 'idle' WHERE id = ?").run(id);
                sweeper.onWorkerTurnReleased(id, 9);
              }
              gq.flushNow();
            } else {
              const tick = sweeper.sweepIdleProjects(9);
              gq.flushNow();
              await tick;
            }

            if (scenario === 'blocked') {
              assert.deepEqual(posted, []);
              return;
            }
            assert.equal(posted.length, 1);
            const { payload } = posted[0]!;
            const expected = scenario === 'approved' ? ['I1', 'I3'] : ['I2'];
            assert.deepEqual(payload.readyIssueIds, expected);
            assert.equal(payload.count, expected.length);
            assert.equal(payload.activeWorkers, mode === 'wave_drop' ? 1 : 0);
            if (mode === 'wave_drop') assert.equal(payload.previousPeakWorkers, 3);
            assert.ok(String(payload.text).includes(`${expected.length} unblocked ready issue(s) (${expected.join(', ')})`));
          } finally {
            sweeper.close();
            await gq.close();
            db.close();
            fs.rmSync(dir, { recursive: true, force: true });
          }
        });
      }
    }

    it('burst releases across a custom low threshold share one pending notice and exclude busy work', async () => {
      const dir = makeTmpDir('leaf-wave-burst-');
      const { db, sweeper, gq, posted } = createDirectSweeper(dir, { waveHighWatermark: 4, waveLowThreshold: 2 });
      try {
        db.raw.exec(`
          INSERT INTO actors (id, kind, name, status, updated_at) VALUES
            ('r', 'root', 'r', 'idle', 1), ('a', 'worker', 'a', 'running', 1),
            ('b', 'worker', 'b', 'running', 1), ('c', 'worker', 'c', 'running', 1),
            ('d', 'worker', 'd', 'running', 1);
          INSERT INTO issues (id, num, title, status, assignee_id, created_at, updated_at) VALUES
            ('I8004', 8004, 'Ready', 'todo', 'r', 1, 1), ('I8005', 8005, 'Busy', 'doing', 'c', 1, 1);
        `);
        for (const id of ['a', 'b', 'c']) {
          db.raw.prepare("UPDATE actors SET status = 'idle' WHERE id = ?").run(id);
          sweeper.onWorkerTurnReleased(id, 2);
        }
        // A periodic tick races the same wave before group commit.
        const tick = sweeper.sweepIdleProjects(2);
        gq.flushNow();
        assert.deepEqual((await tick).wokenProjects, []);
        assert.equal(posted.length, 1);
        assert.equal(posted[0]!.payload.previousPeakWorkers, 4);
        assert.equal(posted[0]!.payload.activeWorkers, 2);
        assert.deepEqual(posted[0]!.payload.readyIssueIds, ['I8004']);
      } finally {
        sweeper.close();
        await gq.close();
        db.close();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it('low-water sweeps bypass only agent waits and zero workers still respect them', async () => {
      const dir = makeTmpDir('leaf-wave-waits-');
      const { db, sweeper, gq, drainActorInbox } = createDirectSweeper(dir);
      try {
        db.raw.exec(`
          INSERT INTO actors (id, kind, name, status, updated_at) VALUES
            ('r', 'root', 'r', 'idle', 1), ('a', 'worker', 'a', 'running', 1),
            ('b', 'worker', 'b', 'running', 1), ('c', 'worker', 'c', 'running', 1);
          INSERT INTO issues (id, num, title, status, assignee_id, created_at, updated_at)
            VALUES ('I8003', 8003, 'Ready', 'todo', 'r', 1, 1);
          INSERT INTO actor_waits (id, actor_id, wait_kind, target_id, status, created_at)
            VALUES ('agent', 'r', 'agent', 'c', 'waiting', 1);
        `);
        sweeper.observeActiveWorkers(1);
        db.raw.exec("UPDATE actors SET status = 'idle' WHERE id IN ('a','b')");
        for (const kind of ['owner', 'until', 'issue']) {
          db.raw.prepare(`INSERT INTO actor_waits (id, actor_id, wait_kind, target_id, until_at, status, created_at)
                          VALUES ('block', 'r', ?, ?, 1000, 'waiting', 1)`)
            .run(kind, kind === 'issue' ? 'I8003' : kind === 'owner' ? 'user' : null);
          assert.deepEqual((await sweeper.sweepIdleProjects(2)).wokenProjects, []);
          db.raw.exec("DELETE FROM actor_waits WHERE id = 'block'");
        }
        assert.deepEqual((await sweeper.sweepIdleProjects(3)).wokenProjects, ['r']);
        drainActorInbox('r', 4);
        db.raw.exec("UPDATE actors SET status = 'idle' WHERE id = 'c'");
        assert.deepEqual((await sweeper.sweepIdleProjects(5)).wokenProjects, []);
        db.raw.exec("DELETE FROM actor_waits WHERE id = 'agent'");
        assert.deepEqual((await sweeper.sweepIdleProjects(6)).wokenProjects, ['r']);
      } finally {
        sweeper.close();
        await gq.close();
        db.close();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it('P1-1: captures inter-sweep >=3 peak along real idle -> turn.acquire -> boundary.commit(exited) / actor.kill path', async () => {
      const dir = makeTmpDir('leaf-i3717-p1-real-turn-acquire-');
      const db = openKernelDb(path.join(dir, 'state.db'));
      seedAutopilot(db.raw);
      const sockPath = path.join(dir, 'kernel.sock');
      const server = new KernelServer(db, { socketPath: sockPath, groupCommitMs: 1, idleSweepIntervalMs: 0 });
      const client = new KernelClient(sockPath);

      await server.start();
      await client.connect();

      try {
        await client.request({ op: 'actor.upsert', actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle' } });
        await client.request({
          op: 'issue.create',
          issue: { id: 'I8001', num: 8001, title: 'Pending backlog', status: 'todo', projectId: null, assigneeId: 'agent1' },
        });

        // Production path: workers are created as 'idle', then transition idle -> running via turn.acquire!
        const leases = new Map<string, { turnId: string; leaseEpoch: number }>();
        for (const id of ['w-a', 'w-b', 'w-c']) {
          await client.request({
            op: 'actor.upsert',
            actor: { id, kind: 'worker', name: id, parentId: 'agent1', status: 'idle' },
          });
          const turnId = `turn-${id}-1`;
          const acq = await client.request<{ ok: boolean; leaseEpoch?: number }>({
            op: 'turn.acquire',
            actorId: id,
            turnId,
          });
          assert.equal(acq.ok, true, `expected turn.acquire to succeed for ${id}`);
          assert.equal(typeof acq.leaseEpoch, 'number');
          leases.set(id, { turnId, leaseEpoch: acq.leaseEpoch! });
        }

        // Terminate w-a via real boundary.commit(actorStatus='exited') and w-b via real actor.kill WITHOUT any intermediate sweep!
        const leaseA = leases.get('w-a')!;
        await client.request({
          op: 'boundary.commit',
          boundary: {
            actorId: 'w-a',
            turnId: leaseA.turnId,
            leaseEpoch: leaseA.leaseEpoch,
            actorStatus: 'exited',
            messages: [],
          },
        });
        await client.request({
          op: 'actor.kill',
          actorId: 'w-b',
          reason: 'finished',
        });

        // Verify w-c is still running and w-a/w-b are terminal
        const statuses = db.raw
          .prepare(`SELECT id, status FROM actors WHERE id IN ('w-a', 'w-b', 'w-c') ORDER BY id`)
          .all() as Array<{ id: string; status: string }>;
        assert.deepEqual(
          statuses.map((r) => ({ id: r.id, status: r.status })),
          [
            { id: 'w-a', status: 'exited' },
            { id: 'w-b', status: 'killed' },
            { id: 'w-c', status: 'running' },
          ],
        );

        // First sweep sees activeWorkers=1, yet tx.onCommit -> onWorkerActivated captured peak=3 -> fires one-shot wave-drain!
        const s1 = await server.timers.sweepIdleProjects();
        assert.deepEqual(s1.wokenProjects, ['agent1']);

        const rows = db.raw
          .prepare(`SELECT seq, payload FROM inbox WHERE target_actor_id = 'agent1' AND kind = 'idle_sweep'`)
          .all() as Array<{ seq: number; payload: string }>;
        assert.equal(rows.length, 1);
        const payload = JSON.parse(rows[0]!.payload) as {
          activeWorkers: number;
          previousPeakWorkers: number;
          waveTransition: string;
          readyIssueIds: string[];
        };
        assert.equal(payload.activeWorkers, 1);
        assert.equal(payload.previousPeakWorkers, 3);
        assert.equal(payload.waveTransition, 'concurrency_drop');
        assert.deepEqual(payload.readyIssueIds, ['I8001']);

        // Drain and re-sweep at 1 active worker -> stays silent
        await client.request({ op: 'inbox.drain', seqs: [rows[0]!.seq] });
        assert.deepEqual((await server.timers.sweepIdleProjects()).wokenProjects, []);
      } finally {
        await client.close();
        await server.close();
        db.close();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it('P1-2: isolates multi-root partial evaluation (zero re-spam) and preserves concurrent >=3 wave peaks arriving across await', async () => {
      const dir = makeTmpDir('leaf-i3717-p1-multiroot-race-');
      let injectConcurrentWave = false;
      let sweeperRef: IdleProjectSweeper | null = null;
      let dbRef: ReturnType<typeof openKernelDb> | null = null;
      let raceNow = 0;

      const { db, gq, scheduler, sweeper, posted, drainActorInbox } = createDirectSweeper(
        dir,
        {},
        {
          onBeforePostInbox: () => {
            if (!injectConcurrentWave || !sweeperRef || !dbRef) return;
            injectConcurrentWave = false;
            // Simulate a new 3-worker wave becoming active DURING the await of sweep 1's enqueueWrite!
            dbRef.raw
              .prepare(`UPDATE actors SET status = 'running', updated_at = ? WHERE id IN ('w1', 'w2', 'w3')`)
              .run(raceNow);
            sweeperRef.observeActiveWorkers(raceNow);
          },
        },
      );
      sweeperRef = sweeper;
      dbRef = db;

      const t0 = 2_400_000_000_000;
      const upsertWorker = (id: string, status: string, at: number) => {
        db.raw
          .prepare(
            `INSERT INTO actors (id, kind, name, parent_id, status, updated_at)
             VALUES (?, 'worker', ?, 'root-a', ?, ?)
             ON CONFLICT(id) DO UPDATE SET status = excluded.status, updated_at = excluded.updated_at`,
          )
          .run(id, id, status, at);
      };

      try {
        // Two roots: root-a and root-b, each with its own ready issue
        db.raw
          .prepare(
            `INSERT INTO actors (id, kind, name, status, updated_at)
             VALUES ('root-a', 'root', 'RootA', 'idle', ?),
                    ('root-b', 'root', 'RootB', 'idle', ?)`,
          )
          .run(t0, t0);
        db.raw
          .prepare(
            `INSERT INTO issues (id, num, title, status, priority, assignee_id, created_at, updated_at)
             VALUES ('I604', 604, 'RootA task', 'todo', 1, 'root-a', ?, ?),
                    ('I605', 605, 'RootB task', 'todo', 1, 'root-b', ?, ?)`,
          )
          .run(t0, t0, t0, t0);

        // Wave reaches 3 active workers
        upsertWorker('w1', 'running', t0);
        upsertWorker('w2', 'running', t0);
        upsertWorker('w3', 'running', t0);
        sweeper.observeActiveWorkers(t0);

        // Drop to 1 active worker, while root-b temporarily acquires a turn right after root-a's sweep starts
        // (simulate partial evaluation by holding root-b's turn during sweep 1 — wait: anyRootActive skips all roots if root-b holds turn at top,
        //  so hold root-b as 'held' via status='held' during sweep 1 so root-a is evaluated while root-b is not, then return root-b to 'idle'!)
        upsertWorker('w1', 'exited', t0 + 10_000);
        upsertWorker('w2', 'exited', t0 + 10_000);
        db.raw.prepare(`UPDATE actors SET status = 'held' WHERE id = 'root-b'`).run();

        // Sweep 1: root-a fires wave-drain ONCE; root-b is held (not evaluated yet)
        const s1 = await sweeper.sweepIdleProjects(t0 + 10_000);
        assert.deepEqual(s1.wokenProjects, ['root-a']);
        drainActorInbox('root-a', t0 + 11_000);

        // Unhold root-b and run Sweep 2 (still at 1 active worker):
        // root-b MUST wake once for the 3->1 wave drop, and root-a MUST NOT be re-spammed!
        db.raw.prepare(`UPDATE actors SET status = 'idle' WHERE id = 'root-b'`).run();
        const s2 = await sweeper.sweepIdleProjects(t0 + 20_000);
        assert.deepEqual(s2.wokenProjects, ['root-b'], 'root-b must fire once while root-a must NOT be re-spammed');
        drainActorInbox('root-b', t0 + 21_000);

        // Sweep 3 (still at 1 active worker): NEITHER root wakes!
        assert.deepEqual((await sweeper.sweepIdleProjects(t0 + 30_000)).wokenProjects, []);

        // Cross-await race test:
        // Arm a fresh wave (3 -> 1) on root-a only (hold root-b), and inject a SECOND 3-worker wave
        // DURING the await of Sweep 4's enqueueWrite!
        db.raw.prepare(`UPDATE actors SET status = 'held' WHERE id = 'root-b'`).run();
        upsertWorker('w1', 'running', t0 + 40_000);
        upsertWorker('w2', 'running', t0 + 40_000);
        sweeper.observeActiveWorkers(t0 + 40_000);
        upsertWorker('w1', 'exited', t0 + 50_000);
        upsertWorker('w2', 'exited', t0 + 50_000);

        raceNow = t0 + 51_000;
        injectConcurrentWave = true;
        const s4 = await sweeper.sweepIdleProjects(t0 + 50_000);
        assert.deepEqual(s4.wokenProjects, ['root-a']);
        assert.equal(injectConcurrentWave, false, 'hook must have fired concurrent wave during await');
        drainActorInbox('root-a', t0 + 52_000);

        // Now the concurrently started wave drops back from 3 -> 1 BEFORE Sweep 5.
        // Because pendingObservedPeak was cleared BEFORE await, the concurrent wave's peak=3 MUST be preserved!
        upsertWorker('w1', 'exited', t0 + 60_000);
        upsertWorker('w2', 'exited', t0 + 60_000);
        const s5 = await sweeper.sweepIdleProjects(t0 + 60_000);
        assert.deepEqual(
          s5.wokenProjects,
          ['root-a'],
          'new >=3 wave arriving during prior sweep await must NOT be clobbered',
        );
        assert.equal(posted.length, 4);
        // Silence unused variable lint
        assert.ok(scheduler);
      } finally {
        sweeper.close();
        await gq.close();
        db.close();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it('R68 #4: excludes doing issues from stmtReadyRootIssues in both zero_workers and wave_drop modes', async () => {
      const dir = makeTmpDir('leaf-r68-idle-sweep-doing-');
      const { db, gq, sweeper, posted } = createDirectSweeper(dir, {
        reRemindCooldownMs: 30 * 60_000,
      });
      const t0 = 2_500_000_000_000;
      const upsertWorker = (id: string, status: string, at: number) => {
        db.raw
          .prepare(
            `INSERT INTO actors (id, kind, name, parent_id, status, updated_at)
             VALUES (?, 'worker', ?, 'agent1', ?, ?)
             ON CONFLICT(id) DO UPDATE SET status = excluded.status, updated_at = excluded.updated_at`,
          )
          .run(id, id, status, at);
      };

      try {
        db.raw
          .prepare(`INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('agent1', 'root', 'Master', 'idle', ?)`)
          .run(t0);
        // Only unblocked 'doing' umbrella issues exist (assigned to root and unassigned) -> 0 ready todos
        db.raw
          .prepare(
            `INSERT INTO issues (id, num, title, status, priority, assignee_id, created_at, updated_at)
             VALUES ('I604', 604, 'Umbrella doing assigned to root', 'doing', 1, 'agent1', ?, ?),
                    ('I605', 605, 'Umbrella doing unassigned', 'doing', 1, NULL, ?, ?)`,
          )
          .run(t0, t0, t0, t0);

        // 1. zero_workers with only doing issues -> must NOT remind
        assert.deepEqual((await sweeper.sweepIdleProjects(t0)).wokenProjects, []);
        assert.equal(posted.length, 0);

        // 2. wave_drop (3 -> 1) with only doing issues -> must NOT remind
        upsertWorker('w1', 'running', t0 + 10_000);
        upsertWorker('w2', 'running', t0 + 10_000);
        upsertWorker('w3', 'running', t0 + 10_000);
        assert.deepEqual((await sweeper.sweepIdleProjects(t0 + 10_000)).wokenProjects, []);
        upsertWorker('w1', 'exited', t0 + 20_000);
        upsertWorker('w2', 'exited', t0 + 20_000);
        assert.deepEqual((await sweeper.sweepIdleProjects(t0 + 20_000)).wokenProjects, []);
        assert.equal(posted.length, 0);

        // 3. Add a genuine unblocked todo issue -> drained_to_zero (1 -> 0) reminds ONLY with the todo issue
        db.raw
          .prepare(
            `INSERT INTO issues (id, num, title, status, priority, assignee_id, created_at, updated_at)
             VALUES ('I606', 606, 'Genuine ready todo', 'todo', 2, NULL, ?, ?)`,
          )
          .run(t0 + 25_000, t0 + 25_000);
        upsertWorker('w3', 'exited', t0 + 30_000);
        const rTodo = await sweeper.sweepIdleProjects(t0 + 30_000);
        assert.deepEqual(rTodo.wokenProjects, ['agent1']);
        assert.equal(posted.length, 1);
        assert.equal(posted[0]!.payload.count, 1);
        assert.deepEqual(posted[0]!.payload.readyIssueIds, ['I606']);
      } finally {
        sweeper.close();
        await gq.close();
        db.close();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  });
}

{
  function createSweeperHarness(dir: string, opts: IdleSweepOptions = {}) {
    const db = openKernelDb(path.join(dir, 'state.db'));
    seedAutopilot(db.raw, true);
    const gq = new GroupCommitQueue(db, { windowMs: 1, maxBatchSize: 64 });
    const scheduler = new TurnScheduler(db, new SpendLedgerMap());
    const posted: Array<{
      inboxSeq: number;
      targetActorId: string;
      kind: string;
      payload: Record<string, unknown>;
      now: number;
    }> = [];
    let nextSyncSeq = 1;

    const sweeper = new IdleProjectSweeper(
      db,
      scheduler,
      {
        enqueueWrite: (fn) => gq.enqueue((_db, tx) => fn(tx)),
        postInboxInTx: (msg, now) => {
          const payloadObj = (msg.payload ?? {}) as Record<string, unknown>;
          const res = db.raw
            .prepare(
              `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, dedup_key, drained_at, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
            )
            .run(
              msg.targetActorId,
              msg.senderId,
              msg.kind,
              msg.refId ?? null,
              JSON.stringify(payloadObj),
              msg.readUrgency ?? 'normal',
              msg.deliverAt ?? now,
              msg.dedupKey ?? null,
              now,
            );
          const inboxSeq = Number(res.lastInsertRowid);
          posted.push({ inboxSeq, targetActorId: msg.targetActorId, kind: msg.kind, payload: payloadObj, now });
          return { inboxSeq, syncSeq: nextSyncSeq++ };
        },
      },
      0,
      { intervalMs: 0 },
      { logStream: { write: () => true }, ...opts },
    );

    const upsertActor = (
      id: string,
      kind: 'root' | 'worker',
      status: string,
      at: number,
      parentId: string | null = kind === 'worker' ? 'agent1' : null,
    ) => {
      db.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, parent_id, status, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET status = excluded.status, parent_id = excluded.parent_id, updated_at = excluded.updated_at`,
        )
        .run(id, kind, id, parentId, status, at);
    };

    return { db, gq, scheduler, sweeper, posted, upsertActor };
  }

  describe('Real Runner/Node effectiveCapacity, 2m idle_sweep timer window, and discovery_hint drained_to_zero fallback', () => {
    it('tracks live runner.hello capacity across multiple UDS connections, dedupes runnerId, clears on disconnect/restart, combines min(runnerSlots, nodePoolSlots), and blocks non-root callers', async () => {
      const dir = makeTmpDir('leaf-i4583-runner-hello-');
      const dbPath = path.join(dir, 'state.db');
      const sockPath = path.join(dir, 'kernel.sock');
      const db = openKernelDb(dbPath);
      // Pre-seed a stale runner_capacity row from a simulated previous crashed Kernel process
      db.raw
        .prepare(`INSERT INTO kernel_meta (key, val, updated_at) VALUES (?, ?, 1)`)
        .run(RUNNER_CAPACITY_META_KEY, JSON.stringify({ totalMaxConcurrency: 99, runnerCount: 9, runners: [] }));

      const server = new KernelServer(db, {
        socketPath: sockPath,
        groupCommitMs: 1,
        idleSweepIntervalMs: 0,
        logStream: { write: () => true },
      });
      await server.start();

      const c1 = new KernelClient(sockPath);
      const c2 = new KernelClient(sockPath);
      const c3 = new KernelClient(sockPath);
      const c2Reconnect = new KernelClient(sockPath);
      await Promise.all([c1.connect(), c2.connect(), c3.connect()]);

      try {
        // 1. Stale runner_capacity row MUST be wiped on KernelServer.start()
        assert.deepEqual(readEffectiveCapacityFromDb(db.raw), {
          runnerSlots: null,
          nodePoolSlots: null,
          effectiveCapacity: null,
        });

        // 2. Non-root worker attempting runner.hello must fail with PERMISSION_DENIED
        await c1.request({
          op: 'actor.upsert',
          actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle' },
        });
        await c1.request({
          op: 'actor.upsert',
          actor: { id: 'w-spoof', kind: 'worker', name: 'Spoof', parentId: 'agent1', status: 'running' },
        });
        await assert.rejects(
          () =>
            c1.request({
              op: 'runner.hello',
              runnerId: 'spoof-runner',
              maxConcurrency: 64,
              callerActorId: 'w-spoof',
            }),
          (err: Error & { code?: string }) => err.code === 'PERMISSION_DENIED',
        );

        // 3. Three runners connect (3 x 8 = 24) + online node pool (agy=22 + codex=6 = 28) -> effectiveCapacity = min(24, 28) = 24
        await c1.request({ op: 'runner.hello', runnerId: 'runner-1', maxConcurrency: 8 });
        await c2.request({ op: 'runner.hello', runnerId: 'runner-2', maxConcurrency: 8 });
        const r3Hello = await c3.request<{ ok: boolean; totalMaxConcurrency: number; runnerCount: number }>({
          op: 'runner.hello',
          runnerId: 'runner-3',
          maxConcurrency: 8,
        });
        assert.deepEqual(r3Hello, { ok: true, totalMaxConcurrency: 24, runnerCount: 3 });

        db.raw
          .prepare(
            `INSERT INTO nodes (node_id, os, arch, status, runtimes_json, placement, capabilities_json, transport_mode, manifest_rev, last_heartbeat_at, updated_at)
             VALUES ('node-local', 'linux', 'x64', 'online', ?, 'local', '{}', 'local', 1, 1000, 1000)`,
          )
          .run(
            JSON.stringify([
              { agentType: 'agy', maxConcurrency: 22, availableConcurrency: 19, health: 'healthy' },
              { agentType: 'codex', maxConcurrency: 6, availableConcurrency: 5, health: 'healthy' },
            ]),
          );

        assert.deepEqual(readEffectiveCapacityFromDb(db.raw), {
          runnerSlots: 24,
          nodePoolSlots: 28,
          effectiveCapacity: 24,
        });

        // 4. Reconnect with same runnerId on new connection replaces old connection without double-counting, and hot-reload updates capacity
        await c2Reconnect.connect();
        const replaceRes = await c2Reconnect.request<{ ok: boolean; totalMaxConcurrency: number; runnerCount: number }>({
          op: 'runner.hello',
          runnerId: 'runner-2',
          maxConcurrency: 12,
        });
        assert.deepEqual(replaceRes, { ok: true, totalMaxConcurrency: 28, runnerCount: 3 });
        await c2.close(); // Closing superseded c2 must NOT drop runner-2 registered on c2Reconnect!
        await c1.request({ op: 'ping' });
        assert.equal(readEffectiveCapacityFromDb(db.raw).runnerSlots, 28);

        // 5. Two runners disconnect (c2Reconnect and c3) -> capacity drops immediately to 1 x 8 = 8
        await c2Reconnect.close();
        await c3.close();
        // Wait for queued disconnect cleanup via an enqueued write/read roundtrip
        await new Promise((r) => setTimeout(r, 20));
        assert.deepEqual(readEffectiveCapacityFromDb(db.raw), {
          runnerSlots: 8,
          nodePoolSlots: 28,
          effectiveCapacity: 8,
        });

        // 6. Last runner disconnects -> runnerSlots drops to 0 (must NOT jump up to nodePoolSlots=28!)
        await c1.close();
        await new Promise((r) => setTimeout(r, 20));
        assert.deepEqual(readEffectiveCapacityFromDb(db.raw), {
          runnerSlots: 0,
          nodePoolSlots: 28,
          effectiveCapacity: 0,
        });
      } finally {
        await Promise.allSettled([c1.close(), c2.close(), c3.close(), c2Reconnect.close()]);
        await server.close();
        db.close();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it('unblocks idle_sweep when patrol-45m (even 90s from firing) or +15m gh-ci timer exists, while respecting <=2m short self-relays', async () => {
      const dir = makeTmpDir('leaf-i4583-idle-sweep-2m-');
      const h = createSweeperHarness(dir);
      assert.equal(DEFAULT_SHORT_TIMER_WINDOW_MS, 2 * 60_000);
      const t0 = 3_100_000_000_000;

      try {
        h.upsertActor('agent1', 'root', 'idle', t0, null);
        h.db.raw
          .prepare(
            `INSERT INTO issues (id, num, title, status, priority, assignee_id, created_at, updated_at)
             VALUES ('I4583', 4583, 'Dispatch ready work', 'todo', 1, 'agent1', ?, ?)`,
          )
          .run(t0, t0);

        // patrol-45m periodic timer entering its final 90s + a +15m gh-ci timer
        h.db.raw
          .prepare(
            `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, dedup_key, drained_at, created_at)
             VALUES ('agent1', 'agent1', 'message', ?, 'normal', ?, 'patrol-45m', NULL, ?),
                    ('agent1', 'agent1', 'message', '{"body":"check ci"}', 'normal', ?, 'gh-ci-123', NULL, ?)`,
          )
          .run(
            JSON.stringify({ body: 'patrol', _schedule: { kind: 'periodic', everyMs: 45 * 60_000 } }),
            t0 + 90_000,
            t0 - 43 * 60_000 - 30_000,
            t0 + 15 * 60_000,
            t0,
          );

        const res = await h.sweeper.sweepIdleProjects(t0);
        assert.deepEqual(res.wokenProjects, ['agent1'], 'patrol-45m and +15m CI timers must NEVER mute idle_sweep');
        assert.equal(h.posted.filter((p) => p.kind === 'idle_sweep').length, 1);
      } finally {
        h.sweeper.close();
        await h.gq.close();
        h.db.close();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it('suppresses mid-wave half-peak wakeups and emits one-shot drained_to_zero hint without Capacity low or slot denominator when all workers finish', async () => {
      const dir = makeTmpDir('leaf-discovery-zero-floor-');
      const h = createSweeperHarness(dir);
      let now = 3_200_000_000_000;

      try {
        // Seed real 24-slot runner capacity
        h.db.raw
          .prepare(`INSERT INTO kernel_meta (key, val, updated_at) VALUES (?, ?, ?)`)
          .run(
            RUNNER_CAPACITY_META_KEY,
            JSON.stringify({ totalMaxConcurrency: 24, runnerCount: 3, runners: [] }),
            now,
          );
        h.upsertActor('agent1', 'root', 'idle', now, null);

        // 1. Start 6 workers (peak = 6)
        for (let i = 1; i <= 6; i += 1) {
          h.upsertActor(`w${i}`, 'worker', 'running', now);
        }
        h.sweeper.observeActiveWorkers(now);

        // 2. 3 workers finish (6 -> 3 <= floor(6/2)): mid-wave drop MUST NOT fire any live discovery_hint!
        now += 60_000;
        for (let i = 1; i <= 3; i += 1) {
          h.upsertActor(`w${i}`, 'worker', 'exited', now);
        }
        h.sweeper.onWorkerTurnReleased('w3', now);
        await h.sweeper.flushDiscoveryShadowPersist();

        const hintsAfterHalfDrop = h.posted.filter((p) => p.kind === DISCOVERY_HINT_INBOX_KIND);
        assert.equal(hintsAfterHalfDrop.length, 0, 'mid-wave drop while workers are still active must never emit discovery_hint');

        // 3. Root spawns 1 worker w7 (3 -> 4), then remaining 4 workers (w4, w5, w6, w7) finish (4 -> 0)
        now += 10_000;
        h.upsertActor('w7', 'worker', 'running', now);
        h.sweeper.observeActiveWorkers(now);

        now += 60_000;
        h.db.raw
          .prepare(
            `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, drained_at, created_at)
             VALUES ('agent1', 'w7', 'message', '{"body":"R42 done"}', 'now', ?, ?, ?)`,
          )
          .run(now, now, now);
        for (const id of ['w4', 'w5', 'w6', 'w7']) {
          h.upsertActor(id, 'worker', 'exited', now);
        }
        h.sweeper.onWorkerTurnReleased('w7', now);
        await h.sweeper.flushDiscoveryShadowPersist();

        // 4. One-shot drained_to_zero hint MUST fire at active=0, ready_todo=0 without Capacity low or /24 denominator!
        const hintsAtZero = h.posted.filter((p) => p.kind === DISCOVERY_HINT_INBOX_KIND);
        assert.equal(hintsAtZero.length, 1, 'expected one-shot drained_to_zero hint on collapse to 0 active workers');
        const zeroHint = hintsAtZero[0]!.payload as unknown as DiscoveryHintPayload;
        assert.equal(zeroHint.triggerReason, 'drained_to_zero');
        assert.equal(zeroHint.activeWorkers, 0);
        assert.equal(zeroHint.peakWorkers30m, 6);
        assert.equal(zeroHint.effectiveCapacity, 24);
        assert.match(zeroHint.text, /Autopilot idle check \(drained_to_zero\): active=0 workers, ready_todo=0\./);
        assert.doesNotMatch(zeroHint.text, /Capacity low|active=0\/24/);

        // Latch the drain and record the baseline for the next round.
        const metaRow = h.db.raw
          .prepare(`SELECT val FROM kernel_meta WHERE key = ?`)
          .get(DISCOVERY_HINT_STATE_META_KEY) as { val: string };
        assert.deepEqual(JSON.parse(metaRow.val).roots.agent1, { peak: 0, phase: 'drained', baselineMaxIssueNum: 0, consecutiveEmptyDiscoveryRounds: 0 });

        // 5. Root drains drained_to_zero and chooses to stay idle -> 0 repeat spam!
        now += 10_000;
        h.db.raw.prepare(`UPDATE inbox SET drained_at = ? WHERE target_actor_id = 'agent1'`).run(now);
        await h.sweeper.sweepIdleProjects(now + 60_000);
        await h.sweeper.sweepIdleProjects(now + 120_000);
        assert.equal(
          h.posted.filter((p) => p.kind === DISCOVERY_HINT_INBOX_KIND).length,
          1,
          'drained_to_zero must NEVER repeat-spam while workspace remains at 0 active workers',
        );
      } finally {
        h.sweeper.close();
        await h.gq.close();
        h.db.close();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  });
}

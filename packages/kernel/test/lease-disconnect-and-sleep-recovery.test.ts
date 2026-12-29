import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import {
  DEFAULT_WAITING_NODE_GRACE_MS,
  KernelClient,
  KernelServer,
  NodeRegistry,
  openKernelDb,
  readEffectiveCapacityFromDb,
  recoverInterruptedActorsInTx,
  RUNNER_CAPACITY_META_KEY,
  type AcquireTurnResult,
  type KernelNotify,
  type PersistedRunnerCapacity,
  type WakeupEvent,
  type WorktreeLeaseAcquireResponse,
  type WorktreeLeaseListResponse,
  type WorktreeLeaseReconcileNodeResponse,
} from '../src/index.ts';
import { WorktreeLeaseStore } from '../src/scheduler/node-leases.ts';
import { isRecoverableRemoteCompletionInterruption } from '../src/scheduler/turn-attempts.ts';
import {
  createTempEnv,
  extractHandlerCtx,
  openTempKernelDb,
  seedRootActor,
  sleep,
  startTestKernel,
  waitFor,
} from './helpers.ts';

function seedWorkerActor(
  raw: DatabaseSync,
  actorId: string,
  workDir: string | null,
  now: number,
): void {
  raw
    .prepare(
      `INSERT INTO actors (id, kind, name, parent_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
       VALUES (?, 'worker', ?, 'agent1', 'idle', 'default', ?, 10000, 0, ?)`,
    )
    .run(actorId, actorId, workDir, now);
}

function seedPendingInbox(
  raw: DatabaseSync,
  actorId: string,
  text: string,
  now: number,
): number {
  const res = raw
    .prepare(
      `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, created_at)
       VALUES (?, 'agent1', 'delegate', ?, 'now', ?, ?)`,
    )
    .run(actorId, JSON.stringify({ text }), now, now);
  return Number(res.lastInsertRowid);
}

function readPersistedRunnerCapacity(raw: DatabaseSync): PersistedRunnerCapacity | null {
  const row = raw
    .prepare(`SELECT val FROM kernel_meta WHERE key = ? LIMIT 1`)
    .get(RUNNER_CAPACITY_META_KEY) as { val?: string | null } | undefined;
  if (!row?.val) return null;
  return JSON.parse(row.val) as PersistedRunnerCapacity;
}

describe('Runner disconnect cleanup retries across SQLITE_BUSY without leaking capacity or local worktree leases', () => {
  it('converges turn recovery, runner_capacity (14 -> 2), and local worktree_lease release after external BEGIN IMMEDIATE exceeds busy_timeout so Runner B takes over epoch 2', async () => {
    const env = createTempEnv('leaf-i5248-busy-disconnect-');
    const wtTarget = path.join(env.dir, 'wt-target');
    const wtLiveB = path.join(env.dir, 'wt-live-b');
    fs.mkdirSync(wtTarget, { recursive: true });
    fs.mkdirSync(wtLiveB, { recursive: true });

    const errorLogs: Array<Record<string, unknown>> = [];
    const db = openKernelDb(env.dbPath, { busyTimeoutMs: 30, walAutoCheckpoint: 0 });
    const server = new KernelServer(db, {
      socketPath: env.sockPath,
      tracesDir: env.tracesDir,
      groupCommitMs: 2,
      idleSweepIntervalMs: 0,
      walCheckpointIntervalMs: 0,
      casGcIntervalMs: 0,
      disableTimers: true,
      errorLogStream: {
        write: (chunk: string) => {
          for (const line of chunk.split('\n')) {
            if (line.trim()) errorLogs.push(JSON.parse(line) as Record<string, unknown>);
          }
        },
      },
    });
    const runnerA = new KernelClient(env.sockPath);
    const runnerB = new KernelClient(env.sockPath);
    const observer = new KernelClient(env.sockPath);
    let locker: DatabaseSync | null = null;

    const wakeups: Array<{ ev: WakeupEvent; leaseStatusAtWakeup: string | undefined; slotsAtWakeup: number | null }> = [];
    const runnerBNotifies: KernelNotify[] = [];

    try {
      const journalMode = (
        db.raw.prepare('PRAGMA journal_mode').get() as { journal_mode?: string } | undefined
      )?.journal_mode;
      assert.equal(journalMode?.toLowerCase(), 'wal', 'expected real temporary WAL SQLite database');

      const now = Date.now();
      seedRootActor(db, 'agent1', env.dir);
      seedWorkerActor(db.raw, 'w-target', wtTarget, now);
      seedWorkerActor(db.raw, 'w-live-b', wtLiveB, now);
      const inboxSeq = seedPendingInbox(db.raw, 'w-target', 'takeover after busy disconnect', now);

      await server.start();
      server.scheduler.onWakeup((ev) => {
        const leaseRow = db.raw
          .prepare(`SELECT status FROM worktree_leases WHERE lease_id = 'wl-runner-a-1'`)
          .get() as { status: string } | undefined;
        wakeups.push({
          ev,
          leaseStatusAtWakeup: leaseRow?.status,
          slotsAtWakeup: readEffectiveCapacityFromDb(db.raw).runnerSlots,
        });
      });

      await Promise.all([runnerA.connect(), runnerB.connect(), observer.connect()]);
      runnerB.onNotify((msg) => runnerBNotifies.push(msg));

      // Register Runner A (12 slots) and Runner B (2 slots) -> effective capacity = 14
      const [helloA, helloB] = await Promise.all([
        runnerA.request<{ ok: boolean; totalMaxConcurrency: number; runnerCount: number }>({
          op: 'runner.hello',
          runnerId: 'runner-a',
          maxConcurrency: 12,
        }),
        runnerB.request<{ ok: boolean; totalMaxConcurrency: number; runnerCount: number }>({
          op: 'runner.hello',
          runnerId: 'runner-b',
          maxConcurrency: 2,
        }),
      ]);
      assert.equal(helloA.ok, true);
      assert.equal(helloB.ok, true);
      assert.deepEqual(readEffectiveCapacityFromDb(db.raw), {
        runnerSlots: 14,
        nodePoolSlots: null,
        effectiveCapacity: 14,
      });

      // Runner A claims managed worktree lease (epoch 1) and active turn (epoch 1) on w-target.
      // Runner B holds its own live worktree lease on wtLiveB (must remain untouched).
      const acqLeaseA = await runnerA.request<WorktreeLeaseAcquireResponse>({
        op: 'worktree_lease.acquire',
        leaseId: 'wl-runner-a-1',
        nodeId: 'local',
        actorId: 'w-target',
        turnId: 'turn-a-1',
        worktreePath: wtTarget,
        ttlMs: 120_000,
      });
      assert.equal(acqLeaseA.ok, true);
      if (!acqLeaseA.ok) throw new Error('expected lease acquire ok');
      assert.equal(acqLeaseA.lease.leaseEpoch, 1);

      const acqTurnA = await runnerA.request<AcquireTurnResult>({
        op: 'turn.acquire',
        actorId: 'w-target',
        turnId: 'turn-a-1',
        inboxSeqs: [inboxSeq],
      });
      assert.equal(acqTurnA.ok, true);
      if (!acqTurnA.ok) throw new Error('expected turn acquire ok');
      assert.equal(acqTurnA.leaseEpoch, 1);

      const acqLeaseB = await runnerB.request<WorktreeLeaseAcquireResponse>({
        op: 'worktree_lease.acquire',
        leaseId: 'wl-runner-b-live',
        nodeId: 'local',
        actorId: 'w-live-b',
        turnId: 'turn-b-live',
        worktreePath: wtLiveB,
        ttlMs: 120_000,
      });
      assert.equal(acqLeaseB.ok, true);

      // Hold external SQLite WAL write lock longer than busy_timeout (30ms) while Runner A disconnects
      locker = new DatabaseSync(env.dbPath);
      locker.exec('PRAGMA busy_timeout = 0');
      locker.exec('BEGIN IMMEDIATE');

      await runnerA.close();

      // Wait until initial disconnect recovery AND runner disconnect cleanup both hit SQLITE_BUSY past busy_timeout
      await waitFor(() => {
        const errs = server.getMetrics().backgroundErrorCounts;
        return (errs.sync_actor_status_disconnect ?? 0) >= 1 && (errs.runner_disconnect_cleanup ?? 0) >= 1;
      }, 2_000);
      assert.ok(
        errorLogs.some(
          (e) =>
            e.source === 'runner_disconnect_cleanup' &&
            typeof e.message === 'string' &&
            /locked|busy/i.test(e.message),
        ),
        `expected runner_disconnect_cleanup SQLITE_BUSY error log, got ${JSON.stringify(errorLogs)}`,
      );

      // Release external write lock without sending any extra runner.hello or closing any other client
      locker.exec('ROLLBACK');
      locker.close();
      locker = null;

      // Wait for automatic idempotent retry convergence
      await waitFor(() => {
        const actorRow = db.raw
          .prepare(`SELECT status FROM actors WHERE id = 'w-target'`)
          .get() as { status: string } | undefined;
        const attemptRow = db.raw
          .prepare(`SELECT status FROM turn_attempts WHERE actor_id = 'w-target' AND turn_id = 'turn-a-1'`)
          .get() as { status: string } | undefined;
        const leaseRow = db.raw
          .prepare(`SELECT status FROM worktree_leases WHERE lease_id = 'wl-runner-a-1'`)
          .get() as { status: string } | undefined;
        const cap = readEffectiveCapacityFromDb(db.raw);
        return (
          actorRow?.status === 'idle' &&
          attemptRow?.status === 'interrupted' &&
          leaseRow?.status === 'released' &&
          cap.runnerSlots === 2
        );
      }, 2_000);

      // 1. Capacity snapshot in DB reflects only surviving Runner B (2 slots, not 14)
      assert.deepEqual(readEffectiveCapacityFromDb(db.raw), {
        runnerSlots: 2,
        nodePoolSlots: null,
        effectiveCapacity: 2,
      });
      const persistedCap = readPersistedRunnerCapacity(db.raw);
      assert.ok(persistedCap);
      assert.equal(persistedCap.totalMaxConcurrency, 2);
      assert.equal(persistedCap.runnerCount, 1);
      assert.deepEqual(
        persistedCap.runners.map((r) => ({ runnerId: r.runnerId, maxConcurrency: r.maxConcurrency })),
        [{ runnerId: 'runner-b', maxConcurrency: 2 }],
      );

      // 2. When disconnect_recovery wakeup fired for w-target, its old worktree_lease & stale capacity were ALREADY cleaned up atomically
      const recoveryWakeups = wakeups.filter(
        (w) => w.ev.actorId === 'w-target' && w.ev.reason === 'disconnect_recovery',
      );
      assert.equal(recoveryWakeups.length, 1, 'expected exactly one disconnect_recovery wakeup without duplicates');
      assert.equal(recoveryWakeups[0]!.leaseStatusAtWakeup, 'released');
      assert.equal(recoveryWakeups[0]!.slotsAtWakeup, 2);

      await waitFor(
        () =>
          runnerBNotifies.some(
            (n) => n.event === 'wakeup' && n.actorId === 'w-target' && n.reason === 'disconnect_recovery',
          ),
        1_000,
      );

      // 3. Runner B's own live worktree lease remains active
      const liveLeases = await observer.request<WorktreeLeaseListResponse>({ op: 'worktree_lease.list' });
      const byLeaseId = new Map(liveLeases.leases.map((l) => [l.leaseId, l]));
      assert.equal(byLeaseId.get('wl-runner-a-1')?.status, 'released');
      assert.notEqual(byLeaseId.get('wl-runner-a-1')?.releasedAt, null);
      assert.equal(byLeaseId.get('wl-runner-b-live')?.status, 'active');

      // 4. Runner B immediately acquires the freed worktree at epoch 2 and claims the recovered turn at epoch 2 (no worktree_locked!)
      const takeoverLease = await runnerB.request<WorktreeLeaseAcquireResponse>({
        op: 'worktree_lease.acquire',
        leaseId: 'wl-runner-b-takeover',
        nodeId: 'local',
        actorId: 'w-target',
        turnId: 'turn-b-2',
        worktreePath: wtTarget,
        ttlMs: 120_000,
      });
      assert.equal(
        takeoverLease.ok,
        true,
        `expected Runner B worktree takeover to succeed without worktree_locked, got ${JSON.stringify(takeoverLease)}`,
      );
      if (!takeoverLease.ok) throw new Error('expected takeover lease ok');
      assert.equal(takeoverLease.lease.leaseEpoch, 2);
      assert.equal(takeoverLease.lease.status, 'active');

      const takeoverTurn = await runnerB.request<AcquireTurnResult>({
        op: 'turn.acquire',
        actorId: 'w-target',
        turnId: 'turn-b-2',
        inboxSeqs: [inboxSeq],
      });
      assert.equal(takeoverTurn.ok, true);
      if (!takeoverTurn.ok) throw new Error('expected takeover turn ok');
      assert.equal(takeoverTurn.leaseEpoch, 2);
    } finally {
      if (locker) {
        try {
          locker.exec('ROLLBACK');
        } catch {
          // ignore if not in tx
        }
        locker.close();
      }
      await Promise.allSettled([runnerA.close(), runnerB.close(), observer.close()]);
      await server.close();
      db.close();
      fs.rmSync(env.dir, { recursive: true, force: true });
    }
  });

  it('retries capacity deregistration and pre-turn local worktree_lease release across SQLITE_BUSY even when disconnected runners hold zero active turns', async () => {
    const env = createTempEnv('leaf-i5248-no-active-turn-');
    const wtPreTurn = path.join(env.dir, 'wt-pre-turn');
    fs.mkdirSync(wtPreTurn, { recursive: true });

    const db = openKernelDb(env.dbPath, { busyTimeoutMs: 25, walAutoCheckpoint: 0 });
    const server = new KernelServer(db, {
      socketPath: env.sockPath,
      tracesDir: env.tracesDir,
      groupCommitMs: 2,
      idleSweepIntervalMs: 0,
      walCheckpointIntervalMs: 0,
      casGcIntervalMs: 0,
      disableTimers: true,
      errorLogStream: { write: () => {} },
    });
    const runnerIdle = new KernelClient(env.sockPath);
    const runnerPreTurn = new KernelClient(env.sockPath);
    const runnerLive = new KernelClient(env.sockPath);
    let locker: DatabaseSync | null = null;
    const wakeups: WakeupEvent[] = [];

    try {
      const now = Date.now();
      seedRootActor(db, 'agent1', env.dir);
      seedWorkerActor(db.raw, 'w-pre-turn', wtPreTurn, now);
      seedPendingInbox(db.raw, 'w-pre-turn', 'pending work before crash', now);

      await server.start();
      server.scheduler.onWakeup((ev) => wakeups.push(ev));
      await Promise.all([runnerIdle.connect(), runnerPreTurn.connect(), runnerLive.connect()]);

      await Promise.all([
        runnerIdle.request({ op: 'runner.hello', runnerId: 'runner-idle', maxConcurrency: 12 }),
        runnerPreTurn.request({ op: 'runner.hello', runnerId: 'runner-preturn', maxConcurrency: 4 }),
        runnerLive.request({ op: 'runner.hello', runnerId: 'runner-live', maxConcurrency: 2 }),
      ]);
      assert.equal(readEffectiveCapacityFromDb(db.raw).runnerSlots, 18);

      // runnerPreTurn acquires worktree_lease and disconnects BEFORE calling turn.acquire
      const preLease = await runnerPreTurn.request<WorktreeLeaseAcquireResponse>({
        op: 'worktree_lease.acquire',
        leaseId: 'wl-pre-turn-1',
        nodeId: 'local',
        actorId: 'w-pre-turn',
        worktreePath: wtPreTurn,
        ttlMs: 120_000,
      });
      assert.equal(preLease.ok, true);

      locker = new DatabaseSync(env.dbPath);
      locker.exec('PRAGMA busy_timeout = 0');
      locker.exec('BEGIN IMMEDIATE');

      await Promise.all([runnerIdle.close(), runnerPreTurn.close()]);

      await waitFor(
        () => (server.getMetrics().backgroundErrorCounts.runner_disconnect_cleanup ?? 0) >= 2,
        2_000,
      );
      assert.equal(
        server.getMetrics().backgroundErrorCounts.sync_actor_status_disconnect ?? 0,
        0,
        'no turn recovery existed to drive cleanup; runner disconnect retry must self-drive',
      );

      locker.exec('ROLLBACK');
      locker.close();
      locker = null;

      await waitFor(() => {
        const cap = readEffectiveCapacityFromDb(db.raw).runnerSlots;
        const row = db.raw
          .prepare(`SELECT status FROM worktree_leases WHERE lease_id = 'wl-pre-turn-1'`)
          .get() as { status: string } | undefined;
        return cap === 2 && row?.status === 'released';
      }, 2_000);

      assert.ok(
        wakeups.some((w) => w.actorId === 'w-pre-turn' && w.reason === 'disconnect_recovery'),
        'releasing a pre-turn orphaned local worktree lease must wake the pending actor for surviving runners',
      );

      const takeover = await runnerLive.request<WorktreeLeaseAcquireResponse>({
        op: 'worktree_lease.acquire',
        leaseId: 'wl-pre-turn-2',
        nodeId: 'local',
        actorId: 'w-pre-turn',
        worktreePath: wtPreTurn,
        ttlMs: 120_000,
      });
      assert.equal(takeover.ok, true);
      if (takeover.ok) {
        assert.equal(takeover.lease.leaseEpoch, 2);
      }
    } finally {
      if (locker) {
        try {
          locker.exec('ROLLBACK');
        } catch {
          // ignore
        }
        locker.close();
      }
      await Promise.allSettled([runnerIdle.close(), runnerPreTurn.close(), runnerLive.close()]);
      await server.close();
      db.close();
      fs.rmSync(env.dir, { recursive: true, force: true });
    }
  });

  it('fences delayed disconnect retries so reconnected runners and newer lease epochs are never clobbered, and eagerly reconciles on contender acquire right after unlock', async () => {
    const env = createTempEnv('leaf-i5248-reconnect-fencing-');
    const wtPath = path.join(env.dir, 'wt-fenced');
    fs.mkdirSync(wtPath, { recursive: true });

    const db = openKernelDb(env.dbPath, { busyTimeoutMs: 20, walAutoCheckpoint: 0 });
    const server = new KernelServer(db, {
      socketPath: env.sockPath,
      tracesDir: env.tracesDir,
      groupCommitMs: 2,
      idleSweepIntervalMs: 0,
      walCheckpointIntervalMs: 0,
      casGcIntervalMs: 0,
      disableTimers: true,
      errorLogStream: { write: () => {} },
    });
    const runnerA1 = new KernelClient(env.sockPath);
    const runnerA2 = new KernelClient(env.sockPath);
    const runnerB = new KernelClient(env.sockPath);
    let locker: DatabaseSync | null = null;

    try {
      const now = Date.now();
      seedRootActor(db, 'agent1', env.dir);
      seedWorkerActor(db.raw, 'w-fenced', wtPath, now);

      await server.start();
      await Promise.all([runnerA1.connect(), runnerB.connect()]);

      await Promise.all([
        runnerA1.request({ op: 'runner.hello', runnerId: 'runner-a', maxConcurrency: 12 }),
        runnerB.request({ op: 'runner.hello', runnerId: 'runner-b', maxConcurrency: 2 }),
      ]);
      const lease1 = await runnerA1.request<WorktreeLeaseAcquireResponse>({
        op: 'worktree_lease.acquire',
        leaseId: 'wl-fenced-1',
        nodeId: 'local',
        actorId: 'w-fenced',
        worktreePath: wtPath,
        ttlMs: 120_000,
      });
      assert.equal(lease1.ok, true);

      // Hold BEGIN IMMEDIATE across multiple retry attempts so backoff grows (>= 100ms),
      // then unlock and IMMEDIATELY reconnect runner-a on a new socket AND contend for wtPath
      // BEFORE the sleeping retry timer fires.
      locker = new DatabaseSync(env.dbPath);
      locker.exec('PRAGMA busy_timeout = 0');
      locker.exec('BEGIN IMMEDIATE');

      await runnerA1.close();
      await waitFor(
        () => (server.getMetrics().backgroundErrorCounts.runner_disconnect_cleanup ?? 0) >= 3,
        2_000,
      );

      locker.exec('ROLLBACK');
      locker.close();
      locker = null;

      // Immediately (0ms after unlock, while backoff timer is still sleeping):
      // 1) Runner B contends for wtPath -> eager inline reconciliation releases wl-fenced-1 (epoch 1) and grants epoch 2!
      // 2) Runner A reconnects on new socket runnerA2 with same runnerId='runner-a' (maxConcurrency: 6).
      await runnerA2.connect();
      const [takeoverB, helloA2] = await Promise.all([
        runnerB.request<WorktreeLeaseAcquireResponse>({
          op: 'worktree_lease.acquire',
          leaseId: 'wl-fenced-2',
          nodeId: 'local',
          actorId: 'w-fenced',
          worktreePath: wtPath,
          ttlMs: 120_000,
        }),
        runnerA2.request<{ ok: boolean; totalMaxConcurrency: number; runnerCount: number }>({
          op: 'runner.hello',
          runnerId: 'runner-a',
          maxConcurrency: 6,
        }),
      ]);

      assert.equal(
        takeoverB.ok,
        true,
        `expected immediate contender acquire after unlock to reconcile dead lease inline, got ${JSON.stringify(takeoverB)}`,
      );
      if (!takeoverB.ok) throw new Error('expected takeoverB ok');
      assert.equal(takeoverB.lease.leaseEpoch, 2);
      assert.equal(helloA2.ok, true);
      assert.equal(helloA2.totalMaxConcurrency, 8);
      assert.equal(helloA2.runnerCount, 2);

      // Wait well past the previous retry backoff window to verify no delayed retry clobbers runnerA2 or leaseEpoch 2
      await sleep(300);

      assert.deepEqual(readEffectiveCapacityFromDb(db.raw), {
        runnerSlots: 8,
        nodePoolSlots: null,
        effectiveCapacity: 8,
      });
      const leasesAfter = await runnerB.request<WorktreeLeaseListResponse>({ op: 'worktree_lease.list' });
      const byId = new Map(leasesAfter.leases.map((l) => [l.leaseId, l]));
      assert.equal(byId.get('wl-fenced-1')?.status, 'released');
      assert.equal(byId.get('wl-fenced-2')?.status, 'active');
      assert.equal(byId.get('wl-fenced-2')?.leaseEpoch, 2);

      // Verify stale epoch release directly against epoch 2 is strictly rejected as stale_epoch
      const staleRel = server.nodeRegistry.releaseWorktreeLease({
        leaseId: 'wl-fenced-2',
        leaseEpoch: 1,
      });
      assert.equal(staleRel.ok, false);
      if (!staleRel.ok) {
        assert.equal(staleRel.reason, 'stale_epoch');
      }
      assert.equal(
        (
          db.raw
            .prepare(`SELECT status, lease_epoch FROM worktree_leases WHERE lease_id = 'wl-fenced-2'`)
            .get() as { status: string; lease_epoch: number }
        ).status,
        'active',
      );
    } finally {
      if (locker) {
        try {
          locker.exec('ROLLBACK');
        } catch {
          // ignore
        }
        locker.close();
      }
      await Promise.allSettled([runnerA1.close(), runnerA2.close(), runnerB.close()]);
      await server.close();
      db.close();
      fs.rmSync(env.dir, { recursive: true, force: true });
    }
  });

  it('recovers capacity and local worktree leases when an in-flight boundary.commit or an in-flight worktree_lease.acquire collides with disconnect + SQLITE_BUSY', async () => {
    const env = createTempEnv('leaf-i5248-inflight-races-');
    const wtCommit = path.join(env.dir, 'wt-commit');
    const wtOrphanAcq = path.join(env.dir, 'wt-orphan-acq');
    fs.mkdirSync(wtCommit, { recursive: true });
    fs.mkdirSync(wtOrphanAcq, { recursive: true });

    const db = openKernelDb(env.dbPath, { busyTimeoutMs: 25, walAutoCheckpoint: 0 });
    const server = new KernelServer(db, {
      socketPath: env.sockPath,
      tracesDir: env.tracesDir,
      groupCommitMs: 15,
      idleSweepIntervalMs: 0,
      walCheckpointIntervalMs: 0,
      casGcIntervalMs: 0,
      disableTimers: true,
      errorLogStream: { write: () => {} },
    });
    const runnerCommit = new KernelClient(env.sockPath);
    const runnerOrphanAcq = new KernelClient(env.sockPath);
    const runnerLive = new KernelClient(env.sockPath);
    let locker: DatabaseSync | null = null;

    try {
      const now = Date.now();
      seedRootActor(db, 'agent1', env.dir);
      seedWorkerActor(db.raw, 'w-commit', wtCommit, now);
      seedWorkerActor(db.raw, 'w-orphan-acq', wtOrphanAcq, now);
      const seqCommit = seedPendingInbox(db.raw, 'w-commit', 'inflight boundary commit work', now);

      await server.start();
      await Promise.all([runnerCommit.connect(), runnerOrphanAcq.connect(), runnerLive.connect()]);

      await Promise.all([
        runnerCommit.request({ op: 'runner.hello', runnerId: 'runner-commit', maxConcurrency: 10 }),
        runnerOrphanAcq.request({ op: 'runner.hello', runnerId: 'runner-orphan', maxConcurrency: 4 }),
        runnerLive.request({ op: 'runner.hello', runnerId: 'runner-live', maxConcurrency: 2 }),
      ]);
      assert.equal(readEffectiveCapacityFromDb(db.raw).runnerSlots, 16);

      // Part A: runnerOrphanAcq queues worktree_lease.acquire during the 15ms group-commit window
      // and disconnects BEFORE the batch flushes; once it flushes, grab BEGIN IMMEDIATE so orphan release hits SQLITE_BUSY.
      const orphanAcqSend = runnerOrphanAcq
        .request<WorktreeLeaseAcquireResponse>({
          op: 'worktree_lease.acquire',
          leaseId: 'wl-orphan-acq-1',
          nodeId: 'local',
          actorId: 'w-orphan-acq',
          worktreePath: wtOrphanAcq,
          ttlMs: 120_000,
        })
        .catch(() => null);
      await waitFor(() => server.queue.getMetrics().pendingOps >= 1, 1_000);
      await runnerOrphanAcq.close();
      await orphanAcqSend;

      // Part B: runnerCommit holds active turn + local worktree_lease, queues boundary.commit,
      // and disconnects while external BEGIN IMMEDIATE holds the write lock across busy_timeout.
      const commitLease = await runnerCommit.request<WorktreeLeaseAcquireResponse>({
        op: 'worktree_lease.acquire',
        leaseId: 'wl-commit-1',
        nodeId: 'local',
        actorId: 'w-commit',
        turnId: 'turn-commit-1',
        worktreePath: wtCommit,
        ttlMs: 120_000,
      });
      assert.equal(commitLease.ok, true);
      const commitTurn = await runnerCommit.request<AcquireTurnResult>({
        op: 'turn.acquire',
        actorId: 'w-commit',
        turnId: 'turn-commit-1',
        inboxSeqs: [seqCommit],
      });
      assert.equal(commitTurn.ok, true);
      if (!commitTurn.ok) throw new Error('expected commitTurn ok');

      locker = new DatabaseSync(env.dbPath);
      locker.exec('PRAGMA busy_timeout = 0');
      locker.exec('BEGIN IMMEDIATE');

      const inflightBoundary = runnerCommit
        .request({
          op: 'boundary.commit',
          boundary: {
            actorId: 'w-commit',
            turnId: 'turn-commit-1',
            leaseEpoch: commitTurn.leaseEpoch,
            drainedInboxSeqs: [seqCommit],
          },
        })
        .catch(() => null);
      await waitFor(() => server.queue.getMetrics().pendingOps >= 1, 1_000);
      await runnerCommit.close();
      await inflightBoundary;

      await waitFor(() => {
        const errs = server.getMetrics().backgroundErrorCounts;
        return (errs.runner_disconnect_cleanup ?? 0) >= 1 && (errs.sync_actor_status_disconnect ?? 0) >= 1;
      }, 2_000);

      locker.exec('ROLLBACK');
      locker.close();
      locker = null;

      await waitFor(() => {
        const cap = readEffectiveCapacityFromDb(db.raw).runnerSlots;
        const actorStatus = (
          db.raw.prepare(`SELECT status FROM actors WHERE id = 'w-commit'`).get() as { status: string } | undefined
        )?.status;
        const leaseCommit = (
          db.raw
            .prepare(`SELECT status FROM worktree_leases WHERE lease_id = 'wl-commit-1'`)
            .get() as { status: string } | undefined
        )?.status;
        const leaseOrphan = (
          db.raw
            .prepare(`SELECT status FROM worktree_leases WHERE lease_id = 'wl-orphan-acq-1'`)
            .get() as { status: string } | undefined
        )?.status;
        return (
          cap === 2 &&
          actorStatus === 'idle' &&
          leaseCommit === 'released' &&
          (leaseOrphan === undefined || leaseOrphan === 'released')
        );
      }, 2_000);

      // Surviving runnerLive immediately acquires both worktrees cleanly
      const [takeCommit, takeOrphan] = await Promise.all([
        runnerLive.request<WorktreeLeaseAcquireResponse>({
          op: 'worktree_lease.acquire',
          leaseId: 'wl-commit-2',
          nodeId: 'local',
          actorId: 'w-commit',
          worktreePath: wtCommit,
          ttlMs: 120_000,
        }),
        runnerLive.request<WorktreeLeaseAcquireResponse>({
          op: 'worktree_lease.acquire',
          leaseId: 'wl-orphan-acq-2',
          nodeId: 'local',
          actorId: 'w-orphan-acq',
          worktreePath: wtOrphanAcq,
          ttlMs: 120_000,
        }),
      ]);
      assert.equal(takeCommit.ok, true);
      assert.equal(takeOrphan.ok, true);
      if (takeCommit.ok) assert.equal(takeCommit.lease.leaseEpoch, 2);
    } finally {
      if (locker) {
        try {
          locker.exec('ROLLBACK');
        } catch {
          // ignore
        }
        locker.close();
      }
      await Promise.allSettled([runnerCommit.close(), runnerOrphanAcq.close(), runnerLive.close()]);
      await server.close();
      db.close();
      fs.rmSync(env.dir, { recursive: true, force: true });
    }
  });
});

describe('Kernel 4h sleep/wake worktree lease grace & completing checkpoint reconciliation', () => {
  const FOUR_HOURS_MS = 4 * 60 * 60 * 1_000;

  function seedWorker(raw: DatabaseSync, actorId: string, workDir: string | null, now: number): void {
    raw
      .prepare(
        `INSERT INTO actors (id, kind, name, parent_id, status, model, work_dir, updated_at)
         VALUES (?, 'worker', ?, 'agent1', 'idle', 'default', ?, ?)`,
      )
      .run(actorId, actorId, workDir, now);
  }

  function seedInboxMsg(raw: DatabaseSync, actorId: string, text: string, now: number): number {
    const res = raw
      .prepare(
        `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, created_at)
         VALUES (?, 'agent1', 'delegate', ?, 'now', ?, ?)`,
      )
      .run(actorId, JSON.stringify({ text }), now, now);
    return Number(res.lastInsertRowid);
  }

  it('extends active and waiting_node worktree leases across a 4h sleep wake without reviving leases already expired pre-sleep', () => {
    const tmp = openTempKernelDb('leaf-wake-grace-');
    try {
      const t0 = 1_700_000_000_000;
      const registry = new NodeRegistry(tmp.db);
      registry.registerNode(
        {
          nodeId: 'node-remote',
          os: 'darwin',
          arch: 'arm64',
          transportMode: 'remote-cas',
          runtimes: [{ agentType: 'default', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }],
          status: 'online',
        },
        t0,
      );
      registry.registerNode(
        {
          nodeId: 'node-contender',
          os: 'linux',
          arch: 'x64',
          transportMode: 'remote-cas',
          runtimes: [],
          status: 'online',
        },
        t0,
      );

      const wtActivePath = path.join(tmp.dir, 'wt-active');
      const wtWaitingPath = path.join(tmp.dir, 'wt-waiting');
      const wtPreExpiredPath = path.join(tmp.dir, 'wt-pre-expired');

      const acqActive = registry.acquireWorktreeLease(
        {
          leaseId: 'lease-active',
          nodeId: 'node-remote',
          actorId: 'worker-active',
          turnId: 'turn-active',
          worktreePath: wtActivePath,
          ttlMs: 120_000,
        },
        t0,
      );
      const acqWaiting = registry.acquireWorktreeLease(
        {
          leaseId: 'lease-waiting',
          nodeId: 'node-remote',
          actorId: 'worker-waiting',
          turnId: 'turn-waiting',
          worktreePath: wtWaitingPath,
          ttlMs: 120_000,
        },
        t0,
      );
      registry.markWorktreeLeasesWaitingNode({ leaseId: 'lease-waiting' }, t0 + 5_000);

      // A third lease that had ALREADY expired 10s BEFORE the laptop went to sleep at t0
      const acqPreExpired = registry.acquireWorktreeLease(
        {
          leaseId: 'lease-pre-expired',
          nodeId: 'node-remote',
          actorId: 'worker-old',
          turnId: 'turn-old',
          worktreePath: wtPreExpiredPath,
          ttlMs: 10_000,
        },
        t0 - 20_000,
      );
      assert.equal(acqActive.ok && acqWaiting.ok && acqPreExpired.ok, true);

      const leaseStore = new WorktreeLeaseStore(tmp.db, {
        defaultLeaseTtlMs: 120_000,
        maxLeaseTtlMs: 86_400_000,
        waitingNodeGraceMs: DEFAULT_WAITING_NODE_GRACE_MS,
      });

      const wakeNow = t0 + FOUR_HOURS_MS;
      const extended = leaseStore.extendLeasesForSystemWake(FOUR_HOURS_MS, wakeNow);
      assert.deepEqual(extended.extendedLeaseIds.sort(), ['lease-active', 'lease-waiting']);
      assert.equal(extended.graceUntil, wakeNow + DEFAULT_WAITING_NODE_GRACE_MS);

      // Reaping immediately at wakeNow only reaps the pre-sleep expired lease; active & waiting_node survive!
      const reaped = registry.reapExpiredWorktreeLeases(wakeNow);
      assert.deepEqual(reaped.expiredLeaseIds, ['lease-pre-expired']);

      // Mutual exclusion on wtActivePath remains intact during the 90s wake reconnect window
      const contender = registry.acquireWorktreeLease(
        {
          nodeId: 'node-contender',
          actorId: 'worker-contender',
          turnId: 'turn-contender',
          worktreePath: wtActivePath,
        },
        wakeNow + 10_000,
      );
      assert.equal(contender.ok, false);
      assert.equal(contender.reason, 'worktree_locked');
    } finally {
      tmp.cleanup();
    }
  });

  it('allows completing remote-cas checkpoints (both worktree and non-worktree) to continue and recover receipt after 4h sleep expiry while fencing running/stopped/superseded turns', async (t) => {
    // 1. Direct classifier contract check
    assert.equal(isRecoverableRemoteCompletionInterruption('turn_lease_expired', 'turn_lease_expired_mid_turn'), true);
    assert.equal(isRecoverableRemoteCompletionInterruption('runner_disconnect', 'worktree_lease_expired'), true);
    assert.equal(isRecoverableRemoteCompletionInterruption('runner_disconnect', 'turn_timeout'), true);
    assert.equal(isRecoverableRemoteCompletionInterruption('kernel_restart', 'kernel_restart_mid_turn'), true);
    assert.equal(isRecoverableRemoteCompletionInterruption('runner_disconnect', ''), false);
    assert.equal(isRecoverableRemoteCompletionInterruption('owner_stop', 'owner_stop'), false);
    assert.equal(isRecoverableRemoteCompletionInterruption('inbox_interrupt', 'inbox_interrupt'), false);

    const h = await startTestKernel({ prefix: 'leaf-kernel-reconcile-' });
    t.after(async () => {
      await h.cleanup();
    });

    const t0 = Date.now();
    seedRootActor(h.db, 'agent1');
    const wtRecoverPath = path.join(h.dir, 'wt-recover');
    const wtRunningPath = path.join(h.dir, 'wt-running');
    const wtSupersededPath = path.join(h.dir, 'wt-superseded');

    seedWorker(h.db.raw, 'w-wt-completing', wtRecoverPath, t0);
    seedWorker(h.db.raw, 'w-nonwt-completing', null, t0);
    seedWorker(h.db.raw, 'w-wt-running', wtRunningPath, t0);
    seedWorker(h.db.raw, 'w-stopped', null, t0);
    seedWorker(h.db.raw, 'w-superseded', wtSupersededPath, t0);

    const seqWt = seedInboxMsg(h.db.raw, 'w-wt-completing', 'finish worktree task', t0);
    const seqNonWt = seedInboxMsg(h.db.raw, 'w-nonwt-completing', 'finish non-wt task', t0);
    const seqRunning = seedInboxMsg(h.db.raw, 'w-wt-running', 'still running task', t0);
    const seqStopped = seedInboxMsg(h.db.raw, 'w-stopped', 'stopped by owner', t0);
    const seqSuperseded = seedInboxMsg(h.db.raw, 'w-superseded', 'superseded by new attempt', t0);

    await h.client.request({
      op: 'node.register',
      nodeId: 'node-mac-mini',
      os: 'darwin',
      arch: 'arm64',
      transportMode: 'remote-cas',
      runtimes: [{ agentType: 'default', maxConcurrency: 4, availableConcurrency: 4, health: 'healthy' }],
      status: 'online',
    });

    // Acquire turn attempts & worktree leases BEFORE simulated 4h host sleep
    const claimWt = await h.client.request<AcquireTurnResult>({
      op: 'turn.acquire',
      actorId: 'w-wt-completing',
      turnId: 'turn-wt-1',
      remoteNodeId: 'node-mac-mini',
      inboxSeqs: [seqWt],
    });
    const wlWt = await h.client.request<WorktreeLeaseAcquireResponse>({
      op: 'worktree_lease.acquire',
      leaseId: 'wl-wt-1',
      nodeId: 'node-mac-mini',
      actorId: 'w-wt-completing',
      turnId: 'turn-wt-1',
      worktreePath: wtRecoverPath,
      ttlMs: 120_000,
    });
    assert.ok(claimWt.ok && wlWt.ok);

    const claimNonWt = await h.client.request<AcquireTurnResult>({
      op: 'turn.acquire',
      actorId: 'w-nonwt-completing',
      turnId: 'turn-nonwt-1',
      remoteNodeId: 'node-mac-mini',
      inboxSeqs: [seqNonWt],
    });
    assert.ok(claimNonWt.ok);

    const claimRunning = await h.client.request<AcquireTurnResult>({
      op: 'turn.acquire',
      actorId: 'w-wt-running',
      turnId: 'turn-running-1',
      remoteNodeId: 'node-mac-mini',
      inboxSeqs: [seqRunning],
    });
    const wlRunning = await h.client.request<WorktreeLeaseAcquireResponse>({
      op: 'worktree_lease.acquire',
      leaseId: 'wl-running-1',
      nodeId: 'node-mac-mini',
      actorId: 'w-wt-running',
      turnId: 'turn-running-1',
      worktreePath: wtRunningPath,
      ttlMs: 120_000,
    });
    assert.ok(claimRunning.ok && wlRunning.ok);

    const claimStopped = await h.client.request<AcquireTurnResult>({
      op: 'turn.acquire',
      actorId: 'w-stopped',
      turnId: 'turn-stopped-1',
      remoteNodeId: 'node-mac-mini',
      inboxSeqs: [seqStopped],
    });
    assert.ok(claimStopped.ok);

    const claimSuperseded = await h.client.request<AcquireTurnResult>({
      op: 'turn.acquire',
      actorId: 'w-superseded',
      turnId: 'turn-superseded-1',
      remoteNodeId: 'node-mac-mini',
      inboxSeqs: [seqSuperseded],
    });
    const wlSuperseded = await h.client.request<WorktreeLeaseAcquireResponse>({
      op: 'worktree_lease.acquire',
      leaseId: 'wl-superseded-1',
      nodeId: 'node-mac-mini',
      actorId: 'w-superseded',
      turnId: 'turn-superseded-1',
      worktreePath: wtSupersededPath,
      ttlMs: 120_000,
    });
    assert.ok(claimSuperseded.ok && wlSuperseded.ok);

    // Simulate 4h sleep expiry WITHOUT restarting Kernel:
    // - worktree_leases expire before Wi-Fi reconnects
    // - turn_attempts expire with turn_lease_expired_mid_turn (or owner_stop for w-stopped)
    const wakeExpiredAt = t0 + FOUR_HOURS_MS;
    h.server.nodeRegistry.reapExpiredWorktreeLeases(wakeExpiredAt);

    const handlerCtx = extractHandlerCtx(h.server);
    for (const [actorId, turnId, epoch] of [
      ['w-wt-completing', 'turn-wt-1', claimWt.leaseEpoch],
      ['w-nonwt-completing', 'turn-nonwt-1', claimNonWt.leaseEpoch],
      ['w-wt-running', 'turn-running-1', claimRunning.leaseEpoch],
      ['w-superseded', 'turn-superseded-1', claimSuperseded.leaseEpoch],
    ] as const) {
      const marked = h.server.scheduler.markTurnRecoveringIfExpired(actorId, turnId, epoch, wakeExpiredAt);
      assert.ok(marked, `expected ${turnId} to be expired at +4h`);
      const detached = h.server.scheduler.detachTurnForLeaseExpiry(actorId, turnId, epoch, wakeExpiredAt);
      h.db.inTransaction(() => {
        recoverInterruptedActorsInTx(handlerCtx, [{ id: actorId }], 'turn_lease_expired', wakeExpiredAt);
      });
      h.server.scheduler.finishLeaseExpiryRecovery(actorId, epoch, detached, wakeExpiredAt);
    }

    // Genuine owner stop on w-stopped
    await h.client.request({
      op: 'turn.release',
      actorId: 'w-stopped',
      turnId: 'turn-stopped-1',
      leaseEpoch: claimStopped.leaseEpoch,
      outcome: 'interrupted',
      failureReason: 'owner_stop',
    });
    h.db.raw
      .prepare(`UPDATE turn_attempts SET recovery_source = 'owner_stop', failure_reason = 'owner_stop' WHERE turn_id = 'turn-stopped-1'`)
      .run();

    // New attempt & new worktree lease take over w-superseded before old node reconnects
    const takeoverClaim = await h.client.request<AcquireTurnResult>({
      op: 'turn.acquire',
      actorId: 'w-superseded',
      turnId: 'turn-superseded-2',
      remoteNodeId: 'node-mac-mini',
    });
    const takeoverWl = h.server.nodeRegistry.acquireWorktreeLease(
      {
        leaseId: 'wl-superseded-2',
        nodeId: 'node-mac-mini',
        actorId: 'w-superseded',
        turnId: 'turn-superseded-2',
        worktreePath: wtSupersededPath,
        ttlMs: 120_000,
      },
      wakeExpiredAt + 1_000,
    );
    assert.ok(takeoverClaim.ok && takeoverWl.ok);

    // Wi-Fi reconnects 3s later: remote node sends node.hello activeLeases to reconcileNodeWorktreeLeases
    const recon = h.server.nodeRegistry.reconcileNodeWorktreeLeases(
      'node-mac-mini',
      [
        { turnId: 'turn-wt-1', leaseEpoch: wlWt.lease!.leaseEpoch, state: 'completing' },
        { turnId: 'turn-nonwt-1', leaseEpoch: claimNonWt.leaseEpoch, state: 'completing' },
        { turnId: 'turn-running-1', leaseEpoch: wlRunning.lease!.leaseEpoch, state: 'running' },
        { turnId: 'turn-stopped-1', leaseEpoch: claimStopped.leaseEpoch, state: 'completing' },
        { turnId: 'turn-superseded-1', leaseEpoch: wlSuperseded.lease!.leaseEpoch, state: 'completing' },
        { turnId: 'turn-superseded-2', leaseEpoch: takeoverWl.lease!.leaseEpoch, state: 'running' },
      ],
      wakeExpiredAt + 3_000,
    ) as WorktreeLeaseReconcileNodeResponse;

    const byTurn = new Map(recon.directives.map((d) => [d.turnId, d]));
    // Both completing turns whose inbox was NOT re-consumed are preserved with `continue`!
    assert.equal(byTurn.get('turn-wt-1')?.action, 'continue');
    assert.equal(byTurn.get('turn-wt-1')?.expectedLeaseEpoch, wlWt.lease!.leaseEpoch);
    assert.equal(byTurn.get('turn-nonwt-1')?.action, 'continue');
    assert.equal(byTurn.get('turn-nonwt-1')?.reportedLeaseEpoch, claimNonWt.leaseEpoch);
    assert.equal(byTurn.get('turn-nonwt-1')?.expectedLeaseEpoch, undefined);

    // Revived worktree lease kept its original lease_epoch = 1 and active status for hostWriteGuard!
    const revivedWl = h.db.raw
      .prepare(`SELECT status, lease_epoch, turn_id FROM worktree_leases WHERE lease_id = 'wl-wt-1'`)
      .get() as { status: string; lease_epoch: number; turn_id: string };
    assert.deepEqual({ ...revivedWl }, {
      status: 'active',
      lease_epoch: wlWt.lease!.leaseEpoch,
      turn_id: 'turn-wt-1',
    });

    // Negative fencing assertions:
    // 1) Still 'running' after expiry -> cancel_stale (never revived)
    assert.equal(byTurn.get('turn-running-1')?.action, 'cancel_stale');
    assert.ok(
      byTurn.get('turn-running-1')?.reason === 'lease_expired' ||
        byTurn.get('turn-running-1')?.reason === 'unknown_turn',
    );
    // 2) Stopped by owner -> cancel_stale (already_cancelled)
    assert.equal(byTurn.get('turn-stopped-1')?.action, 'cancel_stale');
    assert.equal(byTurn.get('turn-stopped-1')?.reason, 'already_cancelled');
    // 3) Superseded by turn-superseded-2 -> cancel_stale, while turn-superseded-2 continues!
    assert.equal(byTurn.get('turn-superseded-1')?.action, 'cancel_stale');
    assert.equal(byTurn.get('turn-superseded-2')?.action, 'continue');

    // Verify turn.recover_remote_receipt succeeds for both preserved completing turns and rejects stopped/superseded
    const recWt = await h.client.request<AcquireTurnResult>({
      op: 'turn.recover_remote_receipt',
      actorId: 'w-wt-completing',
      turnId: 'turn-wt-1',
      remoteNodeId: 'node-mac-mini',
      receiptEpoch: claimWt.leaseEpoch,
      inboxSeqs: [seqWt],
    });
    assert.equal(recWt.ok, true);
    if (recWt.ok) assert.ok(recWt.leaseEpoch > claimWt.leaseEpoch);

    const recNonWt = await h.client.request<AcquireTurnResult>({
      op: 'turn.recover_remote_receipt',
      actorId: 'w-nonwt-completing',
      turnId: 'turn-nonwt-1',
      remoteNodeId: 'node-mac-mini',
      receiptEpoch: claimNonWt.leaseEpoch,
      inboxSeqs: [seqNonWt],
    });
    assert.equal(recNonWt.ok, true);

    const recStopped = await h.client.request({
      op: 'turn.recover_remote_receipt',
      actorId: 'w-stopped',
      turnId: 'turn-stopped-1',
      remoteNodeId: 'node-mac-mini',
      receiptEpoch: claimStopped.leaseEpoch,
      inboxSeqs: [seqStopped],
    });
    assert.deepEqual(recStopped, { ok: false, reason: 'stale_receipt' });

    const recSuperseded = await h.client.request({
      op: 'turn.recover_remote_receipt',
      actorId: 'w-superseded',
      turnId: 'turn-superseded-1',
      remoteNodeId: 'node-mac-mini',
      receiptEpoch: claimSuperseded.leaseEpoch,
      inboxSeqs: [seqSuperseded],
    });
    assert.deepEqual(recSuperseded, { ok: false, reason: 'stale_receipt' });
  });
});

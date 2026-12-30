import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { performance } from 'node:perf_hooks';
import { describe, it } from 'node:test';
import {
  GroupCommitQueue,
  openKernelDb,
  SpendLedgerMap,
  tryLockHostWriteback,
} from '../src/index.ts';
import { isSqliteInfraError } from '../src/store/group-commit.ts';
import { makeTmpDir, startTestKernel } from './helpers.ts';

describe('SpendLedgerMap & 2ms GroupCommitQueue', () => {
  it('prevents double-spending via synchronous reserve/release and atomic commit', async () => {
    const dir = makeTmpDir();
    const db = openKernelDb(path.join(dir, 'state.db'));
    const queue = new GroupCommitQueue(db, { windowMs: 2 });

    try {
      const now = Date.now();
      db.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, status, budget_cents, spent_cents, updated_at)
           VALUES ('a1', 'worker', 'worker-1', 'idle', 100, 0, ?)`,
        )
        .run(now);

      const ledger = new SpendLedgerMap();
      assert.equal(ledger.hydrateFromDb(db), 1);

      // Concurrent runners reserve against the same 100-cent budget
      const r1 = ledger.reserve('a1', 'res-1', 60);
      assert.equal(r1.ok, true);
      assert.equal(r1.remainingCents, 40);

      // Second runner tries 50 cents -> blocked synchronously!
      const r2 = ledger.reserve('a1', 'res-2', 50);
      assert.equal(r2.ok, false);
      assert.equal(r2.reason, 'budget_exceeded');
      assert.equal(r2.remainingCents, 40);

      // Duplicate reservation ID is rejected
      const rDup = ledger.reserve('a1', 'res-1', 10);
      assert.equal(rDup.ok, false);
      assert.equal(rDup.reason, 'duplicate_reservation');

      // Third runner reserves remaining 40 cents -> succeeds
      const r3 = ledger.reserve('a1', 'res-3', 40);
      assert.equal(r3.ok, true);
      assert.equal(r3.remainingCents, 0);

      // Release res-3 -> 40 cents immediately available again
      const rel = ledger.releaseReservation('res-3');
      assert.equal(rel.ok, true);
      assert.equal(rel.releasedCents, 40);
      assert.equal(ledger.getActor('a1')?.remainingCents, 40);

      // Commit actual spend of 45 cents for res-1 inside GroupCommit transaction
      const committedSpent = await queue.enqueue((kdb, tx) => {
        kdb.raw
          .prepare(`UPDATE actors SET spent_cents = spent_cents + ?, updated_at = ? WHERE id = ?`)
          .run(45, Date.now(), 'a1');
        tx.onCommit(() => {
          ledger.applyCommittedSpend('a1', 45, 'res-1');
        });
        return 45;
      });
      assert.equal(committedSpent, 45);

      const snap = ledger.getActor('a1')!;
      assert.equal(snap.spentCents, 45);
      assert.equal(snap.reservedCents, 0);
      assert.equal(snap.remainingCents, 55);
      assert.equal(ledger.activeReservationCount, 0);

      const dbRow = db.raw.prepare(`SELECT spent_cents FROM actors WHERE id = 'a1'`).get() as {
        spent_cents: number;
      };
      assert.equal(dbRow.spent_cents, 45);
    } finally {
      await queue.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('coalesces concurrent writes into a single SQLite transaction within the 2ms window', async () => {
    const dir = makeTmpDir();
    const db = openKernelDb(path.join(dir, 'state.db'));
    const queue = new GroupCommitQueue(db, { windowMs: 2, maxBatchSize: 64 });

    try {
      const promises: Array<Promise<number>> = [];
      for (let i = 0; i < 25; i += 1) {
        promises.push(
          queue.enqueue((kdb) => kdb.appendSyncAction('actor', `a${i}`, 'event', { i })),
        );
      }

      const seqs = await Promise.all(promises);
      assert.equal(seqs.length, 25);
      for (let i = 1; i < seqs.length; i += 1) {
        assert.ok(seqs[i] > seqs[i - 1], 'sync_actions seq must be strictly increasing');
      }

      const metrics = queue.getMetrics();
      assert.equal(metrics.totalOps, 25);
      assert.equal(metrics.totalBatches, 1, 'All 25 synchronous enqueues should coalesce into 1 batch');
      assert.equal(metrics.maxBatchSize, 25);
    } finally {
      await queue.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('isolates failing items in a batch so valid siblings still commit and onCommit hooks stay consistent', async () => {
    const dir = makeTmpDir();
    const db = openKernelDb(path.join(dir, 'state.db'));
    const queue = new GroupCommitQueue(db, { windowMs: 2 });

    try {
      let okHookCalls = 0;
      let badHookCalls = 0;

      const p1 = queue.enqueue((kdb, tx) => {
        tx.onCommit(() => {
          okHookCalls += 1;
        });
        return kdb.appendSyncAction('issue', 'I1', 'upsert', { ok: true });
      });

      const pBad = queue.enqueue((_kdb, tx) => {
        tx.onCommit(() => {
          badHookCalls += 1;
        });
        throw new Error('simulated constraint failure');
      });

      const p2 = queue.enqueue((kdb, tx) => {
        tx.onCommit(() => {
          okHookCalls += 1;
        });
        return kdb.appendSyncAction('issue', 'I2', 'upsert', { ok: true });
      });

      const [r1, rBad, r2] = await Promise.allSettled([p1, pBad, p2]);
      assert.equal(r1.status, 'fulfilled');
      assert.equal(r2.status, 'fulfilled');
      assert.equal(rBad.status, 'rejected');
      assert.match((rBad as PromiseRejectedResult).reason.message, /simulated constraint failure/);

      assert.equal(okHookCalls, 2);
      assert.equal(badHookCalls, 0);
      assert.equal(queue.getMetrics().fallbackRetries, 1);
      assert.equal(db.getLatestSyncSeq(), 2);
    } finally {
      await queue.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('host writeback lock O(1) FD/file ceiling, crash recovery & SQLITE_CANTOPEN infra classification', () => {
  it('classifies SQLITE_CANTOPEN (14 / extended / code / message) as infra error and fast-fails GroupCommit batch', async () => {
    assert.equal(isSqliteInfraError(Object.assign(new Error('unable to open database file'), { errcode: 14 })), true);
    assert.equal(isSqliteInfraError(Object.assign(new Error('cantopen isdir'), { errcode: 526 })), true);
    assert.equal(isSqliteInfraError(Object.assign(new Error('cantopen'), { code: 'SQLITE_CANTOPEN' })), true);
    assert.equal(isSqliteInfraError(new Error('SQLITE_CANTOPEN: unable to open database file')), true);

    let txCalls = 0;
    const fakeDb = {
      get isInTransaction() {
        return false;
      },
      inTransaction<T>(_fn: () => T): T {
        txCalls += 1;
        throw Object.assign(new Error('unable to open database file'), {
          errcode: 14,
          code: 'ERR_SQLITE_ERROR',
        });
      },
    } as unknown as ReturnType<typeof openKernelDb>;

    const q = new GroupCommitQueue(fakeDb, { windowMs: 10, maxBatchSize: 32 });
    const batch = Array.from({ length: 16 }, () => q.enqueue(() => 'ok'));
    q.flushNow();
    const settled = await Promise.allSettled(batch);
    assert.equal(txCalls, 1, 'SQLITE_CANTOPEN must fast-fail in 1 tx with 0 fallback retries');
    assert.equal(q.getMetrics().fallbackRetries, 0);
    assert.ok(settled.every((r) => r.status === 'rejected'));
  });

  it('preserves exact actor/issue/subtree conflict semantics with O(1) lock files and cleans legacy 0-byte bucket locks', () => {
    const dir = makeTmpDir('leaf-i4879-semantics-');
    const dbPath = path.join(dir, 'state.db');

    // Pre-seed legacy 0-byte bucket lock files + a non-legacy file that must stay intact.
    for (const legacy of [
      'state.db-writeback-a3f.lock',
      'state.db-writeback-g0b9.lock',
      'state.db-writeback-pfff.lock',
    ]) {
      fs.writeFileSync(path.join(dir, legacy), '');
    }
    const keepFile = path.join(dir, 'state.db-writeback-keep.txt');
    fs.writeFileSync(keepFile, 'keep');

    const db = openKernelDb(dbPath);
    try {
      // Legacy 0-byte bucket locks cleaned on startup; unrelated files preserved.
      assert.equal(fs.existsSync(path.join(dir, 'state.db-writeback-a3f.lock')), false);
      assert.equal(fs.existsSync(path.join(dir, 'state.db-writeback-g0b9.lock')), false);
      assert.equal(fs.existsSync(path.join(dir, 'state.db-writeback-pfff.lock')), false);
      assert.equal(fs.existsSync(keepFile), true);

      const rootA = path.join(dir, 'ws', 'alpha');
      const childA = path.join(rootA, 'nested', 'deep');
      const siblingB = path.join(dir, 'ws', 'beta');
      const reportsA = path.join(dir, 'deliverables', 'I4879');
      const reportsB = path.join(dir, 'deliverables', 'I4880');
      for (const d of [childA, siblingB, reportsA, reportsB]) {
        fs.mkdirSync(d, { recursive: true });
      }

      // Publish on alpha + + reportsA
      const unlockPub = tryLockHostWriteback(db.raw, 'actor-a', rootA, 'i4879', 'publish', reportsA);
      assert.ok(unlockPub);

      // Conflicting grants: same actor, same issue (case/trim), equal/ancestor/descendant path, deliverables overlap
      assert.equal(tryLockHostWriteback(db.raw, 'actor-a', siblingB, null, 'grant'), null);
      assert.equal(tryLockHostWriteback(db.raw, 'actor-x', siblingB, ' I4879 ', 'grant'), null);
      assert.equal(tryLockHostWriteback(db.raw, 'actor-x', rootA, null, 'grant'), null);
      assert.equal(tryLockHostWriteback(db.raw, 'actor-x', path.join(dir, 'ws'), null, 'grant'), null);
      assert.equal(tryLockHostWriteback(db.raw, 'actor-x', childA, null, 'grant'), null);
      assert.equal(tryLockHostWriteback(db.raw, 'actor-x', siblingB, null, 'grant', path.join(reportsA, 'sub')), null);
      assert.equal(tryLockHostWriteback(db.raw, 'actor-x', path.join(reportsA, 'sub'), null, 'grant'), null);
      // Conflicting publish
      assert.equal(tryLockHostWriteback(db.raw, 'actor-x', childA, null, 'publish'), null);

      // Disjoint sibling grant AND disjoint sibling publish MUST both succeed
      const unlockGrantB = tryLockHostWriteback(db.raw, 'actor-b', siblingB, 'I4880', 'grant', reportsB);
      assert.ok(unlockGrantB);
      const unlockPubC = tryLockHostWriteback(
        db.raw,
        'actor-c',
        path.join(dir, 'ws', 'gamma'),
        'I4881',
        'publish',
      );
      assert.ok(unlockPubC);

      unlockPub();
      unlockPub(); // idempotent double release
      unlockGrantB();
      unlockPubC();

      // After releasing publish, previously blocked grant succeeds
      const unlockAfter = tryLockHostWriteback(db.raw, 'actor-a', rootA, 'I4879', 'grant', reportsA);
      assert.ok(unlockAfter);
      unlockAfter();

      // Acquire/release 80 distinct deep scopes in a single batch and verify O(1) lock files
      const batch = new Set<string>();
      const batchUnlocks: Array<() => void> = [];
      for (let i = 0; i < 80; i += 1) {
        const ws = path.join(dir, 'many', `lvl1-${i}`, 'lvl2', 'lvl3', 'lvl4', `repo-${i}`);
        const deliv = path.join(dir, 'deliv', `I${5000 + i}`);
        const u = tryLockHostWriteback(db.raw, `w-${i}`, ws, `I${5000 + i}`, 'grant', deliv, batch);
        assert.ok(u, `grant ${i} should succeed`);
        batchUnlocks.push(u);
      }
      for (const u of batchUnlocks) u();

      const lockFiles = fs.readdirSync(dir).filter((f) => f.includes('-writeback') && f.endsWith('.lock'));
      assert.ok(
        lockFiles.length <= 2,
        `Expected at most 2 sidecar lock files, got ${lockFiles.length}: ${lockFiles.join(', ')}`,
      );
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reclaims stale writeback locks immediately after holder SIGKILL (both cold and warm slot paths)', async () => {
    const dir = makeTmpDir('leaf-i4879-sigkill-');
    const dbPath = path.join(dir, 'state.db');
    const repo = path.join(dir, 'repo');
    const otherRepo = path.join(dir, 'other');
    fs.mkdirSync(repo, { recursive: true });
    fs.mkdirSync(otherRepo, { recursive: true });
    const db = openKernelDb(dbPath);
    const dbModuleUrl = import.meta.resolve('../src/store/db.ts');

    const spawnLocker = async (actorId: string, target: string) => {
      const child = spawn(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `
            import { DatabaseSync } from 'node:sqlite';
            import { tryLockHostWriteback } from ${JSON.stringify(dbModuleUrl)};
            const raw = new DatabaseSync(${JSON.stringify(dbPath)}, { readOnly: true });
            const unlock = tryLockHostWriteback(raw, ${JSON.stringify(actorId)}, ${JSON.stringify(target)}, 'I4879', 'publish');
            if (!unlock) process.exit(2);
            console.log('LOCKED');
            setInterval(() => {}, 1000);
          `,
        ],
        { stdio: ['ignore', 'pipe', 'inherit'] },
      );
      await new Promise<void>((resolve, reject) => {
        child.once('exit', (code) => reject(new Error(`child exited early: ${code}`)));
        child.stdout.on('data', (chunk) => {
          if (chunk.toString().includes('LOCKED')) resolve();
        });
      });
      return child;
    };

    try {
      // Scenario 1: Parent holds slot 0 (disjoint lock); child claims slot 1 (publish) and gets SIGKILLed.
      // Parent probes slot 1 while holding slot 0 and reclaims the dead child's row.
      const holdSlot0 = tryLockHostWriteback(db.raw, 'unrelated', otherRepo, null, 'grant');
      assert.ok(holdSlot0);

      const child1 = await spawnLocker('publisher-1', repo);
      assert.equal(tryLockHostWriteback(db.raw, 'worker-1', repo, null, 'grant'), null);
      child1.kill('SIGKILL');
      await new Promise<void>((resolve) => child1.once('exit', () => resolve()));

      const grant1 = tryLockHostWriteback(db.raw, 'worker-1', repo, null, 'grant');
      assert.ok(grant1, 'grant must reclaim dead slot-1 holder immediately after SIGKILL');
      grant1();
      holdSlot0();

      // Scenario 2: Parent holds no slot (cold); child claims slot 0 and gets SIGKILLed.
      // Parent re-claims slot 0 and purges stale rows for slot 0.
      const child2 = await spawnLocker('publisher-2', repo);
      assert.equal(tryLockHostWriteback(db.raw, 'worker-2', repo, null, 'grant'), null);
      child2.kill('SIGKILL');
      await new Promise<void>((resolve) => child2.once('exit', () => resolve()));

      const grant2 = tryLockHostWriteback(db.raw, 'worker-2', repo, null, 'grant');
      assert.ok(grant2, 'grant must reclaim dead slot-0 holder immediately after SIGKILL');
      grant2();
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('survives 32 concurrent GroupCommit turn.acquire grants + 40 running actors guardRunningHostBindings under low FD cap (ulimit -n 256)', async () => {
    const dir = makeTmpDir('leaf-i4879-fd-stress-');
    const h = await startTestKernel({
      dir,
      serverOptions: { groupCommitMs: 15, dataDir: dir, env: {} },
      seed(db) {
        const now = Date.now();
        db.raw
          .prepare(
            `INSERT INTO actors (id, kind, name, status, model, work_dir, updated_at)
             VALUES ('coord', 'root', 'Coord', 'idle', 'codex/gpt-5', ?, ?)`,
          )
          .run(path.join(dir, 'coord'), now);
        for (let i = 0; i < 40; i += 1) {
          const ws = path.join(dir, 'work', `org-${i}`, 'team', 'sub', `repo-${i}`);
          fs.mkdirSync(ws, { recursive: true });
          db.raw
            .prepare(
              `INSERT INTO actors (id, kind, name, parent_id, issue_id, status, model, work_dir, updated_at)
               VALUES (?, 'worker', ?, 'coord', ?, 'idle', 'codex/gpt-5', ?, ?)`,
            )
            .run(`w-${i}`, `Worker ${i}`, `I${6000 + i}`, ws, now);
        }
      },
    });
    try {
      const fdCount = () => (fs.existsSync('/proc/self/fd') ? fs.readdirSync('/proc/self/fd').length : null);
      const baselineFds = fdCount();

      // 1. 32 concurrent turn.acquire grants coalesced into GroupCommit
      const acquire32 = await Promise.all(
        Array.from({ length: 32 }, (_, i) =>
          h.client.request<{ ok: boolean; reason?: string }>({
            op: 'turn.acquire',
            actorId: `w-${i}`,
            turnId: `turn-${i}`,
          }),
        ),
      );
      for (let i = 0; i < 32; i += 1) {
        assert.equal(acquire32[i]?.ok, true, `turn.acquire w-${i} failed: ${JSON.stringify(acquire32[i])}`);
      }

      // 2. Acquire remaining 8 so all 40 actors are running
      const acquire8 = await Promise.all(
        Array.from({ length: 8 }, (_, idx) => {
          const i = 32 + idx;
          return h.client.request<{ ok: boolean; reason?: string }>({
            op: 'turn.acquire',
            actorId: `w-${i}`,
            turnId: `turn-${i}`,
          });
        }),
      );
      for (let idx = 0; idx < 8; idx += 1) {
        assert.equal(acquire8[idx]?.ok, true, `turn.acquire w-${32 + idx} failed`);
      }

      // 3. Patch coord workDir so guardRunningHostBindings re-fences all 40 running actors in one tx
      const reboundCoord = path.join(dir, 'coord-rebound');
      fs.mkdirSync(reboundCoord, { recursive: true });
      const patchRes = await h.client.request<{ ok?: boolean }>({
        op: 'actor.patch',
        actorId: 'coord',
        patch: { workDir: reboundCoord },
      });
      assert.ok(patchRes);

      // Verify guardRunningHostBindings actually fenced all 40 running workers
      const fencedRows = h.db.raw
        .prepare(`SELECT actor_id, host_scope_json FROM turn_attempts WHERE status = 'running'`)
        .all() as Array<{ actor_id: string; host_scope_json: string | null }>;
      assert.equal(fencedRows.length, 40);
      for (const row of fencedRows) {
        const parsed = row.host_scope_json ? JSON.parse(row.host_scope_json) : null;
        assert.ok(
          Array.isArray(parsed?.additional) && parsed.additional.length >= 1,
          `Expected guardRunningHostBindings to fence ${row.actor_id} with updated deliverablesDir`,
        );
      }

      // Verify zero leaked FDs at rest and O(1) lock files in dataDir
      const afterFds = fdCount();
      if (baselineFds !== null && afterFds !== null) {
        assert.ok(
          afterFds - baselineFds <= 4,
          `Expected bounded FDs after 40 running-actor fence (baseline=${baselineFds}, after=${afterFds})`,
        );
      }
      const lockFiles = fs.readdirSync(dir).filter((f) => f.includes('-writeback') && f.endsWith('.lock'));
      assert.ok(
        lockFiles.length <= 2,
        `Expected <= 2 writeback lock files after 40 actors, got ${lockFiles.length}: ${lockFiles.join(', ')}`,
      );
    } finally {
      await h.cleanup();
    }
  });
});

function busySpinMs(ms: number): void {
  const end = performance.now() + ms;
  while (performance.now() < end) {
    // deterministic synchronous CPU slice
  }
}

describe('GroupCommitQueue time-slicing, fallbackQueue FIFO & rpc-dispatcher fast-fail', () => {
  it('slices long synchronous SQLite batches by maxBatchDurationMs while preserving exact FIFO and ACID durability', async () => {
    const dir = makeTmpDir('leaf-gc-slice-');
    const db = openKernelDb(path.join(dir, 'state.db'));
    const queue = new GroupCommitQueue(db, {
      windowMs: 2,
      maxBatchSize: 32,
      maxBatchDurationMs: 8,
    });

    try {
      const commitOrder: number[] = [];
      let timerTicksDuringFlush = 0;
      const timer = setInterval(() => {
        timerTicksDuringFlush += 1;
      }, 2);

      const promises: Array<Promise<number>> = [];
      for (let i = 0; i < 20; i += 1) {
        promises.push(
          queue.enqueue((kdb, tx) => {
            busySpinMs(3);
            const seq = kdb.appendSyncAction('actor', `slice-${i}`, 'event', { i });
            tx.onCommit(() => {
              commitOrder.push(i);
            });
            return seq;
          }),
        );
      }

      const seqs = await Promise.all(promises);
      clearInterval(timer);

      assert.equal(seqs.length, 20);
      assert.deepEqual(
        commitOrder,
        Array.from({ length: 20 }, (_, i) => i),
        'onCommit hooks must fire in exact FIFO order across time-sliced batches',
      );
      for (let i = 1; i < seqs.length; i += 1) {
        assert.ok(seqs[i]! > seqs[i - 1]!, 'sync_actions seq must remain strictly monotonic across slices');
      }

      const metrics = queue.getMetrics();
      assert.equal(metrics.totalOps, 20);
      assert.ok(metrics.timeSliceSplits >= 2, `expected >= 2 timeSliceSplits, got ${metrics.timeSliceSplits}`);
      assert.ok(metrics.totalBatches >= 3, `expected >= 3 batches after slicing, got ${metrics.totalBatches}`);
      assert.equal(metrics.pendingOps, 0);
      assert.ok(
        timerTicksDuringFlush >= 1,
        `expected event-loop timer to tick between time slices, got ${timerTicksDuringFlush}`,
      );

      const persisted = db.raw
        .prepare(`SELECT COUNT(*) AS c FROM sync_actions WHERE entity_id LIKE 'slice-%'`)
        .get() as { c: number };
      assert.equal(persisted.c, 20, 'all 20 ops must be durably committed in SQLite');
    } finally {
      await queue.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('drains failed-batch isolation via fallbackQueue with time-slicing and zero O(N^2) re-grouping retries', async () => {
    const dir = makeTmpDir('leaf-gc-fallback-');
    const db = openKernelDb(path.join(dir, 'state.db'));
    const queue = new GroupCommitQueue(db, {
      windowMs: 5,
      maxBatchSize: 32,
      maxBatchDurationMs: 6,
    });

    try {
      const committedIds: number[] = [];
      let rollbackCount = 0;

      const settledPromises = Array.from({ length: 10 }, (_, i) =>
        queue
          .enqueue((kdb, tx) => {
            busySpinMs(2.5);
            tx.onRollback?.(() => {
              rollbackCount += 1;
            });
            if (i === 2 || i === 7) {
              const err = new Error(`ACTOR_TERMINATED:${i}`) as Error & { code: string };
              err.code = 'ACTOR_TERMINATED';
              throw err;
            }
            const seq = kdb.appendSyncAction('actor', `fb-${i}`, 'event', { i });
            tx.onCommit(() => {
              committedIds.push(i);
            });
            return seq;
          })
          .then(
            (seq) => ({ ok: true as const, i, seq }),
            (err: Error) => ({ ok: false as const, i, message: err.message }),
          ),
      );

      const results = await Promise.all(settledPromises);
      assert.deepEqual(committedIds, [0, 1, 3, 4, 5, 6, 8, 9]);
      assert.equal(results[2]?.ok, false);
      assert.equal(results[7]?.ok, false);

      let prevSeq = 0;
      for (const r of results) {
        if (r.ok) {
          assert.ok(r.seq > prevSeq, 'valid siblings must commit in strict FIFO order');
          prevSeq = r.seq;
        }
      }

      const metrics = queue.getMetrics();
      assert.equal(
        metrics.fallbackRetries,
        1,
        `fallbackQueue must prevent re-grouping retries; expected 1, got ${metrics.fallbackRetries}`,
      );
      assert.ok(metrics.timeSliceSplits >= 1, `expected fallback slicing >= 1, got ${metrics.timeSliceSplits}`);
      assert.equal(metrics.totalOps, 8);
      assert.equal(metrics.pendingOps, 0);
      assert.ok(rollbackCount >= 1, 'onRollback hooks must run for rolled-back batch/items');

      const persisted = db.raw
        .prepare(`SELECT COUNT(*) AS c FROM sync_actions WHERE entity_id LIKE 'fb-%'`)
        .get() as { c: number };
      assert.equal(persisted.c, 8);
    } finally {
      await queue.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fast-fails contended/unschedulable turn.acquire before GroupCommitQueue while preserving FIFO after queued mutations', async () => {
    const dir = makeTmpDir('leaf-gc-fastfail-');
    const h = await startTestKernel({
      dir,
      serverOptions: { groupCommitMs: 50, dataDir: dir, env: {} },
      seed(db) {
        const now = Date.now();
        db.raw
          .prepare(
            `INSERT INTO actors (id, kind, name, status, model, work_dir, updated_at)
             VALUES ('root', 'root', 'Root', 'idle', 'mock-model', ?, ?)`,
          )
          .run(dir, now);
        db.raw
          .prepare(
            `INSERT INTO actors (id, kind, name, parent_id, status, model, work_dir, updated_at)
             VALUES ('w-fast', 'worker', 'Worker Fast', 'root', 'idle', 'mock-model', ?, ?)`,
          )
          .run(dir, now);
        db.raw
          .prepare(
            `INSERT INTO actors (id, kind, name, parent_id, status, model, work_dir, updated_at)
             VALUES ('w-held', 'worker', 'Worker Held', 'root', 'held', 'mock-model', ?, ?)`,
          )
          .run(dir, now);
      },
    });

    try {
      // 1. Acquire w-fast normally
      const acq1 = await h.client.request<{ ok: boolean; leaseEpoch?: number }>({
        op: 'turn.acquire',
        actorId: 'w-fast',
        turnId: 'turn-1',
      });
      assert.equal(acq1.ok, true);
      assert.ok(typeof acq1.leaseEpoch === 'number');

      // 2. 20 concurrent contended turn.acquire calls must fast-fail WITHOUT entering GroupCommitQueue
      const opsBeforeBusy = h.server.queue.getMetrics().totalOps;
      const contendedBefore = h.server.scheduler.getMetrics().totalContended;
      const busyResults = await Promise.all(
        Array.from({ length: 20 }, (_, i) =>
          h.client.request<{ ok: boolean; reason?: string; activeTurnId?: string }>({
            op: 'turn.acquire',
            actorId: 'w-fast',
            turnId: `contended-${i}`,
          }),
        ),
      );
      for (const r of busyResults) {
        assert.equal(r.ok, false);
        assert.equal(r.reason, 'actor_busy');
        assert.equal(r.activeTurnId, 'turn-1');
      }
      assert.equal(
        h.server.queue.getMetrics().totalOps,
        opsBeforeBusy,
        'fast-failed actor_busy acquires must not touch GroupCommitQueue',
      );
      assert.equal(
        h.server.scheduler.getMetrics().totalContended,
        contendedBefore + 20,
        'fast-failed actor_busy acquires must still increment totalContended',
      );

      // 3. Unschedulable held & missing actors also fast-fail without touching GroupCommitQueue,
      // while invalid blank turnId still returns invalid_turn_id.
      const [heldRes, missingRes, invalidRes] = await Promise.all([
        h.client.request<{ ok: boolean; reason?: string }>({
          op: 'turn.acquire',
          actorId: 'w-held',
          turnId: 'turn-held-1',
        }),
        h.client.request<{ ok: boolean; reason?: string }>({
          op: 'turn.acquire',
          actorId: 'w-missing',
          turnId: 'turn-missing-1',
        }),
        h.client.request<{ ok: boolean; reason?: string }>({
          op: 'turn.acquire',
          actorId: 'w-held',
          turnId: '   ',
        }),
      ]);
      assert.equal(heldRes.reason, 'actor_held');
      assert.equal(missingRes.reason, 'actor_not_found');
      assert.equal(invalidRes.reason, 'invalid_turn_id');
      assert.equal(h.server.queue.getMetrics().totalOps, opsBeforeBusy);

      // 4. FIFO invariant: queueing turn.release immediately followed by turn.acquire (within 50ms window)
      // MUST NOT falsely fast-fail; turn.acquire must queue behind turn.release and succeed.
      const [relRes, acq2Res] = await Promise.all([
        h.client.request<{ released: boolean }>({
          op: 'turn.release',
          actorId: 'w-fast',
          turnId: 'turn-1',
          leaseEpoch: acq1.leaseEpoch,
        }),
        h.client.request<{ ok: boolean; leaseEpoch?: number; reason?: string }>({
          op: 'turn.acquire',
          actorId: 'w-fast',
          turnId: 'turn-2',
        }),
      ]);
      assert.equal(relRes.released, true);
      assert.equal(acq2Res.ok, true, `expected queued turn.acquire after turn.release to succeed: ${JSON.stringify(acq2Res)}`);
      assert.ok((acq2Res.leaseEpoch ?? 0) > acq1.leaseEpoch!);

      // 5. FIFO invariant for actor.resume + immediate turn.acquire on previously held actor
      const [resumeRes, acqHeldAfterResume] = await Promise.all([
        h.client.request<{ ok?: boolean }>({
          op: 'actor.resume',
          actorId: 'w-held',
        }),
        h.client.request<{ ok: boolean; reason?: string }>({
          op: 'turn.acquire',
          actorId: 'w-held',
          turnId: 'turn-held-resumed',
        }),
      ]);
      assert.ok(resumeRes);
      assert.equal(
        acqHeldAfterResume.ok,
        true,
        `expected queued turn.acquire after actor.resume to succeed: ${JSON.stringify(acqHeldAfterResume)}`,
      );
    } finally {
      await h.cleanup();
    }
  });

  it('fails a contended writeback grant promptly and leaves the lease available for retry', async (t) => {
    const h = await startTestKernel();
    t.after(h.cleanup);
    const peer = await h.connectClient();
    const actorId = 'w-sidecar';
    await h.client.request({ op: 'actor.upsert', actor: { id: actorId, kind: 'worker', name: 'Worker' } });
    const acquire = { op: 'turn.acquire', actorId, turnId: 'sidecar-turn' } as const;
    const coord = new DatabaseSync(`${h.db.dbPath}-writeback.lock`, { timeout: 0 });
    try {
      for (const mode of ['EXCLUSIVE', 'IMMEDIATE']) {
        // Exercise both a cold open and an existing holder shared with a publisher.
        const release = mode === 'IMMEDIATE' ? tryLockHostWriteback(h.db.raw, 'peer', null, null, 'publish') : null;
        if (mode === 'IMMEDIATE') assert.ok(release);
        try {
          coord.exec(`BEGIN ${mode}`);
          const samples: number[] = [];
          for (let i = 0; i < 3; i++) {
            const started = performance.now();
            const result = await h.client.request(acquire);
            const pong = await peer.request<{ ts: number }>({ op: 'ping' });
            samples.push(performance.now() - started);
            assert.deepEqual(result, { ok: false, reason: 'writeback_busy', actorId });
            assert.ok(pong.ts > 0);
          }
          // Include both socket round trips. Allow an isolated scheduling stall on a busy builder.
          samples.sort((a, b) => a - b);
          assert.ok(samples[1]! < 50 && samples[2]! < 500, `turn.acquire + ping on ${mode} took ${samples}ms`);
          assert.equal(h.db.raw.prepare("SELECT 1 FROM turn_attempts WHERE status = 'running'").get(), undefined);
        } finally {
          if (coord.isTransaction) coord.exec('ROLLBACK');
          release?.();
        }
      }
    } finally {
      coord.close();
    }
    assert.ok((await h.client.request<{ ok: boolean }>(acquire)).ok);
  });

  it('rechecks queued parent changes and only moves fallback leases when the latest root switches', async (t) => {
    const h = await startTestKernel();
    t.after(h.cleanup);
    const { db, client, dir } = h;
    const first = path.join(dir, 'first');
    const second = path.join(dir, 'second');
    fs.mkdirSync(first);
    fs.mkdirSync(second);
    db.raw.prepare(`INSERT INTO actors (id, kind, name, status, work_dir, updated_at)
      VALUES ('a', 'root', 'A', 'idle', ?, 1), ('b', 'root', 'B', 'idle', ?, 2)`).run(first, second);
    db.raw.exec(`INSERT INTO actors (id, kind, name, status, parent_id, project_id, issue_id, updated_at) VALUES
      ('parent', 'worker', 'Parent', 'idle', 'b', NULL, NULL, 1),
      ('child', 'worker', 'Child', 'idle', 'parent', NULL, 'I1', 1),
      ('project', 'worker', 'Project', 'idle', NULL, 'b', 'I2', 1),
      ('orphan', 'worker', 'Orphan', 'idle', NULL, NULL, 'I3', 1)`);
    for (const actorId of ['child', 'project', 'orphan']) {
      assert.ok((await client.request<{ ok: boolean }>({ op: 'turn.acquire', actorId, turnId: actorId })).ok);
    }
    const additional = (id: string) => JSON.parse(String(db.raw.prepare(
      "SELECT host_scope_json FROM turn_attempts WHERE status = 'running' AND actor_id = ?",
    ).get(id)?.host_scope_json)).additional;
    const expected = (issue: string) => {
      const report = path.join(fs.realpathSync(first), 'deliverables', issue);
      return process.platform === 'win32' ? report.toLowerCase() : report;
    };
    await client.request({ op: 'actor.patch', actorId: 'a', patch: { statusLine: 'active' } });
    assert.equal(additional('orphan')[0].deliverablesDir, expected('I3'));
    assert.equal(additional('child'), undefined);
    assert.equal(additional('project'), undefined);

    // Both requests can precompute against B. The queued issue change must use A.
    await Promise.all([
      client.request({ op: 'actor.upsert', actor: { id: 'parent', name: 'Parent', kind: 'worker', parentId: 'a' } }),
      client.request({ op: 'actor.patch', actorId: 'child', patch: { issueId: 'I4' } }),
    ]);
    assert.deepEqual(additional('child').map((scope: { deliverablesDir: string }) => scope.deliverablesDir),
      [expected('I1'), expected('I4')]);
    assert.equal(additional('project'), undefined);
  });

  it('skips unrelated updates with 20 bound leases and fences worker and coordinator rebinds outside the writer lock', async (t) => {
    const h = await startTestKernel();
    t.after(h.cleanup);
    const { db, client, dir } = h;
    const now = Date.now();
    db.raw.prepare(`INSERT INTO actors (id, kind, name, status, work_dir, updated_at)
      VALUES ('coord', 'root', 'Coordinator', 'idle', ?, ?)`).run(dir, now);
    const seed = db.raw.prepare(`INSERT INTO actors (id, kind, name, parent_id, issue_id, status, work_dir, updated_at)
      VALUES (?, 'worker', 'Worker', 'coord', ?, 'idle', ?, ?)`);
    const workers = Array.from({ length: 20 }, (_, i) => `worker-${i}`);
    for (const [i, id] of workers.entries()) {
      const workDir = path.join(dir, id);
      fs.mkdirSync(workDir);
      seed.run(id, `I${i + 1}`, workDir, now);
    }
    const acquired = await Promise.all(workers.map(actorId => client.request<{ ok: boolean }>({
      op: 'turn.acquire', actorId, turnId: 'turn-' + actorId,
    })));
    assert.ok(acquired.every(result => result.ok));
    const pathsInTx: string[] = [];
    const realpath = fs.realpathSync;
    const calls = t.mock.method(fs, 'realpathSync', (p: fs.PathLike, ...rest: unknown[]) => {
      if (db.raw.isTransaction) pathsInTx.push(String(p));
      return (realpath as (...args: unknown[]) => string)(p, ...rest);
    });
    await Promise.all(workers.map(id => client.request({
      op: 'actor.upsert', actor: { id: 'other', kind: 'worker', name: 'Other', statusLine: id },
    })));
    await client.request({ op: 'actor.patch', actorId: 'coord', patch: { statusLine: 'patch' } });
    await client.request({ op: 'actor.upsert', actor: { id: 'coord', kind: 'root', name: 'Coordinator', statusLine: 'upsert' } });
    assert.equal(calls.mock.callCount(), 0, 'metadata writes must not resolve any running scopes');
    assert.equal(db.raw.prepare("SELECT work_dir FROM actors WHERE id = 'coord'").get()?.work_dir, dir);

    const grants = (id: string) => JSON.parse(String(db.raw.prepare(
      "SELECT host_scope_json FROM turn_attempts WHERE status = 'running' AND actor_id = ?",
    ).get(id)?.host_scope_json));
    const release = tryLockHostWriteback(db.raw, 'publisher', null, 'I99', 'publish');
    assert.ok(release);
    const rebind = { op: 'actor.patch', actorId: 'worker-0', patch: { issueIds: ['I99'] } };
    try {
      await assert.rejects(client.request(rebind), /writeback_busy/);
      assert.equal(grants('worker-0').additional, undefined);
      assert.equal(db.raw.prepare("SELECT issue_id FROM actors WHERE id = 'worker-0'").get()?.issue_id, 'I1');
    } finally {
      release();
    }
    await client.request(rebind);
    assert.equal(grants('worker-0').additional[0].issueId, 'I99');
    assert.equal(grants('worker-1').additional, undefined);
    assert.ok(!calls.mock.calls.some(call => call.arguments[0] === path.join(dir, 'worker-1')));

    const moved = path.join(dir, 'moved');
    fs.mkdirSync(moved);
    await client.request({ op: 'actor.patch', actorId: 'coord', patch: { workspace: { kind: 'dir', root: moved } } });
    for (const id of workers) {
      const scope = grants(id).additional.at(-1);
      const expected = path.join(realpath(moved), 'deliverables', scope.issueId);
      assert.equal(scope.deliverablesDir, process.platform === 'win32' ? expected.toLowerCase() : expected);
    }
    assert.deepEqual(pathsInTx, [], 'both direct and inherited scope changes should reuse precomputed paths');
  });

  it('hoists synchronous fs I/O out of BEGIN IMMEDIATE across actor.upsert, actor.patch, turn.acquire, and execution.gate', async () => {
    const dir = makeTmpDir('leaf-hotpath-zero-tx-io-');
    const wsRoot = path.join(dir, 'workspace-root');
    const wsSub = path.join(wsRoot, 'nested');
    fs.mkdirSync(wsSub, { recursive: true });
    const settingsPath = path.join(dir, 'settings.json');
    fs.writeFileSync(settingsPath, JSON.stringify({ 'desktop.paused': false, 'desktop.panicEngaged': false }), 'utf8');

    const h = await startTestKernel({
      dir,
      serverOptions: { groupCommitMs: 2, dataDir: dir, env: { LEAF_SETTINGS_PATH: settingsPath } },
      seed(db) {
        const now = Date.now();
        db.raw
          .prepare(
            `INSERT INTO actors (id, kind, name, status, model, work_dir, updated_at)
             VALUES ('coord', 'root', 'Coord', 'idle', 'codex/gpt-5', ?, ?)`,
          )
          .run(wsRoot, now);
      },
    });

    const watchedTargets = new Set([wsRoot, wsSub, settingsPath]);
    const txViolations: string[] = [];
    const origRealpath = fs.realpathSync;
    const origStat = fs.statSync;
    const origReadFile = fs.readFileSync;
    const origExists = fs.existsSync;

    const recordIfInTx = (op: string, target: fs.PathLike | number) => {
      if (typeof target === 'number') return;
      const p = path.resolve(String(target));
      if (watchedTargets.has(p) && h.db.raw.isTransaction) {
        txViolations.push(`${op}(${path.basename(p)}) ran while db.raw.isTransaction === true`);
      }
    };

    fs.realpathSync = Object.assign(
      ((p: fs.PathLike, ...rest: unknown[]) => {
        recordIfInTx('realpathSync', p);
        return (origRealpath as (...a: unknown[]) => string)(p, ...rest);
      }) as typeof fs.realpathSync,
      { native: origRealpath.native },
    );
    fs.statSync = ((p: fs.PathLike, ...rest: unknown[]) => {
      recordIfInTx('statSync', p);
      return (origStat as (...a: unknown[]) => fs.Stats)(p, ...rest);
    }) as typeof fs.statSync;
    fs.readFileSync = ((p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
      recordIfInTx('readFileSync', p);
      return (origReadFile as (...a: unknown[]) => string | Buffer)(p, ...rest);
    }) as typeof fs.readFileSync;
    fs.existsSync = ((p: fs.PathLike) => {
      recordIfInTx('existsSync', p);
      return origExists(p);
    }) as typeof fs.existsSync;

    try {
      await h.client.request({
        op: 'actor.upsert',
        actor: {
          id: 'w-hot',
          kind: 'worker',
          name: 'Hot Worker',
          parentId: 'coord',
          status: 'idle',
          workDir: wsSub,
          workspace: { kind: 'worktree', id: 'wt-hot', root: wsRoot, repo: wsRoot, branch: 'leaf/test', writeScope: ['packages/'] },
        },
      });
      await h.client.request({
        op: 'actor.patch',
        actorId: 'w-hot',
        patch: { workDir: wsSub },
      });
      const acq = await h.client.request<{ ok: boolean }>({
        op: 'turn.acquire',
        actorId: 'w-hot',
        turnId: 'turn-hot-1',
      });
      assert.equal(acq.ok, true);
      await h.client.request({
        op: 'execution.gate',
        draining: false,
        reason: 'desktop_execution_gate',
      });
      assert.deepEqual(txViolations, [], 'ZERO sync fs I/O may run while db.raw.isTransaction === true');
    } finally {
      fs.realpathSync = origRealpath;
      fs.statSync = origStat;
      fs.readFileSync = origReadFile;
      fs.existsSync = origExists;
      await h.cleanup();
    }
  });
});

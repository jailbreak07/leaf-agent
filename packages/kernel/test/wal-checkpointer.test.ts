import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { KernelServer } from '../src/protocol/server.ts';
import { openKernelDb, openReadOnlyDb } from '../src/store/db.ts';
import { GroupCommitQueue } from '../src/store/group-commit.ts';
import { WalCheckpointer } from '../src/store/wal-checkpointer.ts';
import { pollUntil as waitFor } from './helpers/async.ts';

// Reuse the closed, migrated database image. Each writer still opens its
// own WAL and all checkpoints run in real workers against separate files.
let emptyDb: Buffer | undefined;
function seededDbPath(dbPath: string) {
  if (!emptyDb) {
    openKernelDb(dbPath).close();
    emptyDb = fs.readFileSync(dbPath);
  } else {
    fs.writeFileSync(dbPath, emptyDb);
  }
  return dbPath;
}

// Raw burst writers never use the kernel queue. Open the migrated schema
// with automatic checkpoints off. Queue and server tests use openKernelDb.
function openBurstWriter(dbPath: string) {
  const db = new DatabaseSync(seededDbPath(dbPath), { timeout: 5000 });
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;
           PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON; PRAGMA recursive_triggers=ON;`);
  return db;
}

function walSizeBytes(dbPath: string): number {
  try {
    return fs.statSync(`${dbPath}-wal`).size;
  } catch {
    return 0;
  }
}

function writeBurst(db: DatabaseSync, rows: number, payloadBytes = 4096): void {
  const payload = 'x'.repeat(payloadBytes);
  const now = Date.now();
  const stmt = db.prepare(
    `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta)
     VALUES (?, 'root', 'system', 'note', ?, ?, ?)`,
  );
  db.exec('BEGIN IMMEDIATE');
  try {
    for (let i = 0; i < rows; i += 1) {
      stmt.run(
        `note-${now}-${i}-${Math.random().toString(36).slice(2, 8)}`,
        `topic-${i}`,
        now,
        JSON.stringify({ systemPin: true, scope: 'global', topic: `topic-${i}`, content: payload }),
      );
    }
    db.exec('COMMIT');
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // ignore rollback errors
    }
    throw err;
  }
}

// Each test owns its database and worker. Advance only that worker's
// timers, leaving SQLite, IPC and the server's commit queue on real time.
function checkpointClock(cp: WalCheckpointer, intervalMs: number) {
  let pending: { fire: () => void; delay: number } | undefined;
  cp.setTimer = (fire, delay) => {
    pending = { fire, delay };
    return () => { pending = undefined; };
  };
  async function fireAfter(delay: number) {
    assert.ok(await waitFor(() => pending?.delay === delay, 3000, 1),
      `expected checkpoint timer at ${delay}ms, got ${pending?.delay}`);
    const tick = pending!;
    pending = undefined;
    tick.fire();
  }
  return {
    async enterIdle(maxDelay: number) {
      await fireAfter(intervalMs);
      await fireAfter(intervalMs);
      assert.equal(cp.getStats().runs, 1);
      const initial = cp.getStats().runs;
      for (let delay = intervalMs * 2; delay < maxDelay; delay *= 2) await fireAfter(delay);
      assert.ok(await waitFor(() => pending?.delay === maxDelay, 3000, 1), 'expected deep idle timer');
      return initial;
    },
    wake: () => fireAfter(intervalMs),
  };
}

describe('WalCheckpointer adaptive WAL truncation', { concurrency: true }, () => {
  it('sets the 64 MiB journal size limit and truncates WAL on clean KernelDb close', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-wal-limit-'));
    const dbPath = path.join(dir, 'state.db');
    const db = openKernelDb(dbPath, { walAutoCheckpoint: 0 });
    try {
      const limit = Number((db.raw.prepare('PRAGMA journal_size_limit').get() as { journal_size_limit?: unknown })?.journal_size_limit);
      assert.equal(limit, 64 * 1024 * 1024);
      db.raw.exec(`BEGIN IMMEDIATE;
        INSERT INTO kernel_meta (key, val, updated_at) VALUES ('wal_limit_test', 'x', ${Date.now()});
        COMMIT;`);
    } finally {
      db.close();
    }
    assert.equal(walSizeBytes(dbPath), 0, 'clean close should truncate an unpinned WAL');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('truncates .db-wal back to 0 after burst writes exceed threshold', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-wal-trunc-'));
    const dbPath = path.join(dir, 'state.db');
    const db = openBurstWriter(dbPath);
    const checkpointer = new WalCheckpointer(dbPath, {
      intervalMs: 8,
      truncateThresholdBytes: 128 * 1024,
      truncateThresholdFrames: 2000,
      idleTicksForTruncate: 100,
    });

    try {
      writeBurst(db, 120, 4096);
      const beforeWal = walSizeBytes(dbPath);
      assert.ok(beforeWal > 256 * 1024, `expected WAL > 256 KiB before checkpoint, got ${beforeWal}`);

      checkpointer.start();
      const truncated = await waitFor(
        () => walSizeBytes(dbPath) === 0 && checkpointer.getStats().truncateSucceeded >= 1,
        5000,
      );
      const afterWal = walSizeBytes(dbPath);
      const stats = checkpointer.getStats();

      assert.equal(truncated, true, `expected WAL to truncate to 0, still ${afterWal} bytes`);
      assert.equal(afterWal, 0);
      assert.ok(stats.truncateRuns >= 1, `expected truncateRuns >= 1, got ${stats.truncateRuns}`);
      assert.ok(
        stats.truncateSucceeded >= 1,
        `expected truncateSucceeded >= 1, got ${stats.truncateSucceeded}`,
      );
      assert.equal(stats.lastWalBytes, 0);
      assert.equal(stats.errors, 0);
    } finally {
      await checkpointer.stop();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('handles concurrent RO reader safely without throwing or blocking writers, then truncates once reader releases', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-wal-ro-'));
    const dbPath = path.join(dir, 'state.db');
    const db = openBurstWriter(dbPath);
    const ro = openReadOnlyDb(dbPath);
    const checkpointer = new WalCheckpointer(dbPath, {
      intervalMs: 8,
      truncateThresholdBytes: 64 * 1024,
      truncateThresholdFrames: 2000,
      idleTicksForTruncate: 100,
    });

    let roOpen = true;
    let roInTx = false;
    try {
      // Pin an older snapshot before burst writes so TRUNCATE must see busy > 0.
      ro.exec('BEGIN');
      roInTx = true;
      ro.prepare('SELECT count(*) AS c FROM messages_meta').get();

      writeBurst(db, 80, 4096);
      const beforeWal = walSizeBytes(dbPath);
      assert.ok(beforeWal > 128 * 1024, `expected WAL > 128 KiB, got ${beforeWal}`);

      checkpointer.start();
      const sawBusy = await waitFor(() => checkpointer.getStats().truncateBusy >= 1, 5000);
      assert.equal(sawBusy, true, 'expected TRUNCATE to record truncateBusy >= 1 while RO reader holds snapshot');

      // Ensure active writers are NOT blocked while TRUNCATE is repeatedly encountering busy.
      const writeStart = Date.now();
      for (let i = 0; i < 10; i += 1) {
        writeBurst(db, 2, 1024);
      }
      const writeElapsedMs = Date.now() - writeStart;
      assert.ok(
        writeElapsedMs < 1500,
        `expected writes to remain unblocked while RO reader pins WAL, took ${writeElapsedMs}ms`,
      );

      const midStats = checkpointer.getStats();
      assert.equal(midStats.errors, 0, 'expected 0 errors when TRUNCATE is busy');
      assert.ok(walSizeBytes(dbPath) > 0, 'expected WAL to remain non-empty while RO reader pins snapshot');

      // Release RO reader snapshot; next eligible tick should truncate WAL to 0.
      ro.exec('COMMIT');
      roInTx = false;
      ro.close();
      roOpen = false;

      const truncated = await waitFor(
        () => walSizeBytes(dbPath) === 0 && checkpointer.getStats().truncateSucceeded >= 1,
        5000,
      );
      const afterWal = walSizeBytes(dbPath);
      const endStats = checkpointer.getStats();

      assert.equal(truncated, true, `expected WAL to truncate to 0 after RO release, got ${afterWal}`);
      assert.equal(afterWal, 0);
      assert.ok(endStats.truncateSucceeded >= 1, `expected truncateSucceeded >= 1, got ${endStats.truncateSucceeded}`);
      assert.equal(endStats.lastWalBytes, 0);
      assert.equal(endStats.errors, 0);
    } finally {
      await checkpointer.stop();
      if (roOpen) {
        if (roInTx) {
          try {
            ro.exec('COMMIT');
          } catch {
            // ignore
          }
        }
        try {
          ro.close();
        } catch {
          // ignore
        }
      }
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('escalates to TRUNCATE after an idle window even when WAL is below size threshold', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-wal-idle-'));
    const dbPath = path.join(dir, 'state.db');
    const db = openBurstWriter(dbPath);
    const checkpointer = new WalCheckpointer(dbPath, {
      intervalMs: 8,
      // Default 8 MiB / 2000 frames thresholds are NOT exceeded by this small write.
      idleTicksForTruncate: 3,
    });

    try {
      writeBurst(db, 10, 4096);
      const beforeWal = walSizeBytes(dbPath);
      assert.ok(beforeWal > 0 && beforeWal < 8 * 1024 * 1024, `expected small non-zero WAL, got ${beforeWal}`);

      checkpointer.start();
      const truncated = await waitFor(
        () => walSizeBytes(dbPath) === 0 && checkpointer.getStats().truncateSucceeded >= 1,
        5000,
      );
      const stats = checkpointer.getStats();

      assert.equal(truncated, true, `expected idle-window TRUNCATE to reclaim WAL, still ${walSizeBytes(dbPath)} bytes`);
      assert.equal(walSizeBytes(dbPath), 0);
      assert.ok(stats.truncateSucceeded >= 1);
      assert.equal(stats.errors, 0);
    } finally {
      await checkpointer.stop();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('handles idempotent start/stop and :memory: cleanly without hanging', async () => {
    const mem = new WalCheckpointer(':memory:', { intervalMs: 20 });
    mem.start();
    await mem.stop();
    await mem.stop();
    assert.equal(mem.getStats().runs, 0);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-wal-stop-'));
    const dbPath = path.join(dir, 'state.db');
    const db = openBurstWriter(dbPath);
    const cp = new WalCheckpointer(dbPath, { intervalMs: 8 });
    try {
      cp.start();
      cp.start();
      assert.ok(await waitFor(() => cp.getStats().runs >= 1, 3000));
      await Promise.all([cp.stop(), cp.stop()]);
    } finally {
      await cp.stop();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('skips PRAGMA wal_checkpoint(PASSIVE) and backs off when WAL is 0 bytes, then resumes immediately on new writes', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-wal-idle-backoff-'));
    const dbPath = path.join(dir, 'state.db');
    const db = openBurstWriter(dbPath);
    const cp = new WalCheckpointer(dbPath, {
      intervalMs: 30,
      idleMaxIntervalMs: 1000,
      truncateThresholdBytes: 64 * 1024,
      idleTicksForTruncate: 2,
    });

    const clock = checkpointClock(cp, 30);
    try {
      // Truncate any initial schema WAL so the DB starts with 0-byte WAL.
      db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
      assert.equal(walSizeBytes(dbPath), 0);

      cp.start();
      const runsAfterInitial = await clock.enterIdle(480);
      assert.equal(
        cp.getStats().runs,
        runsAfterInitial,
        `expected 0 additional PASSIVE runs while WAL is 0 bytes, got ${cp.getStats().runs - runsAfterInitial}`,
      );

      // Write new data + notifyWrite() -> worker must wake immediately and truncate WAL back to 0.
      writeBurst(db, 60, 4096);
      assert.ok(walSizeBytes(dbPath) > 64 * 1024);
      const wakeStart = Date.now();
      cp.notifyWrite();

      await clock.wake();
      const resumed = await waitFor(
        () => walSizeBytes(dbPath) === 0 && cp.getStats().truncateSucceeded >= 1,
        3000, 1,
      );
      const wakeElapsedMs = Date.now() - wakeStart;
      assert.equal(resumed, true, 'expected checkpointer to resume and truncate WAL after new writes');
      assert.ok(
        wakeElapsedMs < 500,
        `expected immediate resume (<500ms, well below 1000ms idleMaxIntervalMs), took ${wakeElapsedMs}ms`,
      );
      assert.equal(cp.getStats().errors, 0);
    } finally {
      await cp.stop();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('automatically wakes idle WalCheckpointer on GroupCommitQueue burst writes without manual notifyWrite', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-wal-auto-wake-'));
    const dbPath = path.join(dir, 'state.db');
    const db = openKernelDb(seededDbPath(dbPath), { walAutoCheckpoint: 0 });
    const queue = new GroupCommitQueue(db, { windowMs: 2, maxBatchSize: 32 });
    const cp = new WalCheckpointer(dbPath, {
      intervalMs: 40,
      idleMaxIntervalMs: 10_000,
      truncateThresholdBytes: 64 * 1024,
      idleTicksForTruncate: 2,
    });

    const clock = checkpointClock(cp, 40);
    try {
      db.checkpoint('TRUNCATE');
      assert.equal(walSizeBytes(dbPath), 0);

      cp.start();
      const runsAfterInitial = await clock.enterIdle(1280);
      assert.equal(
        cp.getStats().runs,
        runsAfterInitial,
        `expected 0 additional PASSIVE runs while idle, got ${cp.getStats().runs - runsAfterInitial}`,
      );

      // Burst 30 concurrent writes through GroupCommitQueue without calling cp.notifyWrite() manually.
      const payload = 'w'.repeat(4096);
      const now = Date.now();
      const wakeStart = Date.now();
      await Promise.all(
        Array.from({ length: 30 }, (_, i) =>
          queue.enqueue((kdb) => {
            kdb.raw
              .prepare(
                `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta)
                 VALUES (?, 'root', 'system', 'note', ?, ?, ?)`,
              )
              .run(
                `note-burst-${now}-${i}`,
                `topic-${i}`,
                now,
                JSON.stringify({ systemPin: true, scope: 'global', topic: `topic-${i}`, content: payload }),
              );
          }),
        ),
      );
      assert.ok(walSizeBytes(dbPath) > 64 * 1024, 'expected burst writes to grow WAL above truncate threshold');

      await clock.wake();
      const resumed = await waitFor(
        () =>
          walSizeBytes(dbPath) === 0 &&
          cp.getStats().runs > runsAfterInitial &&
          cp.getStats().truncateSucceeded >= 1,
        3000, 1,
      );
      const wakeElapsedMs = Date.now() - wakeStart;

      assert.equal(resumed, true, 'expected checkpointer to auto-wake and truncate WAL after GroupCommitQueue burst');
      assert.ok(
        wakeElapsedMs < 500,
        `expected prompt auto-wake (<500ms, well below backoff timer), took ${wakeElapsedMs}ms`,
      );
      assert.equal(cp.getStats().errors, 0);
    } finally {
      await queue.close();
      await cp.stop();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('wakes KernelServer checkpointer on production queue writes after idle backoff', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-wal-server-wake-'));
    const dbPath = path.join(dir, 'state.db');
    const socketPath = path.join(dir, 'kernel.sock');
    const db = openKernelDb(seededDbPath(dbPath), { walAutoCheckpoint: 0 });
    db.checkpoint('TRUNCATE');

    const server = new KernelServer(db, {
      socketPath,
      groupCommitMs: 2,
      walCheckpointIntervalMs: 50,
      walTruncateThresholdBytes: 64 * 1024,
      walIdleTicksForTruncate: 2,
      disableTimers: true,
    });

    const clock = checkpointClock(server.checkpointer, 50);
    try {
      await server.start();
      // Server startup may commit recovery/meta writes; ensure WAL is drained to 0 so checkpointer enters idle backoff.
      db.checkpoint('TRUNCATE');
      const runsAfterInitial = await clock.enterIdle(1500);
      assert.equal(
        server.checkpointer.getStats().runs,
        runsAfterInitial,
        `expected KernelServer checkpointer to stay idle while WAL is empty`,
      );

      const payload = 's'.repeat(4096);
      const now = Date.now();
      const wakeStart = Date.now();
      await Promise.all(
        Array.from({ length: 30 }, (_, i) =>
          server.queue.enqueue((kdb) => {
            kdb.raw
              .prepare(
                `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta)
                 VALUES (?, 'root', 'system', 'note', ?, ?, ?)`,
              )
              .run(
                `note-srv-burst-${now}-${i}`,
                `topic-${i}`,
                now,
                JSON.stringify({ systemPin: true, scope: 'global', topic: `topic-${i}`, content: payload }),
              );
          }),
        ),
      );

      await clock.wake();
      const resumed = await waitFor(
        () =>
          walSizeBytes(dbPath) === 0 &&
          server.checkpointer.getStats().runs > runsAfterInitial &&
          server.checkpointer.getStats().truncateSucceeded >= 1,
        3000, 1,
      );
      const wakeElapsedMs = Date.now() - wakeStart;

      assert.equal(resumed, true, 'expected KernelServer checkpointer to auto-wake and truncate WAL');
      assert.ok(
        wakeElapsedMs < 600,
        `expected KernelServer checkpointer to wake promptly (<600ms, well below 1500ms backoff), took ${wakeElapsedMs}ms`,
      );
      assert.equal(server.checkpointer.getStats().errors, 0);
    } finally {
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, it } from 'node:test';
import { BoundaryClient } from '../../runner/src/boundary-client.ts';
import {
  inspectUnconfirmedSpendLedger,
  recordUnconfirmedSpendLedger,
  replayUnconfirmedSpendLedger,
} from '../../runner/src/unconfirmed-spend-ledger.ts';
import { getWorkspaceBudgetInFlightCents } from '../../store/src/index.ts';
import { createTempEnv, seedRootActor, startTestKernel } from './helpers.ts';

function readDbEpoch(db: { prepare: (sql: string) => { get: () => unknown } }): string {
  const row = db.prepare("SELECT val FROM kernel_meta WHERE key = 'db_epoch'").get() as { val?: unknown } | undefined;
  assert.equal(typeof row?.val, 'string');
  return row!.val as string;
}

describe('workspace budget release authorization and unconfirmed spend epoch isolation', () => {
  it('rejects a cross-UDS release while preserving the in-flight cap', async () => {
    const kernel = await startTestKernel({
      connectClient: false,
      seed: (db) => seedRootActor(db, 'victim'),
    });
    const clientA = new BoundaryClient(kernel.sockPath);
    const clientB = new BoundaryClient(kernel.sockPath);
    await Promise.all([clientA.connect(), clientB.connect()]);
    try {
      const limits = { dailyBudgetCents: 25, monthlyBudgetCents: null };
      const reserved = await clientA.request<{
        ok: boolean;
        reservedCents?: number;
      }>({
        op: 'workspace_budget.reserve',
        actorId: 'victim',
        turnId: 't',
        ...limits,
      });
      assert.equal(reserved.ok, true);
      assert.equal(reserved.reservedCents, 25);

      assert.deepEqual(
        await clientB.request({ op: 'workspace_budget.release', actorId: 'victim', turnId: 't' }),
        { released: false },
      );
      assert.equal(getWorkspaceBudgetInFlightCents(kernel.db.raw), 25);

      const blocked = await clientB.request<{ ok: boolean; inFlightCents?: number }>({
        op: 'workspace_budget.reserve',
        actorId: 'attacker',
        turnId: 'x',
        ...limits,
      });
      assert.equal(blocked.ok, false);
      assert.equal(blocked.inFlightCents, 25);
      assert.equal(getWorkspaceBudgetInFlightCents(kernel.db.raw), 25);

      assert.deepEqual(
        await clientA.request({ op: 'workspace_budget.release', actorId: 'victim', turnId: 't' }),
        { released: true },
      );
      assert.equal(getWorkspaceBudgetInFlightCents(kernel.db.raw), 0);

      // Once turn.acquire claims the row, the original hand-off release is fenced
      // by lease_epoch even when it comes from the issuing connection.
      const pending = await clientA.request<{ ok: boolean }>({
        op: 'workspace_budget.reserve',
        actorId: 'victim',
        turnId: 'claimed',
        ...limits,
      });
      assert.equal(pending.ok, true);
      const lease = await clientA.request<{ ok: boolean; leaseEpoch?: number }>({
        op: 'turn.acquire',
        actorId: 'victim',
        turnId: 'claimed',
      });
      assert.equal(lease.ok, true);
      assert.deepEqual(
        await clientA.request({ op: 'workspace_budget.release', actorId: 'victim', turnId: 'claimed' }),
        { released: false },
      );
      assert.equal(getWorkspaceBudgetInFlightCents(kernel.db.raw), 25);
    } finally {
      await Promise.all([clientA.close(), clientB.close()]);
      await kernel.cleanup();
    }
  });

  it('isolates unconfirmed spend by db_epoch and settles deleted workers through tombstones', async (t) => {
    const env = createTempEnv('leaf-unconfirmed-spend-');
    t.after(() => fs.rmSync(env.dir, { recursive: true, force: true }));

    const kernel = await startTestKernel({
      dir: env.dir,
      seed: (db) => {
        seedRootActor(db, 'root', { workDir: env.dir, budgetCents: 10_000 });
      },
    });
    // Stop the kernel before removing its temporary socket directory. Leaving
    // the watchdog alive while the test directory is deleted turns an assertion
    // failure into a second, misleading socket_inode_mismatch event and keeps
    // the node:test process open.
    t.after(kernel.cleanup);
    const boundary = new BoundaryClient(env.sockPath);
    await boundary.connect();
    t.after(async () => boundary.close());

    const epochBefore = readDbEpoch(kernel.db.raw);
    const oldRecord = recordUnconfirmedSpendLedger(env.dbPath, {
      source: 'api',
      actorId: 'root',
      sessionId: 'epoch-session',
      turnId: 'epoch-turn',
      totalCostCents: 888,
      spendItems: [{ accountingId: 'acct-old-workspace-888', kind: 'main', costCents: 888 }],
      error: 'simulated-disconnect-before-reset',
    });
    assert.equal(oldRecord.persisted, true, oldRecord.error);
    const persistedOld = JSON.parse(fs.readFileSync(oldRecord.filePath, 'utf8')) as { dbEpoch?: string };
    assert.equal(persistedOld.dbEpoch, epochBefore);

    await kernel.client.request({ op: 'history.reset', target: { workspace: env.dbPath, confirm: true } });
    const epochAfter = readDbEpoch(kernel.db.raw);
    assert.notEqual(epochAfter, epochBefore);
    assert.equal(kernel.db.raw.prepare('SELECT count(*) AS n FROM api_spend').get()?.n, 0);

    const resetReplay = await replayUnconfirmedSpendLedger(boundary, env.dbPath);
    assert.equal(resetReplay.settled, 0);
    assert.equal(resetReplay.quarantined, 0);
    assert.equal(resetReplay.remaining, 0);
    assert.equal(kernel.db.raw.prepare('SELECT count(*) AS n FROM api_spend').get()?.n, 0);
    assert.equal(inspectUnconfirmedSpendLedger(env.dbPath).entries.length, 0);

    // Create and immediately reap a worker in the new epoch. Its normal
    // terminal-delete trigger preserves a current-epoch spend tombstone. A late
    // API charge must settle into both the global API ledger and that tombstone
    // instead of being quarantined.
    kernel.db.raw
      .prepare(
        `INSERT INTO actors (id, kind, name, parent_id, status, work_dir, budget_cents, spent_cents, updated_at)
         VALUES ('worker-reaped', 'worker', 'worker-reaped', 'root', 'idle', ?, 10000, 0, ?)`,
      )
      .run(env.dir, Date.now());
    kernel.db.raw.prepare('DELETE FROM actors WHERE id = ?').run('worker-reaped');
    assert.equal(
      kernel.db.raw.prepare('SELECT spent_cents FROM actor_spend_tombstones WHERE actor_id = ?').get('worker-reaped')
        ?.spent_cents,
      0,
    );
    const lateRecord = recordUnconfirmedSpendLedger(env.dbPath, {
      source: 'api',
      actorId: 'worker-reaped',
      sessionId: 'worker-session',
      turnId: 'worker-turn',
      leaseEpoch: 1,
      totalCostCents: 350,
      spendItems: [{ accountingId: 'acct-reaped-worker-350', kind: 'main', costCents: 350 }],
      error: 'worker-reaped-before-replay',
    });
    assert.equal(lateRecord.persisted, true, lateRecord.error);

    const tombstoneReplay = await replayUnconfirmedSpendLedger(boundary, env.dbPath);
    assert.equal(tombstoneReplay.settled, 1);
    assert.equal(tombstoneReplay.quarantined, 0);
    assert.equal(tombstoneReplay.remaining, 0);
    assert.equal(
      kernel.db.raw
        .prepare('SELECT coalesce(sum(cost_cents), 0) AS total FROM api_spend WHERE actor_id = ?')
        .get('worker-reaped')?.total,
      350,
    );
    assert.equal(
      kernel.db.raw.prepare('SELECT spent_cents FROM actor_spend_tombstones WHERE actor_id = ?').get('worker-reaped')
        ?.spent_cents,
      350,
    );
  });
});

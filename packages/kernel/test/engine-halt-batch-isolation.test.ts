import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  KernelClient,
  KernelServer,
  actorEngineCandidates,
  openKernelDb,
  type GroupCommitTx,
} from '../src/index.ts';

async function withIsolatedKernel<T>(
  opts: { groupCommitMs?: number },
  fn: (ctx: {
    db: ReturnType<typeof openKernelDb>;
    server: KernelServer;
    socketPath: string;
  }) => Promise<T>,
): Promise<T> {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'leaf-i5436-'));
  const dbPath = path.join(tmpDir, 'state.db');
  const socketPath = path.join(tmpDir, 'k.sock');
  const tracesDir = path.join(tmpDir, 'traces');
  await fs.mkdir(tracesDir, { recursive: true });
  const db = openKernelDb(dbPath);
  const server = new KernelServer(db, {
    socketPath,
    tracesDir,
    ...(opts.groupCommitMs !== undefined ? { groupCommitMs: opts.groupCommitMs } : {}),
  });
  await server.start();
  try {
    return await fn({ db, server, socketPath });
  } finally {
    await server.close().catch(() => {});
    db.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
}

describe('EngineHealthStore channel isolation and same-batch staged halt/reset atomicity', () => {
  it('excludes api:* candidates from CLI actorEngineCandidates and isolates api:anthropic / api:claude halts from delegate:claude', async () => {
    for (const cliSpec of [
      'pool:claude',
      'delegate:claude',
      'delegate:claude/claude-opus-4-6',
      'claude/claude-opus-4-6',
      'claude-cli/claude-opus-4-6',
      'claude-code/claude-opus-4-6',
      'oar-claude/claude-opus-4-6',
    ]) {
      const cands = actorEngineCandidates(cliSpec, null);
      assert.ok(cands.includes('pool:claude'), cliSpec);
      assert.ok(
        !cands.some((c) => c.startsWith('api:')),
        `${cliSpec} must not leak api:* candidates: ${JSON.stringify(cands)}`,
      );
    }

    await withIsolatedKernel({}, async ({ socketPath }) => {
      const client = new KernelClient(socketPath);
      await client.connect();
      try {
        await client.request({
          op: 'actor.upsert',
          actor: {
            id: 'w-del-claude',
            kind: 'worker',
            model: 'delegate:claude/claude-opus-4-6',
            name: 'w-del-claude',
            status: 'idle',
          },
        });
        await client.request({
          op: 'engine.halt',
          engine: 'api:anthropic',
          reason: 'anthropic_api_403',
        });
        const acq = await client.request<{ ok: boolean; leaseEpoch?: number }>({
          op: 'turn.acquire',
          actorId: 'w-del-claude',
          turnId: 't-cli-ok',
        });
        assert.equal(acq.ok, true, 'api:anthropic halt must not block delegate:claude CLI turn');
        await client.request({
          op: 'turn.release',
          actorId: 'w-del-claude',
          turnId: 't-cli-ok',
          leaseEpoch: acq.leaseEpoch,
        });
      } finally {
        await client.close();
      }
    });
  });

  it('rejects same-GroupCommit-batch turn.acquire immediately after engine.halt under both 40ms and default windows', async () => {
    for (const groupCommitMs of [40, undefined]) {
      await withIsolatedKernel({ groupCommitMs }, async ({ server, socketPath }) => {
        const c = new KernelClient(socketPath);
        await c.connect();
        try {
          for (const id of ['w1', 'w2']) {
            await c.request({
              op: 'actor.upsert',
              actor: {
                id,
                kind: 'worker',
                model: 'delegate:claude/claude-opus-4-6',
                name: id,
                status: 'idle',
              },
            });
          }
          const events: string[] = [];
          c.onNotify((n) => {
            if (n.event === 'interrupt' && typeof n.actorId === 'string') {
              events.push(n.actorId);
            }
          });

          const [h, a] = await Promise.all([
            c.request<{ state: string; siblingActorIds: string[] }>({
              op: 'engine.halt',
              engine: 'pool:claude',
              reason: 'account_fatal',
            }),
            c.request<{ ok: boolean; reason?: string; code?: string; leaseEpoch?: number }>({
              op: 'turn.acquire',
              actorId: 'w1',
              turnId: 't1',
            }),
          ]);
          const later = await c.request<{ ok: boolean; reason?: string }>({
            op: 'turn.acquire',
            actorId: 'w2',
            turnId: 't2',
          });
          const status = await c.request<{ state: string }>({
            op: 'engine.status',
            engine: 'delegate:claude',
          });

          assert.equal(h.state, 'halted_fatal');
          assert.equal(a.ok, false, `w1 must be rejected in same batch (groupCommitMs=${String(groupCommitMs)})`);
          assert.equal(a.reason, 'engine_halted_fatal');
          assert.equal(a.code, 'ENGINE_HALTED_FATAL');
          assert.equal(a.leaseEpoch, undefined);
          assert.equal(later.ok, false);
          assert.equal(later.reason, 'engine_halted_fatal');
          assert.equal(status.state, 'halted_fatal');
          assert.equal(events.length, 0);
          assert.ok(server.scheduler.getMetrics().haltedEngines.includes('pool:claude'));
        } finally {
          await c.close();
        }
      });
    }
  });

  it('rolls back intra-transaction staged halts and staged resets cleanly when a batch or SQLite tx aborts', async () => {
    await withIsolatedKernel({ groupCommitMs: 40 }, async ({ db, server, socketPath }) => {
      const c = new KernelClient(socketPath);
      await c.connect();
      try {
        await c.request({
          op: 'actor.upsert',
          actor: {
            id: 'w1',
            kind: 'worker',
            model: 'delegate:claude/claude-opus-4-6',
            name: 'w1',
            status: 'idle',
          },
        });

        // 1. GroupCommitQueue batch abort via SQLite infra error (SQLITE_FULL):
        //    Op 0 stages haltEngine('pool:claude'), Op 1 throws SQLITE_FULL so the whole batch rolls back without fallback retry.
        const [haltSettled, acquireInAbortedBatch, infraAbortSettled] = await Promise.allSettled([
          server.queue.enqueue((_kdb, tx) => {
            const res = server.scheduler.haltEngine(
              { engine: 'pool:claude', reason: 'staged_before_abort', now: 10_000 },
              tx,
            );
            // Intra-tx visibility BEFORE rollback:
            assert.equal(server.scheduler.engineHealth.findHaltedForEngine('delegate:claude')?.state, 'halted_fatal');
            assert.ok(server.scheduler.engineHealth.listHaltedEngines().includes('pool:claude'));
            return res;
          }),
          server.queue.enqueue(() =>
            server.scheduler.tryAcquireTurn('w1', 't-blocked-intra-tx', 'conn:test', 10_001),
          ),
          server.queue.enqueue(() => {
            const fullErr = new Error('database or disk is full') as Error & { code: string; errcode: number };
            fullErr.code = 'SQLITE_FULL';
            fullErr.errcode = 13;
            throw fullErr;
          }),
        ]);

        assert.equal(haltSettled.status, 'rejected');
        assert.equal(acquireInAbortedBatch.status, 'rejected');
        assert.equal(infraAbortSettled.status, 'rejected');

        // Staged halt MUST have rolled back cleanly — both cache and SQLite are healthy
        assert.equal(server.scheduler.engineHealth.findHaltedForEngine('pool:claude'), null);
        assert.equal(server.scheduler.engineHealth.findHaltedForEngine('delegate:claude'), null);
        assert.equal(server.scheduler.engineHealth.findHaltedForModel('delegate:claude/claude-opus-4-6'), null);
        assert.deepEqual(server.scheduler.engineHealth.listHaltedEngines(), []);
        assert.equal(server.scheduler.engineHealth.getStatus('pool:claude').state, 'healthy');

        // Subsequent turn.acquire on w1 succeeds cleanly
        const acqAfterRollback = await c.request<{ ok: boolean; leaseEpoch?: number }>({
          op: 'turn.acquire',
          actorId: 'w1',
          turnId: 't-after-rollback',
        });
        assert.equal(acqAfterRollback.ok, true);
        await c.request({
          op: 'turn.release',
          actorId: 'w1',
          turnId: 't-after-rollback',
          leaseEpoch: acqAfterRollback.leaseEpoch,
        });

        // 2. Direct db.inTransaction rollback WITHOUT tx.onRollback hook (only onCommit) — both outside tx and in next tx
        const unhookedTx: GroupCommitTx = { onCommit: () => {} };
        assert.throws(() => {
          db.inTransaction(() => {
            server.scheduler.haltEngine(
              { engine: 'pool:claude', reason: 'unhooked_abort', now: 20_000 },
              unhookedTx,
            );
            assert.equal(server.scheduler.engineHealth.findHaltedForEngine('pool:claude')?.state, 'halted_fatal');
            throw new Error('abort_unhooked_halt');
          });
        }, /abort_unhooked_halt/);

        // Immediately start a new db.inTransaction before any non-tx read to verify reconciliation inside next tx too
        db.inTransaction(() => {
          assert.equal(server.scheduler.engineHealth.findHaltedForEngine('pool:claude'), null);
          assert.deepEqual(server.scheduler.engineHealth.listHaltedEngines(), []);
        });

        // 3. Commit a real halt, then verify intra-tx staged reset visibility AND rollback restoration
        await c.request({ op: 'engine.halt', engine: 'pool:claude', reason: 'committed_halt' });
        assert.equal(server.scheduler.engineHealth.findHaltedForEngine('delegate:claude')?.state, 'halted_fatal');

        const [resetSettled, infraAbortReset] = await Promise.allSettled([
          server.queue.enqueue((_kdb, tx) => {
            const res = server.scheduler.resetEngine('delegate:claude', 30_000, tx);
            // Intra-tx visibility of staged reset:
            assert.equal(server.scheduler.engineHealth.findHaltedForEngine('pool:claude'), null);
            return res;
          }),
          server.queue.enqueue(() => {
            const fullErr = new Error('database or disk is full') as Error & { code: string; errcode: number };
            fullErr.code = 'SQLITE_FULL';
            fullErr.errcode = 13;
            throw fullErr;
          }),
        ]);
        assert.equal(resetSettled.status, 'rejected');
        assert.equal(infraAbortReset.status, 'rejected');

        // Committed halt MUST still be intact after rolled-back reset
        assert.equal(server.scheduler.engineHealth.findHaltedForEngine('pool:claude')?.state, 'halted_fatal');
        assert.equal(server.scheduler.engineHealth.findHaltedForEngine('delegate:claude')?.state, 'halted_fatal');
        const stillBlocked = await c.request<{ ok: boolean; reason?: string }>({
          op: 'turn.acquire',
          actorId: 'w1',
          turnId: 't-still-blocked',
        });
        assert.equal(stillBlocked.ok, false);
        assert.equal(stillBlocked.reason, 'engine_halted_fatal');
      } finally {
        await c.close();
      }
    });
  });
});

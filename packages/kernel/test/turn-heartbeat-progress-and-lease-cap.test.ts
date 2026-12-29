import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import { KernelClient, KernelServer, openKernelDb, TurnScheduler } from '../src/index.ts';
import { makeTmpDir } from './helpers.ts';

describe('Kernel turn.heartbeat progress gating and no-progress lease cap', () => {
  it('does not reset lastHeartbeatAt on progressObserved=false keepalives and refuses renewal past remoteNoProgressLeaseCapMs, while progressObserved=true keeps progressing turns alive', () => {
    const dir = makeTmpDir('leaf-hb-cap-');
    const db = openKernelDb(path.join(dir, 'state.db'));
    let now = 1_700_000_000_000;
    const scheduler = new TurnScheduler(db, {
      defaultTurnLeaseTtlMs: 30 * 60_000,
      remoteNoProgressLeaseCapMs: 20 * 60_000,
    });
    try {
      db.raw
        .prepare(`INSERT INTO actors (id, kind, name, status, updated_at) VALUES (?, 'worker', ?, 'idle', ?)`)
        .run('worker-stalled', 'Stalled', now);
      db.raw
        .prepare(`INSERT INTO actors (id, kind, name, status, updated_at) VALUES (?, 'worker', ?, 'idle', ?)`)
        .run('worker-active', 'Active', now);

      const stalledAcq = scheduler.tryAcquireTurn('worker-stalled', 'turn-stalled', 'conn-1', now);
      assert.equal(stalledAcq.ok, true);
      const stalledEpoch = stalledAcq.leaseEpoch!;
      const activeAcq = scheduler.tryAcquireTurn('worker-active', 'turn-active', 'conn-1', now);
      assert.equal(activeAcq.ok, true);
      const activeEpoch = activeAcq.leaseEpoch!;

      const initialHeartbeatAt = scheduler.getActiveTurn('worker-stalled')!.lastHeartbeatAt;
      const initialProgressAt = scheduler.getActiveTurn('worker-stalled')!.lastProgressAt;
      assert.equal(initialHeartbeatAt, now);
      assert.equal(initialProgressAt, now);

      // 1. Bare keepalive (progressObserved=false) within the 20m cap verifies ownership
      //    WITHOUT resetting lastHeartbeatAt or lastProgressAt.
      now += 10 * 60_000;
      const keepaliveWithinCap = scheduler.heartbeatTurn('worker-stalled', 'turn-stalled', stalledEpoch, {
        now,
        progressObserved: false,
      });
      assert.equal(keepaliveWithinCap.ok, true);
      assert.equal(scheduler.getActiveTurn('worker-stalled')!.lastHeartbeatAt, initialHeartbeatAt);
      assert.equal(scheduler.getActiveTurn('worker-stalled')!.lastProgressAt, initialProgressAt);

      // Negative control: progressObserved=true advances both lastHeartbeatAt and lastProgressAt.
      const progressHb = scheduler.heartbeatTurn('worker-active', 'turn-active', activeEpoch, {
        now,
        progressObserved: true,
      });
      assert.equal(progressHb.ok, true);
      assert.equal(scheduler.getActiveTurn('worker-active')!.lastHeartbeatAt, now);
      assert.equal(scheduler.getActiveTurn('worker-active')!.lastProgressAt, now);

      // 2. At 20m with zero progress, progressObserved=false MUST refuse renewal.
      now += 10 * 60_000;
      const expiredKeepalive = scheduler.heartbeatTurn('worker-stalled', 'turn-stalled', stalledEpoch, {
        now,
        progressObserved: false,
      });
      assert.equal(expiredKeepalive.ok, false);
      assert.equal(expiredKeepalive.reason, 'lease_expired');

      // Meanwhile, the genuinely progressing turn (last progress 10m ago) still succeeds
      // even on a bare keepalive and stays alive well past 20m total wall time when progress continues.
      const activeKeepalive = scheduler.heartbeatTurn('worker-active', 'turn-active', activeEpoch, {
        now,
        progressObserved: false,
      });
      assert.equal(activeKeepalive.ok, true);

      now += 5 * 60_000; // 25m total wall time, 15m since last progress (< 20m cap) -> real progress renews past 20m wall time
      const recoveredProgress = scheduler.heartbeatTurn('worker-active', 'turn-active', activeEpoch, {
        now,
        progressObserved: true,
      });
      assert.equal(recoveredProgress.ok, true);
      assert.equal(scheduler.getActiveTurn('worker-active')!.lastProgressAt, now);

      // Once 20m passes after that progress with zero further progress, bare keepalive refuses renewal.
      now += 20 * 60_000;
      assert.equal(
        scheduler.heartbeatTurn('worker-active', 'turn-active', activeEpoch, { now, progressObserved: false }).ok,
        false,
      );
    } finally {
      db.close();
    }
  });

  it('propagates progressObserved over Kernel RPC turn.heartbeat without regressing default local heartbeats', async () => {
    const dir = makeTmpDir('leaf-hb-rpc-');
    const db = openKernelDb(path.join(dir, 'state.db'));
    const sock = path.join(dir, 'kernel.sock');
    const server = new KernelServer(db, {
      socketPath: sock,
      groupCommitMs: 1,
      idleSweepIntervalMs: 0,
      remoteNoProgressLeaseCapMs: 80,
    });
    await server.start();
    const client = new KernelClient(sock);
    await client.connect();
    try {
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'worker-rpc', kind: 'worker', name: 'RPC', status: 'idle' },
      });
      const acq = await client.request<{ ok: boolean; leaseEpoch: number }>({
        op: 'turn.acquire',
        actorId: 'worker-rpc',
        turnId: 'turn-rpc-1',
      });
      assert.equal(acq.ok, true);

      const bareOk = await client.request<{ ok: boolean; reason?: string }>({
        op: 'turn.heartbeat',
        actorId: 'worker-rpc',
        turnId: 'turn-rpc-1',
        leaseEpoch: acq.leaseEpoch,
        progressObserved: false,
      });
      assert.equal(bareOk.ok, true);

      await new Promise((r) => setTimeout(r, 110)); // past 80ms no-progress cap
      const bareExpired = await client.request<{ ok: boolean; reason?: string }>({
        op: 'turn.heartbeat',
        actorId: 'worker-rpc',
        turnId: 'turn-rpc-1',
        leaseEpoch: acq.leaseEpoch,
        progressObserved: false,
      });
      assert.equal(bareExpired.ok, false);
      assert.ok(
        bareExpired.reason === 'lease_expired' || bareExpired.reason === 'not_active',
        `expected lease_expired or auto-reaped not_active, got ${bareExpired.reason}`,
      );

      // Negative control: omitted progressObserved (local heartbeat) keeps default progress semantics
      // and keeps a fresh turn alive past the 80ms remoteNoProgressLeaseCapMs.
      const acq2 = await client.request<{ ok: boolean; leaseEpoch: number }>({
        op: 'turn.acquire',
        actorId: 'worker-rpc',
        turnId: 'turn-rpc-2',
      });
      assert.equal(acq2.ok, true);
      await new Promise((r) => setTimeout(r, 50));
      const defaultHb1 = await client.request<{ ok: boolean }>({
        op: 'turn.heartbeat',
        actorId: 'worker-rpc',
        turnId: 'turn-rpc-2',
        leaseEpoch: acq2.leaseEpoch,
      });
      assert.equal(defaultHb1.ok, true);
      await new Promise((r) => setTimeout(r, 60));
      const defaultHb2 = await client.request<{ ok: boolean }>({
        op: 'turn.heartbeat',
        actorId: 'worker-rpc',
        turnId: 'turn-rpc-2',
        leaseEpoch: acq2.leaseEpoch,
      });
      assert.equal(defaultHb2.ok, true);
    } finally {
      client.close();
      await server.close();
      db.close();
    }
  });
});

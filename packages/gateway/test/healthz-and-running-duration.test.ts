import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { KernelServer, openKernelDb } from '../../kernel/src/index.ts';
import { GatewayRoStore, GatewayServer } from '../src/index.ts';
import { clearResourcesCache, collectResourcesTelemetry } from '../src/routes/resources.ts';
import { buildCompatBootstrap, buildCompatSyncResponse } from '../src/routes/sync-vnext-compat.ts';
import { fetchJson } from './helpers/http.ts';
import { createTestRouteContext } from './helpers/route-context.ts';
import { makeTmpDir } from './helpers/tmp.ts';

describe('Honest /healthz degradation, /api/resources runningDurationSec anchor & activeTurnStartedAt sync', () => {
  it('anchors /api/resources runningDurationSec and /api/bootstrap + /api/sync activeTurnStartedAt to turn_attempts.started_at', async () => {
    const dir = makeTmpDir('leaf-res-dur-');
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });

    const now = Date.now();
    const turnStartedAt = now - 900_000; // started 15 minutes ago
    const actorUpdatedAt = now - 2_000; // metadata touched only 2 seconds ago

    const kdb = openKernelDb(dbPath);
    try {
      kdb.raw.prepare(
        `INSERT INTO actors (id, kind, name, status, model, work_dir, updated_at)
         VALUES ('root', 'root', 'Master', 'idle', 'codex', ?, ?),
                ('w-long', 'worker', 'LongWorker', 'running', 'codex', ?, ?),
                ('w-start', 'worker', 'NewWorker', 'idle', 'codex', NULL, 1)`,
      ).run(dir, now, dir, actorUpdatedAt);
      kdb.raw.exec("INSERT INTO actor_issues VALUES ('w-long','issue-long-a',1), ('w-long','issue-long-b',2)");
      kdb.raw.prepare(
        `INSERT INTO turn_attempts (attempt_id, actor_id, turn_id, lease_epoch, status, started_at, updated_at)
         VALUES ('att-1', 'w-long', 'turn-1', 1, 'running', ?, ?),
                ('att-2', 'w-start', 'turn-2', 1, 'running', ?, ?)`,
      ).run(turnStartedAt, actorUpdatedAt, now, now);
      kdb.raw.prepare(
        `INSERT INTO sync_actions (ts, entity_type, entity_id, op, payload)
         VALUES (?, 'actor', 'w-long', 'upsert', ?)`,
      ).run(actorUpdatedAt, JSON.stringify({ id: 'w-long', status: 'running' }));
    } finally {
      kdb.close();
    }

    const store = new GatewayRoStore({ dbPath, tracesDir, buildId: 'res-dur-test' });
    try {
      const fakeCtx = createTestRouteContext({
        store,
        dbPath,
        tracesDir,
        config: { socketPath: path.join(dir, 'missing.sock'), workFileRoots: [dir] },
        eventLoopDelay: undefined,
      });

      const resources = await collectResourcesTelemetry(fakeCtx, {
        probes: { sampleProcesses: async () => [], sampleGit: async () => null, probeKernelEventLoop: async () => null },
        bypassCache: true,
      });
      const workerRow = resources.snapshot.blocks.projects.items.find((a) => a.id === 'w-long');
      assert.ok(workerRow, 'running worker should be listed in /api/resources');
      assert.equal(workerRow.runningDurationSec.source, 'sqlite:turn_attempts.started_at');
      assert.ok(
        workerRow.runningDurationSec.value !== null && workerRow.runningDurationSec.value >= 895,
        `runningDurationSec must anchor to turn_attempts.started_at (~900s), got ${workerRow.runningDurationSec.value}`,
      );

      // A running attempt is visible even before the corresponding actor status catches up.
      const bootstrap = buildCompatBootstrap(store) as {
        actors: Array<{ id: string; activeTurnStartedAt?: number; issueIds?: string[] }>;
      };
      assert.deepEqual(bootstrap.actors.find((a) => a.id === 'w-long')?.issueIds, ['issue-long-a', 'issue-long-b']);
      assert.equal(bootstrap.actors.find((a) => a.id === 'w-long')?.activeTurnStartedAt, turnStartedAt);
      assert.equal(bootstrap.actors.find((a) => a.id === 'root')?.activeTurnStartedAt, undefined);
      assert.equal(bootstrap.actors.find((a) => a.id === 'w-start')?.activeTurnStartedAt, now);

      // Incremental /api/sync actor upsert also carries activeTurnStartedAt
      const syncResp = buildCompatSyncResponse(store, 0, 50) as {
        actions: Array<{ entityType: string; entityId: string; payload?: { activeTurnStartedAt?: number; issueIds?: string[] } }>;
      };
      const syncActor = syncResp.actions.find((a) => a.entityType === 'actor' && a.entityId === 'w-long');
      assert.deepEqual(syncActor?.payload?.issueIds, ['issue-long-a', 'issue-long-b']);
      assert.equal(syncActor?.payload?.activeTurnStartedAt, turnStartedAt);
    } finally {
      clearResourcesCache(store);
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps unauthenticated /healthz minimal while exposing draining, panicEngaged, stalledTurns and offlineNodes on authenticated /healthz', async () => {
    const dir = makeTmpDir('leaf-healthz-honest-');
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    const kernelSock = path.join(dir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const now = Date.now();
    const kdb = openKernelDb(dbPath);
    const kernel = new KernelServer(kdb, { socketPath: kernelSock, tracesDir });
    await kernel.start();

    // Seed a stalled running turn after kernel boot (so startup orphan cleanup doesn't settle it).
    kdb.raw.prepare(
      `INSERT INTO actors (id, kind, name, status, model, work_dir, updated_at)
       VALUES ('root', 'root', 'Master', 'idle', 'codex', ?, ?),
              ('w-stalled', 'worker', 'StalledWorker', 'running', 'codex', ?, ?)`,
    ).run(dir, now, dir, now - 40 * 60_000);
    // Insert a running turn_attempt whose updated_at is 40m old (> default 30m stalled threshold)
    kdb.raw.prepare(
      `INSERT INTO turn_attempts (attempt_id, actor_id, turn_id, lease_epoch, status, started_at, updated_at)
       VALUES ('att-stalled', 'w-stalled', 'turn-stalled', 1, 'running', ?, ?)`,
    ).run(now - 45 * 60_000, now - 40 * 60_000);
    const store = new GatewayRoStore({ dbPath, tracesDir, buildId: 'healthz-test' });
    const token = 'test-healthz-secret-token-123456';
    const gw = new GatewayServer({
      host: '127.0.0.1',
      port: 0,
      requireAuth: true,
      authPassphrase: token,
      store,
      tracesDir,
      settingsPath: path.join(dir, 'settings.json'),
      socketPath: kernelSock,
    });
    const addr = await gw.start();
    const url = `http://127.0.0.1:${addr.port}`;

    try {
      // 1. Unauthenticated caller: HTTP 200, minimal payload with status:'degraded', ZERO internal detail leaks
      const pubRes = await fetchJson<Record<string, unknown>>(`${url}/healthz`);
      assert.equal(pubRes.status, 200);
      assert.equal(pubRes.body.ok, true);
      assert.equal(pubRes.body.status, 'degraded');
      assert.equal(pubRes.body.degraded, true);
      assert.equal('stalledTurns' in pubRes.body, false, 'unauthenticated /healthz must not leak stalledTurns');
      assert.equal('offlineNodes' in pubRes.body, false, 'unauthenticated /healthz must not leak offlineNodes');
      assert.equal('draining' in pubRes.body, false, 'unauthenticated /healthz must not leak draining');
      assert.equal('panicEngaged' in pubRes.body, false, 'unauthenticated /healthz must not leak panicEngaged');

      // 2. Authenticated caller: HTTP 200, exposes draining, panicEngaged, stalledTurns=1, offlineNodes=0
      const authRes = await fetchJson<Record<string, unknown>>(`${url}/healthz`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(authRes.status, 200);
      assert.equal(authRes.body.ok, true);
      assert.equal(authRes.body.status, 'degraded');
      assert.equal(authRes.body.degraded, true);
      assert.equal(authRes.body.draining, false);
      assert.equal(authRes.body.panicEngaged, false);
      assert.equal(authRes.body.stalledTurns, 1);
      assert.equal(authRes.body.offlineNodes, 0);

      // 3. Negative control: once the stalled turn settles, status recovers to 'ok' with stalledTurns=0
      kdb.raw.prepare(`UPDATE turn_attempts SET status = 'completed', updated_at = ? WHERE attempt_id = 'att-stalled'`).run(Date.now());
      kdb.raw.prepare(`UPDATE actors SET status = 'idle', updated_at = ? WHERE id = 'w-stalled'`).run(Date.now());
      const healthyRes = await fetchJson<Record<string, unknown>>(`${url}/healthz`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(healthyRes.status, 200);
      assert.equal(healthyRes.body.ok, true);
      assert.equal(healthyRes.body.status, 'ok');
      assert.equal(healthyRes.body.degraded, false);
      assert.equal(healthyRes.body.stalledTurns, 0);
    } finally {
      await gw.close();
      store.close();
      await kernel.close();
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

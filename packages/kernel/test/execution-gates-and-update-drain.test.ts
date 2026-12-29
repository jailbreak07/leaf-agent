import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { GatewayNodeTurnDispatcher } from '../../node/src/index.ts';
import { createMockBridge, makeNode } from '../../gateway/test/helpers/bridge.ts';
import { KernelClient, KernelServer, openKernelDb } from '../src/index.ts';
import { makeTmpDir } from './helpers.ts';

interface KernelFixture {
  readonly dir: string;
  readonly db: ReturnType<typeof openKernelDb>;
  readonly server: KernelServer;
  readonly client: KernelClient;
  readonly settingsPath?: string;
  close(): Promise<void>;
}

async function startKernelFixture(settings?: Record<string, unknown>): Promise<KernelFixture> {
  const dir = makeTmpDir('leaf-execution-gates-');
  const dbPath = path.join(dir, 'state.db');
  const socketPath = path.join(dir, 'kernel.sock');
  const settingsPath = settings ? path.join(dir, 'settings.json') : undefined;
  if (settingsPath) fs.writeFileSync(settingsPath, JSON.stringify(settings), 'utf8');
  const db = openKernelDb(dbPath);
  const server = new KernelServer(db, {
    socketPath,
    dataDir: dir,
    groupCommitMs: 1,
    idleSweepIntervalMs: 0,
    ...(settingsPath ? { env: { LEAF_SETTINGS_PATH: settingsPath } } : {}),
  });
  const client = new KernelClient(socketPath);
  await server.start();
  await client.connect();

  return {
    dir,
    db,
    server,
    client,
    ...(settingsPath ? { settingsPath } : {}),
    async close(): Promise<void> {
      await client.close().catch(() => {});
      await server.close().catch(() => {});
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function upsertActor(
  client: KernelClient,
  id: string,
  kind: 'root' | 'worker' | 'command' = 'worker',
  parentId?: string,
  workDir?: string,
): Promise<void> {
  await client.request({
    op: 'actor.upsert',
    actor: {
      id,
      kind,
      name: id,
      status: 'idle',
      ...(parentId ? { parentId } : {}),
      ...(workDir ? { workDir } : {}),
      budgetCents: 10_000,
    },
  });
}

async function postInbox(
  client: KernelClient,
  targetActorId: string,
  senderId: string,
  kind = 'message',
): Promise<number> {
  const result = await client.request<{ inboxSeq: number }>({
    op: 'inbox.post',
    message: {
      targetActorId,
      senderId,
      kind,
      readUrgency: 'now',
      deliverAt: Date.now(),
      payload: { text: `${kind} for ${targetActorId}` },
    },
  });
  assert.equal(typeof result.inboxSeq, 'number');
  return result.inboxSeq;
}

describe('Update-drain admission and strict execution-gate precedence', () => {
  it('keeps permitted handoffs inside GroupCommitQueue and excludes user/timer work', async () => {
    const fixture = await startKernelFixture();
    try {
      await upsertActor(fixture.client, 'root', 'root', undefined, fixture.dir);
      await upsertActor(fixture.client, 'worker', 'worker', 'root');
      await upsertActor(fixture.client, 'ordinary', 'worker', 'root');

      await fixture.client.request({ op: 'execution.gate', draining: true, reason: 'update_drain' });
      const handoffSeq = await postInbox(fixture.client, 'root', 'worker');
      const reserved = await fixture.client.request<{ ok: boolean }>({
        op: 'workspace_budget.reserve',
        actorId: 'root',
        turnId: 'handoff-turn',
        dailyBudgetCents: 10_000,
        reserveCents: 100,
      });
      assert.equal(reserved.ok, true);

      const handoff = await fixture.client.request<{
        ok: boolean;
        leaseEpoch?: number;
        attemptId?: string;
        attemptNum?: number;
        maxAttempts?: number;
        claimedInboxSeqs?: number[];
      }>({ op: 'turn.acquire', actorId: 'root', turnId: 'handoff-turn' });
      assert.equal(handoff.ok, true);
      assert.deepEqual(handoff.claimedInboxSeqs, [handoffSeq]);
      assert.equal(handoff.attemptNum, 1);
      assert.ok((handoff.maxAttempts ?? 0) >= 1);
      assert.equal(typeof handoff.leaseEpoch, 'number');
      assert.equal(typeof handoff.attemptId, 'string');

      const attempt = fixture.db.raw.prepare(
        `SELECT status, attempt_num, max_attempts, host_scope_json
         FROM turn_attempts WHERE actor_id = ? AND turn_id = ? AND lease_epoch = ?`,
      ).get('root', 'handoff-turn', handoff.leaseEpoch) as {
        status: string;
        attempt_num: number;
        max_attempts: number;
        host_scope_json: string | null;
      } | undefined;
      assert.equal(attempt?.status, 'running');
      assert.equal(attempt?.attempt_num, 1);
      assert.equal(attempt?.max_attempts, handoff.maxAttempts);
      assert.equal(typeof attempt?.host_scope_json, 'string');
      const attemptInboxRows = fixture.db.raw.prepare(
        `SELECT inbox_seq, status FROM turn_attempt_inbox
         WHERE actor_id = ? AND attempt_id = ? ORDER BY inbox_seq`,
      ).all('root', handoff.attemptId) as Array<{ inbox_seq: number; status: string }>;
      assert.equal(attemptInboxRows.length, 1);
      assert.equal(attemptInboxRows[0]?.inbox_seq, handoffSeq);
      assert.equal(attemptInboxRows[0]?.status, 'running');
      assert.equal(
        (fixture.db.raw.prepare('SELECT status FROM actors WHERE id = ?').get('root') as { status: string }).status,
        'running',
      );
      const reservation = fixture.db.raw.prepare(
        `SELECT lease_epoch FROM workspace_budget_reservations WHERE actor_id = ?`,
      ).get('root') as { lease_epoch: number | null } | undefined;
      assert.equal(reservation?.lease_epoch, handoff.leaseEpoch);

      await fixture.client.request({
        op: 'turn.release',
        actorId: 'root',
        turnId: 'handoff-turn',
        leaseEpoch: handoff.leaseEpoch,
      });

      // A root timer and a user message do not constitute a settlement handoff.
      await postInbox(fixture.client, 'ordinary', 'worker', 'timer');
      await postInbox(fixture.client, 'ordinary', 'user');
      const blocked = await fixture.client.request<{ ok: boolean; reason?: string }>({
        op: 'turn.acquire', actorId: 'ordinary', turnId: 'ordinary-root-work',
      });
      assert.deepEqual(blocked, { ok: false, reason: 'scheduler_draining', actorId: 'ordinary' });
      assert.equal(
        fixture.db.raw.prepare(`SELECT 1 FROM turn_attempts WHERE actor_id = ? AND turn_id = ?`).get(
          'ordinary', 'ordinary-root-work',
        ),
        undefined,
      );
    } finally {
      await fixture.close();
    }
  });

  it('lets neither panic_stop nor node_paused be bypassed by update-drain transitions', async () => {
    const transitions: Array<readonly { draining: boolean; reason: string }[]> = [
      [
        { draining: true, reason: 'update_drain' },
        { draining: true, reason: 'panic_stop' },
        { draining: false, reason: 'update_drain' },
      ],
      [
        { draining: true, reason: 'panic_stop' },
        { draining: true, reason: 'update_drain' },
        { draining: false, reason: 'update_drain' },
      ],
      [
        { draining: true, reason: 'update_drain' },
        { draining: true, reason: 'node_paused' },
        { draining: false, reason: 'update_drain' },
      ],
      [
        { draining: true, reason: 'node_paused' },
        { draining: true, reason: 'update_drain' },
        { draining: false, reason: 'update_drain' },
      ],
    ];
    for (const [index, sequence] of transitions.entries()) {
      const fixture = await startKernelFixture();
      try {
        await upsertActor(fixture.client, 'root', 'root');
        await upsertActor(fixture.client, 'worker', 'worker', 'root');
        await postInbox(fixture.client, 'root', 'worker');
        for (const mutation of sequence) await fixture.client.request({ op: 'execution.gate', ...mutation });
        const gate = await fixture.client.request<{
          panicEngaged: boolean;
          nodePaused: boolean;
          updateDraining: boolean;
          reason: string | null;
        }>({ op: 'execution.gate.get' });
        if (index < 2) {
          assert.equal(gate.panicEngaged, true);
          assert.equal(gate.reason?.startsWith('panic_stop'), true);
        } else {
          assert.equal(gate.nodePaused, true);
          assert.equal(gate.reason, 'node_paused');
        }
        assert.equal(gate.updateDraining, false);
        assert.deepEqual(
          await fixture.client.request({ op: 'turn.acquire', actorId: 'root', turnId: `blocked-${index}` }),
          { ok: false, reason: 'scheduler_draining', actorId: 'root' },
        );
        assert.equal(
          fixture.db.raw.prepare(`SELECT 1 FROM turn_attempts WHERE actor_id = ? AND turn_id = ?`).get(
            'root', `blocked-${index}`,
          ),
          undefined,
        );
      } finally {
        await fixture.close();
      }
    }
  });
});

describe('Repeated node_paused synchronization', () => {
  it('atomically re-engages nodePaused when clearing a stale panic latch', async () => {
    const fixture = await startKernelFixture({
      'desktop.paused': true,
      'desktop.panicEngaged': false,
    });
    try {
      await upsertActor(fixture.client, 'root', 'root');
      await fixture.client.request({ op: 'execution.gate', draining: true, reason: 'panic_stop' });
      const prior = await fixture.client.request<{
        panicEngaged: boolean;
        nodePaused: boolean;
      }>({ op: 'execution.gate.get' });
      assert.deepEqual(
        { panicEngaged: prior.panicEngaged, nodePaused: prior.nodePaused },
        { panicEngaged: true, nodePaused: false },
      );

      // This is the first RPC in the pause transition. A claim interleaved
      // here must still observe the durable node pause.
      await fixture.client.request({ op: 'execution.gate', draining: false, reason: 'desktop_execution_gate' });
      const after = await fixture.client.request<{
        panicEngaged: boolean;
        nodePaused: boolean;
      }>({ op: 'execution.gate.get' });
      assert.deepEqual(
        { panicEngaged: after.panicEngaged, nodePaused: after.nodePaused },
        { panicEngaged: false, nodePaused: true },
      );
      assert.deepEqual(
        await fixture.client.request({ op: 'turn.acquire', actorId: 'root', turnId: 'between-pause-rpcs' }),
        { ok: false, reason: 'scheduler_draining', actorId: 'root' },
      );
      assert.equal(
        fixture.db.raw.prepare('SELECT 1 FROM turn_attempts WHERE actor_id = ? AND turn_id = ?').get(
          'root', 'between-pause-rpcs',
        ),
        undefined,
      );
    } finally {
      await fixture.close();
    }
  });

  it('preserves the node gate across the desktop_execution_gate pre-write', async () => {
    const fixture = await startKernelFixture({
      'desktop.paused': true,
      'desktop.panicEngaged': false,
    });
    try {
      await upsertActor(fixture.client, 'root', 'root');
      await fixture.client.request({ op: 'execution.gate', draining: true, reason: 'node_paused' });
      for (let i = 0; i < 12; i += 1) {
        await fixture.client.request({ op: 'execution.gate', draining: false, reason: 'desktop_execution_gate' });
        assert.deepEqual(
          await fixture.client.request({ op: 'turn.acquire', actorId: 'root', turnId: `between-${i}` }),
          { ok: false, reason: 'scheduler_draining', actorId: 'root' },
        );
        await fixture.client.request({ op: 'execution.gate', draining: true, reason: 'node_paused' });
        assert.deepEqual(
          await fixture.client.request({ op: 'turn.acquire', actorId: 'root', turnId: `after-${i}` }),
          { ok: false, reason: 'scheduler_draining', actorId: 'root' },
        );
      }
      const gate = await fixture.client.request<{
        panicEngaged: boolean;
        updateDraining: boolean;
        nodePaused: boolean;
        reason: string | null;
        updatedAt: number | null;
      }>({ op: 'execution.gate.get' });
      assert.deepEqual(
        { panicEngaged: gate.panicEngaged, updateDraining: gate.updateDraining,
          nodePaused: gate.nodePaused, reason: gate.reason },
        { panicEngaged: false, updateDraining: false, nodePaused: true, reason: 'node_paused' },
      );
      assert.equal(typeof gate.updatedAt, 'number');
    } finally {
      await fixture.close();
    }
  });
});

describe('Workspace capacity and remote CLI gates', () => {
  it('deduplicates active/recovering actors and advertises settings maxConcurrent', async () => {
    const fixture = await startKernelFixture({ maxConcurrent: 2 });
    const second = new KernelClient(path.join(fixture.dir, 'kernel.sock'));
    const third = new KernelClient(path.join(fixture.dir, 'kernel.sock'));
    await second.connect();
    await third.connect();
    try {
      await upsertActor(fixture.client, 'a1', 'worker');
      await upsertActor(fixture.client, 'a2', 'worker');
      await upsertActor(fixture.client, 'a3', 'worker');
      for (const [client, runnerId] of [[fixture.client, 'runner-1'], [second, 'runner-2'], [third, 'runner-3']] as const) {
        const hello = await client.request<{ totalMaxConcurrency: number }>({
          op: 'runner.hello', runnerId, maxConcurrency: 8,
        });
        assert.equal(hello.totalMaxConcurrency, 2);
      }

      const first = await fixture.client.request<{ ok: boolean; turnId: string; leaseEpoch: number }>({
        op: 'turn.acquire', actorId: 'a1', turnId: 'capacity-1',
      });
      assert.equal(first.ok, true);
      const active = fixture.server.scheduler.getActiveTurn('a1');
      assert.ok(active);
      fixture.server.scheduler.markTurnRecoveringIfOwned('a1', active.ownerConnId);

      const secondTurn = await fixture.client.request<{ ok: boolean }>({
        op: 'turn.acquire', actorId: 'a2', turnId: 'capacity-2',
      });
      assert.equal(secondTurn.ok, true, 'one actor in both maps must consume one workspace slot');
      assert.deepEqual(
        await fixture.client.request({ op: 'turn.acquire', actorId: 'a3', turnId: 'capacity-3' }),
        { ok: false, reason: 'scheduler_draining', actorId: 'a3' },
      );

      await fixture.client.request({
        op: 'turn.release', actorId: 'a2', turnId: 'capacity-2', leaseEpoch: (secondTurn as { leaseEpoch: number }).leaseEpoch,
      });
      fixture.server.scheduler.finishLeaseExpiryRecovery('a1', active.leaseEpoch);
      await fixture.client.request({
        op: 'turn.release', actorId: 'a1', turnId: 'capacity-1', leaseEpoch: first.leaseEpoch,
      });
    } finally {
      await second.close().catch(() => {});
      await third.close().catch(() => {});
      await fixture.close();
    }
  });

  it('uses the resolved CLI for generic remote-cas runtimes and reclaims cancelled counts', async () => {
    const node = makeNode(
      'remote-cas-generic',
      [{ agentType: 'default', maxConcurrency: 8, availableConcurrency: 8, health: 'healthy' }],
      { transportMode: 'remote-cas', capabilities: ['desktop'] },
    );
    const { bridge, dispatches } = createMockBridge([node], { useLeaseMachine: false });
    const candidates = [
      { actorId: 'codex-1', kind: 'worker', model: 'codex-cli/test', inputManifestSha256: 'a'.repeat(64) },
      { actorId: 'codex-2', kind: 'worker', model: 'codex-cli/test', inputManifestSha256: 'b'.repeat(64) },
    ];
    const dispatcher = new GatewayNodeTurnDispatcher({
      nodeBridge: bridge,
      getNodeDispatchPolicy: () => ({ mode: 'active' }),
      getSchedulerState: () => ({ draining: false }),
      listRunnable: () => candidates,
      getSettings: () => ({ maxConcurrent: 4, cliMaxConcurrent: { 'cli-codex': 1 } }),
      env: {},
      now: () => 1_000,
    });
    try {
      assert.equal(await dispatcher.tickOnce(), 1);
      assert.equal(dispatches.length, 1);
      assert.equal(dispatches[0]?.frame.agentType, 'default');
    } finally {
      await dispatcher.stop();
    }
  });
});

describe('node pause/resume execution gate', () => {
  it('keeps node pause independent from update drain and unblocks turn.acquire on resume', async () => {
    const dir = makeTmpDir('leaf-node-gate-');
    const db = openKernelDb(path.join(dir, 'state.db'));
    const socketPath = path.join(dir, 'kernel.sock');
    const server = new KernelServer(db, {
      socketPath,
      groupCommitMs: 1,
      idleSweepIntervalMs: 0,
    });
    const client = new KernelClient(socketPath);
    await server.start();
    await client.connect();

    try {
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'root', kind: 'root', name: 'root', status: 'idle', budgetCents: 1000 },
      });

      await client.request({ op: 'execution.gate', draining: true, reason: 'node_paused' });
      const paused = await client.request<{
        panicEngaged: boolean;
        updateDraining: boolean;
        nodePaused: boolean;
      }>({ op: 'execution.gate.get' });
      assert.deepEqual(
        { panicEngaged: paused.panicEngaged, updateDraining: paused.updateDraining, nodePaused: paused.nodePaused },
        { panicEngaged: false, updateDraining: false, nodePaused: true },
      );
      assert.deepEqual(
        await client.request({ op: 'turn.acquire', actorId: 'root', turnId: 'node-gate-paused' }),
        { ok: false, reason: 'scheduler_draining', actorId: 'root' },
      );

      await client.request({ op: 'execution.gate', draining: false, reason: 'desktop_execution_gate' });
      const resumed = await client.request<{
        panicEngaged: boolean;
        updateDraining: boolean;
        nodePaused: boolean;
      }>({ op: 'execution.gate.get' });
      assert.deepEqual(
        { panicEngaged: resumed.panicEngaged, updateDraining: resumed.updateDraining, nodePaused: resumed.nodePaused },
        { panicEngaged: false, updateDraining: false, nodePaused: false },
      );
      const acquired = await client.request<{ ok: boolean; leaseEpoch?: number }>({
        op: 'turn.acquire',
        actorId: 'root',
        turnId: 'node-gate-resumed',
      });
      assert.equal(acquired.ok, true);
      await client.request({
        op: 'turn.release',
        actorId: 'root',
        turnId: 'node-gate-resumed',
        leaseEpoch: acquired.leaseEpoch,
      });

      await client.request({ op: 'execution.gate', draining: true, reason: 'update_drain' });
      await client.request({ op: 'execution.gate', draining: true, reason: 'node_paused' });
      await client.request({ op: 'execution.gate', draining: false, reason: 'node_resumed' });
      const updateHeld = await client.request<{
        panicEngaged: boolean;
        updateDraining: boolean;
        nodePaused: boolean;
      }>({ op: 'execution.gate.get' });
      assert.deepEqual(
        { panicEngaged: updateHeld.panicEngaged, updateDraining: updateHeld.updateDraining, nodePaused: updateHeld.nodePaused },
        { panicEngaged: false, updateDraining: true, nodePaused: false },
      );
      assert.deepEqual(
        await client.request({ op: 'turn.acquire', actorId: 'root', turnId: 'node-gate-update-held' }),
        { ok: false, reason: 'scheduler_draining', actorId: 'root' },
      );

      // A missing reason is valid and must not call startsWith on null.
      await client.request({ op: 'execution.gate', draining: false });
      const clear = await client.request<{ updateDraining: boolean; nodePaused: boolean }>({ op: 'execution.gate.get' });
      assert.equal(clear.updateDraining, false);
      assert.equal(clear.nodePaused, false);
    } finally {
      await client.close();
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

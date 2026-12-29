import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { openKernelDb } from '../../kernel/src/index.ts';
import {
  GatewayNodeTurnDispatcher,
  LocalCasBlobStore,
  type NodeTurnResultRecord,
  type NodeTurnResultStore,
  type RegisteredNodeState,
  type RemoteWorkerSessionState,
  type WorkspaceStore,
} from '../../node/src/index.ts';
import { resetLiveActorContextTelemetryMemoryForTests } from '../../platform/src/index.ts';
import { queryActorObservation } from '../../store/src/index.ts';
import { GatewayRoStore } from '../src/ro-store.ts';
import { createMockBridge } from './helpers/bridge.ts';
import { makeTmpEnv } from './helpers/tmp.ts';

function makeRemoteNode(nodeId: string, now: number): RegisteredNodeState {
  return {
    nodeId,
    os: 'darwin',
    arch: 'arm64',
    runtimes: [{ agentType: 'codex', maxConcurrency: 4, availableConcurrency: 4, health: 'healthy' }],
    status: 'online',
    placement: 'desktop',
    transportMode: 'remote-cas',
    capabilities: ['gpu-metal'],
    connected: true,
    sessionId: `sess-${nodeId}`,
    connectedAt: now,
    lastSeenAt: now,
  };
}

function makeMemoryTurnResultStore(): NodeTurnResultStore {
  const results = new Map<string, NodeTurnResultRecord>();
  const pendingDrains = new Map<string, NodeTurnResultRecord>();
  const remoteSessions = new Map<string, RemoteWorkerSessionState>();
  const skey = (actorId: string, issueId?: string) => `${actorId}\0${issueId ?? ''}`;
  return {
    get: (turnId) => results.get(turnId) ?? null,
    set: (turnId, record) => {
      results.set(turnId, record);
      if (record.transportMode === 'remote-cas' && record.outcome === 'ok') pendingDrains.set(turnId, record);
    },
    queueFailure: (record) => {
      results.set(record.turnId, record);
      pendingDrains.set(record.turnId, record);
    },
    pendingDrains: () => [...pendingDrains.values()],
    finishDrain: (turnId) => { pendingDrains.delete(turnId); },
    saveRemoteSession: (state) => { remoteSessions.set(skey(state.actorId, state.issueId), state); },
    getRemoteSession: (actorId, issueId) => remoteSessions.get(skey(actorId, stateOrEmpty(issueId))) ?? null,
    listRemoteSessions: (actorId) => [...remoteSessions.values()].filter((s) => s.actorId === actorId),
    deleteRemoteSession: (actorId, issueId) => {
      if (issueId) {
        remoteSessions.delete(skey(actorId, issueId));
        return;
      }
      for (const [k, s] of [...remoteSessions.entries()]) {
        if (s.actorId === actorId) remoteSessions.delete(k);
      }
    },
  };
}

function stateOrEmpty(issueId?: string): string | undefined {
  return issueId;
}

describe('Remote node heartbeat lease reconciliation, no-progress timeout & live context telemetry', () => {
  it('cancels vanished remote turns from activeLeases, enforces remote no-progress cap, preserves completing uploads, and streams live context telemetry', async () => {
    const { dir, dbPath, tracesDir } = makeTmpEnv('leaf-remote-hb-');
    const kdb = openKernelDb(dbPath);
    let now = 1_770_300_000_000;
    const workerDir = path.join(dir, 'worker');
    fs.mkdirSync(workerDir, { recursive: true });
    fs.writeFileSync(path.join(workerDir, 'README.md'), 'hello\n', 'utf8');

    const insertActor = kdb.raw.prepare(
      `INSERT INTO actors (id, kind, name, status, model, work_dir, updated_at)
       VALUES (?, 'worker', ?, 'idle', 'codex', ?, ?)`,
    );
    const insertInbox = kdb.raw.prepare(
      `INSERT INTO inbox (target_actor_id, sender_id, kind, read_urgency, payload, created_at, deliver_at)
       VALUES (?, 'root', 'message', 'now', ?, ?, ?)`,
    );

    for (const id of ['w-vanished', 'w-stalled', 'w-completing', 'w-progress']) {
      insertActor.run(id, id, workerDir, now);
      insertInbox.run(id, JSON.stringify({ body: `run ${id}`, remotePrompt: `run ${id}` }), now, now);
    }

    const seqOf = (id: string) =>
      (kdb.raw.prepare(`SELECT seq FROM inbox WHERE target_actor_id = ?`).get(id) as { seq: number }).seq;

    const casStore = new LocalCasBlobStore({ rootDir: tracesDir });
    const workspaceStore: WorkspaceStore = { cas: casStore, excluded: [dbPath, tracesDir] };
    const node = makeRemoteNode('mac-hb', now);
    const { bridge, dispatches, cancelledTurns } = createMockBridge([node], { now: () => now });
    const roStore = new GatewayRoStore({ dbPath, tracesDir });

    const kernelHeartbeats: Array<{ actorId: string; turnId: string; progressObserved?: boolean }> = [];
    const kernelReleases: Array<{ actorId: string; turnId: string; failureReason?: string }> = [];
    let turnSeq = 0;

    const dispatcher = new GatewayNodeTurnDispatcher({
      nodeBridge: bridge,
      store: roStore,
      workspaceStore,
      putInputManifest: (data) => casStore.putSync(data, { now }).sha256,
      turnResultStore: makeMemoryTurnResultStore(),
      kernelRequest: async (req) => {
        const op = req.op as string;
        if (op === 'turn.acquire') {
          return { ok: true, leaseEpoch: 1 };
        }
        if (op === 'turn.heartbeat') {
          kernelHeartbeats.push({
            actorId: String(req.actorId),
            turnId: String(req.turnId),
            progressObserved: req.progressObserved as boolean | undefined,
          });
          return { ok: true };
        }
        if (op === 'turn.release') {
          kernelReleases.push({
            actorId: String(req.actorId),
            turnId: String(req.turnId),
            failureReason: req.failureReason as string | undefined,
          });
          return { ok: true };
        }
        return { ok: true };
      },
      getNodeDispatchPolicy: () => ({ mode: 'active', canaryActorKinds: [] }),
      getSchedulerState: () => ({ draining: false, quarantinedActorIds: [] }),
      listRunnable: () =>
        ['w-vanished', 'w-stalled', 'w-completing', 'w-progress'].map((id) => ({
          actorId: id,
          kind: 'worker' as const,
          model: 'codex/gpt-5',
          workDir: workerDir,
          remotePrompt: `run ${id}`,
          requiredCapabilities: ['gpu-metal'],
          oldestInboxSeq: seqOf(id),
          inboxSeqs: [seqOf(id)],
        })),
      now: () => now,
      ackTimeoutMs: 0,
      remoteNoProgressTimeoutMs: 10 * 60_000,
      maxTurnDurationMs: 60 * 60_000,
      generateTurnId: (actorId) => `turn-${actorId}-${++turnSeq}`,
      log: () => {},
    });

    try {
      const dispatched = await dispatcher.tickOnce();
      assert.equal(dispatched, 4);

      const turnIdOf = (actorId: string) =>
        dispatches.find((d) => d.frame.turnId.includes(actorId))!.frame.turnId;
      const tVanished = turnIdOf('w-vanished');
      const tStalled = turnIdOf('w-stalled');
      const tCompleting = turnIdOf('w-completing');
      const tProgress = turnIdOf('w-progress');

      // 1. Live context telemetry pushed via turn.progress is surfaced mid-turn in queryActorObservation
      kdb.raw.prepare(`UPDATE actors SET status = 'running' WHERE id = 'w-progress'`).run();
      now += 60_000;
      dispatcher.onTurnProgress({
        type: 'turn.progress',
        turnId: tProgress,
        leaseEpoch: 1,
        status: 'streaming',
        summary: 'step 1',
        telemetry: {
          usage: { inputTokens: 0, outputTokens: 0, contextTokens: 64_500 },
          contextWindowTokens: 200_000,
        },
        ts: now,
      });
      const progressRow = kdb.raw.prepare(`SELECT * FROM actors WHERE id = 'w-progress'`).get() as Record<string, unknown>;
      const liveObs = queryActorObservation(kdb.raw, progressRow, { compactAtOpts: { dbPath, env: {} }, nowMs: now });
      assert.equal(liveObs.context.used, 64_500);
      assert.ok(liveObs.context.cap > 0);

      // 2. Heartbeat at +5m:
      //    - w-vanished is omitted from activeLeases -> cancelled immediately (`remote_turn_not_active_on_node`)
      //    - w-stalled is running with zero progress (< 10m cap) -> bare keepalive sends progressObserved: false
      //    - w-completing is in state:'completing' -> sends progressObserved: true
      //    - w-progress had real progress at +1m -> still alive
      now += 4 * 60_000; // +5m total
      kernelHeartbeats.length = 0;
      dispatcher.onNodeHeartbeat(node, {
        type: 'node.heartbeat',
        status: 'online',
        runtimes: node.runtimes,
        activeLeases: [
          { turnId: tStalled, leaseEpoch: 1, state: 'running' },
          { turnId: tCompleting, leaseEpoch: 1, state: 'completing' },
          { turnId: tProgress, leaseEpoch: 1, state: 'running' },
        ],
        ts: now,
      });
      // Allow fire-and-forget kernel heartbeat/release promises to settle
      await new Promise((r) => setTimeout(r, 25));

      assert.ok(
        cancelledTurns.some((c) => c.turnId === tVanished && c.reason === 'remote_turn_not_active_on_node'),
        'vanished remote turn must be cancelled immediately on heartbeat reconciliation',
      );
      const stalledHb = kernelHeartbeats.find((h) => h.turnId === tStalled);
      assert.equal(stalledHb?.progressObserved, false, 'bare keepalive must pass progressObserved: false');
      const completingHb = kernelHeartbeats.find((h) => h.turnId === tCompleting);
      assert.equal(completingHb?.progressObserved, true, 'completing upload lease must pass progressObserved: true');

      // 3. Advance to +11m (past 10m remoteNoProgressTimeoutMs):
      //    - Emit fresh progress on w-progress at +8m so w-progress stays well within the 10m cap.
      //    - w-stalled has ZERO progress for 11m -> cancelled with remote_turn_no_progress_timeout.
      //    - w-completing is uploading ('completing') -> NOT cancelled as stalled!
      now += 3 * 60_000; // +8m total
      dispatcher.onTurnProgress({
        type: 'turn.progress',
        turnId: tProgress,
        leaseEpoch: 1,
        status: 'streaming',
        summary: 'step 2',
        ts: now,
      });
      now += 3 * 60_000; // +11m total
      dispatcher.onNodeHeartbeat(node, {
        type: 'node.heartbeat',
        status: 'online',
        runtimes: node.runtimes,
        activeLeases: [
          { turnId: tStalled, leaseEpoch: 1, state: 'running' },
          { turnId: tCompleting, leaseEpoch: 1, state: 'completing' },
          { turnId: tProgress, leaseEpoch: 1, state: 'running' },
        ],
        ts: now,
      });
      await new Promise((r) => setTimeout(r, 25));

      assert.ok(
        cancelledTurns.some((c) => c.turnId === tStalled && c.reason === 'remote_turn_no_progress_timeout'),
        'zero-progress stalled remote turn must be cancelled past remoteNoProgressTimeoutMs',
      );
      assert.equal(
        cancelledTurns.some((c) => c.turnId === tCompleting),
        false,
        'completing upload turn must NOT be cancelled as stalled',
      );
      assert.equal(
        cancelledTurns.some((c) => c.turnId === tProgress),
        false,
        'genuinely progressing remote turn must NOT be cancelled',
      );

      // 4. Settling w-progress clears its live context telemetry
      dispatcher.onTurnComplete(tProgress, 'error', { nodeId: 'mac-hb', errorCode: 'CANCELLED', completedAt: now });
      await new Promise((r) => setTimeout(r, 25));
      const clearedObs = queryActorObservation(kdb.raw, progressRow, { compactAtOpts: { dbPath, env: {} }, nowMs: now });
      assert.equal(clearedObs.context.used, null);
    } finally {
      await dispatcher.stop();
      resetLiveActorContextTelemetryMemoryForTests();
      roStore.close();
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('grants remote --effort persistent turns the 40m no-progress grace while ordinary remote turns still time out at remoteNoProgressTimeoutMs', async () => {
    const { dir, dbPath, tracesDir } = makeTmpEnv('leaf-remote-hb-persistent-');
    const kdb = openKernelDb(dbPath);
    let now = 1_770_300_000_000;
    const workerDir = path.join(dir, 'worker');
    fs.mkdirSync(workerDir, { recursive: true });
    fs.writeFileSync(path.join(workerDir, 'README.md'), 'hello\n', 'utf8');

    const insertActor = kdb.raw.prepare(
      `INSERT INTO actors (id, kind, name, status, model, work_dir, updated_at)
       VALUES (?, 'worker', ?, 'idle', 'codex', ?, ?)`,
    );
    const insertInbox = kdb.raw.prepare(
      `INSERT INTO inbox (target_actor_id, sender_id, kind, read_urgency, payload, created_at, deliver_at)
       VALUES (?, 'root', 'delegate', 'now', ?, ?, ?)`,
    );

    insertActor.run('w-normal', 'w-normal', workerDir, now);
    insertInbox.run('w-normal', JSON.stringify({ cli: 'codex', goal: 'normal remote', effort: 'high' }), now, now);
    insertActor.run('w-persistent', 'w-persistent', workerDir, now);
    insertInbox.run('w-persistent', JSON.stringify({ cli: 'codex', goal: 'persistent remote', effort: 'persistent' }), now, now);

    const seqOf = (id: string) =>
      (kdb.raw.prepare(`SELECT seq FROM inbox WHERE target_actor_id = ?`).get(id) as { seq: number }).seq;

    const casStore = new LocalCasBlobStore({ rootDir: tracesDir });
    const workspaceStore: WorkspaceStore = { cas: casStore, excluded: [dbPath, tracesDir] };
    const node = makeRemoteNode('mac-hb-persist', now);
    const { bridge, dispatches, cancelledTurns } = createMockBridge([node], { now: () => now });
    const roStore = new GatewayRoStore({ dbPath, tracesDir });
    let turnSeq = 0;

    const dispatcher = new GatewayNodeTurnDispatcher({
      nodeBridge: bridge,
      store: roStore,
      workspaceStore,
      putInputManifest: (data) => casStore.putSync(data, { now }).sha256,
      turnResultStore: makeMemoryTurnResultStore(),
      kernelRequest: async (req) => (req.op === 'turn.acquire' ? { ok: true, leaseEpoch: 1 } : { ok: true }),
      getNodeDispatchPolicy: () => ({ mode: 'active', canaryActorKinds: [] }),
      getSchedulerState: () => ({ draining: false, quarantinedActorIds: [] }),
      listRunnable: () => [
        {
          actorId: 'w-normal',
          kind: 'worker' as const,
          model: 'codex/gpt-5',
          workDir: workerDir,
          remotePrompt: 'normal remote',
          effort: 'high' as const,
          requiredCapabilities: ['gpu-metal'],
          oldestInboxSeq: seqOf('w-normal'),
          inboxSeqs: [seqOf('w-normal')],
        },
        {
          actorId: 'w-persistent',
          kind: 'worker' as const,
          model: 'codex/gpt-5',
          workDir: workerDir,
          remotePrompt: 'persistent remote',
          effort: 'persistent' as const,
          requiredCapabilities: ['gpu-metal'],
          oldestInboxSeq: seqOf('w-persistent'),
          inboxSeqs: [seqOf('w-persistent')],
        },
      ],
      now: () => now,
      ackTimeoutMs: 0,
      remoteNoProgressTimeoutMs: 10 * 60_000,
      maxTurnDurationMs: 60 * 60_000,
      generateTurnId: (actorId) => `turn-${actorId}-${++turnSeq}`,
      log: () => {},
    });

    try {
      const dispatched = await dispatcher.tickOnce();
      assert.equal(dispatched, 2);

      const tNormal = dispatches.find((d) => d.frame.turnId.includes('w-normal'))!.frame.turnId;
      const tPersistent = dispatches.find((d) => d.frame.turnId.includes('w-persistent'))!.frame.turnId;

      // At +11m (past 10m ordinary cap, well within 40m persistent grace):
      // w-normal is cancelled; w-persistent stays alive.
      now += 11 * 60_000;
      dispatcher.onNodeHeartbeat(node, {
        type: 'node.heartbeat',
        status: 'online',
        runtimes: node.runtimes,
        activeLeases: [
          { turnId: tNormal, leaseEpoch: 1, state: 'running' },
          { turnId: tPersistent, leaseEpoch: 1, state: 'running' },
        ],
        ts: now,
      });
      await new Promise((r) => setTimeout(r, 25));

      assert.ok(
        cancelledTurns.some((c) => c.turnId === tNormal && c.reason === 'remote_turn_no_progress_timeout'),
        'ordinary remote turn must be cancelled after 10m without progress',
      );
      assert.equal(
        cancelledTurns.some((c) => c.turnId === tPersistent),
        false,
        'remote persistent turn must survive 11m silence under 40m grace',
      );

      // At +39m: w-persistent still survives under 40m grace.
      now += 28 * 60_000;
      dispatcher.onNodeHeartbeat(node, {
        type: 'node.heartbeat',
        status: 'online',
        runtimes: node.runtimes,
        activeLeases: [{ turnId: tPersistent, leaseEpoch: 1, state: 'running' }],
        ts: now,
      });
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(
        cancelledTurns.some((c) => c.turnId === tPersistent),
        false,
        'remote persistent turn must survive 39m silence under 40m grace',
      );

      // At +41m: w-persistent exceeds the 40m grace and is cancelled.
      now += 2 * 60_000;
      dispatcher.onNodeHeartbeat(node, {
        type: 'node.heartbeat',
        status: 'online',
        runtimes: node.runtimes,
        activeLeases: [{ turnId: tPersistent, leaseEpoch: 1, state: 'running' }],
        ts: now,
      });
      await new Promise((r) => setTimeout(r, 25));
      assert.ok(
        cancelledTurns.some((c) => c.turnId === tPersistent && c.reason === 'remote_turn_no_progress_timeout'),
        'remote persistent turn must be cancelled once silence exceeds 40m grace',
      );
    } finally {
      await dispatcher.stop();
      resetLiveActorContextTelemetryMemoryForTests();
      roStore.close();
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

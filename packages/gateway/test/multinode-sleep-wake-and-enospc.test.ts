import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { KernelServer, openKernelDb, recoverInterruptedActorsInTx } from '../../kernel/src/index.ts';
import { LeafNodeClient, computeSha256 } from '../../node/src/index.ts';
import { GatewayNodeTurnDispatcher } from '../../node/src/index.ts';
import { startGateway } from '../src/server.ts';
import { sleep, waitFor } from './helpers/async.ts';
import { createMockBridge, makeNode } from './helpers/bridge.ts';
import { makeTmpEnv } from './helpers/tmp.ts';

const FOUR_HOURS_MS = 4 * 60 * 60 * 1_000;

function listCheckpointFiles(recoveryRoot: string): string[] {
  const pendingBase = path.join(recoveryRoot, 'pending-turns');
  if (!fs.existsSync(pendingBase)) return [];
  const out: string[] = [];
  for (const scope of fs.readdirSync(pendingBase)) {
    const scopeDir = path.join(pendingBase, scope);
    if (!fs.statSync(scopeDir).isDirectory()) continue;
    for (const f of fs.readdirSync(scopeDir)) {
      if (f.endsWith('.json')) out.push(path.join(scopeDir, f));
    }
  }
  return out;
}

describe('Gateway 4h sleep completing preservation, wake grace, and ENOSPC failover/fast-fail', () => {
  it('preserves and settles offline-completed remote-cas turns (worktree + non-worktree) across 4h host sleep expiry WITHOUT restarting Gateway or Kernel', async (t) => {
    const { dir, dbPath, tracesDir } = makeTmpEnv('leaf-i5204-sleep-e2e-');
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const realDir = fs.realpathSync(dir);
    const socketPath = path.join(realDir, 'kernel.sock');
    const repoDir = path.join(realDir, 'repo');
    const wtDir = path.join(realDir, 'wt-worker');
    const recoveryRoot = path.join(realDir, 'node-recovery');
    fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
    const originalFile = 'export const version = 1;\n';
    const updatedFile = 'export const version = 2;\nexport const slept = true;\n';
    fs.writeFileSync(path.join(repoDir, 'src', 'app.ts'), originalFile, 'utf8');
    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: 'Leaf Test',
      GIT_AUTHOR_EMAIL: 'leaf-test@example.com',
      GIT_COMMITTER_NAME: 'Leaf Test',
      GIT_COMMITTER_EMAIL: 'leaf-test@example.com',
    };
    execFileSync('git', ['-C', repoDir, 'init', '-q', '-b', 'main'], { env: gitEnv });
    execFileSync('git', ['-C', repoDir, 'add', '.'], { env: gitEnv });
    execFileSync('git', ['-C', repoDir, 'commit', '-q', '-m', 'init'], { env: gitEnv });
    execFileSync('git', ['-C', repoDir, 'worktree', 'add', '-q', '-b', 'leaf/worker-wt', wtDir, 'HEAD'], { env: gitEnv });

    const nodeId = 'node-always-on';
    const token = 'tok-i5204-sleep';
    const db = openKernelDb(dbPath);
    const kernel = new KernelServer(db, {
      socketPath,
      tracesDir,
      dataDir: realDir,
      idleSweepIntervalMs: 0,
      walCheckpointIntervalMs: 0,
      casGcIntervalMs: 0,
      env: {},
    });

    let gw: Awaited<ReturnType<typeof startGateway>> | undefined;
    let client1: LeafNodeClient | undefined;
    let client2: LeafNodeClient | undefined;

    try {
      await kernel.start();
      gw = await startGateway({
        host: '127.0.0.1',
        port: 0,
        stateDbPath: dbPath,
        socketPath,
        tracesDir,
        nodeTokens: { [nodeId]: token },
        getNodeDispatchPolicy: () => ({ mode: 'active' }),
        nodeTurnDispatcher: { tickMs: 30, syncPollMs: 20 },
        autoDiscoverPlugins: false,
        env: {},
      });
      const { url } = gw.address();
      const wsUrl = url.replace(/^http/, 'ws') + '/ws/node';

      // Local blob staging map on the remote node so enableCompletionRecovery uploads AFTER reconnect hello_ack
      const stagedRemoteBlobs = new Map<string, Buffer>();
      let wifiOnline = true;
      const uploadedShas: string[] = [];
      const uploadBlobToGateway = async (sha: string): Promise<boolean> => {
        if (!wifiOnline) return false;
        const body = stagedRemoteBlobs.get(sha);
        assert.ok(body, `missing staged remote blob ${sha}`);
        const res = await fetch(`${url}/api/node/cas/${sha}`, {
          method: 'PUT',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/octet-stream',
          },
          body,
        });
        assert.equal(res.status, 200);
        uploadedShas.push(sha);
        return true;
      };

      const assignedTurns = new Map<string, { turnId: string; inputManifestSha256?: string }>();
      let releaseOfflineExecution!: () => void;
      const waitForSleepGate = new Promise<void>((resolve) => {
        releaseOfflineExecution = resolve;
      });
      let finishedOfflineCount = 0;

      client1 = new LeafNodeClient({
        url: wsUrl,
        nodeId,
        authToken: token,
        transportMode: 'remote-cas',
        runtimes: [{ agentType: 'default', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }],
        onTurn: async (turn) => {
          assignedTurns.set(turn.actorId, {
            turnId: turn.turnId,
            inputManifestSha256: turn.inputManifestSha256,
          });
          await waitForSleepGate;
          if (turn.actorId === 'worker-wt') {
            const fileBuf = Buffer.from(updatedFile, 'utf8');
            const fileSha = computeSha256(fileBuf);
            stagedRemoteBlobs.set(fileSha, fileBuf);
            const receiptBuf = Buffer.from(
              JSON.stringify({
                schemaVersion: 1,
                turnId: turn.turnId,
                actorId: turn.actorId,
                nodeId,
                runtimeId: 'codex',
                inputBlobRefs: turn.inputManifestSha256 ? [turn.inputManifestSha256] : [],
                artifacts: [
                  {
                    path: 'src/app.ts',
                    action: 'modified',
                    baseSha256: computeSha256(originalFile),
                    sha256: fileSha,
                    sizeBytes: fileBuf.byteLength,
                  },
                ],
                text: 'WT-FINISHED-WHILE-LAPTOP-SLEPT',
                usage: { inputTokens: 1000, outputTokens: 100, costUsd: 0.08 },
              }),
            );
            const outSha = computeSha256(receiptBuf);
            stagedRemoteBlobs.set(outSha, receiptBuf);
            finishedOfflineCount += 1;
            return { outcome: 'ok', outputSha256: outSha, artifactDigests: [fileSha] };
          }

          const receiptBuf = Buffer.from(
            JSON.stringify({
              schemaVersion: 1,
              turnId: turn.turnId,
              actorId: turn.actorId,
              nodeId,
              runtimeId: 'codex',
              inputBlobRefs: turn.inputManifestSha256 ? [turn.inputManifestSha256] : [],
              artifacts: [],
              text: 'NONWT-FINISHED-WHILE-LAPTOP-SLEPT',
              usage: { inputTokens: 500, outputTokens: 50, costUsd: 0.04 },
            }),
          );
          const outSha = computeSha256(receiptBuf);
          stagedRemoteBlobs.set(outSha, receiptBuf);
          finishedOfflineCount += 1;
          return { outcome: 'ok', outputSha256: outSha };
        },
      });
      client1.enableCompletionRecovery(recoveryRoot, uploadBlobToGateway);
      await client1.connect();

      const now = Date.now();
      db.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, status, updated_at)
           VALUES ('coord', 'root', 'Coord', 'idle', ?)`,
        )
        .run(now);
      db.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, parent_id, status, model, work_dir, read_only, workspace_json, updated_at)
           VALUES ('worker-wt', 'worker', 'WorkerWT', 'coord', 'idle', 'default', ?, 0, ?, ?)`,
        )
        .run(
          wtDir,
          JSON.stringify({
            kind: 'worktree',
            id: 'worker-wt',
            root: wtDir,
            repo: repoDir,
            branch: 'leaf/worker-wt',
            writeScope: ['.'],
          }),
          now,
        );
      db.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, parent_id, status, model, read_only, workspace_json, updated_at)
           VALUES ('worker-nonwt', 'worker', 'WorkerNonWT', 'coord', 'idle', 'default', 1, '{"kind":"none"}', ?)`,
        )
        .run(now);

      db.raw
        .prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, created_at)
           VALUES ('worker-wt', 'coord', 'delegate', ?, 'now', ?, ?)`,
        )
        .run(JSON.stringify({ text: 'build feature in worktree', preferredNodeId: nodeId }), now, now);
      db.raw
        .prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, created_at)
           VALUES ('worker-nonwt', 'coord', 'delegate', ?, 'now', ?, ?)`,
        )
        .run(JSON.stringify({ text: 'summarize audit', preferredNodeId: nodeId }), now, now);

      await waitFor(() => assignedTurns.size === 2, 5_000, 'both turns assigned to remote node');
      const wtTurnId = assignedTurns.get('worker-wt')!.turnId;
      const nonWtTurnId = assignedTurns.get('worker-nonwt')!.turnId;

      // Laptop lid closes: Wi-Fi drops while remote node finishes both turns and checkpoints to pending-turns/
      wifiOnline = false;
      client1.disableReconnect();
      const rawConn = (client1 as unknown as { conn: { close: (code: number, reason: string) => void } | null }).conn;
      rawConn?.close(1001, 'laptop_lid_closed');
      await waitFor(() => !gw!.nodeBridge.connectedNodeIds().includes(nodeId), 4_000, 'gateway sees node disconnected');

      releaseOfflineExecution();
      await waitFor(() => finishedOfflineCount === 2, 4_000, 'remote node finished both turns offline');
      await waitFor(() => listCheckpointFiles(recoveryRoot).length === 2, 4_000, 'both checkpoints written to pending-turns');
      await client1.close();
      client1 = undefined;

      // Simulate 4h host sleep expiry BEFORE Wi-Fi reconnects (WITHOUT restarting Kernel or Gateway!):
      // 1) worktree_leases expire
      // 2) turn_attempts expire with turn_lease_expired_mid_turn
      // 3) GatewayNodeTurnDispatcher prunes & cancels its in-memory LeaseStateMachine leases
      const wakeExpiredAt = now + FOUR_HOURS_MS;
      const reaped = kernel.nodeRegistry.reapExpiredWorktreeLeases(wakeExpiredAt);
      assert.equal(reaped.expiredLeaseIds.length, 1);

      const handlerCtx = (kernel as unknown as { ctx: Parameters<typeof recoverInterruptedActorsInTx>[0] }).ctx;
      for (const actorId of ['worker-wt', 'worker-nonwt'] as const) {
        const active = kernel.scheduler.getActiveTurn(actorId);
        assert.ok(active, `expected active turn in scheduler for ${actorId}`);
        const marked = kernel.scheduler.markTurnRecoveringIfExpired(actorId, active.turnId, active.leaseEpoch, wakeExpiredAt);
        assert.ok(marked);
        const detached = kernel.scheduler.detachTurnForLeaseExpiry(actorId, active.turnId, active.leaseEpoch, wakeExpiredAt);
        db.inTransaction(() => {
          recoverInterruptedActorsInTx(handlerCtx, [{ id: actorId }], 'turn_lease_expired', wakeExpiredAt);
        });
        kernel.scheduler.finishLeaseExpiryRecovery(actorId, active.leaseEpoch, detached, wakeExpiredAt);
      }

      await waitFor(
        () =>
          gw!.nodeBridge.getTurnLease(wtTurnId)?.state === 'cancelled' &&
          gw!.nodeBridge.getTurnLease(nonWtTurnId)?.state === 'cancelled',
        5_000,
        'Gateway LeaseStateMachine cancelled both turns before Wi-Fi reconnected',
      );
      assert.equal(uploadedShas.length, 0, 'zero CAS uploads before Wi-Fi reconnects');

      // 3s later Wi-Fi reconnects: remote node boots/reconnects from persisted pending-turns checkpoints!
      let unexpectedReexecution = 0;
      wifiOnline = true;
      client2 = new LeafNodeClient({
        url: wsUrl,
        nodeId,
        authToken: token,
        transportMode: 'remote-cas',
        runtimes: [{ agentType: 'default', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }],
        onTurn: async () => {
          unexpectedReexecution += 1;
          return { outcome: 'error', error: 'must_not_reexecute_completed_turn' };
        },
      });
      client2.enableCompletionRecovery(recoveryRoot, uploadBlobToGateway);
      assert.equal(client2.getPendingCompletionCount(), 2);
      await client2.connect();

      const outbox = gw.nodeTurnResultStore;
      const selectAnswers = db.raw.prepare(`SELECT summary FROM messages_meta WHERE role = 'assistant' ORDER BY rowid ASC`);
      await waitFor(
        () =>
          selectAnswers.all().length === 2 &&
          outbox.pendingDrains!().length === 0 &&
          listCheckpointFiles(recoveryRoot).length === 0,
        8_000,
        'both completing checkpoints uploaded, applied to host worktree, boundary committed, and acknowledged',
      );

      assert.equal(unexpectedReexecution, 0, 'remote node must NEVER re-run turns whose completing checkpoint was preserved');
      assert.equal(fs.readFileSync(path.join(wtDir, 'src', 'app.ts'), 'utf8'), updatedFile);
      const summaries = (selectAnswers.all() as Array<{ summary: string }>).map((r) => r.summary).sort();
      assert.deepEqual(summaries, ['NONWT-FINISHED-WHILE-LAPTOP-SLEPT', 'WT-FINISHED-WHILE-LAPTOP-SLEPT']);

      const undrained = Number(
        (db.raw.prepare(`SELECT count(*) AS n FROM inbox WHERE target_actor_id IN ('worker-wt', 'worker-nonwt') AND drained_at IS NULL`).get() as { n: number }).n,
      );
      assert.equal(undrained, 0);

      const parentReplies = (
        db.raw.prepare(`SELECT payload FROM inbox WHERE target_actor_id = 'coord'`).all() as Array<{ payload: string }>
      )
        .map((r) => (JSON.parse(r.payload) as { body: string }).body)
        .sort();
      assert.deepEqual(parentReplies, ['NONWT-FINISHED-WHILE-LAPTOP-SLEPT', 'WT-FINISHED-WHILE-LAPTOP-SLEPT']);
    } finally {
      await client1?.close();
      await client2?.close();
      await gw?.close();
      await kernel.close();
      db.close();
    }
  });

  it('protects active turns during post-wake reconnect grace when notifySystemWake shifts dispatchedAt across a 4h sleep', async (t) => {
    const { dir, dbPath } = makeTmpEnv('leaf-i5204-wake-shift-');
    const kdb = openKernelDb(dbPath);
    t.after(() => {
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    let nowMs = 1_000_000;
    kdb.raw
      .prepare(`INSERT INTO actors (id, kind, name, status, model, read_only, workspace_json, updated_at) VALUES ('agent1', 'root', 'Master', 'idle', 'default', 1, '{"kind":"none"}', ?)`)
      .run(nowMs);
    kdb.raw
      .prepare(`INSERT INTO actors (id, kind, name, parent_id, status, model, read_only, workspace_json, updated_at) VALUES ('w-wake', 'worker', 'WakeWorker', 'agent1', 'idle', 'default', 1, '{"kind":"none"}', ?)`)
      .run(nowMs);
    kdb.raw
      .prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, created_at) VALUES ('w-wake', 'agent1', 'remote_turn', '{"text":"run before lid close","preferredNodeId":"node-wake-1"}', 'now', ?, ?)`)
      .run(nowMs, nowMs);

    const node = makeNode('node-wake-1', [{ agentType: 'default', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }], {
      transportMode: 'remote-cas',
      lastSeenAt: nowMs,
    });
    const { bridge, dispatches, cancelledTurns } = createMockBridge([node], { now: () => nowMs });
    const dispatcher = new GatewayNodeTurnDispatcher({
      nodeBridge: bridge,
      store: { db: kdb.raw },
      putInputManifest: async (data) => computeSha256(JSON.stringify(data)),
      getNodeDispatchPolicy: () => ({ mode: 'active' }),
      getSchedulerState: () => ({ draining: false }),
      kernelRequest: async <T>(req: Record<string, unknown> & { op: string }): Promise<T> => {
        if (req.op === 'turn.acquire') {
          return { ok: true, leaseEpoch: 1, claimedInboxSeqs: [1] } as T;
        }
        return { ok: true } as T;
      },
      ackTimeoutMs: 5_000,
      maxTurnDurationMs: 60_000,
      now: () => nowMs,
      env: {},
    });

    try {
      const count1 = await dispatcher.tickOnce();
      assert.equal(count1, 1);
      assert.equal(dispatches.length, 1);
      const turnId = dispatches[0]!.frame.turnId;
      dispatcher.onTurnAck(turnId, true);

      // Laptop sleeps for 4 hours (>> maxTurnDurationMs = 60s) and wakes up before Wi-Fi reconnects
      nowMs += FOUR_HOURS_MS;
      const wakeRes = dispatcher.notifySystemWake(FOUR_HOURS_MS, nowMs);
      assert.equal(wakeRes.shiftedTurns, 1);
      assert.ok(wakeRes.graceUntil >= nowMs + 90_000);

      // Immediate tick after wake must NOT kill the turn with turn_timeout or re-dispatch onto half-open socket
      await dispatcher.tickOnce();
      assert.equal(cancelledTurns.length, 0);
      assert.equal(dispatches.length, 1);
      assert.equal(dispatcher.getActiveActorTurn('w-wake')?.turnId, turnId);
    } finally {
      await dispatcher.stop();
    }
  });

  it('evicts sticky routing and fails over to a healthy node on ENOSPC, or fails fast with Chinese disk-full message when no alternate node exists', async (t) => {
    // Subcase A: Multi-node failover away from a disk-full node that keeps heartbeating `healthy`
    {
      const { dir, dbPath, tracesDir } = makeTmpEnv('leaf-i5204-enospc-failover-');
      t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
      const socketPath = path.join(dir, 'kernel.sock');
      const db = openKernelDb(dbPath);
      const kernel = new KernelServer(db, {
        socketPath,
        tracesDir,
        dataDir: dir,
        idleSweepIntervalMs: 0,
        walCheckpointIntervalMs: 0,
        casGcIntervalMs: 0,
        env: {},
      });

      let gw: Awaited<ReturnType<typeof startGateway>> | undefined;
      let clientFull: LeafNodeClient | undefined;
      let clientHealthy: LeafNodeClient | undefined;

      try {
        await kernel.start();
        gw = await startGateway({
          host: '127.0.0.1',
          port: 0,
          stateDbPath: dbPath,
          socketPath,
          tracesDir,
          nodeTokens: { 'node-full': 'tok-full', 'node-healthy': 'tok-healthy' },
          getNodeDispatchPolicy: () => ({ mode: 'active' }),
          nodeTurnDispatcher: { tickMs: 30, syncPollMs: 20, nackCooldownMs: 60_000 },
          autoDiscoverPlugins: false,
          env: {},
        });
        const { url } = gw.address();
        const wsUrl = url.replace(/^http/, 'ws') + '/ws/node';

        const callsByNode: string[] = [];
        let turn1DoneOnFull = false;

        const uploadOkAnswer = async (token: string, nodeId: string, turnId: string, actorId: string, text: string) => {
          const body = Buffer.from(
            JSON.stringify({
              schemaVersion: 1,
              turnId,
              actorId,
              nodeId,
              runtimeId: 'codex',
              inputBlobRefs: [],
              artifacts: [],
              text,
            }),
          );
          const sha = computeSha256(body);
          const put = await fetch(`${url}/api/node/cas/${sha}`, {
            method: 'PUT',
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/octet-stream' },
            body,
          });
          assert.equal(put.status, 200);
          return sha;
        };

        clientFull = new LeafNodeClient({
          url: wsUrl,
          nodeId: 'node-full',
          authToken: 'tok-full',
          os: 'linux',
          arch: 'x64',
          transportMode: 'remote-cas',
          runtimes: [{ agentType: 'default', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }],
          onTurn: async (turn) => {
            callsByNode.push(`node-full:${turn.turnId}`);
            if (!turn1DoneOnFull) {
              turn1DoneOnFull = true;
              const sha = await uploadOkAnswer('tok-full', 'node-full', turn.turnId, turn.actorId, 'TURN-1-OK');
              return { outcome: 'ok', outputSha256: sha, sessionId: 'sess-on-full' };
            }
            // Disk fills up on turn 2 while node-full keeps reporting healthy heartbeats!
            void clientFull?.flushHeartbeat({ immediate: true });
            return {
              outcome: 'error',
              error: "ENOSPC: no space left on device, write '/tmp/remote-cas/blobs/ab/cd'",
            };
          },
        });
        await clientFull.connect();

        const now = Date.now();
        db.raw
          .prepare(`INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('coord', 'root', 'Coord', 'idle', ?)`)
          .run(now);
        db.raw
          .prepare(
            `INSERT INTO actors (id, kind, name, parent_id, status, model, read_only, workspace_json, updated_at)
             VALUES ('worker-sticky', 'worker', 'StickyWorker', 'coord', 'idle', 'default', 1, '{"kind":"none"}', ?)`,
          )
          .run(now);
        db.raw
          .prepare(
            `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, created_at)
             VALUES ('worker-sticky', 'coord', 'delegate', '{"text":"turn 1 seed sticky session","requiredCapabilities":["linux-x64"]}', 'now', ?, ?)`,
          )
          .run(now, now);

        const selectSummaries = db.raw.prepare(`SELECT summary FROM messages_meta WHERE role = 'assistant' ORDER BY rowid ASC`);
        await waitFor(() => selectSummaries.all().length === 1, 5_000, 'turn 1 completed on node-full');

        // Connect second healthy node BEFORE turn 2 so failover has an alternate healthy remote-cas target
        clientHealthy = new LeafNodeClient({
          url: wsUrl,
          nodeId: 'node-healthy',
          authToken: 'tok-healthy',
          os: 'linux',
          arch: 'x64',
          transportMode: 'remote-cas',
          runtimes: [{ agentType: 'default', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }],
          onTurn: async (turn) => {
            callsByNode.push(`node-healthy:${turn.turnId}`);
            const sha = await uploadOkAnswer('tok-healthy', 'node-healthy', turn.turnId, turn.actorId, 'TURN-2-FAILOVER-OK');
            return { outcome: 'ok', outputSha256: sha };
          },
        });
        await clientHealthy.connect();
        await waitFor(() => gw!.nodeBridge.connectedNodeIds().includes('node-healthy'), 3_000, 'node-healthy registered');

        // Send follow-up turn 2 (without explicit preferredNodeId, so sticky session initially targets node-full)
        const t2 = Date.now();
        db.raw
          .prepare(
            `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, created_at)
             VALUES ('worker-sticky', 'coord', 'message', '{"text":"turn 2 hits ENOSPC on node-full"}', 'now', ?, ?)`,
          )
          .run(t2, t2);

        // Emit periodic healthy heartbeats from node-full to verify cooldown is NOT cleared prematurely
        await sleep(60);
        await clientFull.flushHeartbeat({ immediate: true });

        await waitFor(() => selectSummaries.all().length === 2, 6_000, 'turn 2 failed over and completed on node-healthy');
        const summaries = (selectSummaries.all() as Array<{ summary: string }>).map((r) => r.summary);
        assert.deepEqual(summaries, ['TURN-1-OK', 'TURN-2-FAILOVER-OK']);
        assert.equal(callsByNode.filter((c) => c.startsWith('node-full:')).length, 2, 'node-full tried once on turn 2 then evicted');
        assert.equal(callsByNode.filter((c) => c.startsWith('node-healthy:')).length, 1, 'turn 2 failed over cleanly to node-healthy');
      } finally {
        await clientFull?.close();
        await clientHealthy?.close();
        await gw?.close();
        await kernel.close();
        db.close();
      }
    }

    // Subcase B: Single-node ENOSPC fails fast on first attempt (no retry blackhole) with clear Chinese message
    {
      const { dir, dbPath, tracesDir } = makeTmpEnv('leaf-i5204-enospc-single-');
      t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
      const socketPath = path.join(dir, 'kernel.sock');
      const db = openKernelDb(dbPath);
      const kernel = new KernelServer(db, {
        socketPath,
        tracesDir,
        dataDir: dir,
        idleSweepIntervalMs: 0,
        walCheckpointIntervalMs: 0,
        casGcIntervalMs: 0,
        env: {},
      });

      let gw: Awaited<ReturnType<typeof startGateway>> | undefined;
      let clientOnlyFull: LeafNodeClient | undefined;

      try {
        await kernel.start();
        gw = await startGateway({
          host: '127.0.0.1',
          port: 0,
          stateDbPath: dbPath,
          socketPath,
          tracesDir,
          nodeTokens: { 'node-solo-full': 'tok-solo' },
          getNodeDispatchPolicy: () => ({ mode: 'active' }),
          nodeTurnDispatcher: { tickMs: 30, syncPollMs: 20 },
          autoDiscoverPlugins: false,
          env: {},
        });
        const { url } = gw.address();
        const wsUrl = url.replace(/^http/, 'ws') + '/ws/node';

        let soloAttempts = 0;
        clientOnlyFull = new LeafNodeClient({
          url: wsUrl,
          nodeId: 'node-solo-full',
          authToken: 'tok-solo',
          transportMode: 'remote-cas',
          runtimes: [{ agentType: 'default', maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' }],
          onTurn: async () => {
            soloAttempts += 1;
            return {
              outcome: 'error',
              error: "ENOSPC: no space left on device, write '/var/tmp/leaf-cas/blob.tmp'",
            };
          },
        });
        await clientOnlyFull.connect();

        const now = Date.now();
        db.raw
          .prepare(`INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('coord', 'root', 'Coord', 'idle', ?)`)
          .run(now);
        db.raw
          .prepare(
            `INSERT INTO actors (id, kind, name, parent_id, status, model, read_only, workspace_json, updated_at)
             VALUES ('worker-solo', 'worker', 'SoloWorker', 'coord', 'idle', 'default', 1, '{"kind":"none"}', ?)`,
          )
          .run(now);
        db.raw
          .prepare(
            `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, created_at)
             VALUES ('worker-solo', 'coord', 'remote_turn', '{"text":"run on full single node","preferredNodeId":"node-solo-full"}', 'now', ?, ?)`,
          )
          .run(now, now);

        const selectAssistant = db.raw.prepare(`SELECT summary FROM messages_meta WHERE role = 'assistant'`);
        await waitFor(() => Boolean(selectAssistant.get()), 5_000, 'single-node ENOSPC terminal failure committed');

        assert.equal(soloAttempts, 1, 'single-node ENOSPC must fail fast on attempt 1 without blind retry loop');
        const actorRow = db.raw.prepare(`SELECT status FROM actors WHERE id = 'worker-solo'`).get() as { status: string };
        assert.equal(actorRow.status, 'held');
        const summary = (selectAssistant.get() as { summary: string }).summary;
        assert.match(summary, /远端节点（node-solo-full）磁盘空间不足，任务已暂停等待清理空间。/);
        assert.match(summary, /ENOSPC/);
      } finally {
        await clientOnlyFull?.close();
        await gw?.close();
        await kernel.close();
        db.close();
      }
    }
  });
});

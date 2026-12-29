import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  type HeartbeatTurnResult,
  KernelClient,
  type KernelNotify,
  KernelServer,
  openKernelDb,
} from '../src/index.ts';
import { pollUntil as waitFor } from './helpers/async.ts';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('Kernel concurrency & IPC regressions (F3, F4, F6, F7)', () => {
  it('F3 (P1): in-flight turn.heartbeat after actor.interrupt(cancelPending) retains activeTurns so turn.release persists stoppedApiHistory and wakes sibling inbox', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-f3-hb-race-'));
    const dbPath = path.join(tmp, 'state.db');
    const sockPath = path.join(tmp, 'kernel.sock');
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, {
      socketPath: sockPath,
      groupCommitMs: 1,
      idleSweepIntervalMs: 0,
      logStream: { write: () => {} },
    });

    const wakeups: Array<{ actorId: string; reason: string }> = [];
    server.scheduler.onWakeup((ev) => {
      wakeups.push({ actorId: ev.actorId, reason: ev.reason });
    });

    const client = new KernelClient(sockPath);
    try {
      await server.start();
      await client.connect();

      await client.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle', model: 'mock/test' },
      });
      await client.request({
        op: 'issue.create',
        issue: { id: 'I100', title: 'Scoped interrupt issue', status: 'doing', assigneeId: 'agent1' },
      });

      // 1. Post Owner message on issue I100 and acquire turn
      const issueMsg = await client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'agent1',
          senderId: 'user',
          kind: 'user_message',
          refId: 'I100',
          payload: { text: 'Please investigate I100', issueId: 'I100' },
        },
      });

      const acq = await client.request<{ ok: boolean; leaseEpoch?: number }>({
        op: 'turn.acquire',
        actorId: 'agent1',
        turnId: 'turn-f3-1',
      });
      assert.equal(acq.ok, true);
      assert.ok(acq.leaseEpoch);

      // Enqueue a sibling main-chat `now` message while agent1 is actively running turn-f3-1
      await client.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'agent1',
          senderId: 'worker-sibling',
          kind: 'message',
          readUrgency: 'now',
          payload: { text: 'Sibling main-chat report ready' },
        },
      });

      // 2. Scoped interrupt settles I100's input & marks turn_attempts.status = 'released'
      await client.request({
        op: 'actor.interrupt',
        actorId: 'agent1',
        reason: 'user_stop',
        cancelPending: { issueId: 'I100' },
      });

      // 3. In-flight turn.heartbeat arrives right after actor.interrupt settled turn_attempts
      const hb = (await client.request({
        op: 'turn.heartbeat',
        actorId: 'agent1',
        turnId: 'turn-f3-1',
        leaseEpoch: acq.leaseEpoch,
      })) as HeartbeatTurnResult;
      assert.equal(hb.ok, false);
      if (!hb.ok) {
        assert.equal(hb.reason, 'attempt_terminal');
      }
      assert.equal(
        server.scheduler.getActiveTurn('agent1')?.leaseEpoch,
        acq.leaseEpoch,
        'heartbeatTurn MUST NOT delete activeTurns on attempt_terminal',
      );

      wakeups.length = 0;

      // 4. Runner finishes unwinding and calls turn.release carrying stoppedApiHistory
      const stoppedHistory = {
        expectedContextGeneration: 0,
        messages: [
          {
            id: `inbox:agent1:${issueMsg.inboxSeq}`,
            role: 'user' as const,
            kind: 'user' as const,
            summary: 'Please investigate I100',
            tokenCount: 8,
          },
          {
            id: 'msg:turn-f3-1:partial',
            role: 'assistant' as const,
            kind: 'assistant' as const,
            summary: 'Partial streaming answer before stop...',
            tokenCount: 14,
            meta: { aborted: true },
          },
        ],
      };
      const rel = await client.request<{ released: boolean }>({
        op: 'turn.release',
        actorId: 'agent1',
        turnId: 'turn-f3-1',
        leaseEpoch: acq.leaseEpoch,
        stoppedApiHistory: stoppedHistory,
      });
      assert.equal(rel.released, true);

      const savedMsgs = db.raw
        .prepare(`SELECT id, role FROM messages_meta WHERE actor_id = 'agent1' ORDER BY created_at ASC`)
        .all() as Array<{ id: string; role: string }>;
      assert.deepEqual(
        savedMsgs.map((m) => m.id),
        [`inbox:agent1:${issueMsg.inboxSeq}`, 'msg:turn-f3-1:partial'],
        'stoppedApiHistory user prompt and partial assistant message must be persisted',
      );
      assert.equal(
        wakeups.some((w) => w.actorId === 'agent1' && w.reason === 'turn_released_pending_inbox'),
        true,
        'post-release wakeup must fire for pending sibling inbox message',
      );

      // 5. Defensive fallback branch (!res.released): if activeTurns was already absent,
      //    exact-identity turn.release still idempotently persists stoppedApiHistory & emits post-release wakeup
      const msg2 = await client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'agent1',
          senderId: 'user',
          kind: 'user_message',
          refId: 'I100',
          payload: { text: 'Second stop test', issueId: 'I100' },
        },
      });
      const acq2 = await client.request<{ ok: boolean; leaseEpoch?: number }>({
        op: 'turn.acquire',
        actorId: 'agent1',
        turnId: 'turn-f3-2',
      });
      assert.equal(acq2.ok, true);
      await client.request({
        op: 'actor.interrupt',
        actorId: 'agent1',
        reason: 'user_stop',
        cancelPending: { issueId: 'I100' },
      });
      // Force drop in-memory lease to exercise the `!res.released` fallback path directly
      server.scheduler.releaseTurn('agent1', 'turn-f3-2', Date.now(), acq2.leaseEpoch, true, true);
      wakeups.length = 0;

      const stoppedHistory2 = {
        expectedContextGeneration: 0,
        messages: [
          {
            id: `inbox:agent1:${msg2.inboxSeq}`,
            role: 'user' as const,
            kind: 'user' as const,
            summary: 'Second stop test',
            tokenCount: 6,
          },
          {
            id: 'msg:turn-f3-2:partial',
            role: 'assistant' as const,
            kind: 'assistant' as const,
            summary: 'Fallback partial reply',
            tokenCount: 10,
            meta: { aborted: true },
          },
        ],
      };
      const relFallback1 = await client.request<{ released: boolean }>({
        op: 'turn.release',
        actorId: 'agent1',
        turnId: 'turn-f3-2',
        leaseEpoch: acq2.leaseEpoch,
        stoppedApiHistory: stoppedHistory2,
      });
      assert.equal(relFallback1.released, false);
      // Calling turn.release a second time must be strictly idempotent (zero duplicate rows)
      await client.request({
        op: 'turn.release',
        actorId: 'agent1',
        turnId: 'turn-f3-2',
        leaseEpoch: acq2.leaseEpoch,
        stoppedApiHistory: stoppedHistory2,
      });

      const savedFallback = db.raw
        .prepare(`SELECT id FROM messages_meta WHERE turn_id = 'turn-f3-2' ORDER BY id ASC`)
        .all() as Array<{ id: string }>;
      assert.deepEqual(
        savedFallback.map((m) => m.id),
        [`inbox:agent1:${msg2.inboxSeq}`, 'msg:turn-f3-2:partial'],
      );
      assert.equal(
        wakeups.some((w) => w.actorId === 'agent1' && w.reason === 'turn_released_pending_inbox'),
        true,
        '!res.released fallback must still emit post-release wakeup for undrained sibling mail',
      );
    } finally {
      await client.close();
      await server.close();
      db.close();
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });

  it('F4 (P1): KernelClient.connect() coalesces concurrent connects, and >maxFrameBytes requests/responses never drop shared UDS socket', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-f4-kernel-'));
    const dbPath = path.join(tmp, 'state.db');
    const sockPath = path.join(tmp, 'kernel.sock');
    const db = openKernelDb(dbPath);
    // Use 64 KiB maxFrameBytes so we test both client outbound pre-check and server outbound response guard quickly
    const customMaxBytes = 64 * 1024;
    const server = new KernelServer(db, {
      socketPath: sockPath,
      maxFrameBytes: customMaxBytes,
      groupCommitMs: 1,
      idleSweepIntervalMs: 0,
      logStream: { write: () => {} },
    });

    const client = new KernelClient(sockPath, { maxFrameBytes: customMaxBytes });
    let disconnects = 0;
    client.onClose(() => {
      disconnects += 1;
    });

    try {
      await server.start();

      // 1. 12 concurrent connect() calls must reuse a single in-flight Promise and open exactly 1 UDS socket
      await Promise.all(Array.from({ length: 12 }, () => client.connect()));
      assert.equal(server.getMetrics().activeConnections, 1);

      await client.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle', model: 'mock/test' },
      });

      // Seed 3 inbox items totaling >64 KiB when listed together, while each individual request is <64 KiB
      for (let i = 0; i < 3; i += 1) {
        await client.request({
          op: 'inbox.post',
          message: {
            targetActorId: 'agent1',
            senderId: 'user',
            kind: 'message',
            payload: { text: `chunk-${i}-${'N'.repeat(26 * 1024)}` },
          },
        });
      }

      // 2. Client outbound pre-check: >maxFrameBytes request rejects locally without dropping shared socket
      const siblingPing1 = client.request<{ ts: number }>({ op: 'ping' });
      await assert.rejects(
        () =>
          client.request({
            op: 'inbox.post',
            message: {
              targetActorId: 'agent1',
              senderId: 'user',
              kind: 'message',
              payload: { text: 'Z'.repeat(customMaxBytes + 1024) },
            },
          }),
        (err: unknown) =>
          (err as { code?: string; dispatched?: boolean })?.code === 'FRAME_TOO_LARGE' &&
          (err as { dispatched?: boolean })?.dispatched === false,
      );
      assert.ok((await siblingPing1).ts > 0);
      assert.equal(disconnects, 0, 'oversized client request must not disconnect shared socket');

      // 3. Server outbound response guard: small request (`inbox.list`) producing >maxFrameBytes response
      //    returns structured FRAME_TOO_LARGE for that request id while keeping shared socket alive!
      const [oversizedListOutcome, siblingPing2] = await Promise.allSettled([
        client.request({ op: 'inbox.list', actorId: 'agent1', callerActorId: 'agent1', limit: 50 }),
        client.request<{ ts: number }>({ op: 'ping' }),
      ]);
      assert.equal(oversizedListOutcome.status, 'rejected');
      if (oversizedListOutcome.status === 'rejected') {
        assert.equal((oversizedListOutcome.reason as { code?: string })?.code, 'FRAME_TOO_LARGE');
        assert.match(String(oversizedListOutcome.reason), /exceeded max size/);
      }
      assert.equal(siblingPing2.status, 'fulfilled');
      assert.equal(disconnects, 0, 'oversized server response must not destroy shared socket');
      assert.equal(server.getMetrics().activeConnections, 1);
    } finally {
      await client.close();
      await server.close();
      db.close();
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });

  it('F6 (P1): half_open probe busy returns short retryAfterMs (~2.5s, never 300s) and pushes UDS wakeup on recordSuccess & releaseProbe', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-f6-kernel-'));
    const dbPath = path.join(tmp, 'state.db');
    const sockPath = path.join(tmp, 'kernel.sock');
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, {
      socketPath: sockPath,
      groupCommitMs: 1,
      idleSweepIntervalMs: 0,
      env: {
        LEAF_PROVIDER_CB_THRESHOLD: '1',
        // Short initial open cooldown (80ms) but huge 300s probeTimeoutMs to prove half_open never leaks 300s retryAfterMs!
        LEAF_PROVIDER_CB_PAUSE_MS: '80',
        LEAF_PROVIDER_CB_PROBE_TIMEOUT_MS: '300000',
      },
      logStream: { write: () => {} },
    });

    const runnerClient = new KernelClient(sockPath);
    const notifies: KernelNotify[] = [];
    runnerClient.onNotify((n) => notifies.push(n));

    try {
      await server.start();
      await runnerClient.connect();
      await runnerClient.request({ op: 'runner.hello', runnerId: 'runner-f6', maxConcurrency: 4 });

      for (const id of ['probe-a', 'waiter-b', 'waiter-c']) {
        await runnerClient.request({
          op: 'actor.upsert',
          actor: { id, kind: 'worker', name: id, status: 'idle', model: 'delegate:claude' },
        });
        await runnerClient.request({
          op: 'inbox.post',
          message: { targetActorId: id, senderId: 'agent1', kind: 'message', payload: { text: 'work' } },
        });
      }

      // Trip pool:claude into open, then wait 100ms for transition to half_open
      await runnerClient.request({
        op: 'actor.quarantine',
        actorId: 'probe-a',
        reason: 'HTTP 503 service_unavailable',
        fatal: false,
        backoffMs: 10,
        faultDomain: 'provider_outage',
      });
      await waitFor(
        () => server.scheduler.getProviderCircuitStatus('pool:claude').state === 'half_open',
        2_000,
      );

      // 1. probe-a claims the single half_open probe slot
      const acqA1 = await runnerClient.request<{ ok: boolean; leaseEpoch?: number }>({
        op: 'turn.acquire',
        actorId: 'probe-a',
        turnId: 'turn-probe-1',
      });
      assert.equal(acqA1.ok, true);

      // 2. waiter-b hits half_open single-probe contention -> MUST get short retryAfterMs (<= 5s), NOT 300_000ms!
      const acqB1 = await runnerClient.request<{
        ok: boolean;
        reason?: string;
        circuitState?: string;
        retryAfterMs?: number;
      }>({
        op: 'turn.acquire',
        actorId: 'waiter-b',
        turnId: 'turn-waiter-b1',
      });
      assert.equal(acqB1.ok, false);
      assert.equal(acqB1.reason, 'provider_circuit_open');
      assert.equal(acqB1.circuitState, 'half_open');
      assert.ok(
        (acqB1.retryAfterMs ?? 0) > 0 && (acqB1.retryAfterMs ?? 0) <= 5_000,
        `expected short half_open retryAfterMs <= 5000ms, got ${acqB1.retryAfterMs}`,
      );

      notifies.length = 0;

      // 3. probe-a cancels locally (outcome: 'interrupted' -> releaseProbe) -> waiter-b receives UDS recovery wakeup!
      await runnerClient.request({
        op: 'turn.release',
        actorId: 'probe-a',
        turnId: 'turn-probe-1',
        leaseEpoch: acqA1.leaseEpoch,
        outcome: 'interrupted',
        failureReason: 'user_stop',
      });
      await waitFor(
        () =>
          notifies.some(
            (n) =>
              n.event === 'wakeup' &&
              n.actorId === 'waiter-b' &&
              (n as { reason?: string }).reason === 'provider_circuit_recovered',
          ),
        2_000,
      );

      // 4. waiter-b now claims the vacated half_open probe slot; waiter-c gets queued behind waiter-b
      const acqB2 = await runnerClient.request<{ ok: boolean; leaseEpoch?: number }>({
        op: 'turn.acquire',
        actorId: 'waiter-b',
        turnId: 'turn-probe-2',
      });
      assert.equal(acqB2.ok, true);

      const acqC1 = await runnerClient.request<{ ok: boolean; circuitState?: string; retryAfterMs?: number }>({
        op: 'turn.acquire',
        actorId: 'waiter-c',
        turnId: 'turn-waiter-c1',
      });
      assert.equal(acqC1.ok, false);
      assert.equal(acqC1.circuitState, 'half_open');

      notifies.length = 0;

      // 5. waiter-b probe commits completed turn -> circuit closes AND waiter-c immediately gets UDS recovery wakeup!
      await runnerClient.request({
        op: 'boundary.commit',
        boundary: {
          actorId: 'waiter-b',
          turnId: 'turn-probe-2',
          leaseEpoch: acqB2.leaseEpoch,
          actorStatus: 'idle',
          idempotencyKey: 'idem-f6-probe-2',
          turnAttemptSettlement: { status: 'completed' },
        },
      });
      await runnerClient.request({
        op: 'turn.release',
        actorId: 'waiter-b',
        turnId: 'turn-probe-2',
        leaseEpoch: acqB2.leaseEpoch,
      });
      assert.equal(server.scheduler.getProviderCircuitStatus('pool:claude').state, 'closed');
      await waitFor(
        () =>
          notifies.some(
            (n) =>
              n.event === 'wakeup' &&
              n.actorId === 'waiter-c' &&
              (n as { reason?: string }).reason === 'provider_circuit_recovered',
          ),
        2_000,
      );

      // 6. actor.resume pushes UDS actor_resumed notify to subscribed Runners without double-firing scheduler.onWakeup
      await runnerClient.request({ op: 'actor.hold', actorId: 'waiter-c', reason: 'maintenance' });
      notifies.length = 0;
      const schedulerWakeups: Array<{ actorId: string; reason: string }> = [];
      const unsubWakeup = server.scheduler.onWakeup((ev) => schedulerWakeups.push(ev));
      try {
        await runnerClient.request({ op: 'actor.resume', actorId: 'waiter-c' });
        await waitFor(
          () =>
            notifies.some(
              (n) =>
                n.event === 'wakeup' &&
                n.actorId === 'waiter-c' &&
                (n as { reason?: string }).reason === 'actor_resumed',
            ),
          2_000,
        );
        const resumedWakeups = schedulerWakeups.filter((w) => w.actorId === 'waiter-c');
        assert.equal(resumedWakeups.length, 1);
        assert.equal(resumedWakeups[0]!.reason, 'inbox');
      } finally {
        unsubWakeup();
      }
    } finally {
      await runnerClient.close();
      await server.close();
      db.close();
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });

  it('F7 (P2): connection-level ping never renews per-turn leases on a multiplexed UDS connection', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-f7-ping-'));
    const dbPath = path.join(tmp, 'state.db');
    const sockPath = path.join(tmp, 'kernel.sock');
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, {
      socketPath: sockPath,
      defaultTurnLeaseTtlMs: 140,
      groupCommitMs: 1,
      idleSweepIntervalMs: 0,
      logStream: { write: () => {} },
    });

    const sharedConn = new KernelClient(sockPath);
    try {
      await server.start();
      await sharedConn.connect();

      for (const id of ['slot-healthy', 'slot-frozen']) {
        await sharedConn.request({
          op: 'actor.upsert',
          actor: { id, kind: 'worker', name: id, status: 'idle', model: 'delegate:codex' },
        });
      }

      const acqHealthy = await sharedConn.request<{ ok: boolean; leaseEpoch?: number }>({
        op: 'turn.acquire',
        actorId: 'slot-healthy',
        turnId: 't-healthy',
      });
      const acqFrozen = await sharedConn.request<{ ok: boolean; leaseEpoch?: number }>({
        op: 'turn.acquire',
        actorId: 'slot-frozen',
        turnId: 't-frozen',
      });
      assert.equal(acqHealthy.ok, true);
      assert.equal(acqFrozen.ok, true);

      const frozenInitialExpiresAt = server.scheduler.getActiveTurn('slot-frozen')?.expiresAt;
      assert.ok(frozenInitialExpiresAt);

      // Repeatedly ping on the shared connection while ONLY slot-healthy sends per-turn heartbeats
      for (let i = 0; i < 6; i += 1) {
        await sleep(35);
        await sharedConn.request({ op: 'ping' });
        await sharedConn.request({
          op: 'turn.heartbeat',
          actorId: 'slot-healthy',
          turnId: 't-healthy',
          leaseEpoch: acqHealthy.leaseEpoch,
        });
      }

      await waitFor(() => server.scheduler.getActiveTurn('slot-frozen') === undefined, 2_000);
      assert.equal(
        server.scheduler.getMetrics().totalLeaseExpirations,
        1,
        'frozen slot must expire despite continuous connection-level pings',
      );
      assert.equal(
        server.scheduler.getActiveTurn('slot-healthy')?.leaseEpoch,
        acqHealthy.leaseEpoch,
        'heartbeating sibling slot on the same connection remains active',
      );
    } finally {
      await sharedConn.close();
      await server.close();
      db.close();
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });
});

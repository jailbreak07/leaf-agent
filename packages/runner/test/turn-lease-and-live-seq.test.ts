import assert from 'node:assert/strict';
import net from 'node:net';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { afterEach, describe, it, mock } from 'node:test';
import { KernelClient, KernelServer, openKernelDb, startKernel, type BoundaryRequest, type LiveEvent } from '../../kernel/src/index.ts';
import {
  BoundaryClient,
  DEFAULT_ACQUIRE_TURN_RPC_TIMEOUT_MS,
  DEFAULT_BOUNDARY_RPC_TIMEOUT_MS,
  DEFAULT_RELEASE_TURN_RPC_TIMEOUT_MS,
  INTERNAL_WORKLOG_META,
  LiveEventPublisher,
  ProtocolError,
  ReadOnlyLocalStore,
  resolveLiveTurnMainInputSeq,
  runTurnLoop,
  type AgyCliProcessExecutor,
  type ModelProvider,
} from '../src/index.ts';
import { getBoundaryCommitInterruptedReason } from '../src/boundary-client.ts';
import { finishToolCall, startToolCall } from '../src/pi-core/calls.ts';
import { classifyReleaseTurnOutcome } from '../src/release-turn-outcome.ts';
import type { RunnerToolExecutor } from '../src/runner-loop.ts';
import { TurnReleaseReconciler } from '../src/turn-release-reconciler.ts';
import { commitBoundaryWithConflictRecovery, flushSpendReconciliationFallback } from '../src/turn-settlement-core.ts';
import {
  isSpendReconciliationWatermarkRejectedError,
  readUnconfirmedSpendLedger,
  resolveUnconfirmedSpendLedgerPath,
} from '../src/unconfirmed-spend-ledger.ts';
import { sleep, waitFor } from './helpers/async.ts';
import { createTestKernel } from './helpers/kernel.ts';
import { makeTmpDir, withTmpDir } from './helpers/tmp.ts';

describe('Bounded turn.acquire RPC Timeout, Hung UDS Reset & Recovery', () => {
  it('arms finite default timers, times out hung turn.acquire, closes the hung UDS socket, and reconnects cleanly', async () => {
    assert.equal(DEFAULT_ACQUIRE_TURN_RPC_TIMEOUT_MS, 15_000);
    assert.equal(DEFAULT_RELEASE_TURN_RPC_TIMEOUT_MS, 15_000);
    assert.equal(DEFAULT_BOUNDARY_RPC_TIMEOUT_MS, 30_000);

    await withTmpDir('leaf-acquire-mock-', async (tmp) => {
      const sockPath = path.join(tmp, 'mock-kernel.sock');
      let blackhole = true;
      const receivedFrames: Array<{ op?: string; id?: string; actorId?: string; turnId?: string }> = [];
      const serverSockets = new Set<net.Socket>();
      let serverObservedCloseCount = 0;

      const mockServer = net.createServer((sock) => {
        serverSockets.add(sock);
        let buf = '';
        sock.on('error', () => {});
        sock.on('close', () => {
          serverSockets.delete(sock);
          serverObservedCloseCount += 1;
        });
        sock.on('data', (chunk) => {
          buf += chunk.toString('utf8');
          let nl = buf.indexOf('\n');
          while (nl !== -1) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (line.length > 0) {
              const frame = JSON.parse(line) as { op?: string; id?: string; actorId?: string; turnId?: string };
              receivedFrames.push(frame);
              if (!blackhole && frame.id) {
                if (frame.op === 'turn.acquire') {
                  sock.write(`${JSON.stringify({ id: frame.id, ok: true, data: { ok: true, leaseEpoch: 2, claimedInboxSeqs: [] } })}\n`);
                } else if (frame.op === 'ping') {
                  sock.write(`${JSON.stringify({ id: frame.id, ok: true, data: { ts: Date.now(), seq: 1 } })}\n`);
                }
              }
            }
            nl = buf.indexOf('\n');
          }
        });
      });

      await new Promise<void>((resolve, reject) => {
        mockServer.once('error', reject);
        mockServer.listen(sockPath, () => resolve());
      });

      try {
        const probeClient = new BoundaryClient(sockPath);
        await probeClient.connect();
        try {
          const pendingAcquire = probeClient.acquireTurn('actor-probe', 'turn-probe-1');
          const pendingPing = probeClient.ping();
          assert.equal(probeClient.pendingCount, 2);
          const pendingMap = (probeClient as unknown as { pending: Map<string, { timer?: ReturnType<typeof setTimeout> }> }).pending;
          for (const entry of pendingMap.values()) assert.ok(entry.timer !== undefined);
          const closeProbe = probeClient.close();
          await Promise.all([
            assert.rejects(() => pendingAcquire, (err: unknown) => err instanceof ProtocolError && err.code === 'CLOSED'),
            assert.rejects(() => pendingPing, (err: unknown) => err instanceof ProtocolError && err.code === 'CLOSED'),
            closeProbe,
          ]);
        } finally {
          await probeClient.close();
        }

        receivedFrames.length = 0;
        serverObservedCloseCount = 0;

        const client = new BoundaryClient(sockPath);
        const disconnectReasons: string[] = [];
        const unsubDisconnect = client.onDisconnect((reason) => disconnectReasons.push(reason));
        await client.connect();
        try {
          const startedAt = Date.now();
          const acquirePromise = client.acquireTurn('actor-hang', 'turn-hang-1', { timeoutMs: 80 });
          const siblingPingPromise = client.ping();

          await assert.rejects(() => acquirePromise, (err: unknown) => err instanceof ProtocolError && err.code === 'RPC_TIMEOUT');
          assert.ok(Date.now() - startedAt < 1_500);
          await assert.rejects(() => siblingPingPromise, (err: unknown) => err instanceof ProtocolError && err.code === 'CLOSED');

          assert.equal(client.isConnected(), false);
          assert.equal(client.pendingCount, 0);
          assert.equal(disconnectReasons.length, 1);
          assert.match(disconnectReasons[0] ?? '', /turn\.acquire.*timed out/);

          await waitFor(() => serverObservedCloseCount >= 1 && serverSockets.size === 0, 1_000, 'server observes hung client socket close');
          await sleep(30);
          assert.equal(disconnectReasons.length, 1);
          assert.ok(receivedFrames.some((f) => f.op === 'turn.acquire' && f.actorId === 'actor-hang'));

          blackhole = false;
          await client.ensureConnected();
          assert.equal(client.isConnected(), true);
          const recovered = await client.acquireTurn('actor-hang', 'turn-recovered-2');
          assert.equal(recovered.ok, true);
          if (recovered.ok) assert.equal(recovered.leaseEpoch, 2);
        } finally {
          unsubDisconnect();
          await client.close();
        }
      } finally {
        for (const s of serverSockets) s.destroy();
        await new Promise<void>((resolve) => mockServer.close(() => resolve()));
      }
    });
  });

  it('resets the socket after both generic and releaseTurn RPC timeouts', async () => {
    await withTmpDir('leaf-acquire-generic-', async (tmp) => {
      const sockPath = path.join(tmp, 'blackhole.sock');
      const serverSockets = new Set<net.Socket>();
      const mockServer = net.createServer((sock) => {
        serverSockets.add(sock);
        sock.on('error', () => {});
        sock.on('close', () => serverSockets.delete(sock));
        sock.resume();
      });
      await new Promise<void>((resolve, reject) => {
        mockServer.once('error', reject);
        mockServer.listen(sockPath, () => resolve());
      });

      const client = new BoundaryClient(sockPath, { defaultTimeoutMs: 70 });
      await client.connect();
      try {
        await assert.rejects(
          () => client.request({ op: 'actor.quarantine', actorId: 'a1', reason: 'test' }),
          (err: unknown) => err instanceof ProtocolError && err.code === 'RPC_TIMEOUT',
        );
        assert.equal(client.pendingCount, 0);
        assert.equal(client.isConnected(), false);

        await assert.rejects(
          () => client.releaseTurn('a1', 't1', 1, { timeoutMs: 60 }),
          (err: unknown) => err instanceof ProtocolError && err.code === 'RPC_TIMEOUT',
        );
        assert.equal(client.pendingCount, 0);
        assert.equal(client.isConnected(), false);
      } finally {
        await client.close();
        for (const s of serverSockets) s.destroy();
        await new Promise<void>((resolve) => mockServer.close(() => resolve()));
      }
    });
  });

  it('reclaims Kernel-accepted lease on lost turn.acquire reply so same actor executes cleanly after reconnect', async () => {
    const k = await createTestKernel('leaf-acquire-reclaim-', {
      groupCommitMs: 2, idleSweepIntervalMs: 0, walCheckpointIntervalMs: 0, casGcIntervalMs: 0,
    });
    const proxySock = path.join(k.dir, 'proxy-kernel.sock');

    let dropAcquireReplies = true;
    let forwardedAcquires = 0;
    let droppedAcquireReplies = 0;
    let proxyObservedClientCloses = 0;
    const proxySockets = new Set<net.Socket>();

    const proxyServer = net.createServer((clientSock) => {
      const upstream = net.createConnection(k.sockPath);
      proxySockets.add(clientSock);
      proxySockets.add(upstream);
      const acquireReqIds = new Set<string>();
      let c2sBuf = '';
      let s2cBuf = '';
      clientSock.on('error', () => {});
      upstream.on('error', () => {});

      clientSock.on('data', (chunk) => {
        c2sBuf += chunk.toString('utf8');
        let nl = c2sBuf.indexOf('\n');
        while (nl !== -1) {
          const line = c2sBuf.slice(0, nl);
          c2sBuf = c2sBuf.slice(nl + 1);
          if (line.trim()) {
            const parsed = JSON.parse(line) as { op?: string; id?: string };
            if (parsed.op === 'turn.acquire' && parsed.id) {
              forwardedAcquires += 1;
              acquireReqIds.add(parsed.id);
            }
            upstream.write(`${line}\n`);
          }
          nl = c2sBuf.indexOf('\n');
        }
      });

      upstream.on('data', (chunk) => {
        s2cBuf += chunk.toString('utf8');
        let nl = s2cBuf.indexOf('\n');
        while (nl !== -1) {
          const line = s2cBuf.slice(0, nl);
          s2cBuf = s2cBuf.slice(nl + 1);
          if (line.trim()) {
            const parsed = JSON.parse(line) as { id?: string };
            if (dropAcquireReplies && parsed.id && acquireReqIds.has(parsed.id)) {
              droppedAcquireReplies += 1;
            } else {
              clientSock.write(`${line}\n`);
            }
          }
          nl = s2cBuf.indexOf('\n');
        }
      });

      clientSock.once('close', () => { proxySockets.delete(clientSock); proxyObservedClientCloses += 1; upstream.destroy(); });
      upstream.once('close', () => { proxySockets.delete(upstream); clientSock.destroy(); });
    });

    await new Promise<void>((resolve, reject) => {
      proxyServer.once('error', reject);
      proxyServer.listen(proxySock, () => resolve());
    });

    const sharedClient = new BoundaryClient(proxySock);
    try {
      await k.client.upsertActor({ id: 'actor-i3858', kind: 'worker', name: 'I3858 Worker', status: 'idle', model: 'mock/leaf-agent', budgetCents: 500 });
      const posted = await k.client.postInbox({ targetActorId: 'actor-i3858', senderId: 'user', kind: 'input', payload: { text: 'run after acquire timeout recovery' } });
      await sharedClient.connect();

      const providerInvocations: string[] = [];
      let currentLabel = 'turn-1';
      const provider: ModelProvider = {
        kind: 'mock',
        async generate() {
          providerInvocations.push(currentLabel);
          return { text: `completed:${currentLabel}`, stopReason: 'stop', toolCalls: [], usage: { inputTokens: 100, outputTokens: 20, costCents: 1 }, finishReason: 'stop' };
        },
      };

      const slotAbort = new AbortController();
      const unsubDc = sharedClient.onDisconnect((reason) => {
        if (!slotAbort.signal.aborted) slotAbort.abort(`kernel_uds_disconnected:${reason}`);
      });

      const t1Start = Date.now();
      const summary1 = await runTurnLoop({
        dbPath: k.dbPath, tracesDir: k.tracesDir, socketPath: proxySock,
        actorId: 'actor-i3858', sessionId: 'sess-i3858-1', turnId: 'turn-i3858-1',
        provider, existingStore: k.store, existingClient: sharedClient,
        externalSignal: slotAbort.signal, acquireTurnTimeoutMs: 120,
      });
      unsubDc();

      assert.ok(Date.now() - t1Start < 2_000);
      assert.equal(summary1.status, 'interrupted');
      assert.match(summary1.reason ?? '', /^kernel_uds_disconnected:.*turn\.acquire.*timed out/);
      assert.equal(forwardedAcquires, 1);
      assert.equal(droppedAcquireReplies, 1);
      assert.equal(providerInvocations.length, 0);
      assert.equal(sharedClient.isConnected(), false);

      await waitFor(
        () => proxyObservedClientCloses >= 1 && k.server.scheduler.getActiveTurn('actor-i3858') === undefined,
        2_000,
        'Kernel disconnect recovery reclaims turn-1 lease',
      );
      const attempt1 = k.db.raw.prepare(`SELECT status FROM turn_attempts WHERE actor_id = ? AND turn_id = ?`).get('actor-i3858', 'turn-i3858-1') as { status: string } | undefined;
      assert.equal(attempt1?.status, 'interrupted');

      dropAcquireReplies = false;
      currentLabel = 'turn-2';
      await sharedClient.ensureConnected();
      assert.equal(sharedClient.isConnected(), true);

      const summary2 = await runTurnLoop({
        dbPath: k.dbPath, tracesDir: k.tracesDir, socketPath: proxySock,
        actorId: 'actor-i3858', sessionId: 'sess-i3858-2', turnId: 'turn-i3858-2',
        provider, existingStore: k.store, existingClient: sharedClient, acquireTurnTimeoutMs: 1_000,
      });
      assert.equal(summary2.status, 'completed', `${summary2.status} (${summary2.reason})`);
      assert.deepEqual(summary2.drainedInboxSeqs, [posted.inboxSeq]);
      assert.deepEqual(providerInvocations, ['turn-2']);
      assert.equal(k.server.scheduler.getActiveTurn('actor-i3858'), undefined);
    } finally {
      await sharedClient.close().catch(() => {});
      for (const s of proxySockets) s.destroy();
      await new Promise<void>((resolve) => proxyServer.close(() => resolve()));
      await k.cleanup();
    }
  });

  it('frees all saturated concurrent slots when multiple turns share a blackholed UDS connection', async () => {
    await withTmpDir('leaf-acquire-multi-slot-', async (tmp) => {
      const dbPath = path.join(tmp, 'state.db');
      const tracesDir = path.join(tmp, 'traces');
      const sockPath = path.join(tmp, 'blackhole.sock');

      const db = openKernelDb(dbPath);
      const seedServer = new KernelServer(db, {
        socketPath: path.join(tmp, 'seed.sock'), tracesDir, groupCommitMs: 2,
        idleSweepIntervalMs: 0, walCheckpointIntervalMs: 0, casGcIntervalMs: 0,
      });
      await seedServer.start();
      await seedServer.close();
      db.close();

      let serverObservedCloses = 0;
      const serverSockets = new Set<net.Socket>();
      const blackholeServer = net.createServer((sock) => {
        serverSockets.add(sock);
        sock.on('error', () => {});
        sock.on('close', () => { serverSockets.delete(sock); serverObservedCloses += 1; });
        sock.resume();
      });
      await new Promise<void>((resolve, reject) => {
        blackholeServer.once('error', reject);
        blackholeServer.listen(sockPath, () => resolve());
      });

      const sharedClient = new BoundaryClient(sockPath);
      const ro = new ReadOnlyLocalStore({ dbPath, tracesDir });
      await sharedClient.connect();

      try {
        let inFlightSlots = 2;
        const startedAt = Date.now();
        const [s1, s2] = await Promise.all([
          runTurnLoop({
            dbPath, tracesDir, socketPath: sockPath, actorId: 'slot-actor-1', sessionId: 'sess-slot-1', turnId: 'turn-slot-1',
            existingStore: ro, existingClient: sharedClient, acquireTurnTimeoutMs: 100,
          }).finally(() => { inFlightSlots -= 1; }),
          runTurnLoop({
            dbPath, tracesDir, socketPath: sockPath, actorId: 'slot-actor-2', sessionId: 'sess-slot-2', turnId: 'turn-slot-2',
            existingStore: ro, existingClient: sharedClient, acquireTurnTimeoutMs: 100,
          }).finally(() => { inFlightSlots -= 1; }),
        ]);

        assert.ok(Date.now() - startedAt < 2_000);
        assert.equal(inFlightSlots, 0);
        assert.equal(s1.status, 'failed');
        assert.equal(s2.status, 'failed');
        assert.match(s1.reason ?? '', /^acquire_failed:/);
        assert.match(s2.reason ?? '', /^acquire_failed:/);
        assert.equal(sharedClient.isConnected(), false);
        assert.equal(sharedClient.pendingCount, 0);

        await waitFor(() => serverObservedCloses >= 1 && serverSockets.size === 0, 1_000, 'blackhole server observes hung socket close');
      } finally {
        ro.close();
        await sharedClient.close().catch(() => {});
        for (const s of serverSockets) s.destroy();
        await new Promise<void>((resolve) => blackholeServer.close(() => resolve()));
      }
    });
  });
});

describe('Live Turn Frame mainInputSeq Attribution', () => {
  it('resolveLiveTurnMainInputSeq selects latest main-chat Owner seq and ignores worker/timer/issue/CC/synthetic entries', () => {
    assert.equal(resolveLiveTurnMainInputSeq([{ seq: 11, senderId: 'user', kind: 'user_message', refId: null, payload: { text: 'hello' } }]), 11);
    assert.equal(
      resolveLiveTurnMainInputSeq([
        { seq: 25, senderId: 'owner', kind: 'message', refId: null, payload: { text: 'hi' } },
        { seq: 19, senderId: 'im:feishu:ou_abc', kind: 'user_message', refId: null, payload: { text: 'earlier' } },
      ]),
      25,
    );
    assert.equal(
      resolveLiveTurnMainInputSeq([{ seq: 31, senderId: 'im:feishu:ou_abc', kind: 'user_message', refId: 'om_reply_99', payload: { text: 'reply' } }]),
      31,
    );
    assert.equal(
      resolveLiveTurnMainInputSeq([
        { seq: 40, senderId: 'worker-1', kind: 'message', refId: null, payload: { text: 'done' } },
        { seq: 41, senderId: 'worker-2', kind: 'user_message', refId: null, payload: { text: 'spoofed' } },
      ]),
      undefined,
    );
    assert.equal(
      resolveLiveTurnMainInputSeq([
        { seq: 50, senderId: 'user', kind: 'alarm', refId: null, payload: { text: 'wake' } },
        { seq: 51, senderId: 'user', kind: 'idle_sweep', refId: null, payload: {} },
        { seq: 52, senderId: 'user', kind: 'wait.satisfied', refId: null, payload: {} },
        { seq: 53, senderId: 'user', kind: 'settings.update', refId: null, payload: {} },
        { seq: 54, senderId: 'user', kind: 'issue.closed', refId: null, payload: {} },
        { seq: 55, senderId: 'user', kind: 'compact', refId: null, payload: {} },
      ]),
      undefined,
    );
    assert.equal(
      resolveLiveTurnMainInputSeq([
        { seq: 60, senderId: 'user', kind: 'user_message', refId: null, payload: { issueId: 'I3846', text: 'in issue' } },
        { seq: 61, senderId: 'user', kind: 'issue_say', refId: 'I3846', payload: { text: 'comment' } },
        { seq: 62, senderId: 'user', kind: 'user_message', refId: 'I3846', payload: { text: 'ref only' } },
        { seq: 63, senderId: 'user', kind: 'issue.approved', refId: null, payload: { text: 'ok' } },
      ]),
      undefined,
    );
    assert.equal(resolveLiveTurnMainInputSeq([{ seq: 70, senderId: 'user', kind: 'user_message', refId: null, payload: { cc: true, text: 'fyi' } }]), undefined);
    assert.equal(
      resolveLiveTurnMainInputSeq([
        { seq: 81, senderId: 'user', kind: 'user_message', refId: null, payload: { text: 'first main msg' } },
        { seq: 85, senderId: 'user', kind: 'user_message', refId: null, payload: { text: 'second main msg' } },
        { seq: 88, senderId: 'worker-alpha', kind: 'message', refId: null, payload: { text: 'worker report' } },
        { seq: 89, senderId: 'user', kind: 'user_message', refId: null, payload: { cc: true, text: 'cc copy' } },
        { seq: 90, senderId: 'user', kind: 'issue_say', refId: 'I3846', payload: { issueId: 'I3846', text: 'issue note' } },
      ]),
      85,
    );
  });

  it('LiveEventPublisher attaches meta.mainInputSeq to both normal and delta frames only when defined', () => {
    const published: LiveEvent[] = [];
    const fakeClient = { publishLive(ev: LiveEvent) { published.push(ev); } } as unknown as BoundaryClient;

    const pubWithSeq = new LiveEventPublisher(fakeClient, 'root', 'turn-1', 0, null);
    pubWithSeq.setMainInputSeq(42);
    assert.equal(pubWithSeq.getMainInputSeq(), 42);
    pubWithSeq.emit({ kind: 'status', text: 'running' });
    pubWithSeq.emitDelta('thinking', 'plan...');
    pubWithSeq.emitDelta('token', 'hello', INTERNAL_WORKLOG_META);
    pubWithSeq.emit({ kind: 'tool_start', toolName: 'bash', meta: { callId: 'c1' } });
    pubWithSeq.emitDelta('tool_stdout', 'ok\n');
    pubWithSeq.emit({ kind: 'status', text: 'completed' });
    pubWithSeq.close();

    assert.equal(published.length, 6);
    for (const ev of published) {
      assert.equal(ev.meta?.mainInputSeq, 42);
      assert.equal(ev.meta?.issueId, null);
    }
    assert.equal(published[2]!.meta?.internal, true);
    assert.equal(published[2]!.meta?.channel, 'worklog');
    assert.equal(published[3]!.meta?.callId, 'c1');

    published.length = 0;
    const pubWithoutSeq = new LiveEventPublisher(fakeClient, 'root', 'turn-2', 0, 'I3846');
    pubWithoutSeq.setMainInputSeq(undefined);
    assert.equal(pubWithoutSeq.getMainInputSeq(), undefined);
    pubWithoutSeq.emit({ kind: 'status', text: 'running' });
    pubWithoutSeq.emitDelta('thinking', 'working...');
    pubWithoutSeq.emitDelta('token', 'reply');
    pubWithoutSeq.emit({ kind: 'status', text: 'completed' });
    pubWithoutSeq.close();

    assert.equal(published.length, 4);
    for (const ev of published) {
      assert.equal(Object.prototype.hasOwnProperty.call(ev.meta ?? {}, 'mainInputSeq'), false);
      assert.equal(ev.meta?.issueId, 'I3846');
    }
  });

  it('runTurnLoop propagates meta.mainInputSeq for pure main-chat, omits for worker/timer/issue/CC, and selects Owner seq for mixed claims', async () => {
    const k = await createTestKernel('leaf-live-main-seq-', { groupCommitMs: 2 });
    const liveClient = new KernelClient(k.sockPath);
    const capturedLive: LiveEvent[] = [];
    let unsub: (() => void) | null = null;

    const waitForFrames = async (turnId: string, minCount: number): Promise<LiveEvent[]> => {
      const deadline = Date.now() + 2_000;
      while (Date.now() < deadline) {
        const frames = capturedLive.filter((e) => e.turnId === turnId);
        if (frames.length >= minCount && frames.some((e) => e.kind === 'status' && e.text === 'completed')) return frames;
        await sleep(15);
      }
      return capturedLive.filter((e) => e.turnId === turnId);
    };

    const makeExecutor = (label: string): AgyCliProcessExecutor => async (req) => {
      req.onEvent({ type: 'thinking', text: `thinking:${label}`, ts: Date.now() });
      req.onEvent({ type: 'tool_start', toolName: 'bash', callId: `tc-${label}`, ts: Date.now() });
      req.onEvent({ type: 'tool_end', toolName: 'bash', callId: `tc-${label}`, output: { exitCode: 0 }, ts: Date.now() });
      req.onEvent({ type: 'text_delta', text: `reply:${label}`, ts: Date.now() });
      req.onEvent({ type: 'result', text: `reply:${label}`, ts: Date.now() });
      return { exitCode: 0, signal: null, timedOut: false, aborted: false, stderr: '', durationMs: 10 };
    };

    const runRootTurn = (label: string) =>
      runTurnLoop({
        dbPath: k.dbPath, tracesDir: k.tracesDir, socketPath: k.sockPath,
        actorId: 'root', sessionId: `s-main-seq-${label}`, runtimeMode: 'agy-cli', agyCliExecutor: makeExecutor(label),
      });

    try {
      await liveClient.connect();
      await liveClient.request({ op: 'live.subscribe' });
      unsub = liveClient.onLive((ev) => { if (ev && typeof ev.turnId === 'string') capturedLive.push(ev); });
      await k.client.upsertActor({ id: 'root', kind: 'root', name: 'Master', status: 'idle', workDir: k.dir, budgetCents: 10_000 });

      // A. Pure main-chat Owner trigger
      const ownerMsg = await k.client.postInbox({ targetActorId: 'root', senderId: 'user', kind: 'user_message', readUrgency: 'now', payload: { text: 'Main chat request' } });
      const resOwner = await runRootTurn('owner');
      assert.equal(resOwner.status, 'completed');
      const ownerFrames = await waitForFrames(resOwner.turnId, 4);
      assert.ok(ownerFrames.some((f) => f.kind === 'status' && f.text === 'running'));
      assert.ok(ownerFrames.some((f) => f.kind === 'thinking' || f.kind === 'token'));
      assert.ok(ownerFrames.some((f) => f.kind === 'tool_start'));
      assert.ok(ownerFrames.some((f) => f.kind === 'status' && f.text === 'completed'));
      for (const f of ownerFrames) assert.equal(f.meta?.mainInputSeq, ownerMsg.inboxSeq);

      // B/C. Pure worker and timer triggers omit meta.mainInputSeq
      for (const [label, msg] of [
        ['worker', { senderId: 'worker-42', kind: 'message', payload: { text: 'Worker completed build' } }],
        ['timer', { senderId: 'user', kind: 'alarm', payload: { text: 'Scheduled check-in' } }],
      ] as const) {
        await k.client.postInbox({ targetActorId: 'root', readUrgency: 'now', ...msg });
        const res = await runRootTurn(label);
        assert.equal(res.status, 'completed');
        const frames = await waitForFrames(res.turnId, 3);
        assert.ok(frames.length >= 3);
        for (const f of frames) assert.equal(Object.prototype.hasOwnProperty.call(f.meta ?? {}, 'mainInputSeq'), false);
      }

      // D. Pure Issue trigger omits meta.mainInputSeq and preserves issueId
      await k.client.postInbox({
        targetActorId: 'root', senderId: 'user', kind: 'issue_say', refId: 'I3846', readUrgency: 'now',
        payload: { text: 'Issue thread update', issueId: 'I3846' },
      });
      const resIssue = await runRootTurn('issue');
      assert.equal(resIssue.status, 'completed');
      const issueFrames = await waitForFrames(resIssue.turnId, 3);
      assert.ok(issueFrames.length >= 3);
      for (const f of issueFrames) {
        assert.equal(Object.prototype.hasOwnProperty.call(f.meta ?? {}, 'mainInputSeq'), false);
        assert.equal(f.meta?.issueId, 'I3846');
      }

      // E. Pure CC trigger omits meta.mainInputSeq
      await k.client.postInbox({
        targetActorId: 'root', senderId: 'user', kind: 'user_message', readUrgency: 'now',
        payload: { cc: true, text: 'FYI passive copy' },
      });
      const resCc = await runRootTurn('cc');
      assert.equal(resCc.status, 'completed');
      const ccFrames = await waitForFrames(resCc.turnId, 3);
      assert.ok(ccFrames.length >= 3);
      for (const f of ccFrames) assert.equal(Object.prototype.hasOwnProperty.call(f.meta ?? {}, 'mainInputSeq'), false);

      // F. Mixed claim (main-chat Owner + newer Worker report) carries Owner seq
      const mixedOwner = await k.client.postInbox({ targetActorId: 'root', senderId: 'user', kind: 'user_message', readUrgency: 'now', payload: { text: 'Owner question in mixed batch' } });
      const mixedWorker = await k.client.postInbox({ targetActorId: 'root', senderId: 'worker-99', kind: 'message', readUrgency: 'now', payload: { text: 'Worker report in same batch' } });
      assert.ok(mixedWorker.inboxSeq > mixedOwner.inboxSeq);
      const resMixed = await runRootTurn('mixed');
      assert.equal(resMixed.status, 'completed');
      assert.deepEqual(resMixed.drainedInboxSeqs, [mixedOwner.inboxSeq, mixedWorker.inboxSeq]);
      const mixedFrames = await waitForFrames(resMixed.turnId, 4);
      assert.ok(mixedFrames.length >= 4);
      for (const f of mixedFrames) assert.equal(f.meta?.mainInputSeq, mixedOwner.inboxSeq);

      // Progress follows all direct questions, never a copied or background thread.
      const ids = [1, 2, 3].map(n => 'I' + n);
      for (const [refId, cc] of [[ids[0], false], [ids[1], false], [ids[0], false], [ids[2], true]] as const) {
        await k.client.postInbox({ targetActorId: 'root', senderId: 'user', kind: 'issue_say', refId,
          readUrgency: cc ? 'next' : 'now', payload: { text: 'Question', cc } });
      }
      await k.client.postInbox({ targetActorId: 'root', senderId: 'worker-99', kind: 'message',
        refId: ids[2], readUrgency: 'now', payload: { text: 'Worker report' } });
      const multiple = await runRootTurn('multiple');
      assert.equal(multiple.status, 'completed');
      const frames = await waitForFrames(multiple.turnId, 4);
      assert.ok(frames.some(f => f.kind === 'thinking'));
      assert.ok(frames.some(f => f.kind === 'tool_start'));
      for (const f of frames) {
        assert.deepEqual(f.meta?.issueIds, ids.slice(0, 2));
        assert.equal(f.meta?.issueId, null);
        assert.equal(f.meta?.mainInputSeq, undefined);
      }
    } finally {
      unsub?.();
      await liveClient.close().catch(() => {});
      await k.cleanup();
    }
  });
});

describe('ATTEMPT_ALREADY_SETTLED handling across Runner settlement, telemetry, and release', () => {
  it('1. getBoundaryCommitInterruptedReason recognizes ATTEMPT_ALREADY_SETTLED', () => {
    const settledErr = new ProtocolError(
      'ATTEMPT_ALREADY_SETTLED',
      'TurnAttempt att-1 for actor agent1 is already terminal (status=interrupted); rejecting additional side effects',
    );
    assert.equal(getBoundaryCommitInterruptedReason(settledErr), 'attempt_already_settled');
    assert.equal(
      getBoundaryCommitInterruptedReason(new ProtocolError('TURN_NOT_OWNED', 'not active lease')),
      'turn_not_owned',
    );
    assert.equal(
      getBoundaryCommitInterruptedReason(new ProtocolError('ACTOR_TERMINATED', 'killed', { currentStatus: 'killed' })),
      'actor_killed',
    );
    assert.equal(
      getBoundaryCommitInterruptedReason(new ProtocolError('INTERNAL', 'unexpected failure')),
      null,
    );
    assert.equal(getBoundaryCommitInterruptedReason(new Error('plain error')), null);
  });

  it('2. isSpendReconciliationWatermarkRejectedError returns false for ATTEMPT_ALREADY_SETTLED', () => {
    const err = new ProtocolError(
      'ATTEMPT_ALREADY_SETTLED',
      'TurnAttempt att-2 for actor a1 is already terminal (status=interrupted); rejecting additional side effects',
    );
    assert.equal(isSpendReconciliationWatermarkRejectedError(err), false);
  });

  it('3. classifyReleaseTurnOutcome classifies ATTEMPT_ALREADY_SETTLED as user_abort/cancelled (never local_fault/unknown)', () => {
    assert.deepEqual(
      classifyReleaseTurnOutcome({ status: 'failed', reason: 'attempt_already_settled' }),
      { outcomeClass: 'user_abort', failureKind: 'cancelled' },
    );
    assert.deepEqual(
      classifyReleaseTurnOutcome({ status: 'failed', errorCode: 'ATTEMPT_ALREADY_SETTLED', reason: 'commit failed' }),
      { outcomeClass: 'user_abort', failureKind: 'cancelled' },
    );
    assert.deepEqual(
      classifyReleaseTurnOutcome({
        status: 'failed',
        reason:
          'TurnAttempt att-123 for actor agent1 is already terminal (status=interrupted); rejecting additional side effects',
      }),
      { outcomeClass: 'user_abort', failureKind: 'cancelled' },
    );
    assert.deepEqual(
      classifyReleaseTurnOutcome({
        status: 'failed',
        error: new ProtocolError(
          'ATTEMPT_ALREADY_SETTLED',
          'TurnAttempt att-456 for actor del-sim-1 is already terminal (status=released); rejecting additional side effects',
        ),
        reason: 'boundary commit rejected',
      }),
      { outcomeClass: 'user_abort', failureKind: 'cancelled' },
    );
    // Unrelated unknown errors must remain fail-closed local_fault/unknown
    assert.deepEqual(
      classifyReleaseTurnOutcome({ status: 'failed', reason: 'unexpected invariant drift' }),
      { outcomeClass: 'local_fault', failureKind: 'unknown' },
    );
  });

  it('4. flushSpendReconciliationFallback breaks immediately on ATTEMPT_ALREADY_SETTLED without retrying', async () => {
    const tmp = makeTmpDir('r84-spend-fb-');
    const dbPath = path.join(tmp, 'state.db');
    try {
      let commitCalls = 0;
      const fakeClient = {
        socketPath: path.join(tmp, 'kernel.sock'),
        isConnected: () => true,
        commitBoundary: async () => {
          commitCalls += 1;
          throw new ProtocolError(
            'ATTEMPT_ALREADY_SETTLED',
            'TurnAttempt att-fb for actor w1 is already terminal (status=interrupted); rejecting additional side effects',
          );
        },
      } as unknown as BoundaryClient;

      const res = await flushSpendReconciliationFallback({
        source: 'api',
        client: fakeClient,
        actorId: 'w1',
        sessionId: 'sess-1',
        turnId: 'turn-1',
        leaseEpoch: 1,
        idempotencyKey: 'spend-fb:1',
        totalCostCents: 12,
        spendItems: [
          {
            accountingId: 'acct-1',
            provider: 'openai',
            model: 'gpt-5',
            inputTokens: 100,
            outputTokens: 50,
            costCents: 12,
          },
        ],
        ledgerTarget: { dbPath, socketPath: fakeClient.socketPath, env: {} },
        primaryError: new Error('primary'),
      });

      assert.equal(commitCalls, 1, 'must NOT retry spendReconciliationOnly on ATTEMPT_ALREADY_SETTLED');
      assert.equal(res.interruptedReason, 'attempt_already_settled');
      assert.equal(res.failureReasonTag, 'attempt_already_settled');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('5. commitBoundaryWithConflictRecovery treats ATTEMPT_ALREADY_SETTLED as interrupted and skips ledger on zero spend', async () => {
    const tmp = makeTmpDir('r84-commit-rec-');
    const dbPath = path.join(tmp, 'state.db');
    try {
      const fakeClient = {
        socketPath: path.join(tmp, 'kernel.sock'),
        isConnected: () => true,
        commitBoundary: async () => {
          throw new ProtocolError(
            'ATTEMPT_ALREADY_SETTLED',
            'TurnAttempt att-rec for actor w1 is already terminal (status=interrupted); rejecting additional side effects',
          );
        },
      } as unknown as BoundaryClient;
      const fakeStore = { actors: { get: () => null } } as unknown as ReadOnlyLocalStore;

      const res = await commitBoundaryWithConflictRecovery({
        client: fakeClient,
        store: fakeStore,
        actorId: 'w1',
        payload: { actorId: 'w1', turnId: 'turn-1', leaseEpoch: 1, idempotencyKey: 'k1' },
        spendFallback: {
          source: 'api',
          actorId: 'w1',
          sessionId: 'sess-1',
          turnId: 'turn-1',
          leaseEpoch: 1,
          idempotencyKey: 'spend-fb:k1',
          totalCostCents: 0,
          spendItems: [],
          ledgerTarget: { dbPath, socketPath: fakeClient.socketPath, env: {} },
        },
      });

      assert.equal(res.outcome, 'interrupted');
      assert.equal(res.reason, 'attempt_already_settled');
      assert.equal(res.spendFallback?.confirmed, true);
      assert.equal(readUnconfirmedSpendLedger(dbPath).length, 0);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('6. TurnReleaseReconciler treats ATTEMPT_ALREADY_SETTLED as terminal release confirmation', async () => {
    let attempts = 0;
    const fakeClient = {
      isConnected: () => true,
      releaseTurn: async () => {
        attempts += 1;
        throw new ProtocolError(
          'ATTEMPT_ALREADY_SETTLED',
          'TurnAttempt att-rel for actor w1 is already terminal (status=interrupted); rejecting additional side effects',
        );
      },
    } as unknown as BoundaryClient;

    let drainedCount = 0;
    const reconciler = new TurnReleaseReconciler({
      client: fakeClient,
      backoffMs: [10, 20],
      reconcileIntervalMs: 50,
      onDrained: () => {
        drainedCount += 1;
      },
    });
    try {
      reconciler.enqueue({ actorId: 'w1', turnId: 'turn-rel-1', leaseEpoch: 2 });
      const deadline = Date.now() + 1_000;
      while (drainedCount === 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.equal(drainedCount, 1);
      assert.equal(attempts, 1, 'must NOT retry releaseTurn after ATTEMPT_ALREADY_SETTLED');
      assert.equal(reconciler.size, 0);
    } finally {
      reconciler.clear();
    }
  });

  it('7. E2E runTurnLoop: late ATTEMPT_ALREADY_SETTLED on boundary.commit settles as interrupted (not failed) and records user_abort (not local_fault)', async () => {
    const tmp = makeTmpDir('r84-e2e-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sockPath = path.join(tmp, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const kernel = await startKernel({
      stateDbPath: dbPath,
      tracesDir,
      socketPath: sockPath,
      idleSweepIntervalMs: 0,
    });
    const client = new BoundaryClient(sockPath);
    try {
      await client.connect();
      await client.upsertActor({
        id: 'w-r84',
        kind: 'worker',
        name: 'R84Worker',
        status: 'idle',
        model: 'mock/v1',
      });
      await client.postInbox({
        targetActorId: 'w-r84',
        senderId: 'agent1',
        kind: 'message',
        payload: { text: 'ping' },
      });

      const origCommit = client.commitBoundary.bind(client);
      let intercepted = false;
      client.commitBoundary = (async (boundary) => {
        if (!intercepted && !boundary.spendReconciliationOnly) {
          intercepted = true;
          throw new ProtocolError(
            'ATTEMPT_ALREADY_SETTLED',
            'TurnAttempt att-e2e for actor w-r84 is already terminal (status=interrupted); rejecting additional side effects',
          );
        }
        return origCommit(boundary);
      }) as typeof client.commitBoundary;

      const provider: ModelProvider = {
        kind: 'mock',
        async generate() {
          return {
            text: 'pong',
            toolCalls: [],
            stopReason: 'end_turn',
            usage: { inputTokens: 10, outputTokens: 5, costCents: 0 },
          };
        },
      };

      const summary = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        existingClient: client,
        actorId: 'w-r84',
        sessionId: 'sess-r84',
        turnId: 'turn-r84-1',
        provider,
        env: {},
      });

      assert.equal(intercepted, true);
      assert.equal(summary.status, 'interrupted');
      assert.equal(summary.reason, 'attempt_already_settled');
      assert.equal(readUnconfirmedSpendLedger(dbPath).length, 0);

      const queried = await client.queryReleaseTurnOutcomes({ sinceMs: 0 });
      const localFaultRows = queried.rows.filter((r) => r.outcomeClass === 'local_fault');
      const userAbortRows = queried.rows.filter((r) => r.outcomeClass === 'user_abort');
      assert.equal(localFaultRows.length, 0, 'ATTEMPT_ALREADY_SETTLED must NEVER pollute local_fault');
      assert.ok(userAbortRows.length >= 1, 'ATTEMPT_ALREADY_SETTLED must be recorded as user_abort');
    } finally {
      await client.close();
      await kernel.stop();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('Phase 0 hotfix regressions: runner-loop pure bug fixes', () => {
  const dirs: string[] = [];

  function makeTmpDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    dirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const d of dirs.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it('interrupted final step does NOT drain inbox or promote turn_attempts to completed, and interrupted tool call carries aborted:true', async () => {
    const tmp = makeTmpDir('leaf-p0-bug1-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const socketPath = path.join(tmp, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const kernel = await startKernel({ stateDbPath: dbPath, tracesDir, socketPath, groupCommitMs: 2, disableTimers: true });
    const kClient = new BoundaryClient(socketPath);
    try {
      await kClient.connect();
      await kClient.upsertActor({
        id: 'w-bug1-final',
        kind: 'worker',
        name: 'WBug1Final',
        status: 'idle',
        model: 'mock/v1',
        budgetCents: 1000,
      });
      await kClient.postInbox({
        targetActorId: 'w-bug1-final',
        senderId: 'user',
        kind: 'user',
        payload: { text: 'interrupted on final step' },
      });

      const extAbort = new AbortController();
      const provider: ModelProvider = {
        kind: 'mock',
        async generate() {
          // Simulate interrupt arriving right as the final step response (toolCalls=[]) returns.
          extAbort.abort('user_interrupt');
          return {
            text: 'partial final reply',
            stopReason: 'stop', toolCalls: [],
            usage: { inputTokens: 10, outputTokens: 5, costCents: 1 },
          };
        },
      };

      const summary = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath,
        actorId: 'w-bug1-final',
        sessionId: 's-bug1-final',
        turnId: 't-bug1-final',
        provider,
        externalSignal: extAbort.signal,
        retryMaxAttempts: 3,
      });

      assert.equal(summary.status, 'interrupted');
      assert.deepEqual(summary.drainedInboxSeqs, [], 'interrupted final step must NOT drain pending inbox');

      const attempt = kernel.db.raw
        .prepare(`SELECT status FROM turn_attempts WHERE actor_id = 'w-bug1-final' ORDER BY lease_epoch DESC LIMIT 1`)
        .get() as { status: string } | undefined;
      assert.ok(attempt, 'turn_attempts row must exist');
      assert.notEqual(attempt.status, 'completed', 'interrupted attempt must NEVER be silently promoted to completed');
      assert.equal(attempt.status, 'interrupted');

      const pendingCount = (
        kernel.db.raw
          .prepare(`SELECT COUNT(*) AS c FROM inbox WHERE target_actor_id = 'w-bug1-final' AND drained_at IS NULL`)
          .get() as { c: number }
      ).c;
      assert.equal(pendingCount, 1, 'inbox item must remain undrained for retry');

      // Also verify recordInterruptedCall attaches aborted:true (aligned with isFailureBoundaryMessage)
      await kClient.upsertActor({
        id: 'w-bug1-tool',
        kind: 'worker',
        name: 'WBug1Tool',
        status: 'idle',
        model: 'mock/v1',
        budgetCents: 1000,
      });
      await kClient.postInbox({
        targetActorId: 'w-bug1-tool',
        senderId: 'user',
        kind: 'user',
        payload: { text: 'interrupted mid tool batch' },
      });

      const toolAbort = new AbortController();
      const toolProvider: ModelProvider = {
        kind: 'mock',
        async generate() {
          return {
            text: 'calling two tools',
            stopReason: 'tool_calls', toolCalls: [
              { callId: 'c1', tool: 'bash', args: { command: 'echo 1' } },
              { callId: 'c2', tool: 'bash', args: { command: 'echo 2' } },
            ],
            usage: { inputTokens: 10, outputTokens: 5, costCents: 1 },
          };
        },
      };
      const toolExecutor = {
        async executeCall(batch, spec) {
          startToolCall(batch, spec, `tool-msg-${spec.callId}`);
          // First tool triggers endTurn + abort before second tool runs -> second goes to recordInterruptedCall
          toolAbort.abort('mid_batch_abort');
          const record = finishToolCall(batch, spec.callId, { text: 'ok', isError: false, exitCode: 0 });
          return { record, outboundInbox: [], endTurn: true };
        },
      } satisfies RunnerToolExecutor;

      const toolSummary = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath,
        actorId: 'w-bug1-tool',
        sessionId: 's-bug1-tool',
        turnId: 't-bug1-tool',
        provider: toolProvider,
        toolExecutor,
        externalSignal: toolAbort.signal,
        retryMaxAttempts: 3,
      });

      assert.equal(toolSummary.status, 'interrupted');
      const interruptedToolRow = kernel.db.raw
        .prepare(`SELECT meta FROM messages_meta WHERE actor_id = 'w-bug1-tool' AND role = 'tool' ORDER BY rowid DESC LIMIT 1`)
        .get() as { meta: string } | undefined;
      assert.ok(interruptedToolRow, 'interrupted tool message must be persisted');
      const parsedMeta = JSON.parse(interruptedToolRow.meta) as Record<string, unknown>;
      assert.equal(parsedMeta.interrupted, true);
      assert.equal(parsedMeta.aborted, true, 'recordInterruptedCall must set aborted:true for Kernel isFailureBoundaryMessage');
    } finally {
      await kClient.close().catch(() => {});
      await kernel.stop();
    }
  });

  it('Bug 2 & Bug 3: catch error never emits fake live status=completed, and Harness failure propagates meta.reason', async () => {
    const tmp = makeTmpDir('leaf-p0-bug23-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const socketPath = path.join(tmp, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const kernel = await startKernel({ stateDbPath: dbPath, tracesDir, socketPath, groupCommitMs: 2, disableTimers: true });
    const sharedClient = new BoundaryClient(socketPath);
    const liveStatuses: Array<{ actorId: string; text?: string; meta?: Record<string, unknown> }> = [];

    try {
      const origPublishLive = sharedClient.publishLive.bind(sharedClient);
      sharedClient.publishLive = ((ev: Parameters<BoundaryClient['publishLive']>[0]) => {
        if (ev.kind === 'status') {
          liveStatuses.push({ actorId: ev.actorId, text: ev.text, meta: ev.meta });
        }
        origPublishLive(ev);
      }) as BoundaryClient['publishLive'];

      await sharedClient.connect();

      // Bug 2: uncaught throw inside catch (skipping makeSummary) -> finally MUST emit 'failed', never 'completed'
      await sharedClient.upsertActor({
        id: 'w-bug2',
        kind: 'worker',
        name: 'WBug2',
        status: 'idle',
        model: 'mock/v1',
        budgetCents: 1000,
      });
      await sharedClient.postInbox({
        targetActorId: 'w-bug2',
        senderId: 'user',
        kind: 'user',
        payload: { text: 'boom' },
      });

      const store2 = new ReadOnlyLocalStore({ dbPath, tracesDir });
      let inProviderFailure = false;
      const origActorsGet = store2.actors.get.bind(store2.actors);
      store2.actors.get = ((actorId: string) => {
        if (actorId === 'w-bug2' && inProviderFailure) {
          throw new Error('catastrophic_catch_store_error');
        }
        return origActorsGet(actorId);
      }) as typeof store2.actors.get;

      const throwingProvider: ModelProvider = {
        kind: 'mock',
        async generate() {
          inProviderFailure = true;
          throw new Error('provider_boom');
        },
      };

      try {
        await assert.rejects(
          () =>
            runTurnLoop({
              dbPath,
              tracesDir,
              socketPath,
              actorId: 'w-bug2',
              sessionId: 's-bug2',
              turnId: 't-bug2',
              provider: throwingProvider,
              existingStore: store2,
              existingClient: sharedClient,
            }),
          /catastrophic_catch_store_error/,
        );
      } finally {
        store2.close();
      }
      const w2Statuses = liveStatuses.filter((s) => s.actorId === 'w-bug2');
      const w2Final = w2Statuses.at(-1);
      assert.equal(w2Final?.text, 'failed', 'uncaught throw inside catch must emit live status=failed, never completed');
      assert.ok(typeof w2Final?.meta?.reason === 'string' && w2Final.meta.reason.includes('provider_boom'));

      // Also verify normal completion still explicitly emits live status='completed'
      await sharedClient.upsertActor({
        id: 'w-bug2-ok',
        kind: 'worker',
        name: 'WBug2Ok',
        status: 'idle',
        model: 'mock/v1',
        budgetCents: 1000,
      });
      await sharedClient.postInbox({
        targetActorId: 'w-bug2-ok',
        senderId: 'user',
        kind: 'user',
        payload: { text: 'normal ok' },
      });
      const resOk = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath,
        actorId: 'w-bug2-ok',
        sessionId: 's-bug2-ok',
        turnId: 't-bug2-ok',
        existingClient: sharedClient,
        provider: {
          kind: 'mock',
          async generate() {
            return { text: 'ok', stopReason: 'stop', toolCalls: [], usage: { inputTokens: 5, outputTokens: 2, costCents: 1 } };
          },
        },
      });
      assert.equal(resOk.status, 'completed');
      assert.equal(liveStatuses.filter((s) => s.actorId === 'w-bug2-ok').at(-1)?.text, 'completed');

      // Bug 3: Harness fast-path failure propagates reason into live status meta.reason
      await sharedClient.request({
        op: 'issue.create',
        issue: { id: 'I3003', num: 3003, title: 'Bug 3 delegate failure test', status: 'doing' },
      });
      await sharedClient.upsertActor({
        id: 'w-bug3',
        kind: 'worker',
        name: 'WBug3',
        status: 'idle',
        model: 'delegate:agy',
        workDir: tmp,
        budgetCents: 1000,
        issueId: 'I3003',
      });
      await sharedClient.postInbox({
        targetActorId: 'w-bug3',
        senderId: 'root',
        kind: 'delegate',
        refId: 'I3003',
        payload: { text: 'run delegate and fail' },
      });

      const res3 = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath,
        actorId: 'w-bug3',
        sessionId: 's-bug3',
        turnId: 't-bug3',
        existingClient: sharedClient,
        delegateExecutor: {
          async runDelegate() {
            return {
              exitCode: 1,
              text: '',
              error: 'delegate_specific_failure_xyz',
              stderr: 'delegate_specific_failure_xyz',
              events: [],
              durationMs: 5,
            };
          },
        },
      });
      assert.equal(res3.status, 'failed');
      assert.ok(res3.reason, 'harness failure summary must have a reason');
      const w3Statuses = liveStatuses.filter((s) => s.actorId === 'w-bug3');
      const w3Final = w3Statuses.at(-1);
      assert.equal(w3Final?.text, 'failed');
      assert.equal(
        w3Final?.meta?.reason,
        res3.reason,
        'Harness fast-path failure must propagate lastFailureReason into live status meta.reason',
      );
    } finally {
      await sharedClient.close().catch(() => {});
      await kernel.stop();
    }
  });

  it('Bug 4: reservationId includes execution scope so shared sessionId does not collide on duplicate_reservation', async () => {
    const tmp = makeTmpDir('leaf-p0-bug4-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const socketPath = path.join(tmp, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const kernel = await startKernel({ stateDbPath: dbPath, tracesDir, socketPath, groupCommitMs: 2, disableTimers: true });
    const client = new BoundaryClient(socketPath);
    const seenReservationIds: string[] = [];
    const origReserve = client.reserveBudget.bind(client);
    client.reserveBudget = (async (actorId: string, reservationId: string, amountCents: number) => {
      seenReservationIds.push(reservationId);
      return origReserve(actorId, reservationId, amountCents);
    }) as BoundaryClient['reserveBudget'];

    try {
      await client.connect();
      for (const actorId of ['w-bug4-a', 'w-bug4-b']) {
        await client.upsertActor({
          id: actorId,
          kind: 'worker',
          name: actorId,
          status: 'idle',
          model: 'mock/v1',
          budgetCents: 1000,
        });
        await client.postInbox({
          targetActorId: actorId,
          senderId: 'user',
          kind: 'user',
          payload: { text: 'hello' },
        });
      }

      // Hold a lingering legacy-style reservation `${sessionId}:step:1` in SpendLedgerMap
      const held = kernel.server.ledger.reserve('w-bug4-a', 'shared-sess:step:1', 25);
      assert.equal(held.ok, true);

      const provider: ModelProvider = {
        kind: 'mock',
        async generate() {
          return { text: 'done', stopReason: 'stop', toolCalls: [], usage: { inputTokens: 10, outputTokens: 5, costCents: 1 } };
        },
      };

      const [r1, r2] = await Promise.all([
        runTurnLoop({
          dbPath,
          tracesDir,
          socketPath,
          actorId: 'w-bug4-a',
          sessionId: 'shared-sess',
          turnId: 'turn-bug4-a',
          provider,
          existingClient: client,
        }),
        runTurnLoop({
          dbPath,
          tracesDir,
          socketPath,
          actorId: 'w-bug4-b',
          sessionId: 'shared-sess',
          turnId: 'turn-bug4-b',
          initialBatchSeq: 10,
          provider,
          existingClient: client,
        }),
      ]);

      assert.equal(r1.status, 'completed', `r1 should not fail with duplicate_reservation: ${r1.reason}`);
      assert.equal(r2.status, 'completed', `r2 should not fail with duplicate_reservation: ${r2.reason}`);
      assert.equal(seenReservationIds.length, 2);
      assert.notEqual(seenReservationIds[0], seenReservationIds[1], 'reservationIds must be execution-scoped and unique');
      assert.ok(seenReservationIds[0]!.includes('turn-bug4-'));
      assert.ok(seenReservationIds[1]!.includes('turn-bug4-'));
    } finally {
      await client.close().catch(() => {});
      await kernel.stop();
    }
  });

  it('Bug 5a/5b/5c: pre-snapshot spend registration, post-commit state before rehydrate, and fbInt+ledger failure reservation retention', async () => {
    const tmp = makeTmpDir('leaf-p0-bug5-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const socketPath = path.join(tmp, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const kernel = await startKernel({ stateDbPath: dbPath, tracesDir, socketPath, groupCommitMs: 2, disableTimers: true });
    const client = new BoundaryClient(socketPath);

    try {
      await client.connect();

      // --- 5a: sampleLiveSnapshot() throws SQLITE_BUSY after billable provider.generate() -> spend still billed via acct-fallback ---
      await client.upsertActor({
        id: 'w-bug5a',
        kind: 'worker',
        name: 'WBug5a',
        status: 'idle',
        model: 'mock/v1',
        budgetCents: 1000,
      });
      await client.postInbox({
        targetActorId: 'w-bug5a',
        senderId: 'user',
        kind: 'user',
        payload: { text: 'sqlite busy after generate' },
      });

      const store5a = new ReadOnlyLocalStore({ dbPath, tracesDir });
      let snapCalls = 0;
      const origReadSnap = store5a.readActorContextSnapshot.bind(store5a);
      store5a.readActorContextSnapshot = ((actorId: string) => {
        snapCalls += 1;
        // 1st call is during initial hydration; 2nd call is post-model sampleLiveSnapshot()
        if (actorId === 'w-bug5a' && snapCalls === 2) {
          throw new Error('SQLITE_BUSY: database is locked');
        }
        return origReadSnap(actorId);
      }) as ReadOnlyLocalStore['readActorContextSnapshot'];

      try {
        const res5a = await runTurnLoop({
          dbPath,
          tracesDir,
          socketPath,
          actorId: 'w-bug5a',
          sessionId: 's-bug5a',
          turnId: 't-bug5a',
          existingStore: store5a,
          existingClient: client,
          provider: {
            kind: 'mock',
            async generate() {
              return { text: 'expensive reply', stopReason: 'stop', toolCalls: [], usage: { inputTokens: 100, outputTokens: 50, costCents: 17 } };
            },
          },
        });
        assert.equal(res5a.status, 'failed');
        const spentRow = kernel.db.raw
          .prepare(`SELECT spent_cents FROM actors WHERE id = 'w-bug5a'`)
          .get() as { spent_cents: number };
        assert.equal(spentRow.spent_cents, 17, '5a: billable main spend must be recorded via fallback even if sampleLiveSnapshot throws SQLITE_BUSY');
      } finally {
        store5a.close();
      }

      // --- 5b: post-commit rehydrate throws SQLITE_BUSY after commitBoundary succeeded -> drainedInboxSeqs & stepsCompleted already updated ---
      await client.upsertActor({
        id: 'w-bug5b',
        kind: 'worker',
        name: 'WBug5b',
        status: 'idle',
        model: 'mock/v1',
        budgetCents: 1000,
      });
      await client.postInbox({
        targetActorId: 'w-bug5b',
        senderId: 'user',
        kind: 'user',
        payload: { text: 'rehydrate throws after commit' },
      });

      const store5b = new ReadOnlyLocalStore({ dbPath, tracesDir });
      let committed5b = false;
      const origCommit5b = client.commitBoundary.bind(client);
      client.commitBoundary = (async (boundary: BoundaryRequest) => {
        const reply = await origCommit5b(boundary);
        if (boundary.actorId === 'w-bug5b' && boundary.drainInboxSeqs && boundary.drainInboxSeqs.length > 0) {
          committed5b = true;
        }
        return reply;
      }) as BoundaryClient['commitBoundary'];

      const origReadSnap5b = store5b.readActorContextSnapshot.bind(store5b);
      store5b.readActorContextSnapshot = ((actorId: string) => {
        if (actorId === 'w-bug5b' && committed5b) {
          throw new Error('SQLITE_BUSY: post-commit rehydrate locked');
        }
        return origReadSnap5b(actorId);
      }) as ReadOnlyLocalStore['readActorContextSnapshot'];

      try {
        const res5b = await runTurnLoop({
          dbPath,
          tracesDir,
          socketPath,
          actorId: 'w-bug5b',
          sessionId: 's-bug5b',
          turnId: 't-bug5b',
          existingStore: store5b,
          existingClient: client,
          provider: {
            kind: 'mock',
            async generate() {
              return {
                text: 'compact and end',
                stopReason: 'tool_calls', toolCalls: [{ callId: 'c-cmp', tool: 'bash', args: { command: 'ctx compact' } }],
                usage: { inputTokens: 20, outputTokens: 10, costCents: 2 },
              };
            },
          },
          toolExecutor: (() => {
            let activeLease: { turnId: string; leaseEpoch?: number } | null = null;
            return {
              setExecutionLease(lease: { turnId: string; leaseEpoch?: number } | null) {
                activeLease = lease;
              },
              async executeCall(batch, spec) {
                startToolCall(batch, spec, 'tool-5b-1');
                // Perform an authorized self-compact so compactedByTool=true triggers post-commit sampleLiveSnapshot() on final step
                await client.commitCompact({
                  actorId: 'w-bug5b',
                  turnId: activeLease?.turnId ?? 't-bug5b',
                  ...(activeLease?.leaseEpoch !== undefined ? { leaseEpoch: activeLease.leaseEpoch } : {}),
                  idempotencyKey: 'cmp-5b-self',
                  notes: [{ id: 'cmp-5b-1', content: 'self compact', sources: [] }],
                });
                const record = finishToolCall(batch, spec.callId, { text: 'compacted', isError: false, exitCode: 0 });
                return { record, outboundInbox: [], endTurn: true };
              },
            };
          })(),
        });
        assert.equal(res5b.status, 'failed', `expected failed, got ${res5b.status}`);
        assert.equal(
          res5b.stepsCompleted,
          1,
          `5b: stepsCompleted must already be incremented before post-commit rehydrate (reason=${res5b.reason})`,
        );
        assert.equal(
          res5b.drainedInboxSeqs.length,
          1,
          `5b: drainedInboxSeqs must already be recorded before post-commit rehydrate (reason=${res5b.reason})`,
        );
      } finally {
        client.commitBoundary = origCommit5b;
        store5b.close();
      }

      // --- 5c: fbInt (TURN_NOT_OWNED) AND ledger write failure -> MUST retain budget reservation ---
      await client.upsertActor({
        id: 'w-bug5c',
        kind: 'worker',
        name: 'WBug5c',
        status: 'idle',
        model: 'mock/v1',
        budgetCents: 1000,
      });
      await client.postInbox({
        targetActorId: 'w-bug5c',
        senderId: 'user',
        kind: 'user',
        payload: { text: 'fbInt + ledger failure' },
      });

      const releasedReservations: string[] = [];
      const origReleaseBudget = client.releaseBudget.bind(client);
      client.releaseBudget = (async (reservationId: string) => {
        releasedReservations.push(reservationId);
        return origReleaseBudget(reservationId);
      }) as BoundaryClient['releaseBudget'];

      const origCommit5c = client.commitBoundary.bind(client);
      client.commitBoundary = (async (boundary: BoundaryRequest) => {
        if (boundary.actorId === 'w-bug5c') {
          throw new ProtocolError('TURN_NOT_OWNED', 'lease superseded');
        }
        return origCommit5c(boundary);
      }) as BoundaryClient['commitBoundary'];

      // Place a regular file at the resolved ledger directory path so mkdirSync/write fails (!ledgerRes.persisted)
      const ledgerDirPath = resolveUnconfirmedSpendLedgerPath({ dbPath });
      fs.writeFileSync(ledgerDirPath, 'blocking-file-for-test');

      try {
        const res5c = await runTurnLoop({
          dbPath,
          tracesDir,
          socketPath,
          actorId: 'w-bug5c',
          sessionId: 's-bug5c',
          turnId: 't-bug5c',
          existingClient: client,
          provider: {
            kind: 'mock',
            async generate() {
              return { text: 'billed reply', stopReason: 'stop', toolCalls: [], usage: { inputTokens: 30, outputTokens: 20, costCents: 9 } };
            },
          },
        });
        assert.equal(res5c.status, 'interrupted');
        assert.equal(
          releasedReservations.filter((r) => r.includes('s-bug5c')).length,
          0,
          '5c: budget reservation must NOT be released when fbInt occurs AND unconfirmed spend ledger write fails',
        );
      } finally {
        fs.rmSync(ledgerDirPath, { force: true });
        client.commitBoundary = origCommit5c;
        client.releaseBudget = origReleaseBudget;
      }
    } finally {
      await client.close().catch(() => {});
      await kernel.stop();
    }
  });
});

describe('BoundaryClient.close() bounded teardown & connecting socket cleanup', () => {
  it('settles in <500ms via 250ms destroy fallback and immediately rejects all pending RPCs when UDS peer never replies with FIN', async () => {
    await withTmpDir('leaf-i4902-halfopen-', async (tmp) => {
      const sockPath = path.join(tmp, 'halfopen-kernel.sock');
      const serverSockets = new Set<net.Socket>();
      let serverSawFin = 0;
      let respondToPing = false;

      // allowHalfOpen: true -> server receives client FIN ('end') but NEVER sends FIN back,
      // reproducing a stalled/half-open Kernel socket that previously hung BoundaryClient.close() forever.
      const mockServer = net.createServer({ allowHalfOpen: true }, (sock) => {
        serverSockets.add(sock);
        let buf = '';
        sock.on('error', () => {});
        sock.on('end', () => {
          serverSawFin += 1;
          // Intentionally omit sock.end() / sock.destroy() to simulate hung peer not replying with FIN.
        });
        sock.on('close', () => {
          serverSockets.delete(sock);
        });
        sock.on('data', (chunk) => {
          if (!respondToPing) return;
          buf += chunk.toString('utf8');
          let nl = buf.indexOf('\n');
          while (nl !== -1) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (line.length > 0) {
              const frame = JSON.parse(line) as { id?: string; op?: string };
              if (frame.op === 'ping' && frame.id) {
                sock.write(`${JSON.stringify({ id: frame.id, ok: true, data: { ts: Date.now(), seq: 7 } })}\n`);
              }
            }
            nl = buf.indexOf('\n');
          }
        });
      });

      await new Promise<void>((resolve, reject) => {
        mockServer.once('error', reject);
        mockServer.listen(sockPath, () => resolve());
      });

      const client = new BoundaryClient(sockPath);
      const disconnectReasons: string[] = [];
      const unsubDisconnect = client.onDisconnect((reason) => disconnectReasons.push(reason));
      try {
        await client.connect();
        assert.equal(client.isConnected(), true);

        const rejectedBeforeCloseSettled: string[] = [];
        const pAcquire = client.acquireTurn('actor-halfopen', 'turn-1');
        const pRelease = client.releaseTurn('actor-halfopen', 'turn-1', 1);
        const pPing = client.ping();
        pAcquire.catch(() => rejectedBeforeCloseSettled.push('acquire'));
        pRelease.catch(() => rejectedBeforeCloseSettled.push('release'));
        pPing.catch(() => rejectedBeforeCloseSettled.push('ping'));

        assert.equal(client.pendingCount, 3);
        const internalPending = (client as unknown as {
          pending: Map<string, { timer?: ReturnType<typeof setTimeout> }>;
        }).pending;
        for (const entry of internalPending.values()) {
          assert.ok(entry.timer !== undefined, 'every pending RPC must have an armed timeout timer');
        }

        const closeStart = Date.now();
        const closePromise = client.close();
        // failAll must clear pending immediately before the 250ms force-destroy fires.
        assert.equal(client.pendingCount, 0, 'close() must failAll and clear pending immediately');
        assert.equal(client.isConnected(), false);

        await Promise.all([
          assert.rejects(
            () => pAcquire,
            (err: unknown) =>
              err instanceof ProtocolError && err.code === 'CLOSED' && err.message === 'BoundaryClient closed',
          ),
          assert.rejects(
            () => pRelease,
            (err: unknown) =>
              err instanceof ProtocolError && err.code === 'CLOSED' && err.message === 'BoundaryClient closed',
          ),
          assert.rejects(
            () => pPing,
            (err: unknown) =>
              err instanceof ProtocolError && err.code === 'CLOSED' && err.message === 'BoundaryClient closed',
          ),
        ]);
        assert.equal(rejectedBeforeCloseSettled.length, 3);
        assert.ok(Date.now() - closeStart < 150, 'in-flight promises must reject immediately without waiting for 250ms destroy timer');

        await closePromise;
        const closeElapsedMs = Date.now() - closeStart;
        assert.ok(
          closeElapsedMs < 500,
          `BoundaryClient.close() must settle in <500ms on half-open peer, took ${closeElapsedMs}ms`,
        );
        assert.ok(serverSawFin >= 1, 'close() must still send graceful FIN via sock.end() before force-destroy');
        assert.equal(disconnectReasons.length, 0, 'explicit close() must not trigger disconnect handlers');
        assert.equal(client.pendingCount, 0);
        assert.equal(client.isConnected(), false);

        // Verify client remains cleanly reusable after a forced close.
        respondToPing = true;
        await client.connect();
        const pong = await client.ping();
        assert.equal(pong.seq, 7);
      } finally {
        unsubDisconnect();
        await client.close().catch(() => {});
        for (const s of serverSockets) s.destroy();
        await new Promise<void>((resolve) => mockServer.close(() => resolve()));
      }
    });
  });

  it('destroys in-flight connecting socket on close(), rejects connect(), and prevents stale late-connect attachment', async () => {
    await withTmpDir('leaf-i4902-connecting-', async (tmp) => {
      const sockPath = path.join(tmp, 'connect-race.sock');
      const serverSockets = new Set<net.Socket>();
      const mockServer = net.createServer((sock) => {
        serverSockets.add(sock);
        let buf = '';
        sock.on('error', () => {});
        sock.on('close', () => serverSockets.delete(sock));
        sock.on('data', (chunk) => {
          buf += chunk.toString('utf8');
          let nl = buf.indexOf('\n');
          while (nl !== -1) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (line.length > 0) {
              const frame = JSON.parse(line) as { id?: string; op?: string };
              if (frame.op === 'ping' && frame.id) {
                sock.write(`${JSON.stringify({ id: frame.id, ok: true, data: { ts: Date.now(), seq: 42 } })}\n`);
              }
            }
            nl = buf.indexOf('\n');
          }
        });
      });

      await new Promise<void>((resolve, reject) => {
        mockServer.once('error', reject);
        mockServer.listen(sockPath, () => resolve());
      });

      try {
        // Part A: real UDS connect() raced immediately with close().
        const client1 = new BoundaryClient(sockPath);
        const c1Connect = client1.connect();
        const c1Close = client1.close();
        await assert.rejects(
          () => c1Connect,
          (err: unknown) => err instanceof ProtocolError && err.code === 'CLOSED',
        );
        await c1Close;
        await sleep(30);
        const internal1 = client1 as unknown as {
          socket: net.Socket | null;
          connecting: Promise<void> | null;
          connectingSocket: net.Socket | null;
        };
        assert.equal(internal1.socket, null);
        assert.equal(internal1.connecting, null);
        assert.equal(internal1.connectingSocket, null);
        assert.equal(client1.isConnected(), false);

        // Part B: stalled handshake socket destroyed by close(), late stale 'connect' never attaches.
        const staleSocket = new net.Socket();
        let staleDestroyCount = 0;
        const origDestroy = staleSocket.destroy.bind(staleSocket);
        staleSocket.destroy = ((...args: Parameters<net.Socket['destroy']>) => {
          staleDestroyCount += 1;
          return origDestroy(...args);
        }) as net.Socket['destroy'];

        let interceptFirst = true;
        const realCreateConnection = net.createConnection.bind(net);
        const createConnMock = mock.method(net, 'createConnection', ((...args: unknown[]) => {
          if (interceptFirst) {
            interceptFirst = false;
            return staleSocket;
          }
          return (realCreateConnection as (...a: unknown[]) => net.Socket)(...args);
        }) as typeof net.createConnection);

        const client2 = new BoundaryClient(sockPath);
        try {
          const stalledConnect = client2.connect();
          const connectListeners = staleSocket.listeners('connect');
          assert.equal(connectListeners.length, 1);

          const closeStart = Date.now();
          const c2Close = client2.close();
          await Promise.all([
            assert.rejects(
              () => stalledConnect,
              (err: unknown) => err instanceof ProtocolError && err.code === 'CLOSED',
            ),
            c2Close,
          ]);
          assert.ok(Date.now() - closeStart < 500);
          assert.ok(staleDestroyCount >= 1, 'close() must destroy the in-flight connecting socket');
          assert.equal(staleSocket.destroyed, true);

          // Simulate late stale 'connect' firing even after a reconnect attempt resets explicitlyClosed.
          staleDestroyCount = 0;
          await client2.connect();
          const activeSocket = (client2 as unknown as { socket: net.Socket | null }).socket;
          assert.ok(activeSocket && activeSocket !== staleSocket);
          (connectListeners[0] as () => void)();
          assert.equal(
            (client2 as unknown as { socket: net.Socket | null }).socket,
            activeSocket,
            'stale onConnect from prior connectEpoch must never overwrite active socket',
          );

          const pong = await client2.ping();
          assert.equal(pong.seq, 42);

          // Graceful close against a responsive UDS peer should settle promptly without waiting 250ms.
          const gracefulStart = Date.now();
          await client2.close();
          assert.ok(
            Date.now() - gracefulStart < 150,
            'graceful close with responsive peer should settle before 250ms fallback timer',
          );
        } finally {
          createConnMock.mock.restore();
          await client2.close().catch(() => {});
        }
      } finally {
        for (const s of serverSockets) s.destroy();
        await new Promise<void>((resolve) => mockServer.close(() => resolve()));
      }
    });
  });
});

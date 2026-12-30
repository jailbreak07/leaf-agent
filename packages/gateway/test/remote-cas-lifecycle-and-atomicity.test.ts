import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import fsp from 'node:fs/promises';
import { Worker } from 'node:worker_threads';
import { execFileSync, spawn } from 'node:child_process';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  DEFAULT_UNREFERENCED_BLOB_GRACE_MS,
  KernelServer,
  tryLockHostWriteback,
  openKernelDb,
  runCasGcAsync,
  type BoundaryRequest,
  type LiveEvent,
} from '../../kernel/src/index.ts';
import {
  LazyKernelUdsRpcClient,
  LeafNodeClient,
  LocalCasBlobStore,
  applyDeliverables,
  applyWorkspaceAsync,
  cleanWorktreeHead,
  cleanupHostUndoBlobs,
  computeSha256,
  execGitAsync,
  extractInputManifestBlobRefs,
  packageGitWorkspace,
  packageWorkspaceAsync,
  prepareDeliverablesApply,
  prepareWorkspaceApply,
  resolveHostUndoDir,
  rollbackHostUndo,
  sweepOrphanHostUndoBlobs,
  GatewayNodeTurnDispatcher,
  NodeTurnResultStoreDb,
  type NodeTurnResultRecord,
  type NodeTurnResultStore,
  type RegisteredNodeState,
  type RemoteWorkerSessionState,
  type WorkspaceStore,
} from '../../node/src/index.ts';
import { GatewayRoStore } from '../src/ro-store.ts';
import { UnixKernelBridge } from '../src/kernel-bridge.ts';
import { startGateway } from '../src/server.ts';
import { waitFor } from './helpers/async.ts';
import { createMockBridge } from './helpers/bridge.ts';
import { makeTmpDir, makeTmpEnv } from './helpers/tmp.ts';

function makeRemoteNode(nodeId: string, overrides: Partial<RegisteredNodeState> = {}): RegisteredNodeState {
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
    connectedAt: 1_000,
    lastSeenAt: 1_000,
    ...overrides,
  };
}

function makeMemoryTurnResultStore(): {
  store: NodeTurnResultStore;
  results: Map<string, NodeTurnResultRecord>;
  pendingDrains: Map<string, NodeTurnResultRecord>;
  remoteSessions: Map<string, RemoteWorkerSessionState>;
  deleteCalls: Array<{ actorId: string; issueId?: string }>;
} {
  const results = new Map<string, NodeTurnResultRecord>();
  const pendingDrains = new Map<string, NodeTurnResultRecord>();
  const remoteSessions = new Map<string, RemoteWorkerSessionState>();
  const deleteCalls: Array<{ actorId: string; issueId?: string }> = [];
  const skey = (actorId: string, issueId?: string) => `${actorId}\0${issueId ?? ''}`;

  const store: NodeTurnResultStore = {
    get: (turnId) => results.get(turnId) ?? null,
    set: (turnId, record) => {
      results.set(turnId, record);
      if (record.transportMode === 'remote-cas' && record.outcome === 'ok') {
        pendingDrains.set(turnId, record);
      }
    },
    queueFailure: (record) => {
      results.set(record.turnId, record);
      pendingDrains.set(record.turnId, record);
    },
    pendingDrains: () => [...pendingDrains.values()],
    finishDrain: (turnId) => {
      pendingDrains.delete(turnId);
    },
    saveRemoteSession: (state) => {
      remoteSessions.set(skey(state.actorId, state.issueId), state);
    },
    getRemoteSession: (actorId, issueId) => remoteSessions.get(skey(actorId, issueId)) ?? null,
    listRemoteSessions: (actorId) =>
      [...remoteSessions.values()].filter((s) => s.actorId === actorId),
    deleteRemoteSession: (actorId, issueId) => {
      deleteCalls.push({ actorId, ...(issueId ? { issueId } : {}) });
      if (issueId) {
        remoteSessions.delete(skey(actorId, issueId));
        return;
      }
      for (const [k, s] of [...remoteSessions.entries()]) {
        if (s.actorId === actorId) remoteSessions.delete(k);
      }
    },
  };

  return { store, results, pendingDrains, remoteSessions, deleteCalls };
}

function backdateBlobMtime(cas: LocalCasBlobStore, sha256: string, mtimeMs: number): void {
  const localPath = cas.getLocalPath(sha256);
  assert.ok(localPath, `expected CAS blob ${sha256} to exist on disk`);
  const d = new Date(mtimeMs);
  fs.utimesSync(localPath, d, d);
}

describe('Discovery R54: remote-cas running status, turn_attempts, onTurnProgress, and failure diagnostics', { concurrency: 4 }, () => {
  it('1. E2E: remote-cas turn sets actor status=running + turn_attempts, streams turn.progress into live events, and settles cleanly on ok', async () => {
    const { dir, dbPath, tracesDir } = makeTmpEnv('leaf-r54-running-progress-');
    const socketPath = path.join(dir, 'kernel.sock');
    const nodeToken = 'r54-node-token';
    const kdb = openKernelDb(dbPath);
    const kernel = new KernelServer(kdb, {
      socketPath,
      tracesDir,
      dataDir: dir,
      env: {},
    });
    await kernel.start();
    const liveEvents: LiveEvent[] = [];
    const unsubLive = kernel.onLocalLive((ev) => { liveEvents.push(ev); });

    const now = Date.now();
    const casStore = new LocalCasBlobStore({ rootDir: tracesDir });
    const manifestSha = casStore.putSync(Buffer.from(JSON.stringify({ prompt: 'build app' }), 'utf8')).sha256;
    const blobSha = casStore.putSync(Buffer.from('hello world', 'utf8')).sha256;

    let releaseTurn!: () => void;
    const turnGate = new Promise<void>((r) => { releaseTurn = r; });
    let observedTurnId = '';

    let gw: Awaited<ReturnType<typeof startGateway>> | undefined;
    let client: LeafNodeClient | undefined;

    try {
      gw = await startGateway({
        host: '127.0.0.1',
        port: 0,
        stateDbPath: dbPath,
        socketPath,
        tracesDir,
        authDisabled: true,
        nodeTokens: { 'mac-r54-1': nodeToken },
        getNodeDispatchPolicy: () => ({ mode: 'active' }),
        nodeTurnDispatcher: { tickMs: 25, syncPollMs: 25 },
        env: {},
      });

      const nodeCasDir = path.join(dir, 'node-cas');
      fs.mkdirSync(nodeCasDir, { recursive: true });
      const nodeCas = new LocalCasBlobStore({ rootDir: nodeCasDir });

      const baseUrl = gw.address().url;
      client = new LeafNodeClient({
        url: baseUrl.replace(/^http/, 'ws') + '/ws/node',
        nodeId: 'mac-r54-1',
        authToken: nodeToken,
        os: 'darwin',
        arch: 'arm64',
        placement: 'desktop',
        transportMode: 'remote-cas',
        capabilities: ['gpu-metal'],
        runtimes: [{ agentType: 'codex', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }],
        onTurn: async (turn) => {
          observedTurnId = turn.turnId;
          client!.sendTurnProgress(turn.turnId, turn.leaseEpoch, 'running', 'Preparing remote workspace');
          client!.sendTurnProgress(turn.turnId, turn.leaseEpoch, 'streaming', 'Running tests with token ghp_' + '1234567890abcdef1234567890abcdef1234');
          await turnGate;
          const body = Buffer.from(JSON.stringify({
            schemaVersion: 1,
            turnId: turn.turnId,
            actorId: 'worker-r54',
            nodeId: 'mac-r54-1',
            runtimeId: 'codex',
            text: 'All remote tests passed.',
            artifacts: [],
          }), 'utf8');
          const out = nodeCas.putSync(body);
          const putRes = await fetch(`${baseUrl}/api/node/cas/${out.sha256}`, {
            method: 'PUT',
            headers: {
              Authorization: `Bearer ${nodeToken}`,
              'Content-Type': 'application/octet-stream',
            },
            body,
          });
          assert.equal(putRes.status, 200);
          return { outcome: 'ok', outputSha256: out.sha256 };
        },
      });

      await client.connect();
      await waitFor(() => gw.nodeBridge.connectedNodeIds().includes('mac-r54-1'), 3_000);

      await gw.bridge.upsertActor({
        id: 'coordinator',
        kind: 'root',
        name: 'Coordinator',
        status: 'idle',
        workDir: dir,
      });
      await gw.bridge.upsertActor({
        id: 'worker-r54',
        kind: 'worker',
        name: 'Remote Worker',
        parentId: 'coordinator',
        status: 'idle',
        model: 'codex/gpt-5',
        workDir: dir,
      });
      const issue = await gw.bridge.createIssue({
        title: 'R54 remote progress test',
        body: 'test',
        status: 'doing',
        assignee: 'coordinator',
      });
      await gw.bridge.postInbox({
        targetActorId: 'worker-r54',
        senderId: 'coordinator',
        kind: 'delegate',
        refId: issue.id,
        readUrgency: 'now',
        payload: {
          text: 'run remote tests',
          requiredCapabilities: ['gpu-metal'],
          blobRefs: [manifestSha, blobSha],
          inputManifestSha256: manifestSha,
        },
      });

      // While running: actor status MUST be 'running' and turn_attempts row MUST exist as 'running'
      await waitFor(() => observedTurnId.length > 0, 4_000);
      await waitFor(() => {
        const actor = kdb.raw.prepare(`SELECT status FROM actors WHERE id = 'worker-r54'`).get() as { status?: string } | undefined;
        return actor?.status === 'running';
      }, 3_000);

      const runningAttempt = kdb.raw
        .prepare(`SELECT turn_id, status FROM turn_attempts WHERE actor_id = 'worker-r54' AND turn_id = ? LIMIT 1`)
        .get(observedTurnId) as { turn_id?: string; status?: string } | undefined;
      assert.equal(runningAttempt?.turn_id, observedTurnId);
      assert.equal(runningAttempt?.status, 'running');

      // Progress frames MUST flow through onTurnProgress -> Kernel live.publish (with secrets redacted)
      await waitFor(
        () =>
          liveEvents.some(
            (ev) =>
              ev.actorId === 'worker-r54' &&
              ev.turnId === observedTurnId &&
              ev.kind === 'token' &&
              typeof ev.text === 'string' &&
              ev.text.includes('Running tests'),
          ),
        3_000,
      );
      const tokenEv = liveEvents.find(
        (ev) => ev.actorId === 'worker-r54' && ev.turnId === observedTurnId && ev.kind === 'token',
      )!;
      assert.ok(!tokenEv.text!.includes('ghp_' + '1234567890abcdef1234567890abcdef1234'), 'progress live event must redact secrets');
      assert.ok(
        liveEvents.some(
          (ev) =>
            ev.actorId === 'worker-r54' &&
            ev.turnId === observedTurnId &&
            ev.kind === 'status' &&
            ev.text === 'Preparing remote workspace',
        ),
        'running status summary frame must be forwarded as live status event',
      );

      // Release remote turn and verify atomic settlement -> turn_attempts='completed', actor='idle'
      releaseTurn();
      await waitFor(() => {
        const actor = kdb.raw.prepare(`SELECT status FROM actors WHERE id = 'worker-r54'`).get() as { status?: string } | undefined;
        const attempt = kdb.raw
          .prepare(`SELECT status FROM turn_attempts WHERE actor_id = 'worker-r54' AND turn_id = ? LIMIT 1`)
          .get(observedTurnId) as { status?: string } | undefined;
        return actor?.status === 'idle' && attempt?.status === 'completed';
      }, 4_000);

      assert.ok(
        liveEvents.some(
          (ev) => ev.actorId === 'worker-r54' && ev.turnId === observedTurnId && ev.kind === 'status' && ev.text === 'completed',
        ),
        'completion must emit terminal live status event',
      );
    } finally {
      releaseTurn();
      unsubLive();
      await client?.close().catch(() => {});
      await gw?.close().catch(() => {});
      await kernel.close().catch(() => {});
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('2. preserves redacted stdout/stderr and progress tail diagnostics on remote-cas failure and settles actor to held without clobbering', async () => {
    const { dir, dbPath, tracesDir } = makeTmpEnv('leaf-r54-failure-diag-');
    const socketPath = path.join(dir, 'kernel.sock');
    const kdb = openKernelDb(dbPath);
    const kernel = new KernelServer(kdb, {
      socketPath,
      tracesDir,
      dataDir: dir,
      env: {},
    });
    await kernel.start();
    const casStore = new LocalCasBlobStore({ rootDir: tracesDir });
    const manifestSha = casStore.putSync(Buffer.from(JSON.stringify({ prompt: 'compile project' }), 'utf8')).sha256;
    const nodeToken = 'r54-err-token';
    let gw: Awaited<ReturnType<typeof startGateway>> | undefined;
    let client: LeafNodeClient | undefined;
    let observedTurnId = '';
    let observedDiagSha = '';
    let releaseFail!: () => void;
    const failGate = new Promise<void>((r) => { releaseFail = r; });

    try {
      gw = await startGateway({
        host: '127.0.0.1',
        port: 0,
        stateDbPath: dbPath,
        socketPath,
        tracesDir,
        authDisabled: true,
        nodeTokens: { 'mac-r54-err': nodeToken },
        getNodeDispatchPolicy: () => ({ mode: 'active' }),
        nodeTurnDispatcher: { tickMs: 25, syncPollMs: 25 },
        env: {},
      });

      const nodeCasDir = path.join(dir, 'node-cas-err');
      fs.mkdirSync(nodeCasDir, { recursive: true });
      const nodeCas = new LocalCasBlobStore({ rootDir: nodeCasDir });

      const baseUrl = gw.address().url;
      client = new LeafNodeClient({
        url: baseUrl.replace(/^http/, 'ws') + '/ws/node',
        nodeId: 'mac-r54-err',
        authToken: nodeToken,
        os: 'darwin',
        arch: 'arm64',
        placement: 'desktop',
        transportMode: 'remote-cas',
        capabilities: ['gpu-metal'],
        runtimes: [{ agentType: 'codex', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }],
        onTurn: async (turn) => {
          observedTurnId = turn.turnId;
          client!.sendTurnProgress(turn.turnId, turn.leaseEpoch, 'streaming', 'Compiling src/main.ts...');
          await failGate;
          const body = Buffer.from(JSON.stringify({
            schemaVersion: 1,
            turnId: turn.turnId,
            actorId: 'worker-fail',
            nodeId: 'mac-r54-err',
            outcome: 'error',
            stderr: 'Error: TS2304 Cannot find name Foo (key=sk-' + '1234567890abcdef1234567890abcdef)',
            stdout: 'tsc --noEmit exited with status 2',
          }), 'utf8');
          const diagPut = nodeCas.putSync(body);
          observedDiagSha = diagPut.sha256;
          const putRes = await fetch(`${baseUrl}/api/node/cas/${diagPut.sha256}`, {
            method: 'PUT',
            headers: {
              Authorization: `Bearer ${nodeToken}`,
              'Content-Type': 'application/octet-stream',
            },
            body,
          });
          assert.equal(putRes.status, 200);
          return {
            outcome: 'error',
            outputSha256: diagPut.sha256,
            error: 'remote_cas_capability_denied:missing_tool',
          };
        },
      });

      await client.connect();
      await waitFor(() => gw!.nodeBridge.connectedNodeIds().includes('mac-r54-err'), 3_000);

      await gw.bridge.upsertActor({
        id: 'coordinator',
        kind: 'root',
        name: 'Coordinator',
        status: 'idle',
        workDir: dir,
      });
      await gw.bridge.upsertActor({
        id: 'worker-fail',
        kind: 'worker',
        name: 'Fail Worker',
        parentId: 'coordinator',
        status: 'idle',
        model: 'codex/gpt-5',
        workDir: dir,
      });
      const issue = await gw.bridge.createIssue({
        title: 'R54 remote failure diagnostics test',
        body: 'test',
        status: 'doing',
        assignee: 'coordinator',
      });
      await gw.bridge.postInbox({
        targetActorId: 'worker-fail',
        senderId: 'coordinator',
        kind: 'delegate',
        refId: issue.id,
        readUrgency: 'now',
        payload: {
          text: 'run failing build',
          requiredCapabilities: ['gpu-metal'],
          blobRefs: [manifestSha],
          inputManifestSha256: manifestSha,
        },
      });

      await waitFor(() => observedTurnId.length > 0, 4_000);
      const turnId = observedTurnId;

      // Verify actor is running in Kernel DB before failure settles
      await waitFor(() => {
        const actor = kdb.raw.prepare(`SELECT status FROM actors WHERE id = 'worker-fail'`).get() as { status?: string } | undefined;
        return actor?.status === 'running';
      }, 3_000);

      releaseFail();

      await waitFor(() => {
        const actor = kdb.raw.prepare(`SELECT status FROM actors WHERE id = 'worker-fail'`).get() as { status?: string } | undefined;
        return actor?.status === 'held';
      }, 4_000);

      // Verify turn_attempts settled as failed and actor stayed held (not overwritten to idle by turn.release)
      const attempt = kdb.raw
        .prepare(`SELECT status, failure_reason FROM turn_attempts WHERE actor_id = 'worker-fail' AND turn_id = ? LIMIT 1`)
        .get(turnId) as { status?: string; failure_reason?: string } | undefined;
      assert.equal(attempt?.status, 'failed');
      assert.match(attempt?.failure_reason ?? '', /remote_cas_capability_denied/);

      const resultRec = gw.getNodeTurnResult(turnId);
      assert.ok(resultRec?.diagnostics, 'NodeTurnResultRecord must preserve diagnostics');
      assert.match(resultRec!.diagnostics!, /\[stderr\]/);
      assert.match(resultRec!.diagnostics!, /TS2304 Cannot find name Foo/);
      assert.match(resultRec!.diagnostics!, /\[stdout\]/);
      assert.match(resultRec!.diagnostics!, /tsc --noEmit exited with status 2/);
      assert.match(resultRec!.diagnostics!, /\[progress_tail\]/);
      assert.match(resultRec!.diagnostics!, /Compiling src\/main\.ts/);
      assert.ok(!resultRec!.diagnostics!.includes('sk-' + '1234567890abcdef1234567890abcdef'), 'diagnostics must redact secrets');

      // Verify messages_meta (ctx log / Console) and parent notification both carry the diagnostic summary
      const msgRow = kdb.raw
        .prepare(`SELECT summary, meta FROM messages_meta WHERE id = ?`)
        .get(`assistant:${turnId}`) as { summary?: string; meta?: string } | undefined;
      assert.ok(msgRow?.summary, 'assistant failure message must be recorded in messages_meta');
      assert.match(msgRow!.summary!, /TS2304 Cannot find name Foo/);
      assert.match(msgRow!.summary!, /tsc --noEmit exited with status 2/);
      assert.ok(!msgRow!.summary!.includes('sk-' + '1234567890abcdef1234567890abcdef'));
      const parsedMeta = JSON.parse(msgRow!.meta ?? '{}') as { diagnostics?: string; outputSha256?: string };
      assert.equal(parsedMeta.outputSha256, observedDiagSha);
      assert.match(parsedMeta.diagnostics ?? '', /TS2304 Cannot find name Foo/);

      const parentRow = kdb.raw
        .prepare(`SELECT payload FROM inbox WHERE target_actor_id = 'coordinator' AND sender_id = 'worker-fail' ORDER BY seq DESC LIMIT 1`)
        .get() as { payload?: string } | undefined;
      assert.ok(parentRow?.payload);
      const parentBody = (JSON.parse(parentRow!.payload!) as { body?: string }).body ?? '';
      assert.match(parentBody, /TS2304 Cannot find name Foo/);
      assert.match(parentBody, /Compiling src\/main\.ts/);
    } finally {
      releaseFail();
      await client?.close().catch(() => {});
      await gw?.close().catch(() => {});
      await kernel.close().catch(() => {});
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('3. releases Kernel turn lease on cancelActorTurn and NACK, and abandons stale commit on TURN_NOT_OWNED without unfenced fallback', async () => {
    const { dir, dbPath, tracesDir } = makeTmpEnv('leaf-r54-cancel-fallback-');
    const kdb = openKernelDb(dbPath);
    const now = 500_000;
    const manifestSha = 'a'.repeat(64);
    const casStore = new LocalCasBlobStore({ rootDir: tracesDir });
    const outSha = casStore.putSync(Buffer.from(JSON.stringify({
      schemaVersion: 1,
      turnId: 'turn-fallback-1',
      actorId: 'worker-fb',
      nodeId: 'mac-fb',
      text: 'done',
      artifacts: [],
    }), 'utf8')).sha256;

    try {
      kdb.inTransaction(() => {
        kdb.raw
          .prepare(`INSERT INTO actors (id, kind, name, status, model, work_dir, updated_at) VALUES (?, ?, ?, 'idle', ?, ?, ?)`)
          .run('coordinator', 'root', 'Coordinator', 'codex/gpt-5', dir, now);
        kdb.raw
          .prepare(`INSERT INTO actors (id, kind, name, parent_id, status, model, work_dir, updated_at) VALUES (?, ?, ?, ?, 'idle', ?, ?, ?)`)
          .run('worker-cancel', 'worker', 'Cancel Worker', 'coordinator', 'codex/gpt-5', dir, now);
        kdb.raw
          .prepare(`INSERT INTO actors (id, kind, name, parent_id, status, model, work_dir, updated_at) VALUES (?, ?, ?, ?, 'idle', ?, ?, ?)`)
          .run('worker-fb', 'worker', 'Fallback Worker', 'coordinator', 'codex/gpt-5', dir, now);
        kdb.raw
          .prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, read_urgency, payload, created_at, deliver_at) VALUES (?, 'coordinator', 'delegate', 'now', ?, ?, ?)`)
          .run('worker-cancel', JSON.stringify({ text: 'cancel me', requiredCapabilities: ['gpu-metal'], blobRefs: [manifestSha], inputManifestSha256: manifestSha }), now - 100, now - 100);
        kdb.raw
          .prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, read_urgency, payload, created_at, deliver_at) VALUES (?, 'coordinator', 'delegate', 'now', ?, ?, ?)`)
          .run('worker-fb', JSON.stringify({ text: 'fallback me', requiredCapabilities: ['gpu-metal'], blobRefs: [manifestSha], inputManifestSha256: manifestSha }), now - 100, now - 100);
      });

      const store = new GatewayRoStore({ dbPath, tracesDir });
      const node = makeRemoteNode('mac-fb', { lastSeenAt: now });
      const { bridge, leaseMachine, dispatches } = createMockBridge([node], { now: () => now });
      const rpcOps: Array<Record<string, unknown>> = [];
      const liveSeen: LiveEvent[] = [];
      const boundaryCalls: BoundaryRequest[] = [];
      const logEntries: Array<Record<string, unknown>> = [];
      let turnCounter = 0;

      const dispatcher = new GatewayNodeTurnDispatcher({
        workspaceStore: { cas: casStore, excluded: [] },
        nodeBridge: bridge,
        store,
        getNodeDispatchPolicy: () => ({ mode: 'active' }),
        getSchedulerState: () => ({ draining: false }),
        generateTurnId: (actorId) => actorId === 'worker-fb' ? 'turn-fallback-1' : `turn-cancel-${++turnCounter}`,
        now: () => now,
        log: (entry) => { logEntries.push(entry); },
        onLiveEvent: (ev) => { liveSeen.push(ev); },
        kernelRequest: async <T>(req: Record<string, unknown> & { op: string }): Promise<T> => {
          rpcOps.push(req);
          if (req.op === 'turn.acquire') {
            return { ok: true, actorId: req.actorId, turnId: req.turnId, leaseEpoch: 7 } as T;
          }
          return { ok: true } as T;
        },
        commitBoundary: async (boundary) => {
          boundaryCalls.push(boundary);
          if (boundary.actorId === 'worker-fb' && boundary.leaseEpoch !== undefined) {
            const err = new Error('Turn lease expired') as Error & { code: string };
            err.code = 'TURN_NOT_OWNED';
            throw err;
          }
          // Drain inbox on fallback commit
          kdb.inTransaction(() => {
            for (const seq of boundary.drainInboxSeqs ?? []) {
              kdb.raw.prepare(`UPDATE inbox SET drained_at = ? WHERE seq = ?`).run(now, seq);
            }
          });
          return { ok: true };
        },
        env: {},
      });

      assert.equal(await dispatcher.tickOnce(), 2);
      assert.equal(dispatches.length, 2);
      assert.equal(rpcOps.filter((r) => r.op === 'turn.acquire').length, 2);

      // Cancel worker-cancel -> must release Kernel turn lease with outcome='interrupted'
      const cancelRes = dispatcher.cancelActorTurn('worker-cancel', 'user_stop');
      assert.equal(cancelRes.cancelled, true);
      await waitFor(() => rpcOps.some((r) => r.op === 'turn.release' && r.actorId === 'worker-cancel'), 1_000);
      const cancelRel = rpcOps.find((r) => r.op === 'turn.release' && r.actorId === 'worker-cancel')!;
      assert.equal(cancelRel.leaseEpoch, 7);
      assert.equal(cancelRel.outcome, 'interrupted');
      assert.ok(liveSeen.some((ev) => ev.actorId === 'worker-cancel' && ev.kind === 'status' && ev.text === 'cancelled'));

      // Complete worker-fb -> commitBoundary with leaseEpoch=7 throws TURN_NOT_OWNED;
      // R61-2: dispatcher MUST abandon the stale commit (NO unfenced fallback retry without leaseEpoch/turnId).
      leaseMachine.completeTurn('turn-fallback-1', 'mac-fb', 1, 'ok', now + 20, { outputSha256: outSha });
      dispatcher.onTurnComplete('turn-fallback-1', 'ok', { nodeId: 'mac-fb', outputSha256: outSha, completedAt: now + 20 });
      await waitFor(
        () => logEntries.some((e) => e.event === 'gateway.node_turn_dispatcher.remote_cas_stale_commit_abandoned'),
        1_500,
      );

      assert.equal(boundaryCalls.length, 1, 'must NOT retry commitBoundary without lease fence on TURN_NOT_OWNED');
      assert.equal(boundaryCalls[0]!.turnId, 'turn-fallback-1');
      assert.equal(boundaryCalls[0]!.leaseEpoch, 7);
      assert.equal(boundaryCalls[0]!.turnAttemptSettlement?.status, 'completed');
      const abandonedLog = logEntries.find(
        (e) => e.event === 'gateway.node_turn_dispatcher.remote_cas_stale_commit_abandoned',
      )!;
      assert.equal(abandonedLog.actorId, 'worker-fb');
      assert.equal(abandonedLog.turnId, 'turn-fallback-1');
      assert.equal(abandonedLog.stage, 'commit_boundary');
      assert.equal(abandonedLog.reason, 'turn_not_owned');

      await dispatcher.stop();
      store.close();
    } finally {
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('4. R84-1: abandons stale remote-cas commit immediately on ATTEMPT_ALREADY_SETTLED without retry loop', async () => {
    const { dir, dbPath, tracesDir } = makeTmpEnv('leaf-r84-attempt-settled-');
    const kdb = openKernelDb(dbPath);
    try {
      const now = 5_000_000;
      const manifestSha = 'b'.repeat(64);
      const casStore = new LocalCasBlobStore({ rootDir: tracesDir });
      const outSha1 = casStore.putSync(Buffer.from(JSON.stringify({
        schemaVersion: 1,
        turnId: 'turn-r84-1',
        actorId: 'worker-settled-code',
        nodeId: 'mac-r84',
        text: 'done',
        artifacts: [],
      }), 'utf8')).sha256;
      const outSha2 = casStore.putSync(Buffer.from(JSON.stringify({
        schemaVersion: 1,
        turnId: 'turn-r84-2',
        actorId: 'worker-settled-msg',
        nodeId: 'mac-r84',
        text: 'done',
        artifacts: [],
      }), 'utf8')).sha256;

      kdb.inTransaction(() => {
        kdb.raw
          .prepare(`INSERT INTO actors (id, kind, name, status, model, work_dir, updated_at) VALUES (?, ?, ?, 'idle', ?, ?, ?)`)
          .run('coordinator', 'root', 'Coordinator', 'codex/gpt-5', dir, now);
        kdb.raw
          .prepare(`INSERT INTO actors (id, kind, name, parent_id, status, model, work_dir, updated_at) VALUES (?, ?, ?, ?, 'idle', ?, ?, ?)`)
          .run('worker-settled-code', 'worker', 'WorkerSettledCode', 'coordinator', 'codex/gpt-5', dir, now);
        kdb.raw
          .prepare(`INSERT INTO actors (id, kind, name, parent_id, status, model, work_dir, updated_at) VALUES (?, ?, ?, ?, 'idle', ?, ?, ?)`)
          .run('worker-settled-msg', 'worker', 'WorkerSettledMsg', 'coordinator', 'codex/gpt-5', dir, now);
        kdb.raw
          .prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, read_urgency, payload, created_at, deliver_at) VALUES (?, 'coordinator', 'delegate', 'now', ?, ?, ?)`)
          .run('worker-settled-code', JSON.stringify({ text: 'go', requiredCapabilities: ['gpu-metal'], blobRefs: [manifestSha], inputManifestSha256: manifestSha }), now - 100, now - 100);
        kdb.raw
          .prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, read_urgency, payload, created_at, deliver_at) VALUES (?, 'coordinator', 'delegate', 'now', ?, ?, ?)`)
          .run('worker-settled-msg', JSON.stringify({ text: 'go', requiredCapabilities: ['gpu-metal'], blobRefs: [manifestSha], inputManifestSha256: manifestSha }), now - 100, now - 100);
      });

      const store = new GatewayRoStore({ dbPath, tracesDir });
      const node = makeRemoteNode('mac-r84', { lastSeenAt: now });
      const { bridge, dispatches, leaseMachine } = createMockBridge([node], { now: () => now });
      const boundaryCalls: BoundaryRequest[] = [];
      const logEntries: Array<Record<string, unknown>> = [];
      let turnSeq = 0;

      const dispatcher = new GatewayNodeTurnDispatcher({
        workspaceStore: { cas: casStore, excluded: [] },
        nodeBridge: bridge,
        store,
        getNodeDispatchPolicy: () => ({ mode: 'active' }),
        getSchedulerState: () => ({ draining: false }),
        generateTurnId: () => `turn-r84-${++turnSeq}`,
        now: () => now,
        log: (entry) => { logEntries.push(entry); },
        kernelRequest: async <T>(req: Record<string, unknown> & { op: string }): Promise<T> => {
          if (req.op === 'turn.acquire') {
            return { ok: true, actorId: req.actorId, turnId: req.turnId, leaseEpoch: 9 } as T;
          }
          return { ok: true } as T;
        },
        commitBoundary: async (boundary) => {
          boundaryCalls.push(boundary);
          if (boundary.actorId === 'worker-settled-code') {
            const err = new Error('attempt settled') as Error & { code: string };
            err.code = 'ATTEMPT_ALREADY_SETTLED';
            throw err;
          }
          throw new Error(
            `TurnAttempt att-9 for actor ${boundary.actorId} is already terminal (status=interrupted); rejecting additional side effects`,
          );
        },
        env: {},
      });

      assert.equal(await dispatcher.tickOnce(), 2);
      assert.equal(dispatches.length, 2);

      for (const [turnId, sha] of [['turn-r84-1', outSha1], ['turn-r84-2', outSha2]] as const) {
        leaseMachine.completeTurn(turnId, 'mac-r84', 1, 'ok', now + 20, { outputSha256: sha });
        dispatcher.onTurnComplete(turnId, 'ok', { nodeId: 'mac-r84', outputSha256: sha, completedAt: now + 20 });
      }

      await waitFor(
        () =>
          logEntries.filter((e) => e.event === 'gateway.node_turn_dispatcher.remote_cas_stale_commit_abandoned')
            .length === 2,
        1_500,
      );

      // Allow another tick to verify zero retries occur after abandoning
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(boundaryCalls.length, 2, 'must NOT retry commitBoundary after ATTEMPT_ALREADY_SETTLED');
      assert.equal(
        logEntries.filter((e) => e.event === 'gateway.node_turn_dispatcher.remote_cas_stale_commit_abandoned').length,
        2,
      );

      await dispatcher.stop();
      store.close();
    } finally {
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Discovery R61-2 & R61-4: remote-cas lease fencing before host writeback and offline workspace cleanup reconciliation', { concurrency: 4 }, () => {
  it('1. R61-2: verifies Kernel lease before applyWorkspace/applyDeliverables and abandons stale writeback when lease is lost', async () => {
    const { dir, dbPath, tracesDir } = makeTmpEnv('leaf-r61-prewrite-fence-');
    const kdb = openKernelDb(dbPath);
    const now = 600_000;
    const coordDir = path.join(dir, 'coord-work');
    const workerDir = path.join(dir, 'worker-work');
    const deliverablesDir = path.join(coordDir, 'deliverables', 'I6101');
    fs.mkdirSync(deliverablesDir, { recursive: true });
    fs.mkdirSync(workerDir, { recursive: true });
    fs.writeFileSync(path.join(workerDir, 'app.txt'), 'fresh-host-content', 'utf8');
    fs.writeFileSync(path.join(deliverablesDir, 'report.md'), 'fresh-deliverable', 'utf8');

    const casStore = new LocalCasBlobStore({ rootDir: tracesDir });
    const staleWsBlob = casStore.putSync(Buffer.from('STALE-OVERWRITE', 'utf8'));
    const staleDelivBlob = casStore.putSync(Buffer.from('STALE-DELIVERABLE', 'utf8'));
    const outSha = casStore.putSync(
      Buffer.from(
        JSON.stringify({
          schemaVersion: 1,
          turnId: 'turn-stale-write-1',
          actorId: 'worker-fence',
          nodeId: 'mac-r61',
          text: 'stale completed',
          artifacts: [
            { path: 'app.txt', sha256: staleWsBlob.sha256, bytes: staleWsBlob.bytes },
            { path: 'deliverables/I6101/report.md', sha256: staleDelivBlob.sha256, bytes: staleDelivBlob.bytes },
          ],
        }),
        'utf8',
      ),
    ).sha256;

    try {
      kdb.inTransaction(() => {
        kdb.raw
          .prepare(`INSERT INTO actors (id, kind, name, status, model, work_dir, updated_at) VALUES (?, ?, ?, 'idle', ?, ?, ?)`)
          .run('coordinator', 'root', 'Coordinator', 'codex/gpt-5', coordDir, now);
        kdb.raw
          .prepare(`INSERT INTO actors (id, kind, name, parent_id, status, model, work_dir, updated_at) VALUES (?, ?, ?, ?, 'idle', ?, ?, ?)`)
          .run('worker-fence', 'worker', 'Fence Worker', 'coordinator', 'codex/gpt-5', workerDir, now);
        kdb.raw
          .prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, read_urgency, payload, created_at, deliver_at) VALUES (?, 'coordinator', 'delegate', 'I6101', 'now', ?, ?, ?)`)
          .run(
            'worker-fence',
            JSON.stringify({ text: 'edit app.txt', requiredCapabilities: ['gpu-metal'] }),
            now - 100,
            now - 100,
          );
      });

      const store = new GatewayRoStore({ dbPath, tracesDir });
      const node = makeRemoteNode('mac-r61', { lastSeenAt: now });
      const { bridge, leaseMachine } = createMockBridge([node], { now: () => now });
      const rpcOps: Array<Record<string, unknown>> = [];
      const boundaryCalls: BoundaryRequest[] = [];
      const logs: Array<Record<string, unknown>> = [];
      const memStore = makeMemoryTurnResultStore();
      let leaseActive = true;

      const dispatcher = new GatewayNodeTurnDispatcher({
        workspaceStore: { cas: casStore, excluded: [] },
        putInputManifest: (data) => casStore.putSync(data).sha256,
        nodeBridge: bridge,
        store,
        turnResultStore: memStore.store,
        getNodeDispatchPolicy: () => ({ mode: 'active' }),
        getSchedulerState: () => ({ draining: false }),
        generateTurnId: () => 'turn-stale-write-1',
        now: () => now,
        log: (entry) => { logs.push(entry); },
        kernelRequest: async <T>(req: Record<string, unknown> & { op: string }): Promise<T> => {
          rpcOps.push(req);
          if (req.op === 'turn.acquire') {
            return { ok: true, actorId: req.actorId, turnId: req.turnId, leaseEpoch: 11 } as T;
          }
          if (req.op === 'turn.heartbeat') {
            if (!leaseActive) {
              return { ok: false, reason: 'not_owned', actorId: req.actorId } as T;
            }
            return { ok: true, actorId: req.actorId, turnId: req.turnId, leaseEpoch: req.leaseEpoch } as T;
          }
          return { ok: true } as T;
        },
        commitBoundary: async (boundary) => {
          boundaryCalls.push(boundary);
          return { ok: true };
        },
        env: {},
      });

      assert.equal(await dispatcher.tickOnce(), 1);
      assert.ok(rpcOps.some((r) => r.op === 'turn.acquire' && r.turnId === 'turn-stale-write-1'));

      // Lease is preempted/lost before the stale remote turn completes.
      leaseActive = false;
      leaseMachine!.completeTurn('turn-stale-write-1', 'mac-r61', 1, 'ok', now + 50, { outputSha256: outSha });
      dispatcher.onTurnComplete('turn-stale-write-1', 'ok', {
        nodeId: 'mac-r61',
        outputSha256: outSha,
        completedAt: now + 50,
      });

      await waitFor(
        () => logs.some((e) => e.event === 'gateway.node_turn_dispatcher.remote_cas_stale_commit_abandoned'),
        2_000,
      );

      // Heartbeat MUST have checked the lease before writing disk.
      const hbCall = rpcOps.find((r) => r.op === 'turn.heartbeat');
      assert.ok(hbCall, 'must call turn.heartbeat to verify lease before host disk writeback');
      assert.equal(hbCall!.turnId, 'turn-stale-write-1');
      assert.equal(hbCall!.leaseEpoch, 11);

      // Host workspace AND deliverables MUST remain untouched!
      assert.equal(fs.readFileSync(path.join(workerDir, 'app.txt'), 'utf8'), 'fresh-host-content');
      assert.equal(fs.readFileSync(path.join(deliverablesDir, 'report.md'), 'utf8'), 'fresh-deliverable');

      // Boundary MUST NOT have been committed, and pendingDrains MUST be cleared.
      assert.equal(boundaryCalls.length, 0, 'must not call commitBoundary when pre-write lease check fails');
      assert.equal(memStore.pendingDrains.size, 0, 'abandoned stale drain must be removed from pendingDrains');

      const logEntry = logs.find((e) => e.event === 'gateway.node_turn_dispatcher.remote_cas_stale_commit_abandoned')!;
      assert.equal(logEntry.stage, 'pre_write_lease_check');
      assert.equal(logEntry.reason, 'not_owned');
      assert.equal(logEntry.leaseEpoch, 11);

      // Inbox row remains undrained for the newer owner.
      const inboxRow = kdb.raw.prepare(`SELECT drained_at FROM inbox WHERE target_actor_id = 'worker-fence'`).get() as {
        drained_at?: number | null;
      };
      assert.equal(inboxRow.drained_at, null);

      await dispatcher.stop();
      store.close();
    } finally {
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('2. R61-2 E2E (real Kernel): preempted remote-cas turn cannot overwrite host workspace or pollute Kernel state', async () => {
    const { dir, dbPath, tracesDir } = makeTmpEnv('leaf-r61-kernel-e2e-');
    const socketPath = path.join(dir, 'kernel.sock');
    const workerDir = path.join(dir, 'worker-e2e');
    fs.mkdirSync(workerDir, { recursive: true });
    fs.writeFileSync(path.join(workerDir, 'code.ts'), 'export const version = 1;\n', 'utf8');

    const kdb = openKernelDb(dbPath);
    const kernel = new KernelServer(kdb, {
      socketPath,
      tracesDir,
      dataDir: dir,
      env: {},
    });
    await kernel.start();
    const adminRpc = new LazyKernelUdsRpcClient(socketPath);
    const casStore = new LocalCasBlobStore({ rootDir: tracesDir });
    const now = Date.now();

    try {
      kdb.inTransaction(() => {
        kdb.raw
          .prepare(`INSERT INTO actors (id, kind, name, status, model, work_dir, updated_at) VALUES (?, ?, ?, 'idle', ?, ?, ?)`)
          .run('coordinator', 'root', 'Coordinator', 'codex/gpt-5', dir, now);
        kdb.raw
          .prepare(`INSERT INTO actors (id, kind, name, parent_id, status, model, work_dir, updated_at) VALUES (?, ?, ?, ?, 'idle', ?, ?, ?)`)
          .run('worker-e2e', 'worker', 'Worker E2E', 'coordinator', 'codex/gpt-5', workerDir, now);
        kdb.raw
          .prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, read_urgency, payload, created_at, deliver_at) VALUES (?, 'coordinator', 'delegate', 'now', ?, ?, ?)`)
          .run('worker-e2e', JSON.stringify({ text: 'update code.ts', requiredCapabilities: ['gpu-metal'] }), now - 100, now - 100);
      });

      const store = new GatewayRoStore({ dbPath, tracesDir });
      const node = makeRemoteNode('mac-r61-e2e', { lastSeenAt: now });
      const { bridge, leaseMachine } = createMockBridge([node], { now: () => Date.now() });
      const logs: Array<Record<string, unknown>> = [];

      const dispatcher = new GatewayNodeTurnDispatcher({
        workspaceStore: { cas: casStore, excluded: [] },
        putInputManifest: (data) => casStore.putSync(data).sha256,
        nodeBridge: bridge,
        store,
        kernelSocketPath: socketPath,
        commitBoundary: (boundary) => adminRpc.request({ op: 'boundary.commit', boundary }),
        getNodeDispatchPolicy: () => ({ mode: 'active' }),
        getSchedulerState: () => ({ draining: false }),
        generateTurnId: () => 'turn-e2e-stale-1',
        log: (entry) => { logs.push(entry); },
        env: {},
      });

      assert.equal(await dispatcher.tickOnce(), 1);
      const runningRow = kdb.raw
        .prepare(`SELECT turn_id, lease_epoch, status FROM turn_attempts WHERE actor_id = 'worker-e2e' AND turn_id = 'turn-e2e-stale-1'`)
        .get() as { turn_id?: string; lease_epoch?: number; status?: string } | undefined;
      assert.equal(runningRow?.status, 'running');
      assert.ok(typeof runningRow?.lease_epoch === 'number' && runningRow.lease_epoch > 0);

      // Simulate Kernel lease release + preemption by a newer runner turn (turn-e2e-new-2).
      await adminRpc.request({
        op: 'turn.release',
        actorId: 'worker-e2e',
        turnId: 'turn-e2e-stale-1',
        leaseEpoch: runningRow!.lease_epoch,
        outcome: 'interrupted',
        failureReason: 'preempted_by_test',
      });
      const newAcq = await adminRpc.request<{ ok: boolean; leaseEpoch: number }>({
        op: 'turn.acquire',
        actorId: 'worker-e2e',
        turnId: 'turn-e2e-new-2',
      });
      assert.equal(newAcq.ok, true);

      // Stale remote node now returns a completed output trying to overwrite code.ts.
      const staleBlob = casStore.putSync(Buffer.from('export const version = 999;\n', 'utf8'));
      const outSha = casStore.putSync(
        Buffer.from(
          JSON.stringify({
            schemaVersion: 1,
            turnId: 'turn-e2e-stale-1',
            actorId: 'worker-e2e',
            nodeId: 'mac-r61-e2e',
            text: 'stale e2e done',
            artifacts: [{ path: 'code.ts', sha256: staleBlob.sha256, bytes: staleBlob.bytes }],
          }),
          'utf8',
        ),
      ).sha256;

      leaseMachine!.completeTurn('turn-e2e-stale-1', 'mac-r61-e2e', 1, 'ok', Date.now(), { outputSha256: outSha });
      dispatcher.onTurnComplete('turn-e2e-stale-1', 'ok', {
        nodeId: 'mac-r61-e2e',
        outputSha256: outSha,
        completedAt: Date.now(),
      });

      await waitFor(
        () => logs.some((e) => e.event === 'gateway.node_turn_dispatcher.remote_cas_stale_commit_abandoned'),
        3_000,
      );

      // Host file MUST remain at version 1.
      assert.equal(fs.readFileSync(path.join(workerDir, 'code.ts'), 'utf8'), 'export const version = 1;\n');

      // Coordinator MUST NOT receive stale completion message; worker-e2e MUST still be running turn-e2e-new-2.
      const parentMsgs = kdb.raw
        .prepare(`SELECT COUNT(*) AS cnt FROM inbox WHERE target_actor_id = 'coordinator' AND sender_id = 'worker-e2e'`)
        .get() as { cnt: number };
      assert.equal(parentMsgs.cnt, 0, 'stale turn must not notify parent');

      const actorRow = kdb.raw.prepare(`SELECT status FROM actors WHERE id = 'worker-e2e'`).get() as { status?: string };
      assert.equal(actorRow.status, 'running');

      const staleMsg = kdb.raw
        .prepare(`SELECT id FROM messages_meta WHERE id = 'assistant:turn-e2e-stale-1'`)
        .get();
      assert.equal(staleMsg, undefined, 'stale turn must not write messages_meta');

      await dispatcher.stop();
      store.close();
    } finally {
      await adminRpc.close().catch(() => {});
      await kernel.close().catch(() => {});
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('3. R61-4: defers workspace cleanup when remote-cas node is offline, retains remoteSessions, and flushes on onNodeRegistered', async () => {
    const { dir, dbPath, tracesDir } = makeTmpEnv('leaf-r61-offline-cleanup-');
    const kdb = openKernelDb(dbPath);
    const now = 700_000;
    const casStore = new LocalCasBlobStore({ rootDir: tracesDir });
    const manifestSha = casStore.putSync(Buffer.from(JSON.stringify({ prompt: 'work on laptop' }), 'utf8')).sha256;
    const outSha = casStore.putSync(
      Buffer.from(
        JSON.stringify({
          schemaVersion: 1,
          turnId: 'turn-laptop-1',
          actorId: 'worker-laptop',
          nodeId: 'mac-laptop-1',
          runtimeId: 'codex',
          text: 'done on laptop',
          artifacts: [],
        }),
        'utf8',
      ),
    ).sha256;

    try {
      kdb.inTransaction(() => {
        kdb.raw
          .prepare(`INSERT INTO actors (id, kind, name, status, model, work_dir, updated_at) VALUES (?, ?, ?, 'idle', ?, ?, ?)`)
          .run('coordinator', 'root', 'Coordinator', 'codex/gpt-5', dir, now);
        kdb.raw
          .prepare(`INSERT INTO actors (id, kind, name, parent_id, status, model, work_dir, updated_at) VALUES (?, ?, ?, ?, 'idle', ?, ?, ?)`)
          .run('worker-laptop', 'worker', 'Laptop Worker', 'coordinator', 'codex/gpt-5', dir, now);
        kdb.raw
          .prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, read_urgency, payload, created_at, deliver_at) VALUES (?, 'coordinator', 'delegate', 'I6104', 'now', ?, ?, ?)`)
          .run(
            'worker-laptop',
            JSON.stringify({
              text: 'work on laptop',
              requiredCapabilities: ['gpu-metal'],
              blobRefs: [manifestSha],
              inputManifestSha256: manifestSha,
            }),
            now - 100,
            now - 100,
          );
      });

      const store = new GatewayRoStore({ dbPath, tracesDir });
      let nodeOnline = true;
      const macNode = makeRemoteNode('mac-laptop-1', { lastSeenAt: now });
      const { bridge: baseBridge, leaseMachine } = createMockBridge([macNode], { now: () => now });
      const cleanupCalls: Array<{ nodeId: string; actorId: string; issueId?: string; reason?: string; sent: boolean }> = [];
      const bridge = {
        ...baseBridge,
        getNode: (nodeId: string) => (nodeOnline && nodeId === 'mac-laptop-1' ? macNode : null),
        listNodes: () => (nodeOnline ? [macNode] : []),
        connectedNodeIds: () => (nodeOnline ? ['mac-laptop-1'] : []),
        cleanupWorkspace: (nodeId: string, req: { actorId: string; issueId?: string; reason?: string }) => {
          const sent = nodeOnline && nodeId === 'mac-laptop-1';
          cleanupCalls.push({ nodeId, ...req, sent });
          return sent;
        },
      };

      const memStore = makeMemoryTurnResultStore();
      const logs: Array<Record<string, unknown>> = [];
      const dispatcher = new GatewayNodeTurnDispatcher({
        workspaceStore: { cas: casStore, excluded: [] },
        nodeBridge: bridge,
        store,
        turnResultStore: memStore.store,
        getNodeDispatchPolicy: () => ({ mode: 'active' }),
        getSchedulerState: () => ({ draining: false }),
        generateTurnId: () => 'turn-laptop-1',
        now: () => now,
        log: (entry) => { logs.push(entry); },
        commitBoundary: async (boundary) => {
          kdb.inTransaction(() => {
            for (const seq of boundary.drainInboxSeqs ?? []) {
              kdb.raw.prepare(`UPDATE inbox SET drained_at = ? WHERE seq = ?`).run(now, seq);
            }
          });
          return { ok: true };
        },
        env: {},
      });

      // 1. Dispatch & complete turn so remoteSession is recorded for (worker-laptop) on mac-laptop-1.
      assert.equal(await dispatcher.tickOnce(), 1);
      leaseMachine!.completeTurn('turn-laptop-1', 'mac-laptop-1', 1, 'ok', now + 10, { outputSha256: outSha });
      dispatcher.onTurnComplete('turn-laptop-1', 'ok', {
        nodeId: 'mac-laptop-1',
        outputSha256: outSha,
        completedAt: now + 10,
      });
      await waitFor(() => memStore.remoteSessions.size === 1, 1_500);

      // 2. Laptop goes offline (lid closed), then worker terminates -> forgetActor -> cleanupActorWorkspace.
      nodeOnline = false;
      dispatcher.forgetActor('worker-laptop');

      assert.equal(cleanupCalls.length, 1);
      assert.equal(cleanupCalls[0]!.sent, false);
      assert.equal(cleanupCalls[0]!.nodeId, 'mac-laptop-1');
      assert.equal(cleanupCalls[0]!.actorId, 'worker-laptop');
      assert.equal(cleanupCalls[0]!.reason, 'actor_terminal');

      // Remote session MUST be retained while node is offline (not prematurely deleted).
      assert.equal(memStore.remoteSessions.size, 1, 'remoteSession must be retained when cleanup send fails');
      assert.equal(memStore.deleteCalls.length, 0, 'turnResultStore.deleteRemoteSession must not run while offline');
      assert.ok(
        logs.some((e) => e.event === 'gateway.node_turn_dispatcher.workspace_cleanup_deferred' && e.nodeId === 'mac-laptop-1'),
      );

      // 3. Laptop reconnects -> onNodeRegistered automatically replays workspace.cleanup and purges retained session.
      nodeOnline = true;
      dispatcher.onNodeRegistered(macNode);

      assert.equal(cleanupCalls.length, 2, 'onNodeRegistered must replay deferred workspace.cleanup');
      assert.equal(cleanupCalls[1]!.sent, true);
      assert.equal(cleanupCalls[1]!.nodeId, 'mac-laptop-1');
      assert.equal(cleanupCalls[1]!.actorId, 'worker-laptop');
      assert.equal(cleanupCalls[1]!.reason, 'actor_terminal');
      assert.equal(memStore.remoteSessions.size, 0, 'retained remoteSession must be deleted once cleanup succeeds');
      assert.ok(
        logs.some((e) => e.event === 'gateway.node_turn_dispatcher.workspace_cleanup_flushed' && e.nodeId === 'mac-laptop-1'),
      );

      // 4. Subsequent reconnects MUST NOT send duplicate cleanup frames.
      dispatcher.onNodeRegistered(macNode);
      assert.equal(cleanupCalls.length, 2, 'flushed cleanup must not be re-sent on later reconnects');

      await dispatcher.stop();
      store.close();
    } finally {
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('4. R61-4: handles partial multi-node cleanup (online node cleaned immediately, offline node retained & flushed on reconnect)', async () => {
    const now = 800_000;
    const onlineNode = makeRemoteNode('node-online', { lastSeenAt: now });
    const offlineNode = makeRemoteNode('node-offline', { lastSeenAt: now });
    let offlineNodeConnected = false;

    const cleanupCalls: Array<{ nodeId: string; actorId: string; issueId?: string; reason?: string; sent: boolean }> = [];
    const { bridge: baseBridge } = createMockBridge([onlineNode], { now: () => now });
    const bridge = {
      ...baseBridge,
      getNode: (nodeId: string) => {
        if (nodeId === 'node-online') return onlineNode;
        if (nodeId === 'node-offline' && offlineNodeConnected) return offlineNode;
        return null;
      },
      listNodes: () => (offlineNodeConnected ? [onlineNode, offlineNode] : [onlineNode]),
      connectedNodeIds: () => (offlineNodeConnected ? ['node-online', 'node-offline'] : ['node-online']),
      cleanupWorkspace: (nodeId: string, req: { actorId: string; issueId?: string; reason?: string }) => {
        const sent = nodeId === 'node-online' || (nodeId === 'node-offline' && offlineNodeConnected);
        cleanupCalls.push({ nodeId, ...req, sent });
        return sent;
      },
    };

    const memStore = makeMemoryTurnResultStore();
    memStore.store.saveRemoteSession!({
      actorId: 'actor-multi',
      issueId: 'I1',
      nodeId: 'node-online',
      turns: [],
      updatedAt: now,
    });
    memStore.store.saveRemoteSession!({
      actorId: 'actor-multi',
      issueId: 'I2',
      nodeId: 'node-offline',
      turns: [],
      updatedAt: now,
    });

    const dispatcher = new GatewayNodeTurnDispatcher({
      nodeBridge: bridge,
      turnResultStore: memStore.store,
      getNodeDispatchPolicy: () => ({ mode: 'active' }),
      now: () => now,
      log: () => {},
      env: {},
    });

    const sentNow = dispatcher.cleanupActorWorkspace('actor-multi', undefined, 'actor_terminal');
    assert.equal(sentNow, true, 'returns true when at least one online node received cleanup');
    assert.equal(cleanupCalls.length, 2);
    assert.equal(cleanupCalls.find((c) => c.nodeId === 'node-online')?.sent, true);
    assert.equal(cleanupCalls.find((c) => c.nodeId === 'node-offline')?.sent, false);

    // Online node's session (I1) is pruned immediately; offline node's session (I2) is retained!
    assert.equal(memStore.store.getRemoteSession!('actor-multi', 'I1'), null);
    assert.ok(memStore.store.getRemoteSession!('actor-multi', 'I2'), 'offline node session must remain persisted');

    // Offline node comes back online -> deferred cleanup is flushed and I2 session is pruned.
    offlineNodeConnected = true;
    dispatcher.onNodeRegistered(offlineNode);

    assert.equal(cleanupCalls.length, 3);
    assert.equal(cleanupCalls[2]!.nodeId, 'node-offline');
    assert.equal(cleanupCalls[2]!.actorId, 'actor-multi');
    assert.equal(cleanupCalls[2]!.sent, true);
    assert.equal(memStore.store.getRemoteSession!('actor-multi', 'I2'), null);

    await dispatcher.stop();
  });
});

describe('Discovery R77 P1: Remote-CAS active & pending-drain blob keepalive against Kernel CAS GC', { concurrency: 4 }, () => {
  for (const worktree of [false, true]) {
    it(`keeps direct blobRefs through dispatch, restart adoption and GC (worktree=${worktree})`, async t => {
      const { dir, dbPath, tracesDir } = makeTmpEnv();
      const db = openKernelDb(dbPath);
      const im = new NodeTurnResultStoreDb(path.join(dir, 'node-turn-results.db'));
      const cas = new LocalCasBlobStore({ rootDir: tracesDir });
      const refs = ['first', 'second'].map(data => cas.putSync(data).sha256);
      let now = Date.now();
      const node = makeRemoteNode('remote', { lastSeenAt: now });
      const { bridge, dispatches } = createMockBridge([node], { now: () => now });
      const turnId = 'direct-turn';
      const actorId = 'direct-worker';
      const opts = {
        nodeBridge: bridge, workspaceStore: { cas }, now: () => now,
        getNodeDispatchPolicy: () => ({ mode: 'active' as const }),
        getSchedulerState: () => ({ draining: false }),
      };
      const first = new GatewayNodeTurnDispatcher({
        ...opts, turnResultStore: im, generateTurnId: () => turnId,
        listRunnable: () => [{ actorId, kind: 'worker', model: 'codex', oldestInboxSeq: 1,
          blobRefs: [...refs, refs[0]!, 'invalid'], requiredCapabilities: ['gpu-metal'] }],
      });
      const restarted = new GatewayNodeTurnDispatcher({
        ...opts, turnResultStore: im, listRunnable: () => [],
        kernelRequest: async <T>() => ({ leases: worktree ? [{
          turnId, actorId, nodeId: node.nodeId, status: 'active', acquiredAt: now,
          leaseId: 'lease', leaseEpoch: 1, worktreePath: dir,
        }] : [] }) as T,
      });
      t.after(async () => {
        await first.stop();
        await restarted.stop();
        im.close();
        db.close();
        fs.rmSync(dir, { recursive: true, force: true });
      });

      for (const sha of refs) backdateBlobMtime(cas, sha, now - DEFAULT_UNREFERENCED_BLOB_GRACE_MS);
      assert.equal(await first.tickOnce(), 1);
      assert.deepEqual(dispatches[0]!.frame.blobRefs, refs);
      assert.equal(dispatches[0]!.frame.inputManifestSha256, undefined);
      assert.equal((await runCasGcAsync(db, tracesDir, { now })).sweptBlobFiles, 0);
      now += 20 * 60_000;
      assert.equal(first.touchActiveRemoteCasBlobs(now), refs.length);
      await first.stop();
      assert.deepEqual(im.getDispatchedTurn(turnId)?.blobRefs, refs);

      now += 20 * 60_000;
      restarted.onNodeRegistered(node);
      await waitFor(() => !!restarted.getActiveActorTurn(actorId), 1_500);
      now += 20 * 60_000;
      assert.equal((await runCasGcAsync(db, tracesDir, { now })).sweptBlobFiles, 0);
      assert.equal(restarted.touchActiveRemoteCasBlobs(now), refs.length);
    });
  }

  it('1. 4-hour active Remote-CAS turn pins input manifest and workspace blobs across repeated Kernel CAS GC sweeps, then releases them after drain', async () => {
    const { dir, dbPath, tracesDir } = makeTmpEnv('leaf-r77-cas-gc-long-turn-');
    const kdb = openKernelDb(dbPath);
    let now = 1_700_000_000_000;
    const workerDir = path.join(dir, 'worker-work');
    fs.mkdirSync(workerDir, { recursive: true });
    const initialContent = 'initial-host-app-content\n';
    fs.writeFileSync(path.join(workerDir, 'app.txt'), initialContent, 'utf8');
    const initialSha = computeSha256(Buffer.from(initialContent, 'utf8'));

    kdb.raw.prepare(
      `INSERT INTO actors (id, kind, name, status, model, work_dir, updated_at)
       VALUES (?, 'worker', 'long-worker', 'idle', 'codex', ?, ?)`,
    ).run('worker-long', workerDir, now);
    kdb.raw.prepare(
      `INSERT INTO inbox (target_actor_id, sender_id, kind, read_urgency, payload, created_at, deliver_at)
       VALUES (?, 'root', 'message', 'now', ?, ?, ?)`,
    ).run('worker-long', JSON.stringify({ body: 'run 4h build', remotePrompt: 'run 4h build' }), now, now);
    const inboxSeq = (kdb.raw.prepare(`SELECT seq FROM inbox WHERE target_actor_id = ?`).get('worker-long') as { seq: number }).seq;

    const casStore = new LocalCasBlobStore({ rootDir: tracesDir });
    // Put an unrelated unreferenced blob to prove Kernel CAS GC is genuinely sweeping unpinned files.
    const orphanBlob = casStore.putSync(Buffer.from('unrelated-orphan-blob', 'utf8'), { now });
    backdateBlobMtime(casStore, orphanBlob.sha256, now);
    const directSha = casStore.putSync('direct input').sha256;
    backdateBlobMtime(casStore, directSha, now);

    const workspaceStore: WorkspaceStore = { cas: casStore, excluded: [dbPath, tracesDir] };
    const { bridge, dispatches, leaseMachine } = createMockBridge([makeRemoteNode('mac-long', { lastSeenAt: now })], { now: () => now });
    const roStore = new GatewayRoStore({ dbPath, tracesDir });
    const committedBoundaries: BoundaryRequest[] = [];
    const { store: turnResultStore } = makeMemoryTurnResultStore();

    const dispatcher = new GatewayNodeTurnDispatcher({
      nodeBridge: bridge,
      store: roStore,
      workspaceStore,
      putInputManifest: (data) => casStore.putSync(data, { now }).sha256,
      turnResultStore,
      commitBoundary: async (boundary) => {
        committedBoundaries.push(boundary);
        if (boundary.drainInboxSeqs?.length) {
          for (const seq of boundary.drainInboxSeqs) {
            kdb.raw.prepare(`UPDATE inbox SET drained_at = ? WHERE seq = ?`).run(now, seq);
          }
        }
        return { ok: true };
      },
      getNodeDispatchPolicy: () => ({ mode: 'active', canaryActorKinds: [] }),
      getSchedulerState: () => ({ draining: false, quarantinedActorIds: [] }),
      listRunnable: () => [
        {
          actorId: 'worker-long',
          kind: 'worker',
          model: 'codex/gpt-5',
          workDir: workerDir,
          remotePrompt: 'run 4h build',
          blobRefs: [directSha, initialSha],
          requiredCapabilities: ['gpu-metal'],
          oldestInboxSeq: inboxSeq,
          inboxSeqs: [inboxSeq],
          effort: 'persistent',
        },
      ],
      now: () => now,
      casKeepaliveMs: 5 * 60_000,
      ackTimeoutMs: 0,
      maxTurnDurationMs: 30 * 60_000,
      persistentMaxTurnDurationMs: 4 * 60 * 60_000,
      generateTurnId: () => 'turn-r77-long-4h',
      log: () => {},
    });

    try {
      const dispatched = await dispatcher.tickOnce();
      assert.equal(dispatched, 1);
      assert.equal(dispatches.length, 1);
      const manifestSha = dispatches[0]!.frame.inputManifestSha256;
      assert.ok(manifestSha, 'expected remote-cas inputManifestSha256');
      assert.equal(casStore.has(manifestSha), true);
      assert.equal(casStore.has(initialSha), true);

      // Simulate a ~4-hour active remote turn (3h50m within 4h goals limit) in 10-minute steps
      // with ongoing build output, running real Kernel CAS GC at 40m, 1h, 2h, 3h, and 3h50m.
      const gcCheckMinutes = new Set([40, 60, 120, 180, 230]);
      let progressSeq = 0;
      for (let minute = 10; minute <= 230; minute += 10) {
        now += 10 * 60_000;
        dispatcher.onTurnProgress({
          type: 'turn.progress',
          turnId: 'turn-r77-long-4h',
          seq: ++progressSeq,
          chunk: `build step ${minute}m\n`,
          ts: now,
        });
        await dispatcher.tickOnce();
        if (gcCheckMinutes.has(minute)) {
          const gcStats = await runCasGcAsync(kdb, tracesDir, { now, unreferencedBlobGraceMs: 30 * 60_000 });
          if (minute === 40) {
            assert.equal(casStore.has(orphanBlob.sha256), false, 'unpinned orphan blob should be swept by GC');
            assert.ok(gcStats.sweptBlobFiles >= 1, 'GC should actually sweep unpinned blobs');
          }
          assert.equal(casStore.has(manifestSha), true, `manifest must survive GC at t=${minute}m`);
          assert.equal(casStore.has(initialSha), true, `workspace input file must survive GC at t=${minute}m`);
          assert.equal(casStore.has(directSha), true, `direct input must survive GC at t=${minute}m`);
        }
      }

      // Remote node completes after 4 hours and uploads modified + added files.
      const updatedApp = Buffer.from('updated-after-4h\n', 'utf8');
      const addedFile = Buffer.from('new-artifact-content\n', 'utf8');
      const updatedAppSha = casStore.putSync(updatedApp, { now }).sha256;
      const addedFileSha = casStore.putSync(addedFile, { now }).sha256;
      const outputSha = casStore.putSync(
        Buffer.from(
          JSON.stringify({
            schemaVersion: 1,
            turnId: 'turn-r77-long-4h',
            actorId: 'worker-long',
            nodeId: 'mac-long',
            inputBlobRefs: [manifestSha],
            text: '4h build succeeded',
            artifacts: [
              {
                path: 'app.txt',
                action: 'modified',
                baseSha256: initialSha,
                sha256: updatedAppSha,
                sizeBytes: updatedApp.byteLength,
              },
              {
                path: 'result.txt',
                action: 'added',
                sha256: addedFileSha,
                sizeBytes: addedFile.byteLength,
              },
            ],
          }),
          'utf8',
        ),
        { now },
      ).sha256;

      leaseMachine!.completeTurn('turn-r77-long-4h', 'mac-long', 1, 'ok', now, { outputSha256: outputSha });
      dispatcher.onTurnComplete('turn-r77-long-4h', 'ok', {
        nodeId: 'mac-long',
        outputSha256: outputSha,
        completedAt: now,
      });

      await waitFor(() => committedBoundaries.length === 1, 3_000);

      assert.equal(committedBoundaries[0]!.actorStatus, 'idle');
      assert.equal(fs.readFileSync(path.join(workerDir, 'app.txt'), 'utf8'), 'updated-after-4h\n');
      assert.equal(fs.readFileSync(path.join(workerDir, 'result.txt'), 'utf8'), 'new-artifact-content\n');

      // Once drained and no longer active, blobs must be reclaimed naturally after the 30m GC grace window.
      now += DEFAULT_UNREFERENCED_BLOB_GRACE_MS + 60_000;
      await runCasGcAsync(kdb, tracesDir, { now });
      assert.equal(casStore.has(directSha), false, 'direct input should be reclaimed after turn drains');
      assert.equal(casStore.has(manifestSha), false, 'manifest should be reclaimed after turn drains');
      assert.equal(casStore.has(outputSha), false, 'output blob should be reclaimed after turn drains');
    } finally {
      await dispatcher.stop();
      roStore.close();
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('2. pending-drain retry window (>1h Kernel outage) pins manifest, outputSha256, artifact, and deliverable blobs against Kernel CAS GC', async () => {
    const { dir, dbPath, tracesDir } = makeTmpEnv('leaf-r77-cas-gc-pending-drain-');
    const kdb = openKernelDb(dbPath);
    let now = 1_700_010_000_000;
    const coordDir = path.join(dir, 'coord-work');
    const workerDir = path.join(dir, 'worker-work');
    fs.mkdirSync(coordDir, { recursive: true });
    fs.mkdirSync(workerDir, { recursive: true });
    const baseContent = 'base-file\n';
    fs.writeFileSync(path.join(workerDir, 'notes.txt'), baseContent, 'utf8');
    const baseSha = computeSha256(Buffer.from(baseContent, 'utf8'));

    kdb.raw.prepare(
      `INSERT INTO actors (id, kind, name, status, work_dir, updated_at)
       VALUES ('root', 'root', 'Master', 'idle', ?, ?)`,
    ).run(coordDir, now);
    kdb.raw.prepare(
      `INSERT INTO actors (id, kind, name, status, model, parent_id, issue_id, work_dir, updated_at)
       VALUES ('worker-drain', 'worker', 'drain-worker', 'idle', 'codex', 'root', 'I7701', ?, ?)`,
    ).run(workerDir, now);
    kdb.raw.prepare(
      `INSERT INTO inbox (target_actor_id, sender_id, kind, read_urgency, payload, created_at, deliver_at)
       VALUES ('worker-drain', 'root', 'message', 'now', ?, ?, ?)`,
    ).run(JSON.stringify({ body: 'write report', remotePrompt: 'write report' }), now, now);
    const inboxSeq = (kdb.raw.prepare(`SELECT seq FROM inbox WHERE target_actor_id = 'worker-drain'`).get() as { seq: number }).seq;

    const casStore = new LocalCasBlobStore({ rootDir: tracesDir });
    const workspaceStore: WorkspaceStore = { cas: casStore, excluded: [dbPath, tracesDir] };
    const { bridge, dispatches, leaseMachine } = createMockBridge([makeRemoteNode('mac-drain', { lastSeenAt: now })], { now: () => now });
    const roStore = new GatewayRoStore({ dbPath, tracesDir });
    const committedBoundaries: BoundaryRequest[] = [];
    const { store: turnResultStore } = makeMemoryTurnResultStore();
    let kernelDown = true;

    const dispatcher = new GatewayNodeTurnDispatcher({
      nodeBridge: bridge,
      store: roStore,
      workspaceStore,
      putInputManifest: (data) => casStore.putSync(data, { now }).sha256,
      turnResultStore,
      commitBoundary: async (boundary) => {
        if (kernelDown) throw new Error('ECONNREFUSED: kernel unavailable');
        committedBoundaries.push(boundary);
        for (const seq of boundary.drainInboxSeqs ?? []) {
          kdb.raw.prepare(`UPDATE inbox SET drained_at = ? WHERE seq = ?`).run(now, seq);
        }
        return { ok: true };
      },
      getNodeDispatchPolicy: () => ({ mode: 'active', canaryActorKinds: [] }),
      getSchedulerState: () => ({ draining: false, quarantinedActorIds: [] }),
      listRunnable: () => [
        {
          actorId: 'worker-drain',
          kind: 'worker',
          model: 'codex/gpt-5',
          issueId: 'I7701',
          workDir: workerDir,
          remotePrompt: 'write report',
          requiredCapabilities: ['gpu-metal'],
          oldestInboxSeq: inboxSeq,
          inboxSeqs: [inboxSeq],
        },
      ],
      now: () => now,
      casKeepaliveMs: 5 * 60_000,
      baseBackoffMs: 60_000,
      maxBackoffMs: 60_000,
      generateTurnId: () => 'turn-r77-pending-drain',
      log: () => {},
    });

    try {
      assert.equal(await dispatcher.tickOnce(), 1);
      const manifestSha = dispatches[0]!.frame.inputManifestSha256!;
      assert.ok(manifestSha);

      const modFile = Buffer.from('updated-during-outage\n', 'utf8');
      const delivFile = Buffer.from('# R77 Deliverable\n', 'utf8');
      const modSha = casStore.putSync(modFile, { now }).sha256;
      const delivSha = casStore.putSync(delivFile, { now }).sha256;
      const outputSha = casStore.putSync(
        Buffer.from(
          JSON.stringify({
            schemaVersion: 1,
            turnId: 'turn-r77-pending-drain',
            actorId: 'worker-drain',
            nodeId: 'mac-drain',
            inputBlobRefs: [manifestSha],
            text: 'done',
            artifacts: [
              {
                path: 'notes.txt',
                action: 'modified',
                baseSha256: baseSha,
                sha256: modSha,
                sizeBytes: modFile.byteLength,
              },
            ],
            deliverables: [
              {
                path: 'report.md',
                sha256: delivSha,
                sizeBytes: delivFile.byteLength,
              },
            ],
          }),
          'utf8',
        ),
        { now },
      ).sha256;

      leaseMachine!.completeTurn('turn-r77-pending-drain', 'mac-drain', 1, 'ok', now, { outputSha256: outputSha });
      dispatcher.onTurnComplete('turn-r77-pending-drain', 'ok', {
        nodeId: 'mac-drain',
        outputSha256: outputSha,
        completedAt: now,
      });

      // First drain attempt fails because Kernel is down; receipt remains in pendingDrains.
      await waitFor(() => turnResultStore.pendingDrains!().length === 1, 2_000);

      // Simulate 65 minutes of Kernel outage with repeated GC sweeps.
      for (let minute = 10; minute <= 65; minute += 10) {
        now += 10 * 60_000;
        await dispatcher.tickOnce();
        if (minute === 40 || minute === 60) {
          await runCasGcAsync(kdb, tracesDir, { now });
          assert.equal(casStore.has(manifestSha), true, `pending-drain manifest must survive GC at t=${minute}m`);
          assert.equal(casStore.has(outputSha), true, `pending-drain outputSha256 must survive GC at t=${minute}m`);
          assert.equal(casStore.has(modSha), true, `pending-drain artifact blob must survive GC at t=${minute}m`);
          assert.equal(casStore.has(delivSha), true, `pending-drain deliverable blob must survive GC at t=${minute}m`);
        }
      }

      // Kernel recovers -> pending drain succeeds with both workspace and deliverables intact.
      kernelDown = false;
      now += 10 * 60_000;
      await dispatcher.tickOnce();
      await waitFor(() => committedBoundaries.length === 1, 3_000);

      assert.equal(committedBoundaries[0]!.actorStatus, 'idle');
      assert.equal(fs.readFileSync(path.join(workerDir, 'notes.txt'), 'utf8'), 'updated-during-outage\n');
      assert.equal(
        fs.readFileSync(path.join(coordDir, 'deliverables', 'I7701', 'report.md'), 'utf8'),
        '# R77 Deliverable\n',
      );
    } finally {
      await dispatcher.stop();
      roStore.close();
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('3. packageGitWorkspace baseBundleCache hit refreshes bundle mtime so reused bundle survives Kernel CAS GC', async () => {
    const { dir, dbPath, tracesDir } = makeTmpEnv('leaf-r77-git-bundle-touch-');
    const kdb = openKernelDb(dbPath);
    const repoDir = path.join(dir, 'repo');
    fs.mkdirSync(repoDir, { recursive: true });
    const casStore = new LocalCasBlobStore({ rootDir: tracesDir });
    const workspaceStore: WorkspaceStore = { cas: casStore, excluded: [dbPath, tracesDir] };

    try {
      await execGitAsync(['init', '-b', 'main'], { cwd: repoDir });
      await execGitAsync(['config', 'user.name', 'Test'], { cwd: repoDir });
      await execGitAsync(['config', 'user.email', 'test@example.com'], { cwd: repoDir });
      fs.writeFileSync(path.join(repoDir, 'hello.txt'), 'hello git sync\n', 'utf8');
      await execGitAsync(['add', '.'], { cwd: repoDir });
      await execGitAsync(['commit', '-m', 'init'], { cwd: repoDir });

      const first = await packageGitWorkspace(workspaceStore, repoDir);
      assert.ok(first?.gitSync.bundleSha256);
      const bundleSha = first.gitSync.bundleSha256;

      // Backdate cached bundle to 29 minutes old (just shy of the 30-minute GC grace period).
      const baseNow = Date.now();
      backdateBlobMtime(casStore, bundleSha, baseNow - 29 * 60_000);

      // Re-package -> hits baseBundleCache and refreshes bundle mtime.
      let builtAgain = false;
      const second = await packageGitWorkspace(workspaceStore, repoDir, {
        onBundleCreate: () => { builtAgain = true; },
      });
      assert.equal(builtAgain, false, 'expected baseBundleCache hit');
      assert.equal(second?.gitSync.bundleSha256, bundleSha);

      // Run Kernel CAS GC at baseNow + 5 minutes (would have been 34m old without touch).
      await runCasGcAsync(kdb, tracesDir, { now: baseNow + 5 * 60_000 });
      assert.equal(casStore.has(bundleSha), true, 'reused cached git bundle must survive GC after mtime refresh');
    } finally {
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('4. casKeepaliveTimer periodically refreshes active blobs on real wall-clock intervals even without a worktree lease', async () => {
    const { dir, dbPath, tracesDir } = makeTmpEnv('leaf-r77-cas-timer-');
    const kdb = openKernelDb(dbPath);
    const workerDir = path.join(dir, 'worker-work');
    fs.mkdirSync(workerDir, { recursive: true });
    fs.writeFileSync(path.join(workerDir, 'index.ts'), 'export const x = 1;\n', 'utf8');

    const casStore = new LocalCasBlobStore({ rootDir: tracesDir });
    const workspaceStore: WorkspaceStore = { cas: casStore, excluded: [dbPath, tracesDir] };
    const { bridge, dispatches } = createMockBridge([makeRemoteNode('mac-timer')]);

    const dispatcher = new GatewayNodeTurnDispatcher({
      nodeBridge: bridge,
      workspaceStore,
      putInputManifest: (data) => casStore.putSync(data).sha256,
      getNodeDispatchPolicy: () => ({ mode: 'active', canaryActorKinds: [] }),
      getSchedulerState: () => ({ draining: false, quarantinedActorIds: [] }),
      listRunnable: () => [
        {
          actorId: 'worker-timer',
          kind: 'worker',
          model: 'codex/gpt-5',
          workDir: workerDir,
          remotePrompt: 'long task without worktree lease',
          requiredCapabilities: ['gpu-metal'],
          oldestInboxSeq: 1,
          inboxSeqs: [1],
        },
      ],
      tickMs: 5_000,
      casKeepaliveMs: 40,
      generateTurnId: () => 'turn-r77-timer',
      log: () => {},
    });

    try {
      dispatcher.start();
      await waitFor(() => dispatches.length === 1, 2_000);
      const manifestSha = dispatches[0]!.frame.inputManifestSha256!;
      const localPath = casStore.getLocalPath(manifestSha)!;
      assert.ok(localPath);

      // Force mtime to 2 hours in the past, then verify casKeepaliveTimer refreshes it.
      const staleMtime = Date.now() - 2 * 60 * 60_000;
      backdateBlobMtime(casStore, manifestSha, staleMtime);
      assert.ok(fs.statSync(localPath).mtimeMs <= staleMtime + 5_000);

      await waitFor(() => fs.statSync(localPath).mtimeMs > Date.now() - 60_000, 2_000);

      // Kernel CAS GC running now must preserve the refreshed manifest.
      await runCasGcAsync(kdb, tracesDir);
      assert.equal(casStore.has(manifestSha), true);
    } finally {
      await dispatcher.stop();
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Discovery R86 P1 #1: Remote-CAS atomic staging & rollback on commitBoundary fence or deliverables failure', { concurrency: 4 }, () => {
  it('1. rolls back Git worktree HEAD, working tree, and deliverables when commitBoundary throws TURN_NOT_OWNED', async () => {
    const { dir, dbPath, tracesDir } = makeTmpEnv('leaf-r86-wt-rollback-');
    const kdb = openKernelDb(dbPath);
    const now = 700_000;
    const coordDir = path.join(dir, 'coord-work');
    const repoDir = path.join(dir, 'repo');
    const worktreeDir = path.join(dir, 'worker-wt');
    const deliverablesDir = path.join(coordDir, 'deliverables', 'I8601');
    fs.mkdirSync(deliverablesDir, { recursive: true });
    fs.mkdirSync(repoDir, { recursive: true });

    try {
      await execGitAsync(['init', '-b', 'main'], { cwd: repoDir });
      fs.writeFileSync(path.join(repoDir, 'app.ts'), 'export const v = 1;\n', 'utf8');
      await execGitAsync(['add', 'app.ts'], { cwd: repoDir });
      await execGitAsync(['-c', 'user.name=test', '-c', 'user.email=test@localhost', 'commit', '-m', 'init'], { cwd: repoDir });
      await execGitAsync(['worktree', 'add', '-b', 'leaf/worker-wt/head', worktreeDir], { cwd: repoDir });
      const headBefore = await cleanWorktreeHead(worktreeDir, 'leaf/worker-wt/head');
      fs.writeFileSync(path.join(deliverablesDir, 'report.md'), 'original-report\n', 'utf8');

      const casStore = new LocalCasBlobStore({ rootDir: tracesDir });
      const realWorktreeDir = fs.realpathSync(worktreeDir);
      const workspaceJson = JSON.stringify({
        kind: 'worktree',
        id: 'wt-r86-1',
        repo: fs.realpathSync(repoDir),
        root: realWorktreeDir,
        branch: 'leaf/worker-wt/head',
        writeScope: ['**'],
      });

      kdb.inTransaction(() => {
        kdb.raw
          .prepare(`INSERT INTO actors (id, kind, name, status, model, work_dir, updated_at) VALUES (?, ?, ?, 'idle', ?, ?, ?)`)
          .run('coordinator', 'root', 'Coordinator', 'codex/gpt-5', coordDir, now);
        kdb.raw
          .prepare(`INSERT INTO actors (id, kind, name, parent_id, issue_id, status, model, work_dir, workspace_json, updated_at) VALUES (?, ?, ?, ?, ?, 'idle', ?, ?, ?, ?)`)
          .run('worker-wt', 'worker', 'WT Worker', 'coordinator', 'I8601', 'codex/gpt-5', realWorktreeDir, workspaceJson, now);
        kdb.raw
          .prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, read_urgency, payload, created_at, deliver_at) VALUES (?, 'coordinator', 'delegate', 'I8601', 'now', ?, ?, ?)`)
          .run(
            'worker-wt',
            JSON.stringify({ text: 'modify app.ts and emit report', requiredCapabilities: ['gpu-metal'] }),
            now - 100,
            now - 100,
          );
      });

      const store = new GatewayRoStore({ dbPath, tracesDir });
      const node = makeRemoteNode('mac-r86-wt', { lastSeenAt: now });
      const { bridge, leaseMachine, dispatches } = createMockBridge([node], { now: () => now });
      const logs: Array<Record<string, unknown>> = [];
      const memStore = makeMemoryTurnResultStore();
      let commitBoundaryCalls = 0;

      const dispatcher = new GatewayNodeTurnDispatcher({
        workspaceStore: { cas: casStore, excluded: [] },
        putInputManifest: async (data) => (await casStore.put(data)).sha256,
        nodeBridge: bridge,
        store,
        turnResultStore: memStore.store,
        getNodeDispatchPolicy: () => ({ mode: 'active' }),
        getSchedulerState: () => ({ draining: false }),
        generateTurnId: () => 'turn-r86-wt-1',
        now: () => now,
        log: (entry) => { logs.push(entry); },
        kernelRequest: async <T>(req: Record<string, unknown> & { op: string }): Promise<T> => {
          if (req.op === 'worktree_lease.acquire') {
            return {
              ok: true,
              lease: {
                leaseId: req.leaseId,
                leaseEpoch: 1,
                worktreePath: req.worktreePath,
                branch: req.branch,
                nodeId: req.nodeId,
                actorId: req.actorId,
                turnId: req.turnId,
                expiresAt: now + 60_000,
              },
            } as T;
          }
          if (req.op === 'turn.acquire') {
            return { ok: true, actorId: req.actorId, turnId: req.turnId, leaseEpoch: 7 } as T;
          }
          if (req.op === 'turn.heartbeat') {
            // Pre-write lease check passes; lease is lost right after apply before commitBoundary!
            return { ok: true, actorId: req.actorId, turnId: req.turnId, leaseEpoch: req.leaseEpoch } as T;
          }
          return { ok: true } as T;
        },
        commitBoundary: async () => {
          commitBoundaryCalls += 1;
          const headDuringCommit = (await execGitAsync(['rev-parse', '--verify', 'HEAD'], { cwd: realWorktreeDir })).trim();
          assert.notEqual(headDuringCommit, headBefore, 'worktree HEAD should have advanced before commitBoundary fence');
          assert.equal(fs.readFileSync(path.join(deliverablesDir, 'report.md'), 'utf8'), 'stale-report\n');
          const err = Object.assign(new Error('TURN_NOT_OWNED: lease preempted during writeback'), { code: 'TURN_NOT_OWNED' });
          throw err;
        },
        env: {},
      });

      assert.equal(await dispatcher.tickOnce(), 1);
      assert.equal(dispatches.length, 1);
      const inputManifestSha = dispatches[0]!.frame.inputManifestSha256!;
      const oldAppSha = computeSha256(Buffer.from('export const v = 1;\n', 'utf8'));
      const newAppBuf = Buffer.from('export const v = 2; // stale turn\n', 'utf8');
      const newAppBlob = await casStore.put(newAppBuf);
      const extraBuf = Buffer.from('should-not-remain\n', 'utf8');
      const extraBlob = await casStore.put(extraBuf);
      const newReportBuf = Buffer.from('stale-report\n', 'utf8');
      const newReportBlob = await casStore.put(newReportBuf);
      const extraDelivBuf = Buffer.from('extra-stale-deliv\n', 'utf8');
      const extraDelivBlob = await casStore.put(extraDelivBuf);

      const outputSha = (await casStore.put(Buffer.from(JSON.stringify({
        schemaVersion: 1,
        turnId: 'turn-r86-wt-1',
        actorId: 'worker-wt',
        nodeId: 'mac-r86-wt',
        inputBlobRefs: [inputManifestSha],
        text: 'done',
        artifacts: [
          { path: 'app.ts', action: 'modified', baseSha256: oldAppSha, sha256: newAppBlob.sha256, sizeBytes: newAppBuf.length },
          { path: 'added.txt', action: 'added', sha256: extraBlob.sha256, sizeBytes: extraBuf.length },
        ],
        deliverables: [
          { path: 'report.md', baseSha256: computeSha256('original-report\n'), sha256: newReportBlob.sha256, sizeBytes: newReportBuf.length },
          { path: 'sub/extra.md', sha256: extraDelivBlob.sha256, sizeBytes: extraDelivBuf.length },
        ],
      }), 'utf8'))).sha256;

      leaseMachine!.completeTurn('turn-r86-wt-1', 'mac-r86-wt', 1, 'ok', now + 50, { outputSha256: outputSha });
      dispatcher.onTurnComplete('turn-r86-wt-1', 'ok', {
        nodeId: 'mac-r86-wt',
        outputSha256: outputSha,
        completedAt: now + 50,
      });

      await waitFor(
        () => logs.some((e) => e.event === 'gateway.node_turn_dispatcher.remote_cas_stale_commit_abandoned'),
        3_000,
      );

      assert.equal(commitBoundaryCalls, 1);
      // Git branch HEAD and working tree MUST be rolled back to exact pre-drain state!
      const headAfter = await cleanWorktreeHead(realWorktreeDir, 'leaf/worker-wt/head');
      assert.equal(headAfter, headBefore, 'Git worktree HEAD must be rolled back on TURN_NOT_OWNED');
      assert.equal(await execGitAsync(['status', '--porcelain', '--untracked-files=all'], { cwd: realWorktreeDir }), '');
      assert.equal(fs.readFileSync(path.join(realWorktreeDir, 'app.ts'), 'utf8'), 'export const v = 1;\n');
      assert.equal(fs.existsSync(path.join(realWorktreeDir, 'added.txt')), false);

      // Deliverables MUST also be rolled back cleanly!
      assert.equal(fs.readFileSync(path.join(deliverablesDir, 'report.md'), 'utf8'), 'original-report\n');
      assert.equal(fs.existsSync(path.join(deliverablesDir, 'sub', 'extra.md')), false);
      assert.equal(fs.existsSync(path.join(deliverablesDir, 'sub')), false);

      assert.equal(memStore.pendingDrains.size, 0);
      const inboxRow = kdb.raw.prepare(`SELECT drained_at FROM inbox WHERE target_actor_id = 'worker-wt'`).get() as { drained_at?: number | null };
      assert.equal(inboxRow.drained_at, null);

      await dispatcher.stop();
      store.close();
    } finally {
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('2. rolls back plain-directory workspace (add/modify/delete) and deliverables when commitBoundary throws ATTEMPT_ALREADY_SETTLED', async () => {
    const { dir, dbPath, tracesDir } = makeTmpEnv('leaf-r86-plain-rollback-');
    const kdb = openKernelDb(dbPath);
    const now = 710_000;
    const coordDir = path.join(dir, 'coord-work');
    const workerDir = path.join(dir, 'worker-plain');
    const deliverablesDir = path.join(coordDir, 'deliverables', 'I8602');
    fs.mkdirSync(deliverablesDir, { recursive: true });
    fs.mkdirSync(workerDir, { recursive: true });
    fs.writeFileSync(path.join(workerDir, 'keep.txt'), 'keep-v1', 'utf8');
    fs.writeFileSync(path.join(workerDir, 'remove-me.txt'), 'delete-v1', 'utf8');
    fs.writeFileSync(path.join(deliverablesDir, 'summary.md'), 'summary-v1', 'utf8');

    try {
      const casStore = new LocalCasBlobStore({ rootDir: tracesDir });
      const realWorkerDir = fs.realpathSync(workerDir);

      kdb.inTransaction(() => {
        kdb.raw
          .prepare(`INSERT INTO actors (id, kind, name, status, model, work_dir, updated_at) VALUES (?, ?, ?, 'idle', ?, ?, ?)`)
          .run('coordinator', 'root', 'Coordinator', 'codex/gpt-5', coordDir, now);
        kdb.raw
          .prepare(`INSERT INTO actors (id, kind, name, parent_id, issue_id, status, model, work_dir, updated_at) VALUES (?, ?, ?, ?, ?, 'idle', ?, ?, ?)`)
          .run('worker-plain', 'worker', 'Plain Worker', 'coordinator', 'I8602', 'codex/gpt-5', realWorkerDir, now);
        kdb.raw
          .prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, read_urgency, payload, created_at, deliver_at) VALUES (?, 'coordinator', 'delegate', 'I8602', 'now', ?, ?, ?)`)
          .run(
            'worker-plain',
            JSON.stringify({ text: 'edit plain dir', requiredCapabilities: ['gpu-metal'] }),
            now - 100,
            now - 100,
          );
      });

      const store = new GatewayRoStore({ dbPath, tracesDir });
      const node = makeRemoteNode('mac-r86-plain', { lastSeenAt: now });
      const { bridge, leaseMachine, dispatches } = createMockBridge([node], { now: () => now });
      const logs: Array<Record<string, unknown>> = [];
      const memStore = makeMemoryTurnResultStore();

      const dispatcher = new GatewayNodeTurnDispatcher({
        workspaceStore: { cas: casStore, excluded: [] },
        putInputManifest: async (data) => (await casStore.put(data)).sha256,
        nodeBridge: bridge,
        store,
        turnResultStore: memStore.store,
        getNodeDispatchPolicy: () => ({ mode: 'active' }),
        getSchedulerState: () => ({ draining: false }),
        generateTurnId: () => 'turn-r86-plain-1',
        now: () => now,
        log: (entry) => { logs.push(entry); },
        kernelRequest: async <T>(req: Record<string, unknown> & { op: string }): Promise<T> => {
          if (req.op === 'turn.acquire') {
            return { ok: true, actorId: req.actorId, turnId: req.turnId, leaseEpoch: 9 } as T;
          }
          if (req.op === 'turn.heartbeat') {
            return { ok: true, actorId: req.actorId, turnId: req.turnId, leaseEpoch: req.leaseEpoch } as T;
          }
          return { ok: true } as T;
        },
        commitBoundary: async () => {
          assert.equal(fs.readFileSync(path.join(realWorkerDir, 'keep.txt'), 'utf8'), 'keep-v2-stale');
          assert.equal(fs.existsSync(path.join(realWorkerDir, 'remove-me.txt')), false);
          assert.equal(fs.readFileSync(path.join(realWorkerDir, 'nested', 'new.txt'), 'utf8'), 'added-stale');
          assert.equal(fs.readFileSync(path.join(deliverablesDir, 'summary.md'), 'utf8'), 'summary-v2-stale');
          const err = Object.assign(new Error('ATTEMPT_ALREADY_SETTLED: attempt already terminal'), { code: 'ATTEMPT_ALREADY_SETTLED' });
          throw err;
        },
        env: {},
      });

      assert.equal(await dispatcher.tickOnce(), 1);
      const inputManifestSha = dispatches[0]!.frame.inputManifestSha256!;
      const keepV2 = Buffer.from('keep-v2-stale', 'utf8');
      const keepV2Blob = await casStore.put(keepV2);
      const addedBuf = Buffer.from('added-stale', 'utf8');
      const addedBlob = await casStore.put(addedBuf);
      const delivV2 = Buffer.from('summary-v2-stale', 'utf8');
      const delivV2Blob = await casStore.put(delivV2);

      const outputSha = (await casStore.put(Buffer.from(JSON.stringify({
        schemaVersion: 1,
        turnId: 'turn-r86-plain-1',
        actorId: 'worker-plain',
        nodeId: 'mac-r86-plain',
        inputBlobRefs: [inputManifestSha],
        text: 'done',
        artifacts: [
          { path: 'keep.txt', action: 'modified', baseSha256: computeSha256('keep-v1'), sha256: keepV2Blob.sha256, sizeBytes: keepV2.length },
          { path: 'remove-me.txt', action: 'deleted', baseSha256: computeSha256('delete-v1'), sha256: null, sizeBytes: 0 },
          { path: 'nested/new.txt', action: 'added', sha256: addedBlob.sha256, sizeBytes: addedBuf.length },
        ],
        deliverables: [
          { path: 'summary.md', baseSha256: computeSha256('summary-v1'), sha256: delivV2Blob.sha256, sizeBytes: delivV2.length },
        ],
      }), 'utf8'))).sha256;

      leaseMachine!.completeTurn('turn-r86-plain-1', 'mac-r86-plain', 1, 'ok', now + 50, { outputSha256: outputSha });
      dispatcher.onTurnComplete('turn-r86-plain-1', 'ok', {
        nodeId: 'mac-r86-plain',
        outputSha256: outputSha,
        completedAt: now + 50,
      });

      await waitFor(
        () => logs.some((e) => e.event === 'gateway.node_turn_dispatcher.remote_cas_stale_commit_abandoned'),
        3_000,
      );

      assert.equal(fs.readFileSync(path.join(realWorkerDir, 'keep.txt'), 'utf8'), 'keep-v1');
      assert.equal(fs.readFileSync(path.join(realWorkerDir, 'remove-me.txt'), 'utf8'), 'delete-v1');
      assert.equal(fs.existsSync(path.join(realWorkerDir, 'nested', 'new.txt')), false);
      assert.equal(fs.existsSync(path.join(realWorkerDir, 'nested')), false);
      assert.equal(fs.readFileSync(path.join(deliverablesDir, 'summary.md'), 'utf8'), 'summary-v1');
      assert.equal(memStore.pendingDrains.size, 0);

      await dispatcher.stop();
      store.close();
    } finally {
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('3. leaves Git worktree HEAD and workspace completely untouched when applyDeliverables fails validation', async () => {
    const { dir, dbPath, tracesDir } = makeTmpEnv('leaf-r86-deliv-fail-');
    const kdb = openKernelDb(dbPath);
    const now = 720_000;
    const coordDir = path.join(dir, 'coord-work');
    const repoDir = path.join(dir, 'repo');
    const worktreeDir = path.join(dir, 'worker-wt-deliv');
    fs.mkdirSync(coordDir, { recursive: true });
    fs.mkdirSync(repoDir, { recursive: true });

    try {
      await execGitAsync(['init', '-b', 'main'], { cwd: repoDir });
      fs.writeFileSync(path.join(repoDir, 'index.ts'), 'export const ok = true;\n', 'utf8');
      await execGitAsync(['add', 'index.ts'], { cwd: repoDir });
      await execGitAsync(['-c', 'user.name=test', '-c', 'user.email=test@localhost', 'commit', '-m', 'init'], { cwd: repoDir });
      await execGitAsync(['worktree', 'add', '-b', 'leaf/worker-deliv/head', worktreeDir], { cwd: repoDir });
      const headBefore = await cleanWorktreeHead(worktreeDir, 'leaf/worker-deliv/head');

      const casStore = new LocalCasBlobStore({ rootDir: tracesDir });
      const realWorktreeDir = fs.realpathSync(worktreeDir);
      const workspaceJson = JSON.stringify({
        kind: 'worktree',
        id: 'wt-r86-3',
        repo: fs.realpathSync(repoDir),
        root: realWorktreeDir,
        branch: 'leaf/worker-deliv/head',
        writeScope: ['**'],
      });

      kdb.inTransaction(() => {
        kdb.raw
          .prepare(`INSERT INTO actors (id, kind, name, status, model, work_dir, updated_at) VALUES (?, ?, ?, 'idle', ?, ?, ?)`)
          .run('coordinator', 'root', 'Coordinator', 'codex/gpt-5', coordDir, now);
        kdb.raw
          .prepare(`INSERT INTO actors (id, kind, name, parent_id, issue_id, status, model, work_dir, workspace_json, updated_at) VALUES (?, ?, ?, ?, ?, 'idle', ?, ?, ?, ?)`)
          .run('worker-deliv', 'worker', 'Deliv Worker', 'coordinator', 'I8603', 'codex/gpt-5', realWorktreeDir, workspaceJson, now);
        kdb.raw
          .prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, read_urgency, payload, created_at, deliver_at) VALUES (?, 'coordinator', 'delegate', 'I8603', 'now', ?, ?, ?)`)
          .run(
            'worker-deliv',
            JSON.stringify({ text: 'edit index.ts and write deliverable', requiredCapabilities: ['gpu-metal'] }),
            now - 100,
            now - 100,
          );
      });

      const store = new GatewayRoStore({ dbPath, tracesDir });
      const node = makeRemoteNode('mac-r86-deliv', { lastSeenAt: now });
      const { bridge, leaseMachine, dispatches } = createMockBridge([node], { now: () => now });
      const logs: Array<Record<string, unknown>> = [];
      const boundaryCalls: BoundaryRequest[] = [];
      const memStore = makeMemoryTurnResultStore();

      const dispatcher = new GatewayNodeTurnDispatcher({
        workspaceStore: { cas: casStore, excluded: [] },
        putInputManifest: async (data) => (await casStore.put(data)).sha256,
        nodeBridge: bridge,
        store,
        turnResultStore: memStore.store,
        getNodeDispatchPolicy: () => ({ mode: 'active' }),
        getSchedulerState: () => ({ draining: false }),
        generateTurnId: () => 'turn-r86-deliv-fail-1',
        now: () => now,
        log: (entry) => { logs.push(entry); },
        kernelRequest: async <T>(req: Record<string, unknown> & { op: string }): Promise<T> => {
          if (req.op === 'worktree_lease.acquire') {
            return {
              ok: true,
              lease: {
                leaseId: req.leaseId,
                leaseEpoch: 1,
                worktreePath: req.worktreePath,
                branch: req.branch,
                nodeId: req.nodeId,
                actorId: req.actorId,
                turnId: req.turnId,
                expiresAt: now + 60_000,
              },
            } as T;
          }
          if (req.op === 'turn.acquire') {
            return { ok: true, actorId: req.actorId, turnId: req.turnId, leaseEpoch: 12 } as T;
          }
          if (req.op === 'turn.heartbeat') {
            return { ok: true, actorId: req.actorId, turnId: req.turnId, leaseEpoch: req.leaseEpoch } as T;
          }
          return { ok: true } as T;
        },
        commitBoundary: async (boundary) => {
          boundaryCalls.push(boundary);
          return { ok: true };
        },
        env: {},
      });

      assert.equal(await dispatcher.tickOnce(), 1);
      const inputManifestSha = dispatches[0]!.frame.inputManifestSha256!;
      const newIndexBuf = Buffer.from('export const ok = false; // must not be committed\n', 'utf8');
      const newIndexBlob = await casStore.put(newIndexBuf);

      // Workspace artifact is valid, but deliverables references a missing CAS blob!
      const missingBlobSha = 'f'.repeat(64);
      const outputSha = (await casStore.put(Buffer.from(JSON.stringify({
        schemaVersion: 1,
        turnId: 'turn-r86-deliv-fail-1',
        actorId: 'worker-deliv',
        nodeId: 'mac-r86-deliv',
        inputBlobRefs: [inputManifestSha],
        text: 'done',
        artifacts: [
          {
            path: 'index.ts',
            action: 'modified',
            baseSha256: computeSha256('export const ok = true;\n'),
            sha256: newIndexBlob.sha256,
            sizeBytes: newIndexBuf.length,
          },
        ],
        deliverables: [
          { path: 'report.md', sha256: missingBlobSha, sizeBytes: 42 },
        ],
      }), 'utf8'))).sha256;

      leaseMachine!.completeTurn('turn-r86-deliv-fail-1', 'mac-r86-deliv', 1, 'ok', now + 50, { outputSha256: outputSha });
      dispatcher.onTurnComplete('turn-r86-deliv-fail-1', 'ok', {
        nodeId: 'mac-r86-deliv',
        outputSha256: outputSha,
        completedAt: now + 50,
      });

      await waitFor(
        () => logs.some((e) => e.event === 'gateway.node_turn_dispatcher.remote_cas_drain_error'),
        3_000,
      );

      // Worktree HEAD and files MUST be untouched!
      const headAfter = await cleanWorktreeHead(realWorktreeDir, 'leaf/worker-deliv/head');
      assert.equal(headAfter, headBefore, 'Git worktree HEAD must not advance when deliverables fail');
      assert.equal(await execGitAsync(['status', '--porcelain', '--untracked-files=all'], { cwd: realWorktreeDir }), '');
      assert.equal(fs.readFileSync(path.join(realWorktreeDir, 'index.ts'), 'utf8'), 'export const ok = true;\n');
      assert.equal(fs.existsSync(path.join(coordDir, 'deliverables', 'I8603')), false);
      assert.equal(boundaryCalls.length, 0);

      await dispatcher.stop();
      store.close();
    } finally {
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Discovery R86 P1 #2: Non-blocking async I/O for large Remote-CAS workspace & deliverables', () => {
  it('restores the original large inode after failed publication and journal replay', async t => {
    const tmp = fs.realpathSync(makeTmpDir('leaf-i4959-'));
    const im = new NodeTurnResultStoreDb(path.join(tmp, 'node-turn-results.db'));
    t.after(() => { im.close(); fs.rmSync(tmp, { recursive: true, force: true }); });
    const hostDir = path.join(tmp, 'deliverables', 'I4959');
    fs.mkdirSync(hostDir, { recursive: true });
    const target = path.join(hostDir, 'report.bin');
    fs.writeFileSync(target, 'original');
    fs.truncateSync(target, 32 * 1024 * 1024 + 1);
    const original = fs.statSync(target);
    const baseSha256 = computeSha256(fs.readFileSync(target));
    const cas = new LocalCasBlobStore({ rootDir: path.join(tmp, 'cas') });
    const store = { cas, excluded: [] };
    const snapshot = await packageWorkspaceAsync(store, hostDir, undefined, 'deliverables');
    assert.equal(snapshot?.workspaceTruncation.truncated, false);
    assert.equal(snapshot?.files[0]?.sha256, baseSha256);
    const chunks = snapshot!.files[0]!.chunks!;
    assert.deepEqual(chunks.map(sha => cas.getSync(sha)!.data.length), [8388608, 8388608, 8388608, 8388608, 1]);
    const issueId = 'I4959';
    const manifest = cas.putSync(JSON.stringify({ deliverables: { issueId, files: snapshot!.files } })).sha256;
    assert.deepEqual(new Set(extractInputManifestBlobRefs(cas, manifest)), new Set(chunks));
    const binding = { issueId, hostDir, manifest };
    const receipt = { turnId: 'turn-4959', actorId: 'worker', nodeId: 'peer', outcome: 'ok' as const, completedAt: 1 };
    const sha256 = cas.putSync('new').sha256;
    const outputSha256 = cas.putSync(JSON.stringify({
      ...receipt, schemaVersion: 1, inputBlobRefs: [manifest],
      deliverables: [{ path: 'report.bin', sha256, sizeBytes: 3, baseSha256 }],
    })).sha256;
    const prepare = () => prepareDeliverablesApply(store, binding, { ...receipt, outputSha256 });
    const checkRestored = () => {
      assert.deepEqual(fs.readdirSync(hostDir), ['report.bin']);
      assert.equal(fs.statSync(target).ino, original.ino);
      assert.equal(computeSha256(fs.readFileSync(target)), baseSha256);
    };

    // Lose the publication after parking the original, before installing the replacement.
    let interrupted = false;
    await assert.rejects((await prepare()).commit(() => {
      if (!interrupted && !fs.existsSync(target)) {
        interrupted = true;
        throw new Error('publish interrupted');
      }
    }), /publish interrupted/);
    checkRestored();

    // A crash can leave just the pre-rename intent, even after publication.
    const journal = im;
    await (await prepare()).commit(undefined, deliverables => journal.saveHostUndo(receipt.turnId, {
      actorId: receipt.actorId, epoch: 1, phase: 'publishing', deliverables,
    }));
    assert.equal(fs.readFileSync(target, 'utf8'), 'new');
    assert.deepEqual((await packageWorkspaceAsync(store, hostDir, undefined, 'deliverables'))?.files,
      [{ path: 'report.bin', sha256 }]);
    const undo = im.getHostUndo(receipt.turnId)!.deliverables!;
    await rollbackHostUndo(undo, binding, () => {});
    await rollbackHostUndo(undo, binding, () => {});
    checkRestored();

    const applied = await (await prepare()).commit();
    await applied.rollback();
    checkRestored();
    await applyDeliverables(store, binding, { ...receipt, outputSha256 });
    assert.deepEqual(fs.readdirSync(hostDir), ['report.bin']);
    assert.equal(fs.readFileSync(target, 'utf8'), 'new');
  });

  it('4. packages and applies a 16 MiB zstd-compressed workspace + deliverables without blocking event-loop timers', async (t) => {
    const tmp = fs.realpathSync(makeTmpDir('leaf-r86-async-io-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const workDir = path.join(tmp, 'workspace');
    const coordDir = path.join(tmp, 'coord');
    const delivDir = path.join(coordDir, 'deliverables', 'I8604');
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(coordDir, { recursive: true });

    // Create 8 × 2 MiB = 16 MiB of mixed compressible/random payloads so zstd + sha256 + disk I/O does real work.
    const fileCount = 8;
    const fileSize = 2 * 1024 * 1024;
    const originals = new Map<string, Buffer>();
    for (let i = 0; i < fileCount; i += 1) {
      const block = crypto.randomBytes(64 * 1024);
      const buf = Buffer.alloc(fileSize);
      for (let off = 0; off < fileSize; off += block.length) {
        block.copy(buf, off);
        buf[off] = (buf[off]! + i + (off >> 16)) & 0xff;
      }
      const name = `chunk-${i}.bin`;
      fs.writeFileSync(path.join(workDir, name), buf);
      originals.set(name, buf);
    }

    const cas = new LocalCasBlobStore({ rootDir: path.join(tmp, 'cas'), defaultCodec: 'zstd' });
    const store = { cas, excluded: [] as string[] };

    let timerTicks = 0;
    let maxTickGapMs = 0;
    let lastTickAt = performance.now();
    const timer = setInterval(() => {
      const now = performance.now();
      const gap = now - lastTickAt;
      if (gap > maxTickGapMs) maxTickGapMs = gap;
      lastTickAt = now;
      timerTicks += 1;
    }, 5);

    try {
      // 1. Async package 16 MiB workspace with zstd compression.
      const pkg = await packageWorkspaceAsync(store, workDir);
      assert.ok(pkg);
      assert.equal(pkg.files.length, fileCount);
      assert.equal(pkg.workspaceTruncation.truncated, false);
      assert.equal(pkg.workspaceTruncation.includedBytes, fileCount * fileSize);

      // 2. Prepare 16 MiB output artifacts (modify all 8 files) + 4 MiB deliverable in zstd CAS.
      const manifest = (await cas.put(JSON.stringify({ files: pkg.files }))).sha256;
      const receiptBase = { turnId: 'turn-big-1', actorId: 'worker-big', nodeId: 'peer-big', outcome: 'ok' as const, completedAt: 1 };
      const artifacts = [];
      const expectedUpdated = new Map<string, Buffer>();
      for (const f of pkg.files) {
        const updated = Buffer.from(originals.get(f.path)!);
        updated[0] = (updated[0]! ^ 0xff) & 0xff;
        updated[updated.length - 1] = (updated[updated.length - 1]! ^ 0x55) & 0xff;
        const putRes = await cas.put(updated);
        artifacts.push({
          path: f.path,
          action: 'modified',
          baseSha256: f.sha256,
          sha256: putRes.sha256,
          sizeBytes: updated.length,
        });
        expectedUpdated.set(f.path, updated);
      }

      const bigDelivBuf = Buffer.alloc(4 * 1024 * 1024);
      crypto.randomBytes(64 * 1024).copy(bigDelivBuf, 0);
      for (let off = 64 * 1024; off < bigDelivBuf.length; off += 64 * 1024) {
        bigDelivBuf.copy(bigDelivBuf, off, 0, 64 * 1024);
      }
      const delivPut = await cas.put(bigDelivBuf);

      const outputSha = (await cas.put(JSON.stringify({
        schemaVersion: 1,
        ...receiptBase,
        inputBlobRefs: [manifest],
        artifacts,
        deliverables: [{ path: 'bundle.bin', sha256: delivPut.sha256, sizeBytes: bigDelivBuf.length }],
      }))).sha256;

      // 3. Async apply 16 MiB workspace + 4 MiB deliverable.
      await applyWorkspaceAsync(store, { ...pkg.binding, manifest }, { ...receiptBase, outputSha256: outputSha });
      const writtenDelivs = await applyDeliverables(
        store,
        { issueId: 'I8604', hostDir: delivDir, manifest },
        { ...receiptBase, outputSha256: outputSha },
      );
      assert.deepEqual(writtenDelivs, ['bundle.bin']);

      // Verify event loop remained responsive throughout heavy zstd/sha256/disk I/O.
      assert.ok(timerTicks >= 2, `Expected event-loop timer to fire concurrently during 16 MiB I/O, got ${timerTicks} ticks`);
      assert.ok(maxTickGapMs < 250, `Expected max event-loop stall < 250ms, got ${maxTickGapMs.toFixed(1)}ms`);

      // Verify byte-for-byte integrity of all applied workspace files & deliverables.
      for (const [name, expectedBuf] of expectedUpdated) {
        const actual = fs.readFileSync(path.join(workDir, name));
        assert.equal(computeSha256(actual), computeSha256(expectedBuf), `mismatch on ${name}`);
      }
      assert.equal(
        computeSha256(fs.readFileSync(path.join(delivDir, 'bundle.bin'))),
        delivPut.sha256,
      );
    } finally {
      clearInterval(timer);
    }
  });
});

function makeIdleTimerNode(nodeId: string): RegisteredNodeState {
  return {
    nodeId,
    displayName: nodeId,
    platform: 'linux',
    arch: 'x64',
    status: 'ready',
    connected: true,
    connectedAt: Date.now(),
    lastSeenAt: Date.now(),
    maxConcurrency: 2,
    activeTurns: 0,
    capabilities: [],
    runtimes: [
      {
        agentType: 'pi',
        cliFamily: 'pi',
        availableConcurrency: 2,
        maxConcurrency: 2,
        capabilities: [],
      },
    ],
  };
}

describe('R86 GatewayNodeTurnDispatcher idle timer gating', () => {
  it('keeps 50ms/250ms polling timers stopped with 0 connected nodes or mode=off, and activates/deactivates on node lifecycle', async () => {
    const connectedNodes = new Map<string, RegisteredNodeState>();
    let dataVersionCalls = 0;
    let listRunnableCalls = 0;
    let mode: 'off' | 'active' = 'active';

    const dispatcher = new GatewayNodeTurnDispatcher({
      tickMs: 25,
      syncPollMs: 15,
      getNodeDispatchPolicy: () => ({ mode, fallbackDelayMs: 5_000, canaryActorKinds: [] }),
      nodeBridge: {
        connectedNodeIds: () => [...connectedNodes.keys()],
        listNodes: () => [...connectedNodes.values()],
        getNode: (id: string) => connectedNodes.get(id),
        getTurnLease: () => null,
        dispatchTurn: () => ({ ok: true as const }),
      },
      store: {
        getDataVersion: () => {
          dataVersionCalls += 1;
          return 1;
        },
        getLatestSyncSeq: () => 0,
        getSync: () => ({ seq: 0, actions: [], hasMore: false }),
      },
      listRunnable: () => {
        listRunnableCalls += 1;
        return [];
      },
      log: () => {},
    });

    const hasActivePollingTimers = () => {
      const d = dispatcher['runtime'];
      return d.timer !== null || d.syncTimer !== null;
    };

    try {
      dispatcher.start();
      // 0 connected nodes -> timers must NOT be armed.
      assert.equal(hasActivePollingTimers(), false);
      const dvAfterStart = dataVersionCalls;

      await new Promise((r) => setTimeout(r, 120));
      assert.equal(dataVersionCalls, dvAfterStart, 'expected 0 sync poll data_version calls while 0 nodes connected');
      assert.equal(listRunnableCalls, 0, 'expected 0 listRunnable calls while 0 nodes connected');

      // Node connects -> timers activate immediately and polling resumes.
      const node = makeIdleTimerNode('node-remote-1');
      connectedNodes.set(node.nodeId, node);
      dispatcher.onNodeRegistered(node);
      assert.equal(hasActivePollingTimers(), true);

      await new Promise((r) => setTimeout(r, 80));
      assert.ok(dataVersionCalls > dvAfterStart, 'expected sync polling to resume when node registers');
      assert.ok(listRunnableCalls >= 1, 'expected dispatch tick to run when node registers');

      // Mode switches to 'off' -> timers stop automatically.
      mode = 'off';
      dispatcher.wake();
      assert.equal(hasActivePollingTimers(), false);
      const dvAfterOff = dataVersionCalls;
      const runAfterOff = listRunnableCalls;
      await new Promise((r) => setTimeout(r, 100));
      assert.equal(dataVersionCalls, dvAfterOff, 'expected 0 sync polls when mode=off');
      assert.equal(listRunnableCalls, runAfterOff, 'expected 0 dispatch ticks when mode=off');

      // Mode back to 'active' + wake -> timers resume; node disconnects -> timers stop cleanly.
      mode = 'active';
      dispatcher.wake();
      assert.equal(hasActivePollingTimers(), true);

      connectedNodes.delete(node.nodeId);
      dispatcher.onNodeDisconnected(node.nodeId);
      assert.equal(hasActivePollingTimers(), false);
    } finally {
      await dispatcher.stop();
    }
  });
});

describe('remote-cas actorBackoff in-flight retention and terminalRemoteError fallbacks', { concurrency: 4 }, () => {
  it('1. retains in-flight actorBackoff across 300s+ timeouts past grace window and transitions to held + notifies parent at retry limit', async () => {
    const { dir, dbPath, tracesDir } = makeTmpEnv('leaf-i4650-backoff-300s-');
    const kdb = openKernelDb(dbPath);
    let now = 1_700_000_000_000;
    const casStore = new LocalCasBlobStore({ rootDir: tracesDir });
    const manifestSha = casStore.putSync(Buffer.from(JSON.stringify({ prompt: 'run codex task' }), 'utf8')).sha256;

    try {
      kdb.inTransaction(() => {
        kdb.raw
          .prepare(`INSERT INTO actors (id, kind, name, status, model, work_dir, updated_at) VALUES (?, ?, ?, 'idle', ?, ?, ?)`)
          .run('coordinator', 'root', 'Coordinator', 'codex/gpt-5', dir, now);
        kdb.raw
          .prepare(`INSERT INTO actors (id, kind, name, parent_id, status, model, work_dir, updated_at) VALUES (?, ?, ?, ?, 'idle', ?, ?, ?)`)
          .run('worker-300s', 'worker', 'Worker 300s', 'coordinator', 'codex/gpt-5', dir, now);
        kdb.raw
          .prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, read_urgency, payload, created_at, deliver_at) VALUES (?, 'coordinator', 'delegate', 'I4650', 'now', ?, ?, ?)`)
          .run(
            'worker-300s',
            JSON.stringify({
              text: 'run codex task',
              requiredCapabilities: ['gpu-metal'],
              blobRefs: [manifestSha],
              inputManifestSha256: manifestSha,
            }),
            now - 100,
            now - 100,
          );
      });

      const store = new GatewayRoStore({ dbPath, tracesDir });
      const macNode = makeRemoteNode('mac-i4650', { lastSeenAt: now });
      const { bridge, leaseMachine, dispatches } = createMockBridge([macNode], { now: () => now });
      const boundaries: BoundaryRequest[] = [];
      const dispatcher = new GatewayNodeTurnDispatcher({
        nodeBridge: bridge,
        store,
        now: () => now,
        baseBackoffMs: 1_000,
        maxBackoffMs: 4_000,
        maxTurnDurationMs: 0,
        ackTimeoutMs: 0,
        getNodeDispatchPolicy: () => ({
          mode: 'active',
          maxConcurrentDispatches: 4,
          remoteCasTransport: true,
        }),
        getSchedulerState: async () => ({ draining: false, quarantinedActorIds: [] }),
        commitBoundary: async (req) => {
          boundaries.push(req);
          if (req.actorStatus === 'held') {
            kdb.raw.prepare(`UPDATE actors SET status = 'held', updated_at = ? WHERE id = ?`).run(now, req.actorId);
          }
          return { ok: true };
        },
        log: () => {},
      });

      // Attempt 1: dispatch -> runs 300s -> fails with timeout error.
      assert.equal(await dispatcher.tickOnce(), 1);
      assert.equal(dispatches.length, 1);
      const turn1 = dispatches[0]!.frame.turnId;
      now += 300_000;
      macNode.lastSeenAt = now;
      leaseMachine.completeTurn(turn1, 'mac-i4650', 1, 'error', now, { error: 'remote_turn_timeout:300000ms' });
      dispatcher.onTurnComplete(turn1, 'error', { nodeId: 'mac-i4650', error: 'remote_turn_timeout:300000ms', completedAt: now });
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(boundaries.length, 0, 'attempt 1 must back off rather than immediately hold');
      assert.equal(dispatcher.getMetrics().backedOffActors, 1);

      // Attempt 2: after 1s cooldown, re-dispatch -> runs 305s (past 300_000ms backoffExpireGraceMs) while periodic ticks run.
      now += 2_000;
      macNode.lastSeenAt = now;
      assert.equal(await dispatcher.tickOnce(), 1);
      assert.equal(dispatches.length, 2);
      const turn2 = dispatches[1]!.frame.turnId;
      // Advance past cooldownUntil + 300_000ms while turn2 is STILL in flight, and run pruneDispatchedGuards via tickOnce().
      now += 305_000;
      macNode.lastSeenAt = now;
      await dispatcher.tickOnce();
      assert.equal(dispatcher.getMetrics().backedOffActors, 1, 'in-flight actor must NOT have actorBackoff pruned after 300s grace');

      leaseMachine.completeTurn(turn2, 'mac-i4650', 1, 'error', now, { error: 'remote_turn_timeout:300000ms' });
      dispatcher.onTurnComplete(turn2, 'error', { nodeId: 'mac-i4650', error: 'remote_turn_timeout:300000ms', completedAt: now });
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(boundaries.length, 0, 'attempt 2 must still back off (attempts=2) before terminal attempt 3');
      assert.equal(dispatcher.getMetrics().backedOffActors, 1);

      // Attempt 3: after 2s cooldown, re-dispatch -> runs 305s while periodic ticks run -> 3rd failure MUST transition to held + notify parent.
      now += 5_000;
      macNode.lastSeenAt = now;
      assert.equal(await dispatcher.tickOnce(), 1);
      assert.equal(dispatches.length, 3);
      const turn3 = dispatches[2]!.frame.turnId;
      now += 305_000;
      macNode.lastSeenAt = now;
      await dispatcher.tickOnce();
      assert.equal(dispatcher.getMetrics().backedOffActors, 1, 'in-flight actor must retain attempts=2 across 300s grace on attempt 3');

      leaseMachine.completeTurn(turn3, 'mac-i4650', 1, 'error', now, { error: 'remote_turn_timeout:300000ms' });
      dispatcher.onTurnComplete(turn3, 'error', { nodeId: 'mac-i4650', error: 'remote_turn_timeout:300000ms', completedAt: now });
      await waitFor(() => boundaries.length === 1, 2_000);

      assert.equal(boundaries.length, 1, 'attempt 3 must exhaust retries and commit terminal failure boundary');
      assert.equal(boundaries[0]!.actorId, 'worker-300s');
      assert.equal(boundaries[0]!.actorStatus, 'held');
      assert.equal(boundaries[0]!.outboundInbox?.length, 1);
      assert.equal(boundaries[0]!.outboundInbox?.[0]?.targetActorId, 'parent');
      assert.equal(boundaries[0]!.outboundInbox?.[0]?.senderId, 'worker-300s');
      assert.equal(boundaries[0]!.outboundInbox?.[0]?.readUrgency, 'now');
      assert.equal((boundaries[0]!.outboundInbox?.[0]?.payload as { end?: boolean })?.end, true);

      await dispatcher.stop();
      store.close();
    } finally {
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('2. falls back to persisted turn_attempts attempt_num >= max_attempts when in-memory actorBackoff is empty', async () => {
    const { dir, dbPath, tracesDir } = makeTmpEnv('leaf-i4650-db-attempt-fallback-');
    const kdb = openKernelDb(dbPath);
    const now = 1_700_000_000_000;
    const casStore = new LocalCasBlobStore({ rootDir: tracesDir });
    const manifestSha = casStore.putSync(Buffer.from(JSON.stringify({ prompt: 'retry after gateway restart' }), 'utf8')).sha256;

    try {
      let inboxSeq = 0;
      kdb.inTransaction(() => {
        kdb.raw
          .prepare(`INSERT INTO actors (id, kind, name, status, model, work_dir, updated_at) VALUES (?, ?, ?, 'idle', ?, ?, ?)`)
          .run('coordinator', 'root', 'Coordinator', 'codex/gpt-5', dir, now);
        kdb.raw
          .prepare(`INSERT INTO actors (id, kind, name, parent_id, status, model, work_dir, updated_at) VALUES (?, ?, ?, ?, 'idle', ?, ?, ?)`)
          .run('worker-restart', 'worker', 'Worker Restart', 'coordinator', 'codex/gpt-5', dir, now);
        const res = kdb.raw
          .prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, read_urgency, payload, created_at, deliver_at) VALUES (?, 'coordinator', 'delegate', 'I4650', 'now', ?, ?, ?)`)
          .run(
            'worker-restart',
            JSON.stringify({
              text: 'retry after gateway restart',
              requiredCapabilities: ['gpu-metal'],
              blobRefs: [manifestSha],
              inputManifestSha256: manifestSha,
            }),
            now - 100,
            now - 100,
          );
        inboxSeq = Number(res.lastInsertRowid);
      });

      const store = new GatewayRoStore({ dbPath, tracesDir });
      const macNode = makeRemoteNode('mac-i4650-db', { lastSeenAt: now });
      const { bridge, leaseMachine, dispatches } = createMockBridge([macNode], { now: () => now });
      const boundaries: BoundaryRequest[] = [];
      const dispatcher = new GatewayNodeTurnDispatcher({
        nodeBridge: bridge,
        store,
        now: () => now,
        getNodeDispatchPolicy: () => ({
          mode: 'active',
          maxConcurrentDispatches: 4,
          remoteCasTransport: true,
        }),
        getSchedulerState: async () => ({ draining: false, quarantinedActorIds: [] }),
        commitBoundary: async (req) => {
          boundaries.push(req);
          return { ok: true };
        },
        log: () => {},
      });

      // Fresh dispatcher with EMPTY in-memory actorBackoff dispatches turn.
      assert.equal(await dispatcher.tickOnce(), 1);
      const turnId = dispatches[0]!.frame.turnId;
      assert.equal(dispatcher.getMetrics().backedOffActors, 0);

      // Seed Kernel durable turn_attempts showing this turn is already attempt 3 of 3.
      kdb.inTransaction(() => {
        kdb.raw
          .prepare(
            `INSERT INTO turn_attempts (attempt_id, actor_id, turn_id, lease_epoch, attempt_num, max_attempts, status, started_at, updated_at)
             VALUES (?, ?, ?, 3, 3, 3, 'running', ?, ?)`,
          )
          .run('att-3', 'worker-restart', turnId, now, now);
        kdb.raw
          .prepare(
            `INSERT INTO turn_attempt_inbox (attempt_id, actor_id, inbox_seq, attempt_num, status, updated_at)
             VALUES (?, ?, ?, 3, 'running', ?)`,
          )
          .run('att-3', 'worker-restart', inboxSeq, now);
      });

      leaseMachine.completeTurn(turnId, 'mac-i4650-db', 1, 'error', now + 1000, { error: 'remote_turn_timeout:300000ms' });
      dispatcher.onTurnComplete(turnId, 'error', { nodeId: 'mac-i4650-db', error: 'remote_turn_timeout:300000ms', completedAt: now + 1000 });
      await waitFor(() => boundaries.length === 1, 2_000);

      assert.equal(boundaries.length, 1, 'persisted attempt_num >= max_attempts must terminate to held even when actorBackoff is empty');
      assert.equal(boundaries[0]!.actorStatus, 'held');
      assert.equal(boundaries[0]!.outboundInbox?.[0]?.targetActorId, 'parent');

      await dispatcher.stop();
      store.close();
    } finally {
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('3. immediately transitions AUTH_REQUIRED remote error to held and notifies parent on first attempt', async () => {
    const { dir, dbPath, tracesDir } = makeTmpEnv('leaf-i4650-auth-required-');
    const kdb = openKernelDb(dbPath);
    const now = 1_700_000_000_000;
    const casStore = new LocalCasBlobStore({ rootDir: tracesDir });
    const manifestSha = casStore.putSync(Buffer.from(JSON.stringify({ prompt: 'run codex' }), 'utf8')).sha256;

    try {
      kdb.inTransaction(() => {
        kdb.raw
          .prepare(`INSERT INTO actors (id, kind, name, status, model, work_dir, updated_at) VALUES (?, ?, ?, 'idle', ?, ?, ?)`)
          .run('coordinator', 'root', 'Coordinator', 'codex/gpt-5', dir, now);
        kdb.raw
          .prepare(`INSERT INTO actors (id, kind, name, parent_id, status, model, work_dir, updated_at) VALUES (?, ?, ?, ?, 'idle', ?, ?, ?)`)
          .run('worker-auth', 'worker', 'Worker Auth', 'coordinator', 'codex/gpt-5', dir, now);
        kdb.raw
          .prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, read_urgency, payload, created_at, deliver_at) VALUES (?, 'coordinator', 'delegate', 'I4650', 'now', ?, ?, ?)`)
          .run(
            'worker-auth',
            JSON.stringify({
              text: 'run codex',
              requiredCapabilities: ['gpu-metal'],
              blobRefs: [manifestSha],
              inputManifestSha256: manifestSha,
            }),
            now - 100,
            now - 100,
          );
      });

      const store = new GatewayRoStore({ dbPath, tracesDir });
      const macNode = makeRemoteNode('mac-i4650-auth', { lastSeenAt: now });
      const { bridge, leaseMachine, dispatches } = createMockBridge([macNode], { now: () => now });
      const boundaries: BoundaryRequest[] = [];
      const dispatcher = new GatewayNodeTurnDispatcher({
        nodeBridge: bridge,
        store,
        now: () => now,
        getNodeDispatchPolicy: () => ({
          mode: 'active',
          maxConcurrentDispatches: 4,
          remoteCasTransport: true,
        }),
        getSchedulerState: async () => ({ draining: false, quarantinedActorIds: [] }),
        commitBoundary: async (req) => {
          boundaries.push(req);
          return { ok: true };
        },
        log: () => {},
      });

      assert.equal(await dispatcher.tickOnce(), 1);
      const turnId = dispatches[0]!.frame.turnId;
      leaseMachine.completeTurn(turnId, 'mac-i4650-auth', 1, 'error', now + 500, { error: 'AUTH_REQUIRED: please sign in to codex' });
      dispatcher.onTurnComplete(turnId, 'error', { nodeId: 'mac-i4650-auth', error: 'AUTH_REQUIRED: please sign in to codex', completedAt: now + 500 });
      await waitFor(() => boundaries.length === 1, 2_000);

      assert.equal(boundaries.length, 1, 'AUTH_REQUIRED must immediately terminate to held without retry loop');
      assert.equal(boundaries[0]!.actorStatus, 'held');
      assert.equal(boundaries[0]!.outboundInbox?.[0]?.targetActorId, 'parent');
      assert.match(String((boundaries[0]!.outboundInbox?.[0]?.payload as { body?: string })?.body ?? ''), /AUTH_REQUIRED/);

      await dispatcher.stop();
      store.close();
    } finally {
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('remote-cas restart adoption and recovery', { concurrency: 4 }, () => {
it('an offline node with 64 pinned workers cannot starve another remote node', async (t) => {
  const { dir, dbPath, tracesDir } = makeTmpEnv('leaf-queue-');
  const socketPath = path.join(dir, 'kernel.sock');
  const db = openKernelDb(dbPath);
  const kernel = new KernelServer(db, { socketPath, tracesDir, dataDir: dir, env: {} });
  await kernel.start();
  const gw = await startGateway({
    host: '127.0.0.1', port: 0, stateDbPath: dbPath, socketPath, tracesDir, authDisabled: true,
    nodeTokens: { online: 'queue-test' }, getNodeDispatchPolicy: () => ({ mode: 'active' }),
    nodeTurnDispatcher: { tickMs: 40 }, autoDiscoverPlugins: false, env: {},
  });
  const calls: string[] = [];
  const client = new LeafNodeClient({
    url: gw.address().url.replace(/^http/, 'ws') + '/ws/node', nodeId: 'online', authToken: 'queue-test',
    transportMode: 'remote-cas',
    runtimes: [{ agentType: 'default', maxConcurrency: 4, availableConcurrency: 4, health: 'healthy' }],
    onTurn: async (turn) => {
      assert.ok(turn.actorId);
      calls.push(turn.actorId);
      return { outcome: 'ok' };
    },
  });
  t.after(async () => {
    await client.close();
    await gw.close();
    await kernel.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const actor = db.raw.prepare(`INSERT INTO actors (id, kind, name, status, model, updated_at)
    VALUES (?, 'worker', ?, 'idle', 'default', ?)`);
  const inbox = db.raw.prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, created_at)
    VALUES (?, 'root', 'remote_turn', ?, 'now', ?, ?)`);
  const now = Date.now();
  db.inTransaction(() => {
    for (let i = 0; i < 68; i++) {
      const id = 'worker-' + i;
      actor.run(id, id, now);
      inbox.run(id, JSON.stringify({ text: id, preferredNodeId: i < 64 ? 'offline' : 'online' }), now, now);
    }
  });
  await client.connect();
  const drained = db.raw.prepare(`SELECT target_actor_id FROM inbox
    WHERE target_actor_id LIKE 'worker-%' AND drained_at IS NOT NULL ORDER BY seq`);
  await waitFor(() => drained.all().length >= 4, 5_000, 'online workers to finish behind the offline queue');
  const expected = ['worker-64', 'worker-65', 'worker-66', 'worker-67'];
  assert.deepEqual(calls.sort(), expected);
  assert.deepEqual(drained.all().map(row => row.target_actor_id), expected);
  assert.equal(db.raw.prepare(`SELECT COUNT(*) AS n FROM inbox
    WHERE target_actor_id LIKE 'worker-%' AND drained_at IS NULL`).get()?.n, 64);
});

for (const mode of ['deferred upload', 'uploaded', 'first list fails', 'heartbeat rejected']) {
  it(`startGateway restart adopts a running turn (${mode})`, async (t) => {
    const single = mode === 'first list fails' || mode === 'heartbeat rejected';
    const deferUpload = mode !== 'uploaded';
    const ids = single ? ['dir'] : ['dir', 'none'];
    const aborted: string[] = [];
    const { dir, dbPath, tracesDir } = makeTmpEnv('leaf-gw-adoption-');
    const socketPath = path.join(dir, 'kernel.sock');
    const project = path.join(dir, 'project');
    fs.mkdirSync(project);
    const db = openKernelDb(dbPath);
    const kernel = new KernelServer(db, { socketPath, tracesDir, dataDir: dir, env: {} });
    await kernel.start();
    const nodeId = 'node-restart';
    const token = 'restart-test';
    const start = (port: number) => startGateway({
      host: '127.0.0.1', port, stateDbPath: dbPath, socketPath, tracesDir, authDisabled: true,
      nodeTokens: { [nodeId]: token }, getNodeDispatchPolicy: () => ({ mode: 'active' }),
      nodeTurnDispatcher: { tickMs: 40, syncPollMs: 25 }, autoDiscoverPlugins: false, env: {},
    });
    let gw = await start(0);
    const { port, url } = gw.address();
    const running = Promise.withResolvers<void>();
    const offline = Promise.withResolvers<void>();
    const calls: string[] = [];
    const directives: string[] = [];
    const uploaded: number[] = [];
    const pendingRoot = path.join(dir, 'node-state');
    const nodeCas = new LocalCasBlobStore({ rootDir: pendingRoot });
    const checkpoints = () => fs.readdirSync(path.join(pendingRoot, 'pending-turns'), { recursive: true })
      .filter(name => name.toString().endsWith('.json'));
    const upload = async (sha: string) => {
      const res = await fetch(url + '/api/node/cas/' + sha, {
        method: 'PUT', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/octet-stream' },
        body: nodeCas.getSync(sha)!.data,
      });
      uploaded.push(res.status);
      return res.ok;
    };
    const client = new LeafNodeClient({
      url: url.replace(/^http/, 'ws') + '/ws/node', nodeId, authToken: token,
      transportMode: 'remote-cas', reconnectBaseMs: 25, reconnectMaxMs: 50,
      runtimes: [{ agentType: 'default', maxConcurrency: 4, availableConcurrency: 4, health: 'healthy' }],
      onReconcileDirective: (d) => { directives.push(d.action); },
      onTurn: async (turn, signal) => {
        calls.push(turn.turnId);
        signal.addEventListener('abort', () => { aborted.push(turn.turnId); });
        const gate = (turn.actorId === 'dir' ? running : offline).promise;
        if (deferUpload) await gate;
        const sha = nodeCas.putSync(Buffer.from(JSON.stringify({
          schemaVersion: 1, turnId: turn.turnId, actorId: turn.actorId, nodeId,
          inputBlobRefs: [turn.inputManifestSha256], artifacts: [], text: 'answer ' + turn.actorId,
        }))).sha256;
        if (!deferUpload) {
          await upload(sha);
          await gate;
        }
        return signal.aborted ? { outcome: 'cancelled' } : { outcome: 'ok', outputSha256: sha };
      },
    });
    t.after(async () => {
      running.resolve();
      offline.resolve();
      await client.close();
      await gw.close();
      await kernel.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    client.enableCompletionRecovery(pendingRoot, deferUpload ? upload : undefined);
    await client.connect();
    const now = Date.now();
    for (const id of ids) {
      db.raw.prepare(`INSERT INTO actors (id, kind, name, status, model, work_dir, read_only, workspace_json, updated_at)
        VALUES (?, 'worker', ?, 'idle', 'default', ?, ?, ?, ?)`).run(id, id, id === 'dir' ? project : null,
          Number(id === 'none'), JSON.stringify(id === 'dir' ? { kind: id, root: project } : { kind: id }), now);
      db.raw.prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, created_at)
        VALUES (?, 'root', 'remote_turn', ?, 'now', ?, ?)`).run(id, JSON.stringify({ text: id, preferredNodeId: nodeId }), now, now);
    }
    await waitFor(() => calls.length === ids.length, 5_000);
    if (!deferUpload) await waitFor(() => uploaded.length === 2, 3_000);
    const original = [...calls].sort();
    await gw.close();
    await waitFor(() => !client.isConnected(), 3_000);
    let lists = 0;
    if (mode === 'first list fails') {
      const handle = kernel.handleRequest.bind(kernel);
      t.mock.method(kernel, 'handleRequest', async (...args: Parameters<typeof handle>) => {
        const [req] = args;
        if (req.op === 'worktree_lease.list' && ++lists === 1) {
          throw new Error('transient list failure');
        }
        return handle(...args);
      });
    } else if (!single) {
      offline.resolve();
      await waitFor(() => client.getPendingCompletionCount() === 1 && checkpoints().length === 1, 3_000);
      assert.equal(checkpoints().length, 1);
    }
    if (deferUpload) assert.deepEqual(uploaded, []);
    const attempts = db.raw.prepare('SELECT turn_id, status FROM turn_attempts ORDER BY turn_id');
    assert.deepEqual(attempts.all().map(r => r.status), ids.map(() => 'running'));
    gw = await start(port);
    const answers = db.raw.prepare("SELECT summary FROM messages_meta WHERE role='assistant' ORDER BY actor_id");
    if (!single) {
      await waitFor(() => answers.all().length === 1 && client.getPendingCompletionCount() === 0 && checkpoints().length === 0, 5_000);
      assert.equal(checkpoints().length, 0);
    }
    await waitFor(() => kernel.scheduler.getActiveTurn('dir')?.gatewayDisconnected === undefined &&
      !!kernel.scheduler.getActiveTurn('dir'), 3_000);
    assert.deepEqual(directives, ids.map(() => 'continue'));
    if (!single) assert.equal(answers.get()?.summary, 'answer none');
    if (mode === 'first list fails') assert.ok(lists >= 2);
    if (mode === 'heartbeat rejected') {
      const handle = kernel.handleRequest.bind(kernel);
      t.mock.method(kernel, 'handleRequest', async (...args: Parameters<typeof handle>) =>
        args[0].op === 'turn.heartbeat' ? { ok: false, reason: 'not_owned' } : handle(...args));
      gw.nodeTurnDispatcher.onNodeHeartbeat(gw.nodeBridge.getNode(nodeId)!);
      await waitFor(() => aborted.length === 1, 3_000);
      assert.deepEqual(aborted, original);
      return;
    }
    running.resolve();
    await waitFor(() => answers.all().length === ids.length, 5_000);
    assert.deepEqual(answers.all().map(r => r.summary), ids.map(id => 'answer ' + id));
    assert.deepEqual(attempts.all().map(r => r.turn_id), original);
    assert.deepEqual(attempts.all().map(r => r.status), ids.map(() => 'completed'));
    assert.deepEqual(uploaded, ids.map(() => 200));
    assert.deepEqual(calls.sort(), original);
    assert.equal(db.raw.prepare("SELECT count(*) AS n FROM inbox WHERE kind='remote_turn' AND drained_at IS NULL").get()?.n, 0);
  });
}

for (const mode of ['deferred upload', 'pre-uploaded'] as const) {
  it(`Kernel + Gateway full-stack restart delivers completed remote-cas pending-turns checkpoint once (${mode})`, async (t) => {
    const deferUpload = mode === 'deferred upload';
    const { dir, dbPath, tracesDir } = makeTmpEnv('leaf-i4997-full-restart-');
    const socketPath = path.join(dir, 'kernel.sock');
    const coordDir = path.join(dir, 'coord');
    const project = path.join(dir, 'project');
    const deliverablesDir = path.join(coordDir, 'deliverables', 'I4997');
    fs.mkdirSync(project, { recursive: true });
    fs.mkdirSync(deliverablesDir, { recursive: true });
    fs.writeFileSync(path.join(project, 'keep.txt'), 'base-content');

    let db = openKernelDb(dbPath);
    let kernel = new KernelServer(db, { socketPath, tracesDir, dataDir: dir, env: {} });
    await kernel.start();

    const nodeId = 'node-full-restart';
    const token = 'full-restart-test';
    const startGw = (port: number) => startGateway({
      host: '127.0.0.1', port, stateDbPath: dbPath, socketPath, tracesDir, authDisabled: true,
      nodeTokens: { [nodeId]: token }, getNodeDispatchPolicy: () => ({ mode: 'active' }),
      nodeTurnDispatcher: { tickMs: 40, syncPollMs: 25 }, autoDiscoverPlugins: false, env: {},
    });
    let gw = await startGw(0);
    const { port, url } = gw.address();

    const finishGate = Promise.withResolvers<void>();
    const uploadStarted = Promise.withResolvers<void>();
    const releaseUpload = Promise.withResolvers<void>();
    const calls: Array<{ actorId: string; turnId: string }> = [];
    const directives: Array<{ turnId: string; action: string; reason?: string }> = [];
    const uploadedShas: string[] = [];
    const pendingRoot = path.join(dir, 'node-state');
    const nodeCas = new LocalCasBlobStore({ rootDir: pendingRoot });
    const checkpoints = () => fs.readdirSync(path.join(pendingRoot, 'pending-turns'), { recursive: true })
      .filter((name) => name.toString().endsWith('.json'));
    const upload = async (sha: string) => {
      if (deferUpload) {
        uploadStarted.resolve();
        await releaseUpload.promise;
      }
      const res = await fetch(url + '/api/node/cas/' + sha, {
        method: 'PUT',
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/octet-stream' },
        body: nodeCas.getSync(sha)!.data,
      });
      if (res.ok) uploadedShas.push(sha);
      return res.ok;
    };

    const client = new LeafNodeClient({
      url: url.replace(/^http/, 'ws') + '/ws/node', nodeId, authToken: token,
      transportMode: 'remote-cas', reconnectBaseMs: 25, reconnectMaxMs: 50,
      runtimes: [{ agentType: 'default', maxConcurrency: 4, availableConcurrency: 4, health: 'healthy' }],
      onReconcileDirective: (d) => { directives.push({ turnId: d.turnId, action: d.action, reason: d.reason }); },
      onTurn: async (turn, signal) => {
        calls.push({ actorId: turn.actorId!, turnId: turn.turnId });
        const runNum = calls.filter((c) => c.actorId === turn.actorId).length;
        const isDir = turn.actorId === 'worker-dir';
        const artifactDigests: string[] = [];
        const artifacts: Array<Record<string, unknown>> = [];
        const deliverables: Array<Record<string, unknown>> = [];
        if (isDir) {
          const fileBuf = Buffer.from(`first-run-file-${runNum}`, 'utf8');
          const fileSha = nodeCas.putSync(fileBuf).sha256;
          artifactDigests.push(fileSha);
          artifacts.push({ path: 'result.txt', action: 'added', sha256: fileSha, sizeBytes: fileBuf.byteLength });

          const reportBuf = Buffer.from(`first-run-report-${runNum}`, 'utf8');
          const reportSha = nodeCas.putSync(reportBuf).sha256;
          artifactDigests.push(reportSha);
          deliverables.push({ path: 'report.md', sha256: reportSha, sizeBytes: reportBuf.byteLength });
        }
        const usage = isDir
          ? { inputTokens: 2400, outputTokens: 150, costUsd: 0.18 }
          : { inputTokens: 1000, outputTokens: 50, costUsd: 0.07 };
        const outputSha = nodeCas.putSync(Buffer.from(JSON.stringify({
          schemaVersion: 1,
          turnId: turn.turnId,
          actorId: turn.actorId,
          nodeId,
          runtimeId: 'codex',
          inputBlobRefs: [turn.inputManifestSha256],
          artifacts,
          ...(deliverables.length > 0 ? { deliverables } : {}),
          text: `FIRST-ANSWER-${turn.actorId}-${runNum}`,
          usage,
        }), 'utf8')).sha256;

        if (!deferUpload) {
          for (const sha of [...artifactDigests, outputSha]) {
            assert.equal(await upload(sha), true);
          }
        }
        await finishGate.promise;
        return signal.aborted
          ? { outcome: 'cancelled' }
          : { outcome: 'ok', outputSha256: outputSha, ...(artifactDigests.length > 0 ? { artifactDigests } : {}) };
      },
    });
    t.after(async () => {
      finishGate.resolve();
      releaseUpload.resolve();
      await client.close();
      await gw.close();
      await kernel.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    client.enableCompletionRecovery(pendingRoot, deferUpload ? upload : undefined);
    await client.connect();

    const now = Date.now();
    db.raw.prepare(`INSERT INTO actors (id, kind, name, status, model, work_dir, updated_at)
      VALUES ('coord', 'root', 'Coord', 'idle', 'default', ?, ?)`).run(coordDir, now);
    db.raw.prepare(`INSERT INTO actors (id, kind, name, parent_id, issue_id, status, model, work_dir, read_only, workspace_json, updated_at)
      VALUES ('worker-dir', 'worker', 'WorkerDir', 'coord', 'I4997', 'idle', 'default', ?, 0, ?, ?)`)
      .run(project, JSON.stringify({ kind: 'dir', root: project }), now);
    db.raw.prepare(`INSERT INTO actors (id, kind, name, parent_id, status, model, work_dir, read_only, workspace_json, updated_at)
      VALUES ('worker-none', 'worker', 'WorkerNone', 'coord', 'idle', 'default', NULL, 1, '{"kind":"none"}', ?)`)
      .run(now);
    for (const actorId of ['worker-dir', 'worker-none']) {
      db.raw.prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, created_at)
        VALUES (?, 'coord', 'remote_turn', ?, 'now', ?, ?)`)
        .run(actorId, JSON.stringify({ text: `task for ${actorId}`, preferredNodeId: nodeId }), now, now);
    }

    await waitFor(() => calls.length === 2, 5_000, 'both remote turns dispatched');
    if (!deferUpload) await waitFor(() => uploadedShas.length === 4, 5_000, 'pre-uploaded artifacts and outputs');
    const originalTurnIds = calls.map((c) => c.turnId).sort();

    // Full-stack shutdown: close BOTH Gateway AND Kernel + DB before node completes offline
    await gw.close();
    await waitFor(() => !client.isConnected(), 3_000, 'node disconnected');
    await kernel.close();
    db.close();

    // Remote node completes BOTH turns while control plane is down and persists pending-turns checkpoints
    finishGate.resolve();
    await waitFor(() => client.getPendingCompletionCount() === 2 && checkpoints().length === 2, 5_000, 'both pending-turns checkpoints saved');
    assert.equal(checkpoints().length, 2);
    if (deferUpload) assert.equal(uploadedShas.length, 0);

    // Full-stack restart: Kernel first (marks running attempts as interrupted / kernel_restart_mid_turn)
    db = openKernelDb(dbPath);
    kernel = new KernelServer(db, { socketPath, tracesDir, dataDir: dir, env: {} });
    await kernel.start();
    const afterKernelRestart = db.raw.prepare(
      `SELECT turn_id, lease_epoch, status, recovery_source, failure_reason FROM turn_attempts ORDER BY turn_id`,
    ).all() as Array<{ turn_id: string; lease_epoch: number; status: string; recovery_source: string | null; failure_reason: string | null }>;
    assert.deepEqual(afterKernelRestart.map((r) => r.turn_id), originalTurnIds);
    for (const row of afterKernelRestart) {
      assert.equal(row.status, 'interrupted');
      assert.equal(row.recovery_source, 'kernel_restart');
      assert.equal(row.failure_reason, 'kernel_restart_mid_turn');
    }
    const originalEpochByTurn = new Map(afterKernelRestart.map((r) => [r.turn_id, Number(r.lease_epoch)]));

    // Restart Gateway on same port; node reconnects and delivers original completed checkpoints
    gw = await startGw(port);
    if (deferUpload) {
      // Hold CAS upload open across multiple dispatcher ticks + explicit node heartbeat to prove
      // heartbeatRemoteTurn and pruneDispatchedGuards do not cancel or re-dispatch mid-upload.
      await uploadStarted.promise;
      await waitFor(
        () => gw.nodeTurnDispatcher.getActiveActorTurn('worker-dir') !== null &&
          gw.nodeTurnDispatcher.getActiveActorTurn('worker-none') !== null,
        3_000,
        'both completing turns adopted into dispatcher',
      );
      gw.nodeTurnDispatcher.onNodeHeartbeat(gw.nodeBridge.getNode(nodeId)!);
      await new Promise((r) => setTimeout(r, 120));
      assert.equal(calls.length, 2, 'must not re-dispatch while completing checkpoint uploads');
      assert.equal(gw.nodeTurnDispatcher.getActiveActorTurn('worker-dir')?.turnId, calls.find((c) => c.actorId === 'worker-dir')?.turnId);
      assert.equal(gw.nodeTurnDispatcher.getActiveActorTurn('worker-none')?.turnId, calls.find((c) => c.actorId === 'worker-none')?.turnId);
      releaseUpload.resolve();
    }
    const answersStmt = db.raw.prepare(
      `SELECT actor_id, summary, meta FROM messages_meta WHERE role = 'assistant' ORDER BY actor_id`,
    );
    await waitFor(
      () => answersStmt.all().length === 2 && client.getPendingCompletionCount() === 0 &&
        gw.nodeTurnResultStore.pendingDrains().length === 0 && checkpoints().length === 0,
      8_000,
      'both original checkpoints delivered and committed after Kernel+Gateway restart',
    );

    // Must execute ONCE per actor (zero re-runs) and deliver original files, deliverables, answers, and costs
    assert.deepEqual(calls.map((c) => c.turnId).sort(), originalTurnIds);
    assert.equal(calls.length, 2);
    assert.deepEqual(directives.map((d) => d.action), ['continue', 'continue']);
    assert.equal(checkpoints().length, 0);
    assert.equal(fs.readFileSync(path.join(project, 'result.txt'), 'utf8'), 'first-run-file-1');
    assert.equal(fs.readFileSync(path.join(deliverablesDir, 'report.md'), 'utf8'), 'first-run-report-1');

    const answers = answersStmt.all() as Array<{ actor_id: string; summary: string; meta: string }>;
    assert.deepEqual(
      answers.map((a) => [a.actor_id, a.summary]),
      [['worker-dir', 'FIRST-ANSWER-worker-dir-1'], ['worker-none', 'FIRST-ANSWER-worker-none-1']],
    );
    const dirUsage = JSON.parse(answers[0]!.meta).usage;
    const noneUsage = JSON.parse(answers[1]!.meta).usage;
    assert.equal(dirUsage.costCents, 18);
    assert.equal(dirUsage.totalTokens, 2550);
    assert.equal(noneUsage.costCents, 7);
    assert.equal(noneUsage.totalTokens, 1050);

    assert.equal(db.raw.prepare(`SELECT spent_cents FROM actors WHERE id = 'worker-dir'`).get()?.spent_cents, 18);
    assert.equal(db.raw.prepare(`SELECT spent_cents FROM actors WHERE id = 'worker-none'`).get()?.spent_cents, 7);
    assert.equal(
      db.raw.prepare(`SELECT COUNT(*) AS n FROM inbox WHERE kind = 'remote_turn' AND drained_at IS NULL`).get()?.n,
      0,
    );
    const completedAttempts = db.raw.prepare(
      `SELECT turn_id, lease_epoch, remote_receipt_epoch FROM turn_attempts WHERE status = 'completed' ORDER BY turn_id`,
    ).all() as Array<{ turn_id: string; lease_epoch: number; remote_receipt_epoch: number | null }>;
    assert.deepEqual(completedAttempts.map((r) => r.turn_id), originalTurnIds);
    for (const row of completedAttempts) {
      const origEpoch = originalEpochByTurn.get(row.turn_id)!;
      assert.equal(Number(row.remote_receipt_epoch), origEpoch);
      assert.ok(Number(row.lease_epoch) > origEpoch);
    }
  });
}

it('genuine cancellation, post-restart actor hold, and still-running turns still return already_cancelled on reconnect', async (t) => {
  const { dir, dbPath, tracesDir } = makeTmpEnv('leaf-i4997-real-cancel-');
  const socketPath = path.join(dir, 'kernel.sock');
  let db = openKernelDb(dbPath);
  let kernel = new KernelServer(db, { socketPath, tracesDir, dataDir: dir, env: {} });
  await kernel.start();

  const nodeId = 'node-cancel-check';
  const token = 'cancel-check-test';
  const startGw = (port: number) => startGateway({
    host: '127.0.0.1', port, stateDbPath: dbPath, socketPath, tracesDir, authDisabled: true,
    nodeTokens: { [nodeId]: token }, getNodeDispatchPolicy: () => ({ mode: 'active' }),
    nodeTurnDispatcher: { tickMs: 40, syncPollMs: 25 }, autoDiscoverPlugins: false, env: {},
  });
  let gw = await startGw(0);
  const { port, url } = gw.address();

  const finishCancelled = Promise.withResolvers<void>();
  const finishHeld = Promise.withResolvers<void>();
  const keepRunning = Promise.withResolvers<void>();
  const startedByActor = new Map<string, string>();
  const abortedActors: string[] = [];
  const directives: Array<{ turnId: string; action: string; reason?: string }> = [];
  const pendingRoot = path.join(dir, 'node-state');
  const nodeCas = new LocalCasBlobStore({ rootDir: pendingRoot });
  const checkpoints = () => fs.readdirSync(path.join(pendingRoot, 'pending-turns'), { recursive: true })
    .filter((name) => name.toString().endsWith('.json'));
  const upload = async (sha: string) => {
    const res = await fetch(url + '/api/node/cas/' + sha, {
      method: 'PUT',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/octet-stream' },
      body: nodeCas.getSync(sha)!.data,
    });
    return res.ok;
  };

  const client = new LeafNodeClient({
    url: url.replace(/^http/, 'ws') + '/ws/node', nodeId, authToken: token,
    transportMode: 'remote-cas', reconnectBaseMs: 25, reconnectMaxMs: 50,
    runtimes: [{ agentType: 'default', maxConcurrency: 4, availableConcurrency: 4, health: 'healthy' }],
    onReconcileDirective: (d) => { directives.push({ turnId: d.turnId, action: d.action, reason: d.reason }); },
    onTurn: async (turn, signal) => {
      if (!startedByActor.has(turn.actorId!)) startedByActor.set(turn.actorId!, turn.turnId);
      signal.addEventListener('abort', () => { abortedActors.push(turn.actorId!); });
      if (turn.actorId === 'actor-real-cancel') {
        await finishCancelled.promise;
      } else if (turn.actorId === 'actor-held') {
        await finishHeld.promise;
      } else {
        await keepRunning.promise;
      }
      if (signal.aborted) return { outcome: 'cancelled' };
      const sha = nodeCas.putSync(Buffer.from(JSON.stringify({
        schemaVersion: 1, turnId: turn.turnId, actorId: turn.actorId, nodeId,
        inputBlobRefs: [turn.inputManifestSha256], artifacts: [], text: 'SHOULD-NOT-COMMIT-' + turn.actorId,
      }), 'utf8')).sha256;
      return { outcome: 'ok', outputSha256: sha };
    },
  });
  t.after(async () => {
    finishCancelled.resolve();
    finishHeld.resolve();
    keepRunning.resolve();
    await client.close();
    await gw.close();
    await kernel.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  client.enableCompletionRecovery(pendingRoot, upload);
  await client.connect();

  const now = Date.now();
  for (const id of ['actor-real-cancel', 'actor-held', 'actor-still-running']) {
    db.raw.prepare(`INSERT INTO actors (id, kind, name, status, model, read_only, workspace_json, updated_at)
      VALUES (?, 'worker', ?, 'idle', 'default', 1, '{"kind":"none"}', ?)`).run(id, id, now);
    db.raw.prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, created_at)
      VALUES (?, 'root', 'remote_turn', ?, 'now', ?, ?)`)
      .run(id, JSON.stringify({ text: id, preferredNodeId: nodeId }), now, now);
  }
  await waitFor(() => startedByActor.size === 3, 5_000, 'all three turns dispatched');

  await gw.close();
  await waitFor(() => !client.isConnected(), 3_000, 'disconnected');
  await kernel.close();
  db.close();

  // Two turns finish offline with checkpoints; actor-still-running stays running
  finishCancelled.resolve();
  finishHeld.resolve();
  await waitFor(() => client.getPendingCompletionCount() === 2 && checkpoints().length === 2, 5_000, 'two checkpoints written offline');
  assert.equal(checkpoints().length, 2);

  // Restart Kernel, then simulate:
  // 1) genuine user cancel (owner_stop, drained inbox) on actor-real-cancel
  // 2) actor-held transitioned to 'held' after restart
  // 3) actor-still-running left as kernel_restart_mid_turn (but node still running, not completing)
  db = openKernelDb(dbPath);
  kernel = new KernelServer(db, { socketPath, tracesDir, dataDir: dir, env: {} });
  await kernel.start();
  db.raw.prepare(
    `UPDATE turn_attempts SET failure_reason = 'owner_stop', recovery_source = NULL WHERE actor_id = 'actor-real-cancel'`,
  ).run();
  db.raw.prepare(`UPDATE inbox SET drained_at = ? WHERE target_actor_id = 'actor-real-cancel'`).run(Date.now());
  db.raw.prepare(`UPDATE actors SET status = 'held' WHERE id = 'actor-held'`).run();

  gw = await startGw(port);
  await waitFor(
    () => directives.length >= 3 && client.getPendingCompletionCount() === 0 &&
      abortedActors.includes('actor-still-running') && checkpoints().length === 0,
    5_000,
    'all three non-recoverable turns cancelled with already_cancelled',
  );

  const byTurn = new Map(directives.map((d) => [d.turnId, d]));
  for (const id of ['actor-real-cancel', 'actor-held', 'actor-still-running']) {
    const turnId = startedByActor.get(id)!;
    assert.equal(byTurn.get(turnId)?.action, 'cancel_stale', `${id} must be cancel_stale`);
    assert.equal(byTurn.get(turnId)?.reason, 'already_cancelled', `${id} must be already_cancelled`);
  }
  assert.equal(checkpoints().length, 0);
  const committed = db.raw.prepare(
    `SELECT actor_id FROM messages_meta WHERE role = 'assistant' AND actor_id IN ('actor-real-cancel', 'actor-held')`,
  ).all();
  assert.deepEqual(committed, []);
});
});

for (const scenario of [
  'I4778 worktree', 'I4778 directory', 'I4778 unlink window', 'I4778 report window', 'I4778 git window',
  'git worktree under a symlinked parent', 'whitespace window',
  'parallel patch whitespace',
  'I4778 raced ignored git file', 'I4778 raced ignored git directory',
  'I4779 restore replacement link kill', 'I4779 restore replaced-temp link kill',
  'local report window', 'expand window',
  'I4778 parallel patch report', 'I4778 parallel patch expand',
  'I4778 ignored git file', 'I4778 ignored git directory',
  'I4779 restore link kill', 'I4779 restore unknown link kill', 'I4779 restore edited link kill',
  'I4778 git switch window', 'I4778 git same-head window',
  'I4778 parallel child', 'I4778 parallel parent', 'I4778 parallel root',
  'I4778 parallel patch dir', 'I4778 parallel patch issue',
  'I4779 workspace link kill', 'I4779 report link kill', 'I4779 unknown link kill', 'I4779 edited link kill',
  'I4778 git after ref window', 'I4778 parallel dir', 'I4778 parallel issue',
  'I4779 partial snapshot', 'I4779 snapshot', 'I4779 rollback busy', 'I4779 report EBUSY', 'I4779 dirty git',
  'I4779 lost reply', 'I4779 lost request', 'I4779 rejected retry', 'I4779 crash before reply', 'legacy receipt',
  'I4838 lost request and kernel restart', 'I4838 kernel restart before commit',
] as const) {
  it(scenario + ' preserves host edits across a real Kernel boundary and dispatcher restart', async (t) => {
    const git = scenario === 'I4778 worktree' || scenario.includes('git');
    const afterRef = scenario === 'I4778 git after ref window';
    const parallel = scenario.includes('parallel');
    const whitespace = scenario.includes('whitespace');
    const raced = scenario.includes('raced ignored');
    const peerIssueId = 'I' + 4779;
    const reportWorkspace = scenario === 'local report window' || scenario.endsWith('patch report') ||
      scenario === 'expand window';
    const ignored = scenario.includes('ignored git');
    const ignoredDir = ignored && scenario.endsWith('directory');
    const peerId = scenario.endsWith('root') ? 'coord' : 'peer';
    const sameHead = scenario.includes('same-head');
    const switching = sameHead || scenario.includes('switch');
    const killLink = scenario.endsWith('link kill');
    const killReport = scenario === 'I4779 report link kill';
    const killRestore = scenario.includes('restore');
    const edited = scenario.includes('edited link kill');
    const partial = scenario === 'I4779 partial snapshot';
    const snapshot = scenario === 'I4779 snapshot';
    const busy = scenario === 'I4779 rollback busy';
    const transient = scenario === 'I4779 report EBUSY';
    const dirty = scenario === 'I4779 dirty git';
    const retryRollback = ignored || busy || transient || dirty || snapshot || partial || parallel;
    let releaseBusy: (() => void) | undefined;
    let peerEpoch: number | undefined;
    let requests = 0;
    let injected = false;
    const window = scenario.endsWith(' window');
    const crash = scenario === 'I4779 crash before reply';
    const legacy = scenario === 'legacy receipt';
    const rejectRetry = scenario === 'I4779 rejected retry';
    const restartKernel = scenario === 'I4838 lost request and kernel restart';
    const restartBeforeCommit = scenario === 'I4838 kernel restart before commit';
    const dropRequest = scenario === 'I4779 lost request' || restartKernel || rejectRetry || legacy || crash;
    const dropReply = scenario === 'I4779 lost reply' || crash;
    const aliased = scenario === 'git worktree under a symlinked parent';
    const preempt = !aliased && !dropRequest && !dropReply && !restartBeforeCommit;
    const { dir, dbPath, tracesDir } = makeTmpEnv('leaf-boundary-');
    const socketPath = path.join(dir, 'kernel.sock');
    const proxyPath = path.join(dir, 'proxy.sock');
    const db = openKernelDb(dbPath);
    let kernel = new KernelServer(db, { socketPath, tracesDir, dataDir: dir, env: {} });
    await kernel.start();
    const restart = async () => {
      assert.equal(im.getHostUndo(turnId)?.phase, 'published');
      await kernel.close();
      kernel = new KernelServer(db, { socketPath, tracesDir, dataDir: dir, env: {} });
      await kernel.start();
    };
    const admin = new LazyKernelUdsRpcClient(socketPath);
    const store = new GatewayRoStore({ dbPath, tracesDir });
    const imPath = path.join(dir, 'node-turn-results.db');
    let im = new NodeTurnResultStoreDb(imPath);
    const cas = new LocalCasBlobStore({ rootDir: tracesDir });
    const node = makeRemoteNode('mac-boundary', { lastSeenAt: Date.now() });
    const { bridge, leaseMachine, dispatches } = createMockBridge([node], { now: Date.now });
    const commitBridge = new UnixKernelBridge(preempt ? socketPath : proxyPath, {});
    const logs: Array<Record<string, unknown>> = [];
    const turnId = 'original-turn';
    const actorId = 'worker-boundary';
    const root = reportWorkspace ? path.join(dir, 'coord', 'deliverables', peerIssueId) : path.join(dir, 'work');
    const independent = path.join(dir, 'independent');
    fs.mkdirSync(independent);
    const deleted = path.join(root, 'deleted.txt');
    const reports = path.join(dir, 'coord', 'deliverables', 'I4778');
    const report = path.join(reports, 'report.md');
    const repo = path.join(dir, 'repo');
    const branch = 'leaf/worker-boundary/head';
    const paths = ['keep.txt', 'nested/new.txt', 'deleted.txt', 'unrelated.txt'];
    let reply: { ok?: boolean; data?: { drained?: number } } | undefined;
    let firstRequest = true;
    let held: net.Socket | undefined;
    const proxy = net.createServer(client => {
      if (dropRequest && firstRequest) {
        firstRequest = false;
        client.once('data', () => client.destroy());
        return;
      }
      const upstream = net.createConnection(socketPath);
      client.pipe(upstream);
      if (!dropReply) {
        upstream.pipe(client);
        return;
      }
      let buf = '';
      upstream.setEncoding('utf8').on('data', chunk => {
        buf += chunk;
        if (!buf.includes('\n')) return;
        reply = JSON.parse(buf);
        upstream.destroy();
        if (crash) held = client;
        else client.destroy();
      });
    });
    let dispatcher: GatewayNodeTurnDispatcher | undefined;
    t.after(async () => {
      held?.destroy();
      releaseBusy?.();
      await dispatcher?.stop();
      await commitBridge.close();
      if (proxy.listening) await new Promise<void>(resolve => proxy.close(() => resolve()));
      store.close();
      im.close();
      await admin.close();
      await kernel.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    if (!preempt) await new Promise<void>(resolve => proxy.listen(proxyPath, resolve));
    fs.mkdirSync(reports, { recursive: true });
    if (!killReport) fs.writeFileSync(report, 'original-report');
    const initial = git ? repo : root;
    fs.mkdirSync(initial);
    for (const name of ['keep.txt', 'deleted.txt', 'unrelated.txt']) fs.writeFileSync(path.join(initial, name), 'base');
    if (git) {
      await execGitAsync(['init', '-b', 'main'], { cwd: repo });
      await execGitAsync(['add', '.'], { cwd: repo });
      if (raced && ignoredDir) {
        fs.writeFileSync(path.join(repo, '.gitignore'), 'deleted.txt\n');
        await execGitAsync(['add', '.gitignore'], { cwd: repo });
      }
      await execGitAsync(['-c', 'user.name=test', '-c', 'user.email=test@localhost', 'commit', '-m', 'init'], { cwd: repo });
      await execGitAsync(['worktree', 'add', '-b', branch, root], { cwd: repo });
    }
    const now = Date.now();
    const realRoot = fs.realpathSync(root);
    const aliasParent = path.join(dir, 'alias');
    if (aliased) fs.symlinkSync(path.dirname(root), aliasParent, 'junction');
    const actorRoot = aliased ? path.join(aliasParent, path.basename(root)) : realRoot;
    const realReport = path.join(fs.realpathSync(reports), 'report.md');
    const realDeleted = path.join(realRoot, 'deleted.txt');
    db.raw.prepare(`INSERT INTO actors (id, kind, name, status, model, work_dir, updated_at)
      VALUES ('coord', 'root', 'Coord', 'idle', 'codex/gpt-5', ?, ?)`).run(path.join(dir, 'coord'), now);
    db.raw.prepare(`INSERT INTO actors (id, kind, name, parent_id, issue_id, status, model, work_dir, workspace_json, updated_at)
      VALUES (?, 'worker', 'Worker', 'coord', ?, 'idle', 'codex/gpt-5', ?, ?, ?)`).run(actorId, path.basename(reports), actorRoot,
        git ? JSON.stringify({ kind: 'worktree', id: 'wt', root: actorRoot, repo: fs.realpathSync(repo), branch, writeScope: ['**'] }) : null, now);
    db.raw.prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, read_urgency, payload, created_at, deliver_at)
      VALUES (?, 'coord', 'delegate', 'I4778', 'now', ?, ?, ?)`).run(actorId,
        JSON.stringify({ text: 'edit files', requiredCapabilities: ['gpu-metal'] }), now, now);
    await admin.request({ op: 'node.register', nodeId: node.nodeId, os: node.os, arch: node.arch,
      placement: 'desktop', transportMode: 'remote-cas', runtimes: node.runtimes });
    const createDispatcher = () => new GatewayNodeTurnDispatcher({
      workspaceStore: { cas, excluded: [] }, putInputManifest: async data => (await cas.put(data)).sha256,
      nodeBridge: bridge, store, kernelSocketPath: socketPath, turnResultStore: im,
      getNodeDispatchPolicy: () => ({ mode: 'active' }), getSchedulerState: () => ({ draining: false }),
      generateTurnId: () => turnId, log: entry => { logs.push(entry); }, env: {},
      commitBoundary: async boundary => {
        assert.equal(fs.readFileSync(report, 'utf8'), 'remote');
        assert.equal(fs.readFileSync(path.join(root, 'keep.txt'), 'utf8'), 'remote');
        requests++;
        if (restartBeforeCommit && requests === 1) await restart();
        if (partial) throw new Error('simulate crash after local writes');
        if (snapshot && requests === 1) {
          // Single synchronous snapshot before any RPC or error handler.
          fs.copyFileSync(imPath, imPath + '.snapshot');
          if (fs.existsSync(imPath + '-wal')) fs.copyFileSync(imPath + '-wal', imPath + '.snapshot-wal');
          throw new Error('disconnect before first RPC');
        }
        if (busy) releaseBusy = tryLockHostWriteback(db.raw, 'parallel', null, 'I4778', 'publish') ?? undefined;
        if (ignored) {
          if (!raced || !ignoredDir) fs.appendFileSync(path.join(repo, '.git/info/exclude'), '\ndeleted.txt\n');
          if (!raced) {
            if (ignoredDir) fs.mkdirSync(deleted);
            fs.writeFileSync(ignoredDir ? path.join(deleted, 'local.txt') : deleted, 'local-new-save');
          }
        }
        if (dirty) fs.writeFileSync(path.join(root, 'extra.local'), 'local');
        if (parallel && requests === 1) {
          const workDir = whitespace ? '  ' + root + ' ' : scenario.endsWith('dir') ? root : scenario.endsWith('child') ? path.join(root, 'nested')
            : scenario.endsWith('parent') ? dir : independent;
          if (peerId !== 'coord') db.raw.prepare(`INSERT INTO actors (id, kind, name, parent_id, issue_id, status, model, work_dir, updated_at)
            VALUES ('peer', 'worker', ?, 'coord', ?, 'idle', 'codex/gpt-5', ?, ?)`).run('Peer',
              scenario.endsWith('issue') ? 'I' + 4778 : reportWorkspace ? peerIssueId : null, workDir, now);
          const peer = await admin.request<{ ok: boolean; leaseEpoch: number }>({
            op: 'turn.acquire', actorId: peerId, turnId: 'local-peer',
          });
          if (peer.ok) peerEpoch = peer.leaseEpoch;
          if (scenario.endsWith('patch expand')) {
            await admin.request({ op: 'actor.patch', actorId: peerId, patch: { workDir: root } });
          }
          if (scenario.includes('patch')) {
            await admin.request({ op: 'actor.patch', actorId: peerId,
              patch: { workDir: path.join(dir, 'rebound'), issueId: null } });
          }
        }
        if (window || retryRollback || (rejectRetry && !firstRequest)) {
          // Send a malformed field so the real UDS path explicitly rejects
          // the request without changing the owner or committing the result.
          return commitBridge.commitBoundary({ ...boundary, quarantine: { reason: '' } });
        }
        if (preempt) {
          await admin.request({ op: 'turn.release', actorId, turnId, leaseEpoch: boundary.leaseEpoch, outcome: 'interrupted' });
          const next = await admin.request<{ ok: boolean; leaseEpoch: number }>({ op: 'turn.acquire', actorId, turnId: 'successor' });
          assert.ok(next.ok && next.leaseEpoch > boundary.leaseEpoch!);
          if (git) {
            const acquired = await admin.request<{ ok: boolean; lease: { leaseEpoch: number } }>({
              op: 'worktree_lease.acquire', nodeId: node.nodeId, actorId, turnId: 'successor', worktreePath: realRoot, branch,
            });
            assert.ok(acquired.ok && acquired.lease.leaseEpoch > 1);
          }
          for (const name of paths) fs.writeFileSync(path.join(root, name), 'successor-save');
          fs.writeFileSync(report, 'successor-report');
        }
        return commitBridge.commitBoundary(boundary);
      },
    });
    dispatcher = createDispatcher();
    assert.equal(await dispatcher.tickOnce(), 1);
    const remote = cas.putSync(Buffer.from('remote'));
    const file = { sha256: remote.sha256, sizeBytes: 6 };
    const outputSha256 = cas.putSync(Buffer.from(JSON.stringify({
      schemaVersion: 1, turnId, actorId, nodeId: node.nodeId, text: 'done',
      inputBlobRefs: [dispatches[0]!.frame.inputManifestSha256],
      artifacts: [
        { path: 'keep.txt', action: 'modified', baseSha256: computeSha256('base'), ...file },
        { path: 'nested/new.txt', action: 'added', ...file },
        { path: 'deleted.txt', action: 'deleted', baseSha256: computeSha256('base'), sha256: null, sizeBytes: 0 },
      ],
      deliverables: [{ path: 'report.md', ...file, ...(!killReport ? { baseSha256: computeSha256('original-report') } : {}) }],
    }))).sha256;
    const paused = path.join(dir, 'paused');
    const resume = path.join(dir, 'resume');
    if (partial) {
      const rename = fsp.rename;
      t.mock.method(fsp, 'rename', async (from: string, to: string) => {
        await rename(from, to);
        if (to === realReport) {
          // Snapshot immediately after the syscall, before the dispatcher
          // can observe its success or write a published marker.
          fs.copyFileSync(imPath, imPath + '.snapshot');
          if (fs.existsSync(imPath + '-wal')) fs.copyFileSync(imPath + '-wal', imPath + '.snapshot-wal');
        }
      });
    }
    if (transient) {
      const rename = fsp.rename;
      t.mock.method(fsp, 'rename', async (from: string, to: string) => {
        if (!injected && to === realReport && from.includes('.leaf-rb-')) {
          injected = true;
          throw Object.assign(new Error('test EBUSY'), { code: 'EBUSY' });
        }
        return rename(from, to);
      });
    }
    if (raced) {
      const link = fsp.link;
      t.mock.method(fsp, 'link', async (from: string, to: string) => {
        if (to === realDeleted && !injected) {
          // Run a separate writer at the last possible point, after all
          // path checks and immediately before the exclusive creation.
          execFileSync(process.execPath, ['-e', `
            const fs = require('node:fs');
            if (process.argv[2] === 'dir') fs.mkdirSync(process.argv[1]);
            fs.writeFileSync(process.argv[3], 'local-new-save');
          `, realDeleted, ignoredDir ? 'dir' : 'file', ignoredDir ? path.join(realDeleted, 'local.txt') : realDeleted]);
          injected = true;
        }
        return link(from, to);
      });
    }
    if (window) {
      const pause = async () => {
        fs.writeFileSync(paused, '');
        await waitFor(() => fs.existsSync(resume), 5_000);
      };
      if (git) {
        const oldPath = process.env.PATH;
        fs.writeFileSync(path.join(dir, 'git'), `#!/bin/sh
case " $* " in
  *" update-ref "*)
    ${afterRef ? 'PATH="' + oldPath + '" git "$@" || exit 1' : ''}
    touch "${paused}"; while [ ! -e "${resume}" ]; do sleep 0.02; done
    ${afterRef ? 'exit 0' : ''} ;;
esac
PATH="${oldPath}" exec git "$@"
`, { mode: 0o755 });
        process.env.PATH = dir + path.delimiter + oldPath;
        t.after(() => { process.env.PATH = oldPath; });
      } else if (scenario === 'I4778 unlink window' || reportWorkspace || whitespace) {
        const unlink = fsp.unlink;
        t.mock.method(fsp, 'unlink', async (file: string) => {
          if (file === path.join(realRoot, 'nested/new.txt')) await pause();
          return unlink(file);
        });
      } else {
        const rename = fsp.rename;
        t.mock.method(fsp, 'rename', async (from: string, to: string) => {
          if (to === realReport && from.includes('.leaf-rb-')) await pause();
          return rename(from, to);
        });
      }
    }
    leaseMachine!.completeTurn(turnId, node.nodeId, 1, 'ok', Date.now(), { outputSha256 });
    if (killLink) {
      // Leave a pending receipt so the first publisher runs in a killable child.
      releaseBusy = tryLockHostWriteback(db.raw, actorId, null, null, 'publish') ?? undefined;
      assert.ok(releaseBusy);
    }
    dispatcher.onTurnComplete(turnId, 'ok', { nodeId: node.nodeId, outputSha256 });
    if (window) {
      const acquire = { op: 'turn.acquire', actorId, turnId: 'successor' };
      const worktree = { op: 'worktree_lease.acquire', nodeId: node.nodeId, actorId,
        turnId: 'successor', worktreePath: realRoot, branch };
      try {
        await waitFor(() => fs.existsSync(paused), 5_000);
        if (reportWorkspace || whitespace) {
          db.raw.prepare(`INSERT INTO actors (id, kind, name, parent_id, issue_id, status, model, work_dir, updated_at)
            VALUES ('local', 'worker', ?, 'coord', ?, 'idle', 'codex/gpt-5', ?, ?)`)
            .run('Peer', scenario.includes('expand') || whitespace ? null : peerIssueId,
              whitespace ? root + '  ' : independent, now);
          const peer = await admin.request<{ ok: boolean; reason: string }>({
            op: 'turn.acquire', actorId: 'local', turnId: 'local-turn',
          });
          if (scenario.includes('expand')) {
            assert.ok(peer.ok);
            for (const patch of [{ workDir: root }, { issueId: peerIssueId }]) {
              await assert.rejects(admin.request({ op: 'actor.patch', actorId: 'local', patch }), /writeback_busy/i);
            }
            const row = db.raw.prepare("SELECT work_dir, issue_id FROM actors WHERE id = 'local'").get()!;
            assert.equal(row.work_dir, independent);
            assert.equal(row.issue_id, null);
          } else {
            assert.equal(peer.reason, 'writeback_busy');
          }
        }
        const leaseEpoch = kernel.scheduler.getActiveTurn(actorId)!.leaseEpoch;
        await admin.request({ op: 'turn.release', actorId, turnId, leaseEpoch, outcome: 'interrupted' });
        assert.equal(kernel.scheduler.getActiveTurn(actorId), undefined);
        assert.equal((await admin.request<{ reason: string }>(acquire)).reason, 'writeback_busy');
        assert.equal((await admin.request<{ reason: string }>(worktree)).reason, 'writeback_busy');
        if (scenario === 'I4778 unlink window') {
          for (const [id, workDir] of [['parent', dir], ['child', path.join(root, 'nested')]] as const) {
            db.raw.prepare(`INSERT INTO actors (id, kind, name, status, model, work_dir, updated_at)
              VALUES (?, 'worker', 'Peer', 'idle', 'codex/gpt-5', ?, ?)`).run(id, workDir, now);
          }
          for (const id of ['coord', 'parent', 'child']) {
            assert.equal((await admin.request<{ reason: string }>({
              op: 'turn.acquire', actorId: id, turnId: 'peer-' + id,
            })).reason, 'writeback_busy', id);
          }
        }
        if (switching) await execGitAsync(['switch', '-c', 'new-branch'], { cwd: root });
        if (git && !sameHead) {
          // Independent Git writers need no Kernel lease. Race the actual
          // update-ref after the last HEAD check with a clean local commit.
          fs.writeFileSync(path.join(root, 'unrelated.txt'), 'outside-edit');
          await execGitAsync(['-c', 'user.name=test', '-c', 'user.email=test@localhost',
            'commit', '-am', 'independent save'], { cwd: root });
        }
      } finally {
        fs.writeFileSync(resume, '');
      }
      await dispatcher.stop();
      if (git) {
        if (switching) {
          assert.equal((await execGitAsync(['symbolic-ref', 'HEAD'], { cwd: root })).trim(), 'refs/heads/new-branch');
          assert.match(await execGitAsync(['log', '-1', '--format=%s', branch], { cwd: root }), /Apply remote turn/);
          assert.equal(fs.readFileSync(path.join(root, 'keep.txt'), 'utf8'), 'remote');
        }
        if (!sameHead) {
          assert.equal((await execGitAsync(['log', '-1', '--format=%s'], { cwd: root })).trim(), 'independent save');
          assert.equal(fs.readFileSync(path.join(root, 'unrelated.txt'), 'utf8'), 'outside-edit');
        }
        assert.equal((await execGitAsync(['status', '--porcelain'], { cwd: root })).trim(), '');
        if (afterRef) {
          assert.equal(fs.readFileSync(path.join(root, 'keep.txt'), 'utf8'), 'base');
          assert.equal(fs.existsSync(path.join(root, 'nested/new.txt')), false);
        }
      }
      assert.equal((await admin.request<{ ok: boolean }>(acquire)).ok, true);
      assert.equal((await admin.request<{ ok: boolean }>(worktree)).ok, true);
      fs.mkdirSync(path.join(root, 'nested'), { recursive: true });
      for (const name of paths) fs.writeFileSync(path.join(root, name), 'successor-save');
      fs.writeFileSync(report, 'successor-report');
    } else {
      await dispatcher.stop();
    }
    const status = db.raw.prepare('SELECT status FROM turn_attempts WHERE turn_id=?').get(turnId)?.status;
    if (killLink) {
      assert.equal(requests, 0);
      assert.equal(status, 'running');
      assert.equal(im.pendingDrains().length, 1);
      releaseBusy!();
      releaseBusy = undefined;
    } else if (retryRollback) {
      assert.equal(status, 'running', JSON.stringify(logs));
      assert.equal(requests, 1);
      const history = im;
      assert.equal(history.getHostUndo(turnId)?.phase, snapshot || partial ? 'published' : 'rollback', JSON.stringify(logs));
      assert.equal(history.pendingDrains().length, 1);
      if (busy) {
        assert.ok(releaseBusy);
        releaseBusy();
        releaseBusy = undefined;
      }
      if (transient) assert.ok(injected);
      if (ignored) {
        if (raced) assert.ok(injected);
        assert.match(await execGitAsync(['status', '--porcelain', '--ignored'], { cwd: root }), /!! deleted.txt/);
        assert.match(await execGitAsync(['log', '-1', '--format=%s'], { cwd: root }), /Apply remote turn/);
        const local = ignoredDir ? path.join(deleted, 'local.txt') : deleted;
        assert.equal(fs.readFileSync(local, 'utf8'), 'local-new-save');
        assert.ok(logs.some(e => String(e.error).includes('remote_cas_workspace_conflict:checkout')));
        fs.unlinkSync(local);
        if (ignoredDir) fs.rmdirSync(deleted);
      }
      if (dirty) {
        assert.equal(fs.readFileSync(path.join(root, 'extra.local'), 'utf8'), 'local');
        assert.ok(logs.some(e => e.event === 'gateway.node_turn_dispatcher.remote_cas_rollback_error'));
        fs.unlinkSync(path.join(root, 'extra.local'));
      }
      if (parallel) {
        assert.ok(peerEpoch);
        if (scenario.includes('patch')) {
          const peer = db.raw.prepare('SELECT work_dir, issue_id FROM actors WHERE id = ?').get(peerId)!;
          assert.equal(peer.work_dir, path.join(dir, 'rebound'));
          assert.equal(peer.issue_id, null);
        }
        // Both targets must still be published. No destructive syscall may
        // even start while an authorized peer can write either resource.
        assert.equal(fs.readFileSync(report, 'utf8'), 'remote');
        assert.equal(fs.readFileSync(path.join(root, 'nested/new.txt'), 'utf8'), 'remote');
        fs.writeFileSync(report, 'parallel-save');
        fs.writeFileSync(path.join(root, 'nested/new.txt'), 'parallel-save');
        await admin.request({ op: 'turn.release', actorId: peerId, turnId: 'local-peer',
          leaseEpoch: peerEpoch, outcome: 'released' });
      }
    } else if (dropRequest || restartBeforeCommit) {
      assert.equal(status, restartBeforeCommit ? 'interrupted' : 'running', JSON.stringify(logs));
      assert.equal(db.raw.prepare("SELECT 1 FROM messages_meta WHERE role='assistant'").get(), undefined);
      assert.equal(db.raw.prepare('SELECT drained_at FROM inbox WHERE target_actor_id=?').get(actorId)?.drained_at, null);
    } else if (dropReply) {
      assert.ok(reply?.ok && reply.data?.drained === 1, JSON.stringify(logs));
      assert.equal(status, 'completed');
      assert.ok(logs.some(e => e.event === 'gateway.node_turn_dispatcher.remote_cas_commit_reconciled'), JSON.stringify(logs));
    } else if (aliased) {
      assert.equal(status, 'completed', JSON.stringify(logs));
      assert.equal(requests, 1);
      assert.equal(logs.some(e => e.reason === 'host_writeback_superseded'), false);
    } else if (!window) {
      assert.equal(status, 'interrupted', JSON.stringify(logs));
      assert.ok(logs.some(e => e.event === 'gateway.node_turn_dispatcher.remote_cas_stale_commit_abandoned' &&
        e.stage === 'commit_boundary' && String(e.error).includes('not the active lease')), JSON.stringify(logs));
    }
    if (legacy) {
      const history = im;
      const record = history.pendingDrains()[0]!;
      await admin.request({ op: 'turn.release', actorId, turnId,
        leaseEpoch: record.kernelTurnLeaseEpoch, outcome: 'interrupted' });
      history.queueFailure!({ ...record, kernelTurnLeaseEpoch: undefined });
      fs.writeFileSync(report, 'manually-saved');
    }
    im.close();
    const linkTarget = killRestore ? realDeleted : killReport ? realReport : path.join(realRoot, 'nested/new.txt');
    if (crash || killLink) {
      const source = `
        import fsp from 'node:fs/promises';
        const killTarget = ${JSON.stringify(killLink ? linkTarget : null)};
        if (killTarget) {
          if (${edited}) {
            // Use a round timestamp representable by utimes so a same-size
            // external rewrite can preserve all staged version fields.
            const lstat = fsp.lstat;
            fsp.lstat = async (file, opts) => {
              if (typeof file === 'string' && file.includes('/.leaf-')) await fsp.utimes(file, 1700000000, 1700000000);
              return lstat(file, opts);
            };
          }
          const link = fsp.link;
          fsp.link = async (from, to) => {
            await link(from, to);
            if (to === killTarget) process.kill(process.pid, 'SIGKILL');
          };
        }
        import { createMockBridge } from '${import.meta.resolve('./helpers/bridge.ts')}';
        import { GatewayRoStore } from '${import.meta.resolve('../src/ro-store.ts')}';
        import { GatewayNodeTurnDispatcher, LocalCasBlobStore, NodeTurnResultStoreDb } from '${import.meta.resolve('../../node/src/index.ts')}';
        import { UnixKernelBridge } from '${import.meta.resolve('../src/kernel-bridge.ts')}';
        const { dbPath, imPath, socketPath, tracesDir, proxyPath } =
          ${JSON.stringify({ dbPath, imPath, socketPath, tracesDir, proxyPath })};
        const bridge = new UnixKernelBridge(${killRestore} ? socketPath : proxyPath, {});
        new GatewayNodeTurnDispatcher({
          store: new GatewayRoStore({ dbPath, tracesDir }),
          turnResultStore: new NodeTurnResultStoreDb(imPath),
          nodeBridge: createMockBridge([]).bridge, kernelSocketPath: socketPath,
          workspaceStore: { cas: new LocalCasBlobStore({ rootDir: tracesDir }), excluded: [] },
          commitBoundary: boundary => bridge.commitBoundary(${killRestore}
            ? { ...boundary, quarantine: { reason: '' } } : boundary), env: {},
        }).start();
        setInterval(() => {}, 1000);
      `;
      if (killLink) {
        const child = spawn(process.execPath, ['--conditions=@leaf/source', '--input-type=module', '-e', source], {
          timeout: 10_000, stdio: ['ignore', 'ignore', 'inherit'],
        });
        const signal = await new Promise<NodeJS.Signals | null>((resolve, reject) => {
          child.once('error', reject);
          child.once('exit', (_, signal) => resolve(signal));
        });
        assert.equal(signal, 'SIGKILL');
        assert.equal(fs.lstatSync(linkTarget).nlink, 2);
      } else {
        // Hold the successful Kernel response at the proxy until Gateway exits.
        const worker = new Worker(new URL('data:text/javascript,' + encodeURIComponent(source)));
        try {
          await waitFor(() => !!held, 5_000);
          assert.ok(reply?.ok && reply.data?.drained === 1);
        } finally {
          await worker.terminate();
          held?.destroy();
        }
        fs.writeFileSync(report, 'saved-after-commit');
      }
    }
    im = new NodeTurnResultStoreDb(snapshot || partial ? imPath + '.snapshot' : imPath);
    assert.equal(im.pendingDrains().length, dropRequest || restartBeforeCommit || window || retryRollback || killLink ? 1 : 0, JSON.stringify(logs));
    if (snapshot || partial) assert.equal(im.getHostUndo(turnId)?.phase,
      partial ? 'publishing' : 'published');
    let alias: string | undefined;
    let replacementIno: number | undefined;
    if (killLink) {
      const undo = im.getHostUndo(turnId);
      assert.equal(undo?.phase, killRestore ? 'rollback' : 'publishing');
      const part = killReport ? undo?.deliverables : undo?.workspace;
      assert.ok(part?.kind === 'files');
      const op = part.ops.find(op => 'target' in op && op.target === linkTarget);
      assert.ok(op?.kind === 'remove_file' || op?.kind === 'restore_file');
      const intent = op.kind === 'restore_file' ? op.restoreLink :
        op.staged && { temp: op.temp, staged: op.published };
      assert.ok(intent && intent.temp);
      alias = intent.temp;
      assert.equal(fs.lstatSync(alias).ino, fs.lstatSync(linkTarget).ino);
      if (scenario.includes('unknown')) fs.renameSync(alias, alias + '.unknown');
      if (scenario.includes('replacement') || scenario.includes('replaced-temp')) {
        const tmp = path.join(dir, 'replacement');
        fs.copyFileSync(linkTarget, tmp);
        replacementIno = fs.statSync(tmp).ino;
        fs.renameSync(tmp, scenario.includes('replacement') ? linkTarget : alias);
        assert.equal(fs.statSync(linkTarget).nlink, 1);
        assert.equal(fs.statSync(alias).nlink, 1);
      }
      if (edited) {
        fs.writeFileSync(linkTarget, killRestore ? 'edit' : 'edited');
        fs.utimesSync(linkTarget, 1700000000, 1700000000);
        const current = fs.lstatSync(linkTarget);
        assert.equal(current.ino, intent.staged.ino);
        assert.equal(current.size, intent.staged.size);
        assert.equal(current.mtimeMs, intent.staged.mtimeMs);
      }
    }
    if (restartKernel) await restart();
    dispatcher = createDispatcher();
    dispatcher.start();
    await dispatcher.stop();
    if (killLink) {
      const undo = im.getHostUndo(turnId);
      assert.equal(requests, 0);
      if (scenario.includes('replaced-temp')) {
        assert.equal(undo?.phase, 'rollback');
        assert.equal(fs.statSync(alias!).ino, replacementIno);
        assert.ok(logs.some(e => String(e.error).includes('remote_cas_rollback_conflict')));
      } else if (edited) {
        assert.equal(undo?.phase, 'rollback');
        assert.equal(fs.readFileSync(linkTarget, 'utf8'), killRestore ? 'edit' : 'edited');
        assert.equal(fs.existsSync(alias!), killRestore);
        assert.ok(logs.some(e => String(e.error).includes('remote_cas_rollback_conflict')));
      } else if (scenario.includes('unknown')) {
        assert.equal(undo?.phase, 'rollback');
        assert.equal(fs.lstatSync(linkTarget).nlink, 2);
        assert.equal(fs.readFileSync(alias + '.unknown', 'utf8'), killRestore ? 'base' : 'remote');
        assert.ok(logs.some(e => String(e.error).includes('remote_cas_rollback_conflict')));
      } else {
        assert.equal(undo, null, JSON.stringify(logs));
        assert.equal(fs.existsSync(alias!), false);
        if (replacementIno) assert.equal(fs.statSync(linkTarget).ino, replacementIno);
        if (killRestore) assert.equal(fs.lstatSync(linkTarget).nlink, 1);
        else assert.equal(fs.existsSync(linkTarget), false);
        assert.equal(fs.existsSync(path.join(root, 'nested/new.txt')), false);
        assert.equal(fs.readFileSync(path.join(root, 'keep.txt'), 'utf8'), 'base');
        assert.equal(fs.readFileSync(path.join(root, 'deleted.txt'), 'utf8'), 'base');
      }
      return;
    }
    if (parallel) {
      assert.equal(requests, 1);
      assert.equal(fs.readFileSync(report, 'utf8'), 'parallel-save');
      assert.equal(fs.readFileSync(path.join(root, 'nested/new.txt'), 'utf8'), 'parallel-save');
      assert.equal(im.getHostUndo(turnId)?.phase, 'rollback');
      assert.ok(logs.some(e => String(e.error).includes('remote_cas_rollback_conflict')));
      return;
    }
    if (rejectRetry || retryRollback) {
      if (rejectRetry || snapshot) assert.ok(logs.some(e => String(e.error).includes('quarantine requires non-empty')), JSON.stringify(logs));
      if (retryRollback) assert.equal(requests, snapshot ? 2 : 1);
      assert.equal(im.getHostUndo(turnId), null, JSON.stringify(logs));
      assert.equal(fs.readFileSync(report, 'utf8'), 'original-report');
      assert.equal(fs.readFileSync(path.join(root, 'keep.txt'), 'utf8'), 'base');
      assert.equal(fs.readFileSync(path.join(root, 'deleted.txt'), 'utf8'), 'base');
      assert.equal(fs.existsSync(path.join(root, 'nested/new.txt')), false);
      return;
    }
    assert.equal(im.pendingDrains().length, 0);
    if (legacy) {
      assert.ok(logs.some(e => e.reason === 'missing_execution_epoch'));
      assert.equal(im.getHostUndo(turnId), null);
      assert.equal(fs.readFileSync(report, 'utf8'), 'manually-saved');
      assert.equal(db.raw.prepare('SELECT drained_at FROM inbox WHERE target_actor_id=?').get(actorId)?.drained_at, null);
      assert.equal(db.raw.prepare("SELECT 1 FROM messages_meta WHERE role='assistant'").get(), undefined);
      return;
    }
    assert.equal(fs.readFileSync(report, 'utf8'), preempt ? 'successor-report' : crash ? 'saved-after-commit' : 'remote');
    if (!preempt) {
      assert.equal(db.raw.prepare('SELECT status FROM turn_attempts WHERE turn_id=? ORDER BY lease_epoch DESC LIMIT 1').get(turnId)?.status, 'completed');
      assert.equal(dispatches.length, 1);
      assert.equal(fs.readFileSync(path.join(root, 'keep.txt'), 'utf8'), 'remote');
      assert.equal(fs.readFileSync(path.join(root, 'nested/new.txt'), 'utf8'), 'remote');
      assert.equal(fs.existsSync(path.join(root, 'deleted.txt')), false);
      assert.deepEqual(db.raw.prepare("SELECT summary FROM messages_meta WHERE role='assistant'").all().map(r => r.summary), ['done']);
      const next = await admin.request<{ ok: boolean; claimedInboxSeqs: number[] }>({ op: 'turn.acquire', actorId, turnId: 'probe' });
      assert.ok(next.ok);
      assert.deepEqual(next.claimedInboxSeqs, []);
    } else {
      for (const name of paths) assert.equal(fs.readFileSync(path.join(root, name), 'utf8'), 'successor-save');
      assert.equal(db.raw.prepare("SELECT 1 FROM messages_meta WHERE role='assistant'").get(), undefined);
    }
  });
}

describe('pre-acquire remote failure lease fencing vs prior completed attempts', { concurrency: 4 }, () => {
  it('converges non-immediate pre-acquire failures after a completed attempt without stale commit loops, while still fencing concurrent newer attempts', async () => {
    const { dir, dbPath, tracesDir } = makeTmpEnv('leaf-i5036-pre-acquire-');
    const socketPath = path.join(dir, 'kernel.sock');
    const workerDir = path.join(dir, 'worker-pre');
    fs.mkdirSync(workerDir, { recursive: true });
    fs.writeFileSync(path.join(workerDir, 'app.txt'), 'hello\n', 'utf8');

    const kdb = openKernelDb(dbPath);
    const kernel = new KernelServer(kdb, {
      socketPath,
      tracesDir,
      dataDir: dir,
      env: {},
    });
    await kernel.start();
    const adminRpc = new LazyKernelUdsRpcClient(socketPath);
    const casStore = new LocalCasBlobStore({ rootDir: tracesDir });
    let now = Date.now();

    try {
      kdb.inTransaction(() => {
        kdb.raw
          .prepare(`INSERT INTO actors (id, kind, name, status, model, work_dir, updated_at) VALUES (?, ?, ?, 'idle', ?, ?, ?)`)
          .run('coordinator', 'root', 'Coordinator', 'codex/gpt-5', dir, now);
        kdb.raw
          .prepare(`INSERT INTO actors (id, kind, name, parent_id, status, model, work_dir, updated_at) VALUES (?, ?, ?, ?, 'idle', ?, ?, ?)`)
          .run('worker-pre', 'worker', 'Pre-Acquire Worker', 'coordinator', 'codex/gpt-5', workerDir, now);
        kdb.raw
          .prepare(`INSERT INTO actors (id, kind, name, parent_id, status, model, work_dir, updated_at) VALUES (?, ?, ?, ?, 'idle', ?, ?, ?)`)
          .run('worker-raced', 'worker', 'Raced Pre-Acquire Worker', 'coordinator', 'codex/gpt-5', workerDir, now);
      });

      // Seed both actors with a completed prior Turn 1 (lease_epoch = 1).
      for (const actorId of ['worker-pre', 'worker-raced']) {
        const acq = await adminRpc.request<{ ok: boolean; leaseEpoch: number }>({
          op: 'turn.acquire',
          actorId,
          turnId: `turn-prior-${actorId}`,
        });
        assert.equal(acq.ok, true);
        await adminRpc.request({
          op: 'boundary.commit',
          boundary: {
            actorId,
            turnId: `turn-prior-${actorId}`,
            leaseEpoch: acq.leaseEpoch,
            idempotencyKey: `prior:${actorId}`,
            actorStatus: 'idle',
            turnAttemptSettlement: { status: 'completed' },
            messages: [{ id: `assistant:turn-prior-${actorId}`, role: 'assistant', kind: 'assistant', summary: 'prior ok' }],
            viewEntries: [{ entryId: `assistant:turn-prior-${actorId}`, entryKind: 'assistant' }],
            drainInboxSeqs: [],
          },
        });
        await adminRpc.request({
          op: 'turn.release',
          actorId,
          turnId: `turn-prior-${actorId}`,
          leaseEpoch: acq.leaseEpoch,
          outcome: 'released',
        });
      }

      // Post follow-up message for worker-pre (non-immediate error failing 3 times -> terminal).
      kdb.raw
        .prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, read_urgency, payload, created_at, deliver_at) VALUES (?, 'coordinator', 'delegate', 'now', ?, ?, ?)`)
        .run('worker-pre', JSON.stringify({ text: 'follow-up', requiredCapabilities: ['gpu-metal'] }), now, now);

      const store = new GatewayRoStore({ dbPath, tracesDir });
      const node = makeRemoteNode('mac-i5036', { lastSeenAt: now });
      const { bridge } = createMockBridge([node], { now: () => now });
      const logs: Array<Record<string, unknown>> = [];
      let putCount = 0;
      let raceDuringPut = false;
      let racedActorNewEpoch = 0;

      const dispatcher = new GatewayNodeTurnDispatcher({
        workspaceStore: { cas: casStore, excluded: [] },
        putInputManifest: async () => {
          putCount += 1;
          if (raceDuringPut) {
            // Simulate a concurrent turn starting AND completing while input preparation is in flight.
            const acq = await adminRpc.request<{ ok: boolean; leaseEpoch: number }>({
              op: 'turn.acquire',
              actorId: 'worker-raced',
              turnId: 'turn-concurrent-2',
            });
            assert.equal(acq.ok, true);
            racedActorNewEpoch = acq.leaseEpoch;
            await adminRpc.request({
              op: 'turn.release',
              actorId: 'worker-raced',
              turnId: 'turn-concurrent-2',
              leaseEpoch: acq.leaseEpoch,
              outcome: 'interrupted',
              failureReason: 'raced_concurrent_turn',
            });
            throw new Error('remote_cas_manifest_too_large');
          }
          throw new Error('transient_custom_prepare_error');
        },
        nodeBridge: bridge,
        store,
        kernelSocketPath: socketPath,
        commitBoundary: (boundary) => adminRpc.request({ op: 'boundary.commit', boundary }),
        getNodeDispatchPolicy: () => ({ mode: 'active' }),
        getSchedulerState: () => ({ draining: false }),
        baseBackoffMs: 100,
        maxBackoffMs: 200,
        now: () => now,
        log: (entry) => { logs.push(entry); },
        env: {},
      });

      // Attempt 1 & 2 back off; attempt 3 becomes terminal via prior.attempts >= 2 and must settle to held.
      assert.equal(await dispatcher.tickOnce(), 0);
      assert.equal(putCount, 1);
      now += 500;
      assert.equal(await dispatcher.tickOnce(), 0);
      assert.equal(putCount, 2);
      now += 500;
      assert.equal(await dispatcher.tickOnce(), 0);
      assert.equal(putCount, 3);

      await waitFor(() => {
        const row = kdb.raw.prepare(`SELECT status FROM actors WHERE id = 'worker-pre'`).get() as { status?: string } | undefined;
        return row?.status === 'held';
      }, 3_000);

      assert.equal(
        logs.filter((e) => e.event === 'gateway.node_turn_dispatcher.remote_cas_stale_commit_abandoned' && e.actorId === 'worker-pre').length,
        0,
        'prior completed attempt must not cause pre-acquire failure to be abandoned as stale',
      );
      const preAssistant = kdb.raw
        .prepare(`SELECT summary FROM messages_meta WHERE actor_id = 'worker-pre' AND role = 'assistant' ORDER BY rowid DESC LIMIT 1`)
        .get() as { summary?: string } | undefined;
      assert.ok(preAssistant?.summary?.includes('transient_custom_prepare_error'), preAssistant?.summary);
      const preParentMsg = kdb.raw
        .prepare(`SELECT payload FROM inbox WHERE target_actor_id = 'coordinator' AND sender_id = 'worker-pre' ORDER BY seq DESC LIMIT 1`)
        .get() as { payload?: string } | undefined;
      assert.ok(preParentMsg?.payload?.includes('transient_custom_prepare_error'), preParentMsg?.payload);

      // Next tick must not re-package worker-pre now that it is held.
      now += 500;
      assert.equal(await dispatcher.tickOnce(), 0);
      assert.equal(putCount, 3);

      // Now verify preemption safety: when a newer attempt (lease_epoch > baseline) runs during preparation,
      // the pre-acquire failure IS abandoned with turn_superseded_by_newer_attempt and does NOT hold the actor.
      raceDuringPut = true;
      kdb.raw
        .prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, read_urgency, payload, created_at, deliver_at) VALUES (?, 'coordinator', 'delegate', 'now', ?, ?, ?)`)
        .run('worker-raced', JSON.stringify({ text: 'raced turn', requiredCapabilities: ['gpu-metal'] }), now, now);

      assert.equal(await dispatcher.tickOnce(), 0);
      await waitFor(
        () =>
          logs.some(
            (e) =>
              e.event === 'gateway.node_turn_dispatcher.remote_cas_stale_commit_abandoned' &&
              e.actorId === 'worker-raced' &&
              e.reason === 'turn_superseded_by_newer_attempt',
          ),
        3_000,
      );
      assert.ok(racedActorNewEpoch > 1);
      const racedActor = kdb.raw.prepare(`SELECT status FROM actors WHERE id = 'worker-raced'`).get() as { status?: string } | undefined;
      assert.equal(racedActor?.status, 'idle', 'abandoned pre-acquire failure must not overwrite actor to held');
      const racedParentMsgs = kdb.raw
        .prepare(`SELECT COUNT(*) AS cnt FROM inbox WHERE target_actor_id = 'coordinator' AND sender_id = 'worker-raced'`)
        .get() as { cnt: number };
      assert.equal(racedParentMsgs.cnt, 0, 'abandoned pre-acquire failure must not notify parent');

      await dispatcher.stop();
      store.close();
    } finally {
      await adminRpc.close().catch(() => {});
      await kernel.close().catch(() => {});
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('large file host-undo offloading', () => {
  it('deleting 6x8MiB tracked files in workspace.kind=dir Git repo keeps im-state DB+WAL < 5MiB, event loop responsive, and rollback byte-exact', async () => {
    const dir = makeTmpDir('leaf-i5134-delete-undo-');
    const repoDir = path.join(dir, 'repo');
    const dbPath = path.join(dir, 'state.db');
    const imPath = path.join(dir, 'gateway-im-state.db');
    const tracesDir = path.join(dir, 'traces');
    const socketPath = path.join(dir, 'kernel.sock');
    fs.mkdirSync(repoDir, { recursive: true });
    fs.mkdirSync(tracesDir, { recursive: true });

    const git = (...args: string[]) => execFileSync('git', args, { cwd: repoDir, encoding: 'utf8' });
    git('init', '-q');
    git('config', 'user.name', 'Test User');
    git('config', 'user.email', 'test@example.com');

    const fileCount = 6;
    const fileSize = 8 * 1024 * 1024;
    const expected = new Map<string, { sha256: string; mode: number }>();
    const pattern = crypto.randomBytes(64 * 1024);
    for (let i = 0; i < fileCount; i += 1) {
      const buf = Buffer.allocUnsafe(fileSize);
      for (let off = 0; off < fileSize; off += pattern.length) {
        pattern.copy(buf, off);
        buf[off] = (buf[off]! ^ (i + 1)) & 0xff;
        buf[off + 1] = ((off >> 16) + i) & 0xff;
      }
      const name = `big-${i}.bin`;
      const fullPath = path.join(repoDir, name);
      fs.writeFileSync(fullPath, buf);
      if (i === 0 && process.platform !== 'win32') fs.chmodSync(fullPath, 0o755);
      expected.set(name, {
        sha256: computeSha256(buf),
        mode: fs.statSync(fullPath).mode & 0o777,
      });
    }
    git('add', '.');
    git('commit', '-q', '-m', 'add 6x8MiB tracked files');

    const realRepo = fs.realpathSync(repoDir);
    const kdb = openKernelDb(dbPath);
    const kernel = new KernelServer(kdb, { socketPath, tracesDir, dataDir: dir, env: {} });
    const adminRpc = new LazyKernelUdsRpcClient(socketPath);
    const im = new NodeTurnResultStoreDb(imPath);
    const roStore = new GatewayRoStore({ dbPath, tracesDir });
    try {
      await kernel.start();
      const now = Date.now();
      kdb.raw.prepare(`INSERT INTO actors (id, kind, name, status, model, work_dir, workspace_json, updated_at)
        VALUES ('worker-dir', 'worker', 'WorkerDir', 'idle', 'codex/gpt-5', ?, ?, ?)`)
        .run(realRepo, JSON.stringify({ kind: 'dir', root: realRepo }), now);

      const node = makeRemoteNode('node-i5134', {
        capabilities: ['gpu-metal'],
        features: ['git-sync:v1'],
        lastSeenAt: now,
      });
      await adminRpc.request({
        op: 'node.register',
        nodeId: node.nodeId,
        os: node.os,
        arch: node.arch,
        placement: 'desktop',
        transportMode: 'remote-cas',
        runtimes: node.runtimes,
      });

      const cas = new LocalCasBlobStore({ rootDir: tracesDir });
      const workspaceStore: WorkspaceStore = { cas, excluded: [dbPath, imPath, tracesDir] };
      const commitBridge = new UnixKernelBridge(socketPath, {});

      const totalImStateBytes = () => {
        let total = 0;
        for (const p of [imPath, imPath + '-wal', imPath + '-shm']) {
          try { total += fs.statSync(p).size; } catch { /* absent */ }
        }
        return total;
      };

      const runTurn = async (turnId: string, rejectCommit: boolean) => {
        kdb.raw.prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, read_urgency, payload, created_at, deliver_at)
          VALUES ('worker-dir', 'root', 'delegate', 'now', ?, ?, ?)`)
          .run(JSON.stringify({ text: 'delete large files', requiredCapabilities: ['gpu-metal'] }), now, now);

        const { bridge, dispatches, leaseMachine } = createMockBridge([node], { now: () => now });
        const turnResultStore = im;
        let commitCalls = 0;

        const dispatcher = new GatewayNodeTurnDispatcher({
          store: roStore,
          turnResultStore,
          nodeBridge: bridge,
          kernelSocketPath: socketPath,
          workspaceStore,
          putInputManifest: async (data) => (await cas.put(data)).sha256,
          getNodeDispatchPolicy: () => ({ mode: 'active' }),
          getSchedulerState: () => ({ draining: false }),
          generateTurnId: () => turnId,
          commitBoundary: async (boundary) => {
            commitCalls += 1;
            if (rejectCommit) {
              // Trigger a real Kernel rejection without committing the boundary.
              return commitBridge.commitBoundary({ ...boundary, quarantine: { reason: '' } });
            }
            return commitBridge.commitBoundary(boundary);
          },
          env: {},
        });

        assert.equal(await dispatcher.tickOnce(), 1);
        assert.equal(dispatches.length, 1);
        const manifest = dispatches[0]!.frame.inputManifestSha256;
        assert.ok(manifest);

        const artifacts = [...expected.entries()].map(([name, info]) => ({
          path: name,
          action: 'deleted',
          sha256: null,
          sizeBytes: 0,
          baseSha256: info.sha256,
          ...(process.platform !== 'win32' ? { baseExecutable: (info.mode & 0o111) !== 0 } : {}),
        }));
        const outputSha256 = (await cas.put(JSON.stringify({
          schemaVersion: 1,
          turnId,
          actorId: 'worker-dir',
          nodeId: node.nodeId,
          inputBlobRefs: [manifest],
          artifacts,
          outcome: 'ok',
          text: 'deleted all 6 large tracked files',
        }))).sha256;

        let maxGapMs = 0;
        let lastTick = performance.now();
        const timer = setInterval(() => {
          const t = performance.now();
          const gap = t - lastTick;
          if (gap > maxGapMs) maxGapMs = gap;
          lastTick = t;
        }, 5);

        try {
          leaseMachine!.completeTurn(turnId, node.nodeId, 1, 'ok', Date.now(), { outputSha256 });
          dispatcher.onTurnComplete(turnId, 'ok', { nodeId: node.nodeId, outputSha256 });
          await waitFor(
            () => (rejectCommit
              ? commitCalls >= 1 && turnResultStore.getHostUndo!(turnId) === null
              : commitCalls >= 1 && turnResultStore.pendingDrains!().length === 0),
            10_000,
          );
          await dispatcher.stop();
        } finally {
          clearInterval(timer);
        }

        if (rejectCommit) {
          const active = kernel.scheduler.getActiveTurn('worker-dir');
          if (active) {
            await adminRpc.request({
              op: 'turn.release',
              actorId: 'worker-dir',
              turnId: active.turnId,
              leaseEpoch: active.leaseEpoch,
              outcome: 'interrupted',
            });
          }
          kdb.raw.prepare(`DELETE FROM inbox WHERE target_actor_id = 'worker-dir'`).run();
          turnResultStore.finishDrain!(turnId);
        }
        return { maxGapMs, imBytes: totalImStateBytes(), turnResultStore };
      };

      try {
        // Phase 1: Rejected commit must roll back all 6x8MiB deleted files accurately without DB/WAL bloat or event-loop stall.
        const rb = await runTurn('turn-i5134-rollback', true);
        assert.ok(
          rb.imBytes < 5 * 1024 * 1024,
          `Expected gateway-im-state.db + WAL < 5 MiB during rollback, got ${(rb.imBytes / (1024 * 1024)).toFixed(2)} MiB`,
        );
        assert.ok(
          rb.maxGapMs < 150,
          `Expected max event-loop stall < 150ms during rollback, got ${rb.maxGapMs.toFixed(1)}ms`,
        );
        for (const [name, info] of expected) {
          const fullPath = path.join(realRepo, name);
          assert.equal(fs.existsSync(fullPath), true, `expected ${name} to be restored`);
          const st = fs.statSync(fullPath);
          assert.equal(st.size, fileSize);
          if (process.platform !== 'win32') assert.equal(st.mode & 0o777, info.mode);
          assert.equal(computeSha256(fs.readFileSync(fullPath)), info.sha256, `byte mismatch on restored ${name}`);
        }
        assert.equal(git('status', '--porcelain').trim(), '', 'git repo must remain clean after rollback');

        // Phase 2: Accepted commit must delete all 6x8MiB files cleanly without DB/WAL bloat, event-loop stall, or leftover undo files.
        const ok = await runTurn('turn-i5134-commit', false);
        assert.ok(
          ok.imBytes < 5 * 1024 * 1024,
          `Expected gateway-im-state.db + WAL < 5 MiB after commit, got ${(ok.imBytes / (1024 * 1024)).toFixed(2)} MiB`,
        );
        assert.ok(
          ok.maxGapMs < 150,
          `Expected max event-loop stall < 150ms during commit, got ${ok.maxGapMs.toFixed(1)}ms`,
        );
        for (const name of expected.keys()) {
          assert.equal(fs.existsSync(path.join(realRepo, name)), false, `expected ${name} to be deleted`);
        }
        const statusLines = git('status', '--porcelain').trimEnd().split('\n').filter(Boolean);
        assert.equal(statusLines.length, fileCount);
        assert.ok(statusLines.every((l) => l.startsWith(' D ')), `unexpected git status entries: ${statusLines.join(', ')}`);
        const undoDir = resolveHostUndoDir(workspaceStore);
        if (fs.existsSync(undoDir)) {
          assert.deepEqual(fs.readdirSync(undoDir), [], 'host undo blob dir must be empty after commit cleanup');
        }
      } finally {
        await commitBridge.close().catch(() => {});
      }
    } finally {
      roStore.close();
      im.close();
      await adminRpc.close().catch(() => {});
      await kernel.close().catch(() => {});
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('restore_blob handles large delete/modify/dir-replace rollback, idempotent replay, restoreLink crash recovery, conflicts, and orphan sweep', async () => {
    const dir = makeTmpDir('leaf-i5134-edge-cases-');
    const workDir = path.join(dir, 'workspace');
    const casDir = path.join(dir, 'cas');
    const imPath = path.join(dir, 'gateway-im-state.db');
    fs.mkdirSync(path.join(workDir, 'nested'), { recursive: true });
    fs.mkdirSync(casDir, { recursive: true });

    const im = new NodeTurnResultStoreDb(imPath);
    try {
      const cas = new LocalCasBlobStore({ rootDir: casDir });
      const store: WorkspaceStore = { cas, excluded: [imPath, casDir] };
      const journal = im;

      const bigDeleted = Buffer.alloc(128 * 1024, 0x41);
      const bigModified = Buffer.alloc(128 * 1024, 0x42);
      const bigReplacement = Buffer.from('small-replacement-content');
      const dirReplacement = Buffer.from('file-replaces-nested-dir');
      fs.writeFileSync(path.join(workDir, 'nested', 'del.bin'), bigDeleted);
      fs.writeFileSync(path.join(workDir, 'mod.bin'), bigModified);
      if (process.platform !== 'win32') fs.chmodSync(path.join(workDir, 'nested', 'del.bin'), 0o755);

      const pkg = await packageWorkspaceAsync(store, workDir);
      assert.ok(pkg);
      const manifest = (await cas.put(JSON.stringify({ files: pkg.files }))).sha256;
      const binding = { ...pkg.binding, manifest };
      const modPut = await cas.put(bigReplacement);
      const dirRepPut = await cas.put(dirReplacement);
      const turnId = 'turn-i5134-edge';
      const outputSha256 = (await cas.put(JSON.stringify({
        schemaVersion: 1,
        turnId,
        actorId: 'worker-edge',
        nodeId: 'node-edge',
        inputBlobRefs: [manifest],
        artifacts: [
          {
            path: 'nested/del.bin',
            action: 'deleted',
            sha256: null,
            sizeBytes: 0,
            baseSha256: computeSha256(bigDeleted),
            ...(process.platform !== 'win32' ? { baseExecutable: true } : {}),
          },
          {
            path: 'nested',
            action: 'added',
            sha256: dirRepPut.sha256,
            sizeBytes: dirReplacement.length,
          },
          {
            path: 'mod.bin',
            action: 'modified',
            baseSha256: computeSha256(bigModified),
            sha256: modPut.sha256,
            sizeBytes: bigReplacement.length,
          },
        ],
      }))).sha256;

      const receipt: NodeTurnResultRecord = {
        turnId,
        actorId: 'worker-edge',
        nodeId: 'node-edge',
        outcome: 'ok',
        outputSha256,
        completedAt: Date.now(),
      };

      // 1. Apply with publishing checkpoints, verify directory replacement succeeded and undo blobs are offloaded.
      const plan = await prepareWorkspaceApply(store, binding, receipt);
      const applied = await plan.commit(undefined, (workspace) => {
        journal.saveHostUndo!(turnId, { actorId: 'worker-edge', epoch: 1, phase: 'publishing', workspace });
      });
      assert.equal(fs.lstatSync(path.join(workDir, 'nested')).isFile(), true);
      assert.equal(fs.readFileSync(path.join(workDir, 'mod.bin'), 'utf8'), 'small-replacement-content');
      assert.ok(applied.undo?.kind === 'files');
      const blobOps = applied.undo.ops.filter((op) => op.kind === 'restore_blob');
      assert.equal(blobOps.length, 2, 'both >64KiB preimages must offload to restore_blob');
      journal.saveHostUndo!(turnId, { actorId: 'worker-edge', epoch: 1, phase: 'published', workspace: applied.undo });

      // 2. External conflict on modified file must fail closed without clobbering external edit.
      fs.writeFileSync(path.join(workDir, 'mod.bin'), 'external-user-edit');
      const savedUndo = journal.getHostUndo!(turnId)!;
      assert.ok(savedUndo.workspace);
      await assert.rejects(
        rollbackHostUndo(savedUndo.workspace, binding, () => {}, undefined, store),
        /remote_cas_rollback_conflict/,
      );
      assert.equal(fs.readFileSync(path.join(workDir, 'mod.bin'), 'utf8'), 'external-user-edit');

      // 3. Re-apply cleanly, simulate SIGKILL between link(temp, target) and unlink(temp) during restore_blob rollback.
      fs.writeFileSync(path.join(workDir, 'mod.bin'), bigModified);
      fs.rmSync(path.join(workDir, 'nested'), { recursive: true, force: true });
      fs.mkdirSync(path.join(workDir, 'nested'), { recursive: true });
      fs.writeFileSync(path.join(workDir, 'nested', 'del.bin'), bigDeleted);
      if (process.platform !== 'win32') fs.chmodSync(path.join(workDir, 'nested', 'del.bin'), 0o755);
      await cleanupHostUndoBlobs(applied.undo, store);
      journal.saveHostUndo!(turnId, null);

      const plan2 = await prepareWorkspaceApply(store, binding, receipt);
      const applied2 = await plan2.commit();
      journal.saveHostUndo!(turnId, { actorId: 'worker-edge', epoch: 2, phase: 'rollback', workspace: applied2.undo });
      const loaded2 = journal.getHostUndo!(turnId)!;
      assert.ok(loaded2.workspace?.kind === 'files');

      // Capture restoreLink checkpoint on del.bin, simulate crash with lingering hardlink sibling.
      let capturedLink: { target: string; temp: string; staged: fs.Stats } | undefined;
      await rollbackHostUndo(loaded2.workspace, binding, () => {}, (link) => {
        capturedLink = link;
        journal.saveHostUndo!(turnId, loaded2, { target: 'workspace', link });
      }, store);
      assert.ok(capturedLink);
      // Recreate the hardlink alias as if SIGKILL happened right after link(temp, target) before unlink(temp).
      fs.linkSync(capturedLink.target, capturedLink.temp);
      assert.equal(fs.lstatSync(capturedLink.target).nlink, 2);

      // Re-read journal (must reattach restoreLink to restore_blob op) and replay idempotently twice.
      const recovered = journal.getHostUndo!(turnId)!;
      assert.ok(recovered.workspace);
      await rollbackHostUndo(recovered.workspace, binding, () => {}, undefined, store);
      await rollbackHostUndo(recovered.workspace, binding, () => {}, undefined, store);
      assert.equal(fs.existsSync(capturedLink.temp), false, 'orphan restoreLink alias must be unlinked');
      assert.equal(fs.lstatSync(capturedLink.target).nlink, 1);
      assert.equal(computeSha256(fs.readFileSync(path.join(workDir, 'nested', 'del.bin'))), computeSha256(bigDeleted));
      if (process.platform !== 'win32') {
        assert.equal(fs.statSync(path.join(workDir, 'nested', 'del.bin')).mode & 0o777, 0o755);
      }
      assert.equal(computeSha256(fs.readFileSync(path.join(workDir, 'mod.bin'))), computeSha256(bigModified));

      // 4. Orphan sweep removes stale unreferenced blobs while preserving referenced blobs.
      const undoDir = resolveHostUndoDir(store);
      const orphanBlob = '00000000-0000-4000-8000-000000000001.undo';
      const orphanPath = path.join(undoDir, orphanBlob);
      fs.writeFileSync(orphanPath, 'orphan');
      const staleTime = new Date(Date.now() - 20 * 60 * 1000);
      fs.utimesSync(orphanPath, staleTime, staleTime);

      const referenced = journal.listReferencedHostUndoBlobs!();
      assert.equal(referenced.size, 2);
      const swept = await sweepOrphanHostUndoBlobs(store, referenced);
      assert.equal(swept, 1);
      assert.equal(fs.existsSync(orphanPath), false);
      for (const blobId of referenced) {
        assert.equal(fs.existsSync(path.join(undoDir, blobId)), true);
      }

      journal.saveHostUndo!(turnId, null);
      await cleanupHostUndoBlobs(recovered.workspace, store);
      assert.deepEqual(fs.readdirSync(undoDir), []);
    } finally {
      im.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

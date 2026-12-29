import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { startNodeDaemon, type RunningNodeDaemon } from '../../../packages/cli/src/node-daemon.ts';
import { GatewayServer } from '../../../packages/gateway/src/index.ts';
import { KernelServer, openKernelDb } from '../../../packages/kernel/src/index.ts';
import {
  ControlPlaneWssServer,
  createCombinedNodeAuthenticator,
  createTokenAuthenticator,
  generateNodeEd25519Keypair,
  pairRemoteNode,
  REMOTE_NODE_IDENTITY_FILENAME,
  REMOTE_NODE_IDENTITY_SCHEMA_VERSION,
} from '../../../packages/node/src/index.ts';
import { PolicyStore, resolveIpcEndpoint } from '../../../packages/platform/src/index.ts';
import { BoundaryClient } from '../../../packages/runner/src/index.ts';
import {
  DEFAULT_WSS_DRAIN_GRACE_MS,
  DEFAULT_WSS_DRAIN_HEARTBEAT_MAX_MS,
  DesktopNodeWssSupervisor,
} from '../src/node-wss-supervisor.ts';
import {
  SIDECAR_SHUTDOWN_FORCE_EXIT_MS,
  SIDECAR_SHUTDOWN_SAFETY_MARGIN_MS,
  SIDECAR_SHUTDOWN_WSS_FLUSH_GRACE_MS,
  SIDECAR_SHUTDOWN_WSS_STOP_ACCEPTING_MAX_MS,
  resolveSidecarShutdownForceExitMs,
  runSidecarShutdown,
} from '../src/ipc-transport.ts';
import { testCleanup, waitForCondition } from './helpers/async.ts';
import { makeTempDirSync, windowsTestEnv } from './helpers/tmp.ts';

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('DesktopNodeWssSupervisor graceful close() drain window', () => {
  it('waits for short in-flight turn & pendingCompletions to flush before closing socket, and respects bounded drainGraceMs on hung turns', async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-sup-drain-'));
    const token = 'tok-desktop-sup-drain';
    const completedTurnIds: string[] = [];
    const drainingHeartbeats: Array<{ drainReason?: string }> = [];

    const wss = new ControlPlaneWssServer({
      authenticate: createTokenAuthenticator({ 'desk-drain-1': token }),
      onNodeHeartbeat: (_node, frame) => {
        if (frame.status === 'draining') {
          drainingHeartbeats.push({ drainReason: frame.drainReason });
        }
      },
      onTurnComplete: (frame) => {
        completedTurnIds.push(frame.turnId);
      },
    });
    const addr = await wss.listen();
    const wsUrl = `ws://127.0.0.1:${addr.port}/ws/node`;

    const cleanup = testCleanup(t);
    cleanup.defer(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 }));
    cleanup.defer(() => wss.close());

    // 1. Short in-flight turn (220ms) finishes and flushes turn.complete + turn.complete_ack during supervisor.close()
    let turnStarted = false;
    const sup1 = new DesktopNodeWssSupervisor({
      dataDir: path.join(tmp, 'd1'),
      homeDir: tmp,
      env: { HOME: tmp, PATH: '' },
      nodeId: 'desk-drain-1',
      url: wsUrl,
      authToken: token,
      drainGraceMs: 2_000,
      onTurn: async () => {
        turnStarted = true;
        await new Promise((r) => setTimeout(r, 220));
        return { outcome: 'ok' };
      },
    });
    cleanup.defer(() => sup1.close());
    await sup1.waitUntilConnected(4_000);

    assert.equal(
      wss.dispatchTurn({
        nodeId: 'desk-drain-1',
        turnId: 'turn-desktop-drain-ok',
        agentType: 'default',
        actionScope: 'verify DesktopNodeWssSupervisor close() drains instead of 0ms chop',
      }).ok,
      true,
    );
    const waitDeadline = Date.now() + 2_000;
    while (!turnStarted && Date.now() < waitDeadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(turnStarted, true);

    await sup1.close('desktop_sidecar_shutdown');
    assert.deepEqual(completedTurnIds, ['turn-desktop-drain-ok']);
    assert.ok(drainingHeartbeats.some((h) => h.drainReason === 'desktop_sidecar_shutdown'));

    // 2. Hung turn with short drainGraceMs (150ms) respects bounded deadline without stalling
    let hungStarted = false;
    const sup2 = new DesktopNodeWssSupervisor({
      dataDir: path.join(tmp, 'd2'),
      homeDir: tmp,
      env: { HOME: tmp, PATH: '' },
      nodeId: 'desk-drain-1',
      url: wsUrl,
      authToken: token,
      drainGraceMs: 150,
      onTurn: async (_turn, signal) => {
        hungStarted = true;
        await new Promise<void>((resolve) => {
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
        return { outcome: 'cancelled', error: 'aborted' };
      },
    });
    cleanup.defer(() => sup2.close());
    await sup2.waitUntilConnected(4_000);
    assert.equal(
      wss.dispatchTurn({
        nodeId: 'desk-drain-1',
        turnId: 'turn-desktop-hung',
        agentType: 'default',
        actionScope: 'verify bounded drainGraceMs',
      }).ok,
      true,
    );
    const hungWait = Date.now() + 2_000;
    while (!hungStarted && Date.now() < hungWait) {
      await new Promise((r) => setTimeout(r, 15));
    }
    const closeT0 = Date.now();
    await sup2.close('desktop_sidecar_shutdown');
    const closeElapsed = Date.now() - closeT0;
    assert.ok(closeElapsed >= 120 && closeElapsed < 1_500, `expected ~150ms drain window, got ${closeElapsed}ms`);
  });
});

describe('Graceful local_identity_handoff drain between DesktopNodeWssSupervisor and startNodeDaemon', () => {
  it('drains active Desktop remote-cas turn & CAS completion before CLI takeover: zero missing_after_reconnect, zero duplicate run, halfway edit & spend preserved', async () => {
    const root = makeTempDirSync('leaf-handoff-real-stack-');
    const cpDir = path.join(root, 'cp');
    const hostWorkDir = path.join(root, 'host-work');
    const homeDir = path.join(root, 'home');
    const dataDir = path.join(homeDir, '.leaf');
    const dbPath = path.join(cpDir, 'state.db');
    const tracesDir = path.join(cpDir, 'traces');
    const socketPath = resolveIpcEndpoint({ dataDir: cpDir, role: 'kernel' }).address;
    const policyFilePath = path.join(cpDir, 'policy.json');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.mkdirSync(hostWorkDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(path.join(hostWorkDir, 'seed.txt'), 'v0-seed\n', 'utf8');

    const env: NodeJS.ProcessEnv = {
      ...windowsTestEnv(homeDir, root),
      PATH: process.env.PATH ?? '',
      HOME: homeDir,
      LEAF_DATA_DIR: dataDir,
      LEAF_STATE_DB: dbPath,
      LEAF_TRACES_DIR: tracesDir,
      LEAF_KERNEL_SOCK: socketPath,
      LEAF_KERNEL_SOCKET: socketPath,
      LEAF_MODE: 'local',
      LEAF_MODEL_PROVIDER: 'mock',
    };
    new PolicyStore({ policyFilePath, env }).update(
      { runtimePolicy: { nodeDispatch: { mode: 'active', fallbackDelayMs: 5_000 } } },
      { actorId: 'root' },
    );

    const db = openKernelDb(dbPath);
    const kernel = new KernelServer(db, {
      tracesDir,
      socketPath,
      policyFilePath,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
      idleSweepIntervalMs: 0,
      nodeReapIntervalMs: 0,
      env,
    });
    let gateway: GatewayServer | null = null;
    let admin: BoundaryClient | null = null;
    let supervisor: DesktopNodeWssSupervisor | null = null;
    let cliDaemon: RunningNodeDaemon | null = null;
    try {
      await kernel.start();

      const passphrase = 'handoff-test-passphrase';
      gateway = new GatewayServer({
        host: '127.0.0.1',
        port: 0,
        stateDbPath: dbPath,
        socketPath,
        tracesDir,
        policyFilePath,
        settingsPath: path.join(cpDir, 'settings.json'),
        consoleDistDir: null,
        authPassphrase: passphrase,
        requireAuth: true,
        autoDiscoverPlugins: false,
        env,
        nodeTurnDispatcher: { tickMs: 40, syncPollMs: 40 },
      });
      const addr = await gateway.start();

      admin = new BoundaryClient(socketPath);
      await admin.connect();
      const loginRes = await fetch(`${addr.url}/api/session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ passphrase }),
      });
      assert.equal(loginRes.status, 200);
      const { token: sessionToken } = (await loginRes.json()) as { token: string };

      const pairStartRes = await fetch(`${addr.url}/api/nodes/pair/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${sessionToken}` },
        body: JSON.stringify({ deviceLabel: 'Shared-Handoff-Host', ttlMs: 120_000 }),
      });
      assert.equal(pairStartRes.status, 200);
      const { code } = (await pairStartRes.json()) as { code: string };

      const paired = await pairRemoteNode({
        url: addr.url,
        code,
        nodeId: 'shared-handoff-node',
        explicitNodeId: true,
        deviceLabel: 'Shared-Handoff-Host',
        dataDir,
        env,
      });
      const identityPath = paired.identityPath;

      await admin.request({
        op: 'actor.upsert',
        actor: {
          id: 'worker-handoff',
          kind: 'worker',
          name: 'Shared Handoff Worker',
          status: 'idle',
          model: 'codex-cli/gpt-5',
          workDir: hostWorkDir,
        },
      });

      const desktopTurnStarted = createDeferred<void>();
      const releaseDesktopTurn = createDeferred<void>();
      let desktopRuns = 0;
      let desktopAborted = false;
      let desktopFinishedAt = 0;
      let cliRuns = 0;
      let cliConnectedAt = 0;

      let drainingHeartbeats = 0;
      const origHandleHeartbeat = gateway.nodeTurnDispatcher.onNodeHeartbeat.bind(gateway.nodeTurnDispatcher);
      gateway.nodeTurnDispatcher.onNodeHeartbeat = (node) => {
        if (node?.nodeId === 'shared-handoff-node' && node.status === 'draining') {
          drainingHeartbeats++;
        }
        return origHandleHeartbeat(node);
      };

      supervisor = new DesktopNodeWssSupervisor({
        dataDir,
        homeDir,
        identityPath,
        env,
        // Exercise event-driven lock handoff with the production 30s fallback.
        handoffDrainGraceMs: 6_000,
        capabilities: ['handoff-cap'],
        runtimes: [{ agentType: 'codex', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }],
        executeRemoteTurn: async (turn, _hydrated, signal, blobStore) => {
          desktopRuns += 1;
          signal.addEventListener(
            'abort',
            () => {
              desktopAborted = true;
            },
            { once: true },
          );
          desktopTurnStarted.resolve();
          await releaseDesktopTurn.promise;
          assert.equal(signal.aborted, false, 'Desktop active turn must NOT be aborted during local_identity_handoff');
          const editedBlob = blobStore.putSync('desktop-halfway-edit\n', { codec: 'raw' });
          const outBlob = blobStore.putSync(
            JSON.stringify({
              schemaVersion: 1,
              turnId: turn.turnId,
              actorId: turn.actorId,
              nodeId: 'shared-handoff-node',
              inputBlobRefs: turn.blobRefs ?? (turn.inputManifestSha256 ? [turn.inputManifestSha256] : []),
              text: 'ANSWER-from-desktop',
              usage: { inputTokens: 120, outputTokens: 45, costUsd: 0.12 },
              artifacts: [
                {
                  path: 'desktop-halfway-edit.txt',
                  action: 'added',
                  sha256: editedBlob.sha256,
                  sizeBytes: Buffer.byteLength('desktop-halfway-edit\n'),
                },
              ],
            }),
            { codec: 'raw' },
          );
          desktopFinishedAt = Date.now();
          return {
            outcome: 'ok',
            outputSha256: outBlob.sha256,
            artifactDigests: [editedBlob.sha256],
            telemetry: { usage: { inputTokens: 120, outputTokens: 45, costUsd: 0.12 } },
          };
        },
      });
      await supervisor.waitUntilConnected(5_000);

      // Post Turn 1 -> Desktop picks it up and starts executing.
      await admin.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'worker-handoff',
          senderId: 'user',
          kind: 'user_msg',
          readUrgency: 'now',
          payload: { text: 'turn 1 on desktop before cli connect', requiredCapabilities: ['handoff-cap'] },
        },
      });
      await desktopTurnStarted.promise;

      // Launch CLI `startNodeDaemon` sharing the SAME paired identity & dataDir while Desktop is mid-turn!
      const cliEvents: Array<Record<string, unknown>> = [];
      const cliStartPromise = startNodeDaemon({
        identityPath,
        dataDir,
        mode: 'remote-cas',
        capabilities: ['handoff-cap'],
        runtimes: [{ agentType: 'codex', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }],
        explicitAgents: true,
        handoffTimeoutMs: 8_000,
        emitLogs: false,
        onEvent: (ev) => cliEvents.push(ev),
        onConnected: () => {
          cliConnectedAt = Date.now();
        },
        executeRemoteTurn: async (turn, _prepared, _signal, blobStore) => {
          cliRuns += 1;
          const outBlob = blobStore.putSync(
            JSON.stringify({
              schemaVersion: 1,
              turnId: turn.turnId,
              actorId: turn.actorId,
              nodeId: 'shared-handoff-node',
              inputBlobRefs: turn.blobRefs ?? (turn.inputManifestSha256 ? [turn.inputManifestSha256] : []),
              text: 'ANSWER-from-cli-turn-2',
              usage: { inputTokens: 50, outputTokens: 20, costUsd: 0.05 },
              artifacts: [],
            }),
            { codec: 'raw' },
          );
          return {
            outcome: 'ok',
            outputSha256: outBlob.sha256,
            telemetry: { usage: { inputTokens: 50, outputTokens: 20, costUsd: 0.05 } },
          };
        },
        env,
      });

      // Wait until CLI logs `node.handoff_waiting` AND Desktop puts itself into draining mode.
      await waitForCondition(
        () =>
          cliEvents.some((e) => e.event === 'node.handoff_waiting') &&
          Boolean(supervisor!.client?.isDraining()),
        4_000,
        15,
      );
      assert.equal(desktopAborted, false, 'Desktop turn must stay alive while draining for CLI handoff');
      assert.equal(cliConnectedAt, 0, 'CLI must NOT connect before Desktop finishes draining');

      // Let Desktop's in-flight turn run ~150ms more and complete normally.
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(desktopAborted, false);
      releaseDesktopTurn.resolve();

      // Now CLI should cleanly acquire handoff and connect AFTER Desktop finished flushing Turn 1!
      cliDaemon = await cliStartPromise;
      assert.ok(cliEvents.some((e) => e.event === 'node.handoff_acquired'), 'CLI should log node.handoff_acquired');
      assert.ok(
        desktopFinishedAt > 0 && cliConnectedAt >= desktopFinishedAt,
        'CLI must connect only after Desktop completed Turn 1',
      );
      assert.ok(drainingHeartbeats >= 1, 'Gateway must observe Desktop draining heartbeat before handoff');

      await waitForCondition(() => supervisor!.cliStatus === '由本机 CLI 节点接管在线', 4_000, 20);

      // Verify Turn 1 committed once with zero `missing_after_reconnect`, zero duplicate run, halfway edit & 12c spend intact!
      await waitForCondition(() => {
        const row = db.raw
          .prepare(`SELECT COUNT(*) AS cnt FROM inbox WHERE target_actor_id = 'worker-handoff' AND drained_at IS NULL`)
          .get() as { cnt: number };
        return row.cnt === 0;
      }, 4_000, 20);

      const attempts = db.raw
        .prepare(`SELECT status, failure_reason FROM turn_attempts WHERE actor_id = 'worker-handoff'`)
        .all() as Array<{ status: string; failure_reason: string | null }>;
      assert.equal(
        attempts.some((a) => a.failure_reason === 'missing_after_reconnect'),
        false,
        `expected zero missing_after_reconnect, got ${JSON.stringify(attempts)}`,
      );
      assert.equal(desktopRuns, 1);
      assert.equal(cliRuns, 0, 'CLI must NOT re-execute Desktop Turn 1');
      assert.equal(
        fs.readFileSync(path.join(hostWorkDir, 'desktop-halfway-edit.txt'), 'utf8'),
        'desktop-halfway-edit\n',
        'Desktop halfway workspace edit must be written back to host',
      );
      const spendAfterTurn1 = db.raw
        .prepare(`SELECT COUNT(*) AS cnt, COALESCE(SUM(cost_cents), 0) AS cents FROM api_spend WHERE actor_id = 'worker-handoff'`)
        .get() as { cnt: number; cents: number };
      assert.equal(spendAfterTurn1.cnt, 1);
      assert.equal(spendAfterTurn1.cents, 12);

      // Turn 2 dispatched after handoff executes cleanly on CLI.
      await admin.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'worker-handoff',
          senderId: 'user',
          kind: 'user_msg',
          readUrgency: 'now',
          payload: { text: 'turn 2 on cli after handoff', requiredCapabilities: ['handoff-cap'] },
        },
      });
      await waitForCondition(() => cliRuns === 1, 5_000, 25);
      await waitForCondition(() => {
        const row = db.raw
          .prepare(`SELECT COUNT(*) AS cnt FROM inbox WHERE target_actor_id = 'worker-handoff' AND drained_at IS NULL`)
          .get() as { cnt: number };
        return row.cnt === 0;
      }, 5_000, 25);
      assert.equal(desktopRuns, 1);
      assert.equal(cliRuns, 1);
    } finally {
      if (cliDaemon) await cliDaemon.stop('test_done').catch(() => {});
      if (supervisor) await supervisor.close('test_done').catch(() => {});
      await admin?.close().catch(() => {});
      await gateway?.close().catch(() => {});
      await kernel.close().catch(() => {});
      db.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('waits for pendingCompletions, enforces bounded handoffDrainGraceMs on hung turns, and recovers if CLI startup aborts mid-drain', async () => {
    const root = makeTempDirSync('leaf-handoff-edge-cases-');
    const kp = generateNodeEd25519Keypair();
    const nodeId = 'shared-handoff-edge';

    const auth = createCombinedNodeAuthenticator({
      resolveCredential: async (id) =>
        id === nodeId ? { status: 'active', publicKeyPem: kp.publicKeyPem, credentialId: 'cred-edge' } : null,
    });
    const completedTurns: string[] = [];
    const drainingHeartbeats: Array<{ drainReason?: string }> = [];
    const onlineAfterDrain: Array<{ status?: string }> = [];
    const wss = new ControlPlaneWssServer({
      authenticate: auth.authenticateUpgrade,
      onNodeHeartbeat: (_node, frame) => {
        if (frame.status === 'draining') {
          drainingHeartbeats.push({ drainReason: frame.drainReason });
        } else if (drainingHeartbeats.length > 0 && frame.status === 'online') {
          onlineAfterDrain.push({ status: frame.status });
        }
      },
      onTurnComplete: (frame) => {
        completedTurns.push(frame.turnId);
      },
    });
    const uploadStarted = createDeferred<void>();
    const releaseUpload = createDeferred<void>();
    let gateCasUploads = false;
    const httpServer = http.createServer((req, res) => {
      if (req.url?.startsWith('/api/node/cas/missing') && req.method === 'POST') {
        let body = '';
        req.on('data', (c) => {
          body += c;
        });
        req.on('end', () => {
          const parsed = JSON.parse(body || '{}') as { digests?: string[] };
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, missing: parsed.digests ?? [] }));
        });
        return;
      }
      if (req.url?.startsWith('/api/node/cas/') && req.method === 'HEAD') {
        res.writeHead(404);
        res.end();
        return;
      }
      if (req.url?.startsWith('/api/node/cas/') && req.method === 'PUT') {
        req.resume();
        req.on('end', () => {
          void (async () => {
            if (gateCasUploads) {
              uploadStarted.resolve();
              await releaseUpload.promise;
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true }));
          })();
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    httpServer.on('upgrade', (req, socket, head) => wss.handleUpgrade(req, socket, head));
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    const addr = httpServer.address();
    assert.ok(addr && typeof addr === 'object');
    const wsUrl = `ws://127.0.0.1:${addr.port}/ws/node`;
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const writeIdentity = (dir: string) => {
      fs.mkdirSync(dir, { recursive: true });
      const identityPath = path.join(dir, REMOTE_NODE_IDENTITY_FILENAME);
      fs.writeFileSync(
        identityPath,
        JSON.stringify({
          schemaVersion: REMOTE_NODE_IDENTITY_SCHEMA_VERSION,
          nodeId,
          credentialId: 'cred-edge',
          keyAlg: 'ed25519',
          publicKeyPem: kp.publicKeyPem,
          privateKeyPem: kp.privateKeyPem,
          baseUrl,
          wsUrl,
          pairedAt: Date.now(),
        }),
        { mode: 0o600 },
      );
      return identityPath;
    };

    try {
      // Subcase A: CLI startup aborts while Desktop is draining -> Desktop cancels handoff, restores online, completes turn!
      const dirA = path.join(root, 'case-a');
      const idPathA = writeIdentity(dirA);
      const envA: NodeJS.ProcessEnv = { PATH: process.env.PATH ?? '', HOME: dirA, LEAF_DATA_DIR: dirA };
      const turnAStarted = createDeferred<void>();
      const releaseTurnA = createDeferred<void>();
      let turnAAborted = false;

      const supA = new DesktopNodeWssSupervisor({
        dataDir: dirA,
        homeDir: dirA,
        identityPath: idPathA,
        env: envA,
        identityPollIntervalMs: 25,
        handoffDrainGraceMs: 5_000,
        onTurn: async (_turn, signal) => {
          signal.addEventListener(
            'abort',
            () => {
              turnAAborted = true;
            },
            { once: true },
          );
          turnAStarted.resolve();
          await releaseTurnA.promise;
          return { outcome: 'ok' };
        },
      });
      try {
        await supA.waitUntilConnected(4_000);
        assert.equal(
          wss.dispatchTurn({
            nodeId,
            turnId: 'turn-handoff-cli-abort',
            agentType: 'default',
            actionScope: 'verify desktop resumes when cli aborts mid-drain',
          }).ok,
          true,
        );
        await turnAStarted.promise;

        const cliAbort = new AbortController();
        const cliPromise = startNodeDaemon({
          identityPath: idPathA,
          dataDir: dirA,
          mode: 'remote-cas',
          startupSignal: cliAbort.signal,
          handoffTimeoutMs: 6_000,
          emitLogs: false,
          executeRemoteTurn: async () => ({ outcome: 'ok' }),
          env: envA,
        });

        await waitForCondition(() => Boolean(supA.client?.isDraining()), 3_000, 15);
        cliAbort.abort('SIGINT');
        await assert.rejects(cliPromise, /startup aborted/i);

        // Restoring local state precedes delivery of the asynchronous online heartbeat.
        await waitForCondition(
          () => supA.client !== null && !supA.client.isDraining() && onlineAfterDrain.length > 0,
          3_000,
          20,
          'Desktop online heartbeat after CLI handoff abort',
        );
        assert.equal(turnAAborted, false);
        assert.ok(drainingHeartbeats.some((h) => h.drainReason === 'local_identity_handoff'));
        assert.ok(onlineAfterDrain.length >= 1, 'Desktop must send online heartbeat after CLI aborts handoff');

        releaseTurnA.resolve();
        await waitForCondition(() => completedTurns.includes('turn-handoff-cli-abort'), 3_000, 20);
      } finally {
        releaseTurnA.resolve();
        await supA.close('test_done').catch(() => {});
      }

      // Subcase B: Hung Desktop turn respects bounded handoffDrainGraceMs (~220ms) and hands off to CLI cleanly.
      const dirB = path.join(root, 'case-b');
      const idPathB = writeIdentity(dirB);
      const envB: NodeJS.ProcessEnv = { PATH: process.env.PATH ?? '', HOME: dirB, LEAF_DATA_DIR: dirB };
      const hungStarted = createDeferred<void>();
      let hungAborted = false;

      const supB = new DesktopNodeWssSupervisor({
        dataDir: dirB,
        homeDir: dirB,
        identityPath: idPathB,
        env: envB,
        identityPollIntervalMs: 25,
        handoffDrainGraceMs: 220,
        onTurn: async (_turn, signal) => {
          hungStarted.resolve();
          await new Promise<void>((resolve) => {
            signal.addEventListener(
              'abort',
              () => {
                hungAborted = true;
                resolve();
              },
              { once: true },
            );
          });
          return { outcome: 'cancelled', error: 'aborted' };
        },
      });
      let cliB: RunningNodeDaemon | null = null;
      try {
        await supB.waitUntilConnected(4_000);
        assert.equal(
          wss.dispatchTurn({
            nodeId,
            turnId: 'turn-handoff-hung-bound',
            agentType: 'default',
            actionScope: 'verify bounded handoff drain grace fallback',
          }).ok,
          true,
        );
        await hungStarted.promise;

        const t0 = Date.now();
        cliB = await startNodeDaemon({
          identityPath: idPathB,
          dataDir: dirB,
          mode: 'remote-cas',
          handoffTimeoutMs: 4_000,
          emitLogs: false,
          executeRemoteTurn: async () => ({ outcome: 'ok' }),
          env: envB,
        });
        const elapsed = Date.now() - t0;
        assert.ok(elapsed >= 180 && elapsed < 3_000, `expected bounded ~220ms handoff drain, got ${elapsed}ms`);
        assert.equal(hungAborted, true, 'hung turn must be aborted once handoffDrainGraceMs expires');
        assert.equal(cliB.client.isConnected(), true);
      } finally {
        if (cliB) await cliB.stop('test_done').catch(() => {});
        await supB.close('test_done').catch(() => {});
      }

      // Subcase C: Desktop finished executing locally and is flushing pendingCompletions (slow CAS upload) ->
      // local_identity_handoff waits until pendingCompletions drains & gets turn.complete_ack before CLI takes over.
      const dirC = path.join(root, 'case-c');
      const idPathC = writeIdentity(dirC);
      const envC: NodeJS.ProcessEnv = { PATH: process.env.PATH ?? '', HOME: dirC, LEAF_DATA_DIR: dirC };
      let cliConnectedDuringPending = false;
      gateCasUploads = true;

      const supC = new DesktopNodeWssSupervisor({
        dataDir: dirC,
        homeDir: dirC,
        identityPath: idPathC,
        env: envC,
        identityPollIntervalMs: 25,
        handoffDrainGraceMs: 5_000,
        executeRemoteTurn: async (_turn, _hydrated, _signal, blobStore) => {
          const out = blobStore.putSync(JSON.stringify({ schemaVersion: 1, text: 'pending-upload-ok' }), {
            codec: 'raw',
          });
          return { outcome: 'ok', outputSha256: out.sha256 };
        },
      });
      let cliC: RunningNodeDaemon | null = null;
      try {
        await supC.waitUntilConnected(4_000);
        assert.equal(
          wss.dispatchTurn({
            nodeId,
            turnId: 'turn-handoff-pending-flush',
            agentType: 'default',
            actionScope: 'verify pendingCompletions flush before local_identity_handoff',
          }).ok,
          true,
        );
        await uploadStarted.promise;
        assert.equal(supC.client!.getActiveTurnCount(), 0);
        assert.equal(supC.client!.getPendingCompletionCount(), 1);

        const cliCPromise = startNodeDaemon({
          identityPath: idPathC,
          dataDir: dirC,
          mode: 'remote-cas',
          handoffTimeoutMs: 6_000,
          emitLogs: false,
          onConnected: () => {
            if (!completedTurns.includes('turn-handoff-pending-flush')) {
              cliConnectedDuringPending = true;
            }
          },
          executeRemoteTurn: async () => ({ outcome: 'ok' }),
          env: envC,
        });

        await waitForCondition(() => Boolean(supC.client?.isDraining()), 3_000, 15);
        await new Promise((r) => setTimeout(r, 150));
        assert.equal(
          supC.client!.getPendingCompletionCount(),
          1,
          'Desktop must still hold pendingCompletion while CAS upload is gated',
        );
        releaseUpload.resolve();

        cliC = await cliCPromise;
        assert.equal(cliConnectedDuringPending, false, 'CLI must not connect before Desktop pendingCompletions flush');
        assert.ok(
          completedTurns.includes('turn-handoff-pending-flush'),
          'Desktop pendingCompletion must be delivered before handoff',
        );
        assert.equal(wss.getTurnLease('turn-handoff-pending-flush')?.state, 'completed');
      } finally {
        gateCasUploads = false;
        releaseUpload.resolve();
        if (cliC) await cliC.stop('test_done').catch(() => {});
        await supC.close('test_done').catch(() => {});
      }
    } finally {
      await wss.close().catch(() => {});
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('Desktop shutdown drain deadline hierarchy alignment', () => {
  it('aligns outer desktop-runtime > ipc-transport watchdog >= wss stop-accepting + flush + safety margin', () => {
    const wssBudgetTotalMs = DEFAULT_WSS_DRAIN_HEARTBEAT_MAX_MS + DEFAULT_WSS_DRAIN_GRACE_MS;

    assert.equal(SIDECAR_SHUTDOWN_WSS_STOP_ACCEPTING_MAX_MS, DEFAULT_WSS_DRAIN_HEARTBEAT_MAX_MS);
    assert.equal(SIDECAR_SHUTDOWN_WSS_FLUSH_GRACE_MS, DEFAULT_WSS_DRAIN_GRACE_MS);
    assert.ok(SIDECAR_SHUTDOWN_SAFETY_MARGIN_MS >= 500, 'safety margin must cover socket and host close');
    assert.equal(
      SIDECAR_SHUTDOWN_FORCE_EXIT_MS,
      wssBudgetTotalMs + SIDECAR_SHUTDOWN_SAFETY_MARGIN_MS,
    );
    assert.ok(
      SIDECAR_SHUTDOWN_FORCE_EXIT_MS > wssBudgetTotalMs,
      `outer sidecar force-exit (${SIDECAR_SHUTDOWN_FORCE_EXIT_MS}ms) must strictly exceed inner WSS drain (${wssBudgetTotalMs}ms)`,
    );

    // Verify desktop-runtime.mjs outer worker supervision race strictly exceeds ipc-transport's watchdog.
    const runtimeSrc = fs.readFileSync(
      new URL('../src/desktop-runtime.mjs', import.meta.url),
      'utf8',
    );
    const match = runtimeSrc.match(/const DESKTOP_RUNTIME_SHUTDOWN_DRAIN_MS = ([0-9_]+);/);
    assert.ok(match, 'desktop-runtime.mjs must declare DESKTOP_RUNTIME_SHUTDOWN_DRAIN_MS');
    const desktopRuntimeDrainMs = Number(match[1]!.replaceAll('_', ''));
    assert.ok(
      desktopRuntimeDrainMs > SIDECAR_SHUTDOWN_FORCE_EXIT_MS,
      `desktop-runtime outer drain (${desktopRuntimeDrainMs}ms) must strictly exceed sidecar watchdog (${SIDECAR_SHUTDOWN_FORCE_EXIT_MS}ms)`,
    );
  });

  it('runSidecarShutdown forwards remaining drain budget, lets active uploads finish, exits idle in <50ms, and enforces hard-exit on hang', async () => {
    // 1. Idle fast-exit (<50ms when 0 in-flight turns)
    const exitCodes: number[] = [];
    let passedBudget: number | undefined;
    const idleT0 = performance.now();
    const idleRes = await runSidecarShutdown({
      closeServer: async () => {},
      awaitWssSupervisorLoad: async () => {},
      closeWssSupervisor: async (_reason, opts) => {
        passedBudget = opts?.maxDrainBudgetMs;
      },
      closeHost: async () => {},
      onExit: (code) => exitCodes.push(code),
    });
    const idleElapsedMs = performance.now() - idleT0;
    assert.equal(idleRes.forced, false);
    assert.deepEqual(exitCodes, [0]);
    assert.ok(idleElapsedMs < 50, `idle shutdown must finish in <50ms, took ${idleElapsedMs.toFixed(1)}ms`);
    assert.ok(
      passedBudget !== undefined && passedBudget >= 3_900 && passedBudget <= 4_000,
      `expected remaining WSS drain budget ~4000ms, got ${passedBudget}`,
    );

    // 2. Active drain spanning stop-accepting + flush completes without triggering premature hard-exit
    const activeExits: number[] = [];
    let uploadCompleted = false;
    const activeForceExitMs = resolveSidecarShutdownForceExitMs({
      stopAcceptingMs: 120,
      inFlightFlushMs: 220,
      safetyMarginMs: 100,
    });
    assert.equal(activeForceExitMs, 440);
    const activeRes = await runSidecarShutdown({
      forceExitMs: activeForceExitMs,
      safetyMarginMs: 100,
      closeServer: async () => {
        await new Promise((r) => setTimeout(r, 20));
      },
      closeWssSupervisor: async (_reason, opts) => {
        assert.ok(
          opts?.maxDrainBudgetMs !== undefined && opts.maxDrainBudgetMs >= 260 && opts.maxDrainBudgetMs <= 340,
          `expected forwarded remaining budget ~320ms, got ${opts?.maxDrainBudgetMs}`,
        );
        // Simulate 80ms stop-accepting heartbeat + 160ms in-flight upload (total 240ms < 320ms remaining)
        await new Promise((r) => setTimeout(r, 240));
        uploadCompleted = true;
      },
      closeHost: async () => {},
      onExit: (code) => activeExits.push(code),
    });
    assert.equal(uploadCompleted, true, 'in-flight completion upload must finish before outer exit');
    assert.equal(activeRes.forced, false);
    assert.deepEqual(activeExits, [0]);

    // 3. Hung teardown triggers hard-exit watchdog cleanly at forceExitMs
    const hungExits: number[] = [];
    const hungT0 = performance.now();
    const releaseHung = createDeferred<void>();
    const hungPromise = runSidecarShutdown({
      forceExitMs: 80,
      safetyMarginMs: 20,
      closeWssSupervisor: async () => {
        await releaseHung.promise;
      },
      onExit: (code) => {
        hungExits.push(code);
        releaseHung.resolve();
      },
    });
    const hungRes = await hungPromise;
    const hungElapsedMs = performance.now() - hungT0;
    assert.equal(hungRes.forced, true);
    assert.deepEqual(hungExits, [0]);
    assert.ok(hungElapsedMs >= 65 && hungElapsedMs < 500, `expected ~80ms watchdog, got ${hungElapsedMs.toFixed(1)}ms`);
  });

  it('DesktopNodeWssSupervisor.close() honors maxDrainBudgetMs on hung turns while exiting idle immediately (<50ms)', async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-sup-budget-'));
    const token = 'tok-desktop-sup-budget';
    const wss = new ControlPlaneWssServer({
      authenticate: createTokenAuthenticator({ 'desk-budget-1': token }),
    });
    const addr = await wss.listen();
    const wsUrl = `ws://127.0.0.1:${addr.port}/ws/node`;
    const cleanup = testCleanup(t);
    cleanup.defer(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 }));
    cleanup.defer(() => wss.close());

    // 1. Idle fast-exit (<50ms)
    const idleSup = new DesktopNodeWssSupervisor({
      dataDir: path.join(tmp, 'idle'),
      homeDir: tmp,
      env: { HOME: tmp, PATH: '' },
      nodeId: 'desk-budget-1',
      url: wsUrl,
      authToken: token,
      drainGraceMs: 3_000,
      onTurn: async () => ({ outcome: 'ok' }),
    });
    cleanup.defer(() => idleSup.close());
    await idleSup.waitUntilConnected(4_000);
    const idleT0 = performance.now();
    await idleSup.close('sidecar_shutdown', { maxDrainBudgetMs: 4_000 });
    const idleMs = performance.now() - idleT0;
    assert.ok(idleMs < 150, `idle supervisor close must be fast, took ${idleMs.toFixed(1)}ms`);

    // 2. Explicit tighter maxDrainBudgetMs caps a 3_000ms default drainGraceMs cleanly
    let hungStarted = false;
    const boundedSup = new DesktopNodeWssSupervisor({
      dataDir: path.join(tmp, 'bounded'),
      homeDir: tmp,
      env: { HOME: tmp, PATH: '' },
      nodeId: 'desk-budget-1',
      url: wsUrl,
      authToken: token,
      drainGraceMs: 3_000,
      onTurn: async (_turn, signal) => {
        hungStarted = true;
        await new Promise<void>((resolve) => {
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
        return { outcome: 'cancelled', error: 'aborted' };
      },
    });
    cleanup.defer(() => boundedSup.close());
    await boundedSup.waitUntilConnected(4_000);
    assert.equal(
      wss.dispatchTurn({
        nodeId: 'desk-budget-1',
        turnId: 'turn-budget-cap',
        agentType: 'default',
        actionScope: 'verify maxDrainBudgetMs caps inner close deadline',
      }).ok,
      true,
    );
    await waitForCondition(() => hungStarted, 2_000, 15);
    const capT0 = performance.now();
    await boundedSup.close('sidecar_shutdown', { maxDrainBudgetMs: 180 });
    const capMs = performance.now() - capT0;
    assert.ok(capMs >= 140 && capMs < 800, `expected close capped around 180ms (not 3000ms), got ${capMs.toFixed(1)}ms`);
  });
});

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  createKernelSocketNotifier,
  prepareWorkerProxySandboxPolicy,
  sanitizeSandboxChildEnv,
} from '../../execd/src/index.ts';
import { verifyDelegateDispatchAuthority } from '../../execd/src/delegate/dispatch-guard.ts';
import { startGateway, UnixKernelBridge } from '../../gateway/src/index.ts';
import { KernelClient, KernelServer, openKernelDb } from '../../kernel/src/index.ts';
import { LazyKernelUdsRpcClient } from '../../node/src/index.ts';
import {
  probeKernelSocket as probePlatformKernelSocket,
  probeKernelSocketCached,
  queryKernelDiagnostics,
  readKernelIpcAuthTokenFile,
  removeKernelIpcAuthTokenFile,
  resolveKernelIpcAuthTokenPath,
  scrubLiveLeafEnv,
  writeKernelIpcAuthTokenFile,
} from '../../platform/src/index.ts';
import {
  BoundaryClient,
  isSensitiveHostDaemonEnvKey,
  startRunnerCtxProxy,
} from '../../runner/src/index.ts';
import {
  resolveStackKernelAuthToken,
  shouldAutoProvisionKernelAuthToken,
} from '../src/config.ts';
import { probeKernelSocket } from '../src/local-runtime-state.ts';
import { startLeafStack } from '../src/up.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const BIN_LEAF = path.join(REPO_ROOT, 'packages', 'cli', 'bin', 'leaf.mjs');

function makeTmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('Kernel IPC auth token integration across internal clients, capability proxy, and env stripping', () => {
  it('allows authenticated internal clients and WorkerCapabilityProxy while rejecting direct unauthenticated worker access', async () => {
    const tmp = makeTmpDir('leaf-ipc-auth-int-');
    const dbPath = path.join(tmp, 'state.db');
    const socketPath = path.join(tmp, 'kernel.sock');
    const authToken = crypto.randomBytes(32).toString('hex');
    const hostEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: tmp,
      TMPDIR: tmp,
      LEAF_KERNEL_SOCK: socketPath,
      LEAF_KERNEL_AUTH_TOKEN: authToken,
    };

    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, {
      socketPath,
      authToken,
      groupCommitMs: 2,
      walCheckpointIntervalMs: 0,
      idleSweepIntervalMs: 0,
    });

    const boundaryClient = new BoundaryClient(socketPath, { env: hostEnv });
    const bridge = new UnixKernelBridge(socketPath, hostEnv);
    const udsClient = new LazyKernelUdsRpcClient(socketPath, 5_000, undefined, { env: hostEnv });
    const unauthedDirectClient = new KernelClient(socketPath, { authToken: null });
    let startedProxy: Awaited<ReturnType<typeof startRunnerCtxProxy>> | null = null;
    let workerProxyClient: KernelClient | null = null;

    try {
      await server.start();

      // 1. Seed root + worker actors via BoundaryClient (authenticated via env).
      await boundaryClient.connect();
      await boundaryClient.upsertActor({
        id: 'root',
        kind: 'root',
        name: 'Root',
        status: 'idle',
        workDir: tmp,
      });
      await boundaryClient.upsertActor({
        id: 'worker-1',
        kind: 'worker',
        name: 'Worker 1',
        parentId: 'root',
        status: 'running',
        workDir: tmp,
      });

      // 2. UnixKernelBridge (Gateway) and LazyKernelUdsRpcClient (Node) authenticate seamlessly.
      const bridgePing = await bridge.ping();
      assert.equal(bridgePing.pong, true);

      const nodeList = await udsClient.request<{ actors: Array<{ id: string }> }>({ op: 'actor.list' });
      assert.equal(nodeList.actors.length, 2);

      // 3. Background notifier authenticates via explicit token.
      const notifier = createKernelSocketNotifier(socketPath, authToken);
      const actorInfo = await notifier.getActor!('worker-1', socketPath);
      assert.equal(actorInfo?.id, 'worker-1');

      // 4. probeKernelSocket detects an authenticated kernel both with and without the token.
      assert.equal(await probeKernelSocket(socketPath, 2_000, { authToken }), true);
      assert.equal(await probeKernelSocket(socketPath, 2_000, { authToken: null }), true);

      // 5. RunnerCtxProxy injects upstreamAuthToken while stripping LEAF_KERNEL_AUTH_TOKEN & LEAF_KERNEL_SOCK from worker env.
      startedProxy = await startRunnerCtxProxy({
        kernelSockPath: socketPath,
        actorId: 'worker-1',
        actorKind: 'worker',
        parentId: 'root',
        baseRuntimeEnv: {
          LEAF_KERNEL_SOCK: socketPath,
          LEAF_KERNEL_AUTH_TOKEN: authToken,
          LEAF_ACTOR_ID: 'worker-1',
        },
        env: hostEnv,
      });
      assert.ok(startedProxy.proxySocketPath, 'capability proxy socket must be created');
      assert.equal(startedProxy.runtimeEnv.LEAF_KERNEL_AUTH_TOKEN, undefined);
      assert.equal(startedProxy.runtimeEnv.LEAF_KERNEL_SOCK, undefined);
      assert.equal(startedProxy.runtimeEnv.LEAF_CTX_PROXY_SOCK, startedProxy.proxySocketPath);

      // 6. Worker talking through WorkerCapabilityProxy succeeds on scoped ops without holding any kernel token.
      workerProxyClient = new KernelClient(startedProxy.proxySocketPath, { authToken: null });
      await workerProxyClient.connect();
      const postViaProxy = await workerProxyClient.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'parent',
          senderId: 'worker-1',
          kind: 'message',
          payload: { text: 'scoped proxy report from worker-1' },
        },
      });
      assert.ok(postViaProxy.inboxSeq > 0);

      // Forged privilege escalation through capability proxy is still blocked by proxy allowlist.
      await assert.rejects(
        () => workerProxyClient!.request({ op: 'autopilot.set', autopilotUntil: Date.now() + 60_000 }),
        (err: unknown) => {
          const e = err as { code?: string } | null;
          assert.equal(e?.code, 'PERMISSION_DENIED');
          return true;
        },
      );

      // 7. Direct unauthenticated requests from a rogue worker to the main KernelServer socket fail with UNAUTHORIZED.
      await unauthedDirectClient.connect();
      for (const req of [
        { op: 'actor.list' } as const,
        { op: 'autopilot.set', autopilotUntil: Date.now() + 60_000 } as const,
        {
          op: 'inbox.post',
          message: {
            targetActorId: 'root',
            senderId: 'worker-1',
            kind: 'message',
            payload: { text: 'direct socket bypass attempt' },
          },
        } as const,
      ]) {
        await assert.rejects(
          () => unauthedDirectClient.request(req as never),
          (err: unknown) => {
            const e = err as { code?: string; kernelRejected?: boolean } | null;
            assert.equal(e?.code, 'UNAUTHORIZED');
            assert.equal(e?.kernelRejected, true);
            return true;
          },
        );
      }

      // Only the single legitimate proxy message should be in root's inbox.
      const inboxRows = db.raw
        .prepare(`SELECT payload FROM inbox WHERE target_actor_id = 'root'`)
        .all() as Array<{ payload: string }>;
      assert.equal(inboxRows.length, 1);
      assert.match(inboxRows[0]!.payload, /scoped proxy report from worker-1/);

      // 8. Platform probeKernelSocket / probeKernelSocketCached + Gateway GET /healthz authenticate and isolate cache keys.
      assert.equal(await probePlatformKernelSocket(socketPath, { timeoutMs: 2_000, authToken: null }), 'unresponsive');
      assert.equal(await probePlatformKernelSocket(socketPath, { timeoutMs: 2_000, authToken }), 'connected');

      const unauthedCached = await probeKernelSocketCached(socketPath, {
        timeoutMs: 2_000,
        ttlMs: 500,
        env: {},
      });
      assert.equal(unauthedCached.ok, false);
      assert.equal(unauthedCached.healthy, false);
      assert.equal(unauthedCached.outcome, 'unresponsive');

      // Immediately probing with the valid token within the 500ms TTL must NOT hit the unauthenticated cache entry.
      const authedCached = await probeKernelSocketCached(socketPath, {
        timeoutMs: 2_000,
        ttlMs: 500,
        env: hostEnv,
      });
      assert.equal(authedCached.ok, true);
      assert.equal(authedCached.healthy, true);
      assert.equal(authedCached.outcome, 'connected');

      const tracesDir = path.join(tmp, 'traces');
      fs.mkdirSync(tracesDir, { recursive: true });
      const gw = await startGateway({
        host: '127.0.0.1',
        port: 0,
        stateDbPath: dbPath,
        tracesDir,
        socketPath,
        requireAuth: false,
        env: hostEnv,
      });
      try {
        const healthzRes = await fetch(`${gw.address().url}/healthz`);
        assert.equal(healthzRes.status, 200);
        const healthzBody = (await healthzRes.json()) as { ok: boolean; status: string };
        assert.equal(healthzBody.ok, true);
        assert.equal(healthzBody.status, 'ok');
      } finally {
        await gw.close().catch(() => {});
      }

      // 9. Execd verifyDelegateDispatchAuthority authenticates turn.verify_authority against authToken-enabled KernelServer.
      await boundaryClient.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'worker-1',
          senderId: 'root',
          kind: 'message',
          payload: { text: 'trigger turn lease' },
        },
      });
      const acquired = await boundaryClient.request<{
        ok: boolean;
        leaseEpoch: number;
        leaseExpiresAt: number;
      }>({
        op: 'turn.acquire',
        actorId: 'worker-1',
        turnId: 'turn-auth-verify-1',
        leaseTtlMs: 60_000,
      });
      assert.equal(acquired.ok, true);
      assert.ok(acquired.leaseEpoch > 0);

      const unauthedVerify = await verifyDelegateDispatchAuthority({
        actorId: 'worker-1',
        guard: {
          kernelSockPath: socketPath,
          turnId: 'turn-auth-verify-1',
          leaseEpoch: acquired.leaseEpoch,
        },
        authToken: null,
      });
      assert.deepEqual(unauthedVerify, { ok: false, reason: 'turn_not_owned' });

      const authedVerify = await verifyDelegateDispatchAuthority({
        actorId: 'worker-1',
        guard: {
          kernelSockPath: socketPath,
          turnId: 'turn-auth-verify-1',
          leaseEpoch: acquired.leaseEpoch,
        },
        env: hostEnv,
      });
      assert.deepEqual(authedVerify, { ok: true, leaseExpiresAt: acquired.leaseExpiresAt });

      // 10. queryKernelDiagnostics authenticates both metrics and node.list against authToken-enabled KernelServer.
      const unauthedDiag = await queryKernelDiagnostics(socketPath, 2_000, { authToken: null });
      assert.equal(unauthedDiag.available, false);

      const authedDiag = await queryKernelDiagnostics(socketPath, 2_000, { env: hostEnv });
      assert.equal(authedDiag.available, true);
      assert.ok(authedDiag.metrics && typeof authedDiag.metrics === 'object');
      assert.ok(Array.isArray(authedDiag.nodes));
    } finally {
      await Promise.all([
        workerProxyClient?.close().catch(() => {}),
        startedProxy?.close().catch(() => {}),
        unauthedDirectClient.close().catch(() => {}),
        udsClient.close().catch(() => {}),
        bridge.close().catch(() => {}),
        boundaryClient.close().catch(() => {}),
      ]);
      await server.close().catch(() => {});
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('strips LEAF_KERNEL_AUTH_TOKEN from worker sandbox env and auto-provisions only where OS socket isolation is absent', async () => {
    const token = 'secret-kernel-ipc-token-value';
    assert.equal(isSensitiveHostDaemonEnvKey('LEAF_KERNEL_AUTH_TOKEN'), true);

    const sanitized = sanitizeSandboxChildEnv(
      {
        PATH: '/usr/bin',
        LEAF_KERNEL_AUTH_TOKEN: token,
        LEAF_EXECD_AUTH_TOKEN: 'execd-secret',
        SAFE_VAR: 'keep-me',
      },
      {
        LEAF_KERNEL_AUTH_TOKEN: token,
        EXTRA_SAFE: 'yes',
      },
    );
    assert.equal(sanitized.LEAF_KERNEL_AUTH_TOKEN, undefined);
    assert.equal(sanitized.LEAF_EXECD_AUTH_TOKEN, undefined);
    assert.equal(sanitized.SAFE_VAR, 'keep-me');
    assert.equal(sanitized.EXTRA_SAFE, 'yes');

    // Execd worker proxy policy strips LEAF_KERNEL_AUTH_TOKEN from guest childEnv while forwarding upstreamAuthToken.
    const tmp = makeTmpDir('leaf-ipc-policy-');
    const kernelSock = path.join(tmp, 'kernel.sock');
    const prepared = await prepareWorkerProxySandboxPolicy(
      {
        actorId: 'worker-env-test',
        actorKind: 'worker',
        worktreeRoot: tmp,
        cwd: tmp,
        writeScope: ['.'],
        sandboxPolicy: {
          worktreeRoot: tmp,
          allowRead: [tmp],
          allowWrite: [tmp],
          denyRead: [],
          denyWrite: [],
        },
        env: {
          PATH: '/usr/bin',
          LEAF_KERNEL_SOCK: kernelSock,
          LEAF_KERNEL_AUTH_TOKEN: token,
          LEAF_ACTOR_ID: 'worker-env-test',
        },
      },
      tmp,
      {
        pathEnv: {
          PATH: '/usr/bin',
          TMPDIR: tmp,
          LEAF_KERNEL_SOCK: kernelSock,
          LEAF_KERNEL_AUTH_TOKEN: token,
        },
      },
    );
    try {
      assert.equal(prepared.childEnv.LEAF_KERNEL_AUTH_TOKEN, undefined);
      assert.equal(prepared.childEnv.LEAF_KERNEL_SOCK, undefined);
      assert.ok(prepared.childEnv.LEAF_CTX_PROXY_SOCK);
    } finally {
      await prepared.ctxProxy?.close().catch(() => {});
      fs.rmSync(tmp, { recursive: true, force: true });
    }

    // Auto-provisioning matrix:
    // 1. Bare-host Linux local/strict without explicit token -> null (preserves host terminal `ctx` & OS UID isolation).
    assert.equal(
      shouldAutoProvisionKernelAuthToken({ sandboxMode: 'local', socketPath: '/tmp/leaf/kernel.sock' }, {}, 'linux'),
      false,
    );
    assert.equal(
      resolveStackKernelAuthToken({ sandboxMode: 'local', socketPath: '/tmp/leaf/kernel.sock' }, {}, 'linux'),
      null,
    );
    assert.equal(
      shouldAutoProvisionKernelAuthToken({ sandboxMode: 'strict', socketPath: '/tmp/leaf/kernel.sock' }, {}, 'linux'),
      false,
    );

    // 2. Docker/container, lightweight sandbox, Windows platform, or Windows named pipe -> auto-provisioned 64-hex token.
    assert.equal(
      shouldAutoProvisionKernelAuthToken({ sandboxMode: 'lightweight', socketPath: '/tmp/leaf/kernel.sock' }, {}, 'linux'),
      true,
    );
    assert.equal(
      shouldAutoProvisionKernelAuthToken(
        { sandboxMode: 'local', socketPath: '/tmp/leaf/kernel.sock' },
        { LEAF_CONTAINER_ISOLATED: '1' },
        'linux',
      ),
      true,
    );
    assert.equal(
      shouldAutoProvisionKernelAuthToken({ sandboxMode: 'local', socketPath: '/tmp/leaf/kernel.sock' }, {}, 'win32'),
      true,
    );
    assert.equal(
      shouldAutoProvisionKernelAuthToken(
        { sandboxMode: 'local', socketPath: '\\\\.\\pipe\\leaf-kernel-test' },
        {},
        'linux',
      ),
      true,
    );

    const autoToken = resolveStackKernelAuthToken(
      { sandboxMode: 'lightweight', socketPath: '/tmp/leaf/kernel.sock' },
      {},
      'linux',
    );
    assert.ok(autoToken && /^[0-9a-f]{64}$/.test(autoToken), 'auto-provisioned token must be 256-bit hex');

    // 3. Explicit LEAF_KERNEL_AUTH_TOKEN is always honored on every platform/mode.
    assert.equal(
      resolveStackKernelAuthToken(
        { sandboxMode: 'local', socketPath: '/tmp/leaf/kernel.sock' },
        { LEAF_KERNEL_AUTH_TOKEN: 'explicit-operator-token' },
        'linux',
      ),
      'explicit-operator-token',
    );
  });

  it('persists auto-provisioned container-isolated IPC token as 0600, lets sibling `leaf policy get/set` authenticate, and cleans up on shutdown', { timeout: 45_000 }, async (t) => {
    const tmp = makeTmpDir('leaf-container-ipc-token-');
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    // Unit checks for strict file permissions and token-guarded removal
    const unitDir = path.join(tmp, 'unit-token-dir');
    const tokenPath = writeKernelIpcAuthTokenFile(unitDir, 'tok-alpha-1234');
    assert.equal(tokenPath, resolveKernelIpcAuthTokenPath(unitDir));
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(tokenPath).mode & 0o777, 0o600);
    }
    assert.equal(readKernelIpcAuthTokenFile(unitDir), 'tok-alpha-1234');
    assert.equal(removeKernelIpcAuthTokenFile(unitDir, 'different-token'), false);
    assert.equal(fs.existsSync(tokenPath), true);
    if (process.platform !== 'win32') {
      fs.chmodSync(tokenPath, 0o644);
      assert.equal(readKernelIpcAuthTokenFile(unitDir), null, 'must fail closed on insecure 0644 token file');
      fs.chmodSync(tokenPath, 0o600);
    }
    assert.equal(removeKernelIpcAuthTokenFile(unitDir, 'tok-alpha-1234'), true);
    assert.equal(fs.existsSync(tokenPath), false);

    // End-to-end multi-process container-isolated stack (matches Dockerfile env)
    const homeDir = path.join(tmp, 'home');
    const dataDir = path.join(tmp, 'data');
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });
    const containerEnv: NodeJS.ProcessEnv = {
      ...scrubLiveLeafEnv({
        PATH: process.env.PATH ?? '',
        HOME: homeDir,
        TMPDIR: tmp,
      }),
      LEAF_CONTAINER_ISOLATED: '1',
      LEAF_SANDBOX_MODE: 'lightweight',
      LEAF_AUTH_PASSPHRASE: 'container-ipc-test-passphrase-2026',
      LEAF_CONSOLE_DIST_DIR: 'none',
      LEAF_SKIP_SHELL_ENV_HYDRATION: '1',
      LEAF_TEST_FAST_SQLITE: '1',
    };

    const stack = await startLeafStack(
      {
        mode: 'server',
        processModel: 'multi',
        sandboxMode: 'lightweight',
        dataDir,
        gatewayHost: '127.0.0.1',
        gatewayPort: 0,
        runnerCount: 0,
      },
      containerEnv,
    );
    const liveTokenPath = resolveKernelIpcAuthTokenPath(dataDir);
    try {
      assert.equal(fs.existsSync(liveTokenPath), true, 'auto-provisioned kernel IPC token file must exist while running');
      if (process.platform !== 'win32') {
        assert.equal(fs.statSync(liveTokenPath).mode & 0o777, 0o600);
      }

      // Sibling CLI process without LEAF_KERNEL_AUTH_TOKEN in shell env must succeed
      const siblingEnv: NodeJS.ProcessEnv = {
        ...scrubLiveLeafEnv({
          PATH: process.env.PATH ?? '',
          HOME: homeDir,
          TMPDIR: tmp,
        }),
        LEAF_DATA_DIR: dataDir,
        LEAF_CONTAINER_ISOLATED: '1',
        LEAF_SKIP_SHELL_ENV_HYDRATION: '1',
      };
      const getRes = spawnSync(process.execPath, [BIN_LEAF, 'policy', 'get', '--json', '--data-dir', dataDir], {
        env: siblingEnv,
        encoding: 'utf8',
      });
      assert.equal(getRes.status, 0, `leaf policy get failed: stderr=${getRes.stderr}\nstdout=${getRes.stdout}`);
      const snap = JSON.parse(getRes.stdout) as { revision: number; policy: Record<string, unknown> };
      assert.equal(typeof snap.revision, 'number');

      const setRes = spawnSync(
        process.execPath,
        [BIN_LEAF, 'policy', 'set', 'runtimePolicy.nodeDispatch.mode', '"canary"', '--json', '--data-dir', dataDir],
        { env: siblingEnv, encoding: 'utf8' },
      );
      assert.equal(setRes.status, 0, `leaf policy set failed: stderr=${setRes.stderr}\nstdout=${setRes.stdout}`);
    } finally {
      await stack.stop('TEST_CLEANUP');
    }
    assert.equal(fs.existsSync(liveTokenPath), false, 'kernel IPC token file must be cleaned up on stack shutdown');
  });
});

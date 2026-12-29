import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { runCtxMain } from '../../cli/src/ctx/index.ts';
import { cleanCtxTestEnv } from '../../cli/test/helpers/clean-ctx-env.ts';
import {
  createExecdClient,
  DREAM_PIN_CAPABILITY,
  resolveTrustedPreconfiguredProxySocket,
  type BackgroundTaskSnapshot,
  type ExecdBgExtendParams,
  type ExecdBgKillParams,
  type ExecdBgListParams,
  type ExecdBgStatusParams,
  type ExecdClient,
} from '../../execd/src/index.ts';
import {
  PLATFORM_ALLOWED_KERNEL_OPS,
  ROOT_ALLOWED_KERNEL_OPS,
  WORKER_ALLOWED_KERNEL_OPS,
  sanitizeWorkerKernelRequest,
} from '../../execd/src/capability/ctx-proxy-policy.ts';
import { KernelClient, verifyRootToken } from '../../kernel/src/index.ts';
import { POSIX_SUN_PATH_MAX_DARWIN, POSIX_SUN_PATH_MAX_LINUX } from '../../platform/src/index.ts';
import { startRunnerCtxProxy } from '../src/runner-ctx-proxy.ts';
import { createTestExecdDaemon } from './helpers/execd.ts';
import { createKernelWithClient } from './helpers/kernel.ts';
import { makeTmpDir, withTmpDir } from './helpers/tmp.ts';

function sendProxyRpc(sockPath: string, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const conn = net.createConnection(sockPath);
    let buf = '';
    conn.once('error', reject);
    conn.once('connect', () => conn.write(`${JSON.stringify(payload)}\n`));
    conn.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl !== -1) {
        conn.destroy();
        resolve(JSON.parse(buf.slice(0, nl)) as Record<string, unknown>);
      }
    });
  });
}

function startMockExecd(sockPath: string, authToken: string): Promise<net.Server> {
  const srv = net.createServer((sock) => {
    let buf = '';
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl === -1) return;
      const req = JSON.parse(buf.slice(0, nl)) as { id?: string; token?: string };
      const id = req.id ?? 'unknown';
      const resp =
        req.token !== authToken
          ? { id, ok: false, error: { code: 'UNAUTHORIZED', message: 'Invalid or missing execd auth token' } }
          : { id, ok: true, result: { ok: true, pid: 8888, uid: 1002, gid: 1002, uptimeMs: 55_555 } };
      sock.end(`${JSON.stringify(resp)}\n`);
    });
  });
  return new Promise((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(sockPath, () => resolve(srv));
  });
}

function startMockGateway(expectedToken: string): Promise<{ server: http.Server; port: number }> {
  const server = http.createServer((req, res) => {
    if (req.url !== '/api/diagnostics') {
      res.writeHead(404);
      res.end();
      return;
    }
    if (req.headers.authorization !== `Bearer ${expectedToken}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      ok: true,
      ts: Date.now(),
      gateway: {
        pid: 9999, uptimeSec: 42, startedAt: Date.now() - 42_000,
        memory: { rssBytes: 1024 * 1024, heapUsedBytes: 512 * 1024, heapTotalBytes: 1024 * 1024 },
        cache: { entries: 1, syncFrameEntries: 1, syncSubscribers: 0, feedSubscribers: 0 },
        slowRequestThresholdMs: 200, recentSlowRequests: [],
      },
      kernel: { available: true, latencyMs: 1, metrics: null },
      execd: { configured: false, available: false, socketPath: null },
      runner: {
        activeTurns: 0, activeTurnActors: [], draining: false, quarantinedActors: 0,
        providerCircuitOpen: false, providerFailuresInWindow: 0, haltedEngines: [],
        nodes: [], nodesSummary: null, actors: { total: 3, running: 0, idle: 3, exited: 0 },
      },
    }));
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve({ server, port: (server.address() as { port: number }).port }));
  });
}

describe('RunnerCtxProxy: parentKind propagation & Dream worker DB fallback', () => {
  it('propagates explicit parentKind and falls back to state.db actor kind for root vs project Dream workers', async () => {
    const env = await createKernelWithClient('leaf-proxy-parentkind-', { sandboxMode: 'local' });
    const proxyDir = path.join(env.dir, 'proxies');
    fs.mkdirSync(proxyDir, { recursive: true });
    try {
      await env.kClient.request({ op: 'actor.upsert', actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle' } });
      env.db.raw
        .prepare(`INSERT INTO actors (id, kind, name, parent_id, project_id, status, updated_at) VALUES (?, 'worker', ?, ?, ?, 'idle', ?)`)
        .run('agent208', 'Proj', 'agent1', 'agent208', Date.now());
      for (const [id, name, parentId, projectId] of [
        ['dream-agent1-c4', 'DreamRoot', 'agent1', undefined],
        ['dream-proj-c4', 'DreamProj', 'agent208', 'agent208'],
      ] as const) {
        await env.kClient.request({
          op: 'actor.upsert',
          actor: { id, kind: 'worker', name, parentId, ...(projectId ? { projectId } : {}), status: 'idle' },
        });
        await env.kClient.request({
          op: 'inbox.post',
          message: { targetActorId: id, senderId: parentId, kind: 'dream', payload: { dream: true, sourceActorId: parentId } },
        });
      }

      const common = {
        kernelSockPath: env.sockPath,
        actorKind: 'worker' as const,
        isDreamWorker: true,
        capabilities: [DREAM_PIN_CAPABILITY],
        env: { LEAF_CTX_PROXY_DIR: proxyDir },
      };
      const autoRootDream = await startRunnerCtxProxy({ ...common, actorId: 'dream-agent1-c4', parentId: 'agent1', baseRuntimeEnv: { LEAF_STATE_DB: env.dbPath } });
      const autoProjDream = await startRunnerCtxProxy({ ...common, actorId: 'dream-proj-c4', parentId: 'agent208', projectId: 'agent208', baseRuntimeEnv: { LEAF_STATE_DB: env.dbPath } });
      const explicitRootDream = await startRunnerCtxProxy({ ...common, actorId: 'dream-agent1-c4', parentId: 'agent1', parentKind: 'root' });

      const rootDreamClient = new KernelClient(autoRootDream.proxySocketPath!);
      const projDreamClient = new KernelClient(autoProjDream.proxySocketPath!);
      await rootDreamClient.connect();
      await projDreamClient.connect();

      try {
        assert.equal(autoRootDream.proxy?.identity.parentKind, 'root');
        assert.equal(autoProjDream.proxy?.identity.parentKind, 'worker');
        assert.equal(explicitRootDream.proxy?.identity.parentKind, 'root');

        const pinned = await rootDreamClient.request<{ id: string; scope: string }>({
          op: 'note.create',
          note: { id: 'note-runner-root-dream', content: 'Runner root dream rule', systemPin: true, scope: '{"roles":["project","root"]}' },
        });
        assert.equal(pinned.scope, '[{"roles":["project","root"]}]');

        await assert.rejects(
          () => projDreamClient.request({ op: 'note.create', note: { content: 'Project dream wildcard attempt', systemPin: true, scope: '{"roles":["project"]}' } }),
          (err: unknown) => err instanceof Error && (err as { code?: string }).code === 'PERMISSION_DENIED',
        );
      } finally {
        await rootDreamClient.close();
        await projDreamClient.close();
        await autoRootDream.close();
        await autoProjDream.close();
        await explicitRootDream.close();
      }
    } finally {
      await env.cleanup();
    }
  });
});

describe('RunnerCtxProxy: POSIX sun_path enforcement under long TMPDIR / LEAF_CTX_PROXY_DIR', () => {
  it('binds a live 0710/0660 RunnerCtxProxy with zero EINVAL under long nested Linux sandbox TMPDIR', async (t) => {
    if (process.platform === 'win32') return t.skip('[PLATFORM_ONLY] POSIX UNIX socket sun_path test skipped on win32');
    const env = await createKernelWithClient('leaf-proxy-sunpath-');
    try {
      const longSandboxTmp = path.join(env.dir, 'leaf-workers', 'worker-del-sim-2ff5b061', 'nested-sandbox-dir');
      await fsp.mkdir(longSandboxTmp, { recursive: true });
      assert.ok(Buffer.byteLength(longSandboxTmp, 'utf8') >= 65);

      await env.kClient.request({ op: 'actor.upsert', actor: { id: 'root', kind: 'root', name: 'Root', status: 'idle', workDir: env.dir } });
      await env.kClient.request({ op: 'actor.upsert', actor: { id: 'del-sim-sandbox', kind: 'worker', name: 'SandboxWorker', parentId: 'root', status: 'running', workDir: env.dir } });

      const started = await startRunnerCtxProxy({
        kernelSockPath: env.sockPath,
        actorId: 'del-sim-sandbox',
        actorKind: 'worker',
        parentId: 'root',
        env: { TMPDIR: longSandboxTmp },
      });
      try {
        assert.ok(started.proxySocketPath, 'expected live proxySocketPath');
        const maxBytes = process.platform === 'darwin' ? POSIX_SUN_PATH_MAX_DARWIN : POSIX_SUN_PATH_MAX_LINUX;
        assert.ok(Buffer.byteLength(started.proxySocketPath!, 'utf8') <= maxBytes);
        assert.equal(fs.lstatSync(started.proxySocketPath!).isSocket(), true);
        assert.equal(fs.statSync(path.dirname(started.proxySocketPath!)).mode & 0o777, 0o710);
        assert.equal(
          resolveTrustedPreconfiguredProxySocket(started.proxySocketPath!, { env: { TMPDIR: longSandboxTmp }, forbiddenPaths: [env.sockPath] }),
          path.join(fs.realpathSync(path.dirname(started.proxySocketPath!)), path.basename(started.proxySocketPath!)),
        );

        const proxyClient = new KernelClient(started.proxySocketPath!);
        await proxyClient.connect();
        try {
          const postRes = await proxyClient.request({
            op: 'inbox.post',
            message: { targetActorId: 'root', senderId: 'spoofed', kind: 'message', payload: { body: 'sunpath live ok' } },
          });
          assert.ok(postRes && typeof postRes === 'object');
        } finally {
          await proxyClient.close();
        }

        const rows = env.db.raw.prepare("SELECT sender_id, payload FROM inbox WHERE target_actor_id = 'root'").all() as Array<{ sender_id: string; payload: string }>;
        assert.equal(rows.length, 1);
        assert.equal(rows[0]!.sender_id, 'del-sim-sandbox');
        assert.match(rows[0]!.payload, /sunpath live ok/);
      } finally {
        const closedPath = started.proxySocketPath;
        await started.close();
        if (closedPath) assert.equal(fs.existsSync(closedPath), false, 'close() must unlink proxy socket');
      }
    } finally {
      await env.cleanup();
    }
  });

  it('falls back cleanly when explicit (absolute or relative) LEAF_CTX_PROXY_DIR exceeds sun_path budget', async (t) => {
    if (process.platform === 'win32') return t.skip('[PLATFORM_ONLY] POSIX UNIX socket sun_path test skipped on win32');
    await fsp.mkdir(os.tmpdir(), { recursive: true });
    await withTmpDir('leaf-proxy-expl-', async (baseTmp) => {
      const veryLongProxyDir = path.join(baseTmp, 'a'.repeat(30), 'b'.repeat(30), 'c'.repeat(30));
      await fsp.mkdir(veryLongProxyDir, { recursive: true });
      const kernelSock = path.join('/tmp', `leaf-proxy-k-${process.pid}-${Date.now()}.sock`);
      const fakeKernel = net.createServer();
      await new Promise<void>((resolve, reject) => {
        fakeKernel.once('error', reject);
        fakeKernel.listen(kernelSock, () => resolve());
      });
      try {
        const started = await startRunnerCtxProxy({
          kernelSockPath: kernelSock, actorId: 'worker-long-explicit', actorKind: 'worker',
          env: { LEAF_CTX_PROXY_DIR: veryLongProxyDir },
        });
        try {
          assert.ok(started.proxySocketPath);
          assert.ok(Buffer.byteLength(started.proxySocketPath!, 'utf8') <= POSIX_SUN_PATH_MAX_LINUX);
          assert.equal(fs.lstatSync(started.proxySocketPath!).isSocket(), true);
          assert.ok(resolveTrustedPreconfiguredProxySocket(started.proxySocketPath!, { expectedDir: veryLongProxyDir, forbiddenPaths: [kernelSock] }));
        } finally {
          await started.close();
        }

        const relLongDir = path.relative(process.cwd(), veryLongProxyDir);
        if (Buffer.byteLength(relLongDir, 'utf8') < Buffer.byteLength(veryLongProxyDir, 'utf8')) {
          const startedRel = await startRunnerCtxProxy({
            kernelSockPath: kernelSock, actorId: 'worker-rel-explicit', actorKind: 'worker',
            env: { LEAF_CTX_PROXY_DIR: relLongDir },
          });
          try {
            assert.ok(startedRel.proxySocketPath);
            assert.ok(Buffer.byteLength(startedRel.proxySocketPath!, 'utf8') <= POSIX_SUN_PATH_MAX_LINUX);
            assert.equal(fs.lstatSync(startedRel.proxySocketPath!).isSocket(), true);
          } finally {
            await startedRel.close();
          }
        }
      } finally {
        await new Promise<void>((resolve) => fakeKernel.close(() => resolve()));
        try { fs.unlinkSync(kernelSock); } catch { /* ignore */ }
      }
    });
  });
});

describe('RunnerCtxProxy: system.diagnostics allowlist & actorId pinning', () => {
  it('allows system.diagnostics for root with pinned actorId and denies workers and legacy project actors', () => {
    assert.equal(PLATFORM_ALLOWED_KERNEL_OPS.has('system.diagnostics'), true);
    assert.equal(ROOT_ALLOWED_KERNEL_OPS.has('system.diagnostics'), true);
    assert.equal(WORKER_ALLOWED_KERNEL_OPS.has('system.diagnostics'), false);

    for (const [req, identity, ops] of [
      [{ op: 'system.diagnostics', actorId: 'agent1' }, { actorId: 'worker-1', actorKind: 'worker' as const, parentId: 'proj-alpha' }, WORKER_ALLOWED_KERNEL_OPS],
      [{ op: 'system.diagnostics' }, { actorId: 'proj-alpha', actorKind: 'project' as const, parentId: 'agent1' }, PLATFORM_ALLOWED_KERNEL_OPS],
    ] as const) {
      const denied = sanitizeWorkerKernelRequest(req, identity, ops);
      assert.equal(denied.ok, false);
      if (!denied.ok) {
        assert.equal(denied.code, 'PERMISSION_DENIED');
        assert.equal(denied.reason, 'op_not_allowlisted');
      }
    }

    for (const req of [{ op: 'system.diagnostics' }, { op: 'system.diagnostics', actorId: 'other-actor' }]) {
      const ok = sanitizeWorkerKernelRequest(req, { actorId: 'agent1', actorKind: 'root', parentId: null }, ROOT_ALLOWED_KERNEL_OPS);
      assert.equal(ok.ok, true);
      if (ok.ok) assert.equal(ok.sanitized.actorId, 'agent1');
    }
  });

  it('routes root ctx status --diag through startRunnerCtxProxy (LEAF_KERNEL_SOCK stripped) while rejecting legacy project & workers', async () => {
    const gwToken = 'proxy-gw-secret-token';
    const execdToken = 'proxy-execd-secret-token';
    const gw = await startMockGateway(gwToken);
    const dir = makeTmpDir('leaf-proxy-diag-');
    const execdSock = path.join(dir, 'execd.sock');
    const proxyDir = path.join(dir, 'proxies');
    fs.mkdirSync(proxyDir, { recursive: true, mode: 0o710 });
    const execdSrv = await startMockExecd(execdSock, execdToken);

    const env = await createKernelWithClient('leaf-proxy-diag-k-', {
      sandboxMode: 'local',
      execdSockPath: execdSock,
      execdAuthToken: execdToken,
      env: {
        ...process.env,
        LEAF_GATEWAY_BASE_URL: `http://127.0.0.1:${gw.port}`,
        LEAF_GATEWAY_TOKEN: gwToken,
        LEAF_EXECD_SOCK: execdSock,
        LEAF_EXECD_AUTH_TOKEN: execdToken,
      },
    });

    try {
      await env.kClient.request({ op: 'actor.upsert', actor: { id: 'agent1', kind: 'root', name: 'Root' } });
      env.db.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, parent_id, project_id, status, budget_cents, spent_cents, updated_at)
           VALUES ('proj-alpha', 'worker', 'Alpha', 'agent1', 'proj-alpha', 'closed', -1, 0, ?)`,
        )
        .run(Date.now());
      await env.kClient.request({ op: 'actor.upsert', actor: { id: 'worker-1', kind: 'worker', name: 'Worker', parentId: 'agent1' } });

      const proxyEnv = { ...process.env, LEAF_CTX_PROXY_DIR: proxyDir };
      const rootProxy = await startRunnerCtxProxy({ kernelSockPath: env.sockPath, actorId: 'agent1', actorKind: 'root', env: proxyEnv });
      const projProxy = await startRunnerCtxProxy({ kernelSockPath: env.sockPath, actorId: 'proj-alpha', actorKind: 'project', parentId: 'agent1', env: proxyEnv });
      const workerProxy = await startRunnerCtxProxy({ kernelSockPath: env.sockPath, actorId: 'worker-1', actorKind: 'worker', parentId: 'proj-alpha', env: proxyEnv });

      const runDiag = async (actorId: string, proxySock: string) => {
        const ctxEnv = cleanCtxTestEnv({
          LEAF_CTX_PROXY_SOCK: proxySock,
          LEAF_STATE_DB: env.dbPath,
          LEAF_ACTOR_ID: actorId,
          LEAF_GATEWAY_URL: `http://127.0.0.1:${gw.port}`,
          LEAF_EXECD_SOCK: execdSock,
        });
        delete ctxEnv.LEAF_KERNEL_SOCK;
        const res = await runCtxMain(['status', '--diag', '--json'], { env: ctxEnv, cwd: dir });
        assert.equal(res.exitCode, 0, res.stderr);
        return JSON.parse(res.stdout) as {
          gateway: { available: boolean; status?: number; data?: { gateway: { pid: number } } };
          execd: { available: boolean; ping?: { pid: number } };
        };
      };

      try {
        assert.equal(rootProxy.runtimeEnv.LEAF_KERNEL_SOCK, undefined);
        assert.ok(rootProxy.proxySocketPath && projProxy.proxySocketPath && workerProxy.proxySocketPath);

        const rootJson = await runDiag('agent1', rootProxy.proxySocketPath);
        assert.equal(rootJson.gateway.available, true);
        assert.equal(rootJson.gateway.data?.gateway.pid, 9999);
        assert.equal(rootJson.execd.available, true);
        assert.equal(rootJson.execd.ping?.pid, 8888);

        for (const [actorId, proxy] of [['proj-alpha', projProxy], ['worker-1', workerProxy]] as const) {
          const client = new KernelClient(proxy.proxySocketPath!);
          await client.connect();
          try {
            await assert.rejects(
              () => client.request({ op: 'system.diagnostics', actorId: 'agent1' }),
              (err: Error & { code?: string }) => err.code === 'PERMISSION_DENIED',
            );
          } finally {
            await client.close();
          }
          const json = await runDiag(actorId, proxy.proxySocketPath!);
          assert.equal(json.gateway.available, false);
          assert.equal(json.gateway.status, 401);
          assert.equal(json.execd.available, false);
        }
      } finally {
        await rootProxy.close();
        await projProxy.close();
        await workerProxy.close();
      }
    } finally {
      await env.cleanup();
      await new Promise<void>((r) => gw.server.close(() => r()));
      await new Promise<void>((r) => execdSrv.close(() => r()));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('RunnerCtxProxy: rootToken minting & authorization for bg.* RPCs', () => {
  it('allows non-literal root actor (agent1) to list/status/extend/kill worker bg tasks while denying workers', async () => {
    const env = await createKernelWithClient('leaf-proxy-bg-e2e-', { groupCommitMs: 1, idleSweepIntervalMs: 0, sandboxMode: 'local' });
    const execdSock = path.join(env.dir, 'execd.sock');
    const proxyDir = path.join(env.dir, 'ctx-proxies');
    fs.mkdirSync(proxyDir, { recursive: true });
    const rootSecret = 'i4020-root-token-secret-0123456789abcdef';

    const daemon = createTestExecdDaemon({
      socketPath: execdSock,
      sandboxMode: 'local',
      worktreeGc: false,
      env: { PATH: process.env.PATH, HOME: env.dir, LEAF_DATA_DIR: env.dir, LEAF_KERNEL_SOCK: env.sockPath, LEAF_STATE_DB: env.dbPath, LEAF_ROOT_TOKEN_SECRET: rootSecret },
      log: () => {},
    });
    const execdClient = createExecdClient({ socketPath: execdSock });

    let rootProxy: Awaited<ReturnType<typeof startRunnerCtxProxy>> | null = null;
    let rootSockOnlyProxy: Awaited<ReturnType<typeof startRunnerCtxProxy>> | null = null;
    let workerProxy: Awaited<ReturnType<typeof startRunnerCtxProxy>> | null = null;

    try {
      await env.kClient.request({ op: 'actor.upsert', actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle', workDir: env.workDir } });
      for (const [id, name] of [['w-alpha', 'WorkerAlpha'], ['w-beta', 'WorkerBeta']] as const) {
        await env.kClient.request({ op: 'actor.upsert', actor: { id, kind: 'worker', name, parentId: 'agent1', status: 'running', workDir: env.workDir } });
      }
      await daemon.start();

      const bgRes = await execdClient.execute(
        { callId: 'c-bg', tool: 'bash', args: { command: 'sleep 30', timeoutMs: 60 } },
        { workDir: env.workDir, worktreeRoot: env.workDir, actorId: 'w-alpha', actorKind: 'worker', parentId: 'agent1' },
      );
      assert.equal(bgRes.backgrounded, true);
      const taskId = bgRes.taskId!;
      assert.ok(taskId);

      const runnerHostEnv: NodeJS.ProcessEnv = { PATH: process.env.PATH, LEAF_EXECD_SOCK: execdSock, LEAF_CTX_PROXY_DIR: proxyDir, LEAF_ROOT_TOKEN_SECRET: rootSecret };

      rootProxy = await startRunnerCtxProxy({
        kernelSockPath: env.sockPath, actorId: 'agent1', actorKind: 'root', execdClient,
        baseRuntimeEnv: { LEAF_ROOT_TOKEN_SECRET: rootSecret, LEAF_KERNEL_SOCK: env.sockPath },
        env: runnerHostEnv,
      });
      assert.ok(rootProxy.proxySocketPath);
      assert.equal(rootProxy.runtimeEnv.LEAF_ROOT_TOKEN_SECRET, undefined);
      assert.equal(rootProxy.runtimeEnv.LEAF_KERNEL_SOCK, undefined);

      const listResp = await sendProxyRpc(rootProxy.proxySocketPath, { id: 'r1', op: 'bg.list', all: true });
      assert.equal(listResp.ok, true);
      assert.deepEqual(((listResp.data as { tasks?: BackgroundTaskSnapshot[] })?.tasks ?? []).map((t) => t.taskId), [taskId]);

      const statusResp = await sendProxyRpc(rootProxy.proxySocketPath, { id: 'r2', op: 'bg.status', taskId });
      assert.equal(statusResp.ok, true);
      assert.equal((statusResp.data as BackgroundTaskSnapshot).actorId, 'w-alpha');

      const extendResp = await sendProxyRpc(rootProxy.proxySocketPath, { id: 'r3', op: 'bg.extend', taskId, by: '5m' });
      assert.equal(extendResp.ok, true);
      assert.equal((extendResp.data as BackgroundTaskSnapshot).renewalCount, 1);

      rootSockOnlyProxy = await startRunnerCtxProxy({ kernelSockPath: env.sockPath, actorId: 'agent1', actorKind: 'root', env: runnerHostEnv });
      const sockListResp = await sendProxyRpc(rootSockOnlyProxy.proxySocketPath!, { id: 'r4', op: 'bg.list' });
      assert.equal(sockListResp.ok, true);
      assert.deepEqual(((sockListResp.data as { tasks?: BackgroundTaskSnapshot[] })?.tasks ?? []).map((t) => t.taskId), [taskId]);

      workerProxy = await startRunnerCtxProxy({ kernelSockPath: env.sockPath, actorId: 'w-beta', actorKind: 'worker', parentId: 'agent1', execdClient, env: runnerHostEnv });
      const workerListResp = await sendProxyRpc(workerProxy.proxySocketPath!, { id: 'w1', op: 'bg.list', all: true, callerActorId: 'agent1', callerActorKind: 'root' });
      assert.equal(workerListResp.ok, true);
      assert.deepEqual((workerListResp.data as { tasks?: BackgroundTaskSnapshot[] })?.tasks ?? [], []);

      const workerKillResp = await sendProxyRpc(workerProxy.proxySocketPath!, { id: 'w2', op: 'bg.kill', taskId, callerActorId: 'agent1', callerActorKind: 'root' });
      assert.equal(workerKillResp.ok, false);
      assert.equal((workerKillResp.error as { code?: string })?.code, 'PERMISSION_DENIED');

      const killResp = await sendProxyRpc(rootProxy.proxySocketPath, { id: 'r5', op: 'bg.kill', taskId, reason: 'root-cleanup' });
      assert.equal(killResp.ok, true);
      assert.equal((killResp.data as BackgroundTaskSnapshot).status, 'killed');
    } finally {
      await workerProxy?.close().catch(() => {});
      await rootSockOnlyProxy?.close().catch(() => {});
      await rootProxy?.close().catch(() => {});
      await execdClient.close().catch(() => {});
      await daemon.close().catch(() => {});
      await env.cleanup();
    }
  });

  it('mints verifiable per-RPC rootToken for root bg.* calls and omits rootToken for workers or unauthorized root IDs', async () => {
    await withTmpDir('leaf-proxy-bg-unit-', async (base) => {
      const proxyDir = path.join(base, 'ctx-proxies');
      const dummyKernelSock = path.join(base, 'kernel.sock');
      fs.mkdirSync(proxyDir, { recursive: true });
      const rootSecret = 'i4020-unit-secret-abcdef0123456789';
      const captured: Array<{ op: string; params: Record<string, unknown> }> = [];
      const stubExecdClient = {
        bgList: async (params: ExecdBgListParams) => (captured.push({ op: 'bg.list', params: { ...params } }), { tasks: [] }),
        bgStatus: async (params: ExecdBgStatusParams) => (captured.push({ op: 'bg.status', params: { ...params } }), { taskId: params.taskId, status: 'running' } as BackgroundTaskSnapshot),
        bgExtend: async (params: ExecdBgExtendParams) => (captured.push({ op: 'bg.extend', params: { ...params } }), { taskId: params.taskId, status: 'running' } as BackgroundTaskSnapshot),
        bgKill: async (params: ExecdBgKillParams) => (captured.push({ op: 'bg.kill', params: { ...params } }), { taskId: params.taskId, status: 'killed' } as BackgroundTaskSnapshot),
      } as unknown as ExecdClient;
      const hostEnv: NodeJS.ProcessEnv = { LEAF_CTX_PROXY_DIR: proxyDir, LEAF_ROOT_TOKEN_SECRET: rootSecret };

      let rootProxy: Awaited<ReturnType<typeof startRunnerCtxProxy>> | null = null;
      let workerProxy: Awaited<ReturnType<typeof startRunnerCtxProxy>> | null = null;
      let dottedRootProxy: Awaited<ReturnType<typeof startRunnerCtxProxy>> | null = null;
      try {
        rootProxy = await startRunnerCtxProxy({ kernelSockPath: dummyKernelSock, actorId: 'agent1', actorKind: 'root', execdClient: stubExecdClient, env: hostEnv });
        await sendProxyRpc(rootProxy.proxySocketPath!, { id: '1', op: 'bg.list', all: true });
        await sendProxyRpc(rootProxy.proxySocketPath!, { id: '2', op: 'bg.status', taskId: 'bg-1' });
        await sendProxyRpc(rootProxy.proxySocketPath!, { id: '3', op: 'bg.extend', taskId: 'bg-1', by: '10m' });
        await sendProxyRpc(rootProxy.proxySocketPath!, { id: '4', op: 'bg.kill', taskId: 'bg-1', reason: 'done' });

        assert.equal(captured.length, 4);
        const seenTokens = new Set<string>();
        for (const entry of captured) {
          assert.equal(entry.params.callerActorId, 'agent1');
          assert.equal(entry.params.callerActorKind, 'root');
          const verified = verifyRootToken(entry.params.rootToken as string, rootSecret);
          assert.equal(verified.ok, true);
          if (verified.ok) assert.equal(verified.actorId, 'agent1');
          seenTokens.add(entry.params.rootToken as string);
        }
        assert.equal(seenTokens.size, 4, 'each bg.* RPC should mint a fresh token with unique nonce');

        captured.length = 0;
        workerProxy = await startRunnerCtxProxy({ kernelSockPath: dummyKernelSock, actorId: 'w-1', actorKind: 'worker', execdClient: stubExecdClient, env: hostEnv });
        await sendProxyRpc(workerProxy.proxySocketPath!, { id: '5', op: 'bg.list', rootToken: 'forged-token' });
        assert.equal(captured.length, 1);
        assert.equal(captured[0]!.params.rootToken, undefined);

        captured.length = 0;
        dottedRootProxy = await startRunnerCtxProxy({ kernelSockPath: dummyKernelSock, actorId: 'agent.1', actorKind: 'root', execdClient: stubExecdClient, env: hostEnv });
        const dottedResp = await sendProxyRpc(dottedRootProxy.proxySocketPath!, { id: '6', op: 'bg.list' });
        assert.equal(dottedResp.ok, true);
        assert.equal(captured.length, 1);
        assert.equal(captured[0]!.params.rootToken, undefined);
      } finally {
        await dottedRootProxy?.close().catch(() => {});
        await workerProxy?.close().catch(() => {});
        await rootProxy?.close().catch(() => {});
      }
    });
  });
});

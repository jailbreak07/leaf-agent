import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { it, type TestContext } from 'node:test';
import {
  ControlPlaneWssServer, LocalCasBlobStore, pairRemoteNode, snapshotWorkspace, uploadWorkspaceChanges, validateActionScopeText,
} from '../../../packages/node/src/index.ts';
import { DesktopNodeWssSupervisor, DesktopSidecarHost } from '../src/index.ts';
import { deferred, testCleanup, waitForCondition } from './helpers/async.ts';
import { startRealControlPlane } from './helpers/sidecar.ts';
import { makeTempDirSync, windowsTestEnv, writeExecutable } from './helpers/tmp.ts';

async function localModel(t: TestContext, ready: boolean) {
  const homeDir = makeTempDirSync('leaf-node-refresh-');
  // Windows keeps both identity leases locked until the supervisor closes.
  const cleanup = testCleanup(t);
  cleanup.defer(() => fs.rmSync(homeDir, { recursive: true, force: true, maxRetries: 5 }));
  const finish = deferred<void>();
  const model = { ready, probes: 0, requests: 0, finish };
  const server = createServer(async (req, res) => {
    if (req.url === '/api/tags') {
      model.probes++;
      if (!model.ready) return res.writeHead(503).end();
      return res.end(JSON.stringify({ models: [{ name: 'fixture' }] }));
    }
    if (req.url !== '/api/generate') return res.writeHead(404).end();
    model.requests++;
    // Consume the request body before holding the response open. Windows can reset a
    // connection when the server leaves AFD.sys' receive buffer unread while the
    // fixture waits for the test gate, turning an otherwise successful inference
    // into ECONNRESET/INFERENCE_FAILED.
    for await (const _chunk of req) { /* drain */ }
    await finish.promise;
    res.end(JSON.stringify({ response: 'finished' }));
  });
  cleanup.use(server);
  cleanup.defer(() => server.closeAllConnections());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const localModelUrl = `http://127.0.0.1:${addr.port}`;
  const env = {
    ...windowsTestEnv(homeDir, homeDir),
    HOME: homeDir, USERPROFILE: homeDir, PATH: homeDir, LEAF_SCAN_SKIP_SYSTEM_DIRS: '1',
    OLLAMA_HOST: localModelUrl, LMSTUDIO_HOST: localModelUrl,
    LEAF_BUILD_ID: '0.1.4+build42',
  };
  return { model, homeDir, env, dataDir: path.join(homeDir, '.leaf'), cleanup };
}

function installCli(dir: string, name: string) {
  if (process.platform === 'win32') {
    writeExecutable(path.join(dir, name + '.cmd'), `@"${process.execPath}" "%~dp0${name}.cjs" %*\r\n`);
    fs.writeFileSync(path.join(dir, name + '.cjs'), `console.log("${name}-cli 0.179.0");\n`);
  } else {
    writeExecutable(path.join(dir, name));
  }
}

it('macOS first full scan uses per-CLI auth budgets and discards results from before recovery', async t => {
  if (process.platform === 'win32') return t.skip('[PLATFORM_ONLY] POSIX executable paths');
  const { env, homeDir, cleanup } = await localModel(t, false);
  const recovered = path.join(homeDir, 'login-bin');
  fs.mkdirSync(recovered);
  const budgets: Record<string, number> = {};
  for (const name of ['claude', 'codex', 'agy', 'kimi']) {
    installCli(homeDir, name);
  }
  installCli(recovered, 'codex');
  const started = deferred<void>();
  const finish = deferred<void>();
  const host = new DesktopSidecarHost({
    env, homeDir, platform: 'darwin', enableHotReloadWatcher: false,
    scanOptions: {
      includeSystemDirs: false,
      cliAuthProbe(req) {
        if (path.dirname(req.binaryPath) === homeDir) budgets[req.cliId] = req.timeoutMs;
        return { exitCode: 0, stdout: 'Logged in using ChatGPT', stderr: '' };
      },
      fetchFn: async () => {
        if (env.PATH === homeDir) {
          started.resolve();
          await finish.promise;
        }
        return new Response(null, { status: 503 });
      },
    },
  });
  cleanup.defer(() => host.close());
  cleanup.defer(() => finish.resolve());
  const published: string[] = [];
  host.subscribe(event => {
    if (event.type === 'scan') published.push(event.snapshot.codingClis.find(c => c.id === 'cli-codex')!.binaryPath);
  });
  const first = host.scanLocalTools();
  await started.promise;
  env.PATH = recovered;
  host.notifyEnvHydrated();
  await waitForCondition(() => published.length > 0);
  finish.resolve();
  const result = await first;
  assert.deepEqual(budgets, { claude: 6_000, codex: 6_000, agy: 8_000, kimi: 2_500 });
  assert.deepEqual(published, [path.join(recovered, 'codex')]);
  assert.equal(result.codingClis.find(c => c.id === 'cli-codex')?.binaryPath, published[0]);
});

async function pairedDesktop(t: TestContext, ready: boolean) {
  const { model, homeDir, dataDir, env, cleanup } = await localModel(t, ready);
  const stack = await startRealControlPlane();
  cleanup.defer(() => stack.close());
  const nodeId = 'desktop-reprobe';
  await pairRemoteNode({
    url: stack.baseUrl, code: await stack.mintPairingCode(nodeId), nodeId, explicitNodeId: true, dataDir, env,
  });
  const cli = { signedIn: true };
  const supervisor = new DesktopNodeWssSupervisor({
    homeDir, dataDir, env, useDefaultRemoteExecutor: true,
    remoteTurnCommandProbe: async (bin, args) => {
      // A Windows npm shim can become node.exe <script> ... or a quoted cmd /c invocation.
      const command = [bin, ...args].join(' ').replaceAll('^', '').replaceAll('"', '');
      const codex = path.join(homeDir, 'codex');
      const normalized = process.platform === 'win32' ? command.toLowerCase() : command;
      const fixture = process.platform === 'win32' ? codex.toLowerCase() : codex;
      if (![fixture, fixture + '.cmd', fixture + '.cjs'].some(file => normalized.endsWith(file + ' --version') ||
        normalized.endsWith(file + ' login status'))) return { exitCode: 1, stdout: '', stderr: '' };
      if (command.endsWith(' --version')) return { exitCode: 0, stdout: 'codex-cli 0.179.0', stderr: '' };
      return cli.signedIn
        ? { exitCode: 0, stdout: 'Logged in', stderr: '' }
        : { exitCode: 1, stdout: '', stderr: 'Not logged in' };
    },
  });
  cleanup.defer(() => supervisor.close());
  const host = new DesktopSidecarHost({
    nodeId, homeDir, dataDir, env, scanOptions: { skipCliAuthProbe: true }, wssClient: supervisor.wssClient,
    enableHotReloadWatcher: true, hotReloadDebounceMs: 40,
  });
  cleanup.defer(() => host.close());
  cleanup.defer(() => model.finish.resolve());
  supervisor.attachHost(host);
  await supervisor.waitUntilConnected();
  const bridge = stack.gateway.nodeBridge;
  const node = () => bridge.getNode(nodeId)!;
  const selectKernelNode = (agentType: string) => {
    const match = stack.kernel.nodeRegistry
      .listNodes({ status: 'online' })
      .nodes.find((n) =>
        n.runtimes.some(
          (rt) => rt.agentType === agentType && rt.health === 'healthy' && rt.availableConcurrency > 0,
        ),
      );
    return match ? ({ ok: true as const, node: match }) : ({ ok: false as const, reason: 'no_eligible_node' as const });
  };
  const select = () => selectKernelNode('ollama');
  const check = (expected: boolean) => {
    const selected = select();
    assert.deepEqual(selected.ok ? selected.node.nodeId : selected.reason, expected ? nodeId : 'no_eligible_node');
    assert.equal(supervisor.executionStatus.canRunRemoteTurn, expected);
    assert.equal(node().runtimes.some(rt => rt.agentType === 'ollama'), expected);
    assert.equal(node().features?.includes('sandbox:ollama:read_only'), expected);
    assert.equal(node().appVersion, '0.1.4');
    assert.equal(node().nodeSha, 'build42');
    const persisted = stack.kernel.nodeRegistry.getNode(nodeId)!;
    assert.equal(persisted.appVersion, '0.1.4');
    assert.equal(persisted.nodeSha, 'build42');
  };
  check(ready);
  return { model, cli, homeDir, supervisor, host, node, nodeId, select, selectKernelNode, check, stack, bridge };
}

for (const initial of [false, true]) {
  it(`scan and wake refresh scheduling after ${initial ? '200 → 503' : '503 → 200'} without restarting`, async t => {
    const { model, supervisor, host, node, select, check } = await pairedDesktop(t, initial);
    const session = node().sessionId;
    model.ready = !initial;
    const scan = await host.scanLocalTools();
    assert.equal(scan.localModels.find(m => m.runtime === 'ollama')?.reachable, !initial);
    await waitForCondition(() => select().ok === !initial && node().features?.includes('sandbox:ollama:read_only') === !initial,
      2_500, 20, 'scan → Kernel node selection');
    check(!initial);
    assert.equal(node().capabilities?.includes('local-model:ollama:fixture'), !initial);
    assert.equal(node().sessionId, session);

    model.ready = initial;
    assert.ok(supervisor.handleSystemWake(42_000).reconnecting);
    await supervisor.waitUntilConnected();
    assert.notEqual(node().sessionId, session);
    check(initial);
    assert.equal(node().capabilities?.includes('local-model:ollama:fixture'), initial);
    assert.equal(model.requests, 0);
  });
}

it('scan discovers a newly installed CLI and reconnects recheck login without losing its grants', async t => {
  const { cli, homeDir, supervisor, host, node, nodeId, stack, selectKernelNode } = await pairedDesktop(t, false);
  const select = () => selectKernelNode('codex');
  assert.equal(select().ok, false);
  installCli(homeDir, 'codex');
  await host.scanLocalTools();
  await waitForCondition(() => node().features?.includes('sandbox:codex:workspace_write') === true);
  const revision = node().manifestRev;
  for (const signedIn of [true, false, true]) {
    if (signedIn !== cli.signedIn) {
      cli.signedIn = signedIn;
      supervisor.handleSystemWake();
      await supervisor.waitUntilConnected();
    }
    assert.equal(select().ok, signedIn);
    assert.equal(node().capabilities?.includes('cli:codex'), signedIn);
    assert.deepEqual(node().capabilityManifest?.turnCapabilities, signedIn ? { codex: ['cli:codex'] } : {});
    assert.equal(node().manifestRev, revision);
    assert.equal(stack.kernel.nodeRegistry.getNode(nodeId)?.capabilities.includes('cli:codex'), signedIn);
  }
});

it('periodic heartbeats refresh idle drivers in place with bounded probe frequency', async t => {
  const { model, homeDir, dataDir, env, cleanup } = await localModel(t, false);
  const nodeId = 'desktop-periodic';
  // Keep the heartbeat exercise below the production cadence while leaving enough
  // scheduler headroom for Windows CI. The default 2.5x idle timeout and client
  // watchdog would otherwise treat a 100ms test interval as a dead connection when
  // 35 suites are contending for the runner.
  const server = new ControlPlaneWssServer({ authenticate: () => true, heartbeatIntervalMs: 500 });
  const { url } = await server.listen();
  cleanup.defer(() => server.close());
  const supervisor = new DesktopNodeWssSupervisor({
    url, nodeId, authToken: 'fixture-token', homeDir, dataDir, env, useDefaultRemoteExecutor: true,
  });
  cleanup.defer(() => supervisor.close());
  const host = new DesktopSidecarHost({
    nodeId, homeDir, dataDir, env, wssClient: supervisor.wssClient,
    enableHotReloadWatcher: false,
  });
  cleanup.defer(() => host.close());
  supervisor.attachHost(host);
  await host.scanLocalTools();
  model.probes = 0;
  const { sessionId } = await supervisor.waitUntilConnected();
  const node = () => server.getNode(nodeId)!;
  const revision = node().manifestRev;
  for (const ready of [true, false]) {
    model.ready = ready;
    await waitForCondition(() => node().runtimes.some(rt => rt.agentType === 'ollama') === ready,
      4_000, 20, 'heartbeat → runtime refresh');
    assert.equal(node().features?.includes('sandbox:ollama:read_only'), ready);
    assert.equal(node().capabilities?.includes('local-model:ollama:fixture'), ready);
    assert.equal(node().manifestRev, revision);
    assert.equal(node().sessionId, sessionId);
  }
  assert.ok(model.probes <= 5, `unexpected probe burst: ${model.probes}`);
  assert.equal(model.requests, 0);
});

it('a slow CLI probe leaves heartbeats running and is cancelled on shutdown', async t => {
  const { homeDir, dataDir, env, cleanup } = await localModel(t, false);
  const nodeId = 'desktop-slow';
  let beats = 0;
  const server = new ControlPlaneWssServer({
    authenticate: () => true, heartbeatIntervalMs: 150, onNodeHeartbeat: () => { beats++; },
  });
  const { url } = await server.listen();
  cleanup.defer(() => server.close());
  const probes: AbortSignal[] = [];
  const supervisor = new DesktopNodeWssSupervisor({
    url, nodeId, authToken: 'fixture-token', homeDir, dataDir, env, useDefaultRemoteExecutor: true,
    remoteTurnCommandProbe: async (_bin, _args, { signal }) => {
      assert.ok(signal);
      probes.push(signal);
      await once(signal, 'abort');
      return { exitCode: null, aborted: true, stdout: '', stderr: '' };
    },
  });
  cleanup.defer(() => supervisor.close());
  const { sessionId } = await supervisor.waitUntilConnected();
  installCli(homeDir, 'codex');
  await waitForCondition(() => probes.length > 0);
  const initial = beats;
  // Eight 150ms heartbeats normally fit in 1.2s. Windows GitHub runners can
  // briefly deschedule this test while the file watcher and CLI scan settle.
  // Keep the heartbeat assertion strict while giving the event loop a bounded
  // scheduling margin instead of declaring a healthy connection dead at 5s.
  await waitForCondition(() => beats >= initial + 8, process.platform === 'win32' ? 15_000 : 5_000);
  assert.equal(probes.length, 1);
  assert.equal(server.getNode(nodeId)?.sessionId, sessionId);
  await supervisor.close();
  assert.ok(probes[0].aborted);
});

it('keeps the same CAS root from sync snapshot to async upload with the original TEMP spelling', async t => {
  // Preserve the runner's Windows 8.3 prefix instead of canonicalizing the fixture first.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-turn-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const workspace = path.join(tmp, 'workspace');
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
  const file = path.join(workspace, 'src', 'input.txt');
  fs.writeFileSync(file, 'before');
  const before = snapshotWorkspace(workspace);
  assert.equal(before.canonicalRoot, await fs.promises.realpath(workspace));
  fs.writeFileSync(file, 'after');
  const cas = new LocalCasBlobStore({ rootDir: path.join(tmp, 'cas') });
  const changes = await uploadWorkspaceChanges(workspace, before, cas, new AbortController().signal, true);
  assert.deepEqual(changes.map(({ path, action }) => [path, action]), [['src/input.txt', 'modified']]);
});

it('a recovered driver accepts a turn and can finish it after being withdrawn', async t => {
  const { model, supervisor, host, node, nodeId, stack, bridge, select } = await pairedDesktop(t, false);
  const session = node().sessionId;
  model.ready = true;
  await host.scanLocalTools();
  await waitForCondition(() => select().ok);
  const cas = new LocalCasBlobStore({ rootDir: path.join(stack.dir, 'v4', 'traces'), defaultCodec: 'raw' });
  const inputManifestSha256 = cas.putSync(Buffer.from(JSON.stringify({
    runtimeId: 'ollama', model: 'fixture', prompt: 'hold',
  }))).sha256;
  const turnId = 'i4842-active';
  const actionScope = 'env: linux/x64 | cwd=/repo | branch=main | base=2999844\nwrite: apps/desktop/** | PORT=4123\ngoal: finish active turn';
  validateActionScopeText(actionScope);
  assert.ok(bridge.dispatchTurn(nodeId, {
    turnId, agentType: 'ollama', sandboxMode: 'read_only', inputManifestSha256,
    actionScope,
  }).ok);
  await waitForCondition(() => model.requests === 1);
  model.ready = false;
  await host.scanLocalTools();
  await waitForCondition(() => !node().runtimes.some(rt => rt.agentType === 'ollama'), 2_500, 20, 'withdraw driver');
  assert.equal(supervisor.client?.getActiveTurnCount(), 1);
  assert.equal(node().sessionId, session);
  model.finish.resolve();
  await waitForCondition(() => bridge.getTurnLease(turnId)?.state === 'completed');
  const lease = bridge.getTurnLease(turnId);
  assert.equal(lease?.outcome, 'ok', lease?.error);
});

it('bounds initial envReady wait on slow startup and auto-refreshes once late envReady settles', async t => {
  const { env, homeDir, cleanup } = await localModel(t, false);
  const hydratedDir = path.join(homeDir, 'hydrated-bin');
  fs.mkdirSync(hydratedDir);
  installCli(hydratedDir, 'codex');

  const lateEnv = deferred<void>();
  const host = new DesktopSidecarHost({
    env,
    homeDir,
    platform: process.platform,
    enableHotReloadWatcher: false,
    envReady: lateEnv.promise,
    envReadyTimeoutMs: 60,
    scanOptions: {
      includeSystemDirs: false,
      skipCliAuthProbe: true,
    },
  });
  cleanup.defer(() => host.close());
  cleanup.defer(() => lateEnv.resolve());

  const emittedCodexPaths: Array<string | null> = [];
  host.subscribe((event) => {
    if (event.type === 'scan') {
      emittedCodexPaths.push(event.snapshot.codingClis.find((c) => c.id === 'cli-codex')?.binaryPath ?? null);
    }
  });

  const startedAt = performance.now();
  const initial = await host.scanLocalTools();
  const elapsedMs = performance.now() - startedAt;
  assert.ok(elapsedMs < 3_000, `Expected bounded initial scan before 15s RPC timeout, took ${elapsedMs.toFixed(1)}ms`);
  assert.equal(initial.codingClis.find((c) => c.id === 'cli-codex')?.binaryPath ?? null, null);

  env.PATH = hydratedDir;
  lateEnv.resolve();
  await waitForCondition(() => emittedCodexPaths.some((p) => p !== null), 3_000, 20, 'auto-refresh after late envReady');
});

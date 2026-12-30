import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import { ensureShortPrivateSocketDir, lookPath } from '../../../packages/platform/src/index.ts';
import os from 'node:os';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  ControlPlaneWssServer,
  GIT_SYNC_FEATURE,
  pairRemoteNode,
  type NodeHeartbeatFrame,
  type NodeHelloFrame,
  type RegisteredNodeState,
} from '../../../packages/node/src/index.ts';
import {
  DesktopIpcClient,
  SIDECAR_AUTH_TOKEN_ENV_VAR,
  applyHydratedSidecarEnv,
  createSidecarEnvRecovery,
  hydrateSidecarStartupEnv,
  resolveDesktopIpcEndpoint,
} from '../src/ipc-transport.ts';
import {
  DEFAULT_WSS_ENV_READY_TIMEOUT_MS,
  DesktopNodeWssSupervisor,
} from '../src/node-wss-supervisor.ts';
import { makeTempDirSync, windowsTestEnv } from './helpers/tmp.ts';
import { deferred, testCleanup, waitForCondition } from './helpers/async.ts';
import { seedPersistedCodexCapabilities, startRealControlPlane } from './helpers/sidecar.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const SIDECAR_ENTRY = path.resolve(TEST_DIR, '../src/ipc-transport.ts');

function buildIsolatedChildEnv(
  rootDir: string,
  extra: Record<string, string>,
): NodeJS.ProcessEnv {
  const dataDir = path.join(rootDir, 'data');
  const tracesDir = path.join(dataDir, 'traces');
  const runDir = path.join(rootDir, 'run');
  fs.mkdirSync(tracesDir, { recursive: true });
  fs.mkdirSync(runDir, { recursive: true });

  const clean = windowsTestEnv(extra.HOME ?? rootDir, rootDir);
  const overrides = new Set([...Object.keys(clean), ...Object.keys(extra)].map(k => k.toUpperCase()));
  for (const [key, val] of Object.entries(process.env)) {
    if (
      val !== undefined &&
      !(process.platform === 'win32' && overrides.has(key.toUpperCase())) &&
      !/^(LEAF_|MAGPIE_|PI_PLUS_|FEISHU_|HTTP_PROXY$|HTTPS_PROXY$|ALL_PROXY$|NO_PROXY$|NODE_TEST_CONTEXT$)/i.test(
        key,
      )
    ) {
      clean[key] = val;
    }
  }

  return {
    ...clean,
    LEAF_DATA_DIR: dataDir,
    LEAF_STATE_DB: path.join(dataDir, 'state.db'),
    LEAF_TRACES_DIR: tracesDir,
    LEAF_KERNEL_SOCK: path.join(runDir, 'kernel.sock'),
    LEAF_KERNEL_SOCKET: path.join(runDir, 'kernel.sock'),
    LEAF_SCAN_SKIP_SYSTEM_DIRS: '1',
    OLLAMA_HOST: 'http://127.0.0.1:1',
    LMSTUDIO_HOST: 'http://127.0.0.1:1',
    ...extra,
  };
}

function createFakeNvmCodexAndGitBinDir(rootDir: string): string {
  const binDir = path.join(rootDir, 'nvm-homebrew-bin');
  fs.mkdirSync(binDir, { recursive: true });

  const isWin = process.platform === 'win32';
  const writeNodeExecutable = (baseName: string, jsBody: string): void => {
    const jsPath = path.join(binDir, `${baseName}.mjs`);
    fs.writeFileSync(jsPath, jsBody, { mode: 0o755 });
    if (isWin) {
      fs.writeFileSync(
        path.join(binDir, `${baseName}.cmd`),
        `@"${process.execPath}" "%~dp0${baseName}.mjs" %*\r\n`,
        { mode: 0o755 },
      );
    } else {
      fs.writeFileSync(
        path.join(binDir, baseName),
        `#!${process.execPath}\n${jsBody}\n`,
        { mode: 0o755 },
      );
    }
  };

  writeNodeExecutable(
    'codex',
    [
      'const args = process.argv.slice(2);',
      'if (args[0] === "--version" || args[0] === "-V") {',
      '  process.stdout.write("codex-cli 0.179.0\\n");',
      '  process.exit(0);',
      '}',
      'if (args[0] === "login" && args[1] === "status") {',
      '  process.stdout.write("Logged in using ChatGPT\\n");',
      '  process.exit(0);',
      '}',
      'process.stdout.write("codex ok\\n");',
      'process.exit(0);',
    ].join('\n'),
  );

  // execFile('git', ...) cannot launch a .cmd on Windows. Add the Git
  // executable directory only when simulating the recovered login PATH.
  if (isWin) return binDir;
  writeNodeExecutable(
    'git',
    [
      'const args = process.argv.slice(2);',
      'if (args.includes("--version")) {',
      '  process.stdout.write("git version 2.47.1\\n");',
      '  process.exit(0);',
      '}',
      'process.exit(0);',
    ].join('\n'),
  );

  return binDir;
}

async function stopChildProcess(child: ReturnType<typeof spawn>): Promise<void> {
  if (child.exitCode !== null) return;
  child.kill('SIGTERM');
  await new Promise<void>((resolve) => {
    if (child.exitCode !== null) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
      resolve();
    }, 2_000);
    timer.unref?.();
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

function resolveLoginBashOrSh(): string | null {
  for (const candidate of ['/bin/bash', '/usr/bin/bash']) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

describe('Desktop Sidecar cold-start shell PATH hydration & WSS capability synchronization', () => {
  it('exits the embedded Worker for supervision when a live Unix peer keeps the endpoint', { timeout: 10_000 }, async t => {
    if (process.platform === 'win32') return t.skip('[PLATFORM_ONLY] Unix domain sockets');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-occupied-'));
    const endpoint = resolveDesktopIpcEndpoint({ explicit: path.join(tmp, 'ipc.sock') });
    const socketPath = endpoint.address;
    if (endpoint.shortenedFrom) ensureShortPrivateSocketDir(path.dirname(socketPath));
    let probes = 0;
    const peer = net.createServer(socket => {
      probes++;
      socket.resume();
    });
    peer.listen(socketPath);
    await once(peer, 'listening');
    const inode = fs.statSync(socketPath).ino;
    const worker = new Worker(SIDECAR_ENTRY, {
      env: buildIsolatedChildEnv(tmp, {
        HOME: tmp, LEAF_SKIP_SHELL_ENV_HYDRATE: '1', LEAF_DESKTOP_EXIT_ON_STDIN_EOF: '1',
      }),
      argv: ['--socket', socketPath, '--auth-stdin'], stdin: true, stderr: true,
    });
    t.after(async () => {
      await worker.terminate();
      peer.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    });
    worker.stderr.resume();
    worker.stdin!.write('test-token\n');
    const [code] = await once(worker, 'exit');
    assert.equal(code, 1);
    assert.ok(probes > 1);
    assert.equal(fs.statSync(socketPath).ino, inode);
  });

  it('takes successive PATH snapshots but respects live sidecar edits', () => {
    const base = { PATH: '/gui', CODEX_HOME: '/gui/home' };
    const live = { ...base };
    const apply = (dir: string) => applyHydratedSidecarEnv(live, base,
      { PATH: dir, CODEX_HOME: dir + '/home' }, 'darwin', { trackSnapshots: true });
    apply('/fallback');
    apply('/login');
    assert.deepEqual(live, { PATH: '/login', CODEX_HOME: '/login/home' });
    live.PATH = '/runtime';
    apply('/recovery');
    assert.deepEqual(live, { PATH: '/runtime', CODEX_HOME: '/recovery/home' });
  });

  it('embedded quick scan waits for the parent PATH and a later recovery refreshes the scan', async t => {
    const tmp = makeTempDirSync('leaf-embedded-');
    const socketPath = resolveDesktopIpcEndpoint({ explicit: path.join(tmp, 'ipc.sock') }).address;
    const authToken = 'embedded-test-token';
    const node = { LEAF_NODE_BIN: path.join(tmp, 'runtime', 'node'), LEAF_NODE_SOURCE: 'bundled' };
    const env = buildIsolatedChildEnv(tmp, {
      HOME: tmp, USERPROFILE: tmp, PATH: [tmp, tmp].join(path.delimiter),
      ...node,
      LEAF_SKIP_SHELL_ENV_HYDRATE: '1', LEAF_DESKTOP_DISABLE_WSS: '1',
      LEAF_DESKTOP_SIDECAR_READY_STDOUT: '1', [SIDECAR_AUTH_TOKEN_ENV_VAR]: authToken,
    });
    const fallback = createFakeNvmCodexAndGitBinDir(path.join(tmp, 'fallback'));
    const login = createFakeNvmCodexAndGitBinDir(path.join(tmp, 'login'));
    const worker = new Worker(SIDECAR_ENTRY, { env, argv: ['--socket', socketPath], stdout: true });
    const unexpectedWorkerMessages: unknown[] = [];
    worker.on('message', msg => { unexpectedWorkerMessages.push(msg); });
    const client = new DesktopIpcClient({ socketPath, authToken, requestTimeoutMs: 5_000 });
    t.after(async () => {
      await client.close();
      await worker.terminate();
      fs.rmSync(tmp, { recursive: true, force: true });
    });
    let stdout = '';
    worker.stdout.on('data', chunk => { stdout += chunk; });
    await waitForCondition(() => stdout.includes('sidecar.ready'));
    await client.connect();
    const bridge = client.createHostBridge();
    const pending = bridge.scanLocalTools({ quick: true });
    // Let the deferred 20ms boot callback run before the parent finishes probing.
    await new Promise(resolve => setTimeout(resolve, 150));
    worker.postMessage({ type: 'leaf.env.snapshot', env: { PATH: fallback, ...node } });
    const initial = await pending;
    assert.equal(path.dirname(initial.codingClis.find(c => c.id === 'cli-codex')!.binaryPath), fallback);
    let refreshed = false;
    bridge.subscribe(event => {
      if (event.type === 'scan') refreshed = event.snapshot.codingClis.some(c =>
        c.id === 'cli-codex' && path.dirname(c.binaryPath) === login);
    });
    worker.postMessage({ type: 'leaf.env.snapshot', env: { PATH: login, LEAF_ENV_HYDRATED: '1', ...node } });
    await waitForCondition(() => refreshed);
    assert.deepEqual(unexpectedWorkerMessages, []);
  });

  it('waits within bounded envReady budget on real ipc-transport.ts subprocess cold start (250ms .bash_profile) so initial WSS hello reports codex + git-sync:v1 immediately', async (t: TestContext) => {
    if (process.platform === 'win32') return t.skip('[PLATFORM_ONLY] requires POSIX filesystem/process semantics');
    const bashBin = resolveLoginBashOrSh();
    assert.ok(bashBin, 'Expected /bin/bash on POSIX test host');

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-env-sync-250ms-'));
    const stack = await startRealControlPlane({ prefix: 'leaf-env-sync-cp1-' });
    const cleanup = testCleanup(t);
    cleanup.defer(() => fs.rmSync(tmp, { recursive: true, force: true }));
    cleanup.defer(() => stack.close());

    const homeDir = path.join(tmp, 'home');
    const guiEmptyBinDir = path.join(tmp, 'gui-empty-bin');
    const dataDir = path.join(tmp, 'data');
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(guiEmptyBinDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });

    const nvmBinDir = createFakeNvmCodexAndGitBinDir(tmp);
    const nodeId = 'desktop-env-sync-coldstart-250ms';
    const baseChildEnv = buildIsolatedChildEnv(tmp, {
      HOME: homeDir,
      PATH: guiEmptyBinDir,
      SHELL: bashBin,
    });

    await pairRemoteNode({
      url: stack.baseUrl,
      code: await stack.mintPairingCode(nodeId),
      nodeId,
      explicitNodeId: true,
      dataDir,
      env: baseChildEnv,
    });
    seedPersistedCodexCapabilities(path.join(dataDir, 'node-capabilities.json'), 3);

    // Real login `.bash_profile`: 250ms delay (< 1,500ms fast-start budget), then exports custom nvm/Homebrew PATH
    fs.writeFileSync(
      path.join(homeDir, '.bash_profile'),
      [
        `"${process.execPath}" -e "setTimeout(() => {}, 250)"`,
        `export PATH=${JSON.stringify(nvmBinDir)}`,
      ].join('\n') + '\n',
      { mode: 0o600 },
    );

    const sockPath = resolveDesktopIpcEndpoint({
      explicit: path.join(tmp, 'sidecar.sock'),
    }).address;
    const authToken = 'env-sync-auth-token-250ms';
    const child = spawn(process.execPath, [SIDECAR_ENTRY, '--socket', sockPath], {
      env: {
        ...baseChildEnv,
        LEAF_DESKTOP_SIDECAR_READY_STDOUT: '1',
        [SIDECAR_AUTH_TOKEN_ENV_VAR]: authToken,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdoutBuf = '';
    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutBuf += chunk.toString('utf8');
    });
    let stderrBuf = '';
    child.stderr?.on('data', (chunk: Buffer) => {
      stderrBuf += chunk.toString('utf8');
    });
    cleanup.defer(() => stopChildProcess(child));

    // Wait for cold TS process startup to emit sidecar.ready before measuring WSS hydration/connect.
    await waitForCondition(
      () => {
        if (child.exitCode !== null) {
          throw new Error(`sidecar exited early (${child.exitCode}): ${stderrBuf}`);
        }
        return stdoutBuf.includes('sidecar.ready');
      },
      15_000,
      20,
      'sidecar.ready on cold start',
    );

    // Wait for first WSS registration on real Gateway + Kernel
    await waitForCondition(
      () => {
        if (child.exitCode !== null) {
          throw new Error(`sidecar exited early (${child.exitCode}): ${stderrBuf}`);
        }
        return stack.gateway.nodeBridge.getNode(nodeId) !== null;
      },
      8_000,
      20,
      'initial WSS node registration',
    );

    // Capture the node snapshot immediately upon first registration (zero heartbeats / zero scanLocalTools RPCs)
    const firstRegistered = stack.gateway.nodeBridge.getNode(nodeId)!;
    assert.ok(
      firstRegistered.runtimes.some(
        (rt) => rt.agentType === 'codex' && rt.health === 'healthy' && rt.availableConcurrency > 0,
      ),
      `Expected initial node.hello to report healthy codex runtime, got ${JSON.stringify(firstRegistered.runtimes)} (stderr=${stderrBuf})`,
    );
    assert.ok(
      firstRegistered.features?.includes(GIT_SYNC_FEATURE),
      `Expected initial node.hello features to include ${GIT_SYNC_FEATURE}, got ${JSON.stringify(firstRegistered.features)}`,
    );
    assert.ok(
      firstRegistered.features?.includes('sandbox:codex:workspace_write'),
      `Expected initial node.hello features to include sandbox:codex:workspace_write, got ${JSON.stringify(firstRegistered.features)}`,
    );
    assert.ok(
      firstRegistered.capabilities?.includes('cli:codex'),
      `Expected initial node.hello capabilities to include cli:codex, got ${JSON.stringify(firstRegistered.capabilities)}`,
    );
    assert.equal(firstRegistered.manifestRev, 3);
    assert.deepEqual(firstRegistered.capabilityManifest?.turnCapabilities, {
      codex: ['cli:codex'],
    });

    // Verify Kernel SQLite nodeRegistry immediately persists this node online with healthy codex capacity
    const findOnlineCodexNode = () =>
      stack.kernel.nodeRegistry
        .listNodes({ status: 'online' })
        .nodes.find((n) =>
          n.runtimes.some(
            (rt) => rt.agentType === 'codex' && rt.health === 'healthy' && rt.availableConcurrency > 0,
          ),
        );
    await waitForCondition(
      () => Boolean(findOnlineCodexNode()),
      1_500,
      15,
      'Kernel nodeRegistry immediate codex eligibility',
    );
    const selected = findOnlineCodexNode();
    assert.ok(selected);
    assert.equal(selected.nodeId, nodeId);

    // IPC server remained responsive throughout cold start
    const ipcClient = new DesktopIpcClient({
      socketPath: sockPath,
      authToken,
      requestTimeoutMs: 2_000,
    });
    cleanup.defer(() => ipcClient.close());
    await ipcClient.connect();
    const firstPing = (await ipcClient.invoke('sidecar.ping')) as { ok: boolean; online: boolean };
    assert.equal(firstPing.ok, true);
    await waitForCondition(
      async () => {
        const ping = (await ipcClient.invoke('sidecar.ping')) as { ok: boolean; online: boolean };
        return ping.ok && ping.online;
      },
      2_000,
      20,
      'sidecar.ping online after client receives control.hello_ack',
    );
  });

  it('connects promptly when slow login shell exceeds fast-start budget and proactively pushes codex + git-sync:v1 within milliseconds after background shell env recovery on real ipc-transport.ts subprocess', async (t: TestContext) => {
    if (process.platform === 'win32') return t.skip('[PLATFORM_ONLY] requires POSIX filesystem/process semantics');
    const bashBin = resolveLoginBashOrSh();
    assert.ok(bashBin, 'Expected /bin/bash on POSIX test host');

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-env-sync-recovery-'));
    const stack = await startRealControlPlane({ prefix: 'leaf-env-sync-cp2-' });
    const cleanup = testCleanup(t);
    cleanup.defer(() => fs.rmSync(tmp, { recursive: true, force: true }));
    cleanup.defer(() => stack.close());

    const homeDir = path.join(tmp, 'home');
    const guiEmptyBinDir = path.join(tmp, 'gui-empty-bin');
    const dataDir = path.join(tmp, 'data');
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(guiEmptyBinDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });

    const nvmBinDir = createFakeNvmCodexAndGitBinDir(tmp);
    const nodeId = 'desktop-env-sync-slow-recovery';
    const baseChildEnv = buildIsolatedChildEnv(tmp, {
      HOME: homeDir,
      PATH: guiEmptyBinDir,
      SHELL: bashBin,
    });

    await pairRemoteNode({
      url: stack.baseUrl,
      code: await stack.mintPairingCode(nodeId),
      nodeId,
      explicitNodeId: true,
      dataDir,
      env: baseChildEnv,
    });
    seedPersistedCodexCapabilities(path.join(dataDir, 'node-capabilities.json'), 5);

    // Attempt #1 hangs past SIDECAR_ENV_HYDRATION_TIMEOUT_MS (8,000ms) -> initial envReady settles unhydrated;
    // Attempt #2 (background self-healing retry) succeeds immediately and exports nvm/Homebrew PATH.
    const attempt1Marker = path.join(tmp, 'shell-attempt-1.marker');
    const recoveredStampFile = path.join(tmp, 'shell-recovered-at.txt');
    fs.writeFileSync(
      path.join(homeDir, '.bash_profile'),
      [
        `"${process.execPath}" -e ${JSON.stringify(
          [
            'const fs = process.getBuiltinModule("node:fs");',
            `const marker = ${JSON.stringify(attempt1Marker)};`,
            `const stamp = ${JSON.stringify(recoveredStampFile)};`,
            'if (!fs.existsSync(marker)) {',
            '  fs.writeFileSync(marker, "1");',
            '  setTimeout(() => {}, 12000);',
            '} else {',
            '  fs.writeFileSync(stamp, String(Date.now()));',
            '}',
          ].join(' '),
        )}`,
        `export PATH=${JSON.stringify(nvmBinDir)}`,
      ].join('\n') + '\n',
      { mode: 0o600 },
    );

    const sockPath = resolveDesktopIpcEndpoint({
      explicit: path.join(tmp, 'sidecar.sock'),
    }).address;
    const authToken = 'env-sync-auth-token-recovery';
    const child = spawn(process.execPath, [SIDECAR_ENTRY, '--socket', sockPath], {
      env: {
        ...baseChildEnv,
        LEAF_DESKTOP_SIDECAR_READY_STDOUT: '1',
        [SIDECAR_AUTH_TOKEN_ENV_VAR]: authToken,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdoutBuf = '';
    let readyAtMs = 0;
    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutBuf += chunk.toString('utf8');
      if (readyAtMs === 0 && stdoutBuf.includes('sidecar.ready')) {
        readyAtMs = Date.now();
      }
    });
    let stderrBuf = '';
    let recoveryLoggedAtMs = 0;
    child.stderr?.on('data', (chunk: Buffer) => {
      stderrBuf += chunk.toString('utf8');
      if (
        recoveryLoggedAtMs === 0 &&
        stderrBuf.includes('Background shell env recovery applied')
      ) {
        recoveryLoggedAtMs = Date.now();
      }
    });
    cleanup.defer(() => stopChildProcess(child));

    // Wait for uncached TS process cold-start to reach sidecar.ready (startEnvHydration + startWssSupervisor
    // launch immediately after sidecar.ready) before timing the 1.5s fast-start WSS connect budget.
    await waitForCondition(
      () => {
        if (child.exitCode !== null) {
          throw new Error(`sidecar exited early (${child.exitCode}): ${stderrBuf}`);
        }
        return readyAtMs > 0;
      },
      15_000,
      20,
      'sidecar.ready on cold start',
    );

    // 1. WSS connects right after DEFAULT_WSS_ENV_READY_TIMEOUT_MS (1.5s), WITHOUT blocking for the 12s hung shell!
    await waitForCondition(
      () => {
        if (child.exitCode !== null) {
          throw new Error(`sidecar exited early (${child.exitCode}): ${stderrBuf}`);
        }
        return stack.gateway.nodeBridge.getNode(nodeId) !== null;
      },
      6_000,
      20,
      'fast-start WSS connect before 8s shell timeout',
    );
    const initialConnectElapsedMs = Date.now() - readyAtMs;
    assert.ok(
      initialConnectElapsedMs >= DEFAULT_WSS_ENV_READY_TIMEOUT_MS - 250 &&
        initialConnectElapsedMs < 5_050,
      `Expected WSS fast-start connect right after ${DEFAULT_WSS_ENV_READY_TIMEOUT_MS}ms budget (before 8s shell timeout), got ${initialConnectElapsedMs}ms`,
    );

    const beforeRecovery = stack.gateway.nodeBridge.getNode(nodeId)!;
    const initialSessionId = beforeRecovery.sessionId;
    assert.deepEqual(beforeRecovery.runtimes, []);
    assert.equal(beforeRecovery.features?.includes(GIT_SYNC_FEATURE), false);
    assert.equal(beforeRecovery.capabilities?.includes('cli:codex'), false);
    const hasOnlineCodexNode = () =>
      stack.kernel.nodeRegistry
        .listNodes({ status: 'online' })
        .nodes.some((n) =>
          n.runtimes.some(
            (rt) => rt.agentType === 'codex' && rt.health === 'healthy' && rt.availableConcurrency > 0,
          ),
        );
    assert.equal(hasOnlineCodexNode(), false);

    // 2. Wait for background shell recovery to apply AND immediately push capability update via node.heartbeat
    //    (must complete well under the 15,000ms periodic heartbeat interval!)
    await waitForCondition(
      () => {
        const live = stack.gateway.nodeBridge.getNode(nodeId);
        return Boolean(
          live &&
            live.runtimes.some((rt) => rt.agentType === 'codex' && rt.health === 'healthy') &&
            live.features?.includes(GIT_SYNC_FEATURE) &&
            hasOnlineCodexNode(),
        );
      },
      15_000,
      20,
      `background recovery immediate WSS capability refresh (stderr=${stderrBuf})`,
    );
    const refreshedAtMs = Date.now();

    assert.ok(
      recoveryLoggedAtMs > 0,
      `Expected createSidecarEnvRecovery diagnostic log on stderr, got: ${stderrBuf}`,
    );
    const pushLatencyFromRecoveryLogMs = refreshedAtMs - recoveryLoggedAtMs;
    assert.ok(
      pushLatencyFromRecoveryLogMs < 1_200,
      `Expected millisecond-level proactive capability push after background recovery log (not 15s heartbeat), took ${pushLatencyFromRecoveryLogMs}ms`,
    );
    assert.ok(
      refreshedAtMs - readyAtMs < 16_000,
      `Expected full timeout + background recovery + WSS push well before 15s periodic heartbeat, total=${refreshedAtMs - readyAtMs}ms`,
    );

    const afterRecovery = stack.gateway.nodeBridge.getNode(nodeId)!;
    assert.equal(afterRecovery.sessionId, initialSessionId, 'Must update in-place without dropping WSS session');
    assert.ok(afterRecovery.features?.includes(GIT_SYNC_FEATURE));
    assert.ok(afterRecovery.features?.includes('sandbox:codex:workspace_write'));
    assert.ok(afterRecovery.capabilities?.includes('cli:codex'));
    assert.equal(afterRecovery.manifestRev, 5);
    assert.deepEqual(afterRecovery.capabilityManifest?.turnCapabilities, {
      codex: ['cli:codex'],
    });
    assert.equal(
      stack.kernel.nodeRegistry.getNode(nodeId)?.capabilities.includes('cli:codex'),
      true,
    );
  });

  it('cross-platform DesktopNodeWssSupervisor handles late envReady settlement (> envReadyTimeoutMs), createSidecarEnvRecovery callback, and immediate close() during envReady wait over real WSS', async (t: TestContext) => {
    const tmp = makeTempDirSync('leaf-env-sync-unit-');
    const cleanup = testCleanup(t);
    cleanup.defer(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 }));

    const homeDir = path.join(tmp, 'home');
    const guiEmptyBinDir = path.join(tmp, 'gui-empty-bin');
    const dataDir = path.join(tmp, 'data');
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(guiEmptyBinDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });
    const binDir = createFakeNvmCodexAndGitBinDir(tmp);
    // Windows process launches for the fake codex/git binaries are the subject of
    // this test. Keep unrelated Ollama/LM Studio probes deterministic and local so
    // Winsock retries to an unused port cannot delay the proactive heartbeat.
    const offlineLocalModelFetch = async (): Promise<Response> => new Response(null, { status: 503 });
    // Allow real process startup & cold @leaf/cli import under parallel Windows CI load,
    // still 4x-5x below the 60s periodic heartbeat so periodic ticks cannot mask a bug.
    const proactivePushBudgetMs = 12_000;
    const proactivePushWaitMs = 15_000;
    let loginPath = binDir;
    if (process.platform === 'win32') {
      const git = lookPath('git.exe');
      assert.ok(git, 'Git for Windows is required for the git-sync handshake');
      loginPath += path.delimiter + path.dirname(git);
    }

    const hellos: NodeHelloFrame[] = [];
    const heartbeats: Array<{ frame: NodeHeartbeatFrame; receivedAt: number }> = [];
    let onHelloInFlightHook: ((frame: NodeHelloFrame) => Promise<void>) | undefined;
    // Use 60s heartbeatIntervalMs so periodic heartbeats can never mask a missing proactive push
    const wssServer = new ControlPlaneWssServer({
      authenticate: () => true,
      heartbeatIntervalMs: 60_000,
      onBeforeHelloAck: async (_node: RegisteredNodeState, frame: NodeHelloFrame) => {
        await onHelloInFlightHook?.(frame);
      },
      onNodeRegistered: (_node: RegisteredNodeState, frame: NodeHelloFrame) => {
        hellos.push(frame);
      },
      onNodeHeartbeat: (_node: RegisteredNodeState, frame: NodeHeartbeatFrame) => {
        heartbeats.push({ frame, receivedAt: performance.now() });
      },
    });
    const { url } = await wssServer.listen();
    cleanup.defer(() => wssServer.close());

    // Part A: Hold envReady past the initial probe and handshake.
    const nodeIdLate = 'node-env-sync-late-envready';
    const configLate = path.join(dataDir, 'late-capabilities.json');
    seedPersistedCodexCapabilities(configLate, 4);
    const liveEnvLate = buildIsolatedChildEnv(tmp, {
      HOME: homeDir,
      USERPROFILE: homeDir,
      PATH: guiEmptyBinDir,
    });
    const lateEnvGate = deferred<void>();
    const supLate = new DesktopNodeWssSupervisor({
      url,
      nodeId: nodeIdLate,
      authToken: 'token-late',
      homeDir,
      dataDir,
      configPath: configLate,
      env: liveEnvLate,
      useDefaultRemoteExecutor: true,
      remoteTurnFetch: offlineLocalModelFetch,
      envReady: lateEnvGate.promise,
      envReadyTimeoutMs: 120,
      heartbeatIntervalMs: 60_000,
    });
    cleanup.defer(() => supLate.close());

    await supLate.waitUntilConnected();
    assert.equal(hellos.length, 1);
    assert.deepEqual(hellos[0]!.runtimes, []);
    assert.equal(hellos[0]!.features?.includes(GIT_SYNC_FEATURE), false);
    assert.equal(hellos[0]!.capabilities?.includes('cli:codex'), false);

    // Hydrate liveEnvLate in-place and settle lateEnvGate -> supervisor auto-triggers immediate refresh + heartbeat
    const lateSettledAt = performance.now();
    liveEnvLate.PATH = loginPath;
    lateEnvGate.resolve();

    await waitForCondition(
      () =>
        Boolean(
          wssServer
            .getNode(nodeIdLate)
            ?.runtimes.some((rt) => rt.agentType === 'codex' && rt.health === 'healthy') &&
            wssServer.getNode(nodeIdLate)?.features?.includes(GIT_SYNC_FEATURE),
        ),
      proactivePushWaitMs,
      15,
      'late envReady proactive capability push',
    );
    const lateHb = heartbeats.find(
      (h) => h.frame.nodeId === nodeIdLate && h.frame.runtimes.some((rt) => rt.agentType === 'codex'),
    );
    assert.ok(lateHb, 'Expected immediate node.heartbeat after late envReady settled');
    assert.ok(
      lateHb.receivedAt - lateSettledAt < proactivePushBudgetMs,
      `Expected prompt heartbeat push after late envReady (<${proactivePushBudgetMs}ms), took ${(lateHb.receivedAt - lateSettledAt).toFixed(1)}ms`,
    );
    assert.ok(wssServer.getNode(nodeIdLate)?.capabilities?.includes('cli:codex'));
    assert.equal(wssServer.getNode(nodeIdLate)?.manifestRev, 4);

    // Part B: Start without a profile, then apply the recovered environment.
    const nodeIdRec = 'node-env-sync-recovery-cb';
    const configRec = path.join(dataDir, 'rec-capabilities.json');
    seedPersistedCodexCapabilities(configRec, 7);
    const baseSnapshotRec = buildIsolatedChildEnv(tmp, {
      HOME: homeDir,
      USERPROFILE: homeDir,
      PATH: guiEmptyBinDir,
      LEAF_NODE_BIN: path.join(guiEmptyBinDir, path.basename(process.execPath)),
      LEAF_NODE_SOURCE: 'bundled',
    });
    const liveEnvRec: NodeJS.ProcessEnv = { ...baseSnapshotRec };
    const recController = new AbortController();
    cleanup.defer(() => recController.abort());

    let supRec: DesktopNodeWssSupervisor | null = null;
    const retryGate = deferred<Record<string, string>>();
    let shellCaptureCalls = 0;
    let recoveryFiredAt = 0;

    const recovery = createSidecarEnvRecovery({
      targetEnv: liveEnvRec,
      baseSnapshot: baseSnapshotRec,
      signal: recController.signal,
      onLog: () => {},
      onRecovered: () => {
        recoveryFiredAt = performance.now();
        void supRec?.notifyEnvHydrated();
      },
    });
    const envReadyRec = hydrateSidecarStartupEnv(baseSnapshotRec, {
      timeoutMs: 80,
      bypassCache: true,
      windowsPowerShellCapture: async () => null,
      backgroundRetry: { delayMs: 20, maxAttempts: 2 },
      launchctlPathProbe: async () => null,
      posixShellCapture: async () => ++shellCaptureCalls === 1 ? null : retryGate.promise,
      recovery,
    }).then((hydrated) => {
      applyHydratedSidecarEnv(liveEnvRec, baseSnapshotRec, hydrated, process.platform, {
        updateGlobalFetchProxy: false,
      });
    });

    supRec = new DesktopNodeWssSupervisor({
      url,
      nodeId: nodeIdRec,
      authToken: 'token-rec',
      homeDir,
      dataDir,
      configPath: configRec,
      env: liveEnvRec,
      useDefaultRemoteExecutor: true,
      remoteTurnFetch: offlineLocalModelFetch,
      envReady: envReadyRec,
      envReadyTimeoutMs: 500,
      heartbeatIntervalMs: 60_000,
    });
    cleanup.defer(() => supRec?.close());

    await supRec.waitUntilConnected();
    assert.deepEqual(wssServer.getNode(nodeIdRec)?.runtimes, []);
    assert.equal(wssServer.getNode(nodeIdRec)?.features?.includes(GIT_SYNC_FEATURE), false);

    assert.equal(liveEnvRec.PATH, guiEmptyBinDir);
    if (process.platform === 'win32') {
      // Windows probes profiles once. Feed a later PowerShell snapshot through
      // the same recovery callback without assuming a POSIX background retry.
      recovery.apply(await hydrateSidecarStartupEnv(baseSnapshotRec, {
        bypassCache: true,
        windowsPowerShellCapture: async () => ({ Path: loginPath }),
      }));
    } else {
      await waitForCondition(() => shellCaptureCalls >= 2, 1_500, 10, 'background retry started');
      retryGate.resolve({ PATH: loginPath });
    }
    await waitForCondition(() => recoveryFiredAt > 0, proactivePushWaitMs, 10, 'environment recovery');
    assert.equal(liveEnvRec.PATH, [loginPath, guiEmptyBinDir].join(path.delimiter));

    await waitForCondition(
      () =>
        Boolean(
          wssServer
            .getNode(nodeIdRec)
            ?.runtimes.some((rt) => rt.agentType === 'codex' && rt.health === 'healthy') &&
            wssServer.getNode(nodeIdRec)?.features?.includes(GIT_SYNC_FEATURE),
        ),
      proactivePushWaitMs,
      15,
      'createSidecarEnvRecovery -> notifyEnvHydrated WSS push',
    );
    const recHb = heartbeats.find(
      (h) => h.frame.nodeId === nodeIdRec && h.frame.runtimes.some((rt) => rt.agentType === 'codex'),
    );
    assert.ok(recHb, 'Expected immediate heartbeat after createSidecarEnvRecovery');
    assert.ok(
      recHb.receivedAt - recoveryFiredAt < proactivePushBudgetMs,
      `Expected prompt WSS push after createSidecarEnvRecovery (<${proactivePushBudgetMs}ms), took ${(recHb.receivedAt - recoveryFiredAt).toFixed(1)}ms`,
    );
    assert.ok(wssServer.getNode(nodeIdRec)?.capabilities?.includes('cli:codex'));
    assert.equal(wssServer.getNode(nodeIdRec)?.manifestRev, 7);

    // Part C: Calling close() while awaiting a long envReadyTimeoutMs cancels immediately without hanging
    const neverEnvReady = new Promise<void>(() => {});
    const supAbort = new DesktopNodeWssSupervisor({
      url,
      nodeId: 'node-env-sync-close-while-waiting',
      authToken: 'token-abort',
      homeDir,
      dataDir,
      configPath: path.join(dataDir, 'abort-capabilities.json'),
      env: buildIsolatedChildEnv(tmp, { HOME: homeDir, PATH: guiEmptyBinDir }),
      useDefaultRemoteExecutor: true,
      remoteTurnFetch: offlineLocalModelFetch,
      envReady: neverEnvReady,
      envReadyTimeoutMs: 15_000,
    });
    cleanup.defer(() => supAbort.close());
    supAbort.start();
    await new Promise((r) => setTimeout(r, 40));
    const closeStartedAt = performance.now();
    await supAbort.close();
    const closeElapsedMs = performance.now() - closeStartedAt;
    assert.ok(
      closeElapsedMs < 2_000,
      `Expected supervisor.close() to cancel pending envReady wait immediately (< 2000ms), took ${closeElapsedMs.toFixed(1)}ms`,
    );

    // Part D: Handshake-in-flight race (no persisted node-capabilities.json -> manifestRev === undefined):
    // notifyEnvHydrated() finishes AFTER node.hello is sent and BEFORE control.hello_ack arrives.
    const nodeIdInFlight = 'node-env-sync-hello-inflight';
    const liveEnvInFlight = buildIsolatedChildEnv(tmp, {
      HOME: homeDir,
      USERPROFILE: homeDir,
      PATH: guiEmptyBinDir,
    });
    const inFlightEnvGate = deferred<void>();
    const supInFlight = new DesktopNodeWssSupervisor({
      url,
      nodeId: nodeIdInFlight,
      authToken: 'token-inflight',
      homeDir,
      dataDir,
      configPath: path.join(dataDir, 'nonexistent-fresh-capabilities.json'),
      env: liveEnvInFlight,
      useDefaultRemoteExecutor: true,
      remoteTurnFetch: offlineLocalModelFetch,
      envReady: inFlightEnvGate.promise,
      envReadyTimeoutMs: 60,
      heartbeatIntervalMs: 60_000,
    });
    cleanup.defer(async () => {
      onHelloInFlightHook = undefined;
      await supInFlight.close();
    });

    onHelloInFlightHook = async (frame) => {
      if (frame.nodeId !== nodeIdInFlight) return;
      assert.equal(frame.manifestRev, undefined);
      assert.deepEqual(frame.runtimes, []);
      assert.equal(supInFlight.isConnected(), false);
      liveEnvInFlight.PATH = loginPath;
      inFlightEnvGate.resolve();
      await supInFlight.notifyEnvHydrated();
      assert.equal(supInFlight.isConnected(), false, 'Still awaiting control.hello_ack');
    };

    await supInFlight.waitUntilConnected();
    onHelloInFlightHook = undefined;

    await waitForCondition(
      () =>
        Boolean(
          wssServer
            .getNode(nodeIdInFlight)
            ?.runtimes.some((rt) => rt.agentType === 'codex' && rt.health === 'healthy') &&
            wssServer.getNode(nodeIdInFlight)?.features?.includes(GIT_SYNC_FEATURE),
        ),
      proactivePushWaitMs,
      15,
      'flushPendingOnConnected immediate heartbeat after in-flight hello_ack',
    );
  });
});

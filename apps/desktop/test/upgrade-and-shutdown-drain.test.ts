import assert from 'node:assert/strict';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadLeafUpConfig } from '../../../packages/cli/src/config.ts';
import { startLocalInlineStack } from '../../../packages/cli/src/local-inline.ts';
import {
  isProcessAlive,
  OAR_LAUNCHER_CTRL_DIR_PREFIX,
  probeKernelSocket,
  scrubLiveLeafEnv,
} from '../../../packages/platform/src/index.ts';
import { KernelClient } from '../../../packages/kernel/src/index.ts';
import {
  DesktopIpcClient,
  DesktopIpcServer,
  DesktopSidecarHost,
  HOST_BRIDGE_COMMANDS,
  HostBridgeError,
  SIDECAR_SHELL_METHODS,
  resolveDesktopIpcEndpoint,
  type DesktopUpdateStatus,
} from '../src/index.ts';
import { windowsTestEnv } from './helpers/tmp.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(TEST_DIR, '..');
const REPO_ROOT = path.resolve(DESKTOP_ROOT, '..', '..');
const TAURI_ROOT = path.join(DESKTOP_ROOT, 'src-tauri');
const LEAF_ENTRY = path.join(REPO_ROOT, 'packages/cli/bin', 'leaf.mjs');

function parseNsisDefine(source: string, name: string): number {
  const match = source.match(new RegExp(`^!define\\s+${name}\\s+(\\d+)\\s*$`, 'm'));
  assert.ok(match, `expected !define ${name} in installer-hooks.nsh`);
  return Number(match[1]);
}

async function waitForTruthy<T>(
  fn: () => Promise<T | false | null | undefined>,
  timeoutMs = 8_000,
  intervalMs = 30,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

async function waitForPredicate(check: () => boolean, timeoutMs = 8_000, intervalMs = 25): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`timed out after ${timeoutMs}ms`);
}

function waitForExit(
  child: ChildProcessWithoutNullStreams,
): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  return new Promise((resolve, reject) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve({ code: child.exitCode, signal: child.signalCode });
      return;
    }
    const onError = (error: Error) => {
      child.off('exit', onExit);
      reject(error);
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      child.off('error', onError);
      resolve({ code, signal });
    };
    child.once('error', onError);
    child.once('exit', onExit);
  });
}

describe('Windows NSIS upgrade-shutdown handshake and graceful update drain wiring', () => {
  it('NSIS installer-hooks.nsh keeps 6s fast idle exit while extending to >=180s busy/drain handshake without hard-killing QuitGuard', () => {
    const tauriConf = JSON.parse(
      fs.readFileSync(path.join(TAURI_ROOT, 'tauri.conf.json'), 'utf8'),
    ) as {
      identifier: string;
      bundle?: { windows?: { nsis?: { installerHooks?: string } } };
    };
    assert.equal(
      tauriConf.bundle?.windows?.nsis?.installerHooks,
      'windows/installer-hooks.nsh',
    );

    const hooksRaw = fs.readFileSync(
      path.join(TAURI_ROOT, 'windows', 'installer-hooks.nsh'),
      'utf8',
    );
    const expanded = hooksRaw.replaceAll('${BUNDLEID}', tauriConf.identifier);

    // Timing contract: fast 6s idle wait, generous >=180s busy/drain wait window.
    const pollMs = parseNsisDefine(hooksRaw, 'LEAF_SHUTDOWN_POLL_MS');
    const idlePolls = parseNsisDefine(hooksRaw, 'LEAF_SHUTDOWN_IDLE_POLLS');
    const busyPolls = parseNsisDefine(hooksRaw, 'LEAF_SHUTDOWN_BUSY_POLLS');
    assert.equal(pollMs, 100);
    assert.equal(idlePolls * pollMs, 8_500, 'idle wait must cover the 6.5s host shutdown budget plus 2s margin');
    assert.ok(
      busyPolls * pollMs >= 180_000,
      `busy/drain wait window must be >= 180,000ms so QuitGuard / active turns never collide at 6s (got ${busyPolls * pollMs}ms)`,
    );

    // All four session-local Win32 handshake events must be wired cleanly.
    for (const suffix of [
      'UpgradeShutdown',
      'UpgradeDeferred',
      'UpgradeCancelled',
      'UpgradeInstallerActive',
    ]) {
      assert.ok(
        expanded.includes(`Local\\${tauriConf.identifier}.${suffix}`),
        `installer-hooks.nsh must reference Local\\${tauriConf.identifier}.${suffix}`,
      );
    }

    // Must clear stale deferred/cancelled events before signaling UpgradeShutdown and
    // reset UpgradeShutdown before closing handles.
    const setShutdownIdx = hooksRaw.indexOf('kernel32::SetEvent(p r2)');
    const resetDeferredIdx = hooksRaw.indexOf('kernel32::ResetEvent(p r3)');
    const resetCancelledIdx = hooksRaw.indexOf('kernel32::ResetEvent(p r4)');
    const resetShutdownIdx = hooksRaw.indexOf('kernel32::ResetEvent(p r2)');
    assert.ok(setShutdownIdx > 0, 'must signal UpgradeShutdown via SetEvent');
    assert.ok(
      resetDeferredIdx > 0 && resetDeferredIdx < setShutdownIdx,
      'must reset stale UpgradeDeferred before signaling UpgradeShutdown',
    );
    assert.ok(
      resetCancelledIdx > 0 && resetCancelledIdx < setShutdownIdx,
      'must reset stale UpgradeCancelled before signaling UpgradeShutdown',
    );
    assert.ok(
      resetShutdownIdx > setShutdownIdx,
      'must reset UpgradeShutdown after polling completes',
    );

    // Must poll deferred/cancelled events, surface user-visible status, and abort cleanly
    // (silent-safe) instead of falling through to CheckIfAppIsRunning hard-kill.
    assert.ok(hooksRaw.includes('kernel32::WaitForSingleObject(p r4, i 0)'));
    assert.ok(hooksRaw.includes('kernel32::WaitForSingleObject(p r3, i 0)'));
    assert.ok(hooksRaw.includes('DetailPrint '));
    assert.ok(hooksRaw.includes('${Silent}'));
    assert.ok(hooksRaw.includes('/SD IDCANCEL'));
    assert.ok(hooksRaw.includes('Abort '));

    // Must close every opened/created Win32 event handle before returning or aborting.
    for (const reg of ['r2', 'r3', 'r4', 'r5']) {
      assert.ok(
        hooksRaw.includes(`kernel32::CloseHandle(p ${reg})`),
        `must close Win32 handle ${reg}`,
      );
    }

    // Both PREINSTALL and PREUNINSTALL hooks must invoke the shared macro.
    for (const hook of ['NSIS_HOOK_PREINSTALL', 'NSIS_HOOK_PREUNINSTALL']) {
      const start = hooksRaw.indexOf(`!macro ${hook}`);
      assert.ok(start >= 0, `missing !macro ${hook}`);
      const end = hooksRaw.indexOf('!macroend', start);
      const body = hooksRaw.slice(start, end);
      assert.ok(
        body.includes('!insertmacro LeafShutdownBeforeReplace'),
        `${hook} must invoke LeafShutdownBeforeReplace`,
      );
    }
  });

  it('sidecar.update_begin_drain supports externalInstaller drain + WSS setDraining/flushHeartbeat while keeping staged fail-closed contract', async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-upgrade-drain-'));
    const clientToServer = new PassThrough();
    const serverToClient = new PassThrough();

    const drainEvents: Array<{ draining: boolean; reason?: string }> = [];
    const heartbeats: Array<{ immediate?: boolean; status?: string; drainReason?: string }> = [];
    let remoteActiveTurns = 1;

    const host = new DesktopSidecarHost({
      nodeId: 'node-upgrade-win',
      nodeName: 'Windows Upgrade Node',
      homeDir: tmpDir,
      platform: 'win32',
      env: { HOME: tmpDir, USERPROFILE: tmpDir, PATH: '' },
      enableHotReloadWatcher: false,
      scanOptions: { skipLocalModels: true },
      wssClient: {
        updateCapabilities: () => {},
        setDraining: (draining, reason) => {
          drainEvents.push({ draining, ...(reason !== undefined ? { reason } : {}) });
        },
        flushHeartbeat: async (opts) => {
          heartbeats.push(opts ?? {});
          return true;
        },
        getActiveTurnCount: () => remoteActiveTurns,
      },
    });
    const server = new DesktopIpcServer({
      host,
      stdin: clientToServer,
      stdout: serverToClient,
    });
    const client = new DesktopIpcClient({
      readable: serverToClient,
      writable: clientToServer,
    });
    t.after(async () => {
      await client.close().catch(() => {});
      await server.close();
      await host.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    await server.start();

    // 1. Default in-app update drain without stageUpdate still fails closed.
    await assert.rejects(
      () => client.call(SIDECAR_SHELL_METHODS.updateBeginDrain),
      (err: unknown) => err instanceof HostBridgeError && err.code === 'fail_closed',
    );
    assert.equal(drainEvents.length, 0);

    // 2. External installer drain (NSIS / .deb / macOS swap) enters drain without stageUpdate.
    const drainingBusy = await client.call<DesktopUpdateStatus>(
      SIDECAR_SHELL_METHODS.updateBeginDrain,
      { externalInstaller: true },
    );
    assert.equal(drainingBusy.staged, null);
    assert.equal(drainingBusy.draining, true);
    assert.equal(drainingBusy.activeTaskCount, 1);
    assert.equal(drainingBusy.readyToRestart, false);
    assert.deepEqual(drainEvents.at(-1), { draining: true, reason: 'update_drain' });
    assert.deepEqual(heartbeats.at(-1), {
      immediate: true,
      status: 'draining',
      drainReason: 'update_drain',
    });

    // 3. Once remote active turns finish, update status reports readyToRestart = true.
    remoteActiveTurns = 0;
    const drainingIdle = await client.call<DesktopUpdateStatus>(
      SIDECAR_SHELL_METHODS.updateStatus,
    );
    assert.equal(drainingIdle.draining, true);
    assert.equal(drainingIdle.activeTaskCount, 0);
    assert.equal(drainingIdle.readyToRestart, true);

    // 4. Cancelling drain restores WSS online state and re-enables task dispatch.
    const cancelled = await client.call<DesktopUpdateStatus>(
      SIDECAR_SHELL_METHODS.updateCancelDrain,
    );
    assert.equal(cancelled.draining, false);
    assert.equal(cancelled.readyToRestart, false);
    assert.deepEqual(drainEvents.at(-1), { draining: false });
    assert.deepEqual(heartbeats.at(-1), { immediate: true, status: 'online' });
  });
});

describe('Desktop update-drain handoff and pending completions', () => {
  it('Sidecar external update drain allows worker -> root handoff to settle while blocking /api/say, reflects handoff activeTurnCount, and resumes on cancel', async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-drain-handoff-sidecar-'));
    const homeDir = path.join(tmpDir, 'home');
    const dataDir = path.join(tmpDir, 'data');
    const sidecarDir = path.join(tmpDir, 'sidecar');
    const sockPath = resolveDesktopIpcEndpoint({ explicit: path.join(tmpDir, 'sidecar.sock'), role: 'sidecar' }).address;
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(sidecarDir, { recursive: true });

    const env: NodeJS.ProcessEnv = {
      ...scrubLiveLeafEnv(process.env, [], ['FEISHU_']),
      HOME: homeDir,
      USERPROFILE: homeDir,
      LEAF_DATA_DIR: dataDir,
      LEAF_STATE_DB: path.join(dataDir, 'state.db'),
      LEAF_TRACES_DIR: path.join(dataDir, 'traces'),
      // Exercise per-stack IPC authentication on POSIX too. Windows always provisions it.
      LEAF_KERNEL_AUTH_TOKEN: randomUUID(),
      LEAF_KERNEL_SOCK: path.join(dataDir, 'kernel.sock'),
      LEAF_KERNEL_SOCKET: path.join(dataDir, 'kernel.sock'),
      LEAF_RUNNER_AUTO_DISPATCH: '1',
      LEAF_MODEL_PROVIDER: 'mock',
      LEAF_RUNNER_POLL_MS: '25',
      LEAF_SKIP_CLI_AUTH_PROBE: '1',
    };

    const config = loadLeafUpConfig(
      { mode: 'local', processModel: 'inline', dataDir, gatewayPort: 0, runnerCount: 1, runnerPollMs: 25 },
      env,
    );
    const stack = await startLocalInlineStack(config, env, true, { hydrate: async () => env });
    const gwUrl = stack.ready.gateway.url;

    const host = new DesktopSidecarHost({
      nodeId: 'node-drain-handoff-test',
      nodeName: 'Drain Handoff Node',
      homeDir: sidecarDir,
      platform: 'linux',
      env: { HOME: sidecarDir, USERPROFILE: sidecarDir, PATH: '' },
      enableHotReloadWatcher: false,
      scanOptions: { skipLocalModels: true },
    });
    const authToken = randomUUID();
    const server = new DesktopIpcServer({ host, socketPath: sockPath, authToken });
    const client = new DesktopIpcClient({ socketPath: sockPath, authToken });
    const kernelClient = new KernelClient(stack.ready.kernel.socketPath, {
      authToken: stack.ready.kernel.authToken,
    });

    t.after(async () => {
      await kernelClient.close().catch(() => {});
      await client.close().catch(() => {});
      await server.close().catch(() => {});
      await host.close().catch(() => {});
      await stack.stop().catch(() => {});
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    await waitForTruthy(async () => !stack.ready.runnerPending, 8_000, 25);
    await server.start();
    await client.connect();
    await kernelClient.connect();
    await client.call(SIDECAR_SHELL_METHODS.setGatewayUrl, { url: gwUrl, generation: 1 });

    await kernelClient.request({
      op: 'actor.upsert',
      actor: {
        id: 'del-drain-sidecar-worker',
        kind: 'worker',
        name: 'Sidecar Worker',
        parentId: 'root',
        status: 'idle',
      },
    });

    const listRounds = async (): Promise<number> => {
      const res = await fetch(`${gwUrl}/api/agents/root/rounds`);
      assert.equal(res.status, 200);
      const body = (await res.json()) as { rounds?: unknown[] };
      return Array.isArray(body.rounds) ? body.rounds.length : 0;
    };

    // 1. Begin external update drain -> blocks new /api/say
    const begin = await client.call<DesktopUpdateStatus>(SIDECAR_SHELL_METHODS.updateBeginDrain, {
      externalInstaller: true,
    });
    assert.equal(begin.draining, true);
    assert.equal(begin.activeTaskCount, 0);
    assert.equal(begin.readyToRestart, true);

    assert.equal(
      (
        await fetch(`${gwUrl}/api/say`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ text: 'blocked during external drain' }),
        })
      ).status,
      200,
    );
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(await listRounds(), 0);

    // 2. Worker completion report arrives during update_drain -> root wakes & settles cleanly
    await kernelClient.request({
      op: 'inbox.post',
      message: {
        targetActorId: 'root',
        senderId: 'del-drain-sidecar-worker',
        kind: 'message',
        readUrgency: 'now',
        payload: { text: 'worker report settled during external update drain' },
      },
    });
    await waitForTruthy(async () => ((await listRounds()) > 0 ? true : false), 8_000, 30);

    // Once settled, live update status and node status both reach 0 & readyToRestart=true
    const settled = await waitForTruthy(async () => {
      const st = await client.call<DesktopUpdateStatus>(SIDECAR_SHELL_METHODS.updateStatus);
      return st.draining && st.activeTaskCount === 0 && st.readyToRestart ? st : false;
    }, 8_000, 30);
    assert.equal(settled.readyToRestart, true);

    const roundsAfterHandoff = await listRounds();
    // 3. Cancel drain -> queued /api/say resumes cleanly
    assert.equal(
      (
        await fetch(`${gwUrl}/api/say`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ text: 'queued before cancel' }),
        })
      ).status,
      200,
    );
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(await listRounds(), roundsAfterHandoff);

    const cancelled = await client.call<DesktopUpdateStatus>(SIDECAR_SHELL_METHODS.updateCancelDrain);
    assert.equal(cancelled.draining, false);
    await waitForTruthy(async () => ((await listRounds()) > roundsAfterHandoff ? true : false), 8_000, 30);

    // 4. Handoff gap protection: even when /api/agents reports 0 busy actors momentarily,
    //    activeTurnCount from /api/desktop/update-drain keeps activeTaskCount >= 1 and readyToRestart=false
    let gatewayDrainTurns = 1;
    const mockGw = http.createServer((req, res) => {
      if (req.url?.startsWith('/api/desktop/update-drain')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, draining: true, activeTurnCount: gatewayDrainTurns }));
        return;
      }
      if (req.url?.startsWith('/api/agents')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ agents: [] }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, settings: {} }));
    });
    await new Promise<void>((resolve) => mockGw.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise<void>((resolve) => mockGw.close(() => resolve())));
    const mockPort = (mockGw.address() as { port: number }).port;
    await client.call(SIDECAR_SHELL_METHODS.setGatewayUrl, {
      url: `http://127.0.0.1:${mockPort}`,
      generation: 2,
    });

    const drainingGap = await client.call<DesktopUpdateStatus>(SIDECAR_SHELL_METHODS.updateBeginDrain, {
      externalInstaller: true,
    });
    assert.equal(drainingGap.draining, true);
    assert.equal(drainingGap.activeTaskCount, 1);
    assert.equal(drainingGap.readyToRestart, false);

    const nodeDuringGap = await client.call<{ activeTaskCount: number; activeTaskCountKnown?: boolean }>(
      HOST_BRIDGE_COMMANDS.getNodeStatus,
    );
    assert.equal(nodeDuringGap.activeTaskCount, 1);
    assert.equal(nodeDuringGap.activeTaskCountKnown, true);

    gatewayDrainTurns = 0;
    const drainedClean = await client.call<DesktopUpdateStatus>(SIDECAR_SHELL_METHODS.updateStatus);
    assert.equal(drainedClean.draining, true);
    assert.equal(drainedClean.activeTaskCount, 0);
    assert.equal(drainedClean.readyToRestart, true);
  });

  it('pending CAS completion remains an active desktop task for update status, node status, and window close', async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-pending-completion-'));
    let pendingCompletions = 1;
    const host = new DesktopSidecarHost({
      nodeId: 'node-pending-cas-test',
      nodeName: 'Pending CAS Node',
      homeDir: tmpDir,
      dataDir: tmpDir,
      platform: 'linux',
      env: { HOME: tmpDir, USERPROFILE: tmpDir, PATH: '' },
      enableHotReloadWatcher: false,
      hideOnClose: false,
      online: true,
      wssClient: {
        updateCapabilities() {},
        async flushHeartbeat() {
          return true;
        },
        getActiveTurnCount: () => 0,
        getPendingCompletionCount: () => pendingCompletions,
      },
    });
    t.after(async () => {
      await host.close().catch(() => {});
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const draining = host.beginUpdateDrain({ externalInstaller: true });
    assert.equal(draining.activeTaskCount, 1);
    assert.equal(draining.readyToRestart, false);

    const nodeStatus = await host.getNodeStatus();
    assert.equal(nodeStatus.activeTaskCount, 1);
    const close = host.handleWindowCloseRequested();
    assert.equal(close.shouldExitProcess, false);

    pendingCompletions = 0;
    const drained = await host.getLiveUpdateStatus();
    assert.equal(drained.activeTaskCount, 0);
    assert.equal(drained.readyToRestart, true);
  });
});

describe('Tauri local-inline shutdown budget', () => {
  it('aborts a slow in-flight turn on drain timeout and exits within the Tauri grace period', async (t) => {
    const inlineBudgetMs = 5_000;
    const hostBudgetMs = 5_500;

    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-inline-shutdown-'));
    const home = path.join(root, 'home');
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });
    const dbPath = path.join(dataDir, 'state.db');

    // Hold the HTTP response open until the inline runner aborts its model request.
    let modelInFlight = false;
    const model = http.createServer((req, res) => {
      req.resume();
      if (req.method !== 'POST' || req.url?.split('?')[0] !== '/v1/messages') {
        res.writeHead(404).end();
        return;
      }
      modelInFlight = true;
      res.once('close', () => {
        modelInFlight = false;
      });
    });
    let child: ChildProcessWithoutNullStreams | undefined;
    t.after(async () => {
      if (child?.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
        await waitForExit(child).catch(() => {});
      }
      model.close();
      model.closeAllConnections();
      fs.rmSync(root, { recursive: true, force: true });
    });
    await new Promise<void>((resolve) => model.listen(0, '127.0.0.1', resolve));
    const address = model.address();
    assert.ok(address && typeof address !== 'string');
    fs.writeFileSync(
      path.join(dataDir, 'provider-keys.json'),
      JSON.stringify({
        version: 1,
        providers: {
          custom: {
            model: 'slow-test-model',
            apiMode: 'anthropic',
            apiKey: 'loopback-test-key',
            baseUrl: `http://127.0.0.1:${address.port}/v1`,
          },
        },
      }),
      { mode: 0o600 },
    );
    const env: NodeJS.ProcessEnv = {
      ...windowsTestEnv(home, root),
      HOME: home,
      PATH: process.env.PATH ?? '',
      TMPDIR: root,
      LEAF_DATA_DIR: dataDir,
      LEAF_MODE: 'local',
      LEAF_TEST_FORCE_DRIVER: 'api',
      LEAF_PI_AI_PATH: path.join(REPO_ROOT, 'test/conformance/loopback-pi-ai-shim.mjs'),
      LEAF_SKIP_CLI_AUTH_PROBE: '1',
      LEAF_SKIP_SHELL_ENV_HYDRATION: '1',
      LEAF_TEST_FAST_SQLITE: '1',
      LEAF_RUNNER_AUTO_DISPATCH: '1',
      LEAF_RUNNER_POLL_MS: '20',
      LEAF_SHUTDOWN_ON_STDIN_EOF: '1',
      LEAF_SHUTDOWN_TIMEOUT_MS: String(inlineBudgetMs),
      LEAF_CONSOLE_DIST_DIR: 'none',
    };
    child = spawn(
      process.execPath,
      [
        LEAF_ENTRY,
        'up',
        '--mode',
        'local',
        '--process-model',
        'inline',
        '--host',
        '127.0.0.1',
        '--port',
        '0',
        '--json',
        '--data-dir',
        dataDir,
        '--shutdown-timeout-ms',
        String(inlineBudgetMs),
      ],
      { cwd: REPO_ROOT, env, stdio: ['pipe', 'pipe', 'pipe'] },
    );
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    let ready: { gateway?: { url?: string }; kernel?: { socketPath?: string } } | undefined;
    let stdoutBuffer = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdoutBuffer += chunk;
      for (const line of stdoutBuffer.split(/\r?\n/).slice(0, -1)) {
        try {
          const event = JSON.parse(line) as {
            event?: string;
            gateway?: { url?: string };
            kernel?: { socketPath?: string };
          };
          if (event.event === 'leaf.ready') ready = event;
        } catch {
          // Ignore non-JSON diagnostics on the child stdout stream.
        }
      }
      stdoutBuffer = stdoutBuffer.slice(stdoutBuffer.lastIndexOf('\n') + 1);
    });

    // Windows CI can spend ~12s cold-starting the bundled Node/OAR gateway
    // before it emits leaf.ready while the desktop shard is under NTFS load.
    await waitForPredicate(
      () => Boolean(ready?.gateway?.url),
      process.platform === 'win32' ? 25_000 : 15_000,
    );
    const gatewayUrl = ready!.gateway!.url!;
    const say = await fetch(`${gatewayUrl}/api/say`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'slow in-flight turn during inline shutdown' }),
    });
    assert.equal(say.status, 200);

    try {
      // The first API turn starts execd and two bundled Pi/OAR child processes.
      // Windows CI's concurrent NTFS/Defender load can put that cold path above
      // the old 8s default. The shutdown grace contract is asserted below.
      await waitForPredicate(() => modelInFlight, process.platform === 'win32' ? 30_000 : 15_000);
    } catch (cause) {
      let attempts: unknown[] = [];
      try {
        if (fs.existsSync(dbPath)) {
          const diagnosticDb = new DatabaseSync(dbPath, { readOnly: true });
          attempts = diagnosticDb
            .prepare('SELECT attempt_id, status, failure_reason, settled_at FROM turn_attempts ORDER BY attempt_id')
            .all();
          diagnosticDb.close();
        }
      } catch (dbError) {
        attempts = [{ diagnosticError: dbError instanceof Error ? dbError.message : String(dbError) }];
      }
      const message = cause instanceof Error ? cause.message : String(cause);
      throw new Error(`${message}; stderr=${stderr}; turn_attempts=${JSON.stringify(attempts)}`, { cause });
    }
    const db = new DatabaseSync(dbPath, { readOnly: true });
    const running = db
      .prepare("SELECT attempt_id FROM turn_attempts WHERE actor_id = 'root' AND status = 'running'")
      .get();
    db.close();
    assert.ok(running, 'the root turn must be running at shutdown');

    // Capture both sides of the live envelope before its private directory is removed.
    const controls = fs.readdirSync(root)
      .filter(name => name.startsWith(OAR_LAUNCHER_CTRL_DIR_PREFIX))
      .map(name => {
        const { launcherPid, pid }: { launcherPid: number; pid: number } =
          JSON.parse(fs.readFileSync(path.join(root, name, 'meta.json'), 'utf8'));
        return { name, launcherPid, pid };
      });
    const pids = controls.flatMap(({ launcherPid, pid }) => [launcherPid, pid]);
    assert.ok(pids.length >= 2 && pids.every(isProcessAlive), 'expected a live Pi launcher and child');
    const runtimeState = path.join(dataDir, 'run', 'local-inline.json');
    const walPath = `${dbPath}-wal`;
    const shutdownSnapshot = () => JSON.stringify({
      modelInFlight,
      controls: controls.map(({ name, launcherPid, pid }) => ({
        eofMarkerPresent: fs.existsSync(path.join(root, name, 'spec.json.eof')),
        launcherAlive: isProcessAlive(launcherPid),
        piAlive: isProcessAlive(pid),
      })),
      runtimeStatePresent: fs.existsSync(runtimeState),
      walBytes: fs.statSync(walPath, { throwIfNoEntry: false })?.size ?? 0,
    });

    const shutdownStartedAt = performance.now();
    // Release the pipe handle after flushing, as the Tauri host does by dropping ChildStdin.
    const stdin = child.stdin;
    stdin.end(() => stdin.destroy());
    // Windows uses stdin EOF alone. Node's child.kill('SIGTERM') would terminate it immediately.
    if (process.platform !== 'win32') {
      await new Promise((resolve) => setTimeout(resolve, 20));
      child.kill('SIGTERM');
    }
    let killThresholdTimer: ReturnType<typeof setTimeout> | undefined;
    const exit = await Promise.race([
      waitForExit(child),
      new Promise<never>((_, reject) => {
        killThresholdTimer = setTimeout(
          () => reject(new Error(`SIGKILL threshold exceeded. shutdown=${shutdownSnapshot()} stderr=${stderr}`)),
          hostBudgetMs - (performance.now() - shutdownStartedAt),
        );
      }),
    ]);
    if (killThresholdTimer !== undefined) clearTimeout(killThresholdTimer);
    const elapsedMs = performance.now() - shutdownStartedAt;
    t.diagnostic(`Inline shutdown took ${Math.round(elapsedMs)}ms of ${hostBudgetMs}ms host grace`);
    assert.equal(exit.signal, null, `local-inline must exit normally, got ${JSON.stringify(exit)}\n${stderr}`);
    assert.equal(exit.code, 0);
    // The 5s budget reserves 1s for teardown and 1.5s for abort after the drain.
    assert.ok(elapsedMs >= 2_500 - 20, `shutdown skipped the drain window (${elapsedMs}ms)`);
    assert.ok(elapsedMs < inlineBudgetMs, `shutdown took ${elapsedMs}ms, over ${inlineBudgetMs}ms inline budget`);
    assert.deepEqual(pids.filter(isProcessAlive), [], 'Pi launcher or child survived inline shutdown');

    assert.equal(fs.existsSync(runtimeState), false);
    assert.equal(await probeKernelSocket(ready!.kernel!.socketPath!), 'missing');
    assert.equal(
      fs.existsSync(walPath) && fs.statSync(walPath).size > 0,
      false,
      'SQLite WAL must be checkpointed before exit',
    );

    const finalDb = new DatabaseSync(dbPath, { readOnly: true });
    const attempts = finalDb
      .prepare('SELECT attempt_id, status, failure_reason, settled_at FROM turn_attempts')
      .all();
    const actor = finalDb.prepare("SELECT status FROM actors WHERE id = 'root'").get();
    finalDb.close();
    assert.equal(attempts.length, 1, JSON.stringify(attempts));
    const attempt = attempts[0]!;
    assert.equal(attempt.attempt_id, running.attempt_id);
    assert.equal(attempt.status, 'interrupted');
    assert.equal(attempt.failure_reason, 'drain_timeout');
    assert.ok(typeof attempt.settled_at === 'number' && attempt.settled_at > 0);
    assert.ok(actor && actor.status !== 'running', `root actor remained running: ${JSON.stringify(actor)}`);
  });
});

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
import { probeKernelSocket, scrubLiveLeafEnv } from '../../../packages/platform/src/index.ts';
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
const TAURI_SRC = path.join(TAURI_ROOT, 'src');
const LEAF_ENTRY = path.join(REPO_ROOT, 'packages/cli/bin', 'leaf.mjs');
const TAURI_LOCAL_RUNTIME = path.join(TAURI_SRC, 'local_runtime.rs');
const TAURI_LIB = path.join(TAURI_SRC, 'lib.rs');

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

function parseRustMillis(source: string, name: string): number {
  const match = source.match(new RegExp(`${name}: u64 = ([0-9_]+)`));
  assert.ok(match, `Rust source must define ${name}`);
  return Number(match[1]!.replaceAll('_', ''));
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

  it('Rust desktop host wires WindowsUpgradeCoordinator, drain-watcher, and sidecar update drain across upgrade & cancel paths', () => {
    const platformWin = fs.readFileSync(
      path.join(TAURI_ROOT, 'src', 'platform_windows.rs'),
      'utf8',
    );
    const sidecarRs = fs.readFileSync(path.join(TAURI_ROOT, 'src', 'sidecar.rs'), 'utf8');
    const libRs = fs.readFileSync(path.join(TAURI_ROOT, 'src', 'lib.rs'), 'utf8');
    const macUpgradeRs = fs.readFileSync(
      path.join(TAURI_ROOT, 'src', 'macos_upgrade.rs'),
      'utf8',
    );

    // platform_windows.rs exposes all 4 event helpers + coordinator + installer liveness probe.
    for (const sym of [
      'fn upgrade_event_name',
      'fn upgrade_deferred_event_name',
      'fn upgrade_cancelled_event_name',
      'fn upgrade_installer_active_event_name',
      'pub struct WindowsUpgradeCoordinator',
      'fn is_upgrade_installer_active',
    ]) {
      assert.ok(platformWin.includes(sym), `platform_windows.rs missing ${sym}`);
    }

    // sidecar.rs wires bounded RPC methods and reconnect sync for update drain.
    for (const sym of [
      '"sidecar.update_begin_drain"',
      '"sidecar.update_cancel_drain"',
      'pub async fn begin_update_drain',
      'pub async fn cancel_update_drain',
      'fn maybe_sync_update_drain',
    ]) {
      assert.ok(sidecarRs.includes(sym), `sidecar.rs missing ${sym}`);
    }

    // lib.rs wires update drain on Windows NSIS upgrade, Linux SIGUSR1 / restart, and cancel/confirm quit.
    assert.ok(libRs.includes('pub windows_upgrade: Arc<platform_windows::WindowsUpgradeCoordinator>'));
    assert.ok(libRs.includes('check_sidecar.begin_update_drain().await'));
    assert.ok(libRs.includes('check_upgrade.mark_deferred(generation)'));
    assert.ok(libRs.includes('platform_windows::is_upgrade_installer_active'));
    assert.ok(libRs.includes('drain_sidecar.cancel_update_drain().await'));
    assert.ok(libRs.includes('state.windows_upgrade.mark_cancelled()'));
    assert.ok(libRs.includes('state.sidecar.cancel_update_drain().await'));
    assert.ok(libRs.includes('state.windows_upgrade.mark_completed()'));
    assert.ok(libRs.includes('sidecar.begin_update_drain().await'));
    assert.ok(libRs.includes('state.sidecar.begin_update_drain().await'));

    // macOS bundle-replacement path also enters and cancels update drain symmetrically.
    assert.ok(macUpgradeRs.includes('sidecar.begin_update_drain().await'));
    assert.ok(macUpgradeRs.includes('sidecar.cancel_update_drain().await'));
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

describe('Desktop update-drain handoff settling, Linux/macOS drain watchers, and macOS focus upgrade detection', () => {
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

  it('Rust host defers drain until restart cutover/confirmation, monitors Linux/macOS drain completion & timeout, and hooks throttled macOS WindowEvent::Focused(true)', () => {
    const libRs = fs.readFileSync(path.join(TAURI_SRC, 'lib.rs'), 'utf8');
    const macUpgradeRs = fs.readFileSync(path.join(TAURI_SRC, 'macos_upgrade.rs'), 'utf8');

    // Linux SIGUSR1: probes live tasks before calling begin_update_drain, and cancels drain if busy
    const sigusr1Idx = libRs.indexOf('quit_guard.set_linux_relaunch(true);');
    assert.ok(sigusr1Idx > 0, 'missing SIGUSR1 handler in lib.rs');
    const sigusr1Block = libRs.slice(sigusr1Idx, sigusr1Idx + 1600);
    const probeIdx = sigusr1Block.indexOf('query_live_active_tasks');
    const beginDrainIdx = sigusr1Block.indexOf('sidecar.begin_update_drain().await');
    assert.ok(probeIdx > 0 && beginDrainIdx > probeIdx, 'SIGUSR1 must probe active tasks before engaging update_drain');
    assert.ok(
      sigusr1Block.includes('sidecar.cancel_update_drain().await'),
      'SIGUSR1 idle cutover race must cancel update_drain immediately if a task started',
    );

    // Linux confirmed restart drain watcher + cancellation + timeout cleanup
    for (const sym of [
      'pub struct PackageUpgradeDrainCoordinator',
      'async fn poll_package_upgrade_drain_until_idle',
      'fn spawn_package_upgrade_drain_watcher',
      'state.package_upgrade.begin_drain()',
      'state.package_upgrade.mark_completed()',
      'state.package_upgrade.cancel()',
      'UpgradeDrainWatchOutcome::TimedOut',
    ]) {
      assert.ok(libRs.includes(sym), `lib.rs missing ${sym}`);
    }

    // Windows safety net when installer exits before drain watcher starts
    assert.ok(
      libRs.includes('Windows installer exited before drain watcher started; cancelling update drain'),
      'lib.rs must cancel update_drain if Windows installer exits before watcher spawns',
    );

    // macOS: probes active tasks BEFORE begin_update_drain so prompt open never freezes runner,
    // and runs bounded confirmed drain wait before restarting (cancelling drain on abort/dismiss)
    const flowIdx = macUpgradeRs.indexOf('fn spawn_upgrade_flow');
    const flowEndIdx = macUpgradeRs.indexOf('pub(super) fn restart_if_updated', flowIdx);
    assert.ok(flowIdx > 0 && flowEndIdx > flowIdx, 'macos_upgrade.rs missing spawn_upgrade_flow');
    const flowBlock = macUpgradeRs.slice(flowIdx, flowEndIdx);
    const macProbeIdx = flowBlock.indexOf('query_live_active_tasks');
    const macBeginIdx = flowBlock.indexOf('sidecar.begin_update_drain().await');
    assert.ok(
      macProbeIdx > 0 && macBeginIdx > macProbeIdx,
      'macos_upgrade.rs must probe active tasks before engaging update_drain',
    );
    assert.ok(
      flowBlock.includes('wait_for_macos_confirmed_drain'),
      'macos_upgrade.rs must monitor confirmed drain completion before restarting',
    );
    assert.ok(
      flowBlock.includes('record_focus_dismiss_at'),
      'macos_upgrade.rs must record focus dismiss cooldown when user clicks later',
    );

    // macOS WindowEvent::Focused(true) throttled low-overhead bundle detection
    assert.ok(
      libRs.includes('WindowEvent::Focused(true)') && libRs.includes('macos_upgrade::check_on_window_focus'),
      'lib.rs on_window_event must hook WindowEvent::Focused(true) into macos_upgrade::check_on_window_focus',
    );
    for (const sym of [
      'FOCUS_CHECK_MIN_INTERVAL',
      'FOCUS_DISMISS_COOLDOWN',
      'fn needs_full_update_scan',
      'fn try_claim_focus_probe_at',
      'fn focus_check_at',
      'pub(super) fn check_on_window_focus',
    ]) {
      assert.ok(macUpgradeRs.includes(sym), `macos_upgrade.rs missing ${sym}`);
    }
  });
});

describe('Tauri local-inline shutdown budget', () => {
  it('aborts a slow in-flight turn on drain timeout and exits within the Tauri grace period', async (t) => {
    const rust = fs.readFileSync(TAURI_LOCAL_RUNTIME, 'utf8');
    const lib = fs.readFileSync(TAURI_LIB, 'utf8');
    const inlineBudgetMs = parseRustMillis(rust, 'LOCAL_RUNTIME_SHUTDOWN_TIMEOUT_MS');
    const exitMarginMs = parseRustMillis(rust, 'LOCAL_RUNTIME_SHUTDOWN_EXIT_MARGIN_MS');
    const hostBudgetMs = inlineBudgetMs + exitMarginMs;
    const totalHostBudgetMs = parseRustMillis(lib, 'EXIT_SHUTDOWN_MAX_BLOCK_MS');

    assert.equal(inlineBudgetMs, 5_000);
    assert.equal(hostBudgetMs, 5_500);
    assert.match(
      rust,
      /LOCAL_RUNTIME_GRACEFUL_EXIT_TIMEOUT_MS: u64 =\s*\n?\s*LOCAL_RUNTIME_SHUTDOWN_TIMEOUT_MS\s*\+\s*LOCAL_RUNTIME_SHUTDOWN_EXIT_MARGIN_MS/,
    );
    assert.ok(totalHostBudgetMs >= hostBudgetMs + 1_000, 'total host budget must retain kill/reap headroom');
    assert.match(rust, /\.arg\("--shutdown-timeout-ms"\)/);
    assert.match(rust, /\.env\(\s*"LEAF_SHUTDOWN_TIMEOUT_MS"/s);
    assert.match(rust, /compute_bounded_shutdown_grace[\s\S]*saturating_sub/);
    assert.match(lib, /EXIT_SHUTDOWN_MAX_BLOCK_MS: u64 = 6_500/);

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
      if (req.method !== 'POST' || req.url !== '/v1/messages') {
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

    await waitForPredicate(() => Boolean(ready?.gateway?.url), 15_000);
    const gatewayUrl = ready!.gateway!.url!;
    const say = await fetch(`${gatewayUrl}/api/say`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'slow in-flight turn during inline shutdown' }),
    });
    assert.equal(say.status, 200);

    await waitForPredicate(() => modelInFlight);
    const db = new DatabaseSync(dbPath, { readOnly: true });
    const running = db
      .prepare("SELECT attempt_id FROM turn_attempts WHERE actor_id = 'root' AND status = 'running'")
      .get();
    db.close();
    assert.ok(running, 'the root turn must be running at shutdown');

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
          () => reject(new Error(`SIGKILL threshold exceeded. stderr=${stderr}`)),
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
    assert.ok(elapsedMs < hostBudgetMs, `shutdown took ${elapsedMs}ms, over ${hostBudgetMs}ms host budget`);

    assert.equal(fs.existsSync(path.join(dataDir, 'run', 'local-inline.json')), false);
    assert.equal(await probeKernelSocket(ready!.kernel!.socketPath!), 'missing');
    const walPath = `${dbPath}-wal`;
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

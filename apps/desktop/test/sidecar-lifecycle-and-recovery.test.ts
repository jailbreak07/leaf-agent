import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadLeafUpConfig } from '../../../packages/cli/src/config.ts';
import { verifyBundledNode } from '../scripts/node-target.mjs';
import { resolveWindowCloseEffect } from '../src/lifecycle.ts';
import { startLocalInlineStack } from '../../../packages/cli/src/local-inline.ts';
import {
  bundleDesktopSidecar,
  SIDECAR_CLI_REMOTE_SPECIFIER,
  SIDECAR_EXTERNAL_RUNTIME_DEPS,
} from '../scripts/bundle-sidecar.mjs';
import {
  computeFileSha256,
  maybeStripLinuxElfBinary,
  prepareBundledNode,
} from '../scripts/prepare-tauri-build.mjs';
import {
  DesktopIpcClient,
  DesktopIpcServer,
  DesktopSidecarHost,
  HOST_BRIDGE_COMMANDS,
  HostBridgeError,
  SIDECAR_SHELL_METHODS,
  resolveDesktopIpcEndpoint,
  type CapabilityConfig,
  type DesktopUpdateStatus,
  type HostBridgeEvent,
  type WindowCraftState,
} from '../src/index.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(TEST_DIR, '..');
const REPO_ROOT = path.resolve(DESKTOP_ROOT, '..', '..');
const SRC_TAURI_SRC = path.join(DESKTOP_ROOT, 'src-tauri', 'src');

async function waitFor<T>(
  check: () => Promise<T | false | null | undefined> | T | false | null | undefined,
  timeoutMs = 5_000,
  pollMs = 40,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await check();
    if (val) return val;
    await new Promise((r) => setTimeout(r, pollMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

function buildIsolatedEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (
      v !== undefined &&
      !/^(?:LEAF_|MAGPIE_|PI_PLUS_|FEISHU_|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY|HOSTNAME)/i.test(k)
    ) {
      env[k] = v;
    }
  }
  return { ...env, ...extra };
}


describe('Linux tray close and isolated hotkey state', () => {
  it('hides Linux main window only when tray and hideOnClose are both confirmed', () => {
    assert.equal(resolveWindowCloseEffect({ platform: 'linux', trayAvailable: true, hideOnClose: true }), 'hide');
    assert.equal(resolveWindowCloseEffect({ platform: 'linux', trayAvailable: false, hideOnClose: true }), 'quit');
    assert.equal(resolveWindowCloseEffect({ platform: 'linux', trayAvailable: true, hideOnClose: false }), 'quit');
    assert.equal(resolveWindowCloseEffect({ platform: 'linux', trayAvailable: true, hideOnClose: null }), 'unknown');
  });

  it('does not expose an unregistered global panic shortcut for an isolated sidecar', async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-sidecar-isolated-hotkey-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const host = new DesktopSidecarHost({
      nodeId: 'node-isolated',
      nodeName: 'Isolated',
      platform: 'linux',
      homeDir: tmp,
      configPath: path.join(tmp, 'node-capabilities.json'),
      auditLogPath: path.join(tmp, 'node-audit.jsonl'),
      enableHotReloadWatcher: false,
      env: buildIsolatedEnv({ HOME: tmp, PATH: '', LEAF_ISOLATED_INSTANCE: '1' }),
    });
    t.after(() => host.close());
    const cfg = await host.getCapabilityConfig();
    assert.equal(cfg.desktopControl.panicHotkey, '未绑定');
    assert.notEqual(cfg.desktopControl.panicHotkeyRegistered, false);
  });
});
describe('Desktop Sidecar unbind, pause crash-recovery, truthful panic abort, and update-drain local runner pause', () => {
  it('1. unbinding local runtime clears bound URL and stale local LEAF_GATEWAY_URL so reused-port instance is never hit by panic/pause', async (t) => {
    const dirA = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-sidecar-unbind-a-'));
    const dirB = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-sidecar-unbind-b-'));
    const sidecarDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-sidecar-unbind-sc-'));
    const priorGatewayUrl = process.env.LEAF_GATEWAY_URL;
    const priorIsolated = process.env.LEAF_ISOLATED_INSTANCE;
    delete process.env.LEAF_GATEWAY_URL;
    delete process.env.LEAF_ISOLATED_INSTANCE;

    const envA = { HOME: dirA, PATH: '', LEAF_MODE: 'local', LEAF_TEST_FAST_SQLITE: '1' };
    const stackA = await startLocalInlineStack(
      loadLeafUpConfig({ mode: 'local', processModel: 'inline', dataDir: dirA, gatewayPort: 0, runnerCount: 0 }, envA),
      envA,
      true,
    );
    const urlA = stackA.ready.gateway.url;
    const portA = new URL(urlA).port;

    const sockPath = resolveDesktopIpcEndpoint({
      explicit: path.join(sidecarDir, 'sidecar.sock'),
      role: 'sidecar',
    }).address;
    const host: DesktopSidecarHost = new DesktopSidecarHost({
      homeDir: sidecarDir,
      configPath: path.join(sidecarDir, 'node-capabilities.json'),
      auditLogPath: path.join(sidecarDir, 'audit.jsonl'),
      enableHotReloadWatcher: false,
      scanOptions: { skipLocalModels: true },
    });
    const server = new DesktopIpcServer({ host, socketPath: sockPath });
    const client = new DesktopIpcClient({ socketPath: sockPath, authToken: server.authToken! });

    let stackB: Awaited<ReturnType<typeof startLocalInlineStack>> | null = null;
    t.after(async () => {
      await client.close().catch(() => {});
      await server.close().catch(() => {});
      await host.close().catch(() => {});
      await stackA.stop().catch(() => {});
      if (stackB) await stackB.stop().catch(() => {});
      if (priorGatewayUrl === undefined) delete process.env.LEAF_GATEWAY_URL;
      else process.env.LEAF_GATEWAY_URL = priorGatewayUrl;
      if (priorIsolated === undefined) delete process.env.LEAF_ISOLATED_INSTANCE;
      else process.env.LEAF_ISOLATED_INSTANCE = priorIsolated;
      fs.rmSync(dirA, { recursive: true, force: true });
      fs.rmSync(dirB, { recursive: true, force: true });
      fs.rmSync(sidecarDir, { recursive: true, force: true });
    });

    await server.start();
    await client.connect();

    // Bind instance A in default (non-isolated) mode
    const bindAck = await client.call<{ ok: boolean; gatewayUrl: string | null; generation: number }>(
      SIDECAR_SHELL_METHODS.setGatewayUrl,
      { url: urlA, generation: 1 },
    );
    assert.deepEqual(bindAck, { ok: true, gatewayUrl: urlA, generation: 1 });
    assert.equal(process.env.LEAF_GATEWAY_URL, urlA);
    assert.equal(host.getGatewayUrl(), urlA);

    // Instance A exits; Rust sends unbind `{ url: "", generation: 2 }`
    await stackA.stop();
    const unbindAck = await client.call<{ ok: boolean; gatewayUrl: string | null; generation: number }>(
      SIDECAR_SHELL_METHODS.setGatewayUrl,
      { url: '', generation: 2 },
    );
    assert.deepEqual(unbindAck, { ok: true, gatewayUrl: null, generation: 2 });
    assert.equal(host.getGatewayUrl(), null);
    assert.equal(process.env.LEAF_GATEWAY_URL, undefined);

    // Independent instance B starts and reuses A's exact port
    const envB = { HOME: dirB, PATH: '', LEAF_MODE: 'local', LEAF_TEST_FAST_SQLITE: '1' };
    stackB = await startLocalInlineStack(
      loadLeafUpConfig(
        { mode: 'local', processModel: 'inline', dataDir: dirB, gatewayPort: Number(portA), runnerCount: 0 },
        envB,
      ),
      envB,
      true,
    );
    assert.equal(stackB.ready.gateway.url, urlA);

    // Enqueue a message on B's root actor
    const sayB = await fetch(`${urlA}/api/say`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'instance B queued message' }),
    });
    assert.equal(sayB.status, 200);
    const activeBefore = (await (await fetch(`${urlA}/api/agents?activeOnly=1&view=activity`)).json()) as {
      agents: Array<{ id: string; hasQueuedInput?: boolean | number }>;
    };
    assert.equal(activeBefore.agents.some((a) => a.id === 'root' && Boolean(a.hasQueuedInput)), true);

    // Panic stop on unbound sidecar MUST fail closed with `unavailable` and NEVER interrupt B
    await assert.rejects(
      () =>
        client.call(HOST_BRIDGE_COMMANDS.panicStop, {
          request: { source: 'hotkey', requestedAt: Date.now() },
        }),
      (err: unknown) => err instanceof HostBridgeError && err.code === 'unavailable' && /未连接本地服务/.test(err.message),
    );
    const activeAfterPanic = (await (await fetch(`${urlA}/api/agents?activeOnly=1&view=activity`)).json()) as {
      agents: Array<{ id: string; hasQueuedInput?: boolean | number }>;
    };
    assert.equal(
      activeAfterPanic.agents.some((a) => a.id === 'root' && Boolean(a.hasQueuedInput)),
      true,
      'Instance B queued input must remain intact after unbound sidecar panic',
    );

    // Pause on unbound sidecar MUST NOT write desktop.paused to B
    await client.call(HOST_BRIDGE_COMMANDS.pauseNode, { request: { paused: true } });
    const settingsB = (await (await fetch(`${urlA}/api/settings`)).json()) as {
      settings?: Record<string, unknown>;
    };
    assert.notEqual(settingsB.settings?.['desktop.paused'], true);
  });

  it('2. sidecar crash/restart preserves paused state via disk persistence, Gateway desktop.paused sync, and Tauri reconnect replay', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-sidecar-pause-'));
    const freshSidecarDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-sidecar-pause-fresh-'));
    const passphrase = 'sidecar-pause-passphrase';
    const gwEnv = {
      HOME: dir,
      PATH: '',
      LEAF_MODE: 'local',
      LEAF_TEST_FAST_SQLITE: '1',
      LEAF_REQUIRE_AUTH: '1',
      LEAF_AUTH_PASSPHRASE: passphrase,
    };
    const stack = await startLocalInlineStack(
      loadLeafUpConfig({ mode: 'local', processModel: 'inline', dataDir: dir, gatewayPort: 0, runnerCount: 0 }, gwEnv),
      gwEnv,
      true,
    );
    const gwUrl = stack.ready.gateway.url;
    const priorGatewayUrl = process.env.LEAF_GATEWAY_URL;
    delete process.env.LEAF_GATEWAY_URL;

    const sock1 = resolveDesktopIpcEndpoint({ explicit: path.join(dir, 'sc1.sock'), role: 'sidecar' }).address;
    const sock2 = resolveDesktopIpcEndpoint({ explicit: path.join(dir, 'sc2.sock'), role: 'sidecar' }).address;
    const sock3 = resolveDesktopIpcEndpoint({ explicit: path.join(freshSidecarDir, 'sc3.sock'), role: 'sidecar' }).address;
    const configPath = path.join(dir, 'node-capabilities.json');

    let host1: DesktopSidecarHost | null = null;
    let server1: DesktopIpcServer | null = null;
    let client1: DesktopIpcClient | null = null;
    let host2: DesktopSidecarHost | null = null;
    let server2: DesktopIpcServer | null = null;
    let client2: DesktopIpcClient | null = null;
    let host3: DesktopSidecarHost | null = null;
    let server3: DesktopIpcServer | null = null;
    let client3: DesktopIpcClient | null = null;

    t.after(async () => {
      await client1?.close().catch(() => {});
      await server1?.close().catch(() => {});
      await host1?.close().catch(() => {});
      await client2?.close().catch(() => {});
      await server2?.close().catch(() => {});
      await host2?.close().catch(() => {});
      await client3?.close().catch(() => {});
      await server3?.close().catch(() => {});
      await host3?.close().catch(() => {});
      await stack.stop().catch(() => {});
      if (priorGatewayUrl === undefined) delete process.env.LEAF_GATEWAY_URL;
      else process.env.LEAF_GATEWAY_URL = priorGatewayUrl;
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(freshSidecarDir, { recursive: true, force: true });
    });

    // Session 1: pause node via IPC -> persists to disk & Gateway
    host1 = new DesktopSidecarHost({
      homeDir: dir,
      configPath,
      auditLogPath: path.join(dir, 'audit.jsonl'),
      enableHotReloadWatcher: false,
      scanOptions: { skipLocalModels: true },
    });
    server1 = new DesktopIpcServer({ host: host1, socketPath: sock1 });
    await server1.start();
    client1 = new DesktopIpcClient({ socketPath: sock1, authToken: server1.authToken! });
    await client1.connect();

    await client1.call(SIDECAR_SHELL_METHODS.setGatewayUrl, {
      url: gwUrl,
      generation: 1,
      localPassphrase: passphrase,
    });
    const pausedRes = await client1.call<{ paused: boolean }>(HOST_BRIDGE_COMMANDS.pauseNode, {
      request: { paused: true },
    });
    assert.equal(pausedRes.paused, true);

    // Simulate abrupt sidecar crash (close sidecar 1 while Gateway keeps running)
    await client1.close();
    await server1.close();
    await host1.close();
    host1 = null;
    server1 = null;
    client1 = null;

    // Session 2: restarted sidecar with same data dir restores paused=true immediately AND drains WSS
    const wssDrains: Array<{ draining: boolean; reason?: string }> = [];
    host2 = new DesktopSidecarHost({
      homeDir: dir,
      configPath,
      auditLogPath: path.join(dir, 'audit.jsonl'),
      enableHotReloadWatcher: false,
      scanOptions: { skipLocalModels: true },
      wssClient: {
        updateCapabilities: () => {},
        flushHeartbeat: async () => true,
        setDraining: (draining, reason) => wssDrains.push({ draining, ...(reason ? { reason } : {}) }),
      },
    });
    assert.deepEqual(wssDrains.at(-1), { draining: true, reason: 'node_paused' });
    server2 = new DesktopIpcServer({ host: host2, socketPath: sock2 });
    await server2.start();
    client2 = new DesktopIpcClient({ socketPath: sock2, authToken: server2.authToken! });
    await client2.connect();
    await client2.call(SIDECAR_SHELL_METHODS.setGatewayUrl, {
      url: gwUrl,
      generation: 1,
      localPassphrase: passphrase,
    });
    const status2 = await client2.call<{ paused: boolean }>(HOST_BRIDGE_COMMANDS.getNodeStatus);
    assert.equal(status2.paused, true);

    // Session 3: restarted sidecar with fresh/empty sidecar state reconciles desktop.paused=true from Gateway
    host3 = new DesktopSidecarHost({
      homeDir: freshSidecarDir,
      configPath: path.join(freshSidecarDir, 'node-capabilities.json'),
      auditLogPath: path.join(freshSidecarDir, 'audit.jsonl'),
      enableHotReloadWatcher: false,
      scanOptions: { skipLocalModels: true },
    });
    server3 = new DesktopIpcServer({ host: host3, socketPath: sock3 });
    await server3.start();
    client3 = new DesktopIpcClient({ socketPath: sock3, authToken: server3.authToken! });
    await client3.connect();
    await client3.call(SIDECAR_SHELL_METHODS.setGatewayUrl, {
      url: gwUrl,
      generation: 1,
      localPassphrase: passphrase,
    });
    const status3 = await client3.call<{ paused: boolean }>(HOST_BRIDGE_COMMANDS.getNodeStatus);
    assert.equal(status3.paused, true);

    // Explicit resume clears pause state
    const resumed = await client3.call<{ paused: boolean }>(HOST_BRIDGE_COMMANDS.pauseNode, {
      request: { paused: false },
    });
    assert.equal(resumed.paused, false);
    assert.equal((await client3.call<{ paused: boolean }>(HOST_BRIDGE_COMMANDS.getNodeStatus)).paused, false);

    // Verify Rust SidecarSupervisor also tracks and replays paused state on reconnect
    const sidecarRs = fs.readFileSync(path.join(SRC_TAURI_SRC, 'sidecar.rs'), 'utf8');
    assert.ok(sidecarRs.includes('node_paused: AtomicBool'));
    assert.ok(sidecarRs.includes('self.node_paused.load(Ordering::SeqCst)'));
    assert.ok(sidecarRs.includes('"leaf_desktop_pause_node"'));
  });

  it('3. failed/timed-out panic abort publishes localAbort=pending then unconfirmed (never falsely claiming confirmed) until reconcile succeeds', async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-sidecar-panic-'));
    let mode: 'timeout' | 'ok' = 'timeout';
    const host = new DesktopSidecarHost({
      homeDir: tmpDir,
      platform: 'linux',
      env: { HOME: tmpDir, PATH: '', LEAF_GATEWAY_URL: 'http://127.0.0.1:17839' },
      enableHotReloadWatcher: false,
      scanOptions: { skipLocalModels: true },
      fetchImpl: async (_input, init) => {
        if (mode === 'timeout') {
          return await new Promise<Response>((_, reject) => {
            const timer = setTimeout(() => reject(new Error('unexpected non-abort')), 3_000);
            init?.signal?.addEventListener('abort', () => {
              clearTimeout(timer);
              reject(init.signal?.reason ?? new Error('aborted'));
            });
          });
        }
        return Response.json({ agents: [] });
      },
    });
    t.after(async () => {
      await host.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const panicConfigs: CapabilityConfig['panic'][] = [];
    const unsub = host.subscribe((ev: HostBridgeEvent) => {
      if (ev.type === 'config' && ev.config.panic.engaged) {
        panicConfigs.push({ ...ev.config.panic });
      }
    });
    t.after(() => unsub());

    const requestedAt = Date.now();
    await assert.rejects(
      () => host.panicStop({ source: 'hotkey', requestedAt }),
      (err: unknown) => err instanceof HostBridgeError && err.code === 'unavailable' && /未能确认/.test(err.message),
    );

    assert.equal(panicConfigs.length >= 2, true, JSON.stringify(panicConfigs));
    assert.equal(panicConfigs[0]?.localAbort, 'pending');
    assert.equal(panicConfigs.at(-1)?.localAbort, 'unconfirmed');
    const cfgAfterFail = await host.getCapabilityConfig();
    assert.equal(cfgAfterFail.panic.engaged, true);
    assert.equal(cfgAfterFail.panic.localAbort, 'unconfirmed');

    // Once Gateway recovers and reconcile succeeds, localAbort transitions to confirmed
    mode = 'ok';
    const reconciled = await host.panicStop({ source: 'hotkey', requestedAt, reconcile: true });
    assert.equal(reconciled.panic.engaged, true);
    assert.equal(reconciled.panic.localAbort, 'confirmed');
    assert.equal((await host.getCapabilityConfig()).panic.localAbort, 'confirmed');

    // Verify Rust tray formatter distinguishes pending & unconfirmed from confirmed abort copy
    const trayRs = fs.readFileSync(path.join(SRC_TAURI_SRC, 'tray_and_hotkeys.rs'), 'utf8');
    assert.ok(trayRs.includes('"/panic/localAbort"'));
    assert.ok(trayRs.includes('Some("unconfirmed")'));
    assert.ok(trayRs.includes('未确认中止本机任务'));
    assert.ok(trayRs.includes('Some("pending")'));
  });

  for (const fault of ['503', 'timeout', 'extended outage', 'sidecar restart'] as const) {
    it(`resumes queued chat after update cancellation despite ${fault}`, { timeout: 15_000 }, async t => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-drain-'));
      const env = buildIsolatedEnv({
        HOME: tmp, USERPROFILE: tmp, LEAF_MODE: 'local', LEAF_TEST_FAST_SQLITE: '1',
        LEAF_MODEL_PROVIDER: 'mock', LEAF_RUNNER_AUTO_DISPATCH: '1',
      });
      const stack = await startLocalInlineStack(loadLeafUpConfig({
        mode: 'local', processModel: 'inline', dataDir: tmp, gatewayPort: 0, runnerCount: 1, runnerPollMs: 30,
      }, env), env, true);
      const url = stack.ready.gateway.url;
      const drainUrl = `${url}/api/desktop/update-drain`;
      const gate = async () => (await (await fetch(drainUrl)).json()) as { draining: boolean };
      const socketPath = resolveDesktopIpcEndpoint({ explicit: path.join(tmp, 'ipc.sock'), role: 'sidecar' }).address;
      let cancelAttempts = 0;
      let offline = false;
      const startSidecar = async () => {
        const host = new DesktopSidecarHost({
          homeDir: tmp, dataDir: tmp, env, enableHotReloadWatcher: false,
          fetchImpl: async (input, init) => {
            if (String(input) === drainUrl && init?.method === 'PUT' && JSON.parse(String(init.body)).draining === false) {
              cancelAttempts++;
              if (offline || (fault === '503' && cancelAttempts === 1)) return new Response(null, { status: 503 });
              if (fault === 'timeout' && cancelAttempts === 1) {
                return new Promise<Response>((_, reject) => {
                  init.signal!.addEventListener('abort', () => reject(init.signal!.reason), { once: true });
                });
              }
            }
            return fetch(input, init);
          },
        });
        const server = new DesktopIpcServer({ host, socketPath });
        const client = new DesktopIpcClient({ socketPath, authToken: server.authToken! });
        await server.start();
        await client.call(SIDECAR_SHELL_METHODS.setGatewayUrl, { url, generation: 1 });
        return {
          client,
          async close() {
            await client.close();
            await server.close();
            await host.close();
          },
        };
      };
      const priorGatewayUrl = process.env.LEAF_GATEWAY_URL;
      let sidecar: Awaited<ReturnType<typeof startSidecar>> | undefined;
      t.after(async () => {
        await sidecar?.close();
        await stack.stop();
        if (priorGatewayUrl === undefined) delete process.env.LEAF_GATEWAY_URL;
        else process.env.LEAF_GATEWAY_URL = priorGatewayUrl;
        fs.rmSync(tmp, { recursive: true, force: true });
      });
      sidecar = await startSidecar();
      await sidecar.client.call(SIDECAR_SHELL_METHODS.updateBeginDrain, { externalInstaller: true });
      assert.equal((await gate()).draining, true);
      const rounds = async () => {
        const data = await (await fetch(`${url}/api/agents/root/rounds`)).json() as { rounds: unknown[] };
        return data.rounds.length;
      };
      const before = await rounds();
      const say = await fetch(`${url}/api/say`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'resume this queued message' }),
      });
      assert.equal(say.status, 200);
      offline = fault === 'extended outage' || fault === 'sidecar restart';
      const cancelled = await sidecar.client.call<DesktopUpdateStatus>(SIDECAR_SHELL_METHODS.updateCancelDrain);
      assert.equal(cancelled.draining, false);
      if (offline) {
        assert.equal((await gate()).draining, true);
        assert.equal(await rounds(), before);
        if (fault === 'sidecar restart') await sidecar.close();
        offline = false;
        if (fault === 'sidecar restart') sidecar = await startSidecar();
      }
      await waitFor(async () => !(await gate()).draining, 2_000);
      assert.ok(cancelAttempts >= 2);
      await waitFor(async () => (await rounds()) > before, 5_000);
    });
  }

  it('4. sidecar.update_begin_drain pauses runner-inline-1 from claiming new /api/say turns and update_cancel_drain resumes cleanly', { timeout: 20_000 }, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-sidecar-drain-'));
    const sidecarDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-sidecar-drain-sc-'));
    const priorGatewayUrl = process.env.LEAF_GATEWAY_URL;
    delete process.env.LEAF_GATEWAY_URL;

    const gwEnv: NodeJS.ProcessEnv = {
      HOME: dir,
      PATH: process.env.PATH ?? '',
      LEAF_MODE: 'local',
      LEAF_TEST_FAST_SQLITE: '1',
      LEAF_RUNNER_AUTO_DISPATCH: '1',
      LEAF_MODEL_PROVIDER: 'mock',
      LEAF_RUNNER_POLL_MS: '30',
    };
    const config = loadLeafUpConfig(
      { mode: 'local', processModel: 'inline', dataDir: dir, gatewayPort: 0, runnerCount: 1, runnerPollMs: 30 },
      gwEnv,
    );
    const stack = await startLocalInlineStack(config, gwEnv, true);
    const gwUrl = stack.ready.gateway.url;

    const sockPath = resolveDesktopIpcEndpoint({
      explicit: path.join(sidecarDir, 'sidecar.sock'),
      role: 'sidecar',
    }).address;
    const host = new DesktopSidecarHost({
      homeDir: sidecarDir,
      configPath: path.join(sidecarDir, 'node-capabilities.json'),
      auditLogPath: path.join(sidecarDir, 'audit.jsonl'),
      enableHotReloadWatcher: false,
      scanOptions: { skipLocalModels: true },
    });
    const server = new DesktopIpcServer({ host, socketPath: sockPath });
    const client = new DesktopIpcClient({ socketPath: sockPath, authToken: server.authToken! });

    t.after(async () => {
      await client.close().catch(() => {});
      await server.close().catch(() => {});
      await host.close().catch(() => {});
      await stack.stop().catch(() => {});
      if (priorGatewayUrl === undefined) delete process.env.LEAF_GATEWAY_URL;
      else process.env.LEAF_GATEWAY_URL = priorGatewayUrl;
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(sidecarDir, { recursive: true, force: true });
    });

    await server.start();
    await client.connect();
    await client.call(SIDECAR_SHELL_METHODS.setGatewayUrl, { url: gwUrl, generation: 1 });

    const listRounds = async (): Promise<number> => {
      const res = await fetch(`${gwUrl}/api/agents/root/rounds`);
      assert.equal(res.status, 200);
      const data = (await res.json()) as { rounds?: unknown[] };
      return Array.isArray(data.rounds) ? data.rounds.length : 0;
    };

    // 1. Baseline: first /api/say runs normally on runner-inline-1
    const say1 = await fetch(`${gwUrl}/api/say`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'first turn before update drain' }),
    });
    assert.equal(say1.status, 200);
    await waitFor(async () => {
      const count = await listRounds();
      const act = (await (await fetch(`${gwUrl}/api/agents?activeOnly=1&view=activity`)).json()) as {
        agents: Array<{ id: string; status: string; hasQueuedInput?: boolean | number }>;
      };
      return count > 0 && act.agents.length === 0 ? count : false;
    }, 8_000, 40);

    // 2. Begin update drain over sidecar IPC -> propagates to local Gateway & pauses runner-inline-1
    const drainStatus = await client.call<DesktopUpdateStatus>(SIDECAR_SHELL_METHODS.updateBeginDrain, {
      externalInstaller: true,
    });
    assert.equal(drainStatus.draining, true);
    const settledDrainStatus = await waitFor(async () => {
      const st = await client.call<DesktopUpdateStatus>(SIDECAR_SHELL_METHODS.updateStatus);
      return st.draining && st.activeTaskCount === 0 && st.readyToRestart ? st : false;
    }, 5_000, 40);
    assert.equal(settledDrainStatus.readyToRestart, true);
    const roundsAfterFirst = await listRounds();

    const drainCheck = await (await fetch(`${gwUrl}/api/desktop/update-drain`)).json();
    assert.deepEqual(drainCheck, { ok: true, draining: true, nodePaused: false, panicEngaged: false });

    // 3. POST /api/say during update drain MUST NOT launch new runner-inline-1 turns
    const say2 = await fetch(`${gwUrl}/api/say`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'second turn queued during drain' }),
    });
    assert.equal(say2.status, 200);
    await new Promise((r) => setTimeout(r, 450));
    assert.equal(
      await listRounds(),
      roundsAfterFirst,
      'runner-inline-1 must not start new turns while update drain is active',
    );

    // 4. Cancel update drain -> runner-inline-1 resumes and immediately executes the queued message
    const cancelStatus = await client.call<DesktopUpdateStatus>(SIDECAR_SHELL_METHODS.updateCancelDrain);
    assert.equal(cancelStatus.draining, false);
    const drainAfterCancel = await (await fetch(`${gwUrl}/api/desktop/update-drain`)).json();
    assert.deepEqual(drainAfterCancel, { ok: true, draining: false, nodePaused: false, panicEngaged: false });

    const roundsAfterResume = await waitFor(async () => {
      const count = await listRounds();
      return count > roundsAfterFirst ? count : false;
    }, 8_000, 40);
    assert.ok(roundsAfterResume > roundsAfterFirst);

    // Also verify update_begin_drain reports readyToRestart=false when a local Gateway actor is busy
    const busyServer = http.createServer((req, res) => {
      if (req.url?.startsWith('/api/desktop/update-drain')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, draining: true, activeTurnCount: 1 }));
        return;
      }
      if (req.url?.startsWith('/api/agents')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ agents: [{ id: 'root', kind: 'root', status: 'running' }] }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, settings: {} }));
    });
    await new Promise<void>((resolve) => busyServer.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise<void>((resolve) => busyServer.close(() => resolve())));
    const busyPort = (busyServer.address() as { port: number }).port;
    await client.call(SIDECAR_SHELL_METHODS.setGatewayUrl, {
      url: `http://127.0.0.1:${busyPort}`,
      generation: 2,
    });
    const busyDrainStatus = await client.call<DesktopUpdateStatus>(SIDECAR_SHELL_METHODS.updateBeginDrain, {
      externalInstaller: true,
    });
    assert.equal(busyDrainStatus.draining, true);
    assert.equal(busyDrainStatus.activeTaskCount, 1);
    assert.equal(busyDrainStatus.readyToRestart, false);
  });
});

describe('Desktop Sidecar WASM externalization, state/window persistence, corrupt JSON backup & Linux Node strip', () => {
  it('bundleDesktopSidecar externalizes CLI remote runtime, undici, and WASM deps, eliminating duplicate backend chunks while resolving sibling resources/runtime/*', async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-sidecar-wasm-ext-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    assert.ok(SIDECAR_EXTERNAL_RUNTIME_DEPS.includes('@silvia-odwyer/photon-node'));
    assert.ok(SIDECAR_EXTERNAL_RUNTIME_DEPS.includes('@jsquash/webp'));
    assert.ok(SIDECAR_EXTERNAL_RUNTIME_DEPS.includes('@botiverse/oar'));
    assert.ok(SIDECAR_EXTERNAL_RUNTIME_DEPS.includes('@earendil-works/pi-ai'));
    assert.ok(SIDECAR_EXTERNAL_RUNTIME_DEPS.includes('undici'));

    const resourcesDir = path.join(tmp, 'resources');
    const sidecarDir = path.join(resourcesDir, 'sidecar');
    const runtimeDir = path.join(resourcesDir, 'runtime');
    const runtimeNmDir = path.join(runtimeDir, 'node_modules');
    const runtimeCliDistDir = path.join(runtimeDir, 'packages', 'cli', 'dist');
    fs.mkdirSync(sidecarDir, { recursive: true });
    fs.mkdirSync(runtimeNmDir, { recursive: true });
    fs.mkdirSync(runtimeCliDistDir, { recursive: true });

    // Stage sibling resources/runtime/packages/cli/dist/index.js and external node_modules packages
    fs.writeFileSync(
      path.join(runtimeCliDistDir, 'index.js'),
      'export const REMOTE_RUNTIME_MARKER = "staged-cli-remote-runtime";\nexport function createDefaultRemoteCasTurnExecutor() { return null; }\nexport class RemoteCasTurnTransportAdapter {}\n',
      'utf8',
    );
    for (const pkg of ['@silvia-odwyer/photon-node', '@jsquash/webp', 'undici']) {
      const srcPkgDir = path.join(REPO_ROOT, 'node_modules', ...pkg.split('/'));
      const dstPkgDir = path.join(runtimeNmDir, ...pkg.split('/'));
      fs.mkdirSync(path.dirname(dstPkgDir), { recursive: true });
      // Worktrees commonly expose dependencies through symlinks into a shared
      // install. Resolve the source first so the staged runtime mirrors a
      // packaged bundle and never points outside its sibling resources tree.
      fs.cpSync(fs.realpathSync(srcPkgDir), dstPkgDir, { recursive: true });
    }

    const outEntry = path.join(sidecarDir, 'ipc-transport.mjs');
    const bundled = await bundleDesktopSidecar(outEntry);
    assert.ok(bundled.bytes > 10_000);

    const emittedFiles = fs.readdirSync(sidecarDir).filter((n) => n.endsWith('.mjs'));
    const totalSidecarBytes = emittedFiles.reduce(
      (sum, name) => sum + fs.statSync(path.join(sidecarDir, name)).size,
      0,
    );

    // Zero inlined photon_rs / webp_enc / undici / CLI-backend chunks: sidecar stays lean (< 1.2 MB vs 6.3 MB before)
    let referencesCliRemote = false;
    for (const fileName of emittedFiles) {
      assert.equal(
        /photon_rs|webp_enc|undici/i.test(fileName),
        false,
        `Expected ${fileName} not to inline photon_rs / webp_enc / undici`,
      );
      const text = fs.readFileSync(path.join(sidecarDir, fileName), 'utf8');
      assert.equal(
        text.includes('photon_rs_bg.wasm'),
        false,
        `Expected ${fileName} not to inline photon_rs_bg.wasm loader`,
      );
      assert.equal(
        text.includes('startLocalInlineStack'),
        false,
        `Expected ${fileName} not to inline packages/cli backend runtime`,
      );
      if (text.includes(SIDECAR_CLI_REMOTE_SPECIFIER)) referencesCliRemote = true;
    }
    assert.equal(
      referencesCliRemote,
      true,
      `Expected bundled sidecar to import ${SIDECAR_CLI_REMOTE_SPECIFIER} lazily from sibling runtime`,
    );
    assert.ok(
      totalSidecarBytes < 1_200_000,
      `Expected sidecar bundle total bytes < 1.2MB after externalizing CLI remote runtime + undici + WASM deps (down from ~6.3MB), got ${totalSidecarBytes}`,
    );

    // Verify registerHooks in bundled ipc-transport.mjs resolves @leaf/cli-remote-runtime, undici,
    // @silvia-odwyer/photon-node, and @jsquash/webp strictly from sibling ../runtime/ in an empty cwd.
    const probeScript = [
      'import fs from "node:fs";',
      'import path from "node:path";',
      'import { pathToFileURL } from "node:url";',
      'const sidecarEntry = process.argv[2];',
      'const cliSpec = process.argv[3];',
      'await import(pathToFileURL(sidecarEntry).href);',
      'const cliRemoteUrl = import.meta.resolve(cliSpec);',
      'if (!cliRemoteUrl.includes("/resources/runtime/packages/cli/dist/index.js")) {',
      '  throw new Error(`Expected cliRemoteUrl from sibling runtime, got ${cliRemoteUrl}`);',
      '}',
      'const cliMod = await import(cliSpec);',
      'const undiciUrl = import.meta.resolve("undici");',
      'if (!undiciUrl.includes("/resources/runtime/node_modules/undici/")) {',
      '  throw new Error(`Expected undiciUrl from sibling runtime/node_modules, got ${undiciUrl}`);',
      '}',
      'const undiciMod = await import("undici");',
      'const photon = await import("@silvia-odwyer/photon-node");',
      'const wasmUrl = import.meta.resolve("@jsquash/webp/codec/enc/webp_enc.wasm");',
      'if (!wasmUrl.includes("/resources/runtime/node_modules/")) {',
      '  throw new Error(`Expected wasmUrl from sibling runtime/node_modules, got ${wasmUrl}`);',
      '}',
      'const pixels = new Uint8Array(64 * 64 * 4).fill(200);',
      'const img = new photon.PhotonImage(pixels, 64, 64);',
      'const pngBytes = Buffer.from(img.get_bytes());',
      'img.free();',
      'process.stdout.write(JSON.stringify({',
      '  ok: true,',
      '  cliMarker: cliMod.REMOTE_RUNTIME_MARKER,',
      '  hasProxyAgent: typeof undiciMod.EnvHttpProxyAgent === "function",',
      '  wasmExists: fs.existsSync(new URL(wasmUrl)),',
      '  pngBytes: pngBytes.length,',
      '}));',
    ].join('\n');

    const probeCwd = fs.mkdtempSync(path.join(tmp, 'empty-cwd-'));
    // A caller may still pass the imported file as argv[1]. Importing it must
    // leave the boot token untouched, even if stdin EOF would stop a stray server.
    const importOnly = spawnSync(process.execPath, [
      '--input-type=module', '-e',
      'import { pathToFileURL } from "node:url"; await import(pathToFileURL(process.argv[1])); ' +
        'process.stdout.write(process.env.LEAF_DESKTOP_SIDECAR_AUTH_TOKEN ?? "started");',
      outEntry,
    ], {
      cwd: probeCwd,
      env: buildIsolatedEnv({ HOME: probeCwd, LEAF_DATA_DIR: probeCwd, LEAF_DESKTOP_SIDECAR_AUTH_TOKEN: 'untouched' }),
      encoding: 'utf8',
      timeout: 5_000,
    });
    assert.equal(importOnly.status, 0, importOnly.stderr);
    assert.equal(importOnly.stdout, 'untouched');

    const probeRes = spawnSync(
      process.execPath,
      ['--input-type=module', '-e', probeScript, 'hook-probe', outEntry, SIDECAR_CLI_REMOTE_SPECIFIER],
      {
        cwd: probeCwd,
        env: buildIsolatedEnv({ HOME: probeCwd }),
        encoding: 'utf8',
        timeout: 20_000,
      },
    );
    assert.equal(
      probeRes.status,
      0,
      `Expected isolated sidecar runtime hook probe to succeed, stderr=${probeRes.stderr}`,
    );
    const parsedProbe = JSON.parse(probeRes.stdout.trim()) as {
      ok: boolean;
      cliMarker: string;
      hasProxyAgent: boolean;
      wasmExists: boolean;
      pngBytes: number;
    };
    assert.equal(parsedProbe.ok, true);
    assert.equal(parsedProbe.cliMarker, 'staged-cli-remote-runtime');
    assert.equal(parsedProbe.hasProxyAgent, true);
    assert.equal(parsedProbe.wasmExists, true);
    assert.ok(parsedProbe.pngBytes > 0);
  });

  it('persists quick dispatch hotkey preference and macOS fullscreen/windowCraft across Sidecar restarts without clobbering fullscreen on setTrayAvailable reconnect', async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-sidecar-window-persist-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const configPath = path.join(tmp, 'node-capabilities.json');
    const statePath = path.join(tmp, 'desktop-sidecar-state.json');
    const baseOpts = {
      nodeId: 'node-test-mac',
      nodeName: 'MacStudio-Test',
      platform: 'darwin' as const,
      homeDir: tmp,
      configPath,
      auditLogPath: path.join(tmp, 'node-audit.jsonl'),
      enableHotReloadWatcher: false,
      env: buildIsolatedEnv({ HOME: tmp, PATH: '' }),
    };

    const host1 = new DesktopSidecarHost(baseOpts);
    try {
      // Passive boot MUST NOT create desktop-sidecar-state.json before explicit mutations
      assert.equal(fs.existsSync(statePath), false);

      await host1.saveCapabilityConfig({
        desktopControl: { quickDispatchHotkeyEnabled: true },
      });
      host1.updateWindowCraftState({
        fullscreen: true,
        focused: false,
        appearance: 'dark',
        prefersReducedTransparency: true,
      });
      host1.updateWindowCraftState({ hideOnClose: false });

      assert.equal(fs.existsSync(statePath), true);
    } finally {
      await host1.close();
    }

    // Simulate Sidecar crash & restart followed by Rust SidecarSupervisor calling setTrayAvailable(true)
    const host2 = new DesktopSidecarHost(baseOpts);
    try {
      const pushedWindowStates: WindowCraftState[] = [];
      host2.subscribe((ev: HostBridgeEvent) => {
        if (ev.type === 'window') pushedWindowStates.push(ev.state);
      });

      const cfg2 = await host2.getCapabilityConfig();
      assert.equal(cfg2.desktopControl.quickDispatchHotkeyEnabled, true);

      const reconnectState = host2.setTrayAvailable(true);
      assert.equal(reconnectState.fullscreen, true, 'macOS fullscreen must NOT be reset to false on reconnect');
      assert.equal(reconnectState.focused, false);
      assert.equal(reconnectState.appearance, 'dark');
      assert.equal(reconnectState.prefersReducedTransparency, true);
      assert.equal(reconnectState.hideOnClose, false);
      assert.equal(reconnectState.closeEffect, 'quit');

      assert.equal(pushedWindowStates.length, 1);
      assert.equal(pushedWindowStates[0]!.fullscreen, true);
      assert.equal(pushedWindowStates[0]!.closeEffect, 'quit');
    } finally {
      await host2.close();
    }
  });

  it('backs up corrupt node-capabilities.json & desktop-sidecar-state.json to .corrupt.<ts>.bak (pruning to 3), and prevents manifestRev rollback to 1', async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-sidecar-corrupt-bak-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const configPath = path.join(tmp, 'node-capabilities.json');
    const statePath = path.join(tmp, 'desktop-sidecar-state.json');
    const auditLogPath = path.join(tmp, 'node-audit.jsonl');

    // Seed truncated/corrupt JSON with a high prior manifestRev (e.g. 9_999_999_990) and local credentials enabled
    const corruptCapPayload = '{"schemaVersion": 1, "manifestRev": 9999999990, "tiers": {"tier2LocalCredentials": true';
    const corruptStatePayload = '{"schemaVersion": 1, "paused": true, "onboarding": { CORRUPT';
    fs.writeFileSync(configPath, corruptCapPayload, { mode: 0o600 });
    fs.writeFileSync(statePath, corruptStatePayload, { mode: 0o600 });

    let clock = 1_766_430_000_000;
    const mkHost = () =>
      new DesktopSidecarHost({
        nodeId: 'node-test-corrupt',
        nodeName: 'Linux-Test',
        platform: 'linux',
        homeDir: tmp,
        configPath,
        auditLogPath,
        enableHotReloadWatcher: false,
        now: () => clock,
        scanOptions: { skipLocalModels: true, skipCliAuthProbe: true },
        env: buildIsolatedEnv({ HOME: tmp, PATH: '' }),
      });

    const host = mkHost();
    try {
      const capBackups = fs
        .readdirSync(tmp)
        .filter((n) => n.startsWith('node-capabilities.json.corrupt.') && n.endsWith('.bak'));
      const stateBackups = fs
        .readdirSync(tmp)
        .filter((n) => n.startsWith('desktop-sidecar-state.json.corrupt.') && n.endsWith('.bak'));

      assert.equal(capBackups.length, 1, 'Expected .corrupt.<ts>.bak backup for node-capabilities.json');
      assert.equal(stateBackups.length, 1, 'Expected .corrupt.<ts>.bak backup for desktop-sidecar-state.json');
      assert.equal(
        fs.readFileSync(path.join(tmp, capBackups[0]!), 'utf8'),
        corruptCapPayload,
        'Backup must preserve original corrupt node-capabilities.json bytes verbatim',
      );
      assert.equal(
        fs.readFileSync(path.join(tmp, stateBackups[0]!), 'utf8'),
        corruptStatePayload,
        'Backup must preserve original corrupt desktop-sidecar-state.json bytes verbatim',
      );

      // Trigger persistence via scanLocalTools() and verify manifestRev NEVER resets to 1
      await host.scanLocalTools({ quick: true });
      const rewritten = JSON.parse(fs.readFileSync(configPath, 'utf8')) as {
        manifestRev: number;
        tiers: { tier2LocalCredentials: boolean };
      };
      assert.equal(rewritten.tiers.tier2LocalCredentials, false);
      assert.ok(
        rewritten.manifestRev > 9_999_999_990,
        `Expected manifestRev > prior 9999999990 (no rollback to 1), got ${rewritten.manifestRev}`,
      );
    } finally {
      await host.close();
    }

    // Verify backup pruning caps .corrupt.*.bak files at 3
    for (let i = 0; i < 4; i += 1) {
      clock += 1_000;
      fs.writeFileSync(configPath, `{broken-${i}`, { mode: 0o600 });
      const h = mkHost();
      await h.close();
    }
    const prunedBackups = fs
      .readdirSync(tmp)
      .filter((n) => n.startsWith('node-capabilities.json.corrupt.') && n.endsWith('.bak'));
    assert.equal(prunedBackups.length, 3, `Expected at most 3 .corrupt.*.bak files, got ${prunedBackups.length}`);
  });

  it('prepareBundledNode strips Linux ELF binaries with strip --strip-unneeded when strip is available and degrades gracefully when unavailable', async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-sidecar-elf-strip-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    // Build or synthesize an unstripped ELF binary on Linux, or verify via mock spawnSync on non-Linux
    const stripProbe = spawnSync('strip', ['--version'], { encoding: 'utf8' });
    const ccProbe = spawnSync('cc', ['--version'], { encoding: 'utf8' });

    if (process.platform === 'linux' && stripProbe.status === 0 && ccProbe.status === 0) {
      const cSrc = path.join(tmp, 'hello.c');
      const unstrippedElf = path.join(tmp, 'unstripped-node');
      fs.writeFileSync(
        cSrc,
        [
          '#include <stdio.h>',
          'int helper_symbol_alpha(int x) { return x * 3 + 7; }',
          'int main(void) { printf("v24.14.%d\\n", helper_symbol_alpha(5)); return 0; }',
        ].join('\n'),
        'utf8',
      );
      const compile = spawnSync('cc', ['-g', '-O0', cSrc, '-o', unstrippedElf], { encoding: 'utf8' });
      assert.equal(compile.status, 0, `cc failed: ${compile.stderr}`);
      const unstrippedSize = fs.statSync(unstrippedElf).size;
      const unstrippedSha = computeFileSha256(unstrippedElf);

      const runtimeOutDir = path.join(tmp, 'runtime');
      const res = await prepareBundledNode({
        runtimeOutDir,
        target: 'linux-x64',
        explicitBin: unstrippedElf,
        expectedSha256: unstrippedSha,
        env: buildIsolatedEnv(),
      });

      assert.equal(res.stripped, true);
      assert.ok(
        res.bytes < unstrippedSize,
        `Expected stripped ELF (${res.bytes} B) < unstripped ELF (${unstrippedSize} B)`,
      );
      assert.equal(res.bytes, fs.statSync(res.outFile).size);
      assert.equal(res.sha256, computeFileSha256(res.outFile));

      // Stripped ELF must remain executable and functional
      const runStripped = spawnSync(res.outFile, [], { encoding: 'utf8' });
      assert.equal(runStripped.status, 0);
      assert.equal(runStripped.stdout.trim(), 'v24.14.22');
      if (process.arch === 'x64') {
        // Even a correctly staged override must pass the native version probe.
        assert.throws(() => verifyBundledNode(runtimeOutDir, 'linux-x64'), /below required version 24\.15\.0/);
      }
    }

    // Also verify graceful fallback when strip binary is unavailable
    const fakeElf = path.join(tmp, 'synthetic-elf');
    const elfBytes = Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]), Buffer.alloc(128, 0xaa)]);
    fs.writeFileSync(fakeElf, elfBytes);
    const fallbackRes = maybeStripLinuxElfBinary(fakeElf, {
      target: 'linux-x64',
      stripBin: path.join(tmp, 'nonexistent-strip-binary'),
    });
    assert.equal(fallbackRes.stripped, false);
    assert.equal(fallbackRes.bytesAfter, elfBytes.length);
    assert.deepEqual(fs.readFileSync(fakeElf), elfBytes);
  });
});

describe('Native rfd folder picker & bounded rolling sidecar stderr log', () => {
  it('Tauri leaf_desktop_pick_workspace_directory uses native rfd::AsyncFileDialog::pick_folder on main thread instead of Sidecar RPC', () => {
    const libRs = fs.readFileSync(path.join(SRC_TAURI_SRC, 'lib.rs'), 'utf8');
    const fnStart = libRs.indexOf('async fn leaf_desktop_pick_workspace_directory(');
    assert.notEqual(fnStart, -1, 'lib.rs must define async fn leaf_desktop_pick_workspace_directory');
    const fnEnd = libRs.indexOf('#[tauri::command]', fnStart + 1);
    assert.notEqual(fnEnd, -1, 'lib.rs must have subsequent #[tauri::command] after picker');
    const fnBody = libRs.slice(fnStart, fnEnd);

    assert.ok(fnBody.includes('rfd::AsyncFileDialog::new()'), 'picker must use rfd::AsyncFileDialog::new()');
    assert.ok(fnBody.includes('.pick_folder()'), 'picker must invoke .pick_folder()');
    assert.ok(fnBody.includes('run_on_main_thread'), 'picker must construct rfd dialog on main UI thread');
    assert.ok(
      !fnBody.includes('.invoke("leaf_desktop_pick_workspace_directory"'),
      'Tauri desktop picker must not forward to Sidecar RPC',
    );
  });

  it('Tauri sidecar supervisor pipes stderr to bounded rolling sidecar-stderr.log instead of Stdio::inherit()', () => {
    const sidecarRs = fs.readFileSync(path.join(SRC_TAURI_SRC, 'sidecar.rs'), 'utf8');
    const spawnStart = sidecarRs.indexOf('async fn spawn_and_bridge_once(');
    assert.notEqual(spawnStart, -1, 'sidecar.rs must define spawn_and_bridge_once');
    const spawnEnd = sidecarRs.indexOf('async fn connect_and_pump(', spawnStart);
    assert.notEqual(spawnEnd, -1, 'sidecar.rs must define connect_and_pump after spawn_and_bridge_once');
    const spawnBody = sidecarRs.slice(spawnStart, spawnEnd);

    assert.ok(
      !spawnBody.includes('.stderr(Stdio::inherit())'),
      'sidecar spawn must not use Stdio::inherit() for stderr',
    );
    assert.ok(
      spawnBody.includes('.stderr(Stdio::piped())'),
      'sidecar spawn must pipe stderr for bounded rolling log persistence',
    );
    assert.ok(
      spawnBody.includes('resolve_sidecar_stderr_log_path') &&
        spawnBody.includes('spawn_sidecar_stderr_logger'),
      'sidecar spawn must attach bounded rolling stderr logger',
    );
    assert.ok(
      sidecarRs.includes('pub const SIDECAR_STDERR_LOG_FILENAME: &str = "sidecar-stderr.log";'),
      'sidecar.rs must define sidecar-stderr.log filename constant',
    );
    assert.ok(
      sidecarRs.includes('struct BoundedRollingLogWriter'),
      'sidecar.rs must implement BoundedRollingLogWriter',
    );
  });
});

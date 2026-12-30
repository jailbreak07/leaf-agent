import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http, { createServer } from 'node:http';
import { once } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { RemoteCasWorkspaceManager, computeRemoteWorkspaceKey, createDefaultRemoteCasTurnExecutor } from '../../../packages/cli/src/index.ts';
import { ControlPlaneWssServer, LocalCasBlobStore, computeSha256, createCombinedNodeAuthenticator, execGitAsync, generateNodeEd25519Keypair, pairRemoteNode, resolveRemoteNodeIdentityPath, validateActionScopeText, type TurnAckFrame } from '../../../packages/node/src/index.ts';
import { DesktopIpcClient, DesktopNodeWssSupervisor, DesktopSidecarHost, SIDECAR_SHELL_METHODS, createSidecarWssSupervisorFromEnv, type HostBridgeEvent } from '../src/index.ts';
import { spawn } from 'node:child_process';
import { makeTempDirSync as makeTmpDir } from './helpers/tmp.ts';
import { waitForCondition } from './helpers/async.ts';
import { seedPersistedCodexCapabilities, startRealControlPlane } from './helpers/sidecar.ts';
import { DesktopIpcServer, resolveDesktopIpcEndpoint } from '../src/ipc-transport.ts';

function makeScope(goal: string): string {
  const text = `env: linux/x64 | cwd=/work/repo | branch=main | base=2999844\nwrite: apps/desktop/** | PORT=4123\ngoal: ${goal}`;
  validateActionScopeText(text);
  return text;
}

const NON_MODEL_WSS_WAIT_MS = 8_000;
const HOT_MANIFEST_SYNC_BUDGET_MS = 10_000;
const TEST_HEARTBEAT_INTERVAL_MS = 30_000;

describe('DesktopSidecarHost live /ws/node supervision (DesktopNodeWssSupervisor)', () => {
  it('1. pairs node, transitions online false -> true -> false, promptly pushes a file-based capabilityManifest over WSS, and drains/undrains on pauseNode', async () => {
    const stack = await startRealControlPlane();
    const homeDir = makeTmpDir('leaf-i3533-desktop-home-');
    const dataDir = path.join(homeDir, '.leaf');
    let supervisor: DesktopNodeWssSupervisor | null = null;
    let host: DesktopSidecarHost | null = null;

    try {
      // 1. Pair Desktop node via `pairRemoteNode` -> persists 0600 remote-node-identity.json
      const pairCode = await stack.mintPairingCode('MacBook-Desktop-Sidecar');
      const paired = await pairRemoteNode({
        url: stack.baseUrl,
        code: pairCode,
        nodeId: 'desktop-sidecar-live-1',
        explicitNodeId: true,
        deviceLabel: 'MacBook-Desktop-Sidecar',
        dataDir,
        env: { HOME: homeDir },
      });
      assert.equal(paired.identity.nodeId, 'desktop-sidecar-live-1');

      // 2. Wire DesktopNodeWssSupervisor (auto-discovers remote-node-identity.json) + DesktopSidecarHost
      const executedTurns: string[] = [];
      supervisor = new DesktopNodeWssSupervisor({
        dataDir,
        homeDir,
        env: { HOME: homeDir },
        heartbeatIntervalMs: TEST_HEARTBEAT_INTERVAL_MS,
        reconnectBaseMs: 50,
        reconnectMaxMs: 200,
        onTurn: async (turn) => {
          executedTurns.push(turn.turnId);
          return { outcome: 'ok' };
        },
      });
      assert.equal(supervisor.nodeId, 'desktop-sidecar-live-1');
      assert.equal(supervisor.url, stack.wsUrl);

      host = new DesktopSidecarHost({
        nodeId: supervisor.nodeId,
        homeDir,
        auditLogPath: path.join(homeDir, 'node-audit.jsonl'),
        env: { HOME: homeDir },
        wssClient: supervisor.wssClient,
        online: false,
        scanOptions: { skipLocalModels: true },
        hotReloadDebounceMs: 40,
        enableHotReloadWatcher: true,
      });

      const observedOnlineTransitions: boolean[] = [];
      const observedEvents: HostBridgeEvent[] = [];
      host.subscribe((ev) => {
        observedEvents.push(ev);
        if (ev.type === 'runtime') {
          observedOnlineTransitions.push(ev.status.online);
        }
      });

      // Initially offline before connecting
      assert.equal((await host.getNodeStatus()).online, false);

      supervisor.attachHost(host);
      supervisor.start();

      // 3. Verify `online` transitions false -> true and emits runtime + config events
      await waitForCondition(async () => (await host!.getNodeStatus()).online === true, 4_000);
      assert.ok(observedOnlineTransitions.includes(true), 'expected runtime event with online: true');
      assert.ok(observedEvents.some((e) => e.type === 'config'), 'expected config event on online transition');

      // Verify server sees connected desktop remote-cas node
      await waitForCondition(() => {
        const node = stack.gateway.nodeBridge.getNode('desktop-sidecar-live-1');
        return Boolean(node && node.connected && node.placement === 'desktop' && node.transportMode === 'remote-cas');
      }, 3_000);

      // 4. A node config write pushes a capability manifest over the live WebSocket.
      const t0 = Date.now();
      seedPersistedCodexCapabilities(host.configPath);

      await waitForCondition(() => {
        const row = stack.db.raw
          .prepare(`SELECT manifest_rev, capability_manifest_json FROM nodes WHERE node_id = ?`)
          .get('desktop-sidecar-live-1') as { manifest_rev: number; capability_manifest_json: string | null } | undefined;
        if (!row?.capability_manifest_json) return false;
        const manifest = JSON.parse(row.capability_manifest_json) as { tiers?: { tier2LocalCredentials?: boolean } };
        return row.manifest_rev >= 3 && manifest.tiers?.tier2LocalCredentials === true;
      }, HOT_MANIFEST_SYNC_BUDGET_MS, 25);
      const hotSyncMs = Date.now() - t0;
      assert.ok(
        hotSyncMs < HOT_MANIFEST_SYNC_BUDGET_MS,
        `Expected manifest sync within ${HOT_MANIFEST_SYNC_BUDGET_MS}ms, took ${hotSyncMs}ms`,
      );

      // 5. Pause node (`pauseNode({ paused: true })`) -> sets `draining` on server AND NACKs `turn.assign` with `node_draining`!
      const pausedStatus = await host.pauseNode({ paused: true });
      assert.equal(pausedStatus.paused, true);

      await waitForCondition(() => {
        const row = stack.db.raw
          .prepare(`SELECT status FROM nodes WHERE node_id = ?`)
          .get('desktop-sidecar-live-1') as { status: string } | undefined;
        return row?.status === 'draining' && stack.gateway.nodeBridge.getNode('desktop-sidecar-live-1')?.status === 'draining';
      }, NON_MODEL_WSS_WAIT_MS, 20);

      const pausedDispatch = stack.gateway.nodeBridge.dispatchTurn('desktop-sidecar-live-1', {
        turnId: 'turn-while-paused',
        agentType: 'default',
        actionScope: makeScope('turn dispatched while desktop node is paused'),
      });
      assert.equal(pausedDispatch.ok, true);
      await waitForCondition(() => {
        const lease = stack.gateway.nodeBridge.getTurnLease('turn-while-paused');
        return Boolean(lease && lease.state === 'cancelled');
      }, 3_000, 15);
      assert.equal(stack.gateway.nodeBridge.getTurnLease('turn-while-paused')?.cancelReason, 'node_nack:node_draining');
      assert.deepEqual(executedTurns, [], 'paused node must not execute turn');

      // 6. Resume node (`pauseNode({ paused: false })`) -> clears `draining` back to `online` AND accepts turns again!
      const resumedStatus = await host.pauseNode({ paused: false });
      assert.equal(resumedStatus.paused, false);

      await waitForCondition(() => {
        const row = stack.db.raw
          .prepare(`SELECT status FROM nodes WHERE node_id = ?`)
          .get('desktop-sidecar-live-1') as { status: string } | undefined;
        return row?.status === 'online' && stack.gateway.nodeBridge.getNode('desktop-sidecar-live-1')?.status === 'online';
      }, NON_MODEL_WSS_WAIT_MS, 20);

      const resumedDispatch = stack.gateway.nodeBridge.dispatchTurn('desktop-sidecar-live-1', {
        turnId: 'turn-after-resume',
        agentType: 'default',
        actionScope: makeScope('turn dispatched after desktop node resumed'),
      });
      assert.equal(resumedDispatch.ok, true);
      await waitForCondition(
        () => stack.gateway.nodeBridge.getTurnLease('turn-after-resume')?.state === 'completed',
        3_000,
        15,
      );
      assert.equal(stack.gateway.nodeBridge.getTurnLease('turn-after-resume')?.outcome, 'ok');
      assert.deepEqual(executedTurns, ['turn-after-resume']);

      // 7. Disconnect / server shutdown -> `online` transitions true -> false immediately
      await stack.gateway.close();
      await waitForCondition(async () => (await host!.getNodeStatus()).online === false, 3_000, 15);
      assert.equal(observedOnlineTransitions.at(-1), false);
    } finally {
      await supervisor?.close('test_cleanup');
      await host?.close();
      await stack.close();
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it('2. cold-starts non-fatally when offline and respects LEAF_DESKTOP_DISABLE_WSS=1 in createSidecarWssSupervisorFromEnv', async () => {
    const tmpHome = makeTmpDir('leaf-i3533-desktop-offline-');
    const dataDir = path.join(tmpHome, '.leaf');
    let sup: DesktopNodeWssSupervisor | null = null;
    let host: DesktopSidecarHost | null = null;
    try {
      // Disabled via env returns null even when --connect-wss is passed
      assert.equal(
        createSidecarWssSupervisorFromEnv(['--connect-wss'], {
          HOME: tmpHome,
          LEAF_CONTROL_PLANE_URL: 'http://127.0.0.1:1',
          LEAF_DESKTOP_DISABLE_WSS: '1',
        }),
        null,
      );

      // No paired identity and no --connect-wss returns an unpaired standby supervisor (online: false, client: null)
      const standbySup = createSidecarWssSupervisorFromEnv([], { HOME: tmpHome, LEAF_DATA_DIR: dataDir });
      assert.ok(standbySup, 'expected standby DesktopNodeWssSupervisor when LEAF_DESKTOP_DISABLE_WSS !== 1');
      assert.equal(standbySup.client, null);
      assert.equal(standbySup.isConnected(), false);
      await standbySup.close('standby_check_done');

      // Direct constructor without allowUnpairedStandby still fails closed when unconfigured
      assert.throws(
        () => new DesktopNodeWssSupervisor({ env: { HOME: tmpHome, LEAF_DATA_DIR: dataDir } }),
        /requires url, LEAF_CONTROL_PLANE_URL, or a paired remote-node-identity\.json/i,
      );

      // Unreachable Control Plane at cold start is non-fatal (host stays online: false and closes cleanly)
      sup = new DesktopNodeWssSupervisor({
        url: 'ws://127.0.0.1:1/ws/node',
        nodeId: 'offline-coldstart-node',
        authToken: 'dummy-token',
        homeDir: tmpHome,
        env: { HOME: tmpHome },
        connectTimeoutMs: 500,
        reconnectBaseMs: 2_000,
        reconnectMaxMs: 5_000,
        onError: () => {},
      });
      host = new DesktopSidecarHost({
        nodeId: sup.nodeId,
        homeDir: tmpHome,
        env: { HOME: tmpHome },
        wssClient: sup.wssClient,
        scanOptions: { skipLocalModels: true },
        enableHotReloadWatcher: false,
      });
      sup.attachHost(host);
      sup.start();
      assert.equal((await host.getNodeStatus()).online, false);
    } finally {
      await sup?.close('offline_test_done');
      await host?.close();
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('advertises only installed CLI drivers and fails closed without drivers or Git', async () => {
    const homeDir = makeTmpDir('leaf-i4580-');
    const nodeId = 'desktop-policy';
    const authToken = 'desktop-policy-token';
    const server = new ControlPlaneWssServer({ nodeTokens: { [nodeId]: authToken } });
    const { url } = await server.listen();
    try {
      // Use an isolated Windows search path so host CLIs cannot affect discovery.
      for (const installed of [false, true]) {
        if (installed) fs.writeFileSync(path.join(homeDir, 'codex.cmd'), '@exit /b 0');
        const sup = new DesktopNodeWssSupervisor({
          url, nodeId, authToken, homeDir, dataDir: path.join(homeDir, '.leaf'), platform: 'win32',
          env: {
            HOME: homeDir, USERPROFILE: homeDir, PATH: homeDir,
            OLLAMA_HOST: 'http://127.0.0.1:1', LMSTUDIO_HOST: 'http://127.0.0.1:1',
          },
          createRemoteExecutor: createDefaultRemoteCasTurnExecutor,
          remoteTurnCommandProbe: async (_bin, args) => {
            if (args[0] === '--version') return { exitCode: 0, stdout: 'codex-cli 0.179.0\n', stderr: '' };
            if (args[0] === 'login' && args[1] === 'status') return { exitCode: 0, stdout: 'Logged in\n', stderr: '' };
            return { exitCode: 1, stdout: '', stderr: 'unexpected args' };
          },
        });
        try {
          await sup.waitUntilConnected(5_000);
          const node = server.getNode(nodeId)!;
          assert.deepEqual(node.features, [
            'remote-turn-policy',
            ...(installed ? ['sandbox:codex:read_only', 'sandbox:codex:workspace_write', 'sandbox:codex:full_access'] : []),
          ]);
          assert.deepEqual(node.runtimes.map(rt => rt.agentType), installed ? ['codex'] : []);
          assert.equal(sup.executionStatus.canRunRemoteTurn, installed);
        } finally {
          await sup.close();
        }
      }
    } finally {
      await server.close();
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it('excludes unauthenticated CLIs from advertised desktop runtimes and sandbox features', async () => {
    const homeDir = makeTmpDir('leaf-unauthed-desktop-');
    const nodeId = 'desktop-unauthed';
    const authToken = 'desktop-unauthed-token';
    const server = new ControlPlaneWssServer({ nodeTokens: { [nodeId]: authToken } });
    const { url } = await server.listen();
    try {
      fs.writeFileSync(path.join(homeDir, 'codex.cmd'), '@exit /b 0');
      fs.writeFileSync(path.join(homeDir, 'agy.cmd'), '@exit /b 0');
      const env = {
        HOME: homeDir, USERPROFILE: homeDir, PATH: homeDir,
        OLLAMA_HOST: 'http://127.0.0.1:1', LMSTUDIO_HOST: 'http://127.0.0.1:1',
      };

      // 1. Both codex and agy installed but unauthenticated -> neither is advertised as healthy or dispatch-eligible.
      const supUnauthed = new DesktopNodeWssSupervisor({
        url, nodeId, authToken, homeDir, dataDir: path.join(homeDir, '.leaf-unauthed'), platform: 'win32', env,
        createRemoteExecutor: createDefaultRemoteCasTurnExecutor,
        remoteTurnCommandProbe: async (bin, args) => {
          const name = path.basename(bin).toLowerCase();
          if (args[0] === '--version') {
            return { exitCode: 0, stdout: name.startsWith('codex') ? 'codex-cli 0.179.0\n' : 'agy 1.5.25\n', stderr: '' };
          }
          if (name.startsWith('codex') && args[0] === 'login') {
            return { exitCode: 1, stdout: '', stderr: 'Not logged in\n' };
          }
          if (name.startsWith('agy') && args[0] === 'models') {
            return { exitCode: 1, stdout: '', stderr: 'Not logged in. Please sign in.\n' };
          }
          return { exitCode: 1, stdout: '', stderr: 'unexpected' };
        },
      });
      try {
        await supUnauthed.waitUntilConnected(5_000);
        const node = server.getNode(nodeId)!;
        assert.deepEqual(node.runtimes, []);
        assert.deepEqual(node.features, ['remote-turn-policy']);
        assert.equal(supUnauthed.executionStatus.canRunRemoteTurn, false);
      } finally {
        await supUnauthed.close();
      }

      // 2. Authenticated codex + unauthenticated agy -> only codex is advertised as healthy.
      const supMixed = new DesktopNodeWssSupervisor({
        url, nodeId, authToken, homeDir, dataDir: path.join(homeDir, '.leaf-mixed'), platform: 'win32', env,
        createRemoteExecutor: createDefaultRemoteCasTurnExecutor,
        remoteTurnCommandProbe: async (bin, args) => {
          const name = path.basename(bin).toLowerCase();
          if (args[0] === '--version') {
            return { exitCode: 0, stdout: name.startsWith('codex') ? 'codex-cli 0.179.0\n' : 'agy 1.5.25\n', stderr: '' };
          }
          if (name.startsWith('codex') && args[0] === 'login') {
            return { exitCode: 0, stdout: 'Logged in using ChatGPT\n', stderr: '' };
          }
          if (name.startsWith('agy') && args[0] === 'models') {
            return { exitCode: 1, stdout: '', stderr: 'Authentication required. Please sign in.\n' };
          }
          return { exitCode: 1, stdout: '', stderr: 'unexpected' };
        },
      });
      try {
        await supMixed.waitUntilConnected(5_000);
        const node = server.getNode(nodeId)!;
        assert.deepEqual(node.runtimes.map((rt) => ({ agentType: rt.agentType, health: rt.health })), [
          { agentType: 'codex', health: 'healthy' },
        ]);
        assert.ok(node.runtimes[0]!.availableConcurrency > 0);
        assert.deepEqual(node.features, [
          'remote-turn-policy',
          'sandbox:codex:read_only',
          'sandbox:codex:workspace_write',
          'sandbox:codex:full_access',
        ]);
        assert.equal(supMixed.executionStatus.canRunRemoteTurn, true);
      } finally {
        await supMixed.close();
      }
    } finally {
      await server.close();
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it('desktop-only post-boot pairing restores a large Git workspace and uploads the result', async () => {
    const stack = await startRealControlPlane();
    const homeDir = makeTmpDir('leaf-i4393-');
    const dataDir = path.join(homeDir, '.leaf');
    const requests: unknown[] = [];
    const model = createServer(async (req, res) => {
      if (req.url === '/api/tags') return res.end(JSON.stringify({ models: [{ name: 'fixture' }] }));
      if (req.url !== '/api/generate') return res.writeHead(404).end();
      let body = '';
      for await (const chunk of req) body += chunk;
      requests.push(JSON.parse(body));
      res.end(JSON.stringify({ response: 'desktop result' }));
    });
    let sup: DesktopNodeWssSupervisor | null = null;
    try {
      model.listen(0, '127.0.0.1');
      await once(model, 'listening');
      const addr = model.address();
      assert.ok(addr && typeof addr !== 'string');
      const env = { HOME: homeDir, PATH: process.env.PATH, LEAF_DATA_DIR: dataDir, OLLAMA_HOST: `http://127.0.0.1:${addr.port}` };
      sup = createSidecarWssSupervisorFromEnv([], env);
      assert.ok(sup);
      sup.start();
      assert.equal(sup.executionStatus.online, false);
      const nodeId = 'desktop-only-worker';
      await pairRemoteNode({
        url: stack.baseUrl, code: await stack.mintPairingCode(nodeId),
        nodeId, explicitNodeId: true, dataDir, env,
      });
      await sup.waitUntilConnected(5_000);
      assert.equal(sup.executionStatus.online, true);
      assert.equal(sup.executionStatus.canRunRemoteTurn, true);
      const bridge = stack.gateway.nodeBridge;
      const node = bridge.getNode(nodeId)!;
      assert.ok(node.features?.includes('git-sync:v1'));
      assert.ok(node.features?.includes('sandbox:ollama:read_only'));
      assert.ok(!node.runtimes.some(rt => rt.agentType === 'default'));
      const runtime = node.runtimes.find(rt => rt.agentType === 'ollama')!;
      assert.equal(runtime.health, 'healthy');
      assert.ok(runtime.availableConcurrency >= 1);

      const cas = new LocalCasBlobStore({ rootDir: path.join(stack.dir, 'v4', 'traces'), defaultCodec: 'raw' });
      const cwd = path.join(homeDir, 'source');
      fs.mkdirSync(cwd);
      await execGitAsync(['init'], { cwd });
      for (let i = 0; i < 300; i++) fs.writeFileSync(path.join(cwd, `file-${i}`), String(i));
      await execGitAsync(['add', '.'], { cwd });
      await execGitAsync(['-c', 'user.name=Fixture', '-c', 'user.email=test@leaf.local', 'commit', '-m', 'fixture'], { cwd });
      const baseCommit = (await execGitAsync(['rev-parse', 'HEAD'], { cwd })).trim();
      await execGitAsync(['bundle', 'create', 'repo.bundle', 'HEAD'], { cwd });
      const bundleSha256 = cas.putSync(fs.readFileSync(path.join(cwd, 'repo.bundle'))).sha256;
      const manifest = {
        runtimeId: 'ollama', model: 'fixture', prompt: 'desktop prompt',
        gitSync: { mode: 'bundle', baseCommit, bundleSha256 },
      };
      const inputManifestSha256 = cas.putSync(Buffer.from(JSON.stringify(manifest))).sha256;
      // Direct WSS dispatch bypasses placement. The manifest must not override the assignment.
      for (const id of ['opencode', 'devin']) {
        const turnId = `desktop-unsupported-${id}`;
        assert.ok(bridge.dispatchTurn(nodeId, {
          turnId, agentType: 'ollama', model: `delegate:${id}`, actionScope: makeScope('unsupported runtime'),
          sandboxMode: 'read_only', inputManifestSha256, blobRefs: [bundleSha256],
        }).ok);
        await waitForCondition(() => bridge.getTurnLease(turnId)?.state === 'completed', 5_000);
        const failed = bridge.getTurnLease(turnId)!;
        assert.equal(failed.outcome, 'error');
        assert.equal(failed.error, `unsupported_remote_runtime:${id}`);
        assert.deepEqual(requests, []);
      }
      const turnId = 'desktop-only-turn';
      const dispatch = bridge.dispatchTurn(nodeId, {
        turnId, agentType: 'ollama', actionScope: makeScope('desktop remote execution'),
        sandboxMode: 'read_only', inputManifestSha256, blobRefs: [bundleSha256],
      });
      assert.equal(dispatch.ok, true);
      await waitForCondition(() => bridge.getTurnLease(turnId)?.state === 'completed', 5_000);
      const lease = bridge.getTurnLease(turnId)!;
      assert.equal(lease.outcome, 'ok', JSON.stringify(lease));
      assert.deepEqual(requests, [{ model: manifest.model, prompt: manifest.prompt, stream: false }]);
      assert.ok(lease.outputSha256);
      const output = JSON.parse(cas.getSync(lease.outputSha256)!.data.toString('utf8'));
      assert.equal(output.nodeId, nodeId);
      assert.equal(output.turnId, turnId);
      assert.equal(output.text, 'desktop result');
      const workspace = path.join(dataDir, 'remote-workspaces', output.workspaceKey, 'workspace');
      assert.equal((await execGitAsync(['rev-parse', 'HEAD'], { cwd: workspace })).trim(), baseCommit);
      assert.equal(fs.readdirSync(workspace).filter(name => name.startsWith('file-')).length, 300);
    } finally {
      await sup?.close();
      model.close();
      await stack.close();
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it('3. unconfigured DesktopNodeWssSupervisor advertises unavailable capacity & fails closed on turn; executeRemoteTurn hydrates/syncs CAS blobs', async () => {
    const stack = await startRealControlPlane();
    const homeDir = makeTmpDir('leaf-i3533-b1-home-');
    const dataDir = path.join(homeDir, '.leaf');
    let uncfgSup: DesktopNodeWssSupervisor | null = null;
    let casSup: DesktopNodeWssSupervisor | null = null;
    try {
      // 3a. Unconfigured supervisor advertises availableConcurrency: 0, health: 'unavailable'
      const code1 = await stack.mintPairingCode('Unconfigured-Desktop');
      await pairRemoteNode({
        url: stack.baseUrl,
        code: code1,
        nodeId: 'desktop-b1-unconfigured',
        explicitNodeId: true,
        dataDir,
        env: { HOME: homeDir },
      });

      uncfgSup = new DesktopNodeWssSupervisor({
        dataDir,
        homeDir,
        env: { HOME: homeDir },
        heartbeatIntervalMs: TEST_HEARTBEAT_INTERVAL_MS,
      });
      await uncfgSup.waitUntilConnected(4_000);
      assert.deepEqual(uncfgSup.executionStatus, {
        online: true, canRunRemoteTurn: false, canBuild: false, buildReason: 'desktop_build_runner_unconfigured',
      });
      await waitForCondition(() => Boolean(stack.gateway.nodeBridge.getNode('desktop-b1-unconfigured')?.connected), 3_000);
      const regNode = stack.gateway.nodeBridge.getNode('desktop-b1-unconfigured')!;
      assert.equal(regNode.runtimes.length, 1);
      assert.equal(regNode.runtimes[0]!.availableConcurrency, 0);
      assert.equal(regNode.runtimes[0]!.health, 'unavailable');

      // 3b. Even if runtimes override advertises healthy capacity, default onTurn fails closed (NEVER outcome: 'ok')
      const acks: TurnAckFrame[] = [];
      const b1Wss = new ControlPlaneWssServer({
        nodeTokens: { 'desktop-b1-forced-rt': 'b1-test-tok' },
        onTurnAck: (frame) => {
          acks.push(frame);
        },
      });
      const b1Addr = await b1Wss.listen();
      let forcedRtSup: DesktopNodeWssSupervisor | undefined;
      try {
        forcedRtSup = new DesktopNodeWssSupervisor({
          url: b1Addr.url,
          nodeId: 'desktop-b1-forced-rt',
          authToken: 'b1-test-tok',
          homeDir,
          env: { HOME: homeDir },
          runtimes: [{ agentType: 'default', maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' }],
        });
        await forcedRtSup.waitUntilConnected(4_000);
        const d1 = b1Wss.dispatchTurn({
          nodeId: 'desktop-b1-forced-rt',
          turnId: 'turn-b1-fail-closed',
          agentType: 'default',
          actionScope: makeScope('verify unconfigured desktop turn fails closed'),
        });
        assert.equal(d1.ok, true);
        await waitForCondition(() => acks.some((f) => f.turnId === 'turn-b1-fail-closed'), 3_000, 15);
        const failClosedFrame = acks.find((f) => f.turnId === 'turn-b1-fail-closed');
        assert.equal(failClosedFrame?.accepted, false);
        assert.equal(failClosedFrame?.reason, 'no_capacity');
      } finally {
        await forcedRtSup?.close('b1_forced_done');
        await b1Wss.close();
      }

      // 3c. executeRemoteTurn hydrates CAS blobRefs and syncs outputSha256 back to Control Plane CAS
      const tracesDir = path.join(stack.dir, 'v4', 'traces');
      const serverCas = new LocalCasBlobStore({ rootDir: tracesDir, defaultCodec: 'raw' });
      const inputBytes = Buffer.from('desktop-b1-input-payload', 'utf8');
      const inputSha = serverCas.putSync(inputBytes, { codec: 'raw' }).sha256;
      const outputBytes = Buffer.from('desktop-b1-output-payload', 'utf8');
      const outputSha = computeSha256(outputBytes);

      const code3 = await stack.mintPairingCode('CAS-Executor-Desktop');
      const dataDir3 = path.join(homeDir, 'node3');
      await pairRemoteNode({
        url: stack.baseUrl,
        code: code3,
        nodeId: 'desktop-b1-cas',
        explicitNodeId: true,
        dataDir: dataDir3,
        env: { HOME: homeDir },
      });
      casSup = new DesktopNodeWssSupervisor({
        dataDir: dataDir3,
        homeDir,
        env: { HOME: homeDir },
        executeRemoteTurn: async (_turn, hydratedBlobPaths, _signal, blobStore) => {
          const p = hydratedBlobPaths.get(inputSha);
          assert.ok(p && fs.existsSync(p), 'expected hydrated input blob path');
          assert.deepEqual(fs.readFileSync(p), inputBytes);
          const put = blobStore.putSync(outputBytes);
          return { outcome: 'ok', outputSha256: put.sha256 };
        },
      });
      await casSup.waitUntilConnected(4_000);
      assert.equal(casSup.executionStatus.canRunRemoteTurn, true);
      const casReg = stack.gateway.nodeBridge.getNode('desktop-b1-cas')!;
      assert.equal(casReg.runtimes[0]!.availableConcurrency, 1);
      assert.equal(casReg.runtimes[0]!.health, 'healthy');

      const d2 = stack.gateway.nodeBridge.dispatchTurn('desktop-b1-cas', {
        turnId: 'turn-b1-cas-roundtrip',
        agentType: 'default',
        actionScope: makeScope('verify desktop executeRemoteTurn CAS sync'),
        blobRefs: [inputSha],
      });
      assert.equal(d2.ok, true);
      await waitForCondition(
        () => stack.gateway.nodeBridge.getTurnLease('turn-b1-cas-roundtrip')?.state === 'completed',
        4_000,
        15,
      );
      assert.equal(stack.gateway.nodeBridge.getTurnLease('turn-b1-cas-roundtrip')?.outcome, 'ok');
      const uploaded = serverCas.getSync(outputSha);
      assert.ok(uploaded, 'output blob must be synced to server CAS');
      assert.deepEqual(uploaded.data, outputBytes);
    } finally {
      await uncfgSup?.close('b1_done');
      await casSup?.close('b1_done');
      await stack.close();
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it('4. unpaired standby discovers post-boot pairing, reloads rotated creds, halts on deletion/revocation, aborts turns & flushes on panicStop, drains on updateDrain, and closes IPC before WSS', async () => {
    const stack = await startRealControlPlane();
    const homeDir = makeTmpDir('leaf-i3533-b3-home-');
    const dataDir = path.join(homeDir, 'unpaired-data-dir'); // does not exist yet!
    let sup: DesktopNodeWssSupervisor | null = null;
    let host: DesktopSidecarHost | null = null;
    try {
      // 4a. Start unpaired in standby (parent dir doesn't exist yet), host defaults online: false
      let activeTurnAbortedReason: unknown = null;
      let turnStartedResolve: (() => void) | null = null;
      const turnStarted = new Promise<void>((r) => { turnStartedResolve = r; });
      let trackRevokeDisconnects = false;
      let disconnectEvents = 0;

      sup = new DesktopNodeWssSupervisor({
        dataDir,
        homeDir,
        env: { HOME: homeDir, LEAF_DATA_DIR: dataDir },
        allowUnpairedStandby: true,
        identityPollIntervalMs: 40,
        reconnectBaseMs: 40,
        reconnectMaxMs: 120,
        onDisconnected: () => {
          if (trackRevokeDisconnects) disconnectEvents += 1;
        },
        onTurn: async (_turn, signal) => {
          turnStartedResolve?.();
          return await new Promise((resolve) => {
            if (signal.aborted) {
              activeTurnAbortedReason = signal.reason;
              resolve({ outcome: 'cancelled' });
              return;
            }
            signal.addEventListener('abort', () => {
              activeTurnAbortedReason = signal.reason;
              resolve({ outcome: 'cancelled' });
            }, { once: true });
          });
        },
      });
      assert.equal(sup.client, null);

      const configPath = path.join(dataDir, 'node-capabilities.json');
      seedPersistedCodexCapabilities(configPath);
      host = new DesktopSidecarHost({
        configPath,
        nodeId: sup.nodeId,
        homeDir,
        auditLogPath: path.join(homeDir, 'node-audit.jsonl'),
        env: { HOME: homeDir },
        wssClient: sup.wssClient,
        scanOptions: { skipLocalModels: true },
        hotReloadDebounceMs: 10_000, // huge debounce to prove panicStop flushes immediately!
        enableHotReloadWatcher: true,
      });
      assert.equal((await host.getNodeStatus()).online, false);
      sup.attachHost(host);
      sup.start();

      // 4b. Pair AFTER boot -> supervisor discovers remote-node-identity.json, updates host.nodeId, transitions online: true
      const code1 = await stack.mintPairingCode('PostBoot-Node-1');
      await pairRemoteNode({
        url: stack.baseUrl,
        code: code1,
        nodeId: 'desktop-postboot-v1',
        explicitNodeId: true,
        dataDir,
        env: { HOME: homeDir },
      });

      await waitForCondition(async () => (await host!.getNodeStatus()).online === true, 4_000, 20);
      assert.equal(host.nodeId, 'desktop-postboot-v1');
      assert.equal(sup.nodeId, 'desktop-postboot-v1');
      assert.ok(stack.gateway.nodeBridge.getNode('desktop-postboot-v1')?.connected);

      // 4c. beginUpdateDrain & cancelUpdateDrain drain and undrain WSS cleanly
      host.stageUpdate({ version: '1.2.3', artifactPath: '/tmp/leaf-1.2.3.dmg', sha256: 'a'.repeat(64) });
      host.beginUpdateDrain();
      await waitForCondition(
        () => stack.gateway.nodeBridge.getNode('desktop-postboot-v1')?.status === 'draining',
        NON_MODEL_WSS_WAIT_MS,
        20,
      );
      host.cancelUpdateDrain();
      await waitForCondition(
        () => stack.gateway.nodeBridge.getNode('desktop-postboot-v1')?.status === 'online',
        NON_MODEL_WSS_WAIT_MS,
        20,
      );

      // 4d. panicStop immediately aborts in-flight WSS turn AND flushes disarmed manifest without waiting 10s debounce
      const armed = stack.gateway.nodeBridge.getNode('desktop-postboot-v1')?.capabilityManifest?.tiers;
      assert.deepEqual(armed, { tier1Safe: true, tier2LocalCredentials: true, tier3PrimaryBrowser: false, tier4DesktopControl: false });
      const dTurn = stack.gateway.nodeBridge.dispatchTurn('desktop-postboot-v1', {
        turnId: 'turn-panic-abort-1',
        agentType: 'default',
        actionScope: makeScope('long running turn aborted by panicStop'),
      });
      assert.equal(dTurn.ok, true);
      await turnStarted;

      const panicStart = Date.now();
      await host.panicStop({ source: 'hotkey' });
      await waitForCondition(() => {
        const lease = stack.gateway.nodeBridge.getTurnLease('turn-panic-abort-1');
        return Boolean(lease && (lease.state === 'cancelled' || lease.state === 'completed'));
      }, NON_MODEL_WSS_WAIT_MS, 20);
      assert.equal(stack.gateway.nodeBridge.getTurnLease('turn-panic-abort-1')?.outcome, 'cancelled');
      assert.match(String(activeTurnAbortedReason ?? ''), /panic_stop:hotkey/);

      await waitForCondition(() => {
        const row = stack.db.raw
          .prepare(`SELECT capability_manifest_json FROM nodes WHERE node_id = ?`)
          .get('desktop-postboot-v1') as { capability_manifest_json: string | null } | undefined;
        if (!row?.capability_manifest_json) return false;
        const m = JSON.parse(row.capability_manifest_json) as { tiers?: { tier2LocalCredentials?: boolean } };
        return m.tiers?.tier2LocalCredentials === false;
      }, NON_MODEL_WSS_WAIT_MS, 20);
      assert.ok(
        Date.now() - panicStart < NON_MODEL_WSS_WAIT_MS,
        'panicStop must flush the manifest promptly, not wait for the 10s debounce',
      );

      // 4e. Credential rotation -> closes stale client and connects fresh rotated identity
      const code2 = await stack.mintPairingCode('Rotated-Node-2');
      await pairRemoteNode({
        url: stack.baseUrl,
        code: code2,
        nodeId: 'desktop-postboot-v2',
        explicitNodeId: true,
        dataDir,
        env: { HOME: homeDir },
      });
      await waitForCondition(
        // Gateway registration can precede the client processing its acknowledgement.
        async () => host!.nodeId === 'desktop-postboot-v2' &&
          Boolean(stack.gateway.nodeBridge.getNode('desktop-postboot-v2')?.connected) &&
          (await host!.getNodeStatus()).online === true,
        4_000,
        20,
      );
      assert.equal((await host.getNodeStatus()).online, true);

      // 4f. credential_revoked disconnects & halts reconnect spam until identity rotates!
      const origClient = sup.client;
      assert.ok(origClient);
      disconnectEvents = 0;
      trackRevokeDisconnects = true;
      stack.gateway.nodeBridge.disconnectNode('desktop-postboot-v2', 'credential_revoked');
      await waitForCondition(async () => (await host!.getNodeStatus()).online === false && sup!.client === null, 3_000, 20);
      await new Promise((r) => setTimeout(r, 250));
      assert.equal(sup.client, null, 'revoked credential must not spawn reconnect attempts');
      assert.equal(disconnectEvents, 1, 'expected exactly one disconnect event on credential_revoked with zero reconnect spam');
      trackRevokeDisconnects = false;

      // Re-pair with a fresh rotated credential -> automatically resumes connection!
      const code3 = await stack.mintPairingCode('PostRevoke-Node-3');
      await pairRemoteNode({
        url: stack.baseUrl,
        code: code3,
        nodeId: 'desktop-postboot-v3',
        explicitNodeId: true,
        dataDir,
        env: { HOME: homeDir },
      });
      await waitForCondition(
        async () =>
          host!.nodeId === 'desktop-postboot-v3' &&
          Boolean(stack.gateway.nodeBridge.getNode('desktop-postboot-v3')?.connected) &&
          (await host!.getNodeStatus()).online === true,
        4_000,
        20,
      );
      assert.equal((await host.getNodeStatus()).online, true);

      // 4g. Deleting remote-node-identity.json disconnects and halts reconnects
      fs.unlinkSync(path.join(dataDir, 'remote-node-identity.json'));
      await waitForCondition(async () => (await host!.getNodeStatus()).online === false && sup!.client === null, 3_000, 20);
      await new Promise((r) => setTimeout(r, 200));
      assert.equal(sup.client, null, 'deleted identity must keep supervisor in standby without reconnecting');
    } finally {
      await sup?.close('b3_done');
      await host?.close();
      await stack.close();
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it(
    '5. sidecar CLI entrypoint boots unpaired with online: false, discovers post-boot pairing, and closes IPC before WSS drain on SIGTERM',
    { skip: process.platform === 'win32' ? '[PLATFORM_ONLY] POSIX SIGTERM graceful shutdown & UDS socket unlink' : false },
    async () => {
    const stack = await startRealControlPlane();
    const homeDir = makeTmpDir('leaf-i3533-ipc-entry-');
    const dataDir = path.join(homeDir, '.leaf');
    const sockPath = path.join(homeDir, 'sidecar.sock');
    const entryFile = path.resolve(import.meta.dirname, '../src/ipc-transport.ts');
    const bootAuthToken = 'test-i3533-b3-sidecar-token-0123456789abcdef0123456789abcdef';
    const child = spawn(process.execPath, [entryFile, '--socket', sockPath], {
      env: {
        PATH: process.env.PATH ?? '',
        HOME: homeDir,
        LEAF_DATA_DIR: dataDir,
        LEAF_DESKTOP_SIDECAR_AUTH_TOKEN: bootAuthToken,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let ipcClient: DesktopIpcClient | null = null;
    try {
      await waitForCondition(() => fs.existsSync(sockPath), 5_000, 25);
      ipcClient = new DesktopIpcClient({ socketPath: sockPath, authToken: bootAuthToken });
      await ipcClient.connect();

      // Unpaired cold-start MUST report online: false
      const pingBefore = await ipcClient.call<{ ok: boolean; online: boolean; nodeId: string }>(SIDECAR_SHELL_METHODS.ping);
      assert.equal(pingBefore.ok, true);
      assert.equal(pingBefore.online, false);

      // Pair post-boot -> sidecar discovers remote-node-identity.json and transitions online: true
      const code = await stack.mintPairingCode('Sidecar-Process-Node');
      await pairRemoteNode({
        url: stack.baseUrl,
        code,
        nodeId: 'desktop-sidecar-proc-1',
        explicitNodeId: true,
        dataDir,
        env: { HOME: homeDir },
      });

      await waitForCondition(async () => {
        const p = await ipcClient!.call<{ online: boolean; nodeId: string }>(SIDECAR_SHELL_METHODS.ping);
        return p.online === true && p.nodeId === 'desktop-sidecar-proc-1';
      }, 5_000, 40);

      // SIGTERM closes IPC server first, then drains & closes WSS cleanly
      const exitPromise = new Promise<number | null>((resolve) => {
        child.once('exit', (c) => resolve(c));
      });
      child.kill('SIGTERM');
      const exitCode = await exitPromise;
      assert.equal(exitCode, 0);
      assert.equal(fs.existsSync(sockPath), false, 'IPC socket must be cleaned up on shutdown');
    } finally {
      await ipcClient?.close().catch(() => {});
      if (child.exitCode === null) child.kill('SIGKILL');
      await stack.close();
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
    },
  );
});

async function startWssServer(opts: ConstructorParameters<typeof ControlPlaneWssServer>[0] = {}) {
  const wss = new ControlPlaneWssServer(opts);
  const httpServer = http.createServer((_req, res) => {
    res.statusCode = 404;
    res.end('not found');
  });
  httpServer.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head);
  });
  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
  const addr = httpServer.address();
  assert(addr && typeof addr === 'object');
  const wsUrl = `ws://127.0.0.1:${addr.port}/ws/node`;
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const close = async () => {
    wss.close();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  };
  return { wss, wsUrl, baseUrl, close };
}

async function waitFor(predicate: () => boolean, timeoutMs = 3_000, label = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`);
}

describe('DesktopNodeWssSupervisor workspace cleanup, TTL GC, wake reconnect & clock skew recovery', () => {
  it('reclaims orphan staging directories even when only remote-turns exists at startup', async () => {
    const homeDir = makeTmpDir('leaf-i4894-turns-');
    const dataDir = path.join(homeDir, '.leaf');
    const manager = new RemoteCasWorkspaceManager(dataDir);
    const orphan = path.join(manager.ensureTurnsRoot(), 'stale');
    fs.mkdirSync(orphan);
    backdateMtime(orphan, Date.now() - 24 * 60 * 60_000);
    const supervisor = new DesktopNodeWssSupervisor({
      dataDir, homeDir, env: { HOME: homeDir }, allowUnpairedStandby: true, remoteWorkspaceGcIntervalMs: 0,
    });
    try {
      supervisor.start();
      await waitFor(() => !fs.existsSync(orphan), NON_MODEL_WSS_WAIT_MS, 'startup turn staging GC');
    } finally {
      await supervisor.close();
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it('handles workspace.cleanup frames and periodic TTL GC on desktop built-in node', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-r57-ws-'));
    const dataDir = path.join(tmpDir, '.leaf');
    const srv = await startWssServer({ authenticate: () => true });
    let supervisor: DesktopNodeWssSupervisor | null = null;

    try {
      const manager = new RemoteCasWorkspaceManager(dataDir, { ttlMs: 60_000 });

      // Create two workspaces: one targeted by workspace.cleanup, one untouched, plus one expired for GC.
      const now = Date.now();
      const acqTarget = manager.acquireWorkspace('worker-clean', 'I100', now);
      fs.writeFileSync(path.join(acqTarget.workspaceDir, 'scratch.txt'), 'hello', 'utf8');
      acqTarget.release();

      const acqKeep = manager.acquireWorkspace('worker-keep', 'I200', now);
      fs.writeFileSync(path.join(acqKeep.workspaceDir, 'keep.txt'), 'stay', 'utf8');
      acqKeep.release();

      const acqExpired = manager.acquireWorkspace('worker-old', 'I300', now - 120_000);
      acqExpired.release();

      const cleanupFrames: Array<{ actorId: string; issueId?: string }> = [];
      supervisor = new DesktopNodeWssSupervisor({
        dataDir,
        homeDir: tmpDir,
        env: { HOME: tmpDir },
        url: srv.wsUrl,
        nodeId: 'desktop-ws-clean-1',
        authToken: 'test-token',
        workspaceManager: manager,
        remoteWorkspaceGcIntervalMs: 40,
        onTurn: async () => ({ outcome: 'ok', summary: 'ok' }),
        onWorkspaceCleanup: (frame) => {
          cleanupFrames.push({ actorId: frame.actorId, issueId: frame.issueId });
        },
      });

      await supervisor.waitUntilConnected(4_000);

      // Startup/periodic TTL GC should remove the expired workspace.
      await waitFor(() => !fs.existsSync(acqExpired.rootDir), NON_MODEL_WSS_WAIT_MS, 'expired workspace GC');
      assert.equal(fs.existsSync(acqKeep.rootDir), true);

      // Create another expired workspace AFTER start to prove the periodic timer (not only startup) sweeps it.
      const staleTime = Date.now() - 24 * 60 * 60_000;
      const active = manager.acquireTurnStagingDir('active', staleTime);
      const orphan = path.join(manager.turnsRoot, 'crashed');
      fs.mkdirSync(orphan);
      backdateMtime(orphan, staleTime);
      const acqPeriodic = manager.acquireWorkspace('worker-periodic', 'I301', Date.now() - 120_000);
      acqPeriodic.release();
      await waitFor(() => !fs.existsSync(acqPeriodic.rootDir), NON_MODEL_WSS_WAIT_MS, 'periodic workspace TTL GC');

      assert.equal(fs.existsSync(orphan), false);
      assert.equal(fs.existsSync(active.turnDir), true);
      active.release();

      // Send control-plane workspace.cleanup frame for the target worker and issue.
      const sent = srv.wss.cleanupWorkspace('desktop-ws-clean-1', {
        actorId: 'worker-clean',
        issueId: 'I100',
        reason: 'actor_killed',
      });
      assert.equal(sent, true);

      await waitFor(
        () => cleanupFrames.length === 1 && !fs.existsSync(acqTarget.rootDir),
        NON_MODEL_WSS_WAIT_MS,
        'workspace.cleanup frame removal',
      );
      assert.deepEqual(cleanupFrames[0], { actorId: 'worker-clean', issueId: 'I100' });
      assert.equal(
        fs.existsSync(path.join(dataDir, 'remote-workspaces', computeRemoteWorkspaceKey('worker-keep', 'I200'))),
        true,
        'unrelated workspace must remain intact',
      );
    } finally {
      await supervisor?.close();
      await srv.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('wires sidecar.system_wake IPC -> DesktopNodeWssSupervisor.handleSystemWake for immediate WSS reconnect', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-r57-wake-'));
    const dataDir = path.join(tmpDir, '.leaf');
    let allowUpgrade = false;
    const srv = await startWssServer({
      authenticate: () => (allowUpgrade ? true : { ok: false, reason: 'service_unavailable', retryable: true }),
    });
    let supervisor: DesktopNodeWssSupervisor | null = null;
    let host: DesktopSidecarHost | null = null;
    let ipcServer: DesktopIpcServer | null = null;
    let ipcClient: DesktopIpcClient | null = null;

    try {
      supervisor = new DesktopNodeWssSupervisor({
        dataDir,
        homeDir: tmpDir,
        env: { HOME: tmpDir },
        url: srv.wsUrl,
        nodeId: 'desktop-wake-1',
        authToken: 'test-token',
        reconnectBaseMs: 30_000,
        reconnectMaxMs: 60_000,
        heartbeatIntervalMs: 30_000,
        remoteWorkspaceGcIntervalMs: 0,
        onTurn: async () => ({ outcome: 'ok', summary: 'ok' }),
      });
      host = new DesktopSidecarHost({
        homeDir: tmpDir,
        env: { HOME: tmpDir },
        scanOptions: { skipLocalModels: true },
        configPath: path.join(tmpDir, 'node-capabilities.json'),
        auditLogPath: path.join(tmpDir, 'node-audit.jsonl'),
        nodeId: supervisor.nodeId,
        wssClient: supervisor.wssClient,
        online: false,
      });
      supervisor.attachHost(host);

      const sockPath = resolveDesktopIpcEndpoint({ explicit: path.join(tmpDir, 'sidecar.sock'), role: 'sidecar' }).address;
      const authToken = 'r57-ipc-token';
      ipcServer = new DesktopIpcServer({
        host,
        supervisor,
        socketPath: sockPath,
        authToken,
        writeAuthTokenFile: false,
      });
      ipcClient = new DesktopIpcClient({ socketPath: sockPath, authToken });

      await ipcServer.start();
      supervisor.start();
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(supervisor.isConnected(), false);

      allowUpgrade = true;
      const t0 = Date.now();
      const res = (await ipcClient.call(SIDECAR_SHELL_METHODS.systemWake, { sleepMs: 4200 })) as {
        ok: boolean;
        reconnecting: boolean;
      };
      assert.equal(res.ok, true);
      assert.equal(res.reconnecting, true);

      await waitFor(() => supervisor!.isConnected(), 3_000, 'immediate wake reconnect via sidecar.system_wake');
      const elapsedMs = Date.now() - t0;
      assert.ok(elapsedMs < 3_000, `expected immediate reconnect after sidecar.system_wake, took ${elapsedMs}ms`);
    } finally {
      await ipcClient?.close().catch(() => {});
      await ipcServer?.close().catch(() => {});
      await supervisor?.close();
      await host?.close();
      await srv.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('does not permanently revoke paired desktop identity on clock_skew_exceeded 401 and reconnects after clock syncs', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-r57-skew-'));
    const dataDir = path.join(tmpDir, '.leaf');
    const keypair = generateNodeEd25519Keypair();
    let serverClockOffsetMs = 10 * 60_000; // Server sees client as 10m skewed initially.

    const auth = createCombinedNodeAuthenticator({
      resolveCredential: async (nodeId) => {
        if (nodeId !== 'desktop-skew-1') return null;
        return { nodeId, publicKeyPem: keypair.publicKeyPem, status: 'active' };
      },
      now: () => Date.now() + serverClockOffsetMs,
    });

    const srv = await startWssServer({
      authenticate: (req) => auth.authenticateUpgrade(req),
    });
    let supervisor: DesktopNodeWssSupervisor | null = null;

    try {
      const idPath = resolveRemoteNodeIdentityPath({ dataDir, homeDir: tmpDir, env: { HOME: tmpDir } });
      fs.mkdirSync(path.dirname(idPath), { recursive: true });
      fs.writeFileSync(
        idPath,
        JSON.stringify({
          schemaVersion: 1,
          nodeId: 'desktop-skew-1',
          credentialId: 'cred-skew-1',
          keyId: 'key-skew-1',
          keyAlg: 'ed25519',
          baseUrl: srv.baseUrl,
          wsUrl: srv.wsUrl,
          publicKeyPem: keypair.publicKeyPem,
          privateKeyPem: keypair.privateKeyPem,
          pairedAt: Date.now(),
        }),
        { mode: 0o600 },
      );

      const disconnects: string[] = [];
      supervisor = new DesktopNodeWssSupervisor({
        dataDir,
        homeDir: tmpDir,
        env: { HOME: tmpDir },
        reconnectBaseMs: 40,
        reconnectMaxMs: 80,
        identityPollIntervalMs: 50,
        remoteWorkspaceGcIntervalMs: 0,
        onTurn: async () => ({ outcome: 'ok', summary: 'ok' }),
        onDisconnected: (reason) => {
          disconnects.push(reason);
          // Once client observes clock_skew_exceeded, simulate NTP clock resync.
          if (reason === 'clock_skew_exceeded:http_401') {
            serverClockOffsetMs = 0;
          }
        },
      });

      const ack = await supervisor.waitUntilConnected(5_000);
      assert.equal(ack.type, 'control.hello_ack');
      assert.equal(supervisor.isConnected(), true);
      assert.ok(
        disconnects.includes('clock_skew_exceeded:http_401'),
        `expected clock_skew_exceeded:http_401 disconnect, got ${JSON.stringify(disconnects)}`,
      );
      assert.ok(
        !disconnects.some((r) => r.includes('credential_revoked')),
        `must not mark desktop identity revoked on clock skew, got ${JSON.stringify(disconnects)}`,
      );
    } finally {
      await supervisor?.close();
      await srv.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('forwards appVersion and nodeSha from DesktopNodeWssSupervisor env during node.hello handshake', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-sup-version-'));
    const dataDir = path.join(tmpDir, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const keypair = generateNodeEd25519Keypair();
    const auth = createCombinedNodeAuthenticator({
      resolveCredential: async (nodeId) =>
        nodeId === 'desktop-ver-1'
          ? { nodeId, publicKeyPem: keypair.publicKeyPem, status: 'active' }
          : null,
    });
    const srv = await startWssServer({
      authenticate: (req) => auth.authenticateUpgrade(req),
    });
    let supervisor: DesktopNodeWssSupervisor | null = null;
    try {
      const idPath = resolveRemoteNodeIdentityPath({ dataDir, homeDir: tmpDir, env: { HOME: tmpDir } });
      fs.mkdirSync(path.dirname(idPath), { recursive: true });
      fs.writeFileSync(
        idPath,
        JSON.stringify({
          schemaVersion: 1,
          nodeId: 'desktop-ver-1',
          credentialId: 'cred-ver-1',
          keyId: 'key-ver-1',
          keyAlg: 'ed25519',
          baseUrl: srv.baseUrl,
          wsUrl: srv.wsUrl,
          publicKeyPem: keypair.publicKeyPem,
          privateKeyPem: keypair.privateKeyPem,
          pairedAt: Date.now(),
        }),
        { mode: 0o600 },
      );

      supervisor = new DesktopNodeWssSupervisor({
        dataDir,
        homeDir: tmpDir,
        env: {
          HOME: tmpDir,
          LEAF_APP_VERSION: '0.1.4',
          LEAF_DESKTOP_BUILD_SHA: '9796b76d',
        },
        remoteWorkspaceGcIntervalMs: 0,
        onTurn: async () => ({ outcome: 'ok', summary: 'ok' }),
      });

      await supervisor.waitUntilConnected(5_000);
      const registered = srv.wss.getNode('desktop-ver-1');
      assert.ok(registered);
      assert.equal(registered.appVersion, '0.1.4');
      assert.equal(registered.nodeSha, '9796b76d');
    } finally {
      await supervisor?.close();
      await srv.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('exposes live childConnection state (null -> reconnecting with transport error -> connected -> revoked disconnected -> null) across host.getNodeStatus() and runtime push events', async () => {
    const tmpDir = makeTmpDir('leaf-i4834-child-status-');
    const dataDir = path.join(tmpDir, '.leaf');
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const identityPath = resolveRemoteNodeIdentityPath({ dataDir, env: { HOME: tmpDir } });
    const keypair = generateNodeEd25519Keypair();

    // Reserve a free ephemeral port and close it initially so initial connect hits ECONNREFUSED
    const probeServer = http.createServer();
    await new Promise<void>((resolve) => probeServer.listen(0, '127.0.0.1', () => resolve()));
    const port = (probeServer.address() as { port: number }).port;
    await new Promise<void>((resolve) => probeServer.close(() => resolve()));

    const baseUrl = `http://127.0.0.1:${port}`;
    const wsUrl = `ws://127.0.0.1:${port}/ws/node`;

    let revoked = false;
    let httpServer: http.Server | null = null;
    let wssServer: ControlPlaneWssServer | null = null;
    let supervisor: DesktopNodeWssSupervisor | null = null;
    let host: DesktopSidecarHost | null = null;

    try {
      supervisor = new DesktopNodeWssSupervisor({
        dataDir,
        homeDir: tmpDir,
        env: { HOME: tmpDir },
        allowUnpairedStandby: true,
        reconnectBaseMs: 40,
        reconnectMaxMs: 80,
        identityPollIntervalMs: 30,
        remoteWorkspaceGcIntervalMs: 0,
        onTurn: async () => ({ outcome: 'ok' }),
      });
      host = new DesktopSidecarHost({
        nodeId: 'desktop-local',
        homeDir: tmpDir,
        dataDir,
        env: { HOME: tmpDir },
        online: false,
        wssClient: supervisor.wssClient,
        scanOptions: { skipLocalModels: true },
      });
      const runtimeEvents: Array<HostBridgeEvent & { type: 'runtime' }> = [];
      host.subscribe((ev) => {
        if (ev.type === 'runtime') runtimeEvents.push(ev);
      });
      supervisor.attachHost(host);
      supervisor.start();

      // 1. Unpaired standby -> childConnection is explicitly null
      assert.equal((await host.getNodeStatus()).childConnection, null);

      // 2. Write paired identity while host port is closed -> transitions to reconnecting with ECONNREFUSED even while online stays false
      fs.writeFileSync(
        identityPath,
        JSON.stringify({
          schemaVersion: 1,
          nodeId: 'macbook-child-i4834',
          credentialId: 'cred-i4834',
          keyId: 'key-i4834',
          keyAlg: 'ed25519',
          baseUrl,
          wsUrl,
          publicKeyPem: keypair.publicKeyPem,
          privateKeyPem: keypair.privateKeyPem,
          pairedAt: Date.now(),
        }),
        { mode: 0o600 },
      );

      await waitForCondition(async () => {
        const st = await host!.getNodeStatus();
        return st.childConnection?.state === 'reconnecting' && st.childConnection?.reason === 'ECONNREFUSED';
      }, 4_000, 20);
      const reconnectingSnap = await host.getNodeStatus();
      assert.equal(reconnectingSnap.online, false);
      assert.deepEqual(reconnectingSnap.childConnection, {
        state: 'reconnecting',
        nodeId: 'macbook-child-i4834',
        baseUrl,
        wsUrl,
        owner: 'desktop',
        reason: 'ECONNREFUSED',
      });
      assert.ok(
        runtimeEvents.some((ev) => ev.status.childConnection?.state === 'reconnecting' && ev.status.childConnection?.reason === 'ECONNREFUSED'),
        'must push runtime event when childConnection transitions to reconnecting while online stays false',
      );

      // 3. Start host WSS server -> transitions to connected
      const auth = createCombinedNodeAuthenticator({
        resolveCredential: async (nodeId) => {
          if (nodeId !== 'macbook-child-i4834') return null;
          return { nodeId, publicKeyPem: keypair.publicKeyPem, status: revoked ? 'revoked' : 'active' };
        },
      });
      wssServer = new ControlPlaneWssServer({
        authenticate: (req) => auth.authenticateUpgrade(req),
      });
      httpServer = createServer((_req, res) => { res.writeHead(404); res.end(); });
      httpServer.on('upgrade', (req, socket, head) => wssServer!.handleUpgrade(req, socket, head));
      await new Promise<void>((resolve) => httpServer!.listen(port, '127.0.0.1', () => resolve()));

      await waitForCondition(async () => (await host!.getNodeStatus()).childConnection?.state === 'connected', 4_000, 20);
      const connectedSnap = await host.getNodeStatus();
      assert.equal(connectedSnap.online, true);
      assert.deepEqual(connectedSnap.childConnection, {
        state: 'connected',
        nodeId: 'macbook-child-i4834',
        baseUrl,
        wsUrl,
        owner: 'desktop',
      });

      // 4. Revoke credential and disconnect -> transitions to disconnected with credential_revoked
      revoked = true;
      wssServer.disconnectNode('macbook-child-i4834', 'credential_revoked');
      await waitForCondition(async () => {
        const st = await host!.getNodeStatus();
        return st.childConnection?.state === 'disconnected' && Boolean(st.childConnection?.reason?.includes('credential_revoked'));
      }, 4_000, 20);
      assert.equal((await host.getNodeStatus()).online, false);

      // 5. Leave host (delete identity) -> childConnection returns to null
      fs.unlinkSync(identityPath);
      await waitForCondition(async () => (await host!.getNodeStatus()).childConnection === null, 4_000, 20);
    } finally {
      await supervisor?.close();
      await host?.close();
      await wssServer?.close();
      if (httpServer) await new Promise<void>((resolve) => httpServer!.close(() => resolve()));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('counts active remote turns in leaf_desktop_get_node_status, runtime events, and update drain', async () => {
    const tmpDir = makeTmpDir('leaf-i4841-unit-');
    const dataDir = path.join(tmpDir, '.leaf');
    const srv = await startWssServer({ nodeTokens: { 'desktop-i4841-1': 'tok-i4841' } });
    let localGwState: 'idle' | 'busy' | 'unreachable' = 'idle';
    const turnGates = new Map<string, () => void>();
    const startedTurns = new Set<string>();
    const runtimeCounts: number[] = [];
    let supervisor: DesktopNodeWssSupervisor | null = null;
    let host: DesktopSidecarHost | null = null;
    let ipcServer: DesktopIpcServer | null = null;
    let ipcClient: DesktopIpcClient | null = null;

    try {
      supervisor = new DesktopNodeWssSupervisor({
        dataDir,
        homeDir: tmpDir,
        env: { HOME: tmpDir },
        url: srv.wsUrl,
        nodeId: 'desktop-i4841-1',
        authToken: 'tok-i4841',
        heartbeatIntervalMs: 30_000,
        remoteWorkspaceGcIntervalMs: 0,
        runtimes: [{ agentType: 'default', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }],
        onTurn: async (turn) => {
          startedTurns.add(turn.turnId);
          await new Promise<void>((resolve) => {
            turnGates.set(turn.turnId, resolve);
          });
          return { outcome: 'ok', summary: `done:${turn.turnId}` };
        },
      });
      host = new DesktopSidecarHost({
        homeDir: tmpDir,
        env: { HOME: tmpDir, LEAF_GATEWAY_URL: 'http://127.0.0.1:17941' },
        configPath: path.join(tmpDir, 'node-capabilities.json'),
        auditLogPath: path.join(tmpDir, 'node-audit.jsonl'),
        nodeId: supervisor.nodeId,
        wssClient: supervisor.wssClient,
        online: false,
        hideOnClose: false,
        scanOptions: { skipLocalModels: true },
        enableHotReloadWatcher: false,
        fetchImpl: async () => {
          if (localGwState === 'unreachable') throw new Error('ECONNREFUSED');
          const agents = localGwState === 'busy' ? [{ id: 'w-local', kind: 'worker', status: 'running' }] : [];
          return Response.json({ agents, more: false });
        },
      });
      host.subscribe((ev) => {
        if (ev.type === 'runtime') runtimeCounts.push(ev.status.activeTaskCount);
      });
      supervisor.attachHost(host);

      const sockPath = resolveDesktopIpcEndpoint({ explicit: path.join(tmpDir, 'sidecar.sock'), role: 'sidecar' }).address;
      const authToken = 'i4841-unit-ipc-token';
      ipcServer = new DesktopIpcServer({
        host,
        supervisor,
        socketPath: sockPath,
        authToken,
        writeAuthTokenFile: false,
      });
      ipcClient = new DesktopIpcClient({ socketPath: sockPath, authToken });

      await ipcServer.start();
      await supervisor.waitUntilConnected(4_000);

      const getStatus = () =>
        ipcClient!.call<{
          online: boolean;
          activeTaskCount: number;
          activeTaskCountKnown: boolean;
          gatewayBusyActorsUnknown: boolean;
        }>('leaf_desktop_get_node_status');

      // Idle baseline
      const idle0 = await getStatus();
      assert.equal(idle0.online, true);
      assert.equal(idle0.activeTaskCountKnown, true);
      assert.equal(idle0.gatewayBusyActorsUnknown, false);
      assert.equal(idle0.activeTaskCount, 0);

      // Dispatch 1st remote turn and hold it open
      assert.equal(
        srv.wss.dispatchTurn({
          nodeId: 'desktop-i4841-1',
          turnId: 'turn-i4841-a',
          agentType: 'default',
          actionScope: makeScope('hold remote turn A'),
        }).ok,
        true,
      );
      await waitFor(() => startedTurns.has('turn-i4841-a'), 3_000, 'turn A started');

      const busy1 = await getStatus();
      assert.equal(busy1.online, true);
      assert.equal(busy1.activeTaskCountKnown, true);
      assert.equal(busy1.gatewayBusyActorsUnknown, false);
      assert.equal(busy1.activeTaskCount, 1);
      assert.ok(runtimeCounts.includes(1), `expected runtime event with activeTaskCount=1, got ${JSON.stringify(runtimeCounts)}`);

      // Update drain & non-hidden window close must also reflect active remote turns
      host.stageUpdate({ version: '0.1.5', artifactPath: '/tmp/leaf.dmg', sha256: 'a'.repeat(64) });
      const drainStatus = host.beginUpdateDrain();
      assert.equal(drainStatus.activeTaskCount, 1);
      assert.equal(drainStatus.readyToRestart, false);
      const closeWhileBusy = host.handleWindowCloseRequested();
      assert.equal(closeWhileBusy.shouldExitProcess, false);
      host.cancelUpdateDrain();

      // Local Gateway busy + remote turn active must sum disjoint counts (1 + 1 = 2)
      localGwState = 'busy';
      const busyCombined = await getStatus();
      assert.equal(busyCombined.activeTaskCountKnown, true);
      assert.equal(busyCombined.activeTaskCount, 2);

      // Local Gateway unreachable while remote turn active keeps known=false and preserves remote lower bound
      localGwState = 'unreachable';
      const unknownGw = await getStatus();
      assert.equal(unknownGw.activeTaskCountKnown, false);
      assert.equal(unknownGw.gatewayBusyActorsUnknown, true);
      assert.equal(unknownGw.activeTaskCount, 1);

      // Concurrent 2nd remote turn with idle local Gateway reports activeTaskCount=2
      localGwState = 'idle';
      assert.equal(
        srv.wss.dispatchTurn({
          nodeId: 'desktop-i4841-1',
          turnId: 'turn-i4841-b',
          agentType: 'default',
          actionScope: makeScope('hold remote turn B'),
        }).ok,
        true,
      );
      await waitFor(() => startedTurns.has('turn-i4841-b'), 3_000, 'turn B started');
      const busy2 = await getStatus();
      assert.equal(busy2.activeTaskCountKnown, true);
      assert.equal(busy2.activeTaskCount, 2);

      // Release both turns -> count returns to 0
      turnGates.get('turn-i4841-a')?.();
      turnGates.get('turn-i4841-b')?.();
      await waitForCondition(async () => (await getStatus()).activeTaskCount === 0, 3_000, 20);
      const idleFinal = await getStatus();
      assert.equal(idleFinal.activeTaskCountKnown, true);
      assert.equal(idleFinal.gatewayBusyActorsUnknown, false);
      assert.equal(idleFinal.activeTaskCount, 0);
      assert.equal(host.getUpdateStatus().activeTaskCount, 0);
    } finally {
      for (const release of turnGates.values()) release();
      await ipcClient?.close().catch(() => {});
      await ipcServer?.close().catch(() => {});
      await supervisor?.close();
      await host?.close();
      await srv.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it(
    'real ipc-transport.ts sidecar subprocess reports activeTaskCount>=1 during host-dispatched Ollama turn and returns to 0 after completion',
    { skip: process.platform === 'win32' ? '[PLATFORM_ONLY] POSIX UDS sidecar subprocess' : false },
    async () => {
      const stack = await startRealControlPlane();
      const homeDir = makeTmpDir('leaf-i4841-proc-');
      const dataDir = path.join(homeDir, '.leaf');
      const xdgDir = path.join(homeDir, 'xdg');
      const tmpDir = path.join(homeDir, 'tmp');
      fs.mkdirSync(xdgDir, { recursive: true });
      fs.mkdirSync(tmpDir, { recursive: true });
      const sockPath = path.join(homeDir, 'sidecar.sock');
      const entryFile = path.resolve(import.meta.dirname, '../src/ipc-transport.ts');
      const bootAuthToken = 'test-i4841-proc-sidecar-token-0123456789abcdef0123456789abcdef';

      const generateGate = Promise.withResolvers<void>();
      let generateStarted = false;
      const ollamaServer = createServer(async (req, res) => {
        if (req.url === '/api/tags') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ models: [{ name: 'fixture-i4841' }] }));
          return;
        }
        if (req.url === '/api/generate') {
          for await (const _chunk of req) { /* drain */ }
          generateStarted = true;
          await generateGate.promise;
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ response: 'i4841-ok' }));
          return;
        }
        res.writeHead(404).end();
      });

      const localIdleGw = createServer((req, res) => {
        if (req.url?.startsWith('/api/agents')) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ agents: [], more: false }));
          return;
        }
        res.writeHead(404).end();
      });

      let child: ReturnType<typeof spawn> | null = null;
      let ipcClient: DesktopIpcClient | null = null;
      try {
        ollamaServer.listen(0, '127.0.0.1');
        await once(ollamaServer, 'listening');
        const ollamaAddr = ollamaServer.address();
        assert.ok(ollamaAddr && typeof ollamaAddr !== 'string');

        localIdleGw.listen(0, '127.0.0.1');
        await once(localIdleGw, 'listening');
        const gwAddr = localIdleGw.address();
        assert.ok(gwAddr && typeof gwAddr !== 'string');
        const localGwUrl = `http://127.0.0.1:${gwAddr.port}`;

        const childEnv: NodeJS.ProcessEnv = {
          PATH: process.env.PATH ?? '',
          HOME: homeDir,
          TMPDIR: tmpDir,
          XDG_DATA_HOME: xdgDir,
          LEAF_DATA_DIR: dataDir,
          LEAF_STATE_DB: path.join(dataDir, 'state.db'),
          LEAF_TRACES_DIR: path.join(dataDir, 'traces'),
          LEAF_KERNEL_SOCK: path.join(dataDir, 'kernel.sock'),
          LEAF_KERNEL_SOCKET: path.join(dataDir, 'kernel.sock'),
          OLLAMA_HOST: `http://127.0.0.1:${ollamaAddr.port}`,
          LEAF_DESKTOP_SIDECAR_AUTH_TOKEN: bootAuthToken,
        };
        child = spawn(process.execPath, [entryFile, '--socket', sockPath], {
          env: childEnv,
          stdio: ['pipe', 'pipe', 'pipe'],
        });

        await waitForCondition(() => fs.existsSync(sockPath), 5_000, 25);
        ipcClient = new DesktopIpcClient({ socketPath: sockPath, authToken: bootAuthToken });
        await ipcClient.connect();

        // Bind child's idle local Gateway just like Tauri host does
        await ipcClient.call(SIDECAR_SHELL_METHODS.setGatewayUrl, { url: localGwUrl, generation: 1 });

        const nodeId = 'desktop-i4841-proc-1';
        await pairRemoteNode({
          url: stack.baseUrl,
          code: await stack.mintPairingCode(nodeId),
          nodeId,
          explicitNodeId: true,
          dataDir,
          env: childEnv,
        });

        await waitForCondition(() => {
          const node = stack.gateway.nodeBridge.getNode(nodeId);
          // node.hello updates the registry before control.hello_ack marks the
          // transport eligible for dispatch. Wait for both views so a busy CI
          // runner cannot race the dispatch readiness check in the gateway.
          return Boolean(
            node?.connected &&
              stack.gateway.nodeBridge.connectedNodeIds().includes(nodeId) &&
              node.runtimes.some((r) => r.agentType === 'ollama' && r.availableConcurrency >= 1),
          );
        }, 8_000, 40);

        const cas = new LocalCasBlobStore({ rootDir: path.join(stack.dir, 'v4', 'traces'), defaultCodec: 'raw' });
        const inputManifestSha256 = cas.putSync(
          Buffer.from(JSON.stringify({ runtimeId: 'ollama', model: 'fixture-i4841', prompt: 'hold open' })),
        ).sha256;

        const turnId = 'turn-i4841-proc-hold';
        const dispatch = stack.gateway.nodeBridge.dispatchTurn(nodeId, {
          turnId,
          agentType: 'ollama',
          actionScope: makeScope('hold ollama remote turn on child sidecar process'),
          sandboxMode: 'read_only',
          inputManifestSha256,
        });
        assert.equal(dispatch.ok, true);

        await waitFor(() => generateStarted, 5_000, 'Ollama /api/generate entered');
        assert.equal(stack.gateway.nodeBridge.getTurnLease(turnId)?.state, 'connected');

        const busyStatus = await ipcClient.call<{
          online: boolean;
          activeTaskCount: number;
          activeTaskCountKnown: boolean;
          gatewayBusyActorsUnknown: boolean;
        }>('leaf_desktop_get_node_status');
        assert.equal(busyStatus.online, true);
        assert.equal(busyStatus.activeTaskCountKnown, true);
        assert.equal(busyStatus.gatewayBusyActorsUnknown, false);
        assert.equal(busyStatus.activeTaskCount, 1);

        // Release Ollama response -> turn completes -> activeTaskCount returns to 0
        generateGate.resolve();
        await waitForCondition(() => stack.gateway.nodeBridge.getTurnLease(turnId)?.state === 'completed', 5_000, 25);
        assert.equal(stack.gateway.nodeBridge.getTurnLease(turnId)?.outcome, 'ok');

        await waitForCondition(async () => {
          const st = await ipcClient!.call<{ activeTaskCount: number; activeTaskCountKnown: boolean }>('leaf_desktop_get_node_status');
          return st.activeTaskCountKnown === true && st.activeTaskCount === 0;
        }, 3_000, 25);
      } finally {
        generateGate.resolve();
        await ipcClient?.close().catch(() => {});
        if (child && child.exitCode === null) {
          child.kill('SIGTERM');
          await new Promise<void>((resolve) => {
            const t = setTimeout(() => {
              if (child && child.exitCode === null) child.kill('SIGKILL');
              resolve();
            }, 2_000);
            child!.once('exit', () => {
              clearTimeout(t);
              resolve();
            });
          });
        }
        ollamaServer.close();
        localIdleGw.close();
        await stack.close();
        fs.rmSync(homeDir, { recursive: true, force: true });
      }
    },
  );

  it('attaches constructor opts.host immediately, clears online on forced WSS disconnect, and restores online on reconnect', async () => {
    const tmpDir = makeTmpDir('leaf-i5031-opts-host-');
    const token = 'leaf-i5031-token-12345';
    const nodeId = 'desktop-i5031-1';
    let host: DesktopSidecarHost | null = null;
    let supervisor: DesktopNodeWssSupervisor | null = null;
    let wssServer: ControlPlaneWssServer | null = null;
    try {
      wssServer = new ControlPlaneWssServer({ nodeTokens: { [nodeId]: token } });
      const addr = await wssServer.listen();
      const wsUrl = `ws://127.0.0.1:${addr.port}/ws/node`;

      host = new DesktopSidecarHost({
        nodeId,
        homeDir: tmpDir,
        env: { HOME: tmpDir, PATH: '' },
        enableHotReloadWatcher: false,
        scanOptions: { skipLocalModels: true },
      });
      const latestRuntime: { online?: boolean; state?: string } = {};
      host.subscribe((ev) => {
        if (ev.type === 'runtime') {
          latestRuntime.online = ev.status.online;
          latestRuntime.state = ev.status.childConnection?.state;
        }
      });

      let disconnected = false;
      let onlineAtDisconnectCallback: boolean | undefined;
      let stateAtDisconnectCallback: string | undefined;
      supervisor = new DesktopNodeWssSupervisor({
        host,
        homeDir: tmpDir,
        dataDir: path.join(tmpDir, 'data'),
        env: { HOME: tmpDir, PATH: '' },
        url: wsUrl,
        nodeId,
        authToken: token,
        reconnectBaseMs: 50,
        reconnectMaxMs: 100,
        remoteWorkspaceGcIntervalMs: 0,
        remoteCasBlobGcIntervalMs: 0,
        onDisconnected: () => {
          disconnected = true;
          onlineAtDisconnectCallback = latestRuntime.online;
          stateAtDisconnectCallback = latestRuntime.state;
        },
      });

      // Constructor opts.host must attach and sync initial offline state immediately.
      assert.equal((await host.getNodeStatus()).online, false);

      const ack = await supervisor.waitUntilConnected(3_000);
      assert.equal(ack.type, 'control.hello_ack');
      const connectedStatus = await host.getNodeStatus();
      assert.equal(connectedStatus.online, true);
      assert.equal(connectedStatus.childConnection?.state, 'connected');

      // Force server close -> host status must flip offline synchronously before onDisconnected returns.
      await wssServer.close();
      wssServer = null;
      await waitForCondition(() => disconnected, NON_MODEL_WSS_WAIT_MS, 20, 'forced WSS disconnect callback');
      assert.equal(onlineAtDisconnectCallback, false);
      assert.equal(stateAtDisconnectCallback, 'reconnecting');
      const offlineStatus = await host.getNodeStatus();
      assert.equal(offlineStatus.online, false);
      assert.equal(offlineStatus.childConnection?.state, 'reconnecting');

      // Restart server on the same port -> supervisor reconnects and restores online state.
      wssServer = new ControlPlaneWssServer({ port: addr.port, nodeTokens: { [nodeId]: token } });
      await wssServer.listen();
      await waitForCondition(() => supervisor!.isConnected(), 3_000, 20, 'WSS reconnect recovery');
      const reconnectedStatus = await host.getNodeStatus();
      assert.equal(reconnectedStatus.online, true);
      assert.equal(reconnectedStatus.childConnection?.state, 'connected');
    } finally {
      await supervisor?.close();
      await host?.close();
      await wssServer?.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

function listCasBlobFiles(casRoot: string): string[] {
  if (!fs.existsSync(casRoot)) return [];
  const files: string[] = [];
  for (const shard of fs.readdirSync(casRoot, { withFileTypes: true })) {
    if (!shard.isDirectory() || !/^[0-9a-f]{2}$/.test(shard.name)) continue;
    const shardDir = path.join(casRoot, shard.name);
    for (const ent of fs.readdirSync(shardDir, { withFileTypes: true })) {
      if (!ent.isFile()) continue;
      files.push(path.join(shardDir, ent.name));
    }
  }
  return files;
}

function backdateMtime(filePath: string, targetMs: number): void {
  const sec = targetMs / 1000;
  fs.utimesSync(filePath, sec, sec);
}

describe('DesktopNodeWssSupervisor local CAS blob GC (startup, periodic, capacity & protection)', () => {
  it('sweeps expired cas-blobs periodically and on restart after multi-round desktop turns and workspace cleanup, plus enforces maxTotalBytes', async () => {
    const stack = await startRealControlPlane({ prefix: 'leaf-i4844-cp-' });
    const homeDir = makeTmpDir('leaf-i4844-home-');
    const dataDir = path.join(homeDir, '.leaf');
    const casRoot = path.join(dataDir, 'cas-blobs');
    const serverCas = new LocalCasBlobStore({ rootDir: path.join(stack.dir, 'v4', 'traces'), defaultCodec: 'raw' });
    let sup: DesktopNodeWssSupervisor | null = null;
    let supRestarted: DesktopNodeWssSupervisor | null = null;
    let supCap: DesktopNodeWssSupervisor | null = null;

    try {
      const nodeId = 'desktop-i4844-gc';
      const pairCode = await stack.mintPairingCode('I4844-Desktop-GC');
      await pairRemoteNode({
        url: stack.baseUrl,
        code: pairCode,
        nodeId,
        explicitNodeId: true,
        dataDir,
        env: { HOME: homeDir },
      });

      const workspaceMgr = new RemoteCasWorkspaceManager(dataDir);
      const executeTurn = async (
        turn: { turnId: string; actorId?: string; issueId?: string; inputManifestSha256?: string },
        hydratedBlobPaths: ReadonlyMap<string, string>,
        _signal: AbortSignal,
        blobStore: LocalCasBlobStore,
      ) => {
        const acq = workspaceMgr.acquireWorkspace(turn.actorId ?? 'worker-i4844', turn.issueId ?? 'I4844', Date.now());
        try {
          assert.ok(turn.inputManifestSha256 && hydratedBlobPaths.has(turn.inputManifestSha256));
          fs.writeFileSync(path.join(acq.workspaceDir, 'last-turn.txt'), turn.turnId, 'utf8');
          const outPut = blobStore.putSync(Buffer.from(JSON.stringify({ turnId: turn.turnId, ok: true }), 'utf8'));
          return { outcome: 'ok' as const, outputSha256: outPut.sha256 };
        } finally {
          acq.release();
        }
      };

      const dispatchRound = async (round: number) => {
        const fileBuf = Buffer.from(`round-${round}-payload-`.repeat(64), 'utf8');
        const fileSha = serverCas.putSync(fileBuf, { codec: 'raw' }).sha256;
        const manifestSha = serverCas.putSync(
          Buffer.from(JSON.stringify({ prompt: `round ${round}`, files: [{ path: 'data.bin', sha256: fileSha }] }), 'utf8'),
          { codec: 'raw' },
        ).sha256;
        const turnId = `turn-i4844-r${round}`;
        const dispatched = stack.gateway.nodeBridge.dispatchTurn(nodeId, {
          turnId,
          actorId: 'worker-i4844',
          issueId: 'I4844',
          agentType: 'default',
          actionScope: makeScope(`I4844 round ${round}`),
          inputManifestSha256: manifestSha,
          blobRefs: [fileSha],
        });
        assert.equal(dispatched.ok, true);
        await waitForCondition(
          () => stack.gateway.nodeBridge.getTurnLease(turnId)?.state === 'completed',
          4_000,
          15,
        );
        assert.equal(stack.gateway.nodeBridge.getTurnLease(turnId)?.outcome, 'ok');
      };

      sup = new DesktopNodeWssSupervisor({
        dataDir,
        homeDir,
        workspaceManager: workspaceMgr,
        env: {
          HOME: homeDir,
          LEAF_REMOTE_CAS_GC_INTERVAL_MS: '60',
          LEAF_REMOTE_WORKSPACE_GC_INTERVAL_MS: '60',
        },
        executeRemoteTurn: executeTurn,
      });
      await sup.waitUntilConnected(5_000);

      // 1. Run 3 rounds -> 3 * (input file + manifest + output) = 9 distinct CAS objects.
      for (let r = 1; r <= 3; r += 1) {
        await dispatchRound(r);
      }
      assert.equal(listCasBlobFiles(casRoot).length, 9, 'expected 9 CAS blobs after 3 rounds');

      // Clean up remote workspace via control plane and confirm workspace is gone while blobs remain.
      const wsDir = path.join(dataDir, 'remote-workspaces', computeRemoteWorkspaceKey('worker-i4844', 'I4844'));
      assert.equal(fs.existsSync(wsDir), true);
      assert.equal(
        stack.gateway.nodeBridge.cleanupWorkspace(nodeId, { actorId: 'worker-i4844', issueId: 'I4844', reason: 'test_done' }),
        true,
      );
      await waitForCondition(() => !fs.existsSync(wsDir), 3_000, 20);
      assert.equal(listCasBlobFiles(casRoot).length, 9);

      // 2. Simulate TTL expiry (> 24h) -> periodic GC timer sweeps all 9 expired blobs down to 0.
      const expired25h = Date.now() - 25 * 60 * 60_000;
      for (const f of listCasBlobFiles(casRoot)) backdateMtime(f, expired25h);
      await waitForCondition(() => listCasBlobFiles(casRoot).length === 0, 3_000, 25);

      // 3. Run 2 more rounds -> 6 blobs accumulate -> clean workspace -> close supervisor -> backdate >24h
      //    -> restart with LEAF_REMOTE_CAS_GC_INTERVAL_MS=0 -> startup GC sweeps all 6 blobs immediately.
      for (let r = 4; r <= 5; r += 1) {
        await dispatchRound(r);
      }
      assert.equal(listCasBlobFiles(casRoot).length, 6);
      await sup.close('test_restart');
      sup = null;

      for (const f of listCasBlobFiles(casRoot)) backdateMtime(f, Date.now() - 25 * 60 * 60_000);
      supRestarted = new DesktopNodeWssSupervisor({
        dataDir,
        homeDir,
        env: {
          HOME: homeDir,
          LEAF_REMOTE_CAS_GC_INTERVAL_MS: '0',
          LEAF_REMOTE_WORKSPACE_GC_INTERVAL_MS: '0',
        },
        executeRemoteTurn: executeTurn,
      });
      await supRestarted.waitUntilConnected(5_000);
      assert.equal(listCasBlobFiles(casRoot).length, 0, 'startup GC must sweep expired blobs on desktop restart');
      await supRestarted.close('test_restart_done');
      supRestarted = null;

      // 4. Verify soft byte cap (`LEAF_REMOTE_CAS_MAX_BYTES`) evicts oldest unprotected blobs while keeping newest.
      const localStore = new LocalCasBlobStore({ rootDir: casRoot, defaultCodec: 'raw' });
      const now = Date.now();
      const bOldest = localStore.putSync(Buffer.alloc(2_000, 0x61), { codec: 'raw', now });
      const bMiddle = localStore.putSync(Buffer.alloc(2_000, 0x62), { codec: 'raw', now });
      const bNewest = localStore.putSync(Buffer.alloc(2_000, 0x63), { codec: 'raw', now });
      backdateMtime(bOldest.localPath, now - 4 * 60 * 60_000);
      backdateMtime(bMiddle.localPath, now - 3 * 60 * 60_000);
      backdateMtime(bNewest.localPath, now - 2 * 60 * 60_000);

      supCap = new DesktopNodeWssSupervisor({
        dataDir,
        homeDir,
        env: {
          HOME: homeDir,
          LEAF_REMOTE_CAS_GC_INTERVAL_MS: '0',
          LEAF_REMOTE_CAS_MAX_BYTES: '3000',
          LEAF_REMOTE_WORKSPACE_GC_INTERVAL_MS: '0',
        },
        executeRemoteTurn: executeTurn,
      });
      await supCap.waitUntilConnected(5_000);
      assert.equal(fs.existsSync(bOldest.localPath), false, 'oldest blob must be evicted under maxTotalBytes');
      assert.equal(fs.existsSync(bMiddle.localPath), false, 'second-oldest blob must be evicted under maxTotalBytes');
      assert.equal(fs.existsSync(bNewest.localPath), true, 'newest blob within byte cap must remain');
    } finally {
      await sup?.close('test_cleanup');
      await supRestarted?.close('test_cleanup');
      await supCap?.close('test_cleanup');
      await stack.close();
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it('strictly protects cas-blobs referenced by active turn leases and pending-turns checkpoints during periodic and startup GC', async () => {
    const stack = await startRealControlPlane({ prefix: 'leaf-i4844-prot-' });
    const homeDir = makeTmpDir('leaf-i4844-prot-home-');
    const dataDir = path.join(homeDir, '.leaf');
    const casRoot = path.join(dataDir, 'cas-blobs');
    const serverCas = new LocalCasBlobStore({ rootDir: path.join(stack.dir, 'v4', 'traces'), defaultCodec: 'raw' });
    let sup: DesktopNodeWssSupervisor | null = null;
    let supRestarted: DesktopNodeWssSupervisor | null = null;
    const allowTurnFinish = Promise.withResolvers<void>();

    try {
      const nodeId = 'desktop-i4844-protect';
      const pairCode = await stack.mintPairingCode('I4844-Desktop-Protect');
      await pairRemoteNode({
        url: stack.baseUrl,
        code: pairCode,
        nodeId,
        explicitNodeId: true,
        dataDir,
        env: { HOME: homeDir },
      });

      const activeManifestFileBytes = Buffer.from('nested-manifest-file-content-active', 'utf8');
      const activeManifestFileSha = serverCas.putSync(activeManifestFileBytes, { codec: 'raw' }).sha256;
      const activeBlobRefBytes = Buffer.from('direct-blob-ref-content-active', 'utf8');
      const activeBlobRefSha = serverCas.putSync(activeBlobRefBytes, { codec: 'raw' }).sha256;
      const activeManifestBytes = Buffer.from(
        JSON.stringify({ prompt: 'long active turn', files: [{ path: 'src/app.ts', sha256: activeManifestFileSha }] }),
        'utf8',
      );
      const activeManifestSha = serverCas.putSync(activeManifestBytes, { codec: 'raw' }).sha256;

      // Pre-seed pending-turns checkpoint blobs & active nested manifest file in local CAS.
      const localStore = new LocalCasBlobStore({ rootDir: casRoot, defaultCodec: 'raw' });
      const activeManifestFileLocal = localStore.putSync(activeManifestFileBytes, { codec: 'raw' });
      const pendingOutput = localStore.putSync('pending-turn-output-payload', { codec: 'raw' });
      const pendingUpload = localStore.putSync('pending-turn-artifact-payload', { codec: 'raw' });
      const pendingScope = crypto.createHash('sha256').update(JSON.stringify([stack.wsUrl, 'other-pending-node'])).digest('hex');
      const pendingScopeDir = path.join(casRoot, 'pending-turns', pendingScope);
      fs.mkdirSync(pendingScopeDir, { recursive: true, mode: 0o700 });
      const pendingTurnHash = crypto.createHash('sha256').update('turn-pending-unacked').digest('hex');
      fs.writeFileSync(
        path.join(pendingScopeDir, `${pendingTurnHash}.json`),
        JSON.stringify({
          encoded: JSON.stringify({
            type: 'turn.complete',
            turnId: 'turn-pending-unacked',
            leaseEpoch: 1,
            outcome: 'ok',
            outputSha256: pendingOutput.sha256,
            ts: Date.now(),
          }),
          uploads: [pendingUpload.sha256, pendingOutput.sha256],
        }),
        { mode: 0o600 },
      );

      const turnEntered = Promise.withResolvers<void>();
      let activeManifestLocalPath = '';
      let activeBlobRefLocalPath = '';

      sup = new DesktopNodeWssSupervisor({
        dataDir,
        homeDir,
        env: {
          HOME: homeDir,
          LEAF_REMOTE_CAS_GC_INTERVAL_MS: '50',
          LEAF_REMOTE_WORKSPACE_GC_INTERVAL_MS: '0',
        },
        executeRemoteTurn: async (_turn, hydratedBlobPaths, _signal, blobStore) => {
          activeManifestLocalPath = hydratedBlobPaths.get(activeManifestSha) ?? '';
          activeBlobRefLocalPath = hydratedBlobPaths.get(activeBlobRefSha) ?? '';
          assert.ok(activeManifestLocalPath && fs.existsSync(activeManifestLocalPath));
          assert.ok(activeBlobRefLocalPath && fs.existsSync(activeBlobRefLocalPath));
          turnEntered.resolve();
          await allowTurnFinish.promise;
          const out = blobStore.putSync('active-turn-completed-output', { codec: 'raw' });
          return { outcome: 'ok', outputSha256: out.sha256 };
        },
      });
      await sup.waitUntilConnected(5_000);

      const dispatched = stack.gateway.nodeBridge.dispatchTurn(nodeId, {
        turnId: 'turn-i4844-active-lease',
        actorId: 'worker-active',
        issueId: 'I4844',
        agentType: 'default',
        actionScope: makeScope('I4844 active lease protection'),
        inputManifestSha256: activeManifestSha,
        blobRefs: [activeBlobRefSha],
      });
      assert.equal(dispatched.ok, true);
      await turnEntered.promise;

      // While turn is actively executing, insert an unrelated expired blob AND backdate ALL blobs >24h.
      const disposable = localStore.putSync('unrelated-expired-blob', { codec: 'raw' });
      const expired25h = Date.now() - 25 * 60 * 60_000;
      for (const p of [
        disposable.localPath,
        activeManifestLocalPath,
        activeBlobRefLocalPath,
        activeManifestFileLocal.localPath,
        pendingOutput.localPath,
        pendingUpload.localPath,
      ]) {
        backdateMtime(p, expired25h);
      }

      // Wait for periodic GC to sweep the unrelated expired blob.
      await waitForCondition(() => !fs.existsSync(disposable.localPath), 3_000, 25);

      // A second Sidecar sharing this identity cannot see the owner's in-memory pins.
      const standby = new DesktopNodeWssSupervisor({ dataDir, homeDir, env: { HOME: homeDir } });
      try {
        standby.start();
        assert.equal(fs.existsSync(activeManifestLocalPath), true, 'standby must skip startup GC');
      } finally {
        await standby.close();
      }

      // Active lease refs (manifest, blobRefs, nested manifest file) AND pending-turns refs MUST all survive!
      assert.equal(fs.existsSync(activeManifestLocalPath), true, 'active lease inputManifestSha256 must be protected');
      assert.equal(fs.existsSync(activeBlobRefLocalPath), true, 'active lease blobRefs must be protected');
      assert.equal(fs.existsSync(activeManifestFileLocal.localPath), true, 'active lease nested manifest file must be protected');
      assert.equal(fs.existsSync(pendingOutput.localPath), true, 'pending-turns outputSha256 must be protected');
      assert.equal(fs.existsSync(pendingUpload.localPath), true, 'pending-turns uploads blob must be protected');

      // Finish the active turn -> release pin -> periodic GC must sweep its already-expired 3 input blobs now!
      allowTurnFinish.resolve();
      await waitForCondition(
        () => stack.gateway.nodeBridge.getTurnLease('turn-i4844-active-lease')?.state === 'completed',
        4_000,
        15,
      );
      await waitForCondition(
        () =>
          !fs.existsSync(activeManifestLocalPath) &&
          !fs.existsSync(activeBlobRefLocalPath) &&
          !fs.existsSync(activeManifestFileLocal.localPath),
        3_000,
        25,
      );

      // pending-turns blobs must STILL survive periodic GC and supervisor restart startup GC.
      assert.equal(fs.existsSync(pendingOutput.localPath), true);
      assert.equal(fs.existsSync(pendingUpload.localPath), true);

      await sup.close('test_restart');
      sup = null;

      supRestarted = new DesktopNodeWssSupervisor({
        dataDir,
        homeDir,
        env: {
          HOME: homeDir,
          LEAF_REMOTE_CAS_GC_INTERVAL_MS: '0',
          LEAF_REMOTE_WORKSPACE_GC_INTERVAL_MS: '0',
        },
        onTurn: async () => ({ outcome: 'ok' }),
      });
      await supRestarted.waitUntilConnected(5_000);
      assert.equal(fs.existsSync(pendingOutput.localPath), true, 'pending-turns outputSha256 must survive startup GC');
      assert.equal(fs.existsSync(pendingUpload.localPath), true, 'pending-turns uploads blob must survive startup GC');
    } finally {
      allowTurnFinish.resolve();
      await sup?.close('test_cleanup');
      await supRestarted?.close('test_cleanup');
      await stack.close();
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });
});

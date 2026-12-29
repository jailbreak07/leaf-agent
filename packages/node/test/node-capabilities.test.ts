import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { KernelServer, openKernelDb, type NodeDisconnectResponse } from '../../kernel/src/index.ts';
import {
  ControlPlaneWssServer,
  GatewayNodeWssBridge,
  LazyKernelUdsRpcClient,
  LeafNodeClient,
  MAX_CAPABILITY_MANIFEST_BYTES,
  NodeCapabilitiesWatcher,
  PROTOCOL_VERSION,
  ProtocolValidationError,
  buildNodeCapabilityManifest,
  computeTurnCapabilityMount,
  decodeFrame,
  encodeFrame,
  extractAdvertisedCapabilities,
  loadNodeCapabilitiesConfig,
  mergeScanIntoConfig,
  saveNodeCapabilitiesConfig,
  scanLocalNodeCapabilities,
  validateFrame,
  type HotSyncWssClientLike,
  type NodeCapabilitiesConfig,
  type NodeHeartbeatFrame,
  type NodeHelloFrame,
  type TurnAssignFrame,
} from '../src/index.ts';
import { openNode24WebSocket } from '../src/rfc6455.ts';
import { makeNodeCapabilitiesConfig } from './helpers/fixtures.ts';
import { makeScope } from './helpers/wss.ts';

function makeConfig(overrides: {
  tiers?: Partial<NodeCapabilitiesConfig['tiers']>;
  enabledCapabilities?: string[];
  desktopCapabilities?: string[];
} = {}): NodeCapabilitiesConfig {
  return makeNodeCapabilitiesConfig({
    tiers: { tier4DesktopControl: true, ...(overrides.tiers ?? {}) },
    enabledCapabilities: overrides.enabledCapabilities ?? [],
    desktopCapabilities: overrides.desktopCapabilities ?? [],
  });
}

describe('4 Lightweight Node Capability Hooks + Real Kernel E2E', () => {
  it('Hooks #1-#3: round-trips RuntimeCapability extensions, manifest fields, 64 KiB cap, secret blocking, and TurnAssignFrame extensions', () => {
    const ts = 1_700_500_000_000;
    const scope = makeScope('verify capability hooks');

    // Hook #1 + #2: NodeHelloFrame with models/sandboxModes/driverVersion + capabilities/manifestRev/capabilityManifest
    const hello: NodeHelloFrame = {
      type: 'node.hello',
      protocolVersion: PROTOCOL_VERSION,
      nodeId: 'mac-node-1',
      os: 'darwin',
      arch: 'arm64',
      placement: 'desktop',
      transportMode: 'remote-cas',
      capabilities: ['browser', 'mcp:linear'],
      manifestRev: 1,
      capabilityManifest: { harnesses: ['codex', 'claude'], mcp: [{ id: 'linear', envKeys: ['LINEAR_API_KEY'] }] },
      runtimes: [
        {
          agentType: 'codex',
          maxConcurrency: 2,
          availableConcurrency: 2,
          health: 'healthy',
          models: ['gpt-6.3-astra', 'o4-mini'],
          sandboxModes: ['read_only', 'workspace_write'],
          driverVersion: '0.12.0',
        },
      ],
      activeLeases: [],
      ts,
    };
    assert.deepEqual(decodeFrame(encodeFrame(hello)), hello);

    // Hook #2: NodeHeartbeatFrame with capabilities/manifestRev/capabilityManifest
    const hb: NodeHeartbeatFrame = {
      type: 'node.heartbeat',
      nodeId: 'mac-node-1',
      runtimes: hello.runtimes,
      activeLeases: [],
      capabilities: ['browser', 'mcp:linear', 'ollama'],
      manifestRev: 2,
      capabilityManifest: { harnesses: ['codex'], localModels: ['llama3.3'] },
      ts,
    };
    assert.deepEqual(decodeFrame(encodeFrame(hb)), hb);

    // Hook #2: 64 KiB capabilityManifest ceiling enforced fail-closed
    const exactLimitVal = 'a'.repeat(MAX_CAPABILITY_MANIFEST_BYTES - '{"d":""}'.length);
    assert.equal(Buffer.byteLength(JSON.stringify({ d: exactLimitVal }), 'utf8'), MAX_CAPABILITY_MANIFEST_BYTES);
    assert.doesNotThrow(() => validateFrame({ ...hb, capabilityManifest: { d: exactLimitVal } }));

    const overLimitVal = 'a'.repeat(MAX_CAPABILITY_MANIFEST_BYTES - '{"d":""}'.length + 1);
    assert.throws(
      () => validateFrame({ ...hb, capabilityManifest: { d: overLimitVal } }),
      (err: unknown) => err instanceof ProtocolValidationError && err.code === 'MANIFEST_TOO_LARGE',
    );
    assert.throws(
      () => validateFrame({ ...hello, capabilityManifest: { d: overLimitVal } }),
      (err: unknown) => err instanceof ProtocolValidationError && err.code === 'MANIFEST_TOO_LARGE',
    );

    // Hook #2: findSecretViolation() wired into validateFrame() & encodeFrame() blocks leaked secrets
    const secretSamples = [
      'sk-ant-' + 'api03-1234567890abcdef',
      'sk-proj-' + '1234567890abcdefghij',
      'ghp_' + '1234567890abcdef1234',
      'AKIA' + 'IOSFODNN7EXAMPLE',
      'Bearer eyJ' + 'hbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9',
      'OPENAI_API_KEY=my-secret-val',
      'https://user:supersecret@proxy.example.com:8080',
      '-----BEGIN ' + 'PRIVATE KEY-----\nMIIBVQIBADANBg==\n-----END PRIVATE KEY-----',
    ];
    for (const secret of secretSamples) {
      assert.throws(
        () => validateFrame({ ...hb, capabilityManifest: { leaked: secret } }),
        (err: unknown) => err instanceof ProtocolValidationError && err.code === 'SECRET_VIOLATION',
        `Expected validateFrame to reject secret in capabilityManifest: ${secret.slice(0, 12)}`,
      );
      assert.throws(
        () => encodeFrame({ ...hb, capabilityManifest: { leaked: secret } }),
        (err: unknown) => err instanceof ProtocolValidationError && err.code === 'SECRET_VIOLATION',
        `Expected encodeFrame to reject secret in capabilityManifest: ${secret.slice(0, 12)}`,
      );
    }
    assert.throws(
      () => validateFrame({ type: 'turn.progress', turnId: 't1', leaseEpoch: 1, status: 'streaming', summary: 'token=ghp_' + '1234567890abcdef1234', ts }),
      (err: unknown) => err instanceof ProtocolValidationError && err.code === 'SECRET_VIOLATION',
    );

    // Hook #3: TurnAssignFrame optional model, sandboxMode, requiredCapabilities
    const assign: TurnAssignFrame = {
      type: 'turn.assign',
      turnId: 'turn-i3526-1',
      leaseEpoch: 1,
      agentType: 'codex',
      actionScope: scope,
      model: 'gpt-6.3-astra',
      sandboxMode: 'workspace_write',
      requiredCapabilities: ['browser', 'mcp:linear'],
      ts,
    };
    assert.deepEqual(decodeFrame(encodeFrame(assign)), assign);

    // Invalid sandboxMode rejected
    assert.throws(
      () => validateFrame({ ...assign, sandboxMode: 'root_unrestricted' }),
      (err: unknown) => err instanceof ProtocolValidationError && err.code === 'INVALID_FRAME',
    );
  });

  it('Hook #4 + Real Kernel E2E: forwards hello/heartbeat manifest hot-updates, dispatches TurnAssignFrame model/sandboxMode/requiredCapabilities, and fastReleases leases on host_sleep', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i3526-e2e-'));
    const db = openKernelDb(path.join(tmpDir, 'state.db'));
    const sockPath = path.join(tmpDir, 'kernel.sock');
    const kernel = new KernelServer(db, {
      socketPath: sockPath,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
      idleSweepIntervalMs: 0,
    });
    const uds = new LazyKernelUdsRpcClient(sockPath);

    const bridge = new GatewayNodeWssBridge({
      authenticate: () => ({
        ok: true,
        allowedNodeId: 'mac-e2e-1',
        allowedPlacement: 'desktop',
        allowedCapabilities: ['browser', 'opencli', 'mcp:linear'],
      }),
      kernelSocketPath: sockPath,
      heartbeatIntervalMs: 30_000,
    });

    const receivedTurns: TurnAssignFrame[] = [];
    let resolveTurnReceived!: () => void;
    const turnReceivedPromise = new Promise<void>((r) => { resolveTurnReceived = r; });

    let client: LeafNodeClient | null = null;

    try {
      await kernel.start();
      const addr = await bridge.wssServer.listen();

      client = new LeafNodeClient({
        nodeId: 'mac-e2e-1',
        url: addr.url,
        os: 'darwin',
        arch: 'arm64',
        placement: 'desktop',
        transportMode: 'remote-cas',
        capabilities: ['browser', 'unauthorized-shell'],
        manifestRev: 1,
        capabilityManifest: { harnesses: ['codex'], tools: ['playwright'] },
        runtimes: [
          {
            agentType: 'codex',
            maxConcurrency: 2,
            availableConcurrency: 2,
            health: 'healthy',
            models: ['gpt-6.3-astra'],
            sandboxModes: ['read_only', 'workspace_write'],
            driverVersion: '1.0.0',
          },
        ],
        onTurn: async (turn) => {
          receivedTurns.push(turn);
          resolveTurnReceived();
          return { outcome: 'ok' };
        },
      });

      await client.connect();
      await bridge.whenIdle('mac-e2e-1');

      // Verify Kernel persisted placement, trimmed capabilities, transportMode, manifestRev, capabilityManifest, ownerConnId
      const list1 = await uds.request<{
        nodes: Array<{
          nodeId: string;
          placement: string;
          transportMode: string;
          capabilities: string[];
          manifestRev: number;
          capabilityManifest: Record<string, unknown> | null;
          ownerConnId: string | null;
        }>;
      }>({ op: 'node.list' });
      const rec1 = list1.nodes.find((n) => n.nodeId === 'mac-e2e-1')!;
      assert.equal(rec1.placement, 'desktop');
      assert.equal(rec1.transportMode, 'remote-cas');
      assert.deepEqual(rec1.capabilities, ['browser']); // 'unauthorized-shell' trimmed by authScope
      assert.equal(rec1.manifestRev, 1);
      assert.deepEqual(rec1.capabilityManifest, { harnesses: ['codex'], tools: ['playwright'] });
      assert.ok(rec1.ownerConnId && rec1.ownerConnId.length > 0);

      // Hook #4: Hot-update capabilities & manifest via sendCapabilityHeartbeat (unauthorized-shell STILL trimmed!)
      const hbAcked = await client.sendCapabilityHeartbeat({
        capabilities: ['browser', 'opencli', 'unauthorized-shell'],
        manifestRev: 2,
        capabilityManifest: { harnesses: ['codex'], tools: ['playwright', 'opencli'] },
      });
      assert.equal(hbAcked, true);
      await bridge.whenIdle('mac-e2e-1');

      const updated = (await uds.request<typeof list1>({ op: "node.list" })).nodes.find(n => n.nodeId === rec1.nodeId)!;
      assert.equal(updated.manifestRev, 2);
      assert.deepEqual(updated.capabilities, ['browser', 'opencli']);
      assert.deepEqual(updated.capabilityManifest, { harnesses: ['codex'], tools: ['playwright', 'opencli'] });

      // Hook #3: Dispatch turn with model + sandboxMode + requiredCapabilities through bridge -> client
      const badDispatch = bridge.dispatchTurn('mac-e2e-1', {
        turnId: 'turn-bad-sb',
        agentType: 'codex',
        actionScope: makeScope('invalid sandbox'),
        sandboxMode: 'unsafe_mode' as never,
      });
      assert.deepEqual(badDispatch, { ok: false, reason: 'invalid_input' });

      const goodDispatch = bridge.dispatchTurn('mac-e2e-1', {
        turnId: 'turn-i3526-e2e',
        agentType: 'codex',
        actionScope: makeScope('run browser check'),
        model: 'gpt-6.3-astra',
        sandboxMode: 'read_only',
        requiredCapabilities: ['browser', 'opencli'],
      });
      assert.equal(goodDispatch.ok, true);
      await turnReceivedPromise;
      assert.equal(receivedTurns[0]?.model, 'gpt-6.3-astra');
      assert.equal(receivedTurns[0]?.sandboxMode, 'read_only');
      assert.deepEqual(receivedTurns[0]?.requiredCapabilities, ['browser', 'opencli']);

      // Acquire a worktree lease on mac-e2e-1, then verify stale ownerConnId disconnect is fenced,
      // and graceful client.close('host_sleep') fastReleases the lease immediately!
      await uds.request({
        op: 'worktree_lease.acquire',
        leaseId: 'wl-mac-sleep',
        nodeId: 'mac-e2e-1',
        actorId: 'actor-mac',
        turnId: 'turn-sleep',
        worktreePath: '/Users/dev/app',
      });

      const staleDisc = await uds.request<NodeDisconnectResponse>({
        op: 'node.disconnect',
        nodeId: 'mac-e2e-1',
        ownerConnId: 'stale-conn-id',
        fastRelease: true,
      });
      assert.deepEqual(staleDisc, { ok: false, reason: 'stale_owner_conn' });

      await client.close('host_sleep');
      await new Promise((r) => setTimeout(r, 40));
      await bridge.whenIdle('mac-e2e-1');

      const leases = await uds.request<{ leases: Array<{ leaseId: string; status: string }> }>({
        op: 'worktree_lease.list',
        nodeId: 'mac-e2e-1',
      });
      assert.equal(leases.leases.find((l) => l.leaseId === 'wl-mac-sleep')?.status, 'released');
    } finally {
      await client?.close();
      await bridge.close();
      await uds.close();
      await kernel.close();
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('Review P1-2, P1-4, P2-2, P2-3: token-metric non-FP, TurnComplete error redaction, dispatchTurn rollback, structured/JWT secret rejection, sendCapabilityHeartbeat non-poisoning, and WSS error code preservation', async () => {
    const ts = 1_700_600_000_000;
    const sampleJwt =
      'eyJ' + 'hbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4gRG9lIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';

    // P1-2: Routine LLM token metrics pass validateFrame() and encodeFrame()
    for (const summary of ['max_tokens=4096 prompt_tokens=500 token_count=0', 'completion_tokens=128 total_tokens=628 cached_tokens=32']) {
      const progFrame = {
        type: 'turn.progress' as const,
        turnId: 'turn-metrics',
        leaseEpoch: 1,
        status: 'streaming' as const,
        summary,
        ts,
      };
      assert.doesNotThrow(() => validateFrame(progFrame));
      assert.doesNotThrow(() => encodeFrame(progFrame));
    }

    // P1-4: Nested { env: { LINEAR_API_KEY: '...' } } and raw JWT rejected with SECRET_VIOLATION; { envKeys: ['LINEAR_API_KEY'] } passes
    const baseHb: NodeHeartbeatFrame = {
      type: 'node.heartbeat',
      nodeId: 'mac-sec-1',
      runtimes: [],
      activeLeases: [],
      ts,
    };
    assert.throws(
      () => validateFrame({ ...baseHb, capabilityManifest: { env: { LINEAR_API_KEY: 'lin_api_' + '9876543210abcdef' } } }),
      (err: unknown) => err instanceof ProtocolValidationError && err.code === 'SECRET_VIOLATION',
    );
    assert.throws(
      () => encodeFrame({ ...baseHb, capabilityManifest: { env: { LINEAR_API_KEY: 'lin_api_' + '9876543210abcdef' } } }),
      (err: unknown) => err instanceof ProtocolValidationError && err.code === 'SECRET_VIOLATION',
    );
    assert.throws(
      () => validateFrame({ ...baseHb, capabilityManifest: { jwt: sampleJwt } }),
      (err: unknown) => err instanceof ProtocolValidationError && err.code === 'SECRET_VIOLATION',
    );
    assert.doesNotThrow(() => validateFrame({ ...baseHb, capabilityManifest: { envKeys: ['LINEAR_API_KEY'] } }));
    assert.doesNotThrow(() => encodeFrame({ ...baseHb, capabilityManifest: { envKeys: ['LINEAR_API_KEY'] } }));

    // P2-2 + P2-3: encodeFrame enforces MAX_CAPABILITY_MANIFEST_BYTES client-side BEFORE secret scan
    const oversizedWithSecret = { pad: 'a'.repeat(MAX_CAPABILITY_MANIFEST_BYTES), leaked: 'sk-ant-' + 'api03-1234567890abcdef' };
    assert.throws(
      () => encodeFrame({ ...baseHb, capabilityManifest: oversizedWithSecret }),
      (err: unknown) => err instanceof ProtocolValidationError && err.code === 'MANIFEST_TOO_LARGE',
    );
    assert.throws(
      () => validateFrame({ ...baseHb, capabilityManifest: oversizedWithSecret }),
      (err: unknown) => err instanceof ProtocolValidationError && err.code === 'MANIFEST_TOO_LARGE',
    );

    // Real WSS E2E for P1-2 (TurnComplete redaction + dispatchTurn zero lease leak), P2-2 (sendCapabilityHeartbeat non-poisoning), and P2-3 (WSS error code preservation)
    const completedFrames: Array<{ turnId: string; outcome: string; error?: string }> = [];
    let resolveCompleted!: () => void;
    const completedPromise = new Promise<void>((r) => { resolveCompleted = r; });

    const server = new ControlPlaneWssServer({
      heartbeatIntervalMs: 30_000,
      onTurnComplete: (f) => {
        completedFrames.push({ turnId: f.turnId, outcome: f.outcome, error: f.error });
        resolveCompleted();
      },
    });
    const addr = await server.listen();

    let client: LeafNodeClient | null = null;
    try {
      client = new LeafNodeClient({
        nodeId: 'mac-hard-1',
        url: addr.url,
        capabilities: ['browser'],
        manifestRev: 1,
        capabilityManifest: { harnesses: ['codex'] },
        runtimes: [{ agentType: 'codex', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }],
        onTurn: async () => ({
          outcome: 'error',
          error: 'Upstream failed with sk-ant-' + 'api03-1234567890abcdef and OPENAI_API_KEY=secret_value_1234',
        }),
      });
      await client.connect();

      // P1-2: Secret in TurnCompleteFrame.error is redacted instead of throwing or bricking pendingCompletions
      const dispOk = server.dispatchTurn({
        turnId: 'turn-redact-err',
        nodeId: 'mac-hard-1',
        agentType: 'codex',
        actionScope: makeScope('trigger error redaction'),
      });
      assert.equal(dispOk.ok, true);
      await completedPromise;
      assert.equal(completedFrames.length, 1);
      assert.equal(completedFrames[0]?.outcome, 'error');
      assert.ok(completedFrames[0]?.error?.includes('[REDACTED]'));
      assert.ok(!completedFrames[0]?.error?.includes('sk-ant-' + 'api03-1234567890abcdef'));
      assert.ok(!completedFrames[0]?.error?.includes('secret_value_1234'));

      // P1-2: dispatchTurn() rejecting on encodeFrame (SECRET_VIOLATION) leaks ZERO stuck lease in leaseMachine
      assert.throws(
        () => server.dispatchTurn({
          turnId: 'turn-secret-branch',
          nodeId: 'mac-hard-1',
          agentType: 'codex',
          actionScope: makeScope('verify zero lease leak'),
          branch: 'feat/sk-ant-' + 'api03-1234567890abcdef',
        }),
        (err: unknown) => err instanceof ProtocolValidationError && err.code === 'SECRET_VIOLATION',
      );
      assert.equal(server.getTurnLease('turn-secret-branch'), null);
      assert.equal(server.leaseMachine.listActiveLeases().length, 0);

      // P2-2: Invalid manifest in sendCapabilityHeartbeat rejects cleanly and does NOT poison state or future reconnects
      await assert.rejects(
        () => client!.sendCapabilityHeartbeat({
          capabilities: ['poisoned-cap'],
          manifestRev: 99,
          capabilityManifest: oversizedWithSecret,
        }),
        (err: unknown) => err instanceof ProtocolValidationError && err.code === 'MANIFEST_TOO_LARGE',
      );
      await assert.rejects(
        () => client!.sendCapabilityHeartbeat({
          capabilities: ['poisoned-cap-2'],
          manifestRev: 100,
          capabilityManifest: { env: { LINEAR_API_KEY: 'lin_api_' + '9876543210abcdef' } },
        }),
        (err: unknown) => err instanceof ProtocolValidationError && err.code === 'SECRET_VIOLATION',
      );

      // Close & reconnect client to verify previous valid capabilities/manifest are intact (not poisoned)
      await client.close();
      await client.connect();
      const liveNode = server.getLiveNode('mac-hard-1');
      assert.deepEqual(liveNode?.capabilities, ['browser']);
      assert.equal(liveNode?.manifestRev, 1);
      assert.deepEqual(liveNode?.capabilityManifest, { harnesses: ['codex'] });

      // P2-3: Raw WSS server preserves SECRET_VIOLATION and MANIFEST_TOO_LARGE error codes (not masked as INVALID_FRAME)
      const rawConn = await openNode24WebSocket(addr.url);
      const errCodes: string[] = [];
      let resolveTwoErrors!: () => void;
      const twoErrorsPromise = new Promise<void>((r) => { resolveTwoErrors = r; });
      rawConn.onMessage((raw) => {
        const parsed = JSON.parse(raw) as { type?: string; code?: string };
        if (parsed.type === 'protocol.error' && parsed.code) {
          errCodes.push(parsed.code);
          if (errCodes.length >= 2) resolveTwoErrors();
        }
      });
      try {
        rawConn.send(JSON.stringify({
          type: 'node.hello',
          protocolVersion: PROTOCOL_VERSION,
          nodeId: 'raw-bad-1',
          os: 'darwin',
          arch: 'arm64',
          runtimes: [],
          activeLeases: [],
          capabilityManifest: { env: { LINEAR_API_KEY: 'lin_api_' + '9876543210abcdef' } },
          ts: Date.now(),
        }));
        rawConn.send(JSON.stringify({
          type: 'node.hello',
          protocolVersion: PROTOCOL_VERSION,
          nodeId: 'raw-bad-2',
          os: 'darwin',
          arch: 'arm64',
          runtimes: [],
          activeLeases: [],
          capabilityManifest: oversizedWithSecret,
          ts: Date.now(),
        }));
        await twoErrorsPromise;
        assert.deepEqual(errCodes, ['SECRET_VIOLATION', 'MANIFEST_TOO_LARGE']);
      } finally {
        rawConn.close(1000, 'done');
      }
    } finally {
      await client?.close();
      await server.close();
    }
  });
});

describe('S2 B1: NodeCapabilitiesWatcher.syncNow validateBeforePublish pre-advertise security clamp', () => {
  it('clamps unauthenticated tier3/tier4 and tampered capabilities BEFORE advertising to wssClient', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-node-watcher-clamp-'));
    try {
      const homeDir = path.join(tmpDir, 'home');
      fs.mkdirSync(homeDir, { recursive: true });

      const scan = await scanLocalNodeCapabilities({ homeDir, skipLocalModels: true, env: { PATH: '' } });
      const baseCfg = mergeScanIntoConfig(null, scan).config;
      const configPath = path.join(tmpDir, 'node-capabilities.json');

      // Write an unvalidated externally-tampered config to disk (Tier 3/4 forced true + tampered capabilities)
      const tampered: NodeCapabilitiesConfig = structuredClone(baseCfg);
      tampered.tiers.tier2LocalCredentials = true;
      tampered.tiers.tier3PrimaryBrowser = true;
      tampered.tiers.tier4DesktopControl = true;
      tampered.enabledCapabilities = [
        'browser:primary',
        'desktop:control',
        'mcp:cursor:unapprovedTool',
      ];
      saveNodeCapabilitiesConfig(tampered, { configPath });

      const publishedUpdates: Array<{
        capabilities?: readonly string[];
        manifestRev?: number;
        capabilityManifest?: Record<string, unknown>;
      }> = [];
      let flushCalls = 0;

      const wssClient: HotSyncWssClientLike = {
        updateCapabilities: (u) => {
          publishedUpdates.push(u);
        },
        flushHeartbeat: async () => {
          flushCalls += 1;
          return true;
        },
      };

      const syncedConfigs: NodeCapabilitiesConfig[] = [];
      const watcher = new NodeCapabilitiesWatcher({
        configPath,
        wssClient,
        validateBeforePublish: (raw) => {
          const clamped: NodeCapabilitiesConfig = structuredClone(raw);
          clamped.tiers.tier3PrimaryBrowser = false;
          clamped.tiers.tier4DesktopControl = false;
          clamped.enabledCapabilities = extractAdvertisedCapabilities(clamped);
          return clamped;
        },
        onSync: (cfg) => {
          syncedConfigs.push(cfg);
        },
      });

      const acked = await watcher.syncNow();
      watcher.close();

      assert.equal(acked, true);
      assert.equal(flushCalls, 1);
      assert.equal(publishedUpdates.length, 1);

      const advertised = publishedUpdates[0]!.capabilities ?? [];
      assert.equal(advertised.includes('browser:primary'), false);
      assert.equal(advertised.includes('desktop:control'), false);
      assert.equal(advertised.includes('mcp:cursor:unapprovedTool'), false);

      assert.equal(syncedConfigs.length, 1);
      assert.equal(syncedConfigs[0]!.tiers.tier3PrimaryBrowser, false);
      assert.equal(syncedConfigs[0]!.tiers.tier4DesktopControl, false);
      assert.equal('mcpAllowlist' in (syncedConfigs[0] as unknown as Record<string, unknown>), false);
      const manifest = publishedUpdates[0]!.capabilityManifest ?? {};
      for (const retiredKey of ['approvedMcps', 'pendingMcpCount', 'degradedMcpKeys', 'browserProfiles', 'gitReposCount', 'cowHints']) {
        assert.equal(retiredKey in manifest, false, `manifest must omit retired field ${retiredKey}`);
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('aborts fail-closed without calling wssClient when validateBeforePublish throws', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-node-watcher-reject-'));
    try {
      const scan = await scanLocalNodeCapabilities({ homeDir: tmpDir, skipLocalModels: true, env: { PATH: '' } });
      const cfg = mergeScanIntoConfig(null, scan).config;
      const configPath = path.join(tmpDir, 'node-capabilities.json');
      saveNodeCapabilitiesConfig(cfg, { configPath });

      let wssCalled = false;
      const errors: unknown[] = [];
      const watcher = new NodeCapabilitiesWatcher({
        configPath,
        wssClient: {
          updateCapabilities: () => {
            wssCalled = true;
          },
          flushHeartbeat: async () => {
            wssCalled = true;
            return true;
          },
        },
        validateBeforePublish: () => {
          throw new Error('fail_closed: signature check failed');
        },
        onError: (err) => errors.push(err),
      });

      const acked = await watcher.syncNow();
      watcher.close();

      assert.equal(acked, false);
      assert.equal(wssCalled, false);
      assert.equal(errors.length, 1);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('Astra R2 P1-08: only advertises local-model capabilities when reachable with >=1 model and includes model names', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-node-lm-caps-'));
    try {
      const scan = await scanLocalNodeCapabilities({ homeDir: tmpDir, skipLocalModels: true, env: { PATH: '' } });
      const cfg = mergeScanIntoConfig(null, scan).config;
      cfg.summary.localModels = [
        { provider: 'lmstudio', reachable: true, models: [] },
        { provider: 'ollama', reachable: true, models: ['qwen3:8b', 'llama3.2'] },
      ];
      const caps = extractAdvertisedCapabilities(cfg);
      assert.equal(caps.includes('local-model:lmstudio'), false, 'reachable empty catalog must not advertise readiness');
      assert.equal(caps.includes('local-model:ollama'), true);
      assert.equal(caps.includes('local-model:ollama:qwen3:8b'), true);
      assert.equal(caps.includes('local-model:ollama:llama3.2'), true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
  it('remains backward-compatible with legacy persisted configs and v0.1.4 handshake manifests carrying retired empty fields', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-node-legacy-compat-'));
    try {
      const configPath = path.join(tmpDir, 'node-capabilities.json');
      fs.writeFileSync(
        configPath,
        JSON.stringify({
          schemaVersion: 1,
          updatedAt: 1_700_000_000_000,
          manifestRev: 4,
          maxConcurrency: 2,
          tiers: {
            tier1Safe: true,
            tier2LocalCredentials: true,
            tier3PrimaryBrowser: false,
            tier4DesktopControl: false,
          },
          mcpAllowlist: {},
          enabledCapabilities: [],
          summary: {
            codingClis: [],
            localModels: [],
            approvedMcps: [],
            pendingMcpKeys: [],
            degradedMcpKeys: [],
            browserProfiles: [],
            desktopCapabilities: [],
            gitReposCount: 0,
            cowHints: [],
          },
        }),
        { mode: 0o600 },
      );

      const loaded = loadNodeCapabilitiesConfig({ configPath });
      assert.ok(loaded);
      assert.equal(loaded.manifestRev, 4);
      assert.equal(loaded.tiers.tier2LocalCredentials, true);

      const scan = await scanLocalNodeCapabilities({ homeDir: tmpDir, skipLocalModels: true, env: { PATH: '' } });
      const merged = mergeScanIntoConfig(loaded, scan).config;
      assert.equal(merged.manifestRev, 5);
      assert.equal(merged.tiers.tier2LocalCredentials, true);
      assert.equal('mcpAllowlist' in (merged as unknown as Record<string, unknown>), false);
      for (const retiredKey of ['approvedMcps', 'pendingMcpKeys', 'degradedMcpKeys', 'browserProfiles', 'gitReposCount', 'cowHints']) {
        assert.equal(retiredKey in (merged.summary as unknown as Record<string, unknown>), false);
      }

      const freshManifest = buildNodeCapabilityManifest(merged);
      const legacyHello: NodeHelloFrame = {
        type: 'node.hello',
        protocolVersion: PROTOCOL_VERSION,
        nodeId: 'legacy-peer-1',
        os: 'darwin',
        arch: 'arm64',
        runtimes: [],
        activeLeases: [],
        manifestRev: 4,
        capabilityManifest: {
          schemaVersion: 1,
          manifestRev: 4,
          updatedAt: 1_700_000_000_000,
          maxConcurrency: 2,
          tiers: loaded.tiers,
          codingClis: [],
          localModels: [],
          approvedMcps: [],
          pendingMcpCount: 0,
          degradedMcpKeys: [],
          browserProfiles: [],
          desktopCapabilities: [],
          gitReposCount: 0,
          cowHints: [],
        },
        ts: 1_700_000_000_000,
      };
      const freshHello: NodeHelloFrame = { ...legacyHello, nodeId: 'fresh-peer-1', manifestRev: 5, capabilityManifest: freshManifest };
      assert.deepEqual(decodeFrame(encodeFrame(legacyHello)), legacyHello);
      assert.deepEqual(decodeFrame(encodeFrame(freshHello)), freshHello);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

it('keeps hot sync working when the native watch quota is exhausted', async (t) => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-watch-quota-'));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const configPath = path.join(homeDir, 'node-capabilities.json');
  const scan = await scanLocalNodeCapabilities({ homeDir, skipLocalModels: true, env: { PATH: '' } });
  const { config } = mergeScanIntoConfig(null, scan);
  saveNodeCapabilitiesConfig(config, { configPath });
  const failure = Object.assign(new Error('watch quota'), { code: 'EMFILE' });
  const native = t.mock.method(fs, 'watch', () => { throw failure; });
  const unwatch = t.mock.method(fs, 'unwatchFile');
  const synced = Promise.withResolvers<number>();
  const watcher = new NodeCapabilitiesWatcher({
    configPath,
    debounceMs: 10,
    wssClient: { updateCapabilities() {}, flushHeartbeat: async () => true },
    onSync: (cfg) => synced.resolve(cfg.manifestRev),
    onError: (err) => { if (err !== failure) synced.reject(err); },
  });
  const timeout = setTimeout(() => synced.reject(new Error('hot sync timed out')), 5000);
  try {
    watcher.start();
    watcher.start();
    assert.equal(native.mock.callCount(), 1);
    saveNodeCapabilitiesConfig({ ...config, manifestRev: 123456 }, { configPath });
    assert.equal(await synced.promise, 123456);
  } finally {
    clearTimeout(timeout);
    watcher.close();
  }
  assert.equal(unwatch.mock.callCount(), 1);
  assert.equal(unwatch.mock.calls[0].arguments[0], configPath);
});

describe('computeTurnCapabilityMount fail-closed desktop:* validation', () => {
  it('denies desktop:control and all desktop:* on headless Linux even when tier4DesktopControl is true', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i4288-headless-'));
    try {
      const scan = await scanLocalNodeCapabilities({
        homeDir: tmpDir,
        platform: 'linux',
        skipLocalModels: true,
        includeSystemDirs: false,
        env: { PATH: '' },
      });
      const cfg = mergeScanIntoConfig(null, scan, { tiers: { tier4DesktopControl: true } }).config;

      assert.deepEqual(cfg.summary.desktopCapabilities, []);

      for (const cap of [
        'desktop',
        'desktop:control',
        'desktop:gui-session',
        'desktop:screen-capture',
        'desktop:accessibility',
        'desktop:ui-automation',
        'desktop:arbitrary',
      ]) {
        const res = computeTurnCapabilityMount(
          { turnId: `t-headless-${cap}`, agentType: 'codex', requiredCapabilities: [cap] },
          cfg,
        );
        assert.equal(res.allowed, false, `headless Linux must deny ${cap}`);
        assert.equal(res.mount.desktopControl, false);
        assert.deepEqual(res.mount.desktopCapabilities, []);
        assert.equal(res.deniedCapabilities.length, 1);
        assert.equal(res.deniedCapabilities[0]?.tier, 'tier4DesktopControl');
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('enforces platform-discovered host desktop capabilities on Linux GUI, macOS, and Windows', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i4288-platforms-'));
    try {
      // Linux GUI: only desktop:gui-session is supported
      const linuxScan = await scanLocalNodeCapabilities({
        homeDir: tmpDir,
        platform: 'linux',
        skipLocalModels: true,
        includeSystemDirs: false,
        env: { PATH: '', DISPLAY: ':0' },
      });
      const linuxCfg = mergeScanIntoConfig(null, linuxScan, { tiers: { tier4DesktopControl: true } }).config;

      const linuxGuiOk = computeTurnCapabilityMount(
        { turnId: 't-linux-gui', agentType: 'codex', requiredCapabilities: ['desktop:gui-session'] },
        linuxCfg,
      );
      assert.equal(linuxGuiOk.allowed, true);
      assert.equal(linuxGuiOk.mount.desktopControl, true);
      assert.deepEqual(linuxGuiOk.mount.desktopCapabilities, ['desktop:gui-session']);

      const linuxUmbrellaOk = computeTurnCapabilityMount(
        { turnId: 't-linux-umbrella', agentType: 'codex', requiredCapabilities: ['desktop:control'] },
        linuxCfg,
      );
      assert.equal(linuxUmbrellaOk.allowed, true);
      assert.equal(linuxUmbrellaOk.mount.desktopControl, true);
      assert.deepEqual(linuxUmbrellaOk.mount.desktopCapabilities, ['desktop:control']);

      const linuxUnsupported = computeTurnCapabilityMount(
        { turnId: 't-linux-no-capture', agentType: 'codex', requiredCapabilities: ['desktop:screen-capture'] },
        linuxCfg,
      );
      assert.equal(linuxUnsupported.allowed, false);
      assert.equal(linuxUnsupported.mount.desktopControl, false);

      // macOS: supports screen-capture, accessibility, clipboard; does NOT support ui-automation
      const macScan = await scanLocalNodeCapabilities({
        homeDir: tmpDir,
        platform: 'darwin',
        skipLocalModels: true,
        includeSystemDirs: false,
        env: { PATH: '' },
      });
      const macCfg = mergeScanIntoConfig(null, macScan, { tiers: { tier4DesktopControl: true } }).config;

      const macOk = computeTurnCapabilityMount(
        {
          turnId: 't-mac-ok',
          agentType: 'codex',
          requiredCapabilities: ['desktop:screen-capture', 'desktop:accessibility'],
        },
        macCfg,
      );
      assert.equal(macOk.allowed, true);
      assert.equal(macOk.mount.desktopControl, true);
      assert.deepEqual(macOk.mount.desktopCapabilities, ['desktop:accessibility', 'desktop:screen-capture']);

      const macWinCapDenied = computeTurnCapabilityMount(
        { turnId: 't-mac-no-uia', agentType: 'codex', requiredCapabilities: ['desktop:ui-automation'] },
        macCfg,
      );
      assert.equal(macWinCapDenied.allowed, false);
      assert.equal(macWinCapDenied.mount.desktopControl, false);

      // Windows: supports ui-automation; does NOT support accessibility
      const winScan = await scanLocalNodeCapabilities({
        homeDir: tmpDir,
        platform: 'win32',
        skipLocalModels: true,
        includeSystemDirs: false,
        env: { PATH: '' },
      });
      const winCfg = mergeScanIntoConfig(null, winScan, { tiers: { tier4DesktopControl: true } }).config;

      const winOk = computeTurnCapabilityMount(
        { turnId: 't-win-ok', agentType: 'codex', requiredCapabilities: ['desktop:ui-automation'] },
        winCfg,
      );
      assert.equal(winOk.allowed, true);
      assert.equal(winOk.mount.desktopControl, true);
      assert.deepEqual(winOk.mount.desktopCapabilities, ['desktop:ui-automation']);

      const winMacCapDenied = computeTurnCapabilityMount(
        { turnId: 't-win-no-ax', agentType: 'codex', requiredCapabilities: ['desktop:accessibility'] },
        winCfg,
      );
      assert.equal(winMacCapDenied.allowed, false);
      assert.equal(winMacCapDenied.mount.desktopControl, false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('requires BOTH enabledCapabilities AND host summary.desktopCapabilities, separating umbrella from specific capabilities', () => {
    // 1. Empty enabledCapabilities fails closed even when tier4DesktopControl=true and host supports desktop caps
    const emptyEnabledCfg = makeConfig({
      enabledCapabilities: [],
      desktopCapabilities: ['desktop:screen-capture', 'desktop:clipboard'],
    });
    for (const cap of ['desktop', 'desktop:control', 'desktop:screen-capture']) {
      const res = computeTurnCapabilityMount(
        { turnId: `t-empty-${cap}`, agentType: 'codex', requiredCapabilities: [cap] },
        emptyEnabledCfg,
      );
      assert.equal(res.allowed, false, `${cap} must be denied when enabledCapabilities is empty`);
      assert.equal(res.mount.desktopControl, false);
      assert.match(res.deniedCapabilities[0]?.reason ?? '', /not enabled/i);
    }

    // 2. Unchecked specific capability is denied even when desktop:control umbrella is enabled and host supports it
    const uncheckedCfg = makeConfig({
      enabledCapabilities: ['desktop:control', 'desktop:clipboard'],
      desktopCapabilities: ['desktop:screen-capture', 'desktop:clipboard'],
    });
    const deniedUnchecked = computeTurnCapabilityMount(
      { turnId: 't-unchecked', agentType: 'codex', requiredCapabilities: ['desktop:screen-capture'] },
      uncheckedCfg,
    );
    assert.equal(deniedUnchecked.allowed, false);
    assert.match(deniedUnchecked.deniedCapabilities[0]?.reason ?? '', /not enabled/i);

    const allowedChecked = computeTurnCapabilityMount(
      { turnId: 't-checked', agentType: 'codex', requiredCapabilities: ['desktop:clipboard'] },
      uncheckedCfg,
    );
    assert.equal(allowedChecked.allowed, true);
    assert.equal(allowedChecked.mount.desktopControl, true);
    assert.deepEqual(allowedChecked.mount.desktopCapabilities, ['desktop:clipboard']);

    // Umbrella aliases (desktop <-> desktop:control) work when enabled and host has desktop capabilities
    const allowedAlias = computeTurnCapabilityMount(
      { turnId: 't-alias', agentType: 'codex', requiredCapabilities: ['desktop'] },
      uncheckedCfg,
    );
    assert.equal(allowedAlias.allowed, true);
    assert.equal(allowedAlias.mount.desktopControl, true);
    assert.deepEqual(allowedAlias.mount.desktopCapabilities, ['desktop']);

    // 3. Enabling only a specific capability does NOT implicitly grant umbrella desktop / desktop:control
    const specificOnlyCfg = makeConfig({
      enabledCapabilities: ['desktop:clipboard'],
      desktopCapabilities: ['desktop:clipboard'],
    });
    for (const umbrella of ['desktop', 'desktop:control']) {
      const res = computeTurnCapabilityMount(
        { turnId: `t-no-esc-${umbrella}`, agentType: 'codex', requiredCapabilities: [umbrella] },
        specificOnlyCfg,
      );
      assert.equal(res.allowed, false, `specific capability must not escalate to ${umbrella}`);
      assert.equal(res.mount.desktopControl, false);
    }

    // 4. Capability manually injected into enabledCapabilities but absent from summary.desktopCapabilities is denied
    const forgedEnabledCfg = makeConfig({
      enabledCapabilities: ['desktop:control', 'desktop:ui-automation', 'desktop:fabricated'],
      desktopCapabilities: ['desktop:screen-capture'],
    });
    for (const unsupported of ['desktop:ui-automation', 'desktop:fabricated']) {
      const res = computeTurnCapabilityMount(
        { turnId: `t-forged-${unsupported}`, agentType: 'codex', requiredCapabilities: [unsupported] },
        forgedEnabledCfg,
      );
      assert.equal(res.allowed, false, `${unsupported} must be denied when unsupported by host`);
      assert.equal(res.mount.desktopControl, false);
      assert.match(res.deniedCapabilities[0]?.reason ?? '', /not supported on this host/i);
    }
  });

  it('handles malformed desktop:, non-desktop summary entries, case normalization, mixed batches, tier off, and degraded flags fail-closed', () => {
    // Malformed 'desktop:' and non-desktop entries in summary.desktopCapabilities fail closed
    const malformedCfg = makeConfig({
      enabledCapabilities: ['desktop:control', 'desktop:'],
      desktopCapabilities: ['desktop:', 'desktop.build', 'screen-capture'],
    });
    for (const cap of ['desktop:', 'desktop:control', 'desktop']) {
      const res = computeTurnCapabilityMount(
        { turnId: `t-malformed-${cap}`, agentType: 'codex', requiredCapabilities: [cap] },
        malformedCfg,
      );
      assert.equal(res.allowed, false, `malformed/non-desktop summary must deny ${cap}`);
      assert.equal(res.mount.desktopControl, false);
    }

    // Case-insensitive matching normalizes mount.desktopCapabilities and still denies unsupported caps
    const macLikeCfg = makeConfig({
      enabledCapabilities: ['desktop:control', 'desktop:screen-capture', 'desktop:clipboard'],
      desktopCapabilities: ['desktop:screen-capture', 'desktop:clipboard'],
    });
    const mixedCaseAllowed = computeTurnCapabilityMount(
      { turnId: 't-case-ok', agentType: 'codex', requiredCapabilities: ['Desktop:Screen-Capture'] },
      macLikeCfg,
    );
    assert.equal(mixedCaseAllowed.allowed, true);
    assert.equal(mixedCaseAllowed.mount.desktopControl, true);
    assert.deepEqual(mixedCaseAllowed.mount.desktopCapabilities, ['desktop:screen-capture']);

    const mixedCaseDenied = computeTurnCapabilityMount(
      { turnId: 't-case-deny', agentType: 'codex', requiredCapabilities: ['DESKTOP:UI-AUTOMATION'] },
      macLikeCfg,
    );
    assert.equal(mixedCaseDenied.allowed, false);
    assert.equal(mixedCaseDenied.mount.desktopControl, false);

    // Mixed valid + invalid batch fails closed with empty mount
    const mixedBatch = computeTurnCapabilityMount(
      {
        turnId: 't-mixed-batch',
        agentType: 'codex',
        requiredCapabilities: ['desktop:screen-capture', 'desktop:ui-automation'],
      },
      macLikeCfg,
    );
    assert.equal(mixedBatch.allowed, false);
    assert.equal(mixedBatch.mount.desktopControl, false);
    assert.deepEqual(mixedBatch.mount.desktopCapabilities, []);
    assert.deepEqual(mixedBatch.mount.capabilities, []);

    // Tier 4 disabled always denies even when enabledCapabilities & summary contain the capability
    const tierOffCfg = makeConfig({
      tiers: { tier4DesktopControl: false },
      enabledCapabilities: ['desktop:control', 'desktop:screen-capture'],
      desktopCapabilities: ['desktop:screen-capture'],
    });
    const tierOffRes = computeTurnCapabilityMount(
      { turnId: 't-tier-off', agentType: 'codex', requiredCapabilities: ['desktop:screen-capture'] },
      tierOffCfg,
    );
    assert.equal(tierOffRes.allowed, false);
    assert.match(tierOffRes.deniedCapabilities[0]?.reason ?? '', /tier4DesktopControl.*disabled/i);

    // Degraded specific capability blocks only that capability while umbrella degrades all desktop caps
    const degradedSpecific = computeTurnCapabilityMount(
      { turnId: 't-deg-specific', agentType: 'codex', requiredCapabilities: ['desktop:screen-capture'] },
      macLikeCfg,
      { degradedCapabilities: new Set(['desktop:screen-capture']) },
    );
    assert.equal(degradedSpecific.allowed, false);
    assert.match(degradedSpecific.deniedCapabilities[0]?.reason ?? '', /degraded/i);

    const siblingStillOk = computeTurnCapabilityMount(
      { turnId: 't-deg-sibling', agentType: 'codex', requiredCapabilities: ['desktop:clipboard'] },
      macLikeCfg,
      { degradedCapabilities: new Set(['desktop:screen-capture']) },
    );
    assert.equal(siblingStillOk.allowed, true);
  });
});

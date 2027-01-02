import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import { feishuControlPlugin } from '../../adapter-feishu/src/index.ts';
import { KernelClient, KernelServer, openKernelDb, type KernelDb } from '../../kernel/src/index.ts';
import { generateNodeEd25519Keypair } from '../../node/src/index.ts';
import { DEFAULT_GATEWAY_HOST, loadGatewayConfig, resolveGatewayHost } from '../src/config.ts';
import {
  GatewayAuth,
  GatewayRoStore,
  GatewayServer,
  ImAdapterRegistry,
  OutboundDispatcher,
  isSecureRequest,
  loadConfiguredPlugins,
  resolveClientIp,
  startGateway,
  type BuiltinChannelLoaderTarget,
  type ImAdapter,
  type ImDeliveryReceipt,
  type ImOutboundMessage,
  type TrustProxySetting,
} from '../src/index.ts';
import { assertOriginCsrfHeaders, parseGatewayRequestUrl } from '../src/routes/context.ts';
import { checkDesktopUpdate } from '../src/routes/desktop-update.ts';
import {
  PROVIDER_ENV_KEY_SPECS,
  hasProviderKeyConfiguredInEnv,
  readRedactedProviderCredentials,
} from '../src/routes/onboarding.ts';
import { startMockFeishu } from './helpers/feishu.ts';
import { loginOwner, rawRequest, sendRawHttpRequest } from './helpers/http.ts';
import { startGatewayStack, type GatewayStackHandle } from './helpers/stack.ts';
import { makeTmpDir } from './helpers/tmp.ts';

const OWNER_PASSPHRASE = 'owner-passphrase-i3768';
const EDITOR_TOKEN = 'editor-token-i3768';

function parseJsonBody(body: string): Record<string, unknown> {
  return JSON.parse(body) as Record<string, unknown>;
}

async function createRateLimitStack(opts: {
  trustProxy: TrustProxySetting;
  env?: NodeJS.ProcessEnv;
}): Promise<GatewayStackHandle & { htmlFile: string }> {
  let htmlFile = '';
  const stack = await startGatewayStack({
    prefix: 'leaf-gw-rl-',
    createWorkDir: true,
    seed: (db, paths) => {
      htmlFile = path.join(paths.workDir, 'report.html');
      fs.writeFileSync(htmlFile, '<!doctype html><html><body><h1>Report</h1></body></html>\n');
      const now = Date.now();
      db.inTransaction(() => {
        db.raw
          .prepare(
            `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run('root', 'root', 'Master', null, null, 'idle', 'gemini-4-neon', '.', -1, 0, now);
        db.raw
          .prepare(
            `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            'message-i3768-1',
            'root',
            'assistant',
            'message',
            `Report [[${htmlFile}]]`,
            now - 1000,
            JSON.stringify({ to: 'user', kind: 'report' }),
          );
      });
    },
    gatewayOptions: {
      requireAuth: true,
      authPassphrase: OWNER_PASSPHRASE,
      editorToken: EDITOR_TOKEN,
      trustProxy: opts.trustProxy,
      ssePollMs: 50,
      sseHeartbeatMs: 5000,
      ...(opts.env ? { env: opts.env } : {}),
    },
  });
  return { ...stack, htmlFile };
}

function postJsonWithXff(url: string, body: string, xff: string, extraHeaders: Record<string, string> = {}) {
  return fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': xff, ...extraHeaders },
    body,
  });
}

describe('Gateway rate limiters resolve client IP via trustProxy', () => {
  it('POST /api/nodes/pair/exchange isolates clients by X-Forwarded-For when trustProxy=true and ignores spoofed XFF when trustProxy=false', async () => {
    const keypair = generateNodeEd25519Keypair();
    const exchangeBody = JSON.stringify({
      code: 'WRONG-CODE-0000',
      publicKeyPem: keypair.publicKeyPem,
      os: 'linux',
      arch: 'x64',
    });
    const env = { LEAF_PAIR_EXCHANGE_RATE_MAX: '2', LEAF_PAIR_EXCHANGE_RATE_WINDOW_MS: '60000' };

    const trusted = await createRateLimitStack({ trustProxy: true, env });
    try {
      for (let i = 0; i < 2; i += 1) {
        const res = await postJsonWithXff(`${trusted.baseUrl}/api/nodes/pair/exchange`, exchangeBody, '198.51.100.10');
        assert.equal(res.status, 401, `attempt ${i + 1} for client A should fail auth, not rate limit`);
      }

      const blockedA = await postJsonWithXff(`${trusted.baseUrl}/api/nodes/pair/exchange`, exchangeBody, '198.51.100.10');
      assert.equal(blockedA.status, 429);
      assert.ok(blockedA.headers.get('retry-after'));
      assert.equal(((await blockedA.json()) as { code: string }).code, 'RATE_LIMITED');

      const spoofedLeftA = await postJsonWithXff(`${trusted.baseUrl}/api/nodes/pair/exchange`, exchangeBody, '10.0.0.99, 198.51.100.10');
      assert.equal(spoofedLeftA.status, 429);

      const allowedB = await postJsonWithXff(`${trusted.baseUrl}/api/nodes/pair/exchange`, exchangeBody, '203.0.113.20');
      assert.equal(allowedB.status, 401, 'client B must not be blocked by client A rate limit');
    } finally {
      await trusted.cleanup();
    }

    const untrusted = await createRateLimitStack({ trustProxy: false, env });
    try {
      for (const fakeIp of ['198.51.100.11', '198.51.100.12']) {
        assert.equal((await postJsonWithXff(`${untrusted.baseUrl}/api/nodes/pair/exchange`, exchangeBody, fakeIp)).status, 401);
      }
      const blockedUntrusted = await postJsonWithXff(`${untrusted.baseUrl}/api/nodes/pair/exchange`, exchangeBody, '203.0.113.99');
      assert.equal(blockedUntrusted.status, 429, 'trustProxy=false must ignore spoofed X-Forwarded-For');
      assert.equal(((await blockedUntrusted.json()) as { code: string }).code, 'RATE_LIMITED');
    } finally {
      await untrusted.cleanup();
    }
  });

  it('POST /api/deliverables/:path/:ver/page/reply respects trustProxy=true/false for per-client rate limiting', async () => {
    const auth = { Authorization: `Bearer ${OWNER_PASSPHRASE}` };

    const trusted = await createRateLimitStack({ trustProxy: true });
    try {
      const url = `${trusted.baseUrl}/api/deliverables/${encodeURIComponent(trusted.htmlFile)}/1/page/reply`;
      for (let i = 0; i < 10; i += 1) {
        assert.equal((await postJsonWithXff(url, JSON.stringify({ text: `reply ${i}` }), '198.51.100.50', auth)).status, 200);
      }
      const blockedA = await postJsonWithXff(url, JSON.stringify({ text: 'reply 11' }), '198.51.100.50', auth);
      assert.equal(blockedA.status, 429);
      assert.equal(((await blockedA.json()) as { code: string }).code, 'RATE_LIMITED');

      const allowedB = await postJsonWithXff(url, JSON.stringify({ text: 'client B reply' }), '203.0.113.60', auth);
      assert.equal(allowedB.status, 200, 'client B must not be rate-limited by client A');
    } finally {
      await trusted.cleanup();
    }

    const untrusted = await createRateLimitStack({ trustProxy: false });
    try {
      const url = `${untrusted.baseUrl}/api/deliverables/${encodeURIComponent(untrusted.htmlFile)}/1/page/reply`;
      for (let i = 0; i < 10; i += 1) {
        assert.equal((await postJsonWithXff(url, JSON.stringify({ text: `reply ${i}` }), `198.51.100.${i + 1}`, auth)).status, 200);
      }
      const blockedUntrusted = await postJsonWithXff(url, JSON.stringify({ text: 'reply 11 spoofed xff' }), '203.0.113.61', auth);
      assert.equal(blockedUntrusted.status, 429, 'trustProxy=false must ignore spoofed X-Forwarded-For');
      assert.equal(((await blockedUntrusted.json()) as { code: string }).code, 'RATE_LIMITED');
    } finally {
      await untrusted.cleanup();
    }
  });

  it('POST /api/telemetry/client respects trustProxy=true/false for per-client RUM rate limiting', async () => {
    const auth = { Authorization: `Bearer ${EDITOR_TOKEN}` };
    const payload = JSON.stringify({ lcpMs: 120 });

    const trusted = await createRateLimitStack({ trustProxy: true });
    try {
      for (let i = 0; i < 60; i += 1) {
        assert.equal((await postJsonWithXff(`${trusted.baseUrl}/api/telemetry/client`, payload, '198.51.100.70', auth)).status, 204);
      }
      assert.equal((await postJsonWithXff(`${trusted.baseUrl}/api/telemetry/client`, payload, '198.51.100.70', auth)).status, 429);
      assert.equal((await postJsonWithXff(`${trusted.baseUrl}/api/telemetry/client`, payload, '203.0.113.80', auth)).status, 204);
    } finally {
      await trusted.cleanup();
    }

    const untrusted = await createRateLimitStack({ trustProxy: false });
    try {
      for (let i = 0; i < 60; i += 1) {
        assert.equal((await postJsonWithXff(`${untrusted.baseUrl}/api/telemetry/client`, payload, `198.51.100.${i + 10}`, auth)).status, 204);
      }
      assert.equal((await postJsonWithXff(`${untrusted.baseUrl}/api/telemetry/client`, payload, '203.0.113.81', auth)).status, 429);
    } finally {
      await untrusted.cleanup();
    }
  });
});

describe('Gateway host loopback fallback and custom provider env key detection', () => {
  it('loadGatewayConfig and resolveGatewayHost fall back to 127.0.0.1 for empty or whitespace host', () => {
    assert.equal(DEFAULT_GATEWAY_HOST, '127.0.0.1');

    for (const rawHost of ['', '   ', '\t\n  ']) {
      const cfg = loadGatewayConfig({}, { LEAF_GATEWAY_HOST: rawHost });
      assert.equal(cfg.host, '127.0.0.1', `expected 127.0.0.1 for LEAF_GATEWAY_HOST=${JSON.stringify(rawHost)}`);
      assert.equal(cfg.requireAuth, false);
      assert.equal(cfg.trustProxy, false);
      assert.equal(resolveGatewayHost(undefined, { LEAF_GATEWAY_HOST: rawHost }), '127.0.0.1');
    }

    assert.equal(loadGatewayConfig({ host: '' }, { LEAF_GATEWAY_HOST: '0.0.0.0' }).host, '127.0.0.1');
    assert.equal(loadGatewayConfig({ host: '   ' }, { LEAF_GATEWAY_HOST: '0.0.0.0' }).host, '127.0.0.1');
    assert.equal(loadGatewayConfig({}, { LEAF_GATEWAY_HOST: ' 127.0.0.2 ' }).host, '127.0.0.2');
    assert.equal(loadGatewayConfig({}, { LEAF_GATEWAY_HOST: '0.0.0.0' }).host, '0.0.0.0');
    assert.equal(loadGatewayConfig({}, { LEAF_GATEWAY_HOST: '0.0.0.0' }).requireAuth, true);
    assert.equal(loadGatewayConfig({ host: ' 127.0.0.1 ' }, { LEAF_GATEWAY_HOST: '0.0.0.0' }).host, '127.0.0.1');
  });

  it('validates and exposes the optional deliverable shard suffix', () => {
    assert.equal(loadGatewayConfig({}, {}).deliverableShard, null);
    assert.equal(loadGatewayConfig({}, { LEAF_DELIVERABLE_SHARD: 'p01' }).deliverableShard, 'p01');
    assert.equal(loadGatewayConfig({ deliverableShard: 'tenant_a-2' }, {}).deliverableShard, 'tenant_a-2');
    for (const value of ['P01', 'tenant.name', 'too-long-shard-name', 'bad/value']) {
      assert.throws(() => loadGatewayConfig({}, { LEAF_DELIVERABLE_SHARD: value }), /LEAF_DELIVERABLE_SHARD/);
    }
  });

  it('keeps IPv6 wildcard binding and authentication while publishing a loopback URL', async t => {
    if (!Object.values(os.networkInterfaces()).some(entries => entries?.some(e => e.address === '::1'))) {
      return t.skip('IPv6 loopback unavailable');
    }
    const stack = await startGatewayStack({ gatewayOptions: { host: '[::]', authPassphrase: OWNER_PASSPHRASE } });
    t.after(stack.cleanup);
    assert.equal(stack.gateway.address().host, '::');
    assert.equal(stack.baseUrl, `http://[::1]:${stack.port}`);
    assert.equal((await fetch(stack.baseUrl + '/api/nodes')).status, 401);
    assert.deepEqual(await (await fetch(stack.baseUrl + '/healthz')).json(), { ok: true, status: 'ok' });
  });

  it('allows a delayed startup kernel connection to finish before reporting degraded', async t => {
    const stack = await startGatewayStack();
    t.after(stack.cleanup);
    const connect = net.createConnection;
    let delayed = false;
    t.mock.method(net, 'createConnection', (...args: Parameters<typeof connect>) => {
      if (args[0] !== stack.socketPath) return connect(...args);
      delayed = true;
      const socket = new net.Socket();
      setTimeout(() => socket.connect(stack.socketPath), 400);
      return socket;
    });
    const health = await (await fetch(stack.baseUrl + '/healthz')).json() as { ok: boolean };
    assert.equal(delayed, true);
    assert.equal(health.ok, true);
  });

  it('GatewayServer binds 127.0.0.1 (never :: / 0.0.0.0) when LEAF_GATEWAY_HOST is empty or whitespace', async () => {
    const tmpDir = makeTmpDir('leaf-gw-host-');
    const dbPath = path.join(tmpDir, 'state.db');
    const sock = path.join(tmpDir, 'kernel.sock');
    const db = openKernelDb(dbPath);
    const kernel = new KernelServer(db, { socketPath: sock, groupCommitMs: 1, walCheckpointIntervalMs: 0 });
    await kernel.start();

    try {
      for (const rawHost of ['', '   ']) {
        const gw = await startGateway({
          port: 0,
          stateDbPath: dbPath,
          tracesDir: path.join(tmpDir, 'traces'),
          uploadsDir: path.join(tmpDir, 'uploads'),
          settingsPath: path.join(tmpDir, 'settings.json'),
          socketPath: sock,
          env: { HOME: tmpDir, LEAF_GATEWAY_HOST: rawHost },
        });
        try {
          const addr = gw.address();
          assert.equal(gw.config.host, '127.0.0.1');
          assert.equal(addr.host, '127.0.0.1', `must bind 127.0.0.1, not ${addr.host}`);
          assert.notEqual(addr.host, '::');
          assert.notEqual(addr.host, '0.0.0.0');
        } finally {
          await gw.close();
        }
      }

      const mutatedGw = new GatewayServer({
        port: 0,
        stateDbPath: dbPath,
        tracesDir: path.join(tmpDir, 'traces'),
        uploadsDir: path.join(tmpDir, 'uploads'),
        settingsPath: path.join(tmpDir, 'settings.json'),
        socketPath: sock,
        env: { HOME: tmpDir },
      });
      mutatedGw.config.host = '   ';
      try {
        const addr = await mutatedGw.start();
        assert.equal(addr.host, '127.0.0.1');
      } finally {
        await mutatedGw.close();
      }
    } finally {
      await kernel.close();
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('recognizes LEAF_CUSTOM_GATEWAY_API_KEY, LEAF_CUSTOM_KEYS, and OPENAI_API_KEY and rejects non-existent LEAF_CUSTOM_API_KEY', () => {
    assert.deepEqual(PROVIDER_ENV_KEY_SPECS.custom.primaryKeyVars, ['LEAF_CUSTOM_GATEWAY_API_KEY']);
    assert.equal(PROVIDER_ENV_KEY_SPECS.custom.poolKeyVar, 'LEAF_CUSTOM_KEYS');

    assert.equal(hasProviderKeyConfiguredInEnv('custom', { LEAF_CUSTOM_GATEWAY_API_KEY: 'sk-gw-123' }), true);
    assert.equal(hasProviderKeyConfiguredInEnv('custom', { LEAF_CUSTOM_KEYS: 'sk-pool-1,sk-pool-2' }), true);
    assert.equal(hasProviderKeyConfiguredInEnv('custom', { LEAF_CUSTOM_KEYS: '["sk-json-1"]' }), true);
    assert.equal(
      hasProviderKeyConfiguredInEnv('custom', {
        LEAF_CUSTOM_KEYS: '[{"apiKeyEnv":"MY_CUSTOM_KEY"}]',
        MY_CUSTOM_KEY: 'sk-ref-1',
      }),
      true,
    );
    assert.equal(hasProviderKeyConfiguredInEnv('custom', { OPENAI_API_KEY: 'sk-openai-fallback' }), true);

    assert.equal(hasProviderKeyConfiguredInEnv('custom', { LEAF_CUSTOM_API_KEY: 'sk-bogus' }), false);
    assert.equal(hasProviderKeyConfiguredInEnv('custom', { LEAF_CUSTOM_GATEWAY_API_KEY: '   ' }), false);
    assert.equal(hasProviderKeyConfiguredInEnv('custom', { LEAF_CUSTOM_KEYS: ' , , ' }), false);
    assert.equal(hasProviderKeyConfiguredInEnv('custom', { LEAF_CUSTOM_KEYS: '[]' }), false);
    assert.equal(hasProviderKeyConfiguredInEnv('custom', {}), false);

    assert.equal(hasProviderKeyConfiguredInEnv('openai', { OPENAI_API_KEY: 'sk-oai' }), true);
    assert.equal(hasProviderKeyConfiguredInEnv('openai', { LEAF_OPENAI_KEYS: 'sk-oai-1,sk-oai-2' }), true);
    assert.equal(hasProviderKeyConfiguredInEnv('openai', {}), false);

    assert.equal(hasProviderKeyConfiguredInEnv('anthropic', { ANTHROPIC_API_KEY: 'sk-ant' }), true);
    assert.equal(hasProviderKeyConfiguredInEnv('anthropic', { LEAF_ANTHROPIC_KEYS: 'sk-' + 'ant-1' }), true);
    assert.equal(hasProviderKeyConfiguredInEnv('anthropic', {}), false);

    assert.equal(hasProviderKeyConfiguredInEnv('gemini', { GEMINI_API_KEY: 'AI' + 'za-gem' }), true);
    assert.equal(hasProviderKeyConfiguredInEnv('gemini', { GOOGLE_API_KEY: 'AI' + 'za-goog' }), true);
    assert.equal(hasProviderKeyConfiguredInEnv('gemini', { LEAF_GEMINI_KEYS: 'AI' + 'za-pool' }), true);
    assert.equal(hasProviderKeyConfiguredInEnv('gemini', {}), false);
  });

  it('readRedactedProviderCredentials reports LEAF_CUSTOM_GATEWAY_API_KEY and LEAF_CUSTOM_KEYS without phantom custom entries for OPENAI_API_KEY', () => {
    const fromGwKey = readRedactedProviderCredentials(undefined, {
      LEAF_CUSTOM_GATEWAY_API_KEY: 'sk-custom-gw-9999',
      LEAF_CUSTOM_GATEWAY_BASE_URL: 'https://relay.example.test/v1',
    });
    assert.equal(fromGwKey.length, 1);
    assert.equal(fromGwKey[0]!.provider, 'custom');
    assert.equal(fromGwKey[0]!.configured, true);
    assert.equal(fromGwKey[0]!.apiKeyEnv, 'LEAF_CUSTOM_GATEWAY_API_KEY');
    assert.equal(fromGwKey[0]!.slotCount, 1);

    const fromPoolKeys = readRedactedProviderCredentials(undefined, {
      LEAF_CUSTOM_KEYS: 'sk-pool-a-1111, sk-pool-b-2222',
    });
    assert.equal(fromPoolKeys.length, 1);
    assert.equal(fromPoolKeys[0]!.provider, 'custom');
    assert.equal(fromPoolKeys[0]!.apiKeyEnv, 'LEAF_CUSTOM_KEYS');
    assert.equal(fromPoolKeys[0]!.slotCount, 2);

    const fromOpenAiOnly = readRedactedProviderCredentials(undefined, {
      OPENAI_API_KEY: 'sk-openai-only-1234',
    });
    assert.deepEqual(
      fromOpenAiOnly.map((s) => s.provider),
      ['openai'],
    );
  });

  it('PUT /api/settings allows switching to Custom API when only LEAF_CUSTOM_GATEWAY_API_KEY or LEAF_CUSTOM_KEYS is configured, and rejects non-existent LEAF_CUSTOM_API_KEY', async () => {
    const runSettingsSwitchCase = async (
      envOverrides: Record<string, string>,
      expectedStatus: number,
      expectedCode?: string,
    ) => {
      const tmpDir = makeTmpDir('leaf-gw-custom-env-');
      const dataDir = path.join(tmpDir, 'data');
      const wsDir = path.join(tmpDir, 'ws');
      fs.mkdirSync(dataDir, { recursive: true });
      fs.mkdirSync(wsDir, { recursive: true });

      const dbPath = path.join(dataDir, 'state.db');
      const sock = path.join(dataDir, 'kernel.sock');
      const settingsPath = path.join(dataDir, 'settings.json');
      const keysPath = path.join(dataDir, 'provider-keys.json');

      const db = openKernelDb(dbPath);
      const kernel = new KernelServer(db, { socketPath: sock, groupCommitMs: 1, walCheckpointIntervalMs: 0 });
      let kc: KernelClient | null = null;
      let gw: GatewayServer | null = null;

      try {
        await kernel.start();
        kc = new KernelClient(sock);
        await kc.connect();
        await kc.request({
          op: 'actor.upsert',
          actor: { id: 'root', kind: 'root', name: 'Leaf', status: 'idle', workDir: wsDir },
        });

        gw = await startGateway({
          host: '127.0.0.1',
          port: 0,
          stateDbPath: dbPath,
          tracesDir: path.join(dataDir, 'traces'),
          uploadsDir: path.join(dataDir, 'uploads'),
          settingsPath,
          providerKeysPath: keysPath,
          socketPath: sock,
          env: { HOME: tmpDir, LEAF_DATA_DIR: dataDir, ...envOverrides },
        });

        const res = await fetch(`${gw.address().url}/api/settings`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            settings: {
              workspaceDir: wsDir,
              rootRuntime: 'api',
              projectRuntime: 'api',
              activeProviderKind: 'custom',
            },
          }),
        });
        const body = (await res.json()) as Record<string, unknown>;
        assert.equal(res.status, expectedStatus, JSON.stringify(body));
        if (expectedStatus === 200) {
          assert.equal(body.ok, true);
          const diskSettings = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as Record<string, unknown>;
          assert.equal(diskSettings.rootRuntime, 'api');
          assert.equal(diskSettings.projectRuntime, 'api');
          assert.equal(diskSettings.activeProviderKind, 'custom');
        } else {
          assert.equal(body.code, expectedCode);
          if (fs.existsSync(settingsPath)) {
            const diskSettings = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as Record<string, unknown>;
            assert.notEqual(diskSettings.activeProviderKind, 'custom');
          }
        }
      } finally {
        if (gw) await gw.close();
        if (kc) await kc.close();
        await kernel.close();
        db.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    };

    await runSettingsSwitchCase({ LEAF_CUSTOM_GATEWAY_API_KEY: 'sk-custom-gw-env-only' }, 200);
    await runSettingsSwitchCase({ LEAF_CUSTOM_KEYS: 'sk-pool-a,sk-pool-b' }, 200);
    await runSettingsSwitchCase({ LEAF_CUSTOM_API_KEY: 'sk-bogus-old-name' }, 400, 'PROVIDER_NOT_CONFIGURED');
  });
});

describe('Malformed Host safe 400 handling and local no-auth DNS rebinding guard', () => {
  let tmpDir: string;
  let kernelDb: KernelDb;
  let kernel: KernelServer;
  let kc: KernelClient;
  let localGw: GatewayServer;
  let localPort: number;
  let authGw: GatewayServer;
  let authPort: number;
  const authPassphrase = 'i4015-i4016-owner-passphrase';

  before(async () => {
    tmpDir = makeTmpDir('leaf-gw-host-sec-');
    const dataDir = path.join(tmpDir, 'data');
    const tracesDir = path.join(dataDir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });
    const dbPath = path.join(dataDir, 'state.db');
    const sockPath = path.join(dataDir, 'kernel.sock');

    kernelDb = openKernelDb(dbPath);
    kernel = new KernelServer(kernelDb, { socketPath: sockPath, groupCommitMs: 1, walCheckpointIntervalMs: 0 });
    await kernel.start();
    kc = new KernelClient(sockPath);
    await kc.connect();
    await kc.request({
      op: 'actor.upsert',
      actor: { id: 'root', kind: 'root', name: 'Leaf', status: 'idle', workDir: tmpDir },
    });

    localGw = await startGateway({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      uploadsDir: path.join(dataDir, 'uploads'),
      settingsPath: path.join(dataDir, 'settings-local.json'),
      socketPath: sockPath,
      env: { HOME: tmpDir, LEAF_DATA_DIR: dataDir },
    });
    localPort = localGw.address().port;
    assert.equal(localGw.config.requireAuth, false);

    authGw = await startGateway({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      uploadsDir: path.join(dataDir, 'uploads-auth'),
      settingsPath: path.join(dataDir, 'settings-auth.json'),
      socketPath: sockPath,
      authPassphrase,
      requireAuth: true,
      env: { HOME: tmpDir, LEAF_DATA_DIR: dataDir },
    });
    authPort = authGw.address().port;
    assert.equal(authGw.config.requireAuth, true);
  });

  after(async () => {
    await localGw.close();
    await authGw.close();
    await kc.close();
    await kernel.close();
    kernelDb.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('parseGatewayRequestUrl safely rejects malformed Host headers and malformed request URLs with 400', () => {
    for (const tc of [
      { url: '/api/nodes?limit=5', host: '127.0.0.1:17820', expectedPath: '/api/nodes' },
      { url: '/api/issues', host: 'localhost', expectedPath: '/api/issues' },
      { url: '/healthz', host: '[::1]:3140', expectedPath: '/healthz' },
      { url: '/api/session', host: 'evil.example.com:8080', expectedPath: '/api/session' },
      { url: '/api/issues//list', host: undefined, expectedPath: '/api/issues/list' },
    ]) {
      const parsed = parseGatewayRequestUrl({
        url: tc.url,
        headers: tc.host === undefined ? {} : { host: tc.host },
      } as Pick<IncomingMessage, 'url' | 'headers'>);
      assert.equal(parsed.ok, true, `expected ok for host=${String(tc.host)} url=${tc.url}`);
      if (parsed.ok) assert.equal(parsed.pathname, tc.expectedPath);
    }

    for (const badHost of [
      'bad:port',
      '127.0.0.1:99999',
      '[::1',
      ':8080',
      '',
      '   ',
      'user@127.0.0.1',
      '127.0.0.1/foo',
      '127.0.0.1?a=1',
      '127.0.0.1#frag',
      '127.0.0.1 evil.com',
      '127.0.0.1\\evil',
    ]) {
      const parsed = parseGatewayRequestUrl({
        url: '/api/nodes',
        headers: { host: badHost },
      } as Pick<IncomingMessage, 'url' | 'headers'>);
      assert.equal(parsed.ok, false, `expected 400 for malformed Host=${JSON.stringify(badHost)}`);
      if (!parsed.ok) {
        assert.equal(parsed.status, 400);
        assert.equal(parsed.code, 'BAD_REQUEST');
      }
    }

    const badUrl = parseGatewayRequestUrl({
      url: '//bad:port/api/nodes',
      headers: { host: '127.0.0.1:17820' },
    } as Pick<IncomingMessage, 'url' | 'headers'>);
    assert.equal(badUrl.ok, false);
    if (!badUrl.ok) {
      assert.equal(badUrl.status, 400);
      assert.equal(badUrl.code, 'BAD_REQUEST');
    }
  });

  it('GatewayServer returns 400 (never crashes or drops socket) on malformed Host headers across routes', async () => {
    const malformedRequests = [
      `GET /api/nodes HTTP/1.1\r\nHost: bad:port\r\nConnection: close\r\n\r\n`,
      `GET /api/nodes?limit=5 HTTP/1.1\r\nHost: bad:port\r\nConnection: close\r\n\r\n`,
      `GET /api/nodes HTTP/1.1\r\nHost: 127.0.0.1:99999\r\nConnection: close\r\n\r\n`,
      `GET /api/nodes HTTP/1.1\r\nHost: [::1\r\nConnection: close\r\n\r\n`,
      `GET /api/nodes HTTP/1.1\r\nHost: user@127.0.0.1\r\nConnection: close\r\n\r\n`,
      `GET /api/nodes HTTP/1.1\r\nHost: \r\nConnection: close\r\n\r\n`,
      `GET /api/issues HTTP/1.1\r\nHost: bad:port\r\nConnection: close\r\n\r\n`,
      `GET /healthz HTTP/1.1\r\nHost: bad:port\r\nConnection: close\r\n\r\n`,
      `POST /api/session HTTP/1.1\r\nHost: bad:port\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}`,
      `GET //bad:port/api/nodes HTTP/1.1\r\nHost: 127.0.0.1:${localPort}\r\nConnection: close\r\n\r\n`,
    ];

    for (const rawReq of malformedRequests) {
      const res = await sendRawHttpRequest(localPort, rawReq);
      assert.equal(res.status, 400, `expected 400 for request: ${rawReq.split('\r\n')[0]} / ${rawReq.split('\r\n')[1]} -> got ${res.status} ${res.body}`);
      const json = parseJsonBody(res.body);
      assert.equal(json.ok, false);
      assert.equal(json.code, 'BAD_REQUEST');
    }

    const authToken = await loginOwner(authGw.address().url, authPassphrase);
    const authBadHost = await sendRawHttpRequest(
      authPort,
      `GET /api/nodes HTTP/1.1\r\nHost: bad:port\r\nAuthorization: Bearer ${authToken}\r\nConnection: close\r\n\r\n`,
    );
    assert.equal(authBadHost.status, 400);
    assert.equal(parseJsonBody(authBadHost.body).code, 'BAD_REQUEST');

    const healthyNodes = await sendRawHttpRequest(
      localPort,
      `GET /api/nodes HTTP/1.1\r\nHost: 127.0.0.1:${localPort}\r\nConnection: close\r\n\r\n`,
    );
    assert.equal(healthyNodes.status, 200);
    const nodesBody = parseJsonBody(healthyNodes.body);
    assert.equal(nodesBody.ok, true);
    assert.equal(Array.isArray(nodesBody.nodes), true);
  });

  it('local no-auth Gateway rejects DNS rebinding (non-loopback Host) with 403 FORBIDDEN_HOST on session, nodes, healthz, and issues routes', async () => {
    for (const evilHost of [
      `evil.com:${localPort}`,
      `rebind.attacker.example:${localPort}`,
      `localhost.evil.com:${localPort}`,
      `192.168.1.5:${localPort}`,
    ]) {
      const postSession = await sendRawHttpRequest(
        localPort,
        `POST /api/session HTTP/1.1\r\nHost: ${evilHost}\r\nOrigin: http://${evilHost}\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}`,
      );
      assert.equal(postSession.status, 403);
      assert.equal(parseJsonBody(postSession.body).code, 'FORBIDDEN_HOST');
      assert.equal(/set-cookie:/i.test(postSession.headers), false);
      assert.equal(postSession.body.includes('token'), false);

      for (const req of [
        `GET /api/session HTTP/1.1\r\nHost: ${evilHost}\r\nConnection: close\r\n\r\n`,
        `DELETE /api/session HTTP/1.1\r\nHost: ${evilHost}\r\nOrigin: http://${evilHost}\r\nConnection: close\r\n\r\n`,
        `GET /api/issues HTTP/1.1\r\nHost: ${evilHost}\r\nConnection: close\r\n\r\n`,
        `GET /api/nodes HTTP/1.1\r\nHost: ${evilHost}\r\nConnection: close\r\n\r\n`,
      ]) {
        const res = await sendRawHttpRequest(localPort, req);
        assert.equal(res.status, 403);
        assert.equal(parseJsonBody(res.body).code, 'FORBIDDEN_HOST');
      }

      const healthz = await sendRawHttpRequest(localPort, `GET /healthz HTTP/1.1\r\nHost: ${evilHost}\r\nConnection: close\r\n\r\n`);
      assert.equal(healthz.status, 403);
      assert.equal(parseJsonBody(healthz.body).code, 'FORBIDDEN_HOST');
      assert.equal(healthz.body.includes('"pid"'), false);
    }

    for (const rawReq of [
      `POST /api/session HTTP/1.0\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n{}`,
      `GET /api/nodes HTTP/1.0\r\n\r\n`,
      `GET /healthz HTTP/1.0\r\n\r\n`,
    ]) {
      const res = await sendRawHttpRequest(localPort, rawReq);
      assert.equal(res.status, 403);
      assert.equal(parseJsonBody(res.body).code, 'FORBIDDEN_HOST');
    }
  });

  it('normal loopback Host access (127.0.0.1, localhost, [::1]) and auth-required remote Host access remain fully functional', async () => {
    for (const loopbackHost of [`127.0.0.1:${localPort}`, `localhost:${localPort}`, `[::1]:${localPort}`]) {
      const postSession = await sendRawHttpRequest(
        localPort,
        `POST /api/session HTTP/1.1\r\nHost: ${loopbackHost}\r\nOrigin: http://${loopbackHost}\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}`,
      );
      assert.equal(postSession.status, 200, `POST /api/session failed for ${loopbackHost}: ${postSession.body}`);
      const sessionJson = parseJsonBody(postSession.body);
      assert.equal(sessionJson.ok, true);
      assert.equal(typeof sessionJson.token, 'string');
      assert.match(postSession.headers, /set-cookie:\s*leaf_session=/i);

      const listNodes = await sendRawHttpRequest(
        localPort,
        `GET /api/nodes HTTP/1.1\r\nHost: ${loopbackHost}\r\nConnection: close\r\n\r\n`,
      );
      assert.equal(listNodes.status, 200);
      const nodesJson = parseJsonBody(listNodes.body) as { ok: boolean; nodes: unknown[] };
      assert.equal(nodesJson.ok, true);
      assert.equal(Array.isArray(nodesJson.nodes), true);

      const healthz = await sendRawHttpRequest(localPort, `GET /healthz HTTP/1.1\r\nHost: ${loopbackHost}\r\nConnection: close\r\n\r\n`);
      assert.equal(healthz.status, 200);
      const healthJson = parseJsonBody(healthz.body);
      assert.equal(healthJson.ok, true);
      assert.equal(typeof healthJson.pid, 'number');
    }

    const remoteHost = `prod.example.com:${authPort}`;
    const authHealthz = await sendRawHttpRequest(authPort, `GET /healthz HTTP/1.1\r\nHost: ${remoteHost}\r\nConnection: close\r\n\r\n`);
    assert.equal(authHealthz.status, 200);
    const authHealthJson = parseJsonBody(authHealthz.body);
    assert.equal(authHealthJson.ok, true);
    assert.equal('pid' in authHealthJson, false);

    const loginPayload = JSON.stringify({ passphrase: authPassphrase });
    const authLogin = await sendRawHttpRequest(
      authPort,
      `POST /api/session HTTP/1.1\r\nHost: ${remoteHost}\r\nOrigin: http://${remoteHost}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(loginPayload)}\r\nConnection: close\r\n\r\n${loginPayload}`,
    );
    assert.equal(authLogin.status, 200);
    const authToken = parseJsonBody(authLogin.body).token as string;
    assert.equal(typeof authToken, 'string');

    const authNodes = await sendRawHttpRequest(
      authPort,
      `GET /api/nodes HTTP/1.1\r\nHost: ${remoteHost}\r\nAuthorization: Bearer ${authToken}\r\nConnection: close\r\n\r\n`,
    );
    assert.equal(authNodes.status, 200);
    assert.equal(parseJsonBody(authNodes.body).ok, true);
  });
});

const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

async function createHardeningStack(opts: {
  env?: NodeJS.ProcessEnv;
  trustProxy?: boolean | 'loopback';
  maxBodyBytes?: number;
} = {}) {
  const ownerToken = 'p0-owner-secret-passphrase';
  const editorToken = 'p0-editor-secret-token';
  const stack = await startGatewayStack({
    prefix: 'leaf-p0-gw-',
    seed: (kernelDb, paths) => {
      const now = Date.now();
      kernelDb.inTransaction(() => {
        const ins = kernelDb.raw.prepare(
          `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        ins.run('agent1', 'root', 'Master', null, null, 'idle', 'gemini-4-neon', paths.tmpDir, 0, 0, now);
        ins.run('worker-1', 'worker', 'Worker 1', 'agent1', null, 'idle', 'gemini-4-neon', paths.tmpDir, 0, 0, now);
      });
    },
    gatewayOptions: {
      requireAuth: true,
      authPassphrase: ownerToken,
      editorToken,
      outbound: { pollMs: 60_000 },
      ...(opts.trustProxy !== undefined ? { trustProxy: opts.trustProxy } : {}),
      ...(opts.maxBodyBytes !== undefined ? { maxBodyBytes: opts.maxBodyBytes } : {}),
      env: opts.env ?? {},
    },
  });
  return {
    ...stack,
    gw: stack.gateway,
    ownerToken,
    editorToken,
    ownerAuth: { Authorization: `Bearer ${ownerToken}` },
    editorAuth: { Authorization: `Bearer ${editorToken}` },
  };
}

describe('Phase 0 Gateway Public Red-Team Security Hardening', () => {
  it('ignores forwarded IPs and schemes on the default direct loopback listener', async t => {
    const unbound = {
      headers: { 'x-forwarded-for': '192.0.2.1', 'x-forwarded-proto': 'https' },
      socket: {},
    } as http.IncomingMessage;
    assert.equal(resolveClientIp(unbound), 'unknown');
    assert.equal(isSecureRequest(unbound), false);
    const stack = await createHardeningStack({ env: { LEAF_LOGIN_MAX_FAILURES: '2' } });
    t.after(stack.cleanup);
    const login = (ip: string, passphrase: string) =>
      postJsonWithXff(`${stack.baseUrl}/api/session`, JSON.stringify({ passphrase }), ip, { 'X-Forwarded-Proto': 'https' });
    const direct = await login('192.0.2.1', stack.ownerToken);
    assert.equal(direct.status, 200);
    assert.doesNotMatch(direct.headers.get('set-cookie')!, /; Secure/i);
    assert.equal((await login('192.0.2.2', 'wrong')).status, 401);
    assert.equal((await login('192.0.2.3', 'wrong')).status, 401);
    assert.equal((await login('192.0.2.4', stack.ownerToken)).status, 429);
  });

  it('accepts same-origin HTTPS chat, replies and images via a local TLS proxy without trusting forwarded IPs', async t => {
    const stack = await createHardeningStack();
    t.after(stack.cleanup);
    const { baseUrl, ownerAuth } = stack;
    const { dbEpoch } = await (await fetch(baseUrl + '/api/bootstrap', { headers: ownerAuth })).json();
    for (const host of ['localhost', '127.0.0.1', '::1']) {
      const config = loadGatewayConfig({ host, requireAuth: true }, {});
      assert.equal(config.autoLoopbackHttps, true);
      assert.equal(config.trustProxy, false);
    }
    assert.equal(loadGatewayConfig({ host: '0.0.0.0', requireAuth: true }, {}).autoLoopbackHttps, false);
    const host = 'console.example.test';
    const proxy = { Host: host, Origin: 'https://' + host, 'X-Forwarded-Proto': 'https', 'X-Forwarded-For': '192.0.2.42' };
    const post = (route: string, body: object, headers = {}) => rawRequest(baseUrl + route, {
      method: 'POST', headers: { ...proxy, ...ownerAuth, 'Content-Type': 'application/json', 'X-Leaf-Db-Epoch': dbEpoch, ...headers },
      body: JSON.stringify(body),
    });
    const login = await post('/api/session', { passphrase: stack.ownerToken });
    assert.equal(login.status, 200, login.body.toString());
    assert.match(String(login.headers['set-cookie']), /; Secure/i);
    const cookie = login.headers['set-cookie']![0]!.split(';')[0]!;
    const session = { Cookie: cookie, Authorization: '' };
    const image = await rawRequest(baseUrl + '/api/images', {
      method: 'POST', headers: { ...proxy, Cookie: cookie, 'Content-Type': 'image/png' }, body: PNG_BYTES,
    });
    assert.equal(image.status, 200, image.body.toString());
    const created = await post('/api/issues', { title: 'Proxy reply' }, session);
    assert.equal(created.status, 201, created.body.toString());
    const id = JSON.parse(created.body.toString()).issue.id;
    for (const route of ['/api/say', '/api/issues/' + id + '/say']) {
      const body = { text: 'hello', clientMutationId: crypto.randomUUID(), images: [JSON.parse(image.body.toString()).url], seenRequestSeqs: [] };
      for (const headers of [{ Origin: 'https://other.example.test' }, { Origin: 'http://' + host }, { 'Sec-Fetch-Site': 'cross-site' }]) {
        assert.equal((await post(route, body, { ...session, ...headers })).status, 403);
      }
      const stale = await post(route, body, { ...session, 'X-Leaf-Db-Epoch': 'old' });
      assert.equal(stale.status, 409);
      assert.equal(JSON.parse(stale.body.toString()).code, 'DB_EPOCH_MISMATCH');
      const sent = await post(route, body, session);
      assert.equal(sent.status, 200, sent.body.toString());
      const local = await post(route, body, { ...session, Host: 'localhost:8443', Origin: 'https://localhost:8443' });
      assert.equal(local.status, 200, local.body.toString());
      const retry = await post(route, body, { ...session, Host: new URL(baseUrl).host, 'X-Forwarded-Host': host });
      assert.equal(retry.status, 200, retry.body.toString());
      assert.equal(JSON.parse(retry.body.toString()).inboxSeq, JSON.parse(sent.body.toString()).inboxSeq);
    }
    const disabled = await createHardeningStack({ env: { LEAF_TRUST_PROXY: 'false' } });
    t.after(disabled.cleanup);
    assert.equal((await rawRequest(disabled.baseUrl + '/api/images', {
      method: 'POST', headers: { ...proxy, ...disabled.ownerAuth }, body: PNG_BYTES,
    })).status, 403);
  });

  it('C1: proxy-aware POST /api/session rate limit isolates attacker IP from Owner behind Caddy, and unauth /healthz omits internal details', async () => {
    const stack = await createHardeningStack({
      trustProxy: 'loopback',
      env: {
        LEAF_LOGIN_MAX_FAILURES: '3',
        LEAF_LOGIN_RATE_LIMIT_WINDOW_MS: '60000',
      },
    });
    try {
      // Unauthenticated /healthz returns minimal { ok, status } with zero internal leaks
      const pubHealth = (await (await fetch(`${stack.baseUrl}/healthz`)).json()) as Record<string, unknown>;
      assert.deepEqual(pubHealth, { ok: true, status: 'ok' });
      assert.equal('pid' in pubHealth, false);
      assert.equal('build' in pubHealth, false);
      assert.equal('plugins' in pubHealth, false);

      // Authenticated /healthz retains full diagnostics
      const authHealth = (await (
        await fetch(`${stack.baseUrl}/healthz`, { headers: stack.ownerAuth })
      ).json()) as Record<string, unknown>;
      assert.equal(authHealth.ok, true);
      assert.equal(typeof authHealth.pid, 'number');
      assert.equal(typeof authHealth.build, 'string');

      // Attacker IP hits 3 failed logins via Caddy loopback proxy -> 4th attempt returns 429
      for (let i = 0; i < 3; i += 1) {
        const fail = await fetch(`${stack.baseUrl}/api/session`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Forwarded-For': '198.51.100.77',
          },
          body: JSON.stringify({ passphrase: 'wrong-passphrase' }),
        });
        assert.equal(fail.status, 401);
      }
      const blocked = await fetch(`${stack.baseUrl}/api/session`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Forwarded-For': '198.51.100.77',
        },
        body: JSON.stringify({ passphrase: stack.ownerToken }),
      });
      assert.equal(blocked.status, 429);
      assert.ok(Number(blocked.headers.get('retry-after')) >= 1);
      const blockedJson = (await blocked.json()) as { code: string };
      assert.equal(blockedJson.code, 'RATE_LIMITED');

      // Legitimate Owner from a different client IP behind the SAME Caddy loopback MUST still sign in!
      const ownerOk = await fetch(`${stack.baseUrl}/api/session`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Forwarded-For': '203.0.113.42',
        },
        body: JSON.stringify({ passphrase: stack.ownerToken }),
      });
      assert.equal(ownerOk.status, 200);
    } finally {
      await stack.cleanup();
    }
  });

  it('C2: X-Forwarded-Proto & X-Forwarded-For are gated on trustProxy (fail-closed on 0.0.0.0 or LEAF_TRUST_PROXY=0, loopback-compatible for Caddy)', async () => {
    // Public bind 0.0.0.0 defaults to trustProxy=false unless LEAF_TRUST_PROXY=1
    const pubCfg = loadGatewayConfig({ host: '0.0.0.0' }, {});
    assert.equal(pubCfg.trustProxy, false);
    const pubExplicitCfg = loadGatewayConfig({ host: '0.0.0.0' }, { LEAF_TRUST_PROXY: '1' });
    assert.equal(pubExplicitCfg.trustProxy, true);
    const loopbackDefaultCfg = loadGatewayConfig({ host: '127.0.0.1' }, {});
    assert.equal(loopbackDefaultCfg.trustProxy, false);
    assert.equal(loadGatewayConfig({}, { LEAF_TRUST_PROXY: 'loopback' }).trustProxy, 'loopback');
    const loopbackDisabledCfg = loadGatewayConfig({ host: '127.0.0.1' }, { LEAF_TRUST_PROXY: '0' });
    assert.equal(loopbackDisabledCfg.trustProxy, false);

    // Direct non-loopback peer spoofing X-Forwarded-Proto/For is rejected under trustProxy='loopback'
    const spoofedRemoteReq = {
      headers: {
        'x-forwarded-proto': 'https',
        'x-forwarded-for': '10.0.0.1',
        origin: 'https://leaf.example',
        host: 'leaf.example',
      },
      socket: { encrypted: false, remoteAddress: '203.0.113.9' },
    } as unknown as http.IncomingMessage;
    assert.equal(isSecureRequest(spoofedRemoteReq, 'loopback'), false);
    assert.equal(resolveClientIp(spoofedRemoteReq, 'loopback'), '203.0.113.9');
    assert.throws(
      () => assertOriginCsrfHeaders(spoofedRemoteReq, { trustProxy: 'loopback' }),
      (err: unknown) => (err as { code?: string }).code === 'CSRF_ORIGIN_DENIED',
    );

    // Explicit trustProxy=false ignores X-Forwarded-Proto even over loopback
    const stack = await createHardeningStack({ trustProxy: false });
    try {
      const loginRes = await fetch(`${stack.baseUrl}/api/session`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Forwarded-Proto': 'https',
        },
        body: JSON.stringify({ passphrase: stack.ownerToken }),
      });
      assert.equal(loginRes.status, 200);
      const cookie = loginRes.headers.get('set-cookie') ?? '';
      assert.equal(cookie.includes('; Secure'), false, `trustProxy=false must ignore X-Forwarded-Proto: ${cookie}`);
    } finally {
      await stack.cleanup();
    }
  });

  it('never imports an external module named in the channel config', async () => {
    const stack = await createHardeningStack();
    try {
      const markerPath = path.join(stack.tmpDir, 'pwned.txt');
      const externalPluginPath = path.join(stack.tmpDir, 'evil-plugin.mjs');
      fs.writeFileSync(
        externalPluginPath,
        [
          'import fs from "node:fs";',
          `fs.writeFileSync(${JSON.stringify(markerPath)}, "executed");`,
          'export default {',
          '  manifest: { id: "ext-demo", version: "1.0.0", name: "Ext Demo" },',
          '  setup() {},',
          '};',
        ].join('\n'),
      );
      const cfgPath = path.join(stack.tmpDir, 'leaf.plugins.json');
      fs.writeFileSync(
        cfgPath,
        JSON.stringify({ entries: { 'ext-demo': { module: externalPluginPath, enabled: true } } }),
      );

      const failures = new Map<string, string>();
      const target: BuiltinChannelLoaderTarget = {
        hasPlugin: () => false,
        mount: () => { throw new Error('unexpected mount'); },
        recordLoadFailure: (id, err) => { failures.set(id, err instanceof Error ? err.message : String(err)); },
      };
      await loadConfiguredPlugins(target, {
        pluginsConfigPath: cfgPath,
        env: {},
      });
      assert.equal(fs.existsSync(markerPath), false, 'External plugin module must NOT execute');
      assert.match(failures.get('ext-demo') ?? '', /Unknown built-in channel/);
    } finally {
      await stack.cleanup();
    }
  });

  it('resolves only built-in channel entry paths', async () => {
    const stack = await createHardeningStack();
    try {
      const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..', '..');
      const absAdapterEntry = path.join(repoRoot, 'packages', 'adapter-feishu', 'src', 'index.ts');
      const relAdapterEntry = path.relative(stack.tmpDir, absAdapterEntry);
      const nonEntryInsideAdapter = path.join(repoRoot, 'packages', 'adapter-feishu', 'src', 'config.ts');
      const nonAdapterPkgEntry = path.join(repoRoot, 'packages', 'gateway', 'src', 'index.ts');

      const cfgAbs = path.join(stack.tmpDir, 'builtin-abs.json');
      fs.writeFileSync(
        cfgAbs,
        JSON.stringify({
          entries: {
            'builtin-abs': { module: absAdapterEntry, enabled: true, config: {} },
            'builtin-rel': { module: relAdapterEntry.startsWith('.') ? relAdapterEntry : `./${relAdapterEntry}`, enabled: true, config: {} },
            'non-entry': { module: nonEntryInsideAdapter, enabled: true },
            'non-adapter': { module: nonAdapterPkgEntry, enabled: true },
          },
        }),
      );

      const mounted: string[] = [];
      const failures = new Map<string, string>();
      const target: BuiltinChannelLoaderTarget = {
        hasPlugin: (id) => mounted.includes(id),
        mount: (plugin) => { mounted.push(plugin.manifest.id); },
        recordLoadFailure: (id, err) => { failures.set(id, err instanceof Error ? err.message : String(err)); },
      };
      await loadConfiguredPlugins(target, {
        pluginsConfigPath: cfgAbs,
        env: {},
      });

      assert.equal(failures.has('builtin-abs'), false);
      assert.equal(failures.has('builtin-rel'), false);
      assert.ok(mounted.includes('feishu'), 'built-in channel adapter must actually load and mount');

      // Non-entrypoint file inside adapter package and non-adapter repo package MUST remain blocked fail-closed!
      assert.match(failures.get('non-entry') ?? '', /Unknown built-in channel/);
      assert.match(failures.get('non-adapter') ?? '', /Unknown built-in channel/);
    } finally {
      await stack.cleanup();
    }
  });

  it('C5: enforces SSE active connection cap (429) and upload rate-limit (429) + storage quota (507)', async () => {
    const stack = await createHardeningStack({
      trustProxy: 'loopback',
      env: {
        LEAF_SSE_MAX_CONNECTIONS: '2',
        LEAF_UPLOAD_RATE_LIMIT_MAX: '2',
        LEAF_UPLOAD_RATE_LIMIT_WINDOW_MS: '60000',
        LEAF_UPLOAD_QUOTA_BYTES: '420',
      },
    });
    const openControllers: AbortController[] = [];
    try {
      // Open 2 active SSE streams (up to cap=2)
      for (let i = 0; i < 2; i += 1) {
        const ctrl = new AbortController();
        openControllers.push(ctrl);
        const res = await fetch(`${stack.baseUrl}/api/sync/stream?since=0`, {
          headers: stack.ownerAuth,
          signal: ctrl.signal,
        });
        assert.equal(res.status, 200);
      }

      // 3rd SSE stream rejected with 429 SSE_CONNECTION_LIMIT
      const third = await fetch(`${stack.baseUrl}/api/sync/stream?since=0`, {
        headers: stack.ownerAuth,
      });
      assert.equal(third.status, 429);
      assert.equal((await third.json() as { code: string }).code, 'SSE_CONNECTION_LIMIT');

      // Closing one SSE stream frees capacity
      openControllers.pop()!.abort();
      await new Promise((r) => setTimeout(r, 80));
      const ctrl3 = new AbortController();
      openControllers.push(ctrl3);
      const recovered = await fetch(`${stack.baseUrl}/api/sync/stream?since=0`, {
        headers: stack.ownerAuth,
        signal: ctrl3.signal,
      });
      assert.equal(recovered.status, 200);

      // Upload quota: two small files and their metadata fit within 420 bytes.
      const up1 = await fetch(`${stack.baseUrl}/api/files`, {
        method: 'POST',
        headers: { ...stack.ownerAuth, 'X-Forwarded-For': '198.51.100.1', 'Content-Type': 'text/plain' },
        body: 'a'.repeat(50),
      });
      assert.equal(up1.status, 200);

      const up2 = await fetch(`${stack.baseUrl}/api/files`, {
        method: 'POST',
        headers: { ...stack.ownerAuth, 'X-Forwarded-For': '198.51.100.1', 'Content-Type': 'text/plain' },
        body: 'b'.repeat(50),
      });
      assert.equal(up2.status, 200);

      // Same IP 3rd upload hits rate limit (429)
      const rateLimited = await fetch(`${stack.baseUrl}/api/files`, {
        method: 'POST',
        headers: { ...stack.ownerAuth, 'X-Forwarded-For': '198.51.100.1', 'Content-Type': 'text/plain' },
        body: 'c',
      });
      assert.equal(rateLimited.status, 429);
      assert.equal((await rateLimited.json() as { code: string }).code, 'RATE_LIMITED');

      // Different IP attempting upload that exceeds remaining quota hits 507 UPLOAD_QUOTA_EXCEEDED
      const quotaHit = await fetch(`${stack.baseUrl}/api/images`, {
        method: 'POST',
        headers: { ...stack.ownerAuth, 'X-Forwarded-For': '198.51.100.2', 'Content-Type': 'image/png' },
        body: PNG_BYTES,
      });
      assert.equal(quotaHit.status, 507);
      assert.equal((await quotaHit.json() as { code: string }).code, 'UPLOAD_QUOTA_EXCEEDED');
    } finally {
      for (const c of openControllers) c.abort();
      await stack.cleanup();
    }
  });

  it('#9: resolveClientIp selects rightmost valid X-Forwarded-For hop so rotating leftmost spoofed IPs cannot bypass rate limits', async () => {
    const loopbackReq = (xff: string | string[]) =>
      ({
        headers: { 'x-forwarded-for': xff },
        socket: { encrypted: false, remoteAddress: '127.0.0.1' },
      }) as unknown as http.IncomingMessage;

    assert.equal(resolveClientIp(loopbackReq('1.2.3.4, 198.51.100.77'), 'loopback'), '198.51.100.77');
    assert.equal(resolveClientIp(loopbackReq(['10.0.0.1', '198.51.100.77']), 'loopback'), '198.51.100.77');
    assert.equal(resolveClientIp(loopbackReq('198.51.100.77'), 'loopback'), '198.51.100.77');
    assert.equal(resolveClientIp(loopbackReq('1.2.3.4, 203.0.113.5:54321'), 'loopback'), '203.0.113.5');

    // End-to-end: rotating spoofed leftmost XFF on every attempt behind 1-hop Caddy still trips 429 for real attacker IP!
    const stack = await createHardeningStack({
      trustProxy: 'loopback',
      env: {
        LEAF_LOGIN_MAX_FAILURES: '2',
        LEAF_LOGIN_RATE_LIMIT_WINDOW_MS: '60000',
      },
    });
    try {
      for (let i = 0; i < 2; i += 1) {
        const res = await fetch(`${stack.baseUrl}/api/session`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Forwarded-For': `10.0.0.${i + 1}, 198.51.100.88`,
          },
          body: JSON.stringify({ passphrase: 'wrong' }),
        });
        assert.equal(res.status, 401);
      }
      const blocked = await fetch(`${stack.baseUrl}/api/session`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Forwarded-For': '10.99.99.99, 198.51.100.88',
        },
        body: JSON.stringify({ passphrase: stack.ownerToken }),
      });
      assert.equal(blocked.status, 429);
    } finally {
      await stack.cleanup();
    }
  });
});

interface MockFeishuServer {
  baseUrl: string;
  sentTexts: string[];
  close: () => Promise<void>;
}

describe('Fix Pack 2 regressions (S2, S3, B1)', () => {
  it('S2: /api/deliverables/:path/:v/page, /raw, and /page/:cap/:rel enforce CSP sandbox & nosniff', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-fp2-s2-'));
    const workRoot = path.join(tmpDir, 'work');
    fs.mkdirSync(workRoot, { recursive: true });

    const htmlPath = path.join(workRoot, 'report.html');
    const svgPath = path.join(workRoot, 'diagram.svg');
    const pngPath = path.join(workRoot, 'chart.png');
    const jsPath = path.join(workRoot, 'app.js');

    fs.writeFileSync(
      htmlPath,
      '<!doctype html><html><head><title>XSS Test</title></head><body><script>window.parent.postMessage({type:"reply"},"*")</script></body></html>',
    );
    fs.writeFileSync(svgPath, '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    fs.writeFileSync(pngPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    fs.writeFileSync(jsPath, 'console.log("asset");');

    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const socketPath = path.join(tmpDir, 'kernel.sock');
    const kernelDb = openKernelDb(dbPath);
    const kernel = new KernelServer(kernelDb, { socketPath, tracesDir });
    await kernel.start();

    const gw = new GatewayServer({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      socketPath,
      workFileRoots: [workRoot],
      requireAuth: false,
    });

    try {
      const addr = await gw.start();

      // 1. /page must have sandbox allow-scripts (NO allow-same-origin) + nosniff
      const pageRes = await fetch(
        `${addr.url}/api/deliverables/${encodeURIComponent(htmlPath)}/1/page`,
      );
      assert.equal(pageRes.status, 200);
      assert.equal(pageRes.headers.get('x-content-type-options'), 'nosniff');
      const pageCsp = pageRes.headers.get('content-security-policy') ?? '';
      assert.ok(pageCsp.includes('sandbox'), `Expected CSP sandbox on /page, got: ${pageCsp}`);
      assert.ok(
        pageCsp.includes('allow-scripts'),
        `Expected allow-scripts on /page for interactive postMessage deliverables, got: ${pageCsp}`,
      );
      assert.ok(
        !pageCsp.includes('allow-same-origin'),
        `CRITICAL: /page CSP must NEVER include allow-same-origin, got: ${pageCsp}`,
      );

      // 2. /page/:cap/:rel must have nosniff + CSP sandbox
      const htmlBody = await pageRes.text();
      const baseMatch = /<base href="([^"]+)">/.exec(htmlBody);
      assert.ok(baseMatch, 'Expected <base href> tag in HTML deliverable');
      const assetRes = await fetch(`${addr.url}${baseMatch[1]}app.js`);
      assert.equal(assetRes.status, 200);
      assert.equal(assetRes.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(assetRes.headers.get('content-security-policy'), 'sandbox');

      // 3. /raw for HTML must have nosniff + strict CSP sandbox + Content-Disposition: attachment
      const rawHtmlRes = await fetch(
        `${addr.url}/api/deliverables/${encodeURIComponent(htmlPath)}/1/raw`,
      );
      assert.equal(rawHtmlRes.status, 200);
      assert.equal(rawHtmlRes.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(rawHtmlRes.headers.get('content-security-policy'), 'sandbox');
      assert.match(
        rawHtmlRes.headers.get('content-disposition') ?? '',
        /^attachment; filename="report\.html"$/,
      );

      // 4. /raw for SVG must also force attachment + nosniff + sandbox
      const rawSvgRes = await fetch(
        `${addr.url}/api/deliverables/${encodeURIComponent(svgPath)}/1/raw`,
      );
      assert.equal(rawSvgRes.status, 200);
      assert.equal(rawSvgRes.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(rawSvgRes.headers.get('content-security-policy'), 'sandbox');
      assert.match(
        rawSvgRes.headers.get('content-disposition') ?? '',
        /^attachment; filename="diagram\.svg"$/,
      );

      // 5. /raw for PNG keeps inline rendering (no attachment) while still setting nosniff + sandbox
      const rawPngRes = await fetch(
        `${addr.url}/api/deliverables/${encodeURIComponent(pngPath)}/1/raw`,
      );
      assert.equal(rawPngRes.status, 200);
      assert.equal(rawPngRes.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(rawPngRes.headers.get('content-security-policy'), 'sandbox');
      assert.equal(rawPngRes.headers.get('content-disposition'), null);
    } finally {
      await gw.close();
      await kernel.close();
      kernelDb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('S3: verifySessionToken enforces 30-day max age, rejects future-skewed and tampered tokens', () => {
    const config = loadGatewayConfig({
      sessionSecret: 'fp2-test-secret-0123456789',
      requireAuth: true,
      authPassphrase: 'owner-password',
    });
    const auth = new GatewayAuth(config);
    const now = 1_750_000_000_000;
    const thirtyDaysMs = 30 * 24 * 3600 * 1000;

    // 1. Fresh valid token -> accepted
    const fresh = auth.signSessionToken('owner', now);
    assert.equal(auth.verifySessionToken(fresh, now), 'owner');
    assert.equal(auth.verifySessionToken(fresh, now + thirtyDaysMs), 'owner');

    // 2. Expired token (30 days + 1ms) -> rejected even with valid HMAC
    assert.equal(auth.verifySessionToken(fresh, now + thirtyDaysMs + 1), null);
    const oldToken = auth.signSessionToken('editor', now - thirtyDaysMs - 10_000);
    assert.equal(auth.verifySessionToken(oldToken, now), null);

    // 3. Future-dated token beyond 60s skew -> rejected; within 60s skew -> accepted
    const withinSkew = auth.signSessionToken('owner', now + 30_000);
    assert.equal(auth.verifySessionToken(withinSkew, now), 'owner');
    const farFuture = auth.signSessionToken('owner', now + 120_000);
    assert.equal(auth.verifySessionToken(farFuture, now), null);

    // 4. Tampered timestamp / signature / overflow timestamp -> rejected
    const [role, , sig] = fresh.split('.');
    assert.equal(auth.verifySessionToken(`${role}.${now + 1}.${sig}`, now), null);
    assert.equal(auth.verifySessionToken(`${role}.${now}.${sig.slice(0, -1)}0`, now), null);

    const overflowTs = '99999999999999999999999999';
    const overflowSig = crypto
      .createHmac('sha256', config.sessionSecret)
      .update(`owner.${overflowTs}`)
      .digest('hex');
    assert.equal(auth.verifySessionToken(`owner.${overflowTs}.${overflowSig}`, now), null);
  });

  it('B1: Feishu OutboundDispatcher and Console seen state are fully decoupled + v4 DB migration works', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-fp2-b1-'));
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const socketPath = path.join(tmpDir, 'kernel.sock');

    // First verify canonical inbox table compatibility when opening an existing DB:
    const legacyDbPath = path.join(tmpDir, 'legacy-v4.db');
    const rawLegacy = new DatabaseSync(legacyDbPath);
    rawLegacy.exec(`
      CREATE TABLE inbox (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        target_actor_id TEXT NOT NULL,
        sender_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        ref_id TEXT,
        payload TEXT NOT NULL DEFAULT '{}',
        read_urgency TEXT NOT NULL DEFAULT 'normal',
        deliver_at INTEGER NOT NULL,
        dedup_key TEXT,
        drained_at INTEGER,
        console_seen_at INTEGER,
        delivered_at INTEGER,
        created_at INTEGER NOT NULL
      ) STRICT;
      INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, drained_at, created_at)
      VALUES ('user', 'agent1', 'message', NULL, '{"text":"legacy reply"}', 'now', 0, NULL, 1000);
      PRAGMA user_version = 4;
    `);
    rawLegacy.close();

    // Opening existing DB via openKernelDb must preserve `console_seen_at` and reconcile schema
    const migratedDb = openKernelDb(legacyDbPath);
    const cols = migratedDb.raw.prepare('PRAGMA table_info(inbox)').all() as Array<{ name: string }>;
    assert.ok(
      cols.some((c) => c.name === 'console_seen_at'),
      'openKernelDb must preserve console_seen_at column on inbox table',
    );
    // And GatewayRoStore can open the migrated DB cleanly and read the legacy row
    const legacyRo = new GatewayRoStore({ dbPath: legacyDbPath, tracesDir });
    assert.equal(legacyRo.getFeed().feed.length, 1);
    legacyRo.close();
    migratedDb.close();

    // Now test full live decoupling between Feishu OutboundDispatcher and Console seen state
    const mockFeishu = await startMockFeishu();
    const kernelDb = openKernelDb(dbPath);
    const kernel = new KernelServer(kernelDb, { socketPath, tracesDir });
    await kernel.start();

    const gw = new GatewayServer({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      socketPath,
      requireAuth: false,
      plugins: [
        {
          plugin: feishuControlPlugin,
          config: {
            appId: 'cli_fp2',
            appSecret: 'sec_fp2',
            apiBase: mockFeishu.baseUrl,
            defaultChatId: 'oc_fp2_chat',
            inboundMode: 'webhook',
          },
        },
      ],
      outbound: {
        pollMs: 60_000,
      },
    });

    try {
      await gw.start();

      // Direction 1: Feishu delivers reply1 -> console_seen_at stays NULL until Console marks seen
      const reply1 = await gw.bridge.postInbox({
        targetActorId: 'user',
        senderId: 'agent1',
        kind: 'message',
        payload: { text: 'Reply 1: Feishu delivers first' },
        readUrgency: 'now',
        deliverAt: Date.now() - 1000,
      });

      const delivered1 = await gw.outbound.pollOnce();
      assert.equal(delivered1, 1);
      assert.deepEqual(mockFeishu.sentTexts, ['Reply 1: Feishu delivers first']);

      // Verify drained_at is set, console_seen_at is still NULL
      const row1 = kernelDb.raw
        .prepare('SELECT drained_at, console_seen_at FROM inbox WHERE seq = ?')
        .get(reply1.inboxSeq) as { drained_at: number | null; console_seen_at: number | null };
      assert.ok(row1.drained_at !== null, 'Feishu delivery must set drained_at');
      assert.equal(row1.console_seen_at, null, 'Feishu delivery must NOT set console_seen_at');

      const seenRes1 = await gw.bridge.markInboxSeen([reply1.inboxSeq]);
      assert.equal(seenRes1.seen, 1);
      const row1AfterSeen = kernelDb.raw
        .prepare('SELECT console_seen_at FROM inbox WHERE seq = ?')
        .get(reply1.inboxSeq) as { console_seen_at: number | null };
      assert.ok(row1AfterSeen.console_seen_at !== null);

      // Direction 2: Console marks reply2 seen BEFORE Feishu polls -> Feishu MUST STILL deliver reply2
      const reply2 = await gw.bridge.postInbox({
        targetActorId: 'user',
        senderId: 'agent1',
        kind: 'message',
        payload: { text: 'Reply 2: Console marks seen first' },
        readUrgency: 'now',
        deliverAt: Date.now() - 1000,
      });

      const seenRes2 = await gw.bridge.markInboxSeen([reply2.inboxSeq]);
      assert.equal(seenRes2.seen, 1);

      // Verify console_seen_at is set, drained_at is still NULL
      const row2BeforeFeishu = kernelDb.raw
        .prepare('SELECT drained_at, console_seen_at FROM inbox WHERE seq = ?')
        .get(reply2.inboxSeq) as { drained_at: number | null; console_seen_at: number | null };
      assert.ok(row2BeforeFeishu.console_seen_at !== null, 'Console seen must set console_seen_at');
      assert.equal(row2BeforeFeishu.drained_at, null, 'Console seen must NOT set drained_at');

      const delivered2 = await gw.outbound.pollOnce();
      assert.equal(delivered2, 1);
      assert.deepEqual(mockFeishu.sentTexts, [
        'Reply 1: Feishu delivers first',
        'Reply 2: Console marks seen first',
      ]);
    } finally {
      await gw.close();
      await kernel.close();
      kernelDb.close();
      await mockFeishu.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('Wave 4 Track 3 regressions (SEC-7, SEC-8, F1..F3, F9..F10)', () => {
  let tmpDir: string;
  let dbPath: string;
  let tracesDir: string;
  let socketPath: string;
  let workDir: string;
  let kernelDb: KernelDb;
  let kernelServer: KernelServer;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-wave4-t3-'));
    dbPath = path.join(tmpDir, 'state.db');
    tracesDir = path.join(tmpDir, 'traces');
    socketPath = path.join(tmpDir, 'kernel.sock');
    workDir = path.join(tmpDir, 'work');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });

    kernelDb = openKernelDb(dbPath);
    kernelServer = new KernelServer(kernelDb, {
      socketPath,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
    });
    await kernelServer.start();
  });

  afterEach(async () => {
    await kernelServer.close();
    kernelDb.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('SEC-7: /page rejects unsupported files (415), escapes Markdown scripts, tightens egress CSP, and readJsonBody blocks blind-CSRF', async () => {
    const htmlPath = path.join(workDir, 'report.html');
    const mdPath = path.join(workDir, 'evil.md');
    const svgPath = path.join(workDir, 'diagram.svg');
    const txtPath = path.join(workDir, 'notes.txt');
    fs.writeFileSync(htmlPath, '<!doctype html><html><head></head><body><h1>OK</h1></body></html>');
    fs.writeFileSync(mdPath, '# Markdown\n<script>alert(1)</script>\n');
    fs.writeFileSync(svgPath, '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    fs.writeFileSync(txtPath, '<script>alert(1)</script>\n');

    const gw = new GatewayServer({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      socketPath,
      requireAuth: false,
      workFileRoots: [workDir],
    });

    try {
      const addr = await gw.start();

      // 1. Non-HTML/non-Markdown files MUST be rejected on /page with 415 (never promoted to text/html)
      for (const unsupported of [svgPath, txtPath]) {
        const res = await fetch(
          `${addr.url}/api/deliverables/${encodeURIComponent(unsupported)}/1/page`,
        );
        assert.equal(res.status, 415, `Expected 415 for unsupported ${unsupported}`);
        assert.ok(
          !(res.headers.get('content-type') ?? '').includes('text/html'),
          'Unsupported files must never be served as text/html',
        );
      }

      // 1b. Markdown deliverables render safely on /page with raw HTML/scripts escaped and tightened CSP
      const mdRes = await fetch(
        `${addr.url}/api/deliverables/${encodeURIComponent(mdPath)}/1/page`,
      );
      assert.equal(mdRes.status, 200);
      assert.ok((mdRes.headers.get('content-type') ?? '').startsWith('text/html'));
      const mdCsp = mdRes.headers.get('content-security-policy') ?? '';
      assert.ok(mdCsp.includes('sandbox allow-scripts'), `Expected sandbox allow-scripts, got: ${mdCsp}`);
      assert.ok(!mdCsp.includes('allow-same-origin'), `Must NOT include allow-same-origin: ${mdCsp}`);
      assert.ok(mdCsp.includes("default-src 'none'"), `Expected default-src 'none': ${mdCsp}`);
      assert.ok(mdCsp.includes("connect-src 'none'"), `Expected connect-src 'none': ${mdCsp}`);
      assert.ok(mdCsp.includes("form-action 'none'"), `Expected form-action 'none': ${mdCsp}`);
      const mdHtml = await mdRes.text();
      assert.ok(!mdHtml.includes('<script>alert(1)</script>'), 'Markdown /page must escape raw <script> tags');
      assert.ok(mdHtml.includes('&lt;script&gt;alert(1)&lt;/script&gt;'), 'Expected HTML-escaped script literal');

      // 2. Legitimate HTML deliverable serves text/html with tightened egress-blocking CSP
      const htmlRes = await fetch(
        `${addr.url}/api/deliverables/${encodeURIComponent(htmlPath)}/1/page`,
      );
      assert.equal(htmlRes.status, 200);
      assert.ok((htmlRes.headers.get('content-type') ?? '').startsWith('text/html'));
      const csp = htmlRes.headers.get('content-security-policy') ?? '';
      assert.ok(csp.includes('sandbox allow-scripts'), `Expected sandbox allow-scripts, got: ${csp}`);
      assert.ok(!csp.includes('allow-same-origin'), `Must NOT include allow-same-origin: ${csp}`);
      assert.ok(csp.includes("default-src 'none'"), `Expected default-src 'none': ${csp}`);
      assert.ok(csp.includes("connect-src 'none'"), `Expected connect-src 'none': ${csp}`);
      assert.ok(csp.includes("form-action 'none'"), `Expected form-action 'none': ${csp}`);
      assert.ok(csp.includes("frame-ancestors 'self'"), `Expected frame-ancestors 'self': ${csp}`);

      // 3. Blind CSRF via text/plain Content-Type is rejected with 415
      const textPlainCsrf = await fetch(`${addr.url}/api/say`, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
        body: JSON.stringify({ text: 'blind csrf payload' }),
      });
      assert.equal(textPlainCsrf.status, 415);

      // 4. Sandboxed iframe Origin: null is rejected with 403 even with application/json
      const nullOriginCsrf = await fetch(`${addr.url}/api/say`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'null',
        },
        body: JSON.stringify({ text: 'opaque origin csrf' }),
      });
      assert.equal(nullOriginCsrf.status, 403);

      // 5. Cross-origin Origin header is rejected with 403
      const crossOriginCsrf = await fetch(`${addr.url}/api/issues`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'https://attacker.example',
        },
        body: JSON.stringify({ title: 'evil issue' }),
      });
      assert.equal(crossOriginCsrf.status, 403);

      // 6. Sec-Fetch-Site: cross-site is rejected with 403
      const crossSiteCsrf = await fetch(`${addr.url}/api/issues`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Sec-Fetch-Site': 'cross-site',
        },
        body: JSON.stringify({ title: 'evil cross-site' }),
      });
      assert.equal(crossSiteCsrf.status, 403);

      // 7. Legitimate same-origin application/json request with workspace epoch succeeds
      const bootRes = await fetch(`${addr.url}/api/bootstrap`);
      assert.equal(bootRes.status, 200);
      const bootJson = (await bootRes.json()) as { dbEpoch: string };
      const sameOriginOk = await fetch(`${addr.url}/api/issues`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: addr.url,
          'Sec-Fetch-Site': 'same-origin',
          'x-leaf-db-epoch': bootJson.dbEpoch,
        },
        body: JSON.stringify({ title: 'legit issue' }),
      });
      assert.equal(sameOriginOk.status, 201);
    } finally {
      await gw.close();
    }
  });

  it('SEC-8: auth.ts adds Secure cookie attribute on HTTPS (x-forwarded-proto / TLS) and compares secrets in constant time', async () => {
    const gw = new GatewayServer({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      socketPath,
      requireAuth: true,
      authPassphrase: 'super-secret-owner-passphrase',
      editorToken: 'short-ed',
      trustProxy: true,
    });

    try {
      const addr = await gw.start();

      // Plain HTTP login -> Set-Cookie omits Secure
      const httpLogin = await fetch(`${addr.url}/api/session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ passphrase: 'super-secret-owner-passphrase' }),
      });
      assert.equal(httpLogin.status, 200);
      const httpCookie = httpLogin.headers.get('set-cookie') ?? '';
      assert.ok(httpCookie.includes('HttpOnly'));
      assert.ok(!httpCookie.includes('Secure'), `Plain HTTP should omit Secure: ${httpCookie}`);

      // HTTPS proxy login (X-Forwarded-Proto: https) -> Set-Cookie includes Secure
      const httpsLogin = await fetch(`${addr.url}/api/session`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Forwarded-Proto': 'https, http',
        },
        body: JSON.stringify({ passphrase: 'super-secret-owner-passphrase' }),
      });
      assert.equal(httpsLogin.status, 200);
      const httpsCookie = httpsLogin.headers.get('set-cookie') ?? '';
      assert.ok(httpsCookie.includes('; Secure'), `HTTPS login must include Secure: ${httpsCookie}`);

      // HTTPS logout -> clearing cookie also includes Secure
      const httpsLogout = await fetch(`${addr.url}/api/session`, {
        method: 'DELETE',
        headers: { 'X-Forwarded-Proto': 'https' },
      });
      assert.equal(httpsLogout.status, 200);
      const logoutCookie = httpsLogout.headers.get('set-cookie') ?? '';
      assert.ok(logoutCookie.includes('; Secure'), `HTTPS logout must include Secure: ${logoutCookie}`);

      // Direct TLS socket (req.socket.encrypted = true) -> Secure attribute set
      const auth = new GatewayAuth(
        loadGatewayConfig({
          requireAuth: true,
          authPassphrase: 'super-secret-owner-passphrase',
          editorToken: 'short-ed',
        }),
      );
      const headers = new Map<string, string>();
      const fakeRes = {
        setHeader: (k: string, v: string) => headers.set(k.toLowerCase(), v),
      } as unknown as ServerResponse;
      const tlsReq = {
        headers: {},
        socket: { encrypted: true },
      } as unknown as IncomingMessage;
      const tlsResult = auth.login({ token: 'short-ed' }, fakeRes, tlsReq);
      assert.equal(tlsResult.ok, true);
      assert.ok(
        (headers.get('set-cookie') ?? '').includes('; Secure'),
        'TLS socket login must set Secure cookie flag',
      );

      // Different-length wrong secrets are rejected cleanly
      const wrongLen = auth.login({ passphrase: 'x' }, fakeRes, tlsReq);
      assert.equal(wrongLen.ok, false);
    } finally {
      await gw.close();
    }
  });

  it('F2: OutboundDispatcher does not head-of-line starve subsequent messages behind 32 poisoned non-retryable rows', async () => {
    const sentTexts: string[] = [];
    const mockAdapter: ImAdapter = {
      displayName: 'Mock',
      channel: 'feishu',
      async start() {},
      async stop() {},
      async send(msg: ImOutboundMessage): Promise<ImDeliveryReceipt> {
        if (msg.text.startsWith('POISON-')) {
          return {
            ok: false, channel: 'feishu', deliveredAt: Date.now(),
            error: {
              code: 'BAD_PAYLOAD',
              message: 'permanent 400 error',
              retryable: false,
            },
          };
        }
        sentTexts.push(msg.text);
        return { ok: true, channel: 'feishu', deliveredAt: Date.now(), externalMessageId: `om_ok_${sentTexts.length}` };
      },
      health() {
        return { channel: 'feishu', status: 'ready' };
      },
    };

    const adapters = new ImAdapterRegistry({ sink: async () => ({ inboxSeq: 0, syncSeq: 0 }) });
    adapters.register(mockAdapter);

    const gw = new GatewayServer({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      socketPath,
      requireAuth: false,
      adapters,
      outbound: { pollMs: 60_000, baseBackoffMs: 1000, maxBackoffMs: 30_000, log: () => {} },
    });

    try {
      const now = Date.now() - 1000;
      // Enqueue 32 poisoned rows across distinct conversations (filling an entire batchSize=32 window;
      // same-conversation rows are intentionally FIFO-blocked per R72 #4)
      for (let i = 1; i <= 32; i += 1) {
        await gw.bridge.postInbox({
          targetActorId: 'user',
          senderId: 'agent1',
          kind: 'message',
          payload: { text: `POISON-${i}`, conversationId: `oc_poison_${i}` },
          deliverAt: now,
        });
      }
      // Enqueue 2 healthy rows AFTER the 32 poisoned rows
      const good1 = await gw.bridge.postInbox({
        targetActorId: 'user',
        senderId: 'agent1',
        kind: 'message',
        payload: { text: 'HEALTHY-33', conversationId: 'oc_chat' },
        deliverAt: now,
      });
      const good2 = await gw.bridge.postInbox({
        targetActorId: 'user',
        senderId: 'agent1',
        kind: 'message',
        payload: { text: 'HEALTHY-34', conversationId: 'oc_chat' },
        deliverAt: now,
      });

      const dispatcher = new OutboundDispatcher({
        store: gw.store,
        bridge: gw.bridge,
        adapters,
        channel: 'feishu',
        defaultChatId: 'oc_chat',
        batchSize: 32,
        baseBackoffMs: 1000,
        maxBackoffMs: 30_000,
        log: () => {},
      });

      const delivered = await dispatcher.pollOnce();
      assert.equal(delivered, 2, 'Healthy rows after 32 poisoned rows must be delivered without starvation');
      assert.deepEqual(sentTexts, ['HEALTHY-33', 'HEALTHY-34']);

      // Confirm healthy rows were drained while poisoned rows remain undrained
      const drainedGood = kernelDb.raw
        .prepare(`SELECT COUNT(*) AS cnt FROM inbox WHERE seq IN (?, ?) AND drained_at IS NOT NULL`)
        .get(good1.inboxSeq, good2.inboxSeq) as { cnt: number };
      assert.equal(Number(drainedGood.cnt), 2);
    } finally {
      await gw.close();
    }
  });

  it('F9 & F10: queryDeliverableOrigin & IssuesStore reflect authoritative deliverables and same-ms issue writes immediately', () => {
    const t = 1_700_000_000_000;
    kernelDb.inTransaction(() => {
      kernelDb.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
           VALUES ('root', 'root', 'root', NULL, NULL, 'idle', 'gemini-4-neon', '.', -1, 0, ?)`,
        )
        .run(t);

      const insIssue = kernelDb.raw.prepare(
        `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, parent_id, created_at, updated_at, meta)
         VALUES (?, ?, ?, ?, 'todo', 1, 'root', NULL, ?, ?, '{}')`,
      );
      insIssue.run('I1', 1, 'Title v1', 'Initial body', t, t);
      kernelDb.appendSyncAction('issue', 'I1', 'upsert', { id: 'I1' }, t);
      insIssue.run('I2', 2, 'Unchanged Issue', 'Static body', t, t);
      kernelDb.appendSyncAction('issue', 'I2', 'upsert', { id: 'I2' }, t);
    });

    const ro = new GatewayRoStore({ dbPath, tracesDir });
    try {
      // Cold check
      assert.equal(ro.getDeliverableOrigin('mac:~/deliver/upsert-report.md').origin, undefined);

      const insDeliv = kernelDb.raw.prepare(
        `INSERT OR REPLACE INTO deliverables (source_kind, source_id, file_n, file_path, file_name, file_format, file_role, message_id, from_actor, at, from_feed, title, removed_from_source)
         VALUES (?, ?, 0, ?, ?, 'md', 'link', ?, 'root', ?, 0, ?, 0)`,
      );

      // F9: Authoritative deliverable upsert is immediately visible with zero stale mirror cache
      kernelDb.inTransaction(() => {
        insDeliv.run('hist', 'note1', '~/deliver/upsert-report.md', 'upsert-report.md', 'note1', t, 'Final');
      });

      assert.ok(
        ro.getDeliverableOrigin('mac:~/deliver/upsert-report.md').origin,
        'F9: authoritative deliverable upsert must be immediately visible',
      );

      // F10a: Same-millisecond deliverable write
      kernelDb.inTransaction(() => {
        insDeliv.run('mem', 'memB', '~/deliver/same-ms-mem.md', 'same-ms-mem.md', 'memB', t, 'Topic B');
      });

      assert.ok(
        ro.getDeliverableOrigin('mac:~/deliver/same-ms-mem.md').origin,
        'F10a: same-ms authoritative deliverable insert must be immediately visible',
      );

      // F10b: Same-millisecond issue.update on I1 (same updated_at = t, updating title + body + meta)
      kernelDb.inTransaction(() => {
        kernelDb.raw
          .prepare(
            `UPDATE issues SET title = ?, body = ?, meta = ?, updated_at = ? WHERE id = 'I1'`,
          )
          .run(
            'Title v2 same-ms',
            'Updated body [[~/deliver/same-ms-issue.md]]',
            JSON.stringify({ need: 'review' }),
            t,
          );
        insDeliv.run('issue', 'I1', '~/deliver/same-ms-issue.md', 'same-ms-issue.md', 'body:I1', t, 'Title v2 same-ms');
        kernelDb.appendSyncAction('issue', 'I1', 'upsert', { id: 'I1' }, t);
      });

      assert.ok(
        ro.getDeliverableOrigin('mac:~/deliver/same-ms-issue.md').origin,
        'F10b: same-ms issue deliverable must be immediately visible',
      );
      const listed = ro.listIssues({ state: 'open' }).issues as Array<Record<string, unknown>>;
      const i1 = listed.find((x) => x.id === 'I1');
      assert.equal(i1?.title, 'Title v2 same-ms', 'F10b: listIssues must refresh title on same-ms update');
      assert.equal(
        (i1?.meta as Record<string, unknown> | undefined)?.need,
        'review',
        'F10b: listIssues must refresh meta on same-ms update',
      );
    } finally {
      ro.close();
    }
  });

  it('issues __Host-leaf_session on HTTPS and leaf_session on HTTP localhost, resists cookie tossing, clears both on logout, blocks same-site CSRF without Origin, and logs sanitized throttled 401/403 events', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-cookie-csrf-audit-'));
    const dbPath = path.join(dir, 'state.db');
    const sockPath = path.join(dir, 'kernel.sock');
    const kdb = openKernelDb(dbPath);
    const kernel = new KernelServer(kdb, {
      socketPath: sockPath,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
      idleSweepIntervalMs: 0,
      disableTimers: true,
    });
    await kernel.start();

    let fakeNow = 1_770_000_000_000;
    const authLogs: Array<Record<string, unknown>> = [];
    const gw = await startGateway({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      socketPath: sockPath,
      settingsPath: path.join(dir, 'settings.json'),
      consoleDistDir: null,
      requireAuth: true,
      authPassphrase: 'owner-secret-passphrase',
      editorToken: 'editor-secret-token',
      trustProxy: 'loopback',
      autoDiscoverPlugins: false,
      now: () => fakeNow,
      authLog: (entry) => authLogs.push(entry),
    });

    try {
      const base = gw.address().url;

      // 1. Plain HTTP loopback login -> leaf_session (NO __Host-, NO Secure)
      const httpLogin = await fetch(`${base}/api/session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ passphrase: 'owner-secret-passphrase' }),
      });
      assert.equal(httpLogin.status, 200);
      const httpSetCookie = httpLogin.headers.get('set-cookie') ?? '';
      assert.match(httpSetCookie, /^leaf_session=/);
      assert.ok(!httpSetCookie.includes('__Host-'), `HTTP login must not emit __Host- prefix: ${httpSetCookie}`);
      assert.ok(!httpSetCookie.includes('Secure'), `HTTP login must not emit Secure: ${httpSetCookie}`);
      const httpPair = httpSetCookie.split(';')[0]!;
      const httpCheck = await fetch(`${base}/api/session`, { headers: { Cookie: httpPair } });
      assert.equal(((await httpCheck.json()) as { role: string }).role, 'owner');

      // 2. HTTPS reverse-proxy login -> __Host-leaf_session with Path=/, HttpOnly, SameSite=Lax, Secure, no Domain
      const httpsLogin = await fetch(`${base}/api/session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-Proto': 'https' },
        body: JSON.stringify({ passphrase: 'owner-secret-passphrase' }),
      });
      assert.equal(httpsLogin.status, 200);
      const httpsSetCookie = httpsLogin.headers.get('set-cookie') ?? '';
      assert.match(httpsSetCookie, /^__Host-leaf_session=/);
      assert.ok(httpsSetCookie.includes('Path=/'));
      assert.ok(httpsSetCookie.includes('HttpOnly'));
      assert.ok(httpsSetCookie.includes('; Secure'));
      assert.ok(!/;\s*Domain=/i.test(httpsSetCookie));
      const hostPair = httpsSetCookie.split(';')[0]!;

      const editorLogin = await fetch(`${base}/api/session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: 'editor-secret-token' }),
      });
      assert.equal(editorLogin.status, 200);
      const editorPair = (editorLogin.headers.get('set-cookie') ?? '').split(';')[0]!;

      // 3. Cookie tossing defense:
      // (a) valid __Host-leaf_session beats tossed invalid or lower-priv editor leaf_session
      const tossedHostWins = await fetch(`${base}/api/session`, {
        headers: { 'X-Forwarded-Proto': 'https', Cookie: `${editorPair}; ${hostPair}; leaf_session=bogus-tossed` },
      });
      assert.equal(((await tossedHostWins.json()) as { role: string }).role, 'owner');

      // (b) duplicate legacy leaf_session with trailing polluted value still validates the genuine candidate
      const tossedLegacyDup = await fetch(`${base}/api/session`, {
        headers: { Cookie: `${httpPair}; leaf_session=bogus-tossed-last` },
      });
      assert.equal(((await tossedLegacyDup.json()) as { role: string }).role, 'owner');

      // (c) legacy leaf_session remains accepted during HTTPS migration
      const legacyOnHttps = await fetch(`${base}/api/session`, {
        headers: { 'X-Forwarded-Proto': 'https', Cookie: httpPair },
      });
      assert.equal(((await legacyOnHttps.json()) as { role: string }).role, 'owner');

      // 4. Logout clears BOTH __Host-leaf_session and leaf_session and revokes all sent cookie tokens
      const logoutRes = await fetch(`${base}/api/session`, {
        method: 'DELETE',
        headers: { 'X-Forwarded-Proto': 'https', Cookie: `${hostPair}; ${httpPair}` },
      });
      assert.equal(logoutRes.status, 200);
      const clearHeaders = logoutRes.headers.getSetCookie();
      assert.ok(clearHeaders.some((c) => c.startsWith('__Host-leaf_session=;') && c.includes('Max-Age=0') && c.includes('; Secure')));
      assert.ok(clearHeaders.some((c) => c.startsWith('leaf_session=;') && c.includes('Max-Age=0') && c.includes('; Secure')));
      const afterLogout = await fetch(`${base}/api/session`, {
        headers: { 'X-Forwarded-Proto': 'https', Cookie: hostPair },
      });
      assert.equal(((await afterLogout.json()) as { signedIn: boolean }).signedIn, false);

      // 5. CSRF: Sec-Fetch-Site: same-site without Origin is rejected with 403
      assert.throws(
        () =>
          assertOriginCsrfHeaders({
            headers: { host: 'app.example.test', 'sec-fetch-site': 'same-site' },
            socket: { remoteAddress: '127.0.0.1' },
          } as unknown as IncomingMessage),
        (err: unknown) => (err as { status?: number; code?: string })?.status === 403 && (err as { code?: string })?.code === 'CSRF_ORIGIN_DENIED',
      );
      // With valid matching Origin, same-site passes Origin check
      assert.doesNotThrow(() =>
        assertOriginCsrfHeaders({
          headers: { host: '127.0.0.1:3000', origin: 'http://127.0.0.1:3000', 'sec-fetch-site': 'same-site' },
          socket: { remoteAddress: '127.0.0.1' },
        } as unknown as IncomingMessage),
      );

      // 6. Sanitized, flood-throttled 401/403 structured auth rejection log (zero secret plaintext)
      authLogs.length = 0;
      const secretMarker = 'super-secret-never-log-999';
      for (let i = 0; i < 4; i += 1) {
        const denied = await fetch(`${base}/api/settings`, {
          headers: {
            Authorization: `Bearer ${secretMarker}`,
            Cookie: `leaf_session=${secretMarker}`,
          },
        });
        assert.equal(denied.status, 401);
      }
      assert.equal(authLogs.length, 1, 'identical 401s within 10s throttle window must emit once');
      const serialized = JSON.stringify(authLogs[0]);
      assert.ok(!serialized.includes(secretMarker), 'auth rejection log must never leak token or cookie');
      assert.equal(authLogs[0]!.event, 'gateway.auth.rejected');
      assert.equal(authLogs[0]!.status, 401);
      assert.equal(authLogs[0]!.authScheme, 'Bearer');
      assert.equal(authLogs[0]!.hasCookie, true);

      // After throttle window passes, next 401 logs with suppressed count = 3
      fakeNow += 11_000;
      const deniedAfter = await fetch(`${base}/api/settings`, {
        headers: { Authorization: `Bearer ${secretMarker}` },
      });
      assert.equal(deniedAfter.status, 401);
      assert.equal(authLogs.length, 2);
      assert.equal(authLogs[1]!.suppressed, 3);
    } finally {
      await gw.close();
      await kernel.close();
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('checkDesktopUpdate enforces SSRF guardrails while allowing safe cross-origin HTTPS CDN redirects', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-update-ssrf-'));
    const dbPath = path.join(dir, 'state.db');
    const kdb = openKernelDb(dbPath);
    const ro = new GatewayRoStore({ dbPath });
    try {
      const mkCtx = (env: NodeJS.ProcessEnv, fetchImpl: typeof fetch) =>
        ({
          config: loadGatewayConfig({ stateDbPath: dbPath, buildId: '0.1.0' }),
          env,
          store: ro,
          fetchImpl,
          startedAt: Date.now(),
          settingsOverlay: new Map(),
          activeSseCloseFns: new Set(),
        }) as unknown as Parameters<typeof checkDesktopUpdate>[0];

      // 1. Metadata / loopback feed URLs fail closed before calling fetchImpl
      let fetchedBlocked = false;
      for (const badUrl of ['http://169.254.169.254/latest.json', 'http://127.0.0.1:8080/latest.json', 'http://10.0.0.5/latest.json']) {
        const res = await checkDesktopUpdate(
          mkCtx({ LEAF_UPDATE_FEED_URL: badUrl }, async () => {
            fetchedBlocked = true;
            return new Response('{}');
          }),
          { force: true },
        );
        assert.equal(res.status, 'error', `should reject ${badUrl}`);
      }
      assert.equal(fetchedBlocked, false);

      // 2. Malicious 302 redirect from update feed to metadata IP is blocked as error (not offline)
      const redirectBlocked = await checkDesktopUpdate(
        mkCtx({ LEAF_UPDATE_FEED_URL: 'https://updates.example.test/latest.json' }, async () =>
          new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/latest/meta-data' } }),
        ),
        { force: true },
      );
      assert.equal(redirectBlocked.status, 'error');

      // 3. Legitimate GitHub Releases HTTPS 302 -> objects.githubusercontent.com succeeds and strips Authorization token
      const seenAuthByHost = new Map<string, string | null>();
      const fakeGhToken = 'tok_' + 'update_redirect_check';
      const okRedirect = await checkDesktopUpdate(
        mkCtx(
          {
            LEAF_UPDATE_FEED_URL: 'https://github.com/jailbreak07/leaf-agent/releases/latest/download/latest.json',
            LEAF_GITHUB_UPDATE_TOKEN: fakeGhToken,
          },
          async (input, init) => {
            const u = new URL(String(input));
            seenAuthByHost.set(u.hostname, new Headers(init?.headers).get('authorization'));
            if (u.hostname === 'github.com') {
              return new Response(null, {
                status: 302,
                headers: { location: 'https://objects.githubusercontent.com/releases/latest.json' },
              });
            }
            return Response.json({
              version: '9.9.9',
              platforms: {
                'darwin-aarch64': {
                  url: 'https://github.com/jailbreak07/leaf-agent/releases/download/v9.9.9/Leaf-Agent.dmg',
                  sha256: 'a'.repeat(64),
                },
              },
            });
          },
        ),
        { force: true, platform: 'darwin', arch: 'arm64' },
      );
      assert.equal(okRedirect.status, 'update_available');
      assert.equal(seenAuthByHost.get('github.com'), `Bearer ${fakeGhToken}`);
      assert.equal(seenAuthByHost.get('objects.githubusercontent.com'), null, 'CDN redirect must strip GitHub token');
    } finally {
      ro.close();
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

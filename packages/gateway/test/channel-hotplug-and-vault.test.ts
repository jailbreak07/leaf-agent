import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  classifyGatewayRoute,
  isSensitiveFilePath,
  PrivateFileError,
} from '../../platform/src/index.ts';
import {
  ChannelVaultStore,
  GatewayServer,
  type BuiltinChannelPlugin,
  type ImAdapter,
} from '../src/index.ts';
import { startGatewayStack } from './helpers/stack.ts';
import { makeTmpDir } from './helpers/tmp.ts';

const tmpDirs: string[] = [];
function trackTmp(prefix: string): string {
  const dir = makeTmpDir(prefix);
  tmpDirs.push(dir);
  return dir;
}

function makeFakeSecret(tag: string): string {
  return ['sec', 'ret', 'val', tag].join('_');
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function createMockFeishuFetch(opts: {
  validAppId?: string;
  validAppSecret?: string;
  appName?: string;
  botOpenId?: string;
  failTokenStatus?: number;
  failTokenCode?: number;
} = {}): {
  fetchImpl: typeof fetch;
  calls: Array<{ url: string; method: string; body?: unknown }>;
} {
  const calls: Array<{ url: string; method: string; body?: unknown }> = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    let body: unknown;
    if (typeof init?.body === 'string' && init.body.trim()) {
      try { body = JSON.parse(init.body); } catch { body = init.body; }
    }
    calls.push({ url, method, body });

    if (url.includes('/auth/v3/tenant_access_token/internal')) {
      const rec = (body ?? {}) as { app_id?: string; app_secret?: string };
      if (opts.failTokenStatus && opts.failTokenStatus >= 400) {
        return jsonResponse({ code: opts.failTokenCode ?? 10003, msg: 'invalid app credentials' }, opts.failTokenStatus);
      }
      if (
        (opts.validAppId && rec.app_id !== opts.validAppId) ||
        (opts.validAppSecret && rec.app_secret !== opts.validAppSecret)
      ) {
        return jsonResponse({ code: 10014, msg: 'app secret mismatch' }, 400);
      }
      return jsonResponse({ code: 0, tenant_access_token: 'tenant_tok_ok', expire: 7200 });
    }
    if (url.includes('/bot/v3/info')) {
      return jsonResponse({
        code: 0,
        bot: {
          app_name: opts.appName ?? 'Test Assistant Bot',
          open_id: opts.botOpenId ?? 'ou_bot_mock_01',
        },
      });
    }
    if (url.endsWith('/callback/ws/endpoint')) {
      return jsonResponse({
        code: 0,
        data: {
          URL: 'wss://socket.invalid/ws?service_id=10001&ticket=mock',
          ClientConfig: { PingInterval: 120, ReconnectInterval: 60, ReconnectNonce: 0, ReconnectCount: 0 },
        },
      });
    }
    return jsonResponse({ code: 0, data: {} });
  };
  return { fetchImpl, calls };
}

class StubWebSocket {
  readonly url: string;
  binaryType?: string;
  onopen?: () => void;
  onmessage?: (event: { data: ArrayBuffer }) => void;
  onclose?: () => void;
  onerror?: () => void;
  constructor(url: string) {
    this.url = url;
    queueMicrotask(() => this.onopen?.());
  }
  send(): void {}
  close(): void {
    queueMicrotask(() => this.onclose?.());
  }
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('ChannelVaultStore security & permissions', () => {
  it('writes 0o600 channels.json inside 0o700 vault/ and rejects insecure modes & symlinks', (t) => {
    const dir = trackTmp('leaf-ch-vault-');
    const filePath = path.join(dir, 'vault', 'channels.json');
    const store = new ChannelVaultStore(filePath);

    assert.equal(store.exists(), false);
    assert.deepEqual(store.read(), { version: 1, channels: {} });
    assert.equal(isSensitiveFilePath(filePath).blocked, true, 'vault/channels.json must be blocked by security policy');

    const secret = makeFakeSecret('alpha');
    store.upsertChannel('feishu', { appId: 'cli_vault_1', appSecret: secret, inboundMode: 'ws' }, { nowMs: 1234 });
    assert.equal(store.exists(), true);

    const loaded = store.read();
    assert.equal(loaded.version, 1);
    assert.equal(loaded.channels.feishu?.enabled, true);
    assert.equal(loaded.channels.feishu?.config.appId, 'cli_vault_1');
    assert.equal(loaded.channels.feishu?.config.appSecret, secret);
    assert.equal(loaded.channels.feishu?.updatedAt, 1234);

    if (process.platform !== 'win32') {
      const dirMode = fs.lstatSync(path.dirname(filePath)).mode & 0o777;
      const fileMode = fs.lstatSync(filePath).mode & 0o777;
      assert.equal(dirMode, 0o700, 'vault directory must be 0o700');
      assert.equal(fileMode, 0o600, 'channels.json must be 0o600');

      fs.chmodSync(filePath, 0o644);
      assert.throws(
        () => store.read(),
        (err: unknown) => err instanceof PrivateFileError && err.code === 'INSECURE_MODE',
      );
      fs.chmodSync(filePath, 0o600);

      const symDir = trackTmp('leaf-ch-vault-sym-');
      const target = path.join(symDir, 'real.json');
      fs.writeFileSync(target, '{}', { mode: 0o600 });
      fs.mkdirSync(path.join(symDir, 'vault'), { mode: 0o700 });
      const linkPath = path.join(symDir, 'vault', 'channels.json');
      fs.symlinkSync(target, linkPath);
      const symStore = new ChannelVaultStore(linkPath);
      assert.throws(
        () => symStore.read(),
        (err: unknown) => err instanceof PrivateFileError && err.code === 'SYMLINK',
      );
    } else {
      t.skip('[PLATFORM_ONLY] POSIX permission/symlink checks');
    }

    assert.equal(store.deleteChannel('feishu'), true);
    assert.deepEqual(store.read(), { version: 1, channels: {} });
  });

  it('classifies /api/settings/channels routes in observability-http', () => {
    assert.deepEqual(classifyGatewayRoute('/api/settings/channels'), {
      route: '/api/settings/channels',
      isApi: true,
    });
    assert.deepEqual(classifyGatewayRoute('/api/settings/channels/feishu'), {
      route: '/api/settings/channels/:channel',
      isApi: true,
    });
  });
});

describe('Gateway channel-agnostic hot-plug API & lifecycle', () => {
  it('enforces Owner auth & CSRF, hot-mounts into 0o600 vault, exposes pairing only on settings route, persists across restart, and restores Console-only draining on DELETE', async () => {
    const prevWs = globalThis.WebSocket;
    globalThis.WebSocket = StubWebSocket as unknown as typeof WebSocket;

    const secret1 = makeFakeSecret('one');
    const secret2 = makeFakeSecret('two');
    const mock = createMockFeishuFetch({
      validAppId: 'cli_hotplug_01',
      validAppSecret: secret1,
      appName: 'Leaf Workspace Bot',
      botOpenId: 'ou_bot_hotplug_01',
    });

    const dir = trackTmp('leaf-gw-ch-hotplug-');
    const stack = await startGatewayStack({
      dir,
      gatewayOptions: {
        requireAuth: true,
        authPassphrase: 'owner-passphrase-for-test',
        editorToken: 'editor-token-for-test',
        fetchImpl: mock.fetchImpl,
        env: { LEAF_MANAGED_RUNTIME: '1' },
        outbound: { pollMs: 60_000 },
      },
    });

    try {
      // 1. Unauthenticated & non-owner requests must be rejected.
      const unauthRes = await fetch(`${stack.baseUrl}/api/settings/channels`);
      assert.equal(unauthRes.status, 401);

      const editorRes = await fetch(`${stack.baseUrl}/api/settings/channels`, {
        headers: { Authorization: 'Bearer editor-token-for-test' },
      });
      assert.equal(editorRes.status, 403);

      // Login as Owner.
      const loginRes = await fetch(`${stack.baseUrl}/api/session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ passphrase: 'owner-passphrase-for-test' }),
      });
      assert.equal(loginRes.status, 200);
      const cookie = loginRes.headers.get('set-cookie')!.split(';')[0]!;
      const ownerHeaders = {
        Cookie: cookie,
        Origin: stack.baseUrl,
        'Content-Type': 'application/json',
      };

      // Confirm managedRuntime blocks provider-keys but allows channels.
      const pkRes = await fetch(`${stack.baseUrl}/api/settings/provider-keys`, {
        method: 'POST',
        headers: ownerHeaders,
        body: JSON.stringify({ provider: 'openai', apiKey: makeFakeSecret('pk') }),
      });
      assert.equal(pkRes.status, 403);

      // 2. GET /api/settings/channels lists built-in Feishu descriptor cleanly when unconfigured.
      const list0Res = await fetch(`${stack.baseUrl}/api/settings/channels`, {
        headers: { Cookie: cookie },
      });
      assert.equal(list0Res.status, 200);
      const list0 = (await list0Res.json()) as { ok: boolean; channels: Array<Record<string, any>> };
      assert.equal(list0.ok, true);
      const feishu0 = list0.channels.find((c) => c.id === 'feishu');
      assert.ok(feishu0, 'expected built-in feishu channel descriptor');
      assert.equal(feishu0.enabled, false);
      assert.equal(feishu0.mounted, false);
      assert.equal(feishu0.source, 'none');
      assert.equal(feishu0.capabilities.selfServiceConfig, true);
      assert.equal(feishu0.capabilities.defaultSelfServiceInboundMode, 'ws');

      // 3. Cross-origin CSRF on PUT must be denied.
      const csrfRes = await fetch(`${stack.baseUrl}/api/settings/channels/feishu`, {
        method: 'PUT',
        headers: { Cookie: cookie, Origin: 'https://evil.example', 'Content-Type': 'application/json' },
        body: JSON.stringify({ appId: 'cli_hotplug_01', appSecret: secret1 }),
      });
      assert.equal(csrfRes.status, 403);

      // 4. Pre-flight credential failure must fail fast WITHOUT writing vault or mounting.
      const badCredsRes = await fetch(`${stack.baseUrl}/api/settings/channels/feishu`, {
        method: 'PUT',
        headers: ownerHeaders,
        body: JSON.stringify({ appId: 'cli_hotplug_01', appSecret: secret2 }),
      });
      assert.equal(badCredsRes.status, 400);
      const badCredsText = await badCredsRes.text();
      assert.equal(badCredsText.includes(secret2), false, 'error response must never echo appSecret');
      assert.equal(stack.gateway.channelVault.exists(), false, 'failed pre-flight must not write vault');
      assert.equal(stack.gateway.adapters.get('feishu'), undefined);

      // 5. Valid PUT hot-mounts adapter with default inboundMode: 'ws', persists to 0o600 vault, and exposes pairing ONLY on settings API.
      const putRes = await fetch(`${stack.baseUrl}/api/settings/channels/feishu`, {
        method: 'PUT',
        headers: ownerHeaders,
        body: JSON.stringify({ appId: 'cli_hotplug_01', appSecret: secret1 }),
      });
      assert.equal(putRes.status, 200);
      const putBodyText = await putRes.text();
      assert.equal(putBodyText.includes(secret1), false, 'PUT response must never expose appSecret');
      const putBody = JSON.parse(putBodyText) as { ok: boolean; channel: Record<string, any>; meta?: Record<string, any> };
      assert.equal(putBody.ok, true);
      assert.equal(putBody.channel.enabled, true);
      assert.equal(putBody.channel.mounted, true);
      assert.equal(putBody.channel.source, 'vault');
      assert.equal(putBody.channel.config.appId, 'cli_hotplug_01');
      assert.equal(putBody.channel.config.hasAppSecret, true);
      assert.equal(putBody.channel.config.inboundMode, 'ws');
      assert.equal(putBody.channel.config.appSecret, undefined);
      assert.equal(putBody.meta?.appName, 'Leaf Workspace Bot');
      assert.equal(putBody.meta?.botOpenId, 'ou_bot_hotplug_01');
      assert.equal(putBody.channel.pairing?.required, true);
      assert.equal(putBody.channel.pairing?.paired, false);
      assert.match(String(putBody.channel.pairing?.command ?? ''), /^\/pair [0-9a-f]{32}$/);

      // /healthz must NEVER expose pairing command or appSecret!
      const healthzRes = await fetch(`${stack.baseUrl}/healthz`, { headers: { Cookie: cookie } });
      assert.equal(healthzRes.status, 200);
      const healthzText = await healthzRes.text();
      assert.equal(healthzText.includes(putBody.channel.pairing.command), false, '/healthz must never leak pairing command');
      assert.equal(healthzText.includes(secret1), false, '/healthz must never leak appSecret');

      // Verify vault/channels.json was created on disk and excluded from nodeTurnDispatcher workspace sync.
      const vaultFile = path.join(dir, 'vault', 'channels.json');
      assert.equal(fs.existsSync(vaultFile), true);
      const vaultRaw = JSON.parse(fs.readFileSync(vaultFile, 'utf8'));
      assert.equal(vaultRaw.channels.feishu.config.inboundMode, 'ws');
      assert.equal(fs.existsSync(stack.settingsPath), false, 'appSecret must never be written to settings.json');

      // 6. Seed an undrained Console-seen user inbox row while Feishu adapter is mounted (and waiting for pairing),
      // so OutboundDispatcher sets hadAdapter = true and holds retryStates.
      const now = Date.now();
      const post = stack.db.raw.prepare(`INSERT INTO inbox
        (target_actor_id,sender_id,kind,ref_id,payload,created_at,deliver_at,console_seen_at,delivered_at)
        VALUES ('user','agent1','message','I1','{"text":"hello"}',?,?,?,?)`);
      const seq1 = Number(post.run(now, now, now, now).lastInsertRowid);
      await stack.gateway.outbound.pollOnce();
      const stillPendingWhileMounted = stack.db.raw
        .prepare('SELECT seq FROM inbox WHERE seq = ? AND drained_at IS NULL')
        .get(seq1);
      assert.ok(stillPendingWhileMounted, 'row stays undrained while Feishu adapter is mounted and unpaired');

      // 7. Restart Gateway against the same dataDir -> automatically loads vault/channels.json!
      await stack.gateway.close();
      const restarted = new GatewayServer({
        host: '127.0.0.1',
        port: 0,
        stateDbPath: stack.dbPath,
        tracesDir: stack.tracesDir,
        uploadsDir: stack.uploadsDir,
        settingsPath: stack.settingsPath,
        socketPath: stack.socketPath,
        consoleDistDir: null,
        requireAuth: false,
        autoDiscoverPlugins: false,
        fetchImpl: mock.fetchImpl,
        outbound: { pollMs: 60_000 },
      });
      try {
        const addr2 = await restarted.start();
        assert.ok(restarted.adapters.get('feishu'), 'restarted gateway must auto-load vault/channels.json');
        const listAfterRestart = await (await fetch(`${addr2.url}/api/settings/channels`)).json() as {
          channels: Array<Record<string, any>>;
        };
        const restartedFeishu = listAfterRestart.channels.find((c) => c.id === 'feishu');
        assert.equal(restartedFeishu?.mounted, true);
        assert.equal(restartedFeishu?.source, 'vault');
        assert.equal(restartedFeishu?.pairing?.command, putBody.channel.pairing.command);

        // 8. DELETE /api/settings/channels/feishu unbinds adapter, removes vault credentials,
        // resets OutboundDispatcher.hadAdapter = false & clears retryStates, and resumes Console-only draining!
        const delRes = await fetch(`${addr2.url}/api/settings/channels/feishu`, {
          method: 'DELETE',
          headers: { Origin: addr2.url },
        });
        assert.equal(delRes.status, 200);
        const delBody = (await delRes.json()) as { ok: boolean; channel: Record<string, any> };
        assert.equal(delBody.ok, true);
        assert.equal(delBody.channel.enabled, false);
        assert.equal(delBody.channel.mounted, false);
        assert.equal(restarted.adapters.get('feishu'), undefined);
        assert.equal(restarted.channelVault.getChannel('feishu'), null);

        // Console-only draining must now drain the seen row immediately (onChannelUnregistered wakes outbound)!
        const deadline = Date.now() + 3_000;
        let drainedAt: number | null = null;
        while (Date.now() < deadline) {
          await restarted.outbound.pollOnce();
          const row = stack.db.raw
            .prepare('SELECT drained_at FROM inbox WHERE seq = ?')
            .get(seq1) as { drained_at: number | null };
          drainedAt = row.drained_at;
          if (drainedAt !== null) break;
          await new Promise((r) => setTimeout(r, 20));
        }
        assert.ok(drainedAt !== null, 'Console-only draining must resume after channel unbind');
      } finally {
        await restarted.close();
      }
    } finally {
      globalThis.WebSocket = prevWs;
      await stack.cleanup();
    }
  });

  it('serializes concurrent PUT/DELETE hot-mounts and preserves existing adapter on failed reconfiguration', async () => {
    const lifecycleEvents: string[] = [];
    let nextGeneration = 0;

    const customPlugin: BuiltinChannelPlugin<{ token?: string; mode?: string }> = {
      manifest: {
        id: 'mockim',
        version: '1.0.0',
        name: 'Mock IM',
        kind: 'channel',
        configFields: [
          { key: 'accountId', label: 'Account', kind: 'text', required: true },
          { key: 'token', label: 'Token', kind: 'secret', required: true },
        ],
        capabilities: {
          selfServiceConfig: true,
          deviceSetup: false,
          defaultSelfServiceInboundMode: 'ws',
        },
      },
      async validateConfig(cfg) {
        if (cfg.token === 'bad') {
          return { ok: false, status: 400, code: 'BAD_TOKEN', error: 'Invalid token' };
        }
        return { ok: true, normalizedConfig: { ...cfg } };
      },
      redactConfig(cfg) {
        return {
          configured: Boolean(cfg?.accountId && cfg?.token),
          fields: {
            ...(cfg?.accountId ? { accountId: cfg.accountId } : {}),
            hasToken: Boolean(cfg?.token),
            inboundMode: cfg?.inboundMode ?? 'ws',
          },
        };
      },
      setup(ctx) {
        const gen = ++nextGeneration;
        const adapter: ImAdapter = {
          channel: 'mockim',
          displayName: 'Mock IM',
          async start() {
            lifecycleEvents.push(`start:${gen}:begin`);
            await new Promise((r) => setTimeout(r, 25));
            lifecycleEvents.push(`start:${gen}:end`);
          },
          async stop() {
            lifecycleEvents.push(`stop:${gen}:begin`);
            await new Promise((r) => setTimeout(r, 25));
            lifecycleEvents.push(`stop:${gen}:end`);
          },
          async send() {
            return { ok: true, channel: 'mockim', deliveredAt: Date.now() };
          },
          setLiveWakeupActive(active: boolean) {
            lifecycleEvents.push(`live:${gen}:${active}`);
          },
          health() {
            return { channel: 'mockim', status: 'ready', detail: `gen-${gen}` };
          },
        };
        ctx.registerChannel(adapter);
      },
    };

    const stack = await startGatewayStack({
      gatewayOptions: {
        requireAuth: false,
        plugins: [customPlugin],
      },
    });
    try {
      // Trigger two overlapping PUTs -> second must strictly wait for first stop+start to complete.
      const p1 = fetch(`${stack.baseUrl}/api/settings/channels/mockim`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Origin: stack.baseUrl },
        body: JSON.stringify({ accountId: 'acct-1', token: makeFakeSecret('t1') }),
      });
      const p2 = fetch(`${stack.baseUrl}/api/settings/channels/mockim`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Origin: stack.baseUrl },
        body: JSON.stringify({ accountId: 'acct-1', token: makeFakeSecret('t2') }),
      });
      const [r1, r2] = await Promise.all([p1, p2]);
      assert.equal(r1.status, 200);
      assert.equal(r2.status, 200);

      // Verify strict serialization: stop(1) -> start(2) -> stop(2) -> start(3), never interleaved!
      const start2End = lifecycleEvents.indexOf('start:2:end');
      const stop2Begin = lifecycleEvents.indexOf('stop:2:begin');
      const stop2End = lifecycleEvents.indexOf('stop:2:end');
      const start3Begin = lifecycleEvents.indexOf('start:3:begin');
      assert.ok(start2End >= 0 && stop2Begin > start2End, `expected start:2 to finish before stop:2 (${lifecycleEvents.join(',')})`);
      assert.ok(stop2End >= 0 && start3Begin > stop2End, `expected stop:2 to finish before start:3 (${lifecycleEvents.join(',')})`);

      // Failed PUT must leave generation 3 mounted and untouched.
      const badRes = await fetch(`${stack.baseUrl}/api/settings/channels/mockim`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Origin: stack.baseUrl },
        body: JSON.stringify({ accountId: 'acct-1', token: 'bad' }),
      });
      assert.equal(badRes.status, 400);
      assert.equal(stack.gateway.adapters.get('mockim')?.health().detail, 'gen-3');

      // Updating non-secret field while omitting secret preserves stored secret for same accountId.
      const partialRes = await fetch(`${stack.baseUrl}/api/settings/channels/mockim`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Origin: stack.baseUrl },
        body: JSON.stringify({ accountId: 'acct-1', inboundMode: 'ws' }),
      });
      assert.equal(partialRes.status, 200);
      const saved = stack.gateway.channelVault.getChannel('mockim');
      assert.equal(saved?.config.token, makeFakeSecret('t2'));
    } finally {
      await stack.cleanup();
    }
  });

  it('writes disabled marker on DELETE when channel env triggers exist so restart does not auto-reconnect', async () => {
    const prevWs = globalThis.WebSocket;
    globalThis.WebSocket = StubWebSocket as unknown as typeof WebSocket;

    const envSecret = makeFakeSecret('env1');
    const mock = createMockFeishuFetch({ validAppId: 'cli_env_01', validAppSecret: envSecret });
    const dir = trackTmp('leaf-gw-ch-env-');
    const env: NodeJS.ProcessEnv = {
      LEAF_FEISHU_APP_ID: 'cli_env_01',
      LEAF_FEISHU_APP_SECRET: envSecret,
      LEAF_FEISHU_INBOUND_MODE: 'ws',
    };

    const stack = await startGatewayStack({
      dir,
      gatewayOptions: {
        requireAuth: false,
        autoDiscoverPlugins: true,
        env,
        fetchImpl: mock.fetchImpl,
      },
    });
    try {
      assert.ok(stack.gateway.adapters.get('feishu'), 'env-triggered feishu should auto-mount');
      const delRes = await fetch(`${stack.baseUrl}/api/settings/channels/feishu`, {
        method: 'DELETE',
        headers: { Origin: stack.baseUrl },
      });
      assert.equal(delRes.status, 200);
      assert.equal(stack.gateway.adapters.get('feishu'), undefined);
      const entry = stack.gateway.channelVault.getChannel('feishu');
      assert.equal(entry?.enabled, false);
      assert.deepEqual(entry?.config, {});

      await stack.gateway.close();
      const restarted = new GatewayServer({
        host: '127.0.0.1',
        port: 0,
        stateDbPath: stack.dbPath,
        tracesDir: stack.tracesDir,
        uploadsDir: stack.uploadsDir,
        settingsPath: stack.settingsPath,
        socketPath: stack.socketPath,
        consoleDistDir: null,
        requireAuth: false,
        autoDiscoverPlugins: true,
        env,
        fetchImpl: mock.fetchImpl,
      });
      try {
        await restarted.start();
        assert.equal(restarted.adapters.get('feishu'), undefined, 'disabled vault marker must suppress env auto-mount across restart');
      } finally {
        await restarted.close();
      }
    } finally {
      globalThis.WebSocket = prevWs;
      await stack.cleanup();
    }
  });

  it('re-mounts and restarts the previous working adapter when hot-reload start() fails, and preserves pairing sessions across transient configureChannel errors', async () => {
    let startAttempts = 0;
    let pairingConfigureFailures = 1;
    let upstreamPollCalls = 0;

    const flakyPlugin: BuiltinChannelPlugin<{ token?: string; failStart?: boolean }> = {
      manifest: {
        id: 'flakyim',
        version: '1.0.0',
        name: 'Flaky IM',
        kind: 'channel',
        configFields: [
          { key: 'accountId', label: 'Account', kind: 'text', required: true },
          { key: 'token', label: 'Token', kind: 'secret', required: true },
        ],
        capabilities: {
          selfServiceConfig: true,
          deviceSetup: true,
          defaultSelfServiceInboundMode: 'ws',
        },
      },
      async validateConfig(cfg) {
        if (cfg.token === 'pair-tok' && pairingConfigureFailures > 0) {
          pairingConfigureFailures -= 1;
          return { ok: false, status: 502, code: 'TRANSIENT_UPSTREAM', error: 'Transient validation outage' };
        }
        return { ok: true, normalizedConfig: { ...cfg } };
      },
      pairingProvider(ctx) {
        const sessions = new Map<string, { authorizedConfig?: Record<string, unknown> }>();
        return {
          async beginPairing() {
            const sessionId = 'flaky-pair-session-1';
            sessions.set(sessionId, {});
            return {
              sessionId,
              channel: 'flakyim',
              scope: ctx.scope,
              verificationUri: 'https://example.test/pair',
              expiresAt: Date.now() + 60_000,
              intervalMs: 1000,
            };
          },
          async pollPairing(sessionId) {
            const rec = sessions.get(sessionId);
            if (!rec) {
              return { status: 'expired', sessionId, channel: 'flakyim', scope: ctx.scope };
            }
            if (!rec.authorizedConfig) {
              upstreamPollCalls += 1;
              rec.authorizedConfig = { accountId: 'acct-paired', token: 'pair-tok' };
            }
            return {
              status: 'authorized',
              sessionId,
              channel: 'flakyim',
              scope: ctx.scope,
              config: { ...rec.authorizedConfig },
            };
          },
          async commitCredentials(sessionId) {
            sessions.delete(sessionId);
          },
        };
      },
      setup(ctx) {
        const cfg = ctx.config;
        let running = false;
        const adapter: ImAdapter = {
          channel: 'flakyim',
          displayName: 'Flaky IM',
          async start() {
            startAttempts += 1;
            if (cfg.failStart) {
              throw new Error('simulated start crash');
            }
            running = true;
          },
          async stop() {
            running = false;
          },
          async send() {
            return { ok: true, channel: 'flakyim', deliveredAt: Date.now() };
          },
          health() {
            return {
              channel: 'flakyim',
              status: running ? 'ready' : 'stopped',
              detail: `acct:${String(cfg.accountId ?? 'init')}`,
            };
          },
        };
        ctx.registerChannel(adapter);
      },
    };

    const stack = await startGatewayStack({
      gatewayOptions: {
        requireAuth: false,
        plugins: [flakyPlugin],
      },
    });
    try {
      // 1. Configure a healthy working adapter.
      const goodSecret = makeFakeSecret('good1');
      const okRes = await fetch(`${stack.baseUrl}/api/settings/channels/flakyim`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Origin: stack.baseUrl },
        body: JSON.stringify({ accountId: 'acct-good', token: goodSecret }),
      });
      assert.equal(okRes.status, 200);
      assert.equal(stack.gateway.adapters.get('flakyim')?.health().status, 'ready');
      assert.equal(stack.gateway.adapters.get('flakyim')?.health().detail, 'acct:acct-good');

      // 2. Hot-reload with a config whose start() throws -> MUST rollback vault AND restore running acct-good adapter!
      const badRes = await fetch(`${stack.baseUrl}/api/settings/channels/flakyim`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Origin: stack.baseUrl },
        body: JSON.stringify({ accountId: 'acct-broken', token: makeFakeSecret('broken'), failStart: true }),
      });
      assert.equal(badRes.status, 500);
      assert.equal(stack.gateway.channelVault.getChannel('flakyim')?.config.accountId, 'acct-good');
      const channelsAfterRollback = await stack.gateway.channelManager.listChannels();
      const flakyView = channelsAfterRollback.find((c) => c.id === 'flakyim');
      assert.ok(flakyView);
      assert.equal(flakyView.enabled, true);
      assert.equal(flakyView.mounted, true, 'previous working adapter must be re-mounted after rollback');
      assert.equal(flakyView.health.status, 'ready', 'previous working adapter must be restarted after rollback');
      assert.equal(flakyView.health.detail, 'acct:acct-good');
      assert.ok(startAttempts >= 3);

      // 3. Pairing session survives a transient configureChannel failure and succeeds on retry!
      const beginRes = await fetch(`${stack.baseUrl}/api/settings/channels/flakyim/pairing`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: stack.baseUrl },
        body: JSON.stringify({ action: 'begin' }),
      });
      assert.equal(beginRes.status, 200);
      const { pairing } = (await beginRes.json()) as { pairing: { sessionId: string } };

      const pollFailRes = await fetch(`${stack.baseUrl}/api/settings/channels/flakyim/pairing`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: stack.baseUrl },
        body: JSON.stringify({ action: 'poll', sessionId: pairing.sessionId }),
      });
      assert.equal(pollFailRes.status, 502);

      const pollRetryRes = await fetch(`${stack.baseUrl}/api/settings/channels/flakyim/pairing`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: stack.baseUrl },
        body: JSON.stringify({ action: 'poll', sessionId: pairing.sessionId }),
      });
      assert.equal(pollRetryRes.status, 200);
      const pollRetryBody = (await pollRetryRes.json()) as { pairing: { status: string; channel: { health: { detail: string } } } };
      assert.equal(pollRetryBody.pairing.status, 'authorized');
      assert.equal(pollRetryBody.pairing.channel.health.detail, 'acct:acct-paired');
      assert.equal(upstreamPollCalls, 1, 'cached authorized credentials should avoid re-polling upstream');

      // Once committed, re-polling the same session returns 410 expired.
      const replayRes = await fetch(`${stack.baseUrl}/api/settings/channels/flakyim/pairing`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: stack.baseUrl },
        body: JSON.stringify({ action: 'poll', sessionId: pairing.sessionId }),
      });
      assert.equal(replayRes.status, 410);
    } finally {
      await stack.cleanup();
    }
  });
});

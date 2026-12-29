import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { FeishuAdapter, feishuControlPlugin } from '../../adapter-feishu/src/index.ts';
import { KernelServer, openKernelDb, startKernel, type KernelDb } from '../../kernel/src/index.ts';
import {
  GatewayRoStore,
  ImAdapterRegistry,
  ImStateStore,
  OutboundDispatcher,
  UnixKernelBridge,
  interpolateEnvVars,
  linkifyOutboundIssueRefs,
  sanitizeChannelError,
  startGateway,
  type BuiltinChannelPlugin,
  type ImAdapter,
  type ImOutboundMessage,
} from '../src/index.ts';
import type {
  ImDeliveryReceipt,
  OutboundChannelAdapter,
  SystemAlertInput,
  SystemAlertResult,
} from '../src/adapters/interface.ts';

function createMockChannelAdapter(channel: string, sent: ImOutboundMessage[]): ImAdapter & { stopCount: number; startCount: number } {
  let started = false;
  return {
    channel,
    displayName: `Mock ${channel}`,
    startCount: 0,
    stopCount: 0,
    async start() {
      started = true;
      this.startCount += 1;
    },
    async stop() {
      started = false;
      this.stopCount += 1;
    },
    getDefaultConversationId() {
      return `${channel}-room-1`;
    },
    async send(msg) {
      sent.push(msg);
      return { ok: true, channel, externalMessageId: `${channel}-msg-${sent.length}`, deliveredAt: Date.now() };
    },
    health() {
      return { channel, status: started ? 'ready' : 'stopped' };
    },
  };
}

describe('Control-Plane Plugin System: KV/dedup isolation, host lifecycle, linkifier & Feishu reference plugin', () => {
  it('1. ImStateStore isolates plugin_kv & plugin_event_dedup per plugin_id and generically migrates legacy dedup tables', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i3511-store-'));
    const dbPath = path.join(tmp, 'gateway-im-state.db');

    // Seed two legacy tables: one WITH committed column, one WITHOUT committed column
    const seed = new DatabaseSync(dbPath);
    const now = Date.now();
    seed.exec(`
      CREATE TABLE legacy_vendor_a_dedup (event_key TEXT PRIMARY KEY, expires_at INTEGER NOT NULL, inbox_seq INTEGER, sync_seq INTEGER);
      CREATE TABLE legacy_vendor_b_dedup (event_key TEXT PRIMARY KEY, expires_at INTEGER NOT NULL, inbox_seq INTEGER, sync_seq INTEGER, committed INTEGER NOT NULL DEFAULT 0);
    `);
    seed.prepare('INSERT INTO legacy_vendor_a_dedup (event_key, expires_at, inbox_seq, sync_seq) VALUES (?, ?, ?, ?)').run('evt_live_a', now + 60_000, 11, 21);
    seed.prepare('INSERT INTO legacy_vendor_a_dedup (event_key, expires_at, inbox_seq, sync_seq) VALUES (?, ?, ?, ?)').run('evt_expired_a', now - 1000, 12, 22);
    seed.prepare('INSERT INTO legacy_vendor_b_dedup (event_key, expires_at, inbox_seq, sync_seq, committed) VALUES (?, ?, ?, ?, ?)').run('evt_live_b', now + 60_000, 31, 41, 1);
    seed.close();

    const store = new ImStateStore(dbPath);
    try {
      // Namespace isolation in plugin_kv
      const scopeA = store.createPluginStoreScope('plugin-a');
      const scopeB = store.createPluginStoreScope('plugin-b');
      scopeA.set('cursor', { seq: 42 });
      scopeB.set('cursor', { seq: 99 });
      assert.deepEqual(scopeA.get('cursor'), { seq: 42 });
      assert.deepEqual(scopeB.get('cursor'), { seq: 99 });
      assert.deepEqual(store.getPluginKv('plugin-a', 'cursor'), { seq: 42 });

      // TTL support on plugin_kv
      scopeA.set('ephemeral', 'ok', 1000, now);
      assert.equal(scopeA.get('ephemeral', now + 500), 'ok');
      assert.equal(scopeA.get('ephemeral', now + 1500), null);
      scopeA.delete('cursor');
      assert.equal(scopeA.get('cursor'), null);
      assert.deepEqual(scopeB.get('cursor'), { seq: 99 });

      // P2 #10a: setPluginKv with undefined must not throw SQLite NOT NULL or leak TTL envelope
      scopeA.set('undefNoTtl', undefined);
      assert.equal(scopeA.get('undefNoTtl'), null);
      scopeA.set('undefWithTtl', undefined, 5000, now);
      assert.equal(scopeA.get('undefWithTtl', now + 100), null);

      // Namespace isolation in plugin_event_dedup
      assert.equal(scopeA.reserveDedup(['shared_evt_1'], now, 60_000), true);
      assert.equal(scopeB.reserveDedup(['shared_evt_1'], now, 60_000), true, 'Different plugins must not collide on event_key');
      assert.equal(scopeA.getEventDedupState(['shared_evt_1'], now).status, 'in_flight');
      scopeA.commitDedup(['shared_evt_1'], now, 60_000, 1024, { inboxSeq: 7, syncSeq: 8 });
      assert.deepEqual(scopeA.getEventDedupState(['shared_evt_1'], now), { status: 'committed', inboxSeq: 7, syncSeq: 8 });
      assert.equal(scopeA.hasEventDedup('shared_evt_1', now), true);

      // Generic legacy table migration (idempotent + skips expired rows)
      assert.equal(store.migrateLegacyDedupTable('legacy_vendor_a_dedup', 'plugin-a', now), 1);
      assert.equal(store.migrateLegacyDedupTable('legacy_vendor_a_dedup', 'plugin-a', now), 0, 'Migration must be idempotent');
      assert.equal(scopeA.hasEventDedup('evt_live_a', now), true);
      assert.equal(scopeA.hasEventDedup('evt_expired_a', now), false);
      assert.deepEqual(scopeA.getEventDedupState(['evt_live_a'], now), { status: 'committed', inboxSeq: 11, syncSeq: 21 });

      assert.equal(scopeB.migrateLegacyTable('legacy_vendor_b_dedup', now), 1);
      assert.deepEqual(scopeB.getEventDedupState(['evt_live_b'], now), { status: 'committed', inboxSeq: 31, syncSeq: 41 });
      assert.equal(store.migrateLegacyDedupTable('nonexistent_table', 'plugin-a', now), 0);
      assert.throws(() => store.migrateLegacyDedupTable('bad;DROP TABLE plugin_kv', 'plugin-a', now));
    } finally {
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('4. Built-in [[Ixxxx]] outbound linkifier transforms messages across all channels without double-linking or corrupting code', async () => {
    // Direct unit checks
    const sample = [
      'Please check [[I3511]] and [I3511](https://console.example.com/issue/I3511)',
      'Inline `[[I3512]]` and URL https://example.com/[[I3513]] stay raw',
      '```md',
      'Fenced [[I3514]] stays raw',
      '```',
    ].join('\n');
    const linked = linkifyOutboundIssueRefs(sample, 'https://console.example.com/');
    assert.ok(linked.includes('Please check [I3511](https://console.example.com/issue/I3511) and [I3511](https://console.example.com/issue/I3511)'));
    assert.ok(linked.includes('`[[I3512]]`'));
    assert.ok(linked.includes('https://example.com/[[I3513]]'));
    assert.ok(linked.includes('Fenced [[I3514]] stays raw'));
    assert.equal(linkifyOutboundIssueRefs(linked, 'https://console.example.com'), linked, 'Linkifier must be idempotent (no double-linking)');

    // End-to-end across a non-Feishu custom channel without configuring any extra plugin
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i3511-linkifier-'));
    const kernel = await startKernel({
      stateDbPath: path.join(tmp, 'state.db'),
      tracesDir: path.join(tmp, 'traces'),
      socketPath: path.join(tmp, 'kernel.sock'),
      groupCommitMs: 2,
      idleSweepIntervalMs: 0,
    });
    const sent: ImOutboundMessage[] = [];
    const telegramPlugin: BuiltinChannelPlugin = {
      manifest: { id: 'telegram-mock', version: '1.0.0', name: 'Telegram Mock', kind: 'channel' },
      setup(ctx) {
        ctx.registerChannel(createMockChannelAdapter('telegram', sent));
      },
    };
    const gw = await startGateway({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: kernel.config.stateDbPath,
      tracesDir: kernel.config.tracesDir,
      socketPath: kernel.config.socketPath,
      consoleBaseUrl: 'https://console.leaf.test/',
      requireAuth: false,
      plugins: [telegramPlugin],
      outbound: { pollMs: 60_000 },
    });
    try {
      await gw.bridge.postInbox({
        targetActorId: 'user',
        senderId: 'agent1',
        kind: 'message',
        payload: { text: 'Track [[I3511]] and keep `[[I9999]]`' },
      });
      await gw.outbound.pollOnce();
      assert.equal(sent.length, 1);
      assert.equal(sent[0]?.channel, 'telegram');
      assert.equal(sent[0]?.text, 'Track [I3511](https://console.leaf.test/issue/I3511) and keep `[[I9999]]`');
    } finally {
      await gw.close();
      await kernel.stop();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('loads the built-in channel with interpolated settings and serves its webhook', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i3511-feishu-plugin-'));
    const kernel = await startKernel({
      stateDbPath: path.join(tmp, 'state.db'),
      tracesDir: path.join(tmp, 'traces'),
      socketPath: path.join(tmp, 'kernel.sock'),
      groupCommitMs: 2,
      idleSweepIntervalMs: 0,
    });

    // Seed legacy feishu_event_dedup in gateway-im-state.db before Gateway boots
    const imDbPath = path.join(tmp, 'gateway-im-state.db');
    const seed = new DatabaseSync(imDbPath);
    seed.exec('CREATE TABLE feishu_event_dedup (event_key TEXT PRIMARY KEY, expires_at INTEGER NOT NULL, inbox_seq INTEGER, sync_seq INTEGER, committed INTEGER NOT NULL DEFAULT 1);');
    seed.prepare('INSERT INTO feishu_event_dedup (event_key, expires_at, inbox_seq, sync_seq, committed) VALUES (?, ?, ?, ?, 1)').run('evt_legacy_feishu_1', Date.now() + 60_000, 55, 66);
    seed.close();

    // Write declarative leaf.plugins.json using ${ENV_VAR} interpolation
    const pluginsJsonPath = path.join(tmp, 'leaf.plugins.json');
    fs.writeFileSync(
      pluginsJsonPath,
      JSON.stringify({
        entries: {
          feishu: {
            module: '@leaf/adapter-feishu',
            enabled: true,
            config: {
              appId: '${LEAF_PLUGIN_TEST_FEISHU_APP_ID}',
              appSecret: '${LEAF_PLUGIN_TEST_FEISHU_APP_SECRET}',
              verificationToken: '${LEAF_PLUGIN_TEST_FEISHU_TOKEN}',
              inboundMode: 'webhook',
            },
          },
          disabledOne: {
            module: './nonexistent-disabled-plugin.ts',
            enabled: false,
          },
        },
      }),
    );

    assert.deepEqual(
      interpolateEnvVars({ a: '${LEAF_PLUGIN_X_KEY}', nested: ['pre-${LEAF_PLUGIN_X_KEY}-post'] }, { LEAF_PLUGIN_X_KEY: 'val1' }),
      { a: 'val1', nested: ['pre-val1-post'] },
    );

    const gw = await startGateway({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: kernel.config.stateDbPath,
      tracesDir: kernel.config.tracesDir,
      socketPath: kernel.config.socketPath,
      pluginsConfigPath: pluginsJsonPath,
      requireAuth: false,
      env: {
        ...process.env,
        LEAF_PLUGIN_TEST_FEISHU_APP_ID: 'cli_decl_1',
        LEAF_PLUGIN_TEST_FEISHU_APP_SECRET: 'sec_decl_1',
        LEAF_PLUGIN_TEST_FEISHU_TOKEN: 'tok_decl_verify',
      },
      outbound: { pollMs: 60_000 },
    });

    try {
      const baseUrl = gw.address().url;
      assert.equal(feishuControlPlugin.manifest.id, 'feishu');

      // 1. Legacy feishu_event_dedup row migrated into plugin_event_dedup under plugin_id='feishu'
      const feishuScope = gw.imStateStore.createPluginStoreScope('feishu');
      assert.equal(feishuScope.hasEventDedup('evt_legacy_feishu_1'), true);
      assert.deepEqual(feishuScope.getEventDedupState(['evt_legacy_feishu_1']), { status: 'committed', inboxSeq: 55, syncSeq: 66 });

      // 2. /healthz reports feishu channel ready (and disabledOne was never loaded)
      const h1 = (await (await fetch(`${baseUrl}/healthz`)).json()) as {
        channels: Record<string, { status: string }>;
      };
      assert.equal(h1.channels.feishu?.status, 'ready');
      assert.equal(gw.adapters.get('disabledOne'), undefined);

      // 3. Webhook url_verification works with interpolated ${LEAF_PLUGIN_TEST_FEISHU_TOKEN}
      const verify1 = await fetch(`${baseUrl}/api/webhooks/feishu`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'url_verification', token: 'tok_decl_verify', challenge: 'chal-1' }),
      });
      assert.equal(verify1.status, 200);
      assert.deepEqual(await verify1.json(), { challenge: 'chal-1' });
    } finally {
      await gw.close();
      await kernel.stop();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('preserves channel roots, default routing and redaction when a channel fails to start', async () => {
    // P2 #7: JSON-quoted secret redaction
    const redacted = sanitizeChannelError(
      new Error('upstream failed {"appSecret":"json_secret_abc","api_key":"sk_json_xyz","ok":false}'),
    );
    assert.ok(!redacted.includes('json_secret_abc'), 'JSON appSecret must be redacted');
    assert.ok(!redacted.includes('sk_json_xyz'), 'JSON api_key must be redacted');

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i3511-reg-'));
    const uploadsDir = path.join(tmp, 'uploads');
    const workRootA = path.join(tmp, 'work-a');
    const workRootB = path.join(tmp, 'work-b');
    fs.mkdirSync(uploadsDir, { recursive: true });
    fs.mkdirSync(workRootA, { recursive: true });
    fs.mkdirSync(workRootB, { recursive: true });

    const kernel = await startKernel({
      stateDbPath: path.join(tmp, 'state.db'),
      tracesDir: path.join(tmp, 'traces'),
      socketPath: path.join(tmp, 'kernel.sock'),
      groupCommitMs: 2,
      idleSweepIntervalMs: 0,
    });

    // P0 #2a: missing/invalid route.auth throws fail-closed at registration
    // P1 #3: plugin-mounted channel with NO getDefaultConversationId() relies on LEAF_OUTBOUND_DEFAULT_CHAT_ID
    const envDefaultSent: ImOutboundMessage[] = [];
    const noDefaultChannelPlugin: BuiltinChannelPlugin = {
      manifest: { id: 'env-default-ch', version: '1.0.0', name: 'Env Default Channel', kind: 'channel' },
      setup(ctx) {
        ctx.registerChannel({
          channel: 'mockch',
          displayName: 'MockCh',
          async start() {},
          async stop() {},
          async send(msg) {
            envDefaultSent.push(msg);
            return { ok: true, channel: 'mockch', externalMessageId: `m-${envDefaultSent.length}`, deliveredAt: Date.now() };
          },
          health() { return { channel: 'mockch', status: 'ready' }; },
        });
      },
    };

    // P1 #4: channel plugin whose adapter.start() throws must degrade in isolation without crashing Gateway
    const bootFailChannelPlugin: BuiltinChannelPlugin = {
      manifest: { id: 'boot-fail-ch', version: '1.0.0', name: 'Boot Fail Channel', kind: 'channel' },
      setup(ctx) {
        ctx.registerChannel({
          channel: 'brokench',
          displayName: 'BrokenCh',
          async start() { throw new Error('boot failed {"appSecret":"boot_secret_leak"}'); },
          async stop() {},
          async send() { return { ok: false, channel: 'brokench', deliveredAt: Date.now() }; },
          health() { return { channel: 'brokench', status: 'degraded' }; },
        });
      },
    };

    const gw = await startGateway({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: kernel.config.stateDbPath,
      tracesDir: kernel.config.tracesDir,
      socketPath: kernel.config.socketPath,
      uploadsDir,
      workFileRoots: [workRootA, workRootB],
      authPassphrase: 'gw-owner-passphrase',
      plugins: [
        noDefaultChannelPlugin,
        bootFailChannelPlugin,
        // P0 #1 + P2 #9: auto-discovered style empty config {} with env vars and NO LEAF_FEISHU_UPLOAD_ROOTS
        { plugin: feishuControlPlugin, config: {} },
      ],
      env: {
        ...process.env,
        LEAF_FEISHU_APP_ID: 'cli_auto_1',
        LEAF_FEISHU_APP_SECRET: 'sec_auto_1',
        LEAF_FEISHU_INBOUND_MODE: 'webhook',
        LEAF_FEISHU_UPLOAD_ROOTS: '',
        LEAF_CONSOLE_URL: 'https://console.env-url.test',
        LEAF_CONSOLE_BASE_URL: '',
        LEAF_OUTBOUND_DEFAULT_CHAT_ID: 'env-default-chat-42',
      },
      outbound: { pollMs: 60_000 },
    });

    try {
      const baseUrl = gw.address().url;

      // P1 #4: Gateway booted cleanly despite boot-fail-ch throwing in adapter.start()
      const pubHealthRes = await fetch(`${baseUrl}/healthz`);
      assert.equal(pubHealthRes.status, 200);
      assert.deepEqual(await pubHealthRes.json(), { ok: true, status: 'ok' });

      const healthRes = await fetch(`${baseUrl}/healthz`, {
        headers: { Authorization: 'Bearer gw-owner-passphrase' },
      });
      assert.equal(healthRes.status, 200);
      const health = (await healthRes.json()) as {
        ok: boolean;
        channels: Record<string, { status: string }>;
      };
      assert.equal(health.ok, true);
      assert.equal(health.channels.brokench?.status, 'degraded');
      assert.equal(health.channels.mockch?.status, 'ready');

      // P0 #1 + P2 #9: auto-discovered Feishu preserves uploadsDir + workFileRoots and reads LEAF_CONSOLE_URL
      const feishuAdapter = gw.adapters.get('feishu') as unknown as {
        config: { uploadRoots: string[]; consoleBaseUrl: string | null };
      };
      assert.ok(feishuAdapter, 'Feishu adapter must be mounted');
      assert.ok(feishuAdapter.config.uploadRoots.includes(path.resolve(uploadsDir)), 'uploadRoots must include uploadsDir');
      assert.ok(feishuAdapter.config.uploadRoots.includes(path.resolve(workRootA)), 'uploadRoots must include workRootA');
      assert.ok(feishuAdapter.config.uploadRoots.includes(path.resolve(workRootB)), 'uploadRoots must include workRootB');
      assert.equal(feishuAdapter.config.consoleBaseUrl, 'https://console.env-url.test');

      // P1 #3: LEAF_OUTBOUND_DEFAULT_CHAT_ID applies to plugin-mounted primary channel
      await gw.bridge.postInbox({
        targetActorId: 'user',
        senderId: 'agent1',
        kind: 'message',
        payload: { text: 'hello via env default chat' },
      });
      await gw.outbound.pollOnce();
      assert.equal(envDefaultSent.length, 1);
      assert.equal(envDefaultSent[0]?.channel, 'mockch');
      assert.equal(envDefaultSent[0]?.conversationId, 'env-default-chat-42');
    } finally {
      await gw.close();
      await kernel.stop();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

function createMockMultiChannelAdapter(
  channel: string,
  opts: {
    defaultChatId?: string | null;
    lastConversationId?: string | null;
    supportsAlerts?: boolean;
    failAlerts?: boolean;
    failNextSend?: boolean;
  } = {},
) {
  const sent: ImOutboundMessage[] = [];
  const alerts: SystemAlertInput[] = [];
  let failNext = opts.failNextSend ?? false;

  const adapter: OutboundChannelAdapter = {
    channel,
    displayName: `Mock ${channel}`,
    async send(message: ImOutboundMessage): Promise<ImDeliveryReceipt> {
      if (failNext) {
        failNext = false;
        return {
          ok: false,
          channel,
          deliveredAt: Date.now(),
          error: { code: 'MOCK_TEMP_ERR', message: 'temporary failure', retryable: true },
        };
      }
      sent.push(message);
      return {
        ok: true,
        channel,
        externalMessageId: `${channel}_msg_${sent.length}`,
        deliveredAt: Date.now(),
      };
    },
    ...(opts.lastConversationId !== undefined
      ? { getLastConversationId: () => opts.lastConversationId ?? null }
      : {}),
    ...(opts.defaultChatId !== undefined
      ? { getDefaultConversationId: () => opts.defaultChatId ?? null }
      : {}),
    ...(opts.supportsAlerts
      ? {
          async sendSystemAlert(alert: SystemAlertInput): Promise<SystemAlertResult> {
            alerts.push(alert);
            if (opts.failAlerts) {
              return { ok: false, target: 'webhook', error: `${channel} alert sink down` };
            }
            return {
              ok: true,
              target: 'webhook',
              externalMessageId: `${channel}_alert_${alerts.length}`,
            };
          },
        }
      : {}),
    health() {
      return { channel, status: 'ready' };
    },
  };

  return { adapter, sent, alerts };
}

describe('Wave 9-C: Channel-agnostic OutboundChannelAdapter registry & multi-channel routing', () => {
  let tmpDir: string;
  let dbPath: string;
  let socketPath: string;
  let kernelDb: KernelDb;
  let kernelServer: KernelServer;
  let roStore: GatewayRoStore;
  let bridge: UnixKernelBridge;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-wave9c-channels-'));
    dbPath = path.join(tmpDir, 'state.db');
    socketPath = path.join(tmpDir, 'kernel.sock');
    kernelDb = openKernelDb(dbPath);
    kernelServer = new KernelServer(kernelDb, {
      socketPath,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
      idleSweepIntervalMs: 0,
    });
    await kernelServer.start();
    roStore = new GatewayRoStore({ dbPath, tracesDir: path.join(tmpDir, 'traces') });
    bridge = new UnixKernelBridge(socketPath);
  });

  afterEach(async () => {
    roStore.close();
    await kernelServer.close();
    kernelDb.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('registers custom non-Feishu OutboundChannelAdapters and routes messages across multiple channels', async () => {
    const telegram = createMockMultiChannelAdapter('telegram', { defaultChatId: 'tg_room_42' });
    const slack = createMockMultiChannelAdapter('slack', { lastConversationId: 'C_ENG_OPS' });
    const webhook = createMockMultiChannelAdapter('webhook', { defaultChatId: 'hook_default' });

    const dispatcher = new OutboundDispatcher({
      store: roStore,
      bridge,
      log: () => {},
    });

    dispatcher.registerAdapter(telegram.adapter);
    dispatcher.registerAdapter(slack.adapter);
    dispatcher.registerAdapter(webhook.adapter);

    assert.equal(dispatcher.getAdapter('telegram'), telegram.adapter);
    assert.equal(dispatcher.getAdapter('slack'), slack.adapter);
    assert.equal(dispatcher.getAdapter('webhook'), webhook.adapter);
    assert.deepEqual(
      dispatcher.listAdapters().map((a) => a.channel).sort(),
      ['slack', 'telegram', 'webhook'],
    );
    assert.deepEqual(dispatcher.getHealth().channels.sort(), ['slack', 'telegram', 'webhook']);

    await bridge.postInbox({
      targetActorId: 'user',
      senderId: 'agent1',
      kind: 'message',
      payload: { channel: 'telegram', text: 'Hello Telegram!' },
    });
    await bridge.postInbox({
      targetActorId: 'user',
      senderId: 'agent2',
      kind: 'message',
      payload: { channel: 'slack', text: 'Hello Slack!' },
    });
    await bridge.postInbox({
      targetActorId: 'user',
      senderId: 'agent3',
      kind: 'message',
      payload: { channel: 'webhook', conversationId: 'hook_custom_9', text: 'Webhook ping' },
    });

    const delivered = await dispatcher.pollOnce();
    assert.equal(delivered, 3);

    assert.equal(telegram.sent.length, 1);
    assert.equal(telegram.sent[0].conversationId, 'tg_room_42');
    assert.equal(telegram.sent[0].text, 'Hello Telegram!');

    assert.equal(slack.sent.length, 1);
    assert.equal(slack.sent[0].conversationId, 'C_ENG_OPS');
    assert.equal(slack.sent[0].text, 'Hello Slack!');

    assert.equal(webhook.sent.length, 1);
    assert.equal(webhook.sent[0].conversationId, 'hook_custom_9');
    assert.equal(webhook.sent[0].text, 'Webhook ping');

    assert.equal(dispatcher.unregisterAdapter('webhook'), true);
    assert.equal(dispatcher.getAdapter('webhook'), undefined);
  });

  it('routes system alerts to a targeted channel and supports multi-channel fan-out with partial failure resilience', async () => {
    const pager = createMockMultiChannelAdapter('pagerduty', { supportsAlerts: true });
    const slack = createMockMultiChannelAdapter('slack', { supportsAlerts: true, failAlerts: true });
    const telegram = createMockMultiChannelAdapter('telegram', { supportsAlerts: true });
    const silent = createMockMultiChannelAdapter('webhook', { supportsAlerts: false });

    const dispatcher = new OutboundDispatcher({
      store: roStore,
      bridge,
      outboundAdapters: [pager.adapter, slack.adapter, telegram.adapter, silent.adapter],
      log: () => {},
    });

    // 1. Targeted channel alert
    const targeted = await dispatcher.sendSystemAlert(
      { severity: 'warning', source: 'scheduler', title: 'High latency', detail: 'p99 > 2s' },
      { channel: 'telegram' },
    );
    assert.equal(targeted.ok, true);
    assert.equal(telegram.alerts.length, 1);
    assert.equal(pager.alerts.length, 0);

    // 2. Explicit fan-out across all alert-capable adapters (partial failure on slack does not block pager/telegram)
    const fanned = await dispatcher.sendSystemAlert(
      { severity: 'critical', source: 'kernel', title: 'Disk full', detail: '99% used' },
      { fanOut: true },
    );
    assert.equal(fanned.ok, true);
    assert.equal(pager.alerts.length, 1);
    assert.equal(slack.alerts.length, 1);
    assert.equal(telegram.alerts.length, 2);
    assert.equal(fanned.channelResults?.pagerduty.ok, true);
    assert.equal(fanned.channelResults?.slack.ok, false);
    assert.equal(fanned.channelResults?.telegram.ok, true);

    // 3. System alert inbox row with channel: '*' triggers fan-out and drains cleanly
    await bridge.postInbox({
      targetActorId: 'user',
      senderId: 'watchdog',
      kind: 'system_alert',
      payload: {
        channel: '*',
        severity: 'error',
        source: 'watchdog',
        title: 'Worker crashed',
        detail: 'SIGKILL',
      },
    });
    const drained = await dispatcher.pollOnce();
    assert.equal(drained, 1);
    assert.equal(pager.alerts.length, 2);
    assert.equal(telegram.alerts.length, 3);
  });

  it('maintains 100% backward compatibility with FeishuAdapter registered via ImAdapterRegistry alongside custom channels', async () => {
    const feishuSent: Array<{ url: string; body: string }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/auth/v3/tenant_access_token/internal')) {
        return new Response(
          JSON.stringify({ code: 0, msg: 'ok', tenant_access_token: 't-compat', expire: 7200 }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      feishuSent.push({ url, body: String(init?.body ?? '') });
      return new Response(
        JSON.stringify({ code: 0, msg: 'ok', data: { message_id: `om_compat_${feishuSent.length}` } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    const feishu = new FeishuAdapter({
      appId: 'cli_compat',
      appSecret: 'sec_compat',
      defaultChatId: 'oc_feishu_default',
      fetchImpl: mockFetch,
    });
    const registry = new ImAdapterRegistry({ sink: (post) => bridge.postInbox(post) });
    registry.register(feishu);

    const telegram = createMockMultiChannelAdapter('telegram', { defaultChatId: 'tg_sidecar' });
    const dispatcher = new OutboundDispatcher({
      store: roStore,
      bridge,
      adapters: registry,
      log: () => {},
    });
    dispatcher.registerAdapter(telegram.adapter);

    // Feishu is discoverable through getAdapter/listAdapters without manual re-registration
    assert.equal(dispatcher.getAdapter('feishu'), feishu);
    assert.equal(dispatcher.getAdapter('telegram'), telegram.adapter);

    // Message without explicit channel routes to default 'feishu' adapter
    await bridge.postInbox({
      targetActorId: 'user',
      senderId: 'agent1',
      kind: 'message',
      payload: { text: 'Default Feishu message' },
    });
    // Message with explicit channel routes to custom 'telegram' adapter
    await bridge.postInbox({
      targetActorId: 'user',
      senderId: 'agent1',
      kind: 'message',
      payload: { channel: 'telegram', text: 'Explicit Telegram message' },
    });

    const delivered = await dispatcher.pollOnce();
    assert.equal(delivered, 2);
    assert.equal(feishuSent.length, 1);
    assert.match(feishuSent[0].body, /Default Feishu message/);
    assert.equal(telegram.sent.length, 1);
    assert.equal(telegram.sent[0].text, 'Explicit Telegram message');
  });
});

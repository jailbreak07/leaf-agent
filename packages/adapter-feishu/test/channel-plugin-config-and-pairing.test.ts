import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { loadGatewayConfig } from '../../gateway/src/index.ts';
import { FeishuAdapter, feishuControlPlugin } from '../src/index.ts';
import { decodeFrame, encodeFrame, type FeishuFrame } from '../src/ws-frame.ts';
import { createTmpTracker, jsonRes, makeWebhookEvent, testAdapterContext, waitFor } from './helpers.ts';

const realWebSocket = globalThis.WebSocket;
const sockets: MockWs[] = [];
const adapters: FeishuAdapter[] = [];
const tmp = createTmpTracker();

function makeSecret(tag: string): string {
  return ['feishu', 'test', 'sec', tag].join('_');
}

class MockWs {
  readonly url: string;
  readonly sent: FeishuFrame[] = [];
  binaryType?: string;
  onopen?: () => void;
  onmessage?: (event: { data: ArrayBuffer }) => void;
  onclose?: () => void;
  onerror?: () => void;
  constructor(url: string) {
    this.url = url;
    sockets.push(this);
    queueMicrotask(() => this.onopen?.());
  }
  send(data: Buffer) { this.sent.push(decodeFrame(data)); }
  close() {}
  async pushEvent(data: string) {
    const prev = this.sent.length;
    const frame: FeishuFrame = {
      seqId: 1n,
      logId: 2n,
      service: 10001,
      method: 1,
      headers: [['type', 'event'], ['instance_id', 'i1']],
      payload: Buffer.from(data),
    };
    this.onmessage?.({ data: Uint8Array.from(encodeFrame(frame)).buffer });
    await waitFor(() => this.sent.length > prev);
  }
}

beforeEach(() => {
  globalThis.WebSocket = MockWs as unknown as typeof WebSocket;
});

afterEach(async () => {
  for (const adapter of adapters.splice(0)) await adapter.stop();
  sockets.length = 0;
  globalThis.WebSocket = realWebSocket;
  tmp.cleanup();
});

describe('feishuControlPlugin config validation, redaction & pairing state', () => {
  it('validates schema, enforces official apiBase host allowlist (SSRF guard), and verifies credentials pre-flight', async () => {
    const dir = tmp.mkTmp('leaf-feishu-val-');
    const gwCfg = loadGatewayConfig({
      stateDbPath: path.join(dir, 'state.db'),
      settingsPath: path.join(dir, 'settings.json'),
      tracesDir: path.join(dir, 'traces'),
      socketPath: path.join(dir, 'kernel.sock'),
    }, {});

    // 1. Missing/invalid appId & appSecret
    const badId = await feishuControlPlugin.validateConfig!({ appId: 'bad id!', appSecret: makeSecret('1') }, {
      env: {},
      gatewayConfig: gwCfg,
    });
    assert.equal(badId.ok, false);
    assert.equal(badId.code, 'INVALID_APP_ID');

    const badSecret = await feishuControlPlugin.validateConfig!({ appId: 'cli_valid_01', appSecret: '' }, {
      env: {},
      gatewayConfig: gwCfg,
    });
    assert.equal(badSecret.ok, false);
    assert.equal(badSecret.code, 'INVALID_APP_SECRET');

    // 2. SSRF guard when no test fetchImpl is injected
    const ssrfRes = await feishuControlPlugin.validateConfig!(
      { appId: 'cli_valid_01', appSecret: makeSecret('2'), apiBase: 'http://169.254.169.254/latest' },
      { env: {}, gatewayConfig: gwCfg },
    );
    assert.equal(ssrfRes.ok, false);
    assert.equal(ssrfRes.code, 'INVALID_API_BASE');

    // 3. Invalid upstream credentials
    const secretBad = makeSecret('wrong');
    const invalidCreds = await feishuControlPlugin.validateConfig!(
      { appId: 'cli_valid_01', appSecret: secretBad },
      {
        env: {},
        gatewayConfig: gwCfg,
        fetchImpl: async () => jsonRes({ code: 10014, msg: `invalid secret ${secretBad}` }, 400),
      },
    );
    assert.equal(invalidCreds.ok, false);
    assert.equal(invalidCreds.status, 400);
    assert.equal(invalidCreds.code, 'CHANNEL_CREDENTIALS_INVALID');
    assert.equal(invalidCreds.error?.includes(secretBad), false, 'must never echo appSecret');

    // 4. Valid credentials succeed, default inboundMode to ws, and include bot metadata
    const secretGood = makeSecret('good');
    const valid = await feishuControlPlugin.validateConfig!(
      { appId: 'cli_valid_01', appSecret: secretGood },
      {
        env: {},
        gatewayConfig: gwCfg,
        fetchImpl: async (input) => {
          const url = String(input);
          if (url.includes('/tenant_access_token/')) {
            return jsonRes({ code: 0, tenant_access_token: 'tok_123', expire: 7200 });
          }
          if (url.includes('/bot/v3/info')) {
            return jsonRes({ code: 0, bot: { app_name: 'Demo Bot', open_id: 'ou_bot_demo' } });
          }
          throw new Error(`Unexpected URL: ${url}`);
        },
      },
    );
    assert.equal(valid.ok, true);
    assert.equal(valid.normalizedConfig?.inboundMode, 'ws');
    assert.equal(valid.normalizedConfig?.appId, 'cli_valid_01');
    assert.equal(valid.normalizedConfig?.appSecret, secretGood);
    assert.deepEqual(valid.meta, { appName: 'Demo Bot', botOpenId: 'ou_bot_demo' });
  });

  it('redacts vault and env configs without ever exposing secrets', () => {
    const secret = makeSecret('redact');
    const fromVault = feishuControlPlugin.redactConfig!(
      {
        appId: 'cli_red_01',
        appSecret: secret,
        inboundMode: 'ws',
        verificationToken: makeSecret('vtok'),
        encryptKey: makeSecret('ekey'),
      },
      { env: {} },
    );
    assert.equal(fromVault.configured, true);
    assert.equal(fromVault.fields.appId, 'cli_red_01');
    assert.equal(fromVault.fields.hasAppSecret, true);
    assert.equal(fromVault.fields.hasVerificationToken, true);
    assert.equal(fromVault.fields.hasEncryptKey, true);
    assert.equal(JSON.stringify(fromVault).includes(secret), false);

    const fromEnv = feishuControlPlugin.redactConfig!(null, {
      env: {
        LEAF_FEISHU_APP_ID: 'cli_env_red',
        LEAF_FEISHU_APP_SECRET: secret,
        LEAF_FEISHU_INBOUND_MODE: 'ws',
      },
    });
    assert.equal(fromEnv.configured, true);
    assert.equal(fromEnv.fields.appId, 'cli_env_red');
    assert.equal(fromEnv.fields.hasAppSecret, true);
    assert.equal(JSON.stringify(fromEnv).includes(secret), false);
  });

  it('exposes getPairingState command before DM pairing, flips to paired after /pair, and never leaks token in health()', async () => {
    const dir = tmp.mkTmp('leaf-feishu-pairstate-');
    const adapter = new FeishuAdapter({
      appId: 'cli_pair_state',
      appSecret: makeSecret('pair'),
      inboundMode: 'ws',
      dataDir: dir,
      stateDbPath: path.join(dir, 'gateway-im-state.db'),
      ackReactionEmoji: '',
      botOpenId: 'ou_bot_pair',
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.endsWith('/callback/ws/endpoint')) {
          return jsonRes({
            code: 0,
            data: {
              URL: 'wss://socket.invalid/ws?service_id=10001&ticket=t1',
              ClientConfig: { PingInterval: 120, ReconnectInterval: 60, ReconnectNonce: 0, ReconnectCount: 0 },
            },
          });
        }
        if (url.includes('/tenant_access_token/')) return jsonRes({ code: 0, tenant_access_token: 'tok', expire: 7200 });
        if (url.includes('/im/v1/messages')) return jsonRes({ code: 0, data: { message_id: 'om_reply' } });
        throw new Error(`Unexpected URL: ${url}`);
      },
    });
    adapters.push(adapter);

    await adapter.start(testAdapterContext);
    await waitFor(() => Boolean(sockets[0]?.sent.length));

    const before = adapter.getPairingState();
    assert.equal(before.required, true);
    assert.equal(before.paired, false);
    assert.match(String(before.command ?? ''), /^\/pair [0-9a-f]{32}$/);

    const token = before.command!.slice('/pair '.length);
    const diskToken = fs.readFileSync(path.join(dir, 'vault', 'feishu', 'cli_pair_state', 'pairing.token'), 'utf8').trim();
    assert.equal(token, diskToken);
    assert.equal(JSON.stringify(adapter.health()).includes(token), false, 'health() must never expose pairing token');

    // Complete pairing via DM `/pair <token>`
    const pairEvt = makeWebhookEvent({
      eventId: 'evt_pair_1',
      messageId: 'om_pair_1',
      chatId: 'oc_owner_dm_1',
      senderOpenId: 'ou_owner_real_1234',
      content: { text: before.command! },
    });
    await sockets[0]!.pushEvent(pairEvt);
    await waitFor(() => adapter.getPairingState().paired === true);

    const after = adapter.getPairingState();
    assert.equal(after.required, true);
    assert.equal(after.paired, true);
    assert.equal(after.command, undefined);
    assert.equal(after.ownerHint, 'ou_own***1234');
  });
});

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  ChannelVaultStore,
  GatewayChannelManager,
  ImAdapterRegistry,
  ImStateStore,
  listBuiltinChannelDescriptors,
} from '../../gateway/src/index.ts';
import {
  DingTalkPairingProvider,
  DINGTALK_REGISTRATION_BASE_URL,
  DINGTALK_REGISTRATION_SOURCE,
  dingtalkControlPlugin,
} from '../src/index.ts';

const scope = { instanceId: 'partner-a', dataDir: '/tmp/leaf-dt-pairing-a' } as const;

describe('DingTalk device pairing provider', () => {
  it('runs init -> begin -> poll (WAITING then SUCCESS) without exposing device_code', async () => {
    const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
    let pollCount = 0;
    const fakeSecret = ['dt', 'secret', 'runtime', '01'].join('-');
    const fakeDeviceCode = ['dt', 'device', 'opaque', 'code'].join('-');

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      requests.push({ url, body });

      if (url.endsWith('/app/registration/init')) {
        return new Response(
          JSON.stringify({ errcode: 0, errmsg: 'ok', nonce: 'nr_nonce_01', expires_in: 300 }),
          { status: 200 },
        );
      }
      if (url.endsWith('/app/registration/begin')) {
        return new Response(
          JSON.stringify({
            errcode: 0,
            errmsg: 'ok',
            device_code: fakeDeviceCode,
            user_code: 'ABCD-1234-EFGH',
            verification_uri: 'https://open-dev.dingtalk.com/openapp/registration/openClaw?source=DING_DWS_CLAW',
            verification_uri_complete:
              'https://open-dev.dingtalk.com/openapp/registration/openClaw?user_code=ABCD-1234-EFGH&source=DING_DWS_CLAW',
            expires_in: 7200,
            interval: 2,
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/app/registration/poll')) {
        pollCount += 1;
        if (pollCount === 1) {
          return new Response(JSON.stringify({ errcode: 0, errmsg: 'ok', status: 'WAITING' }), { status: 200 });
        }
        return new Response(
          JSON.stringify({
            errcode: 0,
            errmsg: 'ok',
            status: 'SUCCESS',
            client_id: 'ding_runtime_bot_01',
            client_secret: fakeSecret,
          }),
          { status: 200 },
        );
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const provider = new DingTalkPairingProvider({ fetchImpl, scope });
    const session = await provider.beginPairing();

    assert.equal(session.channel, 'dingtalk');
    assert.deepEqual(session.scope, scope);
    assert.equal(session.userCode, 'ABCD-1234-EFGH');
    assert.equal(session.intervalMs, 2000);
    assert.equal(
      session.verificationUri,
      'https://open-dev.dingtalk.com/openapp/registration/openClaw?user_code=ABCD-1234-EFGH&source=DING_DWS_CLAW',
    );
    assert.equal('deviceCode' in session, false);
    assert.equal(requests[0]?.url, `${DINGTALK_REGISTRATION_BASE_URL}/app/registration/init`);
    assert.deepEqual(requests[0]?.body, { source: DINGTALK_REGISTRATION_SOURCE });
    assert.equal(requests[1]?.url, `${DINGTALK_REGISTRATION_BASE_URL}/app/registration/begin`);
    assert.deepEqual(requests[1]?.body, { nonce: 'nr_nonce_01' });

    const pending = await provider.pollPairing(session.sessionId);
    assert.equal(pending.status, 'pending');
    assert.deepEqual(requests[2]?.body, { device_code: fakeDeviceCode });

    const authorized = await provider.pollPairing(session.sessionId);
    assert.equal(authorized.status, 'authorized');
    assert.equal(authorized.scope.instanceId, scope.instanceId);
    assert.equal(authorized.config?.clientId, 'ding_runtime_bot_01');
    assert.equal(authorized.config?.clientSecret, fakeSecret);
    assert.equal(authorized.config?.inboundMode, 'stream');

    // Session stays cached until commitCredentials() confirms configureChannel() succeeded.
    const cachedRetry = await provider.pollPairing(session.sessionId);
    assert.equal(cachedRetry.status, 'authorized');
    assert.equal(cachedRetry.config?.clientId, 'ding_runtime_bot_01');
    assert.equal(pollCount, 2, 'cached retry must not re-poll consumed upstream device_code');

    // Session is consumed once commitCredentials() completes.
    await provider.commitCredentials(session.sessionId, authorized.config!);
    const replay = await provider.pollPairing(session.sessionId);
    assert.equal(replay.status, 'expired');
  });

  it('classifies EXPIRED, cancelled FAIL (denied), and non-cancel FAIL (error) statuses cleanly', async () => {
    const statuses: Array<Record<string, unknown>> = [
      { errcode: 0, status: 'EXPIRED' },
      { errcode: 0, status: 'FAIL', fail_reason: 'User cancelled authorization' },
      { errcode: 0, status: 'FAIL', fail_reason: 'Org admin disabled app creation' },
    ];
    let idx = 0;
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith('/init')) {
        return new Response(JSON.stringify({ errcode: 0, nonce: `n-${idx}` }), { status: 200 });
      }
      if (url.endsWith('/begin')) {
        return new Response(
          JSON.stringify({
            errcode: 0,
            device_code: `dc-${idx}`,
            verification_uri_complete: 'https://open-dev.dingtalk.com/openapp/registration/openClaw?user_code=TEST',
            expires_in: 600,
            interval: 2,
          }),
          { status: 200 },
        );
      }
      const payload = statuses[idx]!;
      idx += 1;
      return new Response(JSON.stringify(payload), { status: 200 });
    };

    const provider = new DingTalkPairingProvider({ fetchImpl, scope });

    const s1 = await provider.beginPairing();
    const r1 = await provider.pollPairing(s1.sessionId);
    assert.equal(r1.status, 'expired');

    const s2 = await provider.beginPairing();
    const r2 = await provider.pollPairing(s2.sessionId);
    assert.equal(r2.status, 'denied');

    const s3 = await provider.beginPairing();
    const r3 = await provider.pollPairing(s3.sessionId);
    assert.equal(r3.status, 'error');
    assert.match(r3.error ?? '', /Org admin disabled app creation/);
  });

  it('rejects non-official registration base URLs when using default fetch (SSRF guard)', () => {
    assert.throws(
      () => new DingTalkPairingProvider({ scope, baseUrl: 'https://evil.example.com' }),
      /official DingTalk domain/,
    );
    assert.throws(
      () => new DingTalkPairingProvider({ scope, baseUrl: 'http://oapi.dingtalk.com' }),
      /must use HTTPS/,
    );
  });

  it('validates and redacts plugin config without exposing clientSecret', async () => {
    const fakeSecret = ['dt', 'secret', 'validate', '02'].join('-');
    const fetchImpl: typeof fetch = async (input) => {
      assert.equal(String(input), 'https://api.dingtalk.com/v1.0/oauth2/accessToken');
      return new Response(JSON.stringify({ accessToken: 'tok-live-1', expireIn: 7200 }), { status: 200 });
    };

    const res = await dingtalkControlPlugin.validateConfig!(
      { clientId: 'ding_app_01', clientSecret: fakeSecret },
      { env: {}, gatewayConfig: {} as any, fetchImpl },
    );
    assert.equal(res.ok, true);
    assert.equal(res.normalizedConfig?.clientId, 'ding_app_01');
    assert.equal(res.normalizedConfig?.clientSecret, fakeSecret);
    assert.equal(res.normalizedConfig?.inboundMode, 'stream');

    const redacted = dingtalkControlPlugin.redactConfig!(res.normalizedConfig ?? null, { env: {} });
    assert.equal(redacted.configured, true);
    assert.equal(redacted.fields.clientId, 'ding_app_01');
    assert.equal(redacted.fields.hasClientSecret, true);
    assert.equal('clientSecret' in redacted.fields, false);
  });

  it('registers as a built-in channel and completes GatewayChannelManager QR pairing -> vault -> disconnect', async () => {
    const descriptors = listBuiltinChannelDescriptors();
    assert.ok(descriptors.some((d) => d.id === 'dingtalk' && d.name === '@leaf/adapter-dingtalk'));

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-dt-mgr-'));
    const fakeSecret = ['dt', 'mgr', 'secret', '03'].join('-');
    let pollStep = 0;

    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith('/app/registration/init')) {
        return new Response(JSON.stringify({ errcode: 0, nonce: 'nr_mgr_1', expires_in: 300 }), { status: 200 });
      }
      if (url.endsWith('/app/registration/begin')) {
        return new Response(
          JSON.stringify({
            errcode: 0,
            device_code: ['mgr', 'device', 'code'].join('-'),
            user_code: 'MGR1-2345-ABCD',
            verification_uri_complete: 'https://open-dev.dingtalk.com/openapp/registration/openClaw?user_code=MGR1-2345-ABCD',
            expires_in: 7200,
            interval: 2,
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/app/registration/poll')) {
        pollStep += 1;
        if (pollStep === 1) {
          return new Response(JSON.stringify({ errcode: 0, status: 'WAITING' }), { status: 200 });
        }
        return new Response(
          JSON.stringify({
            errcode: 0,
            status: 'SUCCESS',
            client_id: 'ding_mgr_bot_01',
            client_secret: fakeSecret,
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/v1.0/oauth2/accessToken')) {
        return new Response(JSON.stringify({ accessToken: 'tok-mgr-1', expireIn: 7200 }), { status: 200 });
      }
      if (url.endsWith('/v1.0/gateway/connections/open')) {
        return new Response(JSON.stringify({ code: 'TEMPORARY', message: 'test stub' }), { status: 503 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const imStateStore = new ImStateStore(':memory:');
    try {
      const scope = { instanceId: 'partner-mgr', dataDir: tmpDir };
      const adapters = new ImAdapterRegistry({
        connectorScope: scope,
        sink: async () => ({ inboxSeq: 1, syncSeq: 1 }),
      });
      const vaultStore = new ChannelVaultStore(path.join(tmpDir, 'vault', 'channels.json'));
      let unregistered = '';
      const manager = new GatewayChannelManager({
        config: {
          settingsPath: path.join(tmpDir, 'settings.json'),
        } as any,
        env: {},
        store: {} as any,
        adapters,
        outbound: {
          wake: () => undefined,
          unregisterAdapter: () => undefined,
          onChannelUnregistered: (ch: string) => {
            unregistered = ch;
          },
        } as any,
        imStateStore,
        vaultStore,
        initialPlugins: [],
        skipAutoDiscoverPlugins: true,
        fetchImpl,
        isLiveWakeupActive: () => false,
        createAdapterContext: () => ({
          connectorScope: scope,
          onInbound: async () => ({ inboxSeq: 1, syncSeq: 1 }),
          resolveRoute: async () => ({ targetActorId: 'root', readUrgency: 'now' }),
        }),
        connectorScope: scope,
      });

      const session = await manager.beginPairing('dingtalk');
      assert.equal(session.userCode, 'MGR1-2345-ABCD');
      assert.equal(session.intervalMs, 2000);

      const pending = await manager.pollPairing('dingtalk', session.sessionId);
      assert.equal(pending.status, 'pending');

      const authorized = await manager.pollPairing('dingtalk', session.sessionId);
      assert.equal(authorized.status, 'authorized');
      assert.equal(authorized.channel?.id, 'dingtalk');
      assert.equal(authorized.channel?.mounted, true);
      assert.equal(authorized.channel?.source, 'vault');
      assert.equal(authorized.channel?.pairing?.required, true);
      assert.equal(authorized.channel?.pairing?.paired, false);
      assert.match(authorized.channel?.pairing?.command ?? '', /^\/pair [0-9a-f]{32}$/);
      assert.equal(vaultStore.getChannel('dingtalk')?.config.clientId, 'ding_mgr_bot_01');

      const disconnected = await manager.disconnectChannel('dingtalk');
      assert.equal(disconnected.mounted, false);
      assert.equal(unregistered, 'dingtalk');
      assert.equal(vaultStore.getChannel('dingtalk'), null);
    } finally {
      imStateStore.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

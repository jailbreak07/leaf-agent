import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  FeishuPairingProvider,
  FEISHU_APP_REGISTRATION_URL,
} from '../src/device-pairing.ts';

const scope = { instanceId: 'partner-a', dataDir: '/tmp/leaf-pairing-a' } as const;

describe('Feishu device pairing provider', () => {
  it('starts an RFC 8628 session and polls pending then authorized without exposing device code', async () => {
    const requests: Array<{ url: string; action: string; body: string }> = [];
    let pollCount = 0;
    const appSecret = ['app', 'secret', 'runtime'].join('-');
    const fetchImpl: typeof fetch = async (input, init) => {
      const body = String(init?.body ?? '');
      const action = new URLSearchParams(body).get('action') ?? '';
      requests.push({ url: String(input), action, body });
      if (action === 'begin') {
        return new Response(JSON.stringify({
          device_code: ['device', 'runtime'].join('-'),
          user_code: 'USER-CODE',
          verification_uri_complete: 'https://open.feishu.cn/page/cli?user_code=USER-CODE',
          expire_in: 120,
          interval: 1,
        }), { status: 200 });
      }
      pollCount += 1;
      if (pollCount === 1) return new Response(JSON.stringify({ error: 'authorization_pending' }), { status: 400 });
      return new Response(JSON.stringify({
        client_id: 'cli_' + 'runtime-id',
        client_secret: appSecret,
        user_info: { open_id: 'ou_' + 'runtime-owner' },
      }), { status: 200 });
    };

    const provider = new FeishuPairingProvider({ fetchImpl, scope });
    const session = await provider.beginPairing();
    assert.equal(session.channel, 'feishu');
    assert.deepEqual(session.scope, scope);
    assert.equal(session.userCode, 'USER-CODE');
    assert.equal('deviceCode' in session, false);
    assert.equal(requests[0]?.url, FEISHU_APP_REGISTRATION_URL);
    assert.equal(requests[0]?.action, 'begin');
    assert.equal(requests[0]?.body.includes('device-runtime'), false);

    const pending = await provider.pollPairing(session.sessionId);
    assert.equal(pending.status, 'pending');
    const authorized = await provider.pollPairing(session.sessionId);
    assert.equal(authorized.status, 'authorized');
    assert.equal(authorized.scope.instanceId, scope.instanceId);
    assert.equal(authorized.config?.appId, 'cli_runtime-id');
    assert.equal(authorized.config?.appSecret, appSecret);
    assert.equal(authorized.config?.ownerOpenId, 'ou_runtime-owner');
    assert.equal(requests[1]?.body.includes('device-runtime'), true);
  });

  it('expires an unknown or expired in-memory session without making an upstream request', async () => {
    let requests = 0;
    const provider = new FeishuPairingProvider({
      scope,
      fetchImpl: async () => {
        requests += 1;
        return new Response('{}', { status: 200 });
      },
    });
    const result = await provider.pollPairing('unknown-session');
    assert.equal(result.status, 'expired');
    assert.equal(requests, 0);
  });

  it('aborts hung upstream registration requests when timeoutMs elapses', async () => {
    let signalAborted = false;
    const provider = new FeishuPairingProvider({
      scope,
      timeoutMs: 40,
      fetchImpl: (_input, init) =>
        new Promise((_resolve, reject) => {
          const onAbort = () => {
            signalAborted = true;
            reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
          };
          if (init?.signal?.aborted) onAbort();
          else init?.signal?.addEventListener('abort', onAbort, { once: true });
        }),
    });

    await assert.rejects(() => provider.beginPairing(), /timed out/i);
    assert.equal(signalAborted, true);
  });

  it('caches authorized credentials across retries until commitCredentials consumes the session', async () => {
    let pollCalls = 0;
    const appSecret = ['app', 'secret', 'retry'].join('-');
    const provider = new FeishuPairingProvider({
      scope,
      fetchImpl: async (_input, init) => {
        const action = new URLSearchParams(String(init?.body ?? '')).get('action') ?? '';
        if (action === 'begin') {
          return new Response(
            JSON.stringify({
              device_code: ['dev', 'retry'].join('-'),
              user_code: 'RETRY-1',
              verification_uri_complete: 'https://open.feishu.cn/page/cli?user_code=RETRY-1',
              expire_in: 120,
              interval: 1,
            }),
            { status: 200 },
          );
        }
        pollCalls += 1;
        return new Response(
          JSON.stringify({
            client_id: 'cli_retry_1',
            client_secret: appSecret,
          }),
          { status: 200 },
        );
      },
    });

    const session = await provider.beginPairing();
    const first = await provider.pollPairing(session.sessionId);
    assert.equal(first.status, 'authorized');
    assert.equal(pollCalls, 1);

    // Retry poll before commitCredentials must reuse cached credentials without re-polling upstream.
    const second = await provider.pollPairing(session.sessionId);
    assert.equal(second.status, 'authorized');
    assert.equal(second.config?.appId, 'cli_retry_1');
    assert.equal(pollCalls, 1);

    await provider.commitCredentials(session.sessionId, first.config!);
    const afterCommit = await provider.pollPairing(session.sessionId);
    assert.equal(afterCommit.status, 'expired');
  });
});

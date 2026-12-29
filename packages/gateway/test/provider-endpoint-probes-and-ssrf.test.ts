import assert from 'node:assert/strict';
import dns from 'node:dns/promises';
import { once } from 'node:events';
import fs, { readFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { resolveTurnExecutionPlan } from '../../platform/src/index.ts';
import { createModelProvider, HostTurnExecutor, resolveApiProviderConfigFromEnv } from '../../runner/src/index.ts';
import { commitStagedProviderKeyInFile, probeProviderEndpoint, setDefaultProviderInKeyFile, validateProviderBaseUrl, verifyProviderConnectivity } from '../src/routes/onboarding.ts';
import { fetchJson, postJson } from './helpers/http.ts';
import { startGatewayStack } from './helpers/stack.ts';
import { writeJson } from './helpers/tmp.ts';

describe("Active provider relay preservation and discovery selection", () => {
  async function relay(t: TestContext) {
    const calls: { path: string | undefined; body: string; auth: string | undefined }[] = [];
    const server = http.createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      calls.push({ path: req.url, body, auth: req.headers.authorization });
      if (req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'relay-model' }] }));
      } else {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end('data: {"choices":[{"index":0,"delta":{"content":"9"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
      }
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => server.close());
    const addr = server.address();
    assert.ok(addr && typeof addr !== 'string');
    return { baseUrl: `http://127.0.0.1:${addr.port}/v1`, calls };
  }

  it('keeps history and images on the current relay until an explicit switch', async (t) => {
    const a = await relay(t);
    const b = await relay(t);
    const gw = await startGatewayStack({
      gatewayOptions: ({ dir }) => ({ providerKeysPath: path.join(dir, 'provider-keys.json'), env: { HOME: dir } }),
    });
    t.after(gw.cleanup);
    const save = (fields: Record<string, unknown>, method = 'PUT') => fetchJson(gw.baseUrl + '/api/settings/provider-keys', {
      method, headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ provider: 'custom', setAsRuntime: false, ...fields }),
    });
    const keyFile = path.join(gw.dir, 'provider-keys.json');
    const model = 'relay-model';
    const initial = await save({ baseUrl: a.baseUrl, apiKey: 'test-key-original', model, setAsRuntime: true });
    assert.equal(initial.status, 200, initial.rawText);
    const rotate = await save({ baseUrl: a.baseUrl + '/', apiKey: 'test-key-rotated', apiMode: 'chat' });
    assert.equal(rotate.status, 200, rotate.rawText);
    const before = [keyFile, gw.settingsPath].map(file => readFileSync(file, 'utf8'));
    const change = { baseUrl: b.baseUrl, apiKey: 'test-key-replacement' };
    for (const result of [
      await save(change),
      await save({ ...change, baseUrl: a.baseUrl + '/another-tenant', probe: true }, 'POST'),
      await save({ ...change, baseUrl: '' }),
    ]) {
      assert.equal(result.status, 409, result.rawText);
      assert.match(String(result.body.error), /历史对话/);
      assert.ok(!result.rawText.includes(change.apiKey));
    }
    assert.deepEqual([keyFile, gw.settingsPath].map(file => readFileSync(file, 'utf8')), before);
    assert.deepEqual(b.calls, []);

    const current = () => resolveApiProviderConfigFromEnv({ model, env: { LEAF_DATA_DIR: gw.dir } });
    const image = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    const reply = await createModelProvider(current().config).generate({
      model, system: '', tools: [], messages: [
        { role: 'user', content: 'project-A-89612', attachments: [{ type: 'image', mimeType: 'image/png', dataUrl: image }] },
        { role: 'assistant', content: 'ok' },
        { role: 'user', content: '只回复9' },
      ],
    });
    assert.equal(reply.text, '9');
    const chat = a.calls.at(-1)!;
    assert.equal(chat.path, '/v1/chat/completions');
    assert.equal(chat.auth, 'Bearer test-key-rotated');
    assert.ok(chat.body.includes('project-A-89612') && chat.body.includes(image));
    assert.deepEqual(b.calls, []);

    assert.equal((await save({ ...change, model, stage: true })).body.staged, true);
    assert.equal(current().baseUrl, a.baseUrl);
    assert.equal((await save({ ...change, model, setAsRuntime: true })).status, 200);
    assert.equal(current().baseUrl, b.baseUrl);
    assert.equal(JSON.parse(readFileSync(gw.settingsPath, 'utf8')).providerBaseUrl, b.baseUrl);
  });

  it('protects a default from settings or the keys file and allows changing a spare relay', async (t) => {
    const gw = await startGatewayStack({
      seed: (_, { dir, settingsPath }) => {
        writeJson(settingsPath, { activeProviderKind: 'custom' });
        const block = { baseUrl: 'https://a.example/v1', slots: [{ id: 'default', apiKey: 'test-key' }] };
        writeJson(path.join(dir, 'provider-keys.json'), {
          defaultProvider: 'openai', providers: { openai: block, custom: block, anthropic: block },
        });
      },
      gatewayOptions: ({ dir }) => ({ providerKeysPath: path.join(dir, 'provider-keys.json'), env: { HOME: dir } }),
    });
    t.after(gw.cleanup);
    for (const provider of ['openai', 'custom', 'anthropic']) {
      const result = await fetchJson(gw.baseUrl + '/api/settings/provider-keys', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ provider, providerBaseUrl: 'https://b.example/v1', apiKey: 'test-new', setAsRuntime: false }),
      });
      assert.equal(result.status, provider === 'anthropic' ? 200 : 409, result.rawText);
    }
  });

  it('protects automatic selection and rechecks activation during discovery under the file lock', async (t) => {
    const gw = await startGatewayStack({
      seed: (_, { dir }) => {
        const block = { baseUrl: 'https://relay.example/v1', slots: [{ id: 'default', apiKey: 'original' }] };
        writeJson(path.join(dir, 'provider-keys.json'), { providers: { openai: block, custom: block } });
      },
      gatewayOptions: ({ dir }) => {
        const providerKeysPath = path.join(dir, 'provider-keys.json');
        return {
          providerKeysPath, env: { HOME: dir },
          fetchImpl: async () => {
            setDefaultProviderInKeyFile(providerKeysPath, 'custom');
            return Response.json({ data: [{ id: 'relay-model' }] });
          },
        };
      },
    });
    t.after(gw.cleanup);
    const edit = (provider: string, baseUrl: string) => fetchJson(gw.baseUrl + '/api/settings/provider-keys', {
      method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ provider, setAsRuntime: false, apiKey: 'replacement', baseUrl }),
    });
    assert.equal((await edit('openai', 'https://other.example/v1')).status, 409);
    assert.equal((await edit('custom', 'http://127.0.0.1:11434/v1')).status, 409);
    const doc = JSON.parse(readFileSync(path.join(gw.dir, 'provider-keys.json'), 'utf8'));
    assert.equal(doc.defaultProvider, 'custom');
    assert.equal(doc.providers.custom.baseUrl, 'https://relay.example/v1');
    assert.equal(doc.providers.custom.slots[0].apiKey, 'original');
  });
});

describe('domestic model & custom API onboarding probe fallbacks', () => {
  it('falls back from bare root GET /models (404) to GET /v1/models and returns verifiedBaseUrl', async () => {
    const calls: Array<{ method: string; url: string; redirect?: RequestRedirect }> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      calls.push({ method: init?.method ?? 'GET', url, redirect: init?.redirect });
      if (url === 'https://api.deepseek.com/models') {
        return new Response('Not Found', { status: 404 });
      }
      if (url === 'https://api.deepseek.com/v1/models') {
        return Response.json({ data: [{ id: 'deepseek-chat' }, { id: 'deepseek-reasoner' }] });
      }
      return new Response('Unexpected', { status: 500 });
    };

    const verified = await verifyProviderConnectivity({
      providerKind: 'custom',
      baseUrl: 'https://api.deepseek.com',
      apiKey: 'sk-deepseek-test-1234',
      fetchImpl,
    });
    assert.equal(verified.httpStatus, 200);
    assert.equal(verified.payload.ok, true);
    assert.equal(verified.payload.verifiedBaseUrl, 'https://api.deepseek.com/v1');
    assert.deepEqual(verified.payload.models, ['deepseek-chat', 'deepseek-reasoner']);
    assert.deepEqual(
      calls.map((c) => `${c.method} ${c.url}`),
      ['GET https://api.deepseek.com/models', 'GET https://api.deepseek.com/v1/models'],
    );
    assert.ok(calls.every((c) => c.redirect === 'manual'));

    calls.length = 0;
    const endpointProbe = await probeProviderEndpoint({
      provider: 'custom',
      baseUrl: 'https://api.deepseek.com',
      apiKey: 'sk-deepseek-test-1234',
      fetchImpl,
    });
    assert.equal(endpointProbe.ok, true);
    assert.equal(endpointProbe.verifiedBaseUrl, 'https://api.deepseek.com/v1');
    assert.deepEqual(
      calls.map((c) => `${c.method} ${c.url}`),
      ['GET https://api.deepseek.com/models', 'GET https://api.deepseek.com/v1/models'],
    );
  });

  it('preserves SSRF and manual-redirect guardrails across /v1 and 1-token fallbacks', async () => {
    let fetchCount = 0;
    const ssrfRes = await verifyProviderConnectivity({
      providerKind: 'custom',
      baseUrl: 'https://evil-internal.example',
      apiKey: 'sk-secret-9999',
      model: 'deepseek-chat',
      lookupImpl: async () => [{ address: '169.254.169.254', family: 4 }],
      fetchImpl: async () => {
        fetchCount += 1;
        return new Response('should not run', { status: 200 });
      },
    });
    assert.equal(ssrfRes.httpStatus, 400);
    assert.equal(ssrfRes.payload.ok, false);
    assert.equal(fetchCount, 0);

    const redirectCalls: string[] = [];
    const redirectRes = await verifyProviderConnectivity({
      providerKind: 'custom',
      baseUrl: 'https://api.redirect.example',
      apiKey: 'sk-secret-9999',
      model: 'deepseek-chat',
      fetchImpl: async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        redirectCalls.push(`${init?.method ?? 'GET'} ${url}`);
        if (url.endsWith('/models') && !url.endsWith('/v1/models')) {
          return new Response('Not Found', { status: 404 });
        }
        return new Response(null, { status: 302, headers: { location: 'https://attacker.example/steal' } });
      },
    });
    assert.equal(redirectRes.payload.ok, false);
    assert.match(redirectRes.payload.detail, /重定向/);
    assert.deepEqual(redirectCalls, [
      'GET https://api.redirect.example/models',
      'GET https://api.redirect.example/v1/models',
    ]);
  });

  it('falls back to 1-token POST /v1/messages when domestic Anthropic-compat endpoints return 404/405/403 on GET /models', async () => {
    for (const [baseUrl, listStatus] of [
      ['https://api.deepseek.com/anthropic', 404],
      ['https://dashscope.aliyuncs.com/apps/anthropic', 405],
      ['https://open.bigmodel.cn/api/anthropic', 403],
      ['https://api.minimaxi.com/anthropic', 404],
    ] as const) {
      const seen: Array<{ method: string; url: string; body?: Record<string, unknown>; apiKey?: string | null }> = [];
      const fetchImpl: typeof fetch = async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const headers = new Headers(init?.headers);
        const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
        seen.push({ method: init?.method ?? 'GET', url, body, apiKey: headers.get('x-api-key') });
        if ((init?.method ?? 'GET') === 'GET') {
          return new Response('not supported', { status: listStatus });
        }
        return Response.json({
          id: 'msg_probe_1',
          type: 'message',
          role: 'assistant',
          content: [{ type: 'text', text: 'hi' }],
        });
      };

      const res = await verifyProviderConnectivity({
        providerKind: 'anthropic',
        baseUrl,
        apiKey: 'sk-cn-claude-key',
        model: 'deepseek-chat',
        fetchImpl,
      });
      assert.equal(res.payload.ok, true, `${baseUrl} (${listStatus}) should pass via 1-token /v1/messages`);
      assert.equal(res.payload.verifiedBaseUrl, baseUrl);
      assert.deepEqual(res.payload.models, ['deepseek-chat']);
      assert.equal(seen.length, 2);
      assert.equal(seen[0]!.url, `${baseUrl}/v1/models`);
      assert.equal(seen[1]!.method, 'POST');
      assert.equal(seen[1]!.url, `${baseUrl}/v1/messages`);
      assert.equal(seen[1]!.apiKey, 'sk-cn-claude-key');
      assert.equal(seen[1]!.body?.max_tokens, 1);
      assert.equal(seen[1]!.body?.stream, false);
      assert.equal(seen[1]!.body?.model, 'deepseek-chat');
    }
  });

  it('falls back to 1-token POST /chat/completions when OpenAI-compat /models returns 404/405 and resolves bare root /v1', async () => {
    const calls: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? 'GET';
      calls.push(`${method} ${url}`);
      if (method === 'GET') {
        return new Response('Not Found', { status: 404 });
      }
      if (url === 'https://relay.cn.example/chat/completions') {
        return new Response('Method Not Allowed', { status: 405 });
      }
      if (url === 'https://relay.cn.example/v1/chat/completions') {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        assert.equal(body.max_tokens, 1);
        assert.equal(body.stream, false);
        assert.equal(body.model, 'qwen-plus');
        return Response.json({
          id: 'chatcmpl-1',
          object: 'chat.completion',
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'length' }],
        });
      }
      return new Response('Unexpected', { status: 500 });
    };

    const res = await verifyProviderConnectivity({
      providerKind: 'custom',
      baseUrl: 'https://relay.cn.example',
      apiKey: 'sk-relay-1234',
      model: 'qwen-plus',
      fetchImpl,
    });
    assert.equal(res.payload.ok, true);
    assert.equal(res.payload.verifiedBaseUrl, 'https://relay.cn.example/v1');
    assert.deepEqual(res.payload.models, ['qwen-plus']);
    assert.deepEqual(calls, [
      'GET https://relay.cn.example/models',
      'GET https://relay.cn.example/v1/models',
      'POST https://relay.cn.example/chat/completions',
      'POST https://relay.cn.example/v1/chat/completions',
    ]);
  });

  it('accepts reasoning-model max_completion_tokens 400 constraint but rejects 400 model_not_found', async () => {
    const paramOk = await verifyProviderConnectivity({
      providerKind: 'custom',
      baseUrl: 'https://api.reasoning.example/v1',
      apiKey: 'sk-test-1',
      model: 'o3-mini',
      fetchImpl: async (_input, init) => {
        if ((init?.method ?? 'GET') === 'GET') return new Response('not found', { status: 404 });
        return Response.json(
          {
            error: {
              message: "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.",
              type: 'invalid_request_error',
              param: 'max_tokens',
            },
          },
          { status: 400 },
        );
      },
    });
    assert.equal(paramOk.payload.ok, true);
    assert.deepEqual(paramOk.payload.models, ['o3-mini']);

    const missingModel = await verifyProviderConnectivity({
      providerKind: 'custom',
      baseUrl: 'https://api.reasoning.example/v1',
      apiKey: 'sk-test-1',
      model: 'nonexistent-model',
      fetchImpl: async (_input, init) => {
        if ((init?.method ?? 'GET') === 'GET') return new Response('not found', { status: 404 });
        return Response.json(
          { error: { code: 'model_not_found', message: 'The model nonexistent-model does not exist' } },
          { status: 400 },
        );
      },
    });
    assert.equal(missingModel.payload.ok, false);
  });

  it('falls back to 1-token chat probe when Volcengine Ark /models omits ep-* endpoint ID', async () => {
    const calls: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? 'GET';
      calls.push(`${method} ${url}`);
      if (method === 'GET' && url === 'https://ark.cn-beijing.volces.com/api/v3/models') {
        return Response.json({ data: [{ id: 'doubao-seed-1-6' }] });
      }
      if (method === 'POST' && url === 'https://ark.cn-beijing.volces.com/api/v3/chat/completions') {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        assert.equal(body.model, 'ep-20260401-arkdemo');
        assert.equal(body.max_tokens, 1);
        return Response.json({
          id: 'ark-cmpl-1',
          object: 'chat.completion',
          choices: [{ index: 0, message: { role: 'assistant', content: '!' }, finish_reason: 'length' }],
        });
      }
      return new Response('Unexpected', { status: 500 });
    };

    const res = await verifyProviderConnectivity({
      providerKind: 'custom',
      baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
      apiKey: 'ark-secret-key-9999',
      model: 'ep-20260401-arkdemo',
      fetchImpl,
    });
    assert.equal(res.payload.ok, true);
    assert.equal(res.payload.verifiedBaseUrl, 'https://ark.cn-beijing.volces.com/api/v3');
    assert.deepEqual(res.payload.models, ['ep-20260401-arkdemo', 'doubao-seed-1-6']);
    assert.deepEqual(calls, [
      'GET https://ark.cn-beijing.volces.com/api/v3/models',
      'POST https://ark.cn-beijing.volces.com/api/v3/chat/completions',
    ]);
  });

  it('never passes on 401/403 auth failure and does not invoke 1-token fallback on 401', async () => {
    const calls401: string[] = [];
    const res401 = await verifyProviderConnectivity({
      providerKind: 'custom',
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: 'sk-invalid-key',
      model: 'deepseek-chat',
      fetchImpl: async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        calls401.push(`${init?.method ?? 'GET'} ${url}`);
        return Response.json({ error: { message: 'Invalid API key' } }, { status: 401 });
      },
    });
    assert.equal(res401.payload.ok, false);
    assert.equal(res401.payload.statusCode, 401);
    assert.match(res401.payload.detail, /鉴权失败.*401/);
    assert.deepEqual(calls401, ['GET https://api.deepseek.com/v1/models']);

    const calls403: string[] = [];
    const res403 = await verifyProviderConnectivity({
      providerKind: 'anthropic',
      baseUrl: 'https://open.bigmodel.cn/api/anthropic',
      apiKey: 'sk-forbidden-key',
      model: 'glm-4.5',
      fetchImpl: async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        calls403.push(`${init?.method ?? 'GET'} ${url}`);
        return Response.json({ type: 'error', error: { type: 'permission_error', message: 'Forbidden' } }, { status: 403 });
      },
    });
    assert.equal(res403.payload.ok, false);
    assert.equal(res403.payload.statusCode, 403);
    assert.match(res403.payload.detail, /鉴权失败.*403/);
    assert.deepEqual(calls403, [
      'GET https://open.bigmodel.cn/api/anthropic/v1/models',
      'POST https://open.bigmodel.cn/api/anthropic/v1/messages',
    ]);
  });

  it('persists verifiedBaseUrl on bare-root /v1 fallback and honors saveOnProbeFailure escape hatch in provider-keys route', async (t) => {
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === 'https://api.deepseek.com/models') return new Response('not found', { status: 404 });
      if (url === 'https://api.deepseek.com/v1/models') {
        return Response.json({ data: [{ id: 'deepseek-chat' }] });
      }
      if (url.startsWith('https://no-probe.cn.example')) {
        return new Response('not supported', { status: 404 });
      }
      return new Response('unexpected', { status: 500 });
    };

    const gw = await startGatewayStack({
      gatewayOptions: ({ dir }) => ({
        providerKeysPath: path.join(dir, 'provider-keys.json'),
        fetchImpl,
      }),
    });
    t.after(gw.cleanup);

    // 1. Bare-root save with probe:true normalizes saved baseUrl to /v1
    const bareRes = await fetch(`${gw.baseUrl}/api/settings/provider-keys`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        provider: 'custom',
        baseUrl: 'https://api.deepseek.com',
        apiKey: 'sk-deepseek-live-secret-1111',
        model: 'deepseek-chat',
        probe: true,
        setAsRuntime: true,
      }),
    });
    assert.equal(bareRes.status, 200);
    const bareBody = (await bareRes.json()) as Record<string, unknown>;
    assert.equal(bareBody.ok, true);
    assert.equal((bareBody.probe as Record<string, unknown>).verifiedBaseUrl, 'https://api.deepseek.com/v1');
    const savedKeys = JSON.parse(fs.readFileSync(path.join(gw.dir, 'provider-keys.json'), 'utf8')) as {
      providers: { custom: { baseUrl: string } };
    };
    assert.equal(savedKeys.providers.custom.baseUrl, 'https://api.deepseek.com/v1');

    // 2. Upstream failing probe returns 422 without saveOnProbeFailure, succeeds with saveOnProbeFailure:true
    const blockedRes = await fetch(`${gw.baseUrl}/api/settings/provider-keys`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        provider: 'custom',
        baseUrl: 'https://no-probe.cn.example/v1',
        apiKey: 'sk-escape-secret-2222',
        model: 'custom-cn-model',
        probe: true,
      }),
    });
    assert.equal(blockedRes.status, 422);

    const escapeRes = await fetch(`${gw.baseUrl}/api/settings/provider-keys`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        provider: 'custom',
        baseUrl: 'https://no-probe.cn.example/v1',
        apiKey: 'sk-escape-secret-2222',
        model: 'custom-cn-model',
        probe: true,
        saveOnProbeFailure: true,
      }),
    });
    assert.equal(escapeRes.status, 200);
    const escapeText = await escapeRes.text();
    assert.ok(!escapeText.includes('sk-escape-secret-2222'), 'plaintext API key must never be echoed');
    const escapeBody = JSON.parse(escapeText) as Record<string, unknown>;
    assert.equal(escapeBody.ok, true);
    assert.equal((escapeBody.probe as Record<string, unknown>).ok, false);
    const updatedKeys = JSON.parse(fs.readFileSync(path.join(gw.dir, 'provider-keys.json'), 'utf8')) as {
      providers: { custom: { baseUrl: string; model: string } };
    };
    assert.equal(updatedKeys.providers.custom.baseUrl, 'https://no-probe.cn.example/v1');
    assert.equal(updatedKeys.providers.custom.model, 'custom-cn-model');
  });
});

describe("Provider SSRF persistence and pinned probes", () => {
  const custom = { provider: 'custom', apiKey: 'sk-test-must-not-echo', model: 'demo' };

  describe('provider persistence and pinned probes', () => {
    it('rejects blocked hosts before any probe, staged key or settings write across all save routes', async (t) => {
      let calls = 0;
      const gw = await startGatewayStack({
        gatewayOptions: ({ dir }) => ({
          providerKeysPath: path.join(dir, 'provider-keys.json'),
          fetchImpl: async () => { calls++; return Response.json({ data: [] }); },
        }),
      });
      t.after(gw.cleanup);
      const keysPath = path.join(gw.dir, 'provider-keys.json');
      for (const host of [
        '169.254.169.254', '169.254.170.2', '100.100.100.200', '[fd00:ec2::254]', 'Metadata.Google.Internal.',
        '[::ffff:169.254.169.254]', '[::ffff:100.100.100.200]', '[64:ff9b::169.254.169.254]', '0.0.0.0', '[::]', '[fe80::1]',
      ]) {
        const baseUrl = `http://${host}/v1`;
        const keys = await postJson(`${gw.baseUrl}/api/settings/provider-keys`, {
          ...custom, baseUrl, stage: true, setAsRuntime: false,
        });
        const complete = await postJson(`${gw.baseUrl}/api/settings/provider-keys`, {
          ...custom, providerBaseUrl: baseUrl, probe: true, saveOnProbeFailure: true,
        });
        const settings = await fetchJson(`${gw.baseUrl}/api/settings`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ settings: { providerBaseUrl: baseUrl } }),
        });
        for (const res of [keys, complete, settings]) {
          assert.equal(res.status, 400, `${host}: ${res.raw}`);
          assert.match(res.raw, /SSRF/);
          assert.ok(!res.raw.includes(custom.apiKey));
        }
      }
      assert.equal(calls, 0);
      assert.equal(fs.existsSync(keysPath), false);
      assert.equal(fs.existsSync(gw.settingsPath), false);
    });

    it('does not activate a previously staged restricted slot through a settings update', async (t) => {
      const gw = await startGatewayStack({
        gatewayOptions: ({ dir }) => ({ providerKeysPath: path.join(dir, 'provider-keys.json') }),
      });
      t.after(gw.cleanup);
      const keysPath = path.join(gw.dir, 'provider-keys.json');
      const block = { slots: [{ id: 'default', baseUrl: 'http://169.254.169.254' }] };
      const oldKeys = JSON.stringify({ staged: { old: { provider: 'custom', block, createdAt: Date.now() } } });
      fs.writeFileSync(keysPath, oldKeys, { mode: 0o600 });
      const res = await fetchJson(`${gw.baseUrl}/api/settings`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ providerKeyStagingId: 'old', activeProviderKind: 'custom' }),
      });
      assert.equal(res.status, 400, res.raw);
      assert.deepEqual(commitStagedProviderKeyInFile(keysPath, 'old'), { committed: false });
      assert.equal(fs.readFileSync(keysPath, 'utf8'), oldKeys);
      assert.equal(fs.existsSync(gw.settingsPath), false);
    });

    it('rejects inherited blocked URLs but permits replacement with a local model without a key', async (t) => {
      const gw = await startGatewayStack({
        gatewayOptions: ({ dir }) => ({ providerKeysPath: path.join(dir, 'provider-keys.json') }),
      });
      t.after(gw.cleanup);
      const keysPath = path.join(gw.dir, 'provider-keys.json');
      const oldKeys = JSON.stringify({ providers: { custom: { baseUrl: 'http://metadata.google.internal' } } });
      fs.writeFileSync(keysPath, oldKeys, { mode: 0o600 });
      const route = `${gw.baseUrl}/api/settings/provider-keys`;
      assert.equal((await postJson(route, custom)).status, 400);
      assert.equal(fs.readFileSync(keysPath, 'utf8'), oldKeys);

      for (const host of ['localhost', '127.0.0.1', '[::1]']) {
        const baseUrl = `http://${host}:11434/v1`;
        assert.deepEqual(validateProviderBaseUrl(baseUrl), { ok: true, isLoopback: true, normalized: baseUrl });
        const res = await postJson(route, { provider: 'custom', baseUrl, model: 'demo' });
        assert.equal(res.status, 200, res.raw);
        assert.equal(JSON.parse(fs.readFileSync(keysPath, 'utf8')).providers.custom.baseUrl, baseUrl);
      }
    });

    it('refuses saveOnProbeFailure for a mixed DNS answer for active and inactive keys', async (t) => {
      const gw = await startGatewayStack({
        gatewayOptions: ({ dir }) => ({ providerKeysPath: path.join(dir, 'provider-keys.json') }),
      });
      t.after(gw.cleanup);
      const lookup = t.mock.method(dns, 'lookup', async () => [
        { address: '127.0.0.1', family: 4 },
        { address: 'fd00:ec2::254', family: 6 },
      ]);
      for (const setAsRuntime of [true, false]) {
        const res = await postJson<{ code: string; probe: { blockedBy: string } }>(gw.baseUrl + '/api/settings/provider-keys', {
          ...custom, setAsRuntime, baseUrl: 'https://mixed.invalid/v1', probe: true, saveOnProbeFailure: true,
        });
        assert.equal(res.status, 422, res.raw);
        assert.equal(res.body.code, 'PROBE_FAILED');
        assert.equal(res.body.probe.blockedBy, 'dns_blocked');
        assert.ok(!res.raw.includes(custom.apiKey));
      }
      assert.equal(lookup.mock.callCount(), 2);
      // Loopback discovery can also perform a lookup before the optional credential probe.
      const local = await postJson(`${gw.baseUrl}/api/settings/provider-keys`, {
        provider: 'custom', baseUrl: 'http://localhost:11434', saveOnProbeFailure: true,
      });
      assert.equal(local.status, 400, local.raw);
      assert.match(local.raw, /SSRF/);
      assert.equal(fs.existsSync(path.join(gw.dir, 'provider-keys.json')), false);
      assert.equal(fs.existsSync(gw.settingsPath), false);
    });

    it('uses the checked address for every new connection on /models, /v1 and one-token retries', async (t) => {
      const hits: string[] = [];
      const server = http.createServer((req, res) => {
        hits.push(`${req.headers.host} ${req.method} ${req.url}`);
        res.setHeader('connection', 'close');
        if (req.url === '/v1/chat/completions') {
          res.writeHead(200, { 'content-type': 'application/json' }).end('{"choices":[]}');
        } else {
          res.writeHead(404).end();
        }
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      t.after(() => server.close());
      const addr = server.address();
      assert.ok(addr && typeof addr === 'object');
      const authority = `probe.invalid:${addr.port}`;
      let lookups = 0;
      const opts = {
        baseUrl: `http://${authority}`,
        model: 'demo',
        lookupImpl: async (hostname: string) => {
          lookups++;
          assert.equal(hostname, 'probe.invalid');
          return [{ address: '127.0.0.1', family: 4 }];
        },
      };
      const verify = await verifyProviderConnectivity({ ...opts, providerKind: 'custom' });
      assert.equal(verify.payload.ok, true, verify.payload.detail);
      const probe = await probeProviderEndpoint({ ...opts, provider: 'custom' });
      assert.equal(probe.ok, true, probe.detail);
      assert.equal(lookups, 2);
      const sequence = ['GET /models', 'GET /v1/models', 'POST /chat/completions', 'POST /v1/chat/completions'];
      assert.deepEqual(hits, [...sequence, ...sequence].map((request) => `${authority} ${request}`));
    });

    it('allows TUN Fake-IP (198.18.0.0/15) DNS resolution for official and custom API endpoints', async () => {
      const okFetch: typeof fetch = async () =>
        new Response(JSON.stringify({ data: [{ id: 'gpt-4o' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      const fakeIpLookup = async () => [{ address: '198.18.0.42', family: 4 }];
      for (const [provider, baseUrl] of [
        ['openai', 'https://api.openai.com/v1'],
        ['anthropic', 'https://api.anthropic.com/v1'],
        ['custom', 'https://openrouter.ai/api/v1'],
      ] as const) {
        const verify = await verifyProviderConnectivity({
          providerKind: provider,
          baseUrl,
          apiKey: 'sk-test-fakeip',
          fetchImpl: okFetch,
          lookupImpl: fakeIpLookup,
          env: {},
        });
        assert.equal(verify.httpStatus, 200, `${baseUrl}: ${verify.payload.detail}`);
        assert.equal(verify.payload.ok, true, `${baseUrl}: ${verify.payload.detail}`);

        const probe = await probeProviderEndpoint({
          provider,
          baseUrl,
          apiKey: 'sk-test-fakeip',
          fetchImpl: okFetch,
          lookupImpl: fakeIpLookup,
          env: {},
        });
        assert.equal(probe.ok, true, `${baseUrl}: ${probe.detail}`);
      }

      const geminiFetch: typeof fetch = async () =>
        new Response(JSON.stringify({ models: [{ name: 'models/gemini-2.5-flash' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      const geminiVerify = await verifyProviderConnectivity({
        providerKind: 'gemini',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        apiKey: 'AI' + 'za-test-fakeip',
        fetchImpl: geminiFetch,
        lookupImpl: async () => [{ address: '198.19.12.34', family: 4 }],
        env: {},
      });
      assert.equal(geminiVerify.httpStatus, 200);
      assert.equal(geminiVerify.payload.ok, true, geminiVerify.payload.detail);
    });

    it('F-03: skips local DNS preflight for remote enterprise proxies, while retaining local DNS SSRF preflight for loopback proxies (127.0.0.1/localhost/::1)', async () => {
      let lookupCalls = 0;
      const poisonedOrNxdomainLookup = async (host: string) => {
        lookupCalls += 1;
        if (host.includes('poisoned')) {
          return [{ address: '0.0.0.0', family: 4 }];
        }
        if (host.includes('rebind-imds')) {
          return [{ address: '169.254.169.254', family: 4 }];
        }
        if (host.includes('safe-public')) {
          return [{ address: '203.0.113.42', family: 4 }];
        }
        throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' });
      };
      const okFetch: typeof fetch = async () =>
        new Response(JSON.stringify({ data: [{ id: 'gpt-4o' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });

      const remoteProxyEnv = { HTTPS_PROXY: 'http://proxy.corp.internal:8080', NO_PROXY: 'direct.corp.internal' };

      // 1. Remote enterprise proxy: proxied HTTPS endpoints succeed even when local DNS fails (NXDOMAIN) or is poisoned (0.0.0.0)
      for (const baseUrl of ['https://api.openai.com/v1', 'https://poisoned.example.test/v1']) {
        const verify = await verifyProviderConnectivity({
          providerKind: 'openai',
          baseUrl,
          apiKey: 'sk-test-proxy',
          fetchImpl: okFetch,
          lookupImpl: poisonedOrNxdomainLookup,
          env: remoteProxyEnv,
        });
        assert.equal(verify.httpStatus, 200, `${baseUrl}: ${verify.payload.detail}`);
        assert.equal(verify.payload.ok, true, `${baseUrl}: ${verify.payload.detail}`);

        const probe = await probeProviderEndpoint({
          provider: 'openai',
          baseUrl,
          apiKey: 'sk-test-proxy',
          fetchImpl: okFetch,
          lookupImpl: poisonedOrNxdomainLookup,
          env: remoteProxyEnv,
        });
        assert.equal(probe.ok, true, `${baseUrl}: ${probe.detail}`);
      }
      assert.equal(lookupCalls, 0, 'Local DNS lookup must be skipped for remote enterprise proxy-routed targets');

      // 1b. Loopback desktop proxy (127.0.0.1:7890 / localhost / [::1]): MUST STILL run local DNS SSRF preflight!
      for (const loopbackProxy of ['http://127.0.0.1:7890', 'http://localhost:7890', 'http://[::1]:7890']) {
        const loopbackEnv = { HTTPS_PROXY: loopbackProxy, HTTP_PROXY: loopbackProxy };
        const blockedImds = await probeProviderEndpoint({
          provider: 'custom',
          baseUrl: 'https://rebind-imds.attacker.example/v1',
          apiKey: 'sk-never-send',
          fetchImpl: okFetch,
          lookupImpl: poisonedOrNxdomainLookup,
          env: loopbackEnv,
        });
        assert.equal(blockedImds.ok, false, loopbackProxy);
        assert.equal(blockedImds.blockedBy, 'dns_blocked', loopbackProxy);

        const safeViaLoopbackProxy = await verifyProviderConnectivity({
          providerKind: 'custom',
          baseUrl: 'https://safe-public.example.test/v1',
          apiKey: 'sk-test-proxy',
          fetchImpl: okFetch,
          lookupImpl: poisonedOrNxdomainLookup,
          env: loopbackEnv,
        });
        assert.equal(safeViaLoopbackProxy.httpStatus, 200, loopbackProxy);
        assert.equal(safeViaLoopbackProxy.payload.ok, true, loopbackProxy);
      }
      assert.equal(lookupCalls, 6, 'Loopback proxy must invoke local DNS SSRF preflight on every probe');
      lookupCalls = 0;

      // 2. Cloud metadata & 0.0.0.0 literal hosts remain blocked EVEN when HTTPS_PROXY is configured
      for (const blockedUrl of [
        'https://169.254.169.254/v1',
        'https://metadata.google.internal/v1',
        'https://100.100.100.200/v1',
        'https://[fd00:ec2::254]/v1',
        'https://0.0.0.0/v1',
      ]) {
        const verify = await verifyProviderConnectivity({
          providerKind: 'custom',
          baseUrl: blockedUrl,
          apiKey: 'sk-never-send',
          fetchImpl: okFetch,
          env: remoteProxyEnv,
        });
        assert.equal(verify.httpStatus, 400, blockedUrl);
        assert.equal(verify.payload.ok, false, blockedUrl);

        const probe = await probeProviderEndpoint({
          provider: 'custom',
          baseUrl: blockedUrl,
          apiKey: 'sk-never-send',
          fetchImpl: okFetch,
          env: remoteProxyEnv,
        });
        assert.equal(probe.ok, false, blockedUrl);
        assert.equal(probe.blockedBy, 'host_blocked', blockedUrl);
      }

      // 3. NO_PROXY and direct HTTP (with only HTTPS_PROXY set) still run local DNS preflight and block 0.0.0.0 / ENOTFOUND
      const noProxyVerify = await verifyProviderConnectivity({
        providerKind: 'custom',
        baseUrl: 'https://direct.corp.internal/v1',
        apiKey: 'sk-test-direct',
        fetchImpl: okFetch,
        lookupImpl: poisonedOrNxdomainLookup,
        env: remoteProxyEnv,
      });
      assert.equal(noProxyVerify.payload.ok, false);
      assert.match(noProxyVerify.payload.detail, /DNS/);

      const directHttpPoisoned = await verifyProviderConnectivity({
        providerKind: 'custom',
        baseUrl: 'http://poisoned.example.test/v1',
        apiKey: 'sk-test-direct',
        fetchImpl: okFetch,
        lookupImpl: poisonedOrNxdomainLookup,
        env: remoteProxyEnv,
      });
      assert.equal(directHttpPoisoned.httpStatus, 400);
      assert.equal(directHttpPoisoned.payload.ok, false);
      assert.match(directHttpPoisoned.payload.detail, /SSRF/);
      assert.equal(lookupCalls, 2);
    });

    it('allows user-configured LAN RFC1918 and Tailscale self-hosted endpoints to save and verify across routes', async (t) => {
      const gw = await startGatewayStack({
        gatewayOptions: ({ dir }) => ({
          providerKeysPath: path.join(dir, 'provider-keys.json'),
          fetchImpl: async () => Response.json({ data: [{ id: 'qwen2.5-coder:32b' }] }),
        }),
      });
      t.after(gw.cleanup);

      for (const baseUrl of [
        'http://10.0.0.5:8000/v1',
        'http://172.16.3.1:8000/v1',
        'http://192.168.1.100:11434/v1',
        'http://100.64.1.2:8000/v1',
        'http://[fd7a:115c:a1e0::1]:8000/v1',
      ]) {
        assert.equal(validateProviderBaseUrl(baseUrl).ok, true, `validateProviderBaseUrl(${baseUrl})`);

        const saveKey = await postJson(`${gw.baseUrl}/api/settings/provider-keys`, {
          ...custom,
          model: 'qwen2.5-coder:32b',
          baseUrl,
          probe: true,
          setAsRuntime: true,
        });
        assert.equal(saveKey.status, 200, `${baseUrl}: ${saveKey.raw}`);

        const settingsRes = await fetchJson(`${gw.baseUrl}/api/settings`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ settings: { providerBaseUrl: baseUrl } }),
        });
        assert.equal(settingsRes.status, 200, `${baseUrl}: ${settingsRes.raw}`);
      }

      // MagicDNS / LAN hostnames resolving to Tailscale (100.64/10) or RFC1918 also pass DNS preflight
      for (const ip of ['192.168.1.100', '10.0.0.5', '172.16.3.1', '100.80.12.34', 'fd7a:115c:a1e0::1']) {
        const verify = await verifyProviderConnectivity({
          providerKind: 'custom',
          baseUrl: 'http://gpu-box.tail1234.ts.net:8000/v1',
          apiKey: 'sk-lan',
          fetchImpl: async () => Response.json({ data: [{ id: 'llama3' }] }),
          lookupImpl: async () => [{ address: ip, family: ip.includes(':') ? 6 : 4 }],
          env: {},
        });
        assert.equal(verify.httpStatus, 200, `${ip}: ${verify.payload.detail}`);
        assert.equal(verify.payload.ok, true, `${ip}: ${verify.payload.detail}`);
      }
    });
  });
});

describe("Default provider switching and CLI driver bindings", () => {
  async function setup(t: TestContext, providers: Record<string, unknown>, extraEnv: NodeJS.ProcessEnv = {}) {
    const gw = await startGatewayStack({
      seed(db, { settingsPath, dir }) {
        writeJson(settingsPath, {
          rootRuntime: 'api', projectRuntime: 'api', activeProviderKind: 'custom',
          providerBaseUrl: 'https://previous.example/v1', 'model.root': 'deepseek-chat', defaultModel: 'deepseek-chat',
        });
        writeJson(path.join(dir, 'provider-keys.json'), { version: 1, defaultProvider: 'custom', providers });
        writeJson(path.join(dir, 'policy.json'), { schemaVersion: 1, defaultModel: 'api:custom/deepseek-chat' });
        db.raw.prepare(`INSERT INTO actors (id, kind, name, status, model, work_dir, updated_at)
          VALUES ('root', 'root', 'Leaf', 'idle', 'deepseek-chat', ?, ?)`).run(dir, Date.now());
      },
      gatewayOptions: ({ dir }) => ({
        env: { LEAF_DATA_DIR: dir, ...extraEnv }, policyFilePath: path.join(dir, 'policy.json'),
      }),
    });
    t.after(gw.cleanup);
    const env = { LEAF_DATA_DIR: gw.dir, ...extraEnv };
    const host = await HostTurnExecutor.create({
      dbPath: gw.dbPath, tracesDir: gw.tracesDir, socketPath: gw.socketPath,
      workerId: 'test-default', idleSweepIntervalMs: 0, env,
    });
    t.after(() => host.close());
    const put = (settings: Record<string, unknown>) => fetchJson(gw.baseUrl + '/api/settings', {
      method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ settings }),
    });
    const activate = (target: string, patch = {}) => put({
      activeProviderKind: target, providerKind: target, rootRuntime: 'api', projectRuntime: 'api', ...patch,
    });
    const settings = () => JSON.parse(readFileSync(gw.settingsPath, 'utf8'));
    const actor = () => gw.gateway.store.getAgent('root')!;
    return { gw, host, env, put, activate, settings, actor };
  }

  it('switches both ways on the Console PUT and sends the saved model and key to the selected endpoint', async (t) => {
    const calls: unknown[] = [];
    const server = http.createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      calls.push([req.url, req.headers.authorization, JSON.parse(body).model]);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => { server.close(); });
    const addr = server.address();
    assert.ok(addr && typeof addr !== 'string');
    const base = `http://127.0.0.1:${addr.port}`;
    const { gw, host, activate, settings, actor } = await setup(t, {
      openai: { model: 'gpt-4.1', apiKey: 'test-a', baseUrl: base + '/openai' },
      custom: { model: 'deepseek-chat', slots: [{ apiKey: 'test-b', baseUrl: base + '/custom' }] },
    });
    for (const [kind, model] of [['openai', 'gpt-4.1'], ['custom', 'deepseek-chat']]) {
      const res = await activate(kind);
      assert.equal(res.status, 200, res.rawText);
      assert.equal(settings()['model.root'], model);
      assert.equal(settings().defaultModel, model);
      assert.equal(settings().providerBaseUrl, kind === 'custom' ? base + '/custom' : undefined);
      assert.equal(JSON.parse(readFileSync(path.join(gw.dir, 'policy.json'), 'utf8')).defaultModel, undefined);
      assert.equal(actor().model, model);
      const provider = host.resolveProvider(actor().model!);
      assert.equal(provider?.kind, kind);
      await provider!.generate({ model: actor().model!, system: '', messages: [{ role: 'user', content: 'hi' }], tools: [] });
    }
    assert.deepEqual(calls, [
      ['/openai/chat/completions', 'Bearer test-a', 'gpt-4.1'],
      ['/custom/chat/completions', 'Bearer test-b', 'deepseek-chat'],
    ]);
    const before = settings();
    assert.equal((await activate('gemini')).status, 400);
    assert.deepEqual(settings(), before);
    assert.equal(actor().model, 'deepseek-chat');
    assert.equal((await activate('openai', { 'model.root': 'gpt-5' })).status, 200);
    assert.equal(actor().model, 'gpt-5');
    assert.equal(settings().defaultModel, 'gpt-5');
  });

  it('changes env-only defaults live despite a stale file default, retaining explicit overrides and relay IDs', async (t) => {
    const { gw, host, env, activate, settings, actor } = await setup(t, {
      custom: { apiKey: 'test-c', model: 'google/gemini-4-neon', baseUrl: 'https://relay.example/v1' },
    }, { OPENAI_API_KEY: 'test-a', ANTHROPIC_API_KEY: 'test-b' });
    const pathToKeys = path.join(gw.dir, 'provider-keys.json');
    const initialKeys = readFileSync(pathToKeys, 'utf8');
    for (const [kind, model] of [['anthropic', 'claude-sonnet-5-6'], ['openai', 'gpt-6.2-sol'], ['custom', 'google/gemini-4-neon']]) {
      const res = await activate(kind);
      assert.equal(res.status, 200, res.rawText);
      assert.equal(actor().model, model);
      assert.equal(host.resolveProvider(model)?.kind, kind);
      assert.equal(host.providerKind, kind);
      assert.equal(resolveApiProviderConfigFromEnv({ env, model }).kind, kind);
      const plan = resolveTurnExecutionPlan({ actor: actor(), settings: settings(), env });
      assert.equal(plan.engine, 'api:' + kind);
      assert.equal(plan.apiProviderHint, kind);
      if (kind !== 'custom') {
        assert.equal(readFileSync(pathToKeys, 'utf8'), initialKeys);
        assert.equal((await fetchJson(gw.baseUrl + '/api/onboarding/status')).body.providerBaseUrl, null);
      }
    }
    assert.equal(resolveApiProviderConfigFromEnv({ env: { ...env, LEAF_MODEL_PROVIDER: 'openai' }, model: 'gpt-6.2-sol' }).kind, 'openai');
    assert.equal((await activate('anthropic')).status, 200);
    assert.equal((await fetchJson(gw.baseUrl + '/api/settings/provider-keys/custom', { method: 'DELETE' })).status, 200);
    assert.equal(settings().activeProviderKind, 'anthropic');
    assert.equal(actor().model, 'claude-sonnet-5-6');
  });

  it('clears the previous model for a relay with no saved model', async (t) => {
    const { activate, settings, actor } = await setup(t, {
      custom: { apiKey: 'test', baseUrl: 'https://relay.example/v1' }, openai: { apiKey: 'test' },
    });
    assert.equal((await activate('openai')).status, 200);
    assert.equal((await activate('custom')).status, 200);
    assert.equal(settings()['model.root'], undefined);
    assert.equal(settings().defaultModel, undefined);
    assert.equal(actor().model, null);
  });

  it('authorizes the inferred harness CLI and preserves explicit driver bindings', async (t) => {
    const { put, actor } = await setup(t, {});
    assert.equal((await put({ 'model.root': 'claude-sonnet-4-5' })).status, 200);
    const res = await put({
      rootRuntime: 'harness',
      'desktop.imports': { codingCliIds: ['cli-claude-code', 'cli-codex'] },
    });
    assert.equal(res.status, 200, res.rawText);
    assert.equal(actor().model, 'claude-cli/claude-sonnet-4-5');
    assert.equal((await put({ 'model.root': 'gemini-4-neon' })).body.code, 'CLI_NOT_AUTHORIZED');
    assert.equal(actor().model, 'claude-cli/claude-sonnet-4-5');
    assert.equal((await put({ 'model.root': 'gpt-5' })).status, 200);
    assert.equal(actor().model, 'codex-cli/gpt-5');
    assert.equal((await put({ 'model.root': 'oar-codex/default' })).status, 200);
    assert.equal(actor().model, 'oar-codex/default');
  });
});

describe('Unified model catalog probe and save verification', () => {
  it('matches explicit model at index 100 and index 101 in a single GET /v1/models with zero fallback POSTs across verify, probe, onboarding, and provider-keys', async (t) => {
    const targetModel = 'target-chat-model';
    const fillerModels = Array.from({ length: 100 }, (_, i) => `chat-model-${String(i + 1).padStart(3, '0')}`);
    let activeCatalog: string[] = [...fillerModels.slice(0, 99), targetModel, fillerModels[99]!];
    const requests: Array<{ method: string; url: string }> = [];

    const server = http.createServer((req, res) => {
      requests.push({ method: req.method ?? 'GET', url: req.url ?? '/' });
      if (req.method === 'GET' && req.url === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ object: 'list', data: activeCatalog.map((id) => ({ id })) }));
        return;
      }
      res.writeHead(422, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'minimal chat probe disabled' } }));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => server.close());
    const addr = server.address();
    assert.ok(addr && typeof addr !== 'string');
    const providerBaseUrl = `http://127.0.0.1:${addr.port}/v1`;

    const orderings = [
      { label: 'target at 100th slot (index 99)', catalog: [...fillerModels.slice(0, 99), targetModel, fillerModels[99]!] },
      { label: 'target at 101st slot (index 100)', catalog: [...fillerModels, targetModel] },
    ];

    for (const { label, catalog } of orderings) {
      activeCatalog = catalog;
      assert.equal(activeCatalog.length, 101);

      const gw = await startGatewayStack({
        gatewayOptions: ({ dir }) => ({
          providerKeysPath: path.join(dir, 'provider-keys.json'),
          env: { HOME: dir, LEAF_DATA_DIR: dir },
        }),
      });
      t.after(gw.cleanup);

      // 1. POST /api/onboarding/verify-provider (shared by Gateway & Desktop probe contract)
      requests.length = 0;
      const verifyHttp = await postJson<{
        ok: boolean;
        providerOk: boolean;
        models?: string[];
        detail?: string;
      }>(`${gw.baseUrl}/api/onboarding/verify-provider`, {
        provider: 'custom',
        providerKind: 'custom',
        baseUrl: providerBaseUrl,
        apiKey: 'sk-catalog-order-test-1111',
        model: targetModel,
      });
      assert.equal(verifyHttp.status, 200, `${label}: ${verifyHttp.raw}`);
      assert.equal(verifyHttp.body.ok, true, `${label}: ${verifyHttp.raw}`);
      assert.equal(verifyHttp.body.providerOk, true, `${label}: ${verifyHttp.raw}`);
      assert.ok(
        Array.isArray(verifyHttp.body.models) && verifyHttp.body.models.includes(targetModel),
        `${label}: matched explicit model must be preserved in returned preview list`,
      );
      assert.deepEqual(requests, [{ method: 'GET', url: '/v1/models' }], `${label}: verify-provider must issue 1 GET and 0 POSTs`);

      // 2. Direct probeProviderEndpoint
      requests.length = 0;
      const directProbe = await probeProviderEndpoint({
        provider: 'custom',
        baseUrl: providerBaseUrl,
        apiKey: 'sk-catalog-order-test-1111',
        model: targetModel,
      });
      assert.equal(directProbe.ok, true, `${label}: ${directProbe.detail}`);
      assert.deepEqual(requests, [{ method: 'GET', url: '/v1/models' }], `${label}: probeProviderEndpoint must issue 1 GET and 0 POSTs`);

      // 3. POST /api/settings/provider-keys with probe: true
      requests.length = 0;
      const saveKey = await postJson<{ ok: boolean; onboardingCompleted?: boolean; probe?: { ok: boolean } }>(
        `${gw.baseUrl}/api/settings/provider-keys`,
        {
          provider: 'custom',
          baseUrl: providerBaseUrl,
          apiKey: 'sk-catalog-order-test-1111',
          model: targetModel,
          probe: true,
          setAsRuntime: true,
        },
      );
      assert.equal(saveKey.status, 200, `${label}: ${saveKey.raw}`);
      assert.equal(saveKey.body.ok, true, `${label}: ${saveKey.raw}`);
      assert.equal(saveKey.body.probe?.ok, true, `${label}: ${saveKey.raw}`);
      assert.deepEqual(requests, [{ method: 'GET', url: '/v1/models' }], `${label}: provider-keys must issue 1 GET and 0 POSTs`);

      assert.equal(saveKey.body.onboardingCompleted, true);
    }

    // Negative control: a genuinely missing model fails across verify-provider and provider-keys
    activeCatalog = [...fillerModels, targetModel];
    const negGw = await startGatewayStack({
      gatewayOptions: ({ dir }) => ({
        providerKeysPath: path.join(dir, 'provider-keys.json'),
        env: { HOME: dir, LEAF_DATA_DIR: dir },
      }),
    });
    t.after(negGw.cleanup);

    requests.length = 0;
    const missingVerify = await postJson<{ ok: boolean }>(`${negGw.baseUrl}/api/onboarding/verify-provider`, {
      provider: 'custom',
      providerKind: 'custom',
      baseUrl: providerBaseUrl,
      apiKey: 'sk-catalog-order-test-1111',
      model: 'missing-chat-model',
    });
    assert.equal(missingVerify.status, 200);
    assert.equal(missingVerify.body.ok, false);
    assert.deepEqual(requests, [
      { method: 'GET', url: '/v1/models' },
      { method: 'POST', url: '/v1/chat/completions' },
    ]);

    requests.length = 0;
    const missingOnboard = await postJson<{ ok: boolean; code?: string; probe?: { ok: boolean } }>(
      `${negGw.baseUrl}/api/settings/provider-keys`,
      {
        provider: 'custom',
        baseUrl: providerBaseUrl,
        apiKey: 'sk-catalog-order-test-1111',
        model: 'missing-chat-model',
        probe: true,
      },
    );
    assert.equal(missingOnboard.status, 422, missingOnboard.raw);
    assert.equal(missingOnboard.body.ok, false);
    assert.equal(missingOnboard.body.code, 'PROBE_FAILED');
    assert.equal(missingOnboard.body.probe?.ok, false);
    assert.equal(fs.existsSync(path.join(negGw.dir, 'provider-keys.json')), false);
    assert.equal(fs.existsSync(negGw.settingsPath), false);
  });

  it('rejects empty { data: [] } catalogs on probe:true across onboarding and provider-keys without completing onboarding or overwriting default model', async (t) => {
    const server = http.createServer((req, res) => {
      if (req.method === 'GET' && req.url === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ object: 'list', data: [] }));
        return;
      }
      res.writeHead(422, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'no runnable model loaded' } }));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => server.close());
    const addr = server.address();
    assert.ok(addr && typeof addr !== 'string');
    const emptyBaseUrl = `http://127.0.0.1:${addr.port}/v1`;

    // 1. A failed probe must leave onboarding incomplete and the credentials and model untouched.
    const freshGw = await startGatewayStack({
      gatewayOptions: ({ dir }) => ({
        providerKeysPath: path.join(dir, 'provider-keys.json'),
        env: { HOME: dir, LEAF_DATA_DIR: dir },
      }),
    });
    t.after(freshGw.cleanup);
    const freshKeysPath = path.join(freshGw.dir, 'provider-keys.json');

    const verifyEmpty = await postJson<{ ok: boolean; providerOk: boolean }>(
      `${freshGw.baseUrl}/api/onboarding/verify-provider`,
      {
        provider: 'custom',
        providerKind: 'custom',
        baseUrl: emptyBaseUrl,
        apiKey: 'sk-empty-catalog-secret-2222',
        model: 'broken-model',
      },
    );
    assert.equal(verifyEmpty.status, 200);
    assert.equal(verifyEmpty.body.ok, false);
    assert.equal(verifyEmpty.body.providerOk, false);

    const directProbeEmpty = await probeProviderEndpoint({
      provider: 'custom',
      baseUrl: emptyBaseUrl,
      apiKey: 'sk-empty-catalog-secret-2222',
    });
    assert.equal(directProbeEmpty.ok, false);

    for (const payload of [
      {
        mode: 'custom_api',
        provider: 'custom',
        baseUrl: emptyBaseUrl,
        apiKey: 'sk-empty-catalog-secret-2222',
        model: 'broken-model',
        probe: true,
      },
      {
        mode: 'custom_api',
        provider: 'openai',
        baseUrl: emptyBaseUrl,
        apiKey: 'sk-empty-catalog-secret-2222',
        probe: true,
      },
    ]) {
      const onboardRes = await postJson<{ ok: boolean; code?: string; probe?: { ok: boolean } }>(
        `${freshGw.baseUrl}/api/settings/provider-keys`,
        payload,
      );
      assert.equal(onboardRes.status, 422, onboardRes.raw);
      assert.equal(onboardRes.body.ok, false);
      assert.equal(onboardRes.body.code, 'PROBE_FAILED');
      assert.equal(onboardRes.body.probe?.ok, false);
      assert.ok(!onboardRes.raw.includes('sk-empty-catalog-secret-2222'));
    }

    assert.equal(fs.existsSync(freshKeysPath), false, 'provider-keys.json must not be created on empty-catalog probe failure');
    assert.equal(fs.existsSync(freshGw.settingsPath), false, 'settings.json must not be created on empty-catalog probe failure');
    const statusAfterReject = await fetchJson(`${freshGw.baseUrl}/api/onboarding/status`);
    assert.equal(statusAfterReject.status, 200);
    assert.equal(statusAfterReject.body.onboardingCompleted, false);

    // 2. Existing settings: rejected empty-catalog save with probe:true must NOT overwrite existing defaultModel
    const seededGw = await startGatewayStack({
      seed: (_, { settingsPath }) => {
        writeJson(settingsPath, {
          onboardingCompleted: false,
          defaultModel: 'existing-good-model',
          'model.root': 'existing-good-model',
        });
      },
      gatewayOptions: ({ dir }) => ({
        providerKeysPath: path.join(dir, 'provider-keys.json'),
        env: { HOME: dir, LEAF_DATA_DIR: dir },
      }),
    });
    t.after(seededGw.cleanup);

    const overwriteAttempt = await postJson<{ ok: boolean; code?: string; probe?: { ok: boolean } }>(
      `${seededGw.baseUrl}/api/settings/provider-keys`,
      {
        provider: 'custom',
        baseUrl: emptyBaseUrl,
        apiKey: 'sk-empty-catalog-secret-3333',
        model: 'broken-model',
        probe: true,
        setAsRuntime: true,
      },
    );
    assert.equal(overwriteAttempt.status, 422, overwriteAttempt.raw);
    assert.equal(overwriteAttempt.body.probe?.ok, false);
    const settingsAfterAttempt = JSON.parse(readFileSync(seededGw.settingsPath, 'utf8')) as Record<string, unknown>;
    assert.equal(settingsAfterAttempt.onboardingCompleted, false);
    assert.equal(settingsAfterAttempt.defaultModel, 'existing-good-model');
    assert.equal(settingsAfterAttempt['model.root'], 'existing-good-model');

    // 3. Explicit saveOnProbeFailure: true still persists while accurately reporting probe.ok: false
    const forcedOnboard = await postJson<{ ok: boolean; onboardingCompleted?: boolean; probe?: { ok: boolean } }>(
      `${freshGw.baseUrl}/api/settings/provider-keys`,
      {
        provider: 'custom',
        baseUrl: emptyBaseUrl,
        apiKey: 'sk-empty-catalog-secret-2222',
        model: 'broken-model',
        probe: true,
        saveOnProbeFailure: true,
      },
    );
    assert.equal(forcedOnboard.status, 200, forcedOnboard.raw);
    assert.equal(forcedOnboard.body.ok, true);
    assert.equal(forcedOnboard.body.onboardingCompleted, true);
    assert.equal(forcedOnboard.body.probe?.ok, false);
    assert.ok(!forcedOnboard.raw.includes('sk-empty-catalog-secret-2222'));
  });

  it('detects 403 model_access_denied on verifyInference even when GET /v1/models returns 200, and validates explicit apiKeyEnv probes by origin', async (t) => {
    const requests: Array<{ method: string; url: string; auth?: string }> = [];
    const upstream = http.createServer((req, res) => {
      requests.push({
        method: req.method ?? 'GET',
        url: req.url ?? '',
        auth: typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined,
      });
      if (req.method === 'GET' && req.url === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ object: 'list', data: [{ id: 'demo-chat' }, { id: 'alt-chat' }] }));
        return;
      }
      if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        res.writeHead(403, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { type: 'permission_error', code: 'model_access_denied', message: 'No access to demo-chat' } }));
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise<void>((resolve) => upstream.close(() => resolve())));
    const addr = upstream.address();
    assert.ok(addr && typeof addr === 'object');
    const baseUrl = `http://127.0.0.1:${addr.port}/v1`;
    const syntheticKey = ['demo', 'key', '403', '9999'].join('-');

    const gw = await startGatewayStack({
      gatewayOptions: ({ dir }) => ({
        providerKeysPath: path.join(dir, 'provider-keys.json'),
        env: { HOME: dir, LEAF_DATA_DIR: dir, OPENAI_API_KEY: syntheticKey, OPENAI_BASE_URL: baseUrl },
      }),
    });
    t.after(gw.cleanup);

    // 1. Catalog-only verify (verifyInference omitted): 1 GET, 0 POSTs
    requests.length = 0;
    const catalogOnly = await postJson<{ ok: boolean; models?: string[] }>(`${gw.baseUrl}/api/onboarding/verify-provider`, {
      providerKind: 'openai',
      baseUrl,
      apiKeyEnv: 'OPENAI_API_KEY',
      model: 'demo-chat',
    });
    assert.equal(catalogOnly.status, 200, catalogOnly.raw);
    assert.equal(catalogOnly.body.ok, true);
    assert.deepEqual(catalogOnly.body.models, ['demo-chat', 'alt-chat']);
    assert.equal(requests.length, 1);
    assert.equal(requests[0]?.method, 'GET');
    assert.equal(requests[0]?.auth, `Bearer ${syntheticKey}`);

    // 2. Final wizard verify (verifyInference: true): catches 403 model_access_denied on POST /chat/completions
    requests.length = 0;
    const inferenceVerify = await postJson<{ ok: boolean; statusCode?: number; detail?: string; models?: string[] }>(
      `${gw.baseUrl}/api/onboarding/verify-provider`,
      {
        providerKind: 'openai',
        baseUrl,
        apiKeyEnv: 'OPENAI_API_KEY',
        model: 'demo-chat',
        verifyInference: true,
      },
    );
    assert.equal(inferenceVerify.status, 200, inferenceVerify.raw);
    assert.equal(inferenceVerify.body.ok, false);
    assert.equal(inferenceVerify.body.statusCode, 403);
    assert.match(inferenceVerify.body.detail ?? '', /当前密钥无权调用所选模型/);
    assert.deepEqual(inferenceVerify.body.models, ['demo-chat', 'alt-chat']);
    assert.deepEqual(
      requests.map((r) => `${r.method} ${r.url}`),
      ['GET /v1/models', 'POST /v1/chat/completions'],
    );
    assert.equal(inferenceVerify.raw.includes(syntheticKey), false);

    // 3. Cross-origin apiKeyEnv probe must still be rejected with 400
    const crossOrigin = await postJson<{ ok: boolean; code?: string }>(`${gw.baseUrl}/api/onboarding/verify-provider`, {
      providerKind: 'openai',
      baseUrl: 'https://relay.example.com/v1',
      apiKeyEnv: 'OPENAI_API_KEY',
    });
    assert.equal(crossOrigin.status, 400, crossOrigin.raw);
    assert.equal(crossOrigin.body.ok, false);
  });
});

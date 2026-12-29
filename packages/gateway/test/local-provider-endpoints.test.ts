import assert from 'node:assert/strict';
import dns from 'node:dns/promises';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { it } from 'node:test';
import { createModelProvider, resolveApiProviderConfigFromEnv } from '../../runner/src/index.ts';
import { probeProviderEndpoint, verifyProviderConnectivity } from '../src/routes/onboarding.ts';
import { startGatewayStack } from './helpers/stack.ts';

for (const [kind, port] of [['ollama', 11434], ['lmstudio', 1234]] as const) {
  it(`${kind} uses one API root from verification through the first SDK turn`, async (t) => {
    const origin = `http://127.0.0.1:${port}`;
    const calls: string[] = [];
    const local: typeof fetch = async (input, init) => {
      const req = new Request(input, init);
      const url = new URL(req.url);
      assert.equal(url.origin, origin);
      calls.push(url.pathname);
      if (kind === 'ollama' && url.pathname === '/api/tags') {
        return Response.json({ models: [{ name: 'local-model' }] });
      }
      if (url.pathname === '/v1/models') return Response.json({ data: [{ id: 'local-model' }] });
      if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
        const chunk = { id: 'c1', object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }] };
        return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
          headers: { 'content-type': 'text/event-stream' },
        });
      }
      return new Response('not found', { status: 404 });
    };
    const gw = await startGatewayStack({
      gatewayOptions: ({ dir }) => ({ providerKeysPath: path.join(dir, 'provider-keys.json'), fetchImpl: local }),
    });
    t.after(gw.cleanup);
    const realFetch = globalThis.fetch;
    t.mock.method(globalThis, 'fetch', local);

    for (const suffix of ['', '/', '/v1', '/v1/']) {
      calls.length = 0;
      const baseUrl = origin + suffix;
      const verified = await verifyProviderConnectivity({ providerKind: kind, baseUrl, fetchImpl: local });
      assert.equal(verified.payload.ok, true);
      const probe = await probeProviderEndpoint({ provider: 'custom', baseUrl, fetchImpl: local });
      assert.equal(probe.ok, true);
      const saved = await realFetch(gw.baseUrl + '/api/settings/provider-keys', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ provider: 'custom', baseUrl, probe: true, setAsRuntime: true }),
      });
      assert.equal(saved.status, 200);
      assert.equal((await saved.json()).probe.ok, true);
      const { model } = JSON.parse(readFileSync(path.join(gw.dir, 'provider-keys.json'), 'utf8')).providers.custom;
      assert.equal(model, 'local-model');
      const resolved = resolveApiProviderConfigFromEnv({ model, env: { LEAF_DATA_DIR: gw.dir } });
      assert.equal(resolved.config.kind, 'custom');
      assert.equal(resolved.config.baseUrl, origin + '/v1');
      assert.equal(resolved.upstreamModel, 'local-model');
      const request = { model: resolved.upstreamModel, system: '', tools: [], messages: [{ role: 'user' as const, content: 'hi' }] };
      assert.equal((await createModelProvider(resolved.config).generate(request)).text, 'ok');
      // Legacy configurations can still pass an unversioned URL directly.
      await createModelProvider({ kind: 'custom', apiKey: 'ollama', baseUrl }).generate(request);
      assert.deepEqual(calls, [...Array(4).fill('/v1/models'), '/v1/chat/completions', '/v1/chat/completions']);
    }
  });
}

it('preserves remote roots and explicit OpenAI-compatible paths even on local service ports', async (t) => {
  t.mock.method(dns, 'lookup', async (hostname: string) => [
    { address: hostname === 'localhost' ? '127.0.0.1' : '93.184.216.34', family: 4 },
  ]);
  for (const baseUrl of ['https://relay.example:1234', 'https://relay.example/v1', 'http://localhost:11434/proxy/api']) {
    const calls: string[] = [];
    const wire: typeof fetch = async (input, init) => {
      const req = new Request(input, init);
      calls.push(req.url);
      if (req.method === 'GET') return Response.json({ data: [{ id: 'test' }] });
      return new Response('data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', {
        headers: { 'content-type': 'text/event-stream' },
      });
    };
    t.mock.method(globalThis, 'fetch', wire);
    const verified = await verifyProviderConnectivity({ baseUrl, fetchImpl: wire });
    assert.equal(verified.payload.ok, true);
    const provider = createModelProvider({ kind: 'custom', apiKey: 'test', baseUrl });
    await provider.generate({ model: 'test', system: '', tools: [], messages: [{ role: 'user', content: 'hi' }] });
    assert.deepEqual(calls, [baseUrl + '/models', baseUrl + '/chat/completions']);
  }
});

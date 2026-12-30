import assert from 'node:assert/strict';
import http from 'node:http';
import { it } from 'node:test';
import { PiAiModelProvider } from '../src/pi-core/provider.ts';
import { KeyPoolModelProvider, ProviderKeyPool } from '../src/pi-core/key-pool.ts';
import { providerRoute, startControlledProviderProxy } from '../src/controlled-provider-proxy.ts';
import { providerWireResult } from '../src/provider-wire.ts';

function listen(server: http.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve((server.address() as { port: number }).port);
    });
  });
}

function fakeTrace() {
  const records: Array<{ request: any; result?: any }> = [];
  return {
    records,
    api(req: any, _compact: boolean, payload: Record<string, unknown>) {
      const request = { historyAndTools: { options: {}, messages: req.messages, tools: req.tools }, ...req };
      records.push({ request });
      return request;
    },
    apiResult(request: any, result: any) {
      records.find(row => row.request === request)!.result = result;
    },
  };
}

it('keeps upstream credentials in the runner and records exact wire request and streamed result', async () => {
  let upstreamBody = '';
  let upstreamAuth = '';
  const upstream = http.createServer((req, res) => {
    upstreamAuth = req.headers.authorization ?? '';
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      upstreamBody = Buffer.concat(chunks).toString('utf8');
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('data: {"choices":[{"delta":{"content":"hello"}}],"usage":{"prompt_tokens":3,"completion_tokens":2}}\n\ndata: [DONE]\n\n');
    });
  });
  const port = await listen(upstream);
  const trace = fakeTrace();
  const base = new PiAiModelProvider({
    kind: 'openai', api: 'openai-completions', apiKey: 'user-' + 'key-a',
    baseUrl: `http://127.0.0.1:${port}/v1`, retry: false,
  });
  const wireBody = JSON.stringify({ model: 'model-x', stream: true, messages: [{ role: 'user', content: 'hi' }], tools: [] });
  const proxy = await startControlledProviderProxy({
    route: providerRoute(base, 'model-x'), trace: trace as never, signal: new AbortController().signal,
    beforeRequest: () => {}, checkpoint: async () => {},
  });
  try {
    const response = await fetch(`${proxy.baseUrl}/chat/completions`, {
      method: 'POST', headers: { authorization: `Bearer ${proxy.token}`, 'content-type': 'application/json' }, body: wireBody,
    });
    assert.equal(response.status, 200);
    assert.match(await response.text(), /hello/);
    assert.equal(upstreamAuth, 'Bearer user-key-a');
    assert.equal(upstreamBody, wireBody);
    assert.equal(trace.records.length, 1);
    assert.equal(trace.records[0]!.request.historyAndTools.options.wireRequest, wireBody);
    assert.equal(trace.records[0]!.result.text, 'hello');
    assert.equal(trace.records[0]!.result.usage.inputTokens, 3);
    assert.equal(trace.records[0]!.result.usage.outputTokens, 2);
  } finally {
    await proxy[Symbol.asyncDispose]();
    await new Promise<void>(resolve => upstream.close(() => resolve()));
  }
});

it('fails over a rate-limited slot without exposing either key to the local client', async () => {
  const seen: string[] = [];
  const upstream = http.createServer((req, res) => {
    const auth = req.headers.authorization ?? '';
    seen.push(auth);
    if (auth === 'Bearer key-a') {
      res.writeHead(429, { 'retry-after': '1', 'content-type': 'application/json' });
      res.end('{"error":{"message":"busy"}}');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end('data: {"choices":[{"delta":{"content":"backup"}}],"usage":{"prompt_tokens":1,"completion_tokens":1}}\n\ndata: [DONE]\n\n');
  });
  const port = await listen(upstream);
  const baseUrl = `http://127.0.0.1:${port}/v1`;
  const base = new PiAiModelProvider({ kind: 'openai', api: 'openai-completions', apiKey: '', baseUrl, retry: false });
  const pool = new ProviderKeyPool({ provider: 'openai', slots: [{ id: 'a', apiKey: 'key-a' }, { id: 'b', apiKey: 'key-b' }] });
  const pooled = new KeyPoolModelProvider({
    kind: 'openai', pool, baseProvider: base,
    createSlotProvider: slot => new PiAiModelProvider({ kind: 'openai', api: 'openai-completions', apiKey: slot.apiKey, baseUrl: slot.baseUrl ?? baseUrl, headers: slot.headers, retry: false }),
  });
  const trace = fakeTrace();
  const proxy = await startControlledProviderProxy({
    route: providerRoute(pooled, 'model-x'), trace: trace as never, signal: new AbortController().signal,
    beforeRequest: () => {}, checkpoint: async () => {},
  });
  try {
    const body = JSON.stringify({ model: 'model-x', stream: true, messages: [{ role: 'user', content: 'hi' }] });
    const response = await fetch(`${proxy.baseUrl}/chat/completions`, {
      method: 'POST', headers: { 'x-api-key': proxy.token }, body,
    });
    assert.equal(response.status, 200);
    assert.match(await response.text(), /backup/);
    assert.deepEqual(seen, ['Bearer key-a', 'Bearer key-b']);
  } finally {
    await proxy[Symbol.asyncDispose]();
    await new Promise<void>(resolve => upstream.close(() => resolve()));
  }
});

it('rejects cloud-metadata provider URLs before any upstream socket is opened', async () => {
  const trace = fakeTrace();
  const provider = new PiAiModelProvider({
    kind: 'openai', api: 'openai-completions', apiKey: 'user-' + 'key-a',
    baseUrl: 'http://169.254.169.254/v1', retry: false,
  });
  const proxy = await startControlledProviderProxy({
    route: providerRoute(provider, 'model-x'), trace: trace as never, signal: new AbortController().signal,
    beforeRequest: () => {}, checkpoint: async () => {},
  });
  try {
    const response = await fetch(`${proxy.baseUrl}/chat/completions`, {
      method: 'POST', headers: { authorization: `Bearer ${proxy.token}` },
      body: JSON.stringify({ model: 'model-x', messages: [] }),
    });
    assert.equal(response.status, 400);
    assert.match(await response.text(), /SSRF protection/);
    assert.equal(trace.records.length, 0);
  } finally {
    await proxy[Symbol.asyncDispose]();
  }
});

it('normalizes fragmented tool calls and de-duplicates Responses output text', () => {
  const anthropic = [
    'event: content_block_start\ndata: ' + JSON.stringify({ type: 'content_block_start', index: 0,
      content_block: { type: 'tool_use', id: 'call-anthropic', name: 'bash', input: {} } }) + '\n\n',
    'event: content_block_delta\ndata: ' + JSON.stringify({ type: 'content_block_delta', index: 0,
      delta: { type: 'input_json_delta', partial_json: '{"command":' } }) + '\n\n',
    'event: content_block_delta\ndata: ' + JSON.stringify({ type: 'content_block_delta', index: 0,
      delta: { type: 'input_json_delta', partial_json: '"pwd"}' } }) + '\n\n',
  ].join('');
  const anthropicResult = providerWireResult('anthropic-messages', anthropic);
  assert.deepEqual(anthropicResult.toolCalls, [{ callId: 'call-anthropic', tool: 'bash', args: { command: 'pwd' } }]);

  const openAi = [
    { choices: [{ delta: { tool_calls: [{ index: 0, function: { name: 'bash', arguments: '{"command":' } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"pwd"}' } }] } }] },
  ].map(event => 'data: ' + JSON.stringify(event) + '\n\n').join('');
  const openAiResult = providerWireResult('openai-completions', openAi);
  assert.deepEqual(openAiResult.toolCalls, [{ callId: 'wire-tool-openai-0', tool: 'bash', args: { command: 'pwd' } }]);

  const responses = [
    { type: 'response.output_text.delta', delta: 'hello' },
    { type: 'response.completed', response: { output: [{ type: 'message', content: [{ type: 'output_text', text: 'hello' }] }] } },
  ].map(event => 'data: ' + JSON.stringify(event) + '\n\n').join('');
  assert.equal(providerWireResult('openai-responses', responses).text, 'hello');
});

it('retains partial usage, cache counters and exact provider prices across fragmented streams', () => {
  const anthropic = providerWireResult('anthropic-messages', [
    'data: {"message":{"usage":{"input_tokens":11,"cache_read_input_tokens":5,"cache_creation_input_tokens":4}}}',
    'data: {"usage":{"output_tokens":7,"cost":0.006}}',
    'data: {"usage":',
  ].join('\r\n\r\n'));
  assert.deepEqual(anthropic.usage, {
    input: 11, output: 7, cacheRead: 5, cacheWrite: 4, cost: { total: 0.006, totalFromProvider: true },
  });
  const gemini = providerWireResult('google-generative-ai', JSON.stringify({
    usageMetadata: { promptTokenCount: 17, cachedContentTokenCount: 9, candidatesTokenCount: 5, thoughtsTokenCount: 2 },
    candidates: [{ content: { parts: [{ thought: true, text: 'thought' }, { text: 'reply' }] } }],
  }));
  assert.equal(gemini.text, 'reply');
  assert.equal(gemini.usage?.input, 8);
  assert.equal(gemini.usage?.output, 7);
  assert.equal(gemini.usage?.cacheRead, 9);
  const call = { type: 'function_call', id: 'item-1', call_id: 'call-1', name: 'read', arguments: '{"path":"a"}' };
  const responses = providerWireResult('openai-responses', [
    { type: 'response.output_item.added', output_index: 0, item: { ...call, arguments: '' } },
    { type: 'response.function_call_arguments.delta', output_index: 0, item_id: 'item-1', delta: call.arguments },
    { type: 'response.output_item.done', output_index: 0, item: call },
    { type: 'response.failed', response: { output: [call], usage: { input_tokens: 20, output_tokens: 3,
      input_tokens_details: { cached_tokens: 4, cache_write_tokens: 2 } } } },
  ].map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''));
  assert.deepEqual(responses.toolCalls, [{ callId: 'call-1', tool: 'read', args: { path: 'a' } }]);
  assert.equal(responses.usage?.input, 14);
  assert.equal(responses.usage?.cacheRead, 4);
  assert.equal(responses.usage?.cacheWrite, 2);
});

it('rejects invalid capabilities, paths and models, and closes the turn on a failed spend checkpoint', async () => {
  let calls = 0;
  const trace = fakeTrace();
  const failure = new Error('accounting unavailable');
  const provider = new PiAiModelProvider({
    kind: 'openai', api: 'openai-completions', apiKey: 'user-' + 'key-a',
    baseUrl: 'https://provider.invalid/v1', env: {},
    fetchImpl: async () => {
      calls++;
      return new Response('data: {"usage":{"prompt_tokens":11,"completion_tokens":7,"cost":0.015}}\n\ndata: [DONE]\n\n');
    },
  });
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await using proxy = await startControlledProviderProxy({
    route: providerRoute(provider, 'model-x'), trace: trace as never, signal: new AbortController().signal,
    beforeRequest() {},
    async checkpoint(usage) {
      started.resolve();
      await release.promise;
      assert.equal(usage.rawCostCents, 1.5);
      throw failure;
    },
  });
  const send = (token = proxy.token, model = 'model-x', route = '/chat/completions') => fetch(proxy.baseUrl + route, {
    method: 'POST', headers: { 'x-goog-api-key': token }, body: JSON.stringify({ model, messages: [] }),
  });
  assert.equal((await send('invalid')).status, 401);
  assert.equal((await send(proxy.token, 'wrong')).status, 403);
  assert.equal((await send(proxy.token, 'model-x', '/other')).status, 404);
  assert.equal(calls, 0);
  const first = send().then(r => r.text()).catch(() => '');
  await started.promise;
  const next = send();
  release.resolve();
  await first;
  assert.ok([401, 502].includes((await next).status));
  await assert.rejects(proxy.waitForAccounting(), error => error === failure);
  assert.equal((await send()).status, 401);
  assert.equal(calls, 1);
});

it('checks the lease again after resolving a provider before sending any request', async () => {
  let calls = 0, owned = true;
  const trace = fakeTrace();
  const route = providerRoute(new PiAiModelProvider({
    kind: 'openai', api: 'openai-completions', apiKey: '', baseUrl: 'https://provider.invalid/v1', env: {},
    fetchImpl: async () => {
      calls++;
      return new Response('data: [DONE]\n\n');
    },
  }), 'model-x');
  const resolveFetch = route.endpoint.resolveFetch;
  route.endpoint.resolveFetch = async baseUrl => {
    const result = await resolveFetch(baseUrl);
    owned = false;
    return result;
  };
  await using proxy = await startControlledProviderProxy({
    route, trace: trace as never, signal: new AbortController().signal,
    beforeRequest: () => owned ? undefined : false,
    async checkpoint() { assert.fail('a rejected request has no spend'); },
  });
  const res = await fetch(proxy.baseUrl + '/chat/completions', {
    method: 'POST', headers: { authorization: 'Bearer ' + proxy.token },
    body: JSON.stringify({ model: 'model-x', messages: [] }),
  });
  assert.equal(res.status, 409);
  assert.equal(calls, 0);
  assert.equal(trace.records.length, 0);
});

it('withholds credential echoes even across stream chunks and never follows provider redirects', async () => {
  const trace = fakeTrace();
  const key = 'private-' + 'fixture-value';
  let attempts = 0;
  const provider = new PiAiModelProvider({
    kind: 'openai', api: 'openai-completions', apiKey: key, baseUrl: 'https://provider.invalid/v1', env: {},
    fetchImpl: async (_url, init) => {
      assert.equal(init?.redirect, 'error');
      attempts++;
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(Buffer.from('data: {"choices":[{"delta":{"content":"private-'));
          controller.enqueue(Buffer.from('fixture-value"}}]}\n\n'));
          controller.close();
        },
      });
      return new Response(stream, { headers: { 'x-echo': key, 'content-type': 'text/event-stream' } });
    },
  });
  await using proxy = await startControlledProviderProxy({
    route: providerRoute(provider, 'model-x'), trace: trace as never, signal: new AbortController().signal,
    beforeRequest() {}, async checkpoint() {},
  });
  const result = await fetch(proxy.baseUrl + '/chat/completions', {
    method: 'POST', headers: { authorization: 'Bearer ' + proxy.token }, body: JSON.stringify({ model: 'model-x' }),
  });
  assert.equal(result.headers.get('x-echo'), null);
  assert.match(await result.text(), /\[redacted\]/);
  assert.ok(!JSON.stringify(trace.records).includes(key));
  assert.equal(attempts, 1);
});

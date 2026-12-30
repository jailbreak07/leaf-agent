import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createExecdClient } from '../../execd/src/index.ts';
import { tryResolveLiveBwrap } from '../../execd/test/helpers/bwrap.ts';
import { KernelServer, openKernelDb } from '../../kernel/src/index.ts';
import { BoundaryClient } from '../src/boundary-client.ts';
import { listTraceTurns, readTraceTurn } from '../../store/src/index.ts';
import { runTurnLoop } from '../src/runner-loop.ts';
import { resolveApiProviderConfigFromEnv } from '../src/api-harness-driver.ts';
import { resolveModelProviderFromEnv } from '../src/host-turn-env.ts';
import { createModelProvider } from '../src/pi-core/provider.ts';
import { providerRoute } from '../src/controlled-provider-proxy.ts';
import { createTestExecdDaemon } from './helpers/execd.ts';
import { makeIsolatedEnv, withTmpDir } from './helpers/tmp.ts';

const model = 'sample-model';
const keys = ['first-provider-token', 'second-provider-token'];
const cli = fileURLToPath(new URL('../../cli/bin', import.meta.url));

it('limits keyless model discovery to opted-in local configurations without a credential reference', async () => {
  await withTmpDir('pi-local-', async dir => {
    const providerFile = path.join(dir, 'provider-keys.json');
    const env = makeIsolatedEnv(dir, { LEAF_API_VIA_OAR_PI: '1', LEAF_PROVIDER_KEYS_FILE: providerFile });
    const save = (baseUrl: string, apiKeyEnv?: string) =>
      fs.writeFile(providerFile, JSON.stringify({ providers: { custom: { baseUrl, apiKeyEnv } } }), { mode: 0o600 });
    for (const baseUrl of ['http://127.0.0.1:11434', 'http://localhost:1234']) {
      await save(baseUrl);
      const { provider } = resolveModelProviderFromEnv(env);
      assert.ok(provider);
      const { endpoint } = providerRoute(provider, model);
      assert.equal(await endpoint.resolveUrl(), baseUrl + '/v1');
      assert.equal(endpoint.apiKey, '');
      assert.equal(resolveModelProviderFromEnv({ ...env, LEAF_API_VIA_OAR_PI: '0' }).provider, undefined);
      await save(baseUrl, 'MISSING_PROVIDER_API_KEY');
      assert.equal(resolveModelProviderFromEnv(env).provider, undefined);
    }
    for (const remote of ['https://provider.invalid/v1', 'http://169.254.169.254/v1']) {
      await save(remote);
      assert.equal(resolveModelProviderFromEnv(env).provider, undefined);
    }
  });
});

function withoutCacheControl(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutCacheControl);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value)
    .filter(([key]) => key !== 'cache_control')
    .map(([key, entry]) => [key, withoutCacheControl(entry)]));
}

function anthropic(res: http.ServerResponse, step: number) {
  const send = (type: string, fields: Record<string, unknown>) =>
    res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...fields }) + '\n\n');
  send('message_start', { message: { id: 'msg-' + step, type: 'message', role: 'assistant', model,
    content: [], usage: { input_tokens: 13, output_tokens: 0 } } });
  const tool = step === 1;
  const block = tool ? { type: 'tool_use', name: 'bash', id: 'tool-1', input: {} } : { type: 'text', text: '' };
  send('content_block_start', { index: 0, content_block: block });
  const command = [
    'test -S "$LEAF_CTX_PROXY_SOCK"', 'test -z "$LEAF_KERNEL_SOCK$ANTHROPIC_API_KEY$OPENAI_API_KEY$LEAF_PROVIDER_KEYS_FILE"',
    'test -f "$PI_CODING_AGENT_DIR/auth.json"',
    "grep -Eq '^\\{\"leaf\":\\{\"type\":\"api_key\",\"key\":\"[a-f0-9]{64}\"\\}\\}$' \"$PI_CODING_AGENT_DIR/auth.json\"",
    'ctx status > status.txt',
    'echo verified > result.txt', 'cat result.txt',
  ].join(' && ');
  send('content_block_delta', { index: 0, delta: tool
    ? { type: 'input_json_delta', partial_json: JSON.stringify({ command }) }
    : { type: 'text_delta', text: 'done ' + step } });
  send('content_block_stop', { index: 0 });
  send('message_delta', { delta: { stop_reason: tool ? 'tool_use' : 'end_turn' }, usage: { output_tokens: 7, cost: 0.012 } });
  send('message_stop', {});
  res.end();
}

function responses(res: http.ServerResponse) {
  const message = { type: 'message', id: 'msg-1', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] };
  const events = [
    { type: 'response.created', response: { id: 'resp-1' } },
    { type: 'response.output_item.added', output_index: 0, item: { ...message, content: [] } },
    { type: 'response.output_text.delta', output_index: 0, delta: 'done' },
    { type: 'response.output_item.done', output_index: 0, item: message },
    { type: 'response.completed', response: { id: 'resp-1', status: 'completed', output: [message],
      usage: { input_tokens: 13, output_tokens: 7, total_tokens: 20 } } },
  ];
  for (const event of events) res.write('event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n');
  res.end();
}

for (const scenario of ['anthropic', 'custom', 'openai', 'gemini', 'checkpoint', 'terminal429', 'keyless'] as const) {
  const failCheckpoint = scenario === 'checkpoint';
  const terminal429 = scenario === 'terminal429';
  const keyless = scenario === 'keyless';
  const kind = failCheckpoint || terminal429 ? 'anthropic' : keyless ? 'custom' : scenario;
  const title = failCheckpoint ? 'halts bundled Pi and reconciles spend after a checkpoint failure'
    : terminal429 ? 'persists the final exhausted 429 provider trace'
    : keyless ? 'auto-selects a keyless local model without sending ambient cloud credentials'
    : 'routes ' + kind + ' through bundled Pi, execd and the local provider with durable traces';
  it(title, { timeout: 90000 }, async t => {
    if (!tryResolveLiveBwrap()) return t.skip('[CAPABILITY_SKIP] Linux bwrap unavailable');
    await withTmpDir('pi-run-', async dir => {
      const dbPath = path.join(dir, 'state.db'), tracesDir = path.join(dir, 'traces');
      const socketPath = path.join(dir, 'kernel.sock'), execdSock = path.join(dir, 'execd.sock');
      const cwd = path.join(dir, 'project');
      const providerFile = path.join(dir, 'provider-keys.json');
      const modelId = keyless ? 'local-model:8b' : kind === 'custom' ? 'vendor/sample-model:free' : model;
      const actorModel = 'api:' + kind + '/' + modelId;
      await fs.mkdir(cwd);
      const env = makeIsolatedEnv(dir, {
        LEAF_API_VIA_OAR_PI: '1', LEAF_KERNEL_SOCK: socketPath, LEAF_EXECD_SOCK: execdSock,
        LEAF_MODE: 'local', PATH: cli + path.delimiter + process.env.PATH,
        LEAF_PROVIDER_KEYS_FILE: providerFile, LEAF_MODEL_PROVIDER: keyless ? undefined : kind,
        ANTHROPIC_API_KEY: keys[0], OPENAI_API_KEY: keys[1],
        ...(terminal429 ? { LEAF_TURN_RETRY_MAX_ATTEMPTS: '1' } : {}),
      });
      const db = openKernelDb(dbPath);
      const kernel = new KernelServer(db, { socketPath, tracesDir });
      const client = new BoundaryClient(socketPath, { env });
      if (failCheckpoint) {
        const commit = client.commitBoundary.bind(client);
        client.commitBoundary = async boundary => {
          if (boundary.idempotencyKey.startsWith('acct-checkpoint:')) throw new Error('test checkpoint failure');
          return commit(boundary);
        };
      }
      const daemon = createTestExecdDaemon({ socketPath: execdSock, sandboxMode: 'strict', env });
      const execd = createExecdClient({ socketPath: execdSock });
      const requests: { url: string; key?: string; body: string; header?: string; shared?: string }[] = [];
      const server = http.createServer(async (req, res) => {
        const chunks: Buffer[] = [];
        for await (const part of req) chunks.push(part);
        requests.push({ url: req.url!, body: Buffer.concat(chunks).toString(),
          key: (req.headers['x-api-key'] ?? req.headers['x-goog-api-key'] ?? req.headers.authorization) as string,
          header: req.headers['x-test'] as string, shared: req.headers['x-shared'] as string });
        if (terminal429 || (!keyless && requests.length === 1)) {
          res.writeHead(429, { 'retry-after': '90' });
          return res.end('{"error":{"message":"busy"}}');
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        if (kind === 'anthropic') return anthropic(res, requests.length - 1);
        if (kind === 'openai') return responses(res);
        if (kind === 'gemini') return res.end('data: ' + JSON.stringify({
          candidates: [{ content: { role: 'model', parts: [{ text: 'done' }] }, finishReason: 'STOP' }],
          usageMetadata: { promptTokenCount: 13, candidatesTokenCount: 7, totalTokenCount: 20 },
        }) + '\n\n');
        res.end('data: ' + JSON.stringify({ id: 'chat-1', model: modelId, choices: [{ index: 0, delta: { role: 'assistant', content: 'done' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 13, completion_tokens: 7 } }) + '\n\ndata: [DONE]\n\n');
      });
      try {
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        const { port } = server.address() as { port: number };
        await fs.writeFile(providerFile, JSON.stringify({ defaultProvider: kind, providers: { [kind]: {
          model: modelId, baseUrl: 'http://127.0.0.1:' + port + '/v1', headers: { 'x-shared': 'common' },
          ...(kind === 'openai' ? { apiMode: 'responses' } : {}),
          slots: keyless ? undefined : [{ id: 'first', apiKey: keys[0], headers: { 'x-test': 'slot-0' } }, { id: 'second', apiKey: keys[1] }],
        } } }), { mode: 0o600 });
        const resolved = resolveApiProviderConfigFromEnv({ env, model: actorModel });
        const host = resolveModelProviderFromEnv(env);
        assert.equal(host.providerKind, kind);
        assert.equal(resolved.hasCredentials, true);
        assert.equal(resolved.baseUrl, 'http://127.0.0.1:' + port + '/v1');
        // Exercise non-loopback billing with the same local HTTP fixture.
        const provider = failCheckpoint ? createModelProvider({
          kind: 'anthropic', env, baseUrl: 'https://provider.invalid',
          fetchImpl: (_url, init) => fetch(resolved.baseUrl + '/messages?beta=true', init),
        }) : host.provider;
        await kernel.start();
        await client.connect();
        await daemon.start();
        await client.request({ op: 'actor.upsert', actor: { id: 'root', kind: 'root', name: 'root',
          model: actorModel, workDir: cwd, status: 'idle' } });
        const turn = async (sessionId: string) => {
          await client.request({ op: 'inbox.post', message: { targetActorId: 'root', senderId: 'user', kind: 'message',
            payload: { text: 'test ' + sessionId } } });
          const summary = await runTurnLoop({
            dbPath, tracesDir, socketPath, actorId: 'root', sessionId, env, provider, runtimeMode: 'api', existingClient: client,
            delegateExecutor: execd, execdClient: execd, sandboxMode: 'workspace_write', timeoutMs: 30000,
            ...(terminal429 ? { retryMaxAttempts: 1, retryBackoffMs: [0] } : {}),
          });
          assert.equal(summary.status, failCheckpoint || terminal429 ? 'failed' : 'completed',
            JSON.stringify({ reason: summary.reason, detail: summary.failureDetail, calls: requests.length }));
          return summary;
        };
        const first = await turn('first');
        if (failCheckpoint) {
          assert.equal(requests.length, 2);
          assert.deepEqual(db.raw.prepare('SELECT cost_microcents FROM api_spend').all().map(row => row.cost_microcents), [1200000]);
          return;
        }
        if (terminal429) {
          assert.equal(requests.length, 2);
          assert.match(first.reason ?? '', /rate_limited_429/);
          const rows = listTraceTurns(db.raw, { actorId: 'root' });
          assert.equal(rows.length, 1, 'the exhausted 429 must retain a trace timeline row: ' + JSON.stringify(first));
          const trace = await readTraceTurn(db.raw, tracesDir, rows[0]!);
          assert.equal(trace.manifest.requests.length, 2);
          assert.deepEqual(trace.manifest.requests.map(request => request.historyAndTools.options?.status), [429, 429]);
          assert.equal(db.raw.prepare('SELECT COUNT(*) AS count FROM provider_spend_accounting').get()?.count, 0);
          return;
        }
        assert.ok(first.externalSessionId);
        if (keyless) {
          assert.equal(requests.length, 1);
          assert.equal(requests[0]!.url, '/v1/chat/completions');
          assert.equal(requests[0]!.key, undefined);
          assert.equal(JSON.parse(requests[0]!.body).model, modelId);
          assert.equal(provider?.localFree, true);
          assert.equal(db.raw.prepare('SELECT COUNT(*) AS count FROM provider_spend_accounting').get()?.count, 1);
          return;
        }
        assert.equal(requests[0]!.body, requests[1]!.body);
        const prefix = kind === 'custom' || kind === 'openai' ? 'Bearer ' : '';
        assert.deepEqual(requests.slice(0, 2).map(r => r.key), keys.map(k => prefix + k));
        assert.deepEqual(requests.slice(0, 2).map(r => r.header), ['slot-0', undefined]);
        assert.deepEqual(requests.slice(0, 2).map(r => r.shared), ['common', 'common']);
        if (kind !== 'gemini') assert.equal(JSON.parse(requests[0]!.body).model, modelId);
        assert.equal(requests[0]!.url, {
          custom: '/v1/chat/completions', anthropic: '/v1/messages?beta=true', openai: '/v1/responses',
          gemini: '/v1/models/' + model + ':streamGenerateContent?alt=sse',
        }[kind]);
        assert.equal(requests.every(request => keys.every(key => !request.body.includes(key))), true,
          'raw provider credentials must not enter the child wire payload');
        if (kind === 'anthropic') {
          assert.equal(requests.length, 3);
          assert.equal(await fs.readFile(path.join(cwd, 'result.txt'), 'utf8').catch(() => ''), 'verified\n', requests.at(-1)!.body.slice(-900));
          await client.request({ op: 'actor.upsert', actor: { id: 'worker-1', kind: 'worker', name: 'worker-1',
            parentId: 'root', model: 'api:' + kind + '/' + model, workDir: cwd, status: 'running' } });
          const second = await turn('second');
          assert.equal(first.externalSessionId, second.externalSessionId);
          assert.equal(requests.length, 4);
          const baseline = JSON.parse(requests[0]!.body);
          const afterTool = JSON.parse(requests[2]!.body);
          const resumed = JSON.parse(requests[3]!.body);
          assert.match(baseline.messages[0].content[0].text, /\n<world[ >]/);
          for (const [prev, next] of [[baseline, afterTool], [afterTool, resumed]]) {
            assert.deepEqual(withoutCacheControl(next.system), withoutCacheControl(prev.system));
            assert.deepEqual(withoutCacheControl(next.messages.slice(0, prev.messages.length)), withoutCacheControl(prev.messages));
          }
          assert.doesNotMatch(JSON.stringify(afterTool.messages.slice(baseline.messages.length)), /<world[ >-]|\(continue\)/);
          assert.match(JSON.stringify(resumed.messages.slice(afterTool.messages.length)), /<world-delta[\s\S]*worker-1/,
            'a real actor change must append a world delta instead of rewriting the baseline');
        }
        const rows = listTraceTurns(db.raw, { actorId: 'root' }).reverse();
        const traces = (await Promise.all(rows.map(r => readTraceTurn(db.raw, tracesDir, r)))).flatMap(r => r.manifest.requests);
        assert.equal(traces.length, requests.length);
        for (const [i, trace] of traces.entries()) {
          assert.deepEqual(trace.historyAndTools.payload, JSON.parse(requests[i]!.body));
          assert.equal(trace.historyAndTools.options?.wireRequest, requests[i]!.body);
          assert.equal(trace.historyAndTools.options?.status, i === 0 ? 429 : 200);
        }
        assert.equal(traces.at(-1)!.response, kind === 'anthropic' ? 'done 3' : 'done');
        assert.equal(db.raw.prepare('SELECT * FROM provider_spend_accounting').all().length, requests.length - 1);
      } finally {
        server.closeAllConnections();
        server.close();
        await execd.close();
        await daemon.close();
        await client.close();
        await kernel.close();
        db.close();
      }
    });
  });
}

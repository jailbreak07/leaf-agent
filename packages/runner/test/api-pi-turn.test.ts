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
import { listTraceTurns, readTraceBlob, readTraceTurn } from '../../store/src/index.ts';
import { runTurnLoop } from '../src/runner-loop.ts';
import { createGuardedModelProvider } from '../../cli/src/runner-turn-outcome.ts';
import { resolveApiProviderConfigFromEnv } from '../src/api-provider-config.ts';
import { resolveModelProviderFromEnv } from '../src/host-turn-env.ts';
import { createModelProvider } from '../src/pi-core/provider.ts';
import { providerRoute } from '../src/controlled-provider-proxy.ts';
import { createTestExecdDaemon } from './helpers/execd.ts';
import { makeIsolatedEnv, makeTmpDir, withEnvOverrides, withTmpDir } from './helpers/tmp.ts';

const model = 'sample-model';
const keys = ['first-provider-token', 'second-provider-token'];
const cli = fileURLToPath(new URL('../../cli/bin', import.meta.url));

it('limits keyless model discovery to local configurations without a credential reference', async () => {
  await withTmpDir('pi-local-', async dir => {
    const providerFile = path.join(dir, 'provider-keys.json');
    const env = makeIsolatedEnv(dir, { LEAF_PROVIDER_KEYS_FILE: providerFile });
    const save = (baseUrl: string, apiKeyEnv?: string) =>
      fs.writeFile(providerFile, JSON.stringify({ providers: { custom: { baseUrl, apiKeyEnv } } }), { mode: 0o600 });
    for (const baseUrl of ['http://127.0.0.1:11434', 'http://localhost:1234']) {
      await save(baseUrl);
      const { provider } = resolveModelProviderFromEnv(env);
      assert.ok(provider);
      const { endpoint } = providerRoute(provider, model);
      assert.equal(await endpoint.resolveUrl(), baseUrl + '/v1');
      assert.equal(endpoint.apiKey, '');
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

// Exercise non-loopback billing while sending every request to the local fixture.
function meteredAnthropic(env: NodeJS.ProcessEnv, url: string) {
  const fetchImpl: typeof fetch = (_url, init) => fetch(url, init);
  const config = { kind: 'anthropic' as const, env, baseUrl: 'https://provider.invalid', fetchImpl };
  return createModelProvider(config);
}

function anthropic(res: http.ServerResponse, step: number, bash?: string, inputTokens = 13) {
  const send = (type: string, fields: Record<string, unknown>) =>
    res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...fields }) + '\n\n');
  send('message_start', { message: { id: 'msg-' + step, type: 'message', role: 'assistant', model,
    content: [], usage: { input_tokens: inputTokens, output_tokens: 0 } } });
  const tool = bash !== undefined || step === 1;
  const block = tool ? { type: 'tool_use', name: 'bash', id: 'tool-' + step, input: {} } : { type: 'text', text: '' };
  send('content_block_start', { index: 0, content_block: block });
  const command = bash ?? [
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

// A legal JPEG comment makes the fixture large enough to exercise trace blob deduplication.
function withComment(base64: string) {
  const jpeg = Buffer.from(base64, 'base64');
  return Buffer.concat([jpeg.subarray(0, 2), Buffer.from([0xff, 0xfe, 0x04, 0x02]), Buffer.alloc(1024, 65), jpeg.subarray(2)]).toString('base64');
}

const samples = [
  { ext: 'png', mime: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=' },
  { ext: 'jpg', mime: 'image/jpeg', data: withComment('/9j/4AAQSkZJRgABAgAAAQABAAD//gAQTGF2YzYwLjMxLjEwMgD/2wBDAAgEBAQEBAUFBQUFBQYGBgYGBgYGBgYGBgYHBwcICAgHBwcGBgcHCAgICAkJCQgICAgJCQoKCgwMCwsODg4RERT/xABMAAEBAAAAAAAAAAAAAAAAAAAABwEBAQAAAAAAAAAAAAAAAAAABQgQAQAAAAAAAAAAAAAAAAAAAAARAQAAAAAAAAAAAAAAAAAAAAD/wAARCAAQABADASIAAhEAAxEA/9oADAMBAAIRAxEAPwCxAJ/KP//Z') },
];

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
      const uploadsDir = path.join(dir, 'uploads');
      const withImages = !terminal429 && !failCheckpoint && !keyless;
      const images: string[] = [];
      if (withImages) {
        await fs.mkdir(path.join(uploadsDir, 'images'), { recursive: true });
        for (const [i, sample] of samples.entries()) {
          const id = String(i).repeat(64);
          await fs.writeFile(path.join(uploadsDir, 'images', id + '.' + sample.ext), Buffer.from(sample.data, 'base64'));
          images.push('/api/images/' + id);
        }
      }
      await fs.mkdir(cwd);
      const env = makeIsolatedEnv(dir, {
        LEAF_KERNEL_SOCK: socketPath, LEAF_EXECD_SOCK: execdSock,
        LEAF_MODE: 'local', LEAF_UPLOADS_DIR: uploadsDir, PATH: cli + path.delimiter + process.env.PATH,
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
          if (boundary.idempotencyKey?.startsWith('acct-checkpoint:')) throw new Error('test checkpoint failure');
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
        const provider = failCheckpoint ? meteredAnthropic(env, resolved.baseUrl + '/messages?beta=true') :
          createGuardedModelProvider({
            actorId: 'root', effectiveProvider: host.provider, actorFailures: new Map(), client,
            flags: { quarantinedDuringTurn: false, circuitBrokenDuringTurn: false, providerCircuitOpenDuringTurn: false },
          });
        await kernel.start();
        await client.connect();
        await daemon.start();
        await client.request({ op: 'actor.upsert', actor: { id: 'root', kind: 'root', name: 'root',
          model: actorModel, workDir: cwd, status: 'idle' } });
        const turn = async (sessionId: string) => {
          await client.request({ op: 'inbox.post', message: { targetActorId: 'root', senderId: 'user', kind: withImages ? 'user_message' : 'message',
            payload: { text: 'test ' + sessionId, ...(withImages && sessionId === 'first' ? { images } : {}) } } });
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
        const wire = JSON.parse(requests[1]!.body);
        const user = (wire.messages ?? wire.contents ?? wire.input).find((m: { role: string }) => m.role === 'user');
        const blocks = (user.content ?? user.parts).filter((part: { text?: string }) => !part.text);
        assert.deepEqual(withoutCacheControl(blocks), samples.map(({ mime, data }) => {
          const url = 'data:' + mime + ';base64,' + data;
          if (kind === 'custom') return { type: 'image_url', image_url: { url } };
          if (kind === 'openai') return { type: 'input_image', image_url: url, detail: 'auto' };
          if (kind === 'gemini') return { inlineData: { mimeType: mime, data } };
          return { type: 'image', source: { type: 'base64', media_type: mime, data } };
        }), JSON.stringify(user).slice(-750));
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
          const history = trace.historyAndTools.messages.map(m => m.content).join('\n');
          assert.equal(history.match(/\[image\]/g)?.length, 2);
          for (const sample of samples) assert.ok(!history.includes(sample.data));
          assert.equal(trace.historyAndTools.options?.status, i === 0 ? 429 : 200);
        }
        const refs = db.raw.prepare('SELECT DISTINCT sha256 FROM trace_context_refs').all();
        const imageBlobs = refs.map(row => readTraceBlob(tracesDir, String(row.sha256))!)
          .filter(blob => blob.includes(samples[1]!.data));
        assert.equal(imageBlobs.length, 1, 'the wire and parsed payload must share the JPEG across retries and tools');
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

async function piWorkspace(t: import('node:test').TestContext, dir: string, extraEnv: NodeJS.ProcessEnv = {}) {
  const dbPath = path.join(dir, 'state.db'), tracesDir = path.join(dir, 'traces');
  const socketPath = path.join(dir, 'kernel.sock'), execdSock = path.join(dir, 'execd.sock');
  const cwd = path.join(dir, 'project');
  await fs.mkdir(cwd);
  const env = makeIsolatedEnv(dir, {
    LEAF_KERNEL_SOCK: socketPath, LEAF_EXECD_SOCK: execdSock,
    LEAF_MODE: 'local', PATH: cli + path.delimiter + process.env.PATH,
    LEAF_COMPACT_AT_TOKENS: '100000', LEAF_CONTEXT_WINDOW: '200000',
    ANTHROPIC_API_KEY: keys[0], LEAF_MODEL_PROVIDER: 'anthropic',
    ...extraEnv,
  });
  const db = openKernelDb(dbPath);
  const kernel = new KernelServer(db, { socketPath, tracesDir });
  const client = new BoundaryClient(socketPath, { env });
  const daemon = createTestExecdDaemon({ socketPath: execdSock, sandboxMode: 'strict', env });
  const execd = createExecdClient({ socketPath: execdSock });
  const requests: { messages: { content: { text?: string }[] }[]; system: unknown }[] = [];
  let respond = (res: http.ServerResponse, step: number) => anthropic(res, step + 1);
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const part of req) chunks.push(part);
    requests.push(JSON.parse(Buffer.concat(chunks).toString()));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    respond(res, requests.length);
  });
  t.after(async () => {
    server.closeAllConnections();
    server.close();
    await execd.close();
    await daemon.close();
    await client.close();
    await kernel.close();
    db.close();
    await fs.rm(dir, { recursive: true, force: true });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  const provider = meteredAnthropic(env, 'http://127.0.0.1:' + port + '/messages');
  await kernel.start();
  await client.connect();
  await daemon.start();
  const actor = (id: string, kind: 'root' | 'worker' = 'root') =>
    client.request({ op: 'actor.upsert', actor: { id, kind, name: id,
      ...(kind === 'worker' ? { parentId: 'root' } : {}),
      model: 'api:anthropic/' + model, workDir: cwd, status: 'idle' } });
  await actor('root');
  const turn = async (sessionId: string, actorId = 'root', externalSignal?: AbortSignal) => {
    await client.request({ op: 'inbox.post', message: { targetActorId: actorId,
      senderId: actorId === 'root' ? 'user' : 'root', kind: 'message', payload: { text: 'test ' + sessionId } } });
    return runTurnLoop({
      dbPath, tracesDir, socketPath, actorId, sessionId, env, provider, runtimeMode: 'api', existingClient: client,
      delegateExecutor: execd, execdClient: execd, sandboxMode: 'workspace_write', timeoutMs: 30000,
      externalSignal, compactAtTokens: 100000,
    });
  };
  return { client, db, cwd, tracesDir, requests, actor, turn, respondWith(fn: typeof respond) { respond = fn; } };
}

it('starts a strict Pi worker with its persistent HOME under the default hidden data directory', { timeout: 90000 }, async t => {
  if (!tryResolveLiveBwrap()) return t.skip('[CAPABILITY_SKIP] Linux bwrap unavailable');
  const home = makeTmpDir('pi-home-');
  const data = path.join(home, '.leaf');
  const { actor, turn, requests, respondWith } = await piWorkspace(t, home, { LEAF_DATA_DIR: undefined });
  await actor('child', 'worker');
  const slot = path.join(data, 'delegate-homes', 'pi-builtin-api');
  const agent = path.join(slot, 'child', '.leaf-pi');
  await fs.mkdir(path.join(slot, 'peer'), { recursive: true });
  await fs.writeFile(path.join(slot, 'peer', 'private'), 'peer');
  respondWith((res, step) => anthropic(res, step, step === 1 ? [
    'test "$HOME/.leaf-pi" = "$PI_CODING_AGENT_DIR"',
    'test "$OAR_PI_AGENT_DIR" = "$PI_CODING_AGENT_DIR"',
    'test -r "$PI_CODING_AGENT_DIR/models.json"',
    'test -r "$PI_CODING_AGENT_DIR/auth.json"',
    'test ! -r "$HOME/../peer/private"',
    'echo ok > "$PI_CODING_AGENT_DIR/verified"',
  ].join(' && ') : undefined));
  // Strict mount validation checks os.homedir() in the execd process.
  const result = await withEnvOverrides({ HOME: home }, () => turn('start', 'child'));
  assert.equal(result.status, 'completed', JSON.stringify({ reason: result.reason, detail: result.failureDetail }));
  assert.equal(requests.length, 2);
  assert.equal(await fs.readFile(path.join(agent, 'verified'), 'utf8'), 'ok\n');
  await assert.rejects(fs.stat(path.join(agent, 'auth.json')), { code: 'ENOENT' });
});

it('rotates the root session after ctx compact --keep with durable pins, reports and a fresh handoff', { timeout: 90000 }, async t => {
  if (!tryResolveLiveBwrap()) return t.skip('[CAPABILITY_SKIP] Linux bwrap unavailable');
  const { client, db, requests, actor, turn, respondWith, tracesDir } = await piWorkspace(t, makeTmpDir('pi-ctx-'));
  await client.request({ op: 'issue.create', issue: { id: 'I1', num: 1, title: 'Test topic', createdBy: 'root', assigneeId: 'root' } });
  const pin = (content: string) => client.request({ op: 'note.create', note: {
    actorId: 'root', id: 'rule', content, topic: 'rule', systemPin: true, scope: 'global',
  } });
  await pin('Original pin');
  await client.request({ op: 'note.create', note: { actorId: 'root', id: 'save', content: 'Retained evidence' } });
  const commands: Record<number, string> = {
    1: 'ctx post --to user -m delivered',
    2: 'ctx issue say I1 --to user -m annotated',
  };
  respondWith((res, step) => {
    if (step === 5) {
      const inboxId = requests.at(-1)!.messages.at(-1)!.content[0]!.text!.match(/inbox:root:\d+/)?.[0];
      commands[step] = 'ctx compact --keep save,' + inboxId + ' -m handover';
    }
    anthropic(res, step, commands[step], [0, 66000, 81000, 91000, 91100, 91200, 66000, 67100][step]);
  });
  const first = await turn('start');
  await pin('Updated pin');
  await actor('child', 'worker');
  const second = await turn('more');
  const compact = await turn('rotate');
  const fresh = await turn('fresh');
  for (const r of [first, second, compact, fresh]) assert.equal(r.status, 'completed', r.reason);
  assert.ok(first.externalSessionId);
  assert.equal(second.externalSessionId, first.externalSessionId);
  assert.ok(compact.externalSessionId);
  assert.notEqual(compact.externalSessionId, first.externalSessionId);
  assert.equal(fresh.externalSessionId, compact.externalSessionId);
  assert.deepEqual([first, second, compact, fresh].map(r => r.usage?.contextTokens), [91000, 91100, 66000, 67100]);
  assert.equal(requests.length, 7, 'the old Pi session must not dispatch past the compact boundary');
  const texts = requests.map(r => r.messages.flatMap(m => m.content.map(part => part.text ?? '')).join('\n'));
  for (const i of [1, 2, 3, 4, 6]) {
    const prev = requests[i - 1]!, next = requests[i]!;
    assert.deepEqual(withoutCacheControl(next.system), withoutCacheControl(prev.system));
    assert.deepEqual(withoutCacheControl(next.messages.slice(0, prev.messages.length)), withoutCacheControl(prev.messages));
  }
  assert.match(texts[0]!, /<memory>[\s\S]*Original pin[\s\S]*<\/memory>/);
  assert.doesNotMatch(texts[2]!, /<world-delta |<memory-delta>|\(continue\)/);
  assert.match(texts[3]!, /<world-delta [\s\S]*<worker id="child"/);
  assert.match(texts[3]!, /<memory-delta>\n<updated id="rule">[\s\S]*Updated pin/);
  for (const pattern of [/<world-delta /g, /<memory-delta>/g, /Original pin/g, /Updated pin/g]) {
    assert.equal(texts[4]!.match(pattern)?.length, 1);
  }
  assert.match(texts[5]!, /<memory>[\s\S]*Updated pin[\s\S]*<\/memory>/);
  assert.match(texts[5]!, /<compact-handoff>[\s\S]*Retained evidence[\s\S]*handover[\s\S]*<\/compact-handoff>/);
  assert.match(texts[5]!, /\n<world[ >]/);
  assert.doesNotMatch(texts[6]!, /Original pin|<memory-delta>|test start|test more/);
  assert.match(texts[5]!, /<entry id="inbox:root:\d+" kind="owner"[^>]*>\ntest rotate\n<\/entry>/);
  assert.equal(texts[6]!.match(/test rotate/g)?.length, 1);
  const hints = texts.map(text => Array.from(text.matchAll(/<sys kind="compact_hint"(?: urgency="(high|urgent)")? ts="/g), m => m[1] ?? 'soft'));
  assert.deepEqual(hints, [[], ['soft'], ['soft', 'high'], ['soft', 'high', 'urgent'], ['soft', 'high', 'urgent'], [], ['soft']]);
  assert.doesNotMatch(texts.join('\n'), /<sys kind="compact_hint"[^>]*(?:level=|used=|cap=)/);
  const delivered = db.raw.prepare(
    "SELECT ref_id, coalesce(payload ->> 'text', payload ->> 'body') text, payload ->> 'fallback' fallback FROM inbox WHERE target_actor_id='user' AND sender_id='root' ORDER BY seq",
  ).all();
  assert.deepEqual(delivered.map(r => [r.ref_id, r.text, r.fallback]), [
    [null, 'delivered', null],
    ['I1', 'annotated', null],
    [null, 'done 4', 'api_root_plaintext_reply'],
  ]);
  const hintsAfterFresh = db.raw.prepare(
    "SELECT seq, read_urgency urgency, payload ->> 'inboxSeqs' AS seqs FROM inbox WHERE target_actor_id='root' AND sender_id='system' AND kind='delivery_hint' ORDER BY seq",
  ).all();
  assert.deepEqual(hintsAfterFresh.map(r => [r.seq, r.urgency, r.seqs]), [[7, 'now', '[6]'], [9, 'next', '[8]']]);
  const receipt = db.raw.prepare("SELECT id,turn_id,meta ->> 'compactTurnId' tid,meta ->> 'compactLeaseEpoch' epoch FROM messages_meta WHERE kind='compact'").get();
  assert.ok(receipt?.turn_id && receipt.tid === receipt.turn_id && Number(receipt.epoch) > 0);
  const active = db.raw.prepare("SELECT entry_id FROM view_entries WHERE active=1 AND entry_kind IN ('compact','note') ORDER BY entry_kind").all();
  assert.deepEqual(active.map(r => r.entry_id), [receipt.id, 'save']);
  const usage = db.raw.prepare("SELECT meta ->> 'contextTokens' ctx, meta ->> 'contextWindowTokens' win FROM messages_meta WHERE role='assistant' ORDER BY rowid").all();
  assert.deepEqual(usage.map(r => [r.ctx, r.win]), [91000, 91100, 66000, 67100].map(n => [n, 200000]));
  const turns = listTraceTurns(db.raw, { actorId: 'root' }).reverse();
  assert.deepEqual((await Promise.all(turns.map(r => readTraceTurn(db.raw, tracesDir, r)))).map(t => t.manifest.requests.length), [3, 1, 2, 1]);
  assert.equal(db.raw.prepare('SELECT COUNT(*) n FROM api_spend').get()?.n, 7);
});

it('publishes the worker context watermark to its parent and resumes after ctx compact', { timeout: 90000 }, async t => {
  if (!tryResolveLiveBwrap()) return t.skip('[CAPABILITY_SKIP] Linux bwrap unavailable');
  const { requests, actor, turn, respondWith } = await piWorkspace(t, makeTmpDir('pi-worker-'));
  await actor('child', 'worker');
  respondWith((res, step) => anthropic(res, step,
    step === 1 ? 'ctx post --to parent -m report' : step === 4 ? 'ctx compact -m checkpoint' : undefined,
    step <= 2 ? 71000 : 51000));
  const first = await turn('report', 'child');
  const root = await turn('receive');
  assert.equal(first.status, 'completed', first.reason);
  assert.equal(root.status, 'completed', root.reason);
  const report = requests[2]!.messages[0]!.content[0]!.text!;
  assert.match(report, /<ch:worker [^>]*from="child"[^>]*>\nreport/);
  assert.doesNotMatch(report, /<ch:worker [^>]*ctx="/);
  const compact = await turn('compact', 'child');
  assert.equal(compact.status, 'completed', compact.reason);
  const resumed = await turn('reconnect', 'child');
  assert.equal(resumed.status, 'completed', resumed.reason);
  assert.notEqual(resumed.externalSessionId, first.externalSessionId);
  assert.match(requests[4]!.messages[0]!.content[0]!.text!, /<compact-handoff>[\s\S]*checkpoint/);
});

it('rotates only after a committed root compact and starts from its new boundary', { timeout: 90000 }, async t => {
  if (!tryResolveLiveBwrap()) return t.skip('[CAPABILITY_SKIP] Linux bwrap unavailable');
  const { db, requests, turn, respondWith } = await piWorkspace(t, makeTmpDir('pi-handoff-'));
  respondWith((res, step) => anthropic(res, step,
    step === 1 ? 'ctx compact --invalid-flag' : step === 2 ? 'ctx compact -m checkpoint' : undefined));
  const result = await turn('handoff');
  assert.equal(result.status, 'completed', result.reason);
  assert.equal(requests.length, 3);
  assert.equal(db.raw.prepare("SELECT COUNT(*) n FROM messages_meta WHERE kind='compact'").get()?.n, 1);
  assert.match(JSON.stringify(requests[1]!.messages), /invalid-flag/);
  const fresh = requests[2]!.messages[0]!.content[0]!.text!;
  assert.match(fresh, /<compact-handoff>[\s\S]*checkpoint/);
  assert.doesNotMatch(fresh, /invalid-flag/);
});

it('stops a running Pi tool after one side effect and never repeats it on resume', { timeout: 90000 }, async t => {
  if (!tryResolveLiveBwrap()) return t.skip('[CAPABILITY_SKIP] Linux bwrap unavailable');
  const { cwd, db, requests, actor, turn, respondWith } = await piWorkspace(t, makeTmpDir('pi-tool-'));
  await actor('child', 'worker');
  const controller = new AbortController();
  controller.abort('owner_stop_worker');
  const before = await turn('never-dispatched', 'child', controller.signal);
  assert.equal(before.status, 'interrupted');
  assert.equal(requests.length, 0);
  const first = await turn('initial', 'child');
  assert.ok(first.externalSessionId);
  respondWith((res, step) => anthropic(res, step, step === 2
    ? 'echo started >> effect; sleep 2; echo late >> effect' : undefined));
  const stop = new AbortController();
  const pending = turn('tool', 'child', stop.signal);
  const file = path.join(cwd, 'effect');
  const until = Date.now() + 20000;
  while (Date.now() < until && !await fs.stat(file).catch(() => null)) {
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  stop.abort('owner_stop_worker');
  const interrupted = await pending;
  assert.equal(interrupted.status, 'interrupted');
  const resumed = await turn('resume', 'child');
  assert.equal(resumed.status, 'completed', resumed.reason);
  assert.equal(resumed.externalSessionId, first.externalSessionId);
  await new Promise(resolve => setTimeout(resolve, 2100));
  assert.equal(await fs.readFile(file, 'utf8'), 'started\n');
  assert.equal(requests.length, 3);
  assert.equal(db.raw.prepare('SELECT COUNT(*) n FROM api_spend').get()?.n, 3);
});

for (const reason of ['inbox_interrupt', 'owner_stop_worker', 'lease_loss'] as const) {
  it('cancels a live Pi stream on ' + reason + ' and resumes once with partial spend', { timeout: 90000 }, async t => {
    if (!tryResolveLiveBwrap()) return t.skip('[CAPABILITY_SKIP] Linux bwrap unavailable');
    const { client, db, requests, actor, turn, respondWith } = await piWorkspace(t, makeTmpDir('pi-cancel-'));
    await actor('child', 'worker');
    const first = await turn('initial', 'child');
    const started = Promise.withResolvers<void>(), closed = Promise.withResolvers<void>();
    respondWith((res, step) => {
      if (step !== 2) return anthropic(res, step);
      res.once('close', () => closed.resolve());
      const message = { id: 'partial', type: 'message', role: 'assistant', model, content: [],
        usage: { input_tokens: 1234, output_tokens: 0, cost: 0.005 } };
      res.write('event: message_start\ndata: ' + JSON.stringify({ type: 'message_start', message }) + '\n\n');
      res.write('event: content_block_start\ndata: ' + JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }) + '\n\n');
      res.write('event: content_block_delta\ndata: ' + JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'partial' } }) + '\n\n');
      setTimeout(started.resolve, 150);
    });
    assert.equal(first.status, 'completed');
    assert.ok(first.externalSessionId);
    let lease: { turnId: string; epoch: number } | undefined;
    if (reason === 'lease_loss') {
      client.acquireTurn = async (actorId, turnId) => {
        const lock = await client.request<Awaited<ReturnType<BoundaryClient['acquireTurn']>>>({
          op: 'turn.acquire', actorId, turnId, leaseTtlMs: 1800,
        });
        if (lock.ok) lease = { turnId, epoch: lock.leaseEpoch };
        return lock;
      };
    }
    const controller = new AbortController();
    const pending = turn('abort', 'child', controller.signal);
    await Promise.race([started.promise, pending.then(r => { throw new Error(JSON.stringify(r)); })]);
    const before = Date.now();
    if (reason === 'inbox_interrupt') {
      await client.request({ op: 'inbox.post', message: { targetActorId: 'child',
        senderId: 'root', kind: 'message', readUrgency: 'interrupt', payload: { text: 'received-interrupt-event' } } });
    } else if (reason === 'lease_loss') {
      assert.ok(lease);
      assert.ok((await client.releaseTurn('child', lease.turnId, lease.epoch, { outcome: 'interrupted' })).released);
    } else {
      controller.abort(reason);
    }
    const [interrupted] = await Promise.all([pending, closed.promise]);
    assert.ok(Date.now() - before < 5000, 'upstream and RPC must stop before the 30s watchdog');
    const resumed = await turn('resume', 'child');
    assert.equal(interrupted.status, 'interrupted');
    assert.equal(interrupted.reason, reason === 'lease_loss' ? 'turn_not_owned' : reason);
    assert.equal(resumed.externalSessionId, first.externalSessionId);
    assert.equal(requests.length, 3);
    assert.equal(resumed.status, 'completed');
    assert.deepEqual(db.raw.prepare('SELECT cost_microcents FROM api_spend ORDER BY rowid').all().map(r => r.cost_microcents),
      [1200000, 500000, 1200000]);
    assert.deepEqual(db.raw.prepare('SELECT input_tokens FROM provider_spend_accounting ORDER BY rowid').all().map(r => r.input_tokens),
      [13, 1234, 13]);
    const text = JSON.stringify(requests[2]!.messages);
    assert.match(text, /test resume/);
    if (reason === 'inbox_interrupt') assert.equal(text.match(/received-interrupt-event/g)?.length, 1);
  });
}

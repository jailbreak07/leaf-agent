import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { createSandboxDriver } from '../../execd/src/index.ts';
import { startKernel } from '../../kernel/src/index.ts';
import { runFixtureTurn } from './helpers/mock-turn.ts';
import {
  BoundaryClient,
  BUILTIN_TOOL_DECLARATIONS,
  classifyError,
  ConcurrencyGate,
  createModelProvider,
  EXPIRED_TOOL_PLACEHOLDER,
  parseRetryAfterMs,
  ProviderHttpError,
  ReadOnlyLocalStore,
  type StreamEvent,
  ToolExecutorBridge,
} from '../src/index.ts';

interface RunningServer {
  baseUrl: string;
  close: () => Promise<void>;
}

async function startHttpServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse, rawBody: string) => void | Promise<void>,
): Promise<RunningServer> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      Promise.resolve(handler(req, res, rawBody)).catch((err) => {
        if (!res.headersSent) {
          res.statusCode = 500;
          res.end(String(err));
        } else {
          res.destroy();
        }
      });
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
  };
}

describe('Real HTTP SSE LLM providers, classify retry/gate, and built-in tools E2E', () => {
  const servers: RunningServer[] = [];
  const tempDirs: string[] = [];

  function makeDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-real-llm-tools-'));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    for (const s of servers.splice(0)) {
      await s.close();
    }
    for (const d of tempDirs.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  for (const status of [200, 404, 401, 500]) {
    it(`API ${status} preserves each originating thread through boundary.commit`, async () => {
      const dir = makeDir();
      let body = '';
      const server = await startHttpServer((_req, res, rawBody) => {
        body = rawBody;
        if (status !== 200) {
          res.writeHead(status, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'provider failure' } }));
          return;
        }
        const args = { to: 'user', kind: 'issue_say', issueId: 'I42', body: 'reply', end: true };
        const call = { index: 0, id: 'post1', type: 'function', function: { name: 'post', arguments: JSON.stringify(args) } };
        const delta = { role: 'assistant', tool_calls: [call] };
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: 'tool_calls' }] })}\n\ndata: [DONE]\n\n`);
      });
      servers.push(server);
      const kernel = await startKernel({
        stateDbPath: path.join(dir, 'state.db'), tracesDir: path.join(dir, 'traces'), socketPath: path.join(dir, 'kernel.sock'),
      });
      const admin = new BoundaryClient(kernel.config.socketPath);
      try {
        await admin.connect();
        await admin.upsertActor({ id: 'root', kind: 'root', name: 'root', model: 'gpt-4o', workDir: dir });
        const expected = new Map<string | null, number[]>();
        const inputs = status === 200 ? ['I42'] : status === 404 ? [null] : status === 401 ? ['I42', 'I43', 'I42'] : [null, 'I42'];
        for (const refId of inputs) {
          const { inboxSeq } = await admin.postInbox({
            targetActorId: 'root', senderId: 'user', kind: refId ? 'issue_say' : 'user_message', refId, payload: { text: refId ?? 'main' },
          });
          expected.set(refId, [...(expected.get(refId) ?? []), inboxSeq]);
        }
        await admin.postInbox({
          targetActorId: 'root', senderId: 'worker', kind: 'message', refId: 'I99', readUrgency: 'next', payload: { text: 'passive' },
        });
        const result = await runFixtureTurn({
          dbPath: kernel.config.stateDbPath, tracesDir: kernel.config.tracesDir, socketPath: kernel.config.socketPath,
          actorId: 'root', sessionId: 'sess-routing', runtimeMode: 'api', env: {}, retryMaxAttempts: 1,
          provider: createModelProvider({ kind: 'custom', apiKey: 'fake', baseUrl: `${server.baseUrl}/v1`, retry: false }),
          toolExecutor: new ToolExecutorBridge({
            tracesDir: kernel.config.tracesDir, maxInlineBytes: 256, traceRetentionDays: 14,
            runtime: { worktreeRoot: dir, writeScope: ['.'], sandbox: createSandboxDriver({ mode: 'local' }), actorId: 'root' },
          }),
        });
        assert.equal(result.status, status === 200 ? 'completed' : 'failed', result.reason);
        if (status === 200) {
          const post = JSON.parse(body).tools.find((tool: { function: { name: string } }) => tool.function.name === 'post');
          assert.equal(post.function.parameters.properties.refId.type, 'string');
          assert.equal(post.function.parameters.properties.issueId.type, 'string');
        }
        const rows = kernel.db.raw.prepare("SELECT kind, ref_id, payload FROM inbox WHERE target_actor_id='user' ORDER BY seq").all();
        assert.deepEqual(rows.map(row => row.ref_id), [...expected.keys()]);
        for (const row of rows) {
          assert.equal(row.kind, status === 200 ? 'issue_say' : 'alert');
          const payload = JSON.parse(String(row.payload));
          if (status === 200) assert.equal(payload.text, 'reply');
          else assert.deepEqual(payload.inboxSeqs, expected.get(row.ref_id as string | null));
        }
      } finally {
        await admin.close();
        await kernel.stop();
      }
    });
  }

  for (const finish of ['length', 'tool_calls']) {
    it(`settles the whole write/read batch on finish_reason=${finish}`, async () => {
      const dir = makeDir();
      const truncated = finish === 'length';
      let requests = 0;
      const server = await startHttpServer((_req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const frame = (delta: object, finish_reason: string | null = null) => {
          res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
        };
        if (++requests === 1) {
          frame({
            role: 'assistant',
            tool_calls: [
              { index: 0, id: 'call1', type: 'function', function: { name: 'write', arguments: '{"path":"new.txt","content":"marker"}' } },
              { index: 1, id: 'call2', type: 'function', function: { name: 'read', arguments: truncated ? '{"path":"pro' : '{"path":"probe.txt"}' } },
            ],
          });
          frame({}, finish);
        } else {
          frame({ role: 'assistant', content: '结束' });
          frame({}, 'stop');
        }
        res.end('data: [DONE]\n\n');
      });
      servers.push(server);
      const kernel = await startKernel({
        stateDbPath: path.join(dir, 'state.db'),
        tracesDir: path.join(dir, 'traces'),
        socketPath: path.join(dir, 'kernel.sock'),
        groupCommitMs: 2,
      });
      const admin = new BoundaryClient(kernel.config.socketPath);
      try {
        await admin.connect();
        await admin.upsertActor({ id: 'root', kind: 'root', name: 'root' });
        await admin.upsertActor({
          id: 'w', name: 'worker', kind: 'worker', parentId: 'root', workDir: dir, model: 'gpt-4o',
        });
        fs.writeFileSync(path.join(dir, 'probe.txt'), 'probe');
        const msg = await admin.postInbox({
          targetActorId: 'w', senderId: 'root', kind: 'message', payload: { text: '写 new.txt 再读取 probe.txt' },
        });
        const result = await runFixtureTurn({
          dbPath: kernel.config.stateDbPath, tracesDir: kernel.config.tracesDir, socketPath: kernel.config.socketPath,
          actorId: 'w', sessionId: 'sess-batch', runtimeMode: 'api', env: {},
          provider: createModelProvider({
            kind: 'custom', apiKey: 'fake', baseUrl: `${server.baseUrl}/v1`, retry: false,
          }),
          toolExecutor: new ToolExecutorBridge({
            tracesDir: kernel.config.tracesDir, maxInlineBytes: 256, traceRetentionDays: 14,
            runtime: {
              worktreeRoot: dir, writeScope: ['.'], sandbox: createSandboxDriver({ mode: 'local' }),
              actorId: 'w', parentId: 'root',
            },
          }),
        });
        const output = path.join(dir, 'new.txt');
        if (truncated) {
          assert.equal(fs.existsSync(output), false);
          assert.equal(result.reason, 'output_truncated');
        } else {
          assert.equal(fs.readFileSync(output, 'utf8'), 'marker');
        }
        assert.equal(requests, truncated ? 1 : 2);
        assert.equal(result.status, truncated ? 'failed' : 'completed');
        assert.deepEqual(result.drainedInboxSeqs, truncated ? [] : [msg.inboxSeq]);
        const db = kernel.db.raw;
        const inbox = db.prepare("SELECT drained_at FROM inbox WHERE target_actor_id='w' AND seq=?").get(msg.inboxSeq);
        assert.ok(inbox);
        assert.equal(inbox.drained_at === null, truncated);
        const attempt = db.prepare("SELECT status, failure_reason FROM turn_attempts WHERE actor_id='w'").get();
        assert.equal(attempt?.status, result.status);
        assert.equal(attempt.failure_reason, truncated ? 'output_truncated' : null);
        const tools = db.prepare("SELECT * FROM messages_meta WHERE actor_id='w' AND role='tool'").all();
        assert.equal(tools.length, truncated ? 0 : 2);
        const first = db.prepare("SELECT meta FROM messages_meta WHERE actor_id='w' AND role='assistant' ORDER BY created_at LIMIT 1").get();
        assert.equal(JSON.parse(String(first?.meta)).stopReason, finish);
      } finally {
        await admin.close();
        await kernel.stop();
      }
    });
  }

  it('streams OpenAI Chat Completions SSE and Responses API SSE with incremental tool_call assembly', async () => {
    const srv = await startHttpServer((req, res) => {
      if (req.url === '/v1/chat/completions') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
        const frames = [
          { choices: [{ delta: { content: 'Hello ' }, finish_reason: null }] },
          { choices: [{ delta: { content: 'world!' }, finish_reason: null }] },
          {
            choices: [
              {
                delta: {
                  tool_calls: [
                    { index: 0, id: 'call_oa_1', function: { name: 'read', arguments: '{"pa' } },
                  ],
                },
                finish_reason: null,
              },
            ],
          },
          {
            choices: [
              {
                delta: {
                  tool_calls: [{ index: 0, function: { arguments: 'th":"README.md"}' } }],
                },
                finish_reason: 'tool_calls',
              },
            ],
          },
          { choices: [], usage: { prompt_tokens: 120, completion_tokens: 45 } },
        ];
        for (const f of frames) {
          res.write(`data: ${JSON.stringify(f)}\n\n`);
        }
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }

      if (req.url === '/v1/responses') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
        res.write(
          `event: response.output_item.added\ndata: ${JSON.stringify({
            type: 'response.output_item.added',
            item: { id: 'msg_1', type: 'message', role: 'assistant', status: 'in_progress', content: [] },
          })}\n\n`,
        );
        res.write(
          `event: response.content_part.added\ndata: ${JSON.stringify({
            type: 'response.content_part.added',
            part: { type: 'output_text', text: '' },
          })}\n\n`,
        );
        res.write(
          `event: response.output_text.delta\ndata: ${JSON.stringify({
            type: 'response.output_text.delta',
            delta: 'Resp ',
          })}\n\n`,
        );
        res.write(
          `event: response.output_text.delta\ndata: ${JSON.stringify({
            type: 'response.output_text.delta',
            delta: 'OK',
          })}\n\n`,
        );
        res.write(
          `event: response.output_item.done\ndata: ${JSON.stringify({
            type: 'response.output_item.done',
            item: { id: 'msg_1', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Resp OK' }] },
          })}\n\n`,
        );
        res.write(
          `event: response.output_item.added\ndata: ${JSON.stringify({
            type: 'response.output_item.added',
            item: { id: 'fc_1', type: 'function_call', call_id: 'call_resp_1', name: 'bash', arguments: '' },
          })}\n\n`,
        );
        res.write(
          `event: response.function_call_arguments.delta\ndata: ${JSON.stringify({
            type: 'response.function_call_arguments.delta',
            item_id: 'fc_1',
            output_index: 1,
            delta: '{"command":',
          })}\n\n`,
        );
        res.write(
          `event: response.function_call_arguments.delta\ndata: ${JSON.stringify({
            type: 'response.function_call_arguments.delta',
            item_id: 'fc_1',
            output_index: 1,
            delta: '"echo hi"}',
          })}\n\n`,
        );
        res.write(
          `event: response.function_call_arguments.done\ndata: ${JSON.stringify({
            type: 'response.function_call_arguments.done',
            item_id: 'fc_1',
            output_index: 1,
            arguments: '{"command":"echo hi"}',
          })}\n\n`,
        );
        res.write(
          `event: response.output_item.done\ndata: ${JSON.stringify({
            type: 'response.output_item.done',
            item: { id: 'fc_1', type: 'function_call', call_id: 'call_resp_1', name: 'bash', arguments: '{"command":"echo hi"}' },
          })}\n\n`,
        );
        res.write(
          `event: response.completed\ndata: ${JSON.stringify({
            type: 'response.completed',
            response: { status: 'completed', usage: { input_tokens: 88, output_tokens: 33, total_tokens: 121 } },
          })}\n\n`,
        );
        res.end();
        return;
      }

      res.writeHead(404);
      res.end('not found');
    });
    servers.push(srv);

    // 1. OpenAI Chat Completions SSE
    const chatEvents: StreamEvent[] = [];
    const openaiChat = createModelProvider({
      kind: 'openai',
      apiKey: 'sk-test-chat',
      baseUrl: `${srv.baseUrl}/v1`,
      retry: false,
    });
    const chatRes = await openaiChat.generate({
      model: 'gpt-5.4',
      system: 'sys',
      messages: [{ role: 'user', content: 'hi' }],
      tools: BUILTIN_TOOL_DECLARATIONS,
      onEvent: (e) => chatEvents.push(e),
    });
    assert.equal(chatRes.text, 'Hello world!');
    assert.equal(chatRes.stopReason, 'tool_calls');
    assert.deepEqual(chatRes.toolCalls, [
      { callId: 'call_oa_1', tool: 'read', args: { path: 'README.md' } },
    ]);
    assert.equal(chatRes.usage.inputTokens, 120);
    assert.equal(chatRes.usage.outputTokens, 45);
    assert.ok(chatEvents.some((e) => e.type === 'text_delta' && e.text === 'Hello '));
    assert.ok(chatEvents.some((e) => e.type === 'tool_call_delta' && e.callId === 'call_oa_1'));

    // 2. OpenAI Responses API SSE (via custom gateway env injection proving zero hardcoded URL)
    const customResp = createModelProvider({
      kind: 'custom',
      apiMode: 'responses',
      env: {
        LEAF_CUSTOM_GATEWAY_API_KEY: 'gw-env-key',
        LEAF_CUSTOM_GATEWAY_BASE_URL: `${srv.baseUrl}/v1`,
      },
      retry: false,
    });
    const respRes = await customResp.generate({
      model: 'gpt-5.4',
      system: 'sys',
      messages: [{ role: 'user', content: 'run' }],
      tools: BUILTIN_TOOL_DECLARATIONS,
    });
    assert.equal(respRes.text, 'Resp OK');
    assert.equal(respRes.stopReason, 'tool_calls');
    assert.equal(respRes.toolCalls.length, 1);
    assert.ok(respRes.toolCalls[0].callId.startsWith('call_resp_1'));
    assert.equal(respRes.toolCalls[0].tool, 'bash');
    assert.deepEqual(respRes.toolCalls[0].args, { command: 'echo hi' });
    assert.equal(respRes.usage.inputTokens, 88);
    assert.equal(respRes.usage.outputTokens, 33);
  });

  it('streams Anthropic Messages SSE with incremental input_json_delta tool assembly', async () => {
    const srv = await startHttpServer((req, res) => {
      assert.ok(req.url?.startsWith('/v1/messages'), `unexpected anthropic url: ${req.url}`);
      assert.equal(req.headers['x-api-key'], 'sk-' + 'ant-test');
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const writeEvt = (event: string, data: unknown) => {
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      };
      writeEvt('message_start', { type: 'message_start', message: { usage: { input_tokens: 210 } } });
      writeEvt('content_block_start', {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'text', text: '' },
      });
      writeEvt('content_block_delta', {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: 'Checking file...' },
      });
      writeEvt('content_block_stop', { type: 'content_block_stop', index: 0 });
      writeEvt('content_block_start', {
        type: 'content_block_start',
        index: 1,
        content_block: { type: 'tool_use', id: 'toolu_01', name: 'edit', input: {} },
      });
      writeEvt('content_block_delta', {
        type: 'content_block_delta',
        index: 1,
        delta: { type: 'input_json_delta', partial_json: '{"path":"a.ts",' },
      });
      writeEvt('content_block_delta', {
        type: 'content_block_delta',
        index: 1,
        delta: { type: 'input_json_delta', partial_json: '"oldText":"x","newText":"y"}' },
      });
      writeEvt('content_block_stop', { type: 'content_block_stop', index: 1 });
      writeEvt('message_delta', {
        type: 'message_delta',
        delta: { stop_reason: 'tool_use' },
        usage: { output_tokens: 64 },
      });
      writeEvt('message_stop', { type: 'message_stop' });
      res.end();
    });
    servers.push(srv);

    const anthropic = createModelProvider({
      kind: 'anthropic',
      env: {
        ANTHROPIC_API_KEY: 'sk-' + 'ant-test',
        ANTHROPIC_BASE_URL: `${srv.baseUrl}/v1`,
      },
      retry: false,
    });
    const out = await anthropic.generate({
      model: 'claude-sonnet-4-5',
      system: 'sys',
      messages: [{ role: 'user', content: 'edit a.ts' }],
      tools: BUILTIN_TOOL_DECLARATIONS,
    });
    assert.equal(out.text, 'Checking file...');
    assert.equal(out.stopReason, 'tool_calls');
    assert.deepEqual(out.toolCalls, [
      { callId: 'toolu_01', tool: 'edit', args: { path: 'a.ts', oldText: 'x', newText: 'y' } },
    ]);
    assert.equal(out.usage.inputTokens, 210);
    assert.equal(out.usage.outputTokens, 64);
  });

  it('streams Gemini streamGenerateContent SSE with text + functionCall parts', async () => {
    const srv = await startHttpServer((req, res) => {
      assert.ok(
        req.url?.includes('/models/gemini-2.5-pro:streamGenerateContent?alt=sse'),
        `unexpected gemini url: ${req.url}`,
      );
      assert.equal(req.headers['x-goog-api-key'], 'AI' + 'za-test');
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const chunks = [
        {
          candidates: [{ content: { parts: [{ text: 'Gemini ' }] } }],
          usageMetadata: { promptTokenCount: 55, candidatesTokenCount: 10 },
        },
        {
          candidates: [
            {
              content: {
                parts: [
                  { text: 'calling tool.' },
                  { functionCall: { name: 'post', args: { to: 'parent', body: 'done', end: true } } },
                ],
              },
              finishReason: 'STOP',
            },
          ],
          usageMetadata: { promptTokenCount: 55, candidatesTokenCount: 28 },
        },
      ];
      for (const c of chunks) {
        res.write(`data: ${JSON.stringify(c)}\n\n`);
      }
      res.end();
    });
    servers.push(srv);

    const gemini = createModelProvider({
      kind: 'gemini',
      apiKey: 'AI' + 'za-test',
      baseUrl: srv.baseUrl,
      retry: false,
    });
    const out = await gemini.generate({
      model: 'gemini-2.5-pro',
      system: 'sys',
      messages: [{ role: 'user', content: 'go' }],
      tools: BUILTIN_TOOL_DECLARATIONS,
    });
    assert.equal(out.text, 'Gemini calling tool.');
    assert.equal(out.stopReason, 'tool_calls');
    assert.equal(out.toolCalls.length, 1);
    assert.equal(out.toolCalls[0].tool, 'post');
    assert.deepEqual(out.toolCalls[0].args, { to: 'parent', body: 'done', end: true });
    assert.ok(out.toolCalls[0].callId.length > 0);
    assert.equal(out.usage.inputTokens, 55);
    assert.equal(out.usage.outputTokens, 28);
  });

  it('retries 429 (with Retry-After), 529 overloaded, and truncated SSE streams, while failing fast on 401/400 context_length', async () => {
    let retryableAttempts = 0;
    let fatalAttempts = 0;
    const srv = await startHttpServer((req, res) => {
      if (req.url === '/v1/chat/completions') {
        const auth = req.headers.authorization;
        if (auth === 'Bearer sk-fatal-401') {
          fatalAttempts += 1;
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'invalid_api_key' } }));
          return;
        }
        if (auth === 'Bearer sk-fatal-ctx') {
          fatalAttempts += 1;
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { code: 'context_length_exceeded', message: 'maximum context length exceeded' } }));
          return;
        }

        retryableAttempts += 1;
        if (retryableAttempts === 1) {
          res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '0.03' });
          res.end(JSON.stringify({ error: { message: 'rate limit exceeded' } }));
          return;
        }
        if (retryableAttempts === 2) {
          res.writeHead(529, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { type: 'overloaded_error', message: 'overloaded' } }));
          return;
        }
        if (retryableAttempts === 3) {
          // Prematurely truncated SSE stream without [DONE] or finish_reason
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'half...' }, finish_reason: null }] })}\n\n`);
          res.end();
          return;
        }

        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(
          `data: ${JSON.stringify({ choices: [{ delta: { content: 'Recovered!' }, finish_reason: 'stop' }] })}\n\n`,
        );
        res.write('data: [DONE]\n\n');
        res.end();
      }
    });
    servers.push(srv);

    const retries: Array<{ attempt: number; kind: string; delayMs: number }> = [];
    const gate = new ConcurrencyGate({ maxConcurrent: 2 });
    const provider = createModelProvider({
      kind: 'openai',
      apiKey: 'sk-retry-ok',
      baseUrl: `${srv.baseUrl}/v1`,
      gate,
      retry: {
        maxRetries: 4,
        baseDelayMs: 10,
        jitterRatio: 0,
        onRetry: (info) =>
          retries.push({
            attempt: info.attempt,
            kind: info.classified.kind,
            delayMs: info.delayMs,
          }),
      },
    });

    const recovered = await provider.generate({
      model: 'gpt-5.4',
      system: 'sys',
      messages: [{ role: 'user', content: 'test retry' }],
      tools: [],
    });
    assert.equal(recovered.text, 'Recovered!');
    assert.equal(retryableAttempts, 4);
    assert.deepEqual(
      retries.map((r) => r.kind),
      ['throttle', 'throttle', 'transport'],
    );
    assert.equal(retries[0].delayMs, 30); // Retry-After: 0.03s -> 30ms
    assert.equal(gate.stats().totalCooldowns, 1);

    // Fatal 401 -> no retry
    const authProvider = createModelProvider({
      kind: 'openai',
      apiKey: 'sk-fatal-401',
      baseUrl: `${srv.baseUrl}/v1`,
      retry: { maxRetries: 3, baseDelayMs: 5 },
    });
    await assert.rejects(
      () => authProvider.generate({ model: 'gpt-5.4', system: 'sys', messages: [{ role: 'user', content: 'x' }], tools: [] }),
      (err: unknown) => err instanceof ProviderHttpError && classifyError(err).kind === 'auth',
    );
    assert.equal(fatalAttempts, 1);

    // Fatal 400 context_length_exceeded -> no retry
    const ctxProvider = createModelProvider({
      kind: 'openai',
      apiKey: 'sk-fatal-ctx',
      baseUrl: `${srv.baseUrl}/v1`,
      retry: { maxRetries: 3, baseDelayMs: 5 },
    });
    await assert.rejects(
      () => ctxProvider.generate({ model: 'gpt-5.4', system: 'sys', messages: [{ role: 'user', content: 'x' }], tools: [] }),
      (err: unknown) => err instanceof ProviderHttpError && classifyError(err).kind === 'context_length',
    );
    assert.equal(fatalAttempts, 2);

    // Retry-After HTTP-date parsing sanity check
    const fixedNow = Date.UTC(2026, 11, 6, 0, 0, 0);
    assert.equal(parseRetryAfterMs('Wed, 06 Dec 2026 00:00:05 GMT', fixedNow), 5000);
  });

  it('aborts an active SSE stream immediately via AbortSignal and enforces ConcurrencyGate limits', async () => {
    let serverSawClose = false;
    const srv = await startHttpServer((req, res) => {
      if (req.url === '/v1/chat/completions') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(
          `data: ${JSON.stringify({ choices: [{ delta: { content: 'chunk-1' }, finish_reason: null }] })}\n\n`,
        );
        const timer = setInterval(() => {
          if (!res.destroyed) {
            res.write(
              `data: ${JSON.stringify({ choices: [{ delta: { content: 'slow' }, finish_reason: null }] })}\n\n`,
            );
          }
        }, 500);
        req.on('close', () => {
          serverSawClose = true;
          clearInterval(timer);
        });
      }
    });
    servers.push(srv);

    const provider = createModelProvider({
      kind: 'openai',
      apiKey: 'sk-abort',
      baseUrl: `${srv.baseUrl}/v1`,
      retry: false,
    });
    const controller = new AbortController();
    const received: string[] = [];

    const t0 = Date.now();
    await assert.rejects(
      () =>
        provider.generate(
          {
            model: 'gpt-5.4',
            system: 'sys',
            messages: [{ role: 'user', content: 'stream' }],
            tools: [],
            onEvent: (ev) => {
              if (ev.type === 'text_delta') {
                received.push(ev.text);
                controller.abort('user_cancelled');
              }
            },
          },
          controller.signal,
        ),
      (err: unknown) => classifyError(err).kind === 'aborted',
    );
    const elapsed = Date.now() - t0;
    assert.deepEqual(received, ['chunk-1']);
    assert.ok(elapsed < 2000, `expected fast abort, took ${elapsed}ms`);

    // Wait briefly for socket close propagation
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(serverSawClose, true);

    // ConcurrencyGate maxConcurrent + queued AbortSignal
    const gate = new ConcurrencyGate({ maxConcurrent: 2 });
    let peak = 0;
    let active = 0;
    const tasks = Array.from({ length: 5 }, () =>
      gate.run(async () => {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, 20));
        active -= 1;
      }),
    );
    await Promise.all(tasks);
    assert.equal(peak, 2);
    assert.equal(gate.stats().active, 0);

    // Abort a queued waiter cleanly
    const hold1 = await gate.acquire();
    const hold2 = await gate.acquire();
    const waiterAbort = new AbortController();
    const queuedPromise = gate.acquire(waiterAbort.signal);
    assert.equal(gate.stats().queued, 1);
    waiterAbort.abort('cancel_queue');
    await assert.rejects(() => queuedPromise, /cancel_queue/);
    assert.equal(gate.stats().queued, 0);
    hold1();
    hold2();
    assert.equal(gate.stats().active, 0);
  });

  it('runs full multi-step leaf-kernel + runner turn with real SSE LLM and all 5 built-in tools + traces/ CAS spill & expiry', async () => {
    const dir = makeDir();
    const worktreeRoot = path.join(dir, 'worktree');
    fs.mkdirSync(worktreeRoot, { recursive: true });
    const outsideFile = path.join(dir, 'outside-protected.txt');
    fs.writeFileSync(outsideFile, 'do not touch', 'utf8');

    // Scripted real HTTP SSE OpenAI server inspecting previous tool results at every step
    let stepNum = 0;
    const seenToolMessages: Array<{ toolCallId: string; content: string }> = [];
    const srv = await startHttpServer((req, res, rawBody) => {
      assert.equal(req.url, '/v1/chat/completions');
      const parsed = JSON.parse(rawBody) as {
        messages: Array<{ role: string; content: string; tool_call_id?: string }>;
      };
      for (const m of parsed.messages) {
        if (m.role === 'tool' && m.tool_call_id && !seenToolMessages.some((x) => x.toolCallId === m.tool_call_id)) {
          seenToolMessages.push({ toolCallId: m.tool_call_id, content: m.content });
        }
      }

      stepNum += 1;
      res.writeHead(200, { 'content-type': 'text/event-stream' });

      const sendToolStep = (text: string, calls: Array<{ id: string; name: string; args: Record<string, unknown> }>) => {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: null }] })}\n\n`);
        calls.forEach((c, idx) => {
          const argStr = JSON.stringify(c.args);
          const mid = Math.max(1, Math.floor(argStr.length / 2));
          res.write(
            `data: ${JSON.stringify({
              choices: [
                {
                  delta: { tool_calls: [{ index: idx, id: c.id, function: { name: c.name, arguments: argStr.slice(0, mid) } }] },
                  finish_reason: null,
                },
              ],
            })}\n\n`,
          );
          res.write(
            `data: ${JSON.stringify({
              choices: [
                {
                  delta: { tool_calls: [{ index: idx, function: { arguments: argStr.slice(mid) } }] },
                  finish_reason: null,
                },
              ],
            })}\n\n`,
          );
        });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 100 * stepNum, completion_tokens: 40 } })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
      };

      if (stepNum === 1) {
        // Step 1: write inside writeScope + attempt write outside writeScope (must be blocked!)
        sendToolStep('Step 1: writing files', [
          { id: 'c_write_ok', name: 'write', args: { path: 'src/demo.txt', content: 'line1\nhello world\nline3\n' } },
          { id: 'c_write_escape', name: 'write', args: { path: outsideFile, content: 'pwned' } },
        ]);
      } else if (stepNum === 2) {
        // Step 2: read + edit
        sendToolStep('Step 2: reading and editing', [
          { id: 'c_read', name: 'read', args: { path: 'src/demo.txt', offset: 1, limit: 3 } },
          { id: 'c_edit', name: 'edit', args: { path: 'src/demo.txt', edits: [{ oldText: 'hello world', newText: 'hello leaf-vnext' }] } },
        ]);
      } else if (stepNum === 3) {
        // Step 3: bash generating large output (> 256 bytes) that spills into traces/ zstd CAS
        sendToolStep('Step 3: running bash with large output', [
          { id: 'c_bash_big', name: 'bash', args: { command: 'node -e "console.log(\'BIG_LINE_\' + \'X\'.repeat(1200))"' } },
        ]);
      } else {
        // Step 4: post to parent with end: true
        sendToolStep('Step 4: reporting to parent', [
          {
            id: 'c_post',
            name: 'post',
            args: { to: 'parent', body: 'All 5 tools verified end-to-end', end: true },
          },
        ]);
      }
    });
    servers.push(srv);

    const kernel = await startKernel({
      stateDbPath: path.join(dir, 'state.db'),
      tracesDir: path.join(dir, 'traces'),
      socketPath: path.join(dir, 'kernel.sock'),
      groupCommitMs: 2,
    });
    const admin = new BoundaryClient(kernel.config.socketPath);
    await admin.connect();

    try {
      await admin.upsertActor({
        id: 'parent1',
        kind: 'root',
        name: 'root-parent',
        budgetCents: 1000,
      });
      await admin.upsertActor({
        id: 'worker1',
        kind: 'worker',
        name: 'worker-real-tools',
        parentId: 'parent1',
        model: 'gpt-5.4',
        workDir: worktreeRoot,
        budgetCents: 1000,
      });
      await admin.postInbox({
        targetActorId: 'worker1',
        senderId: 'parent1',
        kind: 'message',
        payload: { text: 'Exercise write, read, edit, bash, and post.' },
      });

      const sandbox = createSandboxDriver({ mode: 'local' });
      const toolExecutor = new ToolExecutorBridge({
        tracesDir: kernel.config.tracesDir,
        maxInlineBytes: 256,
        traceRetentionDays: 14,
        runtime: {
          worktreeRoot,
          writeScope: ['.'],
          sandbox,
          actorId: 'worker1',
          parentId: 'parent1',
        },
      });

      const provider = createModelProvider({
        kind: 'openai',
        apiKey: 'sk-e2e-test',
        baseUrl: `${srv.baseUrl}/v1`,
        retry: { maxRetries: 2, baseDelayMs: 10 },
      });

      const summary = await runFixtureTurn({
        dbPath: kernel.config.stateDbPath,
        tracesDir: kernel.config.tracesDir,
        socketPath: kernel.config.socketPath,
        actorId: 'worker1',
        sessionId: 'sess-real-tools',
        provider,
        toolExecutor,
        maxSteps: 8,
        reserveCents: 20,
      });

      assert.equal(summary.status, 'completed', `unexpected summary: ${JSON.stringify(summary)}`);
      assert.equal(summary.stepsCompleted, 4);
      assert.equal(summary.storeStats.ipcReads, 0);
      assert.ok(summary.spilledTraceIds && summary.spilledTraceIds.length >= 1);

      // 1. Verify writeScope enforcement: outside file untouched, escape tool call returned error
      assert.equal(fs.readFileSync(outsideFile, 'utf8'), 'do not touch');
      const escapeMsg = seenToolMessages.find((m) => m.toolCallId === 'c_write_escape');
      assert.ok(escapeMsg?.content.includes('Write scope violation'));

      // 2. Verify write + edit persisted on disk
      assert.equal(
        fs.readFileSync(path.join(worktreeRoot, 'src/demo.txt'), 'utf8'),
        'line1\nhello leaf-vnext\nline3\n',
      );

      // 3. Verify large bash output was truncated inline and spilled to traces/ zstd CAS
      const bashMsg = seenToolMessages.find((m) => m.toolCallId === 'c_bash_big');
      assert.ok(bashMsg, 'bash tool result received by LLM');
      const truncMatch = /\[output truncated to 256 bytes; full output in (tool\d+)\]/.exec(bashMsg.content);
      assert.ok(truncMatch, `expected truncation notice in bash output, got: ${bashMsg.content}`);
      const spilledId = truncMatch[1];
      assert.ok(summary.spilledTraceIds.includes(spilledId));

      const roStore = new ReadOnlyLocalStore({
        dbPath: kernel.config.stateDbPath,
        tracesDir: kernel.config.tracesDir,
      });
      try {
        // Cold read within retention returns full uncompressed output
        const cold = roStore.traces.readBody(spilledId);
        assert.equal(cold.expired, false);
        assert.equal(cold.corrupt, false);
        assert.equal(cold.text, `BIG_LINE_${'X'.repeat(1200)}`);

        // Verify post tool wrote atomically to parent1 inbox in leaf-kernel
        const parentInbox = roStore.inbox.peek('parent1', 10);
        assert.equal(parentInbox.length, 1);
        assert.equal(parentInbox[0].senderId, 'worker1');
        assert.equal(parentInbox[0].payload.text, 'All 5 tools verified end-to-end');
      } finally {
        roStore.close();
      }

      // 5. Verify active trace stays pinned across +30d, then expires cleanly after compact.commit
      const futureStore = new ReadOnlyLocalStore({
        dbPath: kernel.config.stateDbPath,
        tracesDir: kernel.config.tracesDir,
        now: () => Date.now() + 30 * 86_400_000,
      });
      try {
        // Active view_entries trace is pinned and survives +30d without losing active prefix
        const pinnedRead = futureStore.traces.readBody(spilledId);
        assert.equal(pinnedRead.expired, false);
        assert.equal(pinnedRead.corrupt, false);
        assert.equal(pinnedRead.text, `BIG_LINE_${'X'.repeat(1200)}`);

        // Compacting deactivates the old view_entries and unpins the trace
        await admin.request({
          op: 'compact.commit',
          compact: {
            actorId: 'worker1',
            notes: [{ id: 'note-compact-1', content: 'Compacted history', sources: [spilledId] }],
            idempotencyKey: 'compact-unpin-real-llm-test',
          },
        });

        const expiredRead = futureStore.traces.readBody(spilledId);
        assert.equal(expiredRead.expired, true);
        assert.equal(expiredRead.corrupt, false);
        assert.equal(expiredRead.text, EXPIRED_TOOL_PLACEHOLDER);
      } finally {
        futureStore.close();
      }
    } finally {
      await admin.close();
      await kernel.stop();
    }
  });

  it('handles custom gateway gemini-4-neon SSE: stream_options.include_usage, reasoning_content, repeated tool name/index=0 quirk, split CRLF, and inline error status', async () => {
    let capturedBody: Record<string, unknown> | null = null;
    const readCaptured = () => capturedBody;
    let capturedAuth = '';
    let reqCount = 0;

    const srv = await startHttpServer((req, res, rawBody) => {
      reqCount += 1;
      capturedAuth = String(req.headers.authorization ?? '');
      capturedBody = JSON.parse(rawBody) as Record<string, unknown>;

      if (reqCount === 1) {
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
        // Split \r\n across chunks and emit reasoning_content + two tool calls that both reuse index=0 with distinct ids + repeated name
        const f1 = `data: ${JSON.stringify({
          choices: [{ delta: { reasoning_content: 'Let me inspect the file first. ' }, finish_reason: null }],
        })}\r`;
        const f2 = `\n\r\ndata: ${JSON.stringify({
          choices: [{ delta: { reasoning_content: 'Then run ctx.' }, finish_reason: null }],
        })}\r\n\r\n`;
        const f3 = `data: ${JSON.stringify({
          choices: [
            {
              delta: {
                tool_calls: [{ index: 0, id: 'call_g4_1', function: { name: 'read', arguments: '{"path":' } }],
              },
              finish_reason: null,
            },
          ],
        })}\n\n`;
        const f4 = `data: ${JSON.stringify({
          choices: [
            {
              delta: {
                tool_calls: [{ index: 0, function: { arguments: '"notes.txt"}' } }],
              },
              finish_reason: null,
            },
          ],
        })}\n\n`;
        const f5 = `data: ${JSON.stringify({
          choices: [
            {
              delta: {
                tool_calls: [{ index: 1, id: 'call_g4_2', function: { name: 'bash', arguments: '{"command":"ctx ps"}' } }],
              },
              finish_reason: 'tool_calls',
            },
          ],
        })}\n\n`;
        const f6 = `data: ${JSON.stringify({
          choices: [],
          usage: { prompt_tokens: 420, completion_tokens: 95 },
        })}\n\n`;

        res.write(f1);
        res.write(f2);
        res.write(f3);
        res.write(f4);
        res.write(f5);
        res.write(f6);
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }

      // Second request: inline SSE 400 error preserves HTTP status 400 in ProviderHttpError
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(
        `data: ${JSON.stringify({ error: { code: 400, message: 'invalid tool schema', type: 'invalid_request_error' } })}\n\n`,
      );
      res.end();
    });
    servers.push(srv);

    const provider = createModelProvider({
      kind: 'custom',
      apiKey: 'gw-live-test-key',
      baseUrl: `${srv.baseUrl}/v1`,
      retry: false,
    });

    const events: StreamEvent[] = [];
    const res1 = await provider.generate({
      model: 'gemini-4-neon',
      system: 'You are a test agent.',
      messages: [
        { role: 'user', content: 'Check notes.txt and ctx ps' },
        {
          role: 'assistant',
          content: '',
          toolCalls: [{ callId: 'prev_1', tool: 'read', args: { path: 'a.txt' } }],
        },
        { role: 'tool', toolCallId: 'prev_1', toolName: 'read', content: 'prev-ok' },
      ],
      tools: BUILTIN_TOOL_DECLARATIONS,
      onEvent: (e) => events.push(e),
    });

    assert.equal(capturedAuth, 'Bearer gw-live-test-key');
    assert.equal(readCaptured()?.stream, true);
    assert.deepEqual(readCaptured()?.stream_options, { include_usage: true });
    const sentMessages = readCaptured()?.messages as Array<Record<string, unknown>>;
    const toolMsg = sentMessages.find((m) => m.role === 'tool');
    assert.equal(toolMsg?.tool_call_id, 'prev_1');

    // Thinking deltas captured separately without polluting response.text
    assert.equal(res1.text, '');
    assert.equal(res1.thinking, 'Let me inspect the file first. Then run ctx.');
    assert.ok(events.some((e) => e.type === 'thinking_delta' && e.text.includes('inspect the file')));

    // Both tool calls assembled cleanly despite index=0 reuse & repeated function name
    assert.equal(res1.stopReason, 'tool_calls');
    assert.deepEqual(res1.toolCalls, [
      { callId: 'call_g4_1', tool: 'read', args: { path: 'notes.txt' } },
      { callId: 'call_g4_2', tool: 'bash', args: { command: 'ctx ps' } },
    ]);

    // Real usage captured; loopback 127.0.0.1 endpoint is local-free (0 cents)
    assert.equal(res1.usage.inputTokens, 420);
    assert.equal(res1.usage.outputTokens, 95);
    assert.equal(res1.usage.costCents, 0);
    assert.equal(res1.usage.billingMode, 'local_free');

    // Inline SSE error is surfaced as non-retryable failure (0 retries)
    await assert.rejects(
      () =>
        provider.generate({
          model: 'gemini-4-neon',
          system: 'sys',
          messages: [{ role: 'user', content: 'err' }],
          tools: [],
        }),
      (err: unknown) =>
        err instanceof Error && /invalid tool schema/i.test(err.message) && !classifyError(err).retryable,
    );
  });

  it('post schema enforces required [to,body], misnamed text returns tool error with zero blank bubbles, and local/compat plain-text stop delivers cleanly while empty/thought-only stays guarded', async () => {
    const dir = makeDir();
    let mode: 'misnamed_post' | 'plain_text' | 'thought_only' | 'post_tool_plain' = 'misnamed_post';
    let stepInMode = 0;
    let lastRequestBody: Record<string, unknown> | null = null;
    const server = await startHttpServer((_req, res, rawBody) => {
      stepInMode += 1;
      lastRequestBody = JSON.parse(rawBody) as Record<string, unknown>;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const frame = (delta: object, finish_reason: string | null = null) => {
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
      };
      if (mode === 'misnamed_post') {
        if (stepInMode === 1) {
          const call = {
            index: 0, id: 'call_bad_post', type: 'function',
            function: { name: 'post', arguments: JSON.stringify({ to: 'user', text: 'hi', end: true }) },
          };
          frame({ role: 'assistant', tool_calls: [call] }, 'tool_calls');
        } else {
          const call = {
            index: 0, id: 'call_good_post', type: 'function',
            function: { name: 'post', arguments: JSON.stringify({ to: 'user', body: 'hi', end: true }) },
          };
          frame({ role: 'assistant', tool_calls: [call] }, 'tool_calls');
        }
      } else if (mode === 'plain_text') {
        frame({ role: 'assistant', content: '<think>先组织一下回复</think>\n\n你好！我是本地离线模型 Qwen，很高兴为你服务。' }, 'stop');
      } else if (mode === 'thought_only') {
        frame({ role: 'assistant', reasoning_content: 'only internal reasoning', content: '<think>still thinking</think>' }, 'stop');
      } else if (mode === 'post_tool_plain') {
        if (stepInMode === 1) {
          const call = {
            index: 0, id: 'call_read_1', type: 'function',
            function: { name: 'read', arguments: JSON.stringify({ path: 'sample.txt' }) },
          };
          frame({ role: 'assistant', tool_calls: [call] }, 'tool_calls');
        } else {
          frame({ role: 'assistant', content: 'Internal post-tool summary not posted via tool' }, 'stop');
        }
      }
      res.end('data: [DONE]\n\n');
    });
    servers.push(server);
    fs.writeFileSync(path.join(dir, 'sample.txt'), 'hello world');

    const kernel = await startKernel({
      stateDbPath: path.join(dir, 'state.db'),
      tracesDir: path.join(dir, 'traces'),
      socketPath: path.join(dir, 'kernel.sock'),
    });
    const admin = new BoundaryClient(kernel.config.socketPath);
    try {
      await admin.connect();
      await admin.upsertActor({ id: 'root', kind: 'root', name: 'root', model: 'qwen2.5:14b', workDir: dir });
      const makeBridge = () => new ToolExecutorBridge({
        tracesDir: kernel.config.tracesDir,
        runtime: { worktreeRoot: dir, writeScope: ['.'], sandbox: createSandboxDriver({ mode: 'local' }), actorId: 'root', actorKind: 'root' },
      });
      const makeProvider = () => createModelProvider({ kind: 'custom', apiKey: 'ollama', baseUrl: `${server.baseUrl}/v1`, retry: false });

      // (a) post({ to: 'user', text: 'hi', end: true }) -> tool error (zero blank bubble), then self-heals with body
      mode = 'misnamed_post';
      stepInMode = 0;
      await admin.postInbox({ targetActorId: 'root', senderId: 'user', kind: 'user_message', payload: { text: '说 hi' } });
      const r1 = await runFixtureTurn({
        dbPath: kernel.config.stateDbPath, tracesDir: kernel.config.tracesDir, socketPath: kernel.config.socketPath,
        actorId: 'root', sessionId: 'sess-i5003-a', runtimeMode: 'api', env: {},
        provider: makeProvider(), toolExecutor: makeBridge(),
      });
      assert.equal(r1.status, 'completed', r1.reason);
      assert.equal(stepInMode, 2, 'misnamed post should return tool error so model self-heals on step 2');
      const sentTools = (lastRequestBody?.tools as Array<{ function: { name: string; parameters: { required?: string[] } } }>) ?? [];
      const postDecl = sentTools.find((t) => t.function.name === 'post');
      assert.deepEqual(postDecl?.function.parameters.required, []);
      const sentMessages = (lastRequestBody?.messages as Array<{ role: string; content?: string }>) ?? [];
      const toolErrMsg = sentMessages.find((m) => m.role === 'tool' && typeof m.content === 'string' && m.content.includes('"body"'));
      assert.ok(toolErrMsg, 'step 2 must receive clear tool error guiding model to use "body"');
      const userRowsA = kernel.db.raw.prepare("SELECT kind, payload FROM inbox WHERE target_actor_id='user' ORDER BY seq").all() as Array<{ kind: string; payload: string }>;
      assert.equal(userRowsA.length, 1, 'must emit exactly 1 non-empty reply and 0 blank bubbles / alerts');
      assert.equal(userRowsA[0]!.kind, 'message');
      assert.equal(JSON.parse(userRowsA[0]!.payload).text, 'hi');

      // (b) Local/compat model plain-text finish_reason='stop' -> clean delivery (thoughts stripped), zero alert
      mode = 'plain_text';
      stepInMode = 0;
      await admin.postInbox({ targetActorId: 'root', senderId: 'user', kind: 'user_message', payload: { text: '你好' } });
      const r2 = await runFixtureTurn({
        dbPath: kernel.config.stateDbPath, tracesDir: kernel.config.tracesDir, socketPath: kernel.config.socketPath,
        actorId: 'root', sessionId: 'sess-i5003-b', runtimeMode: 'api', env: {},
        provider: makeProvider(), toolExecutor: makeBridge(),
      });
      assert.equal(r2.status, 'completed', r2.reason);
      const userRowsB = kernel.db.raw.prepare("SELECT kind, payload FROM inbox WHERE target_actor_id='user' ORDER BY seq").all() as Array<{ kind: string; payload: string }>;
      assert.equal(userRowsB.length, 2);
      assert.equal(userRowsB[1]!.kind, 'message');
      assert.equal(JSON.parse(userRowsB[1]!.payload).text, '你好！我是本地离线模型 Qwen，很高兴为你服务。');
      assert.equal(userRowsB.some((row) => row.kind === 'alert'), false);

      // (c1) Thought-only / empty text -> zero_delivery_guard triggers internal delivery_hint without leaking thoughts or system alert to user
      mode = 'thought_only';
      stepInMode = 0;
      await admin.postInbox({ targetActorId: 'root', senderId: 'user', kind: 'user_message', payload: { text: '再试一次' } });
      const r3 = await runFixtureTurn({
        dbPath: kernel.config.stateDbPath, tracesDir: kernel.config.tracesDir, socketPath: kernel.config.socketPath,
        actorId: 'root', sessionId: 'sess-i5003-c1', runtimeMode: 'api', env: {},
        provider: makeProvider(), toolExecutor: makeBridge(),
      });
      assert.equal(r3.status, 'completed', r3.reason);
      const userRowsC1 = kernel.db.raw.prepare("SELECT kind, payload FROM inbox WHERE target_actor_id='user' ORDER BY seq").all() as Array<{ kind: string; payload: string }>;
      assert.equal(userRowsC1.length, 2, 'I5104: thought-only clean exit must not leak thoughts or system alert to user');
      const hintsC1 = kernel.db.raw.prepare("SELECT kind, read_urgency, payload FROM inbox WHERE target_actor_id='root' AND kind='delivery_hint' AND drained_at IS NULL").all() as Array<{ kind: string; read_urgency: string; payload: string }>;
      assert.equal(hintsC1.length, 1);
      assert.equal(hintsC1[0]!.read_urgency, 'now');
      assert.doesNotMatch(hintsC1[0]!.payload, /still thinking|only internal reasoning/);

      // (c2) Post-tool plain text without post tool -> zero_delivery_guard triggers internal delivery_hint (never leaks intermediate state or system alert to user)
      mode = 'post_tool_plain';
      stepInMode = 0;
      await admin.postInbox({ targetActorId: 'root', senderId: 'user', kind: 'user_message', payload: { text: '读一下 sample.txt' } });
      const r4 = await runFixtureTurn({
        dbPath: kernel.config.stateDbPath, tracesDir: kernel.config.tracesDir, socketPath: kernel.config.socketPath,
        actorId: 'root', sessionId: 'sess-i5003-c2', runtimeMode: 'api', env: {},
        provider: makeProvider(), toolExecutor: makeBridge(),
      });
      assert.equal(r4.status, 'completed', r4.reason);
      const userRowsC2 = kernel.db.raw.prepare("SELECT kind, payload FROM inbox WHERE target_actor_id='user' ORDER BY seq").all() as Array<{ kind: string; payload: string }>;
      assert.equal(userRowsC2.length, 2, 'I5104: post-tool plain text must not leak intermediate output or system alert to user');
      const hintsC2 = kernel.db.raw.prepare("SELECT kind, read_urgency, payload FROM inbox WHERE target_actor_id='root' AND kind='delivery_hint' AND drained_at IS NULL").all() as Array<{ kind: string; read_urgency: string; payload: string }>;
      assert.equal(hintsC2.length, 1);
      assert.equal(hintsC2[0]!.read_urgency, 'next', 'consecutive clean-exit miss after prior delivery_hint downgrades to non-waking next');
      assert.doesNotMatch(hintsC2[0]!.payload, /Internal post-tool summary/);
    } finally {
      await admin.close();
      await kernel.stop();
    }
  });
});

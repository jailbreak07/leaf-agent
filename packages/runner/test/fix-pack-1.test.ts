import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { KernelServer, openKernelDb } from '../../kernel/src/index.ts';
import { runFixtureTurn } from './helpers/mock-turn.ts';
import {
  BoundaryClient,
  classifyError,
  createModelProvider,
  estimateCostCents,
  extractBodyRetryAfterMs,
  isFatalActorRequestError,
  ProviderHttpError,
  ReadOnlyLocalStore,
  StreamTruncatedError,
  type ModelProvider,
  type ModelRequest,
} from '../src/index.ts';
import { formatTurnFailureReason } from '../src/runner-loop.ts';

describe('Runner inbox persistence, cache billing, error classification & SSE timeouts', () => {
  // ---------------------------------------------------------------------------
  // Item 1: Consumed user inbox messages persisted to messages_meta / view_entries
  // ---------------------------------------------------------------------------
  it('Item 1: persists consumed user inbox messages in exact turn order, preserves cross-turn prefix, and avoids duplicates on retry', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-fp1-inbox-'));
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const socketPath = path.join(tmpDir, 'kernel.sock');

    const db = openKernelDb(dbPath);
    const kernel = new KernelServer(db, { socketPath, tracesDir });
    await kernel.start();
    const client = new BoundaryClient(socketPath);
    await client.connect();
    const store = new ReadOnlyLocalStore({ dbPath, tracesDir });

    try {
      await client.upsertActor({
        id: 'worker-fp1',
        kind: 'worker',
        name: 'worker-fp1',
        model: 'gemini-4-neon',
        budgetCents: 1000,
      });

      // Post Turn 1 user inbox message
      await client.postInbox({
        targetActorId: 'worker-fp1',
        senderId: 'user',
        kind: 'user_message',
        payload: { text: 'Turn 1: check system health' },
      });

      // Turn 1a: Simulate LLM failure before commit — inbox must NOT be drained or persisted
      const failingProvider: ModelProvider = {
        kind: 'mock',
        generate: async () => {
          throw new Error('simulated transient provider failure');
        },
      };
      const failSummary = await runFixtureTurn({
        dbPath,
        tracesDir,
        socketPath,
        actorId: 'worker-fp1',
        sessionId: 'sess-t1-fail',
        provider: failingProvider,
        existingStore: store,
        existingClient: client,
      });
      assert.equal(failSummary.status, 'failed');
      assert.equal(store.view.entries('worker-fp1', true).length, 0);
      assert.equal(store.inbox.peek('worker-fp1', 10).length, 1);

      // Turn 1b: Retry succeeds with 1 tool step + 1 final assistant step
      const turn1Requests: ModelRequest[] = [];
      let t1Step = 0;
      const turn1Provider: ModelProvider = {
        kind: 'mock',
        generate: async (req) => {
          turn1Requests.push({ ...req, messages: structuredClone(req.messages) });
          t1Step += 1;
          if (t1Step === 1) {
            return {
              text: 'Checking health now.',
              toolCalls: [{ callId: 'c1', tool: 'bash', args: { command: 'echo ok' } }],
              usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0, costCents: 2 },
              stopReason: 'tool_calls',
            };
          }
          return {
            text: 'Health is green.',
            toolCalls: [],
            usage: { inputTokens: 150, outputTokens: 15, cacheReadTokens: 100, cacheWriteTokens: 0, costCents: 1 },
            stopReason: 'stop',
          };
        },
      };

      // Resume through the kernel to clear actor backoff before the immediate retry.
      await client.request({ op: 'actor.resume', actorId: 'worker-fp1' });
      const t1Summary = await runFixtureTurn({
        dbPath,
        tracesDir,
        socketPath,
        actorId: 'worker-fp1',
        sessionId: 'sess-t1-ok',
        provider: turn1Provider,
        existingStore: store,
        existingClient: client,
      });
      assert.equal(t1Summary.status, 'completed', t1Summary.reason);
      assert.equal(t1Summary.stepsCompleted, 2);
      assert.equal(t1Summary.drainedInboxSeqs.length, 1);

      // Verify messages_meta + view_entries order: [user, assistant(tool_call), tool, assistant(final)]
      const viewAfterT1 = store.view.entries('worker-fp1', true);
      assert.deepEqual(
        viewAfterT1.map((v) => v.entryKind),
        ['user', 'assistant', 'tool', 'assistant'],
      );
      const userEntry = viewAfterT1[0];
      assert.equal(userEntry.entryId, `inbox:worker-fp1:${t1Summary.drainedInboxSeqs[0]}`);
      const userMeta = store.messages.get(userEntry.entryId);
      assert.equal(userMeta?.role, 'user');
      assert.equal(userMeta?.summary, 'Turn 1: check system health');

      // Verify cache token accounting was also stored on assistant meta
      const finalAssistantMeta = store.messages.get(viewAfterT1[3].entryId);
      assert.equal(finalAssistantMeta?.meta.cacheReadTokens, 100);
      assert.equal(finalAssistantMeta?.meta.inputTokens, 150);

      // Turn 2: Post follow-up user message and verify Turn 2 sees exact Turn 1 prefix + Turn 2 user input
      await client.postInbox({
        targetActorId: 'worker-fp1',
        senderId: 'user',
        kind: 'user_message',
        payload: { text: 'Turn 2: deploy now' },
      });

      const turn2Requests: ModelRequest[] = [];
      const turn2Provider: ModelProvider = {
        kind: 'mock',
        generate: async (req) => {
          turn2Requests.push({ ...req, messages: structuredClone(req.messages) });
          return {
            text: 'Deployed.',
            toolCalls: [],
            usage: { inputTokens: 200, outputTokens: 10, cacheReadTokens: 180, cacheWriteTokens: 0, costCents: 1 },
            stopReason: 'stop',
          };
        },
      };

      const t2Summary = await runFixtureTurn({
        dbPath,
        tracesDir,
        socketPath,
        actorId: 'worker-fp1',
        sessionId: 'sess-t2',
        provider: turn2Provider,
        existingStore: store,
        existingClient: client,
      });
      assert.equal(t2Summary.status, 'completed');
      assert.equal(turn2Requests.length, 1);

      // Exact turn order preserved across turns (prefix cache stability!)
      const history = turn2Requests[0].messages;
      assert.deepEqual(history.slice(0, turn1Requests[1].messages.length), turn1Requests[1].messages);
      const t2Msgs = history.filter(m => !m.apiWorld && !m.transient);
      assert.equal(
        t2Msgs[0]?.content,
        turn1Requests[0]?.messages[0]?.content,
        'hydrated Turn 1 user entry must be byte-identical to Turn 1 inbox prompt for prefix cache stability',
      );
      assert.equal(t2Msgs.length, 5);
      assert.equal(t2Msgs[0]!.role, 'user');
      assert.match(t2Msgs[0]!.content, new RegExp(`^<ch:owner id="inbox:worker-fp1:${t1Summary.drainedInboxSeqs[0]}" ts="\\d{2}-\\d{2} \\d{2}:\\d{2}Z">\\nTurn 1: check system health\\n</ch:owner>$`));
      assert.deepEqual({ role: t2Msgs[1]!.role, content: t2Msgs[1]!.content }, { role: 'assistant', content: 'Checking health now.' });
      assert.deepEqual({ role: t2Msgs[2]!.role, content: t2Msgs[2]!.content }, { role: 'tool', content: 'ok:bash({"command":"echo ok"})' });
      assert.deepEqual({ role: t2Msgs[3]!.role, content: t2Msgs[3]!.content }, { role: 'assistant', content: 'Health is green.' });
      assert.equal(t2Msgs[4]!.role, 'user');
      assert.match(t2Msgs[4]!.content, new RegExp(`^<ch:owner id="inbox:worker-fp1:${t2Summary.drainedInboxSeqs[0]}" ts="\\d{2}-\\d{2} \\d{2}:\\d{2}Z">\\nTurn 2: deploy now\\n</ch:owner>$`));

      // Verify view_entries has both user messages without duplication
      const viewAfterT2 = store.view.entries('worker-fp1', true);
      assert.deepEqual(
        viewAfterT2.map((v) => v.entryKind),
        ['user', 'assistant', 'tool', 'assistant', 'user', 'assistant'],
      );
    } finally {
      store.close();
      await client.close();
      await kernel.close();
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // ---------------------------------------------------------------------------
  // Item 2: Separate cacheReadTokens / cacheWriteTokens accounting & tiered pricing
  // ---------------------------------------------------------------------------
  describe('Item 2: tiered cacheReadTokens / cacheWriteTokens pricing & SSE parsing', () => {
    it('estimateCostCents applies tiered cacheRead/cacheWrite pricing (eliminates ~20x Gemini overcharge)', () => {
      // Gemini 4 Neon (Flash/medium tier): $0.75/M input (75c), $3.75/M output (375c), $0.075/M cached read (7.5c)
      // 10K uncached + 990K cached read + 1K output = (0.75M + 7.425M + 0.375M) / 1M = 8.55 -> 9 cents (unbiased rounding)
      const tieredGemini = estimateCostCents('gemini', 'gemini-4-neon', 10_000, 1_000, {
        cacheReadTokens: 990_000,
        cacheWriteTokens: 0,
      });
      assert.equal(tieredGemini, 9);
      // Compare with uncached billing (1M * 75 + 1K * 375 = 75.375 -> 75 cents)
      const uncachedGemini = estimateCostCents('gemini', 'gemini-4-neon', 1_000_000, 1_000);
      assert.equal(uncachedGemini, 75);

      // Anthropic Sonnet: 300c input, 1500c output, 30c cacheRead, 375c cacheWrite
      const tieredAnthropic = estimateCostCents('anthropic', 'claude-sonnet-4', 100_000, 1_000, {
        cacheReadTokens: 800_000,
        cacheWriteTokens: 100_000,
      });
      assert.equal(tieredAnthropic, 93);

      // Zero uncached input + non-zero cacheRead still bills cached rate (not 0)
      assert.equal(
        estimateCostCents('gemini', 'gemini-4-neon', 0, 0, { cacheReadTokens: 1_000_000 }),
        8,
      );

      // Custom pricing override with explicit cacheReadPerMillionCents: 0
      assert.equal(
        estimateCostCents('gemini', 'my-custom', 0, 1_000_000, {
          cacheReadTokens: 1_000_000,
          pricing: {
            'my-custom': {
              inputPerMillionCents: 500,
              outputPerMillionCents: 1000,
              cacheReadPerMillionCents: 0,
            },
          },
        }),
        1000,
      );
    });

    let server: http.Server;
    let baseUrl: string;
    let openSockets = new Set<import('node:net').Socket>();

    before(async () => {
      server = http.createServer((req, res) => {
        req.resume();
        req.on('end', () => {
          const url = req.url ?? '';

          // Gemini streamGenerateContent with cachedContentTokenCount
          if (url.includes(':streamGenerateContent')) {
            res.writeHead(200, { 'content-type': 'text/event-stream' });
            const chunk = {
              candidates: [
                {
                  content: { role: 'model', parts: [{ text: 'gemini cached ok' }] },
                  finishReason: 'STOP',
                },
              ],
              usageMetadata: {
                promptTokenCount: 1_000_000,
                cachedContentTokenCount: 950_000,
                candidatesTokenCount: 1_000,
                totalTokenCount: 1_001_000,
              },
            };
            res.end(`data: ${JSON.stringify(chunk)}\n\n`);
            return;
          }

          // Anthropic Messages SSE with cache_read_input_tokens + cache_creation_input_tokens
          if (url.includes('/messages')) {
            res.writeHead(200, { 'content-type': 'text/event-stream' });
            res.write(
              `event: message_start\ndata: ${JSON.stringify({
                type: 'message_start',
                message: {
                  id: 'msg_cache_1',
                  type: 'message',
                  role: 'assistant',
                  model: 'claude-sonnet-4',
                  content: [],
                  usage: {
                    input_tokens: 100_000,
                    cache_read_input_tokens: 800_000,
                    cache_creation_input_tokens: 100_000,
                    output_tokens: 0,
                  },
                },
              })}\n\n`,
            );
            res.write(
              `event: content_block_start\ndata: ${JSON.stringify({
                type: 'content_block_start',
                index: 0,
                content_block: { type: 'text', text: '' },
              })}\n\n`,
            );
            res.write(
              `event: content_block_delta\ndata: ${JSON.stringify({
                type: 'content_block_delta',
                index: 0,
                delta: { type: 'text_delta', text: 'anthropic cached ok' },
              })}\n\n`,
            );
            res.write(
              `event: content_block_stop\ndata: ${JSON.stringify({
                type: 'content_block_stop',
                index: 0,
              })}\n\n`,
            );
            res.write(
              `event: message_delta\ndata: ${JSON.stringify({
                type: 'message_delta',
                delta: { stop_reason: 'end_turn' },
                usage: {
                  input_tokens: 100_000,
                  cache_read_input_tokens: 800_000,
                  cache_creation_input_tokens: 100_000,
                  output_tokens: 1_000,
                },
              })}\n\n`,
            );
            res.end(`event: message_stop\ndata: {"type":"message_stop"}\n\n`);
            return;
          }

          // OpenAI Chat Completions SSE with prompt_tokens_details.cached_tokens
          if (url.includes('/chat/completions')) {
            res.writeHead(200, { 'content-type': 'text/event-stream' });
            res.write(
              `data: ${JSON.stringify({
                id: 'chatcmpl_cache_1',
                object: 'chat.completion.chunk',
                model: 'gpt-5',
                choices: [{ index: 0, delta: { role: 'assistant', content: 'openai cached ok' }, finish_reason: null }],
              })}\n\n`,
            );
            res.write(
              `data: ${JSON.stringify({
                id: 'chatcmpl_cache_1',
                object: 'chat.completion.chunk',
                model: 'gpt-5',
                choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
                usage: {
                  prompt_tokens: 1_000_000,
                  completion_tokens: 1_000,
                  prompt_tokens_details: { cached_tokens: 900_000 },
                },
              })}\n\n`,
            );
            res.end('data: [DONE]\n\n');
            return;
          }

          res.writeHead(404);
          res.end('not found');
        });
      });
      server.on('connection', (sock) => {
        openSockets.add(sock);
        sock.on('close', () => openSockets.delete(sock));
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const addr = server.address() as { port: number };
      baseUrl = `http://127.0.0.1:${addr.port}`;
    });

    after(async () => {
      for (const s of openSockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    it('preserves cache breakdown and free loopback billing across Gemini, Anthropic, and OpenAI SSE providers', async () => {
      const gemini = createModelProvider({
        kind: 'gemini',
        apiKey: 'test-key',
        baseUrl: `${baseUrl}/v1beta`,
        retry: false,
      });
      const gRes = await gemini.generate({
        model: 'gemini-4-neon',
        system: 'sys',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [],
      });
      assert.equal(gRes.text, 'gemini cached ok');
      assert.equal(gRes.usage.inputTokens, 1_000_000);
      assert.equal(gRes.usage.cacheReadTokens, 950_000);
      assert.equal(gRes.usage.cacheWriteTokens, 0);
      assert.equal(gRes.usage.outputTokens, 1_000);
      assert.equal(gRes.usage.uncachedInputTokens, 50_000);

      const anthropic = createModelProvider({
        kind: 'anthropic',
        apiKey: 'test-key',
        baseUrl: `${baseUrl}/v1`,
        retry: false,
      });
      const aRes = await anthropic.generate({
        model: 'claude-sonnet-4',
        system: 'sys',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [],
      });
      assert.equal(aRes.text, 'anthropic cached ok');
      assert.equal(aRes.usage.inputTokens, 1_000_000);
      assert.equal(aRes.usage.cacheReadTokens, 800_000);
      assert.equal(aRes.usage.cacheWriteTokens, 100_000);
      assert.equal(aRes.usage.outputTokens, 1_000);
      assert.equal(aRes.usage.uncachedInputTokens, 100_000);

      const openai = createModelProvider({
        kind: 'openai',
        apiKey: 'test-key',
        baseUrl: `${baseUrl}/v1`,
        retry: false,
      });
      const oRes = await openai.generate({
        model: 'gpt-5',
        system: 'sys',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [],
      });
      assert.equal(oRes.text, 'openai cached ok');
      assert.equal(oRes.usage.inputTokens, 1_000_000);
      assert.equal(oRes.usage.cacheReadTokens, 900_000);
      assert.equal(oRes.usage.cacheWriteTokens, 0);
      assert.equal(oRes.usage.outputTokens, 1_000);
      assert.equal(oRes.usage.uncachedInputTokens, 100_000);

      for (const [kind, model, usage, billedCents] of [
        ['gemini', 'gemini-4-neon', gRes.usage, 11],
        ['anthropic', 'claude-sonnet-4', aRes.usage, 93],
        ['openai', 'gpt-5', oRes.usage, 49],
      ] as const) {
        assert.equal(usage.billingMode, 'local_free');
        assert.equal(usage.rawCostCents, 0);
        assert.equal(usage.costCents, 0);
        // Price the same parsed tokens independently of the loopback server.
        assert.equal(estimateCostCents(kind, model, usage.uncachedInputTokens!, usage.outputTokens, {
          cacheReadTokens: usage.cacheReadTokens,
          cacheWriteTokens: usage.cacheWriteTokens,
          env: {},
        }), billedCents);
      }
    });
  });

  // ---------------------------------------------------------------------------
  // Item 3: Gemini 400 API_KEY_INVALID, context_length non-quarantine, body retryDelay, SSE timeouts
  // ---------------------------------------------------------------------------
  describe('Item 3: Gemini 400 auth classification, context_length non-quarantine, body retryDelay, & SSE TTFT/idle timeouts', () => {
    it('classifies Gemini HTTP 400 API_KEY_INVALID as auth (not request) and context_length as non-fatal', () => {
      const geminiBadKey = new ProviderHttpError({
        provider: 'gemini',
        status: 400,
        body: JSON.stringify({
          error: {
            code: 400,
            message: 'API key not valid. Please pass a valid API key.',
            status: 'INVALID_ARGUMENT',
            details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'API_KEY_INVALID' }],
          },
        }),
      });
      const authClass = classifyError(geminiBadKey, 'gemini');
      assert.equal(authClass.kind, 'auth');
      assert.equal(authClass.retryable, false);
      assert.equal(isFatalActorRequestError(geminiBadKey, 'gemini'), false);
      assert.match(formatTurnFailureReason(geminiBadKey, 'provider'), /^auth_error:/);

      const expiredKey = new ProviderHttpError({
        provider: 'gemini',
        status: 400,
        body: '{"error":{"code":400,"status":"INVALID_ARGUMENT","details":[{"reason":"API_KEY_EXPIRED"}]}}',
      });
      assert.equal(classifyError(expiredKey, 'gemini').kind, 'auth');
      assert.equal(isFatalActorRequestError(expiredKey, 'gemini'), false);

      // context_length on HTTP 400 must NOT be classified as fatal actor request or client_400_non_retryable
      const ctxErr = new ProviderHttpError({
        provider: 'anthropic',
        status: 400,
        body: '{"type":"error","error":{"type":"invalid_request_error","message":"prompt is too long: 210000 tokens > 200000 maximum"}}',
      });
      const ctxClass = classifyError(ctxErr, 'anthropic');
      assert.equal(ctxClass.kind, 'context_length');
      assert.equal(isFatalActorRequestError(ctxErr, 'anthropic'), false);
      assert.match(formatTurnFailureReason(ctxErr, 'provider'), /^context_length:/);

      // Genuine malformed 400 request (e.g. incomplete tool history) remains fatal actor request
      const badReq = new ProviderHttpError({
        provider: 'anthropic',
        status: 400,
        body: '{"error":{"type":"invalid_request_error","message":"tool_use ids were found without tool_result blocks"}}',
      });
      assert.equal(classifyError(badReq, 'anthropic').kind, 'request');
      assert.equal(isFatalActorRequestError(badReq, 'anthropic'), true);
      assert.match(formatTurnFailureReason(badReq, 'provider'), /^client_400_non_retryable: incomplete_tool_history:/);
    });

    it('extracts Gemini body retryDelay ("42s" and "Please retry in 38.4s")', () => {
      assert.equal(extractBodyRetryAfterMs('{"retryDelay": "42s"}'), 42_000);
      assert.equal(extractBodyRetryAfterMs('{"retryDelay": "500ms"}'), 500);
      assert.equal(extractBodyRetryAfterMs('Quota exceeded. Please retry in 38.4s.'), 38_400);

      const gemini429 = new ProviderHttpError({
        provider: 'gemini',
        status: 429,
        body: '{"error":{"code":429,"status":"RESOURCE_EXHAUSTED","details":[{"retryDelay":"12s"}]}}',
      });
      const classified = classifyError(gemini429, 'gemini');
      assert.equal(classified.kind, 'throttle');
      assert.equal(classified.retryAfterMs, 12_000);
    });

    let stallServer: http.Server;
    let stallBaseUrl: string;
    let stallAttempts = 0;
    const stallSockets = new Set<import('node:net').Socket>();

    before(async () => {
      stallServer = http.createServer((req, res) => {
        req.resume();
        req.on('end', () => {
          const url = req.url ?? '';

          // Mode 1: TTFT hang (HTTP 200 headers sent, never sends first SSE chunk)
          if (url.includes('/ttft-hang/')) {
            res.writeHead(200, { 'content-type': 'text/event-stream' });
            res.flushHeaders();
            // intentionally never writes body or ends
            return;
          }

          // Mode 2: Inter-chunk idle hang (sends 1 chunk, then hangs forever)
          if (url.includes('/idle-hang/')) {
            res.writeHead(200, { 'content-type': 'text/event-stream' });
            res.write(
              `data: ${JSON.stringify({
                id: 'chatcmpl_idle',
                object: 'chat.completion.chunk',
                model: 'gpt-5',
                choices: [{ index: 0, delta: { role: 'assistant', content: 'partial...' }, finish_reason: null }],
              })}\n\n`,
            );
            // intentionally hangs after first chunk
            return;
          }

          // Mode 3: TTFT hang on attempt 1, succeeds cleanly on attempt 2
          if (url.includes('/ttft-retry/')) {
            stallAttempts += 1;
            res.writeHead(200, { 'content-type': 'text/event-stream' });
            if (stallAttempts === 1) {
              res.flushHeaders();
              return;
            }
            res.write(
              `data: ${JSON.stringify({
                id: 'chatcmpl_recovered',
                object: 'chat.completion.chunk',
                model: 'gpt-5',
                choices: [{ index: 0, delta: { role: 'assistant', content: 'recovered after ttft' }, finish_reason: 'stop' }],
                usage: { prompt_tokens: 20, completion_tokens: 5 },
              })}\n\n`,
            );
            res.end('data: [DONE]\n\n');
            return;
          }

          res.writeHead(404);
          res.end('not found');
        });
      });
      stallServer.on('connection', (sock) => {
        stallSockets.add(sock);
        sock.on('close', () => stallSockets.delete(sock));
      });
      await new Promise<void>((resolve) => stallServer.listen(0, '127.0.0.1', resolve));
      const addr = stallServer.address() as { port: number };
      stallBaseUrl = `http://127.0.0.1:${addr.port}`;
    });

    after(async () => {
      for (const s of stallSockets) s.destroy();
      await new Promise<void>((resolve) => stallServer.close(() => resolve()));
    });

    it('aborts stalled SSE stream on TTFT timeout with StreamTruncatedError', async () => {
      const provider = createModelProvider({
        kind: 'openai',
        apiKey: 'test-key',
        baseUrl: `${stallBaseUrl}/ttft-hang/v1`,
        ttftTimeoutMs: 80,
        chunkIdleTimeoutMs: 500,
        retry: false,
      });

      const started = Date.now();
      await assert.rejects(
        () =>
          provider.generate({
            model: 'gpt-5',
            system: 'sys',
            messages: [{ role: 'user', content: 'hi' }],
            tools: [],
          }),
        (err: unknown) => {
          assert.ok(err instanceof StreamTruncatedError, `expected StreamTruncatedError, got ${String(err)}`);
          assert.equal(err.reason, 'stream_ttft_timeout');
          assert.equal(classifyError(err, 'openai').kind, 'transport');
          assert.equal(classifyError(err, 'openai').retryable, true);
          return true;
        },
      );
      const elapsed = Date.now() - started;
      assert.ok(elapsed < 1000, `expected prompt TTFT abort, took ${elapsed}ms`);
    });

    it('aborts mid-stream stalled SSE stream on inter-chunk idle timeout with StreamTruncatedError', async () => {
      const receivedDeltas: string[] = [];
      const provider = createModelProvider({
        kind: 'openai',
        apiKey: 'test-key',
        baseUrl: `${stallBaseUrl}/idle-hang/v1`,
        ttftTimeoutMs: 500,
        chunkIdleTimeoutMs: 80,
        retry: false,
      });

      const started = Date.now();
      await assert.rejects(
        () =>
          provider.generate({
            model: 'gpt-5',
            system: 'sys',
            messages: [{ role: 'user', content: 'hi' }],
            tools: [],
            onEvent: (ev) => {
              if (ev.type === 'text_delta') receivedDeltas.push(ev.text);
            },
          }),
        (err: unknown) => {
          assert.ok(err instanceof StreamTruncatedError, `expected StreamTruncatedError, got ${String(err)}`);
          assert.equal(err.reason, 'stream_idle_timeout');
          return true;
        },
      );
      assert.deepEqual(receivedDeltas, ['partial...']);
      const elapsed = Date.now() - started;
      assert.ok(elapsed < 1000, `expected prompt idle abort, took ${elapsed}ms`);
    });

    it('retries and recovers cleanly after a TTFT timeout', async () => {
      stallAttempts = 0;
      const provider = createModelProvider({
        kind: 'openai',
        apiKey: 'test-key',
        baseUrl: `${stallBaseUrl}/ttft-retry/v1`,
        ttftTimeoutMs: 80,
        chunkIdleTimeoutMs: 500,
        retry: { maxRetries: 1, baseDelayMs: 10, jitterRatio: 0 },
      });

      const res = await provider.generate({
        model: 'gpt-5',
        system: 'sys',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [],
      });
      assert.equal(stallAttempts, 2);
      assert.equal(res.text, 'recovered after ttft');
    });
  });
});

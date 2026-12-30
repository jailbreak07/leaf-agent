import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { PhotonImage, resize, SamplingFilter } from '@silvia-odwyer/photon-node';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { crc32 } from 'node:zlib';
import { startGatewayStack } from '../../gateway/test/helpers/stack.ts';
import { KernelClient } from '../../kernel/src/index.ts';
import { runFixtureTurn } from './helpers/mock-turn.ts';
import { renderScreenImage, SCREEN_IMAGE_SUFFIX } from '../../platform/src/index.ts';
import { sanitizeMessagesForAnthropic } from '../src/pi-core/anthropic-history.ts';
import { readLocalImageSafely } from '../src/pi-core/local-image-reader.ts';
import { toPiMessages } from '../src/pi-core/provider-adapter.ts';
import { createModelProvider, type ModelMessage } from '../src/pi-core/provider.ts';

const SAMPLE_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);
const SAMPLE_PNG_B64 = SAMPLE_PNG.toString('base64');
const SAMPLE_PNG_DATA_URL = `data:image/png;base64,${SAMPLE_PNG_B64}`;

// Add a private ancillary chunk before IEND to get a valid PNG of an exact size.
function pngOfSize(bytes: number): Buffer {
  const chunk = Buffer.alloc(bytes - SAMPLE_PNG.length);
  chunk.writeUInt32BE(chunk.length - 12);
  chunk.write('paDd', 4);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
  return Buffer.concat([SAMPLE_PNG.subarray(0, -12), chunk, SAMPLE_PNG.subarray(-12)]);
}

interface CapturedRequest {
  raw: string;
  wire: Buffer;
  headers: http.IncomingHttpHeaders;
  url: string;
  body: Record<string, unknown>;
}

async function startMockProviderServer(): Promise<{
  baseUrl: string;
  requests: CapturedRequest[];
  close(): Promise<void>;
}> {
  const requests: CapturedRequest[] = [];

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const wire = Buffer.concat(chunks);
      const raw = (req.headers['content-encoding'] === 'gzip' ? gunzipSync(wire) : wire).toString('utf8');
      const body = JSON.parse(raw || '{}') as Record<string, unknown>;
      requests.push({ raw, wire, headers: req.headers, url: req.url ?? '/', body });

      if (req.url?.includes('/chat/completions')) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(
          `data: ${JSON.stringify({
            id: 'c1',
            object: 'chat.completion.chunk',
            choices: [{ index: 0, delta: { content: '看到了图片' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 10, completion_tokens: 5 },
          })}\n\n`,
        );
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }

      if (req.url?.includes('/responses')) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(
          `event: response.output_item.added\ndata: ${JSON.stringify({
            type: 'response.output_item.added',
            item: { id: 'm1', type: 'message', role: 'assistant', status: 'in_progress', content: [] },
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
            delta: 'ok',
          })}\n\n`,
        );
        res.write(
          `event: response.output_item.done\ndata: ${JSON.stringify({
            type: 'response.output_item.done',
            item: { id: 'm1', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'ok' }] },
          })}\n\n`,
        );
        res.write(
          `event: response.completed\ndata: ${JSON.stringify({
            type: 'response.completed',
            response: { status: 'completed', usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } },
          })}\n\n`,
        );
        res.end();
        return;
      }

      if (req.url?.includes('/messages')) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(
          `event: message_start\ndata: ${JSON.stringify({
            type: 'message_start',
            message: { id: 'm1', type: 'message', role: 'assistant', content: [], usage: { input_tokens: 10, output_tokens: 0 } },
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
            delta: { type: 'text_delta', text: 'anthropic ok' },
          })}\n\n`,
        );
        res.write(
          `event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`,
        );
        res.write(
          `event: message_delta\ndata: ${JSON.stringify({
            type: 'message_delta',
            delta: { stop_reason: 'end_turn' },
            usage: { input_tokens: 120, cache_read_input_tokens: 300, output_tokens: 15 },
          })}\n\n`,
        );
        res.write(`event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`);
        res.end();
        return;
      }

      if (req.url?.includes(':streamGenerateContent')) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(
          `data: ${JSON.stringify({
            candidates: [{ content: { role: 'model', parts: [{ text: 'gemini ok' }] }, finishReason: 'STOP' }],
            usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
          })}\n\n`,
        );
        res.end();
        return;
      }

      res.writeHead(404);
      res.end();
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
  };
}

describe('ModelProvider multimodal image input & default reasoning_effort', () => {
  let tmpDir: string;
  let mockServer: Awaited<ReturnType<typeof startMockProviderServer>>;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-provider-mm-'));
    mockServer = await startMockProviderServer();
  });

  afterEach(async () => {
    await mockServer.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  for (const [config, model, baseUrl, route] of [
    [{ kind: 'openai' }, 'gpt-4o', 'https://api.openai.com/v1', '/chat/completions'],
    [{ kind: 'openai', apiMode: 'responses' }, 'gpt-4o', 'https://api.openai.com/v1', '/responses'],
    [{ kind: 'anthropic' }, 'claude-sonnet-4-5', 'https://api.anthropic.com', '/v1/messages'],
    [{ kind: 'gemini' }, 'gemini-2.5-flash', 'https://generativelanguage.googleapis.com/v1beta', '/models/gemini-2.5-flash:streamGenerateContent'],
  ] as const) {
    it(`streams from the default ${config.kind} endpoint ${route} without a base URL override`, async (t) => {
      const send = globalThis.fetch;
      const urls: string[] = [];
      t.mock.method(globalThis, 'fetch', (input: string | URL, init: RequestInit) => {
        const url = new URL(input);
        urls.push(url.origin + url.pathname);
        return send(mockServer.baseUrl + url.pathname + url.search, init);
      });
      t.after(() => { globalThis.fetch = send; });
      const provider = createModelProvider({ ...config, apiKey: 'sk-test', env: {}, retry: false });
      let sdkBaseUrl: unknown;
      const output = await provider.generate({
        model, system: 'sys', messages: [{ role: 'user', content: 'hello' }], tools: [], sessionId: 'default-endpoint',
        onPayload: (_, sdkModel) => { sdkBaseUrl = sdkModel.baseUrl; },
      });
      assert.equal(sdkBaseUrl, baseUrl);
      assert.deepEqual(urls, [baseUrl + route]);
      assert.ok(output.text);
      if (config.kind === 'anthropic') assert.deepEqual(mockServer.requests[0]!.body.thread, { type: 'create' });
    });
  }

  it('compresses the serialized SDK request only for allowlisted HTTPS routes and keeps streaming', async (t) => {
    const send = globalThis.fetch;
    // Redirect after the real pi-ai SDK and the production transport chose the URL and encoding.
    t.mock.method(globalThis, 'fetch', (input: string | URL, init: RequestInit) => {
      const url = new URL(input);
      return send(mockServer.baseUrl + url.pathname + url.search, init);
    });
    t.after(() => { globalThis.fetch = send; });
    for (const [kind, baseUrl, expected] of [
      ['anthropic', undefined, 'gzip'],
      ['gemini', 'https://generativelanguage.googleapis.com/v1beta', 'gzip'],
      ['anthropic', 'https://api.anthropic.com.example.org', undefined],
      ['anthropic', 'https://api.anthropic.com:444', undefined],
      ['anthropic', 'http://api.anthropic.com', undefined],
      ['anthropic', 'https://api.anthropic.com/relay', undefined],
      ['gemini', 'https://generativelanguage.googleapis.com/v1', undefined],
      ['gemini', 'https://example.org/v1beta', undefined],
    ] as const) {
      const provider = createModelProvider({
        kind,
        baseUrl,
        apiKey: 'test-key',
        env: {},
        retry: false,
        // Keep the allowlisted default routes on the production compression
        // transport. Explicitly inject the mocked transport for custom routes
        // so their synthetic hosts do not trigger a real DNS preflight.
        ...(baseUrl && baseUrl !== 'https://generativelanguage.googleapis.com/v1beta'
          ? { fetchImpl: globalThis.fetch }
          : {}),
      });
      const model = kind === 'anthropic' ? 'claude-sonnet-4-5' : 'gemini-2.5-pro';
      const content = '截图请求 abc '.repeat(1000);
      const output = await provider.generate({ model, system: 'sys', messages: [{ role: 'user', content }], tools: [] });
      assert.equal(output.text, kind === 'anthropic' ? 'anthropic ok' : 'gemini ok');
      const { headers, raw, wire } = mockServer.requests.at(-1)!;
      assert.equal(headers['content-encoding'], expected, baseUrl);
      assert.equal(Number(headers['content-length']), wire.length);
      assert.ok(raw.includes(content));
      if (expected) {
        assert.ok(wire.length < Buffer.byteLength(raw));
        t.diagnostic(`${kind} JSON ${Buffer.byteLength(raw)} B -> gzip ${wire.length} B`);
      }
    }
  });

  it('freezes new screenshots across gateway upload, commit and a text-only follow-up', async (t) => {
    const stack = await startGatewayStack({ createWorkDir: true, gatewayOptions: { requireAuth: false } });
    t.after(stack.cleanup);
    const { dbPath, tracesDir, socketPath, workDir } = stack;
    const client = new KernelClient(socketPath);
    await client.connect();
    t.after(() => client.close());
    await client.request({
      op: 'actor.upsert',
      actor: { id: 'root', kind: 'root', name: 'Root', status: 'idle', model: 'gpt-5', workDir, budgetCents: 10000 },
    });
    const sample = PhotonImage.new_from_byteslice(fs.readFileSync(new URL('../../../apps/console/e2e/golden/01-overview-3pane.png', import.meta.url)));
    const large = resize(sample, 2880, 1800, SamplingFilter.Nearest);
    const png = Buffer.from(large.get_bytes());
    const jpeg = Buffer.from(large.get_bytes_jpeg(95));
    large.free();
    sample.free();
    const uploads = [];
    for (const [type, body] of [['image/png', png], ['image/jpeg', jpeg]] as const) {
      const upload = await fetch(stack.baseUrl + '/api/images', { method: 'POST', headers: { 'content-type': type }, body });
      assert.equal(upload.status, 200);
      uploads.push((await upload.json()).url);
    }
    const env = { LEAF_DATA_DIR: stack.dir };
    const provider = createModelProvider({ kind: 'openai', apiMode: 'responses', apiKey: 'test', baseUrl: mockServer.baseUrl, env, retry: false });
    async function turn(text: string, images: string[]) {
      const sent = await fetch(stack.baseUrl + '/api/say', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text, images }),
      });
      assert.equal(sent.status, 200, await sent.text());
      const result = await runFixtureTurn({
        dbPath, tracesDir, socketPath, actorId: 'root', sessionId: `screen-test-${mockServer.requests.length}`, runtimeMode: 'api', env, provider,
      });
      assert.equal(result.status, 'completed', result.reason);
      const request = mockServer.requests.at(-1)!;
      assert.equal(request.headers['content-encoding'], undefined);
      const input = request.body.input as Array<{ content: Array<{ type: string; image_url?: string }> }>;
      return input.flatMap(m => m.content).filter(b => b.type === 'input_image').map(b => b.image_url!);
    }
    const first = await turn('看截图', uploads);
    assert.equal(first.length, 2);
    for (const [i, source] of [png, jpeg].entries()) {
      const encoded = Buffer.from(first[i]!.split(',')[1]!, 'base64');
      assert.match(first[i]!.slice(0, 30), /^data:image\/webp;base64,/);
      assert.ok(encoded.length <= 500 * 1024 && encoded.length < source.length * 0.5);
      const frame = PhotonImage.new_from_byteslice(encoded);
      assert.deepEqual([frame.get_width(), frame.get_height()], [1568, 980]);
      frame.free();
      const original = await fetch(stack.baseUrl + uploads[i]);
      assert.deepEqual(Buffer.from(await original.arrayBuffer()), source);
      t.diagnostic(`2880x1800 -> 1568x980, ${source.length} B -> ${encoded.length} B`);
    }
    assert.deepEqual(await turn('继续', []), first);
    assert.equal(mockServer.requests.length, 2);
  });

  it('uses Bearer auth and Chat Completions for Gemini OpenAI-compatible bases', async () => {
    for (const version of ['v1', 'v1alpha', 'v1beta']) {
      const baseUrl = `${mockServer.baseUrl}/${version}/openai/`;
      const provider = createModelProvider({
        kind: 'gemini', apiKey: 'test-key', baseUrl, retry: false, env: {},
      });
      await provider.generate({
        model: 'gemini-2.5-flash', system: 'sys', messages: [{ role: 'user', content: 'hi' }], tools: [],
      });
      const request = mockServer.requests.at(-1)!;
      assert.equal(request.url, `/${version}/openai/chat/completions`);
      assert.equal(request.headers.authorization, 'Bearer test-key');
      assert.equal(request.headers['x-goog-api-key'], undefined);
      assert.equal(request.body.model, 'gemini-2.5-flash');
    }
  });

  const samples = ([
    ['png', SAMPLE_PNG_B64],
    ['jpeg', '/9j/4AAQSkZJRgABAgAAAQABAAD//gAQTGF2YzYwLjMxLjEwMgD/2wBDAAgEBAQEBAUFBQUFBQYGBgYGBgYGBgYGBgYHBwcICAgHBwcGBgcHCAgICAkJCQgICAgJCQoKCgwMCwsODg4RERT/xABMAAEBAAAAAAAAAAAAAAAAAAAABwEBAQAAAAAAAAAAAAAAAAAABQgQAQAAAAAAAAAAAAAAAAAAAAARAQAAAAAAAAAAAAAAAAAAAAD/wAARCAAQABADASIAAhEAAxEA/9oADAMBAAIRAxEAPwCxAJ/KP//Z'],
    ['gif', 'R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw=='],
    ['webp', 'UklGRjgAAABXRUJQVlA4ICwAAACQAQCdASoQABAAAgA0JaACdLoAA5gA/vjdX/+Rx/+Rx/+Rx/8jj9SMMXMgAA=='],
  ] as const).map(([format, data]) => ({ format, data, mime: `image/${format}`, url: `data:image/${format};base64,${data}` }));

  for (const route of ['/api/say', '/api/issues/I1/say']) {
    for (const [api, model, expected] of [
      ['chat', 'gpt-5', samples.map(({ url }) => ({ type: 'image_url', image_url: { url } }))],
      ['responses', 'gpt-5', samples.map(({ url }) => ({ type: 'input_image', image_url: url }))],
      ['anthropic', 'claude-sonnet-4-5', samples.map(({ mime, data }) => ({ type: 'image', source: { type: 'base64', media_type: mime, data } }))],
      ['gemini', 'gemini-2.5-pro', samples.map(({ mime, data }) => ({ inlineData: { mimeType: mime, data } }))],
    ] as const) {
      it(`sends all four uploaded image formats in the first ${api} request from ${route}`, async (t) => {
        const stack = await startGatewayStack({ createWorkDir: true, gatewayOptions: { requireAuth: false } });
        t.after(stack.cleanup);
        const { dbPath, tracesDir, socketPath, workDir } = stack;
        const client = new KernelClient(socketPath);
        await client.connect();
        t.after(() => client.close());
        await client.request({
          op: 'actor.upsert',
          actor: { id: 'root', kind: 'root', name: 'Root', status: 'idle', model, workDir, budgetCents: 10000 },
        });
        if (route.includes('/issues/')) {
          await client.request({ op: 'issue.create', issue: { title: 'Screenshot', createdBy: 'root' } });
        }
        const question = '图中是什么颜色？';
        const urls: string[] = [];
        const links: string[] = [];
        // Exercise the reported size over HTTP once, keeping the other cases small.
        const largePng = route === '/api/say' && api === 'chat' ? pngOfSize(12_041_912) : undefined;
        for (const { format, mime, data } of samples) {
          const upload = await fetch(stack.baseUrl + '/api/images', {
            method: 'POST', headers: { 'content-type': mime },
            body: format === 'png' && largePng ? largePng : Buffer.from(data, 'base64'),
          });
          assert.equal(upload.status, 200);
          const { url } = await upload.json();
          urls.push(url);
          links.push(`![shot.${format}](${url})`);
        }
        const sent = await fetch(stack.baseUrl + route, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ text: [question, ...links].join('\n\n'), images: urls }),
        });
        assert.equal(sent.status, 200, await sent.text());
        const row = stack.db.raw.prepare("SELECT payload FROM inbox WHERE sender_id = 'user'").get();
        assert.deepEqual(JSON.parse(String(row?.payload)).images, urls);

        const env = { LEAF_DATA_DIR: stack.dir };
        const provider = createModelProvider({
          ...(api === 'chat' || api === 'responses' ? { kind: 'openai', apiMode: api } as const : { kind: api }),
          apiKey: 'test-key', baseUrl: mockServer.baseUrl, env, retry: false,
        });
        const turn = await runFixtureTurn({
          dbPath, tracesDir, socketPath, actorId: 'root', sessionId: 'image-test',
          runtimeMode: 'api', env, provider,
        });
        assert.equal(turn.status, 'completed', turn.reason);
        const body = mockServer.requests[0]!.body;
        const messages = (body.messages ?? body.input ?? body.contents) as Array<{ role: string; content?: unknown; parts?: unknown }>;
        const user = messages.find(m => m.role === 'user' && JSON.stringify(m).includes(question));
        assert.ok(user, 'missing question');
        const blocks = user.content ?? user.parts;
        assert.ok(Array.isArray(blocks), 'first request only received text');
        const images = blocks.filter(b => b.type === 'image_url' || b.type === 'input_image' || b.type === 'image' || b.inlineData);
        assert.equal(images.length, samples.length);
        if (largePng) {
          const [header, data] = images[0].image_url.url.split(',');
          assert.equal(header, 'data:image/webp;base64');
          const encoded = Buffer.from(data, 'base64');
          assert.ok(encoded.length < 1024);
          const frame = PhotonImage.new_from_byteslice(encoded);
          assert.deepEqual([frame.get_width(), frame.get_height()], [1, 1]);
          frame.free();
          assert.partialDeepStrictEqual(images.slice(1), expected.slice(1));
        } else {
          assert.partialDeepStrictEqual(images, expected);
        }
      });
    }
  }

  it('formats OpenAI/Custom Chat Completions multimodal image_url blocks from attachments and localPath, omitting unsolicited reasoning_effort on custom endpoints by default', async () => {
    const attachmentsDir = path.join(tmpDir, 'attachments');
    fs.mkdirSync(attachmentsDir, { recursive: true });
    const imgPath = path.join(attachmentsDir, 'disk-image.png');
    fs.writeFileSync(imgPath, SAMPLE_PNG);

    const provider = createModelProvider({
      kind: 'custom',
      apiKey: 'test-key',
      baseUrl: mockServer.baseUrl,
      apiMode: 'chat',
      env: { LEAF_ATTACHMENTS_DIR: attachmentsDir },
      retry: false,
    });

    const userMsg: ModelMessage = {
      role: 'user',
      content: '请分析这张飞书截图',
      attachments: [
        { type: 'image', mimeType: 'image/png', fileKey: 'img_v3_123', dataUrl: SAMPLE_PNG_DATA_URL },
        { type: 'file', mimeType: 'application/pdf', name: 'ignored-for-image-blocks.pdf' },
      ],
    };

    const resp = await provider.generate({
      model: 'gemini-4-neon',
      system: 'You are Leaf.',
      messages: [
        userMsg,
        { role: 'user', content: '从本地路径加载图片', images: [{ localPath: imgPath }] },
      ],
      tools: [],
    });

    assert.equal(resp.text, '看到了图片');
    assert.equal(mockServer.requests.length, 1);
    const reqBody = mockServer.requests[0].body;
    assert.equal('reasoning_effort' in reqBody, false, 'custom endpoint should omit reasoning_effort when unset (I4109)');

    const sentMsgs = reqBody.messages as Array<{ role: string; content: unknown }>;
    assert.equal(sentMsgs.length, 3);
    assert.deepEqual(sentMsgs[1].content, [
      { type: 'text', text: '请分析这张飞书截图' },
      { type: 'image_url', image_url: { url: SAMPLE_PNG_DATA_URL } },
    ]);
    assert.deepEqual(sentMsgs[2].content, [
      { type: 'text', text: '从本地路径加载图片' },
      { type: 'image_url', image_url: { url: SAMPLE_PNG_DATA_URL } },
    ]);
  });

  it('supports LEAF_REASONING_EFFORT env override, explicit reasoningEffort, none/off omission, and Responses API reasoning.effort + input_image', async () => {
    const chatProvider = createModelProvider({
      kind: 'openai',
      apiKey: 'test-key',
      baseUrl: mockServer.baseUrl,
      apiMode: 'chat',
      env: { LEAF_REASONING_EFFORT: 'low' },
      retry: false,
    });

    await chatProvider.generate({
      model: 'gpt-5',
      system: 'sys',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
    });
    assert.equal(mockServer.requests[0].body.reasoning_effort, 'low');

    await chatProvider.generate({
      model: 'gpt-5',
      system: 'sys',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
      reasoningEffort: 'none',
    });
    assert.equal('reasoning_effort' in mockServer.requests[1].body, false);

    const responsesProvider = createModelProvider({
      kind: 'custom',
      apiKey: 'test-key',
      baseUrl: mockServer.baseUrl,
      apiMode: 'responses',
      env: {},
      retry: false,
    });

    await responsesProvider.generate({
      model: 'gpt-5',
      system: 'sys',
      messages: [
        {
          role: 'user',
          content: 'describe image',
          images: [{ mimeType: 'image/png', base64: SAMPLE_PNG_B64 }],
        },
      ],
      tools: [],
      reasoningEffort: 'medium',
    });

    const respBody = mockServer.requests[2].body;
    assert.equal((respBody.reasoning as { effort?: string } | undefined)?.effort, 'medium');
    const input = respBody.input as Array<{ role: string; content: unknown }>;
    const userItem = input.find((m) => m.role === 'user');
    assert.ok(Array.isArray(userItem?.content));
    assert.ok(
      (userItem!.content as Array<{ type?: string; image_url?: string }>).some(
        (b) => b.type === 'input_image' && b.image_url === SAMPLE_PNG_DATA_URL,
      ),
    );
  });

  it('formats multimodal image blocks for Anthropic and Gemini providers', async () => {
    const anthropic = createModelProvider({
      kind: 'anthropic',
      apiKey: 'test-key',
      baseUrl: mockServer.baseUrl,
      retry: false,
    });
    await anthropic.generate({
      model: 'claude-sonnet-4-5',
      system: 'sys',
      messages: [
        {
          role: 'user',
          content: 'check image',
          attachments: [{ type: 'image', mimeType: 'image/png', dataUrl: SAMPLE_PNG_DATA_URL }],
        },
      ],
      tools: [],
    });

    const anthMsgs = mockServer.requests[0].body.messages as Array<{ role: string; content: unknown }>;
    assert.ok(Array.isArray(anthMsgs[0].content));
    const anthBlocks = anthMsgs[0].content as Array<{ type: string; text?: string; source?: Record<string, unknown> }>;
    assert.equal(anthBlocks[0].type, 'text');
    assert.equal(anthBlocks[0].text, 'check image');
    assert.equal(anthBlocks[1].type, 'image');
    assert.deepEqual(anthBlocks[1].source, {
      type: 'base64',
      media_type: 'image/png',
      data: SAMPLE_PNG_B64,
    });

    const gemini = createModelProvider({
      kind: 'gemini',
      apiKey: 'test-key',
      baseUrl: mockServer.baseUrl,
      retry: false,
    });
    await gemini.generate({
      model: 'gemini-2.5-pro',
      system: 'sys',
      messages: [
        {
          role: 'user',
          content: 'check image',
          attachments: [{ type: 'image', mimeType: 'image/png', dataUrl: SAMPLE_PNG_DATA_URL }],
        },
      ],
      tools: [],
    });

    const gemContents = mockServer.requests[1].body.contents as Array<{ role: string; parts: unknown }>;
    assert.deepEqual(gemContents[0].parts, [
      { text: 'check image' },
      { inlineData: { mimeType: 'image/png', data: SAMPLE_PNG_B64 } },
    ]);
  });

  it('sends budget-based thinking for Custom Anthropic mode (medium=8192) and merges message_delta input/cache tokens', async () => {
    const provider = createModelProvider({
      kind: 'custom',
      apiKey: 'test-key',
      baseUrl: `${mockServer.baseUrl}/v1`,
      env: { LEAF_CUSTOM_GATEWAY_API_MODE: 'anthropic', LEAF_REASONING_EFFORT: 'medium' },
      retry: false,
    });

    const res = await provider.generate({
      model: 'agy-cli/gemini-4-neon',
      system: 'sys',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
      maxTokens: 32,
    });

    const reqBody = mockServer.requests[0].body;
    const thinking = reqBody.thinking as { type?: string; budget_tokens?: number } | undefined;
    assert.equal(thinking?.type, 'enabled');
    assert.equal(thinking?.budget_tokens, 8192);
    assert.ok(Number(reqBody.max_tokens) >= 8192 + 1024);
    assert.equal(res.usage.inputTokens, 420);
    assert.equal(res.usage.outputTokens, 15);
    assert.equal(res.text, 'anthropic ok');
  });

  it('allows uploaded images through 25 MiB inclusive and respects a smaller explicit read limit', () => {
    const env = { LEAF_UPLOADS_DIR: path.join(tmpDir, 'custom-uploads') };
    const imagesDir = path.join(env.LEAF_UPLOADS_DIR, 'images');
    fs.mkdirSync(imagesDir, { recursive: true });
    const file = path.join(imagesDir, `${'a'.repeat(64)}.png`);
    const limit = 25 * 1024 * 1024;
    fs.writeFileSync(file, SAMPLE_PNG);
    fs.truncateSync(file, limit);
    assert.equal(readLocalImageSafely(file, { env })?.sizeBytes, limit);
    assert.equal(readLocalImageSafely(file, { env, maxBytes: limit - 1 }), null);
    fs.truncateSync(file, limit + 1);
    assert.equal(readLocalImageSafely(file, { env }), null);

    const filesDir = path.join(env.LEAF_UPLOADS_DIR, 'files');
    fs.mkdirSync(filesDir);
    const ordinaryFile = path.join(filesDir, 'shot.png');
    fs.renameSync(file, ordinaryFile);
    fs.truncateSync(ordinaryFile, 10 * 1024 * 1024 + 1);
    assert.equal(readLocalImageSafely(ordinaryFile, { env }), null);
  });

  it('anthropic-history and provider reject .env, out-of-root, symlink, oversize, and non-image localPath while reading valid PNG inside allowed attachments dir', async () => {
    const attachmentsDir = path.join(tmpDir, 'attachments');
    const outsideDir = path.join(tmpDir, 'outside');
    fs.mkdirSync(attachmentsDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    const validPng = path.join(attachmentsDir, 'valid.png');
    fs.writeFileSync(validPng, SAMPLE_PNG);

    const envFileInside = path.join(attachmentsDir, '.env');
    fs.writeFileSync(envFileInside, SAMPLE_PNG);

    const stateDbInside = path.join(attachmentsDir, 'state.db');
    fs.writeFileSync(stateDbInside, SAMPLE_PNG);

    const outOfRootPng = path.join(outsideDir, 'outside.png');
    fs.writeFileSync(outOfRootPng, SAMPLE_PNG);

    const symlinkInside = path.join(attachmentsDir, 'sym.png');
    fs.symlinkSync(outOfRootPng, symlinkInside);

    const nonImageInside = path.join(attachmentsDir, 'fake.png');
    fs.writeFileSync(nonImageInside, 'SECRET_TEXT_NOT_A_PNG');

    const oversizePng = path.join(attachmentsDir, 'huge.png');
    const hugeBuf = Buffer.concat([SAMPLE_PNG, Buffer.alloc(10 * 1024 * 1024 + 64, 0x00)]);
    fs.writeFileSync(oversizePng, hugeBuf);

    // Direct helper checks
    const okRead = readLocalImageSafely(validPng, { allowedRoots: [attachmentsDir] });
    assert.ok(okRead);
    assert.equal(okRead.mimeType, 'image/png');
    assert.equal(okRead.base64, SAMPLE_PNG_B64);

    assert.equal(readLocalImageSafely(envFileInside, { allowedRoots: [attachmentsDir] }), null);
    assert.equal(readLocalImageSafely(stateDbInside, { allowedRoots: [attachmentsDir] }), null);
    assert.equal(readLocalImageSafely(outOfRootPng, { allowedRoots: [attachmentsDir] }), null);
    assert.equal(readLocalImageSafely(symlinkInside, { allowedRoots: [attachmentsDir] }), null);
    assert.equal(readLocalImageSafely(nonImageInside, { allowedRoots: [attachmentsDir] }), null);
    assert.equal(readLocalImageSafely(oversizePng, { allowedRoots: [attachmentsDir] }), null);
    assert.equal(readLocalImageSafely(validPng, { allowedRoots: [attachmentsDir], maxBytes: 16 }), null);

    // 1. anthropic-history.ts rejects all malicious localPaths and keeps ONLY validPng
    const anthropicMsgs = sanitizeMessagesForAnthropic(
      [
        {
          role: 'user',
          content: 'audit attachments',
          attachments: [
            { type: 'image', mimeType: 'image/png', localPath: envFileInside },
            { type: 'image', mimeType: 'image/png', localPath: stateDbInside },
            { type: 'image', mimeType: 'image/png', localPath: outOfRootPng },
            { type: 'image', mimeType: 'image/png', localPath: symlinkInside },
            { type: 'image', mimeType: 'image/png', localPath: nonImageInside },
            { type: 'image', mimeType: 'image/png', localPath: oversizePng },
            { type: 'image', mimeType: 'image/png', localPath: validPng },
          ],
        },
      ],
      { allowedRoots: [attachmentsDir] },
    );
    assert.equal(anthropicMsgs.length, 1);
    const anthBlocks = anthropicMsgs[0]!.content as Array<{ type: string; source?: { type: string; data?: string } }>;
    const anthImages = anthBlocks.filter((b) => b.type === 'image');
    assert.equal(anthImages.length, 1, 'anthropic-history must include ONLY the single valid PNG');
    assert.equal(anthImages[0]?.source?.data, SAMPLE_PNG_B64);

    // 2. provider.ts rejects all malicious localPaths and keeps ONLY validPng
    const provider = createModelProvider({
      kind: 'custom',
      apiKey: 'test-key',
      baseUrl: mockServer.baseUrl,
      apiMode: 'chat',
      env: { LEAF_ATTACHMENTS_DIR: attachmentsDir },
      retry: false,
    });
    await provider.generate({
      model: 'gemini-4-neon',
      system: 'sys',
      messages: [
        {
          role: 'user',
          content: 'audit provider images',
          images: [
            { localPath: envFileInside },
            { localPath: stateDbInside },
            { localPath: outOfRootPng },
            { localPath: symlinkInside },
            { localPath: nonImageInside },
            { localPath: oversizePng },
            { localPath: validPng },
          ],
        },
      ],
      tools: [],
    });
    const sentMsgs = mockServer.requests[0]!.body.messages as Array<{ role: string; content: unknown }>;
    const userContent = sentMsgs[1]!.content as Array<{ type: string; image_url?: { url: string } }>;
    const sentImages = userContent.filter((b) => b.type === 'image_url');
    assert.equal(sentImages.length, 1, 'provider must include ONLY the single valid PNG');
    assert.equal(sentImages[0]?.image_url?.url, SAMPLE_PNG_DATA_URL);
  });

  it('prefers validated smaller pre-compressed .screen-v2.webp siblings in local-image-reader and provider-adapter while keeping screen-v1 and fail-closed checks intact', async () => {
    const uploadsDir = path.join(tmpDir, 'screen-pref-uploads');
    const imagesDir = path.join(uploadsDir, 'images');
    fs.mkdirSync(imagesDir, { recursive: true });
    const env = { LEAF_UPLOADS_DIR: uploadsDir };

    const goldenPng = fs.readFileSync(new URL('../../../apps/console/e2e/golden/01-overview-3pane.png', import.meta.url));
    const rendered = await renderScreenImage(goldenPng, 'image/png', 'screen-v2');
    assert.ok(rendered && rendered.mimeType === 'image/webp');
    const webpBuf = Buffer.from(rendered.data, 'base64');
    assert.ok(webpBuf.length < goldenPng.length);

    const hash = 'f'.repeat(64);
    const origPath = path.join(imagesDir, `${hash}.png`);
    const screenPath = path.join(imagesDir, `${hash}${SCREEN_IMAGE_SUFFIX}`);
    fs.writeFileSync(origPath, goldenPng);
    fs.writeFileSync(screenPath, webpBuf);

    // 1. Default readLocalImageSafely prefers the pre-compressed .screen-v2.webp sibling
    const preferred = readLocalImageSafely(origPath, { env });
    assert.ok(preferred);
    assert.equal(preferred.mimeType, 'image/webp');
    assert.equal(preferred.realPath, fs.realpathSync(screenPath));
    assert.equal(preferred.base64, rendered.data);

    // 2. Explicit preferScreenWebp: false reads the original PNG
    const explicitOrig = readLocalImageSafely(origPath, { env, preferScreenWebp: false });
    assert.ok(explicitOrig);
    assert.equal(explicitOrig.mimeType, 'image/png');
    assert.equal(explicitOrig.realPath, fs.realpathSync(origPath));
    assert.equal(explicitOrig.sizeBytes, goldenPng.length);

    // 3. provider-adapter reuses .screen-v2.webp for screen-v2 and unprofiled uploads, but preserves original PNG for pinned screen-v1
    const piMsgs = await toPiMessages(
      [{
        role: 'user',
        content: 'compare',
        attachments: [
          { type: 'image', localPath: origPath, imageProfile: 'screen-v1' },
          { type: 'image', localPath: origPath, imageProfile: 'screen-v2' },
          { type: 'image', localPath: origPath },
        ],
      }],
      'anthropic-messages',
      'anthropic',
      'test',
      env,
    );
    const blocks = piMsgs[0]!.content as Array<{ type: string; mimeType?: string; data?: string }>;
    assert.equal(blocks[1]?.mimeType, 'image/png');
    assert.equal(blocks[1]?.data, goldenPng.toString('base64'));
    assert.equal(blocks[2]?.mimeType, 'image/webp');
    assert.equal(blocks[2]?.data, rendered.data);
    assert.equal(blocks[3]?.mimeType, 'image/webp');
    assert.equal(blocks[3]?.data, rendered.data);

    // 4. Truncated/corrupt .screen-v2.webp falls back safely to the original PNG
    fs.writeFileSync(screenPath, webpBuf.subarray(0, 24));
    const corruptFallback = readLocalImageSafely(origPath, { env });
    assert.equal(corruptFallback?.mimeType, 'image/png');
    assert.equal(corruptFallback?.realPath, fs.realpathSync(origPath));

    // 5. Symlinked .screen-v2.webp falls back safely to the original PNG
    const outsideWebp = path.join(tmpDir, 'outside.webp');
    fs.writeFileSync(outsideWebp, webpBuf);
    fs.unlinkSync(screenPath);
    fs.symlinkSync(outsideWebp, screenPath);
    const symlinkFallback = readLocalImageSafely(origPath, { env });
    assert.equal(symlinkFallback?.mimeType, 'image/png');
    assert.equal(symlinkFallback?.realPath, fs.realpathSync(origPath));
    fs.unlinkSync(screenPath);

    // 6. Larger-than-original .screen-v2.webp is ignored in favor of the original PNG
    const tinyHash = 'e'.repeat(64);
    const tinyOrig = path.join(imagesDir, `${tinyHash}.png`);
    const tinyScreen = path.join(imagesDir, `${tinyHash}${SCREEN_IMAGE_SUFFIX}`);
    fs.writeFileSync(tinyOrig, SAMPLE_PNG);
    fs.writeFileSync(tinyScreen, webpBuf);
    const largerFallback = readLocalImageSafely(tinyOrig, { env });
    assert.equal(largerFallback?.mimeType, 'image/png');
    assert.equal(largerFallback?.sizeBytes, SAMPLE_PNG.length);

    // 7. Disguised non-image original CANNOT be substituted by a sibling .screen-v2.webp
    const fakeHash = 'd'.repeat(64);
    const fakeOrig = path.join(imagesDir, `${fakeHash}.png`);
    const fakeScreen = path.join(imagesDir, `${fakeHash}${SCREEN_IMAGE_SUFFIX}`);
    fs.writeFileSync(fakeOrig, Buffer.alloc(webpBuf.length + 128, 0x41));
    fs.writeFileSync(fakeScreen, webpBuf);
    assert.equal(readLocalImageSafely(fakeOrig, { env }), null);

    // 8. Deleted original NEVER serves an orphaned .screen-v2.webp
    fs.writeFileSync(screenPath, webpBuf);
    fs.unlinkSync(origPath);
    assert.equal(readLocalImageSafely(origPath, { env }), null);
  });
});

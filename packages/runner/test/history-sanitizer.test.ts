import assert from 'node:assert/strict';
import http from 'node:http';
import type net from 'node:net';
import { describe, it } from 'node:test';
import { classifyError, ProviderHttpError, withRetry } from '../src/pi-core/classify.ts';
import {
  hydrateViewEntriesToModelMessages,
  isRawF3AssistantJson,
  parseF3AssistantContent,
  sanitizeMessagesForAnthropic,
  sanitizeToolHistory,
  validateAnthropicToolHistory,
} from '../src/pi-core/history-sanitizer.ts';
import { createModelProvider, type ModelMessage } from '../src/pi-core/provider.ts';
import { formatTurnFailureReason } from '../src/runner-loop.ts';

describe('history-sanitizer & incomplete tool history prevention', () => {
  it('parses F3 serialized assistant JSON (strips thinking, extracts text + toolCall & tool_use)', () => {
    const raw = JSON.stringify({
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'internal chain of thought', thinkingSignature: 'sig123' },
        { type: 'text', text: 'Checking live status.' },
        { type: 'toolCall', id: 'toolu_1', name: 'bash', arguments: { command: 'ctx status' } },
        { type: 'tool_use', id: 'toolu_2', name: 'read', input: { path: 'a.ts' } },
      ],
    });
    assert.equal(isRawF3AssistantJson(raw), true);
    const parsed = parseF3AssistantContent(raw);
    assert.ok(parsed);
    assert.equal(parsed.hadThinking, true);
    assert.equal(parsed.text, 'Checking live status.');
    assert.deepEqual(parsed.toolCalls, [
      { callId: 'toolu_1', tool: 'bash', args: { command: 'ctx status' } },
      { callId: 'toolu_2', tool: 'read', args: { path: 'a.ts' } },
    ]);

    assert.equal(isRawF3AssistantJson('plain assistant text'), false);
    assert.equal(isRawF3AssistantJson('{"foo":"bar"}'), false);
    assert.equal(parseF3AssistantContent('{invalid json'), null);
  });

  it('hydrates compact/note as role: user (never dropped) and defensively parses raw F3 assistant JSON', () => {
    const rawAssistant = JSON.stringify({
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'secret' },
        { type: 'toolCall', id: 'call_abc', name: 'post', arguments: { end: true } },
      ],
    });
    const hydrated = hydrateViewEntriesToModelMessages([
      { entryId: 'note1', entryKind: 'compact', role: 'system', text: 'Handoff summary' },
      { entryId: 'note2', entryKind: 'note', role: 'system', text: 'Extra note' },
      { entryId: 'asst1', entryKind: 'assistant', role: 'assistant', text: rawAssistant, meta: {} },
      { entryId: 'tool1', entryKind: 'tool', role: 'tool', text: 'ended silently', meta: { callId: 'call_abc' } },
    ]);

    assert.equal(hydrated[0].role, 'user');
    assert.ok(hydrated[0].content.includes('<recovery-notice reason="compact_handoff" boundary="note1"') && hydrated[0].content.includes('<compact-handoff>\nHandoff summary\n</compact-handoff>'));
    assert.equal(hydrated[1].role, 'user');
    assert.ok(hydrated[1].content.includes('<sys kind="note" id="note2"') && hydrated[1].content.includes('\nExtra note\n</sys>'));
    assert.equal(hydrated[2].role, 'assistant');
    assert.deepEqual(hydrated[2].toolCalls, [{ callId: 'call_abc', tool: 'post', args: { end: true } }]);
    assert.equal(hydrated[3].role, 'tool');
    assert.equal(hydrated[3].toolCallId, 'call_abc');

    const anthropic = sanitizeMessagesForAnthropic(hydrated);
    const validation = validateAnthropicToolHistory(anthropic);
    assert.equal(validation.ok, true, `unexpected violations: ${validation.violations.join('; ')}`);
    // Both compact and note preserved in first merged user turn
    assert.ok(JSON.stringify(anthropic[0]).includes('Handoff summary'));
    assert.ok(JSON.stringify(anthropic[0]).includes('Extra note'));
  });

  it('merges parallel tool_result blocks + trailing user text into a single user turn with tool_result first', () => {
    const msgs: ModelMessage[] = [
      { role: 'user', content: 'run two tools' },
      {
        role: 'assistant',
        content: 'Running both.',
        toolCalls: [
          { callId: 'c1', tool: 'read', args: { path: 'a.ts' } },
          { callId: 'c2', tool: 'read', args: { path: 'b.ts' } },
        ],
      },
      { role: 'tool', toolCallId: 'c1', toolName: 'read', content: 'content A' },
      { role: 'tool', toolCallId: 'c2', toolName: 'read', content: 'content B' },
      { role: 'user', content: 'now summarize' },
    ];

    const anthropic = sanitizeMessagesForAnthropic(msgs);
    assert.equal(anthropic.length, 3);
    assert.equal(anthropic[2].role, 'user');
    const blocks = anthropic[2].content as Array<{ type: string; tool_use_id?: string; text?: string }>;
    assert.equal(blocks[0].type, 'tool_result');
    assert.equal(blocks[0].tool_use_id, 'c1');
    assert.equal(blocks[1].type, 'tool_result');
    assert.equal(blocks[1].tool_use_id, 'c2');
    assert.equal(blocks[2].type, 'text');
    assert.equal(blocks[2].text, 'now summarize');
    assert.equal(validateAnthropicToolHistory(anthropic).ok, true);
  });

  it('downgrades orphan tool_result and strips dangling tool_use on interrupted turns', () => {
    const msgs: ModelMessage[] = [
      { role: 'tool', toolCallId: 'orphan_start', toolName: 'bash', content: 'stale output' },
      {
        role: 'assistant',
        content: 'Attempting two calls before crash.',
        toolCalls: [
          { callId: 'ok_1', tool: 'read', args: { path: 'x' } },
          { callId: 'dangling_2', tool: 'bash', args: { command: 'sleep 99' } },
        ],
      },
      { role: 'tool', toolCallId: 'ok_1', toolName: 'read', content: 'file x' },
      // Duplicate tool result + unrelated orphan tool result
      { role: 'tool', toolCallId: 'ok_1', toolName: 'read', content: 'duplicate' },
      { role: 'tool', toolCallId: 'ghost_99', toolName: 'bash', content: 'ghost' },
      // Interrupted assistant turn with ONLY dangling tool_use and no text (dropped)
      {
        role: 'assistant',
        content: '',
        toolCalls: [{ callId: 'crashed_only', tool: 'bash', args: { command: 'boom' } }],
      },
      { role: 'user', content: 'continue please' },
    ];

    const safe = sanitizeToolHistory(msgs);
    assert.equal(safe.some((m) => m.role === 'tool' && m.toolCallId === 'orphan_start'), false);
    assert.equal(safe.some((m) => m.role === 'tool' && m.toolCallId === 'ghost_99'), false);
    assert.equal(
      safe.some((m) => m.role === 'assistant' && m.toolCalls?.some((tc) => tc.callId === 'dangling_2')),
      false,
    );
    assert.equal(
      safe.some((m) => m.role === 'assistant' && m.toolCalls?.some((tc) => tc.callId === 'crashed_only')),
      false,
    );

    const anthropic = sanitizeMessagesForAnthropic(msgs);
    const val = validateAnthropicToolHistory(anthropic);
    assert.equal(val.ok, true, `unexpected violations: ${val.violations.join('; ')}`);
  });

  it('property/fuzz test: 200 random chaotic histories ALWAYS sanitize to 0 Anthropic violations', () => {
    let seed = 0x12345678;
    const rand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 0x100000000;
    };
    const pick = <T>(arr: readonly T[]): T => arr[Math.floor(rand() * arr.length)]!;

    for (let trial = 0; trial < 200; trial += 1) {
      const len = 1 + Math.floor(rand() * 25);
      const msgs: ModelMessage[] = [];
      const knownIds = ['c1', 'c2', 'c3', 'c4', 'orphan_x'];

      for (let i = 0; i < len; i += 1) {
        const r = rand();
        if (r < 0.25) {
          msgs.push({ role: 'user', content: rand() < 0.2 ? '' : `user_${trial}_${i}` });
        } else if (r < 0.35) {
          msgs.push({ role: 'system', content: `[compact:n${i}]\nstate` });
        } else if (r < 0.55) {
          // Raw F3 serialized assistant JSON
          const nCalls = Math.floor(rand() * 3);
          const blocks: Array<Record<string, unknown>> = [];
          if (rand() < 0.5) blocks.push({ type: 'thinking', thinking: 'hmm' });
          if (rand() < 0.6) blocks.push({ type: 'text', text: `asst_${i}` });
          for (let k = 0; k < nCalls; k += 1) {
            blocks.push({
              type: rand() < 0.5 ? 'toolCall' : 'tool_use',
              id: pick(knownIds),
              name: 'bash',
              arguments: { k },
              input: { k },
            });
          }
          msgs.push({ role: 'assistant', content: JSON.stringify({ role: 'assistant', content: blocks }) });
        } else if (r < 0.75) {
          const nCalls = Math.floor(rand() * 3);
          const toolCalls = Array.from({ length: nCalls }, (_, k) => ({
            callId: pick(knownIds),
            tool: 'read',
            args: { k },
          }));
          msgs.push({
            role: 'assistant',
            content: rand() < 0.5 ? '' : `text_${i}`,
            ...(toolCalls.length > 0 ? { toolCalls } : {}),
          });
        } else {
          msgs.push({
            role: 'tool',
            toolCallId: rand() < 0.15 ? undefined : pick(knownIds),
            toolName: 'bash',
            content: rand() < 0.2 ? '' : `out_${i}`,
          });
        }
      }

      const anthropic = sanitizeMessagesForAnthropic(msgs);
      const validation = validateAnthropicToolHistory(anthropic);
      assert.equal(
        validation.ok,
        true,
        `Trial ${trial} produced violations: ${validation.violations.join('; ')}`,
      );
    }
  });

  it('hard-locks HTTP 400 invalid_request_error / incomplete tool history to 0 retries and client_400_non_retryable reason', async () => {
    const err400 = new ProviderHttpError({
      provider: 'anthropic',
      status: 400,
      body: '{"type":"error","error":{"type":"invalid_request_error","message":"agy bridge: incomplete tool history. Stop resending it; continue from the last self-consistent message."}}',
    });
    const classified = classifyError(err400, 'anthropic');
    assert.equal(classified.kind, 'request');
    assert.equal(classified.retryable, false);
    assert.equal(classified.rule, 'never');

    // Also non-retryable even when wrapped as plain Error without numeric status
    const textOnly = classifyError(new Error('agy bridge: incomplete tool history'));
    assert.equal(textOnly.kind, 'request');
    assert.equal(textOnly.retryable, false);

    // withRetry MUST execute exactly once (0 retries)
    let attempts = 0;
    await assert.rejects(
      () =>
        withRetry(
          async () => {
            attempts += 1;
            throw err400;
          },
          { maxRetries: 3, baseDelayMs: 1 },
        ),
      /incomplete tool history/,
    );
    assert.equal(attempts, 1);

    const reason = formatTurnFailureReason(err400, 'provider');
    assert.match(reason, /^client_400_non_retryable: incomplete_tool_history:/);

    const generic400 = new ProviderHttpError({
      provider: 'anthropic',
      status: 400,
      body: '{"type":"error","error":{"type":"invalid_request_error","message":"bad param"}}',
    });
    assert.match(formatTurnFailureReason(generic400, 'provider'), /^client_400_non_retryable:/);
  });

  it('PiAiModelProvider(anthropic-messages) emits 100% valid Anthropic wire JSON across all adversarial history torture cases', async () => {
    const capturedBodies: Array<{ messages: unknown[] }> = [];
    const server = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => {
        raw += String(c);
      });
      req.on('end', () => {
        const parsed = JSON.parse(raw || '{}') as { messages?: unknown[] };
        capturedBodies.push({ messages: Array.isArray(parsed.messages) ? parsed.messages : [] });
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(
          `event: message_start\ndata: ${JSON.stringify({
            type: 'message_start',
            message: { id: 'msg_wire_1', usage: { input_tokens: 10, output_tokens: 0 } },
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
            delta: { type: 'text_delta', text: 'WIRE_OK' },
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
            usage: { input_tokens: 10, output_tokens: 2 },
          })}\n\n`,
        );
        res.write(`event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`);
        res.end();
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as net.AddressInfo).port;
    const provider = createModelProvider({
      kind: 'anthropic',
      apiKey: 'wire-test-key',
      baseUrl: `http://127.0.0.1:${port}/v1`,
      retry: false,
    });

    const tinyPngBase64 =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2ZcAAAAASUVORK5CYII=';

    const cases: Array<{ name: string; messages: ModelMessage[]; expectImage?: boolean }> = [
      {
        name: 'hydrated_compact_note_dangling_consecutive_turns',
        messages: hydrateViewEntriesToModelMessages([
          { entryId: 'c1', entryKind: 'compact', role: 'system', text: 'compact summary', meta: null },
          { entryId: 'n1', entryKind: 'note', role: 'system', text: 'note body', meta: null },
          {
            entryId: 'a1',
            entryKind: 'assistant',
            role: 'assistant',
            text: '',
            meta: { toolCalls: [{ callId: 't1', tool: 'bash', args: { command: 'ls' } }] },
          },
          { entryId: 'tr1', entryKind: 'tool', role: 'tool', text: 'file.ts', meta: { callId: 't1', tool: 'bash' } },
          {
            entryId: 'a2',
            entryKind: 'assistant',
            role: 'assistant',
            text: 'done',
            meta: { toolCalls: [{ callId: 'dangling-1', tool: 'read', args: { path: 'x' } }] },
          },
          { entryId: 'a3', entryKind: 'assistant', role: 'assistant', text: 'second assistant', meta: null },
          { entryId: 'u1', entryKind: 'message', role: 'user', text: 'next user turn', meta: null },
        ]),
      },
      {
        name: 'tool_result_followed_by_orphan_tool_and_user',
        messages: [
          { role: 'user', content: 'start' },
          { role: 'assistant', content: '', toolCalls: [{ callId: 'c1', tool: 'bash', args: {} }] },
          { role: 'tool', content: 'ok', toolCallId: 'c1', toolName: 'bash' },
          { role: 'tool', content: 'orphan-dup', toolCallId: 'c1', toolName: 'bash' },
          { role: 'user', content: 'follow-up user' },
        ],
      },
      {
        name: 'leading_assistant_turn',
        messages: [{ role: 'assistant', content: 'hello without prior user' }],
      },
      {
        name: 'all_empty_messages',
        messages: [
          { role: 'user', content: '   ' },
          { role: 'assistant', content: '\n\t' },
        ],
      },
      {
        name: 'whitespace_only_assistant_between_users',
        messages: [
          { role: 'user', content: 'first user' },
          { role: 'assistant', content: '   \n  ' },
          { role: 'user', content: 'second user' },
        ],
      },
      {
        name: 'image_only_user_message_via_images_field',
        messages: [
          {
            role: 'user',
            content: '',
            images: [{ type: 'image', mimeType: 'image/png', base64: tinyPngBase64 }],
          },
        ],
        expectImage: true,
      },
    ];

    try {
      for (const tc of cases) {
        const beforeCount = capturedBodies.length;
        const res = await provider.generate({ tools: [],
          model: 'claude-test',
          system: 'sys',
          messages: tc.messages,
        });
        assert.equal(res.text, 'WIRE_OK', `${tc.name}: expected WIRE_OK`);
        assert.equal(capturedBodies.length, beforeCount + 1, `${tc.name}: expected 1 wire request`);

        const wireMessages = capturedBodies[beforeCount]!.messages as Parameters<
          typeof validateAnthropicToolHistory
        >[0];
        const validation = validateAnthropicToolHistory(wireMessages);
        assert.equal(
          validation.ok,
          true,
          `${tc.name}: wire Anthropic validation failed: ${validation.violations.join(' | ')} | wire=${JSON.stringify(wireMessages)}`,
        );

        if (tc.expectImage) {
          const serialized = JSON.stringify(wireMessages);
          assert.ok(serialized.includes('"type":"image"'), `${tc.name}: image block must be preserved on wire`);
          assert.ok(serialized.includes(tinyPngBase64), `${tc.name}: base64 image data must be preserved on wire`);
        }
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

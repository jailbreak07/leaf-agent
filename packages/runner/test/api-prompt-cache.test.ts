import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { it, type TestContext } from 'node:test';
import { estimateTokens } from '../../platform/src/index.ts';
import { DEFAULT_MAX_USER_PROFILE_TOKENS } from '../../store/src/index.ts';
import { createTestKernel } from './helpers/kernel.ts';
import { runFixtureTurn } from './helpers/mock-turn.ts';
import { nextApiWorld } from '../src/api-world.ts';
import { buildStepRequestMessages } from './helpers/mock-turn-context.ts';
import { validateAnthropicToolHistory, hydrateViewEntriesToModelMessages } from '../src/pi-core/history-sanitizer.ts';
import { PiAiModelProvider, type ModelMessage, type ModelRequest } from '../src/pi-core/provider.ts';
import type { PiApiName } from '../src/pi-core/pi-ai-loader.ts';

const claude = 'claude-sonnet-4-5-20250929';
const tool = { name: 'bash', description: 'shell', parameters: { type: 'object', properties: { command: { type: 'string' } } } };
const ephemeral = { type: 'ephemeral' };

// Intercept the fetch body after the actual SDK serialization. No provider
// credentials, network, synthetic cache usage or hand-rolled request encoder.
type Payload = Record<string, any>;
function capture(api: PiApiName, reply: (step: number, init: RequestInit) => Response | Promise<Response>, baseUrl?: string) {
  const requests: Payload[] = [];
  const provider = new PiAiModelProvider({
    api, kind: api === 'anthropic-messages' ? 'anthropic' : api === 'google-generative-ai' ? 'gemini' : 'openai',
    apiKey: 'test', retry: false, env: {}, baseUrl,
    fetchImpl: async (_url, init) => {
      requests.push(JSON.parse(String(init!.body)));
      return reply(requests.length, init!);
    },
  });
  return { provider, requests };
}

function sse(events: Payload[]): Response {
  return new Response(events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''),
    { headers: { 'content-type': 'text/event-stream' } });
}

function assistant(step: number, useTool = true): Payload[] {
  return [
    { type: 'thinking', thinking: `  plan ${step}\n`, signature: 'signature-' + step },
    { type: 'text', text: 'Inspect ' },
    { type: 'redacted_thinking', data: 'opaque-' + step },
    { type: 'thinking', thinking: '', signature: 'empty-' + step },
    { type: 'text', text: 'step ' + step },
    ...(useTool ? [{ type: 'tool_use', id: 'call_' + step, name: 'bash', input: { command: 'pwd' } }] : []),
  ];
}

function anthropicStream(step: number, useTool = true): Response {
  const events: Payload[] = [{ type: 'message_start', message: {
    id: 'reply_' + step, model: claude, role: 'assistant', usage: { input_tokens: 100, output_tokens: 0 },
  } }];
  assistant(step, useTool).forEach((block, index) => {
    const start = block.type === 'thinking' ? { type: 'thinking', thinking: '' }
      : block.type === 'text' ? { type: 'text', text: '' }
      : block.type === 'tool_use' ? { ...block, input: {} } : block;
    events.push({ type: 'content_block_start', index, content_block: start });
    const delta = (d: Payload) => events.push({ type: 'content_block_delta', index, delta: d });
    if (block.type === 'thinking') {
      if (block.thinking) delta({ type: 'thinking_delta', thinking: block.thinking });
      delta({ type: 'signature_delta', signature: block.signature });
    }
    if (block.type === 'text') delta({ type: 'text_delta', text: block.text });
    if (block.type === 'tool_use') delta({ type: 'input_json_delta', partial_json: JSON.stringify(block.input) });
    events.push({ type: 'content_block_stop', index });
  });
  return sse([...events, { type: 'message_delta', delta: { stop_reason: useTool ? 'tool_use' : 'end_turn' },
    usage: { output_tokens: 50 } }, { type: 'message_stop' }]);
}

// The breakpoint annotation slides, the actual role/block bytes must not.
// Intentionally keep object key order, whitespace, signatures and tool arguments.
function bytes(messages: unknown) {
  return JSON.stringify(messages, (key, value) => key === 'cache_control' ? undefined : value);
}

function checkPrefix(requests: Payload[]) {
  for (const [i, request] of requests.entries()) {
    const messages = request.messages;
    assert.deepEqual(request.tools, requests[0]!.tools);
    assert.deepEqual(request.system, requests[0]!.system);
    const marked = messages.flatMap((m: Payload) => Array.isArray(m.content)
      ? m.content.filter((b: Payload) => b.cache_control)
      : []);
    assert.ok(marked.length > 0, 'stable prefix must retain a reachable cache marker');
    assert.ok((JSON.stringify(request).match(/"cache_control":/g)?.length ?? 0) <= 4);
    assert.doesNotMatch(JSON.stringify(messages), /\(continue\)/);
    for (const m of messages) {
      for (const block of Array.isArray(m.content) ? m.content : []) {
        if (typeof block.text === 'string' && /^\s*<world(?:\s|>)/.test(block.text)) {
          assert.equal(block.cache_control, undefined, 'runtime world must stay outside the cached prefix');
        }
      }
    }
    if (!i) continue;
    const previous = requests[i - 1]!.messages;
    assert.equal(bytes(messages.slice(0, previous.length)), bytes(previous), 'prefix at request ' + (i + 1));
    assert.ok(messages.length >= previous.length);
  }
}

async function workspace(t: TestContext, root: boolean, drain = false) {
  const ctx = await createTestKernel('wire-', { idleSweepIntervalMs: 0 });
  t.after(ctx.cleanup);
  const { dbPath, sockPath, tracesDir, workDir, client } = ctx;
  const actorId = root ? 'agent1' : 'solo';
  await client.upsertActor({ id: actorId, kind: root ? 'root' : 'worker', model: claude,
    name: actorId, budgetCents: 10000, workDir, status: 'idle' });
  if (root) {
    for (let i = 0; i < 12; ++i) {
      await client.upsertActor({ id: 'child-' + i, kind: 'worker', parentId: actorId, status: 'running',
        name: 'Working on task ' + i, model: claude, workDir });
    }
  }
  async function turn(provider: PiAiModelProvider, sessionId: string, stop?: AbortController) {
    await client.postInbox({ targetActorId: actorId, senderId: 'user', kind: 'user_message', payload: { text: sessionId } });
    return runFixtureTurn({
      dbPath, tracesDir, actorId, sessionId, provider, socketPath: sockPath, existingClient: client, externalSignal: stop?.signal,
      onEvent: e => { if (e.type === 'text_delta') stop?.abort('owner_stop'); },
      runtimeMode: 'api', midTurnInjectMode: drain ? 'tool_result_note' : 'off', reasoningEffort: 'high', maxSteps: 35, env: { HOME: ctx.dir, LEAF_HOME: ctx.dir },
    });
  }
  return { ...ctx, turn, actorId };
}

it('keeps every Claude breakpoint reachable over 30 steps with worker churn, sampling world only at turn boundaries', async t => {
  const { db, turn, store, actorId } = await workspace(t, true);
  const wire = capture('anthropic-messages', step => {
    if (step < 30) db.raw.prepare("UPDATE actors SET status=? WHERE id='child-1'").run(step % 2 ? 'idle' : 'running');
    return anthropicStream(step, step < 30);
  }, 'https://claude.invalid');
  // This query is unique to the root worker section in the actual snapshot builder.
  const original = DatabaseSync.prototype.prepare;
  let builds = 0;
  t.mock.method(DatabaseSync.prototype, 'prepare', function(this: DatabaseSync, sql: string) {
    if (sql.includes("AS now_ms") && sql.includes("COALESCE(?, CAST(unixepoch('subsec')")) ++builds;
    return original.call(this, sql);
  });
  const first = await turn(wire.provider, 'one');
  assert.equal(first.status, 'completed', first.reason);
  assert.equal(first.stepsCompleted, 30);
  assert.equal(builds, 1, 'no world reads on steps 2..30');
  const next = await turn(wire.provider, 'two');
  assert.equal(next.status, 'completed', next.reason);
  assert.equal(wire.requests.length, 31);
  assert.equal(builds, 2);
  const entries = store.messages.listByActor(actorId).filter(m => m.meta.apiWorld);
  assert.equal(entries.length, 2);
  for (const [i, req] of wire.requests.entries()) {
    assert.equal(req.thinking.type, 'enabled');
    assert.deepEqual(validateAnthropicToolHistory(req.messages).violations, []);
    assert.equal((bytes(req.messages).match(/<world>/g) ?? []).length, 1, 'baseline count');
    assert.equal((bytes(req.messages).match(/<world-delta /g) ?? []).length, i === 30 ? 1 : 0, 'update count');
    assert.deepEqual(req.system.at(-1).cache_control, ephemeral);
    assert.deepEqual(req.tools.at(-1).cache_control, ephemeral);
    if (!i) continue;
    const [prior, last] = req.messages.slice(-2);
    assert.deepEqual(prior.content, assistant(i, i < 30));
    if (i < 30) {
      assert.equal(last.content.length, 1);
      assert.equal(last.content[0].type, 'tool_result');
      assert.equal(last.content[0].tool_use_id, 'call_' + i);
    } else {
      assert.match(last.content.at(-1).text, /<world-delta [\s\S]*child-1"[^>]*status="idle"/);
    }
  }
  checkPrefix(wire.requests);
});

it('appends new world state only with a drained mid-turn message, then restores it before the same assistant', async t => {
  const { db, turn, client, actorId, store } = await workspace(t, true, true);
  const wire = capture('anthropic-messages', async step => {
    if (step === 1) {
      db.raw.prepare("UPDATE actors SET status='idle' WHERE id='child-1'").run();
      await client.postInbox({ targetActorId: actorId, senderId: 'user', kind: 'user_message', payload: { text: 'urgent input' } });
    }
    return anthropicStream(step, step <= 2);
  }, 'https://claude.invalid');
  const first = await turn(wire.provider, 'start');
  assert.equal(first.status, 'completed', first.reason);
  assert.equal(first.stepsCompleted, 3);
  assert.equal(store.inbox.peek(actorId).length, 0);
  const next = await turn(wire.provider, 'after');
  assert.equal(next.status, 'completed', next.reason);
  assert.equal(wire.requests.length, 4);
  const sampled = wire.requests[1]!.messages.at(-1);
  assert.equal(sampled.role, 'user');
  assert.equal(sampled.content[0].type, 'tool_result');
  assert.match(sampled.content[0].content, /urgent input[\s\S]*<world-delta [\s\S]*child-1"[^>]*status="idle"/);
  for (const req of wire.requests.slice(1)) {
    assert.equal((bytes(req.messages).match(/<world-delta /g) ?? []).length, 1);
    assert.equal((bytes(req.messages).match(/urgent input/g) ?? []).length, 1);
    assert.deepEqual(validateAnthropicToolHistory(req.messages).violations, []);
  }
  assert.deepEqual(wire.requests[3]!.messages[3].content, assistant(2));
  checkPrefix(wire.requests);
});

it('replays pin edits and world deltas once across cold turns and folds scoped pins into a new compact head', async t => {
  const { db, turn, client, actorId, store } = await workspace(t, true);
  const wire = capture('anthropic-messages', step => anthropicStream(step, false), 'https://claude.invalid');
  const pin = (id: string, content: string, topic = 'rule', scope = 'global') =>
    client.request({ op: 'note.create', note: { actorId, id, content, topic, systemPin: true, scope } });
  await pin('unchanged', 'Always visible');
  await pin('retire', 'No longer applies');
  await pin('amend', 'Original text');
  const first = await turn(wire.provider, 'before');
  assert.equal(first.status, 'completed', first.reason);
  await pin('amend', 'Updated text\nSources: [[note12]]');
  await pin('extra', 'Added rule\n来源：[[input23]]');
  await pin('private', 'Unrelated private rule', 'rule', 'worker');
  await pin('profile', '# User-profile\nProfile body\nSources: [[note12]]\n' + '文'.repeat(3000) + 'profile tail', 'user-profile');
  await client.request({ op: 'note.unpin', actorId, noteId: 'retire' });
  db.raw.prepare("UPDATE actors SET status='idle' WHERE id='child-1'").run();
  const second = await turn(wire.provider, 'changed');
  assert.equal(second.status, 'completed', second.reason);
  // A citation-only edit changes storage but cannot change the visible frame.
  await pin('extra', 'Added rule\n来源：[[input24]]');
  const third = await turn(wire.provider, 'same');
  assert.equal(third.status, 'completed', third.reason);
  assert.equal(wire.requests.length, 3);
  for (const result of [second, third]) {
    assert.equal(result.sessionId, first.sessionId);
    assert.equal(result.frozenPrefixHash, first.frozenPrefixHash);
  }
  checkPrefix(wire.requests);
  const [one, two, three] = wire.requests;
  assert.match(bytes(one!.system), /Original text/);
  assert.doesNotMatch(bytes(one!.system), /Updated text/);
  const tail = two!.messages.at(-1).content;
  assert.match(tail.at(-2).text, /^<world-delta [\s\S]*child-1"[^>]*status="idle"/);
  const delta = tail.at(-1).text;
  assert.match(delta, /^<memory-delta>\n/);
  assert.match(delta, /<unpinned id="retire" \/>/);
  assert.match(delta, /<updated id="amend">[\s\S]*Updated text/);
  assert.match(delta, /<added id="extra">[\s\S]*Added rule/);
  assert.match(delta, /<user-profile>\nProfile body[\s\S]*truncated/);
  assert.ok(estimateTokens(delta.match(/<user-profile>[\s\S]*?<\/user-profile>/)[0]) <= DEFAULT_MAX_USER_PROFILE_TOKENS);
  assert.doesNotMatch(delta, /Always visible|private|profile tail|Original text|Sources:|来源：|No longer applies/);
  assert.equal((bytes(three!.messages).match(/<memory-delta>/g) ?? []).length, 1);
  assert.equal((bytes(three!.messages).match(/<world-delta /g) ?? []).length, 1);
  assert.deepEqual(three!.messages.at(-2).content, assistant(2, false));
  const persisted = store.messages.listByActor(actorId).filter(m => m.meta.apiMemory);
  assert.equal(persisted.length, 1);
  assert.equal((persisted[0]!.meta.apiMemory as ModelMessage).content, delta);
  assert.equal((persisted[0]!.meta.apiWorld as ModelMessage).content, tail.at(-2).text);
  await client.commitCompact({ actorId, notes: [{
    id: 'pin-handoff', content: 'new epoch', sources: store.view.entries(actorId, true).map(e => e.entryId),
  }] });
  const fourth = await turn(wire.provider, 'compacted');
  assert.equal(fourth.status, 'completed', fourth.reason);
  assert.notEqual(fourth.sessionId, first.sessionId);
  assert.notEqual(fourth.frozenPrefixHash, first.frozenPrefixHash);
  const reset = wire.requests.at(-1)!;
  assert.match(bytes(reset.system), /Updated text/);
  assert.match(bytes(reset.system), /Added rule/);
  assert.match(bytes(reset.system), /Profile body/);
  assert.doesNotMatch(bytes(reset.system), /No longer applies|Unrelated private rule|Original text/);
  assert.doesNotMatch(bytes(reset.messages), /<memory-delta>|<world-delta |signature-2/);
  assert.equal((bytes(reset.messages).match(/<world>/g) ?? []).length, 1);
});

it('keeps small world changes incremental beyond the CLI refresh interval', () => {
  const history: ModelMessage[] = [];
  for (let step = 0; step < 16; step++) {
    const frame = nextApiWorld(history, {
      block: `<world>\n  <waits count="${step}" />\n</world>`, digest: step.toString(16).padStart(16, '0'),
      liveBackgroundCommandsCount: 0, activeWaitsCount: 0, scheduledMessagesCount: 0, backgroundCommandsUnavailable: false,
    }, 'genesis')!;
    assert.match(frame.content, step === 0 ? /^<world>/ : /^<world-delta /);
    history.push(frame);
  }
});

it('starts a fresh world baseline after a compact epoch and then resumes deltas', () => {
  const first = nextApiWorld([], {
    block: '<world>\n  <waits count="1" />\n</world>', digest: '1111111111111111',
    liveBackgroundCommandsCount: 0, activeWaitsCount: 1, scheduledMessagesCount: 0, backgroundCommandsUnavailable: false,
  }, 'epoch-1')!;
  const beforeCompact: ModelMessage[] = [first, { role: 'assistant', content: 'tool step' }];
  const afterCompact = nextApiWorld(beforeCompact, {
    block: '<world>\n  <waits count="2" />\n</world>', digest: '2222222222222222',
    liveBackgroundCommandsCount: 0, activeWaitsCount: 2, scheduledMessagesCount: 0, backgroundCommandsUnavailable: false,
  }, 'epoch-2')!;
  assert.match(afterCompact.content, /^<world>\n/);
  assert.doesNotMatch(afterCompact.content, /^<world-delta /);
  const resumed = nextApiWorld([...beforeCompact, afterCompact, { role: 'assistant', content: 'next tool step' }], {
    block: '<world>\n  <waits count="3" />\n</world>', digest: '3333333333333333',
    liveBackgroundCommandsCount: 0, activeWaitsCount: 3, scheduledMessagesCount: 0, backgroundCommandsUnavailable: false,
  }, 'epoch-2')!;
  assert.match(resumed.content, /^<world-delta /);
  assert.equal(nextApiWorld([...beforeCompact, afterCompact], {
    block: '<world>\n  <waits count="2" />\n</world>', digest: '2222222222222222',
    liveBackgroundCommandsCount: 0, activeWaitsCount: 2, scheduledMessagesCount: 0, backgroundCommandsUnavailable: false,
  }, 'epoch-2'), undefined);
});

it('returns exact signed and redacted blocks even in a workspace with no world', async t => {
  const { turn } = await workspace(t, false);
  const wire = capture('anthropic-messages', step => anthropicStream(step, step === 1), 'https://claude.invalid');
  const result = await turn(wire.provider, 'empty');
  assert.equal(result.status, 'completed', result.reason);
  assert.equal(wire.requests.length, 2);
  const { messages, thinking } = wire.requests[1]!;
  assert.equal(thinking.type, 'enabled');
  assert.doesNotMatch(bytes(messages), /<world/);
  assert.deepEqual(messages[1].content, assistant(1));
  assert.equal(messages[2].content[0].tool_use_id, 'call_1');
  checkPrefix(wire.requests);
});

it('continues an Anthropic thread, then replays all signed history if threads are unavailable', async t => {
  const { turn, client, actorId, store } = await workspace(t, true);
  const wire = capture('anthropic-messages', step => {
    if (step === 3) return Response.json({ type: 'error',
      error: { type: 'invalid_request_error', message: 'thread: Extra inputs are not permitted' } }, { status: 400 });
    return anthropicStream(step, step <= 2);
  });
  const result = await turn(wire.provider, 'thread');
  assert.equal(result.status, 'completed', result.reason);
  assert.equal(wire.requests.length, 4);
  assert.deepEqual(wire.requests[0]!.thread, { type: 'create' });
  for (const step of [1, 2]) {
    const part = wire.requests[step]!;
    assert.deepEqual(part.thread, { type: 'continue', previous_message_id: 'reply_' + step });
    assert.equal(part.system, undefined);
    assert.equal(part.tools, undefined);
    assert.equal(part.messages.length, 1);
    assert.equal(part.messages[0].content[0].tool_use_id, 'call_' + step);
    assert.deepEqual(part.messages[0].content[0].cache_control, ephemeral);
  }
  const full = wire.requests[3]!;
  assert.equal(full.thread, undefined);
  assert.equal(bytes(full.messages.slice(0, 1)), bytes(wire.requests[0]!.messages));
  assert.deepEqual(full.messages[1].content, assistant(1));
  assert.deepEqual(full.messages[3].content, assistant(2));
  assert.deepEqual(validateAnthropicToolHistory(full.messages).violations, []);

  await client.commitCompact({ actorId, notes: [{
    id: 'note-reset', content: 'handoff',
    sources: store.view.entries(actorId, true).map(entry => entry.entryId),
  }] });
  const after = await turn(wire.provider, 'after-compact');
  assert.equal(after.status, 'completed', after.reason);
  const reset = wire.requests.at(-1)!;
  assert.match(bytes(reset.messages), /<compact-handoff>/);
  assert.doesNotMatch(bytes(reset.messages), /call_1|signature-1|<world-delta/);
  assert.equal((bytes(reset.messages).match(/<world>/g) ?? []).length, 1);
});

it('owner_stop commits visible partial text only and never advances the world cursor on a broken stream', async t => {
  const { turn, store, actorId } = await workspace(t, true);
  const wire = capture('anthropic-messages', (step, _init) => {
    if (step > 1) return anthropicStream(step, false);
    const prefix = [
      { type: 'message_start', message: { id: 'reply_partial', model: claude, role: 'assistant', usage: { input_tokens: 100, output_tokens: 0 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Inspect ' } },
    ].map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');
    // Closing before content_block_stop/message_stop is a broken stream. The
    // owner stop callback has already aborted the request after the text delta,
    // so no synthetic assistant completion can advance the world cursor.
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(prefix));
        _init.signal?.addEventListener('abort', () => controller.error(new DOMException('cancelled', 'AbortError')), { once: true });
        setTimeout(() => { try { controller.close(); } catch { /* abort already closed the stream */ } }, 2000);
      },
    });
    return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
  }, 'https://claude.invalid');
  const result = await turn(wire.provider, 'interrupted', new AbortController());
  assert.equal(result.status, 'interrupted', result.reason);
  const partial = store.messages.listByActor(actorId).find(m => m.meta.aborted);
  assert.equal(partial?.summary, 'Inspect ');
  assert.equal(partial?.meta.replay, undefined);
  assert.equal(partial?.meta.apiWorld, undefined);
  const next = await turn(wire.provider, 'follow-up');
  assert.equal(next.status, 'completed', next.reason);
  const { messages } = wire.requests.at(-1)!;
  assert.match(bytes(messages), /Inspect /);
  assert.match(bytes(messages), /<world>/);
  assert.doesNotMatch(bytes(messages), /signature-1|opaque-1|plan 1|tool_use/);
});

const user: ModelMessage = { role: 'user', content: 'question' };
const world = nextApiWorld([], {
  block: '<world>\n  <workers />\n</world>', digest: '0123456789abcdef',
  liveBackgroundCommandsCount: 0, activeWaitsCount: 0, scheduledMessagesCount: 0, backgroundCommandsUnavailable: false,
}, 'genesis')!;
const request = (model: string, messages: ModelMessage[]): ModelRequest =>
  ({ model, messages, system: 'instructions', tools: [tool], reasoningEffort: 'high' });

it('keeps pressure hints after the stable marker, and real input after parallel tool results', async () => {
  const wire = capture('anthropic-messages', step => anthropicStream(step, false));
  const history: ModelMessage[] = [user, world,
    { role: 'assistant', content: '', toolCalls: ['a', 'b'].map(callId => ({ tool: 'bash', callId, args: {} })) },
    { role: 'tool', content: 'B', toolCallId: 'b' }, { role: 'tool', content: 'A', toolCallId: 'a' }];
  await wire.provider.generate(request(claude, buildStepRequestMessages([user], 'recovery', 'hint')));
  await wire.provider.generate(request(claude, buildStepRequestMessages([...history, user], 'hint')));
  const [first, second] = wire.requests;
  assert.deepEqual(first!.messages[0].content.map((b: Payload) => !!b.cache_control), [true, false, false]);
  assert.deepEqual(validateAnthropicToolHistory(second!.messages).violations, []);
  const last = second!.messages.at(-1).content;
  assert.deepEqual(last.map((b: Payload) => b.tool_use_id ?? b.text), ['a', 'b', 'question', 'hint']);
  assert.deepEqual(last.map((b: Payload) => !!b.cache_control), [false, false, true, false]);
});

function chatStream(step: number, details?: Payload[]) {
  const delta = step === 1
    ? { ...(details ? { reasoning_details: details } : {}), tool_calls: [{
      index: 0, id: 'call_1', type: 'function', function: { name: 'bash', arguments: '{}' },
    }] }
    : { content: 'done' };
  const chunk = { id: 'chat-' + step, object: 'chat.completion.chunk',
    choices: [{ index: 0, delta, finish_reason: step === 1 ? 'tool_calls' : 'stop' }] };
  return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } });
}

function geminiSse(chunks: Payload[]): Response {
  return new Response(chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join(''), {
    headers: { 'content-type': 'text/event-stream' },
  });
}

function geminiStream(step: number): Response {
  const content = step === 1
    ? {
      role: 'model', parts: [
        { text: 'plan', thought: true, thoughtSignature: 'c2ln' },
        { functionCall: { id: 'gem_call_1', name: 'bash', args: { command: 'pwd' } }, thoughtSignature: 'c2ln' },
        { functionCall: { id: 'gem_call_2', name: 'bash', args: { command: 'printf ok' } } },
      ],
    }
    : { role: 'model', parts: [{ text: 'done' }] };
  return geminiSse([{ candidates: [{ content, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 8, thoughtsTokenCount: step === 1 ? 3 : 0, totalTokenCount: 28 } }]);
}

function responsesSse(events: Payload[]): Response {
  return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), {
    headers: { 'content-type': 'text/event-stream' },
  });
}

function responsesStream(step: number): Response {
  if (step > 1) {
    return responsesSse([
      { type: 'response.output_item.added', output_index: 0,
        item: { id: 'msg_final', type: 'message', role: 'assistant', status: 'in_progress', content: [] } },
      { type: 'response.output_text.delta', output_index: 0, delta: 'done' },
      { type: 'response.output_item.done', output_index: 0,
        item: { id: 'msg_final', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'done' }] } },
      { type: 'response.completed', response: { id: 'resp_final', status: 'completed', usage: { input_tokens: 20, output_tokens: 3, total_tokens: 23 } } },
    ]);
  }
  return responsesSse([
    { type: 'response.created', response: { id: 'resp_first' } },
    { type: 'response.output_item.added', output_index: 0,
      item: { id: 'rs_first', type: 'reasoning', summary: [], content: [] } },
    { type: 'response.reasoning_summary_text.delta', output_index: 0, delta: 'plan' },
    { type: 'response.output_item.done', output_index: 0,
      item: { id: 'rs_first', type: 'reasoning', summary: [{ type: 'summary_text', text: 'plan' }], encrypted_content: 'cipher-first' } },
    { type: 'response.output_item.added', output_index: 1,
      item: { id: 'fc_first', type: 'function_call', call_id: 'resp_call_1', name: 'bash', arguments: '' } },
    { type: 'response.function_call_arguments.delta', output_index: 1, item_id: 'fc_first', delta: '{"command":"pwd"}' },
    { type: 'response.output_item.done', output_index: 1,
      item: { id: 'fc_first', type: 'function_call', call_id: 'resp_call_1', name: 'bash', arguments: '{"command":"pwd"}' } },
    { type: 'response.completed', response: { id: 'resp_first', status: 'completed', usage: { input_tokens: 20, output_tokens: 8, total_tokens: 28 } } },
  ]);
}

it('replays actual Gemini 3 signed parallel calls, keeps world as a separate user frame, and isolates a model switch', async () => {
  const wire = capture('google-generative-ai', step => geminiStream(step), 'https://generativelanguage.googleapis.com/v1beta');
  const first = await wire.provider.generate(request('gemini-3-pro', [user]));
  assert.equal(first.stopReason, 'tool_calls');
  assert.equal(first.toolCalls.length, 2);
  assert.equal(first.toolCalls[0]!.thoughtSignature, 'c2ln');
  const history: ModelMessage[] = [user,
    { role: 'assistant', content: first.text, toolCalls: first.toolCalls, replay: first.replay },
    { role: 'tool', toolCallId: 'gem_call_1', toolName: 'bash', content: 'one' },
    { role: 'tool', toolCallId: 'gem_call_2', toolName: 'bash', content: 'two' },
    { role: 'user', content: '<world>\n  <workers />\n</world>', apiWorld: { boundary: 'g', digest: '0123456789abcdef' } },
  ];
  await wire.provider.generate(request('gemini-3-pro', history));
  const second = wire.requests[1]!;
  const modelTurn = second.contents[1];
  assert.equal(modelTurn.role, 'model');
  assert.deepEqual(modelTurn.parts.map((p: Payload) => p.functionCall?.id ?? p.text), ['plan', 'gem_call_1', 'gem_call_2']);
  assert.equal(modelTurn.parts[1].thoughtSignature, 'c2ln');
  assert.equal(modelTurn.parts[2].thoughtSignature, undefined);
  assert.equal(second.contents[2].parts[0].functionResponse.id, 'gem_call_1');
  assert.equal(second.contents[2].parts[1].functionResponse.id, 'gem_call_2');
  assert.equal(second.contents[3].parts[0].text, '<world>\n  <workers />\n</world>');
  assert.ok(!JSON.stringify(second).includes('[tool_call'), 'signed parallel calls must remain native');

  const switched = capture('google-generative-ai', step => geminiStream(step), 'https://generativelanguage.googleapis.com/v1beta');
  await switched.provider.generate(request('gemini-3-flash', history));
  const switchedModel = switched.requests[0]!.contents.find((c: Payload) => c.role === 'model');
  assert.ok(switchedModel);
  assert.ok(switchedModel.parts.every((p: Payload) => !p.thoughtSignature), 'a different model must not receive old signatures');
  assert.ok(switchedModel.parts.some((p: Payload) => p.text?.includes('[tool_call')), 'unsigned calls downgrade safely');
});

it('round-trips OpenAI Responses encrypted reasoning over actual SSE and keeps the world outside function output', async () => {
  const wire = capture('openai-responses', step => responsesStream(step), 'https://api.openai.invalid/v1');
  const first = await wire.provider.generate(request('gpt-5', [user]));
  assert.equal(first.stopReason, 'tool_calls');
  assert.equal(first.replay?.parts[0]?.type, 'thinking');
  assert.match((first.replay?.parts[0] as any).thinkingSignature, /cipher-first/);
  const history: ModelMessage[] = [user,
    { role: 'assistant', content: first.text, toolCalls: first.toolCalls, replay: first.replay },
    { role: 'tool', toolCallId: first.toolCalls[0]!.callId, toolName: 'bash', content: 'output' },
    { role: 'user', content: '<world>', apiWorld: { boundary: 'g', digest: '0123456789abcdef' } },
  ];
  await wire.provider.generate(request('gpt-5', history));
  const second = wire.requests[1]!;
  const reasoning = second.input.find((item: Payload) => item.type === 'reasoning');
  assert.deepEqual(reasoning, {
    id: 'rs_first', type: 'reasoning', summary: [{ type: 'summary_text', text: 'plan' }], encrypted_content: 'cipher-first',
  });
  assert.equal(second.input.find((item: Payload) => item.type === 'function_call_output').output, 'output');
  assert.equal(second.input.at(-1).content[0].text, '<world>');
  assert.doesNotMatch(JSON.stringify(second), /\(continue\)/);

  const switched = capture('openai-responses', step => responsesStream(step), 'https://api.openai.invalid/v1');
  await switched.provider.generate(request('gpt-5-mini', history));
  assert.ok(!switched.requests[0]!.input.some((item: Payload) => item.type === 'reasoning'), 'model switch drops encrypted reasoning');
});

async function toolRound(provider: PiAiModelProvider, model: string) {
  const history = [user];
  const result = await provider.generate(request(model, history));
  assert.ok(result.toolCalls.length);
  // Exercise the same durable JSON round trip as an API view reload.
  history.push(...hydrateViewEntriesToModelMessages([{ entryId: 'a', entryKind: 'assistant', text: result.text,
    meta: JSON.parse(JSON.stringify({ toolCalls: result.toolCalls, replay: result.replay })) }]));
  for (const call of result.toolCalls) {
    history.push({ role: 'tool', toolName: call.tool, toolCallId: call.callId, content: 'output' });
  }
  history.push(world);
  await provider.generate(request(model, history));
  return history;
}

it('OpenRouter Claude replays reasoning_details and anchors system, tools and stable Chat tool results', async () => {
  const details = [
    { type: 'reasoning.text', text: 'plan', signature: 'signed', index: 0, format: 'anthropic-claude-v1' },
    { type: 'reasoning.encrypted', data: 'opaque', index: 1, format: 'anthropic-claude-v1' },
  ];
  const wire = capture('openai-completions', i => chatStream(i, details), 'https://openrouter.ai/api/v1');
  const model = 'anthropic/claude-sonnet-4.5';
  const history = await toolRound(wire.provider, model);
  const second = wire.requests[1]!;
  assert.equal(second.messages[0].role, 'system');
  assert.deepEqual(second.messages[0].content[0].cache_control, ephemeral);
  assert.deepEqual(second.tools.at(-1).cache_control, ephemeral);
  assert.deepEqual(second.messages[2].reasoning_details, details);
  assert.equal(second.messages[3].role, 'tool');
  assert.equal(second.messages[3].tool_call_id, 'call_1');
  assert.equal(second.messages[3].role, 'tool');
  assert.equal(second.messages[4].role, 'user');
  assert.match(JSON.stringify(second.messages[4].content), /<world>/);
  await wire.provider.generate(request(model, [...history, { role: 'assistant', content: 'done' }, user]));
  checkPrefix(wire.requests);
  const other = capture('openai-completions', () => chatStream(2), 'https://openrouter.ai.invalid/api/v1');
  await other.provider.generate(request(model, history));
  assert.doesNotMatch(JSON.stringify(other.requests), /cache_control|reasoning_details|opaque|signed/);
  assert.equal(other.requests[0]!.messages.at(-1).role, 'user');
  assert.match(JSON.stringify(other.requests[0]!.messages.at(-1).content), /<world>/);
});

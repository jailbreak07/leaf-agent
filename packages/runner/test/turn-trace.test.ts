import assert from 'node:assert/strict';
import { it } from 'node:test';
import type { BoundaryMessageInput } from '../../kernel/src/index.ts';
import {
  contextSections, expandEmbeds, listTraceTurns, readTraceTurn, traceOverview,
  type ContextSizes, type InboxRecord, type TraceSummary,
} from '../../store/src/index.ts';
import { appendPendingInboxStepEntries, hydrateTurnContext } from './helpers/mock-turn-context.ts';
import { formatChannelEnvelope } from '../src/harness-inbox-format.ts';
import { collectHarnessTurnInboxBatch } from '../src/harness-turn-goal.ts';
import { formatCompactHintEnvelope } from '../src/pi-core/compact.ts';
import { estimateTokens } from '../src/pi-core/freeze.ts';
import type { ModelProvider, ModelRequest, ModelResponse } from '../src/pi-core/provider.ts';
import { traceProviderRequest } from '../src/provider-wire.ts';
import { runFixtureTurn } from './helpers/mock-turn.ts';
import { TurnTrace } from '../src/turn-trace.ts';
import { createTestKernel, createTestStore } from './helpers/kernel.ts';

function inbox(text: string, seq = 1): InboxRecord {
  return {
    seq, targetActorId: 'root', senderId: 'user', kind: 'user_message', payload: { text },
    createdAt: 10, deliverAt: 10, refId: null, readUrgency: 'now', drainedAt: null, dedupKey: null,
  };
}

function sumSizes(sizes: ContextSizes): { chars: number; tokens: number } {
  let chars = 0;
  let tokens = 0;
  for (const k of contextSections) {
    chars += sizes[k].chars;
    tokens += sizes[k].estimatedTokens;
  }
  return { chars, tokens };
}

it('partitions replayed Pi user messages into six trace sections without changing the wire payload', async t => {
  const { store, db, tracesDir, cleanup } = createTestStore();
  t.after(cleanup);
  db.raw.exec("INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('root', 'root', 'Root', 'idle', 10)");
  const trace = new TurnTrace(store.actors.get('root')!, tracesDir, []);
  const pi = 'Pi instructions';
  const memory = '<memory>\nPinned note\n</memory>';
  const system = ['<leaf-system-context>', 'Guide mentions `<memory>` and `<world />`.', memory, '</leaf-system-context>'].join('\n');
  const world = '<world>\n<workers />\n</world>';
  const memoryDelta = '<memory-delta>\n<updated id="rule">New pin</updated>\n</memory-delta>';
  const worldDelta = '<world-delta workers="upsert">\n<worker id="child" />\n</world-delta>';
  // The current turn observed only the delta. Pi also sends the frozen prefix.
  trace.worldSnapshot = worldDelta;
  const expanded = expandEmbeds('Read ![[outer]]', {
    resolve: id => ({ id, kind: 'note', text: id === 'outer' ? 'Details ![[inner]]' : 'evidence' }),
  });
  const outerBody = 'Details <embed id="inner" kind="note">\nevidence\n</embed>';
  const handoff = '<compact-handoff>\n' + expanded.text + '\n</compact-handoff>';
  const worker = '<ch:worker>See &lt;embed id="report" kind="note">\nworker report\n&lt;/embed></ch:worker>';
  const first = [system, handoff, world, worker].join('\n\n');
  const quoted = '<world>quoted by the assistant</world>';
  const owner = '<ch:owner>\n<world>quoted by the owner</world>\n</ch:owner>';
  const next = [memoryDelta, worldDelta, owner].join('\n\n');
  const messages = [
    { role: 'user', content: first }, { role: 'assistant', content: quoted }, { role: 'user', content: next },
  ];
  const tools = [{ name: 'read', input_schema: { type: 'object' } }];
  const payload = {
    system: [{ type: 'text', text: pi }], tools, stream: true,
    messages: messages.map(({ role, content }) => ({ role, content: [{ type: 'text', text: content }] })),
  };
  const original = structuredClone(payload);
  const request = traceProviderRequest(trace, 'model-x', payload);
  assert.deepEqual(request.historyAndTools.payload, original);
  assert.deepEqual(request.historyAndTools.messages, messages);
  assert.equal(request.systemPrompt, pi + '\n' + system);
  assert.equal(request.memories.block, memory + memoryDelta);
  assert.equal(request.worldSnapshot, world + worldDelta);
  assert.equal(request.compactHandoff, handoff);

  const expected = {
    system: pi + system.replace(memory, ''), memory: memory + memoryDelta, world: world + worldDelta,
    handoff: handoff.replace(outerBody, ''), embed: 'worker report' + outerBody,
    history: ['\n\n'.repeat(3) + worker.replace('worker report', ''), quoted, '\n\n'.repeat(2) + owner].join('\n') +
      JSON.stringify(tools),
  };
  for (const section of contextSections) {
    const text = expected[section];
    assert.ok(text.length > 0, section);
    assert.deepEqual(request.sizes[section], { chars: text.length, estimatedTokens: estimateTokens(text) }, section);
  }
  const total = pi.length + messages.map(m => m.content).join('\n').length + JSON.stringify(tools).length;
  assert.equal(sumSizes(request.sizes).chars, total);
  const reply: BoundaryMessageInput = { id: 'reply', role: 'assistant', kind: 'assistant', summary: 'done' };
  await trace.attach(reply);
  assert.deepEqual(reply.meta?.contextSizes, request.sizes);
});

it('keeps plain inbox bytes in history and skips watermark hints without discarding the real trigger', async t => {
  const { store, db, tracesDir, cleanup } = createTestStore();
  t.after(cleanup);
  db.raw.exec("INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('root', 'root', 'Root', 'idle', 10)");
  const text = 'real trigger';
  const item = inbox(text);
  const trace = new TurnTrace(store.actors.get('root')!, tracesDir, [item]);
  const result = expandEmbeds(text, { resolve: () => undefined });
  trace.expansion('inbox:root:1', item.kind, text, result);
  const received = formatChannelEnvelope(item, result.text);
  trace.received(item, received);
  const hint = formatCompactHintEnvelope({ level: 'hint_65', usedTokens: 65, capTokens: 100, tsMs: 10 });
  const request = trace.api({
    model: 'mock', system: 'system', tools: [], stream: false,
    messages: [{ role: 'user', content: received }, { role: 'user', content: hint }],
  }, false);
  assert.equal(request.sizes.embed.chars, 0);
  assert.equal(request.sizes.history.chars, received.length + 1 + hint.length);
  assert.deepEqual(request.embeds, []);
  const message: BoundaryMessageInput = { id: 'reply', role: 'assistant', kind: 'assistant', summary: 'done' };
  await trace.attach(message);
  assert.equal((message.meta!.contextSummary as TraceSummary).triggerPreview, received.replace(/\s+/g, ' '));
});

it('counts visible reference bodies once, excluding envelope, prose, duplicates and unresolved references', t => {
  const { store, db, tracesDir, cleanup } = createTestStore();
  t.after(cleanup);
  db.raw.exec("INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('root', 'root', 'Root', 'idle', 10)");
  const original = 'Opening ![[a]] ![[a]] ![[absent]] closing';
  const item = inbox(original);
  const trace = new TurnTrace(store.actors.get('root')!, tracesDir, [item]);
  const result = expandEmbeds(original, {
    resolve: id => id === 'absent' ? undefined : { id, kind: 'note', text: id === 'a' ? 'outer ![[b]]' : 'inside' },
  });
  trace.expansion('inbox:root:1', item.kind, original, result);
  const received = formatChannelEnvelope(item, result.text);
  trace.received(item, received);
  const sizes = trace.cli(received, 'mock', 'main').sizes;
  assert.equal(sizes.embed.chars, result.stats.references[0]!.expandedChars);
  assert.equal(sizes.history.chars + sizes.embed.chars, received.length);
  const receipt = '<ch:worker>Opening … closing [ctx show inbox:root:1]</ch:worker>';
  trace.received(item, receipt);
  assert.equal(trace.cli(receipt, 'mock', 'main').sizes.embed.chars, 0);

  const worker = formatChannelEnvelope({ ...item, senderId: 'child', kind: 'message' }, result.text);
  trace.received(item, worker);
  const escaped = trace.cli(worker, 'mock', 'main').sizes;
  assert.equal(escaped.embed.chars, 'outer &lt;embed id="b" kind="note">\ninside\n&lt;/embed>'.length);
  assert.equal(escaped.embed.chars + escaped.history.chars, worker.length);

  trace.expansion('compact', 'compact', original, result);
  const handoff = `<compact-handoff>\n${result.text}\n</compact-handoff>`;
  trace.handoff(handoff);
  const compact = trace.cli(handoff, 'mock', 'main').sizes;
  assert.equal(compact.embed.chars, result.stats.references[0]!.expandedChars);
  assert.equal(compact.embed.chars + compact.handoff.chars, handoff.length);
  assert.equal(compact.history.chars, 0);
});

it('attaches only new requests per step on multi-step API turns without O(N^2) inflation and preserves uncommitted failure fallback', async t => {
  const { store, db, tracesDir, cleanup } = createTestStore();
  t.after(cleanup);
  db.raw.exec("INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('root', 'root', 'Root', 'idle', 10)");
  const trace = new TurnTrace(store.actors.get('root')!, tracesDir, [inbox('multi-step trigger')]);

  const stepBodies = [12_000, 14_000, 16_000, 18_000, 20_135];
  let expectedChars = 0;
  let expectedTokens = 0;
  const messages: Array<{ role: 'user' | 'assistant'; content: string }> = [];

  for (let step = 1; step <= stepBodies.length; step += 1) {
    const content = 'x'.repeat(stepBodies[step - 1]!);
    const req = trace.api({
      model: 'mock',
      system: '',
      tools: [],
      stream: false,
      messages: [{ role: 'user', content }],
    }, false);
    const reqSum = sumSizes(req.sizes);
    expectedChars += reqSum.chars;
    expectedTokens += reqSum.tokens;
    messages.push({ role: 'assistant', content: `step-${step}` });

    if (step === 5) {
      trace.observeOutbound({
        refId: 'I999',
        payload: { issueId: 'I999', text: 'final step delivery' },
      });
    }
    const msg: BoundaryMessageInput = {
      id: `msg-step-${step}`,
      role: 'assistant',
      kind: 'assistant',
      summary: `step ${step}`,
    };
    // Deliberately do NOT clear trace.requests manually between steps.
    await trace.attach(msg);
    const summary = msg.meta!.contextSummary as TraceSummary;
    assert.equal(summary.requestCount, 1, `step ${step} must attach only its own request`);
    if (step === 5) {
      assert.ok(summary.issueIds.includes('I999'), 'final-step outbound issueId must be recorded');
    }
    db.raw.prepare(
      `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, created_at, meta)
       VALUES (?, 'root', 'turn-multi-1', 'assistant', 'assistant', ?, ?, ?)`,
    ).run(msg.id, msg.summary, 100 + step, JSON.stringify(msg.meta));
    for (const blob of msg.contextBlobs ?? []) {
      db.raw.prepare(`INSERT OR IGNORE INTO trace_context_refs (message_id, sha256) VALUES (?, ?)`).run(msg.id, blob.sha256);
    }
  }

  const listed = listTraceTurns(db.raw, { turnId: 'turn-multi-1' });
  assert.equal(listed.length, 5);
  assert.deepEqual(listed.map(r => r.requestCount), [1, 1, 1, 1, 1]);
  assert.ok(listed[0]!.issueIds.includes('I999'));
  const overview = traceOverview(db.raw, listed, false);
  assert.equal(overview.turnCount, 1);
  assert.equal(overview.requestCount, 5);
  assert.equal(overview.totalChars, 80_135);
  assert.equal(overview.totalChars, expectedChars);
  assert.equal(overview.estimatedTokens, expectedTokens);

  // Per-step manifest drilldown remains intact
  const step5Detail = await readTraceTurn(db.raw, tracesDir, listed[0]!);
  assert.equal(step5Detail.manifest.requests.length, 1);
  assert.equal(step5Detail.manifest.requests[0]!.sizes.history.chars, 20_135);

  // Re-attaching after an uncommitted step failure (no new request started) still preserves that step's request
  const failureMsg: BoundaryMessageInput = { id: 'msg-fail', role: 'assistant', kind: 'error', summary: 'commit failed' };
  await trace.attach(failureMsg);
  assert.equal((failureMsg.meta!.contextSummary as TraceSummary).requestCount, 1);
});

it('records final-step outbound issueIds and non-duplicated request totals across a 5-step API runTurnLoop', async t => {
  const { db, dbPath, sockPath, tracesDir, workDir, client, store, cleanup } = await createTestKernel('leaf-api-5step-trace-');
  t.after(cleanup);
  await client.request({
    op: 'actor.upsert',
    actor: { id: 'root', kind: 'root', name: 'Root', status: 'idle', model: 'mock/v1', workDir },
  });
  await client.request({
    op: 'actor.upsert',
    actor: { id: 'worker1', kind: 'worker', name: 'Worker', parentId: 'root', status: 'idle', model: 'mock/v1', workDir },
  });
  await client.request({
    op: 'inbox.post',
    message: {
      targetActorId: 'worker1',
      senderId: 'root',
      kind: 'message',
      payload: { text: 'execute five steps' },
    },
  });

  let calls = 0;
  const provider: ModelProvider = {
    kind: 'mock',
    localFree: true,
    async generate(_req: ModelRequest): Promise<ModelResponse> {
      calls += 1;
      if (calls < 5) {
        return {
          text: `thinking step ${calls}`,
          stopReason: 'tool_use',
          toolCalls: [{ callId: `tc-${calls}`, tool: 'noop', args: { step: calls } }],
          usage: { inputTokens: 100 * calls, outputTokens: 20, totalTokens: 100 * calls + 20, costCents: 0 },
        };
      }
      return {
        text: 'final step 5 complete',
        stopReason: 'end_turn',
        toolCalls: [{ callId: 'tc-5', tool: 'post_issue', args: { issueId: 'I999' } }],
        usage: { inputTokens: 500, outputTokens: 20, totalTokens: 520, costCents: 0 },
      };
    },
  };

  const summary = await runFixtureTurn({
    actorId: 'worker1',
    sessionId: 'sess-5step',
    runtimeMode: 'api',
    dbPath,
    socketPath: sockPath,
    tracesDir,
    provider,
    maxSteps: 6,
    toolExecutor: {
      async executeCall(batch, tc) {
        const rec = {
          id: `tool:sess-5step:${calls}:1`,
          assistantId: batch.assistantId,
          callId: tc.callId,
          tool: tc.tool,
          text: `done ${tc.tool}`,
          isError: false,
          meta: { tool: tc.tool, outcome: 'done' as const, exitCode: 0 },
        };
        if (tc.tool === 'post_issue') {
          return {
            record: rec,
            outboundInbox: [{
              targetActorId: 'root',
              senderId: 'worker1',
              kind: 'message',
              refId: 'I999',
              readUrgency: 'now',
              payload: { issueId: 'I999', text: 'reported I999 on step 5' },
            }],
            endTurn: true,
          };
        }
        return { record: rec, outboundInbox: [], endTurn: false };
      },
    },
    env: {},
  });
  assert.equal(summary.status, 'completed');
  assert.equal(calls, 5);

  const listed = listTraceTurns(db.raw, { actorId: 'worker1' });
  assert.equal(listed.length, 5);
  assert.deepEqual(listed.map(row => row.requestCount), [1, 1, 1, 1, 1]);
  assert.ok(listed[0]!.issueIds.includes('I999'), 'step 5 outbound issueId I999 must appear on listedTurns[0]');
  const ov = traceOverview(db.raw, listed, false);
  assert.equal(ov.turnCount, 1);
  assert.equal(ov.requestCount, 5);

  // Also confirm exact sum of each step's single-request manifest equals traceOverview totals
  let trueChars = 0;
  let trueTokens = 0;
  for (const row of listed) {
    const full = await readTraceTurn(db.raw, tracesDir, row);
    assert.equal(full.manifest.requests.length, 1);
    const s = sumSizes(full.manifest.requests[0]!.sizes);
    trueChars += s.chars;
    trueTokens += s.tokens;
  }
  assert.equal(ov.totalChars, trueChars);
  assert.equal(ov.estimatedTokens, trueTokens);
  void client;
  void store;
});

it('strips <world-delta>, <world />, and <session-continuity-recovery> control tags from triggerPreview', async t => {
  const { store, db, tracesDir, cleanup } = createTestStore();
  t.after(cleanup);
  db.raw.exec("INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('root', 'root', 'Root', 'idle', 10)");
  const actor = store.actors.get('root')!;

  const cases = [
    '<world-delta workers="upsert">\n  <active_issues doing="1" />\n</world-delta>\n\n<ch:owner>real trigger text</ch:owner>',
    '<world />\n\n<ch:owner>real trigger text</ch:owner>',
    '<session-continuity-recovery>\nPrevious CLI session could not be resumed.\n</session-continuity-recovery>\n\n<world>old world</world>\n\n<ch:owner>real trigger text</ch:owner>',
    '<world />\n<ch:owner>real trigger text</ch:owner>\n<world>trailing world</world>',
  ];
  for (let i = 0; i < cases.length; i += 1) {
    const trace = new TurnTrace(actor, tracesDir, [inbox('real trigger text', i + 1)]);
    trace.cli(cases[i]!, 'cli-mock', 'resume');
    const msg: BoundaryMessageInput = { id: `msg-prev-${i}`, role: 'assistant', kind: 'assistant', summary: 'ok' };
    await trace.attach(msg);
    const summary = msg.meta!.contextSummary as TraceSummary;
    assert.equal(summary.triggerPreview, '<ch:owner>real trigger text</ch:owner>', `case ${i}`);
  }
});

it('measures delivered neutralized &lt;embed blocks accurately and persists folded receipt tokenCount into view_entries', t => {
  const { store, db, tracesDir, cleanup } = createTestStore();
  t.after(cleanup);
  const noteBody = 'N'.repeat(4_100);
  db.raw.exec(`INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('agent1', 'root', 'Master', 'idle', 10)`);
  const insertNote = db.raw.prepare(
    `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta)
     VALUES (?, 'agent1', 'system', 'note', ?, 10, '{}')`,
  );
  for (let i = 1; i <= 6; i++) insertNote.run('note' + i, noteBody);

  const peekedInbox: InboxRecord[] = Array.from({ length: 6 }, (_, i) => ({
    seq: i + 1,
    targetActorId: 'agent1',
    senderId: `worker-${i + 1}`,
    kind: 'message',
    payload: { text: `Report #${i + 1} referencing ![[note${i + 1}]] end` },
    createdAt: 100 + i,
    deliverAt: 100 + i,
    refId: null,
    readUrgency: 'soon',
    drainedAt: null,
    dedupKey: null,
  }));

  const actor = store.actors.get('agent1')!;
  const apiTrace = new TurnTrace(actor, tracesDir, peekedInbox);
  const hydrated = hydrateTurnContext({
    trace: apiTrace,
    store,
    actorId: 'agent1',
    peekedInbox,
    readTraceBodies: {},
    env: {},
  });

  // 1. Part 5 is folded to a short receipt by the 24,000-char budgetInboxBatch cap
  const foldedDelivered = String(hydrated.modelMessages[5]!.content);
  assert.match(foldedDelivered, /\[ctx show inbox:agent1:6\]/);
  assert.ok(foldedDelivered.length < 220, `expected short folded receipt, got ${foldedDelivered.length} chars`);
  assert.equal(hydrated.pendingInboxPersist[5]!.renderedEnvelope, foldedDelivered);
  assert.equal(
    hydrated.pendingInboxPersist[5]!.tokenCount,
    estimateTokens(foldedDelivered),
    'folded receipt pendingInboxPersist.tokenCount must reflect delivered receipt (~39 tok), not pre-fold ~1,040 tok',
  );
  assert.ok(hydrated.pendingInboxPersist[5]!.tokenCount < 60);
  assert.ok(hydrated.pendingInboxPersist[5]!.text.includes(noteBody), 'full expanded text remains preserved for ctx show');

  // Verify view_entries receives the exact folded receipt tokenCount
  const stepMessages: BoundaryMessageInput[] = [];
  const stepViewEntries: Array<{ entryId: string; entryKind: string; position: number; active: boolean; tokenCount?: number }> = [];
  appendPendingInboxStepEntries(hydrated.pendingInboxPersist, stepMessages, stepViewEntries, 1);
  assert.equal(stepViewEntries[5]!.tokenCount, estimateTokens(foldedDelivered));
  assert.equal(stepMessages[5]!.tokenCount, estimateTokens(foldedDelivered));

  // 2. TurnTrace.measureContext attributes neutralized &lt;embed bodies (parts 0-4) to `embed` instead of 0
  const req = apiTrace.api({
    model: 'mock',
    system: 'sys',
    tools: [],
    stream: false,
    messages: hydrated.modelMessages.map(m => ({ role: m.role, content: String(m.content) })),
  }, false);
  const totalJoinedLen = hydrated.modelMessages.map(m => String(m.content)).join('\n').length;
  assert.ok(req.sizes.embed.chars > 20_000, `expected >20k embed chars from 5 complete reports, got ${req.sizes.embed.chars}`);
  assert.ok(req.sizes.embed.estimatedTokens > 5_000);
  assert.equal(req.sizes.embed.chars + req.sizes.history.chars, totalJoinedLen);

  // 3. CLI collectHarnessTurnInboxBatch also updates folded receipt tokenCount and measures neutralized &lt;embed
  const cliTrace = new TurnTrace(actor, tracesDir, peekedInbox);
  const native = collectHarnessTurnInboxBatch({
    actor,
    peekedInbox,
    isDelegate: false,
    store,
    existingViewIds: new Set(),
    trace: cliTrace,
    readTraceBodies: {},
    env: {},
  });
  const nativeFolded = native.inboxPromptParts[5]!;
  assert.match(nativeFolded, /\[ctx show inbox:agent1:6\]/);
  assert.equal(native.pendingInboxPersist[5]!.tokenCount, estimateTokens(nativeFolded));
  assert.ok(native.pendingInboxPersist[5]!.tokenCount < 60);
  const cliPrompt = native.inboxPromptParts.join('\n\n');
  const cliReq = cliTrace.cli(cliPrompt, 'cli-mock', 'main');
  assert.ok(cliReq.sizes.embed.chars > 20_000);
  assert.equal(cliReq.sizes.embed.chars + cliReq.sizes.history.chars, cliPrompt.length);
});

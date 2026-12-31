import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { zstdDecompressSync } from 'node:zlib';
import { describe, it } from 'node:test';
import { KernelDb, putTrace } from '../../kernel/src/index.ts';
import { buildAgyContinuityHistory } from '../src/harness-turn-env.ts';
import { formatAgyInboxPromptItem } from '../src/harness-turn-helpers.ts';
import { PiAiModelProvider } from '../src/pi-core/provider.ts';
import { ProviderHttpError } from '../src/pi-core/classify.ts';
import { ToolExecutorBridge } from '../src/tools/executor-bridge.ts';
import {
  buildHandoffNoteBody,
  COMPACT_GOAL_MAX_TOKENS,
  createModelProvider,
  createToolBatch,
  EMBED_MAX_TOKENS,
  estimateTokens,
  EXPIRED_TOOL_PLACEHOLDER,
  expandEmbeds,
  finishToolCall,
  freezeSessionHead,
  FrozenSpecMismatchError,
  interruptToolBatch,
  planCompaction,
  restoreFrozenHead,
  sealOpenBatch,
  startToolCall,
  truncateMiddle,
  verifyFrozenHead,
  type CompactEntry,
  type EmbedResolver,
  type SealCallStartEvent,
  type SealStoreAdapter,
  type SealViewEntry,
  type ToolResultRecord,
} from '../src/index.ts';
import { hydrateTurnContext } from './helpers/mock-turn-context.ts';
import { formatHydratedUserEntryContent } from './helpers/mock-turn-context.ts';
import { ReadOnlyLocalStore } from '../src/store-ro.ts';

describe('pi-core invariant engines (freeze, calls, seal, compact, embed, provider)', () => {
  it('freeze.ts: freezes system + tools byte-exact and detects any drift on restore/verify', () => {
    const tools = [
      { name: 'bash', description: 'run bash', parameters: { type: 'object', properties: { cmd: { type: 'string' } } } },
      { name: 'post', description: 'post msg', parameters: { type: 'object', properties: { body: { type: 'string' } } } },
    ];
    const head = freezeSessionHead({
      sessionId: 's1',
      model: 'openai/gpt-5.4',
      system: 'System prompt v1',
      tools,
      toolChoice: 'auto',
    });

    const restored = restoreFrozenHead(head.spec, 'System prompt v1', head.toolsJson);
    assert.ok(restored);
    assert.equal(restored.spec.prefixHash, head.spec.prefixHash);

    // Byte drift in system prompt or tool order fails restore
    assert.equal(restoreFrozenHead(head.spec, 'System prompt v2', head.toolsJson), undefined);
    const reordered = JSON.stringify([tools[1], tools[0]]);
    assert.equal(restoreFrozenHead(head.spec, 'System prompt v1', reordered), undefined);

    // verifyFrozenHead throws FrozenSpecMismatchError naming changed fields
    const other = freezeSessionHead({
      sessionId: 's1',
      model: 'anthropic/claude-4',
      system: 'System prompt v1',
      tools,
      toolChoice: 'required',
    });
    assert.throws(
      () => verifyFrozenHead('agent1', head.spec, other.spec),
      (err: unknown) =>
        err instanceof FrozenSpecMismatchError &&
        err.changedFields.includes('model') &&
        err.changedFields.includes('toolChoice'),
    );
  });

  it('calls.ts: enforces unknown vs interrupted anti-replay semantics', () => {
    const batch = createToolBatch('a1');
    startToolCall(batch, { callId: 'c1', tool: 'bash', args: { cmd: 'rm -rf x' } }, 'tool1');
    startToolCall(batch, { callId: 'c2', tool: 'bash', args: { cmd: 'echo hi' } }, 'tool2');

    const okRec = finishToolCall(batch, 'c2', { text: 'hi', isError: false, exitCode: 0 });
    assert.equal(okRec.meta.outcome, 'ok');

    // Interrupt while c1 is still running -> outcome MUST be 'unknown' + interrupted=true
    interruptToolBatch(batch, 'user_abort');
    const intRec = finishToolCall(batch, 'c1', { text: '', isError: true });
    assert.equal(intRec.meta.outcome, 'unknown');
    assert.equal(intRec.meta.interrupted, true);
    assert.equal(intRec.isError, true);
  });

  it('seal.ts: seals half-written tool batch idempotently and reentrantly', () => {
    const view: SealViewEntry[] = [
      {
        entryId: 'a1',
        entryKind: 'assistant',
        active: true,
        toolCalls: [
          { callId: 'c1', tool: 'bash', args: {} }, // finished before crash, missing view entry -> kept
          { callId: 'c2', tool: 'bash', args: {} }, // started, no result -> unknown
          { callId: 'c3', tool: 'bash', args: {} }, // never started -> not_run
        ],
      },
    ];
    const startEvents: SealCallStartEvent[] = [
      { assistantId: 'a1', callId: 'c1', reservedName: 'tool1', tool: 'bash' },
      { assistantId: 'a1', callId: 'c2', reservedName: 'tool2', tool: 'bash' },
    ];
    const store = new Map<string, ToolResultRecord>([
      [
        'tool1',
        {
          id: 'tool1',
          assistantId: 'a1',
          callId: 'c1',
          tool: 'bash',
          text: 'already done',
          isError: false,
          meta: { assistantId: 'a1', callId: 'c1', tool: 'bash', outcome: 'ok' },
        },
      ],
    ]);

    const adapter: SealStoreAdapter = {
      getViewEntries: () => view,
      getCallStartEvents: () => startEvents,
      findBoundResult: (id) => store.get(id),
      writeToolResult: (rec) => {
        if (!store.has(rec.id)) store.set(rec.id, rec);
      },
      appendToolViewEntry: (assistantId, callId, resultId) => {
        if (!view.some((v) => v.entryKind === 'tool' && v.assistantId === assistantId && v.callId === callId)) {
          view.push({ entryId: resultId, entryKind: 'tool', active: true, assistantId, callId });
        }
      },
    };

    const report = sealOpenBatch(adapter);
    assert.ok(report);
    assert.deepEqual(report.kept, ['tool1']);
    assert.deepEqual(report.unknown, ['tool2']);
    assert.equal(report.notRun.length, 1);
    assert.equal(store.get('tool2')?.meta.outcome, 'unknown');
    assert.equal(store.get(report.notRun[0])?.meta.outcome, 'not_run');

    // Second run is a complete idempotent no-op
    assert.equal(sealOpenBatch(adapter), undefined);
    assert.equal(view.length, 4);
  });

  it('compact.ts: reserves goal first (<=6k), then Owner inputs, then agent reports in view order', () => {
    const bigGoal = 'G'.repeat((COMPACT_GOAL_MAX_TOKENS + 2000) * 4);
    const entries: CompactEntry[] = [
      { id: 'goal1', kind: 'message', from: 'parent', text: bigGoal, active: true, isGoal: true },
      { id: 'tool1', kind: 'tool', from: 'harness', text: 'huge tool output', active: true },
      { id: 'in1', kind: 'input', from: 'user', text: 'owner constraint A', active: true },
      { id: 'rep1', kind: 'message', from: 'agent2', text: 'worker report', active: true },
      { id: 'in2', kind: 'input', from: 'user', text: 'owner constraint B', active: true },
    ];

    const plan = planCompaction(entries, { selfActorId: 'agent1' });
    // Goal kept with middle truncation at 6k, both user inputs kept, agent report kept, tool1 dropped
    assert.equal(plan.kept[0].entryId, 'goal1');
    assert.equal(plan.kept[0].display?.mode, 'middle');
    assert.equal(plan.kept[0].display?.tokens, COMPACT_GOAL_MAX_TOKENS);
    assert.deepEqual(
      plan.kept.map((k) => k.entryId),
      ['goal1', 'in1', 'rep1', 'in2'],
    );
    assert.deepEqual(plan.dropped, ['tool1']);

    const cut = truncateMiddle('A'.repeat(2000), 100);
    assert.ok(Buffer.byteLength(cut, 'utf8') <= 400);
    const noteBody = buildHandoffNoteBody('Summary text', [{ id: 'in9', ref: 'input9' }]);
    assert.ok(noteBody.includes('![[input9]]'));
  });

  it('embed.ts: enforces 32k embed budget, breaks cycles, and silently replaces expired toolN', () => {
    const cycle = 'Cycle back to ![[noteA]]';
    // Fill the exact remaining token budget with the first line.
    const over32k = 'x'.repeat((EMBED_MAX_TOKENS - estimateTokens(cycle)) * 4) + '\nmore';
    const resolver: EmbedResolver = {
      resolve(id) {
        if (id === 'input1') return { id, kind: 'input', text: over32k };
        if (id === 'input2') return { id, kind: 'input', text: 'should be skipped after budget exhausted' };
        if (id === 'noteA') return { id, kind: 'note', text: cycle };
        if (id === 'tool77') return { id, kind: 'tool', text: EXPIRED_TOOL_PLACEHOLDER, expired: true };
        return undefined;
      },
    };

    const res = expandEmbeds('![[tool77]] ![[tool88]] ![[noteA]] ![[input1]] ![[input2]]', resolver);
    assert.equal(res.stats.expiredToolCount, 2);
    assert.equal(res.stats.deduplicatedCount, 1);
    assert.equal(res.stats.truncatedCount, 1);
    assert.equal(res.stats.skippedBudgetCount, 1);
    assert.ok((res.stats.totalExpandedTokens ?? 0) <= EMBED_MAX_TOKENS);
    assert.ok(res.stats.totalExpandedBytes <= EMBED_MAX_TOKENS * 4);
    assert.ok(res.text.includes(EXPIRED_TOOL_PLACEHOLDER));
    assert.ok(res.text.includes('<embed id="noteA" kind="note">\nCycle back to [noteA: already in your context]\n</embed>'));
    assert.ok(res.text.includes('<embed id="input1" kind="input">\n'));
    assert.match(res.text, /\[embed truncated at \d+ tokens; read more: ctx show input1#L\d+-L\d+\]\n<\/embed>/);
    assert.ok(res.text.includes('[input2: omitted, 32k embed budget reached; read with ctx show input2]'));
  });

  it('embed.ts: wraps normal and truncated embeds across all kinds, line slices, and nested notes in explicit <embed id kind> tags', () => {
    const longTool = Array.from({ length: 40 }, (_, i) => `tool-line-${i + 1} ${'z'.repeat(40)}`).join('\n');
    const items: Record<string, { id: string; kind: string; text: string }> = {
      'inbox:agent1:1': { id: 'inbox:agent1:1', kind: 'user', text: 'Owner requirement alpha' },
      input2: { id: 'input2', kind: 'input', text: 'line1\nline2\nline3\nline4' },
      note1: { id: 'note1', kind: 'note', text: 'Outer note before\n![[inbox:agent1:1]]\nOuter note after' },
      msg1: { id: 'msg1', kind: 'message', text: 'Worker summary citing ![[I3520]]' },
      tool9: { id: 'tool9', kind: 'tool', text: longTool },
      I3520: { id: 'I3520', kind: 'issue', text: 'Issue #I3520 details' },
    };
    const resolver: EmbedResolver = {
      resolve: (id) => items[id],
    };

    // Normal expansion across user, input (with line range), note (with nested embed), message (with nested issue), and issue
    const nested = expandEmbeds('Start ![[note1]] Mid ![[msg1]] Slice ![[input2#L2-L3]] Dup ![[I3520]]', resolver);
    assert.equal(nested.stats.expandedCount, 5);
    assert.equal(nested.stats.deduplicatedCount, 1);
    assert.ok(
      nested.text.includes(
        '<embed id="note1" kind="note">\nOuter note before\n<embed id="inbox:agent1:1" kind="user">\nOwner requirement alpha\n</embed>\nOuter note after\n</embed>',
      ),
    );
    assert.ok(
      nested.text.includes(
        '<embed id="msg1" kind="message">\nWorker summary citing <embed id="I3520" kind="issue">\nIssue #I3520 details\n</embed>\n</embed>',
      ),
    );
    assert.ok(nested.text.includes('<embed id="input2#L2-L3" kind="input">\nline2\nline3\n</embed>'));
    assert.ok(nested.text.includes('Dup [I3520: already in your context]'));

    // Truncated tool embed keeps truncation hint inside </embed>
    const trunc = expandEmbeds('Output:\n![[tool9]]', resolver, { maxTokens: 60 });
    assert.equal(trunc.stats.truncatedCount, 1);
    assert.ok(trunc.text.startsWith('Output:\n<embed id="tool9" kind="tool">\ntool-line-1 '));
    assert.match(trunc.text, /\[embed truncated at 60 tokens; read more: ctx show tool9#L\d+-L40\]\n<\/embed>$/);

    // XML attribute escaping on <embed id="..." kind="...">
    const specialResolver: EmbedResolver = {
      resolve(id: string) {
        if (id === 'spec-x') return { id, kind: 'note" & <tag>', text: 'Escaped payload' };
        return undefined;
      },
    };
    const escapedSingle = expandEmbeds('Ref: ![[spec-x]]', specialResolver);
    assert.equal(
      escapedSingle.text,
      'Ref: <embed id="spec-x" kind="note&quot; &amp; &lt;tag&gt;">\nEscaped payload\n</embed>',
    );
  });

  it('formatAgyInboxPromptItem, buildAgyContinuityHistory, and hydrateTurnContext surface readable original IDs', () => {
    const fixedTs = Date.UTC(2026, 11, 16, 6, 40, 0);
    // 1. formatAgyInboxPromptItem routes through unified source-based formatChannelEnvelope
    const userItem = formatAgyInboxPromptItem(
      { seq: 12, targetActorId: 'agent1', senderId: 'user', kind: 'input', refId: null, createdAt: fixedTs, payload: { text: 'Fix bug' } },
      'Fix bug',
    );
    assert.equal(userItem, '<ch:owner id="inbox:agent1:12" ts="12-16 06:40Z">\nFix bug\n</ch:owner>');

    const msgWithRef = formatAgyInboxPromptItem(
      { seq: 13, targetActorId: 'agent1', senderId: 'worker-2', kind: 'message', refId: 'note7', createdAt: fixedTs, payload: { text: 'Done' } },
      'Done',
    );
    assert.match(msgWithRef, /^<ch:worker id="inbox:agent1:13" from="worker-2" ts="12-16 06:40Z" ctx="[^"]+">\nDone\n<\/ch:worker>$/);

    const legacyPayloadId = formatAgyInboxPromptItem(
      { senderId: 'user', kind: 'note', refId: null, createdAt: fixedTs, payload: { msgId: 'note-legacy-9' } },
      'Legacy note body',
    );
    assert.equal(legacyPayloadId, '<ch:owner id="note-legacy-9" ts="12-16 06:40Z">\nLegacy note body\n</ch:owner>');

    const explicitId = formatAgyInboxPromptItem(
      { senderId: 'user', kind: 'input', refId: null, createdAt: fixedTs, payload: {} },
      'Explicit body',
      { messageId: 'in-99' },
    );
    assert.equal(explicitId, '<ch:owner id="in-99" ts="12-16 06:40Z">\nExplicit body\n</ch:owner>');

    const issuePrompt = formatAgyInboxPromptItem(
      { seq: 14, targetActorId: 'proj-1', senderId: 'user', kind: 'issue_say', refId: 'I3550', createdAt: fixedTs, payload: { issueId: 'I3550' } },
      'Check tests',
    );
    assert.equal(issuePrompt, '<ch:owner id="inbox:proj-1:14" ts="12-16 06:40Z" issue="I3550">\nCheck tests\n</ch:owner>');

    // 2. buildAgyContinuityHistory + hydrateTurnContext on a real SQLite ReadOnlyLocalStore
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-slice1a-'));
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });
    const kdb = new KernelDb(dbPath);
    try {
      const now = Date.now();
      kdb.raw.prepare(
        `INSERT INTO actors (id, kind, name, status, model, budget_cents, spent_cents, updated_at)
         VALUES ('actor-id-test', 'worker', 'IdTest', 'idle', 'mock/v1', 1000, 0, ?)`,
      ).run(now);

      const insMsg = kdb.raw.prepare(
        `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, trace_id, token_count, cost_cents, created_at, meta)
         VALUES (?, 'actor-id-test', 't1', ?, ?, ?, NULL, 10, 0, ?, ?)`,
      );
      const insView = kdb.raw.prepare(
        `INSERT INTO view_entries (actor_id, entry_id, entry_kind, position, active, token_count, trace_id, created_at, updated_at)
         VALUES ('actor-id-test', ?, ?, ?, 1, 10, NULL, ?, ?)`,
      );

      insMsg.run('kept-pre-1', 'system', 'note', 'Kept before compact', now - 600, JSON.stringify({ content: 'Kept before compact' }));
      insView.run('kept-pre-1', 'note', 1, now - 600, now - 600);

      // Post-watermark concurrent turn: created_at slightly EARLIER than cmp-1, but position AFTER cmp-1!
      insMsg.run('inbox:actor-id-test:99', 'user', 'user', 'Post-watermark concurrent turn', now - 510, JSON.stringify({ senderId: 'agent2' }));
      insView.run('inbox:actor-id-test:99', 'user', 3, now - 510, now - 510);

      insMsg.run('cmp-1', 'system', 'compact', 'Earlier handoff', now - 500, JSON.stringify({ content: 'Earlier handoff' }));
      insView.run('cmp-1', 'compact', 2, now - 500, now - 500);

      insMsg.run('inbox:actor-id-test:1', 'user', 'user', 'Initial owner request', now - 400, JSON.stringify({ senderId: 'user' }));
      insView.run('inbox:actor-id-test:1', 'user', 4, now - 400, now - 400);

      insMsg.run('msg:s1:a1', 'assistant', 'assistant', 'Working on it now', now - 300, JSON.stringify({}));
      insView.run('msg:s1:a1', 'assistant', 5, now - 300, now - 300);

      insMsg.run('note-42', 'system', 'note', 'Captured root cause', now - 200, JSON.stringify({ content: 'Captured root cause' }));
      insView.run('note-42', 'note', 6, now - 200, now - 200);

      insMsg.run('note-pinned-1', 'system', 'note', 'System pinned rule', now - 150, JSON.stringify({ content: 'System pinned rule', systemPin: true }));

      putTrace(kdb, tracesDir, 'tool15', 'trace-payload-15', { now, expiresAt: now + 60_000 });

      const ro = new ReadOnlyLocalStore({ dbPath, tracesDir });
      try {
        const history = buildAgyContinuityHistory(ro, 'actor-id-test', { compactBoundary: 'cmp-1' });
        assert.ok(history);
        assert.ok(
          history.includes('[user id=inbox:actor-id-test:99 from=agent2]\nPost-watermark concurrent turn'),
          'post-watermark entry (position > compactPos) must be recovered even when created_at < compactNote.created_at',
        );
        assert.equal(history.includes('kept-pre-1'), false, 'kept pre-compact entry (position < compactPos) must not duplicate into continuity history');
        assert.ok(history.includes('[user id=inbox:actor-id-test:1 from=user]\nInitial owner request'));
        assert.ok(history.includes('[assistant id=msg:s1:a1]\nWorking on it now'));
        assert.ok(history.includes('[note id=note-42]\nCaptured root cause'));
        assert.equal(history.includes('note-pinned-1'), false, 'systemPin notes must not duplicate into continuity history');
        assert.ok(
          history.indexOf('inbox:actor-id-test:99') < history.indexOf('inbox:actor-id-test:1'),
          'post-watermark entry must precede later turns in view order',
        );

        const hydrated = hydrateTurnContext({
          store: ro,
          actorId: 'actor-id-test',
          peekedInbox: [
            {
              seq: 2,
              targetActorId: 'actor-id-test',
              senderId: 'user',
              kind: 'input',
              refId: null,
              payload: { text: 'Inspect ![[tool15]] and ![[note-42]]' },
              readUrgency: 'now',
              deliverAt: now,
              dedupKey: null,
              drainedAt: null,
              createdAt: now,
            },
          ],
          readTraceBodies: {},
        });

        assert.equal(hydrated.modelMessages.length, 7);
        assert.match(hydrated.modelMessages[0]!.content, /^<sys kind="note" id="kept-pre-1" ts="\d{2}-\d{2} \d{2}:\d{2}Z">\nKept before compact\n<\/sys>$/);
        assert.match(hydrated.modelMessages[1]!.content, /^<recovery-notice reason="compact_handoff" boundary="cmp-1" ts="\d{2}-\d{2} \d{2}:\d{2}Z" \/>\n<compact-handoff>\nEarlier handoff\n<\/compact-handoff>$/);
        assert.match(hydrated.modelMessages[2]!.content, /^<sys kind="user" id="inbox:actor-id-test:99" ts="\d{2}-\d{2} \d{2}:\d{2}Z">\nPost-watermark concurrent turn\n<\/sys>$|^<ch:worker id="inbox:actor-id-test:99" from="agent2" ts="\d{2}-\d{2} \d{2}:\d{2}Z" ctx="[^"]+">\nPost-watermark concurrent turn\n<\/ch:worker>$/);
        assert.match(hydrated.modelMessages[3]!.content, /^<ch:owner id="inbox:actor-id-test:1" ts="\d{2}-\d{2} \d{2}:\d{2}Z">\nInitial owner request\n<\/ch:owner>$/);
        assert.deepEqual({ role: hydrated.modelMessages[4]!.role, content: hydrated.modelMessages[4]!.content }, { role: 'assistant', content: 'Working on it now' });
        assert.match(hydrated.modelMessages[5]!.content, /^<sys kind="note" id="note-42" ts="\d{2}-\d{2} \d{2}:\d{2}Z">\nCaptured root cause\n<\/sys>$/);
        assert.match(
          hydrated.modelMessages[6]!.content,
          /^<ch:owner id="inbox:actor-id-test:2" ts="\d{2}-\d{2} \d{2}:\d{2}Z">\nInspect <embed id="tool15" kind="tool">\ntrace-payload-15\n<\/embed> and \[note-42: already in your context\]\n<\/ch:owner>$/,
        );
        // Persisted inbox summary stays clean (not double-prefixed) so subsequent view hydration stays byte-identical
        assert.equal(
          hydrated.pendingInboxPersist[0]?.text,
          'Inspect <embed id="tool15" kind="tool">\ntrace-payload-15\n</embed> and [note-42: already in your context]',
        );
        const alreadyWrapped = '<ch:owner id="inbox:actor-id-test:1" ts="12-16 06:40Z">\nInitial owner request\n</ch:owner>';
        assert.equal(
          formatHydratedUserEntryContent('inbox:actor-id-test:1', 'user', alreadyWrapped, 'user'),
          alreadyWrapped,
          'formatHydratedUserEntryContent must be idempotent',
        );
      } finally {
        ro.close();
      }
    } finally {
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('provider.ts: constructs OpenAI/Anthropic/Gemini/Custom (and openai-compatible alias)/Mock providers', async () => {
    const openai = createModelProvider({ kind: 'openai', apiKey: 'sk-test' });
    const anthropic = createModelProvider({ kind: 'anthropic', apiKey: 'sk-' + 'ant-test' });
    const gemini = createModelProvider({ kind: 'gemini', apiKey: 'AI' + 'za-test' });
    const custom = createModelProvider({
      kind: 'custom',
      apiKey: 'gw-test',
      baseUrl: 'http://127.0.0.1:9999/v1',
    });
    const compatAlias = createModelProvider({
      kind: 'openai-compatible',
      apiKey: 'gw-test-2',
      baseUrl: 'http://127.0.0.1:9998/v1',
    });
    const mock = createModelProvider({
      kind: 'mock',
      steps: [{ text: 'hello from mock', costCents: 7 }],
    });

    assert.equal(openai.kind, 'openai');
    assert.equal(anthropic.kind, 'anthropic');
    assert.equal(gemini.kind, 'gemini');
    assert.equal(custom.kind, 'custom');
    assert.equal(compatAlias.kind, 'custom');
    const out = await mock.generate({
      model: 'mock/v1',
      system: 'sys',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
    });
    assert.equal(out.text, 'hello from mock');
    assert.equal(out.usage.costCents, 7);
  });

  it('provider.ts: forwards provider env (HTTP/HTTPS_PROXY + NO_PROXY) to pi-ai apiMod.stream', async () => {
    let capturedOpts: Record<string, unknown> | undefined;
    const fakeEnv: NodeJS.ProcessEnv = {
      HTTP_PROXY: 'http://127.0.0.1:7890',
      HTTPS_PROXY: 'http://127.0.0.1:7890',
      NO_PROXY: '127.0.0.1,localhost,::1',
    };
    const fakePiAiRuntime = {
      normalizeContext: (ctx: Record<string, unknown>) => ctx,
      loadApi: async () => ({
        stream: (
          _model: Record<string, unknown>,
          _ctx: unknown,
          opts?: Record<string, unknown>,
        ) => {
          capturedOpts = opts;
          return {
            async *[Symbol.asyncIterator]() {
              yield { type: 'text_delta', delta: 'ok' };
            },
            async result() {
              return {
                content: [{ type: 'text', text: 'ok' }],
                stopReason: 'stop',
                usage: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0 },
              };
            },
          };
        },
      }),
    };
    const provider = createModelProvider({
      kind: 'openai',
      apiKey: 'sk-proxy-test',
      env: fakeEnv,
      retry: false,
      piAiRuntime: fakePiAiRuntime,
    });
    const res = await provider.generate({
      model: 'gpt-5',
      system: 'sys',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
    });
    assert.equal(res.text, 'ok');
    assert.equal(capturedOpts?.env, fakeEnv);
  });

  it('ToolExecutorBridge redacts secrets in tool output and thrown errors before CAS trace persistence and enforces 0700/0600 permissions', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-f02-bridge-'));
    const tracesDir = path.join(tmpDir, 'traces');
    const wtDir = path.join(tmpDir, 'wt');
    fs.mkdirSync(wtDir, { recursive: true });
    fs.mkdirSync(tracesDir, { recursive: true, mode: 0o755 });
    if (process.platform !== 'win32') {
      fs.chmodSync(tracesDir, 0o755);
    }

    try {
      const rawOutput = [
        'OPENROUTER=sk-or-v1-' + '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
        'TRACE_BODY="{\\"apiKey\\":\\"bridge-cas-secret-7777\\",\\"passphrase\\":\\"lan-bridge-pass-8888\\"}"',
        'AUTH_HDR="Authorization: Basic dXNlcjpzZWNyZXRfcGFzc3dvcmQ="',
        'HOOK=https://open.feishu.cn/' + 'open-apis/bot/v2/hook/abcdef0123456789fedcba98',
        'padding='.concat('x'.repeat(256)),
      ].join('\n');

      let throwSecretError = false;
      const bridge = new ToolExecutorBridge({
        tracesDir,
        alwaysSpillToCas: true,
        maxInlineBytes: 128,
        initialToolSeq: 1,
        runtime: {
          worktreeRoot: wtDir,
          writeScope: ['.'],
          actorId: 'agent1',
          actorKind: 'root',
          useWorkerCapabilityProxy: false,
          isClosed: () => {
            if (throwSecretError) {
              throw new Error('upstream boom sk_live_' + '51NabcDEF0123456789xyzABC and ?key=secret_query_key_123456');
            }
            return false;
          },
          sandbox: {
            kind: 'local',
            async exec() {
              return {
                stdout: rawOutput,
                stderr: '',
                exitCode: 0,
                timedOut: false,
                backgrounded: false,
              };
            },
          } as never,
        },
      });

      const batch = createToolBatch('batch-f02');
      const outcome = await bridge.executeCall(batch, {
        callId: 'call-1',
        tool: 'bash',
        args: { command: 'env' },
      });
      assert.ok(outcome.trace, 'expected tool output to spill to CAS trace');
      const blobPath = path.join(tracesDir, outcome.trace.sha256.slice(0, 2), `${outcome.trace.sha256}.zst`);
      const diskText = zstdDecompressSync(fs.readFileSync(blobPath)).toString('utf8');

      for (const secretFragment of [
        'sk-or-v1-' + '0123456789abcdef',
        'bridge-cas-secret-7777',
        'lan-bridge-pass-8888',
        'dXNlcjpzZWNyZXRfcGFzc3dvcmQ=',
        'abcdef0123456789fedcba98',
      ]) {
        assert.equal(diskText.includes(secretFragment), false, `CAS trace blob leaked ${secretFragment}`);
        assert.equal(outcome.record.text.includes(secretFragment), false, `inline record text leaked ${secretFragment}`);
      }
      assert.ok(diskText.includes('[REDACTED]'));
      assert.equal(outcome.trace.bytes, Buffer.byteLength(diskText, 'utf8'));

      if (process.platform !== 'win32') {
        assert.equal(fs.statSync(tracesDir).mode & 0o777, 0o700);
        assert.equal(fs.statSync(path.dirname(blobPath)).mode & 0o777, 0o700);
        assert.equal(fs.statSync(blobPath).mode & 0o777, 0o600);
      }

      // Thrown error messages from tool execution are also redacted before finishToolCall
      throwSecretError = true;
      const errOutcome = await bridge.executeCall(batch, {
        callId: 'call-2',
        tool: 'bash',
        args: { command: 'fail' },
      });
      assert.equal(errOutcome.record.isError, true);
      assert.equal(errOutcome.record.text.includes('sk_live_' + '51NabcDEF0123456789xyzABC'), false);
      assert.equal(errOutcome.record.text.includes('secret_query_key_123456'), false);
      assert.ok(errOutcome.record.text.includes('[REDACTED]'));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('PiAiModelProvider blocks SSRF literals & DNS rebinding on custom baseUrl, pins fetch with 5s TTL cache and redirect=error, and retains DNS preflight on loopback proxies', async () => {
    let streamCalls = 0;
    let lastStreamFetch: typeof fetch | undefined;
    const makeRuntime = (onStream?: (opts?: Record<string, unknown>) => void) => ({
      normalizeContext: (ctx: Record<string, unknown>) => ctx,
      loadApi: async () => ({
        stream: (_model: Record<string, unknown>, _ctx: unknown, opts?: Record<string, unknown>) => {
          streamCalls += 1;
          lastStreamFetch = opts?.fetch as typeof fetch | undefined;
          onStream?.(opts);
          return {
            async *[Symbol.asyncIterator]() {
              yield { type: 'text_delta', delta: 'ok' };
            },
            async result() {
              return {
                content: [{ type: 'text', text: 'ok' }],
                stopReason: 'stop',
                usage: { input: 5, output: 2, cacheRead: 0, cacheWrite: 0 },
              };
            },
          };
        },
      }),
    });

    const sampleReq = {
      model: 'qwen2.5-coder:32b',
      system: 'sys',
      messages: [{ role: 'user' as const, content: 'ping' }],
      tools: [],
    };

    // 1. Static blocked metadata / wildcard literal hosts fail BEFORE apiMod.stream
    for (const blockedBaseUrl of [
      'http://169.254.169.254/v1',
      'http://metadata.google.internal/v1',
      'http://100.100.100.200/v1',
      'https://[fd00:ec2::254]/v1',
      'http://0.0.0.0:8000/v1',
    ]) {
      const blockedProvider = new PiAiModelProvider({
        kind: 'custom',
        api: 'openai-completions',
        apiKey: 'sk-custom',
        baseUrl: blockedBaseUrl,
        retry: false,
        piAiRuntime: makeRuntime(),
      });
      await assert.rejects(
        () => blockedProvider.generate(sampleReq),
        (err: unknown) => err instanceof ProviderHttpError && err.status === 400 && /SSRF protection blocked/.test(err.body),
        `expected SSRF block for ${blockedBaseUrl}`,
      );
    }
    assert.equal(streamCalls, 0, 'blocked SSRF baseUrl must never invoke apiMod.stream');

    // 2. DNS Rebinding SSRF + 5s TTL DNS pin cache + redirect: 'error' enforcement
    let fakeNow = 10_000;
    let lookupCalls = 0;
    let resolvedIp = '93.184.216.34';
    const capturedRedirects: Array<RequestRedirect | undefined> = [];
    const fakeBaseFetch: typeof fetch = async (_input, init) => {
      capturedRedirects.push(init?.redirect);
      return new Response('{}', { status: 200 });
    };

    const rebindingProvider = new PiAiModelProvider({
      kind: 'custom',
      api: 'openai-completions',
      apiKey: 'sk-custom',
      baseUrl: 'https://llm-rebind.example.test/v1',
      retry: false,
      env: {},
      nowImpl: () => fakeNow,
      lookupImpl: async () => {
        lookupCalls += 1;
        return [{ address: resolvedIp, family: 4 }];
      },
      fetchImpl: fakeBaseFetch,
      piAiRuntime: makeRuntime(),
    });

    // Turn 1 at t=10s: public IP passes, injects pinned fetch with redirect='error'
    let observedFetchOnTurn1: typeof fetch | undefined;
    const turn1Provider = new PiAiModelProvider({
      kind: 'custom',
      api: 'openai-completions',
      apiKey: 'sk-custom',
      baseUrl: 'https://llm-rebind.example.test/v1',
      retry: false,
      env: {},
      nowImpl: () => fakeNow,
      lookupImpl: async () => {
        lookupCalls += 1;
        return [{ address: resolvedIp, family: 4 }];
      },
      fetchImpl: fakeBaseFetch,
      piAiRuntime: makeRuntime((opts) => {
        observedFetchOnTurn1 = opts?.fetch as typeof fetch | undefined;
      }),
    });
    const r1 = await turn1Provider.generate(sampleReq);
    assert.equal(r1.text, 'ok');
    assert.equal(lookupCalls, 1);
    assert.equal(typeof observedFetchOnTurn1, 'function', 'custom baseUrl must receive wrapped SSRF-safe fetch');
    await observedFetchOnTurn1!('https://llm-rebind.example.test/v1/chat/completions', { method: 'POST' });
    assert.equal(capturedRedirects[0], 'error', 'custom endpoint fetch must default redirect to error');

    // Turn 2 at t=12s (within 5s TTL): reuses cached DNS pin without extra DNS lookup
    fakeNow = 12_000;
    resolvedIp = '169.254.169.254'; // even if upstream DNS flipped mid-TTL, cached pin holds previous validated IP
    const r2 = await turn1Provider.generate(sampleReq);
    assert.equal(r2.text, 'ok');
    assert.equal(lookupCalls, 1, 'DNS pin must be served from 5s TTL cache within window');

    // Turn 3 at t=16s (after 5s TTL expiry): re-resolves DNS, catches rebind to 169.254.169.254 and blocks!
    fakeNow = 16_000;
    const prevStreamCalls = streamCalls;
    await assert.rejects(
      () => turn1Provider.generate(sampleReq),
      (err: unknown) => err instanceof ProviderHttpError && err.status === 400 && /169\.254\.169\.254|SSRF/.test(err.body),
    );
    assert.equal(lookupCalls, 2, 'expired TTL must re-run checkResolvedDnsForSsrf');
    assert.equal(streamCalls, prevStreamCalls, 'DNS-rebound IMDS target must be blocked before apiMod.stream');
    void rebindingProvider;
    void lastStreamFetch;

    // 3. Loopback desktop proxy (127.0.0.1:7890) STILL runs local DNS SSRF preflight; remote proxy skips local DNS
    let proxyDnsCalls = 0;
    const loopbackProxyProvider = new PiAiModelProvider({
      kind: 'custom',
      api: 'openai-completions',
      apiKey: 'sk-proxy',
      baseUrl: 'https://imds-via-clash.example.test/v1',
      retry: false,
      env: { HTTPS_PROXY: 'http://127.0.0.1:7890' },
      lookupImpl: async () => {
        proxyDnsCalls += 1;
        return [{ address: '169.254.169.254', family: 4 }];
      },
      piAiRuntime: makeRuntime(),
    });
    await assert.rejects(
      () => loopbackProxyProvider.generate(sampleReq),
      (err: unknown) => err instanceof ProviderHttpError && err.status === 400 && /SSRF protection blocked/.test(err.body),
    );
    assert.equal(proxyDnsCalls, 1, 'loopback proxy must still run local DNS SSRF preflight');

    let remoteProxyDnsCalls = 0;
    const remoteProxyProvider = new PiAiModelProvider({
      kind: 'custom',
      api: 'openai-completions',
      apiKey: 'sk-corp',
      baseUrl: 'https://internal-gateway.corp.example/v1',
      retry: false,
      env: { HTTPS_PROXY: 'http://proxy.corp.example:3128' },
      lookupImpl: async () => {
        remoteProxyDnsCalls += 1;
        throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' });
      },
      piAiRuntime: makeRuntime(),
    });
    const corpRes = await remoteProxyProvider.generate(sampleReq);
    assert.equal(corpRes.text, 'ok');
    assert.equal(remoteProxyDnsCalls, 0, 'remote enterprise proxy skips local DNS lookup');
  });
});

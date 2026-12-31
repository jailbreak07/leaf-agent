import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it, type TestContext } from 'node:test';
import { makeBoundaryClient } from './helpers/contracts.ts';
import { KernelClient, KernelServer, openKernelDb } from '../../kernel/src/index.ts';
import {
  ApiReplyStreamProjector,
  hasObservedApiSessionToolCall,
  parseStreamingPostToolJson,
  StreamingPostToolJsonParser,
} from './helpers/mock-reply-stream.ts';
import { runFixtureTurn } from './helpers/mock-turn.ts';
import {
  BoundaryClient,
  classifyError,
  KeyPoolExhaustedError,
  KeyPoolModelProvider,
  LiveEventPublisher,
  type ModelProvider,
  ProviderHttpError,
  ProviderKeyPool,
} from '../src/index.ts';

describe('API reply streaming, mid-stream stop receipt, auth slot recovery & 5xx classification', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-api-stream-stop-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  async function startIsolatedKernel() {
    const dbPath = path.join(tmpDir, `state-${Math.random().toString(36).slice(2, 8)}.db`);
    const sockPath = path.join(tmpDir, `k-${Math.random().toString(36).slice(2, 8)}.sock`);
    const tracesDir = path.join(tmpDir, `traces-${Math.random().toString(36).slice(2, 8)}`);
    fs.mkdirSync(tracesDir, { recursive: true });
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, tracesDir, groupCommitMs: 2 });
    await server.start();
    const admin = new BoundaryClient(sockPath);
    await admin.connect();
    await admin.upsertActor({
      id: 'root',
      kind: 'root',
      name: 'Master',
      status: 'idle',
      model: 'api:custom/test-model',
      workDir: tmpDir,
      budgetCents: 10_000,
    });
    return {
      db,
      dbPath,
      sockPath,
      tracesDir,
      admin,
      async close() {
        await admin.close().catch(() => {});
        await server.close();
        db.close();
      },
    };
  }

  it('parseStreamingPostToolJson decodes partial escapes and surrogate pairs cleanly across chunk boundaries', () => {
    assert.deepEqual(parseStreamingPostToolJson('{"to":"user","body":"hello\\').fields, {
      to: 'user',
      body: 'hello',
    });
    assert.deepEqual(parseStreamingPostToolJson('{"to":"user","body":"hello\\nworld\\u4e2').fields, {
      to: 'user',
      body: 'hello\nworld',
    });
    assert.deepEqual(parseStreamingPostToolJson('{"to":"user","body":"hello\\nworld\\u4e2d"}').fields, {
      to: 'user',
      body: 'hello\nworld中',
    });
    // Split UTF-16 surrogate pair `\uD83D\uDE80` (🚀) mid-pair holds back lone high surrogate
    assert.equal(parseStreamingPostToolJson('{"to":"user","body":"go \\uD83D\\uDE').fields.body, 'go ');
    assert.equal(parseStreamingPostToolJson('{"to":"user","body":"go \\uD83D\\uDE80!"}').fields.body, 'go 🚀!');
  });

  it('StreamingPostToolJsonParser matches one-shot decode across 1-char chunks and scales linearly on large payloads', () => {
    const sample = JSON.stringify({
      to: 'user',
      refId: null,
      meta: { nested: [1, true, 'quoted "inner"'] },
      body: 'line1\nline2\\slash "quote" 中文 🚀 end',
    });
    const inc = new StreamingPostToolJsonParser();
    for (let i = 0; i < sample.length; i += 1) {
      inc.push(sample[i]!);
      const snap = inc.snapshot();
      const ref = parseStreamingPostToolJson(sample.slice(0, i + 1));
      assert.deepEqual(snap.fields, ref.fields, `fields mismatch at offset ${i}`);
      assert.deepEqual([...snap.completedFields].sort(), [...ref.completedFields].sort());
      assert.equal(snap.objectComplete, ref.objectComplete);
    }
    assert.equal(inc.snapshot().fields.body, 'line1\nline2\\slash "quote" 中文 🚀 end');
    assert.equal(inc.snapshot().fields.refId, null);
    assert.equal(inc.snapshot().objectComplete, true);

    // 100KB payload fed in 16-byte chunks should complete in well under 100ms (O(N), not O(N^2))
    const largeBody = 'a'.repeat(100_000);
    const largeJson = `{"to":"user","body":"${largeBody}"}`;
    const t0 = performance.now();
    const fast = new StreamingPostToolJsonParser();
    for (let i = 0; i < largeJson.length; i += 16) {
      fast.push(largeJson.slice(i, i + 16));
    }
    const elapsedMs = performance.now() - t0;
    assert.equal(fast.snapshot().fields.body?.length, 100_000);
    assert.equal(fast.snapshot().objectComplete, true);
    assert.ok(elapsedMs < 200, `expected linear O(N) incremental parse (<200ms), got ${elapsedMs.toFixed(1)}ms`);
  });

  it('LiveEventPublisher flushes the first token on the leading edge (microtask) and coalesces rapid follow-up deltas', async () => {
    const published: Array<{ kind: string; text?: string; ts: number }> = [];
    const fakeClient = makeBoundaryClient({
      publishLive(ev) {
        published.push(ev);
      },
    });
    const pub = new LiveEventPublisher(fakeClient, 'root', 'turn-lead-1', 25, null);
    pub.emitDelta('token', 'Hello');
    // Leading-edge flush fires on microtask (0ms delay), without waiting for the 25ms coalesce window.
    await Promise.resolve();
    assert.equal(published.length, 1);
    assert.equal(published[0]?.text, 'Hello');

    // Subsequent rapid deltas within the 25ms window coalesce into a single trailing frame.
    pub.emitDelta('token', ' ');
    pub.emitDelta('token', 'world');
    await Promise.resolve();
    assert.equal(published.length, 1);

    await new Promise((r) => setTimeout(r, 40));
    assert.equal(published.length, 2);
    assert.equal(published[1]?.text, ' world');
    pub.close();
  });

  it('streams real-time reply tokens for both custom plain-text SSE and post(to=user) tool_call_delta while isolating thoughts & internal worklog', async () => {
    const env = await startIsolatedKernel();
    try {
      const liveEvents: Array<{ kind: string; text?: string; meta?: Record<string, unknown> }> = [];
      const liveSub = new KernelClient(env.sockPath);
      await liveSub.connect();
      liveSub.onLive((ev) => {
        liveEvents.push(ev);
      });
      await liveSub.request({ op: 'live.subscribe' });

      // 1. Local loopback OpenAI-compatible SSE plain-text stream with inline <think> block on main chat
      await env.admin.postInbox({
        targetActorId: 'root',
        senderId: 'user',
        kind: 'user_message',
        readUrgency: 'now',
        payload: { text: '流式测试主对话' },
      });

      let midStreamReplyChunks: string[] = [];
      const customProvider: ModelProvider = {
        kind: 'custom',
        localFree: true,
        async generate(req) {
          for (const chunk of ['<think>内部', '思考草稿</think>', '[块1]', '[块2]', '[块3]']) {
            req.onEvent?.({ type: 'text_delta', text: chunk });
          }
          await new Promise((r) => setTimeout(r, 30));
          midStreamReplyChunks = liveEvents
            .filter((e) => e.kind === 'token' && e.meta?.channel === 'reply')
            .map((e) => e.text ?? '');
          req.onEvent?.({ type: 'text_delta', text: '[块4]' });
          return {
            text: '<think>内部思考草稿</think>[块1][块2][块3][块4]',
            toolCalls: [],
            stopReason: 'stop',
            usage: { inputTokens: 12, outputTokens: 16, costCents: 0 },
          };
        },
      };

      const res1 = await runFixtureTurn({
        dbPath: env.dbPath,
        tracesDir: env.tracesDir,
        socketPath: env.sockPath,
        actorId: 'root',
        sessionId: 's-custom-main',
        runtimeMode: 'api',
        provider: customProvider,
      });
      assert.equal(res1.status, 'completed');
      assert.equal(midStreamReplyChunks.join(''), '[块1][块2][块3]', 'reply chunks must stream BEFORE generate() finishes');
      const allReply1 = liveEvents
        .filter((e) => e.kind === 'token' && e.meta?.channel === 'reply')
        .map((e) => e.text ?? '')
        .join('');
      assert.equal(allReply1, '[块1][块2][块3][块4]');
      assert.ok(!allReply1.includes('内部思考草稿'), 'inline <think> must never leak to reply stream');
      const allThinking1 = liveEvents
        .filter((e) => e.kind === 'thinking')
        .map((e) => e.text ?? '')
        .join('');
      assert.equal(allThinking1, '内部思考草稿');

      // 2. Hosted OpenAI provider streaming `post(to="user", issueId="I1")` tool_call_delta while keeping pre-tool narration internal
      liveEvents.length = 0;
      await env.admin.createIssue({ id: 'I1', title: 'Issue stream test', body: 'body', assigneeId: 'root' });
      await env.admin.postInbox({
        targetActorId: 'root',
        senderId: 'user',
        kind: 'issue_say',
        refId: 'I1',
        readUrgency: 'now',
        payload: { text: '工单流式提问', issueId: 'I1' },
      });

      let midIssueStream = '';
      let hostedCalls = 0;
      const hostedProvider: ModelProvider = {
        kind: 'openai',
        async generate(req) {
          hostedCalls += 1;
          if (hostedCalls > 1) {
            return { text: '', toolCalls: [], stopReason: 'stop', usage: { inputTokens: 5, outputTokens: 1, costCents: 0 } };
          }
          req.onEvent?.({ type: 'text_delta', text: 'Internal pre-tool plan that must stay worklog.' });
          // Non-user post (e.g. scheduled `when` or non-user recipient) must NOT emit reply tokens
          req.onEvent?.({
            type: 'tool_call_delta',
            callId: 'c-worker',
            tool: 'post',
            argsDelta: '{"to":"parent","body":"internal report"}',
          });
          for (const part of ['{"to":"user","issueId":"I1","body":"工单', '实时', '回复"}']) {
            req.onEvent?.({ type: 'tool_call_delta', callId: 'c-user', tool: 'post', argsDelta: part });
          }
          await new Promise((r) => setTimeout(r, 30));
          midIssueStream = liveEvents
            .filter((e) => e.kind === 'token' && e.meta?.channel === 'reply')
            .map((e) => e.text ?? '')
            .join('');
          return {
            text: 'Internal pre-tool plan that must stay worklog.',
            toolCalls: [
              { callId: 'c-user', tool: 'post', args: { to: 'user', issueId: 'I1', body: '工单实时回复', end: true } },
            ],
            stopReason: 'tool_calls',
            usage: { inputTokens: 15, outputTokens: 20, costCents: 0 },
          };
        },
      };

      const res2 = await runFixtureTurn({
        dbPath: env.dbPath,
        tracesDir: env.tracesDir,
        socketPath: env.sockPath,
        actorId: 'root',
        sessionId: 's-hosted-issue',
        runtimeMode: 'api',
        provider: hostedProvider,
      });
      assert.equal(res2.status, 'completed');
      assert.equal(midIssueStream, '工单实时回复');
      assert.ok(
        liveEvents
          .filter((e) => e.kind === 'token' && e.meta?.channel === 'worklog')
          .some((e) => (e.text ?? '').includes('Internal pre-tool plan')),
      );
      await liveSub.close().catch(() => {});
    } finally {
      await env.close();
    }
  });

  it('clicking Stop mid-stream or pre-token persists visible partial + 已停止回复 receipt to user on main chat and issue threads', async () => {
    const env = await startIsolatedKernel();
    try {
      // 1. Mid-stream scoped Stop (`cancelPending: { issueId: null }`) preserves streamed partial + `*（已停止回复）*`
      await env.admin.postInbox({
        targetActorId: 'root',
        senderId: 'user',
        kind: 'user_message',
        readUrgency: 'now',
        payload: { text: '请写一段长回答' },
      });
      const streamedGate = Promise.withResolvers<void>();
      const turn1 = runFixtureTurn({
        dbPath: env.dbPath,
        tracesDir: env.tracesDir,
        socketPath: env.sockPath,
        actorId: 'root',
        sessionId: 'stop-mid-stream',
        runtimeMode: 'api',
        provider: {
          kind: 'custom',
          localFree: true,
          async generate(req, signal) {
            req.onEvent?.({ type: 'text_delta', text: '[块1][块2]' });
            streamedGate.resolve();
            return new Promise<never>((_, reject) =>
              signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true }),
            );
          },
        },
      });
      await streamedGate.promise;
      const stopRes1 = await env.admin.request<{ interrupted: boolean }>({
        op: 'actor.interrupt',
        actorId: 'root',
        reason: 'owner_stop',
        cancelPending: { issueId: null },
      });
      assert.equal(stopRes1.interrupted, true);
      const summary1 = await turn1;
      assert.equal(summary1.status, 'interrupted');

      const userMainReplies = env.db.raw
        .prepare("SELECT kind, ref_id, json_extract(payload, '$.text') AS text FROM inbox WHERE target_actor_id = 'user' AND ref_id IS NULL ORDER BY seq ASC")
        .all() as Array<{ kind: string; ref_id: string | null; text: string }>;
      assert.equal(userMainReplies.length, 1);
      assert.equal(userMainReplies[0]?.text, '[块1][块2]\n\n*（已停止回复）*');

      // 2. Pre-token Stop on issue I9 (`0` reply tokens emitted yet) persists `*（已停止回复）*` so user bubble is never blank
      await env.admin.createIssue({ id: 'I9', title: 'Stop issue test', body: 'body', assigneeId: 'root' });
      await env.admin.postInbox({
        targetActorId: 'root',
        senderId: 'user',
        kind: 'issue_say',
        refId: 'I9',
        readUrgency: 'now',
        payload: { text: '工单内立即点停止', issueId: 'I9' },
      });
      const startedGate2 = Promise.withResolvers<void>();
      const turn2 = runFixtureTurn({
        dbPath: env.dbPath,
        tracesDir: env.tracesDir,
        socketPath: env.sockPath,
        actorId: 'root',
        sessionId: 'stop-issue-pretoken',
        runtimeMode: 'api',
        provider: {
          kind: 'openai',
          async generate(req, signal) {
            req.onEvent?.({ type: 'thinking_delta', text: '正在深入推理...' });
            startedGate2.resolve();
            return new Promise<never>((_, reject) =>
              signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true }),
            );
          },
        },
      });
      await startedGate2.promise;
      await env.admin.request({
        op: 'actor.interrupt',
        actorId: 'root',
        reason: 'owner_stop',
        cancelPending: { issueId: 'I9' },
      });
      await turn2;

      const userIssueReplies = env.db.raw
        .prepare("SELECT kind, ref_id, json_extract(payload, '$.text') AS text FROM inbox WHERE target_actor_id = 'user' AND ref_id = 'I9' ORDER BY seq ASC")
        .all() as Array<{ kind: string; ref_id: string | null; text: string }>;
      assert.equal(userIssueReplies.length, 1);
      assert.equal(userIssueReplies[0]?.kind, 'issue_say');
      assert.equal(userIssueReplies[0]?.text, '*（已停止回复）*');
    } finally {
      await env.close();
    }
  });

  it('keeps remote custom first-step text_delta in worklog before post, prevents draft inbox leaks on stop, and preserves clean-stop fallback', async () => {
    const env = await startIsolatedKernel();
    try {
      const liveEvents: Array<{ kind: string; text?: string; meta?: Record<string, unknown> }> = [];
      const liveSub = new KernelClient(env.sockPath);
      await liveSub.connect();
      liveSub.onLive((ev) => {
        liveEvents.push(ev);
      });
      await liveSub.request({ op: 'live.subscribe' });

      // 1. Remote custom (localFree=false & undefined): draft preamble A -> 60ms later post("confirmed B")
      for (const localFreeFlag of [false, undefined] as const) {
        liveEvents.length = 0;
        await env.admin.postInbox({
          targetActorId: 'root',
          senderId: 'user',
          kind: 'user_message',
          readUrgency: 'now',
          payload: { text: `远端兼容前缀测试-${String(localFreeFlag)}` },
        });
        let replyBeforePost = '';
        let worklogBeforePost = '';
        let replyDuringPost = '';
        let calls = 0;
        const remoteProvider: ModelProvider = {
          kind: 'custom',
          ...(localFreeFlag !== undefined ? { localFree: localFreeFlag } : {}),
          async generate(req) {
            calls += 1;
            if (calls > 1) {
              return { text: '', toolCalls: [], stopReason: 'stop', usage: { inputTokens: 4, outputTokens: 1, costCents: 0 } };
            }
            const waitForLiveText = async (channel: 'reply' | 'worklog', expected: string, timeoutMs = 2_000) => {
              const deadline = Date.now() + timeoutMs;
              while (Date.now() < deadline) {
                const text = liveEvents
                  .filter((e) => e.kind === 'token' && e.meta?.channel === channel)
                  .map((e) => e.text ?? '')
                  .join('');
                if (text === expected) return text;
                await new Promise((r) => setTimeout(r, 10));
              }
              return liveEvents
                .filter((e) => e.kind === 'token' && e.meta?.channel === channel)
                .map((e) => e.text ?? '')
                .join('');
            };
            req.onEvent?.({ type: 'text_delta', text: '内部草稿 A（待核实）' });
            worklogBeforePost = await waitForLiveText('worklog', '内部草稿 A（待核实）');
            await new Promise((r) => setTimeout(r, 20));
            replyBeforePost = liveEvents
              .filter((e) => e.kind === 'token' && e.meta?.channel === 'reply')
              .map((e) => e.text ?? '')
              .join('');
            for (const part of ['{"to":"user","kind":"message","body":"确认', '结论 B","end":true}']) {
              req.onEvent?.({ type: 'tool_call_delta', callId: 'c-post', tool: 'post', argsDelta: part });
            }
            replyDuringPost = await waitForLiveText('reply', '确认结论 B');
            return {
              text: '内部草稿 A（待核实）',
              toolCalls: [{ callId: 'c-post', tool: 'post', args: { to: 'user', kind: 'message', body: '确认结论 B', end: true } }],
              stopReason: 'tool_calls',
              usage: { inputTokens: 12, outputTokens: 16, costCents: 0 },
            };
          },
        };
        const res = await runFixtureTurn({
          dbPath: env.dbPath,
          tracesDir: env.tracesDir,
          socketPath: env.sockPath,
          actorId: 'root',
          sessionId: `remote-custom-preamble-${String(localFreeFlag)}`,
          runtimeMode: 'api',
          provider: remoteProvider,
        });
        assert.equal(res.status, 'completed');
        assert.equal(replyBeforePost, '', 'remote custom draft preamble must never stream to channel=reply before post');
        assert.equal(worklogBeforePost, '内部草稿 A（待核实）', 'remote custom draft preamble must stay on worklog');
        assert.equal(replyDuringPost, '确认结论 B', 'post(to=user) tool_call_delta must still stream live to reply');
        assert.equal(
          liveEvents.filter((e) => e.kind === 'status' && e.text === 'stream_reset').length,
          0,
          'no stream_reset flicker should occur when preamble stays on worklog',
        );
      }

      // 2. Remote custom mid-preamble owner_stop before any tool call -> user inbox gets ONLY stop receipt, never draft A
      liveEvents.length = 0;
      const beforeStopCount = (
        env.db.raw.prepare("SELECT COUNT(*) AS c FROM inbox WHERE target_actor_id = 'user'").get() as { c: number }
      ).c;
      await env.admin.postInbox({
        targetActorId: 'root',
        senderId: 'user',
        kind: 'user_message',
        readUrgency: 'now',
        payload: { text: '远端兼容前言中途停止' },
      });
      const draftSentGate = Promise.withResolvers<void>();
      const stopTurn = runFixtureTurn({
        dbPath: env.dbPath,
        tracesDir: env.tracesDir,
        socketPath: env.sockPath,
        actorId: 'root',
        sessionId: 'remote-custom-stop-preamble',
        runtimeMode: 'api',
        provider: {
          kind: 'custom',
          localFree: false,
          async generate(req, signal) {
            req.onEvent?.({ type: 'text_delta', text: '内部草稿 A（绝不能落入收件箱）' });
            await new Promise((r) => setTimeout(r, 25));
            draftSentGate.resolve();
            return new Promise<never>((_, reject) =>
              signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true }),
            );
          },
        },
      });
      await draftSentGate.promise;
      await env.admin.request({
        op: 'actor.interrupt',
        actorId: 'root',
        reason: 'owner_stop',
        cancelPending: { issueId: null },
      });
      assert.equal((await stopTurn).status, 'interrupted');
      const replyTokensDuringStop = liveEvents
        .filter((e) => e.kind === 'token' && e.meta?.channel === 'reply')
        .map((e) => e.text ?? '')
        .join('');
      assert.equal(replyTokensDuringStop, '');
      const stopRows = env.db.raw
        .prepare("SELECT kind, json_extract(payload, '$.text') AS text FROM inbox WHERE target_actor_id = 'user' ORDER BY seq ASC")
        .all() as Array<{ kind: string; text: string }>;
      assert.equal(stopRows.length, beforeStopCount + 1);
      assert.equal(stopRows.at(-1)?.text, '*（已停止回复）*', 'mid-preamble stop must not leak unposted draft into user inbox');

      // 3. The retired direct API loop does not publish a plain-text fallback.
      // It leaves a non-waking hint for the next explicit turn instead.
      liveEvents.length = 0;
      const beforeCleanFallbackCount = stopRows.length;
      await env.admin.postInbox({
        targetActorId: 'root',
        senderId: 'user',
        kind: 'user_message',
        readUrgency: 'now',
        payload: { text: '远端兼容零工具纯文本结束' },
      });
      const fallbackRes = await runFixtureTurn({
        dbPath: env.dbPath,
        tracesDir: env.tracesDir,
        socketPath: env.sockPath,
        actorId: 'root',
        sessionId: 'remote-custom-clean-fallback',
        runtimeMode: 'api',
        provider: {
          kind: 'custom',
          localFree: false,
          async generate(req) {
            req.onEvent?.({ type: 'text_delta', text: '零工具正常结束兜底回复' });
            await new Promise((r) => setTimeout(r, 25));
            return {
              text: '零工具正常结束兜底回复',
              toolCalls: [],
              stopReason: 'stop',
              usage: { inputTokens: 8, outputTokens: 10, costCents: 0 },
            };
          },
        },
      });
      assert.equal(fallbackRes.status, 'completed');
      assert.equal(
        liveEvents.filter((e) => e.kind === 'token' && e.meta?.channel === 'reply').length,
        0,
        'remote custom plain text stays in worklog during generation',
      );
      const afterCleanFallbackRows = env.db.raw
        .prepare("SELECT kind, json_extract(payload, '$.text') AS text FROM inbox WHERE target_actor_id = 'user' ORDER BY seq ASC")
        .all() as Array<{ kind: string; text: string }>;
      assert.equal(afterCleanFallbackRows.length, beforeCleanFallbackCount);
      assert.equal(afterCleanFallbackRows.at(-1)?.text, '*（已停止回复）*');
      const cleanHint = env.db.raw.prepare(
        "SELECT read_urgency urgency, payload ->> 'inboxSeqs' AS seqs FROM inbox WHERE target_actor_id='root' AND sender_id='system' AND kind='delivery_hint' ORDER BY seq DESC LIMIT 1",
      ).get() as { urgency?: string; seqs?: string } | undefined;
      assert.equal(cleanHint?.urgency, 'next');
      assert.equal(cleanHint?.seqs, '[7]');

      await liveSub.close().catch(() => {});
    } finally {
      await env.close();
    }
  });

  it('disables optimistic plain-text streaming on localFree sessions after observing a tool call for the current model, and re-enables on a different local model', async () => {
    const env = await startIsolatedKernel();
    try {
      const liveEvents: Array<{ kind: string; text?: string; meta?: Record<string, unknown> }> = [];
      const liveSub = new KernelClient(env.sockPath);
      await liveSub.connect();
      liveSub.onLive((ev) => {
        liveEvents.push(ev);
      });
      await liveSub.request({ op: 'live.subscribe' });

      // Turn 1 (localFree=true): model uses structured post tool -> proves current model supports tool calls
      await env.admin.postInbox({
        targetActorId: 'root',
        senderId: 'user',
        kind: 'user_message',
        readUrgency: 'now',
        payload: { text: '本地模型首轮调工具' },
      });
      let turn1Calls = 0;
      const turn1Res = await runFixtureTurn({
        dbPath: env.dbPath,
        tracesDir: env.tracesDir,
        socketPath: env.sockPath,
        actorId: 'root',
        sessionId: 'local-tool-gate-t1',
        runtimeMode: 'api',
        provider: {
          kind: 'custom',
          localFree: true,
          async generate(req) {
            turn1Calls += 1;
            if (turn1Calls > 1) {
              return { text: '', toolCalls: [], stopReason: 'stop', usage: { inputTokens: 4, outputTokens: 1, costCents: 0 } };
            }
            req.onEvent?.({
              type: 'tool_call_delta',
              callId: 'c-turn1',
              tool: 'post',
              argsDelta: '{"to":"user","kind":"message","body":"首轮工具回复","end":true}',
            });
            return {
              text: '',
              toolCalls: [{ callId: 'c-turn1', tool: 'post', args: { to: 'user', kind: 'message', body: '首轮工具回复', end: true } }],
              stopReason: 'tool_calls',
              usage: { inputTokens: 10, outputTokens: 12, costCents: 0 },
            };
          },
        },
      });
      assert.equal(turn1Res.status, 'completed');

      // Turn 2 (same actor & localFree model): preamble before post stays in worklog, post streams live, zero stream_reset
      liveEvents.length = 0;
      await env.admin.postInbox({
        targetActorId: 'root',
        senderId: 'user',
        kind: 'user_message',
        readUrgency: 'now',
        payload: { text: '本地模型次轮先写前言再 post' },
      });
      let turn2ReplyBeforePost = '';
      let turn2WorklogBeforePost = '';
      let turn2ReplyDuringPost = '';
      let turn2Calls = 0;
      const turn2Res = await runFixtureTurn({
        dbPath: env.dbPath,
        tracesDir: env.tracesDir,
        socketPath: env.sockPath,
        actorId: 'root',
        sessionId: 'local-tool-gate-t2',
        runtimeMode: 'api',
        provider: {
          kind: 'custom',
          localFree: true,
          async generate(req) {
            turn2Calls += 1;
            if (turn2Calls > 1) {
              return { text: '', toolCalls: [], stopReason: 'stop', usage: { inputTokens: 4, outputTokens: 1, costCents: 0 } };
            }
            req.onEvent?.({ type: 'text_delta', text: '本地次轮草稿 A' });
            await new Promise((r) => setTimeout(r, 35));
            turn2ReplyBeforePost = liveEvents
              .filter((e) => e.kind === 'token' && e.meta?.channel === 'reply')
              .map((e) => e.text ?? '')
              .join('');
            turn2WorklogBeforePost = liveEvents
              .filter((e) => e.kind === 'token' && e.meta?.channel === 'worklog')
              .map((e) => e.text ?? '')
              .join('');
            req.onEvent?.({
              type: 'tool_call_delta',
              callId: 'c-turn2',
              tool: 'post',
              argsDelta: '{"to":"user","kind":"message","body":"次轮定稿 B","end":true}',
            });
            await new Promise((r) => setTimeout(r, 25));
            turn2ReplyDuringPost = liveEvents
              .filter((e) => e.kind === 'token' && e.meta?.channel === 'reply')
              .map((e) => e.text ?? '')
              .join('');
            return {
              text: '本地次轮草稿 A',
              toolCalls: [{ callId: 'c-turn2', tool: 'post', args: { to: 'user', kind: 'message', body: '次轮定稿 B', end: true } }],
              stopReason: 'tool_calls',
              usage: { inputTokens: 12, outputTokens: 16, costCents: 0 },
            };
          },
        },
      });
      assert.equal(turn2Res.status, 'completed');
      assert.equal(turn2ReplyBeforePost, '', 'session with prior tool call must keep Turn 2 text_delta off reply stream');
      assert.equal(turn2WorklogBeforePost, '本地次轮草稿 A');
      assert.equal(turn2ReplyDuringPost, '次轮定稿 B');
      assert.equal(liveEvents.filter((e) => e.kind === 'status' && e.text === 'stream_reset').length, 0);

      // Turn 3 (same localFree model, mid-preamble owner_stop): draft A never enters user inbox
      const beforeTurn3StopCount = (
        env.db.raw.prepare("SELECT COUNT(*) AS c FROM inbox WHERE target_actor_id = 'user'").get() as { c: number }
      ).c;
      await env.admin.postInbox({
        targetActorId: 'root',
        senderId: 'user',
        kind: 'user_message',
        readUrgency: 'now',
        payload: { text: '本地模型次轮前言中途停止' },
      });
      const turn3Gate = Promise.withResolvers<void>();
      const turn3 = runFixtureTurn({
        dbPath: env.dbPath,
        tracesDir: env.tracesDir,
        socketPath: env.sockPath,
        actorId: 'root',
        sessionId: 'local-tool-gate-t3',
        runtimeMode: 'api',
        provider: {
          kind: 'custom',
          localFree: true,
          async generate(req, signal) {
            req.onEvent?.({ type: 'text_delta', text: '本地次轮未核实草稿' });
            await new Promise((r) => setTimeout(r, 25));
            turn3Gate.resolve();
            return new Promise<never>((_, reject) =>
              signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true }),
            );
          },
        },
      });
      await turn3Gate.promise;
      await env.admin.request({
        op: 'actor.interrupt',
        actorId: 'root',
        reason: 'owner_stop',
        cancelPending: { issueId: null },
      });
      assert.equal((await turn3).status, 'interrupted');
      const turn3UserRows = env.db.raw
        .prepare("SELECT json_extract(payload, '$.text') AS text FROM inbox WHERE target_actor_id = 'user' ORDER BY seq ASC")
        .all() as Array<{ text: string }>;
      assert.equal(turn3UserRows.length, beforeTurn3StopCount + 1);
      assert.equal(turn3UserRows.at(-1)?.text, '*（已停止回复）*');

      // Turn 4 (switch actor to a DIFFERENT localFree model with zero observed tool calls): live plain-text streaming works again
      liveEvents.length = 0;
      await env.admin.upsertActor({
        id: 'root',
        kind: 'root',
        name: 'Master',
        status: 'idle',
        model: 'api:custom/local-plain-only-model',
        workDir: tmpDir,
        budgetCents: 10_000,
      });
      await env.admin.postInbox({
        targetActorId: 'root',
        senderId: 'user',
        kind: 'user_message',
        readUrgency: 'now',
        payload: { text: '切到新的无工具本地模型' },
      });
      let switchedModelMidStream = '';
      const turn4Res = await runFixtureTurn({
        dbPath: env.dbPath,
        tracesDir: env.tracesDir,
        socketPath: env.sockPath,
        actorId: 'root',
        sessionId: 'local-tool-gate-switched',
        runtimeMode: 'api',
        provider: {
          kind: 'custom',
          localFree: true,
          async generate(req) {
            req.onEvent?.({ type: 'text_delta', text: '新本地模型实时流式' });
            await new Promise((r) => setTimeout(r, 30));
            switchedModelMidStream = liveEvents
              .filter((e) => e.kind === 'token' && e.meta?.channel === 'reply')
              .map((e) => e.text ?? '')
              .join('');
            return {
              text: '新本地模型实时流式',
              toolCalls: [],
              stopReason: 'stop',
              usage: { inputTokens: 8, outputTokens: 10, costCents: 0 },
            };
          },
        },
      });
      assert.equal(turn4Res.status, 'completed');
      assert.equal(switchedModelMidStream, '新本地模型实时流式');

      await liveSub.close().catch(() => {});
    } finally {
      await env.close();
    }
  });

  it('hasObservedApiSessionToolCall scopes detection to matching API model and onStreamReset re-evaluates plain-text gate', () => {
    assert.equal(
      hasObservedApiSessionToolCall(
        [
          { entryKind: 'assistant', meta: { runtimeMode: 'cli', model: 'qwen3:8b', toolCalls: [{ callId: '1', tool: 'bash' }] } },
          { entryKind: 'assistant', meta: { runtimeMode: 'api', model: 'other-model', toolCalls: [{ callId: '2', tool: 'post' }] } },
          { entryKind: 'assistant', meta: { runtimeMode: 'api', model: 'qwen3:8b', toolCalls: [] } },
        ],
        'qwen3:8b',
      ),
      false,
    );
    assert.equal(
      hasObservedApiSessionToolCall(
        [{ entryKind: 'assistant', meta: { runtimeMode: 'api', model: 'qwen3:8b', toolCalls: [{ callId: '3', tool: 'post' }] } }],
        'qwen3:8b',
      ),
      true,
    );

    const client = new BoundaryClient(path.join(tmpDir, 'unused-reset.sock'));
    const published: Array<{ kind: string; channel?: unknown; text?: string }> = [];
    client.publishLive = (event) => {
      published.push({ kind: event.kind, channel: event.meta?.channel, text: event.text });
    };
    let observedTool = false;
    const projector = new ApiReplyStreamProjector({
      live: new LiveEventPublisher(client, 'root', 'turn-reset', 0),
      actorId: 'root',
      actorKind: 'root',
      isHandshake: false,
      defaultReplyIssueId: null,
      canStreamPlainTextStep: () => !observedTool,
    });
    projector.resetForStep();
    observedTool = true;
    projector.onToolCallDelta('c1', 'read', '{"path":"a"}');
    projector.onStreamReset();
    published.length = 0;
    projector.onTextDelta('retry preamble draft');
    assert.equal(projector.getVisiblePartial(null), '');
    assert.deepEqual(published, [{ kind: 'token', channel: 'worklog', text: 'retry preamble draft' }]);
  });

  it('single 401 does not permanently brick API key slot — next turn after upstream recovery or settings.json save sends real probe and recovers to active', async () => {
    const keysPath = path.join(tmpDir, 'provider-keys.json');
    const settingsPath = path.join(tmpDir, 'settings.json');
    fs.writeFileSync(
      keysPath,
      JSON.stringify({ providers: { custom: { slots: [{ id: 'default', apiKey: 'sk-same-key-after-topup', baseUrl: 'http://127.0.0.1:19999/v1' }] } } }),
      'utf8',
    );
    fs.writeFileSync(settingsPath, JSON.stringify({ 'model.root': 'api:custom/qwen-plus' }), 'utf8');

    let clock = 1_000_000;
    let upstreamStatus = 401;
    let upstreamCalls = 0;

    const pool = new ProviderKeyPool({ provider: 'custom', configPath: keysPath, now: () => clock });
    const provider = new KeyPoolModelProvider({
      kind: 'custom',
      pool,
      createSlotProvider: (): ModelProvider => ({
        kind: 'custom',
        async generate() {
          upstreamCalls += 1;
          if (upstreamStatus !== 200) {
            throw new ProviderHttpError({ provider: 'custom', status: upstreamStatus, body: 'Unauthorized' });
          }
          return {
            text: '上游恢复成功',
            toolCalls: [],
            stopReason: 'stop',
            usage: { inputTokens: 8, outputTokens: 6, costCents: 0 },
          };
        },
      }),
    });

    // Turn 1: upstream returns 401 -> fails on attempt 1 with `disabled_auth` and `auth` classification (not retry storm)
    await assert.rejects(
      () => provider.generate({ model: 'qwen-plus', system: 'sys', messages: [{ role: 'user', content: 'hi' }], tools: [] }),
      (err: unknown) => {
        assert.ok(err instanceof KeyPoolExhaustedError);
        const c = classifyError(err, 'custom');
        assert.equal(c.kind, 'auth');
        assert.equal(c.status, 401);
        return true;
      },
    );
    assert.equal(upstreamCalls, 1);
    assert.equal(pool.snapshot().slots[0]?.state, 'disabled_auth');

    // Case A: Upstream still 401 on a fresh user turn -> probes once (not 0 requests), stays disabled_auth, preserves 401 auth error
    await assert.rejects(
      () => provider.generate({ model: 'qwen-plus', system: 'sys', messages: [{ role: 'user', content: 'retry while still 401' }], tools: [] }),
      (err: unknown) => {
        const c = classifyError(err, 'custom');
        assert.equal(c.kind, 'auth');
        assert.equal(c.status, 401);
        return true;
      },
    );
    assert.equal(upstreamCalls, 2);
    assert.equal(pool.snapshot().slots[0]?.state, 'disabled_auth');

    // Case B: Upstream recovers to 200 OK (e.g. balance recharged + model refresh succeeded, same API key string) -> Turn 3 probes and restores `active`
    upstreamStatus = 200;
    const recovered = await provider.generate({
      model: 'qwen-plus',
      system: 'sys',
      messages: [{ role: 'user', content: 'now working' }],
      tools: [],
    });
    assert.equal(recovered.text, '上游恢复成功');
    assert.equal(upstreamCalls, 3);
    assert.equal(pool.snapshot().slots[0]?.state, 'active');

    // Case C: Multi-slot pool where primary gets 401 and backup is active -> primary stays disabled_auth until settings.json is saved
    fs.writeFileSync(
      keysPath,
      JSON.stringify({
        providers: {
          custom: {
            slots: [
              { id: 'slot-1', apiKey: 'sk-slot-1-key-0001' },
              { id: 'slot-2', apiKey: 'sk-slot-2-key-0002' },
            ],
          },
        },
      }),
      'utf8',
    );
    const mtimeKeys = new Date(Date.now() + 5_000);
    fs.utimesSync(keysPath, mtimeKeys, mtimeKeys);
    clock += 6_000;
    pool.reloadIfChanged();
    assert.equal(pool.snapshot().slots.length, 2);

    pool.markFailure('slot-1', { kind: 'auth', retryable: false, status: 401, message: 'HTTP 401' });
    assert.equal(pool.snapshot().slots[0]?.state, 'disabled_auth');
    assert.equal(pool.selectSlot().id, 'slot-2', 'must fail over to healthy slot-2 without probing disabled slot-1');

    // User clicks Save in /settings (updates settings.json mtime without rewriting provider-keys.json)
    fs.writeFileSync(settingsPath, JSON.stringify({ 'model.root': 'api:custom/qwen-max' }), 'utf8');
    const mtimeSettings = new Date(Date.now() + 10_000);
    fs.utimesSync(settingsPath, mtimeSettings, mtimeSettings);
    clock += 6_000;
    assert.equal(pool.selectSlot().id, 'slot-1', 'saving settings.json must unfreeze disabled_auth slot-1');
    assert.equal(pool.snapshot().slots[0]?.state, 'active');
  });

  it('upstream HTTP 500 & mid-stream disconnect classify as transport/provider (never 429 throttle) and floor retryAfterMs to slot backoff', async () => {
    const env = await startIsolatedKernel();
    try {
      const pool = new ProviderKeyPool({
        provider: 'custom',
        transportCooldownMs: 10_000,
        slots: [{ id: 'default', apiKey: 'sk-500-test-key' }],
      });
      const provider = new KeyPoolModelProvider({
        kind: 'custom',
        pool,
        createSlotProvider: (): ModelProvider => ({
          kind: 'custom',
          async generate() {
            throw new ProviderHttpError({ provider: 'custom', status: 500, body: 'Internal Server Error' });
          },
        }),
      });

      await env.admin.postInbox({
        targetActorId: 'root',
        senderId: 'user',
        kind: 'user_message',
        readUrgency: 'now',
        payload: { text: '测试 500 重试分类' },
      });

      const failedTurn = await runFixtureTurn({
        dbPath: env.dbPath,
        tracesDir: env.tracesDir,
        socketPath: env.sockPath,
        actorId: 'root',
        sessionId: 's-500-backoff',
        runtimeMode: 'api',
        provider,
        retryMaxAttempts: 3,
        retryBackoffMs: [5_000, 15_000, 45_000],
      });

      assert.equal(failedTurn.status, 'failed');
      assert.equal(failedTurn.retryAttempt, 1);
      assert.ok(
        (failedTurn.retryAfterMs ?? 0) >= 9_000,
        `expected retryAfterMs floored to >=9000ms slot backoff, got ${failedTurn.retryAfterMs}`,
      );
      assert.match(failedTurn.reason ?? '', /upstream_http_500/);
      assert.doesNotMatch(failedTurn.reason ?? '', /:cooldown\(/);

      const attemptRow = env.db.raw
        .prepare("SELECT failure_reason FROM turn_attempts WHERE actor_id = 'root' ORDER BY started_at DESC LIMIT 1")
        .get() as { failure_reason: string | null } | undefined;
      assert.match(attemptRow?.failure_reason ?? '', /upstream_http_500/);
      assert.doesNotMatch(attemptRow?.failure_reason ?? '', /\b(?:429|rate_limit|quota|cooldown)\b/i);
    } finally {
      await env.close();
    }
  });
});

describe('API stop keeps streamed issue drafts isolated to their own topic', () => {
  async function startIsolatedKernel(t: TestContext) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-api-stop-isolation-'));
    const dbPath = path.join(tmpDir, 'state.db');
    const socketPath = path.join(tmpDir, 'kernel.sock');
    const tracesDir = path.join(tmpDir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath, tracesDir, groupCommitMs: 2 });
    await server.start();
    const admin = new BoundaryClient(socketPath);
    t.after(async () => {
      await admin.close().catch(() => {});
      await server.close();
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });
    await admin.connect();
    await admin.upsertActor({
      id: 'root',
      kind: 'root',
      name: 'Master',
      status: 'idle',
      model: 'api:custom/test-model',
      workDir: tmpDir,
      budgetCents: 10_000,
    });
    const runEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: tmpDir,
      TMPDIR: tmpDir,
      LEAF_STATE_DB: dbPath,
      LEAF_DATA_DIR: tmpDir,
      LEAF_TRACES_DIR: tracesDir,
      LEAF_KERNEL_SOCK: socketPath,
      LEAF_KERNEL_SOCKET: socketPath,
    };
    return { db, dbPath, socketPath, tracesDir, admin, runEnv };
  }

  function abortableProvider(
    argsDelta: string | readonly string[],
    started: { resolve: () => void },
  ): ModelProvider {
    return {
      kind: 'openai',
      async generate(req, signal) {
        for (const delta of typeof argsDelta === 'string' ? [argsDelta] : argsDelta) {
          req.onEvent?.({ type: 'tool_call_delta', callId: 'c-user', tool: 'post', argsDelta: delta });
        }
        started.resolve();
        return new Promise<never>((_, reject) => {
          const abort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
          if (signal?.aborted) abort();
          else signal?.addEventListener('abort', abort, { once: true });
        });
      },
    };
  }

  async function stopPost(
    env: Awaited<ReturnType<typeof startIsolatedKernel>>,
    issueId: string | null,
    argsDelta: string | readonly string[],
  ) {
    await env.admin.postInbox({
      targetActorId: 'root',
      senderId: 'user',
      kind: issueId ? 'issue_say' : 'user_message',
      refId: issueId,
      readUrgency: 'now',
      payload: { text: '停止当前回复', ...(issueId ? { issueId } : {}) },
    });
    const started = Promise.withResolvers<void>();
    const turn = runFixtureTurn({
      dbPath: env.dbPath,
      tracesDir: env.tracesDir,
      socketPath: env.socketPath,
      actorId: 'root',
      sessionId: `stop-${issueId ?? 'main'}`,
      runtimeMode: 'api',
      env: env.runEnv,
      provider: abortableProvider(argsDelta, started),
    });
    await started.promise;
    const stop = await env.admin.request<{ interrupted: boolean }>({
      op: 'actor.interrupt',
      actorId: 'root',
      reason: 'owner_stop',
      cancelPending: { issueId },
    });
    assert.equal(stop.interrupted, true);
    assert.equal((await turn).status, 'interrupted');
    return env.db.raw
      .prepare("SELECT kind, ref_id, json_extract(payload, '$.text') AS text FROM inbox WHERE target_actor_id = 'user' ORDER BY seq ASC")
      .all() as Array<{ kind: string; ref_id: string | null; text: string }>;
  }

  function assistantHistory(env: Awaited<ReturnType<typeof startIsolatedKernel>>) {
    return env.db.raw.prepare("SELECT summary FROM messages_meta WHERE role = 'assistant'").all().map((row) => row.summary);
  }

  it('drops a main-chat stop receipt when the unfinished post is explicitly issue-scoped, while preserving a matching issue stop', async (t) => {
    const env = await startIsolatedKernel(t);
    await env.admin.createIssue({ id: 'I9', title: 'Stop isolation test', body: 'body', assigneeId: 'root' });
    const mainRows = await stopPost(env, null, '{"to":"user","kind":"issue_say","issueId":"I9","body":"ONLY FOR I9"');
    assert.equal(mainRows.length, 0, 'an issue-targeted draft must not become a main-chat stop message');

    const issueRows = await stopPost(env, 'I9', ['{"to":"user","kind":"issue_say",', '"issueId":"I9","body":"ONLY FOR I9"']);
    assert.equal(issueRows.length, 1);
    assert.equal(issueRows[0]?.kind, 'issue_say');
    assert.equal(issueRows[0]?.ref_id, 'I9');
    assert.equal(issueRows[0]?.text, 'ONLY FOR I9\n\n*（已停止回复）*');
  });

  for (const [cut, deltas] of [
    ['before kind closes', '{"to":"user","body":"ONLY FOR I9","kind":"issue_say'],
    ['after the refId colon', '{"to":"user","body":"ONLY FOR I9","refId":'],
    ['before either routing field', ['{"body":"ONLY FOR I9",', '"to":"user"']],
    ['inside the issue ID', ['{"to":"user","body":"ONLY FOR I9",', '"kind":"issue_say","refId":"I9']],
    ['after a late issueId key', ['{"to":"user","kind":"message","body":"ONLY FOR I9"', ',"issueId": ']],
  ] as const) {
    it(`owner_stop ${cut} saves neither a main-chat receipt nor the draft in history`, async (t) => {
      const env = await startIsolatedKernel(t);
      const rows = await stopPost(env, null, deltas);
      assert.deepEqual(rows, []);
      assert.deepEqual(assistantHistory(env), []);
    });
  }

  it('an issue_say with a pending refId cannot inherit the issue being stopped', async (t) => {
    const env = await startIsolatedKernel(t);
    await env.admin.createIssue({ id: 'I9', title: 'Stop isolation test', body: 'body', assigneeId: 'root' });
    const rows = await stopPost(env, 'I9', ['{"to":"user","body":"OTHER ISSUE"', ',"kind":"issue_say","refId":']);
    assert.deepEqual(rows, []);
    assert.deepEqual(assistantHistory(env), []);
  });

  for (const [label, deltas] of [
    ['explicit message with partial body', ['{"to":"user","kind":"message","body":"主', '聊']],
    ['message confirmed after body', ['{"body":"主聊","to":"user","kind":"mes', 'sage"']],
    ['message before read is complete', ['{"to":"user","kind":"message","body":"主聊"', ',"re']],
    ['default message on object close', ['{"to":"user","body":"主聊","end":true', '}']],
  ] as const) {
    it(`owner_stop preserves a main-chat ${label}`, async (t) => {
      const env = await startIsolatedKernel(t);
      const rows = await stopPost(env, null, deltas);
      assert.equal(rows.length, 1);
      assert.equal(rows[0]?.kind, 'message');
      assert.equal(rows[0]?.ref_id, null);
      assert.equal(rows[0]?.text, '主聊\n\n*（已停止回复）*');
      assert.deepEqual(assistantHistory(env), ['主聊']);
    });
  }

  it('no prefix of a body-first post previews on main before its issue is known', () => {
    const client = new BoundaryClient(path.join(os.tmpdir(), 'unused.sock'));
    const published: Array<[unknown, string | undefined]> = [];
    client.publishLive = (event) => {
      published.push([event.meta?.issueId, event.text]);
    };
    const stream = new ApiReplyStreamProjector({
      live: new LiveEventPublisher(client, 'root', 'turn', 0),
      actorId: 'root',
      actorKind: 'root',
      isHandshake: false,
      defaultReplyIssueId: null,
      canStreamPlainTextStep: () => false,
    });
    for (const ch of '{"body":"ONLY FOR I9","to":"user","kind":"issue_say","refId":"I9') {
      stream.onToolCallDelta('post-1', 'post', ch);
      assert.equal(stream.getVisiblePartial(null), '');
      assert.equal(published.length, 0);
    }
    stream.onToolCallDelta('post-1', 'post', '"');
    stream.onToolCallDelta('post-1', 'post', '}');
    assert.deepEqual(published, [['I9', 'ONLY FOR I9']]);
    assert.equal(stream.getVisiblePartial('I9'), 'ONLY FOR I9');
  });
});

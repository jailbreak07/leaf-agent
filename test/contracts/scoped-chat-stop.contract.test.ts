import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { fetchJson } from '../../packages/gateway/test/helpers/http.ts';
import { startGatewayStack } from '../../packages/gateway/test/helpers/stack.ts';
import { KernelClient } from '../../packages/kernel/src/index.ts';
import { createSandboxDriver } from '../../packages/execd/src/index.ts';
import { runFixtureTurn } from '../../packages/runner/test/helpers/mock-turn.ts';
import { ToolExecutorBridge, type AgyCliProcessExecutor, type ModelProvider } from '../../packages/runner/src/index.ts';

describe('scoped chat stop on a shared actor', () => {
  for (const scenario of ['issues', 'stop main', 'keep main', 'deleted issue', 'harness', 'aborted response', 'after step', 'compact'] as const) {
    it(`reclaims only the unselected request (${scenario})`, { timeout: 15_000 }, async () => {
      const h = await startGatewayStack({ prefix: 'leaf-stop-' });
      const client = new KernelClient(h.socketPath);
      try {
        await client.connect();
        await client.request({
          op: 'actor.upsert',
          actor: {
            id: 'root', kind: 'root', name: 'root', model: 'mock/test-model',
            workDir: h.dir, budgetCents: 10_000, status: 'idle',
          },
        });
        const post = (route: string, body: unknown) => fetchJson(h.baseUrl + route, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
        });
        const createIssue = async (title: string) => {
          const res = await post('/api/issues', { title, assignee: 'root' });
          assert.equal(res.status, 201);
          return (res.body.issue as { id: string }).id;
        };
        const send = async (issueId: string | null, text: string) => {
          const res = await post(issueId ? `/api/issues/${issueId}/say` : '/api/say', { text });
          assert.equal(res.status, 200);
          return issueId ? (res.body.input as { seq: number }).seq : res.body.inboxSeq as number;
        };
        const keep = scenario === 'keep main' ? null : await createIssue('minutes');
        const stop = scenario === 'stop main' ? null : await createIssue('orders');
        const keepSeq = await send(keep, 'prepare minutes');
        const stopSeq = await send(stop, 'count orders');
        const base = { dbPath: h.dbPath, tracesDir: h.tracesDir, socketPath: h.socketPath, actorId: 'root' };
        await client.request({ op: 'live.subscribe' });
        const interrupted: unknown[] = [];
        client.onLive((ev) => {
          if (ev.actorId === 'root' && ev.kind === 'status' && ev.text === 'interrupted') interrupted.push(ev.meta?.issueId);
        });
        const started = Promise.withResolvers<void>();
        const waitForAbort = async (signal?: AbortSignal) => {
          assert.ok(signal);
          started.resolve();
          if (!signal.aborted) await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
        };
        const agyCliExecutor: AgyCliProcessExecutor = async (req) => {
          await waitForAbort(req.signal);
          return { exitCode: null, signal: 'SIGTERM', timedOut: false, aborted: true, stderr: '', durationMs: 12 };
        };
        const checkFollowUp = scenario === 'stop main' || scenario === 'after step' || scenario === 'compact';
        let calls = 0;
        const provider: ModelProvider = {
          kind: 'openai',
          async generate(req, signal) {
            if (scenario === 'after step' && ++calls === 1) {
              return {
                text: 'minutes in progress', toolCalls: [{ callId: 'first', tool: 'echo', args: { msg: 'ok' } }],
                stopReason: 'tool_calls', usage: { inputTokens: 2, outputTokens: 1, costCents: 1 },
              };
            }
            if (checkFollowUp) req.onEvent!({ type: 'text_delta', text: 'partial order count' });
            await waitForAbort(signal);
            if (scenario === 'aborted response') {
              return { text: '', toolCalls: [], stopReason: 'aborted', usage: { inputTokens: 1, outputTokens: 0, costCents: 1 } };
            }
            throw Object.assign(new Error('aborted'), { name: 'AbortError' });
          },
        };
        const running = runFixtureTurn({
          ...base, sessionId: 'shared',
          ...(scenario === 'harness'
            ? { runtimeMode: 'agy-cli' as const, agyCliExecutor }
            : { runtimeMode: 'api' as const, provider }),
        });
        await Promise.race([started.promise, running.then((s) => assert.fail(JSON.stringify(s)))]);
        const interrupt = (issueId: string | null) => post('/api/agents/root/interrupt', { text: 'owner_stop', issueId });
        if (scenario === 'deleted issue') {
          const deleted = await fetchJson(h.baseUrl + '/api/inbox/' + stopSeq + '?confirm=true', { method: 'DELETE' });
          assert.equal(deleted.status, 200, deleted.raw);
          const unrelated = await interrupt(null);
          assert.deepEqual(unrelated.body.data, { interrupted: false, reason: 'no_active_turn' });
        }
        const result = await interrupt(stop);
        assert.equal(result.status, 200);
        assert.equal((result.body.data as { interrupted: boolean }).interrupted, true);
        const summary = await running;
        assert.equal(summary.status, 'interrupted');
        assert.deepEqual(summary.drainedInboxSeqs, [stopSeq]);
        assert.equal(summary.retryAfterMs, undefined);
        if (scenario === 'aborted response') {
          assert.equal(h.db.raw.prepare("SELECT spent_cents FROM actors WHERE id = 'root'").get()?.spent_cents, 1);
        }
        const delivery = h.db.raw.prepare('SELECT status, failure_reason FROM turn_attempt_inbox WHERE inbox_seq = ?');
        if (scenario === 'deleted issue') assert.equal(delivery.get(stopSeq), undefined);
        else assert.equal(delivery.get(stopSeq)?.failure_reason, 'owner_stop');
        assert.equal(delivery.get(keepSeq)?.status, 'released');
        assert.equal(delivery.get(keepSeq)?.failure_reason, null);
        const pending = h.db.raw.prepare("SELECT seq FROM inbox WHERE target_actor_id = 'root' AND drained_at IS NULL");
        assert.deepEqual(pending.all().map((r) => r.seq), [keepSeq]);

        const resumedRequests: string[] = [];
        const next = await runFixtureTurn({
          ...base, sessionId: 'continued', runtimeMode: 'api',
          provider: { kind: 'openai', generate: async (request) => {
            resumedRequests.push(JSON.stringify(request.messages));
            if (scenario === 'compact' && resumedRequests.length === 1) {
              throw new Error('context_length_exceeded: maximum context length exceeded');
            }
            if (request.toolChoice === 'none') {
              return { text: 'prepare minutes', toolCalls: [], stopReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, costCents: 0 } };
            }
            assert.equal((await interrupt('')).status, 400);
            const stale = await interrupt(stop);
            assert.deepEqual(stale.body.data, { interrupted: false, reason: 'no_active_turn' });
            await client.request({
              op: 'inbox.post',
              message: {
                targetActorId: 'user', senderId: 'root', kind: keep ? 'issue_say' : 'message',
                refId: keep, payload: { text: 'minutes ready' },
              },
            });
            return { text: 'minutes ready', toolCalls: [], stopReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, costCents: 0 } };
          } },
        });
        assert.equal(next.status, 'completed');
        assert.equal(next.finalReplyText, 'minutes ready');
        if (scenario === 'compact') assert.equal(resumedRequests.length, 3, 'initial request, summary and retry');
        for (const messages of resumedRequests) {
          assert.match(messages, /prepare minutes/);
          assert.doesNotMatch(messages, /count orders|partial order count/);
        }
        if (scenario === 'after step') assert.match(resumedRequests.at(-1)!, /minutes in progress/);
        assert.deepEqual(interrupted, [stop, stop], 'kernel and runner must only publish a stop in the selected chat');
        assert.deepEqual(next.drainedInboxSeqs, [keepSeq]);
        assert.deepEqual(pending.all(), []);

        // return to the stopped chat after the sibling has finished.
        if (checkFollowUp) {
          const followUpSeq = await send(stop, 'only include recent ones');
          let history = '';
          const followUp = await runFixtureTurn({
            ...base, sessionId: 'follow-up', runtimeMode: 'api',
            provider: { kind: 'openai', generate: async (request) => {
              history = JSON.stringify(request.messages);
              return { text: 'done', toolCalls: [], stopReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, costCents: 0 } };
            } },
          });
          assert.equal(followUp.status, 'completed');
          assert.deepEqual(followUp.drainedInboxSeqs, [followUpSeq]);
          assert.equal(history.match(/count orders/g)?.length, 1);
          assert.equal(history.match(/partial order count/g)?.length, 1);
          assert.match(history, /only include recent ones/);
        }
      } finally {
        await client.close();
        await h.cleanup();
      }
    });
  }
});

describe('Stop after deleting the only active main chat input', () => {
  for (const stop of [false, true]) {
    it(stop ? 'blocks a late write' : 'allows the write without an explicit Stop', { timeout: 15_000 }, async () => {
      const h = await startGatewayStack({ prefix: 'leaf-delete-stop-' });
      const client = new KernelClient(h.socketPath);
      const started = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      try {
        await client.connect();
        await client.request({
          op: 'actor.upsert',
          actor: {
            id: 'root', kind: 'root', name: 'root', model: 'mock/test-model',
            workDir: h.dir, budgetCents: 10_000, status: 'idle',
          },
        });
        const post = (route: string, body: unknown) => fetchJson(h.baseUrl + route, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
        });
        const file = path.join(h.dir, 'late.txt');
        const sent = await post('/api/say', { text: 'write late.txt' });
        assert.equal(sent.status, 200);
        const seq = Number(sent.body.inboxSeq);
        let calls = 0;
        const running = runFixtureTurn({
          dbPath: h.dbPath, tracesDir: h.tracesDir, socketPath: h.socketPath, actorId: 'root',
          sessionId: 'delete-stop', runtimeMode: 'api',
          toolExecutor: new ToolExecutorBridge({
            tracesDir: h.tracesDir, maxInlineBytes: 256, traceRetentionDays: 14,
            runtime: { worktreeRoot: h.dir, writeScope: ['.'], sandbox: createSandboxDriver({ mode: 'local' }), actorId: 'root' },
          }),
          provider: { kind: 'openai', async generate() {
            const usage = { inputTokens: 2, outputTokens: 1, costCents: 0 };
            if (calls++) return { text: 'done', toolCalls: [], stopReason: 'stop', usage };
            started.resolve();
            await resume.promise;
            return {
              text: '', toolCalls: [{ callId: 'late', tool: 'write', args: { path: file, content: 'late' } }],
              stopReason: 'tool_calls', usage,
            };
          } },
        });
        await Promise.race([started.promise, running.then((s) => assert.fail(JSON.stringify(s)))]);
        const deleted = await fetchJson(h.baseUrl + '/api/inbox/' + seq + '?confirm=true', { method: 'DELETE' });
        assert.equal(deleted.status, 200, deleted.raw);
        assert.equal(h.db.raw.prepare('SELECT seq FROM inbox WHERE seq=?').get(seq), undefined);
        const result = stop ? await post('/api/agents/root/interrupt', { text: 'owner_stop' }) : null;
        resume.resolve();
        const summary = await running;
        if (result) {
          assert.equal(result.status, 200);
          assert.equal((result.body.data as { interrupted: boolean }).interrupted, true, result.raw);
          assert.equal(summary.status, 'interrupted');
          assert.equal(fs.existsSync(file), false);
        } else {
          assert.equal(fs.readFileSync(file, 'utf8'), 'late');
        }
      } finally {
        resume.resolve();
        await client.close();
        await h.cleanup();
      }
    });
  }
});

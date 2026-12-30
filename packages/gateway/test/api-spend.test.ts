import assert from 'node:assert/strict';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { runCtxMain } from '../../cli/src/ctx/index.ts';
import { KernelServer, openKernelDb } from '../../kernel/src/index.ts';
import { BoundaryClient } from '../../runner/src/boundary-client.ts';
import { createModelProvider, probePiAiAvailable } from '../../runner/src/index.ts';
import { LocalCasBlobStore } from '../../node/src/index.ts';
import {
  budgetDay,
  getWorkspaceBudgetInFlightCents,
  workspaceBudget,
} from '../../store/src/index.ts';
import { recordUnconfirmedSpendLedger, replayUnconfirmedSpendLedger } from '../../runner/src/unconfirmed-spend-ledger.ts';
import { runFixtureTurn } from '../../runner/test/helpers/mock-turn.ts';
import { runTurnLoop } from '../../runner/src/runner-loop.ts';
import { buildPiStreamResponse } from '../../runner/src/pi-core/provider-adapter.ts';
import { GatewayNodeTurnDispatcher, type RunnableActorCandidate } from '../../node/src/index.ts';
import { GatewayRoStore } from '../src/ro-store.ts';
import { actorBudgetBlock } from '../src/routes/workspace-budget.ts';
import { startGateway } from '../src/server.ts';
import { createMockBridge, makeNode } from './helpers/bridge.ts';
import { waitFor } from './helpers/async.ts';
import { makeTmpEnv } from './helpers/tmp.ts';

async function workspace(t: TestContext, model: string, limit: number) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'api-spend-'));
  const dbPath = path.join(tmp, 'state.db'), socketPath = path.join(tmp, 'k.sock');
  const settingsPath = path.join(tmp, 'settings.json'), tracesDir = path.join(tmp, 'traces');
  fs.mkdirSync(tracesDir);
  const db = openKernelDb(dbPath);
  const server = new KernelServer(db, { socketPath, tracesDir, groupCommitMs: 2, idleSweepIntervalMs: 0 });
  await server.start();
  const client = new BoundaryClient(socketPath);
  await client.connect();
  const gateway = await startGateway({
    host: '127.0.0.1', port: 0, stateDbPath: dbPath, tracesDir, uploadsDir: path.join(tmp, 'uploads'),
    settingsPath, socketPath, availableModels: ['gpt-4o-mini', 'gpt-5'], defaultModel: model, buildId: 'test',
  });
  t.after(async () => {
    await gateway.close();
    await client.close();
    await server.close();
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const actorId = 'root';
  await client.upsertActor({ id: actorId, kind: 'root', name: 'Root', model, budgetCents: 10000, workDir: tmp });
  const api = (route: string, method = 'GET', body?: unknown) => fetch(gateway.address().url + '/api/' + route, {
    method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const settings = async (settings: Record<string, unknown>) => {
    assert.equal((await api('settings', 'PUT', { settings })).status, 200);
  };
  await settings({ dailyBudgetCents: limit, monthlyBudgetCents: limit });
  let seq = 0;
  const send = async () => (await api('say', 'POST', { text: 'message ' + seq })).status;
  async function turn(input = 32000, output = 2000, conflict?: 'error' | 'twice' | 'once',
    options: { beforeCall?: () => Promise<void>; zeroPrice?: 'billed' | 'local_free' } = {}) {
    assert.equal(await send(), 200);
    let calls = 0;
    const result = await runFixtureTurn({
      dbPath, tracesDir, socketPath, settingsPath, actorId,
      sessionId: conflict ? 'retry' : 'shared', initialBatchSeq: conflict ? 0 : seq++,
      runtimeMode: 'api', env: { HOME: tmp, LEAF_HOME: tmp }, reserveCents: 10,
      ...(options.beforeCall ? {
        execdClient: { async bgList() { await options.beforeCall!(); return { tasks: [] }; } },
      } : {}),
      provider: {
        kind: 'openai', localFree: options.zeroPrice === 'local_free',
        async generate(req) {
          calls++;
          if (calls === 2 && conflict === 'error') throw new Error('simulated service failure');
          if (conflict && (calls === 1 || conflict === 'twice')) {
            await client.commitCompact({ actorId, notes: [{ content: 'review ' + calls }] });
          }
          return buildPiStreamResponse({
            kind: 'openai', reqModel: req.model, req, env: {},
            ...(options.zeroPrice === 'local_free' ? { baseUrl: 'http://localhost:11434' } : {}),
            ...(options.zeroPrice === 'billed' ? { pricing: { [req.model]: { inputPerMillionCents: 0, outputPerMillionCents: 0 } } } : {}),
            msg: { content: [{ type: 'text', text: 'ok' }], usage: { input, output }, stopReason: 'stop' },
            requestDispatchedAtMs: Date.now(), firstEventAtMs: Date.now(),
          });
        },
      },
    });
    if (options.beforeCall) return { result, calls };
    if (!conflict || conflict === 'once') assert.equal(result.status, 'completed', result.reason);
    else assert.notEqual(result.status, 'completed');
    return { result, calls };
  }
  async function spend(window = '24h') {
    const response = await api('monitor/spend?window=' + window);
    assert.equal(response.status, 200);
    return await response.json();
  }
  async function check(cents: number) {
    const report = await spend();
    assert.equal(report.budget.daily.spentCents, cents);
    assert.equal(report.budget.monthly.spentCents, cents);
    assert.equal(report.billedCostCents, cents);
    assert.equal((await spend('all')).billedCostCents, cents);
    assert.equal(report.lifetimeSpentCents, Math.round(cents));
    assert.equal(db.raw.prepare('SELECT sum(cost_cents) AS total FROM provider_spend_accounting').get()?.total, Math.round(cents));
    return report;
  }
  return { api, settings, send, turn, spend, check, client, dbPath, socketPath, settingsPath, tracesDir, tmp, db: db.raw };
}

for (const { model, cost, tokens, limit, expectedCents } of [
  { model: 'openrouter/auto', cost: 0.30, tokens: 100_000, limit: 30, expectedCents: 30 },
  { model: 'meta-llama/llama-3.3-70b-instruct:free', cost: 0, tokens: 50_000, limit: 1, expectedCents: 0 },
  { model: 'meta-llama/llama-3.3-70b-instruct', cost: undefined, tokens: 50_000, limit: 1, expectedCents: 1.0003 },
]) {
  it(`applies ${expectedCents} cents to the daily budget for ${model} (OpenRouter cost=${cost})`, async t => {
    if (!probePiAiAvailable()) return t.skip('optional pi-ai SDK not installed');
    const w = await workspace(t, model, limit);
    await w.settings({ monthlyBudgetCents: 100 });
    const provider = createModelProvider({
      kind: 'custom', apiMode: 'chat', baseUrl: 'https://openrouter.ai.invalid/api/v1',
      apiKey: 'offline', retry: false, env: {},
    });
    // Leave SDK usage parsing, turn settlement and the shared budget gate intact.
    const lookup = t.mock.method(dns, 'lookup', async (host: string) => {
      assert.equal(host, 'openrouter.ai.invalid');
      return [{ address: '192.0.2.1', family: 4 }];
    });
    const upstream = t.mock.method(globalThis, 'fetch', async (_url, init) => {
      assert.equal(JSON.parse(init.body).model, model);
      const chunk = {
        id: 'gen-test', object: 'chat.completion.chunk',
        model: model === 'openrouter/auto' ? 'anthropic/claude-sonnet-4.5' : model,
        choices: [{ index: 0, delta: { content: 'hello' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: tokens, completion_tokens: 5, total_tokens: tokens + 5, cost, is_byok: false },
      };
      return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
        headers: { 'content-type': 'text/event-stream' },
      });
    });
    async function run(actorId: string) {
      await w.client.upsertActor({ id: actorId, kind: 'worker', name: actorId, model, budgetCents: 10000, workDir: w.tmp });
      await w.client.postInbox({ targetActorId: actorId, senderId: 'user', kind: 'user_message', payload: { text: 'hello' } });
      return runFixtureTurn({
        dbPath: w.dbPath, tracesDir: w.tracesDir, socketPath: w.socketPath, settingsPath: w.settingsPath,
        actorId, sessionId: actorId, provider, runtimeMode: 'api', reserveCents: 10,
        env: { HOME: w.tmp, LEAF_HOME: w.tmp },
      });
    }
    const first = await run('first');
    assert.equal(first.status, 'completed', first.reason);
    const second = await run('second');
    const exhausted = expectedCents >= limit;
    assert.equal(second.status, exhausted ? 'blocked' : 'completed', second.reason);
    if (exhausted) assert.equal(second.workspaceBudgetBlocked, true);
    const calls = exhausted ? 1 : 2;
    assert.equal(upstream.mock.callCount(), calls);
    upstream.mock.restore();
    lookup.mock.restore();
    const rows = w.db.prepare('SELECT cost_microcents FROM api_spend').all();
    assert.deepEqual(rows.map(row => row.cost_microcents), Array(calls).fill(expectedCents * 1e6));
    const report = await w.check(expectedCents * calls);
    assert.equal(report.billingBreakdown.apiBilled.turnCount, calls);
    assert.equal(report.pricingUnknownTurnCount ?? 0, 0);
    assert.equal(report.budget.daily.exceeded, exhausted);
    assert.equal(report.budget.monthly.exceeded, false);
  });
}

it('retains Codex logs and spend when a worker is killed before delegate settlement', async t => {
  const { client, db, dbPath, tracesDir, socketPath, tmp, spend } = await workspace(t, 'gpt-5', 1000);
  await client.request({ op: 'issue.create', issue: { id: 'I4709', title: 'Delegate accounting', createdBy: 'root' } });
  for (const mode of ['completed', 'after-post', 'mid-tool']) {
    const actorId = 'del-model-' + mode;
    const turnId = 'turn-' + mode;
    await client.upsertActor({
      id: actorId, kind: 'worker', name: actorId, parentId: 'root', issueId: 'I4709',
      model: 'delegate:codex', workDir: tmp, budgetCents: 10000,
    });
    await client.postInbox({
      targetActorId: actorId, senderId: 'root', kind: 'delegate', refId: 'I4709',
      payload: { issueId: 'I4709', goal: 'report to parent' },
    });
    const result = await runTurnLoop({
      dbPath, tracesDir, socketPath, actorId, turnId, sessionId: 'session-' + mode, existingClient: client,
      env: { HOME: tmp, LEAF_HOME: tmp, LEAF_STATE_DB: dbPath }, requireSandboxedDelegate: true,
      delegateExecutor: {
        async runDelegate(req, emit) {
          const usage = { inputTokens: 1000, outputTokens: 250 };
          emit?.({ type: 'tool_started', toolName: 'bash', callId: 'c1', input: { raw: { command: 'test' } } });
          if (mode === 'mid-tool') {
            emit?.({ type: 'usage_updated', usage: { ...usage, costCents: 7 }, usageKind: 'turn_total' });
          } else {
            const post = await runCtxMain(['post', '--to', 'parent', '--end', '-m', mode], {
              cwd: tmp, env: { ...req.runtimeEnv, HOME: tmp, LEAF_STATE_DB: dbPath, LEAF_ACTOR_ID: actorId },
            });
            assert.equal(post.exitCode, 0, post.stderr);
            emit?.({ type: 'tool_ended', toolName: 'bash', callId: 'c1', output: { text: 'posted' } });
          }
          if (mode !== 'completed') await client.request({ op: 'actor.kill', actorId, reason: 'killed_by_cli' });
          if (mode === 'mid-tool') {
            assert.ok(req.signal?.aborted);
            throw Object.assign(new Error('cancelled'), { code: 'ABORTED' });
          }
          return { exitCode: 0, text: 'finished', usage, externalSessionId: 'external-' + mode };
        },
      },
    });
    assert.equal(result.status, mode === 'completed' ? 'completed' : 'interrupted', result.reason);
    if (mode !== 'completed') {
      assert.equal(db.prepare('SELECT status FROM actors WHERE id=?').get(actorId)?.status, 'killed');
      assert.equal(db.prepare('SELECT 1 FROM view_entries WHERE actor_id=? AND active=1').get(actorId), undefined);
      const attempt = db.prepare('SELECT status, steps_completed FROM turn_attempts WHERE turn_id=?').get(turnId);
      assert.equal(attempt?.status, 'released');
      assert.ok(Number(attempt?.steps_completed) > 0);
      assert.deepEqual(result.drainedInboxSeqs, []);
      const log = await runCtxMain(['log', '--actor', actorId, '--stats', '--json'], {
        cwd: tmp, env: { HOME: tmp, LEAF_STATE_DB: dbPath, LEAF_KERNEL_SOCK: socketPath, LEAF_ACTOR_ID: 'root' },
      });
      assert.equal(log.exitCode, 0, log.stderr);
      const rows = JSON.parse(log.stdout);
      assert.equal(rows.length, 1);
      assert.equal(rows[0].turn_id, turnId);
      assert.equal(rows[0].stats.aborted, true);
      assert.equal(rows[0].stats.inputTokens, 1000);
      assert.equal(rows[0].stats.outputTokens, 250);
    }
    if (mode === 'after-post') {
      const report = await spend();
      assert.equal(report.tokens.turnCount, 2);
      assert.equal(report.tokens.inputTokens, 2000);
      assert.equal(report.tokens.outputTokens, 500);
      assert.equal(report.billedCostCents, 0);
    }
  }
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM inbox WHERE target_actor_id='root'").get()?.n, 2);
  const report = await spend();
  assert.equal(report.tokens.turnCount, 3);
  assert.equal(report.tokens.inputTokens, 3000);
  assert.equal(report.tokens.outputTokens, 750);
  assert.equal(report.billedCostCents, 7);
  assert.equal(report.byIssue.find(i => i.issueId === 'I4709')?.turnCount, 3);
  assert.equal(db.prepare('SELECT sum(cost_cents) AS total FROM provider_spend_accounting').get()?.total, 7);
  assert.equal(db.prepare("SELECT spent_cents FROM actors WHERE id='del-model-mid-tool'").get()?.spent_cents, 7);
  const row = db.prepare("SELECT * FROM messages_meta WHERE turn_id='turn-after-post' AND kind='delegate'").get();
  const post = db.prepare("SELECT seq FROM inbox WHERE target_actor_id='root' AND sender_id='del-model-after-post'").get();
  assert.ok(post);
  assert.equal(row?.summary, `finished\n\n[outbound post to=root id=inbox:root:${post.seq}]\nafter-post`);
  const meta = JSON.parse(String(row?.meta));
  assert.equal(meta.endedByCtxPost, true);
  assert.equal(meta.externalSessionId, undefined);
  assert.equal(meta.usageOwnerSessionId, 'external-after-post');
});

for (const mirrored of [false, true]) {
  it(`keeps paid inbox history charged exactly once (apiSpend=${mirrored})`, async t => {
    const w = await workspace(t, 'gpt-5', 175);
    const now = Date.now();
    w.db.exec("UPDATE actors SET spent_cents=175 WHERE id='root'");
    const charge = w.db.prepare(`INSERT INTO api_spend VALUES (?, 'root', ?, ?, 12345, ?, '{"billingMode":"billed"}')`);
    charge.run('other', 25000000, 25, now);
    if (mirrored) charge.run('paid', 150000000, 150, now);
    w.db.prepare(`INSERT INTO messages_meta(id,actor_id,turn_id,role,kind,summary,cost_cents,created_at,meta)
      VALUES ('paid','root','t1','assistant','assistant','private answer',150,?,?)`).run(now,
      JSON.stringify({ billingMode: 'billed', apiSpend: mirrored, reasoning: 'private reasoning' }));
    const { lastInsertRowid } = w.db.prepare(`INSERT INTO inbox(target_actor_id,sender_id,kind,payload,deliver_at,created_at)
      VALUES ('user','root','post','{"text":"private answer","turnId":"t1"}',?,?)`).run(now, now);
    async function checkLimit() {
      const report = await w.spend();
      assert.equal(report.budget.daily.spentCents, 175);
      assert.equal(report.budget.monthly.spentCents, 175);
      assert.equal(report.totalUsd, 1.75);
      assert.equal(report.lifetimeSpentCents, 175);
      assert.equal(await w.send(), 409);
    }
    await checkLimit();
    const route = `inbox/${lastInsertRowid}?confirm=true`;
    assert.equal((await w.api(route, 'DELETE')).status, 200);
    assert.equal(w.db.prepare("SELECT 1 FROM messages_meta WHERE id='paid'").get(), undefined);
    assert.equal((await w.api(route, 'DELETE')).status, 404);
    await checkLimit();
    const rows = w.db.prepare('SELECT * FROM api_spend ORDER BY rowid').all();
    assert.equal(rows.length, 2);
    assert.equal(rows[1]?.remainder, 12345);
    assert.equal(rows[1]?.created_at, now);
    assert.doesNotMatch(JSON.stringify(rows), /private/);
  });
}

it('carries fractional API charges across turns and stops at the actual limit', async t => {
  const w = await workspace(t, 'gpt-4o-mini', 3);
  for (let i = 0; i < 9; i++) await w.turn(16000, 1000);
  await w.check(2.7);
  await w.turn(16000, 1000);
  await w.check(3);
  assert.equal(await w.send(), 409);
});

it('does not inflate ten 0.6 cent calls to ten cents', async t => {
  const w = await workspace(t, 'gpt-4o-mini', 10);
  for (let i = 0; i < 10; i++) await w.turn(36000, 1000);
  await w.check(6);
  assert.equal(await w.send(), 200);
});

it('stops before a regeneration if the discarded call reached the cap', async t => {
  const w = await workspace(t, 'gpt-5', 20);
  await w.turn();
  const { result, calls } = await w.turn(32000, 2000, 'twice');
  assert.equal(calls, 1);
  assert.equal(result.status, 'blocked');
  assert.equal(result.workspaceBudgetBlocked, true);
  await w.check(20);
  assert.equal(await w.send(), 409);
});

for (const conflict of ['error', 'twice', 'once'] as const) {
  it('includes each compacted response exactly once on retry ' + conflict, async t => {
    const w = await workspace(t, 'gpt-5', 30);
    await w.turn();
    await w.check(10);
    const { calls: attempts } = await w.turn(32000, 2000, conflict);
    assert.equal(attempts, 2);
    if (conflict === 'error') await w.settings({ dailyBudgetCents: 20, monthlyBudgetCents: 20 });
    const calls = conflict === 'error' ? 2 : 3;
    const report = await w.check(10 * calls);
    assert.equal(report.tokens.inputTokens, 32000 * calls);
    assert.equal(await w.send(), 409);
  });
}

it('attributes charges and tokens to the model used even after changing defaults', async t => {
  const w = await workspace(t, 'gpt-5', 100);
  await w.turn();
  await w.turn();
  const before = await w.check(20);
  assert.equal(before.byModel[0].id, 'gpt-5');
  await w.settings({ 'model.root': 'gpt-4o-mini' });
  assert.deepEqual((await w.spend()).byModel, before.byModel);
  await w.turn(16000, 1000);
  const report = await w.check(20.3);
  assert.deepEqual(report.byModel.map((m: { id: string; billedCostCents: number; inputTokens: number; outputTokens: number }) => [m.id, m.billedCostCents, m.inputTokens, m.outputTokens]),
    [['gpt-5', 20, 64000, 4000], ['gpt-4o-mini', 0.3, 16000, 1000]]);
});

it('reconciles retryable remote failures once per turn, separating quotes from fractional charges', async t => {
  const w = await workspace(t, 'gpt-5', 1);
  const cas = new LocalCasBlobStore({ rootDir: w.tracesDir });
  const nodeId = 'peer';
  const mock = createMockBridge([makeNode(nodeId,
    [{ agentType: 'default', maxConcurrency: 4, availableConcurrency: 4, health: 'healthy' }],
    { transportMode: 'remote-cas' })]);
  const cases = [
    { runtimeId: 'claude', usage: { inputTokens: 10, cacheReadTokens: 40, inputTokensIncludesCache: false }, subscriptionEstimatedCents: 12 },
    { runtimeId: 'claude', usage: { inputTokens: 0 }, subscriptionEstimatedCents: 8 },
    { runtimeId: 'claude', usage: { cacheReadTokens: 20, inputTokensIncludesCache: false }, subscriptionEstimatedCents: 0 },
    { runtimeId: 'codex', usage: { costUsd: 0.004 } },
  ];
  const candidates: RunnableActorCandidate[] = [];
  for (const [i, { runtimeId }] of cases.entries()) {
    const actorId = 'worker-' + i;
    const model = runtimeId + '/test';
    const workDir = path.join(w.tmp, actorId);
    fs.mkdirSync(workDir);
    await w.client.upsertActor({ id: actorId, kind: 'worker', name: actorId, model, workDir });
    const at = Date.now() - 500;
    const seq = Number(w.db.prepare(`INSERT INTO inbox(target_actor_id,sender_id,kind,payload,read_urgency,created_at,deliver_at)
      VALUES (?, 'user','user','{"text":"task"}','now',?,?) RETURNING seq`).get(actorId, at, at)!.seq);
    candidates.push({ actorId, model, kind: 'worker' as const, preferredNodeId: nodeId, remotePrompt: 'task',
      oldestInboxSeq: seq, inboxSeqs: [seq] });
  }
  let settled = 0;
  const dispatcher = new GatewayNodeTurnDispatcher({
    nodeBridge: mock.bridge, store: { db: w.db }, workspaceStore: { cas, excluded: [] },
    putInputManifest: data => cas.putSync(data).sha256,
    commitBoundary: async boundary => {
      await w.client.commitBoundary(boundary);
      await w.client.commitBoundary(boundary);
      settled++;
    },
    getNodeDispatchPolicy: () => ({ mode: 'active' }),
    getSchedulerState: () => ({ draining: false }),
    listRunnable: () => candidates, generateTurnId: actorId => 'turn-' + actorId,
  });
  dispatcher.start();
  try {
    await waitFor(() => mock.dispatches.length === cases.length);
    for (const [i, stats] of cases.entries()) {
      const actorId = 'worker-' + i, turnId = 'turn-' + actorId;
      const outputSha256 = cas.putSync(JSON.stringify({ actorId, turnId, nodeId, ...stats })).sha256;
      mock.leaseMachine.completeTurn(turnId, nodeId, 1, 'error', Date.now(), { outputSha256, error: 'INFERENCE_FAILED' });
    }
    await waitFor(() => settled === cases.length);
    const rows = w.db.prepare('SELECT accounting_id, meta FROM api_spend ORDER BY accounting_id').all();
    assert.deepEqual(rows.map(r => r.accounting_id), cases.map((_, i) => 'remote-cas:turn-worker-' + i));
    assert.deepEqual(rows.map(r => JSON.parse(String(r.meta)).billingMode), ['subscription_estimated', 'subscription_estimated', 'subscription_estimated', 'billed']);
    const report = await w.check(0.4);
    assert.equal(report.subscriptionEstimatedCents, 20);
    assert.equal(report.tokens.inputTokens, 70);
    assert.equal(report.tokens.cacheReadTokens, 60);
  } finally {
    await dispatcher.stop();
  }
});

it('keeps fractional checkpoints through replay, rejects conflicting fractions and dates the calls independently', async t => {
  const w = await workspace(t, 'gpt-4o-mini', 3);
  const item = {
    accountingId: 'first', kind: 'discarded_stale' as const, costCents: 0, inputTokens: 16000, outputTokens: 1000,
    apiUsage: { costMicrocents: 300000, model: 'gpt-4o-mini', cacheReadTokens: 500, cacheWriteTokens: 250 },
  };
  const replay = async (accountingId: string) => {
    const result = recordUnconfirmedSpendLedger(w.dbPath, {
      source: 'api', actorId: 'root', sessionId: 'session', turnId: 'turn', leaseEpoch: 1, totalCostCents: 0,
      spendItems: [{ ...item, accountingId }], error: 'simulated disconnection',
    });
    assert.ok(result.persisted, result.error);
    assert.equal((await replayUnconfirmedSpendLedger(w.client, w.dbPath)).settled, 1);
  };
  await replay('first');
  const request = { actorId: 'root', spendReconciliationOnly: true, spendItems: [item] };
  await w.client.commitBoundary(request);
  await assert.rejects(w.client.commitBoundary({
    ...request, spendItems: [{ ...item, apiUsage: { ...item.apiUsage, costMicrocents: 400000 } }],
  }), { code: 'ACCOUNTING_ID_CONFLICT' });
  await replay('second');
  const report = await w.check(0.6);
  assert.equal(report.tokens.inputTokens, 32000);
  assert.equal(report.tokens.cacheReadTokens, 1000);
  assert.equal(report.tokens.cacheWriteTokens, 500);
  const day = budgetDay(Date.UTC(2026, 0, 15));
  w.db.prepare("UPDATE api_spend SET created_at = CASE accounting_id WHEN 'first' THEN ? ELSE ? END").run(day - 1, day);
  const budget = workspaceBudget(w.db, { dailyBudgetCents: 1, monthlyBudgetCents: 1 }, day);
  assert.equal(budget.daily.spentCents, 0.3);
  assert.equal(budget.monthly.spentCents, 0.6);
});

it('recovers the model of an older session even when its frozen head is outside the window', async t => {
  const w = await workspace(t, 'gpt-4o-mini', 100);
  const insert = w.db.prepare(`INSERT INTO messages_meta(id, actor_id, role, kind, cost_cents, created_at, meta)
    VALUES (?, 'root', 'assistant', 'assistant', 10, ?, ?)`);
  const meta = { prefixHash: 'old', inputTokens: 32000, outputTokens: 2000 };
  insert.run('head', Date.now() - 2 * 86400000, JSON.stringify({ ...meta, frozenHead: { spec: { model: 'gpt-5' } } }));
  insert.run('next', Date.now(), JSON.stringify(meta));
  const report = await w.spend();
  assert.equal(report.byModel[0].id, 'gpt-5');
  assert.equal(report.billedCostCents, 10);
  assert.equal((await w.spend('all')).byModel[0].billedCostCents, 20);
});

it('rechecks even the first invocation after another worker exhausts the cap during preparation', async t => {
  const w = await workspace(t, 'gpt-5', 10);
  await w.client.upsertActor({ id: 'other', kind: 'worker', name: 'Other', model: 'gpt-5', budgetCents: 100 });
  const { result, calls } = await w.turn(32000, 2000, undefined, {
    async beforeCall() {
      await w.client.commitBoundary({
        actorId: 'other', spendReconciliationOnly: true,
        spendItems: [{ accountingId: 'other-in-flight', kind: 'main', costCents: 10,
          apiUsage: { costMicrocents: 10000000, model: 'gpt-5', cacheReadTokens: 0, cacheWriteTokens: 0 } }],
      });
    },
  });
  assert.equal(calls, 0);
  assert.equal(result.status, 'blocked');
  assert.equal(result.workspaceBudgetBlocked, true);
  await w.check(10);
});

for (const zeroPrice of ['billed', 'local_free'] as const) {
  it('preserves zero-cost tokens on a failed compact retry for ' + zeroPrice, async t => {
    const w = await workspace(t, 'gpt-5', 10);
    const { calls } = await w.turn(32000, 2000, 'error', { zeroPrice });
    assert.equal(calls, 2);
    const report = await w.spend();
    assert.equal(report.tokens.inputTokens, 32000);
    assert.equal(report.tokens.outputTokens, 2000);
    assert.equal(report.byModel[0].id, 'gpt-5');
    assert.equal(report.billingMode, zeroPrice);
    await w.check(0);
  });
}

it('keeps historical messages without model evidence in the unknown bucket', async t => {
  const w = await workspace(t, 'gpt-5', 100);
  w.db.prepare(`INSERT INTO messages_meta(id,actor_id,kind,role,meta,cost_cents,created_at)
    VALUES ('legacy','root','assistant','assistant',?,10,?)`).run(
    JSON.stringify({ model: null, inputTokens: 32000, outputTokens: 2000 }), Date.now());
  const before = await w.spend();
  await w.settings({ 'model.root': 'gpt-4o-mini' });
  const after = await w.spend();
  assert.deepEqual(after.byModel, before.byModel);
  assert.equal(after.byModel[0].id, 'unknown');
  assert.equal(after.destinations[0].name, 'unknown');
});

const legacyItem = {
  accountingId: 'old-api-item', kind: 'discarded_stale' as const, costCents: 10, inputTokens: 32000, outputTokens: 2000,
};
const legacyEntry = {
  source: 'api' as const, actorId: 'root', sessionId: 'old', turnId: 'old-turn', leaseEpoch: 1,
  totalCostCents: 10, spendItems: [legacyItem], error: 'disconnected',
};

it('includes a pre-upgrade API reconciliation once in both windows and budget gates', async t => {
  const w = await workspace(t, 'gpt-5', 20);
  await w.turn();
  for (const reservationId of ['one', 'two']) {
    assert.ok(recordUnconfirmedSpendLedger(w.dbPath, { ...legacyEntry, reservationId }).persisted);
    assert.equal((await replayUnconfirmedSpendLedger(w.client, w.dbPath)).settled, 1);
    const report = await w.check(20);
    assert.equal(report.tokens.inputTokens, 64000);
    assert.equal(report.byModel.find((m: { id: string }) => m.id === 'unknown').outputTokens, 2000);
  }
  assert.equal(await w.send(), 409);
});

for (const format of ['legacy', 'precise', 'dated'] as const) {
  it('assigns ' + format + ' API replay to its original month', async t => {
    const w = await workspace(t, 'gpt-5', 10);
    const at = Date.now() - 35 * 86400000;
    const item = format === 'legacy' ? legacyItem : {
      ...legacyItem,
      apiUsage: { costMicrocents: 10000000, model: 'gpt-5', cacheReadTokens: 0, cacheWriteTokens: 0,
        ...(format === 'dated' ? { occurredAt: at } : {}) },
    };
    const saved = recordUnconfirmedSpendLedger(w.dbPath, { ...legacyEntry, spendItems: [item] });
    assert.ok(saved.persisted);
    if (format !== 'dated') {
      const old = JSON.parse(fs.readFileSync(saved.filePath, 'utf8'));
      fs.writeFileSync(saved.filePath, JSON.stringify({ ...old, recordedAt: at }));
    }
    assert.equal((await replayUnconfirmedSpendLedger(w.client, w.dbPath)).settled, 1);
    const report = await w.spend();
    assert.equal(report.budget.monthly.spentCents, 0);
    assert.equal(report.budget.daily.spentCents, 0);
    assert.equal(report.billedCostCents, 0);
    assert.equal((await w.spend('all')).billedCostCents, 10);
    assert.equal(w.db.prepare('SELECT created_at FROM api_spend').get()?.created_at, at);
    assert.equal(await w.send(), 200);
  });
}

it('restores only uncovered pre-upgrade checkpoints from a multi-step turn', async t => {
  const w = await workspace(t, 'gpt-5', 30);
  const items = ['s1:call1', 's1:call2', 's2:call1'].map(suffix => ({
    ...legacyItem, accountingId: 'acct:old:old-turn:e1:' + suffix,
  }));
  await w.client.commitBoundary({
    actorId: 'root', turnId: 'old-turn', leaseEpoch: 1, spendReconciliationOnly: true, spendItems: items,
  });
  w.db.prepare(`INSERT INTO messages_meta(id,actor_id,turn_id,kind,role,meta,cost_cents,created_at)
    VALUES ('msg:old:a1','root','old-turn','assistant','assistant',?,20,?)`).run(
    JSON.stringify({ model: 'gpt-5', inputTokens: 64000, outputTokens: 4000 }), Date.now());
  assert.ok(recordUnconfirmedSpendLedger(w.dbPath, {
    ...legacyEntry, spendItems: items, totalCostCents: 30,
  }).persisted);
  assert.equal((await replayUnconfirmedSpendLedger(w.client, w.dbPath)).settled, 1);
  const report = await w.check(30);
  assert.equal(report.tokens.inputTokens, 96000);
  assert.equal(report.tokens.outputTokens, 6000);
  assert.equal(await w.send(), 409);
  assert.equal((await w.api('messages/msg:old:a1?confirm=true', 'DELETE')).status, 200);
  assert.ok(recordUnconfirmedSpendLedger(w.dbPath, {
    ...legacyEntry, spendItems: items, totalCostCents: 30,
  }).persisted);
  assert.equal((await replayUnconfirmedSpendLedger(w.client, w.dbPath)).settled, 1);
  await w.check(30);
  assert.equal(await w.send(), 409);
});

it('never defers a charge on account of an invalid future replay date', async t => {
  const w = await workspace(t, 'gpt-5', 10);
  const saved = recordUnconfirmedSpendLedger(w.dbPath, legacyEntry);
  assert.ok(saved.persisted);
  const entry = JSON.parse(fs.readFileSync(saved.filePath, 'utf8'));
  fs.writeFileSync(saved.filePath, JSON.stringify({ ...entry, recordedAt: Date.now() + 86400000 }));
  assert.equal((await replayUnconfirmedSpendLedger(w.client, w.dbPath)).settled, 1);
  await w.check(10);
  assert.equal(await w.send(), 409);
});

for (const model of ['ollama/qwen', 'lmstudio/qwen', 'qwen']) {
  it('allows ' + model + ' through gateway and runner after both caps are reached', async t => {
    const w = await workspace(t, model, 10);
    if (model === 'qwen') await w.settings({ rootRuntime: 'api', providerBaseUrl: 'http://localhost:1234/v1' });
    w.db.prepare(`INSERT INTO messages_meta(id,actor_id,role,kind,cost_cents,created_at)
      VALUES ('paid','root','assistant','delegate',10,?)`).run(Date.now());
    const { calls } = await w.turn(100, 20, undefined, { zeroPrice: 'local_free' });
    assert.equal(calls, 1);
    const report = await w.spend();
    assert.equal(report.budget.daily.spentCents, 10);
    assert.equal(report.budget.monthly.spentCents, 10);
  });
}

const POLLUTED_HOST_ENV: NodeJS.ProcessEnv = {
  ANTHROPIC_API_KEY: 'sk-ant-' + 'host-ambient',
  ANTHROPIC_AUTH_TOKEN: 'tok-ant-host-ambient',
  anthropic_api_key: 'sk-ant-' + 'lowercase-ambient',
  OPENAI_API_KEY: 'sk-openai-host-ambient',
  openai_api_key: 'sk-openai-lowercase-ambient',
  CODEX_API_KEY: 'sk-codex-host-ambient',
  GEMINI_API_KEY: 'AI' + 'za-host-ambient',
  GOOGLE_API_KEY: 'AI' + 'za-google-ambient',
  KIMI_API_KEY: 'sk-kimi-' + 'host-ambient',
  KIMI_MODEL_API_KEY: 'sk-kimi-' + 'model-ambient',
  DEVIN_API_KEY: 'devin-host-ambient',
  WINDSURF_API_KEY: 'windsurf-host-ambient',
  OPENCODE_API_KEY: 'oc-host-ambient',
  OPENROUTER_API_KEY: 'sk-or-host-ambient',
  DEEPSEEK_API_KEY: 'sk-ds-host-ambient',
};

describe('R64 #1 (gateway): strip host AMBIENT_PROVIDER_API_KEYS before turnBillingMode', () => {
  it('1. actorBudgetBlock keeps subscription CLI actors unblocked despite host ambient API keys, while still blocking HTTP API actors', () => {
    const { dir, dbPath, tracesDir } = makeTmpEnv('leaf-r64-gw-budget-');
    const kdb = openKernelDb(dbPath);
    let store: GatewayRoStore | null = null;
    try {
      const now = Date.now();
      // Exhaust daily workspace API budget (10c cap, 10c spent)
      kdb.raw
        .prepare(
          `INSERT INTO api_spend (accounting_id, actor_id, cost_microcents, cost_cents, remainder, created_at, meta)
           VALUES ('seed-r64-cap', 'root', 10000000, 10, 0, ?, '{"billingMode":"billed","model":"openai/gpt-5"}')`,
        )
        .run(now);

      const actors = new Map<string, { id: string; kind: string; model: string }>([
        ['root', { id: 'root', kind: 'root', model: 'delegate:claude' }],
        ['w-claude', { id: 'w-claude', kind: 'worker', model: 'delegate:claude' }],
        ['w-codex', { id: 'w-codex', kind: 'worker', model: 'delegate:codex' }],
        ['w-agy', { id: 'w-agy', kind: 'worker', model: 'delegate:agy' }],
        ['w-kimi', { id: 'w-kimi', kind: 'worker', model: 'delegate:kimi' }],
        ['w-devin', { id: 'w-devin', kind: 'worker', model: 'delegate:devin' }],
        ['w-opencode', { id: 'w-opencode', kind: 'worker', model: 'delegate:opencode' }],
        ['w-pi', { id: 'w-pi', kind: 'worker', model: 'delegate:pi' }],
        ['w-native-claude', { id: 'w-native-claude', kind: 'worker', model: 'claude-cli' }],
        ['w-native-codex', { id: 'w-native-codex', kind: 'worker', model: 'codex-cli' }],
        ['w-http-openai', { id: 'w-http-openai', kind: 'worker', model: 'openai/gpt-5' }],
        ['w-explicit-api', { id: 'w-explicit-api', kind: 'worker', model: 'api:claude/claude-sonnet-4' }],
        ['w-local-ollama', { id: 'w-local-ollama', kind: 'worker', model: 'ollama/qwen' }],
      ]);

      const insActor = kdb.raw.prepare(
        `INSERT INTO actors (id, kind, name, parent_id, status, model, updated_at)
         VALUES (?, ?, ?, ?, 'idle', ?, ?)`,
      );
      kdb.inTransaction(() => {
        for (const actor of actors.values()) {
          insActor.run(
            actor.id,
            actor.kind,
            actor.id,
            actor.kind === 'worker' ? 'root' : null,
            actor.model,
            now,
          );
        }
      });

      store = new GatewayRoStore({ dbPath, tracesDir });

      const settings = { dailyBudgetCents: 10, monthlyBudgetCents: 100 };

      const serverPollutedEnv: NodeJS.ProcessEnv = { ...POLLUTED_HOST_ENV, LEAF_MODE: 'server' };
      const managedPollutedEnv: NodeJS.ProcessEnv = { ...POLLUTED_HOST_ENV, LEAF_MANAGED_RUNTIME: '1' };
      const strictPollutedEnv: NodeJS.ProcessEnv = { ...POLLUTED_HOST_ENV, LEAF_SANDBOX_MODE: 'strict' };
      const localCleanOauthEnv: NodeJS.ProcessEnv = { LEAF_MODE: 'local' };

      for (const id of [
        'root',
        'w-claude',
        'w-codex',
        'w-agy',
        'w-kimi',
        'w-devin',
        'w-opencode',
        'w-pi',
        'w-native-claude',
        'w-native-codex',
        'w-local-ollama',
      ]) {
        for (const [label, envCase] of [
          ['server', serverPollutedEnv],
          ['managed', managedPollutedEnv],
          ['strict', strictPollutedEnv],
          ['local oauth (no keys)', localCleanOauthEnv],
        ] as const) {
          assert.equal(
            actorBudgetBlock(store, settings, envCase, id),
            null,
            `expected ${id} (${actors.get(id)?.model}) not to be blocked in ${label} mode`,
          );
        }
      }

      // In local/desktop mode without pools or strict sandbox, ambient API keys are forwarded
      // to the CLI subprocess, so API-key-driven CLI actors are billed and must be budget-gated.
      for (const id of [
        'root',
        'w-claude',
        'w-codex',
        'w-agy',
        'w-kimi',
        'w-devin',
        'w-opencode',
        'w-pi',
        'w-native-claude',
        'w-native-codex',
        'w-http-openai',
        'w-explicit-api',
      ]) {
        const reason = actorBudgetBlock(store, settings, { ...POLLUTED_HOST_ENV, LEAF_MODE: 'local' }, id);
        assert.ok(reason, `expected ${id} (${actors.get(id)?.model}) to be blocked in local API-key mode when budget is exhausted`);
        assert.match(reason, /每日/);
      }
      assert.equal(
        actorBudgetBlock(store, settings, { ...POLLUTED_HOST_ENV, LEAF_MODE: 'local' }, 'w-local-ollama'),
        null,
        'local free ollama actor must stay unblocked even when ambient keys exist',
      );
      assert.equal(
        actorBudgetBlock(
          store,
          settings,
          { ...POLLUTED_HOST_ENV, LEAF_MODE: 'local', LEAF_DELEGATE_CLAUDE_SEED_HOME: dir },
          'w-claude',
        ),
        null,
        'seeded pool claude actor must strip host ambient keys and remain subscription_estimated',
      );

      for (const id of ['w-http-openai', 'w-explicit-api']) {
        const reason = actorBudgetBlock(store, settings, serverPollutedEnv, id);
        assert.ok(reason, `expected ${id} (${actors.get(id)?.model}) to be blocked when API budget is exhausted`);
        assert.match(reason, /每日/);
      }
    } finally {
      store?.close();
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('2. GatewayNodeTurnDispatcher strips host ambient API keys for local-fs subscription CLI turns while blocking billed API runtimes', async () => {
    const { dir, dbPath } = makeTmpEnv('leaf-r64-dispatcher-local-');
    const kdb = openKernelDb(dbPath);
    const now = Date.UTC(2026, 11, 20, 12, 0, 0);
    const logs: Array<Record<string, unknown>> = [];

    try {
      // Exhaust daily workspace API budget (10c cap, 10c spent)
      kdb.raw
        .prepare(
          `INSERT INTO messages_meta (id, actor_id, role, kind, summary, cost_cents, created_at, meta)
           VALUES ('msg-cap', 'root', 'assistant', 'assistant', 'cap', 10, ?, '{}')`,
        )
        .run(now - 1_000);

      const node = makeNode('node-local', [
        { agentType: 'claude', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' },
        { agentType: 'codex', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' },
        { agentType: 'agy', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' },
        { agentType: 'default', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' },
      ]);
      const mock = createMockBridge([node], { now: () => now });

      let turnSeq = 0;
      const dispatcher = new GatewayNodeTurnDispatcher({
        nodeBridge: mock.bridge,
        store: { db: kdb.raw },
        getNodeDispatchPolicy: () => ({ mode: 'active' }),
        getSettings: () => ({ dailyBudgetCents: 10 }),
        getSchedulerState: () => ({
          activeTurnActorIds: [],
          quarantinedActorIds: [],
          haltedEngines: [],
          openProviderCircuits: [],
        }),
        listRunnable: () => [
          {
            actorId: 'worker-claude',
            kind: 'worker',
            model: 'delegate:claude',
            oldestInboxSeq: 1,
            oldestInboxCreatedAt: now - 500,
          },
          {
            actorId: 'worker-codex',
            kind: 'worker',
            model: 'delegate:codex',
            oldestInboxSeq: 2,
            oldestInboxCreatedAt: now - 400,
          },
          {
            actorId: 'worker-agy',
            kind: 'worker',
            model: 'delegate:agy',
            oldestInboxSeq: 3,
            oldestInboxCreatedAt: now - 300,
          },
          {
            actorId: 'worker-api',
            kind: 'worker',
            model: 'openai/gpt-5',
            oldestInboxSeq: 4,
            oldestInboxCreatedAt: now - 200,
          },
        ],
        generateTurnId: (actorId) => `turn-${actorId}-${++turnSeq}`,
        now: () => now,
        env: POLLUTED_HOST_ENV,
        log: (entry) => logs.push(entry),
      });

      try {
        const dispatched = await dispatcher.tickOnce();
        assert.equal(dispatched, 3, 'all 3 subscription CLI workers should dispatch despite exhausted API budget and host ambient API keys');
        assert.deepEqual(
          mock.dispatches.map((d) => d.frame.actorId).sort(),
          ['worker-agy', 'worker-claude', 'worker-codex'],
        );
        assert.equal(getWorkspaceBudgetInFlightCents(kdb.raw, now), 0, 'subscription CLI turns must not reserve API budget');
        assert.ok(
          logs.some((e) => e.event === 'gateway.node_turn_dispatcher.budget_blocked' && e.actorId === 'worker-api'),
          'API-billed worker-api must still be blocked by exhausted workspace API budget',
        );
        assert.ok(
          !logs.some((e) => e.event === 'gateway.node_turn_dispatcher.budget_blocked' && e.actorId !== 'worker-api'),
          'subscription CLI workers must not emit budget_blocked',
        );
      } finally {
        await dispatcher.stop();
      }
    } finally {
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('3. GatewayNodeTurnDispatcher strips host ambient API keys for remote-cas subscription CLI turns', async () => {
    const { dir, dbPath, tracesDir } = makeTmpEnv('leaf-r64-dispatcher-remote-');
    const kdb = openKernelDb(dbPath);
    const cas = new LocalCasBlobStore({ rootDir: tracesDir });
    const now = Date.UTC(2026, 11, 20, 12, 0, 0);
    const logs: Array<Record<string, unknown>> = [];

    try {
      kdb.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, parent_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
           VALUES ('worker-remote-codex', 'worker', 'Worker Remote Codex', NULL, 'idle', 'codex/gpt-5', ?, -1, 0, ?)`,
        )
        .run(dir, now);
      kdb.raw
        .prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, created_at, deliver_at)
           VALUES ('worker-remote-codex', 'user', 'user', '{"text":"run subscription turn"}', 'now', ?, ?)`,
        )
        .run(now - 500, now - 500);
      const inboxRow = kdb.raw
        .prepare(`SELECT seq FROM inbox WHERE target_actor_id = 'worker-remote-codex' LIMIT 1`)
        .get() as { seq: number };
      kdb.raw
        .prepare(
          `INSERT INTO messages_meta (id, actor_id, role, kind, summary, cost_cents, created_at, meta)
           VALUES ('msg-cap', 'root', 'assistant', 'assistant', 'cap', 10, ?, '{}')`,
        )
        .run(now - 1_000);

      const node = makeNode(
        'mac-remote-r64',
        [{ agentType: 'codex', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }],
        { transportMode: 'remote-cas' },
      );
      const mock = createMockBridge([node], { now: () => now });

      const dispatcher = new GatewayNodeTurnDispatcher({
        nodeBridge: mock.bridge,
        store: { db: kdb.raw },
        workspaceStore: { cas },
        putInputManifest: (data) => cas.putSync(data).sha256,
        getNodeDispatchPolicy: () => ({ mode: 'active' }),
        getSettings: () => ({ dailyBudgetCents: 10 }),
        getSchedulerState: () => ({
          activeTurnActorIds: [],
          quarantinedActorIds: [],
          haltedEngines: [],
          openProviderCircuits: [],
        }),
        listRunnable: () => [
          {
            actorId: 'worker-remote-codex',
            kind: 'worker',
            model: 'codex/gpt-5',
            preferredNodeId: 'mac-remote-r64',
            remotePrompt: 'run subscription turn',
            oldestInboxSeq: inboxRow.seq,
            inboxSeqs: [inboxRow.seq],
            oldestInboxCreatedAt: now - 500,
          },
        ],
        generateTurnId: () => 'turn-remote-codex-1',
        now: () => now,
        env: POLLUTED_HOST_ENV,
        log: (entry) => logs.push(entry),
      });

      try {
        const dispatched = await dispatcher.tickOnce();
        assert.equal(
          dispatched,
          1,
          `remote-cas subscription codex turn should dispatch despite host OPENAI_API_KEY (lastError=${dispatcher.getMetrics().lastError}, logs=${JSON.stringify(logs)})`,
        );
        assert.equal(mock.dispatches.length, 1);
        assert.equal(mock.dispatches[0]!.frame.actorId, 'worker-remote-codex');
        assert.equal(getWorkspaceBudgetInFlightCents(kdb.raw, now), 0);
        assert.ok(!logs.some((e) => e.event === 'gateway.node_turn_dispatcher.budget_blocked'));
      } finally {
        await dispatcher.stop();
      }
    } finally {
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

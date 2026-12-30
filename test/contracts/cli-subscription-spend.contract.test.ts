import assert from 'node:assert/strict';
import { it } from 'node:test';
import { fetchJson, postJson } from '../../packages/gateway/test/helpers/http.ts';
import { startGatewayStack } from '../../packages/gateway/test/helpers/stack.ts';
import { createHarnessDriverRegistry } from '../../packages/harness/src/index.ts';
import { KernelClient } from '../../packages/kernel/src/index.ts';
import { runTurnLoop } from '../../packages/runner/src/index.ts';
import { createSequenceDriver } from '../../packages/runner/test/helpers/drivers.ts';

// a fresh installation selects a CLI but leaves the model up to that CLI.
// Codex includes cache reads in input. Claude and Antigravity report them separately.
for (const [cli, estimatedCents] of [['codex', 5], ['claude', 3], ['agy', 1]] as const) {
  it(`accounts for the first ${cli}-cli subscription turn after onboarding without a model`, async () => {
    const h = await startGatewayStack({
      prefix: 'leaf-cli-spend-', createWorkDir: true, gatewayOptions: ({ dir }) => ({ env: { HOME: dir } }),
    });
    const client = new KernelClient(h.socketPath);
    try {
      await client.connect();
      await client.request({ op: 'actor.upsert', actor: {
        id: 'root', kind: 'root', name: 'Master', status: 'idle', model: null, workDir: h.workDir, budgetCents: 1000,
      } });
      const runtime = `${cli}-cli`;
      const setup = await postJson<{ settings: { rootRuntime: string } }>(h.baseUrl + '/api/settings', {
        settings: { rootRuntime: runtime, onboardingCompleted: true },
      });
      assert.equal(setup.status, 200, setup.raw);
      assert.equal(setup.body.settings.rootRuntime, runtime);
      const say = await postJson(h.baseUrl + '/api/say', { text: 'hello' });
      assert.equal(say.status, 200, say.raw);
      // onboarding without a model binds `<cli>-cli/default` so stale policy defaults cannot leak in.
      assert.equal(h.db.raw.prepare("SELECT model FROM actors WHERE id = 'root'").get()?.model, `${runtime}/default`);

      const driver = createSequenceDriver({
        id: `oar-${cli}`, continuationKey: cli, modelPrefix: cli,
        onOpen: opts => assert.equal(opts.model, undefined),
        turns: [{ usage: {
          inputTokens: cli === 'codex' ? 34_220 : 6_655, cacheReadTokens: 27_565, outputTokens: 307,
          usageKind: 'cumulative_session', ...(cli === 'claude' ? { costCents: 0 } : {}),
        } }],
      });
      const summary = await runTurnLoop({
        dbPath: h.dbPath, tracesDir: h.tracesDir, socketPath: h.socketPath, settingsPath: h.settingsPath,
        actorId: 'root', sessionId: 'first-chat', env: {},
        harnessRegistry: createHarnessDriverRegistry({
          includeBuiltins: false, drivers: [{ driver, aliases: [cli, runtime] }],
        }),
      });
      assert.equal(summary.status, 'completed', summary.reason);

      const spend = await fetchJson<{
        billingBreakdown: { subscriptionEstimated: object; apiBilled: object };
        budget: { subscriptionToday: object; daily: { spentCents: number } };
        tokens: { uncachedInputTokens: number; cacheReadTokens: number };
        byModel: { id: string }[];
      }>(h.baseUrl + '/api/monitor/spend?window=24h');
      assert.equal(spend.status, 200, spend.raw);
      // Codex provider fallback is (6655×250 + 27565×125 + 307×1000) / 1M cents.
      const expected = { estimatedCents, inputTokens: 34_220, outputTokens: 307 };
      assert.deepEqual(spend.body.billingBreakdown.subscriptionEstimated, {
        ...expected, estimatedUsd: estimatedCents / 100, turnCount: 1,
      });
      assert.deepEqual(spend.body.budget.subscriptionToday, expected);
      assert.deepEqual(spend.body.billingBreakdown.apiBilled, { costCents: 0, usd: 0, turnCount: 0 });
      assert.equal(spend.body.budget.daily.spentCents, 0);
      assert.equal(spend.body.tokens.uncachedInputTokens, 6_655);
      assert.equal(spend.body.tokens.cacheReadTokens, 27_565);
      assert.deepEqual(spend.body.byModel.map(m => m.id), [cli]);

      const row = h.db.raw.prepare("SELECT meta FROM messages_meta WHERE role = 'assistant'").get();
      const meta = JSON.parse(String(row?.meta));
      assert.equal(meta.driverId, driver.id);
      assert.equal(meta.engine, `pool:${cli}`);
      assert.equal(meta.model, cli);
      assert.equal(meta.billingMode, 'subscription_estimated');
      assert.equal(meta.subscriptionEstimatedCents, estimatedCents);
    } finally {
      await client.close();
      await h.cleanup();
    }
  });
}

// the message route and the pre-acquire gate must agree even when another
// task has already spent the workspace's entire API budget.
for (const [model, limit] of [
  [null, 'monthlyBudgetCents'],
  ['gpt-5', 'dailyBudgetCents'],
  ['codex-cli/default', 'monthlyBudgetCents'],
] as const) {
  it(`runs a new Codex subscription chat with model ${model} at the ${limit} cap`, async t => {
    const env = { LEAF_MODE: 'server', OPENAI_API_KEY: 'host-only', CODEX_API_KEY: 'host-only' };
    const h = await startGatewayStack({
      prefix: 'leaf-cli-budget-', createWorkDir: true, gatewayOptions: ({ dir }) => ({ env: { HOME: dir, ...env } }),
    });
    const client = new KernelClient(h.socketPath);
    t.after(async () => {
      await client.close();
      await h.cleanup();
    });
    await client.connect();
    await client.request({ op: 'actor.upsert', actor: {
      id: 'root', kind: 'root', name: 'Master', status: 'idle', model, workDir: h.workDir, budgetCents: 1000,
    } });
    const settings = await fetchJson(h.baseUrl + '/api/settings', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ settings: { rootRuntime: 'codex-cli', [limit]: 100 } }),
    });
    assert.equal(settings.status, 200, settings.raw);
    h.db.raw.prepare(`INSERT INTO api_spend (accounting_id, actor_id, cost_microcents, cost_cents, remainder, created_at, meta)
      VALUES ('paid', 'other', 100000000, 100, 0, ?, '{}')`).run(Date.now());
    const say = await postJson(h.baseUrl + '/api/say', { text: 'hello' });
    assert.equal(say.status, 200, say.raw);

    const driver = createSequenceDriver({
      id: 'oar-codex', continuationKey: 'codex', modelPrefix: 'codex',
      turns: [{ usage: { inputTokens: 1000, outputTokens: 200 } }],
    });
    const config = {
      dbPath: h.dbPath, tracesDir: h.tracesDir, socketPath: h.socketPath, settingsPath: h.settingsPath,
      actorId: 'root', sessionId: 'first-chat', env,
      harnessRegistry: createHarnessDriverRegistry({
        includeBuiltins: false, drivers: [{ driver, aliases: ['codex', 'codex-cli'] }],
      }),
    };
    // The same inbox item must stay pending for a paid API override.
    const paid = await runTurnLoop({ ...config, model: 'api:openai/gpt-5' });
    assert.equal(paid.workspaceBudgetBlocked, true);
    assert.equal(paid.ipcSent['turn.acquire'] ?? 0, 0);
    const result = await runTurnLoop(config);
    assert.equal(result.status, 'completed', result.reason);
    const row = h.db.raw.prepare("SELECT meta FROM messages_meta WHERE role = 'assistant'").get();
    const meta = JSON.parse(String(row?.meta));
    assert.equal(meta.engine, 'pool:codex');
    assert.equal(meta.billingMode, 'subscription_estimated');
    assert.equal(h.db.raw.prepare('SELECT COUNT(*) AS n FROM api_spend').get()?.n, 1);
  });
}

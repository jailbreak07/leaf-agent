import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { KernelClient, KernelServer, RetentionGc, openKernelDb } from '../../kernel/src/index.ts';
import {
  budgetDay,
  releaseWorkspaceBudgetReservation,
  reserveWorkspaceBudget,
  validBudget,
  workspaceBudget,
} from '../../store/src/index.ts';
import { GatewayRoStore } from '../src/ro-store.ts';
import { buildMonitorSpendAsync, clearMonitorSpendCache, SPEND_WINDOWS } from '../src/routes/monitor-spend.ts';
import { GatewayServer, startGateway } from '../src/server.ts';
import { fetchJson } from './helpers/http.ts';

interface QuotaPoolItem {
  id: string;
  name: string;
  provider?: string;
  used: number;
  limit: number;
  unit?: string;
  resetAt?: string;
}

interface SpendBreakdownItem {
  id: string;
  label: string;
  amountUsd: number;
  tokens?: number;
  sharePct?: number;
}

interface SpendDestinationItem {
  id: string;
  name: string;
  amountUsd: number;
  sharePct: number;
  runs?: number;
}

interface SpendQuotaPayload {
  window: string;
  totalUsd: number;
  billedCostCents?: number;
  lifetimeSpentCents?: number;
  byProject?: Array<{ id: string; billedCostCents: number }>;
  dailyAvgUsd?: number;
  currency?: string;
  updatedAt?: number;
  pools: QuotaPoolItem[];
  byActor: { actorId: string; billedCostCents: number }[];
  breakdown: SpendBreakdownItem[];
  destinations: SpendDestinationItem[];
}

describe('GET /api/monitor/spend (Console vNext S2)', () => {
  let tmpDir: string;
  let dbPath: string;
  let tracesDir: string;
  let uploadsDir: string;
  let settingsPath: string;
  let workRoot: string;
  let socketPath: string;
  let kernelDb: ReturnType<typeof openKernelDb>;
  let kernel: KernelServer;
  let kc: KernelClient;
  let gw: GatewayServer;
  let baseUrl: string;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-gw-monitor-spend-'));
    dbPath = path.join(tmpDir, 'state.db');
    tracesDir = path.join(tmpDir, 'traces');
    uploadsDir = path.join(tmpDir, 'uploads');
    settingsPath = path.join(tmpDir, 'settings.json');
    workRoot = path.join(tmpDir, 'work');
    socketPath = path.join(tmpDir, 'kernel.sock');
    fs.mkdirSync(workRoot, { recursive: true });

    kernelDb = openKernelDb(dbPath);
    kernel = new KernelServer(kernelDb, {
      socketPath,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
    });
    await kernel.start();
    kc = new KernelClient(socketPath);
    await kc.connect();

    gw = await startGateway({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      uploadsDir,
      settingsPath,
      socketPath,
      workFileRoots: [workRoot],
      availableModels: [
        'google/gemini-2.5-pro',
        'anthropic/claude-sonnet-4-5',
        'openai/gpt-5',
      ],
      defaultModel: 'google/gemini-2.5-pro',
      maxBodyBytes: 64 * 1024,
    });
    baseUrl = gw.address().url;
  });

  after(async () => {
    await gw.close();
    await kc.close();
    await kernel.close();
    kernelDb.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('returns 200 with empty Console vNext SpendQuotaPayload shape on empty DB', async () => {
    const res = await fetchJson<SpendQuotaPayload>(`${baseUrl}/api/monitor/spend?window=24h`);
    assert.equal(res.status, 200);
    assert.equal(res.body.window, '24h');
    assert.equal(res.body.totalUsd, 0);
    assert.equal(res.body.dailyAvgUsd, 0);
    assert.equal(res.body.currency, 'USD');
    assert.equal(typeof res.body.updatedAt, 'number');
    assert.deepEqual(res.body.pools, []);
    assert.deepEqual(res.body.breakdown, []);
    assert.deepEqual(res.body.destinations, []);
  });

  it('invalidates a hot spend response after provider and tombstone writes', async t => {
    const actorId = 'i5387:worker';
    const projectId = 'i5387:project';
    const now = Date.now();
    t.after(() => {
      // Delete the actor first so the trigger-created tombstone is removed by
      // the explicit cleanup below. Keep this test's durable rows isolated
      // from the rest of the shared real-stack fixture.
      kernelDb.raw.exec(`DELETE FROM actors WHERE id = '${actorId}'`);
      kernelDb.raw.exec(`DELETE FROM actor_spend_tombstones WHERE actor_id = '${actorId}'`);
      kernelDb.raw.exec(`DELETE FROM actor_spend_tombstones WHERE actor_id = '${actorId}:tomb'`);
      kernelDb.raw.exec(`DELETE FROM provider_spend_accounting WHERE accounting_id LIKE 'i5387:%'`);
      kernelDb.raw.exec(`DELETE FROM api_spend WHERE accounting_id LIKE 'i5387:%'`);
    });

    await kc.request({
      op: 'actor.upsert',
      actor: {
        id: actorId,
        kind: 'worker',
        name: 'I5387 worker',
        parentId: 'root',
        projectId,
        status: 'idle',
        model: 'google/gemini-2.5-pro',
        budgetCents: 100,
        workDir: workRoot,
      },
    });

    const warm = await fetchJson<SpendQuotaPayload>(`${baseUrl}/api/monitor/spend?window=all`);
    assert.equal(warm.status, 200);
    assert.equal(warm.body.billedCostCents, 0);
    assert.equal(warm.body.lifetimeSpentCents, 0);

    await kc.request({
      op: 'boundary.commit',
      boundary: {
        actorId,
        spendReconciliationOnly: true,
        actualCostCents: 13,
        spendItems: [{
          accountingId: 'i5387:provider',
          kind: 'discarded_stale',
          costCents: 13,
          inputTokens: 10,
          outputTokens: 2,
        }],
      },
    });

    const afterProvider = await fetchJson<SpendQuotaPayload>(`${baseUrl}/api/monitor/spend?window=all`);
    assert.equal(afterProvider.status, 200);
    assert.equal(afterProvider.body.billedCostCents, 13);
    assert.equal(afterProvider.body.lifetimeSpentCents, 13);

    kernelDb.raw.prepare(`INSERT INTO actor_spend_tombstones(actor_id, project_id, spent_cents, deleted_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(actor_id) DO UPDATE SET project_id = excluded.project_id,
        spent_cents = excluded.spent_cents, deleted_at = excluded.deleted_at`).run(
      `${actorId}:tomb`, projectId, 7, now,
    );

    const afterTombstone = await fetchJson<SpendQuotaPayload>(`${baseUrl}/api/monitor/spend?window=all`);
    assert.equal(afterTombstone.status, 200);
    assert.equal(afterTombstone.body.billedCostCents, 13);
    assert.equal(afterTombstone.body.lifetimeSpentCents, 20);
  });

  it('defaults missing or unknown window parameter gracefully to 24h', async () => {
    const missing = await fetchJson<SpendQuotaPayload>(`${baseUrl}/api/monitor/spend`);
    assert.equal(missing.status, 200);
    assert.equal(missing.body.window, '24h');

    const unknown = await fetchJson<SpendQuotaPayload>(
      `${baseUrl}/api/monitor/spend?window=not-a-window`,
    );
    assert.equal(unknown.status, 200);
    assert.equal(unknown.body.window, '24h');
  });

  it('preserves legacy zero-cost local prefixes without waiving paid, CLI or non-loopback rows', async t => {
    t.after(() => kernelDb.raw.exec("DELETE FROM messages_meta WHERE id LIKE 'local-spend:%'"));
    const insert = kernelDb.raw.prepare(`INSERT INTO messages_meta(id,actor_id,role,kind,cost_cents,created_at,meta)
      VALUES (?, 'root', 'assistant', 'assistant', ?, ?, ?)`);
    const add = (model: string, meta: object, cents = 0) => insert.run('local-spend:' + model, cents, Date.now(),
      JSON.stringify({ model, inputTokens: 10, billingMode: 'billed', ...meta }));
    add('lm_studio/chat', {});
    add('local/chat', {});
    add('legacy', { engine: 'LM_STUDIO' });
    add('vllm/loopback', { baseUrl: 'http://127.0.0.1:8000/v1' });
    add('ollama/paid', { engine: 'ollama' }, 1);
    add('custom/chat', { baseUrl: 'https://relay.example:11434/v1' });
    add('vllm/chat', { engine: 'vllm', baseUrl: 'http://192.168.1.10:8000/v1' });
    add('lm-studio/chat', { engine: 'lm-studio' });
    add('ollama', { engine: 'rt-ollama' });
    add('codex', { engine: 'pool:codex', billingMode: 'subscription_estimated' });
    const res = await fetchJson<{ byModel: { id: string; billingMode: string }[] }>(baseUrl + '/api/monitor/spend?window=24h');
    assert.equal(res.status, 200);
    const modes = new Map(res.body.byModel.map(row => [row.id, row.billingMode]));
    for (const id of ['lm_studio/chat', 'local/chat', 'legacy', 'vllm/loopback']) assert.equal(modes.get(id), 'local_free', id);
    for (const id of ['ollama/paid', 'custom/chat', 'vllm/chat', 'lm-studio/chat', 'ollama']) assert.equal(modes.get(id), 'billed', id);
    assert.equal(modes.get('codex'), 'subscription_estimated');
  });

  it('recovers legacy CLI placeholder rows only when the driver and pool agree', async t => {
    t.after(() => kernelDb.raw.exec("DELETE FROM messages_meta WHERE id LIKE 'legacy-cli:%'"));
    const insert = kernelDb.raw.prepare(`INSERT INTO messages_meta(id,actor_id,role,kind,cost_cents,created_at,meta)
      VALUES (?, 'root', 'assistant', 'assistant', 0, ?, ?)`);
    const add = (id: string, overrides: object) => insert.run('legacy-cli:' + id, Date.now(), JSON.stringify({
      model: 'mock/leaf-agent', driverId: 'oar-codex', engine: 'pool:codex', runtimeMode: 'codex-cli',
      inputTokens: 34_220, cacheReadTokens: 27_565, inputTokensIncludesCache: true, outputTokens: 307,
      ...overrides,
    }));
    add('real', {});
    add('mock', { driverId: 'mock' });
    add('other', { model: 'mock/test' });
    add('api', { engine: 'api:openai' });
    add('paid', { billingMode: 'billed' });
    const res = await fetchJson<{
      billingBreakdown: { subscriptionEstimated: object };
      budget: { subscriptionToday: object };
    }>(baseUrl + '/api/monitor/spend?window=24h');
    assert.equal(res.status, 200);
    const expected = { estimatedCents: 5, inputTokens: 34_220, outputTokens: 307 };
    assert.deepEqual(res.body.billingBreakdown.subscriptionEstimated, { ...expected, estimatedUsd: 0.05, turnCount: 1 });
    assert.deepEqual(res.body.budget.subscriptionToday, expected);
  });

  it('collapses persisted <cli>-cli/default rows into the CLI family bucket only when the engine matches', async t => {
    t.after(() => kernelDb.raw.exec("DELETE FROM messages_meta WHERE id LIKE 'cli-default:%'"));
    const insert = kernelDb.raw.prepare(`INSERT INTO messages_meta(id,actor_id,role,kind,cost_cents,created_at,meta)
      VALUES (?, 'root', 'assistant', 'assistant', 0, ?, ?)`);
    const now = Date.now();
    insert.run('cli-default:pool', now, JSON.stringify({
      model: 'codex-cli/default', driverId: 'oar-codex', engine: 'pool:codex', runtimeMode: 'codex-cli',
      inputTokens: 34_220, cacheReadTokens: 27_565, inputTokensIncludesCache: true, outputTokens: 307,
    }));
    insert.run('cli-default:mock', now, JSON.stringify({
      model: 'codex-cli/default', driverId: 'mock', engine: 'mock',
      inputTokens: 1_000, outputTokens: 100,
    }));
    const res = await fetchJson<{
      billingBreakdown: { subscriptionEstimated: object };
      byModel: { id: string; subscriptionEstimatedCents: number }[];
    }>(baseUrl + '/api/monitor/spend?window=24h');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.billingBreakdown.subscriptionEstimated, {
      estimatedCents: 5, estimatedUsd: 0.05, turnCount: 1, inputTokens: 34_220, outputTokens: 307,
    });
    assert.deepEqual(res.body.byModel.map(m => [m.id, m.subscriptionEstimatedCents]), [
      ['codex', 5],
      ['codex-cli/default', 0],
    ]);
  });

  it('keeps subscription tokens and estimates separate from calendar API budgets and window totals', async t => {
    t.after(() => kernelDb.raw.exec("DELETE FROM messages_meta WHERE id LIKE 'sub:%'"));
    const today = budgetDay();
    const insert = kernelDb.raw.prepare(`INSERT INTO messages_meta(id,actor_id,role,kind,cost_cents,created_at,meta)
      VALUES (?, 'worker', 'assistant', 'delegate', 0, ?, ?)`);
    const add = (id: string, ts: number, meta: object) => insert.run('sub:' + id, ts, JSON.stringify({
      billingMode: 'subscription_estimated', ...meta,
    }));
    add('codex', today, { subscriptionEstimatedCents: 1234, usage: {
      inputTokens: 24_295_463, cacheReadTokens: 23_957_570, inputTokensIncludesCache: true, outputTokens: 73_163,
    } });
    add('yesterday', today - 1, { subscriptionEstimatedCents: 5, inputTokens: 10, outputTokens: 1 });
    add('local', today, { billingMode: 'local_free', inputTokens: 2000 });
    add('api', today, { billingMode: 'billed', inputTokens: 3000 });
    const read = async (window: string) => (await fetchJson<{
      budget: ReturnType<typeof workspaceBudget> & { subscriptionToday: object };
      billedCostCents: number;
      billingBreakdown: { subscriptionEstimated: object };
    }>(`${baseUrl}/api/monitor/spend?window=${window}`)).body;
    for (const window of ['24h', '7d', 'all']) {
      const data = await read(window);
      assert.equal(data.billedCostCents, 0);
      assert.equal(data.budget.daily.spentCents, 0);
      assert.equal(data.budget.monthly.spentCents, 0);
      assert.deepEqual(data.budget.subscriptionToday, { estimatedCents: 1234, inputTokens: 24_295_463, outputTokens: 73_163 });
      if (window !== '24h') assert.deepEqual(data.billingBreakdown.subscriptionEstimated, {
        estimatedCents: 1239, estimatedUsd: 12.39, turnCount: 2, inputTokens: 24_295_473, outputTokens: 73_164,
      });
    }
    add('cost-only', today, { subscriptionEstimatedCents: 8 });
    add('tokens-only', today, { subscriptionEstimatedCents: 0, outputTokens: 42 });
    assert.deepEqual((await read('all')).budget.subscriptionToday, {
      estimatedCents: 1243, inputTokens: 24_295_463, outputTokens: 73_205,
    });
  });

  it('keeps deleted worker spend under its project in monitor history', async t => {
    const now = Date.now();
    t.after(() => {
      kernelDb.raw.exec("DELETE FROM messages_meta WHERE id = 'reaped:message'");
      kernelDb.raw.exec("DELETE FROM actors WHERE id IN ('reaped:worker', 'reaped:project')");
      kernelDb.raw.exec("DELETE FROM actor_spend_tombstones WHERE actor_id = 'reaped:worker'");
      clearMonitorSpendCache(kernelDb.raw);
    });
    kernelDb.raw.prepare(`INSERT INTO actors
      (id, kind, name, parent_id, project_id, status, model, budget_cents, spent_cents, updated_at)
      VALUES ('reaped:project', 'worker', 'Budget group', NULL, 'reaped:project', 'idle', 'x', -1, 0, ?)`)
      .run(now);
    kernelDb.raw.prepare(`INSERT INTO actors
      (id, kind, name, parent_id, project_id, status, model, budget_cents, spent_cents, updated_at)
      VALUES ('reaped:worker', 'worker', 'Budget worker', 'reaped:project', 'reaped:project', 'closed', 'x', -1, 40, ?)`)
      .run(now);
    kernelDb.raw.prepare(`INSERT INTO messages_meta
      (id, actor_id, role, kind, cost_cents, created_at, meta)
      VALUES ('reaped:message', 'reaped:worker', 'assistant', 'assistant', 40, ?, '{}')`).run(now);
    const gc = new RetentionGc(kernelDb, { terminalWorkerTtlMs: 1, workerBatchLimit: 10 });
    assert.deepEqual(gc.reapIdleWorkersInTx(now + 100).deletedWorkerIds, ['reaped:worker']);
    const ro = new GatewayRoStore({ dbPath, tracesDir });
    t.after(() => ro.close());
    const spend = await buildMonitorSpendAsync(ro, SPEND_WINDOWS.get('all')!);
    assert.equal(spend.totalCostCents, 40);
    assert.equal(spend.lifetimeSpentCents, 40);
    assert.equal(spend.byProject.find(p => p.id === 'reaped:project')?.billedCostCents, 40);
  });

  it('restores sub-cent remainders from retained api_spend rows after GC and cold Gateway restart', async t => {
    const now = Date.now();
    const actorIds = Array.from({ length: 100 }, (_, i) => `i5423:worker:${i}`);
    t.after(() => {
      kernelDb.raw.exec(`DELETE FROM actors WHERE id LIKE 'i5423:worker:%'`);
      kernelDb.raw.exec(`DELETE FROM actor_spend_tombstones WHERE actor_id LIKE 'i5423:worker:%'`);
      kernelDb.raw.exec(`DELETE FROM provider_spend_accounting WHERE accounting_id LIKE 'i5423:%'`);
      kernelDb.raw.exec(`DELETE FROM api_spend WHERE accounting_id LIKE 'i5423:%'`);
      clearMonitorSpendCache(kernelDb.raw);
    });

    const insertActor = kernelDb.raw.prepare(`INSERT INTO actors
      (id, kind, name, parent_id, project_id, status, model, budget_cents, spent_cents, updated_at)
      VALUES (?, 'worker', ?, 'root', ?, 'closed', 'google/gemini-2.5-pro', -1, 0, ?)`);
    for (let i = 0; i < actorIds.length; i += 1) {
      insertActor.run(actorIds[i], actorIds[i], i < 50 ? 'i5423:project04' : 'i5423:project06', now - 10_000);
    }

    for (let i = 0; i < actorIds.length; i += 1) {
      const actorId = actorIds[i]!;
      const microcents = i < 50 ? 400_000 : 600_000;
      const cents = i < 50 ? 0 : 1;
      await kc.request({
        op: 'boundary.commit',
        boundary: {
          actorId,
          spendReconciliationOnly: true,
          actualCostCents: cents,
          spendItems: [{
            accountingId: `i5423:${i}`,
            kind: 'main',
            costCents: cents,
            apiUsage: {
              costMicrocents: microcents,
              model: 'google/gemini-2.5-pro',
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
            },
          }],
        },
      });
    }
    // Make the just-committed terminal workers eligible for the same full GC
    // cycle used in production while retaining their api_spend rows.
    kernelDb.raw.prepare(`UPDATE actors SET updated_at = ? WHERE id LIKE 'i5423:worker:%'`).run(now - 10_000);
    const gc = new RetentionGc(kernelDb, { terminalWorkerTtlMs: 1, workerBatchLimit: 200 });
    const gcResult = await gc.runCycle(async (fn) => kernelDb.inTransaction(() => fn({ onCommit: () => {} })), now);
    assert.equal(gcResult.terminalWorkersDeleted, 100);

    await gw.close();
    gw = await startGateway({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      uploadsDir,
      settingsPath,
      socketPath,
      workFileRoots: [workRoot],
      availableModels: ['google/gemini-2.5-pro', 'anthropic/claude-sonnet-4-5', 'openai/gpt-5'],
      defaultModel: 'google/gemini-2.5-pro',
      maxBodyBytes: 64 * 1024,
    });
    baseUrl = gw.address().url;
    const res = await fetchJson<SpendQuotaPayload>(`${baseUrl}/api/monitor/spend?window=all`);
    assert.equal(res.status, 200);
    assert.equal(res.body.billedCostCents, 50);
    assert.equal(res.body.lifetimeSpentCents, 50);
    assert.deepEqual(
      res.body.byProject?.map((project) => [project.id, project.billedCostCents]).sort(),
      [['i5423:project04', 20], ['i5423:project06', 30]],
    );
  });

  it('counts provider-only spend once and enforces it in workspace budget', async t => {
    const now = Date.now();
    t.after(() => {
      kernelDb.raw.exec("DELETE FROM provider_spend_accounting WHERE accounting_id LIKE 'i5349:%'");
      kernelDb.raw.exec("DELETE FROM api_spend WHERE accounting_id = 'i5349:mirrored'");
      clearMonitorSpendCache(kernelDb.raw);
    });
    kernelDb.raw.prepare(`INSERT INTO provider_spend_accounting
      (accounting_id, actor_id, turn_id, lease_epoch, kind, cost_cents, input_tokens, output_tokens, created_at)
      VALUES ('i5349:provider-only', 'root', 'i5349:t1', 0, 'discarded_stale', 30, 10, 2, ?)`)
      .run(now);
    kernelDb.raw.prepare(`INSERT INTO provider_spend_accounting
      (accounting_id, actor_id, turn_id, lease_epoch, kind, cost_cents, input_tokens, output_tokens, created_at)
      VALUES ('i5349:mirrored', 'root', 'i5349:t2', 0, 'main', 7, 10, 2, ?)`)
      .run(now);
    kernelDb.raw.prepare(`INSERT INTO api_spend
      (accounting_id, actor_id, cost_microcents, cost_cents, remainder, created_at, meta)
      VALUES ('i5349:mirrored', 'root', 7000000, 7, 0, ?, '{"billingMode":"billed"}')`).run(now);
    const ro = new GatewayRoStore({ dbPath, tracesDir });
    t.after(() => ro.close());
    const spend = await buildMonitorSpendAsync(ro, SPEND_WINDOWS.get('all')!);
    assert.equal(spend.billedCostCents, 37);
    assert.equal(workspaceBudget(kernelDb.raw, { dailyBudgetCents: 35, monthlyBudgetCents: 35 }, now).daily.spentCents, 37);
    assert.equal(workspaceBudget(kernelDb.raw, { dailyBudgetCents: 35, monthlyBudgetCents: 35 }, now).daily.exceeded, true);
  });

  it('preserves window=all billed cost and token totals when RetentionGc prunes >30d unmirrored provider_spend_accounting rows', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-gc-provider-spend-preserve-'));
    const dbFile = path.join(dir, 'state.db');
    const trDir = path.join(dir, 'traces');
    fs.mkdirSync(trDir, { recursive: true });
    const kdb = openKernelDb(dbFile);
    const ro = new GatewayRoStore({ dbPath: dbFile, tracesDir: trDir });
    t.after(() => {
      ro.close();
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const now = 1_800_000_000_000;
    const dayMs = 86_400_000;
    const oldTs = now - 35 * dayMs;
    kdb.inTransaction(() => {
      kdb.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, budget_cents, spent_cents, updated_at)
           VALUES ('root', 'root', 'Primary', NULL, NULL, 'idle', 'openai/gpt-5', 100000, 42, ?)`,
        )
        .run(oldTs);
      kdb.raw
        .prepare(
          `INSERT INTO provider_spend_accounting (accounting_id, actor_id, turn_id, lease_epoch, kind, cost_cents, input_tokens, output_tokens, created_at)
           VALUES ('prov-old-unmirrored', 'root', 't-old-1', 1, 'discarded_stale', 42, 12000, 1500, ?)`,
        )
        .run(oldTs);
    });

    const beforeGc = await buildMonitorSpendAsync(ro, SPEND_WINDOWS.get('all')!, now);
    assert.equal(beforeGc.windowSpentCents, 42);
    assert.equal(beforeGc.billedCostCents, 42);
    assert.equal(beforeGc.lifetimeSpentCents, 42);
    assert.equal(beforeGc.tokens.inputTokens, 12_000);
    assert.equal(beforeGc.tokens.outputTokens, 1_500);

    const gc = new RetentionGc(kdb, { ledgerRetentionMs: 30 * dayMs });
    const gcRes = await gc.runCycle(async (fn) => kdb.inTransaction(() => fn({ onCommit: () => {} })), now);
    assert.equal(gcRes.providerSpendAccountingPruned, 1);
    assert.equal(
      (kdb.raw.prepare(`SELECT COUNT(*) AS n FROM provider_spend_accounting`).get() as { n: number }).n,
      0,
    );

    const afterGc = await buildMonitorSpendAsync(ro, SPEND_WINDOWS.get('all')!, now);
    assert.equal(afterGc.windowSpentCents, beforeGc.windowSpentCents);
    assert.equal(afterGc.billedCostCents, beforeGc.billedCostCents);
    assert.equal(afterGc.lifetimeSpentCents, beforeGc.lifetimeSpentCents);
    assert.equal(afterGc.tokens.inputTokens, beforeGc.tokens.inputTokens);
    assert.equal(afterGc.tokens.outputTokens, beforeGc.tokens.outputTokens);
    assert.deepEqual(afterGc.byActor, beforeGc.byActor);
    assert.deepEqual(afterGc.byModel, beforeGc.byModel);
  });

  it('pages provider spend past superseded rows and reuses GC totals on append', async t => {
    const now = Date.now();
    const old = now - 2 * 86_400_000;
    const db = kernelDb.raw;
    const ro = new GatewayRoStore({ dbPath, tracesDir });
    t.after(() => {
      ro.close();
      db.exec(`DELETE FROM messages_meta WHERE id = 'i5477:reply';
        DELETE FROM provider_spend_accounting WHERE accounting_id LIKE 'i5477:%';
        DELETE FROM actor_spend_tombstones WHERE actor_id LIKE 'i5477:%';
        DELETE FROM api_spend WHERE accounting_id LIKE 'i5477:%';`);
    });
    const insert = db.prepare(`INSERT INTO provider_spend_accounting
      (accounting_id, actor_id, turn_id, lease_epoch, kind, cost_cents, created_at)
      VALUES (?, 'i5477:worker:1000', ?, 0, 'main', ?, ?)`);
    kernelDb.inTransaction(() => {
      const tombstone = db.prepare(`INSERT INTO actor_spend_tombstones
        (actor_id, project_id, spent_cents, deleted_at) VALUES (?, 'i5477:project', 1, ?)`);
      for (let i = 0; i <= 1_000; ++i) tombstone.run(`i5477:worker:${i}`, old);
      db.prepare(`INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, cost_cents, created_at, meta)
        VALUES ('i5477:reply', 'i5477:worker:1000', 'covered', 'assistant', 'assistant', 1, ?, '{}')`).run(now);
      // All rows in the first page are covered by the same reply. The next
      // page starts at the same millisecond and must still be visited.
      for (let i = 0; i < 1_000; ++i) insert.run(`i5477:${i}`, 'covered', 1, now);
      insert.run('i5477:visible', 'today', 2, now);
      insert.run('i5477:old', 'yesterday', 4, old);
    });

    let tombstonePages = 0;
    let providerRows = 0;
    const prepare = ro.db.prepare.bind(ro.db);
    ro.db.prepare = (sql: string) => {
      const stmt = prepare(sql);
      const tombstone = /FROM actor_spend_tombstones t\b/.test(sql);
      if (tombstone || /FROM provider_spend_accounting p\s+WHERE/.test(sql) && /AS ext/.test(sql)) {
        const all = stmt.all.bind(stmt);
        stmt.all = (...params: Parameters<typeof all>) => {
          const rows = all(...params);
          assert.ok(rows.length <= 1_000);
          if (tombstone) tombstonePages++;
          else providerRows += rows.length;
          return rows;
        };
      }
      return stmt;
    };

    const read = (window: string) => buildMonitorSpendAsync(ro, SPEND_WINDOWS.get(window)!, now);
    const today = await read('24h');
    assert.equal(today.billedCostCents, 3);
    assert.equal(today.lifetimeSpentCents, 1_001);
    assert.equal(today.byProject.find(p => p.id === 'i5477:project')?.billedCostCents, 3);
    assert.equal(tombstonePages, 2);
    assert.equal(providerRows, 1_001);
    insert.run('i5477:append', 'late', 8, now - 1);
    assert.equal((await read('24h')).billedCostCents, 11);
    assert.equal(providerRows, 1_002);
    assert.equal((await read('7d')).billedCostCents, 15);
    assert.equal(providerRows, 1_003);
    assert.equal(tombstonePages, 2);

    // A late debit for a deleted worker changes its retained remainder.
    const api = db.prepare(`INSERT INTO api_spend
      (accounting_id, actor_id, cost_microcents, cost_cents, remainder, created_at, meta)
      VALUES (?, ?, 400000, 0, 400000, ?, '{}')`);
    api.run('i5477:a', 'i5477:worker:0', old);
    api.run('i5477:b', 'i5477:worker:1', old);
    assert.equal((await read('24h')).lifetimeSpentCents, 1_002);
    clearMonitorSpendCache(ro.db);
    const all = await read('all');
    assert.equal(all.billedCostCents, 15.8);
    assert.equal(all.lifetimeSpentCents, 1_002);
  });

  it('refreshes a hot HTTP response on edits below each rowid ceiling', async t => {
    const db = kernelDb.raw;
    t.after(() => db.exec(`
      DELETE FROM messages_meta WHERE id LIKE 'i5477-edit:%';
      DELETE FROM provider_spend_accounting WHERE accounting_id LIKE 'i5477-edit:%';
      DELETE FROM api_spend WHERE accounting_id LIKE 'i5477-edit:%';
      DELETE FROM actor_spend_tombstones WHERE actor_id LIKE 'i5477-edit:%';
    `));
    const now = Date.now();
    db.exec(`
      INSERT INTO messages_meta (id, actor_id, role, kind, cost_cents, created_at, meta) VALUES
        ('i5477-edit:m1', 'i5477-edit:w1', 'assistant', 'assistant', 1, ${now}, '{}'),
        ('i5477-edit:m2', 'i5477-edit:w2', 'assistant', 'assistant', 2, ${now}, '{}');
      INSERT INTO api_spend (accounting_id, actor_id, cost_microcents, cost_cents, remainder, created_at, meta) VALUES
        ('i5477-edit:a1', 'i5477-edit:w1', 3000000, 3, 0, ${now}, '{}'),
        ('i5477-edit:a2', 'i5477-edit:w2', 4000000, 4, 0, ${now}, '{}');
      INSERT INTO provider_spend_accounting (accounting_id, actor_id, turn_id, lease_epoch, kind, cost_cents, created_at) VALUES
        ('i5477-edit:p1', 'i5477-edit:w1', 't1', 0, 'main', 5, ${now}),
        ('i5477-edit:p2', 'i5477-edit:w2', 't2', 0, 'main', 6, ${now});
      INSERT INTO actor_spend_tombstones (actor_id, project_id, spent_cents, deleted_at) VALUES
        ('i5477-edit:w1', 'one', 7, ${now}), ('i5477-edit:w2', 'two', 8, ${now});
    `);
    const read = async () => {
      const result = await fetchJson<SpendQuotaPayload>(`${baseUrl}/api/monitor/spend?window=24h`);
      assert.equal(result.status, 200);
      return result.body;
    };
    assert.equal((await read()).billedCostCents, 21);
    db.exec("UPDATE messages_meta SET cost_cents = 11 WHERE id = 'i5477-edit:m1'");
    assert.equal((await read()).billedCostCents, 31);
    kernelDb.inTransaction(() => {
      db.exec(`UPDATE api_spend SET cost_microcents = 13000000 WHERE accounting_id = 'i5477-edit:a1';
        INSERT INTO api_spend VALUES ('i5477-edit:a3', 'i5477-edit:w1', 9000000, 9, 0, ${now}, '{}')`);
    });
    assert.equal((await read()).billedCostCents, 50);
    db.exec("DELETE FROM provider_spend_accounting WHERE accounting_id = 'i5477-edit:p1'");
    assert.equal((await read()).billedCostCents, 45);
    // A same-length project change is invisible to a length-based checksum.
    db.exec("UPDATE actor_spend_tombstones SET project_id = 'new' WHERE actor_id = 'i5477-edit:w1'");
    const moved = await read();
    assert.equal(moved.byProject?.find(p => p.id === 'new')?.billedCostCents, 33);
    assert.equal(moved.lifetimeSpentCents, 15);
    db.exec("DELETE FROM actor_spend_tombstones WHERE actor_id = 'i5477-edit:w1'");
    assert.equal((await read()).lifetimeSpentCents, 8);
  });

  it('serializes concurrent window expansion over one shared spend index', async t => {
    const fixedNow = Date.now();
    t.after(() => {
      kernelDb.raw.exec("DELETE FROM messages_meta WHERE id LIKE 'i5361:%'");
      clearMonitorSpendCache(kernelDb.raw);
    });
    const insert = kernelDb.raw.prepare(`INSERT INTO messages_meta
      (id, actor_id, role, kind, cost_cents, created_at, meta)
      VALUES (?, 'root', 'assistant', 'assistant', 1, ?, '{}')`);
    insert.run('i5361:today', fixedNow);
    const old = fixedNow - 2 * 86_400_000;
    for (let i = 0; i < 1_100; i += 1) insert.run(`i5361:old:${i}`, old + i);
    const ro = new GatewayRoStore({ dbPath, tracesDir });
    t.after(() => ro.close());
    clearMonitorSpendCache(ro.db);
    assert.equal((await buildMonitorSpendAsync(ro, SPEND_WINDOWS.get('24h')!, fixedNow)).billedCostCents, 1);
    const [seven, thirty] = await Promise.all([
      buildMonitorSpendAsync(ro, SPEND_WINDOWS.get('7d')!, fixedNow),
      buildMonitorSpendAsync(ro, SPEND_WINDOWS.get('30d')!, fixedNow),
    ]);
    assert.equal(seven.billedCostCents, 1_101);
    assert.equal(thirty.billedCostCents, 1_101);
    assert.equal((await buildMonitorSpendAsync(ro, SPEND_WINDOWS.get('all')!, fixedNow)).billedCostCents, 1_101);
  });

  it('resets only the daily subscription subtotal at Beijing midnight in the incremental all-time cache', async t => {
    const ro = new GatewayRoStore({ dbPath, tracesDir });
    t.after(() => {
      ro.close();
      kernelDb.raw.exec("DELETE FROM messages_meta WHERE id LIKE 'rollover:%'");
    });
    const midnight = Date.UTC(2026, 11, 20, 16);
    let now = midnight - 1;
    t.mock.method(Date, 'now', () => now);
    const insert = kernelDb.raw.prepare(`INSERT INTO messages_meta(id,actor_id,role,kind,cost_cents,created_at,meta)
      VALUES (?, 'root', 'assistant', 'assistant', 0, ?, ?)`);
    const read = () => buildMonitorSpendAsync(ro, SPEND_WINDOWS.get('all')!, now);
    const meta = JSON.stringify({ billingMode: 'subscription_estimated', subscriptionEstimatedCents: 0.3, inputTokens: 100 });
    insert.run('rollover:1', now, meta);
    assert.equal((await read()).subscriptionToday.inputTokens, 100);
    now = midnight;
    assert.equal((await read()).subscriptionToday.inputTokens, 0);
    insert.run('rollover:2', now, meta);
    const after = await read();
    assert.equal(after.subscriptionEstimatedCents, 0.6);
    assert.deepEqual(after.subscriptionToday, { estimatedCents: 0.3, inputTokens: 100, outputTokens: 0 });
    assert.equal(after.billedCostCents, 0);
  });

  // Record the model at the time of each charge for destination and pagination checks.
  function addModelSnapshots() {
    kernelDb.raw.exec(`INSERT INTO messages_meta(id, actor_id, kind, role, meta, cost_cents, created_at)
      SELECT 'snap:' || id, id, 'assistant', 'assistant', json_object('model', model), spent_cents, updated_at
      FROM actors WHERE spent_cents > 0`);
  }

  it('aggregates populated ledger rows across 24h, 7d, 30d, and all windows with exact contract', async t => {
    t.after(() => kernelDb.raw.exec("DELETE FROM messages_meta WHERE id LIKE 'snap:%'"));
    const now = Date.now();
    const hourMs = 60 * 60 * 1000;
    const dayMs = 24 * hourMs;

    const insertActor = kernelDb.raw.prepare(
      `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    // Project actors (define project names + budgets)
    insertActor.run(
      'proj-console',
      'worker',
      'Console vNext',
      null,
      'proj-console',
      'idle',
      'google/gemini-2.5-pro',
      null,
      5000, // $50.00 budget
      1120, // $11.20 spent within 24h
      now - 2 * hourMs,
    );
    insertActor.run(
      'proj-kernel',
      'worker',
      'Leaf Kernel',
      null,
      'proj-kernel',
      'idle',
      'anthropic/claude-sonnet-4-5',
      null,
      2000, // $20.00 budget
      722, // $7.22 spent 3 days ago (in 7d, 30d, all; outside 24h)
      now - 3 * dayMs,
    );
    insertActor.run(
      'worker-old-15d',
      'worker',
      'Worker 15d',
      'proj-console',
      'proj-console',
      'exited',
      'openai/gpt-5',
      null,
      -1,
      1500, // $15.00 spent 15 days ago (in 30d, all; outside 7d)
      now - 15 * dayMs,
    );
    insertActor.run(
      'worker-ancient-45d',
      'worker',
      'Worker 45d',
      'proj-kernel',
      'proj-kernel',
      'exited',
      'openai/gpt-5',
      null,
      -1,
      4000, // $40.00 spent 45 days ago (only in all)
      now - 45 * dayMs,
    );

    addModelSnapshots();
    // 24h window: only proj-console ($11.20)
    const r24h = await fetchJson<SpendQuotaPayload>(`${baseUrl}/api/monitor/spend?window=24h`);
    assert.equal(r24h.status, 200);
    assert.equal(r24h.body.window, '24h');
    assert.equal(r24h.body.currency, 'USD');
    assert.equal(r24h.body.totalUsd, 11.2);
    assert.deepEqual(r24h.body.byActor, [{ actorId: 'proj-console', billedCostCents: 1120 }]);
    assert.equal(r24h.body.dailyAvgUsd, 11.2);
    assert.equal(typeof r24h.body.updatedAt, 'number');

    // Pools come from ledger project budgets (> 0)
    assert.equal(r24h.body.pools.length, 2);
    const consolePool = r24h.body.pools.find((p) => p.name === 'Console vNext');
    const kernelPool = r24h.body.pools.find((p) => p.name === 'Leaf Kernel');
    assert.ok(consolePool, 'expected Console vNext quota pool');
    assert.ok(kernelPool, 'expected Leaf Kernel quota pool');
    assert.equal(consolePool.limit, 50);
    assert.equal(consolePool.used, 26.2); // 11.20 + 15.00 total ledger spend in proj-console
    assert.equal(consolePool.unit, 'USD');
    assert.equal(kernelPool.limit, 20);
    assert.equal(kernelPool.used, 47.22); // 7.22 + 40.00 total ledger spend in proj-kernel

    // Breakdown in 24h: only Console vNext ($11.20, 100%)
    assert.equal(r24h.body.breakdown.length, 1);
    assert.equal(r24h.body.breakdown[0]!.label, 'Console vNext');
    assert.equal(r24h.body.breakdown[0]!.amountUsd, 11.2);
    assert.equal(r24h.body.breakdown[0]!.sharePct, 100);

    // Destinations in 24h: only google/gemini-2.5-pro ($11.20, 100%)
    assert.equal(r24h.body.destinations.length, 1);
    assert.equal(r24h.body.destinations[0]!.name, 'google/gemini-2.5-pro');
    assert.equal(r24h.body.destinations[0]!.amountUsd, 11.2);
    assert.equal(r24h.body.destinations[0]!.sharePct, 100);

    // 7d window: proj-console ($11.20) + proj-kernel ($7.22) = $18.42
    const r7d = await fetchJson<SpendQuotaPayload>(`${baseUrl}/api/monitor/spend?window=7d`);
    assert.equal(r7d.status, 200);
    assert.equal(r7d.body.window, '7d');
    assert.equal(r7d.body.totalUsd, 18.42);
    assert.equal(r7d.body.dailyAvgUsd, Math.round((18.42 / 7) * 100) / 100);
    assert.equal(r7d.body.breakdown.length, 2);
    assert.equal(r7d.body.breakdown[0]!.label, 'Console vNext');
    assert.equal(r7d.body.breakdown[0]!.amountUsd, 11.2);
    assert.equal(r7d.body.breakdown[0]!.sharePct, 60.8);
    assert.equal(r7d.body.breakdown[1]!.label, 'Leaf Kernel');
    assert.equal(r7d.body.breakdown[1]!.amountUsd, 7.22);
    assert.equal(r7d.body.breakdown[1]!.sharePct, 39.2);
    assert.equal(r7d.body.destinations.length, 2);
    assert.equal(r7d.body.destinations[0]!.name, 'google/gemini-2.5-pro');
    assert.equal(r7d.body.destinations[1]!.name, 'anthropic/claude-sonnet-4-5');

    // 30d window: $11.20 + $7.22 + $15.00 = $33.42
    const r30d = await fetchJson<SpendQuotaPayload>(`${baseUrl}/api/monitor/spend?window=30d`);
    assert.equal(r30d.status, 200);
    assert.equal(r30d.body.window, '30d');
    assert.equal(r30d.body.totalUsd, 33.42);
    assert.equal(r30d.body.dailyAvgUsd, Math.round((33.42 / 30) * 100) / 100);
    assert.equal(r30d.body.destinations.length, 3);

    // all window: $11.20 + $7.22 + $15.00 + $40.00 = $73.42
    const rAll = await fetchJson<SpendQuotaPayload>(`${baseUrl}/api/monitor/spend?window=all`);
    assert.equal(rAll.status, 200);
    assert.equal(rAll.body.window, 'all');
    assert.equal(rAll.body.totalUsd, 73.42);
    assert.ok(typeof rAll.body.dailyAvgUsd === 'number' && rAll.body.dailyAvgUsd > 0);
    assert.equal(rAll.body.breakdown.length, 2);
    assert.equal(rAll.body.breakdown[0]!.label, 'Leaf Kernel');
    assert.equal(rAll.body.breakdown[0]!.amountUsd, 47.22);
    assert.equal(rAll.body.breakdown[1]!.label, 'Console vNext');
    assert.equal(rAll.body.breakdown[1]!.amountUsd, 26.2);

    // ETag / response-cache support (domain 'monitor')
    const etag = r24h.headers.get('etag');
    assert.ok(etag, 'expected ETag header from sendCachedJson');
    const cached = await fetch(`${baseUrl}/api/monitor/spend?window=24h`, {
      headers: { 'If-None-Match': etag },
    });
    assert.equal(cached.status, 304);
  });

  it('normalizes Object.prototype property names (toString, constructor, __proto__) safely to 24h', async () => {
    for (const protoKey of ['toString', 'constructor', '__proto__']) {
      const res = await fetchJson<SpendQuotaPayload>(
        `${baseUrl}/api/monitor/spend?window=${encodeURIComponent(protoKey)}`,
      );
      assert.equal(res.status, 200, `expected 200 for ?window=${protoKey}`);
      assert.equal(res.body.window, '24h', `expected window=24h for ?window=${protoKey}`);
      assert.equal(res.body.currency, 'USD');
      assert.equal(typeof res.body.totalUsd, 'number');
      assert.equal(typeof res.body.dailyAvgUsd, 'number');
      assert.equal(typeof res.body.updatedAt, 'number');
      assert.ok(Array.isArray(res.body.pools));
      assert.ok(Array.isArray(res.body.breakdown));
      assert.ok(Array.isArray(res.body.destinations));
    }
  });

  it('aggregates >1050 actors accurately with zero 1000-row truncation', async t => {
    t.after(() => kernelDb.raw.exec("DELETE FROM messages_meta WHERE id LIKE 'snap:%'"));
    const now = Date.now();
    const actorCount = 1060;
    const spentPerActorCents = 10; // $0.10 each -> $106.00 across 1060 actors

    kernelDb.raw.exec('DELETE FROM actors');
    const insertActor = kernelDb.raw.prepare(
      `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    kernelDb.raw.exec('BEGIN');
    try {
      insertActor.run(
        'proj-scale',
        'worker',
        'Scale Project',
        null,
        'proj-scale',
        'idle',
        'google/gemini-2.5-pro',
        null,
        20000, // $200.00 budget
        0,
        now,
      );
      for (let i = 0; i < actorCount; i += 1) {
        insertActor.run(
          `worker-scale-${i}`,
          'worker',
          `Worker ${i}`,
          'proj-scale',
          'proj-scale',
          'exited',
          i % 2 === 0 ? 'google/gemini-2.5-pro' : 'openai/gpt-5',
          null,
          -1,
          spentPerActorCents,
          now - i * 1000,
        );
      }
      kernelDb.raw.exec('COMMIT');
    } catch (err) {
      kernelDb.raw.exec('ROLLBACK');
      throw err;
    }

    addModelSnapshots();
    const expectedTotalUsd = Math.round(((actorCount * spentPerActorCents) / 100) * 100) / 100;
    const expectedHalfUsd = Math.round((((actorCount / 2) * spentPerActorCents) / 100) * 100) / 100;

    const rAll = await fetchJson<SpendQuotaPayload>(`${baseUrl}/api/monitor/spend?window=all`);
    assert.equal(rAll.status, 200);
    assert.equal(rAll.body.window, 'all');
    assert.equal(rAll.body.totalUsd, expectedTotalUsd);
    assert.equal(rAll.body.breakdown.length, 1);
    assert.equal(rAll.body.breakdown[0]!.id, 'proj-scale');
    assert.equal(rAll.body.breakdown[0]!.label, 'Scale Project');
    assert.equal(rAll.body.breakdown[0]!.amountUsd, expectedTotalUsd);
    assert.equal(rAll.body.breakdown[0]!.sharePct, 100);

    assert.equal(rAll.body.pools.length, 1);
    assert.equal(rAll.body.pools[0]!.name, 'Scale Project');
    assert.equal(rAll.body.pools[0]!.used, expectedTotalUsd);
    assert.equal(rAll.body.pools[0]!.limit, 200);

    assert.equal(rAll.body.destinations.length, 2);
    for (const dest of rAll.body.destinations) {
      assert.equal(dest.amountUsd, expectedHalfUsd);
      assert.equal(dest.sharePct, 50);
    }

    const r24h = await fetchJson<SpendQuotaPayload>(`${baseUrl}/api/monitor/spend?window=24h`);
    assert.equal(r24h.status, 200);
    assert.equal(r24h.body.totalUsd, expectedTotalUsd);
  });

  it('persists workspace limits, gates new messages at the limit and clears without waiting for the chart cache', async () => {
    for (const value of [NaN, Infinity, -Infinity]) assert.equal(validBudget(value), false);
    const initial = await fetchJson<{ settings: Record<string, unknown> }>(`${baseUrl}/api/settings`);
    assert.equal(initial.body.settings.dailyBudgetCents, null);
    assert.equal(initial.body.settings.monthlyBudgetCents, null);
    const write = (data: unknown) => fetchJson(`${baseUrl}/api/settings`, {
      method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data),
    });
    const say = () => fetchJson(`${baseUrl}/api/say`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: 'test' }),
    });
    const quota = async () => (await fetchJson<{ budget: ReturnType<typeof workspaceBudget> }>(
      `${baseUrl}/api/monitor/spend?window=24h`,
    )).body.budget;
    assert.equal((await quota()).daily.limitCents, null);
    for (const value of [-1, 0, 1.5, 'NaN', '10', false, 100_000_001]) {
      assert.equal((await write({ settings: { dailyBudgetCents: 10, monthlyBudgetCents: value } })).status, 400);
    }
    assert.equal((await write({ key: 'dailyBudgetCents', value: -1 })).status, 400);
    assert.equal((await write({ settings: { dailyBudgetCents: 90, monthlyBudgetCents: 100 } })).status, 200);
    assert.equal(JSON.parse(fs.readFileSync(settingsPath, 'utf8')).dailyBudgetCents, 90);
    const settings = await fetchJson<{ settings: Record<string, unknown> }>(`${baseUrl}/api/settings`);
    assert.equal(settings.body.settings.monthlyBudgetCents, 100);
    kernelDb.raw.prepare(`INSERT INTO messages_meta(id,actor_id,role,kind,cost_cents,created_at)
      VALUES ('api','worker','assistant','delegate',90,?), ('ignore','worker','user','note',1000,?)`).run(Date.now(), Date.now());
    const budget = await quota();
    assert.deepEqual(budget.daily, {
      spentCents: 90,
      inFlightCents: 0,
      effectiveCents: 90,
      limitCents: 90,
      percent: 100,
      exceeded: true,
      warning: false,
    });
    assert.equal(budget.monthly.warning, true);
    assert.match(gw.adapters.workspaceBudgetBlock!()!, /每日 API 预算上限/);
    assert.equal((await say()).status, 409);
    assert.equal((await write({ key: 'dailyBudgetCents', value: null })).status, 200);
    assert.equal((await quota()).daily.limitCents, null);
    assert.equal((await write({ settings: { monthlyBudgetCents: null } })).status, 200);
    assert.equal((await quota()).monthly.limitCents, null);
    assert.equal(gw.adapters.workspaceBudgetBlock!(), null);
    assert.equal((await say()).status, 200);
  });

  it('resets daily and monthly spend at Beijing midnight without including future charges', () => {
    const now = Date.UTC(2024, 1, 29, 16);
    const limits = { dailyBudgetCents: 10, monthlyBudgetCents: 20 };
    const add = kernelDb.raw.prepare(`INSERT INTO messages_meta(id,actor_id,role,kind,cost_cents,created_at)
      VALUES (?, 'root', 'assistant', 'assistant', 12, ?)`);
    add.run('yesterday', now - 86400_001);
    add.run('today', now - 1);
    add.run('tomorrow', now);
    const before = workspaceBudget(kernelDb.raw, limits, now - 1);
    assert.equal(before.daily.percent, 120);
    assert.equal(before.monthly.spentCents, 24);
    assert.equal(before.monthly.exceeded, true);
    const after = workspaceBudget(kernelDb.raw, limits, now);
    assert.equal(after.daily.spentCents, 12);
    assert.equal(after.monthly.spentCents, 12);
    assert.equal(after.monthly.exceeded, false);
  });

  it('preserves sub-cent USD precision across totals, breakdown, destinations, dailyAvg, and pools, and invalidates cache on in-flight reservation changes', async t => {
    const now = Date.now();
    t.after(async () => {
      kernelDb.raw.exec('DELETE FROM workspace_budget_reservations');
      kernelDb.raw.exec("DELETE FROM api_spend WHERE accounting_id LIKE 'i5061:%'");
      kernelDb.raw.exec("DELETE FROM actors WHERE id = 'subcent-group'");
      await fetchJson(`${baseUrl}/api/settings`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ settings: { dailyBudgetCents: null, monthlyBudgetCents: null } }),
      });
    });

    kernelDb.raw.exec('DELETE FROM messages_meta');
    kernelDb.raw.exec('DELETE FROM api_spend');
    kernelDb.raw.exec('DELETE FROM actors');
    kernelDb.raw.prepare(
      `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
       VALUES ('subcent-group', 'worker', 'Subcent Proj', NULL, 'subcent-group', 'idle', 'gpt-4o-mini', NULL, 5000, 0, ?)`,
    ).run(now);
    kernelDb.raw.prepare(
      `INSERT INTO api_spend (accounting_id, actor_id, cost_microcents, cost_cents, remainder, created_at, meta)
       VALUES ('subcent:charge', 'subcent-group', 300000, 0, 300000, ?, ?)`,
    ).run(now, JSON.stringify({ billingMode: 'billed', model: 'gpt-4o-mini', issueId: 'I5061', inputTokens: 1000, outputTokens: 100 }));

    assert.equal(
      (await fetchJson(`${baseUrl}/api/settings`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ settings: { dailyBudgetCents: 1, monthlyBudgetCents: null } }),
      })).status,
      200,
    );

    const r24h = await fetchJson<{
      totalUsd: number;
      billedUsd: number;
      billedCostCents: number;
      dailyAvgUsd: number;
      billingBreakdown: { apiBilled: { costCents: number; usd: number; turnCount: number } };
      breakdown: { id: string; amountUsd: number; sharePct: number }[];
      destinations: { id: string; amountUsd: number; sharePct: number }[];
      pools: { id: string; used: number; limit: number }[];
      budget: ReturnType<typeof workspaceBudget>;
    }>(`${baseUrl}/api/monitor/spend?window=24h`);
    assert.equal(r24h.status, 200);
    assert.equal(r24h.body.billedCostCents, 0.3);
    assert.equal(r24h.body.totalUsd, 0.003);
    assert.equal(r24h.body.billedUsd, 0.003);
    assert.equal(r24h.body.billingBreakdown.apiBilled.costCents, 0.3);
    assert.equal(r24h.body.billingBreakdown.apiBilled.usd, 0.003);
    assert.equal(r24h.body.dailyAvgUsd, 0.003);
    assert.equal(r24h.body.breakdown[0]?.amountUsd, 0.003);
    assert.equal(r24h.body.destinations[0]?.amountUsd, 0.003);
    assert.equal(r24h.body.pools[0]?.used, 0.003);
    assert.equal(r24h.body.budget.daily.spentCents, 0.3);
    assert.equal(r24h.body.budget.daily.inFlightCents, 0);
    assert.equal(r24h.body.budget.daily.percent, 30);

    const r7d = await fetchJson<{ totalUsd: number; dailyAvgUsd: number }>(`${baseUrl}/api/monitor/spend?window=7d`);
    assert.equal(r7d.status, 200);
    assert.equal(r7d.body.totalUsd, 0.003);
    assert.equal(r7d.body.dailyAvgUsd, Math.round((0.003 / 7) * 1e6) / 1e6);

    // Reserve budget in-memory while 24h response cache is warm -> /api/monitor/spend must immediately reflect inFlightCents.
    kernelDb.raw.exec("DELETE FROM api_spend WHERE accounting_id = 'subcent:charge'");
    assert.equal(
      (await fetchJson(`${baseUrl}/api/settings`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ settings: { dailyBudgetCents: 25, monthlyBudgetCents: null } }),
      })).status,
      200,
    );
    const warm = await fetchJson<{ budget: ReturnType<typeof workspaceBudget> }>(`${baseUrl}/api/monitor/spend?window=24h`);
    assert.equal(warm.body.budget.daily.inFlightCents, 0);
    assert.equal(warm.body.budget.daily.exceeded, false);

    const res = reserveWorkspaceBudget(kernelDb.raw, { dailyBudgetCents: 25 }, {
      reservationId: 'i5061-live',
      reserveCents: 25,
      billingMode: 'billed',
    });
    assert.equal(res.ok, true);

    const during = await fetchJson<{ budget: ReturnType<typeof workspaceBudget> }>(`${baseUrl}/api/monitor/spend?window=24h`);
    assert.equal(during.body.budget.daily.spentCents, 0);
    assert.equal(during.body.budget.daily.inFlightCents, 25);
    assert.equal(during.body.budget.daily.effectiveCents, 25);
    assert.equal(during.body.budget.daily.percent, 100);
    assert.equal(during.body.budget.daily.exceeded, true);

    assert.equal(releaseWorkspaceBudgetReservation(kernelDb.raw, 'i5061-live'), true);
    const afterRelease = await fetchJson<{ budget: ReturnType<typeof workspaceBudget> }>(`${baseUrl}/api/monitor/spend?window=24h`);
    assert.equal(afterRelease.body.budget.daily.inFlightCents, 0);
    assert.equal(afterRelease.body.budget.daily.exceeded, false);
  });
});

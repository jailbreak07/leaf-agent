import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { openKernelDb, type KernelDb } from '../../kernel/src/index.ts';
import { SCHEMA_VERSION } from '../../kernel/src/store/schema.ts';
import { EventLoopDelayTracker } from '../../platform/src/index.ts';
import { CLOSED_ISSUE_SQL } from '../../store/src/index.ts';
import { GatewayRoStore } from '../src/ro-store.ts';
import type { RouteContext } from '../src/routes/context.ts';
import {
  buildMonitorSpendAsync,
  clearMonitorSpendCache,
  SPEND_WINDOWS,
} from '../src/routes/monitor-spend.ts';
import {
  clearResourcesCache,
  collectResourcesTelemetry,
  defaultReadDarwinAvailableMem,
  defaultSampleProcesses,
  defaultStatfs,
  RESOURCES_CACHE_TTL_MS,
  type ExecProbeFn,
  type ResourceMetric,
  type ResourcesTelemetryProbes,
} from '../src/routes/resources.ts';
import { GatewayServer } from '../src/server.ts';
import { fetchJson } from './helpers/http.ts';
import { createTestRouteContext } from './helpers/route-context.ts';
import { startGatewayStack, type GatewayStackHandle } from './helpers/stack.ts';
import { makeTmpDir } from './helpers/tmp.ts';

function explainDetails(
  db: DatabaseSync,
  sql: string,
  params: Array<string | number> = [],
): string {
  const rows = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>;
  return rows.map((r) => r.detail).join('\n');
}

interface SpendPool {
  id: string;
  name: string;
  used: number;
  limit: number;
  unit?: string;
  unlimited?: boolean;
  budgetCents?: number | null;
}

interface MonitorSpendPayload {
  window: string;
  totalUsd: number;
  windowSpentCents: number;
  lifetimeSpentCents: number;
  lifetimeUsd: number;
  totalBudgetCents: number;
  totalBudgetUsd: number;
  unlimitedPoolCount: number;
  dailyAvgUsd: number;
  currency: string;
  updatedAt: number;
  cacheHitRate?: number;
  cacheHitPct?: number;
  promptTokens?: number;
  cacheReadTokens?: number;
  pools: SpendPool[];
  breakdown: Array<{ id: string; label: string; amountUsd: number; sharePct: number }>;
  destinations: Array<{ id: string; name: string; amountUsd: number; sharePct: number; runs: number }>;
}

function assertMetricShape(m: unknown, label: string): asserts m is ResourceMetric<unknown> {
  assert.ok(m && typeof m === 'object', `${label} must be an object`);
  const rec = m as Record<string, unknown>;
  assert.ok('value' in rec, `${label}.value missing`);
  assert.equal(typeof rec.unit, 'string', `${label}.unit must be string`);
  assert.equal(typeof rec.source, 'string', `${label}.source must be string`);
  assert.equal(typeof rec.window, 'string', `${label}.window must be string`);
  assert.ok('limit' in rec, `${label}.limit missing`);
  assert.ok(rec.status === 'ok' || rec.status === 'unavailable', `${label}.status invalid`);
  if (rec.value === null) assert.equal(rec.status, 'unavailable', `${label} null value must have unavailable status`);
  else assert.equal(rec.status, 'ok', `${label} non-null value must have ok status`);
}

function seedResourcesTestDb(dbPath: string, now: number): void {
  const kdb = openKernelDb(dbPath);
  kdb.inTransaction(() => {
    const insActor = kdb.raw.prepare(
      `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 10000, ?, ?)`,
    );
    insActor.run('root', 'root', 'Root', null, null, 'idle', 'google/gemini-2.5-pro', '/tmp/root', 100, now - 5_000);
    insActor.run('w-alpha', 'worker', 'AlphaWorker', 'root', 'proj-1', 'running', 'google/gemini-2.5-pro', '/tmp/work-alpha-01', 200, now - 45_000);
    insActor.run('w-idle', 'worker', 'IdleWorker', 'root', 'proj-1', 'idle', 'google/gemini-2.5-pro', '/tmp/work-idle-02', 50, now - 120_000);
    kdb.raw
      .prepare(
        `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, trace_id, token_count, cost_cents, created_at, meta)
         VALUES (?, ?, ?, 'assistant', 'assistant', 'work', NULL, ?, 5, ?, '{}')`,
      )
      .run('m1', 'w-alpha', 't1', 3000, now - 60_000);
  });
  kdb.close();
}

async function withResourcesStore(
  prefix: string,
  buildId: string,
  seed: (dbPath: string) => void,
  fn: (ctx: { dir: string; dbPath: string; tracesDir: string; store: GatewayRoStore; fakeCtx: RouteContext }) => Promise<void>,
): Promise<void> {
  const dir = makeTmpDir(prefix);
  const dbPath = path.join(dir, 'state.db');
  const tracesDir = path.join(dir, 'traces');
  fs.mkdirSync(tracesDir, { recursive: true });
  seed(dbPath);
  const store = new GatewayRoStore({ dbPath, tracesDir, buildId });
  const fakeCtx = createTestRouteContext({
    store,
    dbPath,
    tracesDir,
    config: { socketPath: path.join(dir, 'missing.sock'), workFileRoots: [dir] },
    eventLoopDelay: undefined,
  });
  try {
    await fn({ dir, dbPath, tracesDir, store, fakeCtx });
  } finally {
    clearResourcesCache(store);
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('Gateway SQLite index & query plan contract', () => {
  let tmpDir: string;
  let dbPath: string;
  let tracesDir: string;
  let writer: KernelDb;

  before(() => {
    tmpDir = makeTmpDir('leaf-sql-perf-');
    dbPath = path.join(tmpDir, 'state.db');
    tracesDir = path.join(tmpDir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });
    writer = openKernelDb(dbPath);

    const now = Date.now();
    writer.inTransaction(() => {
      writer.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
           VALUES
             ('root', 'root', 'Master', NULL, NULL, 'idle', 'gemini-4-neon', '.', -1, 0, ?),
             ('agent1', 'worker', 'Worker 1', 'root', 'root', 'running', 'gemini-4-neon', '.', -1, 0, ?)`,
        )
        .run(now, now + 1);

      const insIssue = writer.raw.prepare(
        `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, parent_id, created_at, updated_at, meta)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
      );
      for (let i = 1; i <= 230; i += 1) {
        const status = i <= 10 ? 'todo' : i <= 30 ? 'doing' : i <= 150 ? 'done' : 'cancelled';
        const meta =
          i === 60 || i === 62
            ? JSON.stringify({ decidedBy: 'user' })
            : i === 61
              ? JSON.stringify({ approval: 'approved' })
              : '{}';
        insIssue.run(`I${i}`, i, `Issue ${i}`, `Body ${i}`, status, i % 4, 'agent1', now + i, now + i, meta);
      }

      writer.raw.exec("UPDATE issues SET owner_exposed_at=1 WHERE id='I50'");
      const insInbox = writer.raw.prepare(
        `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, drained_at, console_seen_at, created_at)
         VALUES (?, ?, ?, ?, ?, 'normal', ?, ?, ?, ?)`,
      );
      insInbox.run('user', 'agent1', 'message', null, '{"text":"reply-1"}', now, now + 1, null, now + 1);
      insInbox.run('user', 'agent1', 'message', 'I10', '{"text":"reply-2"}', now, null, null, now + 2);
      insInbox.run('user', 'agent1', 'issue_say', 'I11', '{"text":"reply-3"}', now, null, null, now + 3);
      insInbox.run('user', 'agent1', 'message', null, '{"text":"reply-seen"}', now, null, now + 10, now + 4);
      insInbox.run('agent1', 'user', 'user_message', 'I80', '{"text":"owner msg"}', now, null, null, now + 5);
      insInbox.run('agent1', 'im:feishu:ou_123', 'user_message', 'I81', '{"text":"feishu msg with huge attachment"}', now, null, null, now + 6);
      insInbox.run('agent1', 'user', 'issue.read', 'I82', '{"text":"ack"}', now, null, null, now + 7);
      insInbox.run('agent1', 'harness', 'idle_sweep', null, '{}', now, null, null, now + 8);
    });
  });

  after(() => {
    writer.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('CLOSED_ISSUE_SQL has 2 values so open-issue queries match partial index idx_issues_open_sort with exact counts', () => {
    assert.equal(CLOSED_ISSUE_SQL, "('done', 'cancelled')");
    const ro = new GatewayRoStore({ dbPath, tracesDir });
    try {
      const openList = ro.listIssues({ state: 'open', limit: 50 });
      assert.equal(openList.total, 30);
      assert.equal(openList.counts.open, 30);
      assert.equal(openList.counts.closed, 200);
      assert.equal(openList.issues.length, 30);

      const closedList = ro.listIssues({ state: 'closed', limit: 50 });
      assert.equal(closedList.total, 200);

      const bootPlan = explainDetails(
        ro.db,
        `SELECT id FROM issues WHERE status NOT IN ${CLOSED_ISSUE_SQL} ORDER BY priority ASC, updated_at DESC LIMIT ?`,
        [5000],
      );
      assert.match(bootPlan, /USING (COVERING )?INDEX idx_issues_open_sort/);
      assert.doesNotMatch(bootPlan, /TEMP B-TREE/i);

    } finally {
      ro.close();
    }
  });

  it('idx_inbox_ref_id preserves additive SCHEMA_VERSION >= 4 and eliminates SCAN inbox on GET /api/issues?state=handled', () => {
    assert.ok(SCHEMA_VERSION >= 4);
    const ro = new GatewayRoStore({ dbPath, tracesDir });
    try {
      const handled = ro.listIssues({ state: 'handled', limit: 50 });
      const ids = new Set(handled.issues.map((i) => i.id));
      assert.equal(ids.has('I1'), false);
      assert.equal(ids.has('I2'), false);
      for (const expectedId of ['I50', 'I60', 'I61', 'I62', 'I80', 'I81', 'I82']) {
        assert.equal(ids.has(expectedId), true, `Expected ${expectedId} in state=handled`);
      }

      const handledSql = `SELECT i.id FROM issues i
        WHERE NOT (i.status NOT IN ${CLOSED_ISSUE_SQL} AND (EXISTS (SELECT 1 FROM owner_requests r WHERE r.issue_id=i.id AND r.resolved_at IS NULL)))
          AND (
            i.owner_exposed_at IS NOT NULL AND i.status IN ('done','cancelled')
            OR (json_valid(i.meta) AND (
              json_extract(i.meta, '$.decidedBy') = 'user'
              OR json_extract(i.meta, '$.approval') IN ('approved', 'rejected')
            ))
            OR EXISTS (SELECT 1 FROM inbox ib WHERE ib.ref_id = i.id AND (ib.sender_id = 'user' OR ib.sender_id LIKE 'im:%'))
          )
        ORDER BY i.updated_at DESC, i.num DESC
        LIMIT 51 OFFSET 0`;
      const plan = explainDetails(ro.db, handledSql);
      assert.match(plan, /SEARCH ib USING INDEX idx_inbox_ref_id/);
      assert.doesNotMatch(plan, /\bSCAN\s+(?:TABLE\s+)?(?:inbox|ib)\b/i);
    } finally {
      ro.close();
    }
  });
});

describe('Gateway GET /api/monitor/spend window accuracy, sentinel budget cap exclusion, and cache hit rate', () => {
  let stack: GatewayStackHandle;

  before(async () => {
    stack = await startGatewayStack({
      prefix: 'leaf-gw-monitor-spend-',
      createWorkDir: true,
      gatewayOptions: {
        availableModels: ['anthropic/claude-sonnet-4-5', 'openai/gpt-5'],
        defaultModel: 'anthropic/claude-sonnet-4-5',
        maxBodyBytes: 64 * 1024,
      },
    });
  });

  after(async () => {
    await stack.cleanup();
  });

  it('returns ONLY 24h messages_meta spend (excluding 48h-old spend and lifetime actors.spent_cents) and accurate 93.6% pi-core cache hit ratio', async () => {
    const now = Date.now();
    const hourMs = 3_600_000;
    const { db: kernelDb, baseUrl } = stack;

    kernelDb.raw.exec('DELETE FROM messages_meta; DELETE FROM actors;');
    const insertActor = kernelDb.raw.prepare(
      `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const insertMsg = kernelDb.raw.prepare(
      `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, trace_id, token_count, cost_cents, created_at, meta)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    insertActor.run('agent1', 'root', 'Master', null, null, 'idle', 'anthropic/claude-sonnet-4-5', null, 10_000_000, 28_767, now - hourMs);
    insertActor.run('proj-a', 'worker', 'Project A', 'agent1', 'proj-a', 'idle', 'openai/gpt-5', null, 5_000, 12_000, now - 2 * hourMs);

    insertMsg.run(
      'msg-old-48h', 'agent1', 't-old', 'assistant', 'assistant', 'old turn', null, 500, 1_800, now - 48 * hourMs,
      JSON.stringify({ inputTokens: 50_000, outputTokens: 500, cacheReadTokens: 0, cacheWriteTokens: 0 }),
    );
    insertMsg.run(
      'msg-recent-2h', 'agent1', 't-recent', 'assistant', 'assistant', 'recent turn', null, 1200, 150, now - 2 * hourMs,
      JSON.stringify({
        inputTokens: 100_000,
        outputTokens: 1_200,
        cacheReadTokens: 93_600,
        cacheWriteTokens: 0,
        usage: { inputTokens: 100_000, outputTokens: 1_200, cacheReadTokens: 93_600, cacheWriteTokens: 0, totalTokens: 101_200 },
      }),
    );
    insertMsg.run(
      'msg-proj-3h', 'proj-a', 't-proj', 'assistant', 'assistant', 'proj turn', null, 800, 75, now - 3 * hourMs,
      JSON.stringify({
        inputTokens: 100_000,
        uncachedInputTokens: 4_000,
        outputTokens: 800,
        cacheReadTokens: 93_600,
        cacheWriteTokens: 2_400,
        contextTokens: 100_000,
        usage: { inputTokens: 100_000, uncachedInputTokens: 4_000, outputTokens: 800, cacheReadTokens: 93_600, cacheWriteTokens: 2_400, inputTokensIncludesCache: true },
      }),
    );

    const r24h = await fetchJson<MonitorSpendPayload>(`${baseUrl}/api/monitor/spend?window=24h`);
    assert.equal(r24h.status, 200);
    assert.equal(r24h.body.windowSpentCents, 225);
    assert.equal(r24h.body.totalUsd, 2.25);
    assert.equal(r24h.body.lifetimeSpentCents, 40_767);
    assert.equal(r24h.body.lifetimeUsd, 407.67);
    assert.equal(r24h.body.promptTokens, 200_000);
    assert.equal(r24h.body.cacheReadTokens, 187_200);
    assert.equal(r24h.body.cacheHitRate, 0.936);
    assert.equal(r24h.body.cacheHitPct, 93.6);

    const r7d = await fetchJson<MonitorSpendPayload>(`${baseUrl}/api/monitor/spend?window=7d`);
    assert.equal(r7d.status, 200);
    assert.equal(r7d.body.windowSpentCents, 2_025);
    assert.equal(r7d.body.totalUsd, 20.25);

    kernelDb.raw.exec("DELETE FROM messages_meta WHERE id IN ('msg-recent-2h', 'msg-proj-3h')");
    kernelDb.raw.prepare("INSERT INTO sync_actions (ts, entity_type, entity_id, op, payload) VALUES (?, 'actor', 'agent1', 'upsert', '{}')").run(now);
    const r24hEmpty = await fetchJson<MonitorSpendPayload>(`${baseUrl}/api/monitor/spend?window=24h`);
    assert.equal(r24hEmpty.status, 200);
    assert.equal(r24hEmpty.body.windowSpentCents, 0);
    assert.equal(r24hEmpty.body.totalUsd, 0);
    assert.equal(r24hEmpty.body.lifetimeSpentCents, 40_767);
  });

  it('excludes sentinel 10_000_000c budgets from totalBudgetCents (never inflating 3 actors to $300,000) in /api/monitor/spend', async () => {
    const now = Date.now();
    const { db: kernelDb, baseUrl } = stack;
    kernelDb.raw.exec('DELETE FROM messages_meta; DELETE FROM actors;');
    const insertActor = kernelDb.raw.prepare(
      `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    insertActor.run('agent1', 'root', 'Master', null, null, 'idle', 'anthropic/claude-sonnet-4-5', null, 10_000_000, 1_200, now - 1000);
    insertActor.run('proj-s1', 'worker', 'Sentinel 1', 'agent1', 'proj-s1', 'running', 'anthropic/claude-sonnet-4-5', null, 10_000_000, 800, now - 1000);
    insertActor.run('proj-s2', 'worker', 'Sentinel 2', 'agent1', 'proj-s2', 'idle', 'openai/gpt-5', null, 10_000_000, 400, now - 1000);
    kernelDb.raw.prepare("INSERT INTO sync_actions (ts, entity_type, entity_id, op, payload) VALUES (?, 'actor', 'proj-s2', 'upsert', '{}')").run(now);

    const resOnlySentinel = await fetchJson<MonitorSpendPayload>(`${baseUrl}/api/monitor/spend?window=24h`);
    assert.equal(resOnlySentinel.status, 200);
    assert.equal(resOnlySentinel.body.totalBudgetCents, 0, '3 sentinel actors must NOT inflate totalBudgetCents to $300,000');
    assert.equal(resOnlySentinel.body.totalBudgetUsd, 0);
    assert.equal(resOnlySentinel.body.unlimitedPoolCount, 3);
    assert.equal(resOnlySentinel.body.pools.length, 3);
    for (const p of resOnlySentinel.body.pools) {
      assert.equal(p.unlimited, true);
      assert.equal(p.budgetCents, null);
    }

    insertActor.run('proj-finite', 'worker', 'Finite Cap', 'agent1', 'proj-finite', 'idle', 'openai/gpt-5', null, 5_000, 250, now - 1000);
    kernelDb.raw.prepare("INSERT INTO sync_actions (ts, entity_type, entity_id, op, payload) VALUES (?, 'actor', 'proj-finite', 'upsert', '{}')").run(now + 1);

    const resMixed = await fetchJson<MonitorSpendPayload>(`${baseUrl}/api/monitor/spend?window=24h`);
    assert.equal(resMixed.status, 200);
    assert.equal(resMixed.body.totalBudgetCents, 5_000);
    assert.equal(resMixed.body.totalBudgetUsd, 50);
    assert.equal(resMixed.body.unlimitedPoolCount, 3);
    const finitePool = resMixed.body.pools.find((p) => p.name === 'Finite Cap');
    assert.ok(finitePool);
    assert.equal(finitePool.unlimited, false);
    assert.equal(finitePool.budgetCents, 5_000);
  });

  it('computes accurate cache hit rate across legacy pre-A1 agy 1.5.25 additive rows and legacy pi-core cold cache-write rows', async () => {
    const now = Date.now();
    const hourMs = 3_600_000;
    const { db: kernelDb, baseUrl } = stack;
    kernelDb.raw.exec('DELETE FROM messages_meta; DELETE FROM actors;');
    kernelDb.raw.prepare(
      `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run('agent1', 'root', 'Master', null, null, 'idle', 'agy/gemini-4-neon', null, 10_000_000, 100, now - hourMs);

    const insertMsg = kernelDb.raw.prepare(
      `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, trace_id, token_count, cost_cents, created_at, meta)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insertMsg.run(
      'msg-legacy-agy', 'agent1', 't-agy', 'assistant', 'assistant', 'legacy agy', null, 500, 50, now - hourMs,
      JSON.stringify({
        agySessionId: 'sess-legacy-agy',
        runtimeMode: 'agy-cli',
        inputTokens: 80_000,
        outputTokens: 2_000,
        cacheReadTokens: 20_000,
        cacheWriteTokens: 0,
        usage: { inputTokens: 80_000, outputTokens: 2_000, cacheReadTokens: 20_000, totalTokens: 82_000 },
      }),
    );
    insertMsg.run(
      'msg-legacy-cold-write', 'agent1', 't-cold', 'assistant', 'assistant', 'cold cache write', null, 500, 50, now - hourMs,
      JSON.stringify({
        inputTokens: 100_000,
        outputTokens: 1_000,
        cacheReadTokens: 0,
        cacheWriteTokens: 90_000,
        usage: { inputTokens: 100_000, outputTokens: 1_000, cacheReadTokens: 0, cacheWriteTokens: 90_000, totalTokens: 101_000 },
      }),
    );
    kernelDb.raw.prepare("INSERT INTO sync_actions (ts, entity_type, entity_id, op, payload) VALUES (?, 'actor', 'agent1', 'upsert', '{}')").run(now + 2);

    const res = await fetchJson<MonitorSpendPayload>(`${baseUrl}/api/monitor/spend?window=24h`);
    assert.equal(res.status, 200);
    assert.equal(res.body.promptTokens, 200_000);
    assert.equal(res.body.cacheReadTokens, 20_000);
    assert.equal(res.body.cacheHitRate, 0.1);
    assert.equal(res.body.cacheHitPct, 10);
  });

  it('incrementally caches 24h/7d/30d/all spend windows with zero rescan on warm polls or unrelated writes, immediate live append visibility, and tail-delete safety', async () => {
    const dir = makeTmpDir('leaf-i5269-spend-cache-');
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });
    const kdb = openKernelDb(dbPath);
    const ro = new GatewayRoStore({ dbPath, tracesDir });
    try {
      const fixedNow = 1_780_000_000_000;
      const dayMs = 86_400_000;
      kdb.inTransaction(() => {
        const insActor = kdb.raw.prepare(
          `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, budget_cents, spent_cents, updated_at)
           VALUES (?, ?, ?, ?, ?, 'idle', 'openai/gpt-5', 50000, 0, ?)`,
        );
        insActor.run('root', 'root', 'Master', null, null, fixedNow);
        insActor.run('w1', 'worker', 'Worker 1', 'root', null, fixedNow);

        const insMsg = kdb.raw.prepare(
          `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, token_count, cost_cents, created_at, meta)
           VALUES (?, 'w1', ?, 'assistant', 'assistant', 'turn', 100, ?, ?, ?)`,
        );
        insMsg.run('m-25d', 't-25d', 20, fixedNow - 25 * dayMs, '{"model":"openai/gpt-5","inputTokens":5000,"outputTokens":200}');
        insMsg.run('m-5d', 't-5d', 15, fixedNow - 5 * dayMs, '{"model":"openai/gpt-5","inputTokens":4000,"outputTokens":150}');
        insMsg.run('m-2h', 't-2h', 10, fixedNow - 2 * 3_600_000, '{"model":"openai/gpt-5","inputTokens":3000,"outputTokens":100}');
        insMsg.run(
          'm-sub-today',
          't-sub',
          0,
          fixedNow - 1_800_000,
          '{"billingMode":"subscription_estimated","model":"codex","subscriptionEstimatedCents":7,"inputTokens":2000,"outputTokens":80}',
        );

        const insApi = kdb.raw.prepare(
          `INSERT INTO api_spend (accounting_id, actor_id, cost_microcents, cost_cents, remainder, created_at, meta)
           VALUES (?, 'w1', ?, ?, 0, ?, ?)`,
        );
        insApi.run('api-20d', 30_000_000, 30, fixedNow - 20 * dayMs, '{"billingMode":"billed","model":"anthropic/claude-sonnet-4-5","inputTokens":6000,"outputTokens":250}');
        insApi.run('api-3d', 25_000_000, 25, fixedNow - 3 * dayMs, '{"billingMode":"billed","model":"anthropic/claude-sonnet-4-5","inputTokens":5000,"outputTokens":200}');
        insApi.run('api-1h', 12_000_000, 12, fixedNow - 3_600_000, '{"billingMode":"billed","model":"anthropic/claude-sonnet-4-5","inputTokens":2500,"outputTokens":120}');
      });

      // Instrument ro.db.prepare BEFORE first spend call so chunk scan `.all()` executions are observable
      let chunkScanExecs = 0;
      const origPrepare = ro.db.prepare.bind(ro.db);
      (ro.db as unknown as { prepare: typeof origPrepare }).prepare = ((sql: string) => {
        const stmt = origPrepare(sql);
        if (/\bAS ext\s+FROM (?:messages_meta|api_spend)\b/is.test(sql)) {
          const origAll = stmt.all.bind(stmt);
          (stmt as unknown as { all: typeof origAll }).all = ((...params: Parameters<typeof origAll>) => {
            chunkScanExecs += 1;
            return origAll(...params);
          }) as typeof origAll;
        }
        return stmt;
      }) as typeof origPrepare;

      clearMonitorSpendCache(ro.db);

      // Cold lazy expansion: 24h -> 7d -> 30d -> all
      const s24 = await buildMonitorSpendAsync(ro, SPEND_WINDOWS.get('24h')!, fixedNow);
      const s7 = await buildMonitorSpendAsync(ro, SPEND_WINDOWS.get('7d')!, fixedNow);
      const s30 = await buildMonitorSpendAsync(ro, SPEND_WINDOWS.get('30d')!, fixedNow);
      const sAll = await buildMonitorSpendAsync(ro, SPEND_WINDOWS.get('all')!, fixedNow);

      assert.equal(s24.billedCostCents, 22); // 10 + 12
      assert.equal(s7.billedCostCents, 62); // 22 + 15 + 25
      assert.equal(s30.billedCostCents, 112); // 62 + 20 + 30
      assert.equal(sAll.billedCostCents, 112);
      assert.deepEqual(s24.subscriptionToday, { estimatedCents: 7, inputTokens: 2_000, outputTokens: 80 });
      assert.ok(chunkScanExecs > 0, 'cold window builds must execute initial JSON tuple chunk queries');

      // Warm polls across all 4 windows must execute ZERO JSON tuple chunk queries
      chunkScanExecs = 0;
      assert.equal((await buildMonitorSpendAsync(ro, SPEND_WINDOWS.get('24h')!, fixedNow + 500)).billedCostCents, 22);
      assert.equal((await buildMonitorSpendAsync(ro, SPEND_WINDOWS.get('7d')!, fixedNow + 500)).billedCostCents, 62);
      assert.equal((await buildMonitorSpendAsync(ro, SPEND_WINDOWS.get('30d')!, fixedNow + 500)).billedCostCents, 112);
      assert.equal((await buildMonitorSpendAsync(ro, SPEND_WINDOWS.get('all')!, fixedNow + 500)).billedCostCents, 112);
      assert.equal(chunkScanExecs, 0, 'warm 24h/7d/30d/all polls must execute zero JSON tuple chunk queries');

      // Unrelated DB writes (issue sync_actions & inbox) bump data_version without triggering JSON tuple rescans
      kdb.raw
        .prepare(`INSERT INTO sync_actions (ts, entity_type, entity_id, op, payload) VALUES (?, 'issue', 'I1', 'upsert', '{}')`)
        .run(fixedNow + 600);
      assert.equal((await buildMonitorSpendAsync(ro, SPEND_WINDOWS.get('30d')!, fixedNow + 700)).billedCostCents, 112);
      assert.equal(chunkScanExecs, 0, 'unrelated non-spend writes must execute zero JSON tuple chunk queries');

      // Live api_spend append (+5c) is immediately visible via single O(delta) rowid > last query
      kdb.raw
        .prepare(
          `INSERT INTO api_spend (accounting_id, actor_id, cost_microcents, cost_cents, remainder, created_at, meta)
           VALUES ('api-live-1', 'w1', 5000000, 5, 0, ?, '{"billingMode":"billed","model":"openai/gpt-5","inputTokens":1000,"outputTokens":50}')`,
        )
        .run(fixedNow + 800);
      const s30AfterApi = await buildMonitorSpendAsync(ro, SPEND_WINDOWS.get('30d')!, fixedNow + 900);
      const s24AfterApi = await buildMonitorSpendAsync(ro, SPEND_WINDOWS.get('24h')!, fixedNow + 900);
      assert.equal(s30AfterApi.billedCostCents, 117);
      assert.equal(s24AfterApi.billedCostCents, 27);
      assert.equal(chunkScanExecs, 1, 'live api_spend append must read only 1 forward delta chunk');

      // Tail DELETE + rowid-reusing INSERT on api_spend is detected via apiTailSig and rebuilds cleanly
      kdb.raw.prepare(`DELETE FROM api_spend WHERE accounting_id = 'api-live-1'`).run();
      kdb.raw
        .prepare(
          `INSERT INTO api_spend (accounting_id, actor_id, cost_microcents, cost_cents, remainder, created_at, meta)
           VALUES ('api-live-replaced', 'w1', 9000000, 9, 0, ?, '{"billingMode":"billed","model":"openai/gpt-5","inputTokens":1000,"outputTokens":50}')`,
        )
        .run(fixedNow + 850);
      const s30AfterReplace = await buildMonitorSpendAsync(ro, SPEND_WINDOWS.get('30d')!, fixedNow + 950);
      assert.equal(s30AfterReplace.billedCostCents, 121, 'tail delete + rowid reuse must invalidate and reflect 112 + 9 = 121c');
    } finally {
      ro.close();
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Gateway GET /api/resources 5-block telemetry, null honesty, TTL cache & auth guard', () => {
  it('recovers after a one-off stall on either loop, but still flags recent peaks and sustained delay', async () => {
    await withResourcesStore('leaf-res-loop-', 'loop', (db) => seedResourcesTestDb(db, Date.now()), async ({ fakeCtx }) => {
      const tracker = new EventLoopDelayTracker();
      const lifetime = { ...tracker.snapshot(), enabled: true, p95Ms: 23, maxMs: 563 };
      const idle = { p95Ms: 22, maxMs: 31 };
      let gateway = { ...lifetime, recent: idle };
      let kernel = { ...lifetime, recent: idle };
      tracker.snapshot = () => gateway;
      fakeCtx.eventLoopDelay = tracker;
      const probes: ResourcesTelemetryProbes = {
        platform: 'linux', loadavg: () => [0], statfs: async () => null,
        readMemInfo: async () => ({ totalBytes: 100, availableBytes: 95 }),
        probeKernelEventLoop: async () => kernel, sampleProcesses: async () => null, sampleGit: async () => null,
      };
      const sample = async () => (await collectResourcesTelemetry(fakeCtx, { probes, bypassCache: true })).snapshot;
      gateway = { ...lifetime, recent: { ...idle, maxMs: 563 } };
      assert.match((await sample()).verdict.culprit!, /Gateway/);
      gateway = { ...lifetime, recent: idle };
      const recovered = await sample();
      assert.equal(recovered.verdict.level, 'ok');
      assert.equal(recovered.blocks.eventLoop.gatewayMaxMs.value, 31);
      assert.notEqual(recovered.blocks.eventLoop.gatewayMaxMs.window, 'since-start');
      kernel = { ...lifetime, recent: { p95Ms: 101, maxMs: 110 } };
      assert.match((await sample()).verdict.culprit!, /Kernel/);
      kernel = { ...lifetime, recent: { ...idle, maxMs: 500 } };
      assert.match((await sample()).verdict.culprit!, /Kernel/);
      kernel = { ...lifetime, recent: idle };
      assert.equal((await sample()).verdict.level, 'ok');
      probes.probeKernelEventLoop = async () => lifetime;
      assert.equal((await sample()).verdict.level, 'ok', 'a legacy kernel only reports lifetime delay');
    });
  });

  it('counts the inline process once and excludes unrelated IDEs, CLIs and Leaf instances', async () => {
    await withResourcesStore('leaf-res-inline-', 'inline', (db) => seedResourcesTestDb(db, Date.now()), async ({ fakeCtx }) => {
      fakeCtx.env = { LEAF_PROCESS_MODEL: 'inline' };
      const pid = process.pid;
      const probes: ResourcesTelemetryProbes = {
        sampleProcesses: async () => [
          { pid, ppid: 1, cpuPct: 2, rssKb: 128 * 1024, args: 'node /opt/leaf/bin/leaf.mjs up --mode local' },
          { pid: pid + 1, ppid: 1, cpuPct: 6.2, rssKb: 1989427, args: '/Applications/Antigravity.app/Contents/MacOS/Antigravity w-alpha' },
          { pid: pid + 2, ppid: 1, cpuPct: 10, rssKb: 1024, args: '/opt/agy w-alpha' },
          { pid: pid + 3, ppid: 1, cpuPct: 20, rssKb: 1024, args: 'node packages/gateway/dist/index.js' },
          { pid: pid + 4, ppid: pid, cpuPct: 5, rssKb: 1024, args: 'sh -c echo delegate:agy leaf-runner' },
          { pid: pid + 5, ppid: pid, cpuPct: 5, rssKb: 1024, args: '/opt/antigravity/antigravity --type=renderer' },
        ],
        sampleGit: async () => null, probeKernelEventLoop: async () => null,
      };
      const { services, projects } = (await collectResourcesTelemetry(fakeCtx, { probes })).snapshot.blocks;
      assert.deepEqual([services.totalPids.value, services.totalRssMb.value, services.totalCpuPct.value], [1, 128, 2]);
      assert.equal(services.items.find((s) => s.name === 'leaf-inline')?.pidCount.value, 1);
      assert.equal(services.items.find((s) => s.name === 'agy'), undefined);
      assert.equal(projects.items.find((a) => a.id === 'w-alpha')?.rssMb.value, null);
    });
  });

  it('follows the supervisor instance and nested agy CLI without counting command arguments twice', async () => {
    await withResourcesStore('leaf-res-multi-', 'multi', (db) => seedResourcesTestDb(db, Date.now()), async ({ fakeCtx }) => {
      const pid = process.pid;
      const probes: ResourcesTelemetryProbes = {
        sampleProcesses: async () => [
          { pid, ppid: 1, cpuPct: 1, rssKb: 1024, args: 'node packages/gateway/src/index.ts --leaf-instance=aaa' },
          { pid: pid + 1, ppid: 1, cpuPct: 1, rssKb: 1024, args: 'node packages/kernel/src/index.ts --leaf-instance=aaa' },
          { pid: pid + 2, ppid: 1, cpuPct: 1, rssKb: 1024, args: 'node packages/cli/src/runner-daemon.ts --leaf-instance=aaa' },
          { pid: pid + 3, ppid: 1, cpuPct: 8, rssKb: 1024, args: 'node packages/kernel/src/index.ts --leaf-instance=aaab' },
          { pid: pid + 4, ppid: pid + 5, cpuPct: 1, rssKb: 1024, args: '/bin/agy w-alpha leaf-runner' },
          { pid: pid + 5, ppid: pid + 2, cpuPct: 0, rssKb: 1024, args: 'wrapper' },
        ],
        sampleGit: async () => null, probeKernelEventLoop: async () => null,
      };
      const { services } = (await collectResourcesTelemetry(fakeCtx, { probes })).snapshot.blocks;
      assert.equal(services.totalPids.value, 4);
      assert.equal(services.totalCpuPct.value, 4);
      assert.equal(services.items.find((s) => s.name === 'leaf-runner')?.pidCount.value, 1);
      assert.equal(services.items.find((s) => s.name === 'agy')?.pidCount.value, 1);
    });
  });

  it('restricts separate systemd services to the system gateway, including the runner daemon', async () => {
    await withResourcesStore('leaf-res-units-', 'units', (db) => seedResourcesTestDb(db, Date.now()), async ({ fakeCtx }) => {
      const pid = process.pid;
      const before = process.env.INVOCATION_ID;
      process.env.INVOCATION_ID = 'test';
      try {
        const rows = await defaultSampleProcesses('linux', async () => ({
          stdout: [
            `${pid} 1 1.0 1024 leaf-gateway.service    node packages/gateway/src/index.ts`,
            `${pid + 1} 1 1.0 1024 leaf-kernel.service   node packages/kernel/src/index.ts`,
            `${pid + 2} 1 1.0 1024 leaf-runner@1.service node packages/cli/src/runner-daemon.ts`,
            `${pid + 3} 1 1.0 1024 leaf-execd.service    node packages/execd/src/daemon.ts`,
            `${pid + 4} 1 1.0 1024 -                     node packages/kernel/src/index.ts`,
          ].join('\n'),
        }));
        const probes: ResourcesTelemetryProbes = {
          sampleProcesses: async () => rows, sampleGit: async () => null, probeKernelEventLoop: async () => null,
        };
        const sample = async () => (await collectResourcesTelemetry(fakeCtx, { probes, bypassCache: true })).snapshot.blocks.services;
        assert.equal((await sample()).totalPids.value, 4);
        rows![0]!.unit = '-';
        assert.equal((await sample()).totalPids.value, 1);
      } finally {
        if (before === undefined) delete process.env.INVOCATION_ID;
        else process.env.INVOCATION_ID = before;
      }
    });
  });

  it('can sample the current inline PID without ps on Windows', async () => {
    await withResourcesStore('leaf-res-win-', 'win', (db) => seedResourcesTestDb(db, Date.now()), async ({ fakeCtx }) => {
      fakeCtx.env = { LEAF_PROCESS_MODEL: 'inline' };
      const probes: ResourcesTelemetryProbes = {
        platform: 'win32', sampleGit: async () => null, probeKernelEventLoop: async () => null,
      };
      const { services } = (await collectResourcesTelemetry(fakeCtx, { probes })).snapshot.blocks;
      assert.equal(services.totalPids.value, 1);
      assert.ok((services.totalRssMb.value ?? 0) > 0);
      assert.ok(Number.isFinite(services.totalCpuPct.value));
      assert.equal(services.totalCpuPct.source, 'process');
      assert.equal(services.items.find((s) => s.name === 'agy'), undefined);
    });
  });

  it('enforces auth guard and returns all 5 blocks + TTL cache hit on HTTP GET /api/resources', async () => {
    await withResourcesStore('leaf-res-http-', 'test-res-http', (dbPath) => seedResourcesTestDb(dbPath, Date.now()), async ({ dbPath, tracesDir, store }) => {
      const gw = new GatewayServer({
        host: '127.0.0.1',
        port: 0,
        stateDbPath: dbPath,
        tracesDir,
        store,
        autoDiscoverPlugins: false,
        consoleDistDir: null,
        requireAuth: true,
        authPassphrase: 'test-passphrase-resources',
      });

      try {
        const addr = await gw.start();
        const unauth = await fetch(`${addr.url}/api/resources`);
        assert.equal(unauth.status, 401);

        const loginRes = await fetch(`${addr.url}/api/session`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ passphrase: 'test-passphrase-resources' }),
        });
        assert.equal(loginRes.status, 200);
        const cookie = loginRes.headers.get('set-cookie')?.split(';')[0] ?? '';
        assert.ok(cookie.length > 0, 'expected session cookie');

        const r1 = await fetch(`${addr.url}/api/resources`, { headers: { cookie } });
        assert.equal(r1.status, 200);
        const b1 = (await r1.json()) as Record<string, any>;
        assert.equal(b1.cached, false);
        assert.ok(b1.ttlMs > 0 && b1.ttlMs <= 5_000, 'TTL must be <= 5s');
        assert.ok(['ok', 'busy', 'lagging'].includes(b1.verdict?.level));
        assert.ok(['正常', '偏忙', '卡顿'].includes(b1.verdict?.label));

        const { host, services, ci, eventLoop, projects } = b1.blocks;
        assertMetricShape(host.cpuLoad1m, 'host.cpuLoad1m');
        assertMetricShape(host.cpuPct, 'host.cpuPct');
        assertMetricShape(host.ramUsedGb, 'host.ramUsedGb');
        assertMetricShape(host.ramPct, 'host.ramPct');
        assertMetricShape(host.diskUsedGb, 'host.diskUsedGb');
        assertMetricShape(host.diskPct, 'host.diskPct');
        assertMetricShape(host.diskDailyNetGrowthGb, 'host.diskDailyNetGrowthGb');
        assertMetricShape(host.diskEstDaysRemaining, 'host.diskEstDaysRemaining');
        assertMetricShape(host.stateDbMb, 'host.stateDbMb');
        assert.equal(host.diskDailyNetGrowthGb.value, null);
        assert.equal(host.diskEstDaysRemaining.value, null);
        if (process.platform === 'linux') {
          assert.equal(host.cpuPct.status, 'ok');
          assert.ok(typeof host.cpuPct.value === 'number' && host.cpuPct.value >= 0 && host.cpuPct.value <= 100);
        } else {
          assert.equal(host.cpuPct.value, null);
        }

        assertMetricShape(services.totalRssMb, 'services.totalRssMb');
        assertMetricShape(services.totalCpuPct, 'services.totalCpuPct');
        assertMetricShape(services.totalPids, 'services.totalPids');
        assert.equal(services.items.length, 4);
        for (const s of services.items) {
          assertMetricShape(s.rssMb, `services.${s.name}.rssMb`);
          assertMetricShape(s.cpuPct, `services.${s.name}.cpuPct`);
          assertMetricShape(s.pidCount, `services.${s.name}.pidCount`);
        }

        assertMetricShape(ci.mainSha, 'ci.mainSha');
        assertMetricShape(ci.mainCommitAgeMin, 'ci.mainCommitAgeMin');
        assertMetricShape(ci.openWorktrees, 'ci.openWorktrees');
        assertMetricShape(ci.mergesPerHour, 'ci.mergesPerHour');
        assertMetricShape(ci.queueDepth, 'ci.queueDepth');

        assertMetricShape(eventLoop.gatewayP95Ms, 'eventLoop.gatewayP95Ms');
        assertMetricShape(eventLoop.gatewayMaxMs, 'eventLoop.gatewayMaxMs');
        assertMetricShape(eventLoop.gatewayStallCount, 'eventLoop.gatewayStallCount');
        assertMetricShape(eventLoop.kernelP95Ms, 'eventLoop.kernelP95Ms');
        assertMetricShape(eventLoop.kernelMaxMs, 'eventLoop.kernelMaxMs');
        assertMetricShape(eventLoop.kernelStallCount, 'eventLoop.kernelStallCount');

        assertMetricShape(projects.activeWorkers, 'projects.activeWorkers');
        assertMetricShape(projects.runningWorkers, 'projects.runningWorkers');
        assert.ok(projects.items.some((p: any) => p.id === 'w-alpha' && p.status === 'running'));
        assert.ok(Array.isArray(b1.machines) && b1.machines.length === 1);
        assert.ok(Array.isArray(b1.providers));
        assert.ok(Array.isArray(b1.samples));

        const r2 = await fetch(`${addr.url}/api/resources`, { headers: { cookie } });
        assert.equal(r2.status, 200);
        const b2 = (await r2.json()) as Record<string, any>;
        assert.equal(b2.cached, true);
        assert.equal(b2.sampledAt, b1.sampledAt);
      } finally {
        await gw.close();
      }
    });
  });

  it('returns explicit null (never fake 0) when probes are unavailable and computes TTL, disk growth, CPU delta & culprit verdict when available', async () => {
    let clock = 1_765_000_000_000;
    await withResourcesStore('leaf-res-unit-', 'test-res-unit', (dbPath) => seedResourcesTestDb(dbPath, clock), async ({ store, fakeCtx }) => {
      const unavailableProbes: ResourcesTelemetryProbes = {
        now: () => clock,
        platform: 'win32',
        cpuCount: () => 8,
        totalmem: () => 0,
        freemem: () => 0,
        readMemInfo: async () => null,
        readProcStatCpu: async () => null,
        statfs: async () => null,
        statFileSize: async () => null,
        sampleProcesses: async () => null,
        sampleGit: async () => null,
        probeKernelEventLoop: async () => null,
      };
      const resNull = await collectResourcesTelemetry(fakeCtx, { probes: unavailableProbes, bypassCache: true });
      const nb = resNull.snapshot.blocks;
      assert.equal(nb.host.cpuLoad1m.value, null);
      assert.equal(nb.host.cpuPct.value, null);
      assert.equal(nb.host.ramUsedGb.value, null);
      assert.equal(nb.host.diskUsedGb.value, null);
      assert.equal(nb.host.diskDailyNetGrowthGb.value, null);
      assert.equal(nb.host.diskEstDaysRemaining.value, null);
      assert.equal(nb.host.stateDbMb.value, null);
      assert.equal(nb.services.available, false);
      assert.equal(nb.services.totalRssMb.value, null);
      assert.equal(nb.services.totalCpuPct.value, null);
      assert.equal(nb.services.totalPids.value, null);
      for (const s of nb.services.items) {
        assert.equal(s.rssMb.value, null);
        assert.equal(s.cpuPct.value, null);
        assert.equal(s.pidCount.value, null);
      }
      assert.equal(nb.ci.mainSha.value, null);
      assert.equal(nb.ci.mainCommitAgeMin.value, null);
      assert.equal(nb.ci.openWorktrees.value, null);
      assert.equal(nb.ci.mergesPerHour.value, null);
      assert.equal(nb.eventLoop.gatewayP95Ms.value, null);
      assert.equal(nb.eventLoop.kernelP95Ms.value, null);
      const idleWorker = nb.projects.items.find((w) => w.id === 'w-idle');
      assert.ok(idleWorker);
      assert.equal(idleWorker.runningDurationSec.value, null);
      assert.equal(idleWorker.tokensPerMin.value, null);
      assert.equal(idleWorker.rssMb.value, null);

      clearResourcesCache(store);
      let probeCalls = 0;
      let usedDiskBytes = 100 * 1024 ** 3;
      const totalDiskBytes = 200 * 1024 ** 3;
      let cpuTicks = { total: 1000, idle: 800 };
      let ramAvailBytes = 2 * 1024 ** 3;

      const dynamicProbes: ResourcesTelemetryProbes = {
        now: () => clock,
        platform: 'linux',
        cpuCount: () => 4,
        loadavg: () => [2.4, 2.0, 1.5],
        readMemInfo: async () => {
          probeCalls += 1;
          return { totalBytes: 16 * 1024 ** 3, availableBytes: ramAvailBytes };
        },
        readProcStatCpu: async () => ({ ...cpuTicks }),
        statfs: async () => ({ totalBytes: totalDiskBytes, availableBytes: totalDiskBytes - usedDiskBytes }),
        statFileSize: async () => 12 * 1024 * 1024,
        sampleProcesses: async () => [
          { pid: process.pid + 1, ppid: process.pid, cpuPct: 120.5, rssKb: 512 * 1024, args: 'node packages/runner/dist/index.js w-alpha' },
          { pid: process.pid, ppid: 1, cpuPct: 5.0, rssKb: 128 * 1024, args: 'node packages/gateway/dist/index.js' },
        ],
        sampleGit: async () => ({
          mainSha: 'abc1234',
          mainCommitEpochSec: Math.floor(clock / 1000) - 600,
          mainRefSource: 'git log main',
          openWorktrees: 3,
          mergesPerHour: 2,
        }),
        probeKernelEventLoop: async () => ({ enabled: true, recent: { p95Ms: 12.5, maxMs: 42 }, exceeds: 1 }),
      };

      const s1 = await collectResourcesTelemetry(fakeCtx, { probes: dynamicProbes });
      assert.equal(s1.cached, false);
      assert.equal(probeCalls, 1);
      assert.equal(s1.snapshot.blocks.host.cpuPct.value, null, 'first un-prewarmed CPU sample must be null');
      assert.equal(s1.snapshot.blocks.host.diskDailyNetGrowthGb.value, null, 'first disk sample must be null');

      // Cold `cpuPct: null` baseline must NOT be locked into the 4s cache when `/proc/stat` is available.
      clock += 1_000;
      cpuTicks = { total: 1500, idle: 1050 };
      const s2 = await collectResourcesTelemetry(fakeCtx, { probes: dynamicProbes });
      assert.equal(s2.cached, false);
      assert.equal(probeCalls, 2);
      assert.equal(s2.snapshot.blocks.host.cpuPct.value, 50);

      // Once CPU delta is warm, subsequent polls within TTL hit the 4s cache.
      clock += RESOURCES_CACHE_TTL_MS - 500;
      const s2Warm = await collectResourcesTelemetry(fakeCtx, { probes: dynamicProbes });
      assert.equal(s2Warm.cached, true);
      assert.equal(probeCalls, 2);

      clock += 10 * 60_000;
      usedDiskBytes += 1 * 1024 ** 3;
      cpuTicks = { total: 2500, idle: 1550 };
      ramAvailBytes = 1 * 1024 ** 3;

      const s3 = await collectResourcesTelemetry(fakeCtx, { probes: dynamicProbes });
      assert.equal(s3.cached, false);
      assert.equal(probeCalls, 3);
      assert.equal(s3.snapshot.blocks.host.cpuPct.value, 50);
      assert.ok((s3.snapshot.blocks.host.diskDailyNetGrowthGb.value ?? 0) > 100, 'daily net growth extrapolated');
      assert.ok((s3.snapshot.blocks.host.diskEstDaysRemaining.value ?? 0) > 0, 'days remaining computed');
      assert.equal(s3.snapshot.blocks.ci.mainSha.value, 'abc1234');
      assert.equal(s3.snapshot.blocks.ci.mainCommitAgeMin.value, 10);
      assert.equal(s3.snapshot.blocks.eventLoop.kernelP95Ms.value, 12.5);
      assert.equal(s3.snapshot.verdict.level, 'lagging');
      assert.equal(s3.snapshot.verdict.label, '卡顿');
      assert.ok(s3.snapshot.verdict.culprit?.includes('leaf-runner'));
      const alpha = s3.snapshot.blocks.projects.items.find((w) => w.id === 'w-alpha');
      assert.ok(alpha);
      assert.equal(alpha.rssMb.value, 512);
      assert.equal(alpha.tokensPerMin.value, 200);
    });
  });

  it('computes Darwin vm_stat reclaimable RAM without os.freemem fallback, guards NaN diskRing poisoning, suppresses 0 GB/day overflow, and passes LC_ALL=C to ps', async () => {
    let clock = 1_765_500_000_000;
    await withResourcesStore('leaf-res-b7-', 'test-res-b7', (dbPath) => seedResourcesTestDb(dbPath, clock), async ({ store, fakeCtx }) => {
      const GB = 1024 ** 3;
      const totalPages = (16 * GB) / 16384;
      const freePages = Math.round(totalPages * 0.03);
      const inactivePages = Math.round(totalPages * 0.35);
      const purgeablePages = Math.round(totalPages * 0.08);
      const speculativePages = Math.round(totalPages * 0.02);
      const vmStatStdout = [
        'Mach Virtual Memory Statistics: (page size of 16384 bytes)',
        `Pages free:                               ${freePages}.`,
        'Pages active:                            398459.',
        `Pages inactive:                          ${inactivePages}.`,
        `Pages speculative:                        ${speculativePages}.`,
        'Pages throttled:                              0.',
        'Pages wired down:                        146801.',
        `Pages purgeable:                          ${purgeablePages}.`,
      ].join('\n');

      let vmStatEnvLcAll: string | undefined;
      const mockVmStatExec: ExecProbeFn = async (cmd, _args, opts) => {
        assert.equal(cmd, 'vm_stat');
        vmStatEnvLcAll = opts.env?.LC_ALL;
        return { stdout: vmStatStdout };
      };
      const darwinAvail = await defaultReadDarwinAvailableMem(mockVmStatExec);
      assert.equal(vmStatEnvLcAll, 'C');
      assert.ok(darwinAvail !== null && darwinAvail > 7.5 * GB && darwinAvail < 7.8 * GB);

      const baseDarwinProbes: ResourcesTelemetryProbes = {
        now: () => clock,
        platform: 'darwin',
        cpuCount: () => 8,
        loadavg: () => [1.2, 1.0, 0.9],
        totalmem: () => 16 * GB,
        freemem: () => freePages * 16384,
        readMemInfo: async () => null,
        readDarwinAvailableMem: () => defaultReadDarwinAvailableMem(mockVmStatExec),
        readProcStatCpu: async () => null,
        statfs: async () => ({ totalBytes: 200 * GB, availableBytes: 120 * GB }),
        statFileSize: async () => 8 * 1024 * 1024,
        sampleProcesses: async () => [],
        sampleGit: async () => null,
        probeKernelEventLoop: async () => null,
      };

      const macHealthy = await collectResourcesTelemetry(fakeCtx, { probes: baseDarwinProbes, bypassCache: true });
      assert.equal(macHealthy.snapshot.blocks.host.ramPct.value, 52);
      assert.equal(macHealthy.snapshot.blocks.host.ramPct.source, 'vm_stat');
      assert.equal(macHealthy.snapshot.verdict.level, 'ok');
      assert.equal(macHealthy.snapshot.verdict.label, '正常');

      const failingVmStatExec: ExecProbeFn = async () => {
        throw new Error('vm_stat failed');
      };
      assert.equal(await defaultReadDarwinAvailableMem(failingVmStatExec), null);
      const macUnknown = await collectResourcesTelemetry(fakeCtx, {
        probes: { ...baseDarwinProbes, readDarwinAvailableMem: () => defaultReadDarwinAvailableMem(failingVmStatExec) },
        bypassCache: true,
      });
      assert.equal(macUnknown.snapshot.blocks.host.ramAvailableBytes, null);
      assert.equal(macUnknown.snapshot.blocks.host.ramUsedBytes, null);
      assert.equal(macUnknown.snapshot.blocks.host.ramUsedGb.value, null);
      assert.equal(macUnknown.snapshot.blocks.host.ramPct.value, null);
      assert.equal(macUnknown.snapshot.verdict.level, 'ok');
      assert.equal(macUnknown.snapshot.verdict.label, '正常');

      const nanStatfs = await defaultStatfs('/any', async () => ({ bsize: 4096, blocks: 50_000_000, bavail: Number.NaN }));
      assert.equal(nanStatfs, null);

      clearResourcesCache(store);
      let statfsAvail = 100 * GB;
      const ringProbes: ResourcesTelemetryProbes = {
        ...baseDarwinProbes,
        platform: 'linux',
        freemem: () => 8 * GB,
        statfs: async () => ({ totalBytes: 200 * GB, availableBytes: statfsAvail }),
      };

      await collectResourcesTelemetry(fakeCtx, { probes: ringProbes, bypassCache: true });
      clock += 5 * 60_000;
      statfsAvail = Number.NaN;
      const nanSnap = await collectResourcesTelemetry(fakeCtx, { probes: ringProbes, bypassCache: true });
      assert.equal(nanSnap.snapshot.blocks.host.diskUsedGb.value, null);
      assert.equal(nanSnap.snapshot.blocks.host.diskPct.value, null);

      clock += 5 * 60_000;
      statfsAvail = 98 * GB;
      const recoveredSnap = await collectResourcesTelemetry(fakeCtx, { probes: ringProbes, bypassCache: true });
      assert.ok(Number.isFinite(recoveredSnap.snapshot.blocks.host.diskDailyNetGrowthGb.value));
      assert.ok((recoveredSnap.snapshot.blocks.host.diskDailyNetGrowthGb.value ?? 0) > 100);
      assert.ok(Number.isFinite(recoveredSnap.snapshot.blocks.host.diskEstDaysRemaining.value));

      clearResourcesCache(store);
      statfsAvail = 100 * GB;
      await collectResourcesTelemetry(fakeCtx, { probes: ringProbes, bypassCache: true });
      clock += 86_400_000;
      statfsAvail = 100 * GB - Math.round(0.003 * GB);
      const tinyDrift = await collectResourcesTelemetry(fakeCtx, { probes: ringProbes, bypassCache: true });
      assert.equal(tinyDrift.snapshot.blocks.host.diskDailyNetGrowthGb.value, 0);
      assert.equal(tinyDrift.snapshot.blocks.host.diskEstDaysRemaining.value, null);

      let capturedPsEnv: NodeJS.ProcessEnv | undefined;
      const prevLcAll = process.env.LC_ALL;
      process.env.LC_ALL = 'de_DE.UTF-8';
      try {
        const procs = await defaultSampleProcesses('darwin', async (cmd, args, opts) => {
          assert.equal(cmd, 'ps');
          assert.deepEqual(args, ['-ww', '-eo', 'pid=,ppid=,pcpu=,rss=,args=']);
          capturedPsEnv = opts.env;
          return { stdout: '  4242  41  37.5  204800 node packages/gateway/dist/index.js\n' };
        });
        assert.equal(capturedPsEnv?.LC_ALL, 'C');
        assert.deepEqual(procs, [
          { pid: 4242, ppid: 41, cpuPct: 37.5, rssKb: 204800, args: 'node packages/gateway/dist/index.js' },
        ]);
      } finally {
        if (prevLcAll === undefined) delete process.env.LC_ALL;
        else process.env.LC_ALL = prevLcAll;
      }
    });
  });

  it('excludes held/paused/terminal actors, user notifications, and future-scheduled timers from queueDepth so idle hosts never trigger false "偏忙 · 待处理队列积压"', async () => {
    const now = 1_797_230_500_000;
    const GB = 1024 ** 3;
    const seedQueueDb = (dbPath: string): void => {
      const kdb = openKernelDb(dbPath);
      kdb.inTransaction(() => {
        const insActor = kdb.raw.prepare(
          `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 'google/gemini-2.5-pro', '/tmp/w', 10000, 0, ?)`,
        );
        insActor.run('root', 'root', 'Root', null, null, 'idle', now);
        insActor.run('w-running', 'worker', 'Running', 'root', null, 'running', now);
        insActor.run('w-held', 'worker', 'Held', 'root', null, 'held', now);
        insActor.run('w-parked', 'worker', 'Parked', 'root', null, 'held', now);
        insActor.run('w-killed', 'worker', 'Killed', 'root', null, 'killed', now);
        insActor.run('w-stopped', 'worker', 'Stopped', 'root', null, 'closed', now);
        insActor.run('w-closed', 'worker', 'Closed', 'root', null, 'closed', now);
        insActor.run('w-exited', 'worker', 'Exited', 'root', null, 'exited', now);

        const insInbox = kdb.raw.prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, deliver_at, drained_at, created_at)
           VALUES (?, 'root', 'message', '{}', ?, NULL, ?)`,
        );
        for (let i = 0; i < 20; i += 1) insInbox.run('w-held', now - 10_000, now - 10_000);
        for (const inactive of ['w-parked', 'w-killed', 'w-stopped', 'w-closed', 'w-exited']) {
          insInbox.run(inactive, now - 10_000, now - 10_000);
          insInbox.run(inactive, now - 5_000, now - 5_000);
        }
        for (let i = 0; i < 10; i += 1) insInbox.run('user', now - 1_000, now - 1_000);
        for (let i = 0; i < 10; i += 1) insInbox.run('root', now + 60_000, now);
        insInbox.run('root', now - 1_000, now - 1_000);
        insInbox.run('w-running', now - 2_000, now - 2_000);
        insInbox.run('w-running', now, now);
      });
      kdb.close();
    };

    await withResourcesStore('leaf-res-qd-', 'test-res-qd', seedQueueDb, async ({ dbPath, fakeCtx }) => {
      const healthyProbes: ResourcesTelemetryProbes = {
        now: () => now,
        platform: 'linux',
        cpuCount: () => 8,
        loadavg: () => [0.02, 0.02, 0.01],
        readMemInfo: async () => ({ totalBytes: 16 * GB, availableBytes: 14 * GB }),
        readProcStatCpu: async () => null,
        statfs: async () => ({ totalBytes: 100 * GB, availableBytes: 80 * GB }),
        sampleProcesses: async () => [],
        sampleGit: async () => null,
        probeKernelEventLoop: async () => ({ enabled: true, recent: { p95Ms: 2, maxMs: 8 }, exceeds: 0 }),
        statFileSize: async () => 1024 * 1024,
      };

      const idleSnap = await collectResourcesTelemetry(fakeCtx, { probes: healthyProbes, bypassCache: true });
      assert.equal(idleSnap.snapshot.blocks.ci.queueDepth.value, 3);
      assert.equal(idleSnap.snapshot.verdict.level, 'ok');
      assert.equal(idleSnap.snapshot.verdict.label, '正常');
      assert.equal(idleSnap.snapshot.verdict.culprit, null);

      const kdb2 = openKernelDb(dbPath);
      kdb2.inTransaction(() => {
        const insInbox = kdb2.raw.prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, deliver_at, drained_at, created_at)
           VALUES ('w-running', 'root', 'message', '{}', ?, NULL, ?)`,
        );
        for (let i = 0; i < 17; i += 1) insInbox.run(now - 500, now - 500);
      });
      kdb2.close();

      const busySnap = await collectResourcesTelemetry(fakeCtx, { probes: healthyProbes, bypassCache: true });
      assert.equal(busySnap.snapshot.blocks.ci.queueDepth.value, 20);
      assert.equal(busySnap.snapshot.verdict.level, 'busy');
      assert.equal(busySnap.snapshot.verdict.label, '偏忙');
      assert.equal(busySnap.snapshot.verdict.culprit, '待处理队列积压 (20 项)');
    });
  });

  it('filters /api/resources spend by range, includes tombstones and subscription estimates, and attributes spend to turn model', async () => {
    const fixedNow = 1_790_000_000_000;
    const hourMs = 3_600_000;
    const dayMs = 86_400_000;
    const seedRangeDb = (dbPath: string): void => {
      const kdb = openKernelDb(dbPath);
      kdb.inTransaction(() => {
        kdb.raw
          .prepare(
            `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
             VALUES
               ('root', 'root', 'Primary', NULL, NULL, 'idle', 'anthropic/claude-sonnet-4', '/tmp/shared-proj', 100000, 100, ?),
               ('w-sub', 'worker', 'SubWorker', 'root', 'root', 'idle', 'codex', '/tmp/shared-proj', 100000, 0, ?)`,
          )
          .run(fixedNow - hourMs, fixedNow - hourMs);
        // Historical model switch on root: 40c on anthropic (2h ago), 60c on openai (5d ago).
        kdb.raw
          .prepare(
            `INSERT INTO api_spend (accounting_id, actor_id, cost_microcents, cost_cents, remainder, created_at, meta)
             VALUES
               ('api-2h', 'root', 40000000, 40, 0, ?, '{"model":"anthropic/claude-sonnet-4","billingMode":"billed","inputTokens":10000,"outputTokens":1000}'),
               ('api-5d', 'root', 60000000, 60, 0, ?, '{"model":"openai/gpt-5","billingMode":"billed","inputTokens":15000,"outputTokens":1500}'),
               ('api-reaped-20d', 'w-reaped-ledger', 120000000, 120, 0, ?, '{"model":"google/gemini-2.5-pro","billingMode":"billed","inputTokens":20000,"outputTokens":2000}')`,
          )
          .run(fixedNow - 2 * hourMs, fixedNow - 5 * dayMs, fixedNow - 20 * dayMs);
        // Unmirrored provider spend 35d ago + subscription estimate 1h ago.
        kdb.raw
          .prepare(
            `INSERT INTO provider_spend_accounting (accounting_id, actor_id, turn_id, lease_epoch, kind, cost_cents, input_tokens, output_tokens, created_at)
             VALUES ('prov-35d', 'w-reaped-prov', 't-35d', 1, 'main', 30, 5000, 500, ?)`,
          )
          .run(fixedNow - 35 * dayMs);
        kdb.raw
          .prepare(
            `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, token_count, cost_cents, created_at, meta)
             VALUES ('m-sub-1h', 'w-sub', 't-sub', 'assistant', 'assistant', 'done', 20, 0, ?, '{"model":"codex","billingMode":"subscription_estimated","subscriptionEstimatedCents":25,"inputTokens":8000,"outputTokens":400}')`,
          )
          .run(fixedNow - hourMs);
        // Tombstones: one backed by api_spend (must not double-count), one unbacked legacy rollup (must appear in range=all).
        kdb.raw
          .prepare(
            `INSERT INTO actor_spend_tombstones (actor_id, project_id, spent_cents, deleted_at)
             VALUES
               ('w-reaped-ledger', 'root', 120, ?),
               ('w-reaped-prov', 'root', 30, ?),
               ('__rollup:root', 'root', 250, ?)`,
          )
          .run(fixedNow - 10 * dayMs, fixedNow - 10 * dayMs, fixedNow - 40 * dayMs);
      });
      kdb.close();
    };

    await withResourcesStore('leaf-res-range-', 'test-res-range', seedRangeDb, async ({ dbPath, tracesDir, store }) => {
      const gw = new GatewayServer({
        host: '127.0.0.1',
        port: 0,
        stateDbPath: dbPath,
        tracesDir,
        store,
        autoDiscoverPlugins: false,
        consoleDistDir: null,
        requireAuth: false,
        now: () => fixedNow,
      });
      try {
        const addr = await gw.start();
        const r24 = await fetchJson<Record<string, any>>(`${addr.url}/api/resources?range=24h`);
        const r7 = await fetchJson<Record<string, any>>(`${addr.url}/api/resources?range=7d`);
        const r30 = await fetchJson<Record<string, any>>(`${addr.url}/api/resources?range=30d`);
        const rAll = await fetchJson<Record<string, any>>(`${addr.url}/api/resources?range=all`);

        assert.equal(r24.status, 200);
        assert.equal(r24.body.range, '24h');
        assert.equal(r24.body.spend.billedCostCents, 40);
        assert.equal(r24.body.spend.subscriptionEstimatedCents, 25);
        assert.equal(r24.body.spend.estimatedEquivalentCents, 65);
        assert.equal(r24.body.providers.find((p: any) => p.provider === 'anthropic')?.spentCents, 40);
        assert.equal(r24.body.providers.find((p: any) => p.provider === 'openai')?.spentCents ?? 0, 0);
        assert.equal(r24.body.providers.find((p: any) => p.provider === 'codex')?.subscriptionEstimatedCents, 25);

        assert.equal(r7.body.range, '7d');
        assert.equal(r7.body.spend.billedCostCents, 100);
        assert.equal(r7.body.providers.find((p: any) => p.provider === 'anthropic')?.spentCents, 40);
        assert.equal(r7.body.providers.find((p: any) => p.provider === 'openai')?.spentCents, 60);

        assert.equal(r30.body.range, '30d');
        assert.equal(r30.body.spend.billedCostCents, 220);
        assert.equal(r30.body.providers.find((p: any) => p.provider === 'google')?.spentCents, 120);

        assert.equal(rAll.body.range, 'all');
        // 40 (2h) + 60 (5d) + 120 (reaped ledger, not double-counted) + 30 (reaped prov, not double-counted) + 250 (unbacked rollup tombstone) = 500
        assert.equal(rAll.body.spend.billedCostCents, 500);
        assert.equal(rAll.body.spend.subscriptionEstimatedCents, 25);
        assert.equal(rAll.body.spend.estimatedEquivalentCents, 525);
        assert.equal(rAll.body.spend.tombstoneSpentCents, 400);
        assert.equal(rAll.body.providers.find((p: any) => p.provider === 'archived')?.spentCents, 250);
      } finally {
        await gw.close();
      }
    });
  });

  it('prevents shared-directory RSS/CPU N-fold multiplication, computes real usage tokensPerMin, and surfaces concurrent CPU+disk overload in verdict', async () => {
    const clock = 1_795_000_000_000;
    const GB = 1024 ** 3;
    const seedDistortionDb = (dbPath: string): void => {
      const kdb = openKernelDb(dbPath);
      kdb.inTransaction(() => {
        const insActor = kdb.raw.prepare(
          `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 'google/gemini-2.5-pro', ?, 10000, 0, ?)`,
        );
        insActor.run('root', 'root', 'Primary', null, null, 'idle', '/tmp/shared-workspace-dir', clock - 10_000);
        insActor.run('w-alpha', 'worker', 'Alpha', 'root', 'root', 'running', '/tmp/shared-workspace-dir', clock - 60_000);
        insActor.run('w-beta', 'worker', 'Beta', 'root', 'root', 'running', '/tmp/shared-workspace-dir', clock - 60_000);

        // Finished turn with tiny summary token_count (142) vs real 150,000 usage tokens -> 10,000 tok/min over 15m window.
        kdb.raw
          .prepare(
            `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, token_count, cost_cents, created_at, meta)
             VALUES ('m-alpha-usage', 'w-alpha', 't1', 'assistant', 'assistant', 'short summary', 142, 10, ?, ?)`,
          )
          .run(clock - 120_000, JSON.stringify({ usage: { inputTokens: 140_000, outputTokens: 10_000 } }));

        // Running turn with in-flight api_spend step checkpoint (no finalized messages_meta row yet) -> 3,000 tok/min.
        kdb.raw
          .prepare(
            `INSERT INTO api_spend (accounting_id, actor_id, cost_microcents, cost_cents, remainder, created_at, meta)
             VALUES ('api-beta-step1', 'w-beta', 5000000, 5, 0, ?, ?)`,
          )
          .run(clock - 30_000, JSON.stringify({ inputTokens: 42_000, outputTokens: 3_000 }));
      });
      kdb.close();
    };

    await withResourcesStore('leaf-res-attrib-', 'test-res-attrib', seedDistortionDb, async ({ fakeCtx }) => {
      const pid = process.pid;
      const probes: ResourcesTelemetryProbes = {
        now: () => clock,
        platform: 'linux',
        cpuCount: () => 4,
        loadavg: () => [8.0, 6.0, 4.0], // loadRatio = 2.0 >= 1.5 (severe CPU overload)
        readMemInfo: async () => ({ totalBytes: 16 * GB, availableBytes: 8 * GB }),
        readProcStatCpu: async () => null,
        statfs: async () => ({ totalBytes: 200 * GB, availableBytes: 10 * GB }), // 95% disk usage (>= 90%)
        statFileSize: async () => 4 * 1024 * 1024,
        sampleProcesses: async () => [
          { pid, ppid: 1, cpuPct: 5.0, rssKb: 200 * 1024, args: 'node packages/gateway/src/index.ts --cwd /tmp/shared-workspace-dir --leaf-instance=inst1' },
          { pid: pid + 1, ppid: 1, cpuPct: 6.0, rssKb: 150 * 1024, args: 'node packages/kernel/src/index.ts /root/.config --cwd /tmp/shared-workspace-dir --leaf-instance=inst1' },
          { pid: pid + 2, ppid: 1, cpuPct: 4.0, rssKb: 100 * 1024, args: 'node packages/cli/src/runner-daemon.ts --cwd /tmp/shared-workspace-dir --leaf-instance=inst1' },
          { pid: pid + 10, ppid: pid + 2, cpuPct: 40.0, rssKb: 500 * 1024, args: '/usr/local/bin/codex exec --cwd /tmp/shared-workspace-dir --home /dev/shm/w-alpha' },
          { pid: pid + 11, ppid: pid + 10, cpuPct: 10.0, rssKb: 100 * 1024, args: 'node child-helper.mjs --cwd /tmp/shared-workspace-dir' },
          { pid: pid + 20, ppid: pid + 2, cpuPct: 16.0, rssKb: 400 * 1024, args: '/usr/local/bin/claude --cwd /tmp/shared-workspace-dir --actor=w-beta' },
        ],
        sampleGit: async () => null,
        probeKernelEventLoop: async () => ({ enabled: true, recent: { p95Ms: 5, maxMs: 12 }, exceeds: 0 }),
      };

      const { snapshot } = await collectResourcesTelemetry(fakeCtx, { probes, bypassCache: true });
      const items = snapshot.blocks.projects.items;
      const rootItem = items.find((w) => w.id === 'root');
      const alphaItem = items.find((w) => w.id === 'w-alpha');
      const betaItem = items.find((w) => w.id === 'w-beta');

      assert.ok(rootItem && alphaItem && betaItem);
      // Shared directory basename must never leak sibling/gateway RSS/CPU onto idle root or cross-attribute workers.
      assert.equal(rootItem.rssMb.value, null);
      assert.equal(rootItem.cpuPct.value, null);
      assert.equal(alphaItem.rssMb.value, 600); // 500 + 100 child
      assert.equal(alphaItem.cpuPct.value, 50); // 40 + 10 child
      assert.equal(betaItem.rssMb.value, 400);
      assert.equal(betaItem.cpuPct.value, 16);

      // Real usage tokensPerMin (never summary token_count) including in-flight running turn checkpoints.
      assert.equal(alphaItem.tokensPerMin.value, 10_000);
      assert.equal(betaItem.tokensPerMin.value, 3_000);

      // High disk (>= 90%) must NOT mask severe CPU overload (loadRatio >= 1.5).
      assert.equal(snapshot.verdict.level, 'lagging');
      assert.equal(snapshot.verdict.label, '卡顿');
      assert.match(snapshot.verdict.culprit ?? '', /CPU 过载/);
      assert.match(snapshot.verdict.culprit ?? '', /磁盘空间紧张/);
    });
  });
});

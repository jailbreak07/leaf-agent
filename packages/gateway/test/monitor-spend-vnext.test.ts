import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { after, before, describe, it, test, type TestContext } from 'node:test';
import { KernelClient, KernelServer, openKernelDb } from '../../kernel/src/index.ts';
import { readSpendFreshnessWatermark, WORKSPACE_BUDGET_RESERVATIONS_DDL } from '../../store/src/index.ts';
import { buildMonitorSpendAsync, getMonitorSpendFreshnessToken, SPEND_WINDOWS } from '../src/routes/monitor-spend.ts';
import { GatewayServer, startGateway } from '../src/server.ts';
import { fetchJson, postJson } from './helpers/http.ts';
import { startGatewayStack } from './helpers/stack.ts';

describe("Monitor spend vNext projections", () => {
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
    dailyAvgUsd?: number;
    currency?: string;
    updatedAt?: number;
    pools: QuotaPoolItem[];
    breakdown: SpendBreakdownItem[];
    destinations: SpendDestinationItem[];
  }

  describe('GET /api/monitor/spend vNext regressions (Slice V4)', () => {
    let tmpDir: string;
    let kernelDb: ReturnType<typeof openKernelDb>;
    let kernel: KernelServer;
    let kc: KernelClient;
    let gw: GatewayServer;
    let baseUrl: string;

    before(async () => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-gw-monitor-spend-vnext-'));
      const dbPath = path.join(tmpDir, 'state.db');
      const tracesDir = path.join(tmpDir, 'traces');
      const uploadsDir = path.join(tmpDir, 'uploads');
      const settingsPath = path.join(tmpDir, 'settings.json');
      const workRoot = path.join(tmpDir, 'work');
      const socketPath = path.join(tmpDir, 'kernel.sock');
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
        availableModels: ['agy-cli/gemini-4-neon', 'devin/swe-2-1'],
        defaultModel: 'agy-cli/gemini-4-neon',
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

    it('excludes exited historical projects from pools and never multiplies worker budgets into project limit', async () => {
      const now = Date.now();
      const insertActor = kernelDb.raw.prepare(
        `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );

      kernelDb.raw.exec('DELETE FROM actors');
      kernelDb.raw.exec('BEGIN');
      try {
        // Root actor (Master)
        insertActor.run(
          'agent1',
          'root',
          'Master',
          null,
          null,
          'idle',
          'agy-cli/gemini-4-neon',
          null,
          10_000_000,
          9281,
          now - 1000,
        );

        // Active project with 15 workers all sharing 10_000_000 budget_cents (16 actors total)
        insertActor.run(
          'agent205',
          'worker',
          'example-console',
          'agent1',
          'agent205',
          'running',
          'agy-cli/gemini-4-neon',
          null,
          10_000_000,
          10508,
          now - 1000,
        );
        for (let i = 0; i < 15; i += 1) {
          insertActor.run(
            `worker-console-${i}`,
            'worker',
            `Console Worker ${i}`,
            'agent205',
            'agent205',
            'exited',
            'agy-cli/gemini-4-neon',
            null,
            10_000_000, // MUST NOT be summed 15x into project limit
            i === 0 ? 496 : 0, // total project spend = 10508 + 496 = 11004 ($110.04)
            now - 2000,
          );
        }

        // Active project with explicit custom budget ($50) and $0 spent -> kept
        insertActor.run(
          'proj-explicit-zero',
          'worker',
          'Explicit Budget Project',
          'agent1',
          'proj-explicit-zero',
          'idle',
          'devin/swe-2-1',
          null,
          5000,
          0,
          now - 1000,
        );

        // Active project with default sentinel cap ($100k) and $0 spent -> filtered out
        insertActor.run(
          'proj-sentinel-zero',
          'worker',
          'Unused Default Cap',
          'agent1',
          'proj-sentinel-zero',
          'idle',
          'agy-cli/gemini-4-neon',
          null,
          10_000_000,
          0,
          now - 1000,
        );

        // 60 historical exited/closed/killed projects that MUST NOT pollute quota pools
        const deadStatuses = ['exited', 'closed', 'killed'] as const;
        for (let i = 0; i < 60; i += 1) {
          insertActor.run(
            `hist-proj-${i}`,
            'worker',
            `Historical Project ${i}`,
            'agent1',
            `hist-proj-${i}`,
            deadStatuses[i % deadStatuses.length],
            'agy-cli/gemini-4-neon',
            null,
            10_000_000,
            150,
            now - 20 * 86_400_000,
          );
        }
        kernelDb.raw.exec('COMMIT');
      } catch (err) {
        kernelDb.raw.exec('ROLLBACK');
        throw err;
      }

      const res = await fetchJson<SpendQuotaPayload>(`${baseUrl}/api/monitor/spend?window=7d`);
      assert.equal(res.status, 200);

      // Only 3 active deduplicated pools: example-console, Master, Explicit Budget Project
      assert.equal(res.body.pools.length, 3);

      const consolePool = res.body.pools.find((p) => p.name === 'example-console');
      assert.ok(consolePool, 'expected example-console pool');
      assert.equal(consolePool.used, 110.04);
      assert.equal(consolePool.limit, 100000); // NOT 1600000!
      assert.equal(consolePool.unit, 'USD');
      assert.equal(consolePool.provider, 'agy-cli');

      const masterPool = res.body.pools.find((p) => p.name === 'Master');
      assert.ok(masterPool, 'expected root actor labeled Master');
      assert.equal(masterPool.used, 92.81);
      assert.equal(masterPool.limit, 100000);

      const explicitPool = res.body.pools.find((p) => p.name === 'Explicit Budget Project');
      assert.ok(explicitPool, 'expected explicit custom budget project even with $0 spend');
      assert.equal(explicitPool.limit, 50);
      assert.equal(explicitPool.provider, 'devin');

      // Breakdown uses 'Master' for root and aggregates non-zero spend accurately
      assert.equal(res.body.totalUsd, 202.85);
      assert.ok(res.body.breakdown.some((b) => b.label === 'Master' && b.amountUsd === 92.81));
      assert.ok(res.body.breakdown.some((b) => b.label === 'example-console' && b.amountUsd === 110.04));
      assert.equal(res.body.destinations.length, 1);
      assert.equal(res.body.destinations[0]!.name, 'unknown');
      assert.equal(res.body.destinations[0]!.amountUsd, 202.85);
    });

    it('anchors 24h window to latest recorded activity on snapshots older than 24h so breakdown and lines stay non-empty', async () => {
      const dayMs = 86_400_000;
      const snapshotTime = Date.now() - 3 * dayMs; // 3 days ago (simulating staging DB snapshot)

      const insertActor = kernelDb.raw.prepare(
        `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );

      kernelDb.raw.exec('DELETE FROM actors');
      kernelDb.raw.exec('BEGIN');
      try {
        insertActor.run(
          'snap-proj-1',
          'worker',
          'Console Snapshot',
          null,
          'snap-proj-1',
          'running',
          'agy-cli/gemini-4-neon',
          null,
          50000,
          12500, // $125.00 at snapshotTime
          snapshotTime,
        );
        insertActor.run(
          'snap-proj-2',
          'worker',
          'Kernel Snapshot',
          null,
          'snap-proj-2',
          'idle',
          'devin/swe-2-1',
          null,
          25000,
          4500, // $45.00 5 days before snapshotTime (inside 7d/30d, outside 24h)
          snapshotTime - 5 * dayMs,
        );
        kernelDb.raw.exec('COMMIT');
      } catch (err) {
        kernelDb.raw.exec('ROLLBACK');
        throw err;
      }

      const r24h = await fetchJson<SpendQuotaPayload>(`${baseUrl}/api/monitor/spend?window=24h`);
      assert.equal(r24h.status, 200);
      assert.equal(r24h.body.totalUsd, 125);
      assert.equal(r24h.body.breakdown.length, 1);
      assert.equal(r24h.body.breakdown[0]!.label, 'Console Snapshot');
      assert.equal(r24h.body.destinations.length, 1);
      assert.equal(r24h.body.destinations[0]!.name, 'unknown');

      const r30d = await fetchJson<SpendQuotaPayload>(`${baseUrl}/api/monitor/spend?window=30d`);
      assert.equal(r30d.status, 200);
      assert.equal(r30d.body.totalUsd, 170);
      assert.equal(r30d.body.breakdown.length, 2);
      assert.equal(r30d.body.destinations.length, 1);
      assert.equal(r30d.body.destinations[0]!.name, 'unknown');
      assert.equal(r30d.body.destinations[0]!.amountUsd, 170);
    });
  });
});

describe("Clean workspace import spend epoch reset", () => {
  test('importing a clean workspace drops residual spend from the previous epoch', async t => {
    const stack = await startGatewayStack({
      prefix: 'leaf-i5403-restore-spend-',
      createWorkDir: true,
      gatewayOptions: { requireAuth: false },
      seed({ raw }, { workDir }) {
        raw
          .prepare("INSERT INTO actors(id,kind,name,status,work_dir,updated_at) VALUES ('root','root','Root','idle',?,1)")
          .run(workDir);
      },
    });
    t.after(stack.cleanup);

    const exported = await fetchJson<Record<string, unknown>>(`${stack.baseUrl}/api/workspace/export?attachments=true`);
    assert.equal(exported.status, 200, exported.raw);
    const backup = JSON.stringify(exported.body);

    const reset = await postJson(`${stack.baseUrl}/api/workspace/reset?confirm=true`, { confirm: true });
    assert.equal(reset.status, 200, reset.raw);

    const now = Date.now();
    stack.db.raw
      .prepare(`
        INSERT INTO api_spend(accounting_id, actor_id, cost_microcents, cost_cents, remainder, created_at, meta)
        VALUES ('stale-api-spend', 'root', 777000000, 777, 0, ?, '{"billingMode":"billed"}')
      `)
      .run(now);
    stack.db.raw
      .prepare(`
        INSERT INTO provider_spend_accounting(
          accounting_id, actor_id, turn_id, lease_epoch, kind, cost_cents, input_tokens, output_tokens, created_at
        ) VALUES ('stale-provider-spend', 'root', 'stale-turn', 1, 'main', 11, 10, 20, ?)
      `)
      .run(now);
    stack.db.raw
      .prepare(`
        INSERT INTO actor_spend_tombstones(actor_id, project_id, spent_cents, deleted_at)
        VALUES ('stale-worker', 'stale-project', 13, ?)
      `)
      .run(now);

    const before = await fetchJson<{ billedCostCents: number }>(`${stack.baseUrl}/api/monitor/spend?window=all`);
    assert.equal(before.status, 200, before.raw);
    assert.equal(before.body.billedCostCents, 788);

    const restored = await postJson(`${stack.baseUrl}/api/workspace/import`, exported.body);
    assert.equal(restored.status, 200, restored.raw);

    const after = await fetchJson<{ billedCostCents: number; lifetimeSpentCents: number }>(
      `${stack.baseUrl}/api/monitor/spend?window=all`,
    );
    assert.equal(after.status, 200, after.raw);
    assert.equal(after.body.billedCostCents, 0);
    assert.equal(after.body.lifetimeSpentCents, 0);
    for (const table of ['api_spend', 'provider_spend_accounting', 'actor_spend_tombstones']) {
      assert.equal(stack.db.raw.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get(), undefined, `${table} should be empty`);
    }

    // Explicit spend arrays remain opt-in and are replayed after the clean sweep.
    const resetAgain = await postJson(`${stack.baseUrl}/api/workspace/reset?confirm=true`, { confirm: true });
    assert.equal(resetAgain.status, 200, resetAgain.raw);
    const importedSpend = {
      ...(exported.body as Record<string, unknown>),
      apiSpend: [{
        accounting_id: 'restored-api-spend', actor_id: 'root', cost_microcents: 7_000_000,
        cost_cents: 7, remainder: 0, created_at: now, meta: '{"billingMode":"billed"}',
      }],
      providerSpendAccounting: [{
        accounting_id: 'restored-provider-spend', actor_id: 'root', turn_id: 'restored-turn',
        lease_epoch: 1, kind: 'main', cost_cents: 7, input_tokens: 10, output_tokens: 20, created_at: now,
      }],
      actorSpendTombstones: [{ actor_id: 'restored-worker', project_id: 'restored-project', spent_cents: 3, deleted_at: now }],
    };
    const restoredSpend = await postJson(`${stack.baseUrl}/api/workspace/import`, importedSpend);
    assert.equal(restoredSpend.status, 200, restoredSpend.raw);
    assert.equal(stack.db.raw.prepare('SELECT cost_cents FROM api_spend WHERE accounting_id=?').get('restored-api-spend')?.cost_cents, 7);
    assert.equal(stack.db.raw.prepare('SELECT cost_cents FROM provider_spend_accounting WHERE accounting_id=?').get('restored-provider-spend')?.cost_cents, 7);
    assert.equal(stack.db.raw.prepare('SELECT spent_cents FROM actor_spend_tombstones WHERE actor_id=?').get('restored-worker')?.spent_cents, 3);
  });
});

describe("Atomic window expansion, rowid catch-up, and watermark refresh", () => {
  async function workspace(t: TestContext) {
    const stack = await startGatewayStack({ gatewayOptions: { requireAuth: false } });
    t.after(stack.cleanup);
    const { db, gateway: { store }, baseUrl } = stack;
    const now = Date.now();
    const insert = db.raw.prepare(`INSERT INTO messages_meta
      (id, actor_id, role, kind, cost_cents, created_at) VALUES (?, 'root', 'assistant', 'assistant', 1, ?)`);
    const seedPages = (at: number) => db.inTransaction(() => {
      for (let i = 0; i < 2_500; ++i) insert.run(`page-${i}`, at);
    });
    const http = (window: string) =>
      fetchJson<{ billedCostCents: number }>(`${baseUrl}/api/monitor/spend?window=${window}`);
    const read = (window: string) => buildMonitorSpendAsync(store, SPEND_WINDOWS.get(window)!, now);
    return { raw: db.raw, store, now, insert, seedPages, http, read };
  }

  // Fault the actual second page, after the generator has consumed 1,000 rows.
  function failSecondPage(db: DatabaseSync, query: RegExp) {
    const prepare = db.prepare.bind(db);
    let pages = 0;
    db.prepare = (sql: string) => {
      const stmt = prepare(sql);
      if (query.test(sql)) {
        const all = stmt.all.bind(stmt);
        stmt.all = (...params: Parameters<typeof all>) => {
          if (++pages === 2) throw new Error('SQLITE_BUSY on second page');
          return all(...params);
        };
      }
      return stmt;
    };
  }

  test('HTTP window expansion retries a failed page without publishing partial history', async t => {
    const { store, now, insert, seedPages, http, read } = await workspace(t);
    insert.run('today', now);
    seedPages(now - 2 * 86_400_000);
    failSecondPage(store.db, /FROM messages_meta mm\s+WHERE mm.kind = \?[\s\S]*mm.created_at < \?/);
    assert.equal((await http('24h')).body.billedCostCents, 1);
    assert.ok((await http('30d')).status >= 500);
    assert.equal((await http('30d')).body.billedCostCents, 2_501);
    assert.equal((await read('all')).billedCostCents, 2_501);
  });

  test('rowid catch-up retries a failed page without folding the same turns into warm windows twice', async t => {
    const { store, now, insert, seedPages, read } = await workspace(t);
    insert.run('today', now);
    failSecondPage(store.db, /FROM messages_meta mm NOT INDEXED/);
    assert.equal((await read('24h')).billedCostCents, 1);
    seedPages(now);
    await assert.rejects(read('24h'), /SQLITE_BUSY on second page/);
    assert.equal((await read('24h')).billedCostCents, 2_501);
    assert.equal((await read('all')).tokens.turnCount, 2_501);
  });

  test('concurrent async spend reads across expansion pages see each turn once', async t => {
    const { store, now, insert, seedPages, read } = await workspace(t);
    insert.run('today', now);
    seedPages(now - 2 * 86_400_000);
    assert.equal((await read('24h')).billedCostCents, 1);

    // Exceed the time slice at every page boundary, even on a fast machine.
    let time = performance.now();
    t.mock.method(performance, 'now', () => (time += 10));
    let finished = false;
    const expanding = read('30d').finally(() => { finished = true; });
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(finished, false, 'the concurrent read must overlap the expansion');
    const concurrent = buildMonitorSpendAsync(store, SPEND_WINDOWS.get('30d')!, now);
    const [asyncResult, concurrentResult] = await Promise.all([expanding, concurrent]);
    const warm = await read('30d');
    assert.deepEqual([concurrentResult, asyncResult, warm].map(s => s.billedCostCents), [2_501, 2_501, 2_501]);
    assert.equal((await read('all')).tokens.turnCount, 2_501);
  });

  function seedApiGap(db: DatabaseSync, now: number) {
    db.exec(`
      INSERT INTO api_spend VALUES ('a1', 'root', 10000000, 10, 0, ${now}, '{}'),
        ('a2', 'root', 20000000, 20, 0, ${now}, '{}'), ('a3', 'root', 30000000, 30, 0, ${now}, '{}');
      DELETE FROM api_spend WHERE rowid = 2;
    `);
  }

  test('a backfill below MAX(rowid) refreshes the watermark, HTTP token and warm spend', async t => {
    const { raw, store, now, http, read } = await workspace(t);
    seedApiGap(raw, now);
    assert.equal((await http('24h')).body.billedCostCents, 40);
    const before = readSpendFreshnessWatermark(store.db).api;
    const token = getMonitorSpendFreshnessToken(store);
    raw.prepare(`INSERT INTO api_spend
      (rowid, accounting_id, actor_id, cost_microcents, cost_cents, remainder, created_at, meta)
      VALUES (2, 'backfill', 'root', 500000000, 500, 0, ?, '{}')`).run(now);
    const after = readSpendFreshnessWatermark(store.db).api;
    assert.equal(after.last, before.last);
    assert.equal((await http('24h')).body.billedCostCents, 540);
    assert.notEqual(after.revision, before.revision);
    assert.notEqual(getMonitorSpendFreshnessToken(store), token);
    assert.equal((await read('all')).billedCostCents, 540);
  });

  test('REPLACE on a default SQLite connection supersedes the old API charge even with a new rowid', async t => {
    const { raw, store, now, read } = await workspace(t);
    seedApiGap(raw, now);
    assert.equal((await read('24h')).billedCostCents, 40);
    const writer = new DatabaseSync(store.dbPath);
    try {
      assert.equal(writer.prepare('PRAGMA recursive_triggers').get()?.recursive_triggers, 0);
      const replace = writer.prepare(`INSERT OR REPLACE INTO api_spend VALUES ('a1', 'root', ?, ?, 0, ?, '{}')`);
      const totals: number[] = [];
      for (const cents of [100, 999]) {
        replace.run(cents * 1_000_000, cents, now);
        totals.push((await read('24h')).billedCostCents);
      }
      assert.deepEqual(totals, [130, 1_029]);
      assert.equal((await read('all')).tokens.turnCount, 2);
    } finally {
      writer.close();
    }
  });

  test('all spend sources distinguish appends, gap fills, primary-key and rowid-only replacements', async t => {
    const { store, now, read } = await workspace(t);
    const writer = new DatabaseSync(store.dbPath);
    try {
      const message = writer.prepare(`INSERT OR REPLACE INTO messages_meta
        (rowid, id, actor_id, role, kind, cost_cents, created_at) VALUES (?, ?, 'root', 'assistant', 'assistant', ?, ?)`);
      const api = writer.prepare(`INSERT OR REPLACE INTO api_spend
        (rowid, accounting_id, actor_id, cost_microcents, cost_cents, remainder, created_at, meta)
        VALUES (?, ?, 'root', ?, ?, 0, ?, '{}')`);
      const provider = writer.prepare(`INSERT OR REPLACE INTO provider_spend_accounting
        (rowid, accounting_id, actor_id, turn_id, lease_epoch, kind, cost_cents, created_at)
        VALUES (?, ?, 'root', 'provider-only', 0, 'main', ?, ?)`);
      const tombstone = writer.prepare(`INSERT OR REPLACE INTO actor_spend_tombstones
        (rowid, actor_id, spent_cents, deleted_at) VALUES (?, ?, ?, ?)`);
      const write = (rowid: number | null, id: string, cents: number) => {
        message.run(rowid, id, cents, now);
        api.run(rowid, `api-${id}`, cents * 1_000_000, cents, now);
        provider.run(rowid, `provider-${id}`, cents, now);
        tombstone.run(rowid, id, cents, now);
      };
      let previous = readSpendFreshnessWatermark(store.db);
      const check = async (last: number, changed: boolean, cents: number) => {
        const current = readSpendFreshnessWatermark(store.db);
        for (const key of ['messages', 'api', 'provider', 'tombstones'] as const) {
          assert.equal(current[key].last, last, key);
          assert.equal(current[key].revision !== previous[key].revision, changed, key);
        }
        previous = current;
        const result = await read('all');
        assert.equal(result.billedCostCents, cents * 3);
        assert.equal(result.lifetimeSpentCents, cents);
      };
      write(null, 'first', 1);
      await check(1, false, 1);
      write(3, 'third', 3);
      await check(3, false, 4);
      write(2, 'second', 2);
      await check(3, true, 6);
      write(null, 'first', 10);
      await check(4, true, 15);
      write(4, 'new-key', 20);
      await check(4, true, 25);
      write(0, 'zero', 4);
      write(-1, 'negative', 5);
      await check(4, true, 34);
      write(null, 'append', 6);
      await check(5, false, 40);
    } finally {
      writer.close();
    }
  });

  test('a read-only gateway falls back safely until the kernel installs INSERT triggers', async t => {
    const { raw, store, now, read } = await workspace(t);
    raw.exec('DROP TRIGGER spend_api_conflict; DROP TRIGGER spend_api_backfill;');
    const insert = raw.prepare(`INSERT INTO api_spend
      (rowid, accounting_id, actor_id, cost_microcents, cost_cents, remainder, created_at, meta)
      VALUES (?, ?, 'root', 10000000, 10, 0, ?, '{}')`);
    insert.run(0, 'zero', now);
    assert.equal((await read('all')).billedCostCents, 10);
    insert.run(-1, 'negative', now);
    assert.equal((await read('all')).billedCostCents, 20);
    raw.exec(WORKSPACE_BUDGET_RESERVATIONS_DDL);
    assert.equal(typeof readSpendFreshnessWatermark(store.db).api.revision, 'number');
    assert.equal((await read('24h')).billedCostCents, 20);
  });
});

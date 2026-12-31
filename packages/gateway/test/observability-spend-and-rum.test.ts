import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  closeBrowserWithTimeout,
  isLocalChromiumAvailable,
  launchLocalChromium,
  resolveConsoleDistDir,
} from '../../../scripts/lib/playwright-resolver.ts';
import { openKernelDb, type KernelDb } from '../../kernel/src/index.ts';
import { queryTurnTelemetryDiagnostics, TURN_TELEMETRY_QUERY_SQL } from '../../store/src/index.ts';
import { GatewayRoStore, GatewayServer, type GatewayServerOptions } from '../src/index.ts';
import {
  buildMonitorSpendAsync,
  MONITOR_SPEND_MSG_ALL_SQL,
  MONITOR_SPEND_MSG_WINDOW_SQL,
  SPEND_WINDOWS,
} from '../src/routes/monitor-spend.ts';
import {
  MAX_RUM_ERROR_KEYS,
  MAX_RUM_PAYLOAD_BYTES,
  MAX_RUM_ROUTE_KEYS,
  RUM_RATE_LIMIT_MAX,
  normalizeRumRoute,
  sanitizeRumFingerprint,
} from '../src/routes/telemetry-rum.ts';
import { fetchJson, rawRequest } from './helpers/http.ts';
import { startGatewayStack } from './helpers/stack.ts';
import { makeTmpDir } from './helpers/tmp.ts';

async function startTelemetryGateway(opts: {
  prefix: string;
  seed?: (kdb: KernelDb) => void;
  keepDbOpen?: boolean;
  gatewayOptions?: Partial<GatewayServerOptions>;
}) {
  const stack = await startGatewayStack({
    prefix: opts.prefix,
    seed: (kdb) => {
      if (opts.seed) {
        opts.seed(kdb);
      } else {
        const now = Date.now();
        kdb.inTransaction(() => {
          kdb.raw
            .prepare(
              `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
               VALUES ('root', 'root', 'Master', NULL, NULL, 'idle', 'test/model', '/tmp', 1000, 0, ?)`,
            )
            .run(now);
          kdb.raw
            .prepare(
              `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, parent_id, created_at, updated_at, meta)
               VALUES ('I1', 1, 'RUM Test Issue', 'Body text', 'todo', 2, 'root', NULL, ?, ?, '{}')`,
            )
            .run(now, now);
        });
      }
    },
    kernelOptions: { disableTimers: true },
    gatewayOptions: {
      requireAuth: false,
      outbound: { log: () => {} },
      ...opts.gatewayOptions,
    },
  });

  return {
    dir: stack.dir,
    kdb: stack.db,
    store: stack.gateway.store,
    gw: stack.gateway,
    url: stack.baseUrl,
    cleanup: stack.cleanup,
  };
}

describe('Gateway Observability Phase 2: zero-cost OAuth/subscription attribution & /api/diagnostics turn_telemetry', () => {
  it('orders paid projects before rounding sub-cent charges for display', async () => {
    const dir = makeTmpDir('leaf-obs-subcent-');
    const dbPath = path.join(dir, 'state.db');
    const kdb = openKernelDb(dbPath);
    const store = new GatewayRoStore({ dbPath, tracesDir: dir });
    try {
      const now = Date.now();
      const actor = kdb.raw.prepare("INSERT INTO actors(id, kind, name, project_id, updated_at) VALUES (?, 'worker', ?, ?, ?)");
      const spend = kdb.raw.prepare(
        "INSERT INTO api_spend(accounting_id, actor_id, cost_microcents, cost_cents, remainder, created_at, meta) VALUES (?, ?, ?, 0, ?, ?, '{}')",
      );
      for (let i = 0; i < 11; i += 1) {
        const id = 'p' + String(i).padStart(2, '0');
        const microcents = i === 10 ? 490000 : 51000;
        actor.run(id, id, id, now);
        spend.run(id, id, microcents, microcents, now);
      }
      for (const window of ['24h', 'all'] as const) {
        const { breakdown, byProject } = await buildMonitorSpendAsync(store, SPEND_WINDOWS.get(window)!);
        assert.equal(breakdown.length, 11);
        assert.deepEqual(breakdown.map((row) => row.id), byProject.map((row) => row.id));
        assert.deepEqual(breakdown[0], { id: 'p10', label: 'p10', amountUsd: 0.0049, sharePct: 49 });
        assert.equal(breakdown[10]!.amountUsd, 0.00051);
      }
    } finally {
      store.close();
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('attributes zero-cost agy-cli/subscription tokens across byProject/byIssue/byRole/byModel with actors.issue_id SQL fallback and computes turn_telemetry P50/P95 & faults', async () => {
    const now = Date.now();
    const minMs = 60_000;
    const hourMs = 3_600_000;

    const env = await startTelemetryGateway({
      prefix: 'leaf-obs-spend-',
      keepDbOpen: true,
      seed: (kdb) => {
        kdb.inTransaction(() => {
          const insActor = kdb.raw.prepare(
            `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, issue_id, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, '/tmp', ?, ?, ?, ?)`,
          );
          insActor.run('root', 'root', 'Master', null, null, 'idle', 'agy/gemini-4-neon', 10_000_000, 0, null, now);
          insActor.run('proj-alpha', 'worker', 'Alpha', 'root', 'proj-alpha', 'idle', 'agy/claude-sonnet-4-5', 5000, 50, null, now);
          insActor.run('del-sim-1', 'worker', 'Del 1', 'proj-alpha', 'proj-alpha', 'idle', 'agy/gemini-4-neon', -1, 0, 'I3586', now);
          insActor.run('dream-nightly', 'worker', 'Dream', 'root', null, 'closed', 'agy/gemini-flash', -1, 0, null, now);

          const insMsg = kdb.raw.prepare(
            `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, trace_id, token_count, cost_cents, created_at, meta)
             VALUES (?, ?, ?, 'assistant', ?, ?, NULL, 100, ?, ?, ?)`,
          );
          insMsg.run(
            'm-root-1', 'root', 't1', 'assistant', 'root ok', 0, now - 10 * minMs,
            JSON.stringify({
              runtimeMode: 'agy-cli', engine: 'pool:agy', exitCode: 0, model: 'agy/gemini-4-neon', issueId: 'I3586',
              inputTokens: 20_000, cacheReadTokens: 80_000, cacheWriteTokens: 0, outputTokens: 2_000,
              usage: { inputTokens: 20_000, cacheReadTokens: 80_000, cacheWriteTokens: 0, outputTokens: 2_000, inputTokensIncludesCache: false },
              timing: { inboxQueueWaitMs: 100, harnessSpawnMs: 200, llmTtftMs: 400, toolExecMs: 500, thinkingMs: 1300, turnWallMs: 2000, toolCallCount: 2 },
              promptTruncation: { truncated: true, rawBytes: 24000, keptBytes: 16000, droppedEntries: 4 },
            }),
          );
          insMsg.run(
            'm-del-1', 'del-sim-1', 't2', 'delegate', 'del ok', 0, now - 15 * minMs,
            JSON.stringify({
              model: 'agy/gemini-4-neon', delegateProvider: 'agy', engine: 'delegate:agy', exitCode: 0,
              inputTokens: 10_000, cacheReadTokens: 40_000, cacheWriteTokens: 0, outputTokens: 1_000,
              usage: { inputTokens: 10_000, cacheReadTokens: 40_000, cacheWriteTokens: 0, outputTokens: 1_000, inputTokensIncludesCache: false },
              timing: { inboxQueueWaitMs: 300, harnessSpawnMs: 400, llmTtftMs: 800, toolExecMs: 1000, thinkingMs: 2600, turnWallMs: 4000, toolCallCount: 3 },
            }),
          );
          insMsg.run(
            'm-del-fail', 'del-sim-1', 't3', 'delegate', 'busy', 0, now - 20 * minMs,
            JSON.stringify({
              delegateProvider: 'agy', engine: 'delegate:agy', exitCode: 1, failed: true, errorCode: 'turn_already_active',
              timing: { inboxQueueWaitMs: 50, harnessSpawnMs: 100, llmTtftMs: null, toolExecMs: 0, thinkingMs: 200, turnWallMs: 300, toolCallCount: 0 },
            }),
          );
          insMsg.run(
            'm-proj-billed', 'proj-alpha', 't4', 'assistant', 'proj billed', 50, now - 3 * hourMs,
            JSON.stringify({
              runtimeMode: 'agy-cli', engine: 'pool:agy', exitCode: 1, timedOut: true, failed: true, errorCode: 'ttft_timeout', issueId: 'I3590',
              inputTokens: 5_000, cacheReadTokens: 15_000, cacheWriteTokens: 0, outputTokens: 500,
              usage: { inputTokens: 5_000, cacheReadTokens: 15_000, cacheWriteTokens: 0, outputTokens: 500, inputTokensIncludesCache: false },
              timing: { inboxQueueWaitMs: 200, harnessSpawnMs: 300, llmTtftMs: null, toolExecMs: 0, thinkingMs: 9700, turnWallMs: 10000, toolCallCount: 0 },
            }),
          );
          insMsg.run(
            'm-dream-1', 'dream-nightly', 't5', 'assistant', 'dream ok', 0, now - 4 * hourMs,
            JSON.stringify({
              runtimeMode: 'agy-cli', engine: 'pool:agy', exitCode: 0, model: 'agy/gemini-flash',
              inputTokens: 4_000, cacheReadTokens: 16_000, cacheWriteTokens: 0, outputTokens: 400,
              usage: { inputTokens: 4_000, cacheReadTokens: 16_000, cacheWriteTokens: 0, outputTokens: 400, inputTokensIncludesCache: false },
              timing: { inboxQueueWaitMs: 10, harnessSpawnMs: 150, llmTtftMs: 250, toolExecMs: 200, thinkingMs: 650, turnWallMs: 1000, toolCallCount: 1 },
            }),
          );
        });
      },
    });

    try {
      const { kdb, store, url } = env;
      const dvBefore = store.getDataVersion();

      const spendRes = await fetchJson<Record<string, any>>(`${url}/api/monitor/spend?window=24h`);
      assert.equal(spendRes.status, 200);
      const spend = spendRes.body;

      assert.equal(spend.windowSpentCents, 50);
      assert.equal(spend.billedCostCents, 50);
      assert.equal(spend.totalUsd, 0.5);
      assert.ok(spend.estimatedEquivalentCents > 50);
      assert.ok(spend.subscriptionEstimatedCents > 0);

      assert.equal(spend.tokens.inputTokens, 190_000);
      assert.equal(spend.tokens.cacheReadTokens, 151_000);
      assert.equal(spend.tokens.outputTokens, 3_900);
      assert.equal(spend.tokens.weightedCacheHitRate, Math.round((151_000 / 190_000) * 10_000) / 10_000);

      const alphaProj = spend.byProject.find((p: any) => p.id === 'proj-alpha');
      const rootProj = spend.byProject.find((p: any) => p.id === 'root');
      assert.ok(alphaProj && rootProj);
      assert.equal(alphaProj.inputTokens, 70_000);
      assert.equal(rootProj.inputTokens, 120_000);
      assert.equal(rootProj.billingMode, 'subscription_estimated');

      const issue3586 = spend.byIssue.find((x: any) => x.issueId === 'I3586');
      const issue3590 = spend.byIssue.find((x: any) => x.issueId === 'I3590');
      assert.ok(issue3586);
      assert.equal(issue3586.inputTokens, 150_000);
      assert.equal(issue3586.cacheReadTokens, 120_000);
      assert.equal(issue3586.billingMode, 'subscription_estimated');
      assert.equal(issue3590?.billedCostCents, 50);
      assert.equal(issue3590?.billingMode, 'billed');

      assert.equal(spend.byRole.root.inputTokens, 100_000);
      assert.equal(spend.byRole.delegate.inputTokens, 90_000);
      assert.equal(spend.byRole.dream, undefined);

      const neonModel = spend.byModel.find((m: any) => m.id === 'agy/gemini-4-neon');
      assert.equal(neonModel?.inputTokens, 150_000);
      assert.equal(neonModel?.billingMode, 'subscription_estimated');

      const t0 = performance.now();
      const diagRes = await fetchJson<Record<string, any>>(`${url}/api/diagnostics`);
      assert.equal(diagRes.status, 200);
      assert.ok(performance.now() - t0 < 500);

      const tt = diagRes.body.turn_telemetry;
      assert.ok(tt && tt.window1h && tt.window24h);
      assert.equal(tt.window1h.turnCount, 3);
      assert.equal(tt.window1h.latencyMs.turnWallMs.p50, 2000);
      assert.equal(tt.window1h.latencyMs.turnWallMs.p95, 4000);
      assert.equal(tt.window1h.latencyMs.llmTtftMs.count, 2);
      assert.equal(tt.window1h.latencyMs.llmTtftMs.p50, 400);
      assert.equal(tt.window1h.latencyMs.llmTtftMs.p95, 800);
      assert.equal(tt.window1h.faults.nonZeroExitCount, 1);
      assert.equal(tt.window1h.faults.alreadyActiveCount, 1);
      assert.equal(tt.window1h.faults.timeoutCount, 0);
      assert.equal(tt.window1h.faults.byErrorCode.turn_already_active, 1);
      assert.equal(tt.window1h.promptTruncationCount, 1);

      assert.equal(tt.window24h.turnCount, 5);
      assert.equal(tt.window24h.tokens.input, 190_000);
      assert.equal(tt.window24h.tokens.cacheRead, 151_000);
      assert.equal(tt.window24h.tokens.byRole.delegate.turnCount, 4);
      assert.equal(tt.window24h.faults.nonZeroExitCount, 2);
      assert.equal(tt.window24h.faults.nonZeroExitRate, 0.4);
      assert.equal(tt.window24h.faults.alreadyActiveCount, 1);
      assert.equal(tt.window24h.faults.timeoutCount, 1);
      assert.equal(tt.window24h.faults.byErrorCode.ttft_timeout, 1);
      assert.equal(tt.window24h.faults.byErrorCode.turn_already_active, 1);
      assert.equal(tt.window24h.promptTruncationCount, 1);
      assert.equal(store.getDataVersion(), dvBefore);

      const explain = (sql: string, ...params: import('node:sqlite').SQLInputValue[]) =>
        (kdb.raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>)
          .map((r) => r.detail)
          .join(' | ');
      for (const plan of [
        explain(MONITOR_SPEND_MSG_WINDOW_SQL, now - 86_400_000),
        explain(MONITOR_SPEND_MSG_ALL_SQL),
        explain(TURN_TELEMETRY_QUERY_SQL, now - 86_400_000, 5000),
      ]) {
        assert.match(plan, /SEARCH mm USING INDEX idx_messages_kind_created/, `unexpected plan: ${plan}`);
        assert.doesNotMatch(plan, /\bSCAN mm\b/);
      }

      kdb.inTransaction(() => {
        const insBad = kdb.raw.prepare(
          `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, trace_id, token_count, cost_cents, created_at, meta)
           VALUES (?, 'root', 't-bad', 'assistant', 'assistant', 'corrupt', NULL, 10, 0, ?, ?)`,
        );
        insBad.run('m-bad-empty', now - 1000, '');
        insBad.run('m-bad-ws', now - 2000, '   ');
        insBad.run('m-bad-json', now - 3000, '{corrupt');
      });
      const diagAfterBad = queryTurnTelemetryDiagnostics(store.db, { nowMs: now });
      assert.equal(diagAfterBad.window24h.turnCount, 8);
      assert.equal(diagAfterBad.window24h.tokens.input, 190_000);
      assert.equal((await buildMonitorSpendAsync(store, SPEND_WINDOWS.get('24h')!)).tokens.inputTokens, 190_000);
      assert.equal((await buildMonitorSpendAsync(store, SPEND_WINDOWS.get('all')!)).tokens.inputTokens, 190_000);

      const httpDiagAfterBad = await fetchJson<Record<string, any>>(`${url}/api/diagnostics`);
      assert.equal(httpDiagAfterBad.status, 200);
      assert.equal(httpDiagAfterBad.body.turn_telemetry.window24h.turnCount, 8);
    } finally {
      await env.cleanup();
    }
  });
});

describe('Console Passive RUM Telemetry Loop', () => {
  it('normalizes dynamic API routes and strips query strings, hashes, and secrets', () => {
    assert.equal(normalizeRumRoute('/api/issues/I123'), '/api/issues/:id');
    assert.equal(normalizeRumRoute('/api/issues/I987/say?token=supersecret#hash'), '/api/issues/:id/say');
    assert.equal(normalizeRumRoute('/api/actors/del-sim-678ab4ec?key=sk-123456'), '/api/actors/:id');
    assert.equal(normalizeRumRoute('/api/actors/del-worker-1/rounds?limit=50'), '/api/actors/:id/rounds');
    assert.equal(normalizeRumRoute('/api/agents/del-abc123/rounds?passphrase=secret'), '/api/agents/:id/rounds');
    assert.equal(normalizeRumRoute('/api/agents/del-abc123/interrupt'), '/api/agents/:id/interrupt');
    assert.equal(normalizeRumRoute('/api/agents/del-abc123/stop'), '/api/agents/:id/stop');
    assert.equal(normalizeRumRoute('/api/agents/del-abc123'), '/api/agents/:id');
    assert.equal(normalizeRumRoute('/api/deliverables/doc%2Freport.html/1/page/reply'), '/api/deliverables/:actor/:id/page/reply');
    assert.equal(normalizeRumRoute('/api/deliverables/doc%2Freport.html/1/raw'), '/api/deliverables/:actor/:id/raw');
    assert.equal(normalizeRumRoute('https://console.local:3140/api/bootstrap?token=abc'), '/api/bootstrap');
    assert.equal(normalizeRumRoute('/api/custom/550e8400-e29b-41d4-a716-446655440000/42'), '/api/custom/:id/:id');
    assert.equal(normalizeRumRoute('/assets/index-abc123.js'), '_other');
    assert.equal(normalizeRumRoute('not-a-path'), '_other');
    const longActor = normalizeRumRoute(`/api/actors/a/${'x'.repeat(3800)}`);
    assert.ok(longActor.length <= 80 && longActor.startsWith('/api/actors/:id/'));

    const redacted = sanitizeRumFingerprint(
      'window.error:TypeError Bearer my-secret-jwt token=abc123 sk-proj1234567890 ?passphrase=top',
    );
    for (const secret of ['my-secret-jwt', 'abc123', 'sk-proj1234567890', 'top']) {
      assert.ok(!redacted.includes(secret));
    }
  });

  it('rejects >4KB payloads (413), malformed payloads (400), cross-origin CSRF (403), and unauthenticated requests (401)', async () => {
    const env = await startTelemetryGateway({
      prefix: 'leaf-rum-val-',
      gatewayOptions: { requireAuth: true, authPassphrase: 'rum-owner-secret' },
    });

    try {
      const authHeaders = { Authorization: 'Bearer rum-owner-secret', 'Content-Type': 'application/json' };
      assert.equal(
        (await rawRequest(`${env.url}/api/telemetry/client`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ lcpMs: 120 }) })).status,
        401,
      );
      assert.equal(
        (await rawRequest(`${env.url}/api/telemetry/client`, { method: 'POST', headers: { ...authHeaders, Origin: 'https://evil.example' }, body: JSON.stringify({ lcpMs: 120 }) })).status,
        403,
      );

      const bigBody = JSON.stringify({
        api: Array.from({ length: 120 }, (_, i) => ({ route: `/api/bootstrap?pad=${'x'.repeat(30)}${i}`, clientMs: 10 })),
      });
      assert.ok(Buffer.byteLength(bigBody, 'utf8') > MAX_RUM_PAYLOAD_BYTES);
      assert.equal((await rawRequest(`${env.url}/api/telemetry/client`, { method: 'POST', headers: authHeaders, body: bigBody })).status, 413);

      const chunkedStatus = await new Promise<number>((resolve, reject) => {
        const req = http.request(
          `${env.url}/api/telemetry/client`,
          {
            method: 'POST',
            headers: {
              Authorization: 'Bearer rum-owner-secret',
              'Content-Type': 'application/json',
              'Transfer-Encoding': 'chunked',
            },
          },
          (res) => {
            res.resume();
            res.on('end', () => resolve(res.statusCode ?? 0));
            res.on('error', reject);
          },
        );
        req.on('error', (err: NodeJS.ErrnoException) => {
          if (err.code !== 'EPIPE' && err.code !== 'ECONNRESET') reject(err);
        });
        req.write('{"api":[');
        const chunk = `{"route":"/api/bootstrap","clientMs":1,"pad":"${'z'.repeat(1000)}"},`;
        for (let i = 0; i < 6; i += 1) {
          if (req.destroyed) break;
          req.write(chunk);
        }
        if (!req.destroyed) req.end('{"route":"/api/bootstrap","clientMs":1}]}');
      });
      assert.equal(chunkedStatus, 413);

      for (const body of [
        '',
        '{bad-json',
        '[]',
        '{}',
        JSON.stringify({ api: [] }),
        JSON.stringify({ coldBoot: {} }),
        JSON.stringify({ sse: {} }),
        JSON.stringify({ sse: { disconnects: 0, reconnectLatenciesMs: [] } }),
        JSON.stringify({ longTasks: { count: 0, maxDurationMs: 0 } }),
        JSON.stringify({ errors: [] }),
        JSON.stringify({ lcpMs: 'fast' }),
        JSON.stringify({ lcpMs: -5 }),
        JSON.stringify({ coldBoot: 'bad' }),
        JSON.stringify({ coldBoot: { ttfbMs: -1 } }),
        JSON.stringify({ longTasks: { count: 1 } }),
        JSON.stringify({ api: 'not-array' }),
        JSON.stringify({ api: [{ route: 123, clientMs: 10 }] }),
        JSON.stringify({ sse: { reconnectLatenciesMs: [-10] } }),
        JSON.stringify({ errors: [{ fingerprint: 42, count: 1 }] }),
      ]) {
        const res = await rawRequest(`${env.url}/api/telemetry/client`, { method: 'POST', headers: authHeaders, body });
        assert.equal(res.status, 400, `Expected 400 for body: ${body}`);
      }

      const diagBefore = JSON.parse(
        (await rawRequest(`${env.url}/api/diagnostics`, { headers: { Authorization: 'Bearer rum-owner-secret' } })).body.toString('utf8'),
      ) as Record<string, any>;
      assert.equal(diagBefore.consoleRum.batchesReceived, 0);

      assert.equal(
        (await rawRequest(`${env.url}/api/telemetry/client`, { method: 'POST', headers: authHeaders, body: JSON.stringify({ lcpMs: 240.5 }) })).status,
        204,
      );
    } finally {
      await env.cleanup();
    }
  });

  it('aggregates accurate P50/P95 diagnostics, enforces bounded cardinality under 500 random routes/errors, and performs zero SQLite writes across 50 POSTs', async () => {
    const env = await startTelemetryGateway({ prefix: 'leaf-rum-agg-' });

    try {
      const dvBefore = env.store.getDataVersion();
      for (let i = 0; i < 50; i += 1) {
        const res = await rawRequest(`${env.url}/api/telemetry/client`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            v: 1,
            coldBoot: { ttfbMs: 20 + i, domInteractiveMs: 120 + i, loadMs: 250 + i },
            lcpMs: 300 + i * 2,
            inpMs: 35 + (i % 10),
            longTasks: { count: 1, maxDurationMs: 60 + i, totalDurationMs: 60 + i },
            api: [
              { route: '/api/bootstrap', clientMs: 40 + (i % 5) * 10, serverTotalMs: 5 + (i % 5) * 2 },
              { route: `/api/issues/I${100 + i}?token=secret${i}`, clientMs: 25 + (i % 4) * 5, serverTotalMs: 4 },
              ...Array.from({ length: 10 }, (_, j) => ({ route: `/api/r_${i}_${j}`, clientMs: 15, serverTotalMs: 3 })),
            ],
            sse: { disconnects: 1, reconnectLatenciesMs: [80 + i * 2] },
            errors: Array.from({ length: 10 }, (_, j) => ({ fingerprint: `window.error:Err_${i}_${j}`, count: 1 })),
          }),
        });
        assert.equal(res.status, 204);
      }

      const diagRes = await rawRequest(`${env.url}/api/diagnostics`);
      assert.equal(diagRes.status, 200);
      const rum = (JSON.parse(diagRes.body.toString('utf8')) as Record<string, any>).consoleRum;
      assert.ok(rum);
      assert.equal(rum.batchesReceived, 50);
      assert.equal(typeof rum.lastReceivedAt, 'number');

      assert.equal(rum.coldBoot.ttfbMs.count, 50);
      assert.ok(rum.coldBoot.ttfbMs.p50 > 0 && rum.coldBoot.ttfbMs.p95 >= rum.coldBoot.ttfbMs.p50);
      assert.equal(rum.coldBoot.loadMs.count, 50);
      assert.equal(rum.lcpMs.count, 50);
      assert.ok(rum.lcpMs.p95 >= rum.lcpMs.p50 && rum.lcpMs.p95 > 200);
      assert.equal(rum.inpMs.count, 50);
      assert.equal(rum.longTasks.count, 50);
      assert.equal(rum.longTasks.maxDurationMs, 109);

      assert.ok(rum.apiByRoute.totalRoutes <= MAX_RUM_ROUTE_KEYS + 1);
      assert.ok(rum.apiByRoute.overflowCount > 0);
      const bootRoute = rum.apiByRoute.routes.find((r: any) => r.route === '/api/bootstrap');
      assert.ok(bootRoute);
      assert.equal(bootRoute.count, 50);
      assert.ok(bootRoute.clientP50Ms >= 30 && bootRoute.clientP95Ms >= bootRoute.clientP50Ms);
      assert.ok(bootRoute.serverTotalP50Ms > 0 && bootRoute.serverTotalP95Ms <= bootRoute.clientP95Ms);
      assert.ok(bootRoute.networkOverheadP50Ms > 0);
      const issueRoute = rum.apiByRoute.routes.find((r: any) => r.route === '/api/issues/:id');
      assert.equal(issueRoute?.count, 50);

      assert.equal(rum.sseDisconnects.count, 50);
      assert.equal(rum.sseDisconnects.reconnectMs.count, 50);
      assert.ok(rum.sseDisconnects.reconnectMs.p95 >= rum.sseDisconnects.reconnectMs.p50);

      assert.equal(rum.clientErrors.total, 500);
      assert.equal(rum.clientErrors.uniqueFingerprints, MAX_RUM_ERROR_KEYS);
      assert.equal(rum.clientErrors.overflowCount, 500 - MAX_RUM_ERROR_KEYS);
      assert.ok(rum.clientErrors.top.length <= 16);

      assert.equal(env.store.getDataVersion(), dvBefore);
    } finally {
      await env.cleanup();
    }
  });

  it('keeps apiClient, apiServer, and apiOverhead route keys synchronized when overflow route has serverTotalMs', async () => {
    const env = await startTelemetryGateway({ prefix: 'leaf-rum-sync-' });

    try {
      const fill32 = Array.from({ length: MAX_RUM_ROUTE_KEYS }, (_, i) => ({ route: `/api/fill_r_${i}`, clientMs: 20 }));
      assert.equal(
        (await rawRequest(`${env.url}/api/telemetry/client`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ api: fill32 }) })).status,
        204,
      );
      assert.equal(
        (await rawRequest(`${env.url}/api/telemetry/client`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ api: [{ route: '/api/overflow_33', clientMs: 50, serverTotalMs: 12 }] }) })).status,
        204,
      );

      const diag = JSON.parse((await rawRequest(`${env.url}/api/diagnostics`)).body.toString('utf8')) as Record<string, any>;
      const apiByRoute = diag.consoleRum.apiByRoute;
      assert.equal(apiByRoute.totalRoutes, MAX_RUM_ROUTE_KEYS + 1);
      assert.equal(apiByRoute.overflowCount, 1);
      assert.equal(apiByRoute.routes.find((x: any) => x.route === '/api/overflow_33'), undefined);
      const other = apiByRoute.routes.find((x: any) => x.route === '_other');
      assert.ok(other);
      assert.equal(other.count, 1);
      assert.ok(other.serverTotalP50Ms > 0);
      assert.ok(other.networkOverheadP50Ms > 0);
    } finally {
      await env.cleanup();
    }
  });

  it('enforces per-IP/session rate limiting (429 RATE_LIMITED with Retry-After)', async () => {
    const env = await startTelemetryGateway({ prefix: 'leaf-rum-rl-' });

    try {
      const body = JSON.stringify({ lcpMs: 100 });
      for (let i = 0; i < RUM_RATE_LIMIT_MAX; i += 1) {
        assert.equal((await rawRequest(`${env.url}/api/telemetry/client`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body })).status, 204);
      }
      const blocked = await rawRequest(`${env.url}/api/telemetry/client`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
      assert.equal(blocked.status, 429);
      assert.ok(Number(blocked.headers['retry-after']) >= 1);
      assert.equal((JSON.parse(blocked.body.toString('utf8')) as { code?: string }).code, 'RATE_LIMITED');
    } finally {
      await env.cleanup();
    }
  });

  it('counts browser gaps once and attributes the last visible banner even after a later silent drop', async () => {
    const env = await startTelemetryGateway({ prefix: 'leaf-rum-reconnect-' });
    try {
      const post = (body: unknown) => rawRequest(`${env.url}/api/telemetry/client`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      const stream = 'teststream';
      const lastBanner = { stream, at: Date.now(), cause: 'transport' };
      const res = await rawRequest(`${env.url}/api/sync/stream?since=0&epoch=stale&streamTag=${stream}`);
      assert.match(res.body.toString(), /event: reset/);
      const next = await fetch(`${env.url}/api/sync/stream?since=0&streamTag=${stream}`);
      try {
        assert.equal(next.status, 200);
        assert.equal((await post({ sse: { visibleBanners: 1, lastBanner: { ...lastBanner, cause: 'unknown' } } })).status, 400);
        assert.equal((await post({
          sse: { disconnects: 2, visibleBanners: 1, reconnectLatenciesMs: [5000, 4999], lastBanner,
            last: { ...lastBanner, stream: 'otherstream', cause: 'offline' } },
          api: [{ route: '/api/bootstrap', clientMs: 2000 }, { route: '/api/sync?since=1', clientMs: 2001 }],
          errors: [{ fingerprint: 'test', count: 2 }],
        })).status, 204);
        const { body: diag, raw } = await fetchJson<Record<string, any>>(`${env.url}/api/diagnostics`);
        assert.ok(diag.kernel.metrics.turnPhases);
        assert.equal(diag.connections.sse.active, 1);
        assert.deepEqual(diag.connections.sse.reconnectGaps, { silent_under_5s: 1, visible_over_5s: 1 });
        assert.equal(diag.clientExperience.visibleBanners, 1);
        assert.equal(diag.clientExperience.lastBanner.server.reason, 'sync_reset');
        assert.equal(diag.clientExperience.lastDisconnect.cause, 'offline');
        assert.equal(diag.clientExperience.lastDisconnect.server, null);
        assert.equal(diag.clientExperience.uiErrors, 2);
        assert.equal(diag.clientExperience.slowBootstrap, 0);
        assert.equal(diag.clientExperience.slowSync, 1);
        assert.ok(!raw.includes(stream));
      } finally {
        await next.body?.cancel();
      }
    } finally {
      await env.cleanup();
    }
  });

  it('isolates rum-ring.json per instance stateDbPath even when a shared LEAF_DATA_DIR env is set', async () => {
    const sharedDataDir = makeTmpDir('leaf-rum-shared-env-');
    const sharedLogsDir = path.join(sharedDataDir, 'logs');
    const sharedRingPath = path.join(sharedLogsDir, 'rum-ring.json');
    fs.mkdirSync(sharedLogsDir, { recursive: true });
    fs.writeFileSync(sharedRingPath, JSON.stringify({ version: 1, batches: 99, lastAt: Date.now() }), 'utf8');

    const sharedEnv: NodeJS.ProcessEnv = { ...process.env, LEAF_DATA_DIR: sharedDataDir };
    const envA = await startTelemetryGateway({ prefix: 'leaf-rum-iso-a-', gatewayOptions: { env: sharedEnv } });
    const envB = await startTelemetryGateway({ prefix: 'leaf-rum-iso-b-', gatewayOptions: { env: sharedEnv } });

    try {
      const diagA0 = JSON.parse((await rawRequest(`${envA.url}/api/diagnostics`)).body.toString('utf8')) as Record<string, any>;
      const diagB0 = JSON.parse((await rawRequest(`${envB.url}/api/diagnostics`)).body.toString('utf8')) as Record<string, any>;
      assert.equal(diagA0.consoleRum.batchesReceived, 0);
      assert.equal(diagB0.consoleRum.batchesReceived, 0);

      assert.equal(
        (await rawRequest(`${envA.url}/api/telemetry/client`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ lcpMs: 120 }),
        })).status,
        204,
      );
      for (let i = 0; i < 2; i += 1) {
        assert.equal(
          (await rawRequest(`${envB.url}/api/telemetry/client`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ lcpMs: 220 + i }),
          })).status,
          204,
        );
      }

      // Wait past the 100ms debounce timer to confirm per-instance persistence
      await new Promise((r) => setTimeout(r, 180));

      const diagA1 = JSON.parse((await rawRequest(`${envA.url}/api/diagnostics`)).body.toString('utf8')) as Record<string, any>;
      const diagB1 = JSON.parse((await rawRequest(`${envB.url}/api/diagnostics`)).body.toString('utf8')) as Record<string, any>;
      assert.equal(diagA1.consoleRum.batchesReceived, 1);
      assert.equal(diagB1.consoleRum.batchesReceived, 2);

      const persistedA = JSON.parse(fs.readFileSync(path.join(envA.dir, 'logs', 'rum-ring.json'), 'utf8')) as { batches: number };
      const persistedB = JSON.parse(fs.readFileSync(path.join(envB.dir, 'logs', 'rum-ring.json'), 'utf8')) as { batches: number };
      const persistedShared = JSON.parse(fs.readFileSync(sharedRingPath, 'utf8')) as { batches: number };
      assert.equal(persistedA.batches, 1);
      assert.equal(persistedB.batches, 2);
      assert.equal(persistedShared.batches, 99);
    } finally {
      await envB.cleanup();
      await envA.cleanup();
      fs.rmSync(sharedDataDir, { recursive: true, force: true });
    }
  });

  it('preserves exact RUM quantiles across repeated Gateway restarts without amplifying rare slow outliers', async () => {
    const dir = makeTmpDir('leaf-rum-restart-quantiles-');
    try {
      // Restart cycle 0: ingest 85x20ms, 34x650ms, 59314.6ms, 76140.1ms (121 issue.switch samples)
      const stack0 = await startGatewayStack({
        dir,
        seed: (kdb) => {
          const now = Date.now();
          kdb.inTransaction(() => {
            kdb.raw
              .prepare(
                `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
                 VALUES ('root', 'root', 'Master', NULL, NULL, 'idle', 'test/model', '/tmp', 1000, 0, ?)`,
              )
              .run(now);
          });
        },
        kernelOptions: { disableTimers: true },
        gatewayOptions: { requireAuth: false, outbound: { log: () => {} } },
      });
      try {
        const samples = [
          ...Array.from({ length: 85 }, () => ({ op: 'issue.switch', ms: 20 })),
          ...Array.from({ length: 34 }, () => ({ op: 'issue.switch', ms: 650 })),
          { op: 'issue.switch', ms: 59_314.6 },
          { op: 'issue.switch', ms: 76_140.1 },
        ];
        for (let i = 0; i < samples.length; i += 40) {
          const res = await rawRequest(`${stack0.baseUrl}/api/telemetry/client`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ux: samples.slice(i, i + 40) }),
          });
          assert.equal(res.status, 204);
        }
        await new Promise((r) => setTimeout(r, 180));
      } finally {
        await stack0.cleanup();
      }

      // Restart cycles 1..3: each fresh Gateway hydrates rum-ring.json, receives 1 unrelated batch to trigger re-persist,
      // and must keep issueSwitchMs exact (p50=20, p95=650, p99=59314.6, maxMs=76140.1).
      for (let restart = 1; restart <= 3; restart += 1) {
        const stack = await startGatewayStack({
          dir,
          kernelOptions: { disableTimers: true },
          gatewayOptions: { requireAuth: false, outbound: { log: () => {} } },
        });
        try {
          const diag = JSON.parse((await rawRequest(`${stack.baseUrl}/api/diagnostics`)).body.toString('utf8')) as Record<string, any>;
          const sw = diag.consoleRum.ux.issueSwitchMs;
          assert.equal(sw.count, 121, `restart ${restart} count`);
          assert.equal(sw.p50, 20, `restart ${restart} p50`);
          assert.equal(sw.p95, 650, `restart ${restart} p95`);
          assert.equal(sw.p99, 59_314.6, `restart ${restart} p99`);
          assert.equal(sw.maxMs, 76_140.1, `restart ${restart} maxMs`);

          assert.equal(
            (await rawRequest(`${stack.baseUrl}/api/telemetry/client`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ lcpMs: 100 + restart }),
            })).status,
            204,
          );
          await new Promise((r) => setTimeout(r, 180));
        } finally {
          await stack.cleanup();
        }
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('real headless Chromium E2E: built Console flushes RUM via window.__LEAF_RUM__.flush() into GET /api/diagnostics with zero errors and zero SQLite writes', async (t) => {
    const avail = isLocalChromiumAvailable();
    const consoleDistDir = resolveConsoleDistDir(undefined, undefined, {});
    if (!avail.available || !consoleDistDir) {
      t.skip(`Chromium or console dist unavailable (${avail.reason}; dist=${consoleDistDir ?? 'missing'})`);
      return;
    }

    const env = await startTelemetryGateway({
      prefix: 'leaf-rum-e2e-',
      gatewayOptions: { consoleDistDir },
    });
    let browser: any = null;
    try {
      const dvBefore = env.store.getDataVersion();
      const launched = await launchLocalChromium({ headless: true });
      browser = launched.browser;
      const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      await context.addInitScript(() => {
        try {
          localStorage.setItem('leaf.onboarding.dismissed', '1');
          localStorage.setItem('leaf.onboarding.dismissed.user', '1');
        } catch { /* ignore */ }
      });
      const page = await context.newPage();

      const consoleErrors: string[] = [];
      const pageErrors: string[] = [];
      const httpErrors: string[] = [];
      page.on('console', (msg: { type: () => string; text: () => string }) => {
        if (msg.type() === 'error') consoleErrors.push(msg.text());
      });
      page.on('pageerror', (err: Error) => pageErrors.push(err.message));
      page.on('response', (res: { url: () => string; status: () => number }) => {
        if (res.status() >= 400) httpErrors.push(`${res.status()} ${res.url()}`);
      });

      await page.goto(env.url, { waitUntil: 'load', timeout: 15_000 });
      await page.locator('[data-workbench-shell]').waitFor({ state: 'visible', timeout: 10_000 });

      const flushed = await page.evaluate(async () => {
        const hook = (window as unknown as { __LEAF_RUM__?: { flush: () => Promise<boolean> } }).__LEAF_RUM__;
        return hook ? hook.flush() : false;
      });
      assert.equal(flushed, true);

      const diagRes = await rawRequest(`${env.url}/api/diagnostics`);
      assert.equal(diagRes.status, 200);
      const diag = JSON.parse(diagRes.body.toString('utf8')) as Record<string, any>;
      assert.ok(diag.consoleRum.batchesReceived >= 1);
      assert.ok(diag.consoleRum.coldBoot.ttfbMs.count >= 1);
      const bootApi = diag.consoleRum.apiByRoute.routes.find((r: any) => r.route === '/api/bootstrap');
      assert.ok(bootApi && bootApi.count >= 1 && bootApi.clientP50Ms >= 0);

      assert.deepEqual(consoleErrors, []);
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(httpErrors, []);
      assert.equal(env.store.getDataVersion(), dvBefore);

      await context.close();
    } finally {
      if (browser) await closeBrowserWithTimeout(browser, 4_000);
      await env.cleanup();
    }
  });
});

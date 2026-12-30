import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { createWorkerCapabilityProxy } from '../../execd/src/index.ts';
import { GatewayRoStore, GatewayServer } from '../../gateway/src/index.ts';
import { openKernelDb } from '../../kernel/src/index.ts';
import {
  DEFAULT_LOCAL_GATEWAY_URL,
  formatConnectionExperienceLines,
  formatConsoleRumLines,
  formatNodeDispatchLine,
  formatTurnPhaseLines,
  formatTurnTelemetryLines,
  resolveGatewayUrl,
} from '../src/ctx/commands/diag.ts';
import { runCtxMain } from '../src/ctx/index.ts';
import { cleanCtxTestEnv } from './helpers/clean-ctx-env.ts';
import { startCtxKernel } from './helpers/kernel.ts';
import { createTempDirTracker } from './helpers/tmp.ts';

function postJson(urlStr: string, payload: unknown): Promise<number> {
  return new Promise((resolve, reject) => {
    const body = Buffer.from(JSON.stringify(payload), 'utf8');
    const req = http.request(
      urlStr,
      { method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': String(body.byteLength) } },
      (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode ?? 0));
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

describe('ctx diag CLI, telemetry, RUM and refresh contracts', () => {
  const tmp = createTempDirTracker('leaf-ctx-diag-');
  afterEach(() => tmp.cleanup());

  async function startReadOnlyGateway(dir: string, dbPath: string, tracesDir: string) {
    const store = new GatewayRoStore({ dbPath, tracesDir });
    const gw = new GatewayServer({
      host: '127.0.0.1',
      port: 0,
      requireAuth: false,
      store,
      tracesDir,
      settingsPath: path.join(dir, 'settings.json'),
      socketPath: path.join(dir, 'missing-kernel.sock'),
      env: cleanCtxTestEnv({ LEAF_DATA_DIR: dir }),
      outbound: { log: () => {} },
    });
    const addr = await gw.start();
    const env = cleanCtxTestEnv({
      LEAF_CTX_PROXY_SOCK: '',
      LEAF_STATE_DB: dbPath,
      LEAF_KERNEL_SOCK: path.join(dir, 'missing-kernel.sock'),
    });
    return {
      url: addr.url,
      env,
      close: async () => {
        await gw.close();
        store.close();
      },
    };
  }

  it('ctx status --diag --save-snapshot writes a private JSON snapshot under umask 0022', async () => {
    const dir = tmp.makeDir();
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    fs.mkdirSync(tracesDir);
    openKernelDb(dbPath).close();
    const gw = await startReadOnlyGateway(dir, dbPath, tracesDir);
    const snapshot = path.join('snapshots', 'diag.json');
    const target = path.join(dir, snapshot);
    const previousMask = process.umask(0o022);
    try {
      const result = await runCtxMain(['status', '--diag', '--gateway', gw.url, '--json', '--save-snapshot', snapshot], {
        env: gw.env, cwd: dir,
      });
      assert.equal(result.exitCode, 0, result.stderr);
      assert.deepEqual(JSON.parse(fs.readFileSync(target, 'utf8')), JSON.parse(result.stdout));
      if (process.platform !== 'win32') assert.equal(fs.statSync(target).mode & 0o777, 0o600);
      assert.deepEqual(fs.readdirSync(path.dirname(target)), ['diag.json']);
    } finally {
      process.umask(previousMask);
      await gw.close();
    }
  });

  it('resolveGatewayUrl defaults to http://127.0.0.1:3140, reads local-inline.json, and respects env and --gateway overrides', () => {
    assert.equal(DEFAULT_LOCAL_GATEWAY_URL, 'http://127.0.0.1:3140');
    assert.equal(resolveGatewayUrl(undefined, {}), 'http://127.0.0.1:3140');
    assert.equal(resolveGatewayUrl(undefined, { LEAF_GATEWAY_PORT: '4200' }), 'http://127.0.0.1:4200');
    assert.equal(resolveGatewayUrl(undefined, { LEAF_GATEWAY_HOST: '127.0.0.2', LEAF_GATEWAY_PORT: '4200' }), 'http://127.0.0.2:4200');
    assert.equal(resolveGatewayUrl(undefined, { LEAF_GATEWAY_URL: 'http://127.0.0.1:4321' }), 'http://127.0.0.1:4321');
    assert.equal(resolveGatewayUrl('http://127.0.0.1:9999', { LEAF_GATEWAY_URL: 'http://127.0.0.1:4321' }), 'http://127.0.0.1:9999');

    const dir = tmp.makeDir('leaf-diag-runtime-url-');
    fs.mkdirSync(path.join(dir, 'run'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'run', 'local-inline.json'),
      JSON.stringify({ pid: process.pid, gatewayUrl: 'http://127.0.0.1:17823', host: '127.0.0.1', port: 17823 }),
    );
    assert.equal(resolveGatewayUrl(undefined, { LEAF_DATA_DIR: dir }), 'http://127.0.0.1:17823');
    assert.equal(resolveGatewayUrl(undefined, { LEAF_DATA_DIR: dir, LEAF_GATEWAY_PORT: '0' }), 'http://127.0.0.1:17823');
    assert.equal(resolveGatewayUrl(undefined, { LEAF_DATA_DIR: dir, LEAF_GATEWAY_PORT: '4500' }), 'http://127.0.0.1:4500');
    assert.equal(resolveGatewayUrl('http://127.0.0.1:9999', { LEAF_DATA_DIR: dir }), 'http://127.0.0.1:9999');
  });

  it('ctx status --diag probes the actual Gateway port recorded in <dataDir>/run/local-inline.json without --gateway or LEAF_GATEWAY_*', async () => {
    const dir = tmp.makeDir('leaf-diag-local-inline-');
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });
    openKernelDb(dbPath).close();
    const gw = await startReadOnlyGateway(dir, dbPath, tracesDir);
    try {
      const parsedUrl = new URL(gw.url);
      fs.mkdirSync(path.join(dir, 'run'), { recursive: true });
      fs.writeFileSync(
        path.join(dir, 'run', 'local-inline.json'),
        JSON.stringify({
          pid: process.pid,
          mode: 'local',
          processModel: 'inline',
          gatewayUrl: gw.url,
          host: parsedUrl.hostname,
          port: Number(parsedUrl.port),
          dataDir: dir,
          stateDbPath: dbPath,
          socketPath: path.join(dir, 'missing-kernel.sock'),
          startedAt: Date.now(),
          worktreeGcMounted: false,
        }),
      );
      const env = cleanCtxTestEnv({
        LEAF_DATA_DIR: dir,
        LEAF_STATE_DB: dbPath,
        LEAF_KERNEL_SOCK: path.join(dir, 'missing-kernel.sock'),
      });
      delete env.LEAF_GATEWAY_PORT;
      delete env.LEAF_GATEWAY_URL;
      delete env.LEAF_GATEWAY_BASE_URL;
      const res = await runCtxMain(['status', '--diag', '--json'], { env, cwd: dir });
      assert.equal(res.exitCode, 0, res.stderr);
      const report = JSON.parse(res.stdout) as { ok: boolean; gateway: { available: boolean; url: string } };
      assert.equal(report.ok, true);
      assert.equal(report.gateway.available, true);
      assert.equal(report.gateway.url, `${gw.url}/api/diagnostics`);
    } finally {
      await gw.close();
    }
  });

  it('sandboxed worker ctx diag --summary via LEAF_CTX_PROXY_SOCK + LEAF_GATEWAY_URL reports both gateway and kernel metrics', async () => {
    const dir = tmp.makeDir('leaf-a6-diag-summary-');
    const kernel = await startCtxKernel({ dir, serverOptions: { sandboxMode: 'local' } });
    const proxySock = path.join(dir, 'ctx-proxy.sock');
    const proxy = createWorkerCapabilityProxy({
      upstreamSocketPath: kernel.sockPath,
      socketPath: proxySock,
      actorId: 'worker-sandbox-diag',
      parentId: 'root',
    });
    await proxy.start();

    const gwServer = http.createServer((req, res) => {
      if (req.url === '/api/diagnostics') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            ts: Date.now(),
            gateway: {
              pid: process.pid,
              uptimeSec: 12,
              startedAt: Date.now() - 12_000,
              memory: { rssBytes: 1024 * 1024, heapUsedBytes: 512 * 1024, heapTotalBytes: 1024 * 1024 },
              cache: { entries: 1, syncFrameEntries: 1, syncSubscribers: 0, feedSubscribers: 0 },
              slowRequestThresholdMs: 200,
              recentSlowRequests: [],
              latency: {
                global: { count: 4, sumMs: 20, meanMs: 5, maxMs: 8, p50: 4, p95: 8, p99: 8, buckets: { '<=5ms': 3, '<=20ms': 1 } },
                totalKeys: 1,
                overflowCount: 0,
                top: [{ key: '/api/sync', count: 4, sumMs: 20, meanMs: 5, maxMs: 8, p50: 4, p95: 8, p99: 8, buckets: { '<=5ms': 3, '<=20ms': 1 } }],
              },
            },
            kernel: { available: true, latencyMs: 1, metrics: null },
            execd: { configured: false, available: false, socketPath: null },
            runner: {
              activeTurns: 0, activeTurnActors: [], draining: false, quarantinedActors: 0,
              providerCircuitOpen: false, providerFailuresInWindow: 0, haltedEngines: [],
              nodes: [], nodesSummary: null, actors: { total: 1, running: 0, idle: 1, exited: 0 },
            },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => gwServer.listen(0, '127.0.0.1', () => resolve()));
    const gwPort = (gwServer.address() as { port: number }).port;

    try {
      const env = cleanCtxTestEnv({
        LEAF_CTX_PROXY_SOCK: proxySock,
        LEAF_STATE_DB: kernel.dbPath,
        LEAF_GATEWAY_URL: `http://127.0.0.1:${gwPort}`,
      });
      delete env.LEAF_KERNEL_SOCK;

      const summaryRes = await runCtxMain(['status', '--diag', '--summary'], { env, cwd: dir });
      assert.equal(summaryRes.exitCode, 0, summaryRes.stderr);
      assert.match(summaryRes.stdout, /gateway \/api\/\*: n=4 /);
      assert.doesNotMatch(summaryRes.stdout, /gateway \/api\/\*: unavailable/);
      assert.doesNotMatch(summaryRes.stdout, /kernel rpc: unavailable/);

      const jsonRes = await runCtxMain(['status', '--diag', '--json'], { env, cwd: dir });
      assert.equal(jsonRes.exitCode, 0, jsonRes.stderr);
      const parsed = JSON.parse(jsonRes.stdout) as { ok: boolean; kernel: { available: boolean }; gateway: { available: boolean } };
      assert.equal(parsed.ok, true);
      assert.equal(parsed.kernel.available, true);
      assert.equal(parsed.gateway.available, true);
    } finally {
      await new Promise<void>((resolve) => gwServer.close(() => resolve()));
      await proxy.close();
      await kernel.close();
    }
  });

  it('formats turn_telemetry, console_rum, and node_dispatch lines with input sanitization', () => {
    assert.deepEqual(formatTurnTelemetryLines(undefined), []);
    assert.deepEqual(formatTurnTelemetryLines({ window1h: { turnCount: 0 }, window24h: { turnCount: 0 } }), []);
    const ttLines = formatTurnTelemetryLines({
      window1h: {
        turnCount: 4,
        faults: { nonZeroExitCount: 1, nonZeroExitRate: 0.25, alreadyActiveCount: 1, timeoutCount: 0, byErrorCode: { turn_already_active: 1 } },
        promptTruncationCount: 1,
      },
      window24h: {
        turnCount: 12,
        latencyMs: {
          turnWallMs: { count: 12, p50: 1500, p95: 4200 },
          llmTtftMs: { count: 11, p50: 320, p95: 900 },
          harnessSpawnMs: { count: 12, p50: 100, p95: 250 },
          toolExecMs: { count: 12, p50: 400, p95: 1800 },
          inboxQueueWaitMs: { count: 12, p50: 30, p95: 140 },
        },
        tokens: {
          input: 120_000,
          cacheRead: 96_000,
          output: 4_500,
          weightedCacheHitRate: 0.8,
          byRole: { root: { turnCount: 3 }, project: { turnCount: 2 }, delegate: { turnCount: 6 } },
        },
        faults: {
          nonZeroExitCount: 2,
          nonZeroExitRate: 0.1667,
          alreadyActiveCount: 1,
          timeoutCount: 1,
          byErrorCode: { 'turn_already_active\n': 1, agy_cli_exit_1: 1 },
        },
        promptTruncationCount: 2,
      },
    });
    assert.equal(ttLines.length, 3);
    assert.match(ttLines[0]!, /^turn_telemetry\(24h\): turns=12 wall=1500\/4200ms ttft=320\/900ms /);
    assert.match(ttLines[1]!, /tokens\(24h\): in=120000 cacheRead=96000\(hit=80%\) out=4500 roles\(root=3 proj=2 del=6\)$/);
    assert.match(ttLines[2]!, /faults\(1h\/24h\): nonZero=1\/2\(25%\/16\.7%\) alreadyActive=1\/1 timeout=0\/1 trunc=1\/2 /);
    for (const line of ttLines) assert.doesNotMatch(line, /[\r\n]/);

    const w1OnlyLines = formatTurnTelemetryLines({
      window1h: {
        turnCount: 2,
        latencyMs: { turnWallMs: { count: 2, p50: 500, p95: 900 } },
        tokens: { input: 1000, cacheRead: 500, output: 100, weightedCacheHitRate: 0.5, byRole: {} },
        faults: { nonZeroExitCount: 1, nonZeroExitRate: 0.5, alreadyActiveCount: 0, timeoutCount: 0, byErrorCode: { agy_cli_exit_1: 1 } },
        promptTruncationCount: 0,
      },
      window24h: {
        turnCount: 0,
        faults: { nonZeroExitCount: 0, nonZeroExitRate: 0, alreadyActiveCount: 0, timeoutCount: 0, byErrorCode: {} },
      },
    });
    assert.equal(w1OnlyLines.length, 3);
    assert.match(w1OnlyLines[0]!, /^turn_telemetry\(1h\):/);
    assert.match(w1OnlyLines[2]!, /top=agy_cli_exit_1\(1\)/);

    assert.deepEqual(formatConsoleRumLines(undefined), []);
    assert.deepEqual(formatConsoleRumLines({ batchesReceived: 0 }), []);
    const rumLines = formatConsoleRumLines({
      batchesReceived: 3,
      coldBoot: { ttfbMs: { p50: 12, p95: 25 }, loadMs: { p50: 180, p95: 320 } },
      lcpMs: { p95: 410 },
      inpMs: { p95: 48 },
      longTasks: { count: 2, maxDurationMs: 74 },
      apiByRoute: {
        routes: [{ route: '/api/bootstrap', count: 3, clientP50Ms: 42, clientP95Ms: 65, serverTotalP50Ms: 5, serverTotalP95Ms: 9, networkOverheadP50Ms: 37, networkOverheadP95Ms: 56 }],
      },
      sseDisconnects: { count: 1, reconnectMs: { p95: 120 } },
      clientErrors: { total: 2, top: [{ fingerprint: 'window.error:TypeError@app.js:10', count: 2 }] },
    });
    assert.equal(rumLines.length, 3);
    assert.match(rumLines[0]!, /^console_rum: batches=3 /);
    assert.match(rumLines[1]!, /api_top: \/api\/bootstrap\(n=3 cli=42\/65ms srv=5\/9ms net=37\/56ms\)/);
    assert.match(rumLines[2]!, /err_top: window\.error:TypeError@app\.js:10\(2\)/);

    const sanitizedRum = formatConsoleRumLines({
      batchesReceived: 2,
      apiByRoute: { routes: [null, 'bad', 123, { route: '/api/foo\r\ninjected', count: 1, clientP50Ms: 10, clientP95Ms: 20 }] },
      clientErrors: { total: 1, top: [null, 42, { fingerprint: 'err:A\nline2\rline3', count: 1 }] },
    });
    assert.equal(sanitizedRum.length, 3);
    for (const line of sanitizedRum) assert.doesNotMatch(line, /[\r\n]/);
    assert.match(sanitizedRum[1]!, /\/api\/foo injected/);
    assert.match(sanitizedRum[2]!, /err:A line2 line3\(1\)/);

    assert.equal(formatNodeDispatchLine(null), null);
    assert.equal(formatNodeDispatchLine(undefined), null);
    assert.equal(formatNodeDispatchLine({}), null);
    assert.equal(formatNodeDispatchLine({ mode: 123 }), null);
    assert.equal(formatNodeDispatchLine({ mode: { toString: () => 'canary' } }), null);
    assert.equal(
      formatNodeDispatchLine({
        mode: 'canary', running: true, dispatchedCount: 7, skippedCount: 1, failedDispatchCount: 2,
        inFlightCount: 3, stickyBindings: 4, backedOffActors: 1, nackCooldownNodes: 0, lastDispatchedAt: null, lastError: null,
      }),
      '  node_dispatch: mode=canary running=true dispatched=7 inFlight=3 failed=2 backoff=1',
    );
    assert.equal(
      formatNodeDispatchLine({ mode: 'off\ninjected', running: false }),
      '  node_dispatch: mode=off injected running=false dispatched=0 inFlight=0 failed=0 backoff=0',
    );

    const connectionLines = formatConnectionExperienceLines(
      {
        sse: {
          active: 2, totalDisconnects: 3, rejected: 1,
          reconnectGaps: { silent_under_5s: 2, visible_over_5s: 1 },
          reasons: { server_drain: 1, client_abort: 1, socket_error: 0, auth_rejected: 1, heartbeat_timeout: 0 },
          lastDisconnect: { at: 123, reason: 'server_drain' },
        },
        nodeWs: { active: 1, totalDisconnects: 2, rejected: 0 },
      },
      { visibleBanners: 1, uiErrors: 2, slowBootstrap: 1, slowSync: 0, lastDisconnect: { cause: 'transport', server: { reason: 'server_drain' } } },
    );
    assert.equal(connectionLines.length, 2);
    assert.match(connectionLines[0]!, /gap<5s=2 gap>=5s=1/);
    assert.match(connectionLines[0]!, /last=server_drain@123/);
    assert.match(connectionLines[1]!, /banners=1 uiErrors=2 slowBootstrap=1/);
    for (const line of connectionLines) assert.doesNotMatch(line, /[\r\n]/);

    const phaseLines = formatTurnPhaseLines({
      window1h: { queueWaitMs: { count: 2, p50: 4, p95: 8, max: 10 }, totalMs: { count: 2, p50: 20, p95: 40, max: 50 } },
      lifetime: { queueWaitMs: { count: 3, p50: 5, p95: 9, max: 12 }, totalMs: { count: 3, p50: 22, p95: 44, max: 55 } },
      recent: [{ outcome: 'failed' }],
    });
    assert.equal(phaseLines.length, 2);
    assert.match(phaseLines[0]!, /queueWait=4\/8\/10ms/);
    assert.match(phaseLines[0]!, /slowOrRetry=1 last=failed/);
    assert.match(phaseLines[0]!, /harnessSpawn=n\/a/);
    assert.deepEqual(formatConnectionExperienceLines(null, undefined), []);
  });

  it('surfaces turn_telemetry in ctx diag & --summary (<=30 lines) while keeping --json backward-compatible', async () => {
    const dir = tmp.makeDir('leaf-i3586-cli-');
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });
    const kdb = openKernelDb(dbPath);
    const now = Date.now();
    kdb.inTransaction(() => {
      kdb.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
           VALUES ('root', 'root', 'Master', NULL, NULL, 'idle', 'agy/gemini-4-neon', '/tmp', -1, 0, ?)`,
        )
        .run(now);
      kdb.raw
        .prepare(
          `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, trace_id, token_count, cost_cents, created_at, meta)
           VALUES ('m1', 'root', 't1', 'assistant', 'assistant', 'ok', NULL, 50, 0, ?, ?),
                  ('m2', 'root', 't2', 'assistant', 'assistant', 'A turn is already active', NULL, 10, 0, ?, ?)`,
        )
        .run(
          now - 60_000,
          JSON.stringify({
            exitCode: 0, inputTokens: 1000, cacheReadTokens: 4000, outputTokens: 200,
            usage: { inputTokens: 1000, cacheReadTokens: 4000, outputTokens: 200, inputTokensIncludesCache: false },
            timing: { inboxQueueWaitMs: 25, harnessSpawnMs: 80, llmTtftMs: 210, toolExecMs: 300, thinkingMs: 620, turnWallMs: 1000, toolCallCount: 1 },
          }),
          now - 30_000,
          JSON.stringify({ exitCode: 1, failed: true, turnRetry: { attempt: 1, maxAttempts: 3, reason: 'agy_cli_exit_code:1' } }),
        );
    });
    kdb.close();

    const gw = await startReadOnlyGateway(dir, dbPath, tracesDir);
    try {
      const human = await runCtxMain(['status', '--diag', '--gateway', gw.url], { env: gw.env, cwd: dir });
      assert.equal(human.exitCode, 0, human.stderr);
      assert.match(human.stdout, /turn_telemetry\(24h\): turns=2 /);
      assert.match(human.stdout, /tokens\(24h\): in=5000 cacheRead=4000\(hit=80%\)/);
      assert.match(human.stdout, /alreadyActive=1\/1/);

      const summary = await runCtxMain(['status', '--diag', '--gateway', gw.url, '--summary'], { env: gw.env, cwd: dir });
      assert.equal(summary.exitCode, 0, summary.stderr);
      assert.ok(summary.stdout.trimEnd().split('\n').length <= 30);
      assert.match(summary.stdout, /turn_telemetry\(24h\): turns=2 /);

      const jsonRes = await runCtxMain(['status', '--diag', '--gateway', gw.url, '--json'], { env: gw.env, cwd: dir });
      assert.equal(jsonRes.exitCode, 0, jsonRes.stderr);
      const parsed = JSON.parse(jsonRes.stdout) as Record<string, any>;
      assert.equal(parsed.ok, true);
      assert.equal(parsed.gateway.data.turn_telemetry.window24h.turnCount, 2);
      assert.equal(parsed.gateway.data.turn_telemetry.window24h.faults.alreadyActiveCount, 1);
      assert.equal(parsed.gateway.data.turn_telemetry.window24h.faults.byErrorCode.turn_already_active, 1);
    } finally {
      await gw.close();
    }
  });

  it('surfaces console_rum in ctx diag human & --summary output only after RUM samples arrive while keeping --json intact', async () => {
    const dir = tmp.makeDir('leaf-i3587-diag-');
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });
    openKernelDb(dbPath).close();

    const gw = await startReadOnlyGateway(dir, dbPath, tracesDir);
    try {
      const before = await runCtxMain(['status', '--diag', '--gateway', gw.url], { env: gw.env, cwd: dir });
      assert.equal(before.exitCode, 0, before.stderr);
      assert.doesNotMatch(before.stdout, /console_rum:/);

      const postStatus = await postJson(`${gw.url}/api/telemetry/client`, {
        v: 1,
        coldBoot: { ttfbMs: 18, domInteractiveMs: 110, loadMs: 240 },
        lcpMs: 310,
        longTasks: { count: 1, maxDurationMs: 65, totalDurationMs: 65 },
        api: [{ route: '/api/bootstrap', clientMs: 45, serverTotalMs: 6 }],
        sse: { disconnects: 1, reconnectLatenciesMs: [95] },
      });
      assert.equal(postStatus, 204);

      const afterText = await runCtxMain(['status', '--diag', '--gateway', gw.url], { env: gw.env, cwd: dir });
      assert.equal(afterText.exitCode, 0, afterText.stderr);
      assert.match(afterText.stdout, /console_rum: batches=1 /);
      assert.match(afterText.stdout, /api_top: \/api\/bootstrap/);

      const afterSummary = await runCtxMain(['status', '--diag', '--gateway', gw.url, '--summary'], { env: gw.env, cwd: dir });
      assert.equal(afterSummary.exitCode, 0, afterSummary.stderr);
      assert.ok(afterSummary.stdout.trimEnd().split('\n').length <= 30);
      assert.match(afterSummary.stdout, /console_rum: batches=1 /);

      const afterJson = await runCtxMain(['status', '--diag', '--gateway', gw.url, '--json'], { env: gw.env, cwd: dir });
      assert.equal(afterJson.exitCode, 0, afterJson.stderr);
      const parsed = JSON.parse(afterJson.stdout) as Record<string, any>;
      assert.equal(parsed.ok, true);
      assert.equal(parsed.gateway.data.consoleRum.batchesReceived, 1);
    } finally {
      await gw.close();
    }
  });

  it('wires --refresh to bypass Kernel 15s selfAudit cache and renders node_dispatch directly under gateway:', async () => {
    const dir = tmp.makeDir('i3602-cli-diag-');
    const dbPath = path.join(dir, 'state.db');
    const kernelSock = path.join(dir, 'kernel.sock');
    openKernelDb(dbPath).close();

    const gw = new GatewayServer({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      socketPath: kernelSock,
      settingsPath: path.join(dir, 'settings.json'),
      env: cleanCtxTestEnv({ LEAF_DATA_DIR: dir }),
      autoDiscoverPlugins: false,
      getNodeDispatchPolicy: () => ({ mode: 'canary', canaryActorKinds: ['worker'], fallbackDelayMs: 5000 }),
    });
    const gwAddr = await gw.start();
    const kernel = await startCtxKernel({
      dir,
      serverOptions: {
        sandboxMode: 'local',
        env: { NODE_TEST_CONTEXT: '1', LEAF_GATEWAY_BASE_URL: gwAddr.url },
      },
      actors: [{ id: 'agent1', kind: 'root', name: 'Root', status: 'idle' }],
    });

    try {
      const env = kernel.envFor('agent1', { LEAF_GATEWAY_URL: gwAddr.url });

      const j1 = JSON.parse((await runCtxMain(['status', '--diag', '--json'], { env, cwd: dir })).stdout) as {
        gateway?: { data?: { nodeDispatch?: { mode: string; running: boolean } } };
        selfAudit?: { cached: boolean; dbHealth: { oversizedMetaRowsGt32k: number } };
      };
      assert.equal(j1.selfAudit?.cached, false);
      assert.equal(j1.selfAudit?.dbHealth.oversizedMetaRowsGt32k, 0);
      assert.equal(j1.gateway?.data?.nodeDispatch?.mode, 'canary');
      assert.equal(j1.gateway?.data?.nodeDispatch?.running, true);

      kernel.db.raw
        .prepare(`INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta) VALUES ('big-1', 'agent1', 'assistant', 'assistant', 'big', ?, ?)`)
        .run(Date.now(), JSON.stringify({ pad: 'X'.repeat(40_000) }));

      const j2 = JSON.parse((await runCtxMain(['status', '--diag', '--json'], { env, cwd: dir })).stdout) as {
        selfAudit?: { cached: boolean; dbHealth: { oversizedMetaRowsGt32k: number } };
      };
      assert.equal(j2.selfAudit?.cached, true);
      assert.equal(j2.selfAudit?.dbHealth.oversizedMetaRowsGt32k, 0);

      const j3 = JSON.parse((await runCtxMain(['status', '--diag', '--refresh', '--json'], { env, cwd: dir })).stdout) as {
        selfAudit?: { cached: boolean; dbHealth: { oversizedMetaRowsGt32k: number } };
      };
      assert.equal(j3.selfAudit?.cached, false);
      assert.equal(j3.selfAudit?.dbHealth.oversizedMetaRowsGt32k, 1);

      const humanRes = await runCtxMain(['status', '--diag'], { env, cwd: dir });
      assert.equal(humanRes.exitCode, 0, humanRes.stderr);
      const lines = humanRes.stdout.split('\n');
      const gwIdx = lines.findIndex((l) => l.startsWith('gateway: OK'));
      const ndIdx = lines.findIndex((l) => l.startsWith('  node_dispatch: '));
      const execdIdx = lines.findIndex((l) => l.startsWith('execd: '));
      assert.ok(gwIdx >= 0);
      assert.ok(ndIdx > gwIdx);
      assert.ok(execdIdx > ndIdx);
      assert.equal(lines[ndIdx], '  node_dispatch: mode=canary running=true dispatched=0 inFlight=0 failed=0 backoff=0');
    } finally {
      await kernel.close();
      await gw.close();
    }
  });
});

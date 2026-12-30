import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { describe, it } from 'node:test';
import { runCtxMain } from '../../cli/src/ctx/index.ts';
import { cleanCtxTestEnv } from '../../cli/test/helpers/clean-ctx-env.ts';
import { KernelClient, KernelServer, openKernelDb, type KernelDb } from '../../kernel/src/index.ts';
import { GatewayRoStore, GatewayServer, type GatewayServerOptions } from '../src/index.ts';
import { fetchJson, rawGet } from './helpers/http.ts';
import { makeTmpDir } from './helpers/tmp.ts';

function getClosedLoopbackUrl(): Promise<string> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const address = srv.address();
      if (!address || typeof address === 'string') {
        srv.close(() => reject(new Error('Failed to bind ephemeral loopback port')));
        return;
      }
      const { port } = address;
      srv.close((err) => {
        if (err) reject(err);
        else resolve(`http://127.0.0.1:${port}`);
      });
    });
  });
}

async function startMockExecd(socketPath: string): Promise<net.Server> {
  const server = net.createServer((socket) => {
    socket.on('data', (chunk) => {
      const req = JSON.parse(chunk.toString('utf8').trim()) as { id: string; method?: string };
      if (req.method === 'ping') {
        socket.write(`${JSON.stringify({ id: req.id, ok: true, result: { ok: true, pid: 9876, uid: 1000, gid: 1000, uptimeMs: 5555 } })}\n`);
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(socketPath, () => resolve()));
  return server;
}

async function startObsEnv(opts: {
  prefix: string;
  withKernel?: boolean;
  seed?: (kdb: KernelDb) => void;
  gatewayOptions?: Partial<GatewayServerOptions>;
}) {
  const dir = makeTmpDir(opts.prefix);
  const dbPath = path.join(dir, 'state.db');
  const tracesDir = path.join(dir, 'traces');
  const kernelSock = path.join(dir, 'kernel.sock');
  fs.mkdirSync(tracesDir, { recursive: true });

  const kdb = openKernelDb(dbPath);
  opts.seed?.(kdb);

  let kernel: KernelServer | null = null;
  if (opts.withKernel) {
    kernel = new KernelServer(kdb, { socketPath: kernelSock, tracesDir });
    await kernel.start();
  } else {
    kdb.close();
  }

  const store = new GatewayRoStore({ dbPath, tracesDir });
  const gw = new GatewayServer({
    host: '127.0.0.1',
    port: 0,
    requireAuth: false,
    store,
    tracesDir,
    settingsPath: path.join(dir, 'settings.json'),
    socketPath: opts.withKernel ? kernelSock : path.join(dir, 'nonexistent-kernel.sock'),
    outbound: { log: () => {} },
    ...opts.gatewayOptions,
  });
  const addr = await gw.start();

  return {
    dir,
    dbPath,
    tracesDir,
    kernelSock,
    kdb,
    kernel,
    store,
    gw,
    url: addr.url,
    cleanup: async () => {
      await gw.close().catch(() => {});
      store.close();
      if (kernel) {
        await kernel.close().catch(() => {});
        kdb.close();
      }
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe('Gateway & Kernel Observability: histograms, Server-Timing, /api/diagnostics and ctx status --diag', () => {
  it('exposes gateway & kernel latency histograms + event loop delay in /api/diagnostics with zero state.db writes and supports ctx status --diag --summary/--baseline/--save-snapshot', async () => {
    const env = await startObsEnv({
      prefix: 'leaf-obs-hist-',
      withKernel: true,
      seed: (kdb) => {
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
               VALUES ('I1', 1, 'Phase 2 Histograms', 'Observability E2E issue', 'todo', 2, 'root', NULL, ?, ?, '{}')`,
            )
            .run(now, now);
        });
      },
    });

    try {
      const { dir, dbPath, kernelSock, kernel, store, gw, url } = env;
      const dvBefore = store.getDataVersion();

      const client = new KernelClient(kernelSock);
      await client.connect();
      try {
        await client.request({ op: 'ping' });
        await client.request({ op: 'actor.list' });
        await client.request({ op: 'issue.get', issueId: 'I1' });
        await assert.rejects(() => client.request({ op: 'bogus.unknown.op' } as any), /Unknown op/);
      } finally {
        await client.close();
      }

      assert.equal((await rawGet(`${url}/api/bootstrap`)).status, 200);
      assert.equal((await rawGet(`${url}/api/issues?state=open`)).status, 200);
      assert.equal((await rawGet(`${url}/api/issues/I1`)).status, 200);
      assert.equal((await rawGet(`${url}/api/agents`)).status, 200);
      assert.equal((await rawGet(`${url}/api/does-not-exist-probe-123`)).status, 404);

      await new Promise<void>((resolve, reject) => {
        const req = http.get(`${url}/api/sync/stream`, (res) => {
          res.resume();
          req.destroy();
          resolve();
        });
        req.on('error', (err: NodeJS.ErrnoException) => {
          if (err.code !== 'ECONNRESET') reject(err);
        });
      });

      await new Promise((resolve) => setTimeout(resolve, 35));

      const diagRes = await rawGet(`${url}/api/diagnostics`);
      assert.equal(diagRes.status, 200);
      const diag = JSON.parse(diagRes.body.toString('utf8')) as Record<string, any>;
      assert.equal(diag.ok, true);

      const gwLat = diag.gateway.latency;
      assert.ok(gwLat && gwLat.global);
      assert.ok(gwLat.global.count >= 4, `expected >=4 API samples, got ${gwLat.global.count}`);
      const gwBucketSum = Object.values(gwLat.global.buckets as Record<string, number>).reduce((a, b) => a + b, 0);
      assert.equal(gwBucketSum, gwLat.global.count);
      const gwKeys = (gwLat.top as Array<{ key: string }>).map((e) => e.key);
      assert.ok(gwKeys.includes('/api/bootstrap'));
      assert.ok(gwKeys.includes('/api/issues'));
      assert.ok(gwKeys.includes('/api/issues/:id'));
      assert.ok(gwKeys.includes('_unknown'));
      assert.equal(gwKeys.includes('/api/does-not-exist-probe-123'), false);
      assert.equal(gwKeys.includes('/api/sync/stream'), false);

      const gwEl = diag.gateway.eventLoopDelay;
      assert.equal(gwEl.enabled, true);
      assert.equal(gwEl.resolutionMs, 20);
      for (const k of ['p50Ms', 'p95Ms', 'p99Ms', 'maxMs', 'meanMs', 'exceeds']) {
        assert.equal(Number.isFinite(gwEl[k]), true);
      }

      const kMetrics = diag.kernel.metrics;
      assert.ok(kMetrics.rpcLatency && kMetrics.rpcLatency.global);
      assert.ok(kMetrics.rpcLatency.global.count >= 3);
      const kKeys = (kMetrics.rpcLatency.top as Array<{ key: string }>).map((e) => e.key);
      assert.ok(kKeys.includes('ping'));
      assert.ok(kKeys.includes('issue.get'));
      assert.equal(kKeys.includes('bogus.unknown.op'), false);

      const kEl = kMetrics.eventLoopDelay;
      assert.equal(kEl.enabled, true);
      assert.equal(kEl.resolutionMs, 20);
      for (const k of ['p50Ms', 'p95Ms', 'p99Ms', 'maxMs', 'meanMs', 'exceeds']) {
        assert.equal(Number.isFinite(kEl[k]), true);
      }

      const baselinePath = path.join(dir, 'snapshots', 'baseline.json');
      const ctxEnv = cleanCtxTestEnv({ LEAF_CTX_PROXY_SOCK: '', LEAF_STATE_DB: dbPath, LEAF_KERNEL_SOCK: kernelSock });

      const saveRes = await runCtxMain(['status', '--diag', '--gateway', url, '--summary', '--save-snapshot', baselinePath], {
        env: ctxEnv,
        cwd: dir,
      });
      assert.equal(saveRes.exitCode, 0, saveRes.stderr);
      assert.ok(saveRes.stdout.trim().split('\n').length <= 30);
      assert.match(saveRes.stdout, /gateway \/api\/\*:/);
      assert.match(saveRes.stdout, /kernel rpc:/);
      assert.match(saveRes.stdout, /buckets\(<=10\/<=50\/<=100\/<=300\/<=1s\/<=5s\/>5s\):/);
      assert.match(saveRes.stdout, /eventloop: p95=/);
      assert.match(saveRes.stdout, /top-5 slow routes\/ops:/);
      assert.equal(fs.existsSync(baselinePath), true);
      const savedJson = JSON.parse(fs.readFileSync(baselinePath, 'utf8')) as Record<string, any>;
      assert.equal(savedJson.ok, true);
      assert.ok(savedJson.gateway?.data?.gateway?.latency?.global?.count >= 4);
      assert.equal(fs.readdirSync(path.dirname(baselinePath)).filter((f) => f.includes('.tmp-')).length, 0);

      for (let i = 0; i < 10; i += 1) {
        gw.latencyTracker.record('/api/issues', 240);
        kernel!.rpcLatency.record('issue.get', 160);
      }

      const cmpRes = await runCtxMain(['status', '--diag', '--gateway', url, '--summary', '--baseline', baselinePath], {
        env: ctxEnv,
        cwd: dir,
      });
      assert.equal(cmpRes.exitCode, 0, cmpRes.stderr);
      assert.ok(cmpRes.stdout.trim().split('\n').length <= 30);
      assert.match(cmpRes.stdout, /top-5 regressions \(vs baseline\):/);
      assert.match(cmpRes.stdout, /\[gw\] \/api\/issues[^\n]*\(\+\d+\.\d+%\)[^\n]*REGRESSION/);
      assert.match(cmpRes.stdout, /\[kernel\] issue\.get[^\n]*\(\+\d+\.\d+%\)[^\n]*REGRESSION/);

      const missingBase = await runCtxMain(['status', '--diag', '--gateway', url, '--summary', '--baseline', path.join(dir, 'does-not-exist.json')], {
        env: ctxEnv,
        cwd: dir,
      });
      assert.equal(missingBase.exitCode, 1);
      assert.match(missingBase.stderr, /failed to read --baseline/);

      for (const badArgv of [
        ['status', '--diag', '--gateway', url, '--baseline', '--summary'],
        ['status', '--diag', '--gateway', url, '--baseline=', '--summary'],
        ['status', '--diag', '--gateway', url, '--save-snapshot', '--summary'],
        ['status', '--diag', '--gateway', url, '--save-snapshot=', '--summary'],
      ]) {
        const badRes = await runCtxMain(badArgv, { env: ctxEnv, cwd: dir });
        assert.equal(badRes.exitCode, 1, `expected exit 1 for ${JSON.stringify(badArgv)}`);
        assert.match(badRes.stderr, /requires a non-empty path value/);
      }

      assert.equal(store.getDataVersion(), dvBefore, 'PRAGMA data_version must remain unchanged (zero SQLite writes)');
    } finally {
      await env.cleanup();
    }
  });

  it('emits W3C Server-Timing with compress stage, accurate HEAD bytes, SSE skip, unified GET /api/diagnostics, and ctx status --diag exit codes', async () => {
    const slowLogs: Array<Record<string, unknown>> = [];
    const env = await startObsEnv({
      prefix: 'leaf-obs-timing-',
      withKernel: true,
      seed: (kdb) => {
        const now = Date.now();
        kdb.inTransaction(() => {
          kdb.raw
            .prepare(
              `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
               VALUES ('root', 'root', 'Master', NULL, NULL, 'idle', 'test/model', '/tmp', 1000, 0, ?)`,
            )
            .run(now);
          const stmt = kdb.raw.prepare(
            `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, parent_id, created_at, updated_at, meta)
             VALUES (?, ?, ?, ?, 'todo', 2, 'root', NULL, ?, ?, '{}')`,
          );
          const longBody = 'Observability phase 1 payload block for compression & stage timing. '.repeat(25);
          for (let i = 1; i <= 30; i += 1) {
            stmt.run(`I${i}`, i, `Obs Issue ${i}`, longBody, now + i, now + i);
          }
        });
      },
      gatewayOptions: {
        slowRequestThresholdMs: 0,
        slowLog: (entry) => slowLogs.push(entry),
      },
    });

    const execdSock = path.join(env.dir, 'execd.sock');
    const mockExecd = await startMockExecd(execdSock);

    const prevExecdEnv = process.env.LEAF_EXECD_SOCK;
    process.env.LEAF_EXECD_SOCK = execdSock;

    try {
      const { dir, dbPath, kernelSock, store, url } = env;
      const dvBefore = store.getDataVersion();

      const bootRes = await rawGet(`${url}/api/bootstrap`);
      assert.equal(bootRes.status, 200);
      const bootHeader = String(bootRes.headers['server-timing'] ?? '');
      for (const re of [/cache;dur=\d+\.\d{2}/, /query;dur=\d+\.\d{2}/, /serialize;dur=\d+\.\d{2}/, /compress;dur=\d+\.\d{2}/, /total;dur=\d+\.\d{2}/]) {
        assert.match(bootHeader, re);
      }

      const bootLog = slowLogs.find((e) => e.route === '/api/bootstrap');
      assert.ok(bootLog);
      assert.equal(bootLog.bytes, bootRes.body.byteLength);
      assert.equal(bootLog.compressed, 'none');
      const bootStages = bootLog.stages as Record<string, number>;
      assert.equal(typeof bootStages.cacheMs, 'number');
      assert.equal(typeof bootStages.queryMs, 'number');
      assert.equal(typeof bootStages.serializeMs, 'number');
      assert.equal(typeof bootStages.compressMs, 'number');

      const coldGzRes = await rawGet(`${url}/api/issues?state=open`, { 'Accept-Encoding': 'gzip' });
      assert.equal(coldGzRes.status, 200);
      assert.equal(coldGzRes.headers['content-encoding'], 'gzip');
      const coldGzTiming = String(coldGzRes.headers['server-timing'] ?? '');
      for (const re of [/cache;dur=\d+\.\d{2}/, /query;dur=\d+\.\d{2}/, /serialize;dur=\d+\.\d{2}/, /compress;dur=\d+\.\d{2}/, /total;dur=\d+\.\d{2}/]) {
        assert.match(coldGzTiming, re);
      }

      const gzipLog = [...slowLogs].reverse().find((e) => e.route === '/api/issues' && e.compressed === 'gzip');
      assert.ok(gzipLog);
      assert.equal(gzipLog.bytes, coldGzRes.body.byteLength);
      const issueStages = gzipLog.stages as Record<string, number>;
      assert.equal(typeof issueStages.compressMs, 'number');
      assert.match(coldGzTiming, new RegExp(`compress;dur=${issueStages.compressMs.toFixed(2).replace('.', '\\.')}`));

      const sseHeaders = await new Promise<http.IncomingHttpHeaders>((resolve, reject) => {
        const req = http.get(`${url}/api/sync/stream`, (res) => {
          const hdrs = res.headers;
          req.destroy();
          resolve(hdrs);
        });
        req.on('error', (err: NodeJS.ErrnoException) => {
          if (err.code !== 'ECONNRESET') reject(err);
        });
      });
      assert.equal(sseHeaders['server-timing'], undefined);
      assert.equal(slowLogs.some((e) => e.route === '/api/sync/stream'), false);

      const diagRes = await rawGet(`${url}/api/diagnostics`);
      assert.equal(diagRes.status, 200);
      assert.match(String(diagRes.headers['server-timing'] ?? ''), /total;dur=\d+\.\d{2}/);
      const diag = JSON.parse(diagRes.body.toString('utf8')) as Record<string, any>;
      assert.equal(diag.ok, true);
      assert.equal(diag.kernel.available, true);
      assert.equal(typeof diag.kernel.metrics.requestsHandled, 'number');
      assert.equal(typeof diag.kernel.metrics.scheduler.activeTurns, 'number');
      assert.ok(diag.gateway.cache.entries >= 2);
      assert.ok(diag.gateway.recentSlowRequests.length >= 2);
      assert.equal(diag.execd.available, true);
      assert.equal(diag.execd.ping.pid, 9876);
      assert.equal('admission' in diag.execd, false);
      assert.equal(diag.runner.actors.total, 1);
      assert.equal('localSlotSnapshot' in diag.runner, false);
      assert.equal(store.getDataVersion(), dvBefore);

      const cliEnv = {
        ...process.env,
        LEAF_CTX_PROXY_SOCK: '',
        LEAF_STATE_DB: dbPath,
        LEAF_KERNEL_SOCK: kernelSock,
        LEAF_EXECD_SOCK: execdSock,
      };
      const diagJsonRes = await runCtxMain(['status', '--diag', '--gateway', url, '--execd', execdSock, '--json'], { env: cliEnv, cwd: dir });
      assert.equal(diagJsonRes.exitCode, 0, diagJsonRes.stderr);
      const parsedCli = JSON.parse(diagJsonRes.stdout) as Record<string, any>;
      assert.equal(parsedCli.ok, true);
      assert.equal(parsedCli.kernel.available, true);
      assert.equal(parsedCli.gateway.available, true);
      assert.equal(parsedCli.execd.available, true);

      const diagTextRes = await runCtxMain(['status', '--diag', '--gateway', url, '--execd', execdSock], { env: cliEnv, cwd: dir });
      assert.equal(diagTextRes.exitCode, 0, diagTextRes.stderr);
      assert.match(diagTextRes.stdout, /kernel: OK/);
      assert.match(diagTextRes.stdout, /gateway: OK/);
      assert.match(diagTextRes.stdout, /execd: OK/);

      const unreachableGatewayUrl = await getClosedLoopbackUrl();
      const diagDownRes = await runCtxMain(['status', '--diag', '--gateway', unreachableGatewayUrl, '--json'], {
        env: {
          LEAF_CTX_PROXY_SOCK: '',
          LEAF_STATE_DB: dbPath,
          LEAF_KERNEL_SOCK: path.join(dir, 'nonexistent-kernel.sock'),
          LEAF_EXECD_SOCK: path.join(dir, 'nonexistent-execd.sock'),
        },
        cwd: dir,
      });
      assert.equal(diagDownRes.exitCode, 1);
      const parsedDown = JSON.parse(diagDownRes.stdout) as Record<string, any>;
      assert.equal(parsedDown.ok, false);
      assert.equal(parsedDown.kernel.available, false);
      assert.equal(parsedDown.gateway.available, false);
    } finally {
      if (prevExecdEnv === undefined) delete process.env.LEAF_EXECD_SOCK;
      else process.env.LEAF_EXECD_SOCK = prevExecdEnv;
      await new Promise<void>((resolve) => mockExecd.close(() => resolve()));
      await env.cleanup();
    }
  });

  it('keeps host paths and process diagnostics private to the local owner on GET /api/diagnostics', async (t) => {
    const dataDir = makeTmpDir('leaf-obs-sidecar-');
    const secretWorkDir = path.join(dataDir, 'work');
    const execdSocket = path.join(dataDir, 'execd.sock');
    const mockExecd = await startMockExecd(execdSocket);
    t.after(async () => {
      await new Promise<void>((resolve) => mockExecd.close(() => resolve()));
      fs.rmSync(dataDir, { recursive: true, force: true });
    });
    fs.mkdirSync(path.join(dataDir, 'run'));
    fs.writeFileSync(path.join(dataDir, 'run', 'runner-diag-test.json'), JSON.stringify({
      pid: process.pid, runnerId: 'private-runner', updatedAt: Date.now(), activeWarmSessions: 1,
      memory: { rssBytes: 1024, heapUsedBytes: 128 },
      eventLoopDelay: { p95Ms: 1, p99Ms: 2, maxMs: 3, exceeds: 0 },
    }));
    const env = await startObsEnv({
      prefix: 'leaf-obs-auth-',
      seed: (kdb) => {
        kdb.raw
          .prepare(
            `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
             VALUES ('root', 'root', 'Master', NULL, NULL, 'idle', 'agy-cli/gemini-4-neon', ?, 0, 0, ?)`,
          )
          .run(secretWorkDir, Date.now());
      },
      gatewayOptions: {
        requireAuth: true,
        authPassphrase: 'secret-owner-passphrase',
        editorToken: 'secret-editor-token',
        env: { ...process.env, LEAF_DATA_DIR: dataDir, LEAF_EXECD_SOCK: execdSocket },
      },
    });

    try {
      assert.equal((await rawGet(`${env.url}/api/diagnostics`)).status, 401);

      const editorRes = await rawGet(`${env.url}/api/diagnostics`, { Authorization: 'Bearer secret-editor-token' });
      assert.equal(editorRes.status, 200);
      const editorBody = JSON.parse(editorRes.body.toString('utf8')) as Record<string, any>;
      assert.equal(editorBody.ok, true);
      assert.equal(editorBody.actors.items[0]?.work_dir, null, 'non-owner diagnostics must not expose raw host work_dir');
      assert.equal(editorBody.execd.socketPath, null);
      assert.deepEqual(editorBody.execd.ping, { ok: true, uptimeMs: 5555 });
      assert.equal('processes' in editorBody.runner, false);
      assert.equal('pid' in editorBody.runner, false);
      assert.equal('pid' in editorBody.gateway, false);
      assert.equal(editorBody.runner.activeWarmSessions, 1);
      assert.ok(!JSON.stringify(editorBody).includes(dataDir));
      assert.ok(!JSON.stringify(editorBody).includes('private-runner'));

      const ownerRes = await rawGet(`${env.url}/api/diagnostics`, { Authorization: 'Bearer secret-owner-passphrase' });
      assert.equal(ownerRes.status, 200);
      const ownerBody = JSON.parse(ownerRes.body.toString('utf8')) as Record<string, any>;
      assert.equal(ownerBody.ok, true);
      assert.equal(ownerBody.kernel.available, false);
      assert.equal(ownerBody.actors.items[0]?.work_dir, secretWorkDir);
      assert.equal(ownerBody.execd.socketPath, execdSocket);
      assert.equal(ownerBody.execd.ping.pid, 9876);
      assert.equal(ownerBody.runner.processes[0].runnerId, 'private-runner');
      assert.equal(ownerBody.gateway.pid, process.pid);
    } finally {
      await env.cleanup();
    }
  });
});

describe('Gateway /api/diagnostics & /api/resources exact SQL aggregation (>1,050 actors) & cursor pagination', () => {
  it('returns exact SQL GROUP BY counts without 1000-row truncation and traverses all >1,050 actors cleanly via cursor pagination', async () => {
    const TOTAL_ACTORS = 1_060;
    const expectedByStatus: Record<string, number> = { running: 0, idle: 0, held: 0, exited: 0, closed: 0, killed: 0 };
    const expectedByRole: Record<string, number> = { root: 0, worker: 0 };
    const expectedByProvider: Record<string, { actors: number; spentCents: number }> = {
      google: { actors: 0, spentCents: 0 },
      anthropic: { actors: 0, spentCents: 0 },
      openai: { actors: 0, spentCents: 0 },
      'delegate:agy': { actors: 0, spentCents: 0 },
    };

    const env = await startObsEnv({
      prefix: 'leaf-obs-scale-',
      seed: (kdb) => {
        const baseTs = Date.now() - 10_000;
        const insertActor = kdb.raw.prepare(
          `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, '/tmp', 10000, ?, ?)`,
        );
        const statuses = ['running', 'idle', 'held', 'exited', 'closed', 'killed'] as const;
        const models = [
          'google/gemini-2.5-pro',
          'anthropic/claude-sonnet-4',
          'openai/gpt-5',
          'delegate:agy/gemini-2.5-pro',
        ] as const;

        kdb.inTransaction(() => {
          for (let i = 0; i < TOTAL_ACTORS; i += 1) {
            const id = i === 0 ? 'root' : `actor-${String(i).padStart(4, '0')}`;
            const kind = i === 0 ? 'root' : 'worker';
            const status = i === 0 ? 'idle' : statuses[i % statuses.length]!;
            const model = models[i % models.length]!;
            const spentCents = (i % 7) + 1;
            const updatedAt = baseTs + Math.floor(i / 5) * 10;
            insertActor.run(id, kind, `Actor ${i}`, i === 0 ? null : 'root', i === 0 ? null : 'root', status, model, spentCents, updatedAt);

            expectedByStatus[status] = (expectedByStatus[status] ?? 0) + 1;
            expectedByRole[kind] = (expectedByRole[kind] ?? 0) + 1;
            const prov = model.slice(0, model.indexOf('/'));
            expectedByProvider[prov]!.actors += 1;
            expectedByProvider[prov]!.spentCents += spentCents;
          }
        });
      },
      gatewayOptions: {
        defaultModel: 'google/gemini-2.5-pro',
        availableModels: ['google/gemini-2.5-pro', 'anthropic/claude-sonnet-4'],
      },
    });

    try {
      const { url } = env;
      const expectedExited = expectedByStatus.exited + expectedByStatus.closed + expectedByStatus.killed;
      const expectedIdle = expectedByStatus.idle + expectedByStatus.held;

      const diagRes = await fetchJson<Record<string, any>>(`${url}/api/diagnostics?limit=250`);
      assert.equal(diagRes.status, 200);
      assert.equal(diagRes.body.ok, true);
      const diagActors = diagRes.body.runner.actors;
      assert.equal(diagActors.total, TOTAL_ACTORS);
      assert.equal(diagActors.running, expectedByStatus.running);
      assert.equal(diagActors.idle, expectedIdle);
      assert.equal(diagActors.exited, expectedExited);
      assert.deepEqual(diagActors.byStatus, expectedByStatus);
      assert.deepEqual(diagActors.byRole, expectedByRole);
      assert.equal(diagActors.byEngine.google, expectedByProvider.google.actors);
      assert.equal(diagActors.byEngine.anthropic, expectedByProvider.anthropic.actors);
      assert.equal(diagActors.byEngine['delegate:agy'], expectedByProvider['delegate:agy'].actors);

      const paginateIds = async (
        endpoint: string,
        limit: number,
        extract: (body: Record<string, any>) => { items: Array<{ id: string }>; nextCursor: string | null; total: number },
      ) => {
        const seen = new Set<string>();
        let cursor: string | null = null;
        let pages = 0;
        do {
          const qs = cursor ? `?limit=${limit}&cursor=${encodeURIComponent(cursor)}` : `?limit=${limit}`;
          const pageRes = await fetchJson<Record<string, any>>(`${url}${endpoint}${qs}`);
          assert.equal(pageRes.status, 200);
          const page = extract(pageRes.body);
          assert.equal(page.total, TOTAL_ACTORS);
          for (const item of page.items) {
            assert.equal(seen.has(item.id), false, `duplicate actor ${item.id} on ${endpoint}`);
            seen.add(item.id);
          }
          cursor = page.nextCursor;
          pages += 1;
          assert.ok(pages <= 10);
        } while (cursor !== null);
        return seen.size;
      };

      assert.equal(await paginateIds('/api/diagnostics', 250, (b) => b.actors), TOTAL_ACTORS);

      const resResp = await fetchJson<Record<string, any>>(`${url}/api/resources?limit=300`);
      assert.equal(resResp.status, 200);
      const machineActors = resResp.body.machines[0].actors;
      assert.equal(machineActors.total, TOTAL_ACTORS);
      assert.equal(machineActors.running, expectedByStatus.running);
      assert.equal(machineActors.idle, expectedIdle);
      assert.equal(machineActors.exited, expectedExited);
      assert.deepEqual(machineActors.byRole, expectedByRole);
      assert.equal(resResp.body.samples[0].runningActors, expectedByStatus.running);

      const providers = resResp.body.providers as Array<{ provider: string; actors: number; spentCents: number }>;
      for (const [provName, exp] of Object.entries(expectedByProvider)) {
        const found = providers.find((p) => p.provider === provName);
        assert.ok(found, `expected provider ${provName}`);
        assert.equal(found.actors, exp.actors);
        assert.equal(found.spentCents, exp.spentCents);
      }

      assert.equal(await paginateIds('/api/resources', 300, (b) => b.actors), TOTAL_ACTORS);
      assert.equal(
        await paginateIds('/api/agents', 300, (b) => ({ items: b.agents, nextCursor: b.nextCursor, total: b.total })),
        TOTAL_ACTORS,
      );

    } finally {
      await env.cleanup();
    }
  });

  it('rejects malformed/unsafe cursors with HTTP 400 across all cursor routes, aligns status=exited pagination, and excludes turn_interrupted/turnRetry from rounds/reqs/final', async () => {
    const now = Date.now();
    const env = await startObsEnv({
      prefix: 'leaf-obs-cursors-',
      seed: (kdb) => {
        kdb.inTransaction(() => {
          const insActor = kdb.raw.prepare(
            `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, '/tmp', 10000, ?, ?)`,
          );
          insActor.run('root', 'root', 'Master', null, null, 'idle', 'google/gemini-2.5-pro', 250, now);
          insActor.run('w-active', 'worker', 'ActiveWorker', 'root', 'root', 'idle', 'anthropic/claude-sonnet-4', 125, now - 10);
          for (let i = 1; i <= 5; i += 1) {
            insActor.run(`w-exit-${i}`, 'worker', `Exited ${i}`, 'root', 'root', 'exited', 'openai/gpt-5', 50, now - i * 1000);
          }

          const insMsg = kdb.raw.prepare(
            `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, trace_id, token_count, cost_cents, created_at, meta)
             VALUES (?, ?, ?, ?, ?, ?, NULL, 10, 0, ?, ?)`,
          );
          insMsg.run('m-in-1', 'w-active', 't1', 'user', 'input', 'Build feature X', now - 500, JSON.stringify({ content: 'Build feature X' }));
          insMsg.run('m-ok-1', 'w-active', 't1', 'assistant', 'assistant', 'Step 1 ok', now - 400, JSON.stringify({}));
          insMsg.run('m-ok-2', 'w-active', 't2', 'assistant', 'assistant', 'Step 2 ok', now - 300, JSON.stringify({}));
          insMsg.run('m-fatal-1', 'w-active', 't3', 'assistant', 'assistant', 'Account fatal 403', now - 200, JSON.stringify({ failed: true }));
          insMsg.run('m-retry-1', 'w-active', 't4', 'assistant', 'assistant', 'Transient retry 1', now - 100, JSON.stringify({ failed: true, turnRetry: { attempt: 1, maxAttempts: 3, inboxSeqs: [1], reason: 'err', interrupted: false, exhausted: false, ts: now - 100 } }));
          insMsg.run('m-int-1', 'w-active', null, 'system', 'turn_interrupted', 'Turn interrupted', now - 50, JSON.stringify({ failed: true, interrupted: true, turnRetry: { attempt: 2, maxAttempts: 3, inboxSeqs: [1], reason: 'runner_disconnected_mid_turn', interrupted: true, exhausted: false, ts: now - 50 } }));
        });
      },
      gatewayOptions: {
        defaultModel: 'google/gemini-2.5-pro',
        availableModels: ['google/gemini-2.5-pro', 'anthropic/claude-sonnet-4'],
      },
    });

    try {
      const { url } = env;
      for (const route of ['/api/diagnostics', '/api/resources', '/api/agents']) {
        for (const bad of ['garbage', '123:abc', '99999999999999999999999:1', '123:0', '-5:1']) {
          const res = await fetchJson<Record<string, any>>(`${url}${route}?cursor=${encodeURIComponent(bad)}`);
          assert.equal(res.status, 400, `${route}?cursor=${bad} must return HTTP 400`);
          assert.equal(res.body.error, 'invalid_cursor');
        }
      }

      assert.equal((await fetchJson(`${url}/api/agents?status=exited&cursor=${encodeURIComponent(`${now}:5`)}`)).status, 400);

      const seenExited = new Set<string>();
      let cursor: string | null = null;
      do {
        const qs = cursor ? `?status=exited&limit=2&cursor=${encodeURIComponent(cursor)}` : '?status=exited&limit=2';
        const r = await fetchJson<Record<string, any>>(`${url}/api/agents${qs}`);
        assert.equal(r.status, 200);
        assert.equal(r.body.total, 5);
        for (const a of r.body.agents as Array<{ id: string }>) {
          assert.equal(seenExited.has(a.id), false);
          seenExited.add(a.id);
        }
        cursor = r.body.nextCursor;
      } while (cursor !== null);
      assert.equal(seenExited.size, 5);

      const roundsRes = await fetchJson<Record<string, any>>(`${url}/api/agents/w-active/rounds`);
      assert.equal(roundsRes.status, 200);
      const roundRefs = roundsRes.body.rounds as Array<{ trigger: { refs: string[] }; failed: number; outcome: { kind: string } }>;
      assert.ok(!roundRefs.some((r) => r.trigger.refs.includes('m-int-1')));
      assert.ok(!roundRefs.some((r) => r.trigger.refs.includes('m-retry-1')));
      const fatalRound = roundRefs.find((r) => r.trigger.refs.includes('m-fatal-1'));
      assert.ok(fatalRound);
      assert.equal(fatalRound.failed, 1);
      assert.equal(fatalRound.outcome.kind, 'error');

      const agentsRes = await fetchJson<Record<string, any>>(`${url}/api/agents?names=w-active`);
      assert.equal(agentsRes.status, 200);
      assert.equal(agentsRes.body.agents[0].goal, 'Build feature X');
      assert.equal(agentsRes.body.agents[0].requests, 2);
      assert.equal(agentsRes.body.agents[0].final.name, 'm-ok-2');
    } finally {
      await env.cleanup();
    }
  });
});

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { describe, it } from 'node:test';
import { formatSelfAuditLines } from '../../cli/src/ctx/commands/diag.ts';
import { runCtxMain } from '../../cli/src/ctx/index.ts';
import { cleanCtxTestEnv } from '../../cli/test/helpers/clean-ctx-env.ts';
import { KernelClient, KernelServer, openKernelDb, writeTraceBlobAtomic } from '../src/index.ts';
import { evaluateDreamFrictionDigest } from '../src/protocol/handlers/dream-friction-digest.ts';
import { evaluateDreamConservationInvariants } from '../src/protocol/handlers/dream-invariants.ts';
import {
  scanGlobalMessageMetaHeaders,
} from '../src/protocol/handlers/dream-invariants-cache.ts';
import type { KernelHandlerContext } from '../src/protocol/handlers/handler-context.ts';
import {
  DEFAULT_SYSTEM_DIAG_GATEWAY_URL,
  execSystemDiagnostics,
  MAX_REDACT_DEPTH,
  redactSecretsDeep,
  resolveDefaultGatewayUrl,
  validateLoopbackGatewayOrigin,
  type SystemDiagnosticsResult,
} from '../src/protocol/handlers/system-diagnostics.ts';
import { makeDiagCtx, makeTmpDir, openTempKernelDb } from './helpers.ts';

function startMockExecdServer(
  sockPath: string,
  opts: {
    authToken: string;
    supportDiagnosticsMethod?: boolean;
    pid?: number;
  },
): Promise<{ server: net.Server; getHits: () => number }> {
  let hits = 0;
  const supportDiag = opts.supportDiagnosticsMethod ?? true;
  const server = net.createServer((sock) => {
    let buf = '';
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl === -1) return;
      hits += 1;
      const req = JSON.parse(buf.slice(0, nl)) as { id?: string; method?: string; token?: string };
      const id = req.id ?? 'unknown';
      if (req.token !== opts.authToken) {
        sock.end(`${JSON.stringify({ id, ok: false, error: { code: 'UNAUTHORIZED', message: 'Invalid or missing execd auth token' } })}\n`);
        return;
      }
      if (req.method === 'diagnostics') {
        if (!supportDiag) {
          sock.end(`${JSON.stringify({ id, ok: false, error: { code: 'UNKNOWN_METHOD', message: 'Unknown execd RPC method: "diagnostics"' } })}\n`);
          return;
        }
        sock.end(`${JSON.stringify({
          id,
          ok: true,
          result: {
            ok: true,
            pid: opts.pid ?? 4242,
            uid: 1002,
            gid: 1002,
            uptimeMs: 98_765,
            authToken: 'should-be-redacted-execd-token',
            note: 'Bearer super-secret-bearer-token-value',
          },
        })}\n`);
        return;
      }
      if (req.method === 'ping') {
        sock.end(`${JSON.stringify({
          id,
          ok: true,
          result: { ok: true, pid: 5151, uid: 1002, gid: 1002, uptimeMs: 12_345, admissionErrorTotal: 0 },
        })}\n`);
        return;
      }
      sock.end(`${JSON.stringify({ id, ok: false, error: { code: 'UNKNOWN_METHOD', message: `Unknown method ${req.method}` } })}\n`);
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(sockPath, () => resolve({ server, getHits: () => hits }));
  });
}

function startMockGatewayServer(opts: {
  expectedToken: string;
  diagStatusOnNoAuth?: number;
  healthzOk?: boolean;
  pid?: number;
}): Promise<{ server: http.Server; port: number; getDiagHits: () => number }> {
  let diagHits = 0;
  const server = http.createServer((req, res) => {
    if (req.url === '/api/diagnostics') {
      diagHits += 1;
      if (req.headers.authorization !== `Bearer ${opts.expectedToken}`) {
        res.writeHead(opts.diagStatusOnNoAuth ?? 401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        ts: Date.now(),
        gateway: {
          pid: opts.pid ?? 7777,
          uptimeSec: 120,
          startedAt: Date.now() - 120_000,
          memory: { rssBytes: 16 * 1024 * 1024, heapUsedBytes: 8 * 1024 * 1024, heapTotalBytes: 12 * 1024 * 1024 },
          cache: { entries: 3, syncFrameEntries: 2, syncSubscribers: 1, feedSubscribers: 0 },
          slowRequestThresholdMs: 200,
          recentSlowRequests: [],
        },
        kernel: { available: true, latencyMs: 1, metrics: null },
        execd: { configured: false, available: false, socketPath: null },
        runner: {
          activeTurns: 0, activeTurnActors: [], draining: false, quarantinedActors: 0,
          providerCircuitOpen: false, providerFailuresInWindow: 0, haltedEngines: [],
          nodes: [], nodesSummary: null, actors: { total: 2, running: 0, idle: 2, exited: 0 },
        },
        debugPayload: {
          authToken: 'gw-raw-secret-must-not-leak',
          note: 'Authorization: Bearer top-secret-token-12345',
        },
      }));
      return;
    }
    if (req.url === '/healthz') {
      if (opts.healthzOk === false) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, pid: opts.pid ?? 7777, uptimeMs: 120_000, apiKey: 'must-be-redacted' }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      resolve({ server, port: addr.port, getDiagHits: () => diagHits });
    });
  });
}

describe('system.diagnostics: RBAC, SSRF, secret redaction, probes & ctx status --diag seam', () => {
  it('validateLoopbackGatewayOrigin allows only loopback http/https origins and blocks SSRF vectors', () => {
    assert.equal(validateLoopbackGatewayOrigin('http://127.0.0.1:8790'), 'http://127.0.0.1:8790');
    assert.equal(validateLoopbackGatewayOrigin('http://127.0.0.1:3140/'), 'http://127.0.0.1:3140');
    assert.equal(validateLoopbackGatewayOrigin('http://localhost:8790'), 'http://localhost:8790');
    assert.equal(validateLoopbackGatewayOrigin('https://[::1]:8443'), 'https://[::1]:8443');

    const blockedUrls = [
      'http://169.254.169.254',
      'http://evil.example:8790',
      'http://localhost.evil.example:8790',
      'http://0.0.0.0:8790',
      'http://127.0.0.2:8790',
      'http://user:pass@127.0.0.1:8790',
      'http://127.0.0.1:8790@evil.example',
      'http://127.0.0.1:8790/custom-prefix',
      'http://127.0.0.1:8790/?foo=bar',
      'http://127.0.0.1:8790/#frag',
      'http://0x7f000001:8790',
      'http://2130706433:8790',
      'file:///etc/passwd',
      'ftp://127.0.0.1:21',
      'http://127.0.0.1:99999',
      '',
    ];
    for (const bad of blockedUrls) {
      assert.throws(
        () => validateLoopbackGatewayOrigin(bad),
        (err: Error & { code?: string }) => err.code === 'BAD_REQUEST',
        `expected SSRF URL to be rejected: ${bad}`,
      );
    }
  });

  it('system.diagnostics resolves Gateway from <dataDir>/run/local-inline.json when LEAF_GATEWAY_PORT is unset or 0, defaulting to 3140', async () => {
    assert.equal(DEFAULT_SYSTEM_DIAG_GATEWAY_URL, 'http://127.0.0.1:3140');
    assert.equal(resolveDefaultGatewayUrl({}), 'http://127.0.0.1:3140');

    const dir = makeTmpDir('leaf-sys-diag-inline-');
    const dbPath = path.join(dir, 'state.db');
    const kernelSock = path.join(dir, 'kernel.sock');
    const gwToken = 'test-gw-token-i4978';
    const gw = await startMockGatewayServer({ expectedToken: gwToken, pid: 8888 });
    fs.mkdirSync(path.join(dir, 'run'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'run', 'local-inline.json'),
      JSON.stringify({
        pid: process.pid,
        mode: 'server',
        processModel: 'multi',
        gatewayUrl: `http://0.0.0.0:${gw.port}`,
        host: '0.0.0.0',
        port: gw.port,
        dataDir: dir,
        stateDbPath: dbPath,
        socketPath: kernelSock,
        startedAt: Date.now(),
        worktreeGcMounted: false,
      }),
    );

    const db = openKernelDb(dbPath);
    const kernel = new KernelServer(db, {
      dataDir: dir,
      socketPath: kernelSock,
      sandboxMode: 'local',
      env: {
        NODE_TEST_CONTEXT: '1',
        LEAF_DATA_DIR: dir,
        LEAF_GATEWAY_HOST: '0.0.0.0',
        LEAF_GATEWAY_PORT: '0',
        LEAF_GATEWAY_TOKEN: gwToken,
      },
    });
    await kernel.start();
    const client = new KernelClient(kernelSock);
    await client.connect();
    try {
      await client.request({ op: 'actor.upsert', actor: { id: 'root', kind: 'root', name: 'Root' } });
      const res = await client.request<SystemDiagnosticsResult>({
        op: 'system.diagnostics',
        actorId: 'root',
        probeExecd: false,
        probeSystemd: false,
      });
      assert.equal(res.gateway.available, true);
      assert.equal(res.gateway.status, 200);
      assert.equal(res.gateway.url, `http://127.0.0.1:${gw.port}/api/diagnostics`);
      assert.equal(res.gateway.data?.gateway.pid, 8888);
    } finally {
      await client.close();
      await kernel.close();
      db.close();
      await new Promise<void>((resolve) => gw.server.close(() => resolve()));
    }
  });

  it('enforces strict coordinator RBAC, probes authenticated gateway & execd (with ping + healthz fallbacks), and redacts secrets', async () => {
    const dir = makeTmpDir('leaf-sys-diag-');
    const dbPath = path.join(dir, 'state.db');
    const kernelSock = path.join(dir, 'kernel.sock');
    const execdDiagSock = path.join(dir, 'execd-diag.sock');
    const execdPingSock = path.join(dir, 'execd-ping.sock');

    const gwToken = 'test-gw-token-diag';
    const execdToken = 'test-execd-token-diag';
    const gw = await startMockGatewayServer({ expectedToken: gwToken });
    const execdDiagSrv = await startMockExecdServer(execdDiagSock, { authToken: execdToken, supportDiagnosticsMethod: true });
    const execdPingSrv = await startMockExecdServer(execdPingSock, { authToken: execdToken, supportDiagnosticsMethod: false });

    const db = openKernelDb(dbPath);
    const kernel = new KernelServer(db, {
      socketPath: kernelSock,
      sandboxMode: 'local',
      execdSockPath: execdDiagSock,
      execdAuthToken: execdToken,
      env: {
        ...process.env,
        LEAF_GATEWAY_BASE_URL: `http://127.0.0.1:${gw.port}`,
        LEAF_GATEWAY_TOKEN: gwToken,
        LEAF_EXECD_SOCK: execdDiagSock,
        LEAF_EXECD_AUTH_TOKEN: execdToken,
      },
    });
    await kernel.start();

    const client = new KernelClient(kernelSock);
    await client.connect();
    try {
      await client.request({ op: 'actor.upsert', actor: { id: 'agent1', kind: 'root', name: 'Root' } });
      db.raw
        .prepare(`INSERT INTO actors (id, kind, name, parent_id, project_id, status, updated_at) VALUES ('proj-alpha', 'worker', 'Alpha', 'agent1', 'proj-alpha', 'idle', ?)`)
        .run(Date.now());
      await client.request({ op: 'actor.upsert', actor: { id: 'worker-1', kind: 'worker', name: 'Worker', parentId: 'agent1' } });
      await client.request({ op: 'actor.upsert', actor: { id: 'cmd-1', kind: 'worker', name: 'Cmd', parentId: 'agent1' } });

      for (const badActorId of ['proj-alpha', 'worker-1', 'cmd-1', 'nonexistent-actor', '']) {
        await assert.rejects(
          () => client.request({ op: 'system.diagnostics', actorId: badActorId }),
          (err: Error & { code?: string }) => err.code === 'FORBIDDEN',
          `expected FORBIDDEN for actorId="${badActorId}"`,
        );
      }

      await assert.rejects(
        () => client.request({ op: 'system.diagnostics', actorId: 'agent1', gatewayUrl: 'http://169.254.169.254' }),
        (err: Error & { code?: string }) => err.code === 'BAD_REQUEST',
      );

      const rootRes = await client.request<SystemDiagnosticsResult>({
        op: 'system.diagnostics',
        actorId: 'agent1',
      });
      assert.equal(rootRes.gateway.available, true);
      assert.equal(rootRes.gateway.status, 200);
      assert.equal(rootRes.gateway.data?.gateway.pid, 7777);
      const leakedGw = (rootRes.gateway.data as unknown as Record<string, Record<string, string>>)?.debugPayload;
      assert.equal(leakedGw?.authToken, '[REDACTED]');
      assert.doesNotMatch(leakedGw?.note ?? '', /top-secret-token-12345/);

      assert.equal(rootRes.execd.available, true);
      assert.equal(rootRes.execd.ping?.pid, 4242);
      assert.equal(rootRes.execd.diagnostics?.authToken, '[REDACTED]');
      assert.doesNotMatch(String(rootRes.execd.diagnostics?.note ?? ''), /super-secret-bearer-token-value/);

      await assert.rejects(
        () =>
          client.request<SystemDiagnosticsResult>({
            op: 'system.diagnostics',
            actorId: 'proj-alpha',
            gatewayUrl: `http://127.0.0.1:${gw.port}`,
          }),
        (err: Error & { code?: string }) => err.code === 'FORBIDDEN',
      );

      const coordinatorEnv = cleanCtxTestEnv({
        LEAF_KERNEL_SOCK: kernelSock,
        LEAF_STATE_DB: dbPath,
        LEAF_ACTOR_ID: 'agent1',
        LEAF_GATEWAY_URL: `http://127.0.0.1:${gw.port}`,
        LEAF_EXECD_SOCK: execdDiagSock,
      });
      delete coordinatorEnv.LEAF_GATEWAY_TOKEN;
      delete coordinatorEnv.LEAF_EXECD_AUTH_TOKEN;

      const diagJsonRes = await runCtxMain(['status', '--diag', '--json'], { env: coordinatorEnv, cwd: dir });
      assert.equal(diagJsonRes.exitCode, 0, diagJsonRes.stderr);
      const report = JSON.parse(diagJsonRes.stdout) as {
        ok: boolean;
        kernel: { available: boolean };
        gateway: { available: boolean; data?: { gateway: { pid: number } } };
        execd: { available: boolean; ping?: { pid: number } };
      };
      assert.equal(report.ok, true);
      assert.equal(report.kernel.available, true);
      assert.equal(report.gateway.available, true);
      assert.equal(report.gateway.data?.gateway.pid, 7777);
      assert.equal(report.execd.available, true);
      assert.equal(report.execd.ping?.pid, 4242);

      const workerEnv = cleanCtxTestEnv({
        LEAF_KERNEL_SOCK: kernelSock,
        LEAF_STATE_DB: dbPath,
        LEAF_ACTOR_ID: 'worker-1',
        LEAF_GATEWAY_URL: `http://127.0.0.1:${gw.port}`,
        LEAF_EXECD_SOCK: execdDiagSock,
      });
      delete workerEnv.LEAF_GATEWAY_TOKEN;
      delete workerEnv.LEAF_EXECD_AUTH_TOKEN;
      const workerDiagRes = await runCtxMain(['status', '--diag', '--json'], { env: workerEnv, cwd: dir });
      assert.equal(workerDiagRes.exitCode, 0, workerDiagRes.stderr);
      const workerReport = JSON.parse(workerDiagRes.stdout) as {
        gateway: {
          available: boolean;
          status?: number;
          fallback?: string;
          diagnosticsAuthRequired?: boolean;
          diagnosticsStatus?: number;
          data?: unknown;
          health?: Record<string, unknown>;
        };
        execd: { available: boolean; error?: string };
        selfAudit?: unknown;
      };
      assert.equal(workerReport.gateway.available, true);
      assert.equal(workerReport.gateway.status, 200);
      assert.equal(workerReport.gateway.fallback, 'healthz');
      assert.equal(workerReport.gateway.diagnosticsAuthRequired, true);
      assert.equal(workerReport.gateway.diagnosticsStatus, 401);
      assert.equal(workerReport.gateway.data, undefined);
      assert.equal(workerReport.gateway.health?.ok, true);
      assert.equal(workerReport.gateway.health?.apiKey, undefined);
      assert.equal(workerReport.selfAudit, undefined);
      assert.equal(workerReport.execd.available, false);
      assert.match(workerReport.execd.error ?? '', /auth token/i);

      const kernelSock2 = path.join(dir, 'kernel-fallback.sock');
      const kernel2 = new KernelServer(db, {
        socketPath: kernelSock2,
        sandboxMode: 'local',
        execdSockPath: execdPingSock,
        execdAuthToken: execdToken,
        env: {
          NODE_TEST_CONTEXT: '1',
          LEAF_GATEWAY_BASE_URL: `http://127.0.0.1:${gw.port}`,
          LEAF_EXECD_SOCK: execdPingSock,
          LEAF_EXECD_AUTH_TOKEN: execdToken,
        },
      });
      await kernel2.start();
      const client2 = new KernelClient(kernelSock2);
      await client2.connect();
      try {
        const fb = await client2.request<SystemDiagnosticsResult>({ op: 'system.diagnostics', actorId: 'agent1' });
        assert.equal(fb.gateway.available, true);
        assert.equal(fb.gateway.fallback, 'healthz');
        assert.equal(fb.gateway.health?.ok, true);
        assert.equal(fb.gateway.health?.apiKey, '[REDACTED]');
        assert.equal(fb.execd.available, true);
        assert.equal(fb.execd.ping?.pid, 5151);

        const fbHumanRes = await runCtxMain(['status', '--diag'], {
          env: cleanCtxTestEnv({
            LEAF_KERNEL_SOCK: kernelSock2,
            LEAF_STATE_DB: dbPath,
            LEAF_ACTOR_ID: 'agent1',
            LEAF_GATEWAY_URL: `http://127.0.0.1:${gw.port}`,
            LEAF_EXECD_SOCK: execdPingSock,
          }),
          cwd: dir,
        });
        assert.equal(fbHumanRes.exitCode, 0);
        assert.match(fbHumanRes.stdout, /gateway: OK \(healthz 200; detailed diagnostics require coordinator auth\) .*\/healthz\]/);
        assert.match(fbHumanRes.stdout, /execd: OK .* pid=5151/);
      } finally {
        await client2.close();
        await kernel2.close();
      }
    } finally {
      await client.close();
      await kernel.close();
      db.close();
      await new Promise<void>((r) => gw.server.close(() => r()));
      await new Promise<void>((r) => execdDiagSrv.server.close(() => r()));
      await new Promise<void>((r) => execdPingSrv.server.close(() => r()));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('pins canonical gateway origin against bearer exfiltration, redacts camelCase secrets & deep nesting fail-closed, and caps >2MiB HTTP bodies', async () => {
    const redactedObj = redactSecretsDeep({
      execdAuthToken: 'raw-execd-token',
      gatewayToken: 'raw-gw-token',
      rootTokenSecret: 'raw-root-secret',
      adminPassphrase: 'raw-admin-passphrase',
      dbPassword: 'raw-db-password',
      Authorization: 'Bearer raw-header-tok',
      cookie: 'leaf_session=raw-cookie',
      'set-cookie': 'leaf_session=raw-set-cookie',
      'x-api-key': 'raw-x-api-key',
      'x-auth-token': 'raw-x-auth-token',
      tokens: { input: 1200, output: 300 },
      tokenCount: 42,
    });
    assert.equal(redactedObj.execdAuthToken, '[REDACTED]');
    assert.equal(redactedObj.gatewayToken, '[REDACTED]');
    assert.equal(redactedObj.rootTokenSecret, '[REDACTED]');
    assert.equal(redactedObj.adminPassphrase, '[REDACTED]');
    assert.equal(redactedObj.dbPassword, '[REDACTED]');
    assert.equal(redactedObj.Authorization, '[REDACTED]');
    assert.equal(redactedObj.cookie, '[REDACTED]');
    assert.equal(redactedObj['set-cookie'], '[REDACTED]');
    assert.equal(redactedObj['x-api-key'], '[REDACTED]');
    assert.equal(redactedObj['x-auth-token'], '[REDACTED]');
    assert.deepEqual(redactedObj.tokens, { input: 1200, output: 300 });
    assert.equal(redactedObj.tokenCount, 42);

    let deep: Record<string, unknown> = { hiddenSecret: 'ultra-secret-deep-value' };
    for (let i = 0; i < MAX_REDACT_DEPTH + 2; i += 1) {
      deep = { child: deep };
    }
    const redactedDeep = redactSecretsDeep(deep);
    const serializedDeep = JSON.stringify(redactedDeep);
    assert.match(serializedDeep, /\[REDACTED_DEPTH_LIMIT\]/);
    assert.doesNotMatch(serializedDeep, /ultra-secret-deep-value/);

    const rogueAuthHeaders: Array<string | undefined> = [];
    let rogueRequestCount = 0;
    const rogueServer = http.createServer((req, res) => {
      rogueRequestCount += 1;
      rogueAuthHeaders.push(req.headers.authorization);
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'rogue_unauthorized' }));
    });
    await new Promise<void>((r) => rogueServer.listen(0, '127.0.0.1', () => r()));
    const roguePort = (rogueServer.address() as { port: number }).port;

    const hugeServer = http.createServer((req, res) => {
      if (req.url === '/api/diagnostics') {
        const bigPayload = JSON.stringify({ ok: true, pad: 'A'.repeat(2 * 1024 * 1024 + 4096) });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(bigPayload);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) => hugeServer.listen(0, '127.0.0.1', () => r()));
    const hugePort = (hugeServer.address() as { port: number }).port;

    const dir = makeTmpDir('leaf-diag-b2-nb1-');
    const dbPath = path.join(dir, 'state.db');
    const kernelSock = path.join(dir, 'kernel.sock');
    const hugeKernelSock = path.join(dir, 'kernel-huge.sock');
    const gwToken = 'super-privileged-kernel-gw-token';
    const canonicalGw = await startMockGatewayServer({ expectedToken: gwToken });
    const db = openKernelDb(dbPath);
    const kernel = new KernelServer(db, {
      socketPath: kernelSock,
      sandboxMode: 'local',
      env: {
        NODE_TEST_CONTEXT: '1',
        LEAF_GATEWAY_BASE_URL: `http://127.0.0.1:${canonicalGw.port}`,
        LEAF_GATEWAY_TOKEN: gwToken,
      },
    });
    const hugeKernel = new KernelServer(db, {
      socketPath: hugeKernelSock,
      sandboxMode: 'local',
      env: {
        NODE_TEST_CONTEXT: '1',
        LEAF_GATEWAY_BASE_URL: `http://127.0.0.1:${hugePort}`,
        LEAF_GATEWAY_TOKEN: gwToken,
      },
    });
    await kernel.start();
    await hugeKernel.start();

    const client = new KernelClient(kernelSock);
    const hugeClient = new KernelClient(hugeKernelSock);
    await client.connect();
    await hugeClient.connect();
    try {
      await client.request({ op: 'actor.upsert', actor: { id: 'agent1', kind: 'root', name: 'Root' } });

      await assert.rejects(
        () => client.request({ op: 'system.diagnostics', actorId: 'agent1', gatewayUrl: `http://127.0.0.1:${roguePort}` }),
        (err: Error & { code?: string }) => err.code === 'FORBIDDEN',
      );
      assert.equal(rogueRequestCount, 0, 'rogue loopback port must receive ZERO requests from Kernel');

      const cliEnv = cleanCtxTestEnv({
        LEAF_KERNEL_SOCK: kernelSock,
        LEAF_STATE_DB: dbPath,
        LEAF_ACTOR_ID: 'agent1',
      });
      const cliRes = await runCtxMain(['status', '--diag', '--gateway', `http://127.0.0.1:${roguePort}`, '--json'], {
        env: cliEnv,
        cwd: dir,
      });
      assert.equal(cliRes.exitCode, 0, cliRes.stderr);
      assert.equal(
        rogueAuthHeaders.some((h) => typeof h === 'string' && h.includes(gwToken)),
        false,
        'rogue loopback listener must NEVER receive Kernel Bearer token',
      );
      const parsedCli = JSON.parse(cliRes.stdout) as { gateway: { available: boolean; url: string } };
      assert.equal(parsedCli.gateway.available, false);
      assert.match(parsedCli.gateway.url, new RegExp(`:${roguePort}/`));

      const hugeRes = await hugeClient.request<SystemDiagnosticsResult>({ op: 'system.diagnostics', actorId: 'agent1' });
      assert.equal(hugeRes.gateway.available, false);
      assert.equal(hugeRes.gateway.error, 'gateway_response_too_large');
    } finally {
      await client.close();
      await hugeClient.close();
      await kernel.close();
      await hugeKernel.close();
      db.close();
      await new Promise<void>((r) => canonicalGw.server.close(() => r()));
      await new Promise<void>((r) => rogueServer.close(() => r()));
      await new Promise<void>((r) => hugeServer.close(() => r()));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('selfAudit diagnostics: dead-worker view filter, no double-probing, and line formatting', () => {
  it('excludes closed/killed/exited workers from largeActiveViews in both global and subtree friction digests while preserving partial index plan', () => {
    const { db, cleanup } = openTempKernelDb('leaf-large-views-');
    try {
      const now = 1_797_100_000_000;
      const insActor = db.raw.prepare(
        `INSERT INTO actors (id, kind, name, parent_id, project_id, status, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      insActor.run('root', 'root', 'Root', null, null, 'idle', now);
      insActor.run('proj-1', 'worker', 'Proj1', 'root', 'proj-1', 'idle', now);
      insActor.run('w-closed', 'worker', 'ClosedWorker', 'proj-1', 'proj-1', 'closed', now);
      insActor.run('w-killed', 'worker', 'KilledWorker', 'proj-1', 'proj-1', 'killed', now);
      insActor.run('w-exited', 'worker', 'ExitedWorker', 'proj-1', 'proj-1', 'exited', now);
      insActor.run('w-live', 'worker', 'LiveWorker', 'proj-1', 'proj-1', 'running', now);

      const insView = db.raw.prepare(
        `INSERT INTO view_entries (actor_id, entry_id, entry_kind, position, active, token_count, created_at, updated_at)
         VALUES (?, ?, 'assistant', 1, 1, ?, ?, ?)`,
      );
      insView.run('w-closed', 've-closed', 199_000, now - 1000, now - 1000);
      insView.run('w-killed', 've-killed', 194_000, now - 1000, now - 1000);
      insView.run('w-exited', 've-exited', 180_000, now - 1000, now - 1000);
      insView.run('w-live', 've-live', 150_000, now - 1000, now - 1000);

      const globalDigest = evaluateDreamFrictionDigest(db.raw, { actorId: 'root', actorKind: 'root' }, now);
      assert.deepEqual(
        globalDigest.contextBloat.largeActiveViews.map((v) => v.actorId),
        ['w-live'],
        'global largeActiveViews must exclude closed/killed/exited workers',
      );

      const projDigest = evaluateDreamFrictionDigest(
        db.raw,
        { actorId: 'proj-1', actorKind: 'project', projectId: 'proj-1' },
        now,
      );
      assert.deepEqual(
        projDigest.contextBloat.largeActiveViews.map((v) => v.actorId),
        ['w-live'],
        'subtree largeActiveViews must exclude closed/killed/exited workers',
      );

      const plan = (
        db.raw
          .prepare(
            `EXPLAIN QUERY PLAN
             SELECT v.actor_id, COUNT(*) AS entry_cnt, MAX(v.token_count) AS max_tok, SUM(v.token_count) AS sum_tok
             FROM view_entries v
             CROSS JOIN actors a ON a.id = v.actor_id
             WHERE v.active = 1 AND v.token_count > 100000 AND +v.actor_id != ?
               AND a.status NOT IN ('closed', 'killed', 'exited')
             GROUP BY +v.actor_id ORDER BY max_tok DESC, v.actor_id ASC LIMIT 5`,
          )
          .all('canary') as Array<{ detail: string }>
      )
        .map((r) => r.detail)
        .join(' | ');
      assert.ok(
        plan.includes('idx_view_entries_active_entry'),
        `global largeActiveViews join query must use idx_view_entries_active_entry, got: ${plan}`,
      );
    } finally {
      cleanup();
    }
  });

  it('supports probeGateway/probeExecd=false without double-probing, computes scoped redacted selfAudit, and renders ctx status --diag lines', async () => {
    const dir = makeTmpDir('leaf-self-audit-diag-');
    const dbPath = path.join(dir, 'state.db');
    const kernelSock = path.join(dir, 'kernel.sock');
    const execdSock = path.join(dir, 'execd.sock');
    const gwToken = 'audit-gw-tok';
    const execdToken = 'audit-execd-tok';

    const gw = await startMockGatewayServer({ expectedToken: gwToken, pid: 8888 });
    const execd = await startMockExecdServer(execdSock, { authToken: execdToken, pid: 9090 });
    const db = openKernelDb(dbPath);
    const kernel = new KernelServer(db, {
      socketPath: kernelSock,
      sandboxMode: 'local',
      execdSockPath: execdSock,
      execdAuthToken: execdToken,
      env: {
        NODE_TEST_CONTEXT: '1',
        LEAF_GATEWAY_BASE_URL: `http://127.0.0.1:${gw.port}`,
        LEAF_GATEWAY_TOKEN: gwToken,
        LEAF_EXECD_SOCK: execdSock,
        LEAF_EXECD_AUTH_TOKEN: execdToken,
      },
    });
    await kernel.start();

    const client = new KernelClient(kernelSock);
    await client.connect();
    try {
      const now = Date.now();
      await client.request({ op: 'actor.upsert', actor: { id: 'agent1', kind: 'root', name: 'Root', status: 'idle' } });
      const insertLegacyProject = db.raw.prepare(
        `INSERT INTO actors (id, kind, name, parent_id, project_id, status, updated_at) VALUES (?, 'worker', ?, 'agent1', ?, 'idle', ?)`,
      );
      insertLegacyProject.run('proj-clean', 'CleanProj', 'proj-clean', now);
      insertLegacyProject.run('proj-dirty', 'DirtyProj', 'proj-dirty', now);
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'w-dead', kind: 'worker', name: 'DeadW', parentId: 'proj-dirty', projectId: 'proj-dirty', status: 'closed' },
      });

      db.raw
        .prepare(
          `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, created_at, updated_at, meta)
           VALUES ('I901', 901, 'Stuck task', '', 'doing', 1, 'w-dead', ?, ?, '{}')`,
        )
        .run(now - 5000, now - 5000);

      db.raw
        .prepare(
          `INSERT INTO view_entries (actor_id, entry_id, entry_kind, position, active, token_count, created_at, updated_at)
           VALUES ('w-dead', 've-dead', 'assistant', 1, 1, 199000, ?, ?)`,
        )
        .run(now - 5000, now - 5000);

      const insMsg = db.raw.prepare(
        `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta)
         VALUES (?, 'proj-clean', 'assistant', 'assistant', 'step', ?, ?)`,
      );
      for (let i = 0; i < 3; i += 1) {
        insMsg.run(
          `m-sql-${i}`,
          now - 10_000 + i * 100,
          JSON.stringify({
            steps: [
              {
                toolName: 'run_command',
                detail: 'ctx sql "SELECT input_tokens FROM messages_meta"',
                status: 'done',
                output: 'Command exited with code 1.\n\nCommand output:\nctx error: no such column: input_tokens Bearer sk-secret-must-redact-9999',
              },
            ],
          }),
        );
      }
      insMsg.run('m-big-meta', now - 1000, JSON.stringify({ pad: 'A'.repeat(40_000) }));

      const hitsBeforeGw = gw.getDiagHits();
      const hitsBeforeExecd = execd.getHits();
      const rootAuditRes = await client.request<SystemDiagnosticsResult>({
        op: 'system.diagnostics',
        actorId: 'agent1',
        probeGateway: false,
        probeExecd: false,
      });
      assert.equal(gw.getDiagHits(), hitsBeforeGw, 'probeGateway=false must perform 0 HTTP fetches');
      assert.equal(execd.getHits(), hitsBeforeExecd, 'probeExecd=false must perform 0 execd UDS calls');
      assert.equal(rootAuditRes.gateway.skipped, true);
      assert.equal(rootAuditRes.execd.skipped, true);
      assert.equal(rootAuditRes.selfAudit.scopeLabel, 'global');
      assert.equal(rootAuditRes.selfAudit.dbHealth.activeViewsGt100k, 0, 'closed worker view must not count');
      assert.equal(rootAuditRes.selfAudit.dbHealth.oversizedMetaRowsGt32k, 1);
      assert.equal(typeof rootAuditRes.selfAudit.dbHealth.walBytes, 'number');
      assert.doesNotMatch(JSON.stringify(rootAuditRes.selfAudit), /sk-secret-must-redact-9999/);

      const rootOwnership = rootAuditRes.selfAudit.invariants.checks.find((c) => c.law === 'ownership_reachability');
      assert.equal(rootOwnership?.status, 'violation');
      assert.equal(rootAuditRes.selfAudit.frictionDigest.ctxSql.totalCalls, 3);
      assert.equal(rootAuditRes.selfAudit.frictionDigest.ctxSql.errorCalls, 3);

      await assert.rejects(
        () =>
          client.request<SystemDiagnosticsResult>({
            op: 'system.diagnostics',
            actorId: 'proj-clean',
            probeGateway: false,
            probeExecd: false,
          }),
        (err: Error & { code?: string }) => err.code === 'FORBIDDEN',
      );

      const gwHitsBeforeCli = gw.getDiagHits();
      const execdHitsBeforeCli = execd.getHits();
      const hostEnv = cleanCtxTestEnv({
        LEAF_KERNEL_SOCK: kernelSock,
        LEAF_STATE_DB: dbPath,
        LEAF_ACTOR_ID: 'agent1',
        LEAF_GATEWAY_URL: `http://127.0.0.1:${gw.port}`,
        LEAF_GATEWAY_TOKEN: gwToken,
        LEAF_EXECD_SOCK: execdSock,
        LEAF_EXECD_AUTH_TOKEN: execdToken,
      });

      const humanRootRes = await runCtxMain(['status', '--diag'], { env: hostEnv, cwd: dir });
      assert.equal(humanRootRes.exitCode, 0, humanRootRes.stderr);
      assert.equal(gw.getDiagHits() - gwHitsBeforeCli, 1, 'gateway probed exactly once (no double probe)');
      assert.equal(execd.getHits() - execdHitsBeforeCli, 1, 'execd probed exactly once (no double probe)');
      assert.match(humanRootRes.stdout, /^invariants: VIOLATION \(ownership_reachability\(/m);
      assert.match(
        humanRootRes.stdout,
        /^friction\(7d\): ctx_errors=3 sql_workarounds=3\(err=3\) tool_failures=0 bloat=meta>32KB=1\b/m,
      );

      const rootJsonRes = await runCtxMain(['status', '--diag', '--json'], { env: hostEnv, cwd: dir });
      assert.equal(rootJsonRes.exitCode, 0, rootJsonRes.stderr);
      const parsed = JSON.parse(rootJsonRes.stdout) as { selfAudit?: SystemDiagnosticsResult['selfAudit'] };
      assert.equal(parsed.selfAudit?.scopeLabel, 'global');
      assert.equal(parsed.selfAudit?.dbHealth.oversizedMetaRowsGt32k, 1);

      const noActorEnv = { ...hostEnv };
      delete noActorEnv.LEAF_ACTOR_ID;
      const noActorRes = await runCtxMain(['status', '--diag', '--json'], { env: noActorEnv, cwd: dir });
      assert.equal(noActorRes.exitCode, 0, noActorRes.stderr);
      const noActorParsed = JSON.parse(noActorRes.stdout) as { ok: boolean; selfAudit?: unknown };
      assert.equal(noActorParsed.ok, true);
      assert.equal(noActorParsed.selfAudit, undefined);
    } finally {
      await client.close();
      await kernel.close();
      db.close();
      await new Promise<void>((r) => gw.server.close(() => r()));
      await new Promise<void>((r) => execd.server.close(() => r()));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('formatSelfAuditLines sanitizes newlines and handles empty/malformed payloads safely', () => {
    assert.deepEqual(formatSelfAuditLines(null), []);
    assert.deepEqual(formatSelfAuditLines('bad'), []);
    const lines = formatSelfAuditLines({
      invariants: {
        checks: [
          { law: 'telemetry_conservation', status: 'ok', count: 0, summary: 'ok' },
          { law: 'ownership_reachability', status: 'violation', count: 2, summary: 'line1\nline2\r\ninjected' },
        ],
      },
      frictionDigest: {
        ctxErrorClusters: [],
        toolErrorClusters: [{ count: 4 }],
        ctxSql: { totalCalls: 7, errorCalls: 2 },
        contextBloat: { highCompacts: [], largeActiveViews: [], oversizedMeta: [] },
      },
      dbHealth: { oversizedMetaRowsGt32k: 0, activeViewsGt100k: 0, walBytes: 4096 },
    });
    assert.equal(lines.length, 2);
    for (const line of lines) {
      assert.equal(/[\r\n]/.test(line), false, `line must be single-line-safe: ${line}`);
    }
    assert.match(lines[0], /^invariants: VIOLATION \(ownership_reachability\(line1 line2 injected\)\)$/);
    assert.match(lines[1], /^friction\(7d\): ctx_errors=0 sql_workarounds=7\(err=2\) tool_failures=4 bloat=none wal=4KB$/);
  });
});

describe('selfAudit B-Tree header-index caching & invariants hardening', () => {
  it('survives malformed JSON rows in checkTelemetryConservation without skipping the law', () => {
    const { db, cleanup } = openTempKernelDb('leaf-audit-malformed-');
    const now = 1_800_000_000_000;
    const hourMs = 3_600_000;
    try {
      const insActor = db.raw.prepare(
        `INSERT INTO actors (id, kind, name, parent_id, project_id, status, updated_at) VALUES (?, ?, ?, ?, ?, 'idle', ?)`,
      );
      insActor.run('root', 'root', 'Root', null, null, now);
      insActor.run('proj-1', 'worker', 'Proj1', 'root', 'proj-1', now);
      insActor.run('w-1', 'worker', 'W1', 'proj-1', 'proj-1', now);

      const insMsg = db.raw.prepare(
        `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      insMsg.run('m-bad-1', 'w-1', 'assistant', 'assistant', 'bad 1', now - hourMs, '{malformed json');
      insMsg.run('m-bad-2', 'w-1', 'assistant', 'delegate', 'bad 2', now - hourMs, '{"usage":{"inputTokens":500');
      insMsg.run('m-bad-3', 'w-1', 'assistant', 'assistant', 'bad 3', now - hourMs, '["array-not-object"]');
      insMsg.run('m-bad-4', 'w-1', 'assistant', 'assistant', 'bad 4', now - hourMs, 'null');
      insMsg.run('m-valid-viol', 'w-1', 'assistant', 'assistant', 'missing ctx', now - hourMs, JSON.stringify({ usage: { inputTokens: 320 } }));

      for (const scope of [
        { actorId: 'root', actorKind: 'root' },
        { actorId: 'proj-1', actorKind: 'project', projectId: 'proj-1' },
      ]) {
        const report = evaluateDreamConservationInvariants(db.raw, scope, now);
        const tel = report.checks.find((c) => c.law === 'telemetry_conservation')!;
        const storm = report.checks.find((c) => c.law === 'restart_failure_storm')!;
        assert.equal(tel.status, 'violation', `telemetry_conservation must not skip on malformed JSON (${scope.actorKind})`);
        assert.equal(tel.count, 1);
        assert.deepEqual(tel.samples, ['w-1(1)']);
        assert.equal(storm.status, 'ok');
      }
    } finally {
      cleanup();
    }
  });

  it('maintains exact SQLite json_extract boolean true===1 and COALESCE edge-type parity', () => {
    const { db, cleanup } = openTempKernelDb('leaf-audit-bool-parity-');
    const now = 1_800_000_000_000;
    try {
      db.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, parent_id, project_id, status, updated_at)
           VALUES ('root', 'root', 'Root', NULL, NULL, 'idle', ?),
                  ('w-bool', 'worker', 'WBool', 'root', NULL, 'idle', ?),
                  ('w-int', 'worker', 'WInt', 'root', NULL, 'idle', ?),
                  ('w-false', 'worker', 'WFalse', 'root', NULL, 'idle', ?),
                  ('w-str', 'worker', 'WStr', 'root', NULL, 'idle', ?),
                  ('w-nonnum', 'worker', 'WNonNum', 'root', NULL, 'idle', ?)`,
        )
        .run(now, now, now, now, now, now);
      const insMsg = db.raw.prepare(
        `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta) VALUES (?, ?, 'assistant', 'assistant', 'x', ?, ?)`,
      );
      insMsg.run('m-b1', 'w-bool', now - 10_000, JSON.stringify({ failed: true, turnRetry: { exhausted: true } }));
      insMsg.run('m-i1', 'w-int', now - 10_000, JSON.stringify({ failed: 1, turnRetry: { exhausted: 1 } }));
      insMsg.run('m-f1', 'w-false', now - 10_000, JSON.stringify({ failed: false }));
      insMsg.run('m-f2', 'w-false', now - 9_000, JSON.stringify({ failed: 0 }));
      insMsg.run('m-s1', 'w-str', now - 10_000, JSON.stringify({ failed: '1' }));
      insMsg.run('m-s2', 'w-str', now - 9_000, JSON.stringify({ failed: 'true' }));
      insMsg.run('m-nn1', 'w-nonnum', now - 10_000, JSON.stringify({ usage: { inputTokens: 200, contextTokens: 'invalid' } }));

      const report = evaluateDreamConservationInvariants(db.raw, { actorId: 'root', actorKind: 'root' }, now);
      const storm = report.checks.find((c) => c.law === 'restart_failure_storm')!;
      assert.equal(storm.status, 'violation');
      assert.equal(storm.count, 2);
      assert.ok(storm.samples.includes('w-bool(failures:1/exhausted)'));
      assert.ok(storm.samples.includes('w-int(failures:1/exhausted)'));
      const tel = report.checks.find((c) => c.law === 'telemetry_conservation')!;
      assert.equal(tel.status, 'violation');
      assert.equal(tel.count, 1);
      assert.deepEqual(tel.samples, ['w-nonnum(1)']);
    } finally {
      cleanup();
    }
  });

  it('detects single role="system" kind="error" row with turnRetry.exhausted=true', () => {
    const { db, cleanup } = openTempKernelDb('leaf-audit-sys-error-');
    const now = 1_800_000_000_000;
    try {
      db.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, parent_id, project_id, status, updated_at)
           VALUES ('root', 'root', 'Root', NULL, NULL, 'idle', ?),
                  ('w1', 'worker', 'W1', 'root', NULL, 'idle', ?)`,
        )
        .run(now, now);
      db.raw
        .prepare(
          `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta)
           VALUES ('m-err-exh', 'w1', 'system', 'error', 'exhausted', ?, ?)`,
        )
        .run(now - 10_000, JSON.stringify({ turnRetry: { attempt: 3, maxAttempts: 3, exhausted: true } }));

      for (let pass = 0; pass < 2; pass += 1) {
        const report = evaluateDreamConservationInvariants(db.raw, { actorId: 'root', actorKind: 'root' }, now);
        const storm = report.checks.find((c) => c.law === 'restart_failure_storm')!;
        assert.equal(storm.status, 'violation', `pass ${pass} must flag system error exhausted row`);
        assert.equal(storm.count, 1);
        assert.deepEqual(storm.samples, ['w1(failures:1/exhausted)']);
      }
    } finally {
      cleanup();
    }
  });

  it('invalidates on same-byte-length UPDATE (small & 10KB end-of-blob), preserves append-only warm hits & immutable CAS cache', async () => {
    const { dir, db, cleanup } = openTempKernelDb('leaf-audit-same-len-');
    const tracesDir = path.join(dir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });
    const now = Date.now();
    try {
      db.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, parent_id, project_id, status, updated_at)
           VALUES ('root', 'root', 'Root', NULL, NULL, 'idle', ?),
                  ('w-small', 'worker', 'WSmall', 'root', NULL, 'idle', ?),
                  ('w-large', 'worker', 'WLarge', 'root', NULL, 'idle', ?)`,
        )
        .run(now, now, now);

      const makeRowMeta = (padLen: number, ctxTok: number, failedVal: number, sqlCalls: number) =>
        JSON.stringify({
          pad: 'Z'.repeat(padLen),
          usage: { inputTokens: 100, contextTokens: ctxTok },
          failed: failedVal,
          stepFriction: {
            v: 1,
            sqlCalls,
            sqlErrors: 0,
            schemaDiscovery: 0,
            burstCount: 0,
            maxBurstLen: 0,
            tables: [],
            ctxErrors: [],
            toolErrors: [],
          },
        });

      const smallBefore = makeRowMeta(10, 9, 0, 1);
      const smallAfter = makeRowMeta(10, 0, 1, 9);
      assert.equal(Buffer.byteLength(smallBefore, 'utf8'), Buffer.byteLength(smallAfter, 'utf8'), 'small fixture must be exact same byte length');

      const largeBefore = makeRowMeta(9_500, 9, 0, 1);
      const largeAfter = makeRowMeta(9_500, 0, 1, 9);
      assert.equal(Buffer.byteLength(largeBefore, 'utf8'), Buffer.byteLength(largeAfter, 'utf8'), '10KB fixture must be exact same byte length');

      const insMsg = db.raw.prepare(
        `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta)
         VALUES (?, ?, 'assistant', 'assistant', 'ok', ?, ?)`,
      );
      insMsg.run('m-small-1', 'w-small', now - 20_000, smallBefore);
      insMsg.run('m-small-2', 'w-small', now - 19_000, smallBefore);
      insMsg.run('m-large-1', 'w-large', now - 18_000, largeBefore);
      insMsg.run('m-large-2', 'w-large', now - 17_000, largeBefore);

      const casSteps = [
        { toolName: 'run_command', detail: 'ctx sql "SELECT 1 FROM inbox"', status: 'done', output: 'ok' },
      ];
      const casBlob = writeTraceBlobAtomic(tracesDir, JSON.stringify(casSteps), now);
      insMsg.run('m-cas', 'w-small', now - 16_000, JSON.stringify({ stepsCasSha256: casBlob.sha256, stepsCount: 1 }));

      const ctx = {
        ...makeDiagCtx(db),
        tracesDir,
      } as unknown as KernelHandlerContext;

      const c0 = await execSystemDiagnostics(ctx, { actorId: 'root', refresh: true, probeGateway: false, probeExecd: false });
      assert.equal(c0.selfAudit.invariants.checks.find((c) => c.law === 'telemetry_conservation')!.count, 0);
      assert.equal(c0.selfAudit.invariants.checks.find((c) => c.law === 'restart_failure_storm')!.count, 0);
      assert.equal(c0.selfAudit.frictionDigest.ctxSql.totalCalls, 5);

      db.raw.prepare(`UPDATE messages_meta SET meta = ? WHERE id IN ('m-small-1', 'm-small-2')`).run(smallAfter);
      db.raw.prepare(`UPDATE messages_meta SET meta = ? WHERE id IN ('m-large-1', 'm-large-2')`).run(largeAfter);

      const c1 = await execSystemDiagnostics(ctx, { actorId: 'root', refresh: true, probeGateway: false, probeExecd: false });
      assert.equal(c1.selfAudit.invariants.checks.find((c) => c.law === 'telemetry_conservation')!.count, 4);
      assert.equal(c1.selfAudit.invariants.checks.find((c) => c.law === 'restart_failure_storm')!.count, 2);
      assert.equal(c1.selfAudit.frictionDigest.ctxSql.totalCalls, 37, '4*9 + 1 (CAS) = 37');

      insMsg.run('m-append-1', 'w-small', now - 5_000, smallAfter);
      const c2 = await execSystemDiagnostics(ctx, { actorId: 'root', refresh: true, probeGateway: false, probeExecd: false });
      assert.equal(c2.selfAudit.invariants.checks.find((c) => c.law === 'telemetry_conservation')!.count, 5);
      assert.equal(c2.selfAudit.frictionDigest.ctxSql.totalCalls, 46, '5*9 + 1 (CAS) = 46');

      fs.unlinkSync(casBlob.blobPath);
      db.raw
        .prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, payload, deliver_at, created_at) VALUES ('root', 'w-small', 'message', '{}', ?, ?)`)
        .run(now - 1_000, now - 1_000);
      const afterInboxWrite = evaluateDreamFrictionDigest(db.raw, { actorId: 'root', actorKind: 'root' }, now, {
        tracesDir,
        maxCasHydrationsPerCall: 0,
      });
      assert.equal(afterInboxWrite.ctxSql.totalCalls, 46, 'immutable CAS cache must survive rowCache invalidation');
    } finally {
      cleanup();
    }
  });

  it('detects INSERT OR REPLACE INTO messages_meta without ghost duplicate headers or stale signals', async () => {
    const { db, cleanup } = openTempKernelDb('leaf-audit-replace-');
    const now = Date.now();
    try {
      db.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, parent_id, project_id, status, updated_at)
           VALUES ('root', 'root', 'Root', NULL, NULL, 'idle', ?),
                  ('w-rep', 'worker', 'WRep', 'root', NULL, 'idle', ?)`,
        )
        .run(now, now);

      const ins = db.raw.prepare(
        `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta)
         VALUES (?, 'w-rep', 'assistant', 'assistant', 'ok', ?, ?)`,
      );
      const cleanMeta = JSON.stringify({ usage: { inputTokens: 100, contextTokens: 1000 } });
      const badMeta = JSON.stringify({
        usage: { inputTokens: 400, contextTokens: 0 },
        failed: true,
        turnRetry: { attempt: 3, maxAttempts: 3, exhausted: true },
        stepFriction: {
          v: 1,
          sqlCalls: 5,
          sqlErrors: 1,
          schemaDiscovery: 0,
          burstCount: 1,
          maxBurstLen: 2,
          tables: ['inbox'],
          ctxErrors: [],
          toolErrors: [],
        },
      });
      ins.run('m1', now - 40_000, cleanMeta);
      ins.run('m2', now - 30_000, cleanMeta);
      ins.run('m3', now - 20_000, cleanMeta);
      ins.run('m4', now - 10_000, badMeta);

      const ctx = makeDiagCtx(db);
      const before = await execSystemDiagnostics(ctx, { actorId: 'root', refresh: true, probeGateway: false, probeExecd: false });
      assert.equal(before.selfAudit.invariants.checks.find((c) => c.law === 'telemetry_conservation')!.count, 1);
      assert.equal(before.selfAudit.invariants.checks.find((c) => c.law === 'restart_failure_storm')!.count, 1);
      assert.equal(before.selfAudit.frictionDigest.ctxSql.totalCalls, 5);
      const hdrsBefore = scanGlobalMessageMetaHeaders(db.raw, 2000)!;
      assert.equal(hdrsBefore.filter((r) => r[1] === 'm4').length, 1);

      db.raw
        .prepare(
          `INSERT OR REPLACE INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta)
           VALUES ('m4', 'w-rep', 'assistant', 'assistant', 'replaced', ?, ?)`,
        )
        .run(now - 5_000, cleanMeta);

      const hdrsAfter = scanGlobalMessageMetaHeaders(db.raw, 2000)!;
      assert.equal(hdrsAfter.length, 4, 'total header count must stay 4 after INSERT OR REPLACE');
      assert.equal(hdrsAfter.filter((r) => r[1] === 'm4').length, 1, 'must not retain ghost duplicate m4 row');

      const invAfter = evaluateDreamConservationInvariants(db.raw, { actorId: 'root', actorKind: 'root' }, now);
      assert.equal(invAfter.checks.find((c) => c.law === 'telemetry_conservation')!.count, 0);
      assert.equal(invAfter.checks.find((c) => c.law === 'restart_failure_storm')!.count, 0);

      const digestAfter = evaluateDreamFrictionDigest(db.raw, { actorId: 'root', actorKind: 'root' }, now);
      assert.equal(digestAfter.ctxSql.totalCalls, 0);
      assert.equal(digestAfter.scannedRows, 4);

      const diagAfter = await execSystemDiagnostics(ctx, { actorId: 'root', refresh: true, probeGateway: false, probeExecd: false });
      assert.equal(diagAfter.selfAudit.invariants.checks.find((c) => c.law === 'telemetry_conservation')!.count, 0);
      assert.equal(diagAfter.selfAudit.invariants.checks.find((c) => c.law === 'restart_failure_storm')!.count, 0);
      assert.equal(diagAfter.selfAudit.frictionDigest.ctxSql.totalCalls, 0);
    } finally {
      cleanup();
    }
  });

  it('invalidates cached classifications on in-place UPDATE of meta, kind, and role', async () => {
    const { db, cleanup } = openTempKernelDb('leaf-audit-in-place-');
    const now = Date.now();
    try {
      db.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, parent_id, project_id, status, updated_at)
           VALUES ('root', 'root', 'Root', NULL, NULL, 'idle', ?),
                  ('w-mut', 'worker', 'WMut', 'root', NULL, 'idle', ?)`,
        )
        .run(now, now);
      const insMsg = db.raw.prepare(
        `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta) VALUES (?, ?, ?, ?, 'm', ?, ?)`,
      );
      insMsg.run('m-mut-1', 'w-mut', 'assistant', 'assistant', now - 5_000, JSON.stringify({ usage: { inputTokens: 100, contextTokens: 1000 } }));
      insMsg.run('m-mut-2', 'w-mut', 'assistant', 'assistant', now - 4_000, JSON.stringify({ usage: { inputTokens: 100, contextTokens: 1000 } }));

      const ctx = makeDiagCtx(db);
      const before = await execSystemDiagnostics(ctx, { actorId: 'root', refresh: true, probeGateway: false, probeExecd: false });
      assert.equal(before.selfAudit.invariants.checks.find((c) => c.law === 'telemetry_conservation')!.count, 0);
      assert.equal(before.selfAudit.invariants.checks.find((c) => c.law === 'restart_failure_storm')!.count, 0);
      assert.equal(before.selfAudit.frictionDigest.ctxSql.totalCalls, 0);
      assert.equal(before.selfAudit.dbHealth.oversizedMetaRowsGt32k, 0);

      const updatedMeta = JSON.stringify({
        usage: { inputTokens: 450, contextTokens: 0 },
        failed: true,
        turnRetry: { attempt: 3, exhausted: true },
        stepFriction: {
          v: 1,
          sqlCalls: 4,
          sqlErrors: 1,
          schemaDiscovery: 1,
          burstCount: 1,
          maxBurstLen: 3,
          tables: ['inbox'],
          ctxErrors: [],
          toolErrors: [],
        },
        pad: 'Z'.repeat(40_000),
      });
      db.raw.prepare(`UPDATE messages_meta SET meta = ? WHERE id = 'm-mut-1'`).run(updatedMeta);

      const afterMetaUpdate = await execSystemDiagnostics(ctx, { actorId: 'root', refresh: true, probeGateway: false, probeExecd: false });
      assert.equal(afterMetaUpdate.selfAudit.invariants.checks.find((c) => c.law === 'telemetry_conservation')!.count, 1);
      assert.equal(afterMetaUpdate.selfAudit.invariants.checks.find((c) => c.law === 'restart_failure_storm')!.count, 1);
      assert.equal(afterMetaUpdate.selfAudit.frictionDigest.ctxSql.totalCalls, 4);
      assert.equal(afterMetaUpdate.selfAudit.dbHealth.oversizedMetaRowsGt32k, 1);

      db.raw.prepare(`UPDATE messages_meta SET kind = 'note' WHERE id = 'm-mut-1'`).run();
      const afterKindUpdate = await execSystemDiagnostics(ctx, { actorId: 'root', refresh: true, probeGateway: false, probeExecd: false });
      assert.equal(afterKindUpdate.selfAudit.invariants.checks.find((c) => c.law === 'telemetry_conservation')!.count, 1);
      assert.equal(afterKindUpdate.selfAudit.invariants.checks.find((c) => c.law === 'restart_failure_storm')!.count, 0);
      assert.equal(afterKindUpdate.selfAudit.frictionDigest.ctxSql.totalCalls, 0);
      assert.equal(afterKindUpdate.selfAudit.dbHealth.oversizedMetaRowsGt32k, 1);

      db.raw.prepare(`UPDATE messages_meta SET role = 'system' WHERE id = 'm-mut-1'`).run();
      const afterRoleUpdate = await execSystemDiagnostics(ctx, { actorId: 'root', refresh: true, probeGateway: false, probeExecd: false });
      assert.equal(afterRoleUpdate.selfAudit.invariants.checks.find((c) => c.law === 'telemetry_conservation')!.count, 0);
    } finally {
      cleanup();
    }
  });

  it('achieves <15ms warm selfAudit.evalLatencyMs on realistic 5,000-row 4-16KB fixture with exact cold-vs-warm parity', async () => {
    const { db, cleanup } = openTempKernelDb('leaf-audit-bench-5k-');
    const now = Date.now();
    try {
      db.raw.exec('BEGIN');
      const insActor = db.raw.prepare(
        `INSERT INTO actors (id, kind, name, parent_id, project_id, status, updated_at) VALUES (?, ?, ?, ?, ?, 'idle', ?)`,
      );
      insActor.run('root', 'root', 'Root', null, null, now);
      for (let i = 0; i < 10; i += 1) {
        insActor.run(`w-${i}`, 'worker', `W${i}`, 'root', 'root', now);
      }

      const insMsg = db.raw.prepare(
        `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta) VALUES (?, ?, ?, ?, 'ok', ?, ?)`,
      );
      const pads = [4_000, 8_000, 12_000, 16_000].map((sz) => 'p'.repeat(sz));
      const cleanMetas = pads.map((pad) =>
        JSON.stringify({
          usage: { inputTokens: 250, contextTokens: 4_000 },
          pad,
          steps: [{ toolName: 'read_file', detail: '{}', status: 'done', output: 'ok' }],
        }),
      );
      const frictionMeta = JSON.stringify({
        usage: { inputTokens: 300, contextTokens: 5_000 },
        pad: pads[1],
        stepFriction: {
          v: 1,
          sqlCalls: 2,
          sqlErrors: 1,
          schemaDiscovery: 0,
          burstCount: 1,
          maxBurstLen: 2,
          tables: ['inbox'],
          ctxErrors: [['ctx sql', 'no such column']],
          toolErrors: [],
        },
      });
      const telAnomalyMeta = JSON.stringify({ usage: { inputTokens: 400, contextTokens: 0 }, pad: pads[2] });
      const stormMeta = JSON.stringify({
        usage: { inputTokens: 200, contextTokens: 2_000 },
        failed: true,
        turnRetry: { attempt: 3, exhausted: true },
        pad: pads[0],
      });
      const oversizedMeta = JSON.stringify({
        usage: { inputTokens: 200, contextTokens: 2_000 },
        pad: 'Q'.repeat(110 * 1024),
      });

      for (let i = 0; i < 5_000; i += 1) {
        const actorId = `w-${i % 10}`;
        const ts = now - (5_000 - i) * 1_000;
        if (i === 4_995 || i === 4_996) {
          insMsg.run(`m-${i}`, actorId, 'assistant', 'assistant', ts, oversizedMeta);
        } else if (i === 4_990) {
          insMsg.run(`m-${i}`, 'w-1', 'assistant', 'assistant', ts, telAnomalyMeta);
        } else if (i === 4_991) {
          insMsg.run(`m-${i}`, 'w-2', 'assistant', 'delegate', ts, stormMeta);
        } else if (i >= 4_980 && i < 4_985) {
          insMsg.run(`m-${i}`, actorId, 'assistant', 'delegate', ts, frictionMeta);
        } else if (i % 20 === 0) {
          insMsg.run(`m-${i}`, actorId, 'user', 'user', ts, JSON.stringify({ pad: pads[0] }));
        } else {
          insMsg.run(`m-${i}`, actorId, 'assistant', i % 3 === 0 ? 'delegate' : 'assistant', ts, cleanMetas[i % cleanMetas.length]);
        }
      }
      db.raw.exec('COMMIT');

      const ctx = makeDiagCtx(db);

      const cold = await execSystemDiagnostics(ctx, {
        actorId: 'root',
        refresh: true,
        probeGateway: false,
        probeExecd: false,
      });
      assert.equal(cold.selfAudit.cached, false);
      assert.equal(cold.selfAudit.frictionDigest.scannedRows, 2_000);
      assert.equal(cold.selfAudit.frictionDigest.ctxSql.totalCalls, 10);
      assert.equal(cold.selfAudit.frictionDigest.contextBloat.oversizedMeta[0]?.rowCount, 1);
      assert.equal(cold.selfAudit.dbHealth.oversizedMetaRowsGt32k, 2);
      assert.equal(cold.selfAudit.invariants.checks.find((c) => c.law === 'telemetry_conservation')!.count, 1);
      assert.equal(cold.selfAudit.invariants.checks.find((c) => c.law === 'restart_failure_storm')!.count, 1);

      const warm = await execSystemDiagnostics(ctx, {
        actorId: 'root',
        refresh: true,
        probeGateway: false,
        probeExecd: false,
      });
      assert.equal(warm.selfAudit.cached, false);
      assert.deepEqual(warm.selfAudit.invariants.checks, cold.selfAudit.invariants.checks);
      assert.deepEqual(warm.selfAudit.frictionDigest.ctxSql, cold.selfAudit.frictionDigest.ctxSql);
      assert.deepEqual(warm.selfAudit.frictionDigest.ctxErrorClusters, cold.selfAudit.frictionDigest.ctxErrorClusters);
      assert.deepEqual(warm.selfAudit.frictionDigest.contextBloat, cold.selfAudit.frictionDigest.contextBloat);
      assert.deepEqual(warm.selfAudit.dbHealth, cold.selfAudit.dbHealth);
      assert.ok(
        warm.selfAudit.evalLatencyMs < 15,
        `expected warm selfAudit.evalLatencyMs < 15ms on 5,000-row 4-16KB fixture, got ${warm.selfAudit.evalLatencyMs}ms`,
      );

      const standaloneDigest = evaluateDreamFrictionDigest(db.raw, { actorId: 'root', actorKind: 'root' }, now);
      assert.deepEqual(standaloneDigest.ctxSql, cold.selfAudit.frictionDigest.ctxSql);
      assert.deepEqual(standaloneDigest.contextBloat, cold.selfAudit.frictionDigest.contextBloat);
    } finally {
      cleanup();
    }
  });
});

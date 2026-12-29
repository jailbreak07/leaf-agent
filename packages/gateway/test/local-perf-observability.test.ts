import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { formatConsoleRumLines } from '../../cli/src/ctx/commands/diag.ts';
import { runLeafDoctor, runLeafDoctorCli } from '../../cli/src/doctor-setup.ts';
import { MAX_SLOW_UX_ENTRIES, SLOW_UX_THRESHOLD_MS } from '../src/routes/telemetry-rum.ts';
import { fetchJson, rawRequest } from './helpers/http.ts';
import { startGatewayStack } from './helpers/stack.ts';
import { makeTmpDir } from './helpers/tmp.ts';

describe('Local-first performance observability: frontend UX timings, /api/diagnostics/perf, managed isolation, and doctor/export', () => {
  it('aggregates UX percentiles & slow ring, enforces owner auth on /api/diagnostics/perf, and surfaces metrics in export/diag/doctor', async () => {
    const ownerPass = 'owner-perf-passphrase';
    const editorToken = 'editor-perf-token';
    const stack = await startGatewayStack({
      prefix: 'leaf-perf-obs-',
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
               VALUES ('I1', 1, 'Perf Issue', 'Body text', 'todo', 2, 'root', NULL, ?, ?, '{}')`,
            )
            .run(now, now);
        });
      },
      kernelOptions: { disableTimers: true },
      gatewayOptions: {
        requireAuth: true,
        authPassphrase: ownerPass,
        editorToken,
        slowRequestThresholdMs: 0,
        slowLog: () => {},
        outbound: { log: () => {} },
      },
    });

    const ownerHeaders = { Authorization: `Bearer ${ownerPass}` };
    const editorHeaders = { Authorization: `Bearer ${editorToken}` };

    try {
      const dvBefore = stack.gateway.store.getDataVersion();

      // 1. Auth boundary on GET /api/diagnostics/perf: 401 unauth, 403 non-owner, 200 owner
      assert.equal((await rawRequest(`${stack.baseUrl}/api/diagnostics/perf`)).status, 401);
      assert.equal((await rawRequest(`${stack.baseUrl}/api/diagnostics/perf`, { headers: editorHeaders })).status, 403);

      // 2. Drive normalized routes & sensitive-looking paths into latency tracker + slow request ring
      assert.equal((await rawRequest(`${stack.baseUrl}/api/bootstrap`, { headers: ownerHeaders })).status, 200);
      assert.equal((await rawRequest(`${stack.baseUrl}/api/issues/I1?token=secret_query_val`, { headers: ownerHeaders })).status, 200);
      assert.equal((await rawRequest(`${stack.baseUrl}/api/search?q=perf`, { headers: ownerHeaders })).status, 200);
      const fileProbeRes = await rawRequest(`${stack.baseUrl}/api/files/%2Fprivate%2Fsecret-path%2Ffile.md`, { headers: ownerHeaders });
      assert.ok(fileProbeRes.status === 400 || fileProbeRes.status === 404);
      assert.equal(
        (await rawRequest(`${stack.baseUrl}/api/nonexistent-secret-probe-999`, { headers: ownerHeaders })).status,
        404,
      );

      // 3. Validate UX telemetry payload allowlists and ingest 70 slow samples to verify bounded 64-entry ring
      const badOp = await rawRequest(`${stack.baseUrl}/api/telemetry/client`, {
        method: 'POST',
        headers: { ...ownerHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ux: [{ op: 'custom.arbitrary', ms: 120 }] }),
      });
      assert.equal(badOp.status, 400);

      const badSize = await rawRequest(`${stack.baseUrl}/api/telemetry/client`, {
        method: 'POST',
        headers: { ...ownerHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ux: [{ op: 'artifact.open', ms: 120, kind: 'html', size: 'huge' }] }),
      });
      assert.equal(badSize.status, 400);

      // Post valid UX samples (artifact.open with kinds & sizes, issue.switch, bootstrap)
      const uxBatch1 = [
        { op: 'artifact.open', ms: 45, kind: 'md', size: 'xs' },
        { op: 'artifact.open', ms: 120, kind: 'html', size: 's' },
        { op: 'artifact.open', ms: 420, kind: 'html', size: 'l' },
        { op: 'artifact.open', ms: 85, kind: 'img', size: 'm' },
        { op: 'artifact.open', ms: 60, kind: 'arbitrary-untrusted-name', size: 'xs' },
        { op: 'issue.switch', ms: 32 },
        { op: 'issue.switch', ms: 350 },
        { op: 'bootstrap', ms: 180, kind: 'cold' },
        { op: 'bootstrap', ms: 520, kind: 'resync' },
      ];
      assert.equal(
        (await rawRequest(`${stack.baseUrl}/api/telemetry/client`, {
          method: 'POST',
          headers: { ...ownerHeaders, 'Content-Type': 'application/json' },
          body: JSON.stringify({ v: 1, ux: uxBatch1 }),
        })).status,
        204,
      );

      // Fill past MAX_SLOW_UX_ENTRIES (64) to verify bounded ring eviction (newest-first)
      const slowBatchA = Array.from({ length: 35 }, (_, i) => ({
        op: 'artifact.open',
        ms: SLOW_UX_THRESHOLD_MS + 10 + i,
        kind: 'html',
        size: 'm',
      }));
      const slowBatchB = Array.from({ length: 35 }, (_, i) => ({
        op: 'artifact.open',
        ms: SLOW_UX_THRESHOLD_MS + 100 + i,
        kind: 'html',
        size: 'xl',
      }));
      for (const ux of [slowBatchA, slowBatchB]) {
        assert.equal(
          (await rawRequest(`${stack.baseUrl}/api/telemetry/client`, {
            method: 'POST',
            headers: { ...ownerHeaders, 'Content-Type': 'application/json' },
            body: JSON.stringify({ v: 1, ux }),
          })).status,
          204,
        );
      }

      // 4. Inspect GET /api/diagnostics/perf
      const perfRes = await fetchJson<Record<string, any>>(`${stack.baseUrl}/api/diagnostics/perf`, { headers: ownerHeaders });
      assert.equal(perfRes.status, 200);
      const perf = perfRes.body;
      assert.equal(perf.ok, true);
      assert.equal(perf.scope, 'local');
      assert.equal(perf.slowThresholdMs, 0);

      // Gateway percentiles & normalized routes
      assert.ok(perf.gateway.global.count >= 4);
      assert.ok(typeof perf.gateway.global.p50 === 'number' && typeof perf.gateway.global.p95 === 'number' && typeof perf.gateway.global.p99 === 'number');
      const gwRoutes = (perf.gateway.routes as Array<{ route: string }>).map((r) => r.route);
      assert.ok(gwRoutes.includes('/api/bootstrap'));
      assert.ok(gwRoutes.includes('/api/issues/:id'));
      assert.ok(gwRoutes.includes('/api/search'));
      assert.ok(gwRoutes.includes('_unknown'));

      // Slow requests are strictly sanitized (no raw paths, no query tokens, no unknown probe path)
      assert.ok(Array.isArray(perf.gateway.slowRequests) && perf.gateway.slowRequests.length >= 3);
      const perfRaw = JSON.stringify(perf);
      assert.equal(perfRaw.includes('secret_query_val'), false);
      assert.equal(perfRaw.includes('secret-path'), false);
      assert.equal(perfRaw.includes('nonexistent-secret-probe'), false);
      assert.equal(perfRaw.includes('arbitrary-untrusted-name'), false);
      for (const sr of perf.gateway.slowRequests as Array<Record<string, unknown>>) {
        assert.equal('path' in sr, false, '/api/diagnostics/perf slowRequests must not expose raw path');
        assert.equal(typeof sr.route, 'string');
        assert.equal(typeof sr.method, 'string');
        assert.equal(typeof sr.totalMs, 'number');
      }

      // Frontend UX percentiles & ring cap
      const ux = perf.frontend.ux;
      assert.equal(ux.artifactOpenMs.count, 75);
      assert.ok(ux.artifactOpenMs.p50 > 0 && ux.artifactOpenMs.p95 >= ux.artifactOpenMs.p50 && ux.artifactOpenMs.p99 >= ux.artifactOpenMs.p95);
      assert.equal(ux.issueSwitchMs.count, 2);
      assert.equal(ux.issueSwitchMs.maxMs, 350);
      assert.equal(ux.bootstrapMs.count, 2);
      assert.equal(ux.bootstrapMs.maxMs, 520);
      const kindKeys = (ux.artifactByKind as Array<{ key: string }>).map((k) => k.key);
      assert.ok(kindKeys.includes('html'));
      assert.ok(kindKeys.includes('md'));
      assert.ok(kindKeys.includes('image'));
      assert.ok(kindKeys.includes('other'));
      assert.equal(ux.recentSlow.length, MAX_SLOW_UX_ENTRIES);
      assert.equal(ux.recentSlow[0].ms, SLOW_UX_THRESHOLD_MS + 134);

      // 5. GET /api/diagnostics/export includes [Performance] section without leaking private paths
      const exportRes = await fetchJson<{ text: string }>(`${stack.baseUrl}/api/diagnostics/export`, { headers: ownerHeaders });
      assert.equal(exportRes.status, 200);
      assert.match(exportRes.body.text, /\[Performance\]/);
      assert.match(exportRes.body.text, /gateway\.global n=\d+ p50=/);
      assert.match(exportRes.body.text, /frontend\.artifact\.open_ms n=75 p50=/);
      assert.match(exportRes.body.text, /frontend\.issue\.switch_ms n=2 p50=/);
      assert.match(exportRes.body.text, /frontend\.bootstrap_ms n=2 p50=/);
      assert.equal(exportRes.body.text.includes('secret-path'), false);

      // 6. ctx status --diag formatter surfaces frontend UX metrics
      const diagRes = await fetchJson<Record<string, any>>(`${stack.baseUrl}/api/diagnostics`, { headers: ownerHeaders });
      assert.equal(diagRes.status, 200);
      const rumLines = formatConsoleRumLines(diagRes.body.consoleRum);
      assert.ok(rumLines.some((line) => line.includes('ux:') && line.includes('artifact.open(') && line.includes('issue.switch(') && line.includes('bootstrap(')));

      // 7. leaf doctor & leaf doctor --bundle attach live perf snapshot when owner token is provided, and skip silently without auth
      const doctorTmp = makeTmpDir('leaf-doctor-perf-');
      try {
        const doctorNoAuth = await runLeafDoctor({
          dataDir: doctorTmp,
          homeDir: doctorTmp,
          gatewayUrl: stack.baseUrl,
          skipLocalModels: true,
          env: { PATH: process.env.PATH ?? '' },
          fetchFn: fetch as any,
        });
        assert.equal(doctorNoAuth.gateway.running, true);
        assert.equal(doctorNoAuth.gateway.perf, undefined);

        const doctorWithAuth = await runLeafDoctor({
          dataDir: doctorTmp,
          homeDir: doctorTmp,
          gatewayUrl: stack.baseUrl,
          skipLocalModels: true,
          env: { PATH: process.env.PATH ?? '', LEAF_OWNER_TOKEN: ownerPass },
          fetchFn: fetch as any,
        });
        assert.equal(doctorWithAuth.gateway.running, true);
        assert.ok(doctorWithAuth.gateway.perf);
        assert.ok(doctorWithAuth.gateway.perf.global.count >= 4);
        assert.equal(doctorWithAuth.gateway.perf.ux?.artifactOpenMs?.count, 75);
        assert.ok(doctorWithAuth.checks.some((c) => c.id === 'gateway_perf' && c.detail.includes('artifact.open')));

        let bundleOut = '';
        const exitCode = await runLeafDoctorCli(['--bundle', '--skip-local-models', '--gateway-url', stack.baseUrl, '--data-dir', doctorTmp, '--home', doctorTmp], {
          env: { PATH: process.env.PATH ?? '', LEAF_OWNER_TOKEN: ownerPass },
          fetchFn: fetch as any,
          stdout: (chunk) => { bundleOut += chunk; },
          stderr: () => {},
        });
        assert.ok(exitCode === 0 || exitCode === 1);
        assert.match(bundleOut, /\[perf\]/);
        assert.match(bundleOut, /"artifactOpenMs"/);
      } finally {
        fs.rmSync(doctorTmp, { recursive: true, force: true });
      }

      // 8. Zero SQLite writes across all telemetry & perf diagnostic reads
      assert.equal(stack.gateway.store.getDataVersion(), dvBefore);
    } finally {
      await stack.cleanup();
    }
  });

  it('enforces managed-runtime host-path isolation on /api/diagnostics/perf and /api/diagnostics', async () => {
    const hostSecretDir = makeTmpDir('leaf-managed-host-');
    const stack = await startGatewayStack({
      prefix: 'leaf-perf-managed-',
      seed: (kdb) => {
        const now = Date.now();
        kdb.inTransaction(() => {
          kdb.raw
            .prepare(
              `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
               VALUES ('root', 'root', 'Master', NULL, NULL, 'idle', 'test/model', ?, 1000, 0, ?)`,
            )
            .run(hostSecretDir, now);
        });
      },
      kernelOptions: { disableTimers: true },
      gatewayOptions: {
        requireAuth: false,
        slowRequestThresholdMs: 0,
        slowLog: () => {},
        outbound: { log: () => {} },
        env: { ...process.env, LEAF_MANAGED_RUNTIME: '1' },
      },
    });

    try {
      const managedFileProbe = await rawRequest(`${stack.baseUrl}/api/files/${encodeURIComponent(path.join(hostSecretDir, 'secret.txt'))}`);
      assert.ok(managedFileProbe.status === 400 || managedFileProbe.status === 404);
      const perfRes = await fetchJson<Record<string, any>>(`${stack.baseUrl}/api/diagnostics/perf`);
      assert.equal(perfRes.status, 200);
      assert.equal(perfRes.body.scope, 'managed');
      const perfJson = JSON.stringify(perfRes.body);
      assert.equal(perfJson.includes(hostSecretDir), false);
      assert.equal(perfJson.includes(stack.dir), false);
      assert.equal(perfJson.includes('socketPath'), false);

      const diagRes = await fetchJson<Record<string, any>>(`${stack.baseUrl}/api/diagnostics`);
      assert.equal(diagRes.status, 200);
      assert.equal(diagRes.body.execd.socketPath, null);
      assert.equal('processes' in diagRes.body.runner, false);
      for (const actor of diagRes.body.actors?.items ?? []) {
        assert.equal(actor.work_dir, null);
      }
      assert.equal(JSON.stringify(diagRes.body).includes(hostSecretDir), false);

      const exportRes = await fetchJson<Record<string, any>>(`${stack.baseUrl}/api/diagnostics/export`);
      assert.equal(exportRes.status, 403);
      assert.equal(exportRes.body.code, 'MANAGED_RUNTIME_FORBIDDEN');
    } finally {
      await stack.cleanup();
      fs.rmSync(hostSecretDir, { recursive: true, force: true });
    }
  });
});

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { checkSystemdUnitDrift, formatDiagnosticsSummary, formatSystemdDriftLines, formatSystemdDriftSummaryLine, PolicyStore } from '../../platform/src/index.ts';
import { BoundaryClient, ReadOnlyLocalStore } from '../../runner/src/index.ts';
import { runCtxMain } from '../src/ctx/index.ts';
import { createGuardedModelProvider, settleRunnerTurnSummary } from '../src/runner-turn-outcome.ts';
import { startCtxKernel } from './helpers/kernel.ts';
import { createTempDirTracker } from './helpers/tmp.ts';

function sha8(content: string): string {
  return crypto.createHash('sha256').update(content, 'utf8').digest('hex').slice(0, 8);
}

function makeFullDiagnosticsPayload(pid = 4321) {
  return {
    ok: true,
    ts: Date.now(),
    gateway: {
      pid,
      uptimeSec: 95,
      startedAt: Date.now() - 95_000,
      memory: { rssBytes: 24 * 1024 * 1024, heapUsedBytes: 10 * 1024 * 1024, heapTotalBytes: 16 * 1024 * 1024 },
      cache: { entries: 5, syncFrameEntries: 2, syncSubscribers: 1, feedSubscribers: 0 },
      slowRequestThresholdMs: 200,
      recentSlowRequests: [],
    },
    kernel: { available: true, latencyMs: 1, metrics: null },
    execd: { configured: false, available: false, socketPath: null },
    runner: {
      activeTurns: 0,
      activeTurnActors: [],
      draining: false,
      quarantinedActors: 0,
      providerCircuitOpen: false,
      providerFailuresInWindow: 0,
      haltedEngines: [],
      nodes: [],
      nodesSummary: null,
      actors: { total: 2, running: 0, idle: 2, exited: 0 },
    },
  };
}

type HealthzMode =
  | 'minimal_200'
  | 'detailed_200'
  | 'degraded_200'
  | 'malformed_json_200'
  | 'html_200'
  | 'empty_200'
  | 'array_200'
  | 'status_503'
  | 'destroy_socket';

async function startMockGateway(config: { diagStatus: number; healthzMode: HealthzMode; expectedToken?: string }) {
  const stats = { diagCalls: 0, healthzCalls: 0, healthzAuthHeaders: [] as Array<string | undefined> };
  const server = http.createServer((req, res) => {
    if (req.url === '/api/diagnostics') {
      stats.diagCalls += 1;
      if (config.diagStatus === 200 || (config.expectedToken && req.headers.authorization === `Bearer ${config.expectedToken}`)) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(makeFullDiagnosticsPayload()));
        return;
      }
      res.writeHead(config.diagStatus, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: config.diagStatus === 403 ? 'forbidden' : 'unauthorized' }));
      return;
    }
    if (req.url === '/healthz') {
      stats.healthzCalls += 1;
      stats.healthzAuthHeaders.push(req.headers.authorization);
      if (config.healthzMode === 'destroy_socket') { req.socket.destroy(); return; }
      const replies: Record<Exclude<HealthzMode, 'destroy_socket'>, [number, string, string]> = {
        status_503: [503, 'application/json', JSON.stringify({ ok: false, status: 'unavailable' })],
        degraded_200: [200, 'application/json', JSON.stringify({ ok: false, status: 'degraded' })],
        malformed_json_200: [200, 'application/json', '{"ok":tr'],
        html_200: [200, 'text/html', '<html><body>Not Leaf Gateway</body></html>'],
        empty_200: [200, 'text/plain', ''],
        array_200: [200, 'application/json', '[1, 2, 3]'],
        detailed_200: [200, 'application/json', JSON.stringify({ ok: true, status: 'ok', pid: 8123, uptimeMs: 65_400, apiKey: 'secret-must-not-appear' })],
        minimal_200: [200, 'application/json', JSON.stringify({ ok: true, status: 'ok' })],
      };
      const [status, ct, body] = replies[config.healthzMode];
      res.writeHead(status, { 'Content-Type': ct });
      res.end(body);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const port = (server.address() as { port: number }).port;
  return { server, url: `http://127.0.0.1:${port}`, stats, close: () => new Promise<void>((r) => server.close(() => r())) };
}

function makeBaseSummary(actorId: string) {
  return {
    actorId,
    sessionId: `s-${actorId}`,
    turnId: `t-${actorId}`,
    stepsCompleted: 1,
    drainedInboxSeqs: [] as number[],
    readTraceBodies: {},
    sealedCalls: 0,
    storeStats: { sqliteReads: 0, casReads: 0, casHits: 0, expiredPlaceholders: 0, ipcReads: 0 as const },
    ipcSent: {},
    committedSeq: 1,
  };
}

describe('ctx diag systemd drift, ctx status context truth, /healthz auth fallback, and runner status_line contracts', () => {
  const tmp = createTempDirTracker('leaf-ctx-diag-status-');
  afterEach(() => tmp.cleanup());

  // ── Systemd unit drift detection ──

  it('reports ok when all installed units match release templates, warns with 8-hex hashes on drift (human/--json/--summary), and falls back cleanly on missing dirs/non-Linux', async () => {
    const dir = tmp.makeDir('leaf-i3521-systemd-');
    const releaseDir = path.join(dir, 'release-systemd');
    const installedDir = path.join(dir, 'installed-systemd');
    fs.mkdirSync(releaseDir, { recursive: true });
    fs.mkdirSync(installedDir, { recursive: true });

    const units: Record<string, string> = {
      'leaf-kernel.service': '[Unit]\nDescription=Leaf Kernel\n[Service]\nGroup=leafcore\nUMask=0077\n',
      'leaf-execd.service': '[Unit]\nDescription=Leaf Execd\n[Service]\nUser=leafexec\n',
      'leaf-gateway.service': '[Unit]\nDescription=Leaf Gateway\n[Service]\nUser=leafgw\n',
      'leaf-runner@.service': '[Unit]\nDescription=Leaf Runner %i\n[Service]\nUser=leafrun\n',
      'leaf-dev.target': '[Unit]\nDescription=Leaf Dev Target\n',
    };
    for (const [name, content] of Object.entries(units)) {
      fs.writeFileSync(path.join(releaseDir, name), content, 'utf8');
      fs.writeFileSync(path.join(installedDir, name), content, 'utf8');
    }
    fs.writeFileSync(path.join(releaseDir, 'leaf.env.example'), 'FOO=1\n', 'utf8');
    fs.writeFileSync(path.join(installedDir, 'unrelated.service'), 'X=1\n', 'utf8');

    const k = await startCtxKernel({ dir });
    try {
      const baseEnv = k.envFor('root', {
        LEAF_CTX_PROXY_SOCK: '',
        LEAF_SYSTEMD_RELEASE_DIR: releaseDir,
        LEAF_SYSTEMD_INSTALLED_DIR: installedDir,
      });

      const okJson = JSON.parse((await runCtxMain(['status', '--diag', '--json'], { env: baseEnv, cwd: dir })).stdout) as Record<string, any>;
      assert.equal(okJson.systemdDrift.status, 'ok');
      assert.equal(okJson.systemdDrift.checked, 5);
      assert.equal(okJson.systemdDrift.matchedCount, 5);
      assert.equal(okJson.systemdDrift.driftedCount, 0);

      const okHuman = await runCtxMain(['status', '--diag'], { env: baseEnv, cwd: dir });
      assert.equal(okHuman.exitCode, 0, okHuman.stderr);
      assert.match(okHuman.stdout, /systemd: OK \(matched=5, checked=5\)/);
      assert.doesNotMatch(okHuman.stdout, /\[WARN\] systemd unit drift/);

      const okSummary = await runCtxMain(['status', '--diag', '--summary'], { env: baseEnv, cwd: dir });
      assert.equal(okSummary.exitCode, 0, okSummary.stderr);
      assert.doesNotMatch(okSummary.stdout, /systemd unit drift/);

      const staleExecd = '[Unit]\nDescription=Leaf Execd\n[Service]\nUser=leafexec\nSupplementaryGroups=stale\n';
      const staleKernel = '[Unit]\nDescription=Leaf Kernel\n[Service]\nGroup=stale\nUMask=0007\n';
      fs.writeFileSync(path.join(installedDir, 'leaf-execd.service'), staleExecd, 'utf8');
      fs.writeFileSync(path.join(installedDir, 'leaf-kernel.service'), staleKernel, 'utf8');

      const expectedExecdRel = sha8(units['leaf-execd.service']!);
      const expectedExecdInst = sha8(staleExecd);
      const expectedKernelRel = sha8(units['leaf-kernel.service']!);
      const expectedKernelInst = sha8(staleKernel);

      const driftHuman = await runCtxMain(['status', '--diag'], { env: baseEnv, cwd: dir });
      assert.equal(driftHuman.exitCode, 0, driftHuman.stderr);
      assert.match(driftHuman.stdout, /systemd: DRIFT DETECTED \(drifted=2, matched=3, checked=5\)/);
      assert.ok(driftHuman.stdout.includes(`[WARN] systemd unit drift: leaf-execd.service (installed=${expectedExecdInst} != release=${expectedExecdRel})`));
      assert.ok(driftHuman.stdout.includes(`[WARN] systemd unit drift: leaf-kernel.service (installed=${expectedKernelInst} != release=${expectedKernelRel})`));

      const driftJson = JSON.parse((await runCtxMain(['status', '--diag', '--json'], { env: baseEnv, cwd: dir })).stdout) as Record<string, any>;
      assert.equal(driftJson.systemdDrift.status, 'drifted');
      assert.equal(driftJson.systemdDrift.driftedCount, 2);
      assert.equal(driftJson.systemdDrift.matchedCount, 3);
      const execdEntry = driftJson.systemdDrift.drifted.find((d: any) => d.unit === 'leaf-execd.service');
      assert.equal(execdEntry.installedShort, expectedExecdInst);
      assert.equal(execdEntry.releaseShort, expectedExecdRel);
      assert.equal(execdEntry.isCore, true);

      const driftSummary = await runCtxMain(['status', '--diag', '--summary'], { env: baseEnv, cwd: dir });
      assert.equal(driftSummary.exitCode, 0, driftSummary.stderr);
      assert.ok(driftSummary.stdout.trim().split('\n').length <= 30);
      assert.match(driftSummary.stdout, /\[WARN\] systemd unit drift \(2\):/);
      assert.match(driftSummary.stdout, /leaf-execd\.service/);

      const missingRes = await runCtxMain(['status', '--diag', '--json'], {
        env: k.envFor('root', { LEAF_CTX_PROXY_SOCK: '', LEAF_SYSTEMD_RELEASE_DIR: path.join(dir, 'does-not-exist-release'), LEAF_SYSTEMD_INSTALLED_DIR: installedDir }),
        cwd: dir,
      });
      assert.equal(missingRes.exitCode, 0, missingRes.stderr);
      const missingJson = JSON.parse(missingRes.stdout) as Record<string, any>;
      assert.equal(missingJson.ok, true);
      assert.equal(missingJson.systemdDrift.status, 'unavailable');
      assert.equal(missingJson.systemdDrift.reason, 'release_dir_missing');

      const darwinReport = checkSystemdUnitDrift({ platform: 'darwin', env: {} });
      assert.equal(darwinReport.status, 'unavailable');
      assert.equal(darwinReport.reason, 'unsupported_platform:darwin');
    } finally {
      await k.close();
    }
  });

  it('fails closed on dangling symlinks (drifted/broken_symlink) and EACCES unreadable dirs/units (unavailable, never ok)', () => {
    const dir = tmp.makeDir('leaf-i3521-systemd-p15-');
    const releaseDir = path.join(dir, 'release');
    const installedDir = path.join(dir, 'installed');
    fs.mkdirSync(releaseDir, { recursive: true });
    fs.mkdirSync(installedDir, { recursive: true });

    const unitPathRel = path.join(releaseDir, 'leaf-execd.service');
    const unitPathInst = path.join(installedDir, 'leaf-execd.service');
    fs.writeFileSync(unitPathRel, '[Unit]\nDescription=Leaf Execd\n', 'utf8');

    fs.symlinkSync(path.join(dir, 'does-not-exist-target.service'), unitPathInst);
    const symlinkReport = checkSystemdUnitDrift({ releaseDir, installedDir, platform: 'linux', env: {} });
    assert.equal(symlinkReport.status, 'drifted');
    assert.equal(symlinkReport.driftedCount, 1);
    assert.equal(symlinkReport.drifted[0]!.state, 'broken_symlink');
    assert.equal(symlinkReport.missingInstalled.length, 0);
    assert.match(formatSystemdDriftLines(symlinkReport).join('\n'), /broken_symlink/);
    assert.match(formatSystemdDriftSummaryLine(symlinkReport) ?? '', /broken_symlink/);
    fs.unlinkSync(unitPathInst);

    const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
    if (!isRoot) {
      fs.writeFileSync(unitPathInst, '[Unit]\nDescription=Leaf Execd\n', 'utf8');
      fs.chmodSync(unitPathInst, 0o000);
      try {
        const fileEacces = checkSystemdUnitDrift({ releaseDir, installedDir, platform: 'linux', env: {} });
        assert.equal(fileEacces.status, 'unavailable');
        assert.match(fileEacces.reason ?? '', /unreadable_units:installed:leaf-execd\.service:EACCES/);
        assert.match(formatSystemdDriftSummaryLine(fileEacces) ?? '', /unavailable/);
      } finally {
        fs.chmodSync(unitPathInst, 0o644);
      }

      fs.chmodSync(installedDir, 0o000);
      try {
        const dirEacces = checkSystemdUnitDrift({ releaseDir, installedDir, platform: 'linux', env: {} });
        assert.equal(dirEacces.status, 'unavailable');
        assert.equal(dirEacces.reason, 'installed_dir_unreadable');
      } finally {
        fs.chmodSync(installedDir, 0o755);
      }

      fs.chmodSync(unitPathRel, 0o000);
      try {
        const relFileEacces = checkSystemdUnitDrift({ releaseDir, installedDir, platform: 'linux', env: {} });
        assert.equal(relFileEacces.status, 'unavailable');
        assert.match(relFileEacces.reason ?? '', /unreadable_units:release:leaf-execd\.service:EACCES/);
      } finally {
        fs.chmodSync(unitPathRel, 0o644);
      }
    }
  });

  // ── Runner turn summary status_line & quarantine sync ──

  it('settleRunnerTurnSummary updates status_line on exhaustion, clears on completion, and extends quarantine backoff', async () => {
    const k = await startCtxKernel({ dir: tmp.makeDir('leaf-i3521-p25-'), serverOptions: { groupCommitMs: 2 } });
    const bClient = new BoundaryClient(k.sockPath);
    await bClient.connect();
    try {
      await bClient.upsertActor({ id: 'root', kind: 'root', name: 'Master', status: 'idle', budgetCents: 10_000 });
      await bClient.upsertActor({ id: 'w1', kind: 'worker', name: 'W1', parentId: 'root', status: 'idle', budgetCents: 10_000 });
      await bClient.request({ op: 'actor.patch', actorId: 'w1', patch: { statusLine: '[turn_failed x2] old failure' } });

      const state = {
        actorCooldownUntil: new Map<string, number>(),
        actorFailures: new Map<string, number>([['w1', 2]]),
        actorErrorStatusVisible: new Set<string>(['w1']),
      };
      await settleRunnerTurnSummary({
        summary: { ...makeBaseSummary('w1'), status: 'failed', reason: 'agy_cli_exit_code:1', retryAttempt: 3, retryMaxAttempts: 3, retryExhausted: true },
        actorId: 'w1', actorName: 'W1', parentId: 'root', client: bClient, store: null as any,
        runnerId: 'r1', pollMs: 100, busySkipCooldownMs: 200, emit: () => {}, signalWakeup: () => {},
        state, flags: { quarantinedDuringTurn: false, circuitBrokenDuringTurn: false, providerCircuitOpenDuringTurn: false },
      });
      assert.match((k.db.raw.prepare(`SELECT status_line FROM actors WHERE id = 'w1'`).get() as { status_line: string | null }).status_line ?? '', /^\[turn_failed_exhausted x3\] agy_cli_exit_code:1$/);

      await settleRunnerTurnSummary({
        summary: { ...makeBaseSummary('w1'), status: 'completed' },
        actorId: 'w1', actorName: 'W1', parentId: 'root', client: bClient, store: null as any,
        runnerId: 'r1', pollMs: 100, busySkipCooldownMs: 200, emit: () => {}, signalWakeup: () => {},
        state, flags: { quarantinedDuringTurn: false, circuitBrokenDuringTurn: false, providerCircuitOpenDuringTurn: false },
      });
      assert.equal((k.db.raw.prepare(`SELECT status_line FROM actors WHERE id = 'w1'`).get() as { status_line: string | null }).status_line, null);

      await bClient.upsertActor({ id: 'w-sync', kind: 'worker', name: 'WSync', parentId: 'root', status: 'idle', budgetCents: 10_000 });
      const syncState = { actorCooldownUntil: new Map<string, number>(), actorFailures: new Map<string, number>(), actorErrorStatusVisible: new Set<string>() };
      const syncFlags = { quarantinedDuringTurn: false, circuitBrokenDuringTurn: false, providerCircuitOpenDuringTurn: false };
      const guarded = createGuardedModelProvider({
        actorId: 'w-sync',
        effectiveProvider: { kind: 'openai', generate: async () => { throw new Error('openai HTTP 503: service_unavailable'); } },
        client: bClient,
        actorFailures: syncState.actorFailures,
        flags: syncFlags,
      })!;
      await assert.rejects(() => guarded.generate({ model: 'openai/gpt-5', sessionId: 's-sync', system: '', messages: [], tools: [] }), /HTTP 503/);
      assert.equal(syncFlags.quarantinedDuringTurn, true);

      await settleRunnerTurnSummary({
        summary: { ...makeBaseSummary('w-sync'), status: 'failed', reason: 'provider_error: openai HTTP 503: service_unavailable', retryAfterMs: 5_000, retryAttempt: 1, retryMaxAttempts: 3, retryExhausted: false },
        actorId: 'w-sync', actorName: 'WSync', parentId: 'root', client: bClient, store: null as any,
        runnerId: 'r1', pollMs: 100, busySkipCooldownMs: 200, emit: () => {}, signalWakeup: () => {},
        state: syncState, flags: syncFlags,
      });

      const acq = await bClient.acquireTurn('w-sync', 'turn-sync-check');
      assert.equal(acq.ok, false);
      assert.ok('retryAfterMs' in acq && (acq.retryAfterMs ?? 0) > 2_500);
    } finally {
      await bClient.close().catch(() => {});
      await k.close();
    }
  });

  it('settleRunnerTurnSummary clears persisted [turn_failed_exhausted x3] across Runner restarts while preserving custom status_line', async () => {
    const k = await startCtxKernel({ dir: tmp.makeDir('leaf-i3567-'), serverOptions: { groupCommitMs: 2 } });
    const bClient = new BoundaryClient(k.sockPath);
    await bClient.connect();
    const store = new ReadOnlyLocalStore({ dbPath: k.dbPath, tracesDir: k.tracesDir });
    try {
      await bClient.upsertActor({ id: 'root', kind: 'root', name: 'Master', status: 'idle', budgetCents: 10_000 });
      await bClient.upsertActor({ id: 'proj-handoff', kind: 'worker', name: 'ProjHandoff', parentId: 'root', status: 'idle', statusLine: '[turn_failed_exhausted x3] delegate_exit_code:1', budgetCents: 10_000 });
      await bClient.upsertActor({ id: 'proj-custom', kind: 'worker', name: 'ProjCustom', parentId: 'root', status: 'idle', statusLine: 'Active sprint: release v3.2', budgetCents: 10_000 });

      assert.equal(store.actors.get('proj-handoff')?.statusLine, '[turn_failed_exhausted x3] delegate_exit_code:1');
      assert.equal(store.actors.get('proj-custom')?.statusLine, 'Active sprint: release v3.2');

      const freshRunnerState = { actorCooldownUntil: new Map<string, number>(), actorFailures: new Map<string, number>(), actorErrorStatusVisible: new Set<string>() };
      const flags = { quarantinedDuringTurn: false, circuitBrokenDuringTurn: false, providerCircuitOpenDuringTurn: false };

      await settleRunnerTurnSummary({
        summary: { ...makeBaseSummary('proj-handoff'), status: 'completed' },
        actorId: 'proj-handoff', actorName: 'ProjHandoff', parentId: 'root', client: bClient, store,
        runnerId: 'runner-2', pollMs: 100, busySkipCooldownMs: 200, emit: () => {}, signalWakeup: () => {},
        state: freshRunnerState, flags,
      });
      assert.equal(store.actors.get('proj-handoff')?.statusLine, null);

      freshRunnerState.actorErrorStatusVisible.add('proj-custom');
      await settleRunnerTurnSummary({
        summary: { ...makeBaseSummary('proj-custom'), status: 'completed' },
        actorId: 'proj-custom', actorName: 'ProjCustom', parentId: 'root', client: bClient, store,
        runnerId: 'runner-2', pollMs: 100, busySkipCooldownMs: 200, emit: () => {}, signalWakeup: () => {},
        state: freshRunnerState, flags,
      });
      assert.equal(store.actors.get('proj-custom')?.statusLine, 'Active sprint: release v3.2');
      assert.equal(freshRunnerState.actorErrorStatusVisible.has('proj-custom'), false);
    } finally {
      store.close();
      await bClient.close();
      await k.close();
    }
  });

  // ── ctx status & ctx show post-compact context watermark truth ──

  it('reports real post-compact contextWindowTokens / compactAtTokens across ctx status and ctx show (not raw 402 view_entries tokens)', async () => {
    const k = await startCtxKernel({
      dir: tmp.makeDir('leaf-i3544-settled-'),
      actors: [{ id: 'agent1', kind: 'root', name: 'Master', status: 'idle', model: 'gemini-4' }],
    });
    const env = k.envFor('agent1');
    try {
      const baseTs = 1_760_000_000_000;
      const insertMsg = k.db.raw.prepare(`INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, trace_id, token_count, cost_cents, created_at, meta) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      const insertView = k.db.raw.prepare(`INSERT INTO view_entries (actor_id, entry_id, entry_kind, position, active, token_count, trace_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);

      insertMsg.run('msg:pre:1', 'agent1', 'turn-pre-1', 'assistant', 'assistant', 'pre-compact heavy turn', null, 320, 0, baseTs + 100, JSON.stringify({ contextTokens: 192_000, usage: { contextTokens: 192_000 } }));
      insertMsg.run('cmp:13', 'agent1', null, 'system', 'compact', 'handoff summary', null, 280, 0, baseTs + 200, JSON.stringify({ compact: true, content: 'handoff summary' }));
      insertMsg.run('msg:post:1', 'agent1', 'turn-post-1', 'assistant', 'assistant', 'post-compact turn 1', null, 82, 0, baseTs + 300, JSON.stringify({ contextTokens: 25_584, usage: { contextTokens: 25_584 } }));
      insertMsg.run('note:post:2', 'agent1', 'turn-post-2', 'assistant', 'note', 'checkpoint note', null, 40, 0, baseTs + 400, JSON.stringify({ content: 'checkpoint note' }));
      insertMsg.run('msg:post:retry', 'agent1', 'turn-post-2', 'assistant', 'turn_interrupted', 'transient retry', null, 0, 0, baseTs + 450, JSON.stringify({ failed: true, aborted: true }));

      insertView.run('agent1', 'cmp:13', 'compact', 1, 1, 280, null, baseTs + 200, baseTs + 200);
      insertView.run('agent1', 'in:post:1', 'user', 2, 1, 40, null, baseTs + 250, baseTs + 250);
      insertView.run('agent1', 'msg:post:1', 'assistant', 3, 1, 82, null, baseTs + 300, baseTs + 300);

      const statusText = await runCtxMain(['status'], { env, cwd: k.dir });
      assert.equal(statusText.exitCode, 0, statusText.stderr);
      assert.match(statusText.stdout, /context: 25,584 \/ 200,000 tokens \(12\.8%, 3 active entries\)/);
      assert.doesNotMatch(statusText.stdout, /402 tokens/);
      assert.doesNotMatch(statusText.stdout, /compacts:/);
      assert.doesNotMatch(statusText.stdout, /dream:/i);

      const statusJson = JSON.parse((await runCtxMain(['status', '--json'], { env, cwd: k.dir })).stdout) as Record<string, unknown>;
      assert.equal(statusJson.activeEntries, 3);
      assert.equal(statusJson.activeTokens, 402);
      assert.equal(statusJson.viewTokens, 402);
      assert.equal(statusJson.compactCount, 1);
      assert.equal(statusJson.completedCompacts, 1);
      assert.equal(statusJson.contextWindowTokens, 25_584);
      assert.equal(statusJson.compactAtTokens, 200_000);
      assert.equal(statusJson.contextUtilizationPct, 12.8);
      assert.equal(statusJson.isFreshPostCompactSession, false);
      assert.equal(statusJson.nextDreamIn, null);
      assert.equal(statusJson.nextDreamInCompacts, null);

      const showText = await runCtxMain(['show', 'agent1'], { env, cwd: k.dir });
      assert.equal(showText.exitCode, 0, showText.stderr);
      assert.match(showText.stdout, /context: 25,584 \/ 200,000 tokens \(12\.8%, 3 active entries\), inbox_pending=0/);
      assert.doesNotMatch(showText.stdout, /\(402 tokens\)/);

      const showJson = JSON.parse((await runCtxMain(['show', 'agent1', '--json'], { env, cwd: k.dir })).stdout) as Record<string, unknown>;
      assert.equal(showJson.activeEntries, 3);
      assert.equal(showJson.activeTokens, 402);
      assert.equal(showJson.viewTokens, 402);
      assert.equal(showJson.contextWindowTokens, 25_584);
      assert.equal(showJson.compactAtTokens, 200_000);
      assert.equal(showJson.contextUtilizationPct, 12.8);
      assert.equal(showJson.isFreshPostCompactSession, false);
    } finally {
      await k.close();
    }
  });

  it('never leaks pre-compact or mid-turn compactedInTurn=true contextTokens (188,000) into fresh post-compact session, and never labels handoff 402t as total context', async () => {
    const k = await startCtxKernel({
      dir: tmp.makeDir('leaf-i3544-fresh-'),
      actors: [{ id: 'proj-alpha', kind: 'root', name: 'Alpha', projectId: 'proj-alpha', status: 'idle', model: 'gemini-4' }],
    });
    const env = k.envFor('proj-alpha');
    try {
      await k.client.request({
        op: 'note.create',
        note: { id: 'pin-arch-rules', actorId: 'proj-alpha', content: 'R'.repeat(997 * 4), sources: [], systemPin: true, scope: 'project:proj-alpha', topic: 'Architecture', attachToView: false },
      });

      const baseTs = 1_760_100_000_000;
      const insertMsg = k.db.raw.prepare(`INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, trace_id, token_count, cost_cents, created_at, meta) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      const insertView = k.db.raw.prepare(`INSERT INTO view_entries (actor_id, entry_id, entry_kind, position, active, token_count, trace_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);

      insertMsg.run('msg:old:1', 'proj-alpha', 'turn-1', 'assistant', 'assistant', 'pre-compact turn', null, 200, 0, baseTs + 100, JSON.stringify({ contextTokens: 175_000 }));
      insertMsg.run('cmp:midturn', 'proj-alpha', null, 'system', 'compact', 'compact handoff', null, 402, 0, baseTs + 200, JSON.stringify({ compact: true, content: 'H'.repeat(402 * 4) }));
      insertView.run('proj-alpha', 'cmp:midturn', 'compact', 10, 1, 402, null, baseTs + 200, baseTs + 200);
      insertMsg.run('msg:compacting-turn-tail', 'proj-alpha', 'turn-2', 'assistant', 'delegate', 'ran ctx compact and finished turn', null, 150, 0, baseTs + 250, JSON.stringify({ compactedInTurn: true, compactBoundaryId: 'cmp:midturn', contextTokens: 188_000, usage: { contextTokens: 188_000 } }));

      const statusText = await runCtxMain(['status'], { env, cwd: k.dir });
      assert.equal(statusText.exitCode, 0, statusText.stderr);
      assert.match(statusText.stdout, /context: fresh session \(handoff 402t \+ pinned ~997t; live window measured after turn 1, threshold 200,000\)/);
      assert.doesNotMatch(statusText.stdout, /188,000|188000|175,000|175000|402 tokens/);

      const statusJson = JSON.parse((await runCtxMain(['status', '--json'], { env, cwd: k.dir })).stdout) as Record<string, unknown>;
      assert.equal(statusJson.contextWindowTokens, null);
      assert.equal(statusJson.contextUtilizationPct, null);
      assert.equal(statusJson.isFreshPostCompactSession, true);
      assert.equal(statusJson.activeTokens, 402);
      assert.equal(statusJson.viewTokens, 402);

      const showText = await runCtxMain(['show', 'proj-alpha'], { env, cwd: k.dir });
      assert.equal(showText.exitCode, 0, showText.stderr);
      assert.match(showText.stdout, /context: fresh session \(handoff 402t \+ pinned ~997t; live window measured after turn 1, threshold 200,000\), inbox_pending=0/);
      assert.doesNotMatch(showText.stdout, /188,000|188000|175,000|175000/);

      insertMsg.run('msg:fresh-turn-1', 'proj-alpha', 'turn-3', 'assistant', 'delegate', 'first real post-compact turn', null, 90, 0, baseTs + 350, JSON.stringify({ contextTokens: 0, usage: { contextTokens: 24_000 } }));
      insertView.run('proj-alpha', 'msg:fresh-turn-1', 'assistant', 11, 1, 90, null, baseTs + 350, baseTs + 350);

      const settledStatus = await runCtxMain(['status'], { env, cwd: k.dir });
      assert.equal(settledStatus.exitCode, 0, settledStatus.stderr);
      assert.match(settledStatus.stdout, /context: 24,000 \/ 200,000 tokens \(12\.0%, 2 active entries\)/);
    } finally {
      await k.close();
    }
  });

  it('eliminates cumulative compacts noise for all actors, omits dream line for workers, and honors runtime compactAtTokens precedence', async () => {
    const k = await startCtxKernel({
      dir: tmp.makeDir('leaf-i3544-dream-policy-'),
      actors: [
        { id: 'root', kind: 'root', name: 'Root', status: 'idle', model: 'gemini-4' },
        { id: 'worker-42', kind: 'worker', name: 'Worker42', parentId: 'root', status: 'running', model: 'gemini-4' },
      ],
    });
    try {
      const baseTs = 1_760_200_000_000;
      const insertMsg = k.db.raw.prepare(`INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, trace_id, token_count, cost_cents, created_at, meta) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      for (let i = 1; i <= 13; i += 1) insertMsg.run(`cmp:${i}`, 'root', null, 'system', 'compact', `c${i}`, null, 100, 0, baseTs + i, '{}');
      insertMsg.run('msg:root:after13', 'root', 't-root', 'assistant', 'assistant', 'settled', null, 50, 0, baseTs + 100, JSON.stringify({ contextTokens: 32_000 }));
      for (let i = 1; i <= 3; i += 1) insertMsg.run(`wcmp:${i}`, 'worker-42', null, 'system', 'compact', `wc${i}`, null, 80, 0, baseTs + i, '{}');

      const rootEnv = k.envFor('root', { LEAF_COMPACT_AT_TOKENS: '160000' });
      const rootOut1 = await runCtxMain(['status'], { env: rootEnv, cwd: k.dir });
      assert.equal(rootOut1.exitCode, 0, rootOut1.stderr);
      assert.match(rootOut1.stdout, /context: 32,000 \/ 160,000 tokens \(20\.0%, 0 active entries\)/);
      assert.doesNotMatch(rootOut1.stdout, /^dream:/im);
      assert.doesNotMatch(rootOut1.stdout, /compacts:\s*\d+\s*completed|13 completed/i);

      insertMsg.run('cmp:14', 'root', null, 'system', 'compact', 'c14', null, 100, 0, baseTs + 200, '{}');
      fs.writeFileSync(path.join(k.dir, 'settings.json'), JSON.stringify({ compactAtTokens: 150_000 }), 'utf8');
      new PolicyStore({ dbPath: k.dbPath, env: rootEnv }).update({ compactAtTokens: 128_000 }, { actorId: 'root' });

      const rootOut2 = await runCtxMain(['status'], { env: rootEnv, cwd: k.dir });
      assert.equal(rootOut2.exitCode, 0, rootOut2.stderr);
      assert.match(rootOut2.stdout, /threshold 128,000\)/);
      assert.doesNotMatch(rootOut2.stdout, /^dream:/im);
      assert.doesNotMatch(rootOut2.stdout, /compacts:/);

      const workerEnv = k.envFor('worker-42');
      const workerText = await runCtxMain(['status'], { env: workerEnv, cwd: k.dir });
      assert.equal(workerText.exitCode, 0, workerText.stderr);
      assert.doesNotMatch(workerText.stdout, /compacts:|dream:/);
      assert.match(workerText.stdout, /threshold 128,000\)/);

      const workerJson = JSON.parse((await runCtxMain(['status', '--json'], { env: workerEnv, cwd: k.dir })).stdout) as Record<string, unknown>;
      assert.equal(workerJson.compactCount, 3);
      assert.equal(workerJson.completedCompacts, 3);
      assert.equal(workerJson.nextDreamIn, null);
      assert.equal(workerJson.nextDreamInCompacts, null);
      assert.equal(workerJson.compactAtTokens, 128_000);
      assert.equal(workerJson.isFreshPostCompactSession, true);
    } finally {
      await k.close();
    }
  });

  // ── Worker ctx status --diag /healthz auth fallback ──

  async function startDiagKernel(prefix: string, extraServerOpts?: Record<string, unknown>) {
    return startCtxKernel({
      dir: tmp.makeDir(prefix),
      serverOptions: { sandboxMode: 'local', ...extraServerOpts },
      actors: [
        { id: 'agent1', kind: 'root', name: 'Root' },
        { id: 'worker-audit', kind: 'worker', name: 'AuditWorker', parentId: 'agent1' },
      ],
    });
  }

  it('reports gateway OK via /healthz (never UNAVAILABLE) in human, --json, and --summary when /api/diagnostics returns 401/403 and /healthz returns 200', async () => {
    const k = await startDiagKernel('i3731-401-200-');
    const gwMinimal401 = await startMockGateway({ diagStatus: 401, healthzMode: 'minimal_200' });
    const gwDetailed403 = await startMockGateway({ diagStatus: 403, healthzMode: 'detailed_200' });
    try {
      const env401 = k.envFor('worker-audit', { LEAF_GATEWAY_URL: gwMinimal401.url });
      const human401 = await runCtxMain(['status', '--diag'], { env: env401, cwd: k.dir });
      assert.equal(human401.exitCode, 0, human401.stderr);
      assert.match(human401.stdout, /^gateway: OK \(healthz 200; detailed diagnostics require coordinator auth\) \(\d+(?:\.\d+)?ms\) \[http:\/\/127\.0\.0\.1:\d+\/healthz\]$/m);
      assert.doesNotMatch(human401.stdout, /^gateway: UNAVAILABLE/m);

      const json401 = JSON.parse((await runCtxMain(['status', '--diag', '--json'], { env: env401, cwd: k.dir })).stdout);
      assert.equal(json401.ok, true);
      assert.equal(json401.gateway.available, true);
      assert.equal(json401.gateway.status, 200);
      assert.equal(json401.gateway.fallback, 'healthz');
      assert.equal(json401.gateway.diagnosticsAuthRequired, true);
      assert.equal(json401.gateway.diagnosticsStatus, 401);
      assert.equal(json401.gateway.url, `${gwMinimal401.url}/healthz`);
      assert.equal(json401.gateway.data, undefined);
      assert.deepEqual(json401.gateway.health, { ok: true, status: 'ok' });
      assert.equal(json401.selfAudit, undefined);
      assert.equal(gwMinimal401.stats.healthzAuthHeaders.every((h) => h === undefined), true);

      const summary401 = await runCtxMain(['status', '--diag', '--summary'], { env: env401, cwd: k.dir });
      assert.equal(summary401.exitCode, 0, summary401.stderr);
      assert.match(summary401.stdout, /^gateway \/api\/\*: auth required \(healthz 200; detailed diagnostics require coordinator auth\)$/m);

      const env403 = k.envFor('worker-audit', { LEAF_GATEWAY_URL: gwDetailed403.url });
      const human403 = await runCtxMain(['status', '--diag'], { env: env403, cwd: k.dir });
      assert.equal(human403.exitCode, 0, human403.stderr);
      assert.match(human403.stdout, /^gateway: OK \(healthz 200; detailed diagnostics require coordinator auth\) \(\d+(?:\.\d+)?ms\) pid=8123 up=65s \[http:\/\/127\.0\.0\.1:\d+\/healthz\]$/m);
      assert.doesNotMatch(human403.stdout, /secret-must-not-appear/);

      const json403 = JSON.parse((await runCtxMain(['status', '--diag', '--json'], { env: env403, cwd: k.dir })).stdout);
      assert.equal(json403.gateway.available, true);
      assert.equal(json403.gateway.diagnosticsAuthRequired, true);
      assert.equal(json403.gateway.diagnosticsStatus, 403);
      assert.deepEqual(json403.gateway.health, { ok: true, status: 'ok', pid: 8123, uptimeMs: 65_400 });
      assert.equal('apiKey' in (json403.gateway.health ?? {}), false);
    } finally {
      await gwMinimal401.close();
      await gwDetailed403.close();
      await k.close();
    }
  });

  it('still reports gateway UNAVAILABLE when /api/diagnostics returns 401 and /healthz returns 503 or is unreachable', async () => {
    const k = await startDiagKernel('i3731-401-unavail-');
    const gw503 = await startMockGateway({ diagStatus: 401, healthzMode: 'status_503' });
    const gwDrop = await startMockGateway({ diagStatus: 401, healthzMode: 'destroy_socket' });
    try {
      const env503 = k.envFor('worker-audit', { LEAF_GATEWAY_URL: gw503.url });
      assert.match((await runCtxMain(['status', '--diag'], { env: env503, cwd: k.dir })).stdout, /^gateway: UNAVAILABLE \(HTTP 401 \(healthz fallback: HTTP 503\)\)/m);
      const json503 = JSON.parse((await runCtxMain(['status', '--diag', '--json'], { env: env503, cwd: k.dir })).stdout);
      assert.equal(json503.gateway.available, false);
      assert.equal(json503.gateway.status, 401);
      assert.equal(json503.gateway.diagnosticsAuthRequired, undefined);
      assert.match(json503.gateway.error ?? '', /HTTP 401 .*healthz fallback: HTTP 503/);

      const envDrop = k.envFor('worker-audit', { LEAF_GATEWAY_URL: gwDrop.url });
      assert.match((await runCtxMain(['status', '--diag'], { env: envDrop, cwd: k.dir })).stdout, /^gateway: UNAVAILABLE \(HTTP 401 \(healthz fallback failed:/m);
      const jsonDrop = JSON.parse((await runCtxMain(['status', '--diag', '--json'], { env: envDrop, cwd: k.dir })).stdout);
      assert.equal(jsonDrop.gateway.available, false);
      assert.equal(jsonDrop.gateway.status, 401);
      assert.equal(jsonDrop.gateway.diagnosticsAuthRequired, undefined);
      assert.match(jsonDrop.gateway.error ?? '', /HTTP 401 \(healthz fallback failed:/);
    } finally {
      await gw503.close();
      await gwDrop.close();
      await k.close();
    }
  });

  it('preserves existing full diagnostics behavior unchanged when /api/diagnostics returns 200', async () => {
    const k = await startDiagKernel('i3731-200-');
    const gw200 = await startMockGateway({ diagStatus: 200, healthzMode: 'minimal_200' });
    try {
      const env200 = k.envFor('worker-audit', { LEAF_GATEWAY_URL: gw200.url });
      const human200 = await runCtxMain(['status', '--diag'], { env: env200, cwd: k.dir });
      assert.equal(human200.exitCode, 0, human200.stderr);
      assert.match(human200.stdout, /^gateway: OK \(\d+(?:\.\d+)?ms\) pid=4321 up=95s rss=24\.0MiB heap=10\.0MiB$/m);
      assert.match(human200.stdout, /^  cache: entries=5 syncFrames=2 sse\(sync=1, feed=0\) slowRecent=0$/m);
      assert.doesNotMatch(human200.stdout, /detailed diagnostics require coordinator auth/);

      const json200 = JSON.parse((await runCtxMain(['status', '--diag', '--json'], { env: env200, cwd: k.dir })).stdout);
      assert.equal(json200.gateway.available, true);
      assert.equal(json200.gateway.status, 200);
      assert.equal(json200.gateway.data?.gateway.pid, 4321);
      assert.equal(json200.gateway.fallback, undefined);
      assert.equal(json200.gateway.diagnosticsAuthRequired, undefined);
      assert.equal(gw200.stats.healthzCalls, 0);
    } finally {
      await gw200.close();
      await k.close();
    }
  });

  it('reports DEGRADED (never OK) in human, --summary, and --json when /healthz returns HTTP 200 {ok:false, status:"degraded"}', async () => {
    const gwDegraded = await startMockGateway({ diagStatus: 401, healthzMode: 'degraded_200' });
    const k = await startDiagKernel('i3731-degraded-', { env: { NODE_TEST_CONTEXT: '1', LEAF_GATEWAY_BASE_URL: gwDegraded.url } });
    try {
      for (const actorId of ['worker-audit', 'agent1']) {
        const env = k.envFor(actorId, { LEAF_GATEWAY_URL: gwDegraded.url });
        const human = await runCtxMain(['status', '--diag'], { env, cwd: k.dir });
        assert.equal(human.exitCode, 1, human.stderr);
        assert.match(human.stdout, /^gateway: DEGRADED \(healthz 200 status=degraded; detailed diagnostics require coordinator auth\) \(\d+(?:\.\d+)?ms\) \[http:\/\/127\.0\.0\.1:\d+\/healthz\]$/m);
        assert.doesNotMatch(human.stdout, /^gateway: OK/m);

        const summary = await runCtxMain(['status', '--diag', '--summary'], { env, cwd: k.dir });
        assert.equal(summary.exitCode, 1, summary.stderr);
        assert.match(summary.stdout, /^gateway \/api\/\*: DEGRADED \(healthz 200 status=degraded; detailed diagnostics require coordinator auth\)$/m);
        assert.doesNotMatch(summary.stdout, /^gateway \/api\/\*: auth required/m);

        const jsonRes = await runCtxMain(['status', '--diag', '--json'], { env, cwd: k.dir });
        assert.equal(jsonRes.exitCode, 1, jsonRes.stderr);
        const parsed = JSON.parse(jsonRes.stdout);
        assert.equal(parsed.ok, false);
        assert.equal(parsed.degraded, true);
        assert.equal(parsed.gateway.available, true);
        assert.equal(parsed.gateway.ok, false);
        assert.equal(parsed.gateway.degraded, true);
        if (actorId === 'worker-audit') {
          assert.equal(parsed.gateway.fallback, 'healthz');
          assert.equal(parsed.gateway.diagnosticsAuthRequired, true);
          assert.equal(parsed.gateway.diagnosticsStatus, 401);
          assert.deepEqual(parsed.gateway.health, { ok: false, status: 'degraded' });
        }
      }

      const statusOnlyDegraded = formatDiagnosticsSummary({
        ts: Date.now(),
        kernel: { available: true, socketPath: '/tmp/k.sock', latencyMs: 1, metrics: null, nodes: [] },
        execd: { configured: false, available: false, socketPath: null },
        gateway: { available: true, url: 'http://127.0.0.1:8790/healthz', latencyMs: 2, fallback: 'healthz', health: { ok: true, status: 'starting' } },
      });
      assert.match(statusOnlyDegraded, /^gateway: DEGRADED \(2ms\) via healthz status=starting /m);
      assert.doesNotMatch(statusOnlyDegraded, /^gateway: OK/m);
    } finally {
      await gwDegraded.close();
      await k.close();
    }
  });

  it('marks malformed JSON, HTML, empty body, or JSON array /healthz 200 responses as UNKNOWN / health=unknown (never plain OK)', async () => {
    const k = await startDiagKernel('i3731-nonjson-');
    const modes = ['malformed_json_200', 'html_200', 'empty_200', 'array_200'] as const;
    const servers = await Promise.all(modes.map((healthzMode) => startMockGateway({ diagStatus: 401, healthzMode })));
    try {
      for (let i = 0; i < modes.length; i += 1) {
        const mode = modes[i]!;
        const env = k.envFor('worker-audit', { LEAF_GATEWAY_URL: servers[i]!.url });

        const human = await runCtxMain(['status', '--diag'], { env, cwd: k.dir });
        assert.equal(human.exitCode, 0, `${mode}: ${human.stderr}`);
        assert.match(human.stdout, /^gateway: UNKNOWN \(non-JSON \/healthz 200; detailed diagnostics require coordinator auth\) \(\d+(?:\.\d+)?ms\) health=unknown \[http:\/\/127\.0\.0\.1:\d+\/healthz\]$/m);
        assert.doesNotMatch(human.stdout, /^gateway: OK/m);

        const summary = await runCtxMain(['status', '--diag', '--summary'], { env, cwd: k.dir });
        assert.equal(summary.exitCode, 0, `${mode}: ${summary.stderr}`);
        assert.match(summary.stdout, /^gateway \/api\/\*: UNKNOWN \(non-JSON \/healthz 200; health=unknown; detailed diagnostics require coordinator auth\)$/m);

        const jsonRes = await runCtxMain(['status', '--diag', '--json'], { env, cwd: k.dir });
        assert.equal(jsonRes.exitCode, 0, `${mode}: ${jsonRes.stderr}`);
        const parsed = JSON.parse(jsonRes.stdout);
        assert.equal(parsed.gateway.available, true, mode);
        assert.equal(parsed.gateway.ok, false, mode);
        assert.equal(parsed.gateway.healthState, 'unknown', mode);
        assert.equal(parsed.gateway.health, undefined, mode);
        assert.equal(parsed.gateway.diagnosticsAuthRequired, true, mode);
      }

      const coordUnknown = formatDiagnosticsSummary({
        ts: Date.now(),
        kernel: { available: true, socketPath: '/tmp/k.sock', latencyMs: 1, metrics: null, nodes: [] },
        gateway: { available: true, url: 'http://127.0.0.1:8790/healthz', latencyMs: 1.5, fallback: 'healthz' },
        execd: { configured: false, available: false, socketPath: null },
      });
      assert.match(coordUnknown, /^gateway: UNKNOWN \(1\.5ms\) via healthz health=unknown /m);
      assert.doesNotMatch(coordUnknown, /^gateway: OK/m);
    } finally {
      await Promise.all(servers.map((s) => s.close()));
      await k.close();
    }
  });
});

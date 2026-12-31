import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { openKernelDb } from '../../../../packages/kernel/src/index.ts';
import {
  ALL_PROBES,
  PROBE_RUNNERS,
  parseInspectArgs,
  runConsoleInspection,
  runFastBrowserSmoke,
} from '../../../../scripts/e2e-console-inspect.ts';
import {
  cleanStaleOutputArtifacts,
  ensurePlaywrightBrowsersPath,
  parseVideoFlowArgs,
  runConsoleVideoFlow,
} from '../../../../scripts/e2e-console-video-flow.ts';
import {
  REPO_ROOT,
  isLocalChromiumAvailable,
  loadPlaywright,
} from '../../../../scripts/lib/playwright-resolver.ts';
import { parseVerifyArgs } from '../../../../scripts/verify-dev-release.ts';
import {
  DEFAULT_ECHO_TIMEOUT_MS,
  buildFaultBootstrapPayload,
  buildFaultRuntimePoolsPayload,
} from './probe-l-fault-deadclick.ts';
import {
  assertNotProdResource,
  buildIsolatedInspectEnv,
  cloneStateDbSafely,
  startEphemeralFullStack,
} from './seed.ts';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const INSPECT_SCRIPT = path.resolve(THIS_DIR, '../../../../scripts/e2e-console-inspect.ts');
const VERIFY_SCRIPT = path.resolve(THIS_DIR, '../../../../scripts/verify-dev-release.ts');

function makeReadOnlySource(t: TestContext) {
  const parentTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-b1-ro-'));
  const roDir = path.join(parentTmp, 'ro-source');
  const srcDb = path.join(roDir, 'state.db');
  t.after(() => {
    if (fs.existsSync(roDir)) fs.chmodSync(roDir, 0o755);
    if (fs.existsSync(srcDb)) fs.chmodSync(srcDb, 0o644);
    fs.rmSync(parentTmp, { recursive: true, force: true });
  });

  // Keep the writer's epoch files outside the source directory under observation.
  const seedDb = path.join(parentTmp, 'seed.db');
  const kdb = openKernelDb(seedDb, { env: buildIsolatedInspectEnv({}) });
  try {
    assert.equal(kdb.raw.prepare('PRAGMA journal_mode').get()?.journal_mode, 'wal');
    kdb.raw
      .prepare('INSERT INTO actors (id, kind, name, status, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run('root', 'root', 'RO WAL Root', 'idle', Date.now());
    kdb.raw.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  } finally {
    kdb.close();
  }
  fs.mkdirSync(roDir);
  fs.copyFileSync(seedDb, srcDb);
  fs.chmodSync(srcDb, 0o444);
  fs.chmodSync(roDir, 0o555);
  return { parentTmp, roDir, srcDb };
}

async function assertSigtermCleanup(tmpDir: string, prefix: string, args: string[]) {
  const child = spawn(process.execPath, args, {
    env: { ...buildIsolatedInspectEnv(process.env), TMPDIR: tmpDir, TMP: tmpDir, TEMP: tmpDir },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk) => {
    stderr += chunk;
  });
  const closed = new Promise<number | null>((resolve) => child.once('close', resolve));
  try {
    const deadline = Date.now() + 8_000;
    while (!fs.readdirSync(tmpDir).some((name) => name.startsWith(prefix))) {
      assert.ok(
        child.exitCode === null && child.signalCode === null,
        `Exited before creating ${prefix}* (${child.exitCode ?? child.signalCode}): ${stderr}`,
      );
      assert.ok(Date.now() < deadline, `Timed out waiting for ${prefix}*: ${stderr}`);
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    assert.ok(child.kill('SIGTERM'));
    const watchdog = setTimeout(() => child.kill('SIGKILL'), 8_000);
    const code = await closed;
    clearTimeout(watchdog);
    assert.equal(code, 143, `Expected SIGTERM handler to exit with 143: ${stderr}`);
    assert.deepEqual(fs.readdirSync(tmpDir).filter((name) => name.startsWith(prefix)), []);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await closed;
  }
}

describe('Console E2E inspect & video-flow isolation, CLI contracts, and real headless Chromium smoke', () => {
  it('strips all live LEAF_* env keys, blocks prod paths/ports, and validates inspect/video/verify CLI flags', () => {
    const clean = buildIsolatedInspectEnv(
      {
        PATH: '/usr/bin',
        LEAF_KERNEL_SOCK: '/run/leaf/kernel.sock',
        LEAF_STATE_DB: '/var/lib/leaf/v4/state.db',
        LEAF_ARBITRARY_SECRET: 'top-secret',
        LEAF_ROOT_TOKEN: 'tok',
      },
      '/tmp/ephemeral-settings.json',
    );
    assert.equal(clean.LEAF_KERNEL_SOCK, undefined);
    assert.equal(clean.LEAF_STATE_DB, undefined);
    assert.equal(clean.LEAF_ARBITRARY_SECRET, undefined);
    assert.equal(clean.LEAF_ROOT_TOKEN, undefined);
    assert.equal(clean.LEAF_SANDBOX_MODE, 'strict');
    assert.equal(clean.LEAF_SETTINGS_PATH, '/tmp/ephemeral-settings.json');

    assert.throws(() => assertNotProdResource({ stateDbPath: '/var/lib/leaf/v4/state.db' }), /production path/i);
    assert.throws(() => assertNotProdResource({ kernelSockPath: '/run/leaf/kernel.sock' }), /production path/i);
    assert.throws(() => assertNotProdResource({ tmpDir: '/etc/leaf/tmp' }), /production path/i);
    assert.throws(() => assertNotProdResource({ baseUrl: 'http://127.0.0.1:8787' }), /production port/i);
    assert.throws(() => assertNotProdResource({ baseUrl: 'http://127.0.0.1:3000' }), /production port/i);
    assert.throws(() => assertNotProdResource({ baseUrl: 'http://10.0.0.5:41234' }), /non-loopback/i);

    assert.deepEqual([...ALL_PROBES], ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J', 'K', 'L']);
    for (const id of ALL_PROBES) assert.equal(typeof PROBE_RUNNERS[id], 'function');
    assert.equal(DEFAULT_ECHO_TIMEOUT_MS, 800);
    assert.deepEqual([...parseInspectArgs(['--probes', 'a, b, l']).probes], ['A', 'B', 'L']);
    assert.equal(parseInspectArgs(['--probes=L', '--inject-fault=dead-click']).injectFault, 'dead-click');
    assert.throws(() => parseInspectArgs(['--probes=M']), /Invalid probe id: M \(expected A\.\.L\)/);
    assert.throws(() => parseVerifyArgs(['--skip-http-smoke', '--ui-e2e']), /Cannot combine --skip-http-smoke with --ui-e2e/);

    const videoArgs = parseVideoFlowArgs(['--viewport', '1280x800', '--dwell-ms', '0', '--json']);
    assert.equal(videoArgs.width, 1280);
    assert.equal(videoArgs.height, 800);
    assert.equal(videoArgs.dwellMs, 0);
    assert.equal(videoArgs.json, true);
    assert.throws(() => parseVideoFlowArgs(['--viewport', '200x200']), /minimum 320x320/);

    const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-video-clean-'));
    try {
      fs.writeFileSync(path.join(tmpOut, '01-overview.png'), 'stale');
      fs.writeFileSync(path.join(tmpOut, 'keep.txt'), 'keep');
      fs.mkdirSync(path.join(tmpOut, '.video-tmp-old'));
      cleanStaleOutputArtifacts(tmpOut);
      assert.deepEqual(fs.readdirSync(tmpOut), ['keep.txt']);

      const envObj: NodeJS.ProcessEnv = {};
      assert.equal(ensurePlaywrightBrowsersPath(envObj, [tmpOut]), tmpOut);
      assert.equal(envObj.PLAYWRIGHT_BROWSERS_PATH, tmpOut);
    } finally {
      fs.rmSync(tmpOut, { recursive: true, force: true });
    }

    const authPatched = buildFaultBootstrapPayload(
      { actors: [{ id: 'agent1', kind: 'root', name: 'Leaf Agent', status: 'idle' }] },
      'auth_required_held',
      12345,
    );
    assert.equal((authPatched.actors as Array<Record<string, unknown>>)[0]?.holdReason, 'auth_required:agy');
    assert.ok(buildFaultRuntimePoolsPayload('auth_required_held').slots.every((s) => s.status === 'halted_fatal'));
    assert.equal(buildFaultRuntimePoolsPayload('cli_not_authorized').slots[0]?.quarantineReason, 'cli_not_authorized');
  });

  it('loadPlaywright never mutates global process.env.PLAYWRIGHT_BROWSERS_PATH', async (t) => {
    const avail = isLocalChromiumAvailable({ repoRoot: REPO_ROOT });
    if (!avail.available) {
      t.skip(`[CAPABILITY_SKIP] Chromium/Playwright unavailable (${avail.reason})`);
      return;
    }
    const hadKey = Object.prototype.hasOwnProperty.call(process.env, 'PLAYWRIGHT_BROWSERS_PATH');
    const prevVal = process.env.PLAYWRIGHT_BROWSERS_PATH;
    delete process.env.PLAYWRIGHT_BROWSERS_PATH;
    try {
      const loaded = await loadPlaywright({
        repoRoot: REPO_ROOT,
        ...(prevVal?.trim() ? { browsersPath: prevVal.trim() } : {}),
      });
      assert.ok(loaded.chromium.executablePath, 'Expected Chromium resolved locally');
      assert.equal(Object.prototype.hasOwnProperty.call(process.env, 'PLAYWRIGHT_BROWSERS_PATH'), false);
    } finally {
      if (hadKey && prevVal !== undefined) process.env.PLAYWRIGHT_BROWSERS_PATH = prevVal;
    }
  });

  it('cloneStateDbSafely preserves rows without creating epoch or SQLite sidecars beside the source', async (t) => {
    const { parentTmp, roDir, srcDb } = makeReadOnlySource(t);
    const dest = path.join(parentTmp, 'clone.db');
    await cloneStateDbSafely(srcDb, dest, parentTmp);
    assert.deepEqual(fs.readdirSync(roDir), ['state.db']);
    const clone = new DatabaseSync(dest, { readOnly: true });
    try {
      assert.equal(clone.prepare('SELECT name FROM actors WHERE id = ?').get('root')?.name, 'RO WAL Root');
    } finally {
      clone.close();
    }
  });

  it('--from-state-db reads a 0444 WAL database in a 0555 directory without creating sidecars', (t) => {
    const avail = isLocalChromiumAvailable({ repoRoot: REPO_ROOT });
    if (!avail.available) {
      t.skip(`[CAPABILITY_SKIP] Chromium/Playwright unavailable (${avail.reason})`);
      return;
    }
    const { roDir, srcDb } = makeReadOnlySource(t);
    const stdout = execFileSync(
      process.execPath,
      [INSPECT_SCRIPT, '--from-state-db', srcDb, '--probes', 'A', '--json'],
      { encoding: 'utf8', env: buildIsolatedInspectEnv(process.env), timeout: 30_000 },
    );
    const report = JSON.parse(stdout) as { passed: boolean; mode: string };
    assert.equal(report.passed, true, stdout);
    assert.equal(report.mode, 'clone');
    assert.deepEqual(fs.readdirSync(roDir), ['state.db']);
  });

  it('SIGTERM mid-run cleanly removes /tmp/leaf-e2e-inspect-* and /tmp/leaf-preflight-* with zero leaked dirs', async (t) => {
    const avail = isLocalChromiumAvailable({ repoRoot: REPO_ROOT });
    if (!avail.available) {
      t.skip(`[CAPABILITY_SKIP] Chromium/Playwright unavailable (${avail.reason})`);
      return;
    }
    const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-b2-'));
    t.after(() => fs.rmSync(fixture, { recursive: true, force: true }));
    await assertSigtermCleanup(fixture, 'leaf-e2e-inspect-', [INSPECT_SCRIPT, '--probes', 'A,B,C,D,E', '--json']);

    const envFile = path.join(fixture, 'empty.env');
    fs.writeFileSync(envFile, '');
    await assertSigtermCleanup(fixture, 'leaf-preflight-', [
      VERIFY_SCRIPT,
      '--release-dir',
      REPO_ROOT,
      '--state-db',
      path.join(fixture, 'state.db'),
      '--allow-fresh-db',
      '--prod-env-file',
      envFile,
      '--no-agy-probe',
      '--ui-e2e',
      '--json',
    ]);
  });

  it('executes real headless Chromium across workbench probes C..K, runFastBrowserSmoke (A+B+L), fault red-detection, and 4-beat video flow', async (t) => {
    const avail = isLocalChromiumAvailable({ repoRoot: REPO_ROOT });
    if (!avail.available) {
      t.skip(`[CAPABILITY_SKIP] Chromium/Playwright unavailable (${avail.reason})`);
      return;
    }

    // 1. Real Chromium workbench probes C..K against seeded ephemeral Kernel + Gateway + apps/console/dist
    const inspectReport = await runConsoleInspection({
      mode: 'seed',
      probes: ['C', 'D', 'E', 'F', 'G', 'H', 'I', 'J', 'K'],
      json: true,
      repoRoot: REPO_ROOT,
    });
    assert.equal(inspectReport.passed, true, JSON.stringify(inspectReport.probes.filter((p) => !p.ok), null, 2));
    assert.equal(inspectReport.probes.length, 9);

    // 2. Real Chromium runFastBrowserSmoke (verify-dev-release contract: Probe A + 2-viewport Probe B + Probe L)
    const stack = await startEphemeralFullStack({ mode: 'seed', repoRoot: REPO_ROOT });
    try {
      const smoke = await runFastBrowserSmoke({ baseUrl: stack.baseUrl, repoRoot: REPO_ROOT });
      assert.equal(smoke.ok, true, smoke.detail);
      assert.deepEqual(smoke.probes.map((p) => p.id), ['A', 'B', 'L']);

      // Fault-injection red-detection check: synthetic console.error in Probe A must turn report red
      const redReport = await runConsoleInspection({
        mode: 'seed',
        existingBaseUrl: stack.baseUrl,
        probes: ['A'],
        injectFault: 'console-error',
        json: true,
        repoRoot: REPO_ROOT,
      });
      assert.equal(redReport.passed, false);
      assert.ok(redReport.probes[0]?.failures.some((f) => f.includes('console.error')));
    } finally {
      await stack.close();
    }

    // 3. Real Chromium 4-beat Console video flow (WebM + 4 keyframe PNGs + flow-report.json)
    const videoOutDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-video-smoke-'));
    try {
      const videoReport = await runConsoleVideoFlow({
        outDir: videoOutDir,
        width: 1440,
        height: 900,
        dwellMs: 0,
        repoRoot: REPO_ROOT,
      });
      assert.equal(videoReport.passed, true);
      assert.equal(videoReport.beats.length, 4);
      assert.ok(videoReport.video.bytes > 0);
      assert.equal(fs.existsSync(videoReport.video.path), true);
      assert.equal(videoReport.screenshots.length, 4);
      for (const shot of videoReport.screenshots) {
        assert.equal(fs.existsSync(shot), true);
      }
    } finally {
      fs.rmSync(videoOutDir, { recursive: true, force: true });
    }
  });
});

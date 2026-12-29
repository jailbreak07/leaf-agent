import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  ALL_PROBES,
  buildCleanEnv,
  createMockOpenAiServer,
  createMockProxyServer,
  createOfflineLoopbackNpmRegistry,
  makeIsolatedProbeWorkspace,
  parseCliArgs,
  runProbeSuite,
} from '../scripts/e2e-oss-and-chaos.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT_PATH = path.join(REPO_ROOT, 'scripts', 'e2e-oss-and-chaos.mjs');

describe('scripts/e2e-oss-and-chaos.mjs — CLI, env isolation, mock servers & suite runner', () => {
  it('parseCliArgs handles defaults, --only, --skip-pack, --output, and rejects invalid input', () => {
    const def = parseCliArgs([]);
    assert.deepEqual(def.selectedProbes, [...ALL_PROBES]);
    assert.equal(def.skipPack, false);
    assert.equal(def.ignoreScripts, false);
    assert.equal(def.help, false);

    const subsetEq = parseCliArgs(['--only=C1,d3,d3,D5', '--skip-pack', '--ignore-scripts', '--out=/tmp/rep.json']);
    assert.deepEqual(subsetEq.selectedProbes, ['c1', 'd3', 'd5']);
    assert.equal(subsetEq.skipPack, true);
    assert.equal(subsetEq.ignoreScripts, true);
    assert.equal(subsetEq.outputPath, '/tmp/rep.json');

    const subsetSp = parseCliArgs(['--only', 'd2,d4', '--verbose']);
    assert.deepEqual(subsetSp.selectedProbes, ['d2', 'd4']);
    assert.equal(subsetSp.verbose, true);

    assert.throws(() => parseCliArgs(['--only=unknown']), /Unknown probe id/);
    assert.throws(() => parseCliArgs(['--only=']), /at least one probe id/);
    assert.throws(() => parseCliArgs(['--only']), /Missing value for --only/);
    assert.throws(() => parseCliArgs(['--bogus-flag']), /Unknown option/);
  });

  it('buildCleanEnv strips all LEAF_*, external API keys, proxies, and isolates HOME/XDG/TMPDIR/proxy dirs', () => {
    const dirtyEnv: NodeJS.ProcessEnv = {
      PATH: '/usr/bin',
      LEAF_DATA_DIR: '/var/lib/leaf',
      LEAF_KERNEL_SOCK: '/tmp/live.sock',
      OPENAI_API_KEY: 'sk-live-openai',
      ANTHROPIC_API_KEY: 'sk-' + 'ant-live',
      GEMINI_API_KEY: 'AI' + 'za-live',
      HTTPS_PROXY: 'http://127.0.0.1:8888',
      NODE_TEST_CONTEXT: 'child-v8',
      CUSTOM_SAFE_KEEP: 'should-be-stripped',
      LANG: 'en_US.UTF-8',
    };
    const cleaned = buildCleanEnv(dirtyEnv, {
      homeDir: '/tmp/iso-home',
      xdgDataHome: '/tmp/iso-xdg-data',
      xdgConfigHome: '/tmp/iso-xdg-cfg',
      tmpDir: '/tmp/iso-tmp',
    });

    assert.equal(cleaned.PATH, '/usr/bin');
    assert.equal(cleaned.LANG, 'en_US.UTF-8');
    assert.equal(cleaned.HOME, '/tmp/iso-home');
    assert.equal(cleaned.XDG_DATA_HOME, '/tmp/iso-xdg-data');
    assert.equal(cleaned.XDG_CONFIG_HOME, '/tmp/iso-xdg-cfg');
    assert.equal(cleaned.TMPDIR, '/tmp/iso-tmp');
    assert.equal(cleaned.TEMP, '/tmp/iso-tmp');
    assert.equal(cleaned.TMP, '/tmp/iso-tmp');
    assert.equal(cleaned.LEAF_WORKER_TMP_ROOT, '/tmp/iso-tmp/w');
    assert.equal(cleaned.LEAF_DELEGATE_HOMES_DIR, '/tmp/iso-tmp/dh');
    assert.equal(cleaned.LEAF_CTX_PROXY_DIR, '/tmp/iso-tmp/p');
    for (const forbidden of [
      'LEAF_DATA_DIR',
      'LEAF_KERNEL_SOCK',
      'OPENAI_API_KEY',
      'ANTHROPIC_API_KEY',
      'GEMINI_API_KEY',
      'HTTPS_PROXY',
      'NODE_TEST_CONTEXT',
      'CUSTOM_SAFE_KEEP',
    ]) {
      assert.equal(forbidden in cleaned, false, `Expected ${forbidden} to be scrubbed`);
    }

    // makeIsolatedProbeWorkspace creates POSIX-safe proxy dir and cleans up cleanly
    const ws = makeIsolatedProbeWorkspace('ut');
    try {
      const env = ws.makeCleanEnv();
      assert.equal(env.TMPDIR, ws.tmpDir);
      assert.equal(env.LEAF_WORKER_TMP_ROOT, ws.workerTmpRoot);
      assert.equal(env.LEAF_DELEGATE_HOMES_DIR, ws.delegateHomesDir);
      assert.equal(env.LEAF_CTX_PROXY_DIR, ws.ctxProxyDir);
      if (process.platform !== 'win32') {
        const maxBytes = process.platform === 'darwin' ? 103 : 107;
        assert.ok(Buffer.byteLength(ws.ctxProxyDir, 'utf8') + 1 + 40 <= maxBytes);
      }
    } finally {
      ws.cleanup();
    }
    assert.equal(fs.existsSync(ws.root), false);
    assert.equal(fs.existsSync(ws.ctxProxyDir), false);
  });

  it('createOfflineLoopbackNpmRegistry serves local runtime dependency packuments and tarballs on 127.0.0.1', async () => {
    const reg = await createOfflineLoopbackNpmRegistry();
    try {
      assert.match(reg.url, /^http:\/\/127\.0\.0\.1:\d+$/);
      assert.ok(reg.packageCount >= 1);
      const packRes = await fetch(`${reg.url}/${encodeURIComponent('@botiverse/oar')}`);
      assert.equal(packRes.status, 200);
      const packument = (await packRes.json()) as {
        name: string;
        versions: Record<string, { dist: { tarball: string; integrity: string } }>;
      };
      assert.equal(packument.name, '@botiverse/oar');
      const firstVer = Object.values(packument.versions)[0];
      assert.ok(firstVer?.dist?.tarball.startsWith(reg.url));
      assert.ok(firstVer?.dist?.integrity.startsWith('sha512-'));
      const tgzRes = await fetch(firstVer.dist.tarball);
      assert.equal(tgzRes.status, 200);
      const tgzBytes = Buffer.from(await tgzRes.arrayBuffer());
      assert.ok(tgzBytes.length > 50);
    } finally {
      await reg.close();
    }
  });

  it('runProbeSuite aggregates pass, skipped, and fail results into schemaVersion 1 report', async () => {
    const okReport = await runProbeSuite(
      { selectedProbes: ['c1', 'c2', 'd2'], skipPack: true },
      {
        c1: async () => ({ assertions: ['a1'], metrics: { ms: 1 } }),
        c2: async (opts: { skipPack?: boolean }) =>
          opts.skipPack ? { skipped: true, reason: 'Skipped via --skip-pack' } : { assertions: [] },
        d2: async () => ({ assertions: ['a2'], metrics: { hits: 1 } }),
      },
    );
    assert.equal(okReport.schemaVersion, 1);
    assert.equal(okReport.suite, 'e2e-oss-and-chaos');
    assert.equal(okReport.ok, true);
    assert.deepEqual(okReport.summary, { total: 3, passed: 2, failed: 0, skipped: 1 });
    assert.equal(okReport.probes[1]?.status, 'skipped');

    const failReport = await runProbeSuite(
      { selectedProbes: ['d2', 'd3'] },
      {
        d2: async () => {
          throw new Error('simulated boom');
        },
        d3: async () => ({ assertions: ['ok'] }),
      },
    );
    assert.equal(failReport.ok, false);
    assert.deepEqual(failReport.summary, { total: 2, passed: 1, failed: 1, skipped: 0 });
    assert.equal(failReport.probes[0]?.status, 'fail');
    assert.match(String(failReport.probes[0]?.error ?? ''), /simulated boom/);
    assert.equal(failReport.probes[1]?.status, 'pass');
  });

  it('createMockOpenAiServer & createMockProxyServer serve deterministic loopback responses', async () => {
    const mockOpenAi = await createMockOpenAiServer({
      validApiKey: 'sk-unit-good',
      replyChunks: ['chunk1-', 'chunk2'],
    });
    const mockProxy = await createMockProxyServer({
      slotId: 'agy-01',
      rateLimitFamilies: ['claude'],
      retryAfterSeconds: 120,
    });
    try {
      const modelsRes = await fetch(`${mockOpenAi.baseUrl}/models`);
      assert.equal(modelsRes.status, 200);

      const badRes = await fetch(`${mockOpenAi.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer sk-wrong' },
        body: JSON.stringify({ model: 'mock-gpt-5', stream: true, messages: [] }),
      });
      assert.equal(badRes.status, 401);

      const goodRes = await fetch(`${mockOpenAi.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer sk-unit-good' },
        body: JSON.stringify({ model: 'mock-gpt-5', stream: true, messages: [] }),
      });
      assert.equal(goodRes.status, 200);
      const sseText = await goodRes.text();
      assert.ok(sseText.includes('chunk1-') && sseText.includes('chunk2') && sseText.includes('[DONE]'));

      const p429 = await fetch(`${mockProxy.url}/probe`, {
        method: 'POST',
        headers: { 'x-leaf-family': 'claude' },
        body: '{}',
      });
      assert.equal(p429.status, 429);
      assert.equal(p429.headers.get('retry-after'), '120');

      const p200 = await fetch(`${mockProxy.url}/probe`, {
        method: 'POST',
        headers: { 'x-leaf-family': 'gemini' },
        body: '{}',
      });
      assert.equal(p200.status, 200);
    } finally {
      await mockOpenAi.close();
      await mockProxy.close();
    }
  });

  it('CLI supports --help, rejects bad flags with exit 2, and writes structured JSON with --only=c1,c2,d5 --skip-pack', () => {
    const helpRes = spawnSync(process.execPath, [SCRIPT_PATH, '--help'], { encoding: 'utf8' });
    assert.equal(helpRes.status, 0);
    assert.match(helpRes.stdout, /--only=c1,c2,d2,d3,d4,d5/);

    const badRes = spawnSync(process.execPath, [SCRIPT_PATH, '--only=invalid'], { encoding: 'utf8' });
    assert.equal(badRes.status, 2);
    assert.match(badRes.stderr, /Unknown probe id/);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-e2e-cli-test-'));
    const outFile = path.join(tmpDir, 'report.json');
    try {
      const skipRes = spawnSync(
        process.execPath,
        [SCRIPT_PATH, '--only=c1,c2,d5', '--skip-pack', '--output', outFile],
        { encoding: 'utf8', env: buildCleanEnv(process.env), timeout: 60_000 },
      );
      assert.equal(skipRes.status, 0, `stderr:\n${skipRes.stderr}`);
      assert.equal(fs.existsSync(outFile), true);
      const outRaw = fs.readFileSync(outFile, 'utf8');
      const parsed = JSON.parse(outRaw);
      assert.equal(parsed.ok, true, outRaw);
      assert.deepEqual(parsed.summary, { total: 3, passed: 2, failed: 0, skipped: 1 });
      assert.deepEqual(
        parsed.probes.map((p: { id: string; status: string }) => `${p.id}:${p.status}`),
        ['c1:pass', 'c2:skipped', 'd5:pass'],
      );
      assert.ok(
        skipRes.stdout.trimEnd().endsWith(outRaw.trimEnd()),
        `Expected CLI stdout to end with written JSON report:\n${skipRes.stdout}`,
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('fast offline probes C1, D2, D3, D4, and D5 pass end-to-end via runProbeSuite', async () => {
    const report = await runProbeSuite({ selectedProbes: ['c1', 'd2', 'd3', 'd4', 'd5'] });
    assert.equal(report.ok, true, JSON.stringify(report, null, 2));
    assert.deepEqual(report.summary, { total: 5, passed: 5, failed: 0, skipped: 0 });
  });

  it('in-process KernelServer & RuntimeRegistry ignore poisoned host LEAF_DATA_DIR/LEAF_POLICY_FILE/LEAF_EXECD_SOCK (zero POLICY_UNSAFE_PATH warnings)', () => {
    const poisonRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-e2e-poison-'));
    const fakeDataDir = path.join(poisonRoot, 'host-data');
    const realTarget = path.join(poisonRoot, 'target-policy.json');
    const symlinkPolicy = path.join(fakeDataDir, 'policy.json');
    fs.mkdirSync(fakeDataDir, { recursive: true });
    fs.writeFileSync(realTarget, JSON.stringify({ broken: true }), 'utf8');
    fs.symlinkSync(realTarget, symlinkPolicy);

    try {
      const poisonedEnv: NodeJS.ProcessEnv = {
        ...buildCleanEnv(process.env),
        LEAF_DATA_DIR: fakeDataDir,
        LEAF_POLICY_FILE: symlinkPolicy,
        LEAF_EXECD_SOCK: path.join(poisonRoot, 'nonexistent-execd.sock'),
      };
      const res = spawnSync(
        process.execPath,
        [SCRIPT_PATH, '--only=d2,d3,d4'],
        { encoding: 'utf8', env: poisonedEnv, timeout: 60_000 },
      );
      assert.equal(res.status, 0, `Unexpected exit ${res.status}\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`);
      assert.equal(
        res.stderr.includes('POLICY_UNSAFE_PATH'),
        false,
        `Must not read poisoned host policy.json (got POLICY_UNSAFE_PATH):\n${res.stderr}`,
      );
      assert.equal(
        res.stderr.includes('policy.reload_warning'),
        false,
        `Must not emit policy.reload_warning from poisoned host env:\n${res.stderr}`,
      );
      assert.equal(
        res.stderr.includes(symlinkPolicy),
        false,
        `Must never reference poisoned LEAF_POLICY_FILE path:\n${res.stderr}`,
      );
      const parsed = JSON.parse(res.stdout);
      assert.equal(parsed.ok, true);
      assert.deepEqual(parsed.summary, { total: 3, passed: 3, failed: 0, skipped: 0 });
    } finally {
      fs.rmSync(poisonRoot, { recursive: true, force: true });
    }
  });
});

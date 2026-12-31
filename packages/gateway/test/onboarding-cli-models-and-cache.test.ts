import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { afterEach, describe, it } from 'node:test';
import {
  DEFAULT_CLI_AUTH_CACHE_TTL_MS,
  lookupBinaryOnPath,
  readCliProbeDiskCache,
  scanCodingClis,
  scanCodingClisAsync,
  writeCliProbeDiskCache,
} from '../../node/src/index.ts';
import {
  DEFAULT_CLI_MODELS_TIMEOUT_MS,
  INSTALLATION_SUB_TIMEOUT_MS,
  MAX_CLI_MODELS_TIMEOUT_MS,
  SLOW_CLI_INSTALLATION_SUB_TIMEOUT_MS,
  SLOW_CLI_MODELS_TIMEOUT_MS,
  clearCliModelsCacheForTests,
  defaultCliOnboardingActionRunner,
  extractSafeAuthUrl,
  getCliOnboardingFallbackCommand,
  probeOarCliModels,
  resolveCliModelsCatalog,
  resolveCliOnboardingActionSpec,
  resolveEffectiveCliModelsTimeoutMs,
  resolveInstallationSubTimeoutMs,
  sanitizeActionOutputLines,
  scanGatewayLocalTools,
  warmCliCatalogs,
  type CliModelsProbeResult,
  type CliOnboardingActionJob,
  type GatewayCliModelsProber,
  type GatewayCliOnboardingActionRunner,
} from '../src/index.ts';
import {
  buildPosixInstallScript,
  resolveNpmGlobalInstallPrefixPlan,
  sanitizeOnboardingActionEnv,
  startCliOnboardingActionJob,
} from '../src/routes/onboarding-cli-actions.ts';
import {
  buildCliModelsProbeEnvOverlay,
  sanitizeCliModelsProbeEnv,
} from '../src/routes/onboarding-cli-models.ts';
import { fetchJson, postJson } from './helpers/http.ts';
import { startGatewayStack, type GatewayStackHandle } from './helpers/stack.ts';
import { createTmpDirTracker } from './helpers/tmp.ts';

const POISONED_SECRETS: Readonly<Record<string, string>> = {
  LEAF_ADMIN_TOKEN: 'admin-tok-secret-i4282',
  LEAF_GATEWAY_TOKEN: 'gw-tok-secret-i4282',
  LEAF_SESSION_SECRET: 'sess-secret-i4282',
  LEAF_AUTH_PASSPHRASE: 'passphrase-secret-i4282',
  LEAF_ROOT_TOKEN_SECRET: 'root-secret-i4282',
  LEAF_EDITOR_TOKEN: 'editor-tok-secret-i4282',
  LEAF_EXECD_AUTH_TOKEN: 'execd-tok-secret-i4282',
  LEAF_FEISHU_APP_SECRET: 'feishu-secret-i4282',
  LEAF_OPENAI_KEYS: 'sk-leaf-openai-i4282',
  LEAF_ANTHROPIC_KEYS: 'sk-ant-' + 'leaf-i' + '4282',
  LEAF_GEMINI_KEYS: 'AI' + 'za-leaf-ambient',
  LEAF_CUSTOM_KEYS: 'custom-leaf-i4282',
  LEAF_PROVIDER_KEYS_FILE: '/var/lib/leaf/provider-keys.json',
  LEAF_DELEGATE_CODEX_ACCOUNTS_JSON: '[{"id":"s1","seedHomeDir":"/tmp/example-workspace/s1"}]',
  LEAF_KERNEL_SOCK: '/tmp/leaf-kernel.sock',
  LEAF_CTX_PROXY_SOCK: '/tmp/leaf-ctx-proxy.sock',
  LEAF_STATE_DB: '/tmp/leaf-state.db',
  LEAF_DATA_DIR: '/tmp/leaf-data',
  LEAF_SCAN_SKIP_SYSTEM_DIRS: '1',
  ANTHROPIC_API_KEY: 'sk-ant-' + 'ambient-i' + '4282',
  OPENAI_API_KEY: 'sk-openai-ambient-i4282',
  CODEX_API_KEY: 'sk-codex-ambient-i4282',
  GEMINI_API_KEY: 'AI' + 'za-ambient',
  GOOGLE_API_KEY: 'AI' + 'za-google-ambient',
  WINDSURF_API_KEY: 'ws-ambient-i4282',
  DEVIN_API_KEY: 'devin-ambient-i4282',
  OPENCODE_API_KEY: 'opencode-ambient-i4282',
  OPENROUTER_API_KEY: 'or-ambient-i4282',
  AWS_ACCESS_KEY_ID: 'AKIA' + 'IOSFODNN7EXAMPLE',
  AWS_SECRET_ACCESS_KEY: 'aws-secret-i4282',
  GITHUB_TOKEN: 'ghp_' + '1234567890abcdef',
  GH_TOKEN: 'gho_' + '1234567890abcdef',
  NPM_TOKEN: 'npm_secret-i4282',
  PI_PLUS_PAGE_TOKEN: 'example-secret-i4282',
  CLAUDECODE: '1',
  CLAUDE_CODE_ENTRYPOINT: 'cli',
  CLAUDE_CODE_MESSAGING_TOKEN: 'claude-msg-secret-i4282',
  CUSTOM_PASSWORD: 'db-password-i4282',
  ARBITRARY_HOST_VAR: 'should-not-leak-i4282',
};

const stacks: GatewayStackHandle[] = [];
const { makeTmpDir, cleanup: cleanupTmpDirs } = createTmpDirTracker('leaf-gw-cli-models-');

afterEach(async () => {
  clearCliModelsCacheForTests();
  while (stacks.length > 0) {
    await stacks.pop()!.cleanup().catch(() => undefined);
  }
  cleanupTmpDirs();
});

function makeHangingProber(): GatewayCliModelsProber {
  return async (req) => {
    await new Promise((resolve) => {
      const t = setTimeout(resolve, 10_000);
      t.unref?.();
      req.signal?.addEventListener('abort', () => {
        clearTimeout(t);
        resolve(undefined);
      });
    });
    return null;
  };
}

function writeExecFile(filePath: string, content: string | Buffer): string {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  if (
    typeof content === 'string' &&
    (content.startsWith(`#!${process.execPath}`) || /^#!\/usr\/bin\/env\s+node\b/.test(content))
  ) {
    const pkgPath = path.join(dir, 'package.json');
    if (!fs.existsSync(pkgPath)) {
      fs.writeFileSync(pkgPath, '{"type":"commonjs"}\n', 'utf8');
    }
  }
  fs.writeFileSync(filePath, content, { mode: 0o755 });
  return filePath;
}

function writeFakeOpencodeBin(
  tmp: string,
  binDir: string,
  opts: { authListOutput: string; dumpLogPath?: string; rejectApiKeys?: boolean },
): string {
  const helperScript = path.join(tmp, 'fake-opencode.cjs');
  const lines: string[] = [];
  if (opts.dumpLogPath) {
    lines.push(
      "const fs = require('node:fs');",
      `fs.appendFileSync(${JSON.stringify(opts.dumpLogPath)}, JSON.stringify({ argv: process.argv.slice(2), env: process.env }) + '\\n', 'utf8');`,
    );
  }
  if (opts.rejectApiKeys) {
    lines.push('if (process.env.CODEX_API_KEY || process.env.OPENAI_API_KEY) process.exit(99);');
  }
  lines.push(
    'const args = process.argv.slice(2);',
    "if (args.includes('--help')) { process.stdout.write('opencode <subcommand>\\nOpenCode command line interface\\n'); process.exit(0); }",
    "if (args.includes('--version')) { process.stdout.write('1.19.0\\n'); process.exit(0); }",
    `if (args[0] === 'auth' && args[1] === 'list') { process.stdout.write(${JSON.stringify(opts.authListOutput + '\n')}); process.exit(0); }`,
    "if (args[0] === 'models') { process.stdout.write('openai/gpt-5\\n{\\n  \"name\": \"GPT-5\",\\n  \"providerID\": \"openai\"\\n}\\n'); process.exit(0); }",
    'process.exit(0);',
  );
  fs.writeFileSync(helperScript, `${lines.join('\n')}\n`, 'utf8');
  return writeExecFile(
    path.join(binDir, 'opencode'),
    `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(helperScript)} "$@"\n`,
  );
}

function assertSubprocessEnvClean(
  records: Array<{ argv: string[]; env: Record<string, string> }>,
  expected: { home: string; httpProxy: string; opencodeConfigDir: string },
  label: string,
): void {
  for (const rec of records) {
    assert.equal(rec.env.HOME, expected.home);
    assert.equal(rec.env.HTTP_PROXY, expected.httpProxy);
    assert.equal(rec.env.OPENCODE_CONFIG_DIR, expected.opencodeConfigDir);
    for (const key of Object.keys(POISONED_SECRETS)) {
      assert.equal(rec.env[key], undefined, `${label} (${rec.argv.join(' ')}) leaked ${key}`);
    }
    for (const leakedKey of Object.keys(rec.env)) {
      assert.ok(!leakedKey.toUpperCase().startsWith('LEAF_'), `${label} (${rec.argv.join(' ')}) leaked LEAF_* key ${leakedKey}`);
    }
  }
}

describe('Gateway Onboarding CLI Models Catalog, TTL/Disk Cache & Timeout Fallback', () => {
  it('enforces method check (405), auth guard, and cliId validation (400)', async () => {
    const tmp = makeTmpDir();
    const stack = await startGatewayStack({ dir: tmp, gatewayOptions: { env: { HOME: tmp } } });
    stacks.push(stack);
    const base = stack.baseUrl;

    assert.equal((await fetch(`${base}/api/onboarding/cli-models`)).status, 405);
    assert.equal((await postJson(`${base}/api/onboarding/cli-models`, { cliId: 'cli-gemini' })).status, 400);
  });

  it('returns a quick tool inventory before environment recovery and defers auth to the model probe', async () => {
    const dir = makeTmpDir();
    const gate = Promise.withResolvers<void>();
    const stack = await startGatewayStack({
      dir,
      gatewayOptions: {
        env: { HOME: dir }, cliEnvironmentReady: gate.promise,
        scanLocalOnboardingTools: async opts => ({
          ok: true, platform: 'linux', scannedAt: new Date().toISOString(),
          scanLatencyMs: opts.skipCliAuthProbe ? 1 : 2, codingClis: [], localModels: [],
        }),
      },
    });
    stacks.push(stack);
    const { baseUrl } = stack;
    const endpoint = baseUrl + '/api/onboarding/local-tools';
    try {
      const quick = await fetch(endpoint + '?quick=1', { signal: AbortSignal.timeout(1500) });
      assert.equal((await quick.json()).scanLatencyMs, 1);
    } finally { gate.resolve(); }
    assert.equal((await (await fetch(endpoint)).json()).scanLatencyMs, 2);
  });

  it('isolates inventory by Gateway and mode, expires successful results and retries failures', async () => {
    let now = Date.now(), scans = 0, failNext = false;
    const start = async () => {
      const dir = makeTmpDir();
      const stack = await startGatewayStack({
        dir,
        gatewayOptions: {
          requireAuth: false, env: { HOME: dir }, now: () => now,
          scanLocalOnboardingTools: async () => {
            const id = ++scans;
            if (failNext) { failNext = false; throw new Error('scan failed'); }
            return {
              ok: true, platform: 'linux', scannedAt: new Date(now).toISOString(), scanLatencyMs: id,
              codingClis: [], localModels: [],
            };
          },
        },
      });
      stacks.push(stack);
      return stack.baseUrl + '/api/onboarding/local-tools';
    };
    const url = await start();
    const scanId = async (endpoint: string) => {
      const res = await fetchJson(endpoint);
      assert.equal(res.status, 200, res.rawText);
      return res.body.scanLatencyMs;
    };
    assert.equal(await scanId(url + '?quick=1'), 1);
    assert.equal(await scanId(url), 2);
    assert.equal(await scanId(url + '?quick=1'), 1);
    assert.equal(await scanId(url), 2);
    assert.equal((await fetch(url, { method: 'POST' })).status, 405);
    assert.equal(await scanId(await start()), 3);
    now += 30_000;
    failNext = true;
    const failed = await fetchJson(url);
    assert.equal(failed.status, 500);
    assert.equal(failed.body.code, 'LOCAL_TOOLS_SCAN_ERROR');
    assert.equal(await scanId(url), 5);
    assert.equal(await scanId(url + '?refresh=1'), 6);
    assert.equal(await scanId(url), 6);
    assert.equal(await scanId(url + '?quick=1'), 7);
  });

  it('concurrent callers share work and a late automatic scan cannot replace a manual rescan', async () => {
    const dir = makeTmpDir(), started = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
    let scans = 0;
    const stack = await startGatewayStack({
      dir,
      gatewayOptions: {
        requireAuth: false, env: { HOME: dir },
        scanLocalOnboardingTools: async () => {
          const id = ++scans;
          if (id === 1) { started.resolve(); await finish.promise; }
          return { ok: true, platform: 'linux', scannedAt: new Date().toISOString(), scanLatencyMs: id, codingClis: [], localModels: [] };
        },
      },
    });
    stacks.push(stack);
    const { baseUrl } = stack;
    const url = baseUrl + '/api/onboarding/local-tools';
    const first = fetchJson(url);
    await started.promise;
    const concurrent = Promise.all(Array.from({ length: 4 }, () => fetchJson(url)));
    try {
      const fresh = await fetchJson(url + '?refresh=1', { signal: AbortSignal.timeout(3000) });
      assert.equal(fresh.body.scanLatencyMs, 2);
    } finally {
      finish.resolve();
    }
    assert.equal((await first).body.scanLatencyMs, 1);
    // Different HTTP connections may reach the route on either side of the refresh.
    for (const res of await concurrent) assert.ok(res.body.scanLatencyMs === 1 || res.body.scanLatencyMs === 2);
    assert.equal((await fetchJson(url)).body.scanLatencyMs, 2);
    assert.equal(scans, 2);
  });

  it('previews real local models before a slow probe and revalidates once without trusting disk login', async () => {
    const dir = makeTmpDir();
    const bin = path.join(dir, 'bin');
    const binaryPath = writeExecFile(path.join(bin, 'codex'), 'native');
    const cachePath = path.join(dir, 'models.json');
    const env = { HOME: dir, PATH: bin, LEAF_CLI_PROBE_CACHE_PATH: cachePath, LEAF_SCAN_SKIP_SYSTEM_DIRS: '1' };
    writeExecFile(path.join(dir, '.codex/config.toml'), 'model = "local-model"');
    let calls = 0;
    let loggedOut = false;
    const probeCliModels: GatewayCliModelsProber = async () => {
      const id = 'live-' + ++calls;
      await new Promise(resolve => setTimeout(resolve, 300));
      return {
        source: 'live', authState: loggedOut ? 'unauthenticated' : 'authenticated',
        models: [{ id, source: 'live' }, { id: 'blocked', source: 'live', disabledReason: 'upgrade' }],
        subscriptionType: 'pro', defaultModel: id, binaryPath,
      };
    };
    const stack = await startGatewayStack({ dir, gatewayOptions: { env, probeCliModels } });
    stacks.push(stack);
    const { baseUrl } = stack;
    const cliId = 'cli-codex';
    const post = async (catalogMode: string, extra = {}) =>
      (await postJson<CliModelsProbeResult>(baseUrl + '/api/onboarding/cli-models', { cliId, catalogMode, ...extra })).body;
    const local = await post('preview');
    assert.equal(local.preview, true);
    assert.equal(local.authState, 'unknown');
    assert.equal(local.source, 'local_config');
    assert.deepEqual(local.models.map(m => m.id), ['local-model']);
    assert.ok(local.latencyMs < 50);
    const first = await post('revalidate');
    assert.equal(first.defaultModel, 'live-1');
    assert.equal((await post('preview')).cacheSource, 'memory');
    clearCliModelsCacheForTests(probeCliModels);
    // Disk cache preserves subscription metadata alongside cachedAt while fresh,
    // and expired previews must never inherit stale account state.
    const key = { cliId, cwd: dir, binaryPath, cachePath, env };
    const snapshot = readCliProbeDiskCache<CliModelsProbeResult>(key).entry!;
    assert.equal(snapshot.data.subscriptionType, 'pro');
    const freshDiskPreview = await post('preview');
    assert.equal(freshDiskPreview.cacheSource, 'disk');
    assert.equal(freshDiskPreview.preview, true);
    assert.equal(freshDiskPreview.authState, 'unknown');
    assert.equal(freshDiskPreview.subscriptionType, 'pro');
    assert.ok(writeCliProbeDiskCache({
      ...key, data: snapshot.data, now: () => Date.now() - DEFAULT_CLI_AUTH_CACHE_TTL_MS - 1,
    }).written);
    const disk = await post('preview');
    assert.equal(disk.cacheSource, 'disk');
    assert.equal(disk.preview, true);
    assert.equal(disk.authState, 'unknown');
    assert.equal(disk.subscriptionType, undefined);
    assert.deepEqual(disk.models.map(m => m.id), ['live-1']);
    assert.ok(disk.latencyMs < 50);
    const [a, b, during] = await Promise.all([post('revalidate'), post('revalidate'), post('preview')]);
    assert.equal(during.defaultModel, 'live-1');
    assert.equal(a.defaultModel, 'live-2');
    assert.equal(b.defaultModel, 'live-2');
    assert.equal(calls, 2);
    assert.equal(readCliProbeDiskCache<CliModelsProbeResult>(key).entry?.data.defaultModel, 'live-2');
    clearCliModelsCacheForTests(probeCliModels);
    writeExecFile(binaryPath, 'native-upgrade');
    assert.equal((await post('preview')).defaultModel, 'local-model');
    loggedOut = true;
    assert.equal((await post('preview', { preflight: true })).authState, 'unauthenticated');
    assert.equal((await post('preview')).authState, 'unauthenticated');
  });

  it('serves live L1 models via RouteContext.probeCliModels, caches for 5 minutes, and bypasses cache on refresh=true', async () => {
    const tmp = makeTmpDir();
    let callCount = 0;
    const prober: GatewayCliModelsProber = async (req) => {
      callCount += 1;
      return {
        ok: true,
        cliId: req.cliId,
        source: 'live',
        authState: 'authenticated',
        defaultModel: 'gpt-5.3-codex',
        models: [
          { id: 'gpt-5.3-codex', label: 'GPT-5.3 Codex', isDefault: true, source: 'live', effortLevels: ['low', 'medium', 'high'] },
          { id: 'gpt-5.2-codex', label: 'GPT-5.2 Codex', source: 'live' },
        ],
        latencyMs: 35,
      };
    };

    const stack = await startGatewayStack({
      dir: tmp,
      gatewayOptions: { probeCliModels: prober, env: { HOME: tmp } },
    });
    stacks.push(stack);
    const base = stack.baseUrl;

    const res1 = await postJson(`${base}/api/onboarding/cli-models`, { cliId: 'cli-codex', workspaceDir: tmp });
    assert.equal(res1.status, 200);
    assert.equal(res1.body.ok, true);
    assert.equal(res1.body.source, 'live');
    assert.equal(res1.body.authState, 'authenticated');
    assert.equal(res1.body.defaultModel, 'gpt-5.3-codex');
    assert.equal(res1.body.cached, false);
    assert.equal(callCount, 1);

    const res2 = await postJson(`${base}/api/onboarding/cli-models`, { cliId: 'cli-codex', workspaceDir: tmp });
    assert.equal(res2.status, 200);
    assert.equal(res2.body.cached, true);
    assert.equal(callCount, 1);

    const res3 = await postJson(`${base}/api/onboarding/cli-models`, { cliId: 'cli-codex', workspaceDir: tmp, refresh: true });
    assert.equal(res3.status, 200);
    assert.equal(res3.body.cached, false);
    assert.equal(callCount, 2);
  });

  it('deduplicates concurrent in-flight probes (single-flight) and expires cache after TTL', async () => {
    const tmp = makeTmpDir();
    let nowMs = 1_000_000;
    let probeCalls = 0;
    const prober: GatewayCliModelsProber = async (req) => {
      probeCalls += 1;
      await new Promise((r) => setTimeout(r, 40));
      return {
        ok: true,
        cliId: req.cliId,
        source: 'live',
        authState: 'authenticated',
        defaultModel: 'sonnet',
        models: [
          { id: 'sonnet', label: 'Claude Sonnet 4.5', isDefault: true, source: 'live' },
          { id: 'opus', label: 'Claude Opus 4.1', source: 'live' },
        ],
      };
    };

    try {
      const opts = { cliId: 'cli-claude-code' as const, workspaceDir: tmp, env: { HOME: tmp }, probeCliModels: prober, now: () => nowMs, ttlMs: 300_000 };
      const [a, b] = await Promise.all([resolveCliModelsCatalog(opts), resolveCliModelsCatalog(opts)]);
      assert.equal(probeCalls, 1);
      assert.equal(a.models.length, 2);
      assert.equal(b.models.length, 2);

      nowMs += 300_001;
      const c = await resolveCliModelsCatalog(opts);
      assert.equal(probeCalls, 2);
      assert.equal(c.cached, false);
    } finally {
      clearCliModelsCacheForTests(prober);
    }
  });

  it('gracefully degrades to L0 local config + L2 curated models on probe timeout or unauthenticated state', async () => {
    const tmp = makeTmpDir();
    fs.mkdirSync(path.join(tmp, '.codex'), { recursive: true });
    fs.writeFileSync(path.join(tmp, '.codex', 'config.toml'), 'model = "gpt-5.4-codex"\n', 'utf8');

    const timedOut = await resolveCliModelsCatalog({
      cliId: 'cli-codex',
      workspaceDir: tmp,
      timeoutMs: 500,
      env: { HOME: tmp },
      probeCliModels: makeHangingProber(),
    });
    assert.equal(timedOut.ok, true);
    assert.equal(timedOut.source, 'local_config');
    assert.equal(timedOut.defaultModel, 'gpt-5.4-codex');
    assert.equal(timedOut.models[0]?.id, 'gpt-5.4-codex');
    assert.ok(timedOut.note?.includes('超时'));

    const unauth = await resolveCliModelsCatalog({
      cliId: 'cli-claude-code',
      workspaceDir: tmp,
      env: { HOME: tmp },
      probeCliModels: async (req) => ({
        ok: true,
        cliId: req.cliId,
        source: 'curated',
        authState: 'unauthenticated',
        defaultModel: null,
        models: [],
        note: '未检测到登录态，当前展示常用模型预设',
      }),
    });
    assert.equal(unauth.ok, true);
    assert.equal(unauth.authState, 'unauthenticated');
    assert.equal(unauth.source, 'curated');
    assert.ok(unauth.models.some((m) => m.id === 'sonnet'));
  });

  it('exposes relaxed Windows-friendly timeouts and propagates installationState (unsupported / not_found) with brief caching', async () => {
    assert.equal(DEFAULT_CLI_MODELS_TIMEOUT_MS, 10_000);
    assert.equal(MAX_CLI_MODELS_TIMEOUT_MS, 90_000);

    const tmp = makeTmpDir('leaf-gw-cli-models-inst-');
    let calls = 0;
    const unsupportedProber: GatewayCliModelsProber = async (req) => {
      calls += 1;
      return {
        ok: true,
        cliId: req.cliId,
        source: 'curated',
        authState: 'unknown',
        installationState: 'unsupported',
        installationCode: 'version_unsupported',
        defaultModel: null,
        models: [],
        note: '当前 CLI 版本不满足最低要求，请升级后重试（Antigravity requires 1.5.0+）',
      };
    };

    try {
      const opts = { cliId: 'cli-antigravity' as const, workspaceDir: tmp, env: { HOME: tmp }, probeCliModels: unsupportedProber };
      const first = await resolveCliModelsCatalog(opts);
      assert.equal(first.installationState, 'unsupported');
      assert.equal(first.installationCode, 'version_unsupported');
      assert.equal(first.source, 'none');
      assert.deepEqual(first.models, []);
      assert.equal(first.cached, false);
      assert.ok(first.note?.includes('1.5.0'));

      const second = await resolveCliModelsCatalog(opts);
      assert.equal(second.installationState, 'unsupported');
      assert.equal(second.cached, true);
      assert.equal(calls, 1);
    } finally {
      clearCliModelsCacheForTests(unsupportedProber);
    }
  });
});

describe('Gateway Onboarding agy 90s Timeout Diagnostics, Disk Cache Fingerprinting & CLI Actions', () => {
  it('relaxes cli-antigravity (agy) timeout to 90s / 60s sub-timeout and returns structured unpack/IPv6 diagnostics on timeout', async () => {
    assert.equal(SLOW_CLI_MODELS_TIMEOUT_MS, 90_000);
    assert.equal(MAX_CLI_MODELS_TIMEOUT_MS, 90_000);
    assert.equal(SLOW_CLI_INSTALLATION_SUB_TIMEOUT_MS, 60_000);
    assert.equal(DEFAULT_CLI_MODELS_TIMEOUT_MS, 10_000);
    assert.equal(INSTALLATION_SUB_TIMEOUT_MS, 10_000);

    assert.equal(resolveEffectiveCliModelsTimeoutMs('cli-antigravity'), 90_000);
    assert.equal(resolveEffectiveCliModelsTimeoutMs('cli-claude-code'), 10_000);
    assert.equal(resolveEffectiveCliModelsTimeoutMs('cli-antigravity', 120_000), 90_000);
    assert.equal(resolveInstallationSubTimeoutMs('cli-antigravity', 90_000), 60_000);
    assert.equal(resolveInstallationSubTimeoutMs('cli-claude-code', 10_000), 10_000);

    const tmp = makeTmpDir();
    const cachePath = path.join(tmp, 'cli-probe-cache.json');
    const agyBin = writeExecFile(path.join(tmp, 'agy'), Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x01]));
    const hangingAgyProber = makeHangingProber();

    try {
      const result = await resolveCliModelsCatalog({
        cliId: 'cli-antigravity',
        workspaceDir: tmp,
        binaryPath: agyBin,
        timeoutMs: 500,
        env: { HOME: tmp },
        cachePath,
        probeCliModels: hangingAgyProber,
      });
      assert.equal(result.ok, true);
      assert.equal(result.timedOut, true);
      assert.ok(result.note?.includes('1 GB'));
      assert.ok(result.note?.includes('IPv6'));
      assert.ok(result.diagnosticHints?.some((h) => h.includes('IPv6')));
      assert.ok(result.diagnosticHints?.some((h) => h.includes('agy acp --login')));
      assert.equal(fs.existsSync(cachePath), false);
    } finally {
      clearCliModelsCacheForTests(hangingAgyProber);
    }
  });

  it('reuses only a recent live agy verification on preflight, preserving it through inconclusive refreshes', async () => {
    const tmp = makeTmpDir();
    const binary = writeExecFile(path.join(tmp, 'agy'), Buffer.from([0x7f, 0x45, 0x4c, 0x46]));
    const cachePath = path.join(tmp, 'catalog.json');
    const env = { HOME: tmp, PATH: tmp, LEAF_CLI_PROBE_CACHE_PATH: cachePath };
    const live = {
      binaryPath: binary, source: 'live', authState: 'authenticated', subscriptionType: 'pro',
      models: [{ id: 'gemini-3-pro', source: 'live' }],
    } as const;
    let calls = 0;
    let next: () => ReturnType<GatewayCliModelsProber> = async () => live;
    const probeCliModels: GatewayCliModelsProber = async () => { calls++; return next(); };
    const stack = await startGatewayStack({ dir: tmp, gatewayOptions: { env, probeCliModels } });
    stacks.push(stack);
    const { baseUrl } = stack;
    const url = baseUrl + '/api/onboarding/cli-models';
    const request = { cliId: 'cli-antigravity' as const, workspaceDir: tmp };
    const check = { ...request, refresh: true, preflight: true };
    assert.equal((await postJson(url, request)).body.authState, 'authenticated');
    const disk = fs.readFileSync(cachePath, 'utf8');
    const hit = (await postJson(url, check)).body;
    assert.equal(hit.cacheSource, 'memory');
    assert.equal(hit.subscriptionType, 'pro');
    assert.equal(calls, 1);

    next = () => new Promise(() => {});
    const opts = { ...request, env, probeCliModels, refresh: true };
    const pending = resolveCliModelsCatalog({ ...opts, timeoutMs: 500 });
    assert.equal(calls, 2);
    assert.equal((await resolveCliModelsCatalog({ ...opts, refresh: false })).subscriptionType, 'pro');
    assert.equal((await pending).timedOut, true);
    next = async () => ({ ...live, authState: 'unknown' });
    assert.equal((await postJson(url, { ...request, refresh: true })).body.authState, 'unknown');
    assert.equal((await postJson(url, check)).body.subscriptionType, 'pro');
    assert.equal(calls, 3);
    assert.equal(fs.readFileSync(cachePath, 'utf8'), disk);

    next = async () => live;
    clearCliModelsCacheForTests(probeCliModels);
    assert.equal((await postJson(url, request)).body.cacheSource, 'disk');
    assert.equal((await postJson(url, check)).body.cached, false, 'disk promotion is not a live check');
    assert.equal(calls, 4);
    fs.appendFileSync(binary, 'upgrade');
    assert.equal((await postJson(url, check)).body.cached, false);
    assert.equal(calls, 5);
    next = async () => ({ ...live, authState: 'unauthenticated' });
    const stale = await resolveCliModelsCatalog({ ...opts, preflight: true, now: () => Date.now() + 60_001 });
    assert.equal(stale.authState, 'unauthenticated');
    assert.equal(calls, 6);
    assert.equal((await postJson(url, request)).body.authState, 'unauthenticated');
    assert.equal(readCliProbeDiskCache({ cliId: request.cliId, cwd: tmp, binaryPath: binary, cachePath, env }).hit, false);
  });

  it('reuses executable-fingerprint disk cache across restarts, invalidates on binary upgrade, and bypasses on refresh=true', async () => {
    const tmp = makeTmpDir();
    const binDir = path.join(tmp, 'bin');
    const agyBin = writeExecFile(path.join(binDir, 'agy'), Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x10, 0x20, 0x30]));
    const cachePath = path.join(tmp, 'cli-probe-cache.json');

    let probeCalls = 0;
    let currentVersion = '1.5.25';
    const prober: GatewayCliModelsProber = async (req) => {
      probeCalls += 1;
      return {
        ok: true,
        cliId: req.cliId,
        source: 'live',
        authState: 'authenticated',
        installationState: 'available',
        version: currentVersion,
        binaryPath: agyBin,
        defaultModel: 'gemini-3-pro',
        models: [
          { id: 'gemini-3-pro', label: 'Gemini 3 Pro', isDefault: true, source: 'live' },
          { id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash', source: 'live' },
        ],
      };
    };

    const baseOpts = { cliId: 'cli-antigravity' as const, workspaceDir: tmp, env: { HOME: tmp, PATH: binDir }, cachePath, probeCliModels: prober };
    try {
      const r1 = await resolveCliModelsCatalog(baseOpts);
      assert.equal(r1.source, 'live');
      assert.equal(r1.cached, false);
      assert.equal(r1.cacheSource, 'none');
      assert.equal(r1.version, '1.5.25');
      assert.ok(r1.binaryFingerprint);
      assert.equal(probeCalls, 1);
      assert.equal(fs.existsSync(cachePath), true);

      clearCliModelsCacheForTests(prober);
      const r2 = await resolveCliModelsCatalog(baseOpts);
      assert.equal(r2.cached, true);
      assert.equal(r2.cacheSource, 'disk');
      assert.equal(r2.version, '1.5.25');
      assert.equal(r2.models.length, 2);
      assert.equal(probeCalls, 1);

      currentVersion = '1.6.0';
      writeExecFile(agyBin, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x10, 0x20, 0x30, 0x40, 0x50]));
      const r3 = await resolveCliModelsCatalog(baseOpts);
      assert.equal(r3.cached, false);
      assert.equal(r3.version, '1.6.0');
      assert.notEqual(r3.binaryFingerprint, r1.binaryFingerprint);
      assert.equal(probeCalls, 2);

      const r4 = await resolveCliModelsCatalog({ ...baseOpts, refresh: true });
      assert.equal(r4.cached, false);
      assert.equal(probeCalls, 3);
    } finally {
      clearCliModelsCacheForTests(prober);
    }
  });

  it('resolves strict server-side official install/login specs without arbitrary shell commands or credential reading', () => {
    assert.equal(getCliOnboardingFallbackCommand('cli-antigravity', 'install', 'win32'), 'irm https://antigravity.google/cli/install.ps1 | iex');
    assert.equal(getCliOnboardingFallbackCommand('cli-antigravity', 'install', 'darwin'), 'curl -fsSL https://antigravity.google/cli/install.sh | bash');
    assert.equal(getCliOnboardingFallbackCommand('cli-antigravity', 'login', 'win32'), 'agy acp --login');
    assert.equal(getCliOnboardingFallbackCommand('cli-claude-code', 'login', 'darwin'), 'claude auth login');
    assert.equal(getCliOnboardingFallbackCommand('cli-devin', 'install', 'darwin'), 'npm install -g devin');
    assert.equal(getCliOnboardingFallbackCommand('cli-devin', 'install', 'win32'), 'npm install -g devin');

    const lines = sanitizeActionOutputLines(
      '\x1b[32mOpen https://accounts.google.com/o/oauth2/auth?client=agy\x1b[0m\ntoken=sk-proj-' + 'secret1234567890abcdef\n',
    );
    assert.equal(lines.length, 2);
    assert.ok(!lines.join('\n').includes('\x1b'));
    assert.ok(!lines.join('\n').includes('sk-proj-' + 'secret1234567890abcdef'));
    assert.equal(extractSafeAuthUrl(lines), 'https://accounts.google.com/o/oauth2/auth?client=agy');

    const tmp = makeTmpDir();
    const missingLogin = resolveCliOnboardingActionSpec('cli-antigravity', 'login', {
      env: { HOME: tmp, PATH: tmp },
      platform: 'linux',
      includeSystemDirs: false,
    });
    assert.equal(missingLogin.ok, false);
    if (!missingLogin.ok) {
      assert.equal(missingLogin.fallbackCommand, 'agy acp --login');
    }
  });

  it('serves POST/GET/cancel /api/onboarding/cli-action lifecycle, deduplicates active jobs, redacts output, and invalidates CLI cache on success', async () => {
    const tmp = makeTmpDir();
    const binDir = path.join(tmp, 'bin');
    const agyBin = writeExecFile(path.join(binDir, 'agy'), Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x01, 0x02]));

    let probeCalls = 0;
    const prober: GatewayCliModelsProber = async (req) => {
      probeCalls += 1;
      return {
        ok: true,
        cliId: req.cliId,
        source: 'live',
        authState: 'authenticated',
        binaryPath: agyBin,
        defaultModel: 'gemini-3-pro',
        models: [{ id: 'gemini-3-pro', isDefault: true, source: 'live' }],
      };
    };

    let finishAction!: (outcome: { ok: boolean; exitCode: number | null; message?: string }) => void;
    let emitOutput!: (chunk: string) => void;
    let cancelCalls = 0;
    let runnerCalls = 0;

    const runner: GatewayCliOnboardingActionRunner = (_spec, _opts, callbacks) => {
      runnerCalls += 1;
      emitOutput = callbacks.onOutput;
      finishAction = callbacks.onFinish;
      return { cancel: () => { cancelCalls += 1; } };
    };

    const stack = await startGatewayStack({
      dir: tmp,
      gatewayOptions: { probeCliModels: prober, runCliOnboardingAction: runner, env: { HOME: tmp, PATH: binDir } },
    });
    stacks.push(stack);
    const base = stack.baseUrl;

    assert.equal((await fetch(`${base}/api/onboarding/cli-action`)).status, 405);
    assert.equal((await postJson(`${base}/api/onboarding/cli-action`, { cliId: 'cli-antigravity', action: 'rm -rf /' })).status, 400);
    assert.equal((await fetch(`${base}/api/onboarding/cli-action/nonexistent`)).status, 404);

    assert.equal((await postJson(`${base}/api/onboarding/cli-models`, { cliId: 'cli-antigravity', workspaceDir: tmp })).status, 200);
    assert.equal(probeCalls, 1);

    const started = await postJson<{ ok: boolean; job: CliOnboardingActionJob }>(`${base}/api/onboarding/cli-action`, {
      cliId: 'cli-antigravity',
      action: 'login',
      workspaceDir: tmp,
    });
    assert.equal(started.status, 200);
    assert.equal(started.body.ok, true);
    assert.equal(started.body.job.status, 'running');
    assert.equal(started.body.job.fallbackCommand, 'agy acp --login');
    assert.equal(runnerCalls, 1);

    const dup = await postJson<{ ok: boolean; job: CliOnboardingActionJob }>(`${base}/api/onboarding/cli-action`, {
      cliId: 'cli-antigravity',
      action: 'login',
      workspaceDir: tmp,
    });
    assert.equal(dup.body.job.jobId, started.body.job.jobId);
    assert.equal(runnerCalls, 1);

    emitOutput('Please visit https://accounts.google.com/o/oauth2/device to sign in\nsecret=sk-proj-' + 'leakedtoken9876543210\n');
    const poll1 = await fetchJson<{ ok: boolean; job: CliOnboardingActionJob }>(`${base}/api/onboarding/cli-action/${started.body.job.jobId}`);
    assert.equal(poll1.status, 200);
    assert.equal(poll1.body.job.authUrl, 'https://accounts.google.com/o/oauth2/device');
    assert.ok(!poll1.body.job.outputTail.join('\n').includes('sk-proj-' + 'leakedtoken9876543210'));

    finishAction({ ok: true, exitCode: 0, message: 'Antigravity CLI 登录完成' });
    const poll2 = await fetchJson<{ ok: boolean; job: CliOnboardingActionJob }>(`${base}/api/onboarding/cli-action/${started.body.job.jobId}`);
    assert.equal(poll2.body.job.status, 'succeeded');
    assert.equal(poll2.body.job.exitCode, 0);

    const postProbe = await postJson<{ cached: boolean }>(`${base}/api/onboarding/cli-models`, { cliId: 'cli-antigravity', workspaceDir: tmp });
    assert.equal(postProbe.body.cached, false);
    assert.equal(probeCalls, 2);

    const install = await postJson<{ ok: boolean; job: CliOnboardingActionJob }>(`${base}/api/onboarding/cli-action`, {
      cliId: 'cli-antigravity',
      action: 'install',
      workspaceDir: tmp,
    });
    assert.equal(install.body.job.status, 'running');

    const cancel = await postJson<{ ok: boolean; job: CliOnboardingActionJob }>(`${base}/api/onboarding/cli-action/${install.body.job.jobId}/cancel`);
    assert.equal(cancel.status, 200);
    assert.equal(cancel.body.job.status, 'cancelled');
    assert.equal(cancelCalls, 1);
  });

  it('prevents out-of-order stale in-flight probes from overwriting memory/disk cache after refresh or login invalidation', async () => {
    const tmp = makeTmpDir();
    const binDir = path.join(tmp, 'bin');
    const agyBin = writeExecFile(path.join(binDir, 'agy'), Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x99, 0x88, 0x77]));
    const cachePath = path.join(tmp, 'cli-probe-cache.json');
    const env = { HOME: tmp, PATH: binDir };

    // Part A: refresh=true race
    const deferred: Array<(val: Awaited<ReturnType<GatewayCliModelsProber>>) => void> = [];
    const raceProber: GatewayCliModelsProber = () => new Promise((resolve) => { deferred.push(resolve); });
    const baseOpts = { cliId: 'cli-antigravity' as const, workspaceDir: tmp, env, cachePath, probeCliModels: raceProber };

    try {
      const p1 = resolveCliModelsCatalog({ ...baseOpts, refresh: true });
      assert.equal(deferred.length, 1);
      const p2 = resolveCliModelsCatalog({ ...baseOpts, refresh: true });
      assert.equal(deferred.length, 2);
      const p2Coalesced = resolveCliModelsCatalog({ ...baseOpts, refresh: false });
      assert.equal(deferred.length, 2);

      deferred[1]!({
        ok: true,
        cliId: 'cli-antigravity',
        source: 'live',
        authState: 'authenticated',
        installationState: 'available',
        version: '2.0.0',
        binaryPath: agyBin,
        defaultModel: 'gemini-3-pro-fresh',
        models: [{ id: 'gemini-3-pro-fresh', isDefault: true, source: 'live' }],
      });
      const [r2, r2b] = await Promise.all([p2, p2Coalesced]);
      assert.equal(r2.defaultModel, 'gemini-3-pro-fresh');
      assert.equal(r2b.defaultModel, 'gemini-3-pro-fresh');
      assert.equal(r2b.cached, true);

      deferred[0]!({
        ok: true,
        cliId: 'cli-antigravity',
        source: 'curated',
        authState: 'unauthenticated',
        installationState: 'available',
        version: '1.0.0',
        binaryPath: agyBin,
        defaultModel: null,
        models: [],
      });
      assert.equal((await p1).authState, 'unauthenticated');

      const memHit = await resolveCliModelsCatalog(baseOpts);
      assert.equal(memHit.cached, true);
      assert.equal(memHit.cacheSource, 'memory');
      assert.equal(memHit.defaultModel, 'gemini-3-pro-fresh');
      assert.equal(memHit.version, '2.0.0');
      assert.equal(deferred.length, 2);

      clearCliModelsCacheForTests(raceProber);
      const diskHit = await resolveCliModelsCatalog(baseOpts);
      assert.equal(diskHit.cached, true);
      assert.equal(diskHit.cacheSource, 'disk');
      assert.equal(diskHit.defaultModel, 'gemini-3-pro-fresh');
      assert.equal(diskHit.version, '2.0.0');
      assert.equal(deferred.length, 2);
    } finally {
      clearCliModelsCacheForTests(raceProber);
    }

    // Part B: End-to-end login action invalidation race via HTTP routes
    const loginDeferred: Array<(val: Awaited<ReturnType<GatewayCliModelsProber>>) => void> = [];
    const loginProber: GatewayCliModelsProber = () => new Promise((resolve) => { loginDeferred.push(resolve); });
    let finishLogin!: (outcome: { ok: boolean; exitCode: number | null; message?: string }) => void;
    const loginRunner: GatewayCliOnboardingActionRunner = (_spec, _opts, callbacks) => {
      finishLogin = callbacks.onFinish;
      return { cancel: () => undefined };
    };

    const stack = await startGatewayStack({
      dir: tmp,
      dbName: 'state-race.db',
      tracesName: 'traces-race',
      settingsName: 'settings-race.json',
      socketName: 'kernel-race.sock',
      gatewayOptions: { probeCliModels: loginProber, runCliOnboardingAction: loginRunner, env },
    });
    stacks.push(stack);
    const base = stack.baseUrl;

    try {
      const preLoginFetch = postJson<{ defaultModel: string }>(`${base}/api/onboarding/cli-models`, { cliId: 'cli-antigravity', workspaceDir: tmp });
      while (loginDeferred.length < 1) await new Promise((r) => setTimeout(r, 5));

      const actionStart = await postJson(`${base}/api/onboarding/cli-action`, { cliId: 'cli-antigravity', action: 'login', workspaceDir: tmp });
      assert.equal(actionStart.status, 200);
      finishLogin({ ok: true, exitCode: 0, message: 'Login complete' });

      const postLoginFetch = postJson<{ authState: string; defaultModel: string; cached: boolean }>(`${base}/api/onboarding/cli-models`, {
        cliId: 'cli-antigravity',
        workspaceDir: tmp,
      });
      while (loginDeferred.length < 2) await new Promise((r) => setTimeout(r, 5));

      loginDeferred[1]!({
        ok: true,
        cliId: 'cli-antigravity',
        source: 'live',
        authState: 'authenticated',
        installationState: 'available',
        version: '2.1.0',
        binaryPath: agyBin,
        defaultModel: 'gemini-3-pro-post-login',
        models: [{ id: 'gemini-3-pro-post-login', isDefault: true, source: 'live' }],
      });
      const postLogin = (await postLoginFetch).body;
      assert.equal(postLogin.authState, 'authenticated');
      assert.equal(postLogin.defaultModel, 'gemini-3-pro-post-login');
      assert.equal(postLogin.cached, false);

      loginDeferred[0]!({
        ok: true,
        cliId: 'cli-antigravity',
        source: 'live',
        authState: 'authenticated',
        installationState: 'available',
        version: '0.9.0-stale',
        binaryPath: agyBin,
        defaultModel: 'stale-model-from-before-login',
        models: [{ id: 'stale-model-from-before-login', isDefault: true, source: 'live' }],
      });
      assert.equal((await preLoginFetch).body.defaultModel, 'stale-model-from-before-login');

      const afterRaceMem = (await postJson<{ cached: boolean; cacheSource: string; defaultModel: string; version: string }>(
        `${base}/api/onboarding/cli-models`,
        { cliId: 'cli-antigravity', workspaceDir: tmp },
      )).body;
      assert.equal(afterRaceMem.cached, true);
      assert.equal(afterRaceMem.cacheSource, 'memory');
      assert.equal(afterRaceMem.defaultModel, 'gemini-3-pro-post-login');
      assert.equal(afterRaceMem.version, '2.1.0');
      assert.equal(loginDeferred.length, 2);

      clearCliModelsCacheForTests(loginProber);
      const afterRaceDisk = (await postJson<{ cached: boolean; cacheSource: string; defaultModel: string; version: string }>(
        `${base}/api/onboarding/cli-models`,
        { cliId: 'cli-antigravity', workspaceDir: tmp },
      )).body;
      assert.equal(afterRaceDisk.cached, true);
      assert.equal(afterRaceDisk.cacheSource, 'disk');
      assert.equal(afterRaceDisk.defaultModel, 'gemini-3-pro-post-login');
      assert.equal(afterRaceDisk.version, '2.1.0');
      assert.equal(loginDeferred.length, 2);
    } finally {
      clearCliModelsCacheForTests(loginProber);
    }
  });
});

describe('Gateway Onboarding CLI Models Subprocess Env Isolation', () => {
  it('sanitizeCliModelsProbeEnv and buildCliModelsProbeEnvOverlay scrub host secrets and emit OAR null tombstones', () => {
    const allowedEnv: Record<string, string> = {
      PATH: '/usr/local/bin:/usr/bin:/bin',
      HOME: '/tmp/probe-home',
      LANG: 'en_US.UTF-8',
      TMPDIR: '/tmp/probe-tmp',
      HTTP_PROXY: 'http://127.0.0.1:7890',
      http_proxy: 'http://127.0.0.1:7890',
      HTTPS_PROXY: 'http://127.0.0.1:7890',
      NO_PROXY: 'localhost,127.0.0.1',
      NODE_EXTRA_CA_CERTS: '/etc/ssl/custom-ca.pem',
      XDG_CONFIG_HOME: '/tmp/probe-home/.config',
      CODEX_HOME: '/tmp/probe-home/.codex',
      CLAUDE_CONFIG_DIR: '/tmp/probe-home/.claude',
      OPENCODE_CONFIG_DIR: '/tmp/probe-home/.config/opencode',
      AGY_HOME: '/tmp/probe-home/.antigravity',
      AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
      OAR_OPENCODE_BIN: '/opt/opencode/bin/opencode',
    };
    const sanitized = sanitizeCliModelsProbeEnv({ ...allowedEnv, ...POISONED_SECRETS });
    for (const [key, val] of Object.entries(allowedEnv)) {
      assert.equal(sanitized[key], val);
    }
    for (const key of Object.keys(POISONED_SECRETS)) {
      assert.equal(sanitized[key], undefined, `sanitizeCliModelsProbeEnv leaked ${key}`);
    }

    const overlay = buildCliModelsProbeEnvOverlay(sanitized, {
      Path: 'C:\\Windows\\System32',
      ...POISONED_SECRETS,
      HOST_ONLY_SECRET_TOKEN: 'host-only-secret-i4282',
    });
    for (const key of [...Object.keys(POISONED_SECRETS), 'HOST_ONLY_SECRET_TOKEN']) {
      assert.equal(overlay[key], null, `overlay missing null tombstone for host key ${key}`);
    }
    assert.equal(overlay.Path, null);
    assert.equal(overlay.PATH, allowedEnv.PATH);
    const keys = Object.keys(overlay);
    assert.ok(keys.indexOf('Path') < keys.indexOf('PATH'), 'tombstone for Path must precede PATH override');
  });

  it('resolveCliModelsCatalog sanitizes env passed to prober while preserving disk cache path and scan flags', async () => {
    const tmp = makeTmpDir('leaf-i4282-catalog-');
    const cachePath = path.join(tmp, 'custom-probe-cache.json');
    const fakeBinDir = path.join(tmp, 'bin');
    const fakeCodex = writeExecFile(path.join(fakeBinDir, 'codex'), '#!/bin/sh\nexit 0\n');

    let capturedEnv: NodeJS.ProcessEnv | undefined;
    const customProber: GatewayCliModelsProber = async (req) => {
      capturedEnv = req.env;
      return {
        ok: true,
        cliId: req.cliId,
        source: 'live',
        authState: 'authenticated',
        binaryPath: fakeCodex,
        defaultModel: 'gpt-5.3-codex',
        models: [{ id: 'gpt-5.3-codex', isDefault: true, source: 'live' }],
      };
    };

    try {
      const result = await resolveCliModelsCatalog({
        cliId: 'cli-codex',
        workspaceDir: tmp,
        env: {
          HOME: tmp,
          PATH: fakeBinDir,
          CODEX_HOME: path.join(tmp, '.codex'),
          LEAF_CLI_PROBE_CACHE_PATH: cachePath,
          LEAF_MODE: 'server',
          ...POISONED_SECRETS,
        },
        probeCliModels: customProber,
      });
      assert.equal(result.ok, true);
      assert.equal(result.source, 'live');
      assert.ok(capturedEnv, 'prober must receive env');
      assert.equal(capturedEnv.HOME, tmp);
      assert.equal(capturedEnv.CODEX_HOME, path.join(tmp, '.codex'));
      assert.equal(capturedEnv.LEAF_CLI_PROBE_CACHE_PATH, undefined);
      for (const key of Object.keys(POISONED_SECRETS)) {
        assert.equal(capturedEnv[key], undefined, `custom prober received leaked ${key}`);
      }
      assert.ok(fs.existsSync(cachePath), 'disk cache should still be written using LEAF_CLI_PROBE_CACHE_PATH');
    } finally {
      clearCliModelsCacheForTests(customProber);
    }
  });

  it(
    'real OAR subprocess probe via POST /api/onboarding/cli-models and probeOarCliModels strips process.env and ctx.env secrets',
    { skip: process.platform === 'win32' },
    async () => {
      const tmp = makeTmpDir('leaf-i4282-e2e-');
      const binDir = path.join(tmp, 'bin');
      const dumpLogPath = path.join(tmp, 'spawned-envs.jsonl');
      writeFakeOpencodeBin(tmp, binDir, { authListOutput: '1 credential', dumpLogPath });

      const savedHostEnv = new Map<string, string | undefined>();
      for (const [k, v] of Object.entries(POISONED_SECRETS)) {
        savedHostEnv.set(k, process.env[k]);
        process.env[k] = v;
      }

      try {
        const opencodeConfigDir = path.join(tmp, '.config', 'opencode');
        const poisonedGatewayEnv: NodeJS.ProcessEnv = {
          HOME: tmp,
          PATH: `${binDir}:/usr/bin:/bin`,
          HTTP_PROXY: 'http://127.0.0.1:7890',
          OPENCODE_CONFIG_DIR: opencodeConfigDir,
          LEAF_MODE: 'server',
          ...POISONED_SECRETS,
        };

        const stack = await startGatewayStack({
          dir: tmp,
          gatewayOptions: { requireAuth: false, env: poisonedGatewayEnv },
        });
        stacks.push(stack);
        const { baseUrl } = stack;

        const res = await postJson<{ ok: boolean; source: string; authState: string; models: Array<{ id: string }> }>(
          `${baseUrl}/api/onboarding/cli-models`,
          { cliId: 'cli-opencode', workspaceDir: tmp, refresh: true },
        );
        assert.equal(res.status, 200);
        assert.equal(res.body.ok, true);
        assert.equal(res.body.source, 'live');
        assert.equal(res.body.authState, 'authenticated');
        assert.ok(
          res.body.models.some((m) => m.id === 'openai/gpt-5'),
          `expected openai/gpt-5 in live probe models, got ${JSON.stringify(res.body.models)}`,
        );

        const readRecords = () =>
          fs
            .readFileSync(dumpLogPath, 'utf8')
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line) as { argv: string[]; env: Record<string, string> });

        assert.ok(fs.existsSync(dumpLogPath), 'expected fake opencode subprocess to run and record env');
        const httpRecords = readRecords();
        assert.ok(httpRecords.some((r) => r.argv.includes('--help') || r.argv.includes('--version')));
        assert.ok(httpRecords.some((r) => r.argv[0] === 'models'));
        assert.ok(httpRecords.some((r) => r.argv.join(' ') === 'auth list'));
        assertSubprocessEnvClean(
          httpRecords,
          { home: tmp, httpProxy: 'http://127.0.0.1:7890', opencodeConfigDir },
          'HTTP probe subprocess',
        );

        fs.writeFileSync(dumpLogPath, '', 'utf8');
        const directRes = await probeOarCliModels({ cliId: 'cli-opencode', workspaceDir: tmp, env: poisonedGatewayEnv });
        assert.equal(directRes?.source, 'live');
        const directRecords = readRecords();
        assert.ok(directRecords.some((r) => r.argv[0] === 'models'));
        assertSubprocessEnvClean(
          directRecords,
          { home: tmp, httpProxy: 'http://127.0.0.1:7890', opencodeConfigDir },
          'direct probeOarCliModels subprocess',
        );
      } finally {
        for (const [k, prev] of savedHostEnv.entries()) {
          if (prev === undefined) delete process.env[k];
          else process.env[k] = prev;
        }
      }
    },
  );
});

describe('Gateway Onboarding Unauthenticated Auth Preservation, Cache Truth & Honest Preset Fallbacks', () => {
  it('keeps agy login when ACP exits before returning a model menu', { skip: process.platform === 'win32' }, async () => {
    const home = makeTmpDir();
    const bin = path.join(home, '.local', 'bin');
    writeExecFile(
      path.join(bin, 'agy'),
      `#!/bin/sh
case "$1" in
  --help) echo "Usage of agy --conversation" ;;
  --version) echo 1.6.1 ;;
  acp) echo "no menu" >&2; exit 1 ;;
  models) test "$AGY_CLI_DISABLE_AUTO_UPDATE" = true || exit 1; echo "gemini-3-pro    Gemini Pro" ;;
  *) exit 1 ;;
esac
`,
    );
    const result = await resolveCliModelsCatalog({
      cliId: 'cli-antigravity',
      env: { PATH: bin, HOME: home },
      workspaceDir: home,
      useDiskCache: false,
    });
    assert.equal(result.authState, 'authenticated');
    assert.equal(result.source, 'live');
    assert.deepEqual(result.models, [{ id: 'gemini-3-pro', label: 'Gemini Pro', source: 'live' }]);
  });

  it(
    'never flips unauthenticated Codex CLI (static model/list + failing login status) to authenticated or poisons cli-probe-cache.json / local-tools',
    { skip: process.platform === 'win32' },
    async () => {
      const tmp = makeTmpDir('leaf-i4356-codex-');
      const binDir = path.join(tmp, 'bin');
      const dataDir = path.join(tmp, 'leaf-data');
      const cachePath = path.join(dataDir, 'cli-probe-cache.json');
      const stateFile = path.join(tmp, 'codex-auth-state.txt');
      fs.mkdirSync(dataDir, { recursive: true });
      fs.writeFileSync(stateFile, 'logged_out', 'utf8');

      const fakeCodexScript = path.join(tmp, 'fake-codex.cjs');
      fs.writeFileSync(
        fakeCodexScript,
        [
          "const fs = require('node:fs');",
          "const readline = require('node:readline');",
          `const stateFile = ${JSON.stringify(stateFile)};`,
          'if (process.env.CODEX_API_KEY || process.env.OPENAI_API_KEY) process.exit(99);',
          'const args = process.argv.slice(2);',
          "if (args.includes('--version')) { process.stdout.write('codex-cli 0.179.0\\n'); process.exit(0); }",
          "if (args[0] === 'app-server' && args.includes('--help')) { process.stdout.write('Usage: codex app-server [OPTIONS]\\n'); process.exit(0); }",
          "if (args[0] === 'login' && args[1] === 'status') {",
          "  const st = fs.readFileSync(stateFile, 'utf8').trim();",
          "  if (st === 'logged_in') { process.stderr.write('Logged in using ChatGPT\\n'); process.exit(0); }",
          "  process.stderr.write('Not logged in\\n'); process.exit(1);",
          '}',
          "if (args[0] === 'app-server') {",
          '  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });',
          "  rl.on('line', (line) => {",
          '    const trimmed = line.trim(); if (!trimmed) return;',
          '    let msg; try { msg = JSON.parse(trimmed); } catch { return; }',
          "    if (msg.method === 'initialize') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { serverInfo: { name: 'codex', version: '0.179.0' } } }) + '\\n');",
          "    else if (msg.method === 'account/read') console.log(JSON.stringify({ id: msg.id, result: { account: { type: 'chatgpt', email: 'private@example.com', planType: 'pro' } } }));",
          "    else if (msg.method === 'account/rateLimits/read') console.log(JSON.stringify({ id: msg.id, result: { rateLimits: { limitId: 'codex', planType: 'pro', primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: 1787820410 }, secondary: { usedPercent: 25, windowDurationMins: 10080 }, rateLimitReachedType: 'rate_limit_reached', credits: { hasCredits: true, unlimited: false, balance: '62287' } } } }));",
          "    else if (msg.method === 'model/list') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { data: [{ model: 'gpt-5.4-codex', displayName: 'GPT-5.4 Codex', isDefault: true }, { model: 'o3', displayName: 'o3' }] } }) + '\\n');",
          "    else if (msg.method === 'config/read') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { config: {} } }) + '\\n');",
          '  }); return;',
          '}',
          'process.exit(0);',
        ].join('\n') + '\n',
        'utf8',
      );
      writeExecFile(
        path.join(binDir, 'codex'),
        `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fakeCodexScript)} "$@"\n`,
      );

      const stack = await startGatewayStack({
        dir: tmp,
        gatewayOptions: {
          requireAuth: false,
          env: {
            LEAF_MODE: 'server',
            OPENAI_API_KEY: 'ambient-openai',
            CODEX_API_KEY: 'ambient-codex',
            HOME: tmp,
            PATH: `${binDir}:/usr/bin:/bin`,
            LEAF_DATA_DIR: dataDir,
            LEAF_SCAN_SKIP_SYSTEM_DIRS: '1',
          },
        },
      });
      stacks.push(stack);
      const base = stack.baseUrl;

      const getCodexTool = async () => {
        const res = await fetchJson<{ codingClis: Array<{ id: string; readiness: string; credential: unknown; note?: string }> }>(
          `${base}/api/onboarding/local-tools`,
        );
        return res.body.codingClis.find((c) => c.id === 'cli-codex');
      };

      const beforeCodex = await getCodexTool();
      assert.ok(beforeCodex, 'expected fake codex to be discovered by local-tools');
      assert.equal(beforeCodex.readiness, 'needs_sign_in');
      assert.equal(beforeCodex.credential, null);
      assert.match(beforeCodex.note ?? '', /Sign in via the CLI in your terminal/);

      const probe = await postJson<CliModelsProbeResult>(`${base}/api/onboarding/cli-models`, { cliId: 'cli-codex', workspaceDir: tmp });
      assert.equal(probe.status, 200);
      assert.equal(probe.body.ok, true);
      assert.equal(probe.body.cliId, 'cli-codex');
      assert.notEqual(probe.body.source, 'live');
      assert.equal(probe.body.authState, 'unauthenticated');
      assert.equal(probe.body.installationState, 'available');
      assert.ok(probe.body.models.length > 0);
      assert.equal(fs.existsSync(cachePath), false, 'unauthenticated cli-models probe must NOT write cli-probe-cache.json');

      const afterCodex = await getCodexTool();
      assert.equal(afterCodex?.readiness, 'needs_sign_in');
      assert.equal(afterCodex?.credential, null);

      fs.writeFileSync(stateFile, 'logged_in', 'utf8');
      const loggedIn = (await postJson<CliModelsProbeResult>(`${base}/api/onboarding/cli-models`, {
        cliId: 'cli-codex',
        workspaceDir: tmp,
        refresh: true,
      })).body;
      assert.equal(loggedIn.authState, 'authenticated');
      assert.equal(loggedIn.source, 'live');
      assert.equal(fs.existsSync(cachePath), true);
      assert.equal(loggedIn.subscriptionType, 'pro');
      assert.equal(loggedIn.accountUsage?.credits?.balance, '62287');
      assert.equal(loggedIn.accountUsage?.rateLimited, false);
      assert.deepEqual(loggedIn.accountUsage?.windows.map(w => w.usedRatio), [1, 0.25]);
      assert.doesNotMatch(JSON.stringify(loggedIn), /private@/);
      const persistedCacheText = fs.readFileSync(cachePath, 'utf8');
      assert.doesNotMatch(persistedCacheText, /private@/, 'PII/email must never be persisted to cli-probe-cache.json');
      assert.match(persistedCacheText, /"subscriptionType":\s*"pro"/);
      assert.match(persistedCacheText, /"balance":\s*"62287"/);
      clearCliModelsCacheForTests();
      const cold = await postJson<CliModelsProbeResult>(`${base}/api/onboarding/cli-models`, { cliId: 'cli-codex', workspaceDir: tmp });
      assert.equal(cold.body.cached, true);
      assert.equal(cold.body.cacheSource, 'disk');
      assert.equal(cold.body.subscriptionType, 'pro');
      assert.equal(cold.body.accountUsage?.credits?.balance, '62287');
      assert.equal((await getCodexTool())?.readiness, 'ready');

      fs.writeFileSync(stateFile, 'logged_out', 'utf8');
      const loggedOut = (await postJson<CliModelsProbeResult>(`${base}/api/onboarding/cli-models`, {
        cliId: 'cli-codex',
        workspaceDir: tmp,
        refresh: true,
      })).body;
      assert.equal(loggedOut.authState, 'unauthenticated');
      assert.equal((await getCodexTool())?.readiness, 'needs_sign_in');
    },
  );

  it('never upgrades unknown/omitted authState to authenticated when models are returned, and preserves existing unauthenticated disk cache', async () => {
    const tmp = makeTmpDir('leaf-i4356-unknown-');
    const binDir = path.join(tmp, 'bin');
    const projectDir = path.join(tmp, 'project');
    fs.mkdirSync(projectDir, { recursive: true });
    const fakeCodex = writeExecFile(path.join(binDir, 'codex'), '#!/bin/sh\necho "Not logged in" >&2\nexit 1\n');
    const cachePath = path.join(tmp, 'cli-probe-cache.json');
    const env: NodeJS.ProcessEnv = {
      HOME: tmp,
      PATH: binDir,
      LEAF_CLI_PROBE_CACHE_PATH: cachePath,
      LEAF_SCAN_SKIP_SYSTEM_DIRS: '1',
    };

    writeCliProbeDiskCache<CliModelsProbeResult>({
      cliId: 'cli-codex',
      cwd: tmp,
      binaryPath: fakeCodex,
      cachePath,
      env,
      data: {
        ok: true,
        cliId: 'cli-codex',
        source: 'curated',
        authState: 'unauthenticated',
        installationState: 'available',
        binaryPath: fakeCodex,
        defaultModel: null,
        models: [],
        cached: false,
        latencyMs: 10,
      },
    });

    const unknownAuthProber: GatewayCliModelsProber = async (req) => ({
      ok: true,
      cliId: req.cliId,
      source: 'live',
      authState: 'unknown',
      installationState: 'available',
      binaryPath: fakeCodex,
      defaultModel: 'gpt-5.4-codex',
      models: [{ id: 'gpt-5.4-codex', isDefault: true, source: 'live' }],
    });

    try {
      const r1 = await resolveCliModelsCatalog({ cliId: 'cli-codex', workspaceDir: projectDir, env, cachePath, probeCliModels: unknownAuthProber });
      assert.equal(r1.source, 'live');
      assert.equal(r1.authState, 'unknown');
      assert.equal(r1.models[0]?.id, 'gpt-5.4-codex');

      const r2 = await resolveCliModelsCatalog({ cliId: 'cli-codex', workspaceDir: tmp, refresh: true, env, cachePath, probeCliModels: unknownAuthProber });
      assert.equal(r2.authState, 'unknown');

      const diskCheck = readCliProbeDiskCache<CliModelsProbeResult>({ cliId: 'cli-codex', cwd: tmp, binaryPath: fakeCodex, cachePath, env });
      assert.equal(diskCheck.hit, true);
      assert.equal(diskCheck.entry?.data.authState, 'unauthenticated');

      const scan = await scanGatewayLocalTools({ env, includeSystemDirs: false });
      assert.equal(scan.codingClis.find((c) => c.id === 'cli-codex')?.readiness, 'needs_sign_in');
    } finally {
      clearCliModelsCacheForTests(unknownAuthProber);
    }

    const cleanCachePath = path.join(tmp, 'clean-cache.json');
    const omittedAuthProber: GatewayCliModelsProber = async (req) => ({
      ok: true,
      cliId: req.cliId,
      source: 'live',
      binaryPath: fakeCodex,
      models: [{ id: 'gpt-5.4-codex', isDefault: true, source: 'live' }],
    });
    try {
      const r3 = await resolveCliModelsCatalog({
        cliId: 'cli-codex',
        workspaceDir: tmp,
        env: { ...env, LEAF_CLI_PROBE_CACHE_PATH: cleanCachePath },
        cachePath: cleanCachePath,
        probeCliModels: omittedAuthProber,
      });
      assert.equal(r3.authState, 'unknown');
      assert.equal(fs.existsSync(cleanCachePath), false);
    } finally {
      clearCliModelsCacheForTests(omittedAuthProber);
    }
  });

  it(
    'reports unauthenticated for OpenCode when `opencode models` succeeds but `opencode auth list` reports 0 credentials and no API key env var is set',
    { skip: process.platform === 'win32' },
    async () => {
      const tmp = makeTmpDir('leaf-i4356-opencode-');
      const binDir = path.join(tmp, 'bin');
      const cachePath = path.join(tmp, 'cli-probe-cache.json');
      writeFakeOpencodeBin(tmp, binDir, { authListOutput: '0 credentials', rejectApiKeys: true });

      const unauthResult = await resolveCliModelsCatalog({
        cliId: 'cli-opencode',
        workspaceDir: tmp,
        cachePath,
        env: { HOME: tmp, PATH: `${binDir}:/usr/bin:/bin`, LEAF_SCAN_SKIP_SYSTEM_DIRS: '1' },
      });
      assert.equal(unauthResult.ok, true);
      assert.equal(unauthResult.source, 'live');
      assert.equal(unauthResult.authState, 'unauthenticated');
      assert.ok(unauthResult.models.some((m) => m.id === 'openai/gpt-5'));
      assert.equal(fs.existsSync(cachePath), false);
    },
  );

  it('local-tools detects external terminal logout immediately and clears stale 24h cli-probe-cache.json', async () => {
    const tmp = makeTmpDir('leaf-i4446-logout-cache-');
    const binDir = path.join(tmp, 'bin');
    const stateFile = path.join(tmp, 'auth-state.txt');
    fs.writeFileSync(stateFile, 'logged_in', 'utf8');

    const fakeCodex = writeExecFile(
      path.join(binDir, 'codex'),
      `#!${process.execPath}
const fs = require('node:fs');
if (process.argv[2] === 'login' && process.argv[3] === 'status') {
  const st = fs.readFileSync(${JSON.stringify(stateFile)}, 'utf8').trim();
  if (st === 'logged_in') { console.log('Logged in using ChatGPT'); process.exit(0); }
  console.error('Not logged in'); process.exit(1);
}
process.exit(0);
`,
    );

    const cachePath = path.join(tmp, 'cli-probe-cache.json');
    const env: NodeJS.ProcessEnv = { HOME: tmp, PATH: binDir, LEAF_CLI_PROBE_CACHE_PATH: cachePath };

    const writeRes = writeCliProbeDiskCache<CliModelsProbeResult>({
      cliId: 'cli-codex',
      cwd: tmp,
      binaryPath: fakeCodex,
      cachePath,
      env,
      data: {
        ok: true,
        cliId: 'cli-codex',
        source: 'live',
        authState: 'authenticated',
        version: '0.114.0',
        binaryPath: fakeCodex,
        defaultModel: 'gpt-5.3-codex',
        models: [{ id: 'gpt-5.3-codex', isDefault: true, source: 'live' }],
        latencyMs: 12,
      },
    });
    assert.equal(writeRes.written, true);

    const before = await scanGatewayLocalTools({ env, includeSystemDirs: false });
    const codexBefore = before.codingClis.find((c) => c.id === 'cli-codex');
    assert.equal(codexBefore?.readiness, 'ready');
    assert.equal(codexBefore?.version, '0.114.0');

    fs.writeFileSync(stateFile, 'logged_out', 'utf8');
    const after = await scanGatewayLocalTools({ env, includeSystemDirs: false });
    const codexAfter = after.codingClis.find((c) => c.id === 'cli-codex');
    assert.equal(codexAfter?.readiness, 'needs_sign_in');
    assert.equal(codexAfter?.credential, null);

    const diskAfter = readCliProbeDiskCache<CliModelsProbeResult>({ cliId: 'cli-codex', cwd: tmp, binaryPath: fakeCodex, cachePath, env });
    assert.equal(diskAfter.hit, false, 'stale authenticated disk cache must be invalidated after logout');
  });

  it('resolveCliModelsCatalog re-probes instead of blindly trusting >5min stale authenticated disk cache', async () => {
    const tmp = makeTmpDir('leaf-i4446-stale-auth-disk-');
    const binDir = path.join(tmp, 'bin');
    const fakeCodex = writeExecFile(path.join(binDir, 'codex'), Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x01]));
    const cachePath = path.join(tmp, 'cli-probe-cache.json');
    const env: NodeJS.ProcessEnv = { HOME: tmp, PATH: binDir, LEAF_CLI_PROBE_CACHE_PATH: cachePath };

    let nowMs = 1_750_000_000_000;
    let probeCalls = 0;
    let loggedIn = true;
    const prober: GatewayCliModelsProber = async (req) => {
      probeCalls += 1;
      return {
        ok: true,
        cliId: req.cliId,
        source: 'live',
        authState: loggedIn ? 'authenticated' : 'unauthenticated',
        binaryPath: fakeCodex,
        defaultModel: 'gpt-5.3-codex',
        models: [{ id: 'gpt-5.3-codex', isDefault: true, source: 'live' }],
      };
    };

    const opts = { cliId: 'cli-codex' as const, workspaceDir: tmp, env, cachePath, probeCliModels: prober, now: () => nowMs };
    try {
      const r1 = await resolveCliModelsCatalog(opts);
      assert.equal(r1.authState, 'authenticated');
      assert.equal(probeCalls, 1);

      clearCliModelsCacheForTests(prober);
      nowMs += 60_000;
      const r2 = await resolveCliModelsCatalog(opts);
      assert.equal(r2.cached, true);
      assert.equal(r2.cacheSource, 'disk');
      assert.equal(probeCalls, 1);

      clearCliModelsCacheForTests(prober);
      loggedIn = false;
      nowMs += DEFAULT_CLI_AUTH_CACHE_TTL_MS + 10_000;
      const r3 = await resolveCliModelsCatalog(opts);
      assert.equal(probeCalls, 2, 'stale authenticated disk cache must trigger re-verification');
      assert.equal(r3.authState, 'unauthenticated');
    } finally {
      clearCliModelsCacheForTests(prober);
    }
  });

  it('opencode login fails fast with interactive terminal guidance; claude and devin enable piped stdin', () => {
    const tmp = makeTmpDir('leaf-i4447-actions-');
    const binDir = path.join(tmp, 'bin');
    for (const name of ['opencode', 'claude', 'devin']) {
      writeExecFile(path.join(binDir, name), '#!/bin/sh\nexit 0\n');
    }
    const opts = { env: { HOME: tmp, PATH: binDir }, platform: 'linux' as const, includeSystemDirs: false };

    const opencodeSpec = resolveCliOnboardingActionSpec('cli-opencode', 'login', opts);
    assert.equal(opencodeSpec.ok, false);
    if (!opencodeSpec.ok) {
      assert.equal(opencodeSpec.fallbackCommand, 'opencode auth login');
      assert.ok(opencodeSpec.error.includes('终端'), `expected terminal guidance, got: ${opencodeSpec.error}`);
    }

    for (const cliId of ['cli-claude-code', 'cli-devin'] as const) {
      const spec = resolveCliOnboardingActionSpec(cliId, 'login', opts);
      assert.equal(spec.ok, true);
      if (spec.ok) assert.equal(spec.spec.acceptsStdinInput, true);
    }
  });

  it('pi login fails fast with PTY/provider terminal guidance and kimi login runs device-auth flow with rejection detection', async () => {
    const tmp = makeTmpDir('leaf-pi-kimi-login-');
    const binDir = path.join(tmp, 'bin');
    for (const name of ['pi', 'kimi']) {
      writeExecFile(path.join(binDir, name), '#!/bin/sh\nexit 0\n');
    }
    const baseEnv = { HOME: tmp, PATH: binDir };

    // 1. Pi supports `pi auth login <provider>` and interactive `pi` + `/login` or API key env
    const piSpec = resolveCliOnboardingActionSpec('cli-pi', 'login', {
      env: baseEnv,
      platform: 'linux',
      includeSystemDirs: false,
    });
    assert.equal(piSpec.ok, false);
    if (!piSpec.ok) {
      assert.equal(piSpec.fallbackCommand, 'pi auth login');
      assert.equal(piSpec.reauthMode, 'terminal_command');
      assert.equal(
        piSpec.error,
        '在终端运行 pi auth login <provider>（或启动 pi 输入 /login）完成模型服务商登录，或配置对应 API Key 环境变量',
      );
    }

    let piRunnerCalled = false;
    const piCtx = {
      store: {},
      env: baseEnv,
      runCliOnboardingAction: () => {
        piRunnerCalled = true;
        return { cancel: () => undefined };
      },
    } as unknown as Parameters<typeof startCliOnboardingActionJob>[0]['ctx'];
    const piJob = await startCliOnboardingActionJob({
      ctx: piCtx,
      cliId: 'cli-pi',
      action: 'login',
      reauthMode: 'browser_url',
    });
    assert.equal(piRunnerCalled, false, 'pi login must never spawn on plain non-PTY pipes');
    assert.equal(piJob.status, 'failed');
    assert.equal(piJob.reauthMode, 'terminal_command');
    assert.equal(piJob.fallbackCommand, 'pi auth login');

    // 2. Kimi login runs `kimi login` as device_auth and parses upstream device URL + code lines
    const kimiSpec = resolveCliOnboardingActionSpec('cli-kimi', 'login', {
      env: baseEnv,
      platform: 'linux',
      includeSystemDirs: false,
    });
    assert.equal(kimiSpec.ok, true);
    if (kimiSpec.ok) {
      assert.deepEqual(kimiSpec.spec.args, ['login']);
      assert.equal(kimiSpec.spec.fallbackCommand, 'kimi login');
    }

    let emitKimi!: (chunk: string) => void;
    let finishKimi!: (outcome: { ok: boolean; exitCode: number | null; message?: string }) => void;
    const kimiCtx = {
      store: {},
      env: baseEnv,
      runCliOnboardingAction: (_spec: unknown, _opts: unknown, callbacks: {
        onOutput: (chunk: string) => void;
        onFinish: (outcome: { ok: boolean; exitCode: number | null; message?: string }) => void;
      }) => {
        emitKimi = callbacks.onOutput;
        finishKimi = callbacks.onFinish;
        return { cancel: () => undefined };
      },
    } as unknown as Parameters<typeof startCliOnboardingActionJob>[0]['ctx'];

    const kimiJob = await startCliOnboardingActionJob({
      ctx: kimiCtx,
      cliId: 'cli-kimi',
      action: 'login',
    });
    assert.equal(kimiJob.status, 'running');
    assert.equal(kimiJob.reauthMode, 'device_auth');
    emitKimi(
      'Opening browser for Kimi device login: https://auth.kimi.com/device\n' +
        'If the browser did not open, paste the URL above and enter code: WXYZ9876\n',
    );
    const { getCliOnboardingActionJobAsync } = await import('../src/routes/onboarding-cli-actions.ts');
    const kimiMid = await getCliOnboardingActionJobAsync(kimiCtx, kimiJob.jobId);
    assert.equal(kimiMid?.authUrl, 'https://auth.kimi.com/device');
    assert.equal(kimiMid?.deviceCode, 'WXYZ9876');
    // Even if `kimi login` exits 0 after printing `Login cancelled.`, job must report failed
    emitKimi('Login cancelled.\n');
    finishKimi({ ok: true, exitCode: 0, message: 'done' });
    const kimiFinal = await getCliOnboardingActionJobAsync(kimiCtx, kimiJob.jobId);
    assert.equal(kimiFinal?.status, 'failed');
  });

  it('fallback notes never claim "当前展示常用模型预设" when returned models list is empty', async () => {
    const tmp = makeTmpDir('leaf-i4447-honest-fallback-');
    const failingProber: GatewayCliModelsProber = async () => { throw new Error('probe failed'); };
    const unauthProber: GatewayCliModelsProber = async (req) => ({
      ok: true,
      cliId: req.cliId,
      source: 'curated',
      authState: 'unauthenticated',
      models: [],
      note: '未检测到登录态，请点击「一键登录」或在终端登录该 CLI，当前展示常用模型预设',
    });

    try {
      const base = { workspaceDir: tmp, env: { HOME: tmp, PATH: '', LEAF_SCAN_SKIP_SYSTEM_DIRS: '1' }, useDiskCache: false };
      for (const cliId of ['cli-opencode', 'cli-antigravity'] as const) {
        for (const prober of [failingProber, unauthProber]) {
          const res = await resolveCliModelsCatalog({ ...base, cliId, probeCliModels: prober });
          assert.equal(res.models.length, 0);
          assert.equal(res.source, 'none');
          assert.ok(!res.note?.includes('当前展示常用模型预设'), `empty models must not claim curated presets: ${res.note}`);
        }
      }
      for (const cliId of ['cli-claude-code', 'cli-devin'] as const) {
        const res = await resolveCliModelsCatalog({ ...base, cliId, probeCliModels: failingProber });
        assert.ok(res.models.length > 0);
      }
    } finally {
      clearCliModelsCacheForTests(failingProber);
      clearCliModelsCacheForTests(unauthProber);
    }
  });
});

describe('R85 regressions: POSIX install fail-fast & missing-npm Codex diagnostics', () => {
  it('R85 #1: Mac/POSIX install scripts use set -euo pipefail + non-empty check and fail on curl (37), empty body, or missing binary', async () => {
    for (const cliId of ['cli-claude-code', 'cli-antigravity'] as const) {
      const resolved = resolveCliOnboardingActionSpec(cliId, 'install', {
        platform: 'darwin',
        includeSystemDirs: false,
        env: { PATH: '/usr/bin:/bin' },
      });
      assert.equal(resolved.ok, true);
      if (!resolved.ok) continue;
      const script = resolved.spec.args[1] ?? '';
      assert.match(script, /set -euo pipefail/);
      assert.match(script, /curl -fsSL/);
      assert.match(script, /\[ ! -s "\$tmp_script" \]/);
      assert.equal(script.includes('| bash'), false, 'must not mask curl failures via unguarded | bash');

      // 1) Simulate R85 exact repro: replace URL with unreadable local file -> curl (37), must exit non-zero & never report 安装完成
      const tmp = makeTmpDir('leaf-r85-curl37-');
      const brokenScript = script.replace(/https:\/\/[^']+/, 'file:///dev/null/absent');
      const outputs: string[] = [];
      let outcome: { ok: boolean; exitCode: number | null; message?: string } | null = null;
      const handle = defaultCliOnboardingActionRunner(
        { ...resolved.spec, args: ['-c', brokenScript] },
        { cwd: tmp, env: { HOME: tmp, PATH: process.env.PATH ?? '/usr/bin:/bin' }, signal: new AbortController().signal },
        {
          onOutput: (chunk) => outputs.push(chunk),
          onFinish: (res) => {
            outcome = res;
          },
        },
      );
      await handle.exited;
      assert.ok(outcome);
      assert.equal((outcome as { ok: boolean }).ok, false);
      assert.notEqual((outcome as { exitCode: number | null }).exitCode, 0);
      assert.match((outcome as { message?: string }).message ?? '', /安装失败/);
      assert.equal(((outcome as { message?: string }).message ?? '').includes('安装完成'), false);
      assert.match(outputs.join(''), /curl|file/i);
    }

    // 2) Empty downloaded script (file:///dev/null -> curl exits 0 with 0 bytes) must exit 1 and fail
    const claudeSpecRes = resolveCliOnboardingActionSpec('cli-claude-code', 'install', {
      platform: 'darwin',
      includeSystemDirs: false,
      env: { PATH: '/usr/bin:/bin' },
    });
    assert.equal(claudeSpecRes.ok, true);
    if (claudeSpecRes.ok) {
      const tmp = makeTmpDir('leaf-r85-empty-script-');
      const emptyUrlScript = (claudeSpecRes.spec.args[1] ?? '').replace(/https:\/\/[^']+/, 'file:///dev/null');
      const outputs: string[] = [];
      let outcome: { ok: boolean; exitCode: number | null; message?: string } | null = null;
      const handle = defaultCliOnboardingActionRunner(
        { ...claudeSpecRes.spec, args: ['-c', emptyUrlScript] },
        { cwd: tmp, env: { HOME: tmp, PATH: process.env.PATH ?? '/usr/bin:/bin' }, signal: new AbortController().signal },
        {
          onOutput: (chunk) => outputs.push(chunk),
          onFinish: (res) => {
            outcome = res;
          },
        },
      );
      await handle.exited;
      assert.ok(outcome);
      assert.equal((outcome as { ok: boolean }).ok, false);
      assert.equal((outcome as { exitCode: number | null }).exitCode, 1);
      assert.match(outputs.join(''), /为空/);
      assert.equal(((outcome as { message?: string }).message ?? '').includes('安装完成'), false);

      // 3) Script exits 0 without installing executable -> post-install verification rejects false success
      const noopTmp = makeTmpDir('leaf-r85-no-bin-');
      const emptyBin = path.join(noopTmp, 'empty-bin');
      fs.mkdirSync(emptyBin, { recursive: true });
      let noopOutcome: { ok: boolean; exitCode: number | null; message?: string } | null = null;
      const noopHandle = defaultCliOnboardingActionRunner(
        { ...claudeSpecRes.spec, command: '/bin/sh', args: ['-c', 'exit 0'] },
        { cwd: noopTmp, env: { HOME: noopTmp, PATH: emptyBin }, signal: new AbortController().signal },
        {
          onOutput: () => undefined,
          onFinish: (res) => {
            noopOutcome = res;
          },
        },
      );
      await noopHandle.exited;
      assert.ok(noopOutcome);
      assert.equal((noopOutcome as { ok: boolean }).ok, false);
      assert.match((noopOutcome as { message?: string }).message ?? '', /未在本机检测到可执行文件/);
      assert.equal(((noopOutcome as { message?: string }).message ?? '').includes('安装完成'), false);

      // 4) Script exits 0 AND actually installs executable into $HOME/.local/bin/claude -> succeeds
      const okTmp = makeTmpDir('leaf-r85-real-bin-');
      let okOutcome: { ok: boolean; exitCode: number | null; message?: string } | null = null;
      const installBinCmd =
        'mkdir -p "$HOME/.local/bin" && printf "#!/bin/sh\\nexit 0\\n" > "$HOME/.local/bin/claude" && chmod +x "$HOME/.local/bin/claude"';
      const okHandle = defaultCliOnboardingActionRunner(
        { ...claudeSpecRes.spec, command: '/bin/sh', args: ['-c', installBinCmd] },
        { cwd: okTmp, env: { HOME: okTmp, PATH: '/usr/bin:/bin' }, signal: new AbortController().signal },
        {
          onOutput: () => undefined,
          onFinish: (res) => {
            okOutcome = res;
          },
        },
      );
      await okHandle.exited;
      assert.ok(okOutcome);
      assert.equal((okOutcome as { ok: boolean }).ok, true);
      assert.equal((okOutcome as { exitCode: number | null }).exitCode, 0);
      assert.match((okOutcome as { message?: string }).message ?? '', /安装完成/);
    }
  });

  it('R85 #2: missing global npm on macOS/Windows returns actionable Codex diagnostics and non-npm fallback guidance', () => {
    const tmp = makeTmpDir('leaf-r85-no-npm-');
    const emptyPath = path.join(tmp, 'empty-path');
    fs.mkdirSync(emptyPath, { recursive: true });

    const macRes = resolveCliOnboardingActionSpec('cli-codex', 'install', {
      platform: 'darwin',
      includeSystemDirs: false,
      env: { HOME: tmp, PATH: emptyPath },
    });
    assert.equal(macRes.ok, false);
    if (!macRes.ok) {
      assert.match(macRes.error, /未在本机检测到全局 npm/);
      assert.match(macRes.error, /https:\/\/nodejs\.org\//);
      assert.match(macRes.error, /Claude Code/);
      assert.notEqual(macRes.fallbackCommand, 'npm install -g @openai/codex');
      assert.equal(macRes.fallbackCommand, 'open https://nodejs.org/');
    }

    const winRes = resolveCliOnboardingActionSpec('cli-codex', 'install', {
      platform: 'win32',
      includeSystemDirs: false,
      env: { USERPROFILE: tmp, PATH: emptyPath, PATHEXT: '.EXE;.CMD;.PS1' },
    });
    assert.equal(winRes.ok, false);
    if (!winRes.ok) {
      assert.match(winRes.error, /未在本机检测到全局 npm/);
      assert.match(winRes.error, /https:\/\/nodejs\.org\//);
      assert.match(winRes.error, /Claude Code/);
      assert.notEqual(winRes.fallbackCommand, 'npm install -g @openai/codex');
      assert.equal(winRes.fallbackCommand, 'winget install OpenJS.NodeJS.LTS');
    }
  });
});

it('uses the same custom GEMINI_HOME for agy ACP login and leaves a proxy challenge unconfirmed', async (t) => {
  const home = makeTmpDir();
  const agy = path.join(home, 'agy');
  fs.writeFileSync(agy, '#!/bin/sh\necho "HTTP 407 Proxy Authentication Required" >&2\nexit 1\n', { mode: 0o755 });
  const env = { HOME: home, PATH: home, LEAF_SCAN_SKIP_SYSTEM_DIRS: '1' };
  const geminiDir = path.join(home, '李 雷');
  const login = resolveCliOnboardingActionSpec('cli-antigravity', 'login', {
    env: { ...env, GEMINI_HOME: geminiDir }, platform: 'darwin', includeSystemDirs: false,
  });
  assert.ok(login.ok);
  assert.deepEqual(login.spec.args, ['acp', '--login', '--gemini-dir', geminiDir]);
  if (process.platform === 'win32') return t.skip('[PLATFORM_ONLY] requires POSIX filesystem/process semantics');
  const result = await scanGatewayLocalTools({ env, includeSystemDirs: false });
  assert.equal(result.codingClis.find(c => c.id === 'cli-antigravity')?.readiness, 'unknown');
});

it('keeps WindowsApps aliases and PS1 shims through OAR installation and listModels', async (t) => {
  const { defaultRuntimes } = await import('@botiverse/oar');
  const codex = defaultRuntimes.get('codex')!;
  const home = makeTmpDir();
  const dir = path.join(home, '张 三', 'WindowsApps');
  fs.mkdirSync(dir, { recursive: true });
  const alias = path.join(dir, 'codex.exe');
  const stat = fs.statSync;
  t.mock.method(fs, 'statSync', (file: string, ...args: unknown[]) => {
    if (file === alias) throw Object.assign(new Error('alias'), { code: 'EACCES' });
    return Reflect.apply(stat, fs, [file, ...args]);
  });
  let shim = '';
  let listed = '';
  t.mock.method(codex, 'installation', async ({ env }: { env: NodeJS.ProcessEnv }) => {
    shim = env.OAR_CODEX_BIN!;
    return { kind: 'available', via: 'executable', command: shim };
  });
  t.mock.method(codex, 'listModels', async ({ command }: { command: string }) => {
    listed = command;
    const target = JSON.parse(fs.readFileSync(path.join(path.dirname(command), 'target.json'), 'utf8'));
    return { kind: 'ok', models: [{ id: target.args.length ? 'ps1' : 'alias' }] };
  });
  for (const ext of ['exe', 'ps1']) {
    const binary = path.join(dir, 'codex.' + ext);
    fs.writeFileSync(binary, '');
    const result = await resolveCliModelsCatalog({
      cliId: 'cli-codex', refresh: true, useDiskCache: false, platform: 'win32',
      env: { USERPROFILE: home, PATH: dir, LEAF_SCAN_SKIP_SYSTEM_DIRS: '1', LEAF_SKIP_CLI_AUTH_PROBE: '1' },
    });
    assert.equal(result.installationState, 'available');
    assert.equal(result.binaryPath, binary);
    assert.match(shim, /codex\.cmd$/);
    assert.equal(listed, shim);
    assert.equal(result.models[0]?.id, ext === 'exe' ? 'alias' : 'ps1');
    assert.equal(fs.existsSync(shim), false);
    fs.unlinkSync(binary);
  }
});

it('keeps ACP 407 errors distinct from an agy login refusal', async (t) => {
  const { defaultRuntimes } = await import('@botiverse/oar');
  const agy = defaultRuntimes.get('antigravity')!;
  t.mock.method(agy, 'listModels', async () => ({
    kind: 'unauthenticated', detail: 'HTTP 407 Proxy Authentication Required',
  }));
  const home = makeTmpDir();
  const result = await probeOarCliModels({
    cliId: 'cli-antigravity', binaryPath: path.join(home, 'agy'), env: { HOME: home, PATH: '' },
  });
  assert.equal(result?.authState, 'unknown');
  assert.match(result?.note ?? '', /代理.*407/);
});

it('reads Claude stream-json get_usage and keeps a model limit separate from account exhaustion', { skip: process.platform === 'win32' }, async () => {
  const home = makeTmpDir();
  const binaryPath = writeExecFile(path.join(home, 'claude'), `#!${process.execPath}
const args = process.argv.slice(2);
if (args[0] === '--help') console.log('  --safe-mode');
else if (args.join(' ') === 'auth status --json') console.log('{"loggedIn":true,"subscriptionType":"max"}');
else require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const { request_id, request } = JSON.parse(line);
  let response;
  if (request.subtype === 'list_models') response = { models: [{ value: 'sonnet' }] };
  else if (request.subtype === 'initialize') response = { account: { email: 'private@example.org' } };
  else if (request.subtype === 'get_usage' && request.skip_behaviors && args.includes('--safe-mode')) response = {
    rate_limits_available: true, subscription_type: 'max',
    rate_limits: { five_hour: { utilization: 20 }, seven_day: { utilization: 90 }, seven_day_opus: { utilization: 100 } },
  };
  else process.exit(1);
  console.log(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id, response } }));
});
`);
  const result = await probeOarCliModels({ cliId: 'cli-claude-code', binaryPath, env: { HOME: home, PATH: home } });
  assert.equal(result?.subscriptionType, 'max');
  assert.deepEqual(result?.accountUsage?.windows.map(w => w.usedRatio), [0.2, 0.9, 1]);
  assert.equal(result?.accountUsage?.rateLimited, false);
  assert.doesNotMatch(JSON.stringify(result), /private@/);
});

it('reads the agy ACP tier and native usage groups, including fallback credits when every group is exhausted', { skip: process.platform === 'win32' }, async t => {
  const read = t.mock.method(fs.promises, 'readFile');
  syncBuiltinESMExports();
  t.after(() => { read.mock.restore(); syncBuiltinESMExports(); });
  const home = makeTmpDir();
  const cache = path.join(home, '.gemini', 'antigravity-cli', 'cache');
  fs.mkdirSync(cache, { recursive: true });
  fs.writeFileSync(path.join(cache, 'acp-auth-state.json'), '{"methodId":"oauth-personal"}');
  const binaryPath = writeExecFile(path.join(home, 'agy'), `#!${process.execPath}
const [cmd, arg] = process.argv.slice(2);
if (cmd === '--version') console.log('1.5.25');
else if (cmd === 'models') console.log('gemini-3-pro    Gemini Pro');
else if (cmd === 'acp') require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line);
  let result;
  if (method === 'initialize') result = { protocolVersion: 1, authMethods: [{ id: 'oauth-personal', name: 'Google' }],
    agentCapabilities: { _meta: { antigravity: { tier: true } } } };
  else if (method === 'authenticate' && params.methodId === 'terminal-login')
    result = { _meta: { antigravity: { tier: { name: 'Google AI Ultra', id: 'g1-ultra-tier' } } } };
  else process.exit(1);
  console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
});
else if (cmd === '-p' && (arg === '/usage' || arg === '/credits')) {
  const data = arg === '/credits' ? { remaining_credits: 0 } : { groups: [{ name: 'Gemini Models', buckets: [
    { name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 0, reset_time: '2027-01-02T00:00:00Z' },
  ] }] };
  console.log(JSON.stringify({ status: 'SUCCESS', command: { name: arg.slice(1), data } }));
}
else process.exit(1);
`);
  const opts = { cliId: 'cli-antigravity' as const, binaryPath, env: { HOME: home, PATH: home }, useDiskCache: false };
  const result = await resolveCliModelsCatalog(opts);
  assert.ok(!read.mock.calls.some(call => String(call.arguments[0]).endsWith('antigravity-oauth-token')));
  assert.equal(result?.subscriptionType, 'Google AI Ultra');
  assert.equal(result?.subscriptionExpiresAt, undefined);
  assert.equal(result?.accountUsage?.windows[0]?.usedRatio, 1);
  assert.equal(result?.accountUsage?.credits?.balance, '0');
  assert.equal(result?.accountUsage?.rateLimited, true);
  // ACP did not provide a menu, but live `agy models` confirmed login and parsed real models.
  assert.equal(result.source, 'live');
  assert.deepEqual(result.models, [{ id: 'gemini-3-pro', label: 'Gemini Pro', source: 'live' }]);
  const preflight = await resolveCliModelsCatalog({ ...opts, refresh: true, preflight: true });
  assert.equal(preflight.cacheSource, 'memory');
  assert.equal(preflight.authState, 'authenticated');
  assert.equal(preflight.accountUsage?.rateLimited, true);
});

it('local-tools agy TSV cache does not pollute cli-models OAR ACP catalog, and both expose consistent base model IDs', { skip: process.platform === 'win32' }, async (t) => {
  const { defaultRuntimes } = await import('@botiverse/oar');
  const agyRuntime = defaultRuntimes.get('antigravity')!;
  let acpListCalls = 0;
  const home = makeTmpDir('leaf-agy-cache-isolation-');
  const binDir = path.join(home, 'bin');
  const countFile = path.join(home, 'agy-models-invocations.txt');
  fs.writeFileSync(countFile, '', 'utf8');
  const agyBin = writeExecFile(
    path.join(binDir, 'agy'),
    `#!/bin/sh
if [ "$1" = "models" ]; then
  echo "1" >> "${countFile}"
  printf 'gemini-4-neon-high\\tGemini Neon (High)\\ngemini-4-neon-low\\tGemini Neon (Low)\\nclaude-opus-5-5-high\\tClaude Opus 5.5 (High)\\n'
  exit 0
fi
if [ "$1" = "--version" ]; then
  echo "1.6.7"
  exit 0
fi
exit 1
`,
  );
  t.mock.method(agyRuntime, 'installation', async () => ({
    kind: 'available',
    via: 'executable',
    command: agyBin,
    version: '1.6.7',
  }));
  t.mock.method(agyRuntime, 'listModels', async () => {
    acpListCalls += 1;
    return {
      kind: 'ok',
      models: [
        { id: 'gemini-4-neon', displayName: 'Gemini Neon', default: true, effortLevels: ['low', 'medium', 'high', 'xhigh'] },
        { id: 'claude-opus-5-5', displayName: 'Claude Opus 5.5', effortLevels: ['high'] },
      ],
    };
  });
  const env: NodeJS.ProcessEnv = {
    HOME: home,
    PATH: binDir,
    LEAF_CLI_PROBE_CACHE_PATH: path.join(home, 'cli-probe-cache.json'),
  };
  clearCliModelsCacheForTests();
  try {
    const scan1 = await scanGatewayLocalTools({ env, includeSystemDirs: false, skipLocalModels: true });
    const agy1 = scan1.codingClis.find((c) => c.id === 'cli-antigravity');
    assert.ok(agy1, 'expected agy CLI entry');
    assert.equal(agy1.readiness, 'ready');
    assert.deepEqual(agy1.suggestedModels, [
      { id: 'gemini-4-neon', label: 'Gemini Neon', source: 'live', effortLevels: ['low', 'high'] },
      { id: 'claude-opus-5-5', label: 'Claude Opus 5.5', source: 'live', effortLevels: ['high'] },
    ]);
    assert.equal(fs.readFileSync(countFile, 'utf8').trim().split('\n').filter(Boolean).length, 1);

    // Second local-tools call within short TTL reuses its own TSV cache without respawning `agy models`
    const scan2 = await scanGatewayLocalTools({ env, includeSystemDirs: false, skipLocalModels: true });
    assert.equal(scan2.codingClis.find((c) => c.id === 'cli-antigravity')?.suggestedModels?.length, 2);
    assert.equal(fs.readFileSync(countFile, 'utf8').trim().split('\n').filter(Boolean).length, 1);

    // Non-refresh cli-models MUST NOT serve local-tools' incomplete `cli_models_tsv` cache;
    // it runs OAR ACP and gets full structured base models + version + defaultModel.
    const modelsRes = await resolveCliModelsCatalog({
      cliId: 'cli-antigravity',
      workspaceDir: path.join(home, 'ws'),
      env,
      useDiskCache: false,
    });
    assert.equal(acpListCalls, 1);
    assert.equal(modelsRes.ok, true);
    assert.equal(modelsRes.source, 'live');
    assert.equal(modelsRes.authState, 'authenticated');
    assert.equal(modelsRes.version, '1.6.7');
    assert.equal(modelsRes.defaultModel, 'gemini-4-neon');
    assert.deepEqual(modelsRes.models.map((m) => m.id), ['gemini-4-neon', 'claude-opus-5-5']);

    // Refresh returns the exact same base model ID schema (no 23 vs 8 flip)
    const refreshed = await resolveCliModelsCatalog({
      cliId: 'cli-antigravity',
      workspaceDir: path.join(home, 'ws'),
      env,
      refresh: true,
      useDiskCache: false,
    });
    assert.equal(acpListCalls, 2);
    assert.deepEqual(refreshed.models.map((m) => m.id), ['gemini-4-neon', 'claude-opus-5-5']);
  } finally {
    clearCliModelsCacheForTests();
  }
});

it('local-tools and cli-models align OpenCode v2 stored auth, version_unsupported diagnostics, Pi display name, login command, and defaultProvider dedup', { skip: process.platform === 'win32' }, async () => {
  const home = makeTmpDir('leaf-7cli-parity-');
  const binDir = path.join(home, 'bin');
  // 1. OpenCode v2.0.24 (below OAR >=2.0.27 floor) with v2 `stored` auth output
  writeExecFile(
    path.join(binDir, 'opencode'),
    `#!/bin/sh
if [ "$1" = "--help" ]; then
  echo "OpenCode command line interface"
  exit 0
fi
if [ "$1" = "--version" ]; then
  echo "opencode v2.0.24"
  exit 0
fi
if [ "$1" = "auth" ] && [ "$2" = "list" ]; then
  printf 'OpenCode Console  Default                     stored\\n'
  exit 0
fi
exit 1
`,
  );
  // 2. Pi CLI with settings.json defaultProvider + defaultModel and live `--list-models`
  fs.mkdirSync(path.join(home, '.pi', 'agent'), { recursive: true });
  fs.writeFileSync(
    path.join(home, '.pi', 'agent', 'settings.json'),
    JSON.stringify({ defaultProvider: 'kimi-coding', defaultModel: 'kimi-for-coding' }),
    'utf8',
  );
  writeExecFile(
    path.join(binDir, 'pi'),
    `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "1.4.0"
  exit 0
fi
if [ "$1" = "--list-models" ]; then
  printf 'provider     model\\nkimi-coding  kimi-for-coding\\nopenai       gpt-5.4\\n'
  exit 0
fi
exit 1
`,
  );
  const env: NodeJS.ProcessEnv = {
    HOME: home,
    PATH: binDir,
    LEAF_CLI_PROBE_CACHE_PATH: path.join(home, 'cli-probe-cache.json'),
  };
  clearCliModelsCacheForTests();
  try {
    const scan = await scanGatewayLocalTools({ env, includeSystemDirs: false, skipLocalModels: true });

    const opencodeEntry = scan.codingClis.find((c) => c.id === 'cli-opencode');
    assert.ok(opencodeEntry, 'expected opencode entry');
    assert.equal(opencodeEntry.readiness, 'unsupported');
    assert.equal(opencodeEntry.version, '2.0.24');
    assert.match(opencodeEntry.note ?? '', /^当前 CLI 版本不满足最低要求，请升级后重试（.*2\.0\.24.*）$/);

    const piEntry = scan.codingClis.find((c) => c.id === 'cli-pi');
    assert.ok(piEntry, 'expected pi entry');
    assert.equal(piEntry.name, 'Pi CLI');
    assert.equal(piEntry.loginCommand, 'pi auth login');
    assert.equal(piEntry.readiness, 'ready');
    assert.equal(piEntry.configuredModel, 'kimi-coding/kimi-for-coding');
    assert.deepEqual(
      piEntry.suggestedModels?.map((m) => ({ id: m.id, isDefault: Boolean(m.isDefault), source: m.source })),
      [
        { id: 'kimi-coding/kimi-for-coding', isDefault: true, source: 'live' },
        { id: 'openai/gpt-5.4', isDefault: false, source: 'live' },
      ],
    );

    const opencodeModels = await resolveCliModelsCatalog({
      cliId: 'cli-opencode',
      workspaceDir: path.join(home, 'ws'),
      env,
      refresh: true,
      useDiskCache: false,
    });
    assert.equal(opencodeModels.installationState, 'unsupported');
    assert.equal(opencodeModels.installationCode, 'version_unsupported');
    assert.equal(opencodeModels.version, '2.0.24');
    assert.equal(opencodeModels.source, 'none');
    assert.deepEqual(opencodeModels.models, []);
    assert.match(opencodeModels.note ?? '', /^当前 CLI 版本不满足最低要求，请升级后重试（.*2\.0\.24.*）$/);
  } finally {
    clearCliModelsCacheForTests();
  }
});

it('an empty ACP menu falls through to agy models and refresh replaces the cache', { skip: process.platform === 'win32' }, async t => {
  const { defaultRuntimes } = await import('@botiverse/oar');
  const agy = defaultRuntimes.get('antigravity')!;
  t.mock.method(agy, 'listModels', async () => ({ kind: 'ok', models: [] }));
  const home = makeTmpDir();
  const binaryPath = writeExecFile(path.join(home, 'agy'), `#!/bin/sh
test "$1" = models || exit 1
read model < "$HOME/menu"
echo "$model    Account Model"
`);
  const opts = { cliId: 'cli-antigravity' as const, binaryPath, workspaceDir: home, env: { HOME: home, PATH: home }, useDiskCache: false };
  const menu = path.join(home, 'menu');
  fs.writeFileSync(menu, 'gemini-fresh\n');
  const first = await resolveCliModelsCatalog(opts);
  assert.equal(first.source, 'live');
  assert.deepEqual(first.models.map(m => m.id), ['gemini-fresh']);
  fs.writeFileSync(menu, 'gemini-newer\n');
  assert.equal((await resolveCliModelsCatalog(opts)).cached, true);
  const second = await resolveCliModelsCatalog({ ...opts, refresh: true });
  assert.deepEqual(second.models.map(m => m.id), ['gemini-newer']);
});

describe('authState=unknown negative memory cache, default cwd stabilization, and explicit refresh', () => {
  it('caches authState=unknown fallback snapshots in memory within 30s TTL across empty/default cwd hydration drift and honors explicit refresh', async () => {
    const tmp = makeTmpDir('leaf-i5139-unknown-neg-cache-');
    const binDir = path.join(tmp, 'bin');
    const leafAgentDir = path.join(tmp, 'LeafAgent');
    const isolatedWs = path.join(tmp, 'isolated-ws');
    const customProjectDir = path.join(tmp, 'custom-project');
    fs.mkdirSync(leafAgentDir, { recursive: true });
    fs.mkdirSync(isolatedWs, { recursive: true });
    fs.mkdirSync(customProjectDir, { recursive: true });
    const fakeClaude = writeExecFile(path.join(binDir, 'claude'), '#!/bin/sh\nexit 1\n');
    const fakeDevin = writeExecFile(path.join(binDir, 'devin'), '#!/bin/sh\nexit 1\n');
    const cachePath = path.join(tmp, 'cli-probe-cache.json');
    const env: NodeJS.ProcessEnv = {
      HOME: tmp,
      PATH: binDir,
      LEAF_CLI_PROBE_CACHE_PATH: cachePath,
      LEAF_SCAN_SKIP_SYSTEM_DIRS: '1',
      LEAF_ISOLATED_INSTANCE: '1',
      LEAF_WORKSPACE_DIR: isolatedWs,
    };

    let nowMs = 1_760_000_000_000;
    let probeCalls = 0;
    let mode: 'unknown_fallback' | 'authenticated' = 'unknown_fallback';
    const prober: GatewayCliModelsProber = async (req) => {
      probeCalls += 1;
      if (mode === 'authenticated') {
        return {
          ok: true,
          cliId: req.cliId,
          source: 'live',
          authState: 'authenticated',
          installationState: 'available',
          binaryPath: req.cliId === 'cli-devin' ? fakeDevin : fakeClaude,
          defaultModel: 'claude-sonnet-4-5',
          models: [{ id: 'claude-sonnet-4-5', isDefault: true, source: 'live' }],
        };
      }
      return {
        ok: true,
        cliId: req.cliId,
        source: 'curated',
        authState: 'unknown',
        installationState: 'available',
        binaryPath: req.cliId === 'cli-devin' ? fakeDevin : fakeClaude,
        defaultModel: null,
        models: [],
        note: '暂无法实时读取模型列表，可点击「重新检测」重试',
      };
    };

    try {
      // 1. Initial probe returns authState=unknown fallback (cache miss, no disk write)
      const r1 = await resolveCliModelsCatalog({
        cliId: 'cli-claude-code',
        workspaceDir: undefined,
        env,
        cachePath,
        probeCliModels: prober,
        now: () => nowMs,
      });
      assert.equal(r1.authState, 'unknown');
      assert.equal(r1.cached, false);
      assert.equal(r1.cacheSource, 'none');
      assert.equal(probeCalls, 1);
      assert.equal(fs.existsSync(cachePath), false, 'unknown authState must NOT write disk cache');

      // 2. Reopen within 30s with ~/LeafAgent, $HOME/LeafAgent, and isolated default workspace -> 0 extra probes
      nowMs += 1_200;
      const r2 = await resolveCliModelsCatalog({
        cliId: 'cli-claude-code',
        workspaceDir: '~/LeafAgent',
        env,
        cachePath,
        probeCliModels: prober,
        now: () => nowMs,
      });
      assert.equal(r2.authState, 'unknown');
      assert.equal(r2.cached, true);
      assert.equal(r2.cacheSource, 'memory');
      assert.equal(probeCalls, 1);

      nowMs += 1_000;
      const r3 = await resolveCliModelsCatalog({
        cliId: 'cli-claude-code',
        workspaceDir: leafAgentDir,
        env,
        cachePath,
        probeCliModels: prober,
        now: () => nowMs,
      });
      assert.equal(r3.cached, true);
      assert.equal(r3.cacheSource, 'memory');
      assert.equal(probeCalls, 1);

      nowMs += 1_000;
      const r4 = await resolveCliModelsCatalog({
        cliId: 'cli-claude-code',
        workspaceDir: isolatedWs,
        env,
        cachePath,
        probeCliModels: prober,
        now: () => nowMs,
      });
      assert.equal(r4.cached, true);
      assert.equal(r4.cacheSource, 'memory');
      assert.equal(probeCalls, 1);

      // 3. Explicit non-default custom project dir keeps its own cache key and still hits negative cache on repeat
      const rCustom1 = await resolveCliModelsCatalog({
        cliId: 'cli-claude-code',
        workspaceDir: customProjectDir,
        env,
        cachePath,
        probeCliModels: prober,
        now: () => nowMs,
      });
      assert.equal(rCustom1.cached, false);
      assert.equal(probeCalls, 2);

      const rCustom2 = await resolveCliModelsCatalog({
        cliId: 'cli-claude-code',
        workspaceDir: customProjectDir,
        env,
        cachePath,
        probeCliModels: prober,
        now: () => nowMs,
      });
      assert.equal(rCustom2.cached, true);
      assert.equal(rCustom2.cacheSource, 'memory');
      assert.equal(probeCalls, 2);

      // 4. Explicit Refresh forces a fresh probe and refreshes the negative cache
      nowMs += 5_000;
      const rRefreshUnknown = await resolveCliModelsCatalog({
        cliId: 'cli-claude-code',
        workspaceDir: isolatedWs,
        refresh: true,
        env,
        cachePath,
        probeCliModels: prober,
        now: () => nowMs,
      });
      assert.equal(rRefreshUnknown.cached, false);
      assert.equal(rRefreshUnknown.authState, 'unknown');
      assert.equal(probeCalls, 3);

      nowMs += 2_000;
      const rAfterRefreshUnknown = await resolveCliModelsCatalog({
        cliId: 'cli-claude-code',
        workspaceDir: undefined,
        env,
        cachePath,
        probeCliModels: prober,
        now: () => nowMs,
      });
      assert.equal(rAfterRefreshUnknown.cached, true);
      assert.equal(rAfterRefreshUnknown.cacheSource, 'memory');
      assert.equal(probeCalls, 3);

      // 5. Explicit Refresh after login updates the cache to authenticated
      mode = 'authenticated';
      const rRefreshAuth = await resolveCliModelsCatalog({
        cliId: 'cli-claude-code',
        workspaceDir: leafAgentDir,
        refresh: true,
        env,
        cachePath,
        probeCliModels: prober,
        now: () => nowMs,
      });
      assert.equal(rRefreshAuth.cached, false);
      assert.equal(rRefreshAuth.authState, 'authenticated');
      assert.equal(probeCalls, 4);

      const rCachedAuth = await resolveCliModelsCatalog({
        cliId: 'cli-claude-code',
        workspaceDir: undefined,
        env,
        cachePath,
        probeCliModels: prober,
        now: () => nowMs,
      });
      assert.equal(rCachedAuth.cached, true);
      assert.equal(rCachedAuth.cacheSource, 'memory');
      assert.equal(rCachedAuth.authState, 'authenticated');
      assert.equal(probeCalls, 4);

      // 6. Negative cache expires after 30s TTL and preflight always bypasses unknown negative cache
      mode = 'unknown_fallback';
      const d1 = await resolveCliModelsCatalog({
        cliId: 'cli-devin',
        workspaceDir: undefined,
        env,
        cachePath,
        probeCliModels: prober,
        now: () => nowMs,
      });
      assert.equal(d1.cached, false);
      assert.equal(probeCalls, 5);

      const dPreflight = await resolveCliModelsCatalog({
        cliId: 'cli-devin',
        workspaceDir: undefined,
        preflight: true,
        env,
        cachePath,
        probeCliModels: prober,
        now: () => nowMs,
      });
      assert.equal(dPreflight.cached, false);
      assert.equal(probeCalls, 6);

      nowMs += 29_000;
      const dBeforeExpiry = await resolveCliModelsCatalog({
        cliId: 'cli-devin',
        workspaceDir: '~/LeafAgent',
        env,
        cachePath,
        probeCliModels: prober,
        now: () => nowMs,
      });
      assert.equal(dBeforeExpiry.cached, true);
      assert.equal(dBeforeExpiry.cacheSource, 'memory');
      assert.equal(probeCalls, 6);

      nowMs += 2_000;
      const dAfterExpiry = await resolveCliModelsCatalog({
        cliId: 'cli-devin',
        workspaceDir: '~/LeafAgent',
        env,
        cachePath,
        probeCliModels: prober,
        now: () => nowMs,
      });
      assert.equal(dAfterExpiry.cached, false);
      assert.equal(probeCalls, 7);
    } finally {
      clearCliModelsCacheForTests(prober);
    }
  });

  it(
    'POST /api/onboarding/cli-models avoids repeat subprocess spawns on authState=unknown across reopen/settings hydration and still honors refresh=true',
    { skip: process.platform === 'win32' },
    async () => {
      const tmp = makeTmpDir('leaf-i5139-http-unknown-');
      const binDir = path.join(tmp, 'bin');
      const isolatedWs = path.join(tmp, 'isolated-ws');
      const leafAgentDir = path.join(tmp, 'LeafAgent');
      fs.mkdirSync(isolatedWs, { recursive: true });
      fs.mkdirSync(leafAgentDir, { recursive: true });
      const spawnLog = path.join(tmp, 'spawns.log');
      fs.writeFileSync(spawnLog, '', 'utf8');
      writeExecFile(
        path.join(binDir, 'claude'),
        `#!/bin/sh
echo "$*" >> "${spawnLog}"
if [ "$1" = "--version" ]; then
  echo "2.1.0 (Claude Code)"
  exit 0
fi
if [ "$1" = "--help" ]; then
  echo "Usage: claude [options]"
  exit 0
fi
exit 1
`,
      );
      const env: NodeJS.ProcessEnv = {
        HOME: tmp,
        PATH: `${binDir}:/usr/bin:/bin`,
        LEAF_SCAN_SKIP_SYSTEM_DIRS: '1',
        LEAF_CLI_PROBE_CACHE_PATH: path.join(tmp, 'cli-probe-cache.json'),
        LEAF_ISOLATED_INSTANCE: '1',
        LEAF_WORKSPACE_DIR: isolatedWs,
      };
      const stack = await startGatewayStack({
        dir: tmp,
        gatewayOptions: { requireAuth: false, env },
      });
      stacks.push(stack);
      const base = stack.baseUrl;

      const countSpawns = () =>
        fs.readFileSync(spawnLog, 'utf8').trim().split('\n').filter(Boolean).length;

      const first = await postJson<CliModelsProbeResult>(`${base}/api/onboarding/cli-models`, {
        cliId: 'cli-claude-code',
        workspaceDir: isolatedWs,
      });
      assert.equal(first.status, 200);
      assert.equal(first.body.authState, 'unknown');
      assert.equal(first.body.cached, false);
      const spawnsAfterFirst = countSpawns();
      assert.ok(spawnsAfterFirst > 0, 'expected initial probe to spawn CLI subprocess');

      const reopen = await postJson<CliModelsProbeResult>(`${base}/api/onboarding/cli-models`, {
        cliId: 'cli-claude-code',
        workspaceDir: '~/LeafAgent',
      });
      assert.equal(reopen.status, 200);
      assert.equal(reopen.body.authState, 'unknown');
      assert.equal(reopen.body.cached, true);
      assert.equal(reopen.body.cacheSource, 'memory');
      assert.equal(countSpawns(), spawnsAfterFirst, 'modal reopen must not spawn extra subprocesses');

      const settingsCall = await postJson<CliModelsProbeResult>(`${base}/api/onboarding/cli-models`, {
        cliId: 'cli-claude-code',
      });
      assert.equal(settingsCall.status, 200);
      assert.equal(settingsCall.body.cached, true);
      assert.equal(settingsCall.body.cacheSource, 'memory');
      assert.equal(countSpawns(), spawnsAfterFirst, 'settings call with empty workspaceDir must hit negative cache');

      const refreshed = await postJson<CliModelsProbeResult>(`${base}/api/onboarding/cli-models`, {
        cliId: 'cli-claude-code',
        workspaceDir: isolatedWs,
        refresh: true,
      });
      assert.equal(refreshed.status, 200);
      assert.equal(refreshed.body.cached, false);
      assert.ok(countSpawns() > spawnsAfterFirst, 'explicit refresh=true must force a fresh probe');
    },
  );
});

describe('onboarding CLI install curl connect-timeout & proxy env forwarding', () => {
  it('adds --connect-timeout 15 --max-time 120 to POSIX curl install script, -TimeoutSec 120 to Windows irm install script, and forwards proxy vars cleanly', () => {
    for (const cliId of ['cli-claude-code', 'cli-antigravity', 'cli-opencode', 'cli-kimi'] as const) {
      const resolved = resolveCliOnboardingActionSpec(cliId, 'install', {
        platform: 'darwin',
        includeSystemDirs: false,
        env: { PATH: '/usr/bin:/bin' },
      });
      assert.equal(resolved.ok, true);
      if (!resolved.ok) continue;
      const script = resolved.spec.args[1] ?? '';
      assert.match(script, /curl -fsSL --connect-timeout 15 --max-time 120 --retry 1 '/);
    }

    const posixScript = buildPosixInstallScript('https://claude.ai/install.sh');
    assert.match(posixScript, /curl -fsSL --connect-timeout 15 --max-time 120 --retry 1 'https:\/\/claude\.ai\/install\.sh'/);

    const tmp = makeTmpDir('leaf-i5203-win-ps-');
    fs.writeFileSync(path.join(tmp, 'powershell.exe'), '');
    const winSpec = resolveCliOnboardingActionSpec('cli-claude-code', 'install', {
      platform: 'win32',
      includeSystemDirs: false,
      env: { PATH: tmp, PATHEXT: '.EXE' },
    });
    assert.equal(winSpec.ok, true);
    if (winSpec.ok) {
      const psScript = winSpec.spec.args[winSpec.spec.args.length - 1] ?? '';
      assert.match(psScript, /irm -TimeoutSec 120 'https:\/\/claude\.ai\/install\.ps1'/);
    }

    // Verify sanitizeOnboardingActionEnv preserves both uppercase and lowercase proxy vars for curl/npm subprocesses
    const sanitized = sanitizeOnboardingActionEnv(
      {
        PATH: '/usr/bin:/bin',
        HTTP_PROXY: 'http://127.0.0.1:7890',
        http_proxy: 'http://127.0.0.1:7890',
        HTTPS_PROXY: 'http://127.0.0.1:7890',
        https_proxy: 'http://127.0.0.1:7890',
        ALL_PROXY: 'socks5://127.0.0.1:7891',
        all_proxy: 'socks5://127.0.0.1:7891',
        NO_PROXY: '127.0.0.1,localhost,::1',
        no_proxy: '127.0.0.1,localhost,::1',
      },
      { action: 'install' },
    );
    assert.equal(sanitized.http_proxy, 'http://127.0.0.1:7890');
    assert.equal(sanitized.HTTPS_PROXY, 'http://127.0.0.1:7890');
    assert.equal(sanitized.ALL_PROXY, 'socks5://127.0.0.1:7891');
    assert.equal(sanitized.NO_PROXY, '127.0.0.1,localhost,::1');
  });
});

describe('user-writable npm_config_prefix isolation for read-only global Node installs & Windows parity', () => {
  it('isolates POSIX npm install -g into ~/.npm-global against a 0555 read-only global prefix (real offline npm tarball + stub npm) and discovers installed CLI immediately', async () => {
    if (process.platform === 'win32') return t.skip('[PLATFORM_ONLY] requires POSIX filesystem/process semantics');
    const { spawnSync } = await import('node:child_process');
    const tmp = makeTmpDir('leaf-i5284-posix-ro-');
    const chmodDirs: string[] = [];
    const lockReadOnly = (dir: string) => {
      fs.chmodSync(dir, 0o555);
      chmodDirs.push(dir);
    };

    try {
      const homeDir = path.join(tmp, 'home');
      const roPrefix = path.join(tmp, 'ro-sys-node');
      const roBin = path.join(roPrefix, 'bin');
      const roLib = path.join(roPrefix, 'lib');
      const roNodeModules = path.join(roLib, 'node_modules');
      fs.mkdirSync(homeDir, { recursive: true });
      fs.mkdirSync(roBin, { recursive: true });
      fs.mkdirSync(roNodeModules, { recursive: true });

      // Symlink Leaf/host Node into the simulated system prefix (`.../ro-sys-node/bin/node`).
      fs.symlinkSync(process.execPath, path.join(roBin, 'node'));

      // 1) Stub `npm` enforcing real kernel filesystem permission checks on `${npm_config_prefix:-roPrefix}`
      const stubNpmPath = path.join(roBin, 'npm');
      fs.writeFileSync(
        stubNpmPath,
        [
          '#!/bin/sh',
          'set -eu',
          'prefix="${npm_config_prefix:-${NPM_CONFIG_PREFIX:-' + roPrefix + '}}"',
          'pkg="${3:-}"',
          'case "$pkg" in',
          '  "@openai/codex") bin_name="codex"; rel_dir="@openai/codex" ;;',
          '  "devin") bin_name="devin"; rel_dir="devin" ;;',
          '  "@earendil-works/pi-coding-agent") bin_name="pi"; rel_dir="@earendil-works/pi-coding-agent" ;;',
          '  *) echo "unexpected pkg: $pkg" >&2; exit 2 ;;',
          'esac',
          'pkg_dir="$prefix/lib/node_modules/$rel_dir/bin"',
          'if ! mkdir -p "$pkg_dir" "$prefix/bin" 2>/dev/null; then',
          '  echo "npm error code EACCES" >&2',
          '  echo "npm error syscall mkdir" >&2',
          '  echo "npm error path $pkg_dir" >&2',
          '  exit 243',
          'fi',
          'printf \'{"type":"commonjs"}\\n\' > "$prefix/lib/node_modules/$rel_dir/package.json"',
          'script_path="$pkg_dir/$bin_name.js"',
          'printf "#!/usr/bin/env node\\nif (process.argv.slice(2).join(\\" \\") === \\"login status\\") { console.log(\\"Not logged in\\"); process.exit(1); }\\nconsole.log(\\"%s-ok\\");\\n" "$bin_name" > "$script_path"',
          'chmod 0755 "$script_path"',
          'ln -sf "../lib/node_modules/$rel_dir/bin/$bin_name.js" "$prefix/bin/$bin_name"',
        ].join('\n') + '\n',
        { mode: 0o755 },
      );

      // Lock the entire system Node prefix 0555 read-only (mirrors root-owned macOS nodejs.org .pkg & Linux /opt/node-*)
      lockReadOnly(roNodeModules);
      lockReadOnly(roLib);
      lockReadOnly(roBin);
      lockReadOnly(roPrefix);

      // Baseline proof: running `npm install -g @openai/codex` WITHOUT Leaf's prefix override fails with EACCES (exit 243)
      const unisolated = spawnSync(stubNpmPath, ['install', '-g', '@openai/codex'], {
        env: { HOME: homeDir, PATH: `${roBin}:/usr/bin:/bin` },
        encoding: 'utf8',
      });
      assert.equal(unisolated.status, 243);
      assert.match(unisolated.stderr, /EACCES/);

      // Resolve action spec for Codex, Devin, and Pi: all 3 must detect 0555 prefix and isolate to ~/.npm-global
      const userPrefix = path.join(homeDir, '.npm-global');
      const userPrefixBin = path.join(userPrefix, 'bin');
      const baseEnv: NodeJS.ProcessEnv = {
        HOME: homeDir,
        PATH: `${roBin}:/usr/bin:/bin`,
        LEAF_SCAN_SKIP_SYSTEM_DIRS: '1',
      };
      for (const cliId of ['cli-codex', 'cli-devin', 'cli-pi'] as const) {
        const specRes = resolveCliOnboardingActionSpec(cliId, 'install', {
          platform: process.platform,
          includeSystemDirs: false,
          env: baseEnv,
        });
        assert.equal(specRes.ok, true, `expected install spec ok for ${cliId}`);
        if (!specRes.ok) continue;
        assert.equal(specRes.spec.envAdditions?.npm_config_prefix, userPrefix);
        assert.ok(
          specRes.spec.envAdditions?.PATH?.split(':').includes(userPrefixBin),
          `expected ${userPrefixBin} in spec.envAdditions.PATH`,
        );
      }

      // Execute full in-app install job via startCliOnboardingActionJob -> defaultCliOnboardingActionRunner (zero sudo)
      const codexJob = await startCliOnboardingActionJob({
        ctx: {
          env: baseEnv,
          config: { maxBodyBytes: 65_536 },
        } as unknown as Parameters<typeof startCliOnboardingActionJob>[0]['ctx'],
        cliId: 'cli-codex',
        action: 'install',
        workspaceDir: tmp,
      });
      // Wait for background job completion
      let settledJob = codexJob;
      const { getCliOnboardingActionJobAsync } = await import('../src/routes/onboarding-cli-actions.ts');
      const dummyStoreCtx = {
        env: baseEnv,
        config: { maxBodyBytes: 65_536 },
      } as unknown as Parameters<typeof startCliOnboardingActionJob>[0]['ctx'];
      for (let i = 0; i < 100 && settledJob.status === 'running'; i += 1) {
        await new Promise((r) => setTimeout(r, 20));
        settledJob = (await getCliOnboardingActionJobAsync(dummyStoreCtx, codexJob.jobId)) ?? settledJob;
      }
      assert.equal(settledJob.status, 'succeeded', `expected succeeded, got: ${JSON.stringify(settledJob)}`);
      assert.equal(settledJob.exitCode, 0);
      assert.equal(fs.existsSync(path.join(userPrefixBin, 'codex')), true);

      // Immediately discoverable via local-probes.ts (sync + async), Gateway local-tools scan, AND login action spec
      const probedSync = scanCodingClis({
        homeDir,
        env: baseEnv,
        platform: process.platform,
        includeSystemDirs: false,
      });
      const codexSync = probedSync.find((c) => c.id === 'codex');
      assert.equal(codexSync?.found, true);
      assert.equal(codexSync?.authStatus, 'unauthenticated');

      const probedAsync = await scanCodingClisAsync({
        homeDir,
        env: baseEnv,
        platform: process.platform,
        includeSystemDirs: false,
      });
      assert.equal(probedAsync.find((c) => c.id === 'codex')?.found, true);
      assert.equal(probedAsync.find((c) => c.id === 'codex')?.authStatus, 'unauthenticated');

      const gwTools = await scanGatewayLocalTools({
        env: baseEnv,
        platform: process.platform,
        includeSystemDirs: false,
        skipLocalModels: true,
      });
      const gwCodex = gwTools.codingClis.find((c) => c.id === 'cli-codex');
      const realUserPrefix = fs.realpathSync(userPrefix);
      assert.ok(
        gwCodex?.binaryPath.startsWith(userPrefix) || gwCodex?.binaryPath.startsWith(realUserPrefix),
        `expected installed codex binary under ${userPrefix} (or ${realUserPrefix}), got ${gwCodex?.binaryPath}`,
      );
      assert.equal(gwCodex?.readiness, 'needs_sign_in');

      const loginSpec = resolveCliOnboardingActionSpec('cli-codex', 'login', {
        env: baseEnv,
        platform: process.platform,
        includeSystemDirs: false,
      });
      assert.equal(loginSpec.ok, true);

      // 2) Real host `npm` + offline local `.tgz` tarball verification (when real `npm` exists on host)
      const hostNpm = lookupBinaryOnPath('npm', { PATH: process.env.PATH ?? '' }, process.platform);
      if (hostNpm) {
        const realHome = path.join(tmp, 'real-npm-home');
        const pkgSrc = path.join(tmp, 'offline-codex-pkg');
        const packDest = path.join(tmp, 'packed');
        const npmCache = path.join(tmp, 'npm-cache');
        fs.mkdirSync(path.join(pkgSrc, 'bin'), { recursive: true });
        fs.mkdirSync(packDest, { recursive: true });
        fs.mkdirSync(realHome, { recursive: true });
        fs.writeFileSync(
          path.join(pkgSrc, 'package.json'),
          JSON.stringify({
            name: '@openai/codex',
            version: '0.1.0-i5284-offline',
            bin: { codex: 'bin/codex.js' },
          }),
        );
        fs.writeFileSync(
          path.join(pkgSrc, 'bin', 'codex.js'),
          '#!/usr/bin/env node\nif (process.argv.slice(2).join(" ") === "login status") { console.log("Not logged in"); process.exit(1); }\nconsole.log("real-tarball-codex");\n',
          { mode: 0o755 },
        );

        const packRes = spawnSync(
          hostNpm,
          ['pack', pkgSrc, '--pack-destination', packDest, '--silent'],
          {
            env: {
              HOME: realHome,
              PATH: `${path.dirname(process.execPath)}:${path.dirname(hostNpm)}:/usr/bin:/bin`,
              npm_config_cache: npmCache,
            },
            encoding: 'utf8',
          },
        );
        assert.equal(packRes.status, 0, `npm pack failed: ${packRes.stderr}`);
        const tarballPath = path.join(packDest, packRes.stdout.trim().split(/\r?\n/).pop()!);
        assert.equal(fs.existsSync(tarballPath), true);

        // Build a second 0555 read-only prefix wrapping real `npm` with the offline tarball target
        const realRoPrefix = path.join(tmp, 'real-ro-prefix');
        const realRoBin = path.join(realRoPrefix, 'bin');
        const realRoLib = path.join(realRoPrefix, 'lib');
        const realRoMods = path.join(realRoLib, 'node_modules');
        fs.mkdirSync(realRoBin, { recursive: true });
        fs.mkdirSync(realRoMods, { recursive: true });
        fs.symlinkSync(process.execPath, path.join(realRoBin, 'node'));
        fs.writeFileSync(
          path.join(realRoBin, 'npm'),
          [
            '#!/bin/sh',
            'set -eu',
            // When Leaf did NOT inject npm_config_prefix, default to the 0555 prefix just like official Node .pkg
            'if [ -z "${npm_config_prefix:-}" ] && [ -z "${NPM_CONFIG_PREFIX:-}" ]; then',
            `  export npm_config_prefix="${realRoPrefix}"`,
            'fi',
            `export npm_config_cache="${npmCache}"`,
            'export npm_config_audit=false',
            'export npm_config_fund=false',
            'export npm_config_offline=true',
            `exec "${hostNpm}" install -g "${tarballPath}"`,
          ].join('\n') + '\n',
          { mode: 0o755 },
        );
        lockReadOnly(realRoMods);
        lockReadOnly(realRoLib);
        lockReadOnly(realRoBin);
        lockReadOnly(realRoPrefix);

        const realEnv: NodeJS.ProcessEnv = {
          HOME: realHome,
          PATH: `${realRoBin}:/usr/bin:/bin`,
          LEAF_SCAN_SKIP_SYSTEM_DIRS: '1',
        };
        const realSpecRes = resolveCliOnboardingActionSpec('cli-codex', 'install', {
          env: realEnv,
          platform: process.platform,
          includeSystemDirs: false,
        });
        assert.equal(realSpecRes.ok, true);
        if (realSpecRes.ok) {
          assert.equal(
            realSpecRes.spec.envAdditions?.npm_config_prefix,
            path.join(realHome, '.npm-global'),
          );
          let realOutcome: { ok: boolean; exitCode: number | null; message?: string } | null = null;
          const logs: string[] = [];
          const handle = defaultCliOnboardingActionRunner(
            realSpecRes.spec,
            { cwd: tmp, env: realEnv, signal: new AbortController().signal },
            {
              onOutput: (chunk) => logs.push(chunk),
              onFinish: (res) => {
                realOutcome = res;
              },
            },
          );
          await handle.exited;
          assert.ok(realOutcome, 'expected real npm runner outcome');
          assert.equal(
            (realOutcome as { ok: boolean }).ok,
            true,
            `real npm offline install failed: ${JSON.stringify(realOutcome)} logs=${logs.join('')}`,
          );
          assert.equal((realOutcome as { exitCode: number | null }).exitCode, 0);

          const realDiscovered = await scanCodingClisAsync({
            homeDir: realHome,
            env: realEnv,
            platform: process.platform,
            includeSystemDirs: false,
          });
          const realCodex = realDiscovered.find((c) => c.id === 'codex');
          assert.equal(realCodex?.found, true);
          assert.equal(realCodex?.authStatus, 'unauthenticated');
        }
      }
    } finally {
      for (const dir of chmodDirs.reverse()) {
        try {
          fs.chmodSync(dir, 0o755);
        } catch {
          // ignore cleanup chmod failure
        }
      }
    }
  });

  it('handles hybrid writable-bin/read-only-node_modules, writable nvm prefixes, poisoned ~/.npm cache, Windows %APPDATA%\\npm parity, and missing-npm guidance', () => {
    const tmp = makeTmpDir('leaf-i5284-matrix-');
    const chmodDirs: string[] = [];
    const lockReadOnly = (dir: string) => {
      fs.chmodSync(dir, 0o555);
      chmodDirs.push(dir);
    };

    try {
      if (process.platform !== 'win32') {
        const homeDir = path.join(tmp, 'mac-home');
        fs.mkdirSync(homeDir, { recursive: true });

        // (a) Intel Mac hybrid: <prefix> and <prefix>/bin writable (0755), <prefix>/lib/node_modules read-only (0555)
        const hybridPrefix = path.join(tmp, 'intel-usr-local');
        const hybridBin = path.join(hybridPrefix, 'bin');
        const hybridMods = path.join(hybridPrefix, 'lib', 'node_modules');
        fs.mkdirSync(hybridBin, { recursive: true });
        fs.mkdirSync(hybridMods, { recursive: true });
        fs.writeFileSync(path.join(hybridBin, 'npm'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
        lockReadOnly(hybridMods);

        // Also simulate root-poisoned `~/.npm` cache from a prior `sudo npm`
        const poisonedCache = path.join(homeDir, '.npm');
        fs.mkdirSync(poisonedCache, { recursive: true });
        lockReadOnly(poisonedCache);

        const hybridSpec = resolveCliOnboardingActionSpec('cli-codex', 'install', {
          platform: 'darwin',
          includeSystemDirs: false,
          env: {
            HOME: homeDir,
            PATH: hybridBin,
            NPM_CONFIG_PREFIX: hybridPrefix,
          },
        });
        assert.equal(hybridSpec.ok, true);
        if (hybridSpec.ok) {
          const expectedUserPrefix = path.posix.join(homeDir, '.npm-global');
          assert.equal(hybridSpec.spec.envAdditions?.npm_config_prefix, expectedUserPrefix);
          assert.equal(
            hybridSpec.spec.envAdditions?.npm_config_cache,
            path.posix.join(expectedUserPrefix, '.npm-cache'),
          );
          // sanitizeOnboardingActionEnv must replace inherited uppercase NPM_CONFIG_PREFIX cleanly
          const sanitized = sanitizeOnboardingActionEnv(
            { HOME: homeDir, PATH: hybridBin, NPM_CONFIG_PREFIX: hybridPrefix },
            { action: 'install', envAdditions: hybridSpec.spec.envAdditions },
          );
          assert.equal(sanitized.NPM_CONFIG_PREFIX, undefined);
          assert.equal(sanitized.npm_config_prefix, expectedUserPrefix);
        }

        // (b) User-owned writable `nvm` prefix: does NOT override `npm_config_prefix`
        const nvmHome = path.join(tmp, 'nvm-home');
        const nvmPrefix = path.join(nvmHome, '.nvm', 'versions', 'node', 'v24.12.0');
        const nvmBin = path.join(nvmPrefix, 'bin');
        fs.mkdirSync(nvmBin, { recursive: true });
        fs.mkdirSync(path.join(nvmPrefix, 'lib', 'node_modules'), { recursive: true });
        fs.writeFileSync(path.join(nvmBin, 'npm'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });

        const nvmSpec = resolveCliOnboardingActionSpec('cli-codex', 'install', {
          platform: process.platform,
          includeSystemDirs: false,
          env: { HOME: nvmHome, PATH: nvmBin },
        });
        assert.equal(nvmSpec.ok, true);
        if (nvmSpec.ok) {
          assert.equal(nvmSpec.spec.envAdditions?.npm_config_prefix, undefined);
          assert.equal(nvmSpec.spec.envAdditions?.npm_config_cache, undefined);
        }
      }

      // (c) Windows parity: default Windows npm uses native `%APPDATA%\npm` (never injects POSIX ~/.local or ~/.npm-global)
      const winNodeDir = path.join(tmp, 'win-nodejs');
      fs.mkdirSync(path.join(winNodeDir, 'node_modules', 'npm', 'bin'), { recursive: true });
      fs.writeFileSync(path.join(winNodeDir, 'node.exe'), '');
      fs.writeFileSync(path.join(winNodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'), '');
      fs.writeFileSync(
        path.join(winNodeDir, 'npm.cmd'),
        '@ECHO OFF\r\n"%~dp0\\node.exe" "%~dp0\\node_modules\\npm\\bin\\npm-cli.js" %*\r\n',
      );

      for (const winCli of ['cli-codex', 'cli-opencode'] as const) {
        const winSpec = resolveCliOnboardingActionSpec(winCli, 'install', {
          platform: 'win32',
          includeSystemDirs: false,
          env: {
            USERPROFILE: 'C:\\Users\\Ada',
            APPDATA: 'C:\\Users\\Ada\\AppData\\Roaming',
            PATH: winNodeDir,
            PATHEXT: '.EXE;.CMD;.PS1',
          },
        });
        assert.equal(winSpec.ok, true);
        if (winSpec.ok) {
          assert.equal(
            winSpec.spec.envAdditions?.npm_config_prefix,
            undefined,
            'Windows default must keep native %APPDATA%\\npm and never inject POSIX ~/.local or ~/.npm-global',
          );
        }
      }

      // Poisoned read-only `NPM_CONFIG_PREFIX` on Windows rescues to flat `%APPDATA%\npm` (no `\bin` subdir!)
      if (process.platform !== 'win32') {
        const roWinSys = path.join(tmp, 'ro-program-files-nodejs');
        fs.mkdirSync(roWinSys, { recursive: true });
        lockReadOnly(roWinSys);
        const winPlan = resolveNpmGlobalInstallPrefixPlan({
          npmBin: path.join(winNodeDir, 'npm.cmd'),
          npmPkg: '@openai/codex',
          cliId: 'cli-codex',
          platform: 'win32',
          includeSystemDirs: false,
          env: {
            USERPROFILE: 'C:\\Users\\Ada',
            APPDATA: 'C:\\Users\\Ada\\AppData\\Roaming',
            NPM_CONFIG_PREFIX: roWinSys,
          },
        });
        assert.equal(winPlan.npmConfigPrefix, 'C:\\Users\\Ada\\AppData\\Roaming\\npm');
        assert.equal(winPlan.binDir, 'C:\\Users\\Ada\\AppData\\Roaming\\npm');
        assert.equal(winPlan.binDir?.endsWith('\\bin'), false);
      }

      // (d) Missing-npm fallback command on Linux (runnable `xdg-open`) and macOS with Homebrew (`brew install node`)
      const emptyDir = path.join(tmp, 'empty-no-npm');
      fs.mkdirSync(emptyDir, { recursive: true });
      const linuxNoNpm = resolveCliOnboardingActionSpec('cli-codex', 'install', {
        platform: 'linux',
        includeSystemDirs: false,
        env: { HOME: emptyDir, PATH: emptyDir },
      });
      assert.equal(linuxNoNpm.ok, false);
      if (!linuxNoNpm.ok) {
        assert.equal(linuxNoNpm.fallbackCommand, 'xdg-open https://nodejs.org/');
      }

      if (process.platform !== 'win32') {
        const brewDir = path.join(tmp, 'brew-only-bin');
        fs.mkdirSync(brewDir, { recursive: true });
        fs.writeFileSync(path.join(brewDir, 'brew'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
        const macWithBrewNoNpm = resolveCliOnboardingActionSpec('cli-codex', 'install', {
          platform: 'darwin',
          includeSystemDirs: false,
          env: { HOME: emptyDir, PATH: brewDir },
        });
        assert.equal(macWithBrewNoNpm.ok, false);
        if (!macWithBrewNoNpm.ok) {
          assert.equal(macWithBrewNoNpm.fallbackCommand, 'brew install node');
        }
      }
    } finally {
      for (const dir of chmodDirs.reverse()) {
        try {
          fs.chmodSync(dir, 0o755);
        } catch {
          // ignore
        }
      }
    }
  });

  it('propagates caller AbortSignal to in-flight CLI model probes, keeps shared single-flight alive for remaining waiters, and does not poison cache', async () => {
    const tmp = makeTmpDir();
    let probeCalls = 0;
    let observedAborts = 0;
    let releaseSecond!: () => void;

    const prober: GatewayCliModelsProber = async (req) => {
      probeCalls += 1;
      const callNum = probeCalls;
      if (callNum === 1) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 10_000);
          timer.unref?.();
          req.signal?.addEventListener('abort', () => {
            observedAborts += 1;
            clearTimeout(timer);
            resolve();
          }, { once: true });
        });
        return null;
      }
      await new Promise<void>((resolve) => {
        releaseSecond = resolve;
      });
      return {
        ok: true,
        cliId: req.cliId,
        source: 'live',
        authState: 'authenticated',
        defaultModel: 'gpt-5.4-codex',
        models: [{ id: 'gpt-5.4-codex', isDefault: true, source: 'live' }],
      };
    };

    try {
      // 1. Sole waiter aborts -> underlying prober signal aborts immediately, cache stays unpoisoned
      const ac1 = new AbortController();
      const solePromise = resolveCliModelsCatalog({
        cliId: 'cli-codex',
        workspaceDir: tmp,
        env: { HOME: tmp },
        probeCliModels: prober,
        signal: ac1.signal,
      });
      await new Promise((r) => setTimeout(r, 10));
      ac1.abort();
      const soleRes = await solePromise;
      assert.equal(soleRes.timedOut, true);
      assert.equal(soleRes.note, '模型探测已取消');
      assert.equal(observedAborts, 1);

      // 2. Two shared waiters: first aborts, second still receives live result without aborting shared probe
      const ac2 = new AbortController();
      const pA = resolveCliModelsCatalog({
        cliId: 'cli-codex',
        workspaceDir: tmp,
        env: { HOME: tmp },
        probeCliModels: prober,
        signal: ac2.signal,
      });
      const pB = resolveCliModelsCatalog({
        cliId: 'cli-codex',
        workspaceDir: tmp,
        env: { HOME: tmp },
        probeCliModels: prober,
      });
      await new Promise((r) => setTimeout(r, 10));
      ac2.abort();
      const resA = await pA;
      assert.equal(resA.timedOut, true);
      assert.equal(resA.note, '模型探测已取消');
      assert.equal(observedAborts, 1, 'shared probe must stay alive while another waiter remains');
      releaseSecond();
      const resB = await pB;
      assert.equal(resB.source, 'live');
      assert.equal(resB.defaultModel, 'gpt-5.4-codex');
      assert.equal(probeCalls, 2);
    } finally {
      clearCliModelsCacheForTests(prober);
    }
  });
});

it('reports standalone Gemini CLI without executing or authorizing it as agy', async () => {
  const home = makeTmpDir();
  const marker = path.join(home, 'called');
  const ext = process.platform === 'win32' ? '.cmd' : '';
  writeExecFile(path.join(home, 'gemini' + ext), ext ? '@echo invoked > "%USERPROFILE%\\called"' : '#!/bin/sh\necho invoked > "$HOME/called"');
  const env = { HOME: home, USERPROFILE: home, PATH: home, PATHEXT: '.EXE;.CMD' };
  const opts = { env, includeSystemDirs: false, skipLocalModels: true };
  for (const rows of [scanCodingClis(opts), await scanCodingClisAsync(opts)]) {
    const agy = rows.find(c => c.id === 'agy')!;
    assert.equal(agy.found, false);
    assert.equal(agy.binaryPath, null);
    assert.match(agy.detectionNote!, /Gemini CLI.*agy/);
  }
  const rows = (await scanGatewayLocalTools(opts)).codingClis;
  assert.equal(rows.length, 1);
  assert.partialDeepStrictEqual(rows[0], {
    id: 'cli-antigravity', binaryPath: '', readiness: 'unsupported', credential: null,
  });
  assert.match(rows[0]!.note!, /Gemini CLI.*Antigravity CLI.*agy/);
  assert.equal(rows[0]!.ideDetected, undefined);
  assert.equal(fs.existsSync(marker), false);
  writeExecFile(path.join(home, 'agy' + ext), 'native');
  const installed = (await scanGatewayLocalTools({ ...opts, skipCliAuthProbe: true })).codingClis[0]!;
  assert.equal(installed.readiness, 'unknown');
  assert.doesNotMatch(installed.note ?? '', /Gemini CLI/);
});

it('isolates live preflight, disk and cross-workspace snapshots when CLI profiles change', async () => {
  const home = makeTmpDir();
  const binaryPath = writeExecFile(path.join(home, 'codex'), 'native');
  const env: NodeJS.ProcessEnv = { HOME: home, PATH: home, LEAF_SCAN_SKIP_SYSTEM_DIRS: '1' };
  const cachePath = path.join(home, 'cache.json');
  let calls = 0;
  const probeCliModels: GatewayCliModelsProber = async () => ({
    source: 'live', installationState: 'available', binaryPath,
    authState: ++calls === 1 ? 'authenticated' : 'unauthenticated',
    models: [{ id: 'model', source: 'live' }],
  });
  const opts = { cliId: 'cli-codex' as const, env, binaryPath, cachePath, probeCliModels };
  assert.equal((await resolveCliModelsCatalog(opts)).authState, 'authenticated');
  const disk = { ...opts, cwd: home, allowOtherCwds: true };
  assert.equal(readCliProbeDiskCache(disk).hit, true);
  for (const key of ['CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'XDG_CONFIG_HOME', 'GEMINI_HOME', 'AGY_HOME', 'GEMINI_CLI_HOME']) {
    const other = { ...env, [key]: path.join(home, 'different') };
    assert.equal(readCliProbeDiskCache({ ...disk, env: other }).hit, false, key);
  }
  env.CODEX_HOME = path.join(home, 'work profile');
  const second = await resolveCliModelsCatalog({ ...opts, preflight: true });
  assert.equal(second.authState, 'unauthenticated');
  assert.equal(calls, 2);
});

it('verifies a custom GEMINI_HOME via ACP even with a warm default account', { skip: process.platform === 'win32' }, async () => {
  const home = makeTmpDir();
  const binaryPath = writeExecFile(path.join(home, 'agy'), `#!${process.execPath}
const args = process.argv.slice(2);
if (args[0] === '--version') console.log('1.5.25');
else if (args[0] === 'models') console.log('gemini-default');
else if (args[0] === 'acp' && args.includes('--gemini-dir') &&
  args[args.indexOf('--gemini-dir') + 1] === process.env.GEMINI_HOME) {
  require('node:readline').createInterface({input:process.stdin}).on('line', line => {
    const {id,method} = JSON.parse(line);
    const result = method === 'initialize' ? { protocolVersion:1, agentCapabilities:{} }
      : { sessionId: 'work', configOptions: [{id:'model', name:'Model', type:'select',
          currentValue:'gemini-work', options:[{value:'gemini-work',name:'Work'}]}] };
    console.log(JSON.stringify({jsonrpc:'2.0',id,result}));
  });
} else process.exit(1);
`);
  const env = { HOME: home, PATH: home, LEAF_SCAN_SKIP_SYSTEM_DIRS: '1', LEAF_CLI_PROBE_CACHE_PATH: path.join(home, 'cache.json') };
  const opts = { cliId: 'cli-antigravity' as const, binaryPath, env };
  assert.equal((await resolveCliModelsCatalog(opts)).models[0]?.id, 'gemini-default');
  const custom = { ...env, GEMINI_HOME: path.join(home, 'work login') };
  const scan = await scanGatewayLocalTools({ env: custom, includeSystemDirs: false, skipLocalModels: true });
  assert.equal(scan.codingClis[0]?.readiness, 'unknown');
  const live = await resolveCliModelsCatalog({ ...opts, env: custom, preflight: true });
  assert.equal(live.authState, 'authenticated', JSON.stringify(live));
  assert.equal(live.models[0]?.id, 'gemini-work');
});

it('warms authorized standalone CLI catalogs on non-inline Gateway startup and renews stale disk entries', async () => {
  const dir = makeTmpDir();
  fs.mkdirSync(path.join(dir, '.codex'));
  const binDir = path.join(dir, 'bin');
  const codexBin = writeExecFile(path.join(binDir, process.platform === 'win32' ? 'codex.cmd' : 'codex'), 'native');
  const cachePath = path.join(dir, 'cli-probe-cache.json');
  const env: NodeJS.ProcessEnv = {
    HOME: dir,
    PATH: binDir,
    LEAF_DATA_DIR: dir,
    LEAF_CLI_PROBE_CACHE_PATH: cachePath,
    LEAF_SCAN_SKIP_SYSTEM_DIRS: '1',
  };
  let calls = 0;
  let nowMs = 1_000_000;
  const warmed = Promise.withResolvers<void>();
  const probeCliModels: GatewayCliModelsProber = async (req) => {
    calls += 1;
    warmed.resolve();
    return {
      ok: true,
      cliId: req.cliId,
      source: 'live',
      authState: 'authenticated',
      installationState: 'available',
      binaryPath: codexBin,
      defaultModel: 'gpt-5.4',
      models: [{ id: 'gpt-5.4', source: 'live', effortLevels: ['low', 'medium', 'high'] }],
    };
  };

  // 1. Non-inline GatewayServer startup warms installed CLI into disk cache asynchronously
  const stack = await startGatewayStack({
    dir,
    gatewayOptions: {
      env,
      probeCliModels,
      warmCliCatalogs: { initialDelayMs: 10, refreshIntervalMs: 60_000 },
    },
  });
  stacks.push(stack);
  await warmed.promise;
  // Wait briefly for disk cache commit after prober resolves
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    const disk = readCliProbeDiskCache<CliModelsProbeResult>({
      cliId: 'cli-codex',
      cwd: dir,
      binaryPath: codexBin,
      cachePath,
      env,
      allowOtherCwds: true,
    });
    if (disk.hit && disk.entry?.data.defaultModel === 'gpt-5.4') break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(calls, 1);
  const initialDisk = readCliProbeDiskCache<CliModelsProbeResult>({
    cliId: 'cli-codex',
    cwd: dir,
    binaryPath: codexBin,
    cachePath,
    env,
    allowOtherCwds: true,
  });
  assert.equal(initialDisk.hit, true);
  assert.equal(initialDisk.entry?.data.authState, 'authenticated');
  assert.equal(initialDisk.entry?.data.defaultModel, 'gpt-5.4');

  // 2. warmCliCatalogs skips fresh entries and renews stale (>5m) entries
  clearCliModelsCacheForTests(probeCliModels);
  assert.ok(
    writeCliProbeDiskCache({
      cliId: 'cli-codex',
      cwd: dir,
      binaryPath: codexBin,
      cachePath,
      env,
      now: () => nowMs,
      data: initialDisk.entry!.data,
    }).written,
  );
  await warmCliCatalogs({ env, cachePath, probeCliModels, now: () => nowMs + 60_000 });
  assert.equal(calls, 1, 'fresh cache must not re-probe');

  await warmCliCatalogs({ env, cachePath, probeCliModels, now: () => nowMs + DEFAULT_CLI_AUTH_CACHE_TTL_MS + 1 });
  assert.equal(calls, 2, 'stale (>5m) cache must trigger lightweight renewal');
});

it(
  'forwards local ambient API keys in local/desktop gateway probes, persists authenticated cli-probe-cache, and keeps seeded pools isolated',
  { skip: process.platform === 'win32' },
  async () => {
    const tmp = makeTmpDir('leaf-local-apikey-probe-');
    const binDir = path.join(tmp, 'bin');
    const dataDir = path.join(tmp, 'leaf-data');
    const cachePath = path.join(dataDir, 'cli-probe-cache.json');
    const dumpLogPath = path.join(tmp, 'codex-env-dump.jsonl');
    fs.mkdirSync(dataDir, { recursive: true });

    const localOpenAiKey = ['sk', 'local-codex-test-key'].join('-');
    const hostGhToken = ['gh', 'p_', 'hostTokenMustStrip'].join('');
    const fakeCodexScript = path.join(tmp, 'fake-local-codex.cjs');
    fs.writeFileSync(
      fakeCodexScript,
      [
        "const fs = require('node:fs');",
        "const readline = require('node:readline');",
        `fs.appendFileSync(${JSON.stringify(dumpLogPath)}, JSON.stringify({ argv: process.argv.slice(2), env: process.env }) + '\\n', 'utf8');`,
        'const args = process.argv.slice(2);',
        "if (args.includes('--version')) { process.stdout.write('codex-cli 0.179.0\\n'); process.exit(0); }",
        "if (args[0] === 'app-server' && args.includes('--help')) { process.stdout.write('Usage: codex app-server [OPTIONS]\\n'); process.exit(0); }",
        "if (args[0] === 'login' && args[1] === 'status') { process.stderr.write('Not logged in\\n'); process.exit(1); }",
        "if (args[0] === 'app-server') {",
        '  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });',
        "  rl.on('line', (line) => {",
        '    const trimmed = line.trim(); if (!trimmed) return;',
        '    let msg; try { msg = JSON.parse(trimmed); } catch { return; }',
        "    if (msg.method === 'initialize') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { serverInfo: { name: 'codex', version: '0.179.0' } } }) + '\\n');",
        "    else if (msg.method === 'model/list') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { data: [{ model: 'gpt-5.4-codex', displayName: 'GPT-5.4 Codex', isDefault: true }] } }) + '\\n');",
        "    else if (msg.method === 'config/read') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { config: {} } }) + '\\n');",
        '  }); return;',
        '}',
        'process.exit(0);',
      ].join('\n') + '\n',
      'utf8',
    );
    const codexBin = writeExecFile(
      path.join(binDir, 'codex'),
      `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fakeCodexScript)} "$@"\n`,
    );

    const localGatewayEnv: NodeJS.ProcessEnv = {
      LEAF_MODE: 'local',
      HOME: tmp,
      PATH: `${binDir}:/usr/bin:/bin`,
      LEAF_DATA_DIR: dataDir,
      LEAF_CLI_PROBE_CACHE_PATH: cachePath,
      LEAF_SCAN_SKIP_SYSTEM_DIRS: '1',
      OPENAI_API_KEY: localOpenAiKey,
      OPENAI_BASE_URL: 'https://proxy.example.test/v1',
      LEAF_GATEWAY_TOKEN: 'gw-secret-must-strip',
      GITHUB_TOKEN: hostGhToken,
      CLAUDE_CODE_SESSION_ID: 'nested-session-must-strip',
      CLAUDE_CODE_MESSAGING_TOKEN: 'nested-msg-must-strip',
    };

    const stack = await startGatewayStack({
      dir: tmp,
      gatewayOptions: { requireAuth: false, env: localGatewayEnv },
    });
    stacks.push(stack);
    const base = stack.baseUrl;

    const toolsRes = await fetchJson<{ codingClis: Array<{ id: string; readiness: string; credential: unknown }> }>(
      `${base}/api/onboarding/local-tools`,
    );
    const codexTool = toolsRes.body.codingClis.find((c) => c.id === 'cli-codex');
    assert.equal(codexTool?.readiness, 'ready');
    assert.ok(codexTool?.credential);

    const modelsRes = await postJson<CliModelsProbeResult>(`${base}/api/onboarding/cli-models`, {
      cliId: 'cli-codex',
      workspaceDir: tmp,
    });
    assert.equal(modelsRes.status, 200);
    assert.equal(modelsRes.body.authState, 'authenticated');
    assert.equal(modelsRes.body.source, 'live');
    assert.equal(fs.existsSync(cachePath), true);

    const disk = readCliProbeDiskCache<CliModelsProbeResult>({
      cliId: 'cli-codex',
      cwd: tmp,
      binaryPath: codexBin,
      cachePath,
      env: localGatewayEnv,
      allowOtherCwds: true,
    });
    assert.equal(disk.hit, true);
    assert.equal(disk.entry?.data.authState, 'authenticated');

    const records = fs
      .readFileSync(dumpLogPath, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { argv: string[]; env: Record<string, string> });
    const loginChecks = records.filter((r) => r.argv[0] === 'login' && r.argv[1] === 'status');
    assert.ok(loginChecks.length > 0, 'expected codex login status probe');
    for (const rec of records) {
      assert.equal(rec.env.OPENAI_API_KEY, localOpenAiKey);
      assert.equal(rec.env.OPENAI_BASE_URL, 'https://proxy.example.test/v1');
      assert.equal(rec.env.LEAF_GATEWAY_TOKEN, undefined);
      assert.equal(rec.env.GITHUB_TOKEN, undefined);
      assert.equal(rec.env.CLAUDE_CODE_SESSION_ID, undefined);
      assert.equal(rec.env.CLAUDE_CODE_MESSAGING_TOKEN, undefined);
    }

    // Seeded pool candidates must remain isolated from host ambient API keys even in local mode.
    const seedHome = path.join(tmp, 'seed-codex-pool');
    fs.mkdirSync(seedHome, { recursive: true });
    fs.writeFileSync(dumpLogPath, '', 'utf8');
    const poolRes = await probeOarCliModels({
      cliId: 'cli-codex',
      workspaceDir: tmp,
      env: { ...localGatewayEnv, LEAF_DELEGATE_CODEX_SEED_HOME: seedHome },
    });
    assert.equal(poolRes?.authState, 'unauthenticated');
    const poolRecords = fs
      .readFileSync(dumpLogPath, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { argv: string[]; env: Record<string, string> });
    assert.ok(poolRecords.length > 0);
    for (const rec of poolRecords) {
      assert.equal(rec.env.OPENAI_API_KEY, undefined, 'seeded pool probe must never inherit host OPENAI_API_KEY');
      assert.equal(rec.env.OPENAI_BASE_URL, undefined, 'seeded pool probe must never inherit host OPENAI_BASE_URL');
    }
  },
);

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  CLI_PROBE_DEFAULT_TIMEOUT_MS,
  CLI_PROBE_INSTALLATION_SUB_TIMEOUT_MS,
  CLI_PROBE_SLOW_CLI_TIMEOUT_MS,
  CLI_PROBE_SLOW_INSTALLATION_SUB_TIMEOUT_MS,
  DEFAULT_CLI_AUTH_CACHE_TTL_MS,
  DEFAULT_DYNAMIC_LAUNCHER_CACHE_TTL_MS,
  DEFAULT_NATIVE_BINARY_CACHE_TTL_MS,
  buildCliProbeTimeoutDiagnostics,
  computeBinaryFingerprint,
  getCliProbeProfile,
  getCuratedCliModels,
  getPassiveCliModelCatalog,
  invalidateCliProbeDiskCache,
  isCliProbeAuthCacheFresh,
  normalizeCliCatalogId,
  parseAgyModelsOutput,
  parseCodexPassiveModelToml,
  probeOfficialCliAuthStatusAsync,
  readCliProbeDiskCache,
  readPassiveCliDefaultModel,
  sanitizeCliModelId,
  scanCodingClis,
  writeCliProbeDiskCache,
} from '../src/index.ts';
import { makeTmpDir, writeExecutable, writeFile } from './helpers/tmp.ts';

const tmpDirs: string[] = [];

function createTrackedTmpDir(prefix: string): string {
  const dir = makeTmpDir(prefix);
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Node CLI passive model catalog, probe profiles & disk cache', () => {
  it('normalizes canonical and alias CLI IDs, rejects unsupported CLIs, and sanitizes model IDs', () => {
    assert.equal(normalizeCliCatalogId('claude'), 'cli-claude-code');
    assert.equal(normalizeCliCatalogId('cli-claude-code'), 'cli-claude-code');
    assert.equal(normalizeCliCatalogId('codex'), 'cli-codex');
    assert.equal(normalizeCliCatalogId('agy'), 'cli-antigravity');
    assert.equal(normalizeCliCatalogId('opencode'), 'cli-opencode');
    assert.equal(normalizeCliCatalogId('devin'), 'cli-devin');
    assert.equal(normalizeCliCatalogId('kimi'), 'cli-kimi');
    assert.equal(normalizeCliCatalogId('kimi-code'), 'cli-kimi');
    assert.equal(normalizeCliCatalogId('cli-kimi'), 'cli-kimi');
    assert.equal(normalizeCliCatalogId('pi'), 'cli-pi');
    assert.equal(normalizeCliCatalogId('pi-rpc'), 'cli-pi');
    assert.equal(normalizeCliCatalogId('cli-pi'), 'cli-pi');
    assert.equal(normalizeCliCatalogId('gemini'), null);
    assert.equal(normalizeCliCatalogId('opencli'), null);
    assert.equal(normalizeCliCatalogId(''), null);

    const parsed = parseCodexPassiveModelToml(
      [
        '# Codex config',
        'model = "gpt-5.3-codex" # comment',
        'model_reasoning_effort = "high"',
        'api_key = "sk-proj-' + 'super-secret-value-1234567890"',
        '',
        '[mcp_servers.github]',
        'model = "should-not-be-read-from-table"',
        'token = "ghp_' + 'secret1234567890"',
      ].join('\n'),
    );
    assert.equal(parsed.model, 'gpt-5.3-codex');
    assert.equal(parsed.effort, 'high');

    assert.equal(sanitizeCliModelId('claude-sonnet-4-5'), 'claude-sonnet-4-5');
    assert.equal(sanitizeCliModelId('openai/gpt-4.1'), 'openai/gpt-4.1');
    assert.equal(sanitizeCliModelId('qwen3:14b'), 'qwen3:14b');
    assert.equal(sanitizeCliModelId('sk-proj-' + '1234567890abcdef'), null);
    assert.equal(sanitizeCliModelId('AI' + 'zaSyD1234567890abcdef'), null);
    assert.equal(sanitizeCliModelId('ghp_' + '1234567890abcdef'), null);
    assert.equal(sanitizeCliModelId('model with spaces'), null);
    assert.equal(sanitizeCliModelId('model\n--evil'), null);
    assert.equal(sanitizeCliModelId(''), null);
  });

  it('reads L0 default models passively across CLIs without leaking secrets and handles malformed files fail-closed', () => {
    const homeDir = createTrackedTmpDir('leaf-passive-models-');
    writeFile(
      path.join(homeDir, '.codex', 'config.toml'),
      'model = "gpt-5.4-codex"\nmodel_reasoning_effort = "medium"\nopenai_api_key = "sk-live-secret-999"\n',
    );
    writeFile(
      path.join(homeDir, '.claude', 'settings.json'),
      JSON.stringify({ model: 'opus', apiKey: 'sk-ant-' + 'secret-999' }),
    );
    writeFile(
      path.join(homeDir, '.config', 'opencode', 'opencode.json'),
      JSON.stringify({ model: 'anthropic/claude-sonnet-4-5', provider: { secret: 'sk-secret' } }),
    );
    writeFile(path.join(homeDir, '.antigravity', 'config.json'), JSON.stringify({ model: 'gemini-3-pro' }));
    writeFile(path.join(homeDir, '.config', 'devin', 'config.json'), JSON.stringify({ defaultModel: 'swe-1.5' }));

    const env = { HOME: homeDir, XDG_CONFIG_HOME: path.join(homeDir, '.config') };

    const codex = getPassiveCliModelCatalog('cli-codex', { homeDir, env, platform: 'linux' })!;
    assert.equal(codex.configuredModel, 'gpt-5.4-codex');
    assert.equal(codex.configuredEffort, 'medium');
    assert.equal(codex.suggestedModels[0]?.id, 'gpt-5.4-codex');
    assert.equal(codex.suggestedModels[0]?.isDefault, true);
    assert.equal(codex.suggestedModels[0]?.source, 'local_config');
    assert.ok(codex.suggestedModels.some((m) => m.id === 'gpt-6.2-sol' && m.source === 'curated'));
    assert.ok(!JSON.stringify(codex).includes('sk-live-secret-999'));

    const claude = getPassiveCliModelCatalog('cli-claude-code', { homeDir, env, platform: 'linux' })!;
    assert.equal(claude.configuredModel, 'opus');
    assert.equal(claude.suggestedModels[0]?.id, 'opus');
    assert.equal(claude.suggestedModels[0]?.label, 'Claude Opus');
    assert.equal(claude.suggestedModels[0]?.isDefault, true);
    assert.equal(claude.suggestedModels[0]?.source, 'local_config');
    assert.equal(claude.suggestedModels.filter((m) => m.id === 'opus').length, 1);
    assert.ok(!JSON.stringify(claude).includes('sk-ant-' + 'secret-999'));

    const opencode = getPassiveCliModelCatalog('cli-opencode', { homeDir, env, platform: 'linux' })!;
    assert.equal(opencode.configuredModel, 'anthropic/claude-sonnet-4-5');
    assert.equal(opencode.suggestedModels[0]?.id, 'anthropic/claude-sonnet-4-5');
    assert.equal(opencode.suggestedModels[0]?.isDefault, true);
    assert.ok(!JSON.stringify(opencode).includes('sk-secret'));

    assert.equal(readPassiveCliDefaultModel('cli-antigravity', { homeDir, env, platform: 'linux' }).model, 'gemini-3-pro');
    assert.equal(readPassiveCliDefaultModel('cli-devin', { homeDir, env, platform: 'linux' }).model, 'swe-1.5');
    const agyCat = getPassiveCliModelCatalog('cli-antigravity', { homeDir, env, platform: 'linux' })!;
    assert.equal(agyCat.suggestedModels[0]?.id, 'gemini-3-pro');
    assert.equal(agyCat.suggestedModels[0]?.source, 'local_config');

    const kimiCatalog = getPassiveCliModelCatalog('cli-kimi', { homeDir: '/nonexistent-leaf-home', env: {} });
    const piCatalog = getPassiveCliModelCatalog('cli-pi', { homeDir: '/nonexistent-leaf-home', env: {} });
    assert.equal(kimiCatalog?.cliId, 'cli-kimi');
    assert.equal(kimiCatalog?.shortId, 'kimi');
    assert.equal(piCatalog?.cliId, 'cli-pi');
    assert.equal(piCatalog?.shortId, 'pi');

    // Malformed JSON/TOML and secret-polluted model fields fail closed
    const badHome = createTrackedTmpDir('leaf-bad-models-');
    writeFile(path.join(badHome, '.claude', 'settings.json'), '{not valid json');
    writeFile(path.join(badHome, '.codex', 'config.toml'), 'model = "sk-proj-' + 'leaked-secret"\n');
    assert.equal(readPassiveCliDefaultModel('claude', { homeDir: badHome, env: { HOME: badHome }, platform: 'linux' }).model, null);
    assert.equal(readPassiveCliDefaultModel('codex', { homeDir: badHome, env: { HOME: badHome }, platform: 'linux' }).model, null);

    // L2 curated presets exist for claude, codex, devin; agy uses live `agy models` (never retired gemini-2.5)
    assert.ok(getCuratedCliModels('cli-claude-code').some((m) => m.id === 'sonnet'));
    assert.ok(getCuratedCliModels('cli-codex').some((m) => m.id === 'gpt-6.2-sol'));
    assert.deepEqual(getCuratedCliModels('cli-antigravity'), []);
    assert.ok(getCuratedCliModels('cli-devin').some((m) => m.id === 'swe-2.1'));
  });

  it('attaches configuredModel and suggestedModels during passive scanCodingClis()', () => {
    const tmpRoot = createTrackedTmpDir('leaf-scan-models-');
    const binDir = path.join(tmpRoot, 'bin');
    writeExecutable(path.join(binDir, 'codex'), '#!/bin/sh\necho ok\n');
    writeExecutable(path.join(binDir, 'claude'), '#!/bin/sh\necho ok\n');
    writeFile(path.join(tmpRoot, '.codex', 'config.toml'), 'model = "gpt-5.3-codex"\n');

    const clis = scanCodingClis({
      homeDir: tmpRoot,
      platform: 'linux',
      env: { HOME: tmpRoot, PATH: binDir },
    });
    const codex = clis.find((c) => c.id === 'codex')!;
    assert.equal(codex.found, true);
    assert.equal(codex.configuredModel, 'gpt-5.3-codex');
    assert.equal(codex.suggestedModels?.[0]?.id, 'gpt-5.3-codex');
    assert.equal(codex.suggestedModels?.[0]?.isDefault, true);

    const claude = clis.find((c) => c.id === 'claude')!;
    assert.equal(claude.found, true);
    assert.equal(claude.configuredModel, null);
    assert.ok(claude.suggestedModels?.some((m) => m.id === 'sonnet' && m.source === 'curated'));
  });

  it('provides per-CLI probe profiles, phased diagnostics, and honest empty-preset timeout notes', () => {
    const agy = getCliProbeProfile('agy')!;
    assert.equal(agy.cliId, 'cli-antigravity');
    assert.equal(agy.defaultTimeoutMs, CLI_PROBE_SLOW_CLI_TIMEOUT_MS);
    assert.equal(agy.defaultTimeoutMs, 90_000);
    assert.equal(agy.installationSubTimeoutMs, CLI_PROBE_SLOW_INSTALLATION_SUB_TIMEOUT_MS);
    assert.equal(agy.installationSubTimeoutMs, 60_000);
    assert.equal(agy.isSlowStart, true);

    const claude = getCliProbeProfile('cli-claude-code')!;
    assert.equal(claude.defaultTimeoutMs, CLI_PROBE_DEFAULT_TIMEOUT_MS);
    assert.equal(claude.defaultTimeoutMs, 10_000);
    assert.equal(claude.installationSubTimeoutMs, CLI_PROBE_INSTALLATION_SUB_TIMEOUT_MS);
    assert.equal(claude.isSlowStart, false);
    assert.equal(getCliProbeProfile('unknown-cli'), null);

    const agyTimeout = buildCliProbeTimeoutDiagnostics('cli-antigravity', 90_000);
    assert.ok(agyTimeout.note.includes('1 GB'));
    assert.ok(agyTimeout.note.includes('IPv6'));
    assert.ok(agyTimeout.diagnosticHints.some((h) => h.includes('IPv6')));
    assert.ok(agyTimeout.diagnosticHints.some((h) => h.includes('agy acp --login')));

    const codexTimeout = buildCliProbeTimeoutDiagnostics('cli-codex', 10_000);
    assert.ok(codexTimeout.note.includes('超时'));
    assert.ok(codexTimeout.note.includes('当前展示常用模型预设'));
    assert.ok(codexTimeout.diagnosticHints.length >= 1);

    for (const emptyPresetCli of ['cli-opencode', 'cli-kimi', 'cli-pi'] as const) {
      const diag = buildCliProbeTimeoutDiagnostics(emptyPresetCli, 10_000);
      assert.ok(
        !diag.note.includes('当前展示常用模型预设'),
        `${emptyPresetCli} timeout note must not claim curated presets when list is empty: ${diag.note}`,
      );
    }
  });

  it('prefers exact cwd, then newest valid probe of the same CLI and executable only for capability reads', () => {
    const dir = createTrackedTmpDir('leaf-cross-cwd-');
    const binaryPath = path.join(dir, 'codex');
    writeExecutable(binaryPath, 'native');
    const opts = { cliId: 'cli-codex', binaryPath, cachePath: path.join(dir, 'cache.json') };
    for (const [cwd, ts] of [['exact', 1], ['newest', 3], ['older', 2], ['expired', 4]] as const) {
      assert.ok(writeCliProbeDiskCache({ ...opts, cwd, data: cwd, now: () => ts, ttlMs: ts === 4 ? 1 : 100 }).written);
    }
    const read = (cwd: string, allowOtherCwds = true, cliId = opts.cliId) =>
      readCliProbeDiskCache({ ...opts, cliId, cwd, allowOtherCwds, now: () => 5 }).entry?.data;
    assert.equal(read('exact'), 'exact');
    assert.equal(read('wt', false), undefined);
    assert.equal(read('wt'), 'newest');
    assert.equal(read('expired'), 'newest');
    assert.equal(read('wt', true, 'cli-claude-code'), undefined);
    fs.appendFileSync(binaryPath, 'upgrade');
    assert.equal(read('wt'), undefined);
  });

  it('computes executable fingerprints, persists 0600 disk cache with binary/TTL invalidation, rejects secrets, and enforces auth-cache freshness', () => {
    const tmp = createTrackedTmpDir('leaf-probe-cache-');

    // Binary fingerprint: native binary, symlink, POSIX shebang, Volta shim
    const nativeBin = path.join(tmp, 'agy');
    fs.writeFileSync(nativeBin, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00]), { mode: 0o755 });
    const symlinkBin = path.join(tmp, 'agy-link');
    fs.symlinkSync(nativeBin, symlinkBin);

    const fpNative = computeBinaryFingerprint(nativeBin, { platform: 'linux' })!;
    const fpLink = computeBinaryFingerprint(symlinkBin, { platform: 'linux' })!;
    assert.equal(fpNative.isDynamicLauncher, false);
    assert.equal(fpLink.realPath, fpNative.realPath);
    assert.equal(fpLink.key, fpNative.key);
    assert.equal(fpNative.key.split('|').length, 4);

    const shebangBin = path.join(tmp, 'codex-shebang');
    writeExecutable(shebangBin, '#!/usr/bin/env node\nconsole.log("hi")\n');
    assert.equal(computeBinaryFingerprint(shebangBin, { platform: 'linux' })?.isDynamicLauncher, true);

    const voltaDir = path.join(tmp, 'volta-shim');
    fs.mkdirSync(voltaDir, { recursive: true });
    const voltaBin = path.join(voltaDir, 'claude');
    fs.writeFileSync(voltaBin, Buffer.from([0x7f, 0x45, 0x4c, 0x46]), { mode: 0o755 });
    assert.equal(computeBinaryFingerprint(voltaBin, { platform: 'linux' })?.isDynamicLauncher, true);

    // Atomic 0600 disk cache persistence, hit, upgrade miss, dynamic TTL, secret rejection, invalidation
    const cachePath = path.join(tmp, 'cache', 'cli-probe-cache.json');
    let nowMs = 2_000_000;
    const payload = {
      ok: true,
      cliId: 'cli-antigravity',
      source: 'live',
      authState: 'authenticated',
      version: '1.5.32',
      defaultModel: 'gemini-3-pro',
      models: [{ id: 'gemini-3-pro', isDefault: true, source: 'live' }],
    };

    const writeRes = writeCliProbeDiskCache({
      cliId: 'cli-antigravity',
      cwd: tmp,
      binaryPath: nativeBin,
      data: payload,
      cachePath,
      platform: 'linux',
      now: () => nowMs,
    });
    assert.equal(writeRes.written, true);
    assert.equal(writeRes.expiresAt, nowMs + DEFAULT_NATIVE_BINARY_CACHE_TTL_MS);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(cachePath).mode & 0o777, 0o600);
    }

    nowMs += 60_000;
    const hit = readCliProbeDiskCache<typeof payload>({
      cliId: 'cli-antigravity',
      cwd: tmp,
      binaryPath: nativeBin,
      cachePath,
      platform: 'linux',
      now: () => nowMs,
    });
    assert.equal(hit.hit, true);
    assert.equal(hit.entry?.data.version, '1.5.32');
    assert.equal(hit.entry?.data.defaultModel, 'gemini-3-pro');

    // Modify binary size -> immediate miss
    fs.writeFileSync(nativeBin, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00, 0x99, 0xaa]), { mode: 0o755 });
    const missAfterUpgrade = readCliProbeDiskCache<typeof payload>({
      cliId: 'cli-antigravity',
      cwd: tmp,
      binaryPath: nativeBin,
      cachePath,
      platform: 'linux',
      now: () => nowMs,
    });
    assert.equal(missAfterUpgrade.hit, false);
    assert.notEqual(missAfterUpgrade.fingerprint?.key, hit.fingerprint?.key);

    // Dynamic launcher gets 5-minute TTL
    const shimWrite = writeCliProbeDiskCache({
      cliId: 'cli-codex',
      cwd: tmp,
      binaryPath: shebangBin,
      data: { model: 'gpt-5.3-codex' },
      cachePath,
      platform: 'linux',
      now: () => nowMs,
    });
    assert.equal(shimWrite.written, true);
    assert.equal(shimWrite.expiresAt, nowMs + DEFAULT_DYNAMIC_LAUNCHER_CACHE_TTL_MS);

    nowMs += DEFAULT_DYNAMIC_LAUNCHER_CACHE_TTL_MS + 1;
    assert.equal(
      readCliProbeDiskCache({
        cliId: 'cli-codex',
        cwd: tmp,
        binaryPath: shebangBin,
        cachePath,
        platform: 'linux',
        now: () => nowMs,
      }).hit,
      false,
    );

    // Fail-closed on secret-looking data
    const secretWrite = writeCliProbeDiskCache({
      cliId: 'cli-claude-code',
      cwd: tmp,
      binaryPath: nativeBin,
      data: { apiKey: 'sk-proj-' + 'supersecretvalue1234567890abcdef' },
      cachePath,
      platform: 'linux',
      now: () => nowMs,
    });
    assert.equal(secretWrite.written, false);

    // Invalidation removes entry
    writeCliProbeDiskCache({
      cliId: 'cli-antigravity',
      cwd: tmp,
      binaryPath: nativeBin,
      data: payload,
      cachePath,
      platform: 'linux',
      now: () => nowMs,
    });
    assert.equal(invalidateCliProbeDiskCache({ cliId: 'cli-antigravity', cachePath, platform: 'linux' }), true);
    assert.equal(
      readCliProbeDiskCache({
        cliId: 'cli-antigravity',
        cwd: tmp,
        binaryPath: nativeBin,
        cachePath,
        platform: 'linux',
        now: () => nowMs,
      }).hit,
      false,
    );

    // Short auth-cache freshness TTL independent of 24h binary fingerprint TTL
    assert.ok(DEFAULT_CLI_AUTH_CACHE_TTL_MS < DEFAULT_NATIVE_BINARY_CACHE_TTL_MS);
    const t0 = 1_750_000_000_000;
    assert.equal(isCliProbeAuthCacheFresh({ cachedAt: t0 }, t0 + 60_000), true);
    assert.equal(isCliProbeAuthCacheFresh({ cachedAt: t0 }, t0 + DEFAULT_CLI_AUTH_CACHE_TTL_MS + 1), false);
  });

  it('parseAgyModelsOutput aggregates effort-suffixed entries into base models with effortLevels and probeOfficialCliAuthStatusAsync preserves them', async () => {
    const parsed = parseAgyModelsOutput(
      [
        'ID\tNAME',
        'gemini-4-neon-high\tGemini Neon (High)',
        'gemini-4-neon-xhigh\tGemini Neon (Extra High)',
        'gemini-4-neon-low\tGemini Neon (Low)',
        'claude-opus-5-5-high\tClaude Opus 5.5 (High)',
        '  gemini-4-carbon-medium    Gemini Carbon (Medium)',
        'gemini-pro-orchestrator-neon',
        'sk-secret-token\tShould Be Rejected',
        'ok',
      ].join('\n'),
    );
    assert.deepEqual(parsed, [
      { id: 'gemini-4-neon', label: 'Gemini Neon', source: 'live', effortLevels: ['low', 'high', 'xhigh'] },
      { id: 'claude-opus-5-5', label: 'Claude Opus 5.5', source: 'live', effortLevels: ['high'] },
      { id: 'gemini-4-carbon', label: 'Gemini Carbon', source: 'live', effortLevels: ['medium'] },
      { id: 'gemini-pro-orchestrator-neon', source: 'live' },
    ]);

    const probed = await probeOfficialCliAuthStatusAsync('agy', '/usr/local/bin/agy', {
      homeDir: createTrackedTmpDir('leaf-agy-probe-'),
      env: {},
      platform: 'linux',
      cliAuthProbe: () => ({
        exitCode: 0,
        stdout: 'gemini-4-neon-high\tGemini Neon (High)\nclaude-opus-5-5-high\tClaude Opus 5.5 (High)\n',
        stderr: 'Fetching available models...\n',
      }),
    });
    assert.equal(probed.status, 'authenticated');
    assert.deepEqual(probed.models, [
      { id: 'gemini-4-neon', label: 'Gemini Neon', source: 'live', effortLevels: ['high'] },
      { id: 'claude-opus-5-5', label: 'Claude Opus 5.5', source: 'live', effortLevels: ['high'] },
    ]);
  });

  it('combines defaultProvider and defaultModel for Pi settings.json without double-prefixing or leaking secrets', () => {
    const tmp = createTrackedTmpDir('leaf-pi-default-provider-');
    const settingsPath = path.join(tmp, '.pi', 'agent', 'settings.json');
    writeFile(settingsPath, JSON.stringify({ defaultProvider: 'kimi-coding', defaultModel: 'kimi-for-coding' }));
    assert.equal(
      readPassiveCliDefaultModel('pi', { homeDir: tmp, env: { HOME: tmp }, platform: 'linux' }).model,
      'kimi-coding/kimi-for-coding',
    );

    // Already provider-qualified defaultModel must not be double-prefixed
    writeFile(
      settingsPath,
      JSON.stringify({ defaultProvider: 'kimi-coding', defaultModel: 'kimi-coding/kimi-for-coding' }),
    );
    assert.equal(
      readPassiveCliDefaultModel('pi', { homeDir: tmp, env: { HOME: tmp }, platform: 'linux' }).model,
      'kimi-coding/kimi-for-coding',
    );

    // Secret-like defaultProvider must be rejected cleanly
    const fakeSecretPrefix = 'sk-' + 'secret-provider';
    writeFile(settingsPath, JSON.stringify({ defaultProvider: fakeSecretPrefix, defaultModel: 'kimi-for-coding' }));
    assert.equal(
      readPassiveCliDefaultModel('pi', { homeDir: tmp, env: { HOME: tmp }, platform: 'linux' }).model,
      'kimi-for-coding',
    );
  });

  it('honors custom CLAUDE_CONFIG_DIR, OPENCODE_CONFIG_DIR, AGY_HOME, and GEMINI_HOME when reading passive default models', () => {
    const tmp = createTrackedTmpDir('leaf-custom-cli-model-dirs-');
    const homeDir = path.join(tmp, 'home');
    const customClaudeDir = path.join(tmp, 'custom-claude');
    const customOpenCodeDir = path.join(tmp, 'custom-opencode');
    const customAgyHome = path.join(tmp, 'custom-agy');
    const customGeminiHome = path.join(tmp, 'custom-gemini');

    // Put distinct fallback models under default home dirs so we prove custom env dirs win
    writeFile(path.join(homeDir, '.claude', 'settings.json'), JSON.stringify({ model: 'haiku' }));
    writeFile(path.join(customClaudeDir, 'settings.json'), JSON.stringify({ model: 'claude-opus-4-6' }));

    writeFile(
      path.join(homeDir, '.config', 'opencode', 'opencode.json'),
      JSON.stringify({ model: 'default/model' }),
    );
    writeFile(
      path.join(customOpenCodeDir, 'opencode.json'),
      JSON.stringify({ model: 'openai/gpt-5.4' }),
    );

    writeFile(path.join(homeDir, '.antigravity', 'config.json'), JSON.stringify({ model: 'fallback-agy' }));
    writeFile(path.join(customAgyHome, 'config.json'), JSON.stringify({ model: 'gemini-4-neon-high' }));
    writeFile(
      path.join(customGeminiHome, 'antigravity-cli', 'config.json'),
      JSON.stringify({ model: 'gemini-4-carbon-high' }),
    );

    const envWithAgyHome = {
      HOME: homeDir,
      CLAUDE_CONFIG_DIR: customClaudeDir,
      OPENCODE_CONFIG_DIR: customOpenCodeDir,
      AGY_HOME: customAgyHome,
    };
    assert.equal(
      readPassiveCliDefaultModel('claude', { homeDir, env: envWithAgyHome, platform: 'linux' }).model,
      'claude-opus-4-6',
    );
    assert.equal(
      readPassiveCliDefaultModel('opencode', { homeDir, env: envWithAgyHome, platform: 'linux' }).model,
      'openai/gpt-5.4',
    );
    assert.equal(
      readPassiveCliDefaultModel('agy', { homeDir, env: envWithAgyHome, platform: 'linux' }).model,
      'gemini-4-neon-high',
    );

    // When AGY_HOME is unset, GEMINI_HOME/antigravity-cli/config.json takes precedence over ~/.antigravity
    const envWithGeminiHome = {
      HOME: homeDir,
      GEMINI_HOME: customGeminiHome,
    };
    assert.equal(
      readPassiveCliDefaultModel('agy', { homeDir, env: envWithGeminiHome, platform: 'linux' }).model,
      'gemini-4-carbon-high',
    );
  });
});

it('keeps empty custom profiles separate from fallback models and signed-in data homes', async () => {
  const home = createTrackedTmpDir('leaf-profiles-');
  const custom = path.join(home, 'empty');
  const base = { HOME: home, LEAF_DATA_DIR: home };
  writeFile(path.join(home, '.codex', 'config.toml'), 'model = "old"');
  writeFile(path.join(home, '.claude', 'settings.json'), '{"model":"old"}');
  writeFile(path.join(home, '.gemini', 'antigravity-cli', 'config.json'), '{"model":"old"}');
  for (const [cli, key] of [['codex', 'CODEX_HOME'], ['claude', 'CLAUDE_CONFIG_DIR'], ['agy', 'GEMINI_HOME']] as const) {
    fs.mkdirSync(path.join(home, cli + '-home'));
    const env = { ...base, [key]: custom };
    assert.equal(readPassiveCliDefaultModel(cli, { env: base }).model, 'old');
    assert.equal(readPassiveCliDefaultModel(cli, { env }).model, null);
    const result = await probeOfficialCliAuthStatusAsync(cli, cli, {
      env, homeDir: home, platform: process.platform,
      cliAuthProbe: req => req.env[key] === custom
        ? { exitCode: 1, stdout: 'Not logged in', stderr: '' }
        : { exitCode: 0, stdout: 'Logged in', stderr: '' },
    });
    assert.equal(result.status, cli === 'agy' ? 'unknown' : 'unauthenticated');
  }
  writeFile(path.join(custom, 'opencode', 'opencode.json'), '{"model":"work/model"}');
  assert.equal(readPassiveCliDefaultModel('opencode', { env: { ...base, XDG_CONFIG_HOME: custom } }).model, 'work/model');
  writeFile(path.join(custom, 'antigravity-cli', 'config.json'), '{"model":"gemini-work"}');
  assert.equal(readPassiveCliDefaultModel('agy', { env: { ...base, GEMINI_CLI_HOME: custom } }).model, 'gemini-work');
});

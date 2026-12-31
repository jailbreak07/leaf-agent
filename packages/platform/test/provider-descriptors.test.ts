import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  billingProviderId, cliLoginCommand, cliModelPrefixes, codingCliByImportId, defaultDrivers, doctorOrder, driverOrder, familyOrder,
  isApiOrLocalRuntime, isLocalModelId, isLocalModelPlaceholderKey,
  listApiPresets, listCliDescriptors, localModelById, localModelByLegacyCli, localModelByPlaceholder, localModelByPort, localModelByRuntime, localModels,
  matchOfficialProviderHost, matchVendorEnvRule, matchesHostSuffix, providerAliases,
  providerDescriptors, resolveProviderAlias, scanOrder, storageKinds, storageProfiles, storageProviderEnvSpecs, vendorEnvRules,
  type CompatibleApiProfile, type VendorEnvRule,
} from '@leaf/platform/provider-descriptors';
import { OFFICIAL_PROVIDER_DEFAULT_MODELS, OFFICIAL_PROVIDER_HOSTS } from '../src/desktop-contracts/official-provider-defaults.ts';
import {
  buildProviderKeyPayload,
  inferVerifyProviderKind,
  mapCodingCliIdToRuntime,
  migrateLegacyCodingCliImports,
  normalizeLocalModelOpenAiBaseUrl,
  resolvePrimaryCodingCliRuntime,
} from '../src/desktop-contracts/onboarding-probe.ts';
import {
  normalizeCanonicalProviderKey,
  originsMatchForKeyInheritance,
  providerKeyDisplay,
  validateProviderBaseUrl,
} from '../src/provider-keys-store.ts';
import { defaultLocalProvider, inferLoopbackLocalModelRuntime, normalizeOpenAiBaseUrl, validateProviderApiKeyEnv } from '../src/provider-url.ts';
import { AMBIENT_PROVIDER_API_KEYS } from '../src/security-policy.ts';
import { findBlockedProbeAddressReason, findBlockedProviderAddressReason } from '../src/ssrf.ts';
import { stripApiModelPrefix } from '../src/model-effort.ts';
import { defaultOfficialApiModel, normalizeCanonicalEngineKey, parseApiTargetSpec, turnBillingMode } from '../src/turn-target.ts';

describe('provider catalog', () => {
  it('has one identity per kind and no conflicting aliases within an input domain', () => {
    const seen = new Set<string>();
    function unique(domain: string, values: readonly string[]) {
      for (const value of values) {
        const key = `${domain}:${value.trim().toLowerCase()}`;
        assert.ok(value && !seen.has(key), key);
        seen.add(key);
      }
    }
    for (const row of providerDescriptors) {
      unique(row.kind, [row.id]);
      assert.ok(Object.isFrozen(row));
      if ('aliasesByInput' in row) {
        for (const [domain, aliases] of Object.entries(row.aliasesByInput)) unique(domain, aliases);
      }
      if ('modelPrefixes' in row) unique('cliPrefix', Object.keys(row.modelPrefixes));
      if ('env' in row) unique('env', row.env.names);
      if ('runtimeId' in row) {
        for (const input of ['runtimeId', 'desktopRuntime', 'port'] as const) unique(input, [row[input]]);
      }
    }
    assert.ok(seen.has('cli:gemini') && seen.has('api_profile:gemini'));
    assert.deepEqual(storageKinds, ['openai', 'anthropic', 'gemini', 'custom']);
    assert.deepEqual(storageProfiles.map(row => row.storageKind), storageKinds);
    assert.ok(Object.isFrozen(providerDescriptors) && Object.isFrozen(providerAliases.apiTarget));
    assert.ok(Object.isFrozen(localModels[1].aliasesByInput.providerKeys));
  });

  it('keeps family, scan, default driver and unified doctor orders independent', () => {
    const scanned = ['claude', 'codex', 'agy', 'opencode', 'devin', 'kimi', 'pi'];
    assert.deepEqual(familyOrder, ['agy', 'codex', 'claude', 'opencode', 'devin', 'kimi', 'pi']);
    assert.deepEqual(scanOrder, scanned);
    assert.deepEqual(doctorOrder, [...scanned, 'ollama', 'lmstudio']);
    assert.deepEqual(driverOrder, ['claude', 'codex', 'gemini', 'agy', 'ollama', 'lmstudio', 'cursor']);
    assert.deepEqual(defaultDrivers.map(row => row.driverOrder), [1, 2, 3, 4, 5, 6, 7]);
    assert.deepEqual(listCliDescriptors('family').map(row => row.id), familyOrder);
    assert.deepEqual(listCliDescriptors('doctor').map(row => row.id), scanned);
    assert.deepEqual(listCliDescriptors('scan').map(row => row.scanOrder), [1, 2, 3, 4, 5, 6, 7]);
    assert.deepEqual(listCliDescriptors('scan').map(row => row.authStrategy), scanned);
    assert.deepEqual(listCliDescriptors('scan').map(row => row.binaryName), scanned);
    assert.deepEqual(listCliDescriptors('scan').map(row => row.catalogId), [
      'cli-claude-code', 'cli-codex', 'cli-antigravity', 'cli-opencode', 'cli-devin', 'cli-kimi', 'cli-pi',
    ]);
    assert.deepEqual(listCliDescriptors('driver').map(row => [
      row.id, row.executeAdapter, row.sandboxModes, row.supportsSessionResume,
    ]), [
      ['claude', 'claude', ['full_access'], true],
      ['codex', 'codex', ['read_only', 'workspace_write', 'full_access'], true],
      ['gemini', 'gemini', ['full_access'], false],
      ['agy', 'agy', ['full_access'], true],
    ]);
    for (const row of providerDescriptors) {
      if ('executeAdapter' in row) assert.ok(['claude', 'codex', 'gemini', 'agy'].includes(row.id));
      if ('catalogId' in row) {
        assert.equal(codingCliByImportId(row.catalogId), row);
        assert.equal(cliModelPrefixes[row.runtimeMode]?.cli, row.id);
        assert.equal(billingProviderId(row.runtimeMode), row.id);
      }
    }
    assert.deepEqual(listCliDescriptors('scan').filter(row => 'fallbackBinaryNames' in row)
      .map(row => [row.id, row.fallbackBinaryNames]), [['kimi', ['kimi-code']]]);
    assert.deepEqual(listCliDescriptors('scan').map(row => [row.id, row.binEnvKeys[0]]), [
      ['claude', 'LEAF_CLAUDE_BIN'],
      ['codex', 'LEAF_CODEX_BIN'],
      ['agy', 'LEAF_AGY_BIN'],
      ['opencode', 'LEAF_OPENCODE_BIN'],
      ['devin', 'LEAF_DEVIN_BIN'],
      ['kimi', 'LEAF_KIMI_BIN'],
      ['pi', 'LEAF_PI_BIN'],
    ]);
    assert.deepEqual(listCliDescriptors('scan').filter(row => 'companionIde' in row)
      .map(row => [row.id, row.companionIde]), [['agy', 'antigravity']]);
    assert.deepEqual(listCliDescriptors('scan').map(row => [row.id, cliLoginCommand(row)]), [
      ['claude', 'claude auth login'],
      ['codex', 'codex login'],
      ['agy', 'agy acp --login'],
      ['opencode', 'opencode auth login'],
      ['devin', 'devin auth login'],
      ['kimi', 'kimi login'],
      ['pi', 'pi auth login <provider>'],
    ]);
  });

  it('preserves provider storage, prefix, target, engine and verification namespaces', () => {
    const official = { openai: 'openai', anthropic: 'anthropic', gemini: 'gemini', google: 'gemini' };
    const slots = { ...official, custom: 'custom', 'openai-compatible': 'custom' };
    const common = { ...slots, ollama: 'custom', lmstudio: 'custom' };
    assert.deepEqual(providerAliases.apiEngine, { ...official, aistudio: 'gemini' });
    assert.deepEqual(providerAliases.settingsSlot, { ...common, lm_studio: 'custom' });
    assert.deepEqual(providerAliases.apiTarget, { ...common, 'lm-studio': 'custom' });
    assert.deepEqual(providerAliases.modelPrefix, { ...common, aistudio: 'gemini', lm_studio: 'custom' });
    assert.deepEqual(providerAliases.providerKeys, { ...providerAliases.modelPrefix, 'lm-studio': 'custom' });
    assert.deepEqual(providerAliases.gatewayVerify, {
      ...slots, ollama: 'ollama', lmstudio: 'lmstudio', lm_studio: 'lmstudio', 'lm-studio': 'lmstudio',
    });
    for (const input of ['apiEngine', 'providerKeys', 'settingsSlot', 'apiTarget', 'modelPrefix', 'gatewayVerify'] as const) {
      for (const raw of ['rt-lmstudio', 'cli-ollama', 'deepseek', 'constructor', '__proto__', 'unknown']) {
        assert.equal(resolveProviderAlias(input, raw), undefined);
      }
    }
  });

  it('keeps receipt IDs and remote CLI exemptions narrower than desktop and billing aliases', () => {
    for (const id of ['ollama', 'lmstudio']) {
      assert.equal(isLocalModelId(id), true);
      assert.equal(isApiOrLocalRuntime(id), true);
    }
    assert.equal(isLocalModelId('api'), false);
    assert.equal(isApiOrLocalRuntime('api'), true);
    for (const id of [
      'lm_studio', 'lm-studio', 'rt-ollama', 'rt-lmstudio', 'cli-ollama', 'local', 'OLLAMA', ' ollama ',
      'codex', 'codex-cli', 'claude', 'openai', 'openai-compatible', 'custom', 'vllm', 'default', 'unknown',
    ]) {
      assert.equal(isLocalModelId(id), false, id);
      assert.equal(isApiOrLocalRuntime(id), false, id);
    }
    for (const id of ['local', 'ollama', 'lmstudio', 'lm_studio', 'lm-studio']) {
      assert.equal(turnBillingMode('api:' + id + '/model', {}), 'local_free', id);
    }
    for (const id of ['rt-ollama', 'rt-lmstudio', 'cli-ollama', 'openai', 'custom', 'openai-compatible', 'vllm']) {
      assert.equal(turnBillingMode('api:' + id + '/model', {}), undefined, id);
    }
    assert.equal(turnBillingMode('delegate:codex/gpt-5', {}), 'subscription_estimated');
    assert.equal(turnBillingMode('codex-cli', { OPENAI_API_KEY: 'test' }), 'billed');
    assert.equal(turnBillingMode('api:codex/gpt-5', {}), 'billed');
  });

  it('exposes exact local scan, native listing, invocation, compatibility and desktop identities', () => {
    assert.deepEqual(localModels.map(row => [
      row.id, row.desktopRuntime, row.runtimeId, row.hostEnv, row.defaultOrigin, row.modelsPath,
      row.listKey, row.modelField, row.invokeStrategy, row.verifyKind, row.storageKind, row.aliasesByInput.placeholder,
    ]), [
      ['ollama', 'ollama', 'rt-ollama', 'OLLAMA_HOST', 'http://127.0.0.1:11434', '/api/tags',
        'models', 'name', 'ollama', 'ollama', 'custom', ['ollama']],
      ['lmstudio', 'lm_studio', 'rt-lmstudio', 'LMSTUDIO_HOST', 'http://127.0.0.1:1234', '/v1/models',
        'data', 'id', 'lmstudio', 'lmstudio', 'custom', ['lm-studio']],
    ]);
    for (const row of localModels) {
      assert.equal(localModelByRuntime(row.desktopRuntime), row);
      assert.equal(localModelByPort(new URL(row.defaultOrigin).port), row);
      assert.equal(row.baseUrl, `${row.defaultOrigin}/v1`);
      assert.deepEqual(row.sandboxModes, ['read_only']);
    }
    for (const raw of ['rt-lmstudio', 'lm-studio', 'lmstudio', 'other']) assert.equal(localModelByRuntime(raw), undefined);
    assert.equal(localModelByPort('9999'), undefined);
    assert.equal(localModelById('ollama')?.runtimeId, 'rt-ollama');
    assert.equal(localModelById('lmstudio')?.desktopRuntime, 'lm_studio');
    assert.equal(localModelById('lm_studio'), undefined);
    assert.equal(localModelByPlaceholder('ollama')?.id, 'ollama');
    assert.equal(localModelByPlaceholder('lm-studio')?.id, 'lmstudio');
    assert.equal(localModelByPlaceholder('lmstudio'), undefined);
    assert.equal(isLocalModelPlaceholderKey('lm-studio'), true);
    assert.equal(isLocalModelPlaceholderKey('real-key'), false);
    assert.equal(localModelByLegacyCli('CLI-OLLAMA')?.runtimeId, 'rt-ollama');
    assert.equal(localModelByLegacyCli('cli-codex'), undefined);
  });

  it('preserves official slots and the two preset lists without surfacing env-only profiles', () => {
    const settings = listApiPresets('settings');
    const onboarding = listApiPresets('onboarding');
    assert.deepEqual(settings.map(row => row.id), ['deepseek', 'dashscope', 'zhipu', 'moonshot', 'volcengine', 'ollama', 'lmstudio']);
    assert.deepEqual(onboarding.slice(3), settings);
    assert.deepEqual(onboarding.slice(0, 3).map(row => row.id), ['openai', 'anthropic', 'gemini']);
    assert.deepEqual(onboarding.map(row => [row.protocol, row.verifyKind, row.baseUrl, row.recommendedModels]), [
      ['openai', 'openai', `https://${OFFICIAL_PROVIDER_HOSTS.openai}/v1`, ['gpt-6.2-sol', 'gpt-6.3-astra', 'gpt-6-luna']],
      ['anthropic', 'anthropic', `https://${OFFICIAL_PROVIDER_HOSTS.anthropic}`, ['claude-sonnet-5-6', 'claude-opus-5-6', 'claude-haiku-5-5']],
      ['openai', 'gemini', `https://${OFFICIAL_PROVIDER_HOSTS.gemini}/v1beta/openai`, ['gemini-3.8-flash', 'gemini-4-neon', 'gemini-4-carbon']],
      ['openai', 'openai', 'https://api.deepseek.com/v1', ['deepseek-flash', 'deepseek-v4-pro']],
      ['openai', 'openai', 'https://dashscope.aliyuncs.com/compatible-mode/v1', ['qwen-plus', 'qwen3.8-max', 'qwen3-coder-plus']],
      ['openai', 'openai', 'https://open.bigmodel.cn/api/paas/v4', ['glm-5.4', 'glm-5.3-flash']],
      ['openai', 'openai', 'https://api.moonshot.cn/v1', ['kimi-k3.1-pro', 'kimi-k3.2-flash']],
      ['openai', 'openai', 'https://ark.cn-beijing.volces.com/api/v3', ['doubao-seed-2.1-pro', 'doubao-seed-2.1-turbo']],
      ['openai', 'ollama', 'http://127.0.0.1:11434/v1', []],
      ['openai', 'lmstudio', 'http://127.0.0.1:1234/v1', []],
    ]);
    for (const row of onboarding) {
      if ('defaultModel' in row) {
        assert.equal(row.defaultModel, OFFICIAL_PROVIDER_DEFAULT_MODELS[row.id]);
        assert.equal(row.preferredModels[0], row.defaultModel);
      } else assert.equal(row.storageKind, 'custom');
    }
  });

  it('matches all 33 vendor environment rules in order with only the Gateway Gemini suffix difference', () => {
    const common: readonly [string, readonly string[]][] = [
      ['OPENROUTER', ['openrouter.ai']],
      ['DEEPSEEK', ['deepseek.com']],
      ['MOONSHOT', ['moonshot.cn', 'moonshot.ai']],
      ['ZHIPU', ['bigmodel.cn', 'zhipuai.cn']],
      ['ZHIPUAI', ['bigmodel.cn', 'zhipuai.cn']],
      ['DASHSCOPE', ['aliyuncs.com']],
      ['MINIMAX', ['minimax.chat', 'minimaxi.com', 'minimax.io']],
      ['XAI', ['x.ai']],
      ['MISTRAL', ['mistral.ai']],
      ['GROQ', ['groq.com']],
      ['TOGETHER', ['together.xyz']],
      ['FIREWORKS', ['fireworks.ai']],
      ['COHERE', ['cohere.com', 'cohere.ai']],
      ['PERPLEXITY', ['perplexity.ai']],
      ['SILICONFLOW', ['siliconflow.cn', 'siliconflow.com']],
      ['VOLCENGINE', ['volces.com', 'volcengine.com']],
      ['ARK', ['volces.com', 'volcengine.com']],
      ['BAIDU', ['baidubce.com']],
      ['QIANFAN', ['baidubce.com']],
      ['HUNYUAN', ['tencentcloudapi.com', 'hunyuan.cloud.tencent.com']],
      ['CEREBRAS', ['cerebras.ai']],
      ['SAMBANOVA', ['sambanova.ai']],
      ['NOVITA', ['novita.ai']],
      ['HUGGINGFACE', ['huggingface.co']],
      ['HF_INFERENCE', ['huggingface.co']],
    ];
    for (const surface of ['gateway', 'cli', 'runner'] as const) {
      const expected: VendorEnvRule[] = [
        { envPrefix: 'OPENAI_API_KEY', officialKind: 'openai', allowedHostSuffixes: ['openai.com'], baseUrlEnvs: ['OPENAI_BASE_URL'] },
        { envPrefix: 'ANTHROPIC_API_KEY', officialKind: 'anthropic', allowedHostSuffixes: ['anthropic.com'], baseUrlEnvs: ['ANTHROPIC_BASE_URL'] },
        ...['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY'].map(envPrefix => ({
          envPrefix, officialKind: 'gemini' as const, baseUrlEnvs: ['GEMINI_BASE_URL'],
          allowedHostSuffixes: surface === 'gateway' ? [OFFICIAL_PROVIDER_HOSTS.gemini] : [],
        })),
        ...common.map(([vendor, allowedHostSuffixes]) => ({ envPrefix: `${vendor}_API_KEY`, allowedHostSuffixes })),
        { envPrefix: 'OLLAMA_API_KEY', allowedHostSuffixes: ['ollama.com'], allowLoopback: true },
        { envPrefix: 'LMSTUDIO_API_KEY', allowedHostSuffixes: [], allowLoopback: true },
        { envPrefix: 'VLLM_API_KEY', allowedHostSuffixes: [], allowLoopback: true },
      ];
      const rules = vendorEnvRules(surface);
      assert.equal(rules.length, 33);
      assert.deepEqual(rules, expected, surface);
      for (const { envPrefix } of rules) {
        assert.ok(AMBIENT_PROVIDER_API_KEYS.has(envPrefix), envPrefix);
        assert.ok(validateProviderApiKeyEnv(envPrefix).ok);
        assert.ok(validateProviderApiKeyEnv(`${envPrefix}_2`).ok);
        assert.ok(!validateProviderApiKeyEnv(`${envPrefix}_2_3`).ok);
      }
    }
  });

  it('projects one compatible profile into both UIs and all three origin policies without adding a slot or alias', () => {
    const profile = {
      kind: 'api_profile', id: 'sample', label: 'Sample', storageKind: 'custom', presetOrder: 11,
      verifyKind: 'openai', protocol: 'openai', baseUrl: 'https://sample.example/v1', recommendedModels: ['sample-model'],
      env: { names: ['SAMPLE_API_KEY'], allowedHostSuffixes: ['sample.example'] },
    } as const satisfies CompatibleApiProfile;
    const extended = [...providerDescriptors, profile];
    for (const surface of ['settings', 'onboarding'] as const) {
      assert.deepEqual(listApiPresets(surface, extended), [...listApiPresets(surface), profile]);
    }
    for (const surface of ['gateway', 'cli', 'runner'] as const) {
      assert.deepEqual(vendorEnvRules(surface, extended), [
        ...vendorEnvRules(surface), { envPrefix: 'SAMPLE_API_KEY', allowedHostSuffixes: ['sample.example'] },
      ]);
    }
    assert.equal(resolveProviderAlias('providerKeys', profile.id), undefined);
    assert.equal(validateProviderApiKeyEnv('SAMPLE_API_KEY_2').ok, false);
    assert.equal(storageKinds.length, 4);
  });

  it('keeps real consumers on the catalog for legacy CLI imports and alias routing', () => {
    assert.equal(mapCodingCliIdToRuntime(' CLI-KIMI '), 'kimi');
    assert.equal(mapCodingCliIdToRuntime('kimi-code'), 'kimi');
    assert.equal(mapCodingCliIdToRuntime('cli-ollama'), null);

    assert.deepEqual(migrateLegacyCodingCliImports({
      codingCliIds: [' cli-codex ', 'cli-ollama', 'cli-codex', 'unknown-cli'],
      primaryCodingCliId: ' cli-codex ',
      modelRuntimeIds: ['rt-ollama', ' rt-ollama '],
    }), {
      codingCliIds: ['cli-codex'],
      primaryCodingCliId: 'cli-codex',
      modelRuntimeIds: ['rt-ollama'],
      migratedLegacyOllamaCli: true,
    });
    assert.equal(resolvePrimaryCodingCliRuntime({ codingCliIds: ['cli-ollama'] }), null);
    assert.equal(resolvePrimaryCodingCliRuntime({ codingCliIds: ['cli-claude-code'] }), 'claude-cli');

    assert.deepEqual(parseApiTargetSpec('google/gemini-4-neon'), {
      provider: 'gemini', model: 'gemini-4-neon', actorModel: 'api:gemini/gemini-4-neon',
    });
    assert.deepEqual(parseApiTargetSpec('lm-studio/local-model'), {
      provider: 'custom', model: 'local-model', actorModel: 'api:custom/local-model',
    });
    assert.equal(normalizeCanonicalProviderKey('LM_STUDIO'), 'custom');
    assert.equal(normalizeCanonicalProviderKey('__proto__'), null);
    assert.equal(stripApiModelPrefix('api:google/gemini-4-neon', 'gemini'), 'gemini-4-neon');
    // The provider-key alias `lm-studio` intentionally remains distinct from the model-prefix alias `lm_studio`.
    assert.equal(stripApiModelPrefix('api:lm-studio/local-model', 'lmstudio'), 'lm-studio/local-model');
    assert.equal(stripApiModelPrefix('api:lm_studio/local-model', 'lmstudio'), 'local-model');
    assert.equal(normalizeCanonicalEngineKey('api:aistudio/gemini-4-neon'), 'api:gemini');
    assert.equal(normalizeCanonicalEngineKey('api:unknown/gemini-4-neon'), 'api:unknown');
  });

  it('does not invent official defaults for unknown pins or non-official origins', () => {
    assert.equal(defaultOfficialApiModel('openai'), OFFICIAL_PROVIDER_DEFAULT_MODELS.openai);
    assert.equal(defaultOfficialApiModel('openai', 'https://relay.example/v1'), undefined);
    assert.equal(defaultOfficialApiModel('custom'), undefined);
    assert.equal(parseApiTargetSpec('api:unknown/gemini-4-neon')?.actorModel, 'api:unknown/gemini-4-neon');
    assert.equal(parseApiTargetSpec('unknown/gemini-4-neon'), null);

    const custom = buildProviderKeyPayload({ baseUrl: 'https://relay.example/v1', protocol: 'openai' });
    assert.equal(custom.provider, 'custom');
    assert.equal(custom.model, undefined);
    assert.equal(custom.apiMode, 'chat');
    assert.equal(inferVerifyProviderKind('openai', 'https://relay.example/v1'), 'custom');
    assert.equal(inferVerifyProviderKind(undefined, 'https://api.openai.com/v1'), 'openai');
    assert.equal(inferVerifyProviderKind('gemini', `https://${OFFICIAL_PROVIDER_HOSTS.gemini}/v1beta/openai`), 'openai');
    assert.equal(originsMatchForKeyInheritance('openai', undefined, 'https://relay.example/v1', false), false);
    assert.equal(originsMatchForKeyInheritance('openai', undefined, `https://${OFFICIAL_PROVIDER_HOSTS.openai}/v1`, false), true);
  });

  it('keeps local URL inference and provider URL security aligned with SSRF policy', () => {
    assert.equal(defaultLocalProvider(new URL('http://127.0.0.1:11434')), 'ollama');
    assert.equal(defaultLocalProvider(new URL('http://127.0.0.1:9999')), undefined);
    assert.equal(normalizeOpenAiBaseUrl('http://127.0.0.1:11434/'), 'http://127.0.0.1:11434/v1');
    assert.equal(inferLoopbackLocalModelRuntime('http://localhost:1234/v1'), 'lmstudio');
    assert.equal(inferLoopbackLocalModelRuntime('http://localhost:9999/v1'), null);
    assert.equal(normalizeLocalModelOpenAiBaseUrl('', 'lm_studio'), 'http://127.0.0.1:1234/v1');
    assert.deepEqual(providerKeyDisplay('ollama', 'http://127.0.0.1:11434'), { keyless: true });
    assert.deepEqual(providerKeyDisplay('provider-token', 'https://relay.example/v1'), { keyFingerprint: '****oken' });

    const valid = validateProviderBaseUrl(' https://api.openai.com/v1/// ');
    assert.deepEqual(valid, { ok: true, normalized: 'https://api.openai.com/v1', isLoopback: false });
    assert.deepEqual(validateProviderBaseUrl('http://127.0.0.1:11434///'), {
      ok: true, normalized: 'http://127.0.0.1:11434', isLoopback: true,
    });
    for (const unsafe of [
      'ftp://api.openai.com/v1',
      'https://user:pass@relay.example/v1',
      'https://relay.example/v1?key=value',
      'https://relay.example/v1#fragment',
      'https://metadata.google.internal/',
      'http://169.254.169.254/',
    ]) {
      assert.equal(validateProviderBaseUrl(unsafe).ok, false, unsafe);
    }
    assert.equal(validateProviderBaseUrl('http://10.0.0.5/v1').ok, true);
    assert.ok(findBlockedProbeAddressReason('10.0.0.5'));
    assert.equal(findBlockedProviderAddressReason('10.0.0.5'), null);
    assert.ok(findBlockedProviderAddressReason('169.254.169.254'));
  });

  it('exposes storage provider env specs and official host matching without merging Gemini host policies', () => {
    assert.deepEqual(storageProviderEnvSpecs, {
      openai: {
        primaryKeyVars: ['OPENAI_API_KEY'],
        poolKeyVar: 'LEAF_OPENAI_KEYS',
        baseUrlVar: 'OPENAI_BASE_URL',
      },
      anthropic: {
        primaryKeyVars: ['ANTHROPIC_API_KEY'],
        poolKeyVar: 'LEAF_ANTHROPIC_KEYS',
        baseUrlVar: 'ANTHROPIC_BASE_URL',
      },
      gemini: {
        primaryKeyVars: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
        poolKeyVar: 'LEAF_GEMINI_KEYS',
        baseUrlVar: 'GEMINI_BASE_URL',
      },
      custom: {
        primaryKeyVars: ['LEAF_CUSTOM_GATEWAY_API_KEY'],
        fallbackKeyVars: ['OPENAI_API_KEY'],
        poolKeyVar: 'LEAF_CUSTOM_KEYS',
        baseUrlVar: 'LEAF_CUSTOM_GATEWAY_BASE_URL',
        fallbackBaseUrlVars: ['OPENAI_BASE_URL'],
      },
    });
    assert.ok(Object.isFrozen(storageProviderEnvSpecs));
    assert.equal(matchOfficialProviderHost('api.openai.com'), 'openai');
    assert.equal(matchOfficialProviderHost('openai.com'), 'openai');
    assert.equal(matchOfficialProviderHost('evilopenai.com'), undefined);
    assert.equal(matchOfficialProviderHost('api.anthropic.com'), 'anthropic');
    assert.equal(matchOfficialProviderHost('anthropic.com'), 'anthropic');
    assert.equal(matchOfficialProviderHost(OFFICIAL_PROVIDER_HOSTS.gemini), 'gemini');
    assert.equal(matchOfficialProviderHost(`sub.${OFFICIAL_PROVIDER_HOSTS.gemini}`), undefined);
    assert.equal(matchOfficialProviderHost(`sub.${OFFICIAL_PROVIDER_HOSTS.gemini}`, { geminiSubdomains: true }), 'gemini');
    assert.equal(matchOfficialProviderHost('googleapis.com', { geminiSubdomains: true }), undefined);
    assert.equal(matchesHostSuffix('api.deepseek.com', 'deepseek.com'), true);
    assert.equal(matchesHostSuffix('evildeepseek.com', 'deepseek.com'), false);
    const runnerRules = vendorEnvRules('runner');
    assert.equal(matchVendorEnvRule('OPENAI_API_KEY_2', runnerRules)?.envPrefix, 'OPENAI_API_KEY');
    assert.equal(matchVendorEnvRule('CUSTOM_KEY', runnerRules), undefined);
  });

  it('accepts only catalog vendor key variants and safe custom key names', () => {
    assert.deepEqual(validateProviderApiKeyEnv('OPENAI_API_KEY_2'), { ok: true, name: 'OPENAI_API_KEY_2' });
    assert.deepEqual(validateProviderApiKeyEnv('CUSTOM_KEY'), { ok: true, name: 'CUSTOM_KEY' });
    assert.equal(validateProviderApiKeyEnv('UNLISTED_API_KEY_2').ok, false);
    assert.equal(validateProviderApiKeyEnv('LEAF_API_KEY').ok, false);
    assert.equal(validateProviderApiKeyEnv('SERVICE_AUTH_TOKEN').ok, false);
    assert.equal(validateProviderApiKeyEnv('OPENAI_API_KEY_2_3').ok, false);
  });
});

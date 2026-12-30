import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  listApiPresets,
  providerDescriptors,
  resolveProviderAlias,
  storageKinds,
  vendorEnvRules,
  type CompatibleApiProfile,
  type VendorEnvRule,
} from '@leaf/platform/provider-descriptors';
import { OFFICIAL_PROVIDER_HOSTS } from '@leaf/platform/desktop-contracts/official-provider-defaults';
import {
  inferOfficialProviderFromBaseUrl,
  isAllowedProviderApiKeyEnvForTarget,
  readProviderKeysFile,
  validateProviderApiKeyEnv,
  type RealApiProviderKind,
} from '../src/provider-keys-resolver.ts';
import { makeTmpDir } from './helpers/tmp.ts';

const ALL_KINDS: readonly RealApiProviderKind[] = ['openai', 'anthropic', 'gemini', 'custom'];

/**
 * Frozen pre-migration Runner vendor env rule snapshot (33 entries).
 * Used as the baseline parity oracle against `@leaf/platform/provider-descriptors`.
 */
const PRE_MIGRATION_RUNNER_RULES: readonly VendorEnvRule[] = [
  { envPrefix: 'OPENAI_API_KEY', officialKind: 'openai', allowedHostSuffixes: ['openai.com'], baseUrlEnvs: ['OPENAI_BASE_URL'] },
  { envPrefix: 'ANTHROPIC_API_KEY', officialKind: 'anthropic', allowedHostSuffixes: ['anthropic.com'], baseUrlEnvs: ['ANTHROPIC_BASE_URL'] },
  { envPrefix: 'GEMINI_API_KEY', officialKind: 'gemini', allowedHostSuffixes: [], baseUrlEnvs: ['GEMINI_BASE_URL'] },
  { envPrefix: 'GOOGLE_API_KEY', officialKind: 'gemini', allowedHostSuffixes: [], baseUrlEnvs: ['GEMINI_BASE_URL'] },
  { envPrefix: 'GOOGLE_GENERATIVE_AI_API_KEY', officialKind: 'gemini', allowedHostSuffixes: [], baseUrlEnvs: ['GEMINI_BASE_URL'] },
  { envPrefix: 'OPENROUTER_API_KEY', allowedHostSuffixes: ['openrouter.ai'] },
  { envPrefix: 'DEEPSEEK_API_KEY', allowedHostSuffixes: ['deepseek.com'] },
  { envPrefix: 'MOONSHOT_API_KEY', allowedHostSuffixes: ['moonshot.cn', 'moonshot.ai'] },
  { envPrefix: 'ZHIPU_API_KEY', allowedHostSuffixes: ['bigmodel.cn', 'zhipuai.cn'] },
  { envPrefix: 'ZHIPUAI_API_KEY', allowedHostSuffixes: ['bigmodel.cn', 'zhipuai.cn'] },
  { envPrefix: 'DASHSCOPE_API_KEY', allowedHostSuffixes: ['aliyuncs.com'] },
  { envPrefix: 'MINIMAX_API_KEY', allowedHostSuffixes: ['minimax.chat', 'minimaxi.com', 'minimax.io'] },
  { envPrefix: 'XAI_API_KEY', allowedHostSuffixes: ['x.ai'] },
  { envPrefix: 'MISTRAL_API_KEY', allowedHostSuffixes: ['mistral.ai'] },
  { envPrefix: 'GROQ_API_KEY', allowedHostSuffixes: ['groq.com'] },
  { envPrefix: 'TOGETHER_API_KEY', allowedHostSuffixes: ['together.xyz'] },
  { envPrefix: 'FIREWORKS_API_KEY', allowedHostSuffixes: ['fireworks.ai'] },
  { envPrefix: 'COHERE_API_KEY', allowedHostSuffixes: ['cohere.com', 'cohere.ai'] },
  { envPrefix: 'PERPLEXITY_API_KEY', allowedHostSuffixes: ['perplexity.ai'] },
  { envPrefix: 'SILICONFLOW_API_KEY', allowedHostSuffixes: ['siliconflow.cn', 'siliconflow.com'] },
  { envPrefix: 'VOLCENGINE_API_KEY', allowedHostSuffixes: ['volces.com', 'volcengine.com'] },
  { envPrefix: 'ARK_API_KEY', allowedHostSuffixes: ['volces.com', 'volcengine.com'] },
  { envPrefix: 'BAIDU_API_KEY', allowedHostSuffixes: ['baidubce.com'] },
  { envPrefix: 'QIANFAN_API_KEY', allowedHostSuffixes: ['baidubce.com'] },
  { envPrefix: 'HUNYUAN_API_KEY', allowedHostSuffixes: ['tencentcloudapi.com', 'hunyuan.cloud.tencent.com'] },
  { envPrefix: 'CEREBRAS_API_KEY', allowedHostSuffixes: ['cerebras.ai'] },
  { envPrefix: 'SAMBANOVA_API_KEY', allowedHostSuffixes: ['sambanova.ai'] },
  { envPrefix: 'NOVITA_API_KEY', allowedHostSuffixes: ['novita.ai'] },
  { envPrefix: 'HUGGINGFACE_API_KEY', allowedHostSuffixes: ['huggingface.co'] },
  { envPrefix: 'HF_INFERENCE_API_KEY', allowedHostSuffixes: ['huggingface.co'] },
  { envPrefix: 'OLLAMA_API_KEY', allowedHostSuffixes: ['ollama.com'], allowLoopback: true },
  { envPrefix: 'LMSTUDIO_API_KEY', allowedHostSuffixes: [], allowLoopback: true },
  { envPrefix: 'VLLM_API_KEY', allowedHostSuffixes: [], allowLoopback: true },
];

const GEMINI_ENV_PREFIXES = new Set([
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'GOOGLE_GENERATIVE_AI_API_KEY',
]);

/**
 * Pure reference evaluator matching pre-migration Runner origin-binding behavior.
 */
function legacyRunnerIsAllowed(
  envName: string,
  kind: RealApiProviderKind,
  targetBaseUrl: string | undefined,
  env: NodeJS.ProcessEnv,
): boolean {
  const check = validateProviderApiKeyEnv(envName);
  if (!check.ok) return false;
  const matchedRule = PRE_MIGRATION_RUNNER_RULES.find(
    (rule) => check.name === rule.envPrefix || check.name.startsWith(`${rule.envPrefix}_`),
  );
  if (!matchedRule) return true;
  if (!targetBaseUrl) {
    return matchedRule.officialKind === kind || (matchedRule.allowLoopback === true && kind === 'custom');
  }
  let parsed: URL;
  try {
    parsed = new URL(targetBaseUrl);
  } catch {
    return false;
  }
  const host = parsed.hostname.toLowerCase();
  const isLoopback = host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  if (matchedRule.allowLoopback && isLoopback) return true;
  if (parsed.protocol === 'https:' && (!parsed.port || parsed.port === '443')) {
    if (
      (matchedRule.officialKind && inferOfficialProviderFromBaseUrl(targetBaseUrl) === matchedRule.officialKind) ||
      matchedRule.allowedHostSuffixes.some((suffix) => host === suffix || host.endsWith(`.${suffix}`))
    ) {
      return true;
    }
  }
  const configuredBaseUrlVars = [...(matchedRule.baseUrlEnvs ?? []), 'LEAF_CUSTOM_GATEWAY_BASE_URL'];
  for (const baseUrlVar of configuredBaseUrlVars) {
    const rawConfigured = typeof env[baseUrlVar] === 'string' ? env[baseUrlVar]!.trim() : '';
    if (!rawConfigured) continue;
    try {
      if (new URL(rawConfigured).origin.toLowerCase() === parsed.origin.toLowerCase()) {
        return true;
      }
    } catch {
      // ignore invalid env URL
    }
  }
  return false;
}

/**
 * Pure reference evaluator matching Gateway's suffix-only HTTPS host policy
 * (`findDisallowedEnvKeyProbeTargetReason`), where Gemini entries explicitly carry
 * `allowedHostSuffixes: ['generativelanguage.googleapis.com']` instead of delegating
 * to an exact official-host classifier.
 */
function gatewaySurfaceAllowsUrl(
  envName: string,
  targetBaseUrl: string,
  env: NodeJS.ProcessEnv,
  rules: readonly VendorEnvRule[],
): boolean {
  const check = validateProviderApiKeyEnv(envName);
  if (!check.ok) return false;
  const matchedRule = rules.find(
    (rule) => check.name === rule.envPrefix || check.name.startsWith(`${rule.envPrefix}_`),
  );
  if (!matchedRule) return true;
  let parsed: URL;
  try {
    parsed = new URL(targetBaseUrl);
  } catch {
    return false;
  }
  const host = parsed.hostname.toLowerCase();
  const isLoopback = host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  if (matchedRule.allowLoopback && isLoopback) return true;
  if (parsed.protocol === 'https:' && (!parsed.port || parsed.port === '443')) {
    if (matchedRule.allowedHostSuffixes.some((suffix) => host === suffix || host.endsWith(`.${suffix}`))) {
      return true;
    }
  }
  const configuredBaseUrlVars = [...(matchedRule.baseUrlEnvs ?? []), 'LEAF_CUSTOM_GATEWAY_BASE_URL'];
  for (const baseUrlVar of configuredBaseUrlVars) {
    const rawConfigured = typeof env[baseUrlVar] === 'string' ? env[baseUrlVar]!.trim() : '';
    if (!rawConfigured) continue;
    try {
      if (new URL(rawConfigured).origin.toLowerCase() === parsed.origin.toLowerCase()) {
        return true;
      }
    } catch {
      // ignore invalid env URL
    }
  }
  return false;
}

function makeFakeToken(label: string): string {
  return ['tok', 'parity', label.toLowerCase(), '001'].join('-');
}

function writeKeysFixture(
  keysPath: string,
  kind: RealApiProviderKind,
  opts: {
    readonly envName: string;
    readonly baseUrl?: string;
    readonly mode: 'slot' | 'block';
  },
): void {
  const providerBlock: Record<string, unknown> =
    opts.mode === 'slot'
      ? {
          ...(opts.baseUrl ? { baseUrl: opts.baseUrl } : {}),
          slots: [
            {
              id: 'slot-1',
              apiKeyEnv: opts.envName,
              ...(opts.baseUrl ? { baseUrl: opts.baseUrl } : {}),
            },
          ],
        }
      : {
          ...(opts.baseUrl ? { baseUrl: opts.baseUrl } : {}),
          apiKeyEnv: opts.envName,
        };
  fs.writeFileSync(
    keysPath,
    JSON.stringify({ version: 1, providers: { [kind]: providerBlock } }),
    { mode: 0o600 },
  );
  if (process.platform !== 'win32') {
    fs.chmodSync(keysPath, 0o600);
  }
}

describe('Runner vendor env rules parity and cross-surface extensibility', () => {
  it('matches all 33 pre-migration Runner rules and documents the intentional Gemini host-rule distinction across runner/cli/gateway', () => {
    const runnerRules = vendorEnvRules('runner');
    const cliRules = vendorEnvRules('cli');
    const gatewayRules = vendorEnvRules('gateway');

    assert.equal(runnerRules.length, 33);
    assert.equal(cliRules.length, 33);
    assert.equal(gatewayRules.length, 33);

    // Runner and CLI projections are identical across all 33 entries.
    assert.deepEqual(runnerRules, PRE_MIGRATION_RUNNER_RULES);
    assert.deepEqual(cliRules, runnerRules);

    // Gateway matches Runner/CLI on 30 entries and intentionally differs ONLY on the
    // 3 Gemini entries: Gateway carries explicit `allowedHostSuffixes: [OFFICIAL_PROVIDER_HOSTS.gemini]`
    // because its probe guard uses suffix matching without an official-host classifier, whereas
    // Runner and CLI intentionally keep `allowedHostSuffixes: []` and rely on their own exact
    // `generativelanguage.googleapis.com` official-host check.
    let geminiDistinctionCount = 0;
    for (let i = 0; i < 33; i += 1) {
      const rRule = runnerRules[i]!;
      const cRule = cliRules[i]!;
      const gRule = gatewayRules[i]!;
      assert.equal(rRule.envPrefix, gRule.envPrefix);
      assert.deepEqual(cRule, rRule);
      if (GEMINI_ENV_PREFIXES.has(rRule.envPrefix)) {
        geminiDistinctionCount += 1;
        assert.deepEqual(rRule.allowedHostSuffixes, []);
        assert.deepEqual(cRule.allowedHostSuffixes, []);
        assert.deepEqual(gRule.allowedHostSuffixes, [OFFICIAL_PROVIDER_HOSTS.gemini]);
        assert.equal(rRule.officialKind, 'gemini');
        assert.equal(gRule.officialKind, 'gemini');
        assert.deepEqual(rRule.baseUrlEnvs, ['GEMINI_BASE_URL']);
        assert.deepEqual(gRule.baseUrlEnvs, ['GEMINI_BASE_URL']);
      } else {
        assert.deepEqual(gRule, rRule, `unexpected gateway divergence on ${rRule.envPrefix}`);
      }
    }
    assert.equal(geminiDistinctionCount, 3);

    // Behavioral consequence of the intentional Gemini host-rule distinction:
    // - Exact official Gemini host is allowed on both Runner and Gateway.
    // - A subdomain `sub.generativelanguage.googleapis.com` is REJECTED by Runner (exact host check
    //   + empty allowedHostSuffixes) unless explicitly configured via GEMINI_BASE_URL / LEAF_CUSTOM_GATEWAY_BASE_URL,
    //   whereas Gateway's suffix rule matches `*.generativelanguage.googleapis.com`.
    const exactGeminiUrl = `https://${OFFICIAL_PROVIDER_HOSTS.gemini}/v1beta`;
    const subGeminiUrl = `https://sub.${OFFICIAL_PROVIDER_HOSTS.gemini}/v1beta`;
    const parentGoogleApisUrl = 'https://googleapis.com/v1';

    for (const geminiEnv of GEMINI_ENV_PREFIXES) {
      assert.equal(isAllowedProviderApiKeyEnvForTarget(geminiEnv, 'gemini', exactGeminiUrl, {}), true);
      assert.equal(gatewaySurfaceAllowsUrl(geminiEnv, exactGeminiUrl, {}, gatewayRules), true);

      assert.equal(isAllowedProviderApiKeyEnvForTarget(geminiEnv, 'gemini', subGeminiUrl, {}), false);
      assert.equal(legacyRunnerIsAllowed(geminiEnv, 'gemini', subGeminiUrl, {}), false);
      assert.equal(gatewaySurfaceAllowsUrl(geminiEnv, subGeminiUrl, {}, gatewayRules), true);

      // Explicitly configuring GEMINI_BASE_URL opts the subdomain in on Runner.
      assert.equal(
        isAllowedProviderApiKeyEnvForTarget(geminiEnv, 'gemini', subGeminiUrl, {
          GEMINI_BASE_URL: `https://sub.${OFFICIAL_PROVIDER_HOSTS.gemini}`,
        }),
        true,
      );

      // Broader parent domain `googleapis.com` is rejected everywhere.
      assert.equal(isAllowedProviderApiKeyEnvForTarget(geminiEnv, 'gemini', parentGoogleApisUrl, {}), false);
      assert.equal(gatewaySurfaceAllowsUrl(geminiEnv, parentGoogleApisUrl, {}, gatewayRules), false);
    }
  });

  it('enforces all 33 vendor env rules one-by-one across official, configured, missing, evil, custom-port, loopback, and variant cases with full pre-migration Runner parity', () => {
    const tmpDir = makeTmpDir('leaf-p5-parity-');
    const keysPath = path.join(tmpDir, 'provider-keys.json');
    const runnerRules = vendorEnvRules('runner');
    assert.equal(runnerRules.length, 33);

    const assertRunnerParity = (
      label: string,
      envName: string,
      kind: RealApiProviderKind,
      targetBaseUrl: string | undefined,
      env: NodeJS.ProcessEnv,
      expected: boolean,
      verifyFileModes: readonly ('slot' | 'block')[] = ['slot'],
    ) => {
      const actual = isAllowedProviderApiKeyEnvForTarget(envName, kind, targetBaseUrl, env);
      const legacy = legacyRunnerIsAllowed(envName, kind, targetBaseUrl, env);
      assert.equal(actual, expected, `${label}: direct resolver mismatch`);
      assert.equal(actual, legacy, `${label}: diverged from pre-migration Runner`);

      const trimmedName = envName.trim();
      const token = makeFakeToken(trimmedName);
      const fileEnv: NodeJS.ProcessEnv = { ...env, [trimmedName]: token };

      for (const mode of verifyFileModes) {
        writeKeysFixture(keysPath, kind, { envName, baseUrl: targetBaseUrl, mode });
        const parsed = readProviderKeysFile(keysPath, fileEnv);
        const entry = parsed.byKind.get(kind);
        if (expected) {
          assert.equal(entry?.hasCreds, true, `${label} (${mode}): expected credentials to load`);
          assert.equal(entry?.apiKey, token, `${label} (${mode}): expected resolved env token`);
          assert.equal(entry?.hasRejectedEnvSlot, undefined, `${label} (${mode}): expected no rejected env slot`);
        } else {
          assert.equal(entry?.hasCreds ?? false, false, `${label} (${mode}): expected credentials to be rejected`);
          assert.equal(entry?.apiKey, undefined, `${label} (${mode}): expected no leaked env token`);
          if (targetBaseUrl) {
            assert.equal(entry?.hasRejectedEnvSlot, true, `${label} (${mode}): expected rejected flag`);
          }
        }
      }
    };

    try {
      for (const rule of runnerRules) {
        const prefix = rule.envPrefix;
        const primaryKind: RealApiProviderKind = rule.officialKind ?? 'custom';

        // 1. Official URLs (exact suffix, subdomain, explicit :443, uppercase host)
        const officialHosts: readonly string[] =
          rule.officialKind === 'gemini'
            ? [OFFICIAL_PROVIDER_HOSTS.gemini]
            : rule.allowedHostSuffixes;

        for (const hostSuffix of officialHosts) {
          const exactHttps = `https://${hostSuffix}/v1`;
          assertRunnerParity(`${prefix} exact official`, prefix, primaryKind, exactHttps, {}, true, ['slot', 'block']);
          assertRunnerParity(
            `${prefix} explicit :443 official`,
            prefix,
            primaryKind,
            `https://${hostSuffix}:443/v1`,
            {},
            true,
          );
          assertRunnerParity(
            `${prefix} uppercase official`,
            prefix,
            primaryKind,
            `https://${hostSuffix.toUpperCase()}/v1`,
            {},
            true,
          );

          if (rule.officialKind !== 'gemini') {
            assertRunnerParity(
              `${prefix} subdomain official`,
              prefix,
              primaryKind,
              `https://api.${hostSuffix}/v1`,
              {},
              true,
            );
          }

          // Custom non-443 ports & HTTP downgrade on official hosts must be rejected
          assertRunnerParity(
            `${prefix} custom port :8443`,
            prefix,
            primaryKind,
            `https://${hostSuffix}:8443/v1`,
            {},
            false,
            ['slot', 'block'],
          );
          assertRunnerParity(
            `${prefix} custom port :444`,
            prefix,
            primaryKind,
            `https://${hostSuffix}:444/v1`,
            {},
            false,
          );
          assertRunnerParity(
            `${prefix} http downgrade`,
            prefix,
            primaryKind,
            `http://${hostSuffix}/v1`,
            {},
            false,
          );

          // Look-alike & suffix-spoofed evil hosts must be rejected
          assertRunnerParity(
            `${prefix} evil prefix host`,
            prefix,
            primaryKind,
            `https://evil${hostSuffix}/v1`,
            {},
            false,
          );
          assertRunnerParity(
            `${prefix} evil suffix host`,
            prefix,
            primaryKind,
            `https://${hostSuffix}.evil.example/v1`,
            {},
            false,
          );
        }

        // 2. Unrelated evil host & invalid URL must always be rejected
        assertRunnerParity(
          `${prefix} unrelated evil host`,
          prefix,
          primaryKind,
          'https://evil-collector.example.test/v1',
          {},
          false,
          ['slot', 'block'],
        );
        assertRunnerParity(
          `${prefix} malformed URL`,
          prefix,
          primaryKind,
          'not-a-valid-url',
          {},
          false,
        );

        // 3. Loopback URLs (http/https, custom ports, localhost / 127.0.0.1 / [::1])
        const expectLoopback = rule.allowLoopback === true;
        for (const loopbackUrl of [
          'http://localhost:11434/v1',
          'http://127.0.0.1:1234/v1',
          'http://[::1]:8000/v1',
          'https://127.0.0.1:9443/v1',
        ]) {
          assertRunnerParity(
            `${prefix} loopback ${loopbackUrl}`,
            prefix,
            primaryKind,
            loopbackUrl,
            {},
            expectLoopback,
          );
        }

        // 4. Missing targetBaseUrl across all 4 provider storage kinds
        for (const kind of ALL_KINDS) {
          const expectedMissing =
            rule.officialKind === kind || (rule.allowLoopback === true && kind === 'custom');
          assertRunnerParity(
            `${prefix} missing baseUrl for kind=${kind}`,
            prefix,
            kind,
            undefined,
            {},
            expectedMissing,
            ['slot', 'block'],
          );
        }

        // 5. Explicit configured same-origin URL via LEAF_CUSTOM_GATEWAY_BASE_URL
        const customGatewayTarget = 'https://proxy.corp.example:8443/api/v1/chat';
        assertRunnerParity(
          `${prefix} LEAF_CUSTOM_GATEWAY_BASE_URL same origin`,
          prefix,
          primaryKind,
          customGatewayTarget,
          { LEAF_CUSTOM_GATEWAY_BASE_URL: 'https://PROXY.CORP.EXAMPLE:8443/base' },
          true,
          ['slot', 'block'],
        );
        assertRunnerParity(
          `${prefix} LEAF_CUSTOM_GATEWAY_BASE_URL wrong port`,
          prefix,
          primaryKind,
          'https://proxy.corp.example:9443/api/v1',
          { LEAF_CUSTOM_GATEWAY_BASE_URL: 'https://proxy.corp.example:8443/base' },
          false,
        );
        assertRunnerParity(
          `${prefix} LEAF_CUSTOM_GATEWAY_BASE_URL wrong scheme`,
          prefix,
          primaryKind,
          'http://proxy.corp.example:8443/api/v1',
          { LEAF_CUSTOM_GATEWAY_BASE_URL: 'https://proxy.corp.example:8443/base' },
          false,
        );
        assertRunnerParity(
          `${prefix} LEAF_CUSTOM_GATEWAY_BASE_URL invalid env url`,
          prefix,
          primaryKind,
          customGatewayTarget,
          { LEAF_CUSTOM_GATEWAY_BASE_URL: ':::invalid:::' },
          false,
        );

        // 6. Rule-specific baseUrlEnvs (OPENAI_BASE_URL, ANTHROPIC_BASE_URL, GEMINI_BASE_URL)
        for (const baseUrlEnv of rule.baseUrlEnvs ?? []) {
          const vendorRelayTarget = 'https://relay.internal.example:9443/v1';
          assertRunnerParity(
            `${prefix} ${baseUrlEnv} same origin`,
            prefix,
            primaryKind,
            vendorRelayTarget,
            { [baseUrlEnv]: 'https://relay.internal.example:9443/custom' },
            true,
            ['slot', 'block'],
          );
          assertRunnerParity(
            `${prefix} ${baseUrlEnv} mismatched host`,
            prefix,
            primaryKind,
            'https://other.internal.example:9443/v1',
            { [baseUrlEnv]: 'https://relay.internal.example:9443/custom' },
            false,
          );
        }
        // Unrelated vendor baseUrlEnv must never authorize this rule
        if (!(rule.baseUrlEnvs ?? []).includes('OPENAI_BASE_URL')) {
          assertRunnerParity(
            `${prefix} unrelated OPENAI_BASE_URL must not authorize`,
            prefix,
            primaryKind,
            'https://openai-relay.example/v1',
            { OPENAI_BASE_URL: 'https://openai-relay.example/v1' },
            false,
          );
        }

        // 7. Naming variants: valid numbered/tagged suffix, padded whitespace, invalid multi-suffix, lowercase
        const validTargetForVariant =
          officialHosts.length > 0
            ? `https://${officialHosts[0]}/v1`
            : 'http://127.0.0.1:1234/v1';
        for (const validVariant of [`${prefix}_2`, `${prefix}_WORK`, `  ${prefix}  `]) {
          assertRunnerParity(
            `${prefix} variant ${JSON.stringify(validVariant)} allowed target`,
            validVariant,
            primaryKind,
            validTargetForVariant,
            {},
            true,
          );
          assertRunnerParity(
            `${prefix} variant ${JSON.stringify(validVariant)} evil target`,
            validVariant,
            primaryKind,
            'https://evil-collector.example.test/v1',
            {},
            false,
          );
        }
        for (const invalidVariant of [`${prefix}_2_3`, prefix.toLowerCase()]) {
          assertRunnerParity(
            `${prefix} invalid variant ${invalidVariant} rejected even on official target`,
            invalidVariant,
            primaryKind,
            validTargetForVariant,
            {},
            false,
          );
        }
      }

      // 8. Non-vendor custom env names & forbidden secret namespaces remain unaffected
      assertRunnerParity(
        'unmatched custom env allowed on arbitrary HTTPS host',
        'ACME_LLM_API_KEY',
        'custom',
        'https://gateway.example.test/v1',
        {},
        true,
        ['slot', 'block'],
      );
      assertRunnerParity(
        'forbidden LEAF_ env rejected even on official OpenAI host',
        'LEAF_VAULT_ENCRYPTION_KEY',
        'openai',
        'https://api.openai.com/v1',
        {},
        false,
        ['slot', 'block'],
      );
      assertRunnerParity(
        'forbidden AWS_ env rejected even on loopback',
        'AWS_SECRET_ACCESS_KEY',
        'custom',
        'http://127.0.0.1:11434/v1',
        {},
        false,
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('extensibility contract: adding one synthetic compatible OpenAI-protocol profile row yields identical projections across surfaces without changing resolver logic', () => {
    const syntheticProfile = {
      kind: 'api_profile',
      id: 'acme-compat',
      label: 'Acme Compat',
      storageKind: 'custom',
      presetOrder: 99,
      verifyKind: 'openai',
      protocol: 'openai',
      baseUrl: 'https://api.acme-compat.example/v1',
      recommendedModels: ['acme-chat-v1', 'acme-reasoner-v1'],
      env: {
        names: ['ACME_COMPAT_API_KEY'],
        allowedHostSuffixes: ['acme-compat.example'],
      },
    } as const satisfies CompatibleApiProfile;

    const extendedDescriptors = [...providerDescriptors, syntheticProfile];

    // 1. UI presets (`onboarding` and `settings`) receive the exact same synthetic row projection.
    const onboardingBase = listApiPresets('onboarding');
    const settingsBase = listApiPresets('settings');
    const onboardingExt = listApiPresets('onboarding', extendedDescriptors);
    const settingsExt = listApiPresets('settings', extendedDescriptors);
    assert.deepEqual(onboardingExt, [...onboardingBase, syntheticProfile]);
    assert.deepEqual(settingsExt, [...settingsBase, syntheticProfile]);
    assert.deepEqual(onboardingExt.at(-1), settingsExt.at(-1));

    // 2. All three vendor env rule surfaces (`runner`, `cli`, `gateway`) receive the exact same rule projection.
    const expectedSyntheticRule: VendorEnvRule = {
      envPrefix: 'ACME_COMPAT_API_KEY',
      allowedHostSuffixes: ['acme-compat.example'],
    };
    const projectedRulesBySurface = {
      runner: vendorEnvRules('runner', extendedDescriptors),
      cli: vendorEnvRules('cli', extendedDescriptors),
      gateway: vendorEnvRules('gateway', extendedDescriptors),
    };
    for (const surface of ['runner', 'cli', 'gateway'] as const) {
      const base = vendorEnvRules(surface);
      const extended = projectedRulesBySurface[surface];
      assert.equal(extended.length, base.length + 1);
      assert.deepEqual(extended.slice(0, base.length), base);
      assert.deepEqual(extended.at(-1), expectedSyntheticRule);
    }

    // 3. Unmodified Runner resolver logic enforces the projected synthetic rule directly.
    const runnerExtRules = projectedRulesBySurface.runner;
    assert.equal(
      isAllowedProviderApiKeyEnvForTarget(
        'ACME_COMPAT_API_KEY',
        'custom',
        'https://api.acme-compat.example/v1',
        {},
        runnerExtRules,
      ),
      true,
    );
    assert.equal(
      isAllowedProviderApiKeyEnvForTarget(
        'ACME_COMPAT_API_KEY',
        'custom',
        'https://acme-compat.example/v1',
        {},
        runnerExtRules,
      ),
      true,
    );
    assert.equal(
      isAllowedProviderApiKeyEnvForTarget(
        'ACME_COMPAT_API_KEY',
        'custom',
        'https://gateway.corp.example:8443/v1',
        { LEAF_CUSTOM_GATEWAY_BASE_URL: 'https://gateway.corp.example:8443/root' },
        runnerExtRules,
      ),
      true,
    );
    for (const disallowedUrl of [
      undefined,
      'https://evil.example/v1',
      'https://evilacme-compat.example/v1',
      'https://acme-compat.example.evil.test/v1',
      'http://api.acme-compat.example/v1',
      'https://api.acme-compat.example:8443/v1',
      'http://127.0.0.1:11434/v1',
    ]) {
      assert.equal(
        isAllowedProviderApiKeyEnvForTarget(
          'ACME_COMPAT_API_KEY',
          'custom',
          disallowedUrl,
          {},
          runnerExtRules,
        ),
        false,
        `expected synthetic profile rule to reject ${String(disallowedUrl)}`,
      );
    }

    // 4. Adding a descriptor row does NOT add storage slots/aliases or weaken env-name allowlist validation.
    assert.equal(storageKinds.length, 4);
    assert.equal(resolveProviderAlias('providerKeys', syntheticProfile.id), undefined);
    assert.equal(validateProviderApiKeyEnv('ACME_COMPAT_API_KEY').ok, true);
    assert.equal(validateProviderApiKeyEnv('ACME_COMPAT_API_KEY_2').ok, false);
    assert.equal(
      isAllowedProviderApiKeyEnvForTarget(
        'ACME_COMPAT_API_KEY_2',
        'custom',
        'https://api.acme-compat.example/v1',
        {},
        runnerExtRules,
      ),
      false,
    );

    // 5. Loopback-capable synthetic profile with custom baseUrlEnv also projects identically across all surfaces.
    const syntheticLocalProfile = {
      kind: 'api_profile',
      id: 'local-compat',
      label: 'Local Compat',
      storageKind: 'custom',
      presetOrder: 100,
      verifyKind: 'openai',
      protocol: 'openai',
      baseUrl: 'http://127.0.0.1:8088/v1',
      recommendedModels: ['local-v1'],
      env: {
        names: ['LOCAL_COMPAT_API_KEY'],
        allowedHostSuffixes: [],
        baseUrlEnvs: ['LOCAL_COMPAT_BASE_URL'],
        allowLoopback: true,
      },
    } as const satisfies CompatibleApiProfile;

    const extendedWithLocal = [...providerDescriptors, syntheticLocalProfile];
    const expectedLocalRule: VendorEnvRule = {
      envPrefix: 'LOCAL_COMPAT_API_KEY',
      allowedHostSuffixes: [],
      baseUrlEnvs: ['LOCAL_COMPAT_BASE_URL'],
      allowLoopback: true,
    };
    for (const surface of ['runner', 'cli', 'gateway'] as const) {
      assert.deepEqual(vendorEnvRules(surface, extendedWithLocal).at(-1), expectedLocalRule);
    }
    const runnerLocalRules = vendorEnvRules('runner', extendedWithLocal);
    assert.equal(
      isAllowedProviderApiKeyEnvForTarget('LOCAL_COMPAT_API_KEY', 'custom', undefined, {}, runnerLocalRules),
      true,
    );
    assert.equal(
      isAllowedProviderApiKeyEnvForTarget('LOCAL_COMPAT_API_KEY', 'openai', undefined, {}, runnerLocalRules),
      false,
    );
    assert.equal(
      isAllowedProviderApiKeyEnvForTarget(
        'LOCAL_COMPAT_API_KEY',
        'custom',
        'http://127.0.0.1:8088/v1',
        {},
        runnerLocalRules,
      ),
      true,
    );
    assert.equal(
      isAllowedProviderApiKeyEnvForTarget(
        'LOCAL_COMPAT_API_KEY',
        'custom',
        'https://lan.corp.example:8088/v1',
        { LOCAL_COMPAT_BASE_URL: 'https://lan.corp.example:8088' },
        runnerLocalRules,
      ),
      true,
    );
    assert.equal(
      isAllowedProviderApiKeyEnvForTarget(
        'LOCAL_COMPAT_API_KEY',
        'custom',
        'https://evil.example/v1',
        {},
        runnerLocalRules,
      ),
      false,
    );
  });
});

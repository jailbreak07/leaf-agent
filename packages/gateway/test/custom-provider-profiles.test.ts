import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { KernelClient } from '../../kernel/src/index.ts';
import { PolicyStore } from '../../platform/src/index.ts';
import { fetchJson, postJson } from './helpers/http.ts';
import { startGatewayStack } from './helpers/stack.ts';
import { makeTmpDir, writeJson } from './helpers/tmp.ts';

describe('Custom API multi-vendor profiles, activation sync, probe isolation, and deletion reconciliation', () => {
  it('migrates legacy single custom slot, coexists across multiple custom profiles, activates non-default profile model cleanly, and reconciles active profile deletion', async (t) => {
    const tmpDir = makeTmpDir('leaf-custom-profiles-');
    const fakeHome = path.join(tmpDir, 'home');
    fs.mkdirSync(fakeHome, { recursive: true, mode: 0o700 });
    const keysPath = path.join(tmpDir, 'provider-keys.json');
    const settingsPath = path.join(tmpDir, 'settings.json');
    const policyPath = path.join(tmpDir, 'policy.json');

    // Seed legacy single-slot provider-keys.json + matching active settings
    fs.writeFileSync(
      keysPath,
      `${JSON.stringify(
        {
          version: 1,
          defaultProvider: 'custom',
          providers: {
            custom: {
              baseUrl: 'https://api.deepseek.com/v1',
              apiMode: 'chat',
              model: 'deepseek-reasoner',
              slots: [
                {
                  id: 'default',
                  apiKey: 'sk-deepseek-legacy-1111',
                  baseUrl: 'https://api.deepseek.com/v1',
                },
              ],
            },
          },
        },
        null,
        2,
      )}\n`,
      { mode: 0o600 },
    );
    writeJson(settingsPath, {
      onboardingCompleted: true,
      rootRuntime: 'api',
      projectRuntime: 'api',
      providerKind: 'custom',
      activeProviderKind: 'custom',
      providerBaseUrl: 'https://api.deepseek.com/v1',
      'model.root': 'deepseek-reasoner',
      defaultModel: 'deepseek-reasoner',
    });

    const seenAuthByOrigin = new Map<string, string | null>();
    const mockFetch: typeof fetch = async (input, init) => {
      const u = new URL(String(input));
      seenAuthByOrigin.set(u.origin, new Headers(init?.headers).get('authorization'));
      return Response.json({ data: [{ id: 'probed-model-v1' }] });
    };

    const policyStore = new PolicyStore({ policyFilePath: policyPath, warnStream: { write: () => true } });
    const stack = await startGatewayStack({
      dir: tmpDir,
      gatewayOptions: {
        settingsPath,
        providerKeysPath: keysPath,
        policyFilePath: policyPath,
        policyStore,
        fetchImpl: mockFetch,
        env: {
          HOME: fakeHome,
          LEAF_DATA_DIR: tmpDir,
          OPENAI_API_KEY: '',
          ANTHROPIC_API_KEY: '',
          GEMINI_API_KEY: '',
        },
      },
    });
    const kc = new KernelClient(stack.socketPath);
    await kc.connect();
    await kc.request({
      op: 'actor.upsert',
      actor: {
        id: 'agent1',
        kind: 'root',
        name: 'Leaf',
        status: 'idle',
        workDir: fakeHome,
        model: 'deepseek-reasoner',
      },
    });

    t.after(async () => {
      await kc.close().catch(() => {});
      await stack.cleanup();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    // 1. Add non-default Ollama and Moonshot profiles while legacy DeepSeek remains active (must not 409 or overwrite)
    const addOllama = await postJson(`${stack.baseUrl}/api/settings/provider-keys`, {
      provider: 'custom',
      profileId: 'ollama',
      providerKind: 'ollama',
      baseUrl: 'http://127.0.0.1:11434/v1',
      apiMode: 'chat',
      model: 'qwen3:8b',
      setAsRuntime: false,
    });
    assert.equal(addOllama.status, 200, addOllama.rawText);

    const addMoonshot = await postJson(`${stack.baseUrl}/api/settings/provider-keys`, {
      provider: 'custom',
      profileId: 'moonshot',
      baseUrl: 'https://api.moonshot.cn/v1',
      apiMode: 'chat',
      apiKey: 'sk-moonshot-saved-2222',
      model: 'kimi-k2-0711-preview',
      setAsRuntime: false,
    });
    assert.equal(addMoonshot.status, 200, addMoonshot.rawText);

    // GET /api/settings/provider-keys lists all 3 custom profiles with active profile first
    const listRes = await fetchJson(`${stack.baseUrl}/api/settings/provider-keys`);
    assert.equal(listRes.status, 200);
    const listed = listRes.body.providers as Array<Record<string, unknown>>;
    assert.equal(listed.length, 3);
    assert.deepEqual(
      listed.map((p) => ({
        profileId: p.profileId,
        isDefaultProfile: p.isDefaultProfile,
        baseUrl: p.baseUrl,
        model: p.model,
      })),
      [
        {
          profileId: 'custom',
          isDefaultProfile: true,
          baseUrl: 'https://api.deepseek.com/v1',
          model: 'deepseek-reasoner',
        },
        {
          profileId: 'ollama',
          isDefaultProfile: false,
          baseUrl: 'http://127.0.0.1:11434/v1',
          model: 'qwen3:8b',
        },
        {
          profileId: 'moonshot',
          isDefaultProfile: false,
          baseUrl: 'https://api.moonshot.cn/v1',
          model: 'kimi-k2-0711-preview',
        },
      ],
    );

    // Stored 0600 provider-keys.json mirrors active DeepSeek in providers.custom while preserving all 3 in customProfiles
    const storedBeforeSwitch = JSON.parse(fs.readFileSync(keysPath, 'utf8'));
    assert.equal(storedBeforeSwitch.activeCustomProfile, 'custom');
    assert.equal(storedBeforeSwitch.providers.custom.baseUrl, 'https://api.deepseek.com/v1');
    assert.equal(storedBeforeSwitch.providers.custom.model, 'deepseek-reasoner');
    assert.equal(Object.keys(storedBeforeSwitch.customProfiles).length, 3);

    // 2. Verify savedProbeCredential isolates keys per profileId & origin
    const crossProbe = await postJson(`${stack.baseUrl}/api/onboarding/verify-provider`, {
      provider: 'custom',
      profileId: 'moonshot',
      baseUrl: 'https://api.deepseek.com/v1',
    });
    assert.equal(crossProbe.status, 400, 'moonshot profileId must never forward DeepSeek saved key');

    // 3. Activate non-default Moonshot profile via PUT /api/settings with customProfileId
    const activateMoonshot = await fetchJson(`${stack.baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        settings: {
          activeProviderKind: 'custom',
          providerKind: 'custom',
          customProfileId: 'moonshot',
          rootRuntime: 'api',
          projectRuntime: 'api',
        },
      }),
    });
    assert.equal(activateMoonshot.status, 200, activateMoonshot.rawText);

    const persistedSettings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    assert.equal(persistedSettings.customProfileId, undefined);
    assert.equal(persistedSettings.providerBaseUrl, 'https://api.moonshot.cn/v1');
    assert.equal(persistedSettings['model.root'], 'kimi-k2-0711-preview');
    assert.equal(persistedSettings.defaultModel, 'kimi-k2-0711-preview');

    const storedAfterSwitch = JSON.parse(fs.readFileSync(keysPath, 'utf8'));
    assert.equal(storedAfterSwitch.activeCustomProfile, 'moonshot');
    assert.equal(storedAfterSwitch.providers.custom.baseUrl, 'https://api.moonshot.cn/v1');
    assert.equal(storedAfterSwitch.providers.custom.model, 'kimi-k2-0711-preview');
    assert.equal(storedAfterSwitch.customProfiles.custom.model, 'deepseek-reasoner');
    assert.equal(storedAfterSwitch.customProfiles.ollama.model, 'qwen3:8b');

    const actorAfterSwitch = await fetchJson(`${stack.baseUrl}/api/agents/agent1`);
    assert.equal(
      (actorAfterSwitch.body.agent as { model?: string | null } | undefined)?.model,
      'kimi-k2-0711-preview',
    );

    // 4. Delete inactive Ollama profile -> active Moonshot runtime & model stay untouched
    const deleteInactive = await fetchJson(
      `${stack.baseUrl}/api/settings/provider-keys/custom?profileId=ollama`,
      { method: 'DELETE' },
    );
    assert.equal(deleteInactive.status, 200, deleteInactive.rawText);
    assert.equal(JSON.parse(fs.readFileSync(settingsPath, 'utf8'))['model.root'], 'kimi-k2-0711-preview');

    // 5. Delete active Moonshot profile -> promotes remaining DeepSeek profile and reconciles settings & root actor
    const deleteActive = await fetchJson(
      `${stack.baseUrl}/api/settings/provider-keys/custom?profileId=moonshot`,
      { method: 'DELETE' },
    );
    assert.equal(deleteActive.status, 200, deleteActive.rawText);

    const reconciledSettings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    assert.equal(reconciledSettings.providerBaseUrl, 'https://api.deepseek.com/v1');
    assert.equal(reconciledSettings['model.root'], 'deepseek-reasoner');
    assert.equal(reconciledSettings.defaultModel, 'deepseek-reasoner');

    const actorAfterDelete = await fetchJson(`${stack.baseUrl}/api/agents/agent1`);
    assert.equal(
      (actorAfterDelete.body.agent as { model?: string | null } | undefined)?.model,
      'deepseek-reasoner',
    );
  });
});

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import fs, { existsSync, readFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { NODE_SETUP_POLICY_FILENAME, readCliDispatchBlockReason } from '../../node/src/index.ts';
import { inspectConfiguredApiProviders, provisionInstanceHmacSecrets, resolveActorRoleModelPolicy, selectDelegateTarget, validatePolicyDocument } from '../../platform/src/index.ts';
import { runFixtureTurn } from '../../runner/test/helpers/mock-turn.ts';
import { createModelProvider } from '../../runner/src/index.ts';
import { defaultMaxConcurrent } from '../src/routes/runner-concurrency.ts';
import { fetchJson, postJson } from './helpers/http.ts';
import { type GatewayStackHandle, startGatewayStack } from './helpers/stack.ts';
import { makeTmpDir, writeJson } from './helpers/tmp.ts';

describe("Settings API model normalization and slash-prefixed IDs", () => {
  async function setup(t: TestContext, provider: string, model: string, saved?: string) {
    const route = `api:${provider}/${model}`;
    const gw = await startGatewayStack({
      seed(db, { settingsPath, dir }) {
        writeJson(settingsPath, {
          activeProviderKind: provider, rootRuntime: 'api', projectRuntime: 'api', 'model.root': saved ?? model,
        });
        writeJson(path.join(dir, 'policy.json'), { schemaVersion: 1, defaultModel: route });
        const insert = db.raw.prepare(`INSERT INTO actors (id, kind, name, status, model, work_dir, updated_at)
          VALUES (?, ?, ?, 'idle', ?, ?, ?)`);
        insert.run('root', 'root', 'Root', saved?.replace(/^api:/, '') ?? null, dir, Date.now());
        insert.run('worker1', 'worker', 'Worker', null, dir, Date.now());
      },
      gatewayOptions: ({ dir }) => ({ policyFilePath: path.join(dir, 'policy.json'), env: { LEAF_DATA_DIR: dir } }),
    });
    t.after(gw.cleanup);
    const url = gw.baseUrl + '/api/settings';
    const save = async (value: string) => {
      const settings = { 'model.root': value, 'model.project': value, worker: value };
      const res = await fetchJson(url, {
        method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ settings }),
      });
      assert.equal(res.status, 200, res.rawText);
      return JSON.parse(readFileSync(gw.settingsPath, 'utf8'));
    };
    const { body, status } = await fetchJson<{
      models: string[]; file: { rootModel: string }; fields: { key: string; value: string }[];
      settings: Record<string, string>;
    }>(url);
    assert.equal(status, 200);
    return { gw, route, body, save };
  }

  async function chat(t: TestContext, gw: GatewayStackHandle, kind: 'custom' | 'openai', expected: string, actorId = 'root') {
    const models: string[] = [];
    const server = http.createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      const { model } = JSON.parse(body);
      models.push(model);
      if (req.url !== '/v1/chat/completions' || model !== expected) return res.writeHead(404).end();
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => server.close());
    const addr = server.address();
    assert.ok(addr && typeof addr !== 'string');
    const provider = createModelProvider({ kind, apiMode: 'chat', apiKey: 'test', baseUrl: `http://127.0.0.1:${addr.port}/v1`, retry: false });
    const say = await postJson(gw.baseUrl + '/api/say', { text: 'hello', to: actorId });
    assert.equal(say.status, 200, say.rawText);
    const turn = await runFixtureTurn({
      actorId, sessionId: 'settings', provider, dbPath: gw.dbPath, tracesDir: gw.tracesDir,
      socketPath: gw.socketPath, settingsPath: gw.settingsPath, retryMaxAttempts: 1, env: { LEAF_DATA_DIR: gw.dir },
    });
    assert.deepEqual(models, [expected]);
    assert.equal(turn.status, 'completed', turn.reason);
  }

  for (const [provider, model] of [['openai', 'gpt-5'], ['custom', 'qwen2.5-coder:7b'], ['custom', 'google/gemini-2.5-pro']] as const) {
    it(`sends the settings option unchanged to ${provider} for ${model}`, async (t) => {
      const { gw, body, save } = await setup(t, provider, model);
      await save(body.models[0]);
      await chat(t, gw, provider, model);
      assert.deepEqual(body.models, [model]);
      assert.equal(body.file.rootModel, model);
      assert.equal(body.fields.find(f => f.key === 'worker')?.value, model);
    });

    it(`normalizes an old dropdown submission for all roles (${model})`, async (t) => {
      const { gw, route, save } = await setup(t, provider, model);
      const settings = await save(route);
      for (const key of ['model.root', 'worker']) assert.equal(settings[key], model);
      assert.equal(Object.hasOwn(settings, 'model.project'), false);
      assert.equal(gw.gateway.store.getAgent('root')?.model, model);
      for (const requestedCli of ['auto', 'api']) {
        const target = selectDelegateTarget({
          requestedCli, settings, runtimePolicy: validatePolicyDocument({ schemaVersion: 1 }),
          getActorModel: () => null, detectCli: () => null, getApiInfo: () => inspectConfiguredApiProviders({}, {}),
        });
        assert.equal(target.actorModel, route);
      }
    });
  }

  it('recovers an already affected root without resaving', async (t) => {
    const { gw, body } = await setup(t, 'custom', 'org/name:tag', 'api:custom/org/name:tag');
    await chat(t, gw, 'custom', 'org/name:tag');
    assert.equal(body.settings['model.root'], 'org/name:tag');
  });

  it('preserves an intentional slash ID even when its prefix matches the provider', async (t) => {
    const { gw } = await setup(t, 'openai', 'gpt-5', 'openai/gpt-5');
    await chat(t, gw, 'openai', 'openai/gpt-5');
  });

  it('recovers a legacy un-resaved model.project setting into unified worker independently of the root', async (t) => {
    const { gw } = await setup(t, 'openai', 'gpt-5');
    const diskSettings = JSON.parse(readFileSync(gw.settingsPath, 'utf8'));
    writeJson(gw.settingsPath, { ...diskSettings, 'model.project': 'api:openai/gpt-4o' });
    const { body, status } = await fetchJson<{ settings: Record<string, string> }>(gw.baseUrl + '/api/settings');
    assert.equal(status, 200);
    assert.equal(body.settings.worker, 'gpt-4o');
    assert.equal(Object.hasOwn(body.settings, 'model.project'), false);
    const target = selectDelegateTarget({
      requestedCli: 'auto',
      settings: JSON.parse(readFileSync(gw.settingsPath, 'utf8')),
      runtimePolicy: validatePolicyDocument({ schemaVersion: 1 }),
      getActorModel: () => null,
      detectCli: () => null,
      getApiInfo: () => inspectConfiguredApiProviders({}, {}),
    });
    assert.equal(target.actorModel, 'api:openai/gpt-4o');
    gw.db.raw.prepare('UPDATE actors SET model = ? WHERE id = ?').run(target.actorModel, 'worker1');
    await chat(t, gw, 'openai', 'gpt-4o', 'worker1');
  });
});

describe('Gateway PUT /api/settings blocks unauthenticated CLI and unconfigured/model-less API switches', () => {
  it('rejects switching to a needs_sign_in CLI (via recent local-tools scan or scanner) and leaves settings untouched', async (t) => {
    const home = makeTmpDir('leaf-i5047-cli-');
    let claudeReadiness: 'needs_sign_in' | 'ready' = 'needs_sign_in';
    const stack = await startGatewayStack({
      seed(_db, { settingsPath }) {
        writeJson(settingsPath, {
          onboardingCompleted: true,
          rootRuntime: 'codex-cli',
          projectRuntime: 'codex-cli',
          providerKind: 'local_cli',
          activeProviderKind: 'local_cli',
          'desktop.imports': {
            codingCliIds: ['cli-codex'],
            primaryCodingCliId: 'cli-codex',
          },
        });
      },
      gatewayOptions: ({ dir }) => ({
        requireAuth: false,
        env: { HOME: home, LEAF_DATA_DIR: dir },
        scanLocalOnboardingTools: async () => ({
          ok: true,
          platform: 'linux',
          scannedAt: new Date().toISOString(),
          scanLatencyMs: 5,
          codingClis: [
            {
              id: 'cli-codex',
              name: 'Codex CLI',
              binaryPath: '/usr/local/bin/codex',
              version: '0.98.0',
              readiness: 'ready',
              credential: { kind: 'oauth_session', locator: 'codex', uploaded: false },
            },
            {
              id: 'cli-claude-code',
              name: 'Claude Code',
              binaryPath: '/usr/local/bin/claude',
              version: '2.4.1',
              readiness: claudeReadiness,
              credential: claudeReadiness === 'ready'
                ? { kind: 'oauth_session', locator: 'claude', uploaded: false }
                : null,
            },
          ],
          localModels: [],
        }),
      }),
    });
    t.after(async () => {
      await stack.cleanup();
      fs.rmSync(home, { recursive: true, force: true });
    });

    const scanRes = await fetchJson(`${stack.baseUrl}/api/onboarding/local-tools`);
    assert.equal(scanRes.status, 200);

    // Attempt to switch to unauthenticated Claude Code via LocalToolsImportWizard payload -> 400 CLI_NOT_SIGNED_IN
    const rejected = await fetchJson<{ code?: string; error?: string; message?: string }>(`${stack.baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        settings: {
          rootRuntime: 'claude-cli',
          projectRuntime: 'claude-cli',
          providerKind: 'local_cli',
          activeProviderKind: 'local_cli',
          'desktop.imports': {
            codingCliIds: ['cli-codex', 'cli-claude-code'],
            primaryCodingCliId: 'cli-claude-code',
          },
        },
      }),
    });
    assert.equal(rejected.status, 400, rejected.rawText);
    assert.equal(rejected.body.code, 'CLI_NOT_SIGNED_IN');
    assert.match(String(rejected.body.message ?? rejected.body.error ?? ''), /Claude Code.*需登录/);

    // Disk settings must still be codex-cli
    const onDisk = JSON.parse(fs.readFileSync(stack.settingsPath, 'utf8')) as Record<string, unknown>;
    assert.equal(onDisk.rootRuntime, 'codex-cli');
    assert.equal(onDisk.projectRuntime, 'codex-cli');

    // After signing in and re-scanning, switching to Claude Code succeeds
    claudeReadiness = 'ready';
    assert.equal((await fetchJson(`${stack.baseUrl}/api/onboarding/local-tools`)).status, 200);
    const allowed = await fetchJson(`${stack.baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        settings: {
          rootRuntime: 'claude-cli',
          projectRuntime: 'claude-cli',
          providerKind: 'local_cli',
          activeProviderKind: 'local_cli',
          'desktop.imports': {
            codingCliIds: ['cli-codex', 'cli-claude-code'],
            primaryCodingCliId: 'cli-claude-code',
          },
        },
      }),
    });
    assert.equal(allowed.status, 200, allowed.rawText);
    const updatedDisk = JSON.parse(fs.readFileSync(stack.settingsPath, 'utf8')) as Record<string, unknown>;
    assert.equal(updatedDisk.rootRuntime, 'claude-cli');
  });

  it('rejects switching to API without credentials or without a custom model, and auto-binds provider when valid', async (t) => {
    const home = makeTmpDir('leaf-i5047-api-');
    const stack = await startGatewayStack({
      seed(_db, { settingsPath }) {
        writeJson(settingsPath, {
          onboardingCompleted: true,
          rootRuntime: 'codex-cli',
          projectRuntime: 'codex-cli',
          providerKind: 'local_cli',
          activeProviderKind: 'local_cli',
        });
      },
      gatewayOptions: ({ dir }) => ({
        requireAuth: false,
        env: { HOME: home, LEAF_DATA_DIR: dir },
      }),
    });
    t.after(async () => {
      await stack.cleanup();
      fs.rmSync(home, { recursive: true, force: true });
    });

    const putSettings = (settings: Record<string, unknown>) =>
      fetchJson<{ code?: string; error?: string; message?: string; settings?: Record<string, unknown> }>(
        `${stack.baseUrl}/api/settings`,
        {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ settings }),
        },
      );

    // 1. Zero credentials -> switching rootRuntime to api MUST fail with 400 API_NOT_CONFIGURED
    const noCreds = await putSettings({ rootRuntime: 'api' });
    assert.equal(noCreds.status, 400, noCreds.rawText);
    assert.equal(noCreds.body.code, 'API_NOT_CONFIGURED');
    assert.match(String(noCreds.body.message ?? noCreds.body.error ?? ''), /API 尚未配置可用凭证/);

    const diskAfterNoCreds = JSON.parse(fs.readFileSync(stack.settingsPath, 'utf8')) as Record<string, unknown>;
    assert.equal(diskAfterNoCreds.rootRuntime, 'codex-cli');
    assert.equal(diskAfterNoCreds.providerKind, 'local_cli');

    for (const [providerKind, expected] of [
      ['ollama', 'PROVIDER_NOT_CONFIGURED'], ['lm_studio', 'PROVIDER_NOT_CONFIGURED'],
      ['openai-compatible', 'PROVIDER_NOT_CONFIGURED'], ['lm-studio', 'API_NOT_CONFIGURED'],
      ['rt-ollama', 'API_NOT_CONFIGURED'], ['vllm', 'API_NOT_CONFIGURED'],
    ]) {
      const result = await putSettings({ rootRuntime: 'api', providerKind, providerBaseUrl: 'https://relay.example/v1' });
      assert.equal(result.status, 400, result.rawText);
      assert.equal(result.body.code, expected, providerKind);
    }

    // 2. Configure a custom provider key WITHOUT a model -> switching to api without model MUST fail with 400 API_MODEL_REQUIRED
    const keysPath = path.join(stack.dir, 'provider-keys.json');
    writeJson(keysPath, {
      version: 1,
      defaultProvider: 'custom',
      providers: {
        custom: {
          baseUrl: 'https://proxy.example/v1',
          slots: [{ apiKey: 'sk-custom-test-1234', baseUrl: 'https://proxy.example/v1' }],
        },
      },
    });

    const noModel = await putSettings({ rootRuntime: 'api' });
    assert.equal(noModel.status, 400, noModel.rawText);
    assert.equal(noModel.body.code, 'API_MODEL_REQUIRED');
    assert.match(String(noModel.body.message ?? noModel.body.error ?? ''), /默认模型/);

    // 3. Providing an explicit model succeeds AND heals providerKind from local_cli -> custom
    const withModel = await putSettings({ rootRuntime: 'api', 'model.root': 'qwen3-coder' });
    assert.equal(withModel.status, 200, withModel.rawText);
    const diskAfterCustom = JSON.parse(fs.readFileSync(stack.settingsPath, 'utf8')) as Record<string, unknown>;
    assert.equal(diskAfterCustom.rootRuntime, 'api');
    assert.equal(diskAfterCustom.providerKind, 'custom');
    assert.equal(diskAfterCustom.activeProviderKind, 'custom');
    assert.equal(diskAfterCustom['model.root'], 'qwen3-coder');

    // A legacy Console payload includes runtimeMode but omits projectRuntime.
    // It must switch both scopes and all runtime aliases together, otherwise
    // the worker side keeps the previous CLI selection on disk.
    writeJson(stack.settingsPath, {
      onboardingCompleted: true,
      rootRuntime: 'codex-cli',
      projectRuntime: 'codex-cli',
      runtimeMode: 'codex-cli',
      providerKind: 'custom',
      activeProviderKind: 'custom',
    });
    const legacySwitch = await putSettings({ rootRuntime: 'api', runtimeMode: 'api', 'model.root': 'qwen3-coder' });
    assert.equal(legacySwitch.status, 200, legacySwitch.rawText);
    const healed = JSON.parse(fs.readFileSync(stack.settingsPath, 'utf8')) as Record<string, unknown>;
    assert.equal(healed.rootRuntime, 'api');
    assert.equal(healed.projectRuntime, 'api');
    assert.equal(healed.runtimeMode, 'api');
    assert.equal(healed['runtime.root'], 'api');
    assert.equal(healed['runtime.project'], 'api');

    // 4. Official provider (openai) configured in provider-keys.json succeeds even without explicit model (uses official default)
    writeJson(stack.settingsPath, {
      onboardingCompleted: true,
      rootRuntime: 'codex-cli',
      projectRuntime: 'codex-cli',
      providerKind: 'local_cli',
      activeProviderKind: 'local_cli',
    });
    writeJson(keysPath, {
      version: 1,
      defaultProvider: 'openai',
      providers: {
        openai: {
          slots: [{ apiKey: 'sk-openai-test-5678' }],
        },
      },
    });
    const withOfficial = await putSettings({ rootRuntime: 'api' });
    assert.equal(withOfficial.status, 200, withOfficial.rawText);
    const diskAfterOfficial = JSON.parse(fs.readFileSync(stack.settingsPath, 'utf8')) as Record<string, unknown>;
    assert.equal(diskAfterOfficial.rootRuntime, 'api');
    assert.equal(diskAfterOfficial.providerKind, 'openai');
    assert.equal(diskAfterOfficial.activeProviderKind, 'openai');
    assert.ok(typeof diskAfterOfficial['model.root'] === 'string' && diskAfterOfficial['model.root'].length > 0);
    const nodePolicyPath = path.join(path.dirname(stack.settingsPath), NODE_SETUP_POLICY_FILENAME);
    assert.equal(fs.existsSync(nodePolicyPath), false, 'pure API switch without prior node policy must not fabricate node-setup-policy.json');

    // 5. Switching from onboarded CLI back to cloud API cleans stale CLI default overrides in node-setup-policy.json
    //    while preserving policyRev monotonicity and configuredRuntimes history.
    const onboardCli = await putSettings({ rootRuntime: 'codex-cli', onboardingCompleted: true });
    assert.equal(onboardCli.status, 200, onboardCli.raw);
    const policyAfterCli = JSON.parse(fs.readFileSync(nodePolicyPath, 'utf8')) as {
      policyRev: number;
      defaultRuntimeId: string | null;
      defaultModel: string | null;
      selectionOrigin: string | null;
      configuredRuntimes: Array<{ runtimeId: string }>;
    };
    assert.equal(policyAfterCli.defaultRuntimeId, 'codex');
    assert.equal(policyAfterCli.selectionOrigin, 'explicit_user');

    const switchBackToApi = await putSettings({
      rootRuntime: 'api',
      runtimeMode: 'api',
      activeProviderKind: 'openai',
      'model.root': 'openai/gpt-5',
    });
    assert.equal(switchBackToApi.status, 200, switchBackToApi.rawText);
    const settingsAfterApi = JSON.parse(fs.readFileSync(stack.settingsPath, 'utf8')) as Record<string, unknown>;
    assert.equal(settingsAfterApi.rootRuntime, 'api');
    assert.equal(settingsAfterApi.projectRuntime, 'api');
    assert.equal(settingsAfterApi.runtimeMode, 'api');
    assert.equal(settingsAfterApi['runtime.root'], 'api');
    assert.equal(settingsAfterApi['runtime.project'], 'api');

    const policyAfterApi = JSON.parse(fs.readFileSync(nodePolicyPath, 'utf8')) as {
      policyRev: number;
      defaultRuntimeId: string | null;
      defaultModel: string | null;
      selectionOrigin: string | null;
      configuredRuntimes: Array<{ runtimeId: string }>;
    };
    assert.equal(policyAfterApi.defaultRuntimeId, null);
    assert.equal(policyAfterApi.defaultModel, null);
    assert.equal(policyAfterApi.selectionOrigin, null);
    assert.ok(policyAfterApi.policyRev > policyAfterCli.policyRev);
    assert.ok(policyAfterApi.configuredRuntimes.some((entry) => entry.runtimeId === 'codex'));

    // Switching to another CLI via PUT /api/settings syncs node-setup-policy.json to that CLI,
    // and switching back to cloud OpenAI clears the stale CLI default again.
    const switchToClaude = await putSettings({
      rootRuntime: 'claude-cli',
      projectRuntime: 'claude-cli',
      'model.root': 'claude-sonnet-4-5',
    });
    assert.equal(switchToClaude.status, 200, switchToClaude.rawText);
    const policyAfterClaude = JSON.parse(fs.readFileSync(nodePolicyPath, 'utf8')) as {
      policyRev: number;
      defaultRuntimeId: string | null;
      defaultModel: string | null;
    };
    assert.equal(policyAfterClaude.defaultRuntimeId, 'claude');
    assert.equal(policyAfterClaude.defaultModel, 'claude-sonnet-4-5');

    const switchBackToOpenAi = await putSettings({
      rootRuntime: 'api',
      projectRuntime: 'api',
      activeProviderKind: 'openai',
      'model.root': 'gpt-5',
    });
    assert.equal(switchBackToOpenAi.status, 200, switchBackToOpenAi.rawText);
    const policyClearedAgain = JSON.parse(fs.readFileSync(nodePolicyPath, 'utf8')) as {
      policyRev: number;
      defaultRuntimeId: string | null;
      defaultModel: string | null;
    };
    assert.equal(policyClearedAgain.defaultRuntimeId, null);
    assert.equal(policyClearedAgain.defaultModel, null);
    assert.ok(policyClearedAgain.policyRev > policyAfterClaude.policyRev);
  });
});

describe('API/local-model concurrency updates and switching to ready CLI from codingCliIds=[]', () => {
  it('only reduces API concurrency for exact local IDs or loopback, preserving CLI plan limits', () => {
    const remote = { rootRuntime: 'api', providerBaseUrl: 'https://relay.example:11434/v1' };
    for (const providerKind of ['ollama', 'lmstudio']) assert.equal(defaultMaxConcurrent({ ...remote, providerKind }), 1);
    for (const providerKind of ['lm_studio', 'lm-studio', 'rt-ollama', 'OLLAMA', 'vllm', 'openai', 'custom', 'openai-compatible']) {
      assert.equal(defaultMaxConcurrent({ ...remote, providerKind }), 3, providerKind);
    }
    const loopback = { rootRuntime: 'api', providerKind: 'custom', providerBaseUrl: 'http://localhost:8000/v1' };
    assert.equal(defaultMaxConcurrent(loopback), 1);
    assert.equal(defaultMaxConcurrent({ ...loopback, rootRuntime: 'codex-cli' }, 'pro'), 6);
  });

  it('updates maxConcurrent directly for Ollama/API users and preserves modelRuntimeIds when authorizing a ready CLI', async (t) => {
    const home = makeTmpDir('leaf-i5073-gw-');
    const stack = await startGatewayStack({
      seed(_db, { settingsPath }) {
        writeJson(settingsPath, {
          onboardingCompleted: true,
          rootRuntime: 'api',
          projectRuntime: 'api',
          providerKind: 'ollama',
          activeProviderKind: 'custom',
          providerBaseUrl: 'http://127.0.0.1:11434/v1',
          maxConcurrent: 1,
          'desktop.imports': {
            codingCliIds: [],
            modelRuntimeIds: ['rt-ollama'],
          },
        });
      },
      gatewayOptions: ({ dir }) => ({
        requireAuth: false,
        env: { HOME: home, LEAF_DATA_DIR: dir },
        scanLocalOnboardingTools: async () => ({
          ok: true,
          platform: 'linux',
          scannedAt: new Date().toISOString(),
          scanLatencyMs: 3,
          codingClis: [
            {
              id: 'cli-codex',
              name: 'Codex CLI',
              binaryPath: '/usr/local/bin/codex',
              version: '0.98.0',
              readiness: 'ready',
              credential: { kind: 'oauth_session', locator: 'codex', uploaded: false },
            },
          ],
          localModels: [],
        }),
      }),
    });
    t.after(async () => {
      await stack.cleanup();
      fs.rmSync(home, { recursive: true, force: true });
    });

    const put = (settings: Record<string, unknown>) =>
      fetchJson<{ ok?: boolean; settings?: Record<string, unknown>; error?: string }>(`${stack.baseUrl}/api/settings`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ settings }),
      });

    // 1. Local model / API user edits maxConcurrent directly
    const apiConcurrency = await put({ maxConcurrent: 3 });
    assert.equal(apiConcurrency.status, 200, apiConcurrency.rawText);
    assert.equal(apiConcurrency.body.settings?.maxConcurrent, 3);
    const afterApi = JSON.parse(fs.readFileSync(stack.settingsPath, 'utf8')) as Record<string, unknown>;
    assert.equal(afterApi.maxConcurrent, 3);
    assert.match(readCliDispatchBlockReason(stack.settingsPath, 'codex') ?? '', /^cli_not_authorized:/);

    // 2. Switching to ready Codex CLI authorizes cli-codex, initializes cliMaxConcurrent, and keeps modelRuntimeIds
    const switchToCodex = await put({
      rootRuntime: 'codex-cli',
      'desktop.imports': {
        codingCliIds: ['cli-codex'],
        primaryCodingCliId: 'cli-codex',
      },
    });
    assert.equal(switchToCodex.status, 200, switchToCodex.rawText);
    const afterSwitch = JSON.parse(fs.readFileSync(stack.settingsPath, 'utf8')) as Record<string, unknown>;
    assert.equal(afterSwitch.rootRuntime, 'codex-cli');
    assert.deepEqual(afterSwitch['desktop.imports'], {
      codingCliIds: ['cli-codex'],
      primaryCodingCliId: 'cli-codex',
      modelRuntimeIds: ['rt-ollama'],
    });
    assert.deepEqual(afterSwitch.cliMaxConcurrent, { 'cli-codex': 3 });
    assert.equal(readCliDispatchBlockReason(stack.settingsPath, 'codex'), undefined);
  });
});

describe('launch project cwd suggestion and keyless WSL2/Docker/LAN local providers', () => {
  it('prefers valid existing Git/project cwd as suggestedWorkspaceDir and exposes both project and ~/LeafAgent quick paths', async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'l5265-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const fakeHome = path.join(tmp, 'home');
    const gitRepo = path.join(fakeHome, 'projects', 'demo-app');
    const pkgProject = path.join(fakeHome, 'projects', 'node-app');
    const emptyDir = path.join(fakeHome, 'projects', 'empty-dir');
    fs.mkdirSync(path.join(gitRepo, '.git'), { recursive: true });
    fs.mkdirSync(pkgProject, { recursive: true });
    fs.writeFileSync(path.join(pkgProject, 'package.json'), '{"name":"node-app"}\n');
    fs.mkdirSync(emptyDir, { recursive: true });

    const defaultLeafAgent = path.join(fakeHome, 'LeafAgent');

    // 1. Existing Git repo via real process.cwd() (no LEAF_LAUNCH_CWD)
    const prevCwd = process.cwd();
    let gwGit: Awaited<ReturnType<typeof startGatewayStack>> | undefined;
    try {
      process.chdir(gitRepo);
      gwGit = await startGatewayStack({
        dir: path.join(tmp, 'd1'),
        gatewayOptions: {
          env: { HOME: fakeHome, LEAF_DATA_DIR: path.join(tmp, 'd1') },
        },
      });

      const statusGit = await fetchJson<Record<string, unknown>>(`${gwGit.baseUrl}/api/onboarding/status`);
      assert.equal(statusGit.status, 200);
      const canonicalGitRepo = fs.realpathSync(gitRepo);
      assert.equal(statusGit.body.workspaceDir, null);
      assert.equal(statusGit.body.suggestedWorkspaceDir, canonicalGitRepo);
      assert.equal(statusGit.body.defaultWorkspaceDir, defaultLeafAgent);
      assert.equal(statusGit.body.launchWorkspaceDir, canonicalGitRepo);
      assert.equal(statusGit.body.workspaceExists, true);
      assert.equal(statusGit.body.workspaceValid, true);
      assert.deepEqual(statusGit.body.workspaceQuickPaths, [
        { label: '当前项目目录', path: canonicalGitRepo },
        { label: '默认工作目录', path: defaultLeafAgent },
      ]);
    } finally {
      process.chdir(prevCwd);
      await gwGit?.cleanup();
    }

    // 2. Non-Git project with package.json
    const gwPkg = await startGatewayStack({
      dir: path.join(tmp, 'd2'),
      gatewayOptions: {
        env: { HOME: fakeHome, LEAF_LAUNCH_CWD: pkgProject, LEAF_DATA_DIR: path.join(tmp, 'd2') },
      },
    });
    t.after(gwPkg.cleanup);
    const statusPkg = await fetchJson<Record<string, unknown>>(`${gwPkg.baseUrl}/api/onboarding/status`);
    assert.equal(statusPkg.status, 200);
    assert.equal(statusPkg.body.suggestedWorkspaceDir, fs.realpathSync(pkgProject));
    assert.equal(statusPkg.body.workspaceExists, true);

    // 3. Rejected / unsafe dirs ($HOME, os.tmpdir()) and empty non-project dir fall back to ~/LeafAgent
    for (const [idx, cwd] of [fakeHome, os.tmpdir(), emptyDir].entries()) {
      const gwFallback = await startGatewayStack({
        dir: path.join(tmp, `df${idx}`),
        gatewayOptions: {
          env: { HOME: fakeHome, LEAF_LAUNCH_CWD: cwd, LEAF_DATA_DIR: path.join(tmp, `df${idx}`) },
        },
      });
      t.after(gwFallback.cleanup);
      const st = await fetchJson<Record<string, unknown>>(`${gwFallback.baseUrl}/api/onboarding/status`);
      assert.equal(st.status, 200);
      assert.equal(st.body.suggestedWorkspaceDir, defaultLeafAgent, `expected fallback for cwd=${cwd}`);
      assert.equal(st.body.launchWorkspaceDir, null);
      assert.equal(st.body.workspaceExists, false);
      assert.deepEqual(st.body.workspaceQuickPaths, [{ label: '默认工作目录', path: defaultLeafAgent }]);
    }
  });

  it('verifies and saves keyless WSL2/Docker/LAN/Tailscale local providers while keeping public cloud key checks and SSRF guards', async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'l5266-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const probedUrls: string[] = [];
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      probedUrls.push(url);
      if (url.endsWith('/models')) {
        return Response.json({ object: 'list', data: [{ id: 'qwen3:14b' }] });
      }
      if (url.endsWith('/api/tags')) {
        return Response.json({ models: [{ name: 'qwen3:14b' }] });
      }
      return new Response('not found', { status: 404 });
    };

    const keysPath = path.join(tmp, 'provider-keys.json');
    const gw = await startGatewayStack({
      dir: tmp,
      gatewayOptions: {
        providerKeysPath: keysPath,
        fetchImpl: mockFetch,
        env: { HOME: path.join(tmp, 'home'), LEAF_DATA_DIR: tmp },
      },
    });
    t.after(gw.cleanup);

    // 1. Keyless verify-provider succeeds with real probe for WSL2, Docker, LAN, Tailscale, IPv6 ULA
    for (const [providerKind, baseUrl] of [
      ['ollama', 'http://192.168.1.50:11434/v1'],
      ['custom', 'http://172.24.16.1:11434/v1'],
      ['lmstudio', 'http://10.0.0.8:1234/v1'],
      ['custom', 'http://100.64.1.20:11434/v1'],
      ['custom', 'http://[fd12:3456:789a::1]:11434/v1'],
    ] as const) {
      const res = await postJson<Record<string, unknown>>(`${gw.baseUrl}/api/onboarding/verify-provider`, {
        providerKind,
        baseUrl,
        apiKey: '',
      });
      assert.equal(res.status, 200, `${baseUrl}: ${res.raw}`);
      assert.equal(res.body.ok, true, `${baseUrl}: ${res.raw}`);
      assert.deepEqual(res.body.models, ['qwen3:14b']);
    }
    assert.ok(probedUrls.length >= 5, 'must issue real network probes for keyless LAN/WSL2 endpoints');

    // 2. Save keyless LAN endpoint via /api/settings/provider-keys (never copies prior cloud key)
    const seedCloud = await postJson<Record<string, unknown>>(`${gw.baseUrl}/api/settings/provider-keys`, {
      provider: 'custom',
      baseUrl: 'https://relay-cloud.example/v1',
      apiKey: 'sk-cloud-secret-9999',
      model: 'cloud-model',
      setAsRuntime: false,
    });
    assert.equal(seedCloud.status, 200, seedCloud.raw);

    const saveLan = await postJson<Record<string, unknown>>(`${gw.baseUrl}/api/settings/provider-keys`, {
      provider: 'custom',
      baseUrl: 'http://192.168.1.50:11434/v1',
      apiKey: '',
      setAsRuntime: true,
    });
    assert.equal(saveLan.status, 200, saveLan.raw);
    assert.equal(saveLan.body.ok, true);
    const stored = JSON.parse(fs.readFileSync(keysPath, 'utf8')) as {
      providers?: { custom?: { baseUrl?: string; model?: string; slots?: Array<{ apiKey?: string }> } };
    };
    assert.equal(stored.providers?.custom?.baseUrl, 'http://192.168.1.50:11434/v1');
    assert.equal(stored.providers?.custom?.model, 'qwen3:14b');
    assert.equal(stored.providers?.custom?.slots?.[0]?.apiKey, 'ollama');

    // 3. Public cloud URLs without API Key still fail with 400; SSRF metadata hosts still fail with 400 SSRF
    const cloudNoKey = await postJson<Record<string, unknown>>(`${gw.baseUrl}/api/onboarding/verify-provider`, {
      providerKind: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      apiKey: '',
    });
    assert.equal(cloudNoKey.status, 400);
    assert.equal(cloudNoKey.body.code, 'INVALID_PROVIDER_CONFIG');

    const cloudSaveNoKey = await postJson<Record<string, unknown>>(`${gw.baseUrl}/api/settings/provider-keys`, {
      provider: 'custom',
      baseUrl: 'https://another-cloud.example/v1',
      apiKey: '',
    });
    assert.equal(cloudSaveNoKey.status, 400);

    for (const ssrfUrl of [
      'http://169.254.169.254/v1',
      'http://100.100.100.200/v1',
      'http://[fd00:ec2::254]/v1',
      'http://metadata.google.internal/v1',
    ]) {
      const ssrfRes = await postJson<Record<string, unknown>>(`${gw.baseUrl}/api/onboarding/verify-provider`, {
        providerKind: 'ollama',
        baseUrl: ssrfUrl,
        apiKey: '',
      });
      assert.equal(ssrfRes.status, 400, `${ssrfUrl}: ${ssrfRes.raw}`);
      assert.match(ssrfRes.raw, /SSRF/);
    }
  });
});

describe("Onboarding worker model override retention and retirement", () => {
  async function setup(t: TestContext, initial: Record<string, string> = {}) {
    const gw = await startGatewayStack({
      seed: (_, { settingsPath }) => writeJson(settingsPath, initial),
      gatewayOptions: ({ dir }) => ({
        providerKeysPath: path.join(dir, 'provider-keys.json'),
        policyFilePath: path.join(dir, 'policy.json'),
        env: { HOME: dir, LEAF_DATA_DIR: dir, ...provisionInstanceHmacSecrets(dir, {}) },
      }),
    });
    t.after(gw.cleanup);
    const settings = () => JSON.parse(readFileSync(gw.settingsPath, 'utf8'));
    const onboard = async (body: Record<string, unknown>) => {
      const res = body.settings
        ? await postJson(gw.baseUrl + '/api/settings', body)
        : await postJson(gw.baseUrl + '/api/settings/provider-keys', body);
      assert.equal(res.status, 200, res.rawText);
    };
    const autoModel = () => {
      const runtimePolicy = validatePolicyDocument(JSON.parse(readFileSync(path.join(gw.dir, 'policy.json'), 'utf8')));
      const keys = path.join(gw.dir, 'provider-keys.json');
      return selectDelegateTarget({
        requestedCli: 'auto', settings: settings(), runtimePolicy,
        rolePolicy: resolveActorRoleModelPolicy(runtimePolicy, { kind: 'worker' }),
        getApiInfo: () => inspectConfiguredApiProviders(existsSync(keys) ? JSON.parse(readFileSync(keys, 'utf8')) : {}, {}),
        getActorModel: () => null, detectCli: () => null,
      }).actorModel;
    };
    return { gw, settings, onboard, autoModel };
  }

  it('onboarding keeps a worker override on the same provider and retires it on a provider switch', async t => {
    const { gw, settings, onboard, autoModel } = await setup(t);
    const openai = { provider: 'openai', apiKey: 'test-key', model: 'gpt-4.1' };
    await onboard(openai);
    const worker = 'openai/gpt-4.1-mini';
    const saved = await postJson(gw.baseUrl + '/api/settings', { settings: { worker } });
    assert.equal(saved.status, 200, saved.rawText);
    await onboard({ ...openai, model: 'gpt-5' });
    assert.equal(settings().worker, worker);
    assert.equal(autoModel(), 'api:openai/gpt-4.1-mini');

    await onboard({ provider: 'anthropic', apiKey: 'test-key', model: 'claude-sonnet-4-6' });
    assert.equal(autoModel(), 'api:anthropic/claude-sonnet-4-6');
    assert.equal(settings().worker, undefined);
    const live = await fetchJson<{ settings: Record<string, unknown> }>(gw.baseUrl + '/api/settings');
    assert.equal(live.status, 200);
    assert.equal(live.body.settings.worker, undefined);
  });

  it('CLI onboarding clears worker and both fallback keys before auto dispatch', async t => {
    const { settings, onboard, autoModel } = await setup(t, {
      rootRuntime: 'claude-cli', projectRuntime: 'claude-cli', worker: 'claude-sonnet-4-6',
      'model.worker': 'sonnet', 'model.project': 'opus',
    });
    await onboard({ settings: { rootRuntime: 'codex-cli', projectRuntime: 'codex-cli', 'model.root': 'gpt-5.4', onboardingCompleted: true } });
    assert.equal(autoModel(), 'delegate:codex/gpt-5.4');
    for (const key of ['worker', 'model.worker', 'model.project']) assert.equal(settings()[key], undefined);
  });

  it('onboarding compares the background runtime even when the root already uses the target CLI', async t => {
    const { settings, onboard, autoModel } = await setup(t, {
      rootRuntime: 'codex-cli', projectRuntime: 'api', worker: 'openai/gpt-4.1-mini',
    });
    await onboard({ settings: { rootRuntime: 'codex-cli', projectRuntime: 'codex-cli', 'model.root': 'gpt-5.4', onboardingCompleted: true } });
    assert.equal(settings().worker, undefined);
    assert.equal(autoModel(), 'delegate:codex/gpt-5.4');
  });

  it('switching custom API endpoints retires even an unqualified legacy worker model', async t => {
    const { settings, onboard, autoModel } = await setup(t, {
      rootRuntime: 'api', projectRuntime: 'api', activeProviderKind: 'custom',
      providerBaseUrl: 'http://127.0.0.1:11434/v1', 'model.project': 'old-model',
    });
    await onboard({ provider: 'custom', baseUrl: 'http://127.0.0.1:1234/v1', model: 'new-model' });
    assert.equal(autoModel(), 'api:custom/new-model');
    assert.equal(settings()['model.project'], undefined);
  });

  it('leaf settings reports a single worker value for legacy get, set and reset', async t => {
    const { gw, settings } = await setup(t, { 'model.project': 'sonnet' });
    const cli = async (...args: string[]) => {
      const { stdout } = await promisify(execFile)(process.execPath, [
        path.resolve(import.meta.dirname, '../../cli/bin/leaf.mjs'), 'settings', ...args,
      ], { env: { HOME: gw.dir, LEAF_DATA_DIR: gw.dir, LEAF_GATEWAY_BASE_URL: gw.baseUrl } });
      return JSON.parse(stdout);
    };
    assert.deepEqual(await cli('set', 'model.project=claude-sonnet-4-6'), {
      offline: false, before: { worker: 'sonnet' }, after: { worker: 'claude-sonnet-4-6' },
    });
    assert.equal(settings()['model.project'], undefined);
    assert.deepEqual((await cli('get', 'model.project')).settings, { worker: 'claude-sonnet-4-6' });
    assert.deepEqual(await cli('set', 'worker=opus', 'model.project=sonnet'), {
      offline: false, before: { worker: 'claude-sonnet-4-6' }, after: { worker: 'opus' },
    });
    assert.deepEqual(await cli('reset', 'model.project'), {
      offline: false, before: { worker: 'opus' }, after: { worker: null },
    });
    assert.equal(settings().worker, undefined);

    await gw.gateway.close();
    writeJson(gw.settingsPath, { 'model.project': 'sonnet' });
    assert.deepEqual(await cli('get', 'worker', 'model.project'), { offline: true, settings: { worker: 'sonnet' } });
    assert.deepEqual(settings(), { 'model.project': 'sonnet' });
  });

  it('reads and saves model.tool, syncing policy.roleModels.tool only', async (t) => {
    const gw = await startGatewayStack({
      seed(db, { settingsPath, dir }) {
        writeJson(settingsPath, {
          activeProviderKind: 'openai',
          rootRuntime: 'api',
          projectRuntime: 'api',
          'model.root': 'gpt-4.1',
        });
        writeJson(path.join(dir, 'policy.json'), { schemaVersion: 1 });
        db.raw.prepare(`INSERT INTO actors (id, kind, name, status, model, work_dir, updated_at)
          VALUES (?, ?, ?, 'idle', ?, ?, ?)`).run('root', 'root', 'Root', 'gpt-4.1', dir, Date.now());
      },
      gatewayOptions: ({ dir }) => ({
        policyFilePath: path.join(dir, 'policy.json'),
        env: { LEAF_DATA_DIR: dir },
      }),
    });
    t.after(gw.cleanup);

    const policyPath = path.join(gw.dir, 'policy.json');
    const readPolicy = () => JSON.parse(readFileSync(policyPath, 'utf8')) as {
      roleModels?: { tool?: { model?: string }; dream?: { model?: string; sandboxMode?: string } };
    };
    const putSettings = (settings: Record<string, unknown>) =>
      fetchJson<{ ok?: boolean; settings?: Record<string, unknown> }>(gw.baseUrl + '/api/settings', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ settings }),
      });

    // 1. Saving bare API model.tool syncs roleModels.tool
    const r1 = await putSettings({ 'model.tool': 'gpt-4o-mini' });
    assert.equal(r1.status, 200, r1.rawText);
    assert.equal(r1.body.settings?.['model.tool'], 'gpt-4o-mini');
    assert.equal(readPolicy().roleModels?.tool?.model, 'api:openai/gpt-4o-mini');
    assert.equal(readPolicy().roleModels?.dream, undefined);

    // 2. Updating model.tool updates the tool role
    const r2 = await putSettings({ 'model.tool': 'agy-cli/gemini-helium' });
    assert.equal(r2.status, 200, r2.rawText);
    assert.equal(r2.body.settings?.['model.tool'], 'agy-cli/gemini-helium');
    assert.equal(readPolicy().roleModels?.tool?.model, 'agy-cli/gemini-helium');
    assert.equal(readPolicy().roleModels?.dream, undefined);

    // 3. Clearing model.tool back to auto removes settings key and unsets tool
    const r3 = await putSettings({ 'model.tool': '' });
    assert.equal(r3.status, 200, r3.rawText);
    assert.equal(r3.body.settings?.['model.tool'], undefined);
    assert.equal(readPolicy().roleModels?.tool?.model, undefined);
    assert.equal(readPolicy().roleModels?.dream, undefined);

    // 4. Retired role settings are discarded when saving or clearing model.tool
    writeJson(policyPath, {
      schemaVersion: 1,
      roleModels: { dream: { model: 'claude/claude-haiku-4-5', sandboxMode: 'read_only' } },
    });
    const r4 = await putSettings({ 'model.tool': 'gpt-4o-mini' });
    assert.equal(r4.status, 200, r4.rawText);
    assert.equal(readPolicy().roleModels?.tool?.model, 'api:openai/gpt-4o-mini');
    assert.equal(readPolicy().roleModels?.dream, undefined);

    const r5 = await putSettings({ 'model.tool': 'auto' });
    assert.equal(r5.status, 200, r5.rawText);
    assert.equal(readPolicy().roleModels?.tool?.model, undefined);
    assert.equal(readPolicy().roleModels?.dream, undefined);

    // 5. GET /api/settings surfaces policy.roleModels.tool.model when settings.json omits model.tool
    writeJson(policyPath, {
      schemaVersion: 1,
      roleModels: { tool: { model: 'api:openai/gpt-4o-mini' } },
    });
    const getRes = await fetchJson<{ settings: Record<string, unknown> }>(gw.baseUrl + '/api/settings');
    assert.equal(getRes.status, 200);
    assert.equal(getRes.body.settings['model.tool'], 'gpt-4o-mini');

    // 6. Rejects non-string model.tool
    const bad = await putSettings({ 'model.tool': 12345 });
    assert.equal(bad.status, 400);
  });
});

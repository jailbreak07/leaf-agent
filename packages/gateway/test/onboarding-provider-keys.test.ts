import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { KernelClient, KernelServer, openKernelDb } from '../../kernel/src/index.ts';
import { readCliDispatchBlockReason } from '../../node/src/index.ts';
import { PolicyStore, scrubLiveLeafEnv } from '../../platform/src/index.ts';
import { resolveModelProviderFromEnv, resolveProviderForActorModel } from '../../runner/src/host-turn-env.ts';
import { resolveCandidateAgentTypes } from '../../node/src/index.ts';
import { getCliOnboardingFallbackCommand } from '../src/routes/onboarding-cli-actions.ts';
import {
  probeProviderEndpoint,
  readMergedSettings,
  validateProviderBaseUrl,
} from '../src/routes/onboarding.ts';
import { defaultMaxConcurrent } from '../src/routes/runner-concurrency.ts';
import { applyRuntimeModeToActorModel } from '../src/routes/settings.ts';
import { GatewayServer, startGateway } from '../src/server.ts';
import { RuntimeSettingsStore } from '../src/settings-store.ts';
import { fetchJson, postJson } from './helpers/http.ts';
import { createIsolatedRouteContext } from './helpers/route-context.ts';
import { startGatewayStack } from './helpers/stack.ts';
import { makeTmpDir, writeJson } from './helpers/tmp.ts';

async function withIsolatedGateway(
  tmpRoot: string,
  name: string,
  fn: (ctx: { url: string; dataDir: string; policyPath: string; policyStore: PolicyStore }) => Promise<void>,
): Promise<void> {
  const dataDir = path.join(tmpRoot, name);
  const fakeHome = path.join(dataDir, 'home');
  fs.mkdirSync(fakeHome, { recursive: true });
  const policyPath = path.join(dataDir, 'policy.json');
  const policyStore = new PolicyStore({ policyFilePath: policyPath, warnStream: { write: () => true } });
  const stack = await startGatewayStack({
    dir: dataDir,
    gatewayOptions: {
      providerKeysPath: path.join(dataDir, 'provider-keys.json'),
      policyFilePath: policyPath,
      policyStore,
      env: { HOME: fakeHome, LEAF_DATA_DIR: dataDir, OPENAI_API_KEY: '', ANTHROPIC_API_KEY: '', GEMINI_API_KEY: '' },
    },
  });
  const kc = new KernelClient(stack.socketPath);
  await kc.connect();
  await kc.request({
    op: 'actor.upsert',
    actor: { id: 'agent1', kind: 'root', name: 'Leaf', status: 'idle', workDir: fakeHome },
  });
  try {
    await fn({ url: stack.baseUrl, dataDir, policyPath, policyStore });
  } finally {
    await kc.close();
    await stack.cleanup();
  }
}

it('verify-provider reuses only the saved same-origin default slot, including Anthropic relays', async (t) => {
  const saved = 'saved-test-key-5171';
  const baseUrl = 'https://relay.example/v1';
  const calls: { url: string; headers: Headers }[] = [];
  const stack = await startGatewayStack({
    gatewayOptions: ({ dir }) => ({
      providerKeysPath: path.join(dir, 'provider-keys.json'),
      env: { HOME: dir, LEAF_DATA_DIR: dir, TEST_LLM_API_KEY: 'test-env-5171', OPENAI_API_KEY: 'ambient-5171' },
      fetchImpl: async (url, init) => {
        calls.push({ url: String(url), headers: new Headers(init?.headers) });
        return Response.json({ data: [{ id: 'claude-test' }, { id: saved }] });
      },
    }),
  });
  t.after(stack.cleanup);
  const endpoint = stack.baseUrl + '/api/onboarding/verify-provider';
  const keyFile = path.join(stack.dir, 'provider-keys.json');
  const verify = (url: string, extra = {}) => postJson(endpoint, { providerKind: 'anthropic', baseUrl: url, ...extra });
  assert.equal((await verify(baseUrl)).status, 400);
  assert.equal((await verify('https://api.openai.com/v1', { providerKind: 'openai' })).status, 400, 'ambient credentials are not saved slots');
  writeJson(keyFile, { providers: { openai: { apiKey: saved } } });
  assert.equal((await verify('https://api.openai.com/v1', { providerKind: 'custom' })).status, 400, 'a custom request cannot borrow official credentials');
  writeJson(keyFile, { providers: { custom: {
    apiKey: saved, baseUrl: 'https://other.example', slots: [{ id: 'default', baseUrl }],
  } } });
  assert.equal((await verify(baseUrl)).status, 400, 'a keyless slot cannot borrow a flat key bound elsewhere');
  writeJson(keyFile, { providers: { custom: { apiMode: 'anthropic', slots: [
    { id: 'secondary', baseUrl: 'https://other.example', apiKey: 'secondary' },
    { id: 'default', baseUrl, apiKey: saved },
  ] } } });
  for (const url of ['https://other.example/v1', 'http://relay.example/v1', 'https://relay.example:444/v1']) {
    assert.equal((await verify(url)).status, 400);
  }
  assert.equal((await verify(baseUrl, { provider: 'openai' })).status, 400, 'explicit slot selection cannot fall back to custom');
  assert.equal(calls.length, 0);
  const result = await verify('https://RELAY.example:443/other', { provider: 'custom' });
  assert.equal(result.body.ok, true);
  assert.equal(result.rawText.includes(saved), false);
  assert.deepEqual(result.body.models, ['claude-test']);
  assert.equal(calls[0]?.headers.get('x-api-key'), saved);
  assert.equal(calls[0]?.headers.get('authorization'), null);
  assert.equal(calls[0]?.url, 'https://RELAY.example:443/other/v1/models');
  assert.equal((await verify(baseUrl)).body.ok, true, 'support clients sending only the Anthropic protocol');
  assert.equal(calls[1]?.headers.get('x-api-key'), saved);
  await verify(baseUrl, { apiKey: 'explicit-5171' });
  assert.equal(calls[2]?.headers.get('x-api-key'), 'explicit-5171');

  writeJson(keyFile, { providers: { custom: { baseUrl, apiKeyEnv: 'TEST_LLM_API_KEY' } } });
  assert.equal((await verify(baseUrl, { providerKind: 'custom' })).body.ok, true);
  assert.equal(calls[3]?.headers.get('authorization'), 'Bearer test-env-5171');
  writeJson(keyFile, { providers: { custom: { baseUrl, apiKeyEnv: 'OPENAI_API_KEY' } } });
  assert.equal((await verify(baseUrl)).status, 400);
  assert.equal(calls.length, 4, 'a disallowed environment target must not be probed');
});

describe('host credentials do not complete onboarding', () => {
  for (const key of ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY']) {
    it(`keeps the wizard available with empty settings and ${key}`, async (t) => {
      const stack = await startGatewayStack({
        seed: (_, { settingsPath }) => writeJson(settingsPath, {}),
        gatewayOptions: ({ dir }) => ({ env: { HOME: dir, LEAF_DATA_DIR: dir, [key]: 'test-key-4725' } }),
      });
      t.after(stack.cleanup);
      const status = await fetchJson<{
        providers: { apiKeyEnv: string }[];
        onboardingCompleted: boolean;
        configuredRuntimeCount: number;
        configuredModels: string[];
      }>(`${stack.baseUrl}/api/onboarding/status`);
      assert.equal(status.status, 200);
      assert.equal(status.body.providers[0]?.apiKeyEnv, key);
      assert.equal(status.body.onboardingCompleted, false);
      assert.equal(status.body.configuredRuntimeCount, 0);
      assert.deepEqual(status.body.configuredModels, []);
      const boot = await fetchJson(`${stack.baseUrl}/api/bootstrap`);
      assert.equal(boot.status, 200);
      assert.equal(boot.body.onboardingDone, false);
    });
  }

  for (const [settings, completed] of [
    [{ onboardingCompleted: true }, true],
    [{ rootRuntime: 'codex-cli' }, true],
    [{ rootRuntime: 'api', 'model.root': 'gpt-5' }, true],
    [{ providerBaseUrl: 'http://localhost:11434' }, true],
    [{ onboardingCompleted: false, rootRuntime: 'codex-cli' }, false],
  ] as const) {
    it(`respects existing settings ${JSON.stringify(settings)}`, async (t) => {
      const stack = await startGatewayStack({
        seed: (_, { settingsPath }) => writeJson(settingsPath, settings),
        gatewayOptions: ({ dir }) => ({ env: { HOME: dir, LEAF_DATA_DIR: dir } }),
      });
      t.after(stack.cleanup);
      assert.equal((await fetchJson(`${stack.baseUrl}/api/onboarding/status`)).body.onboardingCompleted, completed);
      assert.equal((await fetchJson(`${stack.baseUrl}/api/bootstrap`)).body.onboardingDone, completed);
    });
  }
});

describe('Provider activation defaults', () => {
  it('persists worker models and concurrency for OpenAI and Ollama', async (t) => {
    const tmp = makeTmpDir('leaf-i4343-gw-');
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    // Custom API onboarding (OpenAI) -> roleModels.worker.model = 'api:openai/gpt-4o'
    await withIsolatedGateway(tmp, 'api', async ({ url, policyPath }) => {
      const res = await fetch(`${url}/api/settings/provider-keys`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          provider: 'openai',
          apiKey: 'sk-test-onboarding-key-123456',
          model: 'gpt-4o',
        }),
      });
      assert.equal(res.status, 200);
      const policyDoc = JSON.parse(fs.readFileSync(policyPath, 'utf8')) as {
        runnerMaxConcurrency?: number;
        roleModels?: { worker?: { model?: string } };
      };
      assert.equal(policyDoc.roleModels?.worker?.model, 'api:openai/gpt-4o');
      assert.equal(policyDoc.runnerMaxConcurrency, 3);
    });

    // Local Ollama onboarding (loopback baseUrl, no API key) -> roleModels.worker.model = 'api:custom/qwen3:8b'
    await withIsolatedGateway(tmp, 'ollama', async ({ url, policyPath }) => {
      const res = await fetch(`${url}/api/settings/provider-keys`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          baseUrl: 'http://127.0.0.1:11434/v1',
          model: 'qwen3:8b',
        }),
      });
      assert.equal(res.status, 200);
      const policyDoc = JSON.parse(fs.readFileSync(policyPath, 'utf8')) as {
        runnerMaxConcurrency?: number;
        roleModels?: { worker?: { model?: string } };
      };
      assert.equal(policyDoc.roleModels?.worker?.model, 'api:custom/qwen3:8b');
      assert.equal(policyDoc.runnerMaxConcurrency, 1);
    });
  });
});

it('keeps worker routing in sync with API key activation and deletion', async (t) => {
  const tmp = makeTmpDir('leaf-4540-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  await withIsolatedGateway(tmp, 'api', async ({ url, dataDir, policyStore }) => {
    const endpoint = `${url}/api/settings/provider-keys`;
    const env = { HOME: dataDir, LEAF_DATA_DIR: dataDir, PATH: '' };
    const save = async (provider: string, setAsRuntime = true) => {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ provider, apiKey: 'test-key-123456789', setAsRuntime }),
      });
      assert.equal(res.status, 200, await res.text());
    };
    const remove = async (provider: string) => {
      const res = await fetch(`${endpoint}/${provider}`, { method: 'DELETE' });
      assert.equal(res.status, 200, await res.text());
    };
    const worker = () => policyStore.getSnapshot({ force: true }).policy.roleModels?.worker;
    const checkRoute = (kind: string, expected: string) => {
      const model = worker()?.model;
      assert.equal(model, expected);
      const { provider } = resolveModelProviderFromEnv(env);
      assert.equal(resolveProviderForActorModel(model, provider, new Map(), env)?.kind, kind);
    };
    const openai = 'api:openai/gpt-6.2-sol';
    const anthropic = 'api:anthropic/claude-sonnet-5-6';
    await save('openai');
    checkRoute('openai', openai);
    await save('anthropic', false);
    checkRoute('openai', openai);
    await save('anthropic');
    checkRoute('anthropic', anthropic);
    await remove('openai');
    checkRoute('anthropic', anthropic);

    await save('openai', false);
    const custom = 'api:anthropic/claude-haiku-4-5';
    policyStore.update({ roleModels: { worker: { model: custom } } }, { actorId: 'owner' });
    await remove('openai');
    checkRoute('anthropic', custom);

    // A policy left behind by an earlier version can disagree with the active provider.
    await save('openai', false);
    policyStore.update({ roleModels: { worker: { model: openai, effort: 'high' } } }, { actorId: 'owner' });
    await remove('openai');
    checkRoute('anthropic', anthropic);
    await save('openai', false);
    await remove('anthropic');
    checkRoute('openai', openai);
    await remove('openai');
    assert.equal(worker()?.model, undefined);
    assert.equal(worker()?.effort, 'high');

    policyStore.update({ roleModels: { worker: { model: 'codex/gpt-5.4' } } }, { actorId: 'owner' });
    await save('openai');
    assert.equal(worker()?.model, 'codex/gpt-5.4');
    await remove('openai');
    assert.equal(worker()?.model, 'codex/gpt-5.4');
  });
});

it('activates proxy and custom models across settings, root actor and worker', async (t) => {
  const tmp = makeTmpDir('leaf-4541-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  await withIsolatedGateway(tmp, 'api', async ({ url, dataDir, policyStore }) => {
    const activate = async (provider: string, expected?: string, baseUrl?: string, model?: string) => {
      const res = await fetch(`${url}/api/settings/provider-keys`, {
        method: model ? 'PUT' : 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ provider, apiKey: 'test-key-123456789', setAsRuntime: true, baseUrl, model }),
      });
      assert.equal(res.status, 200, await res.text());
      const settings = JSON.parse(fs.readFileSync(path.join(dataDir, 'settings.json'), 'utf8'));
      assert.equal(settings.activeProviderKind, provider);
      assert.equal(settings.providerBaseUrl, baseUrl || undefined);
      assert.equal(settings.defaultModel, expected);
      assert.equal(settings['model.root'], expected);
      const { agent } = (await (await fetch(`${url}/api/agents/agent1`)).json()) as { agent: { model?: string } };
      assert.equal(agent.model ?? undefined, expected);
      assert.equal(
        policyStore.getSnapshot({ force: true }).policy.roleModels?.worker?.model,
        `api:${provider}${expected ? `/${expected}` : ''}`,
      );
    };
    const proxy = 'https://relay.example.com/v1';
    await activate('openai', 'gpt-6.2-sol');
    await activate('anthropic', 'claude-sonnet-5-6', proxy);
    await activate('gemini', 'gemini-3.8-flash', proxy);
    await activate('openai', 'gpt-6.2-sol', proxy);
    await activate('custom', undefined, proxy);
    await activate('custom', 'relay-model', proxy, 'relay-model');
    await activate('custom', 'relay-model', proxy);
    await activate('custom', 'relay-model', `${proxy}/other`);
    await activate('custom', undefined, 'https://other-relay.example.com/v1');
    await activate('anthropic', 'claude-sonnet-5-6', proxy);
    await activate('gemini', 'gemini-3.8-flash', '');
  });
});

describe('Gateway onboarding, cli-models, cli-action & settings accept cli-kimi and cli-pi', () => {
  it('accepts cli-kimi and cli-pi for model probes, CLI actions and settings', async (t) => {
    assert.equal(applyRuntimeModeToActorModel('kimi-k2', 'kimi'), 'kimi/kimi-k2');
    assert.equal(applyRuntimeModeToActorModel('kimi-cli/kimi-k2', 'oar-kimi'), 'oar-kimi/kimi-k2');
    assert.equal(applyRuntimeModeToActorModel('claude-sonnet-4-5', 'pi'), 'pi/claude-sonnet-4-5');
    assert.equal(applyRuntimeModeToActorModel('pi-rpc/claude-sonnet-4-5', 'oar-pi'), 'oar-pi/claude-sonnet-4-5');
    assert.ok(resolveCandidateAgentTypes('kimi').candidates.includes('oar-kimi'));
    assert.ok(resolveCandidateAgentTypes('pi').candidates.includes('oar-pi'));

    assert.equal(getCliOnboardingFallbackCommand('cli-kimi', 'login', 'linux'), 'kimi login');
    assert.equal(getCliOnboardingFallbackCommand('cli-pi', 'login', 'linux'), 'pi auth login <provider>');
    assert.match(getCliOnboardingFallbackCommand('cli-kimi', 'install', 'linux'), /code\.kimi\.com/);
    assert.match(getCliOnboardingFallbackCommand('cli-pi', 'install', 'linux'), /@earendil-works\/pi-coding-agent/);

    const stack = await startGatewayStack({
      prefix: 'leaf-i4444-gw-',
      gatewayOptions: {
        availableModels: ['kimi-k2', 'claude-sonnet-4-5'],
        defaultModel: 'kimi-k2',
        buildId: 'test-i4444',
        probeCliModels: async (req) => ({
          ok: true,
          cliId: req.cliId,
          source: 'live',
          authState: 'authenticated',
          defaultModel: req.cliId === 'cli-kimi' ? 'kimi-k2' : 'anthropic/claude-sonnet-4-5',
          models: [
            {
              id: req.cliId === 'cli-kimi' ? 'kimi-k2' : 'anthropic/claude-sonnet-4-5',
              source: 'live',
              isDefault: true,
            },
          ],
          cached: false,
          latencyMs: 5,
        }),
        runCliOnboardingAction: (_spec, _opts, callbacks) => {
          setTimeout(() => {
            callbacks.onOutput('ok\n');
            callbacks.onFinish({ ok: true, exitCode: 0, message: 'done' });
          }, 5);
          return { cancel: () => {} };
        },
      },
    });
    t.after(stack.cleanup);
    const { baseUrl } = stack;


    for (const cliId of ['cli-kimi', 'cli-pi']) {
      const modelsRes = await fetch(`${baseUrl}/api/onboarding/cli-models`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cliId }),
      });
      const modelsBody = (await modelsRes.json()) as Record<string, unknown>;
      assert.equal(modelsRes.status, 200, `POST /api/onboarding/cli-models rejected ${cliId}: ${JSON.stringify(modelsBody)}`);
      assert.equal(modelsBody.cliId, cliId);

      const actionRes = await fetch(`${baseUrl}/api/onboarding/cli-action`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cliId, action: 'install' }),
      });
      const actionBody = (await actionRes.json()) as Record<string, unknown>;
      assert.notEqual(actionRes.status, 400, `POST /api/onboarding/cli-action rejected ${cliId}: ${JSON.stringify(actionBody)}`);
      assert.ok(actionRes.status === 200 || actionRes.status === 202);
    }

    for (const runtimeMode of ['kimi', 'kimi-cli', 'oar-kimi', 'pi', 'pi-cli', 'pi-rpc', 'oar-pi']) {
      const res = await fetch(`${baseUrl}/api/settings`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ runtimeMode, rootRuntime: runtimeMode }),
      });
      assert.equal(res.status, 200, `PUT /api/settings rejected runtimeMode=${runtimeMode}`);
    }
  });
});

describe('deleting a provider key routes the next root turn cleanly', () => {
  const openai = { apiKey: 'test-openai' };
  const anthropic = { apiKey: 'test-anthropic' };
  const current = 'openai/gpt-4o';

  for (const scenario of [
    { remove: 'openai', providers: { openai, anthropic }, expected: 'anthropic', model: 'claude-sonnet-5-6' },
    { remove: 'anthropic', providers: { openai, anthropic }, expected: 'openai', model: current },
    { remove: 'openai', providers: { openai, anthropic }, expected: 'anthropic', model: 'claude-sonnet-5-6', actorOnly: true },
    { remove: 'openai', providers: { openai }, expected: undefined, model: undefined },
    {
      remove: 'openai',
      providers: { openai, gemini: { apiKeyEnv: 'GEMINI_API_KEY' }, anthropic: { ...anthropic, model: 'claude-haiku-4-5' } },
      expected: 'anthropic',
      model: 'claude-haiku-4-5',
      bare: true,
    },
  ]) {
    it(`deleting ${scenario.remove} routes the next root turn to ${scenario.model ?? 'no provider'}${scenario.actorOnly ? ' (actor only)' : ''}`, async (t) => {
      const dir = makeTmpDir('leaf-4527-');
      const settingsPath = path.join(dir, 'settings.json');
      const providerKeysPath = path.join(dir, 'provider-keys.json');
      const env = { HOME: dir, LEAF_DATA_DIR: dir, PATH: '' };
      const model = scenario.bare ? 'gpt-4o' : current;
      writeJson(providerKeysPath, { version: 1, defaultProvider: 'openai', providers: scenario.providers });
      writeJson(settingsPath, {
        rootRuntime: 'api',
        activeProviderKind: 'openai',
        providerKind: 'openai',
        ...(scenario.actorOnly ? {} : { 'model.root': model, defaultModel: model }),
      });
      const stack = await startGatewayStack({
        dir,
        gatewayOptions: { providerKeysPath, env },
      });
      const client = new KernelClient(stack.socketPath);
      await client.connect();
      await client.request({ op: 'actor.upsert', actor: { id: 'agent1', kind: 'root', name: 'Leaf', status: 'idle', model } });
      t.after(async () => {
        await client.close();
        await stack.cleanup();
        fs.rmSync(dir, { recursive: true, force: true });
      });

      const res = await fetch(`${stack.baseUrl}/api/settings/provider-keys/${scenario.remove}`, { method: 'DELETE' });
      assert.equal(res.status, 200, await res.text());
      const keys = JSON.parse(fs.readFileSync(providerKeysPath, 'utf8'));
      const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
      assert.equal(keys.defaultProvider, scenario.expected);
      assert.equal(keys.providers[scenario.remove], undefined);
      assert.equal(settings.activeProviderKind, scenario.expected);
      assert.equal(settings.providerKind, scenario.expected);
      assert.equal(settings['model.root'], scenario.model);
      assert.equal(settings.defaultModel, scenario.model);
      const { agent } = (await (await fetch(`${stack.baseUrl}/api/agents/agent1`)).json()) as {
        agent: { model: string | null };
      };
      assert.equal(agent.model ?? undefined, scenario.model);
      const { provider } = resolveModelProviderFromEnv(env);
      assert.equal(resolveProviderForActorModel(agent.model, provider, new Map(), env)?.kind, scenario.expected);
      if (scenario.expected === 'anthropic') {
        assert.throws(() => resolveProviderForActorModel(current, provider, new Map(), env), /openai.*API Key/);
      }
    });
  }
});

describe('D2: Gateway onboarding & 0600 provider-keys persistence with zero plaintext echo + rootRuntime fix', () => {
  let tmpDir: string;
  let workspaceDir: string;
  let dbPath: string;
  let tracesDir: string;
  let uploadsDir: string;
  let settingsPath: string;
  let providerKeysPath: string;
  let socketPath: string;
  let kernelDb: ReturnType<typeof openKernelDb>;
  let kernel: KernelServer;
  let kc: KernelClient;
  let gw: GatewayServer;
  let baseUrl: string;
  let probeCalls: Array<{ url: string; headers: Record<string, string>; redirect?: string }>;
  let probeResponseStatus = 200;

  async function seedRoot() {
    await kc.request({
      op: 'actor.upsert',
      actor: {
        id: 'root',
        kind: 'root',
        name: 'Leaf',
        status: 'idle',
        model: 'gpt-4o',
        workDir: workspaceDir,
      },
    });
  }

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-gw-d2-onboard-'));
    const dataDir = path.join(tmpDir, 'data');
    workspaceDir = path.join(tmpDir, 'workspace');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(workspaceDir, { recursive: true });
    dbPath = path.join(dataDir, 'state.db');
    tracesDir = path.join(dataDir, 'traces');
    uploadsDir = path.join(dataDir, 'uploads');
    settingsPath = path.join(dataDir, 'settings.json');
    providerKeysPath = path.join(dataDir, 'provider-keys.json');
    socketPath = path.join(dataDir, 'kernel.sock');
    probeCalls = [];

    kernelDb = openKernelDb(dbPath);
    kernel = new KernelServer(kernelDb, {
      socketPath,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
    });
    await kernel.start();
    kc = new KernelClient(socketPath);
    await kc.connect();

    await seedRoot();

    const mockFetch: typeof fetch = async (input, init) => {
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const hdrs: Record<string, string> = {};
      if (init?.headers && typeof init.headers === 'object') {
        for (const [k, v] of Object.entries(init.headers as Record<string, string>)) {
          hdrs[k.toLowerCase()] = String(v);
        }
      }
      probeCalls.push({ url: urlStr, headers: hdrs, redirect: init?.redirect });
      return new Response(JSON.stringify({ data: [{ id: 'gpt-4o' }] }), {
        status: probeResponseStatus,
        headers: { 'content-type': 'application/json' },
      });
    };

    gw = await startGateway({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      uploadsDir,
      settingsPath,
      providerKeysPath,
      socketPath,
      availableModels: [],
      defaultModel: null,
      fetchImpl: mockFetch,
      env: {
        ...scrubLiveLeafEnv(process.env, [], ['FEISHU_']),
        LEAF_DATA_DIR: tmpDir,
        OPENAI_API_KEY: '',
        ANTHROPIC_API_KEY: '',
        GEMINI_API_KEY: '',
      },
    });
    baseUrl = gw.address().url;
  });

  after(async () => {
    await gw.close();
    await kc.close();
    await kernel.close();
    kernelDb.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('persists custom API key + baseUrl to 0600 provider-keys.json, probes endpoint, writes rootRuntime=api, and NEVER echoes plaintext key', async () => {
    const secretKey = 'sk-proj-' + 'd2-ultra-secret-value-998877';
    probeResponseStatus = 200;

    const postRes = await fetchJson(`${baseUrl}/api/settings/provider-keys`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        provider: 'openai',
        baseUrl: 'https://relay.example.test/v1/',
        apiKey: secretKey,
        model: 'gpt-4o',
        workspaceDir,
        probe: true,
      }),
    });

    assert.equal(postRes.status, 200, postRes.rawText);
    assert.equal(postRes.body.ok, true);
    assert.equal(postRes.body.rootRuntime, 'api');
    assert.equal(postRes.body.projectRuntime, 'api');
    assert.equal(postRes.body.onboardingCompleted, true);
    assert.equal(postRes.rawText.includes(secretKey), false, 'HTTP response must NEVER echo plaintext apiKey');

    const cred = postRes.body.credential as Record<string, unknown>;
    assert.equal(cred.provider, 'openai');
    assert.equal(cred.configured, true);
    assert.equal(cred.keyFingerprint, '****8877');
    assert.equal(cred.baseUrl, 'https://relay.example.test/v1');

    const probe = postRes.body.probe as Record<string, unknown>;
    assert.equal(probe.ok, true);
    assert.equal(probe.status, 200);
    assert.equal(probe.endpointChecked, 'https://relay.example.test/v1/models');
    assert.equal(probeCalls.length, 1);
    assert.equal(probeCalls[0]!.redirect, 'manual');
    assert.equal(probeCalls[0]!.headers.authorization, `Bearer ${secretKey}`);

    // Verify 0600 file permissions and exact KeyPool structure on disk
    assert.equal(fs.existsSync(providerKeysPath), true);
    if (process.platform !== 'win32') {
      const mode = fs.lstatSync(providerKeysPath).mode & 0o777;
      assert.equal(mode, 0o600, `Expected 0600 on provider-keys.json, got 0${mode.toString(8)}`);
    }
    const diskKeys = JSON.parse(fs.readFileSync(providerKeysPath, 'utf8')) as {
      version: number;
      providers: { openai: { baseUrl: string; slots: Array<{ id: string; apiKey: string; baseUrl: string }> } };
    };
    assert.equal(diskKeys.version, 1);
    assert.equal(diskKeys.providers.openai.baseUrl, 'https://relay.example.test/v1');
    assert.equal(diskKeys.providers.openai.slots[0]?.apiKey, secretKey);
    assert.equal(diskKeys.providers.openai.slots[0]?.baseUrl, 'https://relay.example.test/v1');

    // Verify settings.json contains NO plaintext secret, and HAS rootRuntime/projectRuntime/providerBaseUrl
    const rawSettings = fs.readFileSync(settingsPath, 'utf8');
    assert.equal(rawSettings.includes(secretKey), false, 'settings.json must NEVER contain plaintext apiKey');
    const diskSettings = JSON.parse(rawSettings) as Record<string, unknown>;
    assert.equal(diskSettings.rootRuntime, 'api');
    assert.equal(diskSettings.projectRuntime, 'api');
    assert.equal(diskSettings.providerBaseUrl, 'https://relay.example.test/v1');
    assert.equal(diskSettings.onboardingCompleted, true);

    // Verify GET /api/onboarding/status, GET /api/settings, GET /api/settings/provider-keys never leak secret
    for (const ep of ['/api/onboarding/status', '/api/settings', '/api/settings/provider-keys']) {
      const r = await fetchJson(`${baseUrl}${ep}`);
      assert.equal(r.status, 200, `${ep} failed: ${r.rawText}`);
      assert.equal(r.rawText.includes(secretKey), false, `${ep} must NEVER echo plaintext apiKey`);
    }

    const boot = await fetchJson(`${baseUrl}/api/bootstrap`);
    assert.equal(boot.status, 200);
    assert.equal(boot.body.onboardingDone, true);
  });

  it('rejects redirects during probe before saving (unless saveOnProbeFailure=true) and prevents credential leakage on invalid baseUrl', async () => {
    probeResponseStatus = 302;
    const secretKey = 'sk-redirect-secret-554433';
    const res = await fetchJson(`${baseUrl}/api/settings/provider-keys`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        provider: 'custom',
        baseUrl: 'https://redirect.example.test/v1',
        apiKey: secretKey,
        probe: true,
      }),
    });
    assert.equal(res.status, 422);
    assert.equal(res.body.ok, false);
    assert.equal(res.rawText.includes(secretKey), false);
    const probe = res.body.probe as Record<string, unknown>;
    assert.equal(probe.ok, false);
    assert.equal(probe.status, 302);
    assert.match(String(probe.detail), /redirect/i);

    // Must NOT have persisted custom provider when probe failed without saveOnProbeFailure
    const listAfterFail = await fetchJson(`${baseUrl}/api/settings/provider-keys`);
    assert.equal(
      (listAfterFail.body.providers as Array<{ provider: string }>).some((p) => p.provider === 'custom'),
      false,
    );

    // With saveOnProbeFailure: true, saves cleanly while still reporting probe.ok=false and zero key echo
    const forcedSave = await fetchJson(`${baseUrl}/api/settings/provider-keys`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        provider: 'custom',
        baseUrl: 'https://redirect.example.test/v1',
        apiKey: secretKey,
        probe: true,
        saveOnProbeFailure: true,
      }),
    });
    assert.equal(forcedSave.status, 200);
    assert.equal(forcedSave.body.ok, true);
    assert.equal(forcedSave.rawText.includes(secretKey), false);
    assert.equal((forcedSave.body.probe as Record<string, unknown>).ok, false);

    // Rejects bad protocol, query strings, and fragments in baseUrl
    for (const url of [
      'ftp://bad.example.test',
      'https://bad.example.test/v1?key=secret',
      'https://bad.example.test/v1#frag',
    ]) {
      const badUrl = await fetchJson(`${baseUrl}/api/settings/provider-keys`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: 'custom',
          baseUrl: url,
          apiKey: secretKey,
        }),
      });
      assert.equal(badUrl.status, 400);
      assert.equal(badUrl.rawText.includes(secretKey), false);
    }

    // Delete custom provider cleanly
    const delRes = await fetchJson(`${baseUrl}/api/settings/provider-keys/custom`, {
      method: 'DELETE',
    });
    assert.equal(delRes.status, 200);
    assert.equal(delRes.body.removed, true);
  });

  it('writes BOTH rootRuntime and projectRuntime on local_cli onboarding and propagates rootRuntime on PUT /api/settings onboarding', async () => {
    // Deleting the active provider in the preceding test clears the root model.
    await seedRoot();
    // Save the selected CLI and its grants together.
    const res = await fetchJson<{ settings: Record<string, unknown> }>(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        onboardingCompleted: true,
        rootRuntime: 'claude-cli', projectRuntime: 'claude-cli',
        'model.root': '', defaultModel: '', clearDefaultModel: true,
        'desktop.imports': { codingCliIds: ['cli-claude-code', 'cli-codex'] },
        workspaceDir,
      }),
    });
    assert.equal(res.status, 200, res.rawText);
    assert.equal(res.body.settings.rootRuntime, 'claude-cli');
    assert.equal(res.body.settings.projectRuntime, 'claude-cli');

    const rootAfterCli = gw.store.getAgent('root');
    assert.equal(rootAfterCli?.model, 'claude-cli/default');

    // 2. PUT /api/settings with onboardingCompleted=true + projectRuntime='codex-cli' (missing rootRuntime) auto-fills rootRuntime
    const putRes = await fetchJson(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        settings: {
          onboardingCompleted: true,
          providerKind: 'local_cli',
          projectRuntime: 'codex-cli',
        },
      }),
    });
    assert.equal(putRes.status, 200, putRes.rawText);
    const settings = putRes.body.settings as Record<string, unknown>;
    assert.equal(settings.projectRuntime, 'codex-cli');
    assert.equal(settings.rootRuntime, 'codex-cli');
    assert.equal(gw.store.getAgent('root')?.model, 'codex-cli/default');
  });

  it('P1-2: enforces owner auth on provider-keys, /api/onboarding/status, and hides credentials from editor on GET /api/settings', async () => {
    const authTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-gw-d2-auth-'));
    const authKeysPath = path.join(authTmp, 'provider-keys.json');
    fs.writeFileSync(
      authKeysPath,
      JSON.stringify({
        version: 1,
        providers: { openai: { slots: [{ id: 'default', apiKey: 'sk-owner-secret-12345678' }] } },
      }),
      { mode: 0o600 },
    );
    const authGw = await startGateway({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      uploadsDir,
      settingsPath: path.join(authTmp, 'settings.json'),
      providerKeysPath: authKeysPath,
      socketPath,
      requireAuth: true,
      authPassphrase: 'owner-secret-passphrase',
      editorToken: 'editor-only-token',
      env: { ...scrubLiveLeafEnv(process.env, [], ['FEISHU_']), LEAF_DATA_DIR: authTmp },
    });
    try {
      const authUrl = authGw.address().url;
      // Anonymous rejected with 401 on provider-keys AND /api/onboarding/status
      const anonRes = await fetchJson(`${authUrl}/api/settings/provider-keys`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider: 'openai', apiKey: 'sk-anon-12345678' }),
      });
      assert.equal(anonRes.status, 401);

      const anonStatus = await fetchJson(`${authUrl}/api/onboarding/status`);
      assert.equal(anonStatus.status, 401);

      // Editor token rejected with 403 on provider-keys AND /api/onboarding/status
      const editorRes = await fetchJson(`${authUrl}/api/settings/provider-keys`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer editor-only-token',
        },
        body: JSON.stringify({ provider: 'openai', apiKey: 'sk-editor-12345678' }),
      });
      assert.equal(editorRes.status, 403);

      const editorStatus = await fetchJson(`${authUrl}/api/onboarding/status`, {
        headers: { Authorization: 'Bearer editor-only-token' },
      });
      assert.equal(editorStatus.status, 403);

      const editorCatalog = await fetchJson(`${authUrl}/api/settings/provider-models`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer editor-only-token' }, body: '{}',
      });
      assert.equal(editorCatalog.status, 403);

      // Editor on GET /api/settings receives empty credentials: []
      const editorSettings = await fetchJson(`${authUrl}/api/settings`, {
        headers: { Authorization: 'Bearer editor-only-token' },
      });
      assert.equal(editorSettings.status, 200);
      assert.deepEqual(editorSettings.body.credentials, []);

      // Owner login -> can read /api/onboarding/status AND sees redacted credentials on GET /api/settings
      const loginRes = await fetch(`${authUrl}/api/session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ passphrase: 'owner-secret-passphrase' }),
      });
      assert.equal(loginRes.status, 200);
      const cookie = loginRes.headers.get('set-cookie')?.split(';')[0] ?? '';
      assert.ok(cookie);

      const ownerStatus = await fetchJson(`${authUrl}/api/onboarding/status`, {
        headers: { Cookie: cookie },
      });
      assert.equal(ownerStatus.status, 200);
      assert.equal((ownerStatus.body.providers as unknown[]).length, 1);

      const ownerSettings = await fetchJson(`${authUrl}/api/settings`, {
        headers: { Cookie: cookie },
      });
      assert.equal(ownerSettings.status, 200);
      assert.equal((ownerSettings.body.credentials as unknown[]).length, 1);
    } finally {
      await authGw.close();
      fs.rmSync(authTmp, { recursive: true, force: true });
    }
  });

  it('P1-3: fails closed on corrupt/symlink provider-keys.json & symlink parent dir and rejects symlink on DELETE', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-gw-d2-p13-'));
    try {
      // 1. Corrupt provider-keys.json -> HTTP 409 and file untouched
      const corruptPath = path.join(tmp, 'corrupt-keys.json');
      fs.writeFileSync(corruptPath, '{bad json', { mode: 0o600 });
      const gwCorrupt = await startGateway({
        host: '127.0.0.1',
        port: 0,
        stateDbPath: dbPath,
        tracesDir,
        uploadsDir,
        settingsPath: path.join(tmp, 'settings-corrupt.json'),
        providerKeysPath: corruptPath,
        socketPath,
        env: { ...scrubLiveLeafEnv(process.env, [], ['FEISHU_']), LEAF_DATA_DIR: tmp },
      });
      try {
        const res = await fetchJson(`${gwCorrupt.address().url}/api/settings/provider-keys`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ provider: 'openai', apiKey: 'sk-should-not-overwrite-1234' }),
        });
        assert.equal(res.status, 409);
        assert.equal(fs.readFileSync(corruptPath, 'utf8'), '{bad json');
      } finally {
        await gwCorrupt.close();
      }

      // 2. Symlink provider-keys.json -> HTTP 409 on BOTH POST and DELETE
      if (process.platform !== 'win32') {
        const realFile = path.join(tmp, 'real-keys.json');
        fs.writeFileSync(realFile, JSON.stringify({ version: 1, providers: { openai: { slots: [{ id: 'default', apiKey: 'sk-real-12345678' }] } } }));
        const symFile = path.join(tmp, 'sym-keys.json');
        fs.symlinkSync(realFile, symFile);

        const gwSym = await startGateway({
          host: '127.0.0.1',
          port: 0,
          stateDbPath: dbPath,
          tracesDir,
          uploadsDir,
          settingsPath: path.join(tmp, 'settings-sym.json'),
          providerKeysPath: symFile,
          socketPath,
          env: { ...scrubLiveLeafEnv(process.env, [], ['FEISHU_']), LEAF_DATA_DIR: tmp },
        });
        try {
          const postSym = await fetchJson(`${gwSym.address().url}/api/settings/provider-keys`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ provider: 'openai', apiKey: 'sk-sym-overwrite-9999' }),
          });
          assert.equal(postSym.status, 409);

          const delSym = await fetchJson(`${gwSym.address().url}/api/settings/provider-keys/openai`, {
            method: 'DELETE',
          });
          assert.equal(delSym.status, 409);
        } finally {
          await gwSym.close();
        }

        // 3. Symlink parent dir -> HTTP 409 and ZERO lock files created inside target dir
        const targetDir = path.join(tmp, 'symlink-target-dir');
        fs.mkdirSync(targetDir, { recursive: true });
        const linkDir = path.join(tmp, 'link-dir');
        fs.symlinkSync(targetDir, linkDir);
        const gwSymDir = await startGateway({
          host: '127.0.0.1',
          port: 0,
          stateDbPath: dbPath,
          tracesDir,
          uploadsDir,
          settingsPath: path.join(tmp, 'settings-symdir.json'),
          providerKeysPath: path.join(linkDir, 'provider-keys.json'),
          socketPath,
          env: { ...scrubLiveLeafEnv(process.env, [], ['FEISHU_']), LEAF_DATA_DIR: tmp },
        });
        try {
          const postSymDir = await fetchJson(`${gwSymDir.address().url}/api/settings/provider-keys`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ provider: 'openai', apiKey: 'sk-symdir-9999' }),
          });
          assert.equal(postSymDir.status, 409);
          assert.equal(fs.readdirSync(targetDir).length, 0);
        } finally {
          await gwSymDir.close();
        }
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('P1-5 & P2-1: blocks SSRF metadata/link-local probes, probes Gemini with x-goog-api-key, runs probe BEFORE onboardingCompleted, and clears stale baseUrl', async () => {
    // 1. SSRF protection in probeProviderEndpoint (fetch must NEVER be invoked)
    let ssrfFetchCalled = 0;
    const neverFetch: typeof fetch = async () => {
      ssrfFetchCalled += 1;
      return new Response('{}', { status: 200 });
    };
    for (const blockedUrl of [
      'http://169.254.169.254/latest/meta-data',
      'http://[fe80::1]/v1',
      'http://[fd00:ec2::254]/v1',
      'http://metadata.google.internal/computeMetadata/v1',
      'http://[::ffff:169.254.169.254]/v1',
    ]) {
      const r = await probeProviderEndpoint({
        provider: 'custom',
        baseUrl: blockedUrl,
        apiKey: 'sk-ssrf-never-send',
        fetchImpl: neverFetch,
      });
      assert.equal(r.ok, false, `Expected SSRF block for ${blockedUrl}`);
      assert.match(r.detail, /blocked|SSRF/i);
    }
    assert.equal(ssrfFetchCalled, 0, 'SSRF-blocked probe must NEVER invoke fetch');

    // 2. Gemini probe uses x-goog-api-key header against /v1beta/models
    const gemCalls: Array<{ url: string; headers: Record<string, string> }> = [];
    const gemFetch: typeof fetch = async (input, init) => {
      const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const h: Record<string, string> = {};
      for (const [k, v] of Object.entries((init?.headers ?? {}) as Record<string, string>)) {
        h[k.toLowerCase()] = String(v);
      }
      gemCalls.push({ url: u, headers: h });
      return new Response(JSON.stringify({ models: [{ name: 'models/gemini-2.5-flash' }] }), { status: 200 });
    };
    const gemProbe = await probeProviderEndpoint({
      provider: 'gemini',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      apiKey: 'AI' + 'za-gemini-probe-key-1234',
      fetchImpl: gemFetch,
    });
    assert.equal(gemProbe.ok, true);
    assert.equal(gemCalls.length, 1);
    assert.equal(gemCalls[0]!.url, 'https://generativelanguage.googleapis.com/v1beta/models');
    assert.equal(gemCalls[0]!.headers['x-goog-api-key'], 'AI' + 'za-gemini-probe-key-1234');
    assert.equal(gemCalls[0]!.url.includes('AI' + 'za-gemini-probe-key-1234'), false);

    // 3. validateProviderBaseUrl rejects query strings and fragments
    assert.equal(validateProviderBaseUrl('https://relay.example.test/v1?a=1').ok, false);
    assert.equal(validateProviderBaseUrl('https://relay.example.test/v1#section').ok, false);

    // 4. Fresh gateway: Provider activation with probe:true failure must NOT mark onboardingCompleted:true or write keys
    const freshTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-gw-d2-probe-before-'));
    const freshKeysPath = path.join(freshTmp, 'provider-keys.json');
    const freshSettingsPath = path.join(freshTmp, 'settings.json');
    let freshProbeStatus = 401;
    const freshGw = await startGateway({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      uploadsDir,
      settingsPath: freshSettingsPath,
      providerKeysPath: freshKeysPath,
      socketPath,
      env: { HOME: freshTmp, LEAF_DATA_DIR: freshTmp },
      fetchImpl: async () =>
        freshProbeStatus < 400
          ? new Response(JSON.stringify({ data: [{ id: 'gpt-4o' }] }), {
              status: freshProbeStatus,
              headers: { 'content-type': 'application/json' },
            })
          : new Response('unauthorized', { status: freshProbeStatus }),
    });
    try {
      const freshUrl = freshGw.address().url;
      const secret = 'sk-probe-fail-secret-7777';
      const failedOnboard = await fetchJson(`${freshUrl}/api/settings/provider-keys`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: 'openai',
          baseUrl: 'https://relay.example.test/v1',
          apiKey: secret,
          probe: true,
        }),
      });
      assert.equal(failedOnboard.status, 422);
      assert.equal(failedOnboard.body.ok, false);
      assert.equal(failedOnboard.rawText.includes(secret), false);
      assert.equal((failedOnboard.body.probe as Record<string, unknown>).ok, false);
      assert.equal(fs.existsSync(freshKeysPath), false, 'provider-keys.json must not be created on probe failure');
      const statusBefore = await fetchJson(`${freshUrl}/api/onboarding/status`);
      assert.equal(statusBefore.body.onboardingCompleted, false);

      // Now succeed with baseUrl, then CLEAR baseUrl with explicit baseUrl: "" and verify it is deleted
      freshProbeStatus = 200;
      const okSave = await fetchJson(`${freshUrl}/api/settings/provider-keys`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: 'openai',
          baseUrl: 'https://relay.example.test/v1',
          apiKey: secret,
          probe: true,
        }),
      });
      assert.equal(okSave.status, 200);
      assert.equal((okSave.body.credential as Record<string, unknown>).baseUrl, 'https://relay.example.test/v1');

      const clearRes = await fetchJson(`${freshUrl}/api/settings/provider-keys`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: 'openai',
          baseUrl: '',
        }),
      });
      assert.equal(clearRes.status, 200, clearRes.rawText);
      assert.equal((clearRes.body.credential as Record<string, unknown>).baseUrl, undefined);
      const diskKeys = JSON.parse(fs.readFileSync(freshKeysPath, 'utf8')) as {
        providers: { openai: { baseUrl?: string; slots: Array<{ baseUrl?: string; apiKey?: string }> } };
      };
      assert.equal(diskKeys.providers.openai.baseUrl, undefined);
      assert.equal(diskKeys.providers.openai.slots[0]?.baseUrl, undefined);
      assert.equal(diskKeys.providers.openai.slots[0]?.apiKey, secret);
      const diskSettings = JSON.parse(fs.readFileSync(freshSettingsPath, 'utf8')) as Record<string, unknown>;
      assert.equal(diskSettings.providerBaseUrl, undefined);
    } finally {
      await freshGw.close();
      fs.rmSync(freshTmp, { recursive: true, force: true });
    }
  });
});

describe('runner concurrency settings', () => {
  it('uses only the primary runtime and optional subscription tier for the initial limit', () => {
    for (const [rootRuntime, plan, expected] of [
      ['claude-cli', undefined, 3], ['claude', 'Pro', 3], ['claude-code', 'Max 5x', 4],
      ['oar-claude', 'max', 4], ['codex-cli', 'ChatGPT Plus', 3], ['codex', 'pro', 6],
      ['agy', 'Google AI Ultra', 6], ['codex', '$20', 3], ['codex', 'Team', 4], ['agy', undefined, 3],
      ['codex', 'promax', 6], ['codex', 'prolite', 3], ['codex', 'unknown', 3], ['claude', 'Max', 4], ['agy', 'Pro', 3],
      ['agy-cli', 'standard', 3], ['agy', '20x', 6], ['kimi', undefined, 3], ['api', undefined, 3],
    ] as const) {
      assert.equal(defaultMaxConcurrent({ rootRuntime, projectRuntime: 'agy' }, plan), expected);
    }
    assert.equal(defaultMaxConcurrent({ rootRuntime: 'api', providerBaseUrl: 'http://localhost:1234/v1' }), 1);
  });

  it('uses the transient primary plan on desktop PUT, preserving explicit limits and empty CLI selections', async (t) => {
    const tmp = makeTmpDir('leaf-desktop-limits-');
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    for (const [plan, manual, expected] of [['Pro', undefined, 3], ['Max 20x', undefined, 6], ['Pro', 9, 9]] as const) {
      await withIsolatedGateway(tmp, plan + expected, async ({ url, dataDir, policyStore }) => {
        const save = (settings: object) => fetchJson(url + '/api/settings', {
          method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ settings, plan }),
        });
        const initial = await save({
          onboardingCompleted: true, rootRuntime: 'claude-cli', projectRuntime: 'claude-cli', maxConcurrent: manual,
          'desktop.imports': { codingCliIds: ['claude'] },
        });
        assert.equal(initial.status, 200, initial.raw);
        const saved = () => JSON.parse(fs.readFileSync(path.join(dataDir, 'settings.json'), 'utf8'));
        assert.equal(saved().plan, undefined);
        assert.equal(saved().maxConcurrent, expected);
        assert.equal(policyStore.getSnapshot({ force: true }).policy.runnerMaxConcurrency, expected);
        assert.deepEqual(saved()['desktop.imports'].codingCliIds, ['cli-claude-code']);
        assert.equal((await save({ 'desktop.imports': { codingCliIds: [] } })).status, 200);
        assert.deepEqual(saved()['desktop.imports'].codingCliIds, []);
      });
    }
  });

  it('validates CLI caps, sums the initial runner capacity and preserves explicit policy', async t => {
    const tmp = makeTmpDir('leaf-cli-limits-');
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    await withIsolatedGateway(tmp, 'cli', async ({ url, policyStore }) => {
      const put = (body: object, route = 'settings') => fetchJson(url + '/api/' + route, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      for (const bad of [[], { unknown: 2 }, { 'cli-codex': 65 }, { 'cli-codex': 0 }, { 'cli-codex': 2.5 }]) {
        assert.equal((await put({ settings: { cliMaxConcurrent: bad } })).status, 400);
        assert.equal((await put({ provider: 'openai', apiKey: 'test-key', cliMaxConcurrent: bad }, 'settings/provider-keys')).status, 400);
      }
      const cliMaxConcurrent = { 'cli-claude-code': 4, 'cli-codex': 3 };
      const initial = await put({ settings: {
        rootRuntime: 'codex-cli', projectRuntime: 'codex-cli', onboardingCompleted: true,
        'desktop.imports': { codingCliIds: Object.keys(cliMaxConcurrent) }, cliMaxConcurrent,
      } });
      assert.equal(initial.status, 200, initial.raw);
      const read = async () => (await fetchJson<{ settings: Record<string, unknown> }>(url + '/api/settings')).body.settings;
      assert.deepEqual((await read()).cliMaxConcurrent, cliMaxConcurrent);
      assert.equal(policyStore.getSnapshot({ force: true }).policy.runnerMaxConcurrency, 7);
      assert.equal((await put({ maxConcurrent: 2 })).status, 200);
      assert.equal(policyStore.getSnapshot({ force: true }).policy.runnerMaxConcurrency, 2);
      const updated = { 'cli-codex': 4 };
      assert.equal((await put({
        'desktop.imports': { codingCliIds: Object.keys(updated) }, cliMaxConcurrent: updated, maxConcurrent: 2,
      })).status, 200);
      assert.deepEqual((await read()).cliMaxConcurrent, updated);
      assert.equal(policyStore.getSnapshot({ force: true }).policy.runnerMaxConcurrency, 2);
    });
  });

  it('resyncs settings, onboarding and imports-only edits with the live runner policy', async t => {
    const tmp = makeTmpDir('leaf-cli-resync-');
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    await withIsolatedGateway(tmp, 'cli', async ({ url, dataDir, policyStore }) => {
      const save = async (body: object) => {
        const result = await fetchJson(url + '/api/settings', {
          method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
        });
        assert.equal(result.status, 200, result.raw);
      };
      const check = async (limits: Record<string, number>, total: number) => {
        const disk = JSON.parse(fs.readFileSync(path.join(dataDir, 'settings.json'), 'utf8'));
        const live = await fetchJson<{ settings: Record<string, unknown> }>(url + '/api/settings');
        for (const settings of [disk, live.body.settings]) {
          assert.deepEqual(settings.cliMaxConcurrent, limits);
          assert.equal(settings.maxConcurrent, total);
        }
        assert.equal(policyStore.getSnapshot({ force: true }).policy.runnerMaxConcurrency, total);
      };
      const codex = { 'cli-codex': 3 };
      const both = { 'cli-codex': 4, 'cli-claude-code': 8 };
      const imports = { codingCliIds: Object.keys(both) };
      await save({ onboardingCompleted: true, maxConcurrent: 1 });
      await save({ settings: { 'desktop.imports': { codingCliIds: ['codex'] } } });
      await check(codex, 3);
      await save({ cliMaxConcurrent: both });
      await check(both, 12);
      await save({ settings: { 'desktop.imports': { codingCliIds: ['codex'] } } });
      await check({ 'cli-codex': 4 }, 4);
      await save({ settings: { 'desktop.imports': imports } });
      await check({ 'cli-codex': 4, 'cli-claude-code': 3 }, 7);
      await save({ settings: { onboardingCompleted: true, 'desktop.imports': imports, cliMaxConcurrent: both } });
      await check(both, 12);
      const large = { ...both, 'cli-codex': 60 };
      await save({ key: 'cliMaxConcurrent', value: large });
      await check(large, 64);
      await save({ settings: { cliMaxConcurrent: both, maxConcurrent: 3 } });
      await check(both, 3);
      await save({ settings: { reasoningEffort: 'high' } });
      await check(both, 3);
      // A complete selection also repairs installs that already saved the new map
      // with the old ceiling. No second edit to either number should be needed.
      await save({ onboardingCompleted: true, 'desktop.imports': imports, cliMaxConcurrent: both });
      await check(both, 12);
      await save({ settings: { 'desktop.imports': { codingCliIds: [] } } });
      await check({}, 12);
    });
  });

  it('applies onboarding defaults once, honors explicit changes and compensates failed provider activation', async (t) => {
    const tmp = makeTmpDir('leaf-concurrency-');
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    await withIsolatedGateway(tmp, 'settings', async ({ url, dataDir, policyStore }) => {
      const update = (body: object, route = 'settings') => fetchJson(`${url}/api/${route}`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      const read = () => policyStore.getSnapshot({ force: true }).policy;
      const saved = () => JSON.parse(fs.readFileSync(path.join(dataDir, 'settings.json'), 'utf8'));
      for (const value of [0, 65, 1.5, '2', true]) {
        assert.equal((await update({ key: 'maxConcurrent', value })).status, 400);
      }
      assert.equal((await update({ key: 'maxConcurrent', scope: 'worker', value: 2 })).status, 400);
      assert.equal((await update({ provider: 'openai', apiKey: 'test-key', maxConcurrent: 0 }, 'settings/provider-keys')).status, 400);
      assert.equal(read().runnerMaxConcurrency, undefined);
      const initial = await update({ onboardingCompleted: true, projectRuntime: 'codex-cli', plan: 'Plus' });
      assert.equal(initial.status, 200, initial.raw);
      assert.equal(read().runnerMaxConcurrency, 3);
      assert.equal(saved().maxConcurrent, 3);
      assert.equal(saved().plan, undefined);
      assert.equal((await update({ settings: { maxConcurrent: 12 } })).status, 200);
      assert.equal((await update({ onboardingCompleted: true, projectRuntime: 'claude-cli' })).status, 200);
      assert.equal(read().runnerMaxConcurrency, 12);
      const workspaceDir = path.join(tmp, 'projects');
      const failed = await update({ workspaceDir, maxConcurrent: 1, rootRuntime: 'api', providerKind: 'openai' });
      assert.equal(failed.body.code, 'PROVIDER_NOT_CONFIGURED', failed.raw);
      assert.equal(read().runnerMaxConcurrency, 12);
      assert.equal(read().workFileRoots, undefined);
      assert.equal(saved().maxConcurrent, 12);
      const success = await update({ workspaceDir, maxConcurrent: 64 });
      assert.equal(success.status, 200, success.raw);
      assert.deepEqual(read().workFileRoots, [fs.realpathSync(workspaceDir)]);
      assert.equal(read().runnerMaxConcurrency, 64);
      assert.equal((await update({ key: 'maxConcurrent', value: null })).status, 200);
      assert.equal(read().runnerMaxConcurrency, undefined);
      assert.equal(saved().maxConcurrent, undefined);
    });

    await withIsolatedGateway(tmp, 'plan', async ({ url, dataDir, policyStore }) => {
      const complete = (body: object) => fetchJson(`${url}/api/settings`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ onboardingCompleted: true, ...body }),
      });
      assert.equal((await complete({ rootRuntime: 'codex-cli', plan: 'plus' })).status, 200);
      assert.equal(policyStore.getSnapshot().policy.runnerMaxConcurrency, 3);
      assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, 'settings.json'), 'utf8')).plan, undefined);
      assert.equal((await complete({ rootRuntime: 'agy-cli', maxConcurrent: 3 })).status, 200);
      assert.equal(policyStore.getSnapshot().policy.runnerMaxConcurrency, 3);
    });
  });

  it('restores a legacy limit only in the absence of an explicit policy and rejects failed policy writes', async (t) => {
    const tmp = makeTmpDir('leaf-saved-concurrency-');
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    for (const explicit of [undefined, 16]) {
      const name = explicit ? 'explicit' : 'legacy';
      const dataDir = path.join(tmp, name);
      fs.mkdirSync(dataDir);
      writeJson(path.join(dataDir, 'settings.json'), { maxConcurrent: 3 });
      if (explicit) writeJson(path.join(dataDir, 'policy.json'), { schemaVersion: 1, runnerMaxConcurrency: explicit });
      await withIsolatedGateway(tmp, name, async ({ url, policyStore, policyPath }) => {
        const expected = explicit ?? 3;
        assert.equal(policyStore.getSnapshot().policy.runnerMaxConcurrency, expected);
        const res = await fetchJson<{ settings: { maxConcurrent: number } }>(`${url}/api/settings`);
        assert.equal(res.body.settings.maxConcurrent, expected);
        if (explicit) {
          const reconfigure = await fetchJson(url + '/api/settings', {
            method: 'PUT', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ settings: { onboardingCompleted: true, cliMaxConcurrent: { 'cli-codex': 4 } } }),
          });
          assert.equal(reconfigure.status, 200, reconfigure.raw);
          assert.equal(policyStore.getSnapshot().policy.runnerMaxConcurrency, explicit);
        }
        fs.writeFileSync(policyPath, '{invalid');
        const failed = await fetchJson(`${url}/api/settings`, {
          method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ maxConcurrent: 7 }),
        });
        assert.equal(failed.body.code, 'POLICY_SYNC_FAILED');
        if (!explicit) {
          const failedImport = await fetchJson(url + '/api/settings', {
            method: 'PUT', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ settings: { 'desktop.imports': { codingCliIds: ['codex', 'claude'] } } }),
          });
          assert.equal(failedImport.body.code, 'POLICY_SYNC_FAILED');
          assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dataDir, 'settings.json'), 'utf8')), { maxConcurrent: 3 });
        }
        assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, 'settings.json'), 'utf8')).maxConcurrent, 3);
        assert.equal(fs.readFileSync(policyPath, 'utf8'), '{invalid');
      });
    }
  });

  it('preserves legacy grants and resets limits on switching from CLI to Ollama', async (t) => {
    const tmp = makeTmpDir('leaf-i4883-');
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    // Legacy compatibility contract: settings.json predating desktop authorization (no desktop.imports) stays unblocked
    const legacySettingsPath = path.join(tmp, 'legacy-settings.json');
    writeJson(legacySettingsPath, { onboardingCompleted: true, rootRuntime: 'api', providerKind: 'openai' });
    assert.equal(readCliDispatchBlockReason(legacySettingsPath, 'codex'), undefined);
    assert.equal(readCliDispatchBlockReason(legacySettingsPath, 'claude'), undefined);

    // 2. Dual-CLI (concurrency 4+4=8) with MCP imports reconfigured to Ollama (explicit maxConcurrent=1 & omitted fallback)
    await withIsolatedGateway(tmp, 'reconfig-ollama', async ({ url, dataDir, policyStore }) => {
      const settingsPath = path.join(dataDir, 'settings.json');
      const putSettings = (body: object) => fetchJson(`${url}/api/settings`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const stageOllama = async () => {
        const res = await fetchJson<{ stagingId?: string }>(`${url}/api/settings/provider-keys`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            provider: 'custom',
            baseUrl: 'http://127.0.0.1:11434/v1',
            model: 'qwen3:14b',
            setAsRuntime: false,
            stage: true,
          }),
        });
        assert.equal(res.status, 200, res.raw);
        return res.body.stagingId!;
      };

      const seedCli = async () => {
        const seeded = await putSettings({
          settings: {
            onboardingCompleted: true,
            rootRuntime: 'codex-cli',
            projectRuntime: 'codex-cli',
            providerKind: 'local_cli',
            'desktop.imports': {
              codingCliIds: ['cli-codex', 'cli-claude-code'],
              primaryCodingCliId: 'cli-codex',
              mcpServerIds: ['mcp-github'],
              modelRuntimeIds: [],
              gitRepoIds: ['/repo/a'],
              browserProfileIds: [],
            },
            cliMaxConcurrent: { 'cli-codex': 4, 'cli-claude-code': 4 },
          },
        });
        assert.equal(seeded.status, 200, seeded.raw);
        assert.equal(policyStore.getSnapshot({ force: true }).policy.runnerMaxConcurrency, 8);
        assert.equal(readCliDispatchBlockReason(settingsPath, 'codex'), undefined);
        assert.equal(readCliDispatchBlockReason(settingsPath, 'claude'), undefined);
      };

      // 2a. Explicit maxConcurrent=1 from wizard switching to Ollama
      await seedCli();
      const stg1 = await stageOllama();
      const toOllamaExplicit = await putSettings({
        settings: {
          onboardingCompleted: true,
          maxConcurrent: 1,
          rootRuntime: 'api',
          projectRuntime: 'api',
          providerKind: 'ollama',
          activeProviderKind: 'custom',
          providerBaseUrl: 'http://127.0.0.1:11434/v1',
          'model.root': 'qwen3:14b',
          defaultModel: 'qwen3:14b',
          providerKeyStagingId: stg1,
          'desktop.imports': {
            codingCliIds: [],
            modelRuntimeIds: ['rt-ollama'],
          },
        },
      });
      assert.equal(toOllamaExplicit.status, 200, toOllamaExplicit.raw);
      const afterExplicit = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as Record<string, unknown>;
      assert.equal(afterExplicit.maxConcurrent, 1);
      assert.equal(policyStore.getSnapshot({ force: true }).policy.runnerMaxConcurrency, 1);
      assert.deepEqual(afterExplicit.cliMaxConcurrent, {});
      assert.deepEqual(afterExplicit['desktop.imports'], {
        codingCliIds: [],
        modelRuntimeIds: ['rt-ollama'],
        mcpServerIds: ['mcp-github'],
        gitRepoIds: ['/repo/a'],
        browserProfileIds: [],
      });
      assert.match(readCliDispatchBlockReason(settingsPath, 'codex') ?? '', /^cli_not_authorized:/);
      assert.match(readCliDispatchBlockReason(settingsPath, 'claude') ?? '', /^cli_not_authorized:/);

      // 2b. Reconfiguring from dual-CLI (8) to Ollama WITHOUT maxConcurrent still drops runner concurrency to 1
      await seedCli();
      const stg2 = await stageOllama();
      const toOllamaOmitted = await putSettings({
        settings: {
          onboardingCompleted: true,
          rootRuntime: 'api',
          projectRuntime: 'api',
          providerKind: 'ollama',
          activeProviderKind: 'custom',
          providerBaseUrl: 'http://127.0.0.1:11434/v1',
          'model.root': 'qwen3:14b',
          defaultModel: 'qwen3:14b',
          providerKeyStagingId: stg2,
          'desktop.imports': {
            codingCliIds: [],
            modelRuntimeIds: ['rt-ollama'],
          },
        },
      });
      assert.equal(toOllamaOmitted.status, 200, toOllamaOmitted.raw);
      const afterOmitted = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as Record<string, unknown>;
      assert.equal(afterOmitted.maxConcurrent, 1);
      assert.equal(policyStore.getSnapshot({ force: true }).policy.runnerMaxConcurrency, 1);
      assert.deepEqual(afterOmitted.cliMaxConcurrent, {});

      // Editing an inactive key preserves the CLI selection.
      await seedCli();
      // Saving a key via /api/settings/provider-keys (non-onboarding settings edit) must NOT wipe authorized CLIs
      const keyEdit = await fetchJson(`${url}/api/settings/provider-keys`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: 'openai',
          baseUrl: 'https://api.openai.com/v1',
          apiKey: 'sk-i4883-settings-edit',
          setAsRuntime: false,
        }),
      });
      assert.equal(keyEdit.status, 200, keyEdit.raw);
      assert.equal(readCliDispatchBlockReason(settingsPath, 'codex'), undefined);
    });
  });
});

describe('read-only settings provider catalog', () => {
  it('reads a local OpenAI-compatible endpoint over HTTP, without following redirects', async t => {
    const calls: string[] = [];
    const server = http.createServer((req, res) => {
      calls.push(req.method + ' ' + req.url);
      if (calls.length === 1) res.end(JSON.stringify({ data: [{ id: 'local/fresh' }] }));
      else res.writeHead(302, { location: '/other' }).end();
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => { server.close(); });
    const addr = server.address();
    assert.ok(addr && typeof addr !== 'string');
    const stack = await startGatewayStack({
      seed: (_, { settingsPath }) => writeJson(settingsPath, { activeProviderKind: 'custom' }),
      gatewayOptions: ({ dir }) => ({
        env: { HOME: dir, LEAF_DATA_DIR: dir, LEAF_CUSTOM_GATEWAY_BASE_URL: `http://127.0.0.1:${addr.port}/v1` },
      }),
    });
    t.after(stack.cleanup);
    const read = () => fetchJson(stack.baseUrl + '/api/settings/provider-models', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"refresh":true}',
    });
    assert.deepEqual((await read()).body.models, ['local/fresh']);
    assert.deepEqual((await read()).body.models, []);
    assert.deepEqual(calls, ['GET /v1/models', 'GET /v1/models']);
  });

  it('uses only the saved target, filters upstream data, caches successes and refreshes without inference', async t => {
    const calls: { url: string; method?: string; auth: string | null; redirect?: string }[] = [];
    const stack = await startGatewayStack({
      seed: (_, { settingsPath }) => writeJson(settingsPath, { activeProviderKind: 'custom', providerBaseUrl: 'https://ignored.example' }),
      gatewayOptions: ({ dir }) => ({
        env: { HOME: dir, LEAF_DATA_DIR: dir },
        providerKeysPath: path.join(dir, 'provider-keys.json'),
        fetchImpl: async (url, init) => {
          calls.push({ url: String(url), method: init?.method, auth: new Headers(init?.headers).get('authorization'), redirect: init?.redirect });
          if (calls.length === 3) return new Response('upstream error', { status: 404 });
          return Response.json({ data: [
            { id: 'chat-' + calls.length }, { id: 'text-embedding-3-large' }, { id: 'chat-' + calls.length },
            { id: 'test-secret' }, { id: 'not a model' },
          ] });
        },
      }),
    });
    t.after(stack.cleanup);
    const save = (apiKey: string) => writeJson(path.join(stack.dir, 'provider-keys.json'), {
      providers: { custom: { slots: [{ id: 'default', apiKey, baseUrl: 'https://saved.example/v1' }] } },
    });
    save('test-secret');
    const read = async (refresh = false) => (await fetchJson(stack.baseUrl + '/api/settings/provider-models', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ refresh, baseUrl: 'https://ignored.example', model: 'ignored' }),
    })).body;
    assert.deepEqual(await read(), { ok: true, models: ['chat-1'] });
    assert.deepEqual(await read(), { ok: true, models: ['chat-1'] });
    assert.deepEqual(calls, [{ url: 'https://saved.example/v1/models', method: 'GET', auth: 'Bearer test-secret', redirect: 'manual' }]);
    assert.deepEqual(await read(true), { ok: true, models: ['chat-2'] });
    save('rotated-secret');
    const failedCatalog = await read();
    assert.equal(failedCatalog.ok, true);
    assert.deepEqual(failedCatalog.models, []);
    assert.equal(failedCatalog.statusCode, 404);
    assert.match(String(failedCatalog.warning), /HTTP 404/);
    assert.ok(!String(failedCatalog.warning).includes('rotated-secret'));
    assert.equal(calls.length, 3);
    assert.equal(calls[2]?.auth, 'Bearer rotated-secret');
  });

  for (const [provider, variable, target, header] of [
    ['openai', 'OPENAI_API_KEY', 'https://api.openai.com/v1/models', 'authorization'],
    ['anthropic', 'ANTHROPIC_API_KEY', 'https://api.anthropic.com/v1/models', 'x-api-key'],
    ['gemini', 'GEMINI_API_KEY', 'https://generativelanguage.googleapis.com/v1beta/models', 'x-goog-api-key'],
  ]) it(`reads ${provider} using SDK defaults and provider-specific headers`, async t => {
    const calls: unknown[] = [];
    const stack = await startGatewayStack({
      seed: (_, { settingsPath }) => writeJson(settingsPath, { activeProviderKind: provider }),
      gatewayOptions: ({ dir }) => ({
        env: { HOME: dir, LEAF_DATA_DIR: dir, [variable]: 'test-key' },
        fetchImpl: async (url, init) => {
          calls.push([String(url), new Headers(init?.headers).get(header)]);
          return Response.json(provider === 'gemini' ? { models: [{ name: 'models/fresh' }] } : { data: [{ id: 'fresh' }] });
        },
      }),
    });
    t.after(stack.cleanup);
    const res = await fetchJson(stack.baseUrl + '/api/settings/provider-models', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    });
    assert.deepEqual(res.body, { ok: true, models: ['fresh'] });
    assert.deepEqual(calls, [[target, provider === 'openai' ? 'Bearer test-key' : 'test-key']]);
  });

  it('(F-03): fails closed (409 on write/delete, unconfigured on read) when provider-keys.json has insecure POSIX permissions (0644) or hardlinks', async (t) => {
    if (process.platform === 'win32') return t.skip('[PLATFORM_ONLY] requires POSIX filesystem/process semantics');
    const stack = await startGatewayStack({
      gatewayOptions: ({ dir }) => ({
        env: { HOME: dir, LEAF_DATA_DIR: dir },
        providerKeysPath: path.join(dir, 'provider-keys.json'),
      }),
    });
    t.after(stack.cleanup);

    const keysPath = path.join(stack.dir, 'provider-keys.json');
    fs.writeFileSync(
      keysPath,
      JSON.stringify({
        version: 1,
        providers: { openai: { slots: [{ id: 'default', apiKey: 'sk-insecure-0644-secret' }] } },
      }),
      { mode: 0o644 },
    );
    fs.chmodSync(keysPath, 0o644);

    // 1. Insecure 0644 mode: GET /api/onboarding/status ignores file, POST & DELETE fail closed with 409
    const status0644 = await fetchJson(`${stack.baseUrl}/api/onboarding/status`);
    assert.equal(status0644.status, 200);
    assert.deepEqual(status0644.body.providers, []);

    const post0644 = await fetchJson(`${stack.baseUrl}/api/settings/provider-keys`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'openai', apiKey: 'sk-should-not-write-0644' }),
    });
    assert.equal(post0644.status, 409, post0644.raw);

    const del0644 = await fetchJson(`${stack.baseUrl}/api/settings/provider-keys/openai`, {
      method: 'DELETE',
    });
    assert.equal(del0644.status, 409, del0644.raw);

    // 2. Hardlinked 0600 file (nlink > 1): also fails closed with 409 and zero exposure on status
    fs.chmodSync(keysPath, 0o600);
    const hardlinkPath = path.join(stack.dir, 'provider-keys-link.json');
    fs.linkSync(keysPath, hardlinkPath);
    try {
      const statusLink = await fetchJson(`${stack.baseUrl}/api/onboarding/status`);
      assert.equal(statusLink.status, 200);
      assert.deepEqual(statusLink.body.providers, []);

      const postLink = await fetchJson(`${stack.baseUrl}/api/settings/provider-keys`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider: 'openai', apiKey: 'sk-should-not-write-link' }),
      });
      assert.equal(postLink.status, 409, postLink.raw);

      const delLink = await fetchJson(`${stack.baseUrl}/api/settings/provider-keys/openai`, {
        method: 'DELETE',
      });
      assert.equal(delLink.status, 409, delLink.raw);
    } finally {
      fs.unlinkSync(hardlinkPath);
    }

    // 3. Restoring clean 0600 single-link file immediately restores normal read & write
    const statusClean = await fetchJson(`${stack.baseUrl}/api/onboarding/status`);
    assert.equal(statusClean.status, 200);
    assert.equal((statusClean.body.providers as unknown[]).length, 1);
  });

  it('unifies CUSTOM_KEY / API_KEY allowlist across status, provider-keys & verify-provider and unlocks deferred leaf setup after env export or CLI login without breaking', async (t) => {
    const relayUrl = 'https://relay.example.test/v1';
    const seenAuth: string[] = [];
    const env: NodeJS.ProcessEnv = {
      HOME: '',
      LEAF_DATA_DIR: '',
      OPENAI_API_KEY: 'sk-ambient-host-openai-9999',
    };
    let codexReady = false;
    const stack = await startGatewayStack({
      seed: (_, { settingsPath }) => writeJson(settingsPath, {}),
      gatewayOptions: ({ dir }) => {
        env.HOME = dir;
        env.LEAF_DATA_DIR = dir;
        return {
          env,
          providerKeysPath: path.join(dir, 'provider-keys.json'),
          fetchImpl: async (_url, init) => {
            const h = new Headers(init?.headers);
            seenAuth.push(h.get('authorization') ?? '');
            return Response.json({ data: [{ id: 'relay-model-1' }] });
          },
          scanLocalOnboardingTools: async () => ({
            ok: true,
            platform: 'linux',
            scannedAt: new Date().toISOString(),
            scanLatencyMs: 1,
            codingClis: [
              {
                id: 'cli-codex',
                name: 'Codex CLI',
                binaryPath: '/usr/local/bin/codex',
                version: '0.1.0',
                readiness: codexReady ? 'ready' : 'needs_sign_in',
                credential: codexReady
                  ? { kind: 'oauth_session', locator: 'codex login status', uploaded: false }
                  : null,
              },
            ],
            localModels: [],
          }),
        };
      },
    });
    t.after(stack.cleanup);

    const settingsPath = path.join(stack.dir, 'settings.json');
    const keysPath = path.join(stack.dir, 'provider-keys.json');

    // 0. Fresh unconfigured install with ambient OPENAI_API_KEY (guard):
    // configured=false, onboardingCompleted=false, configuredRuntimeCount=0, configuredModels=[]
    const freshSt = await fetchJson<Record<string, unknown>>(`${stack.baseUrl}/api/onboarding/status`);
    assert.equal(freshSt.status, 200);
    assert.equal(freshSt.body.configured, false);
    assert.equal(freshSt.body.onboardingCompleted, false);
    assert.equal(freshSt.body.configuredRuntimeCount, 0);
    assert.deepEqual(freshSt.body.configuredModels, []);
    assert.ok(['linux', 'macos', 'windows'].includes(String(freshSt.body.platform)));

    // 1. Disallowed apiKeyEnv (MY_TOKEN, cross-origin OPENAI_API_KEY) rejected with 400; CUSTOM_KEY & API_KEY accepted
    for (const badPayload of [
      { provider: 'custom', baseUrl: relayUrl, model: 'relay-model-1', apiKeyEnv: 'MY_TOKEN', setAsRuntime: false },
      { provider: 'custom', baseUrl: relayUrl, model: 'relay-model-1', apiKeyEnv: 'OPENAI_API_KEY', setAsRuntime: false },
    ]) {
      const badRes = await postJson(`${stack.baseUrl}/api/settings/provider-keys`, badPayload);
      assert.equal(badRes.status, 400, JSON.stringify(badRes.body));
    }

    // 2. Simulate `leaf setup --runtime api --provider custom --base-url ... --model relay-model-1 --api-key-env CUSTOM_KEY` BEFORE exporting CUSTOM_KEY
    fs.writeFileSync(
      keysPath,
      JSON.stringify({
        version: 1,
        defaultProvider: 'custom',
        providers: {
          custom: {
            baseUrl: relayUrl,
            model: 'relay-model-1',
            slots: [{ id: 'default', apiKeyEnv: 'CUSTOM_KEY', baseUrl: relayUrl }],
          },
        },
      }),
      { mode: 0o600 },
    );
    const boundProjectDir = path.join(stack.dir, 'bound-project');
    fs.mkdirSync(boundProjectDir, { recursive: true });
    writeJson(settingsPath, {
      onboardingCompleted: false,
      workspaceDir: boundProjectDir,
      rootRuntime: 'api',
      projectRuntime: 'api',
      providerKind: 'custom',
      activeProviderKind: 'custom',
      providerBaseUrl: relayUrl,
      'model.root': 'relay-model-1',
      defaultModel: 'relay-model-1',
    });

    // While CUSTOM_KEY is still unset (even though ambient OPENAI_API_KEY exists!), status & bootstrap remain incomplete
    const beforeExportSt = await fetchJson<Record<string, unknown>>(`${stack.baseUrl}/api/onboarding/status`);
    assert.equal(beforeExportSt.body.configured, false);
    assert.equal(beforeExportSt.body.onboardingCompleted, false);
    assert.equal(beforeExportSt.body.configuredRuntimeCount, 0);
    assert.deepEqual(beforeExportSt.body.configuredModels, []);
    assert.equal(beforeExportSt.body.defaultModel, 'relay-model-1');
    assert.equal(beforeExportSt.body.providerKind, 'custom');
    assert.equal((await fetchJson(`${stack.baseUrl}/api/bootstrap`)).body.onboardingDone, false);

    // Export CUSTOM_KEY -> /api/settings/provider-keys, /api/onboarding/verify-provider, /api/onboarding/status & /api/bootstrap ALL turn green
    env.CUSTOM_KEY = 'sk-custom-key-after-setup-7777';
    const keysGet = await fetchJson<{ providers: Array<{ provider: string; configured: boolean; apiKeyEnv?: string }> }>(
      `${stack.baseUrl}/api/settings/provider-keys`,
    );
    const customSummary = keysGet.body.providers.find((p) => p.provider === 'custom');
    assert.equal(customSummary?.configured, true);
    assert.equal(customSummary?.apiKeyEnv, 'CUSTOM_KEY');

    const verifyRes = await postJson(`${stack.baseUrl}/api/onboarding/verify-provider`, {
      providerKind: 'custom',
      baseUrl: relayUrl,
    });
    assert.equal(verifyRes.status, 200);
    assert.equal(verifyRes.body.ok, true);
    assert.equal(seenAuth.at(-1), 'Bearer sk-custom-key-after-setup-7777');

    const afterExportSt = await fetchJson<Record<string, unknown>>(`${stack.baseUrl}/api/onboarding/status`);
    assert.equal(afterExportSt.body.configured, true);
    assert.equal(afterExportSt.body.onboardingCompleted, true);
    assert.ok(Number(afterExportSt.body.configuredRuntimeCount) >= 1);
    assert.deepEqual(afterExportSt.body.configuredModels, ['relay-model-1']);
    assert.equal((await fetchJson(`${stack.baseUrl}/api/bootstrap`)).body.onboardingDone, true);

    // Also verify API_KEY works via POST /api/settings/provider-keys
    env.API_KEY = 'sk-generic-api-key-8888';
    const saveApiKeyEnv = await postJson(`${stack.baseUrl}/api/settings/provider-keys`, {
      provider: 'custom',
      baseUrl: relayUrl,
      model: 'relay-model-1',
      apiKeyEnv: 'API_KEY',
      setAsRuntime: false,
    });
    assert.equal(saveApiKeyEnv.status, 200, JSON.stringify(saveApiKeyEnv.body));

    // 2b. Without workspaceDir, onboardingCompleted: false MUST stay false even after credentials become ready
    writeJson(settingsPath, {
      onboardingCompleted: false,
      rootRuntime: 'api',
      projectRuntime: 'api',
      providerKind: 'custom',
      activeProviderKind: 'custom',
      providerBaseUrl: relayUrl,
      'model.root': 'relay-model-1',
      defaultModel: 'relay-model-1',
    });
    const noWsSt = await fetchJson<Record<string, unknown>>(`${stack.baseUrl}/api/onboarding/status`);
    assert.equal(noWsSt.body.onboardingCompleted, false);
    assert.equal(noWsSt.body.workspaceDir, null);
    assert.equal((await fetchJson(`${stack.baseUrl}/api/bootstrap`)).body.onboardingDone, false);

    // 3. Simulate `leaf setup --runtime codex --workspace <dir>` BEFORE `codex login`, then complete `codex login` later
    writeJson(settingsPath, {
      onboardingCompleted: false,
      workspaceDir: boundProjectDir,
      rootRuntime: 'codex-cli',
      projectRuntime: 'codex-cli',
      providerKind: 'local_cli',
      activeProviderKind: 'local_cli',
      'desktop.imports': {
        codingCliIds: ['cli-codex'],
        primaryCodingCliId: 'cli-codex',
      },
    });
    const beforeLoginSt = await fetchJson<Record<string, unknown>>(`${stack.baseUrl}/api/onboarding/status`);
    assert.equal(beforeLoginSt.body.configured, false);
    assert.equal(beforeLoginSt.body.onboardingCompleted, false);
    assert.equal(beforeLoginSt.body.configuredRuntimeCount, 0);
    assert.equal(beforeLoginSt.body.rootRuntime, 'codex-cli');
    assert.deepEqual(beforeLoginSt.body.configuredModels, []);
    assert.equal((await fetchJson(`${stack.baseUrl}/api/bootstrap`)).body.onboardingDone, false);

    // Advance past 2s negative probe cache TTL or simulate fresh Gateway after `codex login`
    await new Promise((r) => setTimeout(r, 2_050));
    codexReady = true;
    const afterLoginSt = await fetchJson<Record<string, unknown>>(`${stack.baseUrl}/api/onboarding/status`);
    assert.equal(afterLoginSt.body.configured, true);
    assert.equal(afterLoginSt.body.onboardingCompleted, true);
    assert.ok(Number(afterLoginSt.body.configuredRuntimeCount) >= 1);
    assert.equal((await fetchJson(`${stack.baseUrl}/api/bootstrap`)).body.onboardingDone, true);
  });

  it('recognizes server/authenticated .env API provider keys with built-in vendor default models even without LEAF_DEFAULT_MODEL while rejecting custom relay without model', async (t) => {
    const passphrase = 'selfhost-env-key-passphrase-12345';
    for (const [envKey, expectedProvider, expectedModel] of [
      ['OPENAI_API_KEY', 'openai', 'gpt-6.2-sol'],
      ['ANTHROPIC_API_KEY', 'anthropic', 'claude-sonnet-5-6'],
      ['GEMINI_API_KEY', 'gemini', 'gemini-3.8-flash'],
    ] as const) {
      const stack = await startGatewayStack({
        seed: (_, { settingsPath }) => writeJson(settingsPath, {}),
        gatewayOptions: ({ dir }) => ({
          requireAuth: true,
          authPassphrase: passphrase,
          env: {
            HOME: dir,
            LEAF_DATA_DIR: dir,
            LEAF_MODE: 'server',
            [envKey]: 'sk-selfhost-env-key-0123456789',
          },
        }),
      });
      t.after(stack.cleanup);

      const login = await fetch(`${stack.baseUrl}/api/session`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ passphrase }),
      });
      assert.equal(login.status, 200);
      const cookie = login.headers.get('set-cookie')?.split(';')[0] ?? '';

      const statusRes = await fetch(`${stack.baseUrl}/api/onboarding/status`, {
        headers: { cookie },
      });
      assert.equal(statusRes.status, 200);
      const statusBody = (await statusRes.json()) as Record<string, unknown>;
      assert.equal(statusBody.configured, true, `${envKey} should mark server onboarding configured`);
      assert.equal(statusBody.onboardingCompleted, true);
      assert.equal(statusBody.providerKind, expectedProvider);
      assert.equal(statusBody.defaultModel, expectedModel);
      assert.deepEqual(statusBody.configuredModels, [expectedModel]);

      const bootRes = await fetch(`${stack.baseUrl}/api/bootstrap`, {
        headers: { cookie },
      });
      assert.equal(bootRes.status, 200);
      const bootBody = (await bootRes.json()) as { onboardingDone?: boolean };
      assert.equal(bootBody.onboardingDone, true);
    }

    // Custom non-official OPENAI_BASE_URL without LEAF_DEFAULT_MODEL must NOT fabricate gpt-4o
    const customRelayStack = await startGatewayStack({
      seed: (_, { settingsPath }) => writeJson(settingsPath, {}),
      gatewayOptions: ({ dir }) => ({
        requireAuth: true,
        authPassphrase: passphrase,
        env: {
          HOME: dir,
          LEAF_DATA_DIR: dir,
          LEAF_MODE: 'server',
          OPENAI_API_KEY: 'sk-custom-relay-key-0123456789',
          OPENAI_BASE_URL: 'https://relay.example.invalid/v1',
        },
      }),
    });
    t.after(customRelayStack.cleanup);

    const relayLogin = await fetch(`${customRelayStack.baseUrl}/api/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ passphrase }),
    });
    const relayCookie = relayLogin.headers.get('set-cookie')?.split(';')[0] ?? '';
    const relayStatus = (await (
      await fetch(`${customRelayStack.baseUrl}/api/onboarding/status`, { headers: { cookie: relayCookie } })
    ).json()) as Record<string, unknown>;
    assert.equal(relayStatus.configured, false);
    assert.equal(relayStatus.onboardingCompleted, false);
    assert.equal(relayStatus.defaultModel, null);

    // File-backed readMergedSettings fallback reads settings.json even when RouteContext omits settingsStore
    const directDir = makeTmpDir('leaf-merged-settings-file-');
    const directSettingsPath = path.join(directDir, 'settings.json');
    const staleStoreSettingsPath = path.join(directDir, 'stale-store-settings.json');
    writeJson(directSettingsPath, { onboardingCompleted: true, rootRuntime: 'api', 'model.root': 'gpt-5' });
    writeJson(staleStoreSettingsPath, { staleStubKey: 'ignored' });
    const isolated = createIsolatedRouteContext({
      dir: directDir,
      config: { settingsPath: directSettingsPath },
      settingsOverlay: new Map([['theme', 'dark']]),
      storeSettingsStore: new RuntimeSettingsStore(staleStoreSettingsPath),
    });
    t.after(() => {
      isolated.cleanup();
      fs.rmSync(directDir, { recursive: true, force: true });
    });
    const mergedFromDisk = readMergedSettings(isolated.ctx);
    assert.equal(mergedFromDisk.onboardingCompleted, true);
    assert.equal(mergedFromDisk['model.root'], 'gpt-5');
    assert.equal(mergedFromDisk.theme, 'dark');
    assert.equal(mergedFromDisk.staleStubKey, undefined);
  });

  it('resolves real package version and short git SHA (never literal leaf-agent) for default buildId in status and settings', async (t) => {
    const stack = await startGatewayStack({
      seed: (_, { settingsPath }) => writeJson(settingsPath, {}),
      gatewayOptions: ({ dir }) => ({
        buildId: 'leaf-agent',
        env: { HOME: dir, LEAF_DATA_DIR: dir },
      }),
    });
    t.after(stack.cleanup);

    const statusRes = await fetchJson<{ appVersion?: string; buildCommit?: string }>(
      `${stack.baseUrl}/api/onboarding/status`,
    );
    assert.equal(statusRes.status, 200);
    assert.match(statusRes.body.appVersion ?? '', /^\d+\.\d+\.\d+/);
    assert.notEqual(statusRes.body.buildCommit, 'leaf-agent');
    assert.match(statusRes.body.buildCommit ?? '', /^(?:[0-9a-f]{7,40}|dev)$/i);

    const settingsRes = await fetchJson<{ about?: { build?: string | null } }>(
      `${stack.baseUrl}/api/settings`,
    );
    assert.equal(settingsRes.status, 200);
    assert.notEqual(settingsRes.body.about?.build, 'leaf-agent');
    assert.ok(settingsRes.body.about?.build?.startsWith(statusRes.body.appVersion!));
  });
});
